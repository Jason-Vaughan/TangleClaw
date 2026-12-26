'use strict';

/*
 * #4067: the messages Codex holds back while it works are not a reply. Codex
 * lists them above its composer, under headings drawn with the same `•` as a
 * reply, and the chat read them as the end of the assistant's.
 *
 * What a list looks like is taken from Codex's own source and snapshots
 * (`codex-rs/tui/src/bottom_pane/pending_input_preview.rs`, 0.128 to 0.178).
 * One captured frame shows one (`fixtures/codex-panes/codex-0.161.0.json`).
 *
 * #4203: with two empty rows above such a list, a reply was taken for the end
 * of the operator's message, and left out or shown as the operator's words.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

/** @returns {Function} `extractLiveTurns` as the page has it. */
function loadExtract() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox.tcV6ExtractLiveTurns;
}
const extract = loadExtract();

/**
 * All a read says, the fields that JSON leaves out included.
 * @param {string[]} lines - The pane's rows.
 * @param {string} [engine]
 * @param {string[]} [known] - Messages the chat has on record.
 * @param {object} [composer] - The server's reading of the composer.
 * @returns {object}
 */
function read(lines, engine = 'codex', known = [], composer = null) {
  const got = extract(lines, engine, known, composer);
  const { suggestedPrompt, queuedInputPending, composerDraft } = got;
  return JSON.parse(JSON.stringify({ ...got, suggestedPrompt, queuedInputPending, composerDraft }));
}

const REPLY = ['• The build is green on both machines.', '', '  I am starting on the second half now, and it is', '  going to take a while'];
const STEER = '• Messages to be submitted after next tool call (press esc to interrupt and send immediately)';

/** Every form of the list, as Codex draws it. */
const LISTS = {
  'one message to send after the next tool call': [STEER, '  ↳ Please continue.'],
  'the heading wrapped, the message cut short': [
    '• Messages to be submitted after next tool call', '  (press esc to interrupt and send immediately)',
    '  ↳ First line', '    Second line', '    Third line', '    …'],
  'another key': ['• Messages to be submitted after next tool call', '  (press f12 to interrupt and send immediately)', '  ↳ Please continue.'],
  'no key at all': ['• Messages to be submitted after next tool call', '  ↳ Please continue.'],
  'messages for the end of the turn': ['• Messages to be submitted at end of turn', '  ↳ Rejected steer that will be retried.'],
  'queued messages with their key hint': [
    '• Queued follow-up inputs', '  ↳ Hello, world!', '  ↳ This is another message', '    ⇧← edit last queued message'],
  'all three headings': [
    STEER, '  ↳ Please continue.', '  ↳ Check the last command output.', '',
    '• Messages to be submitted at end of turn', '  ↳ Rejected steer that will be retried.', '',
    '• Queued follow-up inputs', '  ↳ Queued follow-up question', '    ⇧← edit last queued message'],
  'a very narrow pane': ['•', '  Queued', '  follow-', '  up', '  inputs', '  ↳', '    Hell', '    o', '    …'],
  'an empty row in the message': [STEER, '  ↳ One', '', '    Three'],
  'open questions and nothing queued': ['• Queued follow-up inputs', '  ? 2 questions · 15s', '    ⇧← to answer'],
  'text that means something elsewhere': [
    STEER, '  ↳ [TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message',
    '    read. Reply where an answer is needed: tc message send ws-1 hi', '    Suggested prompt: ship it? (alt+m to send immediately)']
};

/** What can be at the bottom of the pane, from the composer down. */
const COMPOSERS = {
  idle: ['› Ask Codex to do anything', '', '  GPT-6.1-Sol default · /srv/project', '  ? for shortcuts'],
  'a draft': ['› And then the', '  release notes', '', '  GPT-6.1-Sol default · /srv/project'],
  'a draft over a status line of the operator\'s own': ['› And then the release notes', '', '  my own status line'],
  'a shell command': ['! git status', '', '  GPT-6.1-Sol default · /srv/project'],
  'a ruled box': ['────────────────────', '› Ask Codex to do anything', '────────────────────', '  ? for shortcuts']
};

/** What can be above the list. Codex leaves an empty row of its own under a message that was sent. */
const ABOVE = {
  'a reply that is being written': ['› Is the build green?', '', '', ...REPLY],
  'a reply scrolled under the pinned copy of its prompt': ['› Write the numbers 1 to 150, one per line, each followed by a…', '  80 the sun shines', '  81 the sun shines'],
  'a finished reply under a whole copy of its prompt': ['› Write the numbers 1 to 150', '  149 the sun shines', '  150 the sun shines'],
  'a command and its output': [...REPLY, '', '• Ran npm test', '  └ 12 passed'],
  'a message that was just sent': [...REPLY, '', '', '› Go on with the second half', '']
};

describe('#4067: messages Codex holds back are not a reply', () => {
  const frame = () => {
    const file = path.join(__dirname, 'fixtures', 'codex-panes', 'codex-0.161.0.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).watchTimeline.frames[226].rows;
  };

  it('the captured frame: the reply ends where the assistant\'s text ends', () => {
    const rows = frame();
    assert.ok(rows[12].startsWith('• Messages to be submitted after next tool call'), 'the frame shows the list');
    const { turns, activity } = read(rows);
    assert.deepEqual(turns.map((t) => t.role), ['user', 'assistant']);
    assert.deepEqual(turns[1].text.split('\n'), rows.slice(1, 12).map((row) => row.trim()));
    assert.equal(activity, null);
  });

  for (const [above, top] of Object.entries(ABOVE)) {
    for (const [bottom, composer] of Object.entries(COMPOSERS)) {
      it(`the pane reads as if the list were not there: ${above}, ${bottom}`, () => {
        const without = read([...top, '', '', ...composer]);
        for (const [form, list] of Object.entries(LISTS)) {
          assert.deepEqual(read([...top, ...list, '', '', ...composer]), without, form);
          assert.deepEqual(read([...top, '', ...list, '', ...composer]), without, `${form}, with an empty row above it`);
        }
      });
    }
  }

  it('the pane reads as if the list were not there: Codex\'s Working row above it', () => {
    // A pane as narrow as this form's has no room for a whole Working row.
    const { 'a very narrow pane': _, ...lists } = LISTS;
    const working = [
      [...REPLY, '', '• Working (12s • esc to interrupt)'],
      [...REPLY, '', '• Working (1m 02s • esc to interrupt)', '  └ Running npm test']
    ];
    for (const top of working) {
      for (const [bottom, composer] of Object.entries(COMPOSERS)) {
        const without = read([...top, '', '', ...composer]);
        for (const [form, list] of Object.entries(lists)) {
          assert.deepEqual(read([...top, '', ...list, '', '', ...composer]), without, `${form}, ${bottom}`);
        }
      }
    }
  });

  it('a held message that is on record, or in the composer\'s reading, changes nothing either', () => {
    const top = ABOVE['a reply that is being written'];
    const known = ['Is the build green?', 'Please continue.'];
    const draft = { state: 'draft', text: 'And then the release notes' };
    const bottom = ['', '', ...COMPOSERS['a draft']];
    assert.deepEqual(
      read([...top, ...LISTS['one message to send after the next tool call'], ...bottom], 'codex', known, draft),
      read([...top, ...bottom], 'codex', known, draft));
    assert.equal(read([...top, ...LISTS['all three headings'], ...bottom], 'codex', known, draft).composerDraft, draft.text);
  });

  it('a held question is not one the assistant asks', () => {
    const list = [STEER, '  ↳ Can you also check the logs?'];
    assert.equal(read([...REPLY, ...list, '', '', ...COMPOSERS.idle]).question, null);
  });

  it('a question the assistant does ask is still found above the list', () => {
    const asks = ['• Shall I go on with part two?', ''];
    assert.equal(read([...asks, STEER, '  ↳ Please continue.', '', '', ...COMPOSERS.idle]).question, 'Shall I go on with part two?');
  });
});

describe('#4203: empty rows above the list do not make a reply the end of a message', () => {
  const NUMBERS = ['  149 the sun shines', '  150 the sun shines'];
  const spoken = (lines, known) => read(lines, 'codex', known).turns.map(({ role, text }) => [role, text]);
  /** What the pane opens with once the message itself has scrolled off the top, and what it says. */
  const TOPS = {
    'the end of a reply': [NUMBERS, [['assistant', '149 the sun shines\n150 the sun shines']]],
    'a reply from its first row': [['• The build is green.', '', '  I go on with part two.'], [['assistant', 'The build is green.\nI go on with part two.']]],
    'a reply under a whole copy of the message': [
      ['› Write the numbers 1 to 150', ...NUMBERS],
      [['user', 'Write the numbers 1 to 150'], ['assistant', '149 the sun shines\n150 the sun shines']]]
  };
  for (const [name, [top, says]] of Object.entries(TOPS)) {
    it(name, () => {
      for (const [form, list] of Object.entries(LISTS)) {
        for (const [bottom, composer] of Object.entries(COMPOSERS)) {
          for (let empty = 0; empty <= 4; empty++) {
            const turns = spoken([...top, ...Array(empty).fill(''), ...list, '', '', ...composer]);
            // A draft over a status line that is not Codex's own reads as two more turns, list or no list.
            const extra = bottom.includes('own') ? turns.splice(says.length) : [];
            assert.deepEqual(turns, says, `${form}, ${bottom}, ${empty} empty rows`);
            assert.ok(extra.every(([, text]) => composer.some((row) => row.includes(text))), 'nothing of the list or the reply is in them');
          }
        }
      }
    });
  }

  it('the end of a message is still left out: known from its record, or from the gap above Codex\'s Working row', () => {
    const list = ['', ...LISTS['all three headings'], '', '', ...COMPOSERS.idle];
    const end = ['  each of them followed by', '  a phrase of six words', '', ''];
    assert.deepEqual(spoken([...end, ...list], ['Write the numbers, each of them followed by a phrase of six words']), []);
    assert.deepEqual(spoken([...end, '• Working (12s • esc to interrupt)', ...list]), []);
  });
});

describe('#4067: what only looks like such a list stays in the reply', () => {
  const list = LISTS['one message to send after the next tool call'];
  /**
   * @param {string[]} lines
   * @param {string} [engine]
   * @returns {string} The text of every assistant turn.
   */
  const said = (lines, engine) => read(lines, engine).turns.filter((t) => t.role === 'assistant').map((t) => t.text).join('\n');

  const REPLIES = {
    'a sentence that starts with the heading': ['• Queued follow-up inputs are sent in order.', '  ↳ first'],
    'the words of a heading and nothing else': ['• Queued follow-up inputs'],
    'a heading with nothing listed under it': ['• Queued follow-up inputs', '  They are sent in order.'],
    'a heading under the reply\'s own text': ['• This is what Codex shows:', '  • Queued follow-up inputs', '  ↳ first']
  };
  for (const [name, rows] of Object.entries(REPLIES)) {
    it(name, () => {
      const text = said([...rows, '', '', ...COMPOSERS.idle]);
      for (const row of rows) assert.ok(text.includes(row.replace(/^\s*(?:• )?/, '')), row);
    });
  }

  it('a list with more of the conversation under it', () => {
    for (const bottom of [['', '', ...COMPOSERS.idle], []]) {
      const text = said([...list, '', '• That is what the list looks like.', ...bottom]);
      assert.ok(text.includes('Please continue.') && text.includes('That is what the list looks like.'), text);
    }
  });

  it('a list in a pane that shows no composer', () => {
    assert.ok(said([...REPLY, '', ...list]).includes('Please continue.'));
  });

  it('the same rows in another engine\'s pane', () => {
    for (const engine of ['claude', 'antigravity', 'grok', 'aider']) {
      assert.ok(said(['• Queued follow-up inputs', '  ↳ Hello, world!', '', '', ...COMPOSERS.idle], engine).includes('Hello, world!'), engine);
    }
  });
});
