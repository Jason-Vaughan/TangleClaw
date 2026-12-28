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
 * checkout preference. Compared case-insensitively as `owner/name`, against
 * the repository a command names outright (`--repo`, a REST path) or, when
 * it names none, the `origin` of the checkout it runs in.
 * @type {ReadonlyArray<string>}
 */
const TRUE_MERGE_ONLY_REPOS = Object.freeze(['Jason-Vaughan/TangleClaw']);

/** The kinds a resolved merge-method policy can be ({@link resolveMergePolicy}). */
const MERGE_POLICY_KINDS = Object.freeze(['unrestricted', 'restricted', 'undeterminable']);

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
 * Whether a candidate shell command invokes a PR merge, and which merge
 * method it names, if any (#2601). Recognizes `gh pr merge`, `gh api ...
 * /pulls/<n>/merge` and a raw `curl -X PUT .../pulls/<n>/merge` -- the three
 * shapes the ruling names ("across engine shell/command hooks and
 * wrappers"). A command with none of these patterns is not a merge
 * invocation at all; this function never raises on one, since most commands
 * a shell hook sees are not a merge attempt.
 * @param {string} commandText
 * @returns {{isMergeInvocation: boolean, mergeMethod: (string|null), via: (string|null), repo: (string|null)}} `repo`
 *   is the repository the command names outright, `owner/name`, or null (#4404, {@link parseRepoFromCommand}).
 */
function detectMergeInvocation(commandText) {
  if (typeof commandText !== 'string' || !commandText) {
    return { isMergeInvocation: false, mergeMethod: null, via: null, repo: null };
  }
  const isGhPrMerge = /\bgh\s+pr\s+merge\b/.test(commandText);
  const mergeEndpointRe = /\/pulls\/[^/\s"']+\/merge\b/;
  const isGhApiMerge = !isGhPrMerge && /\bgh\s+api\b/.test(commandText) && mergeEndpointRe.test(commandText);
  const isRestPutMerge = !isGhPrMerge && !isGhApiMerge && /-X\s*PUT\b/i.test(commandText) && mergeEndpointRe.test(commandText);
  const isMergeInvocation = isGhPrMerge || isGhApiMerge || isRestPutMerge;

  let mergeMethod = null;
  for (const method of MERGE_METHODS) {
    if (new RegExp(`--${method}\\b`).test(commandText) || new RegExp(`merge_method["']?[=:\\s]+["']?${method}`, 'i').test(commandText)) {
      mergeMethod = method;
      break;
    }
  }
  if (!mergeMethod) {
    for (const [flag, method] of Object.entries(SHORT_METHOD_FLAGS)) {
      if (new RegExp(`(?:^|\\s)-${flag}(?:\\s|$)`).test(commandText)) {
        mergeMethod = method;
        break;
      }
    }
  }

  return {
    isMergeInvocation,
    mergeMethod,
    via: isGhPrMerge ? 'gh-pr-merge' : (isGhApiMerge ? 'gh-api' : (isRestPutMerge ? 'rest-put' : null)),
    repo: isMergeInvocation ? parseRepoFromCommand(commandText) : null
  };
}

/**
 * The repository a candidate merge command names outright, as `owner/name`,
 * or null when it names none and `gh` would resolve the checkout it runs in
 * (#4404). Read from `--repo`/`-R` (`OWNER/REPO` or `HOST/OWNER/REPO`, with
 * or without `=`) and from the REST path (`repos/<owner>/<repo>/pulls/...`).
 * The merge-method policy is resolved for the repository the command
 * actually targets, so a command aimed at another repository never borrows
 * this checkout's list: see {@link resolveMergePolicy}.
 * @param {string} commandText
 * @returns {string|null}
 */
function parseRepoFromCommand(commandText) {
  if (typeof commandText !== 'string' || !commandText) return null;
  const flag = /(?:^|\s)(?:--repo|-R)(?:=|\s+)["']?([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){1,2})["']?(?=\s|$)/.exec(commandText);
  if (flag) {
    const parts = flag[1].split('/');
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  const rest = /\/repos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pulls\//.exec(commandText)
    || /(?:^|\s)["']?repos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pulls\//.exec(commandText);
  return rest ? `${rest[1]}/${rest[2]}` : null;
}

/**
 * The `owner/name` a git remote URL points at, or null when it cannot be
 * read as one (#4404). Accepts the https, ssh (`git@host:owner/name`) and
 * `ssh://` spellings, with or without a trailing `.git`.
 * @param {string|null|undefined} url
 * @returns {string|null}
 */
function repoFromOriginUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const m = /[/:]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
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
 * Locate the nearest `.tangleclaw/project.json` at or above `startDir`
 * (#4404). A plain directory walk, no `git`: the wrapper must answer the
 * same way inside a worktree, a subdirectory and a checkout with no remote.
 * Absence and failure are different answers: a candidate that does not
 * exist (`ENOENT`, or a path component that is a file, `ENOTDIR`) is absent
 * and the walk continues; any other error (a permission the wrapper lacks,
 * a symlink loop, an I/O fault) is a lookup failure, reported as such and
 * never read as "no configuration", since the policy may well be written
 * in the file that could not be examined.
 * @param {string} startDir
 * @returns {{configFile: (string|null), error: (string|null)}} `configFile` is the file found, null
 *   when none exists above `startDir` or on failure; `error` names the failure (path and code), else null.
 */
function locateProjectConfig(startDir) {
  let dir = path.resolve(startDir || process.cwd());
  try {
    if (!fs.statSync(dir).isDirectory()) return { configFile: null, error: `${dir}: not a directory` };
  } catch (err) {
    // A start directory that cannot be examined is a failure too: the walk
    // has nowhere trustworthy to begin.
    return { configFile: null, error: `${dir}: ${err && err.code ? err.code : String(err)}` };
  }
  for (;;) {
    const candidate = path.join(dir, PROJECT_CONFIG_RELATIVE);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) return { configFile: candidate, error: null };
      return { configFile: null, error: `${candidate}: not a regular file` };
    } catch (err) {
      const code = err && err.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { configFile: null, error: `${candidate}: ${code || String(err)}` };
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { configFile: null, error: null };
    dir = parent;
  }
}

/**
 * The nearest `.tangleclaw/project.json` at or above `startDir`, or null
 * when there is none (#4404): {@link locateProjectConfig} without the
 * failure channel, for callers that only need the path. A lookup failure
 * answers null here too, so a policy decision must use
 * {@link locateProjectConfig} and read `error`.
 * @param {string} startDir
 * @returns {string|null}
 */
function findProjectConfigFile(startDir) {
  return locateProjectConfig(startDir).configFile;
}

/**
 * The `origin` remote URL of the checkout `cwd` stands in, or null when
 * there is none or `git` cannot say (#4404). A local read only.
 * @param {string} cwd
 * @returns {string|null}
 */
function _readOriginUrl(cwd) {
  try {
    return execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() || null;
  } catch {
    // prawduct:allow prawduct/broad-except -- no checkout, no remote or no
    // git here all mean the same thing to the policy: this checkout names
    // no repository, so unless the command names one the actual target
    // cannot be determined and resolveMergePolicy answers undeterminable.
    return null;
  }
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
 * Whether `repo` (`owner/name`) is one of {@link TRUE_MERGE_ONLY_REPOS}.
 * @param {string|null|undefined} repo
 * @returns {boolean}
 */
function isTrueMergeOnlyRepo(repo) {
  return typeof repo === 'string' && TRUE_MERGE_ONLY_REPOS.some((r) => r.toLowerCase() === repo.toLowerCase());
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
 *   matching {@link TRUE_MERGE_ONLY_LANE_RE}; and the TangleClaw repository
 *   floor, when the target is one of {@link TRUE_MERGE_ONLY_REPOS} (§3).
 *   `methods` may be empty when the restrictions exclude one another.
 * - `undeterminable`: an applicable restriction cannot be read, so nothing
 *   merges until it can (§2): the project file is unreadable or its
 *   `mergeMethods` invalid, or the command names a repository other than
 *   this checkout's `origin` (`--repo other/repo`, a REST path), whose own
 *   restrictions this checkout cannot see. The checkout's list is never
 *   borrowed for another repository. The one exception is a named target
 *   that is itself a true-merge-only repository: its floor is known here.
 *
 * The target is the repository the command names, else the checkout's
 * `origin`, else null (a checkout with no remote, which `gh` itself cannot
 * merge from).
 * @param {{cwd?: string, commandText: string, lane?: (string|null), originUrl?: (string|null)}} input -
 *   `originUrl` overrides the `git remote get-url origin` read, for tests.
 * @returns {{kind: 'unrestricted'|'restricted'|'undeterminable', methods: (string[]|null), target: (string|null),
 *   configFile: (string|null), source: (string|null), basis: string, reason: string}} `source` names the restrictions
 *   that bound `methods` (`project-config`, `tangleclaw-fleet`, `tangleclaw-repository`, joined by `+`). `basis` says
 *   which kind of rule produced the answer, so a reader of the blocked-attempt log can tell them apart:
 *   `unrestricted-managed` (an ordinary managed repository with no list, or `mergeMethods: null`: the repository decides),
 *   `standalone-restricted` (the repository's OWN `mergeMethods` list, its separately authorized convention),
 *   `tangleclaw-floor` (TangleClaw's fleet or repository true-merge floor), the two joined by `+` when both apply, or
 *   `undeterminable`.
 */
function resolveMergePolicy(input) {
  const cwd = input && typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const commandText = input && typeof input.commandText === 'string' ? input.commandText : '';
  const lane = input && typeof input.lane === 'string' && input.lane ? input.lane : null;
  const named = parseRepoFromCommand(commandText);
  const originUrl = input && input.originUrl !== undefined ? input.originUrl : _readOriginUrl(cwd);
  const origin = repoFromOriginUrl(originUrl);
  const target = named || origin || null;
  const located = locateProjectConfig(cwd);
  const configFile = located.configFile;
  const restrictions = [];
  if (lane && TRUE_MERGE_ONLY_LANE_RE.test(lane)) {
    restrictions.push({ source: 'tangleclaw-fleet', methods: [ALLOWED_MERGE_METHOD], detail: `lane ${lane} merges only via a true merge commit under Rule #282` });
  }
  if (isTrueMergeOnlyRepo(target)) {
    restrictions.push({ source: 'tangleclaw-repository', methods: [ALLOWED_MERGE_METHOD], detail: `repository ${target} merges only via a true merge commit under Rule #282` });
  }
  const undeterminable = (reason) => ({ kind: 'undeterminable', methods: null, target, configFile, source: null, basis: 'undeterminable', reason });
  if (target === null) {
    // The command names no repository and the checkout has no readable
    // origin: there is no actual target to resolve a policy for, and a
    // policy resolved for nothing in particular is not a policy.
    return undeterminable(`the command names no repository and this checkout has no readable origin remote, so the actual target of the merge cannot be determined`);
  }
  const namesAnotherRepository = named !== null && (!origin || origin.toLowerCase() !== named.toLowerCase());
  if (namesAnotherRepository) {
    // Another repository's restrictions cannot be read from this checkout, and
    // this checkout's list is never borrowed for it. A target whose floor is
    // known (the TangleClaw repository) is no exception: a floor bounds the
    // method, it does not say the target has no FURTHER restriction, so the
    // policy stays undeterminable and nothing merges from here.
    return undeterminable(`the command names repository ${named}, ${origin ? `not this checkout's origin (${origin})` : 'and this checkout has no readable origin to match it against'}; that repository's restrictions cannot be read from here, and this checkout's are not borrowed for it`);
  }
  if (located.error) {
    // Absent and unexamined are different answers: the file that could
    // not be examined may hold the restriction, so nothing is assumed.
    return undeterminable(`the project file lookup failed at ${located.error}; an unexamined ${PROJECT_CONFIG_RELATIVE} is not an absent one`);
  }
  if (configFile) {
    const read = readProjectMergeMethods(configFile);
    if (read.kind === 'invalid') return undeterminable(read.reason);
    if (read.kind === 'list') restrictions.push({ source: 'project-config', methods: read.methods, detail: read.reason });
  }
  if (restrictions.length === 0) {
    return {
      kind: 'unrestricted', methods: null, target, configFile, source: null, basis: 'unrestricted-managed',
      reason: configFile ? `${configFile} configures no mergeMethods (null)` : `no ${PROJECT_CONFIG_RELATIVE} at or above the working directory`
    };
  }
  let methods = [...MERGE_METHODS];
  for (const r of restrictions) methods = methods.filter((m) => r.methods.includes(m));
  const sources = restrictions.map((r) => r.source);
  const basis = [sources.includes('project-config') ? 'standalone-restricted' : null,
    sources.some((x) => x !== 'project-config') ? 'tangleclaw-floor' : null].filter(Boolean).join('+');
  return {
    kind: 'restricted', methods, target, configFile,
    source: sources.join('+'),
    basis,
    reason: restrictions.map((r) => r.detail).join('; ')
  };
}

/**
 * Evaluate whether a candidate command's PR-merge attempt (if it is one)
 * may proceed, for a given caller identity (#2601). A command that is not a
 * merge invocation at all always proceeds -- this guard has nothing to say
 * about any other command. Role is checked before merge method: a forbidden
 * caller using `--squash` gets `MERGE_ROLE_FORBIDDEN`, the more fundamental
 * violation, not `MERGE_METHOD_FORBIDDEN`.
 * @param {object} input
 * @param {string} input.commandText - The candidate shell command
 * @param {string} [input.role] - One of {@link ROLE_CATEGORIES}
 * @param {string} [input.lane] - A lane id (`TC-Lane-A`..`TC-Lane-D`, `TC-Lane-INT`,
 *   `TC-Lane-PRR-A`/`-B`, `TC-Lane-Arc`, `TC-Lane-PM`, a multi-fleet Integrator
 *   such as `TV-INT`, or a standalone repo granted its own merge authority --
 *   `TiLT-v2`, `Monad-1`), used only when `role` is absent
 * @param {boolean} [input.isOperator] - An explicit operator context; overrides role/lane
 * @param {string[]} [input.allowedMergeMethods] - Merge methods this specific
 *   caller may use beyond the Rule #282 default of `--merge` alone (#3110)
 *   -- an explicit per-call override, for a standalone repo whose own merge
 *   convention this module has no standing rule naming yet. Consulted only
 *   when no `mergePolicy` is given (the standalone path); a lane of
 *   TangleClaw's own fleet ({@link TRUE_MERGE_ONLY_LANE_RE}) is never
 *   widened by it (#4404).
 * @param {{kind: string, methods?: (string[]|null), target?: (string|null), source?: (string|null), reason?: string}} [input.mergePolicy] -
 *   The policy {@link resolveMergePolicy} answered for this command's actual
 *   target (#4404, A-691-4404-1): the generated wrappers always pass one.
 *   `unrestricted` lets the repository decide the method; `restricted`
 *   bounds it to `methods` and refuses a request that names none;
 *   `undeterminable` refuses every method. Whatever the kind, a lane of
 *   TangleClaw's own fleet or a target in {@link TRUE_MERGE_ONLY_REPOS} is
 *   bounded to a true merge here as well, so a mis-resolved policy cannot
 *   widen either. Without it, the standalone Rule #282 path applies.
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
  const policy = input.mergePolicy;
  if (policy !== undefined && (!policy || typeof policy !== 'object' || !MERGE_POLICY_KINDS.includes(policy.kind))) {
    return _refuse('MERGE_ROLE_GUARD_INVALID', `input.mergePolicy.kind must be one of ${MERGE_POLICY_KINDS.join(', ')} when present.`);
  }

  const detected = detectMergeInvocation(input.commandText);
  if (!detected.isMergeInvocation) {
    return { ok: true, result: { allowed: true, reason: 'not a PR-merge invocation' } };
  }

  const category = _resolveRoleCategory(input);
  if (category !== 'operator' && category !== 'integrator') {
    return _refuse('MERGE_ROLE_FORBIDDEN',
      'Only the Integrator or an explicit operator may merge a PR (Rule #282); '
      + `this caller's role/lane (${input.role || input.lane || 'unrecognized'}) is not authorized.`);
  }
  const fleetTrueMergeOnly = typeof input.lane === 'string' && TRUE_MERGE_ONLY_LANE_RE.test(input.lane);
  const who = category === 'operator' ? 'explicit operator context' : 'authorized Integrator';
  if (policy !== undefined) {
    // #4404 (A-691-4404-1): a resolved policy for the command's actual
    // target. A method decision grants no authority: the role check above
    // already passed, and the repository service still decides what it
    // supports; a refusal there is its own, never switched or retried here.
    if (policy.kind === 'undeterminable') {
      return _refuse('MERGE_POLICY_UNDETERMINED',
        `the merge-method policy for this target cannot be determined (${policy.reason || 'no reason given'}); nothing merges until it can be read.`);
    }
    const repoTrueMergeOnly = isTrueMergeOnlyRepo(policy.target);
    let bound = policy.kind === 'restricted'
      ? (Array.isArray(policy.methods) ? policy.methods.filter((m) => MERGE_METHODS.includes(m)) : [])
      : null;
    if (fleetTrueMergeOnly || repoTrueMergeOnly) {
      // The TangleClaw floor holds here too, whatever the resolver said.
      bound = (bound || [...MERGE_METHODS]).filter((m) => m === ALLOWED_MERGE_METHOD);
    }
    if (bound === null) {
      return { ok: true, result: { allowed: true, reason: `${who}; no merge-method restriction applies, the repository decides` } };
    }
    const floorText = fleetTrueMergeOnly
      ? `TangleClaw's own fleet (${input.lane}) merges only via a true merge commit (--merge) under Rule #282, whatever a checkout configures`
      : (repoTrueMergeOnly ? `the TangleClaw repository (${policy.target}) merges only via a true merge commit (--merge) under Rule #282, whatever a checkout configures` : null);
    const boundText = bound.length > 0 ? bound.map((m) => `--${m}`).join(', ') : 'no method at all';
    const because = floorText ? ` (${floorText})` : (policy.reason ? ` (${policy.reason})` : '');
    if (!detected.mergeMethod) {
      return _refuse('MERGE_METHOD_AMBIGUOUS',
        `no merge method is named and this target is restricted to ${boundText}${because}; name the method explicitly.`);
    }
    if (!bound.includes(detected.mergeMethod)) {
      const why = floorText || (bound.length > 0
        ? `this target's policy allows ${boundText}${policy.reason ? ` (${policy.reason})` : ''}`
        : `no method satisfies every applicable restriction${policy.reason ? ` (${policy.reason})` : ''}`);
      return _refuse('MERGE_METHOD_FORBIDDEN', `--${detected.mergeMethod} is forbidden; ${why}.`);
    }
    return { ok: true, result: { allowed: true, reason: `${who}; --${detected.mergeMethod} is within this target's policy (${policy.source || 'restricted'})` } };
  }
  if (detected.mergeMethod && detected.mergeMethod !== ALLOWED_MERGE_METHOD) {
    // The standalone path, with no resolved policy: Rule #282's --merge-only
    // default. Monad-1's own standalone-repo merge convention is --squash
    // (#3110, Rule #401) -- an explicit, named exception, not a general
    // relaxation; `allowedMergeMethods` is the same escape hatch generalized
    // for any OTHER standalone repo's own convention, named explicitly per
    // call rather than hardcoded here. Neither widens TangleClaw's own fleet
    // (#4404).
    const monad1SquashAllowed = detected.mergeMethod === 'squash' && typeof input.lane === 'string' && /^Monad-1$/i.test(input.lane);
    const offered = Array.isArray(input.allowedMergeMethods) ? input.allowedMergeMethods : null;
    const explicitlyAllowed = !fleetTrueMergeOnly && offered !== null && offered.includes(detected.mergeMethod);
    if (!monad1SquashAllowed && !explicitlyAllowed) {
      if (fleetTrueMergeOnly && offered !== null && offered.includes(detected.mergeMethod)) {
        return _refuse('MERGE_METHOD_FORBIDDEN',
          `--${detected.mergeMethod} is forbidden; TangleClaw's own fleet (${input.lane}) merges only via a true merge commit (--merge) under Rule #282, whatever a checkout configures.`);
      }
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
const commandText = \`gh \${args.join(' ')}\`;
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
// #4404 (A-691-4404-1): the merge-method policy for the command's ACTUAL
// target (the repository it names, else this checkout's origin), resolved
// per invocation because this wrapper is shared by every pane on the host.
// Unrestricted: the repository decides the method. Restricted: the method
// must be named and within the bound. Undeterminable: nothing merges. A
// refusal the repository itself answers below is passed through as the
// real command's exit status, never switched to another method or retried.
const policy = guard.resolveMergePolicy({ cwd: process.cwd(), commandText, lane });
const verdict = guard.evaluateMergeRoleGuard({ commandText, lane, mergePolicy: policy });
if (verdict.ok === false) {
  guard.recordBlockedAttempt(${JSON.stringify('${BLOCKED_LOG}')}, { commandText, lane, code: verdict.code, message: verdict.message,
    mergePolicy: policy.kind, mergePolicyBasis: policy.basis, mergePolicySource: policy.source, mergePolicyReason: policy.reason, mergeTarget: policy.target });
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
const commandText = \`curl \${args.join(' ')}\`;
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
// #4404 (A-691-4404-1): the merge-method policy for the command's ACTUAL
// target (the repository it names, else this checkout's origin), resolved
// per invocation because this wrapper is shared by every pane on the host.
// Unrestricted: the repository decides the method. Restricted: the method
// must be named and within the bound. Undeterminable: nothing merges. A
// refusal the repository itself answers below is passed through as the
// real command's exit status, never switched to another method or retried.
const policy = guard.resolveMergePolicy({ cwd: process.cwd(), commandText, lane });
const verdict = guard.evaluateMergeRoleGuard({ commandText, lane, mergePolicy: policy });
if (verdict.ok === false) {
  guard.recordBlockedAttempt(${JSON.stringify('${BLOCKED_LOG}')}, { commandText, lane, code: verdict.code, message: verdict.message,
    mergePolicy: policy.kind, mergePolicyBasis: policy.basis, mergePolicySource: policy.source, mergePolicyReason: policy.reason, mergeTarget: policy.target });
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
 * @param {{commandText: string, lane: (string|null), role: (string|null), code: string, message: string, at?: string,
 *   mergePolicy?: string, mergePolicyBasis?: (string|null), mergePolicySource?: (string|null), mergePolicyReason?: (string|null), mergeTarget?: (string|null)}} record -
 *   `mergePolicy` (the kind), `mergePolicyBasis` (unrestricted-managed, standalone-restricted, tangleclaw-floor or undeterminable), `mergePolicySource`, `mergePolicyReason` and `mergeTarget` (#4404) say which
 *   merge-method policy the wrapper resolved, for which target and why, when the wrapper knows.
 * @returns {boolean} Whether the write succeeded.
 */
function recordBlockedAttempt(file, record) {
  const r = record || {};
  const line = JSON.stringify({
    at: r.at || new Date().toISOString(),
    commandText: r.commandText || null,
    lane: r.lane || null,
    role: r.role || null,
    code: r.code || null,
    message: r.message || null,
    ...(r.mergePolicy ? { mergePolicy: r.mergePolicy, mergePolicyBasis: r.mergePolicyBasis || null, mergePolicySource: r.mergePolicySource || null, mergePolicyReason: r.mergePolicyReason || null, mergeTarget: r.mergeTarget || null } : {})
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
  detectMergeInvocation,
  parseRepoFromCommand,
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
