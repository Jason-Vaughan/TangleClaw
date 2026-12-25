'use strict';

/*
 * TangleLens stage Q&A overlay (#3433), relay polling (#3863) and the presenter's answer box (#3896).
 * The shipped script runs in a vm.
 * A mounted stage uses test/_mini-dom.js. No browser is required.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-stage.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-stage.css'), 'utf8');

/**
 * Matrices that matched the byte-mode, error-correction-M output of the
 * Python qrcode library for these exact strings.
 * @type {Object<string, string>}
 */
const QR_SHA256 = {
  'https://example.test/qa/MEETUP': 'f50fb0c8168888e06c012503643eab3fd2d328ce38d02eeb802a4ed361087a58',
  'https://cursatory.tail123678.ts.net/qa/AB32CD': 'ea63154cc15e13b61a59afcb52ae852c7d1e1509b5f46e1eff2dbfb20f0d85f2'
};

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
 * @returns {{factory: function(): object}}
 */
function channelHub() {
  const channels = [];
  return {
    factory() {
      const channel = {
        listeners: [],
        postMessage(data) {
          const copy = JSON.parse(JSON.stringify(data));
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
 * Give the mini DOM the `createElementNS` it lacks. The element keeps its
 * namespace, because a browser draws an `svg` only when it has the right one.
 * @param {object} doc
 * @returns {object} The same document
 */
function withNamespaces(doc) {
  doc.createElementNS = (namespaceURI, tag) => Object.assign(doc.createElement(tag), { namespaceURI: namespaceURI });
  return doc;
}

/**
 * @param {object} G
 * @param {'presenter'|'audience'} mode
 * @param {object} [extra]
 * @returns {{doc: object, stage: object}}
 */
function mount(G, mode, extra) {
  const doc = withNamespaces(makeDocument().doc);
  const options = Object.assign({
    mode: mode,
    pageUrl: 'https://example.test/app',
    now: () => 0,
    every() { return 0; },
    cancel() {},
    openWindow() {}
  }, extra || {});
  const stage = G.tcTangleLensCreateStage(doc, options);
  return { doc, stage };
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

/**
 * @param {number} mask
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
function maskFlips(mask, x, y) {
  if (mask === 0) return (x + y) % 2 === 0;
  if (mask === 1) return y % 2 === 0;
  if (mask === 2) return x % 3 === 0;
  if (mask === 3) return (x + y) % 3 === 0;
  if (mask === 4) return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
  if (mask === 5) return ((x * y) % 2) + ((x * y) % 3) === 0;
  if (mask === 6) return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
  return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
}

/**
 * @param {number[][]} modules
 * @returns {number}
 */
function formatWord(modules) {
  const size = modules.length;
  const bits = [];
  for (let i = 0; i <= 5; i += 1) bits.push(modules[i][8]);
  bits.push(modules[7][8]);
  bits.push(modules[8][8]);
  bits.push(modules[8][7]);
  for (let i = 9; i < 15; i += 1) bits.push(modules[8][14 - i]);
  let word = 0;
  bits.forEach((bit, index) => { if (bit) word |= 1 << index; });
  const copy = [];
  for (let i = 0; i < 8; i += 1) copy.push(modules[8][size - 1 - i]);
  for (let i = 8; i < 15; i += 1) copy.push(modules[size - 15 + i][8]);
  let other = 0;
  copy.forEach((bit, index) => { if (bit) other |= 1 << index; });
  assert.equal(word, other);
  return word;
}

/**
 * @param {number} size
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
function isFunctionModule(size, x, y) {
  const finder = (x < 7 && y < 7) || (x >= size - 7 && y < 7) || (x < 7 && y >= size - 7);
  const separator = (x < 8 && y < 8) || (x >= size - 8 && y < 8) || (x < 8 && y >= size - 8);
  const timing = (x === 6 && y >= 8 && y < size - 8) || (y === 6 && x >= 8 && x < size - 8);
  const version = ((size - 21) / 4) + 1;
  const alignAt = [0, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34]][version] || [];
  let alignment = false;
  alignAt.forEach((cy) => {
    alignAt.forEach((cx) => {
      if ((cx < 9 && cy < 9) || (cx > size - 10 && cy < 9) || (cx < 9 && cy > size - 10)) return;
      if (Math.abs(x - cx) <= 2 && Math.abs(y - cy) <= 2) alignment = true;
    });
  });
  const dark = x === 8 && y === size - 8;
  const format = (x === 8 && y <= 8 && y !== 6) || (y === 8 && x <= 8 && x !== 6)
    || (y === 8 && x >= size - 8) || (x === 8 && y >= size - 8);
  return finder || separator || timing || alignment || dark || format;
}

/**
 * Read a byte-mode payload back out of a symbol.
 * @param {{size: number, modules: number[][]}} matrix
 * @returns {string}
 */
function decodeByteMode(matrix) {
  const masked = formatWord(matrix.modules) ^ 0x5412;
  const payload = masked >>> 10;
  let rem = payload & 31;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  assert.equal(rem & 0x3ff, masked & 0x3ff);
  assert.equal(payload >>> 3, 0);
  const mask = payload & 7;
  const size = matrix.size;
  const version = ((size - 21) / 4) + 1;
  const blocks = [null, [16], [28], [44], [32, 32], [43, 43], [27, 27, 27, 27]][version];
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const upward = ((right + 1) & 2) === 0;
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        if (isFunctionModule(size, x, y)) continue;
        let bit = matrix.modules[y][x];
        if (maskFlips(mask, x, y)) bit ^= 1;
        bits.push(bit);
      }
    }
  }
  /**
   * @param {number} index
   * @param {number} width
   * @returns {number}
   */
  function take(index, width) {
    let value = 0;
    for (let i = 0; i < width; i += 1) value = (value << 1) | bits[index + i];
    return value;
  }
  const words = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) words.push(take(i, 8));
  const data = [];
  const width = blocks[0];
  for (let block = 0; block < blocks.length; block += 1) {
    for (let i = 0; i < width; i += 1) data.push(words[(i * blocks.length) + block]);
  }
  const dataBits = [];
  data.forEach((word) => {
    for (let i = 7; i >= 0; i -= 1) dataBits.push((word >>> i) & 1);
  });
  /**
   * @param {number} index
   * @param {number} widthBits
   * @returns {number}
   */
  function readData(index, widthBits) {
    let value = 0;
    for (let i = 0; i < widthBits; i += 1) value = (value << 1) | dataBits[index + i];
    return value;
  }
  assert.equal(readData(0, 4), 0x4);
  const length = readData(4, 8);
  let out = '';
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(readData(12 + (i * 8), 8));
  return out;
}

describe('TangleLens stage Q&A overlay (#3433)', () => {
  const G = loadStage();

  it('builds a deterministic byte-mode symbol that decodes to the join URL', () => {
    Object.keys(QR_SHA256).forEach((url) => {
      const first = G.tcTangleLensQrMatrix(url);
      const second = G.tcTangleLensQrMatrix(url);
      assert.deepEqual(second, first);
      assert.equal(first.size, 21 + (4 * (first.version - 1)));
      assert.equal(first.modules[0].slice(0, 7).join(''), '1111111');
      assert.equal(first.modules[0][7], 0);
      const raw = first.modules.map((row) => row.join('')).join('');
      const hash = crypto.createHash('sha256').update(raw).digest('hex');
      assert.equal(hash, QR_SHA256[url]);
      assert.equal(decodeByteMode(first), url);
    });
    assert.equal(G.tcTangleLensQrMatrix('x'.repeat(106)) !== null, true);
    assert.equal(G.tcTangleLensQrMatrix('x'.repeat(107)), null);
    assert.equal(G.tcTangleLensQrMatrix('caf\u0100'), null);
  });

  it('joins only a same-origin /qa code and ignores a supplied URL', () => {
    assert.equal(G.tcTangleLensQaJoinUrl('https://example.test/dashboard?tanglelens=presenter#notes', 'MEETUP'), 'https://example.test/qa/MEETUP');
    assert.equal(G.tcTangleLensQaJoinUrl('https://example.test/app', 'nope'), '');
    assert.equal(G.tcTangleLensQaJoinUrl('https://example.test/app', '../admin'), '');
    assert.equal(G.tcTangleLensQaJoinUrl('https://example.test/app', 'PALOAL'), '');
    assert.equal(G.tcTangleLensQaJoinUrl('https://example.test/app', 'AB12CD'), '');
    assert.equal(G.tcTangleLensQaJoinUrl('https://example.test/app', 'meetup'), '');
    assert.equal(G.tcTangleLensQaJoinUrl('https://example.test/app', 'CODE0X'), '');
    assert.equal(G.tcTangleLensQaJoinUrl('file:///tmp/app', 'MEETUP'), '');
  });

  it('loads eight meetup scenes and keeps presenter notes off the audience', () => {
    const preset = G.tcTangleLensMeetupPreset();
    assert.equal(preset.length, 8);
    const joined = JSON.stringify(preset);
    ['Claude', 'Codex', 'Grok', 'Antigravity', 'Aider + Monad', 'R-Gate', 'A-Gate', 'Medusa', 'Scan the code'].forEach((phrase) => {
      assert.equal(joined.includes(phrase), true, phrase);
    });
    const hub = channelHub();
    const pageUrl = 'https://example.test/app';
    const presenter = mount(G, 'presenter', { channelFactory: hub.factory, pageUrl: pageUrl });
    const audience = mount(G, 'audience', { channelFactory: hub.factory, pageUrl: pageUrl });
    assert.equal(presenter.stage.root.querySelectorAll('.tanglelens-thumb').length, 3);
    presenter.stage.root.querySelector('.tanglelens-preset').dispatch('click');
    assert.equal(presenter.stage.root.querySelectorAll('.tanglelens-thumb').length, 8);
    assert.equal(audience.stage.root.querySelector('.tanglelens-qr'), null);
    assert.equal(audience.stage.getState().qaSession, null);
    assert.equal(JSON.stringify(audience.stage.getState()).includes('/qa/'), false);
    const sender = hub.factory();
    const revision = audience.stage.getState().revision + 1;
    sender.postMessage({
      epoch: audience.stage.getState().epoch,
      revision: revision,
      lamport: revision,
      writerId: 'zzz',
      qaSession: { code: 'MEETUP', qrMode: 'corner', open: true }
    });
    assert.equal(text(audience.stage.root, '.tanglelens-qr-url'), 'https://example.test/qa/MEETUP');
    assert.ok(audience.stage.root.querySelector('.is-corner'));
    assert.equal(text(presenter.stage.root, '.tanglelens-notes'), 'Welcome the room. Do not read this note to the audience.');
    assert.equal(audience.stage.root.text.includes('Welcome the room'), false);
    assert.equal(audience.stage.root.text.includes('Do not read this note'), false);
    assert.equal(text(audience.stage.root, '.tanglelens-headline'), 'TangleClaw at the AI Research Lab meetup');
    assert.equal(audience.stage.root.querySelector('.tanglelens-private'), null);
    assert.equal(JSON.stringify(audience.stage.getState()).includes('Welcome the room'), false);
    presenter.stage.root.querySelectorAll('.tanglelens-thumb')[7].dispatch('click');
    const scratch = audience.stage.root.querySelector('.tanglelens-citation');
    assert.equal(scratch.textContent, 'Operator scratch pad');
    assert.equal(scratch.querySelector('.tanglelens-citation-link'), null);
    assert.equal(audience.stage.root.text.includes('file://'), false);
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('draws every part of the QR code as SVG, in both windows and both sizes (#3933)', () => {
    const hub = channelHub();
    const presenter = mount(G, 'presenter', { channelFactory: hub.factory });
    const audience = mount(G, 'audience', { channelFactory: hub.factory });
    hub.factory().postMessage({
      epoch: 0,
      revision: 1,
      lamport: 1,
      writerId: 'zzz',
      qaSession: { code: 'MEETUP', qrMode: 'hidden', open: true }
    });
    ['corner', 'bumper'].forEach((size) => {
      presenter.stage.root.querySelector('.tanglelens-qr-' + size).dispatch('click');
      [presenter, audience].forEach((view) => {
        const svg = view.stage.root.querySelector('.is-' + size).querySelector('.tanglelens-qr-svg');
        assert.deepEqual([svg].concat(svg.childNodes).map((node) => [node.tagName.toLowerCase(), node.namespaceURI]), [
          ['svg', 'http://www.w3.org/2000/svg'],
          ['rect', 'http://www.w3.org/2000/svg'],
          ['path', 'http://www.w3.org/2000/svg']
        ]);
      });
    });
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('fits the large QR code into the presenter preview, so it cannot cover the link (#3933)', () => {
    // Read from the stylesheet: this DOM has no layout. A changed rule needs a new browser run.
    const [, rule] = /\.tanglelens-deck \.tanglelens-stage-slot \.tanglelens-qr\.is-bumper \.tanglelens-qr-svg \{([^}]*)\}/.exec(CSS) || [];
    assert.ok(rule, 'the presenter rule is missing');
    assert.deepEqual(rule.trim().split(/;\s*/).filter(Boolean), ['max-width: 100%', 'max-height: 100%']);
  });

  it('projects the three QR modes and an approved card without private fields', () => {
    const hub = channelHub();
    const pageUrl = 'https://example.test/app';
    const presenter = mount(G, 'presenter', { channelFactory: hub.factory, pageUrl: pageUrl, reducedMotion: true });
    const audience = mount(G, 'audience', { channelFactory: hub.factory, pageUrl: pageUrl, reducedMotion: true });
    const sender = hub.factory();
    sender.postMessage({
      epoch: 0,
      revision: 1,
      lamport: 1,
      writerId: 'zzz',
      qaSession: {
        code: 'MEETUP',
        qrMode: 'corner',
        url: 'https://evil.example/dashboard',
        ip: '203.0.113.8',
        honeypot: 'bot-field',
        notes: 'OPERATOR NOTE LEAK'
      },
      qaSpotlight: {
        status: 'approved',
        id: 'q1',
        participantName: '@ada',
        question: 'How does the fleet share one screen?',
        answer: 'The curated answer names the evidence.',
        draftAnswerMarkdown: 'UNAPPROVED DRAFT LEAK',
        operatorNote: 'OPERATOR NOTE LEAK',
        security: 'honeypot-secret',
        citations: [
          { evidenceId: 'issue-3433', type: 'issue', label: 'Issue #3433', url: 'https://github.com/Jason-Vaughan/TangleClaw/issues/3433?secret=1#frag' },
          { evidenceId: 'dash', type: 'link', label: 'Operator console', url: 'https://example.test/dashboard' },
          { evidenceId: 'file', type: 'note', label: 'Local scratch', url: 'file:///Users/operator/meetup-notes.md' }
        ],
        epistemicStatus: 'inferred',
        chartHighlight: { chartId: 'cars', key: 'open' }
      }
    });
    const root = audience.stage.root;
    assert.equal(text(root, '.tanglelens-qr-caption'), 'Scan to Ask TangleClaw AI a Question');
    assert.equal(text(root, '.tanglelens-qr-url'), 'https://example.test/qa/MEETUP');
    assert.ok(root.querySelector('.is-corner'));
    const svg = root.querySelector('.tanglelens-qr-svg');
    assert.equal(svg.getAttribute('role'), 'img');
    const ink = svg.querySelector('path');
    assert.equal(ink.getAttribute('fill'), '#000000');
    assert.equal(svg.querySelector('rect').getAttribute('fill'), '#ffffff');
    const matrix = G.tcTangleLensQrMatrix('https://example.test/qa/MEETUP');
    const dark = matrix.modules.reduce((sum, row) => sum + row.reduce((acc, bit) => acc + bit, 0), 0);
    assert.equal((ink.getAttribute('d').match(/M/g) || []).length, dark);
    const card = root.querySelector('.tanglelens-qa-card');
    assert.equal(card.classList.contains('is-reduced'), true);
    assert.equal(text(card, '.tanglelens-qa-asked'), 'Asked by @ada');
    assert.equal(text(card, '.tanglelens-qa-question'), 'How does the fleet share one screen?');
    assert.equal(text(card, '.tanglelens-qa-answer'), 'The curated answer names the evidence.');
    assert.equal(text(card, '.tanglelens-badge'), 'Inferred');
    const link = card.querySelector('.tanglelens-citation-link');
    assert.equal(link.href, 'https://github.com/Jason-Vaughan/TangleClaw/issues/3433');
    assert.equal(root.querySelector('.is-spotlight').getAttribute('data-key'), 'open');
    const rendered = root.text + JSON.stringify(audience.stage.getState());
    ['UNAPPROVED DRAFT LEAK', 'OPERATOR NOTE LEAK', 'honeypot-secret', 'bot-field', '203.0.113.8', 'evil.example', '/dashboard', 'file://', 'secret=1'].forEach((leak) => {
      assert.equal(rendered.includes(leak), false, leak);
    });
    assert.match(CSS, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    presenter.stage.root.querySelector('.tanglelens-qr-bumper').dispatch('click');
    assert.ok(root.querySelector('.is-bumper'));
    assert.equal(root.querySelector('.is-corner'), null);
    presenter.stage.root.querySelector('.tanglelens-qr-hidden').dispatch('click');
    assert.equal(root.querySelector('.tanglelens-qr-url'), null);
    assert.equal(root.querySelector('.tanglelens-qr'), null);
    sender.postMessage({
      epoch: 0,
      revision: 4,
      lamport: 4,
      writerId: 'zzz',
      qaSpotlight: { status: 'pending_review', question: 'Still a draft', answer: 'Not approved', draftAnswerMarkdown: 'UNAPPROVED DRAFT LEAK' }
    });
    assert.equal(root.querySelector('.tanglelens-qa-card'), null);
    assert.equal(root.text.includes('Still a draft'), false);
    const rejected = [
      { status: 'dismissed', question: 'Dismissed leak' },
      { status: 'projected', question: 'Projected leak' },
      { question: 'Missing status leak' },
      { status: '', question: 'Blank status leak' }
    ];
    rejected.forEach((spotlight, index) => {
      const revision = 5 + index;
      sender.postMessage({
        epoch: 0,
        revision: revision,
        lamport: revision,
        writerId: 'zzz',
        qaSpotlight: Object.assign({ answer: 'Not approved' }, spotlight)
      });
      assert.equal(root.querySelector('.tanglelens-qa-card'), null, spotlight.question);
      assert.equal(root.text.includes(spotlight.question), false, spotlight.question);
    });
    presenter.stage.destroy();
    audience.stage.destroy();
  });

  it('keeps a newer approved card when an older relay acknowledgement arrives later', async () => {
    const posts = [];
    /**
     * @param {string} url
     */
    function RelaySource(url) {
      this.url = url;
      this.addEventListener = () => {};
      this.close = () => {};
    }
    /**
     * @param {number} revision
     * @param {object} spotlight
     * @returns {object}
     */
    function ack(revision, spotlight) {
      return {
        ok: true,
        json: () => Promise.resolve({
          authoritative: true,
          epoch: 0,
          revision: revision,
          state: {
            epoch: 0,
            revision: revision,
            lamport: revision,
            writerId: 'tanglelens-relay',
            sceneIndex: 0,
            qaSpotlight: spotlight
          }
        })
      };
    }
    const { stage } = mount(G, 'presenter', {
      pageUrl: 'https://example.test/app',
      eventSource: RelaySource,
      relayFetch(url, init) {
        if (!init || init.method !== 'POST') return Promise.resolve({ ok: false });
        let resolve;
        const pending = new Promise((done) => { resolve = done; });
        posts.push({ resolve: resolve, body: JSON.parse(init.body) });
        return pending;
      }
    });
    await stage.ready;
    stage.root.querySelector('.tanglelens-preset').dispatch('click');
    stage.root.querySelector('.tanglelens-qr-hidden').dispatch('click');
    stage.root.querySelector('.tanglelens-next').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(posts.length, 2);
    const wire = JSON.stringify(posts[0].body);
    assert.equal(wire.includes('Welcome the room'), false);
    assert.equal(posts[0].body.state.qaSession, null);
    assert.equal(wire.includes('/qa/'), false);
    assert.equal(wire.includes('/dashboard'), false);
    posts[1].resolve(ack(4, {
      status: 'approved',
      id: 'new',
      question: 'Newer question',
      answer: 'Newer answer'
    }));
    await new Promise((resolve) => setImmediate(resolve));
    posts[0].resolve(ack(1, {
      status: 'approved',
      id: 'old',
      question: 'Older question',
      answer: 'Older answer'
    }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stage.getState().revision, 4);
    assert.equal(text(stage.root, '.tanglelens-qa-question'), 'Newer question');
    assert.equal(stage.root.text.includes('Older question'), false);
    stage.destroy();
  });
});

describe('TangleLens presenter shows which metric is picked (#3893)', () => {
  const G = loadStage();
  /** @returns {object[]} The chart's rows, top to bottom, buttons or not. */
  const rowsOf = (root) => root.querySelector('.tanglelens-chart').childNodes.filter((row) => row.getAttribute('data-key') !== null);
  /** @returns {Array<string|null>} Each row's `aria-pressed`. */
  const pressed = (root) => rowsOf(root).map((row) => row.getAttribute('aria-pressed'));
  const click = (root, sel, index) => root.querySelectorAll(sel)[index || 0].dispatch('click');

  for (const [kind, scene, sel] of [['bar', 0, '.tanglelens-bar'], ['node', 1, '.tanglelens-node']]) {
    it(`marks one ${kind} at a time, at once, and keeps the focus on it`, () => {
      const { doc, stage } = mount(G, 'presenter');
      const root = stage.root;
      for (let i = 0; i < scene; i += 1) click(root, '.tanglelens-next');
      const rows = root.querySelectorAll(sel);
      const off = rows.map(() => 'false');
      const only = (index) => off.map((value, i) => (i === index ? 'true' : value));
      assert.ok(rows.length > 1);
      assert.deepEqual(pressed(root), off, 'nothing is picked at first');
      rows[1].focus();
      rows[1].dispatch('click');
      assert.deepEqual(pressed(root), only(1));
      assert.ok(root.querySelectorAll(sel)[1] === rows[1] && doc.activeElement === rows[1], 'the row is not drawn again');
      assert.equal(root.querySelector('.is-spotlight'), null, 'a pick alone lights nothing');
      rows[0].dispatch('click');
      assert.deepEqual(pressed(root), only(0));
      rows[0].dispatch('click');
      assert.deepEqual(pressed(root), only(0), 'picking it again keeps it');
      click(root, '.tanglelens-spotlight');
      assert.deepEqual(pressed(root), only(0), 'the mark is still there once the row is lit');
      click(root, '.tanglelens-reset');
      assert.deepEqual(pressed(root), off);
      stage.destroy();
    });
  }

  it('never marks a row in the audience window', () => {
    const hub = channelHub();
    const presenter = mount(G, 'presenter', { channelFactory: hub.factory }).stage;
    const audience = mount(G, 'audience', { channelFactory: hub.factory }).stage;
    click(presenter.root, '.tanglelens-bar', 1);
    click(presenter.root, '.tanglelens-spotlight');
    assert.ok(audience.root.querySelector('.is-spotlight'), 'the audience follows');
    assert.ok(rowsOf(audience.root).length > 1);
    assert.ok(pressed(audience.root).every((value) => value === null));
    assert.equal(JSON.stringify(presenter.getState().spotlight).includes('pressed'), false);
    presenter.destroy();
    audience.destroy();
  });

  it('does not take a pick along to another scene that has a metric of the same name', () => {
    const { stage } = mount(G, 'presenter');
    const root = stage.root;
    click(root, '.tanglelens-preset');
    const deck = G.tcTangleLensMeetupPreset();
    const itemsOf = (scene) => scene.chart.nodes || scene.chart.series;
    const having = deck.map((scene, i) => i).filter((i) => itemsOf(deck[i]).some((item) => item.key === 'review'));
    assert.equal(having.length, 2, 'the deck has the name twice');
    const [from, to] = having;
    click(root, '.tanglelens-thumb', from);
    rowsOf(root).find((row) => row.getAttribute('data-key') === 'review').dispatch('click');
    assert.ok(pressed(root).includes('true'));
    click(root, '.tanglelens-thumb', to);
    assert.equal(pressed(root).includes('true'), false, 'nothing is picked on the new chart');
    click(root, '.tanglelens-spotlight');
    assert.equal(root.querySelector('.is-spotlight').getAttribute('data-key'), String(itemsOf(deck[to])[0].key), 'so Spotlight lights the first metric');
    stage.destroy();
  });
});

describe('TangleLens relay polling keeps the presenter pick (#3863)', () => {
  const G = loadStage();
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  /**
   * A presenter that polls because it has no event stream. `relay.state` is what
   * the next poll returns. The demo's second scene, an architecture chart, is up.
   * @returns {Promise<{doc: object, root: object, stage: object, relay: object, poll: function(): Promise<void>, rows: function(): object[], spotlit: function(): string}>}
   */
  async function polling() {
    const relay = { state: null };
    const timers = [];
    const at = (epoch, revision, extra) => Object.assign({
      epoch: epoch, revision: revision, lamport: revision, writerId: 'tanglelens-relay', sceneIndex: 1
    }, extra);
    relay.at = at;
    relay.state = at(0, 3);
    const { doc, stage } = mount(G, 'presenter', {
      every(ms, fn) { timers.push(fn); return timers.length; },
      relayFetch(url, init) {
        if (init.method !== 'GET') return Promise.resolve({ ok: false });
        const body = JSON.parse(JSON.stringify({ authoritative: true, state: relay.state }));
        return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
      }
    });
    await stage.ready;
    const root = stage.root;
    return {
      doc, root, stage, relay,
      async poll() { timers[timers.length - 1](); await tick(); },
      rows: () => root.querySelectorAll('.tanglelens-node'),
      spotlit() {
        root.querySelector('.tanglelens-spotlight').dispatch('click');
        return root.querySelector('.is-spotlight').getAttribute('data-key');
      }
    };
  }

  it('a poll that returns the snapshot on screen redraws nothing and keeps focus and the pick', async () => {
    const p = await polling();
    const before = p.rows();
    const last = before[before.length - 1];
    assert.ok(before.length > 1, 'the last row is not the default pick');
    last.focus();
    last.dispatch('click');
    for (let i = 0; i < 3; i += 1) await p.poll();
    // Compare nodes as booleans: a failed assert.equal would print the whole linked tree.
    assert.ok(p.rows().every((row, i) => row === before[i]), 'the same row nodes are still mounted');
    assert.ok(p.doc.activeElement === last, 'focus stays on the picked row');
    assert.equal(last.getAttribute('aria-pressed'), 'true');
    assert.equal(p.stage.getState().revision, 3);
    assert.equal(p.spotlit(), last.getAttribute('data-key'));
    p.stage.destroy();
  });

  it('a newer snapshot redraws and keeps the pick while its metric is on the chart', async () => {
    const p = await polling();
    const last = p.rows()[p.rows().length - 1];
    last.dispatch('click');
    p.relay.state = p.relay.at(0, 4);
    await p.poll();
    assert.ok(p.rows()[p.rows().length - 1] !== last, 'a new clock redraws the chart');
    assert.equal(p.rows()[p.rows().length - 1].getAttribute('aria-pressed'), 'true', 'and the mark with it');
    assert.equal(p.spotlit(), last.getAttribute('data-key'));
    p.stage.destroy();
  });

  it('the pick clears when its metric or its chart leaves the scene', async () => {
    const scenes = G.tcTangleLensDemoScenes();
    const nodes = scenes[1].chart.nodes;
    const key = nodes[nodes.length - 1].key;
    const without = JSON.parse(JSON.stringify(scenes));
    without[1].chart.nodes.pop();
    const renamed = JSON.parse(JSON.stringify(scenes));
    renamed[1].chart.id = 'another-chart';
    for (const [why, changed] of [['metric gone', without], ['chart replaced', renamed]]) {
      const p = await polling();
      p.rows()[nodes.length - 1].dispatch('click');
      p.relay.state = p.relay.at(0, 4, { scenes: changed });
      await p.poll();
      p.relay.state = p.relay.at(0, 5, { scenes: scenes });
      await p.poll();
      assert.equal(p.rows()[nodes.length - 1].getAttribute('data-key'), String(key), why);
      assert.ok(p.rows().every((row) => row.getAttribute('aria-pressed') === 'false'), why + ': no row is marked');
      assert.equal(p.spotlit(), String(nodes[0].key), why + ': Spotlight falls back to the first metric');
      p.stage.destroy();
    }
  });

  it('an identical first read after a dropped stream still closes the generation to another epoch', async () => {
    let source = null;
    let onStage = null;
    const timers = [];
    const state = { epoch: 0, revision: 3, lamport: 3, writerId: 'tanglelens-relay', sceneIndex: 1 };
    let served = state;
    const { stage } = mount(G, 'presenter', {
      every(ms, fn) { timers.push(fn); return timers.length; },
      relayFetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ authoritative: true, state: served }) }),
      eventSource: function RelaySource() {
        source = this;
        this.addEventListener = (type, fn) => { onStage = fn; };
        this.close = () => {};
      }
    });
    await stage.ready;
    onStage({ data: JSON.stringify({ authoritative: true, state: state }) });
    source.onerror();
    const poll = timers[timers.length - 1];
    poll();
    await tick();
    served = Object.assign({}, state, { epoch: 2, revision: 1, lamport: 1, sceneIndex: 2 });
    poll();
    await tick();
    assert.equal(stage.getState().epoch, 0);
    assert.equal(stage.getState().sceneIndex, 1);
    stage.destroy();
  });
});

describe('TangleLens presenter answer box (#3896)', () => {
  const G = loadStage();
  const demo = G.tcTangleLensDemoScenes();
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  /**
   * A presenter window on a relay that answers as the server does: every publish
   * gets a new revision and the relay's own writer id, so the reply to a push is
   * a snapshot this window has not seen. The box turns CRLF into LF, like a real
   * textarea, and counts the times it is written.
   * @param {object} [start] - State already on the relay. Omitted means a fresh server.
   * @param {boolean} [stream] - Follow the event stream. Otherwise the window polls.
   * @param {Promise<void>} [slow] - The first read waits for this, and fails if it rejects.
   * @returns {Promise<object>}
   */
  async function presenter(start, stream, slow) {
    const relay = { state: null, revision: 0 };
    const frames = [];
    const timers = [];
    const body = () => JSON.parse(JSON.stringify({ authoritative: true, state: relay.state }));
    const publish = (state) => {
      relay.revision += 1;
      relay.state = Object.assign({}, state, { epoch: 0, revision: relay.revision, lamport: relay.revision, writerId: 'tanglelens-relay' });
      frames.forEach((fn) => fn({ data: JSON.stringify(body()) }));
    };
    if (start) publish(start);
    const { doc } = makeDocument();
    const create = doc.createElement;
    let writes = 0;
    doc.createElement = (tag) => {
      const node = create(tag);
      if (tag !== 'textarea') return node;
      let held = '';
      return Object.defineProperty(node, 'value', {
        get: () => held,
        set(next) { writes += 1; held = String(next).replace(/\r\n?/g, '\n'); }
      });
    };
    const stage = G.tcTangleLensCreateStage(doc, {
      mode: 'presenter',
      pageUrl: 'https://example.test/app',
      now: () => 0,
      every(ms, fn) { timers.push(fn); return timers.length; },
      cancel() {},
      eventSource: stream ? function RelaySource() { this.addEventListener = (type, fn) => frames.push(fn); this.close = () => {}; } : undefined,
      relayFetch(url, init) {
        if (init.method === 'POST') publish(JSON.parse(init.body).state);
        const reply = body();
        return Promise.resolve(init.method === 'GET' && slow).then(() => ({ ok: true, json: () => Promise.resolve(reply) }));
      }
    });
    if (!slow) await stage.ready;
    const box = stage.root.querySelector('.tanglelens-answer-input');
    const idle = async () => { if (!stream) timers[timers.length - 1](); await tick(); };
    return {
      doc, stage, relay, box, idle,
      writes: () => writes,
      async click(sel, n) { stage.root.querySelectorAll(sel)[n || 0].dispatch('click'); await tick(); },
      async elsewhere(change) { publish(Object.assign({}, relay.state, change)); await idle(); }
    };
  }

  it('opens and reopens with the answer of the scene on stage, and Push sends it at once', async () => {
    for (const [why, start, scene] of [['a fresh server', undefined, demo[0]], ['scene 2 on the relay', { scenes: demo, sceneIndex: 1 }, demo[1]]]) {
      const p = await presenter(start);
      assert.equal(p.box.value, scene.answer, why);
      await p.click('.tanglelens-push');
      assert.equal(p.relay.state.pushedAnswer.text, scene.answer, why);
      assert.equal(p.relay.state.pushedAnswer.sceneId, scene.id, why);
      p.stage.destroy();
    }
  });

  it('until the first relay read ends the box is empty, so Push cannot move the audience to another scene', async () => {
    const words = 'my own words';
    for (const [why, meanwhile, fails, wanted] of [
      ['it brings scene 3', () => {}, false, demo[2].answer],
      ['it fails', () => {}, true, demo[0].answer],
      ['text typed meanwhile', (p) => { p.box.value = words; }, false, words],
      ['text pushed meanwhile', (p) => { p.box.value = words; return p.click('.tanglelens-push'); }, false, words]
    ]) {
      let end;
      const slow = new Promise((resolve, reject) => { end = () => (fails ? reject(new Error('relay down')) : resolve()); });
      const p = await presenter({ scenes: demo, sceneIndex: 2 }, false, slow);
      const before = p.relay.revision;
      await p.click('.tanglelens-push');
      assert.equal(p.box.value, '', why);
      assert.equal(p.relay.revision, before, why);
      await meanwhile(p);
      end();
      await p.stage.ready;
      assert.equal(p.box.value, wanted, why);
      p.stage.destroy();
    }
  });

  it('the presenter\'s own scene switch or deck load always brings that scene\'s answer', async () => {
    const p = await presenter();
    p.box.value = 'typed';
    await p.click('.tanglelens-thumb', 1);
    assert.equal(p.box.value, demo[1].answer);
    await p.elsewhere({ sceneIndex: 2 });
    assert.equal(p.box.value, demo[2].answer, 'the switch left the box free to follow the stage');
    p.box.value = 'typed';
    await p.click('.tanglelens-preset');
    const meetup = G.tcTangleLensMeetupPreset();
    assert.equal(p.box.value, meetup[0].answer);
    await p.elsewhere({ sceneIndex: 3 });
    assert.equal(p.box.value, meetup[3].answer, 'the deck load left the box free to follow the stage');
    p.stage.destroy();
  });

  it('a poll that brings nothing new leaves the box, the pick and focus alone', async () => {
    const p = await presenter({ scenes: demo, sceneIndex: 1 });
    const untouched = p.writes();
    await p.idle();
    assert.equal(p.writes(), untouched, 'an untouched box is not written again');
    p.box.value = 'typed';
    p.box.focus();
    const rows = p.stage.root.querySelectorAll('.tanglelens-node');
    const last = rows[rows.length - 1];
    last.dispatch('click');
    const typed = p.writes();
    for (let i = 0; i < 3; i += 1) await p.idle();
    assert.equal(p.writes(), typed);
    assert.equal(p.box.value, 'typed');
    assert.ok(p.doc.activeElement === p.box, 'focus stays in the box');
    await p.click('.tanglelens-spotlight');
    assert.equal(p.stage.getState().spotlight.key, last.getAttribute('data-key'));
    p.stage.destroy();
  });

  it('a change elsewhere that keeps the scene never writes the box', async () => {
    const p = await presenter({ scenes: demo, sceneIndex: 1 });
    const quiet = async (key, why) => {
      const writes = p.writes();
      await p.elsewhere({ spotlight: { chartId: 'x', key: key } });
      assert.equal(p.stage.getState().spotlight.key, key, why);
      assert.equal(p.writes(), writes, why);
    };
    await quiet('one', 'an untouched box');
    p.box.value = 'my own words';
    await quiet('two', 'typed text');
    await p.click('.tanglelens-push');
    await quiet('three', 'pushed text');
    p.stage.destroy();
  });

  it('typed text stays when another window changes the scene, and an emptied box sends nothing', async () => {
    const p = await presenter({ scenes: demo, sceneIndex: 1 });
    p.box.value = 'my own words';
    await p.elsewhere({ sceneIndex: 2 });
    assert.equal(p.stage.getState().sceneIndex, 2);
    assert.equal(p.box.value, 'my own words');
    p.box.value = '';
    await p.elsewhere({ sceneIndex: 0 });
    assert.equal(p.box.value, '');
    const before = p.relay.revision;
    await p.click('.tanglelens-push');
    assert.equal(p.relay.revision, before);
    p.stage.destroy();
  });

  // The third scene repeats the second scene's answer, so only its id tells them apart.
  const deck = demo.map((scene, i) => (i === 2 ? Object.assign({}, scene, { answer: demo[1].answer }) : scene));
  [true, false].forEach((stream) => {
    const feed = stream ? 'stream' : 'polling';

    it(`pushed text stays through the relay's reply, so Push can send it again, until the scene changes (${feed})`, async () => {
      const p = await presenter({ scenes: deck, sceneIndex: 1 }, stream);
      // The push is trimmed. The line break at the end must not make the box look typed.
      p.box.value = 'my own words\n';
      for (let i = 0; i < 2; i += 1) {
        await p.click('.tanglelens-push');
        assert.equal(p.stage.getState().writerId, 'tanglelens-relay', 'the reply was adopted');
        assert.equal(p.relay.state.pushedAnswer.text, 'my own words');
        assert.equal(p.box.value, 'my own words\n');
      }
      await p.elsewhere({ sceneIndex: 2, pushedAnswer: null });
      assert.equal(p.box.value, deck[2].answer);
      p.stage.destroy();
    });

    it(`typed text stays through the relay's reply to Reset, until the scene changes (${feed})`, async () => {
      const p = await presenter({ scenes: deck, sceneIndex: 1 }, stream);
      p.box.value = 'my own words';
      await p.click('.tanglelens-reset');
      assert.equal(p.stage.getState().writerId, 'tanglelens-relay', 'the reply was adopted');
      assert.equal(p.box.value, 'my own words');
      await p.elsewhere({ sceneIndex: 2 });
      assert.equal(p.box.value, deck[2].answer);
      p.stage.destroy();
    });
  });

  it('a new prepared answer for the same scene reaches an untouched box, line breaks and all', async () => {
    const p = await presenter({ scenes: demo, sceneIndex: 1 });
    const edited = (answer) => ({ scenes: demo.map((scene, i) => (i === 1 ? Object.assign({}, scene, { answer: answer }) : scene)) });
    await p.elsewhere(edited('one\r\ntwo'));
    assert.equal(p.box.value, 'one\ntwo');
    await p.elsewhere(edited('three'));
    assert.equal(p.box.value, 'three', 'the box did not look typed after the line break changed');
    p.stage.destroy();
  });
});
