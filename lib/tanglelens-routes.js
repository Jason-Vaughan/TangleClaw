'use strict';

/**
 * HTTP mount for the TangleLens grounded query API (#3428).
 *
 * Routes, all absent from the static public export:
 * `GET /api/v6/tanglelens/reports`,
 * `GET /api/v6/tanglelens/reports/:id/context`,
 * `POST /api/v6/tanglelens/query`,
 * `GET /api/v6/tanglelens/stage-state`,
 * `POST /api/v6/tanglelens/stage-state`.
 *
 * The stage pair is an in-memory relay for the audience window (#3430).
 * It keeps the latest public snapshot only. Speaker notes and talk-track
 * cues are not stored. Nothing is written to disk.
 *
 * A caller is admitted only as a signed-in operator (`resolveAccess` kind
 * `operator`) or by presenting the configured live-demo token in
 * `x-tangleclaw-live-demo`. The token is compared in constant time and an
 * empty configuration never matches.
 *
 * @module lib/tanglelens-routes
 */

const crypto = require('node:crypto');
const engine = require('./tanglelens-engine');

/** Header a live-demo client presents. It is not a browser cookie. */
const LIVE_DEMO_HEADER = 'x-tangleclaw-live-demo';

/**
 * Constant-time match of a presented live-demo token.
 * A missing or short expected token never admits anyone.
 * @param {string} presented
 * @param {string} expected
 * @returns {boolean}
 */
function liveDemoTokenMatches(presented, expected) {
  if (typeof expected !== 'string' || expected.length < 16) return false;
  const given = Buffer.from(String(presented || ''));
  const want = Buffer.from(expected);
  if (given.length !== want.length) {
    crypto.timingSafeEqual(want, want);
    return false;
  }
  return crypto.timingSafeEqual(given, want);
}

/**
 * Whether this caller may read TangleLens.
 * @param {object} req - Request with `headers`. `resolveAccess` decides the operator.
 * @param {{resolveAccess: function(object): {kind?: string}, liveDemoToken?: string}} options
 * @returns {{ok: true, audience: string}|{ok: false, status: number, code: string, message: string}}
 */
function admitCaller(req, options) {
  const headers = (req && req.headers) || {};
  if (liveDemoTokenMatches(headers[LIVE_DEMO_HEADER], options.liveDemoToken || '')) {
    return { ok: true, audience: 'live-demo' };
  }
  let access = null;
  try {
    access = options.resolveAccess(req);
  } catch {
    access = null;
  }
  if (access && access.kind === 'operator') return { ok: true, audience: 'operator' };
  return {
    ok: false,
    status: 401,
    code: 'TANGLELENS_AUTH_REQUIRED',
    message: 'TangleLens report queries are limited to a signed-in operator or a configured live-demo client.'
  };
}

/**
 * Static-export targets that would publish this API. The list is empty when
 * none of the targets name TangleLens or its route prefix.
 * @param {Array<{name?: string, publicPath?: string, relativePath?: string}>} targets
 * @returns {object[]}
 */
function staticExportHits(targets) {
  const list = Array.isArray(targets) ? targets : [];
  return list.filter((target) => {
    const blob = `${target && target.name} ${target && target.publicPath} ${target && target.relativePath}`;
    return blob.includes('tanglelens') || blob.includes('/api/v6/tanglelens');
  });
}

/** Largest accepted stage POST, matching the query route's body cap. */
const STAGE_MAX_BODY_BYTES = 64 * 1024;

/** How many scenes, chart points, and citations one snapshot may carry. */
const STAGE_MAX_SCENES = 24;
const STAGE_MAX_POINTS = 32;
const STAGE_MAX_CITATIONS = 12;

/** Comment frame interval for a stage event stream. */
const STAGE_HEARTBEAT_MS = 15000;

const STAGE_STATUSES = new Set(['verified', 'inferred', 'unverified']);

/**
 * Clamp a caller string. Non-strings become empty.
 * @param {*} value
 * @param {number} max
 * @returns {string}
 */
function clip(value, max) {
  if (value == null || typeof value === 'object') return '';
  return String(value).slice(0, max);
}

/**
 * A finite number, or 0 when the caller did not send one.
 * @param {*} value
 * @returns {number}
 */
function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

/**
 * An audience citation URL. File, loopback, and non-http targets become empty
 * so a shared snapshot cannot carry a local path.
 * @param {*} value
 * @returns {string}
 */
function publicHttpUrl(value) {
  const text = clip(value, 500);
  if (!/^https?:\/\//i.test(text)) return '';
  if (/^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::|\/|$)/i.test(text)) return '';
  return text;
}

/**
 * @param {*} point
 * @returns {{key: string, label: string, value: number}}
 */
function sanitizePoint(point) {
  return {
    key: clip(point && point.key, 80),
    label: clip(point && point.label, 200),
    value: finiteNumber(point && point.value)
  };
}

/**
 * @param {*} citation
 * @returns {{evidenceId: string, type: string, label: string, url: string}}
 */
function sanitizeCitation(citation) {
  return {
    evidenceId: clip(citation && citation.evidenceId, 120),
    type: clip(citation && citation.type, 40),
    label: clip(citation && citation.label, 200),
    url: publicHttpUrl(citation && citation.url)
  };
}

/**
 * @param {*} chart
 * @returns {object}
 */
function sanitizeChart(chart) {
  const source = chart && typeof chart === 'object' && !Array.isArray(chart) ? chart : {};
  const points = (list) => (Array.isArray(list) ? list.slice(0, STAGE_MAX_POINTS).map(sanitizePoint) : []);
  return {
    id: clip(source.id, 80),
    kind: source.kind === 'architecture' ? 'architecture' : 'bars',
    caption: clip(source.caption, 300),
    series: points(source.series),
    nodes: points(source.nodes)
  };
}

/**
 * One scene safe for the audience window. Notes and cues are not copied.
 * @param {*} scene
 * @returns {object}
 */
function sanitizeScene(scene) {
  const source = scene && typeof scene === 'object' && !Array.isArray(scene) ? scene : {};
  const status = STAGE_STATUSES.has(source.epistemicStatus) ? source.epistemicStatus : 'unverified';
  return {
    id: clip(source.id, 80),
    title: clip(source.title, 200),
    headline: clip(source.headline, 300),
    chart: sanitizeChart(source.chart),
    answer: clip(source.answer, 2000),
    citations: Array.isArray(source.citations) ? source.citations.slice(0, STAGE_MAX_CITATIONS).map(sanitizeCitation) : [],
    epistemicStatus: status
  };
}

/**
 * @param {*} spotlight
 * @returns {object|null}
 */
function sanitizeSpotlight(spotlight) {
  if (!spotlight || typeof spotlight !== 'object' || Array.isArray(spotlight)) return null;
  const key = clip(spotlight.key, 80);
  if (!key) return null;
  return {
    chartId: clip(spotlight.chartId, 80),
    key,
    caption: clip(spotlight.caption, 300)
  };
}

/**
 * @param {*} answer
 * @returns {object|null}
 */
function sanitizePushedAnswer(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  const text = clip(answer.text, 2000);
  if (!text) return null;
  const status = STAGE_STATUSES.has(answer.epistemicStatus) ? answer.epistemicStatus : 'unverified';
  return {
    text,
    citations: Array.isArray(answer.citations) ? answer.citations.slice(0, STAGE_MAX_CITATIONS).map(sanitizeCitation) : [],
    epistemicStatus: status
  };
}

/**
 * The public stage snapshot. Caller revision, notes, and cues are dropped.
 * The server writes `revision` after this returns.
 * @param {*} input
 * @returns {object}
 */
function sanitizeStageState(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const scenes = Array.isArray(source.scenes) ? source.scenes.slice(0, STAGE_MAX_SCENES).map(sanitizeScene) : [];
  let sceneIndex = Number.isFinite(Number(source.sceneIndex)) ? Math.floor(Number(source.sceneIndex)) : 0;
  if (sceneIndex < 0) sceneIndex = 0;
  if (scenes.length === 0) sceneIndex = 0;
  else if (sceneIndex >= scenes.length) sceneIndex = scenes.length - 1;
  return {
    sceneIndex,
    spotlight: sanitizeSpotlight(source.spotlight),
    pushedAnswer: sanitizePushedAnswer(source.pushedAnswer),
    scenes
  };
}

/**
 * One SSE frame. `data` is a single JSON line whose `state` is the snapshot.
 * @param {{revision: number, state: object}} snapshot
 * @returns {string}
 */
function stageFrame(snapshot) {
  return `event: stage\ndata: ${JSON.stringify({ revision: snapshot.revision, state: snapshot.state })}\n\n`;
}

/**
 * Whether this GET wants the event stream rather than one JSON snapshot.
 * @param {object} req
 * @returns {boolean}
 */
function wantsStageStream(req) {
  const headers = (req && req.headers) || {};
  const accept = headers.accept || headers.Accept || '';
  return String(accept).includes('text/event-stream');
}

/**
 * Process-local stage relay. Each `register` call owns one.
 * @returns {{publish: function(object): object, current: function(): object|null, subscribe: function(function): function(): void}}
 */
function createStageRelay() {
  let revision = 0;
  /** @type {{revision: number, state: object}|null} */
  let snapshot = null;
  const listeners = new Set();
  return {
    /**
     * Store a sanitized snapshot and tell listeners. The caller's revision
     * is ignored; the stored revision is the next server value.
     * @param {object} incoming
     * @returns {{revision: number, state: object}}
     */
    publish(incoming) {
      revision += 1;
      const state = sanitizeStageState(incoming);
      state.revision = revision;
      snapshot = { revision, state };
      for (const listener of listeners) {
        try { listener(snapshot); } catch { /* one listener cannot fail the post */ }
      }
      return snapshot;
    },
    /**
     * @returns {{revision: number, state: object}|null}
     */
    current() {
      return snapshot;
    },
    /**
     * @param {function} listener
     * @returns {function(): void}
     */
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }
  };
}

/**
 * Serve the stage relay as `text/event-stream`. Sends the current snapshot,
 * then each later one, and a heartbeat comment. Closes the listener when
 * the request does.
 * @param {object} req
 * @param {object} res
 * @param {ReturnType<typeof createStageRelay>} relay
 * @returns {void}
 */
function openStageStream(req, res, relay) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  let open = true;
  /**
   * @returns {void}
   */
  function cleanup() {
    if (!open) return;
    open = false;
    clearInterval(timer);
    unsubscribe();
  }
  /**
   * @param {string} chunk
   * @returns {void}
   */
  function write(chunk) {
    if (!open) return;
    try {
      res.write(chunk);
    } catch {
      cleanup();
    }
  }
  const unsubscribe = relay.subscribe((next) => write(stageFrame(next)));
  const timer = setInterval(() => write(': heartbeat\n\n'), STAGE_HEARTBEAT_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  if (req && typeof req.on === 'function') req.on('close', cleanup);
  if (typeof res.on === 'function') {
    res.on('close', cleanup);
    res.on('error', cleanup);
  }
  write(': stage stream\n\n');
  const current = relay.current();
  if (current) write(stageFrame(current));
}

/**
 * Index cache for one reports root. Rebuilt when the tree signature changes.
 * @param {string} reportsRoot
 * @param {string} repo
 * @returns {function(): {reports: object[], evidence: object[]}}
 */
function cachedIndex(reportsRoot, repo) {
  let signature = '';
  let index = { reports: [], evidence: [] };
  return () => {
    const next = engine.treeSignature(reportsRoot);
    if (next !== signature) {
      index = engine.buildIndex(reportsRoot, { repo });
      signature = next;
    }
    return index;
  };
}

/**
 * Register the three TangleLens routes on the shared kernel.
 * @param {object} options
 * @param {function} options.route - `lib/routes/_kernel.js#route`
 * @param {function} options.jsonResponse
 * @param {function} options.errorResponse
 * @param {function} options.resolveAccess - Returns `{kind: 'operator'}` for an admitted operator.
 * @param {string} options.reportsRoot - Directory of sprint-report artifacts (`docs/reports`).
 * @param {string} [options.liveDemoToken] - Shared secret for live-demo clients. Empty disables that path.
 * @param {string} [options.repo] - `owner/name` used in citation URLs.
 * @returns {void}
 */
function register(options) {
  const jsonResponse = options.jsonResponse;
  const errorResponse = options.errorResponse;
  const current = cachedIndex(options.reportsRoot, options.repo);
  const stage = createStageRelay();
  const guard = (req, res) => {
    const verdict = admitCaller(req, options);
    if (verdict.ok) return true;
    errorResponse(res, verdict.status, verdict.message, verdict.code);
    return false;
  };
  options.route('GET', '/api/v6/tanglelens/reports', (req, res) => {
    if (!guard(req, res)) return;
    const index = current();
    jsonResponse(res, 200, { reports: index.reports });
  });
  options.route('GET', '/api/v6/tanglelens/reports/:id/context', (req, res, params) => {
    if (!guard(req, res)) return;
    const context = engine.reportContext(current(), params.id);
    if (!context) {
      errorResponse(res, 404, 'No indexed report with that id', 'REPORT_NOT_FOUND');
      return;
    }
    jsonResponse(res, 200, context);
  });
  options.route('POST', '/api/v6/tanglelens/query', (req, res, _params, body) => {
    if (!guard(req, res)) return;
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const result = engine.query(current(), payload);
    if (!result.ok) {
      errorResponse(res, result.status, result.message, result.code);
      return;
    }
    jsonResponse(res, 200, result.body);
  }, { maxBodySize: 64 * 1024 });
  options.route('GET', '/api/v6/tanglelens/stage-state', (req, res) => {
    if (!guard(req, res)) return;
    if (wantsStageStream(req)) {
      openStageStream(req, res, stage);
      return;
    }
    jsonResponse(res, 200, stage.current() || { revision: 0, state: null });
  });
  options.route('POST', '/api/v6/tanglelens/stage-state', (req, res, _params, body) => {
    if (!guard(req, res)) return;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
      errorResponse(res, 400, 'stage state must be an object', 'STAGE_INVALID');
      return;
    }
    let measured = 0;
    try {
      measured = Buffer.byteLength(JSON.stringify(body));
    } catch {
      errorResponse(res, 400, 'stage state must be an object', 'STAGE_INVALID');
      return;
    }
    if (measured > STAGE_MAX_BODY_BYTES) {
      errorResponse(res, 413, 'stage state exceeds the size limit', 'STAGE_TOO_LARGE');
      return;
    }
    jsonResponse(res, 200, stage.publish(body.state));
  }, { maxBodySize: STAGE_MAX_BODY_BYTES });
}

module.exports = {
  liveDemoTokenMatches,
  staticExportHits,
  register
};
