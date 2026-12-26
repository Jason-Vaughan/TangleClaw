'use strict';

/*
 * The wrap-run wiring in `public/session.js`, EXECUTED.
 *
 * session.js touches the DOM at load and cannot be required, so the functions
 * that follow a wrap run — the POST, the controller's dispatch and effects, the
 * stream, the status poll, the page-load restore — are sliced out of the real
 * file and run in a vm sandbox. The paint primitives they call
 * (`renderLiveWrapDrawer`, `openWrapDrawer`, …) are recorders, `EventSource` and
 * the timers are fakes the test drives, and the controller and drawer helpers
 * are the real modules.
 *
 * Source pins over these functions were how the previous wiring was guarded, and
 * they passed on code that reads correctly and behaves wrongly. What matters
 * here is behaviour an operator sees: after Retry the drawer resets and follows
 * the new run (#1312), a lost stream still delivers the report, a closed drawer
 * re-opens with the report, and a reload restores the run this tab followed.
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration } = require('./helpers/lift');

const PUBLIC = path.join(__dirname, '..', 'public');
const SESSION_SRC = fs.readFileSync(path.join(PUBLIC, 'session.js'), 'utf8');

const WIRING = [
  'function wrapStartInFlight(', 'async function confirmWrap(', 'async function postWrap(', 'async function retryWrap(', 'function closeWrapDrawer(',
  'function wrapRunState(', 'function wrapStatusUrl(', 'function dispatchWrapRun(', 'function syncWrapRunEffects(', 'function paintWrapRun(',
  'function followedWrapRunKey(', 'function rememberFollowedWrapRun(', 'function recallFollowedWrapRun(', 'async function restoreWrapRunOnLoad(', 'function adoptWrapRunChoices(',
  'async function _probeWrapStatus(', 'function startWrapStream(', 'function stopWrapStream(', 'function scheduleWrapStatusPoll(', 'function cancelWrapStatusPoll(',
  'function collapseWrapPopover(', 'function onWrapButtonClick(', 'function wrapButtonContext(',
  'function handbackWatched(', 'function syncHandbackEffects(', 'function startHandbackStream(', 'function stopHandbackStream(', 'function scheduleHandbackStatusPoll(',
  'function syncWrapClock(', 'function wrapClockTick(', 'function linkedWrapRunId(', 'function forgetLinkedWrapRun(', 'function wrapRunStopped('
];

/** A controllable `EventSource`. */
class FakeEventSource {
  /** @param {string} url */
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.listeners = {};
    this.closed = false;
    FakeEventSource.instances.push(this);
  }

  /** @param {string} type @param {Function} fn */
  addEventListener(type, fn) { this.listeners[type] = fn; }

  /** Close, as the browser does. */
  close() { this.closed = true; this.readyState = 2; }

  /** @param {string} type @param {object} data */
  emit(type, data) { this.listeners[type]({ data: JSON.stringify(data) }); }

  /** Terminal failure: CLOSED, then onerror. */
  fail() { this.readyState = 2; this.onerror(); }
}
FakeEventSource.CLOSED = 2;
FakeEventSource.instances = [];

/**
 * Build a sandbox holding the real wiring plus recorders and fakes.
 * @returns {object} Handles the tests drive and read
 */
function harness() {
  FakeEventSource.instances = [];
  const calls = [];
  const record = (name) => (...args) => { calls.push({ name, args }); };
  const timers = [];
  const intervals = [];
  const storage = new Map();
  const net = { post: null, status: null, lastError: null };

  const sandbox = {
    console: { warn: () => {}, log: console.log },
    JSON, Promise, Date, Map, Set, Object, Array, String, Number, Boolean, Error,
    encodeURIComponent,
    EventSource: FakeEventSource,
    projectName: 'demo',
    sessionState: { wrapDrawerOpen: false },
    wrapSkippedAiSteps: {},
    wrapPathDecisions: {},
    wrapPathDecisionBasis: {},
    wrapSkipPreflight: false,
    wrapBumpLevel: '',
    wrapReleaseChoice: '',
    wrapUntrackState: '',
    wrapProceedPastStranded: [],
    wrapKeepRunning: false,
    wrapAutoMode: false,
    lastRefusedStrandedItems: null,
    wrapDrawerStrandedItems: null,
    tcStrandedKeys: (items) => items,
    currentWrapPassword: '',
    sessionStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false, interval: true }; intervals.push(t); return t; },
    clearInterval: (t) => { if (t) t.cleared = true; },
    apiMutate: async (url, method, body) => { calls.push({ name: 'apiMutate', args: [url, method, body] }); return net.post; },
    api: {},
    tcFetch: async () => ({ ok: true, headers: { get: () => null }, json: async () => net.status }),
    document: {
      getElementById: () => ({ disabled: false, classList: { add() {}, remove() {} }, querySelector: () => null, querySelectorAll: () => [] })
    },
    renderLiveWrapDrawer: record('renderLiveWrapDrawer'),
    openWrapDrawer: record('openWrapDrawer'),
    openWrapDrawerNotice: record('openWrapDrawerNotice'),
    renderWrapDrawerError: record('renderWrapDrawerError'),
    renderWrapDrawerStranded: record('renderWrapDrawerStranded'),
    hideWrapDrawer: record('hideWrapDrawer'),
    collapseWrapDrawer: record('collapseWrapDrawer'),
    expandWrapDrawer: record('expandWrapDrawer'),
    openWrapModal: record('openWrapModal'),
    closeWrapModal: record('closeWrapModal'),
    showWrapModalStranded: record('showWrapModalStranded'),
    refreshWrapReleaseMode: async () => false,
    wrapModalNeedsStrandedConfirm: () => false,
    wrapModalStrandedItems: null,
    paintWrapButton: record('paintWrapButton'),
    paintWrapSetAside: record('paintWrapSetAside'),
    flashToast: record('flashToast'),
    URL, URLSearchParams,
    location: { search: '', href: 'https://host.test/session/demo' },
    history: { state: null, replaceState: record('replaceState') },
    paintHandback: record('paintHandback'),
    paintLiveTiming: record('paintLiveTiming'),
    showWrappingState: record('showWrappingState'),
    clearWrappingState: record('clearWrappingState')
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'wrap-stream-events.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'wrap-drawer.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'wrap-run-controller.js'), 'utf8'), sandbox);
  const globals = [
    'let wrapRun = null;', 'let currentWrapStream = null;', 'let currentWrapStreamRunId = null;',
    'let wrapStatusPollTimer = null;', 'const WRAP_STATUS_POLL_MS = 4000;',
    'let currentHandbackStream = null;', 'let currentHandbackStreamId = null;', 'let handbackStatusPollTimer = null;',
    'let wrapClockTimer = null;'
  ].join('\n');
  vm.runInContext(`${globals}\n${WIRING.map((decl) => liftDeclaration(SESSION_SRC, decl)).join('\n\n')}\n`
    + 'this.__wiring = { confirmWrap, postWrap, retryWrap, closeWrapDrawer, collapseWrapPopover, onWrapButtonClick, wrapClockTick, dispatchWrapRun, wrapRunState, restoreWrapRunOnLoad, linkedWrapRunId, wrapRunStopped, getPassword: () => currentWrapPassword, setPassword: (p) => { currentWrapPassword = p; } };', sandbox);
  sandbox.api.lastError = null;

  return {
    w: sandbox.__wiring,
    sandbox,
    net,
    storage,
    timers,
    intervals,
    calls,
    count: (name) => calls.filter((c) => c.name === name).length,
    last: (name) => { const hits = calls.filter((c) => c.name === name); return hits.length ? hits[hits.length - 1].args : null; },
    streams: () => FakeEventSource.instances,
    /** Run every pending, uncleared timer once. */
    async flushTimers() {
      const due = timers.splice(0).filter((t) => !t.cleared);
      for (const t of due) await t.fn();
    },
    tick: () => new Promise((resolve) => setImmediate(resolve))
  };
}

const RUN = 'a'.repeat(32);
const RETRY_RUN = 'b'.repeat(32);
const BLOCKED_RESULT = {
  ok: false,
  runId: RUN,
  status: 'blocked',
  pipelineResult: {
    ok: false,
    blockedAt: 'test',
    results: [
      { stepId: 'preflight', kind: 'preflight', status: 'done', output: null, blockers: [] },
      { stepId: 'test', kind: 'test', status: 'blocked', output: null, blockers: ['Test suite failed'] },
      { stepId: 'commit', kind: 'commit', status: 'pending', output: null, blockers: [] }
    ]
  }
};

/**
 * Drive a first wrap to a blocked report: POST 202, stream, run-done.
 * @param {object} h - A harness
 */
async function wrapToBlocked(h) {
  h.w.dispatchWrapRun({ type: 'start', retry: false });
  h.net.post = { ok: true, runId: RUN, status: 'wrapping' };
  assert.equal(await h.w.postWrap({}), true);
  const es = h.streams()[0];
  es.emit('run-start', { steps: [{ stepId: 'preflight', kind: 'preflight' }, { stepId: 'test', kind: 'test' }, { stepId: 'commit', kind: 'commit' }] });
  es.emit('step-blocked', { stepId: 'test', kind: 'test', status: 'blocked', output: null, blockers: ['Test suite failed'], halted: true });
  es.emit('run-done', { result: BLOCKED_RESULT });
}

describe('wrap-run wiring in session.js — executed', () => {
  let h;
  beforeEach(() => { h = harness(); });

  it('a first wrap follows the run the 202 names, live, then paints its report once', async () => {
    h.w.dispatchWrapRun({ type: 'start', retry: false });
    assert.equal(h.count('showWrappingState'), 1, 'the session reads as wrapping as soon as the POST goes out');
    h.net.post = { ok: true, runId: RUN, status: 'wrapping' };
    await h.w.postWrap({});

    assert.equal(h.streams().length, 1);
    const es = h.streams()[0];
    assert.equal(es.url, `/api/sessions/demo/wrap/stream/${RUN}`, 'the stream is the run the POST claimed — no discovery probe');
    assert.deepEqual(Object.keys(es.listeners).sort(), [...h.sandbox.tcWrapStreamEvents.WRAP_STREAM_EVENT_TYPES].sort(),
      'subscribed by the declared vocabulary');
    assert.equal(h.count('renderLiveWrapDrawer'), 1, 'the drawer opens on acceptance');

    es.emit('run-start', { steps: [{ stepId: 'preflight', kind: 'preflight' }] });
    es.emit('step-start', { stepId: 'preflight', kind: 'preflight' });
    assert.equal(h.count('renderLiveWrapDrawer'), 3, 'every frame repaints the live rows');
    assert.equal(h.last('renderLiveWrapDrawer')[0].results[0].status, 'running');

    es.emit('run-done', { result: BLOCKED_RESULT });
    assert.equal(h.count('openWrapDrawer'), 1);
    assert.equal(h.last('openWrapDrawer')[0].blockedAt, 'test');
    assert.equal(es.closed, true, 'the stream closes on the terminal frame');
    assert.equal(h.count('clearWrappingState'), 1, 'a blocked run gives the operator their buttons back');
    assert.equal(h.storage.get('tc.wrap.followedRun.demo'), RUN, 'the tab remembers the run whose report is open');

    // A duplicate terminal signal must not redraw the report: that would wipe
    // the decision widget's inputs under the operator.
    h.w.dispatchWrapRun({ type: 'status', runId: RUN, status: { runId: RUN, running: false, result: BLOCKED_RESULT } });
    assert.equal(h.count('openWrapDrawer'), 1);
  });

  it('#1312 — Retry resets the drawer to pending rows under "Retrying" and follows the NEW run', async () => {
    await wrapToBlocked(h);
    h.w.setPassword('pw');
    const paintsBefore = h.count('renderLiveWrapDrawer');

    let resolvePost;
    h.sandbox.apiMutate = (url, method, body) => {
      h.calls.push({ name: 'apiMutate', args: [url, method, body] });
      return new Promise((resolve) => { resolvePost = resolve; });
    };
    const retrying = h.w.retryWrap();
    await h.tick();
    assert.equal(h.last('apiMutate')[2].password, 'pw', 'the password replays on retry (M1)');
    assert.equal(h.count('renderLiveWrapDrawer'), paintsBefore, 'while only the request is out, the report stays');

    resolvePost({ ok: true, runId: RETRY_RUN, status: 'wrapping' });
    await retrying;

    const [live, opts] = h.last('renderLiveWrapDrawer');
    assert.equal(opts.retry, true, 'the banner says Retrying');
    assert.deepEqual(live.results.map((r) => [r.stepId, r.status]),
      [['preflight', 'pending'], ['test', 'pending'], ['commit', 'pending']],
      'the red verdict is gone and every step is back to pending — nothing claims to be running yet');
    assert.equal(h.sandbox.tcWrapDrawerHelpers.summarizeLiveStatus(live, opts).label, 'Retrying — starting…');

    const streams = h.streams();
    assert.equal(streams.length, 2);
    assert.equal(streams[1].url, `/api/sessions/demo/wrap/stream/${RETRY_RUN}`);

    streams[1].emit('run-start', { steps: [{ stepId: 'preflight', kind: 'preflight' }, { stepId: 'test', kind: 'test' }, { stepId: 'commit', kind: 'commit' }] });
    streams[1].emit('step-start', { stepId: 'preflight', kind: 'preflight' });
    const moving = h.last('renderLiveWrapDrawer')[0];
    assert.equal(moving.results[0].status, 'running', 'and the rows move as the new run streams');
    assert.equal(h.sandbox.tcWrapDrawerHelpers.summarizeLiveStatus(moving, h.last('renderLiveWrapDrawer')[1]).label,
      'Retrying — step 1 of 3');
  });

  it('a late frame from the previous run cannot repaint the one being followed', async () => {
    await wrapToBlocked(h);
    const old = h.streams()[0];
    h.net.post = { ok: true, runId: RETRY_RUN };
    await h.w.retryWrap();
    const paints = h.count('renderLiveWrapDrawer');
    old.listeners['step-start']({ data: JSON.stringify({ stepId: 'test', kind: 'test' }) });
    assert.equal(h.count('renderLiveWrapDrawer'), paints);
  });

  it('a refused Retry paints the server\'s reason on the report and follows nothing', async () => {
    await wrapToBlocked(h);
    h.net.post = null;
    h.sandbox.api.lastError = 'Incorrect password';
    h.net.status = { runId: RUN, running: false, finishedAt: 1, result: BLOCKED_RESULT };
    await h.w.retryWrap();
    assert.deepEqual(h.last('renderWrapDrawerError'), ['Incorrect password']);
    assert.equal(h.streams().length, 1, 'no stream opened for a run that was never claimed');
    assert.equal(h.w.wrapRunState().phase, 'refused');
    assert.equal(h.count('clearWrappingState'), 2, 'the wrapping chrome clears again');

    // …and Retry is still available from there.
    h.net.post = { ok: true, runId: RETRY_RUN };
    await h.w.retryWrap();
    assert.equal(h.w.wrapRunState().phase, 'following');
    assert.equal(h.last('renderLiveWrapDrawer')[1].retry, true);
  });

  it('#1540 — a Retry refused for stranded wraps lists them in the drawer, and a later refusal for another reason does not', async () => {
    await wrapToBlocked(h);
    const items = [{ remote: 'r', branch: 'wrap/1-x', headSha: 'f'.repeat(40) }];
    h.net.post = null;
    h.sandbox.api.lastError = 'Not starting the wrap';
    h.sandbox.api.lastErrorCode = 'STRANDED_WRAPS';
    h.sandbox.api.lastBody = { code: 'STRANDED_WRAPS', items };
    h.net.status = { runId: RUN, running: false, finishedAt: 1, result: BLOCKED_RESULT };
    await h.w.retryWrap();
    assert.deepEqual(h.last('renderWrapDrawerError'), ['Not starting the wrap']);
    assert.deepEqual(h.last('renderWrapDrawerStranded'), [items]);

    h.sandbox.api.lastError = 'Incorrect password';
    h.sandbox.api.lastErrorCode = 'FORBIDDEN';
    h.sandbox.api.lastBody = { code: 'FORBIDDEN' };
    await h.w.retryWrap();
    assert.equal(h.count('renderWrapDrawerStranded'), 1, 'a refusal for another reason lists nothing new');
  });

  it('#1406 — Retry sends the Include / Leave choices and keeps an earlier answer the list no longer shows', async () => {
    await wrapToBlocked(h);
    // An answer from a previous retry, for a file the drawer is no longer asking about.
    h.sandbox.wrapPathDecisions['earlier.js'] = 'include';
    const radios = [
      { dataset: { path: 'shared.js' }, value: 'leave' },
      { dataset: { path: 'notes.md' }, value: 'include' }
    ];
    h.sandbox.document.getElementById = () => ({
      disabled: false,
      classList: { add() {}, remove() {} },
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes('wrap-decision-pathlist') ? radios : [])
    });
    h.net.post = { ok: true, runId: RETRY_RUN, status: 'wrapping' };
    await h.w.retryWrap();
    // Through JSON: the object was built inside the vm context, so its prototype
    // is that realm's and a strict deep-equal against this realm's literal fails.
    assert.deepEqual(JSON.parse(JSON.stringify(h.last('apiMutate')[2].options.pathDecisions)),
      { 'earlier.js': 'include', 'shared.js': 'leave', 'notes.md': 'include' });
  });

  it('#2154 — a new wrap sends none of the Include / Leave answers left over from an earlier one', async () => {
    // An earlier wrap blocked, the operator answered, and that wrap was abandoned.
    // A Leave now binds any file it names, so one carried into the next wrap
    // would keep that file out of a commit nobody answered about.
    h.sandbox.wrapPathDecisions['notes.md'] = 'leave';
    h.sandbox.wrapPathDecisionBasis['notes.md'] = 'upstream-owns';
    h.sandbox.document.getElementById = () => ({
      disabled: false, value: '', checked: false, textContent: '',
      classList: { add() {}, remove() {}, contains: () => true },
      querySelector: () => null, querySelectorAll: () => []
    });
    h.net.post = { ok: true, runId: RUN, status: 'wrapping' };
    await h.w.confirmWrap();
    const body = h.last('apiMutate')[2];
    assert.ok(!body.options || !('pathDecisions' in body.options), 'the first POST of a wrap carries no path answers');
    assert.ok(!body.options || !('pathDecisionBasis' in body.options));
    assert.deepEqual(JSON.parse(JSON.stringify(h.sandbox.wrapPathDecisions)), {}, 'and a Retry of this wrap starts from none');
    assert.deepEqual(JSON.parse(JSON.stringify(h.sandbox.wrapPathDecisionBasis)), {});
  });

  it('#1868 — Retry sends the upstream verdict each answer was given against, and keeps an earlier one beside its answer', async () => {
    await wrapToBlocked(h);
    h.sandbox.wrapPathDecisions['earlier.md'] = 'include';
    h.sandbox.wrapPathDecisionBasis['earlier.md'] = 'upstream-owns';
    const radios = [
      { dataset: { path: 'plan.md', basis: 'upstream-owns' }, value: 'include' },
      { dataset: { path: 'new.md' }, value: 'leave' }
    ];
    h.sandbox.document.getElementById = () => ({
      disabled: false,
      classList: { add() {}, remove() {} },
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes('wrap-decision-pathlist') ? radios : [])
    });
    h.net.post = { ok: true, runId: RETRY_RUN, status: 'wrapping' };
    await h.w.retryWrap();
    const sent = JSON.parse(JSON.stringify(h.last('apiMutate')[2].options));
    assert.deepEqual(sent.pathDecisions, { 'earlier.md': 'include', 'plan.md': 'include', 'new.md': 'leave' });
    // A radio with no recorded verdict echoes the weakest one, never a stronger claim.
    assert.deepEqual(sent.pathDecisionBasis, { 'earlier.md': 'upstream-owns', 'plan.md': 'upstream-owns', 'new.md': 'none' });
  });

  it('#1229 — Retry sends "Wrap anyway", and a later retry keeps it', async () => {
    await wrapToBlocked(h);
    const ticked = { checked: true, dataset: {} };
    h.sandbox.document.getElementById = () => ({
      disabled: false,
      classList: { add() {}, remove() {} },
      querySelector: (sel) => (sel.includes('skipPreflight') ? ticked : null),
      querySelectorAll: () => []
    });
    h.net.post = { ok: true, runId: RETRY_RUN, status: 'wrapping' };
    await h.w.retryWrap();
    assert.equal(h.last('apiMutate')[2].options.skipPreflight, true, 'the ticked box reaches the server');

    // The retried run blocks at a later step; the box is no longer on screen.
    const es = h.streams().find((s) => s.url.endsWith(RETRY_RUN));
    es.emit('run-done', { result: { ...BLOCKED_RESULT, runId: RETRY_RUN } });
    h.sandbox.document.getElementById = () => ({
      disabled: false, classList: { add() {}, remove() {} }, querySelector: () => null, querySelectorAll: () => []
    });
    h.net.post = { ok: true, runId: 'c'.repeat(32), status: 'wrapping' };
    await h.w.retryWrap();
    assert.equal(h.last('apiMutate')[2].options.skipPreflight, true, 'a retry re-runs preflight, so the choice must hold');
  });

  it('#1492 — Retry sends a Cut or Hold answered in the drawer, and a later retry keeps it', async () => {
    await wrapToBlocked(h);
    const hold = { value: 'hold', checked: true, dataset: {} };
    h.sandbox.document.getElementById = () => ({
      disabled: false,
      classList: { add() {}, remove() {} },
      querySelector: (sel) => (sel.includes('wrap-decision--release') ? hold : null),
      querySelectorAll: () => []
    });
    h.net.post = { ok: true, runId: RETRY_RUN, status: 'wrapping' };
    await h.w.retryWrap();
    assert.equal(h.last('apiMutate')[2].options.release, 'hold', 'the drawer answer reaches the server');

    // The retried run halts at a later step; the Cut / Hold choice is no longer on screen.
    const es = h.streams().find((s) => s.url.endsWith(RETRY_RUN));
    es.emit('run-done', { result: { ...BLOCKED_RESULT, runId: RETRY_RUN } });
    h.sandbox.document.getElementById = () => ({
      disabled: false, classList: { add() {}, remove() {} }, querySelector: () => null, querySelectorAll: () => []
    });
    h.net.post = { ok: true, runId: 'c'.repeat(32), status: 'wrapping' };
    await h.w.retryWrap();
    assert.equal(h.last('apiMutate')[2].options.release, 'hold', 'a retry re-runs version-bump, so the answer must hold');
  });

  it('#1512 — Retry sends a Stop / Keep tracking answer, and a later retry keeps it', async () => {
    await wrapToBlocked(h);
    const keep = { value: 'decline', checked: true, dataset: {} };
    h.sandbox.document.getElementById = () => ({
      disabled: false,
      classList: { add() {}, remove() {} },
      querySelector: (sel) => (sel.includes('wrap-decision--untrack') ? keep : null),
      querySelectorAll: () => []
    });
    h.net.post = { ok: true, runId: RETRY_RUN, status: 'wrapping' };
    await h.w.retryWrap();
    assert.equal(h.last('apiMutate')[2].options.untrackState, 'decline', 'the drawer answer reaches the server');

    // The retried run halts at a later step; the offer is no longer on screen.
    const es = h.streams().find((s) => s.url.endsWith(RETRY_RUN));
    es.emit('run-done', { result: { ...BLOCKED_RESULT, runId: RETRY_RUN } });
    h.sandbox.document.getElementById = () => ({
      disabled: false, classList: { add() {}, remove() {} }, querySelector: () => null, querySelectorAll: () => []
    });
    h.net.post = { ok: true, runId: 'c'.repeat(32), status: 'wrapping' };
    await h.w.retryWrap();
    assert.equal(h.last('apiMutate')[2].options.untrackState, 'decline', 'a retry re-runs session-files, so the answer must hold');
  });

  it('a 409 follows the run already in progress instead of reporting a failure', async () => {
    h.w.dispatchWrapRun({ type: 'start', retry: false });
    h.net.post = null;
    h.sandbox.api.lastError = 'A wrap is already running';
    h.net.status = { runId: RUN, running: true, result: null };
    assert.equal(await h.w.postWrap({}), true);
    assert.equal(h.w.wrapRunState().phase, 'following');
    assert.equal(h.streams()[0].url, `/api/sessions/demo/wrap/stream/${RUN}`);
    assert.equal(h.count('renderWrapDrawerError'), 0);
  });

  it('a stream that dies falls back to the status poll, which delivers the report', async () => {
    h.w.dispatchWrapRun({ type: 'start', retry: false });
    h.net.post = { ok: true, runId: RUN };
    await h.w.postWrap({});
    h.streams()[0].fail();
    assert.equal(h.last('renderLiveWrapDrawer')[1].streamLost, true, 'the banner says live progress is unavailable');
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 0, 'the first poll asks at once');

    h.net.status = { runId: RUN, running: true, result: null };
    await h.flushTimers();
    assert.equal(h.timers.length, 1, 'still running — polls again');
    assert.equal(h.timers[0].ms, 4000);

    h.net.status = { runId: RUN, running: false, finishedAt: 2, result: BLOCKED_RESULT };
    await h.flushTimers();
    assert.equal(h.count('openWrapDrawer'), 1, 'the report arrives without the stream');
    assert.equal(h.timers.filter((t) => !t.cleared).length, 0, 'and polling stops');
  });

  it('a poll that finds another run (or none) reports the followed run as lost, not as failed', async () => {
    h.w.dispatchWrapRun({ type: 'follow', runId: RUN });
    h.streams()[0].fail();
    h.net.status = { runId: null, running: false, result: null };
    await h.flushTimers();
    assert.match(h.last('openWrapDrawerNotice')[0], /did not survive a server restart/);
  });

  it('a wedged run is reported as stalled, never as dead', async () => {
    h.w.dispatchWrapRun({ type: 'follow', runId: RUN });
    h.streams()[0].emit('run-done', { stale: true, result: null });
    assert.equal(h.last('openWrapDrawerNotice')[0], 'Wrap stopped reporting');
  });

  it('closing the drawer mid-run keeps following; the report re-opens it', async () => {
    h.w.dispatchWrapRun({ type: 'follow', runId: RUN });
    h.w.closeWrapDrawer();
    assert.equal(h.count('hideWrapDrawer'), 1);
    assert.equal(h.streams()[0].closed, false, 'hiding is not stopping');
    h.streams()[0].emit('step-start', { stepId: 'preflight', kind: 'preflight' });
    assert.equal(h.count('renderLiveWrapDrawer'), 1, 'a hidden live drawer is not repainted open');
    h.streams()[0].emit('run-done', { result: BLOCKED_RESULT });
    assert.equal(h.count('openWrapDrawer'), 1, 'the report re-opens the drawer');
  });

  it('closing a finished report lets it go: idle, password and remembered run cleared', async () => {
    await wrapToBlocked(h);
    h.w.setPassword('pw');
    h.w.closeWrapDrawer();
    assert.equal(h.w.wrapRunState().phase, 'idle');
    assert.equal(h.w.getPassword(), '');
    assert.equal(h.storage.has('tc.wrap.followedRun.demo'), false);
  });

  describe('page-load restore', () => {
    it('follows a running run', async () => {
      h.net.status = { runId: RUN, running: true, result: null };
      await h.w.restoreWrapRunOnLoad();
      assert.equal(h.w.wrapRunState().phase, 'following');
    });

    it('follows a finished run only when this tab was following it', async () => {
      h.net.status = { runId: RUN, running: false, result: BLOCKED_RESULT };
      await h.w.restoreWrapRunOnLoad();
      assert.equal(h.w.wrapRunState().phase, 'idle', 'another page\'s old report is not resurfaced');

      h.storage.set('tc.wrap.followedRun.demo', RUN);
      await h.w.restoreWrapRunOnLoad();
      assert.equal(h.w.wrapRunState().phase, 'following');
      assert.equal(h.streams()[0].url, `/api/sessions/demo/wrap/stream/${RUN}`,
        'the stream replays the finished run, ending in its report');
    });

    it('#1492 — takes back the run\'s recorded choices, so a Retry after a reload keeps a Hold', async () => {
      h.storage.set('tc.wrap.followedRun.demo', RUN);
      h.net.status = {
        runId: RUN, running: false, result: BLOCKED_RESULT,
        options: { release: 'hold', skipPreflight: true, pathDecisions: { 'a.js': 'leave' }, skipAiContent: { 'memory-update': true } }
      };
      await h.w.restoreWrapRunOnLoad();
      h.streams()[0].emit('run-done', { result: { ...BLOCKED_RESULT, runId: RUN } });

      h.sandbox.document.getElementById = () => ({
        disabled: false, classList: { add() {}, remove() {} }, querySelector: () => null, querySelectorAll: () => []
      });
      h.net.post = { ok: true, runId: RETRY_RUN, status: 'wrapping' };
      await h.w.retryWrap();
      const sent = h.last('apiMutate')[2].options;
      assert.equal(sent.release, 'hold', 'a reload must not turn a refused release into a cut');
      assert.equal(sent.skipPreflight, true);
      assert.deepEqual({ ...sent.pathDecisions }, { 'a.js': 'leave' });
      assert.deepEqual({ ...sent.skipAiContent }, { 'memory-update': true });
    });

    describe('a stopped wrap that waits for an answer (#4312)', () => {
      const stopped = () => ({
        runId: RUN, running: false, result: { ...BLOCKED_RESULT, runId: RUN }, options: { release: 'hold' },
        wrapBlocked: { runId: RUN, step: 'test', since: 1, failed: false }
      });

      it('without its link only the Wrap button says so; a click opens the report; a reload does not', async () => {
        h.net.status = stopped();
        await h.w.restoreWrapRunOnLoad(null);
        assert.deepEqual([h.w.wrapRunState().phase, h.w.wrapRunState().visible], ['settled', false]);
        assert.equal(h.count('openWrapDrawer'), 0);
        assert.ok(h.count('paintWrapButton') > 0);
        assert.equal(h.storage.has('tc.wrap.followedRun.demo'), false, 'not remembered: nobody opened it');
        h.w.onWrapButtonClick();
        assert.equal(h.count('openWrapDrawer'), 1, 'the first look paints the report');
        assert.equal(h.storage.get('tc.wrap.followedRun.demo'), RUN);
        h.w.onWrapButtonClick();
        h.w.onWrapButtonClick();
        assert.equal(h.count('openWrapDrawer'), 1, 'closing and opening keeps the choices made in it');
        assert.equal(h.count('expandWrapDrawer'), 1);
      });

      it('its own link opens the report, starts nothing, and is taken out of the address', async () => {
        h.sandbox.location.search = `?wrap=${RUN}&project=demo`;
        h.sandbox.location.href = `https://host.test/session/demo?wrap=${RUN}&project=demo#x`;
        h.net.status = stopped();
        await h.w.restoreWrapRunOnLoad(h.w.linkedWrapRunId());
        assert.equal(h.count('openWrapDrawer'), 1);
        assert.equal(h.count('apiMutate'), 0);
        assert.equal(h.last('replaceState')[2], '/session/demo?project=demo#x');
        assert.equal(h.count('flashToast'), 0);
      });

      it('a link to an unknown, older or answered run opens nothing and says so in one sentence', async () => {
        for (const status of [
          { runId: null, running: false, result: null },
          { ...stopped(), runId: 'f'.repeat(32) },
          { ...stopped(), wrapBlocked: null, setAside: true },
          { runId: RUN, running: false, result: { ok: true }, wrapBlocked: null }
        ]) {
          h = harness();
          h.net.status = status;
          await h.w.restoreWrapRunOnLoad(RUN);
          assert.deepEqual([h.last('flashToast')[0], h.count('flashToast')], ['The wrap in this link is no longer open.', 1]);
          assert.equal(h.count('openWrapDrawer'), 0);
          assert.equal(h.w.wrapRunState().visible, false);
        }
      });

      it('when the status cannot be read the link is kept, and the page does not claim the wrap is gone', async () => {
        h.net.status = null;
        await h.w.restoreWrapRunOnLoad(RUN);
        assert.match(h.last('flashToast')[0], /could not be read/);
        assert.equal(h.count('replaceState'), 0);
      });

      it('a run set aside elsewhere does not come back in the tab that followed it', async () => {
        h.storage.set('tc.wrap.followedRun.demo', RUN);
        h.net.status = { ...stopped(), wrapBlocked: null, setAside: true };
        await h.w.restoreWrapRunOnLoad(null);
        assert.equal(h.w.wrapRunState().phase, 'idle');
      });

      it('only a blocked or failed run offers the way out', () => {
        const s = (result, phase = 'settled') => h.w.wrapRunStopped({ phase, result });
        assert.equal(s(BLOCKED_RESULT), true);
        assert.equal(s({ ok: false, error: 'boom' }), true);
        assert.equal(s(BLOCKED_RESULT, 'refused'), true, 'a refused Retry leaves the stopped run as it was');
        assert.equal(s(BLOCKED_RESULT, 'following'), false);
        assert.equal(s({ ok: false, outcome: 'cancelled' }), false);
        assert.equal(s({ ok: true }), false);
        assert.equal(s(null), false);
      });
    });

    it('forgets a remembered run the server no longer holds', async () => {
      h.storage.set('tc.wrap.followedRun.demo', RUN);
      h.net.status = { runId: null, running: false, result: null };
      await h.w.restoreWrapRunOnLoad();
      assert.equal(h.w.wrapRunState().phase, 'idle');
      assert.equal(h.storage.has('tc.wrap.followedRun.demo'), false);
    });

    it('dispatches the interrupted report when nothing is live or remembered, and renders it (#1816/#2642)', async () => {
      h.net.status = {
        runId: RUN, running: false, result: null,
        interrupted: true, interruptedStepId: 'commit', interruptedCommitStarted: true
      };
      await h.w.restoreWrapRunOnLoad();
      const s = h.w.wrapRunState();
      assert.equal(s.phase, 'interrupted');
      assert.equal(s.runId, RUN);
      assert.equal(s.interruptedStepId, 'commit');
      assert.equal(s.interruptedCommitStarted, true);
      // syncWrapRunEffects had no 'interrupted' case at all before #2642 --
      // the reducer's own phase existed and was tested, but nothing painted
      // it. Asserting the render call, not just the state, is what catches
      // that gap again if it recurs.
      assert.equal(h.last('openWrapDrawerNotice')[0], 'A wrap was interrupted');
      assert.match(h.last('openWrapDrawerNotice')[1], /step "commit"/);
      assert.match(h.last('openWrapDrawerNotice')[1], /may have already started committing/);
    });

    it('an interrupted report that had not started committing says so, and it is safe to re-wrap', async () => {
      h.net.status = {
        runId: RUN, running: false, result: null,
        interrupted: true, interruptedStepId: 'preflight', interruptedCommitStarted: false
      };
      await h.w.restoreWrapRunOnLoad();
      assert.match(h.last('openWrapDrawerNotice')[1], /step "preflight"/);
      assert.match(h.last('openWrapDrawerNotice')[1], /safe to start a new wrap/);
    });

    it('a genuinely live run takes priority over an interrupted report on the same status read', async () => {
      h.net.status = { runId: RUN, running: true, result: null, interrupted: true, interruptedStepId: 'preflight', interruptedCommitStarted: false };
      await h.w.restoreWrapRunOnLoad();
      assert.equal(h.w.wrapRunState().phase, 'following', 'a live run is followed, not reported as interrupted');
    });

    it('no interrupted dispatch when the server reports nothing interrupted', async () => {
      h.net.status = { runId: null, running: false, result: null, interrupted: false };
      await h.w.restoreWrapRunOnLoad();
      assert.equal(h.w.wrapRunState().phase, 'idle');
    });

    it('a remembered run that is now reported interrupted renders interrupted, not lost (PRR-A, PR #2846 Round 2)', async () => {
      // The tab started this run itself, so sessionStorage remembers its id --
      // then a restart cut it off before it could settle. Before the fix,
      // the remembered-runId branch won first, attached no live stream, and
      // repainted as 'lost' once the poll gave up, silently dropping
      // interruptedCommitStarted.
      h.storage.set('tc.wrap.followedRun.demo', RUN);
      h.net.status = {
        runId: RUN, running: false, result: null,
        interrupted: true, interruptedStepId: 'commit', interruptedCommitStarted: true
      };
      await h.w.restoreWrapRunOnLoad();
      const s = h.w.wrapRunState();
      assert.equal(s.phase, 'interrupted');
      assert.equal(s.interruptedCommitStarted, true);
      assert.equal(h.last('openWrapDrawerNotice')[0], 'A wrap was interrupted');

      // A second reload (status unchanged) must reach 'interrupted' again,
      // not fall back to 'follow' on whatever syncWrapRunEffects remembered.
      h.w.dispatchWrapRun({ type: 'dismiss' });
      await h.w.restoreWrapRunOnLoad();
      assert.equal(h.w.wrapRunState().phase, 'interrupted');
    });
  });

  describe('#3282 — the automated wrap', () => {
    /**
     * Point `getElementById` at a modal whose Advanced manual box is ticked or not.
     * @param {boolean} manual - Whether Advanced manual is ticked.
     */
    function modal(manual) {
      h.sandbox.document.getElementById = (id) => ({
        disabled: false, value: '', textContent: '',
        checked: id === 'wrapAdvancedManual' ? manual : false,
        classList: { add() {}, remove() {}, contains: () => true },
        querySelector: () => null, querySelectorAll: () => []
      });
    }

    /** Settle the run the last POST started as blocked, so Retry is offered. */
    function blockLastRun() {
      const es = h.streams()[h.streams().length - 1];
      es.emit('run-done', { result: BLOCKED_RESULT });
    }

    it('a standard Wrap sends exactly one POST, with auto: true', async () => {
      modal(false);
      h.net.post = { ok: true, runId: RUN, status: 'wrapping' };
      await h.w.confirmWrap();
      assert.equal(h.count('apiMutate'), 1, 'one POST starts the wrap');
      const body = h.last('apiMutate')[2];
      assert.equal(body.options.auto, true);
      assert.equal(typeof body.options.keepSessionRunning, 'boolean', 'the keep-running choice still rides with it');
      await h.w.confirmWrap();
      assert.equal(h.count('apiMutate'), 1, 'a second click while the run is followed starts nothing');
    });

    it('two activations in the same tick send one POST (Rule #495 QA: the isBusy check alone let both through)', async () => {
      // One element per id, as a page has: the guard lives on the button's state.
      const els = {};
      h.sandbox.document.getElementById = (id) => (els[id] || (els[id] = {
        disabled: false, value: '', textContent: '', checked: false,
        classList: { add() {}, remove() {}, contains: () => true },
        querySelector: () => null, querySelectorAll: () => []
      }));
      h.net.post = { ok: true, runId: RUN, status: 'wrapping' };
      // Neither awaits before the other starts: both are past isBusy while the
      // first is still re-reading the release mode.
      await Promise.all([h.w.confirmWrap(), h.w.confirmWrap()]);
      assert.equal(h.count('apiMutate'), 1, 'exactly one wrap POST');
      assert.equal(h.last('apiMutate')[2].options.auto, true);
    });

    it('a confirm stopped by a changed release mode hands the button back', async () => {
      const els = {};
      h.sandbox.document.getElementById = (id) => (els[id] || (els[id] = {
        disabled: false, value: '', textContent: '', checked: false,
        classList: { add() {}, remove() {}, contains: () => true },
        querySelector: () => null, querySelectorAll: () => []
      }));
      h.sandbox.sessionState.project = { releaseMode: 'operator' };
      h.sandbox.refreshWrapReleaseMode = async () => true;
      await h.w.confirmWrap();
      assert.equal(h.count('apiMutate'), 0, 'nothing is sent while the operator re-checks Release');
      assert.equal(els.wrapConfirmBtn.disabled, false, 'and Wrap can be pressed again');
    });

    it('a run that started during the mode re-read stops the confirm, and the button comes back', async () => {
      const els = {};
      h.sandbox.document.getElementById = (id) => (els[id] || (els[id] = {
        disabled: false, value: '', textContent: '', checked: false,
        classList: { add() {}, remove() {}, contains: () => true },
        querySelector: () => null, querySelectorAll: () => []
      }));
      h.sandbox.refreshWrapReleaseMode = async () => {
        // Meanwhile the page starts following a run from elsewhere.
        h.w.dispatchWrapRun({ type: 'follow', runId: RUN });
        return false;
      };
      await h.w.confirmWrap();
      assert.equal(h.count('apiMutate'), 0, 'no second wrap is asked for');
      assert.equal(els.wrapConfirmBtn.disabled, false);
    });

    it('a throw before the start hands the button back too', async () => {
      const els = {};
      h.sandbox.document.getElementById = (id) => (els[id] || (els[id] = id === 'wrapPassword'
        ? { get value() { throw new Error('field gone'); } }
        : {
          disabled: false, value: '', textContent: '', checked: false,
          classList: { add() {}, remove() {}, contains: () => true },
          querySelector: () => null, querySelectorAll: () => []
        }));
      await assert.rejects(h.w.confirmWrap(), /field gone/);
      assert.equal(h.count('apiMutate'), 0);
      assert.equal(els.wrapConfirmBtn.disabled, false, 'never left stuck disabled');
      assert.equal(h.w.wrapRunState().phase, 'idle', 'and no start was recorded');
    });

    it('Advanced manual sends no auto key at all', async () => {
      modal(true);
      h.net.post = { ok: true, runId: RUN, status: 'wrapping' };
      await h.w.confirmWrap();
      assert.equal(h.count('apiMutate'), 1);
      assert.ok(!('auto' in h.last('apiMutate')[2].options));
    });

    it('Retry replays auto: true, and a manual wrap\'s Retry still omits it', async () => {
      modal(false);
      h.net.post = { ok: true, runId: RUN, status: 'wrapping' };
      await h.w.confirmWrap();
      blockLastRun();
      h.net.post = { ok: true, runId: RETRY_RUN, status: 'wrapping' };
      await h.w.retryWrap();
      assert.equal(h.last('apiMutate')[2].options.auto, true, 'the re-run from step 0 stays automated');

      h = harness();
      modal(true);
      h.net.post = { ok: true, runId: RUN, status: 'wrapping' };
      await h.w.confirmWrap();
      blockLastRun();
      h.net.post = { ok: true, runId: RETRY_RUN, status: 'wrapping' };
      await h.w.retryWrap();
      assert.ok(!('auto' in h.last('apiMutate')[2].options));
    });

    it('a new manual wrap does not inherit an earlier wrap\'s automated mode', async () => {
      h.sandbox.wrapAutoMode = true; // left over from an earlier wrap on this page
      modal(true);
      h.net.post = { ok: true, runId: RUN, status: 'wrapping' };
      await h.w.confirmWrap();
      assert.ok(!('auto' in h.last('apiMutate')[2].options));
      assert.equal(h.sandbox.wrapAutoMode, false);
    });

    it('after a reload, a Retry is automated only when the run recorded the literal true', async () => {
      for (const [recorded, expected] of [[true, true], ['true', false], [undefined, false]]) {
        h = harness();
        h.storage.set('tc.wrap.followedRun.demo', RUN);
        h.net.status = { runId: RUN, running: false, result: BLOCKED_RESULT, options: recorded === undefined ? {} : { auto: recorded } };
        await h.w.restoreWrapRunOnLoad();
        h.streams()[0].emit('run-done', { result: { ...BLOCKED_RESULT, runId: RUN } });
        h.sandbox.document.getElementById = () => ({
          disabled: false, classList: { add() {}, remove() {} }, querySelector: () => null, querySelectorAll: () => []
        });
        h.net.post = { ok: true, runId: RETRY_RUN, status: 'wrapping' };
        await h.w.retryWrap();
        const sent = h.last('apiMutate')[2].options;
        assert.equal(sent.auto === true, expected, `recorded auto ${String(recorded)}`);
        if (!expected) assert.ok(!('auto' in sent));
      }
    });
  });
});

describe('the Wrap popover — toggle, handback and clock (#1312)', () => {
  let h;
  beforeEach(() => { h = harness(); });

  it('with no run, the Wrap button opens the wrap modal', () => {
    h.w.onWrapButtonClick();
    assert.equal(h.count('openWrapModal'), 1);
  });

  it('toggling a blocked report closed keeps it; the Wrap button re-opens it without re-rendering', async () => {
    await wrapToBlocked(h);
    assert.equal(h.count('openWrapDrawer'), 1);
    h.w.onWrapButtonClick();
    assert.equal(h.w.wrapRunState().phase, 'settled');
    assert.equal(h.w.wrapRunState().visible, false);
    assert.equal(h.count('collapseWrapDrawer'), 1);
    assert.equal(h.count('hideWrapDrawer'), 0, 'the report is kept, not cleared');
    assert.equal(h.storage.get('tc.wrap.followedRun.demo'), RUN, 'a reload still restores it');
    h.w.onWrapButtonClick();
    assert.equal(h.w.wrapRunState().visible, true);
    assert.equal(h.count('expandWrapDrawer'), 1);
    assert.equal(h.count('openWrapDrawer'), 1, 'not re-rendered: the widgets keep the operator\'s choices');
    assert.equal(h.count('openWrapModal'), 0, 'never a second wrap while a report is held');
  });

  it('the × (collapseWrapPopover) during a live run keeps following, and the button shows it again', async () => {
    h.w.dispatchWrapRun({ type: 'follow', runId: RUN });
    h.w.collapseWrapPopover();
    assert.equal(h.w.wrapRunState().phase, 'following');
    assert.equal(h.streams()[0].closed, false);
    h.w.onWrapButtonClick();
    assert.equal(h.w.wrapRunState().visible, true);
  });

  it('a blocked run settling reads the handback from /wrap/status, watches its stream, and stops when it is ready', async () => {
    h.net.status = { runId: RUN, running: false, result: BLOCKED_RESULT, handback: { handbackId: 'hb1', stepId: 'test', state: 'working', startedAt: 1 } };
    await wrapToBlocked(h);
    await h.tick();
    assert.equal(h.w.wrapRunState().handback.state, 'working');
    const hbStream = h.streams().find((es) => es.url.endsWith('/wrap/handback/stream/hb1'));
    assert.ok(hbStream, 'the handback stream is opened');
    hbStream.emit('handback-done', { handbackId: 'hb1', stepId: 'test', state: 'ready', completedVia: 'marker', startedAt: 1, finishedAt: 2 });
    assert.equal(h.w.wrapRunState().handback.state, 'ready');
    assert.equal(hbStream.closed, true, 'nothing left to watch');
    assert.ok(h.count('paintHandback') > 0);
  });

  it('a handback stream that dies while working falls back to /wrap/status', async () => {
    h.net.status = { runId: RUN, running: false, result: BLOCKED_RESULT, handback: { handbackId: 'hb2', stepId: 'test', state: 'working', startedAt: 1 } };
    await wrapToBlocked(h);
    await h.tick();
    const hbStream = h.streams().find((es) => es.url.endsWith('/hb2'));
    hbStream.fail();
    h.net.status = { ...h.net.status, handback: { ...h.net.status.handback, state: 'timed-out', error: 'no line' } };
    await h.flushTimers();
    assert.equal(h.w.wrapRunState().handback.state, 'timed-out');
  });

  it('dismissing the run stops watching its handback', async () => {
    h.net.status = { runId: RUN, running: false, result: BLOCKED_RESULT, handback: { handbackId: 'hb3', stepId: 'test', state: 'working', startedAt: 1 } };
    await wrapToBlocked(h);
    await h.tick();
    const hbStream = h.streams().find((es) => es.url.endsWith('/hb3'));
    h.w.closeWrapDrawer();
    assert.equal(hbStream.closed, true);
  });

  it('stream frames are stamped on arrival, so the live view measures the page clock against the server', async () => {
    h.w.dispatchWrapRun({ type: 'follow', runId: RUN });
    const es = h.streams()[0];
    const sentAt = Date.now() - 5_000; // the page's clock runs 5s ahead of the server's
    es.emit('run-start', { steps: [{ stepId: 'test', kind: 'test' }], at: sentAt, sentAt });
    const skew = h.w.wrapRunState().live.skewMs;
    assert.ok(Number.isFinite(skew), 'skew is estimated through the real subscription, not a fixture');
    assert.ok(skew >= 5_000 && skew < 6_000, `skew ${skew}`);
  });

  it('a quiet handback keeps its stream open; the server forgetting it clears it', async () => {
    h.net.status = { runId: RUN, running: false, result: BLOCKED_RESULT, handback: { handbackId: 'hb4', stepId: 'test', state: 'working', startedAt: 1 } };
    await wrapToBlocked(h);
    await h.tick();
    const hbStream = h.streams().find((es) => es.url.endsWith('/hb4'));
    hbStream.emit('handback-update', { handbackId: 'hb4', stepId: 'test', state: 'quiet', completedVia: 'quiet', startedAt: 1 });
    assert.equal(h.w.wrapRunState().handback.state, 'quiet');
    assert.equal(hbStream.closed, false, 'a quiet session may still print its line');

    // A server restart: the stream dies, and the status route no longer holds the handback.
    hbStream.fail();
    h.net.status = { runId: RUN, running: false, result: BLOCKED_RESULT, handback: null };
    await h.flushTimers();
    assert.equal(h.w.wrapRunState().handback, null, 'no "Fixing" for a watch nobody runs');
    await h.flushTimers();
    assert.equal(h.timers.filter((t) => !t.cleared).length, 0, 'and no poll left running for the life of the tab');
  });

  it('a handback that ends `quiet` at its cap stops being followed', async () => {
    h.net.status = { runId: RUN, running: false, result: BLOCKED_RESULT, handback: { handbackId: 'hb5', stepId: 'test', state: 'quiet', completedVia: 'quiet', startedAt: 1, finishedAt: null } };
    await wrapToBlocked(h);
    await h.tick();
    const hbStream = h.streams().find((es) => es.url.endsWith('/hb5'));
    assert.ok(hbStream && !hbStream.closed, 'a quiet, unfinished handback is followed');
    hbStream.emit('handback-done', { handbackId: 'hb5', stepId: 'test', state: 'quiet', completedVia: 'quiet', startedAt: 1, finishedAt: 2 });
    assert.equal(hbStream.closed, true, 'an ended quiet handback is not reconnected to');
    hbStream.fail();
    assert.equal(h.timers.filter((t) => !t.cleared).length, 0, 'and nothing polls for it');
  });

  it('the clock runs only while a step or a fix is timed, and its tick only paints', async () => {
    h.w.dispatchWrapRun({ type: 'follow', runId: RUN });
    assert.equal(h.intervals.length, 0, 'no clock before a step has a start time');
    const es = h.streams()[0];
    es.emit('run-start', { steps: [{ stepId: 'test', kind: 'test' }], at: 1, sentAt: 1 });
    es.emit('step-start', { stepId: 'test', kind: 'test', at: 2, sentAt: 2 });
    assert.equal(h.intervals.filter((t) => !t.cleared).length, 1);
    es.emit('step-start', { stepId: 'test', kind: 'test', at: 3, sentAt: 3 });
    assert.equal(h.intervals.filter((t) => !t.cleared).length, 1, 'one clock, not one per frame');

    const before = h.w.wrapRunState();
    const callsBefore = h.calls.length;
    h.intervals[0].fn();
    const tickCalls = h.calls.slice(callsBefore).map((c) => c.name);
    assert.deepEqual([...new Set(tickCalls)].sort(), ['paintHandback', 'paintLiveTiming', 'paintWrapButton']);
    assert.equal(h.w.wrapRunState(), before, 'a tick sends the controller nothing');

    es.emit('run-done', { result: BLOCKED_RESULT });
    assert.equal(h.intervals.filter((t) => !t.cleared).length, 0, 'the clock stops when nothing is timed');
  });
});

describe('"Keep working without a wrap" on the report (#4312)', () => {
  const { makeDocument } = require('./_mini-dom');

  /**
   * The page's real control over a small document.
   * @param {{config?: object, answer?: *, run?: object}} o
   * @returns {object}
   */
  function control(o = {}) {
    const { doc, ids } = makeDocument(['wrapDrawerSetAside', 'wrapDrawerPasswordSlot', 'wrapDrawerSetAsideBtn', 'wrapBtn']);
    const log = [];
    const run = o.run || { phase: 'settled', runId: RUN, visible: true, result: BLOCKED_RESULT };
    const sandbox = {
      document: doc, encodeURIComponent, Boolean, projectName: 'demo', currentWrapPassword: '',
      sessionState: { ended: false, config: o.config || {} }, api: { lastError: 'Incorrect password' },
      wrapRunState: () => run, dispatchWrapRun: (s) => log.push(s.type), flashToast: (...a) => log.push(a.slice(0, 2)),
      apiMutate: async (...a) => { log.push(a); return o.answer; }
    };
    vm.createContext(sandbox);
    vm.runInContext(['function wrapRunStopped(', 'function paintWrapSetAside(', 'async function requestWrapSetAside('].map((d) => liftDeclaration(SESSION_SRC, d)).join('\n'), sandbox);
    return { sandbox, ids, log, run, paint: () => sandbox.paintWrapSetAside(run), hidden: () => ids.wrapDrawerSetAside.classList.contains('hidden') };
  }

  it('is there for a stopped run only', () => {
    const c = control();
    c.paint();
    assert.equal(c.hidden(), false);
    c.run.result = { ok: true };
    c.paint();
    assert.equal(c.hidden(), true);
    assert.match(fs.readFileSync(path.join(PUBLIC, 'session.html'), 'utf8'), /id="wrapDrawerSetAsideBtn"[^>]*aria-describedby="wrapDrawerSetAsideNote">Keep working without a wrap</);
  });

  it('names the run on screen, says what the server says, and lets the report go', async () => {
    const c = control({ answer: { ok: true, note: 'The session goes on without a wrap.' } });
    await c.sandbox.requestWrapSetAside();
    assert.deepEqual(JSON.parse(JSON.stringify(c.log)), [
      ['/api/sessions/demo/wrap/set-aside', 'POST', { runId: RUN }], ['The session goes on without a wrap.', 'toast-ok'], 'dismiss'
    ]);
  });

  it('a refusal says why and leaves the report as it is', async () => {
    const c = control({ answer: null });
    await c.sandbox.requestWrapSetAside();
    assert.deepEqual(JSON.parse(JSON.stringify(c.log.slice(1))), [['Incorrect password', 'toast-warn']]);
    assert.equal(c.ids.wrapDrawerSetAsideBtn.disabled, false);
  });

  it('asks for the password only while one is needed and none is in memory, and Retry gets it too', () => {
    const slot = (c) => c.ids.wrapDrawerPasswordSlot.childNodes;
    const open = control();
    open.paint();
    assert.equal(slot(open).length, 0, 'no password is set on this install');
    const c = control({ config: { deleteProtected: true } });
    c.run.visible = false;
    c.paint();
    assert.equal(slot(c).length, 0, 'no password field behind a closed report');
    c.run.visible = true;
    c.paint();
    c.paint();
    assert.equal(slot(c).length, 1);
    const input = slot(c)[0].childNodes[1];
    assert.equal(input.type, 'password');
    input.value = 's3cret';
    input.dispatch('input');
    assert.equal(c.sandbox.currentWrapPassword, 's3cret');
  });
});
