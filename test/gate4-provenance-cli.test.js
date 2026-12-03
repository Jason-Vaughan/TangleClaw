'use strict';

// #3509: scripts/gate4-provenance.js. Every subcommand through main() with an
// injected reader and probe runner, plus real subprocess runs proving the
// exit codes and the validator's new --stage flag.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cli = require('../scripts/gate4-provenance');
const v3 = require('../lib/v6/sprint-report-validator-v3');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'gate4-provenance.js');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => new Date('2026-12-03T15:00:00Z');

/** A canonical-final report that passes every validator rule. */
function report(extra = '') {
  const metrics = {
    schema_version: '3.0.0', version: 'v6.8.5',
    diff: { feature_prs_merged: 1, release_prs_merged: 1, total_repo_prs_merged: 2 },
    durations: { total_run_time_display: '1h 00m 00s' },
    scope_taxonomy: { github_feature_issues_closed: 1, chartered_execution_cars_completed: 1, milestone_issues_deferred_external_gated: 0 },
    release_state: ['code_merged_on_main'],
    economics: { measured_tokens: 1, estimated_tokens: 0, subscription_allocated_cost_usd: 0, api_shadow_cost_usd: 0 },
    provenance: { generated_at: 'a', verified_at: 'b', canonical_source_sha256: 'c', git_main_head_sha: 'd', validator_version: '3.1.0' }
  };
  const sections = v3.CANONICAL_SECTIONS.map((id) => `<section id="${id}"><p>Narrative for ${id}.</p></section>`).join('');
  return `<html><body><script type="application/json" id="tc-canonical-metrics">${JSON.stringify(metrics)}</script>${sections}${extra}</body></html>`;
}

/**
 * Run main() over an in-memory file map.
 * @param {string[]} argv
 * @param {Object<string, string>} files
 * @param {object} [extra] - Extra io (e.g. run).
 * @returns {Promise<{code: number, output: *}>}
 */
function run(argv, files = {}, extra = {}) {
  const lookup = (f) => {
    if (!Object.prototype.hasOwnProperty.call(files, f)) throw new Error(`ENOENT ${f}`);
    return files[f];
  };
  return cli.main(argv, { readText: lookup, readBytes: (f) => Buffer.from(lookup(f)), now, ...extra });
}

describe('gate4-provenance main()', () => {
  it('manifest-check passes the authorized writer and fails an unauthorized one', async () => {
    const m = {
      schema: 'tc-sprint-dispatch-manifest/1', version: 'v6.8.5',
      reportWriter: { primary: 'TC-Lane-Obsr', fallback: 'TC-Lane-Arc' },
      reportPath: '/s/r.html', evidence: [{ path: '/s/r.html', sha256: sha('<r/>') }]
    };
    const files = { '/m.json': JSON.stringify(m), '/s/r.html': '<r/>' };
    let r = await run(['manifest-check', '--manifest', '/m.json', '--writer', 'TC-Lane-Arc'], files);
    assert.deepEqual([r.code, r.output.ok, r.output.writerRole], [0, true, 'fallback']);
    r = await run(['manifest-check', '--manifest', '/m.json', '--writer', 'TC-Lane-A'], files);
    assert.deepEqual([r.code, r.output.violations[0].code], [1, 'WRITER_NOT_AUTHORIZED']);
  });

  it('queue-caps checks the named checkpoint', async () => {
    const files = { '/q.md': 'x'.repeat(7000) };
    assert.equal((await run(['queue-caps', '--queue', '/q.md', '--checkpoint', 'live'], files)).code, 0);
    const exit = await run(['queue-caps', '--queue', '/q.md', '--checkpoint', 'exit'], files);
    assert.deepEqual([exit.code, exit.output.bytes, exit.output.cap], [1, 7000, 6144]);
  });

  it('wave-boundary reads three files and the two wave numbers', async () => {
    const row = (car, state) => `| \`${car}\` | lane | scope | **${state}.** |\n`;
    const files = { '/b.md': row('v685-W1-A', 'MERGED') + row('v685-W2-B', 'DISPATCHED'), '/a.md': row('v685-W2-B', 'DISPATCHED'), '/x.md': row('v685-W1-A', 'MERGED') };
    const ok = await run(['wave-boundary', '--before', '/b.md', '--after', '/a.md', '--archive', '/x.md', '--closing-wave', '1', '--next-wave', '2'], files);
    assert.deepEqual([ok.code, ok.output.violations], [0, []]);
    const bad = await run(['wave-boundary', '--before', '/b.md', '--after', '/b.md', '--archive', '/x.md', '--closing-wave', '1', '--next-wave', '2'], files);
    assert.deepEqual([bad.code, bad.output.violations[0].code], [1, 'TERMINAL_ROW_LIVE']);
  });

  it('gate3-snapshot runs the probes through the injected runner', async () => {
    const seen = [];
    const r = await run(['gate3-snapshot'], {}, { run: async (argv) => { seen.push(argv[1]); return { exitCode: argv[1] === 'ports' ? 1 : 0, stdout: '' }; } });
    assert.deepEqual(seen, ['freshness', 'ports', 'sessions', 'workload']);
    assert.deepEqual([r.code, r.output.failed], [1, ['ports']]);
  });

  it('collect always records, reading boundaries from a queue ledger when given', async () => {
    const files = {
      '/in.json': JSON.stringify({ version: 'v6.8.5', cars: [] }),
      '/q.md': '| `t1` start | `2026-12-03T01:00:00Z` | dispatch receipt |\n| `t2` commit | `PENDING` | — |\n'
    };
    const r = await run(['collect', '--input', '/in.json', '--ledger', '/q.md'], files);
    assert.equal(r.code, 0);
    assert.deepEqual(r.output.boundaries.t1, { at: '2026-12-03T01:00:00Z', source: 'dispatch receipt' });
    assert.match(r.output.boundaries.t2.unavailable, /PENDING/);
    assert.equal(r.output.generatedAt, '2026-12-03T15:00:00.000Z');
    assert.equal((await run(['collect', '--input', '/in.json'], { '/in.json': '{}' })).code, 2, 'no version is a usage error');
  });

  it('collect --input: absent and malformed collections are unavailable; explicit empty lists are measured', async () => {
    const cases = [
      [{ version: 'v6.8.5' }, { cars: { unavailable: 'cars not supplied' }, roleModelUsage: { unavailable: 'roleModelUsage not supplied' } }],
      [{ version: 'v6.8.5', cars: {}, roleModelUsage: 'none' }, { cars: { unavailable: 'cars is not a list' }, roleModelUsage: { unavailable: 'roleModelUsage is not a list' } }],
      [{ version: 'v6.8.5', cars: null, roleModelUsage: [] }, { cars: { unavailable: 'cars not supplied' }, roleModelUsage: { count: 0 } }],
      [{ version: 'v6.8.5', cars: [], roleModelUsage: [] }, { cars: { count: 0 }, roleModelUsage: { count: 0 } }],
      [{ version: 'v6.8.5', cars: [{ car: 'c' }], roleModelUsage: [{ role: 'Builder', engine: 'claude', model: 'm' }] }, { cars: { count: 1 }, roleModelUsage: { count: 1 } }]
    ];
    for (const [input, expected] of cases) {
      const r = await run(['collect', '--input', '/in.json'], { '/in.json': JSON.stringify(input) });
      assert.equal(r.code, 0, JSON.stringify(input));
      assert.deepEqual(r.output.collections, expected, JSON.stringify(input));
      const collectionItems = r.output.completeness.items.filter((i) => i.path.startsWith('collections.')).length;
      assert.equal(collectionItems, Object.values(expected).filter((v) => v.unavailable).length, JSON.stringify(input));
    }
  });

  it('comparator-check admits a settled canonical report and refuses the live tracker', async () => {
    const files = { '/ok.html': report(), '/live.html': report('<!-- AUTO_GENERATED_LIVE_SPRINT_REPORT -->') };
    const ok = await run(['comparator-check', '--report', '/ok.html'], files);
    assert.deepEqual([ok.code, ok.output.comparable, ok.output.reportStage], [0, true, 'canonical-final']);
    const live = await run(['comparator-check', '--report', '/live.html'], files);
    assert.deepEqual([live.code, live.output.comparable, live.output.reasons], [1, false, ['REPORT_NOT_SETTLED']]);
  });

  it('answers usage errors with exit 2 and the usage text', async () => {
    for (const argv of [[], ['bogus'], ['queue-caps', '--queue'], ['queue-caps', '--queue', '/q.md', '--checkpoint', 'final'],
      ['queue-caps', '--queue', '/missing.md', '--checkpoint', 'live'], ['wave-boundary', '--before', '/q.md'], ['manifest-check', '--manifest', '/q.md', '--writer', 'x'],
      ['wave-boundary', '--before', '/q.md', '--after', '/q.md', '--archive', '/q.md', '--closing-wave', 'one', '--next-wave', '2'], ['queue-caps', 'stray']]) {
      const r = await run(argv, { '/q.md': 'not json' });
      assert.equal(r.code, 2, JSON.stringify(argv));
      assert.match(r.output, /usage: gate4-provenance/);
    }
  });
});

describe('gate4-provenance and the validator as real processes', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gate4-cli-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('exits 0, 1 and 2 as documented and prints JSON on stdout', () => {
    const q = path.join(dir, 'q.md');
    fs.writeFileSync(q, 'x'.repeat(7000));
    const live = spawnSync(process.execPath, [SCRIPT, 'queue-caps', '--queue', q, '--checkpoint', 'live'], { encoding: 'utf8' });
    assert.deepEqual([live.status, JSON.parse(live.stdout).ok], [0, true]);
    const exit = spawnSync(process.execPath, [SCRIPT, 'queue-caps', '--queue', q, '--checkpoint', 'exit'], { encoding: 'utf8' });
    assert.deepEqual([exit.status, JSON.parse(exit.stdout).ok], [1, false]);
    const usage = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /a subcommand is required/);
  });

  it('the validator CLI takes --stage and reports it', () => {
    const file = path.join(dir, 'live.html');
    fs.writeFileSync(file, report('<!-- AUTO_GENERATED_LIVE_SPRINT_REPORT -->'));
    const validatorPath = path.join(ROOT, 'lib', 'v6', 'sprint-report-validator-v3.js');
    const lp = spawnSync(process.execPath, [validatorPath, '--mode', 'single', '--stage', 'live-progress', file], { encoding: 'utf8' });
    const out = JSON.parse(lp.stdout);
    assert.deepEqual([lp.status, out.ok, out.reportStage, out.comparable], [0, true, 'live-progress', false]);
    const cf = spawnSync(process.execPath, [validatorPath, '--mode', 'single', file], { encoding: 'utf8' });
    assert.deepEqual([cf.status, JSON.parse(cf.stdout).reportStage], [1, 'canonical-final']);
  });
});
