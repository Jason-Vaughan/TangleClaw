'use strict';

/*
 * #3781 (v6.8.18 Wave 1 Car W1-A): surface open `human`-authority
 * `decision_requests` (lib/decision-routing.js's own durable records,
 * already-shipped backend -- this car adds no server route) inside the
 * unified Waiting on: YOU panel, with a real click-to-answer path.
 *
 * Scope resolution (TC-CHARTER-V6818-R7/R9, PM ruling, Medusa exchange
 * mx_a2uU9Ob6upeYU-ci): answering a decision needs a write-capable call,
 * and every other write-capable v6-shell control is wired through a named
 * `onXxx` callback inside `public/ui.js`'s `tcCreateV6Shell(document, {...})`
 * block -- outside this car's file scope (`public/ui.js` DO NOT TOUCH).
 * Rather than touch it, the Architect assigned the one-line guarded
 * passthrough (`onAnswerDecision(id, answer, digest) {
 * v6Live.answerDecision(id, answer, digest); }`) to W1-C, which already
 * exclusively owns `public/ui.js` this wave, under a binding two-head
 * merge order (W1-C's bridge merges first; #3781 only closes once the
 * Architect R-Gate has inspected both heads together). Everything below
 * is provable without that bridge: `createLiveController#answerDecision`
 * is called DIRECTLY by this harness's own `onAnswerDecision`, the exact
 * shape W1-C's one line will forward to -- this proves the real fetch,
 * model, render and answer-submit path end to end on this car's own side
 * of the two-head boundary.
 *
 * Harness: the real module via `vm.runInContext`, DOM via
 * `test/_mini-dom.js` -- the same pattern as
 * `test/v6-shell-release-hold-and-fleet-settings.test.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');
const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

/**
 * Load the real module into a fresh sandbox.
 * @returns {object} The sandbox, whose globals are the module's exports.
 */
function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

/** Let un-awaited promises settle. */
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

/**
 * One open decision request, as `GET /api/sessions/:project/decisions`
 * returns it (`lib/decision-routing.js#_rowToRequest`'s own shape).
 * @param {object} [over]
 * @returns {object}
 */
function decisionRow(over) {
  return Object.assign({
    decisionId: 'dec_abc123',
    projectId: 12,
    sessionId: 900,
    prompt: 'The 8-hour refresh window is open. Schedule it now, or defer?',
    choices: ['Operator schedules the refresh now', 'Defer — not yet at a clean boundary'],
    promptDigest: 'digest-abc123',
    requiredAuthority: 'human',
    gate: 'governed-refresh-due',
    reversible: true,
    state: 'waiting_decision',
    deadlineAt: '2026-12-22T00:00:00.000Z',
    isOverdue: false,
    createdAt: '2026-12-21T16:00:00.000Z'
  }, over || {});
}

/**
 * A shell wired to a live controller as `public/ui.js` wires them, on a
 * single live project/session, with `/api/sessions/TC-Lane-PM/decisions`
 * answering `decisions` (default: one open human decision).
 * @param {object} [opts]
 * @returns {object}
 */
function mountChat(opts) {
  const o = opts || {};
  const G = loadV6Shell();
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  const win = { location: { hash: '#/projects/12' }, addEventListener() {}, removeEventListener() {} };
  const decisions = 'decisions' in o ? o.decisions : [decisionRow()];
  const map = Object.assign({
    '/api/projects': { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: { active: true } }] },
    '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 900, idle: false },
    '/api/v6/projects/12/sessions/900/conversation/events': { events: [] },
    '/api/v6/projects/12/sessions/900/attestations': { attestations: [] },
    '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': { lines: [] },
    '/api/sessions/TC-Lane-PM/medusa/status': { enabled: false },
    '/api/sessions/TC-Lane-PM/decisions': { requests: decisions }
  }, o.map || {});
  // The answer route is a POST to a per-decision URL, answered separately
  // from the plain GET map above: `onAnswer` sees the exact (url, body)
  // the real `/api/decisions/:id/answer` route would, and decides the
  // outcome (default: accept and empty the decisions list, as the real
  // route's own state transition would leave it for a single-decision
  // fixture).
  const answerCalls = [];
  const onAnswer = typeof o.onAnswer === 'function' ? o.onAnswer : () => {
    map['/api/sessions/TC-Lane-PM/decisions'] = { requests: [] };
    return { ok: true };
  };
  const api = async (url, reqOpts) => {
    if (reqOpts && reqOpts.method === 'POST' && /^\/api\/decisions\/.+\/answer$/.test(url)) {
      const body = JSON.parse(reqOpts.body);
      answerCalls.push({ url, body });
      return onAnswer(url, body);
    }
    const v = map[url];
    const out = typeof v === 'function' ? v(url) : (v === undefined ? null : v);
    api.lastError = out ? null : 'not found';
    return out;
  };
  api.lastError = null;
  const timers = [];
  let shell = null;
  const pending = [];
  const live = G.tcV6CreateLiveController({
    getShell: () => shell, api, apiMutate: async () => ({ ok: true }),
    setInterval: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; },
    clearInterval: (id) => { if (timers[id]) timers[id].cleared = true; }
  });
  shell = G.tcCreateV6Shell(doc, {
    root, window: win,
    onRender: (route) => pending.push(live.handleRoute(route)),
    // The exact one-line contract W1-C's own `public/ui.js` bridge forwards
    // to (TC-CHARTER-V6818-R7/R9) — calling `live.answerDecision` directly
    // here proves this car's own side of that boundary end to end.
    onAnswerDecision: (id, answer, digest) => pending.push(live.answerDecision(id, answer, digest))
  });
  pending.push(live.handleRoute(shell.getRoute()));
  const settle = async () => { while (pending.length) await pending.shift(); await flush(); };
  return { G, shell, root, doc, live, map, answerCalls, settle };
}

describe('waitingOnModel/waitingOnMarkup: open decisions in the YOU panel (#3781)', () => {
  const G = loadV6Shell();
  const model = (over) => G.tcV6WaitingOnModel(null, Object.assign({ decisions: [decisionRow()] }, over || {}), null, [], null);

  it('one open human decision counts toward YOU and renders its prompt, gate and choices', () => {
    const m = model();
    assert.equal(m.decision.length, 1);
    const html = G.tcV6WaitingOnMarkup(m, new Set());
    assert.match(html, /governed-refresh-due/);
    assert.match(html, /The 8-hour refresh window is open\. Schedule it now, or defer\?/);
    assert.match(html, /data-decision-id="dec_abc123"/);
    assert.match(html, /data-decision-digest="digest-abc123"/);
    assert.match(html, /data-decision-answer="Operator schedules the refresh now"/);
    assert.match(html, /data-decision-answer="Defer — not yet at a clean boundary"/);
    // YOU's own combined count includes it (#3131's merged count).
    assert.match(html, /YOU \(<span id="v6ChatWaitingOnYouCount">1<\/span>\)/);
  });

  it('answered, expired, superseded and non-human-authority rows never render', () => {
    for (const row of [
      decisionRow({ state: 'answered' }),
      decisionRow({ state: 'expired' }),
      decisionRow({ state: 'superseded' }),
      decisionRow({ requiredAuthority: 'architect' }),
      decisionRow({ requiredAuthority: 'pm' })
    ]) {
      const m = model({ decisions: [row] });
      assert.equal(m.decision.length, 0, JSON.stringify(row.state || row.requiredAuthority));
      assert.doesNotMatch(G.tcV6WaitingOnMarkup(m, new Set()), /v6-waiting-on-decision-item/);
    }
  });

  it('an overdue decision shows "Overdue" instead of its deadline; a non-overdue one shows the deadline', () => {
    const overdue = model({ decisions: [decisionRow({ isOverdue: true })] });
    assert.match(G.tcV6WaitingOnMarkup(overdue, new Set()), /<span class="v6-waiting-on-decision-overdue">Overdue<\/span>/);
    const due = model({ decisions: [decisionRow({ isOverdue: false, deadlineAt: '2026-12-22T00:00:00.000Z' })] });
    const html = G.tcV6WaitingOnMarkup(due, new Set());
    assert.match(html, /Due 2026-12-22T00:00:00\.000Z/);
    assert.doesNotMatch(html, /v6-waiting-on-decision-overdue/);
  });

  it('every field is escaped against injection', () => {
    const hostile = decisionRow({
      prompt: '<img src=x onerror=alert(1)>',
      gate: '"><script>',
      choices: ['<b>yes</b>'],
      decisionId: '"onclick="x',
      promptDigest: '"><'
    });
    const html = G.tcV6WaitingOnMarkup(model({ decisions: [hostile] }), new Set());
    assert.doesNotMatch(html, /<img src=x/);
    assert.doesNotMatch(html, /<script>/);
    assert.doesNotMatch(html, /<b>yes<\/b>/);
  });

  it('with no open decisions, the decisions wrap is empty and YOU never falsely counts one', () => {
    const m = model({ decisions: [] });
    assert.equal(m.decision.length, 0);
    const html = G.tcV6WaitingOnMarkup(m, new Set());
    assert.doesNotMatch(html, /v6-waiting-on-decision-item/);
  });

  it('multiple open decisions all render, oldest first', () => {
    const m = model({
      decisions: [
        decisionRow({ decisionId: 'newer', createdAt: '2026-12-21T12:00:00.000Z' }),
        decisionRow({ decisionId: 'older', createdAt: '2026-12-21T09:00:00.000Z' })
      ]
    });
    assert.equal(m.decision.length, 2);
    assert.deepEqual(m.decision.map((d) => d.decisionId), ['older', 'newer']);
    const html = G.tcV6WaitingOnMarkup(m, new Set());
    assert.ok(html.indexOf('data-decision-card="older"') < html.indexOf('data-decision-card="newer"'));
  });
});

describe('the real poll cycle fetches and renders decisions (#3781, live runtime path)', () => {
  it('a live session renders its open decision in the DOM on first load', async () => {
    const m = mountChat();
    await m.settle();
    assert.match(m.root.innerHTML, /governed-refresh-due/);
    assert.match(m.root.innerHTML, /data-decision-id="dec_abc123"/);
    // `test/_mini-dom.js`'s `withIdParsingInnerHTML` is deliberately not a
    // parser (its own docstring) -- it registers ids but attaches neither
    // text nor attributes, so the count is asserted against the markup
    // string, never a `.textContent` read off the id-only placeholder.
    assert.match(m.root.innerHTML, /id="v6ChatWaitingOnYouCount">1</);
  });

  it('with no open decisions, nothing decision-shaped renders', async () => {
    const m = mountChat({ decisions: [] });
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /v6-waiting-on-decision-item/);
  });

  it('an offline session never renders a decision card: #3203 already replaces the whole Waiting-on panel with the offline hero', async () => {
    const m = mountChat({
      map: {
        '/api/projects': { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: null }] },
        '/api/sessions/TC-Lane-PM/status': { active: false, sessionId: null }
      },
      decisions: [decisionRow({ gate: 'lifecycle-decision-unserviced', isOverdue: true })]
    });
    await m.settle();
    assert.match(m.root.innerHTML, /is offline/, 'the offline hero rendered, as #3203 already does for any offline chat');
    assert.doesNotMatch(m.root.innerHTML, /lifecycle-decision-unserviced/);
    assert.doesNotMatch(m.root.innerHTML, /v6-waiting-on-decision-item/);
  });

  it('a poll tick that reports the decision gone (answered elsewhere) clears its card and count', async () => {
    const m = mountChat();
    await m.settle();
    assert.match(m.root.innerHTML, /data-decision-id="dec_abc123"/);
    m.map['/api/sessions/TC-Lane-PM/decisions'] = { requests: [] };
    // Drive a fresh load directly: `m.live` exposes no public "tick now",
    // so this calls the same route handler the real 3s poll timer calls on
    // every tick in production, re-fetching `chat.decisions` and repainting.
    await m.live.refresh();
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /data-decision-id="dec_abc123"/);
    assert.match(m.root.innerHTML, /id="v6ChatWaitingOnYouCount">0</);
  });

  it('the answer-submit button is drawn with its own stable id and its exact data attributes', async () => {
    const m = mountChat();
    await m.settle();
    assert.match(m.root.innerHTML, /id="v6DecisionChoice-dec_abc123-0" class="v6-waiting-on-decision-choice" data-decision-id="dec_abc123" data-decision-digest="digest-abc123" data-decision-answer="Operator schedules the refresh now"/);
    assert.match(m.root.innerHTML, /id="v6DecisionChoice-dec_abc123-1"[^>]*data-decision-answer="Defer — not yet at a clean boundary"/);
  });

  // `test/_mini-dom.js`'s own `withIdParsingInnerHTML` is flat by design (no
  // classes, no attributes — its own docstring) and `doc` itself has no
  // `querySelectorAll`, so `wireWaitingOn`'s `each('.v6-waiting-on-decision-
  // choice', ...)` wiring — the same `each()`/class-selector mechanism every
  // sibling Waiting-on button (AI force/dismiss, ToDo dismiss, fleet
  // dismiss) already uses — cannot be driven through a simulated click in
  // this harness (confirmed: none of those siblings are click-tested here
  // either, only markup-asserted, e.g. test/v6-b1-shell-07.test.js:250).
  // The real click handler's OWN source is still proven exact below; the
  // behavior it calls into (`createLiveController#answerDecision`) is
  // proven directly, bypassing the DOM click the same way a production
  // `onAnswerDecision` bridge would invoke it.
  it('the click handler reads exactly the three data attributes and forwards them to options.onAnswerDecision, unmodified', () => {
    assert.match(SRC, /each\('\.v6-waiting-on-decision-choice', \(btn\) => \{\s*\n\s*btn\.addEventListener\('click', \(\) => \{\s*\n\s*if \(typeof options\.onAnswerDecision !== 'function'\) return;\s*\n\s*options\.onAnswerDecision\(\s*\n\s*btn\.getAttribute\('data-decision-id'\),\s*\n\s*btn\.getAttribute\('data-decision-answer'\),\s*\n\s*btn\.getAttribute\('data-decision-digest'\)\s*\n\s*\);/);
  });

  it('answerDecision submits the exact digest-bound answer, and the card clears on completion', async () => {
    const m = mountChat();
    await m.settle();
    assert.match(m.root.innerHTML, /data-decision-id="dec_abc123"/);
    // The exact call a production `onAnswerDecision(id, answer, digest) {
    // v6Live.answerDecision(id, answer, digest); }` bridge would make,
    // reading off the SAME three attributes the button carries above.
    await m.live.answerDecision('dec_abc123', 'Operator schedules the refresh now', 'digest-abc123');
    await m.settle();
    assert.deepEqual(m.answerCalls, [{
      url: '/api/decisions/dec_abc123/answer',
      body: { answer: 'Operator schedules the refresh now', expectedPromptDigest: 'digest-abc123' }
    }]);
    // #3781's own repaint (`setLive` -> `paintWaitingOnExtras`) is a
    // TARGETED patch, not a full re-render — `test/_mini-dom.js`'s flat
    // `withIdParsingInnerHTML` only backs `root`'s OWN `.innerHTML` with a
    // parsing getter/setter (its own docstring: "DELIBERATELY NOT A
    // PARSER"); every other element `makeElement` creates (including the
    // ones this flat registry hands back from `getElementById`) carries a
    // perfectly real, plain `.innerHTML` property, just not one that
    // propagates back into `root`'s own cached markup string. The targeted
    // elements are the correct, honest place to read the repaint's result.
    assert.equal(m.doc.getElementById('v6ChatDecisionsWrap').innerHTML, '', 'the card is gone');
    assert.equal(m.doc.getElementById('v6ChatWaitingOnYouCount').innerHTML, '0');
  });

  it('a refused answer (stale digest, the server\'s own DECISION_PROMPT_MISMATCH) leaves the real row showing — no optimistic clear', async () => {
    const m = mountChat({ onAnswer: () => null });
    await m.settle();
    await m.live.answerDecision('dec_abc123', 'Operator schedules the refresh now', 'digest-abc123');
    await m.settle();
    assert.equal(m.answerCalls.length, 1, 'the attempt was made');
    assert.match(m.root.innerHTML, /data-decision-id="dec_abc123"/, 'still showing — the refetch found the real, unanswered row');
  });

  it('submitting the SECOND choice of a two-choice decision sends that exact choice, not the first', async () => {
    const m = mountChat({ onAnswer: (url, body) => {
      assert.equal(body.answer, 'Defer — not yet at a clean boundary');
      m.map['/api/sessions/TC-Lane-PM/decisions'] = { requests: [] };
      return { ok: true };
    } });
    await m.settle();
    await m.live.answerDecision('dec_abc123', 'Defer — not yet at a clean boundary', 'digest-abc123');
    await m.settle();
    assert.equal(m.answerCalls[0].body.answer, 'Defer — not yet at a clean boundary');
  });
});
