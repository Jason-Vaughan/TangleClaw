'use strict';

/**
 * Sprint dispatch manifest and the Gate 4 report-ownership binding check
 * (#3509, KZ-v683-01, Rule #446).
 *
 * A sprint's dispatch records, as data, who may write its canonical Sprint
 * Report (a `primary` writer and an optional `fallback`), where that report
 * lives, and the SHA-256 of every evidence file the report must settle
 * against. The report itself is always one of those evidence files, so a
 * report edited after the manifest was written fails like any other changed
 * evidence. At Gate 4 settlement, {@link verifyGate4Binding} checks that the
 * writer settling the report is one of the two named, and that the report and
 * every other evidence file still hash to their recorded digests.
 *
 * Everything fails closed: a missing or unreadable evidence file, or a
 * digest that does not match, is a violation, never a skip. File access goes
 * through an injected `readFile` so callers and tests decide where bytes come
 * from.
 *
 * @module lib/sprint-dispatch-manifest
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** The manifest format this module reads and writes. */
const MANIFEST_SCHEMA = 'tc-sprint-dispatch-manifest/1';

const SHA256_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const WRITER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Whether `p` is a usable manifest path: non-empty text with no NUL byte.
 * @param {*} p
 * @returns {boolean}
 */
function _isPath(p) {
  return typeof p === 'string' && p.trim() !== '' && !p.includes('\u0000');
}

/**
 * Whether two manifest paths name the same file once normalized.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function _samePath(a, b) {
  return path.normalize(a) === path.normalize(b);
}

/**
 * Validate a dispatch manifest's shape.
 * @param {object} manifest
 * @param {string} manifest.schema - {@link MANIFEST_SCHEMA}.
 * @param {string} manifest.version - The sprint, e.g. `v6.8.5`.
 * @param {{primary: string, fallback: (string|null)}} manifest.reportWriter - Lane names (e.g. `TC-Lane-Obsr`).
 * @param {string} manifest.reportPath - The canonical report file.
 * @param {Array<{path: string, sha256: string}>} manifest.evidence - Distinct paths; must include `reportPath` itself.
 * @returns {{ok: boolean, errors: string[]}}
 */
function validateManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['manifest must be an object'] };
  }
  if (manifest.schema !== MANIFEST_SCHEMA) errors.push(`schema must be ${MANIFEST_SCHEMA}`);
  if (typeof manifest.version !== 'string' || !VERSION_RE.test(manifest.version)) errors.push('version must look like v6.8.5');
  const w = manifest.reportWriter;
  if (!w || typeof w !== 'object' || Array.isArray(w)) {
    errors.push('reportWriter must be an object with primary and fallback');
  } else {
    if (typeof w.primary !== 'string' || !WRITER_RE.test(w.primary)) errors.push('reportWriter.primary must be a lane name');
    if (w.fallback !== null && (typeof w.fallback !== 'string' || !WRITER_RE.test(w.fallback))) {
      errors.push('reportWriter.fallback must be a lane name or null');
    }
    if (typeof w.primary === 'string' && w.primary === w.fallback) errors.push('reportWriter.primary and fallback must differ');
  }
  if (!_isPath(manifest.reportPath)) errors.push('reportPath must be a non-empty path');
  if (!Array.isArray(manifest.evidence) || manifest.evidence.length === 0) {
    errors.push('evidence must list at least one {path, sha256}');
  } else {
    const seen = new Set();
    manifest.evidence.forEach((e, i) => {
      if (!e || !_isPath(e.path)) errors.push(`evidence[${i}].path must be a non-empty path`);
      else if (seen.has(e.path)) errors.push(`evidence[${i}].path repeats ${e.path}`);
      else seen.add(e.path);
      if (!e || typeof e.sha256 !== 'string' || !SHA256_RE.test(e.sha256)) errors.push(`evidence[${i}].sha256 must be 64 lowercase hex characters`);
    });
    if (_isPath(manifest.reportPath) && !manifest.evidence.some((e) => e && _isPath(e.path) && _samePath(e.path, manifest.reportPath))) {
      errors.push('evidence must include reportPath itself, with its expected sha256');
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * SHA-256 of a buffer or string, lowercase hex.
 * @param {Buffer|string} bytes
 * @returns {string}
 */
function sha256Of(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * The Gate 4 binding check: the settling writer is the manifest's primary or
 * fallback, and the report and every other evidence file hash to their
 * recorded digests. The report's own entry reports as `REPORT_MISSING` or
 * `REPORT_DIGEST_MISMATCH`; any other file as `EVIDENCE_MISSING` or
 * `EVIDENCE_DIGEST_MISMATCH`.
 * @param {object} args
 * @param {object} args.manifest - A manifest {@link validateManifest} accepts.
 * @param {string} args.writer - The lane settling the report.
 * @param {string} [args.baseDir] - Resolves relative manifest paths.
 * @param {(file: string) => Buffer} [args.readFile] - Defaults to `fs.readFileSync`.
 * @returns {{ok: boolean, violations: Array<{code: string, message: string, path?: string}>, writerRole: (null|'primary'|'fallback')}}
 */
function verifyGate4Binding({ manifest, writer, baseDir = process.cwd(), readFile = (f) => fs.readFileSync(f) } = {}) {
  const shape = validateManifest(manifest);
  if (!shape.ok) {
    return { ok: false, writerRole: null, violations: shape.errors.map((message) => ({ code: 'MANIFEST_INVALID', message })) };
  }
  const violations = [];
  const resolve = (p) => (path.isAbsolute(p) ? p : path.join(baseDir, p));
  let writerRole = null;
  if (writer === manifest.reportWriter.primary) writerRole = 'primary';
  else if (manifest.reportWriter.fallback !== null && writer === manifest.reportWriter.fallback) writerRole = 'fallback';
  if (!writerRole) {
    violations.push({
      code: 'WRITER_NOT_AUTHORIZED',
      message: `report settled by ${JSON.stringify(writer)}, but the manifest authorizes ${manifest.reportWriter.primary}`
        + (manifest.reportWriter.fallback ? ` or ${manifest.reportWriter.fallback}` : ' only')
    });
  }
  for (const e of manifest.evidence) {
    const isReport = _samePath(e.path, manifest.reportPath);
    const what = isReport ? 'report' : 'evidence';
    let bytes;
    try {
      bytes = readFile(resolve(e.path));
    } catch (err) {
      violations.push({ code: isReport ? 'REPORT_MISSING' : 'EVIDENCE_MISSING', path: e.path, message: `${what} unreadable: ${err.message}` });
      continue;
    }
    const actual = sha256Of(bytes);
    if (actual !== e.sha256) {
      violations.push({
        code: isReport ? 'REPORT_DIGEST_MISMATCH' : 'EVIDENCE_DIGEST_MISMATCH',
        path: e.path,
        message: `${what} sha256 ${actual} does not match the recorded ${e.sha256}`
      });
    }
  }
  return { ok: violations.length === 0, violations, writerRole };
}

module.exports = { MANIFEST_SCHEMA, validateManifest, verifyGate4Binding, sha256Of };
