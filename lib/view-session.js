'use strict';

/**
 * View-only sessions: a short look at two pages of a signed-in install, for a
 * check that a real page still renders after a release (#3836).
 *
 * A project's session asks, the signed-in operator approves with their
 * password, and the session that asked collects a cookie. The cookie is its own
 * kind (`tc_view`) with its own table. It is never a login session with fewer
 * rights, because a request with a login session is taken for the operator
 * everywhere (`lib/shared-docs-access.js`).
 *
 * This file is the rule and the cookie. It holds no database handle and no
 * response: `lib/store/view-access.js` keeps the rows, `lib/view-session-answers.js`
 * says what each read answers, and `server.js` applies {@link judge} before any
 * other check it makes about who is asking.
 *
 * A request that carries the cookie is a view request and nothing else,
 * whatever the cookie's value and whatever else it carries. An empty, unknown,
 * expired or repeated one is refused, never treated as absent: where no login
 * is in force, a browser without a session counts as the operator, so
 * "carry on without it" would turn a dead view session into full access.
 *
 * @module lib/view-session
 */

const crypto = require('node:crypto');
const { VIEW_COOKIE } = require('./auth-session');

const MINUTE_MS = 60 * 1000;

/** How long a collected session lasts. Use does not extend it. */
const SESSION_MS = 60 * MINUTE_MS;

/** How long an approval lasts, in minutes: what the panel offers first, and the most it accepts. */
const APPROVAL_MINUTES = Object.freeze({ DEFAULT: 60, MIN: 5, MAX: 12 * 60 });

/** How long a request waits for an answer before it lapses. */
const REQUEST_WAIT_MS = 12 * 60 * MINUTE_MS;

/** Longest reason a request may give. It is shown to the operator as plain text. */
const REASON_MAX = 200;

/** What a request may read from the API, by registered route pattern. A route not named here is refused. */
const API_ROUTES = Object.freeze([
  '/api/auth/me',
  '/api/version',
  '/api/health',
  '/api/server-info',
  '/api/config',
  '/api/system',
  '/api/system/health',
  '/api/update-status',
  '/api/projects',
  '/api/projects/:name',
  '/api/sessions/:project/status',
  '/api/engines',
  '/api/models/status',
  '/api/master/status'
]);

/**
 * What must never be added to {@link API_ROUTES}: credentials, what people and
 * agents wrote, and the ways into another service. A list of its own, so that
 * widening the first one by mistake fails a test instead of a review.
 */
const NEVER = Object.freeze([
  /^\/api\/service-token/,
  /^\/api\/auth\/(?!me$)/,
  /^\/api\/view-access/,
  /\/peek\b/,
  /conversation|transcript|\/chat\b/,
  /histor/,
  /clipboard/,
  /upload|attachment/,
  /shared-docs|ssot/,
  /rules/,
  /\/plans\b/,
  /openclaw/,
  /bridge/,
  /medusa/,
  /^\/api\/usage\/probe/
]);

/**
 * Every value the request sent for the view cookie, undecoded.
 * All of them, because a repeated cookie is refused rather than one picked.
 * @param {string|undefined} header - The raw `Cookie` header
 * @returns {string[]} Empty when the request carries no such cookie
 */
function cookieValues(header) {
  if (typeof header !== 'string') return [];
  const values = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    const name = (eq < 0 ? part : part.slice(0, eq)).trim();
    if (name === VIEW_COOKIE) values.push(eq < 0 ? '' : part.slice(eq + 1).trim());
  }
  return values;
}

/**
 * Whether a request is a view request: it carries the cookie, valid or not.
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
function isViewRequest(req) {
  return cookieValues(req && req.headers ? req.headers.cookie : undefined).length > 0;
}

/**
 * Take every other identity off a view request, so that nothing after this can
 * see a project, the Project Master, a service or a signed-in person in it.
 * @param {object} headers - `req.headers`, changed in place
 * @returns {void}
 */
function dropOtherIdentity(headers) {
  for (const name of Object.keys(headers)) {
    if (name === 'authorization' || name === 'cookie' || name === 'x-csrf-token'
      || name.startsWith('x-tangleclaw-')) delete headers[name];
  }
}

/**
 * Whether a view request may go on, and as which session.
 *
 * The refusal of a session that is over names the cookie, because every page is
 * refused while the browser holds it, the login included. Taking the cookie
 * away from here would be wrong: see the top of this file.
 * @param {object} asked
 * @param {string[]} asked.values - From {@link cookieValues}, not empty
 * @param {string} asked.method - Upper case
 * @param {boolean} asked.loginInForce - Whether the gate is `armed`: a login is asked of everybody
 * @param {(token: string) => (object|null)} asked.resolve - The live session a token names. A throw refuses.
 * @returns {{action: 'allow', session: object}|{action: 'refuse', status: 401|403, code: string, message: string, error?: string}}
 */
function judge({ values, method, loginInForce, resolve }) {
  const invalid = {
    action: 'refuse', status: 401, code: 'VIEW_SESSION_INVALID',
    message: 'This view-only session has ended or was never valid. Ask for a new one. '
      + `To sign in with this browser instead, delete the cookie "${VIEW_COOKIE}" for this address.`
  };
  // Where no login is in force there is nothing to view "instead of signing in".
  if (loginInForce !== true) return invalid;
  if (values.length !== 1 || !/^[0-9a-f]{64}$/.test(values[0])) return invalid;
  let session;
  try {
    session = resolve(values[0]);
  } catch (err) { // prawduct:allow prawduct/broad-except -- a store that cannot answer must refuse the request, whatever it threw
    return { ...invalid, error: err.message };
  }
  if (!session) return invalid;
  if (method !== 'GET' && method !== 'HEAD') return refusal();
  return { action: 'allow', session };
}

/**
 * The refusal of everything a view session may not do.
 * @returns {{action: 'refuse', status: 403, code: string, message: string}}
 */
function refusal() {
  return {
    action: 'refuse', status: 403, code: 'VIEW_ONLY',
    message: 'This is a view-only session. It can look at the dashboard and at session pages, and nothing else.'
  };
}

/**
 * Whether a path is one of the two pages. Files under `public/` are allowed as
 * well; whether a path is one is for the server to say.
 * @param {string} pathname
 * @returns {('/index.html'|'/session.html'|null)} The document that serves it
 */
function pageFor(pathname) {
  if (pathname === '/' || pathname === '/index.html') return '/index.html';
  return pathname === '/session.html' || /^\/session\/[^/]+$/.test(pathname) ? '/session.html' : null;
}

/**
 * The `Set-Cookie` value that hands a view session over. Host-only: no `Domain`.
 * `Strict`, unlike the login cookie, because nobody follows a link into it.
 * No `Max-Age`: the server knows when the session is over, and a browser that
 * dropped the cookie by itself would come back as one that never had it.
 * @param {string} token - The raw token
 * @param {boolean} secure - Whether the install is reached over https
 * @returns {string}
 */
function serializeCookie(token, secure) {
  return `${VIEW_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

/**
 * Whether two stored digests are the same, without telling how much of them is.
 * @param {*} a - 64 hex characters
 * @param {*} b - 64 hex characters
 * @returns {boolean} false for anything that is not two digests
 */
function digestsMatch(a, b) {
  const isDigest = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  if (!isDigest(a) || !isDigest(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * A reason as it is kept and shown: one line of plain text.
 * @param {*} reason - As the request gave it
 * @returns {string|null} null when there is none, or it is too long
 */
function cleanReason(reason) {
  if (typeof reason !== 'string') return null;
  // Control and direction characters could make the panel show something other than what was written.
  const line = reason.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return line && line.length <= REASON_MAX ? line : null;
}

module.exports = {
  VIEW_COOKIE,
  SESSION_MS,
  APPROVAL_MINUTES,
  REQUEST_WAIT_MS,
  REASON_MAX,
  API_ROUTES,
  NEVER,
  cookieValues,
  isViewRequest,
  dropOtherIdentity,
  judge,
  refusal,
  pageFor,
  serializeCookie,
  digestsMatch,
  cleanReason
};
