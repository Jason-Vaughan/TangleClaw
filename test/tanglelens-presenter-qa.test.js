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

describe('presenter Q&A console (#3432)', () => {
  /**
   * @param {function(string, string, object=): Promise<object>} request
   * @param {object} [stage]
   * @returns {Promise<object>}
   */
  async function mount(request, stage) {
    const qa = loadQa();
    const { doc, body } = documentStub();
    const calls = [];
    const wrapped = async (method, url, payload) => {
      calls.push({ method, url, payload });
      return request(method, url, payload);
    };
    const deck = qa.tcCreatePresenterQa({
      document: doc,
      mount: body,
      request: wrapped,
      readStage: async () => stage || { sceneIndex: 0, scenes: [{ id: 's', title: 'Show', notes: 'private' }] },
      every: () => 1,
      cancel() {},
      reportId: 'v6.7.5'
    });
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
