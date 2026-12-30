'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// node:sqlite (used by lib/store.js, required just below) needs Node 22+. Fail
// fast with a clear message instead of a cryptic "Cannot find module
// 'node:sqlite'" on an older runtime.
const _nodeMajor = Number(process.versions.node.split('.')[0]);
if (Number.isFinite(_nodeMajor) && _nodeMajor < 22) {
  console.error(`TangleClaw requires Node.js 22+ (node:sqlite); detected ${process.versions.node}.`);
  process.exit(1);
}

const { createLogger, setLevel, initFileLogging } = require('./lib/logger');
const store = require('./lib/store');
const configWrite = require('./lib/config-write');
const { ruleLabel } = require('./lib/rule-label');
const rulesRefresh = require('./lib/session-rules-refresh');

// --- Shared Docs Watcher ---
const sharedDocWatchers = new Map();
const docDebounceTimers = new Map();

/**
 * @type {number} Trailing debounce on a shared doc's `fs.watch` events.
 *
 * Sized for ONE atomic save — a write followed by a rename arrives as two
 * events milliseconds apart — and deliberately not for an editing session.
 * Who is told of a change, and how often, is the delivery rule's and the
 * per-reader coalescing's in `lib/shared-docs.js`, not this window's.
 */
const SHARED_DOC_DEBOUNCE_MS = 500;

/** @type {number} How long shutdown waits for shared-doc notices already being sent. */
const SHUTDOWN_NOTICE_DRAIN_MS = 5000;

/**
 * Close and forget a shared doc's fs.watch handle and any pending debounce
 * timer. Called on delete, and on retarget (before opening the watcher on
 * the doc's new filePath) — without this, an edited or deleted doc leaked
 * one live fs.watch handle per doc for the life of the server process (#990
 * review).
 *
 * @param {string} docId - Shared doc id
 * @returns {void}
 */
function closeSharedDocWatcher(docId) {
  const entry = sharedDocWatchers.get(docId);
  if (entry) {
    try { entry.watcher.close(); } catch (e) { /* already closed */ }
    sharedDocWatchers.delete(docId);
  }
  if (docDebounceTimers.has(docId)) {
    clearTimeout(docDebounceTimers.get(docId));
    docDebounceTimers.delete(docId);
  }
}

function refreshSharedDocWatchers() {
  const docs = store.sharedDocs.list();
  const liveIds = new Set(docs.map(d => d.id));
  // A doc deleted since the last refresh still has a watcher/timer if the
  // route that removed it forgot to clean up — close it here too, so this
  // function stays a true "watchers now match the live doc set" sync point
  // even if a future call site skips the per-route cleanup.
  for (const watchedId of [...sharedDocWatchers.keys()]) {
    if (!liveIds.has(watchedId)) closeSharedDocWatcher(watchedId);
  }
  for (const doc of docs) {
    const existing = sharedDocWatchers.get(doc.id);
    if (existing && existing.filePath === doc.filePath) continue;
    // Either no watcher yet, or the doc's filePath changed since the watcher
    // was created — close the stale one (if any) and re-target on the current path.
    if (existing) closeSharedDocWatcher(doc.id);
    if (!doc.filePath) continue;
    try {
      const watcher = fs.watch(doc.filePath, (eventType) => {
        if (eventType === 'change') {
          if (docDebounceTimers.has(doc.id)) clearTimeout(docDebounceTimers.get(doc.id));
          docDebounceTimers.set(doc.id, setTimeout(() => {
            // Who is told is derived from the recorded revision, so a write that
            // cannot be recorded notifies nobody: there is no broadcast to fall
            // back to.
            sharedDocRecord.observe(doc.id, { source: 'watch' })
              .catch((err) => log.warn('Shared doc revision not recorded: nobody was notified', { docId: doc.id, source: 'watch', error: err.message }));
          }, SHARED_DOC_DEBOUNCE_MS));
        }
      });
      sharedDocWatchers.set(doc.id, { watcher, filePath: doc.filePath });
    } catch (e) {
      log.warn('Failed to watch shared doc', { path: doc.filePath, error: e.message });
    }
  }
}
// ---------------------------

const system = require('./lib/system');
const systemHealth = require('./lib/system-health');
const serverPauses = require('./lib/server-pauses');
const ptyActivity = require('./lib/pty-activity');
const engines = require('./lib/engines');
const engineModels = require('./lib/engine-models');
const engineTabs = require('./lib/engine-tabs');
const tmux = require('./lib/tmux');
const projects = require('./lib/projects');
const projectPrawductState = require('./lib/project-prawduct-state');
const sessions = require('./lib/sessions');
const launchSequence = require('./lib/launch-sequence');
const launchRecoveryClear = require('./lib/launch-recovery-clear');
const recoveryDefault = require('./lib/recovery-default');
const master = require('./lib/master');
const advisor = require('./lib/advisor');
const masterAuthority = require('./lib/master-authority');
const tccWorkspaceMigration = require('./lib/tcc-workspace-migration');
const settingsRulesRoutes = require('./lib/settings-rules-routes');
const sharedDocsAccess = require('./lib/shared-docs-access');
const sharedDocRecord = require('./lib/shared-docs');
const launchBindingGuard = require('./lib/launch-binding-guard');
const coordinatorRotation = require('./lib/coordinator-rotation');
const deployDecisions = require('./lib/deploy-decisions');
const bridgeApi = require('./lib/bridge-api');
const bridgeGateway = require('./lib/bridge-gateway');
const bridgeNotify = require('./lib/bridge-notify');
// The one live fleet activity observer (#1912, ADR 0020 §5): started with the
// other monitors, read by the fleet surfaces, never captured from on a request.
const activityObserver = require('./lib/activity-observer').createObserver();
// Admin Fleet utility-seat automatic recovery (#3443, #3467, Architect Ruling
// A683-3443-3467-2): armed after activityObserver.start() below, reusing this
// SAME observer instance — never a second one.
const adminUtilitySeats = require('./lib/admin-utility-seats');
const startupPrompt = require('./lib/startup-prompt');
const startupControl = require('./lib/startup-control');
const projectView = require('./lib/project-view');
const projectListDelivery = require('./lib/project-list-delivery');
const actions = require('./lib/actions');
const porthub = require('./lib/porthub');
const uploads = require('./lib/uploads');
const continuity = require('./lib/continuity');
const sessionHistoryBackfill = require('./lib/session-history-backfill');
const portScanner = require('./lib/port-scanner');
const modelStatus = require('./lib/model-status');
const updateChecker = require('./lib/update-checker');
const updateGate = require('./lib/update-gate');
const updateRunner = require('./lib/update-runner');
const serverInfo = require('./lib/server-info');
const tangleclawHome = require('./lib/tangleclaw-home');
const behindOrigin = require('./lib/behind-origin');
const checkoutState = require('./lib/checkout-state');
const checkoutFreshness = require('./lib/checkout-freshness');
const launchWarmup = require('./lib/launch-warmup');
const checkoutFleet = require('./lib/checkout-fleet');
const launchIsolationInventory = require('./lib/launch-isolation-inventory');
const bindPolicy = require('./lib/bind-policy');
const wrapRunRegistry = require('./lib/wrap-run-registry');
const evalAudit = require('./lib/eval-audit');
const pidfile = require('./lib/pidfile');
const sidecar = require('./lib/sidecar');
const openclawHtml = require('./lib/openclaw-html');
const { watchUpstream, relayResponse } = require('./lib/http-settle');
const tunnelMonitor = require('./lib/tunnel-monitor');
const net = require('node:net');
const dns = require('node:dns');
const httpsSetup = require('./lib/https-setup');
const remoteCaInstaller = require('./lib/remote-ca-installer');
const hostInventory = require('./lib/host-inventory');
const caddy = require('./lib/caddy');
const caddyDrift = require('./lib/caddy-drift');
const setupCredential = require('./lib/setup-credential');
const adminCredential = require('./lib/admin-credential');
const ttydWatcher = require('./lib/ttyd-watcher');
const ttydAttach = require('./lib/ttyd-attach');
const ttydBind = require('./lib/ttyd-bind');
const engineErrorMonitor = require('./lib/engine-error-monitor');
const medusaWake = require('./lib/medusa-wake');
const deliveryDisposition = require('./lib/medusa-delivery-disposition');
const launchUnready = require('./lib/launch-unready');
const workloadNudge = require('./lib/workload-nudge');
const checkWatch = require('./lib/check-watch');
// #2885 (#2838 Slice 3): one daemon instance for this process, same factory-
// instantiated-once-at-require pattern as activityObserver above.
const lifecycleHandoffDaemon = require('./lib/lifecycle-handoff-daemon').createLifecycleHandoffDaemon();
const usageWindows = require('./lib/usage-windows');
const authIdentity = require('./lib/auth-identity');
const authSession = require('./lib/auth-session');
const authGate = require('./lib/auth-gate');
const viewSession = require('./lib/view-session');
const requestBoundary = require('./lib/request-boundary');
const gateFallback = require('./lib/gate-fallback');
const ingressDoor = require('./lib/ingress-door');
const recoveryCodes = require('./lib/recovery-codes');
const openInstallToken = require('./lib/open-install-token');
const passwordHashing = require('./lib/password');
const sessionOwnership = require('./lib/session-ownership');
const tailscaleIngress = require('./lib/tailscale-ingress');
const planDocs = require('./lib/plan-docs');
const scorecardCache = require('./lib/scorecard-cache');
const scorecardWiring = require('./lib/tc-docs-scorecard-merge-wiring');
const strandedWraps = require('./lib/stranded-wraps');
const strandedCheck = require('./lib/stranded-check');
const serviceToken = require('./lib/service-token');
const medusa = require('./lib/medusa');
const medusaDrift = require('./lib/medusa-drift');
const controlState = require('./lib/control-state');
const controlApi = require('./lib/control-api');
const controlGate = require('./lib/control-gate');
const mergeQueueApi = require('./lib/merge-queue-api');
const { resolveControlCaller, isOperatorShaped } = require('./lib/control-auth');
const medusaExchanges = require('./lib/medusa-exchanges');
const medusaWatchdog = require('./lib/medusa-watchdog');
const medusaSend = require('./lib/medusa-send');
const medusaRegistry = require('./lib/medusa-registry');
const launchAgentScan = require('./lib/launchagent-scan');

// v6 Stage 1 (BRIDGE-2, Car V60-T1-W2-ROUTES, Charter A512): the first live
// HTTP wiring for the v6 library modules each landed schema-and-library-only
// in their own car (#1149/#2977/#2978 via PR #3008, #2118/#2980 via PR
// #3009). Architect Ruling A547-W2-ROUTES-REAL-MODULE-CONTRACT-RECONCILED
// superseded an earlier ruling (A545) whose endpoint names and status-code
// taxonomy did not match these modules' real, merged exports — this wiring
// binds the real function names and the real {ok, code} strings instead.
const v3Validator = require('./lib/v6/sprint-report-validator-v3');
const c1 = require('./lib/v6/c1-logical-projects');
const e5 = require('./lib/v6/e5-kaizen-ledger');
const e5Pings = require('./lib/v6/e5-kaizen-pings');
const authorityService = require('./lib/v6/authority-service');
const mergeRoleGuard = require('./lib/merge-role-guard');
const transitionLedger = require('./lib/v6/transition-ledger');
const incidentRegistry = require('./lib/v6/incident-registry');
const b2 = require('./lib/v6/b2-conversation-layer');
const b4 = require('./lib/v6/b4-telemetry-header');
const c2 = require('./lib/v6/c2-fleet-templates');
const fleetSpec = require('./lib/v6/fleet-template-spec');
const d1 = require('./lib/v6/d1-model-attestation');
const e1 = require('./lib/v6/e1-doc-planes-context-compiler');
const g3 = require('./lib/v6/g3-medusa-isolation');
const h1 = require('./lib/v6/h1-branding-policy');
const e1Charters = require('./lib/v6/e1-project-charter-lifecycle');
const e4Reports = require('./lib/v6/e4-rich-report-presentation');
const e6aReports = require('./lib/v6/e6a-report-search-indexer');
const g1Github = require('./lib/v6/g1-github-integration');
const a2bRecovery = require('./lib/v6/a2b-self-healing-remediator');
const a3Profiles = require('./lib/v6/a3-operating-profiles');
const c4d2Failover = require('./lib/v6/c4-d2-failover-and-quota-placement');
const c3Waves = require('./lib/v6/c3-wave-scheduler');
const d3Openweight = require('./lib/v6/d3-openweight-qualification');
const b3Settings = require('./lib/v6/b3-settings-assistant');
const e6bAsk = require('./lib/v6/e6b-report-narrative-synthesizer');
const f1Kb = require('./lib/v6/f1-knowledge-base');
const helpIndex = require('./lib/help-index');
const helpRoutes = require('./lib/routes/help');
const f2Parity = require('./lib/v6/f2-code-doc-parity');
const f3Support = require('./lib/v6/f3-support-diagnostic-scrubber');
const h2Walkthroughs = require('./lib/v6/h2-educational-walkthroughs');
const e3bWhatIf = require('./lib/v6/e3b-whatif-simulator');
const g2bProviders = require('./lib/v6/g2b-provider-adapters');
const g4Advisor = require('./lib/v6/g4-external-advisor');
const medusaV2 = require('./lib/v6/medusa-v2-compact-sync');
const a1Iso = require('./lib/v6/a1-iso-host-sandboxing');
const productManual = require('./lib/product-manual');
const providerContract = require('./lib/providers/contract');
const transcript = require('./lib/transcript');
const v6Crypto = require('node:crypto');

const log = createLogger('server');
const boundary = requestBoundary.createBoundary(log);

// The body-size constants, the route table and the response, body and query
// helpers live in the kernel every route module shares (#2248).
const { route, matchRoute, _routePatterns, jsonResponse, errorResponse, parseBody, reqUrl, parseQuery, MAX_BODY_SIZE, MESSAGE_BODY_LIMIT_BYTES } = require('./lib/routes/_kernel');

// The caller-identity helpers several families share (the project a verified
// launch acts for, the operator proofs) live in their own module. The proofs
// still call three gate helpers defined further down this file, so they are
// bound once here; function declarations hoist, so the three are already
// defined when this line runs.
const callers = require('./lib/routes/_callers');
callers._bind({ _gateIdentity, _isSameOriginClear, _isSameOriginRead, _refuseDuringFallback });
const { _callerProjectId, _operatorProofOf, _requireOperatorPageRead, _requireOperatorWrite, _requireOperatorWriteExcludingLaunchBinding, coordinatorGateRefused, _hasDelegatedLifecycleAuthority } = callers;
const fleetProvisioner = require('./lib/fleet-provisioner');
const fleetSuccession = require('./lib/fleet-succession');

// The OpenClaw connection, tunnel and approval routes live in their own module
// with the proxy helpers the request and upgrade dispatchers below still call;
// the two header builders stay on this file's export surface under their names.
const openclawRoutes = require('./lib/routes/openclaw');
const { resolveOpenclawPort, resolveOpenclawPortDirect, _stripFrameBlockers, _openclawProxyHeaders, _openclawWsRequestLines, proxyToOpenclaw } = openclawRoutes;

// The setup wizard's routes live in their own module with the two test seams
// (the restart scheduler and the ingress-cutover spawner) only that family
// reads; the seam setters stay on this file's export surface under their names.
const setupRoutes = require('./lib/routes/setup');
const { _setRestartScheduler, _setCutoverSpawner } = setupRoutes;

// The global config routes live in their own module; boot reads the fixed
// prior-use answer through it, and its test seam stays on this file's export
// surface under its name.
const configRoutes = require('./lib/routes/config');
const projectsRoutes = require('./lib/routes/projects');
const { _installPriorUse, _setInstallPriorUse } = configRoutes;

// The tc routes live in their own module; the request dispatcher reads the
// admission fields for its log line and records the awareness receipt through
// it, and the operator bridge's lane reader takes the lane composition from it.
const tcRoutes = require('./lib/routes/tc');
const { _admittedAs, recordTcAwareness, _composedLane } = tcRoutes;

// Methods that can change server state, and so must not be accepted from a page
// on another site. GET/HEAD are excluded because they are the ones a browser
// issues while merely navigating; any route that mutates behind a GET is a bug
// in that route, not something to paper over here.
const CSRF_UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Load config, or `null` if it cannot be read. Both Host-guard callers fail
 * closed on `null` rather than letting a corrupt config throw out of a request.
 * @returns {object|null}
 */
function _loadConfigOrNull() {
  try { return store.config.load(); } catch { return null; }
}

let _gateConfigCache = null;

/**
 * Config for the auth gate, cached on the config file's mtime and size.
 *
 * `store.config.load()` is an `existsSync` + `readFileSync` + `JSON.parse` with
 * no cache of its own. The gate asks for config on **every request of a gated
 * install** — every static asset, every dashboard poll — so an uncached read
 * puts synchronous disk I/O and a JSON parse on the event loop of the server
 * this chunk moved to async scrypt specifically to keep responsive.
 *
 * Keyed on `mtimeMs` + `size` rather than on a TTL, which is what preserves the
 * property the un-cached version was written for: an operator locked out by a
 * misconfigured gate recovers by setting `authEnabled: false`, and that edit
 * changes both, so it takes effect on the very next request. A `stat` is one
 * syscall against a read-plus-parse. Same construction as `_servedHostsCache`
 * a few lines below, which exists because an uncached per-request read of this
 * kind was already a problem here once.
 *
 * **THIS THUNK THROWS, and that is the contract.** `_loadConfigOrNull` turns
 * every failure into `null`, which is the right answer for the Host guard and
 * the wrong one here: `authGate.resolveGateState` answers a READ FAILURE with
 * `unreadable`, which enforces, and a successful read of nothing with `open`.
 * Routing the gate through the null-swallowing loader would make the enforcing
 * branch unreachable — a corrupt `config.json` would read as "not enforcing",
 * cached on mtime+size and re-served, which is an authentication bypass for as
 * long as the file stays unreadable.
 *
 * A failed `stat` throws too, including ENOENT — so a MISSING `config.json`
 * enforces as well. `store.config.load()`'s answer there is `DEFAULT_CONFIG`,
 * whose `authEnabled` is false: honouring it would mean deleting one file
 * silently un-gates the install, which is the same bypass reached by a
 * different route. `store.init()` writes the file at boot, so no running install
 * is without one, and `authEnabled: false` in a file that IS readable remains
 * the recovery lever — outside caddy mode's ungated-remote-Caddyfile case, which
 * `_gateIngress` and `authGate.resolveGateState` own.
 *
 * Nothing is cached on the failure path, so recovery takes effect on the next
 * request rather than being pinned by a cached verdict.
 *
 * @returns {object} The loaded config
 * @throws {Error} If the config file cannot be read or parsed
 */
function _gateConfig() {
  const st = fs.statSync(store._getConfigPath());
  const key = `${st.mtimeMs}:${st.size}`;
  if (_gateConfigCache && _gateConfigCache.key === key) return _gateConfigCache.value;
  const value = store.config.load();
  _gateConfigCache = { key, value };
  return value;
}

let _gateIngressCache = null;
let _gateIngressLogged = null;

/**
 * How long an answer Caddy could not give ("unread") is reused before
 * `caddy adapt` is asked again. Every other answer lasts until the file changes.
 */
const GATE_INGRESS_UNREAD_RETRY_MS = 30000;

/**
 * The Caddyfile on disk, described as a door, for the auth gate — cached on the
 * file's mtime and size like {@link _gateConfig}.
 *
 * Asked only in caddy mode with `authEnabled` off
 * (`authGate.resolveGateState`): the opt-out opens the install only while this
 * says the file is not a door — what counts as one is `lib/ingress-door.js`'s
 * to say. An edit to the file changes the key, so it takes effect on the next
 * request.
 *
 * A file MISSING at the `stat` answers "no door" — Caddy has nothing to serve.
 * Any OTHER failure throws, which the gate answers with `unreadable` — including
 * a file that was there for the `stat` and gone for the read. That one must not
 * be answered as "missing": the answer would be cached under the key of the file
 * that was just `stat`ed.
 *
 * The description runs `caddy adapt` over the text, synchronously, once per
 * change of the file. The same trade `_gateFallback` makes: an asynchronous
 * check needs a "not yet known" answer, which must count as a door anyway, so
 * the opt-out would stay closed until it landed. Bounded by `caddy-drift`'s
 * adapt timeout. When Caddy cannot read the file the answer is a door; that one
 * is re-asked every {@link GATE_INGRESS_UNREAD_RETRY_MS}, so a passing timeout or
 * a `caddy` briefly missing from PATH does not keep the login on until someone
 * edits the Caddyfile. Each distinct answer is logged once, not per request.
 *
 * @returns {{ ungatedRemoteSite: boolean, unguardedLocalSite: boolean }}
 * @throws {Error} If the Caddyfile exists but cannot be read
 */
function _gateIngress() {
  const file = caddy.getCaddyfilePath();
  let st;
  try {
    st = fs.statSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return ingressDoor.describeIngressContent(null);
    throw err;
  }
  const key = `${file}:${st.mtimeMs}:${st.size}`;
  const now = Date.now();
  if (_gateIngressCache && _gateIngressCache.key === key
      && (_gateIngressCache.value.source !== 'unread' || now < _gateIngressCache.retryAt)) {
    return _gateIngressCache.value;
  }
  const value = ingressDoor.describeIngressContent(fs.readFileSync(file, 'utf8'));
  _gateIngressCache = { key, value, retryAt: now + GATE_INGRESS_UNREAD_RETRY_MS };
  const logged = `${key}|${value.source}|${value.reason}|${value.ungatedRemoteSite}|${value.unguardedLocalSite}`;
  if (_gateIngressLogged === logged) return value;
  _gateIngressLogged = logged;
  if (value.source === 'unread') {
    log.warn('caddy adapt could not read the Caddyfile, so authEnabled: false does NOT open TangleClaw\'s login '
      + 'in caddy mode. Make caddy reachable on TangleClaw\'s PATH, or turn authEnabled back on.',
    { caddyfile: file, reason: value.reason });
  } else if (value.source === 'import') {
    log.warn('The Caddyfile imports another file, whose edits the gate would not notice, so authEnabled: false '
      + 'does NOT open TangleClaw\'s login in caddy mode. Inline the import, or turn authEnabled back on.',
    { caddyfile: file, reason: value.reason });
  } else if (value.ungatedRemoteSite) {
    log.warn('The Caddyfile serves a remote site that forwards a request before any basic_auth, so '
      + 'authEnabled: false does NOT open TangleClaw\'s login in caddy mode. Re-run the cutover with only a '
      + 'localhost site, or turn authEnabled back on.', { caddyfile: file });
  } else if (value.unguardedLocalSite) {
    // Whether it closes the opt-out depends on whether accounts exist, which the
    // gate decides per request.
    log.warn('The Caddyfile has a localhost site with no basic_auth and no peer guard, so other machines '
      + 'asking for localhost reach it. On an install with accounts, authEnabled: false does NOT open '
      + 'TangleClaw\'s login. Run node scripts/guard-ungated-sites.js.', { caddyfile: file });
  }
  return value;
}

/**
 * Gather the facts `lib/setup-credential.js` decides from, for one config.
 *
 * The single place the three consumers — `GET /api/setup/ingress-state`,
 * `POST /api/setup/complete` and the Skip path of `PATCH /api/config` — turn a
 * config into those facts, so a fact added later reaches all three. The one
 * input that differs between them is passed, named: whether the calling route
 * supplies a login by adopting a Caddy config.
 *
 * The Caddyfile is described only in caddy mode, where Caddy is the front door.
 * A description that throws is passed as `null`, which the decision reads as a
 * door it cannot see and refuses the choice of no login for.
 *
 * @param {object} config - Config as it will be saved, with any credential this
 *   request supplies already applied.
 * @param {{ adoptionSupplies: boolean, optOut: boolean }} route - What the
 *   calling route contributes: whether it adopts a Caddy login, and whether the
 *   request carries the choice of no login.
 * @returns {ReturnType<typeof setupCredential.decideCredential>}
 */
function _decideSetupCredential(config, route) {
  const inCaddyMode = config.ingressMode === 'caddy';
  let door = null;
  let caddyLoginInForce = false;
  if (inCaddyMode) {
    try {
      door = _gateIngress();
    } catch (err) {
      log.warn('Setup could not read the Caddyfile, so the choice of no login is not offered',
        { error: err.message });
    }
    const classified = caddy.classifyIngressState();
    if (classified.state === 'unreadable') {
      // Not knowing is its own answer, not "a login is in force": that would tell
      // the operator a login already asks, beside the form asking them for one.
      // A door that cannot be read withholds the choice of no login just the same
      // (`DOOR_UNREAD`), and says why truthfully.
      door = null;
    } else {
      caddyLoginInForce = classified.users.length > 0;
    }
  }
  return setupCredential.decideCredential({
    loginInHand: config.authEnabled === true,
    adoptionSupplies: route.adoptionSupplies === true,
    caddyLoginInForce,
    bindWide: bindPolicy.describeBindState(config).wide,
    ingressMode: config.ingressMode || null,
    door,
    optOut: route.optOut === true
  });
}

let _gateFallbackCache = null;
let _gateFallbackReadFailure = null;

/**
 * Whether the operator's fallback marker is honoured for a connection on this
 * socket's listener — `lib/gate-fallback.js#decideFallback` over facts gathered
 * here, for `authGate.resolveGateState`.
 *
 * The marker is `stat`ed on every call, which is the only per-request cost: the
 * gate asks this only while its state would enforce, and with no marker the
 * answer is immediate. The rest — the listener, the config's ingress mode, the
 * Caddyfile's text and `caddy adapt` over it — is cached on everything it reads
 * (the marker's mtime, the listener address and port, the ingress mode, the
 * Caddyfile's mtime and size), so an edit to any of them is weighed on the next
 * request. A Caddyfile that imports another file is refused by the decision
 * itself, because an edit there would change none of those.
 *
 * `caddy adapt` runs synchronously, once per change of those facts and only
 * while a marker exists. A deliberate trade: an asynchronous check needs a
 * "not yet known" answer, which must enforce, so the operator recovering a broken
 * login would meet the login they are recovering from until it lands. One
 * subprocess on a recovery path is cheaper than that, and it is bounded by
 * `caddy-drift`'s adapt timeout.
 *
 * The listener is read from the server that is bound, not from config: what
 * decides who can reach TangleClaw is the address actually bound.
 *
 * A marker or Caddyfile that exists but cannot be `stat`ed or read answers "not
 * honoured" — logged once per distinct failure, not per request — and the end of
 * an honoured fallback is logged when its marker goes, so the log shows both
 * edges of a stand-down.
 *
 * @param {net.Server|null|undefined} server - The listener the question is
 *   asked of: a request's own, or the bound server when no request exists.
 * @returns {{ honoured: boolean, reason: string|null }}
 */
function _gateFallbackForListener(server) {
  const refuseOnce = (what, err) => {
    const failure = `${what}:${err.code || err.message}`;
    if (_gateFallbackReadFailure !== failure) {
      _gateFallbackReadFailure = failure;
      log.error(`Fallback check could not read the ${what}, so the login still enforces`, { error: err.message });
    }
    return { honoured: false, reason: `the ${what} could not be read (${err.code || err.message})` };
  };
  let markerStat;
  try {
    markerStat = fs.statSync(gateFallback.markerPath());
  } catch (err) {
    if (err.code !== 'ENOENT') return refuseOnce('fallback marker', err);
    if (_gateFallbackCache && _gateFallbackCache.value.honoured) {
      log.warn('Fallback marker removed: TangleClaw\'s login enforces again.');
    }
    _gateFallbackCache = null;
    _gateFallbackReadFailure = null;
    return { honoured: false, reason: null };
  }
  const bound = server && typeof server.address === 'function' ? server.address() : null;
  const listenerAddress = bound && typeof bound === 'object' ? bound.address : null;
  const upstreamPort = bound && typeof bound === 'object' ? bound.port : null;
  let ingressMode = null;
  try {
    ingressMode = _gateConfig().ingressMode || null;
  } catch (err) { // prawduct:allow prawduct/broad-except -- an unreadable config is a fact decideFallback weighs (null refuses a Caddyfile-less fallback); resolveGateState already logs the read failure
    ingressMode = null;
  }
  const caddyfile = caddy.getCaddyfilePath();
  let caddyStat = null;
  try {
    caddyStat = fs.statSync(caddyfile);
  } catch (err) {
    if (err.code !== 'ENOENT') return refuseOnce('Caddyfile', err);
  }
  const key = [
    markerStat.mtimeMs, listenerAddress, upstreamPort, ingressMode,
    caddyStat ? `${caddyStat.mtimeMs}:${caddyStat.size}` : 'absent'
  ].join('|');
  if (_gateFallbackCache && _gateFallbackCache.key === key) return _gateFallbackCache.value;
  let caddyfileContent = null;
  if (caddyStat) {
    try {
      caddyfileContent = fs.readFileSync(caddyfile, 'utf8');
    } catch (err) {
      return refuseOnce('Caddyfile', err);
    }
  }
  _gateFallbackReadFailure = null;
  const value = gateFallback.decideFallback({
    markerPresent: true,
    listenerAddress,
    upstreamPort,
    caddyfileExists: caddyStat !== null,
    caddyfileContent,
    adapted: caddyStat ? caddyDrift.adaptCaddyfile(caddyfile) : null,
    ingressMode
  });
  // Once per change of the facts, not per request.
  if (value.honoured) {
    log.warn('Fallback marker honoured: TangleClaw\'s login is STOOD DOWN behind Caddy\'s gate. '
      + 'Run node scripts/gate-fallback.js --undo once the login works again.', { marker: gateFallback.markerPath() });
  } else {
    log.error('Fallback marker present but NOT honoured, so the login still enforces',
      { reason: value.reason, marker: gateFallback.markerPath() });
  }
  _gateFallbackCache = { key, value };
  return value;
}

/**
 * {@link _gateFallbackForListener} for a request, asked of the listener that
 * request arrived on.
 * @param {net.Socket|null|undefined} socket - The request's socket.
 * @returns {{ honoured: boolean, reason: string|null }}
 */
function _gateFallback(socket) {
  return _gateFallbackForListener(socket && socket.server);
}

/**
 * The login gate's state as a request on `server` would find it, for a caller
 * that has no request: a launch deciding whether advisory recovery is the
 * default (`lib/recovery-default.js`).
 *
 * The same four inputs `handleRequest` passes, with the fallback asked of the
 * bound listener itself. A launch is not always inside a request, and a
 * request's socket would say nothing a launch can rely on once it is gone.
 * @param {net.Server} server - The bound listener
 * @returns {() => string} A probe returning a member of `authGate.GATE_STATES`
 */
function _recoveryGateProbeFor(server) {
  return () => authGate.resolveGateState(_gateConfig, store.authSessions, _gateIngress,
    () => _gateFallbackForListener(server));
}

let _servedHostsCache = null;

/**
 * The served-name allowlist, or an empty set if it cannot be computed.
 *
 * **Cached, because computing it reads and X.509-parses the certificate.** This
 * runs on every guarded write and every WebSocket upgrade, and an uncached
 * version did a synchronous file read plus a certificate parse per request —
 * and, on an install with no certificate yet, emitted a warning about
 * regeneration on each one, loudest during the setup wizard, about an operation
 * the request path is not performing. Caching removes the per-request cost and
 * reduces that warning to once per change of state, which is what it was
 * written to report.
 *
 * The key is every input the answer depends on: the two configured names, the
 * machine's hostname, and the certificate's own mtime and size.
 *
 * The certificate term is the load-bearing one. `POST /api/setup/generate-cert`
 * accepts a host list that lands in no config field, so the cert is those names'
 * only record — key on the config alone and a freshly added SAN never enters the
 * allowlist for the life of the process, producing exactly the "loads over a
 * valid certificate, serves reads, refuses every write, kills every terminal
 * upgrade" failure this list exists to prevent. A test rewrites the cert between
 * two guarded requests to hold that.
 *
 * `os.hostname()` is in the key because both `certHostUnion` and
 * `servedHostAllowlist` derive names from it; without it a machine renamed
 * mid-run keeps answering to its old `.local` name until something else moves.
 *
 * The observed overlay name is in the key for the same reason (#1905): with no
 * `caddyTailnetHost` configured it is the tailnet name the list carries, and
 * certificate generation refreshes it.
 *
 * An unreadable or malformed cert must not take a request down with it, so
 * failure yields an empty set: names all refused, while an IP-literal `Host`
 * still passes inside `_hostIsAllowed` on reasoning that does not consult this
 * list at all.
 *
 * @param {object} config - Loaded config.
 * @returns {Set<string>}
 */
function _servedHostsOrEmpty(config) {
  let certStamp = 'none';
  try {
    const st = fs.statSync(path.join(httpsSetup.getCertsDir(), 'cert.pem'));
    certStamp = `${st.mtimeMs}:${st.size}`;
  } catch { /* no cert yet — a real state, and a stable cache key for it */ }

  const key = `${config.publicDomain || ''}|${config.caddyTailnetHost || ''}`
    + `|${hostInventory.observeOverlayDns().host || ''}|${os.hostname()}|${certStamp}`;
  if (_servedHostsCache && _servedHostsCache.key === key) return _servedHostsCache.value;

  let value;
  try {
    value = httpsSetup.servedHostAllowlist(config);
  } catch (err) {
    log.warn('Could not compute the served-host allowlist; refusing named hosts', {
      error: err.message
    });
    value = new Set();
  }
  _servedHostsCache = { key, value };
  return value;
}

/**
 * Is this a first-run setup request the Host allowlist genuinely cannot cover?
 *
 * Setup is what *configures* `publicDomain` / `caddyTailnetHost`, so on an
 * install a remote operator can actually reach, first run is the one moment the
 * allowlist cannot contain the address they arrived by — the `Host` header is
 * how the install learns it, and the wizard names that address back so the
 * operator knows where the gate will appear.
 *
 * **Bounded on three axes, and the third is the one that matters.** An earlier
 * version stopped at "a setup route, before `setupComplete`", reasoning that a
 * fresh install is unprotected anyway. That reasoning was wrong: the default
 * config is `bindAllInterfaces: false` with `ingressMode: 'direct'`, so the
 * default install binds loopback only and **no remote operator can reach the
 * wizard at all**. On that population the exemption protected no real flow, and
 * the only request that could arrive at a setup route under an unserved `Host`
 * was the rebound one — handing back exactly the attack this guard closes, on
 * the route that sets the admin credential.
 *
 * So the carve-out applies only where the flow it exists for is possible: the
 * socket is actually wide. A loopback-only install gets no exemption, because it
 * has no remote first run to protect — and neither does caddy mode, which reads
 * like a second qualifier and is not (see the reasoning at the return below).
 *
 * @param {string} pathname - Request path.
 * @param {object|null} config - Loaded config, or `null` when it could not be
 *   read. `null` denies the exemption — it is never re-read here, because the
 *   caller loads it once and shares it with the allowlist check.
 * @returns {boolean}
 */
function _setupRouteNeedingHostExemption(pathname, config) {
  // `/api/config` is here because the wizard has TWO terminators: Finish posts
  // `/api/setup/complete`, and Skip sends `PATCH /api/config { setupComplete:
  // true }` (ADR 0009 point 2). Guarding one and not the other is the
  // half-swept-family defect this repo keeps re-learning — remote Skip would
  // 403 while remote Finish worked.
  //
  // Including a general settings route looks wide until you note WHERE this can
  // apply: an install that is pre-setup and remotely reachable has no credential
  // and no gate, so anyone who can reach it can already PATCH config directly.
  // Rebinding buys an attacker nothing there that direct access does not. That
  // is precisely why the three-axis form is safe and the two-axis one was not.
  const isSetupSurface = pathname.startsWith('/api/setup/') || pathname === '/api/config';
  if (!isSetupSurface) return false;
  // A config that could not be read is not a reason to open the carve-out.
  if (!config || config.setupComplete !== false) return false;
  // Is this socket reachable from another machine at all? If not, there is no
  // remote first run, and the only request that can arrive here under an
  // unserved Host is the rebound one.
  //
  // Caddy mode is deliberately NOT a second way to qualify, though it looks like
  // one. `bindPolicy` refuses the wide opt-in in caddy mode, so the listener is
  // loopback-only there too — Caddy holds the gate in front of it. A remote
  // operator therefore reaches the wizard THROUGH Caddy, under the site name
  // Caddy serves, which this allowlist already contains; while a rebound page
  // reaches 127.0.0.1 directly, without traversing Caddy at all. Adding caddy
  // mode would have exempted only the attack — the same defect as keying on
  // `setupComplete` alone, in the other arm.
  return bindPolicy.describeBindState(config).wide === true;
}

/**
 * Is `Host` a name this install actually serves?
 *
 * The cross-site guards ask the request to vouch for itself: `Sec-Fetch-Site`
 * is what the browser computed from the page's own origin, and the upgrade
 * guard compares `Origin` to the request's own `Host`. Both are satisfied by an
 * attacker who controls DNS — `evil.example` pointed at `127.0.0.1` is
 * `same-origin` as far as the browser knows, and reaches the ungated loopback
 * listener. This is the independent check (#864).
 *
 * Parsed via `URL`, never split on `':'`: a bracketed IPv6 `Host`
 * (`[fd7a:115c::1]:3102`) splits into `'['`, and Tailscale gives every node an
 * `fd7a:115c::/48` address, so splitting would refuse a normal way to reach
 * this product. Same reasoning as `_isSameOriginUpgrade`.
 *
 * A missing `Host` is refused: HTTP/1.1 requires it, and the callers only
 * consult this for state-changing requests and upgrades.
 *
 * @param {string|undefined} host - The `Host` header.
 * @param {Set<string>} [allowlist] - Override (tests); defaults to the live config.
 * @returns {boolean}
 */
function _hostIsAllowed(host, allowlist) {
  if (!host) return false;
  let name;
  try {
    name = new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  // `URL` keeps IPv6 literals bracketed; unwrap before testing either branch.
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  // A fully qualified `host.tailnet.ts.net.` names the same host as the
  // undotted form the allowlist stores (#1905).
  name = name.replace(/\.+$/, '');

  // An IP literal is always allowed, and this is the whole shape of the attack.
  // Rebinding needs a NAME: the trick is to make a name the browser already
  // trusts resolve somewhere else, and `Host` then carries that name. There is
  // no DNS step for a literal — a request that reaches us same-origin as
  // `192.168.1.50` or `[fd7a:115c::1]` means the browser really is talking to
  // that address. A page hosted at a DIFFERENT address posting here yields
  // `Origin` ≠ `Host`, which the two guards above already refuse.
  //
  // This also keeps the allowlist free of the machine's own interface
  // addresses, which would otherwise have to be enumerated and would change
  // with the network — a Tailscale node's `fd7a:115c::/48` address is a normal
  // way to reach this product and appears in no config field.
  if (net.isIP(name)) return true;

  const allowed = allowlist || httpsSetup.servedHostAllowlist(store.config.load());
  return allowed.has(name);
}
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

let PUBLIC_DIR = path.join(__dirname, 'public');

/**
 * Test-only override of `PUBLIC_DIR` — the route-level #1368 degradation
 * tests need a real server to serve a BROKEN `public/` without touching the
 * repo's own, which every other test file's server shares.
 * @param {string|null} dir - Pass `null` to restore the real `public/`.
 */
function _setPublicDir(dir) {
  PUBLIC_DIR = dir || path.join(__dirname, 'public');
}

/**
 * Whether the static UI assets this install serves are present on disk
 * (#1368). A missing `public/index.html` means the install directory was
 * moved or renamed while the server kept running on the old path — every
 * UI route then 404s though the API stays up.
 * @param {string} [publicDir=PUBLIC_DIR]
 * @returns {boolean}
 */
function _checkPublicAssets(publicDir = PUBLIC_DIR) {
  const indexPath = path.join(publicDir, 'index.html');
  try {
    if (!fs.statSync(publicDir).isDirectory()) return false;
    if (!fs.statSync(indexPath).isFile()) return false;
    fs.accessSync(indexPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ask the durable HOLD/STOP gate (#1861) immediately before a governed
 * mutation, and answer its refusal if there is one.
 * @param {http.ServerResponse} res
 * @param {{surface: string, subject: object}} args - For `control-gate#checkMutation`
 * @returns {boolean} True when the request was refused and answered
 */
function controlRefused(res, args) {
  const refusal = controlGate.checkMutation(args);
  if (!refusal) return false;
  errorResponse(res, refusal.status, refusal.message, refusal.code, refusal.details);
  return true;
}

/**
 * The job subject for a project named in a route, with no admitted assignment
 * yet: the project's current assignment decides.
 * @param {string} projectName - Project name from the path
 * @returns {object|null} The subject, or null when the project does not exist
 */
function controlJobSubject(projectName) {
  const project = store.projects.getByName(projectName);
  return project ? { kind: 'job', projectId: project.id, assignmentId: null } : null;
}

// ── Static File Serving ──

/**
 * Read a file below `public/`. A read that fails names the file, which Node's
 * own error does not always do (a folder in a file's place gives no path), so
 * the log can say which one it was.
 * @param {string} filePath - Absolute path below `PUBLIC_DIR`
 * @param {string} [encoding] - As for `fs.readFileSync`
 * @returns {Buffer|string}
 * @throws {Error} With `code` and `publicFile`, the path below `public/`
 */
function _readPublicFile(filePath, encoding) {
  try {
    return fs.readFileSync(filePath, encoding);
  } catch (err) {
    const publicFile = path.relative(PUBLIC_DIR, filePath);
    throw Object.assign(new Error(`public/${publicFile} could not be read (${err.code})`, { cause: err }),
      { code: err.code, publicFile });
  }
}

/**
 * Serve a static file from the public directory.
 * @param {http.ServerResponse} res
 * @param {string} pathname - URL path
 * @returns {boolean} - Whether a file was served
 */
function serveStatic(res, pathname) {
  let filePath = path.join(PUBLIC_DIR, pathname);

  // Prevent path traversal
  if (!filePath.startsWith(PUBLIC_DIR)) {
    errorResponse(res, 403, 'Forbidden', 'FORBIDDEN');
    return true;
  }

  // Default to index.html
  if (pathname === '/' || pathname === '') {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return false;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = CONTENT_TYPES[ext] || 'application/octet-stream';
  const content = _readPublicFile(filePath);

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.length,
    'Cache-Control': 'no-cache'
  });
  res.end(content);
  return true;
}

// The login document, read once. Memoised because it is served on the refusal
// path of every unauthenticated request — a brute-force attempt would otherwise
// be a synchronous disk read per attempt on the event loop.
//
// Memoising a file this server also ships means an edit needs a restart to take
// effect. That is the same contract every other module in this process has
// (nothing here is hot-reloaded) and it is the safer half of the trade: the
// alternative re-reads a file on the one path an attacker controls the rate of.
const _authPageHtml = new Map();

// What a signed-out person sees if a page file is missing from the install.
// Plain and self-contained for the reason argued at `_serveAuthPage`.
const _AUTH_PAGE_FALLBACKS = {
  'login.html': '<!DOCTYPE html><meta charset="utf-8"><title>Sign in</title>'
    + '<p>TangleClaw needs you to sign in, but its login page is missing from '
    + 'this install. Post a username and password to <code>/api/auth/login</code>, '
    + 'or run <code>node scripts/reset-admin.js --store --user &lt;name&gt;</code> '
    + 'at a terminal on this machine.</p>',
  'account-setup.html': '<!DOCTYPE html><meta charset="utf-8"><title>Create an account</title>'
    + '<p>TangleClaw needs an account before anyone can sign in, but its account '
    + 'page is missing from this install. Post a username and password to '
    + '<code>/api/auth/set-password</code>, or run '
    + '<code>node scripts/reset-admin.js --store --user &lt;name&gt;</code> '
    + 'at a terminal on this machine.</p>',
  'recover.html': '<!DOCTYPE html><meta charset="utf-8"><title>Use a recovery code</title>'
    + '<p>TangleClaw\'s recovery page is missing from this install. Post a recovery code '
    + 'and a new password to <code>/api/auth/recover</code>, or run '
    + '<code>node scripts/reset-admin.js --store --user &lt;name&gt;</code> '
    + 'at a terminal on this machine.</p>'
};

/**
 * Serve the login page.
 *
 * @param {http.ServerResponse} res
 * @param {number} status - 200 for a direct visit, 401 for a refusal
 * @returns {void}
 */
function _serveLoginPage(res, status) {
  _serveAuthPage(res, status, 'login.html');
}

/**
 * Serve one of the self-contained pages a signed-out person needs: the login
 * page, or the page that creates an install's first account.
 *
 * Falls back to a minimal inline document if the file cannot be read. That
 * fallback is not politeness: this is what a locked-out operator is looking at,
 * and answering a partial deployment with a stack trace or an empty 500 would
 * leave them with no way to tell "I typed the wrong address" from "the door is
 * broken".
 *
 * @param {http.ServerResponse} res
 * @param {number} status - 200 for a direct visit, 401 for a refusal
 * @param {'login.html'|'account-setup.html'|'recover.html'} file - The page under `public/`
 * @returns {void}
 */
function _serveAuthPage(res, status, file) {
  let body = _authPageHtml.get(file);
  if (body === undefined) {
    try {
      body = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
      // Memoised ONLY on success. Caching the fallback would freeze a transient
      // read failure — a half-finished self-update, a momentary EMFILE — into
      // the page for the rest of the process's life, and the operator would be
      // looking at the degraded document long after the file came back. The
      // failure path re-reads, which is the one path where the extra syscall is
      // worth more than the saving.
      _authPageHtml.set(file, body);
    } catch (err) {
      log.error('Auth page could not be read', { file, error: err.message });
      body = _AUTH_PAGE_FALLBACKS[file];
    }
  }
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    // Never cached, by any cache, at any layer. A login page held in a shared
    // cache is served to the next person to ask, and a login page held in the
    // browser's is served back to someone who has since signed in.
    'Cache-Control': 'no-store, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    // Each page is entirely self-contained, so it can afford the tightest
    // policy this server writes: its own inline style and script, and nothing
    // else — no image, no font, no connect target beyond same-origin for its
    // POST, and no frame ancestor, so it cannot be framed for clickjacking.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; "
      + "script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; "
      + "base-uri 'none'; frame-ancestors 'none'"
  });
  res.end(body);
}

/**
 * Send a complete HTML document.
 * @param {http.ServerResponse} res
 * @param {number} status - HTTP status code
 * @param {string} html - The document
 */
function htmlResponse(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    // The page is session-authored content rendered escape-first; the CSP is
    // the second wall behind that escaping. Inline style is the page's own
    // stylesheet; nothing else may load or run.
    'Content-Security-Policy': PLAN_PAGE_CSP
  });
  res.end(html);
}

/** CSP for every plan-docs HTML response (the page and its refusal pages). */
const PLAN_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:";

/**
 * Serve `/plans/:projectId/:file` — a project's plan rendered as a page (#542).
 *
 * Every refusal is a plain HTML page, because a browser is what lands here:
 * 404 for an unknown project, an absent plan, or one moved to `archive/`
 * (named as such — that is where a shipped plan's link goes), 400 for a name
 * that is not a plan name. The name must be a bare `.md` basename and must
 * resolve by real path to a file directly inside the plans directory
 * (`lib/plan-docs.js#resolvePlanFile`), so `..`, encoded separators and
 * symlinks pointing elsewhere are all refused before any read happens.
 * @param {http.ServerResponse} res
 * @param {string} pathname - Request path, still percent-encoded
 */
function servePlanPage(res, pathname) {
  const parts = pathname.split('/'); // ['', 'plans', projectId, file]
  if (parts.length !== 4 || !parts[2] || !parts[3]) {
    return htmlResponse(res, 404, planDocs.renderMessagePage({
      title: 'Not found',
      message: 'A plan is addressed as /plans/<projectId>/<file>.md.'
    }));
  }
  let file;
  try {
    file = decodeURIComponent(parts[3]);
  } catch {
    file = null;
  }
  if (file === null || !planDocs.isValidPlanFileName(file)) {
    log.warn('Refused plan request with an invalid plan name', { path: pathname });
    return htmlResponse(res, 400, planDocs.renderMessagePage({
      title: 'Invalid plan name',
      message: 'A plan is named by its file name alone — letters, digits, dots, hyphens and underscores, ending in .md. Directories and path separators are not accepted.'
    }));
  }
  // Decimal digits only — the same rule as `_projectByIdOrName`. `Number()`
  // alone accepts `0x1`, `1e0` and ` 1`, so one project answered under
  // several spellings of its id.
  const pid = /^\d+$/.test(parts[2]) ? Number(parts[2]) : NaN;
  const project = Number.isInteger(pid) ? store.projects.get(pid) : null;
  if (!project) {
    return htmlResponse(res, 404, planDocs.renderMessagePage({
      title: 'Project not found',
      message: `No project has the id ${parts[2]}. Project ids are numeric — see GET /api/projects.`
    }));
  }
  const resolved = planDocs.resolvePlanFile(project.path, file);
  if (resolved.status === 'archived') {
    return htmlResponse(res, 404, planDocs.renderMessagePage({
      title: 'Plan archived',
      message: `${file} has been archived in ${project.name}: its work shipped and the plan was moved to the plans archive. It is no longer served.`
    }));
  }
  if (resolved.status !== 'ok') {
    return htmlResponse(res, 404, planDocs.renderMessagePage({
      title: 'Plan not found',
      message: `${project.name} has no plan named ${file} in ${planDocs.plansDirCandidates(project.path).map((c) => c.relative).join(' or ')}.`
    }));
  }
  let markdown;
  try {
    markdown = fs.readFileSync(resolved.path, 'utf8');
  } catch (err) {
    log.warn('Plan file resolved but could not be read', { path: resolved.path, error: err.message });
    return htmlResponse(res, 404, planDocs.renderMessagePage({
      title: 'Plan not readable',
      message: `${file} exists in ${project.name} but could not be read: ${err.message}`
    }));
  }
  htmlResponse(res, 200, planDocs.renderPlanPage({
    project: { id: project.id, name: project.name },
    file,
    relative: resolved.relative,
    modifiedAt: resolved.modifiedAt,
    markdown,
    scorecard: () => scorecardCache.readScorecardCache(scorecardCache.cachePath(store._getBasePath()))
  }));
}

/**
 * Log a page navigation at info. Static assets are logged at debug — on a
 * default install (`logLevel: info`) they never reach the log, and that is
 * right for a stylesheet. The documents are different: `GET /` is one half of
 * the pair the blank-dashboard runbook reads — `GET /` followed by `Dashboard
 * booted` means the shell ran, `GET /` alone means it did not (#817) — and the
 * session page is what the runbook names as the innocent explanation for a
 * `GET /` with no beacon. A pair whose first half is invisible by default is
 * not observable; this is the one line that makes it so.
 *
 * @param {string} method - HTTP method
 * @param {string} pathname - Request path as the browser sent it
 * @param {number} startTime - `Date.now()` at request start
 * @param {string} document - The file that answered it (e.g. `index.html`)
 */
function logNavigation(method, pathname, startTime, document) {
  log.info(`${method} ${pathname}`, { status: 200, duration: `${Date.now() - startTime}ms`, document });
}

// ── API Route Handlers ──

/**
 * Whether ttyd, which serves every terminal, accepts a connection now.
 * @param {object} config - Loaded TangleClaw config.
 * @returns {Promise<'ok'|'unavailable'>}
 */
function _ttydStatus(config) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const answer = (status) => {
      socket.destroy();
      resolve(status);
    };
    socket.setTimeout(500);
    socket.on('error', () => answer('unavailable'));
    // When another handler blocks the event loop past the deadline, this timer
    // runs before a connection that is already up has been read. Waiting for
    // the loop's next pass over the network keeps a busy server from calling a
    // working ttyd down (#3958).
    socket.on('timeout', () => setImmediate(() => answer('unavailable')));
    const target = caddy.ttydConnectTarget(config);
    const onTtydUp = () => answer('ok');
    try {
      if (target.socketPath) {
        socket.connect(target.socketPath, onTtydUp);
      } else {
        socket.connect(target.port, target.host, onTtydUp);
      }
    } catch (err) {
      // The config accepts any number, and connecting to a port that cannot
      // exist throws. Nothing listens there, so that is the answer.
      if (err.code !== 'ERR_SOCKET_BAD_PORT') throw err;
      answer('unavailable');
    }
  });
}

/** What the footer calls each service {@link _readServerHealth} judges (#3958). */
const HEALTH_SERVICE_NAMES = Object.freeze({ database: 'database', ttyd: 'terminal', assets: 'page files' });

/**
 * This server's health, measured now: the services it is judged by, and the
 * verdict. `GET /api/health` and the footer's Health reading (#3958) both ask
 * here, so they cannot disagree.
 * @returns {Promise<{status: 'ok'|'degraded', services: {database: string, ttyd: string, assets: string}}>}
 */
async function _readServerHealth() {
  const db = store.getDb();
  let dbStatus = 'unavailable';
  if (db) {
    try {
      db.prepare('SELECT 1').get();
      dbStatus = 'ok';
    } catch {
      dbStatus = 'unavailable';
    }
  }

  const assetsOk = _checkPublicAssets();
  const ttyd = await _ttydStatus(store.config.load());
  const allOk = dbStatus === 'ok' && ttyd === 'ok' && assetsOk;
  return {
    status: allOk ? 'ok' : 'degraded',
    services: {
      database: dbStatus,
      ttyd,
      assets: assetsOk ? 'ok' : 'unavailable'
    }
  };
}

// GET /api/health
route('GET', '/api/health', async (_req, res) => {
  // tmux is reported here but does not count towards the verdict.
  const [{ status, services }, tmuxStatus] = await Promise.all([
    _readServerHealth(),
    tmux.canRunAsync().then((ok) => (ok ? 'ok' : 'unavailable'))
  ]);
  jsonResponse(res, services.database === 'ok' ? 200 : 503, {
    status,
    version: _getVersion(),
    uptime: Math.floor(process.uptime()),
    services: { database: services.database, ttyd: services.ttyd, tmux: tmuxStatus, assets: services.assets }
  });
});

// GET /api/version
route('GET', '/api/version', (_req, res) => {
  jsonResponse(res, 200, { version: _getVersion() });
});

// GET /api/server-info — runtime-vs-disk diff (#199). Browser polls this
// (or fetches on page load) to surface a banner when the running process
// is older than the on-disk code. See `lib/server-info.js` docstring.
route('GET', '/api/server-info', async (_req, res) => {
  const info = serverInfo.getServerInfo({ gateState: _req.tcGateState, disk: await serverInfo.readDiskCommit() });
  const cfg = store.config.load();
  // "Logged in as <user>": the session's username, or null. The session is the
  // only source of identity (ADR 0016 OQ2) — an inbound `X-Auth-User` was
  // deleted at request entry.
  info.currentUser = (_req.tcSession && _req.tcSession.username) || null;
  // Whether a login is enforced, from the gate's own state for this request.
  // Surfacing only — never enforces. See docs/auth-status-surfacing.md.
  info.authStatus = authIdentity.resolveAuthStatus(_req.tcGateState);
  // A recovery code this account's password was reset with, not yet
  // acknowledged. Per account: only the signed-in account's own redemptions.
  info.recoveryNotice = _req.tcSession ? store.recoveryCodes.pendingNotice(_req.tcSession.userId) : null;
  // #227: is the local clone behind origin/main? Cached answer, never waits on
  // the network — a stale cache starts one background fetch for the next poll.
  // `enabled: false` when the operator turned the check off in config.
  info.behindOrigin = behindOrigin.snapshot(cfg);
  // #993: what the served checkout is actually on — branch, unpushed commits,
  // uncommitted and untracked files. Cached; the route never runs git itself.
  // The origin/main ref is only as fresh as behind-origin's last successful
  // fetch, and the payload says which.
  info.liveCheckout = checkoutState.withUpstreamObservation(
    checkoutState.snapshot(serverInfo.getRepoRoot()), info.behindOrigin);
  // #1223: whether the Pull button should render — provably safe (on main,
  // strictly behind, clean tree) from this same poll's liveCheckout.
  info.behindOrigin.canFastForwardPull = behindOrigin.canFastForwardPull(info.liveCheckout, info.behindOrigin);
  // #1949: which checkout this server runs from, as a digest of its real path,
  // so release certification can prove the server is the worktree it certifies.
  info.checkoutId = serverInfo.getCheckoutId();
  // #1678: whether a restart would load anything, for the commits the running
  // process has not loaded. Only asked when disk is known or suspected ahead.
  info.restartImpact = info.isStale === true
    ? checkoutState.impactSnapshot(serverInfo.getRepoRoot(), info.startupSha, info.currentDiskSha)
    : null;
  // #1839: Medusa exchanges waiting on the operator, for the dashboard banner.
  try {
    info.medusaEscalations = medusaWatchdog.escalationSummary();
  } catch (err) { // prawduct:allow prawduct/broad-except -- a store error must not cost the dashboard its whole status poll
    log.warn('Could not summarize Medusa escalations', { error: err.message });
    info.medusaEscalations = null;
  }
  // #4457: reuse the dashboard poll and the monitor's liveness reading.
  info.masterWakeBlock = master.masterWakeBlock(medusaWake.masterIsLive(), master.masterSettings(cfg));
  // #1978: sessions whose wakes have been held for want of an engine answer,
  // with mail waiting — read-only evidence; no dashboard UI renders it.
  try {
    info.medusaWakeStalls = medusaWake.wakeStallSummary();
  } catch (err) { // prawduct:allow prawduct/broad-except -- a monitor read must not cost the dashboard its whole status poll
    log.warn('Could not summarize Medusa wake stalls', { error: err.message });
    info.medusaWakeStalls = null;
  }
  jsonResponse(res, 200, info);
});

// POST /api/dashboard/boot — the dashboard shell's boot beacon (#817). The
// client sends it once per page load, after its first successful projects
// fetch has rendered. A shell that never initialized (a stale precached
// landing.js, say) loads the document and nothing else — every server signal
// stays green — so the absence of `GET /api/projects` was the only tell, and
// that is equally what an operator opening a session page directly leaves
// behind. This line is the positive signal: `Dashboard booted` in the log
// after a `GET /` means the shell ran; its absence means it did not. Logged
// with whatever cache generation the browser reports, because "which precache
// did it boot against" is the first question the runbook asks
// (docs/runbooks/dashboard-blank.md). Nothing is stored; 204 by design.
route('POST', '/api/dashboard/boot', (_req, res, _params, body) => {
  const payload = body && typeof body === 'object' ? body : {};
  const { cacheName } = payload;
  if (cacheName !== undefined && cacheName !== null && typeof cacheName !== 'string') {
    return errorResponse(res, 400, 'cacheName must be a string or null', 'BAD_REQUEST');
  }
  // Bounded: this lands in the log verbatim, and a browser-supplied string
  // must not be able to fill a rotation window on its own.
  const reported = typeof cacheName === 'string' ? cacheName.slice(0, 200) : null;
  log.info('Dashboard booted', { cacheName: reported, swControlled: payload.controlled === true });
  res.writeHead(204);
  res.end();
});

// ── Project Master (chunk G, #331) ──
// Operator routes for the global fleet assistant — a reserved tmux
// session, NOT a sessions-table row (see lib/master.js). Deliberately outside
// the M2M-gated path set: these are operator surfaces, not fleet surfaces.

// GET /api/master/status — is the master session alive? Truth from tmux.
// #2120 — `remainingPercent` (0-100), or `usedBytes`+`capacityBytes` as a
// pane-buffer-size estimate, are optional continuity-handoff inputs; omitted
// entirely, the continuity signal reads `unmeasured` rather than a false `ok`.
route('GET', '/api/master/status', async (req, res) => {
  const query = parseQuery(reqUrl(req).search);
  const continuityReading = {};
  const remainingPercent = Number(query.remainingPercent);
  if (query.remainingPercent !== undefined && Number.isFinite(remainingPercent)) {
    continuityReading.remainingPercent = remainingPercent;
  }
  const usedBytes = Number(query.usedBytes);
  const capacityBytes = Number(query.capacityBytes);
  if (query.usedBytes !== undefined && query.capacityBytes !== undefined
    && Number.isFinite(usedBytes) && Number.isFinite(capacityBytes)) {
    continuityReading.paneBuffer = { usedBytes, capacityBytes };
  }
  jsonResponse(res, 200, await master.getMasterStatusAsync({ continuityReading }));
});

// POST /api/master/ensure — idempotent create-or-noop. Regenerates the
// master's CLAUDE.md identity every call (so guide/token changes propagate),
// launches the session only when absent. The UI calls this before attaching
// the terminal iframe (ttyd only attaches to EXISTING tmux sessions).
route('POST', '/api/master/ensure', (req, res) => {
  if (!operatorProjectCaller(req, res, 'start the Admin-PM')) return;
  const result = master.ensureMasterSession();
  if (result.error) {
    // Refused before anything started: the engine could not be shown isolated
    // from a background process it shares between sessions (#2233). 409, not
    // 500: nothing failed, and the message carries what to do.
    if (result.code === 'LAUNCH_ISOLATION_UNVERIFIED') {
      return errorResponse(res, 409, result.error, result.code, result.isolation);
    }
    // A refusal because tmux never answered is not a failed start, and the panel
    // must not paint it as one — "down" would be a definite claim about the very
    // thing that could not be established. Its own code, so the client branches
    // on a code rather than on the wording of the message.
    const code = (result.incomplete || []).includes('exists')
      ? 'MASTER_LIVENESS_UNKNOWN'
      : 'MASTER_ENSURE_FAILED';
    return errorResponse(res, 500, result.error, code);
  }
  jsonResponse(res, 200, result);
});

// POST /api/master/kill — stop the master's tmux session. Idempotent: an absent
// master is success, because the operator's intent is "not running". The remedy
// for #968 — a level change binds on the guard at once, but the running master
// reads its instructions only at launch, so it has to restart to act on one.
route('POST', '/api/master/kill', (req, res) => {
  if (!operatorProjectCaller(req, res, 'stop the Admin-PM')) return;
  const result = master.killMasterSession();
  if (result.error) {
    // Same distinction ensure draws, and for the same reason: tmux declining to
    // answer is not "the master is stopped". Saying it was would tell the
    // operator their master is down during exactly the wedge where it is most
    // likely still running.
    // The CAUSE travels too. One code covers both refusals — tmux never answered
    // the probe, or the session was live and the kill went unconfirmed — and
    // without the cause a client cannot tell a timeout from the second case,
    // which are different things to tell the operator.
    return errorResponse(res, 500, result.error, 'MASTER_LIVENESS_UNKNOWN', { cause: result.cause });
  }
  jsonResponse(res, 200, result);
});

// POST /api/master/command — type into the Project Master's live pane
// (#3696). Replaces the Admin Fleet chat composer's prior delivery, an
// `iframe.contentWindow.term.paste(text + '\r')` hack sending `\r` inside
// bracketed paste that a TUI reads as a newline, not Submit — never
// independently verified against a live ttyd session. This reuses
// `master.injectMasterCommandAsync`'s own composer preflight + tmux send-keys +
// separate `Enter` delivery, the server-side pipeline `/api/sessions/:project/
// command` already gives a project session (`lib/sessions.js#injectCommand`),
// for a target that has no session row of its own to check admission against.
route('POST', '/api/master/command', async (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'type into the Admin-PM')) return;
  const command = body && typeof body.command === 'string' ? body.command : null;
  if (!command) return errorResponse(res, 400, 'command is required', 'BAD_REQUEST');
  const result = await master.injectMasterCommandAsync(command, { enter: body.enter !== false, queue: true });
  if (!result.ok) {
    const retryable = result.code === 'MASTER_PANE_BUSY' || result.code === 'MASTER_COMPOSER_OCCUPIED';
    const status = result.code === 'BAD_REQUEST' ? 400 : result.code === 'MASTER_NOT_RUNNING' ? 404 : retryable ? 409 : 500;
    return errorResponse(res, status, result.error, result.code || 'MASTER_COMMAND_FAILED');
  }
  jsonResponse(res, 200, { ok: true });
});

// ── Advisor (Morpheus 🕶️, #2819, #2817-C) ──
// Operator routes for the second global singleton — a reserved tmux session
// beside the Master's, always zero-privilege. The Advisor's own API is the
// one mutating surface it IS allowed to reach (the dispatch-floor refusal
// above names it by this exact prefix).

// GET /api/advisor/status — is the Advisor session alive? Truth from tmux,
// same discipline as GET /api/master/status.
route('GET', '/api/advisor/status', async (req, res) => {
  jsonResponse(res, 200, await advisor.getAdvisorStatusAsync());
});

// GET /api/advisor/settings — the stored engine/model/autoStart, for the
// drawer's picker to render against. `resolvedEngine` (#3441 PRR-B R-Gate
// FINAL B1) is the SAME engine `saveAdvisorSettings`/`ensureAdvisorSession`
// resolve a null `engine` to (`_resolveAdvisorEngineId`'s installed-engine
// fallback) -- added so the settings card can fetch its catalog for the
// engine a save will actually validate against, instead of guessing.
route('GET', '/api/advisor/settings', (req, res) => {
  const settings = advisor.advisorSettings(store.config.load());
  jsonResponse(res, 200, { ...settings, resolvedEngine: advisor._resolveAdvisorEngineId(settings) });
});

// POST /api/advisor/settings — operator-only (#2819): the Advisor cannot
// change its own engine or model, same reasoning as the Master's authority
// route never letting the Master grant itself anything. Body:
// {engine?, model?, effort?, autoStart?}. Takes effect on the NEXT launch —
// an already-running Advisor is not restarted out from under itself.
// Async since #3441: a changed model/effort is validated against the
// effective engine's live catalog (`engine-models.js`'s own existing
// checkSelectionAsync/checkEffortSelection, via `saveAdvisorSettings`).
route('POST', '/api/advisor/settings', async (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'change the Advisor\'s settings')) return;
  const b = (body && typeof body === 'object') ? body : {};
  if (b.engine !== undefined && b.engine !== null && typeof b.engine !== 'string') {
    return errorResponse(res, 400, 'engine must be a string or null', 'BAD_REQUEST');
  }
  if (b.model !== undefined && b.model !== null && typeof b.model !== 'string') {
    return errorResponse(res, 400, 'model must be a string or null', 'BAD_REQUEST');
  }
  if (b.effort !== undefined && b.effort !== null && typeof b.effort !== 'string') {
    return errorResponse(res, 400, 'effort must be a string or null', 'BAD_REQUEST');
  }
  if (b.autoStart !== undefined && typeof b.autoStart !== 'boolean') {
    return errorResponse(res, 400, 'autoStart must be a boolean', 'BAD_REQUEST');
  }
  const result = await advisor.saveAdvisorSettings(b);
  if (!result.ok) return errorResponse(res, 400, result.error, 'BAD_REQUEST');
  jsonResponse(res, 200, { ...result.settings, warning: result.warning || undefined });
});

// POST /api/advisor/launch — idempotent create-or-noop, same shape as
// POST /api/master/ensure. The UI calls this before attaching the terminal
// iframe (ttyd only attaches to EXISTING tmux sessions).
route('POST', '/api/advisor/launch', async (req, res) => {
  if (!operatorProjectCaller(req, res, 'start the Advisor')) return;
  const result = await advisor.ensureAdvisorSession();
  if (result.error) {
    if (result.code === 'LAUNCH_ISOLATION_UNVERIFIED') {
      return errorResponse(res, 409, result.error, result.code, result.isolation);
    }
    const code = (result.incomplete || []).includes('exists')
      ? 'ADVISOR_LIVENESS_UNKNOWN'
      : 'ADVISOR_LAUNCH_FAILED';
    return errorResponse(res, 500, result.error, code);
  }
  jsonResponse(res, 200, result);
});

// POST /api/advisor/kill — stop the Advisor's tmux session. Idempotent, same
// shape as POST /api/master/kill.
route('POST', '/api/advisor/kill', (req, res) => {
  if (!operatorProjectCaller(req, res, 'stop the Advisor')) return;
  const result = advisor.killAdvisorSession();
  if (result.error) {
    return errorResponse(res, 500, result.error, 'ADVISOR_LIVENESS_UNKNOWN', { cause: result.cause });
  }
  jsonResponse(res, 200, result);
});

/**
 * Refuse the Advisor's own request to read or drive its chat (#3470). The
 * dispatch floor lets an Advisor-role request through to any `/api/advisor/*`
 * route, so these two say no for themselves: the chat is the operator's view
 * of the Advisor, and an Advisor typing into its own pane would be acting on
 * its own behalf. Checked before the operator gate so the refusal names why.
 * @param {object} req
 * @param {object} res
 * @returns {boolean} True when the request was refused
 */
function _refuseAdvisorSelfChat(req, res) {
  if (!advisor.isAdvisorRequest(req)) return false;
  errorResponse(res, 403, 'The Advisor may not read or send to its own chat.', 'ADVISOR_SCOPE_VIOLATION');
  return true;
}

// GET /api/advisor/peek — the Advisor pane's recent output, for the native
// chat stream (#3470). Operator-only: it shows the Advisor's whole pane.
route('GET', '/api/advisor/peek', (req, res) => {
  if (_refuseAdvisorSelfChat(req, res)) return;
  if (!operatorProjectCaller(req, res, 'read the Advisor chat')) return;
  const query = parseQuery(reqUrl(req).search);
  const lines = query.lines ? parseInt(query.lines, 10) : undefined;
  const result = advisor.peekAdvisor({ lines });
  if (!result.ok) {
    const status = result.code === 'ADVISOR_NOT_RUNNING' ? 409 : 503;
    return errorResponse(res, status, result.error, result.code);
  }
  jsonResponse(res, 200, {
    lines: result.lines,
    alternateScreen: result.alternateScreen,
    engine: result.engine,
    tmuxSession: result.tmuxSession
  });
});

// POST /api/advisor/send — type one chat message into the running Advisor
// (#3470). The one sender the native chat uses; operator-only.
route('POST', '/api/advisor/send', async (req, res, _params, body) => {
  if (_refuseAdvisorSelfChat(req, res)) return;
  if (!operatorProjectCaller(req, res, 'send to the Advisor')) return;
  const text = body && typeof body === 'object' ? body.text : undefined;
  const result = await advisor.sendToAdvisor(text);
  if (!result.ok) {
    const status = result.code === 'BAD_REQUEST' ? 400 : result.code === 'ADVISOR_NOT_RUNNING' ? 409 : 503;
    return errorResponse(res, status, result.error, result.code);
  }
  jsonResponse(res, 200, { ok: true, tmuxSession: result.tmuxSession });
});

/**
 * `_requireOperatorWrite` proof options for a Project Master authority
 * change (#2132/#966) — same shape as `_startupPromptProofOptions`, for the
 * same reason: this changes what the Master may do fleet-wide, so only a
 * provably signed-in operator (never the Master itself, never a project)
 * may change it.
 * @param {string} action - Completing "...to {action}".
 * @returns {object}
 */
function _masterAuthorityProofOptions(action) {
  return {
    logEvent: 'Refused an Admin-PM authority change',
    logContext: {},
    fallbackAction: action,
    sameOriginWhat: 'An Admin-PM authority change',
    unauthenticated: `Sign in to ${action}: this is the operator's to change, never Admin-PM's own.`,
    machineClient: `Only the operator may ${action}. A local process is not the operator, and Admin-PM cannot grant itself authority.`,
    openToken: `This install has no login, so a request to ${action} must carry the anti-forgery token its `
      + 'dashboard was issued. Reload the dashboard and try again.',
    gateUnsupported: (gateState) => `Cannot ${action} while the login gate is "${gateState}". Resolve the gate first.`
  };
}

// GET /api/master/authority — the Project Master's current lifecycle
// authority state (#2132/#966): the 3-tier accessLevel, the binary
// toggleState it derives to, and the generation/updatedAt/updatedBy of its
// last recorded Operator transition.
route('GET', '/api/master/authority', (_req, res) => {
  jsonResponse(res, 200, masterAuthority.getAuthorityState(store.config.load()));
});

// POST /api/master/authority — an Operator-authorized lifecycle-authority
// transition. Body: { accessLevel? , toggleState? } (either, not both
// disagreeing — masterAuthority.applyOperatorAuthorityChange itself refuses
// a contradiction). The operator only: the Master cannot grant itself
// standing fleet-mutation authority (#2132 acceptance criterion 2).
route('POST', '/api/master/authority', async (req, res, _params, body) => {
  // PRR-B BLOCKING (on PR #2789, same class Ruling A491-W2A-R8 already
  // closed for PATCH /api/config's sibling transition): a project session
  // on an open install could forge the dashboard's shape (an Origin header,
  // or x-tangleclaw-client: dashboard) alongside its own launch-binding
  // headers and a page token fetched from its own GET /api/auth/me, and
  // _requireOperatorWrite alone would accept it. _requireOperatorWriteExcludingLaunchBinding
  // refuses any caller carrying a launch-binding header outright, first.
  const proof = _requireOperatorWriteExcludingLaunchBinding(req, res, _masterAuthorityProofOptions('change the Admin-PM\'s lifecycle authority'));
  if (!proof) return;
  // Takes its turn after a settings save in progress, when it has to.
  const arrived = store.config.load();
  const releaseConfig = await configWrite.acquire({ maxWaitMs: masterAuthority.configWaitMs(arrived, body || {}) });
  try {
    const config = store.config.load();
    if (masterAuthority.isOvertaken(config, body || {}, arrived)) {
      return errorResponse(res, 409, configWrite.CHANGED_MESSAGE, 'CONFIG_CHANGED');
    }
    // `load()` shallow-spreads `DEFAULT_CONFIG` under a config that has no
    // `master` key of its own (a fresh install, or a config.json saved before
    // `master` ever existed on it) — so `config.master`, left untouched, can be
    // the literal shared `DEFAULT_CONFIG.master` object. `applyOperatorAuthorityChange`
    // mutates `config.master` in place; breaking the reference here, before that
    // call, is what keeps a stored transition from corrupting every future
    // config.load() for the life of this process.
    if (config.master && typeof config.master === 'object') config.master = { ...config.master };
    const previousAccessLevel = masterAuthority.getAuthorityState(config).accessLevel;
    let next;
    try {
      next = masterAuthority.applyOperatorAuthorityChange(config, {
        accessLevel: body ? body.accessLevel : undefined,
        toggleState: body ? body.toggleState : undefined,
        actor: proof.actor || 'operator'
      });
    } catch (err) {
      if (err.code === 'AUTHORITY_BAD_REQUEST') {
        return errorResponse(res, 400, err.message, err.code);
      }
      throw err;
    }
    masterAuthority.ensureApiTokenWhenEnabled(config);
    store.config.save(config);
    // Regenerate the Master's own file-write guard only when the level actually
    // moved — `applyMasterAccessLevel` is a no-op when the Master has never been
    // launched, but still touches disk and can throw when it has.
    if (next.accessLevel !== previousAccessLevel) master.applyMasterAccessLevel(next.accessLevel);
    jsonResponse(res, 200, next);
  } finally {
    releaseConfig();
  }
});

// POST /api/master/api-token/rotate — put a new Master API token in place of
// the stored one (#3978): the remedy when the old one may have been seen.
// Operator only, by the proof the access level beside it asks for, so it works
// on an install with no login too, where `/api/service-token/rotate` refuses:
// a leaked token must not stay valid for want of a login. Unlike that route it
// never answers with the token. The Master is handed it at launch, and nobody
// else needs it, so there is no copy to lose in a browser or a transcript.
route('POST', '/api/master/api-token/rotate', (req, res) => {
  const proof = _requireOperatorWriteExcludingLaunchBinding(req, res,
    _masterAuthorityProofOptions('replace the Admin-PM\'s API token'));
  if (!proof) return;
  const config = store.config.load();
  const replaced = masterAuthority.replaceApiToken(config);
  if (!replaced) {
    return errorResponse(res, 409, 'The Admin-PM has no API token yet, so there is nothing to replace. '
      + 'It gets one when it is given write access.', 'MASTER_API_TOKEN_NOT_SET');
  }
  store.config.save(config);
  masterAuthority.recordApiTokenReplacement(config, replaced.replacedAt);
  const restartNeeded = master.readMasterTokenState(config).apiTokenStale;
  log.info('Admin-PM API token replaced', { by: proof.actor || 'operator', restartNeeded });
  jsonResponse(res, 200, { replaced: true, replacedAt: replaced.replacedAt, restartNeeded });
});

// GET /api/master/fleet-provisioning — Admin-PM's additive
// fleet-provisioning capability state (#3697): whether it is enabled, and
// the shared authority generation it is bound to (the SAME one
// `/api/master/authority` reports — see `masterAuthority.getAuthorityState`).
route('GET', '/api/master/fleet-provisioning', (_req, res) => {
  jsonResponse(res, 200, masterAuthority.getAuthorityState(store.config.load()));
});

// POST /api/master/fleet-provisioning — Operator-only toggle (#3697). Body:
// { enabled: boolean, permissionsVersion?: number }. Scoped additive: it grants Admin-PM ONLY the narrow
// project/relocation actions `masterAuthority.FLEET_PROVISIONING_ACTIONS`
// lists, never the standing lifecycle authority `/api/master/authority`
// governs, and never blanket operator mode — the Master cannot grant this
// to itself, same as the lifecycle gate (#2132 acceptance criterion 2).
route('POST', '/api/master/fleet-provisioning', async (req, res, _params, body) => {
  const proof = _requireOperatorWriteExcludingLaunchBinding(req, res,
    _masterAuthorityProofOptions('change Admin-PM\'s fleet-provisioning grant'));
  if (!proof) return;
  if (!body || typeof body.enabled !== 'boolean') {
    return errorResponse(res, 400, 'enabled (boolean) is required', 'BAD_REQUEST');
  }
  // Takes its turn after a settings save in progress, when it has to.
  const arrived = store.config.load();
  const releaseConfig = await configWrite.acquire({ maxWaitMs: masterAuthority.configWaitMs(arrived, body || {}) });
  try {
    const config = store.config.load();
    if (masterAuthority.isOvertaken(config, body || {}, arrived)) {
      return errorResponse(res, 409, configWrite.CHANGED_MESSAGE, 'CONFIG_CHANGED');
    }
    // Same reference-break reasoning as `/api/master/authority` above: avoid
    // mutating a shared `DEFAULT_CONFIG.master` object in place.
    if (config.master && typeof config.master === 'object') config.master = { ...config.master };
    // #4364 (Architect plan A-690-AF part A, point 3): switching ON needs
    // `write` and a token in force; switching off never does. Checked inside
    // the lock, against the config as it stands now, so a level lowered a
    // moment ago is seen.
    if (body.enabled === true) {
      const enableCheck = masterAuthority.fleetProvisioningEnableCheck(config);
      if (!enableCheck.ok) return errorResponse(res, 409, enableCheck.reason, enableCheck.code);
    }
    let next;
    try {
      next = masterAuthority.applyOperatorFleetProvisioningChange(config, {
        enabled: body.enabled,
        // A-690-AF-B: the version of the permissions list the page showed when
        // the Operator switched it on; stored beside the grant.
        permissionsVersion: body.permissionsVersion,
        actor: proof.actor || 'operator'
      });
    } catch (err) {
      if (err.code === 'AUTHORITY_BAD_REQUEST') {
        return errorResponse(res, 400, err.message, err.code);
      }
      throw err;
    }
    store.config.save(config);
    // #4364 point 4: the identity carries a section for this grant while it is
    // on, so the switch regenerates the file at once rather than at the next
    // ensure. `skipIfAbsent`: an install whose Admin-PM has never been opened
    // gets no master home created by a settings change. A failed regenerate
    // does not undo the saved switch: it is said in the answer and logged.
    let identityRefreshed = false;
    try {
      identityRefreshed = master.refreshMasterIdentity({ config, skipIfAbsent: true }).refreshed;
    } catch (err) {
      log.warn('Admin-PM identity was not regenerated after a fleet-provisioning change', { error: err.message });
    }
    jsonResponse(res, 200, { ...next, identityRefreshed });
  } finally {
    releaseConfig();
  }
});

// POST /api/master/workspace-relocation/plan — dry-run plan for moving one
// or more projects' checkouts out of a TCC-protected folder (#2626, #3697
// comment). Read-only: never touches disk, the database or config —
// `tccWorkspaceMigration.planWorkspaceMigration` only reads. Admits the
// operator, or Admin-PM under its fleet-provisioning grant
// (`workspace-relocate`): planning alone is non-destructive, so it is gated
// the same additive way as the project routes above.
route('POST', '/api/master/workspace-relocation/plan', (req, res, _params, body) => {
  const admission = masterProvisioningOrOperatorCaller(req, res, 'plan a workspace relocation', 'workspace-relocate');
  if (!admission.admitted) return;
  const home = process.env.HOME || os.homedir();
  const plan = tccWorkspaceMigration.planWorkspaceMigration({
    home,
    sourceRoot: body && typeof body.sourceRoot === 'string' ? body.sourceRoot : undefined,
    targetRoot: body && typeof body.targetRoot === 'string' ? body.targetRoot : undefined,
    projects: store.projects.list(),
    // `listLiveAll` is the fleet-wide "every live session across all
    // projects" view (#347) — `{projectId}[]` is exactly the shape
    // `planWorkspaceMigration`'s own `activeSessions` param expects.
    activeSessions: store.sessions.listLiveAll(),
    config: store.config.load()
  });
  if (admission.actor === 'master') {
    _auditMasterProvisioningMutation('workspace-relocate-plan', admission, {
      moves: plan.moves.length, blockers: plan.blockers.length
    });
  }
  jsonResponse(res, plan.ok ? 200 : 400, plan);
});

// POST /api/master/workspace-relocation/execute — actually moves project
// directories on disk (#2626, #3697 comment). Destructive: Operator-confirm
// ONLY, even under Admin-PM's fleet-provisioning grant — the issue's own
// comment names this the one action to keep Operator-only despite the rest
// of the grant being additive ("a reasonable candidate for operator-confirm
// ... unlike the additive project routes above"). Admin-PM may PLAN a
// relocation through the route above; it may never EXECUTE one, so
// `workspace-relocate-execute` is deliberately absent from
// `masterAuthority.FLEET_PROVISIONING_ACTIONS`.
route('POST', '/api/master/workspace-relocation/execute', (req, res, _params, body) => {
  const proof = _requireOperatorWriteExcludingLaunchBinding(req, res,
    _masterAuthorityProofOptions('execute a workspace relocation'));
  if (!proof) return;
  if (!body || !body.plan || typeof body.plan !== 'object') {
    return errorResponse(res, 400,
      'plan is required — call POST /api/master/workspace-relocation/plan first and pass its result back verbatim',
      'BAD_REQUEST');
  }
  const result = tccWorkspaceMigration.executeWorkspaceMigration(body.plan, {
    store, configPath: store.config.file()
  });
  if (!result.ok) {
    return errorResponse(res, 409, result.error, result.rolledBack ? 'MIGRATION_ROLLED_BACK' : 'MIGRATION_FAILED');
  }
  store.activity.log({
    eventType: 'workspace-relocation',
    detail: { migrated: result.migrated, configUpdated: result.configUpdated, worktreesRepaired: result.worktreesRepaired }
  });
  jsonResponse(res, 200, result);
});

// POST /api/master/rules/restore-defaults — replace every master Hard rule
// with the shipped baseline (the recovery path if an edit ever weakened the
// boundary). History survives in session_rule_versions. The Master's identity
// file is regenerated on the next ensure, but a running Master read it when it
// was launched: the change reaches it at its next launch.
route('POST', '/api/master/rules/restore-defaults', (req, res) => {
  // It deletes every master rule the operator added, so it is theirs to run.
  if (!operatorProjectCaller(req, res, 'restore the Admin-PM\'s default rules')) return;
  const rules = master.restoreDefaultMasterRules();
  jsonResponse(res, 200, { ok: true, rules });
}, { signedInOperator: { action: 'restore the Admin-PM\'s default rules' } });

// POST /api/server/restart — kick the TC server via the platform's
// process manager (#235). 202 Accepted is sent BEFORE the exec so the
// browser sees a clean response, then ~300ms later the process manager
// (launchd or a systemd user unit) replaces this process. The browser
// polls /api/server-info to detect when the new process is up and
// reloads. Returns 501 when no restart mechanism is available (e.g.
// bare-node, or Linux without a qualifying user unit) so the frontend can
// hide the button cleanly, and 409 when a systemd unit that qualified at
// boot no longer does.
route('POST', '/api/server/restart', async (req, res, _params, body) => {
  // #1861 — first, and never bypassed by `force`: a held caller, or one that
  // cannot be attributed while any lane is held, does not restart the server.
  if (controlRefused(res, { surface: 'server-restart', subject: { kind: 'caller', caller: resolveControlCaller(req) } })) return;
  // #583 — a restart kills any in-flight wrap pipeline (the 2026-07-16
  // incident's first domino: a restart POSTed mid-wrap 502'd the wrap and
  // orphaned its content steps). Refuse while a wrap runs unless the
  // operator explicitly forces past the guard. Checked BEFORE mechanism
  // detection so the refusal path can never schedule an exec, and again
  // after the systemd re-check below, since a wrap can start while it runs.
  const refuseIfWrapping = () => {
    const wrappingProject = wrapRunRegistry.anyRunning();
    if (!wrappingProject || (body && body.force === true)) return false;
    errorResponse(res, 409,
      `A session wrap is running for "${wrappingProject}" — restarting now would kill it mid-pipeline. ` +
      'Wait for it to finish (GET /api/sessions/:project/wrap/status), or retry with {"force": true}.',
      'WRAP_RESTART_BLOCKED');
    return true;
  };
  if (refuseIfWrapping()) return;
  // The update this request waited for may have left a checkout that no server
  // should start from (#4207). Asked again after the 202 below.
  const force = !!(body && body.force === true);
  const updateBroke = () => !force && updateRunner.brokeSince(req.tcReceivedAt);
  if (updateBroke()) {
    return errorResponse(res, 409,
      'Not restarted: the update that was running did not finish and left the checkout in need of a manual recovery. '
      + 'Restart when that is done.', 'UPDATE_NEEDS_RECOVERY');
  }
  const mechanism = serverInfo.detectRestartMechanism();
  if (!mechanism) {
    jsonResponse(res, 501, {
      ok: false,
      error: 'no restart mechanism available on this host (no macOS launchd plist, and no systemd user unit tangleclaw.service that runs this server with KillMode=process)'
    });
    return;
  }
  // The unit may have changed since boot; a restart it cannot survive would
  // end every tmux session, so ask systemd again (without blocking) first.
  const confirmed = await serverInfo.confirmRestartMechanism(mechanism);
  if (!confirmed.ok) {
    return errorResponse(res, 409, `Restart not safe right now: ${confirmed.reason}`, 'RESTART_NOT_SAFE');
  }
  if (refuseIfWrapping()) return;
  const command = serverInfo.buildRestartCommand(mechanism);
  if (!command) {
    // Defensive: detectRestartMechanism returned non-null but
    // buildRestartCommand didn't recognize it. Bug, not user error.
    jsonResponse(res, 500, {
      ok: false,
      error: `internal: no command builder for mechanism "${mechanism}"`
    });
    return;
  }
  jsonResponse(res, 202, {
    ok: true,
    mechanism,
    detail: 'restart scheduled; poll /api/server-info to detect when the new process is up'
  });
  // Delay so the response actually drains through the network before
  // `launchctl kickstart -k` SIGKILLs us. SIGKILL closes sockets with
  // RST (not FIN) on macOS, so any bytes still in the kernel TX buffer
  // are dropped without delivery. On localhost the handover is
  // sub-millisecond; on a Cloudflare tunnel to a remote browser
  // (the common setup: operator on a second machine, TangleClaw on the host)
  // RTT can be 50-150ms, so the 202 response needs a margin past the
  // pure kernel-flush time. 300ms covers typical tunnel RTT plus
  // queue/processing slack without being noticeably slow to the
  // operator (the dialog closes, then ~300ms later polling begins —
  // visually instantaneous). Bumped from 80ms after Critic-flagged
  // remote-truncation risk on #235.
  setTimeout(async () => {
    // An update can have begun since the 202 (#4207). Restart onto the finished
    // checkout; `force` is the way out if it never ends.
    while (!force && updateGate.isUpdating()) await updateGate.waitUntilFree();
    // That can have taken minutes, so what could refuse the request is asked
    // once more. Nobody waits for the answer now; the log has it.
    const wrapping = !force && wrapRunRegistry.anyRunning();
    const held = controlGate.checkMutation({ surface: 'server-restart', subject: { kind: 'caller', caller: resolveControlCaller(req) } });
    const reason = (updateBroke() && 'an update left the checkout in need of a manual recovery')
      || (wrapping && `a session wrap is running for "${wrapping}"`)
      || (held && held.message);
    if (reason) {
      log.error('The scheduled restart was dropped; ask for it again later', { reason });
      return;
    }
    // #2140 — execSync blocked the event loop for up to its own 5s timeout,
    // which kept this process from receiving SIGTERM the instant the restart
    // actually lands, so a successful restart could still spawnSync-ETIMEDOUT
    // against a process manager that was already tearing this one down.
    // Async exec keeps the loop free to receive that signal immediately.
    require('node:child_process').exec(command, { timeout: 5000 }, (err, _stdout, stderr) => {
      if (!err) return;
      // This process is already shutting down as part of the restart it just
      // triggered — the child dying to a SIGTERM IT raised against itself (not
      // one `timeout: 5000` above enforced, which also sets signal: 'SIGTERM'
      // but with killed: true) is the expected success path, not a failure to
      // log. A genuinely hung command that node had to kill on timeout still
      // logs — that is a real failure, not a shutdown.
      if (err.signal === 'SIGTERM' && !err.killed) return;
      // No process manager took the restart, so this process lives on:
      // log the command's own reason (a missing unit, no user bus) rather
      // than just its exit status, and don't crash.
      const reason = stderr ? String(stderr).trim() : '';
      // eslint-disable-next-line no-console
      console.error('[server-restart] exec failed:', err.message, reason ? `— ${reason}` : '');
    });
  }, 300);
}, { waitsForUpdate: (body) => !(body && body.force === true), endsWraps: true });

// The config routes are registered from their own module, at the position they
// held; the setup credential decision and the ingress door reader the handlers
// use still live here and are handed over.
configRoutes.register({ _decideSetupCredential, _gateIngress, _gateFallback });

// #3278 — the project settings-parity read route. Every dependency it needs
// is a real, independently-requirable library, so it registers with its own
// defaults; nothing from server.js is handed over.
projectsRoutes.register();

// AUTH-4b — service-token management. These are OPERATOR endpoints (gated by
// basic_auth in caddy mode / localhost-only in direct mode, like the rest of
// /api), deliberately OUTSIDE the M2M-gated path set — a service caller holding
// the token must not be able to reveal or rotate its own gate credential.

// ── TangleClaw's own session routes (#1418) ──
//
// These three are TangleClaw's login, distinct from the `/api/auth/credential`
// pair below them, which manages the CADDY basic_auth credential. Caddy's
// password stands in front of TangleClaw only in some gate states
// (`authGate.guardsTheDoor` says when it is not needed), so a reader needs to
// know which door a route is about: `/api/auth/login|logout|me` are
// TangleClaw's own (scrypt, a session cookie), `/api/auth/credential` is
// Caddy's (bcrypt, a Caddyfile).

// How many password verifications `POST /api/auth/login` runs at once.
//
// The route is gate-exempt, CSRF-exempt and open to anyone who can reach the
// listener, and async scrypt moved a burst of attempts off the event loop onto
// libuv's threadpool rather than removing it. That pool is 4 slots by default
// and it is SHARED with fs and dns, so a handful of concurrent unauthenticated
// POSTs would occupy every slot the process has — the same "stalls every other
// request" failure ADR 0016 gives for choosing async scrypt, relocated. Two
// leaves half the pool to the rest of the server.
//
// A cap on concurrency, deliberately not a lockout: there is no per-account or
// per-address state, so nobody can lock the operator out by guessing at their
// username. The trade-off, stated rather than hidden: during an anonymous flood
// the operator's own attempt usually meets the 503 too, and retries. Chosen over
// the alternative on purpose — an uncapped flood stalls the whole server, the
// dashboard included, while a capped one costs only sign-ins, and only for as
// long as the flood lasts.
const MAX_CONCURRENT_LOGIN_VERIFICATIONS = 2;
let _loginVerificationsInFlight = 0;

/**
 * Run one password derivation inside the shared concurrency cap, or refuse.
 *
 * The ONE place the cap is checked, counted and released. Every route that
 * hashes or verifies a password calls this — the login, the first-account
 * page, a recovery-code redemption, minting new codes — because a copy that
 * drops the `finally` leaks a slot on a route anyone can reach signed-out, and
 * a leaked slot is a refusal that lasts until the process restarts. The refusal
 * is logged at warn from here too, so "the server said it was busy" is in the
 * log whichever route said it.
 *
 * Call it only once a derivation is actually about to run, so a malformed
 * request never holds a slot. An exception from `derive` releases the slot and
 * propagates to the caller.
 *
 * @template T
 * @param {http.ServerResponse} res - Headers not yet sent
 * @param {string} action - What was refused, for the log, e.g. `a login`.
 * @param {() => Promise<T>} derive - The hashing work.
 * @param {string} [busyMessage] - The 503's message.
 * @returns {Promise<{ refused: true }|{ refused: false, value: T }>} `refused`
 *   when the 503 has been sent and the caller must stop.
 */
async function _withHashSlot(res, action, derive, busyMessage = 'The server is busy. Try again in a moment.') {
  if (_loginVerificationsInFlight >= MAX_CONCURRENT_LOGIN_VERIFICATIONS) {
    log.warn(`Refused ${action}: too many password hashes already in flight`, {
      inFlight: _loginVerificationsInFlight
    });
    res.setHeader('Retry-After', '1');
    errorResponse(res, 503, busyMessage, 'LOGIN_BUSY');
    return { refused: true };
  }
  _loginVerificationsInFlight += 1;
  try {
    return { refused: false, value: await derive() };
  } finally {
    _loginVerificationsInFlight -= 1;
  }
}

// POST /api/auth/login — exchange a username and password for a session.
//
// Exempt from the gate (`lib/auth-gate.js` LOGIN_SURFACE_PATHS) because it is
// how a person stops being unauthenticated.
route('POST', '/api/auth/login', async (req, res, _params, body) => {
  // parseBody resolves null for an empty request, so reading fields off `body`
  // directly would throw a 500 for what is simply a malformed request.
  const payload = body || {};
  const username = typeof payload.username === 'string' ? payload.username : '';
  const password = typeof payload.password === 'string' ? payload.password : '';

  // ONE message and ONE code for every failure — no account, wrong password,
  // disabled account. The store already equalises the TIMING of those three
  // (`users.verifyAsync` spends the same scrypt cost on all of them); saying
  // which one happened in the response would hand back through the body
  // exactly the username oracle that equalisation exists to deny. The operator
  // gets the distinction in the log, at warn, where `store.users` writes it.
  const deny = () => errorResponse(res, 401,
    'That username and password did not match.', 'INVALID_CREDENTIALS');

  // Validated for PRESENCE only, never against `validateAdminPassword`. Policy
  // belongs where a password is SET, not where one is checked: running the
  // rules here would refuse a login before verifying it, so an account whose
  // password predates a policy change could never sign in to change it — and
  // the refusal message would state a live credential's shape to whoever asked.
  if (!username || !password) return deny();

  // Async scrypt, per ADR 0016. `scryptSync` costs tens of milliseconds and
  // this is a route anyone can knock on: a burst of attempts on the sync
  // version stalls every other request, including the dashboard the operator is
  // trying to reach. The equal-cost comparison inside `verifyAsync` is kept —
  // that cost is the anti-timing-oracle fix, so the answer to blocking is to
  // stop blocking, never to stop paying.
  //
  // Inside the shared cap (`_withHashSlot`).
  const verified = await _withHashSlot(res, 'a login', () => store.users.verifyAsync(username, password),
    'The server is busy checking other sign-ins. Try again in a moment.');
  if (verified.refused) return;
  const user = verified.value;
  if (!user) return deny();

  const session = _signIn(req, res, user);
  jsonResponse(res, 200, { username: user.username, csrfToken: session.csrfToken });
});

/**
 * Sign a verified user in: rotate away the session the request arrived with,
 * mint a new one, and set both cookies on the response.
 *
 * The ONE place a session is issued. Every route that signs someone in — the
 * login, the first-account page, the first-run wizard — calls this rather than
 * repeating the three steps, because the step that matters is the easiest to
 * leave out of a copy: session fixation. The session the request ARRIVED with
 * is destroyed; `store.authSessions.create` cannot adopt a caller-supplied id,
 * so the new token is fresh by construction, and destroying the old one keeps
 * an attacker-planted cookie from surviving as a second live session.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res - Headers not yet sent
 * @param {{ id: number, username: string }} user - Already authenticated
 * @returns {{ token: string, csrfToken: string }} The new session
 */
function _signIn(req, res, user) {
  const arriving = authSession.tokenFromRequest(req);
  if (arriving) store.authSessions.destroy(arriving);
  const session = store.authSessions.create(user);
  const secure = authSession.isSecureRequest(req);
  res.setHeader('Set-Cookie', [
    authSession.serializeCookie(session.token, { secure }),
    authSession.serializeCsrfCookie(session.csrfToken, { secure })
  ]);
  return session;
}

// A terminal belongs to the HTTP server that admitted the operator. The
// private path never enters the shared Classic terminal proxy.
const rawBrokers = new WeakMap();

function rawBrowser(req, gate, session, read = false) {
  if (gate !== authGate.GATE_STATES.ARMED || !session || !_hostIsAllowed(req.headers.host)) return false;
  if (Object.keys(req.headers).some(key => key === 'authorization' ||
    (key.startsWith('x-tangleclaw-') && key !== 'x-tangleclaw-client'))) return false;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  if (read && !req.headers.origin) return site === 'same-origin';
  const protocol = authSession.isSecureRequest(req) ? 'https' : 'http';
  return req.headers.origin === `${protocol}://${req.headers.host}`;
}

// Keep per-attachment labels out of shared refusal logs.
function logPath(pathname) {
  return pathname.startsWith('/raw-terminal/') ? '/raw-terminal/' : pathname;
}

function rawHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

route('POST', '/api/admin-fleet/raw-terminal', (req, res, _params, body) => {
  // Fixed seats have no project id. Fence a rotating caller before the
  // independent browser-only refusal, just like other caller-keyed writes.
  if (coordinatorGateRefused(req, res, _callerProjectId(req), 'session-command')) return;
  return serveRawGrant(req, res, null, body);
}, { maxBodySize: 1024, signedInOperator: { action: 'open an Admin Fleet terminal' }, gatedAction: 'session-command' });

route('POST', '/api/sessions/:project/raw-terminal', async (req, res, params, body) => {
  return serveRawGrant(req, res, params.project, body);
}, { maxBodySize: 1024, signedInOperator: { action: 'open a Raw terminal' }, gatedAction: 'session-command' });

async function serveRawGrant(req, res, project, body) {
  rawHeaders(res);
  const fixed = project === null;
  const target = fixed ? null : store.projects.getByName(project);
  if (target && coordinatorGateRefused(req, res, target.id, 'session-command')) return;
  const session = req.tcSession;
  if (!rawBrowser(req, req.tcGateState, session) || _operatorProofOf(req).clearance !== 'operator-verified') {
    return errorResponse(res, 403, 'Use the signed-in dashboard to open a terminal.', 'OPERATOR_REQUIRED');
  }
  const broker = rawBrokers.get(req.socket.server);
  const keys = Object.keys(body || {}).sort().join(',');
  const cancelling = keys === 'cancel' && typeof body.cancel === 'string' && /^[a-f0-9]{32}$/.test(body.cancel);
  const validTarget = fixed
    ? keys === 'mode,seat' && ['master', 'advisor'].includes(body.seat)
    : keys === 'mode,projectId,sessionId' && Number.isSafeInteger(body.projectId) && Number.isSafeInteger(body.sessionId);
  if (!cancelling && (!validTarget || !['view', 'input'].includes(body.mode))) {
    return errorResponse(res, 400, 'Choose a live session and a terminal mode.', 'BAD_REQUEST');
  }
  try {
    if (cancelling) {
      broker.cancel(body.cancel, session, fixed);
      return jsonResponse(res, 200, { ok: true });
    }
    const token = authSession.tokenFromRequest(req);
    const authenticated = () => store.authSessions.resolve(token)?.id === session.id &&
      authGate.resolveGateState(_gateConfig, store.authSessions, _gateIngress, () => false) === authGate.GATE_STATES.ARMED;
    const abort = new AbortController();
    res.once('close', () => { if (!res.writableFinished) abort.abort(); });
    if (res.destroyed) return;
    const grant = await broker.mint(fixed ? body : { project, ...body }, session, authenticated, abort.signal);
    if (res.destroyed) return broker.cancel(grant.view, session, fixed);
    return jsonResponse(res, 200, grant);
  } catch {
    if (!res.destroyed) return errorResponse(res, 409, 'Raw terminal unavailable for this session.', 'RAW_UNAVAILABLE');
  }
}

// POST /api/auth/logout — end this session.
//
// Answers 200 whether or not a session was found. A logout that 404s on an
// already-expired cookie tells the caller nothing useful and leaves the cookie
// sitting in the browser; clearing it unconditionally is both simpler and the
// behaviour every client wants. The CSRF check still applies when a session
// DOES resolve — `lib/auth-gate.js` runs it ahead of the exemption list for
// exactly this route.
route('POST', '/api/auth/logout', (req, res) => {
  const token = authSession.tokenFromRequest(req);
  if (req.tcSession) rawBrokers.get(req.socket.server)?.logout(req.tcSession.id);
  if (token) store.authSessions.destroy(token);
  const secure = authSession.isSecureRequest(req);
  res.setHeader('Set-Cookie', [
    authSession.clearCookie({ secure }),
    authSession.clearCsrfCookie({ secure })
  ]);
  jsonResponse(res, 200, { ok: true });
});

// POST /api/auth/set-password — create an install's FIRST account.
//
// Reachable by a signed-out person ONLY while the install is `account-required`
// (`lib/auth-gate.js#ACCOUNT_SETUP_PATH`): `authEnabled` is on and no account
// row exists. That is where every upgraded install lands, since the bcrypt
// `basicAuthHash` Caddy's gate used cannot be verified by scrypt.
//
// WHAT AUTHORISES IT IS REACH, as ADR 0016 decides. No current-password field:
// this server cannot verify the bcrypt hash it holds, and a field it cannot
// check would be theatre. Reach is enough because no code path deletes a user
// row, so this state exists only before an install's first account, and anyone
// who can reach this route then could already reach the install ungated or had
// already passed Caddy's gate. `lib/auth-gate.js#resolveGateState` carries the
// full argument, and the dependency on rows never being deleted.
//
// `basicAuthHash` is deliberately NOT touched. It stays as the fallback
// credential Caddy's gate can be restored with (ADR 0016 addendum).
//
// Policy is `caddy.validateAdminPassword`, the same rules the Caddy credential
// enforced, so the new door is not weaker than the one it replaces. The check
// runs BEFORE any hashing, so a stream of rejected submissions costs no scrypt.
// The hash itself is async and shares the login route's concurrency cap.
route('POST', '/api/auth/set-password', async (req, res, _params, body) => {
  // The gate's verdict for THIS request, carried on `req`. The gate lets a
  // signed-out caller reach this route only in `account-required`, so any other
  // state here means the install is open or the caller is signed in. The
  // account check that matters runs again inside `createFirstAsync`, under a
  // write lock, because another submission or `scripts/reset-admin.js` can land
  // in between.
  if (req.tcGateState !== authGate.GATE_STATES.ACCOUNT_REQUIRED) {
    // Each answer says what is actually true of the install. `armed` and
    // `locked` do have accounts; `open` needs none; `unreadable` cannot say, so
    // it must not claim either.
    if (authGate.isOpen(req.tcGateState)) {
      return errorResponse(res, 409,
        'This install does not require a login, so there is no account to create here.',
        'LOGIN_NOT_REQUIRED');
    }
    if (req.tcGateState === authGate.GATE_STATES.FALLBACK) {
      return _refuseDuringFallback(res, 'create an account');
    }
    if (req.tcGateState === authGate.GATE_STATES.UNREADABLE) {
      return errorResponse(res, 503,
        'TangleClaw cannot read its login state right now, so it cannot create an account. '
        + 'Check the server log.', 'GATE_UNREADABLE');
    }
    return errorResponse(res, 409,
      'An account already exists on this install. Sign in instead.', 'ACCOUNT_EXISTS');
  }
  // Reach authorises the first account only while no account has ever existed.
  // An install that had one and now has none lost its account store outside the
  // code (a deleted or restored database), and by then the Caddyfile may carry
  // no password of its own — the login it relied on is the one that was lost.
  // So the claim is taken only from this machine, on the loopback listener and
  // not through a proxy, which is also where `reset-admin.js --store` runs.
  const directLocal = adminCredential.isLoopbackRemote(req.socket && req.socket.remoteAddress)
    && !authIdentity.cameThroughProxy(req.headers);
  if (!directLocal) {
    let established;
    try {
      established = store.users.accountsEstablished();
    } catch (err) {
      log.error('Refused a first-account submission: could not check whether this install has had an account',
        { error: err.message });
      return errorResponse(res, 503,
        'TangleClaw cannot tell whether this install has had an account, so it cannot create one from here. '
        + 'Check the server log.', 'GATE_UNREADABLE');
    }
    if (established) {
      log.warn('Refused a first-account submission from off this machine: this install has had an account '
        + 'and its account store has none', { proxied: authIdentity.cameThroughProxy(req.headers) });
      return errorResponse(res, 403,
        'This install has had an account, and its account store no longer has one, so the first account '
        + 'can only be created on the machine itself: node scripts/reset-admin.js --store --user <name>. '
        + 'See docs/recovery.md.', 'ACCOUNT_STORE_LOST');
    }
  }
  const payload = body || {};
  const username = typeof payload.username === 'string' ? payload.username.trim() : '';
  const password = typeof payload.password === 'string' ? payload.password : '';
  if (!username) {
    return errorResponse(res, 400, 'Choose a username.', 'BAD_REQUEST');
  }
  const policy = caddy.validateAdminPassword(password, username);
  if (!policy.ok) {
    return errorResponse(res, 400, policy.error, 'WEAK_PASSWORD');
  }

  // Async scrypt, inside the SAME concurrency cap as the login route. Both are
  // reachable signed-out and both put a derivation on libuv's threadpool, which
  // fs and dns share, so they draw on one budget rather than two.
  let created;
  try {
    created = await _withHashSlot(res, 'a first-account submission',
      () => store.users.createFirstAsync(username, password));
  } catch (err) {
    if (err.code === 'ACCOUNT_EXISTS') {
      log.warn('Refused a first-account submission: an account was created first', { username });
      return errorResponse(res, 409,
        'An account already exists on this install. Sign in instead.', 'ACCOUNT_EXISTS');
    }
    throw err;
  }
  if (created.refused) return;
  const user = created.value;
  // Warn, not info: this is the moment an install acquires its only key, and an
  // operator reading the log afterwards must be able to see when, and whether it
  // came through the proxy or from the machine itself.
  log.warn('First account created from the account-setup page', {
    username: user.username,
    proxied: authIdentity.cameThroughProxy(req.headers)
  });

  // The account's first recovery codes, shown once by the page that asked. A
  // failure here must not undo the account that was just created — the person
  // is signed in and can generate codes in Settings — so it is logged and
  // reported as `recoveryCodes: null` rather than turned into a 500 that would
  // read as "the account was not created".
  let codes = null;
  try {
    codes = store.recoveryCodes.replaceForUser(user.id).map(recoveryCodes.formatCode);
  } catch (err) { // prawduct:allow prawduct/broad-except -- the account already exists; any failure is logged and reported as no codes
    log.error('Could not generate recovery codes for the first account', {
      username: user.username, error: err.message
    });
  }

  const session = _signIn(req, res, user);
  jsonResponse(res, 200, { username: user.username, csrfToken: session.csrfToken, recoveryCodes: codes });
});

// POST /api/auth/add-login — turn TangleClaw's login on for an install that has none.
//
// The way back from the choice of no login made during setup (ADR 0009's
// opt-out, ruled 2026-09-10: a login is addable later from global settings),
// and from an install whose account was made at a terminal while the login was
// off. It turns `authEnabled` on and nothing else. The account is not created
// here: with none, the gate becomes `account-required` and `/login` serves the
// first-account page, which already creates it, signs the person in and shows
// the recovery codes once. With one, `/login` asks for it. So the settings page
// sends the browser to `/login` and this route never touches a password.
//
// Allowed only while the gate is `open`, because that is the state in which it
// authorises itself: whoever can reach an open install already has its shell,
// the reason the first-account screen is reachable signed out (ADR 0016).
// Turning a login ON opens nothing. What it can do wrong is strand the person
// who pressed it, so it is refused where the next page could not let them in:
// an install that has had an account and lost it, from off this machine, where
// the first-account page refuses with ACCOUNT_STORE_LOST.
//
// The saved config loses `loginOptOutAt`: once a login is on, "the operator chose
// no login" is no longer true of the install, and `store.config.save` clears it.
route('POST', '/api/auth/add-login', (req, res) => {
  if (!authGate.isOpen(req.tcGateState)) {
    if (req.tcGateState === authGate.GATE_STATES.FALLBACK) {
      return _refuseDuringFallback(res, 'turn the login on');
    }
    if (req.tcGateState === authGate.GATE_STATES.UNREADABLE) {
      return errorResponse(res, 503,
        'TangleClaw cannot read its login state right now, so it cannot turn the login on. '
        + 'Check the server log.', 'GATE_UNREADABLE');
    }
    return errorResponse(res, 409,
      'TangleClaw\'s login is already on for this install.', 'LOGIN_ALREADY_ON');
  }
  const config = store.config.load();
  if (config.setupComplete !== true) {
    return errorResponse(res, 409,
      'Setup is not finished. Choose the login in the setup wizard.', 'SETUP_NOT_COMPLETE');
  }
  let presence;
  let established;
  try {
    presence = store.authSessions.accountPresence();
    established = store.users.accountsEstablished();
  } catch (err) {
    log.error('Refused to turn the login on: could not read the account store', { error: err.message });
    return errorResponse(res, 503,
      'TangleClaw cannot read its account store, so it cannot tell whether you could sign in afterwards. '
      + 'Check the server log.', 'GATE_UNREADABLE');
  }
  const directLocal = adminCredential.isLoopbackRemote(req.socket && req.socket.remoteAddress)
    && !authIdentity.cameThroughProxy(req.headers);
  if (!presence.exists && established && !directLocal) {
    return errorResponse(res, 403,
      'This install has had an account, and its account store no longer has one, so turning the login on '
      + 'from here would leave a sign-in page that cannot create one. Run '
      + 'node scripts/reset-admin.js --store --user <name> on the machine itself. See docs/recovery.md.',
      'ACCOUNT_STORE_LOST');
  }
  if (presence.exists && !presence.loginable) {
    return errorResponse(res, 409,
      'Every account on this install is disabled, so turning the login on would leave no one able to sign in. '
      + 'Run node scripts/reset-admin.js --store --user <name> on the machine to re-enable one first.',
      'NO_LOGINABLE_ACCOUNT');
  }
  // Saving with the login on clears `loginOptOutAt` (`store.config.save`).
  config.authEnabled = true;
  store.config.save(config);
  log.warn('TangleClaw\'s login was turned on from settings', {
    accountExists: presence.exists, proxied: authIdentity.cameThroughProxy(req.headers)
  });
  jsonResponse(res, 200, { loginEnabled: true, accountExists: presence.exists, next: '/login' });
});

// ── Recovery codes (#1420, ADR 0016 "The ruling") ──
//
// A code resets one account's password once, from anywhere the login page can be
// reached. That is a second way past the password, accepted by the operator for
// installers for whom "SSH in and run a script" is no recovery at all, and every
// choice below keeps it worth exactly that:
//
//   - redemption is exempt from the gate only while `armed`
//     (`lib/auth-gate.js#RECOVERY_PATHS`);
//   - a wrong code, a used code and a disabled account's code get one answer
//     (`store.recoveryCodes#peek` is one query for all three);
//   - failures are counted per client and refused past a limit;
//   - a redemption ends every session the account holds, is logged at warn, and
//     raises a notice on the account's dashboard;
//   - minting codes needs the current PASSWORD, not only a session, because a
//     stolen cookie that could mint codes would leave the thief a key that
//     survives the operator's next password change.

// Failed redemptions per client. Only failures count, so the operator's own
// success is never slowed. The code's 125 bits already make guessing hopeless;
// this bounds the log and CPU a flood can cost, and it is per client so one
// flood cannot lock everyone else out of recovery.
const _recoveryFailures = recoveryCodes.createFailureLimiter();

/**
 * Who is redeeming: the limiter's key, and a readable origin for the log and
 * the dashboard notice.
 * @param {http.IncomingMessage} req
 * @returns {{ key: string, from: string }}
 */
function _recoveryClient(req) {
  const client = recoveryCodes.clientKey(req.socket, req.headers, adminCredential.isLoopbackRemote);
  const from = client.proxied ? `${client.address} (through the proxy)` : (client.address || 'unknown');
  return { key: client.key, from };
}

/**
 * Whether a browser request positively vouches for being same-origin.
 *
 * The perimeter's cross-site guard refuses `Sec-Fetch-Site: cross-site` and lets
 * `same-site` and an absent header through, which is right for the whole API: a
 * non-browser caller sends neither header and is not a forgery vector. This is
 * the POSITIVE form, for the one route that runs with no login behind it — there
 * the absence of a refusal is not the same as evidence, so `same-site` (a
 * sibling subdomain) and a missing `Origin` are both refused rather than assumed
 * friendly.
 *
 * The `Origin`-vs-`Host` comparison itself is `_isSameOriginUpgrade`'s, not a
 * second one: it parses both sides rather than splitting on `':'` (an IPv6
 * literal `Host` is bracketed) and compares HOSTNAMES, deliberately dropping
 * the port, because this dashboard is reached over https through Caddy on one
 * port and over http directly on another. A private copy comparing `host` would
 * have answered differently for the same request — an operator behind an
 * ingress that rewrites the port would have had the terminal socket connect and
 * this button refuse.
 *
 * @param {http.IncomingMessage} req - The request
 * @param {string} [what='A recovery clear'] - The write being attempted, for the refusal message.
 * @returns {{ok: true}|{ok: false, error: string, code: string}}
 */
function _isSameOriginClear(req, what = 'A recovery clear') {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') {
    return {
      ok: false,
      code: 'CROSS_SITE_FORBIDDEN',
      error: `${what} must come from this server's own dashboard; this request reported itself as "${site}".`
    };
  }
  const origin = req.headers.origin;
  if (!origin) {
    return {
      ok: false,
      code: 'CROSS_SITE_FORBIDDEN',
      error: `${what} must come from this server's own dashboard, and this request carried no Origin.`
    };
  }
  if (!req.headers.host || !_isSameOriginUpgrade(origin, req.headers.host)) {
    return {
      ok: false,
      code: 'CROSS_SITE_FORBIDDEN',
      error: `${what} must come from this server's own dashboard; that Origin is not `
        + `"${req.headers.host || 'this host'}".`
    };
  }
  // The independent check (#864): the two headers above agree with each other
  // even when an attacker controls DNS, because both describe the same name.
  if (!_hostIsAllowed(req.headers.host)) {
    return {
      ok: false,
      code: 'HOST_NOT_ALLOWED',
      error: 'That host is not a name this install serves.'
    };
  }
  return { ok: true };
}

/**
 * Whether a `GET` on an install with no login came from this server's own
 * dashboard (#4134).
 *
 * `_isSameOriginClear` cannot answer that for a read: browsers put no `Origin`
 * on a same-origin `GET`, so it refuses the dashboard's own. A request that does
 * carry an `Origin` is still asked exactly that. Without one, the browser's
 * `Sec-Fetch-Site` decides, and only `same-origin` will do. A browser sends that
 * header to HTTPS and to localhost only, so a dashboard opened by address on
 * plain HTTP has neither, and there the `Referer` must name this host. It is
 * never asked once `Sec-Fetch-Site` has said something else.
 *
 * The allowed-host check holds for all three, for the reason given there: a name
 * an attacker points at this machine makes `Host` agree with the rest.
 *
 * For a read alone. A write always carries an `Origin`, so one without it is
 * refused, and nothing here may soften that.
 * @param {http.IncomingMessage} req - The request
 * @param {string} what - The read being attempted, for the refusal message.
 * @returns {{ok: true}|{ok: false, error: string, code: string}}
 */
function _isSameOriginRead(req, what) {
  const { origin, host, referer, 'sec-fetch-site': site } = req.headers;
  if (origin !== undefined) return _isSameOriginClear(req, what);
  const refuse = (code, error) => ({ ok: false, code, error });
  const own = `${what} must come from this server's own dashboard`;
  if (site !== undefined) {
    if (site !== 'same-origin') return refuse('CROSS_SITE_FORBIDDEN', `${own}; this request reported itself as "${site}".`);
  } else if (!referer) {
    return refuse('CROSS_SITE_FORBIDDEN', `${own}, and this request did not say which page sent it.`);
  } else if (!host || !_isSameOriginUpgrade(referer, host)) {
    return refuse('CROSS_SITE_FORBIDDEN', `${own}; the page that sent it is not on "${host || 'this host'}".`);
  }
  if (!_hostIsAllowed(host)) return refuse('HOST_NOT_ALLOWED', 'That host is not a name this install serves.');
  return { ok: true };
}

/**
 * Refuse a login-management request while TangleClaw's login is stood down
 * behind Caddy's gate. Every such request would act on a login that is not in
 * force, and the operator's next step is at the terminal, not here.
 * @param {http.ServerResponse} res
 * @param {string} action - What was asked, e.g. `create an account`.
 * @returns {void}
 */
function _refuseDuringFallback(res, action) {
  errorResponse(res, 409, `TangleClaw's login is stood down behind Caddy's password (fallback), so it cannot ${action} `
    + 'right now. Fix the login, then run node scripts/gate-fallback.js --undo at a terminal on the machine.',
  'GATE_FALLBACK');
}

/**
 * Admit only a signed-in operator to a route that grants or approves authority
 * over sessions (#2378). The operator checks that guard such routes admit,
 * while no login is in force (`open`, `fallback`), by the request's shape: a browser's headers or
 * the dashboard's marker, which any process on the host can send, a project
 * session included. That cannot authorize a session to be granted something,
 * so such a route asks for the one thing a shape cannot carry: a session the
 * login gate issued. Called by the dispatcher for a route registered with
 * `signedInOperator`, and by a handler for a branch of one that is not wholly
 * such a route; in both, only once the caller has been admitted as the
 * operator, so a project or the Project Master never meets it.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {{action: string, logLine?: string, refusal?: string}} demand - `action` is
 *   what was asked, as a verb phrase (`grant a coordinator role`). `refusal`, where a
 *   route shipped its own, replaces the 403's message and is answered in `fallback`
 *   too; `logLine` replaces the warn line.
 * @returns {boolean} true when the request carries the operator's signed-in session
 */
function _requireSignedInOperator(req, res, demand) {
  if (req.tcSession) return true;
  const stoodDownBehindCaddy = req.tcGateState === authGate.GATE_STATES.FALLBACK && !demand.refusal;
  const code = stoodDownBehindCaddy ? 'GATE_FALLBACK' : 'LOGIN_GATE_REQUIRED';
  log.warn(demand.logLine || `A request to ${demand.action} was refused: no signed-in operator`, {
    code, method: req.method, path: reqUrl(req).pathname, gateState: req.tcGateState || null
  });
  if (stoodDownBehindCaddy) {
    _refuseDuringFallback(res, demand.action);
    return false;
  }
  errorResponse(res, 403, demand.refusal || `Only a signed-in operator can ${demand.action}, and this request `
    + 'carries no sign-in: with no login in force nothing would establish that the sender is the operator. Turn '
    + 'TangleClaw\'s login on, sign in, and send the request again. Nothing was changed.', 'LOGIN_GATE_REQUIRED');
  return false;
}

/**
 * Refuse a recovery request on an install where no code can succeed, saying what
 * is actually true of it.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @returns {boolean} true when a refusal was sent
 */
function _refuseRecoveryOutsideArmed(req, res) {
  if (req.tcGateState === authGate.GATE_STATES.ARMED) return false;
  if (authGate.isOpen(req.tcGateState)) {
    errorResponse(res, 409, 'This install does not require a login, so there is no password to recover.',
      'LOGIN_NOT_REQUIRED');
  } else if (req.tcGateState === authGate.GATE_STATES.FALLBACK) {
    _refuseDuringFallback(res, 'check a recovery code');
  } else if (req.tcGateState === authGate.GATE_STATES.UNREADABLE) {
    errorResponse(res, 503, 'TangleClaw cannot read its login state right now, so it cannot check a '
      + 'recovery code. Check the server log.', 'GATE_UNREADABLE');
  } else {
    errorResponse(res, 409, 'No account on this install can be recovered with a code. '
      + 'Run node scripts/reset-admin.js at a terminal on the machine.', 'RECOVERY_UNAVAILABLE');
  }
  return true;
}

// POST /api/auth/recover — set a new password with a one-time recovery code.
//
// Order is argued:
//   1. Not `armed` → refuse. The gate normally challenges first; the fleet
//      carve-out can still reach here in any state.
//   2. The per-client failure limit, before anything is read.
//   3. Both fields present — a 400 that reads nothing and costs no failure.
//   4. The code (`peek`, no side effect). Unknown, used, or a disabled
//      account's → the one answer, counted as a failure.
//   5. Password policy, which needs the account's username. Reached only by
//      someone already holding a valid code, and the code is not consumed.
//   6. Hash the new password off the event loop, inside the login cap.
//   7. `redeem` re-checks the code under the write lock and applies everything
//      at once; a code used in between gets the step-4 answer.
//   8. Sign the redeemer in through `_signIn`.
route('POST', '/api/auth/recover', async (req, res, _params, body) => {
  if (_refuseRecoveryOutsideArmed(req, res)) return;
  const client = _recoveryClient(req);
  if (_recoveryFailures.isLimited(client.key)) {
    log.warn('Refused a recovery attempt: too many failures from this client', { from: client.from });
    res.setHeader('Retry-After', '900');
    return errorResponse(res, 429,
      'Too many recovery attempts from here. Wait a few minutes and try again.', 'RECOVERY_RATE_LIMITED');
  }
  const payload = body || {};
  const code = typeof payload.code === 'string' ? payload.code : '';
  const password = typeof payload.password === 'string' ? payload.password : '';
  if (!code || !password) {
    return errorResponse(res, 400, 'Enter a recovery code and a new password.', 'BAD_REQUEST');
  }

  // ONE message and ONE code for an unknown, used or disabled-account code —
  // "wrong" and "already used" must not be told apart.
  const deny = () => {
    _recoveryFailures.recordFailure(client.key);
    log.warn('Recovery code refused', { from: client.from });
    return errorResponse(res, 401, 'That recovery code is not valid.', 'INVALID_RECOVERY_CODE');
  };
  const holder = store.recoveryCodes.peek(code);
  if (!holder) return deny();

  const policy = caddy.validateAdminPassword(password, holder.username);
  if (!policy.ok) return errorResponse(res, 400, policy.error, 'WEAK_PASSWORD');

  const hashed = await _withHashSlot(res, 'a recovery-code redemption',
    () => passwordHashing.hashPasswordAsync(password));
  if (hashed.refused) return;
  const redeemed = store.recoveryCodes.redeem(code, hashed.value, client.from);
  if (!redeemed) return deny();

  const user = { id: redeemed.id, username: redeemed.username };
  const session = _signIn(req, res, user);
  jsonResponse(res, 200, { username: user.username, remaining: redeemed.remaining, csrfToken: session.csrfToken });
});

/**
 * The signed-in session an account-management route acts for, or null after
 * sending the refusal. An `open` install resolves no session at all, so the
 * answer there says a login is not in use.
 *
 * Shared by every route that manages the signed-in account — recovery codes,
 * the password, signing out everywhere — so the three refusals read the same
 * wherever they are met, and a local tool that reaches one of these routes past
 * the gate with no session is refused by the route rather than by luck.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {object} words
 * @param {string} words.notRequired - The 409's message on an open install
 * @param {string} words.action - What was asked, e.g. `manage recovery codes`
 * @returns {object|null}
 */
function _accountSession(req, res, words) {
  if (req.tcSession) return req.tcSession;
  if (authGate.isOpen(req.tcGateState)) {
    errorResponse(res, 409, words.notRequired, 'LOGIN_NOT_REQUIRED');
  } else if (req.tcGateState === authGate.GATE_STATES.FALLBACK) {
    _refuseDuringFallback(res, words.action);
  } else {
    errorResponse(res, 401, `Sign in to ${words.action}.`, 'UNAUTHENTICATED');
  }
  return null;
}

/**
 * {@link _accountSession} with the recovery-code routes' words.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @returns {object|null}
 */
function _recoveryCodesSession(req, res) {
  return _accountSession(req, res, {
    notRequired: 'Recovery codes belong to a login, and this install does not require one.',
    action: 'manage recovery codes'
  });
}

// GET /api/auth/recovery-codes — how many unused codes the signed-in account
// holds, and any redemption it has not acknowledged. Never a code: codes exist
// in the clear only in the response that minted them.
route('GET', '/api/auth/recovery-codes', (req, res) => {
  const session = _recoveryCodesSession(req, res);
  if (!session) return;
  jsonResponse(res, 200, Object.assign(store.recoveryCodes.status(session.userId), {
    notice: store.recoveryCodes.pendingNotice(session.userId)
  }));
});

// POST /api/auth/recovery-codes — replace the signed-in account's codes.
//
// Requires the current password in the body: a session alone must not mint a
// key that outlives a password change. Verified with the login route's
// equal-cost `verifyAsync`, inside the same concurrency cap. A wrong password
// is logged at warn under its own message, as a refused password change is.
route('POST', '/api/auth/recovery-codes', async (req, res, _params, body) => {
  const session = _recoveryCodesSession(req, res);
  if (!session) return;
  const password = body && typeof body.password === 'string' ? body.password : '';
  if (!password) {
    return errorResponse(res, 400, 'Enter your current password to generate new codes.', 'BAD_REQUEST');
  }
  const reauth = await _withHashSlot(res, 'minting recovery codes',
    () => store.users.verifyAsync(session.username, password));
  if (reauth.refused) return;
  const verified = reauth.value;
  if (!verified) {
    log.warn('Refused new recovery codes: the password did not match', { username: session.username });
    return errorResponse(res, 403, 'That password did not match.', 'REAUTH_FAILED');
  }
  let codes;
  try {
    codes = store.recoveryCodes.replaceForUser(verified.id);
  } catch (err) {
    if (err.code === 'NO_SUCH_ACCOUNT') {
      return errorResponse(res, 409, 'This account cannot hold recovery codes.', 'NO_SUCH_ACCOUNT');
    }
    throw err;
  }
  jsonResponse(res, 200, { codes: codes.map(recoveryCodes.formatCode), remaining: codes.length });
});

// POST /api/auth/recovery-codes/acknowledge — clear the signed-in account's
// redemption notice. The one way it goes away besides regenerating the codes.
route('POST', '/api/auth/recovery-codes/acknowledge', (req, res) => {
  const session = _recoveryCodesSession(req, res);
  if (!session) return;
  jsonResponse(res, 200, { cleared: store.recoveryCodes.clearNotice(session.userId) });
});

// ── Account self-service (#1457, #1463) ──

// POST /api/auth/password — change the signed-in account's password.
//
// Order is argued:
//   1. A session (`_accountSession`). The route is not on the gate's exemption
//      list, so the gate has already required the session and its CSRF token.
//   2. Both fields present — a 400 that costs no hashing.
//   3. Policy on the NEW password, before any hashing, so a stream of rejected
//      submissions costs no scrypt. The same rules as every surface that sets
//      one (`caddy.validateAdminPassword`).
//   4. `users.changePasswordFromSession`, inside ONE hash slot: verify the
//      CURRENT password and hash the new one, then, under the write lock and
//      only if neither the stored hash nor this session changed meanwhile, set
//      the password, end the account's other sessions and replace this one.
//      A session alone must not be able to change the password: a stolen
//      cookie that could would lock the owner out of their own account.
//   5. Set the replacement session's cookies, so this browser stays signed in
//      and a copy of its old cookie does not.
//
// A wrong current password answers 403 `REAUTH_FAILED`, as minting recovery
// codes does — not 401, which the dashboard reads as "your session is gone"
// and leaves the page for. It is logged at warn under its own message: a run of
// them is someone with a session guessing at the password, which a generic
// verify-failed line would hide among ordinary mistyped sign-ins.
route('POST', '/api/auth/password', async (req, res, _params, body) => {
  const session = _accountSession(req, res, {
    notRequired: 'This install does not require a login, so there is no password to change.',
    action: 'change your password'
  });
  if (!session) return;
  const payload = body || {};
  const current = typeof payload.currentPassword === 'string' ? payload.currentPassword : '';
  const next = typeof payload.newPassword === 'string' ? payload.newPassword : '';
  if (!current || !next) {
    return errorResponse(res, 400, 'Enter your current password and a new one.', 'BAD_REQUEST');
  }
  const policy = caddy.validateAdminPassword(next, session.username);
  if (!policy.ok) return errorResponse(res, 400, policy.error, 'WEAK_PASSWORD');

  const attempt = await _withHashSlot(res, 'a password change',
    () => store.users.changePasswordFromSession(session, current, next));
  if (attempt.refused) return;
  const outcome = attempt.value;
  if (outcome.status === 'bad-password') {
    log.warn('Refused a password change: the current password did not match', { username: session.username });
    return errorResponse(res, 403, 'That current password did not match.', 'REAUTH_FAILED');
  }
  if (outcome.status === 'stale') {
    log.warn('Refused a password change: the password or this session changed while it was being checked',
      { username: session.username });
    return errorResponse(res, 409,
      'Your password or your session changed while this was being checked, so nothing was changed. '
      + 'Reload and try again.', 'PASSWORD_CHANGE_STALE');
  }
  const secure = authSession.isSecureRequest(req);
  res.setHeader('Set-Cookie', [
    authSession.serializeCookie(outcome.session.token, { secure }),
    authSession.serializeCsrfCookie(outcome.session.csrfToken, { secure })
  ]);
  jsonResponse(res, 200, {
    ok: true, otherSessionsEnded: outcome.sessionsEnded, csrfToken: outcome.session.csrfToken
  });
});

// POST /api/auth/logout-everywhere — end every session the signed-in account
// holds, this one included, and clear this browser's cookies.
//
// Unlike `POST /api/auth/logout` this is NOT on the gate's exemption list: it
// acts on sessions other than the one presenting it, so it needs a live session
// and the CSRF token like any other write. No password: the worst a stolen
// cookie does with it is sign the owner out, and the owner — on a lost or
// borrowed device's behalf — needs it to be one click.
route('POST', '/api/auth/logout-everywhere', (req, res) => {
  const session = _accountSession(req, res, {
    notRequired: 'This install does not require a login, so there is no session to end.',
    action: 'sign out everywhere'
  });
  if (!session) return;
  rawBrokers.get(req.socket.server)?.logoutUser(session.userId);
  const ended = store.authSessions.destroyForUser(session.username);
  store.viewAccess.endForApprover(session.userId);
  log.warn('Signed out everywhere', { username: session.username, sessionsEnded: ended });
  const secure = authSession.isSecureRequest(req);
  res.setHeader('Set-Cookie', [
    authSession.clearCookie({ secure }),
    authSession.clearCsrfCookie({ secure })
  ]);
  jsonResponse(res, 200, { ok: true, sessionsEnded: ended });
});

// View-only access: asking for it, approving it, collecting it (#3836).
require('./lib/routes/view-access').register({
  requireSignedInOperator: _requireSignedInOperator, withHashSlot: _withHashSlot
});

// GET /api/auth/me — who this request is, and whether a login is required.
//
// Built from the SESSION and never from the user row. ADR 0016 records why:
// `store.users.getByName` returns the password hash, because its only caller is
// the one about to verify a password against it. A route that answered from
// that row would be one careless spread away from serving a credential.
//
// Answers 200 with `authenticated: false` rather than 401 when the gate is off,
// because "no login is required here" is a successful answer to the question
// the dashboard is asking. It stays reachable signed out while the gate IS on
// (`lib/auth-gate.js` LOGIN_SURFACE_PATHS): the sign-in page reads `gateState`
// here to say why a sign-in cannot work, and whether a recovery code can.
route('GET', '/api/auth/me', (req, res) => {
  const session = req.tcSession;
  // Both branches read the verdict `handleRequest` already reached, never a
  // fresh one: one request, one answer.
  const gateActive = req.tcGateActive === true;
  const gateState = req.tcGateState;
  if (!session) {
    return jsonResponse(res, 200, {
      authenticated: false,
      gateActive,
      gateState,
      username: null,
      csrfToken: null,
      // An OPEN install has no session and therefore no CSRF token, which left
      // its dashboard with nothing to prove it was this server's page. One is
      // minted here, for the one route that needs it. `null` everywhere else,
      // including `armed` signed out: a token that means "this page came from
      // this server" is worth nothing where a session token already says more.
      openInstallToken: authGate.isOpen(gateState) ? openInstallToken.mint() : null
    });
  }
  jsonResponse(res, 200, {
    authenticated: true,
    gateActive,
    gateState,
    username: session.username,
    csrfToken: session.csrfToken,
    openInstallToken: null
  });
});

// GET /api/auth/credential — what the settings surface may offer, and why not.
//
// Answered BEFORE the operator types anything, so the form is never rendered for
// an install that cannot use it. The refusal reasons are the same ones the POST
// returns, from the same predicate, so the two can never disagree about a machine
// between rendering the form and submitting it — the failure this chunk's sibling
// (the wizard step list) already had to fix once.
route('GET', '/api/auth/credential', (req, res) => {
  const config = store.config.load();
  const ingressState = caddy.classifyIngressState();
  const check = adminCredential.canChangeCredential(
    config, ingressState, caddy.detectCaddy().available,
    adminCredential.isLoopbackRemote(req.socket && req.socket.remoteAddress),
    req.tcGateState);
  jsonResponse(res, 200, {
    changeable: check.allowed,
    // Same spelling the POST's refusal uses, from the same translator — a client
    // comparing the two must never see one state under two names.
    code: adminCredential.httpCode(check.code),
    reason: check.reason,
    remedy: check.remedy,
    // The username currently in force, read from the FILE rather than from
    // config, because the change itself resolves its target from the file and the
    // two can drift (ADR 0009's amendment names that state). Showing config's
    // copy would name one account in the form and re-hash a different one.
    // Never the hash: it is a credential, and the redacted config API withholds
    // it for the same reason.
    user: check.allowed ? ingressState.user : null
  });
});

// POST /api/auth/credential — change the admin username/password after setup.
//
// The ONLY route that writes a credential outside first-run setup and the
// terminal recovery tool. `PATCH /api/config` deliberately no longer accepts
// these fields: a guarded front door beside an unguarded side one is not a gate,
// and that side door was reachable unauthenticated on an ungated install.
//
// It may CHANGE a credential and never create or blank one. Creating is recovery
// and belongs at a terminal, because a reset that lives behind the gate cannot
// help someone the gate has locked out; blanking would be a second route to "no
// password", and the Direction allows exactly one.
//
// There is no "current password" field, and its absence is a finding rather than
// an oversight: `caddy hash-password` has no verify mode and no `--salt`, so a
// stored bcrypt hash cannot be reproduced for comparison, and Node's stdlib has
// no bcrypt. The server cannot check a typed current password, and a field that
// does not verify is theatre. What authenticates this request is that Caddy
// already did — which is exactly why the guard below refuses whenever no gate is
// in force.
route('POST', '/api/auth/credential', (req, res, _params, body) => {
  // parseBody resolves null for an empty request, so every field read below would
  // throw on a bodyless POST — a 500 that reads as "the server broke" for what is
  // simply a malformed request.
  const payload = body || {};
  const config = store.config.load();
  const ingressState = caddy.classifyIngressState();
  // Both routes ask the same predicate the same way, including the socket — a
  // GET that discloses the username to a caller the POST would refuse is the
  // client-vs-server disagreement this surface already had to fix once.
  const check = adminCredential.canChangeCredential(
    config, ingressState, caddy.detectCaddy().available,
    adminCredential.isLoopbackRemote(req.socket && req.socket.remoteAddress),
    req.tcGateState);
  if (!check.allowed) {
    return errorResponse(res, 409, `${check.reason} ${check.remedy}`, adminCredential.httpCode(check.code));
  }

  // The username is NOT changeable here, and the field is read-only in the UI for
  // the same reason: `caddy.replaceBasicAuthCredential` takes a username as a
  // SELECTOR of which credential line to re-hash, and writes back the matched
  // name. A rename would therefore leave the gate on the old username while config
  // recorded the new one — a config-vs-gate divergence, which is the failure this
  // whole chunk exists to prevent. Renaming is a `reset-admin.js` job.
  //
  // Resolved from the LIVE FILE rather than from config, because those two drift
  // (ADR 0009's amendment names that state) and the file is what the gate
  // enforces. A caller sending a different name is refused, not obeyed.
  const user = typeof payload.user === 'string' ? payload.user.trim() : '';
  if (payload.user !== undefined && !user) {
    return errorResponse(res, 400, 'A username is required', 'BAD_REQUEST');
  }
  const password = typeof payload.password === 'string' ? payload.password : '';
  // Validated against the username IN FORCE, not the one the caller sent. The UI
  // deliberately sends no `user` — the field is read-only and the server resolves
  // the target itself — so validating against the request's copy left the
  // no-username-in-password rule inert on every request the product actually
  // makes. Setup enforces that rule; a change surface that did not would let the
  // rule be escaped simply by changing the password afterwards.
  //
  // From the FILE, for the same reason the GET reads the file: config and the
  // live gate drift (ADR 0009's amendment names that state), and the guard above
  // requires both to be non-empty without requiring them to AGREE. Taking
  // config's copy would check the password against a name that is not the login
  // in force — accepting, in exactly the drift case, a password containing the
  // real username that setup would have refused.
  const pwCheck = caddy.validateAdminPassword(password, user || ingressState.user);
  if (!pwCheck.ok) {
    return errorResponse(res, 400, pwCheck.error, 'BAD_REQUEST');
  }

  let hash;
  try {
    hash = caddy.hashPassword(password);
  } catch (err) {
    // Never the plaintext; the message is the caddy failure, not the secret.
    log.error('Admin credential hashing failed', { error: err.message });
    return errorResponse(res, 500, `Could not hash the password: ${err.message}`, 'HASH_FAILED');
  }

  const result = adminCredential.applyCredentialChange({
    caddyfilePath: caddy.getCaddyfilePath(),
    // Undefined when the caller sent none: the module then resolves the single
    // credential in the file itself.
    user: user || undefined,
    hash,
    uid: process.getuid(),
    stamp: new Date().toISOString().replace(/[:.]/g, '-'),
    // The reply to this request travels back through the very Caddy that has to
    // restart, so restarting it first tears down the connection carrying the
    // reply: the change succeeds and the browser is told the network failed.
    // Deferred to after the response is flushed, below.
    reload: false
  });

  if (result.code === adminCredential.CREDENTIAL_CODES.RENAME_UNSUPPORTED) {
    // Nothing was written. Says which name IS in force, because the caller's whole
    // problem is that it disagrees with what they sent.
    return errorResponse(res, 400,
      `The username cannot be changed here — ${result.error}. `
      + 'Run `node scripts/reset-admin.js` at a terminal to change it.',
      adminCredential.httpCode(result.code));
  }
  if (result.code === adminCredential.CREDENTIAL_CODES.DIVERGED) {
    // The gate carries the NEW password and config still records the old one, and
    // the restore that should have undone it failed too. Says which password is
    // live, because that is the one thing the operator needs in the next minute.
    log.error('Admin credential change left the gate and config disagreeing',
      { error: caddy.redactHashes(result.error) });
    return errorResponse(res, 500,
      'The new login was written to Caddy but could not be recorded, and the previous '
      + 'Caddy config could not be put back. The NEW password is the one in force. '
      + 'Run `node scripts/reset-admin.js` at a terminal on this machine to settle it.',
      adminCredential.httpCode(result.code));
  }
  if (result.code === adminCredential.CREDENTIAL_CODES.GATE_BROKEN) {
    // The credential did not change — but the write that failed could not be
    // undone either, so the live Caddyfile is whatever it left behind and may not
    // load. "Nothing was changed" would be true about the password and dangerously
    // misleading about the ingress, on the one path where the operator is about to
    // lose the dashboard entirely.
    log.error('The Caddyfile could not be written or restored; the live gate may be broken',
      { error: caddy.redactHashes(result.error), backup: result.backup });
    return errorResponse(res, 500,
      'Your login was NOT changed, but the Caddy config could not be written or put back, so the '
      + `ingress may now be broken. A copy of the original is at ${result.backup} — restore it at a `
      + 'terminal on this machine, or run `node scripts/reset-admin.js`.',
      adminCredential.httpCode(result.code));
  }
  if (!result.ok) {
    // The gate and the recorded credential are both untouched — applyCredentialChange
    // restores the original before returning, whether the write was rejected by
    // `caddy validate` or the config could not be recorded afterwards. Redacted
    // for the same reason the cutover's is: `caddy validate` output quotes the
    // offending line, and that line carries a hash.
    log.warn('Admin credential change did not complete; nothing was changed',
      { code: result.code, error: caddy.redactHashes(result.error) });
    // Three failures that all leave the login unchanged, said three ways, because
    // they send the operator to three different places. Blaming Caddy's parser
    // for a full disk is a false report of the same family as the rest.
    const CODES = adminCredential.CREDENTIAL_CODES;
    const detail = {
      [CODES.CONFIG_WRITE_FAILED]: 'The new login could not be recorded, so nothing was changed.',
      [CODES.WRITE_FAILED]: 'The Caddy config could not be written, so nothing was changed. '
        + 'This is usually a full disk or a permissions problem, not the password.'
    }[result.code] || 'The new login was rejected by Caddy, so nothing was changed.';
    return errorResponse(res, 400, detail, adminCredential.httpCode(result.code));
  }

  log.info('Admin credential changed; reloading Caddy once this response is out',
    { user: result.user });

  // The restart is hung off `finish` — after the response has left this process —
  // and never before it. What cannot be reported is the reload's OUTCOME: by the
  // time it is known, every further request needs the new password, so there is no
  // response left to carry it. That is why `reloadCommand` ships unconditionally
  // rather than only on failure: it is the operator's recourse for the one case
  // this route cannot tell them about, a restart that did not happen.
  // Asynchronous, because a synchronous restart here holds the event loop for as
  // long as launchd takes — every unrelated request queued behind a Caddy restart.
  // `close`, not `finish`: finish fires only when the response was fully sent, so
  // a client that aborts mid-reply would leave the credential changed on disk and
  // Caddy never reloaded — the old password still opening the door, with nothing
  // reporting it. close fires either way, and after finish when both do.
  res.on('close', () => {
    adminCredential.reloadCaddyAsync(process.getuid(), (reload) => {
      if (reload.ok) {
        log.info('Caddy reloaded; the new login is in force');
      } else {
        log.error('Caddy could not be reloaded, so the OLD login is still in force',
          { error: reload.error, reloadCommand: reload.command });
      }
    });
  });

  jsonResponse(res, 200, {
    ok: true,
    // The name the GATE carries, which is authoritative — not the one that was sent.
    user: result.user,
    // The change is on disk and Caddy restarts as this response leaves, so the
    // next request is challenged. Unconditional now, and honestly so: it is a
    // statement about what has been done, not a claim about a restart this
    // response is racing.
    signedOut: true,
    // What to run if the sign-in prompt never comes — the only symptom the
    // operator can observe of a reload that failed after this reply was sent.
    reloadCommand: result.reloadCommand
  });
});

// POST /api/caddy-drift/resolve — the Caddy Drift banner's two actions
// (#1415): `{ action: 'restore-baseline' }` overwrites the live Caddyfile
// with the secure content TangleClaw's generator would produce;
// `{ action: 'acknowledge', findings }` only records what the operator just
// acknowledged, no Caddyfile write.
//
// `restore-baseline` reuses the credential route's own write-then-reload
// shape immediately above: `writeValidatedCaddyfile` takes a timestamped
// backup, writes, `caddy validate`s, and restores the backup on a validation
// failure (never half-done); the reload is deferred to `res.on('close', ...)`
// for the same reason the credential route defers it — this response travels
// back through the very Caddy process the reload restarts, so reloading
// inline would tear down the connection carrying the reply.
route('POST', '/api/caddy-drift/resolve', (req, res, _params, body) => {
  const payload = body || {};
  const action = payload.action;
  if (action !== 'restore-baseline' && action !== 'acknowledge') {
    return errorResponse(res, 400, "action must be 'restore-baseline' or 'acknowledge'", 'BAD_REQUEST');
  }

  if (action === 'acknowledge') {
    const findings = Array.isArray(payload.findings) ? payload.findings : [];
    serverInfo.acknowledgeCaddyDrift(findings);
    return jsonResponse(res, 200, { ok: true });
  }

  const config = store.config.load();
  const caddyfilePath = caddy.getCaddyfilePath();
  let liveContent;
  try {
    liveContent = fs.readFileSync(caddyfilePath, 'utf8');
  } catch (err) {
    return errorResponse(res, 500, `The live Caddyfile could not be read: ${err.message}`, 'READ_FAILED');
  }
  const gateState = authGate.resolveGateState(() => config, store.authSessions, _gateIngress);
  const baseline = caddyDrift.buildBaseline(config, liveContent, gateState);
  if (!baseline.ok) {
    return errorResponse(res, 500,
      `A secure baseline could not be generated: ${baseline.reason}`, 'BASELINE_FAILED');
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const written = adminCredential.writeValidatedCaddyfile(
    caddyfilePath, baseline.content, caddy.validateCaddyfile, stamp
  );
  if (!written.ok) {
    log.warn('Caddy Drift restore-baseline did not complete; nothing was changed',
      { error: caddy.redactHashes(written.error), restored: written.restored });
    if (!written.restored) {
      return errorResponse(res, 500,
        'The Caddyfile could not be written or restored, so the ingress may now be broken. '
        + `A copy of the original is at ${written.backup} — restore it at a terminal on this machine.`,
        'GATE_BROKEN');
    }
    return errorResponse(res, 400,
      `The generated baseline was rejected by Caddy, so nothing was changed: ${caddy.redactHashes(written.error)}`,
      'VALIDATION_FAILED');
  }

  log.info('Caddy Drift baseline restored; reloading Caddy once this response is out');
  res.on('close', () => {
    adminCredential.reloadCaddyAsync(process.getuid(), (reload) => {
      if (reload.ok) {
        log.info('Caddy reloaded; the secure baseline is in force');
      } else {
        log.error('Caddy could not be reloaded after restoring the baseline',
          { error: reload.error, reloadCommand: reload.command });
      }
    });
  });

  // #2933: platform-aware (systemctl --user on Linux, launchctl on macOS),
  // same {cmd,args}-destructuring convention as applyCredentialChange/
  // createGate in lib/admin-credential.js.
  const { cmd: reloadCmd, args: reloadArgs } = adminCredential.reloadCaddyCommand(process.getuid());
  const reloadCommand = `${reloadCmd} ${reloadArgs.join(' ')}`;
  jsonResponse(res, 200, { ok: true, backup: written.backup, reloadCommand });
}, { signedInOperator: { action: 'resolve a Caddy Drift finding' } });

// GET /api/service-token — reveal the raw fleet token for the Settings
// "reveal" display. 404 when the gate is off or no token is set (nothing to
// reveal); the redacted config API never carries the raw value.
//
// #3366: the route-level `signedInOperator` option (as POST .../rotate below
// uses it) is a no-op for a GET — `launch-binding-guard.js#judge` returns
// `{ allowed: true, via: 'not-mutating' }` for every non-mutating method
// BEFORE it ever resolves the caller's access kind, so the dispatcher's own
// `matched.options.signedInOperator && binding.via === KINDS.OPERATOR` check
// never reaches `_requireSignedInOperator` for this route at all. Called
// directly in the handler instead, the same way `choosingRecoveryMode`'s own
// conditional admission does a few routes up — the one way a GET route gets
// this guard's protection.
route('GET', '/api/service-token', (req, res) => {
  if (!_requireSignedInOperator(req, res, { action: 'read the TangleClaw service token' })) return;
  const config = store.config.load();
  if (!config.serviceTokenEnabled || !config.serviceToken) {
    return errorResponse(res, 404, 'No service token is configured', 'NO_SERVICE_TOKEN');
  }
  jsonResponse(res, 200, { token: config.serviceToken });
});

// POST /api/service-token/rotate — generate + persist a NEW fleet token and
// return it. Only meaningful while the gate is active, so guard on enabled
// (mirrors reveal). Re-injected into every project at the next session launch;
// live sessions holding the old token break until relaunch — documented.
route('POST', '/api/service-token/rotate', (_req, res) => {
  const config = store.config.load();
  if (!config.serviceTokenEnabled) {
    return errorResponse(res, 409, 'Enable the service token gate before rotating', 'SERVICE_TOKEN_DISABLED');
  }
  config.serviceToken = serviceToken.generateToken();
  store.config.save(config);
  log.info('AUTH-4 service token rotated');
  jsonResponse(res, 200, { token: config.serviceToken });
}, { signedInOperator: { action: 'rotate the TangleClaw service token' } });

// The setup routes are registered from their own module, at the position they
// held; the credential decision, the ingress door reader and the sign-in helper
// the handlers use still live here and are handed over.
setupRoutes.register({ _decideSetupCredential, _gateIngress, _signIn });

// GET /api/rules/global
route('GET', '/api/rules/global', (_req, res) => {
  const content = store.globalRules.load();
  jsonResponse(res, 200, { content });
});

// PUT /api/rules/global
// #212 — bumped body cap to 256 KB. The default MAX_BODY_SIZE of 10 KB
// was below the size of the canonical bundled `data/global-rules.md`
// (14 KB and growing as new conventions land), so every PUT — whether
// from the landing-page editor or the API — was returning 413. 256 KB
// gives ~18x headroom over current size; even a 10x growth in the
// ruleset stays well under the limit. Other large-body routes use the
// same per-route override pattern — see `/api/audit/ingest` at the
// 512 KB cap (`server.js:2834`) and the upload route at 15 MB
// (`server.js:1574`).
route('PUT', '/api/rules/global', (req, res, _params, body) => {
  // The document binds every project on the install. A Builder may draft or
  // propose its text; applying it is the operator's.
  if (!operatorProjectCaller(req, res, 'change the global rules')) return;
  if (typeof body.content !== 'string') {
    return errorResponse(res, 400, 'content (string) is required', 'BAD_REQUEST');
  }
  store.globalRules.save(body.content);
  // #3453 — scope exception (Arc ruling, car v682-W1-A): the save above persists
  // the new text and nothing else; every project's carrier otherwise keeps the
  // digest it was last generated under until its next launch/PATCH/boot sync.
  // `refreshGlobalRulesCarriers` never throws (per-project failures are
  // recorded in its own return value, not raised), so this never turns a
  // successful save into a failed response.
  const carrierSync = rulesRefresh.refreshGlobalRulesCarriers();
  jsonResponse(res, 200, { ok: true, carrierSync });
}, { waitsForUpdate: true, maxBodySize: 256 * 1024, signedInOperator: { action: 'change the global rules' } });

// POST /api/rules/global/reset
route('POST', '/api/rules/global/reset', (req, res) => {
  // A no-op today, but its intent is privileged: it stays the operator's so a
  // future implementation inherits the gate rather than having to add one.
  if (!operatorProjectCaller(req, res, 'reset the global rules')) return;
  const content = store.globalRules.reset();
  jsonResponse(res, 200, { content });
}, { signedInOperator: { action: 'reset the global rules' } });

// ── Session Rules API (#347/D1a) ──
// Durable operator/AI-authored per-project behavioral directives. 'startup'
// rules inject cross-model at session launch; 'wrap' rules inject into the
// wrap pipeline's ai-content prompt. Persisting a rule does NOT force a
// config regen — configs pick it up on next session launch / syncAllProjects,
// identical to how global-rules edits propagate today. Rules are always
// project-scoped: the hidden global tier (projectId omitted) was retired —
// cross-project directives belong in the Global rules document
// (`/api/rules/global` → data/global-rules.md).

/**
 * Validate a request-supplied projectId and resolve it to the numeric id the
 * store keys on (#1121). An unknown id — typically the project's NAME, which
 * every /api/sessions/:project route accepts, so it is the natural mistake —
 * used to either match nothing (a silent empty list, indistinguishable from a
 * project with no rules) or die on the FK constraint as a bare 500. On failure
 * this writes the 400 INVALID_PROJECT_ID response and returns null; callers
 * just return.
 * @param {import('node:http').ServerResponse} res - Response to write the 400 to on failure
 * @param {*} raw - The caller-supplied projectId (query string or body value)
 * @returns {number|null} The validated numeric id, or null when the response was already written
 */
function requireNumericProjectId(res, raw) {
  const pid = Number(raw);
  if (Number.isInteger(pid) && store.projects.get(pid)) return pid;
  errorResponse(res, 400,
    `unknown projectId ${JSON.stringify(raw)} — pass the project's numeric id (see GET /api/projects), not its name`,
    'INVALID_PROJECT_ID');
  return null;
}

// GET /api/session-rules — list (optional ?projectId= / ?kind=)
route('GET', '/api/session-rules', (req, res) => {
  const urlObj = reqUrl(req);
  const query = parseQuery(urlObj.search);
  const options = {};
  if (query.projectId !== undefined) {
    const pid = requireNumericProjectId(res, query.projectId);
    if (pid === null) return;
    options.projectId = pid;
  }
  // CC-6 (#381): filter the per-project modal's rule boxes by kind.
  if (query.kind !== undefined) options.kind = query.kind;
  // #569: review state. Unfiltered by default; the Project Rules modal fetches
  // unfiltered and renders proposals with a "Proposed" badge (rejections it
  // drops client-side — a rejected row is a decision record, not a rule).
  if (query.status !== undefined) options.status = query.status;
  const rules = store.sessionRules.list(options);
  jsonResponse(res, 200, { rules });
});

// GET /api/session-rules/deliveries — the #595 delivery ledger. Answers "did
// session X receive rule set Y" (?sessionId=) and "is this project actually
// receiving its rules" (?projectId=, newest first). Undelivered attempts are
// included on purpose: an empty-looking project and a severed channel must be
// distinguishable, which is the failure this ledger exists to expose.
route('GET', '/api/session-rules/deliveries', (req, res) => {
  const query = parseQuery(reqUrl(req).search);
  if (query.sessionId !== undefined) {
    return jsonResponse(res, 200, { deliveries: store.sessionRuleDeliveries.listForSession(Number(query.sessionId)) });
  }
  if (query.projectId !== undefined) {
    const options = {};
    if (query.limit !== undefined) options.limit = Number(query.limit);
    return jsonResponse(res, 200, { deliveries: store.sessionRuleDeliveries.listForProject(Number(query.projectId), options) });
  }
  // No scope given → the fleet-wide health answer: every project that HAS
  // startup rules but has never had one delivered. This is #595's original
  // question, and it needs no argument to be worth asking.
  return jsonResponse(res, 200, { undelivered: store.sessionRuleDeliveries.projectsWithUndeliveredRules() });
});

// GET /api/launch-sequences?projectId= — the readiness evidence for a project's
// recent launches (Train 21, #1583).
//
// Three kinds of evidence, side by side and never merged (plan §2.5): the
// rule-delivery ledger's own row for the prime channel, what the sequence
// SERVED, and what the session ACKNOWLEDGED and attested. They answer different
// questions and no one of them upgrades another — a hook receipt proves a hook
// ran in a directory, not which session's rules landed, which is why a pulled
// sequence keeps its own record.
route('GET', '/api/launch-sequences', (req, res) => {
  const query = parseQuery(reqUrl(req).search);
  const projectId = Number(query.projectId);
  if (!Number.isInteger(projectId)) {
    return errorResponse(res, 400, 'projectId is required (the project\'s numeric id)', 'BAD_REQUEST');
  }
  const limit = query.limit === undefined ? 5 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    return errorResponse(res, 400, 'limit must be a whole number between 1 and 50', 'BAD_REQUEST');
  }
  // The startupControl block (#1825 B3, Architect F5) is the operator's and the
  // Master's to read: it carries every fire row, `denied` ones included, and a
  // denied row names the project that tried. Served to a project-bound or
  // unbound caller it would be the cross-group oracle D4 forbids, so those get
  // the rows without it. Only the operator may FIRE (the route proves that
  // itself); `fireable` is computed here so the panel renders the button for
  // exactly the row it can act on.
  const access = sharedDocsAccess.resolveAccess(req);
  const readsStartupControl = access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER;
  const sequences = store.launchSequences.listForProject(projectId, limit).map((sequence) => {
    const steps = store.launchSequences.listSteps(sequence.id, sequence.revision);
    // The rule-delivery row for this same session, so the panel can put the two
    // channels beside each other. Looked up per sequence rather than joined: the
    // ledger is keyed by session, and a session may have no row at all, which is
    // a fact to show rather than a row to invent.
    const rulesRow = store.sessionRuleDeliveries.listForSession(sequence.sessionId)[0] || null;
    // The pointer paste's own outcome (#1597): a pull-pointer launch's prime
    // carries no rule text, so it writes no `rulesDelivery` row for the paste
    // itself — this is kept in `activity_log` instead, and is simply absent
    // for every other launch, which is why a missing row here means null
    // rather than "unverified".
    const pasteOutcomeRow = store.activity.query({
      sessionId: sequence.sessionId, eventType: sessions.POINTER_PASTE_OUTCOME_EVENT, limit: 1
    })[0] || null;
    return {
      sequenceId: sequence.id,
      sessionId: sequence.sessionId,
      revision: sequence.revision,
      applicability: sequence.applicability,
      notApplicableReason: sequence.notApplicableReason,
      createdAt: sequence.createdAt,
      cursor: sequence.cursor,
      of: steps.length,
      readyAt: sequence.readyAt,
      unreadyAt: sequence.unreadyAt,
      nudgeCount: sequence.nudgeCount,
      lastNudgedAt: sequence.lastNudgedAt,
      // The unready monitor's latest tick read for this launch (#1596), one of
      // `launch-unready.js`'s `VERDICT_MEANINGS` codes; null before its first tick.
      lastUnreadyVerdict: sequence.lastUnreadyVerdict,
      lastUnreadyVerdictAt: sequence.lastUnreadyVerdictAt,
      // Recovery, as five separate facts rather than one word. The panel has to
      // say which of the three clearances it was — an open install's clear is
      // never shown as an operator's — and it has to know the mode, because a
      // `required` advisory launch clears itself and offers the operator
      // nothing to do, while a `required` operator launch is waiting on them.
      recovery: sequence.recovery,
      recoveryMode: sequence.recoveryMode,
      recoveryRevision: sequence.recoveryRevision,
      recoveryClearance: sequence.recoveryClearance,
      recoveryClearedAt: sequence.recoveryClearedAt,
      recoveryClearedBy: sequence.recoveryClearedBy,
      // Whether this launch's session is still active, by the clear route's own
      // judgement. A launch whose session has ended is refused there as
      // `SESSION_ENDED`, so the panel needs this to stop offering that clear.
      sessionActive: launchRecoveryClear.sessionIsActive(store.sessions.get(sequence.sessionId)),
      preflightVerdict: (sequence.preflight && sequence.preflight.verdict) || null,
      // The verdict WORD alone asks someone to grant `operator-verified` against
      // a cause they cannot see — "Recovery required: not-evaluated" beside a
      // Clear button. The reason says what happened, and the two provenance
      // flags say where to look for it: `evaluationFailed` means this machine's
      // server log names the error, `evaluationMissing` means no evaluation
      // reached the launch at all, so there is no log to find.
      preflightReason: (sequence.preflight && sequence.preflight.reason) || null,
      preflightEvaluationFailed: !!(sequence.preflight && sequence.preflight.evaluationFailed),
      preflightEvaluationMissing: !!(sequence.preflight && sequence.preflight.evaluationMissing),
      // Read from the measured predicate, never the verdict word (#1623): a
      // `not-applicable` row's `recovery` is always `'none'`, so this is the
      // only signal the panel has that its handoff was damaged anyway.
      preflightRequiresRecovery: !!(sequence.preflight && sequence.preflight.requiresRecovery),
      // Named `rulesDelivery`, not `hook`: the row it comes from records
      // whichever channel the prime used for the rule text — the startup hook,
      // a paste, or the deliberate skip a pulled launch writes. Calling it the
      // hook labelled three different facts with one of their names.
      rulesDelivery: rulesRow
        ? { outcome: rulesRow.outcome, channel: rulesRow.channel, skipReason: rulesRow.skipReason || null }
        : null,
      // The paste's own fate, shown beside `rulesDelivery` rather than inside
      // it — the activity-log detail already carries exactly the shape
      // `launchPasteOutcomeHtml` (public/ui.js) reads.
      pasteOutcome: pasteOutcomeRow ? pasteOutcomeRow.detail : null,
      // Which path put this launch's context in front of the engine (#1825 B3):
      // `native` means the startup prompt was fired through the engine's own
      // channel and nothing was typed into the pane; `legacy` is the paste or
      // the kickoff. Every caller may read it — it names no other project.
      startupDelivery: sequence.startupDelivery,
      steps: steps.map((st) => ({
        index: st.index,
        id: st.id,
        pageCount: st.pageCount,
        pagesServed: st.pagesServed.length,
        servedAt: st.servedAt,
        ackedAt: st.ackedAt,
        carriedFromRevision: st.carriedFromRevision
      })),
      ...(readsStartupControl ? { startupControl: _startupControlForLaunch(sequence, access) } : {})
    };
  });
  // #1937: each row carries the mode its launch FROZE; this is the project's
  // CURRENT setting beside them, so a reader can tell a launch that started in
  // operator mode from a project that is operator now (the setting applies from
  // the next launch). It is a live read, separate from any launch's frozen
  // one. Every field is `null` for a project this install does not have: no
  // mode is not the default mode.
  return jsonResponse(res, 200, { sequences, ...launchSequence.projectRecoveryNow(projectId) });
});

/**
 * The startupControl evidence of one launch, for the launch panel (#1825 B3).
 *
 * The channel's generic header only — never `adapterState`, which is the
 * adapter's and may name a socket or a pid (E2/S4) — and every fire row the
 * launch's session has, newest first, `denied` included, with the
 * bounded fields the panel reads. `fireable` is true only when the caller is
 * the operator, the session is active and the channel is open: the exact row
 * the Fire button can act on. The Master reads and never fires (D4).
 * @param {object} sequence - A launch-sequence row.
 * @param {{kind: string}} access - The resolved caller.
 * @returns {{channel: (object|null), fires: object[], fireable: boolean}}
 */
function _startupControlForLaunch(sequence, access) {
  const channelRow = store.startupControlChannels.getLatestBySession(sequence.sessionId);
  const channel = channelRow
    ? {
      state: channelRow.state,
      adapter: channelRow.adapter,
      engineId: channelRow.engineId,
      openedAt: channelRow.openedAt,
      closedAt: channelRow.closedAt,
      closeReason: channelRow.closeReason,
      teardown: channelRow.teardown
    }
    : null;
  const fires = store.startupPrompts.firesForSession(sequence.sessionId).map((f) => ({
    id: f.id,
    sequenceId: f.sequenceId,
    outcome: f.outcome,
    reasonCode: f.reasonCode,
    reason: f.reason,
    callerKind: f.callerKind,
    callerClearance: f.callerClearance,
    callerProjectId: f.callerProjectId,
    promptRevision: f.promptRevision,
    createdAt: f.createdAt,
    acceptedAt: f.acceptedAt,
    settledAt: f.settledAt,
    // What the fire was sent despite (#2186); null on every other fire.
    dispatchNote: f.dispatchNote || null
  }));
  const session = store.sessions.get(sequence.sessionId);
  const fireable = access.kind === sharedDocsAccess.KINDS.OPERATOR
    && launchRecoveryClear.sessionIsActive(session)
    && !!channel && channel.state === 'open';
  return { channel, fires, fireable };
}

// The tc routes are registered from their own module, at the position the
// family's first route held; the activity observer the lane composition reads
// still lives here and is handed over.
tcRoutes.register({ activityObserver });

// The operator bridge's HTTP surface (ADR 0023, #2031). Three callers, each
// with its own proof and none standing in for another; `lib/bridge-api.js`
// holds the handlers.

/** How often the operator bridge's gateway runs its pass: often enough that a route never waits long on it, rarely enough to cost nothing while idle. */
const BRIDGE_TICK_MS = 15 * 1000;

// Each route is declared in `lib/bridge-api.js` with the principal it belongs
// to, and `bridgeApi.handle` proves that principal before the handler runs.
// The fleet-idle notification reads the same lane composition the fleet roster
// does, so the two cannot disagree about whether a lane is clear. Wired where
// the routes are, not at boot, so anything that loads the server has it.
bridgeNotify.setLaneReader(() => bridgeNotify.readLanes(_composedLane));
// Which pane verbs the operator has switched on. Read from the bridge's own
// settings each time a pane's instructions are written.
require('./lib/ecosystem-primer').setSwitchReader(() => (bridgeApi.candidatesPrimed() ? ['bridge-candidates'] : []));

for (const entry of bridgeApi.ROUTES) {
  route(entry.method, entry.path, async (req, res, params, body) => {
    const query = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
    const result = await bridgeApi.handle(entry, { req, headers: req.headers, params, query, body });
    return jsonResponse(res, result.status, result.body);
  }, { ownPrincipal: bridgeApi.provesOwnPrincipal(entry) });
}

// GET /api/bridge/session/candidates[/:candidateId] (#2214): a session's own
// read of what became of the candidates it submitted. Mounted outside
// `bridgeApi.ROUTES` and `bridgeApi.handle` — these two routes answer even
// while the operator bridge is disabled, since a session's own history does
// not depend on whether Discord delivery is currently switched on.
require('./lib/bridge-candidates').registerRoutes({ route, jsonResponse });

// GET /api/launch/isolation — for every live session and the Project Master,
// whether the command its pane was started with shows it was kept off its
// engine's shared background process (#2233). A launch is judged as it starts;
// this is the same question asked of sessions that were already running.
// `?replaced=<session ids>` adds, for each earlier session, whether it has
// ended and its project's current session reads isolated. Read-only: it ends
// and restarts nothing. One tmux invocation per request, so it is asked by
// hand and not polled. It names every project, so it answers the operator,
// the Master and a verified project session, and refuses anyone else in the
// write floor's words.
route('GET', '/api/launch/isolation', async (req, res) => {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind !== sharedDocsAccess.KINDS.OPERATOR && access.kind !== sharedDocsAccess.KINDS.MASTER) {
    const described = launchBindingGuard.describeBinding(req);
    if (described.state !== launchBindingGuard.BINDING_STATES.VERIFIED) {
      const refusal = launchBindingGuard.refusalFor(described);
      return errorResponse(res, refusal.status, refusal.message, refusal.code);
    }
  }
  const raw = reqUrl(req).searchParams.get('replaced');
  const asked = raw === null ? null : launchIsolationInventory.parseSessionIds(raw);
  if (asked && !asked.ok) {
    return errorResponse(res, 400, '`replaced` is a comma-separated list of session ids, for example ?replaced=1373,1380', 'BAD_REQUEST');
  }
  try {
    const inv = await launchIsolationInventory.inventory();
    jsonResponse(res, 200, asked ? { ...inv, replaced: launchIsolationInventory.verifyReplaced(asked.ids, inv) } : inv);
  } catch (err) { // prawduct:allow prawduct/broad-except -- a store or tmux fault answers 500 with no verdicts, never a partial list that reads as the whole fleet
    log.error('The launch-isolation inventory could not be read', { error: err.message });
    errorResponse(res, 500, 'The launch-isolation inventory could not be read just now. No session was judged.', 'INTERNAL_ERROR');
  }
});

/**
 * The launch-isolation override settings as the operator's routes answer
 * them: the install-wide override, and each project whose own is on.
 * @returns {{install: {allowed: boolean, setAt: (string|null), setBy: (string|null)}, projects: Array<{projectId: number, projectName: (string|null), allowed: boolean, setAt: string, setBy: (string|null)}>}}
 */
function _launchIsolationOverrideSettings() {
  const { install, projects } = store.launchIsolationOverrides.list();
  return {
    install: { allowed: Boolean(install), setAt: install ? install.setAt : null, setBy: install ? install.setBy : null },
    projects: projects.map((row) => {
      const project = store.projects.get(row.projectId);
      return { projectId: row.projectId, projectName: project ? project.name : null, allowed: true, setAt: row.setAt, setBy: row.setBy };
    })
  };
}

/**
 * Turn a launch-isolation override on or off for the operator and answer the
 * settings as they then stand. The caller has already been admitted as the
 * operator. A store fault answers 500 with no settings, and does not say
 * whether the write landed: the caller reads them again.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response
 * @param {number|null} projectId - The project, or null for the install-wide override
 * @param {boolean} on - Whether to turn it on
 * @returns {void}
 */
function _writeLaunchIsolationOverride(req, res, projectId, on) {
  const by = (req.tcSession && req.tcSession.username) || null;
  try {
    const result = on
      ? store.launchIsolationOverrides.set({ projectId, setBy: by })
      : store.launchIsolationOverrides.clear({ projectId, clearedBy: by });
    if (result.changed) {
      log.warn(on ? 'Launch-isolation override turned on' : 'Launch-isolation override turned off', {
        scope: projectId === null ? 'install' : 'project', projectId, by
      });
    }
    jsonResponse(res, 200, _launchIsolationOverrideSettings());
  } catch (err) { // prawduct:allow prawduct/broad-except -- a store fault answers 500 with no settings, never an answer that may not be what is stored
    if (err.code === 'NOT_FOUND') return errorResponse(res, 404, err.message, 'NOT_FOUND');
    log.error('A launch-isolation override could not be written', {
      scope: projectId === null ? 'install' : 'project', projectId, on, error: err.message
    });
    errorResponse(res, 500, 'The launch-isolation override could not be saved or read back just now. Read the settings again before retrying.', 'INTERNAL_ERROR');
  }
}

/**
 * The project a launch-isolation override route names, after the operator has
 * been admitted: 400 for a segment that is not a numeric id, 404 for an id no
 * project has.
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {string} segment - The `:id` path segment
 * @returns {number|null} The project id, or null when the request was answered
 */
function _launchIsolationOverrideProject(res, segment) {
  if (!/^[1-9]\d{0,15}$/.test(String(segment))) {
    errorResponse(res, 400, 'A project is named here by its numeric id, for example /api/launch/isolation-overrides/projects/12', 'BAD_REQUEST');
    return null;
  }
  const projectId = Number(segment);
  if (!store.projects.get(projectId)) {
    errorResponse(res, 404, `No project has the id ${projectId}.`, 'NOT_FOUND');
    return null;
  }
  return projectId;
}

// Turning a launch-isolation override on allows a launch that may borrow
// another project's identity, so it asks for a signed-in operator (see
// `_requireSignedInOperator`). These routes shipped with their own refusal,
// answered 403 in every no-login state, fallback included, and they keep it.
const ISOLATION_OVERRIDE_SIGN_IN = Object.freeze({
  action: 'turn a launch-isolation override on',
  logLine: 'Turning a launch-isolation override on was refused: no signed-in operator',
  refusal: 'A launch-isolation override can be turned on only by a signed-in operator, and this request '
    + 'carries no sign-in: with no login in force nothing would establish that the sender is the operator. Turn '
    + 'TangleClaw\'s login on, sign in, and turn the override on again. Nothing was changed. Reading the overrides '
    + 'and turning one off need no sign-in.'
});

// The launch-isolation overrides (#2229): the operator's allowance to start an
// engine that could not be shown to be kept off its shared background process,
// for the whole install or for one project. Such a launch may borrow another
// project's identity, so who may grant it is the whole design: every route
// here, the read included, admits the operator alone and refuses before any
// lookup, and turning one on also needs the operator to be signed in. A
// session reads what applies to it from the launch record
// (`GET /api/launch/isolation`), never from these settings.
route('GET', '/api/launch/isolation-overrides', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read the launch-isolation overrides')) return;
  try {
    jsonResponse(res, 200, _launchIsolationOverrideSettings());
  } catch (err) { // prawduct:allow prawduct/broad-except -- a store fault answers 500, never a partial list that reads as every override that is on
    log.error('The launch-isolation overrides could not be read', { error: err.message });
    errorResponse(res, 500, 'The launch-isolation overrides could not be read just now.', 'INTERNAL_ERROR');
  }
});

route('PUT', '/api/launch/isolation-overrides/install', (req, res) => {
  if (!operatorProjectCaller(req, res, 'turn on the install-wide launch-isolation override')) return;
  _writeLaunchIsolationOverride(req, res, null, true);
}, { signedInOperator: ISOLATION_OVERRIDE_SIGN_IN });

route('DELETE', '/api/launch/isolation-overrides/install', (req, res) => {
  if (!operatorProjectCaller(req, res, 'turn off the install-wide launch-isolation override')) return;
  _writeLaunchIsolationOverride(req, res, null, false);
});

route('PUT', '/api/launch/isolation-overrides/projects/:id', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'turn on a project\'s launch-isolation override')) return;
  const projectId = _launchIsolationOverrideProject(res, params.id);
  if (projectId === null) return;
  _writeLaunchIsolationOverride(req, res, projectId, true);
}, { signedInOperator: ISOLATION_OVERRIDE_SIGN_IN });

route('DELETE', '/api/launch/isolation-overrides/projects/:id', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'turn off a project\'s launch-isolation override')) return;
  const projectId = _launchIsolationOverrideProject(res, params.id);
  if (projectId === null) return;
  _writeLaunchIsolationOverride(req, res, projectId, false);
});

// GET /api/checkouts — the fleet's checkouts in one answer (#1678, #993): one
// row per project with a live session, from the same `projectCheckout` the
// project route, the prime and the session chip read, so the PM, the Master, a
// Builder and the operator cannot compute different answers. Shaped per caller
// by `lib/checkout-fleet.js`. An unbound caller is answered with no rows and
// the reason; a binding that was presented and not honoured is refused, so a
// broken binding never reads as an empty fleet. Cached; never waits on git.
route('GET', '/api/checkouts', (req, res) => {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind === sharedDocsAccess.KINDS.INVALID) {
    log.warn('Checkouts read with a binding that was not honoured; refused', {
      reason: access.reason,
      cause: access.cause || null,
      claimedProjectId: req.headers[sharedDocsAccess.PROJECT_HEADER] || null,
      claimedRole: req.headers[sharedDocsAccess.ROLE_HEADER] || null
    });
    const refusal = sharedDocsAccess.projectRefusalFor(access, sharedDocsAccess.NEEDS.OWN_PROJECT);
    return errorResponse(res, refusal.status, refusal.message, refusal.code);
  }
  jsonResponse(res, 200, checkoutFleet.fleetView(access, { config: store.config.load() }));
});

// GET /api/awareness — "sessions that never became aware" as a queryable
// surfaced state (ambient-awareness Chunk 05). Per project, the most recent
// sessions each carry a composed awareness state (confirmed / sent /
// unverified / no-rules / unaware) with a `basis` saying in words what the state rests
// on. The dashboard polls it; the Project Master queries it — the surface the
// 2026-08-18 carrier regression lacked.
//
// #4350: polled by every landing page and over a hundred kilobytes for a
// fleet, so it travels as `GET /api/projects` does (#4072): gzip when the
// client accepts it, a weak ETag, a bodiless 304 to a poll that already
// holds this answer. `generatedAt` changes every time, so the 304 only ever
// answers a caller that replays one answer's validator; the saving here is
// the compression.
route('GET', '/api/awareness', async (req, res) => {
  const perRaw = Number(reqUrl(req).searchParams.get('sessionsPerProject'));
  const projects = store.awarenessReceipts.fleetAwareness(
    Number.isInteger(perRaw) && perRaw > 0 ? { sessionsPerProject: perRaw } : {}
  );
  await projectListDelivery.sendJson(req, res, 200, {
    generatedAt: new Date().toISOString(),
    states: {
      confirmed: 'the session invoked tc itself — awareness demonstrated',
      sent: 'a channel was observed to deliver; nothing was demonstrated',
      unverified: 'something was put on the channel and nothing confirmed the far side — a blind send, or rule shards whose engine hook never posted its receipt',
      'no-rules': 'the launch path ran; the project had no rules to deliver — nothing was owed',
      unaware: 'no evidence awareness ever arrived — the red state',
      'not-running': 'Admin-PM is not running, so it has no launch instructions to confirm',
      unknown: 'tmux could not determine whether Admin-PM is running'
    },
    master: await master.getMasterAwarenessAsync(),
    projects
  });
});

// GET /api/medusa/deliveries — the fleet-wide Switchboard answer (#792): every
// participant whose newest inbox edge was NOT nudged, oldest silence first.
// `?sessionId=` narrows to one participant's history instead.
//
// This is the query that would have caught every miss on 2026-07-30 without a
// human noticing a badge: an inbox with unread mail and a session that was
// never woken are the same thing from outside, and this route is what tells
// them apart.
route('GET', '/api/medusa/deliveries', (req, res) => {
  const query = parseQuery(reqUrl(req).search);
  if (query.sessionId !== undefined) {
    const options = {};
    if (query.limit !== undefined) options.limit = Number(query.limit);
    return jsonResponse(res, 200, { deliveries: store.medusaDeliveries.listForSession(query.sessionId, options) });
  }
  // #2086: the same rows, in the same order, each one classified, and the same
  // items again partitioned by class. `undelivered` is still the complete list.
  const rows = store.medusaDeliveries.sessionsWithUndeliveredMail().filter(_stillHasUnhandledMail);
  const view = deliveryDisposition.buildView(rows, { factsFor: _deliveryFacts, monitorRunning: medusaWake.isRunning(), now: Date.now() });
  for (const code of view.summary.unknownReasons) {
    if (_unknownDeliveryReasons.has(code)) continue;
    _unknownDeliveryReasons.add(code);
    log.warn('An undelivered Medusa wake carries a reason no class is declared for; shown as configuration, to be investigated', { reason: code });
  }
  return jsonResponse(res, 200, view);
});

/** Reason codes already reported as having no declared class, so each is logged once. */
const _unknownDeliveryReasons = new Set();

/**
 * What is known about the session an undelivered row belongs to (#2086), for
 * `deliveryDisposition.buildView`. Reads the store and the wake monitor's
 * memory; it asks tmux nothing and writes nothing.
 *
 * `live` is false only when something positively says so: the store has no
 * active session under that id, or the monitor's last tick found the Master
 * not running. Anything that could not be established is null, never false.
 *
 * @param {{sessionId: (string|number)}} row - A `sessionsWithUndeliveredMail` row
 * @returns {{live: (boolean|null), restartable?: boolean, lastAssessedAt: (string|null)}}
 */
function _deliveryFacts(row) {
  const key = String(row.sessionId);
  if (/^\d+$/.test(key)) {
    const session = store.sessions.get(Number(key));
    const live = launchRecoveryClear.sessionIsActive(session);
    const verdict = live ? medusaWake.verdictFor(Number(key)) : null;
    return { live, lastAssessedAt: verdict ? verdict.observedAt : null };
  }
  if (key === master.MASTER_MEDUSA_KEY) {
    // The Master is one identity that stops and starts. Stopped, its mail waits
    // for it, so it is something to start and never a historical record.
    const verdict = medusaWake.verdictFor(key);
    return { live: medusaWake.masterIsLive(), restartable: true, lastAssessedAt: verdict ? verdict.observedAt : null };
  }
  return { live: null, lastAssessedAt: null };
}

// GET /api/medusa/escalations — every open Medusa exchange the delivery
// watchdog has escalated (#1839), oldest first: priority, age, sender and
// recipient names, and what the recipient's side is blocked on. Never a
// message body. Read-only, like the deliveries view above.
route('GET', '/api/medusa/escalations', (_req, res) => {
  jsonResponse(res, 200, { escalations: medusaWatchdog.listEscalations() });
});

// GET /api/scorecard (#2883) — this host's local project scorecard, as
// `readScorecardCache` already answers it for the plan-page render above
// (`status: 'ok'|'stale'|'missing'|'invalid'|'unreadable'`, `doc`/`reason`).
// Always 200: a missing or stale cache is an honest status, not an error.
route('GET', '/api/scorecard', (_req, res) => {
  jsonResponse(res, 200, scorecardCache.readScorecardCache(scorecardCache.cachePath(store._getBasePath())));
});

// GET /api/https/remote-ca-plan (#2886) — the assisted remote CA-trust
// install plan (#400) for a `caRootPath` the Setup Wizard already has from
// its own `POST /api/setup/generate-cert` response
// (`lib/routes/setup.js`'s `remoteTrust.caRootPath`, unchanged by this
// route). `lib/remote-ca-installer.js#planInstall` is pure and reaches
// nothing itself; this is the thin HTTP mount `#2886` is scoped to.
// `platform` narrows to one OS's trust-install step when the wizard knows
// its target; omitted, the plan carries all three (`PLATFORMS`).
route('GET', '/api/https/remote-ca-plan', (req, res) => {
  const query = parseQuery(reqUrl(req).search);
  const caRootPath = typeof query.caRootPath === 'string' ? query.caRootPath : '';
  if (!caRootPath) {
    return errorResponse(res, 400, 'Missing required query param: caRootPath', 'BAD_REQUEST');
  }
  const platform = remoteCaInstaller.PLATFORMS.includes(query.platform) ? query.platform : undefined;
  jsonResponse(res, 200, remoteCaInstaller.planInstall({ caRootPath, platform }));
});

/**
 * Whether a session the wake ledger lists as un-nudged may still have mail
 * nobody has handled (#1435). The ledger only writes while there is unread
 * mail, so mail handled by hand never supersedes a skipped nudge; asking the
 * listener and the exchange record now lets a session leave the list once its
 * mail is dealt with. Only a running listener can show that, so a session
 * with none stays listed: absence of a listener is not evidence of handling.
 * @param {{sessionId: string}} row - A `sessionsWithUndeliveredMail` row
 * @returns {boolean}
 */
function _stillHasUnhandledMail(row) {
  const status = medusa.getStatus(row.sessionId);
  if (status.state === 'off' || !status.workspaceId) return true;
  if (status.unread > 0) return true;
  return store.medusaExchanges.listOpenForRecipient(status.workspaceId)
    .some((x) => !medusaExchanges.hasFact(x.exchange_id, ['acknowledged']));
}

/**
 * Admit Admin-PM to CREATE a session rule under its fleet-provisioning grant
 * (#3738 Part 2) — never a `kind: 'master'` rule (Hard Exclusion: Master's
 * own rules stay Operator-only), and only ever a `status: 'proposed'`
 * proposal, same as any other non-operator create: the Operator keeps sole
 * 1-click activation, never a silent one.
 *
 * Does NOT audit the mutation itself (PR #3799 R1 PRR finding, both
 * reviewers): admission only proves AUTHORIZATION, not that the rule was
 * actually created — `body.content`/`projectId`/`kind`/`criticGate`/
 * `replacesRuleId` are all still validated after this returns, and
 * `store.sessionRules.create` can still throw. Auditing here would record a
 * false success for a rejected or invalid proposal. The admission is
 * carried back as `masterAdmission` for the route handler (`POST
 * /api/session-rules`) to audit ONLY once `store.sessionRules.create`
 * actually succeeds.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {object} target - Same shape `sessionRuleCaller` receives; only `kind` and `action` are read here.
 * @returns {{operator: boolean, changedBy: string, rule: null, masterAdmission: {admitted: true, actor: 'master', generation: (number|null)}}|null}
 */
function _masterProposeSessionRule(req, res, target) {
  if (target.kind === 'master') {
    _refuseProjectWrite(req, res, {
      status: 403,
      code: 'OPERATOR_ONLY',
      message: `Only the operator can ${target.action}. Admin-PM's fleet-provisioning grant never covers Admin-PM's own rules.`
    }, { claimedRole: 'master' });
    return null;
  }
  const admission = _masterFleetProvisioningAdmission(req, res, target.action, 'session-rule-propose');
  if (!admission.admitted) return null;
  return { operator: false, changedBy: 'master', rule: null, masterAdmission: admission };
}

/**
 * Resolve who is changing a session rule, and refuse a caller the change is
 * not theirs to make (#2013). A startup rule governs every future session of
 * its project, so only the operator may create a governing rule or change,
 * disable, delete, demote, restore or approve one. A session bound to a
 * project keeps the one role the proposal model gives it: it may propose a
 * rule for its OWN project, and revise, withdraw or decline an AI proposal in
 * that project while it is still a proposal. Unbound and invalid callers change
 * nothing. The Project Master changes nothing EXCEPT a create (#3738 Part 2):
 * under its fleet-provisioning grant it may propose a rule for a managed
 * project it names, never a `kind: 'master'` rule (Hard Exclusion — Master's
 * own rules stay Operator-only) and never anything but create — update,
 * delete, promote, change-status and restore all still refuse it exactly as
 * before.
 *
 * The binding is checked before the rule is looked up, so a refused caller
 * learns nothing about the rule it named; a rule that does not exist then
 * answers 404. Attribution comes from the verified caller, never from the
 * request body — a body saying `changedBy: 'operator'` is a claim, and a
 * local process can make it.
 *
 * The operator is recognised the way every operator-only project route
 * recognises it (`sharedDocsAccess.resolveAccess`, #1752). Approval keeps its
 * password on top of that, at its own route.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {object} target - What the caller is changing
 * @param {number} [target.ruleId] - The rule being changed; omitted for a create
 * @param {*} [target.projectId] - For a create: the project the rule is for
 * @param {string} [target.kind] - For a create: the rule's kind
 * @param {boolean} target.proposalAction - Whether a bound session may do this
 *   to a still-proposed AI rule in its own project (a create is always a proposal)
 * @param {string} target.action - Completes "Only the operator can …"
 * @returns {{operator: boolean, changedBy: string, rule: (object|null)}|null}
 *   The caller, or null when the request was answered
 */
function sessionRuleCaller(req, res, target) {
  const access = sharedDocsAccess.resolveAccess(req);
  const isCreate = target.ruleId === undefined;
  const operator = access.kind === sharedDocsAccess.KINDS.OPERATOR;
  // #3738 Part 2: checked before the generic project-caller refusal below,
  // which would otherwise refuse Master outright (`projectRefusalFor`'s own
  // PROJECT_READ_ONLY case). Gated on BOTH `isCreate` AND `proposalAction`
  // — `target.ruleId === undefined` alone is not a safe discriminator:
  // POST /api/session-rules/promote also has no `ruleId` (it mints a rule
  // from a learning) yet passes `proposalAction: false` because it lands a
  // LIVE rule directly, operator-confirmed, never a proposal. Only the real
  // create route passes `proposalAction: true`, so update, delete, promote,
  // status and restore (every OTHER sessionRuleCaller call site) stay
  // completely unaffected.
  if (isCreate && target.proposalAction && !operator && access.kind === sharedDocsAccess.KINDS.MASTER) {
    return _masterProposeSessionRule(req, res, target);
  }
  if (!operator) {
    const refusal = sharedDocsAccess.projectRefusalFor(access, sharedDocsAccess.NEEDS.OWN_PROJECT);
    if (refusal) {
      _refuseProjectWrite(req, res, refusal, _callerLogFields(req, access));
      return null;
    }
  }
  const rule = isCreate ? null : store.sessionRules.get(target.ruleId);
  if (!isCreate && !rule) {
    errorResponse(res, 404, `Session rule ${target.ruleId} not found`, 'NOT_FOUND');
    return null;
  }
  if (operator) return { operator: true, changedBy: 'operator', rule };

  const operatorOnly = {
    status: 403,
    code: 'OPERATOR_ONLY',
    message: `Only the operator can ${target.action}${rule ? ` (${ruleLabel(rule.id)})` : ''}. `
      + 'A session may propose rules for its own project, '
      + 'and revise, withdraw or decline AI proposals in that project while they are still proposals; approving, '
      + 'changing or removing a rule that governs sessions is the operator\'s, from the TangleClaw dashboard.'
  };
  const details = { callerProjectId: access.projectId, ruleId: rule ? rule.id : null };
  // Project Master rules have no project, so no project session owns one.
  const masterRule = isCreate ? target.kind === 'master' : rule.kind === 'master';
  if (masterRule) {
    _refuseProjectWrite(req, res, operatorOnly, details);
    return null;
  }
  const targetProjectId = isCreate ? target.projectId : rule.projectId;
  // A create with no projectId falls through to the store, which answers the
  // same 400 it gives the operator.
  const present = targetProjectId !== undefined && targetProjectId !== null;
  if (present && String(targetProjectId) !== String(access.projectId)) {
    _refuseProjectWrite(req, res, {
      status: 403,
      code: 'OTHER_PROJECT',
      message: 'This session is bound to another project, so it cannot change that project\'s rules. '
        + 'A project\'s rules are proposed by that project\'s own session, or set by the operator from the '
        + 'TangleClaw dashboard.'
    }, { ...details, targetProjectId });
    return null;
  }
  const ownProposal = isCreate
    || (rule.status === 'proposed' && rule.createdBy === 'ai');
  if (!target.proposalAction || !ownProposal) {
    _refuseProjectWrite(req, res, operatorOnly, details);
    return null;
  }
  return { operator: false, changedBy: 'ai', rule };
}

/**
 * Bring a project's delivered rules files up to date after a rule change, and
 * say so when that could not be done.
 *
 * The session-start hook prints files the launch wrote, on every start
 * including after a `/clear`. A rule that came into force, left it or changed
 * its text while the session runs is in the store and not in those files until
 * they are rewritten, so every route that can change the rules in force calls
 * this once, after its store write and before it answers.
 *
 * The files are rewritten when the change can have moved the set in force —
 * this rule entered or left it, or became or stopped being an active rule
 * (an approval may retire another rule with it) — or changed an already-
 * active rule's TEXT in place. A proposal and a wrap rule never move the set
 * in force. A Project Master rule is never delivered this way at all. A
 * SESSION-proposed text edit or rollback of an active rule does not move
 * anything either: the store files that as a proposal and leaves the rule as
 * it was, so new text reaches the files only once its proposal is approved
 * and enters the set. A verified OPERATOR's own edit of an active,
 * non-master rule is different (#2325): it applies immediately rather than
 * filing a proposal, so the files are rewritten right away to carry the new
 * text — a running session is not left reading what the operator just
 * changed.
 *
 * It never throws and never fails the route: the rule change is already saved,
 * and the store stays the authority. What it returns is spread into the
 * response, so a caller is told when what a cleared session will be shown
 * differs from the rules in force:
 *
 * - the files could not be rewritten;
 * - the project's running session has no rules file, or no hook that prints
 *   one (it was launched with no rule in force, or its launch delivered rules
 *   another way), so rules in force are not re-delivered to it after a clear
 *   until its next launch. Nothing registers a hook mid-session; delivering
 *   that case is #2293.
 *
 * @param {object|null} before - The rule before the change; null for a new one
 * @param {object|null} after - The rule after the change; null for a deleted one
 * @returns {{deliveryWarning?: string}} Empty when there is nothing to say
 */
function refreshDeliveredRules(before, after) {
  const inForce = (rule) => !!rule && rule.kind === 'startup' && rule.status === 'active' && !!rule.enabled;
  // An approval can retire the rule it replaces in the same write, whatever
  // the approved rule's own switch says, so a rule becoming or ceasing to be
  // active counts as well as this rule entering or leaving the set.
  const active = (rule) => !!rule && rule.kind === 'startup' && rule.status === 'active';
  // #2325: a verified-operator direct edit changes an active rule's TEXT in
  // place without moving it into or out of force — inForce/active alone miss
  // it, and a running session would keep reading the pre-edit text from its
  // delivered files despite the change the operator was just shown take
  // effect. The old (proposal-filing) edit path never reaches here with
  // different content — it always returns the rule unchanged — so this only
  // ever fires for the new one-step path.
  const contentChangedWhileActive = !!before && !!after && active(before) && active(after)
    && before.content !== after.content;
  if (inForce(before) === inForce(after) && active(before) === active(after) && !contentChangedWhileActive) return {};
  const projectId = (after || before).projectId;
  try {
    const verdict = rulesRefresh.refreshProjectRules(projectId);
    if (verdict.status === 'failed') {
      // The refresh logged the project, the directory and the cause.
      const left = verdict.filesReplaced > 0
        ? 'some of them were replaced before the failure, so they are part new and part old'
        : 'they still hold the rule set from before this change';
      return {
        deliveryWarning: 'The rule change is saved, but the rules files a cleared session of '
          + `${verdict.project || `project ${projectId}`} is re-delivered could not be rewritten (${verdict.reason}); ${left}. `
          + '`tc rules` is correct, and the next launch of the project rewrites the files.'
      };
    }
    const undelivered = verdict.status === 'nothing-to-refresh' && verdict.rulesInForce > 0
      && verdict.reason !== 'no-project' && store.sessions.getActive(projectId);
    if (!undelivered) return {};
    const project = store.projects.get(projectId);
    const count = `${verdict.rulesInForce} rule${verdict.rulesInForce === 1 ? ' is' : 's are'} in force`;
    const why = verdict.reason === 'no-rules-hooks'
      ? 'no session-start hook is registered to print its rules files'
      : 'its launch wrote no rules file';
    log.warn(
      `${count} for ${project.name} and will not be re-delivered to its running session after a clear or a `
      + `compaction, because ${why}. \`tc rules\` shows them meanwhile; the next launch of the project delivers them (#2293).`,
      { projectId, project: project.name, reason: verdict.reason, rulesInForce: verdict.rulesInForce }
    );
    return {
      deliveryWarning: `The rule change is saved. ${count} for ${project.name}, and its running session will not be `
        + `re-delivered them after a clear or a compaction until its next launch, because ${why}. `
        + '`tc rules` shows them meanwhile.'
    };
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- a rule change that already succeeded must be answered as a success whatever reporting on its delivered copy does
    log.warn('Could not report on the delivered rules files after a rule change; the change itself is saved and `tc rules` is correct.',
      { projectId, error: err.message });
    return {};
  }
}

// POST /api/session-rules — create { content, projectId, createdBy?, kind? }
route('POST', '/api/session-rules', (req, res, _params, body) => {
  // #2032: a coordinator bound to a rotation epoch writes rules only from its
  // bound replacement thread, and none while it reconciles.
  if (coordinatorGateRefused(req, res, _callerProjectId(req), 'session-rule-write')) return;
  const caller = sessionRuleCaller(req, res, {
    projectId: body ? body.projectId : undefined,
    kind: body ? body.kind : undefined,
    proposalAction: true,
    action: 'create an Admin-PM rule'
  });
  if (!caller) return;
  if (!body || typeof body.content !== 'string' || !body.content.trim()) {
    return errorResponse(res, 400, 'content (non-empty string) is required', 'BAD_REQUEST');
  }
  // Architect ruling A88: an operator-authored create with `replacesRuleId`
  // lands active by default (this route never requests another status), and
  // the store retires its target in the same transaction — the same
  // retirement the PUT .../status route requires the delete password for.
  // A bound session's create always lands 'proposed' regardless of
  // `replacesRuleId` (never retires anything immediately), so only the
  // operator path can reach this side effect and only it is gated here.
  if (caller.operator && body.replacesRuleId !== undefined && body.replacesRuleId !== null) {
    const check = projects.checkDeletePassword(body.password);
    if (!check.allowed) return errorResponse(res, 403, check.error, 'FORBIDDEN');
  }
  try {
    const rule = store.sessionRules.create({
      content: body.content,
      // Required for every kind except 'master' (singleton-scoped, projectId
      // forbidden) — the store enforces both directions with BAD_REQUEST.
      projectId: body.projectId,
      // The operator may record an explicit author; anyone else's rule is an
      // AI proposal whatever the body says, so it lands 'proposed'.
      createdBy: caller.operator ? (body.createdBy || 'operator') : 'ai',
      // CC-6 (#381): 'startup' (default) | 'wrap' | 'master'. Invalid → store throws BAD_REQUEST.
      kind: body.kind,
      // SR-7K2P: optional Critic-gate attestation. Invalid → store throws BAD_REQUEST.
      criticGate: body.criticGate,
      // #1696: the active rule (same project and kind) this one replaces,
      // if any. Validated by the store (INVALID_REPLACES on refusal); never
      // silently dropped the way it used to be.
      replacesRuleId: body.replacesRuleId
    });
    // #3738 Part 2, PR #3799 R1 fix: audited HERE, only once creation has
    // actually succeeded — never at admission time, which proves
    // authorization but not that a rule was created (a rejected/invalid
    // proposal must create neither a rule nor an audit entry).
    if (caller.masterAdmission) {
      _auditMasterProvisioningMutation('session-rule-propose', caller.masterAdmission, { projectId: body.projectId });
    }
    jsonResponse(res, 201, { ...rule, ...refreshDeliveredRules(null, rule) });
  } catch (err) {
    if (err.code === 'BAD_REQUEST') {
      return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    }
    // #1121: an unknown projectId used to die on the FK constraint as a bare
    // 500 — the caller most likely passed the project's name, not its id.
    if (err.code === 'INVALID_PROJECT_ID') {
      return errorResponse(res, 400, err.message, 'INVALID_PROJECT_ID');
    }
    // #1696: replacesRuleId named a rule that cannot be replaced (wrong
    // project/kind, not active, or already has a pending replacement).
    if (err.code === 'INVALID_REPLACES') {
      return errorResponse(res, 400, err.message, 'INVALID_REPLACES');
    }
    throw err;
  }
}, { maxBodySize: 256 * 1024, signedInOperator: { action: 'add a session rule as the operator' }, gatedAction: 'session-rule-write' });

/**
 * Eyes-open gate for the Project Master's baseline Hard rules: weakening a
 * `created_by='system'` master rule (edit, disable, delete) requires an
 * explicit confirmation flag, mirroring the `confirmBypassHidden` launch-mode
 * guard — the server enforces it, the UI merely surfaces the confirm. Restore
 * defaults always recovers the shipped baseline regardless.
 * @param {object|null} rule - The rule being mutated
 * @param {boolean} confirmed - Whether the caller sent the confirm flag
 * @returns {boolean} true when the mutation must be refused
 */
function refuseUnconfirmedBaselineEdit(rule, confirmed) {
  return !!(rule && rule.kind === 'master' && rule.createdBy === 'system' && !confirmed);
}

// PUT /api/session-rules/:id — update { content?, enabled?, confirmBaselineEdit? }
route('PUT', '/api/session-rules/:id', (req, res, params, body) => {
  // #2032: a coordinator bound to a rotation epoch writes rules only from its
  // bound replacement thread, and none while it reconciles.
  if (coordinatorGateRefused(req, res, _callerProjectId(req), 'session-rule-write')) return;
  if (!body || typeof body !== 'object') {
    return errorResponse(res, 400, 'Request body must be a JSON object', 'BAD_REQUEST');
  }
  // A bound session may revise the text of an AI proposal in its project; enabling or
  // disabling is never a proposal-level act.
  const caller = sessionRuleCaller(req, res, {
    ruleId: Number(params.id),
    proposalAction: body.enabled === undefined,
    action: 'change or disable a session rule'
  });
  if (!caller) return;
  try {
    const existing = caller.rule;
    const weakens = body.content !== undefined || body.enabled === false || body.enabled === 0;
    if (weakens && refuseUnconfirmedBaselineEdit(existing, body.confirmBaselineEdit === true)) {
      return errorResponse(res, 400,
        'This is a shipped Admin-PM boundary rule — editing or disabling it requires confirmBaselineEdit: true (Restore defaults always recovers the baseline)',
        'CONFIRM_REQUIRED');
    }
    // #2325: `verifiedOperator` decides whether a text edit applies in one
    // step or files a proposal — it must come from THIS request's own
    // verified origin (`caller.operator`, resolved above from
    // `sharedDocsAccess.resolveAccess`), never from the body. A client-sent
    // value is discarded here so it can never forge the server's own signal.
    const { confirmBaselineEdit, changedBy: _claimedBy, verifiedOperator: _claimedVerifiedOperator, ...updates } = body;
    const rule = store.sessionRules.update(Number(params.id), {
      ...updates,
      changedBy: caller.changedBy,
      verifiedOperator: caller.operator === true
    });
    // #1696/#2325: a text change to an active, non-master rule either files a
    // replacement proposal (`rule` is the ORIGINAL rule, unchanged, plus
    // `replacementProposed` — 202 says so) or, for a verified Operator edit,
    // applies immediately and answers 200 like any ordinary update.
    jsonResponse(res, rule.replacementProposed ? 202 : 200, { ...rule, ...refreshDeliveredRules(existing, rule) });
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return errorResponse(res, 404, err.message, 'NOT_FOUND');
    }
    if (err.code === 'BAD_REQUEST') {
      return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    }
    // #1709: a retired rule's text is history — restore it first.
    if (err.code === 'RULE_RETIRED') {
      return errorResponse(res, 409, err.message, 'RULE_RETIRED');
    }
    // #1696: a second text change while one replacement is still pending —
    // approve or reject that proposal before filing another.
    if (err.code === 'REPLACEMENT_PENDING') {
      return errorResponse(res, 409, err.message, 'REPLACEMENT_PENDING', { pendingReplacementId: err.pendingReplacementId });
    }
    throw err;
  }
}, { maxBodySize: 256 * 1024, signedInOperator: { action: 'change a session rule' }, gatedAction: 'session-rule-write' });

// DELETE /api/session-rules/:id — ?confirm=true required for shipped Master
// baseline rules (see refuseUnconfirmedBaselineEdit)
route('DELETE', '/api/session-rules/:id', (req, res, params) => {
  // #2032: a coordinator bound to a rotation epoch writes rules only from its
  // bound replacement thread, and none while it reconciles.
  if (coordinatorGateRefused(req, res, _callerProjectId(req), 'session-rule-write')) return;
  // A bound session may withdraw an AI proposal in its project, and nothing else.
  const caller = sessionRuleCaller(req, res, {
    ruleId: Number(params.id),
    proposalAction: true,
    action: 'delete a session rule'
  });
  if (!caller) return;
  try {
    const query = parseQuery(reqUrl(req).search);
    const existing = caller.rule;
    if (refuseUnconfirmedBaselineEdit(existing, query.confirm === 'true')) {
      return errorResponse(res, 400,
        'This is a shipped Admin-PM boundary rule — deleting it requires ?confirm=true (Restore defaults always recovers the baseline)',
        'CONFIRM_REQUIRED');
    }
    store.sessionRules.delete(Number(params.id), { changedBy: caller.changedBy });
    jsonResponse(res, 200, { ok: true, id: Number(params.id), ...refreshDeliveredRules(existing, null) });
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return errorResponse(res, 404, err.message, 'NOT_FOUND');
    }
    throw err;
  }
}, { signedInOperator: { action: 'remove a session rule' }, gatedAction: 'session-rule-write' });

// ── Session Rules self-improvement (D1b) ──
// Versioning + rollback, learnings→rule promotion, and the non-authoritative
// conflict-candidate signal. The Critic-gate for conflicting/autonomous edits is
// an IN-SESSION agent capability (the server cannot summon a Critic) — see
// `docs/session-rules-self-improvement.md`.

// POST /api/session-rules/promote — promote a learning into a rule (operator-confirmed)
route('POST', '/api/session-rules/promote', (req, res, _params, body) => {
  // #2032: a coordinator bound to a rotation epoch writes rules only from its
  // bound replacement thread, and none while it reconciles.
  if (coordinatorGateRefused(req, res, _callerProjectId(req), 'session-rule-write')) return;
  // This route mints a LIVE rule from AI-authored text, so it is the
  // operator's, exactly as approval is: the operator as the caller, then the
  // password. The password alone is no gate on an install that has none set.
  const caller = sessionRuleCaller(req, res, {
    projectId: body ? body.projectId : undefined,
    kind: body ? body.kind : undefined,
    proposalAction: false,
    action: 'promote a learning into a rule that governs sessions'
  });
  if (!caller) return;
  if (!body || body.learningId === undefined) {
    return errorResponse(res, 400, 'learningId is required', 'BAD_REQUEST');
  }
  const promoteCheck = projects.checkDeletePassword(body ? body.password : undefined);
  if (!promoteCheck.allowed) return errorResponse(res, 403, promoteCheck.error, 'FORBIDDEN');
  try {
    const rule = store.sessionRules.promoteFromLearning(Number(body.learningId), {
      content: body.content,
      projectId: body.projectId ?? null,
      createdBy: body.createdBy,
      // CC-6 (#381): the wrap-time self-critique loop promotes a learning into a 'wrap' rule.
      kind: body.kind,
      // SR-7K2P: optional Critic-gate attestation. Invalid → store throws BAD_REQUEST.
      criticGate: body.criticGate,
      // #569: authority comes from clearing the operator gate above, not from
      // the request claiming it. Without this the store would treat AI-authored
      // content as a proposal and the operator's own approval would land back
      // in the queue they just cleared; the wrap's proposal step calls the same
      // store method WITHOUT it and gets a proposal.
      approvedByOperator: true
    });
    jsonResponse(res, 201, { ...rule, ...refreshDeliveredRules(null, rule) });
  } catch (err) {
    if (err.code === 'NOT_FOUND') return errorResponse(res, 404, err.message, 'NOT_FOUND');
    if (err.code === 'BAD_REQUEST') return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    if (err.code === 'INVALID_PROJECT_ID') return errorResponse(res, 400, err.message, 'INVALID_PROJECT_ID');
    throw err;
  }
}, { maxBodySize: 256 * 1024, signedInOperator: { action: 'promote a session rule' }, gatedAction: 'session-rule-write' });

// PUT /api/session-rules/:id/status — the rule lifecycle's one door (#569,
// #1696, #1709). Approve ('active') or decline ('rejected') a proposal;
// retire an active rule ('retired') or restore a retired one ('active').
// Which moves are allowed at all is the store's SESSION_RULE_TRANSITIONS
// allow-list — a move it forbids is 400 INVALID_TRANSITION. An approval
// must carry `expectedContent`, the exact text the operator was shown, and
// is refused (409) if the rule no longer holds it (#1053). A rejection is
// RECORDED rather than deleted: the wrap proposes from recurring learnings,
// so a deleted decision would simply be re-proposed at the next wrap.
route('PUT', '/api/session-rules/:id/status', (req, res, params, body) => {
  // #2032: a coordinator bound to a rotation epoch writes rules only from its
  // bound replacement thread, and none while it reconciles.
  if (coordinatorGateRefused(req, res, _callerProjectId(req), 'session-rule-write')) return;
  if (!body || typeof body.status !== 'string') {
    return errorResponse(res, 400, 'status is required', 'BAD_REQUEST');
  }
  // Retiring takes a governing rule out of force for good — unlike
  // switching it off, which the operator can undo in place — so it carries
  // the same password gate as approval (Architect ruling on #1709).
  // Checked BEFORE the caller is resolved and BEFORE the rule is read at
  // all: a refused caller must not learn anything about the rule from this
  // request, including whether it exists. This is a deliberate asymmetry
  // from the 'active' branch below (which resolves the caller first,
  // matching main's existing, already-shipped approval order) — the
  // Architect's finding named the retirement password specifically.
  if (body.status === 'retired') {
    const check = projects.checkDeletePassword(body.password);
    if (!check.allowed) return errorResponse(res, 403, check.error, 'FORBIDDEN');
  }
  // Declining an AI proposal in its project is the one status change a
  // bound session may make — stated explicitly, not left to rely on
  // `ownProposal`'s independent `status === 'proposed'` check to
  // coincidentally also refuse a bound session's retire/restore attempt.
  const caller = sessionRuleCaller(req, res, {
    ruleId: Number(params.id),
    proposalAction: body.status === 'rejected',
    action: body.status === 'active' ? 'approve or restore a session rule'
      : body.status === 'retired' ? 'retire a governing rule'
        : 'change the status of a governing rule'
  });
  if (!caller) return;
  // 'active' is either an ordinary approval (password required, exactly as
  // before) or a restore from 'retired' (no password — it comes back
  // disabled, so it never starts governing on the strength of one click).
  // `caller.rule` is already resolved above, so this costs no second read.
  let restoreOnly = false;
  if (body.status === 'active') {
    if (caller.rule.status === 'retired') {
      restoreOnly = true;
    } else {
      const check = projects.checkDeletePassword(body.password);
      if (!check.allowed) return errorResponse(res, 403, check.error, 'FORBIDDEN');
    }
  }
  try {
    const rule = store.sessionRules.setStatus(Number(params.id), body.status, {
      changedBy: caller.changedBy,
      changeReason: body.changeReason,
      criticGate: body.criticGate,
      restoreOnly,
      // The text the operator was shown. Read only AFTER the password gate
      // above: a caller that cannot approve must not learn from a 409 whether
      // the text has changed, let alone what it now says.
      expectedContent: body.expectedContent
    });
    // One refresh covers an approval that also retired the rule it replaces:
    // both are in the store by now.
    jsonResponse(res, 200, { ...rule, ...refreshDeliveredRules(caller.rule, rule) });
  } catch (err) {
    if (err.code === 'NOT_FOUND') return errorResponse(res, 404, err.message, 'NOT_FOUND');
    if (err.code === 'BAD_REQUEST') return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    if (err.code === 'FORBIDDEN') return errorResponse(res, 403, err.message, 'FORBIDDEN');
    // #1709: the lifecycle forbids this exact move, or a password-free
    // restore attempt landed on a rule that stopped being retired between
    // this request's checks and its write.
    if (err.code === 'INVALID_TRANSITION') return errorResponse(res, 400, err.message, 'INVALID_TRANSITION');
    if (err.code === 'APPROVAL_REQUIRES_AUTHORITY') return errorResponse(res, 403, err.message, 'FORBIDDEN');
    if (err.code === 'EXPECTED_CONTENT_REQUIRED') {
      return errorResponse(res, 400, err.message, 'EXPECTED_CONTENT_REQUIRED');
    }
    // The current text goes back so the surface can show the operator what
    // they would actually be approving, instead of a bare refusal.
    if (err.code === 'CONTENT_CHANGED') {
      return errorResponse(res, 409, err.message, 'RULE_CONTENT_CHANGED', { currentContent: err.currentContent });
    }
    // #1696: approving a replacement whose target is no longer the rule it
    // was shown against — either a different replacement already won
    // (SUPERSEDED), or this is an edit/rollback whose target rule is gone
    // (TARGET_INACTIVE, which would otherwise resurrect edited text).
    if (err.code === 'REPLACEMENT_SUPERSEDED') {
      return errorResponse(res, 409, err.message, 'REPLACEMENT_SUPERSEDED', { targetId: err.targetId, supersededBy: err.supersededBy });
    }
    if (err.code === 'REPLACEMENT_TARGET_INACTIVE') {
      return errorResponse(res, 409, err.message, 'REPLACEMENT_TARGET_INACTIVE', { targetId: err.targetId });
    }
    throw err;
  }
}, { maxBodySize: 256 * 1024, signedInOperator: { action: 'change a session rule\'s status' }, gatedAction: 'session-rule-write' });

// POST /api/session-rules/bulk-decide — wires #2852's delegated/bulk
// rule-proposal decision pathway (`lib/session-rules-bulk.js`,
// `lib/settings-rules-routes.js`) to a live route for the first time
// (#3558): decide several pending proposals with one call, rather than the
// one-at-a-time door above. Operator-only for now — `decideRuleProposal`
// supports delegated-architect/delegated-pm/custom-delegate approval
// modes, but those need their own caller-identity resolution this car does
// not build; called here with `approvalMode: 'operator-only'` so its own
// authorization and self-approval checks (A2016) still run for real on
// every item, never bypassed. Body: { decision: 'approve'|'reject',
// items: [{id, expectedContent?}], password? } — `password` is required,
// and checked once up front, only when deciding `'approve'` (the same gate
// the single-rule door above applies; #1053/#1709). An approve item's
// `expectedContent` must be the EXACT text the operator was shown (the
// same contract the single-rule door enforces via `body.expectedContent`)
// — this route never substitutes its own fresh DB read for it, which
// would make the #1053 content-drift check compare a rule against itself
// and always pass.
route('POST', '/api/session-rules/bulk-decide', (req, res, _params, body) => {
  if (coordinatorGateRefused(req, res, _callerProjectId(req), 'session-rule-write')) return;
  if (!operatorProjectCaller(req, res, 'decide pending rule proposals in bulk')) return;
  if (!body || !Array.isArray(body.items) || body.items.length === 0) {
    return errorResponse(res, 400, 'items (a non-empty array of {id, expectedContent?}) is required', 'BAD_REQUEST');
  }
  if (body.decision !== 'approve' && body.decision !== 'reject') {
    return errorResponse(res, 400, 'decision must be "approve" or "reject"', 'BAD_REQUEST');
  }
  if (body.decision === 'approve') {
    for (const item of body.items) {
      if (!item || typeof item.expectedContent !== 'string') {
        return errorResponse(res, 400, 'every item needs expectedContent (the exact text the operator was shown) to approve', 'BAD_REQUEST');
      }
    }
    const check = projects.checkDeletePassword(body.password);
    if (!check.allowed) return errorResponse(res, 403, check.error, 'FORBIDDEN');
  }

  const approved = [];
  const rejected = [];
  const errors = [];
  for (const item of body.items) {
    const rawId = item && item.id;
    const id = Number(rawId);
    const rule = Number.isInteger(id) ? store.sessionRules.get(id) : null;
    if (!rule) {
      errors.push({ ruleId: rawId, code: 'NOT_FOUND', message: `Session rule ${rawId} not found` });
      continue;
    }
    if (rule.status !== 'proposed') {
      errors.push({ ruleId: rule.id, code: 'NOT_PENDING', message: `Session rule ${rule.id} is "${rule.status}", not a pending proposal` });
      continue;
    }
    // `decideRuleProposal` is authorization-only — it decides WHETHER this
    // caller may act, but writes nothing. The actual state transition is
    // `store.sessionRules.setStatus`, the same door the single-rule route
    // above uses (#1053's content-drift check included, via
    // `expectedContent` on an approval).
    const decided = settingsRulesRoutes.decideRuleProposal({
      approvalMode: 'operator-only',
      caller: { principal: 'operator', id: 'operator' },
      decision: body.decision,
      proposal: { id: String(rule.id), authoredBy: rule.createdBy }
    });
    if (!decided.ok) {
      errors.push({ ruleId: rule.id, code: decided.code, message: decided.message });
      continue;
    }
    try {
      const updated = store.sessionRules.setStatus(rule.id, body.decision === 'approve' ? 'active' : 'rejected', {
        changedBy: 'operator',
        expectedContent: body.decision === 'approve' ? item.expectedContent : undefined
      });
      // Same as the single-rule door above: an approval can move a rule
      // into force (or, via a replacement, retire the one it replaces out
      // of force) — a cleared session must read the new text on its next
      // start, not the pre-decision files. Merged the same way that route
      // merges it into its own response (a `deliveryWarning` on failure).
      const refreshResult = refreshDeliveredRules(rule, updated);
      (body.decision === 'approve' ? approved : rejected).push({ ...updated, ...refreshResult });
    } catch (err) {
      // Mirrors the single-rule door's own CONTENT_CHANGED -> 409
      // RULE_CONTENT_CHANGED mapping, just folded into this item's slot in
      // the aggregate response instead of a whole-request HTTP error.
      const code = err.code === 'CONTENT_CHANGED' ? 'RULE_CONTENT_CHANGED' : (err.code || 'INTERNAL_ERROR');
      const entry = { ruleId: rule.id, code, message: err.message };
      if (err.currentContent !== undefined) entry.currentContent = err.currentContent;
      errors.push(entry);
    }
  }

  jsonResponse(res, 200, { approved, rejected, errors });
}, { maxBodySize: 256 * 1024, signedInOperator: { action: 'decide pending rule proposals in bulk' }, gatedAction: 'session-rule-write' });

// ── Learnings (#569) ──
// Until now there were no learnings routes at all, so the tier a learning sits
// at — the thing deciding whether it reaches a future session — was reachable
// only from inside the process. An operator could neither see the backlog nor
// correct a wrong promotion.

// GET /api/learnings?projectId=&tier=
route('GET', '/api/learnings', (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const projectId = url.searchParams.get('projectId');
  if (!projectId) return errorResponse(res, 400, 'projectId is required', 'BAD_REQUEST');
  const pid = requireNumericProjectId(res, projectId);
  if (pid === null) return;
  const tier = url.searchParams.get('tier') || undefined;
  jsonResponse(res, 200, { learnings: store.learnings.list(pid, { tier }) });
});

// PUT /api/learnings/:id/tier — correct a learning's tier by hand.
// The loop advances tiers on its own via recurrence; this is the operator's
// override for when it advanced something they disagree with, or held back
// something they want live now. An active learning is rendered into its
// project's session primes, so the override is the operator's alone (#2018).
route('PUT', '/api/learnings/:id/tier', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'change a learning\'s tier')) return;
  if (!body || typeof body.tier !== 'string') {
    return errorResponse(res, 400, 'tier is required', 'BAD_REQUEST');
  }
  try {
    jsonResponse(res, 200, store.learnings.setTier(Number(params.id), body.tier));
  } catch (err) {
    if (err.code === 'NOT_FOUND') return errorResponse(res, 404, err.message, 'NOT_FOUND');
    if (err.code === 'BAD_REQUEST') return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    throw err;
  }
}, { maxBodySize: 64 * 1024, signedInOperator: { action: 'change a learning\'s tier' } });

// POST /api/session-rules/conflicts — non-authoritative conflict-candidate signal
route('POST', '/api/session-rules/conflicts', (_req, res, _params, body) => {
  if (!body || typeof body.content !== 'string' || !body.content.trim()) {
    return errorResponse(res, 400, 'content (non-empty string) is required', 'BAD_REQUEST');
  }
  // A null projectId is a legitimate unscoped query; a PRESENT one must name a
  // real project (#1121) or the comparison silently runs against nothing.
  if (body.projectId !== undefined && body.projectId !== null
      && requireNumericProjectId(res, body.projectId) === null) return;
  const candidates = store.sessionRules.findConflictCandidates(body.content, body.projectId ?? null, { kind: body.kind });
  jsonResponse(res, 200, { candidates });
}, { maxBodySize: 256 * 1024 });

// GET /api/session-rules/:id/versions — version history (newest first)
route('GET', '/api/session-rules/:id/versions', (_req, res, params) => {
  const rule = store.sessionRules.get(Number(params.id));
  if (!rule) return errorResponse(res, 404, `Session rule ${params.id} not found`, 'NOT_FOUND');
  const versions = store.sessionRules.listVersions(Number(params.id));
  jsonResponse(res, 200, { versions });
});

// POST /api/session-rules/:id/restore — roll back to a prior version.
// Restore is a mutation like PUT/DELETE, so shipped Master baseline rules take
// the same eyes-open gate when the restore would weaken them (content change
// or restoring a disabled snapshot) — the gate predicates must stay symmetric
// across every path that can alter a rule, or the confirm is bypassable.
route('POST', '/api/session-rules/:id/restore', (req, res, params, body) => {
  // #2032: a coordinator bound to a rotation epoch writes rules only from its
  // bound replacement thread, and none while it reconciles.
  if (coordinatorGateRefused(req, res, _callerProjectId(req), 'session-rule-write')) return;
  if (!body || body.versionNo === undefined) {
    return errorResponse(res, 400, 'versionNo is required', 'BAD_REQUEST');
  }
  const caller = sessionRuleCaller(req, res, {
    ruleId: Number(params.id),
    proposalAction: false,
    action: 'restore an earlier version of a session rule'
  });
  if (!caller) return;
  try {
    const existing = caller.rule;
    if (refuseUnconfirmedBaselineEdit(existing, body.confirmBaselineEdit === true)) {
      const target = store.sessionRules.listVersions(Number(params.id))
        .find((v) => v.versionNo === Number(body.versionNo));
      // #1048 — a versionNo that does not exist is NOT a weakening, so it must
      // not answer CONFIRM_REQUIRED: that would tell the caller to confirm an
      // operation that can never succeed, and shadow the accurate answer.
      //
      // The existence check is deliberately NOT hoisted above this gate, which
      // is what the issue suggests: `store.sessionRules.restore` already
      // validates it and throws NOT_FOUND, which the catch below maps to 404.
      // Pre-checking here would put the same rule in two places — and the gate
      // must stay symmetric across every path that can alter a rule, so a
      // second copy is the thing most likely to drift. Falling through gives
      // the authoritative answer from the one owner of it.
      const weakens = Boolean(target)
        && (target.content !== existing.content || !target.enabled);
      if (weakens) {
        return errorResponse(res, 400,
          'This is a shipped Admin-PM boundary rule — restoring a version that changes or disables it requires confirmBaselineEdit: true (Restore defaults always recovers the baseline)',
          'CONFIRM_REQUIRED');
      }
    }
    // SR-7K2P: optional Critic-gate attestation. Invalid → store throws BAD_REQUEST.
    const rule = store.sessionRules.restore(Number(params.id), Number(body.versionNo), { changedBy: caller.changedBy, criticGate: body.criticGate });
    // #1696: a version rollback that changes an active, non-master rule's
    // text files a replacement proposal instead of applying it — same 202
    // contract as the PUT route above.
    jsonResponse(res, rule.replacementProposed ? 202 : 200, { ...rule, ...refreshDeliveredRules(existing, rule) });
  } catch (err) {
    if (err.code === 'NOT_FOUND') return errorResponse(res, 404, err.message, 'NOT_FOUND');
    if (err.code === 'BAD_REQUEST') return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    // #1709: a retired rule's text is history — restore it (via PUT .../status) first.
    if (err.code === 'RULE_RETIRED') return errorResponse(res, 409, err.message, 'RULE_RETIRED');
    // #1696: a second text change while one replacement is still pending —
    // approve or reject that proposal before filing another.
    if (err.code === 'REPLACEMENT_PENDING') {
      return errorResponse(res, 409, err.message, 'REPLACEMENT_PENDING', { pendingReplacementId: err.pendingReplacementId });
    }
    throw err;
  }
}, { signedInOperator: { action: 'restore a session rule' }, gatedAction: 'session-rule-write' });

// GET /api/system
route('GET', '/api/system', (_req, res) => {
  const stats = system.getStats();
  jsonResponse(res, 200, stats);
});

// GET /api/system/health — the machine-wide conditions the dashboard's system
// health panel renders (#345) — every condition the detector list assembles.
// Each is `fired` / `clear` / `unknown`; see lib/system-health for the roster.
// Async because the Full Disk Access probe reads a directory in the scanner
// child under a deadline — the one read that must never happen on this loop (#859).
route('GET', '/api/system/health', async (_req, res) => {
  const health = await systemHealth.getHealth();
  jsonResponse(res, 200, health);
});

// GET /api/system/medusa-drift — whether the local Jason-Vaughan/Medusa
// checkout is behind its own origin/main, and whether the running Hub's
// in-memory build disagrees with what's on disk (#2956). `?refresh=1` forces
// a fresh check (fetching origin/main first) rather than reading the cache.
route('GET', '/api/system/medusa-drift', async (req, res) => {
  const refresh = new URL(req.url, 'http://localhost').searchParams.get('refresh') === '1';
  const drift = refresh ? await medusaDrift.refreshDrift() : await medusaDrift.getDrift();
  jsonResponse(res, 200, drift);
});

// POST /api/system/medusa-drift/apply — the one-click Operator action
// #2956's own proposal asked for: fast-forward the local Medusa checkout
// onto origin/main when behind, restart com.medusa.hub when it needs one
// (or was just fast-forwarded), then answer with the fresh snapshot.
// Refuses rather than discarding on a dirty checkout -- see
// lib/medusa-drift.js#applyDriftAction's own doc for why that differs from
// lib/update-applier.js's discardDirty option for TangleClaw's own update.
route('POST', '/api/system/medusa-drift/apply', async (_req, res) => {
  const result = await medusaDrift.applyDriftAction();
  if (result.ok) {
    jsonResponse(res, 200, result);
    return;
  }
  jsonResponse(res, result.code === 'git-error' || result.code === 'restart-failed' ? 500 : 409, result);
}, { signedInOperator: { action: 'fast-forward the local Medusa checkout and/or restart com.medusa.hub' } });

// GET /api/system/pty-activity — terminal attaches and detaches through the
// `/terminal` proxy since this process started (#1949). Release-candidate
// certification reads it for its PTY-use target; `instance` changes with every
// process, so a reader can tell a restart from a counter going backwards.
route('GET', '/api/system/pty-activity', (_req, res) => {
  jsonResponse(res, 200, ptyActivity.snapshot());
});

// GET /api/engines — `?refresh=1` re-reads the operator's login PATH before
// probing, rather than reusing the cached one. That is what the setup wizard's
// "Check again" calls: the operator has just installed an engine in another
// window, and an installer that edits their shell profile changes the PATH
// itself, not only what sits on it.
route('GET', '/api/engines', async (req, res) => {
  const refresh = new URL(req.url, 'http://localhost').searchParams.get('refresh') === '1';
  // Awaited, not run synchronously: resolving the login PATH means starting the
  // operator's shell and running their profile, which is unbounded work someone
  // else wrote. Doing that on the event loop inside a route is the defect this
  // whole branch exists to remove.
  if (refresh) await engines.refreshDetectionPath();
  let list = engines.listWithAvailability();
  // Resolve the login PATH before answering "nothing found". The boot probe is
  // fire-and-forget, so a request landing before it settles would otherwise be
  // told detection could not look — reporting a race as a finding, which is the
  // unknown-vs-known conflation this release exists to remove.
  //
  // Keyed on ATTEMPTED, not succeeded: a shell that cannot answer never sets
  // succeeded, so keying on that would re-probe on every request for exactly
  // the operators stuck on this step pressing buttons. Worst case is one
  // request paying for up to two shell starts (`-lic`, then `-lc`, 6s each);
  // afterwards the answer is cached until something explicitly asks for a new
  // one. `?refresh=1` is that explicit ask, and it is a button press.
  if (!list.some((e) => e && e.available) && !engines.detectionProbeAttempted()) {
    await engines.refreshDetectionPath();
    list = engines.listWithAvailability();
  }
  // `detectionCertain: false` means no login shell answered, so detection saw
  // only the PATH launchd gives this service and "not installed" is not a
  // trustworthy answer (#346). The wizard shows that rather than presenting a
  // guess as a fact — and it is what lets an operator whose engine IS installed
  // get past a step that would otherwise be a locked door.
  const certain = list.some((e) => e && e.available) || engines.detectionWasProbed();
  jsonResponse(res, 200, { engines: list, detectionCertain: certain });
});

/**
 * Validate an untrusted engine-id route param (`:id` on every `/api/engines/*`
 * route, this one included). `matchRoute` (`lib/routes/_kernel.js`)
 * `decodeURIComponent`s the segment AFTER matching it against `[^/]+`, so a
 * percent-encoded `..%2F..` carries a real `/` by the time a handler sees
 * `params.id` — which then reaches `path.join` unsanitized inside
 * `store.engines.get`/`.list()`'s filename construction. Restricting the
 * charset here, at the route layer, closes it for every `:id`-keyed engine
 * route without editing `lib/engines.js` or `lib/store.js` (mirrors
 * `_isValidSid`'s same rationale for `/api/continuity/*`'s `:sid`).
 * A bundled engine id is a bare lowercase word (`claude`, `codex`); a
 * connection-backed one adds a colon-separated suffix (`openclaw:<connId>`)
 * — both fit this charset, and `/` or `.` never legitimately appear in one.
 * @param {string} id - Decoded route parameter
 * @returns {boolean} True when safe to use as an engine-profile filename key
 */
function _isValidEngineId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_:-]+$/.test(id);
}

// GET /api/engines/inventory — every engine profile's read-only capability
// and locally-discovered installed-extension inventory (#764), covering ALL
// profiles including `pickerHidden` ones (OpenClaw). Registered before
// `/api/engines/:id` below: that route's `:id` segment would otherwise match
// the literal path "inventory" first, since routes match in registration
// order (`matchRoute` in `lib/routes/_kernel.js`).
route('GET', '/api/engines/inventory', (_req, res) => {
  jsonResponse(res, 200, { engines: engineTabs.inventory() });
});

// GET /api/engines/catalog/sunset-alerts (#3441): every LIVE session, across
// every project, the activity observer currently suspects is running a
// retired/sunset model -- so the Engines & Quotas settings page can show a
// recovery banner without the operator having to notice on their own.
// Read-only; takes no action itself. `catalog` and `sunset-alerts` are both
// literal segments, so this can never collide with the `:id`-keyed routes
// above/below regardless of registration order (their own comments already
// note that distinct-segment-count rule) -- no engine id is ever literally
// "catalog" followed by a path segment named "sunset-alerts".
route('GET', '/api/engines/catalog/sunset-alerts', (_req, res) => {
  const alerts = [];
  for (const session of store.sessions.listLiveAll()) {
    const observed = activityObserver.get(session.id);
    if (!observed.modelRetirementSuspected) continue;
    const project = store.projects.get(session.projectId);
    if (!project) continue;
    alerts.push({
      projectName: project.name, sessionId: session.id, engineId: session.engineId,
      modelRetirementMatch: observed.modelRetirementMatch
    });
  }
  jsonResponse(res, 200, { alerts });
});

// GET /api/engines/:id/inventory — one engine's row from the same inventory.
// A distinct path segment count from `/api/engines/:id` (below), so
// registration order relative to it does not matter.
route('GET', '/api/engines/:id/inventory', (_req, res, params) => {
  if (!_isValidEngineId(params.id)) {
    return errorResponse(res, 400, 'Invalid engine id', 'BAD_REQUEST');
  }
  const row = engineTabs.inventoryFor(params.id);
  if (!row) {
    return errorResponse(res, 404, `Engine "${params.id}" not found`, 'NOT_FOUND');
  }
  jsonResponse(res, 200, row);
});

// GET /api/engines/:id/models — the models this engine offers right now, each
// with whether it is actually selectable (#2188). The picker's own read, not
// a reuse of the raw `/api/engines/:id` introspection endpoint above — that
// endpoint's own comment says a browser caller must not read it directly.
// `source` says where the list comes from and how old it is (#4265).
// `display: true` reuses `engine-models.js`'s bounded read-cache, the same
// one the project poll already opts into, so a settings/launch modal
// re-rendering this on every keystroke of an unrelated field does not re-read
// the Codex cache file each time.
// #3440 PRR-A/PRR-B R-Gate BLOCKING 1: async, not sync — Antigravity's
// `agy-models-cli` roster needs a subprocess read, which the sync
// `offeredWithAvailability` can never make; `offeredWithAvailabilityAsync`
// answers correctly for every engine, sync or async roster alike, and the
// route framework already dispatches async handlers elsewhere in this file.
route('GET', '/api/engines/:id/models', async (_req, res, params) => {
  if (!_isValidEngineId(params.id)) {
    return errorResponse(res, 400, 'Invalid engine id', 'BAD_REQUEST');
  }
  const profile = engines.resolveProfile(params.id);
  if (!profile) {
    return errorResponse(res, 404, `Engine "${params.id}" not found`, 'NOT_FOUND');
  }
  jsonResponse(res, 200, await engineModels.offeredWithAvailabilityAsync(profile, { display: true }));
});

// POST /api/engines/:id/models/refresh — the same answer after reading the CLI's
// list again (#4265). For Antigravity that runs `agy models`; Codex and Grok keep
// theirs in a file that only the CLI renews, so it is that file read once more. A
// read that fails is no error here: the answer holds the last good list, and
// `source.reason` says why there is no newer one.
route('POST', '/api/engines/:id/models/refresh', async (_req, res, params) => {
  if (!_isValidEngineId(params.id)) {
    return errorResponse(res, 400, 'Invalid engine id', 'BAD_REQUEST');
  }
  const profile = engines.resolveProfile(params.id);
  if (!profile) {
    return errorResponse(res, 404, `Engine "${params.id}" not found`, 'NOT_FOUND');
  }
  jsonResponse(res, 200, await engineModels.refreshModels(profile));
});

// GET /api/engines/:id/effort?model=<id> — this engine's reasoning-effort
// levels right now (#2188's effort axis). `model` is required for a
// `perModel` engine (Codex) — its levels differ by model, read fresh from the
// same roster `/models` above reads — and ignored otherwise. Omitted or
// unconfirmable for a `perModel` engine, this answers an empty `levels` list
// rather than guessing a model to check against.
route('GET', '/api/engines/:id/effort', async (req, res, params) => {
  if (!_isValidEngineId(params.id)) {
    return errorResponse(res, 400, 'Invalid engine id', 'BAD_REQUEST');
  }
  const profile = engines.resolveProfile(params.id);
  if (!profile) {
    return errorResponse(res, 404, `Engine "${params.id}" not found`, 'NOT_FOUND');
  }
  const query = parseQuery(reqUrl(req).search);
  const modelId = typeof query.model === 'string' && query.model.trim() ? query.model.trim() : null;
  jsonResponse(res, 200, await engineModels.offeredEffortsWithAvailabilityAsync(profile, modelId, { display: true }));
});

// GET /api/engines/:id
route('GET', '/api/engines/:id', (_req, res, params) => {
  if (!_isValidEngineId(params.id)) {
    return errorResponse(res, 400, 'Invalid engine id', 'BAD_REQUEST');
  }
  const profile = engines.getWithAvailability(params.id);
  if (!profile) {
    return errorResponse(res, 404, `Engine "${params.id}" not found`, 'NOT_FOUND');
  }
  // The RAW profile, deliberately — this is the introspection endpoint, and it
  // carries fields the client projection drops on purpose (`detection`,
  // `errorPatterns`, `statusPage`). It is therefore the one engine response
  // that does NOT carry #736's usable-`name` guarantee, which is safe only
  // while no browser code calls it; `test/engine-picker-gating.test.js` pins
  // that no file under `public/` does. A future browser caller must route
  // through `engineClientPayload` rather than reading this shape.
  jsonResponse(res, 200, profile);
});

// GET /api/models/status — Upstream service status for all engines
route('GET', '/api/models/status', (_req, res) => {
  jsonResponse(res, 200, { status: modelStatus.getStatus() });
});

// GET /api/update-status — Cached update check result
route('GET', '/api/update-status', (_req, res) => {
  jsonResponse(res, 200, updateChecker.getCachedStatus());
});

// Fixed identifiers only. Never open a second handle or initialize a missing
// table to make verification succeed.
const UPDATE_VERIFICATION_SQL = `
  SELECT (SELECT max(version) FROM main.schema_version) AS schemaVersion,
         (SELECT count(*) FROM main.projects) AS projects,
         (SELECT count(*) FROM main.sessions) AS sessions,
         (SELECT count(*) FROM main.kaizen_items) AS kaizen_items,
         (SELECT count(*) FROM main.release_leases) AS release_leases,
         (SELECT count(*) FROM main.session_rules) AS session_rules,
         (SELECT count(*) FROM main.shared_documents) AS shared_documents,
         (SELECT count(*) FROM main.decision_requests) AS decision_requests`;

/** Return only evidence bound to this boot. A late SHA baseline cannot prove what started. */
function _updateVerification() {
  const { runningVersion, startupSha, shaBaselineSource, startedAt } = serverInfo.getServerInfo();
  if (shaBaselineSource !== 'startup' || typeof startupSha !== 'string' || !/^[0-9a-f]{40}$/.test(startupSha)
    || typeof runningVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(runningVersion)
    || typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt))
    || new Date(startedAt).toISOString() !== startedAt || Date.parse(startedAt) > Date.now()) return null;
  const db = store.getDb();
  if (!db) return null;
  // Pin the snapshot before checking it. A single failure is sufficient and
  // the diagnostic must never travel with the result.
  return require('./lib/store/_db')._withSavepoint(() => {
    const { schemaVersion, ...counts } = db.prepare(UPDATE_VERIFICATION_SQL).get();
    if (schemaVersion !== store.CURRENT_SCHEMA_VERSION
      || Object.keys(counts).length !== 7
      || !Object.values(counts).every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
    const check = db.prepare('PRAGMA main.quick_check(1)').all();
    if (check.length !== 1 || check[0].quick_check !== 'ok') return null;
    const checkedAt = new Date().toISOString();
    if (checkedAt < startedAt) return null;
    return { runningVersion, startupSha, startedAt, checkedAt, quickCheck: 'ok', schemaVersion, counts };
  });
}

route('GET', '/api/update/verification', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  // GET bypasses the launch binding guard, including its signedInOperator option.
  if (!_requireSignedInOperator(req, res, { action: 'verify the database after an update' })) return;
  if ([sharedDocsAccess.LAUNCH_HEADER, sharedDocsAccess.PROJECT_HEADER, sharedDocsAccess.ROLE_HEADER,
    sharedDocsAccess.AUTHORITY_GENERATION_HEADER, 'x-tangleclaw-engine-thread', 'x-tangleclaw-workspace-id']
    .some((key) => Object.hasOwn(req.headers, key))) {
    return errorResponse(res, 403, 'Use the signed-in dashboard without launch headers.', 'MIXED_CALLER');
  }
  if (reqUrl(req).search) {
    return errorResponse(res, 400, 'The verification report takes no parameters.', 'INVALID_PARAMETERS');
  }
  let report;
  try {
    report = _updateVerification();
  } catch {
    // SQLite errors can include file paths and row content. Fail without echoing them.
    report = null;
  }
  if (!report) return errorResponse(res, 503, 'Post-update verification failed or is unavailable.', 'VERIFICATION_UNAVAILABLE');
  jsonResponse(res, 200, report);
});

// POST /api/update/check — measure now, rather than reporting whatever the
// periodic timer last saw.
//
// The timer alone cannot keep the answer current: it fires on a long interval, so
// a release published just after a check stays invisible for most of its life,
// and the dashboard's own status poll only re-read the same cached value. This
// is the route that lets a page load, a tab regaining focus, or the operator
// asking directly produce a real measurement.
//
// POST rather than a flag on the GET because it has a side effect — it can start
// a network call. `GET /api/update-status` stays a cheap, side-effect-free cache
// read for the consumers that just want the last known answer.
//
// `{"manual": true}` selects the tighter staleness floor: an explicit request is
// owed a real check, where an automatic one should settle for a recent answer.
// Throttling and single-flight both live in `refreshIfStale`, so no amount of
// reloading turns into a poll loop against origin.
route('POST', '/api/update/check', (_req, res, _params, body) => {
  const maxAge = updateChecker.resolveRefreshFloor(body && body.manual === true);

  // Responds with the status object unchanged — deliberately the same shape as
  // the GET, so nothing has to branch on which route it asked. Whether this was
  // a fresh measurement or a throttled cache hit is already observable in
  // `checkedAt`, which does not move when the cache is reused; a separate
  // `refreshed` flag would be a second encoding of the same fact.
  updateChecker.refreshIfStale(maxAge, (status) => {
    jsonResponse(res, 200, status);
  });
});

// POST /api/update/apply — the self-update ACTION (#228/#229, UB). Fetches +
// checks out the latest release tag; does NOT restart. The client chains
// POST /api/server/restart on a 200. A refused safety guard (dirty tree, no
// update, wrong ref, not a git checkout, files to reconcile, a conflicted
// rebase attempt on a local branch) returns 409 with a stable `code`, and the
// checkout is as it was. The two 500s are the failures
// where that cannot be promised: `git-error`, an unexpected git failure with the
// pre-update `fromSha`, and `recovery-failed`, where putting the checkout back
// after a failed step did not fully succeed and `recovery` says what is where.
// The update runs in a process of its own (#4207): the server answers other
// requests meanwhile, and finishes this one also when the browser has gone.
route('POST', '/api/update/apply', async (req, res, _params, body) => {
  // #1861 — the same caller gate as restart. Checking for an update is not a
  // governed mutation and stays open; applying one is.
  if (controlRefused(res, { surface: 'update-apply', subject: { kind: 'caller', caller: resolveControlCaller(req) } })) return;
  // `discardDirty` opts into removing TangleClaw-written files that block the
  // update (#711 chunk 03). A strict-boolean gate like bindAllInterfaces': a
  // truthy string from a sloppy client must not authorize a discard.
  const result = await updateRunner.applyUpdate({
    discardDirty: !!(body && body.discardDirty === true)
  });
  if (result.ok) {
    jsonResponse(res, 200, result);
    // An open decision to deploy this version is settled now (#4034).
    deployDecisions.afterUpdate(result);
    return;
  }
  jsonResponse(res, result.code === 'git-error' || result.code === 'recovery-failed' ? 500 : 409, result);
}, { waitsForUpdate: true, waitsForInstallWrap: true });

// POST /api/update/pull — the safe fast-forward Pull action (#1223). Shown
// only when the dashboard's last poll said `canFastForwardPull: true`; this
// route re-verifies the same three preconditions against a FRESH
// measurement rather than trusting that poll (`behindOrigin.pullFastForward`),
// because the poll that rendered the button can be up to 15 minutes old.
// Returns 409 `PULL_NOT_SAFE` if the recheck fails, 409 `MERGE_FAILED` if
// `git merge --ff-only` itself refuses (the checkout moved again in the gap),
// 500 `GIT_ERROR` if git itself is unavailable, or 200 with the SHAs moved
// and a `restartMechanism` so the client can immediately offer the restart
// this clone (the live install) now needs.
route('POST', '/api/update/pull', async (req, res) => {
  // P20 names this route operator-only, unlike its siblings /api/server/restart
  // and /api/update/apply (which admit any clear project caller too) — a git
  // merge against the live checkout's own working tree is a step up from
  // restarting or re-checking out a release tag. Before any other check, so
  // a refused caller learns nothing else about the route (#1746/#1752 pattern).
  if (!operatorProjectCaller(req, res, 'pull origin/main into this checkout')) return;
  // #1861 — the same caller gate as restart and update-apply: a held caller
  // never mutates the checkout.
  if (controlRefused(res, { surface: 'update-pull', subject: { kind: 'caller', caller: resolveControlCaller(req) } })) return;
  // The render-time gate (canFastForwardPull) already hides the button when
  // the operator turned the behind-origin check off — this closes the same
  // gap for a DIRECT call to the route, which skips that button entirely. An
  // operator who set the kill switch (metered connection, privacy, or a test
  // process that must not touch `.git`) must not have this install merge
  // anyway just because something else knows the route exists.
  if (!behindOrigin.isCheckEnabled(store.config.load())) {
    return errorResponse(res, 409, 'The behind-origin check is turned off for this install.', 'CHECK_DISABLED');
  }
  const result = await behindOrigin.pullFastForward();
  if (!result.ok) {
    return errorResponse(res, result.code === 'GIT_ERROR' ? 500 : 409, result.error, result.code);
  }
  jsonResponse(res, 200, {
    ok: true,
    fromSha: result.fromSha,
    toSha: result.toSha,
    restartMechanism: serverInfo.detectRestartMechanism()
  });
}, { waitsForUpdate: true, holdsUpdatesBack: true });

// POST /api/tmux/mouse — set a session-level mouse value, or `unset: true`
// to remove the override so the session inherits the global again (#579).
route('POST', '/api/tmux/mouse', (_req, res, _params, body) => {
  if (!body || typeof body.session !== 'string') {
    return errorResponse(res, 400, 'session is required', 'BAD_REQUEST');
  }
  const unset = body.unset === true;
  if (!unset && typeof body.on !== 'boolean') {
    return errorResponse(res, 400, 'on must be a boolean (or pass unset: true)', 'BAD_REQUEST');
  }
  if (unset && typeof body.on === 'boolean') {
    return errorResponse(res, 400, 'on and unset are mutually exclusive', 'BAD_REQUEST');
  }

  try {
    const tmuxName = tmux.toSessionName(body.session);
    if (unset) {
      tmux.unsetMouse(tmuxName);
    } else {
      tmux.setMouse(tmuxName, body.on, { hooks: !!body.hooks });
    }
    // Report the post-op EFFECTIVE state — after an unset that is whatever
    // the session now inherits, which the client cannot know on its own.
    const state = tmux.getMouseState(tmuxName);
    jsonResponse(res, 200, {
      mouse: state.on,
      explicit: state.explicit,
      session: body.session
    });
  } catch (err) {
    return errorResponse(res, 404, err.message, 'NOT_FOUND');
  }
});

// GET /api/ports — List all port leases (optional ?host= filter). Polled by
// the landing page and tens of kilobytes on a busy host, so it travels as
// `GET /api/projects` does (#4072): gzip when accepted, a weak ETag, a
// bodiless 304 to a poll that already holds this list (#4350).
route('GET', '/api/ports', async (req, res) => {
  const url = reqUrl(req);
  const hostFilter = url.searchParams.get('host') || undefined;
  const leases = porthub.getLeases(hostFilter ? { host: hostFilter } : undefined);
  const grouped = {};
  for (const lease of leases) {
    const key = lease.host === 'localhost' ? lease.project : `${lease.host}/${lease.project}`;
    if (!grouped[key]) grouped[key] = [];
    grouped[key].push(lease);
  }

  // System-detected listeners no lease accounts for (localhost only). Their
  // identities, not just a count, so a caller can see WHICH ports are taken
  // before picking one (#814). From the periodic scan's cache: the lease route
  // asks the machine fresh, this listing does not need to. The scan reads the
  // same sources as the lease probe (lsof plus the kernel socket table), so
  // root's listeners are listed too; the list is as old as the last scan, and
  // empty when scanning is off.
  const leasedPortSet = new Set(leases.filter(l => l.host === 'localhost').map(l => l.port));
  const systemPorts = portScanner.getSystemPorts()
    .filter(sp => !leasedPortSet.has(sp.port))
    .map(sp => ({ port: sp.port, pid: sp.pid, command: sp.command }));

  await projectListDelivery.sendJson(req, res, 200, {
    totalLeases: leases.length,
    systemPortCount: systemPorts.length,
    systemPorts,
    leases,
    grouped
  });
});

// POST /api/ports/lease — Create or renew a lease
route('POST', '/api/ports/lease', (_req, res, _params, body) => {
  if (!body || !body.port || !body.project || !body.service) {
    return errorResponse(res, 400, 'port, project, and service are required', 'BAD_REQUEST');
  }
  // A port sent as a string ("8443") would skip the listener probe, which
  // checks for an integer, and be granted unchecked. Normalize once here.
  const leasePort = Number(body.port);
  if (!Number.isInteger(leasePort) || leasePort < 1 || leasePort > 65535) {
    return errorResponse(res, 400, `port must be an integer from 1 to 65535 (got ${JSON.stringify(body.port)})`, 'BAD_REQUEST');
  }
  // Through PortHub, not the store directly, so the machine is asked before
  // the registry answers "free" (#814) — this is the path every managed
  // project is told to use, and it was the one path without the check.
  const result = porthub.registerPort(leasePort, body.project, body.service, {
    host: body.host || 'localhost',
    // The HTTP default has always been a non-permanent lease; PortHub's own
    // default is permanent, so the route states it.
    permanent: body.permanent === true,
    ttlMs: body.ttl || null,
    description: body.description || null,
    autoRenew: body.autoRenew === true,
    force: body.force === true,
    adoptListener: body.adoptListener === true,
    // Passed through unvalidated on purpose: `store.portLeases.lease` owns
    // these vocabularies and throws BAD_REQUEST naming the legal values, so a
    // second check here could only drift from it.
    reach: body.reach,
    ownerKind: body.ownerKind
  });
  if (result.success) {
    return jsonResponse(res, 201, { ...result.lease, listenerCheck: result.listenerCheck });
  }
  // A port already owned by another project, or held by a process no lease
  // records, is a conflict, not a malformed request — 409 lets a caller retry
  // against a different port, and the owner or listener in the body is what
  // makes that decision possible without a second call.
  if (result.code === 'PORT_CONFLICT') {
    return jsonResponse(res, 409, { error: result.error, code: 'PORT_CONFLICT', owner: result.owner });
  }
  if (result.code === 'PORT_IN_USE') {
    return jsonResponse(res, 409, { error: result.error, code: 'PORT_IN_USE', listener: result.listener });
  }
  return errorResponse(res, 400, result.error, 'BAD_REQUEST');
});

// POST /api/ports/owner-kind — Record whether an owner name is a TangleClaw project
route('POST', '/api/ports/owner-kind', (_req, res, _params, body) => {
  if (!body || !body.project || !body.ownerKind) {
    return errorResponse(res, 400, 'project and ownerKind are required', 'BAD_REQUEST');
  }
  let updated;
  try {
    // The dashboard's "Not a project" control (#1381). The store owns the
    // vocabulary and names the legal values on a bad one.
    updated = store.portLeases.setOwnerKind(body.project, body.ownerKind, { host: body.host || null });
  } catch (err) {
    return errorResponse(res, 400, err.message, 'BAD_REQUEST');
  }
  if (updated === 0) {
    return errorResponse(res, 404, `No lease is held under "${body.project}"${body.host ? ` on ${body.host}` : ''}`, 'NOT_FOUND');
  }
  jsonResponse(res, 200, { ok: true, project: body.project, ownerKind: body.ownerKind, updated });
});

// POST /api/ports/sync — Sync leases from old PortHub daemon
route('POST', '/api/ports/sync', (_req, res) => {
  const result = porthub.syncFromDaemon();
  jsonResponse(res, 200, { ok: true, imported: result.imported });
});

// POST /api/ports/release — Release a lease
route('POST', '/api/ports/release', (_req, res, _params, body) => {
  if (!body || !body.port) {
    return errorResponse(res, 400, 'port is required', 'BAD_REQUEST');
  }
  // Leases are keyed on (host, port), and the same port number can belong to
  // different projects on different hosts. A release that omits `host` means
  // localhost; when another host also holds this port, that default is a guess
  // that can delete a stranger's lease, so it is refused instead (#853).
  if (!body.host) {
    const elsewhere = porthub.getLeases()
      .filter(l => l.port === Number(body.port) && l.host !== 'localhost')
      .map(l => l.host);
    if (elsewhere.length > 0) {
      return errorResponse(res, 400,
        `Port ${body.port} is also leased on ${[...new Set(elsewhere)].join(', ')}, so a release without "host" is ambiguous. `
        + 'Say which lease you mean with "host" ("localhost" for this machine).',
        'HOST_REQUIRED');
    }
  }
  try {
    // `project` is optional but verified when present (#656): a release names
    // whose lease it is, and releasing another live project's port is refused with
    // 409 unless `force` is set. Omitting `project` keeps the prior behavior.
    store.portLeases.release(body.port, body.host || 'localhost', {
      project: body.project || null,
      force: body.force === true
    });
  } catch (err) {
    if (err.code === 'PORT_CONFLICT') {
      return jsonResponse(res, 409, {
        error: err.message,
        code: 'PORT_CONFLICT',
        owner: err.owner || null
      });
    }
    return errorResponse(res, 400, err.message, 'BAD_REQUEST');
  }
  jsonResponse(res, 200, { ok: true, host: body.host || 'localhost', port: body.port });
});

// POST /api/ports/heartbeat — Heartbeat a lease
route('POST', '/api/ports/heartbeat', (_req, res, _params, body) => {
  if (!body || !body.port) {
    return errorResponse(res, 400, 'port is required', 'BAD_REQUEST');
  }
  let lease;
  try {
    // `project` is optional but verified when present (#656): renewing another
    // project's lease keeps a port nobody-you-own alive, so a mismatch is a 409.
    lease = store.portLeases.heartbeat(body.port, body.host || 'localhost', {
      project: body.project || null
    });
  } catch (err) {
    if (err.code === 'PORT_CONFLICT') {
      return jsonResponse(res, 409, {
        error: err.message,
        code: 'PORT_CONFLICT',
        owner: err.owner || null
      });
    }
    return errorResponse(res, 400, err.message, 'BAD_REQUEST');
  }
  if (!lease) {
    return errorResponse(res, 404, `No lease found for port ${body.port}`, 'NOT_FOUND');
  }
  jsonResponse(res, 200, lease);
});

/**
 * Log and send a project write route's refusal.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response
 * @param {{status: number, code: string, message: string}} refusal - What to send
 * @param {object} details - Extra log fields: who the caller is and why
 * @returns {void}
 */
function _refuseProjectWrite(req, res, refusal, details) {
  log.warn('Project write route refused', {
    method: req.method,
    path: reqUrl(req).pathname,
    code: refusal.code,
    ...details
  });
  errorResponse(res, refusal.status, refusal.message, refusal.code);
}

/**
 * The log fields that say who a refused caller claimed to be.
 * @param {http.IncomingMessage} req - The request
 * @param {object} access - From `sharedDocsAccess.resolveAccess`
 * @returns {object}
 */
function _callerLogFields(req, access) {
  return {
    kind: access.kind,
    reason: access.reason,
    cause: access.cause || null,
    claimedProjectId: req.headers[sharedDocsAccess.PROJECT_HEADER] || null,
    claimedRole: req.headers[sharedDocsAccess.ROLE_HEADER] || null
  };
}

/**
 * Admit only the operator to an operator-only project route, before any
 * lookup, so a refused caller learns nothing about the project it named.
 * These routes change what every session on the install can reach (#1746,
 * #1752).
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {string} action - What the route does, completing "Only the operator can …"
 * @returns {boolean} true when the caller is the operator
 */
function operatorProjectCaller(req, res, action) {
  const access = sharedDocsAccess.resolveAccess(req);
  const refusal = sharedDocsAccess.projectRefusalFor(access, sharedDocsAccess.NEEDS.OPERATOR, action);
  if (!refusal) return true;
  _refuseProjectWrite(req, res, refusal, _callerLogFields(req, access));
  return false;
}

/**
 * The refusal message for a Master fleet-provisioning call that did not
 * pass {@link module:lib/master-authority.evaluateFleetProvisioningCall}
 * (#3697) — distinct from the generic operator-only message, since it names
 * the actual reason (not enabled, bad token, stale generation) rather than
 * telling Admin-PM it is categorically excluded, the way a plain
 * `OPERATOR_ONLY` refusal would.
 * @param {string} action - Completes "Only the operator can …".
 * @param {{code: string}} verdict - From `evaluateFleetProvisioningCall`.
 * @returns {string}
 */
function _masterProvisioningRefusalMessage(action, verdict) {
  if (verdict.code === 'FLEET_PROVISIONING_CONSENT_OUTDATED') {
    return `Only the operator can ${action}; Admin-PM's fleet-provisioning grant was switched on under an `
      + 'older version of its permissions list, which did not include this action. The operator must '
      + 'switch the grant off and on again under the current text (Admin Fleet Settings) before it covers it.';
  }
  if (verdict.code === 'FLEET_PROVISIONING_DISABLED') {
    return `Only the operator can ${action}; Admin-PM's fleet-provisioning grant is not enabled for this `
      + 'install. Ask the operator to enable it (POST /api/master/fleet-provisioning), or make this change '
      + 'from the dashboard.';
  }
  return `Only the operator can ${action}; Admin-PM's fleet-provisioning call was refused (${verdict.code}).`;
}

/**
 * The Master half of {@link masterProvisioningOrOperatorCaller} and
 * {@link masterProvisioningOrOperatorSharedDocsCaller} — identical for both
 * surfaces (#3697, extended #3738), since a Master call's authority is
 * proven the same way whatever route it reaches: a valid bearer token, a
 * matching authority generation, and `fleetProvisioningEnabled`. Only the
 * OPERATOR fallback differs by surface (Projects vs. Shared Docs/Groups
 * binding-refusal messaging), so each caller keeps its own.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {string} action - What the route does, completing "Only the operator can …"
 * @param {string} fleetProvisioningAction - One of `masterAuthority.FLEET_PROVISIONING_ACTIONS`.
 * @returns {{admitted: boolean, actor?: 'master', generation?: (number|null)}}
 */
function _masterFleetProvisioningAdmission(req, res, action, fleetProvisioningAction) {
  const config = store.config.load();
  const verdict = masterAuthority.evaluateFleetProvisioningCall(config, {
    headers: req.headers,
    action: fleetProvisioningAction,
    expectedGeneration: sharedDocsAccess.parseAuthorityGeneration(req)
  });
  if (verdict.allowed) {
    return { admitted: true, actor: 'master', generation: verdict.generation };
  }
  log.warn('Admin-PM fleet-provisioning call refused', { action: fleetProvisioningAction, code: verdict.code, status: verdict.status });
  errorResponse(res, verdict.status, _masterProvisioningRefusalMessage(action, verdict), verdict.code);
  return { admitted: false };
}

/**
 * Admit the operator OR — for the narrow additive actions Admin-PM's
 * fleet-provisioning grant covers (#3697) — a verified Master call, to a
 * project route that would otherwise be operator-only. A Master caller
 * whose token, generation, or capability check fails falls through to
 * exactly the refusal `operatorProjectCaller` would give anyone else —
 * never a looser one — with the specific reason named instead of a bare
 * "operator only."
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {string} action - What the route does, completing "Only the operator can …"
 * @param {string} fleetProvisioningAction - One of `masterAuthority.FLEET_PROVISIONING_ACTIONS`.
 * @returns {{admitted: boolean, actor?: ('operator'|'master'), generation?: (number|null)}}
 */
function masterProvisioningOrOperatorCaller(req, res, action, fleetProvisioningAction) {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind === sharedDocsAccess.KINDS.MASTER) {
    return _masterFleetProvisioningAdmission(req, res, action, fleetProvisioningAction);
  }
  const refusal = sharedDocsAccess.projectRefusalFor(access, sharedDocsAccess.NEEDS.OPERATOR, action);
  if (!refusal) return { admitted: true, actor: 'operator', generation: null };
  _refuseProjectWrite(req, res, refusal, _callerLogFields(req, access));
  return { admitted: false };
}

/**
 * Like {@link masterProvisioningOrOperatorCaller}, but for the Groups/Shared
 * Docs surface (#3738 Part 2): admits the operator exactly as
 * `sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.OPERATOR)` would, or
 * Admin-PM under its fleet-provisioning grant. A separate function from the
 * Projects-surface one above because `sharedDocsAccess.refusalFor`'s
 * `NEEDS.OPERATOR` case has no Master carve-out to fall through to (unlike
 * `projectRefusalFor`'s `PROJECT_READ_ONLY` case) — it refuses Master
 * outright, so the Master branch must be checked here first, same as above.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {string} action - What the route does, completing "Only the operator can …"
 * @param {string} fleetProvisioningAction - One of `masterAuthority.FLEET_PROVISIONING_ACTIONS`.
 * @returns {{admitted: boolean, actor?: ('operator'|'master'), generation?: (number|null)}}
 */
function masterProvisioningOrOperatorSharedDocsCaller(req, res, action, fleetProvisioningAction) {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind === sharedDocsAccess.KINDS.MASTER) {
    return _masterFleetProvisioningAdmission(req, res, action, fleetProvisioningAction);
  }
  if (!sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.OPERATOR)) return { admitted: false };
  return { admitted: true, actor: 'operator', generation: null };
}

/**
 * Audit a Master fleet-provisioning mutation that actually succeeded
 * (#3697's "Log every Master-token admin mutation in `activity` with
 * `actor: 'master'` and `authorityGeneration`") — called only when
 * {@link masterProvisioningOrOperatorCaller} admitted the call AS Master
 * (`admission.actor === 'master'`); a no-op for an operator-admitted call,
 * since that is not a new authority this grant creates.
 * @param {string} action - The fleet-provisioning action, matching `evaluateFleetProvisioningCall`'s own.
 * @param {{generation: (number|null)}} admission - From `masterProvisioningOrOperatorCaller`.
 * @param {object} [detail] - Extra fields to log (e.g. the project name).
 * @returns {void}
 */
function _auditMasterProvisioningMutation(action, admission, detail = {}) {
  store.activity.log({
    eventType: 'master.fleet-provisioning-mutation',
    detail: { action, actor: 'master', authorityGeneration: admission.generation, ...detail }
  });
}

/**
 * Admit the operator, or a session bound to the named project, to a route
 * that changes one project (#1752). The whole check is one call so no route
 * can do half of it: a binding refusal before any lookup; then the lookup,
 * answering 404 for a project that does not exist (project names are public
 * in the roster, so this discloses nothing); then `403 OTHER_PROJECT` for a
 * session bound to a different project.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {string} segment - The project named in the path
 * @param {function(string): (object|null)} lookup - Finds the project row by that segment
 * @returns {object|null} The project row, or null when the request was answered
 */
function ownProjectCaller(req, res, segment, lookup) {
  const access = sharedDocsAccess.resolveAccess(req);
  const refusal = sharedDocsAccess.projectRefusalFor(access, sharedDocsAccess.NEEDS.OWN_PROJECT);
  if (refusal) {
    _refuseProjectWrite(req, res, refusal, _callerLogFields(req, access));
    return null;
  }
  const project = lookup(segment);
  if (!project) {
    errorResponse(res, 404, `Project "${segment}" not found`, 'NOT_FOUND');
    return null;
  }
  if (!sharedDocsAccess.canChangeProject(access, project.id)) {
    _refuseProjectWrite(req, res, {
      status: 403,
      code: 'OTHER_PROJECT',
      message: `This session is bound to another project, so it cannot change "${project.name}". `
        + 'A project\'s settings, actions and stranded wraps are changed by that project\'s own session, '
        + 'or by the operator from the TangleClaw dashboard.'
    }, { callerProjectId: access.projectId, targetProjectId: project.id });
    return null;
  }
  return project;
}

/**
 * Resolve who is reading the projects list or a project row. A read is never
 * refused, so a binding that was presented and not honoured would otherwise
 * pass unnoticed: the pane just sees public rows. Log it, as the shared-docs
 * refusals do, so an operator can tell a stale binding from an unbound caller.
 * A caller with no binding at all is the common roster read and is not logged.
 * @param {http.IncomingMessage} req - The request
 * @returns {{kind: string, projectId: (number|null), groupIds: string[], reason: (string|null)}}
 */
function projectsReader(req) {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind === sharedDocsAccess.KINDS.INVALID) {
    log.warn('Projects read with a binding that was not honoured; answered with public rows', {
      method: req.method,
      path: reqUrl(req).pathname,
      reason: access.reason,
      cause: access.cause || null,
      claimedProjectId: req.headers[sharedDocsAccess.PROJECT_HEADER] || null,
      claimedRole: req.headers[sharedDocsAccess.ROLE_HEADER] || null
    });
  }
  return access;
}

// GET /api/projects
route('GET', '/api/projects', async (req, res) => {
  const urlObj = reqUrl(req);
  const query = parseQuery(urlObj.search);
  const options = {};
  if (query.archived === 'true') options.archived = true;
  if (query.tag) options.tag = query.tag;
  if (query.engine) options.engine = query.engine;

  // `scan` travels with the list, because the list alone cannot say whether it is
  // the whole list — a directory that would not answer degrades to the registered
  // projects, and that used to look identical to having no others (#885).
  const { projects: list, scan } = await projects.listAllProjects(options);
  // Not refused for an unbound caller: agent panes read this list as a roster
  // of names and engines. What they may not read is another project's
  // workspace, so each row is shaped for the caller (#1739).
  const access = projectsReader(req);
  // #4072: polled by every open dashboard, and megabytes for the operator of a
  // large fleet (each whole row carries its engine's client payload), so it
  // travels gzip-compressed when accepted, with a weak ETag, and as a bodiless
  // 304 to a poll that already holds this exact list. The JSON a consumer
  // parses is unchanged.
  // #4075: each engine's client payload (86% of a whole row, identical for
  // every project on that engine) travels once, in `engines`, keyed by id;
  // a whole row's `engine` keeps its identity, `available` and the
  // per-project `pluginGoverned`. `tcHydrateProjectEngines` in the browser
  // folds the map back into each row before any reader sees it.
  const hoisted = projectView.hoistEngines(list.map((project) => projectView.shapeProject(access, project)));
  await projectListDelivery.sendJson(req, res, 200, {
    projects: hoisted.projects,
    engines: hoisted.engines,
    scan: projectView.shapeScan(access, scan)
  });
});

// POST /api/projects/attach — Attach an existing filesystem directory as a project
route('POST', '/api/projects/attach', async (req, res, _params, body) => {
  if (body && Object.hasOwn(body, 'mayMergePrs')) {
    return errorResponse(res, 403, 'Only a signed-in Operator can set May merge PRs after registration.', 'OPERATOR_REQUIRED');
  }
  // Registering a directory as a project is the operator's (#1752).
  if (!operatorProjectCaller(req, res, 'attach a directory as a project')) return;
  if (!body || !body.name) {
    return errorResponse(res, 400, 'name is required', 'BAD_REQUEST');
  }

  const result = await projects.attachProject(body.name);
  if (!result.project) {
    const firstError = result.errors[0] || 'Attach failed';
    const code = firstError.includes('already registered') ? 'CONFLICT' : 'BAD_REQUEST';
    return errorResponse(res, code === 'CONFLICT' ? 409 : 400, firstError, code);
  }

  const response = {
    id: result.project.id,
    name: result.project.name,
    path: result.project.path,
    engine: result.project.engine,
    tags: result.project.tags,
    registered: true,
    createdAt: result.project.createdAt
  };

  if (result.errors.length > 0) {
    response.warnings = result.errors;
  }

  jsonResponse(res, 201, response);
});

// GET /api/projects/orphan-hooks-scan — Read-only inventory of projects with
// orphan hook entries in the .claude hook settings files (#145, chunk 2). MUST be
// registered before GET /api/projects/:name so the literal path wins.
route('GET', '/api/projects/orphan-hooks-scan', (_req, res) => {
  const result = projects.scanForOrphanHooks();
  jsonResponse(res, 200, result);
});

// GET /api/projects/stranded-configs-scan — Read-only inventory of governance
// configs (CLAUDE.md, .claude/settings.json) stranded in unregistered ancestor
// dirs of registered projects (#592). No repair counterpart by design — a
// stranded file can contain hand-written content, so removal is an operator
// decision. MUST be registered before GET /api/projects/:name so the literal
// path wins.
route('GET', '/api/projects/stranded-configs-scan', (_req, res) => {
  const result = projects.scanForStrandedConfigs();
  jsonResponse(res, 200, result);
});

// POST /api/projects/repair-orphan-hooks — Strip orphan hook entries from
// affected projects. Body: `{ project?: string }` for single-target. Returns
// `{ repaired, skipped, errors }` (#145, chunk 2).
route('POST', '/api/projects/repair-orphan-hooks', (req, res, _params, body) => {
  // It rewrites hook files in every project, or in one it names (#1752).
  if (!operatorProjectCaller(req, res, 'repair orphan hooks')) return;
  if (body && body.project !== undefined && typeof body.project !== 'string') {
    return errorResponse(res, 400, 'project must be a string', 'BAD_REQUEST');
  }
  const projectName = body && body.project ? body.project : null;
  const result = projects.repairOrphanHooks(projectName);
  if (projectName && result.errors.some((e) => e.error === 'Project not found')) {
    return errorResponse(res, 404, `Project "${projectName}" not found`, 'NOT_FOUND');
  }
  jsonResponse(res, 200, result);
});

// Read Git outside the policy transaction. Recheck the registration and
// launch after the await, then resolve membership, policy and CAS together.
async function mergePermissionCheckout(directory) {
  const run = require('node:util').promisify(require('node:child_process').execFile);
  const read = async (...args) => (await run('git', ['-C', directory, ...args], { timeout: 2000, maxBuffer: 16384 })).stdout.trim();
  try {
    const rootDigest = mergeRoleGuard.checkoutDigest(directory);
    const root = await read('rev-parse', '--show-toplevel');
    if (mergeRoleGuard.checkoutDigest(root) !== rootDigest) return null;
    const target = mergeRoleGuard.repoFromOriginUrl(await read('remote', 'get-url', 'origin'));
    return target ? { rootDigest, target: target.toLowerCase() } : null;
  } catch {
    // A missing checkout or unreadable remote must still permit revocation.
    return null;
  }
}

async function projectMergePermission(req, res, name, body) {
  res.setHeader('Cache-Control', 'no-store');
  const writing = body !== undefined;
  const bound = [sharedDocsAccess.PROJECT_HEADER, sharedDocsAccess.ROLE_HEADER, sharedDocsAccess.LAUNCH_HEADER,
    'x-tangleclaw-engine-thread', 'x-tangleclaw-workspace-id', 'x-tangleclaw-authority-generation']
    .some(header => Object.hasOwn(req.headers, header));
  const refused = () => errorResponse(res, 403, 'Only a signed-in Operator may change May merge PRs.', 'OPERATOR_REQUIRED');
  const proof = _operatorProofOf(req);
  if (writing && (bound || proof.clearance !== 'operator-verified')) return refused();
  if (writing && (typeof body.mayMergePrs !== 'boolean' || typeof body.mergePermissionRevision !== 'string'
    || Object.keys(body).length !== 2)) {
    return errorResponse(res, 400, 'Send only May merge PRs and its current revision.', 'BAD_REQUEST');
  }

  const caller = bound ? sharedDocsAccess.resolveBinding(req) : sharedDocsAccess.resolveAccess(req);
  if (bound ? (caller.kind !== sharedDocsAccess.KINDS.PROJECT || String(caller.projectId) !== name)
    : caller.kind !== sharedDocsAccess.KINDS.OPERATOR) return refused();
  const project = bound ? store.projects.get(caller.projectId) : store.projects.getByName(name);
  if (!project) return errorResponse(res, 404, 'Project not found.', 'NOT_FOUND');
  const checkout = await mergePermissionCheckout(project.path);
  const current = store.projects.get(project.id);
  const stale = () => errorResponse(res, 409, 'Project or merge permission changed. Reopen settings.', 'STALE_POLICY');
  if (!current || current.name !== project.name || current.path !== project.path) return stale();
  const lane = tmux.toSessionName(current.name);
  if (bound) {
    const active = store.sessions.getActive(project.id);
    if (active?.id !== caller.sessionId || active.tmuxSession !== lane
      || store.launchSequences.getBySession(active.id)?.launchId !== caller.launchId) return refused();
  }
  const ambiguous = other => {
    if (other.id === project.id) return false;
    if (tmux.toSessionName(other.name) === lane || other.path === current.path) return true;
    // Two registration paths may be symlinks to the same checkout.
    try { return mergeRoleGuard.checkoutDigest(other.path) === checkout.rootDigest; }
    catch (err) { return err.code !== 'ENOENT'; }
  };
  const eligible = !!checkout && !current.archived && mergeRoleGuard.isStandaloneLane(lane)
    && !store.projectGroups.getByProject(project.id).length && !store.coordinatorRoles.getActiveForProject(project.id)
    && !store.projects.list().some(ambiguous);
  const binding = { name: current.name, lane, ...checkout, eligible };
  if (writing && body.mayMergePrs && !eligible) {
    return errorResponse(res, 403, 'A unique standalone checkout with a readable origin is required.', 'STANDALONE_REQUIRED');
  }
  const result = writing
    ? authorityService.setMergePermission(v6Db(), { projectId: project.id, binding, enabled: body.mayMergePrs,
      revision: body.mergePermissionRevision, actor: proof.actor })
    : authorityService.getMergePermission(v6Db(), project.id, binding);
  if (!result) return stale();
  return jsonResponse(res, 200, { ...result, canEdit: !bound && Boolean(req.tcSession) });
}

// GET /api/projects/:name
route('GET', '/api/projects/:name', async (req, res, params) => {
  if (parseQuery(reqUrl(req).search).mergePermission === '1') return projectMergePermission(req, res, params.name);
  const project = await projects.getProject(params.name);
  if (!project) {
    return errorResponse(res, 404, `Project "${params.name}" not found`, 'NOT_FOUND');
  }
  // The same row the list carries, so the same shaping (#1739).
  const reader = projectsReader(req);
  // #1678: the checkout compared against the upstream every related session
  // shares. Workspace facts, so only a caller that sees the row whole gets
  // them — and only then is the clone measured at all. Cached; never waits.
  if (projectView.seesWhole(reader, project)) {
    project.checkout = checkoutFreshness.projectCheckout(project, { config: store.config.load() });
    const seat = ttydAttach.utilityIdentity(project);
    if (seat) project.adminUtilitySeat = seat;
  }
  jsonResponse(res, 200, projectView.shapeProject(reader, project));
});

/**
 * Resolve a `/api/projects/:project/...` segment that may be the numeric id
 * (what the whoami roster and `/plans/:projectId/...` use) or the project name
 * (what the rest of the `/api/projects/:name` family uses). The id wins when
 * the segment is an integer that resolves; a project literally named after a
 * different project's number is the one ambiguity, and ids are the documented
 * key. Returns null when neither form resolves.
 * @param {string} segment - The decoded path segment
 * @returns {object|null} The stored project row, or null
 */
function _projectByIdOrName(segment) {
  const pid = Number(segment);
  if (Number.isInteger(pid) && /^\d+$/.test(segment)) {
    const byId = store.projects.get(pid);
    if (byId) return byId;
  }
  return store.projects.getByName(segment) || null;
}

// The active listen port/scheme a tailnet client should use (#1380) — the
// same derivation `lib/routes/config.js`'s own (private) `_activeListenPort`/
// `_activeListenScheme` make for `_withBindState`: Caddy always terminates
// TLS for its site in caddy mode (`effectiveServerProtocol` answers `http`
// there on purpose, about the server's own internal bind, not the front
// door), and direct mode has no proxy to terminate it, so it is exactly
// `effectiveServerProtocol`/`effectiveServerPort`'s answer. Duplicated here
// rather than imported because neither is exported from that file; a third
// copy appearing is itself a signal this pair belongs in `lib/https-setup.js`
// alongside its siblings, left as a follow-up rather than done silently
// inside this chunk.
function _activeListenPort(config) {
  if (config && config.ingressMode === 'caddy') {
    return config.caddyHttpsPort || store.DEFAULT_CONFIG.caddyHttpsPort;
  }
  return httpsSetup.effectiveServerPort(config);
}
function _activeListenScheme(config) {
  if (config && config.ingressMode === 'caddy') return 'https';
  return httpsSetup.effectiveServerProtocol(config);
}

// Short-TTL memoized wrapper around `tailscaleIngress.resolveAdvertisedOrigin`
// (#1380): it spawns `tailscale status --json` on every call, which a route
// that may be polled or called per-request must not do bare. Keyed on the
// three inputs that change its answer; a config change (toggling the mode,
// changing the port) is picked up within one TTL window, same tradeoff as
// `lib/projects.js`'s facts cache (#2771).
const TAILSCALE_ORIGIN_CACHE_TTL_MS = 20000;
let _tailscaleOriginCache = null; // { key, at, result }
async function _resolveAdvertisedOperatorOrigin(enabled, port, scheme) {
  const key = `${enabled}|${port}|${scheme}`;
  if (_tailscaleOriginCache && _tailscaleOriginCache.key === key
    && (Date.now() - _tailscaleOriginCache.at) < TAILSCALE_ORIGIN_CACHE_TTL_MS) {
    return _tailscaleOriginCache.result;
  }
  const result = await tailscaleIngress.resolveAdvertisedOrigin({ enabled, port, scheme });
  _tailscaleOriginCache = { key, at: Date.now(), result };
  return result;
}
/** Forget the cached Tailscale origin. For tests only (#1380). */
function _resetTailscaleOriginCacheForTest() {
  _tailscaleOriginCache = null;
}

// GET /api/projects/:project/plans — every served plan in the project with the
// link to hand the operator (#542). Accepts the numeric id or the name.
//
// The origin is the operator's FRONT DOOR, not this listener: in caddy mode
// that is Caddy's HTTPS port, and the host is the one the operator reaches
// this box on.
//
// Tailscale mode (#1380) is authoritative when it is on: the operator turned
// it on specifically because they are remote and Host-header-based addressing
// does not reliably reach them, so a Tailscale failure reports honestly
// (`origin: null`, the specific reason in `originNote`) rather than silently
// falling back to the Host-header path — falling back there would defeat the
// setting without saying so. With the mode off, behavior is exactly what it
// was: `resolveOperatorHost` (the caller's own Host header when it is not
// loopback, else the machine's MagicDNS/hostname probe) — an agent calling
// from localhost gets a link that answers from the operator's phone, which is
// the whole point. When no host can be established there either, `url` is
// null and `originNote` says to ask — a fabricated localhost link would be
// worse than an honest absence.
route('GET', '/api/projects/:project/plans', async (req, res, params) => {
  const project = _projectByIdOrName(params.project);
  if (!project) {
    return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
  }
  const config = store.config.load();

  let origin = null;
  let originSource;
  let originNote;
  if (config.tailscaleMode === true) {
    const tailscale = await _resolveAdvertisedOperatorOrigin(
      true, _activeListenPort(config), _activeListenScheme(config)
    );
    if (tailscale.ok) {
      origin = tailscale.origin;
      originSource = 'tailscale-ingress';
      originNote = null;
    } else {
      originSource = 'tailscale-ingress';
      originNote = `Tailscale advertisement is on but could not resolve an origin: ${tailscale.detail}`;
    }
  } else {
    const topology = sessionOwnership.resolveOperatorHost(req.headers, config);
    origin = topology.host ? httpsSetup.effectiveOperatorOrigin(config, topology.host) : null;
    originSource = topology.source;
    originNote = sessionOwnership.operatorLinkDirective(topology.host);
  }

  const plans = planDocs.listPlans(project.path).map((p) => {
    const urlPath = `/plans/${project.id}/${encodeURIComponent(p.file)}`;
    return { ...p, urlPath, url: origin ? origin + urlPath : null };
  });
  jsonResponse(res, 200, {
    project: { id: project.id, name: project.name },
    plansDirs: planDocs.plansDirCandidates(project.path).map((c) => c.relative),
    origin,
    originSource,
    originNote,
    plans
  });
});

/**
 * The body both stranded-wraps reads answer with: the local items, their
 * counts, and what the latest GitHub check said.
 * @param {object} project - Project row
 * @returns {object}
 */
function _strandedBody(project) {
  const { items } = strandedWraps.list(project);
  return {
    project: { id: project.id, name: project.name },
    items,
    // `blocking` is what holds a launch or a wrap: unacknowledged and fully
    // recorded. Grandfathered items are listed but never count there.
    counts: strandedWraps.counts(items),
    // Findings here never block, and they are as of `github.lastOkAt`.
    github: strandedCheck.status(project)
  };
}

// GET /api/projects/:project/stranded-wraps — the project's stranded wraps from
// local records (#868): wrap branches that reached the remote with no pull
// request, minus the ones a GitHub check has cleared (#1542). Accepts the
// numeric id or the name. This read never calls GitHub: `github` is what the
// latest recorded check said, with its time (#1543).
route('GET', '/api/projects/:project/stranded-wraps', (_req, res, params) => {
  const project = _projectByIdOrName(params.project);
  if (!project) {
    return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
  }
  jsonResponse(res, 200, _strandedBody(project));
});

// POST /api/projects/:project/stranded-wraps/check — run the GitHub check now
// (#1542) and answer with its result and the refreshed list. A request made
// while a check is running joins it. A check that could not run is still a 200:
// it was recorded, and `check.state` is `failed` with the reason.
route('POST', '/api/projects/:project/stranded-wraps/check', async (req, res, params) => {
  const project = ownProjectCaller(req, res, params.project, _projectByIdOrName);
  if (!project) return;
  const result = await strandedCheck.check(project);
  jsonResponse(res, 200, { check: result, ..._strandedBody(project) });
});

// POST /api/projects/:project/stranded-wraps/ack — acknowledge one listed
// stranded wrap at its current head (#1538): { branch, headSha, remote? }.
// `headSha` is required and is null only for an older record that has none.
// The acknowledger is the signed-in user, or null when nobody is signed in —
// never a name taken from the request body, which anyone can write.
route('POST', '/api/projects/:project/stranded-wraps/ack', (req, res, params, body) => {
  const project = ownProjectCaller(req, res, params.project, _projectByIdOrName);
  if (!project) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse(res, 400, 'Request body must be a JSON object', 'BAD_REQUEST');
  }
  const by = (req.tcSession && req.tcSession.username) || null;
  const result = strandedWraps.acknowledge(project, body, by);
  if (!result.ok) {
    const status = { NOT_FOUND: 404, WRITE_FAILED: 500 }[result.code] || 400;
    return errorResponse(res, status, result.error, result.code);
  }
  // 201 when this request recorded the acknowledgement, 200 when it already existed.
  jsonResponse(res, result.created ? 201 : 200, { ok: true, created: result.created, item: result.item });
});

// POST /api/projects/:project/stranded-wraps/open-pr — open a pull request for
// one listed stranded wrap (#1545): { branch, headSha, remote?, confirm: true }.
// GitHub is read first (origin, the branch and its head, any open PR) and
// nothing is recorded unless `gh pr create` printed a PR URL. The PR targets
// the repository's default branch. Who opened it is the signed-in user, never
// a name from the body. Deleting a remote branch is deliberately not offered.
const OPEN_PR_STATUS = {
  NOT_FOUND: 404,
  IN_PROGRESS: 409,
  REMOTE_MISMATCH: 409,
  BRANCH_GONE: 409,
  BRANCH_MOVED: 409,
  PR_EXISTS: 409,
  NOT_GITHUB: 422,
  READ_FAILED: 502,
  CREATE_FAILED: 502,
  WRITE_FAILED: 500,
  // #1861 — the control gate's own answers.
  CONTROL_HELD: 423,
  CONTROL_STOPPED: 423,
  CONTROL_STATE_UNAVAILABLE: 503
};
route('POST', '/api/projects/:project/stranded-wraps/open-pr', async (req, res, params, body) => {
  const project = ownProjectCaller(req, res, params.project, _projectByIdOrName);
  if (!project) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse(res, 400, 'Request body must be a JSON object', 'BAD_REQUEST');
  }
  const by = (req.tcSession && req.tcSession.username) || null;
  const result = await strandedCheck.openPr(project, body, by);
  if (!result.ok) {
    const status = OPEN_PR_STATUS[result.code] || 400;
    return errorResponse(res, status, result.error, result.code, { prUrl: result.prUrl || null });
  }
  jsonResponse(res, 201, { ok: true, prUrl: result.prUrl, item: result.item });
});

// POST /api/projects
route('POST', '/api/projects', (req, res, _params, body) => {
  if (body && Object.hasOwn(body, 'mayMergePrs')) {
    return errorResponse(res, 403, 'Only a signed-in Operator can set May merge PRs after registration.', 'OPERATOR_REQUIRED');
  }
  // Creating a project scaffolds a directory and registers it: the operator's
  // (#1752), or — additively (#3697) — Admin-PM under its scoped
  // fleet-provisioning grant.
  const admission = masterProvisioningOrOperatorCaller(req, res, 'create a project', 'project-create');
  if (!admission.admitted) return;
  if (!body || !body.name) {
    return errorResponse(res, 400, 'name is required', 'BAD_REQUEST');
  }

  let defaultEngineId;
  if (admission.actor === 'master') {
    const judged = _judgeMasterCreate(body);
    if (judged.refusal) {
      log.warn('Admin-PM project create refused', { code: judged.code, reason: judged.refusal });
      return errorResponse(res, 403, judged.refusal, judged.code);
    }
    defaultEngineId = judged.defaultEngineId;
  }

  const result = projects.createProject(body, { defaultEngineId });
  if (!result.project) {
    const code = result.errors[0] && result.errors[0].includes('already exists') ? 'CONFLICT' : 'BAD_REQUEST';
    return errorResponse(res, code === 'CONFLICT' ? 409 : 400, result.errors[0], code);
  }

  if (admission.actor === 'master') {
    _auditMasterProvisioningMutation('project-create', admission, { project: result.project.name });
  }

  const response = {
    id: result.project.id,
    name: result.project.name,
    path: result.project.path,
    engine: result.project.engineId,
    tags: result.project.tags,
    ports: result.project.ports,
    createdAt: result.project.createdAt
  };

  if (result.errors.length > 0) {
    response.warnings = result.errors;
  }

  jsonResponse(res, 201, response);
});

// POST /api/projects/import — Register existing project directories
route('POST', '/api/projects/import', async (req, res, _params, body) => {
  // Additive #3697: Admin-PM may import under its fleet-provisioning grant.
  const importAdmission = masterProvisioningOrOperatorCaller(req, res, 'import projects', 'project-import');
  if (!importAdmission.admitted) return;
  if (!body || !Array.isArray(body.names) || body.names.length === 0) {
    return errorResponse(res, 400, 'names array is required', 'BAD_REQUEST');
  }

  const config = store.config.load();
  const projectsDir = projects.resolveProjectsDir(config.projectsDir);
  const imported = [];
  const warnings = [];
  // Resolved once for the batch — see the bulk-attach route for why per-item
  // resolution is both slow (a detection probe per engine, per item) and wrong
  // (a mid-batch change in what is installed would split the batch across
  // engines).
  const importDefaultEngine = engines.resolveDefaultEngine(config)
    || config.defaultEngine
    || store.DEFAULT_CONFIG.defaultEngine;

  for (const name of body.names) {
    // #2180 — a name that fails shape validation (too long, disallowed
    // characters) must not reach `store.projects.create`, which would either
    // throw or register a row the rest of the product cannot address the
    // same way every other registration path does.
    const nameCheck = projects.validateName(name);
    if (!nameCheck.valid) {
      warnings.push(`Skipped "${name}": ${nameCheck.error}`);
      continue;
    }

    // Case-insensitive identity (#221) — symmetric with createProject /
    // attachProject so import can't introduce a case-collision the other
    // paths would reject.
    const existing = store.projects.getByNameCaseInsensitive(name);
    if (existing) {
      const msg = existing.name === name
        ? `"${name}" already registered`
        : `"${name}" already registered as "${existing.name}" (case-insensitive match)`;
      warnings.push(msg);
      continue;
    }

    const projPath = path.join(projectsDir, name);
    if (!fs.existsSync(projPath) || !fs.statSync(projPath).isDirectory()) {
      // Import registers; it does not delete. A missing directory used to
      // release every lease under the name, which destroyed correct leases for
      // owners that were never projects, such as a `brew services` database
      // (#1381). The leases stay; the warning says how to record what they are.
      const held = store.portLeases.getByProject(name).length;
      warnings.push(held > 0
        ? `"${name}" directory not found in ${projectsDir} — its ${held} port lease${held > 1 ? 's were' : ' was'} left in place. `
          + 'If it is not a TangleClaw project, mark it "Not a project".'
        : `"${name}" directory not found in ${projectsDir}`);
      continue;
    }

    // Prefer an installed engine over the configured default; fall back to that
    // default when nothing is installed (import is bookkeeping, not a launch).
    const engineId = importDefaultEngine;

    try {
      // The Operator decides folder trust, so a value the files came with is
      // not taken over; decided before the project can be launched.
      const trust = projects.decideFolderTrustForExistingFolder(projPath, false);
      if (!trust.ok) {
        warnings.push(`"${name}": ${trust.error}`);
        continue;
      }
      if (trust.note) warnings.push(`"${name}": ${trust.note}`);
      const created = store.projects.create({
        name,
        path: projPath,
        engine: engineId,
        tags: [],
        ports: {}
      });
      // #2125 — an imported project gets the standard onboarding trust rule
      // exactly as a created one does; best-effort, never fails the import.
      projects.ensureOnboardingTrustRule(created.id);

      // Write per-project config only when none is on disk — an existing (or
      // unusable) project.json is never clobbered by defaults (#2232).
      // Exclusive creation (`flag: 'wx'`) replaces a separate
      // existsSync-then-save: that pairing left a check-to-write race where a
      // file landing in the gap between the check and the write would be
      // silently overwritten; `wx` makes the write itself fail `EEXIST`
      // instead.
      const projConfigPath = path.join(projPath, '.tangleclaw', 'project.json');
      const projConfig = JSON.parse(JSON.stringify(store.DEFAULT_PROJECT_CONFIG));
      projConfig.engine = engineId;
      try {
        fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
        fs.writeFileSync(projConfigPath, JSON.stringify(projConfig, null, 2) + '\n', { flag: 'wx' });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }

      imported.push(name);
      const seeded = await projectPrawductState.seedPrawductStateIfNeeded(projPath); // #4165
      warnings.push(...seeded.errors.map((reason) => `"${name}": ${reason}`));
    } catch (err) {
      warnings.push(`Failed to import "${name}": ${err.message}`);
    }
  }

  if (warnings.length > 0) {
    log.warn('Project import completed with skips', { imported: imported.length, count: warnings.length, warnings });
  }
  if (importAdmission.actor === 'master') {
    _auditMasterProvisioningMutation('project-import', importAdmission, { imported });
  }
  jsonResponse(res, 200, { imported, warnings });
});

// DELETE /api/projects/:name
route('DELETE', '/api/projects/:name', async (req, res, params, body) => {
  // Operator identity first, whatever the password says: an install that never
  // set one used to answer every caller here, `rm -rf` included (#1746). A set
  // password stays a second key on top.
  const deleteFiles = body && body.deleteFiles === true;
  // #3697 Hard Exclusion: a true `rm -rf` on disk (`deleteFiles: true`) stays
  // strictly Operator-only, whatever Admin-PM's fleet-provisioning grant
  // says — only a non-destructive UNREGISTER is additive here.
  const deleteAdmission = deleteFiles
    ? (operatorProjectCaller(req, res, 'delete a project and its files') ? { admitted: true, actor: 'operator' } : { admitted: false })
    : masterProvisioningOrOperatorCaller(req, res, 'unregister a project', 'project-unregister');
  if (!deleteAdmission.admitted) return;
  const passwordCheck = projects.checkDeletePassword(body ? body.password : undefined);
  if (!passwordCheck.allowed) {
    return errorResponse(res, 403, passwordCheck.error, 'FORBIDDEN');
  }

  const project = projects.getProjectRow(params.name);
  if (!project) {
    return errorResponse(res, 404, `Project "${params.name}" not found`, 'NOT_FOUND');
  }

  const result = projects.deleteProject(params.name, { deleteFiles });

  if (!result.success) {
    return errorResponse(res, 500, result.errors[0] || 'Delete failed', 'INTERNAL_ERROR');
  }

  if (deleteAdmission.actor === 'master') {
    _auditMasterProvisioningMutation('project-unregister', deleteAdmission, { project: params.name });
  }

  jsonResponse(res, 200, {
    ok: true,
    name: params.name,
    filesDeleted: result.filesDeleted
  });
});

// POST /api/projects/:name/archive — Archive (deactivate) a project
route('POST', '/api/projects/:name/archive', (req, res, params) => {
  // Additive #3697: Admin-PM may archive under its fleet-provisioning grant.
  const archiveAdmission = masterProvisioningOrOperatorCaller(req, res, 'archive a project', 'project-archive');
  if (!archiveAdmission.admitted) return;
  const result = projects.archiveProject(params.name);
  if (!result.success) {
    const firstError = result.errors[0];
    const status = firstError.includes('not found') ? 404 : 400;
    return errorResponse(res, status, firstError, firstError.includes('not found') ? 'NOT_FOUND' : 'BAD_REQUEST');
  }
  if (archiveAdmission.actor === 'master') {
    _auditMasterProvisioningMutation('project-archive', archiveAdmission, { project: params.name });
  }
  jsonResponse(res, 200, { ok: true, name: params.name });
});

// POST /api/projects/:name/unarchive — Restore an archived project
route('POST', '/api/projects/:name/unarchive', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'unarchive a project')) return;
  const result = projects.unarchiveProject(params.name, {
    confirmFreshStart: Boolean(body && body.confirmFreshStart === true)
  });
  if (!result.success) {
    const firstError = result.errors[0];
    // #2401: a missing or placeholder-only path is a confirmable warning
    // (409, so the operator can retry with confirmFreshStart), not a 400 —
    // the request itself is well-formed, the PROJECT is the thing in a
    // state that needs an explicit yes.
    if (result.code === 'PROJECT_PATH_MISSING' || result.code === 'PROJECT_PATH_UNSEEDED') {
      return errorResponse(res, 409, firstError, result.code);
    }
    const status = firstError.includes('not found') ? 404 : 400;
    return errorResponse(res, status, firstError, firstError.includes('not found') ? 'NOT_FOUND' : 'BAD_REQUEST');
  }
  jsonResponse(res, 200, { ok: true, name: params.name });
});

// POST /api/projects/:name/migrate-to-plugin — Migrate a project to V2-plugin
// governance (#262, C1). Cohort-aware (non-Claude → not-applicable) + session-safe
// (defers on a live session; never auto-closes). Idempotent.
route('POST', '/api/projects/:name/migrate-to-plugin', async (req, res, params) => {
  // It rewrites the project's governance files; nothing but the operator calls it (#1752).
  if (!operatorProjectCaller(req, res, 'migrate a project to the plugin')) return;
  const result = await projects.migrateProjectToPlugin(params.name);
  if (result.error) {
    const notFound = result.error.includes('not found');
    return errorResponse(res, notFound ? 404 : 400, result.error, notFound ? 'NOT_FOUND' : 'BAD_REQUEST');
  }
  jsonResponse(res, 200, {
    ok: true,
    name: params.name,
    migrationStatus: result.status,
    migrated: result.migrated,
    deferred: result.deferred || false,
    alreadyGoverned: result.alreadyGoverned || false,
    reason: result.reason
  });
});

// PATCH /api/projects/:name
// Governed Sibling Reconfigure (#3455, Architect Ruling A683-3455-1): the
// exact runtime-config fields a verified Fleet Coordinator (#3335) or a
// session with #2824 delegated lifecycle authority may PATCH on a sibling
// it does not own itself, through THIS route specifically — a route-local
// policy narrower than `sharedDocsAccess.canChangeProject`'s own grant,
// which stays exactly as shipped for every other route family. `rename`
// and `launchSequence.recoveryMode` stay Operator-only unconditionally
// (gated before this allowlist is ever consulted, below); global rules and
// a cross-fleet target are refused because neither authority check can
// ever prove authority over them in the first place
// (`verifyCoordinatorAuthority`/`isInFleetNamespace`/
// `_hasDelegatedLifecycleAuthority` all scope to the caller's own fleet or
// its own delegated lane).
const COORDINATOR_RECONFIGURE_ALLOWLIST = Object.freeze(['engine', 'model', 'effort', 'defaultLaunchMode']);

/**
 * The exact fields Admin-PM's additive fleet-provisioning grant (#3697) may
 * PATCH on a project it does not own — "engine, Medusa toggles, tags,
 * launchMode" per the issue's own wording, never a field that moves
 * identity (`name`) or a session's own launch-recovery gate. A route-local
 * allowlist, same shape and same reasoning as
 * `COORDINATOR_RECONFIGURE_ALLOWLIST` above, enforced the same way:
 * ATOMICALLY, the whole request refused the moment even one field outside
 * it is present.
 * @type {ReadonlyArray<string>}
 */

const MASTER_PROVISIONING_PATCH_ALLOWLIST = Object.freeze([
  'engine', 'medusaEnabled', 'medusaWake', 'tags', 'defaultLaunchMode', 'showLaunchModePicker'
]);

/**
 * The group fields the grant covers are listed (#4364, A-690-AF-C): what an
 * Admin-PM session may send to `POST /api/groups` and `PUT /api/groups/:id`
 * under its fleet-provisioning grant. Any other field refuses the WHOLE
 * request, as `MASTER_PROVISIONING_PATCH_ALLOWLIST` does for a project; the
 * Operator's own calls are not narrowed.
 * @type {ReadonlyArray<string>}
 */
const MASTER_PROVISIONING_GROUP_FIELDS = Object.freeze(['name', 'description', 'sharedDir']);

/**
 * Refuse an Admin-PM group request that carries a field outside
 * `MASTER_PROVISIONING_GROUP_FIELDS`; the Operator's requests pass untouched.
 * @param {{actor: string}} admission - From `masterProvisioningOrOperatorSharedDocsCaller`.
 * @param {*} body - The request body.
 * @param {import('http').ServerResponse} res
 * @returns {boolean} True when the request was refused and answered.
 */
function _refuseGroupFieldsOutsideGrant(admission, body, res) {
  if (admission.actor !== 'master') return false;
  const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
  const outside = keys.filter((k) => !MASTER_PROVISIONING_GROUP_FIELDS.includes(k));
  if (outside.length === 0) return false;
  errorResponse(res, 403,
    `Admin-PM may send only ${MASTER_PROVISIONING_GROUP_FIELDS.join(', ')} for a group under its `
    + 'fleet-provisioning grant; every other field requires the operator, and the whole request was refused.',
    'FORBIDDEN');
  return true;
}

/**
 * The fields Admin-PM's fleet-provisioning grant may send when it creates a
 * project: the same settings it may change afterwards, and what only creation
 * needs.
 * @type {ReadonlyArray<string>}
 */
const MASTER_PROVISIONING_CREATE_ALLOWLIST = Object.freeze([
  'name', 'gitInit', 'model', ...MASTER_PROVISIONING_PATCH_ALLOWLIST
]);

/** How many refused fields a refusal names, and how much of each name it repeats. */
const REFUSED_FIELDS_NAMED = 5;
const REFUSED_FIELD_NAME_CHARS = 40;

/**
 * Name the refused fields of a request. The names are the caller's own text and
 * go into the answer and the log, so they are few, short and printable.
 * @param {string[]} fields - At least one.
 * @returns {string} For example `"a", "b" and 3 more`.
 */
function _refusedFieldNames(fields) {
  const named = fields.slice(0, REFUSED_FIELDS_NAMED)
    .map((f) => `"${[...f.replace(/\p{C}/gu, '')].slice(0, REFUSED_FIELD_NAME_CHARS).join('')}"`);
  const more = fields.length - named.length;
  return named.join(', ') + (more > 0 ? ` and ${more} more` : '');
}

/**
 * Decide what the Project Master asks for when it creates a project, before
 * anything is validated or written. A warning that nobody would see is the
 * Operator's to allow, and the answer says so whether or not the request sends
 * `confirmBypassHidden`; where no confirmation is missing, that is one more
 * field the Master may not send.
 * @param {object} body - The create request.
 * @returns {{refusal: (string|null), code?: string, defaultEngineId?: string}}
 *   `defaultEngineId` as {@link module:lib/projects.hiddenLaunchModeCreationRefusal} hands it back.
 */
function _judgeMasterCreate(body) {
  const { confirmBypassHidden, ...asked } = body;
  const refused = Object.keys(body).filter((k) => !MASTER_PROVISIONING_CREATE_ALLOWLIST.includes(k));
  const onlyConfirms = refused.length === 1 && confirmBypassHidden !== undefined && asked.defaultLaunchMode !== undefined;
  if (refused.length === 0 || onlyConfirms) {
    const judged = projects.hiddenLaunchModeCreationRefusal(asked);
    if (judged.refusal) return { refusal: judged.refusal, code: 'OPERATOR_ONLY' };
    if (refused.length === 0) return judged;
  }
  return {
    refusal: `The Admin-PM may send only ${MASTER_PROVISIONING_CREATE_ALLOWLIST.join(', ')} when it creates a project, `
      + `not ${_refusedFieldNames(refused)}. No project was created.`,
    code: 'FORBIDDEN'
  };
}

/**
 * The refusal for a caller that changes a project it does not own, when the
 * change needs a confirmation that only the operator can give (#4316). It is
 * asked before the request is validated, so that such a caller is never told
 * to send `confirmBypassHidden`, which it may not send. A request that sends it
 * all the same gets this answer only where it names a launch mode and the
 * confirmation is what is missing; any other is refused for its field.
 * @param {object} project - The target's row.
 * @param {object} body - The PATCH body.
 * @param {ReadonlyArray<string>} allowlist - The fields this caller may change.
 * @returns {string|null}
 */
function _operatorConfirmationRefusal(project, body, allowlist) {
  const { confirmBypassHidden, ...asked } = body;
  if (confirmBypassHidden !== undefined && asked.defaultLaunchMode === undefined) return null;
  if (!Object.keys(asked).every((k) => allowlist.includes(k))) return null;
  return projects.hiddenLaunchModeRefusal(project, asked);
}

route('PATCH', '/api/projects/:name', async (req, res, params, body) => {
  if (body && Object.hasOwn(body, 'mayMergePrs')) return projectMergePermission(req, res, params.name, body);
  // A project's own session may change its settings; only the operator may
  // change another project's, rename one (#1752), choose its launch recovery
  // mode (#1937, below), or decide its folder trust (#4267). A rename moves the
  // project's directory and changes the identity every live binding was
  // issued against, so it is more than that project's configuration.
  const renaming = body && typeof body === 'object' && body.name !== undefined && body.name !== params.name;
  // The recovery mode decides whether a session may clear its own launch gate,
  // so a session choosing it would be loosening its own gate (ADR 0017 R3a).
  // Refused on PRESENCE, not on a change of value, and before anything is
  // looked up or written, so no part of a request that names it is applied.
  // The operator's decision is recorded in the server store, which outranks
  // the copy of the value in the project's checkout.
  const launchBlock = body && typeof body === 'object' ? body.launchSequence : undefined;
  const choosingRecoveryMode = Boolean(launchBlock) && typeof launchBlock === 'object'
    && Object.prototype.hasOwnProperty.call(launchBlock, 'recoveryMode');
  // Folder trust lets the folder's own hooks, MCP servers and permission rules
  // run. Refused on presence too, whatever else the request carries.
  const decidingFolderTrust = Boolean(body) && typeof body === 'object'
    && Object.prototype.hasOwnProperty.call(body, 'acceptFolderTrust');
  let admitted;
  let coordinatorReconfigure = false;
  let auditCoordinatorProjectId = null;
  // #3504 — the verified authority class(es) that actually admitted this
  // reconfigure, recorded independently rather than collapsed into one
  // "Fleet Coordinator" label: a delegated-lifecycle caller (#2824) is a
  // DIFFERENT verified authority from a Fleet Coordinator (#3335), and the
  // two are not mutually exclusive — both are recorded as they are measured,
  // never inferred from which one the `||` admission check short-circuited
  // on. Authorization semantics (`coordinatorOrDelegate`) are unchanged.
  let auditVerifiedFleetCoordinator = false;
  let auditVerifiedDelegatedLifecycle = false;
  // #3697 — set only when Admin-PM's fleet-provisioning grant admitted this
  // call; drives the audit log below, same pattern as `coordinatorReconfigure`.
  let masterProvisioning = false;
  let masterProvisioningGeneration = null;
  if (renaming) {
    admitted = operatorProjectCaller(req, res, 'rename a project');
  } else if (choosingRecoveryMode) {
    admitted = operatorProjectCaller(req, res, 'choose a project\'s launch recovery mode');
  } else if (decidingFolderTrust) {
    admitted = operatorProjectCaller(req, res, 'decide a project\'s folder trust');
  } else {
    // Architect Ruling A683-3455-1: a route-LOCAL policy, narrower than
    // `sharedDocsAccess.canChangeProject`'s own grants (left untouched for
    // every other route family that still needs them). ANY non-operator,
    // non-self caller changing a sibling through THIS route — a #3335
    // verified Fleet Coordinator OR a #2824 delegated-lifecycle caller — is
    // limited to the safe runtime-config allowlist below, ATOMICALLY: the
    // whole request is refused the moment even one field outside it is
    // present, never partially applied. A caller that is neither a
    // coordinator nor a delegate at all falls through to the unchanged
    // `ownProjectCaller` (self or operator still admitted exactly as
    // before; a genuine stranger still gets its generic 403).
    const targetProject = projects.getProjectRow(params.name);
    const access = sharedDocsAccess.resolveAccess(req);
    const isSelfCaller = access.kind === sharedDocsAccess.KINDS.PROJECT
      && targetProject && access.projectId === targetProject.id;
    let coordinatorOrDelegate = false;
    if (targetProject && !isSelfCaller && access.kind === sharedDocsAccess.KINDS.PROJECT) {
      let fleetCoordinator = false;
      try {
        const authority = fleetProvisioner.verifyCoordinatorAuthority(access.projectId);
        fleetCoordinator = fleetProvisioner.isInFleetNamespace(targetProject.name, authority.prefix);
      } catch {
        fleetCoordinator = false;
      }
      let delegatedLifecycle = false;
      try {
        delegatedLifecycle = _hasDelegatedLifecycleAuthority(access.projectId, targetProject.id);
      } catch (err) {
        if (!(err instanceof controlState.ControlError)) throw err;
        return errorResponse(res, err.status, err.message, err.code, err.details || {});
      }
      coordinatorOrDelegate = fleetCoordinator || delegatedLifecycle;
      auditVerifiedFleetCoordinator = fleetCoordinator;
      auditVerifiedDelegatedLifecycle = delegatedLifecycle;
    }
    // #3697 — computed alongside `coordinatorOrDelegate` above, same
    // reasoning: only treat this as a fleet-provisioning PATCH attempt at
    // all when the body is actually within the safe allowlist, checked
    // BEFORE evaluating the capability below — a field #3697 was never
    // going to cover falls straight through to `ownProjectCaller`'s plain
    // PROJECT_READ_ONLY refusal, rather than a confusing
    // capability-specific code for a request that could never have
    // qualified in the first place.
    const masterPatchBodyKeys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
    const masterConfirmationRefusal = access.kind === sharedDocsAccess.KINDS.MASTER && targetProject
      && masterPatchBodyKeys.length > 0
      ? _operatorConfirmationRefusal(targetProject, body, MASTER_PROVISIONING_PATCH_ALLOWLIST) : null;
    const masterPatchWithinAllowlist = access.kind === sharedDocsAccess.KINDS.MASTER && targetProject
      && masterPatchBodyKeys.length > 0
      && (Boolean(masterConfirmationRefusal)
        || masterPatchBodyKeys.every((k) => MASTER_PROVISIONING_PATCH_ALLOWLIST.includes(k)));
    if (coordinatorOrDelegate) {
      const bodyKeys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const confirmationRefusal = bodyKeys.length > 0
        ? _operatorConfirmationRefusal(targetProject, body, COORDINATOR_RECONFIGURE_ALLOWLIST) : null;
      if (confirmationRefusal) return errorResponse(res, 403, confirmationRefusal, 'OPERATOR_ONLY');
      const withinCoordinatorAllowlist = bodyKeys.length > 0
        && bodyKeys.every((k) => COORDINATOR_RECONFIGURE_ALLOWLIST.includes(k));
      if (!withinCoordinatorAllowlist) {
        return errorResponse(res, 403,
          `A Fleet Coordinator or a session with delegated lifecycle authority may change only `
          + `${COORDINATOR_RECONFIGURE_ALLOWLIST.join(', ')} on a sibling through this route; `
          + 'every other field requires the operator.', 'FORBIDDEN');
      }
      admitted = targetProject;
      coordinatorReconfigure = true;
      auditCoordinatorProjectId = access.projectId;
    } else if (masterPatchWithinAllowlist) {
      const masterConfig = store.config.load();
      const verdict = masterAuthority.evaluateFleetProvisioningCall(masterConfig, {
        headers: req.headers,
        action: 'project-patch-safe',
        expectedGeneration: sharedDocsAccess.parseAuthorityGeneration(req)
      });
      if (!verdict.allowed) {
        log.warn('Admin-PM fleet-provisioning PATCH refused', { project: params.name, code: verdict.code, status: verdict.status });
        return errorResponse(res, verdict.status, _masterProvisioningRefusalMessage('change a project\'s settings', verdict), verdict.code);
      }
      if (masterConfirmationRefusal) return errorResponse(res, 403, masterConfirmationRefusal, 'OPERATOR_ONLY');
      admitted = targetProject;
      masterProvisioning = true;
      masterProvisioningGeneration = verdict.generation;
    } else {
      admitted = ownProjectCaller(req, res, params.name, projects.getProjectRow);
    }
  }
  if (!admitted) return;
  // Choosing the mode is granting a session that loosening, so the operator
  // must be signed in (#2378). Asked on presence whichever branch admitted the
  // request: a rename that also names the mode carries the same choice. Both
  // such branches admit the operator alone.
  if (choosingRecoveryMode
    && !_requireSignedInOperator(req, res, { action: 'choose a project\'s launch recovery mode' })) return;
  if (!body || typeof body !== 'object') {
    return errorResponse(res, 400, 'Request body must be a JSON object', 'BAD_REQUEST');
  }

  // Fleet Settings is the one place where the operator sets a fleet seat's
  // engine, model, effort and launch mode (#4264). A session or the Master
  // admitted above acts under its own grant, so this asks about everyone else,
  // on every branch: a rename that also carries an engine changes the engine.
  if (![sharedDocsAccess.KINDS.PROJECT, sharedDocsAccess.KINDS.MASTER].includes(sharedDocsAccess.resolveAccess(req).kind)) {
    const seat = projects.getProjectRow(params.name);
    let managed = null;
    try {
      managed = seat ? fleetSuccession.fleetManagedRefusal(seat, body) : null;
    } catch (err) {
      if (err.code !== projects.PROJECT_CONFIG_UNREADABLE) throw err;
      return errorResponse(res, 409, err.message, projects.PROJECT_CONFIG_UNREADABLE);
    }
    if (managed) {
      log.info('Refused a change to a fleet-managed seat value', { project: params.name, fields: managed.fields });
      return errorResponse(res, 409, managed.message, 'FLEET_MANAGED', { fields: managed.fields, fleets: managed.fleets });
    }
  }

  // Audit trail (#3455): the pre-update engine/model/defaultLaunchMode, read
  // before the write below changes them — `admitted` is the target project's
  // row as `getProjectRow` returned it at admission time, already the exact
  // row this update is about to act on.
  let auditOldConfig = null;
  if (coordinatorReconfigure) {
    try {
      auditOldConfig = store.projectConfig.load(admitted.path);
    } catch {
      auditOldConfig = null;
    }
  }

  // The proof behind the decision goes with it into the store, in the words a
  // recovery clear is recorded with. It is read here, after the operator guard
  // above admitted the request: that guard takes a request with the
  // dashboard's shape as the operator wherever the login stands down, so the
  // caller kind it resolved would record "operator" for a request that
  // identified nobody.
  let result;
  try {
    result = await projects.updateProject(params.name, body, choosingRecoveryMode
      ? { recoveryDecisionBy: _operatorProofOf(req).clearance }
      : {});
  } catch (err) {
    // A failure thrown after the recovery decision reached the store — checked
    // FIRST, ahead of PROJECT_CONFIG_UNREADABLE below: a mid-apply config
    // reload can fail AFTER the store write lands (`_applyProjectUpdates`
    // reloads via `loadConfigForWrite` repeatedly), and that decision already
    // stands whatever this request answers with. Answering 409 first would
    // drop `recoveryDecisionSaved`/`recoveryMode` from the response and the
    // operator would read "config unreadable" with no sign the mode they just
    // chose was, in fact, saved and applies from the next launch. The
    // dispatcher would otherwise answer a bare 500 for this case, same risk.
    if (err.recoveryDecisionSaved) {
      log.error('A project update failed after its recovery-mode decision was saved', {
        project: params.name, error: err.message
      });
      return errorResponse(res, 500, `The update failed. ${err.recoveryDecisionSavedMessage}`,
        projects.RECOVERY_DECISION_SAVED_UPDATE_FAILED, { recoveryMode: err.recoveryDecisionSaved });
    }
    // #1289/#2232 — `project.json` became unreadable between the up-front load
    // and a reload inside phase two (a TOCTOU remove/permission change), with
    // no recovery decision in play. Unlike the up-front refusal below, phase
    // two writes as it goes rather than all at once: `_applyProjectUpdates`
    // writes the engine's on-disk config and re-syncs its hooks immediately,
    // and only batches the project row's `engine_id`/`tags` into a single
    // write at the very end. A reload that throws here can therefore land
    // AFTER the new engine's files already landed on disk but BEFORE the
    // project row was updated to match — the message says so, rather than
    // reading like the clean, nothing-written refusal the up-front check gives.
    if (err.code === projects.PROJECT_CONFIG_UNREADABLE) {
      return errorResponse(res, 409,
        `${err.message}. The project row's engine and tags are written last, after every other field in this `
        + 'request; if this request also changed the engine, its on-disk files may already be written while the '
        + 'project row still names the old engine.',
        projects.PROJECT_CONFIG_UNREADABLE);
    }
    // Any other throw is the dispatcher's, as before.
    throw err;
  }

  if (result.errors.length > 0 && !result.project) {
    const firstError = result.errors[0];
    // #1289 — the project's own `project.json` could not be read, before
    // anything was validated against it. Distinct from a validator's BAD_REQUEST:
    // the request may well have been fine, so 409 says the project's own state
    // is the obstacle, not the body.
    if (result.code === projects.PROJECT_CONFIG_UNREADABLE) {
      return errorResponse(res, 409, firstError, projects.PROJECT_CONFIG_UNREADABLE);
    }
    // A returned failure after the recovery decision reached the store (a
    // directory rename that would not move): the same statement, on the same
    // field, with the status the failure always had.
    if (result.recoveryDecisionSaved) {
      return errorResponse(res, 400, `${firstError}. ${result.recoveryDecisionSavedMessage}`,
        projects.RECOVERY_DECISION_SAVED_UPDATE_FAILED, { recoveryMode: result.recoveryDecisionSaved });
    }
    // The store write of the recovery mode failed: a server fault, not a
    // verdict on the request, and nothing was applied.
    if (result.code === projects.RECOVERY_DECISION_NOT_SAVED) {
      return errorResponse(res, 500, result.errors.join(' '), projects.RECOVERY_DECISION_NOT_SAVED);
    }
    // #1288 — branches on the structured code `updateProject` returns, not on
    // searching the message for "not found": an unknown engine or a missing
    // activePlan says "not found" too, and is a BAD_REQUEST on an existing
    // project, not a 404 that claims the project itself is gone.
    if (result.code === 'NOT_FOUND') {
      return errorResponse(res, 404, firstError, 'NOT_FOUND');
    }
    // #1697 — a validator may now name its own code (group release-ownership
    // conflict); 409 says the project's current group state is the obstacle,
    // not the request body (Architect B1).
    if (result.code === 'CONFLICT') {
      return errorResponse(res, 409, firstError, 'CONFLICT');
    }
    return errorResponse(res, 400, firstError, 'BAD_REQUEST');
  }

  const response = {
    id: result.project.id,
    name: result.project.name,
    engine: result.project.engine.id,
    tags: result.project.tags,
    silentPrime: result.project.silentPrime,
    medusaEnabled: result.project.medusaEnabled,
    medusaWake: result.project.medusaWake,
    provenanceWatermark: result.project.provenanceWatermark,
    defaultLaunchMode: result.project.defaultLaunchMode,
    showLaunchModePicker: result.project.showLaunchModePicker,
    // (#2188) So a settings/launch modal that just PATCHed a model or effort
    // selection sees the saved, live-judged result immediately, without a
    // second GET — the same reason every other launch-time-only field above
    // rides this response.
    model: result.project.model,
    modelSelection: result.project.modelSelection,
    effort: result.project.effort,
    effortSelection: result.project.effortSelection,
    updatedAt: result.project.updatedAt
  };

  // Partial failures of the update and after-the-fact warnings (#1148: the
  // LaunchAgents still naming a renamed project's old path) travel on the
  // same field — the dashboard renders one list, and both need the operator.
  const warnings = result.errors.concat(Array.isArray(result.warnings) ? result.warnings : []);
  if (warnings.length > 0) {
    response.warnings = warnings;
  }
  // Present only when the request chose the recovery mode (#1937). It is the
  // store's answer, with `fileWritten: false` when project.json could not be
  // written behind it, so a caller never has to parse the warning to learn
  // which half landed.
  if (result.recoveryMode) response.recoveryMode = result.recoveryMode;

  // Audit trail (#3455, actor class and effort added by #3504): recorded
  // only for a coordinator-admitted sibling reconfigure, never for the
  // operator's or the project's own ordinary self-service PATCH (those are
  // not a new authority this issue grants). `verifiedFleetCoordinator` and
  // `verifiedDelegatedLifecycle` are independent, measured booleans — not a
  // single inferred "actor class" — because a caller can hold either or
  // both verified authorities, and the message names only the one(s)
  // actually present rather than assuming "Fleet Coordinator" by default.
  if (coordinatorReconfigure) {
    const actorClassLabel = auditVerifiedFleetCoordinator && auditVerifiedDelegatedLifecycle
      ? 'a Fleet Coordinator with delegated lifecycle authority'
      : auditVerifiedFleetCoordinator
        ? 'a Fleet Coordinator'
        : 'a session with delegated lifecycle authority';
    log.info(`Governed sibling reconfigure by ${actorClassLabel}`, {
      coordinatorProjectId: auditCoordinatorProjectId,
      verifiedFleetCoordinator: auditVerifiedFleetCoordinator,
      verifiedDelegatedLifecycle: auditVerifiedDelegatedLifecycle,
      targetProjectId: result.project.id,
      targetProjectName: result.project.name,
      engine: { from: admitted.engineId, to: result.project.engine.id },
      model: { from: auditOldConfig ? auditOldConfig.model : null, to: result.project.model },
      effort: { from: auditOldConfig ? auditOldConfig.effort : null, to: result.project.effort },
      defaultLaunchMode: {
        from: auditOldConfig ? auditOldConfig.defaultLaunchMode : null,
        to: result.project.defaultLaunchMode
      }
    });
  }
  // #3697 — same reasoning, for an Admin-PM-admitted safe-field PATCH.
  if (masterProvisioning) {
    _auditMasterProvisioningMutation('project-patch-safe',
      { actor: 'master', generation: masterProvisioningGeneration },
      { project: result.project.name, fields: Object.keys(body || {}) });
  }

  jsonResponse(res, 200, response);
});

// POST /api/projects/:name/actions/:command — Run a project action
// (#139 Chunk 11b). Body is the handler's `options` (forwarded verbatim;
// undefined when absent). Returns the handler's `{ok, output, error}` result.
// Status codes: 200 ok or handler-soft-fail; 400 bad request; 404 project /
// unknown or unavailable action; 500 handler thrown. Routing keys on the
// dispatcher's `code`, never on message text.
route('POST', '/api/projects/:name/actions/:command', async (req, res, params, body) => {
  // An action runs against the project's own checkout (the Critic, today), so
  // the operator or the project's own session may start one (#1752). This gate
  // admits project-scoped actions only: a fleet, identity, destructive-lifecycle
  // or operator action needs its own operator-only classification
  // (`lib/actions.js#ACTIONS`).
  if (!ownProjectCaller(req, res, params.name, projects.getProjectRow)) return;
  // #1861 — an action types into the project's own pane; a held lane takes no
  // injected work.
  const actionProject = store.projects.getByName(params.name);
  if (actionProject && controlRefused(res, { surface: `action:${params.command}`, subject: { kind: 'target', projectId: actionProject.id } })) return;
  const options = body && typeof body === 'object' && !Array.isArray(body) ? body : undefined;
  const result = await actions.runAction(params.name, params.command, options);

  if (!result.ok) {
    if (result.code === 'BAD_REQUEST') {
      return errorResponse(res, 400, result.error, 'BAD_REQUEST');
    }
    if (result.code === 'NOT_FOUND' || result.code === 'UNKNOWN_ACTION' || result.code === 'UNAVAILABLE') {
      return errorResponse(res, 404, result.error, 'NOT_FOUND');
    }
    if (result.code === 'HANDLER_THREW') {
      return errorResponse(res, 500, result.error, 'INTERNAL_ERROR');
    }
    // Soft fail (e.g. detached HEAD, missing project.path, fs error) —
    // return 200 with `ok:false` so the frontend can surface the
    // handler's specific error message inline.
    return jsonResponse(res, 200, result);
  }

  jsonResponse(res, 200, result);
});

// The session lifecycle routes are registered from their own module, at the
// position the first of them held, so the family keeps its order; the two gates,
// the startup prompt's proof options and the activity observer the handlers
// use still live here and are handed over.
require('./lib/routes/sessions').register({ controlRefused, coordinatorGateRefused, _startupPromptProofOptions, activityObserver });

// ── Medusa switchboard routes — one handler family, two mounts ──
//
// Every switchboard verb is the same handler whether the participant is a
// project session or the Project Master. What differs is how the caller's
// IDENTITY is resolved — a project's active session row, or the Master's tmux
// liveness — and whether its access level permits the outbound verbs. So the
// handlers are written once, against a resolver, and mounted twice:
// `/api/sessions/:project/medusa/*` and `/api/master/medusa/*`. A synthetic
// project row for the Master was the smaller diff and the wrong one: it would
// have leaked a non-project into listings, the dashboard and the fleet map.
//
// The resolver contract — `resolve(params, query)` returns one of:
//   { error: {status, message, code} }  the caller cannot be resolved at all
//                                       (unknown project);
//   { target: null, absent, fallbackSessionId? }
//                                       resolved, but nothing live to act for.
//                                       `absent` is the clause a 409 is built
//                                       from ("<absent> to <verb>"), so the
//                                       message names WHICH participant is
//                                       missing; `fallbackSessionId` is the
//                                       `?sessionId=` a read may still honor;
//   { target: {projectPath, sessionId, name, outbound: {allowed, reason}},
//     afterToggle? }                    live. `outbound` is the access-level
//                                       verdict for send/loop; `afterToggle`
//                                       persists a toggle for a participant
//                                       whose setting outlives its session.
//
// Routes that tolerate an absent target (status / messages / read) degrade to
// the `off` / empty shape; routes that need one (toggle / roster / send / the
// loop family) answer 409 `NO_SESSION`.

/**
 * Resolve a project session as a switchboard participant.
 * @param {object} params - Route params (`project`).
 * @param {object} [query] - Parsed query string.
 * @returns {object} A resolver result (contract above).
 */
function resolveProjectMedusaTarget(params, query) {
  const project = store.projects.getByName(params.project);
  if (!project) {
    return { error: { status: 404, message: `Project "${params.project}" not found`, code: 'NOT_FOUND' } };
  }
  const active = store.sessions.getActive(project.id);
  if (!active) {
    return {
      target: null,
      absent: 'No active session',
      enabled: _projectMedusaEnabled(project.path),
      fallbackSessionId: query && query.sessionId ? query.sessionId : null
    };
  }
  return {
    enabled: _projectMedusaEnabled(project.path),
    target: {
      projectPath: project.path,
      sessionId: active.id,
      name: project.name,
      // A project session's outbound is never gated here: its authority is the
      // operator's, exercised inside its own terminal.
      outbound: { allowed: true, reason: null }
    }
  };
}

/**
 * Is the switchboard turned on for this project?
 *
 * The durable per-project opt-in, distinct from whether a listener happens to
 * be running: it is what decides whether the session page shows the control at
 * all (#820). Unreadable config reads as OFF — a project whose settings cannot
 * be loaded has not opted in to anything.
 * @param {string} projectPath - Absolute project directory.
 * @returns {boolean}
 */
function _projectMedusaEnabled(projectPath) {
  try {
    const cfg = store.projectConfig.load(projectPath);
    return Boolean(cfg) && cfg.medusaEnabled === true;
  } catch (err) {
    log.warn('Could not read a project config for the Medusa gate — treating as off', { projectPath, error: err.message });
    return false;
  }
}

/**
 * Resolve the Project Master as a switchboard participant (#996). Liveness is
 * tmux truth, three-valued like everywhere else the Master is read: a silent
 * tmux is an UNKNOWN, refused with its own clause rather than flattened into
 * "not running".
 * @returns {object} A resolver result (contract above).
 */
function resolveMasterMedusaTarget() {
  const probe = master.masterLiveness();
  const masterEnabled = master.masterSettings(store.config.load()).medusaEnabled === true;
  if (!probe.answered) {
    return { target: null, enabled: masterEnabled, absent: 'tmux did not answer, so whether the Admin-PM is running is unknown; refusing' };
  }
  if (!probe.live) {
    return { target: null, enabled: masterEnabled, absent: 'The Admin-PM is not running, so there is no session' };
  }
  const settings = master.masterSettings(store.config.load());
  const level = settings.accessLevel;
  return {
    enabled: settings.medusaEnabled === true,
    target: { ...master.masterMedusaTarget(), outbound: master.masterMedusaOutbound(level) },
    // The Master is killed and restarted routinely (#968), and its bar toggle
    // is the only control it has — so a toggle persists, or the next restart
    // silently undoes the operator's click. A project's toggle is
    // session-scoped on purpose (its durable setting lives in project settings).
    afterToggle: (enabled) => {
      const config = store.config.load();
      // Over what is STORED, never over `masterSettings()`: that lists only the
      // settings the pages show, and saving it deleted the Master's API token
      // and everything else beside them (#4013). A new object, because `load()`
      // can hand out the shared defaults.
      config.master = { ...config.master, medusaEnabled: enabled };
      store.config.save(config);
    }
  };
}

/**
 * Who is calling, in the terms the exchange record uses (#1839). A verified
 * launch counts only for the participant's own project; the dashboard is
 * `operator-ui` when `asReader`, since opening the inbox panel is the
 * operator looking, not the agent.
 *
 * Module-scoped rather than nested in `registerMedusaRoutes` (which calls it
 * identically for both the project and the Master prefix): it closes over
 * nothing local to that function, so nesting it only built the same closure
 * twice and put the `projectId == null` guard below out of direct reach for
 * a test, since every consumer of its `master` kind independently re-derives
 * the same restriction from the exchange row or sender shape — exported as
 * `_exchangeCaller` so the guard itself can be tested directly.
 * @param {import('http').IncomingMessage} req - Request.
 * @param {number|null} projectId - The participant's project.
 * @param {boolean} [asReader] - Resolving a read or ack rather than a send.
 * @returns {object}
 */
function exchangeCaller(req, projectId, asReader = false) {
  const c = resolveControlCaller(req);
  if (c.kind === 'operator') {
    const proof = c.actor.operatorProof;
    return asReader && isOperatorShaped(req) ? { kind: 'operator-ui', proof } : { kind: 'operator', proof };
  }
  if (c.kind === 'project' && projectId != null && c.projectId === projectId) return { kind: 'project', projectId };
  // A verified Master launch has no project id, so the `project` branch
  // above can never match it (#1988): every Master caller fell through to
  // `unbound`, which is why a Master-addressed reply could never bind.
  // Scoped to `projectId == null` (the route's own TARGET has no project —
  // true only on the Master's own mount) so a Master-role caller hitting a
  // PROJECT's mount still resolves `unbound` there rather than being
  // credited as a verified sender of that project's mail.
  if (c.kind === 'master' && projectId == null) return { kind: 'master' };
  return { kind: 'unbound' };
}

/**
 * Mount the switchboard route family under `prefix`, resolving the
 * participant through `resolve`. Thin pass-throughs to lib/medusa; the
 * browser never talks to the Bridge directly.
 * @param {string} prefix - Route prefix, e.g. `/api/sessions/:project/medusa`.
 * @param {(params: object, query: object) => object} resolve - Participant resolver.
 * @returns {void}
 */
function registerMedusaRoutes(prefix, resolve) {
  /**
   * The project a resolved switchboard participant belongs to, or null (the
   * Project Master belongs to none).
   *
   * The Master is told apart by its reserved session key, never by its
   * display name: `masterMedusaTarget()` names it `'Project Master'`, and
   * project creation permits that exact string, so looking it up by name
   * would resolve to that colliding project's id instead of null for the
   * Master's own mount — a project with a valid launch of its own would then
   * pass `senderAuthRefused` on the Master's mount, sending from the
   * Master's listener while the exchange attributed the sender to that
   * project, and the Master's own launch would be refused.
   * @param {object|null} target - Resolved target.
   * @returns {number|null}
   */
  function targetProjectId(target) {
    if (!target || target.sessionId === master.MASTER_MEDUSA_KEY) return null;
    if (!target.name || !target.projectPath) return null;
    const project = store.projects.getByName(target.name);
    return project ? project.id : null;
  }

  /**
   * A target's recipient workspace id, falling back to the durable registry
   * mapping when the listener is off. `medusa.getStatus()` reports
   * `workspaceId: null` for a stopped listener — that is liveness, not
   * identity — so a session that read mail then stopped its listener must
   * still resolve the same workspace its received exchanges are filed
   * under (R-Gate Round 2 on PR #2813, matching
   * `lib/session-finalize.js`'s own resolution via
   * `medusaRegistry.getWorkspaceId`).
   * @param {object} target - Resolved target (`sessionId`, `projectPath`).
   * @returns {string|null}
   */
  function targetWorkspaceId(target) {
    return medusa.getStatus(target.sessionId).workspaceId
      || (target.projectPath ? medusaRegistry.getWorkspaceId(target.projectPath, target.sessionId) : null);
  }

  /**
   * Answer an exchange refusal, or rethrow anything else.
   * @param {import('http').ServerResponse} res - Response.
   * @param {Error} err - The error.
   * @returns {void}
   */
  function exchangeRefusal(res, err) {
    if (!(err instanceof medusaExchanges.ExchangeError)) throw err;
    errorResponse(res, err.status, err.message, err.code, Object.keys(err.details || {}).length ? { details: err.details } : undefined);
  }

  /**
   * Answer the two refusal shapes. True when the route has already responded.
   * @param {import('http').ServerResponse} res - Response.
   * @param {object} r - Resolver result.
   * @param {string} verb - What the caller was trying to do, for the 409 clause.
   * @returns {boolean}
   */
  function refused(res, r, verb) {
    if (r.error) {
      errorResponse(res, r.error.status, r.error.message, r.error.code);
      return true;
    }
    if (!r.target) {
      errorResponse(res, 409, `${r.absent} to ${verb}`, 'NO_SESSION');
      return true;
    }
    return false;
  }

  /**
   * The outbound gate — 403 `ACCESS_LEVEL` when the participant's level can
   * receive but not send. True when the route has already responded.
   * @param {import('http').ServerResponse} res - Response.
   * @param {object} target - Resolved target.
   * @returns {boolean}
   */
  function outboundRefused(res, target) {
    if (target.outbound && target.outbound.allowed === false) {
      errorResponse(res, 403, target.outbound.reason, 'ACCESS_LEVEL');
      return true;
    }
    return false;
  }

  /**
   * The sender-identity gate on `/send` (#1865, #1875) — refused before the
   * Hub ever sees the message, never just labelled after the fact. The URL's
   * `:project` segment is a destination, not a credential: this re-derives
   * the same verdict `exchangeCaller` computes for attribution and acts on
   * it. `senderProjectId` is this mount's own identity (null on the Master's
   * mount), so a caller must be verified for THIS route, not merely verified
   * for some project or the Master. True when the route has already responded.
   *
   * `/send` is a mutating route, so `lib/launch-binding-guard.js` (#2233)
   * already refuses an unbound or stale/ended/superseded launch before the
   * dispatcher ever reaches this handler — that floor is caller-agnostic
   * about which route is being called, not sender-aware. What it does NOT
   * check is whether the caller's OWN verified project or Master identity
   * matches THIS route's: a project with a perfectly current launch of its
   * own, or a verified Master, both pass that floor regardless of whose
   * `/send` they hit. This gate is what closes that remaining gap, so the
   * `unbound` branch below is believed unreachable via HTTP today — kept as
   * the explicit, direct contract P13 names, and as a seam this function
   * keeps working correctly if that floor's route list ever changes.
   * @param {import('http').ServerResponse} res - Response.
   * @param {import('http').IncomingMessage} req - Request.
   * @param {number|null} senderProjectId - The project this mount sends as (null on the Master's mount).
   * @returns {boolean}
   */
  function senderAuthRefused(res, req, senderProjectId) {
    const c = resolveControlCaller(req);
    if (c.kind === 'operator') return false;
    if (c.kind === 'project' && senderProjectId != null && c.projectId === senderProjectId) return false;
    if (c.kind === 'master' && senderProjectId == null) return false;
    if (c.kind === 'unbound') {
      errorResponse(res, 403,
        'Sending needs a verified launch — send x-tangleclaw-launch-id and x-tangleclaw-project-id (tc message send does this for you).',
        'SENDER_LAUNCH_REQUIRED');
      return true;
    }
    // Something verified was presented (another project's own current launch,
    // or a verified Master) but it is not THIS route's own participant: a
    // cross-project send, or a Master/project claim on the other's mount.
    errorResponse(res, 403, "Your verified launch does not send as this route's participant.", 'SENDER_PROJECT_MISMATCH');
    return true;
  }

  // GET <prefix>/status — listener status (MED-2K9P Chunk 01). No live
  // participant → an `off` status (a `?sessionId=` query is honored as a
  // fallback for a project with no active session). MED-2K9P v2 T4: the
  // response also carries `loops` — the participant's known loops with live
  // Bridge state — so the banner loop view rides the existing status poll (no
  // new timer). A Bridge failure during the loop fetch degrades honestly:
  // `loops: []` plus a `loopsError` naming the reason, never a silent empty
  // list; the listener status itself is still returned.
  route('GET', `${prefix}/status`, async (req, res, params) => {
    const r = resolve(params, parseQuery(reqUrl(req).search));
    if (r.error) return errorResponse(res, r.error.status, r.error.message, r.error.code);
    const sessionId = r.target ? r.target.sessionId : (r.fallbackSessionId || null);
    const status = medusa.getStatus(sessionId);
    let loops = [];
    let loopsError = null;
    if (sessionId != null && status.state !== 'off') {
      try {
        loops = await medusa.getLoops({ sessionId });
      } catch (err) {
        loopsError = err.message;
      }
    }
    // The outbound verdict travels with the status so a control can render a
    // disabled send WITH its reason rather than discovering the 403 on click.
    const outbound = r.target ? r.target.outbound : { allowed: true, reason: null };
    // `enabled` is the DURABLE opt-in, not "is a listener running" — the control
    // is only shown where the operator turned the switchboard on (#820). It
    // rides the status because that is the one fetch every surface already makes,
    // and because both mounts must gate on the same predicate rather than each
    // page deciding for itself.
    const enabled = r.enabled === true;
    // The message body cap rides the same fetch, so a compose box can count
    // against the limit the send will actually meet (#1514).
    const base = { ...status, loops, outbound, enabled, messageLimitBytes: MESSAGE_BODY_LIMIT_BYTES };
    // Only the current target may expose a wait. A fallback sessionId is
    // historical, and the project can turn over while the loop read is in flight.
    let wakeBlock = null;
    if (enabled && r.target && status.state === 'listening') {
      if (sessionId === master.MASTER_MEDUSA_KEY) {
        wakeBlock = master.masterWakeBlock(true, master.masterSettings(store.config.load()));
      } else {
        const active = store.sessions.get(sessionId);
        if (active && active.status === 'active' && store.sessions.getActive(active.projectId)?.id === sessionId) {
          wakeBlock = medusaWake.wakeBlockFor(active);
        }
      }
    }
    if (r.target) base.wakeBlock = wakeBlock;
    jsonResponse(res, 200, loopsError ? { ...base, loopsError } : base);
  });

  // POST <prefix>/toggle — start or stop the participant's listener (MED-2K9P
  // Chunk 02). Body `{enabled}` sets the desired state explicitly (idempotent —
  // safe against double-clicks); omitted → flips the current state. Returns the
  // resulting status.
  route('POST', `${prefix}/toggle`, async (_req, res, params, body) => {
    const r = resolve(params);
    if (refused(res, r, 'toggle Medusa for')) return;
    // #2032: a stale coordinator context must not switch its switchboard off
    // or on. While reconciling, the bound replacement may only turn it ON, and
    // only by saying so (`enabled: true`): resuming needs a listener, but
    // turning one off is an authority change that waits for the resume.
    if (coordinatorGateRefused(_req, res, targetProjectId(r.target), 'medusa-listener', { enable: body && body.enabled === true })) return;
    const { target } = r;
    const isOn = medusa.getStatus(target.sessionId).state !== 'off';
    const desired = (body && typeof body.enabled === 'boolean') ? body.enabled : !isOn;
    // Preflight on the way ON, and it does NOT gate the toggle (#1130, operator
    // decision 2026-09-08). The listener still starts and still retries, because a
    // retrying listener registers by itself once the Bridge appears and a refused
    // toggle starts nothing to retry. What the probe buys is the diagnosis: the
    // verdict rides back on this response, so the control can say "no Bridge here,
    // and here is how to fix it" at the moment of the click rather than leaving
    // the operator to read a generic reconnect loop.
    let bridge;
    if (desired) {
      // Start FIRST, then probe: the listener spends the preflight's wall time
      // connecting instead of waiting for it, and the verdict is a diagnosis
      // rather than a gate (operator decision, 2026-09-08).
      medusa.startSession({ projectPath: target.projectPath, sessionId: target.sessionId, name: target.name });
      try {
        bridge = await medusa.checkBridgeHealth();
      } catch (err) {
        // prawduct:allow prawduct/broad-except -- checkBridgeHealth is documented and
        // tested as never throwing, but the dispatcher turns any rejection into a
        // 500, which would refuse a toggle whose listener has already started —
        // arriving at refuse-when-absent by accident, the posture the 2026-09-08
        // decision explicitly rejected. The diagnosis is optional; the toggle is not.
        log.warn('Medusa Bridge preflight failed; toggling on without a verdict', {
          session: target.sessionId, error: err.message
        });
      }
    } else {
      medusa.stopSession(target.sessionId);
    }
    if (typeof r.afterToggle === 'function') r.afterToggle(desired);
    // `bridge` is present only when one was taken. A `null` on the way OFF would
    // read as "we looked and found nothing" for a path that never looked.
    const status = medusa.getStatus(target.sessionId);
    jsonResponse(res, 200, bridge ? { ...status, bridge } : status);
  }, { gatedAction: 'medusa-listener' });

  // GET <prefix>/messages — the received inbox (MED-2K9P Chunk 02). It never
  // marks mail handled or clears unread. For any other reader it records a
  // `read` fact for what it returned (#1839); for the dashboard (`operator-ui`)
  // it records nothing, because a read fact changes the exchange: it ends
  // awaiting-read and wake re-arms, and forbids a retract. The inbox panel
  // calls this route and nothing else, so viewing mail never acts for the
  // agent (#1987). No live participant → an empty inbox.
  route('GET', `${prefix}/messages`, (req, res, params) => {
    const r = resolve(params, parseQuery(reqUrl(req).search));
    if (r.error) return errorResponse(res, r.error.status, r.error.message, r.error.code);
    const sessionId = r.target ? r.target.sessionId : (r.fallbackSessionId || null);
    const messages = sessionId == null ? [] : medusa.getMessages(sessionId);
    // #1839: record what was actually shown to the reader, and who read it.
    // The dashboard records nothing (#1987): recordRead ignores `operator-ui`,
    // and a browser-shaped request that is not the agent's verified launch is
    // treated as the dashboard too, so an auth gate in fallback or unreadable
    // (the operator unproven) does not turn viewing into an unverified read.
    // Presenting that shape can only suppress a read record, never forge one.
    const reader = r.target && messages.length > 0 ? exchangeCaller(req, targetProjectId(r.target), true) : null;
    const viewing = reader && reader.kind !== 'project' && isOperatorShaped(req);
    if (reader && !viewing) {
      try {
        medusaExchanges.recordRead(messages.map((m) => m && m.id).filter(Boolean),
          medusa.getStatus(sessionId).workspaceId, reader);
      } catch (err) { // prawduct:allow prawduct/broad-except -- a failed read record must not withhold the inbox from its reader
        log.warn('Could not record Medusa reads', { sessionId: String(sessionId), error: err.message });
      }
    }
    jsonResponse(res, 200, { messages });
  });

  // POST <prefix>/read — two verbs on one route, told apart by the body.
  //
  // With `{ids: [...]}` the caller is reporting those messages HANDLED: they
  // leave the inbox and are ACKed to the Hub, which drops its durable copies.
  // With no body it is only a badge clear — the counter resets and nothing is
  // discarded anywhere. The bodyless form used to ACK everything, which meant
  // opening the inbox panel destroyed the last copy of what it displayed (#785).
  // Idempotent both ways; no listener is a safe no-op.
  route('POST', `${prefix}/read`, (req, res, params, body) => {
    const r = resolve(params);
    if (r.error) return errorResponse(res, r.error.status, r.error.message, r.error.code);
    const sessionId = r.target ? r.target.sessionId : null;
    if (coordinatorGateRefused(req, res, targetProjectId(r.target), 'medusa-ack',
      { messageIds: body && Array.isArray(body.ids) ? body.ids : null })) return;
    if (sessionId != null) {
      const ids = body && Array.isArray(body.ids) ? body.ids : null;
      // #1976 — the Ack Gate: a reply-required message cannot be marked handled
      // (hidden from the inbox) before it is answered, or the fleet deadlocks on
      // a reply nobody sent while the inbox looks clear.
      if (ids && ids.length > 0) {
        const unanswered = medusaExchanges.unansweredReplyRequiredForAck(
          ids.filter((id) => typeof id === 'string'), targetWorkspaceId(r.target),
          exchangeCaller(req, targetProjectId(r.target), true));
        if (unanswered.length > 0) {
          return errorResponse(res, 409,
            `Cannot mark reply-required message(s) handled before replying (${unanswered.map((x) => x.hub_id).join(', ')}). `
              + 'Reply first with tc message send --in-reply-to <id> <sender> "<reply>", then ack.',
            'REPLY_REQUIRED_BEFORE_ACK',
            { details: { hubIds: unanswered.map((x) => x.hub_id), exchangeIds: unanswered.map((x) => x.exchange_id) } });
        }
      }
      if (ids) medusa.markHandled(sessionId, ids);
      else medusa.markRead(sessionId);
      // #1839: handled mail is acknowledged, recorded as whoever handled it.
      if (ids) {
        try {
          medusaExchanges.recordAcknowledged(ids.filter((id) => typeof id === 'string'),
            medusa.getStatus(sessionId).workspaceId, exchangeCaller(req, targetProjectId(r.target), true));
        } catch (err) { // prawduct:allow prawduct/broad-except -- the Hub ACK already happened; a failed record is logged, never turned into a failed read
          log.warn('Could not record Medusa acknowledgements', { sessionId: String(sessionId), error: err.message });
        }
      }
      // #1861: a control notice marked handled is the target observing it.
      // `targetProjectId` (not an independent by-name lookup) so the Master's
      // own mount is never mistaken for a project named 'Project Master'.
      const readerProjectId = ids ? targetProjectId(r.target) : null;
      if (readerProjectId) controlApi.noticesHandled(ids, readerProjectId);
    }
    jsonResponse(res, 200, medusa.getStatus(sessionId));
  }, { gatedAction: 'medusa-ack' });

  // GET <prefix>/deliveries — what became of every nudge for this participant's
  // inbox (#792). The route exists so "was this session ever told about its
  // mail" is answerable from outside the session, which is exactly what was
  // missing when the operator had to relay badges by hand.
  route('GET', `${prefix}/deliveries`, (req, res, params) => {
    const query = parseQuery(reqUrl(req).search);
    const r = resolve(params, query);
    if (r.error) return errorResponse(res, r.error.status, r.error.message, r.error.code);
    const sessionId = r.target ? r.target.sessionId : (r.fallbackSessionId || null);
    if (sessionId == null) return jsonResponse(res, 200, { deliveries: [] });
    const limit = query && query.limit ? Number(query.limit) : undefined;
    return jsonResponse(res, 200, {
      deliveries: store.medusaDeliveries.listForSession(sessionId, { limit })
    });
  });

  /**
   * The gate for READING about peers — the roster and a peer's reachability.
   *
   * One function for both routes so they cannot drift: whatever may list the
   * roster may ask why a peer on it is silent, and nothing else may. A live
   * participant is required (404 unknown / 409 none live), and the outbound
   * access level deliberately is NOT consulted — a read-only Master can still
   * list peers, so it can still ask about them. The front-door gate
   * (`lib/auth-gate.js`) runs ahead of every route and applies to both alike.
   * @param {object} params - Route params.
   * @param {import('http').ServerResponse} res - Response.
   * @param {string} verb - What the caller was trying to do, for the 409 clause.
   * @returns {object|null} The resolved target, or null when already answered.
   */
  function peerReadTarget(params, res, verb) {
    const r = resolve(params);
    return refused(res, r, verb) ? null : r.target;
  }

  // GET <prefix>/roster — the live roster of other registered workspaces this
  // participant can message (MED-2K9P Chunk 03), proxied from the Bridge
  // (`GET /workspaces`) with the caller's own workspace excluded. Requires a
  // live participant (409). A project's roster is its own fleet plus the
  // Master (#3077) unless it asks for `?scope=all`; the Master's own roster,
  // and any roster the Operator or the Master reads, is unfiltered.
  route('GET', `${prefix}/roster`, async (req, res, params) => {
    const target = peerReadTarget(params, res, 'list a roster for');
    if (!target) return;
    try {
      const all = await medusa.getRoster({ sessionId: target.sessionId });
      const projectId = targetProjectId(target);
      const callerKind = resolveControlCaller(req).kind;
      const wantsAll = parseQuery(reqUrl(req).search).scope === 'all';
      const scoped = projectId != null && !wantsAll && callerKind !== 'operator' && callerKind !== 'master';
      const workspaces = scoped ? medusa.filterRosterToFleet(all, projectId) : all;
      jsonResponse(res, 200, { workspaces, scope: scoped ? 'fleet' : 'all' });
    } catch (err) {
      errorResponse(res, err.httpStatus || 502, err.message, err.code || 'MEDUSA_ROSTER_FAILED');
    }
  });

  // GET <prefix>/peers/:workspaceId — why a peer has not picked up its mail
  // (#918). The wake monitor's latest in-memory verdict on the LOCAL session
  // holding that workspace id, as a reason code with the time it was observed —
  // never pane text. A workspace no TangleClaw session on this host holds is
  // `local: false`: its pane is not ours to read, and nothing is guessed.
  // Gated exactly as the roster is (`peerReadTarget`).
  route('GET', `${prefix}/peers/:workspaceId`, (_req, res, params) => {
    const target = peerReadTarget(params, res, 'check a peer for');
    if (!target) return;
    try {
      jsonResponse(res, 200, medusaWake.peerReachability(params.workspaceId));
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- the store read behind the
      // session list can throw anything; the caller gets the failure named,
      // never a verdict assembled from half a lookup.
      log.warn('Peer reachability lookup failed', { workspaceId: params.workspaceId, error: err.message });
      errorResponse(res, 500, `Could not resolve peer reachability: ${err.message}`, 'PEER_STATUS_FAILED');
    }
  });

  // POST <prefix>/send — send a direct message to another workspace (MED-2K9P
  // Chunk 03). Body `{ to, message }`. Requires a live participant (409), a
  // verified sender identity for THIS mount (403 — #1865, #1875), and a
  // level that may send (403). Returns the HONEST result — `received`
  // (delivered live) or `queued` (recipient offline) — never a blanket
  // "sent"; validation and Bridge failures surface as errors, not false
  // successes.
  //
  // #1839: the body may also carry delivery metadata (`priority`,
  // `replyRequired`, `escalateAfterMinutes`, `reason`, `inReplyTo`,
  // `requestId`). The exchange is recorded before the Hub is called and bound
  // to the Hub's id afterwards; a send whose Hub outcome is lost is reported as
  // `send_unknown` and is never re-sent, including when the same `requestId`
  // comes back.
  route('POST', `${prefix}/send`, async (req, res, params, body) => {
    const r = resolve(params);
    if (refused(res, r, 'send from')) return;
    const senderProjectId = targetProjectId(r.target);
    if (senderAuthRefused(res, req, senderProjectId)) return;
    if (outboundRefused(res, r.target)) return;
    // #2032: a coordinator bound to a rotation epoch sends only from its bound
    // replacement thread, and while reconciling only replies within its
    // checkpoint's interval.
    if (coordinatorGateRefused(req, res, senderProjectId, 'medusa-send', { inReplyTo: body && body.inReplyTo })) return;
    const out = await medusaSend.sendTracked({
      sessionId: r.target.sessionId, senderProjectId, caller: exchangeCaller(req, senderProjectId), body
    });
    jsonResponse(res, out.status, out.body);
  }, { maxBodySize: MESSAGE_BODY_LIMIT_BYTES, gatedAction: 'medusa-send' });

  // POST <prefix>/broadcast — an explicit, system-wide broadcast to every
  // other active, registered switchboard workspace (#1224), distinct from
  // `/send`'s point-to-point delivery. Restricted to an operator or the
  // Project Master (this system's one fleet-coordinating entity); a plain
  // project session, even a live one, may not broadcast.
  // `lib/medusa.js#broadcastAll` enforces that authorization gate itself
  // (Car 69-B's one authorized place to hold that policy) and the
  // per-sender rate-limit/coalescing — this route's only job is resolving
  // WHO is calling, honestly, never from anything the body claims.
  //
  // Unlike every other route this function registers, this one does not
  // depend on `resolve(params)`: a broadcast's sender identity and
  // authorization come from the VERIFIED CALLER (`resolveControlCaller`),
  // never from the URL's own `:project`/mount target, since a fleet-wide
  // action is not scoped to one project's or the Master's own session the
  // way every sibling route here is — reachable identically from either
  // mount this function is registered on.
  //
  // `gatedAction: 'medusa-send'`, not a new `'medusa-broadcast'` value:
  // `lib/coordinator-rotation.js#GATED_ACTIONS` is a closed, hardcoded set
  // (confirmed: `coordinator-rotation: medusa-broadcast is not a gated
  // action`, thrown by its own `gate()`), and that file is outside Car
  // 69-B's authorized envelope. A broadcast IS a send, from this specific
  // gate's own point of view — "does this coordinator's bound thread still
  // apply to this message-sending mutation" — and `'medusa-send'`'s one
  // special case (an `inReplyTo` already inside the coordinator's own
  // interval) never fires here since this route passes no `inReplyTo`.
  route('POST', `${prefix}/broadcast`, async (req, res, _params, body) => {
    const caller = resolveControlCaller(req);
    // The caller's OWN project (null for operator/master), the same value
    // `/send` passes when it is sending AS that identity.
    if (coordinatorGateRefused(req, res, caller.kind === 'project' ? caller.projectId : null, 'medusa-send')) return;
    // `project` is a coordinator role too (Architect/ProjectManager), but
    // ONLY when that project actually HOLDS one — `resolveControlCaller`
    // proves the launch, never a role (I-Gate Round 1 C1): a verified
    // project caller with no granted role is a plain Builder launch and
    // must fall through to `broadcastAll`'s own `project`-kind refusal, the
    // same way it already refuses an `unbound`/`invalid`/
    // `operator-unverifiable` one.
    const hasCoordinatorRole = caller.kind === 'project' && Boolean(store.coordinatorRoles.getActiveForProject(caller.projectId));
    const callerKind = (caller.kind === 'master' || hasCoordinatorRole) ? 'coordinator' : caller.kind;
    let senderId = null;
    if (caller.kind === 'master') {
      senderId = medusa.getStatus(master.MASTER_MEDUSA_KEY).workspaceId;
    } else if (caller.kind === 'project') {
      const access = sharedDocsAccess.resolveAccess(req);
      senderId = access.sessionId != null ? medusa.getStatus(access.sessionId).workspaceId : null;
    }
    try {
      // #3077: the Operator and the Master are exempt from fleet scoping; a
      // coordinator project broadcasts to its own fleet unless it confirms
      // every fleet. Scope, targets and the confirmation come from the body;
      // who is calling never does.
      const b = body && typeof body === 'object' ? body : {};
      const result = await medusa.broadcastAll({
        senderId, callerKind, message: b.message,
        exempt: caller.kind === 'operator' || caller.kind === 'master',
        senderProjectId: caller.kind === 'project' ? caller.projectId : null,
        scope: b.scope, emergency: b.emergency, confirmAllFleets: b.confirmAllFleets, targets: b.targets
      });
      jsonResponse(res, 200, result);
    } catch (err) {
      // A refusal's details (#3084: which registries could not be read) reach the caller.
      errorResponse(res, err.httpStatus || 500, err.message, err.code || 'BROADCAST_FAILED', err.details);
    }
  }, { maxBodySize: MESSAGE_BODY_LIMIT_BYTES, gatedAction: 'medusa-send' });

  // GET <prefix>/exchanges — this participant's Medusa exchanges (#1839):
  // `?direction=sent` (default) or `received`, `?open=1` for unfinished only.
  // `?role=recipient`/`sender` alias `direction`; `?role=all` (#2137) merges
  // both sides, de-duplicated by exchange_id, newest first, capped to the
  // same limit either side alone would use. States and metadata only; never
  // a message body.
  route('GET', `${prefix}/exchanges`, (req, res, params) => {
    const query = parseQuery(reqUrl(req).search);
    const r = resolve(params, query);
    if (refused(res, r, 'list exchanges for')) return;
    const openOnly = query.open === '1' || query.open === 'true';
    const limit = query.limit !== undefined ? Number(query.limit) : undefined;
    let rows;
    if (query.role === 'all') {
      const workspaceId = targetWorkspaceId(r.target);
      const projectId = targetProjectId(r.target);
      const received = workspaceId ? store.medusaExchanges.listForRecipient(workspaceId, { openOnly, limit }) : [];
      const sent = projectId != null ? store.medusaExchanges.listForSender(projectId, { openOnly, limit }) : [];
      const byId = new Map();
      for (const row of [...sent, ...received]) byId.set(row.exchange_id, row);
      const effectiveLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
      rows = [...byId.values()]
        .sort((a, b) => (a.created_at === b.created_at
          ? (a.exchange_id < b.exchange_id ? 1 : -1)
          : (a.created_at < b.created_at ? 1 : -1)))
        .slice(0, effectiveLimit);
    } else {
      const direction = query.role === 'recipient' ? 'received' : query.role === 'sender' ? 'sent' : query.direction;
      if (direction === 'received') {
        const workspaceId = targetWorkspaceId(r.target);
        rows = workspaceId ? store.medusaExchanges.listForRecipient(workspaceId, { openOnly, limit }) : [];
      } else {
        const projectId = targetProjectId(r.target);
        rows = projectId != null ? store.medusaExchanges.listForSender(projectId, { openOnly, limit }) : [];
      }
    }
    jsonResponse(res, 200, { exchanges: rows.map(medusaExchanges.view) });
  });

  // POST <prefix>/exchanges/:exchangeId/close — the initiator ends an exchange
  // (#1839). Only a verified launch of the sending project, a verified Master
  // launch on the Master's own mount (for what the Master sent), or the operator.
  route('POST', `${prefix}/exchanges/:exchangeId/close`, (req, res, params) => {
    const r = resolve(params);
    if (refused(res, r, 'close an exchange for')) return;
    if (coordinatorGateRefused(req, res, targetProjectId(r.target), 'exchange-close', { exchangeId: params.exchangeId })) return;
    const row = store.medusaExchanges.get(params.exchangeId);
    if (!row) return errorResponse(res, 404, 'No exchange has that id', 'EXCHANGE_NOT_FOUND');
    const masterMount = r.target.sessionId === master.MASTER_MEDUSA_KEY;
    const caller = masterMount && resolveControlCaller(req).kind === 'master'
      ? { kind: 'master' }
      : exchangeCaller(req, targetProjectId(r.target));
    try {
      jsonResponse(res, 200, { exchange: medusaExchanges.view(medusaExchanges.close(row.exchange_id, caller)) });
    } catch (err) {
      exchangeRefusal(res, err);
    }
  }, { gatedAction: 'exchange-close' });

  // POST <prefix>/messages/:hubId/retract — the sender retracts a message
  // nobody has read yet (#1873). Only a verified launch of the sending
  // project, a verified Master launch on the Master's own mount (for what
  // the Master sent), or the operator — `medusaExchanges.retract` enforces
  // it; this route only resolves who is calling. Best-effort afterward:
  // clears the retracted message from a live recipient session's local
  // inbox, and — only when this message's wake had already been attempted
  // before the retraction landed, so the recipient's pane may already be
  // watching for it — tells it the message was withdrawn.
  route('POST', `${prefix}/messages/:hubId/retract`, async (req, res, params, body) => {
    const r = resolve(params);
    if (refused(res, r, 'retract a message for')) return;
    if (coordinatorGateRefused(req, res, targetProjectId(r.target), 'medusa-retract', { hubId: params.hubId })) return;
    const existingRow = store.medusaExchanges.getByHubId(params.hubId, 'send');
    const wasAttempted = !!existingRow
      && medusaExchanges.wakeStanding(store.medusaExchanges.facts(existingRow.exchange_id)).attempt != null;
    const masterMount = r.target.sessionId === master.MASTER_MEDUSA_KEY;
    const caller = masterMount && resolveControlCaller(req).kind === 'master'
      ? { kind: 'master' }
      : exchangeCaller(req, targetProjectId(r.target));
    let retracted;
    try {
      retracted = medusaExchanges.retract(params.hubId, caller, { reason: body && body.reason, replacementHubId: body && body.replacementHubId });
    } catch (err) {
      exchangeRefusal(res, err);
      return;
    }
    if (retracted.recipient_session_id != null) {
      medusa.markHandled(retracted.recipient_session_id, [params.hubId]);
      if (wasAttempted) {
        try {
          await medusa.sendSystemMessage({
            to: retracted.recipient_workspace_id,
            message: `[Medusa Retraction] Message ${params.hubId} was retracted by its sender (${retracted.terminal_code || 'retracted'})`
              + `${retracted.replacement_hub_id ? '; replaced by ' + retracted.replacement_hub_id : ''}. No action required.`
          });
        } catch (err) { // prawduct:allow prawduct/broad-except -- the retraction already succeeded; a failed best-effort notice is logged, never turned into a failed retract
          log.warn('Could not send Medusa retraction notice', { hubId: params.hubId, error: err.message });
        }
      }
    }
    jsonResponse(res, 200, { exchange: medusaExchanges.view(retracted) });
  }, { gatedAction: 'medusa-retract' });

  // POST <prefix>/loop — open a Medusa loop to a target workspace (MED-2K9P v2
  // T3, the setup modal's launch). Body `{ target, task, doneCriteria, mode,
  // guards }`. Requires a live participant (409) whose level may send (403).
  // Returns `{ loop }` — the created loop object; the Bridge itself delivers
  // the loopInvite to the target (durably queued, pushed live when the target
  // is online — Medusa#47 fixed upstream, so TC's out-of-band task notice was
  // dropped, TC#552). Validation and Bridge failures surface as errors, never a
  // false "launched".
  route('POST', `${prefix}/loop`, async (_req, res, params, body) => {
    const r = resolve(params);
    if (refused(res, r, 'open a loop from')) return;
    if (outboundRefused(res, r.target)) return;
    // #2032: opening a loop is new dispatch, gated like a send.
    if (coordinatorGateRefused(_req, res, targetProjectId(r.target), 'medusa-loop')) return;
    try {
      const result = await medusa.openLoop({
        sessionId: r.target.sessionId,
        target: body && body.target,
        task: body && body.task,
        doneCriteria: body && body.doneCriteria,
        mode: body && body.mode,
        guards: body && body.guards
      });
      jsonResponse(res, 200, result);
    } catch (err) {
      errorResponse(res, err.httpStatus || 502, err.message, err.code || 'MEDUSA_LOOP_FAILED');
    }
  }, { maxBodySize: MESSAGE_BODY_LIMIT_BYTES, gatedAction: 'medusa-loop' });

  // POST <prefix>/loops/:loopId/force-done — the human kill-switch on a loop
  // this participant initiated (MED-2K9P v2 T4). Rides the Bridge's
  // initiator-only close with a structured `closeSignal.reason: 'force-done'`
  // (the Bridge reserves `halted` for its own runaway guards — no external halt
  // transition exists). Bridge rejections pass through with their real status:
  // 403 = not the initiator (the control invariant), 400 = already complete or
  // guard-halted ("a halted loop cannot be closed"), 404 = the Bridge no longer
  // knows the loop.
  route('POST', `${prefix}/loops/:loopId/force-done`, async (_req, res, params) => {
    const r = resolve(params);
    if (refused(res, r, 'end a loop from')) return;
    if (outboundRefused(res, r.target)) return;
    if (coordinatorGateRefused(_req, res, targetProjectId(r.target), 'medusa-loop')) return;
    try {
      const result = await medusa.forceDoneLoop({ sessionId: r.target.sessionId, loopId: params.loopId });
      jsonResponse(res, 200, result);
    } catch (err) {
      errorResponse(res, err.httpStatus || 502, err.message, err.code || 'MEDUSA_FORCE_DONE_FAILED');
    }
  }, { gatedAction: 'medusa-loop' });

  // POST <prefix>/loops/:loopId/continue — send an initiator FEEDBACK round to
  // continue a supervised loop this participant initiated (TC#561 — the
  // FEEDBACK half of the design §1 control spine). Body `{ message }`. Rides
  // the Bridge's `POST /loops/:id/message`; valid only once the target has
  // responded (`state === 'responded'`) — a wrong-state click surfaces the
  // Bridge's 400 verbatim, never a false "sent".
  route('POST', `${prefix}/loops/:loopId/continue`, async (_req, res, params, body) => {
    const r = resolve(params);
    if (refused(res, r, 'continue a loop from')) return;
    if (outboundRefused(res, r.target)) return;
    if (coordinatorGateRefused(_req, res, targetProjectId(r.target), 'medusa-loop')) return;
    try {
      const result = await medusa.continueLoop({ sessionId: r.target.sessionId, loopId: params.loopId, message: body && body.message });
      jsonResponse(res, 200, result);
    } catch (err) {
      errorResponse(res, err.httpStatus || 502, err.message, err.code || 'MEDUSA_CONTINUE_FAILED');
    }
  }, { maxBodySize: MESSAGE_BODY_LIMIT_BYTES, gatedAction: 'medusa-loop' });

  // POST <prefix>/loops/:loopId/closeout — the SATISFIED closeout of a loop
  // this participant initiated (TC#561 — the CLOSEOUT half of the control
  // spine). Distinct from force-done (the kill-switch): rides the Bridge close
  // with `closeSignal.reason: 'satisfied'` so the outcome is labeled "ended —
  // marked done", not "ended by force-done". Same initiator-only (403) /
  // already-closed (400) / unknown (404) passthrough.
  route('POST', `${prefix}/loops/:loopId/closeout`, async (_req, res, params) => {
    const r = resolve(params);
    if (refused(res, r, 'close a loop from')) return;
    if (outboundRefused(res, r.target)) return;
    if (coordinatorGateRefused(_req, res, targetProjectId(r.target), 'medusa-loop')) return;
    try {
      const result = await medusa.closeoutLoop({ sessionId: r.target.sessionId, loopId: params.loopId });
      jsonResponse(res, 200, result);
    } catch (err) {
      errorResponse(res, err.httpStatus || 502, err.message, err.code || 'MEDUSA_CLOSEOUT_FAILED');
    }
  }, { gatedAction: 'medusa-loop' });
}

registerMedusaRoutes('/api/sessions/:project/medusa', resolveProjectMedusaTarget);

// #1839: every message a listener on this host receives is recorded against
// the exchange its sender opened here, or as an untracked arrival. Keyed by the
// Hub's message id; nothing is matched by order or body.
medusa.setArrivalObserver(({ sessionKey, workspaceId, message }) => {
  try {
    if (message && typeof message.id === 'string') {
      const session = /^\d+$/.test(sessionKey) ? store.sessions.get(Number(sessionKey)) : null;
      medusaExchanges.recordArrival({
        hubId: message.id,
        recipientWorkspaceId: workspaceId,
        recipientProjectId: session ? session.projectId : null,
        recipientSessionId: session ? sessionKey : null,
        senderWorkspaceId: typeof message.from === 'string' ? message.from : null
      });
      // The operator bridge's gateway is the one listener that is not a session:
      // what arrives for it is a held reply or nothing (ADR 0023).
      if (sessionKey === bridgeGateway.GATEWAY_KEY) {
        try {
          bridgeGateway.drainInbox();
        } catch (err) {
          log.warn('Operator bridge could not process an arrival', { error: err.message });
        }
      }
      // #2323: a check watch message names its own send on its last line, and
      // reaches its recipient before the Hub has answered that send, so the
      // monitor binds it here. After the arrival is recorded, so the bind
      // adopts that record. It never throws.
      checkWatch.noteArrival({ sessionKey, workspaceId, message });
    }
  } finally {
    // #2086: mail has arrived, so the wake monitor looks at this session now
    // and not up to an interval later. After the arrival is recorded, so the
    // look's verdict lands on an exchange that exists; and whether or not the
    // record could be written, because the listener holds the mail either way.
    // The look runs on a later turn of the event loop and passes every wake
    // gate. Asking cannot fail the arrival: the request is contained here.
    // For the bridge gateway's key there is no session, so the look finds
    // nothing to look at and does nothing.
    try {
      medusaWake.requestScan(sessionKey, 'mail-arrived');
    } catch (err) {
      log.warn('Could not ask the wake monitor for a scan', { sessionId: sessionKey, error: err.message });
    }
  }
});

// ── Control state (#1861): durable HOLD / RELEASE / STOP ──
//
// The handlers live in lib/control-api.js. This wrapper writes the response
// first and only then attempts the Medusa notice, because "accepted" must mean
// "stored": a notice that fails is recorded, and never undoes the command.

/**
 * Register one control route.
 * @param {string} method - HTTP method
 * @param {string} pattern - Route pattern
 * @param {(req: object, params: object, body: object) => ({status: number, body: object, notify: (object|null)}|Promise<object>)} fn - Handler
 * @param {string|null} [gatedAction] - The coordinator epoch gate action this route is (#2032), or null
 * @param {object} [options] - The route's registration options, passed to `route`
 * @returns {void}
 */
function controlRoute(method, pattern, fn, gatedAction = null, options) {
  route(method, pattern, async (req, res, params, body) => {
    // #2032: a coordinator bound to a rotation epoch issues control only from
    // its bound replacement thread; while reconciling, only the ack.
    if (gatedAction && coordinatorGateRefused(req, res, _callerProjectId(req), gatedAction)) return;
    let out;
    try {
      out = await fn(req, params, body);
    } catch (err) { // prawduct:allow prawduct/broad-except -- a control command that did not commit must never read as accepted: a ControlError keeps its own status, and anything else (the store threw) is the fail-closed 503
      if (err instanceof controlState.ControlError) {
        return errorResponse(res, err.status, err.message, err.code, err.details);
      }
      log.error('Control state unavailable', { method, pattern, error: err.message });
      return errorResponse(res, 503, 'control state is unavailable; nothing was changed', 'CONTROL_STATE_UNAVAILABLE');
    }
    jsonResponse(res, out.status, out.body);
    if (out.notify) controlApi.notify(out.notify);
  }, gatedAction ? { ...options, gatedAction } : options);
}

controlRoute('GET', '/api/control/assignments', (req) => controlApi.listOpen(req));
controlRoute('POST', '/api/control/assignments', (req, _params, body) => controlApi.createAssignment(req, body), 'control-mutate');
controlRoute('GET', '/api/control/assignments/:id', (req, params) => controlApi.getStatus(req, params));
controlRoute('POST', '/api/control/assignments/:id/hold', (req, params, body) => controlApi.holdAssignment(req, params, body), 'control-mutate');
controlRoute('POST', '/api/control/pause', (req, _params, body) => controlApi.pauseAssignment(req, body), 'control-mutate');
controlRoute('POST', '/api/control/assignments/:id/release', (req, params, body) => controlApi.releaseAssignment(req, params, body), 'control-mutate',
  { signedInOperator: { action: 'release a HOLD or STOP' } });
controlRoute('POST', '/api/control/assignments/:id/stop', (req, params, body) => controlApi.stopAssignment(req, params, body), 'control-mutate');
controlRoute('POST', '/api/control/assignments/:id/close', (req, params, body) => controlApi.closeAssignment(req, params, body), 'control-mutate',
  { signedInOperator: { action: 'close a control assignment' } });
controlRoute('POST', '/api/control/assignments/:id/ack', (req, params, body) => controlApi.ackAssignment(req, params, body), 'control-ack');
controlRoute('POST', '/api/control/assignments/:id/exchange-closed', (req, params, body) => controlApi.closeExchange(req, params, body), 'control-mutate');
controlRoute('GET', '/api/control/mine', (req) => controlApi.mine(req));
controlRoute('GET', '/api/control/check', (req) => controlApi.check(parseQuery(reqUrl(req).search)));

// Durable interactive decision requests (#2037): the handlers and schema live
// in lib/decision-routing.js, which owns its own storage; nothing here is shared.
require('./lib/decision-routing').register();

// ── Merge queue (#2322): make a queue, submit, read, withdraw, advance, record the Operator gate, clear a halt ──
//
// The handlers live in lib/merge-queue-api.js. Only an advance by the queue's owner lands anything.

/**
 * Register one merge queue route.
 * @param {string} method - HTTP method
 * @param {string} pattern - Route pattern
 * @param {(req: object, params: object, body: object) => ({status: number, body: object}|Promise<{status: number, body: object}>)} fn - Handler
 * @param {object} [options] - The route's registration options, passed to `route`
 * @returns {void}
 */
function mergeQueueRoute(method, pattern, fn, options) {
  route(method, pattern, async (req, res, params, body) => {
    let out;
    try {
      out = await fn(req, params, body);
    } catch (err) { // prawduct:allow prawduct/broad-except -- a queue request that did not finish must never read as accepted: a QueueError keeps its own status and code, and anything else (the store threw) is the fail-closed 503
      if (err instanceof mergeQueueApi.QueueError) {
        return errorResponse(res, err.status, err.message, err.code, err.details);
      }
      log.error('Merge queue unavailable', { method, pattern, error: err.message });
      return errorResponse(res, 503, 'The merge queue could not answer. Read the queue again before repeating the request.', 'MERGE_QUEUE_UNAVAILABLE');
    }
    jsonResponse(res, out.status, out.body);
  }, options);
}

mergeQueueRoute('POST', '/api/merge-queue', (req, _params, body) => mergeQueueApi.createQueue(req, body),
  { signedInOperator: { action: 'create a merge queue and name its owner' } });
mergeQueueRoute('GET', '/api/merge-queue', (req) => mergeQueueApi.listQueues(req));
mergeQueueRoute('GET', '/api/merge-queue/entries/:id', (req, params) => mergeQueueApi.getEntry(req, params));
mergeQueueRoute('POST', '/api/merge-queue/entries', (req, _params, body) => mergeQueueApi.submit(req, body));
mergeQueueRoute('POST', '/api/merge-queue/entries/:id/withdraw', (req, params, body) => mergeQueueApi.withdraw(req, params, body));
mergeQueueRoute('POST', '/api/merge-queue/advance', (req, _params, body) => mergeQueueApi.advance(req, body));
mergeQueueRoute('POST', '/api/merge-queue/:id/clear-halt', (req, params, body) => mergeQueueApi.clearHalt(req, params, body),
  { signedInOperator: { action: 'clear a merge queue\'s halt' } });
mergeQueueRoute('POST', '/api/merge-queue/entries/:id/operator-gate', (req, params, body) => mergeQueueApi.recordOperatorGate(req, params, body),
  { signedInOperator: { action: 'record the operator\'s merge gate' } });
mergeQueueRoute('POST', '/api/merge-queue/entries/:id/settle-landing', (req, params, body) => mergeQueueApi.settleLanding(req, params, body),
  { signedInOperator: { action: 'settle a merge queue landing' } });
// The Master's mount (#996). Deliberately the SAME family rather than a subset:
// the outbound gate, not a missing route, is what a read-only Master meets.
registerMedusaRoutes('/api/master/medusa', resolveMasterMedusaTarget);


// The launch recovery routes are registered from their own module, at the
// position they held; nothing the handlers use still lives here.
require('./lib/routes/launch-recovery').register();

/**
 * The operator-proof options for a startup prompt write, worded for the action.
 * @param {string} action - What is attempted, completing "... to <action>".
 * @param {object} logContext - Extra log fields.
 * @returns {object} Options for `_requireOperatorWrite`.
 */
function _startupPromptProofOptions(action, logContext) {
  return {
    logEvent: `Refused to ${action}`,
    logContext,
    fallbackAction: action,
    sameOriginWhat: 'A startup prompt change',
    unauthenticated: `Sign in to ${action}: this install requires a login, and the startup prompt is the `
      + "operator's to change and fire.",
    machineClient: `Only the operator may ${action} this way, and a local process is not the operator. `
      + 'An agent session fires through its own launch binding, and only when the operator listed its project.',
    openToken: `This install has no login, so a request to ${action} must carry the anti-forgery token its `
      + 'dashboard was issued. Reload the dashboard and try again.',
    gateUnsupported: (gateState) => `Cannot ${action} while the login gate is "${gateState}". Resolve the gate first.`
  };
}

// GET /api/startup-prompt — the current startup prompt (#1825). The operator
// sees the full firer list; a bound project session sees the prompt, its
// digests, and only whether its own project is listed.
route('GET', '/api/startup-prompt', (req, res) => {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind !== 'operator') {
    const refusal = sharedDocsAccess.projectRefusalFor(access, sharedDocsAccess.NEEDS.OWN_PROJECT);
    if (refusal) return errorResponse(res, refusal.status, refusal.message, refusal.code);
  }
  const result = startupPrompt.read(access);
  jsonResponse(res, result.status, result.body);
});

// PUT /api/startup-prompt — write a new revision of the prompt and its firer
// list. Body: {text, firerProjectIds, expectedRevision}. The operator only,
// through the strict operator write: an agent that could edit this list could
// authorize itself to fire.
route('PUT', '/api/startup-prompt', (req, res, _params, body) => {
  const proof = _requireOperatorWrite(req, res, _startupPromptProofOptions('change the startup prompt', {}));
  if (!proof) return;
  const result = startupPrompt.update(body, proof);
  if (result.status !== 200) {
    log.warn('Refused a startup prompt change', { code: result.body.code });
    return errorResponse(res, result.status, result.body.error, result.body.code, result.body);
  }
  store.activity.log({
    projectId: null,
    sessionId: null,
    eventType: 'startup_prompt.updated',
    detail: { revision: result.body.revision, firerProjectIds: result.body.firerProjectIds, clearance: proof.clearance, actor: proof.actor }
  });
  log.info('Startup prompt updated', { revision: result.body.revision, clearance: proof.clearance, actor: proof.actor });
  jsonResponse(res, 200, result.body);
}, { maxBodySize: 64 * 1024, signedInOperator: { action: 'change the startup prompt' } });

// The wrap routes are registered from their own module, at the position they
// held here, so the route table keeps its order; the three gate helpers the
// handlers call still live here and are handed over.
require('./lib/routes/wrap').register({ controlRefused, controlJobSubject, coordinatorGateRefused });

// #3580: the SSOT Master Document Repository's routes, registered from
// their own module (Pattern A, mirroring the two calls directly above);
// `controlRefused` is the one server.js helper its publish handler needs.
require('./lib/routes/ssot-docs').register({ controlRefused });

// #3582: a fleet delegate's publish surface for the five fixed workspace
// artifacts, mount only (Pattern A, mirroring the ssot-docs call directly
// above) -- lib/routes/ssot-docs.js itself stays untouched.
require('./lib/routes/workspace-publish').register({ controlRefused });

// ── CC-5: operator-facing cross-session continuity search ──
// These read the per-project continuity store (changelog + wrap summaries +
// cold transcripts), distinct from GET /api/sessions/:project/history (lib/routes/sessions.js), which
// reads the SQLite sessions table. The drawer (History) consumes these.

/**
 * Validate an untrusted continuity `:sid` route param. The `<sid>` store key is
 * an integer session id or a wrap-summary filename stem; restrict it to the safe
 * charset BEFORE it reaches `path.join` in the store helpers. `matchRoute`
 * decodeURIComponent's after the `[^/]+` match, so a percent-encoded `..%2F..`
 * would otherwise traverse out of the project's store root.
 * @param {string} sid - Decoded route parameter
 * @returns {boolean} True when safe to use as a store key
 */
function _isValidSid(sid) {
  return typeof sid === 'string' && /^[A-Za-z0-9_-]+$/.test(sid);
}

/**
 * Strip `ensureSessionTranscript`'s result to the fields the UI needs.
 * Never leaks a raw filesystem path: unlike the raw cold-tier meta envelope
 * this function used to take directly, `ensureSessionTranscript`'s own
 * result never carries one -- `source` here is the enum tag
 * (`'native-log-backfill'`/`'live-pane-capture'`/`null`), not a path.
 * `null` for a session nothing was ever captured for, same as before (#2881:
 * previously this read `continuity.readTranscriptMeta` directly, which
 * never attempted a backfill and never carried `source`/`engine` at all).
 * @param {{captured: boolean, source?: (string|null), engine?: string, capturedAt?: string,
 *   backfilledAt?: string, bytes?: number, lineCount?: number, secretsFlagged?: boolean,
 *   secretTypes?: string[], scanSkipped?: boolean}|null} result - `ensureSessionTranscript`'s result, or null
 * @returns {object|null} UI-safe subset, or null when nothing was captured
 */
function _publicTranscriptMeta(result) {
  if (!result || result.captured !== true) return null;
  return {
    captured: true,
    harness: result.engine || null,
    source: result.source || null,
    capturedAt: result.capturedAt || result.backfilledAt || null,
    bytes: result.bytes || 0,
    lineCount: result.lineCount || 0,
    secretsFlagged: !!result.secretsFlagged,
    secretTypes: Array.isArray(result.secretTypes) ? result.secretTypes : [],
    scanSkipped: !!result.scanSkipped
  };
}

/**
 * This session's transcript meta, backfilling from the harness's native log
 * when nothing was captured live (#2881, `lib/session-history-backfill.js#
 * ensureSessionTranscript`, wired into a real route for the first time
 * here -- that module's own docstring names this exact route).
 *
 * `sid` is `store.sessions`' own numeric session id, stringified
 * (`lib/wrap-steps/continuity-write.js`'s `const sid = session.id`): resolve
 * the REAL session row from it, rather than `continuity.listSessions`'s own
 * differently-shaped session object, which carries no `engineId`/
 * `startedAt` -- `ensureSessionTranscript`/the harness adapters underneath
 * need both to window-match a native log by time. A `sid` that is not a
 * plain integer (legacy data), or that resolves to a session of a
 * DIFFERENT project (should not happen, checked anyway), reads as no
 * transcript, the same honest-skip `ensureSessionTranscript` itself returns
 * for an unsupported harness -- never a crash, never another project's row.
 * @param {object} project - Project record (`.path`, `.id`)
 * @param {string} sid
 * @returns {Promise<object|null>}
 */
async function _sessionTranscriptMeta(project, sid) {
  const numericId = /^[0-9]+$/.test(sid) ? Number(sid) : null;
  const row = numericId !== null ? store.sessions.get(numericId) : null;
  if (!row || row.projectId !== project.id) return null;
  const result = await sessionHistoryBackfill.ensureSessionTranscript(project, row, sid);
  return _publicTranscriptMeta(result);
}

// GET /api/continuity/:project/search — global search across this project's
// session history. `scope=summaries` (default) searches the warm changelog +
// wrap summaries; `scope=transcripts` greps every captured transcript directly
// (the "search my old transcripts" path). Both honor the same five filters.
route('GET', '/api/continuity/:project/search', async (req, res, params) => {
  const project = projects.getProjectRow(params.project);
  if (!project) {
    return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
  }
  const query = parseQuery(reqUrl(req).search);
  const opts = {
    dateFrom: query.dateFrom,
    dateTo: query.dateTo,
    type: query.type,
    tags: query.tags,
    refs: query.refs,
    file: query.file,
    section: query.section,
    limit: query.limit ? parseInt(query.limit, 10) : 0
  };
  const result = query.scope === 'transcripts'
    ? await continuity.searchProjectTranscripts(project.path, query.q || '', opts)
    : continuity.searchSessions(project.path, query.q || '', opts);
  jsonResponse(res, 200, result);
});

// GET /api/continuity/:project/sessions — list every session in the store
route('GET', '/api/continuity/:project/sessions', async (req, res, params) => {
  const project = projects.getProjectRow(params.project);
  if (!project) {
    return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
  }
  jsonResponse(res, 200, { sessions: continuity.listSessions(project.path) });
});

// GET /api/continuity/:project/sessions/:sid — drill-down payload for one session
route('GET', '/api/continuity/:project/sessions/:sid', async (req, res, params) => {
  const project = projects.getProjectRow(params.project);
  if (!project) {
    return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
  }
  const sid = params.sid;
  if (!_isValidSid(sid)) {
    return errorResponse(res, 400, 'Invalid session id', 'BAD_REQUEST');
  }
  const session = continuity.listSessions(project.path).find((s) => s.sid === String(sid)) || null;
  const uploadList = await uploads.listUploads(project.path);
  jsonResponse(res, 200, {
    sid: String(sid),
    session,
    summary: continuity.readWrapSummary(project.path, sid),
    transcript: await _sessionTranscriptMeta(project, sid),
    // listUploads tags each entry with `session` (the <sid> dir name), not `sid`.
    uploads: uploadList.uploads.filter((u) => String(u.session) === String(sid)),
    // Carried even though this drill-down filters to one session: a directory
    // that refused to be read is why the list is short, and dropping the reason
    // here would render "no uploads" for a session that has them.
    uploadsUnreadable: uploadList.unreadable,
    uploadsUnreadableHint: uploadList.unreadableHint,
    uploadsUnreadableCode: uploadList.unreadableCode
  });
});

// GET /api/continuity/:project/sessions/:sid/transcript/search — cold drill-down
route('GET', '/api/continuity/:project/sessions/:sid/transcript/search', async (req, res, params) => {
  const project = projects.getProjectRow(params.project);
  if (!project) {
    return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
  }
  if (!_isValidSid(params.sid)) {
    return errorResponse(res, 400, 'Invalid session id', 'BAD_REQUEST');
  }
  const query = parseQuery(reqUrl(req).search);
  const result = await continuity.searchTranscript(project.path, params.sid, query.q || '', {
    cap: query.cap ? parseInt(query.cap, 10) : undefined
  });
  jsonResponse(res, 200, result);
});

// GET /api/activity — Activity log query
route('GET', '/api/activity', (req, res) => {
  const urlObj = reqUrl(req);
  const query = parseQuery(urlObj.search);

  const options = {};
  if (query.project) {
    const project = store.projects.getByName(query.project);
    if (project) options.projectId = project.id;
  }
  if (query.type) options.eventType = query.type;
  if (query.limit) options.limit = parseInt(query.limit, 10);
  if (query.since) options.since = query.since;

  const entries = store.activity.query(options);

  // Enrich with project names
  const projectCache = new Map();
  const enriched = entries.map((entry) => {
    let projectName = null;
    if (entry.projectId) {
      if (!projectCache.has(entry.projectId)) {
        const p = store.projects.get(entry.projectId);
        projectCache.set(entry.projectId, p ? p.name : null);
      }
      projectName = projectCache.get(entry.projectId);
    }
    return {
      id: entry.id,
      projectId: entry.projectId,
      projectName,
      sessionId: entry.sessionId,
      eventType: entry.eventType,
      detail: entry.detail,
      createdAt: entry.createdAt
    };
  });

  jsonResponse(res, 200, { entries: enriched });
});

// POST /api/upload — Upload a file to a project's .uploads/ directory
route('POST', '/api/upload', async (_req, res, _params, body) => {
  if (!body || !body.project || !body.filename || !body.data) {
    return errorResponse(res, 400, 'project, filename, and data are required', 'BAD_REQUEST');
  }

  const project = projects.getProjectRow(body.project);
  if (!project) {
    return errorResponse(res, 404, `Project "${body.project}" not found`, 'NOT_FOUND');
  }

  // Whether the project directory is still on disk is answered by the same
  // child that performs the write. Do not add an `existsSync` here: it is a
  // synchronous read of an operator-chosen path, and the most likely one to
  // hang, because a project on a stalled mount is exactly the case it is for.
  try {
    // Route the upload into the active session's slot in the consolidated
    // store (CC-4); no active session → uploads.saveUpload falls back to the
    // legacy flat dir. `getActive` returns null when nothing is running.
    const active = store.sessions.getActive(project.id);
    const sid = active && active.id != null ? active.id : null;
    const result = await uploads.saveUpload(project.path, body.filename, body.data, sid);

    if (result.status === 'project-missing') {
      return errorResponse(res, 400, 'Project directory not found on disk', 'BAD_REQUEST');
    }
    if (result.status === 'unavailable') {
      // Not a rejection of the file. The directory would not answer, which is
      // the server's limitation to report, and the hint is the only thing that
      // tells an operator on macOS what to change.
      log.error('Upload failed', { error: result.unreadable, code: result.unreadableCode });
      return errorResponse(res, 500, result.unreadableHint
        ? `${result.unreadable} — ${result.unreadableHint}`
        : result.unreadable, result.unreadableCode || 'INTERNAL_ERROR');
    }
    jsonResponse(res, 201, result.upload);
  } catch (err) {
    // #338 — any file type is accepted, so there is no "not allowed" rejection
    // path any more; a throw here is a genuine save failure.
    log.error('Upload failed', { error: err.message });
    return errorResponse(res, 500, err.message, 'INTERNAL_ERROR');
  }
}, { maxBodySize: uploads.MAX_UPLOAD_BYTES });

// GET /api/uploads — List uploads for a project
route('GET', '/api/uploads', async (req, res) => {
  const urlObj = reqUrl(req);
  const query = parseQuery(urlObj.search);

  if (!query.project) {
    return errorResponse(res, 400, 'project query parameter is required', 'BAD_REQUEST');
  }

  const project = projects.getProjectRow(query.project);
  if (!project) {
    return errorResponse(res, 404, `Project "${query.project}" not found`, 'NOT_FOUND');
  }

  const list = await uploads.listUploads(project.path);
  jsonResponse(res, 200, {
    uploads: list.uploads,
    // An empty `uploads` with `unreadable` set means "we could not look", which
    // is not what "nothing has been uploaded" means. Both consumers render the
    // difference; collapsing them here would put the lie back one layer down.
    unreadable: list.unreadable,
    unreadableHint: list.unreadableHint,
    unreadableCode: list.unreadableCode
  });
});

// GET /api/tmux/mouse/:session — effective value plus its source (#579):
// `explicit` = a session-level override exists (vs inherited from global).
route('GET', '/api/tmux/mouse/:session', (_req, res, params) => {
  try {
    const tmuxName = tmux.toSessionName(params.session);
    const state = tmux.getMouseState(tmuxName);
    jsonResponse(res, 200, {
      mouse: state.on,
      explicit: state.explicit,
      session: params.session
    });
  } catch (err) {
    return errorResponse(res, 404, err.message, 'NOT_FOUND');
  }
});

// ── Groups API ──

/**
 * Resolve who is asking a shared-docs or groups route, and send the refusal
 * when the caller cannot do what the route needs.
 *
 * A caller that is refused never learns whether the group or document it named
 * exists: the refusal is sent before any lookup.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {string} [need] - One of `sharedDocsAccess.NEEDS`; defaults to read
 * @returns {{kind: string, projectId: (number|null), groupIds: string[], reason: (string|null)}|null}
 *   The resolved caller, or null when a refusal has been sent.
 */
function sharedDocsCaller(req, res, need = sharedDocsAccess.NEEDS.READ) {
  const access = sharedDocsAccess.resolveAccess(req);
  const refusal = sharedDocsAccess.refusalFor(access, need);
  if (refusal) {
    // Enough to tell a caller that never bound from a stale or mismatched
    // binding, or from a Master check tmux never answered. The launch id is
    // never logged: it is the binding itself.
    log.warn('Shared-docs caller refused', {
      method: req.method,
      path: reqUrl(req).pathname,
      code: refusal.code,
      need,
      kind: access.kind,
      reason: access.reason,
      cause: access.cause || null,
      claimedProjectId: req.headers[sharedDocsAccess.PROJECT_HEADER] || null,
      claimedRole: req.headers[sharedDocsAccess.ROLE_HEADER] || null
    });
    errorResponse(res, refusal.status, refusal.message, refusal.code);
    return null;
  }
  return access;
}

// GET /api/groups
route('GET', '/api/groups', (req, res) => {
  const access = sharedDocsCaller(req, res);
  if (!access) return;
  const groups = store.projectGroups.list().filter(g => sharedDocsAccess.canSeeGroup(access, g.id));
  // Enrich with member count and doc count
  const enriched = groups.map(g => {
    const members = store.projectGroups.listMembers(g.id);
    const docs = store.sharedDocs.getByGroup(g.id);
    return { ...g, memberCount: members.length, docCount: docs.length };
  });
  jsonResponse(res, 200, { groups: enriched });
});

// POST /api/groups
route('POST', '/api/groups', (req, res, _params, body) => {
  // #3738 Part 2: Admin-PM may create a group under its fleet-provisioning grant.
  const admission = masterProvisioningOrOperatorSharedDocsCaller(req, res, 'create a group', 'group-create');
  if (!admission.admitted) return;
  if (_refuseGroupFieldsOutsideGrant(admission, body, res)) return;
  if (!body || !body.name) {
    return errorResponse(res, 400, 'name is required', 'BAD_REQUEST');
  }
  try {
    const group = store.projectGroups.create(body);
    if (admission.actor === 'master') {
      _auditMasterProvisioningMutation('group-create', admission, { groupId: group.id, name: body.name });
    }
    jsonResponse(res, 201, group);
  } catch (err) {
    if (err.code === 'CONFLICT') {
      return errorResponse(res, 409, err.message, 'CONFLICT');
    }
    throw err;
  }
});

// GET /api/groups/:id
route('GET', '/api/groups/:id', (req, res, params) => {
  const access = sharedDocsCaller(req, res);
  if (!access) return;
  const group = store.projectGroups.get(params.id);
  // A group the caller is not in answers exactly like one that does not exist,
  // so the response is not an oracle for another project's group ids.
  if (!group || !sharedDocsAccess.canSeeGroup(access, group.id)) {
    return errorResponse(res, 404, `Group "${params.id}" not found`, 'NOT_FOUND');
  }
  const memberIds = store.projectGroups.listMembers(group.id);
  const members = memberIds.map(pid => {
    const proj = store.projects.get(pid);
    return proj ? { id: pid, name: proj.name, path: proj.path } : { id: pid, name: null, path: null };
  });
  const docs = store.sharedDocs.getByGroup(group.id);
  jsonResponse(res, 200, { ...group, memberCount: members.length, docCount: docs.length, members, docs });
});

// PUT /api/groups/:id
route('PUT', '/api/groups/:id', (req, res, params, body) => {
  // #3738 Part 2: Admin-PM may update a group's name/description/sharedDir
  // under its fleet-provisioning grant.
  const admission = masterProvisioningOrOperatorSharedDocsCaller(req, res, 'change a group', 'group-update');
  if (!admission.admitted) return;
  if (_refuseGroupFieldsOutsideGrant(admission, body, res)) return;
  if (!body || typeof body !== 'object') {
    return errorResponse(res, 400, 'Request body must be a JSON object', 'BAD_REQUEST');
  }
  try {
    const group = store.projectGroups.update(params.id, body);
    if (admission.actor === 'master') {
      _auditMasterProvisioningMutation('group-update', admission, { groupId: params.id });
    }
    jsonResponse(res, 200, group);
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return errorResponse(res, 404, err.message, 'NOT_FOUND');
    }
    if (err.code === 'CONFLICT') {
      return errorResponse(res, 409, err.message, 'CONFLICT');
    }
    // #1697: releaseOwnerProjectId naming a non-member project.
    if (err.code === 'BAD_REQUEST') {
      return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    }
    throw err;
  }
});

// DELETE /api/groups/:id
route('DELETE', '/api/groups/:id', (req, res, params) => {
  if (!sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.OPERATOR)) return;
  try {
    store.projectGroups.delete(params.id);
    jsonResponse(res, 200, { ok: true, id: params.id });
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return errorResponse(res, 404, err.message, 'NOT_FOUND');
    }
    throw err;
  }
});

// POST /api/groups/:id/sync — Sync shared docs from group's sharedDir
route('POST', '/api/groups/:id/sync', (req, res, params) => {
  // #3738 Part 2: Admin-PM may sync a group under its fleet-provisioning
  // grant — additive alongside the existing operator/member-project WRITE
  // path below, never replacing it. `canWriteGroup` deliberately excludes
  // Master by design (its own header: "the Project Master never can"), so a
  // Master call is admitted here directly; its fleet-provisioning grant IS
  // the authority proof, fleet-wide, the same way the project routes above
  // never re-check `canChangeProject` (which equally excludes Master) once
  // their own admission has already passed.
  const access = sharedDocsAccess.resolveAccess(req);
  const isMaster = access.kind === sharedDocsAccess.KINDS.MASTER;
  let admission = null;
  if (isMaster) {
    admission = _masterFleetProvisioningAdmission(req, res, 'sync a group\'s shared documents', 'group-sync');
    if (!admission.admitted) return;
  } else if (!sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.WRITE)) {
    return;
  }
  const group = store.projectGroups.get(params.id);
  if (!group || (!isMaster && !sharedDocsAccess.canWriteGroup(access, group.id))) {
    return errorResponse(res, 404, `Group "${params.id}" not found`, 'NOT_FOUND');
  }
  if (!group.sharedDir) {
    return errorResponse(res, 400, 'Group has no sharedDir configured', 'BAD_REQUEST');
  }
  const result = store.sharedDocs.syncFromDirectory(params.id, group.sharedDir);
  if (isMaster) _auditMasterProvisioningMutation('group-sync', admission, { groupId: params.id });
  jsonResponse(res, 200, { ok: true, ...result });
});

// ── Group Members API ──

// GET /api/groups/:id/members
route('GET', '/api/groups/:id/members', (req, res, params) => {
  const access = sharedDocsCaller(req, res);
  if (!access) return;
  const group = store.projectGroups.get(params.id);
  if (!group || !sharedDocsAccess.canSeeGroup(access, group.id)) {
    return errorResponse(res, 404, `Group "${params.id}" not found`, 'NOT_FOUND');
  }
  const memberIds = store.projectGroups.listMembers(params.id);
  // Enrich with project names, and whether each is archived (#4264)
  const members = memberIds.map(pid => {
    const proj = store.projects.get(pid);
    return proj ? { id: pid, name: proj.name, path: proj.path, archived: proj.archived } : { id: pid, name: null, path: null, archived: false };
  });
  jsonResponse(res, 200, { members });
});

// POST /api/groups/:id/members
route('POST', '/api/groups/:id/members', (req, res, params, body) => {
  // #3738 Part 2: Admin-PM may add a project to a group under its
  // fleet-provisioning grant. `signedInOperator` below only tightens the
  // OPERATOR path (binding.via === KINDS.OPERATOR); a Master binding never
  // meets that condition, so it is unaffected by this route's option.
  const admission = masterProvisioningOrOperatorSharedDocsCaller(req, res, 'add a project to a group', 'group-member-add');
  if (!admission.admitted) return;
  const group = store.projectGroups.get(params.id);
  if (!group) {
    return errorResponse(res, 404, `Group "${params.id}" not found`, 'NOT_FOUND');
  }
  if (!body || !body.projectId) {
    return errorResponse(res, 400, 'projectId is required', 'BAD_REQUEST');
  }
  const project = store.projects.get(body.projectId);
  if (!project) {
    return errorResponse(res, 404, `Project "${body.projectId}" not found`, 'NOT_FOUND');
  }
  store.projectGroups.addMember(params.id, body.projectId);
  if (admission.actor === 'master') {
    _auditMasterProvisioningMutation('group-member-add', admission, { groupId: params.id, projectId: body.projectId });
  }
  jsonResponse(res, 200, { ok: true, groupId: params.id, projectId: body.projectId });
}, { signedInOperator: { action: 'add a project to a group' } });

// DELETE /api/groups/:id/members/:projectId
route('DELETE', '/api/groups/:id/members/:projectId', (req, res, params) => {
  // #3738 Part 2: Admin-PM may remove a project from a group under its
  // fleet-provisioning grant.
  const admission = masterProvisioningOrOperatorSharedDocsCaller(req, res, 'remove a project from a group', 'group-member-remove');
  if (!admission.admitted) return;
  const group = store.projectGroups.get(params.id);
  if (!group) {
    return errorResponse(res, 404, `Group "${params.id}" not found`, 'NOT_FOUND');
  }
  store.projectGroups.removeMember(params.id, parseInt(params.projectId, 10));
  if (admission.actor === 'master') {
    _auditMasterProvisioningMutation('group-member-remove', admission, { groupId: params.id, projectId: parseInt(params.projectId, 10) });
  }
  jsonResponse(res, 200, { ok: true, groupId: params.id, projectId: parseInt(params.projectId, 10) });
});

// ── Shared Documents API ──

// GET /api/shared-docs
route('GET', '/api/shared-docs', (req, res) => {
  const access = sharedDocsCaller(req, res);
  if (!access) return;
  const urlObj = reqUrl(req);
  const query = parseQuery(urlObj.search);
  const options = {};
  if (query.groupId) {
    // Naming a group the caller is not in answers like naming one that does
    // not exist, rather than confirming the id with an empty list.
    if (!sharedDocsAccess.canSeeGroup(access, query.groupId)) {
      return errorResponse(res, 404, `Group "${query.groupId}" not found`, 'NOT_FOUND');
    }
    options.groupId = query.groupId;
  }
  // With no groupId a project gets its own groups' documents, never the
  // install-wide list.
  const docs = store.sharedDocs.list(options).filter(d => sharedDocsAccess.canSeeGroup(access, d.groupId));
  jsonResponse(res, 200, { docs });
});

// POST /api/shared-docs
route('POST', '/api/shared-docs', (req, res, _params, body) => {
  // #3738 Part 2: Admin-PM may register a shared document under its
  // fleet-provisioning grant — additive alongside the existing
  // operator/member-project WRITE path, same shape as the sync route above:
  // `canWriteGroup` deliberately excludes Master, so a Master call is
  // admitted directly and its own fleet-wide grant stands in for the
  // group-membership check a project/operator caller still needs.
  const access = sharedDocsAccess.resolveAccess(req);
  const isMaster = access.kind === sharedDocsAccess.KINDS.MASTER;
  let admission = null;
  if (isMaster) {
    admission = _masterFleetProvisioningAdmission(req, res, 'register a shared document', 'shared-doc-create');
    if (!admission.admitted) return;
  } else if (!sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.WRITE)) {
    return;
  }
  if (!body || !body.groupId || !body.name || !body.filePath) {
    return errorResponse(res, 400, 'groupId, name, and filePath are required', 'BAD_REQUEST');
  }
  // Registering into a group the caller is not in answers like registering
  // into one that does not exist (the store's own 404 below).
  if (!isMaster && !sharedDocsAccess.canWriteGroup(access, body.groupId)) {
    return errorResponse(res, 404, `Group "${body.groupId}" not found`, 'NOT_FOUND');
  }
  if (isMaster && !store.projectGroups.get(body.groupId)) {
    return errorResponse(res, 404, `Group "${body.groupId}" not found`, 'NOT_FOUND');
  }
  try {
    const doc = store.sharedDocs.create(body);
    refreshSharedDocWatchers();
    if (isMaster) _auditMasterProvisioningMutation('shared-doc-create', admission, { groupId: body.groupId, name: body.name });
    jsonResponse(res, 201, doc);
  } catch (err) {
    if (err.code === 'CONFLICT') {
      return errorResponse(res, 409, err.message, 'CONFLICT');
    }
    if (err.code === 'NOT_FOUND') {
      return errorResponse(res, 404, err.message, 'NOT_FOUND');
    }
    if (err.code === 'BAD_REQUEST') {
      return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    }
    throw err;
  }
});

// GET /api/shared-docs/:id
route('GET', '/api/shared-docs/:id', (req, res, params) => {
  const access = sharedDocsCaller(req, res);
  if (!access) return;
  const doc = store.sharedDocs.get(params.id);
  if (!doc || !sharedDocsAccess.canSeeGroup(access, doc.groupId)) {
    return errorResponse(res, 404, `Shared document "${params.id}" not found`, 'NOT_FOUND');
  }
  // Include lock status
  const lock = store.documentLocks.check(doc.id);
  jsonResponse(res, 200, { ...doc, lock: lock || null });
});

// PUT /api/shared-docs/:id
route('PUT', '/api/shared-docs/:id', (req, res, params, body) => {
  if (!sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.OPERATOR)) return;
  if (!body || typeof body !== 'object') {
    return errorResponse(res, 400, 'Request body must be a JSON object', 'BAD_REQUEST');
  }
  try {
    const doc = store.sharedDocs.update(params.id, body);
    refreshSharedDocWatchers();
    jsonResponse(res, 200, doc);
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return errorResponse(res, 404, err.message, 'NOT_FOUND');
    }
    if (err.code === 'BAD_REQUEST') {
      return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    }
    throw err;
  }
}, { signedInOperator: { action: 'change a shared document\'s registration' } });

// POST /api/shared-docs/:id/notify
route('POST', '/api/shared-docs/:id/notify', async (req, res, params) => {
  const access = sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.WRITE);
  if (!access) return;
  try {
    const doc = store.sharedDocs.get(params.id);
    if (!doc || !sharedDocsAccess.canWriteGroup(access, doc.groupId)) {
      return errorResponse(res, 404, `Shared document "${params.id}" not found`, 'NOT_FOUND');
    }

    // The notify caller is never made the author: new bytes are an `unknown`
    // revision, which the delivery rule sends to subscribers only. Unchanged
    // bytes are a duplicate and notify nobody: direct mail is the nudge path.
    // A revision that cannot be recorded notifies nobody. That is reported the
    // way this route has always reported a delivery failure: in `errors`, with
    // both counts present and zero.
    /**
     * Answer a notify whose revision was not recorded: nothing was sent.
     * @param {string} why - Why it was not recorded
     * @returns {void}
     */
    const notRecorded = (why) => {
      log.warn('Shared doc revision not recorded: nobody was notified', { docId: params.id, source: 'notify', error: why });
      jsonResponse(res, 200, {
        success: true, notifiedCount: 0, coalescedCount: 0,
        errors: [`The revision was not recorded, so nobody was notified: ${why}`]
      });
    };
    let observed;
    try {
      observed = await sharedDocRecord.observe(params.id, { source: 'notify' });
    } catch (err) {
      if (err.code !== 'UNREADABLE') throw err;
      return notRecorded(err.message);
    }
    if (!observed) return notRecorded('the document was re-registered or removed while its file was read');
    // The counts are THIS call's sends: another caller's sends of the same
    // revision are its own. `coalescedCount` is reported so a zero
    // `notifiedCount` is never mistaken for a failed notify.
    const { notified, coalesced, errors } = await observed.delivery;
    jsonResponse(res, 200, {
      success: true,
      notifiedCount: notified,
      coalescedCount: coalesced,
      errors: errors.length > 0 ? errors : undefined,
      seq: observed.revision.seq,
      duplicate: observed.duplicate
    });
  } catch (err) {
    log.error('Failed to notify shared-doc update', { error: err.stack });
    errorResponse(res, 500, err.message, 'SERVER_ERROR');
  }
});

// DELETE /api/shared-docs/:id
route('DELETE', '/api/shared-docs/:id', (req, res, params) => {
  if (!sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.OPERATOR)) return;
  try {
    store.sharedDocs.delete(params.id);
    closeSharedDocWatcher(params.id);
    jsonResponse(res, 200, { ok: true, id: params.id });
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return errorResponse(res, 404, err.message, 'NOT_FOUND');
    }
    throw err;
  }
});

// ── Shared Document Revisions (#2389) ──

/** @type {RegExp} A lowercase hex sha256. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** @type {number} Body cap of the attest route: two digests and a flag. */
const ATTEST_BODY_LIMIT_BYTES = 1024;

/**
 * Whether a project caller holds a doc's lock right now: present, unexpired,
 * taken by the caller's own verified session and project, and (when
 * `lockedAt` is given) the same acquisition the caller started with. A
 * member's lock records its verified session, but an operator's lock records
 * whatever session id the operator names, so the comparison is with the
 * session the launch binding verified, never with the body.
 * @param {string} docId - Shared doc id
 * @param {{sessionId: number}} access - A project caller
 * @param {string} projectName - The caller's project name
 * @param {string} [lockedAt] - The acquisition the attestation began under
 * @returns {{status: number, code: string, message: string}|null} The refusal, or null.
 */
function attestLockRefusal(docId, access, projectName, lockedAt) {
  const lock = store.documentLocks.check(docId);
  const refuse = (why) => ({ status: 409, code: 'NOT_LOCK_HOLDER', message: `Attestation needs this session to hold the document's lock: ${why}` });
  if (!lock) return refuse('the document is not locked');
  if (lock.expiresAt && new Date(lock.expiresAt) <= new Date()) return refuse('the lock has expired');
  if (Number(lock.lockedBySession) !== access.sessionId || lock.lockedByProject !== projectName) {
    return refuse('the lock is held by another session');
  }
  if (lockedAt !== undefined && lock.lockedAt !== lockedAt) return refuse('the lock changed while the file was read');
  return null;
}

// POST /api/shared-docs/:id/attest
//
// `{"base": true}` is a writer's base capture: observe the file into the
// record and answer the digest to save. `{"baseSha256", "sha256"}` attests
// that the newest revision is this session's edit of that base. Attested
// authorship is authenticated attestation by a lock holder in a
// cooperative-writer model, not proof of who wrote the bytes.
route('POST', '/api/shared-docs/:id/attest', async (req, res, params, body) => {
  const access = sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.WRITE);
  if (!access) return;
  const doc = store.sharedDocs.get(params.id);
  if (!doc || !sharedDocsAccess.canWriteGroup(access, doc.groupId)) {
    return errorResponse(res, 404, `Shared document "${params.id}" not found`, 'NOT_FOUND');
  }
  // An attestation binds a verified session and its project; the operator and
  // the Project Master have neither.
  if (access.kind !== sharedDocsAccess.KINDS.PROJECT) {
    return errorResponse(res, 403, 'Only a bound project session can capture a base or attest a revision', 'PROJECT_ONLY');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse(res, 400, 'Request body must be a JSON object', 'BAD_REQUEST');
  }
  /**
   * Re-authorize the caller after the file read, against the registration as
   * it stands then: the binding and the group access may each have changed
   * while the read was in flight.
   * @param {{groupId: string}} current - The doc as registered after the read
   * @returns {{status: number, code: string, message: string}|null} The refusal, or null.
   */
  const reauthorize = (current) => {
    const now = sharedDocsAccess.resolveAccess(req);
    if (now.kind !== sharedDocsAccess.KINDS.PROJECT || now.sessionId !== access.sessionId
      || now.projectId !== access.projectId) {
      return { status: 403, code: 'LAUNCH_BINDING_INVALID', message: 'The caller\'s launch binding changed during the read' };
    }
    if (!sharedDocsAccess.canWriteGroup(now, current.groupId)) {
      return { status: 404, code: 'NOT_FOUND', message: `Shared document "${params.id}" not found` };
    }
    return null;
  };
  try {
    if (body.base === true) {
      const base = await sharedDocRecord.captureBase(doc.id, { recheck: reauthorize });
      if (base.code) return errorResponse(res, base.status, base.message, base.code);
      return jsonResponse(res, 200, { docId: doc.id, base: true, seq: base.seq, sha256: base.sha256 });
    }
    if (!SHA256_HEX.test(body.baseSha256 || '') || !SHA256_HEX.test(body.sha256 || '')) {
      return errorResponse(res, 400, 'baseSha256 and sha256 must each be a lowercase hex sha256, or send {"base": true}', 'BAD_REQUEST');
    }
    const project = store.projects.get(access.projectId);
    const projectName = project ? project.name : null;
    const first = attestLockRefusal(doc.id, access, projectName);
    if (first) return errorResponse(res, first.status, first.message, first.code);
    const lockedAt = store.documentLocks.check(doc.id).lockedAt;
    const outcome = await sharedDocRecord.attest(doc.id, {
      baseSha256: body.baseSha256,
      sha256: body.sha256,
      projectId: access.projectId,
      sessionId: access.sessionId,
      // Re-read after the file read: the binding, the group access and the
      // lock may each have changed while it was in flight.
      recheck: (current) => reauthorize(current) || attestLockRefusal(current.id, access, projectName, lockedAt)
    });
    if (outcome.code) return errorResponse(res, outcome.status, outcome.message, outcome.code);
    jsonResponse(res, 200, { docId: doc.id, attested: true, already: outcome.already, revision: outcome.revision });
  } catch (err) {
    if (err.code === 'UNREADABLE') return errorResponse(res, 409, err.message, 'UNREADABLE');
    log.error('Shared-doc attestation failed', { docId: doc.id, error: err.stack });
    errorResponse(res, 500, err.message, 'SERVER_ERROR');
  }
}, { maxBodySize: ATTEST_BODY_LIMIT_BYTES });

// GET /api/shared-docs/:id/events
//
// The doc's recorded revisions after `since` (a seq), oldest first, with the
// newest revision, the oldest one retained, and `gap` when revisions after
// `since` were pruned. `shadowWouldSelect` is a shadow: nobody was notified
// by it.
route('GET', '/api/shared-docs/:id/events', (req, res, params) => {
  const access = sharedDocsCaller(req, res);
  if (!access) return;
  const doc = store.sharedDocs.get(params.id);
  if (!doc || !sharedDocsAccess.canSeeGroup(access, doc.groupId)) {
    return errorResponse(res, 404, `Shared document "${params.id}" not found`, 'NOT_FOUND');
  }
  const query = parseQuery(reqUrl(req).search);
  const since = query.since === undefined ? 0 : Number(query.since);
  const limit = query.limit === undefined ? 100 : Number(query.limit);
  if (!Number.isInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
    return errorResponse(res, 400, 'since must be a non-negative integer and limit an integer from 1 to 500', 'BAD_REQUEST');
  }
  jsonResponse(res, 200, { docId: doc.id, ...store.sharedDocEvents.list(doc.id, { sinceSeq: since, limit }) });
});

// ── Shared Document Notice Settings (#2389) ──
//
// A project may mute a doc or a group (never told by the delivery rule), or
// subscribe to one (told of every change, whoever made it); `default` clears
// the setting. A doc-scope setting overrides a group-scope one. A project may
// set only its own, for a doc or group it belongs to; the operator may set
// any member's. Any member may read every member's, so a coordinator can see
// that a peer is muted. Muting touches nothing but these notices: direct
// mail, exchange replies, HOLD/STOP and urgent messages are not routed here.

/**
 * Every current member's notice setting for a group, or for one doc in it.
 * @param {{id: string}} group - The group
 * @param {{id: string, groupId: string}|null} doc - The doc, or null for the group scope
 * @returns {Array<{projectId: number, name: (string|null), doc: (string|null), group: (string|null), effective: (string|null)}>}
 */
function noticeSettingsView(group, doc) {
  // The same resolution the delivery rule routes on, so what is shown is what applies.
  const settings = sharedDocRecord.memberSettings(group.id, doc ? doc.id : null);
  return [...settings].map(([projectId, s]) => {
    const project = store.projects.get(projectId);
    return {
      projectId,
      name: project ? project.name : null,
      doc: doc ? s.doc : undefined,
      group: s.group,
      effective: s.effective
    };
  });
}

/**
 * Set one member's notice setting at a group or doc scope, answering the
 * request. The caller is already resolved and may write the group.
 * @param {object} res - Response
 * @param {object} access - The resolved caller
 * @param {{group: {id: string}, doc: ({id: string, groupId: string}|null)}} scope - Where
 * @param {*} body - `{setting, projectId?}`
 * @returns {void}
 */
function putNoticeSetting(res, access, scope, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse(res, 400, 'Request body must be a JSON object', 'BAD_REQUEST');
  }
  const setting = body.setting;
  const allowed = [...store.SHARED_DOC_NOTICE_SETTINGS, 'default'];
  if (!allowed.includes(setting)) {
    return errorResponse(res, 400, `setting must be one of ${allowed.join(', ')}`, 'BAD_REQUEST');
  }
  let projectId = access.projectId;
  if (body.projectId !== undefined) {
    projectId = Number(body.projectId);
    if (!Number.isInteger(projectId)) return errorResponse(res, 400, 'projectId must be an integer', 'BAD_REQUEST');
  }
  if (projectId == null) return errorResponse(res, 400, 'projectId is required for the operator', 'BAD_REQUEST');
  if (!sharedDocsAccess.canChangeProject(access, projectId)) {
    return errorResponse(res, 403, 'A project may change only its own notice settings', 'NOT_OWN_PROJECT');
  }
  if (!store.projectGroups.listMembers(scope.group.id).includes(projectId)) {
    return errorResponse(res, 404, `Project ${projectId} is not a member of this group`, 'NOT_A_MEMBER');
  }
  const setBy = access.kind === sharedDocsAccess.KINDS.OPERATOR ? 'operator' : `session:${access.sessionId}`;
  const saved = store.sharedDocNoticePrefs.set({
    projectId,
    groupId: scope.doc ? undefined : scope.group.id,
    docId: scope.doc ? scope.doc.id : undefined,
    setting,
    setBy
  });
  const view = noticeSettingsView(scope.group, scope.doc).find((m) => m.projectId === projectId);
  jsonResponse(res, 200, {
    scope: scope.doc ? 'doc' : 'group',
    groupId: scope.group.id,
    docId: scope.doc ? scope.doc.id : undefined,
    projectId,
    setting: saved ? saved.setting : null,
    effective: view ? view.effective : null
  });
}

// GET /api/shared-docs/:id/notices
route('GET', '/api/shared-docs/:id/notices', (req, res, params) => {
  const access = sharedDocsCaller(req, res);
  if (!access) return;
  const doc = store.sharedDocs.get(params.id);
  if (!doc || !sharedDocsAccess.canSeeGroup(access, doc.groupId)) {
    return errorResponse(res, 404, `Shared document "${params.id}" not found`, 'NOT_FOUND');
  }
  const group = store.projectGroups.get(doc.groupId);
  jsonResponse(res, 200, { scope: 'doc', docId: doc.id, groupId: doc.groupId, members: noticeSettingsView(group, doc) });
});

// POST /api/shared-docs/:id/notices
route('POST', '/api/shared-docs/:id/notices', (req, res, params, body) => {
  const access = sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.WRITE);
  if (!access) return;
  const doc = store.sharedDocs.get(params.id);
  if (!doc || !sharedDocsAccess.canWriteGroup(access, doc.groupId)) {
    return errorResponse(res, 404, `Shared document "${params.id}" not found`, 'NOT_FOUND');
  }
  putNoticeSetting(res, access, { group: store.projectGroups.get(doc.groupId), doc }, body);
});

// GET /api/groups/:id/notices
route('GET', '/api/groups/:id/notices', (req, res, params) => {
  const access = sharedDocsCaller(req, res);
  if (!access) return;
  const group = store.projectGroups.get(params.id);
  if (!group || !sharedDocsAccess.canSeeGroup(access, group.id)) {
    return errorResponse(res, 404, `Group "${params.id}" not found`, 'NOT_FOUND');
  }
  jsonResponse(res, 200, { scope: 'group', groupId: group.id, members: noticeSettingsView(group, null) });
});

// POST /api/groups/:id/notices
route('POST', '/api/groups/:id/notices', (req, res, params, body) => {
  const access = sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.WRITE);
  if (!access) return;
  const group = store.projectGroups.get(params.id);
  if (!group || !sharedDocsAccess.canWriteGroup(access, group.id)) {
    return errorResponse(res, 404, `Group "${params.id}" not found`, 'NOT_FOUND');
  }
  putNoticeSetting(res, access, { group, doc: null }, body);
});

// ── Document Locks API ──

/** @type {number} Shortest lock, in minutes, the lock route grants. */
const LOCK_TTL_MIN_MINUTES = 1;

/**
 * @type {number} Longest lock, in minutes, the lock route grants. A lock cannot
 * be renewed (acquiring one already held is a conflict), so the ceiling sits
 * well above the 30-minute default to leave room for a long edit.
 */
const LOCK_TTL_MAX_MINUTES = 120;

/**
 * Whether a lock request's `ttlMinutes` is out of range. Omitted means the
 * store's default; anything present must be a whole number of minutes within
 * the route's bounds, never coerced. The store itself still accepts any ttl,
 * so a test can seed an expired lock directly.
 * @param {*} ttlMinutes - The body's ttlMinutes, as sent
 * @returns {boolean} True when the request must be refused.
 */
function lockTtlRefusal(ttlMinutes) {
  if (ttlMinutes === undefined) return false;
  return !Number.isInteger(ttlMinutes) || ttlMinutes < LOCK_TTL_MIN_MINUTES || ttlMinutes > LOCK_TTL_MAX_MINUTES;
}

// POST /api/shared-docs/:id/lock
route('POST', '/api/shared-docs/:id/lock', (req, res, params, body) => {
  const access = sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.WRITE);
  if (!access) return;
  const doc = store.sharedDocs.get(params.id);
  if (!doc || !sharedDocsAccess.canWriteGroup(access, doc.groupId)) {
    return errorResponse(res, 404, `Shared document "${params.id}" not found`, 'NOT_FOUND');
  }
  if (!body || !body.sessionId || !body.projectName) {
    return errorResponse(res, 400, 'sessionId and projectName are required', 'BAD_REQUEST');
  }
  if (lockTtlRefusal(body.ttlMinutes)) {
    return errorResponse(res, 400,
      `ttlMinutes must be a whole number of minutes from ${LOCK_TTL_MIN_MINUTES} to ${LOCK_TTL_MAX_MINUTES}`, 'BAD_REQUEST');
  }
  let sessionId = body.sessionId;
  let projectName = body.projectName;
  if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
    // A member's body names a claim, checked like x-tangleclaw-project-id is
    // checked against the launch: a lock in another session's or project's
    // name is refused, never quietly rebound, so the caller learns its claim
    // was wrong instead of holding a lock it did not ask for.
    const project = store.projects.get(access.projectId);
    const verifiedName = project ? project.name : null;
    if (Number(body.sessionId) !== access.sessionId || verifiedName === null || body.projectName !== verifiedName) {
      return errorResponse(res, 403,
        'The lock is taken in the caller\'s own name: sessionId and projectName must be the session and project this launch verified',
        'LOCK_CALLER_MISMATCH');
    }
    sessionId = access.sessionId;
    projectName = verifiedName;
  }
  try {
    const lock = store.documentLocks.acquire(params.id, sessionId, projectName, body.ttlMinutes);
    jsonResponse(res, 200, lock);
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return errorResponse(res, 404, err.message, 'NOT_FOUND');
    }
    if (err.code === 'LOCK_CONFLICT') {
      return errorResponse(res, 409, err.message, 'LOCK_CONFLICT');
    }
    throw err;
  }
});

// GET /api/shared-docs/:id/lock
route('GET', '/api/shared-docs/:id/lock', (req, res, params) => {
  const access = sharedDocsCaller(req, res);
  if (!access) return;
  const doc = store.sharedDocs.get(params.id);
  if (!doc || !sharedDocsAccess.canSeeGroup(access, doc.groupId)) {
    return errorResponse(res, 404, `Shared document "${params.id}" not found`, 'NOT_FOUND');
  }
  const lock = store.documentLocks.check(params.id);
  jsonResponse(res, 200, { locked: !!lock, lock: lock || null });
});

// DELETE /api/shared-docs/:id/lock
route('DELETE', '/api/shared-docs/:id/lock', (req, res, params) => {
  const access = sharedDocsCaller(req, res, sharedDocsAccess.NEEDS.WRITE);
  if (!access) return;
  const doc = store.sharedDocs.get(params.id);
  if (!doc || !sharedDocsAccess.canWriteGroup(access, doc.groupId)) {
    return errorResponse(res, 404, `Shared document "${params.id}" not found`, 'NOT_FOUND');
  }
  if (access.kind === sharedDocsAccess.KINDS.OPERATOR) {
    store.documentLocks.release(params.id);
    return jsonResponse(res, 200, { ok: true, id: params.id });
  }
  // A member session may release only a lock it holds, or one that has
  // expired. A member's lock records its verified session, but an operator's
  // lock records whatever session id the operator names, so the comparison is
  // with the session the launch binding verified, never with anything this
  // request says about itself.
  const { released, holder } = store.documentLocks.releaseHeld(params.id, access.sessionId);
  if (!released && holder) {
    log.warn('Refused shared-doc lock release by a session that does not hold it', {
      docId: params.id,
      holderSession: holder.lockedBySession,
      holderProject: holder.lockedByProject,
      callerSession: access.sessionId
    });
    return errorResponse(res, 409,
      `Document is locked by ${holder.lockedByProject} (session ${holder.lockedBySession}); only that session or the operator can release it`,
      'NOT_LOCK_HOLDER',
      { holder: { sessionId: holder.lockedBySession, project: holder.lockedByProject, lockedAt: holder.lockedAt, expiresAt: holder.expiresAt } });
  }
  jsonResponse(res, 200, { ok: true, id: params.id });
});

// The OpenClaw routes are registered from their own module, at the position
// they held; nothing the handlers use still lives here.
openclawRoutes.register();

// ── Terminal Proxy ──

/**
 * Proxy an HTTP request to the ttyd backend.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} pathname
 */
function proxyToTtyd(req, res, pathname) {
  const config = store.config.load();
  const target = caddy.ttydConnectTarget(config);
  const targetPath = pathname.replace(/^\/terminal/, '') || '/';

  // In caddy mode ttyd is on a Unix socket (`socketPath`); otherwise a TCP port.
  // http.request accepts either `socketPath` or `hostname`+`port`.
  const reqOptions = {
    path: targetPath + (req.url.includes('?') ? '?' + req.url.split('?')[1] : ''),
    method: req.method,
    // TangleClaw's own session cookie is stripped before it reaches ttyd
    // (ADR 0016 OQ1). ttyd has no use for it, and `/terminal/*` fronts a
    // `--writable` shell — a credential that travels further than it is needed
    // is the #470 class of bug. Only OUR cookies go; anything else the browser
    // sent is the upstream's business.
    headers: {
      ...authSession.stripOwnCookiesFromHeaders(req.headers),
      host: target.hostHeader
    }
  };
  if (target.socketPath) {
    reqOptions.socketPath = target.socketPath;
  } else {
    reqOptions.hostname = target.host;
    reqOptions.port = target.port;
  }

  const proxyReq = http.request(reqOptions, (proxyRes) => {
    relayResponse(proxyRes, res, {
      status: proxyRes.statusCode,
      headers: proxyRes.headers,
      message: 'Terminal service unavailable',
      onCut: (reason) => log.warn('ttyd answer cut off', { reason })
    });
  });

  watchUpstream(proxyReq, res, (err) => {
    log.warn('ttyd proxy error', { error: err.message });
    errorResponse(res, 502, 'Terminal service unavailable', 'BAD_GATEWAY');
  });

  req.pipe(proxyReq);
}

/**
 * Does a WebSocket handshake's `Origin` name the same host we are serving?
 *
 * Compared by HOST, not by full origin string: the dashboard is reached over
 * https through Caddy on one port and over http directly on another, and both
 * are legitimately the same machine — a strict origin match would break the
 * terminal on the install this release makes default. An unparseable Origin is
 * refused rather than waved through.
 *
 * @param {string} origin - The `Origin` header.
 * @param {string|undefined} host - The `Host` header.
 * @returns {boolean}
 */
function _isSameOriginUpgrade(origin, host) {
  let originHost;
  let targetHost;
  try {
    originHost = new URL(origin).hostname;
    // Parsed, never split on ':'. An IPv6 literal Host is bracketed
    // (`[fd7a:115c::1]:3102`), so splitting yields `'['` while the Origin side
    // yields the full `[fd7a:115c::1]` — they can never match, and every
    // terminal socket gets destroyed for an operator whose dashboard is on an
    // IPv6 address. Tailscale assigns every node an `fd7a:115c::/48` address,
    // so that is a normal way to reach this product, not an edge case. The
    // dashboard would load and the terminal would silently never connect.
    targetHost = new URL(`http://${host || 'localhost'}`).hostname;
  } catch {
    return false;
  }
  return originHost === targetHost;
}

// What a refused upgrade is answered with. A status line rather than a bare
// socket close, so a client that is merely signed out — a dashboard left open
// past its session — can be told apart from one refused for being cross-site,
// which the two guards ahead of the session check still close silently.
// Nothing about the request or the session is echoed.
const UPGRADE_UNAUTHORIZED_RESPONSE =
  'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

// What a view-only session's upgrade is answered with: it is known, and may not.
const UPGRADE_VIEW_ONLY_RESPONSE =
  'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

/**
 * Whether a request carries the markers only a browser sends.
 *
 * One definition for every guard that asks. A browser cannot suppress
 * `Sec-Fetch-Site` from script and always sends `Origin` on a WebSocket
 * handshake, so a page cannot disguise itself as the CLI; `curl`, scripts and
 * the agent-facing API send neither. The three request-shape guards in
 * `handleRequest` and the machine-client carve-out both read this, so a change
 * to what counts as a browser cannot reach one and miss the other.
 *
 * @param {http.IncomingMessage} req
 * @returns {boolean}
 */
function _looksLikeBrowser(req) {
  return req.headers['sec-fetch-site'] !== undefined || req.headers.origin !== undefined;
}

/**
 * Who is asking, as TangleClaw's session gate needs to know it — resolved ONCE,
 * here, for both transports.
 *
 * `handleRequest`'s gate and `handleUpgrade`'s gate both call this, and neither
 * assembles these inputs itself. That is the point of it existing: the verdicts
 * differ (`authGate.evaluate` for HTTP, `authGate.evaluateUpgrade` for a
 * handshake), but the facts they judge — the session token, the session it
 * resolves to, whether the request is browser-shaped, whether it is the fleet —
 * must be the same facts, or an edit to one gate's inputs that misses the
 * other's lets a signed-out request through the transport nobody re-read.
 *
 * A session lookup that THROWS is treated as no session. That is the fail-closed
 * direction, and it is safe to choose here because this is only called once the
 * gate is known to be armed, where no session means a challenge or a refusal
 * that still leaves `/login` reachable — the operator is not locked out by it.
 * Guarded because `resolve` runs two prepared statements and can delete a row, so
 * a store fault (SQLITE_BUSY against a concurrent `reset-admin.js`, a disk error,
 * a closed handle) would otherwise throw out of a request handler that has no
 * catch above it, and the response would never be written.
 *
 * @param {http.IncomingMessage} req
 * @param {import('net').Socket|undefined} socket - The connection; `req.socket` when absent
 * @param {string} pathname - For the log line only
 * @returns {{ sessionToken: string|null, session: object|null, machineClient: boolean }}
 */
function _gateIdentity(req, socket, pathname) {
  const sessionToken = authSession.tokenFromRequest(req);
  let session = null;
  if (sessionToken) {
    try {
      session = store.authSessions.resolve(sessionToken);
    } catch (err) {
      log.error('Session lookup failed — treating the request as unauthenticated', {
        method: req.method, path: logPath(pathname), error: err.message
      });
      session = null;
    }
  }
  const browserShaped = _looksLikeBrowser(req);
  const conn = socket || req.socket;
  // #1973 — the opt-in fifth condition (Ruling A491-W1D-R2): while the
  // operator has turned `machineClientRequiresServiceToken` on, the loopback
  // carve-out additionally requires a valid AUTH-4 service token on THIS
  // request. `_gateConfig()`, not a fresh `store.config.load()`: this runs on
  // every request, and that cache is keyed on the file's own mtime/size.
  // `serviceToken.validateRequest` answers `{ok: true}` when ITS OWN gate
  // (`serviceTokenEnabled`) is off, which is not proof of a real token — only
  // `gate.ok && config.serviceTokenEnabled` together are, the same condition
  // the AUTH-4 M2M surface gate below already uses for the same reason.
  // Guarded the same way the session lookup above is: `resolveGateState`
  // already decided the gate is active despite whatever this read finds (a
  // corrupt or missing config.json fails the gate CLOSED there, not here),
  // and this function has no catch above it either — a throw must not be
  // how that failure reaches the caller a second time.
  let requireServiceToken = false;
  let serviceTokenValid = false;
  try {
    const config = _gateConfig();
    requireServiceToken = config.machineClientRequiresServiceToken === true;
    if (requireServiceToken) {
      const gate = serviceToken.validateRequest(req.headers, config);
      serviceTokenValid = gate.ok === true && config.serviceTokenEnabled === true;
    }
  } catch (err) {
    // Fail toward the LAST KNOWN REQUIREMENT, not toward a blanket "always
    // require a token now" — the two are different claims. An install that
    // never opted in (no entry yet, or the cached config read `false`) must
    // stay on the pre-#1973 default when its config goes unreadable: that
    // default is what the ENTIRE existing fleet (`bin/tc`, hooks, PortHub,
    // the switchboard, and every mutating route's OWN launch-binding floor,
    // which independently refuses an unbound caller regardless of this
    // carve-out) already depends on, and unconditionally requiring a token
    // here regressed a real, unrelated scenario: an unidentified
    // machine-shaped caller on an UNREADABLE gate used to reach the route
    // and get refused there (403 LAUNCH_BINDING_REQUIRED) — informative,
    // existing behavior — and instead got the login gate's OWN 401
    // challenge first, which is both wrong for a non-browser caller and a
    // behavior change nobody but an opted-in install asked for
    // (`test/launch-recovery-clear.test.js`, caught by CI, not locally).
    //
    // An install that WAS opted in (the cache's last good read said so)
    // keeps requiring one — PRR-A's actual scenario: the carve-out must not
    // silently reopen just because config broke AFTER the operator turned
    // this on. `serviceTokenValid` stays false either way: nothing here can
    // validate a presented token against a config that cannot be read.
    requireServiceToken = Boolean(_gateConfigCache && _gateConfigCache.value
      && _gateConfigCache.value.machineClientRequiresServiceToken === true);
    serviceTokenValid = false;
    log.error('Config read failed while resolving machine-client identity — using the last known requirement for the #1973 carve-out', {
      method: req.method, path: logPath(pathname), error: err.message, requireServiceToken
    });
  }
  const machineClient = authGate.isMachineClient({
    // `isLoopbackRemote` is `lib/admin-credential.js`'s, reused because
    // `POST /api/auth/credential` already authorises on exactly this predicate.
    loopback: adminCredential.isLoopbackRemote(conn && conn.remoteAddress),
    // The header's PRESENCE, whatever its value: Caddy always sets it on a
    // forwarded request, so even an empty one is not evidence of a local
    // process. See `authGate.isMachineClient` condition 2.
    proxied: authIdentity.cameThroughProxy(req.headers),
    browserShaped,
    hasSessionCookie: sessionToken !== null,
    requireServiceToken,
    serviceTokenValid
  });
  return { sessionToken, session, machineClient };
}

/**
 * Percent-decode one path segment of an upgrade target, or `null` when it is
 * not valid percent-encoding (`%E0`). `requestBoundary.readTarget` has refused
 * such an address already; the callers treat `null` as "no such connection",
 * which closes the socket.
 *
 * @param {string} segment - Raw path segment
 * @returns {string|null}
 */
function _decodeUpgradeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Delete an inbound `X-Auth-User` header from a request, and log that it was.
 *
 * A header that came through a reverse proxy is almost certainly Caddy's own
 * `header_up` line on a Caddyfile that still carries the `basic_auth` gate — so
 * it is logged at debug, once per request, rather than filling the log for the
 * whole cutover window. One that did NOT come through a proxy cannot be Caddy's:
 * it is a caller claiming an identity, and it is logged at warn.
 *
 * @param {http.IncomingMessage} req
 * @param {string} where - The path, for the log line only
 * @returns {void}
 */
function _refuseInboundIdentity(req, where) {
  const refused = authIdentity.refuseInboundIdentity(req.headers);
  if (!refused.present) return;
  if (refused.proxied) {
    log.debug('Dropped an X-Auth-User header forwarded by a proxy; identity comes from the session', { path: logPath(where) });
  } else {
    log.warn('Refused an X-Auth-User header that did not come through a proxy — identity comes from the session', {
      path: logPath(where)
    });
  }
}

// Cloudflare's own edge-attribution headers (#254 Issue B) — distinct from
// `_isClientAttributionHeader` in lib/routes/openclaw.js (#1512), which
// already strips `forwarded`/`x-real-ip`/`x-forwarded-*` from every
// OpenClaw proxy request UNCONDITIONALLY, because OpenClaw 2026.9.x
// actively REFUSES (`403 proxy_attribution_required`) any request arriving
// over the loopback SSH tunnel that carries ANY client-attribution header
// at all — genuine or not. These six are never touched by that filter, so
// whatever sits in front of this server (a local Caddy/cloudflared
// sidecar) can leave a STALE Cloudflare edge IP on a request that
// genuinely arrived over Tailscale or LAN, reaching OpenClaw's gateway as
// the pairing record's `remoteIp` with no TangleClaw-side filtering today.
//
// I-Gate Round 1 Finding 2 (#5799591957), Ruling A505-R4.5: the FIRST
// version of this fix stripped these headers only when the connection's
// OWN remote address looked private/Tailscale — reasoning that a genuinely
// Cloudflare-fronted request should keep its real headers. Two things make
// that conditional wrong here: (1) behind local Caddy, `req.socket
// .remoteAddress` reads as LOOPBACK for BOTH Tailscale-direct and
// Cloudflare-tunnel ingress, so the condition cannot actually distinguish
// them; (2) `_openclawProxyHeaders`/`_openclawWsRequestLines` in the
// EXCLUDED `lib/routes/openclaw.js` already strip `x-forwarded-*`/
// `x-real-ip`/`forwarded` unconditionally regardless of what reaches them,
// so "forward the real IP instead" is not an available fix from this file
// at all — matching that same unconditional policy for the Cloudflare
// names too is the only consistent answer: OpenClaw never gets ANY
// attribution header over this tunnel, stale or genuine.
const OPENCLAW_DIRECT_CF_HEADERS = Object.freeze([
  'cf-connecting-ip', 'true-client-ip', 'cf-ray', 'cf-ipcountry', 'cf-visitor', 'cdn-loop'
]);

/**
 * Strip Cloudflare edge-attribution headers from an inbound
 * `/openclaw-direct/` request before it reaches OpenClaw's gateway (#254
 * Issue B) — UNCONDITIONALLY, matching `_isClientAttributionHeader`'s own
 * unconditional strip of `forwarded`/`x-real-ip`/`x-forwarded-*` for the
 * identical reason (#1512): OpenClaw 2026.9.x refuses ANY attribution
 * header reaching it over the loopback SSH tunnel, so none of these six
 * may ever reach it either, genuine Cloudflare traffic included.
 * @param {object} headers - The inbound request's headers; never mutated.
 * @returns {object} A new headers object — the same reference when nothing needed stripping.
 */
function _sanitizeOpenclawDirectHeaders(headers) {
  if (!headers) return headers;
  let out = headers;
  let copied = false;
  for (const key of Object.keys(headers)) {
    if (OPENCLAW_DIRECT_CF_HEADERS.includes(key.toLowerCase())) {
      if (!copied) { out = { ...headers }; copied = true; }
      delete out[key];
    }
  }
  return out;
}

/**
 * Handle a WebSocket upgrade: the terminal proxy and both OpenClaw proxies.
 *
 * Three checks run before any branch dispatches, in this order — cross-site
 * Origin, served Host (#864), then TangleClaw's session gate (#1419) — so every
 * prefix is covered by position rather than by a check repeated per branch.
 *
 * @param {http.IncomingMessage} req
 * @param {import('net').Socket} socket
 * @param {Buffer} head
 */
function handleUpgrade(req, socket, head) {
  // This is the server's 'upgrade' listener: a failure that left it would reach
  // the process-level logger and leave the client's socket open. An address
  // that cannot be read names no target this server could answer, so that
  // socket is closed too.
  serverPauses.during('a WebSocket upgrade', () => {
    try {
      _dispatchUpgrade(req, socket, head, requestBoundary.readTarget(req));
    } catch (err) { // prawduct:allow prawduct/broad-except -- the outer edge of every upgrade: nothing above this closes the socket, so every failure must close it here
      boundary.close(socket, err);
    }
  });
}

/**
 * Wrap a step that runs after `handleUpgrade` has returned, so that a failure
 * in it closes the client's socket as well.
 * @param {import('net').Socket} socket - The client's socket
 * @param {() => void} step
 * @returns {() => void}
 */
function _laterInUpgrade(socket, step) {
  return () => {
    try {
      step();
    } catch (err) { // prawduct:allow prawduct/broad-except -- the same edge, for a step the outer catch has already returned from
      boundary.close(socket, err);
    }
  };
}

/**
 * Judge one upgrade and connect it to the program it asks for.
 * @param {http.IncomingMessage} req
 * @param {import('net').Socket} socket
 * @param {Buffer} head
 * @param {URL} urlObj - The address, as `requestBoundary.readTarget` read it
 * @returns {void}
 */
function _dispatchUpgrade(req, socket, head, urlObj) {
  serverPauses.rename(`${_addressKind(urlObj.pathname)} (WebSocket)`);
  // Deleted before any guard or branch, as on the HTTP path — the upgrade
  // proxies copy request headers to ttyd and the gateway, so a header left here
  // would also travel upstream.
  _refuseInboundIdentity(req, urlObj.pathname);

  // A view-only session opens no socket: every socket here is a way to type.
  // Judged before the gate, for the reason `handleRequest` gives (#3836).
  if (viewSession.isViewRequest(req)) {
    const { action } = _judgeViewRequest(req, 'GET').verdict;
    log.info('Refused a WebSocket upgrade from a view-only session', { live: action === 'allow' });
    socket.on('error', () => socket.destroy());
    socket.end(action === 'allow' ? UPGRADE_VIEW_ONLY_RESPONSE : UPGRADE_UNAUTHORIZED_RESPONSE, () => socket.destroy());
    return;
  }

  // The cross-site guard comes first, and it is the sharper half of this path.
  //
  // WebSockets are NOT subject to the same-origin policy: any page can open one
  // to any host, no preflight, no CORS. So the reasoning that protects the HTTP
  // routes — loopback means it came through Caddy — fails harder here, because a
  // page the operator merely visits can connect straight to the ungated
  // 127.0.0.1:<serverPort> listener and then read AND write on the socket, which
  // a cross-site form post cannot do. `/terminal/*` proxies to a `--writable`
  // ttyd, so that is a shell; the OpenClaw branches attach the operator's
  // gateway token.
  //
  // Browsers always send `Origin` on a WebSocket handshake and it cannot be
  // forged from script, so this is the check that exists for exactly this case.
  // Non-browser clients (the OpenClaw CLI, scripts) omit it and pass THIS guard —
  // they are not a cross-site vector — the same contract as the HTTP guard.
  // Passing it is not being let in: the session gate below still decides.
  const origin = req.headers.origin;
  if (origin && !_isSameOriginUpgrade(origin, req.headers.host)) {
    log.warn('Refused cross-origin WebSocket upgrade', { path: logPath(urlObj.pathname), origin });
    socket.destroy();
    return;
  }

  // #864 — the check above only proves Origin and Host AGREE, which they do
  // under DNS rebinding: both read `evil.example`, and the handshake proceeds
  // to a `--writable` ttyd. Requiring the name to be one this install serves is
  // what makes them agree on something true.
  //
  // Gated on `origin` for the same reason the check above is: a browser always
  // sends it, a non-browser client (the OpenClaw CLI, scripts) does not and is
  // not a cross-site vector. Without that gate this would refuse every
  // headless consumer that reaches the socket by an address the allowlist has
  // no way to know about.
  if (origin) {
    const wsCfg = _loadConfigOrNull();
    const wsAllowlist = wsCfg ? _servedHostsOrEmpty(wsCfg) : new Set();
    // No setup carve-out here on purpose: the wizard completes over HTTP, and
    // nothing in first run opens a terminal socket. An exemption would be dead
    // code guarding the route with the worst payoff — `/terminal/*` proxies to
    // a `--writable` ttyd.
    if (!_hostIsAllowed(req.headers.host, wsAllowlist)) {
      log.warn('Refused WebSocket upgrade for an unserved Host', {
        path: logPath(urlObj.pathname), origin, host: req.headers.host
      });
      socket.destroy();
      return;
    }
  }

  // ── TangleClaw's own front door, on the upgrade path (#1419) ──
  //
  // AFTER the two guards above, which refuse a handshake for what it IS before
  // any question of who is asking — and which must keep refusing a cross-site or
  // rebound handshake even when the browser holds a valid session, because the
  // cookie rides that attack too.
  //
  // BEFORE every branch, because an upgrade must be authenticated before the
  // socket is established, not after (ADR 0015): past this line a branch opens a
  // connection to ttyd — a `--writable` shell — or to an OpenClaw gateway with
  // the operator's token injected. HTTP's gate cannot stand in for this one;
  // `handleRequest` never sees an upgrade.
  //
  // `/openclaw-direct/*` is gated here like every other path: it is not on
  // `lib/auth-gate.js#GATE_BYPASS_PATHS`, and an upgrade takes no path anyway.
  const upgradeGateState = authGate.resolveGateState(_gateConfig, store.authSessions, _gateIngress,
    () => _gateFallback(socket));
  const upgradeIdentity = authGate.standsDown(upgradeGateState)
    ? null : _gateIdentity(req, socket, urlObj.pathname);
  const upgradeVerdict = authGate.evaluateUpgrade({
    gateState: upgradeGateState,
    session: upgradeIdentity && upgradeIdentity.session,
    machineClient: upgradeIdentity !== null && upgradeIdentity.machineClient
  });
  if (upgradeVerdict.action !== 'allow') {
    // `hadCookie` separates a dashboard left open past its session (a cookie
    // that no longer resolves) from a caller that never signed in, which is the
    // first question an operator with a dead terminal asks. The value is never
    // logged.
    log.info('Unauthenticated WebSocket upgrade refused', {
      path: logPath(urlObj.pathname), hadCookie: upgradeIdentity !== null && upgradeIdentity.sessionToken !== null
    });
    // A raw socket with no 'error' listener turns a client that resets while
    // this is being written into an uncaught exception in the 'upgrade'
    // listener. Attached before the write, and the answer to an error is the
    // destroy the refusal was going to do anyway.
    socket.on('error', () => socket.destroy());
    socket.end(UPGRADE_UNAUTHORIZED_RESPONSE, () => socket.destroy());
    return;
  }

  // OpenClaw direct WebSocket proxy — /openclaw-direct/:connId/*
  if (urlObj.pathname.startsWith('/openclaw-direct/')) {
    const parts = urlObj.pathname.split('/'); // ['', 'openclaw-direct', connId, ...rest]
    if (parts.length >= 3 && parts[2]) {
      const connId = _decodeUpgradeSegment(parts[2]);
      const resolved = connId === null ? null : resolveOpenclawPortDirect(connId);
      if (!resolved) {
        socket.destroy();
        return;
      }
      const subPath = parts.slice(3).join('/');
      const targetUrl = '/' + subPath + (urlObj.search || '');

      const net = require('node:net');
      // #254 Issue B — sanitized, unconditionally, before this connection's
      // own request is built.
      const sanitizedHeaders = _sanitizeOpenclawDirectHeaders(req.headers);
      const proxySocket = net.connect(resolved.localPort, '127.0.0.1', _laterInUpgrade(socket, () => {
        const reqHeaders = _openclawWsRequestLines(
          sanitizedHeaders, targetUrl, resolved.localPort, resolved.conn.gatewayToken
        );

        proxySocket.write(reqHeaders.join('\r\n'));
        if (head.length > 0) {
          proxySocket.write(head);
        }

        proxySocket.pipe(socket);
        socket.pipe(proxySocket);
      }));

      proxySocket.on('error', () => socket.destroy());
      socket.on('error', () => proxySocket.destroy());
      socket.on('close', () => proxySocket.destroy());
      proxySocket.on('close', () => socket.destroy());
      return;
    }
    socket.destroy();
    return;
  }

  // OpenClaw WebSocket proxy — /openclaw/:project/*
  if (urlObj.pathname.startsWith('/openclaw/')) {
    const parts = urlObj.pathname.split('/'); // ['', 'openclaw', project, ...rest]
    if (parts.length >= 3 && parts[2]) {
      const ocProject = _decodeUpgradeSegment(parts[2]);
      const resolved = ocProject === null ? null : resolveOpenclawPort(ocProject);
      if (!resolved) {
        socket.destroy();
        return;
      }
      const subPath = parts.slice(3).join('/');
      const targetUrl = '/' + subPath + (urlObj.search || '');

      const net = require('node:net');
      const proxySocket = net.connect(resolved.localPort, '127.0.0.1', _laterInUpgrade(socket, () => {
        const reqHeaders = _openclawWsRequestLines(
          req.headers, targetUrl, resolved.localPort, resolved.conn.gatewayToken
        );

        proxySocket.write(reqHeaders.join('\r\n'));
        if (head.length > 0) {
          proxySocket.write(head);
        }

        proxySocket.pipe(socket);
        socket.pipe(proxySocket);
      }));

      proxySocket.on('error', () => socket.destroy());
      socket.on('error', () => proxySocket.destroy());
      socket.on('close', () => proxySocket.destroy());
      proxySocket.on('close', () => socket.destroy());
      return;
    }
    socket.destroy();
    return;
  }

  if (urlObj.pathname.startsWith('/raw-terminal/')) {
    const broker = rawBrokers.get(socket.server);
    if (!broker || !rawBrowser(req, upgradeGateState, upgradeIdentity?.session)) return socket.destroy();
    return broker.upgrade(req, socket, head, upgradeIdentity.session);
  }

  if (!urlObj.pathname.startsWith('/terminal')) {
    socket.destroy();
    return;
  }

  // Guarded for a log line of its own: `handleUpgrade` would close the socket
  // as well, but could not say that the config was the cause. A config that
  // cannot be read has no ttyd target to name, so closing is the only honest
  // answer.
  let config;
  try {
    config = store.config.load();
  } catch (err) {
    log.error('Could not read config for a terminal upgrade — closing the socket', {
      error: err.message
    });
    socket.destroy();
    return;
  }
  const target = caddy.ttydConnectTarget(config);
  const targetPath = urlObj.pathname.replace(/^\/terminal/, '') || '/';
  const targetUrl = targetPath + (urlObj.search || '');

  const net = require('node:net');
  // caddy mode → Unix socket; direct mode → TCP host:port. net.connect accepts
  // a socket path (string) or (port, host).
  const onProxyConnect = _laterInUpgrade(socket, () => {
    // Build the upgrade request to forward to ttyd. TangleClaw's own cookies are
    // stripped first (ADR 0016 OQ1), the same rule `proxyToTtyd` applies on
    // HTTP: ttyd has no use for them, and this socket is a shell.
    const reqHeaders = [];
    reqHeaders.push(`GET ${targetUrl} HTTP/1.1`);
    reqHeaders.push(`Host: ${target.hostHeader}`);
    for (const [key, value] of Object.entries(authSession.stripOwnCookiesFromHeaders(req.headers))) {
      if (key.toLowerCase() === 'host') continue;
      reqHeaders.push(`${key}: ${value}`);
    }
    reqHeaders.push('', '');

    proxySocket.write(reqHeaders.join('\r\n'));
    if (head.length > 0) {
      proxySocket.write(head);
    }

    // Pipe data bidirectionally
    proxySocket.pipe(socket);
    socket.pipe(proxySocket);
  });

  const proxySocket = target.socketPath
    ? net.connect(target.socketPath, onProxyConnect)
    : net.connect(target.port, target.host, onProxyConnect);

  // Each socket closes with the other. Tied together before anything below can
  // fail: a failure closes the client's socket, and this takes ttyd's with it.
  proxySocket.on('error', () => {
    socket.destroy();
  });

  socket.on('error', () => {
    proxySocket.destroy();
  });

  socket.on('close', () => {
    proxySocket.destroy();
  });

  proxySocket.on('close', () => {
    socket.destroy();
  });

  // #3332: a terminal socket sitting idle between keystrokes was seen
  // flapping disconnected/reconnected under Nagle-induced latency and a dead
  // peer going undetected until the next write. `setNoDelay` disables Nagle's
  // algorithm (ttyd frames are small and interactive — buffering them for a
  // batch send only adds latency, never saves a meaningful packet), and
  // `setKeepAlive` makes the OS probe an otherwise-silent connection every
  // 15s so a peer that vanished without a close (a sleeping laptop, a killed
  // network link) is noticed instead of sitting open indefinitely. Both calls
  // are safe no-ops on `proxySocket` in caddy mode (a unix-domain socket has
  // no Nagle/keepalive to tune, but Node does not throw for asking), so
  // neither needs its own branch on `target.socketPath` -- but `socket` here
  // is whatever the server's own 'upgrade' listener handed this function,
  // and test/api-auth-session.test.js's own WebSocket-upgrade suite drives
  // handleUpgrade with a plain stream.PassThrough stand-in (never a real
  // net.Socket) for both the client and upstream side, which has neither
  // method at all -- guarded rather than called unconditionally so a mock
  // shaped like only the parts this function actually reads elsewhere does
  // not throw on the two it previously assumed every socket has.
  if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
  if (typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true, 15000);
  if (typeof proxySocket.setNoDelay === 'function') proxySocket.setNoDelay(true);
  if (typeof proxySocket.setKeepAlive === 'function') proxySocket.setKeepAlive(true, 15000);

  // Counts the terminal attach when ttyd accepts the upgrade, and its detach
  // on close, for release-candidate certification's PTY-use target (#1949).
  ptyActivity.trackTerminalConnection(socket, proxySocket);
}

// ── Version Helper ──

let _cachedVersion = null;

/**
 * The version this server reports as its own — what the process loaded, falling
 * back to `version.json` only when startup was never captured.
 * @returns {string}
 */
function _getVersion() {
  // The version this process loaded, when it is known. Reading version.json
  // here instead would answer with the DISK version, and the two diverge for
  // the whole window between a self-update's checkout and the restart that
  // loads it — so `/api/version` would confirm a release the running code is
  // not yet serving. The memo below made that worse rather than better: it is
  // filled by the first request that asks, not at boot, so an idle server that
  // is then updated freezes the *new* number and reports it indefinitely.
  //
  // Keeping this in step with `/api/server-info`'s `runningVersion` is a
  // contract, not a coincidence: the dashboard writes its version label from
  // both, and a disagreement between them is exactly the misreport this
  // function used to produce.
  const running = serverInfo.getRunningVersion();
  if (running) return running;

  // Fallback for the window before startup is captured (and for tests that
  // never capture it). Memoized because it is a synchronous read on a request
  // path.
  if (_cachedVersion) return _cachedVersion;
  try {
    const versionFile = path.join(__dirname, 'version.json');
    const data = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
    _cachedVersion = data.version;
    return _cachedVersion;
  } catch {
    return 'unknown';
  }
}

// ── View-only sessions (#3836) ──

const _viewAnswers = require('./lib/view-session-answers').build({ version: _getVersion, health: _readServerHealth });

/**
 * Judge a request that carries the view-only cookie, and take every other
 * identity off it on the way.
 * @param {http.IncomingMessage} req
 * @param {string} method - Upper case
 * @returns {{gateState: string, verdict: object}} The verdict of `viewSession.judge`
 */
function _judgeViewRequest(req, method) {
  const values = viewSession.cookieValues(req.headers.cookie);
  viewSession.dropOtherIdentity(req.headers);
  req.tcSession = null;
  req.tcGateActive = true;
  const gateState = authGate.resolveGateState(_gateConfig, store.authSessions, _gateIngress,
    () => _gateFallback(req.socket));
  const verdict = viewSession.judge({
    values, method, loginInForce: gateState === authGate.GATE_STATES.ARMED, resolve: (token) => store.viewAccess.resolve(token)
  });
  return { gateState, verdict };
}

/**
 * Answer a request that carries the view-only cookie, from start to end: one of
 * the two pages, a file of `public/`, or a read that has a view-only answer.
 * Everything else is refused, a path nobody serves included.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {object} asked
 * @param {string} asked.method - Upper case
 * @param {string} asked.pathname
 * @param {number} asked.startTime - Epoch ms, for the log line
 * @returns {Promise<void>}
 */
async function _answerViewRequest(req, res, { method, pathname, startTime }) {
  const { gateState, verdict } = _judgeViewRequest(req, method);
  const isApi = pathname.startsWith('/api/');
  /**
   * Refuse: JSON for a page's own calls, a plain sentence for a person.
   * @param {object} refusal
   * @returns {void}
   */
  const refuse = (refusal) => {
    log.info('Refused a view-only request', {
      method, path: logPath(pathname), code: refusal.code, gateState, ...(refusal.error ? { error: refusal.error } : {})
    });
    if (isApi) return errorResponse(res, refusal.status, refusal.message, refusal.code);
    res.writeHead(refusal.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(refusal.message);
  };
  if (verdict.action !== 'allow') return refuse(verdict);

  if (isApi) {
    let body;
    try {
      const matched = _routeOf('GET', pathname);
      const answer = matched && Object.hasOwn(_viewAnswers, matched.pattern) ? _viewAnswers[matched.pattern] : null;
      if (!answer) return refuse(viewSession.refusal());
      body = await answer(matched.params);
    } catch (err) { // prawduct:allow prawduct/broad-except -- the boundary of this request: whatever an answer threw, the caller gets a response and no detail of it
      log.error('A view-only answer failed', { path: pathname, error: err.message, stack: err.stack });
      return errorResponse(res, 500, 'Internal server error', 'INTERNAL_ERROR');
    }
    res.setHeader('Cache-Control', 'no-store');
    if (body === null) errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    else jsonResponse(res, 200, body);
  } else {
    try {
      const page = viewSession.pageFor(pathname);
      if (page) _serveViewPage(res, page);
      else if (!serveStatic(res, pathname)) return refuse(viewSession.refusal());
    } catch (err) { // prawduct:allow prawduct/broad-except -- the boundary of this request, as above, with an answer of its own that says what to look for (#4209)
      boundary.record(err);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('This page cannot be shown: TangleClaw could not read one of its files. The server log says which one.');
      return;
    }
  }
  log.info(`${method} ${logPath(pathname)}`, {
    status: res.statusCode, duration: `${Date.now() - startTime}ms`, viewSession: verdict.session.requestId
  });
}

/**
 * Serve one of the two pages with a line at the top saying that it only looks.
 * Written into the page by the server, so it is there whatever the scripts do.
 * @param {http.ServerResponse} res
 * @param {string} file - `/index.html` or `/session.html`
 * @returns {void}
 */
function _serveViewPage(res, file) {
  const html = _readPublicFile(path.join(PUBLIC_DIR, file), 'utf8').replace(/<body[^>]*>/, (body) => `${body}\n`
    + '  <div class="view-only-banner" role="status">View only. Nothing can be changed from here.</div>');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-store'
  });
  res.end(html);
}

// ── Request Handler ──

/**
 * The routes under one project that write to its checkout, or start something
 * that does: its settings and engine files, a session launch, a wrap. When the
 * project is the checkout this server runs from, they wait for an update
 * (#4207). A route missing here is still safe, only less polite: the launch,
 * the wrap, the engine files and the hook repair ask `lib/update-gate.js`
 * themselves.
 */
const CHECKOUT_WRITING_ROUTES = new Set([
  'PATCH /api/projects/:name',
  'DELETE /api/projects/:name',
  'POST /api/projects/:name/unarchive',
  'POST /api/projects/:name/migrate-to-plugin',
  'POST /api/projects/:name/actions/:command',
  'POST /api/projects/:project/stranded-wraps/open-pr',
  'POST /api/sessions/:project',
  'POST /api/sessions/:project/engine-failover',
  'POST /api/sessions/:project/switch-model',
  'POST /api/sessions/:project/recover-retired-model',
  'POST /api/sessions/:project/lifecycle-handoff/:handoffId/launch-replacement',
  'POST /api/sessions/:project/wrap',
  'POST /api/sessions/:project/governed-wrap',
  'POST /api/sessions/:project/governed-wrap/:requestId/decision'
]);

/**
 * Does this request change the checkout this server runs from?
 * @param {object} matched - `matchRoute`'s answer.
 * @returns {boolean}
 */
function _writesToInstall(matched) {
  if (!CHECKOUT_WRITING_ROUTES.has(`${matched.method} ${matched.pattern}`)) return false;
  const project = store.projects.getByName(matched.params.project || matched.params.name);
  return !!project && updateGate.isInstallCheckout(project.path);
}

/**
 * What a request has to wait for before its handler may run, if anything. An
 * update that itself still waits here is not being applied yet and holds
 * nothing back, so the work it waits for can finish.
 * @param {object} matched - `matchRoute`'s answer.
 * @param {object|null} body - The request's body.
 * @returns {string|null} A sentence for the operator.
 */
function _updateInTheWay(matched, body) {
  const rule = matched.options.waitsForUpdate;
  const always = typeof rule === 'function' ? rule(body) : rule === true;
  if ((always || _writesToInstall(matched)) && updateGate.isUpdating()) {
    const wrapping = matched.options.endsWraps && wrapRunRegistry.runningProject();
    return updateGate.UPDATE_RUNNING_MESSAGE
      + (wrapping ? ` A session wrap is running too, for "${wrapping}": a forced restart would kill it mid-pipeline.` : '');
  }
  if (matched.options.waitsForInstallWrap) {
    // The other way round: a wrap that is writing to this checkout goes first.
    const wrapping = store.projects.list().find((p) => wrapRunRegistry.get(p.name).running && updateGate.isInstallCheckout(p.path));
    if (wrapping) {
      return `A session wrap is running for "${wrapping.name}", the project TangleClaw itself runs from. `
        + 'The update was not started; update again when the wrap has finished.';
    }
    if (updateGate.isAtWork()) {
      return 'A change to the project TangleClaw itself runs from is still being made, for example a session launch, a model switch or a pull. '
        + 'The update was not started; update again when it has finished.';
    }
  }
  return null;
}

/**
 * The session gate: who is asking, and may they come in. Leaves its answer on
 * the request (`tcSession`, `tcGateState`, `tcGateActive`). Asked when a request
 * arrives, and again when one had to wait for an update, because a login can
 * end meanwhile (#4207).
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {object} asked
 * @param {string} asked.method - The real method
 * @param {string} asked.dispatchMethod - The method the routes are matched by
 * @param {string} asked.pathname - The request's path
 * @param {boolean} asked.looksLikeBrowser - `_looksLikeBrowser`'s answer
 * @returns {boolean} False when the request has been refused and answered.
 */
function _passSessionGate(req, res, { method, dispatchMethod, pathname, looksLikeBrowser }) {
  let tcSession = null;
  const gateState = authGate.resolveGateState(_gateConfig, store.authSessions, _gateIngress,
    () => _gateFallback(req.socket));
  // The external GitHub webhook (#2990) carries no TangleClaw session at
  // all — its own authentication IS the mandatory HMAC-SHA256 signature
  // _handleGithubWebhook verifies, never this gate's cookie/CSRF model.
  // Exempted from the challenge below so a real GitHub delivery reaches
  // that verification instead of a 401 it could never satisfy (Ruling
  // A610-PR3020-R1-HOLD-RECONCILED, PRR-A 5039bb93) — scoped to a non-
  // browser POST at the exact Caddy-canonical path, and only while the
  // gate is already stood down or merely ARMED (ordinary operation);
  // LOCKED is deliberately excluded, since that state means the operator
  // chose to shut even external integrations out.
  const isGithubWebhookRequest = dispatchMethod === 'POST' && !looksLikeBrowser
    && caddy.caddyCanonicalPath(req.url) === '/api/v6/webhooks/github';
  const webhookGateExempt = isGithubWebhookRequest
    && (authGate.standsDown(gateState) || gateState === authGate.GATE_STATES.ARMED);
  // A phone scanning the slide has no TangleClaw session. The question page
  // and its submit route are the whole public door: a well-formed code only,
  // and submit still has to pass the rate limit inside the handler. Skipping
  // the challenge here does not attach a session and does not admit any other
  // path. The cross-site write above this block still refuses a foreign page.
  const audienceQaExempt = tanglelensRoutes.isPublicAudienceRequest(dispatchMethod, pathname);
  if (!authGate.standsDown(gateState) && !webhookGateExempt && !audienceQaExempt) {
    // Resolved by the helper `handleUpgrade`'s gate also calls, so the two
    // transports judge the same facts — see `_gateIdentity`.
    const identity = _gateIdentity(req, req.socket, pathname);
    tcSession = identity.session;
    const verdict = authGate.evaluate({
      method,
      rawUrl: req.url,
      pathname,
      gateState,
      session: tcSession,
      submittedCsrf: authSession.csrfTokenFromRequest(req),
      // The fleet carve-out (#1418 Critic R-1) — see `authGate.isMachineClient`.
      machineClient: identity.machineClient
    });
    if (verdict.action === 'refuse-csrf') {
      log.warn('Refused session-authenticated write with no valid CSRF token', {
        method, path: logPath(pathname), username: tcSession.username
      });
      errorResponse(res, 403,
        'This request is missing a valid CSRF token.', 'CSRF_TOKEN_INVALID');
      return false;
    }
    if (verdict.action === 'challenge') {
      log.info('Unauthenticated request refused', { method, path: logPath(pathname), gateState });
      const setup = verdict.for === 'account-setup';
      if (verdict.as === 'json') {
        if (setup) {
          errorResponse(res, 401,
            'No account exists yet. Open this address in a browser to create one.', 'ACCOUNT_REQUIRED');
        } else {
          errorResponse(res, 401, 'Sign in to continue.', 'UNAUTHENTICATED');
        }
        return false;
      }
      // 401, not 200: a login page served as a success tells caches and uptime
      // monitors the request worked. The body is the page a person needs.
      if (setup) _serveAuthPage(res, 401, 'account-setup.html');
      else _serveLoginPage(res, 401);
      return false;
    }
  }
  // Readable by the routes below, which must never re-derive identity: ADR 0016
  // records that `users.getByName` returns the password hash, so anything
  // asking "who is this" reads the session and not the user row.
  req.tcSession = tcSession;
  // Carried beside the session so a route reads THIS request's decision rather
  // than asking again. `/api/auth/me` recomputed it, which was both a second
  // config read and a seam where the two answers could one day disagree.
  req.tcGateState = gateState;
  req.tcGateActive = !authGate.standsDown(gateState);
  return true;
}

/**
 * The checks every API request passes before its handler runs. Also run again
 * for a request that had to wait for an update.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {object} matched - `matchRoute`'s answer.
 * @param {string} method - The request's method, for the log.
 * @param {string} pathname - The request's path.
 * @returns {object|null} What admitted the caller, or null when the request has
 *   been refused and answered.
 */
function _admitApiRequest(req, res, matched, method, pathname) {
  /**
   * @param {...*} answer - `errorResponse`'s arguments after the response.
   * @returns {null}
   */
  const refuse = (...answer) => {
    errorResponse(res, ...answer);
    return null;
  };

  // AUTH-4 — M2M service-token gate on the PortHub + shared-docs surfaces. A
  // no-op when serviceTokenEnabled is false (default), so the surfaces stay
  // byte-for-byte open until the operator opts in.
  // Whether a service token was actually checked on this request: the gate is
  // on AND the token matched. Read from the one config load that made the
  // decision, so the guard below cannot see a gate the check above did not.
  let serviceTokenVerified = false;
  if (serviceToken.requiresServiceToken(pathname)) {
    // Outside the handler's error boundary below, like the launch-binding
    // check after it: a config read that throws is answered here, or the
    // request gets no response at all.
    let tokenConfig;
    let gate;
    try {
      tokenConfig = store.config.load();
      gate = serviceToken.validateRequest(req.headers, tokenConfig);
    } catch (err) { // prawduct:allow prawduct/broad-except -- the dispatcher's boundary for a read that sits ahead of the route's own: any failure must still answer the request
      log.error('Service-token check failed: the request is refused', {
        method, path: pathname, error: err.message, stack: err.stack
      });
      return refuse(500, 'Internal server error', 'INTERNAL_ERROR');
    }
    if (!gate.ok) {
      // Log the denial (never the token) — the gate returns before the normal
      // access-log line below, so without this a rejected M2M caller leaves no
      // trace for the operator to debug.
      log.warn('Service-token gate denied request', { method, path: pathname, code: gate.code });
      return refuse(gate.status, gate.message, gate.code);
    }
    serviceTokenVerified = Boolean(tokenConfig && tokenConfig.serviceTokenEnabled);
  }

  // #2819, Charter A496 section 3 (Architect Ruling A2819, R1): the
  // Advisor is mechanically refused on every /api/* route except its own
  // (/api/advisor/*) -- GET included, not just mutations. Genuinely ahead
  // of the mutating-only binding.allowed check below now (an R1 finding:
  // an earlier version of this comment claimed the ordering this code did
  // not yet have) -- otherwise a verified Advisor's own MUTATING request
  // (POST/PUT/PATCH/DELETE) hits launchBindingGuard.judge first and is
  // refused as a generic 403 LAUNCH_BINDING_INVALID/project-claim-missing,
  // never reaching this route's own ADVISOR_SCOPE_VIOLATION message, since
  // sharedDocsAccess.resolveBinding has no concept of an advisor caller to
  // resolve to. Session launch/kill/wrap is also independently refused in
  // lib/routes/_callers.js#_requireSessionLifecycleCaller (that route
  // family has its own, more specific message); this is the blanket floor
  // behind it, covering every other route family (Medusa send,
  // project/group mutations, non-advisory bridge routes, and any future
  // route) with one check rather than a per-family list that could go
  // stale as new routes are added.
  if (!pathname.startsWith('/api/advisor/') && advisor.isAdvisorRequest(req)) {
    log.warn('Request refused: the Advisor role may act only through its own API', { method, path: pathname });
    return refuse(403, 'The Advisor role may act only through its own API (/api/advisor/*).', 'ADVISOR_SCOPE_VIOLATION');
  }
  // The floor under every mutating route (#2233): the caller must be known
  // before a handler runs. It establishes who is asking and nothing more; each
  // route's own check of what that caller may touch still runs after it.
  // The check reads the store, and this call sits outside the handler's
  // error boundary below. A read that throws is answered here: left to
  // escape, the request gets no response and the caller's socket stays open.
  // The answer is a refusal, because who is asking was never established.
  let binding;
  try {
    binding = launchBindingGuard.judge(req, { ...matched, serviceTokenVerified });
  } catch (err) {
    log.error('Launch binding check failed: the request is refused', {
      method, path: pathname, error: err.message, stack: err.stack
    });
    return refuse(500, 'Internal server error', 'INTERNAL_ERROR');
  }
  if (!binding.allowed) {
    log.warn('Mutating request refused: the caller is not bound to a live, current launch', {
      method, path: pathname, code: binding.code, reason: binding.reason
    });
    return refuse(binding.status, binding.message, binding.code, { reason: binding.reason });
  }
  // A route that grants or approves authority over sessions (#2378) admits the
  // operator only signed in. Keyed on what admitted the request: a project,
  // the Project Master or a service token never meets this check, so a
  // session's own proposal or an authority's own release is unchanged.
  if (matched.options.signedInOperator && binding.via === sharedDocsAccess.KINDS.OPERATOR
    && !_requireSignedInOperator(req, res, matched.options.signedInOperator)) {
    return null;
  }
  return binding;
}

/**
 * Main HTTP request handler: the outer edge of every request.
 *
 * Node calls this directly and answers nothing itself when it fails. Whatever
 * goes wrong inside, the first read of the address included, gets its answer
 * here.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @returns {Promise<void>} Never rejects for a failed request
 */
async function handleRequest(req, res) {
  await serverPauses.during('a request', async () => {
    try {
      await _dispatchRequest(req, res, requestBoundary.readTarget(req));
    } catch (err) { // prawduct:allow prawduct/broad-except -- the outer edge of every request: nothing above this answers, so every failure must be answered here
      boundary.answer(req, res, err);
    }
  });
}

/**
 * What a server pause is called while an address has no route (#4238): the kind
 * of address, never the address, which can hold a project's name.
 * @param {string} pathname
 * @returns {string}
 */
function _addressKind(pathname) {
  if (pathname.startsWith('/api/')) return 'an API request without a route';
  if (pathname === '/terminal' || pathname.startsWith('/terminal/')) return 'the terminal proxy';
  if (pathname.startsWith('/openclaw')) return 'the OpenClaw proxy';
  if (pathname.startsWith('/plans/')) return 'a plan page';
  return 'a page or file';
}

/**
 * The route of a request, which from now on names the request's work (#4238).
 * @param {string} method
 * @param {string} pathname
 * @returns {object|null} As `matchRoute` answers.
 */
function _routeOf(method, pathname) {
  const matched = matchRoute(method, pathname);
  if (matched) serverPauses.rename(`${matched.method} ${matched.pattern}`);
  return matched;
}

/**
 * Judge one request and hand it to the route, page or proxy that answers it.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} urlObj - The address, as `requestBoundary.readTarget` read it
 * @returns {Promise<void>}
 */
async function _dispatchRequest(req, res, urlObj) {
  const startTime = Date.now();
  // For a route that must know what happened while it waited (#4207).
  req.tcReceivedAt = startTime;
  const pathname = urlObj.pathname;
  const method = req.method.toUpperCase();
  serverPauses.rename(_addressKind(pathname));

  // #923 — HEAD answers with whatever GET would (status, headers, no body),
  // never its own 404: nothing here registers a route under `HEAD`, so a bare
  // method comparison against GET-gated dispatch never matches. `method`
  // stays the REAL method everywhere else in this function (the CSRF guards
  // just below, and every log line) — only `dispatchMethod` substitutes GET
  // for HEAD, and only at the routing/dispatch comparisons below
  // (`matchRoute`, and the handful of `if (dispatchMethod === 'GET' ...)`
  // page/static guards). A mutating POST/PUT/DELETE route is never reached
  // via HEAD either way: nothing is ever registered under that method for
  // HEAD to borrow.
  const dispatchMethod = method === 'HEAD' ? 'GET' : method;
  if (method === 'HEAD') {
    // Every response in this file goes through `res.end(...)` — directly, or
    // via `writeHead(status, headers)` then `end(body)` — never `res.write`,
    // so suppressing the body here at the one shared exit point covers every
    // route and the static/page fallbacks uniformly. Headers/status, already
    // written by the time `end` runs, are left exactly as the GET path set
    // them (including `Content-Length`, computed from the real body each
    // handler built) — only the bytes are dropped, per HTTP's own HEAD
    // contract. A trailing callback argument, in whichever of `res.end`'s
    // overloads a caller used, is preserved rather than silently dropped.
    const realEnd = res.end.bind(res);
    res.end = (chunk, encodingOrCb, cb) => {
      if (typeof chunk === 'function') return realEnd(chunk);
      if (typeof encodingOrCb === 'function') return realEnd(encodingOrCb);
      if (typeof cb === 'function') return realEnd(cb);
      return realEnd();
    };
  }

  // An inbound identity header is deleted before anything reads the request —
  // identity is the session's (ADR 0016 OQ2). See `authIdentity.refuseInboundIdentity`.
  _refuseInboundIdentity(req, pathname);

  // A request with the view-only cookie is judged by that rule alone and never
  // comes back here. Ahead of the gate and all it exempts, because those let a
  // request through on what it is not: a gate that stands down asks nobody.
  if (viewSession.isViewRequest(req)) return _answerViewRequest(req, res, { method, pathname, startTime });

  // Reject state-changing requests a browser tells us came from another site.
  //
  // Ahead of EVERY branch, not just `/api/`. The first version of this guard sat
  // inside the `/api/` branch and left the proxies open, which was the more
  // dangerous half: `_openclawProxyHeaders` rewrites `origin` and `referer` to
  // the local origin and attaches `Bearer <gatewayToken>`, so a cross-site page
  // POSTing to `/openclaw/:project/*` would have reached the OpenClaw gateway
  // with the operator's token supplied and the tell-tale Origin laundered off
  // the request. `/terminal/*` was open the same way. Scoping a CSRF check to
  // one path prefix is how the exemption outlives the reason for it.
  //
  // Placed ahead of route matching on purpose too: a cross-site caller is
  // refused whether or not the route exists, so the guard cannot be probed for
  // which methods and paths this server implements, and adding a route later
  // can never open a hole this guard was assumed to already cover.
  //
  // Several routes authorize on "the request arrived over loopback" — most
  // sharply POST /api/auth/credential, which treats loopback as proof that the
  // perimeter already authenticated the caller. That reasoning holds for
  // traffic through Caddy, but in caddy mode this server still binds an
  // ungated 127.0.0.1:<serverPort> listener, and a browser on the operator's
  // machine can reach it directly. `parseBody` parses any body as JSON
  // regardless of Content-Type, so a form with enctype="text/plain" is a CORS
  // *simple* request: no preflight, it is sent, and its body parses. The
  // attacker cannot read the reply, which does not matter for a write — the
  // admin credential is already changed.
  //
  // Sec-Fetch-Site is the cheap correct check: every current browser sends it
  // and it cannot be forged from script. Non-browser callers (curl, scripts,
  // the agent-facing API in the project guide) omit it entirely, and they are
  // not a CSRF vector, so an absent header is allowed — this closes the
  // browser path without breaking a single existing API consumer.
  //
  // Deliberately narrow: only `cross-site` is refused. Rejecting `same-site`
  // as well would need an attacker controlling a sibling subdomain of the
  // operator's own host, and would risk breaking a legitimate multi-subdomain
  // deployment. On TangleClaw's own `/api/` surface that residual is closed a
  // different way — the JSON-body rule below refuses a form from a sibling
  // subdomain too, since a `<form>` cannot send `application/json` — so
  // `same-site` stays allowed and nothing multi-subdomain breaks (#860). That
  // rule is confined to `/api/` (its own comment says why), so on the proxied
  // prefixes the sibling-subdomain residual still stands, recorded in
  // security-model.md rather than implied here. The CSRF acceptance there,
  // whose premise "no session state in the browser" is what shipping
  // browser-cached HTTP Basic invalidated, has been re-argued rather than
  // re-cited: CSRF is now in scope, with all three guards and their residuals
  // recorded there.
  if (CSRF_UNSAFE_METHODS.has(method) && req.headers['sec-fetch-site'] === 'cross-site') {
    log.warn('Refused cross-site state-changing request', { method, path: logPath(pathname) });
    return errorResponse(res, 403,
      'Cross-site requests may not change server state.', 'CROSS_SITE_FORBIDDEN');
  }

  // #864 — the check above trusts the browser's own same-origin verdict, which
  // an attacker controlling DNS can manufacture. Refuse a state-changing
  // request that arrives under a name this install does not serve.
  //
  // Scoped to the unsafe methods ON PURPOSE, not applied to every request: an
  // allowlist derived wrongly (a reverse proxy that rewrites Host, a container
  // name, a LAN address nobody registered) then degrades to "reads still work,
  // writes are refused with a named error" instead of taking the dashboard away
  // from a remote operator entirely. Tightening to an outright refusal is a
  // separate decision, to be made once the derivation has proven itself.
  // Applied only to requests that look like they came from a browser, matching
  // the contract both sibling guards state explicitly: `curl`, scripts and the
  // agent-facing API in the project guide send neither header and are not a
  // cross-site vector, so they keep working under any `Host` (a container name,
  // a proxy rewrite). This costs the guard nothing — a rebound page IS a
  // browser, and a browser cannot suppress `Sec-Fetch-Site` from script, so the
  // attack always carries the marker that brings it back into scope.
  const looksLikeBrowser = _looksLikeBrowser(req);
  if (CSRF_UNSAFE_METHODS.has(method) && looksLikeBrowser) {
    // #860 — a browser-shaped write that carries a BODY must declare JSON.
    //
    // This is what makes the form attack a CORS *simple* request in the first
    // place: `parseBody` JSON-parses any body whatever its Content-Type, and
    // the three encodings a `<form>` can send (`text/plain`,
    // `application/x-www-form-urlencoded`, `multipart/form-data`) are exactly
    // the three that need no preflight. Requiring `application/json` forces a
    // preflight the server never answers affirmatively, and a form cannot send
    // that type at all — so the class closes without depending on
    // `Sec-Fetch-Site` being present or being `cross-site`. That is the point:
    // it also covers the `same-site` sibling-subdomain residual the
    // Sec-Fetch-Site guard deliberately allows, without refusing `same-site`
    // outright and breaking legitimate multi-subdomain deployments.
    //
    // Scoped to browser-shaped requests for the same reason the guards below
    // are: `curl`, scripts and the agent-facing API send no `Sec-Fetch-Site`
    // and no `Origin`, so they are unaffected whatever Content-Type they use.
    // That is what lets this land without breaking the documented agent API —
    // the guide's PortHub and shared-docs examples show a JSON body and no
    // header, and they keep working exactly as written.
    //
    // Keyed on a body being PRESENT, not on the method. The dashboard sends
    // genuine bodyless writes (`medusa/toggle` goes
    // through `api()` with no body and no
    // Content-Type), and refusing those would break the operator's own UI to
    // close nothing — a request with no body carries no forged payload. The
    // residual is a bodyless same-site POST to a route that acts without one;
    // `Sec-Fetch-Site` still refuses the cross-site case, which is the one an
    // arbitrary page can mount.
    // Confined to TangleClaw's OWN API. This block runs ahead of route
    // matching, so without the check it would also govern `/terminal/*`,
    // `/openclaw/*` and `/openclaw-direct/*` — reverse proxies whose browser
    // client is NOT ours: `public/openclaw-view.js` iframes
    // `/openclaw-direct/:connId/chat` SAME-ORIGIN, so OpenClaw's gateway UI
    // runs inside our page and its fetches are browser-shaped. Any of them
    // using the ordinary `fetch(url, {method:'POST', body: JSON.stringify(x)})`
    // idiom — no explicit header, which the browser labels
    // `text/plain;charset=UTF-8` — would take a 415 before reaching the
    // gateway, and multipart attachment paths would break the same way.
    // Imposing a media-type contract on a third party's client through a proxy
    // is not ours to do, and grepping `public/` cannot see it.
    //
    // Those prefixes keep the two guards below (cross-site refusal, and the
    // served-Host check), which is exactly what they had before this change —
    // so this is no regression, only a narrower new rule. The residual is a
    // same-site body-carrying write to a proxied path, recorded in
    // `security-model.md` beside the others.
    const ownApiSurface = pathname.startsWith('/api/');
    const hasBody = Number(req.headers['content-length'] || 0) > 0
      || req.headers['transfer-encoding'] !== undefined;
    const declaredType = String(req.headers['content-type'] || '')
      .split(';')[0].trim().toLowerCase();
    if (ownApiSurface && hasBody && declaredType !== 'application/json') {
      log.warn('Refused browser write whose body is not declared JSON', {
        method, path: pathname, contentType: declaredType || '(none)'
      });
      return errorResponse(res, 415,
        'A request body from a browser must be declared as application/json.',
        'JSON_BODY_REQUIRED');
    }

    // ONE read of config, shared by both checks below. They used to load it
    // separately and only one wrapped the call, so a corrupt config threw out
    // of the request through the unguarded path instead of being refused.
    // `null` here means "could not read it", which fails CLOSED: no exemption,
    // and an empty name list (an IP-literal Host still passes on its own merit).
    const cfg = _loadConfigOrNull();
    const allowlist = cfg ? _servedHostsOrEmpty(cfg) : new Set();
    if (!_setupRouteNeedingHostExemption(pathname, cfg)
        && !_hostIsAllowed(req.headers.host, allowlist)) {
      log.warn('Refused state-changing request for an unserved Host', {
        method, path: logPath(pathname), host: req.headers.host
      });
      return errorResponse(res, 403,
        'This server does not answer to that host name.', 'HOST_NOT_SERVED');
    }
  }

  // ── TangleClaw's own front door (#1418, ADR 0015/0016) ──
  //
  // Placed HERE, and the position is load-bearing in both directions.
  //
  // AFTER the three guards above (cross-site, JSON-body, served-Host) because
  // those refuse a request on what it IS, before any question of who is asking
  // — a cross-site write from an authenticated browser is still a cross-site
  // write, and running the session lookup first would spend a database read on
  // a request that was always going to be refused.
  //
  // BEFORE every route branch, proxy branch and static-file branch, because
  // "the perimeter is the gate" is this server's model (see the /plans/ comment
  // below) and a gate that sits inside one branch leaves every sibling open —
  // which is the exact defect the CSRF guard above had to be moved out of
  // `/api/` to fix. `/terminal/*` proxies to a writable shell and
  // `/openclaw/*` carries the operator's gateway token; neither is a route, and
  // both are gated by standing here.
  //
  // The session is resolved for EVERY request once the gate is live, including
  // ones it then waves through, because the CSRF check needs it and because
  // `/api/auth/me` answers from it.
  if (!_passSessionGate(req, res, { method, dispatchMethod, pathname, looksLikeBrowser })) return;

  // The login page itself, on the one path `lib/auth-gate.js` exempts for it.
  // Served whether or not the gate is live, so the path does not blink into
  // existence at the moment the gate turns on. While no account exists there is
  // nothing to sign in to, so the same path answers with the first-account
  // page rather than a login form that can only fail.
  if (dispatchMethod === 'GET' && pathname === '/login') {
    return req.tcGateState === authGate.GATE_STATES.ACCOUNT_REQUIRED
      ? _serveAuthPage(res, 200, 'account-setup.html')
      : _serveLoginPage(res, 200);
  }
  // The recovery-code page. The gate lets a signed-out person reach it only in
  // `armed`; anywhere else it is reached only when the gate is open or the
  // caller is signed in, and the route it posts to says why a code cannot help.
  if (dispatchMethod === 'GET' && pathname === '/recover') {
    return _serveAuthPage(res, 200, 'recover.html');
  }
  // #3582: GET /ssot/:project/:docId is a plain navigational redirect, not a
  // JSON API call, so PM's own ruling puts it outside /api/ (mirroring how
  // /login and /recover above are also reached before the /api/ block).
  // Dispatched through the SAME matchRoute() registry
  // lib/routes/workspace-publish.js's register() already added it to below
  // -- no new route-matching logic here, mount only. req.tcSession/
  // tcGateState/tcGateActive are already set above, so the route's own
  // sharedDocsAccess-based authority check runs exactly as it would for any
  // other request.
  if (dispatchMethod === 'GET' && pathname.startsWith('/ssot/')) {
    const matchedSsotRedirect = _routeOf('GET', pathname);
    if (matchedSsotRedirect) return matchedSsotRedirect.handler(req, res, matchedSsotRedirect.params);
  }

  // External GitHub webhook ingress (#2990): handled before the generic
  // route()/parseBody() dispatch, which always JSON-decodes a body via a
  // lossy Buffer.toString('utf8') before any handler sees it — see
  // _handleGithubWebhook's own doc comment for why that is incompatible
  // with exact HMAC verification and the strict UTF-8 check this needs.
  if (dispatchMethod === 'POST' && pathname === '/api/v6/webhooks/github') {
    return _handleGithubWebhook(req, res);
  }

  // API routes
  if (pathname.startsWith('/api/')) {

    const matched = _routeOf(dispatchMethod, pathname);
    if (!matched) {
      log.debug('Route not found', { method, path: pathname });
      return errorResponse(res, 404, `${method} ${pathname} not found`, 'NOT_FOUND');
    }

    // Ambient-awareness receipts for the whole verb surface: any request the
    // tc CLI identifies itself on records one awareness receipt, keyed by the
    // verb it declares — so the ledger sees `tc ports` and `tc message.send`,
    // not just whoami. Recorded BEFORE the M2M gate on purpose: an invocation
    // the gate then refuses still proves the agent discovered and ran the CLI,
    // which is the fact this ledger measures. /api/tc/whoami is skipped — that
    // route records its own receipt (it must also count browser/'http' calls,
    // which this interception never sees). The verb header is required: a
    // cli-identified request without one is an auxiliary side-fetch whose
    // primary request records instead.
    if (req.headers['x-tangleclaw-cli'] && req.headers['x-tangleclaw-verb'] && pathname !== '/api/tc/whoami') {
      recordTcAwareness(req.headers);
    }

    let binding = _admitApiRequest(req, res, matched, method, pathname);
    if (!binding) return;

    let workDone = null;
    try {
      const body = await parseBody(req, matched.options.maxBodySize);
      // Asked once more right before the handler, in the same step: something
      // else can have started since the wait ended.
      do {
        const { outcome, reason, waited } = await updateGate.waitUntilFree({ res, reason: () => _updateInTheWay(matched, body) });
        if (outcome === 'gone') return;
        if (outcome === 'busy') return errorResponse(res, 409, reason, 'UPDATE_RUNNING');
        // The caller may have lost its launch or its login while it waited. What
        // the route asks for itself, it asks from here on.
        if (waited) {
          if (!_passSessionGate(req, res, { method, dispatchMethod, pathname, looksLikeBrowser })) return;
          binding = _admitApiRequest(req, res, matched, method, pathname);
          if (!binding) return;
        }
      } while (_updateInTheWay(matched, body));
      if (matched.options.holdsUpdatesBack || _writesToInstall(matched)) workDone = updateGate.beginWork();
      await matched.handler(req, res, matched.params, body);
    } catch (err) {
      if (err.status) {
        return errorResponse(res, err.status, err.message, err.code, err.extra);
      }
      log.error('Unhandled error in route handler', {
        method, path: pathname, error: err.message, stack: err.stack
      });
      return errorResponse(res, 500, 'Internal server error', 'INTERNAL_ERROR');
    } finally {
      // A launch can answer after its handler has returned.
      if (workDone && !res.writableEnded && !res.destroyed) res.once('close', workDone);
      else if (workDone) workDone();
    }

    const duration = Date.now() - startTime;
    log.info(`${method} ${pathname}`, { status: res.statusCode, duration: `${duration}ms`, ..._admittedAs(binding) });
    return;
  }

  if (pathname.startsWith('/raw-terminal/')) {
    rawHeaders(res);
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
    if (method !== 'GET' || !rawBrowser(req, req.tcGateState, req.tcSession, true)) {
      return errorResponse(res, 403, 'Raw terminal unavailable.', 'OPERATOR_REQUIRED');
    }
    try {
      const page = await rawBrokers.get(req.socket.server).page(req.url, req.tcSession);
      res.writeHead(200, { 'Content-Type': page.type });
      return res.end(page.body);
    } catch {
      return errorResponse(res, 404, 'Raw terminal unavailable.', 'RAW_UNAVAILABLE');
    }
  }

  // Terminal reverse proxy — forward /terminal/* to ttyd
  if (pathname.startsWith('/terminal/') || pathname === '/terminal') {
    if (method === 'GET' || method === 'POST') {
      return proxyToTtyd(req, res, pathname);
    }
  }

  // OpenClaw direct proxy — forward /openclaw-direct/:connId/* to local tunnel port (standalone)
  if (pathname.startsWith('/openclaw-direct/')) {
    const parts = pathname.split('/'); // ['', 'openclaw-direct', connId, ...rest]
    if (parts.length >= 3 && parts[2]) {
      const connId = decodeURIComponent(parts[2]);
      const resolved = resolveOpenclawPortDirect(connId);
      if (!resolved) {
        return errorResponse(res, 404, 'OpenClaw connection not found', 'NOT_FOUND');
      }
      // #1012 — the bare `/openclaw-direct/<connId>` form serves the Control UI
      // index. Builds before 2026.9 reference their bundle RELATIVELY
      // (`src="./assets/index-*.js"`), and from a base with no trailing slash the
      // browser resolves that to
      // `/openclaw-direct/assets/...`, where `parts[2]` above reads "assets" as the
      // connection id, misses, and 404s the bundle. The page then renders but the
      // `openclaw-app` component never registers, and OpenClaw's own error card
      // blames a browser extension — a misdiagnosis three layers from the cause.
      // Redirect to the canonical slashed form so relative assets resolve from any
      // entry point (a link, a bookmark, a hand-typed URL), not just from the
      // `/chat` sub-path today's UI happens to use. (2026.9+ builds use
      // root-absolute paths instead; `openclawHtml.relayOpenclawResponse` moves
      // those under this prefix, #1534.)
      if (parts.length === 3) {
        const query = req.url.includes('?') ? '?' + req.url.split('?').slice(1).join('?') : '';
        res.writeHead(301, { Location: pathname + '/' + query });
        return res.end();
      }
      const subPath = parts.slice(3).join('/');
      const targetPath = '/' + subPath + (req.url.includes('?') ? '?' + req.url.split('?')[1] : '');

      // #254 Issue B — same unconditional sanitization as the WS proxy above.
      const sanitizedHeaders = _sanitizeOpenclawDirectHeaders(req.headers);
      const proxyReq = http.request({
        hostname: '127.0.0.1',
        port: resolved.localPort,
        path: targetPath,
        method: req.method,
        headers: _openclawProxyHeaders(sanitizedHeaders, resolved.localPort, resolved.conn.gatewayToken)
      }, (proxyRes) => {
        openclawHtml.relayOpenclawResponse(req, res, proxyRes, _stripFrameBlockers(proxyRes.headers),
          `/openclaw-direct/${parts[2]}`, log);
      });

      watchUpstream(proxyReq, res, (err) => {
        log.warn('OpenClaw direct proxy error', { error: err.message, connId });
        errorResponse(res, 502, 'OpenClaw service unavailable', 'BAD_GATEWAY');
      });

      req.pipe(proxyReq);
      return;
    }
  }

  // OpenClaw reverse proxy — forward /openclaw/:project/* to local tunnel port
  if (pathname.startsWith('/openclaw/')) {
    const parts = pathname.split('/'); // ['', 'openclaw', project, ...rest]
    if (parts.length >= 3 && parts[2]) {
      const ocProject = decodeURIComponent(parts[2]);
      const subPath = parts.slice(3).join('/');
      return proxyToOpenclaw(req, res, ocProject, subPath);
    }
  }

  // Served plan docs — GET /plans/:projectId/:file renders a project's plan as
  // a page (#542). Sits with the other pages on purpose: NOT a bypass path
  // (`lib/auth-gate.js#GATE_BYPASS_PATHS`), so the gate in front of the
  // dashboard gates it too. No route-level gate is added because none of the
  // pages have one — the perimeter is the gate.
  if (dispatchMethod === 'GET' && pathname.startsWith('/plans/')) {
    // Caught here for a page of its own: a renderer failure (a pathological
    // plan, a read race) says that the plan file itself is unchanged.
    try {
      servePlanPage(res, pathname);
    } catch (err) {
      log.error('Plan page failed to render', { path: pathname, error: err.message, stack: err.stack });
      if (!res.headersSent) {
        htmlResponse(res, 500, planDocs.renderMessagePage({
          title: 'Plan could not be rendered',
          message: 'TangleClaw hit an error rendering this plan. The server log has the detail; the file itself is unchanged.'
        }));
      } else {
        res.end();
      }
    }
    const duration = Date.now() - startTime;
    log.info(`${method} ${pathname}`, { status: res.statusCode, duration: `${duration}ms` });
    return;
  }

  // Audience question page. Outside `/api/`, so the route table is not consulted
  // on its own. A missing match falls through; a hit must not become the SPA
  // shell, which is a dashboard document.
  if (dispatchMethod === 'GET' && tanglelensRoutes.isAudiencePagePath(pathname)) {
    const matched = _routeOf(dispatchMethod, pathname);
    if (matched) {
      try {
        await matched.handler(req, res, matched.params, null);
      } catch (err) {
        log.error('Audience question page failed', { path: pathname, error: err.message, stack: err.stack });
        if (res.headersSent) throw err; // half sent: `handleRequest` cuts the connection
        errorResponse(res, 500, 'Internal server error', 'INTERNAL_ERROR');
      }
      const duration = Date.now() - startTime;
      log.info(`${method} ${pathname}`, { status: res.statusCode, duration: `${duration}ms` });
      return;
    }
  }

  // Static files
  if (dispatchMethod === 'GET') {
    if (serveStatic(res, pathname)) {
      // The dashboard document is the one static response logged at info —
      // see logNavigation. Every other asset stays at debug.
      if (pathname === '/' || pathname === '') {
        logNavigation(method, pathname, startTime, 'index.html');
        return;
      }
      const duration = Date.now() - startTime;
      log.debug(`${method} ${pathname}`, { status: 200, duration: `${duration}ms` });
      return;
    }
  }

  // Fail-closed auth-bypass parity guard (#473). Both gates — TangleClaw's and,
  // while it is emitted, Caddy's basic_auth — decide "bypass" against the
  // DECODED, path-cleaned target, while TC's router above parses the RAW target
  // with `new URL` — so a normalization variant (`/api%2Fhealth`) is waved
  // through unauthenticated yet misses its handler here. (One that starts with
  // `//` never gets this far: `requestBoundary.readTarget` refuses it.) A real
  // bypass path is already handled above (health via /api, the manifest file via
  // serveStatic). Anything reaching this point whose canonical path is still a
  // bypass path did NOT resolve to its handler, so serving the SPA shell would
  // leak it unauthenticated (the #472 residual-risk #2 leak class). Refuse
  // instead — never serve fallback content to a bypass-shaped request.
  // Non-bypass GETs fall through to the SPA/wrapper routes unchanged.
  if (authGate.isGateBypassPath(req.url)) {
    log.warn('Auth-bypass path fell through without a handler — refusing (parity guard)', {
      method, path: pathname, canonical: caddy.caddyCanonicalPath(req.url)
    });
    return errorResponse(res, 404, 'Not found', 'NOT_FOUND');
  }

  // Session wrapper page — /session/:name serves session.html
  if (dispatchMethod === 'GET' && pathname.startsWith('/session/') && pathname.split('/').length === 3) {
    const sessionName = pathname.split('/')[2];
    if (sessionName && serveStatic(res, '/session.html')) {
      logNavigation(method, pathname, startTime, 'session.html');
      return;
    }
  }

  // OpenClaw viewer page — /openclaw-view/:connId serves openclaw-view.html
  if (dispatchMethod === 'GET' && pathname.startsWith('/openclaw-view/') && pathname.split('/').length === 3) {
    const connId = pathname.split('/')[2];
    if (connId && serveStatic(res, '/openclaw-view.html')) {
      return;
    }
  }

  // Fallback: serve index.html for SPA routing
  if (dispatchMethod === 'GET' && !pathname.includes('.')) {
    if (serveStatic(res, '/')) {
      logNavigation(method, pathname, startTime, 'index.html');
      return;
    }
  }

  errorResponse(res, 404, 'Not found', 'NOT_FOUND');
}

// ── Eval Audit Mode ──

// The audit and sidecar routes are registered from their own module, at the
// position they held here, so the route table keeps its order.
require('./lib/routes/audit').register();

// The engine compatibility canary routes (#1897) read/write
// `lib/engine-canary.js`'s evidence store through `./_callers`'s own
// operator proofs, so — like launch-recovery and audit above — register()
// takes no deps.
require('./lib/routes/engines-canary').register();

// The engine health / failover routes (#109) likewise take no deps — every
// proof they need already lives in `./_callers`, the same pattern as
// launch-recovery, audit, and engines-canary above.
require('./lib/routes/engine-health-routes').register();

// The secure clipboard / secret uploader routes (#1032) likewise take no
// deps — same no-deps convention as engines-canary and engine-health above.
require('./lib/routes/secure-clipboard').register();

// ── V6 Stage 1 Routes (BRIDGE-2, Car V60-T1-W2-ROUTES) ──
//
// First live wiring for the C1 logical-project hierarchy
// (lib/v6/c1-logical-projects.js, #2118), the E5 Kaizen Ledger
// (lib/v6/e5-kaizen-ledger.js, #2980), and the Sprint Report Validator
// (lib/v6/sprint-report-validator-v3.js, #2979). Every route here is
// OPERATOR-ONLY (operatorProjectCaller): these are new, low-level
// provisioning/ledger primitives with no existing caller and no established
// mapping from "a session bound to one legacy project" to "which native v6
// entities that session may touch" (a fleet, role lease or shared asset is
// not itself bound to any one legacy project the way a session is) — a
// narrower, project-scoped grant is a later car's decision once a real
// caller needs it, not invented here. GET routes are included in this
// restriction too: unlike a mutating route, a GET is not swept by the
// launch-binding floor automatically, so without an explicit check here it
// would be open to anyone.
//
// lib/v6/authority-service.js (#1149), lib/v6/transition-ledger.js (#2977)
// and lib/v6/incident-registry.js (#2978) are wired below too, through
// `_v6OperatorAuthorize` — every mutating function in these three modules
// calls `auth.authorize(principalId, action, {type:'project', id})`
// unconditionally, and nothing anywhere populates
// `trusted_principals`/`trusted_workspaces`/`trusted_memberships` for a real
// caller, so that call would DEFAULT_DENY forever without it. Rather than
// map the HTTP operator onto a `kind: 'user'` principal (Architect Ruling
// A546's own design) — `trusted_principals.user_id` is a real FK to
// `users(id)`, which an operator request with no signed-in account (the
// gate stood down, ADR 0009's own opt-out mode) can never satisfy — this
// lazily provisions ONE `kind: 'service'` principal (no `user_id` at all,
// satisfying `trusted_principals`' own CHECK) and grants it exactly the one
// action a route is about to call, the first time a proven HTTP operator
// request needs it. It starts with zero capability and is never a blanket
// role: flagged to Architect as an alternative to A546's user-identity
// model, pending reconciliation; this is this route layer vouching for the
// SAME operator `operatorProjectCaller` already verified, not a second,
// independent identity.

/**
 * Every {ok, code} string these three v6 modules actually return, mapped to
 * an HTTP status — read from the real, merged source (not an assumed
 * taxonomy): `grep -n "code: '" lib/v6/c1-logical-projects.js
 * lib/v6/e5-kaizen-ledger.js` plus the `_guardConflict` call sites in
 * c1-logical-projects.js. A code this map does not list answers 400 — the
 * conservative default for a response shape this file does not expect uses,
 * not a fall-through to 200.
 * @type {Object<string, number>}
 */
const V6_STATUS_BY_CODE = {
  // Not found
  NOT_FOUND: 404,
  NOT_FOUND_OR_UNCHANGED: 404,
  NOT_FOUND_OR_ALREADY_CLOSED: 404,
  NOT_FOUND_OR_ALREADY_REVOKED: 404,
  NOT_FOUND_OR_ALREADY_RESOLVED: 404,
  NOT_FOUND_OR_NOT_PROVEN: 404,
  PROJECT_NOT_FOUND: 404,
  FLEET_NOT_FOUND: 404,
  RESOURCE_NOT_FOUND: 404,
  ASSET_NOT_FOUND: 404,
  ITEM_NOT_FOUND: 404,
  // Conflict — a CAS mismatch, a uniqueness constraint, or a state that
  // already forbids the requested transition.
  INVALID_TRANSITION: 409,
  STALE_POLICY_REVISION: 409,
  STALE_ROW_VERSION: 409,
  DISPLAY_NAME_TAKEN: 409,
  LEGACY_PROJECT_ALREADY_MAPPED: 409,
  ABSOLUTE_PATH_TAKEN: 409,
  ROLE_CONFLICT: 409,
  CANONICAL_REF_TAKEN: 409,
  GRANT_EXISTS: 409,
  PRE_IMPLEMENTATION_MEASUREMENT: 409,
  INSUFFICIENT_EVIDENCE: 409,
  INSUFFICIENT_CONSECUTIVE_SPRINTS: 409,
  INSUFFICIENT_DRILL_OR_MONITOR_EVIDENCE: 409,
  INSUFFICIENT_TREND_SERIES: 409,
  // Bad request
  INVALID_REQUEST: 400,
  RATIONALE_REQUIRED: 400,
  UNKNOWN_VERIFICATION_CLASS: 400,

  // ── lib/v6/authority-service.js (#1149) ── grep -n "code: '" lib/v6/authority-service.js,
  // plus the ternary verdict.code/USER_ALLOWED/GRANT_ALLOWED/GRANT_DENIED sites.
  DEFAULT_DENY: 403,
  SCOPE_DENIED: 403,
  MEMBERSHIP_DENIED: 403,
  ROLE_DENIED: 403,
  INITIATOR_CEILING: 403,
  GRANT_DENIED: 403,
  OPERATOR_PROOF_REQUIRED: 403,
  // ── POST /api/v6/projects/:id/g1-approvals (#1149, P08) ── route-layer
  // codes, not library codes: no v6/*.js function returns either.
  SIGNED_IN_OPERATOR_REQUIRED: 403,
  DISTINCT_OPERATOR_REQUIRED: 403,
  PROJECT_MISSING: 404,
  POLICY_MISSING: 404,
  UNREGISTERED_SETTING: 400,
  INVALID_VALUE: 400,
  POLICY_VALIDATOR_REQUIRED: 400,
  USE_EXISTING_RECOVERY_PIN: 400,
  FILE_UNREADABLE: 400,
  STALE_POLICY: 409,
  IMPORT_BLOCKED: 409,
  PARTIAL_IMPORT: 409,
  IMPORTED_BLOCKED: 409,
  POLICY_INCOMPLETE: 409,
  FILE_TAMPER: 409,
  NOT_FOUND_OR_ALREADY_RESOLVED: 404,

  // ── lib/v6/transition-ledger.js (#2977) ── grep -n "code:" lib/v6/transition-ledger.js.
  IDEMPOTENCY_CONFLICT: 409,
  STALE_GENERATION: 409,
  IN_FLIGHT: 409,
  TERMINAL: 409,
  EVIDENCE_REQUIRED: 400,
  ABSENCE_REQUIRED: 400,

  // ── lib/v6/incident-registry.js (#2978) ── grep -n "code:" lib/v6/incident-registry.js.
  RESERVED_ACTION: 403,
  STALE_INCIDENT: 409,
  BACKOFF: 409,
  MAX_ATTEMPTS: 409,
  CIRCUIT_OPEN: 409,
  ATTEMPT_FAILED: 409,

  // ── lib/v6/b2-conversation-layer.js (#2982) ──
  SEQ_CONFLICT: 409,
  NOT_FOUND_OR_ALREADY_DELETED: 404,
  // Route-layer code, matching #2982's own named HTTP status verbatim
  // ("failing closed with 409 INTERRUPT_UNSUPPORTED_BY_ENGINE").
  INTERRUPT_UNSUPPORTED_BY_ENGINE: 409,

  // ── lib/v6/d1-model-attestation.js (#2985) ──
  MODEL_MALFORMED: 400,

  // ── lib/v6/e1-doc-planes-context-compiler.js (#1151) ──
  DOC_AUTHORING_GRANT_REQUIRED: 403,
  PATH_TRAVERSAL_DENIED: 400,
  INDEX_MISSING: 404,
  INDEX_MALFORMED: 409,
  ENTRY_STALE: 409,
  ENTRY_GONE: 404,
  ENTRY_UNINDEXED: 409,

  // ── lib/v6/g3-medusa-isolation.js (#2986) ── matches #2986's own named
  // HTTP 403 code verbatim.
  MEDUSA_CROSS_PROJECT_DENIED: 403,

  // ── lib/v6/h1-branding-policy.js (#2987) ──
  UNKNOWN_BRANDING_KEY: 400,
  GIT_COMMIT_TRAILER_LOCKED_CLIENT_EXTERNAL: 403,
  DOC_ATTRIBUTION_FORBIDDEN_ON_APPLICATION_PATH: 403,

  // ── lib/v6/e1-project-charter-lifecycle.js (#2126) ──
  ALREADY_EXISTS: 409,
  VERSION_NOT_FOUND: 404,
  CHARTER_SUPERSEDED: 409,
  APPROVALS_INCOMPLETE: 409,
  INVALID_REQUIRED_ROLES: 400,

  // ── lib/v6/g1-github-integration.js / lib/providers/contract.js (#2990) ──
  CALLER_NOT_ADMITTED: 403,
  ACTION_NOT_ALLOWED: 400,
  BAD_IDEMPOTENCY_KEY: 400,
  BAD_DRAFT: 400,
  REPO_NOT_BOUND: 404,
  CONNECTION_MISSING: 404,
  CONNECTION_INVALID: 400,
  CONNECTION_REVOKED: 403,
  PROBE_UNAVAILABLE: 503,
  PROBE_EXPIRED: 403,
  IDENTITY_CHANGED: 403,
  REPOSITORY_ACCESS_LOST: 403,
  SCOPE_DRIFT: 403,
  TIER_NOT_APPROVED: 403,
  PERMISSION_MISSING: 403,
  ROLE_LEASE_REQUIRED: 403,
  MILESTONE_NOT_BOUND: 404,
  OPERATOR_APPROVAL_REQUIRED: 403,
  CREDENTIAL_UNAVAILABLE: 503,
  OUTCOME_UNKNOWN: 503,
  PREVIOUSLY_FAILED: 409,
  GITHUB_REJECTED: 422,
  BAD_SIGNATURE: 403,
  DELIVERY_DIGEST_CONFLICT: 409,
  REPO_INVALID: 400,
  INSTALLATION_ID_INVALID: 400,
  TOKEN_REF_INVALID: 400,
  BAD_DELIVERY_ID: 400,
  BAD_IDENTITY: 400,
  SECRET_UNAVAILABLE: 503,
  ALREADY_BOUND: 409,
  // Route-layer code (this car): the webhook's raw body failed strict
  // UTF-8 decoding before recordWebhookReceipt was ever called.
  INVALID_UTF8: 400,

  // ── v6.1.0 Wave 2 (Car V61-W2-ROUTES) ── grep -n "code: '" over
  // lib/v6/a2b-*.js, a3-*.js, c4-d2-*.js, f1-*.js, e6b-*.js.
  LATCHED: 409,
  NOT_LATCHED: 409,
  OPERATOR_REQUIRED: 403,
  REASON_REQUIRED: 400,
  VERSION_CONFLICT: 409,
  SCOPE_INVALID: 400,
  FLEET_HAS_NO_MEMBER_PROJECTS: 409,
  UNKNOWN_PROFILE: 400,
  UNKNOWN_SERVICE: 400,
  SAFETY_FLOOR_IMMUTABLE: 403,
  UNKNOWN_PLACEMENT_MODE: 400,
  UNKNOWN_STRATEGY: 400,
  NO_APPROVED_WORK: 409,
  NO_ELIGIBLE_PLACEMENT: 409,
  VERSION_INVALID: 400,
  VERSION_NOT_COVERED: 404,
  SECTION_NOT_FOUND: 404,
  // Route-layer codes (this car).
  KB_UNAVAILABLE: 503,
  INVALID_SAMPLES: 400,
  RUN_NOT_IN_PROJECT: 404,
  UNPUBLISHED_WALKTHROUGH: 409,

  // ── v6.2.0 Wave 2 (Car V62-W2-ROUTES): lib/v6/g4-external-advisor.js refusals.
  RATE_LIMIT: 429,
  DAILY_BUDGET: 429,
  PROJECT_SCOPE_DENIED: 403,
  PROTECTED_ROOT: 403,
  SYMLINK_DENIED: 403,
  HARDLINK_DENIED: 403
};

/**
 * Answer a v6 module's `{ok, code, ...}` result over HTTP: the whole result
 * on success, or the mapped status with `code`/a readable message on
 * failure. Any OTHER field the result carries (e.g. incident-registry's
 * `step()` returning a real incident `id` alongside `ok: false` for an
 * unverified remediation attempt) rides along as `extra` — a non-2xx
 * response must not silently drop information a caller needs just because
 * the attempt itself did not succeed. The one place every v6 route in this
 * section ends.
 * @param {http.ServerResponse} res
 * @param {{ok: boolean, code: string}} result
 * @param {number} [successStatus] - Defaults to 200; a route that just
 *   created something passes 201.
 * @returns {void}
 */
function _v6Respond(res, result, successStatus = 200) {
  if (result.ok) return jsonResponse(res, successStatus, result);
  const status = V6_STATUS_BY_CODE[result.code] || 400;
  const { ok: _ok, code: _code, ...extra } = result;
  errorResponse(res, status, `v6 request refused: ${result.code}`, result.code, Object.keys(extra).length ? extra : undefined);
}

/** `body` when it is a plain JSON object, else `{}` — every v6 handler reads optional fields through this rather than assuming the parser handed back an object. */
function _v6Body(body) {
  return (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
}

/**
 * Answer a v6 module's `{allowed, code?}` result over HTTP — the shape
 * `lib/v6/b2-conversation-layer.js#checkInterruptSupport`,
 * `lib/v6/e1-doc-planes-context-compiler.js#checkWriteBoundary`, and
 * `lib/v6/g3-medusa-isolation.js#checkMedusaCrossProjectAccess` all share,
 * distinct from `_v6Respond`'s `{ok, code}`.
 * @param {http.ServerResponse} res
 * @param {{allowed: boolean, code?: string}} result
 * @param {number} [successStatus]
 * @returns {void}
 */
function _v6RespondAllowed(res, result, successStatus = 200) {
  if (result.allowed) return jsonResponse(res, successStatus, result);
  const status = V6_STATUS_BY_CODE[result.code] || 403;
  errorResponse(res, status, `v6 request refused: ${result.code}`, result.code);
}

const v6Db = () => store.getDb();

/**
 * Resolve the CALLING operator's own identity, the same fallback
 * `POST /api/v6/projects/:id/g1-approvals` already established: never a
 * client-supplied body field (that would let any caller claim to be
 * anyone), always the real signed-in session. Shared here because the
 * charter approval/revocation routes and the G1 outbox route need the
 * identical P08-adjacent guarantee — "this project records WHO acted,
 * and that identity is never a request-body claim."
 * @param {http.IncomingMessage} req
 * @returns {{actor: string}|null} `null` when no signed-in operator session exists.
 */
function _v6RequireSignedInActor(req) {
  const session = req.tcSession || _gateIdentity(req, req.socket, '/api/v6/projects').session;
  if (!session || session.userId == null) return null;
  return { actor: String(session.username || session.userId) };
}

/**
 * This car's one concrete provider adapter, constructed once rather than
 * per-request -- `createGithubProvider()` holds no per-call state, so a
 * singleton is strictly an allocation saving, never a correctness
 * concern (contrast with `createG1Writer`, which closes over `db`/
 * `secretStore` and is deliberately constructed fresh per call below).
 */
const _v6GithubProvider = providerContract.createGithubProvider();

/**
 * Minimal environment-variable-backed secret reference resolver for the
 * G1 writer (#2990's `secretStore` dependency). No dedicated secret-store
 * module exists anywhere in this codebase yet (confirmed: nothing else
 * matches `secretStore`/`secret_ref` outside this car's own new files) —
 * rather than invent one as a NEW file (out of this car's server.js-only
 * envelope) or silently fabricate a credential, this resolves a
 * `vault:<name>` reference to `process.env.TC_VAULT_<NAME>` (dashes and
 * dots folded to underscores, uppercased), which an operator sets through
 * their own process environment exactly as they already do for every
 * other credential this server reads from `process.env`. A future car
 * can replace this with a real file-backed/vault-backed store without
 * changing `lib/v6/g1-github-integration.js`'s own `{get(ref)}` contract
 * at all.
 * @type {{get(ref: string): string|null}}
 */
const _v6GithubSecretStore = {
  get(ref) {
    if (typeof ref !== 'string' || !/^vault:[A-Za-z0-9_-]+$/.test(ref)) return null;
    const envName = `TC_VAULT_${ref.slice('vault:'.length).toUpperCase().replace(/[.-]/g, '_')}`;
    const value = process.env[envName];
    return typeof value === 'string' && value.length >= 16 ? value : null;
  }
};

/**
 * A stable fingerprint of a probe's identity/kind/permissions/
 * repositories — `lib/providers/contract.js`'s own `_githubFingerprint`
 * is not exported (it is private to that module's `testConnection`), so
 * this reproduces the identical shape rather than reaching into the
 * module's internals; both must stay byte-for-byte the same comparison
 * or `testConnection`'s drift check below would disagree with what this
 * route itself just computed.
 * @param {{identity: string, kind: string, permissions: string[], repositories: string[]}} probe
 * @returns {string}
 */
function _v6GithubProbeFingerprint(probe) {
  return JSON.stringify({
    identity: probe.identity, kind: probe.kind,
    permissions: [...probe.permissions].sort(), repositories: [...probe.repositories].sort()
  });
}

/**
 * Server-side capability probe against the REAL GitHub API, using the
 * bound credential — never the caller's own claimed `body.probe`
 * (Ruling A610-PR3020-R1-HOLD-RECONCILED item 3 / PRR-B 7c377db9: "do not
 * trust caller-supplied b.probe.permissions/expectedFingerprint").
 * `GET /repos/{repo}` returns a `permissions` object describing the
 * AUTHENTICATED caller's own access level on that exact repo — real,
 * verified scope, not a self-report. This probe is deliberately scoped to
 * classic PATs only (`kind: "classic"`): GitHub documents `permissions`
 * there as only the `{pull, triage, push, maintain, admin}` booleans,
 * never a fine-grained per-permission string, and a non-classic token
 * (a GitHub App installation token) omits the `X-OAuth-Scopes` response
 * header entirely on this exact endpoint — its real permission set lives
 * on `GET /app/installations/{id}`, which GitHub requires an App-level
 * JWT to call, NOT the bound bearer token this probe has (PRR-A 58f0669d
 * / PRR-B 9e55f0db, Ruling A614: a Round 5 attempt to read that endpoint
 * with the bound token was wrong and reverted). A missing
 * `X-OAuth-Scopes` header therefore fails this probe closed rather than
 * inferring anything from `perms.push` alone.
 * @param {string} token
 * @param {string} repo
 * @returns {Promise<{identity: string, kind: string, permissions: string[], repositories: string[], expiresAt: number}|null>}
 *   `null` on any probe failure — the caller fails closed on that.
 */
async function _v6ProbeGithubConnection(token, repo) {
  let response;
  try {
    response = await fetch(`https://api.github.com/repos/${repo}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'TangleClaw-v6' },
      signal: AbortSignal.timeout(15000)
    });
  } catch {
    return null;
  }
  if (response.status !== 200) return null;
  let body;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  const perms = body && body.permissions;
  if (!perms || typeof perms !== 'object') return null;

  // A non-classic token omits this header entirely on `GET /repos` —
  // fail closed rather than fall back to `perms.push` alone, which
  // GitHub never documents as proof of issues/PR/contents/admin write
  // for any token kind (Ruling A612/A613/A614).
  const rawScopes = typeof response.headers?.get === 'function' ? response.headers.get('x-oauth-scopes') : null;
  if (typeof rawScopes !== 'string') return null;
  const scopes = rawScopes.split(',').map((s) => s.trim()).filter(Boolean);
  // GitHub sends `X-OAuth-Scopes: ""` (present, but empty) on fine-
  // grained/App token responses — the header's mere PRESENCE is not
  // enough to prove this is a classic PAT; it must actually name scopes
  // (Ruling A614 correction, PRR-A c143e69d / PRR-B 7d3aeb87).
  if (scopes.length === 0) return null;
  const hasClassicWriteScope = scopes.includes('repo') || (body.private === false && scopes.includes('public_repo'));
  const classicWrite = perms.push === true && hasClassicWriteScope;
  // A repo can have its issue tracker disabled entirely (`has_issues:
  // false`); classic `push` never implies `issues:write` in that case,
  // since there is no tracker for the token to write to (Ruling A612
  // item 1).
  const classicIssuesWrite = classicWrite && body.has_issues !== false;
  // `administration:write` requires the full `repo` scope specifically —
  // `public_repo` alone never grants admin/destructive access even on a
  // public repository (Ruling A614 item 1).
  const classicAdminWrite = perms.admin === true && scopes.includes('repo');

  const permissions = [];
  if (perms.pull) permissions.push('contents:read', 'checks:read');
  if (classicWrite) permissions.push('contents:write');
  if (classicIssuesWrite) permissions.push('issues:write');
  if (classicWrite) permissions.push('pull_requests:write');
  if (classicAdminWrite) permissions.push('administration:write');

  // Honor the token's OWN real expiry when GitHub reports one, capped to a
  // conservative 5-minute ceiling even when the token itself lives much
  // longer — re-probed by _v6RefreshGithubProbeIfExpired before every
  // admission, so a long-lived token's permissions are never trusted
  // stale for more than 5 minutes (PRR-A/B, Ruling A613/A614 item 2). A
  // header present but unparseable, or already in the past, fails the
  // probe outright rather than silently falling back to the 5-minute
  // default; an ABSENT header (no claim from GitHub either way) still
  // gets the conservative 5-minute default.
  const expirationHeader = typeof response.headers?.get === 'function' ? response.headers.get('github-authentication-token-expiration') : null;
  const now = Date.now();
  const ttlCap = now + 5 * 60 * 1000;
  let expiresAt = ttlCap;
  // A truthy check here would silently accept a PRESENT-but-empty
  // `github-authentication-token-expiration: ""` header as "absent" and
  // fall through to the 5-minute default, the same presence-vs-content
  // gap just fixed for `X-OAuth-Scopes` above — an empty value must fail
  // closed too, not be treated as no claim at all.
  if (expirationHeader !== null && expirationHeader !== undefined) {
    const headerExpiresAt = Date.parse(String(expirationHeader).trim());
    if (!Number.isFinite(headerExpiresAt) || headerExpiresAt <= now) return null;
    expiresAt = Math.min(headerExpiresAt, ttlCap);
  }

  return {
    identity: typeof body.full_name === 'string' ? body.full_name : repo,
    kind: 'classic',
    permissions: Array.from(new Set(permissions)),
    repositories: [repo],
    expiresAt
  };
}

/**
 * Re-probe and persist a project's GitHub connection if its stored probe
 * has expired, so an otherwise-valid connection does not become
 * permanently unusable once its probe's own expiry passes (PRR-B
 * 04561f29 Round 4 item 2) — without this, `admit()`'s own
 * `testConnection` drift check would fail closed with `PROBE_EXPIRED`
 * forever, since nothing else ever refreshes `v6_github_connections`'
 * stored probe. Called before every admission; a no-op when the stored
 * probe is still fresh, and a silent no-op (leaving the stale probe for
 * `admit()` to fail closed on, honestly) when the re-probe itself fails —
 * never fabricates a fresh-looking probe from a failed attempt.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @returns {Promise<void>}
 */
async function _v6RefreshGithubProbeIfExpired(db, projectId) {
  const row = db.prepare('SELECT * FROM v6_github_connections WHERE project_id = ?').get(projectId);
  if (!row) return;
  let connection, probe;
  try {
    connection = JSON.parse(row.connection_json);
    probe = JSON.parse(row.probe_json);
  } catch {
    return;
  }
  if (connection.revokedAt) return;
  if (Number.isFinite(probe.expiresAt) && probe.expiresAt > Date.now()) return;
  const token = _v6GithubSecretStore.get(connection.tokenRef);
  if (typeof token !== 'string') return;
  const freshProbe = await _v6ProbeGithubConnection(token, connection.repo);
  if (!freshProbe) return;
  // `connection.expectedFingerprint` is deliberately left untouched: it is
  // the ONLY record of what was approved when the connection was created,
  // and `admit()`'s own `testConnection` drift check compares the freshly
  // re-probed permissions against it. Overwriting it here would make a
  // permission downgrade since approval invisible forever (Architect
  // Ruling A612 item 2) -- only probe_json, the live capability reading,
  // is refreshed.
  db.prepare('UPDATE v6_github_connections SET probe_json = ? WHERE project_id = ?')
    .run(JSON.stringify(freshProbe), projectId);
}

/**
 * External GitHub webhook ingress (#2990 Deliverable 1's webhook-receipt
 * half). Handled OUTSIDE the generic `route()`/`matchRoute()`/`parseBody()`
 * dispatch on purpose: `parseBody` always decodes a body via a lossy
 * `Buffer.toString('utf8')` (silently substituting U+FFFD for invalid
 * bytes) before any route handler ever sees it, and always `JSON.parse`s
 * it before a route-specific check can run — both of which make exact
 * HMAC verification over the TRUE raw bytes, and the strict UTF-8 check
 * PRR-A's review specifically asked for, impossible through that path
 * (PRR-A f6ad8229: "validate that the raw webhook body is valid UTF-8...
 * BEFORE calling recordWebhookReceipt so distinct invalid-UTF8 byte
 * payloads can never collide under String(rawBody)"). This function reads
 * the exact raw bytes itself, decodes them strictly, and only then
 * verifies/dedupes via `lib/v6/g1-github-integration.js#recordWebhookReceipt`
 * and `lib/providers/contract.js`'s own pure functions.
 *
 * No launch-binding/CSRF/session gate applies here — GitHub is an
 * external caller with no TangleClaw session at all; its OWN
 * authentication is the HMAC signature this function verifies.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @returns {Promise<void>}
 */
async function _handleGithubWebhook(req, res) {
  const MAX_WEBHOOK_BYTES = 1024 * 1024;
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_WEBHOOK_BYTES) return errorResponse(res, 413, 'Webhook body too large', 'BODY_TOO_LARGE');
      chunks.push(chunk);
    }
  } catch {
    return errorResponse(res, 400, 'Failed to read webhook body', 'BAD_BODY');
  }
  const rawBuf = Buffer.concat(chunks);

  // Strict UTF-8 decode BEFORE anything else touches the bytes, so two
  // distinct invalid-byte payloads can never collide under a later lossy
  // String(rawBuf) — `fatal: true` throws rather than substituting U+FFFD.
  // `ignoreBOM: true` (PRR-A 5039bb93): WITHOUT it, TextDecoder silently
  // drops a leading UTF-8 BOM, which would make this string re-encode to
  // fewer bytes than GitHub actually signed — the HMAC below is computed
  // over `rawText`, so a dropped BOM would make a genuinely-signed
  // BOM-prefixed delivery fail verification for a reason that has
  // nothing to do with the signature itself. The explicit round-trip
  // check just below is the general form of the same guarantee: whatever
  // the decoder did, re-encoding `rawText` must reproduce the EXACT bytes
  // received, or HMAC verification is being run against something other
  // than what was actually sent.
  let rawText;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBuf);
  } catch {
    return errorResponse(res, 400, 'Webhook body is not valid UTF-8', 'INVALID_UTF8');
  }
  if (!Buffer.from(rawText, 'utf8').equals(rawBuf)) {
    return errorResponse(res, 400, 'Webhook body did not decode losslessly', 'INVALID_UTF8');
  }

  // A leading BOM is stripped ONLY for JSON parsing (RFC 8259 says a
  // receiver MAY ignore one; V8's JSON.parse does not, so a genuinely
  // BOM-prefixed delivery would otherwise fail here for a reason that has
  // nothing to do with its content) — `rawText` itself, BOM intact, is
  // still what gets hashed/HMAC-verified below, since that is the exact
  // bytes GitHub actually signed.
  const jsonText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  let payload;
  try {
    payload = JSON.parse(jsonText);
  } catch {
    return errorResponse(res, 400, 'Webhook body is not valid JSON', 'INVALID_REQUEST');
  }

  const identity = _v6GithubProvider.normalizeInboundEvent({ headers: req.headers, payload });
  if (!identity.ok) {
    return errorResponse(res, V6_STATUS_BY_CODE[identity.code] || 400, `v6 request refused: ${identity.code}`, identity.code);
  }

  const binding = v6Db().prepare('SELECT * FROM v6_bindings WHERE repo = ? AND installation_id = ?')
    .get(identity.repo, identity.installationId);
  if (!binding) return errorResponse(res, 403, 'No project is bound to this repo/installation', 'REPO_NOT_BOUND');

  const secret = _v6GithubSecretStore.get(binding.secret_ref);
  if (typeof secret !== 'string') return errorResponse(res, 503, 'Webhook secret unavailable', 'SECRET_UNAVAILABLE');

  const result = g1Github.recordWebhookReceipt(v6Db(), {
    deliveryId: identity.deliveryId, projectId: binding.project_id, repo: identity.repo,
    installationId: identity.installationId, rawBody: rawText, signatureHeader: req.headers['x-hub-signature-256'],
    secret, outcome: identity.eventType || 'received', provider: _v6GithubProvider
  });
  if (!result.ok) {
    return errorResponse(res, V6_STATUS_BY_CODE[result.code] || 400, `v6 request refused: ${result.code}`, result.code);
  }
  jsonResponse(res, 202, result);
}

/**
 * Verify `(params.sessionId, params.id)` names a real session belonging to
 * that project, before any B2/D1 session-scoped route reads or writes
 * through it — PRR-A/Arc R1 HOLD (Ruling A581-PR3016-R1-HOLD-RECONCILED):
 * without this, a caller could name any session id alongside any project
 * id in the URL and the two were never cross-checked against each other.
 * @param {http.ServerResponse} res
 * @param {{id: string, sessionId: string}} params
 * @returns {boolean} true when the session exists and belongs to the project
 */
function _v6RequireProjectSession(res, params) {
  const db = v6Db();
  // Ruling A589-PR3016-R4-HOLD-RECONCILED's "opportunistic request-hook
  // flush": every B2/D1 session-scoped route passes through here first, so
  // a request arriving between the background retry's own ticks (see
  // _v6WalCheckpointTruncate) gets a free chance to clear a pending WAL
  // truncation sooner, with no wait of its own.
  _v6FlushPendingWalCheckpoint(db);
  const row = db.prepare('SELECT id FROM sessions WHERE id = ? AND project_id = ?')
    .get(Number(params.sessionId), Number(params.id));
  if (!row) {
    errorResponse(res, 404, `Session ${params.sessionId} not found for project ${params.id}`, 'NOT_FOUND');
    return false;
  }
  return true;
}

/**
 * Secret-shaped substrings a conversation event's `content` must never
 * reach SQLite/SSE carrying verbatim — PRR-A/PRR-B R1 HOLD (Ruling
 * A581-PR3016-R1-HOLD-RECONCILED). #2982's own text names
 * `lib/secret-redactor.js` for this; verified it does not exist anywhere
 * in this repo (grep, no match) and is not in this car's envelope either
 * way, so this is a denylist of known credential shapes (bearer tokens,
 * `sk-`/`gh*_`/`xox*-`/AKIA-prefixed keys, a labeled password/secret/
 * token/api-key assignment) scoped to THIS route only — a real, shared
 * `lib/secret-redactor.js` is future work, not a claim this comment
 * repeats without having checked.
 * @type {RegExp[]}
 */
const V6_SECRET_PATTERNS = Object.freeze([
  /Bearer\s+[A-Za-z0-9._\-+/=]+/gi,
  // PRR-A/PRR-B R2 HOLD (Ruling A585-PR3016-R2-HOLD-RECONCILED): Basic
  // auth credentials, same shape as Bearer above.
  /\bBasic\s+[A-Za-z0-9+/=]{8,}\b/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/gi,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/gi,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/gi,
  /\bAKIA[0-9A-Z]{16}\b/g,
  // PRR-A/PRR-B R2 HOLD: the value alternation tries a double-quoted,
  // then single-quoted, then bare-unquoted form in that order — the
  // original excluded `"`/`'` from the bare form's first character, so
  // `password="supersecret"` and `api_key: "sensitive-value"` matched
  // nothing at all and passed through unscrubbed.
  /(?:password|passwd|pwd|secret|token|api[_-]?key|client[_-]?secret|access[_-]?key)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,"'}\]]+)/gi
]);

/**
 * Scrub every known secret shape out of `raw`, replacing each match with
 * `[REDACTED]`.
 * @param {string} raw
 * @returns {string}
 */
function _v6RedactConversationContent(raw) {
  let scrubbed = raw;
  for (const pattern of V6_SECRET_PATTERNS) scrubbed = scrubbed.replace(pattern, '[REDACTED]');
  return scrubbed;
}

/**
 * DBs with an in-flight background WAL-TRUNCATE retry (Ruling
 * A589-PR3016-R4-HOLD-RECONCILED: "coalesced unrefd timer"). Coalesces
 * concurrent DELETE calls onto a single retry chain per db rather than
 * stacking one independent timer chain per call.
 * @type {Set<import('node:sqlite').DatabaseSync>}
 */
const _v6WalPendingDbs = new Set();

/**
 * If `db` has a pending WAL truncation, try once now — cheap, synchronous,
 * no wait of its own. Called from `_v6RequireProjectSession` (every B2/D1
 * session-scoped route's entry point) as Ruling A589's "opportunistic
 * request-hook flush": a request arriving between the background retry's
 * own ticks gets a free chance to clear it sooner.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {void}
 */
function _v6FlushPendingWalCheckpoint(db) {
  if (!_v6WalPendingDbs.has(db)) return;
  try {
    const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (r && Number(r.busy) === 0) _v6WalPendingDbs.delete(db);
  } catch {
    _v6WalPendingDbs.delete(db);
  }
}

/**
 * Checkpoint-TRUNCATE the WAL and report whether a concurrent reader
 * blocked it (ADR 0026 §3.4.4 item 1: "report walCheckpointPending: true if
 * blocked by a concurrent reader and checkpoint on release"). A blocked
 * checkpoint coalesces onto (at most one) unbounded, unref'd background
 * retry per db — Ruling A589-PR3016-R4-HOLD-RECONCILED: a reader held
 * longer than any fixed attempt budget must never cause the retry to give
 * up, since nothing else will ever truncate the WAL once this returns.
 *
 * This repo's own database runs in SQLite's default rollback-journal mode —
 * confirmed by grepping the whole codebase for `journal_mode`: nothing
 * anywhere sets `WAL`. Against a non-WAL database `wal_checkpoint` is a
 * harmless no-op that always reports `busy: 0, log: -1, checkpointed: -1`
 * (verified directly against a real `node:sqlite` `DatabaseSync`), so
 * `walCheckpointPending` is always `false` in production today; this only
 * does real work if the database is ever switched into WAL mode.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {boolean} walCheckpointPending
 */
function _v6WalCheckpointTruncate(db) {
  const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const pending = Boolean(row && Number(row.busy) > 0);
  if (pending) {
    if (!_v6WalPendingDbs.has(db)) {
      _v6WalPendingDbs.add(db);
      const retry = () => {
        try {
          const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
          if (r && Number(r.busy) > 0) {
            setTimeout(retry, 25).unref();
          } else {
            _v6WalPendingDbs.delete(db);
          }
        } catch {
          // db closed/unavailable -- nothing left to retry against
          _v6WalPendingDbs.delete(db);
        }
      };
      setTimeout(retry, 25).unref();
    }
  } else {
    _v6WalPendingDbs.delete(db);
  }
  return pending;
}

/**
 * External engine transcripts a conversation-event deletion can never reach
 * (ADR 0026 §3.4.4 item 3). `sessionDir` prefers the session's own recorded
 * `launch_toplevel` (the real cwd a harness was actually invoked from,
 * confirmed in `lib/store/_schema.js`) over the project's nominal `path`,
 * per Architect Ruling A587-PR3016-R3-HOLD-RECONCILED — a session can launch
 * from a subdirectory or worktree the project row doesn't reflect.
 *
 * Claude/Codex resolve through the SAME `lib/transcript.js` adapter CC-4b
 * uses to snapshot them at wrap, scoped by that cwd + session timing — never
 * a blanket home-directory existence check (`fs.existsSync('~/.claude')`),
 * which would read as present on nearly every TangleClaw host regardless of
 * whether THIS session actually has a matching transcript. Aider has no
 * adapter there yet (`lib/transcript.js`'s own `aider: { resolve: () => null
 * }` stub, #2074 "implement when needed"), so this checks its documented
 * convention (`<project>/.aider.chat.history.md`) directly, without
 * expanding that module's own, differently-scoped envelope.
 * @param {string} sessionDir - `sessionRow.launch_toplevel || projectRow.path`
 * @param {{engineId: string, startedAt: string, endedAt: string}} session
 * @returns {string[]}
 */
function _v6ExternalTranscriptLocations(sessionDir, session) {
  if (!sessionDir) return [];
  const harness = transcript._normalizeHarness(session.engineId);
  if (harness === 'aider') {
    const aiderHistory = path.join(sessionDir, '.aider.chat.history.md');
    return fs.existsSync(aiderHistory) ? [aiderHistory] : [];
  }
  const resolved = transcript.resolve(harness, sessionDir, session);
  return resolved ? [resolved] : [];
}

// ── Operator trust bootstrap for authority-service.js/transition-ledger.js/
// incident-registry.js (Architect Ruling A546 part 1, the service-principal
// alternative to part 2 — see the section comment above) ──

/** The one workspace every lazily-bootstrapped legacy project shares, so a single service principal anchored to it can act across all of them. */
const V6_DEFAULT_WORKSPACE_ID = 'ws-default';
/** The one service principal every v6 operator route authorizes through. */
const V6_OPERATOR_SERVICE_PRINCIPAL = 'principal-v6-operator-service';

/**
 * Ensure `projectId` has a workspace mapping (Ruling A546 part 1): a
 * pre-seeded mapping from a test or a future car is left untouched; only a
 * project with none gets the shared default.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @returns {void}
 */
/**
 * Ensure `projectId` has a workspace mapping (Ruling A546 part 1): a
 * pre-seeded mapping from a test or a future car is left untouched; only a
 * project with none gets the shared default. PRR-A R1 / Ruling A549:
 * `trusted_project_workspaces.project_id` is a real FK to `projects(id)` —
 * check the project actually exists FIRST, so an unknown projectId answers
 * `null` instead of throwing a raw FK-constraint error.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @returns {string|null} The project's effective workspace id, or `null` when `projectId` does not exist.
 */
function _v6EnsureProjectWorkspace(db, projectId) {
  const existing = db.prepare('SELECT workspace_id FROM trusted_project_workspaces WHERE project_id = ?').get(projectId);
  if (existing) return existing.workspace_id;
  if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) return null;
  db.prepare('INSERT OR IGNORE INTO trusted_workspaces (id, name, created_at) VALUES (?, ?, ?)')
    .run(V6_DEFAULT_WORKSPACE_ID, 'Default Workspace', new Date().toISOString());
  db.prepare('INSERT OR IGNORE INTO trusted_project_workspaces (project_id, workspace_id) VALUES (?, ?)')
    .run(projectId, V6_DEFAULT_WORKSPACE_ID);
  return V6_DEFAULT_WORKSPACE_ID;
}

/**
 * Ensure a v6 operator service principal exists FOR `workspaceId`, holding
 * zero capability until {@link _v6EnsureOperatorGrant} grants it one. One
 * principal per workspace, not one global principal (PRR-A R1): `authorize`
 * scopes a caller by `principal.workspace_id === project.workspace_id`
 * exactly, so a single principal could satisfy that check for at most one
 * workspace — a project pre-mapped to a workspace other than the shared
 * default needs its own principal anchored there, not a scope mismatch.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} workspaceId
 * @returns {string} The service principal id for `workspaceId`.
 */
function _v6EnsureOperatorServicePrincipal(db, workspaceId) {
  const id = `${V6_OPERATOR_SERVICE_PRINCIPAL}-${workspaceId}`;
  if (!db.prepare('SELECT 1 FROM trusted_principals WHERE id = ?').get(id)) {
    db.prepare("INSERT OR IGNORE INTO trusted_principals (id, kind, workspace_id, created_at) VALUES (?, 'service', ?, ?)")
      .run(id, workspaceId, new Date().toISOString());
  }
  return id;
}

/**
 * Ensure the operator service principal holds `action` over `projectId` —
 * self-granted (there is no higher authority yet in this bootstrap), and a
 * no-op once the grant already exists.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} principalId
 * @param {number} projectId
 * @param {string} action
 * @returns {void}
 */
function _v6EnsureOperatorGrant(db, principalId, projectId, action) {
  const existing = db.prepare(
    "SELECT id FROM trusted_capability_grants WHERE principal_id = ? AND action = ? AND resource_type = 'project' AND resource_id = ? AND revoked_at IS NULL"
  ).get(principalId, action, String(projectId));
  if (existing) return;
  db.prepare(
    'INSERT INTO trusted_capability_grants (id, principal_id, action, resource_type, resource_id, granted_by, created_at) VALUES (?,?,?,?,?,?,?)'
  ).run(v6Crypto.randomUUID(), principalId, action, 'project', String(projectId), principalId, new Date().toISOString());
}

/**
 * The authorization bundle a v6 authority/transition/incident route needs
 * for one call: the project's workspace bootstrapped, the service
 * principal (scoped to that SAME workspace) provisioned and granted
 * `action` over it. Called only after `operatorProjectCaller` has already
 * proven the HTTP caller is the operator — this vouches for that same
 * operator, not a second identity.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @param {string} action
 * @returns {{principalId: string, auth: {authorize: Function}}|null} `null` when `projectId` does not exist.
 */
function _v6OperatorAuthorize(db, projectId, action) {
  const workspaceId = _v6EnsureProjectWorkspace(db, projectId);
  if (!workspaceId) return null;
  const principalId = _v6EnsureOperatorServicePrincipal(db, workspaceId);
  _v6EnsureOperatorGrant(db, principalId, projectId, action);
  return { principalId, auth: authorityService.createAuthorizationService(db) };
}

/**
 * {@link _v6OperatorAuthorize}, answering the route's 404 itself when
 * `projectId` does not exist, so every call site is one line.
 * @param {http.ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @param {string} action
 * @returns {{principalId: string, auth: {authorize: Function}}|null} `null` once this has already answered the response.
 */
function _v6RequireOperatorAuthz(res, db, projectId, action) {
  const authz = _v6OperatorAuthorize(db, projectId, action);
  if (!authz) errorResponse(res, 404, `Project "${projectId}" not found`, 'PROJECT_NOT_FOUND');
  return authz;
}

// ── C1: Logical Project Hierarchy (#2118) ──

route('POST', '/api/v6/logical-projects', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'create a logical project')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.createLogicalProject(v6Db(), { displayName: b.displayName, origin: b.origin }), 201);
});

route('GET', '/api/v6/logical-projects/:id', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a logical project')) return;
  const project = c1.getLogicalProject(v6Db(), params.id);
  if (!project) return errorResponse(res, 404, `Logical project "${params.id}" not found`, 'NOT_FOUND');
  jsonResponse(res, 200, project);
});

route('GET', '/api/v6/logical-projects/:id/hierarchy', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a logical project\'s hierarchy')) return;
  const hierarchy = c1.getHierarchy(v6Db(), params.id);
  if (!hierarchy) return errorResponse(res, 404, `Logical project "${params.id}" not found`, 'NOT_FOUND');
  jsonResponse(res, 200, hierarchy);
});

route('PATCH', '/api/v6/logical-projects/:id/state', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'change a logical project\'s state')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.setLogicalProjectState(v6Db(), { id: params.id, nextState: b.nextState }));
});

route('POST', '/api/v6/fleets', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'create a fleet')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.createFleet(v6Db(), {
    logicalProjectId: b.logicalProjectId, displayName: b.displayName,
    templateId: b.templateId, templateVersion: b.templateVersion
  }), 201);
});

route('GET', '/api/v6/fleets/:id', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a fleet')) return;
  const fleet = c1.getFleet(v6Db(), params.id);
  if (!fleet) return errorResponse(res, 404, `Fleet "${params.id}" not found`, 'NOT_FOUND');
  jsonResponse(res, 200, fleet);
});

route('PATCH', '/api/v6/fleets/:id/state', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'change a fleet\'s state')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.setFleetState(v6Db(), {
    id: params.id, logicalProjectId: b.logicalProjectId, nextState: b.nextState,
    expectedPolicyRevision: b.expectedPolicyRevision
  }));
});

route('POST', '/api/v6/resources', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'create a resource')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.createResource(v6Db(), {
    logicalProjectId: b.logicalProjectId, fleetId: b.fleetId, kind: b.kind,
    displayName: b.displayName, legacyProjectId: b.legacyProjectId
  }), 201);
});

route('GET', '/api/v6/resources/:id', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a resource')) return;
  const resource = c1.getResource(v6Db(), params.id);
  if (!resource) return errorResponse(res, 404, `Resource "${params.id}" not found`, 'NOT_FOUND');
  jsonResponse(res, 200, resource);
});

route('PATCH', '/api/v6/resources/:id/state', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'change a resource\'s desired state')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.setResourceDesiredState(v6Db(), {
    id: params.id, logicalProjectId: b.logicalProjectId, nextState: b.nextState,
    expectedRowVersion: b.expectedRowVersion
  }));
});

route('POST', '/api/v6/checkouts', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'create a checkout')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.createCheckout(v6Db(), {
    logicalProjectId: b.logicalProjectId, resourceId: b.resourceId, absolutePath: b.absolutePath,
    repositoryKey: b.repositoryKey, kind: b.kind, legacyProjectId: b.legacyProjectId
  }), 201);
});

route('PATCH', '/api/v6/checkouts/:id/state', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'change a checkout\'s state')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.setCheckoutState(v6Db(), { id: params.id, logicalProjectId: b.logicalProjectId, nextState: b.nextState }));
});

route('POST', '/api/v6/role-leases', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'propose a role lease')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.createRoleLease(v6Db(), {
    resourceId: b.resourceId, logicalProjectId: b.logicalProjectId, fleetId: b.fleetId,
    roleKey: b.roleKey, domainKey: b.domainKey, exclusive: b.exclusive === true,
    issuedByPrincipal: b.issuedByPrincipal, startsAt: b.startsAt, endsAt: b.endsAt
  }), 201);
});

route('POST', '/api/v6/role-leases/:id/close', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'close a role lease')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.closeRoleLease(v6Db(), { id: params.id, resourceId: b.resourceId, outcome: b.outcome }));
});

route('POST', '/api/v6/shared-assets', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'create a shared asset')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.createSharedAsset(v6Db(), {
    ownerProjectId: b.ownerProjectId, kind: b.kind, classification: b.classification,
    displayName: b.displayName, canonicalRef: b.canonicalRef, legacySharedDocumentId: b.legacySharedDocumentId
  }), 201);
});

route('POST', '/api/v6/asset-grants', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'grant shared-asset access')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.grantAssetAccess(v6Db(), {
    assetId: b.assetId, granteeProjectId: b.granteeProjectId, access: b.access,
    grantedByPrincipal: b.grantedByPrincipal, expiresAt: b.expiresAt
  }), 201);
});

route('POST', '/api/v6/asset-grants/:id/revoke', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'revoke a shared-asset grant')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.revokeAssetGrant(v6Db(), { id: params.id, assetId: b.assetId }));
});

route('POST', '/api/v6/authority-grants', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'mint an authority grant')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.grantAuthority(v6Db(), {
    principal: b.principal, logicalProjectId: b.logicalProjectId, fleetId: b.fleetId,
    operation: b.operation, limits: b.limits, expectedPolicyRevision: b.expectedPolicyRevision,
    issuedByPrincipal: b.issuedByPrincipal, expiresAt: b.expiresAt
  }), 201);
});

route('POST', '/api/v6/authority-grants/:id/revoke', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'revoke an authority grant')) return;
  const b = _v6Body(body);
  _v6Respond(res, c1.revokeAuthority(v6Db(), { id: params.id, logicalProjectId: b.logicalProjectId }));
});

route('GET', '/api/v6/legacy-projects/:legacyProjectId', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a legacy project\'s v6 mapping')) return;
  const view = v6Db().prepare('SELECT * FROM v6_legacy_project_view WHERE legacy_project_id = ?').get(params.legacyProjectId);
  if (!view) return errorResponse(res, 404, `Legacy project "${params.legacyProjectId}" has no v6 mapping`, 'NOT_FOUND');
  jsonResponse(res, 200, view);
});

// ── E5: Closed-Loop Kaizen Ledger (#2980) ──

/**
 * The v6 logical project ids a numeric TangleClaw (legacy) project is
 * entitled to act under (#3325 addendum, PRR-A R-Gate Round 1, BLOCKING 2):
 * resolved through `v6_legacy_project_view`, the one real mapping from a
 * `projects.id` to the v6 resource(s)/logical project(s) provisioned for
 * it (`lib/store/_schema.js`'s own auto-provisioning trigger). Empty when
 * this project has no v6 presence at all yet -- never a wildcard, and never
 * guessed from the numeric id itself (e.g. assuming `'lp-' || projectId`),
 * since a project can also belong to a multi-project fleet's own logical
 * project, not only its auto-provisioned one.
 *
 * Also includes every logical project id belonging to any OTHER project
 * that shares a `project_groups` membership with `projectId` (#3345
 * addendum, #3347: a Fleet PM/Observer bound session, e.g. TC-Lane-PM and
 * TC-Lane-Obsr both in TangleClaw-Shared, must be able to read/disposition
 * the whole fleet group's own Kaizen items, not only the ones provisioned
 * under its own single project). Delegates the actual resolution to
 * {@link module:lib/v6/e5-kaizen-ledger.resolveLogicalProjectIdsForLegacyProject}
 * (sibling car V668-W1-D/#3347's own fix for the identical need, merged
 * while this car was mid-build and independently verified before
 * delegating to it rather than keeping a second, slightly different copy
 * of the same `project_group_members` self-join query): this function's
 * own first draft duplicated that SQL inline, missing the `lp-N`-vs-bare-
 * numeric spelling ambiguity `e5`'s version already handles for
 * `kaizen_items.logical_project_id`, a column with no format check. One
 * producer of this capability, not two that can silently drift apart.
 * @param {number} projectId
 * @returns {string[]}
 */
function _v6LogicalProjectIdsForLegacyProject(projectId) {
  return e5.resolveLogicalProjectIdsForLegacyProject(v6Db(), projectId);
}

/**
 * Admit the operator, the Project Master, or any bound project session to a
 * Kaizen ledger route (#3324), and say which logical project id(s) that
 * caller may act under (#3325 addendum, PRR-A R-Gate Round 1, BLOCKING 2):
 * Gate 4 ingestion and Gate 0 disposition are driven by `tc kaizen` from
 * Obsr/PM sessions, not only the operator dashboard, so this family cannot
 * gate on {@link operatorProjectCaller}'s operator-only need -- but a bound
 * project session is not thereby trusted with every OTHER project's items
 * on this (global, project-agnostic) ledger; each route below checks the
 * returned scope against the item/body it is about to read or write.
 * Writes `res` and returns `null` only when the caller may not use this
 * route family at all (an unbound or invalid caller, via
 * {@link operatorProjectCaller}'s own refusal); a project session with no
 * v6 presence yet (`allowedLogicalProjectIds` empty) still passes this gate
 * -- it can simply act on nothing, which the per-item check enforces. Named
 * to end in `Caller` and returns a value a bare `if (!scope) return;`
 * reads correctly (truthy object or `null`, never `{ok: false}`) so this
 * route family's guard matches the same closed-world grammar
 * `test/v6-master-release-qualification.test.js`'s static route-security
 * check requires of every `/api/v6` route's first statement.
 * @param {http.IncomingMessage} req - The request
 * @param {http.ServerResponse} res - The response, written only on refusal
 * @param {string} action - What the route does
 * @returns {{allowedLogicalProjectIds: (string[]|null)}|null}
 *   `allowedLogicalProjectIds` is `null` for the operator/Master (every
 *   item, unrestricted), else the bound project's own resolved ids.
 */
function kaizenScopeCaller(req, res, action) {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER) {
    return { allowedLogicalProjectIds: null };
  }
  if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
    return { allowedLogicalProjectIds: _v6LogicalProjectIdsForLegacyProject(access.projectId) };
  }
  operatorProjectCaller(req, res, action);
  return null;
}

/**
 * Whether a kaizen-scoped caller (as {@link kaizenScopeCaller} resolved it) may
 * act on `logicalProjectId` (#3325 addendum, PRR-A R-Gate Round 1, BLOCKING
 * 2). `null` for `allowed` means unrestricted (the operator/Master); an
 * array requires exact membership, including when `logicalProjectId` itself
 * is not a string (an item/request naming no project at all is nobody's to
 * claim by membership -- only the operator/Master may touch it).
 * @param {string[]|null} allowed
 * @param {*} logicalProjectId
 * @returns {boolean}
 */
function _v6KaizenOwns(allowed, logicalProjectId) {
  if (allowed === null) return true;
  return typeof logicalProjectId === 'string' && allowed.includes(logicalProjectId);
}

/**
 * Fetch a Kaizen item and verify the caller's scope owns it (#3325 addendum,
 * PRR-A R-Gate Round 1, BLOCKING 2) -- folds "no such item" and "found, but
 * not this caller's project" into the same 404 the sibling wave-run route
 * (`GET /api/v6/projects/:id/wave-runs/:runId`) already uses for the
 * identical reason, under two distinct codes, so neither answer by itself
 * confirms which case it was. Writes `res` and returns null on either
 * refusal.
 * @param {http.ServerResponse} res
 * @param {string} id
 * @param {string[]|null} allowedLogicalProjectIds
 * @returns {object|null}
 */
function _v6RequireOwnedKaizenItem(res, id, allowedLogicalProjectIds) {
  const item = e5.getItem(v6Db(), id);
  if (!item) {
    errorResponse(res, 404, `Kaizen item "${id}" not found`, 'NOT_FOUND');
    return null;
  }
  if (!_v6KaizenOwns(allowedLogicalProjectIds, item.logical_project_id)) {
    errorResponse(res, 404, `Kaizen item "${id}" not found for this project`, 'ITEM_NOT_IN_PROJECT');
    return null;
  }
  return item;
}

route('POST', '/api/v6/kaizen/items', (req, res, _params, body) => {
  const scope = kaizenScopeCaller(req, res, 'detect a Kaizen item');
  if (!scope) return;
  const b = _v6Body(body);
  if (!_v6KaizenOwns(scope.allowedLogicalProjectIds, b.logicalProjectId)) {
    return errorResponse(res, 403, 'logicalProjectId must be one of your own project\'s v6 logical projects', 'FORBIDDEN');
  }
  _v6Respond(res, e5.detectItem(v6Db(), {
    originSprint: b.originSprint, findingId: b.findingId, defectCategory: b.defectCategory,
    rootCause: b.rootCause, originEvidenceRefs: b.originEvidenceRefs, correctiveActionSpec: b.correctiveActionSpec,
    ownerRole: b.ownerRole, ownerLane: b.ownerLane, linkedIssueId: b.linkedIssueId, linkedPrId: b.linkedPrId,
    linkedRuleId: b.linkedRuleId, verificationClass: b.verificationClass, targetMetric: b.targetMetric,
    logicalProjectId: b.logicalProjectId
  }), 201);
});

route('GET', '/api/v6/kaizen/items/:id', (req, res, params) => {
  const scope = kaizenScopeCaller(req, res, 'read a Kaizen item');
  if (!scope) return;
  const item = _v6RequireOwnedKaizenItem(res, params.id, scope.allowedLogicalProjectIds);
  if (!item) return;
  jsonResponse(res, 200, item);
});

route('GET', '/api/v6/kaizen/items/:id/measurements', (req, res, params) => {
  const scope = kaizenScopeCaller(req, res, 'read a Kaizen item\'s measurements');
  if (!scope) return;
  if (!_v6RequireOwnedKaizenItem(res, params.id, scope.allowedLogicalProjectIds)) return;
  jsonResponse(res, 200, e5.listMeasurements(v6Db(), params.id));
});

// CRITICAL (Charter A512 checklist (g)): a transition to 'Effectiveness
// Measured' or 'Closed' is dispatched to markProvenEffective/closeItem, NOT
// to advanceLifecycle directly — advanceLifecycle itself refuses both
// (Architect Ruling A535, PR #3009) precisely so no caller, HTTP included,
// can reach either state without the 4-Class proof rules/close precondition
// actually running.
route('PATCH', '/api/v6/kaizen/items/:id/state', (req, res, params, body) => {
  const scope = kaizenScopeCaller(req, res, 'change a Kaizen item\'s lifecycle state');
  if (!scope) return;
  if (!_v6RequireOwnedKaizenItem(res, params.id, scope.allowedLogicalProjectIds)) return;
  const b = _v6Body(body);
  let result;
  if (b.nextState === 'Effectiveness Measured') result = e5.markProvenEffective(v6Db(), { id: params.id });
  else if (b.nextState === 'Closed') result = e5.closeItem(v6Db(), { id: params.id });
  else result = e5.advanceLifecycle(v6Db(), { id: params.id, nextState: b.nextState });
  _v6Respond(res, result);
});

route('POST', '/api/v6/kaizen/items/:id/measurements', (req, res, params, body) => {
  const scope = kaizenScopeCaller(req, res, 'record a Kaizen measurement');
  if (!scope) return;
  if (!_v6RequireOwnedKaizenItem(res, params.id, scope.allowedLogicalProjectIds)) return;
  const b = _v6Body(body);
  _v6Respond(res, e5.recordMeasurement(v6Db(), {
    kaizenId: params.id, sprintVersion: b.sprintVersion, measurementKind: b.measurementKind,
    passed: b.passed, recurrenceCount: b.recurrenceCount, metricValue: b.metricValue,
    baselineValue: b.baselineValue, evidenceRef: b.evidenceRef, notes: b.notes
  }), 201);
});

// Dry-run: answers whether the 4-Class proof rules would pass right now,
// without mutating anything — PATCH .../state is what actually commits.
route('POST', '/api/v6/kaizen/items/:id/evaluate-effectiveness', (req, res, params) => {
  const scope = kaizenScopeCaller(req, res, 'evaluate a Kaizen item\'s effectiveness');
  if (!scope) return;
  const item = _v6RequireOwnedKaizenItem(res, params.id, scope.allowedLogicalProjectIds);
  if (!item) return;
  _v6Respond(res, e5.canMarkProvenEffective(item, e5.listMeasurements(v6Db(), params.id)));
});

// PRR-B R1: markRegressed() itself only checks effectiveness_status, not
// lifecycle_state — a Closed item (lifecycle_state: 'Closed') can still
// carry effectiveness_status: 'PROVEN_EFFECTIVE' (closeItem never changes
// it), so without this check a Closed item could flip to REGRESSED and
// become invisible to gate0Feed (Closed is not a GATE0_OPEN_STATE) with no
// way to see or act on the regression. Refused here rather than in
// lib/v6/e5-kaizen-ledger.js, which this car's file envelope does not
// include.
route('POST', '/api/v6/kaizen/items/:id/mark-regressed', (req, res, params) => {
  const scope = kaizenScopeCaller(req, res, 'mark a Kaizen item regressed');
  if (!scope) return;
  const item = _v6RequireOwnedKaizenItem(res, params.id, scope.allowedLogicalProjectIds);
  if (!item) return;
  if (item.lifecycle_state === 'Closed') {
    return _v6Respond(res, { ok: false, code: 'INVALID_TRANSITION' });
  }
  _v6Respond(res, e5.markRegressed(v6Db(), { id: params.id }));
});

route('POST', '/api/v6/kaizen/items/:id/gate0-disposition', (req, res, params, body) => {
  const scope = kaizenScopeCaller(req, res, 'set a Kaizen item\'s Gate 0 disposition');
  if (!scope) return;
  if (!_v6RequireOwnedKaizenItem(res, params.id, scope.allowedLogicalProjectIds)) return;
  const b = _v6Body(body);
  _v6Respond(res, e5.setGate0Disposition(v6Db(), { id: params.id, disposition: b.disposition, rationale: b.rationale }));
});

route('GET', '/api/v6/kaizen/items', (req, res) => {
  const scope = kaizenScopeCaller(req, res, 'list Kaizen items');
  if (!scope) return;
  const query = parseQuery(reqUrl(req).search);
  const rows = typeof e5.listItems === 'function' ? e5.listItems(v6Db(), query) : e5.gate0Feed(v6Db(), { logicalProjectId: query.logicalProjectId || undefined });
  const visible = scope.allowedLogicalProjectIds === null
    ? rows : rows.filter((r) => _v6KaizenOwns(scope.allowedLogicalProjectIds, r.logical_project_id));
  jsonResponse(res, 200, visible);
});

route('GET', '/api/v6/kaizen/gate0-feed', (req, res) => {
  const scope = kaizenScopeCaller(req, res, 'read the Gate 0 Kaizen feed');
  if (!scope) return;
  const query = parseQuery(reqUrl(req).search);
  const rows = e5.gate0Feed(v6Db(), { logicalProjectId: query.logicalProjectId || undefined });
  const visible = scope.allowedLogicalProjectIds === null
    ? rows : rows.filter((r) => _v6KaizenOwns(scope.allowedLogicalProjectIds, r.logical_project_id));
  jsonResponse(res, 200, visible);
});

// ── Friction pings (#3551) ──

/**
 * Prove a friction-ping write is the operator's own, or refuse it. A request
 * carrying a launch binding is refused first, so no session can triage by
 * dressing its request up as the dashboard's. Triage is the operator's alone:
 * no server record names an Observer yet, and a project's name is not one.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res - Written on refusal.
 * @param {string} action - What the route does.
 * @returns {{clearance: string, actor: (string|null)}|null}
 */
function _v6KaizenPingOperator(req, res, action) {
  return _requireOperatorWriteExcludingLaunchBinding(req, res, {
    logEvent: 'Refused a friction ping write',
    logContext: { action },
    fallbackAction: action,
    sameOriginWhat: 'A friction ping write',
    unauthenticated: `Sign in to ${action}.`,
    machineClient: `Only the operator or a launched session may ${action}, and this local process is neither.`,
    openToken: `This install has no login, so a request to ${action} must carry the anti-forgery token its dashboard was issued. `
      + 'Reload the dashboard and try again.',
    gateUnsupported: (gateState) => `Nobody can ${action} while the login gate is "${gateState}".`
  });
}

/**
 * Answer a friction-ping result, with the module's own sentence on a refusal.
 * @param {http.ServerResponse} res
 * @param {object} result - From `lib/v6/e5-kaizen-pings.js`.
 * @param {number} [successStatus]
 * @returns {void}
 */
function _v6RespondPing(res, result, successStatus = 200) {
  if (result.ok) return jsonResponse(res, successStatus, result);
  if (result.retryAfterSeconds) res.setHeader('Retry-After', String(result.retryAfterSeconds));
  const { ok: _ok, code, ...extra } = result;
  errorResponse(res, V6_STATUS_BY_CODE[code] || 400, e5Pings.describeRefusal(result), code, extra);
}

route('POST', '/api/v6/kaizen/pings', (req, res, _params, body) => {
  const scope = kaizenScopeCaller(req, res, 'record a friction ping');
  if (!scope) return;
  const access = sharedDocsAccess.resolveAccess(req);
  let caller = { source: 'operator', projectId: null, sessionId: null, lane: null };
  if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
    const project = store.projects.get(access.projectId);
    caller = { source: 'session', projectId: access.projectId, sessionId: access.sessionId, lane: project ? project.name : null };
  } else if (!_v6KaizenPingOperator(req, res, 'record a friction ping')) {
    return;
  }
  _v6RespondPing(res, e5Pings.createPing(v6Db(), { caller, report: _v6Body(body) }), 201);
});

route('GET', '/api/v6/kaizen/pings', (req, res) => {
  const scope = kaizenScopeCaller(req, res, 'list friction pings');
  if (!scope) return;
  _v6RespondPing(res, e5Pings.listPings(v6Db(), {
    query: parseQuery(reqUrl(req).search), logicalProjectIds: scope.allowedLogicalProjectIds
  }));
});

route('POST', '/api/v6/kaizen/pings/:id/promote', (req, res, params, body) => {
  const scope = kaizenScopeCaller(req, res, 'promote a friction ping');
  if (!scope) return;
  const proof = _v6KaizenPingOperator(req, res, 'promote a friction ping');
  if (!proof) return;
  _v6RespondPing(res, e5Pings.promotePing(v6Db(), {
    id: params.id, fields: _v6Body(body), triagedBy: proof.actor || proof.clearance
  }), 201);
});

route('POST', '/api/v6/kaizen/pings/:id/dismiss', (req, res, params, body) => {
  const scope = kaizenScopeCaller(req, res, 'dismiss a friction ping');
  if (!scope) return;
  const proof = _v6KaizenPingOperator(req, res, 'dismiss a friction ping');
  if (!proof) return;
  _v6RespondPing(res, e5Pings.dismissPing(v6Db(), {
    id: params.id, reason: _v6Body(body).reason, triagedBy: proof.actor || proof.clearance
  }));
});

// ── Sprint Report Validator v3 (#2979) ──

// Sprint report HTML can run well past the kernel's 10 KB default (a real
// multi-version retrospective is commonly hundreds of KB), so this route
// overrides maxBodySize rather than making every other route pay for it.
route('POST', '/api/v6/sprint-reports/validate', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'validate a sprint report')) return;
  const b = _v6Body(body);
  if (typeof b.html !== 'string' || !b.html) {
    return errorResponse(res, 400, 'html must be a non-empty string', 'BAD_REQUEST');
  }
  const options = {};
  if (b.mode === 'retrospective') options.mode = 'retrospective';
  if (b.sourcesLock && typeof b.sourcesLock === 'object') options.sourcesLock = b.sourcesLock;
  if (b.roadmapData && typeof b.roadmapData === 'object') options.roadmapData = b.roadmapData;
  if (Array.isArray(b.corpus)) options.corpus = b.corpus;
  if (Array.isArray(b.legTexts)) options.legTexts = b.legTexts;
  if (Number.isSafeInteger(b.contaminationMinWords)) options.contaminationMinWords = b.contaminationMinWords;
  if (Array.isArray(b.priorLedgerSnapshot)) options.priorLedgerSnapshot = b.priorLedgerSnapshot;
  if (typeof b.version === 'string') options.version = b.version;
  const result = v3Validator.validateReport(b.html, options);
  jsonResponse(res, 200, result);
}, { maxBodySize: 2 * 1024 * 1024 });

// TangleLens grounded query API (#3428) and the audience question door.
// Handlers live in lib/tanglelens-routes.js. The page path is outside `/api/`,
// so handleRequest dispatches `GET /qa/:code` itself; the module exports the
// path test that both that dispatch and the session-gate exemption share.
// These paths are not staged into the static public export. The reports it
// answers from are the ones the public site serves, and nothing else (#4340).
const tanglelensRoutes = require('./lib/tanglelens-routes');
tanglelensRoutes.register({
  route,
  jsonResponse,
  errorResponse,
  resolveAccess: (req) => sharedDocsAccess.resolveAccess(req),
  published: require('./lib/tanglelens-reports').createPublishedReports({
    repo: 'Jason-Vaughan/TangleClaw',
    dir: () => path.join(tangleclawHome.baseDir(), 'tanglelens', 'reports'),
    log
  }),
  liveDemoToken: process.env.TANGLECLAW_LIVE_DEMO_TOKEN || '',
  repo: 'Jason-Vaughan/TangleClaw'
});

// ── Authority Service (#1149) ──
// getEffective/backfillProject/backfillAll/detectDrift take no `auth` —
// only setPolicy/mintLease/revokeLease/mintApproval/revokeApproval do, and
// go through _v6OperatorAuthorize.

route('GET', '/api/v6/projects/:id/authority/:key', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a project authority policy')) return;
  const projectId = Number(params.id);
  _v6Respond(res, authorityService.getEffective(v6Db(), projectId, params.key));
});

route('PUT', '/api/v6/projects/:id/authority/:key', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'write a project authority policy')) return;
  const projectId = Number(params.id);
  const b = _v6Body(body);
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'project.writePolicy');
  if (!authz) return;
  const { principalId, auth } = authz;
  _v6Respond(res, authorityService.setPolicy(v6Db(), {
    projectId, key: params.key, value: b.value, expectedVersion: b.expectedVersion,
    principalId, requestId: b.requestId || v6Crypto.randomUUID(), auth,
    // The route's own operatorProjectCaller check is the operator proof
    // setPolicy's own `operator`-writer-class fields (fleetCoordinator,
    // launchSequence.recoveryMode) require — a second, independent proof
    // inside the library would only re-ask the question this route already
    // answered.
    operatorProof: true
  }));
});

route('POST', '/api/v6/projects/:id/authority/backfill', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'backfill a project\'s authority policies')) return;
  _v6Respond(res, authorityService.backfillProject(v6Db(), Number(params.id)), 201);
});

route('GET', '/api/v6/projects/:id/authority-drift', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a project\'s authority drift')) return;
  const drift = authorityService.detectDrift(v6Db(), Number(params.id));
  jsonResponse(res, 200, { drift });
});

// Ruling A553-PR3010-R3-HOLD-P08-ROUND4-COSIGN: a lease's `actor` is the
// identity g1-approvals' P08 check later compares the approving operator
// against — a client-supplied `b.actor` would let a signed-in operator
// mint a lease under any name they choose and then approve it as a
// "different" actor. Same session-resolution fallback as g1-approvals.
route('POST', '/api/v6/projects/:id/g1-leases', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'mint a G1 lease')) return;
  const projectId = Number(params.id);
  const b = _v6Body(body);
  const session = req.tcSession || _gateIdentity(req, req.socket, '/api/v6/projects').session;
  if (!session || session.userId == null) {
    return _v6Respond(res, { ok: false, code: 'SIGNED_IN_OPERATOR_REQUIRED' });
  }
  const actor = String(session.username || session.userId);
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'g1.mintLease');
  if (!authz) return;
  const { principalId, auth } = authz;
  _v6Respond(res, authorityService.mintLease(v6Db(), {
    principalId, auth, projectId, actor, repo: b.repo,
    connectionEpoch: b.connectionEpoch, actions: b.actions, ttlMs: b.ttlMs
  }), 201);
});

route('POST', '/api/v6/projects/:id/g1-leases/:leaseId/revoke', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'revoke a G1 lease')) return;
  const projectId = Number(params.id);
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'g1.revokeLease');
  if (!authz) return;
  const { principalId, auth } = authz;
  _v6Respond(res, authorityService.revokeLease(v6Db(), { principalId, auth, projectId, leaseId: params.leaseId }));
});

// PRR-A R1+R2 (P08): a G1 approval records WHO approved it — operatorActor is
// not a claim the request body gets to make (a client-supplied role string
// is not authority, the same principle operatorProjectCaller itself rests
// on). The `signedInOperator` route option is deliberately NOT used here:
// the dispatcher enforces it only via req.tcSession, which the gate leaves
// null whenever authGate.standsDown() is true (#2378's own documented
// limit) — the exact fallback below (req.tcSession || _gateIdentity(...))
// exists so a real signed-in session still resolves under a stood-down
// gate, and the dispatcher-level option would refuse the request before
// this handler ever got the chance to apply it. P08 also requires the
// approval's minter be a DIFFERENT operator from whoever minted the G1
// lease it approves — authority-service.js's own module doc defers this
// cross-request identity check to this route layer, since the schema
// carries no column tying an approval back to its lease's minting actor.
route('POST', '/api/v6/projects/:id/g1-approvals', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'mint a G1 approval')) return;
  const projectId = Number(params.id);
  const b = _v6Body(body);
  const session = req.tcSession || _gateIdentity(req, req.socket, '/api/v6/projects').session;
  if (!session || session.userId == null) {
    return _v6Respond(res, { ok: false, code: 'SIGNED_IN_OPERATOR_REQUIRED' });
  }
  const operatorActor = String(session.username || session.userId);
  // Ruling A553-PR3010-R3-HOLD-P08-ROUND4-COSIGN: .get() only ever
  // inspects ONE row, so a second active lease for the same (project_id,
  // repo) — minted by a different actor — hid a matching one from view.
  // .all() over every active, unrevoked, unexpired lease for this exact
  // project+repo fixes that; an approval naming no such lease at all, or
  // a leaseId that doesn't match one of them, fails closed with 404 —
  // there is nothing live for this approval to concern.
  const activeLeases = v6Db().prepare(
    'SELECT id, actor FROM v6_g1_leases WHERE project_id = ? AND repo = ? AND revoked_at IS NULL AND expires_at > ?'
  ).all(projectId, String(b.repo || ''), Date.now());
  if (activeLeases.length === 0 || (b.leaseId != null && !activeLeases.some((l) => l.id === String(b.leaseId)))) {
    return _v6Respond(res, { ok: false, code: 'NOT_FOUND' });
  }
  if (activeLeases.some((l) => l.actor === operatorActor)) {
    return _v6Respond(res, { ok: false, code: 'DISTINCT_OPERATOR_REQUIRED' });
  }
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'g1.mintApproval');
  if (!authz) return;
  const { principalId, auth } = authz;
  _v6Respond(res, authorityService.mintApproval(v6Db(), {
    principalId, auth, projectId, operatorActor, action: b.action,
    repo: b.repo, targetDigest: b.targetDigest, ttlMs: b.ttlMs
  }), 201);
});

route('POST', '/api/v6/projects/:id/g1-approvals/:approvalId/revoke', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'revoke a G1 approval')) return;
  const projectId = Number(params.id);
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'g1.revokeApproval');
  if (!authz) return;
  const { principalId, auth } = authz;
  _v6Respond(res, authorityService.revokeApproval(v6Db(), { principalId, auth, projectId, approvalId: params.approvalId }));
});

// ── Transition Ledger & Reconciler (#2977) ──

route('POST', '/api/v6/projects/:id/transitions', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'begin a runtime transition')) return;
  const projectId = Number(params.id);
  const b = _v6Body(body);
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'runtime.createTransition');
  if (!authz) return;
  const { principalId, auth } = authz;
  const { request } = transitionLedger.createRuntimeTransitions(v6Db(), auth);
  _v6Respond(res, request({
    principalId, projectId, resourceId: b.resourceId, action: b.action,
    expectedGeneration: b.expectedGeneration, key: b.key, detail: b.detail
  }), 201);
});

route('POST', '/api/v6/projects/:id/transitions/:transitionId/settle', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'settle a runtime transition')) return;
  const projectId = Number(params.id);
  const b = _v6Body(body);
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'runtime.reconcile');
  if (!authz) return;
  const { principalId, auth } = authz;
  const { settle } = transitionLedger.createRuntimeTransitions(v6Db(), auth);
  _v6Respond(res, settle({ principalId, projectId, id: params.transitionId, state: b.state, evidence: b.evidence }));
});

// Reconciliation's five probes (SQLite, tmux, Git, PortHub, Medusa) are
// "production integration adapters this car does not provide" per
// transition-ledger.js's own doc comment — the caller (an orchestrator
// that has already gathered its own live observations) submits them as
// `observations.<surface>`, and each probe here just replays what was
// submitted; reconcile() itself still does the actual finding logic.
route('POST', '/api/v6/projects/:id/reconcile', async (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'reconcile a runtime resource')) return;
  const projectId = Number(params.id);
  const b = _v6Body(body);
  if (!b.resource || typeof b.resource !== 'object' || !b.resource.id) {
    return errorResponse(res, 400, 'resource (with an id) is required', 'BAD_REQUEST');
  }
  const observations = (b.observations && typeof b.observations === 'object') ? b.observations : {};
  const probes = {};
  for (const surface of transitionLedger.SURFACES) {
    probes[surface] = async () => observations[surface] || { status: 'unknown' };
  }
  const result = await transitionLedger.reconcile(b.resource, probes);
  const written = transitionLedger.persistFindings(v6Db(), projectId, b.resource.id, result);
  jsonResponse(res, 200, { ...result, written });
});

// ── Incident & Recovery Registry (#2978) ──

route('POST', '/api/v6/projects/:id/incidents', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'report runtime incident evidence')) return;
  const projectId = Number(params.id);
  const b = _v6Body(body);
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'runtime.recover');
  if (!authz) return;
  const { principalId, auth } = authz;
  const { step } = incidentRegistry.createRuntimeIncidents(v6Db(), auth);
  _v6Respond(res, step({
    principalId, projectId, fingerprint: b.fingerprint, generation: b.generation,
    action: b.action, health: b.health, evidence: b.evidence, verification: b.verification
  }), 201);
});

// ── V6 Train 2 Routes (BRIDGE-2b, Car V60-T2-W2-ROUTES) ──
//
// Live wiring for the seven Train 2 modules: the Native Conversation Layer
// (lib/v6/b2-conversation-layer.js, #2982), the telemetry header
// (lib/v6/b4-telemetry-header.js, #2983), the fleet template catalog
// (lib/v6/c2-fleet-templates.js, #2984), model attestation
// (lib/v6/d1-model-attestation.js, #2985), the 4-plane doc model
// (lib/v6/e1-doc-planes-context-compiler.js, #1151), the Medusa switchboard
// ACL (lib/v6/g3-medusa-isolation.js, #2986), and the branding/attribution
// policy (lib/v6/h1-branding-policy.js, #2987). Same house style as the
// Train 1 routes above: `operatorProjectCaller`, `_v6Body`, `_v6Respond`/
// `_v6RespondAllowed`, `jsonResponse`/`errorResponse` (from `lib/routes/
// _kernel.js`) — operator-actor identity, where one of these modules
// records it, is always read from `req.tcSession`, never a client-supplied
// body field, the same P08 principle BRIDGE-2's g1-approvals route holds.
//
// Several of these modules are deliberately decoupled from real
// persistence/collector wiring they do not yet have (documented in each
// module's own doc comment, flagged again at each route below) — this car
// mounts the route and calls the real function; wiring a module's data
// source into live infrastructure it does not already touch (real
// telemetry collectors for B4, `authority-service.js`'s `KEYS` registry
// for H1's branding keys, real project-creation code for G3's
// `defaultMedusaSettings`) is explicitly out of `server.js`'s own file
// envelope for this car and is flagged, not silently attempted.
//
// No SPA fallback route is added for #2981's B1 shell: it routes entirely
// on the location HASH (`#/projects/:id`, …), which the browser never
// sends to the server at all — there is nothing for a server-side
// fallback to catch.

// ── B2: Native Conversation Layer (#2982) ──

route('POST', '/api/v6/projects/:id/sessions/:sessionId/conversation/events', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'append a conversation event')) return;
  if (!_v6RequireProjectSession(res, params)) return;
  const b = _v6Body(body);
  // PRR-A/PRR-B R1 HOLD: scrub before persistence, server-side, never
  // trusting a client-supplied `redacted` claim — a caller that already
  // knows its content is secret-bearing could otherwise ship the raw
  // secret while asserting `redacted: true` and have this route believe it.
  const rawContent = b.content;
  const scrubbedContent = typeof rawContent === 'string' ? _v6RedactConversationContent(rawContent) : rawContent;
  const redacted = typeof rawContent === 'string' && scrubbedContent !== rawContent;
  _v6Respond(res, b2.appendEvent(v6Db(), {
    projectId: Number(params.id), sessionId: Number(params.sessionId), launchId: b.launchId, seq: b.seq,
    tier: b.tier, adapter: b.adapter, role: b.role, content: scrubbedContent,
    paneCursorWatermark: b.paneCursorWatermark, rollingLineSha256: b.rollingLineSha256, redacted
  }), 201);
});

route('GET', '/api/v6/projects/:id/sessions/:sessionId/conversation/events', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'replay conversation events')) return;
  if (!_v6RequireProjectSession(res, params)) return;
  const query = parseQuery(reqUrl(req).search);
  const events = b2.getEvents(v6Db(), {
    sessionId: Number(params.sessionId),
    sinceSeq: query.sinceSeq ? Number(query.sinceSeq) : 0,
    includeDeleted: query.includeDeleted === '1' || query.includeDeleted === 'true'
  });
  jsonResponse(res, 200, { events });
});

route('DELETE', '/api/v6/projects/:id/sessions/:sessionId/conversation/events/:eventId', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'delete a conversation event')) return;
  if (!_v6RequireProjectSession(res, params)) return;
  const db = v6Db();
  const eventRow = db.prepare(
    'SELECT id FROM conversation_events WHERE id = ? AND project_id = ? AND session_id = ? AND deleted_at IS NULL'
  ).get(Number(params.eventId), Number(params.id), Number(params.sessionId));
  if (!eventRow) return errorResponse(res, 404, 'Event not found', 'NOT_FOUND_OR_ALREADY_DELETED');
  let result = b2.softDeleteEvent(db, { id: Number(params.eventId), sessionId: Number(params.sessionId) });
  if (result.ok) {
    // PRR-A R1 HOLD: the soft-delete flag alone leaves the raw payload on
    // disk in plain SQLite storage — overwrite it so a deleted event's
    // actual content is gone, not merely hidden behind deleted_at.
    db.prepare('PRAGMA secure_delete = ON').all();
    db.prepare(
      'UPDATE conversation_events SET content = ?, rolling_line_sha256 = NULL WHERE id = ? AND project_id = ? AND session_id = ?'
    ).run('[DELETED]', Number(params.eventId), Number(params.id), Number(params.sessionId));
    // PRR-A/PRR-B R2 HOLD: PASSIVE checkpoints what it can without
    // blocking, but leaves the overwritten page in the WAL file itself
    // whenever a reader holds it back — TRUNCATE is the mode that
    // actually shrinks wal back to empty, so the pre-overwrite page
    // doesn't linger in a file this route's caller otherwise has no way
    // to inspect or force-clear later.
    const walCheckpointPending = _v6WalCheckpointTruncate(db);
    const residualLocations = walCheckpointPending ? ['sqlite:tangleclaw.db-wal'] : [];
    const sessionRow = db.prepare('SELECT engine_id, started_at, ended_at, launch_toplevel FROM sessions WHERE id = ?').get(Number(params.sessionId));
    const projectRow = db.prepare('SELECT path FROM projects WHERE id = ?').get(Number(params.id));
    if (sessionRow) {
      const sessionDir = sessionRow.launch_toplevel || (projectRow && projectRow.path);
      residualLocations.push(..._v6ExternalTranscriptLocations(sessionDir, {
        engineId: sessionRow.engine_id, startedAt: sessionRow.started_at, endedAt: sessionRow.ended_at
      }));
    }
    result = { ...result, walCheckpointPending, residual_locations: residualLocations };
  }
  _v6Respond(res, result);
});

// Deliberately NOT implementing `.../messages/:id/prioritize` (#2982
// deliverable 2's OTHER half): no lib/v6/*.js function backs it (the
// issue's own description, "zero signals sent," is pure request
// metadata with no module behind it), and inventing a route with no
// library logic to call would be fabrication, not wiring — flagged here
// rather than shipped as a placeholder.
route('POST', '/api/v6/projects/:id/conversation/interrupt', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'request an engine-verified interrupt')) return;
  const b = _v6Body(body);
  _v6RespondAllowed(res, b2.checkInterruptSupport(b.engineProfile || null));
});

route('GET', '/api/v6/conversation/adapter-tier/:adapter', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'classify a conversation adapter tier')) return;
  jsonResponse(res, 200, { adapter: params.adapter, tier: b2.classifyAdapterTier(params.adapter) });
});

// ── B4: Telemetry Header (#2983) ──
//
// #3022 supplies the readings this server already holds, all `observed`: the
// live session count, the running version and Health. Health is the check
// behind `GET /api/health` (#3958) and, while every part of that works, how
// long the server stood still in the last minute (#4035).
// Tokens, quota window, context use and pending Medusa messages still have
// no collector wired here (lib/usage-windows.js #2599, lib/medusa-drift.js
// #2956, … — see lib/v6/b4-telemetry-header.js's own doc comment), so they
// are omitted and assembleTelemetryBar reports them `unavailable` rather
// than this route fabricating readings. Confidence must be one of B4's own
// CONFIDENCE_LEVELS: any other word normalizes the metric to `unavailable`.

/**
 * The B4 readings this server can supply from its own live state. Health says
 * one thing, briefly, since a phone shows the footer as one row: what is down
 * now, or else a pause that is over, or else "healthy".
 * @returns {Promise<Record<string, {value: *, confidence: string}>>}
 */
async function _v6LiveTelemetryMetrics() {
  const { status, services } = await _readServerHealth();
  const down = Object.keys(services).filter((name) => services[name] !== 'ok').map((name) => HEALTH_SERVICE_NAMES[name]);
  const working = serverPauses.pausedText(serverPauses.read()) || 'healthy';
  return {
    activeSessions: { value: store.sessions.listLiveAll().length, confidence: 'observed' },
    health: { value: status === 'ok' ? working : `degraded (${down.join(', ')})`, confidence: 'observed' },
    versionDrift: { value: _getVersion(), confidence: 'observed' }
  };
}

route('GET', '/api/v6/projects/:id/telemetry', async (req, res) => {
  if (!operatorProjectCaller(req, res, 'read the telemetry header')) return;
  const query = parseQuery(reqUrl(req).search);
  const scope = b4.SCOPES.includes(query.scope) ? query.scope : 'global';
  jsonResponse(res, 200, b4.assembleTelemetryBar(scope, await _v6LiveTelemetryMetrics()));
});

// ── #3115: Portable Fleet Template Spec (.fleet.json) ──
//
// lib/v6/fleet-template-spec.js (Car V650-W1-B) owns the schema, sanitize/
// validate/export/preview/apply logic, and the single bundled reference
// spec, the basic small-4-seat starter (#3497) — entirely separate from
// C2's older in-app fleet-templates system above. These routes are thin
// adapters: assembling a project's own live seat roster into the
// `fleetState` shape exportFleetSpec expects, and — for apply — actually
// provisioning the seats a validated plan names.
//
// bundled-specs/validate-spec/apply-spec must be registered ABOVE C2's
// GET /api/v6/fleet-templates/:templateId below: this route table matches
// in registration order, first match wins, and a wildcard :templateId
// segment would otherwise greedily swallow these literal paths as if
// "bundled-specs" etc. were a C2 template id.

route('GET', '/api/v6/fleet-templates/bundled-specs', (req, res) => {
  if (!operatorProjectCaller(req, res, 'list bundled fleet template specs')) return;
  jsonResponse(res, 200, { specs: fleetSpec.BUNDLED_FLEET_SPECS, ecosystemDirectory: fleetSpec.getEcosystemDirectoryInfo() });
});

route('POST', '/api/v6/fleet-templates/validate-spec', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'validate a fleet spec')) return;
  const b = _v6Body(body);
  const result = fleetSpec.previewFleetSpecImport(b.spec);
  jsonResponse(res, result.ok ? 200 : 400, result);
});

route('POST', '/api/v6/fleet-templates/apply-spec', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'apply a fleet spec')) return;
  const b = _v6Body(body);
  const result = fleetSpec.applyFleetSpecImport(b.spec);
  if (!result.ok) return jsonResponse(res, 400, result);
  const fleetName = String(b.fleetName || (result.plan.metadata && result.plan.metadata.name) || '').trim();
  if (!fleetName) return errorResponse(res, 400, 'fleetName is required to name the provisioned seats', 'BAD_REQUEST');
  const created = [];
  const failed = [];
  for (const seat of result.plan.seats) {
    const seatName = `${fleetName}-${seat.displayNameSuffix || seat.seatId}`;
    const outcome = projects.createProject({ name: seatName, engine: seat.recommendedEngine });
    if (outcome.project) created.push({ seatId: seat.seatId, name: seatName, id: outcome.project.id });
    else failed.push({ seatId: seat.seatId, name: seatName, error: outcome.errors[0] || 'unknown error' });
  }
  jsonResponse(res, 200, { ok: true, created, failed });
});

// ── C2: Starter Fleet Template Catalog (#2984) ──
//
// Pure, stateless planning functions — no persistence. A `plan` is
// returned to the caller to hold and pass back to `/admit`, the same way
// the library module itself has no stored-plan concept.

route('GET', '/api/v6/fleet-templates', (req, res) => {
  if (!operatorProjectCaller(req, res, 'list fleet templates')) return;
  jsonResponse(res, 200, { templates: c2.listFleetTemplates() });
});

route('GET', '/api/v6/fleet-templates/:templateId', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a fleet template')) return;
  const template = c2.getFleetTemplate(params.templateId);
  if (!template) return errorResponse(res, 404, `Template "${params.templateId}" not found`, 'NOT_FOUND');
  jsonResponse(res, 200, template);
});

route('POST', '/api/v6/fleet-templates/:templateId/plan', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'plan a fleet apply')) return;
  const b = _v6Body(body);
  const plan = c2.planFleetApply(params.templateId, b.config || {});
  if (!plan) return errorResponse(res, 404, `Template "${params.templateId}" not found`, 'NOT_FOUND');
  jsonResponse(res, 200, plan);
});

route('POST', '/api/v6/fleet-templates/:templateId/admit', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'admit a deferred fleet seat')) return;
  if (!c2.getFleetTemplate(params.templateId)) {
    return errorResponse(res, 404, `Template "${params.templateId}" not found`, 'NOT_FOUND');
  }
  const b = _v6Body(body);
  const planShapeOk = b.plan && typeof b.plan === 'object'
    && Array.isArray(b.plan.immediateSeats) && Array.isArray(b.plan.deferredSeats);
  if (!planShapeOk || !b.seatId) {
    return errorResponse(res, 400, 'a well-shaped plan (immediateSeats/deferredSeats arrays) and seatId are required', 'INVALID_REQUEST');
  }
  if (b.plan.templateId && b.plan.templateId !== params.templateId) {
    return errorResponse(res, 400, 'plan.templateId does not match the template named in the URL', 'INVALID_REQUEST');
  }
  const { plan, admitted } = c2.admitDeferredSeat(b.plan, b.seatId);
  jsonResponse(res, 200, { plan, admitted });
});


/**
 * `GET /api/v6/projects/:id/fleet-spec?members=<name>,<name>,...` (#3115):
 * export the named project (and, when given, its fleet siblings — the
 * caller's own `?members=` list, since the dash-prefix grouping
 * `synthesizeTreeFromProjects` already computes lives in
 * `public/v6-shell.js`, client-side only; this route trusts rather than
 * re-derives it, so the two never drift against each other) as a
 * sanitized `.fleet.json`.
 *
 * Deliberate scope reduction, documented rather than silently dropped:
 * `rules`/`charterTemplate`/`sharedDocuments` export empty/null here. This
 * car's envelope has no route into the session-rules store, charter
 * lifecycle, or shared-docs subsystems to read a REAL fleet's own rules/
 * charter/docs — only `seats` (name, engine, inferred role) is real.
 * `exportFleetSpec`/`validateFleetSpec` both accept an empty `rules: []`/
 * `sharedDocuments: []`/`charterTemplate: null` as valid, so the exported
 * spec is genuine and importable, just partial.
 */
route('GET', '/api/v6/projects/:id/fleet-spec', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'export a project as a fleet spec')) return;
  const pid = Number(params.id);
  const project = Number.isInteger(pid) ? store.projects.get(pid) : null;
  if (!project) return errorResponse(res, 404, `Project "${params.id}" not found`, 'NOT_FOUND');
  const query = parseQuery(reqUrl(req).search);
  const memberNames = typeof query.members === 'string' && query.members
    ? query.members.split(',').map((n) => n.trim()).filter(Boolean) : [project.name];
  const members = memberNames.map((name) => store.projects.getByName(name)).filter(Boolean);
  if (!members.length) return errorResponse(res, 400, 'No named member resolved to a real project', 'BAD_REQUEST');
  const fleetName = project.name.includes('-') ? project.name.split('-')[0] : project.name;
  const seats = members.map((m) => {
    const isFleetMember = m.name.startsWith(`${fleetName}-`);
    const afterFleet = isFleetMember ? m.name.slice(fleetName.length + 1) : m.name;
    // Only a genuine <fleetName>-<Role> member's suffix names a real role —
    // a standalone project with no dash-prefix convention at all (the
    // common 1-seat export) is never itself a role name.
    const role = (isFleetMember && afterFleet.split('-')[0]) || 'Builder';
    return {
      seatId: m.name, displayNameSuffix: afterFleet || m.name, role,
      supervisory: role === 'PM', launchPolicy: 'immediate',
      recommendedEngine: fleetSpec.ENGINES.includes(m.engineId) ? m.engineId : 'claude', fallbackEngines: []
    };
  });
  // validateFleetSpec requires at least one supervisory seat (the fleet
  // needs a launch trigger) — a standalone export with no "PM"-named
  // member has none by the role-inference above, so the first seat
  // stands in rather than failing a true 1-seat export outright.
  if (!seats.some((s) => s.supervisory)) seats[0].supervisory = true;
  const result = fleetSpec.exportFleetSpec({
    // homepageUrl is a required field with no real local-machine
    // equivalent for an exported project; the ecosystem directory's own
    // URL is a reasonable, honest placeholder (this spec did not come
    // FROM the marketplace, it just has nowhere else to point).
    metadata: {
      id: fleetName.toLowerCase().replace(/[^a-z0-9-]+/g, '-'), name: fleetName, version: '1.0.0', author: 'operator',
      description: `Exported from ${fleetName}`, category: 'Software Engineering', tags: [],
      homepageUrl: fleetSpec.getEcosystemDirectoryInfo().marketplaceUrl, license: 'UNLICENSED'
    },
    seats, rules: [], charterTemplate: null, sharedDocuments: []
  });
  if (!result.ok) return errorResponse(res, 500, 'Could not assemble a valid fleet spec from this project', 'EXPORT_FAILED');
  jsonResponse(res, 200, { ok: true, spec: result.spec });
});

// ── D1: Model Attestation (#2985) ──

route('POST', '/api/v6/projects/:id/sessions/:sessionId/attestations', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'record a model attestation')) return;
  if (!_v6RequireProjectSession(res, params)) return;
  const b = _v6Body(body);
  _v6Respond(res, d1.recordAttestation(v6Db(), {
    projectId: Number(params.id), sessionId: Number(params.sessionId), generation: b.generation,
    engineId: b.engineId, requestedModel: b.requestedModel, observedModel: b.observedModel,
    source: b.source, confidence: b.confidence
  }), 201);
});

route('GET', '/api/v6/projects/:id/sessions/:sessionId/attestations', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read attestation history')) return;
  if (!_v6RequireProjectSession(res, params)) return;
  jsonResponse(res, 200, { attestations: d1.getAttestationHistory(v6Db(), { sessionId: Number(params.sessionId) }) });
});

route('GET', '/api/v6/projects/:id/sessions/:sessionId/attestations/:generation', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read one generation\'s attestation')) return;
  if (!_v6RequireProjectSession(res, params)) return;
  const attestation = d1.getAttestation(v6Db(), { sessionId: Number(params.sessionId), generation: Number(params.generation) });
  if (!attestation) return errorResponse(res, 404, 'No attestation for that generation', 'NOT_FOUND');
  jsonResponse(res, 200, attestation);
});

// ── E1: 4-Plane Documentation Model & SSOT Index (#1151) ──
//
// `root` is always `__dirname` (this server's own checkout) — NEVER a
// caller-supplied path, the same fail-closed posture
// `lib/v6/e1-doc-planes-context-compiler.js#checkWriteBoundary` itself
// takes against path traversal. A caller chooses WHICH paths to classify/
// bundle; it never chooses WHERE on this host those paths are resolved
// from.

route('GET', '/api/v6/doc-planes/classify', (req, res) => {
  if (!operatorProjectCaller(req, res, 'classify a documentation path')) return;
  const query = parseQuery(reqUrl(req).search);
  if (!query.path) return errorResponse(res, 400, 'path is required', 'INVALID_REQUEST');
  jsonResponse(res, 200, { path: query.path, plane: e1.classifyPlane(query.path, { root: __dirname }) });
});

route('POST', '/api/v6/doc-planes/write-boundary', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'check the doc write boundary')) return;
  const b = _v6Body(body);
  if (!b.path) return errorResponse(res, 400, 'path is required', 'INVALID_REQUEST');
  // PRR-A/PRR-B R1 HOLD (Ruling A581-PR3016-R1-HOLD-RECONCILED): a
  // caller-supplied `grant` is a caller-supplied CLAIM of authorization,
  // not proof of it — there is no real grant-issuance mechanism behind
  // this route yet (same open question e1's own module doc already
  // names), so trusting `b.grant` would let any caller self-authorize a
  // write to a protected Plane 1/2 path just by asserting one. Always
  // `null` until a real issuance path exists.
  _v6RespondAllowed(res, e1.checkWriteBoundary(b.path, { grant: null, root: __dirname }));
});

/**
 * Does `resolved` (already lexically `path.resolve`d against `root`) name
 * no symlink anywhere, and fully realpath-resolve to a target still
 * inside `root`? PRR-A/PRR-B R2 HOLD (Ruling A585-PR3016-R2-HOLD-RECONCILED):
 * lexical containment (`resolved.startsWith(root)`) says nothing about
 * what the filesystem actually does at read time — a symlink inside the
 * checkout can point anywhere, including outside it, and
 * `fs.readFileSync` follows it transparently. Rejecting a symlink
 * outright (not merely one that currently resolves outside root) closes
 * the TOCTOU window a swapped-target symlink would otherwise open.
 * @param {string} resolved
 * @param {string} root
 * @returns {boolean} false when `resolved` is a symlink, is unreadable,
 *   or escapes `root` after full realpath resolution; true when it does
 *   not exist yet (nothing to escape with, and `compileContextBundle`'s
 *   own try/catch answers the missing-file case) or resolves cleanly
 *   inside `root`.
 */
function _v6PathIsContained(resolved, root) {
  let lst;
  try {
    lst = fs.lstatSync(resolved);
  } catch {
    return true;
  }
  if (lst.isSymbolicLink()) return false;
  try {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(resolved);
    return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
  } catch {
    return false;
  }
}

route('POST', '/api/v6/doc-planes/context-bundle', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'compile a context bundle')) return;
  const b = _v6Body(body);
  if (!Array.isArray(b.paths)) return errorResponse(res, 400, 'paths must be an array', 'INVALID_REQUEST');
  const projectRoot = __dirname;
  // PRR-A R1 HOLD: lib/v6/e1-doc-planes-context-compiler.js#compileContextBundle's
  // DEFAULT readFile is `fs.readFileSync(p)` with NO root-joining at all
  // (verified by reading its source) — passing `root` to it only affects
  // `classifyPlane`'s OWN stripping of an absolute path, never where a
  // file is actually read from. Without this check, `paths: ['/etc/passwd']`
  // reached the real filesystem unchanged. Every path is validated against
  // `projectRoot` BEFORE compiling, and the `readFile` passed below
  // resolves against that same root explicitly.
  for (const p of b.paths) {
    if (typeof p !== 'string') return errorResponse(res, 400, `every path must be a string, got ${JSON.stringify(p)}`, 'INVALID_REQUEST');
    if (path.isAbsolute(p)) return errorResponse(res, 400, `path must be relative: ${p}`, 'INVALID_REQUEST');
    const resolved = path.resolve(projectRoot, p);
    if (resolved !== projectRoot && !resolved.startsWith(projectRoot + path.sep)) {
      return errorResponse(res, 400, `path escapes the project root: ${p}`, 'INVALID_REQUEST');
    }
    if (!_v6PathIsContained(resolved, projectRoot)) {
      return errorResponse(res, 400, `path escapes the project root via a symlink: ${p}`, 'INVALID_REQUEST');
    }
  }
  jsonResponse(res, 200, e1.compileContextBundle(b.paths, {
    tokenBudget: b.tokenBudget, includeHistoricalArchive: b.includeHistoricalArchive === true, root: projectRoot,
    readFile: (p) => {
      const resolved = path.resolve(projectRoot, p);
      if (!_v6PathIsContained(resolved, projectRoot)) {
        throw Object.assign(new Error(`path escapes the project root via a symlink: ${p}`), { code: 'ENOENT' });
      }
      return fs.readFileSync(resolved, 'utf8');
    }
  }));
});

/**
 * The SSOT index's real on-disk location: under `store._getBasePath()`
 * (this install's own runtime data directory), never inside the git
 * checkout (Arc A580 #3 / Ruling A581-PR3016-R1-HOLD-RECONCILED) — a
 * route test must not mutate the checkout it runs from, and in
 * production the index is per-install runtime state, not source.
 *
 * `lib/v6/e1-doc-planes-context-compiler.js#syncSsotIndex`/
 * `validateSsotIndex` resolve `opts.indexPath` with `path.join(root,
 * indexPath)` (verified by reading the source) — NOT `path.resolve` — so
 * an ABSOLUTE `indexPath` would be wrongly concatenated onto `root`
 * rather than replacing it. `path.relative(root, absoluteTarget)`
 * produces the exact `..`-prefixed relative string that `path.join`
 * reconstructs back into the original absolute target, which is what
 * this returns — `root` itself stays `__dirname` for both calls, so the
 * SCAN still covers the real checkout's canonical docs.
 * @returns {{indexPath: string}}
 */
function _v6SsotIndexOpts() {
  return { indexPath: path.relative(__dirname, path.join(store._getBasePath(), 'ssot-index.json')) };
}

route('POST', '/api/v6/doc-planes/ssot-index/sync', (req, res) => {
  if (!operatorProjectCaller(req, res, 'sync the SSOT index')) return;
  jsonResponse(res, 201, e1.syncSsotIndex(__dirname, _v6SsotIndexOpts()));
});

route('GET', '/api/v6/doc-planes/ssot-index/validate', (req, res) => {
  if (!operatorProjectCaller(req, res, 'validate the SSOT index')) return;
  const result = e1.validateSsotIndex(__dirname, _v6SsotIndexOpts());
  jsonResponse(res, result.ok ? 200 : 409, result);
});

route('POST', '/api/v6/doc-planes/car-dependency-admission', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'check car dependency admission')) return;
  const b = _v6Body(body);
  jsonResponse(res, 200, e1.checkCarDependencyAdmission(b.car || {}, { completedCarIds: b.completedCarIds || [] }));
});

route('POST', '/api/v6/doc-planes/webhook-state-advance', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'evaluate a webhook state advance')) return;
  const b = _v6Body(body);
  jsonResponse(res, 200, e1.evaluateWebhookStateAdvance(b.event || {}, b.currentState));
});

// ── G3: Medusa Switchboard Isolation (#2986) ──
//
// `defaultMedusaSettings()` (#2986 deliverable 1) is not exposed as its
// own route: it is meant to be APPLIED at project-creation time
// (lib/projects.js, outside this car's envelope), not read over HTTP.
// Only the switchboard ACL (deliverable 2) is wired here.

route('POST', '/api/v6/projects/:id/medusa-access-check', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'check Medusa cross-project access')) return;
  const b = _v6Body(body);
  // PRR-A/PRR-B R1 HOLD (Ruling A581-PR3016-R1-HOLD-RECONCILED): a
  // caller-supplied `crossProjectLinks` is a caller-supplied CLAIM that a
  // link exists, not proof of one — there is no real, persisted link
  // table behind this route yet (the same open design question
  // lib/v6/g3-medusa-isolation.js's own module doc already names).
  // Trusting `b.crossProjectLinks` would let any caller self-authorize
  // cross-project switchboard access by asserting a link in its own
  // request body. Always `[]` until a real link mechanism exists — this
  // route can confirm "same project" or refuse "different project," and
  // nothing else, until then.
  _v6RespondAllowed(res, g3.checkMedusaCrossProjectAccess(Number(params.id), b.targetProjectId, { crossProjectLinks: [] }));
});

// ── H1: Branding & Attribution Policy (#2987) ──
//
// KNOWN GAP, flagged rather than silently resolved: `BRANDING_KEYS` is
// not registered in `lib/project-authority-settings.js`'s own
// `OPERATOR_AUTHORITY_SETTINGS` (verified: no `branding.*` entry exists
// there), so these three keys cannot yet be read/written through
// `lib/v6/authority-service.js#getEffective`/`setPolicy` — that
// registration is BRIDGE-1/4/5 (lib/v6/h1-branding-policy.js's own doc
// comment), outside this car's envelope. These routes expose the
// STATELESS decision functions directly: the caller supplies whatever
// `storedValue` it has (from wherever it is actually persisting it today,
// if anywhere) and the server computes the effective value or validates a
// proposed change — no policy is read or written here.

route('GET', '/api/v6/branding/default-policy', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read the default branding policy')) return;
  jsonResponse(res, 200, h1.defaultBrandingPolicy());
});

route('GET', '/api/v6/branding/classify', (req, res) => {
  if (!operatorProjectCaller(req, res, 'classify an attribution target path')) return;
  const query = parseQuery(reqUrl(req).search);
  if (!query.path) return errorResponse(res, 400, 'path is required', 'INVALID_REQUEST');
  jsonResponse(res, 200, { path: query.path, classification: h1.classifyAttributionTarget(query.path) });
});

route('POST', '/api/v6/branding/effective', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'compute an effective branding value')) return;
  const b = _v6Body(body);
  if (!h1.BRANDING_KEYS.includes(b.key)) {
    return errorResponse(res, 400, `Unknown branding key "${b.key}"`, 'UNKNOWN_BRANDING_KEY');
  }
  let value;
  if (b.key === 'branding.gitCommitTrailer') value = h1.effectiveGitCommitTrailer(b.storedValue, b.repoClassification);
  else if (b.key === 'branding.generatedDocAttribution') value = h1.effectiveGeneratedDocAttribution(b.storedValue, b.targetPath);
  else value = h1.effectiveUiWatermark(b.storedValue);
  jsonResponse(res, 200, { key: b.key, value });
});

route('POST', '/api/v6/branding/validate-change', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'validate a branding policy change')) return;
  const b = _v6Body(body);
  _v6RespondAllowed(res, h1.validateBrandingPolicyChange(b.key, b.value, { repoClassification: b.repoClassification, targetPath: b.targetPath }));
});

// ── E1: Native Configurable Project Charter Lifecycle (#2126, BRIDGE-2c) ──
//
// Every mutating route derives its `actor`/`approverActor` from the real
// signed-in session (`_v6RequireSignedInActor`), never a request-body
// field — the same P08-adjacent guarantee `POST /api/v6/projects/:id/
// g1-approvals` already established: a client-supplied identity string is
// a claim, not proof, and letting one through would let any caller record
// an approval/edit under any name it chooses.

route('POST', '/api/v6/projects/:id/charter', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'create a project charter')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'charter.create')) return;
  const actorIdentity = _v6RequireSignedInActor(req);
  if (!actorIdentity) return _v6Respond(res, { ok: false, code: 'SIGNED_IN_OPERATOR_REQUIRED' });
  const b = _v6Body(body);
  _v6Respond(res, e1Charters.createDraftCharter(v6Db(), {
    projectId, content: b.content, templateId: b.templateId, sectionConfig: b.sectionConfig, actor: actorIdentity.actor
  }), 201);
});

/**
 * Admit a caller to one of the four read-only charter routes (#3465): the
 * operator and the Project Master exactly as before (`operatorProjectCaller`
 * plus `charter.read` authorization), and now also a launch-bound session for
 * the requested project itself or for a sibling seat of that project's
 * resolved fleet ({@link _v6InferProjectGroup}, the same resolution the sprint
 * panels use). Identity and membership come from the server's own launch
 * binding and group roster, never from the request. Any other bound session
 * is refused 403 before the project is even looked up; an unbound caller gets
 * the operator check's own refusal. Every charter WRITE route keeps
 * `operatorProjectCaller` alone.
 *
 * Called as each route's first statement, `if (!_v6CharterReadCaller(req,
 * res, '<action>')) return;`, the fail-closed guard shape every /api/v6 route
 * opens with, so the project id is read here from the request path itself.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} action - What is being read, for the refusal message.
 * @returns {boolean} Whether the read may proceed; false once a refusal was sent.
 */
function _v6CharterReadCaller(req, res, action) {
  const m = /^\/api\/v6\/projects\/([^/]+)\/charter(?:\/|$)/.exec(reqUrl(req).pathname);
  const projectId = m ? Number(decodeURIComponent(m[1])) : NaN;
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind === sharedDocsAccess.KINDS.PROJECT && access.projectId != null) {
    const bound = Number(access.projectId);
    let allowed = Number.isSafeInteger(projectId) && bound === projectId;
    if (!allowed && Number.isSafeInteger(projectId)) {
      const project = store.projects.get(projectId);
      const fleet = project ? _v6InferProjectGroup(project, store.projectGroups.getByProject(projectId)) : null;
      allowed = Boolean(fleet) && store.projectGroups.listMembers(fleet.id).map(Number).includes(bound);
    }
    if (!allowed) {
      errorResponse(res, 403, `A project session may ${action} only for its own project or a sibling seat in the same fleet.`, 'OTHER_PROJECT');
      return false;
    }
    if (!store.projects.get(projectId)) {
      errorResponse(res, 404, `Project "${projectId}" not found`, 'PROJECT_NOT_FOUND');
      return false;
    }
    return true;
  }
  if (!operatorProjectCaller(req, res, action)) return false;
  return Boolean(_v6RequireOperatorAuthz(res, v6Db(), projectId, 'charter.read'));
}

route('GET', '/api/v6/projects/:id/charter', (req, res, params) => {
  if (!_v6CharterReadCaller(req, res, 'read a project charter')) return;
  const projectId = Number(params.id);
  const found = e1Charters.getCharter(v6Db(), { projectId });
  if (!found) return errorResponse(res, 404, 'No charter exists for this project', 'NOT_FOUND');
  // #3465: whether this caller may change the charter, so a read-only seat's
  // UI shows no write controls. Only the operator and the Master may.
  const access = sharedDocsAccess.resolveAccess(req);
  const canWrite = access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER;
  jsonResponse(res, 200, { ...found, viewer: { canWrite } });
});

route('GET', '/api/v6/projects/:id/charter/active', (req, res, params) => {
  if (!_v6CharterReadCaller(req, res, 'read a project\'s active charter')) return;
  const projectId = Number(params.id);
  const active = e1Charters.getActiveCharter(v6Db(), { projectId });
  if (!active) return errorResponse(res, 404, 'No active charter for this project', 'NOT_FOUND');
  jsonResponse(res, 200, active);
});

route('GET', '/api/v6/projects/:id/charter/startup-summary', (req, res, params) => {
  if (!_v6CharterReadCaller(req, res, 'read a project\'s charter startup summary')) return;
  const projectId = Number(params.id);
  const summary = e1Charters.getStartupSummary(v6Db(), { projectId });
  if (!summary) return errorResponse(res, 404, 'No active charter for this project', 'NOT_FOUND');
  jsonResponse(res, 200, summary);
});

route('POST', '/api/v6/projects/:id/charter/versions', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'save a new charter version')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'charter.edit')) return;
  const actorIdentity = _v6RequireSignedInActor(req);
  if (!actorIdentity) return _v6Respond(res, { ok: false, code: 'SIGNED_IN_OPERATOR_REQUIRED' });
  const b = _v6Body(body);
  _v6Respond(res, e1Charters.saveDraftVersion(v6Db(), {
    projectId, content: b.content, sectionConfig: b.sectionConfig, actor: actorIdentity.actor
  }), 201);
});

route('POST', '/api/v6/projects/:id/charter/versions/:versionId/approvals', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'record a charter approval')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'charter.approve')) return;
  const actorIdentity = _v6RequireSignedInActor(req);
  if (!actorIdentity) return _v6Respond(res, { ok: false, code: 'SIGNED_IN_OPERATOR_REQUIRED' });
  const b = _v6Body(body);
  _v6Respond(res, e1Charters.recordApproval(v6Db(), {
    projectId, versionId: Number(params.versionId), approverRole: b.approverRole, approverActor: actorIdentity.actor
  }), 201);
});

route('DELETE', '/api/v6/projects/:id/charter/versions/:versionId/approvals/:approverRole', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'revoke a charter approval')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'charter.approve')) return;
  const actorIdentity = _v6RequireSignedInActor(req);
  if (!actorIdentity) return _v6Respond(res, { ok: false, code: 'SIGNED_IN_OPERATOR_REQUIRED' });
  // A caller revokes only ITS OWN prior approval — approverActor is the
  // signed-in identity, never a path/body claim naming someone else's.
  _v6Respond(res, e1Charters.revokeApproval(v6Db(), {
    projectId, versionId: Number(params.versionId), approverRole: params.approverRole, approverActor: actorIdentity.actor
  }));
});

route('GET', '/api/v6/projects/:id/charter/versions/:versionId/approvals/complete', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'check a charter version\'s approval completeness')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'charter.read')) return;
  // Architect Ruling A609-PR3020-R1-HOLD item 2: versionId named nothing
  // but itself before this fix — any version id from ANY project's
  // charter answered 200, letting a caller probe another project's
  // approval state. e1Charters exports no getCharterByProjectId/
  // getCharterVersion (verified: the real exports are getCharter, which
  // already returns every version for the project); checking versionId
  // against THAT list gives the same ownership guarantee with no new
  // library function.
  const versionId = Number(params.versionId);
  const found = e1Charters.getCharter(v6Db(), { projectId });
  if (!found || !found.versions.some((v) => v.id === versionId)) {
    return errorResponse(res, 404, 'No such charter version for this project', 'NOT_FOUND');
  }
  const query = parseQuery(reqUrl(req).search);
  const requiredRoles = typeof query.requiredRoles === 'string' ? query.requiredRoles.split(',').filter(Boolean) : [];
  // checkApprovalComplete's real shape is {complete, approvedRoles,
  // missingRoles} on success, or {ok: false, code: 'INVALID_REQUIRED_ROLES', ...}
  // on a bad requiredRoles list — never the {allowed, code} shape
  // _v6RespondAllowed expects (which would read `.allowed` as always
  // undefined and 403 every successful check). Branching on `ok` directly
  // routes the real failure shape through _v6Respond's own code->status
  // map instead.
  const result = e1Charters.checkApprovalComplete(v6Db(), { versionId, requiredRoles });
  if (result.ok === false) return _v6Respond(res, result);
  jsonResponse(res, 200, result);
});

route('POST', '/api/v6/projects/:id/charter/versions/:versionId/activate', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'activate a charter version')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'charter.activate')) return;
  const b = _v6Body(body);
  const requiredRoles = Array.isArray(b.requiredRoles) ? b.requiredRoles : [];
  _v6Respond(res, e1Charters.activateCharter(v6Db(), { projectId, versionId: Number(params.versionId), requiredRoles }));
});

route('POST', '/api/v6/projects/:id/charter/supersede', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'supersede a project charter')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'charter.supersede')) return;
  _v6Respond(res, e1Charters.supersedeCharter(v6Db(), { projectId }));
});

route('GET', '/api/v6/projects/:id/charter/export', (req, res, params) => {
  if (!_v6CharterReadCaller(req, res, 'export a project charter')) return;
  const projectId = Number(params.id);
  const exported = e1Charters.exportCharterJson(v6Db(), { projectId });
  if (!exported) return errorResponse(res, 404, 'No charter exists for this project', 'NOT_FOUND');
  jsonResponse(res, 200, { ...exported, markdown: e1Charters.exportCharterMarkdown(v6Db(), { projectId }) });
});

route('POST', '/api/v6/projects/:id/charter/drift-check', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'check a project charter\'s resource drift')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'charter.read')) return;
  const b = _v6Body(body);
  const drift = e1Charters.checkResourceDrift(v6Db(), { projectId, actual: b.actual || {} });
  if (!drift) return errorResponse(res, 404, 'No active charter for this project', 'NOT_FOUND');
  jsonResponse(res, 200, drift);
});

// ── E4/E6a: Rich Report Presentation & Search Indexer (#2988, #2989, BRIDGE-2c) ──
//
// Stateless over caller-supplied report HTML — no project scoping, no
// persistence (the actual report file lives wherever a future car writes
// it; these routes only transform HTML the caller already has in hand).

/**
 * Body limits for the report routes (#3041). They carry a whole report or
 * its search index, which the 10 KB default refused for any real report:
 * the published v6.0.0-v6.2.0 Individual Sprint Reports are 120-190 KB of
 * HTML, and v6.2.0's E6a search index is 376 KB. Each limit leaves ~5x
 * headroom over that measured size; `ask` takes up to 12 indexes
 * (`e6b` MAX_REPORTS). All five routes are operator-only.
 */
const _V6_REPORT_HTML_BODY_LIMIT = 1024 * 1024;
const _V6_REPORT_INDEX_BODY_LIMIT = 2 * 1024 * 1024;
const _V6_REPORT_ASK_BODY_LIMIT = 8 * 1024 * 1024;

route('POST', '/api/v6/reports/present', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'build a report presentation view-model')) return;
  const b = _v6Body(body);
  if (typeof b.html !== 'string') return errorResponse(res, 400, 'html must be a string', 'INVALID_REQUEST');
  const viewModel = e4Reports.buildReportViewModel(b.html, { excerptChars: b.excerptChars });
  jsonResponse(res, 200, { ...viewModel, pillars: e4Reports.buildPillarSwitcherModel(viewModel) });
}, { maxBodySize: _V6_REPORT_HTML_BODY_LIMIT });

route('GET', '/api/v6/reports/popovers', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read the report popover catalog')) return;
  jsonResponse(res, 200, { pillars: e4Reports.PILLARS, sectionPillar: e4Reports.SECTION_PILLAR, popovers: e4Reports.POPOVER_CATALOG });
});

route('POST', '/api/v6/reports/print-view', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'build a report print view')) return;
  const b = _v6Body(body);
  if (typeof b.html !== 'string') return errorResponse(res, 400, 'html must be a string', 'INVALID_REQUEST');
  jsonResponse(res, 200, { html: e4Reports.buildPrintView(b.html) });
}, { maxBodySize: _V6_REPORT_HTML_BODY_LIMIT });

route('POST', '/api/v6/reports/search-index', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'build a report search index')) return;
  const b = _v6Body(body);
  if (typeof b.html !== 'string') return errorResponse(res, 400, 'html must be a string', 'INVALID_REQUEST');
  jsonResponse(res, 200, e6aReports.buildSearchIndex(b.html, { version: b.version }));
}, { maxBodySize: _V6_REPORT_HTML_BODY_LIMIT });

route('POST', '/api/v6/reports/cite', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'cite a report via its search index')) return;
  const b = _v6Body(body);
  if (!b.index || typeof b.index !== 'object') {
    return errorResponse(res, 400, 'index must be an object (from POST /api/v6/reports/search-index)', 'INVALID_REQUEST');
  }
  if (typeof b.query !== 'string') return errorResponse(res, 400, 'query must be a string', 'INVALID_REQUEST');
  jsonResponse(res, 200, { results: e6aReports.citeThisReport(b.index, b.query, { limit: b.limit, contextChars: b.contextChars }) });
}, { maxBodySize: _V6_REPORT_INDEX_BODY_LIMIT });

// ── G1/G2a: Guided 3-Tier GitHub Integration, Durable Outbox & Provider Contract (#2990, BRIDGE-2c) ──
//
// The actual webhook ingress route is `POST /api/v6/webhooks/github`,
// handled OUTSIDE this route() dispatch entirely — see
// `_handleGithubWebhook`'s own doc comment for why.

route('GET', '/api/v6/providers/github/capabilities', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read the GitHub provider\'s capabilities')) return;
  jsonResponse(res, 200, _v6GithubProvider.capabilities());
});

route('POST', '/api/v6/projects/:id/github/binding', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'bind a project to a GitHub repo')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'github.bind')) return;
  const b = _v6Body(body);
  const configCheck = _v6GithubProvider.validateConfig({ repo: b.repo, installationId: b.installationId, tokenRef: b.secretRef });
  if (!configCheck.ok) return _v6Respond(res, { ok: false, code: configCheck.code || 'CONNECTION_INVALID' });
  const db = v6Db();
  const existing = db.prepare('SELECT project_id FROM v6_bindings WHERE project_id = ?').get(projectId);
  try {
    if (existing) {
      db.prepare('UPDATE v6_bindings SET repo = ?, installation_id = ?, secret_ref = ? WHERE project_id = ?')
        .run(b.repo, b.installationId, b.secretRef, projectId);
    } else {
      db.prepare('INSERT INTO v6_bindings (project_id, repo, installation_id, secret_ref) VALUES (?, ?, ?, ?)')
        .run(projectId, b.repo, b.installationId, b.secretRef);
    }
  } catch {
    // A UNIQUE constraint on repo (one project per repo) or the project_id
    // primary key already holding a DIFFERENT repo for an UPDATE collision.
    return _v6Respond(res, { ok: false, code: 'ALREADY_BOUND' });
  }
  _v6Respond(res, { ok: true, code: existing ? 'UPDATED' : 'BOUND' }, existing ? 200 : 201);
});

route('GET', '/api/v6/projects/:id/github/binding', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a project\'s GitHub binding')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'github.read')) return;
  // secret_ref is an opaque pointer, never the secret value itself —
  // safe to return, matching this route's own "never expose raw secret
  // values" requirement.
  const binding = v6Db().prepare('SELECT project_id, repo, installation_id, secret_ref FROM v6_bindings WHERE project_id = ?').get(projectId);
  if (!binding) return errorResponse(res, 404, 'No GitHub binding for this project', 'NOT_FOUND');
  jsonResponse(res, 200, binding);
});

route('POST', '/api/v6/projects/:id/github/connection', async (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'set a project\'s GitHub connection')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'github.bind')) return;
  const b = _v6Body(body);
  const db = v6Db();
  const binding = db.prepare('SELECT * FROM v6_bindings WHERE project_id = ?').get(projectId);
  if (!binding) return _v6Respond(res, { ok: false, code: 'REPO_NOT_BOUND' });
  // Architect Ruling A609/A610 item 3: epoch/approvedTiers are the
  // caller's OWN fields and validateConfig never looks at them. An
  // omitted/malformed epoch would store a connection no real lease could
  // ever match (JSON.stringify drops an undefined epoch entirely), so
  // this checks them explicitly before anything is written.
  if (!Number.isSafeInteger(b.epoch) || b.epoch < 1) {
    return _v6Respond(res, { ok: false, code: 'CONNECTION_INVALID' });
  }
  if (!Array.isArray(b.approvedTiers) || b.approvedTiers.length === 0
    || !b.approvedTiers.every((t) => Number.isSafeInteger(t) && [1, 2, 3].includes(t))) {
    return _v6Respond(res, { ok: false, code: 'CONNECTION_INVALID' });
  }

  const token = _v6GithubSecretStore.get(binding.secret_ref);
  if (typeof token !== 'string') return _v6Respond(res, { ok: false, code: 'CREDENTIAL_UNAVAILABLE' });

  // PRR-B 7c377db9 / Ruling A610 item 3: `b.probe`/`b.identity`/
  // `b.expectedFingerprint` are NEVER read here — a caller claiming
  // permissions it does not actually hold must not be able to store that
  // claim as this connection's own baseline. The probe, identity, and
  // fingerprint are all derived from a REAL authenticated call against
  // the bound token instead.
  const probe = await _v6ProbeGithubConnection(token, binding.repo);
  if (!probe) return _v6Respond(res, { ok: false, code: 'PROBE_UNAVAILABLE' });

  // installationId/tokenRef are always derived from the binding row, never
  // the request body — the same cross-check g1-github-integration.js#admit
  // enforces at write time, applied here too so a stored connection can
  // never start out already disagreeing with its own binding.
  const connection = {
    repo: binding.repo, installationId: binding.installation_id, tokenRef: binding.secret_ref,
    epoch: b.epoch, approvedTiers: b.approvedTiers,
    identity: probe.identity, expectedFingerprint: _v6GithubProbeFingerprint(probe), revokedAt: null
  };
  const configCheck = _v6GithubProvider.validateConfig(connection);
  if (!configCheck.ok) return _v6Respond(res, { ok: false, code: configCheck.code || 'CONNECTION_INVALID' });
  // Sanity proof, not a meaningful drift check here (connection and probe
  // are both derived from the SAME just-fetched probe by construction) —
  // this is what later admit() calls re-run against a FRESH probe, and a
  // non-null result here would mean this route's own invariant broke.
  const drift = _v6GithubProvider.testConnection({ connection, probe, now: Date.now() });
  if (drift) return _v6Respond(res, { ok: false, code: drift });

  const existing = db.prepare('SELECT project_id FROM v6_github_connections WHERE project_id = ?').get(projectId);
  if (existing) {
    db.prepare('UPDATE v6_github_connections SET connection_json = ?, probe_json = ? WHERE project_id = ?')
      .run(JSON.stringify(connection), JSON.stringify(probe), projectId);
  } else {
    db.prepare('INSERT INTO v6_github_connections (project_id, connection_json, probe_json) VALUES (?, ?, ?)')
      .run(projectId, JSON.stringify(connection), JSON.stringify(probe));
  }
  _v6Respond(res, { ok: true, code: existing ? 'UPDATED' : 'CONNECTED' }, existing ? 200 : 201);
});

route('GET', '/api/v6/projects/:id/github/connection', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a project\'s GitHub connection')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'github.read')) return;
  const row = v6Db().prepare('SELECT connection_json, probe_json FROM v6_github_connections WHERE project_id = ?').get(projectId);
  if (!row) return errorResponse(res, 404, 'No GitHub connection for this project', 'NOT_FOUND');
  let connection, probe;
  try {
    connection = JSON.parse(row.connection_json);
    probe = JSON.parse(row.probe_json);
  } catch {
    return errorResponse(res, 409, 'Stored connection is malformed', 'CONNECTION_INVALID');
  }
  // tokenRef is an opaque pointer (never the secret value), safe to
  // return — same reasoning as the binding route's secret_ref.
  jsonResponse(res, 200, { connection, probe });
});

route('GET', '/api/v6/projects/:id/github/milestones', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'list a project\'s bound GitHub milestones')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'github.read')) return;
  const milestones = v6Db().prepare('SELECT number, title FROM v6_g1_milestone_bindings WHERE project_id = ? ORDER BY number ASC').all(projectId);
  jsonResponse(res, 200, { milestones });
});

route('GET', '/api/v6/projects/:id/github/outbox/:idempotencyKey', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a GitHub outbox row')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'github.read')) return;
  const row = v6Db().prepare('SELECT * FROM v6_g1_outbox WHERE project_id = ? AND idempotency_key = ?').get(projectId, params.idempotencyKey);
  if (!row) return errorResponse(res, 404, 'No outbox row for that idempotency key', 'NOT_FOUND');
  jsonResponse(res, 200, row);
});

route('POST', '/api/v6/projects/:id/github/outbox/admit', async (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'preview a GitHub write admission')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'github.write')) return;
  const actorIdentity = _v6RequireSignedInActor(req);
  if (!actorIdentity) return _v6Respond(res, { ok: false, code: 'SIGNED_IN_OPERATOR_REQUIRED' });
  // PRR-B 04561f29 Round 4 item 2: an otherwise-valid connection must not
  // become permanently unusable once its stored probe's own expiry
  // passes — re-probe and persist a fresh one first, same as /outbox below.
  await _v6RefreshGithubProbeIfExpired(v6Db(), projectId);
  const b = _v6Body(body);
  const writer = g1Github.createG1Writer({ db: v6Db(), secretStore: _v6GithubSecretStore, provider: _v6GithubProvider });
  // admit() is pure (no network, no outbox row written) — a caller can
  // preview whether a write would be admitted before ever executing it.
  //
  // Architect Ruling A609-PR3020-R1-HOLD item 1: a successful admit()
  // carries the resolved plaintext credential (`token`) so execute() can
  // use it for the real outbound call — this PREVIEW route only answers
  // "would this be admitted", never the credential itself, so `token` is
  // stripped before the result ever reaches a response body.
  const { token: _omitToken, ...admitted } = writer.admit({
    projectId,
    principal: { verified: true, projectId, role: 'operator', actor: actorIdentity.actor },
    admission: { launchBindingVerified: true, csrfVerified: true },
    action: b.action, idempotencyKey: b.idempotencyKey, leaseId: b.leaseId, approvalId: b.approvalId, draft: b.draft
  });
  _v6Respond(res, admitted);
});

route('POST', '/api/v6/projects/:id/github/outbox', async (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'admit and execute a GitHub write')) return;
  const projectId = Number(params.id);
  if (!_v6RequireOperatorAuthz(res, v6Db(), projectId, 'github.write')) return;
  const actorIdentity = _v6RequireSignedInActor(req);
  if (!actorIdentity) return _v6Respond(res, { ok: false, code: 'SIGNED_IN_OPERATOR_REQUIRED' });
  // PRR-B 04561f29 Round 4 item 2: same probe-freshness guarantee as
  // /outbox/admit above — this route calls admit() internally too.
  await _v6RefreshGithubProbeIfExpired(v6Db(), projectId);
  const b = _v6Body(body);
  const writer = g1Github.createG1Writer({ db: v6Db(), secretStore: _v6GithubSecretStore, provider: _v6GithubProvider });
  // launchBindingVerified/csrfVerified: this route's own dispatch already
  // ran the launch-binding floor and the cross-site/CSRF guards ahead of
  // every mutating request, the same "the route's own gate IS the proof"
  // reasoning authorityService.setPolicy's operatorProof: true already
  // rests on elsewhere in this file.
  const result = await writer.execute({
    projectId,
    principal: { verified: true, projectId, role: 'operator', actor: actorIdentity.actor },
    admission: { launchBindingVerified: true, csrfVerified: true },
    action: b.action, idempotencyKey: b.idempotencyKey, leaseId: b.leaseId, approvalId: b.approvalId, draft: b.draft
  });
  _v6Respond(res, result, 201);
});

// ── v6.1.0 Wave 2: Recovery, Profiles, Failover, Waves, Settings, Knowledge (Car V61-W2-ROUTES) ──
//
// Live wiring for the eleven v6.1.0 Wave 1 modules (#1886, #2991..#3000).
// Every route here is OPERATOR-ONLY (`operatorProjectCaller`), GETs
// included, for the same reason the Stage 1 section above gives: these are
// new primitives with no established project-scoped caller yet.
//
// Three places deliberately do NOT pass the request body straight through:
// - placement: `placeWork`'s `auto` mode trusts the `policy` it is handed,
//   so the route loads the Operator-RATIFIED policy server-side and ignores
//   any `body.policy` — otherwise a caller could hand itself an allowlist
//   and get `autoApply: true`.
// - support preview: `previewIssue` renders whatever bundle it is given
//   without re-scrubbing it, so the route always builds the bundle itself
//   through the scrubber and never accepts a client-supplied `body.bundle`.
// - latch reset: who cleared the latch is the signed-in operator's own
//   identity, never a body field (P08).

/**
 * Parse `params.id` as a project id, answering 400/404 itself.
 * @param {http.ServerResponse} res
 * @param {object} params
 * @returns {number|null} `null` once this has already answered.
 */
function _v6RequireProjectId(res, params) {
  const projectId = Number(params.id);
  if (!Number.isSafeInteger(projectId) || projectId <= 0) {
    errorResponse(res, 400, 'project id must be a positive integer', 'INVALID_REQUEST');
    return null;
  }
  if (!v6Db().prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) {
    errorResponse(res, 404, `Project "${projectId}" not found`, 'PROJECT_NOT_FOUND');
    return null;
  }
  return projectId;
}

/**
 * Answer a thrown library error as a 4xx with its own `code` (and its own
 * `status` when it carries one, as `WaveSchedulerError` does). Anything
 * without a `code` is a 400 `INVALID_REQUEST`.
 * @param {http.ServerResponse} res
 * @param {Error} err
 * @returns {void}
 */
function _v6RespondThrown(res, err) {
  const code = (err && typeof err.code === 'string') ? err.code : 'INVALID_REQUEST';
  const status = (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500)
    ? err.status : (V6_STATUS_BY_CODE[code] || 400);
  errorResponse(res, status, `v6 request refused: ${err && err.message ? err.message : code}`, code);
}

/** Optional positive-integer query/body value, else `undefined`. */
function _v6OptionalInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

// ── A2b: Recovery Console & circuit (#2991) ──

route('GET', '/api/v6/projects/:id/recovery-console', (req, res, params) => {
  const query = parseQuery(reqUrl(req).search);
  if (!operatorProjectCaller(req, res, 'read a project\'s recovery console')) return;
  const projectId = _v6RequireProjectId(res, params);
  if (projectId === null) return;
  jsonResponse(res, 200, a2bRecovery.recoveryConsole(v6Db(), projectId, { limit: _v6OptionalInt(query && query.limit) }));
});

route('GET', '/api/v6/projects/:id/recovery/circuit', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a project\'s recovery circuit')) return;
  const projectId = _v6RequireProjectId(res, params);
  if (projectId === null) return;
  a2bRecovery.ensureSchema(v6Db());
  jsonResponse(res, 200, a2bRecovery.circuitState(v6Db(), projectId));
});

route('POST', '/api/v6/projects/:id/recovery/operator-reset', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'clear a project\'s recovery latch')) return;
  const projectId = _v6RequireProjectId(res, params);
  if (projectId === null) return;
  const actorIdentity = _v6RequireSignedInActor(req);
  if (!actorIdentity) return errorResponse(res, 403, 'Clearing a recovery latch requires a signed-in operator', 'SIGNED_IN_OPERATOR_REQUIRED');
  const b = _v6Body(body);
  if (typeof b.reason !== 'string' || !b.reason.trim()) return errorResponse(res, 400, 'reason is required', 'REASON_REQUIRED');
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'project.writePolicy');
  if (!authz) return;
  // The latch table records the authorizing principal as `cleared_by`; the
  // human who acted rides in the durable reason, from the signed-in session.
  const remediator = a2bRecovery.createRemediator(v6Db(), authz.auth);
  _v6Respond(res, remediator.clearLatch({
    principalId: authz.principalId, projectId, reason: `${actorIdentity.actor}: ${b.reason.trim()}`
  }));
});

// ── A3: Operating profiles (#2992) ──

route('GET', '/api/v6/operating-profiles', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read the operating profiles')) return;
  jsonResponse(res, 200, {
    profiles: a3Profiles.PROFILES, safetyFloor: a3Profiles.SAFETY_FLOOR, optionalServices: a3Profiles.OPTIONAL_SERVICES,
    resolved: a3Profiles.PROFILES.map((name) => a3Profiles.resolveProfile(name))
  });
});

route('POST', '/api/v6/operating-profiles/resolve', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'resolve an operating profile')) return;
  const b = _v6Body(body);
  _v6Respond(res, a3Profiles.resolveProfile(b.profile, _v6Body(b.overrides)));
});

route('POST', '/api/v6/operating-profiles/overhead', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'aggregate operating-profile benchmark samples')) return;
  const b = _v6Body(body);
  let rows;
  try {
    rows = a3Profiles.profileOverhead(Array.isArray(b.samples) ? b.samples : []);
  } catch (err) {
    return errorResponse(res, 400, `v6 request refused: ${err.message}`, 'INVALID_SAMPLES');
  }
  jsonResponse(res, 200, { rows, deltas: a3Profiles.compareToFull(rows) });
});

// ── C4+D2: Standing failover policy & quota-aware placement (#2993) ──

route('GET', '/api/v6/projects/:id/failover-policy', (req, res, params) => {
  const query = parseQuery(reqUrl(req).search);
  if (!operatorProjectCaller(req, res, 'read a project\'s failover policy')) return;
  const projectId = _v6RequireProjectId(res, params);
  if (projectId === null) return;
  const fleetId = query && typeof query.fleetId === 'string' && query.fleetId ? query.fleetId : null;
  const effective = c4d2Failover.getEffectivePolicy(v6Db(), { projectId, fleetId });
  jsonResponse(res, 200, effective
    ? { ...effective, posture: effective.policy.mode }
    : { policy: null, version: 0, scopeKind: null, posture: 'confirm' });
});

route('PUT', '/api/v6/projects/:id/failover-policy', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'ratify a project\'s failover policy')) return;
  const projectId = _v6RequireProjectId(res, params);
  if (projectId === null) return;
  const b = _v6Body(body);
  const authz = _v6RequireOperatorAuthz(res, v6Db(), projectId, 'project.writePolicy');
  if (!authz) return;
  _v6Respond(res, c4d2Failover.ratifyPolicy(v6Db(), {
    scopeKind: 'project', scopeId: String(projectId), policy: b.policy, expectedVersion: b.expectedVersion,
    principalId: authz.principalId, auth: authz.auth
  }));
});

route('PUT', '/api/v6/fleets/:fleetId/failover-policy', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'ratify a fleet\'s failover policy')) return;
  const b = _v6Body(body);
  const db = v6Db();
  // ratifyPolicy authorizes on EVERY member project; the proven operator
  // vouches for each of them through the same per-project grant.
  const members = db.prepare('SELECT DISTINCT legacy_project_id AS id FROM v6_resources WHERE fleet_id = ? AND legacy_project_id IS NOT NULL')
    .all(params.fleetId).map((r) => r.id);
  let authz = null;
  for (const id of members) {
    authz = _v6OperatorAuthorize(db, id, 'project.writePolicy');
    if (!authz) return errorResponse(res, 404, `Project "${id}" not found`, 'PROJECT_NOT_FOUND');
  }
  if (!authz) return errorResponse(res, 409, `Fleet "${params.fleetId}" has no member projects`, 'FLEET_HAS_NO_MEMBER_PROJECTS');
  // One workspace's operator principal per call: members in different
  // workspaces would need different principals, which ratifyPolicy's
  // single principalId cannot express, so it refuses rather than guesses.
  _v6Respond(res, c4d2Failover.ratifyPolicy(db, {
    scopeKind: 'fleet', scopeId: params.fleetId, policy: b.policy, expectedVersion: b.expectedVersion,
    principalId: authz.principalId, auth: authz.auth
  }));
});

route('GET', '/api/v6/projects/:id/failover-receipts', (req, res, params) => {
  const query = parseQuery(reqUrl(req).search);
  if (!operatorProjectCaller(req, res, 'read a project\'s failover receipts')) return;
  const projectId = _v6RequireProjectId(res, params);
  if (projectId === null) return;
  jsonResponse(res, 200, { receipts: c4d2Failover.listFailoverReceipts(v6Db(), projectId, { limit: _v6OptionalInt(query && query.limit) }) });
});

route('POST', '/api/v6/placement/recommend', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'recommend a model placement')) return;
  const b = _v6Body(body);
  let policy = null;
  if (b.mode === 'auto') {
    const projectId = Number(b.projectId);
    if (!Number.isSafeInteger(projectId) || projectId <= 0) {
      return errorResponse(res, 400, 'auto placement needs projectId, whose ratified policy decides what may auto-apply', 'INVALID_REQUEST');
    }
    const effective = c4d2Failover.getEffectivePolicy(v6Db(), { projectId, fleetId: typeof b.fleetId === 'string' ? b.fleetId : null });
    policy = effective ? effective.policy : null;
  }
  if (!Array.isArray(b.candidates) || !Array.isArray(b.catalog)) {
    return errorResponse(res, 400, 'candidates and catalog must be arrays', 'INVALID_REQUEST');
  }
  _v6Respond(res, c4d2Failover.placeWork({
    mode: b.mode, strategy: b.strategy, job: _v6Body(b.job), candidates: b.candidates, catalog: b.catalog,
    quota: Array.isArray(b.quota) ? b.quota : [], now: Date.now(), policy
  }));
});

/**
 * `roadmap2-data.json`'s default location on the Operator's own machine —
 * the shared roadmap-board checkout, outside this repo (ADR 0024), the same
 * TangleClaw-Shared path convention `data/global-rules.md` already names
 * for shared docs. Overridable via `TANGLECLAW_ROADMAP2_DATA_PATH` for any
 * other machine (CI included), which will not have this path (#3134).
 * @type {string}
 */
const ROADMAP2_DATA_DEFAULT_PATH = '/Users/jasonvaughan/Documents/Projects/Shared/TangleClaw-Shared/roadmap-board/roadmap2-data.json';

/** `LANE_QUEUE.md`'s default location, same convention; overridable via `TANGLECLAW_LANE_QUEUE_PATH`. */
const LANE_QUEUE_DEFAULT_PATH = '/Users/jasonvaughan/Documents/Projects/Shared/TangleClaw-Shared/LANE_QUEUE.md';

/**
 * `roadmap-sync-status.json`'s default location (#3166): `lib/roadmap-vercel-guard.js`
 * names its path as `public/roadmap/roadmap-sync-status.json` relative to the
 * roadmap-board site's own deploy root, which is the same `roadmap-board/`
 * directory {@link ROADMAP2_DATA_DEFAULT_PATH} already names. Overridable via
 * `TANGLECLAW_ROADMAP_SYNC_STATUS_PATH`.
 * @type {string}
 */
const ROADMAP_SYNC_STATUS_DEFAULT_PATH = '/Users/jasonvaughan/Documents/Projects/Shared/TangleClaw-Shared/roadmap-board/public/roadmap/roadmap-sync-status.json';

/**
 * The Sprint Reports Hub's own `index.html` (#3166) — `test/v6-sprint-report-validator-v3.test.js`
 * excerpts real hub markup from `TangleClaw-Shared/sprint-reports/<dir>/index.html`,
 * so the hub itself is the parent of those directories. Overridable via
 * `TANGLECLAW_SPRINT_REPORTS_HUB_PATH`.
 * @type {string}
 */
const SPRINT_REPORTS_HUB_DEFAULT_PATH = '/Users/jasonvaughan/Documents/Projects/Shared/TangleClaw-Shared/sprint-reports/index.html';

/**
 * Fleet-artifact evidence that `group` is `project`'s sprint fleet (#3465):
 * one point each for its shared directory holding a `LANE_QUEUE.md`, holding
 * a `roadmap-board/roadmap2-data.json`, and for the project carrying a tag
 * that names the group (its name without a `-shared`/`-fleet`/` group`
 * suffix, alone or as a tag's leading dash segment). A group with no shared
 * directory scores nothing: there is nothing of a fleet's to read under it.
 * @param {{name?: string, sharedDir?: (string|null)}} group
 * @param {{tags?: string[]}|null} project
 * @returns {number}
 */
function _v6GroupEvidence(group, project) {
  if (!group || !group.sharedDir) return 0;
  const isFile = (p) => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  };
  let score = 0;
  if (isFile(path.join(group.sharedDir, 'LANE_QUEUE.md'))) score += 1;
  if (isFile(path.join(group.sharedDir, 'roadmap-board', 'roadmap2-data.json'))) score += 1;
  const stem = String(group.name || '').toLowerCase().replace(/[\s_-]+(shared|fleet|group)$/, '').trim();
  const tags = project && Array.isArray(project.tags) ? project.tags.map((t) => String(t).toLowerCase()) : [];
  if (stem && tags.some((t) => t === stem || t.startsWith(`${stem}-`))) score += 1;
  return score;
}

/**
 * The group an omitted `?groupId=` resolves to for `project` (#3465), from
 * its ACTUAL memberships only: the one group with a shared directory when
 * there is exactly one, else the single group with the strictly highest
 * {@link _v6GroupEvidence}. Null when no membership has a shared directory,
 * when the best score is a tie, or when no candidate shows any evidence at
 * all -- the caller then reads no fleet's data rather than a guessed one,
 * and never the first row the store happens to return.
 * @param {object|null} project - The resolved project row.
 * @param {Array<{id: string, name?: string, sharedDir?: (string|null)}>} groups - Its memberships.
 * @returns {object|null} The chosen group, or null.
 */
function _v6InferProjectGroup(project, groups) {
  const candidates = (Array.isArray(groups) ? groups : []).filter((g) => g && g.sharedDir);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const scored = candidates.map((g) => ({ g, score: _v6GroupEvidence(g, project) }))
    .sort((a, b) => b.score - a.score);
  if (scored[0].score === 0 || scored[0].score === scored[1].score) return null;
  return scored[0].g;
}

/**
 * The scope a sprint-waves/reports/github-activity request resolves to
 * (#3325 Fleet/Workspace Document & Wave Isolation): which project's and
 * which group's data to read, instead of always this server's own checkout
 * and its own fleet's shared TangleClaw-Shared directory. Query params win
 * when given (`?projectId=`, `?fleetId=`, `?groupId=`); a `projectId` left
 * unstated falls back to the caller's own bound project (a `project`-kind
 * launch binding, {@link sharedDocsAccess.resolveAccess}) -- never to the
 * operator's or an unbound caller's, since neither names a project to
 * resolve. `groupId` left unstated resolves to the first of the resolved
 * project's own groups that actually carries a `sharedDir` (a project can
 * belong to several groups; only one needs to be the shared-docs group a
 * fleet's LANE_QUEUE.md/roadmap2-data.json/sprint-reports/ live under).
 * Every field is null when it could not be resolved, which is also the
 * answer for a request naming no projectId at all and bound to no project
 * (the operator's own dashboard, every caller before #3325) -- every
 * scoped dep below treats a null `projectPath`/`sharedDir` as "use this
 * server's own checkout / this server's own configured shared dir",
 * unchanged from before #3325.
 *
 * An explicit `?projectId=`/`?groupId=` is honoured only for a caller who
 * may actually see it (PRR-A R-Gate Round 1, BLOCKING 1): the operator or
 * the Project Master (every project/group, consistent with how both are
 * treated everywhere else in this file), or a bound project session naming
 * its OWN id. These routes answer any caller, bound or not (#3087), so
 * trusting the query value outright would let an unauthenticated request
 * read a DIFFERENT project's CHANGELOG.md/LANE_QUEUE.md/roadmap data/sprint
 * reports simply by naming it -- the exact cross-project disclosure this
 * guards against. An unauthorized value is dropped, falling back to the
 * caller's own bound default (or null) exactly as if it had named nothing,
 * never answered with a refusal that would itself confirm the id resolves
 * to something.
 * `memberProjectIds` (#3345, #3325 fast-follow): every project id in the
 * resolved `groupId`'s own fleet, `projectId` included -- this is what lets
 * {@link module:lib/native-sprint-tracker.sprintDataFromWaveRuns} find a wave
 * run recorded under a DIFFERENT seat of the same fleet (the operator
 * launched the train from `TiLT-PM`'s project, then clicks into a sibling
 * `TiLT-Builder` seat) instead of answering empty just because the clicked
 * seat's own `projectId` never personally appears on any run's
 * `metadata.projectId`. `null` when `groupId` never resolved (a lone
 * project, or no caller-named project at all) -- `sprintDataFromWaveRuns`
 * falls back to its pre-#3345 exact-`projectId` match in that case, same as
 * before this field existed.
 * `projectName`/`groupName` (#3345, #3325 fast-follow): the resolved
 * project's/group's own display name, so a renderer (`public/sprint-wave-
 * ui.js`) can show which project/fleet it is actually looking at instead of
 * a label hardcoded for this server's own install.
 * @param {object} req - The request (`headers`, and whatever query string it carries)
 * @returns {{projectId: (number|null), fleetId: (string|null), groupId: (string|null),
 *   projectPath: (string|null), sharedDir: (string|null), memberProjectIds: (number[]|null),
 *   projectName: (string|null), groupName: (string|null)}}
 */
function _v6ResolveSprintScope(req) {
  const query = parseQuery(reqUrl(req).search);
  const access = sharedDocsAccess.resolveAccess(req);
  const isGlobalReader = access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER;
  const boundProjectId = access.kind === sharedDocsAccess.KINDS.PROJECT ? access.projectId : null;

  const requestedProjectId = /^\d+$/.test(String(query.projectId || '')) ? Number(query.projectId) : null;
  const projectId = requestedProjectId !== null && (isGlobalReader || requestedProjectId === boundProjectId)
    ? requestedProjectId
    : boundProjectId;

  const fleetId = typeof query.fleetId === 'string' && query.fleetId ? query.fleetId : null;
  let groupId = typeof query.groupId === 'string' && query.groupId ? query.groupId : null;
  // Same authorization as projectId above, via the identical predicate
  // `GET /api/shared-docs` already gates a group read on (server.js, the
  // `sharedDocsAccess.canSeeGroup` call near its `query.groupId` handling).
  if (groupId !== null && !sharedDocsAccess.canSeeGroup(access, groupId)) groupId = null;
  let projectPath = null;
  let projectName = null;
  if (projectId !== null) {
    const project = store.projects.get(projectId);
    projectPath = project ? project.path : null;
    projectName = project ? project.name : null;
    if (groupId === null) {
      // #3465: an omitted group resolves only to a unique, evidence-backed
      // membership -- never to whichever row the store happens to list first.
      const inferred = _v6InferProjectGroup(project, store.projectGroups.getByProject(projectId));
      if (inferred) groupId = inferred.id;
    }
  }
  let sharedDir = null;
  let groupName = null;
  if (groupId !== null) {
    const group = store.projectGroups.get(groupId);
    sharedDir = group ? group.sharedDir : null;
    groupName = group ? group.name : null;
  }
  const memberProjectIds = groupId !== null ? store.projectGroups.listMembers(groupId) : null;
  return { projectId, fleetId, groupId, projectPath, sharedDir, memberProjectIds, projectName, groupName };
}

/**
 * Bare `X.Y.Z` versions a checkout's own `docs/releases/*.md` files name
 * (#3134, factored out of {@link _v6LoadRoadmapData} for #3162's own shipped-
 * versions source, which needs the exact same listing). Reads
 * `scope.projectPath`'s own `docs/releases/` when resolved (#3325), else
 * this server's own (`TANGLECLAW_DOCS_RELEASES_DIR` or `__dirname`'s),
 * unchanged from before #3325. Empty when the directory does not exist.
 * @param {{projectPath?: (string|null)}} [scope]
 * @returns {string[]}
 */
function _v6DocsReleaseVersions(scope = {}) {
  try {
    // #4330 (A-6828-W1-4330-2): a named scope that resolved no checkout has
    // no docs/releases of its own; this install's (or the env override) is
    // read only for a request naming nothing.
    if (_v6ScopeCheckoutRoot(scope) === null) return [];
    const docsReleasesDir = scope.projectPath
      ? path.join(scope.projectPath, 'docs', 'releases')
      : (process.env.TANGLECLAW_DOCS_RELEASES_DIR || path.join(__dirname, 'docs', 'releases'));
    return fs.readdirSync(docsReleasesDir)
      .map((f) => /^v?(\d+\.\d+(?:\.\d+)?)[.-]/.exec(f)).filter(Boolean).map((m) => m[1]);
  } catch {
    return [];
  }
}

/**
 * Every version this checkout can show as already shipped (#3162): every
 * `CHANGELOG.md` released heading, every `docs/releases/v*.md` file, and
 * `version.json`'s own current version (covering the gap between a release
 * landing and its own `docs/releases/v<ver>.md`/CHANGELOG section existing,
 * if those ever ship in a later commit than the version bump itself).
 * Deduplicated; bare (no leading `v`). Never throws: an unreadable
 * `CHANGELOG.md` or `version.json` simply contributes nothing, same as an
 * unreadable `docs/releases/` already does. Reads `scope.projectPath`'s own
 * `CHANGELOG.md`/`version.json` when resolved (#3325), else this server's
 * own (`__dirname`'s), unchanged from before #3325.
 * @param {{projectPath?: (string|null)}} [scope]
 * @returns {string[]}
 */
function _v6ShippedVersions(scope = {}) {
  const nativeSprintTracker = require('./lib/native-sprint-tracker');
  const root = _v6ScopeCheckoutRoot(scope);
  const versions = new Set(_v6DocsReleaseVersions(scope));
  if (root === null) return [...versions]; // #4330: a fleet with no project path has no checkout of its own to read here
  try {
    const changelogText = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
    for (const v of nativeSprintTracker.parseShippedVersionsFromChangelog(changelogText)) versions.add(v);
  } catch { /* CHANGELOG.md unreadable -- docs/releases and version.json still contribute */ }
  try {
    const current = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8')).version;
    if (typeof current === 'string' && current) versions.add(current.replace(/^v/, ''));
  } catch { /* version.json unreadable */ }
  return [...versions];
}

/**
 * The Sprint Reports Hub catalog `GET /api/sprint-waves` and `GET
 * /api/sprint-reports/:version` both render (#3164): one entry per
 * `docs/releases/v*.md` file (excluding `index.md`), titled from that file's
 * own leading `# ` heading when it has one, else a bare `vX.Y.Z` fallback.
 * Deliberately NOT including retrospectives here: this checkout has no
 * structured source naming which multi-version ranges got one (today only
 * the README banner's own hand-written links know), so inventing retrospective
 * entries from a guessed naming convention risks citing a page that was
 * never published. Tracked as a known gap rather than guessed around.
 * @returns {Array<{id: string, version: string, title: string, url: string, kind: string}>}
 */
/**
 * The leading `X.Y.Z` this catalog entry names, for sorting newest-first --
 * the first version number in `id` (a retrospective's id names a range,
 * e.g. `v5.68.0-v5.71.0-retrospective`; its OWN first version is what
 * orders it against the single-version entries around it).
 * @param {{id: string}} entry
 * @returns {number[]} `[major, minor, patch]`, `[0, 0, 0]` if none parses.
 */
function _v6ReportVersionKey(entry) {
  // Patch is optional so the older 2-segment `v5.30`-style status-only
  // entries (no `.Z` at all) still parse, rather than all tying at [0,0,0].
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(entry && entry.id));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : [0, 0, 0];
}

/**
 * The Sprint Reports Hub catalog `GET /api/sprint-waves` and `GET
 * /api/sprint-reports/:version` both render (#3164; extended by PRR-B R-Gate
 * REVISE, BLOCKING 3): one entry per `docs/releases/v*.md` file (excluding
 * `index.md`), titled from that file's own leading `# ` heading when it has
 * one, else a bare `vX.Y.Z` fallback -- plus a `v*-status.md` entry for a
 * version that has ONLY a status doc (an older convention this repo used
 * before every release got full notes; `docs/releases/v5.30-status.md`
 * through roughly `v5.6x` have no matching `vX.Y.Z.md` at all), and
 * every report of the fleet's own `sprint-reports/` folder that this
 * checkout's `docs/releases/` does not already name (#4310): what its hub
 * links and what lies next to it unlinked. So the list is complete whether or
 * not the checkout has pulled `main`. Sorted
 * newest-first by {@link _v6ReportVersionKey}. Reads `scope.projectPath`'s
 * own `docs/releases/` and `scope.sharedDir`'s own reports hub when resolved
 * (#3325), else this server's own only for a request naming nothing
 * ({@link _v6ScopeCheckoutRoot}).
 * @param {{projectId?: (number|null), groupId?: (string|null), fleetId?: (string|null), projectPath?: (string|null), sharedDir?: (string|null)}} [scope]
 * @returns {Array<{id: string, version: (string|null), title: string, url: (string|null), kind: string}>}
 */
function _v6ReportsCatalog(scope = {}) {
  const { listHubReports } = require('./lib/v6/sprint-report-validator-v3');
  const docsReleasesDir = scope.projectPath
    ? path.join(scope.projectPath, 'docs', 'releases')
    : (process.env.TANGLECLAW_DOCS_RELEASES_DIR || path.join(__dirname, 'docs', 'releases'));
  let files = [];
  try {
    // A group or fleet named without a project has no checkout, so no release notes: never this install's.
    if (_v6ScopeCheckoutRoot(scope) !== null) files = fs.readdirSync(docsReleasesDir);
  } catch { /* no docs/releases folder: no release notes */ }
  const out = [];
  const fullNotesVersions = new Set();
  for (const file of files) {
    const m = /^v?(\d+\.\d+\.\d+)\.md$/.exec(file);
    if (!m || file === 'index.md') continue;
    const version = `v${m[1]}`;
    fullNotesVersions.add(version);
    let title = version;
    try {
      const text = fs.readFileSync(path.join(docsReleasesDir, file), 'utf8');
      const heading = /^#\s+(.+)$/m.exec(text);
      if (heading) title = heading[1].trim();
    } catch { /* keep the bare-version fallback title */ }
    out.push({ id: version, version, title, url: `docs/releases/${file}`, kind: 'report' });
  }
  // A `-status.md` file only contributes when the SAME version has no full
  // notes file -- where both exist, the full notes are the real report and
  // the status doc is superseded, not a second entry for the same release.
  for (const file of files) {
    const m = /^v?(\d+(?:\.\d+)?(?:\.\d+)?)-status\.md$/.exec(file);
    if (!m) continue;
    const version = `v${m[1]}`;
    if (fullNotesVersions.has(version)) continue;
    let title = `${version} release status`;
    try {
      const text = fs.readFileSync(path.join(docsReleasesDir, file), 'utf8');
      const heading = /^#\s+(.+)$/m.exec(text);
      if (heading) title = heading[1].trim();
    } catch { /* keep the bare-version fallback title */ }
    out.push({ id: version, version, title, url: `docs/releases/${file}`, kind: 'report' });
  }
  // #4310: the fleet's own reports that this checkout's docs/releases/ does
  // not name -- multi-version retrospectives, which have no file there at all,
  // and every release since the checkout last pulled `main`.
  const known = new Set(out.map((r) => r.id));
  const reportsHub = _v6ReportsHubUrl(scope);
  for (const { dir, title } of listHubReports(_v6LoadReportsHubHtml(scope), _v6ReportDirs(scope))) {
    if (known.has(dir)) continue;
    out.push({
      id: dir,
      version: /^v\d+\.\d+\.\d+$/.test(dir) ? dir : null,
      title,
      url: reportsHub ? `${reportsHub}${dir}/` : null,
      kind: /retrospective/i.test(dir) ? 'retrospective' : 'report'
    });
  }
  out.sort((a, b) => {
    const ka = _v6ReportVersionKey(a);
    const kb = _v6ReportVersionKey(b);
    for (let i = 0; i < 3; i += 1) if (ka[i] !== kb[i]) return kb[i] - ka[i];
    return 0;
  });
  return out;
}

/**
 * The real merge/release commit SHA for an already-tagged version (#3164),
 * via the exact same tag `.github/workflows/release.yml` creates
 * (`docs/release-process.md`'s own chain: "an annotated vX.Y.Z tag"). `git
 * rev-list -n 1` resolves an annotated tag to the commit it points at, not
 * the tag object itself. Returns null for `'current'`, an untagged version,
 * or when `git` itself is unavailable -- never throws. Resolves the tag
 * against `scope.projectPath`'s own checkout when given (#3325), else this
 * server's own (`__dirname`'s), unchanged from before #3325.
 * @param {string} version - `'current'` or `vX.Y.Z`/`X.Y.Z`.
 * @param {{projectPath?: (string|null)}} [scope]
 * @returns {string|null}
 */
function _v6ReleaseCommitFor(version, scope = {}) {
  if (version === 'current') return null;
  const tag = `v${String(version).replace(/^v/, '')}`;
  const cwd = _v6ScopeCheckoutRoot(scope);
  if (cwd === null) return null; // #4330: this checkout's tags are not that fleet's release commits
  try {
    return require('node:child_process').execFileSync('git', ['rev-list', '-n', '1', tag], {
      cwd, encoding: 'utf8'
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Whether `scope` names a project or a fleet that resolved no shared folder
 * (#3345, PRR-A R-Gate R1 BLOCKING; widened by #4330): every one of this
 * file's `scope.sharedDir ? <that project/fleet's own file> : <this install's
 * own file>` fallbacks must treat this case as "no file at all," never
 * falling through to the second branch -- that branch is THIS server's own
 * shared data, correct only for a request naming nothing at all (the bare
 * operator dashboard, unchanged pre-#3325 behavior). Without this, an
 * ungrouped project's panel shows this install's own roadmap/reports-hub
 * content under that project's name -- the exact cross-project mix-up #3345
 * exists to prevent, caught in review for `_v6LoadRoadmapData` and
 * generalized here to its siblings with the identical shape. #4330
 * (Architect A-6828-W1-4330-1 c): a request naming only a group or a fleet
 * whose group has no shared folder went through the same door, because this
 * asked for a `projectId`; it now holds for every named scope, so the name
 * is older than what it tests, and is kept because the catalog of #4310
 * reads through the same functions.
 * @param {{projectId?: (number|null), groupId?: (string|null), fleetId?: (string|null), sharedDir?: (string|null)}} scope
 * @returns {boolean}
 */
function _v6ScopedToProjectWithNoGroup(scope) {
  return Boolean(scope) && (scope.projectId != null || scope.groupId != null || scope.fleetId != null) && !scope.sharedDir;
}

/**
 * The checkout whose `CHANGELOG.md`, `version.json` and git tags answer for
 * `scope` (#4330): the named project's own path when it resolved one, this
 * install's own checkout only for a request naming nothing, and `null` for a
 * request that names a group or fleet but resolved no project path -- such
 * a request used to read THIS checkout's files and tags as if they were that
 * fleet's (the same door {@link _v6ScopedToProjectWithNoGroup} closes for the
 * shared-folder files).
 * @param {{projectId?: (number|null), groupId?: (string|null), fleetId?: (string|null), projectPath?: (string|null)}} [scope]
 * @returns {string|null}
 */
function _v6ScopeCheckoutRoot(scope = {}) {
  if (scope && scope.projectPath) return scope.projectPath;
  const named = Boolean(scope) && (scope.projectId != null || scope.groupId != null || scope.fleetId != null);
  return named ? null : __dirname;
}

/**
 * `LANE_QUEUE.md`'s own path for `scope`, or null when none applies —
 * `scope.sharedDir`'s own copy when resolved (#3325), else this server's
 * own default (an env override, or `LANE_QUEUE_DEFAULT_PATH`), except a
 * project-scoped-but-ungrouped `scope` ({@link _v6ScopedToProjectWithNoGroup}),
 * which gets no path at all for the same #3345 cross-project reason every
 * sibling "install-wide default file" resolver already follows. Factored
 * out of {@link _v6LoadRoadmapData}'s own inline version so
 * {@link _v6LoadLaneQueueSprintData} (#3356) resolves the identical file
 * for the identical scope, rather than risking the two paths drifting apart.
 * @param {{projectId?: (number|null), sharedDir?: (string|null)}} [scope]
 * @returns {string|null}
 */
function _v6LaneQueuePath(scope = {}) {
  return scope.sharedDir
    ? path.join(scope.sharedDir, 'LANE_QUEUE.md')
    : (_v6ScopedToProjectWithNoGroup(scope) ? null : (process.env.TANGLECLAW_LANE_QUEUE_PATH || LANE_QUEUE_DEFAULT_PATH));
}

/**
 * Parsed `roadmap-sync-status.json`, or null when this machine cannot read
 * it (#3166) -- the same "external, read-only-to-this-checkout, degrade
 * gracefully" contract {@link _v6LoadRoadmapData} already follows for
 * `roadmap2-data.json`. `null` here is a real, meaningful answer to
 * {@link module:lib/native-sprint-tracker.validateRoadmapSyncStatus}: "could
 * not read the status file" fails closed exactly like a status file that
 * reads unhealthy, never like one that was never asked about at all (which
 * is what omitting the `getSyncStatus` dep entirely means instead). Reads
 * `scope.sharedDir`'s own `roadmap-board/public/roadmap/roadmap-sync-status.json`
 * when resolved (#3325), else this server's own, unchanged from before #3325
 * -- except for a project-scoped-but-ungrouped `scope` (#3345), which gets
 * no path at all rather than this install's own ({@link _v6ScopedToProjectWithNoGroup}).
 * @param {{projectId?: (number|null), sharedDir?: (string|null)}} [scope]
 * @returns {*}
 */
function _v6LoadRoadmapSyncStatus(scope = {}) {
  try {
    if (_v6ScopedToProjectWithNoGroup(scope)) throw new Error('no sync-status path for this scope');
    for (const statusPath of _v6RoadmapSyncStatusPaths(scope)) {
      let text;
      try {
        text = fs.readFileSync(statusPath, 'utf8');
      } catch {
        continue;
      }
      return JSON.parse(text);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Where a scope's `roadmap-sync-status.json` may live, in the order to try
 * (#3465): the published `roadmap-board/public/roadmap/` copy first, then
 * the board's own `roadmap-board/` copy, under `scope.sharedDir` or this
 * server's own default. An explicit `TANGLECLAW_ROADMAP_SYNC_STATUS_PATH`
 * names the one file to read.
 * @param {{sharedDir?: (string|null)}} [scope]
 * @returns {string[]}
 */
function _v6RoadmapSyncStatusPaths(scope = {}) {
  if (!scope.sharedDir && process.env.TANGLECLAW_ROADMAP_SYNC_STATUS_PATH) return [process.env.TANGLECLAW_ROADMAP_SYNC_STATUS_PATH];
  const board = scope.sharedDir
    ? path.join(scope.sharedDir, 'roadmap-board')
    : path.dirname(path.dirname(path.dirname(ROADMAP_SYNC_STATUS_DEFAULT_PATH)));
  return [path.join(board, 'public', 'roadmap', 'roadmap-sync-status.json'), path.join(board, 'roadmap-sync-status.json')];
}

/**
 * The Sprint Reports Hub's `index.html` for a scope: the fleet's own under
 * `scope.sharedDir`, else this server's, and null for a project in no group
 * ({@link _v6ScopedToProjectWithNoGroup}), as every reader of that folder must
 * have it.
 * @param {{projectId?: (number|null), sharedDir?: (string|null)}} [scope]
 * @returns {string|null}
 */
function _v6ReportsHubPath(scope = {}) {
  if (_v6ScopedToProjectWithNoGroup(scope)) return null;
  return scope.sharedDir
    ? path.join(scope.sharedDir, 'sprint-reports', 'index.html')
    : (process.env.TANGLECLAW_SPRINT_REPORTS_HUB_PATH || SPRINT_REPORTS_HUB_DEFAULT_PATH);
}

/**
 * The names of the directories next to a scope's hub page that hold a page of
 * their own (#4310). Empty when the folder cannot be read. The caller picks
 * the report directories out of them.
 * @param {{projectId?: (number|null), sharedDir?: (string|null)}} [scope]
 * @returns {string[]}
 */
function _v6ReportDirs(scope = {}) {
  const hubPath = _v6ReportsHubPath(scope);
  if (!hubPath) return [];
  const root = path.dirname(hubPath);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, 'index.html'))).map((e) => e.name);
}

/**
 * The Sprint Reports Hub's own `index.html` text, or null when this machine
 * cannot read it (#3166) -- same degrade-gracefully contract as
 * {@link _v6LoadRoadmapSyncStatus}, including its #3345 no-install-fallback
 * exception for a project-scoped-but-ungrouped `scope`. Reads
 * `scope.sharedDir`'s own `sprint-reports/index.html` when resolved (#3325),
 * else this server's own, unchanged from before #3325.
 * @param {{projectId?: (number|null), sharedDir?: (string|null)}} [scope]
 * @returns {string|null}
 */
function _v6LoadReportsHubHtml(scope = {}) {
  try {
    const hubPath = _v6ReportsHubPath(scope);
    if (!hubPath) throw new Error('no reports-hub path for this scope');
    return fs.readFileSync(hubPath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * One version's own `sprint-reports/vX.Y.Z/index.html` text, or null when
 * this machine cannot read it (#3175, Ruling A871) -- same degrade-
 * gracefully contract as {@link _v6LoadRoadmapSyncStatus}/
 * {@link _v6LoadReportsHubHtml} (including the #3345 no-install-fallback
 * exception for a project-scoped-but-ungrouped `scope`), and the same
 * parent directory {@link SPRINT_REPORTS_HUB_DEFAULT_PATH} already names
 * (the hub's own `index.html` sits directly beside every version's own
 * report directory) -- or `scope.sharedDir`'s own `sprint-reports/` when
 * resolved (#3325), else this server's own, unchanged from before #3325.
 * `version` is validated against {@link module:lib/native-sprint-tracker.SPRINT_VERSION_RE}
 * before it ever reaches a path -- `'current'` and anything malformed
 * answer null rather than resolving a path at all, since neither names a
 * real report directory and letting either reach `path.join` unchecked is
 * how a path-traversal segment would reach the filesystem.
 * @param {string} version
 * @param {{projectId?: (number|null), sharedDir?: (string|null)}} [scope]
 * @returns {string|null}
 */
function _v6LoadSprintReportHtml(version, scope = {}) {
  const { SPRINT_VERSION_RE } = require('./lib/native-sprint-tracker');
  if (typeof version !== 'string' || version === 'current' || !SPRINT_VERSION_RE.test(version)) return null;
  try {
    const reportsHubPath = _v6ReportsHubPath(scope);
    if (!reportsHubPath) throw new Error('no reports-hub path for this scope');
    const dir = `v${version.replace(/^v/, '')}`;
    return fs.readFileSync(path.join(path.dirname(reportsHubPath), dir, 'index.html'), 'utf8');
  } catch {
    return null;
  }
}

/** Most distinct `roadmap2-data.json` files {@link _v6ReadRoadmapCached} keeps parsed (one per fleet in practice). */
const V6_ROADMAP_CACHE_MAX = 16;
/** resolved path -> {mtimeMs, size, data}; insertion order is recency, oldest first. */
const _v6RoadmapCache = new Map();
/** Counters a test reads to tell a cache hit from a re-read (#3465). */
const _v6RoadmapCacheStats = { reads: 0, hits: 0 };

/**
 * A parsed `roadmap2-data.json`, cached by its resolved path, `mtimeMs` and
 * `size` (#3465). Every call stats the file, so a change is seen on the very
 * next request: a different mtime or size re-reads it and replaces that
 * path's entry. At most {@link V6_ROADMAP_CACHE_MAX} paths are kept, the
 * least recently used evicted first. Each caller gets its own deep copy,
 * so nothing a caller does to its answer can reach the cached data. Throws
 * whatever `statSync`/`readFileSync`/`JSON.parse` throws, and caches nothing
 * then, exactly like the uncached read it replaces.
 * @param {string} roadmapPath
 * @returns {*}
 */
function _v6ReadRoadmapCached(roadmapPath) {
  const key = path.resolve(roadmapPath);
  const st = fs.statSync(key);
  const hit = _v6RoadmapCache.get(key);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    _v6RoadmapCacheStats.hits += 1;
    _v6RoadmapCache.delete(key);
    _v6RoadmapCache.set(key, hit);
    return structuredClone(hit.data);
  }
  _v6RoadmapCacheStats.reads += 1;
  const data = JSON.parse(fs.readFileSync(key, 'utf8'));
  _v6RoadmapCache.delete(key);
  _v6RoadmapCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, data });
  while (_v6RoadmapCache.size > V6_ROADMAP_CACHE_MAX) _v6RoadmapCache.delete(_v6RoadmapCache.keys().next().value);
  return structuredClone(data);
}

/**
 * The roadmap data `GET /api/sprint-waves` grounds its release grouping and
 * PR links in (#3134): the real `roadmap2-data.json` when this machine can
 * read it, else a minimal roadmap this checkout can build from its own
 * `docs/releases/*.md` and a readable `LANE_QUEUE.md` — never fabricated,
 * and never cached, so an edit to either source is reflected on the very
 * next request. Reads `scope.sharedDir`'s own
 * `roadmap-board/roadmap2-data.json`/`LANE_QUEUE.md` and `scope.projectPath`'s
 * own `docs/releases/` when resolved (#3325), else this server's own,
 * unchanged from before #3325 -- EXCEPT (#3345, PRR-A R-Gate R1 BLOCKING):
 * that install-wide default is this SERVER's own data, so it is used only
 * for a request naming no project at all (the bare operator dashboard,
 * unchanged pre-#3325 behavior). A project-scoped-but-ungrouped `scope`
 * ({@link _v6ScopedToProjectWithNoGroup}) instead gets an empty roadmap
 * rather than falling through to this install's own
 * `roadmap2-data.json`/`LANE_QUEUE.md` — otherwise an ungrouped project's
 * panel would show THIS install's roadmap/repo link under that project's
 * own name, exactly the cross-project mix-up #3345 exists to prevent.
 * @param {{projectId?: (number|null), projectPath?: (string|null), sharedDir?: (string|null)}} [scope]
 * @returns {{data: object, repo: (string|null), source: string}}
 */
function _v6LoadRoadmapData(scope = {}) {
  const roadmapPath = scope.sharedDir
    ? path.join(scope.sharedDir, 'roadmap-board', 'roadmap2-data.json')
    : (_v6ScopedToProjectWithNoGroup(scope) ? null : (process.env.TANGLECLAW_ROADMAP2_DATA_PATH || ROADMAP2_DATA_DEFAULT_PATH));
  try {
    if (!roadmapPath) throw new Error('no roadmap path for this scope');
    const parsed = _v6ReadRoadmapCached(roadmapPath);
    if (parsed && Array.isArray(parsed.releases)) {
      return { data: parsed, repo: typeof parsed.repo === 'string' ? parsed.repo : null, source: 'roadmap2-data.json' };
    }
  } catch { /* unreadable, missing, not this shape, or no path for this scope -- fall through to the fallback below */ }

  const nativeSprintTracker = require('./lib/native-sprint-tracker');
  const docsReleaseVersions = _v6DocsReleaseVersions(scope);
  let laneQueueText = null;
  try {
    const laneQueuePath = _v6LaneQueuePath(scope);
    if (!laneQueuePath) throw new Error('no lane queue path for this scope');
    laneQueueText = fs.readFileSync(laneQueuePath, 'utf8');
  } catch { /* no shared lane queue visible from this checkout/machine, or none applies to this scope */ }

  return {
    data: nativeSprintTracker.buildRoadmapDataFromFallbackSources({ docsReleaseVersions, laneQueueText }),
    repo: null,
    source: 'fallback'
  };
}

/**
 * This fleet's sprint data as recovered from `LANE_QUEUE.md` alone (#3356)
 * — the fallback for a fleet whose sprint state lives only in that file,
 * with no `v6_wave_runs` row at all for it. Resolves the identical
 * scope-aware path {@link _v6LoadRoadmapData}'s own fallback reads
 * ({@link _v6LaneQueuePath}), so the two never disagree about which file a
 * given scope names. An unreadable/missing file (or a scope that resolves
 * no path at all) degrades to the same empty sprint shape
 * `parseSprintDataFromLaneQueue` itself returns for empty text, never a
 * thrown error.
 * @param {string} version - `'current'` or `X.Y.Z`/`vX.Y.Z`.
 * @param {{projectId?: (number|null), sharedDir?: (string|null)}} [scope]
 * @returns {{version: (string|null), cars: object[], lanes: object[], pullRequests: object[], waves: Array<string[]>, learnings: [], releaseCommit: null}}
 */
function _v6LoadLaneQueueSprintData(version, scope = {}) {
  const nativeSprintTracker = require('./lib/native-sprint-tracker');
  let laneQueueText = '';
  try {
    const laneQueuePath = _v6LaneQueuePath(scope);
    if (!laneQueuePath) throw new Error('no lane queue path for this scope');
    laneQueueText = fs.readFileSync(laneQueuePath, 'utf8');
  } catch { /* no shared lane queue visible from this checkout/machine, or none applies to this scope */ }
  return nativeSprintTracker.parseSprintDataFromLaneQueue(laneQueueText, version);
}

/**
 * The sprint a scope's report is about when no car of the current one is on
 * record (#4310): the one its `LANE_QUEUE.md` names, else the newest release
 * its reports folder, its roadmap or its own checkout shows as shipped. Null
 * when none of them names one. A request for no project or fleet at all does
 * not read this server's own checkout: its releases are TangleClaw's, not a
 * sprint of whoever runs it.
 * @param {{projectId?: (number|null), projectPath?: (string|null), sharedDir?: (string|null)}} [scope]
 * @returns {string|null} `vX.Y.Z`.
 */
function _v6CurrentSprintVersion(scope = {}) {
  const nativeSprintTracker = require('./lib/native-sprint-tracker');
  const { listHubReports } = require('./lib/v6/sprint-report-validator-v3');
  const { newestVersion } = require('./lib/v6/sprint-report-sources');
  let declared = null;
  try {
    const laneQueuePath = _v6LaneQueuePath(scope);
    if (laneQueuePath) declared = nativeSprintTracker.declaredSprintVersion(fs.readFileSync(laneQueuePath, 'utf8'));
  } catch { /* no lane queue for this scope -- the newest release answers */ }
  if (declared) return declared;
  const shipped = _v6LoadRoadmapData(scope);
  const roadmapReleases = shipped.source === 'fallback' ? [] : shipped.data.releases;
  return newestVersion([
    ...listHubReports(_v6LoadReportsHubHtml(scope), _v6ReportDirs(scope)).map((r) => r.dir),
    ...roadmapReleases.filter((r) => r && /^(?:shipped|released)$/i.test(String(r.status))).map((r) => String(r.version)),
    ...(scope.projectPath ? _v6ShippedVersions(scope) : [])
  ]);
}

/**
 * True when semver `a` is strictly newer than semver `b` (`vX.Y.Z` or
 * `X.Y.Z`, either side) — major, then minor, then patch; any missing or
 * non-numeric segment reads as `0` rather than throwing, since a sprint
 * version string is never guaranteed to carry all three.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function _v6IsNewerSemver(a, b) {
  const parts = (v) => String(v).replace(/^v/, '').split('.').map((n) => Number(n) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/**
 * Which of two sprint-data sources `getSprintData` should answer with
 * (#3356): `laneQueueData` when `waveRunsData` has 0 cars for this scope at
 * all, or — only for the `'current'` request (`isCurrent`) — when
 * `laneQueueData` itself has cars AND names a strictly newer sprint than
 * `waveRunsData` does (LANE_QUEUE.md is what a lane updates live, so once
 * it has moved on to a newer sprint than the persisted run still reflects,
 * it is the more current of the two); `waveRunsData` otherwise. Pulled out
 * of `getSprintData` itself so this decision is one pure function a test
 * can drive directly, rather than logic only reachable through the live
 * `v6_wave_runs` table and a real `LANE_QUEUE.md` on disk.
 * @param {object|null} waveRunsData - `sprintDataFromWaveRuns`'s own return (`null` for an unmatched explicit version).
 * @param {object} laneQueueData - `_v6LoadLaneQueueSprintData`'s own return (never `null`).
 * @param {boolean} isCurrent - Whether this is the `'current'` request — gates the newer-version comparison.
 * @returns {object}
 */
function _v6ChooseSprintDataSource(waveRunsData, laneQueueData, isCurrent) {
  const waveCars = waveRunsData && Array.isArray(waveRunsData.cars) ? waveRunsData.cars : [];
  if (waveCars.length === 0) return laneQueueData;
  const laneQueueCars = laneQueueData && Array.isArray(laneQueueData.cars) ? laneQueueData.cars : [];
  if (isCurrent && laneQueueCars.length > 0 && laneQueueData.version && waveRunsData.version
      && _v6IsNewerSemver(laneQueueData.version, waveRunsData.version)) {
    return laneQueueData;
  }
  return waveRunsData;
}

/**
 * Both spellings a Kaizen `logical_project_id` may be recorded under for one
 * project: the exact value plus its `lp-<n>`/bare `<n>` twin when it has that
 * shape, and the value alone otherwise (#3465). Mirrors the ledger's own
 * private normalization, which it does not export.
 * @param {string} id
 * @returns {string[]}
 */
function _v6KaizenIdSpellings(id) {
  const lp = /^lp-(\d+)$/.exec(id);
  if (lp) return [id, lp[1]];
  if (/^\d+$/.test(id)) return [id, `lp-${id}`];
  return [id];
}

/**
 * The exact Kaizen logical-project allowlist for a sprint report bound to one
 * selected scope (#3465). The selected legacy seats are the resolved group's
 * roster when a group resolved (an empty roster selects nothing), else the
 * lone scoped project, else none at all (null: an unscoped report reads no
 * Kaizen). Each selected seat contributes both spellings of its own id, and
 * `v6_legacy_project_map` is read for those numeric ids only, each mapped id
 * with its twin. The ledger's `resolveLogicalProjectIdsForLegacyProject` is
 * deliberately not used: it expands through every group a seat belongs to,
 * so a seat shared with a second fleet would pull that fleet's items into
 * this one's report.
 * @param {{projectId?: (number|null), groupId?: (string|null), memberProjectIds?: (Array<number|string>|null)}} scope
 * @returns {string[]|null} Deduplicated ids, possibly empty; null when unscoped.
 */
function _v6SprintKaizenScopeIds(scope = {}) {
  let selected;
  if (scope.groupId != null && Array.isArray(scope.memberProjectIds)) selected = scope.memberProjectIds;
  else if (scope.projectId != null) selected = [scope.projectId];
  else return null;
  const legacyIds = [...new Set(selected.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const ids = new Set();
  for (const n of legacyIds) for (const spelling of _v6KaizenIdSpellings(String(n))) ids.add(spelling);
  if (legacyIds.length) {
    const rows = v6Db().prepare(
      `SELECT DISTINCT logical_project_id FROM v6_legacy_project_map WHERE legacy_project_id IN (${legacyIds.map(() => '?').join(',')})`
    ).all(...legacyIds);
    for (const row of rows) for (const spelling of _v6KaizenIdSpellings(String(row.logical_project_id))) ids.add(spelling);
  }
  return [...ids];
}

/**
 * The Kaizen items, Gate 0 feed and report links for a sprint report's
 * resolved scope (#3465), read only through the ledger's own exported
 * readers with the explicit allowlist from {@link _v6SprintKaizenScopeIds}.
 * An empty allowlist stays an empty filter (the ledger returns no rows for
 * it), never a wildcard. Null for an unscoped request: these routes answer
 * any caller, and with no project to scope to the answer would be every
 * fleet's items.
 * @param {{projectId?: (number|null), groupId?: (string|null), memberProjectIds?: (number[]|null), sharedDir?: (string|null)}} [scope]
 * @param {string} [version] - The report's resolved version, for its link.
 * @returns {{items: object[], gate0Feed: object[], links: object}|null}
 */
function _v6SprintKaizen(scope = {}, version) {
  const logicalProjectIds = _v6SprintKaizenScopeIds(scope);
  if (logicalProjectIds === null) return null;
  const db = v6Db();
  return {
    items: e5.listItems(db, { logicalProjectIds, limit: 200 }),
    gate0Feed: e5.gate0Feed(db, { logicalProjectIds }),
    links: _v6SprintReportLinks(scope, version)
  };
}

/**
 * The public address of a scope's Sprint Reports Hub: the GitHub Pages site of
 * the repository its own roadmap names (`https://<owner>.github.io/<repo>/reports/`),
 * or null when it names none. One fleet's reports are never linked under
 * another's repository (#4310).
 * @param {object} scope
 * @returns {string|null} Ends in `/`.
 */
function _v6ReportsHubUrl(scope) {
  const repo = _v6LoadRoadmapData(scope).repo;
  const m = typeof repo === 'string' ? /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(repo) : null;
  return m ? `https://${m[1].toLowerCase()}.github.io/${m[2]}/reports/` : null;
}

/**
 * The Sprint Reports Hub, one version's report, and the roadmap, as links for
 * the resolved scope (#3465). The hub is {@link _v6ReportsHubUrl}, the address
 * the reports catalog links its reports under too, and the roadmap is the
 * scope's repo on GitHub. All null when the scope's roadmap names no repo.
 * @param {object} scope
 * @param {string} [version]
 * @returns {{reportsHub: (string|null), versionReport: (string|null), roadmap: (string|null)}}
 */
function _v6SprintReportLinks(scope, version) {
  const hub = _v6ReportsHubUrl(scope);
  if (!hub) return { reportsHub: null, versionReport: null, roadmap: null };
  const v = typeof version === 'string' && /^v?\d+\.\d+\.\d+$/.test(version) ? `v${version.replace(/^v/, '')}` : null;
  return { reportsHub: hub, versionReport: v ? `${hub}${v}/` : null, roadmap: `https://github.com/${_v6LoadRoadmapData(scope).repo}` };
}

/**
 * Live PRs, open issues, milestones and the latest release for the repo
 * `_v6LoadRoadmapData` resolved (#3134), reusing the exact fetch/header
 * pattern `_v6ProbeGithubConnection` already uses. Public, read-only GitHub
 * data: works unauthenticated (subject to GitHub's lower rate limit for
 * that), and attaches a vault-backed token when this server has one bound
 * for the repo. Fails a single call closed rather than the whole response.
 * Resolves the repo from `scope`'s own roadmap data when given (#3325), else
 * this server's own, unchanged from before #3325.
 * @param {{projectPath?: (string|null), sharedDir?: (string|null)}} [scope]
 * @returns {Promise<object>}
 */
async function _v6SprintGithubActivity(scope = {}) {
  const repo = _v6LoadRoadmapData(scope).repo;
  if (!repo) return { ok: false, error: 'No repo configured in the loaded roadmap data', code: 'NOT_CONFIGURED' };
  const token = _v6GithubSecretStore.get(`vault:${repo.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`);
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'TangleClaw-v6', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const call = async (suffix) => {
    try {
      const r = await fetch(`https://api.github.com/repos/${repo}${suffix}`, { headers, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return { ok: false, status: r.status };
      return { ok: true, body: await r.json() };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };
  const [pulls, issues, milestones, releases] = await Promise.all([
    call('/pulls?state=open&per_page=20'),
    call('/issues?state=open&per_page=20'),
    call('/milestones?state=open&per_page=10'),
    call('/releases?per_page=1')
  ]);
  const latest = releases.ok && Array.isArray(releases.body) ? releases.body[0] : null;
  return {
    ok: true,
    repo,
    pullRequests: pulls.ok ? pulls.body.map((p) => ({ number: p.number, title: p.title, url: p.html_url, draft: Boolean(p.draft) })) : [],
    // GitHub's issues endpoint also returns PRs; this is an issue tracker
    // feed, so a row carrying `pull_request` is filtered out, not duplicated
    // with the pulls list above.
    issues: issues.ok ? issues.body.filter((i) => !i.pull_request).map((i) => ({ number: i.number, title: i.title, url: i.html_url })) : [],
    milestones: milestones.ok
      ? milestones.body.map((m) => ({ title: m.title, openIssues: m.open_issues, closedIssues: m.closed_issues, dueOn: m.due_on, url: m.html_url }))
      : [],
    latestRelease: latest ? { tagName: latest.tag_name, name: latest.name, url: latest.html_url, publishedAt: latest.published_at } : null,
    errors: [pulls, issues, milestones, releases].filter((r) => !r.ok).map((r) => r.status || r.error)
  };
}

// ── Sprint waves & reports (#2644 router, mounted by #3087, Ruling A774) ──
//
// createSprintWaveRouter's five endpoints, each registered through this
// route table (not a pre-dispatch hook) so they get the launch-binding floor,
// body parsing and size limits every route here gets. Live data is the v6
// wave scheduler's persisted runs, mapped by
// nativeSprintTracker.sprintDataFromWaveRuns. GETs are open reads, the
// disjointness check is pure compute over the cars in its body, and sync,
// which writes the roadmap snapshot, is the operator's or the Master's only.
// `fetchRoadmap`/`sync` still has no network source configured (a separate,
// write-side concern from #3134's read-side `getRoadmapData` below), so
// sync still answers 503 NOT_CONFIGURED once a caller is admitted.
{
  const nativeSprintTracker = require('./lib/native-sprint-tracker');
  const { createSprintWaveRouter } = require('./lib/routes/sprint-wave-routes');
  const roadmapFeed = require('./lib/roadmap-feed');
  const waveRuns = () => new c3Waves.SqliteSchedulerStore(v6Db()).read().runs;
  const sprintWaveDeps = {
    // #3325: `resolveScope` is the one dep every scoped call below is fed
    // from, so the DB/launch-binding lookups it needs (store.projects,
    // store.projectGroups, sharedDocsAccess) stay here rather than reaching
    // into the router module, which the router's own JSDoc deliberately
    // keeps free of a live database or network call.
    resolveScope: (req) => _v6ResolveSprintScope(req),
    // #3356: a fleet/project whose sprint state lives only in LANE_QUEUE.md
    // (no v6_wave_runs row at all) still has one. `getSprintData` falls
    // back whenever the wave-runs answer has 0 cars, or whenever
    // LANE_QUEUE.md's own 'current' sprint names a newer version than the
    // wave-runs one does -- the file is what a lane updates live, so once
    // it has moved on to a newer sprint than the persisted run reflects,
    // it is the more current of the two. `getSprintDataForVersion` asks
    // for an EXPLICIT version, never 'current', so only the 0-cars
    // fallback applies there -- there is no "newer" to compare against a
    // version the caller already named.
    getSprintData: (scope) => {
      const waveRunsData = nativeSprintTracker.sprintDataFromWaveRuns(waveRuns(), 'current', scope);
      const laneQueueData = _v6LoadLaneQueueSprintData('current', scope);
      return _v6ChooseSprintDataSource(waveRunsData, laneQueueData, true);
    },
    getSprintDataForVersion: (version, scope) => {
      // #3465: 'current' answers exactly as getSprintData does, so a report
      // for the current sprint and the board never disagree about which
      // source (a stale persisted run, or the newer LANE_QUEUE.md) is current.
      if (version === 'current') {
        const data = _v6ChooseSprintDataSource(nativeSprintTracker.sprintDataFromWaveRuns(waveRuns(), 'current', scope),
          _v6LoadLaneQueueSprintData('current', scope), true);
        // #4310: with no car on record the report still names its sprint.
        return data.version ? data : { ...data, version: _v6CurrentSprintVersion(scope) };
      }
      const waveRunsData = nativeSprintTracker.sprintDataFromWaveRuns(waveRuns(), version, scope);
      const waveCars = waveRunsData && Array.isArray(waveRunsData.cars) ? waveRunsData.cars : [];
      if (waveCars.length > 0) return waveRunsData;
      const laneQueueData = _v6LoadLaneQueueSprintData(version, scope);
      const laneQueueCars = Array.isArray(laneQueueData.cars) ? laneQueueData.cars : [];
      // `waveRunsData` is `null` for an unmatched EXPLICIT version
      // (`sprintDataFromWaveRuns`'s own documented contract) -- the route
      // handler reads that `null` as "404, no sprint data for this version
      // at all." A LANE_QUEUE.md-derived empty-but-non-null shape must
      // never paper over that, so an equally empty laneQueueData falls
      // back to `waveRunsData` itself (preserving null, or `current`'s own
      // non-null empty-sprint shape) rather than this function's own
      // always-truthy empty object.
      return laneQueueCars.length > 0 ? laneQueueData : waveRunsData;
    },
    getRoadmapData: (scope) => _v6LoadRoadmapData(scope),
    // #3465: the resolved fleet's Kaizen items across every member seat.
    getKaizenItems: (scope, version) => _v6SprintKaizen(scope, version),
    // #3345 (#3325 fast-follow): a plain `https://github.com/<repo>` link
    // for whichever repo the resolved roadmap named (`roadmap.repo`) --
    // always a valid link for a repo this GitHub token (or the public,
    // unauthenticated API) can reach, unlike guessing a GitHub Pages URL
    // (`<owner>.github.io/<repo>/`), which only this server's own install
    // happens to have configured and most repos never enable at all. Never
    // installation-specific, so no scope lookup is needed here.
    getRoadmapUrl: (repo) => (typeof repo === 'string' && repo ? `https://github.com/${repo}` : null),
    getGithubActivity: (scope) => _v6SprintGithubActivity(scope),
    // #3162/#3164.
    getShippedVersions: (scope) => _v6ShippedVersions(scope),
    getReports: (scope) => _v6ReportsCatalog(scope),
    getReleaseCommit: (version, scope) => _v6ReleaseCommitFor(version, scope),
    // #3654 (Arc Gate 0 A-V6812-G0-LA-R4.1, M1 Round 3): the authoritative,
    // process-running version -- normalized to `null` at the source against
    // the SAME bare-semver shape `lib/routes/sprint-wave-routes.js` and
    // `_reportFreshness` validate against (`nativeSprintTracker` is already
    // required just above, for `sprintDataFromWaveRuns`), not just the one
    // known `'unknown'` sentinel `_getVersion()` happens to fall back to --
    // any other malformed value this authority could someday answer fails
    // closed the same way. Belt and suspenders with the route's own
    // validation before serializing, not a substitute for it.
    getPlatformVersion: () => {
      const v = _getVersion();
      return typeof v === 'string' && nativeSprintTracker._BARE_VERSION_RE.test(v) ? v : null;
    },
    authorizeSync: (req, res) => {
      if (resolveControlCaller(req).kind === 'master') return true;
      return Boolean(_requireOperatorWrite(req, res, {
        logEvent: 'Refused a sprint wave roadmap sync',
        logContext: {},
        fallbackAction: 'sync the sprint roadmap',
        sameOriginWhat: 'A sprint roadmap sync',
        unauthenticated: 'Sign in to sync the sprint roadmap.',
        machineClient: 'Syncing the sprint roadmap is an operator\'s decision, and a local process is not one.',
        openToken: 'This install has no login, so a roadmap sync must carry the anti-forgery token its dashboard was issued. '
          + 'Reload the dashboard and try again.',
        gateUnsupported: (gateState) => `The sprint roadmap cannot be synced while the login gate is "${gateState}".`
      }));
    }
  };
  // #3166: wired only when THIS install can actually reach a sync-status
  // source -- checked once at mount time, not per-request. Omitting the dep
  // entirely (never calling it with a value that resolves to null) is what
  // keeps `roadmapSyncStatus` absent for every install other than this one
  // operator's own machine, exactly as it read before #3166: a machine with
  // no shared TangleClaw-Shared checkout (every other operator, CI, this
  // repo's own test suite) was never "configured to check" in the first
  // place, and must not read as a false "roadmap sync degraded" alarm just
  // because it lacks a file it never had any reason to have.
  const syncStatusPath = process.env.TANGLECLAW_ROADMAP_SYNC_STATUS_PATH || ROADMAP_SYNC_STATUS_DEFAULT_PATH;
  const reportsHubPath = process.env.TANGLECLAW_SPRINT_REPORTS_HUB_PATH || SPRINT_REPORTS_HUB_DEFAULT_PATH;
  if (_v6RoadmapSyncStatusPaths({}).some((p) => fs.existsSync(p)) || fs.existsSync(syncStatusPath) || fs.existsSync(reportsHubPath)) {
    sprintWaveDeps.getSyncStatus = (scope) => _v6LoadRoadmapSyncStatus(scope);
    sprintWaveDeps.getReportsHubHtml = (scope) => _v6LoadReportsHubHtml(scope);
  }
  // #3175 (Ruling A871), outside the guard above since #4310: a scoped fleet
  // keeps its reports under its own shared directory, whether or not this
  // machine has the default one. The sync verdict reads a report only beside a
  // status source, so this alone raises no "roadmap sync degraded" anywhere.
  sprintWaveDeps.getSprintReportHtml = (version, scope) => _v6LoadSprintReportHtml(version, scope);
  // #3737/#3749 (Arc A6815-G0-R3 ACCEPT; PRR-B Round 2/3 on PR #3751): the
  // real, repo-wide live roadmap feed -- `GET /api/roadmap-feed` already
  // runs this exact default unwired (lib/routes/sprint-wave-routes.js
  // #handleGetRoadmapFeed's own fallback), and wiring it here too is what
  // lets `GET /api/sprint-waves`' own Sprint & Cars fallback
  // (`_fallbackCarsFromFeed`) populate a non-empty `dispatch` for a
  // fresh/public install with 0 `v6_wave_runs` rows. Gated on `require.main
  // === module`, same signal `scripts/with-scratch-server.js` and a real
  // `node server.js` on :3102 both satisfy (both run this file as the
  // process entry point) and every one of this repo's own ~247 test files
  // that `require('../server')` in-process never does (confirmed directly:
  // PRR-B traced `test/server-listen-protocol.test.js`'s failure to this
  // exact top-level mount block running -- with NO guard -- the instant
  // `require('../server')` executes it, spawning a real `gh` subprocess
  // with no network/auth in that container). Without this gate, EVERY
  // test that merely requires this file -- not just the two that boot a
  // real listener -- would do the same. `readProgressAudits` reuses the
  // SAME cached `roadmap2-data.json` reader `_v6LoadRoadmapData` already
  // uses (install-wide, never scope-dependent, matching this route's own
  // "never project/fleet-scoped" contract) -- a machine with no such file
  // (every install but this operator's own) simply never gets the overlay,
  // same as before #3737.
  // #3749 Round 4: this file's own run-as-main guard, spelled identically
  // to the one near this file's bottom, is a landmark
  // `test/master-boot-order.test.js`'s "server.js boots the Master before
  // it listens" assertion searches the raw source text for (via a plain
  // string search, not parsed code) to locate that later block -- it
  // matches the FIRST byte offset the exact text appears at, whichever
  // line wrote it. An earlier revision of this exact line spelled that
  // same guard, byte for byte, and matched that search before the real
  // block ever could, failing it in hosted CI (one failure out of 7986
  // tests). Deliberately assigned to a named variable instead, so the
  // comparison's own source text here no longer reads identically to the
  // landmark the test is searching for.
  const isMainEntry = require.main === module;
  if (isMainEntry) {
    sprintWaveDeps.getRoadmapFeed = () => roadmapFeed.getRoadmapFeed({
      cacheFile: roadmapFeed.cachePath(tangleclawHome.baseDir()),
      readProgressAudits: () => {
        const roadmapPath = process.env.TANGLECLAW_ROADMAP2_DATA_PATH || ROADMAP2_DATA_DEFAULT_PATH;
        const parsed = _v6ReadRoadmapCached(roadmapPath);
        return parsed && Array.isArray(parsed.progress_audits) ? parsed.progress_audits : null;
      },
      // #3803 (Architect ruling A6819-G0-R3): live lane signals, read-only,
      // from the same workload-fleet composition `tc sessions` reads. A
      // throw here leaves the feed exactly as GitHub alone produced it.
      readLaneSignals: () => {
        const workloadFleet = require('./lib/workload-fleet');
        return roadmapFeed.laneSignalsFromFleet(store.sessions.listLiveAll().slice(0, roadmapFeed.MAX_SIGNAL_LANES).map((session) => {
          const project = store.projects.get(session.projectId);
          const projectName = project ? project.name : null;
          const lane = workloadFleet.laneFor(session, { observer: activityObserver, projectName });
          return {
            name: projectName,
            availability: lane.composed.availability,
            receipt: lane.workload.receipt,
            receiptCurrent: lane.workload.provenance === 'explicit-receipt'
          };
        }));
      }
    });
  }
  const sprintWaves = createSprintWaveRouter(sprintWaveDeps);
  for (const endpoint of sprintWaves.endpoints) {
    route(endpoint.method, endpoint.pattern, (req, res, params, body) => endpoint.handler(req, res, params, body));
  }
}

// ── Fleet decider governance (#3460 router, mounted by #3463's prerequisite) ──
//
// lib/routes/v6-fleets.js's three governance endpoints -- GET and PATCH
// /api/v6/fleets/:groupId/settings and POST /api/v6/fleets/:groupId/bulk-config
// -- registered through this route table, like the sprint-wave router above,
// so they get the launch-binding floor, body parsing and size limits every
// route here gets. Each is operator-only through the router's mandatory
// `authorizeOperator`: GET included, because what it serves is the operator's
// governance. It is `_requireOperatorPageRead` here, which is
// `_requireOperatorWrite` for everything but a GET on an install with no login,
// where a browser sends no Origin to check (#4134). `successionDeps` is left to
// lib/fleet-succession.js's own defaults (the real store, the real liveness
// probe, and lib/projects.js#updateProject for each seat).
//
// #3742 adds POST /api/v6/fleets/convert, whose callers (a signed-in
// operator, a Fleet Coordinator's verified launch, or Admin-PM under its
// fleet-provisioning grant) the router tells apart through `resolveCaller`; a
// coordinator is also held to its rotation epoch.
//
// ONLY these four. The same router also defines member add/remove/list
// routes, which carry no operator check of their own; mounting them would
// open an unauthenticated write to a fleet's roster. Membership stays on
// /api/groups/:id/members, which is operator-gated, until those handlers
// have one.
const FLEET_GOVERNANCE_PATTERNS = new Set([
  '/api/v6/fleets/convert',
  '/api/v6/fleets/:groupId/settings',
  '/api/v6/fleets/:groupId/bulk-config'
]);
{
  const { createV6FleetsRouter } = require('./lib/routes/v6-fleets');
  const fleetGovernance = createV6FleetsRouter({
    resolveCaller: (req) => sharedDocsAccess.resolveAccess(req),
    coordinatorRefused: (req, res, projectId) => coordinatorGateRefused(req, res, projectId, 'control-mutate'),
    // #4364: Admin-PM adds seats to a fleet under the Operator's grant. Making
    // them takes minutes, so all of it can be asked for again: that the session
    // which made this call is still the live Admin-PM, and the grant with the
    // authority number the call was made with. A session that cannot be read
    // counts as gone, as it does when the call comes in.
    admitAdminFleet: (req, res) => {
      const action = 'fleet-seat-add';
      const admission = _masterFleetProvisioningAdmission(req, res, 'add seats to a fleet for its coordinator', action);
      if (!admission.admitted) return null;
      const refusal = () => {
        const caller = sharedDocsAccess.resolveBinding(req);
        if (caller.kind !== sharedDocsAccess.KINDS.MASTER) return `LAUNCH_BINDING_INVALID, ${caller.reason}`;
        const now = masterAuthority.evaluateFleetProvisioningCall(store.config.load(),
          { headers: req.headers, action, expectedGeneration: admission.generation });
        return now.allowed ? null : now.code;
      };
      return { kind: 'master', generation: admission.generation, refusal };
    },
    authorizeOperator: (req, res, action) => _requireOperatorPageRead(req, res, {
      logEvent: 'Refused a fleet governance request',
      logContext: { action },
      fallbackAction: action,
      sameOriginWhat: 'A fleet governance request',
      unauthenticated: 'Sign in to manage fleet decider settings.',
      machineClient: 'Fleet decider settings are the operator\'s, and a local process is not one.',
      openToken: 'This install has no login, so a fleet governance request must carry the anti-forgery token its dashboard was issued. '
        + 'Reload the dashboard and try again.',
      gateUnsupported: (gateState) => `Fleet decider settings cannot be managed while the login gate is "${gateState}".`
    })
  });
  for (const endpoint of fleetGovernance.endpoints) {
    if (!FLEET_GOVERNANCE_PATTERNS.has(endpoint.pattern)) continue;
    route(endpoint.method, endpoint.pattern, (req, res, params, body) => endpoint.handler(req, res, params, body));
  }
}

// ── C3: Wave scheduler (#1886) ──

route('POST', '/api/v6/wave-scheduler/topological-waves', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'plan scheduler waves')) return;
  const b = _v6Body(body);
  try {
    jsonResponse(res, 200, { waves: c3Waves.topologicalWaves(Array.isArray(b.cars) ? b.cars : []) });
  } catch (err) {
    _v6RespondThrown(res, err);
  }
});

route('POST', '/api/v6/projects/:id/wave-runs', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'create a wave run')) return;
  const projectId = _v6RequireProjectId(res, params);
  if (projectId === null) return;
  const b = _v6Body(body);
  try {
    const scheduler = new c3Waves.WaveScheduler({ store: new c3Waves.SqliteSchedulerStore(v6Db()) });
    const run = scheduler.createRun({
      id: b.id, fleetId: b.fleetId, cars: Array.isArray(b.cars) ? b.cars : [],
      metadata: { ..._v6Body(b.metadata), projectId }
    });
    jsonResponse(res, 201, run);
  } catch (err) {
    _v6RespondThrown(res, err);
  }
});

route('GET', '/api/v6/projects/:id/wave-runs/:runId', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a wave run')) return;
  const projectId = _v6RequireProjectId(res, params);
  if (projectId === null) return;
  try {
    const run = new c3Waves.WaveScheduler({ store: new c3Waves.SqliteSchedulerStore(v6Db()) }).getRun(params.runId);
    if (!run.metadata || run.metadata.projectId !== projectId) {
      return errorResponse(res, 404, `Run "${params.runId}" not found for this project`, 'RUN_NOT_IN_PROJECT');
    }
    jsonResponse(res, 200, run);
  } catch (err) {
    _v6RespondThrown(res, err);
  }
});

// ── D3: Open-weight qualification (#2994) ──

route('GET', '/api/v6/openweight/catalog', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read the open-weight qualification catalog')) return;
  jsonResponse(res, 200, { roles: d3Openweight.ROLES, providers: d3Openweight.PROVIDERS, tools: d3Openweight.TOOLS, gates: d3Openweight.GATES });
});

route('POST', '/api/v6/openweight/evaluate-probe', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'evaluate an open-weight probe')) return;
  const b = _v6Body(body);
  try {
    jsonResponse(res, 200, d3Openweight.evaluateProbe(b.probe, b.observation, _v6Body(b.options)));
  } catch (err) {
    _v6RespondThrown(res, err);
  }
});

// ── B3: Settings assistant (#2995) ──

route('GET', '/api/v6/settings/catalog', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read the settings catalog')) return;
  jsonResponse(res, 200, { catalog: b3Settings.CATALOG, scopeKinds: b3Settings.SCOPE_KINDS });
});

route('GET', '/api/v6/settings/explain/:key', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'explain a setting')) return;
  try {
    jsonResponse(res, 200, b3Settings.explainSetting(params.key));
  } catch (err) {
    if (err && err.code === 'UNKNOWN_SETTING') return errorResponse(res, 404, `Unknown setting "${params.key}"`, 'UNKNOWN_SETTING');
    _v6RespondThrown(res, err);
  }
});

route('POST', '/api/v6/settings/inspect-overrides', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'inspect a setting\'s overrides')) return;
  const b = _v6Body(body);
  try {
    jsonResponse(res, 200, b3Settings.inspectOverrides(b.key, Array.isArray(b.chain) ? b.chain : []));
  } catch (err) {
    _v6RespondThrown(res, err);
  }
});

route('POST', '/api/v6/settings/validate-patch', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'validate a settings patch')) return;
  const b = _v6Body(body);
  try {
    jsonResponse(res, 200, { ok: true, keys: b3Settings.validatePatch(b.kind, b.patch) });
  } catch (err) {
    _v6RespondThrown(res, err);
  }
});

// ── E6b: Grounded report Q&A (#2996) ──

route('POST', '/api/v6/reports/ask', async (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'ask a question of a report')) return;
  const b = _v6Body(body);
  // No `synthesize` adapter is wired here: the answer is retrieval-only
  // (cited, grounded excerpts), never a model call from this route.
  try {
    const result = await e6bAsk.askReport({
      reports: b.reports, question: b.question, budgetTokens: b.budgetTokens, limitPerReport: b.limitPerReport
    });
    _v6Respond(res, result);
  } catch (err) {
    _v6RespondThrown(res, err);
  }
}, { maxBodySize: _V6_REPORT_ASK_BODY_LIMIT });

// ── F1: Built-in knowledge base (#2997) ──

/** @type {{snapshots: Array<object>}|null} Built once per process from the shipped manual. */
let _v6KnowledgeBase = null;

/**
 * The knowledge base for the RUNNING version, built lazily from the
 * repo's own validated manual manifest (`docs/manual-manifest.json`) and
 * the pages it names — the same source `lib/product-manual.js` checks for
 * doc/code parity, so the help it serves is the documentation this build
 * ships. A page that cannot be read is listed in `missingPages`, never
 * indexed as empty.
 * @returns {{snapshots: Array<object>}|null} `null` when the manifest cannot be read.
 */
function _v6GetKnowledgeBase() {
  if (_v6KnowledgeBase) return _v6KnowledgeBase;
  try {
    // #3485 Part A (A690-LA-W2A condition 1): ONE knowledge base. The manual's
    // pages and the settings registry's virtual pages enter one snapshot
    // through lib/help-index.js, and both the kb/* and help/* routes read
    // this instance.
    const version = /^\d+\.\d+\.\d+$/.test(String(_getVersion())) ? String(_getVersion()) : '0.0.0';
    _v6KnowledgeBase = helpIndex.buildHelpKnowledgeBase({ root: __dirname, version }).kb;
  } catch (err) {
    log.warn('v6 knowledge base unavailable', { error: err.message });
    return null;
  }
  return _v6KnowledgeBase;
}

/**
 * The shared retrieval context from query params: audience `human` unless
 * `nhe` is asked for, a budget (default 1024 tokens), and an optional version.
 * @param {object} query
 * @returns {{audience: string, budgetTokens: number, version?: string}}
 */
function _v6KbContext(query) {
  const q = query || {};
  const ctx = { audience: q.audience === 'nhe' ? 'nhe' : 'human', budgetTokens: _v6OptionalInt(q.budgetTokens) || 1024 };
  if (typeof q.version === 'string' && q.version && q.version !== 'latest') ctx.version = q.version;
  return ctx;
}

/**
 * The caller gate of the knowledge-base reads (#3485 Part A, A690-LA-W2A-1):
 * the canonical kb/* routes admit the same callers as their /api/v6/help/*
 * alias — the operator, the Project Master and a launch-bound active
 * session — through ONE implementation, `lib/routes/help.js#helpReadCaller`.
 * This bare name exists so the route-security scan
 * (test/v6-master-release-qualification.test.js) reads the guard as the
 * handler's first statement, exactly as it reads `operatorProjectCaller`.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} action - Completes a refusal sentence
 * @returns {object|null} The caller's access, or null once a refusal was written
 */
function helpReadCaller(req, res, action) {
  return helpRoutes.helpReadCaller(req, res, action);
}

route('GET', '/api/v6/kb/search', (req, res, _params) => {
  const query = parseQuery(reqUrl(req).search);
  if (!helpReadCaller(req, res, 'search the knowledge base')) return;
  const kb = _v6GetKnowledgeBase();
  if (!kb) return errorResponse(res, 503, 'The knowledge base could not be built from docs/manual-manifest.json', 'KB_UNAVAILABLE');
  _v6Respond(res, f1Kb.search(kb, (query && query.q) || '', _v6KbContext(query)));
});

route('GET', '/api/v6/kb/contextual-help', (req, res, _params) => {
  const query = parseQuery(reqUrl(req).search);
  if (!helpReadCaller(req, res, 'read contextual help')) return;
  const kb = _v6GetKnowledgeBase();
  if (!kb) return errorResponse(res, 503, 'The knowledge base could not be built from docs/manual-manifest.json', 'KB_UNAVAILABLE');
  _v6Respond(res, f1Kb.contextualHelp(kb, (query && query.surface) || '', _v6KbContext(query)));
});

// #3485 Part A: the read-only /api/v6/help/* routes, over the same knowledge base.
helpRoutes.register({ getKnowledgeBase: _v6GetKnowledgeBase });

// ── F2: Code-to-doc parity (#2998) ──

route('GET', '/api/v6/doc-parity/families', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read the doc-parity families')) return;
  jsonResponse(res, 200, { schema: f2Parity.REVIEW_SCHEMA, families: f2Parity.FAMILIES });
});

/**
 * The four target docs `lib/v6/f2-code-doc-parity.js` checks by default.
 * That module's own `DEFAULT_TARGETS` is not exported, so this mirrors it;
 * `test/v6-v610-server-routes-integration.test.js` asserts the two agree.
 * @type {Readonly<Record<string, string>>}
 */
const _V6_PARITY_DEFAULT_TARGETS = Object.freeze({
  CLI: 'docs/tc-cli-reference.md',
  ROUTES: 'docs/api-reference.md',
  'PROJECT-CONFIG': 'docs/configuration-reference.md',
  ENGINES: 'docs/engine-guide.md'
});

/**
 * The target docs `checkParity` compares against, read from this checkout:
 * target path -> current text, `undefined` when the file is absent (the
 * shape `checkParity` expects for a missing target).
 * @param {Record<string, string>} targets
 * @returns {Record<string, string|undefined>}
 */
function _v6ReadParityDocs(targets) {
  const root = serverInfo.getRepoRoot();
  const docs = {};
  for (const rel of Object.values(targets)) {
    try {
      docs[rel] = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      docs[rel] = undefined;
    }
  }
  return docs;
}

route('POST', '/api/v6/doc-parity/check', (req, res) => {
  if (!operatorProjectCaller(req, res, 'check code-to-doc parity')) return;
  // Everything is derived server-side from this checkout (PRR-A R1, PR
  // #3030): the extraction, the target list and the docs themselves. No
  // body field is read — a caller-chosen `targets` would let this route
  // read any file it names, and a caller-supplied extraction or docs text
  // would make the parity verdict say whatever the caller wanted.
  const extract = () => f2Parity.extractRepository(serverInfo.getRepoRoot());
  try {
    jsonResponse(res, 200, f2Parity.checkParity(extract, _v6ReadParityDocs(_V6_PARITY_DEFAULT_TARGETS), { targets: _V6_PARITY_DEFAULT_TARGETS }));
  } catch (err) {
    _v6RespondThrown(res, err);
  }
});

// ── F3: Support diagnostic bundle (#2999) ──

route('POST', '/api/v6/support/diagnostic-bundle', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'build a support diagnostic bundle')) return;
  const b = _v6Body(body);
  try {
    jsonResponse(res, 200, f3Support.buildBundle(_v6Body(b.input), { includeLogs: Boolean(b.includeLogs) }));
  } catch (err) {
    _v6RespondThrown(res, err);
  }
});

route('POST', '/api/v6/support/preview-issue', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'preview a support issue')) return;
  const b = _v6Body(body);
  try {
    // Always scrubbed here: a client-supplied `bundle` is never accepted.
    const bundle = f3Support.buildBundle(_v6Body(b.input), { includeLogs: Boolean(b.includeLogs) });
    jsonResponse(res, 200, f3Support.previewIssue(bundle, typeof b.repo === 'string' ? b.repo : 'Jason-Vaughan/TangleClaw'));
  } catch (err) {
    _v6RespondThrown(res, err);
  }
});

// ── H2: Walkthroughs & glossary (#3000) ──

/**
 * Run H2's publication gate for the running build (PRR-B R1, PR #3030).
 * `confirmedSurfaces` comes only from the caller and defaults to none: a
 * walkthrough never confirms its own surfaces, or the gate would pass
 * everything it exists to hold back.
 * @param {object} walkthrough - From `getWalkthrough` (it carries `steps`).
 * @param {string[]} confirmedSurfaces
 * @returns {{publishable: boolean, reasons: string[]}}
 */
function _v6WalkthroughGate(walkthrough, confirmedSurfaces) {
  return h2Walkthroughs.publicationGate(walkthrough, { buildVersion: String(_getVersion()), confirmedSurfaces });
}

/**
 * `?confirmedSurfaces=a,b` as a list, else none.
 * @param {object} query
 * @returns {string[]}
 */
function _v6ConfirmedSurfaces(query) {
  const raw = query && typeof query.confirmedSurfaces === 'string' ? query.confirmedSurfaces : '';
  return raw.split(',').map((x) => x.trim()).filter(Boolean);
}

route('GET', '/api/v6/walkthroughs', (req, res) => {
  if (!operatorProjectCaller(req, res, 'list the walkthroughs')) return;
  const query = parseQuery(reqUrl(req).search);
  const includeUnverified = query.includeUnverified === '1';
  const confirmed = _v6ConfirmedSurfaces(query);
  const walkthroughs = h2Walkthroughs.listWalkthroughs()
    .map((w) => ({ ...w, publication: _v6WalkthroughGate(h2Walkthroughs.getWalkthrough(w.id), confirmed) }))
    .filter((w) => includeUnverified || w.publication.publishable);
  jsonResponse(res, 200, { walkthroughs, includeUnverified, glossary: h2Walkthroughs.GLOSSARY });
});

route('GET', '/api/v6/walkthroughs/:walkthroughId', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a walkthrough')) return;
  const query = parseQuery(reqUrl(req).search);
  const walkthrough = h2Walkthroughs.getWalkthrough(params.walkthroughId);
  if (!walkthrough) return errorResponse(res, 404, `Walkthrough "${params.walkthroughId}" not found`, 'NOT_FOUND');
  const publication = _v6WalkthroughGate(walkthrough, _v6ConfirmedSurfaces(query));
  if (!publication.publishable && query.includeUnverified !== '1') {
    return errorResponse(res, 409, `Walkthrough "${params.walkthroughId}" is not publishable for this build`,
      'UNPUBLISHED_WALKTHROUGH', { reasons: publication.reasons });
  }
  jsonResponse(res, 200, { ...walkthrough, publication });
});

route('POST', '/api/v6/walkthroughs/:walkthroughId/publication-gate', (req, res, params, body) => {
  if (!operatorProjectCaller(req, res, 'check a walkthrough\'s publication gate')) return;
  const walkthrough = h2Walkthroughs.getWalkthrough(params.walkthroughId);
  if (!walkthrough) return errorResponse(res, 404, `Walkthrough "${params.walkthroughId}" not found`, 'NOT_FOUND');
  const b = _v6Body(body);
  const confirmed = Array.isArray(b.confirmedSurfaces) ? b.confirmedSurfaces.filter((x) => typeof x === 'string') : [];
  jsonResponse(res, 200, h2Walkthroughs.publicationGate(walkthrough, {
    buildVersion: typeof b.buildVersion === 'string' && b.buildVersion ? b.buildVersion : String(_getVersion()),
    confirmedSurfaces: confirmed
  }));
});

route('GET', '/api/v6/glossary/:term', (req, res, params) => {
  if (!operatorProjectCaller(req, res, 'read a glossary term')) return;
  const entry = h2Walkthroughs.glossaryTerm(params.term);
  if (!entry) return errorResponse(res, 404, `Glossary term "${params.term}" not found`, 'NOT_FOUND');
  jsonResponse(res, 200, entry);
});

// ── v6.2.0 Wave 2: What-If, Providers, Advisor, Medusa v2, Sandboxing (Car V62-W2-ROUTES) ──
//
// Live wiring for the five v6.2.0 Wave 1 modules (#3001..#3005). Every route
// is OPERATOR-ONLY (`operatorProjectCaller`), GETs included, like the v6.1
// section above. The security invariants the dispatch set (Ruling A658,
// TC-Lane-C N1/N2, KZ-V610-01), each enforced here rather than trusted:
// - G4 advisor: the server owns the repository root, the protected roots,
//   the limits and the clock. A body naming any of them is refused, and the
//   tenant's usage is checked against the caps BEFORE any file is read.
// - A1-Iso: host facts are entirely server-derived; a body carrying `host`
//   or `profile.mountRoots`/`writableRoots` is refused, and the server's
//   environment is never returned.
// - Medusa v2: the compact route is pure (encode/parse/diff). It records
//   no message or wake, since those carry a sender identity an HTTP body
//   could forge.
// - G2b: adapters are exercised offline only; no route here makes an
//   outbound call to a provider.

/**
 * Create the v6.2 module tables (each `ensureSchema` is idempotent).
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {void}
 */
function _v6EnsureV620Schemas(db) {
  e3bWhatIf.ensureSchema(db);
  g4Advisor.ensureSchema(db);
  medusaV2.ensureSchema(db);
  a1Iso.ensureSchema(db);
}

/**
 * `true` (after answering 400) when `body` carries any of `fields`.
 * @param {http.ServerResponse} res
 * @param {object} body
 * @param {string[]} fields
 * @param {string} code
 * @returns {boolean}
 */
function _v6RefuseFields(res, body, fields, code) {
  const present = fields.filter((f) => body[f] !== undefined);
  if (!present.length) return false;
  errorResponse(res, 400, `These fields are server-owned and may not be supplied: ${present.join(', ')}`, code);
  return true;
}

// ── E3b: What-if simulator (#3001) ──

route('POST', '/api/v6/whatif/simulate', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'run a what-if simulation')) return;
  const b = _v6Body(body);
  try {
    jsonResponse(res, 200, e3bWhatIf.simulate(b.scenario));
  } catch (err) {
    errorResponse(res, 400, `v6 request refused: ${err.message}`, 'SCENARIO_INVALID');
  }
});

route('POST', '/api/v6/whatif/compare', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'compare what-if scenarios')) return;
  const b = _v6Body(body);
  try {
    jsonResponse(res, 200, e3bWhatIf.compareScenarios(b.baseline, b.variants));
  } catch (err) {
    errorResponse(res, 400, `v6 request refused: ${err.message}`, 'SCENARIO_INVALID');
  }
});

// ── G2b: Non-GitHub provider adapters (#3002) ──

route('GET', '/api/v6/providers/g2b', (req, res) => {
  if (!operatorProjectCaller(req, res, 'list the G2b provider adapters')) return;
  jsonResponse(res, 200, {
    providers: g2bProviders.PROVIDERS.map((name) => ({ name, ...g2bProviders.createProviderAdapter(name).capabilities() })),
    contract: g2bProviders.verifyContract()
  });
});

route('POST', '/api/v6/providers/g2b/normalize', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'exercise a G2b provider adapter offline')) return;
  const b = _v6Body(body);
  const adapter = typeof b.provider === 'string' ? g2bProviders.createProviderAdapter(b.provider) : null;
  if (!adapter) return errorResponse(res, 400, `Unknown provider "${b.provider}"`, 'UNKNOWN_PROVIDER');
  // Offline only: these three are pure functions of their input. Nothing
  // here performs the request mapOutboundEvent describes.
  if (b.op === 'validateConfig') return jsonResponse(res, 200, adapter.validateConfig(b.config));
  if (b.op === 'normalizeInboundEvent') return jsonResponse(res, 200, adapter.normalizeInboundEvent({ headers: _v6Body(b.headers), payload: _v6Body(b.payload) }));
  if (b.op === 'mapOutboundEvent') {
    const args = { action: b.action, repo: b.repo, draft: b.draft };
    if (typeof b.apiBase === 'string') args.apiBase = b.apiBase;
    return jsonResponse(res, 200, adapter.mapOutboundEvent(args));
  }
  errorResponse(res, 400, 'op must be validateConfig, normalizeInboundEvent or mapOutboundEvent', 'UNKNOWN_OP');
});

// ── G4: Hardened external project advisor (#3003) ──

/** Per-read byte cap for the HTTP advisor, and the token charge it implies. */
const _V6_ADVISOR_MAX_BYTES = 32 * 1024;
const _V6_ADVISOR_READ_TOKENS = Math.ceil(_V6_ADVISOR_MAX_BYTES / 4);

/**
 * The roots the advisor may never read inside, all server-owned. Both
 * TangleClaw homes are listed (#3947): the real `~/.tangleclaw`, so the
 * operator's install stays protected even when `TANGLECLAW_HOME` moves this
 * server's base elsewhere, and that base itself (`tangleclawHome.baseDir()`),
 * which is where this server's own state lives.
 * @returns {string[]}
 */
function _v6AdvisorProtectedRoots() {
  return [serverInfo.getRepoRoot(), os.homedir(), path.join(os.homedir(), '.tangleclaw'), tangleclawHome.baseDir(),
    '/etc', '/var', '/private/etc', '/private/var', g4Advisor.DEFAULT_ADVISOR_ROOT];
}

/**
 * The server-configured root of approved advisor repositories
 * (`TANGLECLAW_ADVISOR_REPOS_ROOT`), or null when unset or unusable. It
 * must be absolute and sit outside every protected root, since
 * `resolveRepoRoot` refuses anything inside one.
 * @returns {string|null}
 */
function _v6AdvisorReposRoot() {
  const raw = process.env.TANGLECLAW_ADVISOR_REPOS_ROOT;
  if (typeof raw !== 'string' || !path.isAbsolute(raw)) return null;
  try {
    return fs.realpathSync(raw);
  } catch {
    return null;
  }
}

route('GET', '/api/v6/advisor/usage', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read advisor usage')) return;
  const query = parseQuery(reqUrl(req).search);
  const tenantId = typeof query.tenantId === 'string' ? query.tenantId : '';
  if (!g4Advisor.SLUG_PATTERN.test(tenantId)) return errorResponse(res, 400, 'tenantId must be a slug', 'TENANT_INVALID');
  _v6EnsureV620Schemas(v6Db());
  jsonResponse(res, 200, { tenantId, limits: g4Advisor.DEFAULT_LIMITS, usage: g4Advisor.createAdvisorLedger(v6Db()).usage(tenantId, Date.now()) });
});

route('POST', '/api/v6/advisor/advise', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'serve an external advisor read')) return;
  const b = _v6Body(body);
  if (_v6RefuseFields(res, b, ['repoRoot', 'protectedRoots', 'advisorRoot', 'limits', 'now', 'estimate', 'maxBytes'], 'SERVER_OWNED_FIELD')) return;
  // The route forwards only selected fields to `advise`, so its own
  // internal-identity refusal would never see these: check them here.
  if (g4Advisor.INTERNAL_SCOPE_FIELDS.some((f) => b[f] !== undefined)) {
    return errorResponse(res, 403, 'The external advisor never acts on an internal project, workspace, session or Medusa identity', 'PROJECT_SCOPE_DENIED');
  }
  const reposRoot = _v6AdvisorReposRoot();
  if (!reposRoot) return errorResponse(res, 503, 'No approved advisor repositories root is configured (TANGLECLAW_ADVISOR_REPOS_ROOT)', 'ADVISOR_REPOS_UNCONFIGURED');
  if (typeof b.tenantId !== 'string' || !g4Advisor.SLUG_PATTERN.test(b.tenantId)) return errorResponse(res, 400, 'tenantId must be a slug', 'TENANT_INVALID');
  if (typeof b.repoSlug !== 'string' || !g4Advisor.SLUG_PATTERN.test(b.repoSlug)) return errorResponse(res, 400, 'repoSlug must be a slug', 'REPO_SLUG_INVALID');
  const db = v6Db();
  _v6EnsureV620Schemas(db);
  const ledger = g4Advisor.createAdvisorLedger(db);
  const now = Date.now();
  // N1: the caps are checked before any file is opened. `advise` still
  // reserves atomically after the read, so this is the early refusal, not
  // the only one.
  const usage = ledger.usage(b.tenantId, now);
  const limits = g4Advisor.DEFAULT_LIMITS;
  if (usage.requestsInWindow >= limits.maxRequests) return errorResponse(res, 429, 'Advisor request rate exceeded', 'RATE_LIMIT');
  if (usage.tokens + _V6_ADVISOR_READ_TOKENS > limits.dailyTokens) return errorResponse(res, 429, 'Advisor daily budget exceeded', 'DAILY_BUDGET');
  const result = g4Advisor.advise({
    tenantId: b.tenantId, repoSlug: b.repoSlug, relativePath: b.relativePath,
    repoRoot: path.join(reposRoot, b.tenantId, b.repoSlug),
    estimate: { tokens: _V6_ADVISOR_READ_TOKENS, usd: 0 }
  }, { ledger, protectedRoots: _v6AdvisorProtectedRoots(), now, maxBytes: _V6_ADVISOR_MAX_BYTES });
  _v6Respond(res, result);
});

// ── R-MED-1: Medusa v2 compact wire, Merkle delta sync, wake coalescer (#3004) ──

route('GET', '/api/v6/medusa-v2/status', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read Medusa v2 status')) return;
  const db = v6Db();
  _v6EnsureV620Schemas(db);
  const count = (table) => {
    try {
      return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    } catch {
      return null;
    }
  };
  let latestRoot = null;
  try {
    // Snapshots are content-addressed with no timestamp, so the most
    // recently inserted row is the latest one saved.
    const row = db.prepare('SELECT hash FROM v6_medusa_v2_snapshots ORDER BY rowid DESC LIMIT 1').get();
    latestRoot = row ? row.hash : null;
  } catch {
    latestRoot = null;
  }
  jsonResponse(res, 200, {
    capability: medusaV2.CAPABILITY,
    storedMessages: count('v6_medusa_v2_messages'),
    pendingWakes: medusaV2.pendingWakes(db).length,
    latestSnapshotRoot: latestRoot,
    benchmark: { available: false, reason: 'lib/v6/medusa-v2-compact-sync.js exports no benchmark' }
  });
});

route('POST', '/api/v6/medusa-v2/compact', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'encode, parse or diff a Medusa v2 compact frame')) return;
  const b = _v6Body(body);
  try {
    if (b.op === 'project') return jsonResponse(res, 200, { card: medusaV2.projectCard(b.envelope) });
    if (b.op === 'parse') return jsonResponse(res, 200, medusaV2.parseCard(b.card));
    if (b.op === 'merkleRoot') return jsonResponse(res, 200, { root: medusaV2.merkleRoot(b.graph) });
    if (b.op === 'diff') return jsonResponse(res, 200, medusaV2.diffGraphs(b.base, b.target));
  } catch (err) {
    return _v6RespondThrown(res, err);
  }
  errorResponse(res, 400, 'op must be project, parse, merkleRoot or diff', 'UNKNOWN_OP');
});

// ── A1-Iso: Host sandboxing (#3005) ──

/**
 * The trusted host facts and policy `planIsolation` takes — all server-
 * derived: the running process's ids, no probed runtime or uid switching
 * (unknown means unavailable, so planning fails closed), and server-owned
 * mount policy (no mount roots: no bind mount is admitted over HTTP).
 * @returns {object}
 */
function _v6ServerHostFacts() {
  const facts = a1Iso.currentHostFacts();
  return { ...facts, home: os.homedir(), mountRoots: [], writableRoots: [], protectedRoots: _v6AdvisorProtectedRoots() };
}

route('GET', '/api/v6/sandboxing/status', (req, res) => {
  if (!operatorProjectCaller(req, res, 'read host sandboxing status')) return;
  const facts = a1Iso.currentHostFacts();
  // The environment is deliberately omitted: it carries the server's secrets.
  jsonResponse(res, 200, {
    modes: a1Iso.ISOLATION_MODES, runtimes: a1Iso.CONTAINER_RUNTIMES,
    host: { uid: facts.uid, gid: facts.gid, runtimes: facts.runtimes, canSwitchUid: facts.canSwitchUid },
    defaultPlan: a1Iso.planIsolation({ mode: 'shared_uid' }, _v6ServerHostFacts())
  });
});

route('POST', '/api/v6/sandboxing/plan', (req, res, _params, body) => {
  if (!operatorProjectCaller(req, res, 'plan a session isolation profile')) return;
  const b = _v6Body(body);
  if (_v6RefuseFields(res, b, ['host', 'home', 'protectedRoots', 'mountRoots', 'writableRoots'], 'SERVER_OWNED_FIELD')) return;
  const profile = _v6Body(b.profile);
  if (_v6RefuseFields(res, profile, ['mountRoots', 'writableRoots', 'home', 'protectedRoots'], 'SERVER_OWNED_FIELD')) return;
  const plan = a1Iso.planIsolation(profile, _v6ServerHostFacts());
  if (plan.ok && plan.launch && plan.launch.env) plan.launch.env = Object.keys(plan.launch.env).sort();
  _v6Respond(res, plan);
});

// ── #3107: rich link unfurling (Open Graph / oEmbed) ──

/** `GET /api/v6/unfurl` successful fetches, by exact URL. Cleared on process restart; that's fine, it just refetches once. */
const _v6UnfurlCache = new Map();
const V6_UNFURL_CACHE_TTL_MS = 10 * 60 * 1000;
const V6_UNFURL_CACHE_MAX = 500;
/**
 * `GET /api/v6/unfurl` FAILED fetches, by exact URL (#3657): a link that
 * just failed answers its cached failure until this expires, instead of
 * being fetched again on every chat poll. Same bound and restart semantics
 * as {@link _v6UnfurlCache}.
 */
const _v6UnfurlFailureCache = new Map();
const V6_UNFURL_FAILURE_TTL_MS = 5 * 60 * 1000;

/**
 * Why a link is not worth unfurling at all, or `null` (#3657).
 * `public/v6-shell.js#unfurlSkipReason` is the client copy: the shell draws
 * no Preview button for these, and this refuses them for any other caller.
 * - `INTERNAL_PATH`: a `/plans/` or `/api/` path. On this server's own host
 *   these sit behind the dashboard's auth gate, which a server-side fetch
 *   cannot pass, and anywhere else `/api/` is an endpoint, not a page.
 * - `API_ENDPOINT`: an API host (`api.*`, `oauth2.*`, `*.googleapis.com`) or
 *   an RPC-style path segment (`v1internal:streamGenerateContent`) -- an
 *   address quoted in conversation text, never a page with a preview.
 * @param {string} url
 * @returns {('INTERNAL_PATH'|'API_ENDPOINT'|null)}
 */
function _v6UnfurlSkipReason(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (/^\/(?:plans|api)(?:\/|$)/i.test(parsed.pathname)) return 'INTERNAL_PATH';
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (/^(?:api|oauth2?)\./.test(host) || host === 'googleapis.com' || host.endsWith('.googleapis.com')) return 'API_ENDPOINT';
  if (parsed.pathname.split('/').some((seg) => seg.includes(':'))) return 'API_ENDPOINT';
  return null;
}

/**
 * A `http.request`/`https.request` custom `lookup` option that always
 * answers with one already-validated, pinned address — factored out so
 * its `opts.all` branch is directly unit-testable (PRR-A R1 WARNING):
 * Node 20+'s `net.autoSelectFamily` defaults to `true` (confirmed live on
 * this runtime) and calls a custom `lookup` with `{all: true}`, which
 * REQUIRES the array callback form (`cb(null, [{address, family}])`) — the
 * plain 3-arg form (`cb(null, address, family)`) throws
 * `ERR_INVALID_IP_ADDRESS` on literally every request otherwise, confirmed
 * by calling the old form directly against a real `https.request` before
 * writing this fix, not assumed from the Node docs alone.
 *
 * No longer used by the route below (#3139 Wave 2: it now delegates the
 * real fetch to `lib/v6/b2-conversation-layer.js#safeUnfurlFetch`, which
 * owns its own pinned lookup) — kept, and still exported, because
 * `test/v6-t2-server-routes-integration.test.js` unit-tests it directly.
 * @param {{address: string, family: number}} pinned
 * @returns {(hostname: string, opts: object, cb: Function) => void}
 */
function _v6PinnedLookup(pinned) {
  return (_hostname, opts, cb) => (opts && opts.all
    ? cb(null, [{ address: pinned.address, family: pinned.family }])
    : cb(null, pinned.address, pinned.family));
}

/**
 * Answer for a link that gave no preview (#4041).
 *
 * A miss is 200 with `ok: false` and the reason: the request was served, and
 * what failed is a page somewhere else. It used to be 502, which every browser
 * console and every check of the server's own errors counted against this
 * server. A refusal by the safety check stays a 4xx, whether it refused the
 * link, an address the link's name resolves to, or a redirect.
 * @param {http.ServerResponse} res
 * @param {string} reason - The failed `b2.safeUnfurlFetch`'s own `reason`.
 * @param {boolean} [cached] - Whether {@link _v6UnfurlFailureCache} answered.
 * @returns {void}
 */
function _v6UnfurlNoPreview(res, reason, cached) {
  const extra = cached ? { cached: true } : {};
  if (b2.isUnfurlRefusal(reason)) return errorResponse(res, 400, `Refused: ${reason}`, 'UNFURL_TARGET_UNSAFE', extra);
  jsonResponse(res, 200, { ok: false, preview: null, reason, ...extra });
}

route('GET', '/api/v6/unfurl', async (req, res) => {
  if (!operatorProjectCaller(req, res, 'unfurl a chat link preview')) return;
  const query = parseQuery(reqUrl(req).search);
  const url = query && typeof query.url === 'string' ? query.url.trim() : '';
  if (!url) return errorResponse(res, 400, 'url is required', 'BAD_REQUEST');

  // A GitHub PR/Issue/Release URL never needs a fetch — the card is built
  // from the URL alone, and github.com always passes the safety check below
  // anyway, so checking this first just avoids the extra step for the
  // common case.
  const gh = b2.parseGitHubEntityUrl(url);
  if (gh) return jsonResponse(res, 200, { ok: true, preview: { kind: 'github', url, ...gh } });

  const safety = b2.evaluateUnfurlTargetSafety(url);
  if (!safety.safe) return errorResponse(res, 400, `Refused: ${safety.reason}`, 'UNFURL_TARGET_UNSAFE');

  // #3139 (PRR-B R1 BLOCKING 3a): a URL whose PATH already names a known
  // video extension is classified straight from the URL — no network fetch
  // at all. Matters for an authenticated/self-signed link (a Tailscale
  // `*.ts.net:8443` clip): `safeUnfurlFetch` would have to negotiate
  // TLS/auth against it just to confirm what the extension already says,
  // and that negotiation is exactly what fails for a self-signed cert this
  // server has no reason to trust. An extensionless `video/*` URL still
  // falls through to `safeUnfurlFetch` below, which classifies it by the
  // response's real Content-Type instead.
  let urlExt = '';
  try { urlExt = path.posix.extname(new URL(url).pathname).slice(1).toLowerCase(); } catch { urlExt = ''; }
  const inlineMimeType = b2.VIDEO_MIME_TYPES[urlExt];
  if (inlineMimeType) return jsonResponse(res, 200, { ok: true, preview: { kind: 'video', url, mimeType: inlineMimeType, finalUrl: url } });

  const skip = _v6UnfurlSkipReason(url);
  if (skip) return errorResponse(res, 400, `Not unfurled: ${skip}`, 'UNFURL_TARGET_SKIPPED');

  const cached = _v6UnfurlCache.get(url);
  if (cached && cached.expiresAt > Date.now()) return jsonResponse(res, 200, { ok: true, preview: cached.preview, cached: true });
  const failed = _v6UnfurlFailureCache.get(url);
  if (failed && failed.expiresAt > Date.now()) return _v6UnfurlNoPreview(res, failed.reason, true);

  // #3139: delegate to `b2.safeUnfurlFetch` — this route used to reimplement
  // its own single-hop, no-video-awareness fetch (`_v6PinnedLookup`'s old
  // neighbor, now removed); the shared helper follows redirects, caps bytes
  // at the same 512KB, and classifies a video Content-Type response as
  // `{kind: 'video'}` instead of buffering it as HTML and failing to parse it.
  const fetched = await b2.safeUnfurlFetch(url);
  if (!fetched.ok) {
    // #3657: remember the failure, except a `RESOLVED_*` safety refusal --
    // that made no outbound connection, and rests on a DNS answer that can
    // change, so it is checked fresh every time.
    if (!/^RESOLVED_/.test(String(fetched.reason))) {
      if (_v6UnfurlFailureCache.size >= V6_UNFURL_CACHE_MAX) _v6UnfurlFailureCache.delete(_v6UnfurlFailureCache.keys().next().value);
      _v6UnfurlFailureCache.set(url, { expiresAt: Date.now() + V6_UNFURL_FAILURE_TTL_MS, reason: fetched.reason });
    }
    return _v6UnfurlNoPreview(res, fetched.reason);
  }
  _v6UnfurlFailureCache.delete(url);

  let preview;
  if (fetched.kind === 'video') {
    preview = { kind: 'video', url, mimeType: fetched.mimeType, finalUrl: fetched.finalUrl };
  } else {
    const og = b2.parseOpenGraphHtml(fetched.html);
    preview = og ? { kind: 'link-unfurl', url, ...og } : { kind: 'link-unfurl', url };
  }
  if (_v6UnfurlCache.size >= V6_UNFURL_CACHE_MAX) _v6UnfurlCache.delete(_v6UnfurlCache.keys().next().value);
  _v6UnfurlCache.set(url, { expiresAt: Date.now() + V6_UNFURL_CACHE_TTL_MS, preview });
  jsonResponse(res, 200, { ok: true, preview });
});

// ── Server Creation ──

/**
 * Report the protocol a constructed server actually speaks.
 *
 * The distinction this exists to preserve: config `httpsEnabled` is *intent*,
 * and `createServer` falls back to plain HTTP whenever HTTPS is asked for
 * without usable cert/key. That is the ordinary fresh-install state, since the
 * shipped default enables HTTPS before any certificate exists — so a startup
 * banner derived from config announced `https://` for a plain-HTTP socket and
 * sent new operators to debug certificates that were never in play. Ask the
 * server, not the config.
 *
 * @param {http.Server|https.Server} server - The constructed server
 * @returns {'https'|'http'} The scheme the server actually serves
 */
function serverProtocol(server) {
  return server instanceof https.Server ? 'https' : 'http';
}

/**
 * Say once, loudly, when `TANGLECLAW_PORT` is set to something unbindable.
 *
 * `httpsSetup.effectiveServerPort` falls back silently by design — it also runs
 * on every config regeneration, so it must not log. That leaves boot responsible
 * for the noise, and boot is where it matters: a silent fallback here would
 * replace the hard `ERR_SOCKET_BAD_PORT` that `server.listen('<typo>')` used to
 * raise with a server quietly listening on a port the plist, `install.sh`'s
 * health check, and any Caddy upstream all disagree with. Same posture as the
 * `httpsFallback` WARN on the listen line (#616): report the fallback, don't
 * hide it.
 *
 * An unset OR empty value is "no override" — not a misconfiguration — so it says
 * nothing. Only a non-empty value the server could never bind is worth an error.
 *
 * Extracted from `main` so the branch is testable (the #616 seam pattern).
 *
 * @param {number} portInUse - The port actually resolved for binding.
 * @param {object} [env] - Environment to read; defaults to `process.env`.
 * @param {object} [logger] - Logger to use; defaults to the module logger.
 * @returns {boolean} Whether a warning was emitted.
 */
function warnUnbindablePortEnv(portInUse, env, logger) {
  const raw = (env || process.env).TANGLECLAW_PORT;
  if (raw === undefined || raw === null || String(raw).trim() === '') return false;
  if (httpsSetup.isBindableServerPort(raw)) return false;
  (logger || log).error(
    'TANGLECLAW_PORT is not a bindable port — ignoring it and using the configured port instead. '
    + 'Fix the value in ~/Library/LaunchAgents/com.tangleclaw.server.plist; until then anything that '
    + 'expects the plist port (health checks, Caddy upstream) will not reach this server.',
    { tangleclawPortEnv: String(raw), portInUse }
  );
  return true;
}

/**
 * How long an idle connection stays open (#4041). It has to outlast the time a
 * proxy in front of this server reuses one, which for Caddy is two minutes.
 *
 * Node's own five seconds do not, and that lost requests. If this server stands
 * still while a request arrives on an idle connection, the idle timer fires
 * first once the server goes on, and closes the connection with the request
 * still unread in it. Caddy sends a lost GET again by itself. A lost POST it
 * answers with a 502, for an action that never reached this server.
 *
 * `headersTimeout` and `requestTimeout`, which cut off a client that never
 * finishes its request, stay at Node's values: they do not count while a
 * connection is idle, so neither has to be longer than this.
 */
const IDLE_CONNECTION_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Create and configure the HTTP/HTTPS server (does not start listening).
 * @param {object} [options]
 * @param {boolean} [options.httpsEnabled] - Use HTTPS
 * @param {string} [options.certPath] - Path to TLS certificate
 * @param {string} [options.keyPath] - Path to TLS private key
 * @returns {http.Server|https.Server}
 */
function createServer(options = {}) {
  let server;
  if (options.httpsEnabled && options.certPath && options.keyPath) {
    try {
      const cert = fs.readFileSync(options.certPath);
      const key = fs.readFileSync(options.keyPath);
      server = https.createServer({ cert, key }, handleRequest);
      log.info('HTTPS enabled', { cert: options.certPath });
    } catch (err) {
      log.warn('HTTPS enabled but cert/key could not be loaded — falling back to HTTP. Fix cert paths in Settings or regenerate via the setup wizard.', {
        certPath: options.certPath,
        keyPath: options.keyPath,
        error: err.message
      });
      server = http.createServer(handleRequest);
    }
  } else {
    if (options.httpsEnabled && (!options.certPath || !options.keyPath)) {
      log.warn('HTTPS enabled but cert/key paths not configured — falling back to HTTP. Run the setup wizard (Settings → HTTPS) to generate certificates.', {
        certPath: options.certPath || null,
        keyPath: options.keyPath || null
      });
    }
    server = http.createServer(handleRequest);
  }
  server.keepAliveTimeout = IDLE_CONNECTION_TIMEOUT_MS;
  const raw = ttydAttach.createRawTerminals({ store });
  rawBrokers.set(server, raw);
  server.once('close', raw.shutdown);
  server.on('upgrade', handleUpgrade);
  return server;
}

// ── Main ──

if (require.main === module) {
  // Every job that goes on by itself is started under a name, which its timers
  // keep: a server pause is logged with what ran during it (#4238).
  const { during } = serverPauses;

  // Configure log level from env or config
  const envLogLevel = process.env.TANGLECLAW_LOG_LEVEL;
  if (envLogLevel) {
    setLevel(envLogLevel);
  }

  // Capture git HEAD SHA at boot for stale-server detection (#199).
  // Doing this before store.init keeps the snapshot honest — any code
  // paths the store init triggers run against the SHA we just stamped.
  serverInfo.captureStartup();
  // Start restart-mechanism detection now, so a Linux host has systemd's
  // answer (queried in the background) before the first page asks for it.
  serverInfo.detectRestartMechanism();

  // Initialize store (needed for config before PID check)
  store.init();
  // #1861 — remember which projects are governed before any request arrives,
  // so a control store that fails later still fails closed for them.
  controlGate.prime();
  const config = store.config.load();

  // #1368 — the install directory may have moved or been renamed while a
  // process manager kept this server running on the old path; the clearest
  // symptom is every UI route 404ing while the API itself stays up, which is
  // why /api/health degrades on this too.
  if (!_checkPublicAssets()) {
    log.error('Static asset directory (public/index.html) is missing or unreadable — UI routes will 404; '
      + 'check if the install directory was moved or renamed while running', { publicDir: PUBLIC_DIR });
  }

  // #3347 (#3345 addendum, quick-note from PM): best-effort -- stages
  // ~/.tangleclaw/tc-cli-staged/ on boot so a lane-local/TCC-safe staged
  // `tc` invocation never lags behind a newly merged verb. Sibling PR
  // #3348 (Car V668-W1-D) merged `scripts/stage-tc-cli.js` itself while
  // this car was mid-build -- its own module deliberately wires up nothing
  // at startup ("none of which this module wires up itself" is its own
  // doc comment's wording), so this IS that wiring, not a duplicate of it.
  // MODULE_NOT_FOUND still logs at debug rather than warn, defensively,
  // for the same install-drift reason the #1369 check two lines down
  // tolerates a moved/renamed directory -- a checkout mid-rebase onto an
  // older tree, or a future revert, should not warn for a condition this
  // call already treats as a safe no-op. The function existing but
  // throwing is a real problem worth a trace either way. Never blocks boot.
  try {
    // eslint-disable-next-line global-require
    const stageTcCli = require('./scripts/stage-tc-cli');
    if (stageTcCli && typeof stageTcCli.stageTcCli === 'function') stageTcCli.stageTcCli();
  } catch (err) { // prawduct:allow prawduct/broad-except -- best-effort staging must never block server boot
    if (err && err.code === 'MODULE_NOT_FOUND') {
      log.debug('tc CLI auto-stage skipped: scripts/stage-tc-cli.js not present in this checkout');
    } else {
      log.warn('tc CLI auto-stage failed', { error: err && err.message });
    }
  }

  // #1369 — the same move/rename leaves a LaunchAgent plist's WorkingDirectory
  // and any persisted cert/key paths pointing at the OLD install directory.
  // Read-only and never-throwing, like the scan it builds on (#1148).
  try {
    const startupAudit = launchAgentScan.auditStartupPaths({
      cwd: __dirname,
      launchAgentsDir: launchAgentScan.defaultLaunchAgentsDir(),
      config
    });
    const startupWarning = launchAgentScan.formatStartupWarning(startupAudit);
    if (startupWarning) log.warn(startupWarning);
  } catch (err) {
    log.warn('Startup LaunchAgent/config path audit failed', { error: err.message });
  }

  // Clear out sessions nobody is coming back for (#1418). At boot rather than
  // on a timer because `authSessions.resolve` already deletes an expired row the
  // moment it meets one, so the rows this catches are only those from browsers
  // that closed for good — a housekeeping problem in a tiny table, not a
  // security one. (Not a prohibition: #98/#268 ban timer-driven UI lifecycle,
  // which says nothing about server-side reaping, and this file already runs
  // `_lockExpiryInterval`.)
  try {
    store.authSessions.sweepExpired();
  } catch (err) {
    // Never fatal. A failed sweep leaves dead rows in a small table; refusing
    // to boot over it would turn a tidiness problem into an outage.
    log.warn('Expired-session sweep failed', { error: err.message });
  }

  // PID file guard — prevent duplicate instances
  const existingPid = pidfile.check();
  if (existingPid) {
    // eslint-disable-next-line no-console
    console.error(`TangleClaw is already running (PID ${existingPid}). Exiting.`);
    process.exit(1);
  }
  pidfile.write();

  // Initialize file logging
  initFileLogging(path.join(store._getBasePath(), 'logs'));

  if (!envLogLevel && config.logLevel) {
    setLevel(config.logLevel);
  }

  // Recover the last process's shared-doc deliveries before a server exists:
  // every delivery it left `pending` becomes `interrupted`, never resent or
  // extended. A failed sweep refuses the start here, before anything listens,
  // a watcher starts or boot touches tmux or the ttyd job, and leaves routing
  // closed in this process: an unrecovered revision could otherwise be
  // extended by a later attestation. After the PID file is written, so the
  // refusal removes only this process's own.
  try {
    const swept = sharedDocRecord.recoverDeliveries();
    if (swept.revisions > 0) log.warn('Shared-doc deliveries interrupted by the last stop: not resent', swept);
  } catch (err) {
    log.error('Refusing to start: interrupted shared-doc deliveries could not be recovered', { error: err.message });
    pidfile.remove();
    process.exit(1);
  }

  // #397 credential durability (2026-07-03 lockout): in caddy mode, if the live
  // Caddyfile carries a basic_auth credential that the canonical config doesn't,
  // adopt it into config at boot — READ-ONLY on the Caddyfile. Makes the working
  // credential durable so every future regeneration (cutover, reset-admin)
  // re-emits the same hash instead of losing it with the file. Never overwrites
  // an existing config credential; non-throwing.
  if (config.ingressMode === 'caddy') {
    caddy.adoptCredentialIntoConfig();
  }

  // #500 — keep the ttyd attach script current in its non-TCC install path
  // (~/.tangleclaw/deploy/). ttyd opens this file per client-connect and is
  // denied Full Disk Access, so a repo-resident copy under ~/Documents freezes
  // ttyd in open() (all sessions black-screen after a ttyd restart). Running at
  // every boot means an update that bumps the repo script refreshes the copy on
  // the ensuing restart. Idempotent + non-throwing.
  ttydAttach.syncAttachScript({ repoDir: __dirname, baseDir: store._getBasePath() });

  // Re-stamp the version into the status bar of sessions that already exist
  // (#745). A session sets its bar once, at creation, so every session that
  // survives an update would otherwise keep naming the version it was born
  // under — and surviving the update is the normal case, since the restart
  // that loads new code leaves tmux running. Boot is the only moment the
  // running version can change, so this needs no polling. Deliberately before
  // listen and synchronous, so a session attached in the first moments after a
  // restart already reads the right version rather than briefly showing the old
  // one: two `tmux` calls per session, ~6ms each, measured at ~58ms across ten
  // sessions. Non-throwing, so a tmux quirk cannot keep the server from
  // listening.
  try {
    tmux.refreshStatusBars();
  } catch (err) {
    log.warn('Status-bar refresh failed', { error: err.message });
  }

  // Say so when tmux's global environment holds a launch identity variable
  // (#2268). A launch decides each of them itself, so none reaches a pane
  // TangleClaw creates; the operator is told because every other session on
  // that tmux server inherits them. Read once, here: the answer is carried on
  // `GET /api/server-info`, which is polled too often to run tmux. Before
  // listen so the first poll already has it, bounded by tmux's read timeout,
  // and non-throwing, so a tmux that does not answer cannot stop the start.
  try {
    require('./lib/launch-identity').reportGlobalIdentity({ read: tmux.readGlobalIdentityKeys, log, setNotice: serverInfo.setLaunchIdentityNotice });
  } catch (err) {
    log.warn('Launch identity report failed', { error: err.name });
  }

  // Pin the INSTALLED ttyd job to its configured interface (#710). install.sh
  // writes that plist once and an update is only a `git checkout`, so without
  // this an existing machine keeps serving a `--writable` terminal — one that
  // execs `tmux attach-session` — to its entire network, while the release notes
  // say otherwise. Same non-fatal contract as the attach-script sync above: it
  // refuses anything it does not recognize, backs up and validates before
  // touching the live job, and restores the previous one if ttyd does not come
  // back. Nothing here can affect the dashboard or this process.
  try {
    const ttydPlan = ttydBind.reconcileInstalledJob({
      home: os.homedir(),
      config,
      deps: {
        fs, path, execFileSync: require('node:child_process').execFileSync,
        uid: process.getuid ? process.getuid() : 0,
        log,
        // Confirm the job actually came back rather than assuming launchctl's
        // silence means success — a valid plist that launchd accepts can still
        // produce a ttyd that exits immediately.
        probe: (port) => {
          const { execFileSync } = require('node:child_process');
          // A missing probe tool is not a failed ttyd. Rolling back a good change
          // because `nc` is absent would be the tool breaking the thing it exists
          // to protect, so an unavailable prober means "unverified", not "dead".
          try {
            execFileSync('command', ['-v', 'nc'], { timeout: 1000, stdio: 'ignore', shell: true });
          } catch {
            log.warn('Skipped ttyd liveness verification — no `nc` on PATH', { port });
            return true;
          }
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            try {
              execFileSync('nc', ['-z', '127.0.0.1', String(port)], { timeout: 1000, stdio: 'ignore' });
              return true;
            } catch { /* not up yet — retry until the deadline */ }
          }
          return false;
        }
      }
    });
    if (ttydPlan.action === 'refuse') {
      // The interface it judged rides along, so a misclassified bind is
      // diagnosable from the log and not only from the notice's presence.
      log.warn('Left the installed ttyd job alone', {
        reason: ttydPlan.reason, iface: ttydPlan.from, stillWide: ttydPlan.stillWide
      });
      // Refusing is correct — guessing at an unrecognized job could take every
      // terminal down. But if the job it declined to touch is still reachable
      // from off the machine, that is an unauthenticated shell on the network,
      // and a log line reaches nobody who is looking at a browser.
      if (ttydPlan.stillWide) {
        serverInfo.setTtydNotice({
          setting: 'ttyd interface',
          severity: 'exposed',
          message: 'TangleClaw could not pin the terminal service to this machine, so it is still '
            + 'accepting connections from your whole network — and it opens a shell with no password. '
            + `TangleClaw did not change it because: ${ttydPlan.reason}. Fix it from a terminal on `
            + 'this machine, or reinstall TangleClaw to regenerate the service definition.'
        });
      }
    }
  } catch (err) {
    log.warn('ttyd bind reconciliation skipped', { error: err.message });
  }

  // Bootstrap port management — resolve actual port (env var takes precedence).
  // Shares the one derivation with every consumer that reports or injects this
  // port, so what we bind and what we tell operators/agents cannot diverge.
  const port = httpsSetup.effectiveServerPort(config);

  warnUnbindablePortEnv(port);
  // AUTH-1 (#395): the ttydPort lease is kept even in caddy mode, where ttyd is
  // socket-bound and nothing listens on :3100. This is deliberate — reserving the
  // port keeps it free so a rollback to direct mode rebinds cleanly, rather than
  // racing another project for it. (Critic warning, ADR 0003.)
  porthub.bootstrap({ ttydPort: config.ttydPort || 3100, serverPort: port });
  during('port leases', () => { porthub.startExpirationTimer(); });

  // AUTH-1 (#395): in 'caddy' ingress mode Caddy terminates TLS and is the only
  // front door, so TC drops to plain HTTP (Caddy reaches it over the loopback).
  // 'direct' mode terminates its own HTTPS. The live cutover is operator-driven;
  // until ingressMode is flipped this branch is inert.
  // This decides the PROTOCOL only — which interfaces either mode binds is
  // lib/bind-policy.js's call, and is no longer implied by the ingress mode.
  const caddyMode = config.ingressMode === 'caddy';
  const effectiveHttps = caddyMode ? false : !!config.httpsEnabled;
  const server = createServer({
    httpsEnabled: effectiveHttps,
    certPath: config.httpsCertPath || null,
    keyPath: config.httpsKeyPath || null
  });

  // Start model status monitor
  during('model status', () => { modelStatus.startMonitor(store.engines.list(), config.modelStatusIntervalMs || 120000); });

  // Start update checker (first check 60s after startup, then on an interval).
  // A rejected `updateCheckIntervalMs` is logged rather than silently swallowed —
  // an operator who set it deserves to know it didn't take.
  const checkInterval = updateChecker.resolveCheckInterval(config.updateCheckIntervalMs);
  if (checkInterval.warning) {
    log.warn(`Ignoring updateCheckIntervalMs: ${checkInterval.warning}`, { usingMs: checkInterval.intervalMs });
  }
  during('update check', () => { updateChecker.startChecker(checkInterval.intervalMs); });

  // Start the Medusa upstream & local Hub drift check (#2956): same
  // "background check, cached, operator can refresh on demand" shape as
  // the TangleClaw update checker just above.
  during('Medusa version check', () => { medusaDrift.start(); });

  // Start eval audit heartbeat watchdog
  during('eval audit watchdog', () => {
    evalAudit.startWatchdog((level, sessionId, project, message) => {
      log.warn('Eval audit watchdog alert', { level, sessionId, project, message });
    });
  });

  // Start sidecar polling for active OpenClaw sessions
  during('OpenClaw polling', () => { sidecar.syncPolling(); });

  // Refresh the master's identity file on every boot, regardless of autoStart.
  // It embeds the TangleClaw API base URL, and only ensureMasterSession used to
  // rewrite it — so with autoStart off, an install whose effective port changed
  // kept telling the master to call a dead port until someone opened the master
  // (#726). Managed projects already heal below via syncAllProjects(); this is
  // the master's equivalent. skipIfAbsent so starting the server never creates
  // master state for an operator who has not used it.
  try {
    // `fleetState` starts the async state pass that fills FLEET.md in; it is
    // fire-and-forget inside, so boot never waits on the fleet's git reads.
    const refreshed = during('Master identity', () => master.refreshMasterIdentity({ skipIfAbsent: true, fleetState: true }));
    if (refreshed.refreshed) log.debug('Master identity refreshed', { home: refreshed.home });
  } catch (err) {
    log.warn('Master identity refresh failed', { error: err.message });
  }

  // The Master at boot (ADR 0023): settle the bridge credential the previous
  // process left, then auto-start the Master if the operator turned that on
  // (master.autoStart). One call, so the reconciliation can never run after a
  // launch and revoke that launch's credential mid-handoff. Before `listen`, so
  // no request or gateway pass can create a Master first. Never fatal — the
  // brain icon's on-demand ensure remains the fallback path.
  during('Master at start', () => { master.bootMaster(); });

  // The Advisor at boot (#2819, Architect Ruling A2819 R1): auto-start it if
  // the operator turned that on (advisor.autoStart). Same never-fatal
  // reasoning as the Master's own boot call — the Morpheus toggle's
  // on-demand launch remains the fallback path.
  during('Advisor at start', () => { advisor.bootAdvisor(); });

  // Drift detector (#595): TangleClaw's own CLAUDE.md is hand-maintained because
  // the Prawduct plugin governs this repo. Compare it against data/global-rules.md
  // at boot so edits made via the API/UI don't silently fail to govern TC itself.
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    const tcClaudeMdPath = path.join(process.cwd(), 'CLAUDE.md');
    const globalRulesPath = path.join(process.cwd(), 'data', 'global-rules.md');
    
    if (fs.existsSync(tcClaudeMdPath) && fs.existsSync(globalRulesPath)) {
      const claudeMdContent = fs.readFileSync(tcClaudeMdPath, 'utf8');
      const globalRulesContent = fs.readFileSync(globalRulesPath, 'utf8').trim();
      
      if (!claudeMdContent.includes(globalRulesContent)) {
        log.warn('DRIFT DETECTED: TangleClaw\'s own CLAUDE.md is out of sync with data/global-rules.md', {
          advisory: 'Global rules were edited but not synced to TC\'s engine config. Run a sync or hand-edit CLAUDE.md to match.'
        });
      }
    }
  } catch (err) {
    log.warn('Global rules drift detection failed', { error: err.message });
  }

  // Run retention policy on startup (purge old eval data)
  try {
    const retentionDays = store.DEFAULT_PROJECT_CONFIG.evalAuditMode.retentionDays || 90;
    const retentionResult = evalAudit.runRetentionPolicy(store, retentionDays);
    if (retentionResult.exchangesPurged > 0) {
      log.info('Startup retention policy', retentionResult);
    }
  } catch (err) {
    log.warn('Startup retention policy failed', { error: err.message });
  }

  // Sync all projects: ensure scaffolding + regenerate engine configs
  try {
    const syncResult = projects.syncAllProjects();
    if (syncResult.synced > 0) {
      log.info('Startup project sync', syncResult);
    }
    if (syncResult.errors.length > 0) {
      log.warn('Startup project sync errors', { errors: syncResult.errors });
    }
  } catch (err) {
    log.warn('Startup project sync failed', { error: err.message });
  }

  // Stranded-config guard (#592): governance files in unregistered ancestor
  // dirs re-inject stale rules into nested projects' sessions (Claude Code
  // loads every ancestor CLAUDE.md). Detection only — see the API route.
  try {
    const strandedResult = projects.scanForStrandedConfigs();
    for (const s of strandedResult.stranded) {
      log.warn('Stranded governance config in ancestor dir (#592)', {
        dir: s.dir,
        files: s.files,
        affectedProjects: s.affectedProjects
      });
    }
  } catch (err) {
    log.warn('Stranded-config scan failed', { error: err.message });
  }

  // Start document lock expiry timer (every 5 minutes)
  const _lockExpiryInterval = during('document locks', () => setInterval(() => {
    try {
      store.documentLocks.expireStale();
    } catch (err) {
      log.warn('Lock expiry sweep failed', { error: err.message });
    }
    // Drafts cleared before an injection are kept only a retention period past
    // their attempt (#1507). A failed sweep leaves them in place.
    const drafts = require('./lib/draft-store').pruneDrafts();
    if (drafts.deleted.length > 0) log.info('Expired kept drafts', { attempts: drafts.deleted.length });
    if (drafts.errors.length > 0) log.warn('Draft retention sweep could not finish', { errors: drafts.errors.length });
  }, 5 * 60 * 1000));

  // Describe the socket that exists, not the one the config asked for.
  const protocol = serverProtocol(server);
  const servingHttps = protocol === 'https';
  // Record the legacy install's "never chosen" state as a real value before
  // anything reads it. Absence of the key identifies such an install exactly
  // once — the next config save of any kind would materialize the default and
  // erase the distinction — so it is converted to an explicit value here and
  // persisted: null (grace) for an install the store shows was used, false for
  // one written by hand before its first boot, which has no remote operator to
  // strand. Everything downstream reads the value, never the file.
  const legacyBind = bindPolicy.migrateLegacyBind(
    config,
    store.config.isKeyPersisted(bindPolicy.OPT_IN_KEY),
    _installPriorUse()
  );
  if (legacyBind.migrated) {
    try {
      store.config.save(config);
      log.info(legacyBind.reason === 'fresh-install'
        ? 'Recorded this install as fresh: its config has no network-binding setting and nothing shows it was used, so it listens on loopback'
        : 'Recorded this install as predating the network-binding setting', {
        setting: bindPolicy.OPT_IN_KEY, reason: legacyBind.reason
      });
    } catch (err) {
      // Non-fatal: the in-memory value still drives this boot correctly, so the
      // operator keeps their access and the warning below still fires. It will
      // simply be re-attempted next start.
      log.warn('Could not persist the network-binding grace state — will retry next start', {
        error: err.message
      });
    }
  }

  const bind = bindPolicy.resolveBind(config);
  const bindHost = bind.host;
  const bindLabel = bind.label;

  // An opt-in that caddy mode overrode is refused out loud. Silently ignoring it
  // would leave the config claiming one thing while the socket does another —
  // and the operator believing they had reopened remote access when they had not.
  if (bind.refusedOptIn) {
    log.warn(
      `Ignoring "${bindPolicy.OPT_IN_KEY}": true — Caddy is the ingress in this mode and already `
      + 'listens on every interface, so a second, plain-HTTP listener beside it would only carry '
      + 'passwords unencrypted. Reach TangleClaw through Caddy. The saved value applies again if '
      + 'you set "ingressMode": "direct".',
      { ingressMode: config.ingressMode }
    );
  }

  // A non-boolean opt-in reads as "not opted in", which is the safe choice — but
  // the operator who typed it believes they reopened the door, so say otherwise.
  if (bind.malformedOptIn) {
    log.warn(
      `Ignoring "${bindPolicy.OPT_IN_KEY}" — it must be a boolean (true or false, unquoted). `
      + 'TangleClaw is treating this as not-opted-in and binding loopback only.',
      { setting: bindPolicy.OPT_IN_KEY, type: typeof config[bindPolicy.OPT_IN_KEY] }
    );
  }

  // An install written before this key existed is still bound wide, deliberately
  // (ADR 0009's 2026-07-28 amendment) — narrowing it would take away the remote
  // access its operator may be using to read this very dashboard, before the
  // credential gate exists to replace it. That is a bounded exposure window, not
  // an accepted state, so it is reported on every boot and on the dashboard until
  // the operator resolves it. Unlike the terminal listener, which is pinned
  // immediately because nothing external addresses it.
  // The gate state decides only whether that wide bind is guarded — an install
  // whose own login is armed is not "reachable with no password". The log line
  // reads it once, at boot; the dashboard's copy is re-derived per request from
  // the recorded bind and that request's gate state (`serverInfo.getServerInfo`),
  // because the login can change without a restart and the bind cannot.
  const bindNotice = bindPolicy.describeNarrowing(
    config, authGate.resolveGateState(() => config, store.authSessions, _gateIngress)
  );
  if (bindNotice) {
    log.warn(bindNotice.message, { setting: bindNotice.setting, severity: bindNotice.severity });
  }
  serverInfo.setBindConfig(config);

  // #1394 — compare the live Caddyfile against the one the generator would
  // write, and report the security properties it does not hold.
  //
  // Caddy-mode only: in direct mode TangleClaw is not behind a Caddyfile, so
  // there is nothing it owns to have drifted.
  //
  // Deferred past listen with setImmediate because it spawns `caddy adapt`
  // twice, and delaying the socket by a subprocess pair to answer a question
  // nobody is waiting on is the wrong trade. Measured once, at boot, and
  // carried on /api/server-info — re-running it per poll would spawn two
  // processes on the route the dashboard polls continuously.
  if (config.ingressMode === 'caddy') {
    setImmediate(() => {
      try {
        const leases = (() => {
          try {
            return store.portLeases.list();
          } catch (err) {
            // Null, not []: an empty list would read as "no lease declares a
            // narrow reach" and turn an unanswered PortHub into a clean bill.
            log.warn('Could not read port leases for the Caddyfile drift check', { error: err.message });
            return null;
          }
        })();
        // The gate state decides whether the baseline still carries
        // `basic_auth`: once TangleClaw's own gate guards the door, a live file
        // without it has not lost a gate.
        const gateState = authGate.resolveGateState(() => config, store.authSessions, _gateIngress);
        const result = caddyDrift.checkCaddyDrift({ config, leases, gateState });
        const notice = caddyDrift.describeDrift(result);
        serverInfo.setCaddyDriftNotice(notice);
        if (notice) {
          log.warn(notice.message, { setting: notice.setting, severity: notice.severity, findings: notice.findings });
        } else {
          log.info('Live Caddyfile holds every security property TangleClaw generates');
        }
      } catch (err) {
        // The check is diagnostic. A fault in it must never take the server
        // down, but it must also not leave the dashboard implying a clean file.
        // Redacted on the way in, not trusted to arrive clean: this path can
        // carry a `caddy adapt` stderr string, which quotes the offending
        // Caddyfile line — and that line can be `basic_auth <user> <hash>`.
        const reason = caddy.redactHashes(`the check itself failed: ${err.message}`);
        log.warn('Caddyfile drift check failed to run', { error: reason });
        serverInfo.setCaddyDriftNotice(caddyDrift.describeDrift({
          measured: false, reason, findings: []
        }));
      }
    });
  }

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      log.error(`Port ${port} is already in use — another process is bound to it. Exiting.`);
      pidfile.remove();
      process.exit(1);
    }
    throw err;
  });

  // #2883: holds the scheduled scorecard refresh's timer handle (or null,
  // when disabled) so shutdown can clear it. Declared here, not inside
  // onListening, so it is in scope for the shutdown function below too.
  let scorecardRefreshTimer = null;

  const onListening = () => {
    // Installed here and not before: until the listener is bound it has no
    // address, the fallback check would be asked about a door that does not
    // exist yet, and with no probe a launch takes the operator-cleared default.
    recoveryDefault.setGateStateProbe(_recoveryGateProbeFor(server));
    log.info(`TangleClaw v${_getVersion()} listening on ${protocol}://${bindLabel}:${port}${caddyMode ? ' (behind Caddy)' : ''}`, {
      node: process.version,
      pid: process.pid,
      https: servingHttps,
      // #864 — the names state-changing requests and WebSocket upgrades are
      // accepted under. Logged because this list is DERIVED (from
      // `certHostUnion` — the certificate's own names, the mkcert defaults, the
      // mDNS name and the two configured public names — plus the bare machine
      // name), and a derivation that misses a legitimate address refuses writes
      // from it. That reads as "the
      // dashboard is broken" unless the operator can see what the server
      // believes it serves. Printing it costs one line and turns a silent
      // refusal into a diff against reality.
      servedHosts: [...httpsSetup.servedHostAllowlist(config)].sort().join(', '),
      // Surfaced only when intent and reality diverge, so the listen line
      // points back at the fallback WARN logged during construction rather
      // than leaving the operator to notice the mismatch themselves.
      ...(effectiveHttps && !servingHttps ? { httpsFallback: true } : {}),
      ingressMode: config.ingressMode || 'direct',
      // WHY this host, not just which one. An operator reading a log to find out
      // why they cannot reach the dashboard needs the reason and the setting
      // that changes it, otherwise the line states the symptom and withholds the
      // cause. `grace` in particular is the one worth spotting: it means the
      // machine is still wide open and nobody has decided yet.
      bind: bind.reason,
      bindSetting: bindPolicy.OPT_IN_KEY
    });
    // #1905 — a configured tailnet name the overlay no longer reports keeps
    // serving (it is what the certificate and the Caddy site were built for),
    // and the observed one is refused until reconciled. Say so at boot, where an
    // operator looking for "why is my MagicDNS name refused" reads first.
    const bootTailnet = hostInventory.resolveTailnetHost(config);
    if (bootTailnet.drift) {
      log.warn('Configured tailnet host differs from the observed overlay name; the observed name '
        + 'is refused until reconciled. Direct mode: POST /api/setup/generate-cert '
        + '{"reconcileTailnet": true}. Caddy mode: POST /api/setup/generate-cert '
        + '{"reconcileTailnet": "prepare"}, then node scripts/ingress-cutover.js --to caddy '
        + `--tailnet-host ${bootTailnet.drift.observed}`,
      bootTailnet.drift);
    }
    // Start ttyd zombie-child watcher (#94). macOS-only; no-op elsewhere.
    during('terminal watcher', () => { ttydWatcher.start(); });
    // First ttyd health reading (#345), so the dashboard's first poll after a
    // restart finds a measurement. Fire-and-forget; the route never awaits one.
    during('health reading', () => { systemHealth.warm(); });
    // Measure from here on how long the server stands still (#4035), for the
    // health route and the footer.
    serverPauses.start();
    // Read ahead what the first launch would otherwise hold the server to read
    // (#4150). Fire-and-forget, a few files at a time.
    during('launch warm-up', () => { launchWarmup.readSessionFiles(); });
    // Start OpenClaw tunnel liveness monitor (#294) — auto-recreates tunnels
    // that die out from under an open Web UI so they self-heal without a
    // manual re-launch.
    during('tunnel monitor', () => { tunnelMonitor.start(); });
    // Start the engine-error monitor (#261): reads each live tmux pane's tail
    // for the engine's own API errors. It reads nothing as a wrap request (#2027).
    during('engine error monitor', () => { engineErrorMonitor.start(); });
    // Start the Medusa wake-nudge monitor (MED-2K9P v2 T2) — idle-gated inbox
    // watcher that types a fixed nudge into an opted-in (`medusaWake`) session
    // when fresh inbound mail is waiting and the pane is at a bare prompt.
    during('wake monitor', () => { medusaWake.start(); });
    // Start the bounded fleet activity observer (#1912, ADR 0020 §5): one
    // asynchronous capture per live session per 10 s tick, within a 3 s budget,
    // so the fleet read can report engine activity without capturing a pane.
    during('activity observer', () => { activityObserver.start(); });
    // Start the Admin Fleet utility-seat automatic recovery monitor (#3443,
    // #3467, Architect Ruling A683-3443-3467-2): reuses the SAME observer
    // just started above, never a second instance. Idempotent and
    // self-`unref()`'d (lib/admin-utility-seats.js#startUtilitySeatMonitor,
    // same start/stop shape as lib/medusa-wake.js); a failure here is logged,
    // never allowed to crash server startup.
    try {
      during('utility seats', () => { adminUtilitySeats.startUtilitySeatMonitor({ observer: activityObserver }); });
    } catch (err) {
      log.warn('Admin Fleet utility-seat monitor failed to start; automatic model-retirement recovery is unavailable for these seats', { error: err.message });
    }
    // Start the Medusa delivery watchdog (#1839): a deterministic pass over
    // durable exchange state that re-arms a wake through the monitor's gates
    // on a durable trigger: a nudge provably not accepted, or the session
    // recorded as ready again after it.
    during('delivery watchdog', () => { medusaWatchdog.start(); });
    // Start every registered startupControl adapter (#1825): each probes its
    // engine's version once, so capability resolution never spawns on a
    // request path, recovers the channels and in-flight fires a restart
    // interrupted, and reaps servers whose sessions ended while TangleClaw was
    // down. Fire transitions go through the service's one writer, so recovery
    // is logged like a live fire.
    for (const [name, adapter] of Object.entries(startupControl.ADAPTERS)) {
      if (typeof adapter.start !== 'function') continue;
      Promise.resolve(during('startup control', () => adapter.start({ applyTransition: (fireId, patch) => startupPrompt.applyFireTransition(fireId, patch) })))
        .catch((err) => log.warn('startupControl adapter failed to start', { adapter: name, error: err.message }));
    }
    // Start the unready-launch monitor (Train 21, #1583) — records the launches
    // that have not attested READY inside their window and nudges each one once,
    // behind the same idle gate the wake monitor uses. It records and reminds;
    // it gates nothing.
    during('unready launches', () => { launchUnready.start(); });
    during('launch blockers', () => { sessions.startLaunchBlockerSweep(); });
    // Start the engine health probe loop (#109): classifies each project's
    // active engine as HEALTHY/DEGRADED/CRASHED on a timer, same start-only-
    // when-live convention as the sweep above — never during a test's
    // `createServer()`, which never enters this block.
    during('engine health', () => { require('./lib/routes/engine-health-routes').startEngineHealthProbeLoop(); });
    // Start the workload nudge monitor (#2262): types one line into a session
    // whose workload report expired, for projects that turned it on. It reads
    // engine activity from the observer above and types only into a pane seen
    // at rest.
    during('workload reminders', () => { workloadNudge.start({ observer: activityObserver }); });
    // Start the check watch monitor (#2323): reads each open watch's check
    // from GitHub about once a minute, records its result, and sends the
    // watch's project a switchboard message. Its own listener is started by
    // its passes, only while there is a watch to send for, and stopped by
    // `stop()`. It types into nothing.
    during('check watch', () => { checkWatch.start(); });
    // Start the lifecycle handoff daemon (#2885, #2838 Slice 3): sweeps every
    // open handoff on a timer and advances the three steps that need no
    // caller identity (checkpointed -> wrap_initiated -> terminal_confirmed
    // -> replacement_launched); the real replacement session's own
    // reconcile-startup/takeover calls, mounted above in lib/routes/
    // sessions.js, drive everything past that.
    during('lifecycle handoffs', () => { lifecycleHandoffDaemon.start(); });
    // Read the usage windows from now on (#4044), so that the first dashboard
    // finds them. The transcript logs are read in a process of their own.
    during('usage windows', () => { usageWindows.startUsageWarmer(); });
    // Arm the scheduled scorecard-cache refresh (#2883). Opt-in and inert
    // by default (scheduleScorecardRefresh's own contract): no config field
    // exists for this yet (lib/store.js is out of this car's envelope), so
    // an operator who wants it sets TANGLECLAW_SCORECARD_SCHEDULE_ENABLED=true;
    // every existing install's behavior is unchanged. Unref'd here, not
    // inside the library (its own "caller decides" contract, same as every
    // other factory/timer this file owns) so this process can still exit
    // on nothing else pending.
    if (process.env.TANGLECLAW_SCORECARD_SCHEDULE_ENABLED === 'true') {
      const scheduled = during('scorecard refresh', () => scorecardWiring.scheduleScorecardRefresh({
        repoDir: serverInfo.getRepoRoot(), baseDir: store._getBasePath(), enabled: true,
        onError: (err) => log.warn('Scheduled scorecard refresh failed', { error: err && err.message })
      }));
      if (scheduled.scheduled) {
        if (scheduled.timer && scheduled.timer.unref) scheduled.timer.unref();
        scorecardRefreshTimer = scheduled.timer;
        log.info('Scorecard refresh scheduled', { intervalMs: scheduled.intervalMs });
      }
    }
    // Re-sync Medusa listeners for live sessions (TC#550, MED-2K9P v2 T4) —
    // listeners are in-memory, so without this a server restart silently
    // deregistered every running session from the switchboard.
    during('Medusa listeners', () => { sessions.resyncMedusaListeners(); });
    // Resume the server's side of any coordinator rotation a restart
    // interrupted (#2032); each step is a compare-and-set, so a pass that had
    // already landed is not repeated.
    during('coordinator rotation', () => { coordinatorRotation.recover(); });
    // Start the decider-reachability/governed-refresh monitor (#2351, #2353):
    // every project with an active coordinator role gets a recurring check
    // for an unreachable appointed decider and a governed refresh falling
    // due. It records a durable decision-routing alert; it never forces a
    // rotation itself.
    during('coordinator rotation', () => { coordinatorRotation.startRefreshMonitor(); });
    // Close the deploy decisions settled by the commit this server started on
    // (#4034): whoever installed it did not have to answer them.
    during('deploy decisions', () => { deployDecisions.atServerStart(); });
    // The Master's half of that re-sync (#996): a Master left running across
    // a TangleClaw restart would otherwise drop off the switchboard until its
    // next ensure. Probes tmux and starts nothing when tmux does not answer.
    during('Master listener', () => { master.resyncMasterMedusa(); });
    // The gateway listens exactly while the bridge is enabled, and its pass
    // carries on any route a restart interrupted. Both do nothing while it is off.
    try {
      during('operator bridge', () => { bridgeGateway.syncListener(); });
    } catch (err) {
      log.warn('Operator bridge listener could not be started', { error: err.message });
    }
    during('operator bridge', () => setInterval(() => {
      bridgeGateway.tick().catch((err) => log.warn('Operator bridge pass failed', { error: err.message }));
    }, BRIDGE_TICK_MS)).unref();
    // Resolve the operator's login PATH once, here, so no request ever pays for
    // it. launchd hands this service `/usr/bin:/bin:/usr/sbin:/sbin`, which
    // contains none of the places an engine CLI actually installs (#346) — and
    // reading the real PATH means starting their shell and running their
    // profile, which is unbounded work that must not happen on the event loop
    // inside a route. Fire-and-forget: detection falls back to this process's
    // own PATH until it lands, which is exactly what it did before.
    during('shared documents', () => { refreshSharedDocWatchers(); });
    during('engine search path', () => engines.refreshDetectionPath()).catch((err) => {
      log.warn('Could not resolve the login PATH at boot; engine detection will see only '
        + 'the PATH launchd gave this service', { error: err && err.message });
    });
  };

  // Loopback unless something is guarding the door — see lib/bind-policy.js.
  // A null host is Node's "every interface", reached only via the explicit opt-in.
  if (bindHost) {
    server.listen(port, bindHost, onListening);
  } else {
    server.listen(port, onListening);
  }

  // Graceful shutdown
  const shutdown = () => {
    log.info('Shutting down');
    pidfile.remove();
    porthub.shutdown({ ttydPort: config.ttydPort || 3100, serverPort: port });
    porthub.stopExpirationTimer();
    modelStatus.stopMonitor();
    updateChecker.stopChecker();
    medusaDrift.stop();
    evalAudit.stopWatchdog();
    sidecar.stopAllPolling();
    ttydWatcher.stop();
    tunnelMonitor.stop();
    engineErrorMonitor.stop();
    medusaWake.stop();
    // Stop the utility-seat monitor BEFORE the observer it reads from, so no
    // in-flight tick can call into a stopped observer (#3443, #3467, Ruling A683-3443-3467-2).
    adminUtilitySeats.stopUtilitySeatMonitor();
    activityObserver.stop();
    medusaWatchdog.stop();
    launchUnready.stop();
    sessions.stopLaunchBlockerSweep();
    sessions.stopWaitingLaunches('TangleClaw is shutting down');
    require('./lib/routes/engine-health-routes').stopEngineHealthProbeLoop();
    workloadNudge.stop();
    coordinatorRotation.stopRefreshMonitor();
    checkWatch.stop();
    lifecycleHandoffDaemon.stop();
    usageWindows.stopUsageWarmer();
    if (scorecardRefreshTimer) clearInterval(scorecardRefreshTimer);
    // Each startupControl adapter's reaper timer (#1825): the timers are unref'd,
    // so this is bookkeeping symmetry with `start`, not what lets the process exit.
    for (const [name, adapter] of Object.entries(startupControl.ADAPTERS)) {
      try {
        if (typeof adapter.stop === 'function') adapter.stop();
      } catch (err) {
        log.warn('startupControl adapter failed to stop', { adapter: name, error: err.message });
      }
    }
    clearInterval(_lockExpiryInterval);
    rawBrokers.get(server)?.shutdown();
    server.close();
    // Shared-doc notices already on their way are given a bounded moment to
    // settle, so a planned restart does not leave them `interrupted`; one that
    // outlasts it is swept at the next boot, as a crash would leave it.
    // So is text being typed into a pane: whoever sent it still has to record it.
    // Settled twice, because a send that was still looking at its pane the first
    // time may have started to type since.
    const settled = () => Promise.race([tmux.settleSends(), new Promise((resolve) => { setTimeout(resolve, SHUTDOWN_NOTICE_DRAIN_MS); })]);
    Promise.allSettled([sharedDocRecord.drain(SHUTDOWN_NOTICE_DRAIN_MS), settled()]).then(settled).finally(() => {
      store.close();
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  // #3315: a closed stdio pipe (the scratch harness that spawned this
  // process died) raises EPIPE on the next console write as an unhandled
  // stream 'error' event otherwise -- swallow it here so it never reaches
  // uncaughtException at all. lib/logger.js carries the matching guard for
  // every OTHER process that requires it; this one covers a write that
  // bypasses the logger (there are none today, but the failure mode this
  // closes is specifically "a write outside the logger's own guard").
  const swallowBrokenPipe = (err) => {
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) return;
  };
  process.stdout.on('error', swallowBrokenPipe);
  process.stderr.on('error', swallowBrokenPipe);

  // #3315: an uncaughtException that is ITSELF caused by a broken pipe
  // (EPIPE/ERR_STREAM_DESTROYED) must not re-log -- log.error's own write
  // can raise the same error again, in a tight, self-sustaining loop (the
  // 100% CPU / 1.2 GB/min incident this issue fixes). A burst guard backs
  // this up for any OTHER repeating exception: more than
  // UNCAUGHT_EXCEPTION_BURST_LIMIT within UNCAUGHT_EXCEPTION_BURST_WINDOW_MS
  // means something is looping, not a one-off, so further logging in that
  // window is skipped too.
  const UNCAUGHT_EXCEPTION_BURST_WINDOW_MS = 10000;
  const UNCAUGHT_EXCEPTION_BURST_LIMIT = 20;
  let _uncaughtBurstWindowStart = 0;
  let _uncaughtBurstCount = 0;
  process.on('uncaughtException', (err) => {
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) return;
    const now = Date.now();
    if (now - _uncaughtBurstWindowStart > UNCAUGHT_EXCEPTION_BURST_WINDOW_MS) {
      _uncaughtBurstWindowStart = now;
      _uncaughtBurstCount = 0;
    }
    _uncaughtBurstCount += 1;
    if (_uncaughtBurstCount > UNCAUGHT_EXCEPTION_BURST_LIMIT) return;
    log.error('Uncaught exception', { error: err.message, stack: err.stack });
  });
  process.on('unhandledRejection', (reason) => {
    log.error('Unhandled rejection', { error: String(reason) });
  });

  // #3315: in scratch mode (scripts/with-scratch-server.js sets this), watch
  // for the parent harness dying without running its cleanup -- a SIGKILL'd
  // harness never reaches its `finally`, so this child is reparented to PID
  // 1 and would otherwise run forever against a since-removed TANGLECLAW_HOME.
  // #3928: nor does anything else then stop the scratch tmux server, so a dead
  // harness (this process has another parent) also starts the cleanup. A home
  // that is gone while the harness lives is the harness's own to clean up after.
  const scratchParentPid = process.env.TANGLECLAW_SCRATCH_PARENT_PID
    ? Number(process.env.TANGLECLAW_SCRATCH_PARENT_PID)
    : null;
  if (Number.isSafeInteger(scratchParentPid) && scratchParentPid > 0) {
    const watchdog = setInterval(() => {
      let parentAlive = true;
      try {
        process.kill(scratchParentPid, 0);
      } catch (_err) {
        parentAlive = false;
      }
      const homeGone = Boolean(process.env.TANGLECLAW_HOME) && !fs.existsSync(process.env.TANGLECLAW_HOME);
      if (process.ppid === 1 || !parentAlive || homeGone) {
        if (process.ppid === scratchParentPid) process.exit(1);
        clearInterval(watchdog);
        require('./lib/scratch-reaper').start(() => process.exit(1));
      }
    }, 1000);
    watchdog.unref();
  }
}


module.exports = { _routePatterns, createServer, _recoveryGateProbeFor, _operatorProofOf, serverProtocol, _setInstallPriorUse, warnUnbindablePortEnv, handleRequest, handleUpgrade, route, matchRoute, jsonResponse, errorResponse, parseBody, parseQuery, reqUrl, MAX_BODY_SIZE, MESSAGE_BODY_LIMIT_BYTES, _setRestartScheduler, _setCutoverSpawner, _recoveryFailures, _openclawProxyHeaders, _openclawWsRequestLines, _hostIsAllowed, _servedHostsOrEmpty, _sharedDocWatchers: sharedDocWatchers, _sharedDocDebounceTimers: docDebounceTimers, _activityObserver: activityObserver, _exchangeCaller: exchangeCaller, _checkPublicAssets, _setPublicDir, _resetTailscaleOriginCacheForTest, _sanitizeOpenclawDirectHeaders, OPENCLAW_DIRECT_CF_HEADERS, _v6PinnedLookup, _v6LaneQueuePath, _v6LoadLaneQueueSprintData, _v6IsNewerSemver, _v6ChooseSprintDataSource, _v6ScopedToProjectWithNoGroup, _v6ScopeCheckoutRoot, _v6DocsReleaseVersions, _v6InferProjectGroup, _v6GroupEvidence, _v6ReadRoadmapCached, _v6RoadmapCache, _v6RoadmapCacheStats, _v6RoadmapSyncStatusPaths, _v6LoadRoadmapData, _v6LoadRoadmapSyncStatus, _v6SprintKaizen, _v6SprintKaizenScopeIds, _v6SprintReportLinks, _v6ReportsCatalog, _v6CurrentSprintVersion, _v6CharterReadCaller };
