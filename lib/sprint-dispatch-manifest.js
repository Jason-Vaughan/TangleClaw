'use strict';

/**
 * Sprint dispatch manifest and the Gate 4 report-ownership binding check
 * (#3509, KZ-v683-01, Rule #446).
 *
 * A sprint's dispatch records, as data, who may write its canonical Sprint
 * Report (a `primary` writer and an optional `fallback`), where that report
 * lives, and the SHA-256 of every evidence file the report must settle
 * against. At Gate 4 settlement, {@link verifyGate4Binding} checks that the
 * writer settling the report is one of the two named, that the report file is
 * present, and that every evidence file still hashes to its recorded digest.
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
 * Validate a dispatch manifest's shape.
 * @param {object} manifest
 * @param {string} manifest.schema - {@link MANIFEST_SCHEMA}.
 * @param {string} manifest.version - The sprint, e.g. `v6.8.5`.
 * @param {{primary: string, fallback: (string|null)}} manifest.reportWriter - Lane names (e.g. `TC-Lane-Obsr`).
 * @param {string} manifest.reportPath - The canonical report file.
 * @param {Array<{path: string, sha256: string}>} manifest.evidence - At least one, distinct paths.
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
 * fallback, the report exists, and every evidence file hashes to its recorded
 * digest.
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
  try {
    readFile(resolve(manifest.reportPath));
  } catch (err) {
    violations.push({ code: 'REPORT_MISSING', path: manifest.reportPath, message: `report unreadable: ${err.message}` });
  }
  for (const e of manifest.evidence) {
    let bytes;
    try {
      bytes = readFile(resolve(e.path));
    } catch (err) {
      violations.push({ code: 'EVIDENCE_MISSING', path: e.path, message: `evidence unreadable: ${err.message}` });
      continue;
    }
    const actual = sha256Of(bytes);
    if (actual !== e.sha256) {
      violations.push({ code: 'EVIDENCE_DIGEST_MISMATCH', path: e.path, message: `sha256 ${actual} does not match the recorded ${e.sha256}` });
    }
  }
  return { ok: violations.length === 0, violations, writerRole };
}

module.exports = { MANIFEST_SCHEMA, validateManifest, verifyGate4Binding, sha256Of };
