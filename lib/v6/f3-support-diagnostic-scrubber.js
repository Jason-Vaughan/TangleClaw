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
 * one: a stage or a short number, two of them at most (`API_KEY_2`,
 * `GITHUB_TOKEN_PROD`, `password1`). The list is closed, because another end
 * makes the name a figure a diagnosis needs (`token_count`).
 */
const NAME_ENDS = '(?:[_-]?(?:prod(?:uction)?|dev(?:elopment)?|stag(?:e|ing)|test|[0-9]{1,4})){0,2}';

/** Words that name a password, as a regex alternation. */
const PASSWORD_WORDS = 'passwords?|passwd|passphrase|secrets?';

/** Every other word that names a credential, as a regex alternation. */
const OTHER_WORDS = 'token|(?:api|access|private|secret|signing|encryption)[_-]?key|credentials?|authorization|cookie';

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
const CREDENTIAL_KEYS = `(?:${PASSWORD_WORDS})${NAME_ENDS}(?:[_-][A-Za-z0-9_-]{0,100})?|passwordhash`
  + `|(?:${OTHER_WORDS}|(?<=[A-Za-z0-9])_(?:pass|pwd))${NAME_ENDS}|(?<![A-Za-z0-9])_auth`;

/**
 * What stands between a credential key and its value: the key's own closing
 * quote, behind any number of backslashes (JSON text nested in JSON text
 * adds more at every level), then `:` or `=`.
 */
const KEY_SEPARATOR = '\\\\*["\']?\\s*[:=]\\s*';

/**
 * The name of a command-line flag that takes a credential (`--db-password`):
 * a credential's name must END it, so `--token-limit` and `--password-file` are
 * others. It is found by that name and looks back a bounded distance for the
 * dashes, and for `opening` in front of them.
 * @param {string} opening - A regex for what stands in front of the dashes.
 * @returns {string}
 */
const flagName = (opening) => `(?<=${opening}--[A-Za-z0-9_-]{0,40})((?:${PASSWORD_WORDS}|${OTHER_WORDS}|_pass|_pwd)${NAME_ENDS})`;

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

/** A word that ends in the name of a credential key, split in front of the last such name. */
const ENDS_IN_KEY = new RegExp(`^([\\s\\S]*[^_-])([_-]*(?:${CREDENTIAL_KEYS}))$`, 'i');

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
 *
 * New rules go into {@link FORMS}, not in between these: a rule placed here
 * can take away the name that a later one needs to find its value.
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
  // A YAML block value (`password: |`), also behind a tag. What stands behind the
  // colon is never kept as a comment: in another kind of file it is the
  // value. The next line that is not blank always goes, whatever its indent;
  // then every line that is indented deeper than the key's line does.
  {
    name: 'yaml-block',
    pattern: new RegExp(`^([ \\t]*)(?![ \\t])([^\\r\\n]*?(?:${CREDENTIAL_KEYS})\\\\*["']?[ \\t]*:[ \\t]*)(?:(?:[!&][^\\s]*[ \\t]+){0,2}[|>][-+0-9]{0,3}[ \\t]*(?:#[^\\r\\n]*)?$|#[^\\r\\n]*)`
      + '(?:[\\r\\n]\\s*[^\\s][^\\r\\n]*(?:\\r?\\n[ \\t]*(?=[\\r\\n])|\\r?\\n\\1[ \\t]+[^\\s][^\\r\\n]*)*)?', 'gim'),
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
  // The rules for a value without `:` or `=` stand behind the key rules,
  // which take more: `--token secret=two words` must not end at the blank.
  // A flag behind a flag is not its value. What may follow a placeholder is
  // the quote that closes the text around the command.
  {
    name: 'command-flag',
    pattern: new RegExp(`${flagName('(?<![A-Za-z0-9])')}(${BLANKS})(?!\\s|\\\\\\r?\\n|--[A-Za-z]|\\[REDACTED\\]\\\\*["'],?[ \\t]*$)${SHELL_WORD}`, 'gim'),
    replace: '$1$2[REDACTED]'
  },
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
    pattern: /\bcurl(?=\s)(?:[^\r\n\\]|\\(?:\r\n|[\s\S])?)*/gi,
    replace: (command) => command.replace(CURL_USER, (match, flag, word) => (word.includes(':') ? `${flag}[REDACTED]` : match))
  },
  // Only with its own closing tag: `https://<token>@host` is a placeholder.
  {
    name: 'xml-element',
    pattern: new RegExp(`(<([A-Za-z0-9_.:-]{0,40}?(?:${CREDENTIAL_KEYS}))(?:\\s[^<>]{0,200})?>\\s*)[^<\\s][^<\\r\\n]*(?=(?:[\\r\\n]\\s*)?<\\\\*/\\2\\s*>)`, 'gi'),
    replace: '$1[REDACTED]'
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

/** What a rule puts in the place of a value, as a regex. */
const PLACEHOLDER = String.raw`\[REDACTED(?:_PRIVATE_KEY)?\]`;

/** {@link NAME_ENDS} with at least one more end among them: `ci`, `qa` or a version (`GITHUB_TOKEN_CI`, `token_v2`), whose further digits are such an end too. */
const MORE_ENDS = `${NAME_ENDS}[_-]?(?:ci|qa|v[0-9])${NAME_ENDS}`;

/** The names of a credential that only {@link MORE_ENDS} makes known, as a regex alternation. */
const MORE_KEYS = `(?:${PASSWORD_WORDS}|${OTHER_WORDS}|(?<=[A-Za-z0-9])_(?:pass|pwd))${MORE_ENDS}`;

/** Every name of a credential. */
const ANY_KEY = `(?:${CREDENTIAL_KEYS}|${MORE_KEYS})`;

/** The words that may end the name of a flag which takes a credential. */
const FLAG_WORDS = `(?:${PASSWORD_WORDS}|${OTHER_WORDS}|_pass|_pwd)`;

/** Such a flag with one of {@link MORE_ENDS} (`--token-ci`). */
const MORE_FLAG = `(?<=(?<![A-Za-z0-9])--[A-Za-z0-9_-]{0,40})${FLAG_WORDS}${MORE_ENDS}`;

/** A setting whose path ends in a credential's name (`--set db.password`). */
const SETTING_FLAG = `(?<=(?<![A-Za-z0-9])--set(?:-string)?[ \\t]{1,8}[A-Za-z0-9_.-]{0,80})${FLAG_WORDS}(?:${MORE_ENDS}|${NAME_ENDS})`;

/** A quote, behind the backslashes that JSON text in JSON text puts there. */
const QUOTE = String.raw`\\*["'\x60]`;

/** What stands between two arguments in a list, behind the first one's name. */
const LIST_SEPARATOR = String.raw`${QUOTE}\s*,(?:\s|\\+[nrt])*`;

/**
 * The name of a credential whose value is a placeholder already, with what may
 * open it. A value without a closing mark of its own ends in front of it, so
 * that no rule of {@link FORMS} takes the name of another value.
 */
const STOP = String.raw`[\s,;{"'\x60\\<([]{0,4}(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,60}?(?:${ANY_KEY}|value)`
  + String.raw`(?:${KEY_SEPARATOR}|${BLANKS}|${LIST_SEPARATOR}|(?:\s[^<>]{0,200})?>\s*)(?:${QUOTE})?\[REDACTED`;

/** A word of a command as {@link SHELL_WORD}, but one that ends at {@link STOP} where no quote closes it. */
const WORD = String.raw`(?:(?!${STOP})(?:\\{1,15}["'](?:\\[\s\S]|(?!${STOP})[^\\"\r\n])*|\\[\s\S]?|"(?:\\[\s\S]|[^\\"\r\n])*"|'[^'\r\n]*'`
  + String.raw`|["'](?:(?!${STOP})[^\r\n])*|[^\s"'\\]))+`;

/** The mark of a YAML block value, also behind a tag, up to the end of its line. */
const BLOCK_MARK = String.raw`(?:[!&][^\s]*[ \t]+){0,2}[|>][-+0-9]{0,3}[ \t]*(?:#[^\r\n]*)?$`;

/**
 * A YAML block value, as in the rule `yaml-block`, for a pattern that names
 * the indent of the key's line `indent`. The first line always belongs to it,
 * unless it is a name of its own that is not indented deeper.
 */
const BLOCK = String.raw`(?:${BLOCK_MARK}|#[^\r\n]*)(?:[\r\n]\s*(?:(?<=[\r\n]\k<indent>[ \t]+)|(?!${STOP}))[^\s][^\r\n]*`
  + String.raw`(?:\r?\n[ \t]*(?=[\r\n])|\r?\n\k<indent>[ \t]+[^\s][^\r\n]*)*)?`;

/** What opens a quoted value: the backslashes in front of its quote, and the quote. */
const OPENING = String.raw`(?<slashes>\\{0,15})(?<quote>["'\x60])`;

/** What closes it. The same quote with more backslashes is one inside the value. */
const CLOSING = String.raw`\k<slashes>\k<quote>`;

/** One step inside it. */
const INSIDE = String.raw`(?:[^\\"'\x60\r\n]|\\+(?![\\"'\x60])|\\*(?!\k<quote>)["'\x60]|\k<slashes>\\+\k<quote>)`;

/** `null`, `true` and `false` are no value to redact. */
const NO_VALUE = String.raw`(?:null|true|false)(?=\s*(?:[,}\]]|$))`;

/** A number in a list or an object. */
const LISTED_NUMBER = String.raw`[-+.0-9eE]+(?=\s*[,}\]])`;

/** The names of a field that holds a name (`{"name": "DB_PASSWORD", "value": "x"}`). */
const NAME_KEYS = '(?:parameter)?key|name';

/** Where a field may start. All these characters end a plain word too, so no word is read twice. */
const FIELD_START = String.raw`(?<![^\s,"'\x60\\{}[\]])`;

/** Between a field's name and its value. */
const FIELD_SEPARATOR = String.raw`(?:${QUOTE})?[ \t]*[:=][ \t]*`;

/** Between two fields of one object, one YAML item or one XML element. */
const FIELD_GAP = String.raw`(?:[\s,]|\\+[nrt]){1,60}(?:${QUOTE})?`;

/**
 * A text in quotes of one kind. One left open must not pair with the quote
 * that closes the JSON string of its log line.
 * @param {string} inside - A regex for the text.
 * @returns {string}
 */
const quoted = (inside) => String.raw`(?:"${inside}"|'${inside}'|\x60${inside}\x60|\\+["'\x60]${inside}\\+["'\x60])`;

/** A field that says that the one named `value` beside it holds a credential. */
const NAME_FIELD = String.raw`${FIELD_START}(?:${NAME_KEYS})${FIELD_SEPARATOR}`
  + String.raw`(?:${quoted(String.raw`[^"'\x60\\\r\n]{0,200}?${ANY_KEY}`)}|[^\s,"'\x60\\{}[\]]{0,200}?${ANY_KEY})`;

/** Up to three other fields between the two: a text, a number, true, false or null, without a brace or a bracket. */
const FIELDS_BETWEEN = String.raw`(?:${FIELD_GAP}${FIELD_START}(?!(?:${NAME_KEYS})(?![A-Za-z0-9_.-]))[A-Za-z_][A-Za-z0-9_.-]{0,40}${FIELD_SEPARATOR}`
  + String.raw`(?:${quoted(String.raw`[^"'\x60\\\r\n{}[\]]{0,200}`)}|[^\s,"'\x60\\{}[\]]{1,200})){0,3}`;

/** The name of the field that holds the value, with its separator. */
const VALUE_KEY = `(?:parameter)?value${FIELD_SEPARATOR}`;

/** {@link VALUE_KEY} behind a field that names a credential. */
const NAMED_VALUE = `(?=(?:parameter)?value)(?<=${NAME_FIELD}${FIELDS_BETWEEN}${FIELD_GAP})${VALUE_KEY}`;

/**
 * One rule of {@link FORMS}. It names what stands in front of a value and the
 * value; the value goes, and nothing but the placeholder comes in.
 * @param {string} name
 * @param {string} front - A regex for what stays.
 * @param {string} gone - One for what goes, right behind it.
 * @param {string} [flags]
 * @returns {{name: string, pattern: RegExp, replace: string}}
 */
const form = (name, front, gone, flags = 'gim') => ({ name, pattern: new RegExp(`(?<front>${front})(?<gone>${gone})`, flags), replace: '$<front>[REDACTED]' });

/**
 * A rule that looks only inside one stretch of the text.
 * @param {RegExp} stretch
 * @param {{name: string, pattern: RegExp, replace: string}} rule - From {@link form}.
 * @returns {{name: string, pattern: RegExp, replace: function(string): string}}
 */
const within = (stretch, rule) => ({ name: rule.name, pattern: stretch, replace: (match) => match.replace(rule.pattern, rule.replace) });

/**
 * The rule for a quoted value: up to its closing quote, or without one up to
 * {@link STOP} or the end of the line. A `"` behind the placeholder closes the
 * JSON string of a log line.
 * @param {string} name
 * @param {string} front - A regex for what stands in front of the quote.
 * @returns {{name: string, pattern: RegExp, replace: string}}
 */
const quotedValue = (name, front) => form(name, `${front}${OPENING}`,
  String.raw`(?!${PLACEHOLDER}(?:${CLOSING}|[ \t]*$|"))(?:${INSIDE}+(?=${CLOSING})|(?:(?!${STOP})${INSIDE})+)`);

/**
 * The rule for a plain value: a number in a list, or up to {@link STOP} or the
 * end of the line.
 * @param {string} name
 * @param {string} front - A regex for what stands in front of it.
 * @returns {{name: string, pattern: RegExp, replace: string}}
 */
const plainValue = (name, front) => form(name, front,
  String.raw`(?!\s|\\{0,15}["'\x60]|${NO_VALUE}|${PLACEHOLDER}(?:${QUOTE}|[ \t]*$|\s*[,}\]]))(?:${LISTED_NUMBER}|(?:(?!${STOP})[^\r\n])+)`);

/**
 * The second list of rules. {@link scrub} runs it on what {@link DETECTORS}
 * leaves, and its rules only remove ({@link form}), so no value can come back
 * that is gone without them. The narrow rules stand first: a plain value runs
 * to the end of its line and would take the names they look for.
 */
const FORMS = Object.freeze([
  // What is joined behind a password word that a token ran into may be the rest of the token.
  form('joined-rest', String.raw`(?<=\[REDACTED\])[_-]*(?:${PASSWORD_WORDS})(?!${NAME_ENDS}${KEY_SEPARATOR})${NAME_ENDS}`, '[_-][A-Za-z0-9_-]*'),
  // As `curl-user`. The word goes when a colon stands in it, or behind a quote in it.
  within(/\bcurl\.exe(?=\s)(?:[^\r\n\\]|\\(?:\r\n|[\s\S])?)*/gi, form('curl-exe-user',
    String.raw`(?<=\s)(?:-[A-Za-z]{0,8}?u(?:${BLANKS})?|--(?:proxy-)?user(?:=|${BLANKS}))`,
    String.raw`(?!\s|\\\r?\n)(?=[^\s"']*(?:["'][^\r\n]{0,200}?)?:)${WORD}`)),
  // A CDATA section needs no closing tag, but its own tag on one line. A closed one is looked for within a
  // fixed length, or many open ones would each read to the end of the text.
  form('xml-section', String.raw`<(?<tag>[A-Za-z0-9_.:-]{0,40}?${ANY_KEY})(?:\s[^<>]{0,200})?>\s*`,
    String.raw`(?<=<[^<>\r\n]{0,260}>\s*)<!\[CDATA\[(?:(?:(?!\]\]>)[\s\S]){0,4000}\]\]>|(?:(?!${STOP})[\s\S])+)`
      + String.raw`|(?!${PLACEHOLDER}\s*<)[^<\s][^<\r\n]*(?=(?:[\r\n]\s*)?<\\*/\k<tag>\s*>)`),
  form('command-word', `(?:${MORE_FLAG}|${SETTING_FLAG})${BLANKS}`,
    String.raw`(?!\s|\\\r?\n|--[A-Za-z]|${PLACEHOLDER}(?:${QUOTE}|\s|$)|${STOP})${WORD}`),
  quotedValue('command-list', String.raw`(?<=["'\x60]--[A-Za-z0-9_-]{0,40})${FLAG_WORDS}${MORE_ENDS}${LIST_SEPARATOR}(?!${QUOTE}--[A-Za-z])`),
  // A field named `value` beside one that holds a credential's name: JSON,
  // YAML, XML attributes, or as Node prints it. The name stays.
  form('named-value-block', String.raw`^(?<indent>[ \t]*)${NAMED_VALUE}`, BLOCK),
  quotedValue('named-value-quoted', `${FIELD_START}${NAMED_VALUE}`),
  plainValue('named-value', `${FIELD_START}${NAMED_VALUE}`),
  // The same with the value first.
  form('value-before-name-quoted', `${FIELD_START}${VALUE_KEY}${OPENING}`, String.raw`(?!${PLACEHOLDER}${CLOSING})${INSIDE}+(?=${CLOSING}${FIELDS_BETWEEN}${FIELD_GAP}${NAME_FIELD})`),
  form('value-before-name', `${FIELD_START}${VALUE_KEY}`, String.raw`(?!${NO_VALUE})[^\s,"'\x60\\{}[\]]+(?=${FIELDS_BETWEEN}${FIELD_GAP}${NAME_FIELD})`),
  form('more-keys-block', String.raw`^(?<indent>[ \t]*)(?![ \t])[^\r\n]*?${MORE_KEYS}\\*["']?[ \t]*:[ \t]*`, BLOCK),
  quotedValue('more-keys-quoted', `${MORE_KEYS}${KEY_SEPARATOR}`),
  plainValue('more-keys', `${MORE_KEYS}${KEY_SEPARATOR}`)
]);

/** Most passes {@link scrub} makes over a list of rules. Ordinary text needs two: one that redacts, one that finds nothing left. */
const MAX_PASSES = 8;

/**
 * Replace what {@link DETECTORS} recognizes. A replacement can take away a
 * character that kept an earlier detector from matching, so the detectors run
 * again until a pass changes nothing.
 * @param {*} value - Coerced to a string.
 * @returns {string}
 */
function scrubKnown(value) {
  let text = String(value);
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const before = text;
    for (const d of DETECTORS) text = text.replace(d.pattern, d.replace);
    if (text === before) break;
  }
  return text;
}

/**
 * Replace every secret, identifier and personal detail that {@link DETECTORS}
 * and then {@link FORMS} recognize with a placeholder. Idempotent: scrubbing
 * scrubbed text changes nothing. A text that still changes after the last
 * pass is replaced as a whole.
 * @param {*} value - Coerced to a string.
 * @returns {string}
 */
function scrub(value) {
  let text = String(value);
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const before = text;
    text = scrubKnown(text);
    for (const f of FORMS) text = text.replace(f.pattern, f.replace);
    if (text === before) return text;
  }
  return '[REDACTED]';
}

/**
 * The names of the rules in `rules` that still find something in `text`.
 * @param {*} text - Coerced to a string.
 * @param {ReadonlyArray<{name: string, pattern: RegExp, replace: (string|Function)}>} rules
 * @returns {string[]}
 */
function _found(text, rules) {
  const s = String(text);
  return rules.filter((d) => {
    d.pattern.lastIndex = 0;
    const scrubbed = s.replace(d.pattern, d.replace);
    return scrubbed !== s;
  }).map((d) => d.name);
}

/**
 * The redaction verifier: the names of every rule of both lists that still
 * finds something in `text`. An empty list means nothing recognizable remains.
 * @param {*} text - Coerced to a string.
 * @returns {string[]}
 */
function findSecrets(text) {
  return _found(text, [...DETECTORS, ...FORMS]);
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
 * Shorten a scrubbed field until it fits and is safe.
 * @param {string} text
 * @param {number} max
 * @param {function(string): string} clean - What scrubbed it.
 * @param {function(string): string[]} find - What judges it.
 * @returns {string}
 */
function _fitted(text, max, clean, find) {
  // The re-scrub can push a field past `max` (`password=x` becomes
  // `password=[REDACTED]`). Cutting that back could split a placeholder
  // again, so trim to an earlier word boundary — or one character — until
  // the text fits, is stable under scrub, and the verifier finds nothing.
  // Judged in its JSON-wrapped form too, since that is what the bundle
  // verifier reads: a field ending in a bare `password=` reads, once the
  // string's closing `"` follows it, as an unclosed quoted value. And with
  // another line behind it, as in the bundle: a line that is only `--token`
  // reads there as a flag with the next line as its value.
  const unsafe = (t) => clean(t) !== t || find(t).length > 0 || find(JSON.stringify(t)).length > 0
    || find(JSON.stringify([t, '-'], null, 2)).length > 0;
  let kept = text;
  while (kept.length > max || (kept && unsafe(kept))) {
    const cut = kept.slice(0, Math.min(kept.length - 1, max));
    const space = cut.search(/\s\S*$/);
    kept = space > 0 ? cut.slice(0, space) : cut;
  }
  return kept;
}

/**
 * One free-text field as {@link DETECTORS} alone leaves it: scrubbed, cut to
 * `max`, and scrubbed again.
 * @param {*} value
 * @param {string} fallback
 * @param {number} max
 * @returns {string}
 */
function fieldKnown(value, fallback, max) {
  const raw = value == null || value === '' ? fallback : String(value);
  // Scrub a bounded window wider than what is kept: cutting at `max` first
  // could leave a short token prefix no detector recognizes, while
  // scrubbing the whole input would hand the regexes unbounded text.
  // Scrub again after the cut: a cut that lands inside a credential's
  // placeholder (`password='[REDACT`) would otherwise leave a value the
  // verifier rightly refuses.
  const kept = scrubKnown(scrubKnown(raw.slice(0, max + SCRUB_MARGIN)).slice(0, max));
  return _fitted(kept, max, scrubKnown, (t) => _found(t, DETECTORS));
}

/**
 * {@link FORMS} on what {@link fieldKnown} keeps of a field.
 * @param {string} kept
 * @param {number} max
 * @returns {string}
 */
function _finished(kept, max) {
  return _fitted(scrub(kept), max, scrub, findSecrets);
}

/** Most characters looked at, at the end of a log entry, for what it leaves open. */
const OPEN_WINDOW = 512;

/** How many entries behind a credential's name may hold its value. */
const VALUE_WITHIN = 3;

/** The flags of a command that take a credential. */
const ANY_FLAG = `(?:${flagName('(?<![A-Za-z0-9])')}|${MORE_FLAG}|${SETTING_FLAG})`;

/** A log entry that ends where the value of a key or of a flag would begin. */
const ENDS_BEFORE_VALUE = new RegExp(String.raw`(?:${ANY_KEY}\\*["']?[ \t]*[:=]|${ANY_FLAG}(?:[ \t]*\\|${QUOTE}[ \t]*,)?)$`, 'i');

/** The start of a YAML block at the end of an entry. `#` with no blank behind it is more likely the value itself. */
const BLOCK_AT_END = String.raw`(?:${BLOCK_MARK}|#(?:[ \t].*)?$)`;

/** One that ends where a YAML block begins. */
const ENDS_IN_BLOCK = new RegExp(String.raw`${ANY_KEY}\\*["']?[ \t]*:[ \t]*${BLOCK_AT_END}`, 'i');

/** One that ends in a credential's name, with its value still to come in another field. */
const ENDS_IN_NAME = new RegExp(String.raw`${NAME_FIELD}${FIELDS_BETWEEN}\s*,?$`, 'i');

/** What ends the search for that value: the field itself (first group), a closing brace, or the next name. */
const VALUE_OR_END = new RegExp(`${FIELD_START}(${VALUE_KEY})|}|${FIELD_START}(?:${NAME_KEYS})${FIELD_SEPARATOR}`, 'i');

/** One whose value is in the entries behind it. */
const ENDS_BEFORE_FIELD_VALUE = new RegExp(`${FIELD_START}${VALUE_KEY}(${BLOCK_AT_END})?$`, 'i');

/** Where the value field of an entry starts. */
const VALUE_FIELD = new RegExp(`${FIELD_START}${VALUE_KEY}`, 'i');

/**
 * The value at the start of a text that begins with its field. One that does
 * not close may go on over the further lines of its entry, so everything
 * behind it belongs to it.
 */
const ENTRY_VALUES = Object.freeze([
  form('entry-value-quoted', String.raw`(?<![\s\S])${VALUE_KEY}${OPENING}`, String.raw`(?!${CLOSING})(?:${INSIDE}+(?=${CLOSING})|[\s\S]+)`, 'im'),
  form('entry-value', String.raw`(?<![\s\S])${VALUE_KEY}`, String.raw`(?![ \t]|\s*${NO_VALUE}|\\{0,15}["'\x60]|\s*${PLACEHOLDER}\s*[,}\]]*\s*(?![\s\S]))(?:${LISTED_NUMBER}|[\s\S]+)`, 'im')
]);

/**
 * Take the value out of the first value field of an entry.
 * @param {string} kept
 * @returns {string}
 */
function _withoutValue(kept) {
  const at = kept.search(VALUE_FIELD);
  return at < 0 ? kept : kept.slice(0, at) + ENTRY_VALUES.reduce((text, f) => text.replace(f.pattern, f.replace), kept.slice(at));
}

/**
 * Redact what one log entry holds of a credential named in an entry before
 * it: a text of several lines often arrives as one entry per line. What an
 * entry ends in is read in the raw one, since scrubbing may take that away;
 * what goes is taken out of what is kept of it. Blank entries stay and end
 * nothing. Where every line has a time stamp in front, all indents are equal,
 * so of a YAML block only the first line is found.
 * @param {string[]} entries - The raw log entries.
 * @param {string[]} kept - The same from {@link fieldKnown}.
 * @returns {string[]}
 */
function redactAcrossEntries(entries, kept) {
  let whole = false; // the next entry is a value
  let block = -1; // the indent of the key whose block goes on, or -1
  let left = 0; // entries in which a named value may still come
  return entries.map((entry, i) => {
    const text = entry.trimEnd();
    if (!text) return kept[i];
    const line = text.slice(Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1);
    const inBlock = block >= 0 && entry.search(/[^ \t]/) > block;
    const gone = whole || inBlock;
    let shown = gone ? '[REDACTED]' : kept[i];
    const end = line.slice(-OPEN_WINDOW);
    let opensBlock = ENDS_IN_BLOCK.test(end);
    let opensValue = opensBlock || ENDS_BEFORE_VALUE.test(end);
    if (left > 0) {
      left -= 1;
      const found = VALUE_OR_END.exec(entry.slice(0, MAX_LOG_LINE + SCRUB_MARGIN));
      if (found) left = 0;
      if (found && found[1]) {
        if (!gone) shown = _withoutValue(shown);
        const open = ENDS_BEFORE_FIELD_VALUE.exec(end);
        opensValue = opensValue || Boolean(open);
        opensBlock = opensBlock || Boolean(open && open[1]);
      }
    }
    if (!gone) block = -1;
    if (opensBlock && !inBlock) block = line.search(/[^ \t]/);
    whole = opensValue;
    if (ENDS_IN_NAME.test(text.slice(-OPEN_WINDOW))) left = VALUE_WITHIN;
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
    version: _finished(fieldKnown(input.version, 'unknown', 80), 80),
    platform: _finished(fieldKnown(input.platform, 'unknown', 80), 80),
    mode: _finished(fieldKnown(input.mode, 'unknown', 40), 40),
    healthCodes: codes(input.healthCodes),
    errorCodes: codes(input.errorCodes)
  };
  if (includeLogs) {
    const entries = (Array.isArray(input.logLines) ? input.logLines : []).slice(0, MAX_LOG_LINES).map((line) => (line == null ? '' : String(line)));
    const kept = entries.map((line) => fieldKnown(line, '', MAX_LOG_LINE));
    bundle.logLines = redactAcrossEntries(entries, kept).map((line) => _finished(line, MAX_LOG_LINE));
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
  FORMS,
  scrub,
  scrubKnown,
  fieldKnown,
  findSecrets,
  buildBundle,
  previewIssue,
  submitIssue
};
