'use strict';

/**
 * `public/v6-live-source.js` (#3547): folding a peek's `source` into the
 * chat's live model — the rendered screen's rows for the gate, the
 * transcript's turns for the reply — with the provenance named either way,
 * and the two one-line hooks in `public/v6-shell.js` that call it. Small
 * tier: pure logic over plain objects.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const { tcV6LiveSource, _sameMessage, _transcriptQuestions } = require('../public/v6-live-source');

const SHELL_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');
const SOURCE_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-live-source.js'), 'utf8');
const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

/**
 * The real shell and, when asked, the real merge module in one sandbox, as
 * the page loads them (`public/index.html` has both script tags), so the
 * shell's `typeof tcV6LiveSource === 'function'` hook finds the module the
 * way a browser would.
 * @param {{withSource?: boolean}} [opts]
 * @returns {object} The sandbox, whose globals are the modules' exports.
 */
function loadShell(opts = {}) {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SHELL_SRC, sandbox);
  if (opts.withSource) vm.runInContext(SOURCE_SRC, sandbox);
  return sandbox;
}

/** Let un-awaited promises settle. */
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

/**
 * A chat mounted on one live project through the real live controller, its
 * deep peek answering `peek`, as `test/v6-shell-decisions.test.js` mounts one.
 * @param {object} peek - The peek body.
 * @param {{withSource?: boolean}} [opts]
 * @returns {Promise<{root: object, doc: object, live: object}>}
 */
async function mountChat(peek, opts = {}) {
  const G = loadShell(opts);
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  const win = { location: { hash: '#/projects/12' }, addEventListener() {}, removeEventListener() {} };
  const map = {
    '/api/projects': { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: { active: true } }] },
    '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 900, idle: false },
    '/api/v6/projects/12/sessions/900/conversation/events': { events: [] },
    '/api/v6/projects/12/sessions/900/attestations': { attestations: [] },
    '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': peek,
    '/api/sessions/TC-Lane-PM/medusa/status': { enabled: false },
    '/api/sessions/TC-Lane-PM/decisions': { requests: [] }
  };
  const api = async (url) => (url in map ? map[url] : null);
  const pending = [];
  let shell = null;
  const live = G.tcV6CreateLiveController({
    getShell: () => shell, api, apiMutate: async () => ({ ok: true }),
    setInterval: () => 0, clearInterval() {}
  });
  shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)), onNotice() {} });
  pending.push(live.handleRoute(shell.getRoute()));
  while (pending.length) await pending.shift();
  await flush();
  return { root, doc, live };
}

/** A live model as `extractLiveTurns` leaves it, with the raw tail set. */
const live = (over = {}) => ({
  turns: [{ role: 'user', text: 'fix the redirect loop', recorded: true }, { role: 'assistant', text: 'Looking at lib/auth.js…' }],
  question: null, questions: [], activity: 'Working', switchboard: [],
  rawLines: ['### How Do You Want to Proceed?', '', '❯ ', '──────', '  ? for shortcuts'],
  ...over
});

describe('v6-live-source (#3547) — without a source nothing changes but the provenance', () => {
  it('names the pane as the source of both halves and leaves turns and rawLines as parsed', () => {
    const before = live();
    const out = tcV6LiveSource(before, { lines: [] });
    assert.equal(out, before);
    assert.equal(out.provenance, 'pane');
    assert.equal(out.gateProvenance, 'pane-tail');
    assert.equal(out.sourceReason, 'no-source');
    assert.equal(out.turns.length, 2);
    assert.equal(out.rawLines.length, 5);
    assert.equal(tcV6LiveSource(live(), null).sourceReason, 'no-source');
  });

  it('a null live model gets an empty one back rather than a throw', () => {
    const out = tcV6LiveSource(null, { source: { provenance: 'pane', reason: 'no-transcript', screen: null } });
    assert.deepEqual(out.turns, []);
    assert.equal(out.sourceReason, 'no-transcript');
  });
});

describe('v6-live-source (#3547) — the rendered screen owns the gate rows', () => {
  it('at the composer the gate readers get no rows at all', () => {
    const out = tcV6LiveSource(live(), { source: { provenance: 'pane', reason: 'no-transcript', screen: { provenance: 'rendered-screen', atComposer: true, rows: [], gate: null } } });
    assert.deepEqual(out.rawLines, []);
    assert.equal(out.gateProvenance, 'rendered-screen');
    assert.deepEqual(out.screen, { atComposer: true, gate: null });
    assert.equal(out.provenance, 'pane');
    assert.equal(out.sourceReason, 'no-transcript');
  });

  it('a dialog on screen hands exactly its rows down, so the shell\'s own classifier reads the same gate', () => {
    const rows = ['  Do you want to proceed?', '❯ 1. Yes', '  2. No'];
    const out = tcV6LiveSource(live(), { source: { provenance: 'pane', reason: 'no-transcript', screen: { provenance: 'rendered-screen', atComposer: false, rows, gate: { kind: 'permission', text: 'Do you want to proceed?' } } } });
    assert.deepEqual(out.rawLines, rows);
    assert.equal(out.screen.gate.kind, 'permission');
  });

  it('no screen reading keeps the pane tail and says so', () => {
    const out = tcV6LiveSource(live(), { source: { provenance: 'pane', reason: 'no-transcript', screen: null, screenReason: 'pane-unreadable' } });
    assert.equal(out.rawLines.length, 5);
    assert.equal(out.gateProvenance, 'pane-tail');
    const wrongKind = tcV6LiveSource(live(), { source: { provenance: 'pane', reason: 'x', screen: { provenance: 'something-else', rows: [] } } });
    assert.equal(wrongKind.gateProvenance, 'pane-tail');
  });
});

describe('v6-live-source (#3547) — the transcript owns the reply', () => {
  const source = (over = {}) => ({
    provenance: 'transcript', harness: 'claude', reason: null,
    userText: 'fix the redirect loop',
    turns: [{ role: 'assistant', text: 'Found it in lib/auth.js.', timestamp: '2026-06-17T10:01:00Z' }, { role: 'assistant', text: 'Patched.\n- Shall I push?', timestamp: null }],
    screen: null,
    ...over
  });

  it('replaces the pane\'s turns after the operator\'s last message with the transcript\'s complete turns', () => {
    const out = tcV6LiveSource(live(), { source: source() });
    assert.equal(out.provenance, 'transcript');
    assert.equal(out.transcriptHarness, 'claude');
    assert.equal(out.sourceReason, null);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the redirect loop', recorded: true },
      { role: 'assistant', text: 'Found it in lib/auth.js.', provenance: 'transcript', timestamp: '2026-06-17T10:01:00Z' },
      { role: 'assistant', text: 'Patched.\n- Shall I push?', provenance: 'transcript', timestamp: null }
    ]);
    assert.deepEqual(out.questions, ['Shall I push?']);
    assert.equal(out.question, 'Shall I push?');
    assert.equal(out.activity, 'Working', 'the pane\'s own chrome is untouched');
  });

  it('with no user turn in the pane the transcript\'s turns are the whole view', () => {
    const out = tcV6LiveSource(live({ turns: [{ role: 'assistant', text: 'partial…' }] }), { source: source() });
    assert.deepEqual(out.turns.map((t) => t.text), ['Found it in lib/auth.js.', 'Patched.\n- Shall I push?']);
  });

  it('a transcript still behind the pane (its last user text is not the pane\'s) keeps the pane\'s parse', () => {
    const out = tcV6LiveSource(live(), { source: source({ userText: 'an earlier question' }) });
    assert.equal(out.provenance, 'pane');
    assert.equal(out.sourceReason, 'transcript-behind');
    assert.deepEqual(out.turns.map((t) => t.text), ['fix the redirect loop', 'Looking at lib/auth.js…']);
    assert.deepEqual(out.questions, []);
  });

  it('a user text the record cut short, or the pane wrapped, still agrees', () => {
    const long = live({ turns: [{ role: 'user', text: 'please fix the redirect loop in the auth guard clause and add a test', recorded: true }] });
    const out = tcV6LiveSource(long, { source: source({ userText: 'please fix the redirect loop in the auth guard' }) });
    assert.equal(out.provenance, 'transcript');
    assert.equal(_sameMessage('abc', 'abd'), false);
    assert.equal(_sameMessage('', 'x'), false);
    assert.equal(_sameMessage('the  same   words', 'the same words'), true);
  });

  it('no complete reply yet keeps the pane\'s parse and says so', () => {
    const out = tcV6LiveSource(live(), { source: source({ turns: [] }) });
    assert.equal(out.provenance, 'pane');
    assert.equal(out.sourceReason, 'no-complete-reply');
    const blank = tcV6LiveSource(live(), { source: source({ turns: [{ role: 'assistant', text: '  ' }, { role: 'user', text: 'x' }] }) });
    assert.equal(blank.sourceReason, 'no-complete-reply');
  });

  it('a pane source carries its reason through', () => {
    const out = tcV6LiveSource(live(), { source: { provenance: 'pane', reason: 'unsupported-harness', screen: null } });
    assert.equal(out.sourceReason, 'unsupported-harness');
    assert.equal(tcV6LiveSource(live(), { source: { provenance: 'pane', screen: null } }).sourceReason, 'pane');
  });

  it('_transcriptQuestions: every line ending in ?, list markers stripped, no repeats', () => {
    assert.deepEqual(_transcriptQuestions([{ text: '1. Ship it?\n- Or wait?\nDone.\n• Or wait?' }, { text: 'Anything else?' }]), ['Ship it?', 'Or wait?', 'Anything else?']);
    assert.deepEqual(_transcriptQuestions([]), []);
  });
});

describe('v6-live-source (#3547) — the shell runs the merge', () => {
  // A pane whose scrollback ends in a reply QUOTING a permission dialog
  // (#3546's false positive: the shell's own tail reader classifies the
  // quoted rows as a live gate), under a reply the pane cut short, and a
  // server source that has the complete reply and the screen at the composer.
  const PEEK = {
    lines: ['❯ fix the redirect loop', '', '⏺ Looking at lib/auth.js…', '  Claude Code asked:', '   Do you want to proceed?', '   ❯ 1. Yes', '     2. No', '', '❯ '],
    composer: { state: 'empty', text: '' },
    source: {
      provenance: 'transcript', harness: 'claude', reason: null, userText: 'fix the redirect loop',
      turns: [{ role: 'assistant', text: 'Patched lib/auth.js: the guard clause looped on a trailing slash.', timestamp: '2026-06-17T10:01:00Z' }],
      screen: { provenance: 'rendered-screen', atComposer: true, rows: [], gate: null }, screenReason: null
    }
  };
  /** The live-turns list's own markup out of the mounted page. */
  const liveTurns = (html) => {
    const m = /<ol id="v6ChatLive"[^>]*>([\s\S]*?)<\/ol>/.exec(html);
    assert.ok(m, 'the live turns list is rendered');
    return m[1];
  };

  it('with the module loaded, the chat shows the transcript\'s complete reply and raises no CLI gate card', async () => {
    const m = await mountChat(PEEK, { withSource: true });
    const html = m.root.innerHTML;
    assert.match(liveTurns(html), /Patched lib\/auth\.js: the guard clause looped on a trailing slash\./);
    assert.doesNotMatch(liveTurns(html), /Looking at lib\/auth\.js…/, 'the pane\'s cut-short reply gives way to the transcript\'s');
    assert.doesNotMatch(html, /v6-chat-gate-card/, 'no gate card: the screen is at the composer');
    assert.match(html, /Looking at lib\/auth\.js…/, 'the raw pane stays in Under the Hood as captured');
  });

  it('without the module (an older page), the same peek renders as the pane parse always did, quoted dialog card included', async () => {
    const m = await mountChat(PEEK, { withSource: false });
    const html = m.root.innerHTML;
    assert.match(liveTurns(html), /Looking at lib\/auth\.js…/);
    assert.doesNotMatch(html, /Patched lib\/auth\.js/);
    assert.match(html, /v6-chat-gate-card/, 'the tail reader alone still takes the quoted dialog for a live gate: the behaviour this car removes');
  });

  it('the page loads the module after the shell, and the deep peek keeps the one flag that carries the source', () => {
    const shellAt = PAGE.indexOf('<script src="/v6-shell.js"></script>');
    const sourceAt = PAGE.indexOf('<script src="/v6-live-source.js"></script>');
    assert.ok(shellAt !== -1 && sourceAt > shellAt);
    const G = loadShell({ withSource: true });
    assert.equal(typeof G.tcV6LiveSource, 'function');
  });
});
