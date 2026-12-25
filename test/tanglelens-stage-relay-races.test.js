'use strict';

/*
 * #3899 + #3926, Architect rulings W8-1 and W8-2 (A6822-LA-WAVE7-R1): the
 * TangleLens stage must not move backwards while its own changes are still in
 * flight through the relay, and a window that has not heard from the relay yet
 * must not publish. Kept beside test/tanglelens-stage.test.js, which sits at
 * the 1,500-line cap; the helpers below mirror that file's, and one of its
 * ordering tests ("a POST ack before the first trusted read") moved here with
 * it, unchanged in what it asserts.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-stage.js'), 'utf8');

/**
 * The stage script in its own sandbox: no timers, no fetch, no EventSource.
 * @returns {object} The sandbox, carrying the `tcTangleLens*` exports.
 */
function loadStage() {
  const sandbox = { console, URL, URLSearchParams };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

/**
 * A BroadcastChannel double shared by every window mounted with its factory.
 * @returns {{channels: object[], factory: function(): object}}
 */
function channelHub() {
  const channels = [];
  return {
    channels,
    factory() {
      const channel = {
        listeners: [],
        sent: [],
        postMessage(data) {
          const copy = JSON.parse(JSON.stringify(data));
          channel.sent.push(copy);
          channels.forEach((other) => {
            if (other === channel) return;
            other.listeners.forEach((fn) => fn({ data: copy }));
          });
        },
        addEventListener(type, fn) {
          if (type === 'message') this.listeners.push(fn);
        },
        close() {}
      };
      channels.push(channel);
      return channel;
    }
  };
}

/**
 * Mount one stage window on a mini-DOM, with every timer captured: intervals
 * in `timers` (fired by hand), one-shot timers in `afters` (the bounded first
 * read, #3926).
 * @param {object} G - From loadStage()
 * @param {string} mode - 'presenter' or 'audience'
 * @param {object} [extra] - createStage options
 * @returns {{doc: object, stage: object, timers: function[], afters: Array<{ms: number, fn: function}>, opened: string[]}}
 */
function mount(G, mode, extra) {
  const { doc } = makeDocument();
  const timers = [];
  const afters = [];
  const opened = [];
  const options = Object.assign({
    mode: mode,
    pageUrl: 'https://example.test/app',
    now: () => 0,
    every(ms, fn) {
      timers.push(fn);
      return timers.length;
    },
    cancel() {},
    after(ms, fn) {
      afters.push({ ms, fn });
      return afters.length;
    },
    clearAfter() {},
    openWindow(url) { opened.push(url); }
  }, extra || {});
  const stage = G.tcTangleLensCreateStage(doc, options);
  return { doc, stage, timers, afters, opened };
}

/**
 * @param {object} root
 * @param {string} sel
 * @returns {string}
 */
function text(root, sel) {
  const node = root.querySelector(sel);
  assert.ok(node, sel);
  return node.textContent;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * What the real relay answers and streams for a state a window POSTed: its
 * OWN clock and writer stamp (lib/tanglelens-routes.js publish() ignores the
 * caller's), with the caller's clock carried back as `state.origin` (#3899).
 * `relayRevision` is the server clock, seeded far from any window's revision
 * the way the live relay's Date.now() seed is.
 */
let relayRevision = 1798116000000;

/**
 * @param {object} posted - The `state` the window sent
 * @returns {object} The envelope body the relay answers and streams
 */
function relayCopyOf(posted) {
  relayRevision += 1;
  const state = Object.assign({}, posted, {
    revision: relayRevision,
    lamport: relayRevision,
    epoch: 0,
    writerId: 'tanglelens-relay',
    origin: { epoch: posted.epoch, revision: posted.revision, writerId: posted.writerId }
  });
  return { authoritative: true, canonical: true, epoch: 0, revision: relayRevision, lamport: relayRevision, writerId: 'tanglelens-relay', state };
}

/**
 * The relay as the stage sees it: a first read that holds nothing, POSTs
 * answered only when the test releases them (in any order), and a stream to
 * every window that gets each released copy, as the live relay's SSE does.
 * @returns {{relayFetch: function, eventSource: function, posts: Array<{state: object, release: function}>}}
 */
function fakeRelay() {
  const posts = [];
  const streams = [];
  function RelaySource() {
    const listeners = [];
    this.addEventListener = (type, fn) => { if (type === 'stage') listeners.push(fn); };
    this.close = () => {};
    streams.push(listeners);
  }
  return {
    posts,
    eventSource: RelaySource,
    __streams: () => streams,
    relayFetch(url, init) {
      if (!init || init.method !== 'POST') return Promise.resolve({ ok: false });
      const state = JSON.parse(init.body).state;
      let resolve;
      const pending = new Promise((done) => { resolve = done; });
      posts.push({
        state,
        release() {
          const body = relayCopyOf(state);
          streams.forEach((listeners) => listeners.forEach((fn) => fn({ data: JSON.stringify(body) })));
          resolve({ ok: true, json: () => Promise.resolve(body) });
        }
      });
      return pending;
    }
  };
}

/**
 * A relay copy in the ruling's literal shape: the window's own clock and
 * writer echoed back with no `origin`. The live relay never sends this; the
 * guards still read such a snapshot by its own clock.
 * @param {object} posted
 * @returns {object}
 */
function literalEchoOf(posted) {
  return { authoritative: true, epoch: posted.epoch, revision: posted.revision, state: posted };
}

/**
 * Stream one relay copy to every window on a fake relay, as the live relay does.
 * @param {{eventSource: function}} relay
 * @param {object} body
 * @returns {void}
 */
function mountStream(relay, body) {
  relay.__streams().forEach((listeners) => listeners.forEach((fn) => fn({ data: JSON.stringify(body) })));
}

const SCENES = (() => loadStage().tcTangleLensDemoScenes())();

/**
 * The index of the scene a window shows, read from its headline.
 * @param {object} stage
 * @returns {number}
 */
function sceneOn(stage) {
  const headline = text(stage.root, '.tanglelens-headline');
  const index = SCENES.findIndex((scene) => scene.headline === headline);
  assert.ok(index >= 0, headline);
  return index;
}

describe('W8-1 (#3899): a delayed relay echo never moves a window back past its own newer change', () => {
  const G = loadStage();

  it('the issue\'s race: two quick Next presses with a slow relay, and neither window shows the earlier scene after the later one', async () => {
    const hub = channelHub();
    const relay = fakeRelay();
    const presenter = mount(G, 'presenter', { channelFactory: hub.factory, writerId: 'presenter', relayFetch: relay.relayFetch, eventSource: relay.eventSource });
    const audience = mount(G, 'audience', { channelFactory: hub.factory, writerId: 'audience', relayFetch: relay.relayFetch, eventSource: relay.eventSource });
    await Promise.all([presenter.stage.ready, audience.stage.ready]);
    presenter.stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    presenter.stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    assert.equal(relay.posts.length, 2);
    assert.deepEqual([sceneOn(presenter.stage), sceneOn(audience.stage)], [2, 2]);
    // The relay answers the FIRST change only now, after the second one went
    // out: its copy reaches both streams and the presenter's POST ack.
    relay.posts[0].release();
    await flush();
    assert.deepEqual([sceneOn(presenter.stage), sceneOn(audience.stage)], [2, 2], 'the delayed copy of scene 2 is not adopted over scene 3 in either window');
    assert.equal(presenter.stage.getState().revision, 2);
    relay.posts[1].release();
    await flush();
    assert.deepEqual([sceneOn(presenter.stage), sceneOn(audience.stage)], [2, 2]);
    assert.equal(presenter.stage.getState().revision, relayRevision, 'with nothing in flight the relay\'s copy of the newest change is adopted');
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('a relay copy WITHOUT origin is judged by the relay\'s own clock, whose writer is never a window\'s: the guards stay silent and the copy is adopted, as before this fix', async () => {
    const posts = [];
    const { stage } = mount(G, 'presenter', {
      writerId: 'presenter',
      relayFetch(url, init) {
        if (!init || init.method !== 'POST') return Promise.resolve({ ok: false });
        const state = JSON.parse(init.body).state;
        let release;
        const pending = new Promise((done) => { release = done; });
        posts.push({ state, release: () => { const body = relayCopyOf(state); delete body.state.origin; release({ ok: true, json: () => Promise.resolve(body) }); } });
        return pending;
      }
    });
    await stage.ready;
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    posts[0].release();
    await flush();
    assert.equal(sceneOn(stage), 1, 'without origin the relay\'s copy of the first change wins over the local tuple (the W8-1 fallback, intended)');
    posts[1].release();
    await flush();
    assert.equal(sceneOn(stage), 2);
    stage.destroy();
  });

  it('a relay copy in the ruling\'s literal shape (the window\'s own clock echoed, no origin) is judged by its own clock', async () => {
    const posts = [];
    const { stage } = mount(G, 'presenter', {
      writerId: 'presenter',
      relayFetch(url, init) {
        if (!init || init.method !== 'POST') return Promise.resolve({ ok: false });
        const state = JSON.parse(init.body).state;
        let release;
        const pending = new Promise((done) => { release = done; });
        posts.push({ state, release: () => release({ ok: true, json: () => Promise.resolve(literalEchoOf(state)) }) });
        return pending;
      }
    });
    await stage.ready;
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    posts[0].release();
    await flush();
    assert.equal(sceneOn(stage), 2);
    assert.equal(stage.getState().revision, 2);
    stage.destroy();
  });

  it('a metric picked between quick scene changes survives the delayed echoes, so Spotlight lights it and not the first one', async () => {
    // Next, Next, Prev in quick succession: three POSTs in flight, the window on
    // scene 1 (three metrics). The relay's late echo of the SECOND change (scene 2)
    // used to pull the window to a scene whose chart has no such metric, which
    // cleared the pick.
    const relay = fakeRelay();
    const { stage } = mount(G, 'presenter', { writerId: 'presenter', relayFetch: relay.relayFetch, eventSource: relay.eventSource });
    await stage.ready;
    for (const sel of ['.tanglelens-next', '.tanglelens-next', '.tanglelens-prev']) {
      stage.root.querySelector(sel).dispatch('click');
      await flush();
    }
    assert.equal(relay.posts.length, 3);
    assert.equal(sceneOn(stage), 1);
    const chart = SCENES[1].chart;
    const items = chart.kind === 'architecture' ? chart.nodes : chart.series;
    assert.ok(items.length > 1, 'the fixture scene has more than one metric');
    // The mini-DOM matches simple selectors only: find the canvas, then its rows.
    const rows = stage.root.querySelector('.tanglelens-canvas').querySelectorAll('button');
    assert.equal(rows.length, items.length);
    rows[1].dispatch('click');
    relay.posts[0].release();
    relay.posts[1].release();
    await flush();
    assert.equal(sceneOn(stage), 1, 'the delayed echoes of scenes 1 and 2 are not adopted over the newer Prev');
    stage.root.querySelector('.tanglelens-spotlight').dispatch('click');
    assert.equal(stage.getState().spotlight.key, String(items[1].key));
    stage.destroy();
  });

  it('a failed POST leaves nothing pending, and the next trusted read converges on the relay', async () => {
    let fail = true;
    const gets = [];
    const { stage, timers } = mount(G, 'presenter', {
      writerId: 'presenter',
      relayFetch(url, init) {
        if (init && init.method === 'POST') return fail ? Promise.reject(new Error('relay down')) : Promise.resolve({ ok: false });
        let resolve;
        const pending = new Promise((done) => { resolve = done; });
        gets.push(resolve);
        return pending;
      }
    });
    await flush();
    gets[0]({ ok: false });
    await stage.ready;
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    assert.equal(sceneOn(stage), 1);
    fail = false;
    timers[timers.length - 1]();
    await flush();
    gets[1]({ ok: true, json: () => Promise.resolve({ authoritative: true, revision: 7, state: { revision: 7, lamport: 7, writerId: 'tanglelens-relay', sceneIndex: 2 } }) });
    await flush();
    assert.equal(sceneOn(stage), 2, 'with nothing in flight the authoritative relay wins');
    stage.destroy();
  });

  it('another writer\'s authoritative snapshot is adopted as today, even while this window\'s own POST is still in flight', async () => {
    const relay = fakeRelay();
    const { stage } = mount(G, 'presenter', { writerId: 'presenter', relayFetch: relay.relayFetch, eventSource: relay.eventSource });
    await stage.ready;
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    assert.equal(relay.posts.length, 1);
    const theirs = relayCopyOf({ epoch: 0, revision: 1, lamport: 1, writerId: 'other-presenter', sceneIndex: 2 });
    relay.posts.length = 0;
    // Another presenter's change reaches the stream while this window's own POST is still in flight.
    mountStream(relay, theirs);
    assert.equal(sceneOn(stage), 2);
    stage.destroy();
  });

  it('a relay restart with a far-newer revision is adopted at once', async () => {
    let onStage = null;
    function RelaySource() {
      this.addEventListener = (type, fn) => { if (type === 'stage') onStage = fn; };
      this.close = () => {};
    }
    const { stage } = mount(G, 'presenter', { writerId: 'presenter', relayFetch: () => Promise.resolve({ ok: false }), eventSource: RelaySource });
    await stage.ready;
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    onStage({ data: JSON.stringify({ authoritative: true, epoch: 0, revision: 900, state: { epoch: 0, revision: 900, lamport: 900, writerId: 'tanglelens-relay', sceneIndex: 2 } }) });
    assert.equal(stage.getState().revision, 900);
    assert.equal(sceneOn(stage), 2);
    stage.destroy();
  });

  it('W8-1b: an audience that just adopted a tuple from the peer ignores an older same-writer authoritative snapshot for 2 s, then lets authority win', async () => {
    const hub = channelHub();
    let now = 0;
    const presenter = mount(G, 'presenter', { channelFactory: hub.factory, writerId: 'presenter', relayFetch: fakeRelay().relayFetch });
    const gets = [];
    const audience = mount(G, 'audience', {
      channelFactory: hub.factory,
      writerId: 'audience',
      now: () => now,
      relayFetch(url, init) {
        if (init && init.method !== 'GET') return Promise.resolve({ ok: false });
        let resolve;
        const pending = new Promise((done) => { resolve = done; });
        gets.push(resolve);
        return pending;
      }
    });
    await flush();
    gets[0]({ ok: false });
    await Promise.all([presenter.stage.ready, audience.stage.ready]);
    presenter.stage.root.querySelector('.tanglelens-next').dispatch('click');
    presenter.stage.root.querySelector('.tanglelens-next').dispatch('click');
    assert.equal(sceneOn(audience.stage), 2, 'adopted from the peer channel');
    // The relay's copy of the presenter's FIRST change, in the live relay's shape.
    const copy = relayCopyOf({ epoch: 0, revision: 1, lamport: 1, writerId: 'presenter', sceneIndex: 1 });
    const older = () => ({ ok: true, json: () => Promise.resolve(copy) });
    now = 1500;
    audience.timers[audience.timers.length - 1]();
    await flush();
    gets[1](older());
    await flush();
    assert.equal(sceneOn(audience.stage), 2, 'within RELAY_SETTLE_MS the relay is still catching up');
    now = 2500;
    audience.timers[audience.timers.length - 1]();
    await flush();
    gets[2](older());
    await flush();
    assert.equal(sceneOn(audience.stage), 1, 'after the window the authoritative relay wins, as before');
    presenter.stage.destroy();
    audience.stage.destroy();
  });
});

describe('W8-2 (#3926): nothing publishes until the first relay read settles', () => {
  const G = loadStage();
  const PUBLISHING = ['.tanglelens-prev', '.tanglelens-next', '.tanglelens-push', '.tanglelens-spotlight', '.tanglelens-reset', '.tanglelens-preset'];

  /**
   * @param {object} stage
   * @param {boolean} disabled
   * @returns {void}
   */
  function expectControls(stage, disabled) {
    PUBLISHING.forEach((sel) => {
      const node = stage.root.querySelector(sel);
      assert.equal(node.disabled, disabled, sel);
      assert.equal(node.getAttribute('aria-disabled'), disabled ? 'true' : 'false', sel);
    });
    stage.root.querySelectorAll('.tanglelens-thumb').forEach((thumb) => {
      assert.equal(thumb.disabled, disabled, 'thumbnail');
    });
    assert.equal(stage.root.querySelector('.tanglelens-launch').disabled, false, 'opening the audience window publishes nothing');
  }

  it('before the first read settles: Next, Spotlight and Reset publish nothing and change nothing, the controls are disabled, and the bar says it is syncing', async () => {
    const posts = [];
    let firstGet = null;
    const { stage } = mount(G, 'presenter', {
      relayFetch(url, init) {
        if (init && init.method === 'POST') { posts.push(init); return Promise.resolve({ ok: false }); }
        return new Promise((resolve) => { firstGet = resolve; });
      }
    });
    await flush();
    assert.ok(firstGet, 'the first read is in flight');
    expectControls(stage, true);
    assert.equal(text(stage.root, '.tanglelens-deck-status'), 'Syncing with the stage…');
    ['.tanglelens-next', '.tanglelens-spotlight', '.tanglelens-reset'].forEach((sel) => stage.root.querySelector(sel).dispatch('click'));
    stage.root.querySelectorAll('.tanglelens-thumb')[2].dispatch('click');
    await flush();
    assert.equal(posts.length, 0);
    assert.equal(stage.getState().revision, 0);
    assert.equal(sceneOn(stage), 0);
    firstGet({ ok: true, json: () => Promise.resolve({ authoritative: true, revision: 3, state: { revision: 3, lamport: 3, writerId: 'tanglelens-relay', sceneIndex: 1 } }) });
    await stage.ready;
    expectControls(stage, false);
    assert.equal(text(stage.root, '.tanglelens-deck-status'), '');
    assert.equal(sceneOn(stage), 1, 'the relay\'s scene, not this window\'s first one');
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    assert.equal(posts.length, 1, 'after settle the same press publishes');
    assert.equal(sceneOn(stage), 2);
    stage.destroy();
  });

  it('with no relay configured the controls are live at once', () => {
    const { stage } = mount(G, 'presenter', {});
    expectControls(stage, false);
    assert.equal(text(stage.root, '.tanglelens-deck-status'), '');
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    assert.equal(stage.getState().revision, 1);
    stage.destroy();
  });

  it('a first read that never answers is given up at 8 s: the deck goes live as this window\'s own and says the relay is not answering, until a trusted read adopts the relay', async () => {
    const gets = [];
    const posts = [];
    const { stage, timers, afters } = mount(G, 'presenter', {
      relayFetch(url, init) {
        if (init && init.method === 'POST') { posts.push(init); return Promise.resolve({ ok: false }); }
        let resolve;
        const pending = new Promise((done) => { resolve = done; });
        gets.push(resolve);
        return pending;
      }
    });
    await flush();
    assert.equal(afters.length, 1);
    assert.equal(afters[0].ms, 8000);
    expectControls(stage, true);
    afters[0].fn();
    await stage.ready;
    expectControls(stage, false);
    assert.equal(text(stage.root, '.tanglelens-deck-status'), 'Stage relay not answering — changes may not reach the audience');
    assert.equal(sceneOn(stage), 0, 'the local deck');
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await flush();
    assert.equal(posts.length, 1);
    timers[timers.length - 1]();
    await flush();
    gets[1]({ ok: true, json: () => Promise.resolve({ authoritative: true, revision: 9, state: { revision: 9, lamport: 9, writerId: 'tanglelens-relay', sceneIndex: 2 } }) });
    await flush();
    assert.equal(sceneOn(stage), 2);
    assert.equal(text(stage.root, '.tanglelens-deck-status'), '', 'a trusted read ends the warning');
    stage.destroy();
  });

  const NOT_ANSWERING = 'Stage relay not answering — changes may not reach the audience';
  // What the live relay answers until somebody publishes (lib/tanglelens-routes.js stageEnvelope).
  const EMPTY_BODY = { revision: 0, lamport: 0, writerId: 'tanglelens-relay', epoch: 0, authoritative: true, canonical: true, state: null };
  const RELAY_BODY = { authoritative: true, revision: 9, state: { revision: 9, lamport: 9, writerId: 'tanglelens-relay', sceneIndex: 2 } };

  for (const [name, fail] of [
    ['a 502', () => Promise.resolve({ ok: false, status: 502 })],
    ['a 401', () => Promise.resolve({ ok: false, status: 401 })],
    ['a refused connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['an answer that is not JSON', () => Promise.resolve({ ok: true, json: () => Promise.reject(new SyntaxError('Unexpected token <')) })]
  ]) {
    it(`a first read that fails at once with ${name} says the relay is not answering, until a trusted read is answered (#4082)`, async () => {
      let answer = fail;
      const { stage, timers } = mount(G, 'presenter', { relayFetch: () => answer() });
      assert.equal(text(stage.root, '.tanglelens-deck-status'), 'Syncing with the stage…');
      await stage.ready;
      expectControls(stage, false);
      assert.equal(text(stage.root, '.tanglelens-deck-status'), NOT_ANSWERING);
      timers[timers.length - 1]();
      await flush();
      assert.equal(text(stage.root, '.tanglelens-deck-status'), NOT_ANSWERING, 'a poll that fails too changes nothing');
      answer = () => Promise.resolve({ ok: true, json: () => Promise.resolve(EMPTY_BODY) });
      timers[timers.length - 1]();
      await flush();
      assert.equal(text(stage.root, '.tanglelens-deck-status'), '', 'an answer ends the warning, also from a relay that holds no state yet');
      assert.equal(sceneOn(stage), 0, 'which leaves the deck where it was');
      stage.destroy();
    });
  }

  it('a first read that fails, or runs out of time, raises no warning once the stream is open (#4082)', async () => {
    // An empty relay opens the stream and sends no frame, so one case has none.
    for (const [how, frame] of [['fails', RELAY_BODY], ['runs out of time', RELAY_BODY], ['fails', null]]) {
      let settleGet = null;
      const on = {};
      const { stage, afters } = mount(G, 'presenter', {
        relayFetch: () => new Promise((resolve) => { settleGet = resolve; }),
        eventSource: function Stream() {
          this.addEventListener = (type, fn) => { on[type] = fn; };
          this.close = () => {};
        }
      });
      await flush();
      on.open();
      if (frame) on.stage({ data: JSON.stringify(frame) });
      if (how === 'fails') settleGet({ ok: false, status: 502 });
      else afters[0].fn();
      await stage.ready;
      expectControls(stage, false);
      assert.equal(sceneOn(stage), frame ? 2 : 0, how);
      assert.equal(text(stage.root, '.tanglelens-deck-status'), '', `the relay is answering: ${how}`);
      stage.destroy();
    }
  });

  it('a first read that fails after the stream has opened and dropped does warn (#4082)', async () => {
    let settleGet = null;
    let stream = null;
    const on = {};
    const { stage } = mount(G, 'presenter', {
      relayFetch: () => new Promise((resolve) => { settleGet = settleGet || resolve; }),
      eventSource: function Stream() {
        stream = this;
        this.addEventListener = (type, fn) => { on[type] = fn; };
        this.close = () => {};
      }
    });
    await flush();
    on.open();
    stream.onerror();
    settleGet({ ok: false, status: 502 });
    await stage.ready;
    assert.equal(text(stage.root, '.tanglelens-deck-status'), NOT_ANSWERING);
    stage.destroy();
  });

  it('the stream opening ends a warning that is already on screen (#4082)', async () => {
    const on = {};
    const { stage } = mount(G, 'presenter', {
      relayFetch: () => Promise.resolve({ ok: false, status: 502 }),
      eventSource: function Stream() {
        this.addEventListener = (type, fn) => { on[type] = fn; };
        this.close = () => {};
      }
    });
    await stage.ready;
    assert.equal(text(stage.root, '.tanglelens-deck-status'), NOT_ANSWERING);
    on.open();
    assert.equal(text(stage.root, '.tanglelens-deck-status'), '');
    stage.destroy();
  });

  it('a first read that is answered without a state raises no warning: the relay did answer (#4082)', async () => {
    const { stage } = mount(G, 'presenter', { relayFetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(EMPTY_BODY) }) });
    await stage.ready;
    expectControls(stage, false);
    assert.equal(text(stage.root, '.tanglelens-deck-status'), '');
    stage.destroy();
  });

  it('the audience window has no deck and needs no gate', async () => {
    const { stage } = mount(G, 'audience', { relayFetch: () => new Promise(() => {}) });
    assert.equal(stage.root.querySelector('.tanglelens-deck-status'), null);
    stage.destroy();
  });
});

describe('ordering before the first trusted read (moved from test/tanglelens-stage.test.js at the 1,500-line cap)', () => {
  const G = loadStage();

  /**
   * @param {number} epoch
   * @param {number} revision
   * @param {number} sceneIndex
   * @returns {object}
   */
  function snapshot(epoch, revision, sceneIndex) {
    return {
      ok: true,
      json: () => Promise.resolve({
        authoritative: true,
        epoch: epoch,
        revision: revision,
        state: {
          epoch: epoch,
          revision: revision,
          lamport: revision,
          writerId: 'tanglelens-relay',
          sceneIndex: sceneIndex
        }
      })
    };
  }

  it('a POST ack before the first trusted read cannot change the epoch', async () => {
    const gets = [];
    const posts = [];
    const { stage, timers } = mount(G, 'presenter', {
      relayFetch(url, init) {
        let resolve;
        const pending = new Promise((done) => { resolve = done; });
        if (init && init.method === 'POST') posts.push(resolve);
        else gets.push(resolve);
        return pending;
      }
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(gets.length, 1);
    gets[0]({ ok: false });
    await stage.ready;
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 1);
    posts[0](snapshot(1, 9, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 1);
    assert.equal(text(stage.root, '.tanglelens-headline'), 'A citation has to name evidence the index actually holds');
    timers[timers.length - 1]();
    await new Promise((resolve) => setImmediate(resolve));
    gets[1](snapshot(1, 1, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 2);
    assert.equal(text(stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    stage.destroy();
  });
});
