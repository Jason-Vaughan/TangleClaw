#!/usr/bin/env node
'use strict';

/**
 * Read-only preflight for replacing a global @openai/codex installation.
 *
 * npm may replace the executable vnode while an old app-server still owns it.
 * The old daemon can then fail later turn/start requests in surprising ways.
 * This command never sends a signal and never claims a turn is safe to stop;
 * it simply refuses the upgrade boundary while any Codex process remains.
 */

const { spawnSync } = require('node:child_process');

const USAGE = 'Usage: node scripts/codex-upgrade-drain.js [--json]';

function parseArgs(argv) {
  const args = { json: false };
  for (const arg of argv) {
    if (arg === '--json') args.json = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return args;
}

function parseProcessList(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), elapsed: match[3], command: match[4] });
  }
  return rows;
}

function isCheckerProcess(row, checkerPid = process.pid) {
  if (!row || row.pid !== checkerPid || typeof row.command !== 'string') return false;
  return /(?:^|[\/\s])codex-upgrade-drain\.js(?:[\s]|$)/i.test(row.command);
}

function isCodexProcess(row, checkerPid = process.pid) {
  const command = row && typeof row.command === 'string' ? row.command : '';
  if (!command || isCheckerProcess(row, checkerPid)) return false;
  return /(^|[\/\s])codex(?:[\s]|$)/i.test(command)
    || /@openai[\/]codex(?:[\/\s]|$)/i.test(command)
    || /Codex\.app[\/]/i.test(command);
}

function buildReport(rows, checkerPid = process.pid) {
  const blockers = rows.filter((row) => isCodexProcess(row, checkerPid));
  return {
    safeToUpgrade: blockers.length === 0,
    blockerCount: blockers.length,
    blockers,
    signalsSent: 0,
    next: blockers.length === 0
      ? 'No Codex process is running. Perform the package upgrade now, then relaunch sessions through TangleClaw.'
      : 'Wait for active turns, close each Codex session through its normal TangleClaw lifecycle, and run this check again. Do not force-kill an active turn.'
  };
}

function inspectProcesses(spawn = spawnSync, checkerPid = process.pid) {
  const result = spawn('ps', ['-axo', 'pid=,ppid=,etime=,command='], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`ps exited ${result.status}: ${String(result.stderr || '').trim()}`);
  return buildReport(parseProcessList(result.stdout), checkerPid);
}

function main(argv = process.argv.slice(2), io = console, spawn = spawnSync) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.error(`${err.message}\n${USAGE}`);
    return 64;
  }
  if (args.help) {
    io.log(USAGE);
    return 0;
  }
  let report;
  try {
    report = inspectProcesses(spawn);
  } catch (err) {
    io.error(args.json ? JSON.stringify({ safeToUpgrade: false, error: err.message }) : `Codex upgrade preflight failed: ${err.message}`);
    return 1;
  }
  if (args.json) {
    io.log(JSON.stringify(report));
  } else if (report.safeToUpgrade) {
    io.log(`SAFE: ${report.next}`);
  } else {
    io.error(`BLOCKED: ${report.blockerCount} Codex process(es) are still running. No signals were sent.`);
    for (const row of report.blockers) io.error(`  pid=${row.pid} ppid=${row.ppid} elapsed=${row.elapsed} ${row.command}`);
    io.error(report.next);
  }
  return report.safeToUpgrade ? 0 : 2;
}

if (require.main === module) process.exitCode = main();

module.exports = { parseArgs, parseProcessList, isCheckerProcess, isCodexProcess, buildReport, inspectProcesses, main };
