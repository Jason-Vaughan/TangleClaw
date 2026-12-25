'use strict';

/**
 * The outer edge of every request: reading the address it asks for, and
 * answering when that address cannot be read or when the work behind it fails.
 *
 * `server.js` hands Node its request and upgrade handlers directly, so nothing
 * above them gives an answer when one fails. Both therefore run inside one
 * catch, and this module is what that catch uses. Three rules hold here:
 *
 * - The address is read once, before anything else looks at the request. What
 *   cannot be read is refused with a 400 that is the same for every route, so
 *   it says nothing about which routes exist.
 * - An answer never carries the text of an error.
 * - A log line never carries the address or the text of an error, only where it
 *   happened. Each kind of failure is logged at most once a minute, with a count.
 *
 * @module lib/request-boundary
 */

const path = require('node:path');
const { reqUrl } = require('./routes/_kernel');

const REPO_ROOT = path.join(__dirname, '..');

/** How long one kind of failure stays quiet after it was logged. */
const LOG_WINDOW_MS = 60 * 1000;

/** How many kinds are told apart. Later ones share one line, so memory stays bounded. */
const MAX_LOG_KINDS = 50;

/**
 * Prefixes whose rest of the path and whose query belong to the program behind
 * the proxy. TangleClaw reads one segment at most, so it judges only that one.
 */
const PROXY_WITH_NAME = /^\/openclaw(?:-direct)?\/([^/]+)/;
const PROXY_WITHOUT_NAME = /^\/terminal(?:\/|$)/;

/**
 * Headers of an answer given here. It is never stored, never guessed to be
 * another type, and may load or frame nothing.
 */
const ANSWER_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
});

/** The two answers: JSON for a call to the API, `page` or else `text` for a person. */
const ANSWERS = Object.freeze({
  400: { text: 'This address cannot be read.', code: 'BAD_REQUEST' },
  500: {
    text: 'Internal server error',
    code: 'INTERNAL_ERROR',
    page: 'This page cannot be shown: something went wrong inside TangleClaw. The server log says where.'
  }
});

/** A request whose address cannot be read. `part` names which piece of it. */
class UnreadableTargetError extends Error {
  /**
   * @param {'address'|'host'|'path'|'query'} part
   */
  constructor(part) {
    super(`The ${part} of this request cannot be read`);
    this.name = 'UnreadableTargetError';
    this.part = part;
  }
}

/**
 * Run a reading step, and name the part it was reading when it fails.
 * @template T
 * @param {'address'|'host'|'path'|'query'} part
 * @param {() => T} read
 * @returns {T}
 * @throws {UnreadableTargetError}
 */
function _reading(part, read) {
  try {
    return read();
  } catch {
    throw new UnreadableTargetError(part);
  }
}

/**
 * Read the address a request asks for.
 *
 * An address that starts with two slashes is refused although `new URL` accepts
 * it: `new URL` takes what follows as a host name, not as a path. It reads a
 * backslash as a slash and drops tabs and line breaks first, so this does too.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {URL} The address. Its path and query decode without an error,
 *   except for what is passed on to a proxied program unread.
 * @throws {UnreadableTargetError}
 */
function readTarget(req) {
  _reading('host', () => new URL(`http://${req.headers.host || 'localhost'}`));
  const target = _reading('address', () => reqUrl(req));
  if (/^[/\\]{2}/.test(String(req.url).replace(/[\t\r\n]/g, '')) || target.pathname.startsWith('//')) {
    throw new UnreadableTargetError('address');
  }
  const named = PROXY_WITH_NAME.exec(target.pathname);
  if (named) {
    _reading('path', () => decodeURIComponent(named[1]));
  } else if (!PROXY_WITHOUT_NAME.test(target.pathname)) {
    _reading('path', () => decodeURIComponent(target.pathname));
    _reading('query', () => decodeURIComponent(target.search));
  }
  return target;
}

/**
 * Where in this repository an error was thrown, as `server.js:123`.
 * The message is cut off the stack first: it can hold text from the request,
 * and that text could look like a line of a stack.
 * @param {Error} err
 * @returns {string|null}
 */
function _placeOf(err) {
  const stack = String(err.stack || '');
  const message = String(err.message || '');
  const messageAt = stack.indexOf(message);
  if (messageAt === -1) return null;
  const root = REPO_ROOT + path.sep;
  for (const line of stack.slice(messageAt + message.length).split('\n')) {
    const fileAt = line.indexOf(root);
    const frame = fileAt === -1 ? null : /^([^:]+:\d+):\d+\)?$/.exec(line.slice(fileAt + root.length));
    if (frame) return frame[1];
  }
  return null;
}

/**
 * What a log line may say about an error: a short code, and the public file or
 * the place in the code. Never its message.
 * @param {*} err - Whatever was thrown
 * @returns {{code: string, file?: string, place?: string}}
 */
function describeFailure(err) {
  const short = [err && err.code, err && err.name].find((v) => typeof v === 'string' && /^\w{1,64}$/.test(v));
  const facts = { code: short || 'unknown' };
  if (err && typeof err.publicFile === 'string') return { ...facts, file: err.publicFile };
  const place = err && _placeOf(err);
  return place ? { ...facts, place } : facts;
}

/**
 * Build the logger that writes each kind of failure at most once a minute.
 * @param {{warn: Function, error: Function}} log - A `createLogger` instance
 * @param {() => number} [now] - The clock, for tests
 * @returns {(level: 'warn'|'error', message: string, facts: object) => void}
 *   The line it writes carries `count`: how many failures of that kind there
 *   were since the previous line, this one included.
 */
function createFailureLog(log, now = () => Date.now()) {
  const kinds = new Map();
  return (level, message, facts) => {
    const wanted = JSON.stringify([message, facts]);
    const kind = kinds.has(wanted) || kinds.size < MAX_LOG_KINDS ? wanted : 'other';
    const state = kinds.get(kind) || { loggedAt: null, count: 0 };
    kinds.set(kind, state);
    state.count += 1;
    if (state.loggedAt !== null && now() - state.loggedAt < LOG_WINDOW_MS) return;
    const { count } = state;
    state.loggedAt = now();
    state.count = 0;
    log[level](message, { ...facts, count });
  };
}

/**
 * Send the whole answer for a failed request.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {400|500} status
 * @returns {void}
 */
function _respond(req, res, status) {
  const { text, code, page = text } = ANSWERS[status];
  // Nothing a half-finished answer had set may travel with this one: a length,
  // a cookie. A refused address was refused before anything could set a header.
  if (status === 500) for (const name of res.getHeaderNames()) res.removeHeader(name);
  const isApi = /^[/\\]+api\//.test(String(req.url));
  const body = isApi ? JSON.stringify({ error: text, code }) : page;
  res.writeHead(status, {
    ...ANSWER_HEADERS,
    'Content-Type': `${isApi ? 'application/json' : 'text/plain'}; charset=utf-8`,
    'Content-Length': Buffer.byteLength(body),
    ...(status === 400 ? { Connection: 'close' } : {})
  });
  res.end(body);
}

/**
 * Build the two ends of the boundary around one logger.
 * @param {{warn: Function, error: Function}} log - A `createLogger` instance
 * @param {() => number} [now] - The clock, for tests
 * @returns {{answer: Function, close: Function, record: Function}}
 */
function createBoundary(log, now) {
  const write = createFailureLog(log, now);
  const FAILED = 'A request failed and was answered with an error';

  /**
   * Log one failure, as a refusal or as a fault.
   * @param {*} err - Whatever was thrown
   * @param {string} refused - The line for an address that cannot be read
   * @param {string} failed - The line for everything else
   * @returns {void}
   */
  const note = (err, refused, failed) => {
    if (err instanceof UnreadableTargetError) write('warn', refused, { part: err.part });
    else write('error', failed, describeFailure(err));
  };

  return {
    /**
     * Give a failed request its answer: 400 when its address cannot be read,
     * 500 for anything else. An answer that is already under way cannot be
     * replaced, so its connection is cut: ending it normally would leave the
     * caller waiting for the length it was promised.
     * @param {import('node:http').IncomingMessage} req
     * @param {import('node:http').ServerResponse} res
     * @param {*} err - Whatever was thrown
     * @returns {void}
     */
    answer(req, res, err) {
      if (!res.writableEnded) {
        try {
          if (res.headersSent) res.destroy();
          else _respond(req, res, err instanceof UnreadableTargetError ? 400 : 500);
        } catch { // prawduct:allow prawduct/broad-except -- the last step of the boundary: when even this answer cannot be written, cutting the connection is the only one left
          res.destroy();
        }
      }
      note(err, 'Refused a request whose address cannot be read', FAILED);
    },
    /**
     * Log a failure that was answered elsewhere, by the same rules.
     * @param {*} err - Whatever was thrown
     * @returns {void}
     */
    record(err) {
      write('error', FAILED, describeFailure(err));
    },
    /**
     * Close the socket of a failed WebSocket upgrade. It gets no answer, like
     * every other upgrade this server does not take.
     * @param {import('node:net').Socket} socket
     * @param {*} err - Whatever was thrown
     * @returns {void}
     */
    close(socket, err) {
      socket.destroy();
      note(err, 'Closed a WebSocket upgrade whose address cannot be read', 'A WebSocket upgrade failed and was closed');
    }
  };
}

module.exports = {
  LOG_WINDOW_MS, MAX_LOG_KINDS, UnreadableTargetError, readTarget, describeFailure, createFailureLog, createBoundary
};
