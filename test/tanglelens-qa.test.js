'use strict';

/**
 * Audience Q&A: ephemeral code, sandboxed mobile page, rate-limited submit,
 * grounded pre-draft, and operator moderation. Moderation does not write the
 * stage relay. A stage publish copies the server session and an approved card.
 * The relay's clock keeps rising when the server restarts.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const engine = require('../lib/tanglelens-engine');
const routes = require('../lib/tanglelens-routes');
const guard = require('../lib/launch-binding-guard');
const { makeDocument } = require('./_mini-dom');

const HTML = `<!DOCTYPE html>
<html><body>
<section id="overview">
  <p>Sprint v6.7.5 shipped the grounded indexer. Gate pass rate: 16/16. Highlight the gate pass rate.</p>
</section>
</body></html>`;

const PUBLIC_KEYS = [
  'id', 'participantName', 'question', 'status', 'draftAnswerMarkdown',
  'citations', 'epistemicStatus', 'suggestedChartAction'
];

/**
 * A reports tree with one section the engine can ground.
 * @returns {string}
 */
function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-qa-'));
  const dir = path.join(root, 'v6.7.5');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'index.html'), HTML);
  return root;
}

/**
 * Register one isolated Q&A door. Naming no `stageClock` is what production does.
 * @param {object} [options]
 * @returns {{hit: function, calls: object[]}}
 */
function harness(options = {}) {
  const table = [];
  const calls = [];
  routes.register({
    route(method, pattern, handler, routeOptions) {
      table.push({ method, pattern, handler, options: routeOptions || {} });
    },
    jsonResponse(res, status, data) {
      res.status = status;
      res.body = data;
    },
    errorResponse(res, status, message, code) {
      res.status = status;
      res.body = { error: message, code };
    },
    resolveAccess: options.resolveAccess || (() => ({ kind: 'operator' })),
    reportsRoot: options.reportsRoot,
    liveDemoToken: options.liveDemoToken || '',
    repo: 'Jason-Vaughan/TangleClaw',
    stageClock: options.stageClock,
    stageNow: options.stageNow,
    qaNow: options.now,
    qaRandomInt: options.randomInt,
    qaNextId: options.nextId,
    qaMaxAddresses: options.maxAddresses,
    qaMaxQuestions: options.maxQuestions,
    qaMaxCitations: options.maxCitations,
    qaDraftMax: options.draftMax,
    qaOnBound: options.onBound,
    qaQuery(index, request) {
      calls.push({ question: request.question, reportId: request.reportId, hasDraft: Object.prototype.hasOwnProperty.call(request, 'draft') });
      if (options.failGrounding === 'throw') throw new Error('engine down');
      if (options.failGrounding === 'refuse') {
        return { ok: false, status: 503, code: 'ENGINE_DOWN', message: 'down' };
      }
      if (typeof options.ground === 'function') return options.ground(index, request);
      return engine.query(index, request);
    }
  });
  return {
    calls,
    hit(method, pattern, req, params, body) {
      const found = table.find((row) => row.method === method && row.pattern === pattern);
      assert.ok(found, `${method} ${pattern} is registered`);
      const res = {
        status: 0,
        body: null,
        headers: {},
        setHeader(name, value) { this.headers[name] = value; }
      };
      found.handler(req || { headers: {} }, res, params || {}, body);
      return res;
    }
  };
}

/**
 * A phone connection. The forwarded header is a decoy the limiter must ignore.
 * @param {string} address
 * @param {object} [headers]
 * @returns {object}
 */
function phone(address, headers) {
  return {
    headers: Object.assign({ 'x-forwarded-for': '198.51.100.20' }, headers),
    socket: { remoteAddress: address }
  };
}

/**
 * The public question has only the agreed fields, and no connection metadata.
 * @param {object} dto
 * @param {boolean} named
 * @returns {void}
 */
function assertDto(dto, named) {
  const expected = named ? PUBLIC_KEYS : PUBLIC_KEYS.filter((key) => key !== 'participantName');
  assert.deepEqual(Object.keys(dto), expected);
  assert.equal(typeof dto.id, 'string');
  assert.ok(dto.id.length > 0);
  for (const cite of dto.citations) {
    assert.deepEqual(Object.keys(cite).sort(), ['evidenceId', 'label', 'type', 'url']);
  }
  const blob = JSON.stringify(dto);
  assert.doesNotMatch(blob, /198\.51\.100/);
  assert.doesNotMatch(blob, /203\.0\.113/);
  assert.doesNotMatch(blob, /honeypot|x-forwarded-for|remoteAddress|rateLimit|company/i);
  assert.equal(Object.prototype.hasOwnProperty.call(dto, 'suggestedFollowups'), false);
}

/**
 * A refusal page has no form and no way back into the dashboard.
 * @param {string} html
 * @returns {void}
 */
function assertClosedDoor(html) {
  assert.equal(typeof html, 'string');
  assert.doesNotMatch(html, /<form/i);
  assert.doesNotMatch(html, /dashboard/i);
  assert.doesNotMatch(html, /href=/i);
  assert.doesNotMatch(html, /\/login/);
  assert.doesNotMatch(html, /stage-state/);
  assert.doesNotMatch(html, /tanglelens\/reports/);
  assert.doesNotMatch(html, /tanglelens\/query/);
  assert.doesNotMatch(html, /<script/i);
}

describe('tanglelens audience Q&A (#3431)', () => {
  let root;
  let clock;
  let draw;
  let ids;
  let door;

  before(() => {
    root = fixtureRoot();
    clock = 1_000_000;
    draw = 0;
    ids = 0;
    door = harness({
      reportsRoot: root,
      liveDemoToken: 'live-demo-token-3431',
      now: () => clock,
      randomInt: (min, max) => {
        assert.equal(min, 0);
        assert.equal(max, 32);
        return draw++;
      },
      nextId: () => `q${++ids}`
    });
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * Open the one session on the shared door.
   * @returns {object}
   */
  function openSession() {
    return door.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'V6.7.5'
    });
  }

  it('refuses operator routes without an operator, and the public door does not consult that guard', () => {
    const thrown = harness({
      reportsRoot: root,
      resolveAccess: () => { throw new Error('public door must not ask'); },
      now: () => 0,
      randomInt: () => 0,
      nextId: () => 'q-public'
    });
    const page = thrown.hit('GET', '/qa/:code', { headers: {} }, { code: 'ABCDEF' });
    assert.equal(page.status, 404);
    assertClosedDoor(page.body);
    const submit = thrown.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.8'), { code: 'ABCDEF' }, {
      question: 'gate pass rate'
    });
    assert.equal(submit.status, 404);
    assert.equal(submit.body.code, 'QA_CODE_UNKNOWN');
    assert.deepEqual(Object.keys(submit.body).sort(), ['code', 'error']);

    const stranger = harness({
      reportsRoot: root,
      resolveAccess: () => ({ kind: 'unbound' }),
      liveDemoToken: 'live-demo-token-3431',
      now: () => 0,
      randomInt: () => 1,
      nextId: () => 'q-stranger'
    });
    for (const [method, pattern, body] of [
      ['POST', '/api/v6/tanglelens/qa/session', { action: 'create', reportId: 'v6.7.5' }],
      ['GET', '/api/v6/tanglelens/qa/queue', undefined],
      ['POST', '/api/v6/tanglelens/qa/:questionId/moderate', { action: 'dismiss' }]
    ]) {
      const refused = stranger.hit(method, pattern, { headers: {} }, { questionId: 'nope' }, body);
      assert.equal(refused.status, 401, pattern);
      assert.equal(refused.body.code, 'TANGLELENS_AUTH_REQUIRED');
    }
    const demo = stranger.hit('GET', '/api/v6/tanglelens/qa/queue', {
      headers: { 'x-tangleclaw-live-demo': 'live-demo-token-3431' }
    });
    assert.equal(demo.status, 200);
    assert.equal(demo.body.code, 'NO_SESSION');
    assert.deepEqual(demo.body.questions, []);
  });

  it('mints a six-character code for a real report and refuses a second open session', () => {
    const missing = door.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create'
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, 'REPORT_REQUIRED');
    const unknown = door.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'not-a-sprint'
    });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, 'REPORT_NOT_FOUND');
    const bad = door.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'publish' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'ACTION_INVALID');

    const created = openSession();
    assert.equal(created.status, 201);
    assert.deepEqual(Object.keys(created.body).sort(), ['code', 'reportId', 'status', 'url']);
    assert.equal(created.body.code, 'ABCDEF');
    assert.equal(created.body.url, '/qa/ABCDEF');
    assert.equal(created.body.reportId, 'v6.7.5');
    assert.equal(created.body.status, 'open');
    assert.match(created.body.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);

    const again = openSession();
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'SESSION_OPEN');
    const idle = door.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'rotate' });
    assert.equal(idle.status, 200);
  });

  it('serves a form only for the open code, and the form posts only to that code', () => {
    const open = door.hit('GET', '/qa/:code', { headers: {} }, { code: 'GHJKLM' });
    assert.equal(open.status, 200);
    assert.match(open.headers['Content-Type'], /^text\/html/);
    assert.equal(open.headers['Cache-Control'], 'no-store');
    assert.match(open.body, /action="\/api\/v6\/tanglelens\/qa\/GHJKLM\/submit"/);
    assert.match(open.body, /name="participantName"/);
    assert.match(open.body, /name="question"/);
    assert.match(open.body, /name="company"/);
    assert.match(open.body, /maxlength="40"/);
    assert.match(open.body, /maxlength="280"/);
    assert.doesNotMatch(open.body, /dashboard/i);
    assert.doesNotMatch(open.body, /href=/i);
    assert.doesNotMatch(open.body, /tanglelens\/reports/);
    assert.doesNotMatch(open.body, /stage-state/);
    const unknown = door.hit('GET', '/qa/:code', { headers: {} }, { code: 'ABCDEF' });
    assert.equal(unknown.status, 404);
    assertClosedDoor(unknown.body);
    assert.match(unknown.body, /not active/);
  });

  it('rotates the code, keeps the queue, and then closes submits without hiding the queue', () => {
    const before = door.calls.length;
    const accepted = door.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.5'), { code: 'GHJKLM' }, {
      participantName: '  Ada  ',
      question: '  highlight the gate pass rate  ',
      company: ''
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(accepted.body, { accepted: true });
    assert.equal(door.calls.length, before + 1);
    assert.equal(door.calls.at(-1).hasDraft, false);
    assert.equal(door.calls.at(-1).reportId, 'v6.7.5');

    const rotated = door.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'rotate' });
    assert.equal(rotated.status, 200);
    assert.equal(rotated.body.previousCode, 'GHJKLM');
    assert.equal(rotated.body.code, 'NPQRST');
    assert.equal(rotated.body.status, 'open');
    assert.notEqual(rotated.body.code, rotated.body.previousCode);

    const retired = door.hit('GET', '/qa/:code', { headers: {} }, { code: 'GHJKLM' });
    assert.equal(retired.status, 404);
    assertClosedDoor(retired.body);
    const retiredSubmit = door.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.50'), { code: 'GHJKLM' }, {
      question: 'gate pass rate'
    });
    assert.equal(retiredSubmit.status, 404);
    assert.equal(retiredSubmit.body.code, 'QA_CODE_UNKNOWN');

    const queued = door.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} });
    assert.equal(queued.status, 200);
    assert.equal(queued.body.questions.length, 1);
    assert.deepEqual(queued.body.session, { code: 'NPQRST', status: 'open', reportId: 'v6.7.5' }, 'the code after the rotate');
    const dto = queued.body.questions[0];
    assertDto(dto, true);
    assert.equal(dto.participantName, 'Ada');
    assert.equal(dto.question, 'highlight the gate pass rate');
    assert.equal(dto.status, 'pending_review');
    assert.equal(dto.id, 'q1');
    assert.equal(dto.epistemicStatus, 'verified');
    assert.ok(dto.citations.length > 0);
    assert.equal(dto.suggestedChartAction.action, 'highlight_bar');
    assert.equal(Object.prototype.hasOwnProperty.call(dto.suggestedChartAction, 'note'), false);

    const closed = door.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'close' });
    assert.equal(closed.status, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(closed.body, 'previousCode'), false);
    assert.equal(closed.body.status, 'closed');
    assert.equal(closed.body.code, 'NPQRST');
    const closedPage = door.hit('GET', '/qa/:code', { headers: {} }, { code: 'NPQRST' });
    assert.equal(closedPage.status, 410);
    assertClosedDoor(closedPage.body);
    assert.match(closedPage.body, /closed/);
    const late = door.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.51'), { code: 'NPQRST' }, {
      question: 'gate pass rate'
    });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, 'SESSION_CLOSED');
    const still = door.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} });
    assert.equal(still.body.questions.length, 1);
    assert.deepEqual(still.body.session, { code: 'NPQRST', status: 'closed', reportId: 'v6.7.5' });
    const rotateClosed = door.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'rotate' });
    assert.equal(rotateClosed.status, 409);
    assert.equal(rotateClosed.body.code, 'NO_SESSION');
    const closeAgain = door.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'close' });
    assert.equal(closeAgain.status, 409);
    assert.equal(closeAgain.body.code, 'NO_SESSION');
  });

  it('rejects bad input without spending the budget, counts honeypot hits, and ignores forwarded addresses', () => {
    const reopened = openSession();
    assert.equal(reopened.status, 201);
    const code = reopened.body.code;
    const blank = door.hit('POST', `/api/v6/tanglelens/qa/:code/submit`, phone('203.0.113.7'), { code }, {
      question: '   '
    });
    assert.equal(blank.status, 400);
    assert.equal(blank.body.code, 'QUESTION_INVALID');
    const huge = door.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.7'), { code }, {
      question: 'a'.repeat(281)
    });
    assert.equal(huge.status, 400);
    assert.equal(huge.body.code, 'QUESTION_INVALID');
    const name = door.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.7'), { code }, {
      participantName: 'n'.repeat(41),
      question: 'gate pass rate'
    });
    assert.equal(name.status, 400);
    assert.equal(name.body.code, 'NAME_INVALID');
    // An empty queue does not say NO_SESSION: a session is open here.
    assert.deepEqual(door.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} }).body, { questions: [], session: { code, status: 'open', reportId: 'v6.7.5' } });

    const started = door.calls.length;
    const trap = door.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.7'), { code }, {
      question: 'gate pass rate',
      company: 'Acme'
    });
    assert.equal(trap.status, 202);
    assert.deepEqual(trap.body, { accepted: true });
    assert.equal(door.calls.length, started);
    assert.equal(door.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} }).body.questions.length, 0);

    const cooled = door.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.7'), { code }, {
      question: 'gate pass rate'
    });
    assert.equal(cooled.status, 429);
    assert.equal(cooled.body.code, 'RATE_LIMITED');
    assert.equal(cooled.headers['Retry-After'], '15');
    assert.equal(Object.prototype.hasOwnProperty.call(cooled.body, 'retryAfter'), false);

    const other = door.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.8'), { code }, {
      question: 'gate pass rate for widget'
    });
    assert.equal(other.status, 202);
    clock += 15000;
    const named = door.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.7'), { code }, {
      participantName: '   ',
      question: 'zzzz quantum pineapple'
    });
    assert.equal(named.status, 202);
    const queue = door.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} });
    assert.equal(queue.body.questions.length, 2);
    const inferred = queue.body.questions.find((row) => row.question.includes('widget'));
    const unverified = queue.body.questions.find((row) => row.question.includes('pineapple'));
    assertDto(inferred, false);
    assert.equal(inferred.epistemicStatus, 'inferred');
    assert.ok(inferred.citations.length > 0);
    assertDto(unverified, false);
    assert.equal(unverified.epistemicStatus, 'unverified');
    assert.deepEqual(unverified.citations, []);
    assert.equal(unverified.suggestedChartAction, null);
    const blob = JSON.stringify(queue.body);
    assert.doesNotMatch(blob, /203\.0\.113/);
    assert.doesNotMatch(blob, /198\.51\.100/);
  });

  it('enforces fifteen seconds and five accepted submits in ten minutes', () => {
    const limited = harness({
      reportsRoot: root,
      now: () => clock,
      randomInt: () => 3,
      nextId: () => `budget-${clock}`
    });
    const created = limited.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'v6.7.5'
    });
    const code = created.body.code;
    const ask = () => limited.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.9'), { code }, {
      question: 'gate pass rate'
    });
    assert.equal(ask().status, 202);
    clock += 14999;
    const early = ask();
    assert.equal(early.status, 429);
    assert.equal(early.headers['Retry-After'], '1');
    clock += 1;
    for (let i = 0; i < 4; i++) {
      assert.equal(ask().status, 202, `accept ${i}`);
      clock += 15000;
    }
    const sixth = ask();
    assert.equal(sixth.status, 429);
    assert.equal(sixth.headers['Retry-After'], '525');
  });

  it('still queues a question when grounding throws or refuses', () => {
    for (const mode of ['throw', 'refuse']) {
      const broken = harness({
        reportsRoot: root,
        failGrounding: mode,
        now: () => 5,
        randomInt: () => 4,
        nextId: () => `fail-${mode}`
      });
      const created = broken.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
        action: 'create',
        reportId: 'v6.7.5'
      });
      const accepted = broken.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.11'), {
        code: created.body.code
      }, { question: 'gate pass rate' });
      assert.equal(accepted.status, 202, mode);
      const queued = broken.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} });
      const dto = queued.body.questions[0];
      assert.equal(dto.epistemicStatus, 'unverified');
      assert.deepEqual(dto.citations, []);
      assert.equal(dto.suggestedChartAction, null);
      assert.match(dto.draftAnswerMarkdown, /do not contain evidence/);
    }
  });

  it('moderates pending, inferred, verified, and edited drafts without touching the stage', () => {
    let serial = 0;
    const local = harness({
      reportsRoot: root,
      now: () => 10,
      randomInt: () => 2,
      nextId: () => `m${++serial}`
    });
    const created = local.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'v6.7.5'
    });
    const code = created.body.code;
    const ask = (address, body) => local.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone(address), { code }, body);
    assert.equal(ask('203.0.113.15', {
      participantName: 'Ada',
      question: 'highlight the gate pass rate'
    }).status, 202);
    assert.equal(ask('203.0.113.16', { question: 'gate pass rate for widget' }).status, 202);
    assert.equal(ask('203.0.113.17', { question: 'zzzz quantum pineapple' }).status, 202);
    const stageBefore = local.hit('GET', '/api/v6/tanglelens/stage-state', { headers: {} });
    const queue = local.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} });
    const verified = queue.body.questions.find((row) => row.epistemicStatus === 'verified');
    const inferred = queue.body.questions.find((row) => row.epistemicStatus === 'inferred');
    const unverified = queue.body.questions.find((row) => row.epistemicStatus === 'unverified');
    assert.ok(verified && inferred && unverified);
    const moderate = (id, body) => local.hit('POST', '/api/v6/tanglelens/qa/:questionId/moderate', { headers: {} }, {
      questionId: id
    }, body);

    const ungrounded = moderate(unverified.id, { action: 'approve_and_project' });
    assert.equal(ungrounded.status, 409);
    assert.equal(ungrounded.body.code, 'GROUNDING_REQUIRED');

    const edited = moderate(inferred.id, {
      action: 'edit_draft',
      draftAnswerMarkdown: '  A speaker note, not a citation.  ',
      citations: [{ evidenceId: 'caller', type: 'note', label: 'no', url: 'https://evil.example/secret' }],
      suggestedChartAction: { action: 'reset' }
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.question.draftAnswerMarkdown, 'A speaker note, not a citation.');
    assert.equal(edited.body.question.epistemicStatus, 'unverified');
    assert.deepEqual(edited.body.question.citations, inferred.citations);
    assert.deepEqual(edited.body.question.suggestedChartAction, inferred.suggestedChartAction);
    assert.doesNotMatch(JSON.stringify(edited.body), /evil\.example/);
    const approveEdit = moderate(inferred.id, { action: 'approve_and_project' });
    assert.equal(approveEdit.status, 409);
    assert.equal(approveEdit.body.code, 'GROUNDING_REQUIRED');

    const emptyDraft = moderate(verified.id, { action: 'edit_draft', draftAnswerMarkdown: '   ' });
    assert.equal(emptyDraft.status, 400);
    assert.equal(emptyDraft.body.code, 'DRAFT_INVALID');
    const longDraft = moderate(verified.id, { action: 'edit_draft', draftAnswerMarkdown: 'a'.repeat(2001) });
    assert.equal(longDraft.status, 400);
    assert.equal(longDraft.body.code, 'DRAFT_INVALID');

    const approved = moderate(verified.id, { action: 'approve_and_project' });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.question.status, 'approved');
    assertDto(approved.body.question, true);
    const stageAfter = local.hit('GET', '/api/v6/tanglelens/stage-state', { headers: {} });
    assert.deepEqual(stageAfter.body, stageBefore.body);

    const editApproved = moderate(verified.id, { action: 'edit_draft', draftAnswerMarkdown: 'no' });
    assert.equal(editApproved.status, 409);
    assert.equal(editApproved.body.code, 'INVALID_TRANSITION');
    const again = moderate(verified.id, { action: 'approve_and_project' });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'INVALID_TRANSITION');

    const dismissed = moderate(verified.id, { action: 'dismiss' });
    assert.equal(dismissed.status, 200);
    assert.equal(dismissed.body.question.status, 'dismissed');
    const dismissAgain = moderate(verified.id, { action: 'dismiss' });
    assert.equal(dismissAgain.status, 409);
    assert.equal(dismissAgain.body.code, 'INVALID_TRANSITION');
    const dismissPending = moderate(unverified.id, { action: 'dismiss' });
    assert.equal(dismissPending.status, 200);
    assert.equal(dismissPending.body.question.status, 'dismissed');

    const missing = moderate('missing', { action: 'dismiss' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'QUESTION_NOT_FOUND');
    const weird = moderate(unverified.id, { action: 'publish' });
    assert.equal(weird.status, 400);
    assert.equal(weird.body.code, 'ACTION_INVALID');
  });

  it('counts each proxied phone apart and ignores a direct or malformed forwarded header', () => {
    let clock = 2_000_000;
    let serial = 0;
    const proxied = harness({
      reportsRoot: root,
      now: () => clock,
      randomInt: () => 0,
      nextId: () => `proxy-${++serial}`
    });
    const created = proxied.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'v6.7.5'
    });
    const code = created.body.code;
    /**
     * @param {string} socketAddress
     * @param {string|string[]|undefined} forwarded - Omit for no forwarded header.
     * @returns {object}
     */
    const ask = (socketAddress, forwarded) => proxied.hit(
      'POST',
      '/api/v6/tanglelens/qa/:code/submit',
      {
        headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
        socket: { remoteAddress: socketAddress }
      },
      { code },
      { question: 'gate pass rate' }
    );

    assert.equal(ask('127.0.0.1', '203.0.113.10').status, 202);
    assert.equal(ask('127.0.0.1', '203.0.113.10').status, 429);
    assert.equal(ask('::1', '203.0.113.11').status, 202);
    assert.equal(ask('::ffff:127.0.0.1', '203.0.113.10').status, 429);
    assert.equal(ask('127.0.0.2', '2001:db8::20').status, 202);
    assert.equal(ask('127.0.0.1', '[2001:db8::21]').status, 202);
    assert.equal(ask('::ffff:127.0.0.1', '::ffff:203.0.113.30').status, 202);
    assert.equal(ask('127.0.0.1', '::FFFF:203.0.113.30').status, 429);
    assert.equal(ask('::1', '203.0.113.12').status, 202);

    assert.equal(ask('198.51.100.8', '203.0.113.10').status, 202);
    assert.equal(ask('198.51.100.8', '198.51.100.99').status, 429);
    assert.equal(ask('198.51.100.9', '203.0.113.10').status, 202);
    assert.equal(ask('2001:db8::50', '203.0.113.12').status, 202);
    assert.equal(ask('2001:db8::50', '198.51.100.70').status, 429);
    assert.equal(ask('127.0.0.1', '203.0.113.11').status, 429);

    assert.equal(ask('127.0.0.1', '203.0.113.10, 203.0.113.99').status, 202);
    assert.equal(ask('127.0.0.1', 'not-an-ip').status, 429);
    assert.equal(ask('127.0.0.1', ['203.0.113.50', '203.0.113.51']).status, 429);
    assert.equal(ask('127.0.0.1', '203.0.113.50:443').status, 429);
    assert.equal(ask('127.0.0.1', '   ').status, 429);
    assert.equal(ask('127.0.0.1').status, 429);
    assert.equal(ask('127.0.0.1', '203.0.113.40').status, 202);
    clock += 15000;
    assert.equal(ask('::ffff:127.0.0.1', '203.0.113.10').status, 202);

    const blob = JSON.stringify(proxied.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} }).body);
    assert.doesNotMatch(blob, /203\.0\.113/);
    assert.doesNotMatch(blob, /198\.51\.100/);
    assert.doesNotMatch(blob, /2001:db8/i);
    assert.doesNotMatch(blob, /x-forwarded-for|remoteAddress|rateLimit/i);
  });

  it('round-trips only the server session and an approved card on the stage route', () => {
    let serial = 0;
    const local = harness({
      reportsRoot: root,
      now: () => 80_000 + serial,
      randomInt: () => 0,
      nextId: () => `stage-${++serial}`
    });
    const postStage = (state) => local.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, { state });
    const getStage = () => local.hit('GET', '/api/v6/tanglelens/stage-state', { headers: {} });
    const forged = postStage({
      qaSession: { code: 'ZZZZZZ', status: 'open', qrMode: 'bumper', reportId: 'secret-report' },
      qaSpotlight: {
        status: 'approved',
        id: 'missing',
        answer: 'forged answer',
        draftAnswerMarkdown: 'draft leak',
        citations: [{ evidenceId: 'x', type: 'url', label: 'x', url: 'http://10.1.1.1/secret?token=abc' }]
      },
      scenes: []
    });
    assert.equal(forged.status, 200);
    assert.equal(forged.body.state.qaSession, null);
    assert.equal(forged.body.state.qaSpotlight, null);
    assert.equal(getStage().body.state.qaSpotlight, null);

    const created = local.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'v6.7.5'
    });
    const code = created.body.code;
    assert.equal(code, 'AAAAAA');
    const ask = (address, body) => local.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone(address), { code }, body);
    assert.equal(ask('203.0.113.15', { participantName: 'Ada', question: 'highlight the gate pass rate' }).status, 202);
    assert.equal(ask('203.0.113.16', { question: 'gate pass rate for widget' }).status, 202);
    assert.equal(ask('203.0.113.17', { question: 'zzzz quantum pineapple' }).status, 202);
    const queue = local.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} }).body.questions;
    const verified = queue.find((row) => row.epistemicStatus === 'verified');
    const inferred = queue.find((row) => row.epistemicStatus === 'inferred');
    const unverified = queue.find((row) => row.epistemicStatus === 'unverified');
    assert.ok(verified && inferred && unverified);
    const moderate = (id, body) => local.hit('POST', '/api/v6/tanglelens/qa/:questionId/moderate', { headers: {} }, {
      questionId: id
    }, body);

    const pending = postStage({
      sceneIndex: 0,
      notes: 'speaker secret',
      scenes: [{ id: 'live', title: 'Live', headline: 'H', answer: 'A', epistemicStatus: 'verified', notes: 'do not share' }],
      qaSession: { code: 'ZZZZZZ', status: 'closed', qrMode: 'bumper', url: 'https://evil.example/qa' },
      qaSpotlight: {
        status: 'approved',
        id: verified.id,
        participantName: 'Mallory',
        question: 'forged question',
        answer: 'forged answer',
        draftAnswerMarkdown: verified.draftAnswerMarkdown,
        epistemicStatus: 'verified',
        citations: [{ evidenceId: 'leak', type: 'url', label: 'Leak', url: 'https://user:pw@10.1.1.1/secret?token=abc' }],
        chartHighlight: { chartId: 'forged-chart', key: 'forged-key' },
        note: 'operator aside'
      }
    });
    assert.equal(pending.body.state.qaSession.code, 'AAAAAA');
    assert.equal(pending.body.state.qaSession.qrMode, 'bumper');
    assert.equal(pending.body.state.qaSession.status, 'open');
    assert.deepEqual(Object.keys(pending.body.state.qaSession).sort(), ['code', 'qrMode', 'status']);
    assert.equal(pending.body.state.qaSpotlight, null);
    assert.equal(pending.body.state.scenes[0].title, 'Live');
    assert.equal(pending.body.state.scenes[0].epistemicStatus, 'unverified');
    assert.equal(JSON.stringify(pending.body).includes('speaker secret'), false);
    assert.equal(JSON.stringify(pending.body).includes('do not share'), false);

    assert.equal(moderate(verified.id, { action: 'approve_and_project' }).status, 200);
    assert.equal(moderate(inferred.id, { action: 'approve_and_project' }).status, 200);
    const named = postStage({
      qaSession: { qrMode: 'corner' },
      qaSpotlight: {
        id: verified.id,
        answer: 'forged answer',
        draftAnswerMarkdown: 'still a draft field',
        citations: [{ url: 'http://10.1.1.1/secret?token=abc' }],
        epistemicStatus: 'unverified',
        chartHighlight: { chartId: 'forged-chart', key: 'forged-key', caption: 'hidden caption' }
      }
    });
    const spot = named.body.state.qaSpotlight;
    assert.equal(spot.status, 'approved');
    assert.equal(spot.id, verified.id);
    assert.equal(spot.participantName, 'Ada');
    assert.equal(spot.question, verified.question);
    assert.equal(spot.answer, verified.draftAnswerMarkdown);
    assert.equal(spot.epistemicStatus, verified.epistemicStatus);
    assert.deepEqual(spot.citations.map((cite) => cite.url), verified.citations.map((cite) => routes.publicHttpUrl(cite.url)));
    for (const cite of spot.citations) {
      assert.deepEqual(Object.keys(cite).sort(), ['evidenceId', 'label', 'type', 'url']);
    }
    if (verified.suggestedChartAction && verified.suggestedChartAction.targetChartId && verified.suggestedChartAction.targetKey) {
      assert.deepEqual(spot.chartHighlight, {
        chartId: verified.suggestedChartAction.targetChartId,
        key: verified.suggestedChartAction.targetKey
      });
    } else {
      assert.equal(spot.chartHighlight, null);
    }
    assert.equal(Object.hasOwn(spot, 'draftAnswerMarkdown'), false);
    assert.equal(Object.hasOwn(spot.chartHighlight || {}, 'caption'), false);
    assert.equal(named.body.state.qaSession.qrMode, 'corner');
    const hidden = postStage({ qaSession: { qrMode: 'fullscreen' }, qaSpotlight: { id: inferred.id, answer: 'no' } });
    assert.equal(hidden.body.state.qaSession.qrMode, 'hidden');
    assert.equal(hidden.body.state.qaSpotlight.answer, inferred.draftAnswerMarkdown);
    assert.equal(Object.hasOwn(hidden.body.state.qaSpotlight, 'participantName'), false);
    const fetched = getStage();
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.body.state.qaSpotlight, hidden.body.state.qaSpotlight);
    assert.deepEqual(fetched.body.state.qaSession, hidden.body.state.qaSession);

    local.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'close' });
    const closed = postStage({
      qaSession: { code: 'ZZZZZZ', status: 'open', qrMode: 'bumper' },
      qaSpotlight: { id: verified.id }
    });
    assert.equal(closed.body.state.qaSession.status, 'closed');
    assert.equal(closed.body.state.qaSession.code, 'AAAAAA');
    assert.equal(closed.body.state.qaSpotlight.id, verified.id);
    assert.equal(moderate(verified.id, { action: 'dismiss' }).status, 200);
    const dismissed = postStage({ qaSpotlight: { id: verified.id, status: 'approved', answer: 'forged answer' } });
    assert.equal(dismissed.body.state.qaSpotlight, null);
    const pendingCard = postStage({ qaSpotlight: { id: unverified.id, status: 'approved' } });
    assert.equal(pendingCard.body.state.qaSpotlight, null);
    const cleared = postStage({ scenes: [{ id: 'kept', title: 'Kept', headline: 'H', answer: 'A', epistemicStatus: 'unverified' }] });
    assert.equal(cleared.body.state.qaSession, null);
    assert.equal(cleared.body.state.qaSpotlight, null);
    assert.equal(getStage().body.state.scenes[0].id, 'kept');

    const packed = JSON.stringify(getStage().body);
    assert.equal(packed.includes('draftAnswerMarkdown'), false);
    assert.equal(packed.includes('forged answer'), false);
    assert.equal(packed.includes('ZZZZZZ'), false);
    assert.equal(packed.includes('secret-report'), false);
    assert.equal(packed.includes('token=abc'), false);
    assert.equal(packed.includes('10.1.1.1'), false);
    assert.equal(packed.includes('speaker secret'), false);
    assert.equal(packed.includes('203.0.113'), false);
    assert.equal(packed.includes('198.51.100'), false);
    assert.equal(packed.includes('operator aside'), false);
    assert.doesNotMatch(packed, /draftAnswerMarkdown|suggestedChartAction|company|honeypot/);
  });

  it('cannot reissue the code it just retired, even when the source is stuck', () => {
    const stuck = harness({
      reportsRoot: root,
      now: () => 1,
      randomInt: () => 0,
      nextId: () => 'stuck-1'
    });
    const created = stuck.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'v6.7.5'
    });
    assert.equal(created.body.code, 'AAAAAA');
    const rotated = stuck.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'rotate' });
    assert.equal(rotated.body.previousCode, 'AAAAAA');
    assert.notEqual(rotated.body.code, 'AAAAAA');
    assert.match(rotated.body.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    const oldPage = stuck.hit('GET', '/qa/:code', { headers: {} }, { code: 'AAAAAA' });
    assert.equal(oldPage.status, 404);
  });

  it('prunes expired address buckets and evicts the oldest insertion at the cap', () => {
    let clock = 3_000_000;
    let serial = 0;
    const seen = [];
    const local = harness({
      reportsRoot: root,
      now: () => clock,
      randomInt: () => 5,
      nextId: () => `bound-${++serial}`,
      maxAddresses: 3,
      onBound: (bound) => seen.push({ addresses: bound.addresses, questions: bound.questions })
    });
    const created = local.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'v6.7.5'
    });
    const code = created.body.code;
    const ask = (address, body) => local.hit(
      'POST',
      '/api/v6/tanglelens/qa/:code/submit',
      phone(address),
      { code },
      body || { question: 'gate pass rate' }
    );
    const A = '203.0.113.31';
    const B = '203.0.113.32';
    const C = '203.0.113.33';
    const D = '203.0.113.34';
    assert.equal(ask(A).status, 202);
    assert.equal(ask(B).status, 202);
    assert.equal(ask(C).status, 202);
    assert.equal(seen[seen.length - 1].addresses, 3);

    assert.equal(ask(D).status, 202);
    assert.equal(seen[seen.length - 1].addresses, 3);
    const retried = ask(A);
    assert.equal(retried.status, 202);
    assert.deepEqual(retried.body, { accepted: true });
    assert.equal(seen[seen.length - 1].addresses, 3);
    const kept = ask(C);
    assert.equal(kept.status, 429);
    assert.equal(kept.body.code, 'RATE_LIMITED');
    assert.equal(seen.length, 5);

    const beforeFlood = local.calls.length;
    const queuedBefore = local.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} }).body.questions.length;
    for (let i = 0; i < 24; i++) {
      const trap = ask(`198.51.100.${40 + i}`, { question: 'gate pass rate', company: 'not-a-person' });
      assert.equal(trap.status, 202);
      assert.deepEqual(trap.body, { accepted: true });
      assert.ok(seen[seen.length - 1].addresses <= 3);
    }
    assert.equal(local.calls.length, beforeFlood);
    const queued = local.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} });
    assert.equal(queued.body.questions.length, queuedBefore);
    assert.doesNotMatch(JSON.stringify(queued.body), /not-a-person/);

    clock += (10 * 60 * 1000) + 1;
    const fresh = ask('203.0.113.80');
    assert.equal(fresh.status, 202);
    assert.equal(seen[seen.length - 1].addresses, 1);
    assert.equal(local.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} }).body.questions.length, queuedBefore + 1);
  });

  it('clears the submit budget on a fresh create after close and keeps it across rotate', () => {
    const local = harness({
      reportsRoot: root,
      now: () => 4_000_000,
      randomInt: () => 6,
      nextId: () => 'fresh-1'
    });
    const open = () => local.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'v6.7.5'
    });
    const created = open();
    assert.equal(created.status, 201);
    const ask = (code) => local.hit(
      'POST',
      '/api/v6/tanglelens/qa/:code/submit',
      phone('203.0.113.41'),
      { code },
      { question: 'gate pass rate' }
    );
    assert.equal(ask(created.body.code).status, 202);
    const blocked = open();
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'SESSION_OPEN');
    assert.equal(ask(created.body.code).status, 429);
    const rotated = local.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'rotate' });
    assert.equal(rotated.status, 200);
    assert.equal(ask(rotated.body.code).status, 429);
    assert.equal(ask(created.body.code).status, 404);
    const closed = local.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, { action: 'close' });
    assert.equal(closed.status, 200);
    const reopened = open();
    assert.equal(reopened.status, 201);
    assert.notEqual(reopened.body.code, rotated.body.code);
    const accepted = ask(reopened.body.code);
    assert.equal(accepted.status, 202);
    assert.deepEqual(accepted.body, { accepted: true });
  });

  it('refuses a full session before grounding or recording that address', () => {
    let serial = 0;
    const seen = [];
    const local = harness({
      reportsRoot: root,
      now: () => 9_000_000,
      randomInt: () => 3,
      nextId: () => `full-${++serial}`,
      maxQuestions: 2,
      onBound: (bound) => seen.push(bound.addresses)
    });
    const created = local.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'v6.7.5'
    });
    const code = created.body.code;
    const ask = (address, body) => local.hit(
      'POST',
      '/api/v6/tanglelens/qa/:code/submit',
      phone(address),
      { code },
      body || { question: 'gate pass rate' }
    );
    assert.equal(ask('203.0.113.21').status, 202);
    assert.equal(ask('203.0.113.22').status, 202);
    assert.equal(local.calls.length, 2);
    assert.deepEqual(seen, [1, 2]);
    const third = ask('203.0.113.23');
    assert.equal(third.status, 429);
    assert.equal(third.body.code, 'QUEUE_FULL');
    assert.equal(third.body.error, 'This audience session already holds the maximum number of questions.');
    assert.equal(third.headers['Retry-After'], undefined);
    assert.deepEqual(Object.keys(third.body).sort(), ['code', 'error']);
    assert.equal(local.calls.length, 2);
    assert.deepEqual(seen, [1, 2]);
    const cooled = ask('203.0.113.21');
    assert.equal(cooled.status, 429);
    assert.equal(cooled.body.code, 'RATE_LIMITED');
    assert.equal(typeof cooled.headers['Retry-After'], 'string');
    assert.equal(local.calls.length, 2);
    const queue = local.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} });
    assert.equal(queue.body.questions.length, 2);
    const dismissed = local.hit('POST', '/api/v6/tanglelens/qa/:questionId/moderate', { headers: {} }, {
      questionId: queue.body.questions[0].id
    }, { action: 'dismiss' });
    assert.equal(dismissed.status, 200);
    const fourth = ask('203.0.113.24');
    assert.equal(fourth.status, 429);
    assert.equal(fourth.body.code, 'QUEUE_FULL');
    assert.equal(local.calls.length, 2);
    assert.deepEqual(seen, [1, 2]);
    const trap = ask('203.0.113.25', { question: 'gate pass rate', company: 'not-a-person' });
    assert.equal(trap.status, 202);
    assert.deepEqual(trap.body, { accepted: true });
    assert.equal(local.calls.length, 2);
    assert.deepEqual(seen, [1, 2, 3]);
    assert.equal(local.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} }).body.questions.length, 2);
  });

  it('stores a clipped draft, eight public citations, and clipped chart strings', () => {
    const citations = [{
      evidenceId: 'e'.repeat(180),
      type: 't'.repeat(60),
      label: 'l'.repeat(250),
      url: 'https://user:pw@10.1.1.1/secret?token=abc#frag',
      note: 'private-note'
    }];
    for (let n = 1; n <= 11; n++) {
      citations.push({
        evidenceId: 'e'.repeat(180),
        type: 'report',
        label: 'l'.repeat(250),
        url: n === 2
          ? 'http://10.1.1.1/secret?token=abc#frag'
          : `https://example.com/c${n}?token=abc#frag`,
        note: 'private-note'
      });
    }
    const local = harness({
      reportsRoot: root,
      now: () => 8_000_000,
      randomInt: () => 7,
      nextId: () => 'dto-1',
      ground: () => ({
        ok: true,
        body: {
          epistemicStatus: 'verified',
          answerMarkdown: ` ${'A'.repeat(2500)} `,
          citations,
          chartAction: {
            action: 'x'.repeat(100),
            targetChartId: 'c'.repeat(120),
            targetKey: 'k'.repeat(120),
            caption: 'p'.repeat(400),
            note: 'secret-note'
          }
        }
      })
    });
    const created = local.hit('POST', '/api/v6/tanglelens/qa/session', { headers: {} }, {}, {
      action: 'create',
      reportId: 'v6.7.5'
    });
    const accepted = local.hit('POST', '/api/v6/tanglelens/qa/:code/submit', phone('203.0.113.60'), {
      code: created.body.code
    }, { question: 'gate pass rate' });
    assert.equal(accepted.status, 202);
    assert.deepEqual(accepted.body, { accepted: true });
    assert.equal(local.calls.length, 1);
    const queued = local.hit('GET', '/api/v6/tanglelens/qa/queue', { headers: {} });
    const dto = queued.body.questions[0];
    assertDto(dto, false);
    assert.equal(dto.draftAnswerMarkdown.length, 2000);
    assert.equal(dto.draftAnswerMarkdown, 'A'.repeat(2000));
    assert.equal(dto.epistemicStatus, 'verified');
    assert.equal(dto.citations.length, 8);
    assert.equal(dto.citations[0].url, '');
    assert.equal(dto.citations[1].url, 'https://example.com/c1');
    assert.equal(dto.citations[2].url, '');
    assert.equal(dto.citations[0].evidenceId, 'e'.repeat(120));
    assert.equal(dto.citations[0].type, 't'.repeat(40));
    assert.equal(dto.citations[0].label, 'l'.repeat(200));
    assert.deepEqual(Object.keys(dto.citations[1]).sort(), ['evidenceId', 'label', 'type', 'url']);
    assert.equal(dto.suggestedChartAction.action, 'x'.repeat(80));
    assert.equal(dto.suggestedChartAction.targetChartId, 'c'.repeat(80));
    assert.equal(dto.suggestedChartAction.targetKey, 'k'.repeat(80));
    assert.equal(dto.suggestedChartAction.caption, 'p'.repeat(300));
    assert.deepEqual(Object.keys(dto.suggestedChartAction).sort(), ['action', 'caption', 'targetChartId', 'targetKey']);
    const blob = JSON.stringify(queued.body);
    assert.equal(blob.includes('token=abc'), false);
    assert.equal(blob.includes('user:pw'), false);
    assert.equal(blob.includes('10.1.1.1'), false);
    assert.equal(blob.includes('private-note'), false);
    assert.equal(blob.includes('secret-note'), false);
  });

  it('keeps the public door off the launch-binding floor and off every other Q&A route', () => {
    assert.equal(routes.isPublicAudienceRequest('GET', '/qa/ABCDEF'), true);
    assert.equal(routes.isPublicAudienceRequest('GET', '/qa/abcdef'), false);
    assert.equal(routes.isPublicAudienceRequest('GET', '/qa/ABCDE'), false);
    assert.equal(routes.isPublicAudienceRequest('GET', '/qa/ABCDEF/extra'), false);
    assert.equal(routes.isPublicAudienceRequest('POST', '/api/v6/tanglelens/qa/ABCDEF/submit'), true);
    assert.equal(routes.isPublicAudienceRequest('POST', '/api/v6/tanglelens/qa/session'), false);
    assert.equal(routes.isPublicAudienceRequest('POST', '/api/v6/tanglelens/qa/ABCDEF/moderate'), false);
    assert.equal(routes.isAudiencePagePath('/qa/NPQRST'), true);
    assert.equal(routes.isAudiencePagePath('/api/v6/tanglelens/qa/NPQRST/submit'), false);

    const submit = guard.exceptionFor('POST', '/api/v6/tanglelens/qa/:code/submit');
    assert.equal(submit.kind, guard.EXCEPTION_KINDS.PUBLIC);
    assert.equal(guard.exceptionFor('POST', '/api/v6/tanglelens/qa/session'), null);
    assert.equal(guard.exceptionFor('POST', '/api/v6/tanglelens/qa/:questionId/moderate'), null);
    const unbound = { resolveAccess: () => ({ kind: 'unbound', reason: null }), currentSession: () => null };
    assert.equal(guard.judge({ headers: {} }, {
      method: 'POST',
      pattern: '/api/v6/tanglelens/qa/:code/submit'
    }, unbound).allowed, true);
    assert.equal(guard.judge({ headers: {} }, {
      method: 'POST',
      pattern: '/api/v6/tanglelens/qa/session'
    }, unbound).allowed, false);
  });
});

describe('stage relay clock across a server restart (#3905)', () => {
  const STAGE = '/api/v6/tanglelens/stage-state';
  const STARTED = 1_800_000_000_000;
  let root;

  before(() => {
    root = fixtureRoot();
  });
  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * One server's relay, from its start until the next `serve` replaces it.
   * @param {object} [options]
   * @returns {{post: function(object): object, publish: function(string): object, read: function(): object}}
   */
  function serve(options) {
    const door = harness(Object.assign({ reportsRoot: root }, options));
    const post = (state) => door.hit('POST', STAGE, null, {}, { state }).body;
    return {
      post,
      publish: (title) => post({ sceneIndex: 0, scenes: [{ id: 'only', title, headline: title, answer: title }] }),
      read: () => door.hit('GET', STAGE).body
    };
  }

  /**
   * A stage window running the shipped page script. It has no channel, so only
   * the relay can change it.
   * @param {{up: object}} server - `up` is the relay that answers right now.
   * @param {object} [extra] - Window options over these defaults.
   * @returns {{stage: object, tick: function(): Promise<void>}}
   */
  function openWindow(server, extra) {
    const page = { console, URL, URLSearchParams };
    page.window = page;
    vm.createContext(page);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-stage.js'), 'utf8'), page);
    const timers = [];
    const stage = page.tcTangleLensCreateStage(makeDocument().doc, Object.assign({
      mode: 'audience',
      pageUrl: 'https://example.test/app',
      now: () => 0,
      every: (_ms, fn) => timers.push(fn),
      cancel() {},
      channelFactory: () => null,
      relayFetch: async (_url, init) => {
        const body = init.method === 'POST' ? server.up.post(JSON.parse(init.body).state) : server.up.read();
        return { ok: true, json: async () => structuredClone(body) };
      }
    }, extra));
    return {
      stage,
      async tick() {
        timers.forEach((fn) => fn());
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
  }

  it('carries the caller\'s clock back as origin on its copy and on the served snapshot, never inherited (#3899, W8-1-R2)', () => {
    const up = serve();
    const scenes = [{ id: 'only', title: 'T', headline: 'T', answer: 'T' }];
    const copy = up.post({ epoch: 0, revision: 3, lamport: 3, writerId: 'presenter-a', sceneIndex: 0, scenes });
    assert.deepEqual(copy.state.origin, { epoch: 0, revision: 3, writerId: 'presenter-a' });
    assert.equal(copy.state.writerId, 'tanglelens-relay', 'the relay\'s own stamp is untouched');
    assert.equal(copy.state.revision, copy.revision);
    assert.deepEqual(up.read().state.origin, { epoch: 0, revision: 3, writerId: 'presenter-a' });
    assert.equal(Object.hasOwn(up.post({ sceneIndex: 0, scenes }).state, 'origin'), false, 'no writer id, no origin');
    assert.equal(Object.hasOwn(up.read().state, 'origin'), false, 'and nothing inherited from the copy before');
  });

  it('a presenter running the shipped page script against this relay never shows an earlier scene after a later one when its posts are answered late (#3899)', async () => {
    const server = { up: serve() };
    const held = [];
    const presenter = openWindow(server, {
      mode: 'presenter',
      writerId: 'presenter-a',
      relayFetch: async (_url, init) => {
        if (init.method !== 'POST') return { ok: true, json: async () => structuredClone(server.up.read()) };
        // The relay takes the change at once; its answer reaches the window only when released.
        const body = server.up.post(JSON.parse(init.body).state);
        return new Promise((resolve) => held.push(() => resolve({ ok: true, json: async () => structuredClone(body) })));
      }
    });
    await presenter.stage.ready;
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const next = async () => { presenter.stage.root.querySelector('.tanglelens-next').dispatch('click'); await settle(); };
    await next();
    await next();
    assert.equal(held.length, 2);
    assert.equal(presenter.stage.getState().sceneIndex, 2);
    held[0]();
    await settle();
    assert.equal(presenter.stage.getState().sceneIndex, 2, 'the relay\'s late copy of the first change is not adopted over the second');
    held[1]();
    await settle();
    assert.equal(presenter.stage.getState().sceneIndex, 2);
    assert.equal(server.up.read().state.origin.writerId, 'presenter-a');
    assert.equal(server.up.read().state.sceneIndex, 2, 'the relay holds the second change');
  });

  it('puts the first publish above everything the old server sent, still in epoch 0', () => {
    const old = serve({ stageNow: () => STARTED });
    const sent = ['one', 'two', 'three'].map((title) => old.publish(title));
    assert.deepEqual(sent.map((body) => body.revision), [STARTED + 1, STARTED + 2, STARTED + 3]);
    // Three publishes in three milliseconds is the fastest pace the start time covers.
    const next = serve({ stageNow: () => STARTED + 3 }).publish('after the restart');
    assert.equal(next.revision, STARTED + 4);
    for (const body of [...sent, next]) {
      assert.equal(body.epoch, 0);
      assert.equal(body.state.epoch, 0);
      assert.equal(body.lamport, body.revision);
      assert.equal(body.state.revision, body.revision);
      assert.equal(body.state.lamport, body.revision);
    }
  });

  it('starts from the system clock when nothing is named, and at 0/0 when the time is unusable', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: STARTED });
    const production = serve().publish('production');
    assert.deepEqual([production.epoch, production.revision], [0, STARTED + 1]);
    for (const time of [undefined, NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
      const body = serve({ stageNow: () => time }).publish('unusable time');
      assert.deepEqual([body.epoch, body.revision], [0, 1], String(time));
    }
  });

  it('uses a named clock as given, or 0/0 when it is invalid, and never reads the time', () => {
    const stageNow = () => { throw new Error('a named clock must not read the time'); };
    const named = serve({ stageClock: { epoch: 4, revision: 9 }, stageNow }).publish('named');
    assert.deepEqual([named.epoch, named.revision], [4, 10]);
    const zero = serve({ stageClock: { epoch: 0, revision: 0 }, stageNow }).publish('zero');
    assert.deepEqual([zero.epoch, zero.revision], [0, 1]);
    for (const stageClock of [
      null, false, 0, '', 'soon', {}, { epoch: 4 }, { revision: 9 },
      { epoch: 4, revision: -1 }, { epoch: 4, revision: 1.5 }, { epoch: -1, revision: 9 },
      { epoch: 4, revision: Number.MAX_SAFE_INTEGER }
    ]) {
      const body = serve({ stageClock, stageNow }).publish('invalid');
      assert.deepEqual([body.epoch, body.revision], [0, 1], JSON.stringify(stageClock));
    }
  });

  it('a window left open shows the first publish after the restart, polling or once its stream drops', async () => {
    const streams = [];
    const listeners = {
      'polling only': {},
      'stream drops': { eventSource: function Stream() { streams.push(this); } }
    };
    for (const [label, extra] of Object.entries(listeners)) {
      const server = { up: serve({ stageNow: () => STARTED }) };
      ['one', 'two', 'three'].forEach((title) => server.up.publish(title));
      const open = openWindow(server, extra);
      await open.stage.ready;
      assert.equal(open.stage.getState().scenes[0].title, 'three', label);

      server.up = serve({ stageNow: () => STARTED + 60_000 });
      streams.splice(0).forEach((stream) => stream.onerror());
      await open.tick();
      assert.equal(open.stage.getState().scenes[0].title, 'three', `${label}: nothing published yet`);
      server.up.publish('after the restart');
      await open.tick();
      assert.equal(open.stage.getState().scenes[0].title, 'after the restart', label);
      open.stage.destroy();
    }
  });

  it('a presenter left open takes the restarted server\'s copy of what it publishes', async () => {
    const server = { up: serve({ stageNow: () => STARTED }) };
    ['one', 'two', 'three'].forEach((title) => server.up.publish(title));
    const presenter = openWindow(server, { mode: 'presenter', writerId: 'presenter' });
    await presenter.stage.ready;

    server.up = serve({ stageNow: () => STARTED + 60_000 });
    presenter.stage.root.querySelector('.tanglelens-reset').dispatch('click');
    assert.equal(presenter.stage.getState().writerId, 'presenter');
    await new Promise((resolve) => setImmediate(resolve));
    const held = presenter.stage.getState();
    assert.equal(held.writerId, 'tanglelens-relay');
    assert.equal(held.revision, STARTED + 60_001);
    assert.equal(held.revision, server.up.read().revision);
    presenter.stage.destroy();
  });
});

describe('audience door through the real request handler (#3431)', () => {
  const store = require('../lib/store');
  const hostInventory = require('../lib/host-inventory');
  const { handleRequest } = require('../server');
  let tempDir;
  let prevBase;
  let realExec;

  before(() => {
    // The request path probes overlay DNS. The Medium guard refuses that
    // child_process call even though the product catches it, so the suite
    // answers the probe itself: no name, and no live tailscale status.
    realExec = hostInventory._internal.execSync;
    hostInventory._internal.execSync = () => JSON.stringify({ BackendState: 'NeedsLogin', Self: {} });
    hostInventory._resetForTest();
    prevBase = store._getBasePath();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-qa-door-'));
    store.close();
    store._setBasePath(tempDir);
    store.init();
    const cfg = store.config.load();
    cfg.authEnabled = true;
    store.config.save(cfg);
  });

  after(() => {
    hostInventory._internal.execSync = realExec;
    hostInventory._resetForTest();
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * A response that records writeHead the way the page helper uses it.
   * @returns {object}
   */
  function mockRes() {
    return {
      statusCode: 0,
      body: '',
      headers: {},
      headersSent: false,
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      writeHead(status, headers) {
        this.statusCode = status;
        this.headersSent = true;
        for (const [key, value] of Object.entries(headers || {})) this.headers[key.toLowerCase()] = value;
      },
      end(chunk) { if (chunk != null) this.body = String(chunk); }
    };
  }

  /**
   * Drive one request through handleRequest.
   * @param {string} method
   * @param {string} url
   * @param {object} [extra]
   * @returns {Promise<object>}
   */
  async function send(method, url, extra = {}) {
    const raw = extra.body == null ? null : Buffer.from(JSON.stringify(extra.body));
    const req = {
      url,
      method,
      headers: Object.assign({ host: '127.0.0.1:3102' }, extra.headers),
      socket: { remoteAddress: '203.0.113.40' },
      on(event, cb) {
        if (!raw) {
          if (event === 'end') process.nextTick(cb);
          return;
        }
        if (event === 'data') process.nextTick(() => cb(raw));
        if (event === 'end') process.nextTick(cb);
      }
    };
    if (raw) {
      req.headers['content-type'] = req.headers['content-type'] || 'application/json';
      req.headers['content-length'] = String(raw.length);
    }
    const res = mockRes();
    await handleRequest(req, res);
    return res;
  }

  it('serves an unknown code as a question page while the session gate is up', async () => {
    const page = await send('GET', '/qa/ABCDEF');
    assert.equal(page.statusCode, 404);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.match(page.body, /not active/);
    assert.doesNotMatch(page.body, /<form/i);
    assert.doesNotMatch(page.body, /dashboard/i);
    assert.doesNotMatch(page.body, /Sign in/);

    const malformed = await send('GET', '/qa/abcdef');
    assert.equal(malformed.statusCode, 401);
    assert.doesNotMatch(malformed.body, /not active/);
  });

  it('accepts an anonymous JSON submit and still refuses a cross-site or non-JSON browser write', async () => {
    const browser = {
      origin: 'http://127.0.0.1:3102',
      'sec-fetch-site': 'same-origin'
    };
    const unknown = await send('POST', '/api/v6/tanglelens/qa/ABCDEF/submit', {
      headers: browser,
      body: { question: 'gate pass rate', company: '' }
    });
    assert.equal(unknown.statusCode, 404);
    const parsed = JSON.parse(unknown.body);
    assert.equal(parsed.code, 'QA_CODE_UNKNOWN');

    const session = await send('POST', '/api/v6/tanglelens/qa/session', {
      headers: browser,
      body: { action: 'create', reportId: 'v6.7.5' }
    });
    assert.equal(session.statusCode, 401);

    const cross = await send('POST', '/api/v6/tanglelens/qa/ABCDEF/submit', {
      headers: { ...browser, 'sec-fetch-site': 'cross-site' },
      body: { question: 'gate pass rate' }
    });
    assert.equal(cross.statusCode, 403);
    assert.equal(JSON.parse(cross.body).code, 'CROSS_SITE_FORBIDDEN');

    const form = await send('POST', '/api/v6/tanglelens/qa/ABCDEF/submit', {
      headers: { ...browser, 'content-type': 'application/x-www-form-urlencoded' },
      body: { question: 'gate pass rate' }
    });
    assert.equal(form.statusCode, 415);
    assert.equal(JSON.parse(form.body).code, 'JSON_BODY_REQUIRED');
  });
});
