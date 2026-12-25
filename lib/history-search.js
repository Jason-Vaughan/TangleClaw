'use strict';
/**
 * Cross-session history search (#3700 Phase 1): one FTS5 index over everything
 * a project's sessions left behind — the conversation layer's events, the
 * transcripts its wraps captured, its published handoffs, its rules and its
 * learnings — with each entry's lineage beside it, so `tc history search`
 * can answer "what did an earlier session decide about X?" from durable
 * records rather than from a model's memory.
 *
 * The module owns its tables (`history_docs`, its FTS5 shadow, `history_links`
 * and `history_index_cursors`), created on first use by {@link ensureSchema}
 * with no `_schema.js` bump, the pattern `lib/v6/a1-iso-host-sandboxing.js`
 * set. Indexing is incremental and idempotent: a source row whose fingerprint
 * has not changed is left alone, so a search can afford to index first.
 *
 * Three promises every reader relies on:
 * - **Redacted at rest.** Every body passes `secret-scan`'s redactor before it
 *   is stored, and a snippet is redacted again on the way out; the index never
 *   holds a secret value, only `[redacted:<type>]` markers.
 * - **Lineage is a fact, not a guess.** A rule, handoff or learning another
 *   record replaced is marked `superseded` (or `retired`) from the columns the
 *   source already keeps (`superseded_by`, `status`, `state`), and hidden by
 *   default; `includeSuperseded` shows it, flagged.
 * - **Absence is answered honestly.** A query that names an entity — issue
 *   `#4036`, `rule 493`, `session 1924`, `learning 12` — the index has never
 *   seen returns an abstention naming it, never a fuzzy best match.
 *
 * Scope is the caller's: {@link authorizeScope} says which projects a caller
 * may search (its own; one that shares a group with it; one inside its
 * verified Fleet Coordinator namespace) and refuses everything else. The route
 * in `lib/routes/tc.js` enforces it; this module's `search` only ever reads
 * the project ids it is handed.
 *
 * Ranking is one lexical ranker plus one graph step, never two lexical ones:
 * the query's words, without those that only join or ask, are quoted and
 * OR-joined into a single FTS5 MATCH, and bm25 scores it once. The top seeds
 * then raise their 1-hop neighbours in the lineage graph
 * ({@link _linkedScore}), so a record with no term in common with the query (a
 * learning a decision cites, a rule derived from a hit) can still enter the
 * list, marked `hop: 1` with the seed it came through. `lib/history-recall.js`
 * ranks by meaning as well and uses these same steps, once each. A replaced record never wins on words alone:
 * hidden by default, and ranked after every current record when shown.
 *
 * Design lineage: the FTS5-plus-typed-links shape, the superseded-by
 * demotion, the entity-existence gate and the 1-hop neighbour promotion at a
 * fixed parent weight follow Anton Dziatkovskii's sqlite-graph-memory
 * (https://github.com/tonydzi/sqlite-graph-memory; PyPI
 * https://pypi.org/project/sqlite-graph-memory/; archived at
 * https://doi.org/10.5281/zenodo.22639718 and, v0.5,
 * https://doi.org/10.5281/zenodo.24497428), whose review of this module's
 * first cut (SGM #132, #144) supplied the lexical-trap, zero-overlap-hop,
 * entity-gate and single-ranker checks the tests here pin.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createLogger } = require('./logger');
const secretScan = require('./secret-scan');
const continuity = require('./continuity');
const transcript = require('./transcript');
const handoffLockfile = require('./handoff-lockfile');

const log = createLogger('history-search');

/** The record kinds the index holds, in the order a mixed listing shows them. */
const KINDS = Object.freeze(['conversation', 'transcript', 'handoff', 'rule', 'learning']);

/** Lineage states. `current` is the default; the other two are hidden unless asked for. */
const STATES = Object.freeze({ CURRENT: 'current', SUPERSEDED: 'superseded', RETIRED: 'retired' });

/** Why a search returned no results, each a fact about the index rather than a shrug. */
const ABSTENTIONS = Object.freeze({
  EMPTY_QUERY: 'empty-query',
  NO_SCOPE: 'no-scope',
  UNINDEXED: 'unindexed',
  ABSENT_ENTITY: 'absent-entity',
  ABSENT_ATTRIBUTE: 'absent-attribute',
  NO_MATCH: 'no-match'
});

/** Result-page bounds: the default when a caller names none, and the ceiling. */
/** A record's columns, all but its text. */
const DOC_COLUMNS = 'd.id, d.project_id, d.kind, d.ref, d.session_id, d.title, d.created_at, d.state, d.superseded_by, d.redacted';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

/** Internal knobs, injectable for tests. */
const _internal = {
  // A body longer than this is cut: FTS5 ranks on terms, and a search result
  // shows a snippet, so the tail of a huge tool dump adds cost and no answer.
  maxBodyChars: 8000,
  // Conversation events indexed per `indexProject` call; the cursor keeps the
  // rest for the next call, so one search never pays for a whole backlog.
  conversationBatch: 5000,
  // Entity links extracted per document.
  maxLinksPerDoc: 50,
  // 1-hop neighbour promotion (sqlite-graph-memory's parent weight): the top
  // `hopSeeds` hits each add `hopSeedWeight` × their score to their best
  // `hopLinksPerSeed` linked records, as `_linkedScore` says.
  hopSeedWeight: 0.5,
  hopSeeds: 3,
  hopLinksPerSeed: 2,
  // Lexical candidates read per search before the graph step; the total
  // reported is still the full match count.
  candidateCap: 500,
  now: () => new Date().toISOString()
};

/** Handles whose schema this module has already ensured. */
const _ensured = new WeakSet();

/**
 * Create the module's tables and FTS5 shadow if they do not exist. Idempotent,
 * and run once per handle (`_ensured`). The FTS table is external-content over
 * `history_docs`, kept in step by triggers, so the one `body` column is both
 * what is searched and what a snippet is cut from.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {void}
 */
function ensureSchema(db) {
  if (_ensured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS history_docs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id    INTEGER NOT NULL,
      kind          TEXT    NOT NULL CHECK (kind IN ('conversation', 'transcript', 'handoff', 'rule', 'learning')),
      ref           TEXT    NOT NULL,
      session_id    INTEGER,
      title         TEXT    NOT NULL,
      body          TEXT    NOT NULL,
      created_at    TEXT    NOT NULL,
      state         TEXT    NOT NULL DEFAULT 'current' CHECK (state IN ('current', 'superseded', 'retired')),
      superseded_by TEXT,
      redacted      INTEGER NOT NULL DEFAULT 0 CHECK (redacted IN (0, 1)),
      fingerprint   TEXT    NOT NULL,
      indexed_at    TEXT    NOT NULL,
      UNIQUE (project_id, kind, ref)
    );
    CREATE INDEX IF NOT EXISTS idx_history_docs_project_created ON history_docs(project_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_history_docs_session ON history_docs(project_id, session_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS history_docs_fts USING fts5(
      title, body, content='history_docs', content_rowid='id', tokenize='porter unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS history_docs_ai AFTER INSERT ON history_docs BEGIN
      INSERT INTO history_docs_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS history_docs_ad AFTER DELETE ON history_docs BEGIN
      INSERT INTO history_docs_fts(history_docs_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
    END;
    CREATE TRIGGER IF NOT EXISTS history_docs_au AFTER UPDATE ON history_docs BEGIN
      INSERT INTO history_docs_fts(history_docs_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
      INSERT INTO history_docs_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
    END;
    CREATE TABLE IF NOT EXISTS history_links (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      src_kind   TEXT    NOT NULL,
      src_ref    TEXT    NOT NULL,
      rel        TEXT    NOT NULL,
      dst_kind   TEXT    NOT NULL,
      dst_ref    TEXT    NOT NULL,
      UNIQUE (project_id, src_kind, src_ref, rel, dst_kind, dst_ref)
    );
    CREATE INDEX IF NOT EXISTS idx_history_links_dst ON history_links(project_id, dst_kind, dst_ref);
    CREATE TABLE IF NOT EXISTS history_index_cursors (
      project_id INTEGER NOT NULL,
      source     TEXT    NOT NULL,
      cursor     TEXT    NOT NULL,
      updated_at TEXT    NOT NULL,
      PRIMARY KEY (project_id, source)
    );
  `);
  _ensured.add(db);
}

/**
 * Cut a body to the indexable size, marking the cut.
 * @param {string} text
 * @returns {string}
 */
function _clip(text) {
  const s = typeof text === 'string' ? text : '';
  if (s.length <= _internal.maxBodyChars) return s;
  return `${s.slice(0, _internal.maxBodyChars)}\n[… ${s.length - _internal.maxBodyChars} more characters not indexed]`;
}

/**
 * A stable digest of the fields that, changed, mean the stored document is
 * stale: what the reader sees and how it is flagged.
 * @param {object} doc
 * @returns {string}
 */
function _fingerprint(doc) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([doc.title, doc.body, doc.createdAt, doc.state, doc.supersededBy, doc.sessionId]))
    .digest('hex');
}

/**
 * Entities a text names, as typed links: `#4036` is an issue (a PR number
 * shares the space, so a `pull/4036` or `PR #4036` is recorded as `pr` and
 * looked up under both), `rule 493` / `Rule #493` a rule, `session 1924` a
 * session, `learning 12` a learning. These are the edges the lineage graph
 * answers "is this entity known here?" from, so they are extracted from every
 * kind of document.
 * @param {string} text
 * @returns {Array<{rel: string, kind: string, ref: string}>}
 */
function _mentionedEntities(text) {
  const out = [];
  const seen = new Set();
  const add = (kind, ref) => {
    const key = `${kind}:${ref}`;
    if (seen.has(key) || out.length >= _internal.maxLinksPerDoc) return;
    seen.add(key);
    out.push({ rel: 'mentions', kind, ref });
  };
  for (const { kind, re } of ENTITY_PATTERNS) {
    for (const m of text.matchAll(re)) add(kind, m[1] || m[2]);
  }
  return out;
}

/**
 * The entity grammar, one pattern per kind, shared by {@link _mentionedEntities}
 * and {@link _stripEntities} so what the gate looks up and what the lexical
 * search is left with are cut from the same cloth. Every pattern is
 * word-bounded on both sides and case-insensitive where it has letters:
 * `rule 4930` never reads as rule 493, `#40360` never as issue 4036, and
 * `pr 4047` or `Session 12` read as their uppercase spellings do.
 */
const ENTITY_PATTERNS = Object.freeze([
  { kind: 'pr', re: /\b(?:PR|pull request)\s*#?(\d{1,7})\b|\bpull\/(\d{1,7})\b/gi },
  { kind: 'issue', re: /(?<![\w/])#(\d{1,7})\b/g },
  { kind: 'rule', re: /\brule\s*#?(\d{1,7})\b/gi },
  { kind: 'session', re: /\bsession\s*#?(\d{1,7})\b/gi },
  { kind: 'learning', re: /\blearning\s*#?(\d{1,7})\b/gi }
]);

/**
 * The query with every entity phrase blanked, so what remains is what the
 * query asks ABOUT the entities it names.
 * @param {string} query
 * @param {string[]} [names] - Names in it to blank as well, as whole words
 * @returns {string}
 */
function _stripEntities(query, names = []) {
  let out = String(query);
  for (const { re } of ENTITY_PATTERNS) out = out.replace(re, ' ');
  for (const name of names) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${name.replace(/[\^$.*+?()[\]{}|/]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'gu'), ' ');
  return out;
}

/**
 * Write one document, redacting its body, replacing its links, and skipping
 * the write entirely when nothing about it changed.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{projectId: number, kind: string, ref: string, sessionId: (number|null), title: string,
 *   body: string, createdAt: string, state?: string, supersededBy?: (string|null),
 *   links?: Array<{rel: string, kind: string, ref: string}>}} input
 * @returns {boolean} Whether a row was written (inserted or updated)
 */
function _upsertDoc(db, input) {
  const redaction = secretScan.redactText(_clip(input.body));
  const doc = {
    projectId: input.projectId,
    kind: input.kind,
    ref: input.ref,
    sessionId: Number.isInteger(input.sessionId) ? input.sessionId : null,
    title: secretScan.redactText(String(input.title || input.ref)).text,
    body: redaction.text,
    createdAt: input.createdAt || _internal.now(),
    state: input.state || STATES.CURRENT,
    supersededBy: input.supersededBy || null,
    redacted: redaction.redacted ? 1 : 0
  };
  const fingerprint = _fingerprint(doc);
  const existing = db.prepare('SELECT id, fingerprint FROM history_docs WHERE project_id = ? AND kind = ? AND ref = ?')
    .get(doc.projectId, doc.kind, doc.ref);
  if (existing && existing.fingerprint === fingerprint) return false;
  const now = _internal.now();
  if (existing) {
    db.prepare(`UPDATE history_docs SET session_id = ?, title = ?, body = ?, created_at = ?, state = ?, superseded_by = ?,
      redacted = ?, fingerprint = ?, indexed_at = ? WHERE id = ?`)
      .run(doc.sessionId, doc.title, doc.body, doc.createdAt, doc.state, doc.supersededBy, doc.redacted, fingerprint, now, existing.id);
  } else {
    db.prepare(`INSERT INTO history_docs (project_id, kind, ref, session_id, title, body, created_at, state, superseded_by,
      redacted, fingerprint, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(doc.projectId, doc.kind, doc.ref, doc.sessionId, doc.title, doc.body, doc.createdAt, doc.state, doc.supersededBy,
        doc.redacted, fingerprint, now);
  }
  // Mentions come from the body alone: a title names the record itself
  // ("rule #12"), which is identity, not a reference to another entity.
  const links = [...(input.links || []), ..._mentionedEntities(doc.body)];
  db.prepare('DELETE FROM history_links WHERE project_id = ? AND src_kind = ? AND src_ref = ?').run(doc.projectId, doc.kind, doc.ref);
  const insert = db.prepare(`INSERT OR IGNORE INTO history_links (project_id, src_kind, src_ref, rel, dst_kind, dst_ref)
    VALUES (?, ?, ?, ?, ?, ?)`);
  for (const link of links) {
    if (!link || !link.rel || !link.kind || link.ref === null || link.ref === undefined) continue;
    insert.run(doc.projectId, doc.kind, doc.ref, link.rel, link.kind, String(link.ref));
  }
  return true;
}

/**
 * Read / write one source's incremental cursor.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @param {string} source
 * @returns {string|null}
 */
function _cursor(db, projectId, source) {
  const row = db.prepare('SELECT cursor FROM history_index_cursors WHERE project_id = ? AND source = ?').get(projectId, source);
  return row ? row.cursor : null;
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @param {string} source
 * @param {string} cursor
 * @returns {void}
 */
function _setCursor(db, projectId, source, cursor) {
  db.prepare(`INSERT INTO history_index_cursors (project_id, source, cursor, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(project_id, source) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`)
    .run(projectId, source, cursor, _internal.now());
}

/**
 * Index the conversation layer's events (`conversation_events`, B2) past the
 * stored cursor, one batch per call, and drop documents for events the layer
 * has since soft-deleted.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: number}} project
 * @returns {number} Documents written
 */
function _indexConversation(db, project) {
  const projectId = project.id;
  let written = 0;
  const since = Number(_cursor(db, projectId, 'conversation') || 0);
  const rows = db.prepare(`SELECT id, session_id, seq, role, content, created_at FROM conversation_events
    WHERE project_id = ? AND id > ? AND deleted_at IS NULL ORDER BY id LIMIT ?`).all(projectId, since, _internal.conversationBatch);
  let last = since;
  for (const row of rows) {
    if (_upsertDoc(db, {
      projectId,
      kind: 'conversation',
      ref: `event:${row.id}`,
      sessionId: row.session_id,
      title: `session ${row.session_id} · turn ${row.seq} · ${row.role}`,
      body: row.content,
      createdAt: row.created_at,
      links: [{ rel: 'recorded_in', kind: 'session', ref: row.session_id }]
    })) written++;
    last = row.id;
  }
  if (last !== since) _setCursor(db, projectId, 'conversation', String(last));
  const deleted = db.prepare(`DELETE FROM history_docs WHERE project_id = ? AND kind = 'conversation' AND ref IN (
    SELECT 'event:' || id FROM conversation_events WHERE project_id = ? AND deleted_at IS NOT NULL)`).run(projectId, projectId);
  if (deleted.changes > 0) {
    db.prepare(`DELETE FROM history_links WHERE project_id = ? AND src_kind = 'conversation'
      AND src_ref NOT IN (SELECT ref FROM history_docs WHERE project_id = ? AND kind = 'conversation')`).run(projectId, projectId);
  }
  return written;
}

/**
 * Index the transcripts the project's wraps captured (`sessions/<sid>/
 * transcript.jsonl` with its meta envelope), one document per message, read
 * through the harness adapter so Claude, Codex, Grok, Antigravity and Aider
 * captures all index the same way. A session whose capture is unchanged
 * (same `capturedAt` and size) is skipped whole; a changed one is re-indexed
 * from scratch so a re-captured transcript leaves no stale messages behind.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: number, path: string}} project
 * @returns {Promise<number>} Documents written
 */
async function _indexTranscripts(db, project) {
  const projectId = project.id;
  let written = 0;
  let sessions;
  try {
    sessions = continuity.listSessions(project.path).filter((s) => s.hasTranscript);
  } catch (err) {
    log.warn('history index could not list sessions', { project: project.id, error: err.message });
    return 0;
  }
  for (const s of sessions) {
    const meta = continuity.readTranscriptMeta(project.path, s.sid);
    if (!meta) continue;
    const source = `transcript:${s.sid}`;
    const fingerprint = `${meta.capturedAt || ''}:${meta.bytes || 0}:${meta.harness || ''}`;
    if (_cursor(db, projectId, source) === fingerprint) continue;
    const file = path.join(continuity.sessionDir(project.path, s.sid), continuity.TRANSCRIPT_FILENAME);
    const harness = transcript._normalizeHarness(meta.harness);
    const read = await transcript.readMessages(harness, file);
    db.prepare(`DELETE FROM history_links WHERE project_id = ? AND src_kind = 'transcript' AND src_ref LIKE ?`).run(projectId, `session:${s.sid}:%`);
    db.prepare(`DELETE FROM history_docs WHERE project_id = ? AND kind = 'transcript' AND ref LIKE ?`).run(projectId, `session:${s.sid}:%`);
    const sessionId = /^\d+$/.test(String(s.sid)) ? Number(s.sid) : null;
    let n = 0;
    for (const m of read.messages) {
      n++;
      if (_upsertDoc(db, {
        projectId,
        kind: 'transcript',
        ref: `session:${s.sid}:${n}`,
        sessionId,
        title: `transcript · session ${s.sid} · ${harness} · ${m.role} · message ${n}`,
        body: m.text,
        createdAt: m.timestamp || meta.capturedAt || _internal.now(),
        links: sessionId !== null ? [{ rel: 'recorded_in', kind: 'session', ref: sessionId }] : []
      })) written++;
    }
    if (!read.supported) {
      log.info('history index skipped a transcript its harness cannot be read for', { project: projectId, sid: s.sid, harness });
    }
    _setCursor(db, projectId, source, fingerprint);
  }
  return written;
}

/**
 * The searchable text of one handoff document: the decisions a reader asks
 * after (what was next, where things stood, what degraded), never its hashes.
 * @param {object} doc - A parsed handoff document (`lib/handoff-publication.js`)
 * @returns {string}
 */
function _handoffBody(doc) {
  const lines = [];
  if (doc.nextAction) lines.push(`Next action: ${doc.nextAction}`);
  if (doc.resume && doc.resume.currentState) lines.push(`Current state: ${doc.resume.currentState}`);
  if (doc.wrapOutcome) lines.push(`Wrap outcome: ${doc.wrapOutcome}`);
  if (Array.isArray(doc.missingEvidence) && doc.missingEvidence.length > 0) lines.push(`Missing evidence: ${doc.missingEvidence.join(', ')}`);
  if (doc.planRef) lines.push(`Plan: ${doc.planRef}`);
  if (doc.worktree && doc.worktree.branch) lines.push(`Branch: ${doc.worktree.branch}`);
  if (doc.methodology && typeof doc.methodology === 'object') {
    for (const [key, value] of Object.entries(doc.methodology)) {
      if (typeof value === 'string' && value) lines.push(`${key}: ${value}`);
    }
  }
  return lines.join('\n');
}

/**
 * Index the project's published handoffs: `current.json` and every
 * `history/*.json` under its handoff directory, with the lineage the
 * `handoff_publications` table records (a superseded publication names its
 * successor; an abandoned one reads retired).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: number, path: string, configPath?: string}} project
 * @returns {number} Documents written
 */
function _indexHandoffs(db, project) {
  const projectId = project.id;
  let written = 0;
  const dir = handoffLockfile.handoffDir(project);
  const files = [];
  const current = handoffLockfile.currentPath(project);
  if (fs.existsSync(current)) files.push(current);
  try {
    for (const name of fs.readdirSync(path.join(dir, 'history'))) {
      if (name.endsWith('.json')) files.push(path.join(dir, 'history', name));
    }
  } catch {
    // No history yet.
  }
  const rowFor = db.prepare('SELECT state, superseded_by, session_id, published_at FROM handoff_publications WHERE publication_id = ?');
  for (const file of files) {
    const read = handoffLockfile.readHandoffFile(file);
    if (read.outcome !== 'ok' || !read.doc) continue;
    const doc = read.doc;
    if (doc.projectId !== undefined && doc.projectId !== null && Number(doc.projectId) !== projectId) continue;
    const row = rowFor.get(doc.publicationId) || null;
    let state = STATES.CURRENT;
    let supersededBy = null;
    if (row && row.state === 'superseded') {
      state = STATES.SUPERSEDED;
      supersededBy = row.superseded_by ? `handoff:${row.superseded_by}` : null;
    } else if (row && row.state === 'abandoned') {
      state = STATES.RETIRED;
    }
    const links = [];
    if (row && row.superseded_by) links.push({ rel: 'superseded_by', kind: 'handoff', ref: row.superseded_by });
    const sessionId = Number.isInteger(doc.sessionId) ? doc.sessionId : (row ? row.session_id : null);
    if (Number.isInteger(sessionId)) links.push({ rel: 'recorded_in', kind: 'session', ref: sessionId });
    if (_upsertDoc(db, {
      projectId,
      kind: 'handoff',
      ref: `handoff:${doc.publicationId}`,
      sessionId: Number.isInteger(sessionId) ? sessionId : null,
      title: `handoff ${doc.kind || 'final'} · session ${sessionId ?? '?'} · ${doc.publicationId}`,
      body: _handoffBody(doc),
      createdAt: doc.stagedAt || (row && row.published_at) || _internal.now(),
      state,
      supersededBy,
      links
    })) written++;
  }
  return written;
}

/**
 * Index the rules that govern the project — its own and the global ones —
 * with their review lineage: `superseded_by` marks a replaced rule, `status`
 * retired or rejected marks one no longer in force, `replaces_rule_id` and
 * `source_learning_id` become `supersedes` / `derived_from` edges.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: number}} project
 * @returns {number} Documents written
 */
function _indexRules(db, project) {
  const projectId = project.id;
  let written = 0;
  const rows = db.prepare(`SELECT id, project_id, content, kind, status, superseded_by, replaces_rule_id, source_learning_id, created_at
    FROM session_rules WHERE project_id = ? OR project_id IS NULL`).all(projectId);
  for (const row of rows) {
    let state = STATES.CURRENT;
    if (row.superseded_by) state = STATES.SUPERSEDED;
    else if (row.status === 'retired' || row.status === 'rejected') state = STATES.RETIRED;
    const links = [];
    if (row.superseded_by) links.push({ rel: 'superseded_by', kind: 'rule', ref: row.superseded_by });
    if (row.replaces_rule_id) links.push({ rel: 'supersedes', kind: 'rule', ref: row.replaces_rule_id });
    if (row.source_learning_id) links.push({ rel: 'derived_from', kind: 'learning', ref: row.source_learning_id });
    if (_upsertDoc(db, {
      projectId,
      kind: 'rule',
      ref: `rule:${row.id}`,
      sessionId: null,
      title: `rule #${row.id} · ${row.project_id === null ? 'global' : 'project'} · ${row.kind} · ${row.status}`,
      body: row.content,
      createdAt: row.created_at,
      state,
      supersededBy: row.superseded_by ? `rule:${row.superseded_by}` : null,
      links
    })) written++;
  }
  return written;
}

/**
 * Index the project's learnings, each linked to the session that recorded it.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: number}} project
 * @returns {number} Documents written
 */
function _indexLearnings(db, project) {
  const projectId = project.id;
  let written = 0;
  const rows = db.prepare('SELECT id, content, tier, source_session, confirmed_count, created_at FROM learnings WHERE project_id = ?').all(projectId);
  for (const row of rows) {
    const links = [];
    if (row.source_session) links.push({ rel: 'recorded_in', kind: 'session', ref: row.source_session });
    if (_upsertDoc(db, {
      projectId,
      kind: 'learning',
      ref: `learning:${row.id}`,
      sessionId: Number.isInteger(row.source_session) ? row.source_session : null,
      title: `learning #${row.id} · tier ${row.tier} · seen ${row.confirmed_count}×`,
      body: row.content,
      createdAt: row.created_at,
      links
    })) written++;
  }
  return written;
}

/**
 * Bring one project's index up to date from every source. Incremental and
 * idempotent: a second call with nothing changed writes nothing. Each source
 * is isolated — a fault in one is logged and the others still index — so a
 * missing transcript directory never costs the rules their search.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: number, path: string, name?: string}} project - Project record
 * @returns {Promise<{conversation: number, transcript: number, handoff: number, rule: number, learning: number, total: number}>}
 *   Documents written per source
 */
async function indexProject(db, project) {
  if (!project || !Number.isInteger(project.id)) throw new TypeError('indexProject needs a project record with a numeric id');
  ensureSchema(db);
  const counts = { conversation: 0, transcript: 0, handoff: 0, rule: 0, learning: 0, total: 0 };
  const steps = [
    ['conversation', () => _indexConversation(db, project)],
    ['transcript', () => _indexTranscripts(db, project)],
    ['handoff', () => _indexHandoffs(db, project)],
    ['rule', () => _indexRules(db, project)],
    ['learning', () => _indexLearnings(db, project)]
  ];
  for (const [kind, step] of steps) {
    try {
      counts[kind] = await step();
    } catch (err) {
      log.warn('history index source failed', { project: project.id, kind, error: err.message });
    }
    counts.total += counts[kind];
  }
  return counts;
}

/**
 * The entities a query names, in the shape `_mentionedEntities` records them.
 * @param {string} query
 * @returns {Array<{kind: string, ref: string}>}
 */
function _queryEntities(query) {
  return _mentionedEntities(query).map(({ kind, ref }) => ({ kind, ref }));
}

/**
 * Whether the index, within the given projects, knows an entity at all: as a
 * document of that kind, as a session a document belongs to, or as the far
 * end of any recorded link. An issue number may be recorded as `issue` or
 * `pr`, so either satisfies either.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number[]} projectIds
 * @param {{kind: string, ref: string}} entity
 * @returns {boolean}
 */
function _entityKnown(db, projectIds, entity) {
  const marks = projectIds.map(() => '?').join(', ');
  if (entity.kind === 'name') {
    return Boolean(db.prepare(`SELECT 1 FROM history_docs_fts f JOIN history_docs d ON d.id = f.rowid
      WHERE history_docs_fts MATCH ? AND d.project_id IN (${marks}) LIMIT 1`).get(`"${entity.ref.replace(/"/g, '""')}"`, ...projectIds));
  }
  const kinds = entity.kind === 'issue' || entity.kind === 'pr' ? ['issue', 'pr'] : [entity.kind];
  const kindMarks = kinds.map(() => '?').join(', ');
  const linked = db.prepare(`SELECT 1 FROM history_links WHERE project_id IN (${marks}) AND dst_kind IN (${kindMarks}) AND dst_ref = ? LIMIT 1`)
    .get(...projectIds, ...kinds, entity.ref);
  if (linked) return true;
  if (entity.kind === 'session') {
    const n = Number(entity.ref);
    const own = db.prepare(`SELECT 1 FROM history_docs WHERE project_id IN (${marks}) AND session_id = ? LIMIT 1`).get(...projectIds, n);
    if (own) return true;
  }
  if (entity.kind === 'rule' || entity.kind === 'learning' || entity.kind === 'handoff') {
    const own = db.prepare(`SELECT 1 FROM history_docs WHERE project_id IN (${marks}) AND kind = ? AND ref = ? LIMIT 1`)
      .get(...projectIds, entity.kind, `${entity.kind}:${entity.ref}`);
    if (own) return true;
  }
  return false;
}

/**
 * Words that join or ask and say nothing about the subject. Nearly every
 * record holds one, so as search words they would match everything: any linked
 * record would count as a match, and nothing would ever be an absent attribute.
 */
const FUNCTION_WORDS = new Set(('a about all an and any are as at be by can could did do does for from had has have how i in is it me my of on or our please '
  + 'that the there this to was we were what when where which who whom whose why will with would you').split(' '));

/**
 * Words that ask for something and are also names of APIs and commands here.
 * They stay search words, but alone they do not ask anything about an entity.
 */
const REQUEST_VERBS = new Set('find get give info list say says show told'.split(' '));

/**
 * Whether a word asks or joins and names nothing.
 * @param {string} word
 * @param {boolean} [requests] - Count {@link REQUEST_VERBS} too
 * @returns {boolean}
 */
function _isAsking(word, requests = true) {
  const bare = word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(/['’].*$/, '');
  return FUNCTION_WORDS.has(bare) || (requests && REQUEST_VERBS.has(bare));
}

/**
 * The searchable words of free text as FTS5 phrases that cannot fail to
 * parse: every whitespace-separated token is quoted, and a trailing `*` keeps
 * prefix matching. A `#4036` token searches for `4036`, which is how the
 * tokenizer indexed it.
 * @param {string} text
 * @param {function(string): boolean} leaveOut - Drops a word, unless it was quoted or written with a trailing `*`
 * @returns {string[]}
 */
function _phrases(text, leaveOut) {
  const quoted = [...text.matchAll(/"[^"]*"|`[^`]*`|(?<!\S)'[^'\s]*'(?!\S)/g)].map((m) => [m.index, m.index + m[0].length]);
  const terms = [];
  for (const m of text.matchAll(/\S+/g)) {
    let token = m[0].replace(/^["'`]+|["'`]+$/g, '');
    const prefix = token.endsWith('*');
    token = token.replace(/\*+$/, '').replace(/^#(?=\d)/, '');
    // A token with no letter or digit (`#`, `--`, `...`) indexes to nothing;
    // a query made only of such tokens is empty, not unmatched.
    if (!token || !/[\p{L}\p{N}]/u.test(token)) continue;
    const kept = prefix || quoted.some(([from, to]) => m.index >= from && m.index < to);
    if (!kept && leaveOut(token)) continue;
    terms.push(`"${token.replace(/"/g, '""')}"${prefix ? '*' : ''}`);
  }
  return terms;
}

/**
 * Turn a query into an FTS5 MATCH expression. The phrases are OR-joined, so a
 * record matching some of the words is a candidate and bm25 — the one lexical
 * ranker — puts the record matching more of them, more often, first. No token
 * is ever counted twice: the expression is the only place a term enters the
 * score. {@link FUNCTION_WORDS} are left out unless the query has no others.
 * @param {string} query
 * @returns {string|null} The expression, or null when nothing searchable remains
 */
function _matchExpression(query) {
  const text = String(query);
  let terms = _phrases(text, (word) => _isAsking(word, false));
  if (terms.length === 0) terms = _phrases(text, () => false);
  return terms.length > 0 ? terms.join(' OR ') : null;
}

/**
 * What a query asks about the entities it names: its words without them and
 * without the asking. None left means that it only looks them up.
 * @param {string} query
 * @param {string[]} [names] - Names in it, beside its numbered entities
 * @returns {string[]} FTS5 phrases
 */
function _askedAbout(query, names = []) {
  return _phrases(_stripEntities(query, names), (word) => _isAsking(word));
}

/**
 * The lineage edges touching one document: those it recorded (outbound) and
 * those other documents recorded about the entity it is (inbound).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{project_id: number, kind: string, ref: string, session_id: (number|null)}} row
 * @returns {{outbound: Array<{rel: string, kind: string, ref: string}>, inbound: Array<{rel: string, kind: string, ref: string}>}}
 */
function _linksOf(db, row) {
  const outbound = db.prepare('SELECT rel, dst_kind AS kind, dst_ref AS ref FROM history_links WHERE project_id = ? AND src_kind = ? AND src_ref = ? ORDER BY id LIMIT 20')
    .all(row.project_id, row.kind, row.ref).map((l) => ({ rel: l.rel, kind: l.kind, ref: l.ref }));
  let entity = null;
  if (row.kind === 'rule' || row.kind === 'learning' || row.kind === 'handoff') {
    entity = { kind: row.kind, ref: row.ref.slice(row.kind.length + 1) };
  } else if (Number.isInteger(row.session_id)) {
    entity = { kind: 'session', ref: String(row.session_id) };
  }
  // A session's `recorded_in` edges are its own members, already implied by
  // `session_id`; the inbound list is for the edges that say something else.
  const inbound = entity
    ? db.prepare(`SELECT rel, src_kind AS kind, src_ref AS ref FROM history_links
        WHERE project_id = ? AND dst_kind = ? AND dst_ref = ? AND NOT (rel = 'recorded_in' AND dst_kind = 'session') ORDER BY id LIMIT 20`)
      .all(row.project_id, entity.kind, entity.ref).map((l) => ({ rel: l.rel, kind: l.kind, ref: l.ref }))
    : [];
  return { outbound, inbound };
}

/**
 * The condition every record an answer shows must meet, whichever way it was
 * found: by its words, by a link or, in `lib/history-recall.js`, by meaning.
 * Rows store either ISO-8601 (`2026-12-20T00:00:00.000Z`) or SQLite's bare
 * UTC (`2026-12-20 10:00:00`); `datetime()` reads both into one comparable
 * form, and a stamp it cannot read falls out of the filter.
 * @param {{projectIds: number[], since: (string|null), includeSuperseded: boolean}} scope
 * @returns {{sql: string, params: Array<number|string>}} A condition on `history_docs d`
 */
function _visible(scope) {
  const params = [...scope.projectIds];
  let sql = `d.project_id IN (${scope.projectIds.map(() => '?').join(', ')})`;
  if (scope.since) {
    sql += ' AND datetime(d.created_at) >= datetime(?)';
    params.push(scope.since);
  }
  if (!scope.includeSuperseded) sql += ` AND d.state = '${STATES.CURRENT}'`;
  return { sql, params };
}

/**
 * The one lexical ranker: the records that hold any word of the expression,
 * best bm25 first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} expression - From {@link _matchExpression}
 * @param {{sql: string, params: Array<number|string>}} filter - A condition on `history_docs d`
 * @returns {{total: number, rows: object[]}} `total` counts them all; `rows` holds at most `candidateCap`
 */
function _lexical(db, expression, filter) {
  const from = `FROM history_docs_fts f JOIN history_docs d ON d.id = f.rowid WHERE history_docs_fts MATCH ? AND ${filter.sql}`;
  const total = db.prepare(`SELECT count(*) AS n ${from}`).get(expression, ...filter.params).n;
  const rows = total === 0 ? [] : db.prepare(`SELECT ${DOC_COLUMNS},
      bm25(history_docs_fts, 3.0, 1.0) AS rank, snippet(history_docs_fts, 1, '[', ']', '…', 24) AS snippet
    ${from} ORDER BY rank, d.created_at DESC LIMIT ?`).all(expression, ...filter.params, _internal.candidateCap);
  return { total, rows };
}

/**
 * One stored record as a search result: its identity and lineage, how it was
 * found, and its snippet, redacted once more on the way out.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{row: object, score: number, hop: number, via: ({kind: string, ref: string, rel: string}|null)}} found -
 *   `row` is of `history_docs`, with `rank` and `snippet` when its words matched, and `body` when not
 * @returns {object}
 */
function _toResult(db, { row, score, hop, via }) {
  return {
    kind: row.kind,
    ref: row.ref,
    projectId: row.project_id,
    sessionId: row.session_id,
    title: row.title,
    createdAt: row.created_at,
    state: row.state,
    supersededBy: row.superseded_by,
    redacted: row.redacted === 1,
    rank: row.rank === undefined ? null : row.rank,
    score,
    hop,
    via,
    snippet: secretScan.redactText(row.snippet || _clipSnippet(row.body)).text,
    links: _linksOf(db, row)
  };
}

/**
 * Read a search request, and settle what can be settled before any ranking:
 * an empty query, no scope, no index, and an entity that nothing recorded or
 * that is recorded without what the query asks about it.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} opts - {@link search}'s options
 * @param {string[]} [names] - Names in the query (`lib/history-entities.js`), gated as its numbered entities are
 * @returns {{answer: object, expression: (string|null), about: string[], visible: ({sql: string, params: Array<number|string>}|null)}}
 *   `answer` is the empty answer to fill in, `abstained` set when the search ends here;
 *   `about` is {@link _askedAbout}, and `visible` is {@link _visible}
 */
function _gate(db, opts, names = []) {
  ensureSchema(db);
  const o = opts || {};
  const query = typeof o.query === 'string' ? o.query.trim() : '';
  const projectIds = Array.isArray(o.projectIds) ? [...new Set(o.projectIds.filter(Number.isInteger))] : [];
  const includeSuperseded = o.includeSuperseded === true;
  let limit = Number.isInteger(o.limit) ? o.limit : DEFAULT_LIMIT;
  limit = Math.min(Math.max(limit, 1), MAX_LIMIT);
  const base = { query, projectIds, limit, includeSuperseded, abstained: null, total: 0, results: [] };
  const expression = query ? _matchExpression(query) : null;
  const about = _askedAbout(query, names);
  const abstain = (reason, detail, extra) => ({ answer: { ...base, abstained: { reason, detail, ...(extra || {}) } }, expression, about, visible: null });

  if (!expression) return abstain(ABSTENTIONS.EMPTY_QUERY, 'the query holds nothing to search for');
  if (projectIds.length === 0) return abstain(ABSTENTIONS.NO_SCOPE, 'no project is in scope for this search');
  const marks = projectIds.map(() => '?').join(', ');
  const indexed = db.prepare(`SELECT count(*) AS n FROM history_docs WHERE project_id IN (${marks})`).get(...projectIds).n;
  if (indexed === 0) return abstain(ABSTENTIONS.UNINDEXED, 'nothing of this history is indexed yet: no events, transcripts, handoffs, rules or learnings were found');

  const entities = [..._queryEntities(query), ...names.map((ref) => ({ kind: 'name', ref }))];
  const called = (list) => list.map((e) => (e.kind === 'name' ? `"${e.ref}"` : `${e.kind} ${e.ref}`)).join(', ');
  const absent = entities.filter((e) => !_entityKnown(db, projectIds, e));
  if (absent.length > 0) {
    return abstain(ABSTENTIONS.ABSENT_ENTITY, `no indexed record mentions ${called(absent)}; abstaining rather than guessing from nearby matches`, { entities: absent });
  }

  const sinceMs = o.since ? Date.parse(o.since) : NaN;
  const since = Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null;
  const visible = _visible({ projectIds, since, includeSuperseded });
  const answer = { ...base, since };
  // The entity is known; is what the query asks about it recorded anywhere?
  // When no record holds any of those words it is an absent ATTRIBUTE, not a
  // no-match: the entity's own records would otherwise answer for words they
  // never contain.
  if (entities.length > 0 && about.length > 0 && _lexical(db, about.join(' OR '), visible).total === 0) {
    const terms = about.map((t) => t.replace(/"/g, ''));
    answer.abstained = {
      reason: ABSTENTIONS.ABSENT_ATTRIBUTE,
      detail: `the index knows ${called(entities)}, but no record in scope says ${terms.map((t) => `"${t}"`).join(' or ')} about anything`,
      entities,
      terms
    };
  }
  return { answer, expression, about, visible };
}

/**
 * The answer when no record matches.
 * @param {object} answer - From {@link _gate}
 * @returns {object}
 */
function _noMatch(answer) {
  return { ...answer, abstained: { reason: ABSTENTIONS.NO_MATCH, detail: 'no indexed record matches any term of the query' } };
}

/**
 * Search the index within the given projects. Never throws on user input: a
 * query that cannot be answered returns an abstention saying why.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} opts
 * @param {string} opts.query - Free text; `#N`, `rule N`, `session N`, `learning N` name entities
 * @param {number[]} opts.projectIds - The projects the caller may search (already authorized)
 * @param {string} [opts.since] - ISO-8601 lower bound on `created_at`
 * @param {number} [opts.limit] - Results to return (1..MAX_LIMIT, default DEFAULT_LIMIT)
 * @param {boolean} [opts.includeSuperseded] - Show superseded and retired entries too, flagged
 * @returns {{query: string, projectIds: number[], limit: number, includeSuperseded: boolean,
 *   abstained: ({reason: string, detail: string, entities?: Array<{kind: string, ref: string}>}|null),
 *   total: number, results: Array<object>}}
 */
function search(db, opts) {
  const { answer, expression, visible } = _gate(db, opts);
  if (answer.abstained) return answer;
  const { total, rows: direct } = _lexical(db, expression, visible);
  if (direct.length === 0) return _noMatch(answer);

  // bm25 is more negative for a better match; the score is its positive face.
  const candidates = new Map(direct.map((row) => [row.id, { row, own: -row.rank, score: -row.rank, hop: 0, via: null }]));
  const promoted = _promoted(db, direct.slice(0, _internal.hopSeeds), candidates, visible);
  for (const [id, found] of promoted) candidates.set(id, found);
  // A replaced record never outranks a current one on words alone (the
  // lexical trap: the stale record repeats the terms its replacement states
  // once); shown only when asked for, it ranks after every current record.
  const ordered = [...candidates.values()].sort((a, b) => _byStanding(a, b)
    || String(b.row.created_at).localeCompare(String(a.row.created_at)));
  const results = ordered.slice(0, answer.limit).map((found) => _toResult(db, found));
  return { ...answer, total: total + (candidates.size - direct.length), results };
}

/**
 * Order two candidates: records in force first, then by score. A link can
 * raise a record to its seed's score, so on a tie the one that stands higher
 * by itself goes first.
 * @param {{row: {state: string}, score: number, own: number}} a
 * @param {{row: {state: string}, score: number, own: number}} b
 * @returns {number}
 */
function _byStanding(a, b) {
  const past = (c) => (c.row.state === STATES.CURRENT ? 0 : 1);
  return past(a) - past(b) || b.score - a.score || b.own - a.own;
}

/**
 * A linked record's score (Architect ruling A6100-3700): its own plus
 * `hopSeedWeight` × its seed's, but never past the seed by the link alone,
 * so that no record outranks the one that vouches for it.
 * @param {number} own - 0 for a record the search did not find itself
 * @param {number} seed - The seed's score before any promotion
 * @returns {number}
 */
function _linkedScore(own, seed) {
  return Math.min(own + _internal.hopSeedWeight * seed, Math.max(own, seed));
}

/**
 * The records that the best results raise or bring in by a link, scored by
 * {@link _linkedScore}. Each seed takes up to `hopLinksPerSeed` of the records
 * the search had found and as many of those it had not, so that neither kind
 * crowds out the other. With several seeds the best score counts, not the sum.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<{id: number}>} seeds - The best records' rows, best first
 * @param {Map<number, {row: object, score: number}>} candidates - What the search found, by record id; not changed
 * @param {{sql: string, params: Array<number|string>}} visible - From {@link _visible}
 * @returns {Map<number, {row: object, own: number, score: number, hop: number, via: {kind: string, ref: string, rel: string}}>}
 *   Only records whose score the link raised; `hop` is 1 for those the search had not found
 */
function _promoted(db, seeds, candidates, visible) {
  const out = new Map();
  for (const seed of seeds) {
    const seedScore = candidates.get(seed.id).score;
    const left = [_internal.hopLinksPerSeed, _internal.hopLinksPerSeed];
    for (const { row, rel } of _hopNeighbours(db, seed, visible)) {
      const found = candidates.get(row.id);
      const own = found ? found.score : 0;
      const score = _linkedScore(own, seedScore);
      const hop = found ? 0 : 1;
      if ((found && score <= own) || left[hop]-- <= 0) continue;
      if (out.has(row.id) && out.get(row.id).score >= score) continue;
      out.set(row.id, { ...found, row: found ? found.row : row, own, score, hop, via: { kind: seed.kind, ref: seed.ref, rel } });
    }
  }
  return out;
}

/**
 * The first line of a body, for a record the lexical search did not match
 * and so has no FTS snippet for.
 * @param {string} body
 * @returns {string}
 */
function _clipSnippet(body) {
  const text = String(body || '').replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/**
 * The records one typed link away from a seed, each the document a link
 * resolves to, best first. Outbound `mentions` and `derived_from`
 * edges resolve to the rule, learning or handoff they name;
 * inbound edges resolve to the record that recorded them. Two kinds of edge
 * are never followed: the lineage pair `superseded_by` / `supersedes` (it
 * states what replaced what — shown as a flag and in `links`; following it
 * would promote the very stale record the demotion keeps down, or let a
 * stale record vouch for its replacement), and `recorded_in` / session
 * membership (a whole session is not a neighbour). Issue and PR
 * numbers have no document of their own. Scope and state follow the search:
 * the seed's project only, and no record the answer may not show.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: number, project_id: number, kind: string, ref: string}} seed
 * @param {{sql: string, params: Array<number|string>}} visible - From {@link _visible}
 * @returns {Array<{row: object, rel: string}>}
 */
function _hopNeighbours(db, seed, visible) {
  const out = [];
  const seen = new Set([seed.id]);
  const byKindRef = db.prepare(`SELECT ${DOC_COLUMNS}, d.body FROM history_docs d WHERE d.project_id = ? AND d.kind = ? AND d.ref = ? AND ${visible.sql}`);
  const admit = (kind, ref, rel) => {
    const row = byKindRef.get(seed.project_id, kind, ref, ...visible.params);
    if (!row || seen.has(row.id)) return;
    seen.add(row.id);
    out.push({ row, rel });
  };
  const outbound = db.prepare(`SELECT rel, dst_kind, dst_ref FROM history_links WHERE project_id = ? AND src_kind = ? AND src_ref = ?
      AND rel NOT IN ('superseded_by', 'supersedes', 'recorded_in') ORDER BY id LIMIT 20`).all(seed.project_id, seed.kind, seed.ref);
  for (const l of outbound) {
    if (l.dst_kind === 'rule' || l.dst_kind === 'learning' || l.dst_kind === 'handoff') {
      admit(l.dst_kind, `${l.dst_kind}:${l.dst_ref}`, l.rel);
    }
  }
  let entity = null;
  if (seed.kind === 'rule' || seed.kind === 'learning' || seed.kind === 'handoff') entity = { kind: seed.kind, ref: seed.ref.slice(seed.kind.length + 1) };
  if (entity) {
    const inbound = db.prepare(`SELECT rel, src_kind, src_ref FROM history_links WHERE project_id = ? AND dst_kind = ? AND dst_ref = ?
        AND rel NOT IN ('superseded_by', 'supersedes', 'recorded_in') ORDER BY id LIMIT 20`).all(seed.project_id, entity.kind, entity.ref);
    for (const l of inbound) admit(l.src_kind, l.src_ref, l.rel);
  }
  // Best first: the newest record a seed points at is the likeliest to still
  // hold; links carry no weight of their own.
  out.sort((a, b) => String(b.row.created_at).localeCompare(String(a.row.created_at)));
  return out;
}

/** Why a scope was refused, for the route's 403 body and the CLI's message. */
const SCOPE_REFUSALS = Object.freeze({
  UNKNOWN_TARGET: 'no project of that name is in this session\'s searchable scope',
  UNRELATED: 'that project neither is the caller\'s own, nor shares a project group with it, nor lies inside the caller\'s verified Fleet Coordinator namespace'
});

/**
 * Decide whether a caller may search a target project's history, and how it
 * qualifies: its own project always; another project when the two share a
 * project group (the shared-docs boundary) or when the caller is a verified
 * Fleet Coordinator and the target sits inside its fleet namespace. Anything
 * else is refused, and an unknown target is refused in the same words as an
 * unrelated one, so the route never confirms which project names exist
 * outside the caller's scope. Pure given its lookups, so the route and the
 * tests share one decision.
 * @param {object} input
 * @param {{projectId: number, groupIds: number[]}} input.caller - The verified caller (a PROJECT access)
 * @param {{id: number, name: string}|null} input.target - The project named, or null when the name resolved to nothing
 * @param {function(number): Array<{id: number}>} input.groupsOf - A project's groups
 * @param {function(number, string): {fleetCoordinator: boolean}} input.fleetAuthority - Fleet Coordinator check
 * @returns {{ok: boolean, via: ('own'|'shared-group'|'fleet-coordinator'|null), reason: string|null}}
 */
function authorizeScope({ caller, target, groupsOf, fleetAuthority }) {
  if (!caller || !Number.isInteger(caller.projectId)) return { ok: false, via: null, reason: SCOPE_REFUSALS.UNRELATED };
  if (!target || !Number.isInteger(target.id)) return { ok: false, via: null, reason: SCOPE_REFUSALS.UNKNOWN_TARGET };
  if (target.id === caller.projectId) return { ok: true, via: 'own', reason: null };
  const callerGroups = new Set((caller.groupIds || []).map(String));
  let targetGroups = [];
  try {
    targetGroups = groupsOf(target.id) || [];
  } catch (err) {
    log.warn('history scope could not read the target\'s groups', { target: target.id, error: err.message });
  }
  if (targetGroups.some((g) => callerGroups.has(String(g.id)))) return { ok: true, via: 'shared-group', reason: null };
  let fleet = { fleetCoordinator: false };
  try {
    fleet = fleetAuthority(caller.projectId, target.name) || fleet;
  } catch (err) {
    log.warn('history scope could not evaluate fleet authority', { caller: caller.projectId, error: err.message });
  }
  if (fleet.fleetCoordinator === true) return { ok: true, via: 'fleet-coordinator', reason: null };
  return { ok: false, via: null, reason: SCOPE_REFUSALS.UNRELATED };
}

module.exports = {
  KINDS,
  STATES,
  ABSTENTIONS,
  SCOPE_REFUSALS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  ensureSchema,
  indexProject,
  search,
  authorizeScope,
  _internal,
  DOC_COLUMNS,
  _isAsking,
  _askedAbout,
  _visible,
  _gate,
  _noMatch,
  _lexical,
  _byStanding,
  _promoted,
  _toResult,
  _matchExpression,
  _mentionedEntities,
  _stripEntities
};
