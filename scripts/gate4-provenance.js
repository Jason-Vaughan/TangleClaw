#!/usr/bin/env node
'use strict';

/**
 * Gate 3 / Gate 4 sprint-settlement checks from the command line (#3509,
 * KZ-v683-01..04). One subcommand per check; each prints a JSON result and
 * exits 0 when it passes, 1 when the check fails, 2 on a usage error.
 *
 *   manifest-check   --manifest <file> --writer <lane> [--base-dir <dir>]
 *   queue-caps       --queue <file> --checkpoint <live|exit>
 *   wave-boundary    --before <file> --after <file> --archive <file>
 *                    --closing-wave <n> --next-wave <n> [--archive-sha256 <hex>]
 *   gate3-snapshot   (runs tc freshness, tc ports, tc sessions, tc workload show)
 *   collect          --input <json> [--ledger <queue file>]
 *   comparator-check --report <index.html> [--mode <single|retrospective>]
 *
 * @module scripts/gate4-provenance
 */

const fs = require('node:fs');
const { execFile } = require('node:child_process');
const manifest = require('../lib/sprint-dispatch-manifest');
const hygiene = require('../lib/lane-queue-hygiene');
const provenance = require('../lib/kaizen-provenance');
const validator = require('../lib/v6/sprint-report-validator-v3');

const USAGE = [
  'usage: gate4-provenance <subcommand> [options]',
  '  manifest-check   --manifest <file> --writer <lane> [--base-dir <dir>]',
  '  queue-caps       --queue <file> --checkpoint <live|exit>',
  '  wave-boundary    --before <file> --after <file> --archive <file> --closing-wave <n> --next-wave <n> [--archive-sha256 <hex>]',
  '  gate3-snapshot',
  '  collect          --input <json> [--ledger <queue file>]',
  '  comparator-check --report <index.html> [--mode <single|retrospective>]'
].join('\n');

/** A usage error: exit 2 with the message. */
class UsageError extends Error {}

/**
 * Parse `--name value` pairs; a flag without a value is a usage error.
 * @param {string[]} args
 * @returns {Object<string, string>}
 */
function _flags(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) throw new UsageError(`unexpected argument ${a}`);
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
    out[a.slice(2)] = v;
    i += 1;
  }
  return out;
}

/**
 * The named flag, or a usage error.
 * @param {Object<string, string>} f
 * @param {string} name
 * @returns {string}
 */
function _need(f, name) {
  if (f[name] === undefined) throw new UsageError(`--${name} is required`);
  return f[name];
}

/**
 * Read a file through the injected reader, turning a failure into a usage error.
 * @param {object} io
 * @param {string} file
 * @returns {string}
 */
function _read(io, file) {
  try {
    return io.readText(file);
  } catch (err) {
    throw new UsageError(`cannot read ${file}: ${err.message}`);
  }
}

/**
 * A whole number flag, or a usage error.
 * @param {string} v
 * @param {string} name
 * @returns {number}
 */
function _int(v, name) {
  if (!/^\d+$/.test(v)) throw new UsageError(`--${name} must be a whole number`);
  return Number(v);
}

/**
 * Run `argv` without a shell and resolve its exit code and output.
 * @param {string[]} argv
 * @returns {Promise<{exitCode: number, stdout: string, stderr: string}>}
 */
function defaultRun(argv) {
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') { reject(err); return; }
      resolve({ exitCode: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * Run one subcommand.
 * @param {string[]} argv - Arguments after the script name.
 * @param {object} [io]
 * @param {(file: string) => string} [io.readText]
 * @param {(file: string) => Buffer} [io.readBytes]
 * @param {(argv: string[]) => Promise<object>} [io.run] - The Gate 3 probe runner.
 * @param {() => Date} [io.now]
 * @returns {Promise<{code: number, output: object|string}>} `output` is JSON-able on 0/1, the usage text on 2.
 */
async function main(argv, io = {}) {
  const deps = {
    readText: io.readText || ((f) => fs.readFileSync(f, 'utf8')),
    readBytes: io.readBytes || ((f) => fs.readFileSync(f)),
    run: io.run || defaultRun,
    now: io.now || (() => new Date())
  };
  const [sub, ...rest] = argv;
  try {
    const f = _flags(rest);
    let result;
    if (sub === 'manifest-check') {
      let m;
      try { m = JSON.parse(_read(deps, _need(f, 'manifest'))); } catch (err) {
        if (err instanceof UsageError) throw err;
        throw new UsageError(`--manifest is not JSON: ${err.message}`);
      }
      const r = manifest.verifyGate4Binding({ manifest: m, writer: _need(f, 'writer'), baseDir: f['base-dir'] || process.cwd(), readFile: deps.readBytes });
      result = { ok: r.ok, ...r };
    } else if (sub === 'queue-caps') {
      const checkpoint = _need(f, 'checkpoint');
      if (!['live', 'exit'].includes(checkpoint)) throw new UsageError('--checkpoint must be live or exit');
      result = hygiene.checkQueueCaps(_read(deps, _need(f, 'queue')), checkpoint);
    } else if (sub === 'wave-boundary') {
      result = hygiene.checkWaveBoundary({
        before: _read(deps, _need(f, 'before')),
        after: _read(deps, _need(f, 'after')),
        archive: _read(deps, _need(f, 'archive')),
        closingWave: _int(_need(f, 'closing-wave'), 'closing-wave'),
        nextWave: _int(_need(f, 'next-wave'), 'next-wave'),
        archiveSha256: f['archive-sha256']
      });
    } else if (sub === 'gate3-snapshot') {
      result = await hygiene.buildGate3Snapshot({ run: deps.run, now: deps.now });
    } else if (sub === 'collect') {
      let input;
      try { input = JSON.parse(_read(deps, _need(f, 'input'))); } catch (err) {
        if (err instanceof UsageError) throw err;
        throw new UsageError(`--input is not JSON: ${err.message}`);
      }
      if (f.ledger !== undefined) input.boundaries = provenance.parseBoundaryLedger(_read(deps, f.ledger));
      let receipt;
      try { receipt = provenance.collectProvenance({ ...input, now: deps.now }); } catch (err) { throw new UsageError(err.message); }
      // A receipt is a record, not a verdict: it always succeeds, and says in
      // `completeness` what it could not measure.
      result = { ok: true, ...receipt };
    } else if (sub === 'comparator-check') {
      const r = validator.assertLongitudinalComparable(_read(deps, _need(f, 'report')), { mode: f.mode });
      result = { ok: r.comparable, comparable: r.comparable, reasons: r.reasons, reportStage: r.result.reportStage };
    } else {
      throw new UsageError(sub ? `unknown subcommand ${sub}` : 'a subcommand is required');
    }
    return { code: result.ok ? 0 : 1, output: result };
  } catch (err) {
    if (err instanceof UsageError) return { code: 2, output: `${err.message}\n${USAGE}` };
    throw err;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(({ code, output }) => {
    if (code === 2) process.stderr.write(`${output}\n`);
    else process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    process.exitCode = code;
  }, (err) => {
    process.stderr.write(`gate4-provenance: ${err.stack || err.message}\n`);
    process.exitCode = 3;
  });
}

module.exports = { main, defaultRun };
