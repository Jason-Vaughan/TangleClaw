'use strict';
/**
 * Optional recall by meaning for `tc history search` (#3700 Phase 2). Phase 1
 * (`lib/history-search.js`) finds records that hold the query's words. This
 * module, when the operator has set up a local embedding endpoint, also finds
 * records that say the same thing in other words, follows one typed link from
 * the best of them, and goes from a replaced record to the one in force.
 *
 * Off by default, and then {@link recall} is Phase 1's `search`, unchanged:
 * no request, no table, no extra field. It is turned on in `config.json`:
 *
 *   "historyRecall": { "enabled": true, "endpoint": "http://localhost:11434/api/embed", "model": "nomic-embed-text" }
 *
 * What a reader can rely on:
 * - **History stays on the operator's machines.** The endpoint must be this
 *   machine or a private or tailnet address ({@link readSettings}), redirects
 *   are refused, and only the index's own text is sent, which `secret-scan`
 *   has already redacted.
 * - **An endpoint that is down costs the extra recall, never the search.** The
 *   answer is then Phase 1's, with `recall.reason` saying why.
 * - **Abstention survives, and says which kind.** A number or name no record in
 *   scope holds abstains as `absent-entity`, before any request is made. One
 *   that is recorded, with nothing on the rest of the question, abstains as
 *   `absent-attribute`. Neither depends on likeness: how alike a paraphrase
 *   must be is `minSimilarity`, or `minSimilarityAlone` when no word matches.
 * - **A linked record can reach the page.** It may hold no word of the query,
 *   so it is never asked for a score of its own: Phase 1's promotion gives it
 *   half its seed's, and a page of three or more keeps a place for the best one.
 * - **A plain look-up is not expanded.** Asked only for a name, the records
 *   that hold it are the answer, and what they link to is noise.
 * - **Replacement is not relevance.** `superseded_by` is never a general link;
 *   it leads from a replaced record that fits the query to the one in force,
 *   however much better the old wording matches.
 *
 * There is no reranking model.
 *
 * Credit: the retrieval ideas (superseded-by lineage, one-hop expansion with an
 * entity gate) and the evaluation method (gate rate, hop-applied rate, rank
 * churn) are Anton Dziatkovskii's, from `sqlite-graph-memory`:
 * https://doi.org/10.5281/zenodo.22639718, https://doi.org/10.5281/zenodo.24497428 (v0.5),
 * https://pypi.org/project/sqlite-graph-memory/, https://github.com/tonydzi/sqlite-graph-memory.
 * This is a clean-room implementation, written from the published description;
 * {@link METRICS} states what each rate means here.
 */

const net = require('node:net');
const { createLogger } = require('./logger');
const secretScan = require('./secret-scan');
const historySearch = require('./history-search');
const historyEntities = require('./history-entities');

const log = createLogger('history-recall');

/** Why the answer is Phase 1's although recall is turned on. */
const REASONS = Object.freeze({
  BAD_SETTINGS: 'bad-settings',
  ENDPOINT_UNAVAILABLE: 'endpoint-unavailable'
});

/** How a result was found, in the order a result lists them. */
const FOUND_BY = Object.freeze({ TEXT: 'text', MEANING: 'meaning', LINEAGE: 'lineage', LINK: 'link' });

/** What each running rate means, over the searches ranked since the server started. */
const METRICS = Object.freeze({
  gateRate: 'share of searches where the entity gate held back general link expansion',
  hopAppliedRate: 'share of searches where at least one linked record entered the page',
  rankChurn: 'share of searches whose page is not the same, in the same order, as without expansion'
});

/** The settings an operator may leave out. */
const DEFAULTS = Object.freeze({ minSimilarity: 0.5, minSimilarityAlone: 0.65 });

/** Rank fusion's constant: how slowly a list's vote fades with rank. */
const RRF_K = 60;

/** Internal knobs, injectable for tests. */
const _internal = {
  fetch: (...args) => globalThis.fetch(...args),
  now: () => Date.now(),
  // A search waits this long for its own query; a background batch may take longer.
  queryTimeoutMs: 3000,
  batchTimeoutMs: 30000,
  // After a failure, searches skip the endpoint for this long instead of each waiting for it.
  coolDownMs: 60000,
  batchSize: 32,
  // Batches in one background run; the next search starts the next run.
  maxBatches: 500,
  // Characters of a record that are sent: a small model reads about this much.
  maxInputChars: 2000,
  // Vectors compared before the server's thread is given back.
  scanPage: 500
};

/** Endpoint → the time before which it is not asked again. */
const _coolUntil = new Map();
/** The background runs in progress, by project id. */
const _filling = new Map();
/** Sums behind the running rates. */
const _totals = { searches: 0, gated: 0, hopApplied: 0, churned: 0 };
/** Handles whose vector table this module has already ensured. */
const _ensured = new WeakSet();

/** An endpoint that refused or could not be used; `status` is its HTTP status, if it gave one. */
class EndpointError extends Error {
  /**
   * @param {string} message
   * @param {number|null} [status]
   */
  constructor(message, status = null) {
    super(message);
    this.name = 'EndpointError';
    this.status = status;
  }
}

/**
 * Whether a host is one of the operator's own: loopback, a private or
 * carrier-grade (tailnet) address, a bare machine name, or a name under a
 * suffix that is never public.
 * @param {string} hostname - As `URL#hostname` gives it
 * @returns {boolean}
 */
function _isOwnHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(host)) return host === '::1' || /^f[cd]/.test(host);
  return /^[a-z0-9_-]+$/.test(host) || /\.(?:local|internal|ts\.net|home\.arpa|localhost)$/.test(host);
}

/**
 * Read the `historyRecall` setting.
 * @param {object|null|undefined} raw - The setting as `config.json` holds it
 * @returns {{enabled: boolean, error?: string, endpoint?: string, model?: string, minSimilarity?: number, minSimilarityAlone?: number, poolSize?: number}}
 *   `enabled` false when it is absent or off; `error` when it is on and cannot be used
 */
function readSettings(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return { enabled: false };
  const bad = (error) => ({ enabled: true, error });
  let url;
  try {
    url = new URL(raw.endpoint);
  } catch {
    return bad('historyRecall.endpoint is not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return bad('historyRecall.endpoint must be an http or https URL');
  if (url.username || url.password) return bad('historyRecall.endpoint must not hold a user name or password');
  if (!_isOwnHost(url.hostname)) return bad('historyRecall.endpoint must be this machine or a private or tailnet address');
  if (typeof raw.model !== 'string' || !raw.model.trim()) return bad('historyRecall.model must name an embedding model');
  const settings = { enabled: true, endpoint: url.href, model: raw.model.trim() };
  for (const key of Object.keys(DEFAULTS)) {
    const value = raw[key] === undefined ? DEFAULTS[key] : raw[key];
    if (typeof value !== 'number' || !(value >= 0 && value <= 1)) return bad(`historyRecall.${key} must be a number from 0 to 1`);
    settings[key] = value;
  }
  if (raw.poolSize !== undefined) {
    if (!Number.isInteger(raw.poolSize) || raw.poolSize < 1 || raw.poolSize > historySearch.MAX_LIMIT) return bad(`historyRecall.poolSize must be a whole number from 1 to ${historySearch.MAX_LIMIT}`);
    settings.poolSize = raw.poolSize;
  }
  if (settings.minSimilarityAlone < settings.minSimilarity) return bad('historyRecall.minSimilarityAlone must not be below minSimilarity');
  return settings;
}

/**
 * Create the vector table if it does not exist. A vector goes when its record
 * does, so a deleted conversation event leaves none behind.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {void}
 */
function ensureSchema(db) {
  if (_ensured.has(db)) return;
  historySearch.ensureSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS history_vectors (
      doc_id      INTEGER PRIMARY KEY,
      model       TEXT    NOT NULL,
      dim         INTEGER NOT NULL,
      fingerprint TEXT    NOT NULL,
      vector      BLOB    NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS history_vectors_ad AFTER DELETE ON history_docs BEGIN
      DELETE FROM history_vectors WHERE doc_id = old.id;
    END;
  `);
  _ensured.add(db);
}

/**
 * Scale a vector to length one, so that a dot product is the cosine.
 * @param {unknown} values
 * @returns {Float32Array}
 */
function _unit(values) {
  if (!Array.isArray(values) || values.length === 0 || !values.every(Number.isFinite)) throw new EndpointError('the endpoint returned something that is not a vector');
  const length = Math.hypot(...values);
  if (!(length > 0)) throw new EndpointError('the endpoint returned an empty vector');
  return Float32Array.from(values, (v) => v / length);
}

/**
 * Ask the endpoint for one vector per text. Both common answers are read:
 * Ollama's `{embeddings: [[…]]}` and the OpenAI-style `{data: [{index, embedding}]}`.
 * @param {{endpoint: string, model: string}} settings
 * @param {string[]} texts
 * @param {number} timeoutMs
 * @returns {Promise<Float32Array[]>}
 */
async function _embed(settings, texts, timeoutMs) {
  let body;
  try {
    const res = await _internal.fetch(settings.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: settings.model, input: texts }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) throw new EndpointError(`the endpoint answered HTTP ${res.status}`, res.status);
    body = await res.json();
  } catch (err) {
    if (err instanceof EndpointError) throw err;
    throw new EndpointError(err.name === 'TimeoutError' ? 'the endpoint did not answer in time' : 'the endpoint could not be reached or read');
  }
  let vectors = null;
  if (body && Array.isArray(body.embeddings)) vectors = body.embeddings;
  else if (body && Array.isArray(body.data)) {
    vectors = [...body.data].sort((a, b) => (a && a.index || 0) - (b && b.index || 0)).map((d) => d && d.embedding);
  }
  if (!vectors || vectors.length !== texts.length) throw new EndpointError('the endpoint did not return one vector per text');
  return vectors.map(_unit);
}

/**
 * Records of a project with no usable vector: none yet, one of an older text,
 * or one from another model. Newest first, so recent history is ready soonest.
 * A record the endpoint refused is kept with `dim` 0 and is not asked for
 * again until its text or the model changes.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @param {{model: string}} settings
 * @param {number} dim - The model's vector length
 * @returns {Array<{id: number, title: string, body: string, fingerprint: string}>}
 */
function _pending(db, projectId, settings, dim) {
  return db.prepare(`SELECT d.id, d.title, d.body, d.fingerprint FROM history_docs d LEFT JOIN history_vectors v ON v.doc_id = d.id
    WHERE d.project_id = ? AND (v.doc_id IS NULL OR v.model <> ? OR v.fingerprint <> d.fingerprint OR v.dim NOT IN (0, ?))
    ORDER BY d.id DESC LIMIT ?`).all(projectId, settings.model, dim, _internal.batchSize);
}

/**
 * Store one record's vector; null marks a record the endpoint refused.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{model: string}} settings
 * @param {{id: number, fingerprint: string}} doc
 * @param {Float32Array|null} vector
 * @returns {void}
 */
function _store(db, settings, doc, vector) {
  const bytes = vector ? new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength) : new Uint8Array(0);
  // The record may have gone while the endpoint was working; then nothing is stored.
  db.prepare(`INSERT INTO history_vectors (doc_id, model, dim, fingerprint, vector)
    SELECT id, ?, ?, ?, ? FROM history_docs WHERE id = ?
    ON CONFLICT(doc_id) DO UPDATE SET model = excluded.model, dim = excluded.dim, fingerprint = excluded.fingerprint, vector = excluded.vector`)
    .run(settings.model, vector ? vector.length : 0, doc.fingerprint, bytes, doc.id);
}

/**
 * Embed one batch. When the endpoint refuses the batch for what is in it, its
 * records are sent one at a time, so one record cannot hold back the rest.
 * If every one is refused the fault is not in a record: nothing is marked.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} settings
 * @param {Array<{id: number, title: string, body: string, fingerprint: string}>} docs
 * @returns {Promise<void>}
 */
async function _embedBatch(db, settings, docs) {
  const input = (doc) => `${doc.title}\n${doc.body}`.slice(0, _internal.maxInputChars);
  try {
    const vectors = await _embed(settings, docs.map(input), _internal.batchTimeoutMs);
    docs.forEach((doc, i) => _store(db, settings, doc, vectors[i]));
    return;
  } catch (err) {
    if (![400, 413, 422].includes(err.status)) throw err;
  }
  const refused = [];
  for (const doc of docs) {
    try {
      const [vector] = await _embed(settings, [input(doc)], _internal.batchTimeoutMs);
      _store(db, settings, doc, vector);
    } catch (err) {
      if (![400, 413, 422].includes(err.status)) throw err;
      refused.push(doc);
    }
  }
  if (refused.length === docs.length) throw new EndpointError('the endpoint refused every record of a batch', 400);
  for (const doc of refused) _store(db, settings, doc, null);
}

/**
 * Embed a project's records in the background, one run per project at a time.
 * Never throws: a failure ends the run, and a later search starts another.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} projectId
 * @param {object} settings
 * @param {number} dim
 * @returns {Promise<void>} Settles when the run ends
 */
function _fill(db, projectId, settings, dim) {
  if (_filling.has(projectId)) return _filling.get(projectId);
  const run = (async () => {
    try {
      for (let i = 0; i < _internal.maxBatches; i++) {
        const docs = _pending(db, projectId, settings, dim);
        if (docs.length === 0) return;
        await _embedBatch(db, settings, docs);
      }
    } catch (err) {
      log.warn('history recall stopped embedding records', { project: projectId, error: err.message });
    }
  })();
  // Registered first and removed after: a run with nothing to do has already
  // ended here, and removing it from inside would leave it registered for good.
  _filling.set(projectId, run);
  return run.finally(() => _filling.delete(projectId));
}

/**
 * How many candidates to take from one list: a small history takes few, or
 * the unrelated half of it would crowd the linked records out. The
 * `poolSize` setting replaces this.
 * @param {number} records - Records in scope
 * @returns {number}
 */
function _poolSize(records) {
  return Math.min(60, Math.max(10, Math.ceil(Math.sqrt(records))));
}

/**
 * The records nearest the query, most alike first: up to `size` that may be
 * shown and, so that they do not take those places, up to `size` more that
 * were replaced and lead to the ones in force. The thread is given back
 * between pages, so a long history never holds the server.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} settings
 * @param {Float32Array} queryVector
 * @param {{projectIds: number[], visible: {sql: string, params: Array<number|string>}}} scope
 * @param {number} size
 * @returns {Promise<Array<{id: number, similarity: number, replaced: boolean}>>}
 */
async function _nearest(db, settings, queryVector, { projectIds, visible }, size) {
  const page = db.prepare(`SELECT v.doc_id AS id, v.vector, d.state, (${visible.sql}) AS shown FROM history_vectors v JOIN history_docs d ON d.id = v.doc_id
    WHERE v.doc_id > ? AND v.model = ? AND v.dim = ? AND v.fingerprint = d.fingerprint
      AND d.project_id IN (${projectIds.map(() => '?').join(', ')}) ORDER BY v.doc_id LIMIT ?`);
  const found = [];
  for (let after = 0; ;) {
    const rows = page.all(...visible.params, after, settings.model, queryVector.length, ...projectIds, _internal.scanPage);
    for (const row of rows) {
      const bytes = row.vector;
      const vector = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      let similarity = 0;
      for (let i = 0; i < vector.length; i++) similarity += vector[i] * queryVector[i];
      if (similarity >= settings.minSimilarity) found.push({ id: row.id, similarity, shown: row.shown === 1, replaced: row.state === 'superseded' });
    }
    if (rows.length < _internal.scanPage) break;
    after = rows[rows.length - 1].id;
    await new Promise((resolve) => setImmediate(resolve));
  }
  found.sort((a, b) => b.similarity - a.similarity || b.id - a.id);
  const left = { shown: size, hidden: size };
  return found.filter((f) => (f.shown ? left.shown-- > 0 : f.replaced && left.hidden-- > 0));
}

/**
 * The record in force after a replaced one: along `superseded_by` to its end.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {number|null} Null when the chain leads to no record, or in a circle
 */
function _successor(db, id) {
  const next = db.prepare(`SELECT n.id, n.state FROM history_docs o
    JOIN history_docs n ON n.project_id = o.project_id AND n.kind = o.kind AND n.ref = o.superseded_by WHERE o.id = ?`);
  const passed = new Set([id]);
  for (let row = next.get(id); row && !passed.has(row.id); row = next.get(row.id)) {
    if (row.state !== 'superseded') return row.id;
    passed.add(row.id);
  }
  return null;
}

/**
 * Put the ranked lists together. Each list gives a record 1 / (60 + its rank),
 * so a word score and a likeness, which share no scale, are never compared.
 * The sums are then spread from 1 (best) to 0 (last): unspread, the last of a
 * list keeps most of the first one's score, and half a seed's would never beat it.
 * @param {Array<Array<{id: number, by: string}>>} lists
 * @returns {Map<number, {score: number, foundBy: string[]}>}
 */
function _fuse(lists) {
  const scored = new Map();
  for (const list of lists) {
    list.forEach(({ id, by }, i) => {
      const entry = scored.get(id) || { score: 0, foundBy: [] };
      entry.score += 1 / (RRF_K + i + 1);
      if (!entry.foundBy.includes(by)) entry.foundBy.push(by);
      scored.set(id, entry);
    });
  }
  const sums = [...scored.values()].map((e) => e.score);
  const low = Math.min(...sums);
  const span = Math.max(...sums) - low;
  for (const entry of scored.values()) entry.score = span > 0 ? (entry.score - low) / span : 1;
  return scored;
}

/**
 * Order the candidates into one page, as Phase 1 orders its own. A page of
 * three or more keeps a fifth of its places, at least one, for records found
 * only by a link; they take the last places when they did not earn a higher one.
 * @param {Map<number, {row: {state: string}, score: number, own: number, hop: number}>} candidates
 * @param {number} limit
 * @returns {number[]} Record ids
 */
function _page(candidates, limit) {
  const order = [...candidates.keys()].sort((a, b) => historySearch._byStanding(candidates.get(a), candidates.get(b)) || b - a);
  const page = order.slice(0, limit);
  const onlyLinked = (id) => candidates.get(id).hop === 1;
  const places = limit >= 3 ? Math.max(1, Math.floor(limit / 5)) : 0;
  const missing = order.slice(limit).filter(onlyLinked).slice(0, Math.max(0, places - page.filter(onlyLinked).length));
  if (missing.length === 0) return page;
  const kept = page.filter((id) => !onlyLinked(id));
  const dropped = new Set(kept.slice(kept.length - missing.length));
  return [...page.filter((id) => !dropped.has(id)), ...missing];
}

/**
 * Count one ranked search into the running rates and return them.
 * @param {{gated: boolean, hopApplied: boolean, churned: boolean}} one
 * @returns {{searches: number, gateRate: number, hopAppliedRate: number, rankChurn: number}}
 */
function _measure(one) {
  _totals.searches++;
  if (one.gated) _totals.gated++;
  if (one.hopApplied) _totals.hopApplied++;
  if (one.churned) _totals.churned++;
  const share = (n) => Math.round((n / _totals.searches) * 1000) / 1000;
  return { searches: _totals.searches, gateRate: share(_totals.gated), hopAppliedRate: share(_totals.hopApplied), rankChurn: share(_totals.churned) };
}

/**
 * Embed the query, unless the endpoint failed a moment ago.
 * @param {object} settings
 * @param {string} query
 * @returns {Promise<Float32Array>}
 */
async function _queryVector(settings, query) {
  if ((_coolUntil.get(settings.endpoint) || 0) > _internal.now()) throw new EndpointError('the endpoint failed less than a minute ago and is not asked again yet');
  try {
    // A query may hold a pasted secret, which the index would never have stored.
    const [vector] = await _embed(settings, [secretScan.redactText(query).text.slice(0, _internal.maxInputChars)], _internal.queryTimeoutMs);
    _coolUntil.delete(settings.endpoint);
    return vector;
  } catch (err) {
    _coolUntil.set(settings.endpoint, _internal.now() + _internal.coolDownMs);
    throw err;
  }
}

/**
 * Turn one ranked list of records into candidates: a replaced record is
 * preceded by the one in force, which so takes its rank and stays above it.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<{id: number, replaced: boolean}>} ranked - Best first
 * @param {string} by - How the list found its records
 * @returns {Array<{id: number, by: string}>} Each record once
 */
function _withLineage(db, ranked, by) {
  const list = new Map();
  for (const { id, replaced } of ranked) {
    const inForce = replaced ? _successor(db, id) : null;
    if (inForce && !list.has(inForce)) list.set(inForce, FOUND_BY.LINEAGE);
    if (!list.has(id) || list.get(id) === FOUND_BY.LINEAGE) list.set(id, by);
  }
  return [...list].map(([id, how]) => ({ id, by: how }));
}

/**
 * Gather the ranked candidate lists for one query.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{expression: string, settings: object, scope: {projectIds: number[], visible: object}, queryVector: Float32Array, size: number}} q
 * @returns {Promise<{text: Array<{id: number, by: string}>, meaning: Array<{id: number, by: string}>, holding: object[], total: number, likeness: Map<number, number>}>}
 *   `holding` has the rows of `text` that may be shown, and `total` counts every such record that holds the words
 */
async function _candidates(db, { expression, settings, scope, queryVector, size }) {
  const { total, rows } = historySearch._lexical(db, expression, scope.visible);
  // The same words among replaced records, whatever their age: they lead to the ones in force.
  const everything = historySearch._visible({ projectIds: scope.projectIds, since: null, includeSuperseded: true });
  const replaced = historySearch._lexical(db, expression, { ...everything, sql: `${everything.sql} AND d.state = '${historySearch.STATES.SUPERSEDED}'` });
  const holding = rows.slice(0, size);
  const words = [...new Map([...holding, ...replaced.rows.slice(0, size)].map((row) => [row.id, row])).values()].sort((a, b) => a.rank - b.rank)
    .map((row) => ({ id: row.id, replaced: row.state === historySearch.STATES.SUPERSEDED }));
  const alike = await _nearest(db, settings, queryVector, scope, size);
  const supported = words.length > 0 || (alike.length > 0 && alike[0].similarity >= settings.minSimilarityAlone);
  return {
    text: _withLineage(db, words, FOUND_BY.TEXT),
    meaning: supported ? _withLineage(db, alike, FOUND_BY.MEANING) : [],
    holding,
    total,
    likeness: new Map(alike.map((n) => [n.id, n.similarity]))
  };
}

/**
 * Count the records in scope, and those with a vector that is ready to use.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number[]} projectIds
 * @param {string} model
 * @param {number} dim
 * @returns {{embedded: number, records: number}}
 */
function _coverage(db, projectIds, model, dim) {
  const inScope = `d.project_id IN (${projectIds.map(() => '?').join(', ')})`;
  return {
    embedded: db.prepare(`SELECT count(*) AS n FROM history_vectors v JOIN history_docs d ON d.id = v.doc_id
      WHERE ${inScope} AND v.model = ? AND v.dim = ? AND v.fingerprint = d.fingerprint`).get(...projectIds, model, dim).n,
    records: db.prepare(`SELECT count(*) AS n FROM history_docs d WHERE ${inScope}`).get(...projectIds).n
  };
}

/**
 * Search the index within the given projects, by words and, when the operator
 * set it up, by meaning, lineage and links. Takes `history-search.search`'s
 * options and answers in its shape. With recall on, the answer also has
 * `recall` (what was used, how much of the history has a vector, what
 * expansion did, the running rates) and each result has `foundBy`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} opts - `history-search.search`'s options
 * @param {object|null|undefined} setting - The `historyRecall` setting, as stored
 * @returns {Promise<object>}
 */
async function recall(db, opts, setting) {
  const settings = readSettings(setting);
  if (!settings.enabled) return historySearch.search(db, opts);
  const byWords = (reason, detail) => ({ ...historySearch.search(db, opts), recall: { used: false, reason, detail } });
  if (settings.error) return byWords(REASONS.BAD_SETTINGS, settings.error);

  const { names, lookupOnly } = historyEntities.readQuery(String(opts.query || ''));
  const { answer, expression: words, about, visible } = historySearch._gate(db, opts, names);
  const unanswered = Boolean(answer.abstained) && answer.abstained.reason === historySearch.ABSTENTIONS.ABSENT_ATTRIBUTE;
  if (answer.abstained && !unanswered) return answer;
  ensureSchema(db);
  let queryVector;
  try {
    queryVector = await _queryVector(settings, answer.query);
  } catch (err) {
    log.warn('history recall answered by words alone', { error: err.message });
    return byWords(REASONS.ENDPOINT_UNAVAILABLE, err.message);
  }

  // Where no record holds the rest of the question, holding the name in it is no support.
  const expression = unanswered ? about.join(' OR ') : words;
  const { projectIds, limit } = answer;
  const coverage = _coverage(db, projectIds, settings.model, queryVector.length);
  const size = settings.poolSize || _poolSize(coverage.records);
  const found = await _candidates(db, { expression, settings, scope: { projectIds, visible }, queryVector, size });

  const rows = new Map(found.holding.map((row) => [row.id, row]));
  const read = db.prepare(`SELECT ${historySearch.DOC_COLUMNS}, d.body FROM history_docs d WHERE d.id = ? AND ${visible.sql}`);
  const shown = (list) => list.filter(({ id }) => {
    const row = rows.get(id) || read.get(id, ...visible.params);
    if (row) rows.set(id, row);
    return Boolean(row);
  });
  const candidates = new Map([..._fuse([shown(found.text), shown(found.meaning)])]
    .map(([id, { score, foundBy }]) => [id, { row: rows.get(id), own: score, score, hop: 0, via: null, foundBy }]));
  const without = _page(candidates, limit);
  const seeds = lookupOnly ? [] : without.slice(0, historySearch._internal.hopSeeds).map((id) => rows.get(id));
  const linked = historySearch._promoted(db, seeds, candidates, visible);
  for (const [id, one] of linked) candidates.set(id, { ...one, foundBy: [...(one.foundBy || []), FOUND_BY.LINK] });
  const page = _page(candidates, limit);

  const added = page.filter((id) => linked.has(id) && !without.includes(id)).length;
  const churned = page.join() !== without.join();
  const report = {
    used: true,
    model: settings.model,
    coverage,
    gated: lookupOnly,
    hop: { linked: linked.size, added },
    churned,
    metrics: _measure({ gated: lookupOnly, hopApplied: added > 0, churned })
  };
  for (const projectId of projectIds) _fill(db, projectId, settings, queryVector.length);
  if (page.length === 0) return { ...(unanswered ? answer : historySearch._noMatch(answer)), recall: report };

  const results = page.map((id) => ({
    ...historySearch._toResult(db, candidates.get(id)),
    foundBy: candidates.get(id).foundBy,
    similarity: found.likeness.has(id) ? Math.round(found.likeness.get(id) * 1000) / 1000 : null
  }));
  // The cast matters: a JavaScript number binds as a real, and FTS5 then ignores the rowid condition.
  const holdsWords = db.prepare('SELECT 1 FROM history_docs_fts WHERE history_docs_fts MATCH ? AND rowid = CAST(? AS INTEGER)');
  const others = [...candidates.keys()].filter((id) => !holdsWords.get(expression, id)).length;
  return { ...answer, abstained: null, total: found.total + others, results, recall: report };
}

/**
 * Wait for the background runs in progress (tests).
 * @returns {Promise<void>}
 */
async function _settled() {
  while (_filling.size > 0) await Promise.all([..._filling.values()]);
}

/**
 * Forget cool-downs and running rates (tests).
 * @returns {void}
 */
function _reset() {
  _coolUntil.clear();
  Object.assign(_totals, { searches: 0, gated: 0, hopApplied: 0, churned: 0 });
}

module.exports = {
  METRICS,
  DEFAULTS,
  readSettings,
  recall,
  _internal,
  _poolSize,
  _fuse,
  _page,
  _settled,
  _reset
};
