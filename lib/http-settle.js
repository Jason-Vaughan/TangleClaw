'use strict';

/**
 * One HTTP request that is guaranteed to settle, on every path: `requestOnce`
 * for a caller that wants the whole body, `watchUpstream` and `relayResponse`
 * for a proxy that passes the answer on (#4248).
 *
 * **Why this module exists rather than a `http.request` call per site.** Settling
 * a request promise on `res.'end'` plus `req.'error'` looks exhaustive and is
 * not. When a socket dies *after* response headers but *before* the body
 * completes, Node destroys the response instead of pushing EOF: `end` never
 * fires, and the error surfaces on the **response** object, so the request's own
 * `error` never fires either. A `req.setTimeout` does not rescue it — that timer
 * is socket-inactivity based, so it dies with the socket it was measuring.
 * The promise then hangs forever and takes its caller with it.
 *
 * That defect shipped twice independently (#1024 in `lib/sidecar.js`, #1026 in
 * `lib/clawbridge.js`) and a review round explicitly *cleared* the second site
 * on the timeout reasoning above before a later round caught it. Two sites and
 * one wrong exoneration is the argument for one implementation instead of a
 * shape each call site is trusted to re-derive.
 *
 * Callers differ in how they settle, and that is deliberate: `lib/sidecar.js`
 * lets the rejection propagate, while `lib/clawbridge.js` resolves-never-rejects
 * into a structured result. So this module owns *termination* and hands back a
 * plain `{status, body}` or a tagged `Error`; it does not impose a result shape.
 *
 * Synthesized failures carry `name: 'AbortError'` (several callers already branch
 * on that to render "timeout") and a machine-readable `reason` from
 * `ABORT_REASONS` for callers that need to tell them apart. Errors raised by Node
 * itself pass through untouched.
 *
 * Not every HTTP client here needs this: `lib/tunnel.js` probes via `fetch` with
 * an `AbortController`, which rejects on a truncated body and whose timeout is
 * wall-clock rather than socket-inactivity. It is not affected.
 */

const http = require('node:http');

/**
 * Why a request was terminated by this module rather than by the peer.
 * @type {{TIMEOUT: string, ABORTED: string, CLOSED: string}}
 */
const ABORT_REASONS = {
  TIMEOUT: 'timeout',
  ABORTED: 'aborted',
  CLOSED: 'closed'
};

/**
 * Issue one HTTP request and resolve its status and full body.
 *
 * The returned promise settles exactly once, whichever terminal event arrives
 * first — including the ones a socket death produces instead of `end`.
 *
 * @param {string|object} target - Absolute `http://` URL, or `node:http` request options (`host`/`port`/`path`).
 * @param {object} [opts] - Request options.
 * @param {string} [opts.method='GET'] - HTTP method.
 * @param {object} [opts.headers={}] - Request headers.
 * @param {import('node:http').Agent} [opts.agent] - Connection pool to dial through; omit for Node's default.
 * @param {string|Buffer|null} [opts.body=null] - Request body, written before `end()`.
 * @param {number} [opts.timeoutMs=5000] - Socket-inactivity budget; a wall-clock backstop fires at twice this.
 * @returns {Promise<{status: number, body: Buffer}>} Rejects with an `Error`; synthesized ones carry `name:'AbortError'` and a `reason` from `ABORT_REASONS`.
 */
function requestOnce(target, opts = {}) {
  const { method = 'GET', headers = {}, agent = null, body = null, timeoutMs = 5000 } = opts;

  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline = null;

    const settle = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      fn(arg);
    };
    const fail = (reason, message) => settle(reject, Object.assign(
      new Error(message),
      { name: 'AbortError', reason }
    ));

    const overrides = { method, headers };
    if (agent) overrides.agent = agent;
    // A string target keeps `http.request`'s (url, options) form; an options
    // object is merged so the caller's host/port/path survive the overrides.
    const args = typeof target === 'string'
      ? [target, overrides]
      : [{ ...target, ...overrides }];

    const req = http.request(...args, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => settle(resolve, { status: res.statusCode || 0, body: Buffer.concat(chunks) }));
      // The two events a mid-body socket death actually produces. Without them
      // the promise hangs, because `end` and `req.'error'` both stay silent.
      res.on('aborted', () => fail(ABORT_REASONS.ABORTED, 'response aborted'));
      res.on('error', (err) => settle(reject, err));
      // NOTE: `close` also fires on the normal path, immediately after `end`.
      // That is harmless only because `settle` is one-shot and `end` already
      // won the race — do not "tidy" this by dropping the listener, and do not
      // reorder it above `end`.
      res.on('close', () => fail(ABORT_REASONS.CLOSED, 'connection closed before response completed'));
    });

    req.setTimeout(timeoutMs, () => { req.destroy(); fail(ABORT_REASONS.TIMEOUT, 'timeout'); });
    req.on('error', (err) => settle(reject, err));
    // Backstop for any terminal state not enumerated above — notably a socket
    // that dies before the inactivity timer measuring it can ever fire. Unref'd
    // so a pending request never holds the process open on its own.
    deadline = setTimeout(() => { req.destroy(); fail(ABORT_REASONS.TIMEOUT, 'timeout'); }, timeoutMs * 2);
    if (typeof deadline.unref === 'function') deadline.unref();

    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * Watch a proxied request until its answer arrives, and for as long as the
 * client is there.
 *
 * `onFail` is called at most once, and only while the client can still be told:
 * nothing has been sent and the client has not left. From the answer's headers
 * on, a break belongs to whoever relays the body (`relayResponse`), so a request
 * error that follows them is ignored here rather than answered a second time.
 *
 * A client that leaves early takes the upstream request with it: `pipe()` would
 * only pause the upstream and hold its connection open. That is no fault of the
 * upstream, so it is not reported.
 *
 * @param {import('node:http').ClientRequest} proxyReq - The request to the upstream.
 * @param {import('node:http').ServerResponse} res - The client response.
 * @param {(err: Error) => void} onFail - Logs the failure and answers the client.
 * @returns {void}
 */
function watchUpstream(proxyReq, res, onFail) {
  let over = false;
  const fail = (err) => {
    if (over) return;
    over = true;
    if (!res.destroyed) onFail(err);
  };
  proxyReq.on('response', () => { over = true; });
  proxyReq.on('error', fail);
  // Not every end without an answer is an error: Node drops the connection
  // silently when a plain request is answered with a protocol switch.
  proxyReq.on('close', () => fail(new Error('connection closed without an answer')));
  const leave = () => { if (!res.writableFinished) proxyReq.destroy(); };
  if (res.destroyed) leave();
  else res.on('close', leave);
}

/**
 * End a proxied answer that cannot be completed: a 502 while nothing has been
 * sent, otherwise a closed connection, which is the only way left to say that
 * the body is not whole.
 * @param {import('node:http').ServerResponse} res - The client response.
 * @param {string} message - The error text of the 502.
 * @returns {void}
 */
function failResponse(res, message) {
  if (res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error: message, code: 'BAD_GATEWAY' });
  res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * Pass an upstream answer on to the client, byte for byte, and end the client's
 * answer when the upstream breaks off. `pipe()` alone does not: it ends its
 * target on `end`, which a dropped upstream never emits, so the client would
 * wait for the rest forever.
 *
 * An answer Node refuses to send (a status below 100, or a `Trailer` header on a
 * body that is not chunked) counts as broken too: `writeHead` throws, and the upstream is closed with it.
 *
 * @param {import('node:http').IncomingMessage} upstream - The upstream's answer.
 * @param {import('node:http').ServerResponse} res - The client response.
 * @param {object} opts
 * @param {number} opts.status - Status code to send.
 * @param {object} opts.headers - Headers to send.
 * @param {string} opts.message - The error text, if a 502 can still be sent.
 * @param {(reason: string) => void} opts.onCut - Told once why the answer broke off; not called when the client left.
 * @param {Buffer[]} [opts.first] - Body already read from the upstream, sent ahead of the rest.
 * @returns {void}
 */
function relayResponse(upstream, res, { status, headers, message, onCut, first = [] }) {
  let over = false;
  const cut = (reason) => {
    if (over) return;
    over = true;
    if (!res.destroyed) onCut(reason);
    upstream.destroy();
    failResponse(res, message);
  };
  upstream.on('end', () => { over = true; });
  upstream.on('error', (err) => cut(err.message));
  // `close` also follows a normal `end`, which has settled the matter by then.
  upstream.on('close', () => cut('connection closed before the answer was complete'));
  try {
    res.writeHead(status, headers);
  } catch (err) {
    // A refused `writeHead` may leave the upstream's headers on the answer,
    // where they would make the 502 wrong or get it refused as well.
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    cut(`the answer cannot be sent on: ${err.message}`);
    return;
  }
  for (const chunk of first) res.write(chunk);
  upstream.pipe(res);
}

module.exports = { requestOnce, watchUpstream, relayResponse, failResponse, ABORT_REASONS };
