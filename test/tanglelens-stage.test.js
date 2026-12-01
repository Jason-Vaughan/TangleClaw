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
    presenter.stage.destroy();
    audience.stage.destroy();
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
    assert.equal(text(canvas, '.tanglelens-badge'), 'Inferred');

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
    stage.destroy();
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

  it('index.html adds the stage sheet and script', () => {
    assert.equal(HTML.includes('<link rel="stylesheet" href="/tanglelens-stage.css">'), true);
    assert.equal(HTML.includes('<script src="/tanglelens-stage.js"></script>'), true);
  });
});
