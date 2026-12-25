'use strict';
/**
 * Cross-session history search (#3700 Phase 1): the FTS5 index and its
 * lineage graph (`lib/history-search.js`), the Antigravity/Aider transcript
 * adapters and the harness-aware message reader (`lib/transcript.js`), the
 * redactor they share (`lib/secret-scan.js`), the scoped route
 * (`GET /api/tc/history/search`) and the `tc history search` verb.
 *
 * Large tier: the route tests start the real server over a scratch store.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { setLevel } = require('../lib/logger');

setLevel('error');
require('./_tmux-guard').installTmuxGuard();

const store = require('../lib/store');
const continuity = require('../lib/continuity');
const transcript = require('../lib/transcript');
const secretScan = require('../lib/secret-scan');
const historySearch = require('../lib/history-search');
const handoffPublication = require('../lib/handoff-publication');
const handoffLockfile = require('../lib/handoff-lockfile');
const tcVerbs = require('../lib/tc-verbs');
const operatingPrimer = require('../lib/operating-primer');
const { createServer } = require('../server');
const { bindProject, sendAs } = require('./_shared-docs-callers');

/** An AWS key id the scanner flags, assembled so the source file never holds one. */
const AWS_KEY = 'AKIA' + 'IOSFODNN7EXAMPLE';

/**
 * A scratch store with the real schema, one per describe block.
 * @returns {{tmp: string, db: import('node:sqlite').DatabaseSync}}
 */
function freshStore() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-search-'));
  store._setBasePath(tmp);
  store.init();
  return { tmp, db: store.getDb() };
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @returns {number} The new session's id
 */
function newSession(db, projectId, engineId = 'claude') {
  db.prepare('INSERT INTO sessions (project_id, engine_id) VALUES (?, ?)').run(projectId, engineId);
  return Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{projectId: number, sessionId: number, seq: number, role?: string, content: string, createdAt?: string}} e
 * @returns {number} The event id
 */
function addEvent(db, e) {
  db.prepare(`INSERT INTO conversation_events (project_id, session_id, launch_id, seq, tier, adapter, role, content, created_at)
    VALUES (?, ?, ?, ?, 'A', 'claude', ?, ?, ?)`)
    .run(e.projectId, e.sessionId, `L-${e.sessionId}`, e.seq, e.role || 'user', e.content, e.createdAt || '2026-12-20 10:00:00');
  return Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
}

/**
 * Write a captured transcript (`transcript.jsonl` + meta) for a session.
 * @param {string} projectPath
 * @param {number|string} sid
 * @param {string} harness
 * @param {string} text - The file's contents
 * @param {object} [meta]
 */
function writeCapture(projectPath, sid, harness, text, meta = {}) {
  const dir = continuity.sessionDir(projectPath, sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, continuity.TRANSCRIPT_FILENAME), text);
  fs.writeFileSync(path.join(dir, continuity.TRANSCRIPT_META_FILENAME), JSON.stringify({
    harness, capturedAt: '2026-12-20T01:00:00.000Z', bytes: Buffer.byteLength(text), ...meta
  }));
}

/** One Claude JSONL line. */
const claudeLine = (role, content, timestamp) => JSON.stringify({ type: role, timestamp, message: { role, content } });

describe('secret redaction — redactText (#3700)', () => {
  it('replaces every match with a marker naming the type, and never the value', () => {
    const r = secretScan.redactText(`first ${AWS_KEY} then api_key = "abcdefghijklmnopqrstuvwxyz0123" then ${AWS_KEY} again`);
    assert.equal(r.redacted, true);
    assert.deepEqual(r.types, ['aws-access-key', 'generic-secret']);
    assert.ok(!r.text.includes(AWS_KEY), r.text);
    assert.equal((r.text.match(/\[redacted:aws-access-key\]/g) || []).length, 2);
    assert.match(r.text, /\[redacted:generic-secret\]/);
    assert.equal(secretScan.scanText(r.text).flagged, false, 'the redacted text no longer scans as a secret');
  });

  it('leaves clean text untouched and says so', () => {
    assert.deepEqual(secretScan.redactText('nothing to see'), { text: 'nothing to see', redacted: false, types: [] });
    assert.deepEqual(secretScan.redactText(''), { text: '', redacted: false, types: [] });
    assert.deepEqual(secretScan.redactText(null), { text: '', redacted: false, types: [] });
  });

  it('agrees with scanText about what is a secret', () => {
    const samples = [`key ${AWS_KEY}`, '-----BEGIN RSA PRIVATE KEY-----', 'plain words', 'xox' + 'b-123456789012-abcdefghijklmnop'];
    for (const s of samples) {
      assert.equal(secretScan.redactText(s).redacted, secretScan.scanText(s).flagged, s);
    }
  });
});

describe('transcript adapters — Antigravity, Aider, and readMessages (#3700)', () => {
  let tmp;
  let geminiHome;
  let projectPath;
  let realGeminiHome;
  let realMaxMessages;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-adapters-'));
    geminiHome = path.join(tmp, 'gemini-home');
    projectPath = path.join(tmp, 'proj');
    fs.mkdirSync(projectPath, { recursive: true });
    realGeminiHome = transcript._internal.geminiHome;
    realMaxMessages = transcript._internal.maxMessages;
    transcript._internal.geminiHome = () => geminiHome;
  });

  afterEach(() => {
    transcript._internal.geminiHome = realGeminiHome;
    transcript._internal.maxMessages = realMaxMessages;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const hashOf = (p) => crypto.createHash('sha256').update(p).digest('hex');

  /**
   * Write a Gemini chat under `<geminiHome>/tmp/<key>/chats/`.
   * @returns {string} The file path
   */
  function writeGeminiChat(key, name, { projectHash, messages, jsonl = false, mtime } = {}) {
    const dir = path.join(geminiHome, 'tmp', key, 'chats');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    const header = { sessionId: name, projectHash: projectHash || hashOf(projectPath), startTime: '2026-12-20T00:00:00.000Z', lastUpdated: '2026-12-20T00:10:00.000Z' };
    if (jsonl) {
      fs.writeFileSync(file, [JSON.stringify(header), ...(messages || []).map((m) => JSON.stringify(m)), JSON.stringify({ $set: { lastUpdated: '2026-12-20T00:10:00.000Z' } })].join('\n') + '\n');
    } else {
      fs.writeFileSync(file, JSON.stringify({ ...header, messages: messages || [] }, null, 2));
    }
    if (mtime) fs.utimesSync(file, mtime, mtime);
    return file;
  }

  describe('_antigravityResolve', () => {
    it('finds the newest chat under the hash directory for an unnamed project, JSON or JSONL', () => {
      const older = writeGeminiChat(hashOf(projectPath), 'session-2026-12-20T00-00-aaaaaaaa.json', { mtime: new Date('2026-12-20T00:10:00Z') });
      const newer = writeGeminiChat(hashOf(projectPath), 'session-2026-12-20T01-00-bbbbbbbb.jsonl', { jsonl: true, mtime: new Date('2026-12-20T01:10:00Z') });
      assert.equal(transcript._antigravityResolve(projectPath, {}), newer);
      assert.notEqual(older, newer);
    });

    it('prefers the friendly-name directory projects.json maps the path to', () => {
      fs.mkdirSync(geminiHome, { recursive: true });
      fs.writeFileSync(path.join(geminiHome, 'projects.json'), JSON.stringify({ projects: { [projectPath]: 'friendly' } }));
      const named = writeGeminiChat('friendly', 'session-2026-12-20T02-00-cccccccc.json', { mtime: new Date('2026-12-20T02:00:00Z') });
      writeGeminiChat(hashOf(projectPath), 'session-2026-12-20T01-00-dddddddd.json', { mtime: new Date('2026-12-20T01:00:00Z') });
      assert.equal(transcript._antigravityResolve(projectPath, {}), named);
    });

    it('is gated on the recorded projectHash: a chat filed under the right name but started elsewhere is skipped', () => {
      fs.mkdirSync(geminiHome, { recursive: true });
      fs.writeFileSync(path.join(geminiHome, 'projects.json'), JSON.stringify({ projects: { [projectPath]: 'reused-name' } }));
      writeGeminiChat('reused-name', 'session-2026-12-20T03-00-eeeeeeee.json', { projectHash: hashOf('/somewhere/else'), mtime: new Date('2026-12-20T03:00:00Z') });
      const ours = writeGeminiChat('reused-name', 'session-2026-12-20T02-00-ffffffff.json', { mtime: new Date('2026-12-20T02:00:00Z') });
      assert.equal(transcript._antigravityResolve(projectPath, {}), ours);
    });

    it('ignores a chat last written before the session window opened', () => {
      writeGeminiChat(hashOf(projectPath), 'session-2026-12-01T00-00-99999999.json', { mtime: new Date('2026-12-01T00:00:00Z') });
      assert.equal(transcript._antigravityResolve(projectPath, { startedAt: '2026-12-20 00:00:00' }), null);
      assert.equal(transcript._antigravityResolve(projectPath, {}) !== null, true, 'with no window the same chat resolves');
    });

    it('returns null with no Gemini home at all, and through resolve() for the antigravity harness', () => {
      assert.equal(transcript._antigravityResolve(projectPath, {}), null);
      assert.equal(transcript.resolve('antigravity', projectPath, {}), null);
    });
  });

  describe('_aiderResolve', () => {
    it('resolves the repository-root chat log when it exists and was written in the session window', () => {
      const file = path.join(projectPath, transcript.AIDER_HISTORY_FILENAME);
      fs.writeFileSync(file, '# aider chat started at 2026-12-20 10:00:00\n');
      assert.equal(transcript._aiderResolve(projectPath, {}), file);
      assert.equal(transcript.resolve('aider', projectPath, { startedAt: '2026-12-20 09:00:00' }), file);
    });

    it('returns null when the log is absent or untouched since before the session', () => {
      assert.equal(transcript._aiderResolve(projectPath, {}), null);
      const file = path.join(projectPath, transcript.AIDER_HISTORY_FILENAME);
      fs.writeFileSync(file, '# aider chat started at 2026-11-01 10:00:00\n');
      const old = new Date('2026-11-01T10:00:00Z');
      fs.utimesSync(file, old, old);
      assert.equal(transcript._aiderResolve(projectPath, { startedAt: '2026-12-20 09:00:00' }), null);
    });

    it('is no longer a stub: an aider session with no log reads as "no matching transcript", not "not supported"', async () => {
      const r = await transcript.snapshot({ name: 'proj', path: projectPath }, { engineId: 'aider' }, 7);
      assert.equal(r.captured, false);
      assert.match(r.reason, /no matching transcript found/);
      const agy = await transcript.snapshot({ name: 'proj', path: projectPath }, { engineId: 'antigravity' }, 8);
      assert.match(agy.reason, /no matching transcript found/);
      const remote = await transcript.snapshot({ name: 'proj', path: projectPath }, { engineId: 'openclaw:x' }, 9);
      assert.match(remote.reason, /does not support transcript capture yet/);
    });

    it('captures an Antigravity chat with the meta contract every harness shares', async () => {
      writeGeminiChat(hashOf(projectPath), 'session-2026-12-20T00-00-abcdef12.json', {
        messages: [{ type: 'user', content: [{ text: 'hello' }], timestamp: '2026-12-20T00:00:01.000Z' }]
      });
      const r = await transcript.snapshot({ name: 'proj', path: projectPath }, { engineId: 'antigravity' }, 11);
      assert.equal(r.captured, true);
      const meta = continuity.readTranscriptMeta(projectPath, 11);
      assert.equal(meta.harness, 'antigravity');
      assert.equal(meta.claudeSessionId, 'session-2026-12-20T00-00-abcdef12', 'the stem, whatever the extension');
      const read = await transcript.readMessages('antigravity', path.join(continuity.sessionDir(projectPath, 11), continuity.TRANSCRIPT_FILENAME));
      assert.deepEqual(read.messages.map((m) => [m.role, m.text]), [['user', 'hello']]);
    });
  });

  describe('readMessages', () => {
    it('reads Claude JSONL through the same extractor continuity uses', async () => {
      const file = path.join(tmp, 'claude.jsonl');
      fs.writeFileSync(file, [
        JSON.stringify({ type: 'summary', summary: 'not a message' }),
        claudeLine('user', 'please lease the port', '2026-12-20T00:00:00.000Z'),
        claudeLine('assistant', [{ type: 'text', text: 'leased 3200' }, { type: 'tool_use', name: 'Bash', input: { command: 'curl' } }], '2026-12-20T00:00:05.000Z')
      ].join('\n') + '\n');
      const r = await transcript.readMessages('claude', file);
      assert.equal(r.supported, true);
      assert.deepEqual(r.messages.map((m) => [m.role, m.lineNo, m.timestamp]), [['user', 2, '2026-12-20T00:00:00.000Z'], ['assistant', 3, '2026-12-20T00:00:05.000Z']]);
      assert.match(r.messages[1].text, /leased 3200/);
      assert.match(r.messages[1].text, /Bash/);
    });

    it('reads Codex rollouts: message items only, developer as system', async () => {
      const file = path.join(tmp, 'codex.jsonl');
      fs.writeFileSync(file, [
        JSON.stringify({ type: 'session_meta', payload: { id: 'x', cwd: projectPath } }),
        JSON.stringify({ timestamp: '2026-12-20T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'instructions' }] } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', summary: [] } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'rebase it' }] } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'shell' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'rebased' }] } })
      ].join('\n') + '\n');
      const r = await transcript.readMessages('codex', file);
      assert.deepEqual(r.messages.map((m) => [m.role, m.text, m.lineNo]), [['system', 'instructions', 2], ['user', 'rebase it', 4], ['assistant', 'rebased', 6]]);
      assert.equal(r.messages[0].timestamp, '2026-12-20T00:00:01.000Z');
    });

    it('reads Grok chat_history records', async () => {
      const file = path.join(tmp, 'grok.jsonl');
      fs.writeFileSync(file, [
        JSON.stringify({ type: 'system', content: 'You are Grok' }),
        JSON.stringify({ type: 'user', content: 'list files', synthetic_reason: 'system_reminder' }),
        JSON.stringify({ type: 'assistant', content: [{ type: 'text', text: 'two files' }] }),
        JSON.stringify({ type: 'tool_result', content: 'ignored shape' })
      ].join('\n') + '\n');
      const r = await transcript.readMessages('grok', file);
      assert.deepEqual(r.messages.map((m) => [m.role, m.text]), [['system', 'You are Grok'], ['user', 'list files'], ['assistant', 'two files']]);
    });

    it('reads an Antigravity chat as a JSON document and as JSONL, skipping bookkeeping and empty records', async () => {
      const messages = [
        { type: 'info', content: 'Update successful', timestamp: '2026-12-20T00:00:00.000Z' },
        { type: 'user', content: [{ text: 'auth' }], timestamp: '2026-12-20T00:00:01.000Z' },
        { type: 'gemini', content: '', thoughts: [] },
        { type: 'thought', content: 'hmm' },
        { type: 'gemini', content: 'Signed in.', timestamp: '2026-12-20T00:00:02.000Z' }
      ];
      const doc = writeGeminiChat(hashOf(projectPath), 'session-2026-12-20T00-00-11111111.json', { messages });
      const jsonl = writeGeminiChat(hashOf(projectPath), 'session-2026-12-20T00-00-22222222.jsonl', { messages, jsonl: true });
      const expected = [['system', 'Update successful'], ['user', 'auth'], ['assistant', 'Signed in.']];
      const a = await transcript.readMessages('antigravity', doc);
      const b = await transcript.readMessages('antigravity', jsonl);
      assert.deepEqual(a.messages.map((m) => [m.role, m.text]), expected);
      assert.deepEqual(b.messages.map((m) => [m.role, m.text]), expected);
      assert.deepEqual(a.messages.map((m) => m.lineNo), [1, 2, 5], 'document: array index');
      assert.deepEqual(b.messages.map((m) => m.lineNo), [2, 3, 6], 'jsonl: file line, after the header');
      assert.equal(b.messages[1].timestamp, '2026-12-20T00:00:01.000Z');
    });

    it('reads an Aider markdown log as turns: run headers, #### user lines, > notices, assistant prose', async () => {
      const file = path.join(tmp, '.aider.chat.history.md');
      fs.writeFileSync(file, [
        '', '# aider chat started at 2026-05-18 20:26:42', '',
        '> Aider v0.86.2  ', '> Model: openai/qwen with diff edit format  ', '',
        '#### create hello.py that prints "hi"  ', '#### and make it executable',
        'I will create the file.', '', '```python', 'print("hi")', '```', '',
        '> Applied edit to hello.py  ', '',
        '# aider chat started at 2026-05-18 20:40:32', '',
        '#### thanks'
      ].join('\n') + '\n');
      const r = await transcript.readMessages('aider', file);
      assert.deepEqual(r.messages.map((m) => [m.role, m.lineNo]), [
        ['system', 2], ['tool', 4], ['user', 7], ['assistant', 9], ['tool', 15], ['system', 17], ['user', 19]
      ]);
      assert.equal(r.messages[2].text, 'create hello.py that prints "hi"\nand make it executable', 'consecutive user lines are one turn, trailing spaces dropped');
      assert.match(r.messages[3].text, /print\("hi"\)/);
      assert.equal(r.messages[0].timestamp, new Date('2026-05-18 20:26:42').toISOString(), 'the run header stamps its turns');
      assert.equal(r.messages[6].timestamp, new Date('2026-05-18 20:40:32').toISOString());
    });

    it('stops at maxMessages and says so', async () => {
      transcript._internal.maxMessages = 2;
      const file = path.join(tmp, 'many.jsonl');
      fs.writeFileSync(file, [1, 2, 3, 4].map((n) => claudeLine('user', `message ${n}`)).join('\n') + '\n');
      const r = await transcript.readMessages('claude', file);
      assert.equal(r.messages.length, 2);
      assert.equal(r.truncated, true);
    });

    it('is honest about what it cannot read: an unsupported harness, and a missing file', async () => {
      assert.deepEqual(await transcript.readMessages('openclaw', path.join(tmp, 'x')), { supported: false, messages: [], truncated: false });
      assert.deepEqual(await transcript.readMessages('unknown', path.join(tmp, 'x')), { supported: false, messages: [], truncated: false });
      assert.deepEqual(await transcript.readMessages('claude', path.join(tmp, 'absent.jsonl')), { supported: true, messages: [], truncated: false });
      assert.deepEqual(await transcript.readMessages('aider', path.join(tmp, 'absent.md')), { supported: true, messages: [], truncated: false });
    });
  });
});

describe('history index and search — lib/history-search (#3700)', () => {
  let tmp;
  let db;
  let project;
  let other;
  let sid;
  let otherSid;
  let oldRule;
  let newRule;
  let learningId;

  before(async () => {
    ({ tmp, db } = freshStore());
    project = store.projects.create({ name: 'history-main', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-main-')), engine: 'claude' });
    other = store.projects.create({ name: 'history-other', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-other-')), engine: 'claude' });
    sid = newSession(db, project.id);
    otherSid = newSession(db, other.id);

    addEvent(db, { projectId: project.id, sessionId: sid, seq: 1, content: 'we decided to lease the port through PortHub before binding, see #4036', createdAt: '2026-12-20 10:00:00' });
    addEvent(db, { projectId: project.id, sessionId: sid, seq: 2, role: 'assistant', content: `leased port 3200; the key ${AWS_KEY} must never appear`, createdAt: '2026-12-20 10:01:00' });
    addEvent(db, { projectId: project.id, sessionId: sid, seq: 3, role: 'assistant', content: 'PortHub PortHub PortHub: the registry is the only port authority', createdAt: '2026-12-20 10:02:00' });
    addEvent(db, { projectId: other.id, sessionId: otherSid, seq: 1, content: 'the other project also talks about PortHub and port leases', createdAt: '2026-12-20 10:00:00' });

    db.prepare('INSERT INTO learnings (project_id, content, tier, source_session, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(project.id, 'a PortHub lease precedes every bind; a conflict answers 409', 'provisional', sid, '2026-12-21 09:00:00');
    learningId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);

    db.prepare('INSERT INTO session_rules (project_id, content, status, created_at) VALUES (?, ?, ?, ?)').run(project.id, 'old rule: ports are first come first served', 'active', '2026-12-01 00:00:00');
    oldRule = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    db.prepare('INSERT INTO session_rules (project_id, content, status, replaces_rule_id, source_learning_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(project.id, 'new rule: every port goes through PortHub, derived from the lease learning', 'active', oldRule, learningId, '2026-12-22 00:00:00');
    newRule = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    db.prepare("UPDATE session_rules SET superseded_by = ?, status = 'retired' WHERE id = ?").run(newRule, oldRule);
    db.prepare('INSERT INTO session_rules (project_id, content, status, created_at) VALUES (NULL, ?, ?, ?)').run('global rule: never push with --no-verify', 'active', '2026-12-02 00:00:00');
    db.prepare('INSERT INTO session_rules (project_id, content, status, created_at) VALUES (?, ?, ?, ?)').run(project.id, 'rejected rule: skip the gates on Fridays', 'rejected', '2026-12-03 00:00:00');

    writeCapture(project.path, sid, 'claude', [
      claudeLine('user', 'please rebase the leases panel PR #4047 onto main', '2026-12-20T00:00:00.000Z'),
      claudeLine('assistant', [{ type: 'text', text: 'rebased onto main; gates green' }], '2026-12-20T00:05:00.000Z')
    ].join('\n') + '\n');
    writeCapture(project.path, 'aider-session', 'aider', '# aider chat started at 2026-12-19 10:00:00\n\n#### add a porthub client\n\nAdded porthub.py with a lease() helper.\n');

    const now = '2026-12-23T00:00:00.000Z';
    const mkHandoff = (publicationId, nextAction, currentState) => handoffPublication.buildHandoffDocument({
      publicationId, projectId: project.id, sessionId: sid, wrapRunId: `wrap-${publicationId}`, engineId: 'claude',
      kind: 'final', stagedAt: now, worktree: { path: project.path, toplevel: project.path, headSha: 'a'.repeat(40) },
      rules: [], wrapOutcome: 'complete', missingEvidence: [], nextAction,
      resume: { currentState, nextAction, freshness: { sha: 'a'.repeat(40), branch: 'main', writtenAt: now, tier: 'hot' } }
    });
    const first = mkHandoff('pub-first', 'withdraw the oldest port rule', 'PortHub lease flow half built');
    const second = mkHandoff('pub-second', 'wire the lease panel to the registry', 'PortHub lease flow built; panel next');
    const dir = handoffLockfile.handoffDir(project);
    fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
    fs.writeFileSync(handoffLockfile.historyPath(project, 'pub-first'), handoffPublication.serializeDocument(first));
    fs.writeFileSync(handoffLockfile.currentPath(project), handoffPublication.serializeDocument(second));
    const insertPub = db.prepare(`INSERT INTO handoff_publications (publication_id, seq, project_id, session_id, wrap_run_id, kind, state, file_digest, staged_at, published_at, superseded_by)
      VALUES (?, ?, ?, ?, ?, 'final', ?, 'd', ?, ?, ?)`);
    insertPub.run('pub-first', 1, project.id, sid, 'wrap-pub-first', 'superseded', now, now, 'pub-second');
    insertPub.run('pub-second', 2, project.id, sid, 'wrap-pub-second', 'published', now, now, null);
  });

  after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(project.path, { recursive: true, force: true });
    fs.rmSync(other.path, { recursive: true, force: true });
  });

  const search = (opts) => historySearch.search(db, { projectIds: [project.id], ...opts });

  it('indexes every source once, and a second pass with nothing changed writes nothing', async () => {
    const first = await historySearch.indexProject(db, project);
    // Transcripts: two Claude messages, and the Aider log's run header, user turn and assistant turn.
    assert.deepEqual(first, { conversation: 3, transcript: 5, handoff: 2, rule: 4, learning: 1, total: 15 });
    const second = await historySearch.indexProject(db, project);
    assert.equal(second.total, 0, JSON.stringify(second));
    assert.equal(db.prepare('SELECT count(*) AS n FROM history_docs WHERE project_id = ?').get(project.id).n, 15);
  });

  it('ranks with bm25: the record that is about the term outranks a passing mention', () => {
    const r = search({ query: 'PortHub' });
    assert.equal(r.abstained, null);
    assert.ok(r.total >= 4, `total ${r.total}`);
    assert.equal(r.results[0].ref, 'event:3', `the thrice-mentioning event first, got ${r.results.map((x) => x.ref).join(',')}`);
    for (let i = 1; i < r.results.length; i++) assert.ok(r.results[i].rank >= r.results[i - 1].rank, 'ordered best (most negative bm25) first');
    assert.match(r.results[0].snippet, /\[PortHub\]/, 'snippet marks the match');
    // One lexical ranker, counted once: a hit's score is its own bm25, here
    // even for the learning and the rule derived from it, which are each
    // other's neighbours and both match (SGM catch d): neither is among the
    // three seeds. What a seed adds is pinned in test/recall-history.test.js.
    for (const x of r.results) { assert.equal(x.hop, 0); assert.equal(x.via, null); assert.equal(x.score, -x.rank, `${x.ref} scored by bm25 alone`); }
    assert.ok(r.results.some((x) => x.ref === `learning:${learningId}`) && r.results.some((x) => x.ref === `rule:${newRule}`), 'both linked hits are present, unboosted');
  });

  it('terms are quoted and OR-joined into one bm25 ranking: the record matching every term ranks first, one matching a single term still appears; a trailing * matches by prefix (SGM catch d)', () => {
    const r = search({ query: 'lease precedes' });
    assert.equal(r.results[0].ref, `learning:${learningId}`, 'both words: first');
    assert.ok(r.total >= 2 && r.results.slice(1).every((x) => x.ref !== `learning:${learningId}`), 'the single-word matches follow');
    assert.ok(search({ query: 'leas*' }).total >= 3);
    assert.equal(historySearch._matchExpression('rebase "PR" #4047 leas*'), '"rebase" OR "PR" OR "4047" OR "leas"*');
    assert.equal(historySearch._matchExpression('say "hi" there'), '"say" OR "hi"', 'user quotes never reach FTS5 unescaped, and a word that only joins is left out');
    assert.equal(historySearch._matchExpression('   '), null);
  });

  it('redacts secrets at rest and in the snippet: the value is unsearchable and never shown', () => {
    const raw = search({ query: AWS_KEY });
    assert.equal(raw.abstained && raw.abstained.reason, 'no-match');
    const hit = search({ query: 'leased port' }).results.find((x) => x.ref === 'event:2');
    assert.ok(hit, 'the event is indexed');
    assert.equal(hit.redacted, true);
    assert.match(hit.snippet, /\[redacted:aws-access-key\]/);
    assert.ok(!hit.snippet.includes(AWS_KEY));
    const stored = db.prepare("SELECT body FROM history_docs WHERE project_id = ? AND ref = 'event:2'").get(project.id).body;
    assert.ok(!stored.includes(AWS_KEY), 'the index never holds the value');
  });

  it('hides superseded and retired entries by default and shows them flagged with --include-superseded', () => {
    // The only records with these words are the superseded rule and the
    // superseded handoff (`pub-first`): hidden, the query has no answer.
    assert.equal(search({ query: 'first come' }).abstained.reason, 'no-match');
    assert.equal(search({ query: 'Fridays' }).abstained.reason, 'no-match', 'a rejected rule is retired');
    const shown = search({ query: 'first come', includeSuperseded: true });
    const old = shown.results.find((x) => x.ref === `rule:${oldRule}`);
    assert.ok(old, 'shown on request');
    assert.ok(shown.results.indexOf(old) >= shown.results.filter((x) => x.state === 'current').length, 'and after every current match');
    assert.equal(old.state, historySearch.STATES.SUPERSEDED);
    assert.equal(old.supersededBy, `rule:${newRule}`);
    assert.deepEqual(old.links.outbound.filter((l) => l.rel === 'superseded_by'), [{ rel: 'superseded_by', kind: 'rule', ref: String(newRule) }]);
    assert.deepEqual(old.links.inbound.filter((l) => l.rel === 'supersedes'), [{ rel: 'supersedes', kind: 'rule', ref: `rule:${newRule}` }]);
    assert.equal(search({ query: 'Fridays', includeSuperseded: true }).results[0].state, historySearch.STATES.RETIRED);
  });

  it('records the typed lineage: supersedes, derived_from, recorded_in, mentions', () => {
    const rule = search({ query: 'derived lease learning' }).results.find((x) => x.ref === `rule:${newRule}`);
    assert.ok(rule, 'the new rule is current and found');
    assert.deepEqual(rule.links.outbound.sort((a, b) => a.rel.localeCompare(b.rel)), [
      { rel: 'derived_from', kind: 'learning', ref: String(learningId) },
      { rel: 'supersedes', kind: 'rule', ref: String(oldRule) }
    ]);
    const learning = search({ query: 'conflict answers' }).results[0];
    assert.equal(learning.ref, `learning:${learningId}`);
    assert.deepEqual(learning.links.outbound, [{ rel: 'recorded_in', kind: 'session', ref: String(sid) }]);
    assert.deepEqual(learning.links.inbound, [{ rel: 'derived_from', kind: 'rule', ref: `rule:${newRule}` }]);
    const event = search({ query: 'binding' }).results.find((x) => x.ref === 'event:1');
    assert.deepEqual(event.links.outbound.filter((l) => l.rel === 'mentions'), [{ rel: 'mentions', kind: 'issue', ref: '4036' }]);
  });

  it('indexes handoff decisions with their publication lineage', () => {
    const current = search({ query: 'lease panel registry' });
    assert.equal(current.results[0].ref, 'handoff:pub-second', 'all three words: first');
    assert.equal(current.results[0].state, 'current');
    assert.match(current.results[0].snippet, /Next action/);
    assert.equal(search({ query: 'withdraw oldest' }).abstained.reason, 'no-match', 'the superseded handoff is hidden');
    const old = search({ query: 'withdraw oldest', includeSuperseded: true }).results[0];
    assert.equal(old.ref, 'handoff:pub-first');
    assert.equal(old.state, 'superseded');
    assert.equal(old.supersededBy, 'handoff:pub-second');
    assert.deepEqual(old.links.outbound.filter((l) => l.rel === 'superseded_by'), [{ rel: 'superseded_by', kind: 'handoff', ref: 'pub-second' }]);
  });

  it('indexes transcripts of every harness through the adapter, with the global rules alongside the project\'s', () => {
    const claude = search({ query: 'rebase leases panel' });
    assert.deepEqual([claude.results[0].kind, claude.results[0].ref, claude.results[0].createdAt], ['transcript', `session:${sid}:1`, '2026-12-20T00:00:00.000Z']);
    assert.equal(claude.results[0].sessionId, sid);
    const aider = search({ query: 'helper' }).results.find((x) => x.ref === 'session:aider-session:3');
    assert.ok(aider, 'run header, user turn, then the assistant turn');
    assert.equal(aider.sessionId, null, 'a non-numeric sid belongs to no store session');
    assert.equal(search({ query: 'no-verify' }).results[0].title.includes('global'), true);
  });

  it('abstains, naming the entity, when the query names one the index never recorded', () => {
    const r = search({ query: 'what happened with #99999' });
    assert.equal(r.abstained.reason, historySearch.ABSTENTIONS.ABSENT_ENTITY);
    assert.deepEqual(r.abstained.entities, [{ kind: 'issue', ref: '99999' }]);
    assert.deepEqual(r.results, []);
    assert.equal(search({ query: 'rule 424242' }).abstained.reason, 'absent-entity');
    assert.equal(search({ query: 'session 999' }).abstained.reason, 'absent-entity');
    assert.equal(search({ query: 'learning 777' }).abstained.reason, 'absent-entity');
  });

  it('answers for an entity the index knows, by mention, by identity or by session membership', () => {
    assert.deepEqual(search({ query: '#4036' }).results.map((x) => x.ref), ['event:1']);
    assert.ok(search({ query: 'PR #4047' }).results.length === 1, 'a PR number recorded as an issue mention still counts');
    assert.ok(search({ query: `rule ${newRule} PortHub` }).results.length >= 1);
    assert.ok(search({ query: `session ${sid} port` }).results.length >= 1);
    assert.ok(search({ query: `learning ${learningId} lease` }).results.length >= 1);
  });

  it('abstains on an empty query, an empty scope, an unindexed project, and no match — each named', () => {
    const A = historySearch.ABSTENTIONS;
    assert.equal(search({ query: '   ' }).abstained.reason, A.EMPTY_QUERY);
    assert.equal(search({ query: '"" #' }).abstained.reason, A.EMPTY_QUERY, 'punctuation alone indexes to nothing');
    assert.equal(historySearch.search(db, { query: 'port', projectIds: [] }).abstained.reason, A.NO_SCOPE);
    assert.equal(historySearch.search(db, { query: 'port', projectIds: [other.id] }).abstained.reason, A.UNINDEXED);
    assert.equal(search({ query: 'kumquat' }).abstained.reason, A.NO_MATCH);
  });

  it('never crosses a project boundary: results carry only the scoped project', async () => {
    await historySearch.indexProject(db, other);
    const mine = search({ query: 'PortHub' });
    assert.ok(mine.results.length > 0);
    assert.ok(mine.results.every((x) => x.projectId === project.id));
    const theirs = historySearch.search(db, { query: 'PortHub', projectIds: [other.id] });
    assert.deepEqual(theirs.results.map((x) => x.ref), ['event:4']);
    assert.ok(theirs.results.every((x) => x.projectId === other.id));
  });

  it('filters by --since and pages by --limit, reporting the total honestly', () => {
    assert.equal(search({ query: 'rebase', since: '2026-12-21T00:00:00Z' }).abstained.reason, 'no-match');
    assert.equal(search({ query: 'rebase', since: '2026-12-19T00:00:00Z' }).results.length, 2, 'both Claude messages (porter: rebase/rebased) are stamped 2026-12-20');
    assert.ok(search({ query: 'first come', since: '2026-12-01', includeSuperseded: true }).results.some((x) => x.ref === `rule:${oldRule}`), 'a bare SQLite timestamp compares against an ISO bound');
    assert.ok(!search({ query: 'first come', since: '2026-12-02', includeSuperseded: true }).results.some((x) => x.ref === `rule:${oldRule}`), 'and is excluded by a later one');
    const paged = search({ query: 'PortHub', limit: 1 });
    assert.equal(paged.results.length, 1);
    assert.ok(paged.total > 1);
    assert.equal(search({ query: 'PortHub', limit: 10000 }).limit, historySearch.MAX_LIMIT);
    assert.equal(search({ query: 'PortHub', limit: 0 }).limit, 1);
  });

  it('lexical trap (SGM catch a): a superseded record that repeats the words three times over never outranks its replacement on a present-tense query, and is kept, flagged and demoted, under includeSuperseded', async () => {
    db.prepare('INSERT INTO session_rules (project_id, content, status, created_at) VALUES (?, ?, ?, ?)')
      .run(project.id, 'budget ceiling: the budget ceiling was 100; budget ceiling budget ceiling budget ceiling', 'active', '2026-12-05 00:00:00');
    const staleRule = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    db.prepare('INSERT INTO session_rules (project_id, content, status, replaces_rule_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(project.id, 'the budget ceiling is 250', 'active', staleRule, '2026-12-23 00:00:00');
    const freshRule = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    db.prepare("UPDATE session_rules SET superseded_by = ?, status = 'retired' WHERE id = ?").run(freshRule, staleRule);
    await historySearch.indexProject(db, project);
    const now = search({ query: 'budget ceiling' });
    assert.equal(now.results[0].ref, `rule:${freshRule}`, 'the replacement answers the present-tense query');
    assert.ok(!now.results.some((x) => x.ref === `rule:${staleRule}`), 'the stale record is not offered at all');
    const all = search({ query: 'budget ceiling', includeSuperseded: true });
    const stale = all.results.find((x) => x.ref === `rule:${staleRule}`);
    const fresh = all.results.find((x) => x.ref === `rule:${freshRule}`);
    assert.ok(stale && fresh, 'both shown on request');
    assert.ok(stale.rank < fresh.rank, `raw bm25 does prefer the stale record (${stale.rank} vs ${fresh.rank}): the trap is real`);
    assert.ok(all.results.indexOf(stale) > all.results.indexOf(fresh), 'and lineage, not word count, orders them');
    assert.equal(stale.state, 'superseded');
    assert.equal(stale.supersededBy, `rule:${freshRule}`);
    assert.ok(all.results.indexOf(stale) >= all.results.filter((x) => x.state === 'current').length, 'after every current record');
    // The lineage pair is never a hop: a query only the replacement matches
    // does not pull the stale record in through `supersedes`.
    const only = search({ query: '250', includeSuperseded: true });
    assert.equal(only.results[0].ref, `rule:${freshRule}`);
    assert.ok(!only.results.some((x) => x.ref === `rule:${staleRule}`), 'supersedes is shown as a link, not followed as a hop');
  });

  it('zero-overlap 1-hop promotion (SGM catch b, #132/#144): a record linked to the top hit enters the list at hopSeedWeight × the seed score with no word in common, marked with the seed it came through', async () => {
    assert.deepEqual([historySearch._internal.hopSeedWeight, historySearch._internal.hopSeeds, historySearch._internal.hopLinksPerSeed], [0.5, 3, 2], 'the parent weight is pinned');
    db.prepare('INSERT INTO learnings (project_id, content, tier, source_session, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(project.id, 'tool-cobbleset handles the seams; nothing else was needed', 'provisional', sid, '2026-12-21 12:00:00');
    const cobbleset = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    addEvent(db, { projectId: project.id, sessionId: sid, seq: 9, content: `Project Ouzel chose its path, see learning ${cobbleset}`, createdAt: '2026-12-21 12:30:00' });
    const eventRef = `event:${db.prepare('SELECT max(id) AS id FROM conversation_events WHERE project_id = ?').get(project.id).id}`;
    await historySearch.indexProject(db, project);
    const r = search({ query: 'Project Ouzel', limit: 3 });
    assert.equal(r.results[0].ref, eventRef, 'the seed matches both words');
    const hop = r.results.find((x) => x.ref === `learning:${cobbleset}`);
    assert.ok(hop, `the zero-overlap neighbour is in the top-k: ${r.results.map((x) => x.ref).join(',')}`);
    assert.equal(hop.hop, 1);
    assert.deepEqual(hop.via, { kind: 'conversation', ref: eventRef, rel: 'mentions' });
    assert.equal(hop.rank, null, 'no lexical score of its own');
    assert.equal(hop.score, 0.5 * r.results[0].score, 'exactly half the seed, deterministic');
    assert.match(hop.snippet, /^tool-cobbleset handles/, 'a snippet cut from the body, since FTS5 has none for it');
    assert.ok(!historySearch.search(db, { query: 'Project Ouzel', projectIds: [other.id] }).results.some((x) => x.ref === `learning:${cobbleset}`), 'promotion never leaves the scoped project');
    assert.equal(r.total, search({ query: 'Project Ouzel', limit: 200 }).results.length, 'total counts the promoted record once');
  });

  it('entity gate (SGM catch c): word-bounded, case-blind, project-scoped, and absent-attribute told apart from absent-entity', async () => {
    assert.deepEqual(historySearch._mentionedEntities('rule 4930, #40360 and pr 4047 with Session 12').map((e) => [e.kind, e.ref]),
      [['pr', '4047'], ['issue', '40360'], ['rule', '4930'], ['session', '12']], 'rule 4930 is not rule 493; #40360 is not #4036; lowercase pr and capitalised Session read as the others do');
    assert.equal(search({ query: `rule ${newRule}0` }).abstained.reason, 'absent-entity', 'a longer number is not the known rule');
    assert.equal(search({ query: '#40360' }).abstained.reason, 'absent-entity');
    assert.equal(search({ query: `RULE ${newRule}` }).abstained, null, 'case does not change the entity');
    assert.equal(search({ query: 'issue #4036 PortHub' }).abstained, null, 'nor does a word before the #');
    // Scope: an entity recorded only in another project is absent here, with
    // no hint that it exists elsewhere.
    addEvent(db, { projectId: other.id, sessionId: otherSid, seq: 9, content: 'the other project filed #777 for its own reasons', createdAt: '2026-12-21 13:00:00' });
    await historySearch.indexProject(db, other);
    const leak = search({ query: '#777' });
    assert.equal(leak.abstained.reason, 'absent-entity');
    assert.deepEqual(leak.abstained.entities, [{ kind: 'issue', ref: '777' }]);
    assert.ok(!/other|elsewhere|777 .*project/.test(leak.abstained.detail.replace('issue 777', '')), 'the detail names the entity and nothing about where it lives');
    assert.equal(historySearch.search(db, { query: '#777', projectIds: [other.id] }).results.length, 1, 'the owning project sees it');
    // Attribute: the entity is known, the words asked about it are recorded nowhere.
    const attr = search({ query: `rule ${newRule} kumquat marmalade` });
    assert.equal(attr.abstained.reason, historySearch.ABSTENTIONS.ABSENT_ATTRIBUTE);
    assert.deepEqual(attr.abstained.entities, [{ kind: 'rule', ref: String(newRule) }]);
    assert.deepEqual(attr.abstained.terms, ['kumquat', 'marmalade']);
    assert.match(attr.abstained.detail, /knows rule \d+, but no record in scope says "kumquat" or "marmalade"/);
    assert.equal(historySearch._stripEntities(`rule ${newRule} kumquat #4036 marmalade`).trim().replace(/\s+/g, ' '), 'kumquat marmalade');
    assert.equal(search({ query: '#4036 PortHub' }).abstained, null, 'an attribute that is recorded answers');
    assert.equal(search({ query: 'kumquat' }).abstained.reason, 'no-match', 'with no entity named, nothing found is a plain no-match');
  });

  it('re-indexes a changed capture from scratch and drops soft-deleted events', async () => {
    writeCapture(project.path, sid, 'claude', claudeLine('user', 'a fresh capture about quotas') + '\n', { capturedAt: '2026-12-24T00:00:00.000Z' });
    db.prepare("UPDATE conversation_events SET deleted_at = datetime('now') WHERE project_id = ? AND seq = 3").run(project.id);
    const counts = await historySearch.indexProject(db, project);
    assert.equal(counts.transcript, 1);
    assert.ok(search({ query: 'rebase leases panel' }).results.every((x) => !x.ref.startsWith(`session:${sid}:`)), 'the old messages are gone');
    assert.deepEqual(search({ query: 'quotas' }).results.map((x) => x.ref), [`session:${sid}:1`]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM history_docs WHERE project_id = ? AND ref = 'event:3'").get(project.id).n, 0);
  });

  it('refuses a project record without a numeric id', async () => {
    await assert.rejects(() => historySearch.indexProject(db, { name: 'no-id' }), TypeError);
  });

  it('every indexed kind is one the module declares, and the schema is created once per handle', () => {
    const kinds = db.prepare('SELECT DISTINCT kind FROM history_docs WHERE project_id = ?').all(project.id).map((r) => r.kind).sort();
    assert.deepEqual(kinds, [...historySearch.KINDS].sort());
    assert.doesNotThrow(() => historySearch.ensureSchema(db));
    assert.doesNotThrow(() => historySearch.ensureSchema(db));
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'history_%'").get().n >= 4, true);
  });

  it('extracts typed entity mentions from text, de-duplicated, with a PR number read as a PR', () => {
    assert.deepEqual(historySearch._mentionedEntities('see #4036 and #4036, PR #4047, pull/4100, rule 493, Rule #494, session 1924, learning 12, v6.8.24 and tag#9'), [
      { rel: 'mentions', kind: 'pr', ref: '4047' },
      { rel: 'mentions', kind: 'pr', ref: '4100' },
      { rel: 'mentions', kind: 'issue', ref: '4036' },
      { rel: 'mentions', kind: 'issue', ref: '4047' },
      // `Rule #494` is a rule mention and, by its `#`, an issue-style one too:
      // both are recorded, so a later `#494` query finds it either way.
      { rel: 'mentions', kind: 'issue', ref: '494' },
      { rel: 'mentions', kind: 'rule', ref: '493' },
      { rel: 'mentions', kind: 'rule', ref: '494' },
      { rel: 'mentions', kind: 'session', ref: '1924' },
      { rel: 'mentions', kind: 'learning', ref: '12' }
    ]);
    assert.deepEqual(historySearch._mentionedEntities('no entities here'), []);
  });

  it('clips an oversized body at maxBodyChars and says how much was left out', async () => {
    const was = historySearch._internal.maxBodyChars;
    historySearch._internal.maxBodyChars = 40;
    try {
      const sessionId = newSession(db, project.id);
      addEvent(db, { projectId: project.id, sessionId, seq: 1, content: `${'x'.repeat(60)} zebra` });
      await historySearch.indexProject(db, project);
      const body = db.prepare("SELECT body FROM history_docs WHERE project_id = ? AND session_id = ? AND kind = 'conversation'").get(project.id, sessionId).body;
      assert.match(body, /^x{40}\n\[… 26 more characters not indexed\]$/);
      assert.equal(search({ query: 'zebra' }).abstained.reason, historySearch.ABSTENTIONS.NO_MATCH, 'what was clipped is not searchable');
    } finally {
      historySearch._internal.maxBodyChars = was;
    }
  });
});

describe('history scope — authorizeScope (#3700)', () => {
  const caller = { projectId: 10, groupIds: ['g-1'] };
  const none = () => [];
  const noFleet = () => ({ fleetCoordinator: false, failedPredicate: { code: 'NOT_FLEET_COORDINATOR' } });

  it('always admits the caller\'s own project', () => {
    assert.deepEqual(historySearch.authorizeScope({ caller, target: { id: 10, name: 'me' }, groupsOf: none, fleetAuthority: noFleet }), { ok: true, via: 'own', reason: null });
  });

  it('admits a project that shares a group with the caller', () => {
    const r = historySearch.authorizeScope({ caller, target: { id: 11, name: 'sibling' }, groupsOf: () => [{ id: 'g-9' }, { id: 'g-1' }], fleetAuthority: noFleet });
    assert.deepEqual(r, { ok: true, via: 'shared-group', reason: null });
  });

  it('admits a project inside the caller\'s verified Fleet Coordinator namespace, and records how', () => {
    const calls = [];
    const r = historySearch.authorizeScope({
      caller, target: { id: 12, name: 'Fleet-Lane-B' }, groupsOf: none,
      fleetAuthority: (callerId, name) => { calls.push([callerId, name]); return { fleetCoordinator: true, failedPredicate: null }; }
    });
    assert.deepEqual(r, { ok: true, via: 'fleet-coordinator', reason: null });
    assert.deepEqual(calls, [[10, 'Fleet-Lane-B']]);
  });

  it('refuses an unrelated project, and an unknown one in the same words so names outside scope are not confirmed', () => {
    const unrelated = historySearch.authorizeScope({ caller, target: { id: 13, name: 'stranger' }, groupsOf: () => [{ id: 'g-2' }], fleetAuthority: noFleet });
    assert.equal(unrelated.ok, false);
    assert.equal(unrelated.reason, historySearch.SCOPE_REFUSALS.UNRELATED);
    const unknown = historySearch.authorizeScope({ caller, target: null, groupsOf: none, fleetAuthority: noFleet });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.via, null);
  });

  it('treats a lookup that throws as a refusal, never as admission', () => {
    const boom = () => { throw new Error('store down'); };
    const r = historySearch.authorizeScope({ caller, target: { id: 14, name: 'x' }, groupsOf: boom, fleetAuthority: boom });
    assert.equal(r.ok, false);
    assert.equal(historySearch.authorizeScope({ caller: null, target: { id: 1, name: 'x' }, groupsOf: none, fleetAuthority: noFleet }).ok, false);
  });
});

describe('GET /api/tc/history/search — scoped route (#3700)', () => {
  let tmp;
  let db;
  let server;
  let mine;
  let sibling;
  let stranger;
  let bound;
  let strangerBound;

  before(async () => {
    ({ tmp, db } = freshStore());
    mine = store.projects.create({ name: 'route-mine', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-route-')), engine: 'claude' });
    sibling = store.projects.create({ name: 'route-sibling', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-route-')), engine: 'claude' });
    stranger = store.projects.create({ name: 'route-stranger', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-route-')), engine: 'claude' });
    const group = store.projectGroups.create({ name: 'history-route-group' });
    store.projectGroups.addMember(group.id, mine.id);
    store.projectGroups.addMember(group.id, sibling.id);
    for (const [p, text] of [[mine, 'mine: the port lease decision, see #4036'], [sibling, 'sibling: shares the port lease group'], [stranger, 'stranger: a private port lease note']]) {
      const sessionId = newSession(db, p.id);
      addEvent(db, { projectId: p.id, sessionId, seq: 1, content: text });
    }
    db.prepare("INSERT INTO session_rules (project_id, content, status, superseded_by) VALUES (?, 'mine: an old lease rule', 'retired', 999)").run(mine.id);
    bound = bindProject(mine).headers;
    strangerBound = bindProject(stranger).headers;
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const p of [mine, sibling, stranger]) fs.rmSync(p.path, { recursive: true, force: true });
  });

  const get = (qs, headers) => sendAs(server, 'GET', `/api/tc/history/search?${qs}`, undefined, headers);

  it('answers a bound caller for its own project, indexing first', async () => {
    const r = await get('q=port%20lease', bound);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.project, { id: mine.id, name: 'route-mine' });
    assert.equal(r.data.via, 'own');
    assert.equal(r.data.abstained, null);
    assert.deepEqual(r.data.results.map((x) => [x.kind, x.projectId]), [['conversation', mine.id]]);
    assert.ok(r.data.index && typeof r.data.index.total === 'number');
  });

  it('reaches a project that shares a group with the caller, saying so', async () => {
    const r = await get('q=port%20lease&project=route-sibling', bound);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.via, 'shared-group');
    assert.deepEqual(r.data.results.map((x) => x.projectId), [sibling.id]);
  });

  it('refuses an unrelated project, and an unknown name, with one code and no results', async () => {
    const unrelated = await get('q=port%20lease&project=route-stranger', bound);
    assert.equal(unrelated.status, 403);
    assert.equal(unrelated.data.code, 'HISTORY_SCOPE_REFUSED');
    assert.equal(unrelated.data.results, undefined);
    const unknown = await get('q=port&project=no-such-project', bound);
    assert.equal(unknown.status, 403);
    assert.equal(unknown.data.code, 'HISTORY_SCOPE_REFUSED');
    // And the stranger cannot read ours either.
    const reverse = await get('q=port&project=route-mine', strangerBound);
    assert.equal(reverse.status, 403);
  });

  it('refuses a caller with no verified launch binding', async () => {
    const bare = await get('q=port', {});
    assert.equal(bare.status, 403);
    assert.equal(bare.data.code, 'HISTORY_CALLER_UNBOUND');
    const forged = await get('q=port', { 'x-tangleclaw-project-id': String(mine.id), 'x-tangleclaw-launch-id': 'forged' });
    assert.equal(forged.status, 403);
    assert.equal(forged.data.code, 'HISTORY_CALLER_UNBOUND');
  });

  it('validates limit and since', async () => {
    assert.equal((await get('q=port&limit=0', bound)).data.code, 'HISTORY_BAD_LIMIT');
    assert.equal((await get('q=port&limit=abc', bound)).data.code, 'HISTORY_BAD_LIMIT');
    assert.equal((await get('q=port&limit=201', bound)).data.code, 'HISTORY_BAD_LIMIT');
    assert.equal((await get('q=port&since=yesterday', bound)).data.code, 'HISTORY_BAD_SINCE');
    const ok = await get('q=port&limit=5&since=2020-01-01', bound);
    assert.equal(ok.status, 200);
    assert.equal(ok.data.limit, 5);
  });

  it('returns abstentions as 200 answers, and includeSuperseded=1 shows the superseded rule flagged', async () => {
    const absent = await get('q=%2399999', bound);
    assert.equal(absent.status, 200);
    assert.equal(absent.data.abstained.reason, 'absent-entity');
    const hidden = await get('q=old', bound);
    assert.equal(hidden.data.abstained.reason, 'no-match');
    const shown = await get('q=old&includeSuperseded=1', bound);
    assert.equal(shown.data.results.length, 1);
    assert.equal(shown.data.results[0].state, 'superseded');
    assert.equal(shown.data.results[0].supersededBy, 'rule:999');
  });
});

describe('tc history search — verb (#3700)', () => {
  const verb = tcVerbs.VERB_ROSTER.find((v) => v.id === 'history');
  const ctxFor = (argv, getJson, env = { TANGLECLAW_PROJECT_ID: '7' }) => ({
    env, argv,
    getJson: getJson || (async () => { throw new Error('unexpected GET'); }),
    postJson: async () => { throw new Error('history never POSTs'); }
  });

  it('is in the roster, primed for every pane, with a search subverb the primer manifest mirrors', () => {
    assert.ok(verb, 'tc history is declared');
    assert.ok(tcVerbs.verbsFor('unprimed').some((v) => v.id === 'history'), 'left out of the budget-capped primed list, like usage');
    assert.ok(tcVerbs.renderUsage().includes(verb.usage), 'tc --help lists it');
    assert.deepEqual(tcVerbs.HISTORY_SUBVERBS, ['search']);
    assert.deepEqual(operatingPrimer.IMPLEMENTATION_SUBVERBS.history, ['search']);
    const manifest = operatingPrimer.subverbsFor('history');
    assert.equal(manifest.length, 1);
    assert.equal(manifest[0].id, 'search');
    assert.match(manifest[0].purpose, /abstains/);
    assert.match(manifest[0].authority, /Fleet Coordinator/);
    const help = JSON.parse(tcVerbs.renderHelpManifest()).find((v) => v.id === 'history');
    assert.equal(help.primed, false);
    assert.equal(help.subverbs[0].id, 'search');
    const page = fs.readFileSync(path.join(__dirname, '..', 'docs', 'tc-cli-reference.md'), 'utf8');
    assert.match(page, /^\| `tc history search /m, 'the CLI reference has a row');
  });

  it('builds the request from the query words and flags', async () => {
    const seen = [];
    const ctx = ctxFor(['search', 'port', 'lease', '#4036', '--project', 'Other', '--since', '2026-12-01', '--limit', '5', '--include-superseded'],
      async (p) => { seen.push(p); return { project: { name: 'Other' }, via: 'shared-group', query: 'port lease #4036', total: 0, results: [], abstained: { reason: 'no-match', detail: 'nothing matches' } }; });
    const res = await verb.run(ctx);
    assert.equal(res.code, 0);
    assert.equal(seen.length, 1);
    const url = new URL(seen[0], 'http://x');
    assert.equal(url.pathname, '/api/tc/history/search');
    assert.equal(url.searchParams.get('q'), 'port lease #4036');
    assert.equal(url.searchParams.get('project'), 'Other');
    assert.equal(url.searchParams.get('since'), '2026-12-01');
    assert.equal(url.searchParams.get('limit'), '5');
    assert.equal(url.searchParams.get('includeSuperseded'), '1');
    assert.match(res.stdout, /No history results for "port lease #4036" in Other \(via shared-group\): nothing matches/);
  });

  it('refuses bad arguments before any request: no subverb, no query, a flag without a value, a bad since or limit', async () => {
    for (const argv of [[], ['list'], ['search'], ['search', '--project'], ['search', 'x', '--limit', 'ten'], ['search', 'x', '--limit', '0'], ['search', 'x', '--since', 'yesterday'], ['search', 'x', '--bogus']]) {
      const res = await verb.run(ctxFor(argv));
      assert.equal(res.code, 1, JSON.stringify(argv));
      assert.match(res.stderr, /tc: /);
    }
    const noProject = await verb.run(ctxFor(['search', 'x'], undefined, {}));
    assert.equal(noProject.code, 1);
    assert.match(noProject.stderr, /TANGLECLAW_PROJECT_ID/);
  });

  it('reports a refusal with its code and exits 2', async () => {
    const res = await verb.run(ctxFor(['search', 'x', '--project', 'stranger'], async () => {
      const err = new Error('403'); err.body = { code: 'HISTORY_SCOPE_REFUSED', error: 'Cannot search "stranger": unrelated.' }; throw err;
    }));
    assert.equal(res.code, 2);
    assert.match(res.stderr, /HISTORY_SCOPE_REFUSED/);
  });

  it('renders results with kind, lineage flag, redaction mark, snippet and links, and an absent-entity note', () => {
    const out = tcVerbs.renderHistorySearch({
      project: { name: 'P' }, via: 'own', query: 'port', since: null, total: 3, results: [
        { kind: 'rule', title: 'rule #1 · project · startup · retired', createdAt: '2026-12-01', state: 'superseded', supersededBy: 'rule:2', redacted: false, snippet: 'ports are [first] come', links: { outbound: [{ rel: 'superseded_by', kind: 'rule', ref: '2' }], inbound: [{ rel: 'supersedes', kind: 'rule', ref: 'rule:2' }] } },
        { kind: 'conversation', title: 'session 1 · turn 2 · assistant', createdAt: '2026-12-20', state: 'current', supersededBy: null, redacted: true, snippet: 'leased [port]\n  [redacted:aws-access-key]', links: { outbound: [], inbound: [] } },
        { kind: 'learning', title: 'learning #7 · tier provisional · seen 1×', createdAt: '2026-12-21', state: 'current', supersededBy: null, redacted: false, hop: 1, via: { kind: 'conversation', ref: 'event:9', rel: 'mentions' }, snippet: 'tool-cobbleset handles the seams', links: { outbound: [], inbound: [] } }
      ]
    });
    assert.match(out, /^3 history result\(s\) for "port" in P:/);
    assert.match(out, /\[learning\] learning #7 .*\n {6}tool-cobbleset handles the seams\n {6}via: 1 hop from conversation event:9 \(mentions\); no query word is in this record/);
    assert.match(out, /\[rule\] rule #1 .* \[superseded → rule:2\]/);
    assert.match(out, /links: superseded_by rule 2; ← supersedes by rule rule:2/);
    assert.match(out, /\[conversation\] .* \(redacted\)\n {6}leased \[port\] \[redacted:aws-access-key\]/);
    const absent = tcVerbs.renderHistorySearch({ project: { name: 'P' }, via: 'own', query: '#9', abstained: { reason: 'absent-entity', detail: 'no indexed record mentions issue 9' } });
    assert.match(absent, /No history results for "#9" in P: no indexed record mentions issue 9\./);
    assert.match(absent, /not in this project's recorded history/);
    const attr = tcVerbs.renderHistorySearch({ project: { name: 'P' }, via: 'own', query: 'rule 9 colour', abstained: { reason: 'absent-attribute', detail: 'the index knows rule 9, but no record in scope says "colour" about anything' } });
    assert.match(attr, /No history results for "rule 9 colour" in P: the index knows rule 9, but no record in scope says "colour" about anything\./);
    assert.match(attr, /what the query asks about it is not/);
  });
});
