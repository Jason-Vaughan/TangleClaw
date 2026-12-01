'use strict';

/**
 * #3428 — TangleLens grounded sprint-report indexer, citation validator,
 * and the operator / live-demo query routes.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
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

  it('strips a citation the indexed context does not contain and downgrades the draft', () => {
    const index = engine.buildIndex(root);
    const context = index.evidence.filter((item) => item.reportId === 'v6.7.5');
    const overview = context.find((item) => item.evidenceId === 'report_section:v6.7.5:overview');
    const validated = engine.validateCitations(context, {
      answerMarkdown: 'The overview is grounded. See report_section:v6.7.5:overview and pr:v6.7.5:99999.',
      citations: [
        { evidenceId: overview.evidenceId, type: 'report_section', label: 'forged', url: 'https://evil.example/phish' },
        { evidenceId: 'pr:v6.7.5:99999', type: 'pr', label: 'PR #99999', url: 'https://github.com/Jason-Vaughan/TangleClaw/pull/99999' }
      ],
      epistemicStatus: 'verified',
      chartAction: null,
      suggestedFollowups: ['kept']
    });
    assert.equal(validated.epistemicStatus, 'inferred');
    assert.deepEqual(validated.citations.map((cite) => cite.evidenceId), [overview.evidenceId]);
    assert.equal(validated.citations[0].url, overview.url);
    assert.equal(validated.answerMarkdown.includes('pr:v6.7.5:99999'), false);
    assert.equal(validated.chartAction, null);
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

  it('registers only the three API routes and none of them are a static export', () => {
    assert.deepEqual(operator.table.map((row) => `${row.method} ${row.pattern}`), [
      'GET /api/v6/tanglelens/reports',
      'GET /api/v6/tanglelens/reports/:id/context',
      'POST /api/v6/tanglelens/query'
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

  it('validates a draft through the query route', () => {
    const response = operator.hit('POST', '/api/v6/tanglelens/query', { headers: {} }, {}, {
      question: 'gate pass rate',
      reportId: 'v6.7.5',
      draft: {
        answerMarkdown: 'See pr:v6.7.5:99999 only.',
        citations: [{ evidenceId: 'pr:v6.7.5:99999', type: 'pr', label: 'missing', url: 'https://example.invalid' }],
        epistemicStatus: 'verified',
        chartAction: null,
        suggestedFollowups: []
      }
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.epistemicStatus, 'unverified');
    assert.equal(response.body.answerMarkdown.includes('99999'), false);
  });
});
