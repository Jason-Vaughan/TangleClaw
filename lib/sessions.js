'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const tccFolders = require('./tcc-folders');
const tcProjectFiles = require('./tangleclaw-project-files');
const provenance = require('./provenance');
const primeHookOutput = require('./prime-hook-output');
const { renderReentryPreamble } = require('./session-reentry');
const store = require('./store');
// Direct require, not the facade (#1597): the pointer-paste outcome record
// lives here rather than as a `store.*` facade property so this car's file
// scope stays to lib/store/session-rules.js, not lib/store.js too — the same
// module instance either way, since `_bind` already ran through the facade.
const sessionRulesStore = require('./store/session-rules');
const tmux = require('./tmux');
const tunnel = require('./tunnel');
const openclawRemote = require('./openclaw-remote');
const engines = require('./engines');
const codexPreflight = require('./engines/codex-preflight');
const legacyClaudeMd = require('./legacy-claude-md');
const startupControl = require('./startup-control');
const launchDialogGuard = require('./launch-dialog-guard');
const governance = require('./governance-state');
const draftStore = require('./draft-store');
const gitHooks = require('./git-hooks');
const clawbridge = require('./clawbridge');
const { expandHomePath } = require('./project-paths');
const wrapPipeline = require('./wrap-pipeline');
const wrapDefaultPipeline = require('./wrap-default-pipeline');
const wrapRunRegistry = require('./wrap-run-registry');
const controlGate = require('./control-gate');
const controlState = require('./control-state');
const controlHooks = require('./control-hooks');
const mergeRoleGuard = require('./merge-role-guard');
const tangleclawHome = require('./tangleclaw-home');
const handoffPublish = require('./handoff-publish');
const wrapPrStatus = require('./wrap-pr-status');
const projectVersion = require('./project-version');
const launchBaseline = require('./launch-baseline');
const projectHeal = require('./project-heal');
const continuity = require('./continuity');
const orchestration = require('./orchestration');
const medusa = require('./medusa');
const sessionOwnership = require('./session-ownership');
const ecosystemPrimer = require('./ecosystem-primer');
const shortForms = require('./prime-short-forms');
const sessionHierarchy = require('./session-hierarchy');
const { _withoutPathFloor } = require('./recorded-launch-command');
const { displayRuleText } = require('./rule-label');
const { unsafeReason } = require('./ssh-target-safety');
const { censusFeatureIndex, formatStubClock } = require('./feature-index-prime');
const rulesChannel = require('./session-rules-channel');
const serverPauses = require('./server-pauses');
const { runBlocking, runAwaiting } = require('./launch-waits');
const medusaWake = require('./medusa-wake');
const { createPaneReadQueue } = require('./pane-read-queue');
const launchKickoff = require('./launch-kickoff');
const launchBootstrap = require('./launch-bootstrap');
const startupDialog = require('./startup-dialog');
const engineErrors = require('./engine-errors');
const engineModels = require('./engine-models');
const profileReconciler = require('./profile-reconciler');
const folderTrust = require('./folder-trust');
const { createLogger } = require('./logger');
const ciStatus = require('./ci-status');
const checkoutFreshness = require('./checkout-freshness');
const projectConfig = require('./project-config');
const projectAuthoritySettings = require('./project-authority-settings');
const recoveryDefault = require('./recovery-default');
const strandedWraps = require('./stranded-wraps');
const strandedCheck = require('./stranded-check');
const chunkBoundary = require('./chunk-boundary');
const primerLaunchWiring = require('./primer-launch-wiring');
const { METHODOLOGY_OWNED_TOPICS } = require('./methodology-topics');
const { createConditionLog } = require('./condition-log');
const planDocs = require('./plan-docs');
const launchSequence = require('./launch-sequence');
const launchRecoveryClear = require('./launch-recovery-clear');
const coordinatorRotation = require('./coordinator-rotation');
const launchPreflight = require('./launch-preflight-context');
const launchPreflightDecision = require('./launch-preflight');
const engineTempRoot = require('./engine-temp-root');
const updateGate = require('./update-gate');
// The enum itself, not the context facade, which does not re-export it.
// `NOT_EVALUATED` is gate-bearing since it joined RECOVERY_VERDICTS, so it is
// imported rather than spelled.
const PREFLIGHT_MODULE = require('./launch-preflight');
const { VERDICTS: PREFLIGHT_VERDICTS } = PREFLIGHT_MODULE;
const ruleDriftOf = require('./launch-rule-drift');

const log = createLogger('sessions');

// The session page polls `getSessionStatus` continuously, so a pane nobody can
// reach produces its "could not establish" line at the poll's cadence rather
// than the condition's. Keyed PER SESSION, not globally: one unreachable pane
// must not silence the first report about a different one.
const conditionLog = createConditionLog(log);

/**
 * FALLBACK size ceiling for a generated prime prompt, in tokens (converted to a
 * rough character budget at use). Used only when the channel carrying the prime
 * declares no limit of its own.
 *
 * The runtime fallback now lives in `session-rules-channel.js` as
 * `FALLBACK_CHANNEL_CHARS`, because both the prime and the rules channel resolve
 * budgets through one implementation. This constant is the same number in token
 * form, kept because it is the historical unit and callers still reason in it —
 * two copies of one value, so a test pins their agreement rather than trusting
 * that nobody edits one alone.
 *
 * This was per-workflow config (2000 or 4000 depending on the project's
 * template); code-owning it takes the LARGER of the two deliberately, because
 * an under-sized budget costs a safety directive while an over-sized one costs
 * only some hidden context. Overflow no longer truncates — bulk sections yield
 * and anything still over is announced in the prime — so this number now bounds
 * how much context is carried, not what survives.
 */
const PRIME_MAX_TOKENS = 4000;

/**
 * Fraction of the channel budget the non-yielding sections may occupy before
 * TangleClaw warns. Set below 1 deliberately: a warning that fires only once
 * content is already being dropped arrives too late to act on. At this ratio
 * there is still room to absorb an added rule, and the operator learns that
 * their next edit is spending headroom rather than gaining it.
 */
const PRIME_CORE_ADVISORY_RATIO = 0.8;

/**
 * How many plan files the task step names before pointing at the plans route
 * for the rest. The route lists them all; the step only has to show where they are.
 * @type {number}
 */
const PLAN_POINTER_LIMIT = 10;

/**
 * Parse a SQLite `datetime('now')` string as UTC. SQLite emits the format
 * `'YYYY-MM-DD HH:MM:SS'` without a timezone suffix; `new Date(...)` would
 * parse that as the runtime's local time, producing a TZ-offset error on any
 * non-UTC machine. Explicit ISO-8601 + `Z` keeps the comparison correct.
 * @param {string|null|undefined} s
 * @returns {number} - Epoch ms (NaN if input is empty/invalid)
 */
function _parseSqliteUtcMs(s) {
  if (!s) return NaN;
  if (s.includes('Z') || /[+-]\d{2}:?\d{2}$/.test(s)) {
    return Date.parse(s);
  }
  return Date.parse(s.replace(' ', 'T') + 'Z');
}

/**
 * Identity a live TCC-backed pane must carry before it may stand in for this
 * stored session. A missing launch sequence is not an invitation to adopt a
 * same-named pane: it makes recovery unavailable until identity is known.
 * @param {object} project
 * @param {object} session
 * @returns {{launchId:string, projectId:string, workspaceId:string}|null}
 */
function _expectedTccRecoveryIdentity(project, session) {
  if (!project || !session || session.id == null) return null;
  try {
    const sequence = store.launchSequences.getBySession(session.id);
    if (!sequence || typeof sequence.launchId !== 'string' || !sequence.launchId) return null;
    const workspaceId = require('./medusa-registry').getWorkspaceId(project.path, session.id);
    return {
      launchId: sequence.launchId,
      projectId: String(project.id),
      workspaceId: typeof workspaceId === 'string' ? workspaceId : ''
    };
  } catch {
    return null;
  }
}

/** Probe one stored session, permitting TCC recovery only for its exact identity. */
function _probeStoredTmuxSession(project, session, options = {}) {
  return tmux.probeSession(session.tmuxSession, {
    ...options,
    recoverTcc: true,
    expectedIdentity: _expectedTccRecoveryIdentity(project, session)
  });
}

/**
 * {@link _probeStoredTmuxSession} without holding the thread. Only the repair is
 * left to the blocking form: the engine's session is there and the one that
 * shows it is gone. That reads who it belongs to and puts the other one back,
 * and nothing may come in between.
 * @param {object} project
 * @param {object} session
 * @returns {Promise<{live: boolean, answered: boolean, cause: (string|null)}>}
 */
async function _probeStoredTmuxSessionAsync(project, session) {
  const shown = await tmux.probeSessionAsync(session.tmuxSession);
  if (shown.live || shown.cause === 'read-timed-out') return shown;
  const hosted = await tmux.probeTccSessionAsync(session.tmuxSession);
  return hosted.live ? _probeStoredTmuxSession(project, session) : hosted;
}

// ── Session Launch ──

/**
 * The launch refusal for a project whose assignment is STOPPED (#1861), or
 * null. An unreadable control store refuses a project the gate knows is
 * governed, the same way every other governed action fails closed.
 * @param {object} project - Project record
 * @returns {object|null} A `launchSession` failure result
 */
function _stoppedLaunchRefusal(project) {
  let refusal = null;
  try {
    const row = store.control.getOpenForProject(project.id);
    if (row && row.state === controlState.STATES.STOPPED) {
      refusal = controlGate.checkMutation({ surface: 'launch', subject: { kind: 'target', projectId: project.id } });
    }
  } catch (err) { // prawduct:allow prawduct/broad-except -- the gate decides what an unreadable control store means for this project; the launch must not crash on it
    refusal = controlGate.checkMutation({ surface: 'launch', subject: { kind: 'target', projectId: project.id } });
  }
  return refusal ? _controlRefused(refusal) : null;
}

/**
 * The launch result of a refusal by the control gate.
 * @param {object} refusal - From `controlGate.checkMutation`.
 * @returns {object}
 */
function _controlRefused(refusal) {
  return {
    session: null, primePrompt: null, ttydUrl: null,
    code: refusal.code, controlRefusal: refusal,
    error: `${refusal.code}: ${refusal.message}`,
    diagnostic: _preflightDiagnostic('launch_blocked_or_timeout', 'LAUNCH_BLOCKED', {
      title: refusal.code === 'CONTROL_HELD' ? 'Lane is on hold' : 'Lane is stopped',
      message: refusal.message,
      remediation: refusal.code === 'CONTROL_HELD'
        ? 'Run `tc control status`, then acknowledge the hold before launching.'
        : 'A new operator assignment is required before this project can launch again.'
    })
  };
}

/**
 * Move the project's open assignment to this launch (#1861), so the new
 * session is the one that may acknowledge it and the previous launch no
 * longer authorizes anything. A failure is logged, never fatal: the launch has
 * happened, and every gate still reads the assignment by project.
 * @param {object} project - Project record
 * @param {object} session - The new session row
 * @param {string} launchId - This launch's id
 * @returns {void}
 */
function _rebindControl(project, session, launchId) {
  try {
    controlState.rebind({ projectId: project.id, sessionId: session.id, launchId });
    // Keep the gate's governance memory in step with the rebind, synchronously.
    controlGate.remember(project.id, store.control.getOpenForProject(project.id));
  } catch (err) {
    log.warn('Could not rebind the control assignment to the new launch', { project: project.name, session: session.id, error: err.message });
  }
}

/**
 * Missed trust-anchor searches already warned about in this server process,
 * keyed on the served certificate and what was wrong with each directory
 * (#2142). A supported install with a public or custom certificate misses on
 * every hook sync, so the same miss is logged at `warn` once and at `debug`
 * after; a different certificate or a changed reason warns again.
 * @type {Set<string>}
 */
const _trustAnchorWarned = new Set();

/**
 * Forget which trust-anchor misses were warned about. Test-only.
 * @returns {void}
 */
function _resetTrustAnchorWarnings() {
  _trustAnchorWarned.clear();
}

/**
 * Bring a project's managed control hooks in line with its governance (#1861):
 * a governed project's checkout is marked and its hooks installed; an
 * ungoverned one is unmarked (its hooks, if any, become a pass-through).
 * Best-effort and logged: the hooks are defense in depth, never the gate.
 * @param {object} project - Project record
 * @returns {object|null} The install result, or null when unmarked or failed
 */
function syncControlHooks(project) {
  try {
    const row = store.control.getOpenForProject(project.id);
    const api = _apiOrigin();
    if (row && api) {
      // An https origin is this server's own certificate, which Node does not
      // trust by default when mkcert issued it (#1947); the hook trusts that
      // root for loopback only. Null leaves the hook on default verification.
      let caFile = null;
      if (api.startsWith('https:')) {
        const config = store.config.load();
        const search = require('./https-setup').localTrustAnchorSearch(config);
        caFile = search.caFile;
        if (!caFile) {
          // The hook will refuse on an untrusted certificate and send the
          // operator here, so say what was wrong with each directory tried.
          // Only the log level depends on whether this miss was seen before:
          // the search, the marker and the trust decision run fresh each time.
          const tried = search.tried.map((t) => `${t.source}${t.dir ? ` ${t.dir}` : ''}: ${t.reason}`);
          const key = JSON.stringify([search.fingerprint, search.certError, tried]);
          const level = _trustAnchorWarned.has(key) ? 'debug' : 'warn';
          _trustAnchorWarned.add(key);
          log[level]('Control hooks: no local root CA issued the served certificate, so the hook will use default TLS verification and refuse if the certificate is not publicly trusted', {
            project: project.name,
            certPath: config.httpsCertPath || null,
            certError: search.certError,
            tried,
            logged: 'at warn once per certificate and reasons for this server process; later launches repeat it at debug'
          });
        }
      }
      const result = controlHooks.install(project.path, { assignmentId: row.assignment_id, api, caFile });
      _isolateSiblingWorktreeProjects(project);
      return result;
    }
    if (row) log.warn('Control hooks not installed: no API origin to write into the marker', { project: project.name });
    else controlHooks.unmark(project.path);
  } catch (err) {
    log.warn('Could not sync managed control hooks', { project: project.name, code: err.code || null, error: err.message });
  }
  return null;
}

/**
 * Keep other registered projects that are linked worktrees of a governed
 * checkout's clone out of its lane (#1861). The governed main checkout marks
 * its common git dir so worktrees the Builder creates inherit the lane; a
 * registered project that lives in another worktree of that clone is a
 * different lane, and must say so explicitly whichever of the two launched
 * first. Ungoverned ones get an explicit ungoverned marker; governed ones keep
 * their own.
 *
 * This runs on the server's one thread at every launch of a governed project,
 * over every registered project, so git is asked only about the few that their
 * own `.git` files place in this clone (#4145).
 * @param {object} project - The project that was just governed
 * @returns {void}
 */
function _isolateSiblingWorktreeProjects(project) {
  let commonDir;
  try {
    commonDir = controlHooks.locate(project.path).commonDir;
  } catch (err) { // prawduct:allow prawduct/broad-except -- a governed project that is not a readable git checkout has no clone siblings to isolate
    return;
  }
  for (const other of store.projects.list()) {
    if (other.id === project.id || !other.path) continue;
    try {
      if (controlHooks.linkedWorktreeCommonDir(other.path) !== commonDir) continue;
      const where = controlHooks.locate(other.path);
      if (where.commonDir !== commonDir || where.isMainWorktree) continue;
      if (store.control.getOpenForProject(other.id)) continue;
      controlHooks.unmark(other.path);
    } catch (err) { // prawduct:allow prawduct/broad-except -- a registered project that is not a readable git checkout shares no clone and needs no marker
      log.debug('Skipped isolating a project from a governed clone', { project: other.name, error: err.message });
    }
  }
}

/**
 * The launch state-step lines for a governed project (#1861); empty otherwise.
 * @param {object} project - Project record
 * @returns {string[]}
 */
function _controlPrimeLines(project) {
  let row;
  try {
    row = store.control.getOpenForProject(project.id);
  } catch (err) {
    return ['Control state: could not be read. Treat this lane as held and ask the operator before any mutating work.', ''];
  }
  if (!row) return [];
  const holds = store.control.listHolds(row.assignment_id, { activeOnly: true });
  const head = `Control state: assignment ${row.assignment_id}${row.issue_ref ? ` (${row.issue_ref})` : ''} is ${row.state.toUpperCase()} at generation ${row.state_generation}`;
  if (row.state === controlState.STATES.HELD) {
    return [
      `${head}, with ${holds.length} active hold${holds.length === 1 ? '' : 's'} (${holds.map((h) => `${h.hold_id} by ${h.issuer_principal}`).join(', ')}).`,
      'Do no mutating work. TangleClaw refuses governed mutations while held; shell git/gh is not blocked, so honour the hold there too. '
        + `Run \`tc control status\`, then acknowledge with \`tc control ack ${row.state_generation}\`.`,
      ''
    ];
  }
  return [`${head}. \`tc control status\` shows it at any time.`, ''];
}

/**
 * The 5 structured preflight/launch-failure categories (#3202). One shared
 * shape for both {@link preflightSessionLaunch}'s own checks and the
 * `diagnostic` this file's own `launchSession` attaches to a real failure
 * that falls in one of these buckets — so a preflight's diagnosis and an
 * actual launch's diagnosis of the SAME condition never drift apart.
 * @param {string} category - One of the 5 `PREFLIGHT_CATEGORIES` keys below.
 * @param {string} code - The category's own structured code.
 * @param {{title: string, message: string, remediation: string, retryable?: boolean}} detail
 * @returns {{ok: false, code: string, category: string, title: string, message: string,
 *   remediation: string, retryable: boolean, canEditProperties: true}}
 */
function _preflightDiagnostic(category, code, detail) {
  return {
    ok: false,
    code,
    category,
    title: detail.title,
    message: detail.message,
    remediation: detail.remediation,
    retryable: Boolean(detail.retryable),
    // Every one of the 5 categories is something Session Properties can fix
    // (a path, an engine choice, a model, or simply retrying) — never a
    // reason to disable the edit action.
    canEditProperties: true
  };
}

/**
 * Fail-safe engine auth probe (#3202 PRR-A R2 ruling on BLOCKING 2). Only
 * Codex has a known CLI-based auth signal today; every other engine (and
 * any Codex probe that doesn't produce EXPLICIT evidence of being logged
 * out) reads `authenticated: true` — the absent binary, a timeout, and
 * unrecognized output are "unknown", never "unauthenticated". Checks BOTH
 * `stdout` and `stderr`: `codex login status`'s own human-readable verdict
 * ("Logged in using ChatGPT") prints to stderr, which is the specific bug
 * that made `lib/engines/codex-preflight.js#readCodexAuthMode` (stdout
 * only) unusable here without false-flagging every real, logged-in Codex
 * session — confirmed empirically before this was written, and the reason
 * this is its own independent helper rather than a call into that module.
 * @param {object} project - Project row (unused today; kept for parity with the injectable seam's own signature)
 * @param {string} baseEngineId - Resolved engine id (`startupDialog.profileIdOf`'s output)
 * @param {object} [deps] - Test-only seams
 * @param {function} [deps.spawnSyncFn] - Injected `child_process.spawnSync`-shaped runner
 * @returns {{authenticated: boolean, reason?: string}}
 */
function _defaultProbeEngineAuth(project, baseEngineId, deps = {}) {
  if (baseEngineId !== 'codex') return { authenticated: true };
  const spawn = deps.spawnSyncFn || require('node:child_process').spawnSync;
  let result;
  try {
    result = spawn('codex', ['login', 'status'], { timeout: 5000, encoding: 'utf8' });
  } catch {
    result = null;
  }
  return _engineAuthIn(result);
}

/**
 * {@link _defaultProbeEngineAuth} without holding the thread (#4359).
 * @param {object} project - As there
 * @param {string} baseEngineId - As there
 * @returns {Promise<{authenticated: boolean, reason?: string}>|{authenticated: boolean}} The answer itself for an engine
 *   that is not asked.
 */
function _defaultProbeEngineAuthAsync(project, baseEngineId) {
  if (baseEngineId !== 'codex') return { authenticated: true };
  return _runProgram('codex', ['login', 'status'], 5000).then(_engineAuthIn);
}

/**
 * What `codex login status` said.
 * @param {{stdout?: string, stderr?: string}|null} result
 * @returns {{authenticated: boolean, reason?: string}}
 */
function _engineAuthIn(result) {
  const text = `${(result && result.stdout) || ''}\n${(result && result.stderr) || ''}`;
  if (/not logged in|unauthenticated|login required|expired/i.test(text)) {
    return { authenticated: false, reason: text.trim() || 'codex login status reports not logged in' };
  }
  // Absent binary (result.error), a timeout, or output that matches
  // neither a positive nor a negative pattern: unknown, not unauthenticated.
  return { authenticated: true };
}

/**
 * Run a program without holding the thread. It is given up on when its time is
 * over, whether it can be stopped or not: a read that macOS never answers may
 * not even take a kill.
 * @param {string} command
 * @param {string[]} args
 * @param {number} timeout - Milliseconds.
 * @param {{stdout?: 'pipe'|'ignore'}} [options] - `ignore` for a program whose output may be long and says nothing.
 * @returns {Promise<{stdout: string, stderr: string, status: (number|null), signal: (string|null), killed: boolean, code: (string|undefined)}>}
 *   Never rejects. `killed` when its time was over, `code` when it could not be run.
 */
function _runProgram(command, args, timeout, { stdout = 'pipe' } = {}) {
  return new Promise((resolve) => {
    const result = { stdout: '', stderr: '', status: null, signal: null, killed: false, code: undefined };
    let child;
    try {
      child = require('node:child_process').spawn(command, args, { stdio: ['ignore', stdout, 'pipe'] });
    } catch (err) { // prawduct:allow prawduct/broad-except -- a program that cannot be started is an answer here, as one that is not there is
      resolve({ ...result, code: err.code || 'NOT_STARTED' });
      return;
    }
    for (const name of ['stdout', 'stderr']) {
      if (child[name]) child[name].setEncoding('utf8').on('data', (text) => { result[name] += text; });
    }
    const timer = setTimeout(() => {
      child.kill();
      setTimeout(() => child.kill('SIGKILL'), 1000).unref();
      child.unref();
      resolve({ ...result, killed: true });
    }, timeout);
    const settle = (end) => { clearTimeout(timer); resolve({ ...result, ...end }); };
    child.on('error', (err) => settle({ code: err.code }));
    child.on('close', (status, signal) => settle({ status, signal }));
  });
}

/**
 * Whether `dirPath` is readable right now, bounded by a real OS-level
 * timeout enforced from OUTSIDE the check (`execFileSync`'s own `timeout`
 * kills the child) — never a raw in-process `fs.*Sync` call. The failure
 * this guards against (#3198) is a macOS Full Disk Access read that never
 * answers at all, not one that errors quickly; an in-process timer sharing
 * the same event loop as a blocking syscall could never fire either.
 * @param {string} dirPath
 * @returns {{ok: true}|{ok: false, reason: 'missing'|'permission'|'unknown', timedOut: boolean}}
 */
function _probeWorkspaceReadable(dirPath) {
  const { execFileSync } = require('node:child_process');
  try {
    // `-A`, never `-d`: `-d` only stats the entry itself, which needs no
    // read permission on a DIRECTORY's own contents (only on its parent, to
    // resolve the path) — exactly the permission this check exists to
    // prove, so listing contents is the only form that actually exercises
    // it (confirmed empirically: `-dA` reads a chmod-000 directory as fine).
    execFileSync('/bin/ls', ['-A', '--', dirPath], { timeout: 3000, stdio: ['ignore', 'ignore', 'pipe'] });
    return { ok: true };
  } catch (err) {
    return _whyUnreadable(err);
  }
}

/**
 * {@link _probeWorkspaceReadable} without holding the thread (#4359).
 * @param {string} dirPath
 * @returns {Promise<{ok: true}|{ok: false, reason: 'missing'|'permission'|'unknown', timedOut: boolean}>}
 */
async function _probeWorkspaceReadableAsync(dirPath) {
  const result = await _runProgram('/bin/ls', ['-A', '--', dirPath], 3000, { stdout: 'ignore' });
  return result.status === 0 ? { ok: true } : _whyUnreadable(result);
}

/**
 * Why `ls` could not list a folder.
 * @param {{killed?: boolean, signal?: string|null, stderr?: *, code?: string}} err
 * @returns {{ok: false, reason: 'missing'|'permission'|'unknown', timedOut: boolean}}
 */
function _whyUnreadable(err) {
  if (err.killed || err.signal) return { ok: false, reason: 'permission', timedOut: true };
  const stderr = String(err.stderr || '');
  if (/No such file or directory/i.test(stderr) || err.code === 'ENOENT') {
    return { ok: false, reason: 'missing', timedOut: false };
  }
  if (/Permission denied|Operation not permitted/i.test(stderr) || err.code === 'EACCES' || err.code === 'EPERM') {
    return { ok: false, reason: 'permission', timedOut: false };
  }
  return { ok: false, reason: 'unknown', timedOut: false };
}

/**
 * Fast, non-mutating preflight checks for launching `projectName` (#3202),
 * returning a structured, actionable diagnostic when a launch would not
 * succeed right now — read-only: never starts tmux, never writes the
 * engine config, never touches the control/wrap stores.
 *
 * Checked in dependency order (a later check's inputs assume the earlier
 * ones held), not the 5 categories' own listed order: project existence
 * before path checks, path before engine resolution, engine before
 * model/effort (which need the resolved profile), control/wrap state last
 * (it blocks regardless of whether anything else would have succeeded, so
 * checking it first would hide a path/engine problem the operator also
 * needs to see once the hold clears).
 * @param {string} projectName - Project directory name
 * @param {object} [options]
 * @param {string} [options.engineOverride] - Judge preflight against a different engine than
 *   the project's own configured one, mirroring `launchSession`'s own override.
 * @param {(project: object, baseEngineId: string) => {authenticated: boolean, reason?: string}} [options.probeEngineAuth] -
 *   Injectable override for the fail-safe engine-auth probe (default: {@link _defaultProbeEngineAuth}).
 * @param {boolean} [waiting] - Let the server's thread go while a program is asked (#4359). By default the check holds it.
 * @returns {{ok: boolean, project: string, code: string|null, category: string|null,
 *   title: string|null, message: string|null, remediation: string|null, retryable: boolean,
 *   canEditProperties: boolean, checks: Array<{id: string, ok: boolean, code?: string, detail?: string}>}} With `waiting`
 *   a promise of it, once there was something to wait for.
 */
function preflightSessionLaunch(projectName, options = {}, waiting = false) {
  return (waiting ? runAwaiting : runBlocking)(_preflightNamed(projectName, options));
}

/**
 * {@link _preflightInSteps}, named as a step for the pause log. Not `preflight`:
 * the launch that follows has a step of that name.
 * @param {string} projectName
 * @param {object} options
 * @returns {Generator<object, object, *>}
 */
function* _preflightNamed(projectName, options) {
  serverPauses.step('check before the launch');
  try {
    return yield* _preflightInSteps(projectName, options);
  } finally {
    serverPauses.step(null);
  }
}

/**
 * The checks of {@link preflightSessionLaunch}, in their order. Each program
 * they ask is handed out as something to wait for (`launch-waits.js`).
 * @param {string} projectName
 * @param {object} options
 * @returns {Generator<object, object, *>}
 */
function* _preflightInSteps(projectName, options) {
  const checks = [];
  const record = (id, ok, extra) => { checks.push({ id, ok, ...extra }); return ok; };
  const settle = (diagnostic) => ({ ok: false, project: projectName, checks, ...diagnostic });

  const project = store.projects.getByName(projectName);
  if (!record('project_exists', Boolean(project))) {
    return settle(_preflightDiagnostic('workspace_missing', 'WORKSPACE_MISSING', {
      title: 'Project not found',
      message: `Project "${projectName}" is not registered with TangleClaw.`,
      remediation: 'Check the project name, or add it from the Fleet overview.'
    }));
  }

  if (!record('workspace_path_set', Boolean(project.path))) {
    return settle(_preflightDiagnostic('workspace_missing', 'WORKSPACE_MISSING', {
      title: 'No workspace path configured',
      message: `Project "${projectName}" has no workspace path configured.`,
      remediation: 'Set the project directory in Session Properties.'
    }));
  }

  const probe = yield {
    blocking: () => _probeWorkspaceReadable(project.path),
    awaiting: () => _probeWorkspaceReadableAsync(project.path)
  };
  if (!record('workspace_readable', probe.ok, probe.ok ? undefined : { code: probe.reason, detail: probe.timedOut ? 'timed out' : undefined })) {
    if (probe.reason === 'missing') {
      return settle(_preflightDiagnostic('workspace_missing', 'WORKSPACE_MISSING', {
        title: 'Workspace directory missing',
        message: `"${project.path}" does not exist on disk.`,
        remediation: 'Verify the directory path, or update it in Session Properties.'
      }));
    }
    return settle(_preflightDiagnostic('filesystem_permission_denied', 'TCC_PERMISSION_DENIED', {
      title: 'Full Disk Access required',
      message: probe.timedOut
        ? `Reading "${project.path}" never answered — macOS Full Disk Access has likely been lost (e.g. after a Homebrew node upgrade).`
        : `Reading "${project.path}" was refused (macOS Full Disk Access).`,
      remediation: 'Grant Full Disk Access to the managed node binary (`scripts/install-fda-anchor.sh --stage`, then --cutover), or edit the project path in Session Properties.',
      retryable: true
    }));
  }
  // Safe now: the bounded external probe above already proved this path
  // answers without hanging, so an in-process stat on the SAME path cannot
  // hit the hang this function exists to guard against.
  let isDir = false;
  try { isDir = fs.statSync(project.path).isDirectory(); } catch { isDir = false; }
  if (!record('workspace_is_directory', isDir)) {
    return settle(_preflightDiagnostic('workspace_missing', 'WORKSPACE_MISSING', {
      title: 'Workspace path is not a directory',
      message: `"${project.path}" exists but is not a directory.`,
      remediation: 'Point the project at a directory in Session Properties.'
    }));
  }

  // PRR-A R1 BLOCKING 1 (#3202), refined at R3 and again at R4: the check
  // above proves THIS node process can read the path right now — not that
  // the tmux server the real launch would actually use can. Under a
  // TCC-protected root (~/Documents, etc.), `tmux.createSessionWithTccBootstrap`
  // checks the TCC-authorized server first, falling back to the default
  // server, and has a FULL recovery sequence before giving up (#3148,
  // #3130): repair a dead anchor, fall back to the default server, evict a
  // stale TCC-authorized server holding only the anchor, and bootstrap a
  // fresh one via Terminal.app — and that LAST eviction-and-rebootstrap
  // step runs even when the server is already up, anchored, and
  // EXPLICITLY denies the read (`readable === false`), not only the
  // unattempted `null` case. So this function's OWN classification below
  // (readable===false -> TCC_PERMISSION_DENIED, readable===null ->
  // repairable) is correct and kept AS INFORMATION for `GET /preflight` —
  // an operator benefits from knowing before they click launch — but
  // `POST /api/sessions/:project`'s own route gate (lib/routes/sessions.js)
  // does NOT act on either branch of this one check at all (R4): neither
  // reading is proof `launchSession`'s own recovery sequence has already
  // been tried and failed, so neither may preempt it at the route boundary.
  if (tccFolders.projectPathIsProtected(project.path, os.homedir())) {
    const tccHealth = yield {
      blocking: () => tmux.probeTccServerHealth({ cwd: project.path }),
      awaiting: () => tmux.probeTccServerHealthAsync({ cwd: project.path })
    };
    if (tccHealth.readable !== true) {
      const defaultReadable = yield {
        blocking: () => tmux.probeTccReadable(project.path),
        awaiting: () => tmux.probeTccReadableAsync(project.path)
      };
      if (!defaultReadable) {
        if (tccHealth.readable === null) {
          // Absent server or dead anchor: launchSession's own bootstrap
          // path handles this (repair, then Terminal.app if still needed)
          // — recorded as passing, with repair metadata for an
          // informational reader (GET /preflight) rather than a refusal.
          record('workspace_readable_by_tmux_server', true, { repairable: true, bootstrapRequired: true, detail: tccHealth });
        } else if (!record('workspace_readable_by_tmux_server', false, { detail: tccHealth })) {
          return settle(_preflightDiagnostic('filesystem_permission_denied', 'TCC_PERMISSION_DENIED', {
            title: 'Full Disk Access required for the tmux server',
            message: `"${project.path}" is under a protected folder; the TCC-authorized tmux server is up and explicitly cannot read it, and the default server cannot either.`,
            remediation: 'Grant Full Disk Access to the managed node binary (`scripts/install-fda-anchor.sh --stage`, then --cutover), or edit the project path in Session Properties.',
            retryable: true
          }));
        }
      } else {
        record('workspace_readable_by_tmux_server', true, { detail: tccHealth, viaDefaultServer: true });
      }
    } else {
      record('workspace_readable_by_tmux_server', true, { detail: tccHealth });
    }
  }

  const engineId = options.engineOverride || project.engineId;
  const baseEngineId = startupDialog.profileIdOf(engineId);
  const fetchedProfile = engines.resolveProfile(baseEngineId);
  const identity = fetchedProfile ? startupDialog.identify(fetchedProfile, baseEngineId) : { profile: null, detail: 'no profile' };
  if (!record('engine_profile_resolved', Boolean(identity.profile), identity.profile ? undefined : { detail: identity.detail })) {
    return settle(_preflightDiagnostic('engine_binary_missing', 'ENGINE_BINARY_MISSING', {
      title: 'Engine not available',
      message: `Engine "${engineId}" has no usable profile (${identity.detail}).`,
      remediation: 'Install or restore the engine profile, or switch engines in Session Properties.'
    }));
  }
  const engineProfile = identity.profile;

  const det = yield {
    blocking: () => engines.detectEngine(engineProfile, { fresh: true }),
    awaiting: () => engines.detectEngineAsync(engineProfile, { fresh: true })
  };
  if (!record('engine_binary_available', det.available, det.available ? undefined : { detail: 'not on PATH' })) {
    return settle(_preflightDiagnostic('engine_binary_missing', 'ENGINE_BINARY_MISSING', {
      title: 'Engine CLI not installed',
      message: `The CLI for engine "${engineId}" is not installed or not executable on PATH.`,
      remediation: 'Install the CLI, or switch engines in Session Properties.'
    }));
  }

  // PRR-A R2 ruling on BLOCKING 2 (#3202): implemented entirely inside this
  // file (never touching `lib/engines/codex-preflight.js`, which has the
  // stdout/stderr bug this escalation found, or the test outside this
  // car's envelope that bug avoided breaking). Fail-safe by construction:
  // `_defaultProbeEngineAuth` only ever reports `authenticated: false` on
  // EXPLICIT textual evidence of being logged out — the binary missing, a
  // timeout, unrecognized output, or an engine with no known auth probe
  // all read `authenticated: true`. Never flags an unknown/unprobed state,
  // so a CI runner with no real `codex` CLI, or a test that fakes engine
  // *availability* without also faking auth state (same shape as the
  // isolation-override test this escalation named), never false-positives.
  const authResult = (yield options.probeEngineAuth
    ? { blocking: () => options.probeEngineAuth(project, baseEngineId) }
    : {
      blocking: () => _defaultProbeEngineAuth(project, baseEngineId),
      awaiting: () => _defaultProbeEngineAuthAsync(project, baseEngineId)
    }) || {};
  if (!record('engine_authenticated', authResult.authenticated !== false, authResult.authenticated === false ? { detail: authResult.reason } : undefined)) {
    return settle(_preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_AUTH_REQUIRED', {
      title: `${baseEngineId} is not authenticated`,
      message: authResult.reason || `The "${baseEngineId}" CLI reports it is not authenticated.`,
      remediation: 'Run the engine CLI login flow (e.g. `claude login` or `codex login`), or verify API credentials, then retry.',
      retryable: true
    }));
  }

  let configLoadError = null;
  const projConfig = store.projectConfig.load(project.path, { onError: (err) => { configLoadError = err; } });
  if (!record('project_config_readable', !configLoadError, configLoadError ? { detail: configLoadError.message } : undefined)) {
    return settle(_preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_CONFIG_INVALID', {
      title: 'Project configuration invalid',
      message: `".tangleclaw/project.json" could not be read: ${configLoadError.message}`,
      remediation: 'Repair or remove the malformed project.json in Session Properties.'
    }));
  }

  const ownEngine = engineId === project.engineId;
  const candidateModel = Object.prototype.hasOwnProperty.call(options, 'model') ? options.model : projConfig.model;
  let requestedModel = null;
  if (typeof candidateModel === 'string' && candidateModel.trim() && ownEngine) {
    requestedModel = candidateModel;
    // #3440 PRR-A/PRR-B R-Gate BLOCKING 2 (MODEL_RETIRED): checked BEFORE
    // `checkSelection`, which would otherwise just report a retired model
    // as `MODEL_NOT_OFFERED` — true, but not actionable the way a named
    // retirement + suggested replacement is. This preflight is always the
    // interactive, operator-reviewed path (it never launches anything
    // itself), so it never auto-remaps — `resolveModelRetirementForLaunch`'s
    // own doc comment is the full reasoning for defaulting to `'prompt'`.
    const retirement = engineModels.resolveModelRetirementForLaunch(engineProfile, requestedModel);
    if (retirement.retired) {
      record('model_confirmed', false, { code: 'MODEL_RETIRED', detail: `retired${retirement.retiredOn ? ` (${retirement.retiredOn})` : ''}; suggested replacement: "${retirement.replaceWith}"` });
      return settle(_preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_CONFIG_INVALID', {
        title: 'Selected model has been retired',
        message: `Model "${requestedModel}" has been retired${retirement.retiredOn ? ` on ${retirement.retiredOn}` : ''}. Suggested replacement: "${retirement.replaceWith}".`,
        remediation: 'Pick the suggested replacement, or a different model, in Session Properties.'
      }));
    }
    const modelCheck = engineModels.checkSelection(engineProfile, requestedModel, { newChoice: requestedModel !== projConfig.model });
    // #3440 PRR-A/PRR-B R-Gate BLOCKING 1: this SYNCHRONOUS check cannot
    // spawn a subprocess, so an engine whose roster can only be read that way
    // (Antigravity's `agy-models-cli`) is judged by the last list it gave
    // (#4265). While it has given none, the check fails with
    // ROSTER_UNAVAILABLE even for a model the engine genuinely offers. That
    // is not the same claim as "unconfirmable": `needsAsyncConfirmation` is
    // true only then, and for a bundled model, and this defers to the
    // SAME post-launch reconciliation (`_scheduleModelReconciliation`)
    // every other adapter with no synchronous control already relies on,
    // rather than refuse a launch the engine can actually run.
    const modelConfirmedOrDeferred = modelCheck.ok
      || (modelCheck.code === 'ROSTER_UNAVAILABLE' && engineModels.needsAsyncConfirmation(engineProfile, requestedModel));
    if (!record('model_confirmed', modelConfirmedOrDeferred, modelCheck.ok ? undefined : { code: modelCheck.code, detail: modelCheck.reason })) {
      return settle(_preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_CONFIG_INVALID', {
        title: 'Selected model not available',
        message: `Model "${requestedModel}" could not be confirmed for engine "${engineId}": ${modelCheck.reason}`,
        remediation: 'Change the model in Session Properties, or clear it.'
      }));
    }
  }

  const candidateEffort = Object.prototype.hasOwnProperty.call(options, 'effort') ? options.effort : projConfig.effort;
  if (typeof candidateEffort === 'string' && candidateEffort.trim() && ownEngine) {
    const newChoice = (requestedModel !== null && requestedModel !== projConfig.model) || candidateEffort !== projConfig.effort;
    const effortCheck = engineModels.checkEffortSelection(engineProfile, requestedModel, candidateEffort, { newChoice });
    if (!record('effort_confirmed', effortCheck.ok, effortCheck.ok ? undefined : { code: effortCheck.code, detail: effortCheck.reason })) {
      return settle(_preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_CONFIG_INVALID', {
        title: 'Selected effort level not available',
        message: `Effort level "${candidateEffort}" could not be confirmed for engine "${engineId}": ${effortCheck.reason}`,
        remediation: 'Change the effort level in Session Properties, or clear it.'
      }));
    }
  }

  let controlRefusal = null;
  try {
    controlRefusal = controlGate.checkMutation({ surface: 'preflight', subject: { kind: 'target', projectId: project.id } });
  } catch { controlRefusal = null; } // prawduct:allow prawduct/broad-except -- preflight is advisory; an unreadable control store degrades the read, never crashes it
  if (!record('control_not_held_or_stopped', !controlRefusal, controlRefusal ? { code: controlRefusal.code } : undefined)) {
    return settle(_preflightDiagnostic('launch_blocked_or_timeout', 'LAUNCH_BLOCKED', {
      title: controlRefusal.code === 'CONTROL_HELD' ? 'Lane is on hold' : 'Lane is stopped',
      message: controlRefusal.message,
      remediation: controlRefusal.code === 'CONTROL_HELD'
        ? 'Run `tc control status`, then acknowledge the hold before launching.'
        : 'A new operator assignment is required before this project can launch again.'
    }));
  }

  let wrapRunning = false;
  try { wrapRunning = Boolean(wrapRunRegistry.get(projectName).running); } catch { wrapRunning = false; } // prawduct:allow prawduct/broad-except -- preflight is advisory; an unreadable wrap registry degrades the read, never crashes it
  if (!record('no_wrap_running', !wrapRunning)) {
    return settle(_preflightDiagnostic('launch_blocked_or_timeout', 'LAUNCH_BLOCKED', {
      title: 'A governed wrap is running',
      message: `Project "${projectName}" has a wrap currently in progress.`,
      remediation: 'Wait for the wrap to finish, or cancel it, then try again.',
      retryable: true
    }));
  }

  const existing = store.sessions.getActive(project.id);
  if (existing && existing.tmuxSession) {
    const liveness = yield {
      blocking: () => _probeStoredTmuxSession(project, existing),
      awaiting: () => _probeStoredTmuxSessionAsync(project, existing)
    };
    if (!record('existing_session_answers', !liveness || liveness.answered, liveness && !liveness.answered ? { detail: liveness.cause } : undefined)) {
      return settle(_preflightDiagnostic('launch_blocked_or_timeout', 'LAUNCH_TIMEOUT', {
        title: 'tmux did not answer',
        message: `Could not determine whether "${projectName}" already has a session running — tmux did not answer.`,
        remediation: 'Check the tmux server (`tmux ls`) and try again.',
        retryable: true
      }));
    }
  }

  return { ok: true, project: projectName, code: null, category: null, title: null, message: null, remediation: null, retryable: false, canEditProperties: false, checks };
}

/**
 * Launch a new session for a project.
 * Generates prime prompt, starts tmux session, injects prime, records in SQLite.
 * @param {string} projectName - Project directory name
 * @param {object} [options]
 * @param {boolean} [options.primePrompt] - Generate and inject prime prompt (default true)
 * @param {string} [options.engineOverride] - Use different engine for this session only
 * @param {string|null} [options.operatorHost] - Host the operator reached this server on, from
 *   their own launch request (see sessionOwnership.resolveOperatorHost). Omitted on launches with
 *   no request behind them (CLI, scheduler), which fall back to probing this machine.
 * @param {string|null} [options.owner] - Signed-in user launching; also recorded on any
 *   stranded-wrap acknowledgement this launch makes
 * @param {Array<{remote: string|null, branch: string, headSha: string|null}>} [options.acknowledgeStranded] -
 *   Stranded wraps to acknowledge before the gate is checked (#1539)
 * @returns {{ session: object|null, primePrompt: string|null, ttydUrl: string, error: string|null,
 *   code?: string, items?: object[] }} `code: 'STRANDED_WRAPS'` with the blocking `items` when
 *   unacknowledged stranded wraps hold the launch; an acknowledgement failure carries its own code.
 *   `strandedUnchecked` is the reason the stranded-wrap check was skipped (the records could not be
 *   read), or null when it ran. When tmux started but the session row could not be written, `code`
 *   is `LAUNCH_BIND_FAILED` (the pane was stopped) or `ORPHANED_LAUNCH` (it could not be stopped).
 *   A project whose control assignment is STOPPED is refused with `CONTROL_STOPPED` and the
 *   gate's `controlRefusal` (#1861). An engine command that cannot be shown isolated from a
 *   background process the engine shares between sessions is refused before any pane exists, with
 *   `LAUNCH_ISOLATION_UNVERIFIED` and `isolation: {reasonCode, recovery}` (#2233). A launch refused
 *   only for its engine version starts anyway when the operator's launch-isolation override applies,
 *   and its result then carries `isolationOverride: {refusal, versionRead, scope, risk}` (#2229).
 */

/**
 * The engine profile id this launch actually resolves against — an
 * `engineOverride` wins over the project's own stored engine, and
 * `startupDialog.profileIdOf` strips any `openclaw:<connId>` prefix down
 * to the base profile id. Factored out of `launchSession`'s own body
 * (#3216 R4) so `launchSessionAsync` can resolve the SAME value, for the
 * SAME project+options, to pre-compute the model-reconciliation exclude
 * set asynchronously BEFORE calling `launchSession` — one definition,
 * never two that could silently drift apart.
 * @param {object} project - Project record.
 * @param {object} options - The launch's own options (reads `engineOverride` only).
 * @returns {string} The base engine id.
 */
function _resolveBaseEngineId(project, options) {
  const engineId = options.engineOverride || project.engineId;
  return startupDialog.profileIdOf(engineId);
}

/**
 * Compatibility wrapper for Grok's folder-trust writer (#3373/#3702).
 * The writer now lives beside Claude and Codex in `lib/folder-trust.js`, so
 * it gets the same TOML validation, lock ownership, concurrent-change guard,
 * resolved-folder key and test isolation. Kept exported because older tests
 * and callers use the boolean helper directly.
 * @param {string} projectPath
 * @param {object} [deps] - Passed to `folderTrust.ensureGrokFolderTrust`.
 * @returns {boolean} Whether the file was written (`false` if already trusted, or on any failure).
 */
function _ensureGrokFolderTrust(projectPath, deps = {}) {
  try {
    return folderTrust.ensureGrokFolderTrust(projectPath, deps).written;
  } catch (err) {
    log.warn('Could not pre-seed Grok folder trust; the launch will proceed, possibly hitting the interactive trust dialog', { projectPath, error: err.message });
    return false;
  }
}

/**
 * Launch a session, saying which step it is at, so that the log line of a
 * server pause can name it (#4150). Its options and answers are described above.
 *
 * Starting an engine takes time. By default the launch holds the server's
 * thread for it, because its callers need the answer in the same piece of work.
 * A caller that can wait passes `waiting`: the thread is let go meanwhile, and
 * the launch looks again at what it was decided on before it creates a pane.
 * @param {string} projectName
 * @param {object} [options]
 * @param {{recheck?: () => ({code: string, error: string}|null)}|null} [waiting] - `recheck` asks the caller's own
 *   conditions again after the wait; what it answers, when not null, comes back as `recheckRefusal`.
 * @returns {object|Promise<object>} The launch's result, or with `waiting` a promise of it.
 */
function launchSession(projectName, options = {}, waiting = null) {
  return waiting ? _launchAwaiting(projectName, options, waiting) : runBlocking(_launchNamed(projectName, options, null));
}

/**
 * The launches that run without holding the thread, by project id. Asked by a
 * kill, by the shutdown and by a second launch of the same project.
 * @type {Map<number, {recheck: (Function|undefined), stopped: (string|null), before: (object|null), remember: (Function|undefined)}>}
 */
const _waitingLaunches = new Map();

/**
 * {@link launchSession} without holding the thread. The project's launch slot
 * is held for all of it, so no other launch starts it meanwhile.
 * @param {string} projectName
 * @param {object} options
 * @param {{recheck?: Function}} waiting
 * @returns {Promise<object>} The launch's result.
 */
async function _launchAwaiting(projectName, options, waiting) {
  const project = store.projects.getByName(projectName);
  const claimed = !options._claimOwnedByCaller && claimLaunchInFlight(projectName);
  const owned = claimed || options._claimOwnedByCaller === true;
  // The slot goes by name. A project renamed under a waiting launch is still that launch's.
  const listed = Boolean(project && owned && !_waitingLaunches.has(project.id));
  const launch = { recheck: waiting.recheck, stopped: null, before: null };
  if (listed) _waitingLaunches.set(project.id, launch);
  try {
    return await runAwaiting(_launchNamed(projectName, { ...options, _claimOwnedByCaller: owned }, launch), () => {
      if (!launch.before) launch.before = launch.remember();
    });
  } finally {
    if (listed) _waitingLaunches.delete(project.id);
    if (claimed) releaseLaunchInFlight(projectName);
  }
}

/**
 * Whether a launch of this project is waiting for its engine: there is no
 * session yet, and there will be one unless the launch is stopped.
 * @param {number} projectId
 * @returns {boolean}
 */
function isLaunchWaiting(projectId) {
  return _waitingLaunches.has(projectId);
}

/** Why this server starts no more sessions, once it is shutting down. */
const _launchesEnded = { reason: null };

/**
 * Stop every launch that is waiting for its engine, and every one that would
 * begin after this: none of them creates a pane any more. For the shutdown,
 * after which nobody would finish them.
 * @param {string} reason - Why, for the answer.
 * @returns {number} How many were waiting.
 */
function stopWaitingLaunches(reason) {
  _launchesEnded.reason = reason;
  for (const launch of _waitingLaunches.values()) launch.stopped = reason;
  return _waitingLaunches.size;
}

/**
 * {@link _launchInSteps}, with its first and last step named for the pause log,
 * and no engine server left behind when a step throws.
 * @param {string} projectName
 * @param {object} options
 * @param {object|null} launch - As for `_launchInSteps`.
 * @returns {Generator<object, object, *>}
 */
function* _launchNamed(projectName, options, launch) {
  const started = { channel: null };
  serverPauses.step('checks');
  try {
    return yield* _launchInSteps(projectName, options, launch, started);
  } catch (err) {
    _abandonStartupChannel(started.channel, `launch failed: ${err.message}`);
    throw err;
  } finally {
    serverPauses.step(null);
  }
}

/**
 * What a launch read before it waited and uses after it, one entry per source.
 * Compared after the wait: a launch whose basis changed meanwhile would start
 * the old one. Values are compared as digests, since one of them holds a key.
 *
 * Not in it, and why:
 * - the baseline, the healing report, the handoff verdict, stranded wraps and
 *   the fleet and CI facts in the prime: records of the moment they were taken;
 * - the workspace id, launch id and private temp root: made for this launch;
 * - the engine's path: its version was asked of that very file;
 * - the wrapper scripts and PATH: written by this server, the same all its life;
 * - the caller's options: nobody else can change them;
 * - git hook settings and the launch-mode catalogue: used before the wait only;
 * - the isolation override and the control hooks: read after the wait;
 * - an OpenClaw connection: that engine never makes a launch wait.
 * @param {number} projectId
 * @param {{engineId: string, baseEngineId: string, options: object}} launched - What was asked for.
 * @returns {Object<string, string>} By what a person calls the source.
 */
function _launchInputs(projectId, { engineId, baseEngineId, options }) {
  const digest = (read) => {
    let value;
    try {
      value = read();
    } catch (err) { // prawduct:allow prawduct/broad-except -- unreadable before and after is no change; unreadable only after is one
      value = { unreadable: err.message };
    }
    return crypto.createHash('sha256').update(JSON.stringify(value === undefined ? null : value)).digest('hex');
  };
  const project = store.projects.get(projectId);
  let settings = {};
  return {
    'the project': digest(() => [project.id, project.name, project.path, project.engineId, project.archived, project.orchestrationProfile]),
    'the project settings': digest(() => { settings = store.projectConfig.load(project.path); return settings; }),
    'the engine profile': digest(() => engines.resolveProfile(baseEngineId)),
    'the orchestration profile': digest(() => orchestration.resolveLaunchProfile(project, settings, store.orchestrationProfiles.load())),
    'the default model or effort': digest(() => {
      const config = store.config.load();
      const own = engineId === project.engineId ? settings : {};
      const used = (field, fallback) => (Object.prototype.hasOwnProperty.call(options, field) || own[field] ? null : fallback);
      return engineId === config.defaultEngine ? [used('model', config.defaultModel || null), used('effort', config.defaultEffort || null)] : [null, null];
    }),
    'the address or home of TangleClaw': digest(() => [_apiOrigin(), tangleclawHome.paneEnv()]),
    'the rules or shared documents': digest(() => launchSequence.manifestFingerprints(project)),
    'the control assignment': digest(() => _controlFacts(projectId))
  };
}

/**
 * Where a project's control assignment stands.
 * @param {number} projectId
 * @returns {{assignment: string, state: string, generation: number}|{unreadable: string}|null}
 */
function _controlFacts(projectId) {
  let row;
  try {
    row = store.control.getOpenForProject(projectId);
  } catch (err) { // prawduct:allow prawduct/broad-except -- compared with an earlier reading only; the control gate decides what an unreadable store means
    return { unreadable: err.message };
  }
  return row ? { assignment: row.assignment_id, state: row.state, generation: row.state_generation } : null;
}

/**
 * A launch that is not finished, for a reason that passes: something happened
 * while it waited, or the server is shutting down.
 * @param {string} code
 * @param {string} error
 * @param {object} [extra] - Further fields of the answer.
 * @returns {object} A launch result.
 */
function _launchNotFinished(code, error, extra = {}) {
  return {
    session: null, primePrompt: null, ttydUrl: null, code, error,
    diagnostic: _preflightDiagnostic('launch_blocked_or_timeout', 'LAUNCH_BLOCKED', {
      title: 'Launch not finished', message: error, remediation: 'Launch again.', retryable: true
    }),
    ...extra
  };
}

/**
 * The second look of a launch that waited for its engine: is everything it was
 * decided on still so? Asked in one stretch with the creation of the pane.
 * @param {object} project - As the launch read it.
 * @param {{recheck: (Function|undefined), stopped: (string|null), before: {inputs: Object<string, string>, control: (object|null)}}} launch
 * @param {{engineId: string, baseEngineId: string, options: object}} launched - As for `_launchInputs`.
 * @returns {object|null} The refusal, or null to go on.
 */
function _changedWhileWaiting(project, launch, launched) {
  if (launch.stopped) {
    return _launchNotFinished('LAUNCH_STOPPED', `The launch of "${project.name}" was stopped before its session started: ${launch.stopped}.`);
  }
  const now = store.projects.get(project.id);
  if (!now || now.archived) {
    return _launchNotFinished('LAUNCH_INPUTS_CHANGED', `"${project.name}" was ${now ? 'archived' : 'removed'} while it was starting. No session was started.`);
  }
  if (store.sessions.getActive(project.id)) {
    return { session: null, primePrompt: null, ttydUrl: null, error: `Session already active for "${now.name}"` };
  }
  const stopped = _stoppedLaunchRefusal(now);
  if (stopped) return stopped;
  // A lane that was held already may launch, to read and acknowledge the hold. This launch was not told of a new one.
  const control = _controlFacts(project.id);
  if (control && control.state === controlState.STATES.HELD && JSON.stringify(control) !== JSON.stringify(launch.before.control)) {
    const refusal = controlGate.checkMutation({ surface: 'launch', subject: { kind: 'target', projectId: project.id } });
    if (refusal) return _controlRefused(refusal);
  }
  const refused = launch.recheck ? launch.recheck() : null;
  if (refused) return _launchNotFinished(refused.code, refused.error, { recheckRefusal: refused });
  const inputs = _launchInputs(project.id, launched);
  const changed = Object.keys(inputs).filter((name) => inputs[name] !== launch.before.inputs[name]);
  if (changed.length === 0) return null;
  return _launchNotFinished('LAUNCH_INPUTS_CHANGED',
    `Something "${project.name}" starts with changed while it was starting: ${changed.join(', ')}. No session was started. Launch it again to start with the new state.`,
    { changed });
}

/**
 * The launch itself. Where it has to wait it hands out what it waits for
 * (`launch-waits.js`), so its body and its order are the same for every caller.
 * @param {string} projectName
 * @param {object} options
 * @param {object|null} launch - The entry in `_waitingLaunches` of a launch that lets the thread go; null for one that holds it.
 * @param {{channel: (object|null)}} started - Set while a startup channel is up that no session row stands for.
 * @returns {Generator<object, object, *>} Returns the launch's result.
 */
function* _launchInSteps(projectName, options, launch, started) {
  const project = store.projects.getByName(projectName);
  if (!project) {
    return {
      session: null, primePrompt: null, ttydUrl: null, error: `Project "${projectName}" not found`,
      diagnostic: _preflightDiagnostic('workspace_missing', 'WORKSPACE_MISSING', {
        title: 'Project not found',
        message: `Project "${projectName}" is not registered with TangleClaw.`,
        remediation: 'Check the project name, or add it from the Fleet overview.'
      })
    };
  }

  if (project.archived) {
    return { session: null, primePrompt: null, ttydUrl: null, error: `Project "${projectName}" is archived — unarchive it first` };
  }

  // #1861 — STOP ends the assignment. An ordinary launch into a STOPPED project
  // is refused until the operator creates a successor assignment; the operator
  // can still read control status without starting the stopped Builder.
  const stopRefusal = _stoppedLaunchRefusal(project);
  if (stopRefusal) return stopRefusal;

  // A launch writes engine files into the project's directory, and an update is
  // moving that one (#4207). A request waits for the update before it gets here.
  if (updateGate.holdsBack(project.path)) {
    return { session: null, primePrompt: null, ttydUrl: null, error: updateGate.UPDATE_RUNNING_MESSAGE, code: 'UPDATE_RUNNING' };
  }

  // Check for existing active session
  const existing = store.sessions.getActive(project.id);
  if (existing) {
    // Same rule as the status read: this branch RECORDS a death, so it may only
    // run on an observed one. A tmux too wedged to answer would otherwise have
    // the operator's running session written off as crashed and a second one
    // launched over it — and the launch itself would then fail anyway, because
    // creating a session needs the same server that just would not reply. An
    // honest refusal beats a mangled record plus an obscure failure.
    const probe = existing.tmuxSession ? _probeStoredTmuxSession(project, existing) : null;
    if (probe && !probe.answered) {
      // Logged, because this is the one refusal an operator can hit repeatedly
      // with nothing else recording it: the status read's equivalent branch logs,
      // and every other launch failure here is either an ordinary state or ends
      // up in the activity log. A refusal that appears only in one HTTP response
      // leaves no trace of how often the wedge is happening.
      log.warn('Refused to launch — could not establish whether a session is already running',
        { project: projectName, session: existing.id, cause: probe.cause });
      return {
        session: null,
        primePrompt: null,
        ttydUrl: null,
        // The condition travels as a VALUE. The launch route classifies failures
        // by matching substrings of this sentence, so a refusal with prose alone
        // falls through to 500 INTERNAL_ERROR — which is doubly wrong here:
        // nothing internal failed, and nothing changed. Rewording a message must
        // not be able to change a status code (`scanDirectoryForProjects` learned
        // the same lesson when a reworded sentence removed a button).
        code: 'LIVENESS_UNKNOWN',
        error: `Could not determine whether "${projectName}" already has a session running — `
          + 'tmux did not answer. Nothing was changed. Check the tmux server '
          + '(`tmux ls`) and try again.',
        diagnostic: _preflightDiagnostic('launch_blocked_or_timeout', 'LAUNCH_TIMEOUT', {
          title: 'tmux did not answer',
          message: `Could not determine whether "${projectName}" already has a session running — tmux did not answer.`,
          remediation: 'Check the tmux server (`tmux ls`) and try again.',
          retryable: true
        })
      };
    }
    // If tmux is dead, clean up the stale session instead of blocking
    if (probe && !probe.live) {
      store.sessions.markCrashed(existing.id, 'tmux session died');
      // A crashed session's Medusa listener is owned by the TC SERVER process,
      // not by the agent, so nothing about the session dying closes it (#836).
      // It keeps heartbeating and the roster keeps reporting the workspace
      // `connected: true` — one observed leak stayed live 45 hours past its
      // session's death, and peers addressing it queued messages into nothing.
      _teardownMedusa(project, existing);
      _releaseStartupChannel(existing, 'tmux session died before relaunch');
      clearIdleCache(existing.tmuxSession);
      log.warn('Cleaned up stale active session before launch', { project: projectName, session: existing.id });
    } else {
      return { session: null, primePrompt: null, ttydUrl: null, error: `Session already active for "${projectName}"` };
    }
  }

  // #3716 Round 7 (PRR-A BLOCKING 1): the shared per-project in-flight claim
  // (claimLaunchInFlight/releaseLaunchInFlight, #3716 Round 6) protects the
  // WebUI continuation's own delayed session-row creation from a SECOND
  // WebUI request -- but an ORDINARY synchronous launch for the SAME
  // project never checked it at all, so while a WebUI launch's own awaited
  // tunnel/health work is pending (no session row created yet), a plain
  // call here would see "nothing active" above and race it, starting a
  // second session despite the held claim. Honored here the same way
  // `launchSessionAsync` already honors an overlapping async launch's own
  // claim -- this function takes no claim of its own (it is fully
  // synchronous, so Node's run-to-completion semantics already make two
  // overlapping calls to IT race-free), it only refuses to proceed while
  // ANOTHER launch path is already holding the shared slot.
  //
  // `options._claimOwnedByCaller` is the one, narrow exception:
  // `launchSessionAsync`'s own deferred continuation claims this SAME slot
  // for itself, then calls this function to do the real work WHILE still
  // holding it -- without the flag, that legitimate self-call would
  // immediately refuse itself, since the Set already has `projectName` by
  // the time it runs. No other caller of `launchSession` ever sets it.
  if (_launchesEnded.reason) {
    return _launchNotFinished('LAUNCH_STOPPED', `No session was started for "${projectName}": ${_launchesEnded.reason}.`);
  }
  const waitingOne = _waitingLaunches.get(project.id);
  if ((!options._claimOwnedByCaller && _asyncLaunchesInFlight.has(projectName)) || (waitingOne && waitingOne !== launch)) {
    return {
      session: null, primePrompt: null, ttydUrl: null,
      error: `A launch is already in flight for "${projectName}" — wait for it to finish before retrying.`,
      code: 'LAUNCH_IN_FLIGHT'
    };
  }

  // Resolve engine — openclaw:<connId> IDs resolve to the base "openclaw" profile
  const engineId = options.engineOverride || project.engineId;
  const baseEngineId = _resolveBaseEngineId(project, options);
  // `engines.resolveProfile`, not a bare `store.engines.get`, so a profile
  // with reasoning-effort support (#2188, `lib/engines.js`'s `ENGINE_EFFORT`)
  // carries its `effort` block into the launch path — `baseEngineId` is
  // already the plain, non-`openclaw:`-prefixed id (see the comment above),
  // so this reads identically to the old call for every other engine.
  const fetchedProfile = engines.resolveProfile(baseEngineId);
  if (!fetchedProfile) {
    return {
      session: null, primePrompt: null, ttydUrl: null, error: `Engine "${engineId}" not found`,
      diagnostic: _preflightDiagnostic('engine_binary_missing', 'ENGINE_BINARY_MISSING', {
        title: 'Engine not available',
        message: `Engine "${engineId}" has no usable profile.`,
        remediation: 'Install or restore the engine profile, or switch engines in Session Properties.'
      })
    };
  }
  // The object the store returned must BE that profile before anything is
  // done on its word: before the engine is looked for, a pane is created, or a
  // pre-key is scheduled (#2128, Architect A160 R15). A file that parses to
  // something else, or to an object that does not carry the profile's own id,
  // would otherwise launch as a profile that declares no startup dialogs, and
  // its raw pre-keys would be typed into whatever the engine opens on.
  const identity = startupDialog.identify(fetchedProfile, baseEngineId);
  if (!identity.profile) {
    log.warn('Launch refused: the engine profile is not the profile that was asked for', { project: projectName, engineId, profileId: baseEngineId, detail: identity.detail });
    return {
      session: null, primePrompt: null, ttydUrl: null,
      code: 'ENGINE_PROFILE_INVALID',
      error: `Engine "${engineId}" was not launched: its profile "${baseEngineId}" is not usable (${identity.detail}). `
        + `An engine profile file must be a JSON object whose "id" is exactly "${baseEngineId}". `
        + 'Install or restore a valid profile, or repair the file, then launch again. Nothing was started.',
      diagnostic: _preflightDiagnostic('engine_binary_missing', 'ENGINE_BINARY_MISSING', {
        title: 'Engine profile invalid',
        message: `Engine "${engineId}"'s profile "${baseEngineId}" is not usable (${identity.detail}).`,
        remediation: 'Install or restore a valid profile, or switch engines in Session Properties.'
      })
    };
  }
  const engineProfile = identity.profile;

  // Check engine availability (for openclaw, SSH must be available).
  // `fresh`: this is a gate, not a display. Refusing a launch on a minute-old
  // probe would tell an operator who has just installed the engine that it is
  // not installed — and one probe on a button press costs nothing, unlike the
  // per-project poll the cache exists for.
  const det = engines.detectEngine(engineProfile, { fresh: true });
  if (!det.available) {
    return {
      session: null, primePrompt: null, ttydUrl: null, error: `Engine "${engineId}" not available (binary not found)`,
      diagnostic: _preflightDiagnostic('engine_binary_missing', 'ENGINE_BINARY_MISSING', {
        title: 'Engine CLI not installed',
        message: `The CLI for engine "${engineId}" is not installed or not executable on PATH.`,
        remediation: 'Install the CLI, or switch engines in Session Properties.'
      })
    };
  }

  // Stranded wraps (#1539): a wrap branch pushed with no pull request, that
  // nobody has acknowledged, holds the launch. Checked after every refusal that
  // changes nothing and before the first write below, so a refused launch
  // leaves the project exactly as it was, and before the web-UI branch so both
  // launch paths are gated. The request may acknowledge the items in the same
  // call; those acknowledgements are recorded as the launching user's.
  const strandedGate = strandedWraps.launchGate(project, {
    acknowledge: options.acknowledgeStranded,
    by: options.owner || null
  });
  if (!strandedGate.ok) {
    return {
      session: null,
      primePrompt: null,
      ttydUrl: null,
      code: strandedGate.code,
      items: strandedGate.items,
      error: strandedGate.error,
      diagnostic: _preflightDiagnostic('launch_blocked_or_timeout', 'LAUNCH_BLOCKED', {
        title: 'Stranded wraps block this launch',
        message: strandedGate.error,
        remediation: 'Acknowledge the stranded wraps, then try again.',
        retryable: true
      })
    };
  }

  serverPauses.step('preflight');
  // The handoff preflight (#1586), beside the stranded gate and before the first
  // write below, for the same reason that gate sits here: everything above this
  // point either refuses without changing anything or changes nothing, so a
  // refused launch leaves the project exactly as it was.
  //
  // It is the one thing here that MAY write — a repair publishes a handoff whose
  // wrap staged it and then died before the rename. That write is deliberately
  // ahead of `launchBaseline.capture` below, so the file it moves is not counted
  // as this session's own change and put in front of the operator at wrap.
  //
  // `workspaceId` is null, and that is a statement rather than an omission.
  // `medusa.mintWorkspaceId` draws fresh random bytes on every launch, so the id
  // this launch would carry is not the id the previous session recorded and
  // never can be — comparing them would report `identity-mismatch` on every
  // launch of every Medusa project. The identity check's `projectId` half is
  // exact and does the real work; the workspace half has nothing stable to
  // compare against on the launching side. Tracked as #1611.
  const preflightResult = launchPreflight.evaluate(project, { workspaceId: null });
  // Fleet-health is launch-time evidence. Read only the server's existing
  // freshness-bounded activity-observer cache; sibling panes and worktrees are
  // never changed by this preflight.
  let fleetHealth = null;
  try {
    const fleetContext = launchPreflight.gatherFleetHealthContext(project, {
      activityObserverGet: _fleetActivityObserverGet(),
      launchingProjectId: options._launchingProjectId || null
    });
    fleetHealth = launchPreflightDecision.evaluateFleetHealth(fleetContext);
  } catch (err) {
    log.warn('Fleet-health preflight could not complete; recording UNKNOWN evidence', { project: project.name, error: err.message });
    fleetHealth = launchPreflightDecision.evaluateFleetHealth({
      applicable: true,
      siblings: [{ name: 'fleet scan', projectId: project.id, reached: false, lastSession: null, sessionHealth: null, worktree: null, liveActivity: null }]
    });
  }

  // Verify OpenClaw connection exists and check for webui mode
  if (engineId.startsWith('openclaw:')) {
    const connId = engineId.slice('openclaw:'.length);
    const conn = store.openclawConnections.get(connId);
    if (!conn) {
      return { session: null, primePrompt: null, ttydUrl: null, error: `OpenClaw connection "${connId}" not found` };
    }

    // Web UI mode — delegate to async launch path
    const mode = (options.mode === 'webui' || options.mode === 'ssh') ? options.mode : conn.defaultMode;
    if (mode === 'webui') {
      return { session: null, primePrompt: null, ttydUrl: null, error: null, webui: true, _conn: conn, _engineId: engineId, _engineProfile: engineProfile, _project: project, strandedUnchecked: strandedGate.unchecked || null };
    }
  }

  // #2401: warn (not refuse) when the project's folder is missing, or looks
  // like an empty TangleClaw-seeded placeholder. unarchiveProject (above,
  // this module) already REFUSES this with a confirmable override at the
  // one deliberate, low-frequency action where that is the right gate — a
  // second hard gate here, at every ordinary launch of every project, is not:
  // this codebase's own test suite has ~30 files whose launch fixtures never
  // touch the real filesystem at all (mocked tmux end to end), so a blocking
  // `fs.existsSync` check here refused the overwhelming majority of them.
  // This is the lighter-weight net for whatever reaches launch with an
  // unhealthy directory without having gone through unarchive's gate.
  let pathHealthWarning = null;
  if (options.confirmFreshStart) {
    log.warn('Project launch proceeding despite unhealthy path', { project: project.name, path: project.path });
  } else {
    pathHealthWarning = store.checkProjectPathHealth(project.path);
    if (pathHealthWarning) {
      log.warn('Project launch warning: unhealthy path', { project: project.name, path: project.path, code: pathHealthWarning.code });
    }
  }

  serverPauses.step('baseline and heal');
  // The launch baseline (#1309, #1406): HEAD and the already-dirty files, taken
  // BEFORE anything below writes to the project. A file TangleClaw regenerates for
  // this launch (the engine config guide, the version record) is then this
  // session's change, not "dirty before the session started" — which is what would
  // otherwise put it in front of the operator for approval at every wrap.
  const baseline = launchBaseline.capture(project.path);

  // Heal TangleClaw's own footprint (#1511): move a leftover wrap boundary out of
  // project.json and list the state files in the clone's local git exclude. After
  // the baseline, like every other launch write, so what it changes is judged as
  // TangleClaw's. It never commits and never throws.
  const heal = projectHeal.healOnLaunch(project.path);

  // Record project version (#101) — TangleClaw is now the writer of
  // `.tangleclaw/project-version.txt`; this used to be delegated to the AI
  // via prime-prompt instructions. Failure is non-blocking.
  projectVersion.recordVersion(project.path);

  serverPauses.step('settings and model');
  // Load project config early — needed to decide silent-prime delivery (#103)
  // before we generate the prime, so we can write the prime to disk for the
  // SessionStart hook to read instead of pasting into the terminal.
  const projConfig = store.projectConfig.load(project.path);
  const silentPrimeDisposition = engines.silentPrimeDisposition(projConfig, engineProfile);
  const silentPrime = silentPrimeDisposition === 'on';
  // Say so when the setting does not apply here (#741). Before this the
  // capability gate fell through in silence, and "Codex sessions behave
  // differently" was the only way the operator could learn that the setting
  // means nothing on this engine. The settings modal is where the operator is
  // told in words; this is the record behind it, and its LEVEL is the
  // disposition's to decide — a stored value indistinguishable from the shipped
  // default was set by nobody and records at info, while a value the operator
  // actually chose is real intent being dropped and warns.
  if (silentPrimeDisposition === 'not-applicable') {
    const drop = engines.settingDisposition('silentPrime', projConfig, engineProfile);
    log[drop.level]('silentPrime does not apply on this engine — neither honored nor offered', {
      project: projectName,
      engine: baseEngineId,
      setting: 'silentPrime',
      reason: drop.reason,
      evidence: drop.evidence
    });
  }

  // Launch-mode posture: an explicit caller choice always wins; otherwise the
  // project's configured default applies. Resolving here (server-side) makes
  // the setting real for every tmux-path caller — the landing page's
  // hidden-picker direct launch, ClawBridge, and raw API POSTs alike. (OpenClaw
  // web-UI launches return through the `webui: true` branch above and keep
  // their existing explicit-mode-only bridge contract — openclaw is
  // picker-hidden anyway, #459.) 'default' adds no CLI args downstream, so
  // leaving launchMode unset for it preserves the pre-setting launch command
  // byte-for-byte. The usability guard keeps a stale key (e.g. after an engine
  // switch) or a disabled mode from reaching _buildLaunchCommand — degraded but
  // functional, so it records rather than failing the launch, at the level the
  // disposition derives: a mode the operator chose and lost warns; a value that
  // is only the shipped default records at info.
  if (!options.launchMode) {
    const drop = engines.settingDisposition('defaultLaunchMode', projConfig, engineProfile);
    // The stored default was chosen for the project's own engine. A launch that
    // overrides the engine for this session runs a different CLI, and a mode
    // key the two happen to share (`bypassPermissions`) is not the same posture
    // there, so the stored default is not applied to it (#2189). A caller who
    // wants a mode on the override engine names one with the launch.
    const ownEngine = engineId === project.engineId;
    if (drop.applies && drop.chosen && ownEngine) {
      options = { ...options, launchMode: projConfig.defaultLaunchMode };
    } else if (drop.applies && drop.chosen) {
      log.warn('Configured defaultLaunchMode not applied — this launch overrides the project engine, and the mode was chosen for the project\'s own', {
        project: projectName,
        engine: baseEngineId,
        projectEngine: project.engineId,
        mode: projConfig.defaultLaunchMode
      });
    } else if (!drop.applies) {
      log[drop.level]('Configured defaultLaunchMode is not usable for this engine — launching with the engine default', {
        project: projectName,
        engine: baseEngineId,
        mode: drop.value,
        reason: drop.reason,
        evidence: drop.evidence
      });
    }
  }

  // MED-2K9P v2 T1 — pre-mint the Medusa workspace id for opted-in projects.
  // The prime prompt is generated BEFORE the session record exists, but the
  // listener registers per-session; minting here (unpersisted) lets the prime
  // carry the exact identity `_maybeAutoStartMedusa` later registers under.
  const medusaWorkspaceId = projConfig.medusaEnabled === true
    ? medusa.mintWorkspaceId(projectName)
    : null;

  // TB-1 (#357) — resolve the project's orchestration profile and overlay the
  // resolved (base_url, key, model) onto the engine profile FOR THIS LAUNCH
  // ONLY. `launchProfile` is a clone when bound; otherwise it's the unmodified
  // engine profile (zero injection = byte-identical to pre-TB-1). Only the two
  // launch consumers below read `launchProfile`; everything else (config write,
  // hooks, deferred prime) keeps using the base `engineProfile`.
  // TB-2 (#189) — surface the master-key footgun. Scan the STATIC engine config
  // (pre-overlay) for a hardcoded LiteLLM-shaped key literal; the sanctioned path
  // is a profile keyRef resolved into the overlay below, which is never flagged.
  // Warn-only (redacted, non-blocking) — the operator owns their engine configs.
  for (const f of orchestration.detectHardcodedKeys(engineProfile)) {
    log.warn('Hardcoded key in engine config launch.env — use an orchestration-profile keyRef instead (TB-2 #189)', {
      engine: baseEngineId, project: projectName, envVar: f.envVar, value: f.redacted, reason: f.reason
    });
  }

  let launchProfile = engineProfile;
  const resolvedProfile = orchestration.resolveLaunchProfile(
    project, projConfig, store.orchestrationProfiles.load()
  );
  if (resolvedProfile && resolvedProfile.refused) {
    log.warn('Orchestration profile bound but not injectable — launching without injection', {
      project: projectName, profile: resolvedProfile.profileName, reason: resolvedProfile.reason
    });
  } else if (resolvedProfile) {
    launchProfile = orchestration.applyLaunchOverlay(engineProfile, resolvedProfile);
    log.info('Orchestration profile injected at launch (TB-1)', {
      project: projectName, profile: resolvedProfile.profileName, baseUrl: resolvedProfile.baseUrl, model: resolvedProfile.model
    });
  }

  // #3435: an Aider launch's Ollama environment and its #3434 agentic
  // interpreter, applied to `launchProfile` so `_buildLaunchCommand` and
  // `_paneEnvironment` both read the one resolved profile. Any other engine,
  // or an Aider project with none of these settings, gets the same object back.
  const aiderOverlay = engines.applyAiderLaunchOverlay(launchProfile, projConfig, options.launchMode);
  launchProfile = aiderOverlay.profile;
  if (aiderOverlay.resolution.interpreter) {
    log.info('Aider launch runs the agentic interpreter (#3435)', {
      project: projectName, script: aiderOverlay.resolution.interpreter.scriptPath
    });
  } else if (aiderOverlay.resolution.reason) {
    log.info('Aider launch stays interactive Aider (#3435)', { project: projectName, reason: aiderOverlay.resolution.reason });
  }

  // #2188: resolve and validate the project's next-launch model selection
  // against `launchProfile` — the SAME object `_buildLaunchCommand` reads to
  // assemble the command below, so a model is judged against the profile the
  // launch actually runs (an orchestration overlay, if bound, may have
  // cloned it). `resolvedProfile.model` above is a different, unrelated
  // concept (TB-1's own base_url/key/model overlay for an engine's API
  // routing) that happens to share the name; this is the engine CLI's own
  // `--model`-style flag, from `projConfig.model` (#2188's settings-layer
  // selection), not from orchestration.
  //
  // Mirrors the `defaultLaunchMode` guard above (#2189, `ownEngine`): a model
  // chosen for the project's own engine means nothing to a different engine
  // this launch overrides with, so it is judged and applied only when this
  // launch keeps the project's own engine. Unlike that guard, an unconfirmed
  // model REFUSES the launch outright rather than degrading to no model —
  // the issue's own wording ("refuse, never fall back") says a model the
  // operator explicitly asked for is not a cosmetic setting worth stranding
  // a launch over skipping; a launch-mode key is.
  // A ONE-LAUNCH override, the same shape `options.launchMode` already gives
  // the Launch modal for mode: present `options.model`/`options.effort` and
  // THIS launch uses it instead of `projConfig.model`/`.effort`, with nothing
  // written back to project config — the settings-layer selection is what
  // every OTHER launch still reads, and what the settings modal still shows,
  // until the operator changes it there. Checked with `hasOwnProperty`
  // rather than `!== undefined` so an explicit `{model: null}` (the Launch
  // modal's "no model this launch" choice) overrides a stored selection
  // rather than reading as "no override given, fall back to storage".
  const modelOverrideGiven = Object.prototype.hasOwnProperty.call(options, 'model');
  const effortOverrideGiven = Object.prototype.hasOwnProperty.call(options, 'effort');
  const launchConfig = store.config.load();
  // Recomputed here rather than reusing the `ownEngine` above: that one is
  // declared inside the `if (!options.launchMode)` block and does not reach
  // this scope, and the two must agree regardless (same two operands).
  const ownEngineForModel = engineId === project.engineId;
  // #3441: the global default is the THIRD precedence tier -- one-shot
  // override > the project's own selection > the global default. The
  // project's own stored model/effort is ELIGIBLE only when this launch
  // keeps the project's own engine (R-Gate R1 W1, PR #3498): computing that
  // BEFORE picking a candidate, rather than picking any truthy stored value
  // and gating it afterward, is what lets the chain correctly fall through
  // to the global default when the project's own pick is not eligible for
  // this launch's engine, instead of silently suppressing both.
  const defaultModelApplies = engineId === launchConfig.defaultEngine;
  const eligibleProjectModel = ownEngineForModel ? projConfig.model : null;
  const candidateModel = modelOverrideGiven ? options.model
    : (eligibleProjectModel || (defaultModelApplies ? launchConfig.defaultModel : null));
  let requestedModel = null;
  let chosenNow = {}; // for `checkSelection`: who names the model
  // A one-shot override is the operator's own explicit pick for this exact
  // launch and engine, so it is never gated by either engine comparison.
  const modelSourceGated = modelOverrideGiven || Boolean(eligibleProjectModel) || defaultModelApplies;
  if (typeof candidateModel === 'string' && candidateModel.trim() && modelSourceGated) {
    requestedModel = candidateModel;
    // #3440 PRR-A/PRR-B R-Gate BLOCKING 2 (MODEL_RETIRED): checked before
    // `checkSelection`, which would otherwise just report `MODEL_NOT_OFFERED`
    // for a retired model — true, but not actionable the way a named
    // retirement + suggested replacement is. `options.autoRemapRetiredModel`
    // is the explicit, narrow opt-in `resolveModelRetirementForLaunch`'s own
    // doc comment describes: a non-interactive/utility-seat caller that
    // KNOWS it wants the next valid model (naming its seat tier via
    // `options.retiredModelTier`, one of 'standard'/'lightweight'/'minimum')
    // sets it; every existing caller (every real UI launch today) leaves it
    // unset and gets the safer `MODEL_UNCONFIRMED`-style refusal instead of
    // a silently substituted model nobody asked for.
    const retirement = engineModels.resolveModelRetirementForLaunch(launchProfile, requestedModel, {
      autoRemap: options.autoRemapRetiredModel === true, tier: options.retiredModelTier
    });
    if (retirement.retired && retirement.action === 'prompt') {
      log.warn('Launch refused: the requested model has been retired', {
        project: projectName, engine: baseEngineId, model: requestedModel, replaceWith: retirement.replaceWith, retiredOn: retirement.retiredOn
      });
      return {
        session: null, primePrompt: null, ttydUrl: null,
        code: 'MODEL_RETIRED',
        error: `Cannot launch "${projectName}" with "${requestedModel}": it has been retired${retirement.retiredOn ? ` on ${retirement.retiredOn}` : ''}. Suggested replacement: "${retirement.replaceWith}".`,
        diagnostic: _preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_CONFIG_INVALID', {
          title: 'Selected model has been retired',
          message: `Model "${requestedModel}" has been retired${retirement.retiredOn ? ` on ${retirement.retiredOn}` : ''}. Suggested replacement: "${retirement.replaceWith}".`,
          remediation: 'Pick the suggested replacement, or a different model, in Session Properties.'
        })
      };
    }
    if (retirement.retired && retirement.action === 'auto-remap') {
      log.info('Launch auto-remapped a retired model to its replacement', {
        project: projectName, engine: baseEngineId, from: requestedModel, to: retirement.replaceWith, retiredOn: retirement.retiredOn
      });
      requestedModel = retirement.replaceWith;
    }
    // Somebody chose the model of an override just now (#4265), except a
    // utility seat's, which is its engine's default.
    chosenNow = {
      newChoice: modelOverrideGiven && options.autoRemapRetiredModel !== true && requestedModel !== projConfig.model,
      recentList: retirement.retired
    };
    const modelCheck = engineModels.checkSelection(launchProfile, requestedModel, chosenNow);
    if (modelCheck.note) log.warn('Launching with the stored model although its engine no longer confirms it', { project: projectName, engine: baseEngineId, model: requestedModel, note: modelCheck.note });
    // #3440 PRR-A/PRR-B R-Gate BLOCKING 1 — see preflightSessionLaunch's
    // own identical comment: an async-only roster (Antigravity) that has
    // given no list yet fails this synchronous check for a model it genuinely
    // offers, so that specific, narrow case defers to post-launch reconciliation
    // instead of refusing the launch outright.
    if (!modelCheck.ok && !(modelCheck.code === 'ROSTER_UNAVAILABLE' && engineModels.needsAsyncConfirmation(launchProfile, requestedModel))) {
      log.warn('Launch refused: the project\'s selected model could not be confirmed for this engine', {
        project: projectName, engine: baseEngineId, model: requestedModel, code: modelCheck.code, reason: modelCheck.reason
      });
      return {
        session: null, primePrompt: null, ttydUrl: null,
        code: 'MODEL_UNCONFIRMED',
        error: `Cannot launch "${projectName}" with ${modelOverrideGiven ? 'the model chosen for this launch' : 'its selected model'} "${requestedModel}": ${modelCheck.reason}. `
          + (modelOverrideGiven ? 'Pick a different model for this launch, or clear it, and try again.'
            : 'Change the model in project settings, or clear it, and try again.'),
        diagnostic: _preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_CONFIG_INVALID', {
          title: 'Selected model not available',
          message: `Model "${requestedModel}" could not be confirmed for engine "${baseEngineId}": ${modelCheck.reason}`,
          remediation: 'Change the model in Session Properties, or clear it.'
        })
      };
    }
    // The requested-half receipt and the admission state's `pending` entry
    // both need `session.id`, which does not exist yet here — both are
    // recorded right after the session row is created, below (PRR-A finding
    // 1, round 2 on PR #2757).
  }

  // (#2188 effort axis) The project's next-launch reasoning-effort selection,
  // validated the same way and for the same reason as the model above:
  // against `launchProfile`, judged live rather than trusted from storage,
  // and only when this launch keeps the project's own engine. For a
  // `perModel` engine (Codex) this also needs the model just resolved above
  // — `requestedModel` when one was selected, else the engine's own
  // currently-running/default model has no meaning here, so an effort
  // selection with no model to anchor it refuses rather than guessing one.
  // #3441: same third precedence tier as the model resolution above, same
  // independent per-field reasoning the existing override/project-config
  // split already uses (effort does not require the model to have come
  // from the same tier), and the same eligible-before-chosen fix (R-Gate
  // R1 W1, PR #3498) applied to effort as the comment above `candidateModel`
  // describes for model.
  const eligibleProjectEffort = ownEngineForModel ? projConfig.effort : null;
  const candidateEffort = effortOverrideGiven ? options.effort
    : (eligibleProjectEffort || (defaultModelApplies ? launchConfig.defaultEffort : null));
  let requestedEffort = null;
  const effortSourceGated = effortOverrideGiven || Boolean(eligibleProjectEffort) || defaultModelApplies;
  if (typeof candidateEffort === 'string' && candidateEffort.trim() && effortSourceGated) {
    requestedEffort = candidateEffort;
    const newEffort = effortOverrideGiven && options.autoRemapRetiredModel !== true && requestedEffort !== projConfig.effort;
    const effortCheck = engineModels.checkEffortSelection(launchProfile, requestedModel, requestedEffort, { ...chosenNow, newChoice: chosenNow.newChoice || newEffort });
    if (!effortCheck.ok) {
      log.warn('Launch refused: the project\'s selected effort level could not be confirmed for this engine', {
        project: projectName, engine: baseEngineId, effort: requestedEffort, model: requestedModel, code: effortCheck.code, reason: effortCheck.reason
      });
      return {
        session: null, primePrompt: null, ttydUrl: null,
        code: 'EFFORT_UNCONFIRMED',
        error: `Cannot launch "${projectName}" with ${effortOverrideGiven ? 'the effort level chosen for this launch' : 'its selected effort level'} "${requestedEffort}": ${effortCheck.reason}. `
          + (effortOverrideGiven ? 'Pick a different effort level for this launch, or clear it, and try again.'
            : 'Change the effort level in project settings, or clear it, and try again.'),
        diagnostic: _preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_CONFIG_INVALID', {
          title: 'Selected effort level not available',
          message: `Effort level "${requestedEffort}" could not be confirmed for engine "${baseEngineId}": ${effortCheck.reason}`,
          remediation: 'Change the effort level in Session Properties, or clear it.'
        })
      };
    }
  }

  serverPauses.step('prime and rules');
  // Generate prime prompt. The startup rules block is built once, here, so the
  // exact block that ships is the one recorded in the delivery ledger below
  // (#595) — regenerating it for the ledger would risk describing a different
  // rule set than the session actually received.
  let primeText = null;
  const startupRules = buildStartupRulesSection(project.id);
  // Train 21: does this launch get a `tc start` sequence? Decided before the
  // prime is rendered, because the prime names the sequence only when there is
  // one. A launch with its prime disabled asked for no startup context at all,
  // so it gets none by pull either.
  const sequenceApplicability = launchSequence.resolveApplicability(
    engineProfile,
    options.primePrompt === false ? 'the prime prompt is disabled for this launch' : null
  );
  // `handoffResume` (#1675) is the Resume drawn from the publication the verdict
  // read — threaded to both the pushed prime and the pull steps so neither falls
  // back to re-reading the mutable continuity index.
  const primeOptions = { medusaWorkspaceId, startupRules, continuityMode: options.continuityMode, operatorHost: options.operatorHost, healReport: heal.report, handoffResume: (preflightResult && preflightResult.handoffResume) || null };
  // A silent prime is printed by the SessionStart hook together with the UI
  // wrap advisory and, after `/clear` or a compaction, the re-entry preamble,
  // and the prime file gains its provenance line after the prime is final. The
  // engine caps the hook's WHOLE output and injects only a preview past it, so
  // the prime is fitted to the cap minus all of that, in its worst case (#1888).
  const primeProvenance = { config: projConfig, project: project.name, engine: engineId };
  // Said once, here, where the launch resolves the setting for every write it
  // makes: a hand-edited template the API would refuse renders the default
  // rather than blocking the prime, and the operator reads why.
  const provenanceWarning = provenance.resolveProvenance(projConfig).warning;
  if (provenanceWarning) log.warn('Provenance template ignored', { project: project.name, warning: provenanceWarning });
  const provenanceReserve = silentPrime ? primeHookOutput.primeReserve(project, primeProvenance) : 0;
  if (options.primePrompt !== false) {
    primeText = generatePrimePrompt(project, engineProfile, { ...primeOptions, launchSequence: sequenceApplicability.applicable, reserveChars: provenanceReserve });
  }

  // Silent prime delivery (#103): write the prime to .tangleclaw/session-prime.md
  // so the Claude Code SessionStart hook can cat it as hidden context. The
  // tmux send-keys path is skipped in _deferEngineInit when silentPrime is on.
  // When silentPrime is OFF, remove any leftover prime file so the hook (still
  // installed alongside other hooks via syncEngineHooks) doesn't read stale
  // context from a previous silent session — chunk 3 cleanup.
  let primeFilePath = null;
  if (silentPrime && primeText) {
    primeFilePath = _writePrimeFile(project.path, primeText, primeProvenance);
    // Beside the prime and under the same gate: the hook re-fires on `/clear`
    // and compaction (#1761), and this is what it puts ahead of the prime then.
    _writeReentryFile(project.path, project, primeProvenance);
  } else {
    _removePrimeFile(project.path);
  }

  // Startup rules ride their own channel (#749): one shard payload per hook
  // entry, written here and read at session start. Pruned rather than left
  // behind when silent prime is off or the rule set shrank — a stale shard is a
  // live hook delivering rules the operator has since changed, with nothing in
  // the session to indicate the text is old.
  let ruleShards = [];
  let ruleShardError = null;
  try {
    // Gated on `primeText` as well as silentPrime. `primePrompt: false` means
    // "this launch gets no startup injection" — it predates the rules channel,
    // when disabling the prime disabled the rules with it. Honouring only half
    // of it now would deliver rules to a caller who asked for a bare session,
    // and the ledger (which reports the whole launch) would call it skipped.
    // [DECISION: primePrompt:false suppresses rules too | preserves the
    // semantics every existing caller was written against; the alternative —
    // rules survive because they are a separate concern — is defensible but
    // silently changes what an API flag does | operator can override]
    if (primeText && silentPrime && startupRules.rules && startupRules.rules.length > 0) {
      ruleShards = rulesChannel.buildShards(
        startupRules.rules,
        rulesChannel.resolveChannelBudget(engineProfile)
      );
      const written = rulesChannel.writeShards(project.path, ruleShards, startupRules.rules.length);
      log.info('Startup rules written to their own channel', {
        project: projectName,
        rules: startupRules.rules.length,
        shards: written.written,
        prunedStale: written.pruned
      });
    } else {
      rulesChannel.pruneShards(project.path, 0);
    }
  } catch (err) {
    // Never block a launch on rule delivery; the ledger records the miss below.
    // prawduct:allow prawduct/broad-except -- session launch must survive any failure to write rule payloads
    log.warn('Failed to write startup rule shards', { project: projectName, error: err.message });
    ruleShards = [];
    ruleShardError = err.message;
  }

  // Sync shared docs from group shared directories before config generation
  try {
    const groups = store.projectGroups.getByProject(project.id);
    for (const group of groups) {
      if (group.sharedDir) {
        store.sharedDocs.syncFromDirectory(group.id, group.sharedDir);
      }
    }
  } catch (err) {
    log.warn('Failed to sync shared docs from group directories', { error: err.message });
  }

  serverPauses.step('engine config and hooks');
  // Regenerate engine config BEFORE launching (ensures the engine reads
  // current project rules). #240 drift-aware write — the helper warns
  // when the on-disk file differs from regenerated content, surfacing
  // silent-clobber bugs. A `skipped: true` for an engine with no config file
  // is not an error and needs nothing here: the helper reports that case
  // itself, so no caller has to remember to.
  const writeResult = engines.writeEngineConfig(engineId, project.path, projConfig, engineProfile);
  if (writeResult.error && !writeResult.written && !writeResult.skipped) {
    log.warn('Failed to write engine config', { error: writeResult.error });
  }

  // Sync engine hooks before launch so they are current
  try {
    engines.syncEngineHooks(project.path);
  } catch (err) {
    log.warn('Failed to sync engine hooks during session launch', { error: err.message });
  }

  // #247 — re-sync git hooks at session launch too. Session launch is the
  // operator's most frequent "I'm about to use TC" gate, and is therefore
  // the right drift-repair point if the operator manually deleted or
  // edited the commit-msg hook between sessions. Symmetric with the
  // engine-hooks sync above (`feedback_symmetric_capability_gates`).
  try {
    gitHooks.syncGitHooks(project.path, store.config.load());
  } catch (err) {
    log.warn('Failed to sync git hooks during session launch', { error: err.message });
  }

  serverPauses.step('snapshot');
  // Train 21: render and freeze the launch steps now, after every file the
  // manifest hashes has been regenerated. The snapshot is bound to the session
  // row further down, in the same transaction that creates it.
  const launchId = launchSequence.mintLaunchId();
  const snapshot = _buildLaunchSnapshot(launchId, project, engineProfile, sequenceApplicability, startupRules, primeOptions, preflightResult, projConfig, fleetHealth);

  // The prime was rendered before the snapshot existed, so it committed to a
  // rules carrier on the ASSUMPTION that this launch would get a sequence. If
  // building the snapshot degraded it to not-applicable, that assumption is now
  // false — and a prime that points at the sequence would send the session to a
  // channel it does not have, with its rules on no channel at all. Rendered
  // again, with the rules where they can actually be read.
  if (primeText && sequenceApplicability.applicable && snapshot.applicability !== 'applicable') {
    log.warn('Re-rendering the prime: this launch got no sequence after all, so the rules are pasted', {
      project: projectName, reason: snapshot.notApplicableReason
    });
    primeText = generatePrimePrompt(project, engineProfile, { ...primeOptions, launchSequence: false, reserveChars: provenanceReserve });
    if (silentPrime && primeText) primeFilePath = _writePrimeFile(project.path, primeText, primeProvenance);
  }

  serverPauses.step('engine admission');
  // Start tmux session (sanitize name for tmux — spaces not allowed)
  const tmuxName = tmux.toSessionName(projectName);
  const launchCmd = _buildLaunchCommand(launchProfile, project, options.launchMode, requestedModel, requestedEffort);

  // Before anything below runs the engine's executable (the native channel's
  // server, a version probe), decide whether it may be run at all (#2233).
  // A refusal here has started nothing, which is what its message says.
  const admission = _admitEngineExecutable(engineId, { command: launchCmd, enginePath: det.path || null, engineProfile: launchProfile });
  if (!admission.allowed) {
    log.warn('Launch refused before anything was run: the engine executable is not admitted', { project: projectName, engine: engineId, reasonCode: admission.reasonCode, reason: admission.reason });
    return {
      session: null, primePrompt: null, ttydUrl: null,
      error: _isolationRefusalMessage(`project "${projectName}"`, admission),
      code: 'LAUNCH_ISOLATION_UNVERIFIED',
      isolation: { reasonCode: admission.reasonCode, recovery: admission.recovery },
      diagnostic: _preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_CONFIG_INVALID', {
        title: 'Launch isolation unverified',
        message: `The engine command for "${projectName}" is not admitted: ${admission.reason}`,
        remediation: 'Review the isolation recovery guidance, or repair the engine config in Session Properties.'
      })
    };
  }

  // The engine's native startup channel (#1825 B2). When the engine's profile
  // names a registered adapter on a verified version, the adapter starts the
  // per-launch server BEFORE the pane exists and rewrites the pane's command to
  // attach to it. A channel that cannot be started does not by itself fail the
  // launch: the pane falls back to the engine's legacy command, and the reason
  // is recorded on the launch entry so the fire route's later `unsupported` has
  // a cause. Whether that fallback may run is decided by the judgment below.
  // The pane's environment is built first and handed to the adapter too: with
  // `--remote` the pane is a client, and the agent loop with its shell tools
  // runs in the app-server, so a `tc start next` the fired startup prompt asks
  // for would otherwise run with no `tc` on PATH and no launch identity. The
  // server inherits exactly what the pane would have (B3).
  const tempRoot = _privateTempRoot(engineId, launchProfile, projectName);
  const paneEnv = _paneEnvironment(project, launchProfile, launchId, medusaWorkspaceId, tempRoot.env);
  const launched = { engineId, baseEngineId, options };
  // Taken when the launch first lets the thread go, and by none that never does.
  if (launch) launch.remember = () => ({ inputs: _launchInputs(project.id, launched), control: _controlFacts(project.id) });
  const channel = yield* _prepareStartupChannel(engineId, project, launchProfile, launchCmd, det.path, paneEnv, launch);
  started.channel = channel;
  if (channel.busy) {
    return _launchNotFinished('ENGINE_CHECK_RUNNING', `No session was started for "${projectName}": ${channel.reason}. Launch it again in half a minute.`);
  }
  serverPauses.step('isolation check');
  const legacy = channel.command ? null
    : yield* _isolatedLegacySteps(engineId, launchCmd, launchProfile, det.path || null, startupControl.ADAPTERS, channel.probe);
  // Nothing below waits any more, so what holds here holds when the pane is created.
  if (launch && launch.before) {
    const refusal = _changedWhileWaiting(project, launch, launched);
    if (refusal) {
      _abandonStartupChannel(channel, `launch not finished: ${refusal.code || refusal.error}`);
      log.warn('Launch not finished: its basis changed while the engine was starting', { project: projectName, engine: engineId, code: refusal.code || null, reason: refusal.error });
      return refusal;
    }
  }
  let paneCommand = channel.command || (legacy && legacy.command) || launchCmd;
  // The last look before a pane exists (#2233). An engine started on a
  // background process it shares between sessions can run this project's
  // conversation with another launch's TangleClaw identity, so the command is
  // judged as it will run, whichever branch above produced it, and a launch
  // that is not positively isolated does not start.
  const isolation = _judgeLaunchIsolation(engineId, {
    command: paneCommand,
    enginePath: det.path || null,
    probe: legacy ? legacy.probe : null,
    native: channel.handle ? channel.handle.state : null,
    engineProfile: launchProfile,
    builderFault: Boolean(legacy && legacy.fault)
  });
  // A refusal the operator's override covers starts anyway, unisolated and
  // recorded as such (#2229). Asked only once the launch is refused, with this
  // project's id, so a launch that needs no override never reads the setting.
  let overridden = null;
  if (!isolation.allowed) {
    const attempt = _overrideRefusedLaunch(engineId, isolation, {
      launchCmd, engineProfile: launchProfile, enginePath: det.path || null, probe: legacy ? legacy.probe : null
    }, project.id);
    if (!attempt.allowed) {
      const refusal = attempt.refusal;
      _abandonStartupChannel(channel, `launch refused: ${refusal.reasonCode}`);
      log.warn('Launch refused: the engine command is not positively isolated', { project: projectName, engine: engineId, reasonCode: refusal.reasonCode, reason: refusal.reason });
      return {
        session: null, primePrompt: null, ttydUrl: null,
        error: _isolationRefusalMessage(`project "${projectName}"`, refusal),
        code: 'LAUNCH_ISOLATION_UNVERIFIED',
        isolation: { reasonCode: refusal.reasonCode, recovery: refusal.recovery },
        diagnostic: _preflightDiagnostic('engine_auth_or_config_invalid', 'ENGINE_CONFIG_INVALID', {
          title: 'Launch isolation unverified',
          message: `The engine command for "${projectName}" is not positively isolated: ${refusal.reason}`,
          remediation: 'Review the isolation recovery guidance, or repair the engine config in Session Properties.'
        })
      };
    }
    overridden = attempt.record;
    paneCommand = attempt.command;
    _warnOverriddenLaunch(`project "${projectName}"`, overridden);
  } else if (isolation.isolation !== 'not-applicable') {
    log.info('Launch isolation verified', { project: projectName, engine: engineId, isolation: isolation.isolation });
  }
  // Which path puts this launch's context in front of the engine (#1825 B3):
  // native when the channel started AND there is a sequence to read through it,
  // else the keystroke path it always was. Frozen on the sequence row, in the
  // transaction that binds it, so every later reader — the deferred init, the
  // unready monitor, a restart — sees one answer and none can turn a native
  // launch back into a paste.
  snapshot.startupDelivery = channel.handle && snapshot.applicability === 'applicable' ? 'native' : 'legacy';

  serverPauses.step('tmux check');
  // If an orphaned tmux session exists (no DB record but tmux session present),
  // kill it and create a fresh one with the correct cwd and launch command.
  // Adopting in-place would skip cwd, prime prompt, config generation, and hooks.
  if (tmux.hasSession(tmuxName)) {
    log.info('Killing orphaned tmux session before fresh launch', { name: tmuxName });
    tmux.killSession(tmuxName);
  }

  serverPauses.step('engine session files and folder trust');
  // PRR-A round 7 on PR #2757: captured HERE, immediately before the engine
  // process actually spawns, not read back later from the DB row's
  // second-resolution `started_at` — a ms-precision pre-spawn timestamp plus
  // a snapshot of every structured session file that already exists for
  // this project+engine is what lets the post-launch model check tell a
  // brand-new launch's own record apart from a same-second rapid relaunch's
  // leftover one, which a second-resolution timestamp alone cannot do.
  const launchStartedAtMs = Date.now();
  // #3216: `launchExcludeSessionIds` is read by exactly one caller below —
  // the model reconciliation scheduled only `if (requestedModel)` — so an
  // ordinary launch with no model override never reads it at all.
  // `snapshotExistingSessionIds` asks every session file this engine has ever
  // written on this machine whose it is. That is quick since #4035 (a file's
  // first records, read once and remembered), but still work most launches
  // have no use for. `requestedModel` is already resolved above (unchanged
  // from here to its one read site below) and never reassigned in between, so
  // gating on it here is exact, not a narrower approximation.
  // `launchSessionAsync`'s own deferred call resolves this value itself,
  // ahead of time, via the yielding `snapshotExistingSessionIdsAsync`, and
  // hands it in as `options._precomputedExcludeSessionIds` — an internal-only
  // option, never set by any OTHER caller, who all still compute it here.
  const launchExcludeSessionIds = options._precomputedExcludeSessionIds instanceof Set
    ? options._precomputedExcludeSessionIds
    : (requestedModel ? profileReconciler.snapshotExistingSessionIds(project.path, baseEngineId) : new Set());

  // #3373/#3702: pre-seed the engine's own folder-trust store before the
  // pane even spawns, so a folder it has never seen (a brand-new git
  // worktree) never stalls at its interactive trust dialog. Best-effort and
  // never blocking -- see each writer's own doc comment.
  _preseedFolderTrust(project, projConfig, baseEngineId);

  serverPauses.step('tmux create');
  // The pane this launch creates, as the creating tmux invocation names it.
  const born = {};
  try {
    // #2625: a launch whose project lives inside a TCC-protected home folder
    // (~/Documents, ~/Desktop, ~/Downloads) bootstraps onto a separate,
    // already-authorized tmux server when the default one can't read it,
    // transparently — every other case here behaves exactly as createSession.
    const created = tmux.createSessionWithTccBootstrap(tmuxName, {
      cwd: project.path,
      command: _withMergeGuardFloor(paneCommand),
      env: paneEnv,
      born
    });

    if (!created) {
      _abandonStartupChannel(channel, 'tmux session not created');
      return {
        session: null, primePrompt: null, ttydUrl: null, error: `Failed to create tmux session "${tmuxName}"`,
        diagnostic: _preflightDiagnostic('launch_blocked_or_timeout', 'LAUNCH_TIMEOUT', {
          title: 'tmux session could not be created',
          message: `Failed to create tmux session "${tmuxName}".`,
          remediation: 'Check the tmux server (`tmux ls`) and try again.',
          retryable: true
        })
      };
    }
  } catch (err) {
    _abandonStartupChannel(channel, `tmux error: ${err.message}`);
    return {
      session: null, primePrompt: null, ttydUrl: null, error: `tmux error: ${err.message}`,
      diagnostic: _preflightDiagnostic('launch_blocked_or_timeout', 'LAUNCH_TIMEOUT', {
        title: 'tmux error',
        message: `tmux error creating "${tmuxName}": ${err.message}`,
        remediation: 'Check the tmux server (`tmux ls`), Full Disk Access, and try again.',
        retryable: true
      })
    };
  }

  // Record the mode the engine will ACTUALLY run, not the one that was asked
  // for. `_buildLaunchCommand` drops a mode the engine cannot honor and falls
  // back to engine defaults; persisting the requested key here made the session
  // row — and every API and UI consumer reading it — assert a posture the
  // process was never launched with. An operator who picked Bypass on an engine
  // without one saw "Bypass" in the UI over an interactive agent, with only a
  // server log saying otherwise.
  // Judged against `launchProfile` — the same object `_buildLaunchCommand` read
  // to produce the argv above. They are the same object unless an orchestration
  // overlay is bound, and reading the mode from one while the args came from the
  // other is how "the recorded mode" and "the launched mode" drift apart again.
  const requestedMode = options.launchMode || launchProfile.defaultLaunchMode || null;
  const effectiveMode = requestedMode && !engines.honorsLaunchMode(launchProfile, requestedMode)
    ? (engines.honorsLaunchMode(launchProfile, 'default') ? 'default' : null)
    : requestedMode;

  serverPauses.step('session row');
  let session;
  try {
    session = store.sessions.start({
      projectId: project.id,
      engineId,
      tmuxSession: tmuxName,
      primePrompt: primeText,
      launchMode: effectiveMode,
      owner: options.owner || null,  // the signed-in TangleClaw user; null when no login is required
      launchBaseline: baseline,
      launchSequence: snapshot
    });
  } catch (err) {
    // The pane is running and no session row exists for it. Left alone it
    // would be an engine nobody can see, wrap or kill from the dashboard.
    _abandonStartupChannel(channel, 'session row not created');
    return _abandonUnboundLaunch(project, tmuxName, err);
  }
  started.channel = null;
  serverPauses.step('after create');
  if (requestedModel || requestedEffort) {
    // The admission resource enters `pending` here (its default, until the
    // deferred reconciliation below runs) and the requested-half receipt is
    // recorded with the session id that now exists — both PRR-A finding 1,
    // round 2 on PR #2757. The actual-half receipt
    // (`session.model-launch-verified`) is written later, by
    // `_verifyModelAfterLaunch` itself. `effort` rides the SAME call
    // (#2188 effort axis) — `setDesiredProfile`'s own shape already accepts
    // it (`lib/model-switch.js`'s boundary-switch path writes it too), so
    // the banner's "what is this session actually running" read
    // (`getDesiredProfile`) answers both axes from one record rather than
    // two that could disagree.
    profileReconciler.setDesiredProfile(`session:${session.id}`, { engine: baseEngineId, model: requestedModel, effort: requestedEffort });
    // (#2188, Architect A509-PR2974-R2-HOLD B4) The requested-half receipt
    // is a MODEL admission fact — `_modelAdmissionBlock` below reads it to
    // tell "a model verification is pending" from "nothing was ever
    // requested" — so it is written only when a model was actually
    // requested, never for an effort-only launch (Claude with an effort
    // selection and no model). Writing it unconditionally would leave an
    // effort-only session's admission gate waiting on a verification that
    // is never scheduled (below, also gated on `requestedModel` alone),
    // and which — correctly, since nothing here claims to confirm effort —
    // never writes the matching `session.model-launch-verified` row
    // either: the session would read `model-verification-pending` forever.
    if (requestedModel) {
      store.activity.log({
        projectId: project.id,
        sessionId: session.id,
        eventType: 'session.model-launch-requested',
        detail: { engine: baseEngineId, model: requestedModel, effort: requestedEffort, confirmedSelectableAtLaunch: true }
      });
    }
  }
  _attachStartupChannel(channel, session, engineId, born);
  if (overridden) _logOverriddenLaunch(overridden, { projectId: project.id, sessionId: session.id, launchRef: _overrideLaunchRef(launchId) });
  _rebindControl(project, session, launchId);
  syncControlHooks(project);

  // Which channel this launch's rule TEXT rode, derived ONCE and read by
  // everything that reports it: the log entry below, and the ledger row further
  // down. It is the same function `_collectPrimeSections` rendered from, so the
  // block that shipped and the row that records it cannot disagree.
  const rulesCarrier = resolveRulesCarrier({
    projConfig, engineProfile, pull: false, hasSequence: snapshot.applicability === 'applicable'
  });

  log.info('Session launched', {
    project: projectName, engine: engineId, session: session.id, launchMode: effectiveMode,
    // Whether the pane was given a native startup channel, and if not, why:
    // an unsupported launch keeps today's path, and the fire route's later
    // refusal points back at the recorded reason.
    startupControl: channel.command ? 'channel' : `none (${channel.reasonCode}: ${channel.reason})`,
    // Whether this session can pull its context, and why not when it cannot: a
    // launch that got no sequence is otherwise indistinguishable from one that
    // did until somebody runs `tc start`.
    launchSequence: snapshot.applicability,
    launchSequenceReason: snapshot.notApplicableReason || undefined,
    // Which channel this launch's rule TEXT actually rode. Recorded on the one
    // entry that fires per launch rather than as a line of its own, so nothing
    // has to re-derive the decision to report it: a project that asked for
    // `pull` and got `prime` reads that here, and it is otherwise
    // indistinguishable from a project that never set the setting.
    rulesCarrier
  });

  // Startup-rule delivery ledger (#595). The silent-prime and no-channel cases
  // are settled by now and recorded here; the tmux-paste case is recorded later
  // by _deferEngineInit, when the paste actually happens.
  const supportsPaste = Boolean(engineProfile.capabilities && engineProfile.capabilities.supportsPrimePrompt);
  const deliveryBase = {
    sessionId: session.id,
    projectId: project.id,
    engineId,
    kind: 'startup',
    ruleIds: startupRules.ruleIds,
    digest: startupRules.digest
  };
  // #1063 — clear any receipt token a PREVIOUS launch left, before deciding
  // this launch's outcome. Only the rules-hook success branch below writes one,
  // and it does so after this; every other path therefore leaves no token,
  // exhaustively, without a `clear` call of its own. Placed here rather than in
  // each branch because a token that outlives its launch points at another
  // session's row, and one branch forgetting its own clear is how that happens.
  rulesChannel.clearReceiptToken(project.path);

  const hasRules = startupRules.ruleIds.length > 0;
  if (!hasRules) {
    // Recorded rather than omitted: the row proves the launch path ran and had
    // nothing to send, which is what distinguishes an empty project from one
    // whose delivery never happened at all.
    _recordRuleDelivery({ ...deliveryBase, channel: 'none', outcome: 'no-rules' });
  } else if (!primeText) {
    _recordRuleDelivery({ ...deliveryBase, channel: 'none', outcome: 'skipped', skipReason: 'prime prompt disabled for this launch' });
  } else if (silentPrime) {
    // Rules ride their own hook now (#749), so the ledger must answer for THAT
    // channel. Keying the row on `primeFilePath` would report delivery of a
    // file that carries only a manifest — a row saying `delivered` while the
    // rules went nowhere, which is the exact failure this ledger exists to
    // detect and the one Direction 4 forbids.
    if (ruleShardError) {
      _recordRuleDelivery({
        ...deliveryBase, channel: 'rules-hook', outcome: 'skipped',
        skipReason: `failed to write rule shards: ${ruleShardError}`
      });
    } else if (ruleShards.length > 0) {
      // #1063 — `written`, not `delivered`. The shards are on disk; nothing has
      // yet shown that any engine read them. Recording `delivered` here is a
      // claim about the filesystem wearing the name of a claim about the
      // engine, and #759 is what that costs: every Claude SessionStart hook
      // failed across multiple sessions and two projects, every session booted
      // with no rules, and the ledger stayed clean throughout. The hook posts a
      // receipt when it actually runs (`POST /api/tc/rule-receipt`) and THAT
      // upgrades the row.
      const written = _recordRuleDelivery({ ...deliveryBase, channel: 'rules-hook', outcome: 'written' });
      // The token is what lets the hook name the row it is vouching for. No
      // token (record failed, or no API origin to post to) means the row simply
      // stays `written` — an honest unknown, which is the whole point; it must
      // never fall back to claiming delivery.
      const receiptApi = _apiOrigin();
      if (written && written.id && receiptApi) {
        rulesChannel.writeReceiptToken(project.path, { deliveryId: written.id, api: receiptApi });
      } else {
        log.warn('No rules-hook receipt token written — this delivery cannot be confirmed and will stay `written`', {
          project: project.name,
          reason: written && written.id ? 'no resolvable API origin for the hook to post to' : 'the delivery row was not recorded'
        });
      }
    } else {
      _recordRuleDelivery({
        ...deliveryBase, channel: 'rules-hook', outcome: 'skipped',
        skipReason: 'no rule shards were written for a project that has active rules'
      });
    }
  } else if (!supportsPaste) {
    _recordRuleDelivery({ ...deliveryBase, channel: 'none', outcome: 'skipped', skipReason: `engine ${engineId} declares no prime channel (supportsPrimePrompt is false)` });
  } else if (rulesCarrier === 'pull-pointer') {
    // The prime carried a POINTER, not the rules (#1584). Recording the paste
    // as a rule delivery would put the rule digest on a row saying `delivered`
    // for text that was never sent — the claim Direction §4 forbids, and the
    // one thing this ledger exists to catch. The skip is the honest row; the
    // sequence's own record answers whether the rules were read.
    _recordRuleDelivery({
      ...deliveryBase, channel: 'none', outcome: 'skipped',
      skipReason: store.RULES_SERVED_BY_LAUNCH_SEQUENCE
    });
  }

  // MED-2K9P Chunk 02 — auto-start the Medusa listener when the project opted
  // in (T1: under the pre-minted id the prime already carries).
  _maybeAutoStartMedusa(project, session, medusaWorkspaceId);

  // Defer preKeys and prime prompt injection to a background timer so the API
  // returns instantly and the frontend can navigate to the session page while
  // the engine boots. The user sees the terminal immediately instead of staring
  // at a frozen launch button for ~6s.
  // The effective mode, not the requested one — preKeys are resolved from it,
  // and an unhonored mode must not select a mode-level preKey set.
  // `null` for a pointer paste: the paste still happens (it carries the rest of
  // the prime), and it has nothing to say about rule delivery, so it must not
  // write a rules row at all — the launch recorded the honest one above.
  // `pasteOutcomeBase` carries the opposite half for exactly that case (#1597):
  // no `ruleIds`/`digest` to fabricate a claim about, just enough to key the
  // paste's own outcome to this session in `activity_log`.
  // #1635 — the kickoff context. A silently primed session is handed everything
  // it needs as hidden context and never asked anything, so it sits at an empty
  // prompt; `hasSequence` is what it would be asked to read.
  const pasteOutcomeBase = rulesCarrier === 'pull-pointer'
    ? { sessionId: session.id, projectId: project.id, engineId }
    : null;
  _deferEngineInit(tmuxName, projectName, engineId, engineProfile, primeText, effectiveMode, silentPrime,
    rulesCarrier === 'pull-pointer' ? null : deliveryBase,
    pasteOutcomeBase,
    { sessionId: session.id, projectId: project.id, hasSequence: snapshot.applicability === 'applicable', startupDelivery: snapshot.startupDelivery });

  // #1967/#2188 (PRR-A findings 1 and 2 on PR #2757): once the pane has had
  // time to boot, verify it actually picked up the requested model and
  // reconcile a mismatch through the Session Profile Reconciler, rather than
  // trusting that passing the right CLI argument means it took effect. This
  // is the "actual" half of the requested/actual receipt the pre-launch
  // validation above recorded the "requested" half of, and it is the
  // reconciler's one production call site. Scheduled only when a model was
  // actually requested; a project with no selection has nothing to verify.
  if (requestedModel) {
    // Through `module.exports`, not the bare identifier: a test stubs the
    // exported name to capture the call deterministically instead of waiting
    // on the real 6-second timer, and a bare reference here would resolve to
    // the original function regardless of what the test reassigned on the
    // export (`lib/sessions.js`'s own functions have no other seam for this).
    module.exports._scheduleModelReconciliation(tmuxName, session.id, project.id, baseEngineId, requestedModel, {
      startedAtMs: launchStartedAtMs, excludeSessionIds: launchExcludeSessionIds
    }, requestedEffort);
  }

  return {
    session,
    primePrompt: primeText,
    ttydUrl: '/terminal/',
    error: null,
    strandedUnchecked: strandedGate.unchecked || null,
    privateTempRoot: _privateTempRootSummary(tempRoot),
    ...(overridden ? { isolationOverride: _overrideAnswer(overridden) } : {}),
    // #2401: null when the project's folder looked healthy (or the check
    // was skipped via confirmFreshStart), same explicit-null convention as
    // strandedUnchecked above.
    pathHealthWarning: pathHealthWarning || null
  };
}

/**
 * In-flight launch claims, keyed by project name, SHARED across every
 * launch path that can leave a project with no active session row yet
 * while still genuinely mid-launch — originally {@link launchSessionAsync}
 * alone (#3216 R2 BLOCKING 2), now also the delegated synchronous WebUI
 * continuation (#3716 Round 6, Architect R-Gate BLOCKING 2) via
 * {@link claimLaunchInFlight}/{@link releaseLaunchInFlight}.
 * `store.sessions.getActive` alone cannot see a launch that has already
 * been accepted but has not yet created its session row — a saved WebUI
 * mode's own session row is created only after `launchWebuiSession`'s own
 * awaits (host/tunnel/health/bridge work) settle, exactly the same shape
 * of gap `launchSessionAsync`'s deferred call already had — so two
 * overlapping calls for the SAME project (whether both async, both
 * delegated WebUI, or one of each) would otherwise all read "nothing
 * active" and all proceed. Claimed synchronously before any awaited launch
 * work starts; released in that work's own `finally`, so a genuinely
 * failed/thrown launch still frees the name for a retry.
 * @type {Set<string>}
 */
const _asyncLaunchesInFlight = new Set();

/**
 * Claim the shared per-project in-flight launch slot (#3716 Round 6,
 * Architect R-Gate BLOCKING 2) — the same claim {@link launchSessionAsync}
 * uses, exposed for a caller (the delegated synchronous WebUI launch
 * continuation in `lib/routes/sessions.js`) that needs to hold it through
 * its OWN awaited work, outside this module. Release with
 * {@link releaseLaunchInFlight} in a `finally`, always, win or lose.
 * @param {string} projectName
 * @returns {boolean} True when claimed; false when another launch already holds it.
 */
function claimLaunchInFlight(projectName) {
  if (_asyncLaunchesInFlight.has(projectName)) return false;
  _asyncLaunchesInFlight.add(projectName);
  return true;
}

/**
 * Release a claim taken with {@link claimLaunchInFlight}. Idempotent:
 * releasing a name nothing holds is a no-op, never an error.
 * @param {string} projectName
 * @returns {void}
 */
function releaseLaunchInFlight(projectName) {
  _asyncLaunchesInFlight.delete(projectName);
}

/**
 * Non-blocking variant of {@link launchSession} (#3216 Pillar 2): answers
 * the admission checks a caller needs an IMMEDIATE, synchronous answer
 * for — the project exists, is not archived or stopped/held, has no
 * existing session row, and no OTHER async launch for it is already
 * in flight — then returns an accepted "starting" receipt and defers
 * the real launch (the slower tmux probe/spawn `launchSession` itself
 * does) to `setImmediate`, off this tick of the event loop. A caller
 * gets back in well under a millisecond either way.
 *
 * Deliberately does NOT replicate `launchSession`'s own tmux-probe-based
 * stale-session cleanup (an existing row whose tmux process already died
 * is cleaned up and the launch proceeds anyway) — that probe is itself
 * the kind of slow I/O this function exists to keep off the synchronous
 * admission path. A project whose last session row is merely stale reads
 * as "already active" here and is refused, where a synchronous
 * `launchSession` call would have cleaned it up and relaunched; the
 * deferred `launchSession` call this function schedules would make that
 * same distinction correctly were IT ever reached instead — this is a
 * narrower, honest admission check, not a silently wrong one.
 *
 * Never throws — a deferred failure (an exception `launchSession` itself
 * would otherwise return as a value) is logged, since by the time it
 * happens the caller has long since moved on from this call's own
 * return value and has nothing to hand it back to.
 * @param {string} projectName
 * @param {object} [options] - Forwarded verbatim to the deferred `launchSession` call.
 * @param {(result: object) => void} [onDeferredResult] - Called with the
 *   deferred `launchSession` call's own return value (or `{error}` if it
 *   threw) once it settles — e.g. so a caller can complete a `result.webui
 *   === true` continuation (#3216 R2, the WebUI gap) the same way the
 *   synchronous path already does. Never awaited; errors it throws are logged.
 * @returns {{accepted: boolean, async?: boolean, status?: string,
 *   project?: string, requestedAt?: string, session: null,
 *   primePrompt: null, ttydUrl: null, error?: string, code?: string,
 *   diagnostic?: object}}
 */
function launchSessionAsync(projectName, options = {}, onDeferredResult) {
  const project = store.projects.getByName(projectName);
  if (!project) {
    return {
      accepted: false, session: null, primePrompt: null, ttydUrl: null,
      error: `Project "${projectName}" not found`,
      diagnostic: _preflightDiagnostic('workspace_missing', 'WORKSPACE_MISSING', {
        title: 'Project not found',
        message: `Project "${projectName}" is not registered with TangleClaw.`,
        remediation: 'Check the project name, or add it from the Fleet overview.'
      })
    };
  }
  if (project.archived) {
    return {
      accepted: false, session: null, primePrompt: null, ttydUrl: null,
      error: `Project "${projectName}" is archived — unarchive it first`
    };
  }
  const stopRefusal = _stoppedLaunchRefusal(project);
  if (stopRefusal) return Object.assign({ accepted: false }, stopRefusal);
  const existing = store.sessions.getActive(project.id);
  if (existing) {
    return {
      accepted: false, session: null, primePrompt: null, ttydUrl: null,
      error: `Session already active for "${projectName}"`
    };
  }
  if (_asyncLaunchesInFlight.has(projectName)) {
    return {
      accepted: false, session: null, primePrompt: null, ttydUrl: null,
      error: 'Session is already starting for this project', code: 'ALREADY_STARTING'
    };
  }
  _asyncLaunchesInFlight.add(projectName);
  const requestedAt = new Date().toISOString();
  setImmediate(async () => {
    // #3216 R4: the claim is held through `onDeferredResult` settling, not
    // just through `launchSession` returning — PRR-A R3's own finding. A
    // `result.webui === true` outcome's REAL completion is
    // `launchWebuiSession`'s own promise, which `onDeferredResult` (the
    // route's own continuation) returns; releasing the claim before THAT
    // settles left a window where a second call for the same project
    // could be accepted while the first's WebUI session was still being
    // set up. One shared `finally` around both steps.
    try {
      let result = null;
      try {
        // #3216: for a model-override launch, `launchSession`'s own
        // synchronous `snapshotExistingSessionIds` scan is resolved here
        // instead, via the yielding async variant, so a long session history
        // never blocks this tick solid; `launchSession` uses this value as-is
        // (`options._precomputedExcludeSessionIds`) rather than
        // re-deriving it. `_resolveBaseEngineId` is the SAME function
        // `launchSession` itself calls for `baseEngineId` — one
        // definition, so this can never resolve a different engine than
        // the launch it is precomputing for actually uses.
        //
        // `options.model` is an approximation of `launchSession`'s own
        // (richer) `requestedModel`, which can ALSO come from the
        // project's stored config when no explicit override is given —
        // deliberately: this never needs to be exact, only safe. Missing
        // a case here (a stored-but-not-overridden model) just falls
        // through to `launchSession`'s own synchronous scan, unchanged
        // from before this fix; it can never skip a scan `requestedModel`
        // actually needs, since `launchSession`'s own gate is untouched.
        const launchOptions = options.model
          ? Object.assign({}, options, {
            _precomputedExcludeSessionIds: await profileReconciler.snapshotExistingSessionIdsAsync(
              project.path, _resolveBaseEngineId(project, options)
            )
          })
          : options;
        // #3725 R5 (PRR-A BLOCKING 1): the yielding snapshot above opens a
        // second async window after the route's post-warmup target check. A
        // target rotation that starts during that wait must fence the actual
        // deferred admission too, immediately before launchSession executes.
        const targetEpochRefusal = coordinatorRotation.targetLaunchGate(project.id);
        if (targetEpochRefusal) {
          result = {
            ...targetEpochRefusal.body,
            status: targetEpochRefusal.status,
            session: null,
            primePrompt: null,
            ttydUrl: null
          };
        } else {
          // #3716 Round 7: this call already owns the shared in-flight claim
          // (taken above, before this deferred tick ever ran) -- see the
          // comment on that check inside `launchSession` itself.
          result = await launchSession(projectName, Object.assign({}, launchOptions, { _claimOwnedByCaller: true }), {
            recheck: () => {
              const refusal = coordinatorRotation.targetLaunchGate(project.id);
              return refusal ? { code: refusal.body.code, error: refusal.body.error } : null;
            }
          });
        }
      } catch (err) {
        log.error('Deferred async session launch threw', { project: projectName, error: err.message });
        result = { error: err.message };
      }
      if (typeof onDeferredResult === 'function') {
        try {
          await onDeferredResult(result);
        // prawduct:allow prawduct/broad-except -- a caller's own continuation throwing must not escape this deferred tick uncaught
        } catch (err) {
          log.error('launchSessionAsync\'s onDeferredResult threw', { project: projectName, error: err.message });
        }
      }
    } finally {
      _asyncLaunchesInFlight.delete(projectName);
    }
  });
  return {
    accepted: true, async: true, status: 'starting', project: projectName, requestedAt,
    session: null, primePrompt: null, ttydUrl: null
  };
}

/**
 * What changed in the governing text between the previous session's handoff and
 * this launch (car 21.10, §2.4 step 3), plus the live governing-text manifest
 * this launch read to answer that — frozen alongside the drift (#2191) so a
 * LATER check can ask "did anything change since THIS launch attested" without
 * re-deriving what "attested" meant from the handoff-vs-launch comparison.
 *
 * Never throws, and never answers a failure with the same value as "there was
 * nothing to compare". A first launch legitimately has no handoff; a launch
 * whose handoff was corrupt, or whose own computation threw, DID try and
 * failed, and an agent handed an identical blank in both cases cannot tell a
 * clean slate from a measurement that was attempted and lost.
 * @param {object} project - Project record
 * @param {object} [preflightResult] - From `launchPreflight.evaluate`; carries the handoff manifest
 * @returns {{drift: object|null, attestedManifest: object|null}} `drift` is
 *   `{unavailable: reason}` when it could not be computed, or null when there
 *   was genuinely nothing to compare against. `attestedManifest` is the live
 *   manifest this launch read, regardless of whether a handoff existed to
 *   diff it against — null only when that live read itself failed.
 */
function _launchRuleDrift(project, preflightResult) {
  let attestedManifest = null;
  let manifestError = null;
  try {
    attestedManifest = launchSequence.manifestFingerprints(project);
  // prawduct:allow prawduct/broad-except -- a manifest read must not fail the launch; the gap is
  // recorded as null, the same treatment `buildSourceManifest`'s own shared-doc read gets
  } catch (err) {
    manifestError = err;
    log.warn('Live governing-text manifest unreadable for this launch', {
      project: project && project.name, error: err.message
    });
  }
  if (!preflightResult) return { drift: null, attestedManifest };
  const before = preflightResult.handoffManifest;
  if (!before) {
    // The preflight says WHY it has no manifest. A document that could not be
    // read is a failed measurement and says so; a project with no handoff at
    // all has nothing to say and renders no section.
    const reason = preflightResult.handoffManifestUnavailable;
    return { drift: reason ? { unavailable: reason } : null, attestedManifest };
  }
  // The live read itself failed: there is no `attestedManifest` to diff with,
  // and answering with a clean `hasDrift: false` would be exactly the failure
  // this function's whole contract exists to avoid — a failed measurement
  // reading identically to a comparison that found nothing.
  if (manifestError) {
    return { drift: { unavailable: `this launch could not compare them (${manifestError.message})` }, attestedManifest: null };
  }
  try {
    const drift = ruleDriftOf.diffRuleManifests(before, attestedManifest);
    return { drift, attestedManifest };
  // prawduct:allow prawduct/broad-except -- drift is advisory context; a launch must not fail on it
  } catch (err) {
    log.warn('Rule drift could not be computed for this launch', {
      project: project && project.name, error: err.message
    });
    return { drift: { unavailable: `this launch could not compare them (${err.message})` }, attestedManifest };
  }
}

/**
 * The recovery mode this launch freezes, from the operator's decision in the
 * store, the project's file, and whether advisory is the default on this
 * install right now.
 *
 * A launch must not fail on the store read, and it must not get looser
 * because of it either. With the decision unreadable the file cannot be
 * trusted to speak for the operator (it may say `advisory` under a pin), so
 * the launch takes `operator`, the blocking side, the same way an unrecognised
 * value does.
 *
 * The store and the login gate are each read exactly once per call. Both can
 * change at any moment (an operator's PATCH, a login switched on or off), and
 * the frozen mode, the warning and the notice claim must all come from one
 * answer.
 * @param {object} project - Project record
 * @param {object|null} projConfig - The project's config
 * @returns {{mode: 'operator'|'advisory', source: string, gateState: (string|null), warning?: string, discrepancy?: string}}
 */
function _resolveLaunchRecoveryMode(project, projConfig) {
  const gate = recoveryDefault.gateAnswer();
  let decision;
  try {
    decision = store.projectRecoveryState.get(project.id);
  // prawduct:allow prawduct/broad-except -- a launch must survive an unreadable recovery-state row
  } catch (err) {
    return {
      mode: 'operator',
      source: 'unreadable',
      gateState: gate.gateState,
      warning: `the operator's recovery-mode decision could not be read (${err.message}); recovery stays operator-cleared for this launch`
    };
  }
  // #1982 — routed through the operator-authority audit module's own
  // resolution rather than calling `projectConfig.resolveRecoveryMode`
  // directly: that module delegates `launchSequence.recoveryMode` straight
  // through to the SAME function (zero schema duplication, by its own
  // design), so this is one resolver either way — now the one every
  // `OPERATOR_PINNED` consumer shares, not a second parallel call site that
  // could drift from it.
  const resolved = projectAuthoritySettings.resolveProjectAuthoritySettings(
    projConfig, decision, { advisoryDefault: gate.advisoryDefault }
  )['launchSequence.recoveryMode'];
  return {
    mode: resolved.value,
    source: resolved.source,
    ...(resolved.warning ? { warning: resolved.warning } : {}),
    ...(resolved.discrepancy ? { discrepancy: resolved.discrepancy } : {}),
    gateState: gate.gateState
  };
}

/**
 * Build the launch snapshot, degrading to a not-applicable sequence when the
 * steps cannot be rendered. A launch never fails on this: the prime still goes
 * out, and `tc start next` answers with the reason instead of a sequence.
 * @param {string} launchId - The minted launch id
 * @param {object} project - Project record
 * @param {object} engineProfile - Engine profile
 * @param {{applicable: boolean, reason: string|null}} applicability - Whether this launch has a sequence
 * @param {{rules: object[]}} startupRules - The rules the prime was built from
 * @param {object} primeOptions - The options the prime was rendered with
 * @param {object} [preflightResult] - From `launchPreflight.evaluate`; the verdict step 3 states
 * @param {object|null} [projConfig] - The project's config, for the recovery mode this launch freezes
 * @returns {object} The `launchSequence` argument of `store.sessions.start`
 */
function _buildLaunchSnapshot(launchId, project, engineProfile, applicability, startupRules, primeOptions, preflightResult, projConfig, fleetHealth = null) {
  const rules = startupRules.rules || [];
  // Resolved once, here, and frozen into the record below: a launch plays by the
  // mode it was told at step 1, and a setting edited mid-launch must not decide
  // the gate a pane is already standing at.
  // The operator's decision is the second input, and unlike the file it can
  // change at any moment (a PATCH lands whenever the operator sends one). It is
  // read exactly once, here, and the answer below is what every later line of
  // this launch uses: a second read between here and the freeze could freeze a
  // mode the warning and the notice claim were not decided from.
  const recovery = _resolveLaunchRecoveryMode(project, projConfig);
  // Named at the freeze, not only on the warning/discrepancy paths below: an
  // operator asking "why was this launch held" needs the gate state the mode
  // was resolved against, which neither the frozen mode nor its source alone
  // can answer (#2150).
  log.info('Launch recovery mode frozen', {
    project: project.name, mode: recovery.mode, source: recovery.source, gateState: recovery.gateState
  });
  if (recovery.warning) {
    log.warn('Project config falls back for the recovery mode', { project: project.name, warning: recovery.warning });
  }
  if (recovery.discrepancy) {
    log.warn('project.json disagrees with the recovery mode this launch uses', {
      project: project.name, mode: recovery.mode, source: recovery.source, discrepancy: recovery.discrepancy
    });
  }
  // The ordinary handoff preflight stores its verdict, predicates, and the
  // evidence the predicates depend on. Fleet health additionally stores its
  // structured per-lane evidence: it is the Operator's reviewable basis for
  // the gate and must remain frozen with the page and READY requirement.
  const preflight = _storedPreflight(preflightResult, fleetHealth);
  // #3731: Fleet Health changes whether reconciliation is required, not the
  // recovery mode the project selected. Advisory mode serves the task behind
  // the frozen warning and requires written reconciliation at READY; operator
  // mode still withholds it until the operator clears the launch.
  const effectiveRecoveryMode = recovery.mode;
  // Computed once, here, and frozen into the snapshot below. The step-3 text and
  // the READY gate must state the SAME drift: recomputing at attest time would
  // let a rule edited between render and READY produce a requirement the agent
  // was never shown, which is the opposite of what a reconciliation is for.
  const { drift: ruleDrift, attestedManifest } = _launchRuleDrift(project, preflightResult);
  try {
    const rendered = applicability.applicable
      ? renderLaunchSteps(project, engineProfile, {
        ...primeOptions, preflight, ruleDrift,
        fleetHealth,
        handoffMethodology: (preflightResult && preflightResult.handoffMethodology) || null
      })
      : null;
    // The launch-time-only inputs, recorded with the snapshot so a rule change
    // mid-launch re-renders the same steps rather than a version missing the
    // facts only the launch had. `startupRules` is deliberately NOT among them:
    // a revision exists precisely because the rules changed, so it reads them
    // afresh (Train 21 §2.2).
    const renderContext = {
      medusaWorkspaceId: primeOptions.medusaWorkspaceId || null,
      continuityMode: primeOptions.continuityMode || null,
      operatorHost: primeOptions.operatorHost || null,
      healReport: primeOptions.healReport || null,
      // #1675 — the publication the Resume was drawn from, so a revision
      // re-renders the same one and the manifest can name what was consumed.
      handoffResume: primeOptions.handoffResume || null,
      // #1738 — carried so a revision re-renders the same reattach directive.
      handoffMethodology: (preflightResult && preflightResult.handoffMethodology) || null
    };
    const snapshot = launchSequence.buildSnapshot({
      launchId, project, engineProfile, applicability, rendered, rules, preflight,
      recoveryMode: effectiveRecoveryMode, renderContext, ruleDrift, attestedManifest
    });
    // The first launch that resolves the inherited mode claims the project's
    // once-only notice, in the transaction that inserts this launch. Asked for
    // only by a launch that has steps: the notice belongs to a task step, and a
    // launch with none would spend the claim on a page nobody is served.
    return { ...snapshot, claimInheritedNotice: recovery.source === 'inherited' && applicability.applicable === true };
  // prawduct:allow prawduct/broad-except -- a launch must survive a failure to render its launch steps
  } catch (err) {
    log.warn('Launch steps could not be built — the session launches without a sequence', {
      project: project.name, error: err.message
    });
    return {
      launchId,
      pageBudget: launchSequence.MIN_PAGE_BUDGET,
      applicability: 'not-applicable',
      notApplicableReason: `the launch steps could not be built (${err.message})`,
      // The verdict stands even though the steps could not be rendered: it was
      // decided before this, and downgrading it to `not-evaluated` here would
      // discard a real answer and report that nothing was checked.
      preflight,
      // `none`, whatever the verdict said. This launch has no steps, so there is
      // nothing to withhold and it can never attest — `_serve` and `ready` both
      // refuse it with SEQUENCE_NOT_APPLICABLE first. Recording `required` would
      // be a demand no gate enforces and no panel renders, and the clear route
      // would then write a clearance for a launch that gated nothing. The
      // verdict above is where the handoff's soundness is recorded.
      recovery: 'none',
      recoveryMode: recovery.mode,
      sourceManifest: { error: err.message },
      steps: []
    };
  }
}

/**
 * The preflight fields a launch record keeps.
 *
 * Both predicates are stored, and `requiresRecovery` is the one that MUST be.
 * It is not a function of the verdict: `needsRecovery` reads
 * `evidence.worktreeDirty` for `workspace-unavailable`, because a vanished
 * worktree that was measured clean has nothing to recover while one whose
 * dirtiness was never measured does. A later reader given only the verdict
 * would recompute it as `false` for the unmeasured case — the unsafe direction,
 * and precisely the flattening this car had to fix one layer down.
 * `requiresReconciliation` is stored for the adjacent reason: the demand must
 * describe the verdict this launch's step 3 actually stated, not one a rebuilt
 * result would classify differently.
 *
 * `worktreeDirty` rides along so the recovery answer stays auditable — a stored
 * boolean nobody can check against its input is a claim, not a record.
 * Fleet-health evidence is retained as a full launch-time snapshot because it
 * is the per-lane evidence the Operator reviews before clearing the gate.
 *
 * @param {object} [result] - From `launchPreflight.evaluate`
 * @returns {{verdict: string, reason: string, requiresRecovery: boolean, requiresReconciliation: boolean, worktreeDirty: (boolean|null), evaluationFailed: boolean, evaluationMissing: boolean, fleetHealth: (object|null)}}
 */
function _storedPreflight(result, fleetHealth = null) {
  // Absent or malformed is MISSING EVIDENCE, and that constant owes recovery.
  // An applicable launch owes the check, so nothing arriving here cannot read
  // as nothing being wrong.
  //
  // This is the site production actually reaches — every launch routes its
  // evaluation through here before a snapshot is built — so the log belongs
  // HERE, not only at the snapshot boundary. A recovery demand whose cause is
  // recorded nowhere sends its reader looking for an entry that does not exist.
  if (!PREFLIGHT_MODULE.isUsableResult(result)) {
    log.warn('No usable preflight result to store for this launch — recording missing evidence, which owes recovery (this does not establish that none was produced)', {
      received: result === undefined ? 'nothing' : (result === null ? 'null' : typeof result)
    });
    const fleetRequiresReconciliation = launchPreflightDecision.needsFleetReconciliation(fleetHealth);
    return {
      ...launchSequence.PREFLIGHT_NOT_EVALUATED,
      reason: fleetRequiresReconciliation
        ? `${launchSequence.PREFLIGHT_NOT_EVALUATED.reason} | ${((fleetHealth && fleetHealth.reasons) || []).join('; ')}`
        : launchSequence.PREFLIGHT_NOT_EVALUATED.reason,
      requiresRecovery: launchSequence.PREFLIGHT_NOT_EVALUATED.requiresRecovery || fleetRequiresReconciliation,
      requiresReconciliation: launchSequence.PREFLIGHT_NOT_EVALUATED.requiresReconciliation || fleetRequiresReconciliation,
      fleetHealth: fleetHealth || null
    };
  }
  const evidence = result.evidence || {};
  const fleetRequiresReconciliation = launchPreflightDecision.needsFleetReconciliation(fleetHealth);
  const fleetReason = fleetRequiresReconciliation ? (fleetHealth.reasons || []).join('; ') : null;
  return {
    verdict: result.verdict,
    reason: [result.reason, fleetReason].filter(Boolean).join(' | '),
    requiresRecovery: result.requiresRecovery === true || fleetRequiresReconciliation,
    requiresReconciliation: result.requiresReconciliation === true || fleetRequiresReconciliation,
    fleetHealth: fleetHealth || null,
    worktreeDirty: evidence.worktreeDirty === undefined ? null : evidence.worktreeDirty,
    // Provenance survives storage, and therefore survives a clearance. A
    // clearance is permission to proceed under the configured policy — it does
    // not turn a failed or absent evaluation into a successful one, so the row
    // must still say which of the two it was after READY.
    evaluationFailed: result.evaluationFailed === true,
    evaluationMissing: result.evaluationMissing === true
  };
}

/**
 * The environment a launched pane runs in, and that a native startup channel's
 * server inherits (#1825 B3).
 *
 * Ambient-awareness floor (Chunk 02): every launched pane gets `tc` on PATH
 * plus the identity env the CLI needs — the one substrate every engine
 * shares is a shell, so a new engine works on day one with no adapter and no
 * context filename to guess. Engine-profile env wins on a key collision:
 * a profile that deliberately sets one of these is making a decision, and
 * the floor must not silently override it. The env prepend alone is NOT the
 * whole floor: rc processing (macOS path_helper + user rc) rebuilds PATH
 * before the launch command runs and drops it — the risk Chunk 02 accepted,
 * which then fired fleet-wide (#1140). `_withPathFloor` re-asserts the
 * prepend inside the command body, after rc files; this env entry stays as
 * the floor for shells that don't clobber and for bare interactive panes.
 *
 * `TANGLECLAW_API` is omitted, never faked: an unresolvable origin must not
 * become a sentence-shaped URL in the pane — `tc` reports a missing
 * TANGLECLAW_API loudly, which is the honest failure. The session id does not
 * exist yet (the row is written after tmux starts), and a running process
 * never sees a later env change, so the launch id is what `tc start` presents;
 * the server resolves it once the row is bound.
 *
 * `TANGLECLAW_HOME` is the opposite case (#4010): always given, and empty when
 * this install has no override, because a pane that is not told inherits the one
 * in tmux's global environment, which may be another install's.
 *
 * The engine's private temp root (#1904) sits between the two: above the floor,
 * below the profile, so an operator who names the variable in `launch.env` keeps
 * it.
 *
 * @param {object} project - The project.
 * @param {object} launchProfile - The profile the launch command was built from.
 * @param {string} launchId - This launch's id.
 * @param {string|null} medusaWorkspaceId - The pre-minted switchboard id, when the project opted in.
 * @param {Object<string, string>} [tempRootEnv] - From `_privateTempRoot`; empty when none applies.
 * @returns {Object<string, string>} The environment entries, profile env layered last.
 */

/**
 * The directory holding the `gh` merge-role-guard PATH wrapper (#2866,
 * #2601 Slice 2) — written fresh on every call, so an upgrade of
 * `lib/merge-role-guard.js` reaches every pane on its next launch with
 * nothing to migrate. Never fails a launch: a write failure is logged and
 * answered with `null`, which both call sites below treat as "no wrapper
 * this time" rather than a broken `PATH` entry (same posture
 * `_privateTempRoot` already takes for its own best-effort provisioning).
 * @returns {string|null}
 */
function _mergeRoleGuardWrapperDir() {
  try {
    const dir = path.join(store._getBasePath(), 'merge-role-guard-wrapper');
    mergeRoleGuard.createRoleGuardWrapperScripts(dir, _apiOrigin());
    return dir;
  } catch (err) {
    log.warn('merge-role-guard PATH wrapper not written for this launch — gh pr merge is not mechanically blocked in this pane', { error: err.message });
    return null;
  }
}

function _paneEnvironment(project, launchProfile, launchId, medusaWorkspaceId, tempRootEnv = {}) {
  const guardDir = _mergeRoleGuardWrapperDir();
  const ambientEnv = {
    PATH: `${path.join(__dirname, '..', 'bin')}:${guardDir ? `${guardDir}:` : ''}${process.env.PATH || ''}`,
    TANGLECLAW_PROJECT_ID: String(project.id),
    ...tangleclawHome.paneEnv()
  };
  const apiOrigin = _apiOrigin();
  if (apiOrigin) ambientEnv.TANGLECLAW_API = apiOrigin;
  if (medusaWorkspaceId) ambientEnv.TANGLECLAW_WORKSPACE_ID = medusaWorkspaceId;
  ambientEnv.TANGLECLAW_LAUNCH_ID = launchId;
  return { ...ambientEnv, ...tempRootEnv, ...(launchProfile.launch ? launchProfile.launch.env : {}) };
}

/**
 * The private temp root an engine's native sockets get for this launch (#1904).
 *
 * Claude binds its cross-session socket under `/tmp` unless it is handed a
 * directory, and it rightly refuses a `/tmp` that lacks the sticky bit, which
 * switches native messaging off in every pane. `lib/engine-temp-root.js`
 * provisions and vets a `0700` root under the store's base directory instead.
 * The store's LIVE base, not the derived one: a test that relocates the store
 * must not create directories in the operator's real home.
 *
 * Never fails the launch. A root that could not be vetted is left out of the
 * env and logged with the failing path and the hand-run fix; the engine's own
 * default is judged too, so the log says whether messaging will work anyway.
 * @param {string} engineId - Engine id.
 * @param {object} launchProfile - The profile the launch runs.
 * @param {string} label - What to name in the log (a project, or the Master).
 * @returns {object} The `engineTempRoot.resolve` result; `env` is always an object.
 */
function _privateTempRoot(engineId, launchProfile, label) {
  const result = engineTempRoot.resolve({ engineId, profile: launchProfile, baseDir: store._getBasePath() });
  if (result.state === 'refused') {
    const fallback = result.defaultRoot;
    log.warn('Engine private temp root refused; the engine falls back to its default socket location', {
      target: label,
      engine: engineId,
      refusedPath: result.failure.path,
      problem: result.failure.problem,
      remediation: result.remediation,
      defaultRoot: fallback ? fallback.path : null,
      defaultRootUsable: fallback ? fallback.failure === null : null,
      defaultRootRemediation: fallback ? fallback.remediation : null
    });
  }
  return result;
}

/**
 * The caller-facing account of `_privateTempRoot`, without internals.
 * @param {object} result - From `_privateTempRoot`.
 * @returns {object|null} `{state, dir?, refusedPath?, problem?, remediation?, defaultRoot?}`, or null
 *   when the engine declares no root.
 */
function _privateTempRootSummary(result) {
  if (result.state === 'not-declared') return null;
  if (result.state === 'applied') return { state: 'applied', dir: result.dir };
  if (result.state === 'operator-set') return { state: 'operator-set', source: result.source };
  const fallback = result.defaultRoot;
  return {
    state: 'refused',
    refusedPath: result.failure.path,
    problem: result.failure.problem,
    remediation: result.remediation,
    defaultRoot: fallback
      ? { path: fallback.path, usable: fallback.failure === null, remediation: fallback.remediation }
      : null
  };
}

/**
 * Start the engine's native startup channel for a launch, when its profile
 * names a registered adapter on a verified version (#1825 B2). Returns the
 * pane command to run, or the reason no channel was started. Never throws.
 * @param {string} engineId - Engine id.
 * @param {object} project - The project.
 * @param {object} engineProfile - The launch profile.
 * @param {string} launchCmd - The command `_buildLaunchCommand` produced.
 * @param {string|null} enginePath - The resolved engine executable this launch runs; the adapter probes exactly that binary.
 * @param {Object<string, string>} [env] - The pane's environment entries, which the channel's server inherits too (B3).
 * @returns {Generator<object, {command: (string|null), handle: (object|null), adapter: (object|null), reasonCode: (string|null), reason: (string|null), probe: (object|null)}, *>}
 *   `probe` is the version probe this launch made of its executable, if it made one, for the launch to hand on instead of asking again.
 */
function* _prepareStartupChannel(engineId, project, engineProfile, launchCmd, enginePath, env = {}, waiting = null) {
  let probe = null;
  const none = (reasonCode, reason, adapterName = null) => ({ command: null, handle: null, adapter: null, adapterName, reasonCode, reason, probe });
  if (typeof launchCmd !== 'string' || launchCmd === '') return none('engine_declares_none', 'no launch command');
  serverPauses.step('channel version');
  const askedAt = performance.now();
  let resolved;
  try {
    resolved = yield {
      blocking: () => startupControl.resolveForLaunch(engineId, engines.resolveProfile, undefined, { enginePath }),
      awaiting: () => startupControl.resolveForLaunchAwaiting(engineId, engines.resolveProfile, undefined, { enginePath })
    };
  // prawduct:allow prawduct/broad-except -- a capability read must never fail a launch; the pane launches on today's path
  } catch (err) {
    return none('engine_profile_unreadable', err.message);
  }
  probe = resolved.probe || null;
  // Not an answer about this version: another launch is having it checked, and the way without a channel would tell the user to install another.
  if (resolved.compatibility && resolved.compatibility.busy) return { ...none('compatibility_check_running', resolved.compatibility.reason), busy: true };
  if (!resolved.supported) return none(resolved.reasonCode, resolved.reason, resolved.block ? resolved.block.adapter : null);
  serverPauses.step('channel start');
  let prepared;
  const launch = {
    project, engineProfile, launchCmd, enginePath, env, probe, compatibilityReceipt: resolved.compatibilityReceipt || null,
    versionMs: Math.round(performance.now() - askedAt)
  };
  if (waiting) launch.stopped = () => waiting.stopped !== null;
  try {
    prepared = yield {
      blocking: () => resolved.adapter.prepareLaunch(launch),
      awaiting: resolved.adapter.prepareLaunchAwaiting && (() => resolved.adapter.prepareLaunchAwaiting(launch))
    };
  // prawduct:allow prawduct/broad-except -- an adapter fault is recorded as no channel, never thrown over the launch
  } catch (err) {
    prepared = { ok: false, reasonCode: 'channel_unavailable', reason: err.message };
  }
  if (!prepared || !prepared.ok) {
    if (waiting && waiting.stopped) return none('launch_stopped', 'the launch was stopped');
    log.warn('startupControl channel not started; launching on the legacy path', {
      project: project.name, engine: engineId, reason: prepared ? prepared.reason : 'no answer from the adapter'
    });
    return none(prepared && prepared.reasonCode ? prepared.reasonCode : 'channel_unavailable', prepared ? prepared.reason : 'no answer from the adapter', resolved.block.adapter);
  }
  return { command: prepared.command, handle: prepared.handle, adapter: resolved.adapter, adapterName: resolved.block.adapter, reasonCode: null, reason: null, probe };
}

/**
 * Ask the engine adapters for a legacy launch command that is isolated from
 * any background process the engine shares between sessions, built on the
 * exact executable this launch runs. The adapter is found by what the launch
 * runs, not by the profile's capability block, so a profile without that
 * block is still asked.
 *
 * `command` is null when the engine has such a hazard and no isolated command
 * can be built for this executable; `probe` then carries what was measured, so
 * the judgment that follows can say why. Null overall means no adapter claims
 * this launch, and the engine's own command stands.
 * @param {string} engineId - Engine id.
 * @param {string} launchCmd - The command `_buildLaunchCommand` produced.
 * @param {object} engineProfile - The launch profile (its `launch.shellCommand` opens `launchCmd`).
 * @param {string|null} enginePath - The resolved executable this launch runs.
 * @param {Object<string, object>} [adapters] - Registry (a test seam).
 * @param {object|null} [probe] - The version probe this launch already made, so the adapter does not ask the executable again; absent, the adapter asks.
 * @returns {{command: (string|null), probe: (object|null), adapterName: string, fault?: boolean}|null} `fault` when the adapter threw.
 */
function _isolatedLegacyLaunch(engineId, launchCmd, engineProfile, enginePath, adapters = startupControl.ADAPTERS, probe = null) {
  return runBlocking(_isolatedLegacySteps(engineId, launchCmd, engineProfile, enginePath, adapters, probe));
}

/**
 * The steps of {@link _isolatedLegacyLaunch}.
 * @param {string} engineId - As for `_isolatedLegacyLaunch`, like the rest.
 * @param {string} launchCmd
 * @param {object} engineProfile
 * @param {string|null} enginePath
 * @param {Object<string, object>} adapters
 * @param {object|null} probe
 * @returns {Generator<object, object, *>} Returns what `_isolatedLegacyLaunch` does.
 */
function* _isolatedLegacySteps(engineId, launchCmd, engineProfile, enginePath, adapters, probe) {
  const shell = engineProfile && engineProfile.launch ? engineProfile.launch.shellCommand : null;
  const identifiedAs = _engineNeedingIsolation(engineId, engineProfile, enginePath, launchCmd);
  for (const name of Object.keys(adapters)) {
    const adapter = adapters[name];
    if (!adapter || typeof adapter.isolateLaunch !== 'function') continue;
    try {
      const asked = { engineId, launchCmd, shell, enginePath, identifiedAs, probe };
      const built = yield {
        blocking: () => adapter.isolateLaunch(asked),
        awaiting: adapter.isolateLaunchAwaiting && (() => adapter.isolateLaunchAwaiting(asked))
      };
      if (built && built.applies) return { command: built.command || null, probe: built.probe || null, adapterName: name };
    // prawduct:allow prawduct/broad-except -- an adapter fault builds no command; the judgment that follows then refuses the launch
    } catch (err) {
      log.warn('An engine adapter could not build an isolated launch command', { adapter: name, engine: engineId, error: err.message });
      return { command: null, probe: null, adapterName: name, fault: true };
    }
  }
  return null;
}

/** Engine executables known to share a background process between sessions. A launch of one starts only when a registered adapter judges it. */
const ENGINES_NEEDING_ISOLATION = Object.freeze(['codex']);

/**
 * Name the engine that makes this launch need an isolation judgment, or null.
 * Any one sign is enough, and each is read independently of the adapter
 * registry, so a launch that plainly runs such an engine is recognised when
 * its adapter is missing: the engine id, the profile's id, launch command or
 * detection target, the resolved executable, or the command's first word.
 * @param {string} engineId - Engine id.
 * @param {object|null} engineProfile - The launch profile.
 * @param {string|null} enginePath - The resolved executable this launch runs.
 * @param {string} command - The engine command about to run.
 * @returns {string|null}
 */
function _engineNeedingIsolation(engineId, engineProfile, enginePath, command) {
  const profile = engineProfile || {};
  const first = (text) => (typeof text === 'string' ? text.trim().split(/\s+/)[0] || '' : '').replace(/^'|'$/g, '');
  const signs = [
    engineId,
    profile.id,
    profile.detection ? profile.detection.target : null,
    path.basename(first(profile.launch ? profile.launch.shellCommand : null)),
    typeof enginePath === 'string' ? path.basename(enginePath) : null,
    path.basename(first(command))
  ];
  return ENGINES_NEEDING_ISOLATION.find((name) => signs.includes(name)) || null;
}

/**
 * Decide whether a launch's executable may be run at all, before the launch
 * runs anything: asked ahead of the native channel's server and of every
 * version probe, each of which executes the resolved path. An engine with no
 * known shared background process is admitted without a check. One that has
 * it is admitted only by a registered adapter; a missing or disclaiming
 * adapter, or one that throws, is a refusal, as in `_judgeLaunchIsolation`.
 * @param {string} engineId - Engine id.
 * @param {object} input
 * @param {string} input.command - The launch command as first built.
 * @param {string|null} input.enginePath - The resolved executable this launch runs.
 * @param {object|null} [input.engineProfile] - The launch profile, which identifies the engine.
 * @param {Object<string, object>} [adapters] - Registry (a test seam).
 * @returns {{allowed: true} | {allowed: false, reasonCode: string, reason: string, recovery: string, adapterName: (string|null)}}
 */
function _admitEngineExecutable(engineId, input, adapters = startupControl.ADAPTERS) {
  const { engineProfile, command, enginePath } = input || {};
  const needs = _engineNeedingIsolation(engineId, engineProfile, enginePath, command);
  if (!needs) return { allowed: true };
  const fault = (adapterName, reasonCode, reason) => ({
    allowed: false, adapterName, reasonCode, reason,
    recovery: 'Nothing was started. This is a fault in the TangleClaw install, not in the engine: restore or update TangleClaw, then launch again.'
  });
  for (const name of Object.keys(adapters)) {
    const adapter = adapters[name];
    if (!adapter || typeof adapter.admitExecutable !== 'function') continue;
    let verdict;
    try {
      verdict = adapter.admitExecutable({ engineId, enginePath, command, identifiedAs: needs });
    // prawduct:allow prawduct/broad-except -- a check that cannot be made is a refusal; running the executable on it would be the unchecked launch this exists to stop
    } catch (err) {
      log.warn('An engine adapter could not check a launch executable; refusing the launch', { adapter: name, engine: engineId, error: err.message });
      return fault(name, 'judgment_failed', 'TangleClaw could not check the executable this launch would run.');
    }
    if (!verdict || !verdict.applies) continue;
    if (verdict.allowed === true) return { allowed: true };
    return { allowed: false, adapterName: name, reasonCode: verdict.reasonCode, reason: verdict.reason, recovery: verdict.recovery };
  }
  return fault(null, 'no_judge', `This launch would run ${needs}, which shares a background process between sessions, and this TangleClaw has no check for it that could run.`);
}

/**
 * Judge the engine command a launch is about to hand to tmux, and say whether
 * it may start. This is the last look before the pane exists: whatever built
 * the command, and whichever fallback it took, the launch runs only what an
 * adapter positively allows, or what no adapter has a concern about.
 *
 * An engine with no known shared background process, which no adapter judges,
 * is allowed and reported `not-applicable`, with the reason logged: other
 * engines launch as they always have. An engine that has one
 * (`ENGINES_NEEDING_ISOLATION`) is refused when no adapter judged it, whatever
 * the reason no judge ran. An adapter that throws is a refusal, never a pass.
 * @param {string} engineId - Engine id.
 * @param {object} input
 * @param {string} input.command - The engine command, before the PATH floor or any other wrapper is prefixed.
 * @param {string|null} input.enginePath - The resolved executable this launch runs.
 * @param {object|null} [input.probe] - The version probe `_isolatedLegacyLaunch` returned.
 * @param {object|null} [input.native] - The state of the native channel this launch started, if any.
 * @param {object|null} [input.engineProfile] - The launch profile: it identifies the engine, and records the versions verified for the native channel.
 * @param {boolean} [input.builderFault] - True when `_isolatedLegacyLaunch` reported that the adapter threw; the launch is refused as `judgment_failed`.
 * @param {Object<string, object>} [adapters] - Registry (a test seam).
 * @returns {{allowed: true, isolation: string, adapterName: (string|null)} | {allowed: false, reasonCode: string, reason: string, recovery: string, adapterName: (string|null), overridable?: true}}
 *   `overridable` is present only on a refusal an adapter itself marked as one the operator's override may set aside.
 */
function _judgeLaunchIsolation(engineId, input, adapters = startupControl.ADAPTERS) {
  const { engineProfile, builderFault, ...facts } = input || {};
  if (builderFault) {
    // The adapter threw while building the command. Judging what is left would
    // report a version problem and send the operator to reinstall the engine.
    return {
      allowed: false, adapterName: null, reasonCode: 'judgment_failed',
      reason: 'TangleClaw could not build an isolated launch command for this engine: its own check failed.',
      recovery: 'Nothing was started. Launch again; if it repeats, the server log names the fault.'
    };
  }
  const declared = engineProfile && engineProfile.capabilities ? engineProfile.capabilities.startupControl : null;
  const nativeVerifiedVersions = declared && Array.isArray(declared.verifiedVersions) ? declared.verifiedVersions : null;
  // The exact list stays the gold standard an adapter's own messaging quotes
  // (`_recoveryFor`'s install advice); the range is a second, independent
  // "does this specific running server's version also qualify" check, read
  // here where `declared` lives, so no adapter needs its own copy of the
  // generic semver-range machinery that belongs in `startupControl.js`.
  const nativeVersion = facts.native && typeof facts.native.engineVersion === 'string' ? facts.native.engineVersion : null;
  const nativeVersionInRange = Boolean(declared) && startupControl.versionInRange(nativeVersion, declared.verifiedRange);
  // What the launch site recognises, from the profile only it holds, is handed
  // to every adapter, which counts it beside the signs it reads itself. An
  // adapter that could not see what the launch site sees would disclaim the
  // launch, and it would be refused with the wrong explanation.
  const needs = _engineNeedingIsolation(engineId, engineProfile, facts.enginePath, facts.command);
  for (const name of Object.keys(adapters)) {
    const adapter = adapters[name];
    if (!adapter || typeof adapter.judgeLaunchCommand !== 'function') continue;
    let verdict;
    try {
      verdict = adapter.judgeLaunchCommand({ engineId, ...facts, nativeVerifiedVersions, nativeVersionInRange, identifiedAs: needs });
    // prawduct:allow prawduct/broad-except -- a judgment that cannot be made is a refusal; launching on it would be the unchecked launch this exists to stop
    } catch (err) {
      log.warn('An engine adapter could not judge a launch command; refusing the launch', { adapter: name, engine: engineId, error: err.message });
      return {
        allowed: false, adapterName: name, reasonCode: 'judgment_failed',
        reason: 'TangleClaw could not check whether this launch would be isolated from the engine\'s shared background process.',
        recovery: 'Nothing was started. Launch again; if it repeats, the server log names the fault.'
      };
    }
    if (!verdict || !verdict.applies) continue;
    if (verdict.allowed === true) return { allowed: true, isolation: verdict.isolation, adapterName: name };
    return {
      allowed: false, adapterName: name, reasonCode: verdict.reasonCode, reason: verdict.reason, recovery: verdict.recovery,
      ...(verdict.overridable === true ? { overridable: true } : {})
    };
  }
  // No judge answered for this launch. That is a pass only for an engine with
  // no known shared background process. For one that has it, a missing judge
  // (an adapter not registered, one without the hook, one that said the launch
  // is not its engine) is the unchecked launch, and it does not start.
  if (needs) {
    log.warn('Launch refused: this engine needs an isolation check and none ran', { engine: engineId, needs });
    return {
      allowed: false, adapterName: null, reasonCode: 'no_judge',
      reason: `This launch would run ${needs}, which shares a background process between sessions, and this TangleClaw has no check for it that could run.`,
      recovery: 'Nothing was started. This is a fault in the TangleClaw install, not in the engine: restore or update TangleClaw, then launch again.'
    };
  }
  log.debug('No launch-isolation check applies to this engine; launching on its own command', { engine: engineId });
  return { allowed: true, isolation: 'not-applicable', adapterName: null };
}

/**
 * What an overridden launch risks, in the one place that says it (#2229).
 * Carried on each such launch's records, and read by the screens that offer
 * the override.
 */
const ISOLATION_OVERRIDE_RISK = 'This launch can use the engine\'s shared background process, so it may borrow another project\'s TangleClaw identity: '
  + 'its `tc` calls may fail, or act as that other launch. The override does not make it isolated.';

/** The activity event an overridden launch leaves. The isolation inventory reads it back. */
const ISOLATION_OVERRIDDEN_EVENT = 'launch.isolation_overridden';

/**
 * The activity event `_deferEngineInit`'s boot watch leaves the moment it defers a
 * launch's first turn behind a declared dialog — written at the SAME instant as
 * the `launchBlocker` it names, carrying that exact `code`/`observedAt` pair.
 * `reconcileDeferredFirstTurnsOnRestart` matches a session's CURRENT stored
 * blocker against these markers to tell the original deferred blocker apart
 * from a later, unrelated one `_reconcileLaunchBlocker` sets well after the
 * first turn already delivered (#2193 PRR-B C1) — a later blocker has no
 * marker with a matching pair, so it is never misread as a dropped first turn.
 */
const FIRST_TURN_DEFERRED_EVENT = 'launch.first_turn_deferred';

/** The activity event `reconcileDeferredFirstTurnsOnRestart` leaves once it confirms a restart dropped a deferred first turn (#2193). */
const FIRST_TURN_DROPPED_ON_RESTART_EVENT = 'launch.first_turn_dropped_on_restart';

/**
 * The activity event `_deferEngineInit`'s boot watch leaves when it accepts a
 * positively observed folder-trust dialog on this project's opt-in (#2168,
 * Architect ruling A85). Durable record of which session, which directory,
 * and on whose authority — the opt-in is per-project, not a one-time click,
 * so the audit trail is what lets an operator later see every launch it fired for.
 */
const FOLDER_TRUST_ACCEPTED_EVENT = 'launch.folder_trust_accepted';

/**
 * Whether a positively observed startup dialog should be accepted by sending
 * its declared keys into the pane (#2168, Architect ruling A85).
 *
 * Deliberately narrow, matching A85 exactly: only `trust_required` (the one
 * dialog A85 authorizes autonomous acceptance for), only when the engine's
 * own declaration names non-empty `acceptKeys` (#2221, W1-A), and only when
 * this project has explicitly opted in. Every other declared dialog —
 * including one this project's engine declares with no `acceptKeys` — is
 * left exactly as before: observed, recorded, never typed into.
 *
 * Called only from `onDialog`, which fires once the pane has positively
 * shown the exact declared dialog (`lib/startup-dialog.js#watch`'s boot
 * stage) — never on a timer, never blind.
 * @param {object} dialog - The dialog `onDialog` was called with
 * @param {object|null} projConfig - This project's config, or null if it could not be read
 * @returns {boolean}
 */
function _acceptsFolderTrust(dialog, projConfig) {
  return !!(dialog && dialog.code === 'trust_required'
    && Array.isArray(dialog.acceptKeys) && dialog.acceptKeys.length > 0
    && projConfig && projConfig.acceptFolderTrust === true);
}

/**
 * The activity event a launch leaves when it wrote the engine's own
 * folder-trust store for this project's opt-in, before the pane started
 * (#3702). The audit record of every write TangleClaw makes to a file the
 * engine owns, and on whose authority.
 */
const FOLDER_TRUST_PRESEEDED_EVENT = 'launch.folder_trust_preseeded';

/**
 * Pre-seed the engine's folder-trust store for a project that opted in
 * (#3702), so a folder the engine has never seen does not stop at its
 * trust dialog. Only `acceptFolderTrust === true` seeds: `false`, absent,
 * or an unreadable config (which loads as the defaults, `false`) leaves
 * every trust store untouched.
 *
 * Claude, Codex, Grok and Antigravity use `lib/folder-trust.js`. An engine with no writer
 * is left to its dialog and the boot watch, as before. Each actual write is logged as
 * {@link FOLDER_TRUST_PRESEEDED_EVENT}; a skip is logged at debug only.
 * Never throws: the launch goes ahead whatever happens here.
 * @param {{id: number, name: string, path: string}} project
 * @param {object|null} projConfig - This project's loaded config.
 * @param {string} baseEngineId
 * @param {object} [deps] - Seams: `grok` (legacy Grok boolean seam), `ensure` (`folderTrust.ensureFolderTrust`), `logActivity`.
 * @returns {{written: boolean, reason: string, store: (string|null)}}
 */
function _preseedFolderTrust(project, projConfig, baseEngineId, deps = {}) {
  if (!projConfig || projConfig.acceptFolderTrust !== true) return { written: false, reason: 'not-opted-in', store: null };
  let result;
  try {
    if (baseEngineId === 'grok' && deps.grok) {
      const written = deps.grok(project.path);
      result = { written, reason: written ? 'seeded' : 'not-written', store: folderTrust.grokTrustPath() };
    } else {
      result = (deps.ensure || folderTrust.ensureFolderTrust)(baseEngineId, project.path);
    }
  // prawduct:allow prawduct/broad-except -- a trust pre-seed that fails leaves the launch to the dialog it would have met anyway; it must never fail the launch
  } catch (err) {
    log.warn('Could not pre-seed folder trust; the launch will proceed and may meet the trust dialog', { project: project.name, engine: baseEngineId, error: err.message });
    return { written: false, reason: 'error', store: null };
  }
  if (!result.written) {
    if (result.reason === 'stale-lock') {
      // A lock no writer removes but its owner (lib/folder-trust.js#_takeLock): one left by a writer
      // that died blocks every later pre-seed of this store until the operator removes it.
      log.warn('Folder trust not pre-seeded: a stale TangleClaw lock sits beside the engine\'s trust store', {
        project: project.name, engine: baseEngineId, lock: result.store ? `${result.store}.tangleclaw-lock` : null,
        hint: 'No TangleClaw writer has held it for over a minute; remove the lock file to let launches pre-seed trust again'
      });
    } else {
      log.debug('Folder trust not pre-seeded', { project: project.name, engine: baseEngineId, reason: result.reason });
    }
    return result;
  }
  try {
    (deps.logActivity || ((e) => store.activity.log(e)))({
      projectId: project.id,
      sessionId: null,
      eventType: FOLDER_TRUST_PRESEEDED_EVENT,
      detail: { projectName: project.name, workDir: project.path, engine: baseEngineId, store: result.store, acceptFolderTrust: true }
    });
  // prawduct:allow prawduct/broad-except -- the write already happened; a failed audit row is reported, not allowed to fail the launch
  } catch (err) {
    log.warn('Pre-seeded folder trust but could not record it in the activity log', { project: project.name, engine: baseEngineId, error: err.message });
  }
  return result;
}

/**
 * Ask whether the operator's launch-isolation override applies to a launch.
 * Fails closed: the answer counts only when it is an object that says
 * `allowed: true` for the install or the project. A read that throws, a store
 * without the accessor, and any other answer are all "no override".
 * @param {number|null} projectId - The project's numeric id; null for the Project Master, which gets the install-wide override only.
 * @param {object} [deps] - Seam: `effectiveFor`.
 * @returns {{scope: ('install'|'project'), setAt: (string|null), setBy: (string|null)}|null}
 */
function _launchIsolationOverride(projectId, deps = {}) {
  let answer;
  try {
    const ask = deps.effectiveFor || ((id) => store.launchIsolationOverrides.effectiveFor(id));
    answer = ask(projectId);
  // prawduct:allow prawduct/broad-except -- an override that cannot be read is not an override; the launch stays refused
  } catch (err) {
    log.error('The launch-isolation override could not be asked; the launch stays refused', { projectId, error: err.message, hint: 'The server log above names what failed in the store' });
    return null;
  }
  if (!answer || typeof answer !== 'object' || answer.allowed !== true) return null;
  if (answer.scope !== 'install' && answer.scope !== 'project') return null;
  return {
    scope: answer.scope,
    setAt: typeof answer.setAt === 'string' ? answer.setAt : null,
    setBy: typeof answer.setBy === 'string' ? answer.setBy : null
  };
}

/**
 * Decide whether a launch the isolation judgment refused may start under the
 * operator's override, and on what command (#2229).
 *
 * Only a refusal an adapter marked overridable is asked about, so a launch
 * refused for anything else never reads the setting. When an override
 * applies, the adapter builds the command and judges everything about it but
 * the version; what it refuses then is reported as this launch's refusal and
 * is not overridden.
 * @param {string} engineId - Engine id.
 * @param {{allowed: false, reasonCode: string, reason: string, recovery: string, overridable?: boolean}} refusal - From `_judgeLaunchIsolation`.
 * @param {object} input
 * @param {string} input.launchCmd - The command `_buildLaunchCommand` produced.
 * @param {object|null} input.engineProfile - The launch profile (its `launch.shellCommand` opens `launchCmd`).
 * @param {string|null} input.enginePath - The resolved executable this launch runs.
 * @param {object|null} [input.probe] - This launch's version probe.
 * @param {number|null} projectId - The project's numeric id; null for the Project Master.
 * @param {object} [deps] - Seams: `effectiveFor`, `adapters`.
 * @returns {{allowed: true, command: string, record: {engineId: string, enginePath: (string|null), refusal: string, versionRead: (string|null), scope: string, setAt: (string|null), setBy: (string|null)}} | {allowed: false, refusal: object}}
 *   A refusal is the one handed in, or the adapter's own for the overridden command.
 */
function _overrideRefusedLaunch(engineId, refusal, input, projectId, deps = {}) {
  const stays = { allowed: false, refusal };
  if (!refusal || refusal.overridable !== true) return stays;
  const override = _launchIsolationOverride(projectId, deps);
  if (!override) return stays;
  const { launchCmd, engineProfile, enginePath, probe } = input || {};
  const adapters = deps.adapters || startupControl.ADAPTERS;
  const shell = engineProfile && engineProfile.launch ? engineProfile.launch.shellCommand : null;
  const identifiedAs = _engineNeedingIsolation(engineId, engineProfile, enginePath, launchCmd);
  for (const name of Object.keys(adapters)) {
    const adapter = adapters[name];
    if (!adapter || typeof adapter.judgeOverriddenLaunch !== 'function') continue;
    let verdict;
    try {
      verdict = adapter.judgeOverriddenLaunch({ engineId, launchCmd, shell, enginePath, probe, identifiedAs });
    // prawduct:allow prawduct/broad-except -- a command that cannot be judged is not started; the launch keeps the refusal it already had
    } catch (err) {
      log.warn('An engine adapter could not judge an overridden launch command; the launch stays refused', { adapter: name, engine: engineId, error: err.message });
      return stays;
    }
    if (!verdict || !verdict.applies) continue;
    if (verdict.allowed === true && typeof verdict.command === 'string' && verdict.command !== '') {
      return {
        allowed: true, command: verdict.command,
        record: {
          engineId, enginePath: enginePath || null, refusal: refusal.reasonCode,
          versionRead: typeof verdict.versionRead === 'string' ? verdict.versionRead : null,
          scope: override.scope, setAt: override.setAt, setBy: override.setBy
        }
      };
    }
    return { allowed: false, refusal: { allowed: false, adapterName: name, reasonCode: verdict.reasonCode, reason: verdict.reason, recovery: verdict.recovery } };
  }
  return stays;
}

/**
 * Warn, in the server log, that a launch is starting under the override.
 * @param {string} subject - Whose launch it is, e.g. `project "x"`.
 * @param {object} record - The record `_overrideRefusedLaunch` returned.
 * @returns {void}
 */
function _warnOverriddenLaunch(subject, record) {
  log.warn(`Launching ${subject} WITHOUT isolation, on the operator's override`, {
    launch: subject, engine: record.engineId, executable: record.enginePath,
    versionRead: record.versionRead || 'not read', refusalOverridden: record.refusal,
    override: record.scope === 'install' ? 'install-wide' : 'this project\'s', setBy: record.setBy, setAt: record.setAt,
    risk: ISOLATION_OVERRIDE_RISK,
    hint: 'To stop this, the operator clears the launch-isolation override, or installs a Codex version TangleClaw has verified'
  });
}

/**
 * A one-way reference to a launch id, for a record that has to be matched to
 * a launch later without holding the id itself: the id is a credential.
 * @param {string} launchId - A launch id.
 * @returns {string|null} Null when there is no id to refer to.
 */
function _overrideLaunchRef(launchId) {
  if (typeof launchId !== 'string' || launchId === '') return null;
  return crypto.createHash('sha256').update(launchId).digest('hex').slice(0, 16);
}

/**
 * Write the activity event of an overridden launch. It is the durable record
 * that this launch, and not merely a pane that looks like it, was started
 * under the override: the isolation inventory marks a row only when it reads
 * this event for that row's own launch, and the event's `launchRef` matches
 * the launch id the live pane holds.
 * @param {object} record - The record `_overrideRefusedLaunch` returned.
 * @param {{projectId?: number, sessionId?: number, launchRef?: (string|null)}} [who] - The project and session of a
 *   project launch (the Project Master has neither), and `launchRef` from {@link _overrideLaunchRef}.
 * @returns {void}
 */
function _logOverriddenLaunch(record, who = {}) {
  store.activity.log({
    projectId: who.projectId,
    sessionId: who.sessionId,
    eventType: ISOLATION_OVERRIDDEN_EVENT,
    detail: {
      role: who.projectId ? 'project' : 'master', engineId: record.engineId,
      versionRead: record.versionRead, refusal: record.refusal,
      scope: record.scope, setBy: record.setBy, setAt: record.setAt,
      launchRef: who.launchRef || null
    }
  });
}

/**
 * What a launch's answer says when it started under the override.
 * @param {object} record - The record `_overrideRefusedLaunch` returned.
 * @returns {{refusal: string, versionRead: (string|null), scope: string, risk: string}}
 */
function _overrideAnswer(record) {
  return { refusal: record.refusal, versionRead: record.versionRead, scope: record.scope, risk: ISOLATION_OVERRIDE_RISK };
}

/**
 * The sentence a refused launch returns: what was found, then what to do.
 * @param {string} subject - Whose launch it was, e.g. `project "x"`.
 * @param {{reason: string, recovery: string}} verdict - A refusal from `_judgeLaunchIsolation`.
 * @returns {string}
 */
function _isolationRefusalMessage(subject, verdict) {
  return `TangleClaw did not start the engine for ${subject}. ${verdict.reason} ${verdict.recovery}`;
}

/**
 * Record, on a launch's channel, the tmux pane that launch created (#2186).
 *
 * A session row names a tmux SESSION, and a session's panes can be replaced:
 * split it, kill the original pane, and a different process is now its only
 * pane. Anything that later has to know it is looking at the pane this launch
 * started (the startup fire's pane witness) needs the pane's own id.
 *
 * That id is the one the creating `tmux new-session` printed
 * (`tmux.createSession`'s `born`), handed here unchanged. It is never looked
 * up from the session afterwards: by then the session's only pane may already
 * be a replacement, and a lookup would record the replacement as the launch's
 * pane. The tmux server's identity is recorded beside it, from the same
 * print: a channel can outlive the tmux server (its app-server is a separate
 * process), and a new server issues the same pane ids again.
 *
 * A launch does not fail on this. A channel with no recorded pane simply
 * cannot be vouched for later, and the witness refuses it.
 * @param {object} row - The channel row `attachLaunch` returned.
 * @param {{paneId: string|null, server: string|null}|null|undefined} born - What tmux printed when it created the session.
 * @param {object} [deps] - Seam: `setAdapterState`.
 * @returns {string|null} The pane id recorded, or null.
 */
function _recordLaunchPane(row, born, deps = {}) {
  if (!row) return null;
  const paneId = born && born.paneId;
  const paneServer = born && born.server;
  if (typeof paneId !== 'string' || !/^%\d+$/.test(paneId) || typeof paneServer !== 'string' || !/^\d+\.\d+$/.test(paneServer)) {
    log.warn('The launch\'s pane and its tmux server are not both known, so no pane is recorded on its startupControl channel', { channel: row.id });
    return null;
  }
  try {
    (deps.setAdapterState || ((id, patch) => store.startupControlChannels.setAdapterState(id, patch)))(row.id, { paneId, paneServer });
    return paneId;
  // prawduct:allow prawduct/broad-except -- a bookkeeping fault must not fail a launch that is already running
  } catch (err) {
    log.warn('Could not record the launch pane on its startupControl channel', { channel: row.id, error: err.message });
    return null;
  }
}

/**
 * Record a started channel against the session that now owns it.
 * @param {object} channel - From `_prepareStartupChannel`.
 * @param {object} session - The session row.
 * @param {string} engineId - Engine id.
 * @param {{paneId: string|null, server: string|null}} [born] - What tmux printed when this launch created its session.
 * @returns {void}
 */
function _attachStartupChannel(channel, session, engineId, born) {
  try {
    const sequence = store.launchSequences.getBySession(session.id);
    if (!channel.handle) {
      // Only a launch that COULD have had a channel records why it did not:
      // an engine that declares none has nothing to explain.
      if (channel.reasonCode && channel.reasonCode !== 'engine_declares_none') {
        store.startupControlChannels.recordUnavailable({
          sessionId: session.id, sequenceId: sequence ? sequence.id : 0, engineId,
          adapter: channel.adapterName || 'none', reason: `${channel.reasonCode}: ${channel.reason}`
        });
      }
      return;
    }
    const row = channel.adapter.attachLaunch(channel.handle, { sessionId: session.id, sequenceId: sequence ? sequence.id : 0, engineId });
    if (row) _recordLaunchPane(row, born);
    if (!row) {
      // The adapter could not record the channel and has stopped the server it
      // started. The launch already selected the native path (frozen with the
      // sequence), so nothing will be typed into this pane and the bootstrap's
      // fire will find no channel; this closed row is what lets the panel name
      // the cause instead of showing a native launch with no channel at all.
      store.startupControlChannels.recordUnavailable({
        sessionId: session.id, sequenceId: sequence ? sequence.id : 0, engineId,
        adapter: channel.adapterName || (channel.adapter && channel.adapter.NAME) || 'unknown',
        reason: 'channel_unavailable: the channel row could not be recorded, so the server it named was stopped'
      });
    }
  // prawduct:allow prawduct/broad-except -- a bookkeeping fault must not fail a launch that is already running
  } catch (err) {
    log.warn('Could not record the startupControl channel', { session: session.id, error: err.message });
  }
}

/**
 * Stop a channel whose launch did not complete.
 * @param {object} channel - From `_prepareStartupChannel`.
 * @param {string} reason - Why.
 * @returns {void}
 */
function _abandonStartupChannel(channel, reason) {
  if (!channel || !channel.handle) return;
  try {
    channel.adapter.abandonLaunch(channel.handle, reason);
  // prawduct:allow prawduct/broad-except -- the launch is already failing; the channel is best-effort cleanup
  } catch (err) {
    log.warn('Could not stop an abandoned startupControl channel', { error: err.message });
  }
}

/**
 * End the native startup channel of a session that has ended. The channel row
 * names the adapter that owns it, and only that adapter is asked.
 * @param {object} session - The ended session row.
 * @param {string} reason - Why.
 * @returns {void}
 */
function _releaseStartupChannel(session, reason) {
  if (!session || !Number.isInteger(session.id)) return;
  try {
    const channel = store.startupControlChannels.getOpenBySession(session.id);
    if (!channel) return;
    const adapter = Object.prototype.hasOwnProperty.call(startupControl.ADAPTERS, channel.adapter) ? startupControl.ADAPTERS[channel.adapter] : null;
    if (!adapter || typeof adapter.releaseSession !== 'function') {
      log.warn('A channel names an adapter this TangleClaw cannot release', { session: session.id, adapter: channel.adapter });
      store.startupControlChannels.close(channel.id, reason, 'skipped: adapter not registered');
      return;
    }
    adapter.releaseSession(session.id, reason);
  // prawduct:allow prawduct/broad-except -- a session's end must complete even when its channel cannot be stopped
  } catch (err) {
    log.warn('Could not release a startupControl channel', { session: session.id, error: err.message });
  }
}

/**
 * Stop a pane whose session row could not be written, and say which of the two
 * outcomes happened. When the pane cannot be stopped, the error names it, so
 * the orphan is findable rather than silent.
 * @param {object} project - Project record
 * @param {string} tmuxName - The pane's tmux session
 * @param {Error} err - Why the session row was not written
 * @returns {{session: null, primePrompt: null, ttydUrl: null, code: string, error: string}}
 */
function _abandonUnboundLaunch(project, tmuxName, err) {
  let killError = null;
  try {
    tmux.killSession(tmuxName);
  // prawduct:allow prawduct/broad-except -- any kill failure is reported as an orphan below, never thrown over the bind error
  } catch (killErr) {
    killError = killErr.message;
  }
  let orphaned;
  try {
    orphaned = tmux.hasSession(tmuxName);
  // prawduct:allow prawduct/broad-except -- an unanswerable probe is treated as a surviving pane, the conservative reading
  } catch {
    orphaned = true;
  }
  log.error('Session record could not be written after tmux started', {
    project: project.name, tmuxSession: tmuxName, error: err.message, orphaned, killError
  });
  store.activity.log({
    projectId: project.id,
    eventType: 'launch.bind_failed',
    detail: { tmuxSession: tmuxName, error: err.message, orphaned, killError }
  });
  if (orphaned) {
    return {
      session: null, primePrompt: null, ttydUrl: null,
      code: 'ORPHANED_LAUNCH',
      error: `ORPHANED_LAUNCH: tmux session "${tmuxName}" is running with no session record (${err.message})`
    };
  }
  return {
    session: null, primePrompt: null, ttydUrl: null,
    code: 'LAUNCH_BIND_FAILED',
    error: `The session could not be recorded (${err.message}), so its tmux session was stopped. Nothing is running.`
  };
}

/**
 * Launch a Web UI session for an OpenClaw connection.
 * Skips tmux — ensures SSH tunnel, health checks, and returns an iframe URL.
 * @param {string} projectName - Project directory name
 * @param {object} conn - OpenClaw connection record
 * @param {string} engineId - Full engine ID (openclaw:<connId>)
 * @param {object} engineProfile - Base openclaw engine profile
 * @param {object} project - Project record from store
 * @returns {Promise<{ session: object|null, primePrompt: string|null, iframeUrl: string|null, ttydUrl: string|null, error: string|null }>}
 */
async function launchWebuiSession(projectName, conn, engineId, engineProfile, project, options = {}) {
  // Before anything else, for the same reason as the tmux path: the wrap measures
  // this session from here (#1309, #1406).
  const baseline = launchBaseline.capture(project.path);
  // Same heal as the tmux path (#1511). This path has no prime to carry the report,
  // so anything it changed or could not finish is logged where an operator looks.
  const heal = projectHeal.healOnLaunch(project.path);
  if (heal.report) log.warn('Launch heal needs attention (web UI launch has no prime to report it)', { project: projectName, report: heal.report });

  // #1531: resolve the reachable address before detecting the existing
  // tunnel. Zero overhead (no await deferral) when there are no
  // fallbackHosts, same posture as every other resolveReachableHost call
  // site (lib/openclaw-version.js, lib/tunnel.js).
  const hasFallbacks = Array.isArray(conn.fallbackHosts) && conn.fallbackHosts.length > 0;
  const route = hasFallbacks ? await openclawRemote.resolveReachableHost(conn) : { host: conn.host };

  // Detect stale tunnel on the port and auto-kill if force is set
  const existing = await tunnel.detectTunnel(conn.localPort, route.host);
  const forceCleanup = options.force || false;

  // Ensure SSH tunnel is up (force kills stale tunnel first if needed) --
  // ensureTunnel resolves fallbackHosts internally, so the raw conn.host is
  // passed through rather than the already-resolved route.host.
  const extraForwards = conn.bridgePort ? [{ localPort: conn.bridgePort, remotePort: conn.bridgePort }] : [];
  const tunnelResult = await tunnel.ensureTunnel(projectName, {
    host: conn.host,
    port: conn.port,
    localPort: conn.localPort,
    sshUser: conn.sshUser,
    sshKeyPath: conn.sshKeyPath,
    force: forceCleanup && existing.active,
    extraForwards,
    fallbackHosts: conn.fallbackHosts,
    connId: conn.id
  });

  if (!tunnelResult.ok) {
    // If tunnel failed and there's a stale process, provide actionable error
    if (existing.active && !forceCleanup) {
      const pidInfo = existing.pid ? ` (PID ${existing.pid})` : '';
      return { session: null, primePrompt: null, iframeUrl: null, ttydUrl: null,
        error: `Port ${conn.localPort} blocked by existing SSH tunnel${pidInfo}. Kill it from the OpenClaw connection panel or retry with force.`,
        staleTunnel: { pid: existing.pid, port: conn.localPort }
      };
    }
    return { session: null, primePrompt: null, iframeUrl: null, ttydUrl: null, error: `Tunnel failed: ${tunnelResult.error}` };
  }

  // Health check
  const health = await tunnel.checkHealth({ localPort: conn.localPort });
  if (!health.healthy) {
    log.warn('OpenClaw health check failed after tunnel', { project: projectName, error: health.error });
    // Non-fatal — instance may still be starting up. Session is created regardless.
  }

  // #210 Phase 2 — when the operator picked a launch mode AND this
  // connection has a ClawBridge sidecar (bridgePort set), pre-create the
  // bridge session with the chosen permissionMode BEFORE the iframe
  // loads. The chat UI inside the iframe will then attach to the existing
  // session via `attachIfExists: true` (ClawBridge v1.7.0) — either by
  // the bridge's idempotent attach or by the chat UI's own GET /v2/session/peek,
  // depending on the chat UI's attach-on-load behaviour. Failure is
  // non-fatal: a failed pre-create just means the chat UI falls back to
  // its own session/start with no permissionMode set, restoring the
  // pre-#210 behaviour.
  let bridgePreCreate = null;
  if (options.launchMode && conn.bridgePort && engines.honorsLaunchMode(engineProfile, options.launchMode)) {
    const modeConfig = engineProfile.launchModes[options.launchMode];
    const bridgeMode = modeConfig && modeConfig.bridgePermissionMode;
    if (bridgeMode) {
      const result = await clawbridge.startSession({
        localPort: conn.bridgePort,
        token: conn.bridgeToken,
        project: projectName,
        permissionMode: bridgeMode
      });
      if (!result.ok) {
        log.warn('ClawBridge pre-create failed; falling back to chat-UI-driven session/start (mode will not propagate)', {
          project: projectName, permissionMode: bridgeMode, status: result.status, error: result.error
        });
      } else {
        log.info('ClawBridge pre-create OK', {
          project: projectName, permissionMode: bridgeMode,
          sessionId: result.sessionId, attached: result.attached
        });
      }
      bridgePreCreate = result;
    }
  }

  // Build iframe URL: /openclaw/<project>/chat?session=main
  const tokenParam = conn.gatewayToken ? `#token=${encodeURIComponent(conn.gatewayToken)}` : '';
  const iframeUrl = `/openclaw/${encodeURIComponent(projectName)}/chat?session=main${tokenParam}`;

  // Record the mode that actually took, not the one that was asked for.
  //
  // On this path the mode is carried entirely by ClawBridge's permissionMode:
  // it reaches the agent only via a successful pre-create. Without a bridge
  // port, without a `bridgePermissionMode` mapping, or on a failed pre-create,
  // the chat UI starts its own session with no mode set — the code immediately
  // above says so ("mode will not propagate") and the row used to record the
  // requested mode regardless, leaving the API and UI asserting a posture
  // nothing was launched with.
  const webuiEffectiveMode = (bridgePreCreate && bridgePreCreate.ok)
    ? options.launchMode
    : null;

  const session = store.sessions.start({
    projectId: project.id,
    engineId,
    tmuxSession: null,
    primePrompt: null,
    sessionMode: 'webui',
    launchMode: webuiEffectiveMode,
    owner: options.owner || null,  // the signed-in TangleClaw user; null when no login is required
    launchBaseline: baseline
  });

  log.info('Web UI session launched', {
    project: projectName, engine: engineId, session: session.id, localPort: conn.localPort,
    launchMode: webuiEffectiveMode,
    requestedLaunchMode: options.launchMode || null,
    bridgePreCreate: bridgePreCreate ? { ok: bridgePreCreate.ok, attached: bridgePreCreate.attached } : null
  });

  // Startup-rule delivery ledger (#595). The web UI has no prime channel at
  // all — no tmux to paste into and no SessionStart hook to read a prime file —
  // so rules genuinely do not reach it. That is recorded rather than left
  // silent: an unrecorded gap here would reproduce, in a second launch path,
  // exactly the invisible severance the ledger exists to expose.
  {
    const webuiRules = buildStartupRulesSection(project.id);
    _recordRuleDelivery({
      sessionId: session.id,
      projectId: project.id,
      engineId,
      kind: 'startup',
      channel: 'none',
      ruleIds: webuiRules.ruleIds,
      digest: webuiRules.digest,
      ...(webuiRules.ruleIds.length === 0
        ? { outcome: 'no-rules' }
        : { outcome: 'skipped', skipReason: 'web UI session has no prime channel (no tmux paste target, no SessionStart hook)' })
    });
  }

  // MED-2K9P Chunk 02 — auto-start the Medusa listener when the project opted in.
  _maybeAutoStartMedusa(project, session);

  return {
    session,
    primePrompt: null,
    iframeUrl,
    ttydUrl: null,
    error: null
  };
}

// ── Prime Prompt Generation ──

/**
 * Build the startup session-rules section of the prime, together with the
 * metadata the delivery ledger records (#595).
 *
 * Startup rules are assembled here, at prompt time, rather than during engine
 * config-file generation. Config generation cannot deliver them at all on a
 * project governed by the Prawduct plugin: the plugin owns CLAUDE.md, so
 * `engines.writeEngineConfig` returns before reaching the injection point, which
 * left this rule tier with zero working instances across every governed project.
 * Prompt-time assembly sidesteps file ownership entirely and runs for every
 * engine, making delivery engine-agnostic by construction. It also matches how
 * the sibling `wrap` tier already works — plain string concatenation into the
 * prompt at send time, with no file, hook, or engine capability in the path.
 *
 * The digest is a sha256 over the rule CONTENT, giving a rule *set* a stable
 * version identity that per-rule version numbers cannot express — and one that
 * survives a change to the wording that surrounds the rules.
 *
 * @param {number|null} projectId - Project whose startup rules to render
 * @returns {{lines: string[], ruleIds: number[], digest: string}} Empty lines and
 *   an empty digest when the project has no active startup rules
 */
function buildStartupRulesSection(projectId) {
  const empty = { lines: [], manifestLines: [], inlineLines: [], rules: [], ruleIds: [], digest: '' };
  let rules;
  try {
    rules = store.sessionRules.listActiveForProject(projectId ?? null);
  } catch (err) {
    // Never let a rules-query failure block a session launch — the operator
    // loses their rules, but the ledger records the miss (see recordDelivery).
    log.warn('Failed to load startup session rules for prime', { projectId, error: err.message });
    return empty;
  }
  // One definition, shared with the manifest the drift diff compares against.
  const usable = rules.filter(ruleDriftOf.isUsableRule);
  if (usable.length === 0) return empty;

  // The prime carries a MANIFEST, not the rules. The bodies ride their own
  // startup channel (`lib/session-rules-channel.js`) so the two cannot displace
  // each other: they shared one hook's output until #749, and because the
  // engine enforces its cap by replacing the payload rather than shortening it,
  // a large prime took the rules down with it — silently, and with the delivery
  // ledger correctly reporting success.
  //
  // The manifest is fixed-size on purpose. It states that rules exist and where
  // they arrive from, so their absence is detectable from inside the session;
  // it does not grow with the corpus, so the 52nd rule costs the prime nothing.
  // Headed differently from the block it describes. Naming this section
  // "## Project Rules" while telling the agent to report a missing
  // "## Project Rules" block would let the manifest satisfy its own absence
  // check — the reader would find the heading, conclude the rules arrived, and
  // the undetectable-loss failure would survive the fix meant to end it.
  //
  // It states no count. The prime is written once, at launch, and printed again
  // as written after a clear or a compaction, beside a rules block read at that
  // moment; a count here would contradict the block whenever the rules changed
  // in between. The block is the authority on which rules are in force.
  const manifestLines = ['## Rules delivery', ''];
  manifestLines.push(
    'Operator-authored rules govern this session. They are binding, and they arrive on a '
    + 'separate channel — look for a heading reading exactly **"Project Rules"** in your context; '
    + 'that block states which rules are in force and how many. '
    + '**If no such block is present, say so before you act on anything else**: it means delivery '
    + 'failed and you are working without rules the operator believes are in force.'
  );
  manifestLines.push('');

  // The floor (Direction layer 3): an engine with no second startup channel
  // gets the rules INLINE, exactly as before. A manifest pointing at a channel
  // that engine does not have would deliver nothing at all — which is the
  // failure this work exists to end, reintroduced one engine over.
  const inlineLines = ['## Project Rules', ''];
  inlineLines.push('Operator-authored rules for this project. They apply for the whole session:');
  // Labelled from the DB id (#2029): the agent and the operator must be able
  // to name the same rule, whatever number its author typed into it.
  for (const rule of usable) inlineLines.push(`- ${displayRuleText(rule)}`);
  inlineLines.push('');

  // The third carrier (#1584): the rules are neither in this prime nor on a
  // hook, because this session pulls them in full as part of its launch
  // sequence. Headed like the manifest rather than like the block it points at,
  // for the manifest's own reason — a pointer that carried the heading
  // "Project Rules" would satisfy the absence check it asks the session to run.
  const pullPointerLines = ['## Rules delivery', ''];
  pullPointerLines.push(
    'Operator-authored rules govern this session. They are binding, and they are NOT in this '
    + 'prime: they arrive in the **governance** step of your launch sequence, in a block headed exactly '
    + '**"Project Rules"**, which states which rules are in force and how many. Run `tc start next` and read every step. '
    + '**If you reach the end of the sequence without having seen that block, say so before you act on '
    + 'anything else**: it means delivery failed and you are working without rules the operator believes '
    + 'are in force.'
  );
  pullPointerLines.push('');

  return {
    lines: manifestLines,
    manifestLines,
    inlineLines,
    pullPointerLines,
    rules: usable,
    ruleIds: usable.map((r) => r.id),
    // Digest over the rule CONTENT, not the rendered block: it identifies the
    // rule set itself, so it stays stable when the manifest wording changes and
    // changes when any rule does — which is what a set version has to mean.
    digest: crypto.createHash('sha256')
      .update(usable.map((r) => `${r.id}:${r.content.trim()}`).join('\n'))
      .digest('hex')
  };
}

/**
 * Record one startup-rule delivery attempt in the ledger (#595).
 *
 * Called from the code path that actually performs the delivery, never from the
 * point that merely intends it: the tmux-paste channel fires on a background
 * timer well after launch returns, so recording success at launch time would
 * assert something not yet true — precisely the "assumed, not verified" failure
 * that made this tier stay broken across 13 projects unnoticed.
 *
 * Non-throwing by design. An audit write must never be the reason a session
 * fails to launch; a failure here is logged and the session proceeds.
 *
 * @param {object} entry - Passed through to `store.sessionRuleDeliveries.record`
 * @returns {object|null} The recorded row, or `null` if the write failed. The
 *   rules-hook path needs the row's id to write the receipt token (#1063); a
 *   `null` there means the delivery simply cannot be confirmed later, which is
 *   recorded as such rather than assumed away.
 */
function _recordRuleDelivery(entry) {
  try {
    return store.sessionRuleDeliveries.record(entry);
  } catch (err) {
    log.warn('Failed to record session-rule delivery', {
      sessionId: entry.sessionId, channel: entry.channel, error: err.message
    });
    return null;
  }
}

/**
 * Record a pointer paste's own outcome (#1597). Non-throwing, matching
 * `_recordRuleDelivery`: an audit write must never be the reason a launch
 * fails, and there is nothing downstream here that needs the written row back.
 * @param {object} pasteOutcomeBase - `{sessionId, projectId, engineId}`, built
 *   only for a `rulesCarrier === 'pull-pointer'` launch
 * @param {{outcome: string, detail: (string|null)}} fields - From
 *   `_pointerPasteOutcome` / `_pointerPasteWithheldOutcome`
 * @returns {void}
 */
function _recordPointerPasteOutcome(pasteOutcomeBase, fields) {
  try {
    sessionRulesStore.recordPointerPasteOutcome({ ...pasteOutcomeBase, ...fields });
  } catch (err) {
    log.warn('Failed to record pointer-paste outcome', {
      sessionId: pasteOutcomeBase.sessionId, outcome: fields.outcome, error: err.message
    });
  }
}

/**
 * Whichever of the two paste-outcome records a launch owes, written through
 * whichever base it was given (#1597). Exactly one of `deliveryBase` /
 * `pasteOutcomeBase` is ever non-null for a given launch (lib/sessions.js's
 * one call site that builds them), so this never double-writes.
 * @param {object|null} deliveryBase - `_recordRuleDelivery`'s base, when the
 *   paste carries real rule text
 * @param {object|null} pasteOutcomeBase - `_recordPointerPasteOutcome`'s base,
 *   when the paste carries only a pointer
 * @param {{outcome: string, skipReason?: string, detail?: string}} fields
 * @returns {void}
 */
function _recordPasteOutcome(deliveryBase, pasteOutcomeBase, fields) {
  if (deliveryBase) {
    _recordRuleDelivery({ ...deliveryBase, channel: 'prime-paste', ...fields });
  } else if (pasteOutcomeBase) {
    _recordPointerPasteOutcome(pasteOutcomeBase, fields);
  }
}

/**
 * Resolve the character budget for a session's startup injection channel.
 *
 * The limit belongs to the CONSUMER, not to TangleClaw: each engine declares
 * what its startup channel can carry via
 * `capabilities.startupInjection.maxChars`. Hard-coding one engine's number
 * here would silently impose it on every other engine, which the
 * engine-agnostic rule forbids.
 *
 * The declared value is an UPSTREAM fact about that engine's harness, not a
 * TangleClaw preference, so it drifts when the harness changes. Claude Code's
 * 10,000-character hook-output cap was verified against its hooks reference on
 * 2026-07-28. If directives start disappearing from delivered primes again,
 * re-verify that number at the source before tuning anything here — a test
 * comparing this repo against this repo cannot detect that kind of drift.
 *
 * The declaration describes the STARTUP-HOOK channel specifically. A prime
 * delivered by terminal paste never passes through that hook, so it must not
 * inherit the hook's limit — applying it there would make bulk context yield to
 * a ceiling its channel does not have. Callers that deliver by paste pass
 * `viaStartupHook: false` and get the historical budget instead.
 *
 * @param {object|null} engineProfile - Engine profile; may be null or partial.
 * @param {object} [options]
 * @param {boolean} [options.viaStartupHook=true] - Whether this prime will be
 *   carried by the engine's startup hook (the channel the declaration is about).
 * @returns {number} Positive character budget. Falls back to the historical
 *   `PRIME_MAX_TOKENS * 4` when the engine declares nothing, so adding the
 *   declaration to one engine never changes another engine's behavior.
 */
function _resolvePrimeBudget(engineProfile, options = {}) {
  return rulesChannel.resolveChannelBudget(engineProfile, options);
}

/**
 * Which channel carries this session's project-rule TEXT.
 *
 * One owner, because two things must agree about it: the block the prime ships,
 * and the ledger row that records what was delivered. They disagreed for one
 * release of the `pull` default — the prime carried a pointer while the ledger
 * recorded the rule digest as `delivered` on the paste channel, which is the
 * claim prime-delivery §4 forbids and the failure that ledger exists to catch.
 *
 * `pull-pointer` requires BOTH the project's setting and a launch sequence that
 * will actually serve the rules. On an engine that declares no sequence, or a
 * launch whose prime is disabled, the paste stands: a pointer to a channel this
 * session does not have delivers nothing at all (#749, one engine over).
 *
 * @param {object} args
 * @param {object} args.projConfig - The project's loaded config
 * @param {object} args.engineProfile - Engine profile
 * @param {boolean} args.pull - Rendering the pulled steps rather than the pushed prime
 * @param {boolean} args.hasSequence - This launch has a sequence that will serve the rules
 * @returns {'hook'|'prime'|'launch-step'|'pull-pointer'}
 */
function resolveRulesCarrier({ projConfig, engineProfile, pull, hasSequence }) {
  if (pull) return 'launch-step';
  if (engines.silentPrimeDisposition(projConfig, engineProfile) === 'on') return 'hook';
  const pasteRules = projectConfig.resolvePasteRules(projConfig);
  if (pasteRules.warning) {
    log.warn('Project config falls back for the rules carrier', { warning: pasteRules.warning });
  }
  return pasteRules.mode === 'pull' && hasSequence === true ? 'pull-pointer' : 'prime';
}

/**
 * How each rules channel is named to the session, keyed by the channel.
 *
 * Declared as a map so a new channel is an entry here rather than another
 * branch inside a sentence: a session that is told the wrong channel looks for
 * its rules somewhere they are not, which is the #749 failure in words.
 * @type {Record<'hook'|'prime'|'launch-step'|'pull-pointer', string>}
 */
const RULES_DELIVERY_PHRASES = Object.freeze({
  hook: 'through the rules hook',
  prime: 'in this prime',
  'launch-step': 'in this launch step',
  'pull-pointer': 'in the governance step of this session\'s launch sequence (`tc start next`)'
});

/**
 * The launch note for a governed carrier that still holds legacy TangleClaw
 * sections its managed block duplicates (#1911), or null. Read-only: it names
 * the preview command and removes nothing, because a matching heading does not
 * prove the operator left the body alone.
 * @param {string} projectPath - Absolute project root.
 * @param {string|null} filename - The carrier's filename.
 * @param {object} engineProfile - Engine profile (for the marker syntax).
 * @returns {string|null}
 */
function _legacyDuplicateNote(projectPath, filename, engineProfile) {
  if (!filename) return null;
  let text;
  try {
    text = fs.readFileSync(path.join(projectPath, filename), 'utf8');
  } catch { // prawduct:allow prawduct/broad-except -- a missing or unreadable carrier has no note to give
    return null;
  }
  const syntax = engineProfile && engineProfile.configFormat && engineProfile.configFormat.syntax;
  const analysis = engines.analyzeGovernedCarrier(text, syntax || 'markdown');
  if (analysis.refused) {
    return `\`${filename}\` holds legacy TangleClaw content above the Prawduct anchor that cannot be bounded safely (${analysis.refused}). Nothing was removed; tell the operator, who must tidy it by hand (#1911).`;
  }
  if (!analysis.eligible || analysis.candidates.length === 0) return null;
  const n = analysis.candidates.length;
  return `\`${filename}\` still holds ${n} legacy TangleClaw item${n === 1 ? '' : 's'} (sections or bootstrap bullets) above the Prawduct anchor that the managed block duplicates. Nothing was removed; tell the operator, who can preview a repair with \`${legacyClaudeMd.repairCommand(projectPath)}\` (#1911).`;
}

/**
 * The binding rule sources that reach this session, named (#796).
 *
 * Engine-neutral: the config filename is the engine profile's own, never a
 * hard-coded `CLAUDE.md`. The plugin methodology is listed only where
 * `governanceState` finds it; on a non-Claude engine or an ungoverned Claude
 * project there is no such source and the list is shorter — nothing is said
 * about an absent channel, because absence of a source is not a fact the
 * session must act on.
 *
 * On a plugin-governed project the managed block is the #1021 operational
 * block, which by design carries none of the rules tiers — so the global
 * rules do NOT reach that session by file, and the section says so instead
 * of claiming delivery.
 *
 * @param {object} project - Project row.
 * @param {object} engineProfile - Engine profile.
 * @param {{ruleIds: number[]}} startupRules - The startup rules bundle.
 * @param {'hook'|'prime'|'launch-step'|'pull-pointer'} delivery - Which channel carries the rule
 *   TEXT to this session. A named channel rather than a pair of booleans: there are four of them
 *   now, and a session told the wrong one goes looking for its rules where they are not.
 * @returns {string[]} Prime lines.
 */
function _ruleSourcesSection(project, engineProfile, startupRules, delivery) {
  const declared = engines.configFilenameOf(engineProfile);
  const configFile = declared ? `\`${declared}\`` : "the engine's config file";
  const ruleCount = startupRules && Array.isArray(startupRules.ruleIds) ? startupRules.ruleIds.length : 0;
  const governance = engines.governanceState(project.path, { engineId: engineProfile && engineProfile.id });
  const topics = METHODOLOGY_OWNED_TOPICS.map((t) => t.topic).join(' and ');
  const sources = [];
  const notes = [];
  if (governance === 'governed-plugin') {
    notes.push(`TangleClaw global rules (\`data/global-rules.md\`) do NOT reach this project by file: ${configFile} is the plugin's, and TangleClaw writes only an operational block there. Any copy of them in that file is hand-kept and may be stale.`);
    const legacyNote = _legacyDuplicateNote(project.path, declared, engineProfile);
    if (legacyNote) notes.push(legacyNote);
  } else {
    // #3453 — the digest named here is the same one `_generateClaudeMd` /
    // `_generateCodexYaml` / `_generateGeminiMd` stamp into the carrier's own
    // header; a session can compare the two to tell a stale carrier (last
    // regenerated under an older edit) from one built under this text.
    sources.push(`TangleClaw global rules — \`data/global-rules.md\`, carried in the managed block of ${configFile}. `
      + `Digest \`${engines.globalRulesDigestShort()}\` — the same value ${configFile} is stamped with; a mismatch means that file is stale.`);
  }
  // No count and no "none active": this line is re-read after a clear, when the
  // rules block beside it may hold a different set (see buildStartupRulesSection).
  sources.push(ruleCount > 0
    ? `TangleClaw project rules — startup rules for this project, as the rules block lists them, delivered ${RULES_DELIVERY_PHRASES[delivery]}.`
    : 'TangleClaw project rules — none were active when this session launched; a **Project Rules** block in your context, if present, is in force.');
  if (governance === 'governed-plugin') {
    sources.push(`Plugin methodology (prawduct) — its own session-start channel; owns ${topics}.`);
  } else if (governance === 'governed-vendored') {
    sources.push(`Vendored methodology hook (\`tools/product-hook\`) — its own session-start channel; owns ${topics}.`);
  }
  return [
    '## Rule sources in force',
    `${sources.length} binding rule source${sources.length === 1 ? '' : 's'} reach this session. A directive can come from any of them; when two disagree, say so rather than pick one silently.`,
    ...sources.map((line, i) => `${i + 1}. ${line}`),
    ...notes.map((line) => `_${line}_`),
    ''
  ];
}

/**
 * Mark a prime section as able to yield its body to the size budget.
 *
 * Yieldable sections are bulk context — useful, but not directives. When the
 * prime exceeds its channel's budget they are replaced by `pointer`, lowest
 * `priority` first, so the directives that govern the session's behavior never
 * compete with material the agent can look up.
 *
 * @param {number} priority - Lower yields earlier.
 * @param {string[]} lines - The full section, rendered when it fits.
 * @param {string} pointer - Replacement naming what was dropped. Never empty:
 *   a section that vanishes without a trace is the failure this whole
 *   mechanism exists to prevent.
 * @returns {object} Section marker consumed by `_renderPrimeSections`.
 */
function _yieldable(priority, lines, pointer) {
  return { __primeYieldable: true, priority, lines, pointer };
}

/**
 * The order in which the prime's sections give way to its size budget, first to
 * last. The Medusa consumer contract goes before all of them
 * (`generatePrimePrompt`).
 *
 * The bulk goes first, then the directives a `tc start` step also serves whole,
 * each to a short form that keeps its instruction. Among those, the ones a
 * session needs latest in its opening, and the longest, go first. The Ecosystem
 * section is last because it is the only large one with no second channel: it
 * is in no launch step, so a prime that drops it is the end of it.
 * @type {Readonly<Record<string, number>>}
 */
const PRIME_YIELD_ORDER = Object.freeze({
  staticReference: 0,
  lastSummary: 1,
  learnings: 2,
  auditDetail: 3,
  resume: 4,
  medusa: 5,
  ruleSources: 6,
  stateNotices: 7,
  hierarchy: 8,
  scopeGuard: 9,
  ownership: 10,
  wrapping: 11,
  banner: 12,
  launchSequence: 13,
  ecosystem: 14
});

/**
 * Mark a directive section as able to give way to its short form.
 *
 * Only for a section a launch step serves whole, and only on a launch that has
 * the sequence: the short form keeps the instruction and points at that step.
 * It yields like bulk does, but is reported apart from it, because nothing the
 * session must do has gone.
 * @param {number} priority - Its place in `PRIME_YIELD_ORDER`.
 * @param {string} name - What the log calls it.
 * @param {string[]} lines - The whole section.
 * @param {string} shortForm - What replaces it (`lib/prime-short-forms.js`).
 * @returns {object} Section marker consumed by `_renderPrimeSections`.
 */
function _condensable(priority, name, lines, shortForm) {
  return { ..._yieldable(priority, lines, shortForm), condensedName: name };
}

/**
 * Render prime sections to text, replacing yielded sections with their pointer.
 * @param {Array<string|object>} sections - Plain strings, or `_yieldable` markers.
 * @param {Set<object>} yielded - Markers whose body must be replaced.
 * @returns {string}
 */
function _renderPrimeSections(sections, yielded) {
  return sections
    .map((s) => {
      if (s && s.__primeYieldable === true) {
        return yielded.has(s) ? s.pointer : s.lines.join('\n');
      }
      return s;
    })
    .join('\n');
}

/**
 * Record that an index file is being maintained here while no session is told
 * it exists — the launch-time half of the caveat the settings modal renders.
 *
 * ADR 0013 names the log as the record BEHIND the modal, and the two settings
 * that predate the caveat both emit one at launch (`silentPrime`,
 * `defaultLaunchMode`). Without this the operator who enabled Feature Index on
 * an engine that delivers no hidden prime gets a file nothing reads and a
 * maintainer debugging it finds nothing — silence in the log, of exactly the
 * kind the modal just stopped having.
 *
 * Says nothing when the toggle is off: the caveat describes what the setting
 * DOES on this engine, which is the right sentence for an operator reading the
 * control and the wrong one for a log about a launch where the setting was
 * never asked to do anything.
 *
 * @param {string} setting - `featureIndexEnabled` or `projectMapEnabled`.
 * @param {object} projConfig - The project's config (defaults merged).
 * @param {object|null} engineProfile - The engine this launch runs on.
 * @param {object} project - The project, for the log's identifying fields.
 * @returns {void}
 */
function _recordIndexPointerSkipped(setting, projConfig, engineProfile, project) {
  if (!projConfig || projConfig[setting] !== true) return;
  const drop = engines.settingDisposition(setting, projConfig, engineProfile);
  if (!drop.caveat) return;
  log[drop.level]('An index file is maintained for this project, but no session here is told it exists', {
    project: project && project.name,
    engine: engineProfile && engineProfile.id,
    setting,
    caveat: drop.caveat
  });
}

/**
 * The launch steps a session's context is split into, in serving order.
 *
 * The pushed prime and the `tc start` pull sequence render from the same
 * sections, each tagged with one of these steps. The push path renders every
 * section in its historical order; the pull path serves one step at a time.
 * The store owns the list because its CHECK constraint does.
 * @type {string[]}
 */
const LAUNCH_STEP_IDS = store.LAUNCH_STEP_IDS;

/**
 * What tells an agent the launch sequence exists, and the order its own launch
 * runs in. It is the push prime's only addition for a launch that has a
 * sequence, and the engine-neutral form matters: `tc` is on PATH in every pane
 * TangleClaw launches, whatever the engine.
 *
 * The ordering half is here, in the FIRST step, because two other directives
 * each claim the agent's first turn: the banner block just above claims the
 * first visible reply, and the Resume section claims the first visible
 * *message*. A pull serves Resume FOURTH, so its claim arrives after the agent
 * has necessarily already spoken — unsatisfiable on arrival. This block sits
 * after the banner and before everything else for the same reason it exists:
 * the order has to be stated where it is read before either claim is acted
 * on. Read next to a wait-for-
 * confirmation rule, the pair resolves as "do not initialize without asking",
 * and a launch stopped to ask the operator for permission to run `tc start
 * next` — a question the operator has no way to answer, because initialization
 * is not a choice they were offered.
 *
 * Stating the order once, before any of those directives arrive, is what makes
 * them legible: each becomes a stage of a stated sequence instead of a rival
 * claim on the same turn. The authorization split is the load-bearing half.
 * Initialization is routine and pre-authorized; the project work proposed at
 * the end of it is not, and every confirmation gate still applies there.
 * @type {string[]}
 */
const { OPENING_ORDER, openingOrderLetter, STEP_COMMAND_CLOSE } = launchBootstrap;

/**
 * Prose for each opening-order stage (#1693). Position and lettering come
 * from `OPENING_ORDER`/`openingOrderLetter`, never from this object's own
 * key order — reordering the stages there relabels these automatically.
 * @type {Record<string, string>}
 */
const _OPENING_STAGE_PROSE = {
  banner: 'Emit the banner line this prime requires, and say in one line that you are reading your '
    + 'launch context. Keep it short: whatever you have been given, the freshness checks that '
    + 'decide what to propose have not run yet, so there is nothing to report here beyond having '
    + 'started.',
  sequence: `Run the sequence to the end: \`tc start next\` for each step, acknowledging each one with ${STEP_COMMAND_CLOSE}.`,
  // A project rule can require a message at startup (a readiness ping to a
  // coordinator). Naming it here puts it inside the authorized banner-through-
  // freshness span rather than behind the propose gate, where cautious agents
  // held it for approval (#1874).
  freshness: 'Do the read-only freshness checks the task step asks for, then attest with `tc start ready`. '
    + 'If project rules require a startup message once READY, send exactly that right after '
    + 'attesting; it is part of initialization.',
  propose: 'Propose the project action, and stop there.'
};

const LAUNCH_BOOTSTRAP_LINES = [
  '## Launch sequence',
  'Run `tc start next` now, before any other work, and follow what it prints. It serves this '
    + "session's governance, state and task in order, and each step tells you how to acknowledge it.",
  '',
  // Lettered, not numbered: "step" already means a launch-sequence step in
  // every other line an agent reads here, so a second 1-4 beside the first
  // gives "step 4" two referents — and one of the readings puts the
  // confirmation gate in front of the task STEP, which is the misreading this
  // block exists to end.
  'Your opening runs in this order:',
  ...OPENING_ORDER.map((id) => `${openingOrderLetter(id)} ${_OPENING_STAGE_PROSE[id]}`),
  `${openingOrderLetter('banner')} through ${openingOrderLetter('freshness')} are routine initialization and are already authorized. Do not ask the operator `
    + 'to approve them, and do not read a wait-for-confirmation rule anywhere in this context as '
    + `gating them — those rules gate ${openingOrderLetter('propose')}, the work you propose. They never gate reading a launch `
    + 'step, including the task step. Reading and attesting record only that the context arrived: '
    + 'they never authorize executing the recorded next action, editing another project, or '
    + 'dispatching work nobody asked for, and an explicit preflight, recovery or '
    + 'privileged-action approval requirement still applies in full.',
  ''
];

/**
 * Collect the prime's sections, each tagged with the launch step it belongs to.
 *
 * One collector serves both delivery paths so that a section's text has one
 * source. The pushed prime renders every entry in order; the pull path
 * (`renderLaunchSteps`) keeps the entries of one step. Entries tagged `null`
 * are bulk reference pointers that stay outside the sequence.
 *
 * Pull mode differs where the channel does:
 * - project rules are always served in full, because a pull has no second
 *   channel for them to ride;
 * - it adds what only a pull carries (global rules, the engine's config file
 *   and shared documents, the preflight verdict, the plan pointer);
 * - nothing yields, so no budget logic applies and no yield is logged.
 *
 * @param {object} project - Project record from store
 * @param {object} engineProfile - Engine profile
 * @param {object} [options] - As for `generatePrimePrompt`, plus:
 * @param {'push'|'pull'} [options.mode='push'] - Which delivery path is rendering
 * @param {boolean} [options.launchSequence] - Push only: this launch has a
 *   sequence to pull, so the bootstrap line is included
 * @param {object} [options.preflight] - Pull only: the verdict stored on the sequence
 * @returns {{sections: Array<{step: (string|null), value: (string|object)}>, viaStartupHook: boolean, medusaActive: boolean}}
 */
function _collectPrimeSections(project, engineProfile, options = {}) {
  // Note (#102): the prime carries **session-dynamic state** — things the AI
  // cannot derive from CLAUDE.md or the engine's own banner. Extension-rule
  // definitions and shared-doc pointers are intentionally omitted — both are
  // already injected
  // into the engine's config file (CLAUDE.md / GEMINI.md / .codex.yaml /
  // .aider.conf.yml) by `lib/engines.js`, so duplicating them here was pure
  // scrollback noise. Project-version recording is also owned by TangleClaw
  // (#101).
  //
  // Per-project session rules are the deliberate exception (#595): they moved
  // OUT of the config file and into this prime, because config generation was
  // then skipped wholesale on plugin-governed projects and so delivered them
  // nowhere. #1021 narrowed that skip to an operational block, but rules stay
  // on this channel — static-vs-dynamic is the wrong axis for that tier;
  // reachability is, and one delivery path per tier stays the rule.
  const projConfig = store.projectConfig.load(project.path);
  const pull = options.mode === 'pull';
  const sections = [];
  const add = (step, ...values) => {
    for (const value of values) sections.push({ step, value });
  };
  // A directive the launch steps also serve whole. Without a sequence it is
  // added as it is, since there is no step for a short form to point at.
  const condensable = options.launchSequence === true;
  const addDirective = (step, name, lines, shortForm) => {
    if (lines.length === 0) return;
    if (condensable) add(step, _condensable(PRIME_YIELD_ORDER[name], name, lines, shortForm()));
    else add(step, ...lines);
  };

  // Header — kept for branding + project anchor
  add('identity', `# Session Start — ${project.name}`);
  add('identity', "*TangleClaw'd into existence.*");
  add('identity', '');

  // Banner-visibility contract (CC-1, #342). This prime is HIDDEN model context
  // (SessionStart hook stdout → context, never shown to the operator). Confirmed
  // against Claude Code's hooks docs: no hook can render into the startup header
  // or emit guaranteed-visible terminal output, so the ONLY way the branding
  // line reaches the screen is the model re-printing it on its first turn.
  // Make that unconditional and engine-agnostic: the instruction lives here, in
  // the header block every prime carries, so it fires for EVERY session and
  // EVERY model — not only when a continuity index steers us into the Resume
  // branch below. Before this hoist the re-emit instruction lived solely inside
  // that Resume branch, so any session after a mechanical-only wrap (the
  // legacy-summary `else` path) silently dropped the banner 100% of the time.
  // Deliberately split from any wait-for-confirmation directive: this is a
  // visible-OUTPUT requirement only — it does not authorize starting work.
  addDirective('identity', 'banner', [
    "Before anything else, begin your FIRST visible reply to the operator with "
      + "the banner line `*TangleClaw'd into existence.*` on its own line. This is "
      + 'unconditional: do it every session, whatever the model is driving this '
      + 'project, even when the operator opens with a direct task. It is a '
      + 'visible-output requirement only and does NOT authorize starting work — '
      + 'honor any wait-for-confirmation directive below before acting on the '
      + 'task. Reading your launch context is not acting.',
    ''
  ], shortForms.banner);

  // Session ownership identity (#347 Slice 3). Inject the owned-project
  // identity early so a consumer (#340 scope guard) reads a reliable "what do
  // I own" fact from hidden prime context. Identity only — the wrong-tab
  // flagging behavior is #340's, not this primitive's.
  addDirective('identity', 'ownership', sessionOwnership.primeSection(project), () => shortForms.ownership(project));

  // Scope guard (#340). The behavior on top of the identity block: flag a
  // request that clearly belongs to a different project before acting —
  // surface, never refuse. Lists other projects with a live session (launch-
  // time snapshot, from listLive) so the flag can name the likely tab.
  const otherLive = sessionOwnership.otherLiveProjects(project);
  addDirective('identity', 'scopeGuard', sessionOwnership.scopeGuardSection(project, otherLive),
    () => shortForms.scopeGuard(project, otherLive));

  // Session hierarchy (#1578): the subordinate/superior delegation block,
  // for whichever role(s) this project actually holds -- null (added()
  // never called) for a project configured as neither. Built from
  // `lib/session-hierarchy.js`'s own tested generators via
  // `launch-sequence.js#sessionHierarchyAddendum`; this is only the call
  // site, same shape `sessionOwnership` already uses.
  const hierarchyAddendum = launchSequence.sessionHierarchyAddendum(project);
  if (hierarchyAddendum !== null) {
    addDirective('identity', 'hierarchy', [...hierarchyAddendum.split('\n'), ''],
      () => sessionHierarchy.generateShortInstructions(project));
  }

  // The push prime names the sequence only when this launch has one, so a
  // caller that renders a prime for any other reason gets the prime unchanged.
  if (pull || options.launchSequence === true) {
    addDirective('identity', 'launchSequence', LAUNCH_BOOTSTRAP_LINES, shortForms.launchSequence);
  }

  // Global rules ride the engine's config file on a push; a pull serves them
  // itself, because on a plugin-governed project that file does not carry them.
  if (pull) add('identity', ..._globalRulesLines());

  if (pull) add('state', ..._preflightLines(options.preflight));

  // Directly under the verdict, because the two answer one question between
  // them: the verdict says whether the previous session's handoff is sound,
  // and this says whether the rules it was written under still hold.
  if (pull) add('state', ..._ruleDriftLines(options.ruleDrift));

  // #1738 — the return path. A previous session whose engine could not run the
  // project's methodology left its Prawduct state dormant; a session that can
  // run it is told to revalidate before relying on it.
  if (pull) add('state', ..._methodologyReattachLines(options.handoffMethodology, project, engineProfile));

  // Base-branch CI (#991): a red `main` invalidates the base for every PR and
  // is the precondition a release cut must not miss. Rendered only when it is
  // failing, in progress, or could not be read — and "could not be read" is
  // said as unknown, never omitted as if green. Generated text, so every
  // engine gets it. A cached read, never a spawn: the launch route refreshes
  // the cache asynchronously before calling in here, so this synchronous
  // generator holds nothing up; a cold cache reads as unknown.
  const stateNotices = [...ciStatus.primeLines(ciStatus.readCached(project.path))];

  // The checkout, against the upstream every related session shares (#1678):
  // branch, HEAD, how it stands against origin/main as observed once for the
  // repository, and uncommitted/untracked counts. Always one line, so an
  // unmeasured checkout is said rather than omitted. Cached reads only — the
  // launch route warms them first. Describes; authorizes nothing.
  stateNotices.push(...checkoutFreshness.primeLines(checkoutFreshness.projectCheckout(project, { config: store.config.load() })));

  // Stranded wraps (#868): wrap branches that reached the remote with no pull
  // request, read from this install's own records. Always one line or more, so
  // "none" is said rather than implied, and a failed read says so. Local only —
  // nothing on this path waits on the network.
  stateNotices.push(...strandedWraps.primeSection(project, () => strandedCheck.status(project)));
  addDirective('state', 'stateNotices', stateNotices, shortForms.stateNotices);

  // #1861 — durable HOLD/STOP. Said before any work, so a successor launched
  // into a held lane knows it is held without waiting for a notice. Absent for
  // an ungoverned project, whose prime is unchanged.
  add('state', ..._controlPrimeLines(project));

  // What the launch heal changed or could not finish (#1511), in one line. Absent
  // when it did nothing, so a healthy project's prime is unchanged.
  if (options.healReport) {
    add('state', options.healReport);
    add('state', '');
  }

  // Operator-authored startup rules (#595). Placed high — ahead of the optional
  // switchboard/learnings/resume blocks — because these are standing directives
  // that govern how the whole session behaves, not state to react to. They used
  // to be written into the engine's config file, a path that silently delivered
  // nothing on any plugin-governed project; see buildStartupRulesSection.
  // Which channel will carry this session's payloads? Silent prime rides the
  // engine's startup hook, so rules get their own hook beside it and the prime
  // carries only a manifest. Everything else is pasted into the terminal, where
  // there is no second hook to ride — so the rules go inline, as they always
  // did. Deciding this once, here, is what keeps a manifest from ever pointing
  // at a channel the engine does not have.
  const viaStartupHook = engines.silentPrimeDisposition(projConfig, engineProfile) === 'on';

  const startupRules = options.startupRules || buildStartupRulesSection(project.id);
  // Which of the four carriers this session's rule TEXT rides — asked of the one
  // function that decides it, so the block that ships, the sentence that names
  // its channel, and the ledger row all read the same answer.
  const delivery = resolveRulesCarrier({
    projConfig, engineProfile, pull, hasSequence: options.launchSequence === true
  });
  // #4426: only these optional sections have a second, full copy on pull.
  // Keep the ordinary budget path for explicit paste, unsupported engines
  // and the no-sequence re-render after a failed snapshot. Never shorten
  // the frozen steps themselves, a role directive or an actionable resume.
  const useStepReferences = delivery === 'pull-pointer'
    && (engineProfile?.id === 'codex' || engineProfile?.id === 'grok')
    && launchSequence.resolveApplicability(engineProfile).applicable;
  const addOptionalReference = (step, section, fact) => {
    if (useStepReferences) {
      const reference = shortForms.servedByStep(section.lines[0], step, fact + ' Read via `tc start next`.');
      if (reference.length < section.lines.join('\n').length) {
        add(step, reference);
        return;
      }
    }
    add(step, section);
  };
  // Fall back to `lines` for a caller-supplied section that predates the
  // manifest/inline split — the block a caller hands in must ship verbatim, or
  // the ledger records a rule set the session never saw. A legacy bundle has no
  // pointer variant, and falls back to the rule text rather than to the
  // manifest: pasting rules a session did not need is harmless, and pointing it
  // at a channel that bundle never described is not.
  const rulesLines = {
    hook: () => startupRules.manifestLines || startupRules.lines || [],
    prime: () => startupRules.inlineLines || startupRules.lines || [],
    'launch-step': () => startupRules.inlineLines || startupRules.lines || [],
    'pull-pointer': () => startupRules.pullPointerLines || startupRules.inlineLines || startupRules.lines || []
  }[delivery]();
  add('governance', ...rulesLines);

  // Rule sources in force (#796). A session reads merged prose with no seams
  // and cannot tell there are several authorities, let alone that two of them
  // disagree. Naming the sources is the tractable half of "detect
  // contradictions"; the other half is the boundary guard on
  // `data/global-rules.md` (test/global-rules-boundary.test.js), and both
  // read the one topic list in lib/methodology-topics.js. Part of the
  // non-yielding floor: "how many authorities, and what to do when they
  // disagree" is a directive, not lookup bulk.
  addDirective('governance', 'ruleSources', _ruleSourcesSection(project, engineProfile, startupRules, delivery), shortForms.ruleSources);

  if (pull) add('governance', ..._configAndSharedDocsLines(project, engineProfile));

  // Ecosystem birth-awareness (#1122). Standing operating facts any session
  // needs to work inside the TangleClaw ecosystem — API origin, the numeric
  // project id (the #1121 name-vs-id trap), the operator-link convention, the
  // Project Rules store and its approval gate, the learnings loop, PortHub.
  // Rendered from a declared roster (lib/ecosystem-primer.js) so the next
  // fact is a roster entry, not prompt surgery. Yields LAST under budget
  // pressure (`PRIME_YIELD_ORDER`): it belongs to no launch step, so this prime
  // is the only place a session is given it. If it does go, its pointer keeps
  // the two identifiers a session cannot cheaply rediscover (API origin and
  // numeric id).
  const primerCtx = {
    projectId: project.id,
    projectName: project.name,
    apiOrigin: _apiOrigin() || API_ORIGIN_PROSE_FALLBACK,
    // Measured from the operator's OWN launch request where there was one: a
    // reverse proxy means this machine's name is not the name they typed. With
    // no request behind the launch this probes instead, and yields null rather
    // than a loopback name — the primer renders that unknown instead of
    // sending the operator to a URL that cannot answer.
    operatorHost: options.operatorHost !== undefined
      ? options.operatorHost
      : sessionOwnership.resolveOperatorHost().host
  };
  add(null, _yieldable(PRIME_YIELD_ORDER.ecosystem,
    ecosystemPrimer.buildEcosystemPrimerSection(primerCtx),
    ecosystemPrimer.ecosystemPrimerPointer(primerCtx)));

  // #3584: the section above belongs to no launch step, and a prime as long as
  // a fleet lane's sheds it for size. So a pull serves the two role names that
  // a fleet's sessions confuse on their own.
  if (pull) add('governance', '## Admin-PM and the Project Managers', ...ecosystemPrimer.pmVsMasterLines(), '');

  // Medusa switchboard participation (MED-2K9P v2 T1). Session-dynamic by
  // nature (the workspace id is minted per launch and forgotten at teardown),
  // so it belongs in the prime, not the engine config — and the config route
  // couldn't reach TC's own plugin-governed CLAUDE.md anyway, which would
  // silently exclude the primary dogfood session. Only the launch path passes
  // `medusaWorkspaceId`, so re-generation from other callers never fabricates
  // an identity no listener registered. Identity + role only — the bulk
  // consumer contract is appended after the budget math at the bottom (#557).
  const medusaActive = projConfig.medusaEnabled === true && Boolean(options.medusaWorkspaceId);
  if (medusaActive) {
    addDirective('identity', 'medusa',
      _medusaPrimeSection(project, options.medusaWorkspaceId, pull || options.launchSequence === true),
      () => shortForms.medusa(options.medusaWorkspaceId, _medusaReplyInstruction(project)));
  }

  // Active learnings — project state, not in CLAUDE.md. Yieldable: the set
  // grows with the project, and a learning the agent can look up is worth less
  // than a directive it cannot.
  try {
    const learnings = store.learnings.getActive(project.id);
    if (learnings.length > 0) {
      const lines = ['## Active Learnings'];
      for (const learning of learnings) {
        lines.push(`- ${learning.content}`);
      }
      lines.push('');
      addOptionalReference('governance', _yieldable(PRIME_YIELD_ORDER.learnings, lines,
        '## Active Learnings\n'
        + `_(${learnings.length} active learning${learnings.length === 1 ? '' : 's'} omitted here to fit `
        + "the prime size budget — they remain available through the project's learnings surface.)_\n"),
        `${learnings.length} active.`);
    }
  // prawduct:allow prawduct/broad-except -- session launch must survive any failure to read optional project state
  } catch (err) {
    log.warn('Active learnings unavailable for the prime — section omitted', {
      project: project.name, error: err.message
    });
  }

  // #2888 (#2070 Slice 3) — the resolved role's operating primer
  // (`lib/primer-launch-wiring.js#primerForLaunch`, wired into a real
  // launch path for the first time here). `projectId` alone resolves the
  // role through `resolveSessionRole`'s own precedence (env var, then this
  // project's `coordinator_roles`, defaulting to `worker`) -- no new
  // launch-sequence field or `tc start` flag is threaded through yet,
  // matching this module's own doc ("a session wiring this into the real
  // launch path can swap the precedence or add a fourth signal without
  // touching buildOperatingPrimer").
  //
  // Yieldable in the first tier, with the #1889 chunk-boundary protocol
  // below: it is large, identical for every session of the role, and on a
  // launch with a sequence the governance step serves it whole. Yielding it
  // early keeps the cost of a squeeze off this project's own accumulated
  // state (Active Learnings). The pointer still names the one fact that
  // matters most under any pressure -- which role this session plays.
  try {
    const { role, primer } = primerLaunchWiring.primerForLaunch({ projectId: project.id });
    add('governance', _yieldable(PRIME_YIELD_ORDER.staticReference, [primer, ''], condensable
      ? shortForms.servedByStep(`# TangleClaw operating primer -- ${role}`, 'governance', `Your role is **${role}**.`)
      : `# TangleClaw operating primer -- ${role}\n`
      + `_(Omitted here to fit the prime size budget — your role is **${role}**; `
      + 'behave accordingly per TangleClaw\'s standing fleet conventions.)_\n'));
  // prawduct:allow prawduct/broad-except -- session launch must survive any failure to resolve the operating primer
  } catch (err) {
    log.warn('Operating primer unavailable for the prime — section omitted', {
      project: project.name, error: err.message
    });
  }

  // #1889 — the versioned chunk-boundary role projection. Unconditional
  // content (every push and pull alike, initial startup AND re-entry after
  // /clear or compaction, per the issue's own acceptance criteria; this is a
  // standing session-boundary contract, not an opt-in project setting, so
  // there is no config gate to read before deciding whether to include it)
  // -- but yieldable, in the operating primer's tier and before Active
  // Learnings: this text is identical for every project, static protocol
  // reference (also in the generated carrier file via `lib/engines.js`, and in
  // `lib/chunk-boundary.js#roleProjectionLines` itself).
  const chunkHeading = `## Chunk-Boundary Protocol v${chunkBoundary.PROTOCOL_VERSION} (#1889)`;
  add('governance', _yieldable(PRIME_YIELD_ORDER.staticReference, chunkBoundary.roleProjectionLines('md'), condensable
    ? shortForms.servedByStep(chunkHeading, 'governance')
    : `${chunkHeading}\n`
    + '_(Omitted here to fit the prime size budget — see this project\'s generated carrier file, '
    + 'or `lib/chunk-boundary.js#roleProjectionLines`, for the full text.)_\n'));

  // Session continuity — the READ half of the Continuity Contract (CC-1).
  // When the previous wrap left a resume (#1675: the publication the launch
  // verdict read, or failing that a labelled fallback — `_resumeSource`),
  // upgrade the prime from a *passive* "here's the summary" blob into an
  // *actionable* resume directive: this prime is HIDDEN model context
  // (delivered via the engine's `sessionstart-prime-<engine>.sh` → silent
  // SessionStart hook), so
  // the operator never sees it. The AI must therefore turn "hidden in" into
  // "visible out" — emit the resume prompt after a freshness check, and wait
  // for the operator's go (no auto-execute).
  // This is the fix for the stale-handoff + invisible-banner pains the
  // contract was written to kill. Falls back to the legacy passive summary
  // when there is nothing to resume from.
  //
  // WHERE that proposal lands is deliberately relative, not absolute: it
  // closes initialization rather than opening the session. On a pull this
  // section IS the fourth step, so an instruction to make it the first visible
  // message could only ever be read too late to obey — and an agent that takes
  // it literally concludes it should not have spoken yet, which is how one
  // came to ask permission to initialize at all. The bootstrap block states
  // the whole order up front; this section names its own place in it.
  const source = _resumeSource(project, options);
  if (source && options.continuityMode !== 'fresh') {
    const resume = [];
    resume.push('## Resume — the proposal that closes your initialization');
    resume.push(
      'This prime is hidden context; the operator does not see it, so what the last session '
      + 'recorded reaches them only if you say it. Emit a short, visible resume proposal — after '
      + "the launch sequence where this launch has one, otherwise as your first visible reply. You "
      + 'MUST NOT start the work it proposes until the operator confirms.'
    );
    resume.push('');
    // #1675 — where the text below came from, BEFORE the text: the one fact
    // that decides how far to trust it, and the one the proposal must repeat
    // when it is anything but the current publication.
    resume.push(..._resumeProvenanceLines(source));
    resume.push('Last session recorded:');
    if (source.currentState) resume.push(`- Where we are: ${source.currentState}`);
    if (source.nextAction) resume.push(`- Next action: ${source.nextAction}`);
    const f = source.freshness || {};
    const stamp = [f.branch && `branch ${f.branch}`, f.sha && `@${f.sha}`, f.writtenAt]
      .filter(Boolean).join(' ');
    if (stamp) resume.push(`- Written at: ${stamp}`);
    // CC-7: surface the degraded-wrap tier so "verify before trusting" is
    // grounded — a `no-plugin` wrap skipped the reflection fold, so its
    // judgment is thinner than a `full` wrap's.
    if (f.tier && f.tier !== 'full') resume.push(`- Wrap tier: ${f.tier} (judgment may be thin — verify)`);
    resume.push('');
    resume.push('Before you propose it:');
    resume.push(
      '1. Freshness check FIRST — verify the Next action is still live before offering '
      + 'it. Cheap checks: is any referenced issue still open (`gh issue view <N>`)? Has '
      + 'the branch merged? Does the named artifact still exist? Compare HEAD to the '
      + 'written-at sha above. Anything merged or released after it was staged is not in it.'
    );
    resume.push(
      "2. Intent Reconciliation (Continuity Check) — Restate what you plan to do as your first "
      + "action, and explicitly diff it against the literal 'Next action' stated above. If your "
      + "interpretation has drifted from the handoff, highlight the gap clearly."
    );
    resume.push(
      '3. Lead the proposal with "We left off at <X>. Next: <Y>." (incorporating your diff). '
      + 'Name the source in that sentence when it is not a current publication. '
      + 'Where this is also your first visible reply, the required '
      + "`*TangleClaw'd into existence.*` banner comes first; where you have already emitted it, "
      + 'do not repeat it. '
      + 'If the freshness check shows the next action is stale (issue closed, branch merged, artifact gone), '
      + 'say so honestly: "…but I checked and <reason>, so this looks stale — re-orient, '
      + 'or continue anyway?"'
    );
    resume.push('4. Wait for the operator\'s go. Do not auto-execute the next action.');
    resume.push('');
    addDirective('task', 'resume', resume, () => shortForms.resume(source));
  } else {
    if (pull) add('task', ..._noResumeLines(source, options.continuityMode));
    const lastSession = store.sessions.getLatest(project.id);
    if (lastSession && lastSession.wrapSummary) {
      // Yieldable, and the first to go: a passive narrative summary is the
      // least load-bearing block in the prime. Labelled with its session
      // (#1675): it is not a handoff, and read unlabelled it passed for one.
      const label = `_A summary recorded on session ${lastSession.id} (${lastSession.status}), not a handoff: no publication vouches for it._`;
      addOptionalReference('state', _yieldable(PRIME_YIELD_ORDER.lastSummary,
        ['## Last Session Summary', label, lastSession.wrapSummary, ''],
        "## Last Session Summary\n_(Omitted here to fit the prime size budget — it is recorded on the project's last session.)_\n"), label);
    }
  }

  // Feature Index pointer (#207). Symmetric gate (ADR 0001): all three of
  // {project toggle, project silentPrime, engine capability} must be true.
  // Asymmetric gates leak orphan state — feedback_symmetric_capability_gates.
  //
  // REFERENCED, not inlined. The index grows with the project, so inlining it
  // made the prime's size a function of how much had been authored — and the
  // resulting overflow silently ate whatever directive happened to sit after
  // it. A pointer costs a fixed ~200 characters no matter how large the index
  // becomes. Identical reasoning to the Project Map block directly below.
  //
  // The census is what makes the pointer worth reading: it tells the agent how
  // much is behind the link and how much of it has converged, so "is this worth
  // opening" is answerable without opening it.
  if (!pull) _recordIndexPointerSkipped('featureIndexEnabled', projConfig, engineProfile, project);
  if (projConfig.featureIndexEnabled === true
      && engines.silentPrimeDisposition(projConfig, engineProfile) === 'on') {
    try {
      const featuresPath = path.join(project.path, 'FEATURES.md');
      const contents = fs.readFileSync(featuresPath, 'utf8');
      // Counts only. Asking for the curated *text* here built and discarded a
      // ~48KB string on this repo just to reach one integer — the pointer needs
      // the census, not the body. One scan carries the stub-age clock too
      // (#1196): counts alone said a backlog pile existed, never how close it
      // was to `test/features-index.test.js`'s 14-day CI guard going red.
      const census = censusFeatureIndex(contents);
      const { backlogEntries, curatedEntries } = census;
      // Gate on the census, not on whether any curated TEXT exists: the seeded
      // stub carries headings and a comment block but zero entries, and gating
      // on text emitted "0 curated entries. Read it FIRST" — an instruction to
      // go read nothing.
      if (curatedEntries > 0 || backlogEntries > 0) {
        const stubClock = formatStubClock(census);
        add(null, '## Feature Index');
        add(null,
          'A feature→file map is maintained at `FEATURES.md` (project root): '
          + `${curatedEntries} curated entr${curatedEntries === 1 ? 'y' : 'ies'}`
          + (backlogEntries > 0
            ? `, plus ${backlogEntries} auto-stubbed awaiting graduation — ${stubClock}`
            : '')
          + '. Read it FIRST when locating where a feature lives — before grep '
          + 'or filesystem search.'
        );
        add(null, '');
      }
    // Absence is normal — the index is opt-in scaffolding and must never block
    // a launch. But the pointer is now the index's ONLY representation in the
    // prime, so a parse or read failure removes it completely rather than
    // degrading it. Log, so that disappearance is attributable instead of
    // looking like the feature was never enabled.
    // prawduct:allow prawduct/broad-except -- session launch must survive any failure to read optional project scaffolding
    } catch (err) {
      log.warn('Feature Index unavailable for the prime — pointer omitted', {
        project: project.name, error: err.message
      });
    }
  }

  if (!pull) _recordIndexPointerSkipped('projectMapEnabled', projConfig, engineProfile, project);
  // Project Map pointer (PIDX #360, #356). Same symmetric gate as the Feature
  // Index. Unlike FEATURES.md, the map is REFERENCED, not inlined (#360 point 3):
  // the map grows with the project, so we point the agent at the file rather than
  // spend prime budget echoing it every session. Only emit the pointer when the
  // file actually exists + is non-empty (toggle-on seeds it; absence = skip).
  if (projConfig.projectMapEnabled === true
      && engines.silentPrimeDisposition(projConfig, engineProfile) === 'on') {
    try {
      const mapPath = path.join(project.path, 'PROJECT-MAP.md');
      const trimmed = fs.readFileSync(mapPath, 'utf8').trim();
      if (trimmed.length > 0) {
        add(null, '## Project Map');
        add(null,
          'A structural "where things live" map is maintained at `PROJECT-MAP.md` '
          + '(project root). Consult it FIRST when locating where code, features, or '
          + 'shared docs live — before grep or filesystem search.'
        );
        add(null, '');
      }
    } catch {
      // Missing or unreadable PROJECT-MAP.md — skip silently (opt-in scaffolding).
    }
  }

  // Eval Audit Mode — runtime flag that affects AI behavior. Intentionally
  // kept in the prime: this is the only surface that tells the AI it's being
  // scored. CLAUDE.md / GEMINI.md / .codex.yaml / .aider.conf.yml do NOT
  // include any audit-mode block (verified — search engines.js for
  // `evalAuditMode` returns no hits in the generators). Drop this and the
  // AI gets no signal that scoring is live.
  try {
    // Through the disposition, not the bare flag: a project can hold
    // `enabled: true` from a hand-edit made on an engine no exchange can reach,
    // and telling that agent "you are being scored" is a false statement about
    // its own session — the prime is the one surface the agent believes.
    if (engines.settingDisposition('evalAuditMode', projConfig, engineProfile).applies
        && projConfig.evalAuditMode && projConfig.evalAuditMode.enabled) {
      const ac = projConfig.evalAuditMode;
      const openIncidents = store.evalIncidents.countByStatus(project.name, 'open');
      const detail = [
        `- Judge model: ${ac.judgeModel || 'claude-haiku-4-5'}`,
        '- Tiers: Structural (Tier 1), Semantic (Tier 2), Thinking Analysis (Tier 2.5), Behavioral (Tier 3)',
        `- Sampling: ${ac.sampling && ac.sampling.enabled !== false ? `enabled (routine interval: ${ac.sampling.routineInterval || 3})` : 'disabled'}`,
        `- Cost cap: $${(ac.costCapPerSession || 1.00).toFixed(2)}/session`
      ];
      if (openIncidents > 0) {
        detail.push(`- Open incidents: ${openIncidents}`);
      }
      // Yieldable last: the *fact* that scoring is live changes how the agent
      // behaves, so the heading stays even when the configuration detail goes.
      add('governance', _yieldable(PRIME_YIELD_ORDER.auditDetail,
        ['## Eval Audit Mode: Active',
          'Exchanges are being scored for governance compliance.',
          detail.join('\n'),
          ''],
        '## Eval Audit Mode: Active\nExchanges are being scored for governance compliance. '
        + '_(Scoring configuration omitted here to fit the prime size budget.)_\n'));
    }
  // Louder than the siblings: this section is the ONLY signal that scoring is
  // live, so losing it changes what the agent believes about being observed.
  // prawduct:allow prawduct/broad-except -- session launch must survive any failure to read audit state
  } catch (err) {
    log.warn('Eval audit state unavailable — the prime will not tell this session it is being scored', {
      project: project.name, error: err.message
    });
  }

  // How a session ends. Pane text is never read as a wrap request (#2027): one
  // could be forged by anything that can print into the pane, so the drawer
  // opens only from the explicit Wrap button, and the governed headless path is
  // an authenticated API call.
  addDirective('identity', 'wrapping', [
    '## Wrapping this session',
    'When the user wants to wrap up, tell them to use the Wrap button in the session view: '
      + 'the full wrap reviews and commits the session\'s work. If the work is already complete, '
      + 'committed and pushed, and nothing is left to answer, the session can retire itself with '
      + '`tc finalize --reason "<why>"` after `tc workload set complete --clearance safe-to-clear`. '
      + 'Nothing you print opens the wrap drawer.',
    ''
  ], shortForms.wrapping);

  if (pull) add('task', ..._planPointerLines(project));

  return { sections, viaStartupHook, medusaActive };
}

/**
 * Generate a prime prompt from project state + learnings + last session.
 * @param {object} project - Project record from store
 * @param {object} engineProfile - Engine profile
 * @param {object} [options]
 * @param {string|null} [options.medusaWorkspaceId] - Pre-minted Medusa workspace
 *   id from the launch path (MED-2K9P v2 T1). When present (and the project has
 *   `medusaEnabled`), the prime carries the switchboard participation section —
 *   consumer contract + this identity + the participant role.
 * @param {object} [options.startupRules] - Pre-built section from
 *   `buildStartupRulesSection`. The launch path builds it once so the block it
 *   ships and the block it records in the delivery ledger are the same object,
 *   rather than two queries that could straddle a concurrent rule edit. Omitted
 *   by other callers, which build it here.
 * @param {string|null} [options.healReport] - The launch heal's one-line report
 *   (`lib/project-heal.js`), or null when it changed nothing.
 * @param {boolean} [options.launchSequence] - This launch has a `tc start`
 *   sequence, so the prime carries the line that tells the agent to pull it.
 * @param {number} [options.reserveChars] - Characters the caller will add to
 *   the delivered file after this returns, fitted against on the startup-hook
 *   channel only.
 * @returns {string}
 */
function generatePrimePrompt(project, engineProfile, options = {}) {
  const collected = _collectPrimeSections(project, engineProfile, { ...options, mode: 'push' });
  const { viaStartupHook, medusaActive } = collected;
  const sections = collected.sections.map((entry) => entry.value);

  // The budget belongs to the consumer that will carry this prime, so it comes
  // from the engine profile rather than a constant here — and from the channel
  // that will actually carry it. Silent prime rides the engine's startup hook
  // (whose limit the profile declares); otherwise the prime is pasted into the
  // terminal, which that limit does not describe.
  // Minus whatever the caller will add to the file after this returns (the
  // provenance line), on the hook channel only: that is the channel whose cap
  // the file is read against. Floored at 0 so a pathological reserve yields
  // everything rather than producing a negative budget.
  const reserve = viaStartupHook && Number.isFinite(options.reserveChars) && options.reserveChars > 0
    ? options.reserveChars : 0;
  const maxChars = Math.max(0, _resolvePrimeBudget(engineProfile, { viaStartupHook }) - reserve);

  // Bulk sections yield to the budget before any directive does, lowest
  // priority first, each replaced by a pointer naming what went. The prime
  // that results is always shorter than the one that would have fit — and
  // always legible about being so.
  //
  // The Medusa contract is appended INSIDE this loop, not after it. It has its
  // own yielding behavior (#557) but it still occupies budget, so measuring the
  // prime without it and then appending would let a prime that "fit" overflow
  // on the way out — and stop yielding while sections were still available.
  const yieldOrder = sections
    .filter((s) => s && s.__primeYieldable === true)
    .sort((a, b) => a.priority - b.priority);
  //
  // The contract absorbs the squeeze FIRST — it shrinks, and finally reduces to
  // its own pointer, before any `_yieldable` section gives up its body. That is
  // deliberate, not a side effect of ordering: the contract is a static
  // protocol reference the agent can re-read on demand, while the sections
  // below it are this project's own accumulated state. Between two pieces of
  // bulk, the one that is identical for every project yields first.
  const yielded = new Set();
  const contract = medusaActive ? _readMedusaContract() : null;
  const renderWithContract = () => {
    const body = _renderPrimeSections(sections, yielded);
    if (!medusaActive) return body;
    // Room made by shortening a directive is never spent on contract text.
    const condensed = [...yielded].some((s) => s.condensedName);
    return body + '\n' + _medusaContractSection(maxChars - body.length - 1, { condensed, contract }).join('\n');
  };
  let prompt = renderWithContract();
  for (const section of yieldOrder) {
    if (prompt.length <= maxChars) break;
    yielded.add(section);
    prompt = renderWithContract();
  }
  // A large section giving way often frees more than was needed, so what still
  // fits comes back, the last to go first. Without this a section too small to
  // matter would be lost only because it stood earlier in the order.
  for (const section of [...yielded].reverse()) {
    yielded.delete(section);
    const restored = renderWithContract();
    if (restored.length <= maxChars) prompt = restored;
    else yielded.add(section);
  }
  if (yielded.size > 0) {
    const gone = yieldOrder.filter((s) => yielded.has(s));
    // Routine until the last in the order goes. That one reaches the session no
    // other way, and it always goes when the directives alone are over budget.
    const lost = yielded.has(yieldOrder[yieldOrder.length - 1]);
    log[lost ? 'warn' : 'info']('Prime sections yielded to the size budget', {
      project: project.name,
      maxChars,
      length: prompt.length,
      // Which sections went, not just how many — a count tells an operator
      // something was lost without telling them what to look for. A section's
      // first entry can be its whole text, so only its first line is named.
      yielded: gone.filter((s) => !s.condensedName).map((s) => s.lines[0].split('\n')[0]),
      condensed: gone.filter((s) => s.condensedName).map((s) => s.condensedName)
    });
  }

  // Early warning, fired while the prime still FITS. The two log lines around
  // it are lagging indicators: by the time they fire, content is already gone.
  // This one says the directives are close to filling the channel on their own,
  // which is the moment the operator's next rule edit starts costing them
  // content rather than headroom.
  const coreOnly = _renderPrimeSections(sections, new Set(yieldOrder));
  if (coreOnly.length >= maxChars * PRIME_CORE_ADVISORY_RATIO) {
    log.warn('Prime directives are approaching the channel budget on their own', {
      project: project.name,
      engine: engineProfile && engineProfile.id,
      coreChars: coreOnly.length,
      maxChars,
      pctOfBudget: Math.round((coreOnly.length / maxChars) * 100)
    });
  }

  // (The Medusa consumer contract is rendered last within `renderWithContract`
  // above and budgeted to the space that remains — #557. Bulk reference
  // material must yield to the directive sections, never displace them: when
  // the contract was embedded mid-prime, a blind tail truncation silently cut
  // every directive after it, and a bypass-mode session booted with a
  // mission-shaped prime and no wait-for-confirmation.)

  // Everything yieldable has already yielded, so an overflow here means the
  // DIRECTIVES alone no longer fit. Say so, in the prime, and ship them whole:
  // a slice would silently drop whichever directive sorted last, which is
  // exactly the failure this replaced.
  if (prompt.length > maxChars) {
    log.warn('Prime exceeds the channel budget after all bulk sections yielded', {
      project: project.name, engine: engineProfile && engineProfile.id, maxChars, length: prompt.length
    });
    // Only name the on-disk copy on the path that actually writes one:
    // `_writePrimeFile` runs for silent prime, and `_removePrimeFile` DELETES
    // it otherwise — so promising that path on the paste channel would point
    // the reader at a file that is not there. Absolute, because a relative path
    // is ambiguous the moment the reader's cwd is not the project root.
    const complete = viaStartupHook
      ? ` The complete text is on disk at ${tcProjectFiles.resolveIn(project.path, tcProjectFiles.SESSION_PRIME_RELPATH)}.`
      : '';
    prompt += '\n\n_(This prime exceeds the ' + maxChars + '-character budget of the channel '
      + 'carrying it. Nothing was cut, but the consumer may truncate it — if this text ends '
      + 'mid-sentence, that is why.' + complete + ')_\n';
  }

  return prompt;
}

/**
 * Render the four launch steps a `tc start` sequence serves.
 *
 * Same sections as the pushed prime, grouped by step and never yielded: a pull
 * is paginated rather than budgeted, so required content is served whole.
 * @param {object} project - Project record from store
 * @param {object} engineProfile - Engine profile
 * @param {object} [options] - As for `generatePrimePrompt`, plus:
 *   `preflight` (the verdict step 3 states) and `ruleDrift` (what changed in the
 *   governing text since the handoff). **Both fail silent when omitted**: the step
 *   still renders, simply without that section, so a caller that forgets `ruleDrift`
 *   produces a step 3 indistinguishable from a launch with no drift to report —
 *   while the READY gate, reading the frozen value, still demands a reconciliation
 *   for drift whose explanation is missing from the text the agent was handed.
 *   A revision re-render must pass it through for exactly that reason.
 * @returns {{identity: string, governance: string, state: string, task: string}}
 */
function renderLaunchSteps(project, engineProfile, options = {}) {
  const { sections } = _collectPrimeSections(project, engineProfile, { ...options, mode: 'pull' });
  const out = {};
  for (const id of LAUNCH_STEP_IDS) {
    out[id] = _renderPrimeSections(sections.filter((s) => s.step === id).map((s) => s.value), new Set());
  }
  return out;
}

/**
 * The global rules, as a pull serves them.
 * @returns {string[]}
 */
function _globalRulesLines() {
  const text = String(store.globalRules.load() || '').trim();
  return [
    '## Global rules',
    'These TangleClaw rules apply to every project on this install.',
    // #3453 — the same digest a generated carrier header stamps
    // (`lib/engines.js#_globalRulesDigestLine`), so this receipt and a
    // push-delivered carrier can be compared without re-hashing either.
    `Digest \`${engines.globalRulesDigestShort()}\`.`,
    '',
    text || '_No global rules are configured on this install._',
    ''
  ];
}

/**
 * The preflight verdict stored on the sequence, and what it means.
 * @param {{verdict: string, reason?: string}|undefined} preflight
 * @returns {string[]}
 */
function _preflightLines(preflight) {
  const verdict = preflight && typeof preflight.verdict === 'string'
    ? preflight.verdict
    : PREFLIGHT_VERDICTS.NOT_EVALUATED;
  const reason = preflight && preflight.reason ? preflight.reason : 'no reason was recorded';
  const meaning = verdict === PREFLIGHT_VERDICTS.NOT_EVALUATED
    ? 'Nothing is known about the previous session\'s handoff either way. Do not read this as a clean handoff.'
    : 'Act on this verdict before proposing any work.';
  return ['## Launch preflight', `Verdict: \`${verdict}\` — ${reason}.`, meaning, '', ..._fleetHealthLines(preflight && preflight.fleetHealth)];
}

/**
 * Render the frozen fleet-health result and operator choice for the launch.
 * The decision and evidence are stored with the sequence; a rules revision
 * therefore cannot silently drop the prompt or change what was checked.
 * @param {object|null} result
 * @returns {string[]}
 */
function _fleetHealthLines(result) {
  if (!result) return [];
  const lines = ['## Coordinator fleet health', launchPreflightDecision.renderFleetHealthPrompt(result)];
  for (const sibling of (result.siblings || []).slice(0, 10)) {
    const facts = [`state=${sibling.clean ? 'clean' : (sibling.unavailable ? 'unknown' : 'attention')}`];
    if (Array.isArray(sibling.issues) && sibling.issues.length) facts.push(`evidence=${sibling.issues.join('; ')}`);
    lines.push(`- ${sibling.name} (project ${sibling.projectId}): ${facts.join(' | ')}`);
  }
  if ((result.siblings || []).length > 10) lines.push(`- ${(result.siblings || []).length - 10} additional lane record(s) are stored with this launch.`);
  if (result.requiresReconciliation) {
    lines.push('HITL gate: the task step stays withheld until an Operator clears this launch recovery. Proceeding as-is still requires the Operator’s explicit clearance.');
  }
  lines.push('');
  return lines;
}

/** The live singleton is read from server.js only after its module has loaded. */
function _fleetActivityObserverGet() {
  try {
    const serverPath = require.resolve('../server');
    const server = require.cache[serverPath] && require.cache[serverPath].exports;
    const observer = server && server._activityObserver;
    return observer && typeof observer.get === 'function' ? observer.get.bind(observer) : null;
  } catch {
    return null;
  }
}

/**
 * The reattach directive for a launch that follows a dormant-methodology
 * session (#1738).
 *
 * Renders only when the previous handoff recorded `capability-unavailable` AND
 * this launch's engine can run the methodology for this project. Anything else
 * says nothing: a launch on another engine that cannot run it has nothing to
 * revalidate with, and a previous session that measured has nothing to repair.
 *
 * Instructional by design. TangleClaw cannot observe `/prawduct:doctor`
 * passing, so the section says the authority is withheld by the agent until it
 * does, rather than claiming a gate it does not hold.
 *
 * @param {{disposition: string, engineId: (string|null)}|null} record - From the handoff
 * @param {object} project - Project record
 * @param {object} engineProfile - This launch's engine profile
 * @returns {string[]}
 */
function _methodologyReattachLines(record, project, engineProfile) {
  if (!record || record.disposition !== 'capability-unavailable') return [];
  const now = governance.methodologyCapability(project.path, { engineId: engineProfile && engineProfile.id });
  if (now.disposition !== 'available') return [];
  const was = record.engineId || 'an unknown';
  return [
    '## Prawduct state was dormant',
    `The previous session ran on the ${was} engine, which cannot run the Prawduct plugin. Its wrap left this project's Prawduct onboarding, plans, history and evidence untouched, ran no Prawduct gates, and withheld merge and release authority.`,
    'Before any methodology work — building against a plan, the Critic, a PR, a merge or a release — run `/prawduct:doctor` to revalidate this already-onboarded project. Never run `/prawduct:onboard`: it is for a new project and would treat preserved state as absent. Apply only the repairs Doctor previews and the owner confirms. If Doctor cannot load because the plugin itself is not installed, restore it through Prawduct\'s supported installation path, keeping the existing project state, and then run Doctor.',
    'Treat methodology authority as withheld until Doctor passes. TangleClaw cannot see Doctor\'s result, so this is yours to hold, not a gate it enforces, and nothing here means Doctor has passed or authority is restored. The previous handoff keeps its record as written; a later wrap whose preflight measures on this engine records a new result.',
    ''
  ];
}

/**
 * What changed in the governing text since the previous session's handoff
 * (car 21.10, §2.4 step 3).
 *
 * Always renders when a comparison was possible, including when nothing moved:
 * "no drift" is a finding the agent should be able to rely on, and a section
 * that appears only on bad news is one whose absence means nothing. Same
 * reasoning as the stranded-wraps section one block down.
 * @param {object|null} drift - From `launch-rule-drift.diffRuleManifests`
 * @returns {string[]} The section, or an empty array when there was nothing to compare
 */
function _ruleDriftLines(drift) {
  if (!drift) return [];
  const lines = ['## Rule drift since the last handoff'];

  // A measurement that was attempted and lost is not a clean slate, and the
  // two used to render identically — as no section at all.
  if (drift.unavailable) {
    lines.push(`Not compared — ${drift.unavailable}. Treat the rules in force now as possibly different from the ones the previous session worked under.`);
    return [...lines, ''];
  }

  if (!drift.recorded) {
    lines.push('The previous session\'s handoff recorded no governing sources, so nothing here can be compared.');
    return [...lines, ''];
  }

  const label = (row) => `- **${row.label}** (${row.source})`;
  if (drift.hasDrift) {
    lines.push('These governing sources changed since the handoff was written. Read them before acting on the previous session\'s next action:');
    lines.push('');
    for (const row of drift.added) lines.push(`${label(row)} — **added**`);
    for (const row of drift.removed) lines.push(`${label(row)} — **removed**`);
    for (const row of drift.changed) {
      const versions = row.fromRevision != null && row.toRevision != null
        ? ` (revision ${row.fromRevision} → ${row.toRevision})`
        : '';
      lines.push(`${label(row)} — **changed**${versions}`);
    }
    lines.push('');
  } else {
    // Named, never blanket, and named from the VERDICT rather than from
    // `comparedSources`. The old wording spoke for all three sources whenever
    // `hasDrift` was false, and the next line retracted it; narrowing it to
    // the compared set was still too wide, because a source that was compared
    // but only partly readable cannot carry "nothing changed" either. Only a
    // source whose verdict is literally `unchanged` is spoken for here.
    const settled = Object.entries(drift.perSource)
      .filter(([, s]) => s === ruleDriftOf.SOURCE_STATES.UNCHANGED).map(([source]) => source);
    if (settled.length > 0) {
      lines.push(`Nothing changed in ${settled.join(', ')} since the handoff was written.`);
    }
  }

  // Said per source and per DIRECTION. A source the handoff never recorded and
  // one this launch could not read are both uncomparable, for opposite
  // reasons: one sends the operator to the previous session, the other to this
  // machine. Folding either into the sentence above states a measurement
  // nobody took.
  const bySource = (state) => Object.entries(drift.perSource)
    .filter(([, s]) => s === state).map(([source]) => source);

  const unrecorded = bySource(ruleDriftOf.SOURCE_STATES.NOT_RECORDED);
  if (unrecorded.length > 0) {
    lines.push(`Not compared — the handoff recorded nothing about ${unrecorded.join(', ')}, so this launch cannot say whether they changed.`);
  }

  // Two lines, because they send the reader to two different machines. Saying
  // "the server log names what failed" about a file that failed at the
  // PREVIOUS wrap points at a log that says nothing.
  const unmeasured = drift.unmeasured || { before: [], after: [] };
  const atWrap = [...new Set([...bySource(ruleDriftOf.SOURCE_STATES.UNREADABLE_AT_WRAP), ...unmeasured.before])];
  const now = [...new Set([...bySource(ruleDriftOf.SOURCE_STATES.UNREADABLE_NOW), ...unmeasured.after])];
  if (atWrap.length > 0) {
    lines.push(`Partly uncompared — the previous session's wrap recorded ${atWrap.join(', ')} but could not read part of it, so there is nothing on its side to compare against. Anything named above still changed; what is NOT named may have changed too.`);
  }
  if (now.length > 0) {
    lines.push(`Partly uncompared — this launch could not read part of ${now.join(', ')}, so drift there is unknown even though the handoff recorded it. This machine's server log names what failed. Anything named above still changed; what is NOT named may have changed too.`);
  }
  return [...lines, ''];
}

/**
 * The engine's config file and the shared documents this project can reach.
 * A read failure is said in the section rather than dropping it.
 * @param {object} project - Project record
 * @param {object} engineProfile - Engine profile
 * @returns {string[]}
 */
function _configAndSharedDocsLines(project, engineProfile) {
  const file = engines.configFilenameOf(engineProfile);
  const lines = ['## Engine config and shared documents'];
  lines.push(file
    ? `This engine reads project configuration from \`${file}\` at the project root. TangleClaw regenerates its managed block at every launch.`
    : 'This engine declares no project configuration file, so nothing reaches this session that way.');
  try {
    const docs = store.sharedDocs.listForProject(project.id);
    if (docs.length === 0) {
      lines.push('No shared documents are registered for this project\'s groups.');
    } else {
      lines.push('Shared documents registered for this project\'s groups:');
      for (const doc of docs) lines.push(`- ${doc.name} — ${doc.filePath}`);
    }
  // prawduct:allow prawduct/broad-except -- a launch step must render even when the shared-docs read fails
  } catch (err) {
    log.warn('Shared documents unavailable for the launch step', { project: project.name, error: err.message });
    lines.push(`Shared documents could not be read (${err.message}); run \`tc docs\` to list them.`);
  }
  lines.push('');
  return lines;
}

/**
 * Where the Resume block's text comes from (#1675), most trustworthy first.
 *
 * 1. The publication the launch verdict read (`options.handoffResume`, from
 *    `launch-preflight-context#evaluate`). Its text is the text that
 *    publication vouches for.
 * 2. The continuity index, UNBOUND: no publication this launch checked vouches
 *    for it, and every wrap that reaches its continuity step rewrites it —
 *    including one that then blocked, was cancelled or had its handoff
 *    abandoned. Shown, because it may be the only continuity there is, and
 *    labelled, because unlabelled it read as the last session's handoff.
 *
 * A publication with nothing to resume (no where-we-are, no next action)
 * yields no Resume block, as an empty index always has.
 *
 * @param {object} project - Project record
 * @param {object} options - Prime options; `handoffResume` when the launch evaluated one
 * @returns {object|null} `{origin, currentState, nextAction, freshness, ...provenance}`
 */
function _resumeSource(project, options) {
  const picked = options && options.handoffResume;
  if (picked && typeof picked === 'object') {
    const r = picked.resume || {};
    if (!r.currentState && !r.nextAction) return null;
    return {
      origin: 'publication',
      currentState: r.currentState || '',
      nextAction: r.nextAction || '',
      freshness: r.freshness || {},
      publicationId: picked.publicationId,
      digest: picked.digest || null,
      kind: picked.kind,
      sessionId: picked.sessionId,
      stagedAt: picked.stagedAt || null,
      verdict: picked.verdict || null,
      newerSession: picked.newerSession || null,
      note: picked.note || null
    };
  }
  const index = continuity.readIndex(project.path);
  if (!index) return null;
  return {
    origin: 'unbound-index',
    currentState: index.currentState,
    nextAction: index.nextAction,
    freshness: index.freshness || {}
  };
}

/**
 * The provenance lines the Resume block opens with (#1675).
 *
 * Stated before the recorded text, and for every source, because it is what
 * decides how far that text can be trusted: a publication's identity and exact
 * staging time let a reader date it against what has happened since, and a
 * source that is older than the latest session, or bound to no publication at
 * all, has to say so before anything is proposed from it.
 * @param {object} source - From `_resumeSource`
 * @returns {string[]}
 */
function _resumeProvenanceLines(source) {
  if (source.origin !== 'publication') {
    return [
      'Source: the continuity index, UNBOUND — no published handoff vouches for it, and a later '
        + 'failed or cancelled wrap may have rewritten it. Verify it; it is not a handoff.',
      ''
    ];
  }
  const shortDigest = source.digest ? `, digest ${source.digest.slice(0, 12)}` : '';
  const lines = [
    `Source: handoff publication \`${source.publicationId}\` (${source.kind}${shortDigest}) from session ${source.sessionId}, `
      + `staged ${source.stagedAt || 'at an unrecorded time'}; launch verdict \`${source.verdict || 'unknown'}\`.`
  ];
  if (source.newerSession) {
    lines.push(`This is OLDER than the latest session: session ${source.newerSession.id} `
      + `(${source.newerSession.status || 'status unknown'}) ran after it, and that session's work is not in this handoff.`);
  }
  if (source.note) lines.push(`Note: ${source.note}.`);
  lines.push('');
  return lines;
}

/**
 * The task step when there is no resume directive to serve.
 * @param {object|null} resume - The resume source (`_resumeSource`), if one exists
 * @param {string|undefined} continuityMode - The launch's continuity mode
 * @returns {string[]}
 */
function _noResumeLines(resume, continuityMode) {
  const why = resume && continuityMode === 'fresh'
    ? 'This launch was started fresh, so the previous session\'s next action is deliberately not offered.'
    : 'No previous session recorded a next action.';
  return ['## Task', `${why} Ask the operator what to work on before starting anything.`, ''];
}

/**
 * Where the project's plans are, with the route that gives each one's
 * shareable link.
 * @param {object} project - Project record
 * @returns {string[]}
 */
function _planPointerLines(project) {
  const lines = ['## Plans'];
  let plans;
  try {
    plans = planDocs.listPlans(project.path);
  // prawduct:allow prawduct/broad-except -- a launch step must render even when the plans directory cannot be read
  } catch (err) {
    // A failed read is not an absence. Saying both — "could not be read" and
    // "no plan files are present" — would have the step contradict itself and
    // let a reader take the second sentence as the answer.
    lines.push(`The plans directory could not be read (${err.message}); ask the operator where this project's plans are.`);
    lines.push('');
    return lines;
  }
  if (plans.length === 0) {
    lines.push('No plan files are present in this project.');
  } else {
    lines.push(`Plan files in this project (\`GET ${_apiOrigin() || API_ORIGIN_PROSE_FALLBACK}/api/projects/${project.id}/plans\` gives each one's shareable link; hand the operator that link, never a path):`);
    for (const plan of plans.slice(0, PLAN_POINTER_LIMIT)) lines.push(`- ${plan.path}`);
    if (plans.length > PLAN_POINTER_LIMIT) lines.push(`- …and ${plans.length - PLAN_POINTER_LIMIT} more, listed by the route above.`);
  }
  lines.push('');
  return lines;
}

/**
 * The one startup action the Medusa section's "do not act at session start"
 * permits (#1874): a message this project's own rules require once the session
 * is ready. Deliberately narrow — the send and the one recipient lookup it
 * needs, nothing that reads the inbox or explores the roster — because the
 * general prohibition exists to stop boot-time switchboard exploration, and a
 * rule-required ping is not that. Kept short and appended to that bullet rather
 * than a bullet of its own: every character here is prime budget, and bulk
 * context yields to it.
 *
 * Two forms, because "ready" means different things. A launch with a `tc start`
 * sequence is ready once it attests; a launch without one has nothing to attest
 * (`tc start ready` answers 409 there), so its form must not name that command.
 * @type {{sequence: string, noSequence: string}}
 */
const MEDUSA_STARTUP_EXCEPTION = Object.freeze({
  sequence: " **One exception:** a startup message your project's rules require — send "
    + 'exactly that after `tc start ready`, looking up only its named recipient; nothing else.',
  noSequence: " **One exception:** a startup message your project's rules require — send "
    + 'exactly that once you have read this context, looking up only its named recipient; nothing else.'
});

/**
 * How this project's sessions reply to a Medusa message: the operator's own
 * wording where the project sets one (#2402, a fleet that answers by direct
 * input instead of `tc message send`), otherwise the `tc` command.
 * @param {object} project - Project record.
 * @returns {string}
 */
function _medusaReplyInstruction(project) {
  try {
    const projConfig = require('./project-config').load(project.path);
    const custom = require('./project-config').resolveReplyGuidance(projConfig).text;
    if (custom) return custom;
  } catch (err) {
    log.warn('Could not resolve replyGuidance for the Medusa prime section; using the default', {
      project: project && project.name, error: err.message
    });
  }
  return '`tc message send [--in-reply-to <id>] <to> <text>`';
}

/**
 * Build the Medusa switchboard participation section of the prime prompt
 * (MED-2K9P v2 T1): the session's workspace identity and the participant role
 * instruction (design §3 — "the agent is the client"). The consumer contract
 * — the third leg of identity + role + contract — is NOT rendered here: it is
 * bulk reference material appended at the END of the prime by
 * `_medusaContractSection`, budgeted against the channel budget so it can never
 * displace directive sections (#557 — before the split, the embedded contract
 * overran the budget mid-prime and the tail truncation of the day silently cut
 * the Resume wait-guard and wrap instructions).
 * @param {object} project - Project record (needs `name`).
 * @param {string} workspaceId - The pre-minted workspace id for this launch.
 * @param {boolean} hasSequence - This prime names a `tc start` sequence, so
 *   "ready" means the attestation; picks the startup exception's form.
 * @returns {string[]} Prime section lines.
 */
function _medusaPrimeSection(project, workspaceId, hasSequence) {
  const proj = encodeURIComponent(project.name);
  const replyInstruction = _medusaReplyInstruction(project);
  const lines = [];
  lines.push('## Medusa Switchboard — session messaging');
  lines.push(
    'This project opted into Medusa session-to-session messaging. You are a '
    + 'Medusa participant: other agent sessions can message you, and you can '
    + 'message them.'
  );
  lines.push(`- **Your workspace id:** \`${workspaceId}\` — you send and receive under this identity. TangleClaw registers it for you at launch.`);
  lines.push(
    '- **Role:** when a message arrives in your inbox, read it, act on it, and '
    + 'reply to the sender over the same channel. Keep responding until the '
    + 'initiator closes the exchange — the initiator ends the conversation, '
    + 'never you.'
  );
  lines.push(
    '- **This section is context, not a task:** do NOT act on it at session '
    + 'start — no inbox checks, roster fetches, or switchboard exploration '
    + 'unprompted. Participate only when a message actually arrives '
    + '(TangleClaw nudges you when one does) or when the operator asks.'
    + (hasSequence ? MEDUSA_STARTUP_EXCEPTION.sequence : MEDUSA_STARTUP_EXCEPTION.noSequence)
  );
  lines.push(
    '- **How to interact:** TangleClaw already runs your WebSocket listener — '
    + 'do NOT register your own WS connection for this workspace id (two '
    + 'consumers on one id fight over the queue). Use the TangleClaw API '
    + `at ${_apiOrigin() || API_ORIGIN_PROSE_FALLBACK}: inbox `
    + `\`GET /api/sessions/${proj}/medusa/messages\`, mark read `
    + `\`POST /api/sessions/${proj}/medusa/read\` (after replying; a write needs your launch headers, which \`tc message ack <id>\` sends), send or reply `
    + `${replyInstruction}, peers `
    + `\`GET /api/sessions/${proj}/medusa/roster\`. The full consumer contract `
    + 'is appended at the end of this prime.'
  );
  lines.push(
    '- **If you are a coordinator (Architect, ProjectManager) bound to a rotation epoch (#2032):** '
    + 'the routes above are answered only when the call also carries `x-tangleclaw-engine-thread`; '
    + 'only `tc message ...` sends that header, so a raw call to them is refused once you have rotated.'
  );
  lines.push('');
  return lines;
}

/**
 * Resolve this instance's API origin, or null when it cannot be resolved.
 * Uses the same helper pair the generated engine configs use, for the same
 * reason: read what the server ACTUALLY serves rather than config intent.
 *
 * Returns null on failure rather than a prose fallback: this value feeds BOTH
 * prime prose and the pane's `TANGLECLAW_API` env, and an English sentence in
 * an env var sends `tc` fetching a sentence-shaped URL — a misdirected
 * diagnosis instead of an honest absence. Prose callers substitute their own
 * human fallback; the env caller omits the var, which `tc` reports loudly as
 * "not launched under TangleClaw".
 *
 * @returns {string|null} e.g. `http://localhost:3102`, or null
 */
function _apiOrigin() {
  try {
    const https = require('./https-setup');
    return `${https.effectiveServerProtocol(store.config.load())}://localhost:${https.effectiveServerPort(store.config.load())}`;
  } catch (err) {
    log.warn('Could not resolve the API origin', { error: err.message });
    return null;
  }
}

/**
 * Human fallback for prose call sites when the origin cannot be resolved.
 *
 * It used to say "the TangleClaw API base URL in your project guide". Since
 * #1619 the guide does not carry that URL — a committed carrier names no
 * origin — so the old wording pointed a session at a value that is no longer
 * there, and did so exactly when the origin could not be resolved. It now
 * names the launch environment, which is where the value actually lives.
 */
const API_ORIGIN_PROSE_FALLBACK = 'the `TANGLECLAW_API` value your launch exported';

/** Below this many chars a contract fragment is useless — omit the body and
 * point at the source doc instead of shipping a misleading stub (#557). */
const MEDUSA_CONTRACT_MIN_CHARS = 400;

/**
 * Read the Medusa consumer contract, once for a whole prime.
 * @returns {{text: (string|null), source: (string|null), tried: string[]}} As `medusa.readContract`.
 */
function _readMedusaContract() {
  // Passed as a thunk, not a call: resolving the checkout hits the project
  // store and can log a rejection, and an operator who took the remedy the
  // contract section recommends (MEDUSA_CONTRACT_PATH) should not still get a
  // per-launch warning naming their project on a launch that succeeded.
  return medusa.readContract({ medusaProjectPath: _medusaProjectPath });
}

/**
 * Build the Medusa consumer-contract section, budgeted to the space the
 * channel budget leaves (#557). Rendered LAST in the prime so bulk
 * reference material yields to directive sections, never the reverse. Three
 * honest outcomes: the full contract when it fits; a trimmed contract ending
 * in a truncation note naming the source doc; or — when the remaining budget
 * can't hold a useful fragment (< MEDUSA_CONTRACT_MIN_CHARS) — no body at
 * all, just a pointer to the source. An unresolvable contract keeps the T1
 * UNAVAILABLE note (never a silent omission).
 * @param {number} budget - Characters available. Always finite from
 *   `generatePrimePrompt` (every channel resolves to a number), and may be
 *   negative when the sections above already fill the budget — that falls
 *   through to the pointer branch, which is the intended outcome. Tests pass
 *   `Infinity` to exercise the unconstrained path.
 * @param {object} [options]
 * @param {boolean} [options.condensed=false] - A directive in this prime is in
 *   its short form, so the contract is named and nothing more.
 * @param {object} [options.contract] - The contract, where the caller has read it.
 * @returns {string[]} Prime section lines.
 */
function _medusaContractSection(budget, { condensed = false, contract = _readMedusaContract() } = {}) {
  const lines = [];
  if (condensed) return shortForms.medusaContract(contract.text ? contract.source : null);
  if (!contract.text) {
    // "identified", not "registered": a project named Medusa may well be
    // registered and still be rejected as the checkout (#873), and the operator
    // needs the override named to have any way to act on this.
    const tried = contract.tried.length > 0
      ? ` (tried: ${contract.tried.join(', ')})`
      : ' (no local Medusa checkout identified, and MEDUSA_CONTRACT_PATH is unset — set it to the contract doc to resolve this)';
    lines.push('### Medusa consumer contract — UNAVAILABLE');
    lines.push(
      `The contract doc could not be resolved at launch${tried}. The TangleClaw `
      + 'API endpoints above still work for inbox/send; for full protocol '
      + 'details see `docs/CONSUMER-CONTRACT.md` in the Medusa repository.'
    );
    lines.push('');
    return lines;
  }

  const heading = `### Medusa consumer contract (from \`${contract.source}\`)`;
  const guidance =
    'The public protocol reference — read it to understand envelopes, '
    + 'delivery semantics, and how non-TC consumers participate. Remember: '
    + 'inside this TC-managed session you interact via the TangleClaw API '
    + 'above, not by opening your own registration.';
  const trimNote = `[contract truncated to fit the prime size budget — full doc at ${contract.source}]`;
  const text = contract.text.trim();
  // Chars the section costs beyond the contract text itself: heading,
  // guidance, blank separator lines, and the joining newlines.
  const overhead = heading.length + guidance.length + 8;

  if (text.length + overhead <= budget) {
    lines.push(heading, guidance, '', text, '');
  } else if (budget - overhead - trimNote.length >= MEDUSA_CONTRACT_MIN_CHARS) {
    const keep = Math.floor(budget - overhead - trimNote.length - 2);
    lines.push(heading, guidance, '', text.slice(0, keep), '', trimNote, '');
  } else {
    lines.push(
      heading,
      `Omitted to fit the prime size budget — read the full doc at ${contract.source}. `
      + 'The TangleClaw API endpoints above cover inbox/send without it.',
      ''
    );
  }
  return lines;
}

/**
 * Project names that may hold the local Medusa checkout, tried in order and
 * matched case-insensitively (#3053). A name only finds a candidate; see
 * {@link _medusaProjectPath} for what establishes it.
 * @type {ReadonlyArray<string>}
 */
const MEDUSA_CHECKOUT_NAMES = Object.freeze(['medusa', 'medusa-pm']);

/**
 * Resolve the local Medusa switchboard checkout's path from the project store,
 * for consumer-contract resolution (MED-2K9P v2 T1).
 *
 * A case-insensitive name match finds a CANDIDATE; it never establishes
 * identity, because "Medusa" is a name any project may carry. The candidate is
 * accepted only if it actually holds the consumer contract at
 * `medusa.CONTRACT_RELATIVE_PATH` (#873: a third-party install had an unrelated
 * project named Medusa, and every opted-in session launched blaming that
 * project for a contract it was never supposed to have). Rejecting an
 * uncorroborated candidate is what keeps the honest-absence message honest —
 * it can then say no checkout was identified instead of naming a project as a
 * broken Medusa repository. It also refuses to inject whatever document happens
 * to sit at that path in a project we have no reason to trust.
 *
 * Identity is deliberately corroborated by the artifact rather than by a git
 * remote: a remote check misses forks and remote-less clones, and the contract
 * doc is the thing actually being resolved.
 *
 * Two names are tried, in order: `Medusa`, then `Medusa-PM` (#3053). A Medusa
 * checkout is often the workspace of a Medusa PM session and registered under
 * that name, which left every launch on such a host printing the contract as
 * UNAVAILABLE. `Medusa-PM` gets exactly the same corroboration as `Medusa`: a
 * name, either name, only ever finds a candidate. A checkout registered under
 * any other name — or not registered at all — is reached with the
 * `MEDUSA_CONTRACT_PATH` override, which `readContract` tries first.
 * @returns {string|null} Absolute path to a corroborated Medusa checkout, or null.
 */
function _medusaProjectPath() {
  try {
    for (const name of MEDUSA_CHECKOUT_NAMES) {
      const candidate = store.projects.getByNameCaseInsensitive(name);
      if (!candidate || !candidate.path) continue;

      // A project's name is whatever the operator typed, so it locates a
      // candidate and establishes nothing. A usable contract doc is the
      // corroboration: present, this is a Medusa checkout; absent, it is some
      // other project that happens to share the name, and we must not speak
      // about it as though it were the switchboard repository. `hasContract`
      // applies the same readable-and-non-blank test `readContract` accepts on,
      // so a candidate can never pass the vetting and then fail the read.
      if (medusa.hasContract(candidate.path)) return candidate.path;
      log.warn(
        `Project named "${candidate.name}" carries no usable consumer contract — not treating it as the switchboard checkout`,
        { path: candidate.path, expected: medusa.CONTRACT_RELATIVE_PATH }
      );
    }
    return null;
  } catch (err) {
    log.warn('Medusa project lookup failed during contract resolution', { error: err.message });
    return null;
  }
}

// ── Session Status ──

/**
 * Get session status for a project, including idle detection.
 *
 * THREE OF THESE FIELDS ARE TRI-STATE. `active`, `idle` and `lastOutputAge`
 * come back `null` when the read could not establish them — a wedged tmux
 * (#94/#144/#380) answers nothing, and reporting the plausible default would
 * state a fact nobody has. `incomplete` names whichever fields those are and is
 * present on EVERY answer (`[]` when nothing went short, never absent, so a
 * consumer reads its value instead of probing for the field); `cause` says why.
 *
 * Every null is falsy, so a consumer written before these states behaves as it
 * did — with ONE exception that consumers must know about: acting on a falsy
 * `active` means declaring the session over, which is a definite, irreversible
 * action on an unestablished read. Branch on `active === false`, not on
 * `!active`. `public/session.js` does.
 *
 * This route reports NO wrap state. A session holds `active` for the whole of
 * its wrap, and where a wrap is actually running is `lib/wrap-run-registry.js`
 * (#1034). Finalizing remains an action a client asks for — `POST
 * /wrap/complete` — never something a read performs (#910).
 *
 * @param {string} projectName - Project directory name
 * @param {{probe?: object, pane?: object, untracked?: object}|null} [asked] - What tmux said a moment ago, for a
 *   caller that must not wait for it here ({@link getSessionStatusAsync}): a `tmux.probeSessionAsync` answer with
 *   the `tmux.readPaneAsync` answer that goes with it, or, for a project with no session, the probe of a pane
 *   under its name. What is missing is asked right here.
 * @param {object} [options]
 * @param {boolean} [options.strict] - What is asked right here is asked strictly too ({@link tmux.probeSession}): a
 *   failure that is not tmux's own "it is not there" leaves the session unknown and records no crash
 * @returns {{ active: boolean|null,
 *             sessionId?: number, project: string, engine?: string,
 *             tmuxSession?: string, startedAt?: string, durationSeconds?: number,
 *             incomplete: string[], cause: string|null,
 *             idle?: boolean|null, lastOutputAge?: number|null,
 *             lastEngineError?: object, launchBlocker?: object|null,
 *             firstTurnDroppedOnRestart?: object|null,
 *             lastSession?: object }|null}
 *   `launchBlocker` is the engine startup dialog a live session is waiting
 *   behind (#2128), and `lastSession.launchBlocker` the one an ended session
 *   was behind; both `null` when there is none. `firstTurnDroppedOnRestart`
 *   (#2193) is set once a restart is confirmed to have dropped this launch's
 *   first turn behind that same dialog — the latest such record, or `null`.
 */
function getSessionStatus(projectName, asked = null, { strict = false } = {}) {
  const project = store.projects.getByName(projectName);
  if (!project) return null;

  const active = store.sessions.getActive(project.id);
  if (active) {
    // Web UI sessions — health-based status, no tmux
    if (active.sessionMode === 'webui') {
      const startedMs = _parseSqliteUtcMs(active.startedAt);
      const durationSeconds = Number.isFinite(startedMs)
        ? Math.floor((Date.now() - startedMs) / 1000)
        : 0;

      // Reconstruct iframeUrl from connection config for reconnects
      let iframeUrl = null;
      if (active.engineId && active.engineId.startsWith('openclaw:')) {
        const connId = active.engineId.split(':')[1];
        const conn = store.openclawConnections.get(connId);
        if (conn) {
          const tokenParam = conn.gatewayToken ? `#token=${encodeURIComponent(conn.gatewayToken)}` : '';
          iframeUrl = `/openclaw/${encodeURIComponent(projectName)}/chat?session=main${tokenParam}`;
        }
      }

      return {
        active: true,
        sessionId: active.id,
        project: projectName,
        engine: active.engineId,
        sessionMode: 'webui',
        tmuxSession: null,
        startedAt: active.startedAt,
        durationSeconds,
        // Present, and empty, because nothing here went short: a webui session
        // has no pane, so terminal-idle is not a reading this branch failed to
        // take — it is a question that does not apply, and `false` is this
        // subsystem's own answer rather than a wedged tmux's. `incomplete` is
        // for reads that could not establish a fact, and there was no such read.
        incomplete: [],
        cause: null,
        idle: false,
        lastOutputAge: 0,
        iframeUrl
      };
    }

    // Is the tmux session actually alive — and did tmux say so, or say nothing?
    //
    // THIS IS A READ THAT WRITES, which is why it cannot use the plain boolean.
    // `hasSession` answers false both for a pane that is gone and for a tmux
    // server too wedged to reply, and this branch PERSISTS that answer: one
    // poll from an open session page during a wedge marks a running session
    // crashed, and the row does not come back when tmux recovers. A status read
    // may not record a death it did not observe (#900).
    //
    // One probe, not two: the old shape asked `hasSession` again inside the
    // else-branch, spawning a second tmux for a question already answered.
    const given = asked && asked.probe ? asked : null;
    const probe = active.tmuxSession ? (given ? given.probe : _probeStoredTmuxSession(project, active, { strict })) : null;
    const pane = (given && given.pane) || null;
    // Re-arm on ANY answer, before branching on what the answer was. A probe
    // that replied is evidence the pane is reachable again however it replied,
    // so the next silence is a new incident and must be loud. Placed here
    // rather than in the reachable branch because the crashed branch answered
    // too — and because a key left behind for a session that has ended would
    // accumulate for the life of the process.
    if (probe && probe.answered) conditionLog.resolved(`session-unreachable:${active.id}`);
    if (probe && probe.answered && !probe.live) {
      // tmux died unexpectedly — mark as crashed so frontend detects session end
      store.sessions.markCrashed(active.id, 'tmux session died');
      clearIdleCache(active.tmuxSession);
      // Release the Medusa presence too (#1000). The other two end paths — an
      // explicit kill and a wrap teardown — already do this; a session that
      // simply died did not, so its listener kept its WebSocket open and its
      // workspace stayed in the roster reporting `connected: true`.
      //
      // That is worse than a stale record: the leaked listener is a LIVE
      // consumer. A peer addressing the dead workspace gets `{"status":
      // "received"}` back from the hub and the message is filed into an inbox
      // no agent will ever read — a delivery that genuinely succeeded, to a
      // ghost. Nothing anywhere reports a problem, and the peer that restarted
      // has lost its context and cannot tell you it never heard from you.
      //
      // Sits beside `markCrashed` deliberately: the same branch that persists
      // "this session has ended" is the one that must release what it held.
      _teardownMedusa(project, active);
      _releaseStartupChannel(active, 'tmux session died');
      log.warn('Active session tmux died', { project: projectName, session: active.id });
      // Fall through to the lastSession check below
    } else {
      if (probe && !probe.answered) {
        conditionLog.report(`session-unreachable:${active.id}`, 'warn',
          'Could not establish whether this session is still live — leaving the '
          + 'record alone rather than marking it crashed',
          { project: projectName, session: active.id, cause: probe.cause });
      }
      // Reaching the pane is what produces idle and lastOutputAge, so a pane we
      // could not reach leaves both unestablished — NULL, never `false`/`0`.
      //
      // Those two together are the reading for a pane that just produced output,
      // which is the opposite of the truth here and points the wrong way: it
      // says the session is busy when what is actually true is that we cannot
      // see it. The session page reads `idle` as its wrap-completion signal, so
      // a definite "not idle" is a wrong answer to the question it is asking.
      // `null` is falsy, so every consumer that has not learned about this state
      // behaves exactly as it did before it existed.
      //
      // A null probe means no `tmuxSession` on the row, so nothing was asked —
      // which is not the same as an answer. Folded in here so the invariant
      // holds by CONSTRUCTION rather than by an argument about who creates rows:
      // reporting `false`/`0` with `incomplete: []` would affirmatively claim
      // both were established on a branch that asked nothing at all.
      const unreachable = !probe || !probe.answered;
      let idle = unreachable ? null : false;
      let lastOutputAge = unreachable ? null : 0;
      let idleReason = null;

      if (probe && probe.live) {
        // The CHIME reads this. A staleness timer dings through any quiet
        // stretch, so this site asks the stronger question — does the pane
        // look like it is at its prompt, and has it held still — through the
        // gate the wake monitor already uses. `detectAtPrompt` degrades to
        // `detectIdle` rather than to an unknown, so an unprofiled engine keeps
        // the output-staleness behaviour instead of losing its chime.
        const idleInfo = _oncePerReading(given, () => detectAtPrompt(active.tmuxSession, active.engineId, pane));
        idle = idleInfo.idle;
        lastOutputAge = idleInfo.lastOutputAge;
        idleReason = idleInfo.reason;
        // An operator on an engine with no wake profile gets the OLD behaviour.
        // Unsaid, they cannot tell that from the stated residual and would
        // reasonably re-report the same bug against code that never ran for
        // them. Reported once per condition, not once per poll.
        if (typeof idleReason === 'string' && idleReason.startsWith('staleness:')) {
          conditionLog.report(`idle-gate-degraded:${active.id}`, 'info',
            'Chime idle detection fell back to output staleness', {
              session: active.id, engine: active.engineId, reason: idleReason
            });
        } else {
          conditionLog.resolved(`idle-gate-degraded:${active.id}`);
        }
      }

      const startedMs = _parseSqliteUtcMs(active.startedAt);
      const durationSeconds = Number.isFinite(startedMs)
        ? Math.floor((Date.now() - startedMs) / 1000)
        : 0;

      // A stored blocker is checked against the pane before it is served
      // (`liveLaunchBlocker`), but only on a pane tmux confirmed: one it could
      // not answer for keeps what is recorded.
      const launchBlocker = probe && probe.live
        ? liveLaunchBlocker(active, project, { pane })
        : (active.launchBlocker || null);
      // The newest recorded drop, if any (#2193, Addendum A483-R5) — `query`
      // orders newest first, so `[0]` is the latest restart's own record.
      // `0` `server.js` edits: this route already returns whatever this
      // function returns, so adding the field here is the whole change.
      const droppedEvent = store.activity.query({
        sessionId: active.id, eventType: FIRST_TURN_DROPPED_ON_RESTART_EVENT, limit: 1
      })[0] || null;

      return {
        active: true,
        sessionId: active.id,
        project: projectName,
        engine: active.engineId,
        tmuxSession: active.tmuxSession,
        startedAt: active.startedAt,
        durationSeconds,
        // Empty on the healthy path, not absent — a field that appears only on
        // failure makes every consumer probe for its existence instead of
        // reading its value.
        wakeBlock: probe && probe.live ? medusaWake.wakeBlockFor(active) : null,
        incomplete: unreachable ? ['idle', 'lastOutputAge'] : [],
        cause: (probe && probe.cause) || null,
        idle,
        lastOutputAge,
        // Which gate answered. `staleness:*` means the strong at-rest gate did
        // not apply (unprofiled engine, uncapturable pane) and this session is
        // on the pre-#1180 behaviour — a fact the operator otherwise has no
        // way to learn, and would re-report the same bug over.
        idleReason,
        // The engine's own last API error (#261), recorded by the engine-error
        // monitor's pane scan and cleared once the pane moves past it. Null
        // on the healthy path, not absent.
        lastEngineError: engineErrors.get(active.id),
        // A Codex model known to be unsupported under the detected auth mode
        // (#260), checked before the user's first prompt would otherwise hit
        // a raw 400 from the OpenAI API. Null for every non-Codex engine and
        // whenever the model/auth pairing is not confidently known to be bad
        // — see `codex-preflight.js`'s unknown-stays-unknown contract. Not
        // absent on any path.
        codexModelWarning: active.engineId === 'codex'
          ? codexPreflight.toCodexModelWarning(codexPreflight.checkCodexModelCompatibility())
          : null,
        // An engine startup dialog nobody has answered (#2128): the launch is
        // up, and TangleClaw is typing nothing into it. Null on the healthy
        // path, not absent.
        launchBlocker,
        // A restart dropped this launch's first turn behind the dialog above
        // (#2193): null on the healthy path, not absent, same as `launchBlocker`.
        firstTurnDroppedOnRestart: droppedEvent ? droppedEvent.detail : null
      };
    }
  }

  // No DB session but tmux session exists (launched outside v3 or DB out of sync)
  //
  // A READ-ONLY question about a pane, so it asks with the probe rather than
  // the boolean. `hasSession` answers false both for a pane that is gone and
  // for a tmux server too wedged to reply, and the fall-through below states an
  // absence — so a wedge made an untracked-but-running session disappear from
  // this route entirely. No issue named this site; it is the same defect as
  // #905/#907 one branch further down, found while fixing them.
  const tmuxName = tmux.toSessionName(projectName);
  // An answer brought along was given for a project without a session, so it
  // does not count where one was found above and has just been declared dead.
  const untrackedProbe = (!active && asked && asked.untracked) || tmux.probeSession(tmuxName, { strict });
  if (untrackedProbe.live) {
    return {
      active: true,
      project: projectName,
      engine: null,
      tmuxSession: tmuxName,
      startedAt: null,
      durationSeconds: null,
      // NOT `false`/`0`. This branch never measured either — it has no DB row to
      // date from and does not call `detectIdle` — so it was stating the reading
      // for a pane that just produced output on the strength of nothing at all.
      incomplete: ['idle', 'lastOutputAge'],
      cause: null,
      idle: null,
      lastOutputAge: null,
      untracked: true
    };
  }
  // On a machine without tmux there is no pane to be unsure about: that is "no session".
  if (!untrackedProbe.answered && !untrackedProbe.noTmux) {
    // Neither "a session is running" nor "there is none" — say so, rather than
    // picking the one that happens to be the current default. `active: null`
    // with the field named is the shape #900 settled for exactly this.
    //
    // `lastSession` is still reported. It comes from the database, which a
    // wedged tmux cannot affect, so withholding it would have this branch
    // discard something that WAS established — the opposite error to the one it
    // exists to prevent, and the previous fall-through did return it.
    const priorSession = store.sessions.getLatest(project.id);
    return {
      active: null,
      project: projectName,
      incomplete: ['active'],
      cause: untrackedProbe.cause,
      lastSession: priorSession ? {
        sessionId: priorSession.id,
        status: priorSession.status,
        endedAt: priorSession.endedAt,
        durationSeconds: priorSession.durationSeconds,
        wrapSummary: priorSession.wrapSummary,
        launchBlocker: priorSession.launchBlocker || null
      } : null
    };
  }

  // No active session — return last session info. tmux ANSWERED that nothing is
  // there, or is not installed, so this absence is established rather than
  // assumed, and `incomplete` is empty on that basis rather than by omission.
  const lastSession = store.sessions.getLatest(project.id);
  const result = {
    active: false,
    project: projectName,
    incomplete: [],
    cause: null,
    lastSession: null
  };

  if (lastSession) {
    result.lastSession = {
      sessionId: lastSession.id,
      status: lastSession.status,
      endedAt: lastSession.endedAt,
      durationSeconds: lastSession.durationSeconds,
      wrapSummary: lastSession.wrapSummary,
      // What the session was stuck behind when it ended, if anything (#2128).
      // A `crashed` row with one of these died at an unanswered startup dialog.
      launchBlocker: lastSession.launchBlocker || null
    };
  }

  return result;
}

// ── Idle Detection ──

// Cache of last captured output per session, for change detection
const _lastOutput = new Map();

/**
 * A pane's tail at one depth: cut from a reading made before, or read here.
 * Both kinds of reader feed the same digests, so the depth must be the same.
 * @param {string} tmuxSession - tmux session name
 * @param {number} lines - Lines above the screen
 * @param {object|null} pane - A `tmux.readPaneAsync` answer made with at least as many lines, or null to read now
 * @returns {{lines: string[], alternateScreen: boolean}}
 */
function _tailOf(tmuxSession, lines, pane) {
  return pane ? tmux.capAtDepth(pane, lines) : tmux.capturePane(tmuxSession, { lines });
}

/** Milliseconds one look for a status may take, for all it asks tmux; waiting for its turn, a second look and a question asked on the spot are not in it. */
const STATUS_TIMEOUT_MS = 5000;

/**
 * What a session's status needs from tmux, asked without holding the server's
 * thread and bounded by {@link STATUS_TIMEOUT_MS} as a whole.
 *
 * Only two answers are handed on: the pane is there and this is what it shows,
 * or what it shows is not known. "The session is gone" is not one of them. On that
 * answer the status records a crash, and a session behind the attach proxy is
 * recovered, so {@link getSessionStatus} asks for itself right before it writes.
 * Both ask strictly: a tmux that failed in some other way did not say "gone".
 * @param {string} tmuxSession - tmux session name
 * @returns {Promise<{probe: object, pane: (object|null)}|null>} Null when the status has to ask itself
 */
async function _askForStatus(tmuxSession) {
  const endsAt = Date.now() + STATUS_TIMEOUT_MS;
  const probe = await tmux.probeSessionAsync(tmuxSession, STATUS_TIMEOUT_MS, { strict: true });
  if (!probe.answered) return { probe, pane: null };
  if (!probe.live) return null;
  const unknown = (cause) => ({ probe: { live: false, answered: false, cause }, pane: null });
  const rest = endsAt - Date.now();
  if (!(rest > 0)) return unknown('read-timed-out');
  try {
    // The deepest look any part of the status takes; the others cut theirs from it.
    const pane = await tmux.readPaneAsync(tmuxSession, { lines: startupDialog.CAPTURE_LINES, timeout: rest, strict: true });
    return { probe, pane };
  } catch (err) {
    // A pane nobody could see is not a busy one: idle and age stay unknown. Nor is
    // it one that holds still, which two failed captures in a row would look like.
    if (err && err.tcUnreadable) return unknown('read-failed');
    return err && err.tcTimedOut ? unknown(err.tcProbeCause || 'read-timed-out') : null;
  }
}

/**
 * What a project's status is about at this moment: its session, or that it has
 * none. The `key` changes with everything that makes an earlier answer of tmux
 * worthless: another session, a session that started and ended again, another
 * startup dialog, another project under the name. The latest session is in it
 * because one that came and went leaves nothing else behind.
 * @param {string} projectName - Project directory name
 * @returns {{project: object|null, active: object|null, key: string}}
 */
function _statusSubject(projectName) {
  const project = store.projects.getByName(projectName);
  const active = project ? store.sessions.getActive(project.id) : null;
  const latest = project ? store.sessions.getLatest(project.id) : null;
  const stands = (row) => row && [row.id, row.tmuxSession, row.startedAt, row.launchBlocker || null];
  return { project, active, key: JSON.stringify([project && project.id, stands(active), stands(latest)]) };
}

/**
 * {@link getSessionStatus} for the server, which must not stand still while
 * tmux answers (#4417). Every open session page polls it, and each poll was up
 * to eight tmux commands that every other request waited for.
 *
 * The same function judges, on what tmux said a moment ago. In that moment the
 * session can end, be replaced, or meet a startup dialog, and an old look would
 * then clear a blocker recorded after it. Without a session one can start and
 * end, and an old "there is a pane" would then hide that it did. So what the
 * status is about is looked up again, and an answer counts only if nothing of
 * it changed.
 *
 * It still holds the thread where the answer must be from this moment: before a
 * crash is recorded, and when something changed during both looks.
 * @param {string} projectName - Project directory name
 * @returns {Promise<object|null>} What {@link getSessionStatus} returns
 */
async function getSessionStatusAsync(projectName) {
  const strict = { strict: true };
  // Twice at most: if something changed under both looks, the last line asks
  // tmux on the spot rather than letting the poll wait for a third.
  for (let look = 0; look < 2; look++) {
    const { project, active, key } = _statusSubject(projectName);
    // A session without a pane, such as a web one, leaves nothing to ask tmux.
    if (!project || (active && !active.tmuxSession)) break;
    /* eslint-disable no-await-in-loop */
    const asked = active
      ? await _paneReads.read(active.tmuxSession, 'status', () => _askForStatus(active.tmuxSession))
      : { untracked: await tmux.probeSessionAsync(tmux.toSessionName(projectName), STATUS_TIMEOUT_MS, strict) };
    /* eslint-enable no-await-in-loop */
    if (_statusSubject(projectName).key === key) return getSessionStatus(projectName, asked, strict);
  }
  return getSessionStatus(projectName, null, strict);
}

/** What was judged of a status's reading, by the reading; gone when nobody holds the reading any more. */
const _judgedReadings = new WeakMap();

/**
 * Judge a reading once, however many callers share it. "At rest" counts how
 * often a pane was seen to hold still: two callers with one reading would count
 * it twice, and the second be told "idle" where the first was not.
 * @param {object|null} reading - What {@link _askForStatus} answered, or null when `judge` reads the pane itself
 * @param {function(): object} judge - Judges it, and counts it as a look
 * @returns {object} What `judge` said of this reading
 */
function _oncePerReading(reading, judge) {
  if (!reading) return judge();
  if (!_judgedReadings.has(reading)) _judgedReadings.set(reading, judge());
  return _judgedReadings.get(reading);
}

/** Per-session digest + streak for `detectAtPrompt`. Mirrors medusa-wake's own state. */
const _atPromptState = new Map();

/**
 * Wall-clock stillness the chime requires, on top of the tick streak.
 *
 * The streak alone counts polls, and the poll interval is an operator setting,
 * so the same two ticks mean four seconds on one install and a minute on
 * another. Ten seconds matches what `detectIdle` meant before this gate
 * existed, so the chime's timing does not silently change under anyone.
 * @type {number}
 */
const IDLE_SECONDS_REQUIRED = 10;

/**
 * Whether a session looks like it is genuinely waiting at its prompt.
 *
 * Composes the same gate the Medusa wake monitor uses — engine marker checks,
 * transcript-movement, and a tick streak — through the one shared
 * `medusaWake.assessSessionIdle`, so the chime and the wake monitor cannot
 * drift into two different notions of "at rest".
 *
 * Stricter than `detectIdle` where it applies: it additionally requires the
 * pane to LOOK at rest (no busy marker, no running agent fleet) and to hold
 * still, both across consecutive polls and for a wall-clock minimum.
 *
 * It deliberately does NOT require the pane be safe to type into. That is the
 * injector's question, and it excludes a permission dialog and a composer
 * holding half-typed text — both of which are a session waiting for the
 * operator, which is what this one is for.
 *
 * **Stated cost:** a tool call that prints nothing is indistinguishable from a
 * session waiting, to this or any other pane reader. This narrows the window
 * the chime fires wrongly in; it does not close it.
 *
 * **Degrades to `detectIdle`, never to an unknown.** When the engine has no
 * wake profile, or the pane cannot be captured, this returns the staleness
 * verdict rather than `null`. That is deliberate: #907 fixed a contract that a
 * REACHED pane yields a real reading, and answering "unknown" for every
 * unprofiled engine would quietly delete the chime for them rather than
 * improve it. The strong gate is an upgrade where it applies; where it does
 * not, behaviour is exactly what it was. `reason` always names which answered.
 *
 * @param {string} tmuxSession - tmux session name.
 * @param {string} engineId - Engine id, for the wake profile.
 * @param {object|null} [pane] - A `tmux.readPaneAsync` answer to judge instead of reading the pane here
 * @returns {{idle: boolean, reason: string, lastOutputAge: number}}
 */
function detectAtPrompt(tmuxSession, engineId, pane = null) {
  const profile = engineId && medusaWake.ENGINE_WAKE_PROFILES[engineId];
  if (!profile) {
    // No live-probed idle signature for this engine. Guessing one is the
    // false-idle hazard; deleting the chime is not an improvement either.
    const legacy = detectIdle(tmuxSession, pane);
    return { ...legacy, reason: `staleness:no-wake-profile:${engineId || 'unknown'}` };
  }
  let capture;
  try {
    capture = _tailOf(tmuxSession, medusaWake.TMUX_TAIL_LINES, pane);
  } catch (err) {
    _atPromptState.delete(tmuxSession);
    const legacy = detectIdle(tmuxSession, pane);
    log.debug('at-prompt gate degraded to staleness', { tmuxSession, cause: err.message });
    return { ...legacy, reason: 'staleness:pane-capture-failed' };
  }
  // `capturePane` swallows most real failures into an empty result rather than
  // throwing, and an empty pane has no busy marker — so judged, it would read
  // as at rest. Nothing captured is nothing measured.
  if (!capture || !Array.isArray(capture.lines) || capture.lines.length === 0) {
    _atPromptState.delete(tmuxSession);
    const legacy = detectIdle(tmuxSession, pane);
    log.debug('at-prompt gate degraded to staleness', { tmuxSession, cause: 'empty-capture' });
    return { ...legacy, reason: 'staleness:empty-capture' };
  }
  // Best-effort, exactly as the wake monitor treats it: a pane that cannot
  // report a cursor is still judged, just by the weaker text check.
  let cursor = null;
  try {
    cursor = pane ? pane.cursor : tmux.cursorInfo(tmuxSession);
  } catch {
    cursor = null;
  }

  const prev = _atPromptState.get(tmuxSession);
  const assessed = medusaWake.assessSessionIdle({
    lines: capture.lines,
    profile,
    cursor,
    // The chime NOTIFIES, it does not type. Requiring the pane be paste-safe
    // would silence it on a permission dialog and on a composer holding the
    // operator's half-typed text — the first of which is the single case the
    // chime exists for.
    mustBeTypeable: false,
    prevDigest: prev && prev.digest,
    idleTicks: (prev && prev.idleTicks) || 0
  });
  const now = Date.now();
  const since = prev && assessed.digest === prev.digest ? prev.since : now;
  _atPromptState.set(tmuxSession, {
    digest: assessed.digest, idleTicks: assessed.idleTicks, since
  });
  const stillFor = Math.floor((now - since) / 1000);
  // A streak counts POLLS, and the poll rate is an operator preference (2s to
  // 30s, and 2s during a wrap) — so ticks alone would mean ~4s of stillness on
  // one install and ~60s on another. The old heuristic was time-based and that
  // property is worth keeping, so the wall-clock floor is required too.
  const idle = assessed.idle && stillFor >= IDLE_SECONDS_REQUIRED;
  return {
    idle,
    reason: assessed.idle && !idle ? 'settling' : assessed.reason,
    lastOutputAge: stillFor
  };
}

/**
 * Whether a pane's last few lines have stopped changing for ~10s.
 *
 * This is an OUTPUT-STALENESS heuristic, not an at-rest judgement: it says
 * nothing about whether the engine looks like it is at its prompt, so a tool
 * call that prints nothing reads as idle. Deliberately kept for
 * `lib/actions/invoke-critic.js`, which was built against exactly that meaning.
 * Migrating it is a separate behaviour change with its own risk, not a side
 * effect of fixing the chime. The wrap's content steps stopped using it (#1450):
 * a TUI's last lines hold still while the model thinks, so the wrap sent its
 * next prompt into an unfinished turn. They now wait for a completion line the
 * AI prints (`lib/wrap-steps/ai-content.js`).
 *
 * For "is the session actually waiting for me", use `detectAtPrompt`.
 *
 * @param {string} tmuxSession - tmux session name.
 * @param {object|null} [pane] - A `tmux.readPaneAsync` answer to judge instead of reading the pane here
 * @returns {{idle: boolean, lastOutputAge: number}}
 */
function detectIdle(tmuxSession, pane = null) {
  try {
    const capture = _tailOf(tmuxSession, 3, pane);
    const currentOutput = capture.lines.join('\n');

    const cached = _lastOutput.get(tmuxSession);
    const now = Date.now();

    if (!cached || cached.output !== currentOutput) {
      _lastOutput.set(tmuxSession, { output: currentOutput, timestamp: now });
      return { idle: false, lastOutputAge: 0 };
    }

    const age = Math.floor((now - cached.timestamp) / 1000);
    return { idle: age > 10, lastOutputAge: age };
  } catch {
    return { idle: false, lastOutputAge: 0 };
  }
}

/**
 * Clear idle detection cache for a session.
 * @param {string} tmuxSession - tmux session name
 */
function clearIdleCache(tmuxSession) {
  _lastOutput.delete(tmuxSession);
  // Every per-pane cache resets here, or the next session of a project
  // inherits the dead one's streak and its `since` — tmux names key on the
  // PROJECT, so the collision is the normal case, not an edge one.
  _atPromptState.delete(tmuxSession);
}

// ── Command Injection ──

/**
 * Inject a command into an active session.
 *
 * Addressing: by default this resolves the project's active session itself.
 * Pass `options.sessionId` when the caller has ALREADY resolved a session and
 * the keys must land in that exact pane — a caller that judges one session and
 * then lets this function re-resolve another is making two independent lookups
 * that diverge as soon as a project holds more than one live session (MED-7Q4C:
 * medusa-wake judged idleness on its own session handle, then injected by
 * project name).
 *
 * `sessionId` selects WHICH session is addressed, never WHETHER it may be
 * injected into: an explicitly-addressed session must still belong to
 * `projectName` and be active, so both paths carry identical ownership and
 * liveness guarantees.
 *
 * @param {string} projectName - Project name
 * @param {string} command - Text to inject
 * @param {object} [options]
 * @param {boolean} [options.enter] - Send Enter after text (default true)
 * @param {number} [options.sessionId] - Address this session explicitly rather
 *   than resolving the project's active session. Must be an active session of
 *   `projectName`.
 * @param {boolean} [options.launchSend] - This is one of a launch's own sends
 *   (the kickoff). Such a send is also refused when the pane's last
 *   prompt-led row is not the engine's empty input line, unless it holds only
 *   text nobody typed (#4159); any other injection keeps and clears a draft
 *   there as before.
 * @param {string} [options.controlExempt] - `'medusa-wake'` only: a notice that
 *   must reach a HELD target's own pane is not refused by the HOLD it would
 *   otherwise be covered by — the switchboard wake nudge that carries a
 *   control notice (#1861), and a peer's safe-boundary pause typing its own
 *   notice into the very lane it just HELD (#2109, `lib/control-api.js`'s
 *   `_nudgePausedTarget`). Server-internal; no route passes it from a request body.
 * @param {boolean} [options.priority] - #3083: an operator's priority
 *   force-send, admitted as such by `lib/routes/sessions.js`'s `/command`
 *   route only after a full operator proof. Skips the model-admission hold
 *   below; the HOLD/STOP gate, a startup dialog and a running wrap still
 *   refuse it.
 * @param {boolean} [options.operatorFirstTurn] - #3673: the `/command` route
 *   proved an operator sent this. Passes the model-admission hold only while
 *   {@link modelHoldIsUnobservedOnly} holds (nothing observed yet), and is
 *   recorded as `MODEL_ADMISSION_OPERATOR_FIRST_TURN_EVENT`; any other block,
 *   including a confirmed mismatch, still refuses it.
 * @param {string|null} [options.serverPrefix] - #2402: a line the SERVER adds
 *   ahead of `command` (the `/command` route's verified-caller stamp) — never
 *   counted against the 4096-char cap below, which bounds the CALLER's own
 *   payload, not framing TangleClaw adds to it. A valid, documented-size
 *   submission from a verified peer or the Master must not fail only because
 *   the stamp pushed the combined text over a limit that was never about the
 *   stamp. Joined with a single space, not a newline, when `command` is
 *   itself single-line (#2854): a newline join turns a single-line peer
 *   `/command` injection into a two-line bracketed paste, which some
 *   engine TUIs (Codex's included) submit on the first Enter and leave the
 *   `[DIRECT INPUT ...]` prefix's own line stranded, unsubmitted, in the
 *   composer. A `command` that is ITSELF multi-line keeps the newline join:
 *   the two are already visually distinct lines, so there is no single
 *   line to strand. The leading-`/` slash-command refusal
 *   (`lib/routes/sessions.js`, #2402 (1)) runs on the caller's `command`
 *   alone, before this function is ever called — unaffected either way.
 * @param {object} [options.pane] - The pane, as {@link injectCommandAsync} read it, to judge instead of reading it here
 * @param {object} [options.tmuxLib] - What {@link injectCommandAsync} hands over in tmux's place
 * @param {(passage: object) => void} [options.onPassage] - Takes the record of a first turn let past a model hold,
 *   for {@link injectCommandAsync}, which decides more than once and records it once
 * @returns {{ ok: boolean, error: string|null, controlRefusal?: object, startupDialog?: object, wrapRunning?: {code: string, label: string, meaning: string} }}
 */
function injectCommand(projectName, command, options = {}) {
  const t = options.tmuxLib || tmux;
  const project = store.projects.getByName(projectName);
  if (!project) {
    return { ok: false, error: `Project "${projectName}" not found` };
  }

  // Enforce command length limit (security-model.md: 4096 chars max) — on the
  // CALLER's own text only; see `options.serverPrefix` above.
  if (command.length > 4096) {
    return { ok: false, error: 'Command exceeds maximum length of 4096 characters' };
  }
  const textToSend = options.serverPrefix
    ? `${options.serverPrefix}${command.includes('\n') ? '\n' : ' '}${command}`
    : command;

  // #1861 — a held or stopped lane takes no injected work. Nothing is inferred
  // as harmless from the command's text. The exemptions are the switchboard
  // wake nudge and a peer's safe-boundary pause notice (#2109) — each is how
  // a notice ABOUT the HOLD itself reaches the pane the HOLD just blocked.
  if (options.controlExempt !== 'medusa-wake') {
    const refusal = controlGate.checkMutation({ surface: 'inject-command', subject: { kind: 'target', projectId: project.id } });
    if (refusal) return { ok: false, error: `${refusal.code}: ${refusal.message}`, controlRefusal: refusal };
  }

  let active;
  if (options.sessionId !== undefined && options.sessionId !== null) {
    active = store.sessions.get(options.sessionId);
    // Scope the explicit handle to this project so `sessionId` can never
    // address another project's pane, and require the live status so it can
    // never reach a wrapped/killed session's stale tmux name — `get()` is
    // any-project/any-status, unlike the `getActive` path below.
    if (!active || active.projectId !== project.id) {
      return { ok: false, error: `Session ${options.sessionId} is not a session of "${projectName}"` };
    }
    if (active.status !== store.SESSION_STATUS.ACTIVE) {
      return { ok: false, error: `Session ${options.sessionId} is not active (status "${active.status}")` };
    }
  } else {
    active = store.sessions.getActive(project.id);
    if (!active) {
      return { ok: false, error: `No active session for "${projectName}"` };
    }
  }

  // Web UI sessions don't support command injection
  if (active.sessionMode === 'webui') {
    return { ok: false, error: 'Command injection not supported for Web UI sessions' };
  }

  if (!active.tmuxSession || !t.hasSession(active.tmuxSession)) {
    return { ok: false, error: `tmux session "${active.tmuxSession}" not found` };
  }

  // An engine startup dialog takes no injected text (#2128). Its default
  // option can be "exit", so a line ending in Enter ends the session, and
  // answering it is the operator's decision, not a sender's.
  const dialogRefusal = _refuseAtStartupDialog(active, project, { launchSend: options.launchSend === true, clearsLine: true, pane: options.pane });
  if (dialogRefusal) return dialogRefusal;

  const wrapRefusal = _refuseAtRunningWrap(project);
  if (wrapRefusal) return wrapRefusal;

  // PRR-A finding 1, round 2 on PR #2757: ordinary work must not reach a
  // session whose launch-requested model is not yet confirmed. A launch's own
  // first turn is the narrow exception for Claude while its deferred check is
  // still pending (#3802), and for Codex's UNOBSERVED state (#3727): each
  // engine needs that turn to create the observation its verifier consumes.
  // It is NOT an escape hatch for an observed mismatch; that remains
  // fail-closed.
  // An operator's priority send (#3083) skips this admission hold too; the
  // route admits `priority` only from a proven operator.
  const modelBlock = options.priority === true ? null : _modelAdmissionBlock(active.id);
  const engineId = governance.sessionEngineId(active, project);
  const launchFirstTurn = options.launchSend === true && (
    (engineId === 'claude' && modelBlock === 'model-verification-pending')
    || (modelBlock === 'model-unverified' && modelHoldIsUnobservedOnly(active.id))
  );
  const passed = (eventType) => (options.onPassage || _recordPassage)({
    projectId: project.id, sessionId: active.id, eventType, detail: { projectName, modelAdmission: modelBlock }
  });
  if (launchFirstTurn) passed(MODEL_ADMISSION_LAUNCH_FIRST_TURN_EVENT);
  if (modelBlock && !launchFirstTurn) {
    // #3673: a proven operator's send may be the turn that breaks an
    // UNOBSERVED hold -- Codex writes nothing a recheck can read until a
    // first turn runs, and that turn was refused here. Admitted only while
    // nothing at all has been observed (`modelHoldIsUnobservedOnly`); a
    // model the engine was seen running, matching or not, is never passed.
    const operatorFirstTurn = options.operatorFirstTurn === true && modelBlock === 'model-unverified'
      && modelHoldIsUnobservedOnly(active.id);
    if (operatorFirstTurn) {
      passed(MODEL_ADMISSION_OPERATOR_FIRST_TURN_EVENT);
    } else if (modelBlock) {
      return {
        ok: false,
        error: `Session ${active.id} is held from admission (${modelBlock}): post-launch model verification has not succeeded`,
        code: 'MODEL_ADMISSION_HELD',
        modelAdmission: modelBlock
      };
    }
  }

  try {
    t.sendKeys(active.tmuxSession, textToSend, {
      enter: options.enter !== false,
      // Locates the composer, and names the attempt a cleared draft is kept
      // under, so a draft cleared before the paste is recoverable (#1507).
      engineId: governance.sessionEngineId(active, project),
      attemptKey: draftStore.sessionAttemptKey(active.id)
    });
    return { ok: true, error: null };
  } catch (err) {
    return _sendFailed(err);
  }
}

/**
 * What an injection whose send threw answers.
 *
 * The pane writer reads the pane again and can refuse where the check
 * before it did not, when a dialog finishes drawing between the two reads.
 * That is the same refusal, so it keeps its name for the caller.
 * @param {Error} err - What the send threw
 * @returns {{ok: false, error: string, startupDialog?: object, code?: 'PANE_TAKEN'}}
 */
function _sendFailed(err) {
  if (err && err.code === 'STARTUP_DIALOG' && err.startupDialog) {
    return { ok: false, error: err.message, startupDialog: err.startupDialog };
  }
  return { ok: false, error: err.message, ...(err.code === 'PANE_TAKEN' && { code: err.code }) };
}

/**
 * Record a first turn that was let past a model hold.
 * @param {{projectId: number, sessionId: number, eventType: string, detail: object}} passage - The activity entry
 * @returns {void}
 */
function _recordPassage(passage) {
  try {
    store.activity.log(passage);
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- a first turn is not withheld for a failed audit row; the failure is logged
    log.warn('Could not record a first turn past a model hold', {
      project: passage.detail.projectName, session: passage.sessionId, event: passage.eventType, error: err.message
    });
  }
}

/**
 * {@link injectCommand} without holding the server's thread (#4129). The pane is
 * read first and handed to `injectCommand`, which so decides everything as it
 * always does and only its send is put off. It decides again with the pane as it
 * is right before the text goes in: a HOLD, a wrap or the session's end may have
 * come in the meantime.
 *
 * The session is settled at the call: without a `sessionId` it is the project's
 * active one, and a later session in the same pane does not get the text.
 * @param {string} projectName - Project name
 * @param {string} command - Text to inject
 * @param {object} [options] - {@link injectCommand}'s, and:
 * @param {boolean} [options.queue] - As `tmux.sendKeysAsync`: wait for the pane's turn instead of being refused
 * @param {(pane: object) => (object|null)} [options.recheck] - What the caller decided before the call, asked again
 *   whenever `injectCommand` decides again: null, or the refusal to return
 * @returns {Promise<object>} What {@link injectCommand} returns. Never rejects.
 */
async function injectCommandAsync(projectName, command, options = {}) {
  const { queue, recheck, ...asked } = options;
  let pane = null;
  let send = null;
  let passage = null;
  const decide = () => {
    passage = null;
    return injectCommand(projectName, command, {
      ...asked,
      pane,
      onPassage: (entry) => { passage = entry; },
      tmuxLib: { hasSession: () => pane !== null, sendKeys: (...args) => { send = args; } }
    });
  };
  try {
    if (asked.sessionId === undefined || asked.sessionId === null) {
      const project = store.projects.getByName(projectName);
      const active = project && store.sessions.getActive(project.id);
      if (active) asked.sessionId = active.id;
    }
    // Without a session `injectCommand` says itself what is missing.
    const { tmuxSession } = (asked.sessionId && store.sessions.get(asked.sessionId)) || {};
    if (tmuxSession) {
      try {
        pane = await tmux.readPaneAsync(tmuxSession, { lines: startupDialog.CAPTURE_LINES });
      } catch (err) {
        log.debug('A pane could not be read before typing into it', { session: asked.sessionId, error: err.message });
      }
    }
    const verdict = decide();
    if (!verdict.ok) return verdict;
    const [target, text, sendOptions] = send;
    let refused = null;
    let recorded = false;
    try {
      await tmux.sendKeysAsync(target, text, {
        ...sendOptions,
        engineId: sendOptions.engineId,
        queue,
        check: (now) => {
          pane = now;
          const again = decide();
          refused = again.ok ? (recheck ? recheck(now) : null) : again;
          if (!refused && send[0] !== target) refused = { ok: false, error: `Session ${asked.sessionId} moved to another pane` };
          if (refused) throw new Error(refused.error);
          if (passage && !recorded) _recordPassage(passage);
          recorded = true;
        }
      });
    } catch (err) {
      return refused || _sendFailed(err);
    }
    return verdict;
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- the caller is a timer or a finished pane read with nobody above it; a failure is its answer
    return { ok: false, error: err.message };
  }
}

/**
 * Make a live session's stored launch blocker agree with its pane, and say
 * which declared engine startup dialog is up, if any (#2128).
 *
 * The ONE place the blocker is set or cleared outside the boot watch. The
 * operator answers a dialog in the pane and nothing tells TangleClaw when, so
 * a stored blocker is a claim that goes stale: after the watch's answer window,
 * across a server restart, or when the dialog was first seen at a send. Every
 * reader of a live session's blocker and every sender about to type comes
 * through here, so the record is corrected by whoever looks next:
 *
 * - a dialog on the pane: recorded (once) and returned;
 * - the engine's prompt on the pane, and no dialog: a stored blocker is cleared.
 *   Only a POSITIVE reading clears it. "No dialog was matched" is not enough:
 *   a capture that failed comes back from tmux's reader as no lines at all,
 *   and clearing on that would drop the one record that explains the crash
 *   about to follow;
 * - anything else (a pane or profile that could not be read, an empty read, a
 *   screen showing neither): nothing changes.
 *
 * It also answers the sender's question, `withhold`: what, if anything, a send
 * must not be typed over. That is wider than `dialog`, on purpose. A stored
 * blocker that this read could not positively clear still stands, and the
 * dialog behind it may still be on a pane that could not be read; and a frame
 * carrying a declared marker with no prompt beneath it may be the dialog
 * half-drawn. Typing into either risks confirming the dialog's default, so
 * both withhold a send. Neither is recorded as a new blocker.
 *
 * A store write that fails is logged and does not stop the caller, which may
 * be a launch timer about to record a withheld send: the answer is what the
 * pane showed. A failed set leaves the stored value as the answer; a failed
 * clear still answers `null`, because the pane showed the prompt. The row stays
 * as it was until the next reader writes it again.
 *
 * @param {object} session - The ACTIVE session row
 * @param {string} engineId - Its engine
 * @param {object|null} [engineProfile] - The engine's profile, when the caller holds it
 * @param {{launchSend?: boolean, clearsLine?: boolean, settle?: boolean, pane?: object}} [opts] - `launchSend` marks one of a launch's own sends,
 *   which are also withheld from a pane that is not at the engine's empty input line. `clearsLine` marks a
 *   send that clears that line first, which text nobody typed there does not withhold (`withholdFor`).
 *   `settle: false` is for a reader that types nothing: a half-drawn frame is not read again.
 *   `pane` is a `tmux.readPaneAsync` answer to judge instead of reading the pane here
 * @returns {{dialog: ({code: string, label: string, meaning: string}|null), launchBlocker: (object|null),
 *   withhold: ({code: string, label: string, meaning: string, why: string}|null)}}
 *   `launchBlocker` is the session's blocker as it stands after the reconcile.
 */
function _reconcileLaunchBlocker(session, engineId, engineProfile = null, opts = {}) {
  const stored = session.launchBlocker || null;
  let seen = null;
  try {
    // With no profile in hand the fetch is part of the look (`checkEngine`):
    // a named engine whose profile cannot be fetched is refused, not skipped.
    seen = startupDialog.look(session.tmuxSession, { engineId, engineProfile, settle: opts.settle !== false, pane: opts.pane });
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- reached only when `look` passes a throw on (no engine named, or no store open); for a named engine with the store open a failed look is carried in its answer and refused. `withholdFor` keeps a standing blocker's refusal
    log.warn('Could not check a session\'s pane for an engine startup dialog', { session: session.id, error: err.message });
  }
  // The record moves on two readings only: a dialog on the pane sets it, and
  // a positive prompt reading clears it. Everything else leaves it as it is.
  let current = stored;
  if (seen && seen.dialog) {
    if (!stored || stored.code !== seen.dialog.code) {
      try {
        const updated = store.sessions.setLaunchBlocker(session.id, { ...seen.dialog, engineId });
        if (updated) current = updated.launchBlocker;
      } catch (err) {
        // prawduct:allow prawduct/broad-except -- a record that could not be written must not stop the reader or the send it guards; the dialog on the pane still withholds
        log.warn('Could not record a session\'s launch blocker; the pane read still decides', { session: session.id, write: 'set', error: err.message });
      }
    }
  } else if (seen && seen.clear) {
    if (stored) {
      try {
        store.sessions.clearLaunchBlocker(session.id);
      } catch (err) {
        // prawduct:allow prawduct/broad-except -- a record that could not be cleared must not stop the reader or the send it guards; the prompt on the pane still answers
        log.warn('Could not clear a session\'s launch blocker; the pane read still decides', { session: session.id, write: 'clear', error: err.message });
      }
    }
    current = null;
  }
  return {
    dialog: (seen && seen.dialog) || null,
    launchBlocker: current,
    withhold: startupDialog.withholdFor(seen, current, { launchSend: opts.launchSend === true, clearsLine: opts.clearsLine === true })
  };
}

/**
 * How long {@link liveLaunchBlocker}'s own synchronous tmux `capture-pane`
 * read is skipped on repeat (#3332): `GET /api/projects` polls every few
 * seconds, often across several sessions still starting up at once, and
 * each poll was re-running the read even though the pane cannot have
 * changed meaningfully inside this short a window — the repeated
 * synchronous reads were stalling the event loop for no new information.
 * @type {number}
 */
const LIVE_LAUNCH_BLOCKER_CACHE_TTL_MS = 5000;

/**
 * @type {Map<number, {launchBlocker: object, checkedAt: number, identity: string}>}
 */
const _liveLaunchBlockerCache = new Map();

/** Test-only: empty the TTL cache so a test starts cold. @returns {void} */
function _resetLiveLaunchBlockerCacheForTests() {
  _liveLaunchBlockerCache.clear();
}

/**
 * A reader's view of a live session's launch blocker: THE statement of it, for
 * the session's status read and the project card alike (#2196).
 *
 * A stored blocker is a claim the operator can make untrue at any moment by
 * answering the dialog, so it is checked against the pane before it is served.
 * Only when there IS one: a healthy session costs nothing. The look does not
 * re-read a half-drawn frame, because a reader types nothing and a status poll
 * must not sleep on the event loop. The caller confirms the pane is live first.
 *
 * Two fast paths skip that read entirely (#3332): once the session's own
 * launch sequence has attested `readyAt`, any stored `launchBlocker` is a
 * startup-time artifact the session has already moved past, and this
 * returns null without touching tmux at all — unconditionally, for every
 * caller, since this is a fact about the session, not a cache that could
 * ever go stale. Short of that, a per-session TTL cache
 * (`LIVE_LAUNCH_BLOCKER_CACHE_TTL_MS`) serves the last real read back to a
 * poll that arrives again before it, so concurrent/rapid callers (several
 * sessions' worth of `GET /api/projects` polls) don't each pay for their
 * own synchronous tmux round trip. The cache is keyed by session id AND
 * `tmuxSession`/`startedAt` together, never id alone: a session's numeric
 * id is not forever unique (a wrapped session's row can be deleted and the
 * id reused by a later, unrelated session), and a bare id key would risk
 * serving an ended session's stale blocker to a brand-new one.
 *
 * `opts.skipCacheRead` (#3332) exists for exactly one caller,
 * {@link reconcileStoredLaunchBlockers}: its own sweep IS the mechanism
 * that retries a blocker whose clear previously failed, on its own timer
 * tick, and must see a fresh pane read on every tick to do that — a
 * cached answer from a status poll moments earlier would silently defer a
 * clear this sweep exists to perform. It still writes the cache afterward
 * (the next status poll benefits from the fresh read it just paid for),
 * only the READ side is skipped.
 * @param {object} active - The ACTIVE session row, on a pane tmux confirmed
 * @param {object} project - Its project
 * @param {{skipCacheRead?: boolean, pane?: (object|null)}} [opts] - `pane` is a `tmux.readPaneAsync` answer, read
 *   with `startupDialog.CAPTURE_LINES` lines, to judge instead of reading the pane here
 * @returns {object|null} The blocker as it stands after the pane was read
 */
function liveLaunchBlocker(active, project, opts = {}) {
  if (!active.launchBlocker) return null;

  const sequence = store.launchSequences.getBySession(active.id);
  if (sequence && sequence.readyAt) return null;

  const identity = `${active.tmuxSession}\u0000${active.startedAt}`;
  const cached = _liveLaunchBlockerCache.get(active.id);
  const now = Date.now();
  if (!opts.skipCacheRead && cached && cached.identity === identity && now - cached.checkedAt < LIVE_LAUNCH_BLOCKER_CACHE_TTL_MS) {
    return cached.launchBlocker;
  }

  const launchBlocker = _reconcileLaunchBlocker(active, governance.sessionEngineId(active, project), null, { settle: false, pane: opts.pane || undefined }).launchBlocker;
  _liveLaunchBlockerCache.set(active.id, { launchBlocker, checkedAt: now, identity });
  return launchBlocker;
}

/**
 * Whether a session is admission-blocked on its launch-time model
 * verification, and why (PRR-A finding 1, round 2 on PR #2757): `null` when
 * it is not (no model was ever requested for this launch, or it verified),
 * `'model-unverified'` (verification ran and did not confirm it), or
 * `'model-verification-pending'` (requested, the deferred reconciliation has
 * not completed yet).
 *
 * Reads `profileReconciler.getAdmissionState` first, which is always one of
 * `'pending'`/`'verified'`/`'held'` — never literally absent, unlike the
 * durable fallback this function also reads. `'verified'`/`'held'` are
 * trusted directly from it. `'pending'` is read two different ways
 * depending on WHY it is pending, which the in-memory value alone cannot
 * tell apart: "genuinely never reconciled yet" and "this process restarted
 * and lost the in-memory record of a reconciliation that already
 * completed" are the same in-memory answer, so the durable
 * `activity_log` events this launch itself writes
 * (`session.model-launch-requested`, `session.model-launch-verified`)
 * disambiguate it without needing the in-memory state to have survived.
 * @param {number} sessionId
 * @returns {string|null}
 */
function _modelAdmissionBlock(sessionId, opts = {}) {
  const resourceId = `session:${sessionId}`;
  const state = profileReconciler.getAdmissionState(resourceId);
  if (state === 'verified') return null;
  if (state === 'held') return _recheckModelAdmission(sessionId, resourceId, undefined, opts);

  // PRR-A finding, round 3 on PR #2757: `state === 'pending'` is ambiguous
  // between "nothing was ever requested" and "a model WAS requested and the
  // in-memory record of that is still right here" — `getAdmissionState`
  // alone cannot tell which, but `getDesiredProfile` can, directly, with no
  // store access at all. Checked BEFORE the durable fallback below: a
  // session this process itself just set a desired profile for is not
  // something a later store fault should ever be able to answer "null" for.
  const desired = profileReconciler.getDesiredProfile(resourceId);
  if (desired && desired.model) return 'model-verification-pending';

  // The durable fallback below is read-only. Unlike the case just handled,
  // nothing in memory says whether a model was ever requested for this
  // session (a process restart loses `getDesiredProfile` too, not just
  // `getAdmissionState`) — so a store fault here genuinely cannot tell "no
  // model was requested" from "one was, and I can't find out". Round 3:
  // fails CLOSED on that uncertainty, not open — the opposite of a routine
  // read failure elsewhere, because this IS the check whose entire job is
  // refusing to guess. Logged either way, because a steadily-faulting
  // lookup here is its own problem worth seeing.
  let verifiedRows;
  let requestedRows;
  try {
    verifiedRows = store.activity.query({ sessionId, eventType: 'session.model-launch-verified' });
    requestedRows = store.activity.query({ sessionId, eventType: 'session.model-launch-requested' });
  } catch (err) {
    log.warn('Could not read the durable model-admission activity log — failing closed', { session: sessionId, error: err.message });
    return 'model-unverified';
  }
  if (verifiedRows.length > 0) {
    // `query` orders newest first by `created_at`, which has one-second
    // resolution: a launch's verification row and a recheck's row written in
    // the same second tie, so the latest is picked by id (#3578), or a
    // just-verified launch could read its own stale `ok: false` row back.
    const latest = _latestActivityRow(verifiedRows);
    if (latest.detail && latest.detail.ok === true) return null;
    return _recheckModelAdmission(sessionId, resourceId, latest, opts);
  }
  return requestedRows.length > 0 ? 'model-verification-pending' : null;
}

/**
 * The activity event a proven operator's send leaves when it was admitted
 * past a `model-unverified` hold that had observed no model at all (#3673).
 */
const MODEL_ADMISSION_OPERATOR_FIRST_TURN_EVENT = 'session.model-admission-operator-first-turn';
/** A launch-owned startup turn admitted before the engine can be observed (#3727, #3802). */
const MODEL_ADMISSION_LAUNCH_FIRST_TURN_EVENT = 'session.model-admission-launch-first-turn';

/**
 * Whether a session's `model-unverified` hold rests only on nothing having
 * been observed yet (#3673): the launch's latest durable verification did not
 * verify, recorded `observed: null`, and no recheck since has seen a model.
 * A Codex launch writes no record a recheck can read until its first turn,
 * so this is the hold an operator's first turn can resolve. Any observed
 * model -- the confirmed mismatch the hold exists to refuse -- answers `false`,
 * and so does a store that cannot be read.
 * @param {number} sessionId
 * @returns {boolean}
 */
function modelHoldIsUnobservedOnly(sessionId) {
  let row;
  try {
    row = _latestActivityRow(store.activity.query({ sessionId, eventType: 'session.model-launch-verified' }));
  } catch (err) {
    log.warn('Could not read the durable model-admission activity log for the operator first-turn check -- failing closed', { session: sessionId, error: err.message });
    return false;
  }
  if (!row || !row.detail || row.detail.ok === true || row.detail.observed !== null) return false;
  const last = _lastRecheckObservation.get(sessionId);
  return !(last && last.observed);
}

/**
 * Whether the project's active session is held from admission ONLY because
 * its launch model has not been observed yet (#3673): `_modelAdmissionBlock`
 * answers `model-unverified` and {@link modelHoldIsUnobservedOnly} holds.
 * The `/command` route asks this before deciding whether an operator's send
 * may be the session's first turn.
 * @param {{id: number}|null} project
 * @returns {boolean}
 */
function activeModelHoldIsUnobservedOnly(project) {
  const active = project ? store.sessions.getActive(project.id) : null;
  if (!active) return false;
  return _modelAdmissionBlock(active.id) === 'model-unverified' && modelHoldIsUnobservedOnly(active.id);
}

/** How long the passive model recheck repeats its standing verdict before reading the engine's record again (#3578). */
const DEFAULT_MODEL_RECHECK_COOLDOWN_MS = 10_000;
let MODEL_RECHECK_COOLDOWN_MS = DEFAULT_MODEL_RECHECK_COOLDOWN_MS;
/**
 * Test seam: set (or, with no argument, restore) the passive recheck cooldown,
 * and forget every recorded attempt, so a test can drive consecutive status
 * reads without waiting out the real interval.
 * @param {number} [ms] - The cooldown to use; omitted restores the default.
 * @returns {void}
 */
function _setModelRecheckCooldownMsForTests(ms) {
  MODEL_RECHECK_COOLDOWN_MS = Number.isFinite(ms) ? ms : DEFAULT_MODEL_RECHECK_COOLDOWN_MS;
  _recheckAttempts.clear();
}
/** Per-session time of the last engine-record read by `_recheckModelAdmission`. @type {Map<number, number>} */
const _recheckAttempts = new Map();
/**
 * Per-session result of the last recheck read, for the Operator's answer.
 * @type {Map<number, {observed: ({engine: string, model: string}|null), requested: string, at: number}>}
 */
const _lastRecheckObservation = new Map();

/**
 * Before admitting defeat on a Codex launch's model verification, re-check
 * once (#3257): the durable row this reads can be the ONLY evidence a
 * process restart left behind (the in-memory admission state and desired
 * profile are both lost with it), and a `rollout-*.jsonl` file that did not
 * exist at every launch-time retry (`_scheduleModelReconciliation`'s bounded
 * window) can exist now — nothing else ever asks again on its own.
 *
 * Only fires when the latest durable verification genuinely never observed
 * anything (`observed: null`) for a Codex launch — a confirmed mismatch, or
 * any other engine, is never second-guessed here; those always had a real
 * control to retry via `profileReconciler.reconcile` itself.
 * @param {number} sessionId
 * @param {string} resourceId
 * @param {object} [latestRow] - The durable `session.model-launch-verified` row,
 *   when the caller already has it; re-read otherwise (the in-memory `'held'`
 *   path has no row in hand yet).
 * @returns {string|null} `null` once the recheck actually clears it (a fresh
 *   `session.model-launch-verified ok: true` row is logged first, same as a
 *   successful launch-time verification), else `'model-unverified'`.
 */
function _recheckModelAdmission(sessionId, resourceId, latestRow, opts = {}) {
  let row = latestRow;
  if (!row) {
    try {
      row = _latestActivityRow(store.activity.query({ sessionId, eventType: 'session.model-launch-verified' }));
    } catch (err) {
      log.warn('Could not read the durable model-admission activity log for a recheck — failing closed', { session: sessionId, error: err.message });
      return 'model-unverified';
    }
  }
  // #3578: Claude joins Codex here. A Claude launch whose reconcile window
  // closed before any assistant turn ran (`UNOBSERVED`) is the production
  // deadlock this clears: the reconciler can now re-read Claude's own
  // transcript, so the engine predicate is the reconciler's, not a hardcode.
  if (!row || !row.detail || row.detail.observed !== null || !profileReconciler.canRecheckUnobserved(row.detail.engine) || !row.detail.model) {
    return 'model-unverified';
  }
  let projectPath = null;
  let startedAtMs = null;
  try {
    const activeNow = store.sessions.getActive(row.projectId);
    if (!activeNow || activeNow.id !== sessionId) return 'model-unverified';
    const project = store.projects.get(row.projectId);
    projectPath = project ? project.path : null;
    startedAtMs = activeNow.startedAt ? profileReconciler.parseLaunchTimestampMs(activeNow.startedAt) : null;
  } catch (err) {
    log.warn('Could not resolve projectPath/startedAtMs for a model-admission recheck', { session: sessionId, error: err.message });
    return 'model-unverified';
  }
  if (!projectPath || !Number.isFinite(startedAtMs)) return 'model-unverified';

  // The passive path runs on every status read and wake tick while a session
  // is unverified, and a Claude recheck lists the project's transcripts each
  // time, so the Claude branch is rate-limited per session (#3578): within
  // the cooldown the standing verdict is repeated without a read. The explicit
  // Operator re-verify passes `force` and always reads. Codex keeps the #3257
  // contract of re-reading on every ask: that behaviour is pinned.
  const now = Date.now();
  const last = _recheckAttempts.get(sessionId);
  if (!opts.force && row.detail.engine === 'claude' && last !== undefined && now - last < MODEL_RECHECK_COOLDOWN_MS) return 'model-unverified';
  _recheckAttempts.set(sessionId, now);

  // The launch-time disambiguators ride on the durable row when the launch
  // recorded them (#3578), so a recheck excludes the same predecessor
  // transcript the launch did; an older row without them falls back to the
  // reader's own timestamp rules.
  const recheckDeps = { projectPath, startedAtMs };
  if (Array.isArray(row.detail.excludeSessionIds) && row.detail.excludeSessionIds.length > 0) recheckDeps.excludeSessionIds = row.detail.excludeSessionIds;
  if (typeof row.detail.engineSessionId === 'string' && row.detail.engineSessionId) recheckDeps.engineSessionId = row.detail.engineSessionId;
  const result = profileReconciler.recheckUnobservedModel(resourceId, row.detail.engine, row.detail.model, recheckDeps);
  // What the engine's own record showed, kept for the Operator's answer:
  // `null` means no turn has been observed yet (take a turn, retry), an
  // object means a DIFFERENT model was observed (a relaunch is the remedy).
  _lastRecheckObservation.set(sessionId, { observed: result.observed || null, requested: row.detail.model, at: now });
  if (!result.ok) {
    if (result.observed) {
      log.warn('Model-admission recheck observed a different model than the launch requested', {
        session: sessionId, engine: row.detail.engine, requested: row.detail.model, observed: result.observed.model
      });
    }
    return 'model-unverified';
  }
  _recheckAttempts.delete(sessionId);
  store.activity.log({
    projectId: row.projectId, sessionId,
    eventType: 'session.model-launch-verified',
    detail: {
      model: row.detail.model, effort: row.detail.effort || null, engine: row.detail.engine, ok: true, state: 'verified', observed: result.observed,
      ...(recheckDeps.excludeSessionIds ? { excludeSessionIds: recheckDeps.excludeSessionIds } : {}),
      ...(recheckDeps.engineSessionId ? { engineSessionId: recheckDeps.engineSessionId } : {})
    }
  });
  return null;
}

/**
 * The one bounded model-admission recheck operation (#3578), shared by the
 * passive path (`startupReadiness` → `_modelAdmissionBlock` on every status
 * read) and the explicit `POST /api/sessions/:project/model-recheck` route,
 * so the two can never reach different verdicts for the same session. It
 * observes only: one read of the engine's own out-of-band record, no
 * control issued, nothing typed into the pane, and the only writes are the
 * in-memory admission state plus one `session.model-launch-verified` row
 * when the recheck actually verifies -- which is why a held lane may run it.
 * @param {{id: number}} project - The project row.
 * @returns {{outcome: 'verified'|'unverified'|'pending'|'not-applicable'|'no-session', blocker: (string|null), startupReadiness: object}}
 *   `not-applicable` when nothing was ever requested or it already verified
 *   (no write happens); `pending` while the launch-time reconciliation is
 *   still running; `verified` when THIS call cleared it; `unverified` when
 *   it could not (unobserved, mismatch, or a store fault -- all fail closed).
 */
function recheckModelAdmission(project) {
  const active = project ? store.sessions.getActive(project.id) : null;
  if (!active) return { outcome: 'no-session', blocker: null, startupReadiness: startupReadiness(null) };
  const resourceId = `session:${active.id}`;
  // What stood BEFORE this call, read without triggering a recheck: the
  // in-memory admission state, else the latest durable verification row.
  // `_modelAdmissionBlock` performs the recheck itself, so its answer alone
  // cannot say whether THIS call cleared the blocker or nothing was ever
  // blocked -- and the route must not claim a write it did not make.
  let alreadyVerified = profileReconciler.getAdmissionState(resourceId) === 'verified';
  let everRequested = alreadyVerified || !!profileReconciler.getDesiredProfile(resourceId);
  let latest = null;
  if (!alreadyVerified) {
    try {
      latest = _latestActivityRow(store.activity.query({ sessionId: active.id, eventType: 'session.model-launch-verified' }));
      alreadyVerified = !!(latest && latest.detail && latest.detail.ok === true);
      everRequested = everRequested || latest !== null
        || store.activity.query({ sessionId: active.id, eventType: 'session.model-launch-requested' }).length > 0;
    } catch (err) {
      log.warn('Could not read the durable model-admission activity log before a recheck', { session: active.id, error: err.message });
    }
  }
  // `force`: the Operator asked, so the passive cooldown does not apply.
  const verdict = _modelAdmissionBlock(active.id, { force: true });
  let outcome;
  if (verdict === 'model-verification-pending') outcome = 'pending';
  else if (verdict === 'model-unverified') outcome = 'unverified';
  else if (alreadyVerified || !everRequested) outcome = 'not-applicable';
  else outcome = 'verified';
  // What to tell the Operator about an `unverified` answer. A fresh recheck
  // read is the first source. When there is none because the launch ITSELF
  // already observed a different model (`_recheckModelAdmission` rightly
  // refuses to re-read a row whose `observed` is non-null -- a confirmed
  // mismatch is not "still unobserved"), the persisted row is the diagnostic,
  // read back under a strict shape check so a malformed row says nothing.
  // This reads; it never clears the blocker, writes, or touches the pane.
  const fresh = _lastRecheckObservation.get(active.id) || null;
  const persisted = outcome === 'unverified' && !fresh ? _persistedMismatch(latest) : null;
  _liveLaunchBlockerCache.delete(active.id);
  return {
    outcome,
    blocker: verdict,
    // For an `unverified` answer: what the engine's own record showed. `null`
    // = nothing observed yet (take a turn, then retry); an object = a
    // different model than `requested` (a relaunch is the remedy).
    observed: outcome === 'unverified' ? (fresh ? fresh.observed : (persisted ? persisted.observed : null)) : null,
    requested: fresh ? fresh.requested : (persisted ? persisted.requested : null),
    startupReadiness: activeStartupReadiness(project)
  };
}

/**
 * A non-empty identifier exactly as the producer wrote it: a string with no
 * leading or trailing whitespace and at least one character. Nothing is
 * normalized -- `_verifyModelAfterLaunch` persists `result.observed` verbatim
 * and `_readClaudeActiveModel` emits trimmed ids, so a padded value is a
 * malformed row, not a diagnostic to be cleaned up.
 * @param {*} value
 * @returns {boolean}
 */
function _exactIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

/**
 * The mismatch a durable `session.model-launch-verified` row records, or
 * `null` unless the row is EXACTLY the failed-mismatch contract
 * `_verifyModelAfterLaunch` writes: `ok === false` (a boolean, not merely
 * falsy); `engine` the launch's own engine, a non-empty exact string;
 * `observed` a non-array object whose `engine` equals the row's engine (an
 * observation of another engine is not this launch's) and whose `model` is a
 * non-empty exact string DIFFERENT from `model`, the requested one (an equal
 * model is not a mismatch, whatever `ok` says). An unobserved row
 * (`observed: null`), a partial object, a string where an object should be,
 * a missing or non-boolean `ok`, a cross-engine observation, an equal model
 * or a whitespace-padded identifier is not a diagnostic and reads as `null`.
 * @param {object|null} row - The latest verification row, or null.
 * @returns {{observed: {engine: string, model: string}, requested: string}|null}
 */
function _persistedMismatch(row) {
  const detail = row && row.detail;
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  if (detail.ok !== false) return null;
  if (!_exactIdentifier(detail.engine) || !_exactIdentifier(detail.model)) return null;
  const observed = detail.observed;
  if (!observed || typeof observed !== 'object' || Array.isArray(observed)) return null;
  if (!_exactIdentifier(observed.engine) || !_exactIdentifier(observed.model)) return null;
  if (observed.engine !== detail.engine) return null;
  if (observed.model === detail.model) return null;
  return { observed: { engine: observed.engine, model: observed.model }, requested: detail.model };
}

/**
 * The newest row of an activity query. `store.activity.query` orders by
 * `created_at DESC`, but that column has one-second resolution, so two rows
 * written in the same second (a launch's verification and a recheck moments
 * later) tie -- the autoincrement id breaks the tie honestly.
 * @param {Array<{id: number, createdAt: string}>} rows
 * @returns {object|null}
 */
function _latestActivityRow(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows.reduce((best, row) => (best === null || row.id > best.id ? row : best), null);
}

/**
 * The startup admission gate's read of a session (#1633): whether ordinary
 * task work — a typed command, a Medusa wake — may reach it yet. Computed the
 * same way for the status payload, the command gate, and a project card so
 * none of them can disagree about whether a session is ready.
 *
 * `sequence` is `store.launchSequences.getBySession(sessionId)`'s row.
 * A `not-applicable` sequence (the engine declares no launch-sequence
 * support) has nothing to step through, so it is `ready` unless its preflight
 * found a handoff problem recovery would normally be withheld for — `recovery`
 * itself is always `'none'` there (nothing can withhold a step that is never
 * served), so that reads `isNotApplicableDamagedHandoff`
 * (`lib/launch-recovery-clear.js`) directly instead — the same predicate the
 * recovery-clear route gates on, so a damaged sequence-less handoff and its
 * clear can never disagree about whether it is still damaged. Clearing it
 * sets `recoveryClearedAt`, which is what lets it ever reach `ready` (#1623 R2).
 *
 * A `recovery: 'required'` sequence is read through `taskStepWithheld`, not
 * the raw field: recovery only withholds the task step once the cursor
 * reaches it (`lib/launch-sequence.js#_recoveryGate`), so a launch still
 * stepping through 1-3 is `starting`, not `needs-attention`, even though its
 * eventual task step owes recovery.
 * @param {object|null} sequence - The session's current launch sequence, or null for a session with none at all
 * @returns {{state: 'starting'|'needs-attention'|'ready', step: string|null,
 *   sequenceId: number|null, revision: number|null, readyAt: string|null, blocker: string|null}}
 */
function startupReadiness(sequence) {
  if (!sequence) {
    return { state: 'ready', step: null, sequenceId: null, revision: null, readyAt: null, blocker: null };
  }
  // PRR-A finding 1, round 2 on PR #2757: a session whose launch requested a
  // model is not actually ready for work until that model is confirmed to
  // have landed, whatever the launch SEQUENCE's own staged-context-delivery
  // state says — the two are different gates (#1633's stepped context
  // delivery vs #2188's model admission). Checked first and returns
  // outright rather than folded into the branches below, so a model block
  // always wins: a sequence that would otherwise read `ready` must not hide
  // an unconfirmed model behind it.
  const modelBlock = sequence.sessionId != null ? _modelAdmissionBlock(sequence.sessionId) : null;
  if (modelBlock === 'model-unverified') {
    // #3727: Codex cannot write its model into rollout JSONL before turn 1.
    // While the hold is strictly UNOBSERVED (never an observed mismatch), the
    // launch sequence remains `starting` so its server-owned kickoff/native
    // startup turn can create that evidence without an Operator nudge.
    if (sequence.applicability !== 'not-applicable' && sequence.readyAt == null
      && modelHoldIsUnobservedOnly(sequence.sessionId)) {
      return {
        state: 'starting', step: 'Starting — verifying model with launch first turn',
        sequenceId: sequence.id, revision: sequence.revision, readyAt: null,
        blocker: 'model-verification-first-turn'
      };
    }
    return {
      state: 'needs-attention', step: null, sequenceId: sequence.id, revision: sequence.revision,
      readyAt: sequence.readyAt, blocker: 'model-unverified'
    };
  }
  if (modelBlock === 'model-verification-pending') {
    return {
      state: 'starting', step: 'Verifying launch model', sequenceId: sequence.id, revision: sequence.revision,
      readyAt: null, blocker: 'model-verification-pending'
    };
  }
  const damagedHandoff = launchRecoveryClear.isNotApplicableDamagedHandoff(sequence);
  const step = sequence.applicability === 'not-applicable'
    ? null
    : `Starting — step ${sequence.cursor + 1} of ${store.LAUNCH_STEP_IDS.length}`;
  const recoveryWithheld = sequence.applicability !== 'not-applicable' && launchSequence.taskStepWithheld(sequence);
  if (recoveryWithheld || damagedHandoff) {
    return {
      state: 'needs-attention',
      step,
      sequenceId: sequence.id,
      revision: sequence.revision,
      readyAt: sequence.readyAt,
      blocker: damagedHandoff ? sequence.preflight.verdict : 'recovery-required'
    };
  }
  if (sequence.readyAt != null || sequence.applicability === 'not-applicable') {
    return { state: 'ready', step: null, sequenceId: sequence.id, revision: sequence.revision, readyAt: sequence.readyAt, blocker: null };
  }
  // The 2-minute observation window's own stamp (#2953): a blocker only
  // while still starting. It is never cleared once a launch goes on to
  // attest READY -- `markReady` leaves it as the historical record that the
  // window fired -- so checking it here, after READY already returned
  // above, would otherwise keep reporting a session that has since attested
  // READY as stuck needs-attention forever (§2.3: "does not make a later
  // READY any less valid").
  if (sequence.unreadyAt != null) {
    return {
      state: 'needs-attention', step, sequenceId: sequence.id, revision: sequence.revision, readyAt: sequence.readyAt, blocker: 'unready'
    };
  }
  return { state: 'starting', step, sequenceId: sequence.id, revision: sequence.revision, readyAt: null, blocker: null };
}

/**
 * `startupReadiness`, resolved from a project's active session — or the
 * always-`ready` default when there is none, since a route with no active
 * session to gate answers its own 404/`no active session` refusal instead.
 *
 * Fails CLOSED, not open, when there IS an active session but no bound
 * launch-sequence row (#1633 R2): that shape is never a healthy ready
 * session — every launch binds one at start — so reading it as `ready`
 * would wave ordinary task work into a pane a launch never actually
 * finished, the one gap `startupReadiness(null)`'s own `ready` default left
 * (that default exists for the "no active session at all" case, not this one).
 * @param {object|null} project - Project row, or null for an unknown project
 * @returns {{state: 'starting'|'needs-attention'|'ready', step: string|null,
 *   sequenceId: number|null, revision: number|null, readyAt: string|null, blocker: string|null}}
 */
function activeStartupReadiness(project) {
  const active = project ? store.sessions.getActive(project.id) : null;
  if (!active) return startupReadiness(null);
  const sequence = store.launchSequences.getBySession(active.id);
  if (!sequence) {
    return { state: 'needs-attention', step: null, sequenceId: null, revision: null, readyAt: null, blocker: 'missing-launch-sequence' };
  }
  return startupReadiness(sequence);
}

/**
 * Refuse an injection that must not be typed: a declared engine startup dialog
 * is on the pane, or a stored blocker has not been positively cleared, or a
 * frame carries part of a declared dialog. The pane is read live through
 * `_reconcileLaunchBlocker`, so a blocker the operator has since answered is
 * cleared and the injection goes ahead.
 * @param {object} active - The active session row
 * @param {object} project - Its project
 * @param {{launchSend?: boolean, clearsLine?: boolean, pane?: object}} [opts] - `launchSend` marks one of a launch's own sends
 *   (the kickoff), which is also withheld from a pane that is not at the engine's empty input line.
 *   `clearsLine` marks a send that clears that line first, as `_reconcileLaunchBlocker` has it.
 *   `pane` is a `tmux.readPaneAsync` answer to judge instead of reading the pane live
 * @returns {{ok: false, error: string, startupDialog: object}|null} The refusal, or null to proceed
 */
function _refuseAtStartupDialog(active, project, opts = {}) {
  const { withhold } = _reconcileLaunchBlocker(active, governance.sessionEngineId(active, project), null, opts);
  if (!withhold) return null;
  return {
    ok: false,
    error: startupDialog.refusalText(withhold),
    startupDialog: { code: withhold.code, label: withhold.label, meaning: withhold.meaning }
  };
}

/**
 * Refuse an injection while the project's wrap pipeline is running (#2269).
 * A line ending in Enter typed into a pane mid-wrap lands in whatever step
 * the pipeline is doing at that moment — the same hazard `_refuseAtStartupDialog`
 * guards against for a different cause, and refused the same way.
 *
 * `medusa-wake` and `workload-nudge` already read `wrap-run-registry`
 * themselves before ever calling `injectCommand`, so their own skip reasons
 * (`wrap-running`) stay theirs to report and this check never fires for them
 * in practice. It exists for every caller that does not: #2269 names a
 * coordinator clearing a Builder and an Observer's restart prompt, both of
 * which reach this function with neither check of their own.
 *
 * A registry read that throws must not cost the send: this gate's job is to
 * withhold an injection, and an unreadable registry is a reason to withhold
 * it, not a reason to type anyway — the same call `medusa-wake` makes on the
 * same read.
 * @param {object} project - The project record (needs `name`)
 * @returns {{ok: false, error: string, wrapRunning: {code: string, label: string, meaning: string}}|null} The refusal, or null to proceed
 */
function _refuseAtRunningWrap(project) {
  let running;
  try {
    running = wrapRunRegistry.get(project.name).running;
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- mirrors medusa-wake's own registry read: an unreadable registry withholds the send, the same outcome as a confirmed-running wrap
    log.warn('Could not check the wrap-run registry before injecting a command; withholding the send', { project: project.name, error: err.message });
    running = true;
  }
  if (!running) return null;
  return {
    ok: false,
    error: 'WRAP_RUNNING: a wrap is running in this session; nothing is typed into it while the wrap runs',
    wrapRunning: {
      code: 'WRAP_RUNNING',
      label: 'wrap running',
      meaning: 'A wrap is running in this session. Wait for it to finish before sending a command.'
    }
  };
}

// ── Peek ──

/** Reads of panes for `peek` and the session status, one at a time per pane (#4417). */
const _paneReads = createPaneReadQueue();

/** Pane lines read to find the composer for a peek: its box and the footer below it, with room to spare. */
const PEEK_COMPOSER_LINES = 80;

/**
 * Milliseconds one read of a pane for a peek may take, from its turn on, for all
 * it asks tmux; once they are used up it asks nothing more. A caller can wait
 * longer: for the reads of this pane that are before its own, each with its own
 * limit, and for a second read when the session was replaced during the first.
 */
const PEEK_TIMEOUT_MS = 5000;

/**
 * The session whose pane is read for this project, or why there is none.
 * @param {string} projectName - Project name
 * @returns {{active: object}|{error: string}} `active` is the session's row; `error` is worded for a peek
 */
function _paneTarget(projectName) {
  const project = store.projects.getByName(projectName);
  if (!project) return { error: `Project "${projectName}" not found` };
  const active = store.sessions.getActive(project.id);
  if (active && active.tmuxSession) return { active };
  // Check if it's a webui session (no tmux)
  if (active && active.sessionMode === 'webui') return { error: 'Peek not supported for Web UI sessions' };
  return { error: `No active session for "${projectName}"` };
}

/**
 * Whether two session rows name the same pane of the same launch. The tmux name
 * alone does not say so: a project's next session gets the same one.
 * @param {object} a - A session row
 * @param {object} b - Another
 * @returns {boolean}
 */
function _samePane(a, b) {
  return a.id === b.id && a.tmuxSession === b.tmuxSession && a.startedAt === b.startedAt;
}

/**
 * Peek at recent terminal output for a project's active session.
 *
 * Asks tmux without holding the server's thread (#4417): a peek is about ten
 * tmux commands, and on a busy machine every other request waited for them.
 *
 * Time passes while tmux answers, so the session is looked up again afterwards.
 * If it ended meanwhile, what its pane showed is not served; if another took
 * its place, that one's pane is read instead, and when that happens again the
 * peek says that it does not know. A startup dialog recorded meanwhile
 * changes nothing here: a peek shows a pane and judges no dialog by it.
 * @param {string} projectName - Project name
 * @param {object} [options] - Options
 * @param {number} [options.lines] - Number of lines (default 5)
 * @param {boolean} [options.full] - Capture full scrollback buffer
 * @param {boolean} [options.composer] - Also read the composer (#3661); see {@link _peekComposer}
 * @returns {Promise<{ lines: string[]|null, tmuxSession: string|null, alternateScreen?: boolean, error: string|null,
 *   unanswered?: boolean, composer?: {state: ('empty'|'draft'|'not-located'), text: string} }>} `composer` only when
 *   asked for; `unanswered` with an error that says only that the pane could not be read, not that there is none
 */
async function peek(projectName, options = {}) {
  const refuse = (error, more) => ({ lines: null, tmuxSession: null, error, ...more });
  let target = _paneTarget(projectName);
  // Twice at most: a session replaced again while the second pane was read is
  // left to the caller's next look.
  for (let look = 0; look < 2; look++) {
    if (target.error) return refuse(target.error);
    const { active } = target;
    const lines = options.full ? null : Math.max(options.lines || 5, 1);
    // The engine belongs to it: two sessions under one tmux name, one after the
    // other, may run different ones, and the composer is judged by the engine.
    const kind = `peek ${lines === null ? 'full' : lines}${options.composer ? ` composer ${active.engineId}` : ''}`;
    const got = await _paneReads.read(active.tmuxSession, kind, () => _readPeek(active, lines, options.composer === true)); // eslint-disable-line no-await-in-loop
    target = _paneTarget(projectName);
    if (target.active && _samePane(target.active, active)) return got.error ? refuse(got.error, got.unanswered && { unanswered: true }) : got;
  }
  if (target.error) return refuse(target.error);
  // A session is there and its pane was not read: both screens are of sessions before it.
  return refuse(`The session of "${projectName}" was replaced while its pane was read`, { unanswered: true });
}

/**
 * One peek's read of a pane, bounded by {@link PEEK_TIMEOUT_MS} as a whole.
 * @param {{tmuxSession: string, engineId: (string|null)}} active - The session row
 * @param {number|null} lines - How many lines, or null for the whole scrollback
 * @param {boolean} composer - Whether to read the composer too
 * @returns {Promise<object>} As {@link peek}, for this pane
 */
async function _readPeek(active, lines, composer) {
  const { tmuxSession } = active;
  const endsAt = Date.now() + PEEK_TIMEOUT_MS;
  const silent = { error: 'tmux did not answer, so the pane could not be read', unanswered: true };

  const probe = await tmux.probeSessionAsync(tmuxSession, PEEK_TIMEOUT_MS, { strict: true });
  if (!probe.answered) return silent;
  if (!probe.live) return { error: 'tmux session not found' };
  let rest = endsAt - Date.now();
  if (!(rest > 0)) return silent;

  let capture;
  try {
    capture = await tmux.capturePaneAsync(tmuxSession, { ...(lines === null ? { full: true } : { lines }), timeout: rest, strict: true });
  } catch (err) {
    // The pane was there a moment ago. It ended since, tmux fell silent, or the
    // screen could not be had: only the first is "there is no such pane".
    if (err && err.tcUnreadable) return { error: 'the pane could not be read', unanswered: true };
    return err && err.tcTimedOut ? silent : { error: 'tmux session not found' };
  }
  const result = { lines: capture.lines, tmuxSession, alternateScreen: capture.alternateScreen, error: null };
  // #3661: the captured lines carry no colour, so a dim (SGR 2) suggested
  // prompt in the composer reads exactly like typed text. A caller that opts
  // in also gets the composer as the wake gate reads it, which does see the
  // dimming. Without the option the result keeps its legacy shape.
  // After the capture, never beside it: both would press the survey's key.
  rest = endsAt - Date.now();
  if (composer) result.composer = rest > 0 ? await _peekComposer(active, rest) : { state: 'not-located', text: '' };
  return result;
}

/**
 * The composer of a session's pane, for {@link peek}'s opt-in `composer`
 * (#3661): `empty` (nothing typed, a dim suggestion at most), `draft` (typed,
 * unsent text) or `not-located`. Read by `tmux._readDraft`, the one reading
 * of the composer, with the ACTIVE session's engine, since a session can be
 * launched under an engine other than its project's. Only `{state, text}`
 * leaves here: the reader's diagnostic reason stays internal, and the text is
 * empty unless the state is `draft`.
 * @param {{tmuxSession: string, engineId: (string|null)}} active - The active session row.
 * @param {number} timeout - Milliseconds tmux may take
 * @returns {Promise<{state: ('empty'|'draft'|'not-located'), text: string}>}
 */
async function _peekComposer(active, timeout) {
  let read;
  try {
    const pane = await tmux.readPaneAsync(active.tmuxSession, { lines: PEEK_COMPOSER_LINES, timeout });
    read = tmux._readDraft(active.tmuxSession, active.engineId, pane);
  } catch (err) {
    log.debug('Composer read for peek failed', { session: active.tmuxSession, error: err.message });
    read = null;
  }
  const state = read && (read.state === 'empty' || read.state === 'draft') ? read.state : 'not-located';
  const text = state === 'draft' && typeof read.text === 'string' ? read.text : '';
  return { state, text };
}

// ── Clipboard ──

/**
 * The newest tmux buffer for a project's active session — what the operator
 * last copied in the terminal (#438). Resolves the project and session the way
 * `peek` does, then reads the buffer through `tmux.readNewestBuffer`.
 *
 * No liveness probe, unlike `peek`: buffers belong to the tmux SERVER, not
 * to the pane, so the pane's liveness says nothing about whether there is
 * text to hand over — and a probe run through the shell cannot tell "no tmux
 * binary" from "no such session", which would turn a missing tmux into the
 * wrong 404. `readNewestBuffer` names each of those states itself.
 *
 * Every failure carries a `code` so the route can answer honestly rather than
 * with one generic 404: `NOT_FOUND` (no project / no active tmux session),
 * `NO_BUFFER` (nothing copied yet, or no tmux server to hold a buffer),
 * `TMUX_UNAVAILABLE` (no tmux binary, or tmux did not answer).
 *
 * @param {string} projectName - Project name
 * @returns {{ text: string|null, tmuxSession: string|null, error: string|null, code: string|null }}
 */
function clipboard(projectName) {
  const project = store.projects.getByName(projectName);
  if (!project) {
    return { text: null, tmuxSession: null, error: `Project "${projectName}" not found`, code: 'NOT_FOUND' };
  }

  const active = store.sessions.getActive(project.id);
  if (!active || !active.tmuxSession) {
    if (active && active.sessionMode === 'webui') {
      return { text: null, tmuxSession: null, error: 'Copy not supported for Web UI sessions', code: 'NOT_FOUND' };
    }
    return { text: null, tmuxSession: null, error: `No active session for "${projectName}"`, code: 'NOT_FOUND' };
  }

  const buffer = tmux.readNewestBuffer();
  if (buffer.ok) {
    return { text: buffer.text, tmuxSession: active.tmuxSession, error: null, code: null };
  }
  const code = (buffer.cause === 'no-buffer' || buffer.cause === 'no-server') ? 'NO_BUFFER' : 'TMUX_UNAVAILABLE';
  return { text: null, tmuxSession: active.tmuxSession, error: buffer.error, code };
}

// ── Wrap ──

/**
 * The outcome recorded for a claimed run that never produced a pipeline result:
 * the pipeline threw, the work around it threw, or reporting on it threw. Same
 * outer shape as a pipeline outcome, so the stream's `run-done`, `GET
 * /wrap/status` and `triggerWrap` all hand a caller one shape.
 *
 * @param {string} runId - The claimed run
 * @param {number} sessionId - The session the run targets
 * @param {string} error - What went wrong, worded for the operator
 * @returns {object} A `triggerWrap`-shaped failure
 */
function _unfinishedWrapResult(runId, sessionId, error) {
  return {
    ok: false,
    runId,
    sessionId,
    wrapCommand: null,
    wrapSteps: [],
    captureFields: [],
    pipelineResult: null,
    error
  };
}

/**
 * Is `active` still the project's active session? A kept wrap is reported as
 * kept only when it is (#1558).
 *
 * @param {object} project - Project record
 * @param {object} active - The session the wrap started against
 * @returns {boolean} False when it ended during the wrap, or the read failed
 */
function _sessionStillActive(project, active) {
  try {
    const current = store.sessions.getActive(project.id);
    return Boolean(current) && current.id === active.id;
  } catch (err) {
    // A failed read claims nothing: the result then says nothing about the session.
    log.warn('Could not re-read the session after a kept wrap', { project: project.name, session: active.id, error: err.message });
    return false;
  }
}

/**
 * Claim the project's single wrap slot and start the pipeline WITHOUT waiting
 * for it. The wrap POST answers 202 from this, so the operator's browser learns
 * the run's `runId` at once instead of holding a request open for the whole
 * pipeline — and a Retry can attach to the new run the moment it exists.
 *
 * #583 — server-side single-flight. Client-side guards (#519) can't span
 * tabs/devices/reloads: the 2026-07-16 incident re-fired every AI content step
 * because a second POST started a second full pipeline while the first was
 * mid-flight/zombied. Exactly one wrap pipeline may run per project; a
 * concurrent caller gets the running run's info so the route can answer 409.
 *
 * The returned `done` never rejects: `_runClaimedWrap` settles the run on every
 * path, and anything escaping it is logged and recorded here. Nothing awaits
 * `done` on the HTTP path, so a rejection would be an unhandled one — and a run
 * whose slot was never released.
 *
 * @param {object} project - Project record
 * @param {object} active - Active Session record (already verified non-null)
 * @param {object} [options] - Per-wrap user choices forwarded to the runner
 * @returns {{ok: true, runId: string, sessionId: number, done: Promise<object>} | {ok: false, code: 'WRAP_IN_PROGRESS', sessionId: number, wrapRun: object, error: string, wrapCommand: null, wrapSteps: string[], captureFields: string[], pipelineResult: null}}
 */
function _startWrapPipeline(project, active, options) {
  // Read BEFORE `begin`, which replaces this project's last-run record: a Retry
  // reuses content steps its blocked predecessor already captured (#1404).
  const previousRun = wrapRunRegistry.get(project.name);
  // #1861 — the assignment this run is admitted under. The run checks THAT
  // assignment at every boundary for its whole life, so a later assignment can
  // never authorize it (the current one is checked too, and can only tighten).
  const controlAssignmentId = controlGate.captureAssignment(project.id);
  const claim = wrapRunRegistry.begin(project.name, active.id, options);
  if (!claim.ok) {
    return {
      ok: false,
      code: 'WRAP_IN_PROGRESS',
      sessionId: active.id,
      wrapCommand: null,
      wrapSteps: [],
      captureFields: [],
      pipelineResult: null,
      wrapRun: claim.running,
      error: `A wrap is already running for "${project.name}" (started ${new Date(claim.running.startedAt).toISOString()}`
        + `${claim.running.currentStepId ? `, at step "${claim.running.currentStepId}"` : ''}). `
        + 'Poll GET /api/sessions/:project/wrap/status for its outcome instead of re-triggering.'
    };
  }

  const done = _runClaimedWrap(project, active, options, claim.runId, previousRun, controlAssignmentId)
    .catch((err) => { // prawduct:allow prawduct/broad-except -- a detached run has no caller to reject to; the failure is logged and recorded as the run's outcome
      log.error('Wrap run failed outside its pipeline', { project: project.name, runId: claim.runId, error: err.message });
      const failed = _unfinishedWrapResult(claim.runId, active.id, `wrap failed: ${err.message}`);
      if (wrapRunRegistry.finish(project.name, claim.runId, failed)) return failed;
      // `_runClaimedWrap`'s finally already recorded an outcome for this run.
      // Hand back THAT one, so an in-process caller and a browser reading the
      // stream are never told two different things about the same wrap.
      const recorded = wrapRunRegistry.get(project.name);
      return recorded.runId === claim.runId && recorded.result ? recorded.result : failed;
    });
  return { ok: true, runId: claim.runId, sessionId: active.id, done };
}

/**
 * Run a wrap whose slot is already claimed, to a settled registry entry. When
 * the pipeline run finishes (`ok`), with or without a commit, the session
 * record is transitioned to `wrapped` + tmux is killed + doc locks are
 * released, unless the operator passed `keepSessionRunning: true` (#1558).
 * Stopped and thrown runs leave the session active so the user can retry or
 * continue.
 *
 * `wrapRunRegistry.finish` is the run's ONLY terminal transition: it clears
 * `running`, appends `run-done`, and ends every open stream subscriber (#185).
 * So the whole body — including the version record and resume decision that
 * run before the pipeline — sits inside one try/finally. A throw anywhere
 * between the claim and `finish` would otherwise hold the project's slot until
 * the 30-minute stale takeover and leave every stream open with no terminal
 * frame.
 *
 * @param {object} project - Project record
 * @param {object} active - Active Session record
 * @param {object} [options] - Per-wrap user choices forwarded to the runner
 *   (e.g. `{skipTests, prHandling, keepSessionRunning}`), collected by the wrap
 *   modal and drawer.
 * @param {string} runId - The claimed run
 * @param {object} previousRun - `wrapRunRegistry.get` read before the claim
 * @param {string|null} [controlAssignmentId] - The control assignment captured when the run was admitted (#1861)
 * @returns {Promise<object>} `triggerWrap`'s outer result shape plus a
 *   `pipelineResult` field carrying the runner's structured output. The
 *   `wrapCommand`/`wrapSteps`/`captureFields` fields survive from the
 *   retired legacy NL-prompt wrap's response contract for HTTP-contract
 *   stability (the pipeline reports `wrapCommand: null`).
 */
async function _runClaimedWrap(project, active, options, runId, previousRun, controlAssignmentId = null) {
  let settled = false;
  let pipelineReturned = false;
  try {
    // Re-record project version (#101) — captures the pre-wrap state.
    // The next session launch records again, capturing any version bump
    // the wrap itself produced (e.g. CHANGELOG promotion). Non-blocking.
    projectVersion.recordVersion(project.path);

    // #4312: before the step that lists the uncommitted files. Never rejects.
    await projectHeal.refreshExclude(project.path);

    // Logged whichever way it goes: a Retry that re-prompts is indistinguishable
    // from one that correctly declined to reuse, unless the reason is recorded.
    const resume = wrapPipeline.resumableContentResults(previousRun, { sessionId: active.id, now: Date.now() });
    log.info('Wrap resume decision', { project: project.name, session: active.id, reason: resume.reason });

    let pipelineResult;
    try {
      // A wrap commits in the project's checkout. When an update is moving that
      // one, the update finishes first (#4207).
      if (updateGate.isInstallCheckout(project.path)) {
        const { outcome, reason } = await updateGate.waitUntilFree();
        if (outcome === 'busy') throw new Error(reason);
      }
      pipelineResult = await wrapPipeline.runWrapPipeline(project.name, {
        ...options,
        // Progress feed for GET /wrap/status and the live stream (#185): every
        // runner event lands in the registry's log, which also moves the
        // status pointer on `step-start`. Spread order makes this hook
        // unoverridable by caller options (which arrive from an HTTP JSON
        // body and can never legitimately carry a function).
        onStepEvent: (event) => wrapRunRegistry.emit(project.name, runId, event),
        // Same spread-order guarantee, for a stronger reason: reused content
        // lands in the wrap commit and the continuity record, so it may only
        // ever come from this server's own record of a previous run, never from
        // a request body. Always set, so a body-supplied value is replaced.
        resumeFrom: resume.results,
        // Train 21, #1585 — the run staging the handoff. Same spread-order
        // guarantee as the two above, and for the same reason: this id is what
        // binds a handoff publication to the attempt that produced it, so a
        // request body must never be able to name someone else's run.
        wrapRunId: runId,
        // #1707 — the operator's cancel: one registry decision per step
        // boundary, plus the read that lets a cancel win over a halting step.
        // Same spread-order guarantee: only this server's registry can stop a
        // run, never a request body.
        admitStep: (step) => wrapRunRegistry.admitStep(project.name, runId, step),
        isCancelRequested: () => wrapRunRegistry.isCancelRequested(project.name, runId),
        // #1861 — durable HOLD/STOP for this run's subject. Same spread-order
        // guarantee: only this server can decide whether a run is held.
        controlGate: (surface) => controlGate.checkMutation({
          surface, subject: { kind: 'job', projectId: project.id, assignmentId: controlAssignmentId }
        })
      });
    } catch (err) {
      log.error('Wrap pipeline threw', { project: project.name, error: err.message });
      const failed = _unfinishedWrapResult(runId, active.id, `wrap pipeline threw: ${err.message}`);
      settled = wrapRunRegistry.finish(project.name, runId, failed);
      return failed;
    }
    pipelineReturned = true;

    // Surface the pipeline's step IDs under the retired legacy response
    // field names — HTTP-contract stability for the run's result payload
    // (server.js#_wrapResultPayload forwards them, and GET /wrap/status
    // replays the identical shape).
    const wrapSteps = pipelineResult.results.map((r) => r.stepId);
    const captureFields = wrapDefaultPipeline.wrapShape().captureFields;

    // Session-lifecycle transition. A run that finished is a completed wrap,
    // whether or not it committed: work that shipped by PR before the wrap,
    // and wrap writes that land in ignored paths, both leave nothing to commit
    // (#1558). It records the session, tears down tmux and releases doc locks,
    // symmetrically with the legacy `completeWrap` path. The operator can ask
    // to keep the session (`keepSessionRunning`) to save state mid-session.
    // Stopped and thrown runs leave the session active so the operator can
    // answer or retry in its terminal.
    //
    // `lifecycleCompleted` is DERIVED from the write, not asserted alongside it:
    // the session can end between the pipeline starting and finishing (an
    // operator pressing Kill mid-wrap), and the transition map then refuses the
    // wrap. Setting the flag unconditionally would put "the lifecycle
    // completed" in the log beside a row that says `killed` with no summary.
    let lifecycleCompleted = false;
    const keepRequested = pipelineResult.ok === true && Boolean(options) && options.keepSessionRunning === true;
    // Train 21, #1585 — what the `handoff-stage` step staged for THIS run, if
    // anything. Read from the run's own results rather than from the store, so
    // a concurrent wrap's attempt can never be mistaken for this one's.
    const handoff = _stagedHandoff(pipelineResult, runId);
    let publicationBound = null;
    if (pipelineResult.ok && !keepRequested) {
      const completion = _completePipelineWrap(active, pipelineResult, handoff);
      if (handoff) {
        lifecycleCompleted = completion.wrapped;
        publicationBound = completion.publicationBound;
      } else {
        lifecycleCompleted = completion;
      }
    }
    // #1675 — what became of this run's handoff, carried on the result so the
    // drawer and any caller can tell a wrap the next launch resumes from from
    // one it does not.
    const handoffPublication = handoff
      ? _finalizeHandoff(project, handoff, {
        lifecycleCompleted, publicationBound, keepRequested, pipelineOk: pipelineResult.ok
      })
      : _unstagedHandoff(pipelineResult);
    // Kept means the session is still running, read from the store rather than
    // from the request: an operator can tick the box and then press Kill while
    // the wrap runs, and that session must not be reported as running.
    const sessionKept = keepRequested && _sessionStillActive(project, active);

    log.info('Wrap pipeline ran', {
      project: project.name,
      session: active.id,
      ok: pipelineResult.ok,
      blockedAt: pipelineResult.blockedAt,
      cancelledAt: pipelineResult.cancelledAt || null,
      stepCount: pipelineResult.results.length,
      commitSha: pipelineResult.commitSha,
      lifecycleCompleted,
      sessionKept,
      handoffPublication: handoffPublication.state,
      publication: handoffPublication.publicationId
    });

    const result = {
      ok: pipelineResult.ok,
      // #185 — the run's handle for GET /wrap/stream/:runId.
      runId,
      sessionId: active.id,
      // No tmux command is sent — the runner is server-side.
      wrapCommand: null,
      wrapSteps,
      captureFields,
      // Whether the session record was actually written. `ok` is the PIPELINE's
      // verdict; this is the lifecycle's, and they can disagree — a pipeline
      // that succeeds against a session someone killed mid-wrap writes nothing.
      // Returned rather than only logged so the disagreement is observable to a
      // caller and to a test. `server.js#_wrapResultPayload` doesn't forward
      // the flag itself; it turns this and `sessionKept` into `sessionOutcome`.
      lifecycleCompleted,
      // True when the run finished, the operator's `keepSessionRunning` left
      // the session open on purpose, and it is still the active session.
      sessionKept,
      handoffPublication,
      // #1707 — present only when an operator's cancel stopped the run: its
      // terminal outcome, distinct from a block (nothing to Retry or Skip).
      ...(pipelineResult.cancelledAt ? { outcome: 'cancelled' } : {}),
      pipelineResult,
      error: pipelineResult.error
    };
    // #583 — retain the outcome so any client (a reloaded page, another
    // device) can fetch it via GET /wrap/status or the stream's `run-done`.
    settled = wrapRunRegistry.finish(project.name, runId, result);
    return result;
  } finally {
    // The run must reach a terminal state whatever threw — otherwise the slot
    // and every subscriber outlive it. The recorded outcome says which side of
    // the pipeline the failure was on: after it returned, the commit (if there
    // was one) landed and the wrap itself must not be reported as failed.
    if (!settled) {
      wrapRunRegistry.finish(project.name, runId, _unfinishedWrapResult(runId, active.id, pipelineReturned
        ? 'wrap pipeline finished but reporting threw — check the server log; any commit it made still landed'
        : 'wrap failed before its pipeline ran — check the server log; nothing was committed'));
    }
  }
}

/**
 * Read the wrap-run registry state for a project (#583) — powers
 * `GET /api/sessions/:project/wrap/status` so a client can follow a
 * running wrap or fetch a finished run's result — after a reload, from
 * another device, or when its stream dropped.
 *
 * @param {string} projectName - Project name (registry key)
 * @returns {{runId: string|null, running: boolean, stale: boolean, sessionId: number|null, startedAt: number|null, currentStepId: string|null, finishedAt: number|null, result: object|null}}
 *   `running` is false for a run claimed and never settled, with `stale` true
 *   beside it (#1314), so a consumer that only asks whether a wrap is in
 *   progress gets the safe answer without knowing staleness exists.
 *   `runId` (#185) is the handle `GET /wrap/stream/:runId` takes. The wrap
 *   POST's 202 hands it to the page that started the run; this route is where
 *   any other client learns it.
 */
function getWrapRunStatus(projectName) {
  return wrapRunRegistry.get(projectName);
}

/**
 * Attach a listener to a wrap run's event log (#185) — powers
 * `GET /api/sessions/:project/wrap/stream/:runId`. Thin pass-through so the
 * route depends on the sessions module, like every other wrap route, rather
 * than reaching into the registry directly.
 *
 * @param {string} projectName - Project name (registry key)
 * @param {string} runId - The run to watch
 * @param {{onEvent: (event: object) => void, onEnd: () => void, afterSeq?: number}} listener
 * @returns {{ok: false} | {ok: true, replay: object[], finished: boolean, unsubscribe: () => void}}
 */
function subscribeWrapRun(projectName, runId, listener) {
  return wrapRunRegistry.subscribe(projectName, runId, listener);
}

/**
 * #638 — resolve a wrap PR's live release outcome (merged / pending / blocked /
 * unknown) after the wrap pipeline has already returned. The commit step arms
 * auto-merge and reports "armed", but the release only lands when GitHub merges
 * the PR server-side; this lets the drawer report the truth on demand rather
 * than painting an armed-but-unmerged (or red-and-blocked) PR as success.
 *
 * `gh` runs in the project's working tree for repo/auth context. Resolution
 * never throws — an unknown project or a `gh` failure both surface as
 * `outcome: 'unknown'` with a reason.
 *
 * @param {string} projectName - Project name
 * @param {string} prRef - A github.com PR URL or a bare PR number
 * @returns {Promise<{outcome:string, state:string|null, mergeStateStatus:string|null, url:string|null, reason:string|null}>}
 */
async function getWrapPrStatus(projectName, prRef) {
  const project = store.projects.getByName(projectName);
  if (!project || !project.path) {
    return { outcome: 'unknown', state: null, mergeStateStatus: null, url: null, reason: `project "${projectName}" not found` };
  }
  return wrapPrStatus.resolve(project.path, prRef);
}

/**
 * Synthesize a wrap-summary string from a pipeline result so the
 * `wrap_summary` column captures something meaningful when the session
 * is transitioned to `wrapped`. Reads the pipeline's own structured output
 * rather than re-parsing tmux pane text, which is why it survived the pane
 * parser it replaced.
 *
 * Resolution order: (1) the first step whose `output.parsedFields.summary`
 * is a non-empty trimmed string — `ai-content` steps with a `summary`
 * capture field (e.g. prawduct's `memory-update`); (2) the first step
 * whose `output.capturedText` is non-empty — `ai-content` steps that
 * captured raw text without parsed fields; (3) `pipelineResult.summary`
 * (reserved for a future `summary-derive` step per `lib/wrap-pipeline.js`);
 * (4) `null` — `store.sessions.wrap` accepts null and leaves the column
 * empty rather than writing an empty string.
 *
 * @param {object} pipelineResult - Output of `runWrapPipeline`
 * @returns {string|null}
 */
function _derivePipelineWrapSummary(pipelineResult) {
  if (!pipelineResult || !Array.isArray(pipelineResult.results)) return null;
  for (const r of pipelineResult.results) {
    const parsed = r && r.output && r.output.parsedFields;
    if (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      return parsed.summary.trim();
    }
  }
  for (const r of pipelineResult.results) {
    const text = r && r.output && r.output.capturedText;
    if (typeof text === 'string' && text.trim()) {
      return text.trim();
    }
  }
  if (typeof pipelineResult.summary === 'string' && pipelineResult.summary.trim()) {
    return pipelineResult.summary.trim();
  }
  return null;
}

/**
 * What the `handoff-stage` step staged for THIS run, if anything (Train 21, #1585).
 *
 * Read out of the run's own results rather than looked up in the store: a
 * concurrent wrap of another session may have staged its own attempt, and
 * finalizing someone else's is the exact failure the per-attempt design exists
 * to prevent.
 * @param {object} pipelineResult - The finished pipeline result
 * @param {string} runId - This wrap run
 * @returns {{publicationId: string, wrapRunId: string, kind: string}|null}
 */
function _stagedHandoff(pipelineResult, runId) {
  for (const result of (pipelineResult && pipelineResult.results) || []) {
    if (result.kind !== 'handoff-stage') continue;
    const out = result.output;
    if (!out || typeof out.publicationId !== 'string') return null;
    return { publicationId: out.publicationId, wrapRunId: runId, kind: out.kind };
  }
  return null;
}

/**
 * Publish this run's staged attempt, or abandon it — never leave it staged.
 *
 * A staged attempt that is neither published nor abandoned is indistinguishable
 * from one whose process died mid-wrap, which would send reconciliation looking
 * for a crash that never happened.
 *
 * Returns what happened, because the wrap's result has to say it (#1675): a
 * finished wrap whose handoff did not publish is one the next launch will not
 * resume from, and a refusal that reached only the log let the drawer call it a
 * success.
 *
 * @param {object} project - Project record
 * @param {{publicationId: string, wrapRunId: string, kind: string}} handoff - This run's attempt
 * @param {object} verdicts - What the wrap decided
 * @param {boolean} verdicts.lifecycleCompleted - Whether the session transitioned
 * @param {boolean|null} verdicts.publicationBound - Whether the attempt was bound
 * @param {boolean} verdicts.keepRequested - Whether the session was kept running
 * @param {boolean} verdicts.pipelineOk - Whether the pipeline succeeded
 * @returns {{state: string, publicationId: string, digest: (string|null), kind: string, reason: (string|null), supersededId: (string|null), supersededById: (string|null)}}
 *   `state` is `published` (current at finalization — not a promise it is still current at the
 *   next launch), `not-published` (completed, but the publish was refused) or `abandoned`.
 *   Supersession is directional: `supersededId` is the publication this one displaced,
 *   `supersededById` the newer one it lost to.
 */
function _finalizeHandoff(project, handoff, verdicts) {
  const { lifecycleCompleted, publicationBound, keepRequested, pipelineOk } = verdicts;
  const outcome = (state, reason, supersession = {}) => ({
    state,
    publicationId: handoff.publicationId,
    digest: _publicationDigest(handoff.publicationId),
    kind: handoff.kind,
    reason: reason || null,
    supersededId: supersession.supersededId || null,
    supersededById: supersession.supersededById || null
  });
  const abandon = (reason) => {
    handoffPublish.abandonHandoff(handoff.publicationId, reason);
    return outcome('abandoned', reason);
  };
  const publish = () => {
    const result = handoffPublish.publishHandoff(project, handoff.publicationId);
    if (result.published) {
      return outcome('published', null, { supersededId: result.supersededId, supersededById: result.supersededById });
    }
    // An eligible attempt that could not be published is deliberately NOT
    // abandoned: it completed, and `abandon` only moves rows whose
    // `eligible_at` is NULL precisely so a completed attempt keeps saying so.
    // It therefore stays `staged` with its eligibility intact, which is the
    // input car 21.8 reads as `handoff-unconfirmed`.
    log.warn('A completed wrap could not publish its handoff; the attempt stays eligible for reconciliation', {
      project: project.name, publication: handoff.publicationId, reason: result.reason
    });
    return outcome('not-published', result.reason, { supersededById: result.supersededById });
  };

  // A kept session has no lifecycle transition, so the checkpoint binds itself.
  if (keepRequested) {
    if (!pipelineOk) return abandon('pipeline-failed');
    const bound = store.handoffs.markCheckpointComplete(
      handoff.publicationId, handoff.wrapRunId, new Date().toISOString()
    );
    if (!bound) return abandon('checkpoint-not-bound');
    return publish();
  }

  if (!pipelineOk) return abandon('pipeline-failed');
  // Kill won the race: the attempt never completed, so it is abandoned rather
  // than published.
  if (!lifecycleCompleted) return abandon('lifecycle-incomplete');
  if (publicationBound !== true) return abandon('eligibility-not-bound');
  return publish();
}

/**
 * The recorded digest of a publication's bytes, or null when the row cannot be
 * read. The digest is what a launch compares, so it comes from the row that
 * attests to the bytes, never recomputed from a file here.
 * @param {string} publicationId
 * @returns {string|null}
 */
function _publicationDigest(publicationId) {
  try {
    const row = store.handoffs.get(publicationId);
    return row && row.fileDigest ? row.fileDigest : null;
  } catch (err) {
    log.warn('Could not read a publication row for the wrap result', { publicationId, error: err.message });
    return null;
  }
}

/**
 * The wrap result's account of its handoff when no attempt was staged (#1675).
 *
 * Read from the run's own `handoff-stage` row: a step that skipped or blocked
 * says why, and a run that stopped before the step (blocked, cancelled) never
 * reached it.
 * @param {object} pipelineResult - The finished pipeline result
 * @returns {{state: 'not-staged', publicationId: null, digest: null, kind: null, reason: string, supersededId: null, supersededById: null}}
 */
function _unstagedHandoff(pipelineResult) {
  const row = ((pipelineResult && pipelineResult.results) || []).find((r) => r && r.kind === 'handoff-stage');
  let reason;
  if (!row || row.status === 'pending') {
    reason = 'the wrap stopped before it staged a handoff';
  } else {
    const said = row.output && typeof row.output.reason === 'string' ? row.output.reason : null;
    reason = said || `the handoff step ended ${row.status || 'without a status'}`;
  }
  return { state: 'not-staged', publicationId: null, digest: null, kind: null, reason, supersededId: null, supersededById: null };
}

/**
 * Run the pipeline wrap teardown — symmetric with `completeWrap` (neither
 * commits; the pipeline's `commit` step already flushed staged writes and
 * committed). Wraps the session record, kills tmux,
 * releases doc locks, clears caches. Each teardown step is independent
 * so a failure in one (e.g. tmux already dead, lock-release threw)
 * does not prevent the others from running.
 *
 * Every log line here carries `path: 'pipeline'`, and `completeWrap`'s carry
 * `path: 'finalize'`: the two teardowns emit the same messages, and both can
 * touch one session in a single wrap (the race `/wrap/complete` answers 409
 * `SESSION_CHANGED` for), so the field is the only thing that says which
 * finalizer ran.
 *
 * @param {object} active - Active Session record being wrapped
 * @param {object} pipelineResult - Output of `runWrapPipeline`
 * @param {{publicationId: string, wrapRunId: string, kind: string}|null} [handoff] - This run's
 *   staged handoff attempt, when the `handoff-stage` step produced one. Its eligibility binds
 *   inside the same transaction as the lifecycle transition.
 * @returns {boolean|{wrapped: boolean, publicationBound: boolean|null}} Whether THIS call
 *   recorded the wrap. False when the session had already ended — the teardown still ran, but no
 *   wrap was written. With a `handoff`, an object that also says whether the attempt bound.
 */
function _completePipelineWrap(active, pipelineResult, handoff) {
  const summary = _derivePipelineWrapSummary(pipelineResult);

  // Transition the session record. `store.sessions.wrap` refuses a session that
  // has already ended (the lifecycle's transition map) and answers null, which
  // is reachable here in a way it is not from `completeWrap`: this runs after an
  // awaited pipeline, so an operator pressing Kill mid-wrap ends the row first.
  // The teardown below still runs — the pane and the listener must go either
  // way — but the caller is told the lifecycle did NOT complete, so nothing
  // records a wrap that was never written.
  let wrapped = false;
  let publicationBound = null;
  try {
    // Train 21, #1585 — when this wrap staged a handoff, the attempt's
    // eligibility is bound inside the SAME transaction as the transition, so a
    // refused transition (Kill won) binds nothing.
    const result = handoff
      ? store.sessions.wrap(active.id, summary, { publicationId: handoff.publicationId, wrapRunId: handoff.wrapRunId })
      : store.sessions.wrap(active.id, summary);
    wrapped = result !== null;
    if (wrapped && handoff) publicationBound = result.publicationBound === true;
    if (!wrapped) {
      log.warn('The wrap pipeline finished, but the session had already ended — '
        + 'no wrap was recorded', { path: 'pipeline', session: active.id });
    }
  } catch (err) {
    log.warn('store.sessions.wrap failed in the wrap lifecycle', { path: 'pipeline', session: active.id, error: err.message });
  }

  // WebUI/OpenClaw sessions record `tmuxSession: null` (#334) — the
  // pipeline is tmux-free, so there is simply no pane to kill for them.
  if (active.tmuxSession) {
    try {
      if (tmux.hasSession(active.tmuxSession)) {
        tmux.killSession(active.tmuxSession);
      }
    } catch (err) {
      log.warn('Failed to kill tmux session during wrap teardown', { path: 'pipeline', session: active.id, error: err.message });
    }
    clearIdleCache(active.tmuxSession);
  }

  // Forget this session's Medusa listener + workspace id (MED-2K9P Chunk 04).
  // Independent teardown step — resolves the owning project from the session row.
  try {
    _teardownMedusa(store.projects.get(active.projectId), active);
  } catch (err) {
    log.warn('Failed to tear down Medusa on wrap', { path: 'pipeline', session: active.id, error: err.message });
  }
  _releaseStartupChannel(active, 'session wrapped');

  try {
    const released = store.documentLocks.releaseBySession(active.id);
    if (released > 0) {
      log.info('Released document locks on wrap', { path: 'pipeline', session: active.id, count: released });
    }
  } catch (err) {
    log.warn('Failed to release document locks on wrap', { path: 'pipeline', session: active.id, error: err.message });
  }

  return handoff ? { wrapped, publicationBound } : wrapped;
}

/**
 * Resolve the project and its active session for a wrap. Shared by
 * `startWrap` and `triggerWrap` so both refuse identically.
 *
 * @param {string} projectName - Project name
 * @returns {{project: object, active: object, refusal: null} | {project: null, active: null, refusal: object}}
 */
function _wrapTarget(projectName) {
  const refuse = (error) => ({
    project: null,
    active: null,
    refusal: { ok: false, sessionId: null, wrapCommand: null, wrapSteps: [], captureFields: [], error }
  });
  const project = store.projects.getByName(projectName);
  if (!project) return refuse(`Project "${projectName}" not found`);

  // #334 — gate on session existence only, NOT on `tmuxSession`. WebUI/OpenClaw
  // sessions are recorded with `tmuxSession: null` by design; the server-side
  // wrap pipeline is tmux-free, so they must reach it instead of being
  // rejected here.
  const active = store.sessions.getActive(project.id);
  if (!active) return refuse(`No active session for "${projectName}"`);
  return { project, active, refusal: null };
}

/**
 * Start the session wrap and return as soon as the run is claimed — the call
 * behind `POST /api/sessions/:project/wrap`'s 202. The pipeline runs on; its
 * progress and outcome are read from the registry (`getWrapRunStatus`,
 * `subscribeWrapRun`).
 *
 * The pipeline is the only wrap path. There is no tmux-prompt fallback and
 * no per-project opt-out gate: every wrap runs server-side through
 * `lib/wrap-pipeline.js:runWrapPipeline`.
 *
 * @param {string} projectName - Project name
 * @param {object} [options] - Per-wrap user choices forwarded to the pipeline
 *   runner (`{skipTests, prHandling, skipAiContent, bumpLevel, proceedPastStranded, keepSessionRunning, …}`).
 *   `proceedPastStranded` lists the stranded wraps (`{remote, branch, headSha}`)
 *   the operator chose to wrap past (#1540). `keepSessionRunning: true` leaves
 *   the session open after a finished run (#1558); a non-boolean is refused.
 * @returns {{ok: true, runId: string, sessionId: number, done: Promise<object>, strandedUnchecked: string|null} | {ok: false, code?: string, items?: object[], sessionId: number|null, error: string}}
 *   `strandedUnchecked` is the reason the stranded-wrap check was skipped, or null.
 *   `done` resolves to the run's `triggerWrap`-shaped outcome and never rejects.
 *   A refusal (no project, no active session, a malformed `keepSessionRunning`,
 *   a run already in progress, or
 *   `STRANDED_WRAPS` with the blocking `items`) claims nothing and carries no `done`.
 */
function startWrap(projectName, options) {
  const target = _wrapTarget(projectName);
  if (target.refusal) return target.refusal;
  // #1558: a malformed keep-running choice is refused before anything is
  // claimed. Read as "not kept", a string "true" would end the session the
  // operator asked to keep.
  if (options && options.keepSessionRunning !== undefined && typeof options.keepSessionRunning !== 'boolean') {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      sessionId: target.active.id,
      wrapCommand: null,
      wrapSteps: [],
      captureFields: [],
      error: 'options.keepSessionRunning, when given, must be true or false'
    };
  }
  // A running wrap is followed, not re-gated: `_startWrapPipeline` refuses it
  // with the run's id, and a stranded-wrap prompt in its place would leave the
  // drawer unable to attach to the run it is already showing.
  let strandedUnchecked = null;
  if (!wrapRunRegistry.get(target.project.name).running) {
    // Stranded wraps (#1540): a soft block. The operator may wrap past the
    // listed items; that acknowledges nothing, so they still hold the next
    // launch.
    const gate = strandedWraps.wrapGate(target.project, options ? options.proceedPastStranded : undefined);
    if (!gate.ok) {
      return {
        ok: false,
        code: gate.code,
        items: gate.items,
        sessionId: target.active.id,
        wrapCommand: null,
        wrapSteps: [],
        captureFields: [],
        error: gate.error
      };
    }
    strandedUnchecked = gate.unchecked || null;
  }
  const intent = _resolveWrapIntent(target.project, target.active, options);
  // A running wrap is refused as in progress (with its run id), never re-gated
  // by this project's setting, for the same reason the stranded gate above skips it.
  if (!intent.ok && !wrapRunRegistry.get(target.project.name).running) {
    return {
      ok: false,
      code: 'WRAP_KEEP_SETTING_INVALID',
      sessionId: target.active.id,
      wrapCommand: null,
      wrapSteps: [],
      captureFields: [],
      error: intent.error
    };
  }
  const started = _startWrapPipeline(target.project, target.active, intent.ok ? intent.options : options);
  return started.ok ? { ...started, strandedUnchecked, ...intent.planned } : started;
}

/**
 * Resolve, once and before the run is claimed, whether this wrap will end its
 * session if it completes (#1708). The answer is written into the options every
 * reader of the run sees: the registry (and so `GET /wrap/status` and a Retry),
 * the `handoff-stage` step, which stages a `checkpoint` or a `final` handoff
 * from it mid-run, and the kill decision after the pipeline. Resolved at any
 * one of those sites alone, a wrap inheriting "keep" from its project would
 * stage a final handoff for a session that is then kept.
 *
 * A Retry of this session's unfinished run keeps that run's server-resolved
 * answer and its source unless the request explicitly sends a different
 * boolean: the trusted record is the run, not whatever a page replays.
 * Caller-supplied `keepSource` and `sessionOutcomePlanned` are never trusted;
 * both are overwritten or dropped here.
 *
 * @param {object} project - Project record
 * @param {object} active - The session the wrap targets
 * @param {object} [options] - The request's per-wrap choices (already validated)
 * @returns {{ok: true, options: object, planned: {sessionOutcomePlanned: 'end'|'keep', keepSource: string}} | {ok: false, error: string}}
 */
function _resolveWrapIntent(project, active, options) {
  const requested = options ? options.keepSessionRunning : undefined;
  let resolved = _inheritedKeep(project, active, requested);
  if (!resolved) {
    let readFailed = false;
    const projConfig = typeof requested === 'boolean'
      ? null
      : store.projectConfig.load(project.path, { onError: () => { readFailed = true; } });
    resolved = projectConfig.resolveKeepSessionRunning(requested, projConfig, { readFailed });
  }
  if (!resolved.ok) {
    log.warn('Wrap refused: the keep-running setting cannot be resolved', { project: project.name, error: resolved.error });
    return resolved;
  }
  const { sessionOutcomePlanned: _ignored, ...rest } = options || {};
  const resolvedOptions = { ...rest, keepSessionRunning: resolved.keep, keepSource: resolved.source };
  return { ok: true, options: resolvedOptions, planned: projectConfig.plannedSessionOutcome(resolvedOptions) };
}

/**
 * The keep-running answer a Retry inherits, or null to resolve afresh.
 *
 * A Retry follows this session's last run when that run finished without
 * completing (blocked, cancelled or failed). Its recorded answer carries over
 * unless the request sends a boolean that differs from it.
 *
 * @param {object} project - Project record
 * @param {object} active - The session the wrap targets
 * @param {*} requested - The request's `keepSessionRunning`
 * @returns {{ok: true, keep: boolean, source: string}|null}
 */
function _inheritedKeep(project, active, requested) {
  const previous = wrapRunRegistry.get(project.name);
  const recorded = previous.options;
  if (previous.running || previous.sessionId !== active.id || !previous.result || previous.result.ok === true) return null;
  if (!recorded || typeof recorded.keepSessionRunning !== 'boolean' || typeof recorded.keepSource !== 'string') return null;
  if (typeof requested === 'boolean' && requested !== recorded.keepSessionRunning) return null;
  return { ok: true, keep: recorded.keepSessionRunning, source: recorded.keepSource };
}

/**
 * Ask a project's running wrap to stop at its next step boundary (#1707) — the
 * call behind `POST /api/sessions/:project/wrap/cancel`.
 *
 * Only before the run reaches its `commit` step; the running step always
 * finishes. A cancelled run ends with `cancelledAt` set and leaves the session
 * running (as a stopped run does). What a cancel guarantees is that the wrap
 * makes no commit, branch, push, PR or auto-merge. It does not undo what the
 * steps that already ran did: content steps can edit the working tree, and
 * others write TangleClaw's database or local methodology state. Those stay,
 * uncommitted, and the report lists the steps that ran.
 *
 * @param {string} projectName - Project name
 * @param {string} runId - The run the caller is watching (from the 202 or `/wrap/status`)
 * @returns {{ok: true, runId: string, willStopBefore: string|null, finishingStepId: string|null} | {ok: false, code: 'NOT_FOUND'|'WRAP_RUN_NOT_FOUND'|'WRAP_NOT_CANCELLABLE', currentStepId?: string|null, error: string}}
 */
function cancelWrap(projectName, runId) {
  const project = store.projects.getByName(projectName);
  if (!project) return { ok: false, code: 'NOT_FOUND', error: `Project "${projectName}" not found` };
  const answer = wrapRunRegistry.requestCancel(project.name, runId);
  if (answer.ok) {
    log.info('Wrap cancel requested', { project: project.name, runId, willStopBefore: answer.willStopBefore });
    return { ok: true, runId, willStopBefore: answer.willStopBefore, finishingStepId: answer.finishingStepId };
  }
  if (answer.code === 'WRAP_NOT_CANCELLABLE') {
    return {
      ok: false,
      code: answer.code,
      currentStepId: answer.currentStepId,
      error: `The wrap is past the point of cancelling (at step "${answer.currentStepId}"): `
        + 'from the commit step on it may already have branched, committed, pushed or opened a PR, so it runs to its end.'
    };
  }
  return {
    ok: false,
    code: answer.code,
    error: `No running wrap with that run id for "${project.name}". Read GET /api/sessions/:project/wrap/status for the current run.`
  };
}

/**
 * Run the session wrap to its outcome — `startWrap` plus the wait. The
 * in-process API for a caller that wants the result rather than a handle.
 *
 * @param {string} projectName - Project name
 * @param {object} [options] - Per-wrap user choices forwarded to
 *   the pipeline runner (`{skipTests, prHandling}`).
 * @returns {Promise<{ ok: boolean, runId?: string, sessionId: number|null, wrapCommand: string|null, wrapSteps: string[], captureFields: string[], lifecycleCompleted?: boolean, sessionKept?: boolean, pipelineResult?: object, error: string|null }>}
 *   `runId` (#185) rides every outcome of a claimed run — success and thrown
 *   pipeline alike. Absent only on the refusals that never claimed one.
 */
async function triggerWrap(projectName, options) {
  const started = startWrap(projectName, options);
  if (!started.ok) return started;
  return started.done;
}

/**
 * Complete a wrap — capture summary, update session record, kill tmux.
 * Called after wrap skill has finished (detected by polling or manually).
 *
 * A session stays `active` for the whole of its wrap, so the active row IS the
 * wrapping one; there is no separate status to look under first (#1034).
 * @param {string} projectName - Project name
 * @param {string} [summary] - Wrap summary text
 * @param {number} [expectedSessionId] - The session the caller observed
 * @returns {{ session: object|null, code?: string, error: string|null }}
 *   `code: 'SESSION_CHANGED'` on both stale-view refusals — the caller named a
 *   session that had moved on, or the right one ended before the write landed.
 */
function completeWrap(projectName, summary, expectedSessionId) {
  const project = store.projects.getByName(projectName);
  if (!project) {
    return { session: null, error: `Project "${projectName}" not found` };
  }

  const target = store.sessions.getActive(project.id);
  if (!target) {
    return { session: null, error: `No active session for "${projectName}"` };
  }

  // The caller may name the session it observed. This route kills tmux and
  // commits the project repository, and it resolves its target by PROJECT — so
  // between the poll that saw a finished wrap and the POST that finalizes it, a
  // relaunch can put a different session under the same name and receive both.
  // The window is small and nobody has hit it; naming the session closes it for
  // the caller that can, while an unnamed request behaves exactly as before.
  if (expectedSessionId !== undefined && expectedSessionId !== null
      && String(target.id) !== String(expectedSessionId)) {
    return {
      session: null,
      // The condition travels as a VALUE, not as prose the route greps. Both of
      // this function's stale-view refusals carry it, so improving either
      // sentence cannot change a status code.
      code: 'SESSION_CHANGED',
      error: `Session ${expectedSessionId} is no longer the current session for "${projectName}" `
        + `(it is now ${target.id}) — nothing was changed.`
    };
  }

  // A finalize with no summary in the body records `null`, and that is
  // deliberate: the alternative is guessing one from raw pane text, which lands
  // in the wrap commit subject and the next session's prime. A wrong summary is
  // worse than an absent one (#910).
  const session = store.sessions.wrap(target.id, summary);
  if (!session) {
    // The row ended between the lookup above and this write — a kill, or a
    // pipeline that finished first. Nothing was written, so nothing after this
    // point may run: tearing down the listener and committing the repository on
    // behalf of a wrap that did not happen is the failure this whole ruling is
    // about, and answering 200 would tell the page its finalize landed.
    return {
      session: null,
      // The same stale-client-view condition as the identity check above, one
      // race later: there the caller named a session that had moved on, here it
      // named the right one and it ended underneath. A 500 would reach the page
      // as a server fault and latch its finalizer permanently on that.
      code: 'SESSION_CHANGED',
      error: `Session ${target.id} for "${projectName}" ended before this finalize could record it `
        + '— nothing was changed.'
    };
  }

  // Forget this session's Medusa listener + workspace id (MED-2K9P Chunk 04).
  _teardownMedusa(project, target);
  _releaseWrappedSession(target, 'finalize');
  log.info('Session wrapped', { path: 'finalize', project: projectName, session: session.id });

  return { session, error: null };
}

/**
 * Release what a session held besides its Medusa workspace, once its row has
 * been recorded `wrapped`: the startup channel, the tmux pane, document locks
 * and the idle cache. Each release is independent, so one failing never leaves
 * the rest held. Callers tear Medusa down themselves, first, with
 * `_teardownMedusa`: every session-end path names that call in its own body,
 * which is how a new end path is kept from stranding a live listener.
 *
 * No git here, deliberately. This sequence used to run `git add -A` and commit
 * whatever the working tree held, a leftover from the retired prompt-driven
 * wrap. That swept the operator's and co-resident sessions' uncommitted work
 * into a "Session wrap" commit (#1406); the pipeline's commit step is the only
 * wrap commit, and it commits only the session's own files.
 * @param {object} target - The session that was wrapped (`id`, `tmuxSession`)
 * @param {string} pathLabel - Which finalization ran, for the log lines
 * @param {{paneIsOurs?: boolean}} [opts] - `paneIsOurs: false` leaves the tmux
 *   pane and its idle cache alone: the name now belongs to another live session
 * @returns {void}
 */
function _releaseWrappedSession(target, pathLabel, { paneIsOurs = true } = {}) {
  _releaseStartupChannel(target, 'session wrapped');

  if (paneIsOurs && target.tmuxSession && tmux.hasSession(target.tmuxSession)) {
    try {
      tmux.killSession(target.tmuxSession);
    } catch (err) {
      log.warn('Failed to kill tmux session during wrap', { path: pathLabel, session: target.id, error: err.message });
    }
  }

  try {
    const released = store.documentLocks.releaseBySession(target.id);
    if (released > 0) {
      log.info('Released document locks on wrap', { path: pathLabel, session: target.id, count: released });
    }
  } catch (err) {
    log.warn('Failed to release document locks on wrap', { path: pathLabel, session: target.id, error: err.message });
  }

  if (paneIsOurs) clearIdleCache(target.tmuxSession);
}

/** Run-id prefix of governed-finalization handoff attempts (#2027). */
const FINALIZE_RUN_PREFIX = 'finalize-';

/**
 * Governed headless finalization (#2027): stage the session's final handoff,
 * record the session `wrapped` with that attempt bound eligible in the same
 * transaction, publish it, then tear the session down and record what each
 * teardown step achieved. No drawer, no wrap pipeline, no git.
 *
 * The caller (`lib/session-finalize.js`) has authorized the request and
 * checked every precondition. This function owns the commit point, which is
 * synchronous from the last re-check to the `active → wrapped` write, so
 * nothing can start between them. It fails closed: when staging cannot be
 * established, the session stays active and nothing is recorded.
 *
 * Everything after the write is not atomic with it (publication and external
 * teardown can fail or be interrupted), so the answer reports each one and
 * {@link finishFinalization} completes them on a repeat.
 * @param {string} projectName - Project name
 * @param {number} sessionId - The session the caller authorized and checked
 * @param {object} opts
 * @param {string} opts.summary - Factual wrap summary stored on the session row
 * @param {object} opts.audit - Detail for the `session.finalized` activity event
 * @param {(session: object, wrapRunId: string) => {publicationId: string}} opts.stage - Stages
 *   the final handoff attempt synchronously; throws when it cannot
 * @param {() => ({code: string, error: string}|null)} [opts.recheck] - A last
 *   synchronous precondition check run immediately before staging; a non-null
 *   answer refuses with nothing changed
 * @returns {{session: object|null, code?: string, error: string|null, publication?: object, teardown?: object}}
 *   `code: 'SESSION_CHANGED'` when the named session is no longer the active one
 *   or ended before the write landed; `FINALIZE_STAGE_FAILED` when the handoff
 *   could not be staged; a `recheck` refusal carries its own code.
 */
function finalizeSession(projectName, sessionId, { summary, audit, stage, recheck } = {}) {
  const project = store.projects.getByName(projectName);
  if (!project) {
    return { session: null, error: `Project "${projectName}" not found` };
  }
  const target = store.sessions.getActive(project.id);
  if (!target || String(target.id) !== String(sessionId)) {
    return {
      session: null,
      code: 'SESSION_CHANGED',
      error: `Session ${sessionId} is no longer the current session for "${projectName}" — nothing was changed.`
    };
  }
  const refusal = recheck ? recheck() : null;
  if (refusal) return { session: null, code: refusal.code, error: refusal.error };

  // An attempt staged by an earlier request that never reached the transition
  // (a crash, or a refusal between staging and the write) never completed, so
  // it is abandoned before a new one is staged. Only rows that were never bound
  // eligible move; a completed attempt keeps saying so.
  for (const leftover of store.handoffs.listBySessionRunPrefix(target.id, FINALIZE_RUN_PREFIX)) {
    if (leftover.state === 'staged' && !leftover.eligibleAt) {
      handoffPublish.abandonHandoff(leftover.publicationId, 'superseded by a later finalize attempt');
    }
  }

  const wrapRunId = `${FINALIZE_RUN_PREFIX}${crypto.randomUUID()}`;
  let staged;
  try {
    staged = stage(target, wrapRunId);
  } catch (err) { // prawduct:allow prawduct/broad-except -- any staging failure must leave the session active; it is reported, never swallowed
    log.warn('Could not stage the final handoff; the session stays active', { project: projectName, session: target.id, error: err.message });
    return {
      session: null,
      code: 'FINALIZE_STAGE_FAILED',
      error: `The final handoff could not be staged (${err.message}); the session was not finalized and nothing else was changed.`
    };
  }

  let wrapped;
  try {
    wrapped = store.sessions.wrap(target.id, summary, { publicationId: staged.publicationId, wrapRunId, requireBound: true });
  } catch (err) {
    if (!(err instanceof store.StoreError) || err.code !== 'PUBLICATION_NOT_BOUND') throw err;
    // The end and its handoff go together or not at all: the session stays active.
    handoffPublish.abandonHandoff(staged.publicationId, 'the attempt could not be bound to the session end');
    return {
      session: null,
      code: 'FINALIZE_STAGE_FAILED',
      error: 'The final handoff could not be bound to the session end; the session was not finalized and nothing else was changed.'
    };
  }
  if (!wrapped) {
    handoffPublish.abandonHandoff(staged.publicationId, 'the session ended before finalize recorded it');
    return {
      session: null,
      code: 'SESSION_CHANGED',
      error: `Session ${target.id} for "${projectName}" ended before this finalize could record it — nothing was changed.`
    };
  }
  // Bound by construction here (`requireBound`), so the flag carries nothing.
  const session = { ...wrapped };
  delete session.publicationBound;
  // Recorded before publication and teardown, so the audit exists whatever they do.
  store.activity.log({
    projectId: project.id, sessionId: session.id, eventType: 'session.finalized',
    detail: { ...audit, publicationId: staged.publicationId }
  });
  // #2073/#2817 PRR-B I-Gate Round 4: durably pin this finalize for
  // `lib/lifecycle-handoff.js`'s own open handoff (if any) on this project
  // -- the activity-log row above proves the same fact, but that table
  // prunes per event_type GLOBALLY across every project, so an unrelated
  // fleet finalize could displace it before a delayed/restarted delegate
  // ever asks. A lazy require, so a project this module runs for that
  // never opened a handoff pays nothing beyond one no-op query.
  try {
    require('./lifecycle-handoff').pinInitiationEvidence(project.id, session.id, 'finalize');
  } catch (err) { // prawduct:allow prawduct/broad-except -- pinning a handoff's evidence must never break finalize itself
    log.warn('Could not pin lifecycle-handoff finalize evidence', { project: projectName, session: session.id, error: err.message });
  }

  const finished = finishFinalization(project, session);
  log.info('Session finalized headlessly', {
    path: 'governed-finalize', project: projectName, session: session.id,
    mode: audit && audit.mode, publication: finished.publication.state, surviving: finished.teardown.surviving
  });
  return { session, error: null, ...finished };
}

/**
 * Whether this path ended a session: it holds a final handoff attempt of this
 * path's that its lifecycle transition bound. Read from the attempt record, not
 * from any text, so nothing another path writes can claim it.
 * @param {object} session - A session
 * @returns {boolean}
 */
function isFinalizedByGovernedPath(session) {
  return store.handoffs.listBySessionRunPrefix(session.id, FINALIZE_RUN_PREFIX).some(_boundFinal);
}

/**
 * Whether a handoff attempt is a final this path's lifecycle transition bound:
 * the one predicate both "did this path end the session" and "which attempt
 * does a repeat finish" read.
 * @param {object} attempt - A publication row
 * @returns {boolean}
 */
function _boundFinal(attempt) {
  return attempt.kind === 'final' && attempt.eligibleVia === 'lifecycle-wrap' && Boolean(attempt.eligibleAt);
}

/**
 * What of a finalized session's resources is still held. Each is read from the
 * live source, not from a record, so the answer is true after a restart too.
 * @param {object} project - The session's project
 * @param {object} session - The finalized session
 * @param {boolean} paneIsOurs - Whether the tmux name still belongs to this session
 * @returns {string[]} Names of surviving resources: `medusa`, `startup-channel`, `tmux`
 */
function _survivingResources(project, session, paneIsOurs) {
  const surviving = [];
  let workspace = null;
  try {
    workspace = require('./medusa-registry').getWorkspaceId(project.path, session.id);
  } catch (err) {
    log.warn('Could not read the Medusa registry to check teardown', { session: session.id, error: err.message });
    workspace = 'unreadable';
  }
  if (workspace || medusa.getStatus(session.id).state !== 'off') surviving.push('medusa');
  if (store.startupControlChannels.getOpenBySession(session.id)) surviving.push('startup-channel');
  if (paneIsOurs && session.tmuxSession && tmux.hasSession(session.tmuxSession)) surviving.push('tmux');
  return surviving;
}

/**
 * Whether a finalized session's tmux name is still its own. Pane names are per
 * project, so after a relaunch the same name is the new session's live pane,
 * and a repeat finalize for the old session must never touch it.
 * @param {object} project - The session's project
 * @param {object} session - The finalized session
 * @returns {boolean}
 */
function _paneIsOurs(project, session) {
  const active = store.sessions.getActive(project.id);
  return !(active && active.id !== session.id && active.tmuxSession && active.tmuxSession === session.tmuxSession);
}

/**
 * Publish a finalized session's final handoff and release whatever it still
 * holds, recording the outcome of each step. Safe to run any number of times:
 * a published attempt stays published, a released resource is not released
 * twice, and each run reports the state it leaves behind. The first finalize
 * runs it, and a repeat request runs it again to finish what an interruption
 * left, so an answer never claims completion while anything survives.
 * @param {object} project - The session's project
 * @param {object} session - A session this path recorded `wrapped`
 * @returns {{publication: {id: (string|null), digest: (string|null), state: string, reason: (string|null)},
 *   teardown: {steps: object, surviving: string[]}, complete: boolean}}
 */
function finishFinalization(project, session) {
  const bound = store.handoffs.listBySessionRunPrefix(session.id, FINALIZE_RUN_PREFIX).filter(_boundFinal).pop() || null;
  let publication;
  if (!bound) {
    publication = { id: null, digest: null, state: 'missing', reason: 'no eligible final attempt is bound to this session' };
  } else if (bound.state === 'published') {
    publication = { id: bound.publicationId, digest: bound.fileDigest, state: 'published', reason: null };
  } else {
    const result = handoffPublish.publishHandoff(project, bound.publicationId);
    const after = store.handoffs.get(bound.publicationId);
    publication = {
      id: bound.publicationId,
      digest: bound.fileDigest,
      state: result.published ? 'published' : (after ? after.state : 'unknown'),
      reason: result.reason || null
    };
  }

  const paneIsOurs = _paneIsOurs(project, session);
  const before = _survivingResources(project, session, paneIsOurs);
  if (before.includes('medusa')) _teardownMedusa(project, session);
  // The rest are each idempotent and cheap, and document locks and the idle
  // cache have no live reading to check first, so they are always released.
  _releaseWrappedSession(session, 'governed-finalize', { paneIsOurs });
  const surviving = _survivingResources(project, session, paneIsOurs);
  const steps = {};
  for (const name of ['medusa', 'startup-channel', 'tmux']) {
    if (name === 'tmux' && !paneIsOurs) steps[name] = 'reassigned';
    else if (!before.includes(name)) steps[name] = 'already-released';
    else steps[name] = surviving.includes(name) ? 'failed' : 'released';
  }
  store.activity.log({
    projectId: project.id, sessionId: session.id, eventType: 'session.finalize-teardown',
    detail: { publication, steps, surviving }
  });
  // A publication superseded by a newer one completed; it is simply no longer
  // current, which is not a failure of this finalization.
  const publicationDone = publication.state === 'published' || publication.state === 'superseded';
  return { publication, teardown: { steps, surviving }, complete: publicationDone && surviving.length === 0 };
}

// ── Kill Session ──

/**
 * Kill a session — force-stop affordance. Targets the project's active session,
 * which includes one stuck mid-wrap (that is exactly when kill is most needed,
 * #105). When there is none, reconciles orphaned tmux state if any is found
 * under the project's expected tmux name.
 * @param {string} projectName - Project name
 * @param {string} [reason] - Kill reason
 * @param {string} [source] - How the stop arrived (#2249); defaults to
 *   `store.SESSION_STOP_SOURCES.API` — this function's one HTTP-facing caller
 *   (`lib/routes/sessions.js`'s `DELETE /api/sessions/:project`) passes none.
 * @returns {{ session: object|null, error: string|null, reconciled?: boolean }}
 */
function killSession(projectName, reason, source) {
  const project = store.projects.getByName(projectName);
  if (!project) {
    return { session: null, error: `Project "${projectName}" not found` };
  }

  // A session mid-wrap is still `active`, so this one lookup covers the case
  // the kill button most exists for — an engine that never finished the wrap
  // protocol, or a restart that orphaned the pane (#105).
  const target = store.sessions.getActive(project.id);

  if (!target) {
    // A launch that waits for its engine has no row yet. It ends itself, with
    // the server it started, before it would create a pane.
    const starting = _waitingLaunches.get(project.id);
    const stoppedLaunch = starting ? { stoppedLaunch: true } : {};
    if (starting) {
      starting.stopped = 'the session was killed';
      log.info('Stopped a launch that was waiting for its engine', { project: projectName, reason });
    }
    // Reconcile orphan tmux: DB has no row but tmux still has a session under
    // the project's expected name. Manual cleanup used to require shell access;
    // the kill button now handles it.
    const tmuxName = tmux.toSessionName(projectName);
    if (tmux.hasSession(tmuxName)) {
      try {
        tmux.killSession(tmuxName);
        clearIdleCache(tmuxName);
        log.warn('Killed orphan tmux session with no DB row', { project: projectName, tmux: tmuxName, reason });
        return { session: null, reconciled: true, ...stoppedLaunch, error: null };
      } catch (err) {
        return { session: null, error: `Failed to kill orphan tmux: ${err.message}` };
      }
    }
    if (starting) return { session: null, ...stoppedLaunch, error: null };
    return { session: null, error: `No active session for "${projectName}"` };
  }

  // Update session record. A null means the row ended between the lookup and
  // here — the tmux teardown below is still the right thing to do (an orphaned
  // pane is an orphaned pane), but the caller must not be told this call killed
  // a session it did not.
  const session = store.sessions.kill(target.id, reason, source || store.SESSION_STOP_SOURCES.API);
  const killedByThisCall = session !== null;

  // Forget this session's Medusa listener + workspace id (MED-2K9P Chunk 04).
  _teardownMedusa(project, target);
  _releaseStartupChannel(target, 'session killed');

  // Tear down session resources based on mode
  if (target.sessionMode === 'webui') {
    // Web UI mode — tear down SSH tunnel
    tunnel.killTunnel(projectName);
  } else {
    // tmux mode — kill tmux session
    if (target.tmuxSession && tmux.hasSession(target.tmuxSession)) {
      try {
        tmux.killSession(target.tmuxSession);
      } catch (err) {
        log.warn('Failed to kill tmux session', { error: err.message });
      }
    }
  }

  // Release any document locks held by this session
  try {
    const released = store.documentLocks.releaseBySession(target.id);
    if (released > 0) {
      log.info('Released document locks on kill', { session: target.id, count: released });
    }
  } catch (err) {
    log.warn('Failed to release document locks on kill', { error: err.message });
  }

  clearIdleCache(target.tmuxSession);
  if (!killedByThisCall) {
    // The row was ended by something else between the lookup and the write — a
    // wrap that finished first, most likely. The operator's ask is satisfied
    // either way (the pane and the listener are gone), so this returns the row
    // rather than an error, and the caller gets the TRUE status: `wrapped`, not
    // `killed`. Only the log says this call was not the one that ended it —
    // claiming a second ending for one death is what the transition map exists
    // to stop.
    //
    // Deliberately NOT `reconciled`. That flag means "there was no DB row at
    // all", and its route branch answers without a `sessionId`; there IS a row
    // here, and the caller should have it.
    log.warn('Kill tore down a session that had already ended', {
      project: projectName, session: target.id, reason
    });
    return { session: store.sessions.get(target.id), error: null };
  }

  log.info('Session killed', { project: projectName, session: session.id, reason });

  return { session, error: null };
}

// ── Session History ──

/**
 * Get session history for a project.
 * @param {string} projectName - Project name
 * @param {object} [options]
 * @param {number} [options.limit] - Max sessions (default 20)
 * @param {string} [options.status] - Filter by status
 * @returns {{ sessions: object[], total: number, error: string|null }}
 */
function getSessionHistory(projectName, options = {}) {
  const project = store.projects.getByName(projectName);
  if (!project) {
    return { sessions: [], total: 0, error: `Project "${projectName}" not found` };
  }

  const sessionList = store.sessions.list(project.id, {
    limit: options.limit || 20,
    status: options.status
  });

  const total = store.sessions.count(project.id, {
    status: options.status
  });

  return {
    sessions: sessionList.map((s) => ({
      id: s.id,
      engine: s.engineId,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      status: s.status,
      durationSeconds: s.durationSeconds,
      wrapSummary: s.wrapSummary
    })),
    total,
    error: null
  };
}

// ── Helpers ──

/**
 * Prefix a launch command with an inline PATH export so `tc` survives the
 * pane shell's rc processing (#1140).
 *
 * The `-e PATH=...` prepend on `tmux new-session` is not enough on its own:
 * tmux runs the command through the user's shell, and rc processing (macOS
 * `/usr/libexec/path_helper` in `/etc/zprofile`, plus any rc that reassigns
 * PATH) rebuilds PATH before the command body executes — probe-verified on the
 * live host, where the launched engine process carried no trace of the
 * prepend and `which tc` failed in every pane. An export embedded in the
 * command body runs AFTER the rc files, so it survives; child processes then
 * inherit it (rc re-processing in children demotes but does not lose it).
 * The env prepend stays as well — it is correct on shells that don't clobber.
 *
 * Bounded degradations, recorded rather than silent:
 * - No command (a bare interactive pane): nothing to ride — the env prepend
 *   is the only floor, i.e. today's behavior.
 * - A bin dir with shell-unsafe characters would break out of the double
 *   quotes; refuse the wrapper and log, never build a broken command.
 *
 * The Master pane is wrapped too (#1141): it carries TANGLECLAW_ROLE=master
 * instead of a project id, so a PATH-reachable `tc` there answers the master
 * identity honestly rather than "not launched under TangleClaw".
 *
 * @param {string|undefined} launchCmd - The engine launch command, or undefined
 * @param {string} [binDirOverride] - Test seam: the bin dir to assert safe and
 *   prepend (production callers omit it — the repo's own `bin/` is the floor)
 * @returns {string|undefined} The wrapped command, or the input unchanged
 */
function _withPathFloor(launchCmd, binDirOverride) {
  if (!launchCmd) return launchCmd;
  const binDir = binDirOverride || path.join(__dirname, '..', 'bin');
  if (/["`$\\\n\r]/.test(binDir)) {
    log.warn('PATH floor wrapper skipped — bin dir contains shell-unsafe characters; tc will not resolve by name in this pane', { binDir });
    return launchCmd;
  }
  return `export PATH="${binDir}:$PATH"; ${launchCmd}`;
}

/**
 * Re-assert the merge-role-guard `gh` wrapper dir the SAME way
 * {@link _withPathFloor} re-asserts `bin/` — layered around it, never
 * inside it: `_withPathFloor`'s own exact output shape is pinned by
 * `test/tc-cli.test.js`'s regression coverage for #1140 (the env-prepend-
 * alone-gets-rebuilt-away incident that function itself exists to fix), so
 * this composes a second, independent `export PATH=...;` prefix rather than
 * changing what that one returns. Production-only: a caller that wants one
 * exact floor (tests) calls `_withPathFloor` directly and skips this.
 * @param {string|undefined} launchCmd
 * @returns {string|undefined}
 */
function _withMergeGuardFloor(launchCmd) {
  if (!launchCmd) return launchCmd;
  const binDir = path.join(__dirname, '..', 'bin');
  const guardDir = _mergeRoleGuardWrapperDir();
  // ONE combined floor, never two stacked `export PATH=...; ` prefixes:
  // `lib/recorded-launch-command.js#_withoutPathFloor` deliberately strips
  // only the single prefix `_withPathFloor` itself writes (test/recorded-
  // launch-command.test.js's own regression coverage for #2228 -- a SECOND
  // stacked export is left alone on purpose, so an isolation check sees it
  // rather than having it silently peeled away). `_withPathFloor`'s own
  // `binDirOverride` seam accepts any safe string, including one that
  // already has further `:`-joined directories in it, so passing the pair
  // through it strips as cleanly as the single-directory case always did.
  return _withPathFloor(launchCmd, guardDir ? `${binDir}:${guardDir}` : binDir);
}

/**
 * De-duplicate a list of hosts, preserving first-seen (priority) order —
 * the same ordering contract `lib/openclaw-remote.js#resolveReachableHost`
 * applies to its own candidate list.
 * @param {string[]} hosts
 * @returns {string[]}
 */
function _dedupeHosts(hosts) {
  const seen = new Set();
  const out = [];
  for (const h of hosts) {
    if (!h || seen.has(h)) continue;
    seen.add(h);
    out.push(h);
  }
  return out;
}

/**
 * Build the tmux launch command from an engine profile.
 * For OpenClaw engines, builds an SSH command from the connection config.
 * @param {object} engineProfile - Engine profile
 * @param {object} [project] - Project record (needed for OpenClaw resolution)
 * @param {string} [launchMode] - Launch mode key from engineProfile.launchModes
 * @param {string|null} [modelId] - A model that passed `engineModels.checkSelection`.
 * @param {string|null} [effortId] - A reasoning-effort level that passed `engineModels.checkEffortSelection`.
 * @returns {string|undefined}
 */
function _buildLaunchCommand(engineProfile, project, launchMode, modelId = null, effortId = null) {
  // OpenClaw engine: build SSH command from connection config
  const engineId = project ? (project.engineId || '') : '';
  if (engineId.startsWith('openclaw:')) {
    const connId = engineId.slice('openclaw:'.length);
    const conn = store.openclawConnections.get(connId);
    if (!conn) {
      log.warn('OpenClaw connection not found for launch', { connId });
      return undefined;
    }
    // #1531: use whichever address the resolver last actually used, falling
    // back to conn.host when nothing has resolved it yet. This function is
    // synchronous (build-time, not launch-time), so it reads the resolver's
    // cache rather than awaiting a fresh probe. getActiveRoute itself now
    // honors the resolver's TTL (I-Gate Round 4), so a route handed back
    // here is never stale by construction.
    const activeRoute = openclawRemote.getActiveRoute(connId);
    const hasFallbacks = Array.isArray(conn.fallbackHosts) && conn.fallbackHosts.length > 0;

    // I-Gate Round 4 C1: even a FRESH cached route is still just one
    // measurement — the host it names can die at any point inside its own
    // TTL window, same as the primary can. Collapsing to a single command
    // whenever a route happened to be cached (Round 3's fix) left exactly
    // that case stuck: a recently-resolved fallback that stopped answering
    // had no further candidate to try. Whenever there is more than one
    // candidate at all, the command always tries every one of them, in
    // priority order — a cached answer only ever picks which one goes
    // FIRST, never whether the others are offered.
    const allHosts = _dedupeHosts([conn.host, ...(hasFallbacks ? conn.fallbackHosts : [])]);
    const candidates = (activeRoute && activeRoute.activeHost)
      ? _dedupeHosts([activeRoute.activeHost, ...allHosts])
      : allHosts;

    // #316: host/sshUser/sshKeyPath/cliCommand are interpolated into the shell
    // command string below. Connection records aren't shape-validated at write
    // time, so guard here before launch — refuse rather than risk injection.
    // Every CANDIDATE is checked, not just the one about to be used first.
    for (const h of candidates) {
      const unsafe = unsafeReason({ ...conn, host: h });
      if (unsafe) {
        log.warn('OpenClaw launch refused — unsafe connection field', { connId, reason: unsafe });
        return undefined;
      }
    }
    const cliCmd = conn.cliCommand || 'openclaw-cli';
    // cliCmd sits inside double quotes; reject characters that could break out
    // of the quoting or trigger substitution (" ` $ \ or control chars), while
    // still allowing a command with plain flags.
    if (/["`$\\\n\r]/.test(cliCmd)) {
      log.warn('OpenClaw launch refused — unsafe cliCommand', { connId });
      return undefined;
    }
    const keyPath = expandHomePath(conn.sshKeyPath);

    // No fallbackHosts at all: the one candidate it always was, same command
    // shape as before this feature existed.
    if (candidates.length <= 1) {
      return `ssh -t -i "${keyPath}" ${conn.sshUser}@${candidates[0]} "${cliCmd}"`;
    }
    // More than one candidate, cached or not: try each in order until one
    // actually CONNECTS. A short ConnectTimeout keeps a dead host from
    // stalling the whole chain for the ssh client's own (much longer)
    // default.
    //
    // I-Gate Round 7: a plain `||` join was wrong — OpenSSH exits 255 on a
    // transport failure, but ALSO returns the remote command's own exit
    // status verbatim otherwise, so a Round-7-style "retry on 255" chain
    // that runs `openclaw-cli` directly inside the failover loop cannot
    // tell a transport failure apart from openclaw-cli itself exiting 255
    // (I-Gate Round 7 C1). The fix is to never run the real command until a
    // candidate is already known reachable: a separate, cheap `true` probe
    // (which only ever tests the SSH connection, never the remote
    // application) selects `$_tc_target` first — looping only while a
    // probe fails, `&&break`ing the instant one connects — and the real
    // CLI then runs exactly once, against that one target, whatever it
    // exits. If every candidate is unreachable the loop still ends with
    // the last one tried, so the real command's own failure is still what
    // surfaces, same as a single-candidate connection ever has.
    const targets = candidates.map((h) => `${conn.sshUser}@${h}`).join(' ');
    return `for _tc_t in ${targets}; do _tc_target="$_tc_t"; `
      + `ssh -o ConnectTimeout=5 -i "${keyPath}" "$_tc_t" true >/dev/null 2>&1 && break; done; `
      + `ssh -o ConnectTimeout=5 -t -i "${keyPath}" "$_tc_target" "${cliCmd}"`;
  }

  if (!engineProfile.launch) return undefined;
  let cmd = engineProfile.launch.shellCommand;
  if (engineProfile.launch.args && engineProfile.launch.args.length > 0) {
    cmd += ' ' + engineProfile.launch.args.join(' ');
  }

  // Append launch mode args if a valid mode is specified.
  //
  // A mode key this engine does not define used to fall through in silence, so
  // the session launched with engine defaults while reporting the mode the
  // caller asked for — an operator who selected "Bypass" got an interactive
  // agent and no indication of it. Modes are not portable across engines (Codex
  // has no `acceptEdits`, Claude has no `fullAuto`), and a caller may name any
  // key, so the mismatch is reachable in normal use. Launching with defaults is still the right
  // fallback — refusing would strand a project over a cosmetic setting — but it
  // has to say so.
  if (launchMode && engineProfile.launchModes) {
    if (!engines.honorsLaunchMode(engineProfile, launchMode)) {
      log.warn('Launch mode not honored by this engine — launching with engine defaults', {
        project: (project && project.name) || null,
        engine: engineProfile.id,
        launchMode,
        available: Object.keys(engineProfile.launchModes).join(',')
      });
    } else {
      const modeArgs = engineProfile.launchModes[launchMode].args;
      if (modeArgs && modeArgs.length > 0) cmd += ' ' + modeArgs.join(' ');
    }
  }

  // #2188: the exact model id, as this engine's own flag — never a string
  // this function assembled from `modelId` directly. `modelId` arrives here
  // only once the caller (`launchSession`) has already run `checkSelection`
  // and refused the launch on anything it did not confirm, so `modelArgv`'s
  // own "the caller must have asked checkSelection first" contract is met;
  // it still throws if that contract were ever violated, rather than launch
  // silently without the model that was asked for.
  if (modelId) {
    cmd += ' ' + engineModels.modelArgv(engineProfile, modelId).join(' ');
  }

  // (#2188 effort axis) Strip any reasoning-effort argument the base launch
  // args or launch-mode args already carry for THIS profile's own mechanism
  // before appending the selected one, so a selection always REPLACES what
  // the profile declares rather than appending a second, conflicting
  // argument (`--effort high --effort medium`, or two competing `-c
  // model_reasoning_effort=` overrides) — a profile with an effort value
  // baked into its base args would otherwise stay stuck at that value on
  // every launch no matter what was selected. `flag`/`configKey` need no
  // regex escaping: `MODEL_FLAG`/`EFFORT_CONFIG_KEY` (`lib/engine-models.js`)
  // already restrict both to letters, digits, `-`, `_` and `.` — no
  // character either pattern below would read specially.
  if (effortId) {
    const effortBlock = engineProfile.effort;
    if (effortBlock && effortBlock.mode === 'flag' && typeof effortBlock.flag === 'string') {
      cmd = cmd.replace(new RegExp(`(?:^|\\s)${effortBlock.flag}\\s+\\S+`, 'g'), '').replace(/\s{2,}/g, ' ').trim();
    } else if (effortBlock && effortBlock.mode === 'config' && typeof effortBlock.configKey === 'string') {
      cmd = cmd.replace(new RegExp(`(?:^|\\s)-c\\s+${effortBlock.configKey}=\\S+`, 'g'), '').replace(/\s{2,}/g, ' ').trim();
    }
    cmd += ' ' + engineModels.effortArgv(engineProfile, effortId).join(' ');
  }

  return cmd;
}

/** How long after launch to verify a requested model actually landed (#2188/#1967, PRR-A findings 1+2 on PR #2757). */
const MODEL_RECONCILE_DELAY_MS = 6000;

/** Bounded retries for a structured record that simply hasn't appeared yet (#2188/#1967, PRR-A round 6 on PR #2757). */
const MODEL_RECONCILE_MAX_ATTEMPTS = 5;

/**
 * Verify a just-launched session's pane against the model it was launched
 * with, and reconcile a mismatch through the Session Profile Reconciler
 * (`lib/profile-reconciler.js`) — the "actual" half of the requested/actual
 * receipt the pre-launch validation in `launchSession` records the
 * "requested" half of, and the reconciler's one production call site.
 *
 * Exported separately from its scheduling wrapper (`_scheduleModelReconciliation`)
 * so a test can call it directly and deterministically, without waiting on a
 * real timer. The session's own id is passed as the reconciler's
 * `currentGeneration` seam: a session that has since ended and been replaced
 * (a relaunch under a new session id, while this call was still pending) no
 * longer matches, which only matters once this function also authorizes a
 * `/clear` — it does not yet, since nothing here records a checkpoint, but
 * threading it through now means a future caller that does cannot forget to.
 *
 * @param {string} tmuxSession
 * @param {number} sessionId
 * @param {number} projectId
 * @param {string} engineId
 * @param {string} model
 * @param {object} [deps] - Forwarded to `profileReconciler.reconcile` (its `tmux` seam, etc.) — test-only.
 * @param {string|null} [effort] - #2188 effort axis, appended AFTER `deps`
 *   (never inserted before it) so every existing direct caller that passes
 *   `deps` as its 6th argument keeps working unchanged. Re-stated here so
 *   this call does not WIPE it — `setDesiredProfile` replaces the whole
 *   stored record, and the original launch-time call (above, in
 *   `launchSession`) is the only other writer, so omitting it would
 *   silently erase a real selection back to null the moment verification
 *   runs (PRR-A's R1 catch on PR #2974's own #2188 effort work).
 * @returns {Promise<object>} The reconciler's own result (`{ok, state, reason?, observed?}`).
 */
async function _verifyModelAfterLaunch(tmuxSession, sessionId, projectId, engineId, model, deps = {}, effort = null) {
  const resourceId = `session:${sessionId}`;
  profileReconciler.setDesiredProfile(resourceId, { engine: engineId, model, effort });
  // PRR-A finding 4 (round 2 on PR #2757): a project can end this session and
  // relaunch under a new one while this deferred check is still pending (it
  // runs on a timer, after the synchronous launch has already returned) —
  // `stillValid` is read again before the reconciler observes and before it
  // issues each control, so a superseded session aborts instead of acting on
  // (or reporting against) a pane that is no longer this launch's.
  const defaultStillValid = () => {
    const active = store.sessions.getActive(projectId);
    return Boolean(active && active.id === sessionId);
  };
  // PRR-A round 5 on PR #2757: the production path is wired all the way to
  // the engine's own out-of-band session record (`_readCodexActiveModel` /
  // `_readClaudeActiveModel` in `lib/profile-reconciler.js`), which key on
  // the project's path and the session's own start time — `store.projects.get`
  // (not `getById`; this repo's real function has no `getById`) and the
  // active session row are read once, here, for exactly that. Wrapped: this
  // lookup must not be able to crash the whole deferred check on a store
  // fault any more than the admission check it feeds elsewhere may (same
  // reasoning as `_modelAdmissionBlock`'s own durable-read try/catch) — a
  // caller's own `deps.projectPath`/`deps.startedAtMs` (tests; a future
  // caller) still wins via the `...deps` spread below either way.
  // PRR-A round 7 on PR #2757: `activeNow.startedAt` is SQLite's own
  // `datetime('now')` write — a bare UTC string with no `'Z'` — so it is
  // parsed through `parseLaunchTimestampMs`, never bare `Date.parse`, which
  // would read it as LOCAL time and land hours off on any non-UTC host.
  let projectPath = null;
  let startedAtMs = null;
  try {
    const project = store.projects.get(projectId);
    const activeNow = store.sessions.getActive(projectId);
    projectPath = project ? project.path : null;
    startedAtMs = activeNow && activeNow.startedAt ? profileReconciler.parseLaunchTimestampMs(activeNow.startedAt) : null;
  } catch (err) {
    log.warn('Could not resolve projectPath/startedAtMs for launch-time model verification', { session: sessionId, error: err.message });
  }
  let result;
  try {
    result = await profileReconciler.reconcile(resourceId, tmuxSession, {
      currentGeneration: sessionId, stillValid: defaultStillValid, projectPath, startedAtMs,
      onlyMutateOnMismatch: true, ...deps
    });
  } catch (err) {
    log.warn('Launch-time model reconciliation threw', { session: sessionId, engine: engineId, model, error: err.message });
    result = { ok: false, state: 'hold', reason: err.message };
  }
  // #3578: the launch's own transcript disambiguators ride on the durable row,
  // so a later recheck (`_recheckModelAdmission`) excludes exactly the
  // predecessor sessions this launch excluded. Optional keys; readers of
  // older rows see neither.
  const excludeSessionIds = deps.excludeSessionIds ? Array.from(deps.excludeSessionIds).filter((id) => typeof id === 'string') : [];
  store.activity.log({
    projectId, sessionId,
    eventType: 'session.model-launch-verified',
    detail: {
      model, effort, engine: engineId, ok: result.ok, state: result.state, observed: result.observed || null,
      ...(excludeSessionIds.length > 0 ? { excludeSessionIds } : {}),
      ...(typeof deps.engineSessionId === 'string' && deps.engineSessionId ? { engineSessionId: deps.engineSessionId } : {})
    }
  });
  if (!result.ok) {
    log.warn('Launch-time model reconciliation did not verify the requested model', {
      session: sessionId, engine: engineId, model, state: result.state, reason: result.reason || null
    });
  }
  return result;
}

/**
 * Schedule `_verifyModelAfterLaunch` once the engine has had time to boot and
 * print its status chrome, retrying a bounded number of times while the
 * result comes back `unobserved` — the engine's structured record simply
 * hadn't been written yet at that attempt, which is not a verdict, it's
 * "ask again shortly" (#2188/#1967, PRR-A round 6 on PR #2757). A bare
 * `setTimeout` per attempt, deliberately: the launch response must not wait
 * on any of this, and nothing here needs the finer boot-watch machinery
 * `_deferEngineInit` uses for startup dialogs. A retry only fires while the
 * session this attempt started for is still the project's active one —
 * a superseded session stops retrying rather than keep polling for a model
 * nobody is waiting on any more.
 * @param {string} tmuxSession
 * @param {number} sessionId
 * @param {number} projectId
 * @param {string} engineId
 * @param {string} model
 * @param {object} [deps] - `maxAttempts` (default `MODEL_RECONCILE_MAX_ATTEMPTS`), `delayMs` (default `MODEL_RECONCILE_DELAY_MS`) — seams for tests; forwarded to `_verifyModelAfterLaunch` as-is otherwise.
 * @param {string|null} [effort] - #2188 effort axis, appended AFTER `deps` so an existing direct caller passing `deps` 6th keeps working; forwarded to `_verifyModelAfterLaunch` on every attempt so none of them wipes it.
 * @returns {Promise<object>} The final attempt's reconciler result.
 */
function _scheduleModelReconciliation(tmuxSession, sessionId, projectId, engineId, model, deps = {}, effort = null) {
  const maxAttempts = deps.maxAttempts ?? MODEL_RECONCILE_MAX_ATTEMPTS;
  const delayMs = deps.delayMs ?? MODEL_RECONCILE_DELAY_MS;
  return new Promise((resolve) => {
    let attempt = 0;
    const attemptOnce = () => {
      attempt += 1;
      setTimeout(() => {
        _verifyModelAfterLaunch(tmuxSession, sessionId, projectId, engineId, model, deps, effort)
          .then((result) => {
            const active = store.sessions.getActive(projectId);
            const stillActive = Boolean(active && active.id === sessionId);
            if (result && result.unobserved === true && attempt < maxAttempts && stillActive) {
              attemptOnce();
            } else {
              resolve(result);
            }
          })
          .catch((err) => {
            log.warn('Scheduled model reconciliation threw', { session: sessionId, error: err.message });
            resolve({ ok: false, state: 'hold', reason: err.message });
          });
      }, delayMs);
    };
    attemptOnce();
  });
}

/**
 * Synchronous sleep using spawnSync to avoid busy-waiting.
 * @param {number} ms - Milliseconds
 */
function _sleep(ms) {
  const { spawnSync } = require('node:child_process');
  spawnSync('sleep', [String(ms / 1000)], { timeout: ms + 1000 });
}

/**
 * Resolve which preKeys and preKeyDelay to use for a launch. Mode-level
 * preKeys (defined inside a launchModes entry) take priority over engine-level
 * preKeys (defined on engineProfile.launch). This lets specific modes define
 * their own startup key sequence (e.g. dismissing a confirmation dialog)
 * without affecting other modes.
 *
 * @param {object} engineProfile - Resolved engine profile
 * @param {string|null} launchMode - Selected launch mode key
 * @returns {{ preKeys: string[]|null, preKeyDelay: number }}
 */
function _resolvePreKeys(engineProfile, launchMode) {
  // Same honored-mode predicate as every other launch decision — a bare index
  // would resolve prototype members and pick up their (absent) preKeys.
  const modeConfig = engines.honorsLaunchMode(engineProfile, launchMode)
    ? engineProfile.launchModes[launchMode]
    : null;

  // Mode-level preKeys win if present
  if (modeConfig && modeConfig.preKeys && modeConfig.preKeys.length > 0) {
    return {
      preKeys: modeConfig.preKeys,
      preKeyDelay: modeConfig.preKeyDelay || (engineProfile.launch && engineProfile.launch.preKeyDelay) || 2000
    };
  }

  // Fall back to engine-level preKeys
  if (engineProfile.launch && engineProfile.launch.preKeys && engineProfile.launch.preKeys.length > 0) {
    return {
      preKeys: engineProfile.launch.preKeys,
      preKeyDelay: engineProfile.launch.preKeyDelay || 2000
    };
  }

  return { preKeys: null, preKeyDelay: 0 };
}

/** Poll cadence while waiting for an engine pane to reach its at-rest state. */
const PANE_READY_POLL_MS = 750;
/**
 * How long the readiness gate waits before giving up. The 2026-08-18
 * antigravity regression showed boots north of 41 seconds ("Verifying your
 * account…"), so this horizon is minutes-shaped — a short cap would rebuild
 * the fixed-delay race this gate replaces.
 */
const PANE_READY_TIMEOUT_MS = 90_000;
/** Pane tail depth for readiness captures — input box + status rows. */
const PANE_READY_CAPTURE_LINES = 15;

/**
 * Sleep without making the timer a reason for this process to stay alive.
 *
 * Launch readiness and paste-observation work is advisory once its owning
 * session has ended. A referenced timer here used to keep short-lived callers
 * (notably test workers) alive for the full 90-second readiness horizon after
 * `killSession()` had already removed the pane. The promise may still settle
 * while the server is alive, but it never owns the server/test process.
 *
 * @param {number} ms - Delay in milliseconds.
 * @returns {Promise<void>}
 */
function _unrefSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * Wait until a launched engine pane is ready to receive the prime paste (#999).
 *
 * Readiness needs TWO independent signals (#1106): the engine's positive
 * at-rest marker rendered in the pane AND the transcript digest holding still
 * across two consecutive polls. The digest alone detects only MOTION — a boot
 * stalled on "Verifying your account…" is a static pane that reads exactly
 * like a ready prompt — and the marker alone can race a still-printing boot.
 * Engines without a positive marker cannot be gated (Claude's is null for a
 * measured reason — nothing renders at rest that is absent mid-turn); their
 * caller falls back to the declared fixed delay and must record the paste as
 * `unverified`, never `delivered`.
 *
 * @param {string} tmuxName - tmux session name
 * @param {string} engineId - Engine identifier (keys ENGINE_WAKE_PROFILES)
 * @param {object} [opts] - Test seams and overrides
 * @param {object} [opts.profiles] - Wake-profile table (default: medusa-wake's)
 * @param {Function} [opts.capture] - Pane capture fn `(name, {lines})`
 * @param {number} [opts.pollMs] - Poll cadence (default PANE_READY_POLL_MS)
 * @param {number} [opts.timeoutMs] - Give-up horizon (default PANE_READY_TIMEOUT_MS)
 * @param {Function} [opts.now] - Clock returning epoch ms
 * @param {Function} [opts.sleep] - Async sleep `(ms) => Promise`
 * @param {Function} [opts.onCapture] - Called with each capture's lines, so a
 *   caller can report what the pane shows while the wait is still running
 * @returns {Promise<{gated: boolean, ready?: boolean, waitedMs?: number, reason?: string}>}
 *   `gated:false` — no positive marker exists for this engine, nothing was
 *   observed; `ready:true` — marker present with a settled transcript, the
 *   paste may claim delivery; `ready:false` — timed out, `reason` names what
 *   never appeared (a persistent capture failure carries its error here — the
 *   wait stays falsifiable rather than spinning silently on a dead pane).
 */
async function _awaitPaneReady(tmuxName, engineId, opts = {}) {
  const profiles = opts.profiles || medusaWake.ENGINE_WAKE_PROFILES;
  const profile = profiles[engineId];
  if (!profile || !profile.idleMarker) {
    return {
      gated: false,
      reason: profile
        ? `engine ${engineId} declares no positive at-rest marker`
        : `engine ${engineId} has no wake profile`
    };
  }
  const capture = opts.capture || ((name, o) => tmux.capturePane(name, o));
  const pollMs = opts.pollMs ?? PANE_READY_POLL_MS;
  const timeoutMs = opts.timeoutMs ?? PANE_READY_TIMEOUT_MS;
  const now = opts.now || Date.now;
  const sleep = opts.sleep || _unrefSleep;

  const started = now();
  let prevDigest;
  let lastError = null;
  while ((now() - started) < timeoutMs) {
    let cap = null;
    try {
      cap = capture(tmuxName, { lines: PANE_READY_CAPTURE_LINES });
      lastError = null;
    } catch (err) {
      // A capture failure is "not ready yet", not "broken": the pane may not
      // exist for the first instants of a launch. A persistent failure still
      // terminates at the timeout with the error in the reason.
      lastError = err.message;
    }
    if (cap) {
      const lines = cap.lines || [];
      if (opts.onCapture) opts.onCapture(lines);
      const text = lines.map((l) => medusaWake._strip(l)).join('\n');
      const digest = medusaWake._paneDigest(lines, profile);
      const settled = prevDigest !== undefined && digest === prevDigest;
      prevDigest = digest;
      if (settled && text.includes(profile.idleMarker)) {
        return { gated: true, ready: true, waitedMs: now() - started };
      }
    }
    await sleep(pollMs);
  }
  return {
    gated: true,
    ready: false,
    waitedMs: now() - started,
    reason: lastError
      ? `pane capture kept failing while waiting for '${profile.idleMarker}': ${lastError}`
      : `at-rest marker '${profile.idleMarker}' never rendered with a settled transcript within ${timeoutMs}ms`
  };
}

/**
 * How long to watch for the engine to reject a pasted prime (#1134).
 *
 * Derived, not picked: the reported rejection renders within one render tick of
 * the submit — the #1134 capture had the banner already on screen when the
 * paste went out. This only has to outlast the TUI's own redraw, so it is one
 * order above `PASTE_REJECT_POLL_MS` rather than a guess at engine latency, and
 * a value too SHORT costs a missed downgrade (the pre-existing verdict stands),
 * never a false one.
 */
const PASTE_REJECT_WINDOW_MS = 6000;
/** Poll interval for that watch. */
const PASTE_REJECT_POLL_MS = 600;
/** Pane tail read while watching — the composer plus the lines just above it. */
const PASTE_REJECT_TAIL_LINES = 20;
/**
 * Extra paste attempts after the first, when the engine is SEEN rejecting one.
 *
 * Bounded and small. Only a positively observed rejection arms a retry, so this
 * can never fire on a healthy launch; re-pasting a prime is cheap (it is
 * context, not an action) while a session booted with no prime is the failure
 * this exists to catch.
 */
const PASTE_MAX_RETRIES = 1;
/** Backoff before a re-paste, multiplied by the attempt number. */
const PASTE_RETRY_BACKOFF_MS = 3000;

/**
 * Whether this engine declares a paste-rejection marker (#1134).
 *
 * One owner for the predicate, read by the watch and by the paste path that
 * decides whether to await it — two places asking the same question by hand is
 * how one of them ends up asking a different one.
 *
 * @param {string} engineId - Engine id.
 * @returns {string|null} The marker, or null when the engine declares none.
 */
function _pasteRejectedMarker(engineId) {
  const profile = medusaWake.ENGINE_WAKE_PROFILES[engineId];
  const marker = profile && profile.pasteRejectedMarker;
  return (typeof marker === 'string' && marker.trim()) ? marker : null;
}

/**
 * Send the prime, watch for the engine announcing it discarded it, and retry
 * once if it did (#1134).
 *
 * Extracted from `_deferEngineInit` so the retry loop is reachable by a test.
 * It was not, and that is the whole reason this exists as a function: the loop
 * is the only path here that writes to a live pane twice, which makes it the
 * one least safe to ship unexecuted.
 *
 * Engines declaring no rejection marker are sent the prime once by the caller
 * and never reach this.
 *
 * @param {object} ctx - `tmuxName`, `engineId`, `projectName`, `primeText`,
 *   `readiness`, `onRecord(fields)`, and optional `attemptKey` (the draft store's
 *   key for this session), `onRecordPointer(fields)` (#1597's pointer-paste
 *   outcome, mirroring `onRecord` for a pull-pointer launch), `check` (as
 *   `tmux.sendKeysAsync`'s) and `sleep` / `watch` seams.
 * @returns {Promise<void>}
 */
async function _pastePrime(ctx) {
  const { tmuxName, engineId, projectName, primeText, readiness, onRecord } = ctx;
  const onRecordPointer = ctx.onRecordPointer || (() => {});
  const attemptKey = ctx.attemptKey || null;
  const sleep = ctx.sleep || _unrefSleep;
  const watchOpts = ctx.watch || {};

  const send = () => tmux.sendKeysAsync(tmuxName, primeText, {
    enter: true, engineId, attemptKey, queue: true, check: ctx.check
  });
  await send();
  let watched = await _observePasteRejected(tmuxName, engineId, watchOpts);

  for (let attempt = 1; attempt <= PASTE_MAX_RETRIES && watched.observed === 'rejected'; attempt++) {
    if (!tmux.probeSession(tmuxName).live) break;
    // Do not paste over a turn in flight. The profile declares a busy marker
    // precisely so nothing injects mid-turn, and `_paneIsBusy` answers `null`
    // rather than `false` when it cannot tell — so an unknown holds the retry.
    const busy = _paneIsBusy(tmuxName, engineId);
    if (busy !== false) {
      watched = {
        observed: 'rejected',
        reason: `${watched.reason}; a retry was due but the pane was ${busy === true ? 'busy' : 'not readable as idle'}`
      };
      break;
    }
    log.info('Re-pasting the prime — the engine reported discarding the previous attempt', {
      project: projectName, engine: engineId, attempt: attempt + 1, reason: watched.reason
    });
    // Known and bounded: the first rejection's banner may still be in the tail
    // when the re-watch runs, which would record a successful retry as
    // `unverified`. That is the downgrade-only direction this whole design
    // biases toward, and PASTE_MAX_RETRIES caps it at one extra send, so it
    // cannot loop. Worth measuring against a live 1.1.22 verify window if one
    // can ever be reproduced.
    await sleep(PASTE_RETRY_BACKOFF_MS * attempt);
    await send();
    watched = await _observePasteRejected(tmuxName, engineId, watchOpts);
  }

  if (watched.observed !== 'rejected') {
    // A declared watch that could not answer must not vanish: the row still
    // takes the gate's verdict (unchanged behaviour), but the fact that nothing
    // observed the send is said out loud rather than left in a debug line.
    log.info('Prime paste was not observed being rejected', {
      project: projectName, engine: engineId, observed: watched.observed, reason: watched.reason
    });
  }
  log.debug('Prime prompt injected', { project: projectName, observed: watched.observed });
  onRecord(_primePasteOutcome(readiness, watched));
  onRecordPointer(_pointerPasteOutcome(readiness, watched));
}

/**
 * Whether a turn is in flight on this pane (#1134 re-paste guard).
 *
 * Three states, not two: an engine with no declared busy marker, or a pane that
 * could not be read, answers `null` — not `false`. The caller re-pastes only on
 * a definite `false`, so an unknown holds the retry rather than injecting over
 * a turn nobody could confirm was finished.
 *
 * @param {string} tmuxName - tmux session.
 * @param {string} engineId - Engine id.
 * @returns {boolean|null} true busy, false idle, null unknown.
 */
function _paneIsBusy(tmuxName, engineId) {
  const profile = medusaWake.ENGINE_WAKE_PROFILES[engineId];
  if (!profile || !profile.busyMarker) return null;
  try {
    const lines = (tmux.capturePane(tmuxName, { lines: PASTE_REJECT_TAIL_LINES }) || {}).lines;
    if (!lines) return null;
    return medusaWake._strip(lines.join('\n')).includes(profile.busyMarker);
  } catch {
    return null;
  }
}

/**
 * Watch a pane after a prime paste for the engine SAYING it discarded it
 * (#1134).
 *
 * **Why the readiness gate is not enough.** #1133's gate observes the pane
 * BEFORE the send: a positive at-rest marker over a settled transcript. On
 * antigravity 1.1.22 a freshly booted CLI renders that complete at-rest UI —
 * bare `>` and `? for shortcuts` — while still verifying the account, and
 * discards anything submitted. Both declared signals passed, the paste went
 * out, the ledger said `delivered`, and no agent brain was ever born from it.
 *
 * **Why this looks for the rejection and not the landing.** Watching the prime
 * arrive was tried first and is not implementable from a pane tail: a real
 * prime is 37–225 lines on this machine, so once it echoes and the engine
 * begins answering, no part of it is still in view, and the check would report
 * "not landed" on every healthy launch — then re-paste the whole prime into a
 * session that already had it. The engine's own rejection text is one line, is
 * on screen at the moment it matters, and is positive evidence rather than the
 * absence of evidence.
 *
 * **The bias this creates, stated.** A swallow the engine does not announce is
 * NOT caught: the outcome falls back to the gate's own verdict, exactly as
 * before this change. That is the honest half of the fix — it closes the
 * reported case without inventing a signal for the unreported one, and it can
 * never manufacture a retry on a healthy launch.
 *
 * @param {string} tmuxName - tmux session.
 * @param {string} engineId - Engine id, for its wake profile.
 * Matched through `medusaWake._strip`, which that module names a production
 * dependency of this path: a TUI writes SGR runs between words, so a raw match
 * stops matching for a reason nothing reports. `_assessPane` strips first for
 * the same reason.
 *
 * @param {object} [opts] - Test seams (`capture`, `now`, `sleep`, `windowMs`).
 * @returns {Promise<{observed: 'rejected'|'no-rejection'|'unmeasured', reason: string}>}
 */
async function _observePasteRejected(tmuxName, engineId, opts = {}) {
  const marker = _pasteRejectedMarker(engineId);
  if (!marker) {
    return {
      observed: 'unmeasured',
      reason: `engine ${engineId} declares no paste-rejection marker (its discarding behaviour has never been measured), so the send was not watched`
    };
  }
  const capture = opts.capture || ((name) => tmux.capturePane(name, { lines: PASTE_REJECT_TAIL_LINES }));
  const now = opts.now || (() => Date.now());
  const sleep = opts.sleep || _unrefSleep;
  const windowMs = opts.windowMs || PASTE_REJECT_WINDOW_MS;

  const started = now();
  let lastError = null;
  let sawPane = false;
  while (now() - started < windowMs) {
    try {
      const lines = (capture(tmuxName) || {}).lines || null;
      if (lines) {
        sawPane = true;
        if (medusaWake._strip(lines.join('\n')).includes(marker)) {
          return { observed: 'rejected', reason: `the engine answered the paste with "${marker}"` };
        }
      }
    } catch (err) {
      lastError = err.message;
    }
    await sleep(PASTE_REJECT_POLL_MS);
  }
  if (!sawPane) {
    // Never read the pane at all: that is an unknown, not an absence. Typing it
    // as "no rejection" would let an unreadable pane vouch for a send.
    return {
      observed: 'unmeasured',
      reason: `the pane could not be read while watching for a rejection${lastError ? ` (${lastError})` : ''}, so the send was not observed`
    };
  }
  return { observed: 'no-rejection', reason: `the engine did not report discarding the paste within ${windowMs}ms` };
}

/**
 * Why the launch must not type into this pane right now, or null when it may.
 *
 * Asked immediately before a launch-time send (the prime paste, a preKey), for
 * an engine whose profile declares guarded dialogs (#2177). Both sends end in
 * an Enter, and on a guarded dialog an Enter takes the highlighted default:
 * Codex's update prompt would upgrade the global install, and its folder-trust
 * prompt would grant trust nobody gave. So a declared prompt on screen refuses
 * the send. A pane that cannot be read refuses it too: `tmux.capturePane`
 * answers a failed read with no lines rather than throwing, so an empty
 * capture is treated as unread, never as a screen with nothing on it. A screen
 * that is neither a declared prompt nor a bare composer refuses the send when
 * the caller asks for that, which the prime paste does for a pane never
 * observed ready. A profile with a guarded dialog that could not be read
 * refuses every launch-time send: the entry that was lost names a prompt this
 * check can no longer see. An engine that declares no guarded dialogs is not
 * asked and keeps its sends as they were.
 *
 * @param {string} tmuxName - tmux session name
 * @param {object} engineProfile - Resolved engine profile
 * @param {object|null} wakeProfile - The engine's wake profile (its `promptRe` names a bare composer row)
 * @param {boolean} refuseUnrecognised - Whether a screen that is neither a declared prompt nor a bare composer refuses the send
 * @param {Function} [capture] - Pane capture fn `(name, {lines})` (a test seam)
 * @returns {{promptId: (string|null), reason: string}|null}
 */
function _startupTypingRefusal(tmuxName, engineProfile, wakeProfile, refuseUnrecognised, capture = (name, o) => tmux.capturePane(name, o)) {
  const { prompts, unreadable } = launchDialogGuard.read(engineProfile);
  if (prompts.length === 0 && unreadable === 0) return null;
  const engineName = engineProfile.name || engineProfile.id || 'the engine';
  if (unreadable > 0) {
    return { promptId: null, reason: `${engineName}'s profile declares a guarded dialog TangleClaw could not read (${unreadable} of its entries), so it cannot tell that prompt from a composer and nothing was typed. Fix the entry's id and match in the engine profile.` };
  }
  let lines;
  try {
    lines = (capture(tmuxName, { lines: PANE_READY_CAPTURE_LINES }) || {}).lines || [];
  } catch (err) {
    return { promptId: null, reason: `the pane could not be read, so nothing was typed into it: ${err.message}` };
  }
  if (lines.length === 0) {
    return { promptId: null, reason: 'the pane could not be read, so nothing was typed into it: the capture came back empty' };
  }
  const seen = launchDialogGuard.assess(lines, prompts, (wakeProfile && wakeProfile.promptRe) || null);
  if (seen.state === 'prompt') {
    return {
      promptId: seen.prompt.id,
      reason: `${engineName} is showing its ${seen.prompt.id} prompt, which TangleClaw does not answer, so nothing was typed into it. ${seen.prompt.humanAction}`.trim()
    };
  }
  if (seen.state === 'unrecognised' && refuseUnrecognised) {
    return { promptId: null, reason: `${engineName}'s pane was never observed ready and shows neither its composer nor a guarded dialog TangleClaw recognises, so nothing was typed into it` };
  }
  return null;
}

/**
 * Map a readiness-gate result to the ledger row the prime paste writes (#1063).
 *
 * `delivered` is reserved for a paste whose pane was OBSERVED at rest first —
 * `tmux send-keys` not throwing is a fact about the local tmux server, not
 * about what any engine received, and recording it as delivery is how a 100%
 * broken channel produced a clean ledger for 12 days. Anything short of an
 * observed-ready pane records `unverified` with the reason carried through.
 *
 * **An announced rejection outranks the gate (#1134).** A pane observed at rest
 * before the send is not evidence the send was taken: antigravity 1.1.22
 * renders the full at-rest UI while still verifying an account and discards
 * whatever is submitted. So when the engine SAYS it discarded the paste the row
 * is `unverified` even though the gate was satisfied — the reported case, and
 * the one this ordering exists for.
 *
 * It only ever downgrades. A watch that saw no rejection, or could not look,
 * leaves the gate's verdict exactly as it was before this change — so a swallow
 * the engine does not announce is still missed, and nothing here can invent a
 * delivery or a retry the evidence does not support.
 *
 * @param {{gated: boolean, ready?: boolean, reason?: string}} readiness -
 *   Result of `_awaitPaneReady` (or the blind-path literal for markerless engines)
 * @param {{observed: string, reason: string}} [watched] - Result of
 *   `_observePasteRejected`; absent on paths that do not watch.
 * @returns {{outcome: string, skipReason?: string}} Ledger fields for the row
 */
function _primePasteOutcome(readiness, watched) {
  // A rejection the engine ANNOUNCED outranks any pre-send verdict, including a
  // satisfied gate — that combination is #1134 exactly.
  if (watched && watched.observed === 'rejected') {
    return { outcome: 'unverified', skipReason: watched.reason };
  }
  if (readiness && readiness.ready === true) {
    return { outcome: 'delivered' };
  }
  // The gate's own reason is what goes on the durable row; the watch's reason
  // rides along when there is one, so a row for an unobserved send says both
  // why the gate was unsatisfied and why nothing watched the far side.
  const gateReason = (readiness && readiness.reason) || 'paste was not readiness-gated and nothing observed the pane';
  return {
    outcome: 'unverified',
    skipReason: watched && watched.reason ? `${gateReason}; ${watched.reason}` : gateReason
  };
}

/**
 * Whether this engine's prime paste is readiness-gated at all — the same
 * question `_runEngineInit` asks of `wakeProfile.idleMarker` before it ever
 * computes a `readiness` object, needed here too because several pointer-paste
 * withhold sites (#1597) run before a gate attempt exists to read `.gated` off
 * of.
 * @param {string} engineId - Engine id
 * @returns {boolean}
 */
function _pointerPasteIsGated(engineId) {
  const wakeProfile = medusaWake.ENGINE_WAKE_PROFILES[engineId];
  return !!(wakeProfile && wakeProfile.idleMarker);
}

/**
 * Map a readiness-gate result to #1597's own six-word vocabulary, for a send
 * that was actually attempted. Mirrors `_primePasteOutcome`'s precedence
 * exactly (a rejection outranks the gate; the gate's own ready/not-ready is
 * next), just naming the gated failure and the markerless send as the two
 * distinct words `POINTER_PASTE_OUTCOMES` keeps that the rule-delivery ledger's
 * `unverified` folds into one.
 * @param {{gated: boolean, ready?: boolean, reason?: string}} readiness -
 *   Result of `_awaitPaneReady` (or the blind-path literal for markerless engines)
 * @param {{observed: string, reason: string}} [watched] - Result of
 *   `_observePasteRejected`; absent on paths that do not watch.
 * @returns {{outcome: string, detail: (string|null)}}
 */
function _pointerPasteOutcome(readiness, watched) {
  if (watched && watched.observed === 'rejected') {
    return { outcome: 'rejected', detail: watched.reason || null };
  }
  if (readiness && readiness.ready === true) {
    return { outcome: 'delivered', detail: null };
  }
  const reason = (readiness && readiness.reason) || null;
  if (readiness && readiness.gated === true) {
    return { outcome: 'timed_out', detail: watched && watched.reason ? `${reason}; ${watched.reason}` : reason };
  }
  return { outcome: 'blind', detail: watched && watched.reason ? `${reason}; ${watched.reason}` : reason };
}

/**
 * #1597's word for a pointer paste withheld before any readiness gate ran —
 * a startup dialog, a typing refusal, a dead pane, or the boot watch itself
 * faulting. `pane_gone` when the pane is known to have ended; otherwise the
 * engine's own gated-ness is the only distinction this vocabulary draws
 * (`readiness-gated` / `blind`), because nothing ran the gate to say more.
 * @param {object} ctx
 * @param {boolean} [ctx.paneGone] - The pane/session is known to have ended
 * @param {string} [ctx.engineId] - Used to look up gated-ness when `ctx.gated` is not given
 * @param {boolean} [ctx.gated] - The engine's gated-ness, when already known (skips the lookup)
 * @param {string} [ctx.reason] - The withhold reason, carried onto the row
 * @returns {{outcome: string, detail: (string|null)}}
 */
function _pointerPasteWithheldOutcome(ctx) {
  if (ctx.paneGone) return { outcome: 'pane_gone', detail: ctx.reason || null };
  const gated = typeof ctx.gated === 'boolean' ? ctx.gated : _pointerPasteIsGated(ctx.engineId);
  return { outcome: gated ? 'readiness-gated' : 'blind', detail: ctx.reason || null };
}

/**
 * Deferred engine initialization — sends preKeys and prime prompt on a timer
 * so the API can return immediately. Runs in the background via setTimeout
 * chain (each step fires after the previous delay completes).
 * @param {string} tmuxName - tmux session name
 * @param {string} projectName - Project display name (for logging)
 * @param {string} engineId - Engine identifier
 * @param {object} engineProfile - Resolved engine profile
 * @param {string|null} primeText - Prime prompt text (null to skip)
 * @param {string|null} launchMode - Selected launch mode key (null for default)
 * @param {boolean} [silentPrime=false] - When true, the prime is delivered via
 *   the SessionStart hook (#103); tmux send-keys for the prime is skipped.
 * @param {object|null} [deliveryBase=null] - Identifying fields for the
 *   startup-rule delivery ledger (#595). Supplied by the launch path; when
 *   present, the paste branch records whether the prime actually reached the
 *   TUI. Null from callers that aren't launching a real session.
 * @param {object|null} [pasteOutcomeBase=null] - Identifying fields for
 *   #1597's pointer-paste outcome record, supplied exactly when `deliveryBase`
 *   is null BECAUSE the prime carried a pointer (never both — the launch path's
 *   one call site builds at most one of the two).
 * @param {object|null} [kickoffCtx=null] - What the silent-prime kickoff needs
 *   to ask the session to read its context (#1635), and what the automatic
 *   bootstrap needs (#1825 B3):
 *   `{sessionId, projectId, hasSequence, startupDelivery}`. `startupDelivery`
 *   is the launch's frozen selection (`'native'` | `'legacy'`); `'native'`
 *   withholds the paste and the kickoff and hands the first turn to the
 *   bootstrap. Null from callers that aren't launching a real session, which
 *   is why the branches test it rather than testing `silentPrime` alone.
 */

/**
 * Was a prime paste owed, and was a kickoff owed, for this launch (#2193,
 * Addendum A483-R5)? The same two questions Phase 3's own comment of
 * `_runEngineInit` draws apart — "the paste is skipped when the prime rode
 * the hook; the kickoff is owed when there is a sequence to read... a launch
 * can legitimately be neither" — pulled out here as their own pure function
 * so `_deferEngineInit`'s `onDialog` can ask them directly, and so a test can
 * ask them directly too, rather than only ever seeing a value fed into a
 * marker by hand.
 *
 * `kickoffOwed` requires `kickoffCtx.hasSequence`, not only `!nativeStartup`:
 * `nativeStartup` requires `hasSequence` but not the reverse (a legacy,
 * no-sequence launch is `nativeStartup: false` too), so testing only
 * `!nativeStartup` reads a no-sequence legacy launch as owing a kickoff it
 * was never going to get — `launchKickoff.kickoff()` itself returns
 * `'no-sequence'` for exactly this shape without doing anything. It also
 * requires `silentPrime`: `launchKickoff.kickoff()` itself returns
 * `'not-silent'` immediately otherwise — "the prime was pasted into the
 * pane, which is itself the first turn" — so an interactive-paste launch
 * never owes a separate kickoff at all (PRR-B, verified against
 * `lib/launch-kickoff.js`'s own `if (!silentPrime) return 'not-silent';`).
 * @param {{primeText: (string|null), silentPrime: boolean, engineProfile: object,
 *   kickoffCtx: (object|null), nativeStartup: boolean}} args
 * @returns {{pasteOwed: boolean, kickoffOwed: boolean}}
 */
function _deferredFirstTurnOwed({ primeText, silentPrime, engineProfile, kickoffCtx, nativeStartup }) {
  return {
    pasteOwed: !!(primeText && !silentPrime && engineProfile.capabilities && engineProfile.capabilities.supportsPrimePrompt),
    kickoffOwed: !!(kickoffCtx && !nativeStartup && kickoffCtx.hasSequence && silentPrime)
  };
}
function _deferEngineInit(tmuxName, projectName, engineId, engineProfile, primeText, launchMode, silentPrime, deliveryBase = null, pasteOutcomeBase = null, kickoffCtx = null) {
  const run = (bootGate) => _runEngineInit(tmuxName, projectName, engineId, engineProfile, primeText, launchMode, silentPrime, deliveryBase, pasteOutcomeBase, kickoffCtx, bootGate);

  // An engine that declares startup dialogs is watched through its boot before
  // anything is typed (#2128). Everything else keeps the path it had: a native
  // launch types nothing at all, and an engine with no declaration is not
  // watched, so neither pays for this.
  const nativeStartup = !!(kickoffCtx && kickoffCtx.startupDelivery === 'native');
  // A declaration that could not be read still goes to the watch, which
  // answers at once that nothing may be typed: it is not "no declaration".
  // Asked ONCE, and the same answer is handed to the watch: "nothing declared"
  // and "nothing unreadable" taken from two lookups can both be true across a
  // store fault that came and went, and a launch would then run unwatched.
  const resolved = startupDialog.resolve(engineProfile);
  const nothingDeclared = resolved.dialogs.length === 0 && resolved.problems.length === 0;
  if (nativeStartup || nothingDeclared) {
    run(null);
    return;
  }

  const sessionId = kickoffCtx && kickoffCtx.sessionId != null ? kickoffCtx.sessionId : null;
  startupDialog.watch({
    tmuxName,
    engineProfile,
    resolved,
    onDialog: (dialog) => {
      // #2168, A85: read fresh rather than threaded through from the launch's
      // start, so a toggle flipped after the launch began is still honoured
      // at the one moment it matters — when the dialog the toggle exists for
      // actually appears. A config this project cannot read accepts nothing;
      // `_acceptsFolderTrust` already treats `null` the same as opted-out.
      let projConfig = null;
      let workDir = null;
      try {
        const project = store.projects.getByName(projectName);
        if (project) {
          workDir = project.path;
          projConfig = store.projectConfig.load(project.path);
        }
      } catch (err) {
        // prawduct:allow prawduct/broad-except -- an unreadable config means no acceptance, never a launch failure
        log.warn('Could not read project config while checking folder-trust opt-in; nothing will be typed', {
          project: projectName, error: err.message
        });
      }
      // `dialog` (what `watch()` hands `onDialog`) carries only
      // `{code, label, meaning}` — `lib/startup-dialog.js#_read` builds that
      // object fresh and does not copy `acceptKeys` onto it (Critic review,
      // PR #2712). `resolved.dialogs` is this SAME launch's own declared-dialog
      // list (computed once, above, from this engine profile) and DOES carry
      // it (`_sound`/`resolve`), so the match is looked up here instead of
      // trusting the watch's own object to carry a field it never promised.
      const declared = resolved.dialogs.find((d) => d.code === dialog.code) || null;
      const acceptKeys = declared && Array.isArray(declared.acceptKeys) ? declared.acceptKeys : undefined;
      const accepting = _acceptsFolderTrust({ ...dialog, acceptKeys }, projConfig) && !folderTrust.isProtectedFolder(workDir);
      log.warn(accepting
        ? 'A launched session is showing an engine startup dialog; accepting it once, per this project\'s folder-trust opt-in'
        : 'A launched session is showing an engine startup dialog; nothing will be typed into it', {
        project: projectName, session: sessionId, engine: engineId, code: dialog.code, label: dialog.label
      });
      if (accepting) {
        // At most once per launch (#2168): `onDialog` itself is called once
        // per watch, per `lib/startup-dialog.js#watch`'s own contract, so
        // there is no separate de-dup needed here. Staggered the same way
        // `preKeys` already are (#2177) — not blind here (the dialog is
        // already confirmed on screen), just paced for a TUI that redraws
        // between keys.
        //
        // Each send re-checks the ORIGINAL session's own row, not only the
        // tmux pane name (PRR-B, PR #2712): a session killed and relaunched
        // reuses the same tmux name for a DIFFERENT session, and `hasSession`
        // alone cannot tell the two apart — a delayed key would otherwise
        // land in a pane this launch no longer owns. `sessionId` is this
        // launch's own row id, checked fresh at send time, not cached from
        // when the dialog was first seen.
        // A read error (store not initialized, a DB fault) is treated as
        // "not ours", the same as a row that is simply gone (PRR-B,
        // exact-head HOLD on PR #2712): `store.sessions.get` can throw, and
        // an uncaught throw here would otherwise escape the setTimeout
        // callback below before `allSent` is ever set false, so a later
        // key's own precheck could still pass (DB access recovers) and log a
        // false acceptance despite this key having never actually been
        // checked, let alone sent.
        const stillOurs = () => {
          try {
            return sessionId == null
              ? tmux.hasSession(tmuxName)
              : (() => { const row = store.sessions.get(sessionId); return !!row && row.status === store.SESSION_STATUS.ACTIVE && tmux.hasSession(tmuxName); })();
          } catch (err) {
            // prawduct:allow prawduct/broad-except -- an unreadable session row is never sent blind; treated the same as "not ours"
            return false;
          }
        };
        // Before EACH key, not only once at the start (PRR-B/Arc A-Gate HOLD,
        // PR #2712 round 3): `stillOurs()` alone proves the session row and
        // tmux pane are still this launch's, but says nothing about what is
        // ON SCREEN right now. If the operator answers the dialog by hand
        // between two staggered keys, the pane and session both still read
        // "ours" while the composer is already clear — the next key (often
        // the confirming `Enter`) would then land wherever the operator's
        // own next action put the cursor, not on the dialog that is gone.
        // `startupDialog.check` re-captures the live pane fresh each call
        // (`settle: false`: this is a positive re-read immediately before a
        // send, not the boot-time settle-and-retry path) and is compared
        // against the SAME dialog code first seen, never a different one.
        const stillShowingDialog = () => {
          if (!stillOurs()) return false;
          let seen;
          try {
            seen = startupDialog.check(tmuxName, engineProfile, { settle: false });
          } catch (err) {
            // prawduct:allow prawduct/broad-except -- an unreadable pane is treated the same as the dialog having changed: never sent blind
            return false;
          }
          return !!(seen && seen.declared && !seen.clear && seen.dialog && seen.dialog.code === dialog.code);
        };
        let completed = 0;
        // Whether EVERY key both passed `stillShowingDialog()` and sent
        // without throwing — not merely whether every key was attempted
        // (Critic, verify-resolutions round 2): the last declared key is the
        // one that actually confirms the dialog (`Enter` on "Yes, I trust
        // this folder"), so a withheld or failed send means the dialog was
        // never really accepted, whatever earlier keys managed to land. The
        // audit entry's own promise ("every acceptance is recorded") would
        // be false the moment it logged a sequence that did not fully land.
        let allSent = true;
        acceptKeys.forEach((key, i) => {
          setTimeout(() => {
            completed += 1;
            // Once a prior key was withheld or failed, every later key is
            // cancelled outright (Arc A-Gate: "cancel ... or a previous send
            // failed") rather than independently re-checked — the sequence
            // is already broken and sending a later key alone (e.g. a bare
            // `Enter` without the `Down` that was supposed to precede it)
            // risks confirming the WRONG option instead of doing nothing.
            if (allSent && stillShowingDialog()) {
              try {
                tmux.sendRawKey(tmuxName, key);
              } catch (err) {
                allSent = false;
                log.warn('Failed to send a folder-trust acceptance key', { project: projectName, key, error: err.message });
              }
            } else {
              allSent = false;
              log.warn('Folder-trust acceptance key withheld: this launch no longer owns its pane, or the trust dialog is no longer positively showing', { project: projectName, key });
            }
            // Logged once, after the LAST key is attempted — never before
            // any key has actually gone out (PRR-B round 1), and never at
            // all unless every one of them genuinely sent (round 2): a
            // partial sequence is not an acceptance, and the audit trail
            // must not say otherwise.
            if (completed === acceptKeys.length && allSent) {
              store.activity.log({
                projectId: kickoffCtx && kickoffCtx.projectId != null ? kickoffCtx.projectId : null,
                sessionId,
                eventType: FOLDER_TRUST_ACCEPTED_EVENT,
                detail: { projectName, workDir, dialogCode: dialog.code, acceptFolderTrust: true }
              });
            }
          }, i * 500);
        });
      }
      if (sessionId != null) {
        const updated = store.sessions.setLaunchBlocker(sessionId, { ...dialog, engineId });
        // Logged against the stored row's own observedAt (not a fresh
        // timestamp here), so a restart can later match this marker against
        // the session's CURRENT blocker by exact (code, observedAt) identity
        // (#2193) — a later blocker a mid-session reconcile sets carries its
        // own, different observedAt and matches no marker here. Also carries
        // whichever of deliveryBase/pasteOutcomeBase this launch actually
        // used (exactly one is ever non-null, per their own construction at
        // the call site above) — a restart that drops this watch needs it to
        // record the SAME ledger `_recordPasteOutcome` would have on any
        // other failure to paste (PM ruling: no narrower record than that).
        //
        if (updated && updated.launchBlocker) {
          const { pasteOwed, kickoffOwed } = _deferredFirstTurnOwed({ primeText, silentPrime, engineProfile, kickoffCtx, nativeStartup });
          store.activity.log({
            projectId: kickoffCtx && kickoffCtx.projectId != null ? kickoffCtx.projectId : null,
            sessionId,
            eventType: FIRST_TURN_DEFERRED_EVENT,
            detail: {
              code: updated.launchBlocker.code, observedAt: updated.launchBlocker.observedAt,
              pasteOwed, kickoffOwed,
              deliveryBase: deliveryBase ? { ...deliveryBase } : null,
              pasteOutcomeBase: pasteOutcomeBase ? { ...pasteOutcomeBase } : null
            }
          });
        }
      }
    }
  }).then((watched) => {
    log.info('Launch boot watch outcome', {
      project: projectName, session: sessionId, engine: engineId,
      outcome: watched.outcome, meaning: watched.meaning, waitedMs: watched.waitedMs,
      dialog: watched.dialog ? watched.dialog.code : null
    });
    // The watch reads a tmux NAME, and a relaunch reuses the name. A session
    // that was killed and relaunched while its watch was still waiting would
    // otherwise have this launch's sends typed into the next session's pane.
    if (sessionId != null) {
      const row = store.sessions.get(sessionId);
      if (!row || row.status !== store.SESSION_STATUS.ACTIVE) {
        log.info('Launch sends dropped: the session ended while its boot was being watched', {
          project: projectName, session: sessionId, status: row ? row.status : null
        });
        // The ledger says so too, where a prime was owed: a launch with no
        // paste row reads as one that had nothing to deliver.
        if ((deliveryBase || pasteOutcomeBase) && primeText && !silentPrime && engineProfile.capabilities && engineProfile.capabilities.supportsPrimePrompt) {
          _recordPasteOutcome(deliveryBase, pasteOutcomeBase, {
            outcome: deliveryBase ? 'skipped' : 'pane_gone',
            skipReason: 'the session ended while its boot was being watched, before the prime was pasted',
            detail: 'the session ended while its boot was being watched, before the prime was pasted'
          });
        }
        return;
      }
    }
    if (watched.outcome === 'answered' && sessionId != null) {
      // A record that could not be cleared must not cost the launch its
      // sends: each one looks at the pane before it types, and that look
      // clears the blocker itself or withholds the send while a dialog is up.
      try {
        store.sessions.clearLaunchBlocker(sessionId);
      } catch (err) {
        // prawduct:allow prawduct/broad-except -- a record that could not be cleared must not stop the launch; the send-time look still decides what is typed
        log.warn('Could not clear a session\'s launch blocker; the send-time look still decides', { session: sessionId, write: 'clear', error: err.message });
      }
    }
    run(_bootGateFor(watched));
  // prawduct:allow prawduct/broad-except -- a launch must never fail on its boot watch
  }).catch((err) => {
    // The watch resolves rather than rejects, so this is a defect in what
    // followed it. Typing blind after an unknown failure is the hazard the
    // watch exists to remove, so nothing more is typed and the log says why.
    log.warn('Launch boot watch failed; no further launch sends will be made', { project: projectName, session: sessionId, error: err.message });
    const pasteOwed = !!(primeText && !silentPrime && engineProfile.capabilities && engineProfile.capabilities.supportsPrimePrompt);
    if (pasteOwed && (deliveryBase || pasteOutcomeBase)) {
      // Best-effort: if the failure was the ledger itself, there is nothing
      // more to do than the log line above.
      try {
        if (deliveryBase) {
          _recordRuleDelivery({ ...deliveryBase, channel: 'prime-paste', outcome: 'skipped', skipReason: `the launch's boot watch failed before the prime was pasted: ${err.message}` });
        } else {
          _recordPointerPasteOutcome(pasteOutcomeBase, _pointerPasteWithheldOutcome({
            engineId, reason: `the launch's boot watch failed before the prime was pasted: ${err.message}`
          }));
        }
      } catch (ledgerErr) {
        // prawduct:allow prawduct/broad-except -- a launch must never fail on its boot watch
        log.warn('Could not record the withheld prime paste', { project: projectName, error: ledgerErr.message });
      }
    }
  });
}

/**
 * Must a launch send be withheld? Asked at the moment the launch is about to
 * type a pre-key or paste its prime.
 *
 * - **The launch's session has ended:** withheld. The pane is addressed by a
 *   tmux name a relaunch reuses, so the send would land in another session's
 *   pane, and an ended session's stored blocker is no longer reconciled.
 * - **Otherwise the withhold decision** (`startupDialog.withholdFor`), through
 *   the session's reconcile: a dialog on the pane (recorded as the blocker), a
 *   stored blocker the read did not positively clear, or a frame still
 *   half-drawn.
 * - **With no session row to ask** (a caller launching no session, or an id
 *   the store does not hold), the blocker stored for whichever active session
 *   holds that pane name is consulted instead. A look that could not be
 *   completed for the launch's engine withholds the send in its own right
 *   (`startupDialog.look`), whether or not one stands.
 *
 * With no blocker stored, a pane that could not be read withholds nothing. One
 * whose last glyph-led row is not the engine's empty input line (a menu's
 * selected option, or typed text) does withhold these sends: they are a
 * launch's own, and `withholdFor` is told so. Text nobody typed withholds only a
 * pre-key, whose Enter would submit it; the prime's paste clears it first.
 * @param {string} tmuxName - tmux session name
 * @param {object} engineProfile - The launch's engine profile
 * @param {string} engineId - Engine identifier
 * @param {string} projectName - Project display name (for logging)
 * @param {object|null} kickoffCtx - The launch context, for its session id
 * @param {{clearsLine?: boolean}} [send] - Whether the send clears the input line before it types
 * @returns {{code: string, label: (string|null), meaning: string, why: string}|null}
 *   `code` is the dialog's, `session_ended`, or one that names no dialog
 *   (`launch_blocker_unreadable`, `pane_not_at_prompt`).
 */
function _startupDialogAtSend(tmuxName, engineProfile, engineId, projectName, kickoffCtx, send = {}) {
  const sessionId = kickoffCtx && kickoffCtx.sessionId != null ? kickoffCtx.sessionId : null;
  let row = null;
  if (sessionId != null) {
    try {
      row = store.sessions.get(sessionId);
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- a store that cannot be read cannot say the session ended or that a blocker stands; the pane read below still decides
      log.warn('Could not read a launch\'s session before a send', { project: projectName, session: sessionId, error: err.message });
    }
  }
  if (row && row.status !== store.SESSION_STATUS.ACTIVE) {
    log.info('A launch send was withheld: its session is no longer active', {
      project: projectName, session: sessionId, status: row.status
    });
    return { code: 'session_ended', label: null, meaning: '', why: `the launch's session had ended (${row.status})` };
  }
  const marks = { launchSend: true, clearsLine: send.clearsLine === true };
  let withhold;
  if (row) {
    withhold = _reconcileLaunchBlocker(row, engineId, engineProfile, marks).withhold;
  } else {
    // No row to reconcile: a caller launching no session, or an id the store
    // does not hold. Whichever active session holds this pane name is asked
    // for its stored blocker instead.
    // A lookup that throws, a closed store's included, comes back unknown,
    // never "none"; a locked store is retried once first.
    const { stored, storedUnknown } = tmux.readStoredLaunchBlocker(tmuxName);
    let seen = null;
    try {
      seen = startupDialog.look(tmuxName, { engineId, engineProfile });
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- reached only when `look` passes a throw on (no engine named, or no store open); for a named engine with the store open a failed look is carried in its answer and refused. `withholdFor` keeps a standing blocker's refusal
      log.warn('Could not check for an engine startup dialog before a launch send', { project: projectName, error: err.message });
    }
    withhold = startupDialog.withholdFor(seen, stored, { storedUnknown, ...marks });
  }
  if (!withhold) return null;
  log.warn('A launch send was withheld for an engine startup dialog', {
    project: projectName, session: sessionId, engine: engineId, code: withhold.code, why: withhold.why
  });
  return withhold;
}

/**
 * What a boot watch's answer means for a launch's typed sends.
 *
 * - The prompt was seen (`clear`, or `answered` after a dialog): type, and skip
 *   the fixed startup delay, because the wait it stood in for has happened.
 * - A dialog was seen and is not known to be gone (`unanswered`, or the pane
 *   ended behind it): type nothing, and say which dialog.
 * - Dialogs are declared but no prompt signature is known (`unprofiled`): type
 *   nothing, and say what to add.
 * - The declaration itself could not be read (`unreadable`): type nothing, and
 *   name the profile and the entry to fix.
 * - Nothing was recognised (`timeout`), or the pane ended with no dialog seen:
 *   `null`, the path a launch took before boot was watched. An unrecognised screen must not cost a healthy launch its
 *   prime, and the paste already records a pane that ended.
 * @param {{outcome: string, dialog: (object|null), waitedMs: number}} watched - `startupDialog.watch` result
 * @returns {{typed: boolean, waitedMs?: number, dialog?: object, reason?: string}|null}
 */
function _bootGateFor(watched) {
  if (watched.outcome === 'clear' || watched.outcome === 'answered') {
    return { typed: true, waitedMs: watched.waitedMs };
  }
  if (watched.dialog) {
    return {
      typed: false,
      dialog: watched.dialog,
      reason: `${watched.dialog.code}: the engine's ${watched.dialog.label} was on screen and nothing was typed into it`
        + (watched.outcome === 'pane-gone' ? '; the pane then ended' : '; it was not answered while the launch waited')
    };
  }
  if (watched.outcome === 'unreadable') {
    // The entry that could not be read was written for a dialog nothing can
    // recognise now, so this launch cannot be told safe from it. Same policy
    // as an unreadable guarded dialog (#2177): type nothing, and say what to fix.
    if (watched.lookupFault) {
      // Not a bad entry: what the profile inherits could not be found out at
      // all. The wording must not send anyone to edit a profile.
      return {
        typed: false,
        reason: `${startupDialog.DECLARATION_UNREADABLE}: ${watched.unreadable}. `
          + 'So TangleClaw cannot tell whether this engine opens on a dialog, and typed nothing. Start the session by typing in its pane'
      };
    }
    return {
      typed: false,
      reason: `${startupDialog.DECLARATION_UNREADABLE}: ${watched.unreadable || 'the engine profile declares startup dialogs TangleClaw could not read'}, `
        + 'so TangleClaw cannot recognise the dialog it was written for and typed nothing. Start the session by typing in its pane'
    };
  }
  if (watched.outcome === 'unprofiled') {
    // Dialogs are declared for this engine and nothing can tell its finished
    // boot from one. Typing blind is the fault this exists to remove, so the
    // launch's own sends are withheld and the reason names the remedy.
    return {
      typed: false,
      reason: 'prompt_unverified: startup dialogs are declared for this engine, but no measured prompt signature exists for '
        + 'its profile or its command, so TangleClaw cannot tell a finished boot from a dialog and typed nothing. '
        + 'Add a measured wake declaration to the profile, or start the session by typing in its pane'
    };
  }
  return null;
}

/**
 * The typed half of a launch's deferred init: pre-keys, the prime paste and the
 * kickoff, then the bootstrap's own record. Parameters are `_deferEngineInit`'s,
 * plus the boot gate.
 * @param {string} tmuxName - tmux session name
 * @param {string} projectName - Project display name (for logging)
 * @param {string} engineId - Engine identifier
 * @param {object} engineProfile - Resolved engine profile
 * @param {string|null} primeText - Prime prompt text (null to skip)
 * @param {string|null} launchMode - Selected launch mode key (null for default)
 * @param {boolean} silentPrime - Whether the prime rides the SessionStart hook
 * @param {object|null} deliveryBase - Identifying fields for the rule-delivery ledger
 * @param {object|null} pasteOutcomeBase - Identifying fields for #1597's
 *   pointer-paste outcome record; supplied exactly when `deliveryBase` is null
 *   because the prime carried a pointer (never both)
 * @param {object|null} kickoffCtx - `{sessionId, projectId, hasSequence, startupDelivery}`
 * @param {{typed: boolean, waitedMs?: number, reason?: string}|null} bootGate - From
 *   `_bootGateFor`; null when boot was not watched or the watch recognised nothing.
 * @returns {void}
 */
function _runEngineInit(tmuxName, projectName, engineId, engineProfile, primeText, launchMode, silentPrime, deliveryBase, pasteOutcomeBase, kickoffCtx, bootGate) {
  let delay = 0;
  // Freeze the recovery identity while this launch's store binding is still
  // live. The paste may run seconds later, after a caller (or a test) has
  // closed its store; more importantly, a delayed callback must stay bound to
  // the launch that scheduled it rather than adopting whatever row is current
  // by then.
  let initRecoveryIdentity = null;
  try {
    const initProject = store.projects.getByName(projectName);
    const initSession = kickoffCtx && kickoffCtx.sessionId != null
      ? store.sessions.get(kickoffCtx.sessionId)
      : null;
    initRecoveryIdentity = _expectedTccRecoveryIdentity(initProject, initSession);
  } catch { /* no stored launch identity means TCC recovery remains fail-closed */ }
  // Set when the boot gate says not to type: the watch saw a startup dialog
  // that is not known to be gone, or dialogs are declared for this engine and
  // nothing can tell its finished boot from one. Every keystroke below is
  // withheld, because one Enter can confirm a dialog's default.
  const withheld = !!(bootGate && bootGate.typed === false);
  const bootObserved = !!(bootGate && bootGate.typed === true);
  if (withheld) {
    // Said once, whatever the launch owed: a silently primed launch has no
    // paste to skip, and would otherwise be withheld without a word.
    log.warn('Launch sends withheld by the boot gate', { project: projectName, engine: engineId, reason: bootGate.reason });
  }
  // #1825 B3 — a launch that selected its native startup channel is never
  // typed into: the paste (phase 2) and the kickoff (phase 3) are both
  // withheld, and the bootstrap below is its one first turn. Read from the
  // launch's frozen selection, not re-derived here.
  const nativeStartup = !!(kickoffCtx && kickoffCtx.startupDelivery === 'native');
  if (nativeStartup && deliveryBase) {
    // The prime with its inline rules is not pasted, so the rules ledger must
    // not read `delivered` for it. The rules ARE served: the governance step of
    // the sequence the fired prompt asks the engine to read carries them, which
    // is the same fact the pull-pointer launch records with the same reason.
    _recordRuleDelivery({ ...deliveryBase, channel: 'none', outcome: 'skipped', skipReason: store.RULES_SERVED_BY_LAUNCH_SEQUENCE });
  }
  // The attempt a draft cleared before a prime paste is kept under (#1507).
  const attemptKey = kickoffCtx && kickoffCtx.sessionId != null ? draftStore.sessionAttemptKey(kickoffCtx.sessionId) : null;

  // Phase 1: preKeys (dismiss trust dialogs, confirmation prompts, etc.)
  // Mode-level preKeys take priority over engine-level preKeys. This allows
  // specific modes (e.g. Bypass) to dismiss their own confirmation dialogs
  // without affecting other modes that don't need preKeys.
  //
  // Withheld on a native launch too (#1825 B3, Architect F2): a preKey is a
  // keystroke, and two Enters on a fresh trust or login dialog accept its
  // default before the adapter's own readiness check could ever refuse
  // `trust_required`. The native path's contract is that TangleClaw types
  // nothing into that pane — the dialog is the operator's to answer.
  //
  // A preKey is blind: it is sent on a timer, whatever the pane shows. So an
  // engine that declares guarded dialogs never has one sent into them (#2177):
  // each key reads the pane first and is withheld when a declared prompt is
  // the live screen, or when the pane cannot be read. A screen the reader
  // does not recognise still gets the key: answering some other dialog is
  // what an operator-written profile declares a preKey for.
  const resolved = _resolvePreKeys(engineProfile, launchMode);
  const preKeys = (nativeStartup || withheld) ? null : resolved.preKeys;
  const preKeyDelay = resolved.preKeyDelay;

  if (preKeys) {
    delay += preKeyDelay;

    for (let i = 0; i < preKeys.length; i++) {
      const key = preKeys[i];
      const keyDelay = delay + (i * 500);
      setTimeout(() => {
        if (!tmux.hasSession(tmuxName)) return; // session died — bail
        // Two separate checks, each for its own declaration: the startup
        // dialogs this launch watched for (#2128), then the guarded dialogs a
        // blind key must never be sent into (#2177).
        if (_startupDialogAtSend(tmuxName, engineProfile, engineId, projectName, kickoffCtx)) return;
        const refusal = _startupTypingRefusal(tmuxName, engineProfile, medusaWake.ENGINE_WAKE_PROFILES[engineId], false);
        if (refusal) {
          log.warn('Pre-key withheld', { project: projectName, key, prompt: refusal.promptId, reason: refusal.reason });
          return;
        }
        try {
          tmux.sendRawKey(tmuxName, key);
        } catch (err) {
          log.warn('Failed to send pre-key', { project: projectName, key, error: err.message });
        }
      }, keyDelay);
    }

    delay += preKeys.length * 500;
  }

  // Phase 2: prime prompt injection. When silentPrime is enabled (#103), the
  // prime is delivered via the Claude Code SessionStart hook reading the file
  // we already wrote to .tangleclaw/session-prime.md — tmux send-keys is
  // skipped so nothing appears in scrollback.
  //
  // Engines with a positive at-rest marker are readiness-gated (#999): the
  // paste waits for the marker to render over a settled transcript instead of
  // for a guessed number of milliseconds. A fixed 1500ms was adequate until
  // 2026-08-18 and silently inadequate after — a fixed delay racing someone
  // else's boot always ends this way, which is `ea2bfad`'s bug generalized
  // instead of re-fixed per engine. Markerless engines keep their declared
  // fixed delay, and that blind paste records `unverified`, never `delivered`.
  const pasteOwed = !!(primeText && !silentPrime && !nativeStartup && engineProfile.capabilities && engineProfile.capabilities.supportsPrimePrompt);
  if (pasteOwed && withheld) {
    // The prime was not pasted, and the ledger must say so with the reason:
    // a row that is simply absent reads as a launch that had nothing to deliver.
    if (deliveryBase) {
      _recordRuleDelivery({ ...deliveryBase, channel: 'prime-paste', outcome: 'skipped', skipReason: bootGate.reason });
    } else if (pasteOutcomeBase) {
      _recordPointerPasteOutcome(pasteOutcomeBase, _pointerPasteWithheldOutcome({ engineId, reason: bootGate.reason }));
    }
  }
  if (pasteOwed && !withheld) {
    const wakeProfile = medusaWake.ENGINE_WAKE_PROFILES[engineId];
    const gated = !!(wakeProfile && wakeProfile.idleMarker);
    // A guarded dialog is the operator's to answer (#2177). It is logged when
    // the readiness wait first sees it, which can be well before the wait ends.
    const declaredPrompts = launchDialogGuard.declared(engineProfile);
    const promptsLogged = new Set();
    const notePrompt = (lines) => {
      if (declaredPrompts.length === 0) return;
      const seen = launchDialogGuard.assess(lines, declaredPrompts, (wakeProfile && wakeProfile.promptRe) || null);
      if (seen.state !== 'prompt' || promptsLogged.has(seen.prompt.id)) return;
      promptsLogged.add(seen.prompt.id);
      log.warn('Engine is waiting at a guarded dialog that TangleClaw does not answer', {
        project: projectName, engine: engineId, prompt: seen.prompt.id, humanAction: seen.prompt.humanAction
      });
    };
    const startupDelay = (engineProfile.launch && engineProfile.launch.startupDelay) || 1500;
    // A boot watch that saw the prompt has already done the waiting the fixed
    // delay guesses at.
    const pasteAt = delay + ((gated || bootObserved) ? 0 : startupDelay);

    const paste = async (readiness) => {
      // The ledger row this writes is DURABLE, so the reason it records has to
      // be one that was actually established. `hasSession` answers false both
      // for a pane that ended and for a tmux server that would not reply, and
      // recording "the session ended" for the second is a fact nobody observed
      // — the third site on #908's census, and the one whose write outlives the
      // condition that caused it.
      const primeProbe = tmux.probeSession(tmuxName, {
        recoverTcc: true,
        expectedIdentity: initRecoveryIdentity
      });
      if (!primeProbe.live) {
        // The paste is skipped either way — it needs the server that just failed
        // to answer — but WHY it was skipped is not the same in both cases, and
        // the ledger is read later by someone asking whether the rules arrived.
        if (deliveryBase) {
          _recordRuleDelivery({
            ...deliveryBase,
            channel: 'prime-paste',
            outcome: 'skipped',
            skipReason: primeProbe.answered
              ? 'tmux session ended before the prime was pasted'
              : 'could not establish whether the tmux session was still running when the '
                + 'prime was due to be pasted — tmux did not answer'
          });
        } else if (pasteOutcomeBase) {
          // `paneGone` only on the answer tmux actually gave (#908, #911): a
          // server that did not reply is unknown, never a confirmed death, so
          // that case falls through to the same gated-ness fallback every other
          // unestablished withhold uses.
          _recordPointerPasteOutcome(pasteOutcomeBase, _pointerPasteWithheldOutcome({
            engineId,
            paneGone: primeProbe.answered,
            reason: primeProbe.answered
              ? 'tmux session ended before the prime was pasted'
              : 'could not establish whether the tmux session was still running when the '
                + 'prime was due to be pasted — tmux did not answer'
          }));
        }
        return;
      }
      // One last look, at the moment of typing. The boot watch is bounded, so
      // a dialog that drew after its window, or on a launch it let through
      // unrecognised, is still caught here before the paste's Enter lands.
      const dialogNow = _startupDialogAtSend(tmuxName, engineProfile, engineId, projectName, kickoffCtx, { clearsLine: true });
      if (dialogNow) {
        const dialogNowReason = dialogNow.code === 'session_ended'
          ? `session_ended: nothing was typed when the prime was due, because ${dialogNow.why}`
          : (dialogNow.label
            ? `${dialogNow.code}: nothing was typed when the prime was due, because of the engine's ${dialogNow.label} (${dialogNow.why})`
            : `${dialogNow.code}: nothing was typed when the prime was due. ${dialogNow.why}`);
        if (deliveryBase) {
          _recordRuleDelivery({ ...deliveryBase, channel: 'prime-paste', outcome: 'skipped', skipReason: dialogNowReason });
        } else if (pasteOutcomeBase) {
          _recordPointerPasteOutcome(pasteOutcomeBase, _pointerPasteWithheldOutcome({
            engineId, paneGone: dialogNow.code === 'session_ended', reason: dialogNowReason
          }));
        }
        return;
      }
      try {
        log.debug('Injecting prime prompt', {
          project: projectName, engine: engineId, length: primeText.length,
          readinessGated: readiness.gated, paneReady: readiness.ready === true,
          waitedMs: readiness.waitedMs
        });
        const record = (fields) => {
          if (deliveryBase) _recordRuleDelivery({ ...deliveryBase, channel: 'prime-paste', ...fields });
        };
        const recordPointer = (fields) => {
          if (pasteOutcomeBase) _recordPointerPasteOutcome(pasteOutcomeBase, fields);
        };

        const refusal = _startupTypingRefusal(tmuxName, engineProfile, wakeProfile, !(readiness && readiness.ready === true));
        if (refusal) {
          log.warn('Prime prompt not pasted', { project: projectName, engine: engineId, prompt: refusal.promptId, reason: refusal.reason });
          record({ outcome: 'skipped', skipReason: refusal.reason });
          recordPointer(_pointerPasteWithheldOutcome({ engineId, reason: refusal.reason }));
          return;
        }

        const check = () => store.sessions.assertNotEnded(kickoffCtx && kickoffCtx.sessionId);

        // An engine that declares no rejection marker gets one send and the
        // gate's own verdict: there is nothing to watch for.
        if (!_pasteRejectedMarker(engineId)) {
          await tmux.sendKeysAsync(tmuxName, primeText, { enter: true, engineId, attemptKey, queue: true, check });
          log.debug('Prime prompt injected', { project: projectName, observed: 'not-watched' });
          record(_primePasteOutcome(readiness));
          recordPointer(_pointerPasteOutcome(readiness));
          return;
        }

        // #1134 — send, then WATCH. The readiness gate answers a question about
        // the pane before the send; on antigravity 1.1.22 a booting CLI renders
        // the complete at-rest UI and still discards what is submitted, so the
        // gate passed, the paste went out, the ledger said `delivered`, and no
        // agent was ever born from it.
        await _pastePrime({
          tmuxName, engineId, projectName, primeText, readiness, attemptKey, check,
          onRecord: record, onRecordPointer: recordPointer
        });
      } catch (err) {
        log.warn('Failed to inject prime prompt', { project: projectName, error: err.message });
        if (deliveryBase) {
          _recordRuleDelivery({ ...deliveryBase, channel: 'prime-paste', outcome: 'skipped', skipReason: `tmux send-keys failed: ${err.message}` });
        } else if (pasteOutcomeBase) {
          _recordPointerPasteOutcome(pasteOutcomeBase, _pointerPasteWithheldOutcome({ engineId, reason: `tmux send-keys failed: ${err.message}` }));
        }
      }
    };

    setTimeout(() => {
      if (gated) {
        _awaitPaneReady(tmuxName, engineId, { onCapture: notePrompt })
          .then(paste)
          .catch((err) => {
            // The gate must never lose the paste: an unexpected throw degrades
            // to the blind path with the failure carried into the ledger row.
            paste({ gated: true, ready: false, reason: `readiness gate failed: ${err.message}` });
          });
      } else {
        paste({
          gated: false,
          // Still `unverified` after a watched boot: the watch saw a prompt
          // row, which is weaker than the settled at-rest marker `delivered`
          // is reserved for.
          reason: bootObserved
            ? `engine ${engineId} declares no at-rest marker — pasted once the boot watch saw its prompt (${bootGate.waitedMs}ms), which is not an at-rest reading`
            : `engine ${engineId} declares no at-rest marker — pasted blind after a fixed ${startupDelay}ms delay`
        });
      }
    }, pasteAt);
  }

  // Phase 3: the kickoff (#1635). Silent prime delivers the whole launch context
  // as hidden model context and types nothing, so the engine boots fully briefed
  // with no turn to answer — it waits, and until this existed the only thing that
  // ever broke that wait was `launch-unready`'s nudge, minutes later, or a human.
  //
  // Deliberately NOT an `else` on the paste above: the two are guarded on
  // different questions. The paste is skipped when the prime rode the hook; the
  // kickoff is owed when there is a sequence to read. A launch can legitimately
  // be neither (a pasted prime is itself the first turn) and the module says so
  // rather than this branch guessing.
  //
  // So the ONLY thing tested here is whether this is a real launch with a
  // session to speak for — `kickoffCtx` is null from every caller that is not
  // launching one. Re-testing `silentPrime` here would make the module's own
  // `not-silent` and `no-pane` answers unreachable in production, leaving two
  // declared outcomes that only tests could ever see. Every guard it applies is
  // a cheap synchronous return, so asking it costs a function call.
  if (kickoffCtx && !nativeStartup && !withheld) {
    setTimeout(() => {
      launchKickoff.kickoff({
        sessionId: kickoffCtx.sessionId,
        projectId: kickoffCtx.projectId,
        projectName,
        tmuxName,
        engineId,
        silentPrime,
        hasSequence: kickoffCtx.hasSequence
      }).then((outcome) => {
        // info, not debug: `lib/logger.js` defaults to info, and the symptom
        // this whole change removes is a session that sits there saying
        // nothing. If that ever recurs, the operator's first question is
        // whether the kickoff ran and declined or never ran at all — a line
        // only visible after raising the log level cannot answer it.
        log.info('Launch kickoff outcome', {
          project: projectName, session: kickoffCtx.sessionId,
          outcome, meaning: launchKickoff.OUTCOME_MEANINGS[outcome]
        });
      // prawduct:allow prawduct/broad-except -- a launch must never fail on the kickoff
      }).catch((err) => {
        log.warn('Launch kickoff failed', { project: projectName, error: err.message });
      });
    }, delay);
  }

  // Phase 4: the automatic bootstrap (#1825 B3). For a native launch it is the
  // first turn — one fire through the engine's channel after the pane gate.
  // For a legacy launch it records, through the same service, why this launch
  // could not go native (S3), and changes nothing about the paste or kickoff
  // above. The module answers `no-sequence` itself for a launch with nothing
  // to read, so the only guard here is the one the kickoff uses: a real launch.
  if (kickoffCtx) {
    setTimeout(() => {
      launchBootstrap.bootstrap({
        sessionId: kickoffCtx.sessionId,
        projectId: kickoffCtx.projectId,
        projectName,
        tmuxName,
        engineId,
        hasSequence: kickoffCtx.hasSequence,
        startupDelivery: kickoffCtx.startupDelivery === 'native' ? 'native' : 'legacy'
      // The module logs its own outcome line, with the reason code; only the
      // rejection that must never reach the launch is caught here.
      // prawduct:allow prawduct/broad-except -- a launch must never fail on its bootstrap
      }).catch((err) => {
        log.warn('Launch bootstrap failed', { project: projectName, error: err.message });
      });
    }, delay);
  }
}

/**
 * Write the session prime to .tangleclaw/session-prime.md so the Claude Code
 * SessionStart hook can read it as hidden model context (#103). Non-throwing —
 * a failure here just falls back to a session that boots without prime context.
 *
 * Written through the provenance writer as its `session-prime` surface, so a
 * project that opted in gets its provenance line here (ADR 0019); one that did
 * not gets exactly the prime text.
 * @param {string} projectPath - Absolute path to the project directory
 * @param {string} primeText - Full prime prompt text to write
 * @param {{config?: object, project?: string, engine?: string}} [provenanceCtx] -
 *   The project's loaded config and the provenance placeholder values.
 * @returns {string|null} - Absolute path to the written file, or null on failure
 */
function _writePrimeFile(projectPath, primeText, provenanceCtx = {}) {
  try {
    const filePath = tcProjectFiles.resolveIn(projectPath, tcProjectFiles.SESSION_PRIME_RELPATH);
    provenance.writeOwnedFile(filePath, 'session-prime', primeText, provenanceCtx);
    log.debug('Wrote session prime file', { projectPath, length: primeText.length });
    return filePath;
  } catch (err) {
    log.warn('Failed to write session prime file', { projectPath, error: err.message });
    return null;
  }
}

/**
 * Write the context re-entry preamble the prime hook emits ahead of the prime
 * when the engine re-fires it after `/clear` or a compaction (#1761).
 * Non-throwing, like the prime: a missing preamble leaves the hook emitting
 * the prime alone, which is what it did before re-entry existed.
 *
 * Written through the provenance writer as its `session-reentry` surface. The
 * prime's budget reserves this file's length through `lib/prime-hook-output.js`.
 * @param {string} projectPath - Absolute path to the project directory
 * @param {object} project - The project record, for its name
 * @param {{config?: object, project?: string, engine?: string}} [provenanceCtx] -
 *   The project's loaded config and the provenance placeholder values.
 * @returns {string|null} - Absolute path to the written file, or null on failure
 */
function _writeReentryFile(projectPath, project, provenanceCtx = {}) {
  try {
    const filePath = tcProjectFiles.resolveIn(projectPath, tcProjectFiles.SESSION_REENTRY_RELPATH);
    provenance.writeOwnedFile(filePath, 'session-reentry', renderReentryPreamble(project), provenanceCtx);
    return filePath;
  } catch (err) {
    log.warn('Failed to write session re-entry file', { projectPath, error: err.message });
    return null;
  }
}

/**
 * Remove the session-prime.md file written by `_writePrimeFile` (#103, chunk 3),
 * and the re-entry preamble written beside it (#1761), which must never outlive
 * the prime it introduces.
 * Called from `launchSession` whenever silentPrime is OFF, so a project that
 * had silent prime on, then turned it off, doesn't keep replaying stale prime
 * context through the SessionStart hook on subsequent launches.
 *
 * Non-throwing: a failure here is fine. The hook treats a missing file as a
 * no-op (silent exit 0), and a stale file at worst feeds an old prime — the
 * AI will reconcile against current state when the user types their first
 * message. Returns true on successful removal, false on missing/error.
 * @param {string} projectPath - Absolute path to the project directory
 * @returns {boolean}
 */
function _removePrimeFile(projectPath) {
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    fs.rmSync(tcProjectFiles.resolveIn(projectPath, tcProjectFiles.SESSION_REENTRY_RELPATH), { force: true });
    const filePath = tcProjectFiles.resolveIn(projectPath, tcProjectFiles.SESSION_PRIME_RELPATH);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      log.debug('Removed session prime file (silentPrime is off)', { projectPath });
      return true;
    }
  } catch (err) {
    log.warn('Failed to remove session prime file', { projectPath, error: err.message });
  }
  return false;
}

/**
 * Auto-start a session's Medusa listener when the project has opted into
 * session comms (MED-2K9P Chunk 02). Reads the per-project `medusaEnabled`
 * preference; when ON, starts the listener so inbound messages badge without a
 * manual banner toggle. The banner control remains the per-session override.
 *
 * Non-throwing: a listener failure (Bridge down, bad config) must never brick a
 * session launch — the failure surfaces later through the listener's own honest
 * status. Shared by the tmux and Web UI launch paths so neither leaks the pref.
 * @param {object} project - Project record (needs `path`, `name`).
 * @param {object} session - Started session record (needs `id`).
 * @param {string|null} [workspaceId] - Pre-minted workspace id (MED-2K9P v2 T1)
 *   from the tmux launch path, so the listener registers under the identity the
 *   prime already injected. The Web UI path passes none (no prime → mint fresh).
 * @returns {void}
 */
function _maybeAutoStartMedusa(project, session, workspaceId) {
  try {
    const projConfig = store.projectConfig.load(project.path);
    if (projConfig.medusaEnabled !== true) return;
    medusa.startSession({
      projectPath: project.path,
      sessionId: session.id,
      name: project.name,
      workspaceId: workspaceId || undefined
    });
    log.info('Auto-started Medusa listener (project opt-in)', { project: project.name, session: session.id });
    // #1732 — the other ordering: this session's launch sequence may have
    // already attested READY before its Medusa listener came up (the
    // listener starts here, well after `ready()` could have run for a
    // session that launched with the pref already on). `launch-sequence.js`'s
    // own `ready()`-side hook covers the opposite ordering.
    const sequence = store.launchSequences.getBySession(session.id);
    if (sequence && sequence.readyAt) launchSequence._attemptStartupAnnounce(sequence);
  } catch (err) {
    log.warn('Failed to auto-start Medusa listener at launch', { project: project.name, error: err.message });
  }
}

/**
 * Re-sync Medusa listeners for every live session after a TC server restart
 * (TC#550, MED-2K9P v2 T4). Listeners are in-memory, so a restart silently
 * deregistered every running session from the Bridge — the whole switchboard
 * went dark until each session was relaunched or its pref re-toggled (the
 * TC#549 PATCH-sync was the manual heal). Same predicate as launch
 * (`medusaEnabled === true` + an active session); the registry reuses each
 * session's persisted workspace id, so identity is stable across the restart,
 * and ACK-on-read (TC#547) means the re-register redelivers only genuinely
 * unread mail.
 *
 * Non-throwing per project AND overall — a broken project record must never
 * block server startup or the other projects' re-sync.
 * @returns {{resynced: number}} How many listeners were started.
 */
function resyncMedusaListeners() {
  let resynced = 0;
  try {
    for (const project of store.projects.list()) {
      try {
        const active = store.sessions.getActive(project.id);
        if (!active) continue;
        const projConfig = store.projectConfig.load(project.path);
        if (projConfig.medusaEnabled !== true) continue;

        // Liveness before resurrection (#836). A DB row saying `active` is not
        // evidence a session exists: the row survives a crash, and re-registering
        // from it put phantom workspaces back on the roster reporting
        // `connected: true` — so peers addressed sessions that were gone and
        // their messages queued into nothing. Three-valued, like every other
        // tmux read in this codebase.
        const probe = _probeStoredTmuxSession(project, active);
        if (probe.answered && !probe.live) {
          store.sessions.markCrashed(active.id, 'tmux session died');
          _teardownMedusa(project, active);
          _releaseStartupChannel(active, 'tmux session died');
          log.warn('Reaped a dead session instead of re-syncing its Medusa listener', { project: project.name, session: active.id });
          continue;
        }
        if (!probe.answered) {
          // Deliberately does NOT resurrect. A listener claiming `connected` for
          // a session nobody could verify is the exact lie this issue is about,
          // and an honest absence is recoverable with one toggle while a phantom
          // is not recoverable by the peer that trusted it. The cost is real —
          // a briefly unresponsive tmux at boot leaves listeners off — so it is
          // logged rather than silent, and the delivery ledger (#792) shows it.
          log.warn('Skipped a Medusa re-sync: tmux did not answer, so session liveness is unknown', { project: project.name, session: active.id, cause: probe.cause });
          continue;
        }

        medusa.startSession({ projectPath: project.path, sessionId: active.id, name: project.name });
        resynced += 1;
        log.info('Re-synced Medusa listener after server restart', { project: project.name, session: active.id });
      } catch (err) {
        log.warn('Failed to re-sync Medusa listener for project', { project: project.name, error: err.message });
      }
    }
  } catch (err) {
    log.warn('Medusa listener boot re-sync aborted', { error: err.message });
  }
  return { resynced };
}

/** How often stored launch blockers are checked against their panes. */
const LAUNCH_BLOCKER_SWEEP_MS = 15_000;
let _launchBlockerSweepTimer = null;

/**
 * Check every live session's stored launch blocker against its pane, so a
 * blocker nobody reads is still kept true (#2451).
 *
 * A stored blocker is corrected only when something reads it: a status read,
 * the project card, or a send. A session nobody looks at keeps the blocker
 * after the operator has answered the dialog, and when that session later
 * dies its crash is recorded with the dialog as its cause. The crash cannot
 * be checked when it is recorded, because by then the pane is gone, so the
 * check runs here, while the pane is still there to read.
 *
 * Each pane is read the way every other reader reads it (`liveLaunchBlocker`):
 * a positive prompt reading clears the blocker, a dialog keeps it, and
 * anything else changes nothing. A pane tmux says is dead, or one tmux did not
 * answer for, is not read and not written: recording deaths stays with the
 * paths that already do it. A session with no stored blocker costs one store
 * read and no tmux call.
 *
 * Non-throwing per project and overall: one broken project must not stop the
 * others being checked, and a sweep runs on a timer with no caller to catch.
 * @returns {{checked: number, cleared: number, kept: number}} Panes read, and
 *   how many of their blockers the store holds as cleared or still standing after the read
 */
function reconcileStoredLaunchBlockers() {
  const counts = { checked: 0, cleared: 0, kept: 0 };
  try {
    for (const project of store.projects.list()) {
      try {
        const active = store.sessions.getActive(project.id);
        if (!active || !active.launchBlocker || !active.tmuxSession) continue;
        const probe = _probeStoredTmuxSession(project, active);
        if (!probe.answered || !probe.live) continue;
        counts.checked += 1;
        // #3332: this sweep's own retry (a clear that failed last tick must
        // get a genuinely fresh pane read this tick, never a cached answer
        // from a status poll moments earlier) -- see liveLaunchBlocker's
        // own doc comment on `skipCacheRead`.
        liveLaunchBlocker(active, project, { skipCacheRead: true });
        // The reader's answer is what the pane showed, and a clear that failed
        // still answers null. Only the stored row says whether the blocker is
        // gone; one that is not is left for the next tick.
        const after = store.sessions.get(active.id);
        if (after && after.launchBlocker) {
          counts.kept += 1;
        } else {
          counts.cleared += 1;
          log.info('A stored launch blocker was cleared: its pane is at the prompt', { project: project.name, session: active.id, code: active.launchBlocker.code });
        }
      } catch (err) {
        // prawduct:allow prawduct/broad-except -- one project's failure must not stop the others being checked
        log.warn('Could not check a session\'s stored launch blocker', { project: project.name, error: err.message });
      }
    }
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- a sweep runs on a timer with no caller to catch; the next tick tries again
    log.warn('Launch blocker sweep aborted', { error: err.message });
  }
  return counts;
}

/**
 * Once, for whatever this process's first launch-blocker sweep start finds:
 * say, durably, that a launch's first turn was never sent because the server
 * restarted while it was deferred behind a startup dialog (#2193).
 *
 * `_deferEngineInit`'s boot watch lives only in this process's memory — its
 * `.then()`/`.catch()` is what eventually pastes the prime or sends the
 * pre-keys once the dialog clears. A restart drops that watch with nothing
 * left to resume it. `reconcileStoredLaunchBlockers` above only reconciles
 * the STORED blocker against the pane (clearing it once the dialog is
 * answered) — it was never told to resume the send behind it, so the first
 * turn silently never arrives and nothing says why.
 *
 * This runs once, synchronously, from `startLaunchBlockerSweep` — before the
 * periodic timer is armed and before this boot could have deferred a launch
 * of its own. But a stored blocker alone is not proof of THAT: the admission
 * gate (`_refuseAtStartupDialog`, asked of every ordinary task/Medusa wake)
 * reconciles a session's blocker against its pane on every such read, and can
 * set a brand new one long after this session's actual first turn already
 * delivered (#2193 PRR-B C1) — a dialog that reappeared later is not a
 * dropped first turn. So a blocker only counts here when it carries the exact
 * `(code, observedAt)` pair `_deferEngineInit`'s own `onDialog` recorded as a
 * `FIRST_TURN_DEFERRED_EVENT` marker at the moment it deferred — a later
 * blocker's `observedAt` is a later timestamp that matches no marker.
 *
 * Idempotency is keyed on `FIRST_TURN_DROPPED_ON_RESTART_EVENT` itself
 * matching the SAME `(code, observedAt)` pair — never on whether a carrier
 * ledger looks empty (Addendum A483-R5): a no-rules or silent-prime launch
 * already writes its OWN row on `session_rule_deliveries`, eagerly, before
 * any dialog watch starts — a true, complete, unrelated fact ("no rules to
 * send" / "sent via the hook") that an empty-ledger reading misreads as
 * "already resolved," silently skipping the genuine drop for exactly these
 * launches (PRR-B C2 round 2's finding).
 *
 * `pasteOwed`/`kickoffOwed` (carried on the marker, computed the same way
 * `_deferEngineInit`'s own `.catch()` handler and Phase 3 of `_runEngineInit`
 * already compute them) are what let this function recognize a drop even
 * when NEITHER carrier ledger applies: a silent-prime or no-rules launch may
 * owe no paste at all (`pasteOwed: false`) while its KICKOFF — the pre-keys/
 * sequence turn Phase 3 sends once the pane is clear — is still genuinely
 * owed and still genuinely dropped. But `pasteOwed` alone is not proof the
 * paste is STILL owed (PRR-B round 3): `_deferEngineInit`'s `.then()` calls
 * `run()` — the actual paste attempt — even when `clearLaunchBlocker` threw
 * and left the blocker stored, so a paste that genuinely SUCCEEDED can leave
 * a real outcome on its channel beside a blocker that still matches this
 * marker. `pasteStillOwed` is `pasteOwed` AND no outcome yet on that specific
 * channel (checked by channel/event type, never a bare row count, so the
 * no-rules/silent-prime eager row is never mistaken for one either way) —
 * the generic `FIRST_TURN_DROPPED_ON_RESTART_EVENT` and the carrier-specific
 * ledger write both key off `pasteStillOwed`, not `pasteOwed`, so a genuinely
 * completed paste is never reported as dropped merely because its blocker
 * failed to clear. `kickoffOwed` has the SAME race (PRR-B round 4):
 * `launchKickoff.kickoff()`'s own send is withheld by the stored blocker
 * exactly like the paste is, so a kickoff that genuinely sent can equally
 * leave its own durable `'launch.kickoff'` activity entry beside a blocker
 * that failed to clear — `kickoffStillOwed` is `kickoffOwed` AND no entry yet
 * that says it was sent. One that says the pane never came free
 * (`observed: 'pane-busy'`) is a first turn nobody typed, so it is still owed.
 * `pasteStillOwed || kickoffStillOwed` is what decides whether anything is
 * reported at all.
 *
 * `getSessionStatus` surfaces the latest matching drop directly, beside
 * `launchBlocker` (Addendum A483-R5 — `0` `server.js` edits: that route
 * already returns whatever this function returns). `GET
 * /api/launch-sequences`'s `rulesRow = listForSession(...)[0]` (oldest
 * first) still shows a no-rules/silent-prime launch's eager row rather than
 * the newer drop row for that one field — documented in
 * `test/api-launch-sequences.test.js`, ruled out of scope for this chunk
 * (A483-R5), and not something this function tries to fix. Resuming the
 * actual send would need this launch's prime text and engine profile,
 * neither of which the marker carries.
 * @returns {{flagged: number}} Active sessions whose stored blocker was recorded as a restart-dropped first turn
 */
function reconcileDeferredFirstTurnsOnRestart() {
  const counts = { flagged: 0 };
  const dropReason = 'the server restarted while this launch\'s first turn was deferred behind a startup dialog; it was never sent';
  try {
    for (const project of store.projects.list()) {
      try {
        const active = store.sessions.getActive(project.id);
        if (!active || !active.launchBlocker) continue;
        const deferrals = store.activity.query({ sessionId: active.id, eventType: FIRST_TURN_DEFERRED_EVENT });
        const deferral = deferrals.find((event) => event.detail
          && event.detail.code === active.launchBlocker.code
          && event.detail.observedAt === active.launchBlocker.observedAt);
        if (!deferral) continue;
        // Idempotency is keyed on THIS event, matching the SAME (code,
        // observedAt) identity — never on whether a carrier ledger looks
        // empty (Addendum A483-R5: that reading is what silently skipped a
        // no-rules/silent-prime launch's genuine drop in the prior round).
        const alreadyDropped = store.activity.query({ sessionId: active.id, eventType: FIRST_TURN_DROPPED_ON_RESTART_EVENT })
          .some((event) => event.detail
            && event.detail.code === active.launchBlocker.code
            && event.detail.observedAt === active.launchBlocker.observedAt);
        if (alreadyDropped) continue;
        const { deliveryBase, pasteOutcomeBase, pasteOwed, kickoffOwed } = deferral.detail;
        // Whether a row on THIS watch's own paste channel already exists —
        // never a bare row count, so a no-rules/silent-prime launch's eager,
        // unrelated row on this SAME ledger (#2193 PRR-B C2 round 2) is never
        // mistaken for one. PRR-B (round 3): `_deferEngineInit`'s `.then()`
        // calls `run()` (the actual paste attempt) even when `clearLaunchBlocker`
        // THREW and left the blocker stored — so a genuinely SUCCEEDED paste
        // can leave a real `prime-paste` row sitting beside a blocker that
        // still matches this marker. Checking for ANY row on this channel,
        // not only an absent one, is what tells a genuine completion apart
        // from a genuine drop, regardless of which one it turns out to be.
        const pasteChannelResolved = (deliveryBase && store.sessionRuleDeliveries.listForSession(active.id).some((row) => row.channel === 'prime-paste'))
          || (pasteOutcomeBase && store.activity.query({ sessionId: active.id, eventType: sessionRulesStore.POINTER_PASTE_OUTCOME_EVENT }).length > 0);
        const pasteStillOwed = pasteOwed && !pasteChannelResolved;
        // Same race, same fix, for the kickoff (PRR-B round 4): `injectCommand`
        // (via `paneWriter.injectLine`, `launchSend: true`) is withheld by the
        // STORED blocker exactly like the paste is, so a blocker that failed
        // to clear can equally sit beside a kickoff that genuinely SENT — and
        // `launchKickoff.kickoff()` records that with its own durable
        // `'launch.kickoff'` activity entry (`detail: { observed: 'sent' }`,
        // `lib/launch-kickoff.js` — no shared constant to import; that file is
        // outside this row). An entry that says the kickoff gave up typed nothing.
        const kickoffChannelResolved = kickoffOwed && store.activity.query({ sessionId: active.id, eventType: 'launch.kickoff' })
          .some((event) => event.detail && event.detail.observed === 'sent');
        const kickoffStillOwed = kickoffOwed && !kickoffChannelResolved;
        if (!pasteStillOwed && !kickoffStillOwed) continue; // both channels already resolved (or never owed) -- nothing left to report
        if (pasteStillOwed && deliveryBase) {
          _recordRuleDelivery({ ...deliveryBase, channel: 'prime-paste', outcome: 'skipped', skipReason: dropReason });
        } else if (pasteStillOwed && pasteOutcomeBase) {
          _recordPointerPasteOutcome(pasteOutcomeBase, _pointerPasteWithheldOutcome({
            engineId: active.launchBlocker.engineId, reason: dropReason
          }));
        }
        store.activity.log({
          projectId: project.id,
          sessionId: active.id,
          eventType: FIRST_TURN_DROPPED_ON_RESTART_EVENT,
          detail: {
            code: active.launchBlocker.code,
            label: active.launchBlocker.label,
            meaning: active.launchBlocker.meaning,
            engineId: active.launchBlocker.engineId,
            observedAt: active.launchBlocker.observedAt
          }
        });
        counts.flagged += 1;
      } catch (err) {
        // prawduct:allow prawduct/broad-except -- one project's failure must not stop the others being checked
        log.warn('Could not record a restart-dropped first turn', { project: project.name, error: err.message });
      }
    }
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- a boot-time pass must never throw into server startup
    log.warn('Restart-dropped first-turn reconciliation aborted', { error: err.message });
  }
  return counts;
}

/**
 * Start checking stored launch blockers on a timer. The first check runs one
 * interval after the start; a second start while one is running does nothing.
 * The timer never holds the process open. Before arming it, this also runs
 * `reconcileDeferredFirstTurnsOnRestart` once, so a first turn a restart
 * dropped is recorded immediately rather than only once the dialog clears.
 * @param {{intervalMs?: number}} [opts] - Override the interval (tests)
 */
function startLaunchBlockerSweep(opts = {}) {
  if (_launchBlockerSweepTimer) return;
  reconcileDeferredFirstTurnsOnRestart();
  const intervalMs = opts.intervalMs || LAUNCH_BLOCKER_SWEEP_MS;
  _launchBlockerSweepTimer = setInterval(reconcileStoredLaunchBlockers, intervalMs);
  if (_launchBlockerSweepTimer.unref) _launchBlockerSweepTimer.unref();
  log.info('Launch blocker sweep started', { intervalMs });
}

/**
 * Stop the launch blocker sweep. Safe to call when it is not running.
 */
function stopLaunchBlockerSweep() {
  if (!_launchBlockerSweepTimer) return;
  clearInterval(_launchBlockerSweepTimer);
  _launchBlockerSweepTimer = null;
}

/**
 * Tear down a session's Medusa presence on session end (MED-2K9P Chunk 04):
 * stops its listener (closing the WS) and forgets its persisted workspace id so
 * the session is no longer addressable and a future session mints a fresh id.
 * Best-effort (medusa.forgetSession never throws); a no-op when project/session
 * is missing. Called from both end paths — explicit kill and wrap teardown.
 *
 * #1839: forgetting the workspace retires it for good (the next session mints
 * a new id), so any open exchange addressed to it can never be delivered.
 * Those exchanges end as `recipient_retired` and each initiator is told,
 * rather than left waiting. Carrying the mail to a successor is #1806.
 * @param {object|null} project - Owning project record (needs `path`), or null.
 * @param {object|null} session - The ending session record (needs `id`), or null.
 * @returns {void}
 */
function _teardownMedusa(project, session) {
  if (!project || !session) return;
  let workspaceId = null;
  try {
    workspaceId = require('./medusa-registry').getWorkspaceId(project.path, session.id);
  } catch (err) {
    log.warn('Could not read the retiring Medusa workspace; its open exchanges stay open', { sessionId: session.id, error: err.message });
  }
  medusa.forgetSession({ projectPath: project.path, sessionId: session.id });
  if (!workspaceId) return;
  try {
    require('./medusa-watchdog').retireRecipient(workspaceId).catch((err) => {
      log.warn('Could not tell initiators about a retired Medusa workspace', { workspaceId, error: err.message });
    });
  } catch (err) { // prawduct:allow prawduct/broad-except -- teardown must complete even if the exchange record cannot be updated
    log.warn('Could not end exchanges to a retired Medusa workspace', { workspaceId, error: err.message });
  }
}

module.exports = {
  detectAtPrompt,
  // Exported so the wrap-level publish/abandon decision is reachable from a
  // test. It is the seam between the pipeline's result rows and the handoff
  // store, and it decides across six branches — the isolated unit tests on
  // either side of it cannot see a mis-wiring here.
  _stagedHandoff,
  _finalizeHandoff,
  _unstagedHandoff,
  _atPromptState,
  _ensureGrokFolderTrust,
  _preseedFolderTrust,
  modelHoldIsUnobservedOnly,
  activeModelHoldIsUnobservedOnly,
  MODEL_ADMISSION_OPERATOR_FIRST_TURN_EVENT,
  MODEL_ADMISSION_LAUNCH_FIRST_TURN_EVENT,
  FOLDER_TRUST_PRESEEDED_EVENT,
  launchSession,
  launchSessionAsync,
  stopWaitingLaunches,
  isLaunchWaiting,
  _launchesEnded,
  launchWebuiSession,
  claimLaunchInFlight,
  releaseLaunchInFlight,
  generatePrimePrompt,
  renderLaunchSteps,
  _resumeSource,
  _resumeProvenanceLines,
  _ruleDriftLines,
  _controlPrimeLines,
  _stoppedLaunchRefusal,
  preflightSessionLaunch,
  _preflightDiagnostic,
  _probeWorkspaceReadable,
  _defaultProbeEngineAuth,
  _runProgram,
  _rebindControl,
  syncControlHooks,
  _resetTrustAnchorWarnings,
  _launchRuleDrift,
  LAUNCH_STEP_IDS,
  LAUNCH_BOOTSTRAP_LINES,
  MEDUSA_STARTUP_EXCEPTION,
  buildStartupRulesSection,
  resolveRulesCarrier,
  _medusaContractSection,
  _writePrimeFile,
  _writeReentryFile,
  _removePrimeFile,
  _maybeAutoStartMedusa,
  _teardownMedusa,
  resyncMedusaListeners,
  reconcileStoredLaunchBlockers,
  reconcileDeferredFirstTurnsOnRestart,
  startLaunchBlockerSweep,
  stopLaunchBlockerSweep,
  LAUNCH_BLOCKER_SWEEP_MS,
  getSessionStatus,
  getSessionStatusAsync,
  PRIME_MAX_TOKENS,
  _resolvePrimeBudget,
  detectIdle,
  clearIdleCache,
  injectCommand,
  injectCommandAsync,
  peek,
  clipboard,
  startWrap,
  cancelWrap,
  triggerWrap,
  getWrapRunStatus,
  subscribeWrapRun,
  getWrapPrStatus,
  completeWrap,
  finalizeSession,
  finishFinalization,
  isFinalizedByGovernedPath,
  FINALIZE_RUN_PREFIX,
  killSession,
  getSessionHistory,
  _apiOrigin,
  _buildLaunchCommand,
  _verifyModelAfterLaunch,
  _scheduleModelReconciliation,
  _modelAdmissionBlock,
  MODEL_RECONCILE_DELAY_MS,
  MODEL_RECONCILE_MAX_ATTEMPTS,
  _isolatedLegacyLaunch,
  _admitEngineExecutable,
  _judgeLaunchIsolation,
  _launchIsolationOverride,
  _overrideRefusedLaunch,
  _warnOverriddenLaunch,
  _logOverriddenLaunch,
  _overrideLaunchRef,
  _overrideAnswer,
  ISOLATION_OVERRIDE_RISK,
  ISOLATION_OVERRIDDEN_EVENT,
  FIRST_TURN_DEFERRED_EVENT,
  FIRST_TURN_DROPPED_ON_RESTART_EVENT,
  _engineNeedingIsolation,
  _withoutPathFloor,
  _isolationRefusalMessage,
  _paneEnvironment,
  _privateTempRoot,
  _privateTempRootSummary,
  _withPathFloor,
  _withMergeGuardFloor,
  _resolvePreKeys,
  _startupTypingRefusal,
  _recordLaunchPane,
  _attachStartupChannel,
  // Test seam. The kickoff's own gates are unit-tested in isolation; what this
  // export buys is the HOP between them — a launch that decides correctly and
  // never calls the thing that acts on the decision is the failure mode this
  // project has already paid for once (2026-09-14: widget and server both
  // worked, nothing connected them).
  _deferEngineInit,
  _acceptsFolderTrust,
  FOLDER_TRUST_ACCEPTED_EVENT,
  _deferredFirstTurnOwed,
  _startupDialogAtSend,
  _reconcileLaunchBlocker,
  liveLaunchBlocker,
  LIVE_LAUNCH_BLOCKER_CACHE_TTL_MS,
  _resetLiveLaunchBlockerCacheForTests,
  startupReadiness,
  activeStartupReadiness,
  recheckModelAdmission,
  _setModelRecheckCooldownMsForTests,
  _awaitPaneReady,
  _unrefSleep,
  _observePasteRejected,
  _pasteRejectedMarker,
  _paneIsBusy,
  _pastePrime,
  _primePasteOutcome,
  _pointerPasteOutcome,
  _pointerPasteWithheldOutcome,
  _pointerPasteIsGated,
  POINTER_PASTE_OUTCOME_EVENT: sessionRulesStore.POINTER_PASTE_OUTCOME_EVENT,
  PANE_READY_POLL_MS,
  PANE_READY_TIMEOUT_MS,
  _parseSqliteUtcMs,
  // Test seam — see the same export on `lib/tmux.js`.
  _conditionLog: conditionLog
};
