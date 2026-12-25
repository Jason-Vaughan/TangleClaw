'use strict';

/**
 * The browser helper's part of view-only access (#3836): ask for it, collect
 * the session into the helper's own Chrome, and end it.
 *
 * Runs in a TangleClaw session's pane, whose launch tells the server which
 * project is asking. The secret that collects is kept in a file only this user
 * can read. Neither it nor the session's cookie is ever printed, put on a
 * command line, in an address, or in the helper's state file: the cookie goes
 * from the server's answer straight into the browser.
 *
 * @module scripts/qa-view-access
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * An error the command line prints with its code.
 * @param {string} code
 * @param {string} message
 * @returns {Error}
 */
function _error(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Who is asking and where, from what TangleClaw exported into this pane.
 * @param {object} env
 * @returns {{base: string, projectId: string, launchId: string}}
 * @throws {Error} `QA_VIEW_NO_LAUNCH` outside a TangleClaw session
 */
function _launch(env) {
  const { TANGLECLAW_API: base, TANGLECLAW_PROJECT_ID: projectId, TANGLECLAW_LAUNCH_ID: launchId } = env;
  if (base && projectId && launchId) return { base: base.replace(/\/+$/, ''), projectId, launchId };
  throw _error('QA_VIEW_NO_LAUNCH', 'View-only access is asked for by a TangleClaw session. Run this in the session\'s own pane.');
}

/**
 * Where the secret is kept between asking and collecting. One per project and
 * install, so a later launch of the same project finds it.
 * @param {{base: string, projectId: string}} launch
 * @param {object} env
 * @returns {string}
 */
function secretPath(launch, env) {
  if (env.QA_VIEW_SECRET_FILE) return env.QA_VIEW_SECRET_FILE;
  const install = crypto.createHash('sha256').update(launch.base).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `tc-qa-view-${launch.projectId}-${install}.secret`);
}

/**
 * Write the secret so that nobody else can read it, not even for a moment.
 * The new file is made with its rights and then takes the old one's place.
 * @param {string} file
 * @param {string} secret
 * @returns {void}
 */
function _writeSecret(file, secret) {
  const fresh = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(fresh, secret, { mode: 0o600, flag: 'wx' });
  fs.renameSync(fresh, file);
}

/**
 * Read the secret back.
 * @param {string} file
 * @returns {string|null} null when nothing was asked for
 */
function _readSecret(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Call one of the view access routes as this pane's session.
 * @param {{base: string, projectId: string, launchId: string}} launch
 * @param {string} route - Below `/api/view-access`
 * @param {object} body
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{body: object, setCookie: (string|null)}>}
 * @throws {Error} With the server's own code and words
 */
async function _call(launch, route, body, fetchImpl) {
  const res = await fetchImpl(`${launch.base}/api/view-access${route}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      'x-tangleclaw-project-id': launch.projectId,
      'x-tangleclaw-launch-id': launch.launchId
    },
    body: JSON.stringify(body)
  });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw _error(answer.code || `HTTP_${res.status}`, answer.error || `The server answered HTTP ${res.status}`);
  return { body: answer, setCookie: res.headers.get('set-cookie') };
}

/**
 * Ask the operator for view-only access.
 * @param {string} reason - Shown to the operator
 * @param {{env?: object, fetchImpl?: typeof fetch}} [io]
 * @returns {Promise<{requestId: number, lapsesAt: string}>}
 */
async function requestView(reason, io = {}) {
  const env = io.env || process.env;
  const launch = _launch(env);
  const secret = crypto.randomBytes(32).toString('hex');
  const secretHash = crypto.createHash('sha256').update(secret).digest('hex');
  const file = secretPath(launch, env);
  const { body } = await _call(launch, '', { reason, secretHash }, io.fetchImpl || fetch);
  _writeSecret(file, secret);
  return { requestId: body.requestId, lapsesAt: new Date(body.lapsesAt).toISOString() };
}

/**
 * Turn the server's `Set-Cookie` into what Chrome is told, attribute by
 * attribute, so that the server alone decides what the cookie may do.
 * @param {string} header
 * @param {string} origin - The address the pages will be opened at
 * @returns {object} One entry for CDP's `Storage.setCookies`
 */
function _browserCookie(header, origin) {
  const [pair, ...attributes] = header.split(';').map((part) => part.trim());
  const eq = pair.indexOf('=');
  const flags = new Map(attributes.map((attribute) => {
    const [name, value = ''] = attribute.split('=');
    return [name.toLowerCase(), value];
  }));
  // `url` without `domain` makes the cookie host-only. No `expires`, so that the
  // browser keeps sending it once the session is over and is refused.
  return {
    name: pair.slice(0, eq), value: pair.slice(eq + 1), url: origin, path: flags.get('path') || '/',
    httpOnly: flags.has('httponly'), secure: flags.has('secure'), sameSite: flags.get('samesite') || 'Strict'
  };
}

/**
 * Collect the approved session into the helper's Chrome.
 * @param {number} port - The browser's debugging port
 * @param {string|null} address - The address the pages will be opened at; the install's local one when left out
 * @param {object} io
 * @param {(url: string) => Promise<{send: Function, close: Function}>} io.connect - Opens a CDP connection
 * @param {object} [io.env]
 * @param {typeof fetch} [io.fetchImpl]
 * @returns {Promise<{expiresAt: string, origin: string}>}
 */
async function collectView(port, address, io) {
  const env = io.env || process.env;
  const fetchImpl = io.fetchImpl || fetch;
  const launch = _launch(env);
  const { origin } = new URL(address || launch.base);
  const file = secretPath(launch, env);
  const secret = _readSecret(file);
  if (!secret) throw _error('QA_VIEW_NOT_REQUESTED', 'Nothing has been asked for yet. Run request-view first.');
  // The browser first: a session handed out with nowhere to put it is a waste.
  const version = await (await fetchImpl(`http://127.0.0.1:${port}/json/version`)).json();
  const browser = await io.connect(version.webSocketDebuggerUrl);
  try {
    const { body, setCookie } = await _call(launch, '/collect', { secret }, fetchImpl);
    if (!setCookie) throw _error('QA_VIEW_NO_COOKIE', 'The server handed out no session.');
    await browser.send('Storage.setCookies', { cookies: [_browserCookie(setCookie, origin)] });
    return { expiresAt: new Date(body.expiresAt).toISOString(), origin };
  } catch (err) {
    if (err.code === 'VIEW_ACCESS_NONE') fs.rmSync(file, { force: true });
    throw err;
  } finally {
    browser.close();
  }
}

/**
 * End the view session this project holds. Costs nothing where none was asked for.
 * @param {{env?: object, fetchImpl?: typeof fetch}} [io]
 * @returns {Promise<boolean>} Whether there was one to end
 */
async function endView(io = {}) {
  const env = io.env || process.env;
  if (!env.TANGLECLAW_LAUNCH_ID || !env.TANGLECLAW_API || !env.TANGLECLAW_PROJECT_ID) return false;
  const launch = _launch(env);
  if (!fs.existsSync(secretPath(launch, env))) return false;
  const { body } = await _call(launch, '/close', {}, io.fetchImpl || fetch);
  return body.closed === true;
}

module.exports = { requestView, collectView, endView, secretPath };
