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

describe('tcV6CreateChatStream — one pending send per echo, never an older identical line (#3470, R-Gate)', () => {
  /** The composer box that closes every pane below. */
  const COMPOSER = ['╭──────────────────────────────────╮', '│ >                                │', '╰──────────────────────────────────╯'];

  /**
   * A pane of exchanges: each `[prompt, reply|null]` in order.
   * @param {Array<[string, (string|null)]>} exchanges
   * @returns {string[]}
   */
  function paneOf(exchanges) {
    const lines = [];
    for (const [prompt, reply] of exchanges) {
      lines.push(`> ${prompt}`);
      if (reply) lines.push(`⏺ ${reply}`);
    }
    return lines.concat(COMPOSER);
  }

  it('REGRESSION: an identical prompt already in the scrollback does not clear a new send before its own echo', async () => {
    const { stream, pane } = makeStream({ lines: paneOf([['status?', 'All green.']]) });
    await stream.poll();
    await stream.send('status?');
    assert.deepEqual(plain(stream.view()).pending, ['status?'], 'still pending: the old "status?" is history, not this echo');
    pane.lines = paneOf([['status?', 'All green.'], ['status?', null]]);
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, [], 'its own echo clears it');
  });

  it('REGRESSION: sequential identical sends each wait for their own echo', async () => {
    const { stream, pane } = makeStream({ lines: paneOf([['ok', 'Noted.']]) });
    await stream.poll();
    await stream.send('ok');
    pane.lines = paneOf([['ok', 'Noted.'], ['ok', 'Noted again.']]);
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, []);
    await stream.send('ok');
    assert.deepEqual(plain(stream.view()).pending, ['ok'], 'the second send is not cleared by the first one\'s echo');
    pane.lines = paneOf([['ok', 'Noted.'], ['ok', 'Noted again.'], ['ok', null]]);
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, []);
  });

  it('REGRESSION: identical sends pending at the same time clear one per echo, against prior identical scrollback', async () => {
    const G = loadV6Shell();
    const pane = { lines: paneOf([['retry', 'Retried.']]) };
    const releases = [];
    const stream = G.tcV6CreateChatStream({
      peek: async () => ({ lines: pane.lines.slice(), engine: 'claude' }),
      // Both sends stay in flight until released, so both are pending at once.
      send: () => new Promise((r) => releases.push(() => r({ ok: true }))),
      onUpdate: () => {},
      timers: manualTimers()
    });
    await stream.poll();
    const a = stream.send('retry');
    const b = stream.send('retry');
    assert.deepEqual(plain(stream.view()).pending, ['retry', 'retry']);
    pane.lines = paneOf([['retry', 'Retried.'], ['retry', null]]);
    releases.forEach((go) => go());
    await Promise.all([a, b]);
    assert.deepEqual(plain(stream.view()).pending, ['retry'], 'one echo clears exactly one of the two');
    pane.lines = paneOf([['retry', 'Retried.'], ['retry', null], ['retry', null]]);
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, [], 'the second echo clears the second');
  });

  it('an older identical line scrolling out of the read neither strands a send nor clears it early', async () => {
    const { stream, pane } = makeStream({ lines: paneOf([['go', 'Went.'], ['go', 'Went again.']]) });
    await stream.poll();
    await stream.send('go');
    // The oldest "go" scrolls out with no echo yet: still pending.
    pane.lines = paneOf([['go', 'Went again.']]);
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, ['go'], 'losing history is not an echo');
    // Now the echo arrives while the window still lacks the oldest line.
    pane.lines = paneOf([['go', 'Went again.'], ['go', null]]);
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, [], 'the echo still clears it');
  });

  it('REGRESSION (R-Gate 2): an old identical turn scrolling out in the SAME read the echo arrives still clears the send', async () => {
    const { stream, pane } = makeStream({ lines: paneOf([['status?', 'All green.'], ['status?', 'Still green.']]) });
    await stream.poll();
    await stream.send('status?');
    // One read: the oldest exchange scrolls out AND the new echo appears.
    // The count of "status?" turns is unchanged (2), but the echo is new.
    pane.lines = paneOf([['status?', 'Still green.'], ['status?', null]]);
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, [], 'cleared by the newly appended echo');
  });

  it('REGRESSION (R-Gate 2): two identical pending sends against a contraction-plus-echoes read clear one per echo', async () => {
    const G = loadV6Shell();
    const pane = { lines: paneOf([['retry', 'Retried.'], ['retry', 'Retried again.']]) };
    const releases = [];
    const stream = G.tcV6CreateChatStream({
      peek: async () => ({ lines: pane.lines.slice(), engine: 'claude' }),
      send: () => new Promise((r) => releases.push(() => r({ ok: true }))),
      onUpdate: () => {},
      timers: manualTimers()
    });
    await stream.poll();
    const a = stream.send('retry');
    const b = stream.send('retry');
    // The oldest exchange scrolls out in the same read as ONE echo.
    pane.lines = paneOf([['retry', 'Retried again.'], ['retry', null]]);
    releases.forEach((go) => go());
    await Promise.all([a, b]);
    assert.deepEqual(plain(stream.view()).pending, ['retry'], 'one echo clears exactly one');
    // Another scroll-out in the same read as the second echo.
    pane.lines = paneOf([['retry', null], ['retry', null]]);
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, [], 'the second echo clears the second');
  });

  it('a reply still streaming across reads is the same turn, not a new one', async () => {
    const { stream, pane } = makeStream({ lines: ['> go', '⏺ Work', ...COMPOSER] });
    await stream.poll();
    await stream.send('go');
    assert.deepEqual(plain(stream.view()).pending, ['go'], 'the "go" already shown is not this echo');
    pane.lines = ['> go', '⏺ Working on it', '> go', ...COMPOSER];
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, [], 'the grown reply lines up, so only the new "go" is appended');
  });

  it('a failed send among identical pending sends removes one, and the rest still wait for their echoes', async () => {
    const G = loadV6Shell();
    const pane = { lines: paneOf([]) };
    let call = 0;
    const stream = G.tcV6CreateChatStream({
      peek: async () => ({ lines: pane.lines.slice(), engine: 'claude' }),
      send: async () => (++call === 1 ? { ok: false, error: 'busy' } : { ok: true }),
      onUpdate: () => {},
      timers: manualTimers()
    });
    await stream.poll();
    await stream.send('again');
    assert.deepEqual(plain(stream.view()).pending, [], 'the failed one is gone');
    await stream.send('again');
    assert.deepEqual(plain(stream.view()).pending, ['again']);
    pane.lines = paneOf([['again', null]]);
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, []);
  });
});

describe('tcV6CreateChatStream — an older read answering late never moves the baseline back (#3470, R-Gate 4)', () => {
  it('REGRESSION: held peeks answered out of order — one echo clears exactly one of two identical pending sends', async () => {
    const G = loadV6Shell();
    const held = [];
    const stream = G.tcV6CreateChatStream({
      peek: () => new Promise((r) => held.push(r)),
      send: async () => ({ ok: true }),
      onUpdate: () => {},
      timers: manualTimers()
    });
    const box = ['╭──────────────────────────────────╮', '│ >                                │', '╰──────────────────────────────────╯'];
    const before = { lines: ['> hello', '⏺ Hi.', ...box], engine: 'claude' };
    const oneEcho = { lines: ['> hello', '⏺ Hi.', '> again', ...box], engine: 'claude' };
    const tick = () => new Promise((r) => setImmediate(r));

    const p0 = stream.poll();
    held[0](before);
    await p0;
    const sA = stream.send('again'); // its own read is held[1]
    await tick();
    const sB = stream.send('again'); // its own read is held[2]
    await tick();
    assert.equal(held.length, 3);
    assert.deepEqual(plain(stream.view()).pending, ['again', 'again']);
    held[2](oneEcho);              // the NEWER read answers first: one echo
    await sB;
    assert.deepEqual(plain(stream.view()).pending, ['again'], 'one echo clears one');
    held[1](before);               // the OLDER read answers late, from before the echo
    await sA;
    const p3 = stream.poll();      // a later read still showing that one echo
    held[3](oneEcho);
    await p3;
    assert.deepEqual(plain(stream.view()).pending, ['again'],
      'the late stale answer was discarded, so the same echo is not counted twice');
  });
});

// A real fresh Advisor pane (Claude Code 2.1.283), captured on the scratch
// stack with the account's usage notice showing: right-aligned, directly
// above the composer box. Only the scratch home path is normalised.
const FRESH_PANE_WITH_NOTICE = [
  "",
  " ▐▛███▛█   Claude Code v2.1.283",
  "▝▜██████▀  Opus 5.5 · Claude Max",
  " ▝▝   ▝▝   /tmp/tc-scratch-home/advisor-sandbox",
  "",
  "",
  "                                                                                                                               You've used 89% of your weekly limit · resets 5am (America/Los_Angeles)",
  "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
  "❯ Try \"create a util logging.py that...\"",
  "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
  "  advisor-sandbox | Opus 5.5",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 4 agents"
];

describe('Claude Code\'s usage notice and status bar are chrome only where it draws them (#3470, real-Advisor check)', () => {
  it('REGRESSION: a fresh pane with the usage notice above the composer shows no turns', () => {
    const G = loadV6Shell();
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns(FRESH_PANE_WITH_NOTICE, 'claude', [])).turns, []);
  });

  it('the notice with its reset time, and the status bar with "| 96% left", go after an exchange', () => {
    const G = loadV6Shell();
    const pane = ['❯ Reply with exactly the single word: ping', '⏺ ping', '✻ Sautéed for 1s · done 4:55 AM',
      "                                    You've used 89% of your weekly limit · resets 5am (America/Los_Angeles)",
      '────────────────', '❯ ', '────────────────',
      '  advisor-sandbox | Opus 5.5 | 96% left', '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 4 agents'];
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns(pane, 'claude', [])).turns, [
      { role: 'user', text: 'Reply with exactly the single word: ping' },
      { role: 'assistant', text: 'ping' }
    ]);
  });

  it('a composer holding a draft is still the composer: its footer goes', () => {
    const G = loadV6Shell();
    const pane = ['⏺ Done.', '────────', '❯ half-typed draft', '────────', '  advisor-sandbox | Opus 5.5 | 96% left', '  ⏵⏵ auto mode on'];
    const turns = plain(G.tcV6ExtractLiveTurns(pane, 'claude', [])).turns;
    assert.ok(!turns.some((t) => /96% left|auto mode on/.test(t.text)), JSON.stringify(turns));
  });

  it('REGRESSION: the same words in a reply stay — the notice text, and a "| Model | NN% left" line', () => {
    const G = loadV6Shell();
    const pane = ['❯ what does the notice say?', "⏺ It says: You've used 89% of your weekly limit", 'and the bar reads:',
      'advisor-sandbox | Opus 5.5 | 96% left', 'That is all.', '────────', '❯ ', '────────'];
    const text = plain(G.tcV6ExtractLiveTurns(pane, 'claude', [])).turns.at(-1).text;
    assert.match(text, /You've used 89% of your weekly limit/);
    assert.match(text, /advisor-sandbox \| Opus 5\.5 \| 96% left/);
    const bare = ['❯ paste the notice', "⏺ You've used 89% of your weekly limit", '────────', '❯ ', '────────'];
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns(bare, 'claude', [])).turns.at(-1),
      { role: 'assistant', text: "You've used 89% of your weekly limit" },
      'a reply line is not the notice: the notice sits alone directly above the composer box');
    const continued = ['❯ paste the notice', '⏺ Here it is:', "  You've used 89% of your weekly limit", '────────', '❯ ', '────────'];
    assert.match(plain(G.tcV6ExtractLiveTurns(continued, 'claude', [])).turns.at(-1).text, /You've used 89% of your weekly limit$/,
      'a reply\'s own continuation line right above the box is kept: the notice is right-aligned');
  });
});

describe('tcV6CreateChatStream — never reconciles a send without a measured boundary (#3470, R-Gate 5)', () => {
  const box = ['╭──────────────────────────────────╮', '│ >                                │', '╰──────────────────────────────────╯'];

  it('REGRESSION: the pre-send read fails — the send is refused before posting, and the text is not lost', async () => {
    const G = loadV6Shell();
    let posted = 0;
    const stream = G.tcV6CreateChatStream({
      peek: async () => null,
      send: async () => { posted += 1; return { ok: true }; },
      onUpdate: () => {},
      timers: manualTimers()
    });
    const result = plain(await stream.send('status?'));
    assert.equal(result.ok, false);
    assert.match(result.error, /could not be read/);
    assert.equal(posted, 0, 'nothing is posted without a boundary to measure the echo against');
    assert.deepEqual(plain(stream.view()).pending, []);
  });

  it('REGRESSION: failed baseline, then old identical history — the first good read is only the baseline, and the next send waits for its own echo', async () => {
    const G = loadV6Shell();
    const pane = { lines: null };
    const stream = G.tcV6CreateChatStream({
      peek: async () => (pane.lines ? { lines: pane.lines.slice(), engine: 'claude' } : null),
      send: async () => ({ ok: true }),
      onUpdate: () => {},
      timers: manualTimers()
    });
    await stream.poll();                       // fails: no baseline
    pane.lines = ['> status?', '⏺ All green.', ...box];
    await stream.poll();                       // first good read: baseline only
    await stream.send('status?');
    assert.deepEqual(plain(stream.view()).pending, ['status?'], 'the old identical "status?" is history, not this echo');
    pane.lines = ['> status?', '⏺ All green.', '> status?', ...box];
    await stream.poll();
    assert.deepEqual(plain(stream.view()).pending, [], 'its own echo clears it');
  });
});

describe('a sent prompt shaped like the placeholder stays the operator\'s (#3470, R-Gate 5)', () => {
  it('REGRESSION: a sent \'Try "…"\' prompt with only chrome after it is a user turn, and clears its pending send', async () => {
    const G = loadV6Shell();
    const pane = { lines: ['> hello', '⏺ Hi.', '────────', '❯ ', '────────', '  advisor-sandbox | Opus 5.5'] };
    const stream = G.tcV6CreateChatStream({
      peek: async () => ({ lines: pane.lines.slice(), engine: 'claude' }),
      send: async () => ({ ok: true }),
      onUpdate: () => {},
      timers: manualTimers()
    });
    await stream.poll();
    await stream.send('Try "the other branch"');
    // Its echo arrives before any reply, with only the footer under it.
    pane.lines = ['> hello', '⏺ Hi.', '❯ Try "the other branch"', '────────', '❯ ', '────────',
      '  advisor-sandbox | Opus 5.5', '  ⏵⏵ auto mode on (shift+tab to cycle)'];
    await stream.poll();
    const v = plain(stream.view());
    assert.deepEqual(v.pending, [], 'the echo clears it');
    assert.deepEqual(v.turns.at(-1), { role: 'user', text: 'Try "the other branch"' }, 'and it shows as the operator\'s turn');
  });

  it('only a placeholder inside the drawn composer box is the suggestion', () => {
    const G = loadV6Shell();
    const echoed = plain(G.tcV6ExtractLiveTurns(['⏺ Hi.', '❯ Try "x"', '────────', '❯ ', '────────', '  advisor-sandbox | Opus 5.5'], 'claude', []));
    assert.deepEqual(echoed.turns.at(-1), { role: 'user', text: 'Try "x"' }, 'an echo in the scrollback is a turn');
    const boxed = G.tcV6ExtractLiveTurns(['────────', '❯ Try "x"', '────────', '  advisor-sandbox | Opus 5.5'], 'claude', []);
    assert.equal(boxed.suggestedPrompt, 'x', 'the boxed composer placeholder is the suggestion');
    assert.deepEqual(plain(boxed.turns), []);
  });
});

describe('tcV6CreateChatStream — a failed send undoes only its own attempt (#3470, R-Gate 3)', () => {
  /**
   * A stream whose sends each wait for the test to settle them.
   * @param {string[]} lines - The starting pane
   * @returns {{stream: object, pane: {lines: string[]}, settle: function(number, object): void}}
   */
  function heldStream(lines) {
    const G = loadV6Shell();
    const pane = { lines };
    const held = [];
    const stream = G.tcV6CreateChatStream({
      peek: async () => ({ lines: pane.lines.slice(), engine: 'claude' }),
      send: () => new Promise((r) => held.push(r)),
      onUpdate: () => {},
      timers: manualTimers()
    });
    return { stream, pane, settle: (i, result) => held[i](result) };
  }
  const box = ['╭──────────────────────────────────╮', '│ >                                │', '╰──────────────────────────────────╯'];

  it('REGRESSION: B succeeds, A fails afterward — B stays Working until its reply settles it', async () => {
    const { stream, pane, settle } = heldStream(['> hello', '⏺ Hi.', ...box]);
    await stream.poll();
    const a = stream.send('first');
    const b = stream.send('second');
    pane.lines = ['> hello', '⏺ Hi.', '> second', ...box];
    settle(1, { ok: true });
    await b;
    settle(0, { ok: false, error: 'first was refused' });
    await a;
    const afterFail = plain(stream.view());
    assert.equal(afterFail.activity, 'Working', 'A\'s failure must not cancel B\'s settle window');
    assert.equal(afterFail.busy, true);
    assert.equal(afterFail.error, 'first was refused');
    assert.deepEqual(afterFail.pending, [], 'B was echoed; A is gone');
    await stream.poll();
    assert.equal(plain(stream.view()).activity, 'Working', 'still settling: B has no reply yet');
    pane.lines = ['> hello', '⏺ Hi.', '> second', '⏺ Got it.', ...box];
    await stream.poll();
    assert.equal(plain(stream.view()).activity, null, 'B\'s reply settles it');
  });

  it('REGRESSION: the reverse — A succeeds, then a later B fails — A stays Working', async () => {
    const { stream, pane, settle } = heldStream(['> hello', '⏺ Hi.', ...box]);
    await stream.poll();
    const a = stream.send('first');
    const b = stream.send('second');
    pane.lines = ['> hello', '⏺ Hi.', '> first', ...box];
    settle(0, { ok: true });
    await a;
    settle(1, { ok: false, error: 'second was refused' });
    await b;
    assert.equal(plain(stream.view()).activity, 'Working', 'B\'s failure must not cancel A\'s settle window');
    assert.deepEqual(plain(stream.view()).pending, []);
  });

  it('REGRESSION: identical sends — B succeeds and echoes, A fails afterward — nothing is left pending', async () => {
    const { stream, pane, settle } = heldStream(['> hello', '⏺ Hi.', ...box]);
    await stream.poll();
    const a = stream.send('again');
    const b = stream.send('again');
    // B's echo arrives; it clears the OLDEST identical entry (A's).
    pane.lines = ['> hello', '⏺ Hi.', '> again', ...box];
    settle(1, { ok: true });
    await b;
    settle(0, { ok: false, error: 'refused' });
    await a;
    assert.deepEqual(plain(stream.view()).pending, [], 'the failed send removes the one entry still owed');
  });
});

describe('the shared parser drops Claude Code chrome seen on a real Advisor pane (#3470, real-Advisor check)', () => {
  /** A real Claude Code 2.1.283 pane, captured from a live Advisor (working directory generalized). */
  const REAL_PANE = [
    ' ▐▛███▛█   Claude Code v2.1.283',
    '▝▜██████▀  Opus 5.5 · Claude Max',
    '  ▝▝   ▝▝   /private/tmp/tc-scratch-home/advisor-sandbox',
    '',
    '❯ Reply with exactly the single word: pong',
    '',
    '⏺ pong',
    '',
    '✻ Crunched for 0s · done 3:31 AM',
    '────────────────────────────────────────────────────────────',
    '❯ ',
    '────────────────────────────────────────────────────────────',
    '  advisor-sandbox | Opus 5.5 | 96% left',
    '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 4 agents'
  ];

  it('reads only the exchange: no launch banner, no mode footer, no status bar', () => {
    const G = loadV6Shell();
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns(REAL_PANE, 'claude', [])).turns, [
      { role: 'user', text: 'Reply with exactly the single word: pong' },
      { role: 'assistant', text: 'pong' }
    ]);
  });

  it('drops the mode footer in every Claude Code mode when it sits under the idle composer', () => {
    const G = loadV6Shell();
    for (const footer of ['⏵⏵ auto mode on (shift+tab to cycle)', '⏵⏵ accept edits on (shift+tab to cycle)',
      '⏸ plan mode on (shift+tab to cycle)', '⏵⏵ bypass permissions on (shift+tab to cycle)']) {
      const turns = plain(G.tcV6ExtractLiveTurns(['> hi', '⏺ hello', '────────', '❯ ', '────────', footer], 'claude', [])).turns;
      assert.deepEqual(turns, [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }], footer);
    }
  });

  it('REGRESSION (R-Gate 2): a standalone line shaped like the banner logo is content, kept wherever it appears', () => {
    const G = loadV6Shell();
    const lines = ['> show progress', '⏺ Progress:', '▐████ 50%', '▝▜██   25%', '▐▛███▛█   build 7'];
    const turns = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [])).turns;
    assert.deepEqual(turns.at(-1), { role: 'assistant', text: 'Progress:\n▐████ 50%\n▝▜██   25%\n▐▛███▛█   build 7' },
      'no "Claude Code v" head above them, so none is banner');
  });

  /** A real fresh Claude Code 2.1.283 pane, before anything was sent (captured from the Advisor). */
  const FRESH_PANE = [
    ' ▐▛███▛█   Claude Code v2.1.283',
    '▝▜██████▀  Opus 5.5 · Claude Max',
    '  ▝▝   ▝▝   /private/tmp/tc-scratch-home/advisor-sandbox',
    '',
    '────────────────────────────────────────',
    '❯ Try "write a test for <filepath>"',
    '────────────────────────────────────────',
    '  advisor-sandbox | Opus 5.5',
    '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 4 agents'
  ];

  it('REGRESSION (real fresh pane): no turns at all — not the composer placeholder, not the fresh status bar', () => {
    const G = loadV6Shell();
    const out = plain(G.tcV6ExtractLiveTurns(FRESH_PANE, 'claude', []));
    assert.deepEqual(out.turns, [], 'nothing has been said yet');
  });

  it('the placeholder is still the composer\'s suggestion, not a sent prompt', () => {
    const G = loadV6Shell();
    const out = G.tcV6ExtractLiveTurns(FRESH_PANE, 'claude', []);
    assert.equal(out.suggestedPrompt, 'write a test for <filepath>');
  });

  it('a real sent prompt above an empty composer, with only chrome under it, is kept as the operator\'s', () => {
    const G = loadV6Shell();
    const turns = plain(G.tcV6ExtractLiveTurns(['❯ fix the bug', '────────', '❯ ', '────────', '  advisor-sandbox | Opus 5.5'], 'claude', [])).turns;
    assert.deepEqual(turns, [{ role: 'user', text: 'fix the bug' }]);
  });

  it('a "Try" prompt that is followed by a reply is a real turn, not a placeholder', () => {
    const G = loadV6Shell();
    const turns = plain(G.tcV6ExtractLiveTurns(['❯ Try "the other branch"', '⏺ Switched.', '────────', '❯ ', '────────'], 'claude', [])).turns;
    assert.deepEqual(turns, [{ role: 'user', text: 'Try "the other branch"' }, { role: 'assistant', text: 'Switched.' }]);
  });

  it('REGRESSION (R-Gate 5): the exact banner quoted in a fenced block is kept, even at the very top of the read', () => {
    const G = loadV6Shell();
    const lines = ['```', ...REAL_PANE.slice(0, 3), '```', '❯ is that the banner?', '⏺ Yes.'];
    const turns = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [])).turns;
    assert.match(turns[0].text, /Claude Code v2\.1\.283/, 'a fence opens the read, so it is not the launch header');
  });

  it('REGRESSION (R-Gate 5): a prompt quoting the banner, and a partial banner at the top, are kept', () => {
    const G = loadV6Shell();
    const asked = plain(G.tcV6ExtractLiveTurns(['❯ what is ▐▛███▛█   Claude Code v2.1.283 about?', '⏺ The CLI.'], 'claude', [])).turns;
    assert.equal(asked[0].text, 'what is ▐▛███▛█   Claude Code v2.1.283 about?');
    const partial = plain(G.tcV6ExtractLiveTurns([REAL_PANE[0], '⏺ That was only the first banner line.'], 'claude', [])).turns;
    assert.match(partial[0].text, /Claude Code v2\.1\.283/, 'without the full three-line header it is not the banner');
  });

  it('REGRESSION (R-Gate 6): with no idle composer at the bottom, footer-shaped reply lines are kept', () => {
    const G = loadV6Shell();
    // A reply still streaming: no composer drawn under it yet.
    const lines = ['❯ which model and mode?', '⏺ Right now:', 'advisor-sandbox | Opus 5.5', '⏵⏵ auto mode on'];
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns(lines, 'claude', [])).turns, [
      { role: 'user', text: 'which model and mode?' },
      { role: 'assistant', text: 'Right now:\nadvisor-sandbox | Opus 5.5\n⏵⏵ auto mode on' }
    ], 'the boundary is an idle composer, not the last prompt-shaped line');
  });

  it('REGRESSION (R-Gate 6): a submitted prompt at the bottom is not a composer, so lines under it stay', () => {
    const G = loadV6Shell();
    const lines = ['⏺ Ok.', '❯ status?', '⏵⏵ auto mode on'];
    const turns = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [])).turns;
    assert.ok(turns.some((t) => /auto mode on/.test(t.text)), 'a sent prompt is not an idle composer');
  });

  it('REGRESSION (R-Gate 6/7): Codex\'s status bar is dropped under its composer and kept in a reply, even as the final line', () => {
    const G = loadV6Shell();
    const BAR = 'GPT-5.6-Sol medium · Ready · never · Context 56% left · weekly 99% left';
    const withComposer = plain(G.tcV6ExtractLiveTurns(['› run the tests', 'All tests pass.', '› ', BAR], 'codex', [])).turns;
    assert.deepEqual(withComposer, [{ role: 'user', text: 'run the tests' }, { role: 'assistant', text: 'All tests pass.' }]);
    const quoted = plain(G.tcV6ExtractLiveTurns(['› what does the status bar say?', `It says: ${BAR}`], 'codex', [])).turns;
    assert.match(quoted.at(-1).text, /Context 56% left · weekly 99% left/, 'the same words in a reply stay');
    const midReply = plain(G.tcV6ExtractLiveTurns(['› paste the bar', 'Here it is:', BAR, 'That is the whole bar.'], 'codex', [])).turns;
    assert.equal(midReply.at(-1).role, 'assistant');
    assert.ok(midReply.at(-1).text.includes(BAR) && /That is the whole bar\.$/.test(midReply.at(-1).text),
      'as a whole line inside a reply, not at the bottom and not under a composer, it stays (Codex joins wrapped lines)');
    // R-Gate 7, exact repro: with no composer under it, a final bar-shaped
    // line may be the reply, and stays.
    const finalLine = plain(G.tcV6ExtractLiveTurns(['› summarize', BAR], 'codex', [])).turns;
    assert.deepEqual(finalLine, [{ role: 'user', text: 'summarize' }, { role: 'assistant', text: BAR }],
      'a final bar-shaped line with no composer under it is not deleted for being last');
    // PRR-B's exact variant: the whole answer is the bar-shaped line.
    const explained = plain(G.tcV6ExtractLiveTurns(['› explain this status', BAR], 'codex', [])).turns;
    assert.deepEqual(explained, [{ role: 'user', text: 'explain this status' }, { role: 'assistant', text: BAR }],
      'the complete assistant answer survives');
  });

  it('the real captured panes still lose their footer: it sits under a real idle composer', () => {
    const G = loadV6Shell();
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns(REAL_PANE, 'claude', [])).turns.map((t) => t.text),
      ['Reply with exactly the single word: pong', 'pong']);
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns(FRESH_PANE, 'claude', [])).turns, []);
  });

  it('REGRESSION (R-Gate 4): a reply that quotes the launch banner mid-conversation keeps it', () => {
    const G = loadV6Shell();
    const lines = ['❯ what does the banner say?', '⏺ It reads:', ' ▐▛███▛█   Claude Code v2.1.283', '▝▜██████▀  Opus 5.5 · Claude Max',
      '────────', '❯ ', '────────'];
    const turns = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [])).turns;
    assert.deepEqual(turns.at(-1), { role: 'assistant', text: 'It reads:\n▐▛███▛█   Claude Code v2.1.283\n▝▜██████▀  Opus 5.5 · Claude Max' },
      'the banner counts only as the read\'s first non-blank line');
  });

  it('REGRESSION (R-Gate 4): status-bar- and footer-shaped reply lines stay; the real footer under the composer goes', () => {
    const G = loadV6Shell();
    const lines = ['❯ which model and mode?', '⏺ Right now:', 'advisor-sandbox | Opus 5.5', '⏵⏵ auto mode on',
      '────────', '❯ ', '────────', '  advisor-sandbox | Opus 5.5', '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 4 agents'];
    const turns = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [])).turns;
    assert.deepEqual(turns, [
      { role: 'user', text: 'which model and mode?' },
      { role: 'assistant', text: 'Right now:\nadvisor-sandbox | Opus 5.5\n⏵⏵ auto mode on' }
    ], 'above the composer they are the reply; below it they are the footer');
  });

  it('REGRESSION (R-Gate 3): keeps the exact content line "▐███  75%" and prose that mentions (shift+tab to cycle)', () => {
    const G = loadV6Shell();
    const lines = [
      '> explain the modes',
      '⏺ Progress so far:',
      '▐███  75%',
      'In Claude Code you press (shift+tab to cycle) between modes.',
      '────────', '❯ ', '────────',
      '⏵⏵ auto mode on (shift+tab to cycle) · ← 4 agents'
    ];
    const turns = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [])).turns;
    assert.deepEqual(turns, [
      { role: 'user', text: 'explain the modes' },
      { role: 'assistant', text: 'Progress so far:\n▐███  75%\nIn Claude Code you press (shift+tab to cycle) between modes.' }
    ], 'the content line and the prose stay; only the trailing mode footer goes');
  });

  it('removes only the recognisable banner block: its head and the logo captions right under it', () => {
    const G = loadV6Shell();
    const lines = [...REAL_PANE.slice(0, 3), '▐████ 50%', '❯ hi', '⏺ hello'];
    const turns = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [])).turns;
    assert.deepEqual(turns, [
      { role: 'assistant', text: '▐████ 50%' },
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'hello' }
    ], 'the block ends at the banner captions; a later block-glyph line is kept');
  });

  it('keeps a reply that draws with block characters: only the logo-then-caption shape is chrome', () => {
    const G = loadV6Shell();
    const turns = plain(G.tcV6ExtractLiveTurns(['> chart', '⏺ Progress:', '████ 50%', '██▌ 25%'], 'claude', [])).turns;
    assert.deepEqual(turns.at(-1), { role: 'assistant', text: 'Progress:\n████ 50%\n██▌ 25%' });
  });

  it('the stream over that real pane shows just the exchange', async () => {
    const G = loadV6Shell();
    const stream = G.tcV6CreateChatStream({
      peek: async () => ({ lines: REAL_PANE, engine: 'claude' }), send: async () => ({ ok: true }), onUpdate: () => {}, timers: manualTimers()
    });
    const view = plain(await stream.poll());
    assert.deepEqual(view.turns.map((t) => t.text), ['Reply with exactly the single word: pong', 'pong']);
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
