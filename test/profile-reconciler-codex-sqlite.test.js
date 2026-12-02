'use strict';

/*
 * #3456 — Codex v0.156.1+ moved session persistence from
 * `CODEX_HOME/sessions/**\/rollout-*.jsonl` files into SQLite
 * (`CODEX_HOME/state_5.sqlite`'s `threads` table: `id, cwd, model,
 * created_at, updated_at`, Unix SECONDS). `lib/profile-reconciler.js`'s
 * `_readCodexActiveModel` now tries that table first and falls back to the
 * jsonl scanner only when no `state_*.sqlite` matches — these tests cover
 * the new reader, the pre-launch snapshot that must also see thread rows
 * (so a pre-existing thread is never mistaken for one this launch created),
 * and `recheckUnobservedModel` clearing `model-unverified` once the first
 * turn's thread row actually appears.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { setLevel } = require('../lib/logger');
const reconciler = require('../lib/profile-reconciler');

setLevel('error');

beforeEach(() => {
  reconciler._resetForTests();
});

/**
 * A `startedAtMs` this many ms in the past, never exactly second-aligned —
 * same convention as `test/profile-reconciler.test.js`'s own helper
 * (`startedAtMsAgo`), so a test that doesn't mean to exercise the
 * coarse-second ambiguity guard never trips it by accident.
 * @param {number} offsetMs
 * @returns {number}
 */
function startedAtMsAgo(offsetMs) {
  const ts = Date.now() - offsetMs;
  return ts % 1000 === 0 ? ts + 1 : ts;
}

/**
 * Create `<home>/<filename>` as a real SQLite database with a `threads`
 * table shaped exactly like the live row confirmed for #3456, and insert one
 * row per entry of `rows`. `created_at`/`updated_at` are Unix SECONDS,
 * matching the real column.
 * @param {string} home
 * @param {{id: string, cwd: string, model: string|null, created_at: number, updated_at: number}[]} rows
 * @param {string} [filename]
 * @returns {string} The database's full path.
 */
function writeThreadsDb(home, rows, filename = 'state_5.sqlite') {
  const dbPath = path.join(home, filename);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, created_at INTEGER, updated_at INTEGER)');
    const insert = db.prepare('INSERT INTO threads (id, cwd, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    for (const row of rows) {
      insert.run(row.id, row.cwd, row.model === undefined ? null : row.model, row.created_at, row.updated_at);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

describe('_readCodexActiveModel — state_*.sqlite threads table (#3456)', () => {
  let tmpHome;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-sqlite-home-'));
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('returns null when no state_*.sqlite exists — an older Codex install sees zero behavior change', () => {
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() }), null);
  });

  it('reads the model from a thread row created after this launch started', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const nowSec = Math.floor(startedAtMs / 1000) + 2; // comfortably after startedAtMs regardless of second-floor rounding
    writeThreadsDb(tmpHome, [
      { id: '01a22f44-3344-7432-ad80-3d849ee74a4a', cwd: '/project', model: 'gpt-6-luna', created_at: nowSec, updated_at: nowSec + 5 }
    ]);
    const result = reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs });
    assert.deepEqual(result, { engine: 'codex', model: 'gpt-6-luna' });
  });

  it('ignores a thread row for a DIFFERENT project cwd', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const nowSec = Math.floor(startedAtMs / 1000) + 2; // comfortably after startedAtMs regardless of second-floor rounding
    writeThreadsDb(tmpHome, [
      { id: 't1', cwd: '/other-project', model: 'gpt-6-luna', created_at: nowSec, updated_at: nowSec }
    ]);
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs }), null);
  });

  it('ignores a thread row created and updated BEFORE this launch started', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const beforeSec = Math.floor((startedAtMs - 60000) / 1000);
    writeThreadsDb(tmpHome, [
      { id: 't1', cwd: '/project', model: 'gpt-5.6-sol', created_at: beforeSec, updated_at: beforeSec }
    ]);
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs }), null);
  });

  it('excludes a thread id present in excludeSessionIds (a pre-existing thread snapshotted before launch)', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const nowSec = Math.floor(startedAtMs / 1000) + 2; // comfortably after startedAtMs regardless of second-floor rounding
    writeThreadsDb(tmpHome, [
      { id: 'pre-existing', cwd: '/project', model: 'gpt-6-luna', created_at: nowSec, updated_at: nowSec }
    ]);
    const result = reconciler._readCodexActiveModel({
      codexHome: tmpHome, projectPath: '/project', startedAtMs, excludeSessionIds: new Set(['pre-existing'])
    });
    assert.equal(result, null);
  });

  it('matches only the named engineSessionId when more than one thread row qualifies', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const nowSec = Math.floor(startedAtMs / 1000) + 2; // comfortably after startedAtMs regardless of second-floor rounding
    writeThreadsDb(tmpHome, [
      { id: 'fresh-session', cwd: '/project', model: 'gpt-6-luna', created_at: nowSec, updated_at: nowSec },
      { id: 'other-fresh-session', cwd: '/project', model: 'gpt-5.6-sol', created_at: nowSec, updated_at: nowSec }
    ]);
    const result = reconciler._readCodexActiveModel({
      codexHome: tmpHome, projectPath: '/project', startedAtMs, engineSessionId: 'fresh-session'
    });
    assert.deepEqual(result, { engine: 'codex', model: 'gpt-6-luna' });
  });

  it('returns null (ambiguous) when two distinct thread rows qualify with no disambiguator', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const nowSec = Math.floor(startedAtMs / 1000) + 2; // comfortably after startedAtMs regardless of second-floor rounding
    writeThreadsDb(tmpHome, [
      { id: 't1', cwd: '/project', model: 'gpt-6-luna', created_at: nowSec, updated_at: nowSec },
      { id: 't2', cwd: '/project', model: 'gpt-5.6-sol', created_at: nowSec, updated_at: nowSec }
    ]);
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs }), null);
  });

  it('fails closed on a same-second candidate when startedAtMs is second-aligned and no disambiguator is supplied', () => {
    const secondAligned = Math.floor(Date.now() / 1000) * 1000;
    writeThreadsDb(tmpHome, [
      { id: 't1', cwd: '/project', model: 'gpt-5.6-sol', created_at: secondAligned / 1000, updated_at: secondAligned / 1000 }
    ]);
    const result = reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs: secondAligned });
    assert.equal(result, null, 'a same-second candidate with no engineSessionId/excludeSessionIds must be ambiguous, not admitted');
  });

  it('does NOT fail closed on the same same-second candidate once excludeSessionIds is supplied (even empty)', () => {
    const secondAligned = Math.floor(Date.now() / 1000) * 1000;
    writeThreadsDb(tmpHome, [
      { id: 't1', cwd: '/project', model: 'gpt-5.6-sol', created_at: secondAligned / 1000, updated_at: secondAligned / 1000 }
    ]);
    const result = reconciler._readCodexActiveModel({
      codexHome: tmpHome, projectPath: '/project', startedAtMs: secondAligned, excludeSessionIds: new Set()
    });
    assert.deepEqual(result, { engine: 'codex', model: 'gpt-5.6-sol' });
  });

  it('falls back to the rollout-*.jsonl scanner when no state_*.sqlite exists at all', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const full = path.join(tmpHome, 'sessions', '2026', '12', '01', 'rollout-fallback.jsonl');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, [
      JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString() } }),
      JSON.stringify({ type: 'turn_context', payload: { cwd: '/project', model: 'gpt-6-luna' } })
    ].join('\n') + '\n');
    const result = reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs });
    assert.deepEqual(result, { engine: 'codex', model: 'gpt-6-luna' });
  });

  it('prefers the SQLite threads table over a stale rollout-*.jsonl file naming a different model', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const nowSec = Math.floor(startedAtMs / 1000) + 2; // comfortably after startedAtMs regardless of second-floor rounding
    const full = path.join(tmpHome, 'sessions', '2026', '12', '01', 'rollout-stale.jsonl');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, [
      JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString() } }),
      JSON.stringify({ type: 'turn_context', payload: { cwd: '/project', model: 'gpt-5.6-sol' } })
    ].join('\n') + '\n');
    writeThreadsDb(tmpHome, [
      { id: 't1', cwd: '/project', model: 'gpt-6-luna', created_at: nowSec, updated_at: nowSec }
    ]);
    const result = reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs });
    assert.deepEqual(result, { engine: 'codex', model: 'gpt-6-luna' });
  });
});

describe('snapshotExistingSessionIds / snapshotExistingSessionIdsAsync — threads table (#3456)', () => {
  let tmpHome;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-sqlite-snapshot-'));
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('(sync) includes a pre-existing thread id for this project from state_*.sqlite, excluding other projects', () => {
    writeThreadsDb(tmpHome, [
      { id: 'pre-existing-thread', cwd: '/project', model: 'gpt-5.6-sol', created_at: 1700000000, updated_at: 1700000001 },
      { id: 'other-project-thread', cwd: '/other', model: 'gpt-5.6-sol', created_at: 1700000000, updated_at: 1700000001 }
    ]);
    const ids = reconciler.snapshotExistingSessionIds('/project', 'codex', { codexHome: tmpHome });
    assert.equal(ids.has('pre-existing-thread'), true);
    assert.equal(ids.has('other-project-thread'), false);
  });

  it('(async) includes the same pre-existing thread id', async () => {
    writeThreadsDb(tmpHome, [
      { id: 'pre-existing-thread', cwd: '/project', model: 'gpt-5.6-sol', created_at: 1700000000, updated_at: 1700000001 }
    ]);
    const ids = await reconciler.snapshotExistingSessionIdsAsync('/project', 'codex', { codexHome: tmpHome });
    assert.equal(ids.has('pre-existing-thread'), true);
  });

  it('a snapshotted thread id, once passed back as excludeSessionIds, keeps _readCodexActiveModel from mistaking it for a new one', () => {
    writeThreadsDb(tmpHome, [
      { id: 'pre-existing-thread', cwd: '/project', model: 'gpt-5.6-sol', created_at: 1700000000, updated_at: 1700000001 }
    ]);
    const excludeSessionIds = reconciler.snapshotExistingSessionIds('/project', 'codex', { codexHome: tmpHome });
    assert.equal(excludeSessionIds.has('pre-existing-thread'), true);

    const startedAtMs = startedAtMsAgo(1000);
    const result = reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs, excludeSessionIds });
    assert.equal(result, null, 'the only row is the pre-existing thread, now excluded');
  });
});

describe('recheckUnobservedModel — clears model-unverified once the thread row appears (#3456)', () => {
  let tmpHome;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-sqlite-recheck-'));
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('stays {ok: false} before the first turn creates the threads row — the chicken-and-egg window', () => {
    const result = reconciler.recheckUnobservedModel('session:sql-1', 'codex', 'gpt-6-luna', { codexHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() });
    assert.equal(result.ok, false);
    assert.equal(reconciler.getAdmissionState('session:sql-1'), 'pending');
  });

  it('matches and sets admission state to "verified" as soon as the thread row exists with the desired model', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const nowSec = Math.floor(startedAtMs / 1000) + 2; // comfortably after startedAtMs regardless of second-floor rounding
    writeThreadsDb(tmpHome, [
      { id: 't1', cwd: '/project', model: 'gpt-6-luna', created_at: nowSec, updated_at: nowSec }
    ]);
    const result = reconciler.recheckUnobservedModel('session:sql-2', 'codex', 'gpt-6-luna', { codexHome: tmpHome, projectPath: '/project', startedAtMs });
    assert.equal(result.ok, true);
    assert.deepEqual(result.observed, { engine: 'codex', model: 'gpt-6-luna' });
    assert.equal(reconciler.getAdmissionState('session:sql-2'), 'verified');
  });

  it('does not set admission state when the thread row names a DIFFERENT model — a real mismatch, not "still unobserved"', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const nowSec = Math.floor(startedAtMs / 1000) + 2; // comfortably after startedAtMs regardless of second-floor rounding
    writeThreadsDb(tmpHome, [
      { id: 't1', cwd: '/project', model: 'gpt-5.6-sol', created_at: nowSec, updated_at: nowSec }
    ]);
    const result = reconciler.recheckUnobservedModel('session:sql-3', 'codex', 'gpt-6-luna', { codexHome: tmpHome, projectPath: '/project', startedAtMs });
    assert.equal(result.ok, false);
    assert.deepEqual(result.observed, { engine: 'codex', model: 'gpt-5.6-sol' });
    assert.equal(reconciler.getAdmissionState('session:sql-3'), 'pending');
  });
});
