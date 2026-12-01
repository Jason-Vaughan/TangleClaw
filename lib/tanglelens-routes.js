'use strict';

/**
 * HTTP mount for the TangleLens grounded query API (#3428).
 *
 * Three routes, all absent from the static public export:
 * `GET /api/v6/tanglelens/reports`,
 * `GET /api/v6/tanglelens/reports/:id/context`,
 * `POST /api/v6/tanglelens/query`.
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
}

module.exports = {
  liveDemoTokenMatches,
  staticExportHits,
  register
};
