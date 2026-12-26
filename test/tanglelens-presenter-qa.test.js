'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const QA_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-presenter-qa.js'), 'utf8');
const SHELL_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

/**
 * Load the presenter console into a sandbox.
 * @returns {object}
 */
function loadQa() {
  const sandbox = { console, URL };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(QA_SRC, sandbox);
  return sandbox;
}

/**
 * A small element the console can build and click.
 * @param {string} tag
 * @returns {object}
 */
function element(tag) {
  const attrs = new Map();
  const listeners = new Map();
  const node = {
    tag,
    attrs,
    children: [],
    parent: null,
    value: '',
    textContent: '',
    firstChild: null,
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatch(type, event) {
      (listeners.get(type) || []).forEach((fn) => fn(event));
    },
    appendChild(child) {
      child.parent = node;
      node.children.push(child);
      node.firstChild = node.children[0] || null;
      return child;
    },
    removeChild(child) {
      node.children = node.children.filter((item) => item !== child);
      node.firstChild = node.children[0] || null;
      child.parent = null;
      return child;
    },
    querySelector(selector) {
      return node.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const all = [node, ...node.children.flatMap((child) => child.querySelectorAll('*'))];
      return all.filter((child) => matches(child, selector));
    },
    closest(selector) {
      let current = node;
      while (current) {
        if (matches(current, selector)) return current;
        current = current.parent;
      }
      return null;
    }
  };
  return node;
}

/**
 * @param {object} node
 * @param {string} selector
 * @returns {boolean}
 */
function matches(node, selector) {
  if (selector === '*') return true;
  if (selector.startsWith('[') && selector.endsWith(']')) {
    const body = selector.slice(1, -1);
    const eq = body.indexOf('=');
    if (eq === -1) return node.attrs.has(body);
    const name = body.slice(0, eq);
    const raw = body.slice(eq + 1).replace(/^"|"$/g, '');
    return node.getAttribute(name) === raw;
  }
  if (selector.startsWith('.')) return false;
  return node.tag === selector;
}

/**
 * @returns {{doc: object, body: object, head: object}}
 */
function documentStub() {
  const body = element('body');
  const head = element('head');
  const byId = new Map();
  const doc = {
    body,
    head,
    createElement: (tag) => element(tag),
    getElementById: (id) => byId.get(id) || null,
    querySelector: (selector) => body.querySelector(selector) || head.querySelector(selector),
    register(id, node) { byId.set(id, node); }
  };
  return { doc, body, head };
}

/**
 * @param {object} [extra]
 * @returns {object}
 */
function verified(extra) {
  return Object.assign({
    id: 'q1',
    participantName: 'Ada',
    question: 'highlight the gate pass rate',
    status: 'pending_review',
    draftAnswerMarkdown: 'Gate pass rate: 16/16.',
    citations: [{ evidenceId: 'metric:gate', type: 'metric', label: 'Gate', url: 'https://example.com/gate?secret=1#frag' }],
    epistemicStatus: 'verified',
    suggestedChartAction: { action: 'highlight_bar', targetChartId: 'chart-gate', targetKey: 'gate', caption: 'private caption' }
  }, extra || {});
}

describe('presenter Q&A projection (#3432)', () => {
  it('groups grounded, drafting, projected, and dismissed rows', () => {
    const qa = loadQa();
    assert.equal(qa.tcPresenterQaClassify(verified()), 'review');
    assert.equal(qa.tcPresenterQaClassify(verified({ epistemicStatus: 'inferred' })), 'review');
    assert.equal(qa.tcPresenterQaClassify(verified({ epistemicStatus: 'unverified', citations: [] })), 'drafting');
    assert.equal(qa.tcPresenterQaClassify(verified({ status: 'approved' })), 'projected');
    assert.equal(qa.tcPresenterQaClassify(verified({ status: 'approved', epistemicStatus: 'unverified', citations: [] })), 'drafting');
    assert.equal(qa.tcPresenterQaClassify(verified({ status: 'dismissed' })), 'dismissed');
  });

  it('maps a chart target and drops a partial one', () => {
    const qa = loadQa();
    const highlight = qa.tcPresenterQaChartHighlight({ targetChartId: 'chart-gate', targetKey: 'gate', caption: 'no' });
    assert.equal(highlight.chartId, 'chart-gate');
    assert.equal(highlight.key, 'gate');
    assert.deepEqual(Object.keys(highlight).sort(), ['chartId', 'key']);
    assert.equal(qa.tcPresenterQaChartHighlight({ targetChartId: 'chart-gate' }), null);
    assert.equal(qa.tcPresenterQaChartHighlight(null), null);
  });

  it('publishes an approved spotlight without the draft field, notes, or private URLs', () => {
    const qa = loadQa();
    const spotlight = qa.tcPresenterQaSpotlight(verified({ status: 'approved' }));
    assert.equal(spotlight.status, 'approved');
    assert.equal(spotlight.answer, 'Gate pass rate: 16/16.');
    assert.equal(Object.prototype.hasOwnProperty.call(spotlight, 'draftAnswerMarkdown'), false);
    assert.equal(spotlight.participantName, 'Ada');
    assert.equal(spotlight.citations[0].url, 'https://example.com/gate');
    assert.equal(spotlight.chartHighlight.chartId, 'chart-gate');
    assert.equal(spotlight.chartHighlight.key, 'gate');
    assert.deepEqual(Object.keys(spotlight.chartHighlight).sort(), ['chartId', 'key']);
    const unnamed = qa.tcPresenterQaSpotlight(verified({ status: 'approved', participantName: '  ' }));
    assert.equal(Object.prototype.hasOwnProperty.call(unnamed, 'participantName'), false);
    assert.equal(qa.tcPresenterQaSpotlight(verified()), null);
    assert.equal(qa.tcPresenterQaSpotlight(verified({ status: 'approved', epistemicStatus: 'unverified', citations: [] })), null);
    const stripped = qa.tcPresenterQaPublicCitation({ evidenceId: 'x', type: 'note', label: 'n', url: 'https://user:pw@10.1.1.1/secret' });
    assert.equal(stripped.url, '');
    assert.equal(qa.tcPresenterQaPublicCitation({ evidenceId: 'x', url: 'javascript:alert(1)' }).url, '');
  });

  it('keeps the current show and adds only the bounded Q&A fields', () => {
    const qa = loadQa();
    const body = qa.tcPresenterQaPublishState({
      sceneIndex: 2,
      spotlight: { chartId: 'chart-gate', key: 'gate' },
      pushedAnswer: { text: 'kept', citations: [], epistemicStatus: 'unverified', sceneId: 's' },
      scenes: [{ id: 's', title: 'Show', notes: 'speaker only', cues: ['say this'] }],
      remoteAddress: '203.0.113.5',
      notes: 'deck note'
    }, { code: 'ABCDEF', status: 'open', qrMode: 'bumper', reportId: 'v6.7.5' }, qa.tcPresenterQaSpotlight(verified({ status: 'approved' })));
    assert.deepEqual(Object.keys(body.state).sort(), ['pushedAnswer', 'qaSession', 'qaSpotlight', 'sceneIndex', 'scenes', 'spotlight']);
    assert.equal(body.state.sceneIndex, 2);
    assert.equal(body.state.qaSession.qrMode, 'bumper');
    assert.equal(body.state.qaSession.status, 'open');
    assert.equal(Object.prototype.hasOwnProperty.call(body.state.qaSession, 'reportId'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(body.state.scenes[0], 'notes'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(body.state.scenes[0], 'cues'), false);
    const blob = JSON.stringify(body);
    assert.equal(blob.includes('draftAnswerMarkdown'), false);
    assert.equal(blob.includes('speaker only'), false);
    assert.equal(blob.includes('203.0.113'), false);
    assert.equal(blob.includes('deck note'), false);
    assert.equal(blob.includes('secret'), false);
  });

  it('puts the operator token on the header and not in a projection', () => {
    const qa = loadQa();
    const headers = qa.tcPresenterQaHeaders('csrf-secret');
    assert.equal(headers['X-CSRF-Token'], 'csrf-secret');
    const body = qa.tcPresenterQaPublishState({ sceneIndex: 0, scenes: [] }, { code: 'ABCDEF', status: 'closed', qrMode: 'hidden' }, null);
    assert.equal(JSON.stringify(body).includes('csrf-secret'), false);
    assert.equal(body.state.qaSpotlight, null);
    assert.equal(body.state.qaSession.status, 'closed');
  });
});

/**
 * Visible text, without walking parent links.
 * @param {object} node
 * @returns {string}
 */
function textOf(node) {
  if (!node) return '';
  return `${node.textContent || ''}${(node.children || []).map((child) => textOf(child)).join('')}`;
}

/** What the server answers while no audience session exists. */
const NO_SESSION = { status: 200, body: { questions: [], code: 'NO_SESSION' } };

/**
 * A browser store that several decks can share, as windows of one browser do.
 * @param {object} [note] - The session note already stored.
 * @returns {{storage: object, note: function(): object|null}}
 */
function sharedStore(note) {
  const key = 'tanglelens-qa-session';
  const held = new Map(note ? [[key, JSON.stringify(note)]] : []);
  return {
    storage: {
      getItem: (name) => (held.has(name) ? held.get(name) : null),
      setItem: (name, value) => { held.set(name, String(value)); },
      removeItem: (name) => { held.delete(name); }
    },
    note: () => (held.has(key) ? JSON.parse(held.get(key)) : null)
  };
}

/**
 * A server with no audience session until a deck opens one. `restart` loses it,
 * because the real server keeps the session in memory only.
 * @returns {{request: function(string, string, object=): Promise<object>, restart: function(): void}}
 */
function qaServer() {
  let open = false;
  return {
    restart: () => { open = false; },
    request: async (method, url, payload) => {
      if (method === 'POST' && url.endsWith('/qa/session')) {
        open = true;
        return { status: 201, body: { code: 'ABCDEF', status: 'open' } };
      }
      if (url.endsWith('/stage-state')) return { status: 200, body: { state: payload.state } };
      return open ? { status: 200, body: { questions: [] } } : NO_SESSION;
    }
  };
}

describe('presenter Q&A console (#3432)', () => {
  /**
   * @param {function(string, string, object=): Promise<object>} request
   * @param {object} [stage]
   * @param {object} [overrides]
   * @returns {Promise<object>}
   */
  async function mount(request, stage, overrides) {
    const qa = loadQa();
    const { doc, body } = documentStub();
    const calls = [];
    const extra = overrides || {};
    let live = stage || { sceneIndex: 0, scenes: [{ id: 's', title: 'Show', notes: 'private' }] };
    const wrapped = async (method, url, payload) => {
      calls.push({ method, url, payload });
      const result = await request(method, url, payload);
      if (result && result.status === 200 && String(url).endsWith('/stage-state')
        && result.body && result.body.state && typeof result.body.state === 'object'
        && !Array.isArray(result.body.state)) {
        live = result.body.state;
      }
      return result;
    };
    const deck = qa.tcCreatePresenterQa(Object.assign({
      document: doc,
      mount: body,
      every() { return 1; },
      cancel() {},
      reportId: 'v6.7.5',
      readStage: async () => live
    }, extra, {
      document: doc,
      mount: body,
      request: wrapped
    }));
    return { qa, deck, calls, body };
  }

  it('opens a session, groups the queue, and never sends an operator note', async () => {
    const { deck, calls, body } = await mount(async (method, url) => {
      if (method === 'POST' && url.endsWith('/qa/session')) {
        return { status: 201, body: { code: 'ABCDEF', url: '/qa/ABCDEF', reportId: 'v6.7.5', status: 'open' } };
      }
      if (method === 'GET') {
        return { status: 200, body: { questions: [verified(), verified({ id: 'q2', question: 'zzzz pineapple', epistemicStatus: 'unverified', citations: [], suggestedChartAction: null, participantName: '', remoteAddress: '203.0.113.9', company: 'Acme' })] } };
      }
      if (method === 'POST' && url.endsWith('/stage-state')) return { status: 200, body: { revision: 1 } };
      return { status: 500, body: {} };
    });
    await deck.toggleSession();
    assert.equal(calls[0].payload.action, 'create');
    assert.equal(calls[0].payload.reportId, 'v6.7.5');
    assert.equal(calls[1].payload.state.qaSession.code, 'ABCDEF');
    assert.equal(calls[1].payload.state.qaSession.qrMode, 'hidden');
    assert.equal(calls[1].payload.state.qaSpotlight, null);
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'review');
    assert.equal(body.querySelector('[data-qa-id="q2"]').getAttribute('data-qa-kind'), 'drafting');
    assert.equal(textOf(body).includes('203.0.113.9'), false);
    assert.equal(textOf(body).includes('Acme'), false);
    const note = body.querySelector('[data-qa-note]');
    note.value = 'speaker-only aside';
    await deck.approveAndProject('q1');
    const moderate = calls.find((call) => call.url.endsWith('/moderate') && call.payload && call.payload.action === 'approve_and_project');
    assert.ok(moderate);
    assert.equal(JSON.stringify(calls).includes('speaker-only aside'), false);
    assert.equal(JSON.stringify(calls).includes('Acme'), false);
  });

  it('projects only the approved card and refuses an edited unverified draft', async () => {
    const questions = [verified()];
    const { deck, calls, body } = await mount(async (method, url, payload) => {
      if (method === 'GET') return { status: 200, body: { questions } };
      if (payload && payload.action === 'edit_draft') {
        const next = verified({ epistemicStatus: 'verified', draftAnswerMarkdown: payload.draftAnswerMarkdown, citations: questions[0].citations });
        return { status: 200, body: { question: next } };
      }
      if (payload && payload.action === 'approve_and_project') {
        return { status: 409, body: { code: 'GROUNDING_REQUIRED' } };
      }
      if (url.endsWith('/stage-state')) return { status: 200, body: {} };
      return { status: 200, body: {} };
    });
    await deck.refresh();
    await deck.editDraft('q1', 'A speaker rewrite.');
    const edit = calls.find((call) => call.payload && call.payload.action === 'edit_draft');
    assert.equal(edit.payload.draftAnswerMarkdown, 'A speaker rewrite.');
    assert.equal(Object.prototype.hasOwnProperty.call(edit.payload, 'citations'), false);
    const stageAfterEdit = calls.filter((call) => call.url.endsWith('/stage-state'));
    assert.equal(stageAfterEdit.length, 0);
    assert.equal(body.querySelector('[data-qa-epistemic]').textContent, 'unverified');
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'drafting');
    await deck.approveAndProject('q1');
    const approve = calls.find((call) => call.payload && call.payload.action === 'approve_and_project');
    assert.equal(approve, undefined);
  });

  it('publishes a grounded approval and clears the spotlight on dismiss', async () => {
    const pending = verified();
    const approved = verified({ status: 'approved' });
    const { deck, calls } = await mount(async (method, url, payload) => {
      if (method === 'GET') return { status: 200, body: { questions: [pending] } };
      if (payload && payload.action === 'approve_and_project') {
        return { status: 200, body: { question: approved } };
      }
      if (payload && payload.action === 'dismiss') {
        return { status: 200, body: { question: verified({ status: 'dismissed' }) } };
      }
      if (url.endsWith('/stage-state')) return { status: 200, body: { state: payload.state } };
      return { status: 500, body: {} };
    });
    await deck.refresh();
    await deck.approveAndProject('q1');
    const projected = calls.find((call) => call.url.endsWith('/stage-state'));
    assert.equal(projected.payload.state.qaSpotlight.id, 'q1');
    assert.equal(projected.payload.state.qaSpotlight.answer, 'Gate pass rate: 16/16.');
    assert.equal(Object.prototype.hasOwnProperty.call(projected.payload.state.qaSpotlight, 'draftAnswerMarkdown'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(projected.payload.state.scenes[0], 'notes'), false);
    await deck.dismiss('q1');
    const cleared = calls.filter((call) => call.url.endsWith('/stage-state')).pop();
    assert.equal(cleared.payload.state.qaSpotlight, null);
  });

  it('retries a rejected dismiss clear without publishing the dismissed card', async () => {
    let dismissedOnServer = false;
    let blockClear = false;
    const { deck, calls, body } = await mount(async (method, url, payload) => {
      if (method === 'GET') {
        const status = dismissedOnServer ? 'dismissed' : 'pending_review';
        return { status: 200, body: { questions: [verified({ status })] } };
      }
      if (payload && payload.action === 'approve_and_project') {
        return { status: 200, body: { question: verified({ status: 'approved' }) } };
      }
      if (payload && payload.action === 'dismiss') {
        dismissedOnServer = true;
        return { status: 200, body: { question: verified({ status: 'dismissed' }) } };
      }
      if (url.endsWith('/stage-state')) {
        return blockClear ? { status: 503, body: {} } : { status: 200, body: { state: payload.state } };
      }
      return { status: 500, body: {} };
    });
    await deck.refresh();
    await deck.approveAndProject('q1');
    blockClear = true;
    const beforeDismiss = calls.length;
    await deck.dismiss('q1');
    const failed = calls.slice(beforeDismiss).filter((call) => call.url.endsWith('/stage-state'));
    assert.equal(failed.length, 1);
    assert.equal(failed[0].payload.state.qaSpotlight, null);
    assert.equal(JSON.stringify(failed[0].payload).includes('Gate pass rate'), false);
    assert.equal(failed[0].payload.state.scenes[0].title, 'Show');
    assert.equal(Object.prototype.hasOwnProperty.call(failed[0].payload.state.scenes[0], 'notes'), false);
    const rejected = body.querySelector('[data-qa-status]').textContent;
    assert.match(rejected, /rejected/);
    assert.equal(rejected.includes('Card dismissed'), false);
    await deck.refresh();
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'dismissed');
    assert.equal(body.querySelector('[data-qa-retry-clear]').getAttribute('data-qa-pending-clear'), 'q1');
    blockClear = false;
    const moderates = () => calls.filter((call) => call.payload && call.payload.action === 'dismiss').length;
    assert.equal(moderates(), 1);
    await deck.retryClear();
    assert.equal(moderates(), 1);
    const retried = calls.filter((call) => call.url.endsWith('/stage-state')).pop();
    assert.equal(retried.payload.state.qaSpotlight, null);
    assert.equal(JSON.stringify(retried.payload).includes('Gate pass rate'), false);
    assert.equal(body.querySelector('[data-qa-status]').textContent, 'Card dismissed.');
    assert.equal(body.querySelector('[data-qa-retry-clear]').getAttribute('data-qa-pending-clear'), '');
  });

  it('keeps an unsaved draft and operator note across a poll', async () => {
    const { deck, calls, body } = await mount(async (method) => {
      if (method === 'GET') return { status: 200, body: { questions: [verified()] } };
      return { status: 500, body: {} };
    });
    await deck.refresh();
    body.querySelector('[data-qa-editor]').value = 'still typing';
    body.querySelector('[data-qa-note]').value = 'speaker-only aside';
    await deck.refresh();
    assert.equal(body.querySelector('[data-qa-editor]').value, 'still typing');
    assert.equal(body.querySelector('[data-qa-note]').value, 'speaker-only aside');
    assert.equal(JSON.stringify(calls).includes('speaker-only aside'), false);
    assert.equal(JSON.stringify(calls).includes('still typing'), false);
  });

  it('does not claim success when a 200 omits or mismatches the Q&A fields', async () => {
    let mode = 'strip';
    const { deck, calls, body } = await mount(async (method, url, payload) => {
      if (method === 'GET') {
        const status = mode === 'stale' ? 'dismissed' : 'pending_review';
        return { status: 200, body: { questions: [verified({ status })] } };
      }
      if (payload && payload.action === 'approve_and_project') {
        return { status: 200, body: { question: verified({ status: 'approved' }) } };
      }
      if (payload && payload.action === 'dismiss') {
        mode = 'stale';
        return { status: 200, body: { question: verified({ status: 'dismissed' }) } };
      }
      if (url.endsWith('/stage-state')) {
        if (mode === 'echo') return { status: 200, body: { state: payload.state } };
        if (mode === 'stale') {
          return {
            status: 200,
            body: { state: Object.assign({}, payload.state, { qaSpotlight: { id: 'q1', status: 'approved', answer: 'still live' } }) }
          };
        }
        return { status: 200, body: { state: { sceneIndex: 0, scenes: [] } } };
      }
      return { status: 500, body: {} };
    });
    await deck.refresh();
    await deck.approveAndProject('q1');
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'review');
    assert.equal(body.querySelector('[data-qa-status]').textContent.includes('on the stage'), false);
    mode = 'echo';
    await deck.approveAndProject('q1');
    assert.match(body.querySelector('[data-qa-status]').textContent, /on the stage/);
    await deck.dismiss('q1');
    assert.equal(body.querySelector('[data-qa-status]').textContent.includes('Card dismissed'), false);
    assert.equal(body.querySelector('[data-qa-retry-clear]').getAttribute('data-qa-pending-clear'), 'q1');
    const last = calls.filter((call) => call.url.endsWith('/stage-state')).pop();
    assert.equal(last.payload.state.qaSpotlight, null);
    assert.equal(JSON.stringify(last.payload).includes('still live'), false);
  });

  it('does not claim a projection when the stage write rejects', async () => {
    const { deck, body } = await mount(async (method, url, payload) => {
      if (method === 'GET') return { status: 200, body: { questions: [verified()] } };
      if (payload && payload.action === 'approve_and_project') {
        return { status: 200, body: { question: verified({ status: 'approved' }) } };
      }
      if (url.endsWith('/stage-state')) throw new Error('offline');
      return { status: 500, body: {} };
    });
    await deck.refresh();
    await deck.approveAndProject('q1');
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'review');
    const status = body.querySelector('[data-qa-status]').textContent;
    assert.match(status, /rejected|did not answer/);
    assert.equal(status.includes('on the stage'), false);
  });

  it('prefers the current report id and keeps a storage failure visible', async () => {
    const qa = loadQa();
    const key = 'tanglelens-qa-session';
    const saved = {};
    saved[key] = JSON.stringify({ code: 'OLDCOD', status: 'open', reportId: 'stale-report', qrMode: 'corner' });
    const storage = {
      getItem(name) { return Object.prototype.hasOwnProperty.call(saved, name) ? saved[name] : null; },
      setItem() { throw new Error('QuotaExceededError'); },
      removeItem() { throw new Error('QuotaExceededError'); }
    };
    const calls = [];
    const { doc, body } = documentStub();
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      storage,
      reportId: 'v6.7.5',
      every() { return 1; },
      cancel() {},
      readStage: async () => ({ sceneIndex: 0, scenes: [] }),
      request: async (method, url, payload) => {
        calls.push({ method, url, payload });
        if (method === 'POST' && String(url).endsWith('/qa/session')) {
          return { status: 201, body: { code: 'ABCDEF', status: 'open' } };
        }
        if (String(url).endsWith('/stage-state')) return { status: 200, body: { state: payload.state } };
        if (method === 'GET') return { status: 404, body: { code: 'NO_SESSION' } };
        return { status: 500, body: {} };
      }
    });
    assert.equal(body.querySelector('[data-qa-report]').value, 'v6.7.5');
    assert.equal(body.querySelector('[data-qa-session]').textContent.includes('OLDCOD'), false);
    assert.equal(body.querySelector('[data-qa-qr-mode="corner"]').getAttribute('aria-pressed'), 'true');
    const kept = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      storage: {
        getItem(name) { return Object.prototype.hasOwnProperty.call(saved, name) ? saved[name] : null; },
        setItem() {},
        removeItem() {}
      },
      reportId: '',
      every() { return 1; },
      cancel() {},
      request: async () => ({ status: 404, body: {} })
    });
    assert.ok(kept);
    const reports = body.querySelectorAll('[data-qa-report]');
    assert.equal(reports[reports.length - 1].value, 'stale-report');
    const sessions = body.querySelectorAll('[data-qa-session]');
    assert.equal(sessions[sessions.length - 1].textContent.includes('OLDCOD'), true);
    await deck.toggleSession();
    assert.equal(calls[0].payload.action, 'create');
    assert.equal(calls[0].payload.reportId, 'v6.7.5');
    const status = body.querySelector('[data-qa-status]').textContent;
    assert.match(status, /refused to store/);
    assert.equal(status.includes('on the stage'), false);
  });

  it('keeps a relay rejection visible and does not claim the card is on stage', async () => {
    const approved = verified({ status: 'approved' });
    const { deck, calls, body } = await mount(async (method, url, payload) => {
      if (method === 'GET') return { status: 200, body: { questions: [verified()] } };
      if (payload && payload.action === 'approve_and_project') {
        return { status: 200, body: { question: approved } };
      }
      if (url.endsWith('/stage-state')) return { status: 503, body: { code: 'RELAY_DOWN' } };
      return { status: 500, body: {} };
    });
    await deck.refresh();
    await deck.approveAndProject('q1');
    const projected = calls.find((call) => call.url.endsWith('/stage-state'));
    assert.ok(projected);
    assert.equal(projected.payload.state.qaSpotlight.id, 'q1');
    assert.equal(projected.payload.state.scenes[0].title, 'Show');
    assert.equal(Object.prototype.hasOwnProperty.call(projected.payload.state.scenes[0], 'notes'), false);
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'review');
    const status = body.querySelector('[data-qa-status]').textContent;
    assert.match(status, /rejected/);
    assert.equal(status.includes('on the stage'), false);
  });

  it('does not call the relay when approval fails, and a later publish keeps the show', async () => {
    const stage = {
      sceneIndex: 4,
      spotlight: { chartId: 'chart-gate', key: 'gate' },
      pushedAnswer: { text: 'kept', citations: [], epistemicStatus: 'unverified', sceneId: 's' },
      scenes: [{ id: 's', title: 'Show', headline: 'Live', notes: 'private', cues: ['say this'] }]
    };
    let approve = true;
    const { deck, calls, body } = await mount(async (method, url, payload) => {
      if (method === 'GET') return { status: 200, body: { questions: [verified()] } };
      if (payload && payload.action === 'approve_and_project') {
        if (approve) return { status: 409, body: { code: 'GROUNDING_REQUIRED' } };
        return { status: 200, body: { question: verified({ status: 'approved' }) } };
      }
      if (url.endsWith('/stage-state')) return { status: 200, body: { state: payload.state } };
      return { status: 500, body: {} };
    }, stage);
    await deck.refresh();
    await deck.approveAndProject('q1');
    assert.equal(calls.some((call) => String(call.url).endsWith('/stage-state')), false);
    assert.equal(body.querySelector('[data-qa-status]').textContent.includes('on the stage'), false);
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'review');
    approve = false;
    await deck.approveAndProject('q1');
    const projected = calls.find((call) => String(call.url).endsWith('/stage-state'));
    assert.ok(projected);
    assert.equal(projected.payload.state.sceneIndex, 4);
    assert.equal(projected.payload.state.spotlight.key, 'gate');
    assert.equal(projected.payload.state.pushedAnswer.text, 'kept');
    assert.equal(projected.payload.state.scenes[0].headline, 'Live');
    assert.equal(Object.prototype.hasOwnProperty.call(projected.payload.state.scenes[0], 'notes'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(projected.payload.state.scenes[0], 'cues'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(projected.payload.state, 'remoteAddress'), false);
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'projected');
    assert.match(body.querySelector('[data-qa-status]').textContent, /on the stage/);
  });

  it('changes the QR mode without opening the dashboard', async () => {
    const { deck, calls, body } = await mount(async (method, url) => {
      if (method === 'POST' && url.endsWith('/qa/session')) {
        return { status: 201, body: { code: 'ABCDEF', status: 'open' } };
      }
      if (method === 'GET') return { status: 200, body: { questions: [] } };
      return { status: 200, body: {} };
    });
    await deck.toggleSession();
    await deck.setQrMode('corner');
    const modes = calls.filter((call) => call.url.endsWith('/stage-state')).map((call) => call.payload.state.qaSession.qrMode);
    assert.deepEqual(modes, ['hidden', 'corner']);
    assert.equal(JSON.stringify(body.querySelector('[data-qa-session]').textContent).includes('dashboard'), false);
    await deck.setQrMode('nope');
    const last = calls.filter((call) => call.url.endsWith('/stage-state')).pop();
    assert.equal(last.payload.state.qaSession.qrMode, 'hidden');
  });

  it('forgets a stored code when the server has no session', async () => {
    const qa = loadQa();
    const key = 'tanglelens-qa-session';
    const saved = {};
    saved[key] = JSON.stringify({ code: 'ABCDEF', status: 'open', reportId: 'v6.7.5', qrMode: 'corner' });
    const storage = {
      getItem(name) { return Object.prototype.hasOwnProperty.call(saved, name) ? saved[name] : null; },
      setItem(name, value) { saved[name] = value; },
      removeItem(name) { delete saved[name]; }
    };
    const { doc, body } = documentStub();
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      storage,
      request: async () => ({ status: 404, body: { code: 'NO_SESSION' } }),
      every() { return 1; },
      cancel() {}
    });
    await deck.refresh();
    assert.equal(Object.prototype.hasOwnProperty.call(saved, key), false);
    assert.equal(body.querySelector('[data-qa-session]').textContent.includes('ABCDEF'), false);
  });

  it('keeps a QR mode picked before any session, through polls and a reload (#3961)', async () => {
    const { storage, note } = sharedStore();
    const { deck, body } = await mount(async () => NO_SESSION, null, { storage });
    await deck.refresh();
    await deck.setQrMode('corner');
    assert.match(body.querySelector('[data-qa-status]').textContent, /^QR mode is saved\./);
    await deck.refresh();
    await deck.refresh();
    assert.equal(note() && note().qrMode, 'corner');
    const reloaded = await mount(async () => NO_SESSION, null, { storage });
    assert.equal(reloaded.body.querySelector('[data-qa-qr-mode="corner"]').getAttribute('aria-pressed'), 'true');
  });

  it('forgets a code it stored itself once the server has lost the session (#3961)', async () => {
    const { storage, note } = sharedStore();
    const server = qaServer();
    const { deck, body } = await mount(server.request, null, { storage });
    await deck.toggleSession();
    await deck.refresh();
    assert.equal(note() && note().code, 'ABCDEF');
    server.restart();
    await deck.refresh();
    assert.equal(note(), null);
    assert.equal(body.querySelector('[data-qa-session]').textContent, 'No audience session is open.');
  });

  it('forgets a dead code for another report, then leaves what another window stores (#3961)', async () => {
    const { storage, note } = sharedStore({ code: 'OLDCOD', status: 'open', reportId: 'stale-report', qrMode: 'hidden' });
    const { deck } = await mount(async () => NO_SESSION, null, { storage });
    await deck.refresh();
    assert.equal(note(), null);
    const other = await mount(async () => NO_SESSION, null, { storage });
    await other.deck.setQrMode('corner');
    await deck.refresh();
    assert.equal(note() && note().qrMode, 'corner');
  });

  it('does not delete a code another window stored while this poll was out (#3961)', async () => {
    const { storage, note } = sharedStore();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const idle = await mount(async () => { await gate; return NO_SESSION; }, null, { storage });
    const late = idle.deck.refresh();
    const opener = await mount(qaServer().request, null, { storage });
    await opener.deck.toggleSession();
    release();
    await late;
    assert.equal(note() && note().code, 'ABCDEF');
  });

  it('keeps the session it just opened when an idle poll answers late (#3961)', async () => {
    const { storage, note } = sharedStore();
    const server = qaServer();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let late = null;
    const { deck, body } = await mount(async (method, url, payload) => {
      const answer = await server.request(method, url, payload);
      if (answer === NO_SESSION) await gate;
      if (url.endsWith('/stage-state')) {
        release();
        await late;
      }
      return answer;
    }, null, { storage });
    late = deck.refresh();
    await deck.toggleSession();
    assert.equal(note() && note().code, 'ABCDEF');
    assert.match(body.querySelector('[data-qa-session]').textContent, /ABCDEF is open/);
    assert.match(body.querySelector('[data-qa-status]').textContent, /ABCDEF is on the stage/);
  });

  it('uses the page request for writes and keeps the token out of the body', async () => {
    const qa = loadQa();
    const seen = [];
    qa.tcCsrfToken = () => 'csrf-secret';
    qa.fetch = (url, init) => {
      seen.push({ url: String(url), init });
      const target = String(url);
      if (target.endsWith('/stage-state') && init.method === 'GET') {
        return Promise.resolve({
          status: 200,
          json() { return Promise.resolve({ state: { sceneIndex: 0, scenes: [{ id: 's', title: 'Show', notes: 'private' }] } }); }
        });
      }
      if (target.endsWith('/qa/session')) {
        return Promise.resolve({ status: 201, json() { return Promise.resolve({ code: 'ABCDEF', status: 'open' }); } });
      }
      if (target.endsWith('/qa/queue')) {
        return Promise.resolve({ status: 200, json() { return Promise.resolve({ questions: [] }); } });
      }
      return Promise.resolve({ status: 200, json() { return Promise.resolve({ revision: 1 }); } });
    };
    const { doc, body } = documentStub();
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      every() { return 1; },
      cancel() {},
      reportId: 'v6.7.5'
    });
    await deck.toggleSession();
    const post = seen.find((call) => call.init.method === 'POST' && call.url.endsWith('/stage-state'));
    assert.ok(post);
    assert.equal(post.init.credentials, 'same-origin');
    assert.equal(post.init.headers['X-CSRF-Token'], 'csrf-secret');
    assert.equal(String(post.init.body).includes('csrf-secret'), false);
    assert.equal(String(post.init.body).includes('private'), false);
    assert.equal(JSON.parse(post.init.body).state.qaSession.code, 'ABCDEF');
    assert.equal(JSON.parse(post.init.body).state.qaSession.qrMode, 'hidden');
    const read = seen.find((call) => call.init.method === 'GET');
    assert.ok(read);
    assert.equal(read.init.headers['X-CSRF-Token'], undefined);
  });

  it('clears a reloaded canonical card and keeps the chart spotlight', async () => {
    const approved = verified({ status: 'approved' });
    const first = await mount(async (method, url, payload) => {
      if (method === 'GET') return { status: 200, body: { questions: [verified()] } };
      if (payload && payload.action === 'approve_and_project') {
        return { status: 200, body: { question: approved } };
      }
      if (url.endsWith('/stage-state')) return { status: 200, body: { state: payload.state } };
      return { status: 500, body: {} };
    });
    await first.deck.refresh();
    await first.deck.approveAndProject('q1');
    const projected = first.calls.find((call) => String(call.url).endsWith('/stage-state'));
    assert.equal(projected.payload.state.qaSpotlight.id, 'q1');

    let reads = 0;
    const shown = {
      sceneIndex: 2,
      spotlight: { chartId: 'chart-gate', key: 'gate' },
      pushedAnswer: { text: 'kept', citations: [], epistemicStatus: 'unverified', sceneId: 's' },
      scenes: [{ id: 's', title: 'Show', notes: 'private' }],
      qaSpotlight: { id: 'q1', status: 'approved', answer: 'Gate pass rate: 16/16.' }
    };
    const replaced = {
      sceneIndex: 9,
      spotlight: { chartId: 'chart-other', key: 'nope' },
      scenes: [{ id: 's', title: 'Other' }],
      qaSpotlight: { id: 'other', status: 'approved', answer: 'someone else' }
    };
    const reloaded = await mount(async (method, url, payload) => {
      if (method === 'GET') return { status: 200, body: { questions: [approved] } };
      if (payload && payload.action === 'dismiss') {
        return { status: 200, body: { question: verified({ status: 'dismissed' }) } };
      }
      if (url.endsWith('/stage-state')) return { status: 200, body: { state: payload.state } };
      return { status: 500, body: {} };
    }, null, {
      readStage: async () => {
        reads += 1;
        return reads === 1 ? shown : replaced;
      }
    });
    await reloaded.deck.refresh();
    assert.equal(reloaded.body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'review');
    await reloaded.deck.dismiss('q1');
    assert.equal(reads, 1);
    const cleared = reloaded.calls.filter((call) => String(call.url).endsWith('/stage-state')).pop();
    assert.ok(cleared);
    assert.equal(cleared.payload.state.qaSpotlight, null);
    assert.equal(cleared.payload.state.sceneIndex, 2);
    assert.equal(cleared.payload.state.spotlight.chartId, 'chart-gate');
    assert.equal(cleared.payload.state.spotlight.key, 'gate');
    assert.equal(cleared.payload.state.pushedAnswer.text, 'kept');
    assert.equal(Object.prototype.hasOwnProperty.call(cleared.payload.state.scenes[0], 'notes'), false);
    assert.equal(reloaded.body.querySelector('[data-qa-status]').textContent, 'Card dismissed.');
  });

  it('does not clear a stage that is showing a different card or none', async () => {
    const approved = verified({ status: 'approved' });
    const handler = async (method, url, payload) => {
      if (method === 'GET') return { status: 200, body: { questions: [approved] } };
      if (payload && payload.action === 'dismiss') {
        return { status: 200, body: { question: verified({ status: 'dismissed' }) } };
      }
      if (url.endsWith('/stage-state')) return { status: 200, body: { state: payload.state } };
      return { status: 500, body: {} };
    };
    const other = await mount(handler, {
      sceneIndex: 1,
      spotlight: { chartId: 'chart-other', key: 'keep' },
      scenes: [{ id: 's', title: 'Show' }],
      qaSpotlight: { id: 'q9', status: 'approved', answer: 'leave this up' }
    });
    await other.deck.refresh();
    await other.deck.dismiss('q1');
    assert.equal(other.calls.some((call) => String(call.url).endsWith('/stage-state')), false);
    assert.equal(other.body.querySelector('[data-qa-status]').textContent, 'Card dismissed.');
    assert.equal(other.body.querySelector('[data-qa-retry-clear]').getAttribute('data-qa-pending-clear'), '');

    const absent = await mount(handler, {
      sceneIndex: 1,
      spotlight: { chartId: 'chart-other', key: 'keep' },
      scenes: [{ id: 's', title: 'Show' }]
    });
    await absent.deck.refresh();
    await absent.deck.dismiss('q1');
    assert.equal(absent.calls.some((call) => String(call.url).endsWith('/stage-state')), false);
    assert.equal(absent.body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'dismissed');
  });

  it('closes a foreign session only after the operator asks, then opens this report', async () => {
    const qa = loadQa();
    const key = 'tanglelens-qa-session';
    const saved = {};
    saved[key] = JSON.stringify({ code: 'OLDCOD', status: 'open', reportId: 'stale-report', qrMode: 'corner' });
    const storage = {
      getItem(name) { return Object.prototype.hasOwnProperty.call(saved, name) ? saved[name] : null; },
      setItem(name, value) { saved[name] = value; },
      removeItem(name) { delete saved[name]; }
    };
    const calls = [];
    let creates = 0;
    const { doc, body } = documentStub();
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      storage,
      reportId: 'v6.7.5',
      every() { return 1; },
      cancel() {},
      readStage: async () => ({
        sceneIndex: 4,
        spotlight: { chartId: 'chart-gate', key: 'gate' },
        pushedAnswer: { text: 'kept', citations: [], epistemicStatus: 'unverified', sceneId: 's' },
        scenes: [{ id: 's', title: 'Show', headline: 'Live', notes: 'private', cues: ['say this'] }],
        qaSession: { code: 'ORPHAN', status: 'open', qrMode: 'bumper' },
        qaSpotlight: { id: 'q9', status: 'approved', answer: 'leave this', question: 'other', citations: [], epistemicStatus: 'verified' }
      }),
      request: async (method, url, payload) => {
        calls.push({ method, url, payload });
        if (payload && payload.action === 'close') return { status: 200, body: { status: 'closed' } };
        if (payload && payload.action === 'create') {
          creates += 1;
          if (creates === 1) return { status: 409, body: { code: 'SESSION_OPEN' } };
          return { status: 201, body: { code: 'NEWCOD', status: 'open' } };
        }
        if (String(url).endsWith('/stage-state')) return { status: 200, body: { state: payload.state } };
        if (method === 'GET') return { status: 200, body: { questions: [] } };
        return { status: 500, body: {} };
      }
    });
    assert.equal(body.querySelector('[data-qa-session]').textContent.includes('OLDCOD'), false);
    assert.equal(body.querySelector('[data-qa-qr-mode="corner"]').getAttribute('aria-pressed'), 'true');
    await deck.toggleSession();
    assert.equal(creates, 1);
    assert.equal(calls[0].payload.action, 'create');
    assert.equal(calls[0].payload.reportId, 'v6.7.5');
    assert.equal(calls.some((call) => call.payload && call.payload.action === 'close'), false);
    assert.equal(calls.some((call) => String(call.url).endsWith('/stage-state')), false);
    const recover = body.querySelector('[data-qa-recover]');
    assert.equal(recover.textContent, 'Close existing audience session');
    assert.equal(recover.getAttribute('data-qa-recovering'), '1');
    assert.equal(recover.getAttribute('aria-hidden'), 'false');
    assert.equal(body.querySelector('[data-qa-status]').textContent, 'An audience session is already open. Close it before opening this report.');
    await deck.closeExistingSession();
    const closed = calls.filter((call) => call.payload && call.payload.action === 'close');
    assert.equal(closed.length, 1);
    assert.equal(Object.keys(closed[0].payload).length, 1);
    assert.equal(creates, 1);
    const posted = calls.filter((call) => String(call.url).endsWith('/stage-state'));
    assert.equal(posted.length, 1);
    assert.equal(posted[0].payload.state.qaSession, null);
    assert.equal(posted[0].payload.state.qaSpotlight.id, 'q9');
    assert.equal(posted[0].payload.state.qaSpotlight.status, 'approved');
    assert.equal(posted[0].payload.state.sceneIndex, 4);
    assert.equal(posted[0].payload.state.spotlight.chartId, 'chart-gate');
    assert.equal(posted[0].payload.state.spotlight.key, 'gate');
    assert.equal(posted[0].payload.state.pushedAnswer.text, 'kept');
    assert.equal(posted[0].payload.state.scenes[0].headline, 'Live');
    assert.equal(Object.prototype.hasOwnProperty.call(posted[0].payload.state.scenes[0], 'notes'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(posted[0].payload.state.scenes[0], 'cues'), false);
    assert.equal(JSON.stringify(posted[0].payload).includes('ORPHAN'), false);
    assert.equal(recover.getAttribute('data-qa-recovering'), '');
    assert.equal(body.querySelector('[data-qa-status]').textContent, 'The existing audience session is closed. Open audience questions to use this report.');
    const stored = JSON.parse(saved[key]);
    assert.equal(stored.code, '');
    assert.equal(stored.status, 'closed');
    assert.equal(stored.reportId, 'v6.7.5');
    await deck.toggleSession();
    assert.equal(creates, 2);
    const second = calls.filter((call) => call.payload && call.payload.action === 'create').pop();
    assert.equal(second.payload.reportId, 'v6.7.5');
    assert.equal(body.querySelector('[data-qa-session]').textContent.includes('NEWCOD'), true);
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'close').length, 1);
  });

  it('recovers an open session after storage could not be read', async () => {
    const qa = loadQa();
    const key = 'tanglelens-qa-session';
    const saved = {};
    const storage = {
      getItem() { throw new Error('SecurityError'); },
      setItem(name, value) { saved[name] = value; },
      removeItem(name) { delete saved[name]; }
    };
    const calls = [];
    let creates = 0;
    const { doc, body } = documentStub();
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      storage,
      reportId: 'v6.7.5',
      every() { return 1; },
      cancel() {},
      readStage: async () => ({ sceneIndex: 0, scenes: [{ id: 's', title: 'Show' }] }),
      request: async (method, url, payload) => {
        calls.push({ method, url, payload });
        if (payload && payload.action === 'close') return { status: 200, body: { status: 'closed' } };
        if (payload && payload.action === 'create') {
          creates += 1;
          if (creates === 1) return { status: 409, body: { code: 'SESSION_OPEN' } };
          return { status: 201, body: { code: 'NEWCOD', status: 'open' } };
        }
        if (String(url).endsWith('/stage-state')) return { status: 200, body: { state: payload.state } };
        if (method === 'GET') return { status: 200, body: { questions: [] } };
        return { status: 500, body: {} };
      }
    });
    await deck.toggleSession();
    assert.equal(calls.some((call) => call.payload && call.payload.action === 'close'), false);
    assert.equal(body.querySelector('[data-qa-recover]').textContent, 'Close existing audience session');
    await deck.closeExistingSession();
    assert.equal(creates, 1);
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'close').length, 1);
    assert.equal(JSON.parse(saved[key]).status, 'closed');
    await deck.toggleSession();
    assert.equal(creates, 2);
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'create').pop().payload.reportId, 'v6.7.5');
    assert.equal(body.querySelector('[data-qa-session]').textContent.includes('NEWCOD'), true);
  });

  it('retries a recovery stage update without claiming the session closed', async () => {
    const qa = loadQa();
    const calls = [];
    let mode = 'reject';
    const stage = {
      sceneIndex: 4,
      spotlight: { chartId: 'chart-gate', key: 'gate' },
      pushedAnswer: { text: 'kept', citations: [], epistemicStatus: 'unverified', sceneId: 's' },
      scenes: [{ id: 's', title: 'Show', headline: 'Live', notes: 'private' }],
      qaSession: { code: 'ORPHAN', status: 'open', qrMode: 'bumper' },
      qaSpotlight: { id: 'q9', status: 'approved', answer: 'leave this', question: 'other', citations: [], epistemicStatus: 'verified' }
    };
    const { doc, body } = documentStub();
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      reportId: 'v6.7.5',
      every() { return 1; },
      cancel() {},
      readStage: async () => stage,
      request: async (method, url, payload) => {
        calls.push({ method, url, payload });
        if (payload && payload.action === 'create') return { status: 409, body: { code: 'SESSION_OPEN' } };
        if (payload && payload.action === 'close') return { status: 200, body: { status: 'closed' } };
        if (String(url).endsWith('/stage-state')) {
          if (mode === 'reject') return { status: 503, body: {} };
          if (mode === 'stale') {
            return {
              status: 200,
              body: {
                state: {
                  sceneIndex: 4,
                  spotlight: stage.spotlight,
                  scenes: [{ id: 's', title: 'Show', headline: 'Live' }],
                  qaSession: { code: 'ORPHAN', status: 'open', qrMode: 'bumper' },
                  qaSpotlight: stage.qaSpotlight
                }
              }
            };
          }
          return { status: 200, body: { state: payload.state } };
        }
        return { status: 500, body: {} };
      }
    });
    await deck.toggleSession();
    await deck.closeExistingSession();
    const attempt = calls.filter((call) => String(call.url).endsWith('/stage-state')).pop();
    assert.equal(attempt.payload.state.qaSession, null);
    assert.equal(attempt.payload.state.qaSpotlight.id, 'q9');
    assert.equal(attempt.payload.state.spotlight.key, 'gate');
    const failed = body.querySelector('[data-qa-status]').textContent;
    assert.match(failed, /rejected|unchanged|did not answer/);
    assert.equal(failed.includes('is closed'), false);
    assert.equal(body.querySelector('[data-qa-recover]').textContent, 'Retry closing the stage session');
    mode = 'stale';
    await deck.toggleSession();
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'close').length, 1);
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'create').length, 1);
    assert.equal(body.querySelector('[data-qa-status]').textContent.includes('is closed'), false);
    mode = 'echo';
    await deck.closeExistingSession();
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'close').length, 1);
    const posted = calls.filter((call) => String(call.url).endsWith('/stage-state')).pop();
    assert.equal(posted.payload.state.qaSession, null);
    assert.equal(posted.payload.state.qaSpotlight.id, 'q9');
    assert.equal(posted.payload.state.sceneIndex, 4);
    assert.equal(posted.payload.state.pushedAnswer.text, 'kept');
    assert.equal(Object.prototype.hasOwnProperty.call(posted.payload.state.scenes[0], 'notes'), false);
    assert.equal(body.querySelector('[data-qa-status]').textContent, 'The existing audience session is closed. Open audience questions to use this report.');
    assert.equal(body.querySelector('[data-qa-recover]').getAttribute('data-qa-recovering'), '');
  });

  it('does not offer recovery while this deck still has an audience code', async () => {
    const qa = loadQa();
    const key = 'tanglelens-qa-session';
    const saved = {};
    saved[key] = JSON.stringify({ code: 'ABCDEF', status: 'closed', reportId: 'v6.7.5', qrMode: 'hidden' });
    const calls = [];
    const { doc, body } = documentStub();
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      storage: {
        getItem(name) { return Object.prototype.hasOwnProperty.call(saved, name) ? saved[name] : null; },
        setItem() {},
        removeItem() {}
      },
      reportId: 'v6.7.5',
      every() { return 1; },
      cancel() {},
      request: async (method, url, payload) => {
        calls.push({ method, url, payload });
        if (payload && payload.action === 'create') return { status: 409, body: { code: 'SESSION_OPEN' } };
        return { status: 500, body: {} };
      }
    });
    await deck.toggleSession();
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'close').length, 0);
    assert.equal(body.querySelector('[data-qa-recover]').getAttribute('data-qa-recovering'), '');
    assert.equal(body.querySelector('[data-qa-recover]').textContent, '');
    assert.equal(body.querySelector('[data-qa-status]').textContent, 'An audience session is already open.');
    await deck.closeExistingSession();
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'close').length, 0);
  });

  it('keeps the newer queue when an older refresh finishes later', async () => {
    let releaseFirst;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });
    let gets = 0;
    const { deck, body } = await mount(async (method) => {
      if (method !== 'GET') return { status: 500, body: {} };
      gets += 1;
      if (gets === 1) {
        await gate;
        return { status: 200, body: { questions: [verified({ id: 'old', question: 'older question' })] } };
      }
      return { status: 200, body: { questions: [verified({ id: 'new', question: 'newer question' })] } };
    });
    const first = deck.refresh();
    await deck.refresh();
    assert.equal(body.querySelector('[data-qa-question]').textContent, 'newer question');
    assert.equal(body.querySelector('[data-qa-id="old"]'), null);
    releaseFirst();
    await first;
    assert.equal(body.querySelector('[data-qa-id="new"]') != null, true);
    assert.equal(body.querySelector('[data-qa-id="old"]'), null);
    assert.equal(body.querySelector('[data-qa-question]').textContent, 'newer question');
  });

  it('does not let a stale poll restore a card that was just dismissed', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let gets = 0;
    const { deck, body, calls } = await mount(async (method, url, payload) => {
      if (method === 'GET') {
        gets += 1;
        if (gets === 1) return { status: 200, body: { questions: [verified()] } };
        await gate;
        return { status: 200, body: { questions: [verified({ question: 'stale pending' })] } };
      }
      if (payload && payload.action === 'dismiss') {
        return { status: 200, body: { question: verified({ status: 'dismissed' }) } };
      }
      return { status: 500, body: {} };
    });
    await deck.refresh();
    const hung = deck.refresh();
    await deck.dismiss('q1');
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'dismissed');
    assert.equal(calls.some((call) => String(call.url).endsWith('/stage-state')), false);
    release();
    await hung;
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'dismissed');
    assert.equal(body.querySelector('[data-qa-question]').textContent, 'highlight the gate pass rate');
  });

  it('retries a known-session stage close without a second backend close', async () => {
    const qa = loadQa();
    const key = 'tanglelens-qa-session';
    const saved = {};
    saved[key] = JSON.stringify({ code: 'ABCDEF', status: 'open', reportId: 'v6.7.5', qrMode: 'hidden' });
    const calls = [];
    let mode = 'reject';
    const stage = {
      sceneIndex: 4,
      spotlight: { chartId: 'chart-gate', key: 'gate' },
      pushedAnswer: { text: 'kept', citations: [], epistemicStatus: 'unverified', sceneId: 's' },
      scenes: [{ id: 's', title: 'Show', headline: 'Live', notes: 'private' }],
      qaSession: { code: 'ABCDEF', status: 'open', qrMode: 'hidden' },
      qaSpotlight: { id: 'q9', status: 'approved', answer: 'leave this', question: 'other', citations: [], epistemicStatus: 'verified' }
    };
    const { doc, body } = documentStub();
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      storage: {
        getItem(name) { return Object.prototype.hasOwnProperty.call(saved, name) ? saved[name] : null; },
        setItem(name, value) { saved[name] = value; },
        removeItem(name) { delete saved[name]; }
      },
      reportId: 'v6.7.5',
      every() { return 1; },
      cancel() {},
      readStage: async () => stage,
      request: async (method, url, payload) => {
        calls.push({ method, url, payload });
        if (payload && payload.action === 'close') return { status: 200, body: { code: 'ABCDEF', status: 'closed' } };
        if (String(url).endsWith('/stage-state')) {
          if (mode === 'reject') return { status: 503, body: {} };
          if (mode === 'stale') {
            return {
              status: 200,
              body: {
                state: {
                  sceneIndex: 4,
                  spotlight: stage.spotlight,
                  scenes: [{ id: 's', title: 'Show', headline: 'Live' }],
                  qaSession: { code: 'ABCDEF', status: 'open', qrMode: 'hidden' },
                  qaSpotlight: null
                }
              }
            };
          }
          return { status: 200, body: { state: payload.state } };
        }
        return { status: 500, body: {} };
      }
    });
    await deck.toggleSession();
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'close').length, 1);
    const attempt = calls.filter((call) => String(call.url).endsWith('/stage-state')).pop();
    assert.equal(attempt.payload.state.qaSession, null);
    assert.equal(attempt.payload.state.qaSpotlight.id, 'q9');
    assert.equal(attempt.payload.state.spotlight.key, 'gate');
    assert.equal(attempt.payload.state.sceneIndex, 4);
    assert.equal(attempt.payload.state.pushedAnswer.text, 'kept');
    assert.equal(Object.prototype.hasOwnProperty.call(attempt.payload.state.scenes[0], 'notes'), false);
    const failed = body.querySelector('[data-qa-status]').textContent;
    assert.match(failed, /rejected|unchanged|did not answer/);
    assert.equal(failed.includes('Audience questions are closed'), false);
    assert.equal(body.querySelector('[data-qa-recover]').textContent, 'Retry closing the stage session');
    mode = 'stale';
    await deck.toggleSession();
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'close').length, 1);
    assert.equal(body.querySelector('[data-qa-status]').textContent.includes('Audience questions are closed'), false);
    mode = 'echo';
    await deck.closeExistingSession();
    assert.equal(calls.filter((call) => call.payload && call.payload.action === 'close').length, 1);
    const posted = calls.filter((call) => String(call.url).endsWith('/stage-state')).pop();
    assert.equal(posted.payload.state.qaSession, null);
    assert.equal(posted.payload.state.qaSpotlight.id, 'q9');
    assert.equal(posted.payload.state.sceneIndex, 4);
    assert.equal(posted.payload.state.pushedAnswer.text, 'kept');
    assert.equal(body.querySelector('[data-qa-status]').textContent, 'Audience questions are closed.');
    assert.equal(body.querySelector('[data-qa-recover]').getAttribute('data-qa-recovering'), '');
  });

  it('keeps a finished dismiss when a poll started during the save', async () => {
    let releasePost;
    const postGate = new Promise((resolve) => { releasePost = resolve; });
    let releaseGet;
    const getGate = new Promise((resolve) => { releaseGet = resolve; });
    let gets = 0;
    const { deck, body } = await mount(async (method, url, payload) => {
      if (method === 'GET') {
        gets += 1;
        if (gets === 1) return { status: 200, body: { questions: [verified()] } };
        await getGate;
        return { status: 200, body: { questions: [verified({ question: 'stale pending' })] } };
      }
      if (payload && payload.action === 'dismiss') {
        await postGate;
        return { status: 200, body: { question: verified({ status: 'dismissed' }) } };
      }
      return { status: 500, body: {} };
    });
    await deck.refresh();
    const dismissal = deck.dismiss('q1');
    const hung = deck.refresh();
    assert.equal(gets, 2);
    releasePost();
    await dismissal;
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'dismissed');
    releaseGet();
    await hung;
    assert.equal(body.querySelector('[data-qa-id="q1"]').getAttribute('data-qa-kind'), 'dismissed');
    assert.equal(body.querySelector('[data-qa-question]').textContent, 'highlight the gate pass rate');
  });

  it('does not let an older empty queue erase a newer one', async () => {
    let releaseFirst;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });
    let gets = 0;
    const { deck, body } = await mount(async (method) => {
      if (method !== 'GET') return { status: 500, body: {} };
      gets += 1;
      if (gets === 1) {
        await gate;
        return { status: 404, body: { code: 'NO_SESSION' } };
      }
      return { status: 200, body: { questions: [verified({ id: 'new', question: 'newer question' })] } };
    });
    const first = deck.refresh();
    await deck.refresh();
    assert.equal(body.querySelector('[data-qa-id="new"]') != null, true);
    releaseFirst();
    await first;
    assert.equal(body.querySelector('[data-qa-id="new"]') != null, true);
    assert.equal(body.querySelector('[data-qa-question]').textContent, 'newer question');
  });

  it('has the server load the published reports once, follows it, and shows its words (#4340)', async () => {
    const LIST = '/api/v6/tanglelens/reports';
    const answers = [{ message: 'Loading…', loading: true }, { message: 'Loading…', loading: true }, { message: '2 published reports.', loading: false }];
    let last = answers[0];
    const { deck, calls, body } = await mount(async (method, url) => {
      if (!String(url).startsWith(LIST)) return { status: 200, body: { questions: [] } };
      last = answers.shift() || last;
      return { status: method === 'POST' ? 202 : 200, body: { source: last } };
    });
    const line = body.querySelector('[data-qa-reports]');
    const asked = () => calls.filter((call) => String(call.url).startsWith(LIST)).map((call) => `${call.method} ${call.url} ${JSON.stringify(call.payload) || ''}`.trim());
    await deck.followReports();
    assert.equal(line.textContent, 'Loading…');
    for (let look = 0; look < 4; look += 1) await deck.followReports();
    assert.equal(line.textContent, '2 published reports.');
    assert.deepEqual(asked(), [`POST ${LIST}/load {"auto":true}`, `GET ${LIST}`, `GET ${LIST}`], 'and no look after the end');
    answers.push({ message: 'The public site did not answer.', loading: false });
    await deck.loadReports();
    assert.equal(asked()[3], `POST ${LIST}/load {}`, 'the button is not an automatic loading');
    assert.equal(line.textContent, 'The public site did not answer.');
  });

  it('says why a loading was refused, and why a session has no report (#4340)', async () => {
    const refusals = {
      '/api/v6/tanglelens/reports/load': { status: 401, body: { code: 'TANGLELENS_OPERATOR_ONLY', error: 'Only a signed-in operator can load the published reports.' } },
      '/api/v6/tanglelens/qa/session': { status: 503, body: { code: 'REPORTS_NOT_LOADED', error: 'The public site did not answer, so no reports are loaded.' } }
    };
    const { deck, body } = await mount(async (method, url) => refusals[url] || { status: 0, body: null });
    await deck.loadReports();
    assert.equal(body.querySelector('[data-qa-reports]').textContent, 'Only a signed-in operator can load the published reports.');
    await deck.toggleSession();
    assert.equal(body.querySelector('[data-qa-status]').textContent,
      'The audience session did not open. The public site did not answer, so no reports are loaded.');
    delete refusals['/api/v6/tanglelens/reports/load'];
    await deck.loadReports();
    assert.equal(body.querySelector('[data-qa-reports]').textContent, 'The server did not say which reports are loaded.');
  });
});

describe('presenter mount hook (#3432)', () => {
  it('loads the console for the presenter deck and ignores the audience window', () => {
    const sandbox = { console };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.location = { search: '?tanglelens=audience' };
    vm.createContext(sandbox);
    vm.runInContext(SHELL_SRC, sandbox);
    assert.equal(typeof sandbox.tcV6MountTangleLensPresenterQa, 'function');
    const { doc, head } = documentStub();
    sandbox.document = doc;
    sandbox.tcV6MountTangleLensPresenterQa();
    assert.equal(head.children.length, 0);
    sandbox.location = { search: '?tanglelens=presenter' };
    const stage = element('div');
    stage.attrs.set('id', 'tanglelensStage');
    const deck = element('div');
    deck.attrs.set('class', 'tanglelens-deck');
    stage.appendChild(deck);
    doc.register('tanglelensStage', stage);
    let mounted = 0;
    sandbox.tcCreatePresenterQa = () => { mounted += 1; return { root: element('section') }; };
    sandbox.tcV6MountTangleLensPresenterQa();
    assert.equal(mounted, 1);
    sandbox.tcCreatePresenterQa = null;
    sandbox.location = { search: '?other=1&tanglelens=presenter' };
    sandbox.tcV6MountTangleLensPresenterQa();
    const script = head.children.find((child) => child.getAttribute('src') === '/tanglelens-presenter-qa.js')
      || doc.body.children.find((child) => child.getAttribute('src') === '/tanglelens-presenter-qa.js');
    assert.ok(script);
    assert.equal(script.getAttribute('data-tc-presenter-qa'), '1');
  });

  it('passes the live request, the unwrapped stage, local storage, and the report id', async () => {
    const sandbox = { console, URL };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.location = { search: '?tanglelens=audience' };
    sandbox.localStorage = {
      getItem() { return null; },
      setItem() {},
      removeItem() {}
    };
    sandbox.tcCsrfToken = () => 'csrf-secret';
    const seen = [];
    sandbox.fetch = function (url, init) {
      seen.push({ url: String(url), init });
      const target = String(url);
      if (target.endsWith('/stage-state') && (!init || init.method === 'GET')) {
        return Promise.resolve({
          status: 200,
          json() {
            return Promise.resolve({
              revision: 9,
              state: { sceneIndex: 3, scenes: [{ id: 's', title: 'Show' }] }
            });
          }
        });
      }
      return Promise.resolve({
        status: 202,
        json() { return Promise.resolve({ accepted: true }); }
      });
    };
    vm.createContext(sandbox);
    vm.runInContext(SHELL_SRC, sandbox);
    const { doc } = documentStub();
    sandbox.document = doc;
    const stage = element('div');
    stage.attrs.set('id', 'tanglelensStage');
    doc.register('tanglelensStage', stage);
    let passed = null;
    sandbox.tcCreatePresenterQa = function (options) {
      passed = options;
      return { root: element('section') };
    };
    sandbox.location = { search: '?tanglelens=presenter&reportId=v6.7.5' };
    sandbox.tcV6MountTangleLensPresenterQa();
    assert.ok(passed);
    assert.equal(passed.reportId, 'v6.7.5');
    assert.equal(passed.storage, sandbox.localStorage);
    const state = await passed.readStage();
    assert.equal(state.sceneIndex, 3);
    assert.equal(state.scenes[0].id, 's');
    assert.equal(Object.prototype.hasOwnProperty.call(state, 'revision'), false);
    const read = seen[0];
    assert.equal(read.init.method, 'GET');
    assert.equal(read.init.credentials, 'same-origin');
    assert.equal(read.init.headers['X-CSRF-Token'], undefined);
    const write = await passed.request('POST', '/api/v6/tanglelens/qa/session', {
      action: 'create',
      reportId: 'v6.7.5'
    });
    assert.equal(write.status, 202);
    assert.deepEqual(write.body, { accepted: true });
    const post = seen[1];
    assert.equal(post.init.method, 'POST');
    assert.equal(post.init.credentials, 'same-origin');
    assert.equal(post.init.headers['X-CSRF-Token'], 'csrf-secret');
    assert.equal(String(post.init.body).includes('csrf-secret'), false);
    assert.equal(JSON.parse(post.init.body).reportId, 'v6.7.5');
  });

  it('turns a rejected audience fetch into a visible open failure', async () => {
    const qa = loadQa();
    qa.fetch = () => Promise.reject(new Error('offline'));
    const { doc, body } = documentStub();
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      reportId: 'v6.7.5',
      every() { return 1; },
      cancel() {}
    });
    await deck.toggleSession();
    const status = body.querySelector('[data-qa-status]').textContent;
    assert.match(status, /did not open/);
    assert.equal(status.includes('on the stage'), false);
  });

  it('mounts the console when localStorage throws and the shell passes null', () => {
    const sandbox = { console, URL };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.setInterval = () => 1;
    sandbox.clearInterval = () => {};
    sandbox.location = { search: '?tanglelens=audience' };
    let reads = 0;
    Object.defineProperty(sandbox, 'localStorage', {
      configurable: true,
      get() {
        reads += 1;
        throw new Error('SecurityError');
      }
    });
    vm.createContext(sandbox);
    vm.runInContext(QA_SRC, sandbox);
    const { doc } = documentStub();
    sandbox.document = doc;
    const stage = element('div');
    stage.attrs.set('id', 'tanglelensStage');
    doc.register('tanglelensStage', stage);
    sandbox.location = { search: '?tanglelens=presenter' };
    vm.runInContext(SHELL_SRC, sandbox);
    const root = stage.children.find((child) => child.getAttribute('class') === 'tanglelens-presenter-qa');
    assert.ok(root);
    assert.equal(reads, 1);
  });
});
