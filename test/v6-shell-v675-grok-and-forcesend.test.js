'use strict';

/*
 * Sprint v6.7.5 (Car V675-W1-D, Milestone #134): Grok TUI parsing polish
 * (#3421) and the mid-turn Send Immediately control (#3417), both in
 * `public/v6-shell.js`.
 *
 * Same harness as `test/v6-b1-ui-shell.test.js`: the shipped source runs in
 * a vm context, and a mounted shell uses `test/_mini-dom.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

/**
 * @returns {object} A sandbox carrying the `tcV6*` globals.
 */
function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

/**
 * Cross the vm realm boundary so assert can compare the value.
 * @param {*} value
 * @returns {*}
 */
function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * @param {string} [initialHash]
 * @returns {object}
 */
function makeFakeWindow(initialHash) {
  let hash = initialHash || '';
  const listeners = {};
  return {
    location: {
      get hash() { return hash; },
      set hash(v) {
        hash = v.startsWith('#') ? v : `#${v}`;
        (listeners.hashchange || []).slice().forEach((fn) => fn());
      }
    },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    }
  };
}

/**
 * @param {object} [opts]
 * @returns {{shell: object, doc: object, root: object, G: object}}
 */
function mountShell(opts) {
  const G = loadV6Shell();
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  root.id = 'v6ShellRoot';
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  doc._register(root);
  const win = makeFakeWindow('#/projects/tc-lane');
  const shell = G.tcCreateV6Shell(doc, Object.assign({ root, window: win, storage: null, sessionStorage: null }, opts || {}));
  return { shell, doc, root, G };
}

/**
 * Assistant text from one extract, joined.
 * @param {object} result
 * @returns {string}
 */
function assistantText(result) {
  return result.turns.filter((t) => t.role === 'assistant' && !t.thought).map((t) => t.text).join('\n');
}

describe('extractLiveTurns Grok TUI polish (#3421)', () => {
  const G = loadV6Shell();

  it('keeps a timestamped, ellipsis-truncated switchboard wake out of the reply', () => {
    const lines = [
      '❯ [TangleClaw Switchboard] You have 4 unread Medusa message(s): tc message read. Reply where an answer is needed, BEFORE marking it handled: tc message send --in-reply-to <message-    1:09 PM',
      '  id> <sender-workspace-id> "<reply>"; then tc message ack <message-id>. The initiator closes the exchange, so no answer leaves them blocked; tc message owed lists what you owe.',
      '  Never use /clear as an acknowledgement. Without tc: API at http://localhost:3102/api/sessions/TC-Lane-D/medusa: GET /messages; POST /send (inReplyTo) and /read need launch …',
      '  The four messages are review receipts.'
    ];
    const result = G.tcV6ExtractLiveTurns(lines, 'grok', []);
    const wake = result.switchboard.map((item) => item.text).join('\n');
    assert.match(wake, /Never use \/clear as an acknowledgement/);
    assert.doesNotMatch(wake, /1:09 PM/);
    assert.equal(assistantText(result), 'The four messages are review receipts.');
    assert.doesNotMatch(assistantText(result), /Never use \/clear/);
  });

  it('drops a Grok ┃ thinking box instead of leaking it into the reply', () => {
    const lines = [
      '┃  ◆ Thinking…',
      '┃',
      '┃  …',
      '┃  Fetching origin/main would update it to 333fb4e.',
      'Done with the check.'
    ];
    const text = assistantText(G.tcV6ExtractLiveTurns(lines, 'grok', []));
    assert.equal(text, 'Done with the check.');
    assert.doesNotMatch(text, /Thinking|Fetching origin/);
  });

  it('strips Grok telemetry padding from the busy activity label', () => {
    const line = `⠋ Running /medusa/messages|replyRequired 0.9s${' '.repeat(40)}38s ⇣85.5k [↓][stop]`;
    const result = G.tcV6ExtractLiveTurns([line], 'grok', []);
    assert.equal(result.activity, 'Running /medusa/messages|replyRequired 0.9s');
  });

  it('drops the Tasks tray, compaction line, and shortcut footer', () => {
    const lines = [
      '▾ Tasks 1',
      '⸬ Run npm test   2m35s',
      ': Run something   9m46s',
      '▾ Queued 1',
      '▲',
      'Context compacted: 205.8k → 23.2k tokens (100.4s)',
      'Enter:send now  │  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+;:queue',
      'Hello from the assistant.'
    ];
    const text = assistantText(G.tcV6ExtractLiveTurns(lines, 'grok', []));
    assert.equal(text, 'Hello from the assistant.');
  });
});

describe('queuedInputPending (#3417)', () => {
  const G = loadV6Shell();

  it('is a non-enumerable flag when the CLI shows an alt+m queued prompt', () => {
    const result = G.tcV6ExtractLiveTurns([
      '⠋ Running the suite',
      '▸ fix the button (alt+m to send immediately)'
    ], 'grok', []);
    assert.equal(result.queuedInputPending, true);
    assert.equal(Object.prototype.propertyIsEnumerable.call(result, 'queuedInputPending'), false);
    assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(result)), 'queuedInputPending'), false);
    const comparable = plain(result);
    assert.deepStrictEqual(comparable, {
      turns: comparable.turns,
      question: comparable.question,
      questions: comparable.questions,
      activity: comparable.activity,
      switchboard: comparable.switchboard
    });
  });

  it('is true for a busy ▸ preview that does not repeat the alt+m hint', () => {
    const result = G.tcV6ExtractLiveTurns(['⠋ Running', '▸ do the thing'], 'grok', []);
    assert.equal(result.queuedInputPending, true);
  });

  it('stays false when nothing is queued', () => {
    const result = G.tcV6ExtractLiveTurns(['Hello from the assistant.'], 'grok', []);
    assert.equal(result.queuedInputPending, false);
  });
});

describe('Send Immediately button and Alt+M (#3417)', () => {
  /**
   * @param {boolean} pending
   * @returns {object}
   */
  function view(pending) {
    return {
      project: { id: 12, name: 'TC-Lane-D' },
      sessionId: 9,
      events: [],
      chat: {
        mode: 'direct',
        status: 'active',
        live: { turns: [], activity: pending ? 'Working' : null, queuedInputPending: pending, switchboard: [] }
      }
    };
  }

  it('renders the button only while a prompt is queued', () => {
    const G = loadV6Shell();
    const shown = G.tcV6ConversationViewMarkup(view(true));
    assert.match(shown, /id="v6ChatSendImmediately"/);
    assert.match(shown, /data-action="send-queued-immediately"/);
    assert.match(shown, /Send Immediately \(Alt\+M\)/);
    const hidden = G.tcV6ConversationViewMarkup(view(false));
    assert.doesNotMatch(hidden, /v6ChatSendImmediately/);
  });

  /**
   * Record each POST and answer the keys route with `keysOk`.
   * @param {boolean} keysOk
   * @returns {{urls: Array, fetch: function}}
   */
  function recordFetch(keysOk) {
    const urls = [];
    const fetch = (url, init) => {
      urls.push([url, JSON.parse(init.body)]);
      if (String(url).endsWith('/keys')) return Promise.resolve({ ok: keysOk, status: keysOk ? 200 : 404 });
      return Promise.resolve({ ok: true, status: 200 });
    };
    return { urls, fetch };
  }

  const queuedSend = [
    ['/api/sessions/TC-Lane-D/keys', { keys: ['Escape', 'm'] }],
    ['/api/sessions/TC-Lane-D/command', { rawKey: 'Escape' }],
    ['/api/sessions/TC-Lane-D/command', { command: 'm', enter: false }]
  ];

  it('a click posts the keys route and falls back when that answer is not ok', async () => {
    const { urls, fetch } = recordFetch(false);
    const { doc } = mountShell({
      fetch,
      detail: { kind: 'conversation', view: view(true) }
    });
    doc.getElementById('v6ChatSendImmediately').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(urls, queuedSend);
  });

  it('stops after an ok keys response', async () => {
    const { urls, fetch } = recordFetch(true);
    const { doc } = mountShell({
      fetch,
      detail: { kind: 'conversation', view: view(true) }
    });
    doc.getElementById('v6ChatSendImmediately').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(urls, [queuedSend[0]]);
  });

  it('Alt+M and the macOS µ chord preventDefault and send the same keys', async () => {
    const { urls, fetch } = recordFetch(false);
    const prevented = [];
    const keydowns = new Map();
    const { doc, shell } = mountShell({ fetch });
    const register = doc._register.bind(doc);
    doc._register = (el) => {
      const add = el.addEventListener.bind(el);
      el.addEventListener = (type, fn) => {
        if (type === 'keydown' && el.id) keydowns.set(el.id, fn);
        return add(type, fn);
      };
      return register(el);
    };
    shell.setDetail({ kind: 'conversation', view: view(true) });
    const onKey = keydowns.get('v6ChatView');
    assert.equal(typeof onKey, 'function');
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    onKey({ altKey: true, code: 'KeyM', key: 'm', preventDefault() { prevented.push('m'); } });
    await settle();
    onKey({ altKey: true, key: 'µ', preventDefault() { prevented.push('µ'); } });
    await settle();
    onKey({ altKey: false, key: 'm', preventDefault() { prevented.push('plain'); } });
    await settle();
    assert.deepEqual(prevented, ['m', 'µ']);
    assert.deepEqual(urls, queuedSend.concat(queuedSend));
  });
});

describe('Admin Fleet isolation (#3425)', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
  const shell = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

  it('names the Admin Fleet workspace and closes it from that banner', () => {
    assert.match(ui, /id="masterChatHeader"/);
    assert.match(ui, /id="masterChatCloseBtn"/);
    assert.match(ui, /Close Admin Fleet/);
    assert.match(ui, /if \(state\.masterOpen\) toggleMaster\(\)/);
  });

  it('hides the docked v6 header while Admin Fleet or Advisor is open', () => {
    assert.match(ui, /function syncV6DockedChatHeader\(\)/);
    assert.match(ui, /docked\.hidden = Boolean\(state\.masterOpen \|\| state\.advisorOpen\)/);
    assert.match(shell, /masterPanel\.classList\.contains\('open'\)/);
    assert.match(shell, /advisorPanel\.classList\.contains\('open'\)/);
    assert.match(shell, /drawn\.hidden = drawerOpen/);
  });

  it('a sidebar project click closes Admin Fleet and Advisor before opening the project', () => {
    assert.match(ui, /v6Live\.treeLinkClicked = function \(hash\)/);
    assert.match(ui, /if \(state\.masterOpen\) toggleMaster\(\)/);
    assert.match(ui, /if \(state\.advisorOpen\) toggleAdvisor\(\)/);
    assert.match(ui, /onTreeLinkClick\(hash\) \{ v6Live\.treeLinkClicked\(hash\); \}/);
  });
});
