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
 * @param {object} [extra] - More sandbox globals.
 * @returns {object} The sandbox, whose globals are the module's exports.
 */
function loadV6Shell(extra) {
  const sandbox = Object.assign({ console }, extra);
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
  const notices = [];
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
    onNotice: (text, kind) => notices.push([kind, text]),
    // The exact one-line contract W1-C's own `public/ui.js` bridge forwards
    // to (TC-CHARTER-V6818-R7/R9) — calling `live.answerDecision` directly
    // here proves this car's own side of that boundary end to end.
    onAnswerDecision: (id, answer, digest) => pending.push(live.answerDecision(id, answer, digest))
  });
  pending.push(live.handleRoute(shell.getRoute()));
  const settle = async () => { while (pending.length) await pending.shift(); await flush(); };
  return { G, shell, root, doc, live, map, answerCalls, notices, timers, win, settle };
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

  it('answered, expired and superseded rows never render', () => {
    for (const row of [
      decisionRow({ state: 'answered' }),
      decisionRow({ state: 'expired' }),
      decisionRow({ state: 'superseded' })
    ]) {
      const m = model({ decisions: [row] });
      assert.equal(m.decision.length, 0, JSON.stringify(row.state));
      assert.doesNotMatch(G.tcV6WaitingOnMarkup(m, new Set()), /v6-waiting-on-decision-item/);
    }
  });

  it('a waiting decision of every other authority class renders too, labelled with its class, with its answer buttons, and counts toward YOU (#3910, Architect ruling W8-4)', () => {
    // Only the Operator can answer a decision today (#2037); before #3910 these
    // four classes were shown to nobody and expired unanswered.
    const labels = { architect: 'Architect', pm: 'PM', 'role-based': 'role', 'autonomous-within-lease': 'lease' };
    for (const [cls, label] of Object.entries(labels)) {
      const m = model({ decisions: [decisionRow({ requiredAuthority: cls })] });
      assert.equal(m.decision.length, 1, cls);
      const html = G.tcV6WaitingOnMarkup(m, new Set());
      assert.match(html, new RegExp(`<span class="v6-waiting-on-decision-gate v6-waiting-on-decision-asked-of"[^>]*>Asked of: ${label}</span>`), cls);
      assert.match(html, /data-decision-answer="Operator schedules the refresh now"/, cls);
      assert.match(html, /YOU \(<span id="v6ChatWaitingOnYouCount">1<\/span>\)/, cls);
    }
  });

  it('a human decision carries no class chip, and a class the labels do not know is shown as written, escaped', () => {
    const human = G.tcV6WaitingOnMarkup(model(), new Set());
    assert.doesNotMatch(human, /Asked of:/);
    const odd = G.tcV6WaitingOnMarkup(model({ decisions: [decisionRow({ requiredAuthority: '<b>x</b>' })] }), new Set());
    assert.match(odd, /Asked of: &lt;b&gt;x&lt;\/b&gt;/);
    assert.doesNotMatch(odd, /<b>x<\/b>/);
  });

  it('mixed classes all count: three waiting decisions of three classes make YOU read 3, oldest first', () => {
    const m = model({ decisions: [
      decisionRow({ decisionId: 'c', requiredAuthority: 'pm', createdAt: '2026-12-21T12:00:00.000Z' }),
      decisionRow({ decisionId: 'b', requiredAuthority: 'human', createdAt: '2026-12-21T10:00:00.000Z' }),
      decisionRow({ decisionId: 'a', requiredAuthority: 'architect', createdAt: '2026-12-21T09:00:00.000Z' })
    ] });
    assert.deepEqual(m.decision.map((d) => d.decisionId), ['a', 'b', 'c']);
    assert.match(G.tcV6WaitingOnMarkup(m, new Set()), /YOU \(<span id="v6ChatWaitingOnYouCount">3<\/span>\)/);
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

  // #3793 R1 ADDENDUM (Architect-binding, PRR-B R1 blocker): `answerDecision`
  // called `shell.setLive({ decisions })` with no `peek`/`live` keys at
  // all — and `setLive`'s own extraction for those two fields read the
  // update object directly (`update.peek`/`update.live`) rather than the
  // `'x' in update` pattern `medusa`/`statusBusy`/`decisions` already use,
  // so an omitted key read as `undefined`/falsy and wiped the visible
  // conversation and raw Under the Hood peek on every single answer
  // submission — not just the decision card.
  it('answering a decision leaves the already-visible conversation (live turns) and raw peek output intact — only the decision card/count moves (#3793 R1 BLOCKER)', async () => {
    const m = mountChat({ map: {
      '/api/v6/projects/12/sessions/900/conversation/events': { events: [{ seq: 1, role: 'user', content: 'what is the status?' }] },
      '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': { lines: ['⏺ Got it.'] }
    } });
    await m.settle();
    // The initial mount is a FULL re-render (`root.innerHTML` parse, not a
    // targeted `paintIfChanged`), so `doc.getElementById('v6ChatLive')`'s
    // OWN `.innerHTML` is not yet independently populated here — same
    // `test/_mini-dom.js` limitation this file's own `MEMORY`/learnings
    // already name (`withIdParsingInnerHTML` does not back nested
    // children's own `.innerHTML` from the initial parse, only from a
    // later direct, targeted write). `root.innerHTML` IS the correct place
    // to confirm the fixture's real content exists before any targeted
    // repaint has happened at all.
    assert.match(m.root.innerHTML, /Got it/, 'the fixture seeded a real, non-empty conversation turn');
    assert.doesNotMatch(m.root.innerHTML, /Waiting for output…/, 'and real, non-empty raw peek output — not the "nothing yet" fallback');

    await m.live.answerDecision('dec_abc123', 'Operator schedules the refresh now', 'digest-abc123');
    await m.settle();

    // `answerDecision`'s own repaint (`setLive` -> `paintIfChanged`) IS a
    // targeted write, so from here on the targeted elements are the
    // correct, honest place to read the result (same convention this
    // file's existing `#3781` tests already use for `v6ChatDecisionsWrap`).
    // Without the R1 fix, `setLive({ decisions })`'s omitted `peek`/`live`
    // keys resolve to `undefined`/`null`, and `chatPeekMarkup(undefined,
    // ...)` renders literally "Waiting for output…" — silently replacing
    // the real conversation the operator was just looking at.
    assert.match(m.doc.getElementById('v6ChatLive').innerHTML, /Got it/, 'the real conversation turn is still shown, not wiped');
    assert.doesNotMatch(m.doc.getElementById('v6ChatPeek').innerHTML, /Waiting for output…/, 'raw Under the Hood output is preserved, not replaced with the "nothing yet" fallback');
    assert.match(m.doc.getElementById('v6ChatPeek').innerHTML, /Got it/, 'and shows the real preserved peek content');
    assert.equal(m.doc.getElementById('v6ChatDecisionsWrap').innerHTML, '', 'the decision card itself DID update — this is a targeted repaint, not a no-op');
    assert.equal(m.doc.getElementById('v6ChatWaitingOnYouCount').innerHTML, '0');
  });

  // #3793 R1 ADDENDUM (PRR-B warning): the ordinary 4s poll tick already
  // preserves the last trustworthy `decisions` list when its own fetch
  // comes back null/malformed (`nextDecisions && Array.isArray(...) ? ... :
  // current.view.chat.decisions`) — `answerDecision`'s post-answer refetch
  // did not: it collapsed a failed/malformed response straight to `[]`,
  // silently hiding every still-open decision, not just the one just
  // (unsuccessfully) answered.
  it('a null/malformed follow-up refetch after a refused answer preserves the still-open decision — never collapses to empty, same as the ordinary poll', async () => {
    const m = mountChat({
      // The initial mount's own decisions fetch must still see the real
      // row (asserted below) — only the POST-answer refetch becomes
      // malformed, mutated here exactly like the existing "SECOND choice"
      // test above mutates `m.map` from inside `onAnswer`, which runs
      // strictly before `answerDecision`'s own follow-up GET.
      onAnswer: () => {
        m.map['/api/sessions/TC-Lane-PM/decisions'] = () => ({ nope: 'not the shape the route ever actually returns' });
        return null; // the server's own DECISION_PROMPT_MISMATCH refusal
      }
    });
    await m.settle();
    assert.match(m.root.innerHTML, /data-decision-id="dec_abc123"/, 'open before the attempt');

    await m.live.answerDecision('dec_abc123', 'Operator schedules the refresh now', 'digest-abc123');
    await m.settle();

    assert.equal(m.answerCalls.length, 1, 'the attempt was made');
    assert.match(m.root.innerHTML, /data-decision-id="dec_abc123"/,
      'still showing — a malformed refetch must preserve the last trustworthy list, not silently empty it');
    assert.equal(m.doc.getElementById('v6ChatWaitingOnYouCount').innerHTML, '1', 'the count itself was preserved too, not reset to 0');
  });
});

describe('answering a decision is never silent (#3815)', () => {
  const cards = (m) => m.doc.getElementById('v6ChatDecisionsWrap').innerHTML;
  const CHOICE = 'Operator schedules the refresh now';

  it('says Submitting… with every button disabled until the server answers, and a second click sends nothing', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const m = mountChat({ onAnswer: async () => { await gate; m.map['/api/sessions/TC-Lane-PM/decisions'] = { requests: [] }; return { ok: true }; } });
    await m.settle();
    const first = m.live.answerDecision('dec_abc123', CHOICE, 'digest-abc123');
    await flush();
    assert.match(cards(m), /id="v6DecisionChoice-dec_abc123-0"[^>]* disabled>Submitting…<\/button>/);
    assert.match(cards(m), /id="v6DecisionChoice-dec_abc123-1"[^>]* disabled>Defer/);
    assert.match(cards(m), /aria-busy="true"/);
    await m.live.answerDecision('dec_abc123', CHOICE, 'digest-abc123');
    assert.equal(m.answerCalls.length, 1);
    assert.deepEqual(m.notices, []);
    release();
    await first;
    assert.equal(cards(m), '');
    assert.deepEqual(m.notices, [['ok', `Decision recorded: ${CHOICE}`]]);
  });

  it('a refusal shows the server\'s reason on the card, with its buttons usable again', async () => {
    const m = mountChat({ onAnswer: () => null });
    await m.settle();
    const answer = m.live.answerDecision('dec_abc123', CHOICE, 'digest-abc123');
    await answer;
    assert.match(cards(m), /<p class="v6-waiting-on-decision-error" role="alert">Not recorded: [^<]+<\/p>/);
    assert.doesNotMatch(cards(m), / disabled|Submitting…/);
    assert.deepEqual(m.notices, [], 'the reason is on the card, not a second time in a toast');
  });

  it('a recorded card stays gone when the list read afterwards still carries it, but a new prompt under the same id shows', async () => {
    const m = mountChat({ onAnswer: () => ({ ok: true }) });
    await m.settle();
    await m.live.answerDecision('dec_abc123', CHOICE, 'digest-abc123');
    assert.equal(cards(m), '', 'the stale row is not drawn again');
    m.map['/api/sessions/TC-Lane-PM/decisions'] = { requests: [decisionRow({ promptDigest: 'digest-2', prompt: 'Asked again?' })] };
    await m.live.refresh();
    await m.settle();
    assert.match(m.root.innerHTML, /Asked again\?/);
  });

  it('a refusal that lands after the operator opened another chat is announced, not lost', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const m = mountChat({ onAnswer: async () => { await gate; return null; } });
    await m.settle();
    const answer = m.live.answerDecision('dec_abc123', CHOICE, 'digest-abc123');
    await flush();
    m.win.location.hash = '#/overview';
    await m.live.handleRoute({ view: 'overview' });
    release();
    await answer;
    assert.equal(m.notices.length, 1);
    assert.match(m.notices[0].join(' '), /^warn Decision for TC-Lane-PM was not recorded: /);
  });

  // #4053: the refusal was written on the card, but the list read afterwards
  // no longer held the request open, so the card left and took the reason
  // with it -- indistinguishable from a recorded answer.
  it('a refusal whose request has since closed is announced outside the card, which is gone (#4053)', async () => {
    const m = mountChat({ onAnswer: () => { m.map['/api/sessions/TC-Lane-PM/decisions'] = { requests: [] }; return null; } });
    await m.settle();
    await m.live.answerDecision('dec_abc123', CHOICE, 'digest-abc123');
    assert.equal(cards(m), '', 'the closed request has no card left');
    assert.deepEqual(m.notices, [['warn', 'Decision for TC-Lane-PM was not recorded: not found']]);
    assert.doesNotMatch(m.root.innerHTML, /Not recorded:/, 'and no card-bound error lingers in the view');
  });

  it('the same when the list still carries the request, closed as superseded (#4053)', async () => {
    const m = mountChat({ onAnswer: () => {
      m.map['/api/sessions/TC-Lane-PM/decisions'] = { requests: [decisionRow({ state: 'superseded' })] };
      return null;
    } });
    await m.settle();
    await m.live.answerDecision('dec_abc123', CHOICE, 'digest-abc123');
    assert.equal(cards(m), '');
    assert.deepEqual(m.notices, [['warn', 'Decision for TC-Lane-PM was not recorded: not found']]);
  });

  it('a refusal on a request still open is said once, on the card, never also as a toast (#4053 guard)', async () => {
    const m = mountChat({ onAnswer: () => null });
    await m.settle();
    await m.live.answerDecision('dec_abc123', CHOICE, 'digest-abc123');
    assert.match(cards(m), /Not recorded: not found/);
    assert.deepEqual(m.notices, []);
  });

  it('the card names its kind and both times above the prompt, with the choices on their own row', () => {
    const G = loadV6Shell();
    const html = G.tcV6WaitingOnMarkup(G.tcV6WaitingOnModel(null, { decisions: [decisionRow()] }, null, [], null), new Set());
    const at = ['v6-waiting-on-decision-gate', 'v6-waiting-on-decision-asked', 'v6-waiting-on-decision-deadline',
      'v6-waiting-on-decision-prompt', 'v6-waiting-on-decision-choices'].map((c) => html.indexOf(`class="${c}"`));
    assert.ok(at.every((i, n) => i > 0 && (n === 0 || i > at[n - 1])), String(at));
    assert.match(html, /title="Asked 2026-12-21T16:00:00\.000Z">Asked Dec \d+, /);
  });
});

describe('the folder-trust card answers the prompt the engine really shows (#3741)', () => {
  const engineDialog = (id) => require(`../data/engines/${id}.json`).capabilities.startupDialogs.find((d) => d.code === 'trust_required');
  const CLAUDE = ['Accessing workspace:', '/tmp/x', '❯ No, exit', '  Yes, I trust this folder', 'Enter to confirm · Esc to cancel'];
  const CLAUDE_MOVED = ['  No, exit', '❯ Yes, I trust this folder', 'Enter to confirm · Esc to cancel'];
  const AGY = ['Do you trust the contents of this project?', '> Yes, I trust this folder', '  No, exit', '↑/↓ Navigate · enter Confirm'];
  const GROK = ['Do you trust the contents of this directory?', 'y Yes, proceed', 'n No, quit', 'Enter or y to trust · n or Esc to quit'];

  /**
   * The keys that answer `choice`, following the pane as each key moves it.
   * @param {string[][]} panes - The pane before each key.
   * @param {string} choice
   * @returns {string[]}
   */
  const keysFor = (panes, choice) => panes.map((p) => loadV6Shell().tcV6TrustDialog(p).nextKey(choice).key);

  it('sends exactly the accept keys each engine declares', () => {
    assert.deepEqual(keysFor([CLAUDE, CLAUDE_MOVED], 'y'), engineDialog('claude').acceptKeys);
    assert.deepEqual(keysFor([AGY], 'y'), engineDialog('antigravity').acceptKeys);
    assert.deepEqual(keysFor([GROK], 'y'), engineDialog('grok').acceptKeys);
    assert.deepEqual([keysFor([CLAUDE], 'n'), keysFor([CLAUDE_MOVED], 'n'), keysFor([GROK], 'n')], [['Enter'], ['Up'], ['n']]);
  });

  it('is recognised in the pane as a trust card, while quoted option text with no cursor is not', () => {
    const G = loadV6Shell();
    for (const pane of [CLAUDE, AGY, GROK]) assert.equal(G.tcV6ExtractCliGates(pane).kind, 'trust');
    assert.equal(G.tcV6ExtractCliGates(['No, exit', 'Yes, I trust this folder']), null);
    assert.equal(G.tcV6ExtractCliGates(CLAUDE, true), null, 'nor once the session is known to be at rest');
  });

  /**
   * Click the trust card's "Yes" on a shell whose session shows `panes`, one per read.
   * @param {string[][]} panes
   * @param {(key: string) => boolean} [accept] - Whether the server takes a key.
   * @returns {Promise<{keys: string[], notices: string[]}>}
   */
  async function clickYes(panes, accept = () => true) {
    const G = loadV6Shell({ setTimeout: (fn) => setImmediate(fn) });
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const keys = [];
    const notices = [];
    let click = null;
    const attrs = { 'data-gate-key': 'y', 'data-gate-kind': 'trust' };
    const button = { dataset: {}, getAttribute: (k) => attrs[k], addEventListener: (type, fn) => { click = fn; } };
    doc.querySelectorAll = (sel) => (sel === '.v6-chat-gate-action' ? [button] : []);
    let read = 0;
    const fetch = async (url, o) => {
      if (/\/peek/.test(url)) return { ok: true, json: async () => ({ lines: panes[Math.min(read++, panes.length - 1)] }) };
      const key = JSON.parse(o.body).rawKey;
      keys.push(key);
      return { ok: accept(key) };
    };
    const shell = G.tcCreateV6Shell(doc, { root, storage: null, fetch, onNotice: (t) => notices.push(t),
      window: { location: { hash: '#/projects/12' }, addEventListener() {}, removeEventListener() {} } });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'P' }, sessionId: 1, events: [],
      chat: { status: 'active', members: [], peek: { lines: CLAUDE }, live: { turns: [], raw: CLAUDE } } } });
    assert.ok(click, 'the card\'s button is wired');
    click();
    click(); // a double click answers once
    await flush();
    await flush();
    return { keys, notices };
  }

  it('moves to Yes, checks it got there, then confirms', async () => {
    assert.deepEqual(await clickYes([CLAUDE, CLAUDE_MOVED]), { keys: ['Down', 'Enter'], notices: [] });
  });

  it('never confirms "No, exit": a refused or unmoving Down stops without an Enter, and says so', async () => {
    const refused = await clickYes([CLAUDE], () => false);
    assert.deepEqual(refused.keys, ['Down']);
    assert.match(refused.notices[0], /the server refused the key/);
    const stuck = await clickYes([CLAUDE]);
    assert.ok(!stuck.keys.includes('Enter'), stuck.keys.join());
    assert.match(stuck.notices[0], /did not move/);
    const gone = await clickYes([['⏺ Ready.']]);
    assert.deepEqual(gone.keys, []);
    assert.match(gone.notices[0], /no longer showing/);
  });
});

describe('v6 Settings holds each project\'s folder-trust switch (#3741)', () => {
  /**
   * A shell on `#/settings` over two projects and a utility seat.
   * @param {(url: string, method: string, body: object) => object|null} patch
   * @param {object[]} [more] - Further projects.
   * @returns {Promise<object>}
   */
  async function mountSettings(patch, more) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const calls = [];
    const notices = [];
    const win = { location: { hash: '#/settings' }, addEventListener() {}, removeEventListener() {} };
    const projects = [{ id: 1, name: 'My Site', acceptFolderTrust: false }, { id: 2, name: 'Ops', acceptFolderTrust: true },
      { id: 91, name: 'Admin-Claude', tags: ['admin-fleet-utility-seat'] }, ...(more || [])];
    const api = async (url) => (url === '/api/projects' ? { projects } : null);
    api.lastError = 'disk full';
    let shell = null;
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, setInterval: () => 1, clearInterval() {},
      apiMutate: async (url, method, body) => { calls.push([method, url, JSON.parse(JSON.stringify(body))]); return patch(url, method, body); } });
    shell = G.tcCreateV6Shell(doc, { root, window: win, storage: null, onRender() {}, onNotice: (t, k) => notices.push([k, t]) });
    await live.handleRoute({ view: 'settings', settingsPath: '' });
    await flush();
    /** Flip a project's switch as a click does. */
    const flip = (id, on) => { const box = doc.getElementById(`v6FolderTrust-${id}`); box.checked = on; box.dispatch('change'); };
    return { root, doc, live, win, calls, notices, flip };
  }

  it('lists each project with its saved value, and no utility seat', async () => {
    const m = await mountSettings(() => ({}));
    assert.match(m.root.innerHTML, /id="v6FolderTrust-1">\s*<span>My Site/);
    assert.match(m.root.innerHTML, /id="v6FolderTrust-2" checked>/);
    assert.doesNotMatch(m.root.innerHTML, /v6FolderTrust-91/);
  });

  it('saves only that setting for that project, and shows it saved', async () => {
    const m = await mountSettings(() => ({ ok: true }));
    m.flip(1, true);
    assert.match(m.root.innerHTML, /id="v6FolderTrust-1" checked aria-busy="true">[\s\S]*?Saving…/);
    await flush();
    assert.deepEqual(m.calls, [['PATCH', '/api/projects/My%20Site', { acceptFolderTrust: true }]]);
    assert.match(m.root.innerHTML, /id="v6FolderTrust-1" checked>[\s\S]*?role="status">Saved</);
  });

  it('a save that stands shows what the server added to it, beside the switch or, after leaving Settings, as a notice (#4267)', async () => {
    const answer = { ok: true, warnings: ['The engine\'s own trust file was <not> changed.'] };
    const m = await mountSettings(() => answer);
    m.flip(1, true);
    await flush();
    assert.match(m.root.innerHTML, /id="v6FolderTrust-1" checked>[\s\S]*?role="status">Saved\. The engine(?:'|&#39;)s own trust file was &lt;not&gt; changed\.</);

    let release;
    const gate = new Promise((r) => { release = r; });
    const away = await mountSettings(async () => { await gate; return answer; });
    away.flip(1, true);
    away.win.location.hash = '#/overview';
    await away.live.handleRoute({ view: 'overview' });
    release();
    await flush();
    assert.deepEqual(away.notices, [['warn', 'Folder trust for My Site was saved. The engine\'s own trust file was <not> changed.']]);
  });

  it('a project whose settings were not read has no switch, rather than one that is off (#4300)', async () => {
    const m = await mountSettings(() => null, [{ id: 3, name: 'Slow <disk>', acceptFolderTrust: false, settingsUnread: true }]);
    assert.doesNotMatch(m.root.innerHTML, /v6FolderTrust-3/);
    assert.match(m.root.innerHTML, /Slow &lt;disk&gt;<\/span>\s*<span[^>]*>Not known:/);
    assert.match(m.root.innerHTML, /id="v6FolderTrust-1">/);
  });

  it('a refused save puts the switch back and says why', async () => {
    const m = await mountSettings(() => null);
    m.flip(1, true);
    await flush();
    assert.match(m.root.innerHTML, /id="v6FolderTrust-1">[\s\S]*?role="alert">Not saved: disk full</);
  });

  it('a save leaves the page where the operator scrolled to, so its result is on screen; another view starts at its top', async () => {
    const m = await mountSettings(() => null);
    // The mini-DOM keeps every id it ever drew; a real page has only the ones on it now.
    const anyId = m.doc.getElementById.bind(m.doc);
    m.doc.getElementById = (id) => (m.root.innerHTML.includes(`id="${id}"`) ? anyId(id) : null);
    const scrollers = () => ['v6ShellMain', 'v6ShellDetail'].map((id) => m.doc.getElementById(id));
    scrollers().forEach((el, i) => { el.scrollTop = [81, 209][i]; });
    const drawn = scrollers();
    m.flip(1, true);
    await flush();
    assert.notEqual(scrollers()[1], drawn[1], 'Settings was redrawn');
    assert.deepEqual(scrollers().map((el) => el.scrollTop), [81, 209]);
    m.win.location.hash = '#/overview';
    await m.live.handleRoute({ view: 'overview' });
    assert.deepEqual(scrollers().map((el) => el.scrollTop || 0), [0, 0]);
  });

  it('a save refused after leaving Settings is announced and never draws Settings over the new view', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const m = await mountSettings(async () => { await gate; return null; });
    m.flip(1, true);
    m.win.location.hash = '#/overview';
    await m.live.handleRoute({ view: 'overview' });
    release();
    await flush();
    assert.doesNotMatch(m.root.innerHTML, /v6FolderTrustTitle/);
    assert.deepEqual(m.notices, [['warn', 'Folder trust for My Site was not saved: disk full']]);
  });
});
