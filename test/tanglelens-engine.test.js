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
const { Duplex, PassThrough } = require('node:stream');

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
 * Register the routes against in-memory responders. The stage clock starts at
 * epoch 0, revision 0 unless a test names another, so counts stay literal here.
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
    repo: 'Jason-Vaughan/TangleClaw',
    stageClock: options.stageClock || { epoch: 0, revision: 0 }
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

describe('a wrong number is never verified (#4341)', () => {
  /** The published reports these questions are asked of, as sections of plain text. */
  const REPORTS = {
    'v6.8.25': {
      overview: 'The sprint merged 12 pull requests and closed 11 issues.',
      waves: 'Workers bypassed nine old locks.'
    },
    'v6.8.26': {
      overview: 'The sprint closed 18 issues. It merged 20 pull requests.',
      tests: 'In total 13,227 tests ran green.',
      gates: 'Reviews were accepted for 60% of the changes.',
      waves: 'Workers bypassed twenty-six stale locks.',
      areas: 'The speed area has 18 accepted changes and 45k new lines.',
      help: 'A day-one parity gate covers a bundle, which is a one-way, read-only export.',
      passes: 'Every pass was granted.',
      merge: 'PR #4275 landed after its review.',
      ahead: 'Issue #4100 waits for #4275 and 105 more lines.'
    }
  };
  let dir;
  let index;
  /**
   * Write reports, each section as its own paragraph.
   * @param {string} root
   * @param {Object<string, Object<string, string>>} reports
   * @returns {void}
   */
  const writeReports = (root, reports) => {
    for (const [id, sections] of Object.entries(reports)) {
      fs.mkdirSync(path.join(root, id), { recursive: true });
      fs.writeFileSync(path.join(root, id, 'index.html'), Object.entries(sections)
        .map(([key, text]) => `<section id="${key}"><p>${text}</p></section>`).join('\n'));
    }
  };
  /**
   * @param {string} question
   * @param {object} [scope]
   * @returns {object} The answer's body.
   */
  const ask = (question, scope = {}) => engine.query(index, { question, ...scope }).body;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-figures-'));
    writeReports(dir, REPORTS);
    index = engine.buildIndex(dir);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('verifies the right number and refuses a wrong one, without a citation', () => {
    const right = ask('Were 18 issues closed in v6.8.26?');
    assert.equal(right.epistemicStatus, 'verified');
    assert.deepEqual(right.citations.map((cite) => cite.evidenceId), ['report_section:v6.8.26:overview']);
    for (const question of ['Were 99 issues closed in v6.8.26?', 'Were 11 issues closed in v6.8.26?', 'Were 0 issues closed?']) {
      const wrong = ask(question);
      assert.equal(wrong.epistemicStatus, 'unverified', question);
      assert.deepEqual(wrong.citations, [], question);
    }
    assert.equal(ask('Were 99 issues closed?', { reportId: 'v6.8.26' }).epistemicStatus, 'unverified');
  });

  it('does not take a number or a version for part of a longer one', () => {
    for (const question of ['Were 8 issues closed?', 'Were 180 issues closed?', 'Did 13 tests run?', 'Did 227 tests run?',
      'Were issues closed in v6.8.2?', 'Were issues closed in v6.8.261?', 'Were 6 issues closed in v6.8.26?', 'Were 26 issues closed in v6.8.26?', 'Were 45 new lines in the speed area?']) {
      assert.equal(ask(question).epistemicStatus, 'unverified', question);
    }
  });

  /**
   * Ask an index of reports made for one test.
   * @param {Object<string, Object<string, string>>} reports
   * @param {function(function(string, object=): object): void} check - Gets a function that asks one question.
   * @returns {void}
   */
  const withReports = (reports, check) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-own-'));
    try {
      writeReports(root, reports);
      const own = engine.buildIndex(root);
      check((question, scope = {}) => engine.query(own, { question, ...scope }).body);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  it('reads what is written in one piece as that piece, not as its first digits', () => {
    const pieces = [
      ['4.02h', [4, 2]], ['13,227ms', [13, 227]], ['1,411ms', [1, 411]], ['13,227x', [13, 227]], ['1.4s', [1, 4]], ['12.5k', [12, 5]],
      ['1.5M', [1, 5]], ['3.5x', [3, 5]], ['6.8.26a', [6, 26]], ['340µs', [340]], ['.5', [5]],
      ['14:43Z', [14, 43]], ['10:27', [10, 27]], ['2026-12-26', [2026, 12, 26]], ['2026-12-26T14:43:06Z', [2026, 26, 14, 43, 6]],
      ['18-20', [18, 20]], ['18–20', [18, 20]],
      ["13'227", [13, 227]], ['13’227', [13, 227]], ['13_227', [13, 227]], ['4275,4276', [4275, 4276]], ['1,2,3', [1, 2, 3, 123]]
    ];
    const reports = Object.fromEntries(pieces.map(([piece], at) => [`r${at}`, { overview: `Builders closed 70 issues, marked ${piece} here.` }]));
    withReports(reports, (own) => pieces.forEach(([piece, parts], at) => {
      const scope = { reportId: `r${at}` };
      for (const part of parts) assert.equal(own(`Were ${part} issues closed?`, scope).epistemicStatus, 'unverified', `${part} in ${piece}`);
      assert.equal(own('Were 70 issues closed?', scope).epistemicStatus, 'verified', `70 beside ${piece}`);
      assert.equal(own(`Were issues marked ${piece}?`, scope).epistemicStatus, 'verified', piece);
    }));
  });

  it('compares short words too, as whole words, and leaves out only common ones', () => {
    withReports({ 'v6.8.26': { overview: 'The sprint closed 18 issues after the decision.' }, 'v6.8.27': { overview: 'The QA group closed 12 issues.' } }, (own) => {
      assert.equal(own('Were 12 QA issues closed?').epistemicStatus, 'verified');
      for (const word of ['QA', 'UI', 'CI', 'PR']) assert.equal(own(`Were 18 ${word} issues closed?`).epistemicStatus, 'inferred', word);
      assert.equal(own('CI?').epistemicStatus, 'unverified', '"ci" stands only in "decision"');
      assert.equal(own('Is it so that a sprint closed 18 of the issues?').epistemicStatus, 'verified');
    });
  });

  it('verifies a named version only by its own report, and cites that report first', () => {
    const others = Object.fromEntries([22, 23, 24, 25].map((patch) => [`v6.8.${patch}`, { ahead: 'In v6.8.27 the sprint closed 3 issues.' }]));
    withReports({ ...others, 'v6.8.27': { velocity: 'The sprint closed 3 issues.' }, 'v6.8.28': { velocity: 'The sprint closed 6 issues, against 3 in v6.8.27.' } }, (own) => {
      assert.equal(own('Were 6 issues closed in v6.8.27?').epistemicStatus, 'inferred', 'the 6 belong to v6.8.28');
      assert.equal(own('Were 6 issues closed in v6.8.28?').epistemicStatus, 'verified');
      assert.equal(own('Were 3 issues closed in v6.8.27?', { reportId: 'v6.8.28' }).epistemicStatus, 'inferred', 'asked of another report');
      const right = own('Were 3 issues closed in v6.8.27?');
      assert.equal(right.epistemicStatus, 'verified');
      assert.equal(right.citations[0].evidenceId, 'report_section:v6.8.27:velocity');
    });
  });

  it('answers a named version from its own report and refuses an unknown one', () => {
    for (const version of ['v6.8.25', '6.8.25']) {
      const known = ask(`Were pull requests merged in ${version}?`);
      assert.equal(known.epistemicStatus, 'verified', version);
      assert.deepEqual(known.citations.map((cite) => cite.evidenceId), ['report_section:v6.8.25:overview'], version);
    }
    // The report's name stands for its version, never for a number.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-year-'));
    try {
      writeReports(root, { 2026: { overview: 'The sprint closed many issues.' } });
      assert.equal(engine.query(engine.buildIndex(root), { question: 'Were 2026 issues closed?' }).body.epistemicStatus, 'unverified');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    const unknown = ask('Were issues closed in v7.4.1?');
    assert.equal(unknown.epistemicStatus, 'unverified');
    assert.deepEqual(unknown.citations, []);
  });

  it('reads one number in all its forms, in the question and in the report', () => {
    for (const question of ['Were eighteen issues closed?', 'Were 13227 tests green?', 'Were 13,227 tests green?',
      'Were 26 stale locks bypassed?', 'Were twenty six stale locks bypassed?', 'Were sixty percent accepted?', 'Were 60 % accepted?',
      'An issue waits: one hundred and five more lines?']) {
      assert.equal(ask(question).epistemicStatus, 'verified', question);
    }
    for (const question of ['Was one issue closed?', 'Were nineteen issues closed?', 'Were one hundred issues closed?',
      'Were two hundred and five issues closed?', 'Were 60 accepted?', 'Were 18% closed?', 'Were 6 stale locks bypassed?']) {
      assert.notEqual(ask(question).epistemicStatus, 'verified', question);
    }
    // "one" is read as a number also where it is a pronoun; that errs on the safe side.
    assert.equal(ask('Which one closed issues?').epistemicStatus, 'unverified');
  });

  it('verifies only what one passage holds, and does not add up several', () => {
    const mixed = ask('Were 18 pull requests accepted?');
    assert.equal(mixed.epistemicStatus, 'inferred');
    assert.deepEqual(mixed.citations.map((cite) => cite.evidenceId),
      ['report_section:v6.8.26:overview', 'report_section:v6.8.26:areas'], 'both hold 18, each with a part of the words');
    const words = ask('Were pull requests accepted?');
    assert.equal(words.epistemicStatus, 'inferred', 'the same without a number');
    assert.ok(words.citations.length > 1, 'an inferred answer keeps its citations');
  });

  it('verifies whole words only, and cites the passage that has them first', () => {
    const older = { reportId: 'v6.8.25' };
    assert.equal(ask('Were old locks bypassed?', older).epistemicStatus, 'verified');
    assert.equal(ask('Were old locks given a pass?', older).epistemicStatus, 'inferred', '"pass" stands only in "bypassed"');
    assert.equal(ask('old pass', older).epistemicStatus, 'inferred');
    assert.equal(ask('pass').citations[0].evidenceId, 'report_section:v6.8.26:passes');
    assert.equal(ask('Was the bundle a one-way, read-only export?').epistemicStatus, 'verified');
    assert.equal(ask('Was the bundle read?').epistemicStatus, 'inferred', '"read" stands only in "read-only"');
    assert.equal(ask('Was 1 parity bundle covered?', { reportId: 'v6.8.26' }).epistemicStatus, 'unverified', '"day-one" and "one-way" hold no number');
  });

  it('gives a question that only names a number the passage about it, at most as inferred', () => {
    const named = ask('What is PR #4275?');
    assert.equal(named.epistemicStatus, 'inferred');
    assert.equal(named.citations[0].evidenceId, 'pr:v6.8.26:4275');
    assert.equal(ask('What is PR #4276?').epistemicStatus, 'unverified');
    assert.equal(ask('What is in v6.8.26?').epistemicStatus, 'unverified');
  });

  it('never cuts a passage inside a number', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-cut-'));
    try {
      // The number starts right before each cut: the 240 characters of a section, and the 180 after a pull request.
      const filler = (length) => 'word '.repeat(60).slice(0, length - 1) + ' ';
      writeReports(root, { 'v6.8.26': {
        long: `${filler(236)}13,227 tests`,
        after: `PR #77 ${filler(170)}45,981 lines`,
        whole: 'x'.repeat(300)
      } });
      const cut = engine.buildIndex(root);
      const snippets = Object.fromEntries(cut.evidence.map((item) => [item.key, item.snippet]));
      assert.match(snippets.long, /word…$/);
      assert.match(snippets['77'], /word$/);
      assert.equal(snippets.whole, `${'x'.repeat(239)}…`, 'one unbroken string is cut as it stands');
      for (const question of ['Did 13 tests run?', 'What is word 13?', 'What is word 45?']) {
        assert.equal(engine.query(cut, { question }).body.epistemicStatus, 'unverified', question);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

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
      assert.match(item.url, /^https:\/\/github\.com\/Jason-Vaughan\/TangleClaw\//, item.evidenceId);
      if (item.type === 'report_section' || item.type === 'metric') {
        assert.match(item.url, /\/blob\/main\/docs\/reports\//, item.evidenceId);
      }
      if (item.type === 'report_section') assert.match(item.url, /#/, item.evidenceId);
      if (item.type === 'pr') assert.match(item.url, /\/pull\/\d+$/, item.evidenceId);
      if (item.type === 'issue') assert.match(item.url, /\/issues\/\d+$/, item.evidenceId);
      if (item.type === 'commit') assert.match(item.url, /\/commit\/[0-9a-f]+$/, item.evidenceId);
    }
    const gate = first.evidence.find((item) => item.evidenceId === 'metric:v6.7.5:gate-pass-rate');
    assert.match(gate.url, /\/blob\/main\/docs\/reports\/v6\.7\.5\/index\.html#/);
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

  it('does not verify a negated question from evidence that never denies it', () => {
    const index = engine.buildIndex(root);
    for (const question of ['Did the gate not pass?', 'not the gate pass rate', 'no gate pass rate']) {
      const hit = engine.query(index, { question, reportId: 'v6.7.5' });
      assert.equal(hit.body.epistemicStatus, 'inferred', question);
    }
    assert.equal(engine.query(index, { question: 'gate pass rate', reportId: 'v6.7.5' }).body.epistemicStatus, 'verified');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-neg-'));
    try {
      const report = path.join(dir, 'v6.7.5');
      fs.mkdirSync(report);
      fs.writeFileSync(path.join(report, 'index.html'), '<section id="overview"><p>The gate did not pass.</p></section>');
      const denied = engine.query(engine.buildIndex(dir), { question: 'Did the gate not pass?', reportId: 'v6.7.5' });
      assert.equal(denied.body.epistemicStatus, 'inferred');
      const contraction = engine.query(engine.buildIndex(dir), { question: "didn't the gate pass", reportId: 'v6.7.5' });
      assert.notEqual(contraction.body.epistemicStatus, 'verified');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(engine.query(index, { question: 'not the quantum ballast', reportId: 'v6.7.5' }).body.epistemicStatus, 'unverified');
  });

  it('does not verify a negated question when the negation is only in another snippet', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-mix-'));
    try {
      const report = path.join(dir, 'v6.7.5');
      fs.mkdirSync(report);
      fs.writeFileSync(path.join(report, 'index.html'), [
        '<section id="overview"><p>Gate pass rate: 16/16.</p></section>',
        '<section id="notes"><p>The operator did not reset the chart.</p></section>'
      ].join('\n'));
      const index = engine.buildIndex(dir);
      const mixed = engine.query(index, { question: 'not the gate pass rate', reportId: 'v6.7.5' });
      assert.equal(mixed.body.epistemicStatus, 'inferred');
      assert.match(mixed.body.answerMarkdown, /16\/16/);
      assert.equal(engine.query(index, { question: 'gate pass rate', reportId: 'v6.7.5' }).body.epistemicStatus, 'verified');
      fs.writeFileSync(path.join(report, 'index.html'), '<section id="overview"><p>The gate didn\'t pass. Gate pass rate: 16/16.</p></section>');
      const contracted = engine.query(engine.buildIndex(dir), { question: "the gate didn't pass", reportId: 'v6.7.5' });
      assert.equal(contracted.body.epistemicStatus, 'inferred');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('signatures an oversize file from its size and mtime without hashing the bytes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-sig-'));
    const file = path.join(dir, 'big.bin');
    const stamp = new Date(1_700_000_000_000);
    try {
      const pin = (byte) => {
        fs.writeFileSync(file, Buffer.alloc(1_000_001, byte));
        fs.utimesSync(file, stamp, stamp);
      };
      pin(1);
      const first = engine.treeSignature(dir);
      pin(2);
      const second = engine.treeSignature(dir);
      assert.equal(first, second);
      const row = first.split('\n').find((line) => line.startsWith('big.bin:'));
      assert.match(row, /^big\.bin:1000001:\d+:metadata$/);
      assert.equal(/:[0-9a-f]{64}$/.test(row), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops the signature walk at 256 files and hashes at most 2000000 bytes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-cap-'));
    const stamp = new Date(1_700_000_000_000);
    try {
      for (let i = 0; i < 257; i += 1) {
        const file = path.join(dir, `c-${String(i).padStart(3, '0')}.txt`);
        fs.writeFileSync(file, `row-${i}`);
        fs.utimesSync(file, stamp, stamp);
      }
      const capped = engine.treeSignature(dir);
      assert.match(capped, /truncated:file-cap/);
      assert.equal(capped.includes('c-256.txt'), false);
      fs.writeFileSync(path.join(dir, 'c-256.txt'), 'changed-late');
      fs.utimesSync(path.join(dir, 'c-256.txt'), stamp, stamp);
      assert.equal(engine.treeSignature(dir), capped);
      fs.writeFileSync(path.join(dir, 'c-000.txt'), 'changed-early');
      fs.utimesSync(path.join(dir, 'c-000.txt'), stamp, stamp);
      assert.notEqual(engine.treeSignature(dir), capped);

      const hashDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-hashcap-'));
      const pin = (name, byte, size) => {
        const file = path.join(hashDir, name);
        fs.writeFileSync(file, Buffer.alloc(size, byte));
        fs.utimesSync(file, stamp, stamp);
      };
      pin('h-0.bin', 1, 1_000_000);
      pin('h-1.bin', 1, 1_000_000);
      pin('h-2.bin', 1, 32);
      const first = engine.treeSignature(hashDir);
      const late = first.split('\n').find((line) => line.startsWith('h-2.bin:'));
      assert.match(late, /^h-2\.bin:32:\d+:metadata$/);
      pin('h-2.bin', 2, 32);
      assert.equal(engine.treeSignature(hashDir), first);
      pin('h-0.bin', 2, 1_000_000);
      assert.notEqual(engine.treeSignature(hashDir), first);
      fs.rmSync(hashDir, { recursive: true, force: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
      'POST /api/v6/tanglelens/reports/load',
      'GET /api/v6/tanglelens/reports/:id/context',
      'POST /api/v6/tanglelens/query',
      'GET /api/v6/tanglelens/stage-state',
      'POST /api/v6/tanglelens/stage-state',
      'POST /api/v6/tanglelens/qa/session',
      'GET /qa/:code',
      'POST /api/v6/tanglelens/qa/:code/submit',
      'GET /api/v6/tanglelens/qa/queue',
      'POST /api/v6/tanglelens/qa/:questionId/moderate'
    ]);
    assert.deepEqual(routes.staticExportHits(STATIC_EXPORT_TARGETS), []);
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(server, /tanglelensRoutes\.register\(/);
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

  it('reuses the report index until a second has passed', (t) => {
    let now = 1_700_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const privateRoot = fixtureRoot();
    try {
      const local = harness({
        resolveAccess: () => ({ kind: 'operator' }),
        reportsRoot: privateRoot,
        liveDemoToken: token
      });
      const ask = () => local.hit('POST', '/api/v6/tanglelens/query', { headers: {} }, {}, {
        question: 'What was the gate pass rate?',
        reportId: 'v6.7.5'
      });
      assert.equal(ask().body.epistemicStatus, 'verified');
      fs.writeFileSync(path.join(privateRoot, 'v6.7.5', 'index.html'), '<section id="overview"><p>No metric is recorded.</p></section>');
      fs.writeFileSync(path.join(privateRoot, 'v6.7.5', 'metrics.json'), '{"note":"empty"}');
      assert.equal(ask().body.epistemicStatus, 'verified');
      now += 1000;
      assert.equal(ask().body.epistemicStatus, 'unverified');
    } finally {
      fs.rmSync(privateRoot, { recursive: true, force: true });
    }
  });
});

/**
 * The wrapper reader Lane D applies to a relay body. Copied here so the
 * contract can be checked without loading the browser file.
 * @param {object} body
 * @returns {{state: object, authoritative: boolean}|null}
 */
function canonicalState(body) {
  if (!body || typeof body !== 'object' || !body.state || typeof body.state !== 'object') return null;
  const state = Object.assign({}, body.state);
  if (state.revision == null && body.revision != null) state.revision = body.revision;
  if (state.lamport == null && body.lamport != null) state.lamport = body.lamport;
  if (!state.writerId && body.writerId) state.writerId = body.writerId;
  if (state.epoch == null && body.epoch != null) state.epoch = body.epoch;
  return { state, authoritative: body.authoritative === true || body.canonical === true };
}

/**
 * A duplex the HTTP parser accepts without `listen()`.
 * @returns {Duplex & {input: PassThrough, out: string[]}}
 */
function injectedSocket() {
  const input = new PassThrough();
  const out = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _enc, callback) {
      out.push(chunk.toString());
      callback();
    }
  });
  input.on('data', (chunk) => socket.push(chunk));
  input.on('end', () => socket.push(null));
  socket.input = input;
  socket.out = out;
  for (const name of ['setTimeout', 'setNoDelay', 'setKeepAlive', 'unref', 'ref']) {
    socket[name] = () => socket;
  }
  return socket;
}

describe('tanglelens stage relay (#3430)', () => {
  const token = 'live-demo-token-3428';
  let stageReports;

  before(() => {
    stageReports = fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-stage-'));
  });
  after(() => {
    fs.rmSync(stageReports, { recursive: true, force: true });
  });

  /**
   * A fresh route table, so one test's snapshot cannot leak into another.
   * @param {function(): {kind: string}} resolveAccess
   * @param {string} [reportsRoot]
   * @param {{epoch: number, revision: number}} [stageClock]
   * @returns {{hit: function, table: object[]}}
   */
  function stageHarness(resolveAccess, reportsRoot, stageClock) {
    return harness({
      resolveAccess,
      reportsRoot: reportsRoot || stageReports,
      liveDemoToken: token,
      stageClock
    });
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
    assert.equal(res.body.code, 'TANGLELENS_SSE_OPERATOR_ONLY');
  });

  it('strips notes and cues, ignores the caller revision, and serves the latest snapshot', () => {
    const operator = stageHarness(() => ({ kind: 'operator' }));
    const empty = operator.hit('GET', '/api/v6/tanglelens/stage-state', { headers: {} });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.revision, 0);
    assert.equal(empty.body.lamport, 0);
    assert.equal(empty.body.writerId, 'tanglelens-relay');
    assert.equal(empty.body.epoch, 0);
    assert.equal(empty.body.authoritative, true);
    assert.equal(empty.body.canonical, true);
    assert.equal(empty.body.state, null);
    assert.equal(canonicalState(empty.body), null);
    const first = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: {
        revision: 50,
        epoch: 99,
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
    assert.equal(first.body.lamport, 1);
    assert.equal(first.body.writerId, 'tanglelens-relay');
    assert.equal(first.body.authoritative, true);
    assert.equal(first.body.canonical, true);
    assert.equal(first.body.state.revision, 1);
    assert.equal(first.body.state.lamport, 1);
    assert.equal(first.body.state.writerId, 'tanglelens-relay');
    assert.equal(first.body.epoch, 0);
    assert.equal(first.body.state.epoch, 0);
    const canonical = canonicalState(first.body);
    assert.equal(canonical.authoritative, true);
    assert.equal(canonical.state.revision, 1);
    const local = { revision: 99, lamport: 99, writerId: 'browser', notes: 'speaker secret', scenes: [] };
    const adopted = canonical.authoritative ? canonical.state : local;
    assert.equal(adopted.revision, 1);
    assert.equal(Object.hasOwn(adopted, 'notes'), false);
    assert.equal(JSON.stringify(adopted).includes('speaker secret'), false);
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
    assert.equal(first.body.state.scenes[0].answer, 'Public answer');
    assert.equal(first.body.state.scenes[0].epistemicStatus, 'unverified');
    assert.deepEqual(first.body.state.scenes[0].citations, []);
    assert.equal(packed.includes('github.com'), false);
    assert.equal(first.body.state.spotlight.key, 'open');
    assert.equal(first.body.state.pushedAnswer.text, 'Shown answer');
    assert.equal(first.body.state.pushedAnswer.epistemicStatus, 'unverified');
    assert.deepEqual(first.body.state.pushedAnswer.citations, []);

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

  it('carries the caller\'s own clock back as origin, bounded, beside the relay\'s unchanged stamp (#3899)', () => {
    const operator = stageHarness(() => ({ kind: 'operator' }));
    const scenes = [{ id: 'open', title: 'T', headline: 'H', answer: 'A', epistemicStatus: 'verified' }];
    const post = (state) => operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, { state });
    const first = post({ epoch: 0, revision: 7, lamport: 7, writerId: 'jstwej1jxg', sceneIndex: 0, scenes });
    assert.equal(first.status, 200);
    assert.equal(first.body.revision, 1, 'the relay clock is still the relay\'s');
    assert.equal(first.body.writerId, 'tanglelens-relay');
    assert.equal(first.body.state.writerId, 'tanglelens-relay');
    assert.equal(first.body.state.revision, 1);
    assert.deepEqual(first.body.state.origin, { epoch: 0, revision: 7, writerId: 'jstwej1jxg' });
    const latest = operator.hit('GET', '/api/v6/tanglelens/stage-state', { headers: { accept: 'application/json' } });
    assert.deepEqual(latest.body.state.origin, { epoch: 0, revision: 7, writerId: 'jstwej1jxg' }, 'the served snapshot carries it too');
    assert.equal(canonicalState(first.body).state.origin.writerId, 'jstwej1jxg');
    // No usable writer id, or an unbounded clock: no origin at all, never a partial one.
    assert.equal(Object.hasOwn(post({ revision: 8, sceneIndex: 0, scenes }).body.state, 'origin'), false, 'no writer id');
    assert.equal(Object.hasOwn(post({ epoch: 0, revision: 8, writerId: 'a'.repeat(65), scenes }).body.state, 'origin'), false, '65 characters');
    assert.equal(Object.hasOwn(post({ epoch: 0, revision: 8, writerId: 'speaker secret <b>', scenes }).body.state, 'origin'), false, 'characters outside the class');
    assert.equal(Object.hasOwn(post({ epoch: 0, revision: 8, writerId: 'a.b:c', scenes }).body.state, 'origin'), false, 'dots and colons are outside the class too');
    assert.equal(Object.hasOwn(post({ epoch: 0, revision: 8, writerId: 42, scenes }).body.state, 'origin'), false, 'not a string');
    assert.deepEqual(post({ epoch: 0, revision: 8, writerId: 'a'.repeat(64), scenes }).body.state.origin.writerId, 'a'.repeat(64), '64 characters are the ceiling');
    // An unusable clock is bounded the way the server's own is: epoch 0, revision 0.
    assert.deepEqual(post({ epoch: 0, revision: -1, writerId: 'ok', scenes }).body.state.origin, { epoch: 0, revision: 0, writerId: 'ok' }, 'negative revision');
    assert.deepEqual(post({ epoch: 1.5, revision: 1, writerId: 'ok', scenes }).body.state.origin, { epoch: 0, revision: 0, writerId: 'ok' }, 'fractional epoch');
    assert.deepEqual(post({ epoch: 0, revision: Number.MAX_SAFE_INTEGER, writerId: 'ok', scenes }).body.state.origin, { epoch: 0, revision: 0, writerId: 'ok' }, 'over the clock ceiling');
    // Nothing is inherited: a change with no usable writer id after one with it has no origin.
    assert.equal(Object.hasOwn(post({ revision: 10, sceneIndex: 0, scenes }).body.state, 'origin'), false, 'not inherited from the previous snapshot');
    const packed = JSON.stringify(post({ epoch: 0, revision: 9, writerId: 'speaker secret', notes: 'speaker secret', scenes }).body);
    assert.equal(packed.includes('speaker secret'), false, 'a writer id is not a way to reach the audience');
    assert.deepEqual(post({ epoch: 2, revision: 3, writerId: 'presenter_1-A', scenes }).body.state.origin, { epoch: 2, revision: 3, writerId: 'presenter_1-A' });
    const stamped = post({ epoch: 2, revision: 3, writerId: 'presenter_1-A', scenes }).body;
    assert.equal(stamped.state.writerId, 'tanglelens-relay', 'the relay\'s own stamp is untouched');
    assert.equal(stamped.state.revision, stamped.revision);
    assert.equal(stamped.state.lamport, stamped.revision);
    assert.equal(stamped.state.epoch, 0);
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
    const json = stranger.hit('GET', '/api/v6/tanglelens/stage-state', {
      headers: { 'x-tangleclaw-live-demo': token, accept: 'application/json' }
    });
    assert.equal(json.status, 200);
    assert.equal(json.body.authoritative, true);
    assert.equal(json.body.state.scenes[0].id, 'demo');
    const res = streamRes();
    let wrote = false;
    res.writeHead = () => { wrote = true; };
    handler(stranger.table, 'GET')({
      headers: { accept: 'text/event-stream', 'x-tangleclaw-live-demo': token }
    }, res);
    assert.equal(wrote, false);
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'TANGLELENS_SSE_OPERATOR_ONLY');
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
    const openedEvent = opened.split('\n').find((line) => line.startsWith('data:'));
    const openedBody = JSON.parse(openedEvent.slice(5).trim());
    const openedCanonical = canonicalState(openedBody);
    assert.equal(openedCanonical.authoritative, true);
    assert.equal(openedCanonical.state.revision, posted.body.state.revision);
    assert.equal(openedBody.epoch, 0);
    assert.equal(openedCanonical.state.epoch, 0);
    t.mock.timers.tick(15000);
    assert.match(res.chunks.join(''), /: heartbeat\n\n/);
    const before = res.chunks.length;
    operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { sceneIndex: 0, scenes: [{ id: 'after', title: 'After', headline: 'H', answer: 'A', epistemicStatus: 'inferred' }] }
    });
    assert.match(res.chunks.slice(before).join(''), /"id":"after"/);
    assert.equal(typeof listeners.close, 'undefined');
    const stillOpen = res.chunks.length;
    operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { sceneIndex: 0, scenes: [{ id: 'still-open', title: 'Open', headline: 'H', answer: 'A', epistemicStatus: 'inferred' }] }
    });
    assert.match(res.chunks.slice(stillOpen).join(''), /"id":"still-open"/);
    res.emit('close');
    const frozen = res.chunks.length;
    operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: { sceneIndex: 0, scenes: [{ id: 'gone', title: 'Gone', headline: 'H', answer: 'A', epistemicStatus: 'unverified' }] }
    });
    t.mock.timers.tick(15000);
    assert.equal(res.chunks.length, frozen);
    assert.equal(res.chunks.join('').includes('"id":"gone"'), false);
    t.mock.timers.reset();
  });

  it('drops a forged verified scene badge and every caller citation', () => {
    const operator = stageHarness(() => ({ kind: 'operator' }));
    const leaked = [
      'https://user:pass@github.com/Jason-Vaughan/TangleClaw/a',
      'http://192.88.99.1/relay',
      'http://[2001:10::1]/a',
      'http://[2001:20::1]/a',
      'http://[3fff::1]/a',
      'https://evil.example/phish',
      'https://example.com/a?token=secret#frag'
    ];
    const posted = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
      state: {
        epoch: 4,
        sceneIndex: 0,
        scenes: [{
          id: 'forged',
          title: 'Forged',
          headline: 'H',
          answer: 'Public slide copy',
          epistemicStatus: 'verified',
          citations: leaked.map((url, index) => ({ evidenceId: `c${index}`, type: 'issue', label: 'L', url }))
        }]
      }
    });
    const scene = posted.body.state.scenes[0];
    assert.equal(scene.answer, 'Public slide copy');
    assert.equal(scene.epistemicStatus, 'unverified');
    assert.deepEqual(scene.citations, []);
    assert.equal(posted.body.epoch, 0);
    assert.equal(posted.body.state.epoch, 0);
    const packed = JSON.stringify(posted.body);
    for (const url of leaked) assert.equal(packed.includes(url), false, url);
    assert.equal(packed.includes('token=secret'), false);
    assert.equal(routes.publicHttpUrl('http://192.88.99.1/relay'), '');
    assert.equal(routes.publicHttpUrl('http://[2001:10::1]/a'), '');
    assert.equal(routes.publicHttpUrl('http://[2001:1::4]/a'), '');
    assert.equal(routes.publicHttpUrl('http://[2001:5::1]/a'), '');
    assert.equal(routes.publicHttpUrl('http://[2001:4:113::1]/a'), '');
    assert.equal(routes.publicHttpUrl('http://[2001:2:1::1]/a'), '');
    assert.equal(routes.publicHttpUrl('http://[::8.8.8.8]/a'), '');
    assert.equal(routes.publicHttpUrl('http://[::808:808]/a'), '');
    assert.equal(routes.publicHttpUrl('http://[3fff::1]/a'), '');
    assert.equal(routes.publicHttpUrl('https://user:pass@github.com/Jason-Vaughan/TangleClaw/a'), '');
    assert.equal(routes.publicHttpUrl('http://8.8.8.8/ok'), 'http://8.8.8.8/ok');
    assert.equal(routes.publicHttpUrl('http://[2001:1::1]/a'), 'http://[2001:1::1]/a');
    assert.equal(routes.publicHttpUrl('http://[2001:1::2]/a'), 'http://[2001:1::2]/a');
    assert.equal(routes.publicHttpUrl('http://[2001:1::3]/a'), 'http://[2001:1::3]/a');
    assert.equal(routes.publicHttpUrl('http://[2001:3::1]/a'), 'http://[2001:3::1]/a');
    assert.equal(routes.publicHttpUrl('http://[2001:4:112::1]/a'), 'http://[2001:4:112::1]/a');
    assert.equal(routes.publicHttpUrl('http://[2001:20::1]/a'), 'http://[2001:20::1]/a');
    assert.equal(routes.publicHttpUrl('http://[2001:30::1]/a'), 'http://[2001:30::1]/a');
    assert.equal(routes.publicHttpUrl('http://[2001:4860:4860::8888]/a'), 'http://[2001:4860:4860::8888]/a');
    assert.equal(routes.publicHttpUrl('http://[2606:4700:4700::1111]/a'), 'http://[2606:4700:4700::1111]/a');
    assert.equal(routes.publicHttpUrl('https://example.com/a?token=secret#frag'), 'https://example.com/a');
  });

  it('rolls the stage revision before a value Lane D rejects', () => {
    const rejected = Number.MAX_SAFE_INTEGER;
    const ceiling = rejected - 1;
    const payload = {
      state: { epoch: 99, revision: rejected, lamport: rejected, sceneIndex: 0, scenes: [] }
    };
    const held = stageHarness(() => ({ kind: 'operator' }), undefined, { epoch: 4, revision: ceiling - 1 });
    const atCeiling = held.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, payload);
    assert.equal(atCeiling.status, 200);
    assert.equal(atCeiling.body.revision, ceiling);
    assert.equal(atCeiling.body.lamport, ceiling);
    assert.equal(atCeiling.body.epoch, 4);
    assert.equal(atCeiling.body.state.revision, ceiling);
    assert.equal(atCeiling.body.state.lamport, ceiling);
    assert.equal(atCeiling.body.state.epoch, 4);
    assert.equal(atCeiling.body.authoritative, true);
    assert.equal(atCeiling.body.canonical, true);
    assert.equal(atCeiling.body.writerId, 'tanglelens-relay');
    assert.equal(atCeiling.body.revision === rejected, false);
    assert.equal(atCeiling.body.lamport === rejected, false);
    assert.equal(atCeiling.body.state.revision === rejected, false);
    assert.equal(atCeiling.body.state.lamport === rejected, false);

    const rolled = stageHarness(() => ({ kind: 'operator' }), undefined, { epoch: 4, revision: ceiling });
    const nextEpoch = rolled.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, payload);
    assert.equal(nextEpoch.status, 200);
    assert.equal(nextEpoch.body.revision, 1);
    assert.equal(nextEpoch.body.lamport, 1);
    assert.equal(nextEpoch.body.epoch, 5);
    assert.equal(nextEpoch.body.state.revision, 1);
    assert.equal(nextEpoch.body.state.lamport, 1);
    assert.equal(nextEpoch.body.state.epoch, 5);
    assert.equal(nextEpoch.body.authoritative, true);
    assert.equal(nextEpoch.body.canonical, true);
    assert.equal(nextEpoch.body.writerId, 'tanglelens-relay');
    assert.equal(nextEpoch.body.revision === rejected, false);
    assert.equal(nextEpoch.body.lamport === rejected, false);
    assert.equal(nextEpoch.body.state.revision === rejected, false);
    assert.equal(nextEpoch.body.state.lamport === rejected, false);
  });

  it('replaces a pushed answer with the indexed answer when the caller names a question', () => {
    const root = fixtureRoot();
    try {
      const operator = stageHarness(() => ({ kind: 'operator' }), root);
      const posted = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
        state: {
          sceneIndex: 0,
          scenes: [{
            id: 'slide',
            title: 'Slide',
            headline: 'H',
            answer: 'Caller slide',
            epistemicStatus: 'verified',
            citations: [{ evidenceId: 'evil', type: 'pr', label: 'Evil', url: 'https://evil.example/phish' }]
          }],
          pushedAnswer: {
            text: 'Revenue doubled',
            epistemicStatus: 'verified',
            citations: [{ evidenceId: 'evil', type: 'pr', label: 'Evil', url: 'https://evil.example/phish' }],
            question: 'What was the gate pass rate?',
            reportId: 'v6.7.5',
            notes: 'private aside'
          }
        }
      });
      const answer = posted.body.state.pushedAnswer;
      assert.match(answer.text, /16\/16/);
      assert.equal(answer.text.includes('Revenue doubled'), false);
      assert.equal(answer.epistemicStatus, 'verified');
      assert.ok(answer.citations.length > 0);
      assert.ok(answer.citations.every((cite) => cite.url.startsWith('https://github.com/Jason-Vaughan/TangleClaw/')));
      assert.ok(answer.citations.every((cite) => !cite.url.includes('#') && !cite.url.includes('?')));
      assert.equal(posted.body.state.scenes[0].epistemicStatus, 'unverified');
      assert.deepEqual(posted.body.state.scenes[0].citations, []);
      assert.equal(JSON.stringify(answer).includes('evil.example'), false);
      assert.equal(JSON.stringify(answer).includes('private aside'), false);
      const inferred = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
        state: {
          sceneIndex: 0,
          scenes: [],
          pushedAnswer: {
            text: 'Revenue doubled',
            epistemicStatus: 'verified',
            question: 'not the gate pass rate',
            reportId: 'v6.7.5'
          }
        }
      });
      assert.equal(inferred.body.state.pushedAnswer.epistemicStatus, 'inferred');
      assert.match(inferred.body.state.pushedAnswer.text, /16\/16/);
      assert.equal(inferred.body.state.pushedAnswer.text.includes('Revenue doubled'), false);
      const bare = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
        state: {
          sceneIndex: 0,
          scenes: [],
          pushedAnswer: {
            text: 'Revenue doubled',
            epistemicStatus: 'verified',
            citations: [{ evidenceId: 'evil', type: 'pr', label: 'Evil', url: 'https://evil.example/phish' }]
          }
        }
      });
      assert.equal(bare.body.state.pushedAnswer.text, 'Revenue doubled');
      assert.equal(bare.body.state.pushedAnswer.epistemicStatus, 'unverified');
      assert.deepEqual(bare.body.state.pushedAnswer.citations, []);
      assert.equal(JSON.stringify(bare.body.state.pushedAnswer).includes('evil.example'), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps streaming after the request completes and stops when the socket closes', async () => {
    const operator = stageHarness(() => ({ kind: 'operator' }));
    const getHandler = handler(operator.table, 'GET');
    let request = null;
    // A require() of node:http would push this file out of the small tier.
    // The server is never told to listen; the parser runs on an injected socket.
    const http = process.getBuiltinModule('node:http');
    const server = new http.Server((req, res) => {
      request = req;
      getHandler(req, res);
    });
    const socket = injectedSocket();
    try {
      server.emit('connection', socket);
      socket.input.write([
        'GET /api/v6/tanglelens/stage-state HTTP/1.1',
        'Host: example.com',
        'Accept: text/event-stream',
        'Connection: keep-alive',
        '',
        ''
      ].join('\r\n'));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(request.complete, true);
      const posted = operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
        state: { sceneIndex: 0, scenes: [{ id: 'later', title: 'Later', headline: 'H', answer: 'A', epistemicStatus: 'verified' }] }
      });
      await new Promise((resolve) => setImmediate(resolve));
      const mid = socket.out.join('');
      assert.match(mid, /"id":"later"/);
      const dataLine = mid.split('\n').filter((line) => line.startsWith('data:')).pop();
      const canonical = canonicalState(JSON.parse(dataLine.slice(5).trim()));
      assert.equal(canonical.authoritative, true);
      assert.equal(canonical.state.revision, posted.body.state.revision);
      await new Promise((resolve) => {
        socket.once('close', resolve);
        socket.destroy();
      });
      operator.hit('POST', '/api/v6/tanglelens/stage-state', { headers: {} }, {}, {
        state: { sceneIndex: 0, scenes: [{ id: 'gone', title: 'Gone', headline: 'H', answer: 'A', epistemicStatus: 'unverified' }] }
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(socket.out.join('').includes('"id":"gone"'), false);
    } finally {
      socket.destroy();
      server.close();
    }
  });
});
