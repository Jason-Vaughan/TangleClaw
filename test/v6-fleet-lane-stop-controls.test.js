'use strict';

/**
 * Wrap, Kill and Relaunch on the Fleet view's lane cards (#3847).
 *
 * Three real pieces are run, each against the next one's real contract: the
 * shell's Overview (`public/v6-shell.js`), the controller's `kill` action, and
 * the page's own Kill and Wrap dialogs (`public/ui.js`, `public/landing.js`),
 * lifted from the shipped source. Who may kill, and the delete password
 * itself, are the server's: `test/session-lifecycle-authz.test.js` and
 * `test/api-sessions.test.js` hold those.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mountShell, loadV6Shell } = require('./helpers/v6-shell');
const { liftDeclaration, stopDialogSource } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

/** @param {string} file @returns {string} A shipped page script's source. */
const UI = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
const LANDING = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');

const TREE = [{ id: 'tc-lane', displayName: 'TC-Lane', fleets: [{ id: 'tc-lane', displayName: 'TC-Lane Fleet',
  members: [{ seatId: '11', role: 'TC-Lane-A' }, { seatId: '12', role: 'TC-Lane-PM' }] }] }];

/** @param {number} id @param {string} name @param {*} session @param {object} [engine] @returns {object} A project row. */
const row = (id, name, session, engine) => ({ id, name, session, engine: engine || { id: 'claude' } });
/** @param {object} [over] @returns {object} A live session. */
const live = (over) => Object.assign({ active: true, wrapping: false }, over);

/** Let pending promise callbacks run. @returns {Promise<void>} */
async function flush() {
  for (let i = 0; i < 3; i += 1) await new Promise((r) => setImmediate(r));
}

/**
 * An Overview with one offline lane (11) and one live lane (12).
 * @param {{session?: object, engine?: object, actions?: object, options?: object}} [o]
 * @returns {object} The mounted shell, plus what the page was asked for.
 */
function overview(o = {}) {
  const asked = { kill: [], wrap: [], checked: [], started: [], notices: [] };
  const rows = [row(11, 'TC-Lane-A', null), row(12, 'TC-Lane-PM', o.session === undefined ? live({ startedAt: 't1' }) : o.session, o.engine)];
  const m = mountShell(Object.assign({
    initialHash: '#/overview',
    onConfirmKill: (name, request) => asked.kill.push({ name, request }),
    onConfirmWrap: (name, hooks) => asked.wrap.push({ name, hooks }),
    onStartSession: (name) => asked.started.push(name),
    onNotice: (text, kind) => asked.notices.push([text, kind])
  }, o.options || {}));
  m.shell.setMemberLifecycleActions(Object.assign({ check: async (name) => { asked.checked.push(name); return { ok: true }; } }, o.actions));
  m.shell.setDetail({ kind: 'overview', view: { tree: TREE, projects: rows } });
  const id = (x) => m.doc.getElementById(x);
  const lane = (seat) => (m.root.innerHTML.split('<li class="v6-overview-member').find((part) => part.includes(`v6OverviewMemberLink-${seat}"`)) || '').split('</li>')[0];
  return Object.assign(m, { asked, id, lane, rows });
}

describe('a lane card\'s Wrap and Kill (#3847)', () => {
  it('shows them on a live lane only, each named for its lane', () => {
    const o = overview();
    assert.match(o.lane(12), /id="v6OverviewWrap-12"[^>]*aria-label="Wrap TC-Lane-PM"/);
    assert.match(o.lane(12), /id="v6OverviewKill-12"[^>]*aria-label="Kill TC-Lane-PM"/);
    assert.equal(o.id('v6OverviewStart-12'), null);
    assert.equal(o.id('v6OverviewWrap-11'), null);
    assert.equal(o.id('v6OverviewKill-11'), null);
    assert.match(o.lane(11), /▶ Start</);
  });

  it('a click on Kill ends nothing: it only asks the page to confirm', async () => {
    const killed = [];
    const o = overview({ actions: { kill: async (...a) => { killed.push(a); return { ok: true }; } } });
    o.id('v6OverviewKill-12').dispatch('click');
    await flush();
    assert.equal(o.asked.kill.length, 1);
    assert.equal(o.asked.kill[0].name, 'TC-Lane-PM');
    assert.equal(o.asked.kill[0].request.focusAfter, 'v6OverviewStart-12');
    assert.deepEqual(killed, []);
  });

  it('both dialogs are bound to the session on the card, and an unanswered one looks at the lane again (#4182)', async () => {
    const seen = [];
    const o = overview({ actions: { identify: async () => ({ ok: true, sessionId: 7 }), sameSession: async (...a) => { seen.push(a); return { ok: true }; } } });
    o.id('v6OverviewWrap-12').dispatch('click');
    await o.asked.wrap[0].hooks.check('the signal');
    assert.deepEqual(JSON.parse(JSON.stringify(seen)), [['TC-Lane-PM', { session: { startedAt: 't1', id: {} }, signal: 'the signal' }]]);
    assert.equal(await seen[0][1].session.id, 7, 'by its id');
    o.id('v6OverviewKill-12').dispatch('click');
    o.asked.wrap[0].hooks.onUnanswered();
    o.asked.kill[0].request.onUnanswered();
    assert.deepEqual(o.asked.checked, ['TC-Lane-PM', 'TC-Lane-PM']);
  });

  it('a click on Wrap wraps nothing: it only asks the page to confirm', async () => {
    const wrapped = [];
    const o = overview({ actions: { wrap: async (...a) => { wrapped.push(a); return { ok: true }; } } });
    o.id('v6OverviewWrap-12').dispatch('click');
    await flush();
    assert.deepEqual(o.asked.wrap.map((w) => w.name), ['TC-Lane-PM']);
    assert.deepEqual(wrapped, []);
  });

  it('a wrap that is running shows its step and cannot be started twice, while Kill stays', () => {
    const o = overview({ session: live({ wrapping: { step: 'tests <b>', stale: false } }) });
    assert.match(o.lane(12), /class="v6-overview-member-status">Wrapping \(tests &lt;b&gt;\)</);
    assert.match(o.lane(12), /id="v6OverviewWrap-12"[^>]* disabled>/);
    assert.doesNotMatch(o.lane(12), /id="v6OverviewKill-12"[^>]* disabled/);
  });

  it('an engine with no wrap protocol gets Kill and no Wrap', () => {
    const o = overview({ engine: { id: 'openclaw', capabilities: { supportsPrimePrompt: false } } });
    assert.equal(o.id('v6OverviewWrap-12'), null);
    assert.ok(o.id('v6OverviewKill-12'));
  });

  it('a lane whose tmux check timed out is not called offline, and can still be killed', () => {
    const o = overview({ session: { active: null } });
    assert.ok(o.id('v6OverviewKill-12'));
    assert.equal(o.id('v6OverviewStart-12'), null);
    assert.match(o.root.innerHTML, /▶ Start Offline \(1\)/);
  });

  it('follows the sidebar poll, not the rows read when the Overview was opened', () => {
    const o = overview();
    o.shell.setProjects([o.rows[0], row(12, 'TC-Lane-PM', null)]);
    assert.doesNotMatch(o.lane(12), /v6OverviewKill-/);
    assert.match(o.lane(12), /class="v6-overview-member-status">Offline</);
  });
});

describe('after a confirmed kill (#3847)', () => {
  /**
   * An Overview whose kill was confirmed and carried out.
   * @param {object} [actions] @returns {Promise<object>}
   */
  async function killedLane(actions) {
    const calls = [];
    const o = overview({ actions: Object.assign({
      kill: async (...a) => {
        calls.push(a);
        o.shell.setProjects([o.rows[0], row(12, 'TC-Lane-PM', null)]);
        return { ok: true };
      }
    }, actions) });
    o.id('v6OverviewKill-12').dispatch('click');
    const out = await o.asked.kill[0].request.kill('s3cret');
    return Object.assign(o, { calls, out });
  }

  it('passes the password on, says why, and offers Relaunch beside the engine picker', async () => {
    const o = await killedLane();
    assert.equal(o.out.ok, true);
    assert.equal(o.calls.length, 1);
    assert.equal(o.calls[0][0], 'TC-Lane-PM');
    assert.equal(o.calls[0][1].password, 's3cret');
    assert.equal(o.calls[0][1].session.startedAt, 't1', 'bound to the session that was on the card (#4182)');
    assert.match(o.calls[0][1].reason, /Fleet view/);
    assert.match(o.lane(12), /id="v6OverviewStart-12"[^>]*>▶ Relaunch</);
    assert.match(o.lane(12), /id="v6OverviewEngine-12"/);
    assert.match(o.lane(12), /class="v6-overview-lane-status is-ok" role="status">TC-Lane-PM was killed\./);
    assert.match(o.lane(11), /▶ Start</, 'the other lane is untouched');
    assert.doesNotMatch(o.root.innerHTML, /s3cret/, 'the password is never drawn');
  });

  it('a refused kill goes back to the dialog and changes nothing on the card', async () => {
    const o = overview({ actions: { kill: async () => ({ ok: false, message: 'Incorrect password' }) } });
    const before = o.lane(12);
    o.id('v6OverviewKill-12').dispatch('click');
    const out = await o.asked.kill[0].request.kill('wrong');
    assert.equal(out.ok, false);
    assert.equal(out.message, 'Incorrect password');
    assert.equal(o.lane(12), before);
  });

  it('a kill that throws, or that nothing handles, is a refusal and never an uncaught error', async () => {
    const thrown = overview({ actions: { kill: async () => { throw new Error('no proof'); } } });
    thrown.id('v6OverviewKill-12').dispatch('click');
    assert.equal((await thrown.asked.kill[0].request.kill()).message, 'no proof');
    const none = overview();
    none.id('v6OverviewKill-12').dispatch('click');
    assert.equal((await none.asked.kill[0].request.kill()).ok, false);
  });

  it('Relaunch starts the lane in one click, once, and says it worked', async () => {
    const started = [];
    let finish;
    const o = await killedLane({ start: (name) => { started.push(name); return new Promise((r) => { finish = r; }); } });
    o.id('v6OverviewStart-12').dispatch('click');
    assert.match(o.lane(12), /id="v6OverviewStart-12"[^>]* disabled>▶ Relaunch</);
    assert.match(o.lane(12), /Relaunching TC-Lane-PM…/);
    o.id('v6OverviewStart-12').dispatch('click');
    assert.deepEqual(started, ['TC-Lane-PM']);
    assert.deepEqual(o.asked.started, [], 'not also through the plain Start');
    o.shell.setProjects(o.rows);
    finish({ ok: true });
    await flush();
    assert.match(o.lane(12), /TC-Lane-PM was relaunched\./);
    assert.match(o.lane(12), /id="v6OverviewKill-12"/);
  });

  it('a refused relaunch says why and leaves Relaunch to try again', async () => {
    const o = await killedLane({ start: async () => ({ ok: false, message: 'engine not installed' }) });
    o.id('v6OverviewStart-12').dispatch('click');
    await flush();
    assert.match(o.lane(12), /is-error" role="status">TC-Lane-PM was not relaunched: engine not installed/);
    assert.match(o.lane(12), /id="v6OverviewStart-12"[^>]*project="TC-Lane-PM">▶ Relaunch</);
  });

  it('"was killed" goes once the lane is live again, however that happened', async () => {
    const o = await killedLane();
    o.shell.setProjects(o.rows);
    assert.doesNotMatch(o.lane(12), /was killed/);
  });

  it('leaving the Overview forgets it: the lane reads Start on return', async () => {
    const o = await killedLane();
    o.win.location.hash = '#/projects/tc-lane';
    o.win.location.hash = '#/overview';
    assert.match(o.lane(12), /▶ Start</);
  });

  it('a kill answered after the operator has left is told on the page\'s notice', async () => {
    const o = overview({ actions: { kill: async () => ({ ok: true }) } });
    o.id('v6OverviewKill-12').dispatch('click');
    o.win.location.hash = '#/projects/tc-lane';
    await o.asked.kill[0].request.kill();
    assert.equal(o.asked.notices.length, 1);
    assert.match(o.asked.notices[0][0], /TC-Lane-PM was killed/);
    assert.equal(o.asked.notices[0][1], 'ok');
  });
});

describe('after a confirmed wrap (#3847)', () => {
  it('shows it running, asks for fresh rows, and names a failure', () => {
    const o = overview();
    o.id('v6OverviewWrap-12').dispatch('click');
    const hooks = o.asked.wrap[0].hooks;
    hooks.onStarted();
    assert.match(o.lane(12), /is-pending" role="status">Wrapping TC-Lane-PM…/);
    assert.match(o.lane(12), /id="v6OverviewWrap-12"[^>]* disabled>/);
    assert.deepEqual(o.asked.checked, ['TC-Lane-PM']);
    hooks.onSettled('tests failed');
    assert.match(o.lane(12), /is-error" role="status">TC-Lane-PM&#39;s wrap failed: tests failed/);
    assert.doesNotMatch(o.lane(12), /id="v6OverviewWrap-12"[^>]* disabled/);
    assert.deepEqual(o.asked.checked, ['TC-Lane-PM', 'TC-Lane-PM']);
  });

  it('a stopped wrap that waits for an answer is named on the card with Resolve wrap, also right after this page started it (#4312)', () => {
    const wrapBlocked = { runId: 'r 1', step: 'tests <b>', since: 5, failed: false };
    const o = overview({ session: live({ wrapBlocked }) });
    assert.match(o.lane(12), /^ is-live is-wrap-stopped"/);
    assert.match(o.lane(12), /class="v6-overview-member-status"><span aria-hidden="true">⚠ <\/span>Wrap blocked \(tests &lt;b&gt;\)</);
    assert.match(o.lane(12), /id="v6OverviewResolve-12"[^>]*href="\/session\/TC-Lane-PM\?wrap=r%201"/);
    assert.match(o.lane(12), /id="v6OverviewWrap-12"/, 'Wrap and Kill stay');
    assert.doesNotMatch(o.lane(11), /Resolve wrap|is-wrap-stopped/);
    assert.match(overview({ session: live({ wrapBlocked: { ...wrapBlocked, failed: true, step: null } }) }).lane(12), /Wrap failed</);
    const again = overview({ session: live({ wrapBlocked, wrapping: { step: 'commit' } }) });
    assert.match(again.lane(12), /Wrapping \(commit\)</);
    assert.doesNotMatch(again.lane(12), /Resolve wrap/);

    o.id('v6OverviewWrap-12').dispatch('click');
    o.asked.wrap[0].hooks.onSettled(null, wrapBlocked);
    assert.match(o.lane(12), /is-error" role="status">TC-Lane-PM&#39;s wrap stopped at tests &lt;b&gt; and needs an answer: choose Resolve wrap\./);
  });

  it('a wrap that ended the session leaves Relaunch; one that settles after leaving is a notice and no refresh', () => {
    const o = overview();
    o.id('v6OverviewWrap-12').dispatch('click');
    o.shell.setProjects([o.rows[0], row(12, 'TC-Lane-PM', null)]);
    o.asked.wrap[0].hooks.onSettled(null);
    assert.match(o.lane(12), /▶ Relaunch</);
    assert.match(o.lane(12), /wrap has finished running/);
    o.win.location.hash = '#/projects/tc-lane';
    const before = o.asked.checked.length;
    o.asked.wrap[0].hooks.onSettled('boom');
    assert.equal(o.asked.checked.length, before);
    assert.match(o.asked.notices[0][0], /wrap failed: boom/);
    assert.equal(o.asked.notices[0][1], 'warn');
  });

  it('keeps a keyboard user on the lane when the button they used is disabled', () => {
    const o = overview();
    o.id('v6OverviewWrap-12').focus();
    o.asked.wrap.length = 0;
    o.id('v6OverviewWrap-12').dispatch('click');
    // The mini DOM's id scanner drops a tag's `disabled`; the real one does not.
    const real = o.doc.getElementById;
    o.doc.getElementById = (x) => { const el = real(x); if (el && x === 'v6OverviewWrap-12') el.disabled = true; return el; };
    o.asked.wrap[0].hooks.onStarted();
    assert.equal(o.doc.activeElement.id, 'v6OverviewMemberLink-12');
  });
});

describe('the controller\'s kill, and a refused engine switch (#3847)', () => {
  /**
   * The real controller over a recording `api`.
   * @param {{refuse?: string, answer?: (url: string, method: string) => (object|undefined)}} [o]
   *   `answer` overrides what the server says.
   * @returns {Promise<object>}
   */
  async function controller(o = {}) {
    const calls = [];
    const notices = [];
    const shown = [];
    const wraps = [];
    let actions = null;
    /** @param {string} url @param {object} [init] @returns {Promise<object|null>} */
    const api = async (url, init) => { calls.push({ url, init: init || {} });
      const said = o.answer && o.answer(url, (init && init.method) || 'GET');
      return said || (url === '/api/projects' ? { projects: [] } : { ok: true });
    };
    const shell = { setMemberLifecycleActions: (a) => { actions = a; }, setWorkspaceLoader: () => {}, getRoute: () => ({ view: 'overview' }),
      notice: (text, kind) => notices.push([text, kind]) };
    ['setTree', 'setTelemetry', 'setTemplates', 'setAttestation', 'setDetail'].forEach((k) => { shell[k] = () => {}; });
    shell.setProjects = (rows) => {
      wraps.push(JSON.parse(JSON.stringify((rows[0] && rows[0].session && rows[0].session.wrapping) || false)));
      shown.push(rows.map((p) => [p.name, p.session && p.session.active, p.session && p.session.startedAt]));
    };
    let now = 1e12;
    const live_ = loadV6Shell().tcV6CreateLiveController({
      getShell: () => shell, api, apiMutate: async () => { api.lastError = o.refuse || null; return o.refuse ? null : { ok: true }; }, storage: null,
      now: () => now, setInterval: () => 0, clearInterval: () => {}, createTabTracker: () => null,
      operatorHeaders: async () => ({ 'X-TC-Operator-Proof': 'proof' })
    });
    await live_.handleRoute(null);
    await live_.refresh();
    calls.length = 0;
    return { live: live_, calls, notices, shown, wraps, actions: () => actions, later: (ms) => { now += ms; } };
  }

  /** @param {object|null} session @returns {object} A project list naming one lane. */
  const listed = (session) => ({ projects: [row(12, 'TC-Lane-PM', session)] });

  it('a kill outranks a project list still naming the killed session, and gives way to a newer one', async () => {
    let session = live({ startedAt: 't7' });
    const c = await controller({ answer: (url, method) => (url === '/api/projects' ? listed(session) : method === 'DELETE' ? { ok: true, sessionId: 7 } : undefined) });
    await c.actions().kill('TC-Lane-PM');
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', null, null]], 'the list is up to 10 seconds old');
    session = live({ startedAt: 't8' });
    await c.live.refresh();
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', true, 't8']], 'someone relaunched it since');
    session = live({ startedAt: 't7' });
    await c.live.refresh();
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', true, 't7']], 'and what was known is not used again');
  });

  it('a launch outranks a list that does not have it yet; one still under way (202) claims nothing', async () => {
    const c = await controller({ answer: (url, method) => (url === '/api/projects' ? listed(null) : method === 'POST' ? { ok: true, sessionId: 9, startedAt: 't9' } : undefined) });
    await c.actions().start('TC-Lane-PM');
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', true, 't9']]);
    const slow = await controller({ answer: (url, method) => (url === '/api/projects' ? listed(null) : method === 'POST' ? { status: 'starting', async: true } : undefined) });
    await slow.actions().start('TC-Lane-PM');
    assert.deepEqual(slow.shown.at(-1), [['TC-Lane-PM', null, null]]);
  });

  it('what a kill said lasts no longer than an old list could', async () => {
    const c = await controller({ answer: (url, method) => (url === '/api/projects' ? listed(live({ startedAt: 't7' })) : method === 'DELETE' ? { ok: true, sessionId: 7 } : undefined) });
    await c.actions().kill('TC-Lane-PM');
    c.later(14000);
    await c.live.refresh();
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', null, null]]);
    c.later(2000);
    await c.live.refresh();
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', true, 't7']]);
  });

  it('check also reads the wrap: one just begun shows at once, one that is over is not shown by an old list, a later one is', async () => {
    let listedWrap = false;
    let run = { running: true, stale: false, startedAt: 50, currentStepId: 'tests' };
    const c = await controller({ answer: (url) => (url === '/api/projects' ? listed(live({ startedAt: 't7', wrapping: listedWrap }))
      : /\/wrap\/status$/.test(url) ? run : /\/status$/.test(url) ? { active: true, sessionId: 7, startedAt: 't7' } : undefined) });
    await c.actions().check('TC-Lane-PM');
    assert.deepEqual(c.wraps.at(-1), { step: 'tests', since: 50, stale: false });
    listedWrap = { step: 'commit', since: 50, stale: false };
    await c.live.refresh();
    assert.equal(c.wraps.at(-1).step, 'commit', 'the list has caught up, and knows more');
    run = { running: false, stale: false, startedAt: 50, currentStepId: 'commit' };
    await c.actions().check('TC-Lane-PM');
    assert.equal(c.wraps.at(-1), false);
    listedWrap = { step: 'tests', since: 90, stale: false };
    await c.live.refresh();
    assert.equal(c.wraps.at(-1).since, 90);
    run = null;
    await c.actions().check('TC-Lane-PM');
    assert.equal(c.wraps.at(-1).since, 90, 'an unread wrap status changes nothing');
  });

  it('check reads the session\'s own status, and a failed read changes nothing', async () => {
    let status = { active: false, sessionId: 7 };
    const c = await controller({ answer: (url) => (url === '/api/projects' ? listed(live({ startedAt: 't7' })) : /\/status$/.test(url) ? status : undefined) });
    await c.actions().check('TC-Lane-PM');
    assert.ok(c.calls.some((x) => x.url === '/api/sessions/TC-Lane-PM/status'));
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', null, null]]);
    const failed = await controller({ answer: (url) => (url === '/api/projects' ? listed(live({ startedAt: 't7' })) : /\/status$/.test(url) ? { active: null } : undefined) });
    await failed.actions().check('TC-Lane-PM');
    assert.deepEqual(failed.shown.at(-1), [['TC-Lane-PM', true, 't7']]);
  });

  it('right after a relaunch, a list still naming the session before it does not bring that one back (#4182)', async () => {
    let session = live({ startedAt: '2026-01-01 10:00:07' });
    const c = await controller({ answer: (url, method) => (url === '/api/projects' ? listed(session) : method === 'POST' ? { ok: true, sessionId: 9, startedAt: '2026-01-01 10:00:09' }
      : /\/wrap\/status$/.test(url) ? { running: true, startedAt: 5, currentStepId: 'tests' } : /\/status$/.test(url) ? { active: true, sessionId: 9, startedAt: '2026-01-01 10:00:09' } : undefined) });
    await c.actions().start('TC-Lane-PM');
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', true, '2026-01-01 10:00:09']], 'a stop dialog opened now is for the session that runs');
    await c.actions().check('TC-Lane-PM');
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', true, '2026-01-01 10:00:09']]);
    assert.deepEqual(c.wraps.at(-1), { step: 'tests', since: 5, stale: false }, 'and its wrap is shown');
    session = live({ startedAt: '2026-01-01 10:00:09', wrapping: { step: 'commit', since: 5, stale: false } });
    await c.live.refresh();
    assert.equal(c.wraps.at(-1).step, 'commit', 'once the list has caught up, it is what counts');
  });

  it('a kill is answered without waiting for the project list, which can take far longer (#4239)', async () => {
    let slow = false;
    const c = await controller({ answer: (url, method) => (url === '/api/projects' ? (slow ? new Promise(() => {}) : listed(live({ startedAt: 't7' }))) : method === 'DELETE' ? { ok: true, sessionId: 7 } : undefined) });
    slow = true;
    const out = await Promise.race([c.actions().kill('TC-Lane-PM'), flush().then(() => 'still waiting')]);
    assert.equal(out.ok, true);
    assert.deepEqual(c.shown.at(-1), [['TC-Lane-PM', null, null]], 'and what it means is shown at once');
  });

  it('sends the delete password with the operator\'s proof, and none when none was given', async () => {
    const c = await controller();
    await c.actions().kill('TC-Lane-PM', { password: 's3cret', reason: 'why' });
    const sent = c.calls.find((x) => x.init.method === 'DELETE');
    assert.equal(sent.url, '/api/sessions/TC-Lane-PM');
    assert.equal(sent.init.headers['X-TC-Operator-Proof'], 'proof');
    assert.deepEqual(JSON.parse(sent.init.body), { reason: 'why', password: 's3cret' });
    c.calls.length = 0;
    await c.actions().kill('TC-Lane-PM');
    assert.equal('password' in JSON.parse(c.calls.find((x) => x.init.method === 'DELETE').init.body), false);
  });

  it('a switch refused from a card is said, and the picker is redrawn from what is really set', async () => {
    const c = await controller({ refuse: 'unknown engine' });
    await c.live.changeEngine('TC-Lane-PM', 'codex');
    assert.deepEqual(c.notices, [['TC-Lane-PM was not switched to codex: unknown engine', 'warn']]);
    assert.ok(c.calls.some((x) => x.url === '/api/projects'));
  });
});

describe('the page\'s Kill dialog, asked for by the Fleet view (#3847)', () => {
  /**
   * The real dialog functions over a mini DOM.
   * @param {{protected?: boolean, answerMs?: number, refuse?: string}} [o] - `refuse`: what the
   *   server says to the page's own kill. @returns {object}
   */
  function dialog(o = {}) {
    const { doc, ids } = makeDocument(['killModal', 'killText', 'killError', 'killPassword', 'killPasswordGroup', 'killConfirmBtn', 'killCancelBtn', 'opener', 'v6OverviewStart-12']);
    const box = doc.createElement('div');
    ids.killModal.querySelector = (sel) => (sel === '[role="dialog"]' ? box : null);
    ids.opener.isConnected = true;
    ids.killError.classList.add('hidden');
    ids.killPasswordGroup.classList.add('hidden');
    const fetched = [];
    const killSource = `let killTarget = null, killRequest = null, killInFlight = false
      ${stopDialogSource(o.answerMs)}
      ${liftDeclaration(UI, 'function focusConfirmDialog(')}
      ${liftDeclaration(UI, 'function returnConfirmFocus(')}
      ${liftDeclaration(UI, 'function openKill(')}
      ${liftDeclaration(UI, 'function closeKill(')}
      ${liftDeclaration(UI, 'async function confirmRequestedKill(')}
      ${liftDeclaration(UI, 'async function confirmKill(')}
      return { openKill, closeKill, confirmKill }`;
    const fns = new Function('document', 'state', 'esc', 'tcFetch', 'loadProjects', killSource)(doc,
      { projects: [{ name: 'TC-Lane-PM', session: { sessionMode: 'tmux' } }], config: { deleteProtected: Boolean(o.protected) } },
      (v) => String(v), async (...a) => { fetched.push(a); return { ok: !o.refuse, json: async () => ({ error: o.refuse }) }; }, async () => {});
    const isOpen = () => ids.killModal.classList.contains('open');
    return Object.assign(fns, { doc, ids, box, fetched, isOpen });
  }

  it('opens with the focus inside, says there is no wrap, and asks for the password only where one is set', () => {
    const open = dialog({ protected: true });
    open.ids.opener.focus();
    open.openKill('TC-Lane-PM', { kill: async () => ({ ok: true }) });
    assert.ok(open.isOpen());
    assert.equal(open.doc.activeElement, open.box);
    assert.match(open.ids.killText.innerHTML, /TC-Lane-PM.*terminates the tmux session immediately, without a wrap/);
    assert.equal(open.ids.killPasswordGroup.classList.contains('hidden'), false);
    const plain = dialog();
    plain.openKill('TC-Lane-PM', { kill: async () => ({ ok: true }) });
    assert.equal(plain.ids.killPasswordGroup.classList.contains('hidden'), true);
  });

  it('Cancel kills nothing and gives the focus back', async () => {
    const d = dialog();
    let kills = 0;
    d.ids.opener.focus();
    d.openKill('TC-Lane-PM', { kill: async () => { kills += 1; return { ok: true }; } });
    d.closeKill();
    await d.confirmKill();
    assert.equal(kills, 0);
    assert.equal(d.isOpen(), false);
    assert.equal(d.doc.activeElement, d.ids.opener);
  });

  it('a wrong password is shown in the open dialog, and the next try can work', async () => {
    const d = dialog({ protected: true });
    const tried = [];
    d.ids.opener.focus();
    d.openKill('TC-Lane-PM', { kill: async (pw) => { tried.push(pw); return pw === 'right' ? { ok: true } : { ok: false, message: 'Incorrect password' }; }, focusAfter: 'v6OverviewStart-12' });
    d.ids.killPassword.value = 'wrong';
    await d.confirmKill();
    assert.ok(d.isOpen());
    assert.equal(d.ids.killError.textContent, 'Incorrect password');
    assert.equal(d.ids.killError.classList.contains('hidden'), false);
    assert.equal(d.ids.killConfirmBtn.disabled, false);
    d.ids.killPassword.value = 'right';
    d.ids.opener.isConnected = false;
    d.ids.opener.id = 'gone';
    await d.confirmKill();
    assert.deepEqual(tried, ['wrong', 'right']);
    assert.equal(d.isOpen(), false);
    assert.equal(d.doc.activeElement.id, 'v6OverviewStart-12', 'Relaunch, where Kill used to be');
    assert.deepEqual(d.fetched, [], 'the page\'s own kill was not sent as well');
  });

  it('after a wrong password the focus is on the emptied field, ready to type (#4241)', async () => {
    const d = dialog({ protected: true });
    let during;
    d.openKill('TC-Lane-PM', { kill: async () => { during = d.doc.activeElement; return { ok: false, message: 'Incorrect password' }; } });
    d.ids.killPassword.value = 'wrong';
    d.ids.killConfirmBtn.focus();
    await d.confirmKill();
    assert.equal(during, d.box, 'the disabled button does not drop it while the kill is under way');
    assert.equal(d.doc.activeElement, d.ids.killPassword);
    assert.equal(d.ids.killPassword.value, '');
  });

  it('a refusal that is not about a password leaves the focus on Kill, where none is asked for', async () => {
    const d = dialog();
    d.openKill('TC-Lane-PM', { kill: async () => ({ ok: false, message: 'tmux busy' }) });
    await d.confirmKill();
    assert.equal(d.doc.activeElement, d.ids.killConfirmBtn);
    assert.equal(d.ids.killPasswordGroup.classList.contains('hidden'), true);
  });

  it('the server decides whether a password is needed: its refusal shows the field the page had left out', async () => {
    const d = dialog();
    d.openKill('TC-Lane-PM', { kill: async () => ({ ok: false, message: 'Password required for this operation' }) });
    await d.confirmKill();
    assert.equal(d.ids.killPasswordGroup.classList.contains('hidden'), false);
    assert.equal(d.doc.activeElement, d.ids.killPassword);
  });

  it('a Classic card\'s refused kill gets the focus back the same way', async () => {
    const d = dialog({ protected: true, refuse: 'Incorrect password' });
    d.openKill('TC-Lane-PM');
    d.ids.killPassword.value = 'wrong';
    await d.confirmKill();
    assert.equal(d.ids.killError.textContent, 'Incorrect password');
    assert.equal(d.doc.activeElement, d.ids.killPassword);
  });

  it('Kill & Relaunch says so, and starts nothing before the kill has worked and the dialog has closed', async () => {
    const d = dialog();
    const log = [];
    d.openKill('TC-Lane-PM', { relaunch: true, kill: async () => { log.push('kill'); return { ok: log.length > 1, message: 'busy' }; }, onKilled: () => log.push(`killed, open: ${d.isOpen()}`) });
    assert.match(d.ids.killText.innerHTML, /A new session is then started/);
    assert.equal(d.ids.killConfirmBtn.textContent, 'Kill & Relaunch');
    await d.confirmKill();
    assert.deepEqual(log, ['kill'], 'refused: nothing follows');
    await d.confirmKill();
    assert.deepEqual(log, ['kill', 'kill', 'killed, open: false']);
    d.openKill('TC-Lane-A', { kill: async () => ({ ok: true }) });
    assert.doesNotMatch(d.ids.killText.innerHTML, /new session/);
    assert.equal(d.ids.killConfirmBtn.textContent, 'Kill');
  });

  it('a kill that is never answered (#4182): says that nothing is known, takes the request back, and can only be closed', async () => {
    const d = dialog({ protected: true, answerMs: 5 });
    const log = [];
    let signal;
    let answer;
    d.openKill('TC-Lane-PM', { relaunch: true, kill: (pw, s) => { signal = s; return new Promise((r) => { answer = r; }); }, onKilled: () => log.push('killed'), onUnanswered: () => log.push('unanswered') });
    d.ids.killPassword.value = 's3cret';
    await d.confirmKill();
    assert.equal(signal.aborted, true, 'a request still queued in the browser is never sent');
    assert.ok(d.isOpen());
    assert.match(d.ids.killError.textContent, /^No answer came\. The session may or may not have ended\. No new one will be started\./);
    assert.doesNotMatch(d.ids.killError.textContent, /fail/i);
    assert.equal(d.ids.killConfirmBtn.classList.contains('hidden'), true);
    assert.equal(d.ids.killPasswordGroup.classList.contains('hidden'), true);
    assert.equal(d.ids.killPassword.value, '');
    assert.equal(d.ids.killCancelBtn.textContent, 'Close');
    assert.equal(d.doc.activeElement, d.ids.killCancelBtn);
    d.closeKill();
    assert.equal(d.isOpen(), false);
    d.openKill('TC-Lane-A', { kill: async () => ({ ok: true }) });
    assert.equal(d.ids.killConfirmBtn.classList.contains('hidden'), false);
    assert.equal(d.ids.killCancelBtn.textContent, 'Cancel');
    answer({ ok: true });
    await flush();
    assert.ok(d.isOpen(), 'an answer that comes later leaves a newer dialog alone');
    assert.match(d.ids.killText.innerHTML, /TC-Lane-A/);
    assert.deepEqual(log, ['unanswered'], 'and starts nothing');
  });

  it('waits 30 seconds for an answer', () => {
    assert.match(UI, /^const STOP_ANSWER_MS = 30000;$/m);
  });

  it('forgets the password when it closes', () => {
    const d = dialog({ protected: true });
    d.openKill('TC-Lane-PM', { kill: async () => ({ ok: true }) });
    d.ids.killPassword.value = 's3cret';
    d.closeKill();
    assert.equal(d.ids.killPassword.value, '');
  });

  it('sends one kill however often it is clicked, and cannot be closed or moved to another lane meanwhile', async () => {
    const d = dialog();
    let kills = 0;
    let finish;
    d.openKill('TC-Lane-PM', { kill: () => { kills += 1; return new Promise((r) => { finish = r; }); } });
    const first = d.confirmKill();
    assert.equal(d.ids.killConfirmBtn.disabled, true);
    await d.confirmKill();
    d.closeKill();
    d.openKill('TC-Lane-A', { kill: async () => { throw new Error('the wrong lane'); } });
    assert.ok(d.isOpen());
    assert.match(d.ids.killText.innerHTML, /TC-Lane-PM/);
    finish({ ok: true });
    await first;
    assert.equal(kills, 1);
    assert.equal(d.isOpen(), false);
  });

  it('a Classic card\'s kill after a Fleet one still sends the page\'s own request', async () => {
    const d = dialog();
    d.openKill('TC-Lane-PM', { kill: async () => ({ ok: true }) });
    d.closeKill();
    d.openKill('TC-Lane-PM');
    assert.doesNotMatch(d.ids.killText.innerHTML, /without a wrap/);
    await d.confirmKill();
    assert.equal(d.fetched.length, 1);
    assert.equal(d.fetched[0][1].method, 'DELETE');
  });
});

describe('the page\'s Wrap dialog, asked for by the Fleet view (#3847)', () => {
  /**
   * The real Wrap dialog functions over a mini DOM.
   * @param {object|null|Promise<object>} answer - What the wrap POST answers.
   * @param {{answerMs?: number, code?: string, items?: Array<object>, says?: string}} [o] - The refusal for a null answer.
   * @returns {object}
   */
  function dialog(answer, o = {}) {
    const { doc, ids } = makeDocument(['wrapModal', 'wrapText', 'wrapConfirmBtn', 'wrapCancelBtn', 'wrapPassword', 'wrapPasswordGroup', 'wrapKeepRunning', 'wrapKeepRunningGroup', 'wrapStrandedConfirm', 'wrapError']);
    const sent = [];
    const log = [];
    let settle;
    /** @param {string} url @param {object} init @returns {Promise<object|null>} */
    const api = async (url, init) => { sent.push([url, init.method, JSON.parse(init.body), init]); return answer; };
    Object.assign(api, { lastError: o.says || 'Incorrect password', lastErrorCode: o.code, lastBody: { items: o.items } });
    const wrapSource = `let wrapTarget = null, wrapInFlight = false, wrapHooks = null, wrapStrandedItems = null
      ${stopDialogSource(o.answerMs)}
      ${liftDeclaration(LANDING, 'async function startCheckedWrap(')}
      ${liftDeclaration(LANDING, 'function openWrapModal(')}
      ${liftDeclaration(LANDING, 'function closeWrapModal(')}
      ${liftDeclaration(LANDING, 'function syncWrapConfirmButton(')}
      ${liftDeclaration(LANDING, 'async function confirmWrap(')}
      return { openWrapModal, closeWrapModal, confirmWrap }`;
    const scope = {
      document: doc, api, state: { projects: [], config: { deleteProtected: true } }, esc: (v) => String(v),
      showWrapStranded: () => {}, tcStrandedKeys: (x) => x, loadProjects: async () => { log.push('reloaded'); },
      apiMutate: async (...a) => { sent.push(a); return answer; },
      tcOperatorProofHeaders: async () => ({ 'X-TC-Operator-Proof': 'proof' }),
      awaitDashboardWrapFailure: () => new Promise((r) => { settle = r; }),
      focusConfirmDialog: () => log.push('focus in'), returnConfirmFocus: () => log.push('focus back')
    };
    const fns = new Function(...Object.keys(scope), wrapSource)(...Object.values(scope));
    return Object.assign(fns, { doc, ids, sent, log, settle: (v) => settle(v), isOpen: () => ids.wrapModal.classList.contains('open') });
  }

  it('closes as soon as the run has started, and reports how it settled later', async () => {
    const d = dialog({ runId: 'r1' });
    d.openWrapModal('TC-Lane-PM', { onStarted: () => d.log.push('started'), onSettled: (f) => d.log.push(`settled ${f}`) });
    d.ids.wrapPassword.value = 's3cret';
    await d.confirmWrap();
    assert.equal(d.sent[0][0], '/api/sessions/TC-Lane-PM/wrap');
    assert.equal(d.sent[0][2].password, 's3cret');
    assert.equal(d.isOpen(), false);
    assert.equal(d.ids.wrapConfirmBtn.disabled, false);
    assert.deepEqual(d.log, ['focus in', 'focus back', 'started']);
    d.settle('it broke');
    await flush();
    assert.equal(d.log.at(-1), 'settled it broke');
  });

  it('a refusal stays in the dialog and starts nothing', async () => {
    const d = dialog(null);
    d.openWrapModal('TC-Lane-PM', { onStarted: () => d.log.push('started'), onSettled: () => {} });
    await d.confirmWrap();
    assert.ok(d.isOpen());
    assert.equal(d.ids.wrapError.textContent, 'Incorrect password');
    assert.equal(d.log.includes('started'), false);
  });

  it('carries the operator\'s proof, and asks about the lane right before it is sent (#4182)', async () => {
    const d = dialog({ runId: 'r1' });
    let asked;
    d.openWrapModal('TC-Lane-PM', { auto: true, check: async (signal) => { asked = signal; assert.equal(d.sent.length, 0); return { ok: true }; }, onStarted: (id) => d.log.push(id) });
    await d.confirmWrap();
    const [url, method, body, init] = d.sent[0];
    assert.deepEqual([url, method, init.headers['X-TC-Operator-Proof']], ['/api/sessions/TC-Lane-PM/wrap', 'POST', 'proof']);
    assert.deepEqual(body, { options: { keepSessionRunning: false, auto: true } });
    assert.equal(init.signal, asked);
    assert.equal(d.log.at(-1), 'r1', 'the run is named to whoever asked');
  });

  it('a lane that has another session by now gets no wrap, and the dialog says so', async () => {
    const d = dialog({ runId: 'r1' });
    d.openWrapModal('TC-Lane-PM', { check: async () => ({ ok: false, message: 'Nothing was sent: another session' }), onStarted: () => d.log.push('started') });
    await d.confirmWrap();
    assert.deepEqual(d.sent, []);
    assert.equal(d.ids.wrapError.textContent, 'Nothing was sent: another session');
    assert.ok(d.isOpen());
    assert.equal(d.log.includes('started'), false);
  });

  it('Wrap & Relaunch always ends the session, and does not offer to keep it', async () => {
    const d = dialog({ runId: 'r1' });
    d.openWrapModal('TC-Lane-PM', { relaunch: true, onStarted: () => {} });
    assert.match(d.ids.wrapText.innerHTML, /ends the session and starts a new one\. Keep this page open/);
    assert.equal(d.ids.wrapKeepRunningGroup.classList.contains('hidden'), true);
    assert.equal(d.ids.wrapConfirmBtn.textContent, 'Wrap & Relaunch');
    d.ids.wrapKeepRunning.checked = true;
    await d.confirmWrap();
    assert.deepEqual(d.sent[0][2], { options: { keepSessionRunning: false } });
    d.openWrapModal('TC-Lane-A', { onStarted: () => {} });
    assert.equal(d.ids.wrapKeepRunningGroup.classList.contains('hidden'), false);
    assert.equal(d.ids.wrapConfirmBtn.textContent, 'Wrap');
  });

  it('after a refusal the password is emptied and has the focus (#4241)', async () => {
    const d = dialog(null);
    d.openWrapModal('TC-Lane-PM', { onStarted: () => {} });
    d.ids.wrapPassword.value = 'wrong';
    await d.confirmWrap();
    assert.equal(d.ids.wrapPassword.value, '');
    assert.equal(d.ids.wrapConfirmBtn.disabled, false);
    assert.equal(d.doc.activeElement, d.ids.wrapPassword);
  });

  it('a refusal over stranded wraps asks for the password again too', async () => {
    const d = dialog(null, { code: 'STRANDED_WRAPS', items: [{}] });
    d.openWrapModal('TC-Lane-PM', { onStarted: () => {} });
    d.ids.wrapPassword.value = 's3cret';
    await d.confirmWrap();
    assert.equal(d.ids.wrapPassword.value, '');
    assert.equal(d.doc.activeElement, d.ids.wrapPassword);
    const classic = dialog(null, { code: 'STRANDED_WRAPS', items: [{}] });
    classic.openWrapModal('TC-Lane-PM');
    classic.ids.wrapPassword.value = 's3cret';
    await classic.confirmWrap();
    assert.equal(classic.ids.wrapPassword.value, 's3cret', 'a Classic card\'s wrap goes on as before');
    assert.equal(classic.doc.activeElement, classic.ids.wrapStrandedConfirm);
  });

  it('a start that is never answered (#4182): says that nothing is known, takes the request back, and can only be closed', async () => {
    let answer;
    const d = dialog(new Promise((r) => { answer = r; }), { answerMs: 5 });
    d.openWrapModal('TC-Lane-PM', { relaunch: true, onStarted: () => d.log.push('started'), onUnanswered: () => d.log.push('unanswered') });
    await d.confirmWrap();
    assert.equal(d.sent[0][3].signal.aborted, true);
    assert.match(d.ids.wrapError.textContent, /^No answer came\. The wrap may or may not have started\. The lane will not be started again\./);
    assert.equal(d.ids.wrapConfirmBtn.classList.contains('hidden'), true);
    assert.equal(d.doc.activeElement, d.ids.wrapCancelBtn);
    d.closeWrapModal();
    assert.equal(d.isOpen(), false);
    answer({ runId: 'r1' });
    await flush();
    assert.equal(d.log.includes('started'), false);
    assert.ok(d.log.includes('unanswered'));
  });

  it('does not change lanes while a wrap it sent is unanswered', async () => {
    const d = dialog({ runId: 'r1' });
    d.openWrapModal('TC-Lane-PM', { onStarted: () => d.log.push('PM started'), onSettled: () => {} });
    const run = d.confirmWrap();
    d.openWrapModal('TC-Lane-A', { onStarted: () => d.log.push('A started'), onSettled: () => {} });
    await run;
    assert.deepEqual(d.sent.map((x) => x[0]), ['/api/sessions/TC-Lane-PM/wrap']);
    assert.equal(d.log.at(-1), 'PM started');
  });

  it('a Classic card\'s wrap still holds its dialog until the run settles', async () => {
    const d = dialog({ runId: 'r1' });
    d.openWrapModal('TC-Lane-PM');
    const run = d.confirmWrap();
    await flush();
    assert.ok(d.isOpen());
    d.settle(null);
    await run;
    assert.equal(d.isOpen(), false);
    assert.deepEqual(d.log, ['reloaded']);
  });
});

describe('the page hands the Fleet view its dialogs (#3847)', () => {
  it('connects both, to the functions tested above', () => {
    const calls = [];
    const wiringSource = `return {
      ${liftDeclaration(UI, 'onConfirmKill(projectName')},
      ${liftDeclaration(UI, 'onConfirmWrap(projectName')}
    }`;
    const page = new Function('openKill', 'openWrapModal', wiringSource)((...a) => calls.push(['kill', ...a]), (...a) => calls.push(['wrap', ...a]));
    page.onConfirmKill('TC-Lane-PM', 'request');
    page.onConfirmWrap('TC-Lane-A', 'hooks');
    assert.deepEqual(calls, [['kill', 'TC-Lane-PM', 'request'], ['wrap', 'TC-Lane-A', 'hooks']]);
  });
});
