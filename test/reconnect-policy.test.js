'use strict';

/*
 * #941 — the shared reconnect policy.
 *
 * Two defects live here. The first is that the dashboard and the session page
 * each carried their own retry loop, so the #709 escalation was built on one
 * and not the other and a session tab looped "Connection lost. Retrying…"
 * against a server that was never coming back. The fix is that there is now
 * exactly one policy, which is what the sibling suites lift.
 *
 * The second is measured here: the ceiling used to be a COUNT OF ATTEMPTS.
 * Browsers clamp timers in a backgrounded tab to roughly one per minute, so
 * four attempts meant about twenty seconds in a foreground tab and about four
 * minutes in a background one — the same outage, two verdicts, on a page whose
 * whole purpose is to stop being wrong about whether the server is up. The
 * operator keeps several dashboards and several session tabs open, so they saw
 * both at once. The ceiling is now elapsed time, and these tests pin the
 * difference in both directions: many fast attempts must NOT escalate, and one
 * slow attempt MUST.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration } = require('./helpers/lift');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'reconnect-policy.js'), 'utf8');

/**
 * Load the real module into a fresh sandbox.
 * @returns {object} The sandbox, carrying `tcCreateReconnectPolicy`.
 */
function loadModule() {
  const sandbox = { console, Math, setTimeout, clearTimeout, Date };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

/**
 * Build a policy whose clock and timer the test drives.
 *
 * @param {object} [opts] - Overrides merged over the harness defaults.
 * @returns {object} `{ policy, advance, fire, pending, escalations, recoveries, probes, defaults }`
 */
function makeHarness(opts = {}) {
  const mod = loadModule();
  const state = {
    clock: 0,
    pending: [],
    escalations: 0,
    recoveries: 0,
    probes: 0,
    serverUp: false,
    nextTimerId: 1
  };
  const policy = mod.tcCreateReconnectPolicy({
    probe: async () => {
      state.probes++;
      if (state.serverUp) policy.end();
    },
    onEscalate: () => { state.escalations++; },
    onRecover: () => { state.recoveries++; },
    now: () => state.clock,
    // Faithful to setTimeout/clearTimeout: a handle identifies ONE timer, and
    // cancelling it removes only that one. An earlier version of this harness
    // cleared the whole queue on any cancel, which made "end() cancels the
    // ceiling one-shot" pass even with that cancel deleted — the fixture
    // answered a question the browser would not have.
    schedule: (fn, ms) => {
      const entry = { fn, ms, id: state.nextTimerId++ };
      state.pending.push(entry);
      return entry.id;
    },
    cancel: (id) => {
      const i = state.pending.findIndex((p) => p.id === id);
      if (i !== -1) state.pending.splice(i, 1);
    },
    ...opts
  });
  // The policy arms two kinds of timer on one scheduler: the repeating probe
  // chain, and a single one-shot at exactly `ceilingMs`. The harness has to
  // tell them apart, or a test that means "the next probe" silently drives the
  // ceiling instead.
  const CEILING = typeof opts.ceilingMs === 'number'
    ? opts.ceilingMs
    : mod.TC_RECONNECT_DEFAULTS.ceilingMs;

  return {
    policy,
    state,
    defaults: mod.TC_RECONNECT_DEFAULTS,
    advance: (ms) => { state.clock += ms; },
    /** @returns {object[]} Pending PROBE timers, excluding the ceiling one-shot. */
    probeQueue() { return state.pending.filter((p) => p.ms !== CEILING); },
    /** @returns {object[]} Pending ceiling one-shots. */
    ceilingQueue() { return state.pending.filter((p) => p.ms === CEILING); },
    /** Fire the oldest scheduled PROBE, as a timer would. */
    async fire() {
      const next = this.probeQueue()[0];
      assert.ok(next, 'a probe must be scheduled');
      state.pending.splice(state.pending.indexOf(next), 1);
      await next.fn();
      return next.ms;
    },
    /**
     * Fire the one-shot ceiling timer.
     * @returns {Promise<void>}
     */
    async fireCeiling() {
      const entry = this.ceilingQueue()[0];
      assert.ok(entry, 'a ceiling timer must be armed for the outage');
      state.pending.splice(state.pending.indexOf(entry), 1);
      await entry.fn();
    }
  };
}

describe('the ceiling is elapsed time, not a count of attempts (#941)', () => {
  it('does not escalate on many fast attempts inside the ceiling', async () => {
    const h = makeHarness();
    h.policy.begin();

    // Ten attempts across two seconds — far past the old four-attempt ceiling,
    // nowhere near twenty seconds of provable outage.
    for (let i = 0; i < 10; i++) {
      h.advance(200);
      await h.policy.retryNow();
    }
    assert.equal(h.state.probes, 10, 'the attempts really happened');
    assert.equal(h.state.escalations, 0,
      'two seconds of outage is a blip however many times the page asked');
  });

  it('escalates on a SINGLE attempt once the outage outlives the ceiling', async () => {
    const h = makeHarness();
    h.policy.begin();

    // The backgrounded tab: its timer was clamped, so it wakes once, a minute in.
    h.advance(60000);
    await h.policy.retryNow();
    assert.equal(h.state.probes, 1, 'a throttled tab gets one attempt, not four');
    assert.equal(h.state.escalations, 1,
      'one attempt is enough when the outage is provably past the ceiling');
  });

  it('two tabs on different cadences reach the same verdict', async () => {
    const foreground = makeHarness();
    const background = makeHarness();
    foreground.policy.begin();
    background.policy.begin();

    // Same 30 seconds of wall clock; the foreground tab probes six times, the
    // throttled one probes twice. Under the old attempt count the foreground
    // tab escalated and the background tab did not.
    for (let i = 0; i < 6; i++) {
      foreground.advance(5000);
      await foreground.policy.retryNow();
    }
    for (let i = 0; i < 2; i++) {
      background.advance(15000);
      await background.policy.retryNow();
    }

    assert.equal(foreground.policy.hasEscalated(), true);
    assert.equal(background.policy.hasEscalated(), true,
      'the same outage must not read as "up" in one tab and "down" in another');
  });

  it('the ceiling is measured from the outage start, not from page load', async () => {
    const h = makeHarness();
    // A page that has been open for hours before anything goes wrong.
    h.advance(6 * 60 * 60 * 1000);
    h.policy.begin();
    h.advance(1000);
    await h.policy.retryNow();
    assert.equal(h.state.escalations, 0,
      'a long-lived page must not escalate instantly on its first hiccup');
  });
});

describe('the scheduled loop escalates too, not only the explicit retry', () => {
  it('reaches the ceiling through the timer path', async () => {
    const h = makeHarness();
    h.policy.begin();

    let guard = 0;
    while (!h.policy.hasEscalated() && guard++ < 20) {
      h.advance(5000);
      await h.fire();
    }
    assert.equal(h.policy.hasEscalated(), true,
      'the background loop must reach the same ceiling the button does');
    assert.ok(guard <= 6, `escalated in ${guard} scheduled probes, not an unbounded number`);
  });

  it('keeps probing after escalating — recovery stays automatic', async () => {
    const h = makeHarness();
    h.policy.begin();
    h.advance(25000);
    await h.fire();
    assert.equal(h.policy.hasEscalated(), true);

    const before = h.state.probes;
    h.state.serverUp = true;
    h.advance(5000);
    await h.fire();
    assert.ok(h.state.probes > before, 'the loop must not stop once it has escalated');
    assert.equal(h.state.recoveries, 1, 'the server coming back dismisses without operator action');
    assert.equal(h.policy.isOutage(), false);
  });
});

describe('escalation fires once, and re-arms only after a real recovery', () => {
  it('does not re-fire on every subsequent failed probe', async () => {
    const h = makeHarness();
    h.policy.begin();
    for (let i = 0; i < 5; i++) {
      h.advance(30000);
      await h.policy.retryNow();
    }
    assert.equal(h.state.escalations, 1, 'the operator is told once, not five times');
  });

  it('a fresh outage after recovery gets a fresh ceiling', async () => {
    const h = makeHarness();
    h.policy.begin();
    h.advance(30000);
    await h.policy.retryNow();
    assert.equal(h.state.escalations, 1);

    h.state.serverUp = true;
    await h.policy.retryNow();
    assert.equal(h.policy.isOutage(), false);

    h.state.serverUp = false;
    h.policy.begin();
    h.advance(1000);
    await h.policy.retryNow();
    assert.equal(h.state.escalations, 1,
      'one failure after a recovery is a blip again, not an instant escalation');
  });

  it('a probe that recovers mid-flight does not then escalate', async () => {
    // The re-entrancy case: probe() flips the page connected, which calls
    // end() and clears the outage clock. Escalating after that would paint a
    // dead-server message over a server that just answered.
    //
    // Held below the ceiling deliberately. Past it the outage has genuinely
    // lasted long enough to deserve announcing, and the pre-probe check says
    // so before the probe runs — that is the point of checking on both sides,
    // not a leak. What must never happen is the POST-probe check firing on an
    // outage the probe just closed.
    const h = makeHarness();
    h.policy.begin();
    h.advance(5000);
    h.state.serverUp = true;
    await h.policy.retryNow();
    assert.equal(h.state.escalations, 0,
      'a probe that succeeded must not escalate on the way out');
    assert.equal(h.state.recoveries, 1);
    assert.equal(h.policy.isOutage(), false);
  });

  it('an already-escalated outage that recovers does not escalate again', async () => {
    const h = makeHarness();
    h.policy.begin();
    h.advance(30000);
    await h.policy.retryNow();
    assert.equal(h.state.escalations, 1);

    h.state.serverUp = true;
    await h.policy.retryNow();
    assert.equal(h.state.escalations, 1, 'recovery announces nothing new');
    assert.equal(h.state.recoveries, 1);
  });
});

describe('begin() is idempotent so the ceiling cannot be pushed out of reach', () => {
  it('a repeated disconnect signal does not restamp the outage clock', async () => {
    const h = makeHarness();
    h.policy.begin();
    h.advance(15000);
    h.policy.begin(); // a second "connection lost" while already down
    h.advance(10000);
    await h.policy.retryNow();
    assert.equal(h.state.escalations, 1,
      'twenty-five seconds of outage is twenty-five seconds, however often it was reported');
  });

  it('does not stack a second scheduled loop', () => {
    const h = makeHarness();
    h.policy.begin();
    h.policy.begin();
    h.policy.begin();
    assert.equal(h.probeQueue().length, 1,
      'three disconnect signals must not triple the probe rate');
  });

  it('a flap during an in-flight probe does not orphan a second chain', async () => {
    // Each page runs its own status poller calling the same `setConnected`, so
    // a restarting server can produce recover-then-drop inside one probe
    // window. If the resuming loop and the one `begin()` started both re-arm,
    // the orphan permanently doubles the probe rate against a booting server —
    // the exact herd the jitter exists to prevent.
    let releaseProbe;
    const h = makeHarness({
      probe: () => new Promise((resolve) => { releaseProbe = resolve; })
    });
    h.policy.begin();
    const inFlight = h.fire();              // a probe is now awaiting
    await new Promise((r) => setImmediate(r));

    h.policy.end();                          // server answered on another path
    h.policy.begin();                        // ...and dropped again
    const armedByBegin = h.probeQueue().length;

    releaseProbe();
    await inFlight;                          // the old probe resolves and re-arms

    assert.equal(h.probeQueue().length, armedByBegin,
      'the superseded chain must not add a second timer');
  });
});

describe('probes are jittered so open tabs do not converge into a burst', () => {
  it('spreads delays around the base without ever going negative', async () => {
    const seen = new Set();
    // Sweep the randomness source across its whole range, so the bounds are
    // asserted at the extremes rather than wherever Math.random happened to land.
    for (const r of [0, 0.001, 0.25, 0.5, 0.75, 0.999, 1]) {
      const h = makeHarness({ random: () => r });
      h.policy.begin();
      const ms = h.probeQueue()[0].ms;
      seen.add(ms);
      const base = h.defaults.baseDelayMs;
      const spread = base * h.defaults.jitterRatio;
      assert.ok(ms >= 0, 'a delay must never be negative');
      assert.ok(ms >= base - spread - 1 && ms <= base + spread + 1,
        `delay ${ms} must stay within ±${spread}ms of ${base}`);
    }
    assert.ok(seen.size > 1, 'the delay must actually vary — a fixed delay is not jitter');
  });

  it('two tabs starting together do not schedule the same delay', () => {
    // The herd: without jitter, N tabs opened at once probe in lockstep forever
    // and hit a booting server simultaneously.
    const a = makeHarness({ random: () => 0.1 });
    const b = makeHarness({ random: () => 0.9 });
    a.policy.begin();
    b.policy.begin();
    assert.notEqual(a.probeQueue()[0].ms, b.probeQueue()[0].ms);
  });
});

describe('the ceiling holds even when the probe itself is the slow part', () => {
  it('escalates while a probe that stalled BEFORE the ceiling is still hanging', async () => {
    // The real black-hole shape, and the one the first attempt at this fix
    // missed. `fetch` has no deadline, so against a sleeping machine or a
    // withdrawn tailnet route the connect hangs for the browser's own
    // multi-minute timeout. The stall begins at the FIRST probe — about 5s in,
    // well before the 20s ceiling — so the pre-probe check cannot help and
    // `loop()` has not re-armed, leaving no probe timer pending at all. Only a
    // ceiling armed independently of probes can deliver the verdict here.
    let releaseProbe;
    let probeStarted = 0;
    const h = makeHarness({
      probe: () => { probeStarted++; return new Promise((resolve) => { releaseProbe = resolve; }); }
    });
    h.policy.begin();

    h.advance(5000);
    const inFlight = h.fire();               // first probe starts, below the ceiling
    await new Promise((r) => setImmediate(r));
    assert.equal(probeStarted, 1);
    assert.equal(h.policy.hasEscalated(), false, 'not due yet — 5s of a 20s ceiling');

    // The host black-holes: the probe never resolves. Wall clock passes anyway.
    h.advance(20000);
    await h.fireCeiling();

    assert.equal(h.policy.hasEscalated(), true,
      'a hung probe must not be able to withhold the ceiling indefinitely');
    assert.equal(probeStarted, 1, 'and it escalated without needing a second probe');

    releaseProbe();
    await inFlight;
  });

  it('cancels the ceiling timer when the server comes back first', async () => {
    const h = makeHarness();
    h.policy.begin();
    h.state.serverUp = true;
    await h.policy.retryNow();
    assert.equal(h.policy.isOutage(), false);
    assert.equal(h.state.pending.length, 0,
      'a recovered outage must leave no armed ceiling behind to fire later');
  });

  it('a ceiling that somehow fires late judges the CURRENT outage, not the old one', async () => {
    // `end()` cancels the armed ceiling, so this is belt-and-braces — but it is
    // the reason the timer needs no generation guard of its own: escalateIfDue
    // re-reads the live clock, so a stray fire re-evaluates whatever outage is
    // open now instead of escalating on a finished one's behalf.
    const h = makeHarness();
    h.policy.begin();
    const stale = h.ceilingQueue()[0];
    h.policy.end();     // recovered
    h.policy.begin();   // dropped again — new outage, new clock
    h.advance(1000);
    await stale.fn();   // the retired timer fires late
    assert.equal(h.state.escalations, 0,
      'one second into the new outage is not past its ceiling');

    h.advance(30000);
    await stale.fn();   // fires again once the CURRENT outage is genuinely due
    assert.equal(h.state.escalations, 1,
      'and it reports the current outage honestly rather than being inert');
  });

  it('escalates before a stalled probe returns, not after', async () => {
    // `fetch` has no deadline. Against a refusing server a probe fails at once,
    // but against a black-holed host — a sleeping machine, a tailnet route that
    // went away — the connect stalls for the browser's own multi-minute
    // timeout. Checking the ceiling only after the probe would withhold the
    // honest verdict exactly when the network is at its least honest.
    let releaseProbe;
    const h = makeHarness({
      probe: () => new Promise((resolve) => { releaseProbe = resolve; })
    });
    h.policy.begin();

    h.advance(30000);            // the outage is provably past the ceiling
    const inFlight = h.policy.retryNow();   // ...and the probe hangs
    await new Promise((r) => setImmediate(r));

    assert.equal(h.policy.hasEscalated(), true,
      'a hung probe must not hold the escalation hostage');
    releaseProbe();
    await inFlight;
  });

  it('does not escalate before the ceiling just because a probe is slow', async () => {
    let releaseProbe;
    const h = makeHarness({
      probe: () => new Promise((resolve) => { releaseProbe = resolve; })
    });
    h.policy.begin();
    h.advance(2000);
    const inFlight = h.policy.retryNow();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.policy.hasEscalated(), false,
      'the pre-probe check must respect the ceiling, not bypass it');
    releaseProbe();
    await inFlight;
  });
});

describe('a probe that throws must not take the retry loop down with it', () => {
  it('keeps probing and still escalates after a rejecting probe', async () => {
    // Neither page can trigger this today (both route through `api()`, which
    // catches), but `probe` is this module's extension point, and an unhandled
    // rejection would stop the re-arm for the life of the page — silently
    // restoring the exact bug the module exists to remove.
    let calls = 0;
    const h = makeHarness({
      probe: async () => { calls++; throw new Error('probe blew up'); }
    });
    h.policy.begin();

    h.advance(5000);
    await h.fire();
    assert.equal(calls, 1);
    assert.equal(h.probeQueue().length, 1, 'the loop must have re-armed after the throw');

    h.advance(30000);
    await h.fire();
    assert.equal(calls, 2, 'and must keep probing');
    assert.equal(h.policy.hasEscalated(), true,
      'a throwing probe must not suppress the honest verdict either');
  });
});

describe('end() stops the outage cleanly', () => {
  it('cancels the pending probe and clears the outage', () => {
    const h = makeHarness();
    h.policy.begin();
    assert.equal(h.policy.isOutage(), true);
    h.policy.end();
    assert.equal(h.policy.isOutage(), false);
    assert.equal(h.probeQueue().length, 0, 'the scheduled probe must be cancelled');
    assert.equal(h.ceilingQueue().length, 0, 'and the ceiling one-shot with it');
    assert.equal(h.state.recoveries, 1);
  });

  it('retryNow() is inert when there is no outage', async () => {
    const h = makeHarness();
    await h.policy.retryNow();
    assert.equal(h.state.probes, 0,
      'the Retry button must not probe a server the page believes is up');
  });

  it('elapsedMs reports zero while connected', () => {
    const h = makeHarness();
    assert.equal(h.policy.elapsedMs(), 0);
    h.policy.begin();
    h.advance(4000);
    assert.equal(h.policy.elapsedMs(), 4000);
  });
});

describe('both pages are wired to the one policy (#941 root cause)', () => {
  // The defect was not that the escalation was wrong; it was that only one of
  // the two pages had one. A test that only exercises the module would keep
  // passing if a page quietly went back to its own loop.
  const PAGES = ['landing.js', 'session.js'];

  for (const page of PAGES) {
    it(`${page} builds its reconnect policy from the shared module`, () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
      assert.match(src, /tcCreateReconnectPolicy\(/,
        `${page} must use the shared policy, not a private retry loop`);
      assert.doesNotMatch(src, /function reconnectLoop\s*\(/,
        `${page} must not carry its own reconnect loop again`);
      for (const hook of ['probe', 'onEscalate', 'onRecover']) {
        assert.match(src, new RegExp(`${hook}\\s*:`),
          `${page} must wire ${hook} — an unwired escalation is exactly the #941 defect`);
      }
    });

    it(`${page} is served the shared module before its own script`, () => {
      const html = fs.readFileSync(
        path.join(__dirname, '..', 'public', page === 'landing.js' ? 'index.html' : 'session.html'),
        'utf8');
      const policyAt = html.indexOf('/reconnect-policy.js');
      const pageAt = html.indexOf(`/${page}`);
      assert.ok(policyAt !== -1, 'the page must load the shared policy');
      assert.ok(policyAt < pageAt,
        'the policy must load first — the page calls the factory at parse time');
    });
  }

  it('the shared module is precached, so a cold miss cannot blank the page', () => {
    // Network-first alone leaves a window: a MISS while the network is down
    // returns sw.js's synthetic JSON 503, and a `<script src>` served a 503
    // leaves both pages throwing at parse time and rendering nothing — strictly
    // worse than the "Retrying… forever" this module exists to fix.
    const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
    const assets = sw.slice(sw.indexOf('STATIC_ASSETS'), sw.indexOf('NETWORK_FIRST_PATHS'));
    assert.match(assets, /'\/reconnect-policy\.js'/,
      'a parse-time dependency must be precached, not only network-first');
  });

  it('the shared module is network-first in the service worker', () => {
    // A cache-first copy would be served stale against a fresh page script,
    // and the page calls tcCreateReconnectPolicy at load: a stale miss is a
    // ReferenceError that takes the whole page down, not a cosmetic skew.
    const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
    const set = sw.slice(sw.indexOf('NETWORK_FIRST_PATHS'), sw.indexOf('addEventListener'));
    assert.match(set, /'\/reconnect-policy\.js'/,
      'reconnect-policy.js must be network-first like the other shared frontend bases');
  });
});

/**
 * A policy on a simulated clock that fires every timer when it is due, wired
 * the way both pages wire it: `onDown` begins the outage, `onUp` ends it.
 * `answer` says what a request gets at the moment it is made: `true` (an
 * answer), `false` (none), `'silent'` (it ends without a word, as `api()` does
 * for an answer it cannot read) or `'hangs'`.
 * @param {(at: number) => (boolean|string)} answer
 * @param {object} [opts] - Overrides for the policy.
 * @returns {object}
 */
function makeSuspicionHarness(answer, opts = {}) {
  const mod = loadModule();
  const timers = [];
  const h = { clock: 0, shown: [], checks: [], escalatedAt: null, probes: 0, timers, defaults: mod.TC_RECONNECT_DEFAULTS };
  let id = 0;
  let down = false;
  h.request = async (say = (answered) => h.policy.report(answered)) => {
    const got = answer(h.clock);
    if (got === 'hangs') await new Promise(() => {});
    if (got === 'throws') throw new Error('planted');
    if (got !== 'silent') say(got);
  };
  h.policy = mod.tcCreateReconnectPolicy({
    probe: () => { h.probes++; return h.request(); },
    confirm: (say) => { h.checks.push(h.clock); return h.request(say); },
    onDown: () => { if (!down) { down = true; h.shown.push(['down', h.clock]); h.policy.begin(); } },
    onUp: () => { if (down) { down = false; h.shown.push(['up', h.clock]); h.policy.end(); } },
    onEscalate: () => { h.escalatedAt = h.clock; },
    now: () => h.clock,
    random: () => 0.5,
    schedule: (fn, ms) => { timers.push({ id: ++id, at: h.clock + ms, fn }); return id; },
    cancel: (n) => { const i = timers.findIndex((t) => t.id === n); if (i !== -1) timers.splice(i, 1); },
    ...opts
  });
  /** Let `ms` pass, firing what falls due in order. */
  h.pass = async (ms) => {
    const end = h.clock + ms;
    for (;;) {
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      timers.splice(timers.indexOf(next), 1);
      h.clock = next.at;
      next.fn();
      await new Promise((r) => setImmediate(r));
    }
    h.clock = end;
  };
  return h;
}

describe('one missing answer is a suspicion, not an outage (#4418)', () => {
  for (const stall of [500, 2500, 4500]) {
    it(`a stall of ${stall} ms shows nothing, however many requests it fails`, async () => {
      const h = makeSuspicionHarness((at) => at >= stall);
      for (let i = 0; i < 12; i++) h.policy.report(false);
      assert.equal(h.policy.isSuspected(), true);
      assert.equal(h.policy.isOutage(), false, 'twelve failures in one instant are one stall');
      await h.pass(30000);
      assert.deepEqual(h.shown, []);
      assert.equal(h.policy.isSuspected(), false);
      assert.equal(h.timers.length, 0, 'an answered suspicion leaves no timer behind');
    });
  }

  it('stalls that keep coming back show nothing while answers come between them', async () => {
    // 3 s without an answer, 1 s with: host load, not an outage.
    const h = makeSuspicionHarness((at) => at % 4000 >= 3000);
    for (let i = 0; i < 60; i++) {
      h.request();
      await h.pass(1000);
    }
    assert.deepEqual(h.shown, []);
  });

  it('a server that is gone is shown within seconds, by the checks alone', async () => {
    const h = makeSuspicionHarness(() => false);
    h.policy.report(false);
    await h.pass(h.defaults.graceMs - 1);
    assert.deepEqual(h.shown, [], 'not before the grace has passed');
    await h.pass(h.defaults.confirmDelayMs);
    assert.deepEqual(h.shown.map(([what]) => what), ['down']);
    assert.deepEqual(h.checks, [2000, 4000, 6000], 'the page made no request of its own');
    assert.equal(h.policy.isOutage(), true);
    assert.equal(h.policy.isSuspected(), false);
  });

  it('any missing answer past the grace is enough: it need not be a check', async () => {
    const h = makeSuspicionHarness(() => false);
    h.policy.report(false);
    await h.pass(h.defaults.graceMs);
    h.policy.report(false);
    assert.deepEqual(h.shown, [['down', h.defaults.graceMs]]);
  });

  it('who waits for the next answer hears of it once, after the page, and not of a missing one', () => {
    const heard = [];
    const h = makeSuspicionHarness(() => false, { onUp: () => heard.push('page') });
    h.policy.onceAnswered(() => { heard.push('first'); h.policy.onceAnswered(() => heard.push('second')); });
    h.policy.report(false);
    assert.deepEqual(heard, []);
    for (let i = 0; i < 3; i++) h.policy.report(true);
    assert.deepEqual(heard, ['page', 'first', 'page', 'second', 'page']);
  });

  for (const [when, at, sent] of [['before its check is due', 1000, []], ['while its check is out', 3000, [2000]]]) {
    it(`an answer ${when} takes the suspicion's timer with it: no further request`, async () => {
      const h = makeSuspicionHarness(() => 'hangs');
      h.policy.report(false);
      await h.pass(at);
      h.policy.report(true);
      assert.equal(h.timers.length, 0, 'nothing is left to fire');
      await h.pass(20000);
      assert.deepEqual(h.checks, sent);
    });
  }

  it('a check that never ends is an outage too, not an endless suspicion', async () => {
    const h = makeSuspicionHarness(() => 'hangs');
    h.policy.report(false);
    await h.pass(h.defaults.confirmDelayMs + h.defaults.confirmTimeoutMs);
    assert.deepEqual(h.shown.map(([what]) => what), ['down']);
  });

  it('a check that throws counts as unanswered and does not stop the checks', async () => {
    const h = makeSuspicionHarness(() => 'throws');
    h.policy.report(false);
    await h.pass(10000);
    assert.deepEqual(h.shown.map(([what]) => what), ['down']);
  });

  it('a check that ends without a word was answered: it ends the suspicion', async () => {
    const h = makeSuspicionHarness(() => 'silent');
    h.policy.report(false);
    await h.pass(20000);
    assert.deepEqual(h.shown, []);
    assert.equal(h.checks.length, 1);
    assert.equal(h.policy.isSuspected(), false);
  });

  it('a check that ends after its suspicion was answered says nothing about the next one', async () => {
    const h = makeSuspicionHarness(() => 'hangs');
    h.policy.report(false);
    await h.pass(h.defaults.confirmDelayMs); // the check is out and hangs
    h.policy.report(true);
    h.policy.report(false); // a new suspicion, at 2000
    await h.pass(h.defaults.confirmTimeoutMs);
    assert.deepEqual(h.shown, [], 'the old check may not close or age the new suspicion');
    assert.equal(h.policy.isSuspected(), true);
  });

  it('without a check of its own the policy still finds the outage', async () => {
    const h = makeSuspicionHarness(() => true, { confirm: undefined });
    h.policy.report(false);
    await h.pass(6000 + h.defaults.baseDelayMs);
    assert.deepEqual(h.shown.map(([what]) => what), ['down', 'up'], 'found without a check, ended by the probe');
  });

  for (const [how, end] of [['no word', (c) => c.resolve()], ['an error', (c) => c.reject(new Error('planted'))]]) {
    /**
     * A policy whose first check stays out until the test ends it, while a
     * second suspicion is already open.
     * @returns {Promise<{h: object, old: {resolve: Function, reject: Function}}>}
     */
    const withOldCheckOut = async () => {
      const out = [];
      const h = makeSuspicionHarness(() => false, {
        confirm: () => new Promise((resolve, reject) => { out.push({ resolve, reject }); })
      });
      h.policy.report(false);
      await h.pass(h.defaults.confirmDelayMs);
      assert.equal(out.length, 1, 'the first check is out');
      h.policy.report(true);
      h.policy.report(false);
      return { h, old: out[0] };
    };

    it(`an old check that ends with ${how} neither closes nor ages the next suspicion`, async () => {
      const { h, old } = await withOldCheckOut();
      await h.pass(h.defaults.graceMs); // old enough for one more missing answer to show it
      assert.equal(h.policy.isSuspected(), true);
      const armed = h.timers.length;
      end(old);
      await new Promise((r) => setImmediate(r));
      assert.equal(h.policy.isSuspected(), true, 'still open');
      assert.deepEqual(h.shown, [], 'and not shown on the word of an old check');
      assert.equal(h.timers.length, armed, 'its own check is still armed, and only once');
    });

    it(`an old check that ends with ${how} changes nothing once the next outage is shown`, async () => {
      const { h, old } = await withOldCheckOut();
      await h.pass(h.defaults.graceMs);
      h.policy.report(false);
      assert.deepEqual(h.shown.map(([what]) => what), ['down']);
      const armed = h.timers.length;
      end(old);
      await new Promise((r) => setImmediate(r));
      assert.equal(h.policy.isOutage(), true);
      assert.equal(h.policy.isSuspected(), false, 'no second suspicion beside the outage');
      assert.equal(h.shown.length, 1);
      assert.equal(h.timers.length, armed);
    });
  }

  for (const [how, end] of [['without a word', (c) => c.resolve()], ['with a missing answer', (c) => { c.say(false); c.resolve(); }]]) {
    it(`a check already counted as unanswered does not touch the next one when it ends ${how}`, async () => {
      const out = [];
      const h = makeSuspicionHarness(() => false, {
        graceMs: 60000, // long enough for a second check inside one suspicion
        confirm: (say) => new Promise((resolve) => { out.push({ say, resolve }); })
      });
      h.policy.report(false);
      await h.pass(2 * h.defaults.confirmDelayMs + h.defaults.confirmTimeoutMs);
      assert.equal(out.length, 2, 'the first check timed out and the second is out');
      const armed = h.timers.map((t) => t.at);
      end(out[0]);
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(h.timers.map((t) => t.at), armed, 'the deadline of the second check stands');
    });
  }

  it('the ceiling counts from the first missing answer, not from the moment it was shown', async () => {
    const h = makeSuspicionHarness(() => false);
    h.policy.report(false);
    await h.pass(h.defaults.ceilingMs - 1);
    assert.equal(h.escalatedAt, null);
    await h.pass(1);
    assert.equal(h.escalatedAt, h.defaults.ceilingMs);
  });

  it('recovery is shown at the first answer, and Retry now can bring it', async () => {
    let up = false;
    const h = makeSuspicionHarness(() => up);
    h.policy.report(false);
    await h.pass(8000);
    up = true;
    await h.policy.retryNow();
    assert.deepEqual(h.shown.map(([what]) => what), ['down', 'up']);
    assert.equal(h.shown[1][1], 8000, 'no waiting on the way back');
    assert.equal(h.timers.length, 0);
  });

  it('a failure right after a recovery is a suspicion again', async () => {
    let up = false;
    const h = makeSuspicionHarness(() => up);
    h.policy.report(false);
    await h.pass(8000);
    h.policy.report(true);
    h.policy.report(false);
    assert.equal(h.shown.length, 2, 'down, up, and no second down');
    up = true;
    await h.pass(8000);
    assert.equal(h.shown.length, 2);
  });
});

const PAGES = {
  'landing.js': { probe: 'loadProjects', escalate: 'renderUnreachableState', recover: 'hideUnreachableState' },
  'session.js': { probe: 'pollStatus', escalate: 'renderSessionUnreachable', recover: 'hideSessionUnreachable' }
};

/** What the server, or something standing in for it, sends back. */
const ANSWERS = {
  ok: [200, {}],
  refusal: [409, { error: 'The project is busy.', code: 'BUSY' }],
  ownError: [503, { error: 'tmux did not answer', code: 'TMUX_UNAVAILABLE' }],
  offline: [503, { error: 'network-unreachable', detail: 'Failed to fetch' }],
  cached: [200, {}, { 'x-tc-cache-fallback': '1' }],
  gateway: [502, '<html>Bad Gateway</html>', { 'content-type': 'text/html' }]
};

/**
 * One page's own policy, `reportConnection` and `api()`, lifted from its source
 * and running on the real `api-helper.js`, on a simulated clock. Every request
 * stays out until the test ends it, so a test decides in which order they end.
 * @param {string} page - A key of PAGES.
 * @param {string[]} [extra] - More source to run in the page.
 * @returns {object} `api`, `policy`, `ctx`, `shown`, `pass(ms)`, `sent(url)`,
 *   `answer(request, kind)` and `cut(request)`
 */
function loadPage(page, extra = []) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
  const helper = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');
  const h = { clock: 0, shown: [], out: [] };
  const timers = [];
  let id = 0;
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    Date: { now: () => h.clock },
    setTimeout: (fn, ms) => { timers.push({ id: ++id, at: h.clock + ms, fn }); return id; },
    clearTimeout: (n) => { const i = timers.findIndex((t) => t.id === n); if (i !== -1) timers.splice(i, 1); },
    fetch: (url) => new Promise((resolve, reject) => { h.out.push({ url, at: h.clock, resolve, reject }); }),
    document: { querySelector: () => null },
    // Kept out here: a list made inside the page is never strictly equal to one of ours.
    show: (what) => { h.shown.push([what, h.clock]); }
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext('Math.random = () => 0.5;', ctx);
  vm.runInContext(SRC, ctx);
  vm.runInContext(helper, ctx);
  const { probe, escalate, recover } = PAGES[page];
  vm.runInContext([
    /^const api = window\.tcCreateApi\(.*\);$/m.exec(src)[0],
    /^const reconnectPolicy = tcCreateReconnectPolicy\(\{[\s\S]*?^\}\);$/m.exec(src)[0],
    liftDeclaration(src, 'function reportConnection(answered)'),
    `async function ${probe}() { await api('/probe'); }`,
    `function ${escalate}() {} function ${recover}() {}`,
    // The page's own `setConnected` paints; what it decides is only this.
    `let connected = true;
     function setConnected(up) {
       if (connected === up) return;
       connected = up;
       show(up ? 'up' : 'down');
       if (up) reconnectPolicy.end(); else reconnectPolicy.begin();
     }`,
    'globalThis.api = api; globalThis.reconnectPolicy = reconnectPolicy;',
    ...extra
  ].join('\n'), ctx);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  Object.assign(h, {
    ctx,
    api: ctx.api,
    policy: ctx.reconnectPolicy,
    /** Let `ms` pass, firing what falls due in order. */
    async pass(ms) {
      const end = h.clock + ms;
      for (;;) {
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        timers.splice(timers.indexOf(next), 1);
        h.clock = next.at;
        next.fn();
        await settle();
      }
      h.clock = end;
    },
    /** @returns {object} The newest request to `url`, which must be out. */
    sent(url) {
      const r = h.out.filter((o) => o.url === url).pop();
      assert.ok(r, `${url} must have been asked`);
      return r;
    },
    /** End a request with one of ANSWERS, or with an answer of that form. */
    async answer(request, kind) {
      const [status, body, headers = { 'content-type': 'application/json' }] = Array.isArray(kind) ? kind : ANSWERS[kind];
      request.resolve({
        ok: status < 400,
        status,
        headers: { get: (name) => headers[name.toLowerCase()] || null },
        json: async () => { if (typeof body === 'string') throw new SyntaxError('not JSON'); return body; }
      });
      await settle();
    },
    /** End a request as a dropped connection does. */
    async cut(request) { request.reject(new TypeError('Failed to fetch')); await settle(); },
    /** Make a request of the page's own and end it at once. */
    async ask(kind) {
      const done = h.api('/own');
      if (kind) await h.answer(h.sent('/own'), kind); else await h.cut(h.sent('/own'));
      return done;
    }
  });
  return h;
}

for (const page of Object.keys(PAGES)) {
  describe(`${page}: a check speaks only for its own suspicion (#4418)`, () => {
    /**
     * A failure at 0 s, its check out since 2 s, an answer at 3 s, and a new
     * failure at 4 s, whose own check is out since 6 s. The clock stands at 9 s.
     * @returns {Promise<{h: object, old: object, own: object}>} The two checks
     */
    async function twoChecksOut() {
      const h = loadPage(page);
      await h.ask();
      await h.pass(2000);
      const old = h.sent('/api/version');
      await h.pass(1000);
      await h.ask('ok');
      await h.pass(1000);
      await h.ask();
      await h.pass(5000);
      const own = h.sent('/api/version');
      assert.deepEqual([old.at, own.at, h.clock], [2000, 6000, 9000]);
      return { h, old, own };
    }

    it('an old check that is cut late does not make the next suspicion an outage', async () => {
      const { h, old, own } = await twoChecksOut();
      await h.cut(old);
      assert.deepEqual(h.shown, []);
      assert.equal(h.policy.isSuspected(), true);
      await h.answer(own, 'ok');
      assert.equal(h.policy.isSuspected(), false);
      await h.pass(30000);
      assert.deepEqual(h.shown, []);
    });

    for (const kind of ['ok', 'refusal']) {
      it(`an old check answered late (${kind}) neither ends the next suspicion nor the outage it becomes`, async () => {
        const first = await twoChecksOut();
        await first.h.answer(first.old, kind);
        assert.equal(first.h.policy.isSuspected(), true);

        const { h, old, own } = await twoChecksOut();
        await h.ask();
        assert.deepEqual(h.shown, [['down', 9000]]);
        await h.answer(old, kind);
        assert.deepEqual(h.shown, [['down', 9000]]);
        await h.answer(own, kind);
        assert.deepEqual(h.shown, [['down', 9000], ['up', 9000]], 'its own check does end it');
      });
    }

    /**
     * An outage shown at 7 s because the check of 2 s got no answer within its
     * 5 s. The clock stands at 8 s and the check is still out.
     * @returns {Promise<{h: object, check: object}>}
     */
    async function ownOutage() {
      const h = loadPage(page);
      await h.ask();
      await h.pass(8000);
      assert.deepEqual(h.shown, [['down', 7000]]);
      return { h, check: h.sent('/api/version') };
    }

    it('a check answered after its deadline ends its own outage at once', async () => {
      const { h, check } = await ownOutage();
      await h.answer(check, 'ok');
      assert.deepEqual(h.shown, [['down', 7000], ['up', 8000]]);
    });

    it('once that outage has ended, the same check ends neither a new suspicion nor a new outage', async () => {
      const suspected = await ownOutage();
      await suspected.h.ask('ok');
      await suspected.h.ask();
      await suspected.h.answer(suspected.check, 'ok');
      assert.equal(suspected.h.policy.isSuspected(), true);

      const { h, check } = await ownOutage();
      await h.ask('ok');
      await h.ask();
      await h.pass(5000);
      await h.ask();
      assert.deepEqual(h.shown.map(([what]) => what), ['down', 'up', 'down']);
      await h.answer(check, 'ok');
      assert.equal(h.shown.length, 3);
    });
  });

  describe(`${page}: a refusal is an answer (#4418)`, () => {
    for (const kind of ['refusal', 'ownError']) {
      it(`${kind} at 4.9 s between two failures: nothing is shown, and the caller still gets the reason`, async () => {
        const h = loadPage(page);
        await h.ask();
        await h.pass(4900);
        assert.equal(await h.ask(kind), null);
        const [, body] = ANSWERS[kind];
        assert.deepEqual([h.api.lastError, h.api.lastErrorCode], [body.error, body.code]);
        assert.deepEqual({ ...h.api.lastBody }, body);
        await h.pass(100);
        await h.ask();
        assert.deepEqual(h.shown, []);
      });
    }

    it('a refused check ends the suspicion, also when another request failed while it was out', async () => {
      const h = loadPage(page);
      await h.ask();
      await h.pass(2500);
      await h.ask();
      await h.answer(h.sent('/api/version'), 'refusal');
      assert.equal(h.policy.isSuspected(), false);
      await h.pass(30000);
      assert.deepEqual(h.shown, []);
      assert.equal(h.out.filter((o) => o.url === '/api/version').length, 1, 'and no further check runs');
    });

    for (const kind of ['offline', 'cached', 'gateway']) {
      it(`what stands in for the server (${kind}) is still no answer`, async () => {
        const h = loadPage(page);
        await h.ask(kind);
        await h.pass(2000);
        await h.answer(h.sent('/api/version'), kind);
        assert.equal(h.policy.isSuspected(), true);
        await h.pass(3000);
        await h.ask(kind);
        assert.deepEqual(h.shown, [['down', 5000]]);
        assert.equal(h.api.lastError, 'Connection lost.');
      });
    }
  });
}

describe('landing.js: its two requests beside the shared api() count too (#4418)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');

  it('the one-request read of the isolation notice: refused at 4.9 s, nothing is shown', async () => {
    const h = loadPage('landing.js', [
      'let isolationOverrideBannerRead = 0;',
      'function renderIsolationOverrideBanner(settings, failure) { globalThis.painted = failure; }',
      liftDeclaration(src, 'async function refreshIsolationOverrideBanner()')
    ]);
    await h.ask();
    await h.pass(4900);
    const read = h.ctx.refreshIsolationOverrideBanner();
    await h.answer(h.sent('/api/launch/isolation-overrides'), 'refusal');
    assert.equal(await read, true);
    assert.deepEqual({ ...h.ctx.painted }, { error: 'The project is busy.', code: 'BUSY' });
    await h.pass(100);
    await h.ask();
    assert.deepEqual(h.shown, []);
  });

  for (const [kind, shown] of [['refusal', []], ['offline', [['down', 5000]]]]) {
    it(`a launch answered with "${kind}" at 4.9 s, then a failure at 5 s`, async () => {
      const h = loadPage('landing.js', [
        'let strandedLaunch = null;',
        'function launchRefusalIsOverridable() { return false; }',
        'function showToast(text) { globalThis.said = text; }',
        liftDeclaration(src, 'async function doLaunchProject')
      ]);
      await h.ask();
      await h.pass(4900);
      const launch = h.ctx.doLaunchProject('alpha', 'default');
      await h.answer(h.sent('/api/sessions/alpha'), kind);
      await launch;
      assert.equal(h.ctx.said, `Launch failed: ${ANSWERS[kind][1].error}`);
      await h.pass(100);
      await h.ask();
      assert.deepEqual(h.shown, shown);
    });
  }
});

describe('landing.js: the project list\'s own message does not flash in a stall either (#4418)', () => {
  const LIST = '/api/projects?archived=true';
  const FAILED = 'Could not load the project list — retrying…';
  const LOST = 'Connection lost. Retrying…';
  const landing = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
  const ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

  /**
   * The dashboard's own list loader, `setConnected` and toast on `loadPage`. A
   * poll gets `ctx.otherTab` in place of a request, and ends only with `ctx.hold`.
   * @returns {object} The page with `said` (every message with its time),
   *   `visible()`, `load(opts)` (sends a list request and returns it) and
   *   `fail(at)` (at that time, a list request that is cut)
   */
  function listPage() {
    const h = loadPage('landing.js', [
      liftDeclaration(landing, 'async function loadProjects()'),
      liftDeclaration(landing, 'function setConnected(connected)'),
      liftDeclaration(ui, 'function showToast(text, kind, ms, opts)'),
      liftDeclaration(ui, 'function hideToast(only)'),
      `const state = { connected: true, orphanHooksRepairInFlight: true };
       const ARCHIVED_REFRESH_EVERY_POLLS = 3;
       const pollCoalescer = {
         async run(key, ask) {
           const list = globalThis.otherTab || await ask();
           await globalThis.hold;
           return list;
         }
       };
       const did = (what) => () => { page.did.push(what); };
       const collectTags = did('tags'), collectEngines = did('engines'), renderProjects = did('render'),
         renderSessionCount = did('count'), updateUnregisteredToggle = did('toggle'), sendBootBeacon = did('beacon');
       const loadOrphanHooksInventory = async () => { page.did.push('hooks'); };
       globalThis.page = { did: [], state };
       globalThis.loadProjects = loadProjects; globalThis.showToast = showToast;`
    ]);
    const said = [];
    let cls = 'toast';
    const toast = {
      textContent: '',
      get className() { return cls; },
      set className(v) { cls = v; said.push([toast.textContent, h.clock]); },
      classList: { remove: (c) => { cls = cls.split(' ').filter((x) => x !== c).join(' '); } }
    };
    h.ctx.document.getElementById = (elId) => (elId === 'toast' ? toast : null);
    const page = Object.assign(h, {
      said,
      visible: () => (cls.split(' ').includes('visible') ? toast.textContent : null),
      load(opts) { h.ctx.loadProjects(opts); return h.sent(LIST); },
      async fail(at) { await h.pass(at - h.clock); await h.cut(h.load()); }
    });
    return page;
  }

  it('a stall under five seconds shows nothing, however often the list is asked for', async () => {
    const h = listPage();
    for (const at of [0, 1000, 3000, 4999]) await h.fail(at);
    await h.answer(h.load(), 'ok');
    assert.deepEqual([h.said, h.visible(), h.policy.isSuspected()], [[], null, false]);
  });

  it('two short stalls are not added up: the list is asked for again between them', async () => {
    const h = listPage();
    await h.fail(0);
    await h.fail(1000);
    const lists = () => h.out.filter((r) => r.url === LIST);
    assert.equal(lists().length, 2);
    await h.pass(1000);
    await h.answer(h.sent('/api/version'), 'ok');
    assert.deepEqual(lists().slice(2).map((r) => r.at), [2000], 'with the first answer, and once');
    await h.answer(h.sent(LIST), 'ok');
    await h.fail(7000);
    await h.fail(9000);
    assert.deepEqual(h.said, []);
  });

  it('a list that alone stays away is asked for again once, not with every answer', async () => {
    const h = listPage();
    await h.fail(0);
    for (const at of [1000, 2000, 3000]) {
      await h.pass(at - h.clock);
      await h.answer((h.api('/api/ports'), h.sent('/api/ports')), 'ok');
      await h.cut(h.sent(LIST));
    }
    assert.deepEqual(h.out.filter((r) => r.url === LIST).map((r) => r.at), [0, 1000]);
    await h.fail(5000);
    assert.deepEqual(h.said, [[FAILED, 5000]]);
  });

  it('nor beside a list request that is still out', async () => {
    const h = listPage();
    await h.fail(0);
    h.load();
    await h.answer((h.api('/api/ports'), h.sent('/api/ports')), 'ok');
    assert.equal(h.out.filter((r) => r.url === LIST).length, 2);
  });

  it('an outage has one message, and "Reconnected" then stays its three seconds', async () => {
    const h = listPage();
    for (const at of [0, 4999, 5000, 9000, 12000]) await h.fail(at);
    assert.deepEqual(h.said, [[LOST, 5000]]);
    await h.answer(h.load(), 'ok');
    assert.deepEqual(h.said.slice(1), [['Reconnected', 12000]]);
    await h.pass(2999);
    assert.equal(h.visible(), 'Reconnected');
    await h.pass(1);
    assert.equal(h.visible(), null);
  });

  for (const [at, said] of [[4999, []], [5000, [[FAILED, 5000]]]]) {
    it(`the list alone unanswered for ${at} ms, while the server answers others: ${said.length ? 'told' : 'not told'}`, async () => {
      const h = listPage();
      await h.fail(0);
      await h.pass(2000);
      await h.answer(h.sent('/api/version'), 'ok');
      await h.fail(at);
      assert.deepEqual([h.said, h.policy.isOutage()], [said, false]);
    });
  }

  it('that is told once for the whole streak, and hidden when the list comes', async () => {
    const h = listPage();
    for (const at of [0, 10000, 20000]) {
      await h.fail(at);
      await h.answer((h.api('/api/ports'), h.sent('/api/ports')), 'ok');
    }
    assert.deepEqual([h.said, h.visible()], [[[FAILED, 10000]], FAILED]);
    await h.answer(h.load(), 'ok');
    assert.equal(h.visible(), null);
    await h.fail(30000);
    assert.equal(h.visible(), null, 'the next streak counts from its own beginning');
  });

  for (const kind of ['refusal', 'ownError']) {
    it(`an answered failure (${kind}) is told at once, and once`, async () => {
      const h = listPage();
      await h.answer(h.load(), kind);
      await h.answer(h.load(), kind);
      assert.deepEqual(h.said, [[FAILED, 0]]);
    });
  }

  it('each list request speaks for itself, whatever another says before the page reads the list', async () => {
    for (const [list, other, said] of [['cut', 'answer', []], ['answer', 'cut', [[FAILED, 0]]]]) {
      const h = listPage();
      let release;
      h.ctx.hold = new Promise((resolve) => { release = resolve; });
      await h[list](h.load({ poll: true }), 'refusal');
      h.api('/api/ports');
      await h[other](h.sent('/api/ports'), 'refusal');
      assert.deepEqual(h.said, [], 'the poll is still held back');
      release();
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(h.said, said, `the list: ${list}, the other: ${other}`);
    }
  });

  it('of two overlapping list requests, a late failure of the older one says and counts nothing', async () => {
    for (const end of [(h, r) => h.cut(r), (h, r) => h.answer(r, 'refusal')]) {
      const h = listPage();
      const older = h.load();
      await h.answer(h.load(), 'ok');
      await h.pass(1000);
      await end(h, older);
      await h.answer((h.api('/api/ports'), h.sent('/api/ports')), 'ok');
      await h.fail(6000);
      assert.deepEqual(h.said, []);
    }
  });

  it('a list that fails after an outage counts from there, not from before', async () => {
    const h = listPage();
    await h.fail(0);
    await h.fail(5000);
    await h.answer((h.api('/api/ports'), h.sent('/api/ports')), 'ok');
    await h.fail(9000);
    assert.deepEqual(h.said.map(([text]) => text), [LOST, 'Reconnected']);
    await h.answer((h.api('/api/ports'), h.sent('/api/ports')), 'ok');
    await h.fail(14000);
    assert.deepEqual(h.said.slice(2), [[FAILED, 14000]]);
  });

  /** A server answer with these projects; a name in capitals is archived. */
  const listOf = (names, scan) => [200, { projects: names.map((name) => ({ name, archived: name === name.toUpperCase() })), scan }];
  /** What the dashboard has of the list, and what it did with it. */
  const shownOf = (h) => {
    const { state, did } = h.ctx.page;
    return JSON.parse(JSON.stringify({ all: state.projects.map((p) => p.name), archived: state.archivedProjects.map((p) => p.name), scan: state.projectsScan, did }));
  };

  /** A page that has a list, lost a request, and now waits for the repeated one. */
  async function pageWithRepeatOut() {
    const h = listPage();
    h.ctx.page.state.orphanHooksRepairInFlight = false;
    await h.answer(h.load(), listOf(['alpha', 'OLD'], 'first'));
    await h.fail(0);
    await h.pass(2000);
    await h.answer(h.sent('/api/version'), 'ok');
    assert.equal(h.sent(LIST).at, 2000);
    return h;
  }

  for (const from of ['this tab\'s poll', 'another tab']) {
    it(`a repeated request answered late never replaces the newer list of ${from}`, async () => {
      const h = await pageWithRepeatOut();
      const repeated = h.sent(LIST);
      await h.pass(8000);
      const newer = listOf(['alpha', 'beta'], 'newer');
      if (from === 'another tab') {
        h.ctx.otherTab = newer[1];
        await h.ctx.loadProjects({ poll: true });
        await new Promise((r) => setImmediate(r));
        h.ctx.otherTab = null;
      } else {
        h.ctx.loadProjects({ poll: true });
        await h.answer(h.sent('/api/projects'), newer);
      }
      const before = shownOf(h);
      assert.deepEqual([before.all, before.archived, before.scan], [['alpha', 'beta', 'OLD'], ['OLD'], 'newer']);
      h.api('/api/ports');
      await h.cut(h.sent('/api/ports'));
      assert.equal(h.policy.isSuspected(), true);
      await h.pass(1000);
      await h.answer(repeated, listOf(['alpha', 'gone', 'OLD', 'OLDER'], 'older'));
      assert.deepEqual(shownOf(h), before, 'no list, no archived list, no scan and no side effect of the old one');
      assert.equal(h.policy.isSuspected(), false, 'but the server did answer');
      h.ctx.loadProjects({ poll: true });
      assert.equal(h.out.filter((r) => r.url.startsWith('/api/projects')).pop().url, LIST, 'the next poll brings the archived projects');
    });
  }

  it('a repeated request that is still the newest is shown in full', async () => {
    const h = await pageWithRepeatOut();
    const { did } = shownOf(h);
    await h.answer(h.sent(LIST), listOf(['beta', 'OLDER'], 'again'));
    const now = shownOf(h);
    assert.deepEqual([now.all, now.archived, now.scan], [['beta', 'OLDER'], ['OLDER'], 'again']);
    assert.deepEqual(now.did.slice(did.length), ['tags', 'engines', 'render', 'count', 'toggle', 'beacon', 'hooks']);
  });

  for (const [newer, shown] of [['its own', 'newer'], ['another tab\'s', 'early']]) {
    it(`of two ordinary requests that overlap, the later one being ${newer}, the ${shown} list stays`, async () => {
      const h = listPage();
      await h.answer(h.load(), listOf(['alpha', 'OLD'], 'first'));
      const older = h.load();
      if (newer === 'its own') await h.answer(h.load(), listOf(['newer', 'OLD'], 'newer'));
      else {
        h.ctx.otherTab = listOf(['newer'], 'newer')[1];
        await h.ctx.loadProjects({ poll: true });
      }
      await h.answer(older, listOf(['early', 'OLD'], 'early'));
      const { all, scan } = shownOf(h);
      assert.deepEqual([all, scan], [[shown, 'OLD'], shown]);
    });
  }

  it('a list that comes hides no message but its own', async () => {
    const h = listPage();
    await h.answer(h.load(), 'refusal');
    h.ctx.showToast('Could not launch alpha', 'warn');
    await h.answer(h.load(), 'ok');
    assert.equal(h.visible(), 'Could not launch alpha');
  });

  it('a list taken over from another tab ends the streak without a request', async () => {
    const h = listPage();
    await h.fail(0);
    const sent = h.out.length;
    h.ctx.otherTab = { projects: [] };
    await h.ctx.loadProjects({ poll: true });
    assert.equal(h.out.slice(sent).filter((r) => r.url.startsWith('/api/projects')).length, 0);
    h.ctx.otherTab = null;
    await h.answer((h.api('/api/ports'), h.sent('/api/ports')), 'ok');
    await h.fail(6000);
    assert.deepEqual(h.said, []);
  });
});
