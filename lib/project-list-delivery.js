'use strict';

/**
 * How a polled, large JSON answer reaches the wire: `GET /api/projects`
 * first (#4072), and since #4350 `GET /api/usage/windows`,
 * `GET /api/sessions/:project/peek`, `GET /api/awareness` and
 * `GET /api/ports` the same way. One mechanism, not one per route.
 *
 * The project list is polled every few seconds by every open dashboard, and
 * for the operator each row carries its engine's whole client payload, so a
 * fleet of a couple of hundred projects serialises to megabytes per poll.
 * Over a Tailscale link to a phone that took tens of seconds, and the
 * server's own ~0.2 s to compute it was never the cost; the usage windows
 * were the same story at 367 KB and ~20 ms of server time. Three things cut
 * the transfer without changing a byte of what a consumer parses:
 *
 * - **gzip** when the client says it accepts it and the body is worth it.
 *   The rows repeat the same engine payload, so the compressed list is a few
 *   percent of the plain one. Compressed off the event loop.
 * - **a weak ETag** on every answer, derived from the serialised body, so a
 *   caller that holds this exact list can say so.
 * - **304 Not Modified** with no body when the caller's `If-None-Match`
 *   names the list it would have received. `Cache-Control: private, no-cache`
 *   makes a browser revalidate on every poll instead of serving a stale copy,
 *   and `private` keeps a shared cache from holding one caller's shaping of
 *   the rows for another.
 *
 * A client that sends neither header gets exactly what `jsonResponse` sent:
 * plain JSON with a `Content-Length`, plus the three delivery headers.
 *
 * A route whose answer stays the same across polls can serialise it once with
 * `prepareJson` and send it with `sendPrepared` as often as it likes: the
 * same forms, and the compression made once for all of them (#4395).
 * @module lib/project-list-delivery
 */

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

/** Below this many serialised bytes the gzip header and a thread hop cost more than they save. */
const GZIP_MIN_BYTES = 1024;

const gzipAsync = promisify(zlib.gzip);

/**
 * Whether an `Accept-Encoding` header admits gzip. An explicit `gzip` (or the
 * `x-gzip` alias) decides by its own q-value; otherwise a `*` decides; a
 * header naming neither, or no header at all, does not accept it.
 * @param {string|undefined} header - The request's `Accept-Encoding`
 * @returns {boolean}
 */
function acceptsGzip(header) {
  if (typeof header !== 'string' || !header.trim()) return false;
  let gzip = null;
  let wildcard = null;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.split(';');
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([0-9]*\.?[0-9]+)\s*$/i.exec(p);
      if (m) q = Number(m[1]);
    }
    if (name === 'gzip' || name === 'x-gzip') gzip = q;
    else if (name === '*') wildcard = q;
  }
  if (gzip !== null) return gzip > 0;
  return wildcard !== null && wildcard > 0;
}

/**
 * The weak validator for a serialised body. Weak, because the same list may
 * leave as plain or gzip bytes and both are the same representation.
 * @param {string} body - The serialised JSON
 * @returns {string} e.g. `W/"<sha1, base64url>"`
 */
function etagFor(body) {
  return `W/"${crypto.createHash('sha1').update(body).digest('base64url')}"`;
}

/**
 * Whether an `If-None-Match` header names this ETag (weak comparison, as
 * RFC 9110 §8.8.3.2 has it for a 304): `*` matches anything, and a `W/`
 * prefix on either side is ignored.
 * @param {string|undefined} header - The request's `If-None-Match`
 * @param {string} etag - The validator the answer would carry
 * @returns {boolean}
 */
function etagMatches(header, etag) {
  if (typeof header !== 'string' || !header.trim()) return false;
  const opaque = (tag) => tag.trim().replace(/^W\//i, '');
  const mine = opaque(etag);
  return header.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || (t && opaque(t) === mine);
  });
}

/**
 * A body serialised once, with what every answer carrying it needs: its size,
 * its validator and, once the first caller that accepts gzip asked for it,
 * its compressed bytes (#4395). Kept by a route whose answer stays the same
 * across many polls, it is sent again with {@link sendPrepared} at no cost
 * beyond the write: no second serialisation, hash or compression.
 * @typedef {object} PreparedJson
 * @property {string} body - The serialised JSON
 * @property {number} rawBytes - Its size in bytes
 * @property {string} etag - {@link etagFor} of it
 * @property {Promise<Buffer|null>|null} gzip - The compression, once begun; null before, and again after one that failed
 */

/**
 * Serialise a body once for {@link sendPrepared}.
 * @param {object} data - The body
 * @returns {PreparedJson}
 */
function prepareJson(data) {
  const body = JSON.stringify(data);
  return { body, rawBytes: Buffer.byteLength(body), etag: etagFor(body), gzip: null };
}

/**
 * The compressed bytes of a prepared body, compressing it on first use. Callers
 * that ask at the same time share the one compression. One that fails, or
 * yields nothing, is forgotten, so the next caller tries again rather than
 * every later answer going out plain.
 * @param {PreparedJson} prep
 * @param {{gzip?: function(string): Promise<Buffer>}} [deps] - `gzip` replaces the compressor (tests)
 * @returns {Promise<Buffer|null>}
 */
async function _gzipOf(prep, deps) {
  if (!prep.gzip) {
    const gzip = (deps && deps.gzip) || gzipAsync;
    prep.gzip = Promise.resolve().then(() => gzip(prep.body)).catch(() => null);
  }
  const pending = prep.gzip;
  const gz = await pending;
  if (gz && gz.length) return gz;
  if (prep.gzip === pending) prep.gzip = null;
  return null;
}

/**
 * Send a JSON body the way a polled read should travel: a 304 when the caller
 * already holds it, gzip when accepted and worth it, plain JSON otherwise.
 *
 * Resolves once the response has been written. A compressor that fails sends
 * the plain body instead of refusing the read: the list is the point, the
 * encoding is a saving.
 * @param {import('node:http').IncomingMessage} req - The request (its method and headers decide the form)
 * @param {import('node:http').ServerResponse} res - The response
 * @param {number} status - HTTP status for a full answer; only a 200 can become a 304
 * @param {object} data - The body, serialised here exactly once
 * @param {{gzip?: function(string): Promise<Buffer>}} [deps] - `gzip` replaces the compressor (tests)
 * @returns {Promise<{status: number, etag: string, encoding: (string|null), bytes: number, rawBytes: number}>}
 *   What left: `bytes` is what went on the wire (0 for a 304), `rawBytes` the serialised body's size
 */
async function sendJson(req, res, status, data, deps) {
  return sendPrepared(req, res, status, prepareJson(data), deps);
}

/**
 * {@link sendJson} for a body already prepared with {@link prepareJson}: the
 * same forms, headers and fallbacks, from the prepared bytes.
 * @param {import('node:http').IncomingMessage} req - The request (its method and headers decide the form)
 * @param {import('node:http').ServerResponse} res - The response
 * @param {number} status - HTTP status for a full answer; only a 200 can become a 304
 * @param {PreparedJson} prep - The prepared body; its compression is kept on it for the next caller
 * @param {{gzip?: function(string): Promise<Buffer>}} [deps] - `gzip` replaces the compressor (tests)
 * @returns {Promise<{status: number, etag: string, encoding: (string|null), bytes: number, rawBytes: number}>}
 */
async function sendPrepared(req, res, status, prep, deps) {
  const { body, rawBytes, etag } = prep;
  const headers = {
    ETag: etag,
    'Cache-Control': 'private, no-cache',
    Vary: 'Accept-Encoding'
  };
  const reqHeaders = (req && req.headers) || {};
  const method = req && typeof req.method === 'string' ? req.method.toUpperCase() : 'GET';
  if (status === 200 && (method === 'GET' || method === 'HEAD') && etagMatches(reqHeaders['if-none-match'], etag)) {
    res.writeHead(304, headers);
    res.end();
    return { status: 304, etag, encoding: null, bytes: 0, rawBytes };
  }
  headers['Content-Type'] = 'application/json; charset=utf-8';
  if (rawBytes >= GZIP_MIN_BYTES && acceptsGzip(reqHeaders['accept-encoding'])) {
    const gz = await _gzipOf(prep, deps);
    if (gz) {
      res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
      res.end(gz);
      return { status, etag, encoding: 'gzip', bytes: gz.length, rawBytes };
    }
  }
  res.writeHead(status, { ...headers, 'Content-Length': rawBytes });
  res.end(body);
  return { status, etag, encoding: null, bytes: rawBytes, rawBytes };
}

module.exports = { sendJson, prepareJson, sendPrepared, acceptsGzip, etagFor, etagMatches, GZIP_MIN_BYTES };
