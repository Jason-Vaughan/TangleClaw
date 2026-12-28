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
 * A pure classifier/evaluator: {@link detectMergeInvocation} and
 * {@link evaluateMergeRoleGuard} take a candidate shell command string and
 * the caller's own already-resolved role/lane identity as plain data, and
 * return a computed verdict -- nothing here reads `TANGLECLAW_ROLE` from the
 * environment, intercepts a real shell command, or writes a launch-env `PATH`
 * wrapper or hook file. Wiring this into an actual pre-execution guard (a
 * launch-env wrapper, a `tc` verb, an engine shell hook) is Slice 2,
 * deliberately deferred so Car 61-A stays 100% file-disjoint from this
 * wave's other `v5.61.0` cars.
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
 * Standalone projects the Operator granted PR-merge authority to by name,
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
 * A refusal, in the one shape this module always answers with.
 * @param {string} code
 * @param {string} message
 * @returns {{ok: false, code: string, message: string}}
 */
function _refuse(code, message) {
  return { ok: false, code, message };
}

/**
 * Lane ids this module recognizes as an Integrator, beyond the fleet's own
 * `TC-Lane-INT` (#3110): a bare `<fleet>-INT` (`TV-INT`, the `TangleVision`
 * fleet's own Integrator) or `<fleet>-Lane-INT`, plus two standalone repos
 * the Operator separately granted PR-merge authority to outright by name --
 * `TiLT v2` (`#31`, Rule #399) and `Monad-1` (`#55`, Rule #401) -- neither of
 * which follows the `*-INT`-suffix convention at all. `TiLT v2` matches both
 * a space and a hyphen (`TiLT v2` / `TiLT-v2`): `store.projects` holds the
 * real name with a space (PRR-B I-Gate R1 BLOCKING 2, PR #3118) --
 * `lib/tmux.js#toSessionName` only maps it to a hyphen for the TMUX SESSION
 * name, which is not what `lib/routes/sessions.js#_mergeGateCallerIdentity`
 * resolves this module's `lane` input from (it reads `store.projects`' own
 * `name` column directly).
 * @type {RegExp}
 */
const INTEGRATOR_LANE_RE = /^(?:TC-Lane-INT|[A-Za-z0-9]+-(?:Lane-)?INT|TiLT[- ]v2|Monad-1)$/i;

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
 * would hand them to the program (#4404, A-691-4449-1 §3): whitespace
 * separates, single quotes are literal, double quotes keep spaces and
 * honour a backslash before `"`, `\`, `$` and a backtick, a backslash
 * outside quotes escapes the next character. No expansion of any kind. The
 * generated wrappers never need this -- they pass their real `argv` -- but a
 * shell hook sees one line, and reading method selections off argument
 * boundaries is what keeps a method word inside `--body "..."` from being a
 * selection.
 * @param {string} text
 * @returns {string[]}
 */
function _tokenize(text) {
  const tokens = [];
  let cur = null;
  let quote = null;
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
    if (/\s/.test(ch)) { if (cur !== null) { tokens.push(cur); cur = null; } continue; }
    cur = (cur ?? '') + ch;
  }
  if (cur !== null) tokens.push(cur);
  return tokens;
}

/** @param {string} s @returns {boolean} Whether `s` can be an owner or repository segment. */
function _isRepoSegment(s) { return /^[A-Za-z0-9._-]+$/.test(s); }
/** @param {string} s @returns {boolean} Whether `s` reads as a host, with an optional port. */
function _isHost(s) { return /^[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?$/.test(s) && /[.:]/.test(s); }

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
 * Every method the body of a REST merge request selects (`"merge_method":
 * "squash"`, `merge_method=squash`), in order of appearance.
 * @param {string|null} body
 * @returns {string[]}
 */
function _methodsInBody(body) {
  const out = [];
  if (typeof body !== 'string') return out;
  const re = /merge_method["']?\s*[=:]\s*["']?([A-Za-z]+)/gi;
  let m;
  while ((m = re.exec(body)) !== null) out.push(m[1].toLowerCase());
  return out;
}

/**
 * Scan a `gh pr merge` argument list (#4404, A-691-4449-1 §3): method
 * selections are read only from argument tokens that ARE the flags
 * (`--merge`/`--squash`/`--rebase`, `-m`/`-s`/`-r`, alone or in a short
 * cluster, `--squash=true`), never from the value of an option that takes
 * one (`--body`, `--subject`, ...) and never from free text; target evidence
 * is read from `--repo`/`-R` and a positional pull-request URL. `kept` is
 * the argument subset a refusal log may hold: the invocation shape, the PR
 * reference, the selections, the repository and the exact-head pin; every
 * other argument is withheld as unrelated.
 * @param {string[]} tokens - The whole argv, `gh` first
 * @param {string} defaultHost
 * @returns {{selections: string[], flagRepo: (string|null), urlRepo: (string|null), kept: string[], withheld: number}}
 */
function _scanPrMerge(tokens, defaultHost) {
  const selections = [];
  const kept = [];
  let flagRepo = null;
  let urlRepo = null;
  let withheld = 0;
  const start = tokens.findIndex((t, i) => t === 'merge' && tokens[i - 1] === 'pr');
  if (start < 0) return { selections, flagRepo, urlRepo, kept: [...tokens], withheld };
  kept.push(...tokens.slice(0, start + 1));
  const positional = (t) => {
    const u = _repoFromPullUrl(t);
    if (u) { urlRepo = u; kept.push(t); } else if (/^\d+$/.test(t)) kept.push(t); else withheld++;
  };
  let positionalOnly = false;
  for (let i = start + 1; i < tokens.length; i++) {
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
        if (name === '--repo' || name === '--match-head-commit') {
          if (name === '--repo') flagRepo = _qualify(value, defaultHost) || flagRepo;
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
            flagRepo = _qualify(value, defaultHost) || flagRepo;
            keep += inline ? `R${inline}` : 'R';
            if (!inline && value !== null) keptValue = value;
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
  return { selections, flagRepo, urlRepo, kept, withheld };
}

/**
 * Scan a `gh api` argument list: the endpoint (a bare `repos/...` path or a
 * full URL), `--hostname`, and `merge_method` fields (`-f`, `-F`,
 * `--raw-field`, `--field`). Other options and their values are withheld.
 * @param {string[]} tokens
 * @param {string} defaultHost
 * @returns {{selections: string[], pathRepo: (string|null), kept: string[], withheld: number}}
 */
function _scanGhApi(tokens, defaultHost) {
  const selections = [];
  const kept = [];
  let endpoint = null;
  let hostname = null;
  let withheld = 0;
  const start = tokens.indexOf('api');
  if (start < 0) return { selections, pathRepo: null, kept: [...tokens], withheld };
  kept.push(...tokens.slice(0, start + 1));
  for (let i = start + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('-')) {
      const eq = t.startsWith('--') ? t.indexOf('=') : -1;
      const name = eq > 0 ? t.slice(0, eq) : t;
      if (GH_API_VALUE_OPTIONS.has(name)) {
        const { value, consumed } = _optionValue(tokens, i);
        if (name === '--hostname') { hostname = value; kept.push(t); if (consumed) kept.push(value); }
        else if (['-f', '-F', '--raw-field', '--field'].includes(name) && typeof value === 'string' && /^merge_method=/i.test(value)) { selections.push(value.slice(value.indexOf('=') + 1).toLowerCase()); kept.push(t); if (consumed) kept.push(value); }
        else if (name === '-X' || name === '--method') { kept.push(t); if (consumed) kept.push(value); }
        else withheld += 1 + consumed;
        i += consumed;
      } else {
        withheld++;
      }
      continue;
    }
    if (endpoint === null) { endpoint = t; kept.push(t); } else withheld++;
  }
  const pathRepo = endpoint === null ? null : _repoFromEndpoint(endpoint, hostname || defaultHost);
  return { selections, pathRepo, kept, withheld };
}

/**
 * Scan a `curl` argument list: the URL (positional or `--url`), the request
 * method, and `merge_method` in the body options. Headers, credentials and
 * every other option value are withheld; the body itself is kept only as
 * the `merge_method` fields it carried.
 * @param {string[]} tokens
 * @returns {{selections: string[], pathRepo: (string|null), kept: string[], withheld: number}}
 */
function _scanCurl(tokens) {
  const selections = [];
  const kept = [tokens[0]];
  let url = null;
  let withheld = 0;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('-') && t !== '-') {
      const name = t.startsWith('--') && t.includes('=') ? t.slice(0, t.indexOf('=')) : (/^-X\S+$/.test(t) ? '-X' : t);
      if (CURL_VALUE_OPTIONS.has(name)) {
        const inline = /^-X\S+$/.test(t) ? t.slice(2) : null;
        const { value, consumed } = inline !== null ? { value: inline, consumed: 0 } : _optionValue(tokens, i);
        if (name === '-X' || name === '--request') { kept.push(t); if (consumed) kept.push(value); }
        else if (name === '--url') { url = value; kept.push(t); if (consumed) kept.push(value); }
        else if (CURL_DATA_OPTIONS.has(name)) {
          const methods = _methodsInBody(value);
          selections.push(...methods);
          if (methods.length > 0) { kept.push(name, JSON.stringify({ merge_method: methods.length === 1 ? methods[0] : methods })); } else withheld += 1 + consumed;
        } else withheld += 1 + consumed;
        i += consumed;
      } else {
        withheld++;
      }
      continue;
    }
    if (/^https?:\/\//i.test(t) && url === null) { url = t; kept.push(t); } else withheld++;
  }
  return { selections, pathRepo: url === null ? null : _repoFromEndpoint(url, DEFAULT_REPO_HOST), kept, withheld };
}

/**
 * Collect the evidence of which repository a merge command targets, and
 * every method it selects (#4404, A-691-4449-1 §2-3; PRR-B on PR #4449).
 * Evidence, in the order `gh` itself honours it: an explicit repository on
 * the command (`--repo`/`-R`, a positional pull-request URL, the REST path
 * with its host), then `GH_REPO` from the environment the command runs
 * with (`GH_HOST` naming the host of a bare `OWNER/REPO`), then -- not here,
 * but in {@link resolveMergePolicy} -- the checkout's own `origin`. Two
 * pieces of evidence that name different repositories are a conflict, not
 * a precedence call: this guard does not guess which one the program will
 * honour, it reports both and {@link evaluateMergeRoleGuard} refuses.
 * `curl` reads no `GH_*` variable, so the environment is evidence only for
 * a `gh` shape.
 * @param {string[]} tokens - The argument vector, program first
 * @param {('gh-pr-merge'|'gh-api'|'rest-put'|null)} via
 * @param {{GH_REPO?: string, GH_HOST?: string}} env - The target-selecting environment, an explicit object (never read from `process.env` here)
 * @returns {{selections: string[], repo: (string|null), pieces: {kind: string, repo: string}[], conflict: (string|null), kept: string[], withheld: number}}
 */
function _collectEvidence(tokens, via, env) {
  const e = env && typeof env === 'object' ? env : {};
  const defaultHost = typeof e.GH_HOST === 'string' && e.GH_HOST.trim() ? e.GH_HOST.trim().toLowerCase() : DEFAULT_REPO_HOST;
  const pieces = [];
  let scan;
  if (via === 'rest-put' || tokens[0] === 'curl') {
    scan = _scanCurl(tokens);
    if (scan.pathRepo) pieces.push({ kind: 'path', repo: scan.pathRepo });
  } else if (via === 'gh-api' || tokens.includes('api')) {
    scan = _scanGhApi(tokens, defaultHost);
    if (scan.pathRepo) pieces.push({ kind: 'path', repo: scan.pathRepo });
  } else {
    scan = _scanPrMerge(tokens, defaultHost);
    if (scan.flagRepo) pieces.push({ kind: 'flag', repo: scan.flagRepo });
    if (scan.urlRepo) pieces.push({ kind: 'url', repo: scan.urlRepo });
  }
  if (tokens[0] !== 'curl' && via !== 'rest-put' && typeof e.GH_REPO === 'string' && e.GH_REPO.trim()) {
    const envRepo = _qualify(e.GH_REPO, defaultHost);
    // An unreadable GH_REPO is still evidence that the environment selects a
    // target; its raw value is never carried (INT on PR #4449: labels only).
    pieces.push({ kind: 'env', repo: envRepo || '(unreadable GH_REPO)' });
  }
  let conflict = null;
  for (let i = 1; i < pieces.length && conflict === null; i++) {
    if (!_sameRepo(pieces[0].repo, pieces[i].repo)) conflict = `${pieces[0].kind} names ${pieces[0].repo}, ${pieces[i].kind} names ${pieces[i].repo}`;
  }
  const selections = [...new Set(scan.selections.filter((m) => MERGE_METHODS.includes(m)))];
  const unknownSelections = scan.selections.filter((m) => !MERGE_METHODS.includes(m));
  return {
    selections: unknownSelections.length > 0 ? [...selections, ...unknownSelections.map((m) => `?${m}`)] : selections,
    repo: conflict === null && pieces.length > 0 ? pieces[0].repo : null,
    pieces,
    conflict,
    kept: scan.kept,
    withheld: scan.withheld
  };
}

/**
 * Whether a candidate shell command invokes a PR merge, and which merge
 * method it names, if any (#2601). Recognizes `gh pr merge`, `gh api ...
 * /pulls/<n>/merge` and a raw `curl -X PUT .../pulls/<n>/merge` -- the three
 * shapes the ruling names ("across engine shell/command hooks and
 * wrappers"). A command with none of these patterns is not a merge
 * invocation at all; this function never raises on one, since most commands
 * a shell hook sees are not a merge attempt.
 *
 * Since #4404 (A-691-4449-1 §3) selections and the target are read from
 * argument tokens: `options.argv` when the caller has the real vector (the
 * generated wrappers do), else {@link _tokenize} of `commandText`. A method
 * word inside an option's value or in free text selects nothing; two
 * different methods selected at once are `conflictingMethods`, and
 * `mergeMethod` is the one method selected, or null.
 * @param {string} commandText
 * @param {{argv?: string[], env?: {GH_REPO?: string, GH_HOST?: string}}} [options] - `env` is the target-selecting
 *   environment the command runs with, as an explicit object; nothing is read from `process.env` here.
 * @returns {{isMergeInvocation: boolean, mergeMethod: (string|null), mergeMethods: string[], conflictingMethods: boolean,
 *   via: (string|null), repo: (string|null), targetEvidence: {kind: string, repo: string}[], conflictingTargets: boolean,
 *   conflictDetail: (string|null)}} `repo` is the repository the command's evidence names, `host/owner/name`, or null when
 *   the checkout decides or the evidence conflicts (#4404, {@link parseRepoFromCommand}).
 */
function detectMergeInvocation(commandText, options) {
  const none = { isMergeInvocation: false, mergeMethod: null, mergeMethods: [], conflictingMethods: false, via: null, repo: null, targetEvidence: [], conflictingTargets: false, conflictDetail: null };
  if (typeof commandText !== 'string' || !commandText) return none;
  const isGhPrMerge = /\bgh\s+pr\s+merge\b/.test(commandText);
  const mergeEndpointRe = /\/pulls\/[^/\s"']+\/merge\b/;
  const isGhApiMerge = !isGhPrMerge && /\bgh\s+api\b/.test(commandText) && mergeEndpointRe.test(commandText);
  const isRestPutMerge = !isGhPrMerge && !isGhApiMerge && /-X\s*PUT\b/i.test(commandText) && mergeEndpointRe.test(commandText);
  const isMergeInvocation = isGhPrMerge || isGhApiMerge || isRestPutMerge;
  if (!isMergeInvocation) return none;
  const via = isGhPrMerge ? 'gh-pr-merge' : (isGhApiMerge ? 'gh-api' : 'rest-put');
  const tokens = options && Array.isArray(options.argv) ? options.argv.map(String) : _tokenize(commandText);
  const evidence = _collectEvidence(tokens, via, options && options.env);
  const known = evidence.selections.filter((m) => MERGE_METHODS.includes(m));
  const conflictingMethods = evidence.selections.length > 1;
  return {
    isMergeInvocation,
    mergeMethod: !conflictingMethods && known.length === 1 ? known[0] : null,
    mergeMethods: evidence.selections,
    conflictingMethods,
    via,
    repo: evidence.repo,
    targetEvidence: evidence.pieces,
    conflictingTargets: evidence.conflict !== null,
    conflictDetail: evidence.conflict
  };
}

/**
 * The repository a candidate merge command names outright, as
 * `host/owner/name`, or null when it names none and `gh` would resolve the
 * checkout it runs in, or when its evidence conflicts (#4404). Read from
 * `--repo`/`-R` (`OWNER/REPO` or `HOST/OWNER/REPO`, with or without `=`),
 * from a positional pull-request URL, from the REST path with its host, and
 * from `GH_REPO`/`GH_HOST` in `options.env` for a `gh` shape. The merge-
 * method policy is resolved for the repository the command actually
 * targets, so a command aimed at another repository never borrows this
 * checkout's list: see {@link resolveMergePolicy}.
 * @param {string} commandText
 * @param {{argv?: string[], env?: {GH_REPO?: string, GH_HOST?: string}}} [options]
 * @returns {string|null}
 */
function parseRepoFromCommand(commandText, options) {
  if (typeof commandText !== 'string' || !commandText) return null;
  const tokens = options && Array.isArray(options.argv) ? options.argv.map(String) : _tokenize(commandText);
  const via = /\bgh\s+pr\s+merge\b/.test(commandText) ? 'gh-pr-merge' : (/\bgh\s+api\b/.test(commandText) ? 'gh-api' : (tokens[0] === 'curl' ? 'rest-put' : null));
  return _collectEvidence(tokens, via, options && options.env).repo;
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
 * repository named and the exact-head pin, with every other argument
 * withheld and counted. A command that is not a merge invocation is
 * described by its first two tokens only.
 * @param {string} commandText
 * @param {{argv?: string[], env?: object}} [options]
 * @returns {{text: string, withheld: number}}
 */
function summarizeMergeCommand(commandText, options) {
  if (typeof commandText !== 'string' || !commandText) return { text: '', withheld: 0 };
  const tokens = options && Array.isArray(options.argv) ? options.argv.map(String) : _tokenize(commandText);
  const detected = detectMergeInvocation(commandText, options);
  if (!detected.isMergeInvocation) return { text: tokens.slice(0, 2).join(' '), withheld: Math.max(0, tokens.length - 2) };
  const evidence = _collectEvidence(tokens, detected.via, options && options.env);
  return { text: evidence.kept.join(' '), withheld: evidence.withheld };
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
 * Locate the applicable `.tangleclaw/project.json` for a working directory
 * (#4404, A-691-4449-1 §2): the nearest one at or above `startDir`, looking
 * no further than `stopAt`, the top level of the checkout `startDir` stands
 * in. The boundary is what keeps a nested checkout with no file of its own
 * from inheriting an enclosing checkout's list while `git` reports the
 * inner `origin`; a plain subdirectory of a checkout still reads its root's
 * file. With no `stopAt` (a caller outside any checkout) the walk reaches
 * the filesystem root, as it did before the boundary existed.
 *
 * Absence and failure are different answers: a candidate that does not
 * exist (`ENOENT`, or a path component that is a file, `ENOTDIR`) is absent
 * and the walk continues; any other error (a permission the wrapper lacks,
 * a symlink loop, an I/O fault) is a lookup failure, reported as such and
 * never read as "no configuration", since the policy may well be written
 * in the file that could not be examined. A symbolic link is followed and
 * read; a link whose target is missing is a BROKEN configuration link,
 * which is a failure too: something was configured there, and it cannot be
 * read.
 * @param {string} startDir
 * @param {string|null} [stopAt] - The last directory examined (the checkout's top level); null or omitted for no boundary
 * @returns {{configFile: (string|null), error: (string|null)}} `configFile` is the file found, null
 *   when none exists within the boundary or on failure; `error` names the failure (path and code), else null.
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
  let boundary = null;
  if (typeof stopAt === 'string' && stopAt) {
    try {
      boundary = fs.realpathSync(stopAt);
      const real = fs.realpathSync(dir);
      if (real !== boundary && !real.startsWith(`${boundary}${path.sep}`)) {
        return { configFile: null, error: `${dir}: not inside the checkout at ${stopAt}` };
      }
      dir = real;
    } catch (err) {
      return { configFile: null, error: `${stopAt}: ${err && err.code ? err.code : String(err)}` };
    }
  }
  for (;;) {
    const candidate = path.join(dir, PROJECT_CONFIG_RELATIVE);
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
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { configFile: null, error: `${candidate}: ${code || String(err)}` };
      }
    }
    if (boundary !== null && dir === boundary) return { configFile: null, error: null };
    const parent = path.dirname(dir);
    if (parent === dir) return { configFile: null, error: null };
    dir = parent;
  }
}

/**
 * The nearest `.tangleclaw/project.json` at or above `startDir`, or null
 * when there is none (#4404): {@link locateProjectConfig} without the
 * failure channel or a boundary, for callers that only need the path. A
 * lookup failure answers null here too, so a policy decision must use
 * {@link locateProjectConfig} and read `error`.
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
 * is what `git` reports for `cwd`: its top level bounds the project-file
 * lookup ({@link locateProjectConfig}), so a nested checkout never inherits
 * an enclosing one's list, and its `origin` is the identity compared.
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
  const target = named || origin || null;
  const targetEvidence = detected.targetEvidence;
  const undeterminable = (reason) => ({ kind: 'undeterminable', methods: null, target, targetEvidence, configFile: null, source: null, basis: 'undeterminable', reason });
  if (detected.conflictingTargets) {
    // Two pieces of evidence name different repositories. Which one the
    // program would honour is its business; this guard resolves no policy
    // for a target it cannot name with certainty.
    return undeterminable(`the command's target evidence conflicts (${detected.conflictDetail}), so the actual target of the merge cannot be determined`);
  }
  if (target === null) {
    // The command names no repository and the checkout has no readable
    // origin: there is no actual target to resolve a policy for, and a
    // policy resolved for nothing in particular is not a policy.
    return undeterminable('the command names no repository and this checkout has no readable origin remote, so the actual target of the merge cannot be determined');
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
      reason: configFile ? `${configFile} configures no mergeMethods (null)` : (topLevel ? `no ${PROJECT_CONFIG_RELATIVE} at or above the working directory within its checkout` : `no ${PROJECT_CONFIG_RELATIVE} at or above the working directory`)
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
      `conflicting merge methods are named (${detected.mergeMethods.map((m) => (m.startsWith('?') ? m.slice(1) : `--${m}`)).join(', ')}) and this target is restricted to ${boundText}${because}; name one method.`);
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
 * other than the one the command names, is refused as undetermined.
 * @param {object} input
 * @param {string} input.commandText - The candidate shell command
 * @param {string[]} [input.argv] - The real argument vector, program first, when the caller has it (the generated
 *   wrappers do); selections and target are then read off its boundaries rather than a re-tokenized `commandText`
 * @param {{GH_REPO?: string, GH_HOST?: string}} [input.env] - The target-selecting environment the command runs with,
 *   as an explicit object; nothing is read from `process.env` here
 * @param {string} [input.role] - One of {@link ROLE_CATEGORIES}
 * @param {string} [input.lane] - A lane id (`TC-Lane-A`..`TC-Lane-D`, `TC-Lane-INT`,
 *   `TC-Lane-PRR-A`/`-B`, `TC-Lane-Arc`, `TC-Lane-PM`, a multi-fleet Integrator
 *   such as `TV-INT`, or a standalone repo granted its own merge authority --
 *   `TiLT-v2`, `Monad-1`), used only when `role` is absent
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
 *   Without it, the standalone Rule #282 path applies.
 * @returns {{ok: true, result: {allowed: true, reason: string}}|{ok: false, code: string, message: string}}
 */
function evaluateMergeRoleGuard(input) {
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
  if (category !== 'operator' && category !== 'integrator') {
    return _refuse('MERGE_ROLE_FORBIDDEN',
      'Only the Integrator or an explicit operator may merge a PR (Rule #282); '
      + `this caller's role/lane (${input.role || input.lane || 'unrecognized'}) is not authorized.`);
  }
  const who = category === 'operator' ? 'explicit operator context' : 'authorized Integrator';
  if (detected.conflictingTargets) {
    return _refuse('MERGE_POLICY_UNDETERMINED',
      `the command's target evidence conflicts (${detected.conflictDetail}); nothing merges until one repository is named.`);
  }
  if (policy !== undefined && typeof policy.target === 'string' && policy.target && detected.repo && !_sameRepo(policy.target, detected.repo)) {
    return _refuse('MERGE_POLICY_UNDETERMINED',
      `the merge-method policy was resolved for ${policy.target} but the command names ${detected.repo}; inconsistent target evidence merges nothing.`);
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
      `conflicting merge methods are named (${detected.mergeMethods.map((m) => (m.startsWith('?') ? m.slice(1) : `--${m}`)).join(', ')}); name one method.`);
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
const verdict = guard.evaluateMergeRoleGuard({ commandText, argv, lane, env: targetEnv, mergePolicy: policy });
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
// selections are read off argument boundaries, and the only environment
// consulted is what the real program reads for its target (GH_REPO,
// GH_HOST); nothing else is retained, and the refusal log keeps only the
// merge-relevant arguments. A refusal the repository itself answers below is
// passed through as the real command's exit status, never switched to
// another method or retried.
const targetEnv = { GH_REPO: process.env.GH_REPO, GH_HOST: process.env.GH_HOST };
const policy = guard.resolveMergePolicy({ cwd: process.cwd(), commandText, argv, lane, env: targetEnv });
const verdict = guard.evaluateMergeRoleGuard({ commandText, argv, lane, env: targetEnv, mergePolicy: policy });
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
 * @returns {{dir: string, file: string, curlFile: string, tmuxFile: string, guardModuleFile: string}}
 */
function createRoleGuardWrapperScripts(dir) {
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
  const content = GH_WRAPPER_TEMPLATE.replace('${GUARD_MODULE}', guardModuleFile).replace('${BLOCKED_LOG}', blockedLog);
  fs.writeFileSync(file, content, { mode: 0o755 });

  const curlFile = path.join(dir, 'curl');
  const curlContent = CURL_WRAPPER_TEMPLATE.replace('${GUARD_MODULE}', guardModuleFile).replace('${BLOCKED_LOG}', blockedLog);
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
  createRoleGuardWrapperScripts,
  recordBlockedAttempt,
  // Exported for #2878 I-Gate R1 BLOCKING 3 (lib/routes/sessions.js's
  // merge-gate override authority): the SAME lane-id -> role mapping this
  // module already uses for "who may merge a PR", reused rather than
  // duplicated for "who may override another lane's hold".
  _resolveRoleCategory
};
