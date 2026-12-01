'use strict';

/**
 * #3428 — TangleLens grounded sprint-report indexer, citation validator,
 * and the operator / live-demo query routes.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../lib/tanglelens-engine');
const routes = require('../lib/tanglelens-routes');
const { STATIC_EXPORT_TARGETS } = require('../lib/roadmap-vercel-guard');

const HTML = `<!DOCTYPE html>
<html><body>
<section id="overview">
  <p>Sprint v6.7.5 shipped the grounded indexer. Gate pass rate: 16/16.</p>
  <p>Engine mix records grok 2 and codex 1 on the roster.</p>
  <p>PR #3427 merged the release. Fixes #3428 tracks this car.</p>
  <p>Release commit fac201b3 is the base. Kaizen KZ-v675-01 was adopted.</p>
</section>
<script type="application/json" id="tc-canonical-metrics">
{"gatePassRate":"16/16","engineMix":{"codex":1,"grok":2}}
</script>
</body></html>
`;

/**
 * A reports tree with one HTML report and one JSON metric file.
 * @returns {string} The temporary root.
 */
function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-'));
  const dir = path.join(root, 'v6.7.5');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'index.html'), HTML);
  fs.writeFileSync(path.join(dir, 'metrics.json'), JSON.stringify({
    gatePassRate: '16/16',
    engineMix: { grok: 2, codex: 1 },
    releaseCommit: 'fac201b374c43c40502b3a3f0148f92e47559ce6',
    kaizen: [{ id: 'KZ-v675-02', measurement: 'clean base required' }]
  }));
  return root;
}

/**
 * Register the routes against in-memory responders.
 * @param {object} options
 * @returns {{hit: function}}
 */
function harness(options) {
  const table = [];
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
    resolveAccess: options.resolveAccess,
    reportsRoot: options.reportsRoot,
    liveDemoToken: options.liveDemoToken || '',
    repo: 'Jason-Vaughan/TangleClaw'
  });
  return {
    table,
    hit(method, pattern, req, params, body) {
      const found = table.find((row) => row.method === method && row.pattern === pattern);
      const res = { status: 0, body: null };
      found.handler(req, res, params || {}, body);
      return res;
    }
  };
}

describe('tanglelens engine (#3428)', () => {
  let root;
  before(() => {
    root = fixtureRoot();
  });
  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('indexes sections, pulls, issues, commits, and metrics with stable ids', () => {
    const first = engine.buildIndex(root);
    const second = engine.buildIndex(root);
    assert.deepEqual(second, first);
    assert.deepEqual(first.reports.map((report) => report.id), ['v6.7.5']);
    const ids = first.evidence.map((item) => item.evidenceId);
    assert.ok(ids.includes('report_section:v6.7.5:overview'));
    assert.ok(ids.includes('pr:v6.7.5:3427'));
    assert.ok(ids.includes('issue:v6.7.5:3428'));
    assert.ok(ids.includes('commit:v6.7.5:fac201b374c43c40502b3a3f0148f92e47559ce6'));
    assert.ok(ids.includes('metric:v6.7.5:gate-pass-rate'));
    assert.ok(ids.includes('metric:v6.7.5:kz-v675-01'));
    assert.ok(ids.includes('metric:v6.7.5:engine-mix'));
    for (const item of first.evidence) {
      assert.ok(engine.EVIDENCE_TYPES.includes(item.type), item.evidenceId);
      assert.equal(typeof item.snippet, 'string');
      assert.ok(item.snippet.length > 0);
      assert.ok(item.url.startsWith('docs/reports/') || item.url.startsWith('https://github.com/Jason-Vaughan/TangleClaw/'));
    }
    const sorted = [...ids].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(ids, sorted);
  });

  it('answers from verbatim snippets and refuses a question the index does not contain', () => {
    const index = engine.buildIndex(root);
    const hit = engine.query(index, { question: 'What was the gate pass rate?', reportId: 'v6.7.5' });
    assert.equal(hit.ok, true);
    assert.equal(hit.body.epistemicStatus, 'verified');
    assert.match(hit.body.answerMarkdown, /16\/16/);
    assert.ok(hit.body.citations.every((cite) => index.evidence.some((item) => item.evidenceId === cite.evidenceId)));
    const sentences = hit.body.answerMarkdown.split(/(?<=[.!?])\s+/);
    assert.ok(sentences.length >= 2 && sentences.length <= 4, hit.body.answerMarkdown);
    const miss = engine.query(index, { question: 'quantum ballast pricing', reportId: 'v6.7.5' });
    assert.equal(miss.body.epistemicStatus, 'unverified');
    assert.deepEqual(miss.body.citations, []);
    assert.equal(miss.body.chartAction, null);
  });

  it('does not verify fabricated prose that attaches a known unrelated citation', () => {
    const index = engine.buildIndex(root);
    const context = index.evidence.filter((item) => item.reportId === 'v6.7.5');
    const overview = context.find((item) => item.evidenceId === 'report_section:v6.7.5:overview');
    const validated = engine.validateCitations(context, {
      answerMarkdown: 'The fleet doubled revenue last night. See report_section:v6.7.5:overview and pr:v6.7.5:99999.',
      citations: [
        { evidenceId: overview.evidenceId, type: 'report_section', label: 'forged', url: 'https://evil.example/phish' },
        { evidenceId: 'pr:v6.7.5:99999', type: 'pr', label: 'PR #99999', url: 'https://github.com/Jason-Vaughan/TangleClaw/pull/99999' }
      ],
      epistemicStatus: 'verified',
      chartAction: {
        action: 'highlight_bar',
        targetChartId: 'chart-forged',
        targetKey: 'forged-key',
        caption: 'caller caption'
      },
      suggestedFollowups: ['kept']
    });
    assert.equal(validated.epistemicStatus, 'unverified');
    assert.equal(validated.chartAction, null);
    assert.deepEqual(validated.suggestedFollowups, []);
    assert.equal(validated.answerMarkdown.includes('doubled revenue'), false);
    assert.equal(validated.answerMarkdown.includes('99999'), false);
    assert.equal(validated.answerMarkdown.includes('forged'), false);
    assert.equal(validated.answerMarkdown.includes('evil.example'), false);
    assert.deepEqual(validated.citations.map((cite) => cite.evidenceId), [overview.evidenceId]);
    assert.equal(validated.citations[0].url, overview.url);
    assert.equal(validated.citations[0].label, overview.label);
    assert.match(validated.answerMarkdown, /16\/16/);
  });

  it('drops an answer that cited only unknown evidence', () => {
    const index = engine.buildIndex(root);
    const validated = engine.validateCitations(index.evidence, {
      answerMarkdown: 'Invented. See pr:v6.7.5:99999.',
      citations: [{ evidenceId: 'pr:v6.7.5:99999', type: 'pr', label: 'nope', url: 'https://example.invalid' }],
      epistemicStatus: 'verified',
      chartAction: { action: 'highlight_bar', targetChartId: 'x', targetKey: 'y', caption: 'z' },
      suggestedFollowups: []
    });
    assert.equal(validated.epistemicStatus, 'unverified');
    assert.deepEqual(validated.citations, []);
    assert.equal(validated.chartAction, null);
    assert.match(validated.answerMarkdown, /do not contain evidence/);
  });

  it('requests a chart action only from a verb in the question', () => {
    const index = engine.buildIndex(root);
    const highlighted = engine.query(index, { question: 'highlight the gate pass rate', reportId: 'v6.7.5' });
    assert.equal(highlighted.body.chartAction.action, 'highlight_bar');
    assert.equal(highlighted.body.chartAction.targetChartId, 'chart-gate-pass-rate');
    const plain = engine.query(index, { question: 'gate pass rate', reportId: 'v6.7.5' });
    assert.equal(plain.body.chartAction, null);
  });

  it('rejects an empty question and an unknown report id', () => {
    const index = engine.buildIndex(root);
    assert.equal(engine.query(index, { question: '   ' }).code, 'BAD_REQUEST');
    assert.equal(engine.query(index, { question: 'gate pass', reportId: 'v9.9.9' }).code, 'REPORT_NOT_FOUND');
    assert.equal(engine.buildIndex(path.join(root, 'does-not-exist')).evidence.length, 0);
  });

  it('rejects a caller draft and ignores a forged chart target on a real question', () => {
    const index = engine.buildIndex(root);
    const rejected = engine.query(index, {
      question: 'What was the gate pass rate?',
      reportId: 'v6.7.5',
      draft: {
        answerMarkdown: 'Revenue doubled. See report_section:v6.7.5:overview.',
        citations: [{ evidenceId: 'report_section:v6.7.5:overview', type: 'report_section', label: 'x', url: 'https://evil.example' }],
        epistemicStatus: 'verified',
        chartAction: { action: 'zoom_metric', targetChartId: 'chart-forged', targetKey: 'forged', caption: 'no' }
      }
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.code, 'DRAFT_REJECTED');
    const packed = JSON.stringify(rejected);
    assert.equal(packed.includes('Revenue doubled'), false);
    assert.equal(packed.includes('chart-forged'), false);
    const bare = engine.query(index, { draft: null });
    assert.equal(bare.code, 'DRAFT_REJECTED');
    const ignored = engine.query(index, {
      question: 'highlight the gate pass rate',
      reportId: 'v6.7.5',
      chartAction: { action: 'reset', targetChartId: 'chart-forged', targetKey: 'forged', caption: 'no' }
    });
    assert.equal(ignored.ok, true);
    assert.equal(ignored.body.chartAction.action, 'highlight_bar');
    assert.equal(ignored.body.chartAction.targetChartId, 'chart-gate-pass-rate');
    assert.equal(JSON.stringify(ignored.body).includes('chart-forged'), false);
  });

  it('changes the tree signature when the bytes change and the size and mtime do not', () => {
    const file = path.join(root, 'v6.7.5', 'rewrite-probe.txt');
    // A whole second, so a filesystem that stores timestamps in seconds still
    // reports the same truncated mtime for both writes.
    const stamp = new Date(1_700_000_000_000);
    /**
     * @param {string} text
     * @returns {import('node:fs').Stats}
     */
    const pin = (text) => {
      fs.writeFileSync(file, text);
      fs.utimesSync(file, stamp, stamp);
      return fs.statSync(file);
    };
    const firstStat = pin('aaaa');
    const first = engine.treeSignature(root);
    const secondStat = pin('bbbb');
    const second = engine.treeSignature(root);
    assert.equal(firstStat.size, secondStat.size);
    assert.equal(Math.trunc(firstStat.mtimeMs), Math.trunc(secondStat.mtimeMs));
    const rowFor = (signature) => signature.split('\n').find((line) => line.startsWith('v6.7.5/rewrite-probe.txt:'));
    const rowA = rowFor(first);
    const rowB = rowFor(second);
    assert.ok(rowA, first);
    assert.ok(rowB, second);
    const fields = (line) => line.split(':');
    assert.equal(fields(rowA)[1], fields(rowB)[1], 'size field');
    assert.equal(fields(rowA)[2], fields(rowB)[2], 'mtime field');
    assert.equal(fields(rowA)[3], crypto.createHash('sha256').update('aaaa').digest('hex'));
    assert.equal(fields(rowB)[3], crypto.createHash('sha256').update('bbbb').digest('hex'));
    fs.rmSync(file);
    assert.equal(engine.treeSignature(path.join(root, 'missing')), 'missing');
  });
});

describe('tanglelens routes (#3428)', () => {
  const token = 'live-demo-token-3428';
  let root;
  let operator;
  let stranger;
  before(() => {
    root = fixtureRoot();
    const admit = { resolveAccess: () => ({ kind: 'operator' }), reportsRoot: root, liveDemoToken: token };
    const deny = { resolveAccess: () => ({ kind: 'unbound' }), reportsRoot: root, liveDemoToken: token };
    operator = harness(admit);
    stranger = harness(deny);
  });
  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('registers the query routes and the stage relay, and none are a static export', () => {
    assert.deepEqual(operator.table.map((row) => `${row.method} ${row.pattern}`), [
      'GET /api/v6/tanglelens/reports',
      'GET /api/v6/tanglelens/reports/:id/context',
      'POST /api/v6/tanglelens/query',
      'GET /api/v6/tanglelens/stage-state',
      'POST /api/v6/tanglelens/stage-state'
    ]);
    assert.deepEqual(routes.staticExportHits(STATIC_EXPORT_TARGETS), []);
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(server, /require\('\.\/lib\/tanglelens-routes'\)\.register\(/);
  });

  it('serves the catalog and context to an operator and refuses everyone else', () => {
    const listed = operator.hit('GET', '/api/v6/tanglelens/reports', { headers: {} });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.reports.map((report) => report.id), ['v6.7.5']);
    const context = operator.hit('GET', '/api/v6/tanglelens/reports/:id/context', { headers: {} }, { id: 'v6.7.5' });
    assert.equal(context.status, 200);
    assert.ok(context.body.evidence.some((item) => item.evidenceId === 'pr:v6.7.5:3427'));
    const missing = operator.hit('GET', '/api/v6/tanglelens/reports/:id/context', { headers: {} }, { id: 'missing' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'REPORT_NOT_FOUND');
    const refused = stranger.hit('GET', '/api/v6/tanglelens/reports', { headers: {} });
    assert.equal(refused.status, 401);
    assert.equal(refused.body.code, 'TANGLELENS_AUTH_REQUIRED');
  });

  it('admits a live-demo token and still refuses a wrong one', () => {
    const demo = stranger.hit('POST', '/api/v6/tanglelens/query', {
      headers: { 'x-tangleclaw-live-demo': token }
    }, {}, { question: 'What was the gate pass rate?', reportId: 'v6.7.5' });
    assert.equal(demo.status, 200);
    assert.equal(demo.body.epistemicStatus, 'verified');
    assert.match(demo.body.answerMarkdown, /16\/16/);
    const wrong = stranger.hit('POST', '/api/v6/tanglelens/query', {
      headers: { 'x-tangleclaw-live-demo': 'not-the-token-value' }
    }, {}, { question: 'gate pass rate' });
    assert.equal(wrong.status, 401);
    assert.equal(routes.liveDemoTokenMatches('short', 'short'), false);
  });

  it('rejects a caller draft on the query route', () => {
    const response = operator.hit('POST', '/api/v6/tanglelens/query', { headers: {} }, {}, {
      question: 'gate pass rate',
      reportId: 'v6.7.5',
      draft: {
        answerMarkdown: 'Revenue doubled. See pr:v6.7.5:99999 only.',
        citations: [{ evidenceId: 'metric:v6.7.5:gate-pass-rate', type: 'metric', label: 'forged', url: 'https://evil.example/phish' }],
        epistemicStatus: 'verified',
        chartAction: { action: 'highlight_bar', targetChartId: 'chart-forged', targetKey: 'forged', caption: 'no' },
        suggestedFollowups: ['kept']
      }
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'DRAFT_REJECTED');
    const packed = JSON.stringify(response.body);
    assert.equal(packed.includes('99999'), false);
    assert.equal(packed.includes('Revenue doubled'), false);
    assert.equal(packed.includes('chart-forged'), false);
    assert.equal(packed.includes('16/16'), false);
  });
});

describe('tanglelens stage relay (#3430)', () => {
  const token = 'live-demo-token-3428';

  /**
   * A fresh route table, so one test's snapshot cannot leak into another.
   * @param {function(): {kind: string}} resolveAccess
   * @returns {{hit: function, table: object[]}}
   */
  function stageHarness(resolveAccess) {
    return harness({ resolveAccess, reportsRoot: os.tmpdir(), liveDemoToken: token });
  }

  /**
   * A writable response that records SSE bytes.
   * @returns {object}
   */
  function streamRes() {
    const chunks = [];
    const listeners = {};
    return {
      status: 0,
      headers: null,
      chunks,
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
      on(event, fn) {
        listeners[event] = fn;
      },
      emit(event) {
        if (listeners[event]) listeners[event]();
      }
    };
  }

  /**
   * @param {object} table
   * @param {string} method
   * @returns {function}
   */
  function handler(table, method) {
    return table.find((row) => row.method === method && row.pattern === '/api/v6/tanglelens/stage-state').handler;
  }

  it('refuses a caller who is neither operator nor live-demo', () => {
    const stranger = stageHarness(() => ({ kind: 'unbound' }));
    const denied = stranger.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { sceneIndex: 0, scenes: [] }
    });
    assert.equal(denied.status, 401);
    assert.equal(denied.body.code, 'TANGLELENS_AUTH_REQUIRED');
    const peek = stranger.hit('GET', '/api/v6/tanglelens/stage-state', { headers: {} });
    assert.equal(peek.status, 401);
    const res = streamRes();
    let wrote = false;
    res.writeHead = () => { wrote = true; };
    handler(stranger.table, 'GET')({ headers: { accept: 'text/event-stream' } }, res);
    assert.equal(wrote, false);
    assert.equal(res.status, 401);
  });

  it('strips notes and cues, ignores the caller revision, and serves the latest snapshot', () => {
    const operator = stageHarness(() => ({ kind: 'operator' }));
    const first = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: {
        revision: 50,
        sceneIndex: 9,
        notes: 'speaker secret',
        cues: ['say the quiet part'],
        spotlight: { chartId: 'cars', key: 'open', caption: 'live', notes: 'hidden caption note' },
        pushedAnswer: { text: 'Shown answer', epistemicStatus: 'inferred', notes: 'private aside', citations: [] },
        scenes: [{
          id: 'open',
          title: 'TangleLens',
          headline: 'Grounded',
          answer: 'Public answer',
          epistemicStatus: 'unverified',
          notes: 'do not share',
          cues: ['look at the badge'],
          citations: [
            { evidenceId: 'issue-3430', type: 'issue', label: 'Issue #3430', url: 'https://github.com/Jason-Vaughan/TangleClaw/issues/3430' },
            { evidenceId: 'local-note', type: 'report_section', label: 'Local', url: 'file:///Users/operator/notes.md' }
          ],
          chart: { id: 'cars', kind: 'bars', caption: 'Demo', series: [{ key: 'open', label: 'Open', value: 3 }] }
        }]
      }
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.revision, 1);
    assert.equal(first.body.state.revision, 1);
    assert.equal(first.body.state.sceneIndex, 0);
    const packed = JSON.stringify(first.body);
    assert.equal(packed.includes('speaker secret'), false);
    assert.equal(packed.includes('quiet part'), false);
    assert.equal(packed.includes('do not share'), false);
    assert.equal(packed.includes('look at the badge'), false);
    assert.equal(packed.includes('private aside'), false);
    assert.equal(packed.includes('hidden caption note'), false);
    assert.equal(packed.includes('file:///'), false);
    assert.equal(packed.includes('notes'), false);
    assert.equal(packed.includes('cues'), false);
    assert.equal(first.body.state.scenes[0].citations[0].url, 'https://github.com/Jason-Vaughan/TangleClaw/issues/3430');
    assert.equal(first.body.state.scenes[0].citations[1].url, '');
    assert.equal(first.body.state.spotlight.key, 'open');
    assert.equal(first.body.state.pushedAnswer.text, 'Shown answer');

    const second = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { revision: 1, sceneIndex: 0, scenes: [{ id: 'next', title: 'Next', headline: 'H', answer: 'A', epistemicStatus: 'verified' }] }
    });
    assert.equal(second.body.revision, 2);
    assert.equal(second.body.state.revision, 2);
    const latest = operator.hit('GET', '/api/v6/tanglelens/stage-state', { headers: { accept: 'application/json' } });
    assert.equal(latest.status, 200);
    assert.equal(latest.body.revision, 2);
    assert.equal(latest.body.state.scenes[0].id, 'next');
  });

  it('rejects a missing state and a body over the size cap', () => {
    const operator = stageHarness(() => ({ kind: 'operator' }));
    const seeded = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { sceneIndex: 0, scenes: [{ id: 'kept', title: 'Kept', headline: 'H', answer: 'A', epistemicStatus: 'unverified' }] }
    });
    assert.equal(seeded.body.revision, 1);
    const missing = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, { revision: 1 });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, 'STAGE_INVALID');
    const huge = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { sceneIndex: 0, scenes: [{ id: 'big', title: 'T', headline: 'H', answer: 'x'.repeat(70 * 1024), epistemicStatus: 'unverified' }] }
    });
    assert.equal(huge.status, 413);
    assert.equal(huge.body.code, 'STAGE_TOO_LARGE');
    const latest = operator.hit('GET', '/api/v6/tanglelens/stage-state', { headers: {} });
    assert.equal(latest.body.revision, 1);
    assert.equal(latest.body.state.scenes[0].id, 'kept');
  });

  it('admits a live-demo token on the relay', () => {
    const stranger = stageHarness(() => ({ kind: 'unbound' }));
    const posted = stranger.hit('POST', '/api/v6/tanglelens/stage-state', {
      headers: { 'x-tangleclaw-live-demo': token }
    }, {}, { state: { sceneIndex: 0, scenes: [{ id: 'demo', title: 'Demo', headline: 'H', answer: 'A', epistemicStatus: 'unverified' }] } });
    assert.equal(posted.status, 200);
    assert.equal(posted.body.revision, 1);
    assert.equal(posted.body.state.scenes[0].id, 'demo');
  });

  it('streams stage frames, heartbeats, and stops after the client leaves', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const operator = stageHarness(() => ({ kind: 'operator' }));
    const posted = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { sceneIndex: 0, notes: 'still private', scenes: [{ id: 'live', title: 'Live', headline: 'H', answer: 'A', epistemicStatus: 'verified' }] }
    });
    assert.equal(posted.body.state.revision > 0, true);
    const listeners = {};
    const req = {
      headers: { accept: 'text/event-stream' },
      on(event, fn) { listeners[event] = fn; }
    };
    const res = streamRes();
    handler(operator.table, 'GET')(req, res);
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Type'], 'text/event-stream; charset=utf-8');
    const opened = res.chunks.join('');
    assert.match(opened, /: stage stream\n\n/);
    assert.match(opened, /event: stage\n/);
    assert.equal(opened.includes('still private'), false);
    assert.match(opened, /"id":"live"/);
    t.mock.timers.tick(15000);
    assert.match(res.chunks.join(''), /: heartbeat\n\n/);
    const before = res.chunks.length;
    operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { sceneIndex: 0, scenes: [{ id: 'after', title: 'After', headline: 'H', answer: 'A', epistemicStatus: 'inferred' }] }
    });
    assert.match(res.chunks.slice(before).join(''), /"id":"after"/);
    listeners.close();
    const frozen = res.chunks.length;
    operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { sceneIndex: 0, scenes: [{ id: 'gone', title: 'Gone', headline: 'H', answer: 'A', epistemicStatus: 'unverified' }] }
    });
    t.mock.timers.tick(15000);
    assert.equal(res.chunks.length, frozen);
    assert.equal(res.chunks.join('').includes('"id":"gone"'), false);
    t.mock.timers.reset();
  });
});
