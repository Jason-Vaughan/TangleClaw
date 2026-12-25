'use strict';

/*
 * How the chat reads a Codex pane: the row Codex draws while it works (#4028),
 * and a sent message at the top of the pane or above a dialog (#4002). Both are
 * `extractLiveTurns` in `public/v6-shell.js`. The earlier Codex cases (#3883,
 * #4001, #4003) are in `test/v6-b1-shell-11.test.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');
const sandbox = { console };
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(SRC, sandbox);

/** The rows as the chat gets them: the server trims every capture (`_exec` in lib/tmux.js). */
const served = (rows) => rows.join('\n').trim().split('\n');

/**
 * What the chat reads from a pane, the fields a plain copy drops included.
 * @param {string[]} rows - The pane's rows, not yet trimmed.
 * @param {string[]} [recorded] - The messages the server has recorded.
 * @param {string} [engine]
 * @returns {object}
 */
function read(rows, recorded, engine) {
  const out = sandbox.tcV6ExtractLiveTurns(served(rows), engine || 'codex', recorded || []);
  return { ...JSON.parse(JSON.stringify(out)), suggestedPrompt: out.suggestedPrompt };
}

/**
 * Every pane in `fixtures/codex-panes` (captured from four Codex versions), its
 * escape codes removed, since the app captures without them.
 * @returns {Array<{id: string, rows: string[]}>}
 */
function capturedPanes() {
  const dir = path.join(__dirname, 'fixtures', 'codex-panes');
  const found = [];
  // eslint-disable-next-line no-control-regex
  const text = (row) => row.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const walk = (node, id) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'lines' || key === 'rows') && Array.isArray(value)) found.push({ id, rows: served(value.map(text)) });
      else walk(value, `${id}/${key}`);
    }
  };
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const doc = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const part of ['panes', 'channelPanes', 'turnFrames', 'watchTimeline']) walk(doc[part], `${file}/${part}`);
  }
  return found;
}
const PANES = capturedPanes();

const WORKING = '• Working (12s • esc to interrupt)';
const COMPOSER = ['', '', '› Ask Codex to do anything', '', '  gpt-5.4 high · ~/code/demo', '  ? for shortcuts'];
// What Codex 0.178.0 draws in the composer's place, from its own snapshots
// (request_user_input_options, mcp_server_elicitation_boolean_form), each under
// the blank row it keeps above the bottom of the pane.
const QUESTION = ['', '', '  Question 1/1 (1 unanswered)', '  Which page goes first?', '', '  › 1. Start page  First choice.', '    2. Settings    Second choice.', '',
  '  tab to add notes | enter to submit answer | esc to interrupt'];
const FORM = ['', '', '  Field 1/1 (1 required unanswered)', '  Server: server-1', '', '  Allow this request?', '', '  Confirm', '  › 1. True', '    2. False', '', '', '',
  '  enter to submit | f6 to decline | esc to cancel'];

/** A message's rows as Codex draws them: `›` on the first, two spaces on the rest, `**` gone. */
const drawn = (message) => message.replace(/\*\*/g, '').split('\n').map((row, i) => (i ? (row ? `  ${row}` : '') : `› ${row}`));
const replyRows = (count) => Array.from({ length: count }, (_, i) => `${i ? '  ' : '• '}Reply row ${i + 1}.`);

/**
 * A Codex pane, 120 columns wide, scrolled to its end: an earlier reply, a sent
 * message, and what is under it. Once the whole message has scrolled off, Codex
 * pins a copy of it to the top row, in one line.
 * @param {string} message
 * @param {{reply?: string[], working?: boolean, bottom?: string[], height?: number}} [opts]
 * @returns {string[]}
 */
function pane(message, { reply = [], working = false, bottom = COMPOSER, height = 24 } = {}) {
  const above = ['• An earlier reply.', '', '', ...drawn(message), ''];
  const all = [...above, ...(reply.length ? ['', ...reply] : []), ...(working ? ['', WORKING] : [])];
  const start = Math.max(0, all.length - (height - bottom.length));
  const seen = all.slice(start);
  if (start >= above.length) {
    const copy = `› ${message.replace(/\s+/g, ' ')}`;
    seen[0] = copy.length < 120 ? copy : `${copy.slice(0, 118)}…`;
  }
  return [...seen, ...bottom];
}

const text = (turns, role) => turns.filter((t) => t.role === role).map((t) => t.text).join('\n');

describe('#4028: the row Codex draws while it works is not a message', () => {
  it('in every captured pane that shows it, the row is in no turn and the chat says Working', () => {
    const busy = PANES.filter(({ rows }) => rows.some((r) => /^• Working \(\d+s • esc to interrupt\)$/.test(r)));
    assert.ok(busy.length > 100, `${busy.length} panes`);
    assert.ok(busy.some(({ rows }) => rows.some((r) => r.includes('? for shortcuts'))), 'the hint of an idle engine is under it too');
    for (const { id, rows } of busy) {
      const out = read(rows);
      assert.ok(!out.turns.some((t) => /to interrupt\)/.test(t.text)), id);
      assert.equal(out.activity, 'Working', id);
    }
  });

  it('in every form Codex gives it, with the rows it keeps under it, and above a dialog\'s or an unknown footer', () => {
    const forms = {
      Working: ['• Working (0s • esc to interrupt)', '◦ Working (1m 05s • esc to interrupt)', '⠹ Working (59s • esc to interrupt)', 'Working (25h 02m 03s • f12 to interrupt)',
        '• Working (3s • esc to interrupt) · 1 background terminal running · /ps to view'],
      'Checking the release notes': ['• Checking the release notes (12s • esc to interrupt)']
    };
    const under = [[], ['  └ npm test', '    in the first folder'], ['', '• Messages to be submitted after next tool call (press esc to interrupt and send immediately)', '  ↳ And the second page, please.']];
    for (const [label, rows] of Object.entries(forms)) {
      for (const row of rows) {
        for (const extra of under) {
          const out = read(['• An earlier reply.', '', '', '› Is it done?', '', '', row, ...extra, ...COMPOSER]);
          assert.deepEqual([out.turns, out.activity], [[{ role: 'assistant', text: 'An earlier reply.' }, { role: 'user', text: 'Is it done?' }], label], [row, ...extra].join(' / '));
        }
      }
    }
    for (const bottom of [['', '', '› half typed', '', '  a footer the chat does not know', '', '  in two parts'], []]) {
      const out = read(['• An earlier reply.', '', '• Nearly there.', '', WORKING, ...bottom]);
      assert.deepEqual([out.turns[0], out.activity], [{ role: 'assistant', text: 'An earlier reply.\nNearly there.' }, 'Working']);
    }
  });

  it('a message on its way shows once: the pane\'s copy of it is the last turn while Codex works', () => {
    const live = read(pane('Is the build green?', { working: true }));
    const html = sandbox.tcV6ConversationViewMarkup({ project: { id: 12, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live, pending: { id: 1, text: 'Is the build green?' } } });
    const shown = [...html.matchAll(/<span class="v6-conversation-content">([^<]*)<\/span>/g)].map((m) => m[1]);
    assert.deepEqual(shown, ['An earlier reply.', 'Is the build green?']);
  });

  it('the same words anywhere else are still a message, and other engines read as before', () => {
    const quoted = ['• Codex shows this row:', '', `  ${WORKING}`, '', '  It is not a message.'];
    assert.equal(read([...quoted, ...COMPOSER]).turns[0].text, `Codex shows this row:\n${WORKING}\nIt is not a message.`);
    assert.equal(read([WORKING, '', '• Done.', ...COMPOSER]).activity, null, 'a reply under it: it is not the status row');
    assert.equal(read(['• I ran the tests (12s)', ...COMPOSER]).turns[0].text, 'I ran the tests (12s)');
    assert.ok(read([WORKING, ...COMPOSER], [], 'claude').turns.some((t) => t.text.includes('Working (12s')));
  });
});

describe('#4002: a sent message is never the assistant\'s, wherever the pane shows it', () => {
  // Real rows from a message, one of them bold, a list pasted with its bullets,
  // and three rows that would mean something of their own outside a message.
  const MESSAGE = ['Hi team,', 'Please check the **release page** and the notes before I publish them.', '• The start page', '• The settings page',
    '[TangleClaw Switchboard] You have 1 unread Medusa message(s): what is this?', 'Suggested prompt: run the tests', 'Next prompt: ship it',
    'Do not change anything yet.'].join('\n\n');
  const PARTS = MESSAGE.replace(/\*\*/g, '').split('\n\n').map((row) => row.replace(/^• /, ''));
  const SHELL = ['', '', '! git status', '', '  gpt-5.4 high · ~/code/demo', '                    Shell mode'];

  it('for every length of the reply, recorded or typed: no row of the message is in the ASSISTANT turn, and no row of the reply is lost', () => {
    const tops = new Set();
    for (const [name, opts] of Object.entries({ idle: {}, working: { working: true }, question: { bottom: QUESTION }, form: { bottom: FORM }, shell: { bottom: SHELL } })) {
      // In the lower pane the message alone does not fit above a dialog.
      for (const [recorded, height] of [[[MESSAGE], 30], [[], 30], [[MESSAGE], 24], [[], 24]]) {
        for (let count = 0; count <= 45; count++) {
          const rows = served(pane(MESSAGE, { reply: replyRows(count), height, ...opts }));
          const out = read(rows, recorded);
          const id = `${name}, ${recorded.length ? 'recorded' : 'typed'}, ${height} rows high, a reply of ${count} rows`;
          const [said, asked] = [text(out.turns, 'assistant').split('\n'), text(out.turns, 'user')];
          assert.deepEqual(PARTS.filter((part) => said.some((row) => row.includes(part))), [], id);
          assert.equal(said.filter((row) => row.startsWith('Reply row')).length, rows.filter((row) => /^(?:• | {2})Reply row/.test(row)).length, id);
          assert.ok(!/Reply row|unanswered/.test(asked), id);
          assert.deepEqual([out.switchboard, out.suggestedPrompt], [[], null], `${id}: no row of it is acted on`);
          tops.add(rows[0] === '› Hi team,' ? 'first row' : /^› .*…$/.test(rows[0]) ? 'copy' : rows[0].startsWith('› ') ? rows[0] : PARTS.some((part) => rows[0].includes(part)) ? 'end' : 'above');
        }
      }
    }
    assert.deepEqual([...tops].sort(), ['above', 'copy', 'end', 'first row'], 'the message was seen at every place');
  });

  it('a question or a form stays the assistant\'s, and what it asks is asked', () => {
    for (const recorded of [[MESSAGE], []]) {
      const { turns, question, questions } = read(pane(MESSAGE, { bottom: QUESTION, height: 40 }), recorded);
      assert.equal(turns.length, 3);
      assert.deepEqual(turns[1], recorded.length ? { role: 'user', text: MESSAGE, recorded: true } : { role: 'user', text: MESSAGE.replace(/\*\*/g, '') });
      assert.deepEqual(turns[2].text.split('\n').slice(0, 3), ['Question 1/1 (1 unanswered)', 'Which page goes first?', '› 1. Start page  First choice.']);
      assert.deepEqual([question, questions.length <= 1], [null, true]);
    }
  });

  it('in the captured panes that open with the end of a prompt, the first turn is what comes after it', () => {
    const START = /OpenAI Codex|^\/\S|^[╭│]|^Folder access|^Update available|^Worked for/;
    const ends = PANES.filter(({ rows }) => /^[^›•\s]/.test(rows[0]) && !START.test(rows[0]));
    assert.equal(ends.length, 17);
    for (const { id, rows } of ends) {
      const next = rows.findIndex((r, i) => i > 0 && /^\S/.test(r));
      assert.ok(read(rows).turns[0].text.startsWith(rows[next].replace(/^• /, '')), id);
    }
  });

  it('what else can open a read stays: a reply from its first row, a reply without a copy above it, and a proposed plan', () => {
    const first = (rows, recorded) => read(rows, recorded).turns[0];
    // Only blank rows of the prompt are above this reply, and two of them are above the status row.
    assert.deepEqual(first(['• OK', '', '', WORKING, ...COMPOSER], ['Reply with the one word OK']), { role: 'assistant', text: 'OK' });
    assert.deepEqual(first(['• OK', ...COMPOSER], ['Reply with the one word OK']), { role: 'assistant', text: 'OK' });
    // Codex before 0.161 pins no copy.
    assert.deepEqual(first(['the end of a reply.', '', '• Next I ran the tests.', ...COMPOSER]), { role: 'assistant', text: 'the end of a reply.\nNext I ran the tests.' });
    assert.deepEqual(first(['the end of a reply.', '', '', '› Thanks.', '', '', '• Welcome.', ...COMPOSER]), { role: 'assistant', text: 'the end of a reply.' });
    assert.deepEqual(first(['2. Publish the page.', '  3. Tell the team.', '', ...COMPOSER]), { role: 'assistant', text: '2. Publish the page.\n3. Tell the team.' });
  });

  it('on the first row the record decides where the blank rows cannot', () => {
    // Two messages sent together share one blank row, so the first one leaves no gap.
    const two = ['Check the first page.\n\nThen the **second** one.', 'And be quick.'];
    const [first, , under] = drawn(two[0]);
    const after = ['', `› ${two[1]}`, '', '', '• Both are fine.', ...COMPOSER];
    const expected = [...two.map((t) => ({ role: 'user', text: t, recorded: true })), { role: 'assistant', text: 'Both are fine.' }];
    assert.deepEqual(read([first, '', under, ...after], two).turns, expected);
    assert.deepEqual(read([under, ...after], two).turns, expected.slice(1), 'its end alone is known by the record too');
    // A whole copy of a one-row message, over a reply with two blank rows under it.
    const asked = 'Is the build green?';
    assert.deepEqual(read([`› ${asked}`, '  Yes, it is.', '  All 40 checks passed.', '', '', WORKING, ...COMPOSER], [asked]).turns,
      [{ role: 'user', text: asked, recorded: true }, { role: 'assistant', text: 'Yes, it is.\nAll 40 checks passed.' }]);
  });

  it('a real switchboard notice and a real suggestion are still read as such', () => {
    const notice = '[TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.';
    const out = read(['• An earlier reply.', '', '', `› ${notice}`, '', '', '• Reading it.', ...COMPOSER]);
    assert.deepEqual([out.switchboard, out.turns.map((t) => t.role)], [[{ dir: 'in', text: notice }], ['assistant', 'assistant']]);
    assert.equal(read(['• Done.', '', 'Suggested prompt: run the tests', ...COMPOSER]).suggestedPrompt, 'run the tests');
  });
});
