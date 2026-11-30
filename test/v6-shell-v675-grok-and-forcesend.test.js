'use strict';

/*
 * Sprint v6.7.5 (Car V675-W1-D, Milestone #134): Grok TUI parsing polish
 * (#3421) and the mid-turn Send Immediately control (#3417), both in
 * `public/v6-shell.js`. Car V675-W1.5-D (#3425) runs the Admin Fleet close
 * button, the docked-header hide, and the sidebar drawer close below.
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
const { liftDeclaration } = require('./helpers/lift');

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

/**
 * Take a node out of its current parent. Mini-dom's `appendChild` does not,
 * and `dockChatHeader` relies on the browser doing it when a redraw's header
 * replaces the one already in the bar.
 * @param {object} child
 * @returns {void}
 */
function detachFromParent(child) {
  const parent = child.parentNode;
  if (!parent) return;
  const at = parent.childNodes.indexOf(child);
  if (at !== -1) parent.childNodes.splice(at, 1);
  child.parentNode = null;
}

/**
 * Resolve a selector of `.class` or tag steps. Mini-dom matches one step;
 * `syncV6DockedChatHeader` asks for `.dash-bar .v6-chat-header`.
 * @param {object} root
 * @param {string} sel
 * @returns {object|null}
 */
function querySimple(root, sel) {
  let nodes = [root];
  for (const step of String(sel).trim().split(/\s+/)) {
    const next = [];
    for (const node of nodes) {
      if (typeof node.querySelectorAll === 'function') next.push(...node.querySelectorAll(step));
    }
    nodes = next;
    if (!nodes.length) return null;
  }
  return nodes[0];
}

/**
 * Give a mini-dom document the `insertBefore`, id-parsing `innerHTML`, and
 * `querySelector` that `addMasterChatWorkspace` and the header sync use.
 * @param {object} doc
 * @param {object} ids
 * @returns {void}
 */
function prepareAdminDocument(doc, ids) {
  /**
   * @param {object} el
   * @returns {void}
   */
  function addInsertBefore(el) {
    el.insertBefore = (newNode, referenceNode) => {
      detachFromParent(newNode);
      newNode.parentNode = el;
      const idx = referenceNode ? el.childNodes.indexOf(referenceNode) : -1;
      if (idx === -1) el.childNodes.push(newNode);
      else el.childNodes.splice(idx, 0, newNode);
      return newNode;
    };
  }
  addInsertBefore(doc.body);
  doc.querySelector = (sel) => querySimple(doc.body, sel);
  for (const el of Object.values(ids || {})) {
    el.style = el.style || {};
    addInsertBefore(el);
  }
  const realCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = realCreateElement(tag);
    el.style = {};
    addInsertBefore(el);
    withIdParsingInnerHTML(el, doc);
    return el;
  };
}

const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

/**
 * Run the shipped Admin Fleet toggles, close button, and sidebar wrapper.
 * @param {{masterOpen?: boolean, advisorOpen?: boolean, shellActive?: boolean}} [opts]
 * @returns {{doc: object, ids: object, header: object, api: object}}
 */
function mountAdminFleet(opts) {
  const masterOpen = Boolean(opts && opts.masterOpen);
  const advisorOpen = Boolean(opts && opts.advisorOpen);
  const shellActive = !opts || opts.shellActive !== false;
  const { doc, ids } = makeDocument([
    'masterPanel', 'masterAttachmentStrip', 'masterToggle', 'advisorPanel', 'advisorToggle'
  ]);
  prepareAdminDocument(doc, ids);
  if (shellActive) doc.body.classList.add('v6-shell-active');
  if (masterOpen) ids.masterPanel.classList.add('open');
  if (advisorOpen) ids.advisorPanel.classList.add('open');
  const bar = doc.createElement('div');
  bar.className = 'dash-bar';
  doc.body.appendChild(bar);
  const header = doc.createElement('header');
  header.className = 'v6-chat-header';
  bar.appendChild(header);
  const source = [
    'const state = { masterOpen: ' + masterOpen + ', advisorOpen: ' + advisorOpen + ' };',
    'let masterEnsures = 0;',
    'let advisorEnsures = 0;',
    'function ensureMasterAttached() { masterEnsures += 1; }',
    'function ensureAdvisorAttached() { advisorEnsures += 1; }',
    liftDeclaration(UI_SRC, 'function syncV6DockedChatHeader()'),
    liftDeclaration(UI_SRC, 'function toggleMaster()'),
    liftDeclaration(UI_SRC, 'function toggleAdvisor()'),
    liftDeclaration(UI_SRC, 'function addMasterChatWorkspace()'),
    'const opened = [];',
    'const v6Live = {',
    '  treeLinkClicked(hash) {',
    '    opened.push({ hash: hash, masterOpen: state.masterOpen, advisorOpen: state.advisorOpen });',
    '    return "routed";',
    '  }',
    '};',
    'const v6TreeLinkClicked = v6Live.treeLinkClicked.bind(v6Live);',
    liftDeclaration(UI_SRC, 'v6Live.treeLinkClicked = function (hash)'),
    'return {',
    '  state: state,',
    '  addMasterChatWorkspace: addMasterChatWorkspace,',
    '  toggleMaster: toggleMaster,',
    '  toggleAdvisor: toggleAdvisor,',
    '  clickTreeLink: function (hash) { return v6Live.treeLinkClicked(hash); },',
    '  opened: opened,',
    '  ensureCounts: function () { return { master: masterEnsures, advisor: advisorEnsures }; }',
    '};'
  ].join('\n');
  return { doc, ids, header, api: new Function('document', source)(doc) };
}

/**
 * A document whose chat header can be docked by `tcV6TuckAdminControls`.
 * @returns {{G: object, doc: object, bar: object, main: object, master: object, advisor: object}}
 */
function mountDockDocument() {
  const G = loadV6Shell();
  const { doc, ids } = makeDocument(['v6ShellMain', 'masterPanel', 'advisorPanel']);
  doc.querySelector = (sel) => querySimple(doc.body, sel);
  const bar = doc.createElement('div');
  bar.className = 'dash-bar';
  const append = bar.appendChild.bind(bar);
  bar.appendChild = (child) => {
    detachFromParent(child);
    return append(child);
  };
  doc.body.appendChild(bar);
  return { G, doc, bar, main: ids.v6ShellMain, master: ids.masterPanel, advisor: ids.advisorPanel };
}

/**
 * A fresh header, as a conversation redraw leaves one in `#v6ShellMain`.
 * @param {object} doc
 * @param {object} main
 * @param {string} label
 * @returns {object}
 */
function drawChatHeader(doc, main, label) {
  const header = doc.createElement('header');
  header.className = 'v6-chat-header';
  header.textContent = label;
  main.appendChild(header);
  return header;
}

describe('Admin Fleet isolation (#3425)', () => {
  it('the close button shuts an open Admin Fleet drawer and a second click leaves it shut', () => {
    const { doc, ids, header, api } = mountAdminFleet({ masterOpen: true });
    header.hidden = true;
    api.addMasterChatWorkspace();
    const closeBtn = doc.getElementById('masterChatCloseBtn');
    assert.equal(ids.masterPanel.classList.contains('open'), true);
    assert.equal(closeBtn.dispatch('click'), true);
    assert.equal(api.state.masterOpen, false);
    assert.equal(ids.masterPanel.classList.contains('open'), false);
    assert.equal(ids.masterToggle.classList.contains('active'), false);
    assert.equal(ids.masterToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(header.hidden, false);
    assert.equal(api.state.advisorOpen, false);
    assert.deepEqual(api.ensureCounts(), { master: 0, advisor: 0 });
    assert.equal(closeBtn.dispatch('click'), true);
    assert.equal(api.state.masterOpen, false);
    assert.equal(ids.masterPanel.classList.contains('open'), false);
    assert.equal(header.hidden, false);
    assert.deepEqual(api.ensureCounts(), { master: 0, advisor: 0 });
  });

  it('hides the docked header while Admin Fleet or Advisor is open and shows it when the last one closes', () => {
    const { ids, header, api } = mountAdminFleet({ masterOpen: false, advisorOpen: false });
    assert.equal(header.hidden, false);
    api.toggleMaster();
    assert.equal(api.state.masterOpen, true);
    assert.equal(ids.masterPanel.classList.contains('open'), true);
    assert.equal(header.hidden, true);
    api.toggleAdvisor();
    assert.equal(header.hidden, true);
    api.toggleMaster();
    assert.equal(api.state.masterOpen, false);
    assert.equal(ids.masterPanel.classList.contains('open'), false);
    assert.equal(api.state.advisorOpen, true);
    assert.equal(header.hidden, true);
    api.toggleAdvisor();
    assert.equal(api.state.advisorOpen, false);
    assert.equal(ids.advisorPanel.classList.contains('open'), false);
    assert.equal(header.hidden, false);
    assert.deepEqual(api.ensureCounts(), { master: 1, advisor: 1 });
  });

  it('does not hide the dashboard header when the v6 shell is not showing', () => {
    const { ids, header, api } = mountAdminFleet({ masterOpen: false, shellActive: false });
    api.toggleMaster();
    assert.equal(api.state.masterOpen, true);
    assert.equal(ids.masterPanel.classList.contains('open'), true);
    assert.equal(header.hidden, false);
    assert.deepEqual(api.ensureCounts(), { master: 1, advisor: 0 });
  });

  it('a re-rendered header stays hidden while a drawer is open and is shown once both are closed', () => {
    const { G, doc, bar, main, master, advisor } = mountDockDocument();
    master.classList.add('open');
    const first = drawChatHeader(doc, main, 'first');
    G.tcV6TuckAdminControls(doc, true);
    assert.equal(doc.body.classList.contains('v6-shell-active'), true);
    assert.equal(first.parentNode, bar);
    assert.equal(first.hidden, true);
    assert.equal(bar.querySelector('.v6-chat-header'), first);

    // render() drops the docked header, then draws a new one. dockChatHeader
    // does the same when the header in #v6ShellMain is a different node.
    const second = drawChatHeader(doc, main, 'second');
    G.tcV6TuckAdminControls(doc, true);
    assert.equal(first.parentNode, null);
    assert.equal(second.parentNode, bar);
    assert.equal(second.hidden, true);
    assert.equal(bar.querySelector('.v6-chat-header'), second);

    master.classList.remove('open');
    advisor.classList.add('open');
    const third = drawChatHeader(doc, main, 'third');
    G.tcV6TuckAdminControls(doc, true);
    assert.equal(second.parentNode, null);
    assert.equal(third.hidden, true);

    advisor.classList.remove('open');
    const fourth = drawChatHeader(doc, main, 'fourth');
    G.tcV6TuckAdminControls(doc, true);
    assert.equal(third.parentNode, null);
    assert.equal(fourth.parentNode, bar);
    assert.equal(fourth.hidden, false);
    assert.equal(master.classList.contains('open'), false);
    assert.equal(advisor.classList.contains('open'), false);
  });

  it('a sidebar link closes Admin Fleet and Advisor, then opens the hash', () => {
    const both = mountAdminFleet({ masterOpen: true, advisorOpen: true });
    both.header.hidden = true;
    assert.equal(both.api.clickTreeLink('#/projects/tc-lane'), 'routed');
    assert.equal(both.api.state.masterOpen, false);
    assert.equal(both.api.state.advisorOpen, false);
    assert.equal(both.ids.masterPanel.classList.contains('open'), false);
    assert.equal(both.ids.advisorPanel.classList.contains('open'), false);
    assert.equal(both.header.hidden, false);
    assert.deepEqual(both.api.opened, [{
      hash: '#/projects/tc-lane', masterOpen: false, advisorOpen: false
    }]);
    assert.deepEqual(both.api.ensureCounts(), { master: 0, advisor: 0 });

    const masterOnly = mountAdminFleet({ masterOpen: true, advisorOpen: false });
    assert.equal(masterOnly.api.clickTreeLink('#/fleet/ops'), 'routed');
    assert.equal(masterOnly.api.state.masterOpen, false);
    assert.equal(masterOnly.api.state.advisorOpen, false);
    assert.equal(masterOnly.ids.advisorPanel.classList.contains('open'), false);
    assert.deepEqual(masterOnly.api.opened, [{
      hash: '#/fleet/ops', masterOpen: false, advisorOpen: false
    }]);
    assert.deepEqual(masterOnly.api.ensureCounts(), { master: 0, advisor: 0 });

    const neither = mountAdminFleet({ masterOpen: false, advisorOpen: false });
    assert.equal(neither.api.clickTreeLink('#/projects/other'), 'routed');
    assert.equal(neither.api.state.masterOpen, false);
    assert.equal(neither.api.state.advisorOpen, false);
    assert.deepEqual(neither.api.ensureCounts(), { master: 0, advisor: 0 });
  });
});
