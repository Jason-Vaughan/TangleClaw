'use strict';

/**
 * v6 (#2999, V6-29 / F3, Car V61-W1-D): the support diagnostic bundle — its
 * secret scrubber, its redaction verifier, the issue preview, and the
 * consent-gated submission bridge.
 *
 * - {@link buildBundle} assembles an ALLOWLISTED, size-bounded bundle:
 *   version, platform, mode, health/error codes, and (only when asked)
 *   scrubbed log lines. Prompts, conversation text, environment variables,
 *   configuration files and token references are never fields, so they
 *   cannot leak through it. Every string is cut to a bounded window
 *   before it is scrubbed, so an oversized input never reaches the regexes whole.
 * - {@link scrub} replaces credentials, emails, IPs, home paths, tailnet
 *   hostnames and phone numbers with placeholders. It is defense in depth:
 *   callers should log structured codes, not raw text, at the source.
 * - {@link findSecrets} is the redaction verifier: it names every detector
 *   still matching a text, and {@link buildBundle} refuses to return a
 *   bundle it reports anything in.
 * - {@link previewIssue} renders the exact issue (title, body, repo) and a
 *   SHA-256 digest of it. Building a preview performs no network call.
 * - {@link submitIssue} files the issue only with consent bound to that
 *   exact digest and repository, unexpired, for an allowlisted repository,
 *   and at most once per consent id — the caller must pass the ledger of
 *   used ids, so the guarantee cannot be skipped by omitting it. The adapter — Wave 2 wires it to G1
 *   (`lib/v6/g1-github-integration.js`) — receives only the scrubbed preview.
 *
 * Adapted from the INT Phase 5 prototype (`lib/support-bundle.js`), with
 * these departures, each covered by a test: the key/value detector now
 * matches JSON and quoted forms (`"token": "abc"`), which the prototype
 * leaked, and redacts a quoted value up to its matching quote, an
 * unquoted one to end of line, and one whose opening quote never closes
 * from that quote to end of line, so a multi-word or truncated passphrase
 * cannot leave a tail behind (PRR R1/R2 HOLDs on PR #3028); private-key blocks, JWTs, AWS, Slack and Anthropic keys,
 * Windows home paths and `*.ts.net` hostnames are scrubbed; the issue
 * body's code fence is longer than any backtick run inside it, so a log
 * line cannot close it and inject Markdown; submission requires a
 * repository allowlist and refuses a reused consent id; and an adapter
 * that throws or returns no URL is reported as a failed submission, not
 * a success.
 *
 * Wave 1 scope (Charter A624): no route, no schema, no G1 call. The
 * prototype's production note — store the preview and consent server-side
 * so neither a client digest nor an in-memory key alone proves consent —
 * is Wave 2's, with the `support/preview` and `support/submit` routes.
 *
 * @module lib/v6/f3-support-diagnostic-scrubber
 */

const crypto = require('node:crypto');

/** Bundle schema version. */
const BUNDLE_SCHEMA = 1;

/** Most log lines a bundle carries. */
const MAX_LOG_LINES = 40;

/** Longest log line kept, in characters. */
const MAX_LOG_LINE = 300;

/** Most health or error codes kept per list. */
const MAX_CODES = 30;

/** Extra characters scrubbed past a field's kept length, so a secret straddling the cut is still recognized. */
const SCRUB_MARGIN = 512;

/** How a diagnostic code must look: an upper-case identifier. */
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The error a failed submission reports when the adapter's own message cannot be shown safely. */
const GENERIC_SUBMIT_ERROR = 'Support issue submission failed';

/** The consent scope a GitHub issue submission requires. */
const CONSENT_SCOPE = 'github-issue';

/**
 * What may be joined to the end of a credential's name and still leave it
 * one: a stage, a version or a short number, two of them at most (`API_KEY_2`,
 * `GITHUB_TOKEN_PROD`, `password1`, `token_v2`). The list is closed, because another end
 * makes the name a figure a diagnosis needs (`token_count`).
 */
const NAME_ENDS = '(?:[_-]?(?:prod(?:uction)?|dev(?:elopment)?|stag(?:e|ing)|test|ci|qa|v[0-9]{1,2}|[0-9]{1,4})){0,2}';

/** Words that name a password, as a regex alternation. */
const PASSWORD_WORDS = 'passwords?|passwd|passphrase|secrets?';

/** Every other word that names a credential, as a regex alternation. */
const OTHER_WORDS = 'token|(?:api|access|private|secret|signing|encryption)[_-]?key|credentials?|authorization|cookie';

/**
 * `pass` or `pwd` joined to a word by an underscore (`DB_PASS`). Four whole
 * names are left out: they say how a test or a run went, not what a password is.
 */
const JOINED_PASS = '(?!(?<=(?<![A-Za-z0-9_.-])(?:tests|first|second|per))_pass(?![A-Za-z0-9_-]))(?<=[A-Za-z0-9])_(?:pass|pwd)';

/** Every name of a credential with nothing but {@link NAME_ENDS} behind it, as a regex alternation. */
const PLAIN_KEYS = `(?:${PASSWORD_WORDS}|${OTHER_WORDS}|${JOINED_PASS})${NAME_ENDS}|passwordhash|(?<![A-Za-z0-9])_auth`;

/**
 * Key names whose value is a credential, as a regex alternation. A rule
 * that uses it sets no boundary in FRONT of the name, so anything joined
 * there counts, with or without a separator (`GITHUB_TOKEN`, `serviceToken`,
 * `PGPASSWORD`), and no rule has to scan that prefix. What FOLLOWS the name
 * must be a separator ({@link KEY_SEPARATOR}), behind {@link NAME_ENDS} at
 * most, which is what leaves `tokens: 200` and `tokenizer: x` alone. Only the
 * password words may carry any other joined end (`password_hash`,
 * `secret_id`); it is bounded, so a long run of joined names costs a fixed
 * amount per name. `pass` and `pwd` are ordinary words, so they count only
 * joined to another word by an underscore (`DB_PASS`), and `_auth` only as a whole name.
 */
const CREDENTIAL_KEYS = `(?:${PASSWORD_WORDS})${NAME_ENDS}(?:[_-][A-Za-z0-9_-]{0,100})?`
  + `|${PLAIN_KEYS}`;

/**
 * What stands between a credential key and its value: the key's own closing
 * quote, behind any number of backslashes (JSON text nested in JSON text
 * adds more at every level), then `:` or `=`.
 */
const KEY_SEPARATOR = '\\\\*["\']?\\s*[:=]\\s*';

/** {@link KEY_SEPARATOR} at the start of the line behind the key. */
const NEXT_LINE_SEPARATOR = '\\\\*["\']?[ \\t]*[\\r\\n]\\s*[:=]\\s*';

/**
 * The name of a command-line flag that takes a credential (`--db-password`):
 * a credential's name must END it, so `--token-limit` and `--password-file` are
 * others. It is found by that name and looks back a bounded distance for the
 * dashes, and for `opening` in front of them.
 * @param {string} opening - A regex for what stands in front of the dashes.
 * @param {string} [front] - One for what stands between the dashes and the name.
 * @returns {string}
 */
const flagName = (opening, front = '[A-Za-z0-9_-]{0,40}') => `(?<=${opening}--${front})((?:${PASSWORD_WORDS}|${OTHER_WORDS}|_pass|_pwd)${NAME_ENDS})`;

/** {@link flagName} anywhere in a command, and the same for a setting (`--set db.password x`). */
const PLAIN_FLAG = flagName('(?<![A-Za-z0-9])');
const SETTING_FLAG = flagName('(?<![A-Za-z0-9])', 'set(?:-string)?[ \\t]{1,8}[A-Za-z0-9_.-]{0,80}');

/** Blanks between two words of a command, which a backslash may carry on to the next line. */
const BLANKS = '(?:[ \\t]|\\\\\\r?\\n)+';

/**
 * One whole word of a command, as a shell reads it: quoted parts, escaped
 * characters and plain ones, joined. A quote that never closes takes the rest
 * of its line. An escaped quote may be a quote inside JSON text, so it takes
 * everything up to the next plain `"`: too much rather than too little.
 */
const SHELL_WORD = '(?:\\\\{1,15}["\'](?:\\\\[\\s\\S]|[^\\\\"\\r\\n])*|\\\\[\\s\\S]?'
  + '|"(?:\\\\[\\s\\S]|[^\\\\"\\r\\n])*"?|\'[^\'\\r\\n]*\'?|[^\\s"\'\\\\]+)+';

/** The mark of a YAML block value, also behind a tag, up to the end of its line. */
const BLOCK_MARK = '(?:[!&][^\\s]*[ \\t]+){0,2}[|>][-+0-9]{0,3}[ \\t]*(?:#[^\\r\\n]*)?$';

/** What may stand behind the colon when the value begins on the next line: {@link BLOCK_MARK} or a comment. */
const BLOCK_START = `(?:${BLOCK_MARK}|#[^\\r\\n]*)`;

/**
 * The lines of a YAML block value. The next line that is not blank always
 * goes, whatever its indent; then every line that is indented deeper than the
 * key's line does.
 * @param {string} indent - A regex for the indent of the key's line.
 * @returns {string}
 */
const blockLines = (indent) => '(?:[\\r\\n]\\s*[^\\s][^\\r\\n]*(?:\\r?\\n[ \\t]*(?=[\\r\\n])'
  + `|\\r?\\n${indent}[ \\t]+[^\\s][^\\r\\n]*)*)?`;

/** A quote, behind the backslashes that JSON text in JSON text puts there. */
const QUOTE = '\\\\*["\'\x60]';

/** The names of a field that holds a name (`{"name": "DB_PASSWORD", "value": "x"}`). */
const NAME_KEYS = '(?:parameter)?key|name';

/** Where a field may start. All these characters end a plain word too, so no word is read twice. */
const FIELD_START = '(?<![^\\s,"\'\x60\\\\{}[\\]])';

/** Between a field's name and its value. */
const FIELD_SEPARATOR = `(?:${QUOTE})?[ \\t]*[:=][ \\t]*`;

/** Between two fields of one object, one YAML item or one XML element. */
const FIELD_GAP = `(?:[\\s,]|\\\\+[nrt]){1,60}(?:${QUOTE})?`;

/**
 * A text in quotes of one kind. One left open must not pair with the quote
 * that closes the JSON string of its log line.
 * @param {string} inside - A regex for the text.
 * @returns {string}
 */
const quoted = (inside) => `(?:"${inside}"|'${inside}'|\x60${inside}\x60|\\\\+["'\x60]${inside}\\\\+["'\x60])`;

/** A field that says that the one named `value` beside it holds a credential. */
const NAME_FIELD = `${FIELD_START}(?:${NAME_KEYS})${FIELD_SEPARATOR}(?:${quoted(`[^"'\x60\\\\\\r\\n]{0,200}?(?:${CREDENTIAL_KEYS})`)}`
  + `|[^\\s,"'\x60\\\\{}[\\]]{0,200}?(?:${CREDENTIAL_KEYS}))`;

/** Up to three other fields between the two: a text, a number, true, false or null, without a brace or a bracket. */
const FIELDS_BETWEEN = `(?:${FIELD_GAP}${FIELD_START}(?!(?:${NAME_KEYS})(?![A-Za-z0-9_.-]))[A-Za-z_][A-Za-z0-9_.-]{0,40}${FIELD_SEPARATOR}`
  + `(?:${quoted('[^"\'\x60\\\\\\r\\n{}[\\]]{0,200}')}|[^\\s,"'\x60\\\\{}[\\]]{1,200})){0,3}`;

/** The name of the field that holds the value, with its separator. */
const VALUE_KEY = `(?:parameter)?value${FIELD_SEPARATOR}`;

/** `null`, `true` and `false` are no value to redact. */
const NO_VALUE = '(?:null|true|false)(?![A-Za-z0-9_-])';

/** A number in a list or an object. */
const LISTED_NUMBER = '[-+.0-9eE]+(?=\\s*[,}\\]])';

/** What opens a quoted value behind one captured group: the backslashes in front of its quote, and the quote. */
const OPENING_QUOTE = '(\\\\{0,15})(["\'\x60])';

/**
 * What a value behind {@link OPENING_QUOTE} holds. It ends in front of the same
 * quote with no more backslashes; one with more is a quote inside the value.
 */
const INSIDE_QUOTES = '(?:[^\\\\"\'\x60\\r\\n]|\\\\+(?![\\\\"\'\x60])|\\\\*(?!\\3)["\'\x60]|\\2\\\\+\\3)*';

/** A quoted value that is not a placeholder yet. */
const QUOTED_VALUE = `${OPENING_QUOTE}(?!\\[REDACTED\\](?:[ \\t]*$|\\\\?["']))${INSIDE_QUOTES}`;

/**
 * The value of a field behind {@link VALUE_KEY}, as the second to fifth group
 * of a pattern: quoted, closed or not; a YAML block; a number in a list; or
 * plain, to the end of the line.
 */
const FIELD_VALUE = `(?!${NO_VALUE})(?:${QUOTED_VALUE}(\\2\\3)?`
  + `|(?<=^([ \\t]*)(?:-[ \\t]+)?${VALUE_KEY})${BLOCK_START}${blockLines('\\5')}`
  + `|(?!\\s|\\\\*["'\x60]|\\[REDACTED\\](?:[ \\t]*$|\\\\?["']|\\s*[,}\\]]))(?:${LISTED_NUMBER}|[^\\r\\n]+))`;

/**
 * A flag and the word behind it, which is its value unless it is a flag too.
 * One of a single letter may be the value, or the word behind it, so both go.
 * What may follow a placeholder is the quote that closes the text around the command.
 * @param {string} flag - {@link PLAIN_FLAG} or {@link SETTING_FLAG}.
 * @returns {RegExp}
 */
const flagValue = (flag) => new RegExp(`${flag}(${BLANKS})(?!\\s|\\\\\\r?\\n|--[A-Za-z]|\\[REDACTED\\]\\\\*["'],?[ \\t]*$)`
  + `(?:-[A-Za-z]${BLANKS}(?![-\\s]|\\\\\\r?\\n|curl|[^\\s]*--[A-Za-z]))?${SHELL_WORD}`, 'gim');

/** The user and password of a `curl` command: `-u me:x`, `-ume:x`, `--user=me:x`. */
const CURL_USER = new RegExp(`(?<=\\s)(-[A-Za-z]{0,8}?u(?:${BLANKS})?|--(?:proxy-)?user(?:=|${BLANKS}))(?!\\s|\\\\\\r?\\n)(${SHELL_WORD})`, 'gi');

/** Keys and tokens a vendor marks with a prefix of its own, as a regex alternation. */
const API_KEYS = [
  'sk-[A-Za-z0-9_-]{10,}', // Anthropic, OpenAI
  'A(?:KIA|SIA)[0-9A-Z]{16,}', // AWS
  'xox[a-z]-[A-Za-z0-9-]{10,}', 'xapp-[A-Za-z0-9-]{10,}', // Slack
  '[sr]k_(?:live|test)_[A-Za-z0-9]{10,}', // Stripe
  'AIza[A-Za-z0-9_-]{30,}', 'GOCSPX-[A-Za-z0-9_-]{20,}', 'ya29\\.[A-Za-z0-9_-]{20,}', // Google
  'gh[pousr]_[A-Za-z0-9_]{10,}', 'github_pat_[A-Za-z0-9_]{10,}', // GitHub, joined to a word by `_`
  'npm_[A-Za-z0-9]{30,}', // npm
  'gl(?:pat|dt|rt|rtr|cbt|ptt|ft|soat|agent|oas|ffct|imt)-[A-Za-z0-9_.-]{20,}', // GitLab
  'hf_[A-Za-z0-9]{20,}', // Hugging Face
  'tcsk_[A-Za-z0-9_-]{10,}', // TangleClaw's own service token
  'tskey-[A-Za-z0-9-]{10,}' // Tailscale
].join('|');

/** What may follow a value that is already exactly the placeholder: the end of the line, or a closing quote. */
const VALUE_END = '[ \\t]*$|\\\\?["\']';

/** One character of a base64url run, the alphabet most tokens are written in. */
const RUN = '[A-Za-z0-9_-]';

/** The rest of the word a token stands in, when a separator follows it: the word may end in the name of a key. */
const JOINED_NAME = `(?:[A-Za-z0-9_-]{0,100}(?=${KEY_SEPARATOR}))?`;

/**
 * A word that ends in the name of a credential key, split in front of the
 * last such name. What is joined behind a password word is not kept: it may be
 * the rest of the token.
 */
const ENDS_IN_KEY = new RegExp(`^([\\s\\S]*[^_-])([_-]*(?:${PLAIN_KEYS}|(?:${PASSWORD_WORDS})${NAME_ENDS}(?=[_-])))(?:(?<=(?:${PASSWORD_WORDS})${NAME_ENDS})[_-][A-Za-z0-9_-]*)?$`, 'i');

/** {@link KEY_SEPARATOR}, tried at one place only. */
const SEPARATOR_HERE = new RegExp(KEY_SEPARATOR, 'y');

/**
 * Redact a token, but keep the name of a key it is joined to
 * (`<token>_api_key="two words"`), so that the key rules still find the value.
 * @param {string} match - The token, with what {@link JOINED_NAME} added.
 * @param {number} offset
 * @param {string} text
 * @returns {string}
 */
function redactToken(match, offset, text) {
  SEPARATOR_HERE.lastIndex = offset + match.length;
  const parts = SEPARATOR_HERE.test(text) && ENDS_IN_KEY.exec(match);
  return parts ? `[REDACTED]${parts[2]}` : '[REDACTED]';
}

/**
 * The secret detectors, in the order {@link scrub} applies them. Each has a
 * `name` (what {@link findSecrets} reports), a global `pattern`, and the
 * `replace` value (a string, or a function for String.prototype.replace). Order matters: whole-credential shapes run before the
 * generic key/value rule so a recognized token is named for what it is.
 *
 * Every pattern takes time proportional to the text, whatever the text is.
 * Two habits keep it so, and a new pattern needs them too: a pattern that
 * reads a run of characters of any length may start only at the beginning of
 * that run (a look-behind for the run's own alphabet), and a pattern that
 * has read to the end of a line matches what it read instead of giving up.
 */
const DETECTORS = Object.freeze([
  { name: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, replace: '[REDACTED_PRIVATE_KEY]' },
  // A plain `user:password` pair in a URL. Anything less plain waits for
  // `url-userinfo` below the key rules: an `@` further on may belong to the
  // value of a key (`https://host:80","password":"a@b"`), and taking the text
  // up to there would take the key's name and leave the end of its value.
  { name: 'url-credentials', pattern: /(:\/\/)[^\s/@:"'<>\\,;=&]+:[^\s/@:"'<>\\,;=&]+@/g, replace: '$1[REDACTED]@' },
  // The address of an incoming webhook is itself the credential.
  {
    name: 'webhook-url',
    pattern: /(\bhooks\.slack(?:-gov)?\.com\/|\bdiscord(?:app)?\.com\/api\/(?:v\d{1,3}\/)?webhooks\/)[^\s"'<>\\]+/gi,
    replace: '$1[REDACTED]'
  },
  // Starts at the beginning of a run that holds a JWT header and reads that
  // run once: the look-ahead with its back-reference never gives a character
  // back. What the header is joined to in front stays, and so does a key name
  // or the word Bearer behind it (`<jwt>.access_key=...`), for the rules below.
  {
    name: 'jwt',
    pattern: new RegExp(`(?<!${RUN})(?=((?:${RUN}*?[_-])??)eyJ${RUN}{8})(?=(${RUN}+))\\2(?:\\.${RUN}{8,}){2}(?:\\.${RUN}{8,}(?!${RUN}|${KEY_SEPARATOR})(?<![Bb]earer))*`, 'g'),
    replace: '$1[REDACTED]'
  },
  { name: 'github-token', pattern: new RegExp(`\\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{10,}${JOINED_NAME}`, 'g'), replace: redactToken },
  { name: 'api-key', pattern: new RegExp(`(?<![A-Za-z0-9])(?:${API_KEYS})${JOINED_NAME}`, 'g'), replace: redactToken },
  // Telegram (`<digits>:<35 characters>`) and Discord (three parts, the
  // first an encoded account number, hence its first letter).
  {
    name: 'bot-token',
    pattern: new RegExp(`(?<![0-9])[0-9]{6,12}:${RUN}{35}(?!${RUN})|(?<![A-Za-z0-9])[MNO]${RUN}{22,30}\\.${RUN}{5,7}\\.${RUN}{25,110}`, 'g'),
    replace: '[REDACTED]'
  },
  { name: 'bearer', pattern: /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/-]+=*/gi, replace: 'Bearer [REDACTED]' },
  // A YAML block value (`password: |`). What stands behind the colon is never
  // kept as a comment: in another kind of file it is the value.
  {
    name: 'yaml-block',
    pattern: new RegExp(`^([ \\t]*)(?![ \\t])([^\\r\\n]*?(?:${CREDENTIAL_KEYS})\\\\*["']?[ \\t]*:[ \\t]*)${BLOCK_START}${blockLines('\\1')}`, 'gim'),
    replace: '$1$2[REDACTED]'
  },
  // A key at the end of its line, with the value on a later one. Before the
  // other key rules, since one of them may redact this key's whole line as
  // part of an earlier value, and nothing would then point at the next line.
  // For the same reason a next line that ends in such a key itself is left to
  // that key first.
  {
    name: 'key-value-next-line',
    pattern: new RegExp(`(${CREDENTIAL_KEYS})(\\\\*["']?[ \\t]*[:=][ \\t]*[\\r\\n]\\s*)(?!\\s|\\\\*["']?\\[REDACTED\\](?:${VALUE_END})|[^\\r\\n]*(?:${CREDENTIAL_KEYS})\\\\*["']?[ \\t]*[:=][ \\t]*[\\r\\n]\\s*[^\\s])[^\\r\\n]+`, 'gim'),
    replace: '$1$2[REDACTED]'
  },
  // A credential key's value, quoted: everything up to the MATCHING quote
  // is redacted, honoring backslash escapes — including the `\"` a JSON
  // string turns an inner quote into — so a multi-word passphrase
  // (`"correct horse battery staple"`) is removed whole.
  {
    name: 'key-value-quoted',
    // Two branches. A plain quote's value may hold anything but that
    // quote (backslash escapes honored as pairs, so any escape depth
    // parses). An ESCAPED quote (`\"`, how a quote appears inside JSON
    // text) opens a value that runs to the end of the enclosing JSON
    // string — the next unescaped `"` — so a doubly escaped inner quote
    // (`\\\"`) cannot close it early, and it never crosses into the next
    // JSON string. Whatever followed the inner close on that string goes
    // with it: fail closed. Where no unescaped `"` follows, the value runs
    // to the end of the line and is matched all the same, so the text is
    // not read again from the next key on. Where the `"` it reached stands
    // right behind another key's separator (`password=\"a\" token="b c"`), it
    // opens that key's value, which then goes as well. A value already exactly
    // `[REDACTED]`, ended by its own escaped quote, by the string's closing
    // `"` or by the line, is left alone, so scrubbed JSON is stable; any
    // other quote after the placeholder is still part of the value.
    pattern: new RegExp(`(${CREDENTIAL_KEYS})(${KEY_SEPARATOR})(?:(["'])(?:\\\\[\\s\\S]|(?!\\3)[^\\\\\\r\\n])*\\3|(\\\\["'])(?!\\[REDACTED\\](?:\\4|"|[ \\t]*$))(?:\\\\[\\s\\S]|[^\\\\"\\r\\n])*(?:(?<=(?:${CREDENTIAL_KEYS})${KEY_SEPARATOR})"(?:\\\\[\\s\\S]|[^\\\\"\\r\\n])*"?)*)`, 'gim'),
    replace: (match, key, sep, quote, escapedQuote, offset, text) => {
      if (quote) return `${key}${sep}${quote}[REDACTED]${quote}`;
      const closed = text[offset + match.length] === '"';
      return `${key}${sep}${escapedQuote}[REDACTED]${closed ? escapedQuote : ''}`;
    }
  },
  // Opened but never closed on its line — a value cut short by truncation
  // (`password='unterminated tail`). The rule above needs the closing
  // quote and the one below skips quote-led values, so without this both
  // would pass it through. Redact from the opening quote to end of line;
  // a value that is already exactly `[REDACTED]` (to end of line or a
  // closing quote) is left alone, so scrubbed text stays stable. A quote
  // behind several backslashes (JSON text nested more than once) is taken
  // here too, closed or not: to end of line, fail closed. What closes a
  // placeholder is a `"` or the opening quote, behind no more backslashes than
  // the opening one; any other quote is part of the value.
  {
    name: 'key-value-unterminated',
    pattern: new RegExp(`(${CREDENTIAL_KEYS})(${KEY_SEPARATOR})(\\\\*)(["'])(?!\\[REDACTED\\](?:[ \\t]*$|(?!\\3\\\\)\\\\*(?:"|\\4)))[^\\r\\n]*`, 'gim'),
    replace: '$1$2$3$4[REDACTED]'
  },
  // The same as the rule below, for a separator on the line behind the key.
  // Before it, since it may take this key as part of an earlier value. A line
  // that ends in such a key itself is left to that key.
  {
    name: 'key-value-line-start',
    pattern: new RegExp(`(${CREDENTIAL_KEYS})(${NEXT_LINE_SEPARATOR})(?!\\s|\\\\*["']|\\[REDACTED\\](?:${VALUE_END})|[^\\r\\n]*(?:${CREDENTIAL_KEYS})${NEXT_LINE_SEPARATOR}[^\\s])[^\\r\\n]+`, 'gim'),
    replace: '$1$2[REDACTED]'
  },
  // Unquoted: no boundary inside a passphrase is safe (it may contain
  // spaces, commas or `&`), so the value is redacted to the end of the
  // line — fail closed, at the cost of what followed it on that line. The
  // value must start on a non-space, or `\s*` could backtrack to zero and
  // re-match an already-redacted `[REDACTED]` as a fresh value. A value
  // that is ONLY `[REDACTED]` (to end of line or a closing quote) is
  // skipped; `[REDACTED]` with text after it is not, so a placeholder can
  // never mask a surviving tail from findSecrets.
  {
    name: 'key-value',
    pattern: new RegExp(`(${CREDENTIAL_KEYS})(${KEY_SEPARATOR})(?!\\s|\\\\*["']|\\[REDACTED\\](?:${VALUE_END}))[^\\r\\n]+`, 'gim'),
    replace: '$1$2[REDACTED]'
  },
  // `Pwd=` is a path in every shell, so it counts only behind another field of
  // a database connection string, up to the next `;`. The word itself is
  // looked for first: only behind it does the rule look back.
  {
    name: 'connection-password',
    pattern: /(?=pwd)(?<=\b(?:server|data source|uid|user id|database|initial catalog|driver)[ \t]*=[^\r\n]{0,200};[ \t]*)(pwd[ \t]*=[ \t]*)(?![ \t]|\[REDACTED\](?:;|\\*["']|[ \t]*$))(?:\\*["'{][^\r\n]*|[^;\r\n]+)/gim,
    replace: '$1[REDACTED]'
  },
  // Plain text only with its own closing tag: `https://<token>@host` is a
  // placeholder. A CDATA section needs none. Before the rules for commands,
  // which would take the closing tag as part of a word.
  {
    name: 'xml-element',
    pattern: new RegExp(`(<([A-Za-z0-9_.:-]{0,40}?(?:${CREDENTIAL_KEYS}))(?:\\s[^<>]{0,200})?>\\s*)(?:(?<=<[^<>\\r\\n]{0,260}>\\s*)<!\\[CDATA\\[(?:(?!\\]\\]>)[\\s\\S])*(?:\\]\\]>)?`
      + '|[^<\\s][^<\\r\\n]*(?=(?:[\\r\\n]\\s*)?<\\\\*/\\2\\s*>))', 'gi'),
    replace: '$1[REDACTED]'
  },
  // The rules for a value without `:` or `=` stand behind the key rules,
  // which take more: `--token secret=two words` must not end at the blank.
  { name: 'command-flag', pattern: flagValue(PLAIN_FLAG), replace: '$1$2[REDACTED]' },
  // The same flag in a list of arguments, as JSON or as Node prints it. The
  // value loses its quotes, so a placeholder is not taken for a value again.
  {
    name: 'argument-list',
    pattern: new RegExp(`${flagName('["\'\\x60]')}(\\\\*["'\\x60]\\s*,(?:\\s|\\\\+[nrt])*)(?!\\\\*["'\\x60]--[A-Za-z])(?:\\\\+["'\\x60](?:\\\\[\\s\\S]|[^\\\\"\\r\\n])*|(["'\\x60])(?:\\\\[\\s\\S]|(?!\\3)[^\\\\\\r\\n])*\\3?)`, 'gi'),
    replace: '$1$2[REDACTED]'
  },
  // Reads a whole command once, over every line a backslash carries it on to.
  {
    name: 'curl-user',
    pattern: /\bcurl(?:\.exe)?(?=\s)(?:[^\r\n\\]|\\(?:\r\n|[\s\S])?)*/gi,
    replace: (command) => command.replace(CURL_USER, (match, flag, word) => (word.includes(':') ? `${flag}[REDACTED]` : match))
  },
  // Behind every rule for a command, so that this value takes the name of no
  // other flag. The name of a key with its separator is not the value either.
  { name: 'command-setting', pattern: flagValue(`${SETTING_FLAG}(?!${BLANKS}[^\\s]{0,200}?(?:${CREDENTIAL_KEYS})${KEY_SEPARATOR})`), replace: '$1$2[REDACTED]' },
  // A field named `value` beside one that holds a credential's name, as JSON,
  // YAML, XML attributes, or as Node prints it. Only the value goes. Behind the
  // key rules, so that a value left open here cannot take the name of another key.
  {
    name: 'named-value',
    pattern: new RegExp(`(${FIELD_START}${VALUE_KEY})(?<=${NAME_FIELD}${FIELDS_BETWEEN}${FIELD_GAP}${VALUE_KEY})${FIELD_VALUE}`, 'gim'),
    replace: '$1$2$3[REDACTED]$4'
  },
  // The same with the value first: quoted, or one plain word.
  {
    name: 'value-before-name',
    pattern: new RegExp(`(${FIELD_START}${VALUE_KEY})(?!${NO_VALUE})(?:${QUOTED_VALUE}(\\2\\3)|(?!\\[REDACTED\\])[^\\s,"'\x60\\\\{}[\\]]+)(?=${FIELDS_BETWEEN}${FIELD_GAP}${NAME_FIELD})`, 'gim'),
    replace: '$1$2$3[REDACTED]$4'
  },
  // Whatever else stands between `://` and the last `@` before a slash: a
  // token alone in that place is as much a credential as `user:password`.
  // Only the first `user:password` pair may hold a quote.
  {
    name: 'url-userinfo',
    pattern: /(:\/\/)(?:[^\s/@:]+:[^\s/@]+@(?:[^\s/@"'<>\\]*@)*|(?:[^\s/@"'<>\\]*@)+)/g,
    replace: '$1[REDACTED]@'
  },
  // A password that holds a slash. Digits and a slash are a port and a path.
  { name: 'url-slash-password', pattern: /(:\/\/)[^\s/@:"'<>\\[]{0,100}:(?!\d+\/)[^\s@"'<>\\]{1,200}@/g, replace: '$1[REDACTED]@' },
  // `key` and `sig` are too short to count behind any letter (`hotkey`), so
  // they need a separator in front.
  {
    name: 'query-secret',
    pattern: /([?&](?:[A-Za-z0-9_.-]*(?:token|secret|password|passwd|passphrase|signature|credential)|(?:[A-Za-z0-9_.-]*[_.-])?(?:key|sig))=)(?!\[REDACTED\])[^&#\s"']+/gi,
    replace: '$1[REDACTED]'
  },
  // One start per run, then every address that follows in the same run.
  {
    name: 'email',
    pattern: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b(?:[A-Za-z0-9._%+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b)*/g,
    replace: '[EMAIL]'
  },
  { name: 'tailnet-host', pattern: /(?<![A-Za-z0-9.-])[A-Za-z0-9.-]+\.ts\.net\b/gi, replace: '[TAILNET_HOST]' },
  { name: 'ipv4', pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, replace: '[IP]' },
  { name: 'home-path', pattern: /(?:\/(?:Users|home)\/|(?:[A-Za-z]:)?\\Users\\)(?!\[HOME\])[^/\\\s"']+/g, replace: '/[HOME]' },
  { name: 'phone', pattern: /(?<![\w.-])(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]?\d{3}[-. ]?\d{4}(?![\w.-])/g, replace: '[PHONE]' }
]);

/** Most passes {@link scrub} makes. Ordinary text needs two: one that redacts, one that finds nothing left. */
const MAX_PASSES = 8;

/**
 * Replace every secret, identifier and personal detail {@link DETECTORS}
 * recognizes with a placeholder. Idempotent: scrubbing scrubbed text
 * changes nothing. A replacement can take away a character that kept an
 * earlier detector from matching, so the detectors run again until a pass
 * changes nothing.
 * @param {*} value - Coerced to a string.
 * @returns {string}
 */
function scrub(value) {
  let text = String(value);
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const before = text;
    for (const d of DETECTORS) text = text.replace(d.pattern, d.replace);
    if (text === before) break;
  }
  return text;
}

/**
 * The redaction verifier: the names of every detector that still finds
 * something in `text`. An empty list means nothing recognizable remains.
 * @param {*} text - Coerced to a string.
 * @returns {string[]}
 */
function findSecrets(text) {
  const s = String(text);
  return DETECTORS.filter((d) => {
    d.pattern.lastIndex = 0;
    const scrubbed = s.replace(d.pattern, d.replace);
    return scrubbed !== s;
  }).map((d) => d.name);
}

/**
 * Keep up to {@link MAX_CODES} well-formed diagnostic codes.
 * @param {*} list
 * @returns {string[]}
 */
function codes(list) {
  return (Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && CODE_PATTERN.test(x)).slice(0, MAX_CODES);
}

/**
 * Scrub, cut to `max`, and scrub again, one free-text field.
 * @param {*} value
 * @param {string} fallback
 * @param {number} max
 * @returns {string}
 */
function field(value, fallback, max) {
  const raw = value == null || value === '' ? fallback : String(value);
  // Scrub a bounded window wider than what is kept: cutting at `max` first
  // could leave a short token prefix no detector recognizes, while
  // scrubbing the whole input would hand the regexes unbounded text.
  // Scrub again after the cut: a cut that lands inside a credential's
  // placeholder (`password='[REDACT`) would otherwise leave a value the
  // verifier rightly refuses.
  let kept = scrub(scrub(raw.slice(0, max + SCRUB_MARGIN)).slice(0, max));
  // The re-scrub can push a field past `max` (`password=x` becomes
  // `password=[REDACTED]`). Cutting that back could split a placeholder
  // again, so trim to an earlier word boundary — or one character — until
  // the text fits, is stable under scrub, and the verifier finds nothing.
  // Judged in its JSON-wrapped form too, since that is what the bundle
  // verifier reads: a field ending in a bare `password=` reads, once the
  // string's closing `"` follows it, as an unclosed quoted value. And with
  // another line behind it, as in the bundle: a line that is only `--token`
  // reads there as a flag with the next line as its value.
  const unsafe = (t) => scrub(t) !== t || findSecrets(t).length > 0 || findSecrets(JSON.stringify(t)).length > 0
    || findSecrets(JSON.stringify([t, '-'], null, 2)).length > 0;
  while (kept.length > max || (kept && unsafe(kept))) {
    const cut = kept.slice(0, Math.min(kept.length - 1, max));
    const space = cut.search(/\s\S*$/);
    kept = space > 0 ? cut.slice(0, space) : cut;
  }
  return kept;
}

/** Most characters looked at, at the end of a log entry, for what it leaves open. */
const OPEN_WINDOW = 512;

/** How many entries behind a credential's name may hold its value. */
const VALUE_WITHIN = 3;

/** A log entry that ends where the value of a key or of a flag would begin. */
const ENDS_BEFORE_VALUE = new RegExp(`(?:(?:${CREDENTIAL_KEYS})\\\\*["']?[ \\t]*[:=]|(?:${PLAIN_FLAG}|${SETTING_FLAG})(?:[ \\t]*\\\\|${QUOTE}[ \\t]*,)?)$`, 'i');

/** {@link BLOCK_START} at the end of an entry. `#` with no blank behind it is more likely the value itself. */
const BLOCK_START_AT_END = `(?:${BLOCK_MARK}|#(?:[ \\t].*)?$)`;

/** One that ends where a YAML block begins. */
const ENDS_IN_BLOCK = new RegExp(`(?:${CREDENTIAL_KEYS})\\\\*["']?[ \\t]*:[ \\t]*${BLOCK_START_AT_END}`, 'i');

/** One that ends in a credential's name, with its value still to come in another field. */
const ENDS_IN_NAME = new RegExp(`${NAME_FIELD}${FIELDS_BETWEEN}\\s*,?$`, 'i');

/** What ends the search for that value: the field itself (first group), a closing brace, or the next name. */
const VALUE_OR_END = new RegExp(`${FIELD_START}(${VALUE_KEY})|}|${FIELD_START}(?:${NAME_KEYS})${FIELD_SEPARATOR}`, 'i');

/**
 * The value field in an entry of its own. A value that does not close may go on
 * over the further lines of its entry, so everything behind it belongs to it.
 */
const VALUE_FIELD = new RegExp(`(${FIELD_START}${VALUE_KEY})(?!\\s*${NO_VALUE})(?:${OPENING_QUOTE}(?:${INSIDE_QUOTES}(\\2\\3)|[\\s\\S]*)|${LISTED_NUMBER}|[\\s\\S]+)`, 'i');

/** One whose value is in the entries behind it. */
const ENDS_BEFORE_FIELD_VALUE = new RegExp(`${FIELD_START}${VALUE_KEY}(${BLOCK_START_AT_END})?$`, 'i');

/**
 * Redact what one log entry holds of a credential named in an entry before
 * it: a text of several lines often arrives as one entry per line. The raw
 * entries are read, since scrubbing one may take away what it ends in. Blank
 * entries stay and end nothing. Where every line has a time stamp in front,
 * all indents are equal, so of a YAML block only the first line is found.
 * @param {string[]} entries
 * @returns {string[]}
 */
function redactAcrossEntries(entries) {
  let whole = false; // the next entry is a value
  let block = -1; // the indent of the key whose block goes on, or -1
  let left = 0; // entries in which a named value may still come
  return entries.map((entry) => {
    const text = entry.trimEnd();
    if (!text) return entry;
    const line = text.slice(Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1);
    const indent = line.search(/[^ \t]/);
    const inBlock = block >= 0 && entry.search(/[^ \t]/) > block;
    let shown = entry;
    let end = line.slice(-OPEN_WINDOW);
    let opensBlock = ENDS_IN_BLOCK.test(end);
    let opensValue = opensBlock || ENDS_BEFORE_VALUE.test(end);
    if (whole || inBlock) shown = '[REDACTED]';
    else block = -1;
    if (left > 0) {
      left -= 1;
      const head = entry.slice(0, MAX_LOG_LINE + SCRUB_MARGIN);
      const found = VALUE_OR_END.exec(head);
      if (found) left = 0;
      if (found && found[1]) {
        // In what is kept of the entry without this: the value may hold what
        // another rule needs to find more, so nothing stays that would not else.
        if (shown === entry) shown = field(entry, '', MAX_LOG_LINE).replace(VALUE_FIELD, '$1$2$3[REDACTED]$4');
        const open = ENDS_BEFORE_FIELD_VALUE.exec(end);
        opensValue = opensValue || Boolean(open);
        opensBlock = opensBlock || Boolean(open && open[1]);
      }
    }
    if (opensBlock) block = inBlock ? block : indent;
    whole = opensValue;
    end = text.slice(-OPEN_WINDOW);
    if (ENDS_IN_NAME.test(end)) left = VALUE_WITHIN;
    return shown;
  });
}

/**
 * Build an allowlisted, scrubbed diagnostic bundle.
 * @param {{version?: string, platform?: string, mode?: string, healthCodes?: string[],
 *   errorCodes?: string[], logLines?: string[]}} input - Any other field is ignored.
 * @param {{includeLogs?: boolean, now?: number}} [opts] - Logs are omitted unless asked for.
 * @returns {{schema: number, createdAt: string, version: string, platform: string, mode: string,
 *   healthCodes: string[], errorCodes: string[], logLines?: string[]}}
 * @throws {TypeError} When `input` is not an object.
 * @throws {Error} `REDACTION_INCOMPLETE` if the verifier still finds a secret (a scrubber defect).
 */
function buildBundle(input, { includeLogs = false, now = Date.now() } = {}) {
  if (!input || typeof input !== 'object') throw new TypeError('diagnostics required');
  const bundle = {
    schema: BUNDLE_SCHEMA,
    createdAt: new Date(now).toISOString(),
    version: field(input.version, 'unknown', 80),
    platform: field(input.platform, 'unknown', 80),
    mode: field(input.mode, 'unknown', 40),
    healthCodes: codes(input.healthCodes),
    errorCodes: codes(input.errorCodes)
  };
  if (includeLogs) {
    const entries = (Array.isArray(input.logLines) ? input.logLines : []).slice(0, MAX_LOG_LINES).map((line) => (line == null ? '' : String(line)));
    bundle.logLines = redactAcrossEntries(entries).map((line) => field(line, '', MAX_LOG_LINE));
  }
  // Judged in the layout the issue body has, one value per line: on a single
  // line an open quote in one log line would pair with a quote in the next.
  const leftover = findSecrets(JSON.stringify(bundle, null, 2));
  if (leftover.length) {
    const err = new Error('REDACTION_INCOMPLETE');
    err.code = 'REDACTION_INCOMPLETE';
    err.detectors = leftover;
    throw err;
  }
  return bundle;
}

/**
 * The SHA-256 digest that binds a preview: repository, title and body.
 * @param {string} repo
 * @param {string} title
 * @param {string} body
 * @returns {string}
 */
function previewDigest(repo, title, body) {
  return crypto.createHash('sha256').update(`${repo}\n${title}\n${body}`).digest('hex');
}

/**
 * Render the exact issue a submission would file. Pure: no network call.
 * The code fence is one backtick longer than the longest backtick run in
 * the JSON, so no bundle content can close it.
 * @param {object} bundle - From {@link buildBundle}.
 * @param {string} repo - `owner/name`.
 * @returns {{repo: string, title: string, body: string, digest: string}}
 * @throws {TypeError} On a malformed repo or bundle.
 */
function previewIssue(bundle, repo) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new TypeError('invalid repo');
  if (!bundle || !Array.isArray(bundle.errorCodes)) throw new TypeError('bundle required');
  const json = JSON.stringify(bundle, null, 2);
  const longestRun = Math.max(0, ...(json.match(/`+/g) || []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const body = `${fence}json\n${json}\n${fence}`;
  const title = `[Support] ${bundle.errorCodes[0] || 'DIAGNOSTIC_REPORT'}`;
  return { repo, title, body, digest: previewDigest(repo, title, body) };
}

/**
 * File a previewed issue through `adapter`, only with matching consent.
 * Refusals return `{ok: false, code}` and never call the adapter:
 * `CONSENT_REQUIRED` (missing, unapproved, wrong scope/repo/digest,
 * expired, or no id), `REPO_NOT_ALLOWED`, `PREVIEW_CHANGED` (the preview
 * no longer hashes to its digest, or is no longer fully scrubbed),
 * `CONSENT_ALREADY_USED`. An adapter failure returns `SUBMIT_FAILED`.
 * @param {{preview: {repo: string, title: string, body: string, digest: string},
 *   consent: {approved: boolean, scope: string, repo: string, bundleDigest: string, expiresAt: number, consentId: string},
 *   adapter: (issue: {repo: string, title: string, body: string, idempotencyKey: string}) => Promise<{issueUrl: string}>,
 *   allowedRepos: string[], usedConsentIds: {has: (id: string) => boolean, add: (id: string) => *},
 *   now?: number}} args
 * @returns {Promise<{ok: true, issueUrl: string}|{ok: false, code: string, error?: string}>}
 * @throws {TypeError} When `adapter` is not a function, `allowedRepos` is not an array, or
 *   `usedConsentIds` is missing (a Set works; Wave 2 supplies a durable store).
 */
async function submitIssue({ preview, consent, adapter, allowedRepos, usedConsentIds, now = Date.now() } = {}) {
  if (typeof adapter !== 'function') throw new TypeError('adapter required');
  if (!Array.isArray(allowedRepos)) throw new TypeError('allowedRepos required');
  // Required, not optional: an omitted ledger would let the same consent
  // file twice, so "at most once" holds only if every caller supplies one.
  if (!usedConsentIds || typeof usedConsentIds.has !== 'function' || typeof usedConsentIds.add !== 'function') {
    throw new TypeError('usedConsentIds required');
  }
  if (!preview || typeof preview !== 'object') return { ok: false, code: 'CONSENT_REQUIRED' };
  if (!consent || consent.approved !== true || consent.scope !== CONSENT_SCOPE
      || consent.repo !== preview.repo || consent.bundleDigest !== preview.digest
      || !Number.isFinite(consent.expiresAt) || consent.expiresAt <= now
      || typeof consent.consentId !== 'string' || !consent.consentId) {
    return { ok: false, code: 'CONSENT_REQUIRED' };
  }
  if (!allowedRepos.includes(preview.repo)) return { ok: false, code: 'REPO_NOT_ALLOWED' };
  if (typeof preview.title !== 'string' || typeof preview.body !== 'string'
      || previewDigest(preview.repo, preview.title, preview.body) !== preview.digest
      || scrub(preview.title) !== preview.title || scrub(preview.body) !== preview.body) {
    return { ok: false, code: 'PREVIEW_CHANGED' };
  }
  if (usedConsentIds.has(consent.consentId)) return { ok: false, code: 'CONSENT_ALREADY_USED' };
  usedConsentIds.add(consent.consentId);
  let result;
  try {
    result = await adapter({ repo: preview.repo, title: preview.title, body: preview.body, idempotencyKey: consent.consentId });
  } catch (error) {
    const message = scrub(error && error.message ? error.message : String(error));
    // The message came from outside; if the verifier still finds anything
    // in it after scrubbing, report nothing of it.
    return { ok: false, code: 'SUBMIT_FAILED', error: findSecrets(message).length ? GENERIC_SUBMIT_ERROR : message };
  }
  if (!result || typeof result.issueUrl !== 'string' || !result.issueUrl) return { ok: false, code: 'SUBMIT_FAILED', error: 'adapter returned no issue URL' };
  return { ok: true, issueUrl: result.issueUrl };
}

module.exports = {
  BUNDLE_SCHEMA,
  MAX_LOG_LINES,
  MAX_LOG_LINE,
  MAX_CODES,
  CONSENT_SCOPE,
  GENERIC_SUBMIT_ERROR,
  DETECTORS,
  scrub,
  findSecrets,
  buildBundle,
  previewIssue,
  submitIssue
};
