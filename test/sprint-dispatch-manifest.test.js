'use strict';

// #3509, KZ-v683-01: the sprint dispatch manifest and the Gate 4
// report-ownership binding check. All file access goes through an injected
// in-memory reader.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const m = require('../lib/sprint-dispatch-manifest');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const BASE = '/shared';

/**
 * A valid manifest over two evidence files.
 * @param {object} [over]
 * @returns {object}
 */
function manifest(over = {}) {
  return {
    schema: m.MANIFEST_SCHEMA,
    version: 'v6.8.5',
    reportWriter: { primary: 'TC-Lane-Obsr', fallback: 'TC-Lane-Arc' },
    reportPath: 'sprint-reports/v6.8.5/index.html',
    evidence: [
      { path: 'sprint-reports/v6.8.5/index.html', sha256: sha('<report/>') },
      { path: 'archive/LANE_QUEUE-v6.8.5.md', sha256: sha('queue') }
    ],
    ...over
  };
}

/**
 * An injected reader over an in-memory file map, keyed by absolute path.
 * @param {Object<string, string>} files - Keyed by path relative to BASE.
 * @returns {(file: string) => Buffer}
 */
function reader(files) {
  return (file) => {
    const rel = path.relative(BASE, file);
    if (!Object.prototype.hasOwnProperty.call(files, rel)) {
      const err = new Error(`ENOENT: ${file}`);
      err.code = 'ENOENT';
      throw err;
    }
    return Buffer.from(files[rel]);
  };
}

const GOOD_FILES = { 'sprint-reports/v6.8.5/index.html': '<report/>', 'archive/LANE_QUEUE-v6.8.5.md': 'queue' };

describe('validateManifest', () => {
  it('accepts a complete manifest, with or without a fallback writer', () => {
    assert.deepEqual(m.validateManifest(manifest()), { ok: true, errors: [] });
    assert.equal(m.validateManifest(manifest({ reportWriter: { primary: 'TC-Lane-Obsr', fallback: null } })).ok, true);
  });

  const cases = [
    ['a non-object', null, /manifest must be an object/],
    ['the wrong schema', { schema: 'other/1' }, /schema must be/],
    ['a bad version', { version: 'six' }, /version must look like/],
    ['no writer object', { reportWriter: 'TC-Lane-Obsr' }, /reportWriter must be an object/],
    ['a bad primary', { reportWriter: { primary: '', fallback: null } }, /primary must be a lane name/],
    ['a bad fallback', { reportWriter: { primary: 'A', fallback: 7 } }, /fallback must be a lane name or null/],
    ['primary equal to fallback', { reportWriter: { primary: 'A', fallback: 'A' } }, /must differ/],
    ['no report path', { reportPath: ' ' }, /reportPath must be/],
    ['no evidence', { evidence: [] }, /at least one/],
    ['a bad digest', { evidence: [{ path: 'x', sha256: 'ABC' }] }, /64 lowercase hex/],
    ['a repeated evidence path', { evidence: [{ path: 'x', sha256: sha('a') }, { path: 'x', sha256: sha('b') }] }, /repeats x/],
    ['a path with a NUL byte', { evidence: [{ path: 'a\u0000b', sha256: sha('a') }] }, /path must be a non-empty path/],
    ['evidence that omits the report itself', { evidence: [{ path: 'archive/LANE_QUEUE-v6.8.5.md', sha256: sha('queue') }] }, /evidence must include reportPath itself/]
  ];
  for (const [label, over, re] of cases) {
    it(`refuses ${label}`, () => {
      const r = m.validateManifest(over === null ? null : manifest(over));
      assert.equal(r.ok, false);
      assert.match(r.errors.join('; '), re);
    });
  }
});

describe('verifyGate4Binding', () => {
  it('passes when the primary or the fallback settles against matching evidence', () => {
    for (const [writer, role] of [['TC-Lane-Obsr', 'primary'], ['TC-Lane-Arc', 'fallback']]) {
      const r = m.verifyGate4Binding({ manifest: manifest(), writer, baseDir: BASE, readFile: reader(GOOD_FILES) });
      assert.deepEqual([r.ok, r.writerRole, r.violations], [true, role, []], writer);
    }
  });

  it('refuses a writer the manifest does not name, including when there is no fallback', () => {
    let r = m.verifyGate4Binding({ manifest: manifest(), writer: 'TC-Lane-A', baseDir: BASE, readFile: reader(GOOD_FILES) });
    assert.deepEqual([r.ok, r.writerRole, r.violations[0].code], [false, null, 'WRITER_NOT_AUTHORIZED']);
    r = m.verifyGate4Binding({
      manifest: manifest({ reportWriter: { primary: 'TC-Lane-Obsr', fallback: null } }),
      writer: 'TC-Lane-Arc', baseDir: BASE, readFile: reader(GOOD_FILES)
    });
    assert.match(r.violations[0].message, /authorizes TC-Lane-Obsr only/);
  });

  it('binds the report by its own digest: correct passes; mutated, unreadable or omitted fails closed', () => {
    const ok = m.verifyGate4Binding({ manifest: manifest(), writer: 'TC-Lane-Obsr', baseDir: BASE, readFile: reader(GOOD_FILES) });
    assert.equal(ok.ok, true);
    const mutated = m.verifyGate4Binding({
      manifest: manifest(), writer: 'TC-Lane-Obsr', baseDir: BASE,
      readFile: reader({ ...GOOD_FILES, 'sprint-reports/v6.8.5/index.html': '<report edited after settlement/>' })
    });
    assert.deepEqual(mutated.violations.map((v) => [v.code, v.path]), [['REPORT_DIGEST_MISMATCH', 'sprint-reports/v6.8.5/index.html']]);
    const unreadable = m.verifyGate4Binding({
      manifest: manifest(), writer: 'TC-Lane-Obsr', baseDir: BASE, readFile: reader({ 'archive/LANE_QUEUE-v6.8.5.md': 'queue' })
    });
    assert.deepEqual(unreadable.violations.map((v) => v.code), ['REPORT_MISSING']);
    const omitted = m.verifyGate4Binding({
      manifest: manifest({ evidence: [{ path: 'archive/LANE_QUEUE-v6.8.5.md', sha256: sha('queue') }] }),
      writer: 'TC-Lane-Obsr', baseDir: BASE, readFile: reader(GOOD_FILES)
    });
    assert.equal(omitted.ok, false);
    assert.deepEqual(omitted.violations.map((v) => v.code), ['MANIFEST_INVALID']);
    assert.match(omitted.violations[0].message, /must include reportPath itself/);
    const sameFileDifferentSpelling = m.validateManifest(manifest({ evidence: [{ path: './sprint-reports/v6.8.5/index.html', sha256: sha('<report/>') }] }));
    assert.equal(sameFileDifferentSpelling.ok, true, 'paths are compared normalized');
  });

  it('fails closed on missing or changed evidence beside the report', () => {
    const r = m.verifyGate4Binding({
      manifest: manifest(), writer: 'TC-Lane-Obsr', baseDir: BASE,
      readFile: reader({ 'sprint-reports/v6.8.5/index.html': '<report/>' })
    });
    assert.deepEqual(r.violations.map((v) => v.code), ['EVIDENCE_MISSING']);
    const changed = m.verifyGate4Binding({
      manifest: manifest(), writer: 'TC-Lane-Obsr', baseDir: BASE, readFile: reader({ ...GOOD_FILES, 'archive/LANE_QUEUE-v6.8.5.md': 'queue v2' })
    });
    assert.deepEqual(changed.violations.map((v) => v.code), ['EVIDENCE_DIGEST_MISMATCH']);
    const gone = m.verifyGate4Binding({ manifest: manifest(), writer: 'TC-Lane-Obsr', baseDir: BASE, readFile: reader({}) });
    assert.deepEqual(gone.violations.map((v) => v.code), ['REPORT_MISSING', 'EVIDENCE_MISSING']);
  });

  it('refuses an invalid manifest before reading anything', () => {
    let reads = 0;
    const r = m.verifyGate4Binding({ manifest: manifest({ evidence: [] }), writer: 'TC-Lane-Obsr', readFile: () => { reads += 1; return Buffer.from(''); } });
    assert.deepEqual([r.ok, r.violations[0].code, reads], [false, 'MANIFEST_INVALID', 0]);
  });

  it('resolves absolute evidence paths as given', () => {
    const files = { ...GOOD_FILES, 'abs/ev.txt': 'abs' };
    const r = m.verifyGate4Binding({
      manifest: manifest({
        reportPath: path.join(BASE, 'abs/ev.txt'),
        evidence: [{ path: path.join(BASE, 'abs/ev.txt'), sha256: sha('abs') }]
      }),
      writer: 'TC-Lane-Obsr', baseDir: '/elsewhere', readFile: (f) => reader(files)(f.startsWith('/elsewhere') ? path.join(BASE, path.relative('/elsewhere', f)) : f)
    });
    assert.equal(r.ok, true, JSON.stringify(r.violations));
  });
});
