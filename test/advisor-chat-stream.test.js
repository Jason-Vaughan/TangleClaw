'use strict';

/*
 * #3470 — the reusable live chat stream in public/v6-shell.js
 * (`tcV6CreateChatStream`) and its bubble markup (`tcV6ChatStreamMarkup`),
 * which the Advisor (Morpheus) panel uses for native chat parity.
 *
 * Run against the REAL v6-shell.js in a vm, with the pane read and the send
 * injected. The stream reads with the session chat's own parser
 * (`extractLiveTurns`, exported as `tcV6ExtractLiveTurns`), so a parity test
 * below proves it adds no second parser: its turns are exactly the
 * parser's for the same pane.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

/** @returns {object} A fresh sandbox carrying every `tcV6*` global. */
function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

/**
 * A cross-realm value as a plain value of this realm (vm objects carry their
 * own prototypes, which `deepEqual` refuses).
 * @param {*} v
 * @returns {*}
 */
const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** A Claude pane: one exchange, then an idle composer. */
const PANE = [
  '> what changed this week?',
  '⏺ Three PRs merged: the Aider card, the wake fixes and the fleet packs.',
  '╭──────────────────────────────────╮',
  '│ >                                │',
  '╰──────────────────────────────────╯',
  '  ? for shortcuts'
];

/**
 * The same pane after the operator sent `text` and the Advisor answered.
 * @param {string} text
 * @param {string|null} reply
 * @returns {string[]}
 */
function paneAfter(text, reply) {
  return [
    '> what changed this week?',
    '⏺ Three PRs merged: the Aider card, the wake fixes and the fleet packs.',
    `> ${text}`,
    ...(reply ? [`⏺ ${reply}`] : []),
    '╭──────────────────────────────────╮',
    '│ >                                │',
    '╰──────────────────────────────────╯',
    '  ? for shortcuts'
  ];
}

/**
 * Timers a test drives by hand.
 * @returns {{setInterval: Function, clearInterval: Function, tick: Function, active: Function}}
 */
function manualTimers() {
  let fn = null;
  let id = 0;
  return {
    setInterval: (f) => { fn = f; id += 1; return id; },
    clearInterval: () => { fn = null; },
    tick: () => { if (fn) fn(); },
    active: () => fn !== null
  };
}

/**
 * A stream over a scripted pane.
 * @param {object} [o]
 * @returns {{G: object, stream: object, views: object[], pane: {lines: (string[]|null)}, sent: string[], timers: object}}
 */
function makeStream(o = {}) {
  const G = loadV6Shell();
  const pane = { lines: o.lines === undefined ? PANE : o.lines };
  const views = [];
  const sent = [];
  const timers = manualTimers();
  const stream = G.tcV6CreateChatStream({
    peek: async () => (pane.lines ? { lines: pane.lines.slice(), engine: 'claude' } : (o.peekError ? { error: o.peekError } : null)),
    send: async (text) => { sent.push(text); return o.sendResult || { ok: true }; },
    onUpdate: (v) => views.push(plain(v)),
    timers,
    active: o.active
  });
  return { G, stream, views, pane, sent, timers };
}

describe('tcV6CreateChatStream — reads with the session chat\'s own parser (#3470)', () => {
  it('PARITY: its turns, question and activity are exactly extractLiveTurns\' for the same pane', async () => {
    const { G, stream } = makeStream();
    const view = plain(await stream.poll());
    const parsed = plain(G.tcV6ExtractLiveTurns(PANE, 'claude', []));
    assert.deepEqual(view.turns, parsed.turns);
    assert.equal(view.question, parsed.question);
    assert.equal(view.activity, parsed.activity);
    assert.deepEqual(view.turns, [
      { role: 'user', text: 'what changed this week?' },
      { role: 'assistant', text: 'Three PRs merged: the Aider card, the wake fixes and the fleet packs.' }
    ]);
  });

  it('PARITY: the same holds for every pane fixture the session chat\'s parser is tested on', async () => {
    const panes = {
      codex: ['› run the tests', '• Ran npm test', '  └ 12 passing', 'All 12 tests pass.', '› '],
      claude: ['> ship it', '⏺ Done.', '│ >   │']
    };
    for (const [engine, lines] of Object.entries(panes)) {
      const G = loadV6Shell();
      const stream = G.tcV6CreateChatStream({
        peek: async () => ({ lines, engine }), send: async () => ({ ok: true }), onUpdate: () => {}, timers: manualTimers()
      });
      const view = plain(await stream.poll());
      assert.deepEqual(view.turns, plain(G.tcV6ExtractLiveTurns(lines, engine, [])).turns, engine);
    }
  });
});

describe('tcV6CreateChatStream — diff: only a changed view is published', () => {
  it('two identical reads publish once; a changed pane publishes again', async () => {
    const { stream, views, pane } = makeStream();
    await stream.poll();
    await stream.poll();
    assert.equal(views.length, 1);
    pane.lines = paneAfter('and today?', 'Nothing yet today.');
    await stream.poll();
    assert.equal(views.length, 2);
    assert.equal(views[1].turns.at(-1).text, 'Nothing yet today.');
  });

  it('start reads at once and then on every tick; stop ends the ticks', async () => {
    const { stream, timers, pane, views } = makeStream();
    stream.start();
    await stream.settled();
    assert.equal(views.length, 1);
    pane.lines = paneAfter('x', 'y');
    timers.tick();
    await stream.settled();
    assert.equal(views.length, 2);
    stream.stop();
    assert.equal(timers.active(), false);
  });

  it('stops polling by itself once active() says the chat is off screen, without reading the pane', async () => {
    let open = true;
    let reads = 0;
    const G = loadV6Shell();
    const timers = manualTimers();
    const stream = G.tcV6CreateChatStream({
      peek: async () => { reads += 1; return { lines: PANE, engine: 'claude' }; },
      send: async () => ({ ok: true }), onUpdate: () => {}, timers, active: () => open
    });
    stream.start();
    await stream.settled();
    open = false;
    timers.tick();
    assert.equal(reads, 1, 'the closed tick reads nothing');
    assert.equal(timers.active(), false, 'and polling has stopped');
    open = true;
    stream.start();
    await stream.settled();
    assert.equal(reads, 2, 'starting again resumes');
  });
});

describe('tcV6CreateChatStream — send and settle', () => {
  it('a sent message shows as pending at once, through the one sender, and leaves once the pane echoes it', async () => {
    const { stream, views, pane, sent } = makeStream();
    await stream.poll();
    const sending = stream.send('  any blockers?  ');
    assert.deepEqual(views.at(-1).pending, ['any blockers?'], 'pending before the send resolves');
    assert.equal(views.at(-1).busy, true);
    await sending;
    assert.deepEqual(sent, ['any blockers?']);
    pane.lines = paneAfter('any blockers?', null);
    await stream.poll();
    assert.deepEqual(views.at(-1).pending, [], 'the pane echo replaces the pending bubble');
    assert.equal(views.at(-1).turns.filter((t) => t.role === 'user' && t.text === 'any blockers?').length, 1,
      'the message appears once, never twice');
  });

  it('stays Working after a send until a new reply arrives (the session chat\'s settle rule)', async () => {
    const { stream, views, pane } = makeStream();
    await stream.poll();
    pane.lines = paneAfter('status?', null);
    await stream.send('status?');
    assert.equal(views.at(-1).activity, 'Working');
    await stream.poll();
    assert.equal(stream.view().activity, 'Working', 'no reply yet, still settling');
    pane.lines = paneAfter('status?', 'All green.');
    await stream.poll();
    assert.equal(stream.view().activity, null, 'a new reply settles it');
    assert.equal(stream.view().busy, false);
  });

  it('never sticks: with no reply and no activity, settling ends after AWAIT_REPLY_POLLS reads', async () => {
    const { stream, pane } = makeStream();
    await stream.poll();
    pane.lines = paneAfter('ping', null);
    await stream.send('ping');
    const seen = [];
    for (let i = 0; i < 5; i++) seen.push((await stream.poll()).activity);
    assert.ok(seen.includes(null), `settling must end, saw ${JSON.stringify(seen)}`);
    assert.equal(seen.at(-1), null);
  });

  it('a failed send drops the pending bubble, reports the error, and says so to the caller', async () => {
    const { stream, views } = makeStream({ sendResult: { ok: false, error: 'The Advisor is not running' } });
    await stream.poll();
    const result = plain(await stream.send('hello'));
    assert.deepEqual(result, { ok: false, error: 'The Advisor is not running' });
    assert.deepEqual(views.at(-1).pending, []);
    assert.equal(views.at(-1).error, 'The Advisor is not running');
    assert.equal(views.at(-1).busy, false);
  });

  it('an empty message is not sent', async () => {
    const { stream, sent } = makeStream();
    assert.deepEqual(plain(await stream.send('   ')), { ok: false, error: 'Nothing to send' });
    assert.deepEqual(sent, []);
  });

  it('a failed read keeps the last turns and reports why', async () => {
    const { stream, pane } = makeStream({ peekError: 'The Advisor is not running' });
    await stream.poll();
    pane.lines = null;
    const view = plain(await stream.poll());
    assert.equal(view.error, 'The Advisor is not running');
    assert.equal(view.turns.length, 2, 'what was already shown stays');
  });
});

describe('tcV6ChatStreamMarkup — the session chat\'s own bubbles (#3470)', () => {
  it('draws turns with the live-turn markup, then pending messages, then the busy note', () => {
    const G = loadV6Shell();
    const html = G.tcV6ChatStreamMarkup({
      turns: [{ role: 'user', text: 'q' }, { role: 'assistant', text: 'a' }],
      pending: ['next?'], busy: true, activity: 'Working', error: null
    }, 'Advisor');
    assert.equal(html.indexOf(G.tcV6ChatStreamMarkup({ turns: [{ role: 'user', text: 'q' }, { role: 'assistant', text: 'a' }] }, 'Advisor')), 0,
      'the turns are drawn first, exactly as the stream alone draws them');
    assert.match(html, /<li class="v6-conversation-event is-assistant is-live">.*\(Advisor\).*>a<\/span><\/li>/);
    assert.match(html, /is-user is-pending.*next\?.*Sending…/);
    assert.match(html, /is-activity" aria-live="polite"><span class="v6-conversation-content">Working…</);
  });

  it('escapes agent and operator text, and shows an error as an alert', () => {
    const G = loadV6Shell();
    const html = G.tcV6ChatStreamMarkup({
      turns: [{ role: 'assistant', text: '<img src=x onerror=alert(1)>' }],
      pending: ['<b>hi</b>'], error: '<script>'
    }, 'Advisor');
    assert.doesNotMatch(html, /<img|<b>|<script>/);
    assert.match(html, /role="alert"><span class="v6-conversation-content">&lt;script&gt;/);
  });

  it('draws nothing extra for an idle view', () => {
    const G = loadV6Shell();
    assert.equal(G.tcV6ChatStreamMarkup({ turns: [], pending: [], busy: false, activity: null, error: null }, 'Advisor'), '');
  });
});
