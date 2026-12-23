'use strict';

/*
 * TangleLens dual-monitor stage (#3430). The shipped script runs in a vm.
 * A mounted stage uses test/_mini-dom.js. No browser is required.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-stage.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-stage.css'), 'utf8');
const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

/**
 * @returns {object}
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
 * A channel pair. A post reaches the other channel and not the sender.
 * @returns {{factory: function(): object, channels: object[]}}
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
 * @param {object} G
 * @param {'presenter'|'audience'} mode
 * @param {object} [extra]
 * @returns {{doc: object, stage: object, timers: function[], opened: string[]}}
 */
function mount(G, mode, extra) {
  const { doc } = makeDocument();
  const timers = [];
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
    openWindow(url) { opened.push(url); }
  }, extra || {});
  const stage = G.tcTangleLensCreateStage(doc, options);
  return { doc, stage, timers, opened };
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

describe('TangleLens dual-monitor stage (#3430)', () => {
  const G = loadStage();

  it('reads only the presenter and audience modes', () => {
    assert.equal(G.tcTangleLensReadMode('?tanglelens=presenter'), 'presenter');
    assert.equal(G.tcTangleLensReadMode('?tanglelens=audience'), 'audience');
    assert.equal(G.tcTangleLensReadMode('?tanglelens=notes'), '');
    assert.equal(G.tcTangleLensReadMode(''), '');
    assert.equal(G.tcTangleLensCreateStage(makeDocument().doc, { search: '' }), null);
  });

  it('mounts the audience as a 16:9 canvas without notes, cues, or deck controls', () => {
    const { doc, stage } = mount(G, 'audience');
    const root = stage.root;
    assert.equal(doc.body.classList.contains('tanglelens-audience'), true);
    assert.equal(text(root, '.tanglelens-headline'), 'Grounded evidence on the shared screen');
    assert.ok(root.querySelector('.tanglelens-chart'));
    assert.ok(root.querySelector('.tanglelens-answer'));
    assert.equal(text(root, '.tanglelens-badge'), 'Unverified');
    assert.equal(root.querySelector('.tanglelens-citation-link').href, 'https://github.com/Jason-Vaughan/TangleClaw/issues/3430');
    assert.equal(root.querySelector('.tanglelens-notes'), null);
    assert.equal(root.querySelector('.tanglelens-prev'), null);
    assert.equal(root.querySelector('.tanglelens-private'), null);
    assert.equal(root.text.includes('Share the audience window, not this one.'), false);
    assert.match(CSS, /\.tanglelens-canvas\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9/);
    stage.destroy();
  });

  it('keeps a file citation as text and off the href', () => {
    const hub = channelHub();
    const presenter = mount(G, 'presenter', { channelFactory: hub.factory });
    const audience = mount(G, 'audience', { channelFactory: hub.factory });
    presenter.stage.root.querySelector('.tanglelens-next').dispatch('click');
    const citation = audience.stage.root.querySelector('.tanglelens-citation');
    assert.equal(citation.textContent, 'Local evidence note');
    assert.equal(citation.querySelector('.tanglelens-citation-link'), null);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('file:///Users/operator/notes.md'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://localhost/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://127.0.0.2/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://10.1.2.3/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://192.168.1.9/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://172.16.0.4/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://169.254.1.1/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[::1]/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[fc00::1]/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[fe80::1]/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[::ffff:10.1.2.3]/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[::ffff:8.8.8.8]/public'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[2002:808:808::]/public'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[64:ff9b::808:808]/public'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://100.64.0.1/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://100.127.255.1/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://198.18.0.1/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://198.19.1.1/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://192.88.99.1/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://192.88.99.255/secret'), false);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://192.88.98.1/public'), true);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://8.8.8.8/public'), true);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://100.128.0.1/public'), true);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('https://example.test/public'), true);
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('strips non-global IPv6 citation hosts before the wire', () => {
    [
      'http://[ff00::1]/secret',
      'http://[ff02::1]/secret',
      'http://[2001:db8::1]/doc',
      'http://[2001:db8:abcd::1]/doc',
      'http://[2001:2::1]/bench',
      'http://[2001:2:0:ffff::1]/bench',
      'http://[2001:2:1::1]/unassigned',
      'http://[2001:1::4]/unassigned',
      'http://[2001:10::1]/retired',
      'http://[100::1]/discard',
      'http://[100:0:0:1::1]/dummy',
      'http://[3fff::1]/doc',
      'http://[3fff:fff::1]/doc',
      'http://[5f00::1]/sid'
    ].forEach((url) => {
      assert.equal(G.tcTangleLensIsPublicHttpUrl(url), false, url);
    });
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[2001:4860:4860::8888]/'), true);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[2606:4700:4700::1111]/'), true);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[2001:1::1]/'), true);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[2001:1::3]/'), true);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[2001:3::1]/'), true);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[2001:4:112::1]/'), true);
    assert.equal(G.tcTangleLensIsPublicHttpUrl('http://[2001:20::1]/'), true);
    const scenes = G.tcTangleLensDemoScenes();
    scenes[0].citations[0].url = 'http://[2001:db8::1]/evidence?token=doc-token-3430';
    const presenter = mount(G, 'presenter', { scenes: scenes, writerId: 'aaa' });
    const state = presenter.stage.getState();
    assert.equal(state.scenes[0].citations[0].url, '');
    assert.equal(JSON.stringify(state).includes('2001:db8'), false);
    assert.equal(JSON.stringify(state).includes('doc-token-3430'), false);
    presenter.stage.destroy();
  });

  /**
   * A child list whose length cannot be assigned, as a browser NodeList cannot.
   * Removal goes through `indexOf` and `splice`, which is what mini-dom's
   * `remove()` calls on the parent's list.
   * @param {object[]} items
   * @returns {object}
   */
  function readOnlyNodeList(items) {
    const list = items.slice();
    const api = {
      /**
       * @param {object} child
       * @returns {number}
       */
      push(child) { list.push(child); return list.length; },
      /**
       * @param {object} child
       * @returns {number}
       */
      indexOf(child) { return list.indexOf(child); },
      /**
       * @param {number} start
       * @param {number} deleteCount
       * @returns {object[]}
       */
      splice(start, deleteCount) { return list.splice(start, deleteCount); },
      /**
       * @returns {Iterator<object>}
       */
      [Symbol.iterator]() { return list[Symbol.iterator](); }
    };
    Object.defineProperty(api, 'length', {
      get() { return list.length; },
      set() {
        throw new TypeError('Cannot set property length of #<NodeList> which has only a getter');
      }
    });
    return new Proxy(api, {
      /**
       * @param {object} target
       * @param {string|symbol} prop
       * @param {object} receiver
       * @returns {unknown}
       */
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) return list[Number(prop)];
        return Reflect.get(target, prop, receiver);
      }
    });
  }

  it('repaints when the canvas child list rejects a length assignment', () => {
    const { stage } = mount(G, 'presenter');
    const canvas = stage.root.querySelector('.tanglelens-canvas');
    const frozen = readOnlyNodeList(canvas.childNodes.slice());
    assert.throws(() => { frozen.length = 0; }, /NodeList/);
    canvas.childNodes = frozen;
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    assert.equal(text(stage.root, '.tanglelens-headline'), 'A citation has to name evidence the index actually holds');
    assert.equal(text(stage.root, '.tanglelens-notes'), 'Point at the badge when you say the answer is inferred, not verified.');
    assert.ok(frozen.length > 0);
    stage.destroy();
  });

  it('the presenter shows notes, cues, the timer, and the scene switcher', () => {
    let now = 0;
    const { stage, timers } = mount(G, 'presenter', { now: () => now });
    const root = stage.root;
    assert.equal(text(root, '.tanglelens-notes'), 'Share the audience window, not this one.');
    assert.match(text(root, '.tanglelens-cue'), /virtual display/);
    assert.equal(text(root, '.tanglelens-timer'), '00:00');
    assert.equal(root.querySelectorAll('.tanglelens-thumb').length, 3);
    assert.equal(root.querySelector('.is-active').textContent, 'TangleLens');
    now = 65000;
    timers[0]();
    assert.equal(text(root, '.tanglelens-timer'), '01:05');
    assert.equal(G.tcTangleLensFormatElapsed(65000), '01:05');
    stage.destroy();
  });

  it('scene changes, a pushed answer, a spotlight, and reset reach the audience window', () => {
    const hub = channelHub();
    const presenter = mount(G, 'presenter', { channelFactory: hub.factory });
    const audience = mount(G, 'audience', { channelFactory: hub.factory });
    const deck = presenter.stage.root;
    const canvas = audience.stage.root;
    deck.querySelector('.tanglelens-next').dispatch('click');
    assert.equal(text(canvas, '.tanglelens-headline'), 'A citation has to name evidence the index actually holds');
    assert.equal(canvas.text.includes('Point at the badge'), false);
    const sent = hub.channels[0].sent[0];
    assert.equal(JSON.stringify(sent).includes('Point at the badge'), false);
    assert.equal(JSON.stringify(sent).includes('Share the audience window'), false);

    const input = deck.querySelector('.tanglelens-answer-input');
    input.value = 'Pushed for the room.';
    deck.querySelector('.tanglelens-push').dispatch('click');
    assert.equal(text(canvas, '.tanglelens-answer'), 'Pushed for the room.');
    assert.equal(text(canvas, '.tanglelens-badge'), 'Unverified');
    assert.equal(canvas.text.includes('Local evidence note'), false);

    deck.querySelector('.tanglelens-node').dispatch('click');
    deck.querySelector('.tanglelens-spotlight').dispatch('click');
    assert.equal(canvas.querySelector('.is-spotlight').getAttribute('data-key'), 'reports');
    assert.match(text(canvas, '.tanglelens-spotlight-caption'), /Demo diagram/);

    deck.querySelector('.tanglelens-reset').dispatch('click');
    assert.equal(canvas.querySelector('.is-spotlight'), null);
    assert.equal(text(canvas, '.tanglelens-answer'), 'An answer on this stage is shown with its citations and a badge. A claim with no evidence id stays unverified.');
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('Enter and Space pick a presenter metric row; audience rows are no tab stop (#3856)', () => {
    // The test DOM has no keys. A browser turns Enter or Space into a click on a native button only.
    const press = (row) => row.tagName === 'BUTTON' && row.type === 'button' && !row.disabled && row.dispatch('click');
    [['.tanglelens-bar', 0], ['.tanglelens-node', 1]].forEach(([sel, scene]) => {
      const hub = channelHub();
      const presenter = mount(G, 'presenter', { channelFactory: hub.factory });
      const audience = mount(G, 'audience', { channelFactory: hub.factory });
      const deck = presenter.stage.root;
      for (let i = 0; i < scene; i += 1) deck.querySelector('.tanglelens-next').dispatch('click');
      const rows = deck.querySelectorAll(sel);
      const last = rows[rows.length - 1];
      assert.ok(rows.length > 1, sel + ': the last row is not the default pick');
      rows.forEach((row) => assert.ok(row.querySelector('.tanglelens-bar-label').textContent, 'a row is named by its label'));
      assert.equal(press(last), true, sel);
      deck.querySelector('.tanglelens-spotlight').dispatch('click');
      const shown = audience.stage.root.querySelectorAll(sel);
      assert.equal(audience.stage.root.querySelector('.is-spotlight').getAttribute('data-key'), last.getAttribute('data-key'));
      assert.equal(shown.length, rows.length);
      shown.forEach((row) => {
        assert.equal(row.tagName, 'DIV');
        assert.equal(row.getAttribute('tabindex'), null);
        assert.equal(row.dispatch('click'), false);
      });
      assert.match(CSS, new RegExp('button\\' + sel + ':focus-visible[^{]*\\{\\s*outline: 3px solid'));
      presenter.stage.destroy();
      audience.stage.destroy();
    });
  });

  it('Prev, Next, and a thumbnail stay inside the scene list', () => {
    const { stage } = mount(G, 'presenter');
    const root = stage.root;
    root.querySelector('.tanglelens-prev').dispatch('click');
    assert.equal(text(root, '.tanglelens-headline'), 'Grounded evidence on the shared screen');
    root.querySelector('.tanglelens-next').dispatch('click');
    root.querySelector('.tanglelens-next').dispatch('click');
    root.querySelector('.tanglelens-next').dispatch('click');
    assert.equal(text(root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    root.querySelectorAll('.tanglelens-thumb')[0].dispatch('click');
    assert.equal(text(root, '.tanglelens-headline'), 'Grounded evidence on the shared screen');
    assert.equal(root.querySelector('.is-active').textContent, 'TangleLens');
    stage.destroy();
  });

  it('opens the audience window on the audience query and not the presenter one', () => {
    const { stage, opened } = mount(G, 'presenter');
    stage.root.querySelector('.tanglelens-launch').dispatch('click');
    assert.equal(opened.length, 1);
    assert.equal(opened[0].includes('tanglelens=audience'), true);
    assert.equal(opened[0].includes('tanglelens=presenter'), false);
    assert.equal(G.tcTangleLensAudienceUrl('https://example.test/app?tanglelens=presenter'), 'https://example.test/app?tanglelens=audience');
    assert.equal(
      G.tcTangleLensAudienceUrl('https://example.test/app?other=1&tanglelens=presenter#notes'),
      'https://example.test/app?tanglelens=audience'
    );
    stage.destroy();
  });

  it('keeps a newer canonical snapshot when an older POST or stage event arrives later', async () => {
    const posts = [];
    let onStage = null;
    let source = null;
    let recovery = null;
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      source = this;
      this.url = url;
      this.addEventListener = (type, fn) => {
        if (type === 'stage') onStage = fn;
      };
      this.close = () => { this.closed = true; };
    }
    /**
     * @param {number} revision
     * @param {number} sceneIndex
     * @param {number} [epoch]
     * @returns {object}
     */
    function ack(revision, sceneIndex, epoch) {
      const generation = epoch == null ? 0 : epoch;
      return {
        ok: true,
        json: () => Promise.resolve({
          authoritative: true,
          epoch: generation,
          revision: revision,
          state: {
            epoch: generation,
            revision: revision,
            lamport: revision,
            writerId: 'tanglelens-relay',
            sceneIndex: sceneIndex
          }
        })
      };
    }
    const { stage, timers } = mount(G, 'presenter', {
      relayFetch(url, init) {
        if (recovery && init && init.method === 'GET') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(recovery) });
        }
        if (!init || init.method !== 'POST') return Promise.resolve({ ok: false });
        let resolve;
        const pending = new Promise((done) => { resolve = done; });
        posts.push(resolve);
        return pending;
      },
      eventSource: RelaySource
    });
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 2);
    posts[1](ack(2, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().revision, 2);
    assert.equal(stage.getState().sceneIndex, 2);
    posts[0](ack(1, 1));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().revision, 2);
    assert.equal(stage.getState().sceneIndex, 2);
    assert.equal(text(stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    onStage({
      data: JSON.stringify({
        authoritative: true,
        epoch: 0,
        revision: 3,
        state: { revision: 3, lamport: 3, writerId: 'tanglelens-relay', sceneIndex: 0 }
      })
    });
    assert.equal(stage.getState().revision, 3);
    assert.equal(stage.getState().sceneIndex, 0);
    stage.root.querySelector('.tanglelens-spotlight').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 3);
    posts[2](ack(2, 1));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().revision, 4);
    assert.equal(stage.getState().sceneIndex, 0);
    assert.equal(text(stage.root, '.tanglelens-headline'), 'Grounded evidence on the shared screen');
    onStage({
      data: JSON.stringify({
        authoritative: true,
        epoch: 1,
        revision: 1,
        state: { revision: 1, lamport: 1, writerId: 'tanglelens-relay', sceneIndex: 2 }
      })
    });
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().revision, 4);
    assert.equal(stage.getState().sceneIndex, 0);
    recovery = {
      authoritative: true,
      epoch: 1,
      revision: 1,
      state: { revision: 1, lamport: 1, writerId: 'tanglelens-relay', sceneIndex: 2 }
    };
    const polls = timers.length;
    source.onerror();
    assert.equal(source.closed, true);
    assert.equal(timers.length, polls + 1);
    timers[timers.length - 1]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 2);
    onStage({
      data: JSON.stringify({
        authoritative: true,
        epoch: 0,
        revision: 9,
        state: { revision: 9, lamport: 9, writerId: 'tanglelens-relay', sceneIndex: 0 }
      })
    });
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 2);
    stage.destroy();
  });

  it('ignores a delayed epoch from an older callback until the stream recovers', async () => {
    const posts = [];
    let onStage = null;
    let source = null;
    let recovery = null;
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      source = this;
      this.url = url;
      this.addEventListener = (type, fn) => {
        if (type === 'stage') onStage = fn;
      };
      this.close = () => {};
    }
    /**
     * @param {number} epoch
     * @param {number} revision
     * @param {number} sceneIndex
     * @returns {object}
     */
    function ack(epoch, revision, sceneIndex) {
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
    const { stage, timers } = mount(G, 'presenter', {
      relayFetch(url, init) {
        if (recovery && init && init.method === 'GET') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(recovery) });
        }
        if (!init || init.method !== 'POST') return Promise.resolve({ ok: false });
        let resolve;
        const pending = new Promise((done) => { resolve = done; });
        posts.push(resolve);
        return pending;
      },
      eventSource: RelaySource
    });
    onStage({
      data: JSON.stringify({
        authoritative: true,
        epoch: 1,
        revision: 2,
        state: { revision: 2, lamport: 2, writerId: 'tanglelens-relay', sceneIndex: 2 }
      })
    });
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 2);
    assert.equal(stage.getState().sceneIndex, 2);
    stage.root.querySelector('.tanglelens-spotlight').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 1);
    posts[0](ack(0, 9, 0));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 3);
    assert.equal(stage.getState().sceneIndex, 2);
    onStage({
      data: JSON.stringify({
        authoritative: true,
        epoch: 0,
        revision: 9,
        state: { revision: 9, lamport: 9, writerId: 'tanglelens-relay', sceneIndex: 0 }
      })
    });
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 3);
    stage.root.querySelector('.tanglelens-reset').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 2);
    source.onerror();
    recovery = {
      authoritative: true,
      epoch: 0,
      revision: 1,
      state: { revision: 1, lamport: 1, writerId: 'tanglelens-relay', sceneIndex: 0 }
    };
    timers[timers.length - 1]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 0);
    posts[1](ack(1, 50, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 0);
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 3);
    posts[2](ack(5, 1, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().revision, 2);
    assert.equal(stage.getState().sceneIndex, 1);
    stage.destroy();
  });

  it('a POST ack before the bootstrap read cannot change the epoch', async () => {
    const gets = [];
    const posts = [];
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
    const { stage } = mount(G, 'presenter', {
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
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 1);
    posts[0](snapshot(1, 9, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 1);
    assert.equal(text(stage.root, '.tanglelens-headline'), 'A citation has to name evidence the index actually holds');
    gets[0](snapshot(1, 1, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 2);
    assert.equal(text(stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    stage.destroy();
  });

  it('a same-epoch POST ack does not block a later trusted epoch', async () => {
    const gets = [];
    const posts = [];
    let source = null;
    let recovery = null;
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      source = this;
      this.url = url;
      this.addEventListener = () => {};
      this.close = () => {};
    }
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
    const { stage, timers } = mount(G, 'presenter', {
      relayFetch(url, init) {
        if (recovery && init && init.method === 'GET') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(recovery) });
        }
        let resolve;
        const pending = new Promise((done) => { resolve = done; });
        if (init && init.method === 'POST') posts.push(resolve);
        else gets.push(resolve);
        return pending;
      },
      eventSource: RelaySource
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(gets.length, 1);
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 1);
    posts[0](snapshot(0, 4, 0));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().revision, 4);
    assert.equal(stage.getState().sceneIndex, 0);
    gets[0](snapshot(1, 1, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 2);
    stage.root.querySelector('.tanglelens-spotlight').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 2);
    posts[1](snapshot(1, 6, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 6);
    source.onerror();
    stage.root.querySelector('.tanglelens-reset').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 3);
    posts[2](snapshot(1, 8, 2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 8);
    recovery = {
      authoritative: true,
      epoch: 3,
      revision: 1,
      state: { epoch: 3, revision: 1, lamport: 1, writerId: 'tanglelens-relay', sceneIndex: 0 }
    };
    timers[timers.length - 1]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 3);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 0);
    assert.equal(text(stage.root, '.tanglelens-headline'), 'Grounded evidence on the shared screen');
    stage.destroy();
  });

  it('sends the CSRF cookie on a relay POST and leaves it out of stage state', async () => {
    const hub = channelHub();
    const calls = [];
    const presenter = mount(G, 'presenter', {
      channelFactory: hub.factory,
      relayFetch(url, init) {
        calls.push({ method: init.method, headers: init.headers, body: init.body });
        return Promise.resolve({ ok: false });
      }
    });
    presenter.doc.cookie = 'theme=light; tc_csrf=' + encodeURIComponent('stage-csrf-token');
    presenter.stage.root.querySelector('.tanglelens-next').dispatch('click');
    await presenter.stage.ready;
    const post = calls.find((call) => call.method === 'POST');
    assert.ok(post);
    assert.equal(post.headers['X-CSRF-Token'], 'stage-csrf-token');
    assert.equal(post.body.includes('stage-csrf-token'), false);
    const sent = hub.channels[0].sent[hub.channels[0].sent.length - 1];
    assert.equal(JSON.stringify(sent).includes('stage-csrf-token'), false);
    assert.equal(presenter.stage.root.text.includes('stage-csrf-token'), false);
    presenter.stage.destroy();

    const bare = [];
    const missing = mount(G, 'presenter', {
      relayFetch(url, init) {
        bare.push(init.headers);
        return Promise.resolve({ ok: false });
      }
    });
    missing.stage.root.querySelector('.tanglelens-next').dispatch('click');
    await missing.stage.ready;
    assert.equal(Object.prototype.hasOwnProperty.call(bare[0], 'X-CSRF-Token'), false);
    missing.stage.destroy();
  });

  it('posts to the relay and still syncs when the relay fails', async () => {
    const hub = channelHub();
    const calls = [];
    const presenter = mount(G, 'presenter', {
      channelFactory: hub.factory,
      relayFetch(url, init) {
        calls.push({ url: url, method: init.method });
        return Promise.reject(new Error('relay down'));
      }
    });
    const audience = mount(G, 'audience', { channelFactory: hub.factory });
    presenter.stage.root.querySelector('.tanglelens-next').dispatch('click');
    await presenter.stage.ready;
    assert.equal(calls.some((call) => call.method === 'POST' && call.url === G.tcTangleLensRelayUrl), true);
    assert.equal(text(audience.stage.root, '.tanglelens-headline'), 'A citation has to name evidence the index actually holds');
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('applies a newer relay snapshot when the channel is absent', async () => {
    const audience = mount(G, 'audience', {
      channelFactory: () => null,
      relayFetch(url, init) {
        assert.equal(url, '/api/v6/tanglelens/stage-state');
        if (init.method !== 'GET') return Promise.resolve({ ok: false });
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            revision: 4,
            state: { revision: 4, sceneIndex: 2, spotlight: null, pushedAnswer: null }
          })
        });
      }
    });
    await audience.stage.ready;
    assert.equal(text(audience.stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    assert.equal(text(audience.stage.root, '.tanglelens-badge'), 'Verified');
    audience.stage.destroy();
  });

  it('falls back to polling when the event stream errors', () => {
    const timers = [];
    let source = null;
    /**
     * @param {string} url
     */
    function EventSourceDouble(url) {
      assert.equal(url, G.tcTangleLensRelayUrl);
      source = this;
      this.addEventListener = () => {};
      this.close = () => { this.closed = true; };
    }
    const { stage } = mount(G, 'audience', {
      every(ms, fn) {
        timers.push(fn);
        return timers.length;
      },
      relayFetch() { return Promise.resolve({ ok: false }); },
      eventSource: EventSourceDouble
    });
    assert.equal(timers.length, 0);
    source.onerror();
    assert.equal(source.closed, true);
    assert.equal(timers.length, 1);
    stage.destroy();
  });

  it('a manual answer does not inherit scene evidence and clears when the scene changes', () => {
    const hub = channelHub();
    const presenter = mount(G, 'presenter', { channelFactory: hub.factory, writerId: 'presenter' });
    const audience = mount(G, 'audience', { channelFactory: hub.factory, writerId: 'audience' });
    const deck = presenter.stage.root;
    deck.querySelector('.tanglelens-next').dispatch('click');
    deck.querySelector('.tanglelens-answer-input').value = 'Said out loud, not from the index.';
    deck.querySelector('.tanglelens-push').dispatch('click');
    const sent = hub.channels[0].sent[hub.channels[0].sent.length - 1];
    assert.equal(sent.pushedAnswer.epistemicStatus, 'unverified');
    assert.deepEqual(sent.pushedAnswer.citations, []);
    assert.equal(sent.pushedAnswer.sceneId, 'path');
    assert.equal(JSON.stringify(sent).includes('file:///'), false);
    assert.equal(text(audience.stage.root, '.tanglelens-badge'), 'Unverified');
    assert.equal(audience.stage.root.text.includes('Local evidence note'), false);
    deck.querySelector('.tanglelens-next').dispatch('click');
    assert.equal(audience.stage.root.text.includes('Said out loud'), false);
    assert.equal(text(audience.stage.root, '.tanglelens-answer'), 'Reset Stage Canvas drops the spotlight and any answer pushed during the talk. The scene list stays.');
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('equal revisions converge on writerId no matter which message arrives first', () => {
    /**
     * @returns {{factory: function(): object, channels: object[], deliver: function(number, number): void}}
     */
    function heldHub() {
      const channels = [];
      return {
        channels,
        deliver(from, to) {
          const message = channels[from].sent[channels[from].sent.length - 1];
          channels[to].listeners.forEach((fn) => fn({ data: JSON.parse(JSON.stringify(message)) }));
        },
        factory() {
          const channel = {
            listeners: [],
            sent: [],
            postMessage(data) { this.sent.push(JSON.parse(JSON.stringify(data))); },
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
    [false, true].forEach((reverse) => {
      const hub = heldHub();
      const low = mount(G, 'presenter', { channelFactory: hub.factory, writerId: 'aaa' });
      const high = mount(G, 'presenter', { channelFactory: hub.factory, writerId: 'zzz' });
      low.stage.root.querySelector('.tanglelens-answer-input').value = 'from-aaa';
      high.stage.root.querySelector('.tanglelens-answer-input').value = 'from-zzz';
      low.stage.root.querySelector('.tanglelens-push').dispatch('click');
      high.stage.root.querySelector('.tanglelens-push').dispatch('click');
      if (reverse) {
        hub.deliver(0, 1);
        hub.deliver(1, 0);
      } else {
        hub.deliver(1, 0);
        hub.deliver(0, 1);
      }
      assert.equal(text(low.stage.root, '.tanglelens-answer'), 'from-zzz');
      assert.equal(text(high.stage.root, '.tanglelens-answer'), 'from-zzz');
      low.stage.destroy();
      high.stage.destroy();
    });
  });

  it('three writers converge when a middle writer is delivered after the winner', () => {
    /**
     * @returns {{factory: function(): object, deliver: function(number, number): void}}
     */
    function heldHub() {
      const channels = [];
      return {
        deliver(from, to) {
          const message = channels[from].sent[channels[from].sent.length - 1];
          channels[to].listeners.forEach((fn) => fn({ data: JSON.parse(JSON.stringify(message)) }));
        },
        factory() {
          const channel = {
            listeners: [],
            sent: [],
            postMessage(data) { this.sent.push(JSON.parse(JSON.stringify(data))); },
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
    ['aaa,mmm,zzz', 'zzz,mmm,aaa', 'mmm,zzz,aaa'].forEach((order) => {
      const hub = heldHub();
      const ids = ['aaa', 'mmm', 'zzz'];
      const stages = ids.map((id) => mount(G, 'presenter', { channelFactory: hub.factory, writerId: id }));
      stages.forEach((entry, index) => {
        entry.stage.root.querySelector('.tanglelens-answer-input').value = 'from-' + ids[index];
        entry.stage.root.querySelector('.tanglelens-push').dispatch('click');
      });
      const sequence = order.split(',');
      stages.forEach((entry, index) => {
        sequence.forEach((id) => {
          const from = ids.indexOf(id);
          if (from !== index) hub.deliver(from, index);
        });
        assert.equal(text(entry.stage.root, '.tanglelens-answer'), 'from-zzz');
        entry.stage.destroy();
      });
    });
  });

  it('rejects a clock at MAX_SAFE_INTEGER and rolls a ceiling publish to a safe tuple', () => {
    const sent = [];
    const listeners = [];
    const { stage } = mount(G, 'presenter', {
      writerId: 'aaa',
      channelFactory() {
        return {
          postMessage(data) { sent.push(JSON.parse(JSON.stringify(data))); },
          addEventListener(type, fn) {
            if (type === 'message') listeners.push(fn);
          },
          close() {}
        };
      }
    });
    const before = text(stage.root, '.tanglelens-headline');
    listeners.forEach((fn) => fn({
      data: { revision: Number.MAX_SAFE_INTEGER, lamport: 1, writerId: 'zzz', sceneIndex: 2 }
    }));
    assert.equal(text(stage.root, '.tanglelens-headline'), before);
    listeners.forEach((fn) => fn({
      data: { revision: Number.MAX_SAFE_INTEGER - 1, lamport: 1, writerId: 'zzz', sceneIndex: 2 }
    }));
    assert.equal(text(stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    stage.root.querySelector('.tanglelens-prev').dispatch('click');
    const rolled = sent[sent.length - 1];
    assert.equal(rolled.epoch, 1);
    assert.equal(rolled.revision, 1);
    assert.equal(rolled.lamport, 1);
    assert.equal(rolled.writerId, 'aaa');
    assert.equal(Number.isSafeInteger(rolled.epoch), true);
    assert.equal(Number.isSafeInteger(rolled.revision), true);
    stage.destroy();
  });

  it('rolls the epoch at the clock ceiling so both peers leave the old tuple', () => {
    const hub = channelHub();
    const ceiling = Number.MAX_SAFE_INTEGER - 1;
    const stageListeners = [];
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      this.url = url;
      this.addEventListener = (type, fn) => {
        if (type === 'stage') stageListeners.push(fn);
      };
      this.close = () => {};
    }
    const relayFetch = () => Promise.resolve({ ok: false });
    const presenter = mount(G, 'presenter', {
      channelFactory: hub.factory,
      writerId: 'aaa',
      relayFetch: relayFetch,
      eventSource: RelaySource
    });
    const audience = mount(G, 'audience', {
      channelFactory: hub.factory,
      writerId: 'bbb',
      relayFetch: relayFetch,
      eventSource: RelaySource
    });
    const sender = hub.factory();
    const atCeiling = {
      epoch: 4,
      revision: ceiling,
      lamport: ceiling,
      writerId: 'zzz',
      sceneIndex: 0
    };
    const placed = JSON.stringify({
      authoritative: true,
      epoch: 4,
      state: { revision: ceiling, lamport: ceiling, writerId: 'zzz', sceneIndex: 0 }
    });
    stageListeners.forEach((fn) => fn({ data: placed }));
    [presenter, audience].forEach((entry) => {
      const state = entry.stage.getState();
      assert.equal(state.epoch, 4);
      assert.equal(state.revision, ceiling);
      assert.equal(state.lamport, ceiling);
      assert.equal(state.sceneIndex, 0);
    });
    sender.postMessage({ epoch: 1e21, revision: 1, lamport: 1, writerId: 'zzz', sceneIndex: 2 });
    sender.postMessage({
      epoch: Number.MAX_SAFE_INTEGER,
      revision: 1,
      lamport: 1,
      writerId: 'zzz',
      sceneIndex: 2
    });
    assert.equal(presenter.stage.getState().epoch, 4);
    assert.equal(text(audience.stage.root, '.tanglelens-headline'), 'Grounded evidence on the shared screen');
    presenter.stage.root.querySelector('.tanglelens-next').dispatch('click');
    const sent = hub.channels[0].sent[0];
    assert.equal(sent.epoch, 5);
    assert.equal(sent.revision, 1);
    [presenter, audience].forEach((entry) => {
      const state = entry.stage.getState();
      assert.equal(state.epoch, 5);
      assert.equal(state.revision, 1);
      assert.equal(state.lamport, 1);
      assert.equal(state.writerId, 'aaa');
      assert.equal(state.sceneIndex, 1);
      assert.equal(text(entry.stage.root, '.tanglelens-headline'), 'A citation has to name evidence the index actually holds');
    });
    sender.postMessage(atCeiling);
    assert.equal(audience.stage.getState().epoch, 5);
    assert.equal(audience.stage.getState().sceneIndex, 1);
    assert.equal(presenter.stage.getState().sceneIndex, 1);
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('rejects a peer terminal epoch and an epoch jump of more than one', () => {
    const hub = channelHub();
    const ceiling = Number.MAX_SAFE_INTEGER - 1;
    const audience = mount(G, 'audience', { channelFactory: hub.factory, writerId: 'bbb' });
    const sender = hub.factory();
    sender.postMessage({ epoch: 1, revision: 1, lamport: 1, writerId: 'aaa', sceneIndex: 0 });
    sender.postMessage({ epoch: 2, revision: 1, lamport: 1, writerId: 'aaa', sceneIndex: 1 });
    assert.equal(audience.stage.getState().epoch, 2);
    assert.equal(audience.stage.getState().sceneIndex, 1);
    sender.postMessage({ epoch: ceiling, revision: 1, lamport: 1, writerId: 'zzz', sceneIndex: 2 });
    sender.postMessage({ epoch: Number.MAX_SAFE_INTEGER, revision: 1, lamport: 1, writerId: 'zzz', sceneIndex: 2 });
    sender.postMessage({ epoch: 1e21, revision: 1, lamport: 1, writerId: 'zzz', sceneIndex: 2 });
    sender.postMessage({ epoch: 4, revision: 1, lamport: 1, writerId: 'zzz', sceneIndex: 2 });
    assert.equal(audience.stage.getState().epoch, 2);
    assert.equal(audience.stage.getState().sceneIndex, 1);
    assert.equal(text(audience.stage.root, '.tanglelens-headline'), 'A citation has to name evidence the index actually holds');
    sender.postMessage({ epoch: 3, revision: 1, lamport: 1, writerId: 'zzz', sceneIndex: 0 });
    assert.equal(audience.stage.getState().epoch, 3);
    assert.equal(audience.stage.getState().sceneIndex, 0);
    audience.stage.destroy();
  });

  it('rejects an authoritative terminal epoch and still accepts a later snapshot', () => {
    const ceiling = Number.MAX_SAFE_INTEGER - 1;
    const sent = [];
    let onStage = null;
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      this.url = url;
      this.addEventListener = (type, fn) => {
        if (type === 'stage') onStage = fn;
      };
      this.close = () => {};
    }
    const { stage } = mount(G, 'presenter', {
      writerId: 'aaa',
      relayFetch() { return Promise.resolve({ ok: false }); },
      eventSource: RelaySource,
      channelFactory() {
        return {
          postMessage(data) { sent.push(JSON.parse(JSON.stringify(data))); },
          addEventListener() {},
          close() {}
        };
      }
    });
    onStage({
      data: JSON.stringify({
        authoritative: true,
        epoch: ceiling,
        state: { revision: ceiling, lamport: ceiling, writerId: 'server', sceneIndex: 2 }
      })
    });
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().sceneIndex, 0);
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].epoch, 0);
    assert.equal(sent[0].revision, 1);
    assert.equal(stage.getState().sceneIndex, 1);
    onStage({
      data: JSON.stringify({
        authoritative: true,
        epoch: 2,
        state: { revision: 1, lamport: 1, writerId: 'server', sceneIndex: 2 }
      })
    });
    assert.equal(stage.getState().epoch, 2);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().sceneIndex, 2);
    assert.equal(text(stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    stage.destroy();
  });

  it('reserves the last pre-terminal tuple and still accepts a later safe snapshot', async () => {
    const clockMax = Number.MAX_SAFE_INTEGER - 1;
    const epochMax = clockMax - 1;
    const sent = [];
    let onStage = null;
    let source = null;
    let recovery = null;
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      source = this;
      this.url = url;
      this.addEventListener = (type, fn) => {
        if (type === 'stage') onStage = fn;
      };
      this.close = () => {};
    }
    const { stage, timers } = mount(G, 'presenter', {
      writerId: 'aaa',
      relayFetch(url, init) {
        if (recovery && init && init.method === 'GET') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(recovery) });
        }
        return Promise.resolve({ ok: false });
      },
      eventSource: RelaySource,
      channelFactory() {
        return {
          postMessage(data) { sent.push(JSON.parse(JSON.stringify(data))); },
          addEventListener() {},
          close() {}
        };
      }
    });
    /**
     * @param {object} body
     * @returns {void}
     */
    function deliver(body) {
      onStage({ data: JSON.stringify(body) });
    }
    deliver({
      authoritative: true,
      epoch: epochMax,
      state: { revision: clockMax - 1, lamport: clockMax - 1, writerId: 'server', sceneIndex: 2 }
    });
    deliver({
      authoritative: true,
      epoch: epochMax,
      state: { revision: clockMax - 1, lamport: 0, writerId: 'server', sceneIndex: 2 }
    });
    deliver({
      authoritative: true,
      epoch: epochMax,
      state: { revision: 0, lamport: clockMax - 1, writerId: 'server', sceneIndex: 2 }
    });
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().revision, 0);
    assert.equal(stage.getState().sceneIndex, 0);
    assert.equal(sent.length, 0);
    deliver({
      authoritative: true,
      epoch: epochMax,
      state: { revision: clockMax - 2, lamport: clockMax - 2, writerId: 'server', sceneIndex: 1 }
    });
    assert.equal(stage.getState().epoch, epochMax);
    assert.equal(stage.getState().revision, clockMax - 2);
    assert.equal(stage.getState().lamport, clockMax - 2);
    assert.equal(stage.getState().sceneIndex, 1);
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    assert.equal(sent.length, 0);
    assert.equal(stage.getState().epoch, epochMax);
    assert.equal(stage.getState().revision, clockMax - 2);
    assert.equal(stage.getState().lamport, clockMax - 2);
    assert.equal(stage.getState().sceneIndex, 1);
    assert.equal(stage.getState().writerId, 'server');
    assert.equal(text(stage.root, '.tanglelens-headline'), 'A citation has to name evidence the index actually holds');
    deliver({
      canonical: true,
      epoch: 1,
      state: { revision: 1, lamport: 1, writerId: 'server', sceneIndex: 2 }
    });
    assert.equal(stage.getState().epoch, epochMax);
    assert.equal(stage.getState().revision, clockMax - 2);
    assert.equal(stage.getState().sceneIndex, 1);
    assert.equal(sent.length, 0);
    recovery = {
      canonical: true,
      epoch: 1,
      revision: 1,
      lamport: 1,
      state: { revision: 1, lamport: 1, writerId: 'server', sceneIndex: 2 }
    };
    source.onerror();
    timers[timers.length - 1]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().epoch, 1);
    assert.equal(stage.getState().revision, 1);
    assert.equal(stage.getState().lamport, 1);
    assert.equal(stage.getState().sceneIndex, 2);
    assert.equal(sent.length, 0);
    assert.equal(text(stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    stage.destroy();
  });

  it('an authoritative envelope without an epoch keeps the applied epoch', () => {
    let onStage = null;
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      this.url = url;
      this.addEventListener = (type, fn) => {
        if (type === 'stage') onStage = fn;
      };
      this.close = () => {};
    }
    const hub = channelHub();
    const audience = mount(G, 'audience', {
      writerId: 'bbb',
      channelFactory: hub.factory,
      relayFetch() { return Promise.resolve({ ok: false }); },
      eventSource: RelaySource
    });
    const sender = hub.factory();
    sender.postMessage({ epoch: 1, revision: 1, lamport: 1, writerId: 'aaa', sceneIndex: 0 });
    sender.postMessage({ epoch: 2, revision: 1, lamport: 1, writerId: 'aaa', sceneIndex: 1 });
    assert.equal(audience.stage.getState().epoch, 2);
    onStage({
      data: JSON.stringify({
        authoritative: true,
        state: { revision: 8, lamport: 1, writerId: 'server', sceneIndex: 2 }
      })
    });
    const state = audience.stage.getState();
    assert.equal(state.epoch, 2);
    assert.equal(state.revision, 8);
    assert.equal(state.writerId, 'server');
    assert.equal(state.sceneIndex, 2);
    audience.stage.destroy();
  });

  it('a peer more than one epoch behind catches up only through an authoritative relay', () => {
    let onStage = null;
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      this.url = url;
      this.addEventListener = (type, fn) => {
        if (type === 'stage') onStage = fn;
      };
      this.close = () => {};
    }
    const hub = channelHub();
    const audience = mount(G, 'audience', {
      writerId: 'bbb',
      channelFactory: hub.factory,
      relayFetch() { return Promise.resolve({ ok: false }); },
      eventSource: RelaySource
    });
    const sender = hub.factory();
    sender.postMessage({ epoch: 1, revision: 1, lamport: 1, writerId: 'aaa', sceneIndex: 0 });
    assert.equal(audience.stage.getState().epoch, 1);
    sender.postMessage({ epoch: 4, revision: 1, lamport: 1, writerId: 'zzz', sceneIndex: 2 });
    assert.equal(audience.stage.getState().epoch, 1);
    assert.equal(audience.stage.getState().sceneIndex, 0);
    onStage({
      data: JSON.stringify({
        authoritative: true,
        epoch: 4,
        state: { revision: 1, lamport: 1, writerId: 'server', sceneIndex: 2 }
      })
    });
    assert.equal(audience.stage.getState().epoch, 4);
    assert.equal(audience.stage.getState().sceneIndex, 2);
    assert.equal(text(audience.stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    audience.stage.destroy();
  });

  it('adopts an authoritative stage event after a higher local epoch', () => {
    let onStage = null;
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      this.url = url;
      this.addEventListener = (type, fn) => {
        if (type === 'stage') onStage = fn;
      };
      this.close = () => {};
    }
    const hub = channelHub();
    const audience = mount(G, 'audience', {
      writerId: 'bbb',
      channelFactory: hub.factory,
      relayFetch() { return Promise.resolve({ ok: false }); },
      eventSource: RelaySource
    });
    const sender = hub.factory();
    sender.postMessage({ epoch: 1, revision: 1, lamport: 1, writerId: 'aaa', sceneIndex: 1 });
    sender.postMessage({ epoch: 2, revision: 3, lamport: 1, writerId: 'aaa', sceneIndex: 1 });
    assert.equal(audience.stage.getState().epoch, 2);
    onStage({
      data: JSON.stringify({
        authoritative: true,
        epoch: 1e21,
        state: { revision: 1, lamport: 1, writerId: 'server', sceneIndex: 2 }
      })
    });
    assert.equal(audience.stage.getState().epoch, 2);
    onStage({
      data: JSON.stringify({
        epoch: 1,
        state: { revision: 1, lamport: 1, writerId: 'server', sceneIndex: 2 }
      })
    });
    assert.equal(audience.stage.getState().epoch, 2);
    assert.equal(audience.stage.getState().sceneIndex, 1);
    onStage({
      data: JSON.stringify({
        canonical: true,
        epoch: 1,
        state: {
          revision: 9,
          lamport: 1,
          writerId: 'server',
          sceneIndex: 2,
          spotlight: null,
          pushedAnswer: null
        }
      })
    });
    const state = audience.stage.getState();
    assert.equal(state.epoch, 1);
    assert.equal(state.revision, 9);
    assert.equal(state.writerId, 'server');
    assert.equal(state.sceneIndex, 2);
    assert.equal(text(audience.stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    audience.stage.destroy();
  });

  it('applies an authoritative relay snapshot the local tuple would otherwise ignore', async () => {
    const { stage } = mount(G, 'presenter', {
      writerId: 'zzzz',
      relayFetch(url, init) {
        if (init.method !== 'POST') return Promise.resolve({ ok: false });
        const posted = JSON.parse(init.body).state;
        return Promise.resolve({
          ok: true,
          json() {
            return Promise.resolve({
              authoritative: true,
              state: {
                revision: posted.revision,
                lamport: posted.lamport,
                writerId: 'server',
                sceneIndex: 2,
                spotlight: null,
                pushedAnswer: null
              }
            });
          }
        });
      }
    });
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(text(stage.root, '.tanglelens-headline'), 'Reset clears the spotlight and the pushed answer');
    stage.destroy();
  });

  it('rejects a poison revision and bounds remote scenes and citation URLs', () => {
    const hub = channelHub();
    const audience = mount(G, 'audience', { channelFactory: hub.factory });
    const sender = hub.factory();
    const before = text(audience.stage.root, '.tanglelens-headline');
    sender.postMessage({ revision: 1e21, lamport: 1, writerId: 'z', sceneIndex: 2 });
    sender.postMessage({ epoch: 1e21, revision: 2, lamport: 1, writerId: 'z', sceneIndex: 2 });
    sender.postMessage({ epoch: Number.MAX_SAFE_INTEGER, revision: 2, lamport: 1, writerId: 'z', sceneIndex: 2 });
    assert.equal(text(audience.stage.root, '.tanglelens-headline'), before);
    const scenes = [];
    for (let i = 0; i < 40; i += 1) {
      scenes.push({
        id: 's' + i,
        title: 'T' + i,
        headline: 'H'.repeat(5000),
        chart: { series: [] },
        citations: [{ label: 'Hidden', url: 'http://10.1.2.3/secret' }]
      });
    }
    sender.postMessage({ revision: 3, lamport: 1, writerId: 'z', sceneIndex: 0, scenes: scenes });
    const state = audience.stage.getState();
    assert.equal(state.scenes.length, 32);
    assert.equal(state.scenes[0].headline.length, 2000);
    assert.equal(state.scenes[0].citations[0].url, '');
    assert.equal(JSON.stringify(state).includes('10.1.2.3'), false);
    audience.stage.destroy();
  });

  it('strips citation query strings and fragments before the wire', () => {
    const scenes = G.tcTangleLensDemoScenes();
    scenes[0].citations[0].url = 'https://example.test/evidence/path?token=signed-token-3430#speaker-note';
    const hub = channelHub();
    const presenter = mount(G, 'presenter', { scenes: scenes, channelFactory: hub.factory, writerId: 'aaa' });
    const audience = mount(G, 'audience', { scenes: scenes, channelFactory: hub.factory, writerId: 'bbb' });
    const state = presenter.stage.getState();
    assert.equal(state.scenes[0].citations[0].url, 'https://example.test/evidence/path');
    assert.equal(JSON.stringify(state).includes('signed-token-3430'), false);
    assert.equal(JSON.stringify(state).includes('speaker-note'), false);
    assert.equal(audience.stage.root.querySelector('.tanglelens-citation-link').href, 'https://example.test/evidence/path');
    presenter.stage.root.querySelector('.tanglelens-next').dispatch('click');
    const sent = JSON.stringify(hub.channels[0].sent[0]);
    assert.equal(sent.includes('signed-token-3430'), false);
    assert.equal(sent.includes('speaker-note'), false);
    assert.equal(audience.stage.getState().scenes[0].citations[0].url, 'https://example.test/evidence/path');
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('index.html adds the stage sheet and script', () => {
    assert.equal(HTML.includes('<link rel="stylesheet" href="/tanglelens-stage.css">'), true);
    assert.equal(HTML.includes('<script src="/tanglelens-stage.js"></script>'), true);
  });
});
