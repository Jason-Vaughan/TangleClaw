'use strict';

/**
 * Cross-engine Builder `gh pr merge` role guard (#2601, Architect Ruling
 * A2601, `v5.61.0` Car 61-A Slice 1).
 *
 * `gh pr merge` talks directly to the GitHub API and triggers no local git
 * `pre-push` hook (`lib/control-hooks.js:12-13`), and a tracked
 * `.claude/settings.json` hook is engine-specific and shared across every
 * clone -- neither stops a Builder/Reviewer/Architect/Coordinator lane from
 * merging its own PR, which Rule #282 reserves for the Integrator alone.
 *
 * The classifier and evaluator are pure. The generated gh and curl
 * wrappers obtain any standalone decision from the launch service on
 * each merge. Neither a project file nor an environment flag grants it.
 *
 * {@link createRoleGuardWrapperScripts} (Slice 2, #2866) also writes a
 * `tmux` wrapper into the same PATH-wrapper directory (#2946, Architect
 * Ruling A506-W2HF-SCOPE-R2) -- an unrelated hazard (a bare `tmux
 * kill-server` taking down the whole fleet, not a disallowed PR merge)
 * riding the same already-wired PATH interception point, evaluated by
 * `lib/tmux-guard.js`'s own classifier rather than this module's.
 *
 * @module lib/merge-role-guard
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** Role categories this module recognizes, resolved from either an explicit `role` or a lane id. */
const ROLE_CATEGORIES = Object.freeze(['builder', 'reviewer', 'architect', 'pm', 'integrator']);

/** The role categories Rule #282 forbids from merging a PR. */
const FORBIDDEN_ROLE_CATEGORIES = Object.freeze(['builder', 'reviewer', 'architect', 'pm']);

/** The only merge method `gh pr merge`/the REST merge endpoint may use (Rule #282: a true merge commit, never squash or rebase). */
const ALLOWED_MERGE_METHOD = 'merge';

/** Every merge method this module recognizes in a candidate command. */
const MERGE_METHODS = Object.freeze(['merge', 'squash', 'rebase']);

/**
 * The lanes of TangleClaw's own fleet (#4404, charter v6.9.1 item 6, Architect
 * ruling A-691-4404-1 §3: "true merge only for TangleClaw with zero
 * transition gap"). A lane matching this merges by a true merge commit
 * whatever the checkout it stands in configures: the restriction lives in the
 * guard itself, so it is in force the moment this code runs and no
 * configuration file, tracked or not, and no per-call option can open a gap
 * in it.
 * @type {RegExp}
 */
const TRUE_MERGE_ONLY_LANE_RE = /^TC-Lane-/i;

/**
 * Repositories that merge only by a true merge commit wherever this guard
 * resolves one of them as a command's target (#4404, A-691-4404-1 §3):
 * TangleClaw itself, under Rule #282, from any checkout and under any
 * checkout preference. A repository identity is `host/owner/name`
 * ({@link _identity}), so the same owner and name on another host is a
 * different repository with no floor of its own here (A-691-4449-1 §2).
 * Compared case-insensitively; a bare `owner/name` is read as this host's
 * default, `github.com`, the way `gh` itself reads one.
 * @type {ReadonlyArray<string>}
 */
const TRUE_MERGE_ONLY_REPOS = Object.freeze(['github.com/Jason-Vaughan/TangleClaw']);

/** The host a repository named without one (`OWNER/REPO`, a bare `repos/...` path) belongs to, as `gh` assumes when `GH_HOST` is unset. */
const DEFAULT_REPO_HOST = 'github.com';

/**
 * Standalone method ceilings. These names never confer authority,
 * each with the merge methods its own authorized convention allows (Rule
 * #399: TiLT v2 merges only by a true merge commit; Rule #401: Monad-1 by a
 * true merge or a squash), (#4404, A-691-4449-1 §1). Keyed on the lane: the
 * convention belongs to the project's identity, not to whichever repository
 * a command names, so it holds with a resolved policy and without one. It is
 * a bound like the TangleClaw floors: intersected with a checkout's list and
 * with the floors, never widened by a list or a per-call allowance. Module-
 * internal on purpose; the public surface is the resolved policy (`source`
 * `standalone-convention`, `basis` `standalone-named`) and the verdict.
 * @type {ReadonlyArray<{lane: RegExp, label: string, methods: ReadonlyArray<string>}>}
 */
const NAMED_STANDALONE_LIMITS = Object.freeze([
  Object.freeze({ lane: /^TiLT[- ]v2$/i, label: 'TiLT v2', methods: Object.freeze(['merge']) }),
  Object.freeze({ lane: /^Monad-1$/i, label: 'Monad-1', methods: Object.freeze(['merge', 'squash']) })
]);

/** The kinds a resolved merge-method policy can be ({@link resolveMergePolicy}). */
const MERGE_POLICY_KINDS = Object.freeze(['unrestricted', 'restricted', 'undeterminable']);

/**
 * `gh pr merge` options that take a value (gh's own flag set), so the token
 * after one of them is that option's value and never a method selection or
 * a positional argument -- `--body --squash` is a body reading "--squash".
 * Short letters are listed in {@link PR_MERGE_VALUE_SHORT} for clusters.
 * @type {ReadonlySet<string>}
 */
const PR_MERGE_VALUE_OPTIONS = Object.freeze(new Set(['-A', '--author-email', '-b', '--body', '-F', '--body-file', '--match-head-commit', '-t', '--subject', '-R', '--repo']));
/** The short letters of {@link PR_MERGE_VALUE_OPTIONS}, for a cluster such as `-sb "text"`. */
const PR_MERGE_VALUE_SHORT = 'AbFtR';
/** `gh api` options that take a value. @type {ReadonlySet<string>} */
const GH_API_VALUE_OPTIONS = Object.freeze(new Set(['-f', '--raw-field', '-F', '--field', '-H', '--header', '-X', '--method', '--hostname', '-q', '--jq', '-t', '--template', '--input', '--cache', '-p', '--preview']));
/** `curl` options that take a value, the ones a merge request plausibly carries. @type {ReadonlySet<string>} */
const CURL_VALUE_OPTIONS = Object.freeze(new Set(['-X', '--request', '-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json', '-H', '--header', '-u', '--user', '-o', '--output', '-w', '--write-out', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie', '-c', '--cookie-jar', '-m', '--max-time', '--connect-timeout', '--retry', '-T', '--upload-file', '-K', '--config', '--url', '-x', '--proxy']));
/** The `curl` options whose value is the request body, where `merge_method` is read from. @type {ReadonlySet<string>} */
const CURL_DATA_OPTIONS = Object.freeze(new Set(['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json']));

/** The per-project file a checkout configures its merge methods in. */
const PROJECT_CONFIG_RELATIVE = path.join('.tangleclaw', 'project.json');

/**
 * `gh pr merge`'s own documented short aliases for each method
 * (`gh pr merge --help`: `-m`/`--merge`, `-s`/`--squash`, `-r`/`--rebase`) --
 * checked in addition to the long form, never instead of it (PRR-B I-Gate
 * Round 1 #1 on PR #2865: `gh pr merge 123 -s` bypassed `MERGE_METHOD_FORBIDDEN`
 * entirely, since only `--squash`/`--rebase` were recognized).
 * @type {Readonly<Record<string, string>>}
 */
const SHORT_METHOD_FLAGS = Object.freeze({ m: 'merge', s: 'squash', r: 'rebase' });

/**
 * Labels standing in for a target value the guard could not read as a
 * repository (#4404, PRR-A and PRR-B on PR #4449): that a target was named
 * is kept as evidence; its raw value never is, in results, summaries or
 * logs.
 */
const UNREADABLE_VALUE = '(unreadable)';
const UNREADABLE_FLAG = '(unreadable --repo)';
const UNREADABLE_URL = '(unreadable URL)';
const UNREADABLE_PATH = '(unreadable path)';
const UNREADABLE_ENV = '(unreadable GH_REPO)';
const UNREADABLE_HOSTNAME = '(unreadable --hostname)';
const UNREADABLE_HOST_ENV = '(unreadable GH_HOST)';
/** @param {unknown} repo @returns {boolean} Whether a piece of target evidence is one of the labels above rather than an identity. */
function _isUnreadableLabel(repo) { return typeof repo === 'string' && repo.startsWith('('); }
/** The shell tokens that end one command and begin the next in a text command line. @type {ReadonlySet<string>} */
const SHELL_SEPARATORS = Object.freeze(new Set([';', '&&', '||', '|']));
/** A pull-request merge endpoint, as a `gh api` path or the path of a REST URL (query and fragment removed first). */
const MERGE_ENDPOINT_RE = /\/pulls\/[^/\s]+\/merge\/?$/i;
/** The published order of target evidence kinds in conflict details and refusal records. */
const EVIDENCE_KIND_RANK = Object.freeze({ flag: 0, url: 1, path: 2, host: 3, env: 4 });
/** @param {unknown} identity @returns {string|null} The host segment of a readable `host/owner/name` identity; null for a label or anything else. */
function _hostOf(identity) { return typeof identity === 'string' && !_isUnreadableLabel(identity) && identity.includes('/') ? identity.slice(0, identity.indexOf('/')) : null; }
/** @param {{kind: string, source?: string}} piece @returns {string} How a piece of evidence is named in a conflict detail: its kind, the environment's host marked as such. */
function _evidenceName(piece) { return piece.kind === 'host' && piece.source === 'env' ? 'host (GH_HOST)' : piece.kind; }
/** A bare `gh api` pull-request path on the inherited repository, both placeholders as gh spells them. */
const PLACEHOLDER_ENDPOINT_RE = /^\/?repos\/\{owner\}\/\{repo\}\/pulls\//i;

/**
 * A refusal, in the one shape this module always answers with.
 * @param {string} code
 * @param {string} message
 * @returns {{ok: false, code: string, message: string}}
 */
function _refuse(code, message) {
  return { ok: false, code, message };
}

/**
 * Only fleet Integrators have this role. A standalone permission can never
 * authorize a hold override, which also uses _resolveRoleCategory.
 * @type {RegExp}
 */
const INTEGRATOR_LANE_RE = /^[A-Za-z0-9]+-(?:Lane-)?INT$/i;

/**
 * The reviewer (PRR) / independent-observer (Obsr) role regex, generalized
 * across fleets the same way {@link INTEGRATOR_LANE_RE} is (#3110, PRR-B
 * I-Gate R1 BLOCKING 2): `<fleet>-PRR(-<suffix>)?` or `<fleet>-Lane-PRR...`
 * for a fleet whose lane names include the segment (`TC-Lane-PRR-A`), and
 * the same for `Obsr` (`TC-Lane-Obsr`, `TV-Obsr`, `Medusa-Obsr`) -- there is
 * no separate `observer` role category, so an Obsr lane resolves as
 * `reviewer` too, the one other role this module treats as independent
 * review.
 * @type {RegExp}
 */
const REVIEWER_LANE_RE = /^(?:TC-Lane-|[A-Za-z0-9]+-(?:Lane-)?)(?:PRR(?:-[A-Za-z0-9]+)?|Obsr)$/i;

/** The architect (Arc) role regex, generalized across fleets (#3110). @type {RegExp} */
const ARCHITECT_LANE_RE = /^(?:TC-Lane-|[A-Za-z0-9]+-(?:Lane-)?)Arc$/i;

/** The PM role regex, generalized across fleets (#3110). @type {RegExp} */
const PM_LANE_RE = /^(?:TC-Lane-|[A-Za-z0-9]+-(?:Lane-)?)PM$/i;

/**
 * The Builder role regex, generalized across fleets (#3110): a single
 * trailing letter after an explicit `-Lane-` segment (`TC-Lane-A`,
 * `TV-Lane-A`, `Medusa-Lane-A`) -- deliberately NOT a bare `<fleet>-<letter>`
 * with no `Lane`, which would be too permissive and was never this
 * pattern's shape even for `TC-Lane-*`.
 * @type {RegExp}
 */
const BUILDER_LANE_RE = /^(?:TC-Lane-|[A-Za-z0-9]+-Lane-)[A-Za-z]$/i;

/**
 * Resolve a caller's own role/lane identity into one of {@link ROLE_CATEGORIES},
 * or `'operator'` for an explicit operator context -- `null` when neither an
 * explicit `role` nor a recognized lane id is given. An explicit `role` is
 * trusted outright when it names a known category; a lane id is pattern-
 * matched only when `role` is absent, never used to override an explicit role.
 * @param {{role?: string, lane?: string, isOperator?: boolean}} input
 * @returns {string|null}
 */
function _resolveRoleCategory(input) {
  if (input.isOperator === true) return 'operator';
  if (typeof input.role === 'string' && ROLE_CATEGORIES.includes(input.role)) return input.role;
  if (typeof input.lane === 'string' && input.lane) {
    if (INTEGRATOR_LANE_RE.test(input.lane)) return 'integrator';
    if (REVIEWER_LANE_RE.test(input.lane)) return 'reviewer';
    if (ARCHITECT_LANE_RE.test(input.lane)) return 'architect';
    if (PM_LANE_RE.test(input.lane)) return 'pm';
    if (BUILDER_LANE_RE.test(input.lane)) return 'builder';
  }
  return null;
}

/**
 * Split a shell command line into argument tokens the way a POSIX shell
 * would hand them to the program (#4404, A-691-4449-1 §3), and say which
 * tokens are command separators (INT r4643 on PR #4449): whitespace
 * separates, single quotes are literal, double quotes keep spaces and
 * honour a backslash before `"`, `\`, `$` and a backtick, a backslash
 * outside quotes escapes the next character, and an UNQUOTED `;`, `&&`,
 * `||`, `|` or `&` is a separator token of its own -- the same characters
 * inside quotes are data, so a `--body "done; next"` stays one argument.
 * No expansion of any kind. The generated wrappers never need this -- they
 * pass their real `argv` -- but a shell hook sees one line, and reading
 * method selections off argument boundaries is what keeps a method word
 * inside `--body "..."` from being a selection.
 * @param {string} text
 * @returns {{tokens: string[], separators: Set<number>}} `separators` holds the indexes of the separator tokens
 */
function _lex(text) {
  const tokens = [];
  const separators = new Set();
  let cur = null;
  let quote = null;
  const flush = () => { if (cur !== null) { tokens.push(cur); cur = null; } };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null; else cur = (cur ?? '') + ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) cur = (cur ?? '') + text[++i];
      else cur = (cur ?? '') + ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur = cur ?? ''; continue; }
    if (ch === '\\' && i + 1 < text.length) { cur = (cur ?? '') + text[++i]; continue; }
    if (ch === ';' || ch === '|' || ch === '&') {
      flush();
      const pair = text.slice(i, i + 2);
      const sep = pair === '&&' || pair === '||' ? pair : ch;
      separators.add(tokens.length);
      tokens.push(sep);
      i += sep.length - 1;
      continue;
    }
    if (/\s/.test(ch)) { flush(); continue; }
    cur = (cur ?? '') + ch;
  }
  flush();
  return { tokens, separators };
}


/** @param {string} s @returns {boolean} Whether `s` can be an owner or repository segment. */
function _isRepoSegment(s) { return /^[A-Za-z0-9._-]+$/.test(s); }
/** @param {string} s @returns {boolean} Whether `s` reads as a host: one label (`ghe`, `localhost`) or several, an optional port (#4404, PRR-A on PR #4449: a single-label host is a host). */
function _isHost(s) { return /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*(?::\d+)?$/.test(s); }

/**
 * A repository identity, `host/owner/name` (#4404, A-691-4449-1 §2): the
 * host lower-cased, a trailing `.git` dropped from the name, owner and name
 * as written (they are compared case-insensitively by {@link _sameRepo}).
 * @param {string|null|undefined} host - Defaults to {@link DEFAULT_REPO_HOST}
 * @param {string} owner
 * @param {string} name
 * @returns {string|null}
 */
function _identity(host, owner, name) {
  if (!owner || !name || !_isRepoSegment(owner)) return null;
  const n = name.replace(/\.git$/i, '');
  if (!n || !_isRepoSegment(n)) return null;
  const h = (host || DEFAULT_REPO_HOST).toLowerCase();
  return `${h}/${owner}/${n}`;
}

/**
 * Qualify a repository given as `owner/name` or `host/owner/name` into an
 * identity; a bare `owner/name` belongs to `defaultHost`.
 * @param {string|null|undefined} value
 * @param {string} [defaultHost]
 * @returns {string|null}
 */
function _qualify(value, defaultHost) {
  if (typeof value !== 'string') return null;
  const parts = value.trim().replace(/^["']|["']$/g, '').split('/').filter(Boolean);
  if (parts.length === 2) return _identity(defaultHost, parts[0], parts[1]);
  if (parts.length === 3 && _isHost(parts[0])) return _identity(parts[0], parts[1], parts[2]);
  return null;
}

/**
 * Whether two repository references name the same repository: same host,
 * owner and name, case aside; a bare `owner/name` is read on the default host.
 * @param {string|null|undefined} a
 * @param {string|null|undefined} b
 * @returns {boolean}
 */
function _sameRepo(a, b) {
  const x = _qualify(a);
  const y = _qualify(b);
  return x !== null && y !== null && x.toLowerCase() === y.toLowerCase();
}

/**
 * The repository a REST endpoint addresses, `host/owner/name`, or null when
 * the endpoint is not a pull-request path. `api.github.com` is GitHub's own
 * API host and names repositories on `github.com`; a GitHub Enterprise host
 * serves its API under `/api/v3/` on the host the repositories live on; a
 * bare `repos/...` path (as `gh api` takes one) is on `defaultHost`.
 * @param {string} endpoint - A full URL or a bare path
 * @param {string} defaultHost
 * @returns {string|null}
 */
function _repoFromEndpoint(endpoint, defaultHost) {
  if (typeof endpoint !== 'string') return null;
  const m = /^(?:https?:\/\/([^/\s]+))?\/?(?:api\/v3\/)?repos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pulls\//i.exec(endpoint.trim());
  if (!m) return null;
  const urlHost = m[1] ? m[1].toLowerCase() : null;
  const host = urlHost === null ? defaultHost : (urlHost === 'api.github.com' ? DEFAULT_REPO_HOST : urlHost);
  return _identity(host, m[2], m[3]);
}

/**
 * The repository a pull-request URL names (`https://<host>/<owner>/<name>/pull/<n>`,
 * the positional form `gh pr merge` accepts), or null.
 * @param {string} token
 * @returns {string|null}
 */
function _repoFromPullUrl(token) {
  const m = /^https?:\/\/([^/\s]+)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/\d+(?:[/?#].*)?$/i.exec(typeof token === 'string' ? token.trim() : '');
  return m ? _identity(m[1], m[2], m[3]) : null;
}

/**
 * Read `--opt=value` / `--opt value` / `-o value` off a token list. A helper
 * for the shape scanners below: returns the value and how many tokens it
 * consumed beyond the option itself.
 * @param {string[]} tokens
 * @param {number} i - Index of the option token
 * @returns {{value: (string|null), consumed: number}}
 */
function _optionValue(tokens, i) {
  const t = tokens[i];
  const eq = t.indexOf('=');
  if (t.startsWith('--') && eq > 0) return { value: t.slice(eq + 1), consumed: 0 };
  return i + 1 < tokens.length ? { value: tokens[i + 1], consumed: 1 } : { value: null, consumed: 0 };
}

/**
 * How many times `key` is a member name at the top level of a JSON object
 * text (#4404, INT D3-4 on PR #4449). `JSON.parse` keeps the last of
 * duplicate members and says nothing, so the text is walked -- strings
 * with their escapes, nesting depth -- and the names at depth one counted.
 * Called only on text `JSON.parse` has already accepted, so every string
 * met here is a valid JSON string.
 * @param {string} text - A JSON object document
 * @param {string} key
 * @returns {number}
 */
function _topLevelKeyCount(text, key) {
  let depth = 0;
  let count = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      let raw = '';
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length) { raw += text[j] + text[j + 1]; j += 2; continue; }
        raw += text[j];
        j++;
      }
      let k = j + 1;
      while (k < text.length && /\s/.test(text[k])) k++;
      if (depth === 1 && text[k] === ':' && JSON.parse(`"${raw}"`) === key) count++;
      i = j + 1;
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    i++;
  }
  return count;
}

/**
 * The method a REST merge request's body selects, read as the request field
 * it is and never as text (#4404, A-691-4449-2 §3; INT D3-3, D3-4 and D3-5
 * on PR #4449). `encoding` is what the `curl` option that carried the body
 * means by it: `json` (`--json`), `form` (`--data-urlencode`, one
 * `name=value`), or `data` (`-d` and its variants: the content as given,
 * read as JSON when it opens a JSON value and as form data otherwise, the
 * content type `curl` sends by default). A JSON object contributes its
 * top-level `merge_method` member only: a nested object, an array, and the
 * text of any other member (`commit_message`) select nothing. A form body
 * contributes its `merge_method` key(s) only; a `merge_method=` inside
 * another key's value is that key's value. Anything else -- a file
 * reference (`@path`, `@-`), text that does not parse, a non-object
 * document -- is unread and selects nothing: no file is opened, no text is
 * searched, so under a bound it cannot demonstrate a permitted method.
 * `count` is how many times the field is given; more than once, equal
 * values included, is a duplicate the caller refuses as ambiguous.
 * @param {string|null} body
 * @param {'json'|'form'|'data'} encoding
 * @returns {{methods: string[], count: number}}
 */
function _methodsInBody(body, encoding) {
  const none = { methods: [], count: 0 };
  if (typeof body !== 'string') return none;
  const text = body.trim();
  if (!text || text.startsWith('@')) return none;
  const asJson = encoding === 'json' || (encoding === 'data' && (text.startsWith('{') || text.startsWith('[')));
  if (asJson) {
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      // prawduct:allow prawduct/broad-except -- a body that does not parse
      // selects nothing, by decision (INT D3-5 on PR #4449); the parse error
      // itself is not evidence of anything.
      return none;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return none;
    const count = _topLevelKeyCount(text, 'merge_method');
    if (count === 0) return none;
    const v = doc.merge_method;
    return { methods: [typeof v === 'string' ? v.toLowerCase() : typeof v], count };
  }
  if (encoding === 'form' && text.indexOf('=') < 1) return none;
  const values = new URLSearchParams(text).getAll('merge_method');
  return { methods: values.map((v) => v.toLowerCase()), count: values.length };
}

/**
 * One option `gh` takes ahead of, or inside, a subcommand's head, read at
 * `tokens[i]`: the repository option `-R value`, `-Rvalue`, `--repo value`,
 * `--repo=value`, or the API host option `--hostname value`,
 * `--hostname=value`. Null for any other token.
 * @param {string[]} tokens
 * @param {number} i
 * @returns {{name: ('--repo'|'--hostname'), token: string, value: (string|null), inline: boolean, consumed: number, at: number}|null}
 *   `consumed` is how many following tokens the option took (its separate value)
 */
function _headOption(tokens, i) {
  const t = tokens[i];
  if (t === '--repo' || t === '-R' || t === '--hostname') {
    const value = i + 1 < tokens.length ? tokens[i + 1] : null;
    return { name: t === '--hostname' ? '--hostname' : '--repo', token: t, value, inline: false, consumed: value === null ? 0 : 1, at: i };
  }
  if (t.startsWith('--repo=')) return { name: '--repo', token: t, value: t.slice('--repo='.length), inline: true, consumed: 0, at: i };
  if (t.startsWith('--hostname=')) return { name: '--hostname', token: t, value: t.slice('--hostname='.length), inline: true, consumed: 0, at: i };
  if (/^-R./.test(t)) return { name: '--repo', token: t, value: t.slice(2), inline: true, consumed: 0, at: i };
  return null;
}

/**
 * Read the head of a `gh` command: `gh`, then the words that name its
 * subcommand (`pr merge`, or `api`), with the repository and host options
 * ({@link _headOption}) accepted in every position before the last of those
 * words -- before the subcommand (`gh -R owner/name pr merge`,
 * `gh --repo owner/name api ...`) as well as between its words (PRR-B on PR
 * #4449). Each occurrence is reported with its position so the scanners
 * read it as target evidence and keep it in place; the command is the same
 * command wherever the option sits, and so are the role check, the target
 * agreement and the checkout's restriction. Any other option in the head is
 * passed over and reported for withholding, never read: an invocation this
 * guard recognizes as a merge stays recognized whatever else it carries,
 * and what `gh` would make of it is `gh`'s business. Reading stops at `api`
 * (its endpoint follows as a positional) or after two words.
 * @param {string[]} tokens - One command, program first
 * @returns {{words: {word: string, at: number}[], options: ReturnType<typeof _headOption>[], passed: number[]}|null}
 *   Null unless the program is `gh`; `passed` holds the indexes of the other options in the head
 */
function _ghHead(tokens) {
  if (!Array.isArray(tokens) || _programName(tokens[0]) !== 'gh') return null;
  const words = [];
  const options = [];
  const passed = [];
  for (let i = 1; i < tokens.length && words.length < 2; i++) {
    const t = tokens[i];
    const option = _headOption(tokens, i);
    if (option) { options.push(option); i += option.consumed; continue; }
    if (t.startsWith('-')) { passed.push(i); continue; }
    words.push({ word: t, at: i });
    if (t === 'api') break;
  }
  return { words, options, passed };
}

/**
 * The head of a `gh pr merge` command ({@link _ghHead}): null when the
 * tokens are not that command, else where `merge` sits and the options the
 * head carries.
 * @param {string[]} tokens - One command, program first
 * @returns {{mergeIndex: number, options: ReturnType<typeof _headOption>[]}|null}
 */
function _prMergeHead(tokens) {
  const head = _ghHead(tokens);
  if (!head || head.words.length !== 2 || head.words[0].word !== 'pr' || head.words[1].word !== 'merge') return null;
  return { mergeIndex: head.words[1].at, options: head.options };
}

/**
 * The head of a `gh api` command ({@link _ghHead}): null when the tokens are
 * not that command, else where `api` sits and the options the head carries.
 * @param {string[]} tokens - One command, program first
 * @returns {{apiIndex: number, options: ReturnType<typeof _headOption>[]}|null}
 */
function _apiHead(tokens) {
  const head = _ghHead(tokens);
  if (!head || head.words.length !== 1 || head.words[0].word !== 'api') return null;
  return { apiIndex: head.words[0].at, options: head.options };
}

/**
 * Scan a `gh pr merge` argument list (#4404, A-691-4449-1 §3; PRR-A and
 * PRR-B on PR #4449; the head, with the inherited repository option in any
 * position, is read by {@link _prMergeHead}): method selections are read only from argument tokens that ARE the
 * flags (`--merge`/`--squash`/`--rebase`, `-m`/`-s`/`-r`, alone or in a
 * short cluster, `--squash=true`), never from the value of an option that
 * takes one (`--body`, `--subject`, ...) and never from free text. Target
 * evidence is EVERY `--repo`/`-R` and every positional pull-request URL,
 * each as its own piece: one that reads as a repository is an identity, one
 * that does not (a malformed value, a missing one) is an unreadable label,
 * so an explicit target never falls back to the checkout and a later flag
 * never silently replaces an earlier one. `kept` is the argument subset a
 * refusal log may hold: the invocation shape, the PR reference, the
 * selections, the readable repository values (an unreadable one as its
 * label) and the exact-head pin; every other argument is withheld as
 * unrelated.
 * @param {string[]} tokens - The command's argument vector, `gh` first
 * @param {string} defaultHost
 * @returns {{selections: string[], targets: {kind: string, repo: string}[], kept: string[], withheld: number, fieldCount: number}}
 */
function _scanPrMerge(tokens, defaultHost) {
  const selections = [];
  const kept = [];
  const targets = [];
  let withheld = 0;
  const head = _prMergeHead(tokens);
  if (!head) return { selections, targets, kept: [...tokens], withheld, fieldCount: 0 };
  const repoFlag = (value) => {
    const id = _qualify(value, defaultHost);
    targets.push({ kind: 'flag', repo: id || UNREADABLE_FLAG });
    return id !== null;
  };
  // The head, in order: `gh`, `pr`, `merge`, and the repository option
  // wherever it sits, before `pr` included (PRR-B on PR #4449), kept readable
  // or as its label; any other option in the head is withheld.
  const headOptions = new Map(head.options.map((o) => [o.at, o]));
  for (let i = 0; i <= head.mergeIndex; i++) {
    const o = headOptions.get(i);
    if (!o) {
      if (i > 0 && tokens[i].startsWith('-')) withheld++; else kept.push(tokens[i]);
      continue;
    }
    if (o.name === '--hostname') { withheld += 1 + o.consumed; i += o.consumed; continue; }
    const readable = repoFlag(o.value);
    if (o.inline) kept.push(readable ? o.token : `${o.token.startsWith('--repo=') ? '--repo=' : '-R'}${UNREADABLE_VALUE}`);
    else {
      kept.push(o.token, readable ? o.value : UNREADABLE_VALUE);
      i += o.consumed;
    }
  }
  const positional = (t) => {
    if (/^https?:\/\//i.test(t)) {
      const u = _repoFromPullUrl(t);
      targets.push({ kind: 'url', repo: u || UNREADABLE_URL });
      kept.push(u ? t : UNREADABLE_URL);
    } else if (/^\d+$/.test(t)) kept.push(t); else withheld++;
  };
  let positionalOnly = false;
  for (let i = head.mergeIndex + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (positionalOnly) { positional(t); continue; }
    if (t === '--') { positionalOnly = true; kept.push(t); continue; }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq > 0 ? t.slice(0, eq) : t;
      const method = name.slice(2);
      if (MERGE_METHODS.includes(method)) {
        const v = eq > 0 ? t.slice(eq + 1).toLowerCase() : 'true';
        if (!['false', '0', 'no', 'f'].includes(v)) selections.push(method);
        kept.push(t);
        continue;
      }
      if (PR_MERGE_VALUE_OPTIONS.has(name)) {
        const { value, consumed } = _optionValue(tokens, i);
        if (name === '--repo') {
          const readable = repoFlag(value);
          if (eq > 0) kept.push(readable ? t : `${name}=${UNREADABLE_VALUE}`);
          else kept.push(t, readable ? value : UNREADABLE_VALUE);
        } else if (name === '--match-head-commit') {
          kept.push(t);
          if (consumed) kept.push(value);
        } else {
          withheld += 1 + consumed;
        }
        i += consumed;
        continue;
      }
      withheld++;
      continue;
    }
    if (/^-[A-Za-z]/.test(t)) {
      // A short flag or a cluster (`-sd`): each letter is a boolean flag until
      // a value-taking letter, whose value is the rest of the token or the
      // next one. The rest may carry any characters (`-Racme/widgets`), so the
      // token is recognised by its leading letter, not by being letters only.
      // Only the method letters and `-R` with its value are kept.
      let keep = '-';
      let keptValue = null;
      let unrelated = 0;
      for (let k = 1; k < t.length; k++) {
        const letter = t[k];
        if (SHORT_METHOD_FLAGS[letter]) { selections.push(SHORT_METHOD_FLAGS[letter]); keep += letter; continue; }
        if (PR_MERGE_VALUE_SHORT.includes(letter)) {
          const inline = t.slice(k + 1);
          const value = inline || (i + 1 < tokens.length ? tokens[i + 1] : null);
          if (letter === 'R') {
            const readable = repoFlag(value);
            keep += inline ? `R${readable ? inline : UNREADABLE_VALUE}` : 'R';
            if (!inline) keptValue = readable ? value : UNREADABLE_VALUE;
          } else {
            withheld++;
          }
          if (!inline && value !== null) i++;
          break;
        }
        unrelated++;
      }
      if (keep.length > 1) { kept.push(keep); if (keptValue !== null) kept.push(keptValue); }
      if (unrelated > 0) withheld++;
      continue;
    }
    positional(t);
  }
  return { selections, targets, kept, withheld, fieldCount: 0 };
}

/**
 * Scan a `gh api` argument list: every destination (each positional after
 * `api`: a bare `repos/...` path or a full URL), every `--hostname`, every
 * repository option, and the `merge_method` field (`-f`, `-F`,
 * `--raw-field`, `--field`, read only where the field is NAMED
 * `merge_method`; another field's value is never searched). Other options
 * and their values are withheld. The supported forms, precisely: a
 * repository option (`-R v`, `-Rv`, `--repo v`, `--repo=v`) and a host
 * option (`--hostname v`, `--hostname=v`) are read in both positions, ahead
 * of `api` ({@link _apiHead}) and after it, each value bounded by its own
 * option (INT D5-8 on PR #4449); what the live client accepts of these
 * spellings is not this guard's claim. A repository option is flag
 * evidence qualified with the command's host; each `--hostname` is host
 * evidence of its own (A-691-4449-3), a validated lower-cased host or its
 * label, so a host named for an inherited `{owner}/{repo}` is retained. An
 * endpoint, option or `--hostname` that does not read is an unreadable
 * target label, never a fall-back to the checkout (PRR-A); the bare
 * `repos/{owner}/{repo}/pulls/...` path is the inherited repository and
 * contributes no repository piece of its own (PRR-B). Every positional is
 * a destination and none is dropped for another: `destinations` counts
 * them, and more than one is refused by the callers (INT B2-4), a value of
 * an option the guard does not know included, since it cannot tell that
 * value from a second destination. `fieldCount` is how many times the
 * method field is given (INT D3-4).
 * @param {string[]} tokens - The command's argument vector, `gh` first
 * @param {string} defaultHost
 * @returns {{selections: string[], targets: {kind: string, repo: string, source?: string}[], kept: string[], withheld: number,
 *   fieldCount: number, destinations: number}}
 */
function _scanGhApi(tokens, defaultHost) {
  const selections = [];
  const kept = [];
  const destinations = [];
  const hostnames = [];
  const repoOptions = [];
  let withheld = 0;
  let fieldCount = 0;
  const head = _apiHead(tokens);
  if (!head) return { selections, targets: [], kept: [...tokens], withheld, fieldCount, destinations: 0 };
  // A repository or host option, in the head or after `api`, in any of its
  // spellings (INT D5-8 on PR #4449): kept where it sits, its value read once
  // the host is known and relabelled below if it cannot be read. `inlineAs`
  // is the option's own text when the value rides inside the token
  // (`--repo=`, `--hostname=`, `-R`); `valueAt` is where a separate value
  // token was kept, -1 when the option ended the vector.
  const option = (o) => {
    const entry = { value: o.value, keptAt: kept.length, inlineAs: null, valueAt: -1 };
    if (o.inline) entry.inlineAs = o.token.slice(0, o.token.length - String(o.value).length);
    else if (o.consumed) entry.valueAt = kept.length + 1;
    (o.name === '--hostname' ? hostnames : repoOptions).push(entry);
    kept.push(o.token);
    if (o.consumed) kept.push(o.value);
    return o.consumed;
  };
  const relabel = (entry) => {
    if (entry.inlineAs !== null) kept[entry.keptAt] = `${entry.inlineAs}${UNREADABLE_VALUE}`;
    else if (entry.valueAt >= 0) kept[entry.valueAt] = UNREADABLE_VALUE;
  };
  // The head, in order: `gh`, `api`, and the options before `api` (PRR-B
  // on PR #4449); any other option in the head is withheld.
  const headOptions = new Map(head.options.map((o) => [o.at, o]));
  for (let i = 0; i <= head.apiIndex; i++) {
    const o = headOptions.get(i);
    if (!o) {
      if (i > 0 && tokens[i].startsWith('-')) withheld++; else kept.push(tokens[i]);
      continue;
    }
    i += option(o);
  }
  for (let i = head.apiIndex + 1; i < tokens.length; i++) {
    const t = tokens[i];
    const o = _headOption(tokens, i);
    if (o) { i += option(o); continue; }
    if (t.startsWith('-')) {
      const eq = t.startsWith('--') ? t.indexOf('=') : -1;
      const name = eq > 0 ? t.slice(0, eq) : t;
      if (GH_API_VALUE_OPTIONS.has(name)) {
        const { value, consumed } = _optionValue(tokens, i);
        if (['-f', '-F', '--raw-field', '--field'].includes(name) && typeof value === 'string' && /^merge_method=/i.test(value)) { fieldCount++; selections.push(value.slice(value.indexOf('=') + 1).toLowerCase()); kept.push(t); if (consumed) kept.push(value); }
        else if (name === '-X' || name === '--method') { kept.push(t); if (consumed) kept.push(value); }
        else withheld += 1 + consumed;
        i += consumed;
      } else {
        withheld++;
      }
      continue;
    }
    // Every positional after `api` is a destination (INT B2-4 on PR #4449):
    // kept, counted, none dropped for another. More than one is refused by
    // the callers, whatever each reads as.
    destinations.push({ value: t, keptAt: kept.length });
    kept.push(t);
  }
  const targets = [];
  // Each explicit host is host evidence of its own (A-691-4449-3): a
  // validated, lower-cased host, or its label with the raw value relabelled
  // in the kept text. The first readable one qualifies the repository
  // options and paths; any unreadable one leaves them unqualifiable.
  let host = defaultHost;
  hostnames.forEach((h, n) => {
    const value = typeof h.value === 'string' ? h.value.trim().toLowerCase() : '';
    const readable = value !== '' && _isHost(value);
    targets.push({ kind: 'host', repo: readable ? value : UNREADABLE_HOSTNAME, source: 'option' });
    if (!readable) { host = null; relabel(h); } else if (n === 0) host = value;
  });
  for (const r of repoOptions) {
    const id = host === null ? null : _qualify(r.value, host);
    targets.push({ kind: 'flag', repo: id || UNREADABLE_FLAG });
    if (!id) relabel(r);
  }
  for (const d of destinations) {
    // A bare `repos/{owner}/{repo}/pulls/...` path names no repository of its
    // own: gh fills the placeholders from the repository it inherits (a
    // repository option, GH_REPO, or the checkout), which is exactly what the
    // flag and env evidence and the resolver read (PRR-B on PR #4449); its
    // host, when explicit, is the host evidence above. Any other destination
    // is evidence, readable or not.
    if (PLACEHOLDER_ENDPOINT_RE.test(d.value)) continue;
    const pathRepo = host === null ? null : _repoFromEndpoint(d.value, host);
    targets.push({ kind: 'path', repo: pathRepo || UNREADABLE_PATH });
    if (!pathRepo) kept[d.keptAt] = UNREADABLE_PATH;
  }
  return { selections, targets, kept, withheld, fieldCount, destinations: destinations.length };
}

/**
 * Scan a `curl` argument list: every destination (each positional URL and
 * each `--url`/`--url=` value, the forms this guard supports), the request
 * method, and the `merge_method` field of each body option, read by that
 * option's encoding ({@link _methodsInBody}). Headers, credentials and every
 * other option value are withheld; a body is kept only as the method its
 * field selected, never its text. A destination that does not read as a
 * repository endpoint is an unreadable target label (PRR-A on PR #4449).
 * Every destination is retained as a path piece and none is dropped for
 * another; `destinations` counts them, and more than one transfer is
 * refused by the callers (INT B2-4), agreeing destinations included.
 * @param {string[]} tokens - The command's argument vector, `curl` first
 * @returns {{selections: string[], targets: {kind: string, repo: string}[], kept: string[], withheld: number, fieldCount: number,
 *   destinations: number}}
 */
function _scanCurl(tokens) {
  const selections = [];
  const kept = [tokens[0]];
  const destinations = [];
  let withheld = 0;
  let fieldCount = 0;
  const encodingOf = (name) => (name === '--json' ? 'json' : (name === '--data-urlencode' ? 'form' : 'data'));
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('-') && t !== '-') {
      const name = t.startsWith('--') && t.includes('=') ? t.slice(0, t.indexOf('=')) : (/^-X\S+$/.test(t) ? '-X' : t);
      if (CURL_VALUE_OPTIONS.has(name)) {
        const inline = /^-X\S+$/.test(t) ? t.slice(2) : null;
        const { value, consumed } = inline !== null ? { value: inline, consumed: 0 } : _optionValue(tokens, i);
        if (name === '-X' || name === '--request') { kept.push(t); if (consumed) kept.push(value); }
        else if (name === '--url') { destinations.push({ value, keptAt: consumed ? kept.length + 1 : kept.length, inline: !consumed }); kept.push(t); if (consumed) kept.push(value); }
        else if (CURL_DATA_OPTIONS.has(name)) {
          const read = _methodsInBody(value, encodingOf(name));
          selections.push(...read.methods);
          fieldCount += read.count;
          if (read.methods.length > 0) { kept.push(name, JSON.stringify({ merge_method: read.methods.length === 1 ? read.methods[0] : read.methods })); } else withheld += 1 + consumed;
        } else withheld += 1 + consumed;
        i += consumed;
      } else {
        withheld++;
      }
      continue;
    }
    if (/^https?:\/\//i.test(t)) { destinations.push({ value: t, keptAt: kept.length, inline: false }); kept.push(t); } else withheld++;
  }
  const targets = [];
  for (const d of destinations) {
    const pathRepo = _repoFromEndpoint(d.value, DEFAULT_REPO_HOST);
    targets.push({ kind: 'path', repo: pathRepo || UNREADABLE_PATH });
    // The label replaces the value itself, inline or separate, so the raw
    // destination never reaches a summary or a record.
    if (!pathRepo) kept[d.keptAt] = d.inline ? `--url=${UNREADABLE_URL}` : UNREADABLE_URL;
  }
  return { selections, targets, kept, withheld, fieldCount, destinations: destinations.length };
}

/**
 * Collect the evidence of which repository a merge command targets, and
 * every method it selects (#4404, A-691-4449-1 §2-3, A-691-4449-2 §3; PRR-A
 * and PRR-B on PR #4449). The scanner is chosen by the command identified
 * ({@link _commandSegment}) and by nothing in the arguments: a token that
 * happens to read `api`, or a body that mentions a method, changes neither
 * the shape nor the selection. Evidence, in the order `gh` itself honours
 * it: every explicit repository on the command (`--repo`/`-R`, a positional
 * pull-request URL, the REST path with its host), then `GH_REPO` from the
 * environment the command runs with (`GH_HOST` naming the host of a bare
 * `OWNER/REPO`), then -- not here, but in {@link resolveMergePolicy} -- the
 * checkout's own `origin`. Explicit targets that agree are one target; two
 * that name different repositories are a conflict, not a precedence call;
 * one the guard cannot read is `unreadableTarget`, kept as a label: in
 * either case the checkout decides nothing and {@link evaluateMergeRoleGuard}
 * refuses. `curl` reads no `GH_*` variable, so the environment is evidence
 * only for a `gh` shape. `duplicateSelection` says the method FIELD was
 * given more than once, equal values included (INT D3-4).
 *
 * Host evidence (A-691-4449-3; INT D5-2, D5-3 on PR #4449): each explicit
 * `--hostname` of a `gh api` command is a `host` piece, and so is an
 * explicitly SET `GH_HOST` where it supplies the host of an inherited API
 * identity, that is where no repository piece carries a host (the
 * placeholders, no repository option, no `GH_REPO`), with or without an
 * explicit `--hostname`, which it must then agree with; an unset variable
 * supplies no host and none is invented. A
 * host is never a repository: the repository pieces are compared among
 * themselves as complete identities, then every host piece must equal the
 * host of the one repository they name, or, where none is named, the first
 * host; a shared host makes two different repositories agree no more than
 * before. `host` is the explicit host when every piece agrees and reads,
 * for the resolver to complete the inherited identity with. `destinations`
 * counts the command's destinations and `multipleDestinations` says there
 * is more than one (INT B2-4), which the callers refuse.
 * @param {string[]} tokens - The command's argument vector, program first
 * @param {('gh-pr-merge'|'gh-api'|'rest-put'|null)} via - The command identified; null scans nothing
 * @param {{GH_REPO?: string, GH_HOST?: string}} env - The target-selecting environment, an explicit object (never read from `process.env` here)
 * @returns {{selections: string[], repo: (string|null), host: (string|null), pieces: {kind: string, repo: string, source?: string}[],
 *   conflict: (string|null), unreadableTarget: boolean, multipleDestinations: boolean, destinations: number,
 *   duplicateSelection: boolean, kept: string[], withheld: number}}
 */
function _collectEvidence(tokens, via, env) {
  const e = env && typeof env === 'object' ? env : {};
  const defaultHost = typeof e.GH_HOST === 'string' && e.GH_HOST.trim() ? e.GH_HOST.trim().toLowerCase() : DEFAULT_REPO_HOST;
  let scan;
  if (via === 'rest-put') scan = _scanCurl(tokens);
  else if (via === 'gh-api') scan = _scanGhApi(tokens, defaultHost);
  else if (via === 'gh-pr-merge') scan = _scanPrMerge(tokens, defaultHost);
  else return { selections: [], repo: null, host: null, pieces: [], conflict: null, unreadableTarget: false, multipleDestinations: false, destinations: 0, duplicateSelection: false, kept: [...tokens], withheld: 0 };
  const pieces = [...scan.targets];
  if (via !== 'rest-put' && typeof e.GH_REPO === 'string' && e.GH_REPO.trim()) {
    // An unreadable GH_REPO, or one on a GH_HOST that is no host, is still
    // evidence that the environment selects a target; its raw value is never
    // carried (INT on PR #4449: labels only). It stays qualified by GH_HOST
    // or the default, never by an explicit `--hostname` (INT D5-6): the two
    // are compared below and refused when they disagree.
    const envRepo = _isHost(defaultHost) ? _qualify(e.GH_REPO, defaultHost) : null;
    pieces.push({ kind: 'env', repo: envRepo || UNREADABLE_ENV });
  }
  if (via === 'gh-api' && !pieces.some((p) => p.kind !== 'host') && typeof e.GH_HOST === 'string' && e.GH_HOST.trim()) {
    // An explicitly set GH_HOST supplies the host of an inherited API
    // identity when no repository piece names one (INT D5-2 on PR #4449),
    // and is then host evidence of its own, beside an explicit `--hostname`
    // or alone: two explicit hosts are compared below and refused when they
    // disagree (INT r4670). A repository piece already carries the host
    // GH_HOST gave it, so it adds nothing there; an unset variable invents
    // nothing.
    pieces.push({ kind: 'host', repo: _isHost(defaultHost) ? defaultHost : UNREADABLE_HOST_ENV, source: 'env' });
  }
  // The pieces keep a fixed order of kinds -- flag, url, path, host, env --
  // and, within a kind, the order the command gave them (INT on PR #4449,
  // ring v12 F2; D5-3): the conflict detail and the refusal record name
  // their evidence in that published order whatever the arguments' order was.
  pieces.sort((a, b) => EVIDENCE_KIND_RANK[a.kind] - EVIDENCE_KIND_RANK[b.kind]);
  // Two repository pieces agree only when both read as the same repository:
  // one that cannot be read agrees with nothing, so beside a readable one it
  // is a conflict as well as unreadable (INT D4-3 on PR #4449). Host pieces
  // are compared afterwards, with the host of the repository named or with
  // each other, never as a repository (INT D5-3).
  const repos = pieces.filter((p) => p.kind !== 'host');
  const hosts = pieces.filter((p) => p.kind === 'host');
  let conflict = null;
  for (let i = 1; i < repos.length && conflict === null; i++) {
    if (!_sameRepo(repos[0].repo, repos[i].repo)) conflict = `${repos[0].kind} names ${repos[0].repo}, ${repos[i].kind} names ${repos[i].repo}`;
  }
  const against = repos.length > 0 ? repos[0] : (hosts.length > 0 ? hosts[0] : null);
  const wanted = repos.length > 0 ? _hostOf(repos[0].repo) : (against !== null && !_isUnreadableLabel(against.repo) ? against.repo : null);
  for (let i = repos.length > 0 ? 0 : 1; i < hosts.length && conflict === null; i++) {
    if (wanted === null || hosts[i].repo !== wanted) conflict = `${_evidenceName(against)} names ${against.repo}, ${_evidenceName(hosts[i])} names ${hosts[i].repo}`;
  }
  const readable = pieces.filter((p) => !_isUnreadableLabel(p.repo));
  const unreadableTarget = readable.length !== pieces.length;
  const readableRepos = repos.filter((p) => !_isUnreadableLabel(p.repo));
  const known = [...new Set(scan.selections.filter((m) => MERGE_METHODS.includes(m)))];
  const unknown = scan.selections.filter((m) => !MERGE_METHODS.includes(m));
  const destinations = typeof scan.destinations === 'number' ? scan.destinations : 0;
  return {
    selections: unknown.length > 0 ? [...known, ...unknown.map((m) => `?${m}`)] : known,
    repo: conflict === null && !unreadableTarget && readableRepos.length > 0 ? readableRepos[0].repo : null,
    host: conflict === null && !unreadableTarget && hosts.length > 0 ? hosts[0].repo : null,
    pieces,
    conflict,
    unreadableTarget,
    multipleDestinations: destinations > 1,
    destinations,
    duplicateSelection: scan.fieldCount > 1,
    kept: scan.kept,
    withheld: scan.withheld
  };
}

/** @param {string} token @returns {string} The program a command token names, its directory part removed. */
function _programName(token) { return typeof token === 'string' ? token.replace(/^.*\//, '') : ''; }

/**
 * Which merge shape one command's argument vector is, by its arguments'
 * positions and by nothing else (#4404, A-691-4449-2 §3; INT D3-2 on PR
 * #4449): `gh pr merge`, the repository option allowed anywhere in its head
 * ({@link _prMergeHead}, PRR-B); `gh api`, likewise ({@link _apiHead}), when any positional argument after `api` (options
 * and their values skipped, a repository or host option in either position included) is a pull-request merge endpoint,
 * so an earlier positional hides nothing (INT B2-4 on PR #4449); `curl` whose request method is `PUT` and any of whose
 * destinations (positional or `--url`) is one. A method word or
 * an endpoint inside an option's value is that option's value, so a
 * `--subject api`, a `-f commit_message="gh pr merge ..."` or a body
 * mentioning `curl -X PUT` identifies nothing.
 * @param {string[]} seg - One command, program first
 * @returns {('gh-pr-merge'|'gh-api'|'rest-put'|null)}
 */
function _identifyShape(seg) {
  if (!Array.isArray(seg) || seg.length === 0) return null;
  const program = _programName(seg[0]);
  const endpointPath = (u) => (typeof u === 'string' ? u.replace(/[?#].*$/, '') : '');
  if (program === 'gh') {
    if (_prMergeHead(seg) !== null) return 'gh-pr-merge';
    const api = _apiHead(seg);
    if (!api) return null;
    for (let i = api.apiIndex + 1; i < seg.length; i++) {
      const t = seg[i];
      const o = _headOption(seg, i);
      if (o) { i += o.consumed; continue; }
      if (t.startsWith('-')) {
        const eq = t.startsWith('--') ? t.indexOf('=') : -1;
        if (eq < 0 && GH_API_VALUE_OPTIONS.has(t)) i++;
        continue;
      }
      if (MERGE_ENDPOINT_RE.test(endpointPath(t))) return 'gh-api';
    }
    return null;
  }
  if (program === 'curl') {
    let method = null;
    let merge = false;
    for (let i = 1; i < seg.length; i++) {
      const t = seg[i];
      if (t.startsWith('-') && t !== '-') {
        if (/^-X\S+$/.test(t)) { method = t.slice(2); continue; }
        const name = t.startsWith('--') && t.includes('=') ? t.slice(0, t.indexOf('=')) : t;
        if (CURL_VALUE_OPTIONS.has(name)) {
          const { value, consumed } = _optionValue(seg, i);
          if (name === '-X' || name === '--request') method = value;
          else if (name === '--url' && MERGE_ENDPOINT_RE.test(endpointPath(value))) merge = true;
          i += consumed;
        }
        continue;
      }
      if (/^https?:\/\//i.test(t) && MERGE_ENDPOINT_RE.test(endpointPath(t))) merge = true;
    }
    return typeof method === 'string' && method.toUpperCase() === 'PUT' && merge ? 'rest-put' : null;
  }
  return null;
}

/**
 * The one command boundary every reader of a merge command shares --
 * detection, target and method extraction, and the refusal summary (#4404,
 * A-691-4449-2 §3; INT D3-2, D3-6 and D3-7 on PR #4449). A real argument
 * vector (the generated wrappers pass theirs) IS the command, program
 * first: nothing is skipped and a `;` or `&&` in it is a literal argument
 * to the program. A text command line is lexed ({@link _lex}: no execution,
 * no expansion of any kind) and read as the shell would run it: a token
 * whose program name is `gh` or `curl` begins a candidate command, which
 * runs to the next UNQUOTED separator (`;`, `&&`, `||`, `|`, `&`) or the
 * end -- a quoted `;` is data and ends nothing; the first candidate that
 * identifies as a merge shape is the command. So the forms a shell hook has
 * always seen -- leading `VAR=value` assignments, `env`, `sudo`, `command`,
 * `exec`, `timeout 30`, a `cd ... &&`, an earlier command before `;` -- are
 * still recognized, while free text that merely contains the words (`echo
 * "gh pr merge 7 --merge"`, a `--body`) is not. Every token before the
 * boundary and after the segment is withheld: counted, never read, never
 * logged; an assignment there is not target evidence (`options.env` is).
 * @param {string[]} tokens
 * @param {boolean} structured - Whether `tokens` is a real argument vector
 * @param {Set<number>|null} [separators] - The lexer's separator indexes, for a text line
 * @returns {{via: ('gh-pr-merge'|'gh-api'|'rest-put'|null), segment: string[], before: number, after: number}}
 */
function _commandSegment(tokens, structured, separators) {
  if (structured) return { via: _identifyShape(tokens), segment: tokens, before: 0, after: 0 };
  const seps = separators instanceof Set ? separators : new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (seps.has(i)) continue;
    const program = _programName(tokens[i]);
    if (program !== 'gh' && program !== 'curl') continue;
    let end = i + 1;
    while (end < tokens.length && !seps.has(end)) end++;
    const segment = tokens.slice(i, end);
    const via = _identifyShape(segment);
    if (via !== null) return { via, segment, before: i, after: tokens.length - end };
  }
  return { via: null, segment: [], before: 0, after: 0 };
}

/**
 * Whether a candidate shell command invokes a PR merge, and which merge
 * method it names, if any (#2601). Recognizes `gh pr merge`, `gh api ...
 * /pulls/<n>/merge` and a raw `curl -X PUT .../pulls/<n>/merge` -- the three
 * shapes the ruling names ("across engine shell/command hooks and
 * wrappers"). A command with none of these shapes is not a merge
 * invocation at all; this function never raises on one, since most commands
 * a shell hook sees are not a merge attempt.
 *
 * Since #4404 (A-691-4449-1 §3, A-691-4449-2 §3) the shape, the selections
 * and the target are read from argument positions at one command boundary
 * ({@link _commandSegment}): `options.argv` when the caller has the real
 * vector (the generated wrappers do), else {@link _lex} of
 * `commandText`. A method word or a command word inside an option's value
 * or in free text selects and identifies nothing; two different methods
 * selected at once, or a method field given twice, are `conflictingMethods`,
 * and `mergeMethod` is the one method selected, or null.
 * @param {string} commandText
 * @param {{argv?: string[], env?: {GH_REPO?: string, GH_HOST?: string}}} [options] - `env` is the target-selecting
 *   environment the command runs with, as an explicit object; nothing is read from `process.env` here.
 * @returns {{isMergeInvocation: boolean, mergeMethod: (string|null), mergeMethods: string[], conflictingMethods: boolean,
 *   duplicateSelection: boolean, via: (string|null), repo: (string|null), host: (string|null),
 *   targetEvidence: {kind: string, repo: string, source?: string}[], conflictingTargets: boolean, conflictDetail: (string|null),
 *   unreadableTarget: boolean, multipleDestinations: boolean, destinations: number}} `repo` is the repository the
 *   command's evidence names, `host/owner/name`, or null when the checkout decides, the evidence conflicts, or a named
 *   target cannot be read (`unreadableTarget`; #4404, {@link parseRepoFromCommand}). `host` is the explicit API host of
 *   a `gh api` command whose owner and repository are inherited (`--hostname`, or an explicitly set `GH_HOST`; A-691-4449-3),
 *   null where none is named or the evidence conflicts. `destinations` counts the command's destinations;
 *   `multipleDestinations` says it names more than one, which the callers refuse (INT B2-4 on PR #4449).
 */
function detectMergeInvocation(commandText, options) {
  const none = { isMergeInvocation: false, mergeMethod: null, mergeMethods: [], conflictingMethods: false, duplicateSelection: false, via: null, repo: null, host: null, targetEvidence: [], conflictingTargets: false, conflictDetail: null, unreadableTarget: false, multipleDestinations: false, destinations: 0 };
  if (typeof commandText !== 'string' || !commandText) return none;
  const structured = Boolean(options && Array.isArray(options.argv));
  const lexed = structured ? null : _lex(commandText);
  const tokens = structured ? options.argv.map(String) : lexed.tokens;
  const command = _commandSegment(tokens, structured, lexed ? lexed.separators : null);
  if (command.via === null) return none;
  const evidence = _collectEvidence(command.segment, command.via, options && options.env);
  const known = evidence.selections.filter((m) => MERGE_METHODS.includes(m));
  const conflictingMethods = evidence.selections.length > 1 || evidence.duplicateSelection;
  return {
    isMergeInvocation: true,
    mergeMethod: !conflictingMethods && known.length === 1 ? known[0] : null,
    mergeMethods: evidence.selections,
    conflictingMethods,
    duplicateSelection: evidence.duplicateSelection,
    via: command.via,
    repo: evidence.repo,
    host: evidence.host,
    targetEvidence: evidence.pieces,
    conflictingTargets: evidence.conflict !== null,
    conflictDetail: evidence.conflict,
    unreadableTarget: evidence.unreadableTarget,
    multipleDestinations: evidence.multipleDestinations,
    destinations: evidence.destinations
  };
}

/**
 * The repository a candidate merge command names outright, as
 * `host/owner/name`, or null when it names none and `gh` would resolve the
 * checkout it runs in, when its evidence conflicts or cannot be read, or
 * when it is not a merge invocation at all (#4404). Read from `--repo`/`-R`
 * (`OWNER/REPO` or `HOST/OWNER/REPO`, with or without `=`), from a
 * positional pull-request URL, from the REST path with its host, and from
 * `GH_REPO`/`GH_HOST` in `options.env` for a `gh` shape -- at the same
 * command boundary {@link detectMergeInvocation} and
 * {@link summarizeMergeCommand} use. The merge-method policy is resolved for
 * the repository the command actually targets, so a command aimed at
 * another repository never borrows this checkout's list: see
 * {@link resolveMergePolicy}.
 * @param {string} commandText
 * @param {{argv?: string[], env?: {GH_REPO?: string, GH_HOST?: string}}} [options]
 * @returns {string|null}
 */
function parseRepoFromCommand(commandText, options) {
  if (typeof commandText !== 'string' || !commandText) return null;
  const structured = Boolean(options && Array.isArray(options.argv));
  const lexed = structured ? null : _lex(commandText);
  const tokens = structured ? options.argv.map(String) : lexed.tokens;
  const command = _commandSegment(tokens, structured, lexed ? lexed.separators : null);
  if (command.via === null) return null;
  return _collectEvidence(command.segment, command.via, options && options.env).repo;
}

/**
 * The repository a git remote URL points at, `host/owner/name`, or null
 * when it cannot be read as one (#4404). Accepts the https (with a port,
 * which stays part of the host), ssh (`git@host:owner/name`) and `ssh://`
 * (whose port is dropped: it says nothing about the repository service)
 * spellings, with or without a trailing `.git`.
 * @param {string|null|undefined} url
 * @returns {string|null}
 */
function repoFromOriginUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const u = url.trim();
  let m = /^https?:\/\/(?:[^@/\s]+@)?([^/\s]+)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(u);
  if (m) return _identity(m[1], m[2], m[3]);
  m = /^(?:ssh|git)(?:\+ssh)?:\/\/(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(u);
  if (m) return _identity(m[1], m[2], m[3]);
  m = /^(?:[^@/\s]+@)?([^/:\s]+):([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(u);
  if (m) return _identity(m[1], m[2], m[3]);
  return null;
}

/**
 * The part of a merge command a refusal log may keep (#4404, A-691-4449-1;
 * INT on PR #4449: keep logs private, retain no unrelated argument): the
 * invocation shape, the pull-request reference, the method selections, the
 * repository named (an unreadable value as its label) and the exact-head
 * pin, with every other argument withheld and counted -- the tokens before
 * and after the command in a text line included. A command that is not a
 * merge invocation is described by its first two tokens only.
 * @param {string} commandText
 * @param {{argv?: string[], env?: object}} [options]
 * @returns {{text: string, withheld: number}}
 */
function summarizeMergeCommand(commandText, options) {
  if (typeof commandText !== 'string' || !commandText) return { text: '', withheld: 0 };
  const structured = Boolean(options && Array.isArray(options.argv));
  const lexed = structured ? null : _lex(commandText);
  const tokens = structured ? options.argv.map(String) : lexed.tokens;
  const command = _commandSegment(tokens, structured, lexed ? lexed.separators : null);
  if (command.via === null) return { text: tokens.slice(0, 2).join(' '), withheld: Math.max(0, tokens.length - 2) };
  const evidence = _collectEvidence(command.segment, command.via, options && options.env);
  return { text: evidence.kept.join(' '), withheld: evidence.withheld + command.before + command.after };
}

/**
 * Why a `mergeMethods` value cannot be used, or null when it can (#4404): a
 * non-empty array of distinct methods from {@link MERGE_METHODS}.
 * @param {unknown} value
 * @returns {string|null} The reason, phrased to follow the setting's name
 */
function mergeMethodsProblem(value) {
  if (!Array.isArray(value) || value.length === 0) return `must be a non-empty array of ${MERGE_METHODS.join(', ')}`;
  for (const m of value) {
    if (!MERGE_METHODS.includes(m)) return `may hold only ${MERGE_METHODS.join(', ')}`;
  }
  if (new Set(value).size !== value.length) return 'must not repeat a method';
  return null;
}

/**
 * Examine one candidate `.tangleclaw/project.json` path (#4404). Absence
 * and failure are different answers: a candidate that does not exist
 * (`ENOENT`, or a path component that is a file, `ENOTDIR`) is absent and
 * answers null; any other error (a permission the wrapper lacks, a symlink
 * loop, an I/O fault) is a lookup failure, reported as such and never read
 * as "no configuration", since the policy may well be written in the file
 * that could not be examined. A symbolic link is followed and read; a link
 * whose target is missing is a BROKEN configuration link, a failure too:
 * something was configured there, and it cannot be read.
 * @param {string} candidate
 * @returns {{configFile: (string|null), error: (string|null)}|null} null when the candidate is absent
 */
function _examineConfigCandidate(candidate) {
  try {
    const linkStat = fs.lstatSync(candidate);
    let st = linkStat;
    if (linkStat.isSymbolicLink()) {
      try {
        st = fs.statSync(candidate);
      } catch (err) {
        const code = err && err.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return { configFile: null, error: `${candidate}: broken configuration link` };
        return { configFile: null, error: `${candidate}: ${code || String(err)}` };
      }
    }
    if (st.isFile()) return { configFile: candidate, error: null };
    return { configFile: null, error: `${candidate}: not a regular file` };
  } catch (err) {
    const code = err && err.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return { configFile: null, error: `${candidate}: ${code || String(err)}` };
    return null;
  }
}

/**
 * Locate the applicable `.tangleclaw/project.json` for a working directory
 * (#4404, A-691-4449-1 §2, A-691-4449-2 §2; INT D2-1 and D2-2 on PR #4449).
 * With `stopAt`, the top level of the checkout `startDir` stands in, the
 * setting is the checkout's and only the file at that top level is
 * examined: a project file in a subdirectory of the checkout is not
 * consulted, so the decision is the same from the root and from any
 * subdirectory, and a nested checkout -- whose own top level is its own
 * boundary -- never inherits an enclosing one's list. `startDir` must lie
 * within `stopAt`, else the lookup fails. With no `stopAt` (a path-only
 * caller outside any checkout) the nearest file at or above `startDir` is
 * found, walking to the filesystem root as before the boundary existed; a
 * policy decision never takes this path ({@link resolveMergePolicy}
 * requires the boundary). Absence and failure are told apart as
 * {@link _examineConfigCandidate} describes.
 * @param {string} startDir
 * @param {string|null} [stopAt] - The checkout's top level, the only directory whose file governs; null or omitted for the unbounded walk
 * @returns {{configFile: (string|null), error: (string|null)}} `configFile` is the file found, null
 *   when none exists or on failure; `error` names the failure (path and code), else null.
 */
function locateProjectConfig(startDir, stopAt) {
  let dir = path.resolve(startDir || process.cwd());
  try {
    if (!fs.statSync(dir).isDirectory()) return { configFile: null, error: `${dir}: not a directory` };
  } catch (err) {
    // A start directory that cannot be examined is a failure too: the walk
    // has nowhere trustworthy to begin.
    return { configFile: null, error: `${dir}: ${err && err.code ? err.code : String(err)}` };
  }
  if (typeof stopAt === 'string' && stopAt) {
    let boundary;
    try {
      boundary = fs.realpathSync(stopAt);
      const real = fs.realpathSync(dir);
      if (real !== boundary && !real.startsWith(`${boundary}${path.sep}`)) {
        return { configFile: null, error: `${dir}: not inside the checkout at ${stopAt}` };
      }
    } catch (err) {
      return { configFile: null, error: `${stopAt}: ${err && err.code ? err.code : String(err)}` };
    }
    return _examineConfigCandidate(path.join(boundary, PROJECT_CONFIG_RELATIVE)) || { configFile: null, error: null };
  }
  for (;;) {
    const found = _examineConfigCandidate(path.join(dir, PROJECT_CONFIG_RELATIVE));
    if (found) return found;
    const parent = path.dirname(dir);
    if (parent === dir) return { configFile: null, error: null };
    dir = parent;
  }
}

/**
 * The nearest `.tangleclaw/project.json` at or above `startDir`, or null
 * when there is none (#4404): {@link locateProjectConfig} without the
 * failure channel or a boundary (the legacy walk, INT D2-2 on PR #4449),
 * for callers that only need a path. A lookup failure answers null here
 * too, so a policy decision must use {@link locateProjectConfig} with the
 * checkout boundary and read `error`.
 * @param {string} startDir
 * @returns {string|null}
 */
function findProjectConfigFile(startDir) {
  return locateProjectConfig(startDir).configFile;
}

/**
 * What `git` says about the checkout `cwd` stands in (#4404, A-691-4449-1
 * §2): its top level and its `origin` URL, both read from the same
 * directory by the same `git`, so the repository identity and the project
 * boundary are established together. Null for either when `cwd` is not
 * inside a work tree, there is no `origin`, or `git` cannot say. Local
 * reads only.
 * @param {string} cwd
 * @returns {{topLevel: (string|null), originUrl: (string|null)}}
 */
function _readCheckout(cwd) {
  const read = (args) => {
    try {
      const out = execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
      return out || null;
    } catch {
      // prawduct:allow prawduct/broad-except -- a missing git, a directory
      // outside any work tree, a checkout with no origin and a timeout all
      // mean the same thing here: this checkout answers nothing, and the
      // resolver decides what that makes of the target.
      return null;
    }
  };
  const topLevel = read(['rev-parse', '--show-toplevel']);
  return { topLevel, originUrl: topLevel === null ? null : read(['remote', 'get-url', 'origin']) };
}

/**
 * The `origin` remote URL of the checkout `cwd` stands in, or null when
 * there is none or `git` cannot say (#4404). {@link _readCheckout} without
 * the boundary, kept for callers that need the URL alone.
 * @param {string} cwd
 * @returns {string|null}
 */
function _readOriginUrl(cwd) {
  return _readCheckout(cwd).originUrl;
}

/**
 * The `mergeMethods` restriction one `.tangleclaw/project.json` states
 * (#4404, A-691-4404-1 §2). Three answers, kept apart on purpose: `none`
 * (the file is readable and configures no restriction: a genuinely absent
 * restriction), `list` (a valid non-empty subset of {@link MERGE_METHODS},
 * which bounds all three methods) and `invalid` (unreadable, not a JSON
 * object, or a value with a problem: an uncertain policy, which is never
 * read as "no restriction").
 * @param {string} configFile - Absolute path of the project file
 * @returns {{kind: 'none'|'list'|'invalid', methods: (string[]|null), reason: string}}
 */
function readProjectMergeMethods(configFile) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch {
    // prawduct:allow prawduct/broad-except -- an unreadable or malformed
    // project file is an uncertain policy, reported as such; the reason
    // names the file so the operator can fix it.
    return { kind: 'invalid', methods: null, reason: `${configFile} could not be read as JSON` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'invalid', methods: null, reason: `${configFile} is not a JSON object` };
  }
  const value = parsed.mergeMethods;
  if (value === undefined || value === null) return { kind: 'none', methods: null, reason: `${configFile} configures no mergeMethods` };
  const problem = mergeMethodsProblem(value);
  if (problem) return { kind: 'invalid', methods: null, reason: `mergeMethods in ${configFile} ${problem}` };
  return { kind: 'list', methods: [...value], reason: `mergeMethods in ${configFile}: ${value.join(', ')}` };
}

/**
 * Whether `repo` is one of {@link TRUE_MERGE_ONLY_REPOS}: `host/owner/name`
 * compared case-insensitively, a bare `owner/name` read on the default host
 * (#4404, A-691-4449-1 §2: the host is part of the identity, so a repository
 * of the same owner and name on another host is not this one).
 * @param {string|null|undefined} repo
 * @returns {boolean}
 */
function isTrueMergeOnlyRepo(repo) {
  return typeof repo === 'string' && TRUE_MERGE_ONLY_REPOS.some((r) => _sameRepo(r, repo));
}

/**
 * The named standalone convention that bounds a lane's merge methods, or
 * null when the lane has none ({@link NAMED_STANDALONE_LIMITS}).
 * @param {string|null|undefined} lane
 * @returns {{label: string, methods: ReadonlyArray<string>}|null}
 */
function _namedStandaloneLimit(lane) {
  if (typeof lane !== 'string' || !lane) return null;
  const hit = NAMED_STANDALONE_LIMITS.find((l) => l.lane.test(lane));
  return hit ? { label: hit.label, methods: hit.methods } : null;
}

/**
 * The merge-method policy that applies to one command, resolved for the
 * command's ACTUAL target (#4404, Architect ruling A-691-4404-1) -- what the
 * generated `gh`/`curl` wrappers pass to {@link evaluateMergeRoleGuard} as
 * `mergePolicy`. Three kinds:
 *
 * - `unrestricted`: no restriction applies. An authorized Integrator may
 *   request any of merge, squash or rebase, and the repository service
 *   decides what it supports; this module claims nothing about that support
 *   and makes no online lookup (§1).
 * - `restricted`: `methods` is the intersection of every applicable
 *   restriction, each of which bounds all three methods (§2): the
 *   checkout's valid `mergeMethods` list, when the command targets the
 *   checkout's own repository; the TangleClaw fleet floor, for a lane
 *   matching {@link TRUE_MERGE_ONLY_LANE_RE}; the TangleClaw repository
 *   floor, when the target is one of {@link TRUE_MERGE_ONLY_REPOS} (§3); and
 *   the named standalone convention of the lane, when it has one
 *   ({@link NAMED_STANDALONE_LIMITS}, A-691-4449-1 §1). `methods` may be
 *   empty when the restrictions exclude one another.
 * - `undeterminable`: an applicable restriction cannot be read, so nothing
 *   merges until it can (§2): the project file is unreadable or its
 *   `mergeMethods` invalid, the command's target evidence conflicts, or the
 *   command names a repository other than this checkout's `origin`
 *   (`--repo other/repo`, a pull-request URL, a REST path, `GH_REPO`), whose
 *   own restrictions this checkout cannot see. The checkout's list is never
 *   borrowed for another repository, and a named target that is itself a
 *   true-merge-only repository is no exception: its floor is known, its
 *   further restrictions are not, so it stays undeterminable from here.
 *
 * The target is the repository the command's evidence names
 * ({@link detectMergeInvocation}: an explicit repository on the command,
 * else `GH_REPO` for a `gh` shape), else the checkout's `origin`, else null
 * (a checkout with no remote, which `gh` itself cannot merge from). A
 * repository identity is `host/owner/name` (A-691-4449-1 §2). The checkout
 * is what `git` reports for `cwd`: only the project file at its top level
 * governs ({@link locateProjectConfig}; A-691-4449-2 §2), the same from the
 * root and from any subdirectory, so a nested checkout never inherits an
 * enclosing one's list and a subdirectory's own file is not consulted; its
 * `origin` is the identity compared. A named target that cannot be read as
 * a repository, like one that conflicts, is undeterminable (PRR-A). A
 * command whose owner and repository are inherited but whose API host is
 * explicit (`--hostname`, or an explicitly set `GH_HOST`; A-691-4449-3) is
 * resolved for the origin only when the origin is on that host; a matching
 * host keeps the checkout's list, any other host is undeterminable from
 * here. A command naming more than one destination is undeterminable too
 * (INT B2-4): no single operation, so no single policy.
 * @param {{cwd?: string, commandText: string, argv?: string[], lane?: (string|null), env?: {GH_REPO?: string, GH_HOST?: string},
 *   originUrl?: (string|null), topLevel?: (string|null)}} input - `argv` is the real argument vector when the caller has it
 *   (the wrappers do); `env` is the target-selecting environment the command runs with, an explicit object (never read
 *   from `process.env` here); `originUrl` and `topLevel` override the `git` reads, for tests.
 * @returns {{kind: 'unrestricted'|'restricted'|'undeterminable', methods: (string[]|null), target: (string|null),
 *   targetEvidence: {kind: string, repo: string}[], configFile: (string|null), source: (string|null), basis: string, reason: string}}
 *   `source` names the restrictions that bound `methods` (`tangleclaw-fleet`, `tangleclaw-repository`,
 *   `standalone-convention`, `project-config`, joined by `+`). `basis` says which kind of rule produced the answer, so a
 *   reader of the blocked-attempt log can tell them apart: `unrestricted-managed` (an ordinary managed repository with no
 *   list, or `mergeMethods: null`: the repository decides), `standalone-restricted` (the repository's OWN `mergeMethods`
 *   list, its separately authorized convention), `standalone-named` (a lane's named standalone convention),
 *   `tangleclaw-floor` (TangleClaw's fleet or repository true-merge floor), joined by `+` when several apply, or
 *   `undeterminable`.
 */
function resolveMergePolicy(input) {
  const cwd = input && typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const commandText = input && typeof input.commandText === 'string' ? input.commandText : '';
  const lane = input && typeof input.lane === 'string' && input.lane ? input.lane : null;
  const detected = detectMergeInvocation(commandText, { argv: input && input.argv, env: input && input.env });
  const overridden = Boolean(input) && input.originUrl !== undefined && input.topLevel !== undefined;
  const checkout = overridden ? { topLevel: null, originUrl: null } : _readCheckout(cwd);
  const originUrl = input && input.originUrl !== undefined ? input.originUrl : checkout.originUrl;
  const topLevel = input && input.topLevel !== undefined ? input.topLevel : checkout.topLevel;
  const origin = repoFromOriginUrl(originUrl);
  const named = detected.repo;
  // A command naming a repository the guard cannot read has no target the
  // checkout's origin could stand in for (PRR-A on PR #4449).
  const target = detected.unreadableTarget ? null : (named || origin || null);
  const targetEvidence = detected.targetEvidence;
  const undeterminable = (reason) => ({ kind: 'undeterminable', methods: null, target, targetEvidence, configFile: null, source: null, basis: 'undeterminable', reason });
  if (detected.multipleDestinations) {
    // Two destinations are two operations, or one the guard cannot tell
    // from a value it does not know (INT B2-4 on PR #4449): agreeing or not,
    // no single operation is established, so no single policy applies.
    return undeterminable(`the command names ${detected.destinations} destinations, so the single operation whose policy would apply cannot be determined; agreeing destinations are no exception`);
  }
  if (detected.conflictingTargets) {
    // Two pieces of evidence name different repositories. Which one the
    // program would honour is its business; this guard resolves no policy
    // for a target it cannot name with certainty.
    return undeterminable(`the command's target evidence conflicts (${detected.conflictDetail}), so the actual target of the merge cannot be determined`);
  }
  if (detected.unreadableTarget) {
    // An explicit target that cannot be read as a repository is still an
    // explicit target (PRR-A on PR #4449): the checkout's setting is never
    // used for it, and nothing merges for a target the guard cannot name.
    const labels = targetEvidence.filter((p) => _isUnreadableLabel(p.repo)).map((p) => p.kind).join(', ');
    return undeterminable(`the command names a repository that cannot be read as host/owner/name (${labels}); the checkout's setting is never used for a target the guard cannot name`);
  }
  if (target === null) {
    // The command names no repository and the checkout has no readable
    // origin: there is no actual target to resolve a policy for, and a
    // policy resolved for nothing in particular is not a policy.
    return undeterminable('the command names no repository and this checkout has no readable origin remote, so the actual target of the merge cannot be determined');
  }
  if (named === null && detected.host !== null && _hostOf(origin) !== detected.host) {
    // The owner and repository are inherited from this checkout but the API
    // host is explicit (A-691-4449-3): the inherited repository is the origin
    // only if the origin is on that host. Both hosts here read as hosts, so
    // naming them exposes no raw input; an unreadable one was refused above.
    return undeterminable(`the command names API host ${detected.host} while the repository it inherits, this checkout's origin (${origin}), is on ${_hostOf(origin)}; a repository on another host cannot be resolved from here`);
  }
  if (named !== null && !_sameRepo(named, origin)) {
    // Another repository's restrictions cannot be read from this checkout, and
    // this checkout's list is never borrowed for it. A target whose floor is
    // known (the TangleClaw repository) is no exception: a floor bounds the
    // method, it does not say the target has no FURTHER restriction, so the
    // policy stays undeterminable and nothing merges from here.
    const how = targetEvidence.length > 0 && targetEvidence[0].kind === 'env' ? ' (via GH_REPO)' : '';
    return undeterminable(`the command names repository ${named}${how}, ${origin ? `not this checkout's origin (${origin})` : 'and this checkout has no readable origin to match it against'}; another repository's restrictions cannot be read from here and this checkout's list is never borrowed for it`);
  }
  if (typeof topLevel !== 'string' || !topLevel) {
    // The setting is the checkout's (A-691-4449-2 §2): without the top level
    // git reports there is no checkout whose file could govern, and no
    // unbounded walk stands in for it (INT D2-2 on PR #4449).
    return undeterminable('the checkout has no readable top level, so the project file that governs it cannot be located; a setting is never read without its checkout boundary');
  }
  const located = locateProjectConfig(cwd, topLevel);
  const configFile = located.configFile;
  if (located.error) {
    // Absent and unexamined are different answers: the file that could
    // not be examined may hold the restriction, so nothing is assumed.
    return undeterminable(`the project file lookup failed at ${located.error}; an unexamined ${PROJECT_CONFIG_RELATIVE} is not an absent one`);
  }
  const restrictions = [];
  if (lane && TRUE_MERGE_ONLY_LANE_RE.test(lane)) {
    restrictions.push({ source: 'tangleclaw-fleet', methods: [ALLOWED_MERGE_METHOD], detail: `lane ${lane} merges only via a true merge commit under Rule #282` });
  }
  if (isTrueMergeOnlyRepo(target)) {
    restrictions.push({ source: 'tangleclaw-repository', methods: [ALLOWED_MERGE_METHOD], detail: `repository ${target} merges only via a true merge commit under Rule #282` });
  }
  const limit = _namedStandaloneLimit(lane);
  if (limit) {
    restrictions.push({ source: 'standalone-convention', methods: [...limit.methods], detail: `${limit.label} merges only via ${limit.methods.map((m) => `--${m}`).join(' or ')} under its own standalone convention` });
  }
  if (configFile) {
    const read = readProjectMergeMethods(configFile);
    if (read.kind === 'invalid') return { ...undeterminable(read.reason), configFile };
    if (read.kind === 'list') restrictions.push({ source: 'project-config', methods: read.methods, detail: read.reason });
  }
  if (restrictions.length === 0) {
    return {
      kind: 'unrestricted', methods: null, target, targetEvidence, configFile, source: null, basis: 'unrestricted-managed',
      reason: configFile ? `${configFile} configures no mergeMethods (null)` : `no ${PROJECT_CONFIG_RELATIVE} at the top level of the checkout`
    };
  }
  let methods = [...MERGE_METHODS];
  for (const r of restrictions) methods = methods.filter((m) => r.methods.includes(m));
  const sources = restrictions.map((r) => r.source);
  const basis = [sources.includes('project-config') ? 'standalone-restricted' : null,
    sources.includes('standalone-convention') ? 'standalone-named' : null,
    sources.some((x) => x === 'tangleclaw-fleet' || x === 'tangleclaw-repository') ? 'tangleclaw-floor' : null].filter(Boolean).join('+');
  return {
    kind: 'restricted', methods, target, targetEvidence, configFile,
    source: sources.join('+'),
    basis,
    reason: restrictions.map((r) => r.detail).join('; ')
  };
}

/**
 * The selections a refusal names: each method as its flag, an unknown value
 * bare, and a note when the method field was given more than once (INT
 * D3-4 on PR #4449), since equal values repeated are ambiguous too.
 * @param {ReturnType<typeof detectMergeInvocation>} detected
 * @returns {string}
 */
function _namedMethods(detected) {
  const named = detected.mergeMethods.map((m) => (m.startsWith('?') ? m.slice(1) : `--${m}`)).join(', ');
  return detected.duplicateSelection ? `${named || 'no readable method'}, the method field given more than once` : named;
}

/**
 * Decide a merge request against an effective bound (#4404, A-691-4404-1 §2,
 * A-691-4449-1 §3; INT decision D1 on PR #4449): under any bound the request
 * must select exactly one method and it must be within the bound. A missing
 * selection and conflicting selections are both `MERGE_METHOD_AMBIGUOUS`; a
 * method outside the bound is `MERGE_METHOD_FORBIDDEN`, with the rule that
 * excluded it named (the TangleClaw floor first, then a named standalone
 * convention, then the target's own policy).
 * @param {object} c
 * @param {string[]} c.bound - The methods every applicable restriction allows (possibly none)
 * @param {ReturnType<typeof detectMergeInvocation>} c.detected
 * @param {string} c.who
 * @param {string|null} c.floorText - The TangleClaw floor's text, when a floor applies to this caller or target.
 * @param {string|null} c.limitText - The named standalone convention's text, when one applies to this caller.
 * @param {string[]|null} c.limitMethods - The methods that convention allows; a refusal cites the convention only
 *   when the requested method lies outside it, and cites the floor only when the floor excludes the method,
 *   otherwise the effective policy or the empty intersection is what the reason names (INT on PR #4449, r4621).
 * @param {{reason?: string, source?: (string|null)}|null} c.policy
 * @returns {{ok: true, result: {allowed: true, reason: string}}|{ok: false, code: string, message: string}}
 */
function _decideWithinBound(c) {
  const { bound, detected, who, floorText, limitText, limitMethods, policy } = c;
  const boundText = bound.length > 0 ? bound.map((m) => `--${m}`).join(', ') : 'no method at all';
  const policyReason = policy && policy.reason ? ` (${policy.reason})` : '';
  const because = floorText ? ` (${floorText})` : (limitText ? ` (${limitText})` : policyReason);
  if (detected.conflictingMethods) {
    return _refuse('MERGE_METHOD_AMBIGUOUS',
      `conflicting merge methods are named (${_namedMethods(detected)}) and this target is restricted to ${boundText}${because}; name one method.`);
  }
  if (!detected.mergeMethod) {
    return _refuse('MERGE_METHOD_AMBIGUOUS',
      `no merge method is named and this target is restricted to ${boundText}${because}; name the method explicitly.`);
  }
  if (!bound.includes(detected.mergeMethod)) {
    const floorExcludes = floorText && detected.mergeMethod !== ALLOWED_MERGE_METHOD ? floorText : null;
    const limitExcludes = limitText && Array.isArray(limitMethods) && !limitMethods.includes(detected.mergeMethod) ? limitText : null;
    const why = floorExcludes || limitExcludes || (bound.length > 0
      ? `this target's policy allows ${boundText}${policyReason}`
      : `no method satisfies every applicable restriction${policyReason}`);
    return _refuse('MERGE_METHOD_FORBIDDEN', `--${detected.mergeMethod} is forbidden; ${why}.`);
  }
  const within = policy ? `this target's policy (${policy.source || 'restricted'})` : (limitText ? 'its own standalone convention' : 'the Rule #282 floor');
  return { ok: true, result: { allowed: true, reason: `${who}; --${detected.mergeMethod} is within ${within}` } };
}

function isStandaloneLane(lane) {
  return typeof lane === 'string' && /^[a-z0-9_-]+$/i.test(lane)
    && !_resolveRoleCategory({ lane })
    && !/(?:^|-)(?:lane|builder|architect|arc|integrator|int|prr|obsr|observer|pm|coordinator|master|advisor)(?:-|$)/i.test(lane);
}

function checkoutDigest(root) {
  return require('node:crypto').createHash('sha256').update(fs.realpathSync(root)).digest('hex');
}

// The origin is written by the session service. Neither project.json nor
// the pane's TANGLECLAW_API may choose where the launch credential goes.
async function evaluateWrapper(input, origin) {
  const id = process.env.TANGLECLAW_PROJECT_ID;
  const launch = process.env.TANGLECLAW_LAUNCH_ID;
  if (origin && /^https?:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin)
    && /^[1-9]\d*$/.test(id) && launch && isStandaloneLane(input.lane)
    && input.mergePolicy.kind !== 'undeterminable' && detectMergeInvocation(input.commandText, input).isMergeInvocation) {
    try {
      const headers = { 'x-tangleclaw-project-id': id, 'x-tangleclaw-launch-id': launch };
      if (process.env.CODEX_THREAD_ID) headers['x-tangleclaw-engine-thread'] = process.env.CODEX_THREAD_ID;
      const response = await fetch(`${origin}/api/projects/${id}?mergePermission=1`, {
        headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000)
      });
      const grant = response.ok && await response.json();
      if (grant && grant.projectId === Number(id) && grant.effective === true && grant.lane === input.lane) {
        const { topLevel, originUrl } = _readCheckout(process.cwd());
        if (topLevel && grant.rootDigest === checkoutDigest(topLevel) && _sameRepo(grant.target, repoFromOriginUrl(originUrl))) {
          return evaluateMergeRoleGuard(input, grant);
        }
      }
    } catch {
      // Unreachable server, malformed response or unreadable checkout.
      // Fall through to the ordinary refusal and its redacted log.
    }
  }
  return evaluateMergeRoleGuard(input);
}

/**
 * Evaluate whether a candidate command's PR-merge attempt (if it is one)
 * may proceed, for a given caller identity (#2601). A command that is not a
 * merge invocation at all always proceeds -- this guard has nothing to say
 * about any other command. Role is checked before merge method: a forbidden
 * caller using `--squash` gets `MERGE_ROLE_FORBIDDEN`, the more fundamental
 * violation, not `MERGE_METHOD_FORBIDDEN`.
 *
 * The method rules hold with a resolved policy and without one (#4404,
 * A-691-4449-1 §1 and §3): TangleClaw's own fleet and the TangleClaw
 * repository -- the latter read from the policy's target AND from the
 * repository the command itself names -- merge only by a true merge; a lane
 * with a named standalone convention ({@link NAMED_STANDALONE_LIMITS}) stays
 * within it; a per-call allowance widens none of these. Under any bound the
 * request must select exactly one method ({@link _decideWithinBound}).
 * Target evidence that conflicts, or a policy resolved for a repository
 * other than the one the command names, is refused as undetermined; so is
 * an explicit API host the policy's target is not on, and a command that
 * names more than one destination (A-691-4449-3; INT B2-4 on PR #4449).
 * The role check comes first in every case.
 * @param {object} input
 * @param {string} input.commandText - The candidate shell command
 * @param {string[]} [input.argv] - The real argument vector, program first, when the caller has it (the generated
 *   wrappers do); selections and target are then read off its boundaries rather than a re-tokenized `commandText`
 * @param {{GH_REPO?: string, GH_HOST?: string}} [input.env] - The target-selecting environment the command runs with,
 *   as an explicit object; nothing is read from `process.env` here
 * @param {string} [input.role] - One of {@link ROLE_CATEGORIES}
 * @param {string} [input.lane] - A lane id (`TC-Lane-A`..`TC-Lane-D`, `TC-Lane-INT`,
 *   `TC-Lane-PRR-A`/`-B`, `TC-Lane-Arc`, `TC-Lane-PM`, a multi-fleet Integrator
 *   such as `TV-INT`, or a standalone project), used only when `role` is absent
 * @param {boolean} [input.isOperator] - An explicit operator context; overrides role/lane
 * @param {string[]} [input.allowedMergeMethods] - Merge methods this specific
 *   caller may use beyond the Rule #282 default of `--merge` alone (#3110)
 *   -- an explicit per-call override, for a caller whose own merge
 *   convention this module has no standing rule naming. Consulted only
 *   when no `mergePolicy` is given (the standalone path), and never past a
 *   bound that applies to the caller or the target: a lane of TangleClaw's
 *   own fleet ({@link TRUE_MERGE_ONLY_LANE_RE}), the TangleClaw repository as
 *   target, and a named standalone convention are all beyond its reach
 *   (#4404, A-691-4449-1 §3).
 * @param {{kind: string, methods?: (string[]|null), target?: (string|null), source?: (string|null), reason?: string}} [input.mergePolicy] -
 *   The policy {@link resolveMergePolicy} answered for this command's actual
 *   target (#4404, A-691-4404-1): the generated wrappers always pass one.
 *   `unrestricted` lets the repository decide the method; `restricted`
 *   bounds it to `methods` and refuses a request that names none or more
 *   than one; `undeterminable` refuses every method. Whatever the kind, the
 *   TangleClaw floors and the lane's named standalone convention bound it
 *   here as well, so a mis-resolved policy cannot widen any of them.
 *   Without a policy a standalone grant is insufficient.
 * @param {{effective: boolean, lane: string, target: string}} [verifiedGrant] -
 *   Trusted evidence from evaluateWrapper for this invocation only.
 * @returns {{ok: true, result: {allowed: true, reason: string}}|{ok: false, code: string, message: string}}
 */
function evaluateMergeRoleGuard(input, verifiedGrant) {
  if (!input || typeof input !== 'object' || typeof input.commandText !== 'string') {
    return _refuse('MERGE_ROLE_GUARD_INVALID', 'input.commandText must be a string.');
  }
  if (input.role !== undefined && typeof input.role !== 'string') {
    return _refuse('MERGE_ROLE_GUARD_INVALID', 'input.role must be a string when present.');
  }
  if (input.lane !== undefined && typeof input.lane !== 'string') {
    return _refuse('MERGE_ROLE_GUARD_INVALID', 'input.lane must be a string when present.');
  }
  if (input.allowedMergeMethods !== undefined && !Array.isArray(input.allowedMergeMethods)) {
    return _refuse('MERGE_ROLE_GUARD_INVALID', 'input.allowedMergeMethods must be an array when present.');
  }
  if (input.argv !== undefined && !(Array.isArray(input.argv) && input.argv.every((a) => typeof a === 'string'))) {
    return _refuse('MERGE_ROLE_GUARD_INVALID', 'input.argv must be an array of strings when present.');
  }
  if (input.env !== undefined && (!input.env || typeof input.env !== 'object' || Array.isArray(input.env))) {
    return _refuse('MERGE_ROLE_GUARD_INVALID', 'input.env must be an object when present.');
  }
  const policy = input.mergePolicy;
  if (policy !== undefined && (!policy || typeof policy !== 'object' || !MERGE_POLICY_KINDS.includes(policy.kind))) {
    return _refuse('MERGE_ROLE_GUARD_INVALID', `input.mergePolicy.kind must be one of ${MERGE_POLICY_KINDS.join(', ')} when present.`);
  }

  const detected = detectMergeInvocation(input.commandText, { argv: input.argv, env: input.env });
  if (!detected.isMergeInvocation) {
    return { ok: true, result: { allowed: true, reason: 'not a PR-merge invocation' } };
  }

  const category = _resolveRoleCategory(input);
  // Only the wrapper supplies a fresh, launch- and checkout-verified decision.
  const standalone = category === null && input.role === undefined && isStandaloneLane(input.lane)
    && verifiedGrant?.effective === true && verifiedGrant.lane === input.lane
    && policy && policy.kind !== 'undeterminable' && _sameRepo(verifiedGrant.target, policy.target)
    && !(input.argv || input.commandText.split(/\s+/)).some(arg => /^--(?:admin|auto)(?:=|$)/.test(arg));
  if (category !== 'operator' && category !== 'integrator' && !standalone) {
    return _refuse('MERGE_ROLE_FORBIDDEN',
      'Only the Integrator, an explicit operator or a permitted standalone project may merge a PR (Rule #282); '
      + `this caller's role/lane (${input.role || input.lane || 'unrecognized'}) is not authorized.`);
  }
  const who = standalone ? 'permitted standalone project'
    : category === 'operator' ? 'explicit operator context' : 'authorized Integrator';
  if (detected.multipleDestinations) {
    // One request to one repository is all this guard forwards (INT B2-4 on
    // PR #4449): two destinations, agreeing or not, or one it cannot tell
    // from the value of an option it does not know, send nothing.
    return _refuse('MERGE_POLICY_UNDETERMINED',
      `the command names ${detected.destinations} destinations; one request to one repository is all this guard forwards, and it cannot tell which this is, so nothing is sent.`);
  }
  if (detected.conflictingTargets) {
    return _refuse('MERGE_POLICY_UNDETERMINED',
      `the command's target evidence conflicts (${detected.conflictDetail}); nothing merges until one repository is named.`);
  }
  if (detected.unreadableTarget) {
    // With or without a resolved policy (INT D4-1 on PR #4449): an explicit
    // target the guard cannot read names no repository the checkout's
    // setting, a floor or an allowance could apply to.
    const labels = detected.targetEvidence.filter((p) => _isUnreadableLabel(p.repo)).map((p) => p.kind).join(', ');
    return _refuse('MERGE_POLICY_UNDETERMINED',
      `the command names a repository that cannot be read as host/owner/name (${labels}); nothing merges for a target the guard cannot name.`);
  }
  if (policy !== undefined && typeof policy.target === 'string' && policy.target && detected.repo && !_sameRepo(policy.target, detected.repo)) {
    return _refuse('MERGE_POLICY_UNDETERMINED',
      `the merge-method policy was resolved for ${policy.target} but the command names ${detected.repo}; inconsistent target evidence merges nothing.`);
  }
  if (policy !== undefined && policy.kind !== 'undeterminable' && typeof policy.target === 'string' && policy.target && !detected.repo && detected.host !== null && _hostOf(policy.target) !== detected.host) {
    // Compare an inherited host with a resolved policy target (A-691-4449-3).
    // For an undeterminable policy, report its own reason below.
    return _refuse('MERGE_POLICY_UNDETERMINED',
      `the merge-method policy was resolved for ${policy.target} but the command names API host ${detected.host}; inconsistent target evidence merges nothing.`);
  }
  const fleetTrueMergeOnly = typeof input.lane === 'string' && TRUE_MERGE_ONLY_LANE_RE.test(input.lane);
  const repoFromCommand = isTrueMergeOnlyRepo(detected.repo);
  const repoTrueMergeOnly = repoFromCommand || (policy !== undefined && isTrueMergeOnlyRepo(policy.target));
  const repoLabel = repoFromCommand ? detected.repo : (policy !== undefined ? policy.target : null);
  const limit = _namedStandaloneLimit(input.lane);
  const floorText = fleetTrueMergeOnly
    ? `TangleClaw's own fleet (${input.lane}) merges only via a true merge commit (--merge) under Rule #282, whatever a checkout configures`
    : (repoTrueMergeOnly ? `the TangleClaw repository (${repoLabel}) merges only via a true merge commit (--merge) under Rule #282, whatever a checkout configures` : null);
  const limitText = limit ? `${limit.label} merges only via ${limit.methods.map((m) => `--${m}`).join(' or ')} under its own standalone convention` : null;
  const anyFloor = fleetTrueMergeOnly || repoTrueMergeOnly || limit !== null;
  const applyFloors = (set) => {
    let s = [...set];
    if (limit) s = s.filter((m) => limit.methods.includes(m));
    if (fleetTrueMergeOnly || repoTrueMergeOnly) s = s.filter((m) => m === ALLOWED_MERGE_METHOD);
    return s;
  };

  if (policy !== undefined) {
    // #4404 (A-691-4404-1): a resolved policy for the command's actual
    // target. A method decision grants no authority: the role check above
    // already passed, and the repository service still decides what it
    // supports; a refusal there is its own, never switched or retried here.
    if (policy.kind === 'undeterminable') {
      return _refuse('MERGE_POLICY_UNDETERMINED',
        `the merge-method policy for this target cannot be determined (${policy.reason || 'no reason given'}); nothing merges until it can be read.`);
    }
    let bound = policy.kind === 'restricted'
      ? (Array.isArray(policy.methods) ? policy.methods.filter((m) => MERGE_METHODS.includes(m)) : [])
      : null;
    if (anyFloor) {
      // The TangleClaw floors and the lane's named convention hold here too,
      // whatever the resolver said.
      bound = applyFloors(bound || MERGE_METHODS);
    }
    if (bound === null) {
      // Conclusively unrestricted (INT decision D5 on PR #4449): the request
      // passes through once as given, a missing or doubled selection
      // included; the repository answers it, and nothing here retries or
      // picks a method for it.
      return { ok: true, result: { allowed: true, reason: `${who}; no merge-method restriction applies, the repository decides` } };
    }
    return _decideWithinBound({ bound, detected, who, floorText, limitText, limitMethods: limit ? limit.methods : null, policy });
  }

  // The standalone path, with no resolved policy.
  if (anyFloor) {
    // A bound that belongs to the caller or the target applies with or
    // without a policy, and the per-call allowance cannot widen it
    // (A-691-4449-1 §1, §3; INT decision D3 on PR #4449).
    return _decideWithinBound({ bound: applyFloors(MERGE_METHODS), detected, who, floorText, limitText, limitMethods: limit ? limit.methods : null, policy: null });
  }
  // Rule #282's --merge-only default, widened only by an explicit per-call
  // allowance (#3110): the path an ordinary caller with no policy takes. A
  // request naming no method is left to the service's default, as #2601
  // settled; one naming two methods is ambiguous.
  if (detected.conflictingMethods) {
    return _refuse('MERGE_METHOD_AMBIGUOUS',
      `conflicting merge methods are named (${_namedMethods(detected)}); name one method.`);
  }
  if (detected.mergeMethod && detected.mergeMethod !== ALLOWED_MERGE_METHOD) {
    const offered = Array.isArray(input.allowedMergeMethods) ? input.allowedMergeMethods : [];
    if (!offered.includes(detected.mergeMethod)) {
      return _refuse('MERGE_METHOD_FORBIDDEN',
        `--${detected.mergeMethod} is forbidden; every PR merges via a true merge commit (--merge) under Rule #282, never squash or rebase.`);
    }
  }

  return { ok: true, result: { allowed: true, reason: who } };
}

/**
 * The `gh` wrapper script {@link createRoleGuardWrapperScripts} writes.
 * Plain text so the module stays easy to read and diff; `${GUARD_MODULE}`
 * is substituted with this file's own absolute path at write time, so the
 * generated script always requires the exact code that wrote it, never a
 * guessed relative path; `${BLOCKED_LOG}`, likewise, with the refusal log's.
 * @type {string}
 */
const GH_WRAPPER_TEMPLATE = `#!/usr/bin/env node
'use strict';
// Generated by lib/merge-role-guard.js#createRoleGuardWrapperScripts (#2866,
// #2601 Slice 2). Do not edit by hand -- recreated on every session launch.
//
// SAFETY NET, independent of the realpath-based PATH filtering below: this
// process marks itself with an env var before doing anything else, and
// refuses outright if that mark is already set on entry. A fork-bomb from
// this exact wrapper re-finding itself is not a hypothetical -- the
// unguarded version did it for real the first time it was tested (see the
// comment further down). This guard is deliberately independent of that
// fix so a second bug in the PATH-filtering logic alone cannot reproduce it.
if (process.env.TC_GH_WRAPPER_ACTIVE === '1') {
  process.stderr.write('gh: wrapper re-entered itself; refusing rather than recursing.\\n');
  process.exit(1);
}
process.env.TC_GH_WRAPPER_ACTIVE = '1';

const { execFileSync, execSync } = require('node:child_process');
const guard = require(${JSON.stringify('${GUARD_MODULE}')});

const args = process.argv.slice(2);
const argv = ['gh', ...args];
const commandText = argv.join(' ');
// Deliberately left unassigned (undefined), never null: evaluateMergeRoleGuard
// validates lane as "undefined, or a string" -- null fails that check with
// MERGE_ROLE_GUARD_INVALID instead of being read as "no lane known", which
// would have reported the wrong refusal code for the exact case (no tmux
// session resolvable) this guard most needs to fail closed on correctly.
let lane;
if (process.env.TMUX) {
  try {
    lane = execSync('tmux display-message -p "#S"', { encoding: 'utf8' }).trim() || undefined;
  } catch {
    // Not inside a named tmux session (or tmux unavailable) -- lane stays
    // null, which evaluateMergeRoleGuard already fails closed on.
  }
}
// #4404 (A-691-4404-1, A-691-4449-1): the merge-method policy for the
// command's ACTUAL target (the repository its evidence names, else this
// checkout's origin), resolved per invocation because this wrapper is shared
// by every pane on the host. Unrestricted: the repository decides the
// method. Restricted: exactly one method must be named, within the bound.
// Undeterminable: nothing merges. The real argument vector is passed, so
// selections are read off argument boundaries, and the only environment
// consulted is what the real program reads for its target (GH_REPO,
// GH_HOST); nothing else is retained, and the refusal log keeps only the
// merge-relevant arguments. A refusal the repository itself answers below is
// passed through as the real command's exit status, never switched to
// another method or retried.
const targetEnv = { GH_REPO: process.env.GH_REPO, GH_HOST: process.env.GH_HOST };
const policy = guard.resolveMergePolicy({ cwd: process.cwd(), commandText, argv, lane, env: targetEnv });
guard.evaluateWrapper({ commandText, argv, lane, env: targetEnv, mergePolicy: policy }, __API_ORIGIN__).then((verdict) => {
if (verdict.ok === false) {
  const summary = guard.summarizeMergeCommand(commandText, { argv, env: targetEnv });
  guard.recordBlockedAttempt(${JSON.stringify('${BLOCKED_LOG}')}, { commandText: summary.text, withheldArguments: summary.withheld, lane, code: verdict.code, message: verdict.message,
    mergePolicy: policy.kind, mergePolicyBasis: policy.basis, mergePolicySource: policy.source, mergePolicyReason: policy.reason, mergeTarget: policy.target, mergeTargetEvidence: policy.targetEvidence.map((piece) => piece.kind) });
  process.stderr.write(\`gh: refused [\${verdict.code}] -- \${verdict.message}\\n\`);
  process.exit(1);
}
// Resolve the REAL gh: this wrapper's own directory stripped from PATH, so
// the lookup below cannot loop back to this file. Compared by REALPATH, not
// the literal string -- on macOS __dirname resolves through /private (a
// /var -> /private/var symlink), so a bare string-equality filter against
// the literal PATH entry never matches and the lookup below finds THIS
// script again, forever. Verified empirically: the unguarded version
// fork-bombed the host in seconds the first time this was tested for real.
const { realpathSync } = require('node:fs');
let selfDirReal;
try { selfDirReal = realpathSync(__dirname); } catch { selfDirReal = __dirname; }
const realPath = (process.env.PATH || '').split(':').filter((p) => {
  if (!p) return false;
  let real;
  try { real = realpathSync(p); } catch { real = p; }
  return real !== selfDirReal && !/(?:^|\\/)merge-role-guard-wrapper$/.test(real);
}).join(':');
const childEnv = { ...process.env, PATH: realPath };
delete childEnv.TC_GH_WRAPPER_ACTIVE;
try {
  execFileSync('gh', args, { stdio: 'inherit', env: childEnv });
} catch (err) {
  process.exit(typeof err.status === 'number' ? err.status : 1);
}
}).catch(() => { process.stderr.write('Merge check failed.\\n'); process.exit(1); });
`;

/**
 * The `curl` wrapper script {@link createRoleGuardWrapperScripts} writes
 * (#2878 I-Gate R1 BLOCKING 4): the same interception as {@link
 * GH_WRAPPER_TEMPLATE}, for the raw REST shape `detectMergeInvocation`
 * already recognizes (`curl -X PUT .../pulls/<n>/merge`) -- a non-Integrator
 * lane that reaches for `curl` directly instead of `gh` must hit the same
 * guard, not an unguarded second path to the same merge endpoint. Mirrors
 * the `gh` template line-for-line (own recursion-guard env var, own
 * realpath-based self-exclusion) rather than a parameterized generator, so
 * the escaping inside this outer template literal stays exactly as it is in
 * the already-verified `gh` version -- the session's own prior incident
 * here was a backslash-escaping-depth bug in a generated wrapper script,
 * not a logic bug, and a shared generator would reopen that exact risk for
 * no benefit (the two scripts are each under 70 lines and the diff between
 * them is three literal tokens: the binary name and the guard var name).
 * @type {string}
 */
const CURL_WRAPPER_TEMPLATE = `#!/usr/bin/env node
'use strict';
// Generated by lib/merge-role-guard.js#createRoleGuardWrapperScripts (#2866,
// #2601 Slice 2, #2878 BLOCKING 4). Do not edit by hand -- recreated on every
// session launch.
//
// SAFETY NET, independent of the realpath-based PATH filtering below -- see
// the \`gh\` wrapper's own comment for why this guard exists and is kept
// deliberately separate from the realpath fix.
if (process.env.TC_CURL_WRAPPER_ACTIVE === '1') {
  process.stderr.write('curl: wrapper re-entered itself; refusing rather than recursing.\\n');
  process.exit(1);
}
process.env.TC_CURL_WRAPPER_ACTIVE = '1';

const { execFileSync, execSync } = require('node:child_process');
const guard = require(${JSON.stringify('${GUARD_MODULE}')});

const args = process.argv.slice(2);
const argv = ['curl', ...args];
const commandText = argv.join(' ');
// Deliberately left unassigned (undefined), never null -- see the \`gh\`
// wrapper's identical comment; evaluateMergeRoleGuard fails closed on an
// unresolved lane with MERGE_ROLE_FORBIDDEN, not the wrong-shaped refusal a
// literal null would produce.
let lane;
if (process.env.TMUX) {
  try {
    lane = execSync('tmux display-message -p "#S"', { encoding: 'utf8' }).trim() || undefined;
  } catch {
    // Not inside a named tmux session (or tmux unavailable) -- lane stays
    // undefined, which evaluateMergeRoleGuard already fails closed on.
  }
}
// #4404 (A-691-4404-1, A-691-4449-1): the merge-method policy for the
// command's ACTUAL target (the repository its evidence names, else this
// checkout's origin), resolved per invocation because this wrapper is shared
// by every pane on the host. Unrestricted: the repository decides the
// method. Restricted: exactly one method must be named, within the bound.
// Undeterminable: nothing merges. The real argument vector is passed, so
// selections are read off argument boundaries. GH_REPO and GH_HOST are
// passed as the guard's target-selecting environment for symmetry with the
// gh wrapper, but curl reads no GH_* variable, so for this shape they are
// no target evidence and decide nothing; the destination is the URL alone.
// Nothing else is retained, and the refusal log keeps only the
// merge-relevant arguments. A refusal the repository itself answers below is
// passed through as the real command's exit status, never switched to
// another method or retried.
const targetEnv = { GH_REPO: process.env.GH_REPO, GH_HOST: process.env.GH_HOST };
const policy = guard.resolveMergePolicy({ cwd: process.cwd(), commandText, argv, lane, env: targetEnv });
guard.evaluateWrapper({ commandText, argv, lane, env: targetEnv, mergePolicy: policy }, __API_ORIGIN__).then((verdict) => {
if (verdict.ok === false) {
  const summary = guard.summarizeMergeCommand(commandText, { argv, env: targetEnv });
  guard.recordBlockedAttempt(${JSON.stringify('${BLOCKED_LOG}')}, { commandText: summary.text, withheldArguments: summary.withheld, lane, code: verdict.code, message: verdict.message,
    mergePolicy: policy.kind, mergePolicyBasis: policy.basis, mergePolicySource: policy.source, mergePolicyReason: policy.reason, mergeTarget: policy.target, mergeTargetEvidence: policy.targetEvidence.map((piece) => piece.kind) });
  process.stderr.write(\`curl: refused [\${verdict.code}] -- \${verdict.message}\\n\`);
  process.exit(1);
}
// Resolve the REAL curl, with this wrapper's own directory stripped from
// PATH by realpath (not literal string) comparison -- see the \`gh\` wrapper's
// identical comment for why literal comparison alone fork-bombs on macOS.
const { realpathSync } = require('node:fs');
let selfDirReal;
try { selfDirReal = realpathSync(__dirname); } catch { selfDirReal = __dirname; }
const realPath = (process.env.PATH || '').split(':').filter((p) => {
  if (!p) return false;
  let real;
  try { real = realpathSync(p); } catch { real = p; }
  return real !== selfDirReal && !/(?:^|\\/)merge-role-guard-wrapper$/.test(real);
}).join(':');
const childEnv = { ...process.env, PATH: realPath };
delete childEnv.TC_CURL_WRAPPER_ACTIVE;
try {
  execFileSync('curl', args, { stdio: 'inherit', env: childEnv });
} catch (err) {
  process.exit(typeof err.status === 'number' ? err.status : 1);
}
}).catch(() => { process.stderr.write('Merge check failed.\\n'); process.exit(1); });
`;

/**
 * The `tmux` wrapper script {@link createRoleGuardWrapperScripts} writes
 * (#2946, Architect Ruling A506-W2HF-SCOPE-R2): the same PATH-interception
 * shape as {@link GH_WRAPPER_TEMPLATE}/{@link CURL_WRAPPER_TEMPLATE}, but
 * delegating evaluation to `lib/tmux-guard.js#evaluateTmuxKillGuard`
 * instead of this module's own `evaluateMergeRoleGuard` -- a bare `tmux
 * kill-server` is an unrelated hazard (it kills the DEFAULT server and
 * every live session on it, not a disallowed PR merge) with its own
 * classifier. `${TMUX_GUARD_MODULE}` is substituted the same way
 * `${GUARD_MODULE}` is, just with `lib/tmux-guard.js`'s own absolute path
 * rather than this file's. No `tmux display-message` lane lookup here,
 * unlike the `gh`/`curl` templates: {@link module:lib/tmux-guard}'s
 * evaluator needs only the candidate command text, and this wrapper IS the
 * `tmux` on PATH that lookup would have called, so calling it from inside
 * this wrapper would recurse into itself for no reason.
 * @type {string}
 */
const TMUX_WRAPPER_TEMPLATE = `#!/usr/bin/env node
'use strict';
// Generated by lib/merge-role-guard.js#createRoleGuardWrapperScripts (#2946,
// Architect Ruling A506-W2HF-SCOPE-R2). Do not edit by hand -- recreated on
// every session launch.
//
// SAFETY NET, independent of the realpath-based PATH filtering below -- see
// the \`gh\` wrapper's own comment (lib/merge-role-guard.js) for why this
// guard exists and is kept deliberately separate from the realpath fix.
if (process.env.TC_TMUX_WRAPPER_ACTIVE === '1') {
  process.stderr.write('tmux: wrapper re-entered itself; refusing rather than recursing.\\n');
  process.exit(1);
}
process.env.TC_TMUX_WRAPPER_ACTIVE = '1';

const { execFileSync } = require('node:child_process');
const guard = require(${JSON.stringify('${TMUX_GUARD_MODULE}')});

const args = process.argv.slice(2);
const commandText = \`tmux \${args.join(' ')}\`;
const verdict = guard.evaluateTmuxKillGuard({ commandText });
if (verdict.ok === false) {
  process.stderr.write(\`tmux: refused [\${verdict.code}] -- \${verdict.message}\\n\`);
  process.exit(1);
}
// Resolve the REAL tmux, with this wrapper's own directory stripped from
// PATH by realpath (not literal string) comparison -- see the \`gh\`
// wrapper's identical comment for why literal comparison alone fork-bombs
// on macOS (a /var -> /private/var symlink makes a bare string filter
// never match the literal PATH entry, so the lookup below finds THIS
// script again, forever).
const { realpathSync } = require('node:fs');
let selfDirReal;
try { selfDirReal = realpathSync(__dirname); } catch { selfDirReal = __dirname; }
const realPath = (process.env.PATH || '').split(':').filter((p) => {
  if (!p) return false;
  let real;
  try { real = realpathSync(p); } catch { real = p; }
  return real !== selfDirReal && !/(?:^|\\/)merge-role-guard-wrapper$/.test(real);
}).join(':');
const childEnv = { ...process.env, PATH: realPath };
delete childEnv.TC_TMUX_WRAPPER_ACTIVE;
try {
  execFileSync('tmux', args, { stdio: 'inherit', env: childEnv });
} catch (err) {
  process.exit(typeof err.status === 'number' ? err.status : 1);
}
`;

/**
 * Write the `gh` PATH-wrapper script into `dir` (#2866, #2601 Slice 2) --
 * the launch-env wrapper this module's own docstring named as the real
 * interception point, since `lib/control-hooks.js`'s git hooks never see a
 * `gh pr merge` call at all. Idempotent and side-effect-free beyond the one
 * file: safe to call on every session launch, which is exactly how
 * `lib/sessions.js#_paneEnvironment` uses it -- recreating the script each
 * time means an upgrade of this module reaches every pane on its next
 * launch, with nothing to migrate.
 *
 * Deliberately NOT a static file committed to `bin/` (the originally
 * discussed shape): `bin/tc` is this car's only authorized `bin/` file
 * (Ruling A504-W1A-R2's envelope), and `lib/sessions.js#_paneEnvironment`
 * already prepends this repo's own `bin/` to every session's `PATH` --
 * writing a second, dynamically-generated wrapper directory and prepending
 * THAT achieves the same interception without adding an unauthorized file.
 * Writes `gh`, `curl` (#2878 I-Gate R1 BLOCKING 4: the same REST merge
 * endpoint is reachable via a raw `curl -X PUT .../pulls/<n>/merge`, not
 * only `gh pr merge`/`gh api`, so the PATH interception has to cover both
 * binaries or a non-Integrator lane has an unguarded second path), and
 * `tmux` (#2946, Architect Ruling A506-W2HF-SCOPE-R2: the same wrapper
 * directory, already on every pane's `PATH`, is the mechanical fix for a
 * bare `tmux kill-server` taking down the whole fleet -- see
 * `lib/tmux-guard.js`'s own doc comment).
 * @param {string} dir - Directory to write into; created if missing.
 * @param {string|null} [apiOrigin] - Service-owned loopback origin for standalone decisions.
 * @returns {{dir: string, file: string, curlFile: string, tmuxFile: string, guardModuleFile: string}}
 */
function createRoleGuardWrapperScripts(dir, apiOrigin = null) {
  // The refusal log is settled here, before anything is written, and not by
  // the wrapper when it refuses: worked out there, the path followed the
  // pane's own environment, so a test's refusals landed in the live log, and a
  // pane with another `HOME` recorded its refusals where nobody looks (#3967).
  const blockedLog = path.join(require('./tangleclaw-home').baseDir(), 'logs', 'merge-role-guard-blocked.jsonl');

  fs.mkdirSync(dir, { recursive: true });

  // #3130 — self-contained: the `gh`/`curl` wrappers used to `require()`
  // THIS FILE at its live, in-repo absolute path (`__filename`), so a
  // wrapper written by one checkout broke the instant that checkout moved,
  // was deleted, or was simply a DIFFERENT clone than the one that wrote it
  // (the exact shape `~/.tangleclaw/merge-role-guard-wrapper` is shared
  // across). Copying this module's own source into the SAME wrapper
  // directory the scripts already live in, and pointing them at the copy,
  // makes the whole directory self-contained — it has everything it needs
  // without the originating repo checkout still being there. This file's
  // own requires are `fs`/`path` only (Node builtins), so no other module
  // needs copying alongside it: the two siblings this function names are
  // looked up in the checkout, while the wrappers are being written.
  const guardModuleFile = path.join(dir, '_guard-module.js');
  fs.writeFileSync(guardModuleFile, fs.readFileSync(__filename), { mode: 0o644 });

  const file = path.join(dir, 'gh');
  const content = GH_WRAPPER_TEMPLATE.replace('${GUARD_MODULE}', guardModuleFile).replace('${BLOCKED_LOG}', blockedLog).replace('__API_ORIGIN__', JSON.stringify(apiOrigin));
  fs.writeFileSync(file, content, { mode: 0o755 });

  const curlFile = path.join(dir, 'curl');
  const curlContent = CURL_WRAPPER_TEMPLATE.replace('${GUARD_MODULE}', guardModuleFile).replace('${BLOCKED_LOG}', blockedLog).replace('__API_ORIGIN__', JSON.stringify(apiOrigin));
  fs.writeFileSync(curlFile, curlContent, { mode: 0o755 });

  const tmuxFile = path.join(dir, 'tmux');
  const tmuxContent = TMUX_WRAPPER_TEMPLATE.replace('${TMUX_GUARD_MODULE}', require.resolve('./tmux-guard'));
  fs.writeFileSync(tmuxFile, tmuxContent, { mode: 0o755 });

  return { dir, file, curlFile, tmuxFile, guardModuleFile };
}

/**
 * Append one audit line for a command `evaluateMergeRoleGuard` refused —
 * the record a HOLD-style authority mechanism keeps of what it actually
 * stopped, not just that it can. Best-effort and never throws: an audit
 * trail write failing must never be the reason a refusal that already
 * happened looks like it didn't (the same posture `lib/decision-routing.js`'s
 * `_recordEvent` takes — "an event is a record of what already happened,
 * not a gate").
 * @param {string} file - Absolute path to append to. There is no default: the wrappers name the log they were written with.
 * @param {{commandText: string, withheldArguments?: number, lane: (string|null), role: (string|null), code: string, message: string, at?: string,
 *   mergePolicy?: string, mergePolicyBasis?: (string|null), mergePolicySource?: (string|null), mergePolicyReason?: (string|null), mergeTarget?: (string|null),
 *   mergeTargetEvidence?: (string|{kind: string})[]}} record -
 *   `commandText` is what the caller chooses to keep of the command (the wrappers pass {@link summarizeMergeCommand}'s
 *   text and count the arguments they withheld in `withheldArguments`, A-691-4449-1). `mergePolicy` (the kind),
 *   `mergePolicyBasis` (unrestricted-managed, standalone-restricted, standalone-named, tangleclaw-floor or undeterminable),
 *   `mergePolicySource`, `mergePolicyReason`, `mergeTarget` and `mergeTargetEvidence` (#4404) say which merge-method
 *   policy the wrapper resolved, for which target, on what evidence and why, when the wrapper knows. The evidence is
 *   persisted as its source labels only (`flag`, `url`, `path`, `env`): a piece given as an object keeps its `kind` and
 *   nothing else, so no repository name read from the environment or the command ever reaches the log through this
 *   field; the resolved `mergeTarget` is the one identity the record keeps (A-691-4449-1, PRR-B on PR #4449).
 * @returns {boolean} Whether the write succeeded.
 */
/**
 * Reduce target evidence to its source labels, dropping every value: a
 * string is a label already, an object contributes its `kind` only, and
 * anything else is left out.
 * @param {unknown[]} pieces
 * @returns {string[]}
 */
function _evidenceLabels(pieces) {
  const out = [];
  for (const piece of pieces) {
    if (typeof piece === 'string') out.push(piece);
    else if (piece && typeof piece === 'object' && typeof piece.kind === 'string') out.push(piece.kind);
  }
  return out;
}

function recordBlockedAttempt(file, record) {
  const r = record || {};
  const line = JSON.stringify({
    at: r.at || new Date().toISOString(),
    commandText: r.commandText || null,
    lane: r.lane || null,
    role: r.role || null,
    code: r.code || null,
    message: r.message || null,
    ...(typeof r.withheldArguments === 'number' ? { withheldArguments: r.withheldArguments } : {}),
    ...(r.mergePolicy ? {
      mergePolicy: r.mergePolicy, mergePolicyBasis: r.mergePolicyBasis || null, mergePolicySource: r.mergePolicySource || null, mergePolicyReason: r.mergePolicyReason || null, mergeTarget: r.mergeTarget || null,
      ...(Array.isArray(r.mergeTargetEvidence) ? { mergeTargetEvidence: _evidenceLabels(r.mergeTargetEvidence) } : {})
    } : {})
  });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${line}\n`);
    return true;
  } catch {
    // prawduct:allow prawduct/broad-except -- an audit-log write is advisory;
    // the refusal it describes already happened and must stand regardless.
    return false;
  }
}

module.exports = {
  ROLE_CATEGORIES,
  FORBIDDEN_ROLE_CATEGORIES,
  ALLOWED_MERGE_METHOD,
  MERGE_METHODS,
  TRUE_MERGE_ONLY_LANE_RE,
  TRUE_MERGE_ONLY_REPOS,
  MERGE_POLICY_KINDS,
  SHORT_METHOD_FLAGS,
  DEFAULT_REPO_HOST,
  detectMergeInvocation,
  parseRepoFromCommand,
  summarizeMergeCommand,
  repoFromOriginUrl,
  mergeMethodsProblem,
  readProjectMergeMethods,
  isTrueMergeOnlyRepo,
  locateProjectConfig,
  findProjectConfigFile,
  resolveMergePolicy,
  evaluateMergeRoleGuard,
  evaluateWrapper,
  isStandaloneLane,
  checkoutDigest,
  createRoleGuardWrapperScripts,
  recordBlockedAttempt,
  // Exported for #2878 I-Gate R1 BLOCKING 3 (lib/routes/sessions.js's
  // merge-gate override authority): the SAME lane-id -> role mapping this
  // module already uses for "who may merge a PR", reused rather than
  // duplicated for "who may override another lane's hold".
  _resolveRoleCategory
};
