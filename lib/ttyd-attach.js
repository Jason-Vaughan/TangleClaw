'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const tangleclawHome = require('./tangleclaw-home');
const { createLogger } = require('./logger');

const log = createLogger('ttyd-attach');

const ATTACH_BASENAME = 'ttyd-attach.sh';

/**
 * Canonical install location for the ttyd attach script — under `~/.tangleclaw`,
 * which is NOT TCC-protected. ttyd reads this file on every client connection
 * and ttyd is denied Full Disk Access, so a copy under the repo's `~/Documents`
 * path freezes ttyd's per-connection `open()` (#500). The plist points here; the
 * repo copy at `deploy/ttyd-attach.sh` is the source this is synced from.
 * @param {string} [baseDir] - TangleClaw's base directory. Defaults to the
 *   install's own (`lib/tangleclaw-home.js`); tests pass a scratch directory.
 * @returns {string} Absolute path to the installed attach script.
 */
function attachScriptPath(baseDir) {
  return path.join(baseDir || tangleclawHome.baseDir(), 'deploy', ATTACH_BASENAME);
}

/**
 * @param {Buffer} buf
 * @returns {string} sha1 hex digest.
 */
function _sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

/**
 * Copy `deploy/ttyd-attach.sh` out of the (TCC-protected) repo into the non-TCC
 * `~/.tangleclaw/deploy/` location so ttyd can read it per connection without
 * hanging in `open()` (#500). Idempotent and drift-correcting: writes only when
 * the destination is missing or its bytes differ from the repo source, and
 * always asserts the `0755` exec bit. The refresh-on-diff is what keeps the copy
 * current after an update bumps the repo script — every server restart (which an
 * update triggers) re-runs this at boot.
 *
 * Non-throwing by design: called at server boot and from the ingress cutover,
 * neither of which may die on an fs wrinkle. Returns a reason instead.
 *
 * @param {object} opts
 * @param {string} opts.repoDir - Repo root (source is `<repoDir>/deploy/ttyd-attach.sh`).
 * @param {string} [opts.baseDir] - TangleClaw's base directory; defaults to
 *   the install's own.
 * @returns {{ synced: boolean, reason: string, path: string }} `synced` = a write
 *   happened this call; `reason` ∈ copied|refreshed|up-to-date|no-source|error:*.
 */
function syncAttachScript({ repoDir, baseDir }) {
  const dest = attachScriptPath(baseDir);
  try {
    const src = path.join(repoDir, 'deploy', ATTACH_BASENAME);
    if (!fs.existsSync(src)) return { synced: false, reason: 'no-source', path: dest };
    const srcBuf = fs.readFileSync(src);
    fs.mkdirSync(path.dirname(dest), { recursive: true });

    let reason;
    if (!fs.existsSync(dest)) {
      reason = 'copied';
    } else if (_sha1(fs.readFileSync(dest)) !== _sha1(srcBuf)) {
      reason = 'refreshed';
    } else {
      // Bytes already match — still assert the exec bit (a non-executable copy
      // hangs ttyd a different way) but skip the rewrite.
      fs.chmodSync(dest, 0o755);
      return { synced: false, reason: 'up-to-date', path: dest };
    }

    fs.writeFileSync(dest, srcBuf);
    fs.chmodSync(dest, 0o755);
    log.info('Synced ttyd attach script into non-TCC path (#500)', { dest, reason });
    return { synced: true, reason, path: dest };
  } catch (err) { // prawduct:allow prawduct/broad-except -- boot/cutover fs helper must never crash startup; logged, non-fatal
    log.warn('ttyd attach-script sync failed (non-fatal) — ttyd may use a stale copy', { dest, error: err.message });
    return { synced: false, reason: `error: ${err.message}`, path: dest };
  }
}

module.exports = { attachScriptPath, syncAttachScript };

// Modern Raw deliberately never invokes the shared --writable service or its
// installed attach script. A fresh, private ttyd owns exactly one tmux client.
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { resolveTtydPath } = require('./ttyd-runtime');
const run = promisify(execFile);
const setupMs = 15000;
const lifetimeMs = 60 * 60 * 1000;

function requireRaw(ok) {
  if (!ok) throw new Error('Raw terminal unavailable');
}

// In particular, do not pass through TMUX, the dashboard's credentials, the
// project launch environment or any ttyd configuration from the parent.
function terminalEnv() {
  const env = { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'en_US.UTF-8' };
  if (process.env.TMUX_TMPDIR) env.TMUX_TMPDIR = process.env.TMUX_TMPDIR;
  return env;
}

// A fixed seat has no project row. Its launch lives only in the canonical
// tmux environment, replicated on the TCC proxy when there is one.
function fixedSeatName(seat) {
  if (seat === 'master') return require('./master').MASTER_TMUX_SESSION;
  if (seat === 'advisor') return require('./advisor').ADVISOR_TMUX_SESSION;
  throw new Error('Raw terminal unavailable');
}

// Match provisionUtilitySeat's collision rules without provisioning anything.
// A reserved name or tag with incomplete proof must not select classic ttyd.
function utilityIdentity(row) {
  const { ADMIN_UTILITY_SEAT_DEFS, ADMIN_SEAT_TAG } = require('./admin-utility-seats');
  const seat = ADMIN_UTILITY_SEAT_DEFS.find(def => def.name.toLowerCase() === row.name.toLowerCase());
  const tagged = Array.isArray(row.tags) && row.tags.includes(ADMIN_SEAT_TAG);
  if (!seat && !tagged) return null;
  if (!seat || !tagged || !row.path || seat.name !== row.name ||
      path.resolve(row.path) !== path.resolve(tangleclawHome.baseDir(), 'admin-seats', seat.key)) return 'collision';
  return seat.key;
}

function projectTarget(store, { project, projectId, sessionId }) {
  const row = store.projects.get(projectId);
  const active = store.sessions.getActive(projectId);
  requireRaw(row && row.name === project && active && active.id === sessionId &&
    require('./tmux').isValidSessionName(active.tmuxSession));
  const utility = utilityIdentity(row);
  if (utility) requireRaw(utility !== 'collision' && row.id === projectId &&
    store.projects.getByNameCaseInsensitive(row.name)?.id === projectId);
  const launch = store.launchSequences.getBySession(sessionId);
  requireRaw(launch && launch.launchId);
  return { name: active.tmuxSession, launchId: launch.launchId };
}

/** Resolve only the current launch. Never recover a pane, create a server or read scrollback. */
async function rawTarget(store, request, execute = run) {
  const tmux = require('./tmux');
  const { seat, projectId } = request;
  const project = seat === undefined ? projectTarget(store, request) : null;
  const name = project ? project.name : fixedSeatName(seat);
  const read = async (args) => {
    const { stdout } = await execute('tmux', ['-N', ...args], {
      env: terminalEnv(), timeout: 1500, maxBuffer: 1024
    });
    return stdout.trimEnd();
  };
  const inspect = async (prefix) => {
    const format = '#{pid},#{session_id},#{session_name},#{window_id},#{pane_id},#{session_windows},#{window_width},#{window_height},#{status},#{alternate_on},#{pane_current_command}';
    const info = await read([...prefix, 'display-message', '-p', '-t', `=${name}:`,
      project ? format : '#{socket_path},#{window_panes},#{pane_dead},' + format]);
    const fields = info.split(',');
    let socket;
    if (!project) {
      socket = fields.shift();
      requireRaw(path.isAbsolute(socket) && !/[\r\n]/.test(socket) &&
        fields.shift() === '1' && fields.shift() === '0');
    }
    const [pid, id, actual, windowId, paneId, windows, width, height, status] = fields;
    requireRaw(/^[1-9]\d*$/.test(pid) && /^\$\d+$/.test(id) && actual === name);
    const proxy = tmux._isTccAttachProxyPane(fields.slice(9).join(','));
    const binding = { prefix, pid, id, name, windowId, paneId };
    if (!project) {
      requireRaw(windows === '1' && /^@\d+$/.test(windowId) && /^%\d+$/.test(paneId));
      binding.prefix = ['-S', socket];
      binding.seat = seat;
    }
    if (!proxy || !project) {
      const key = project ? 'TANGLECLAW_PROJECT_ID' : 'TANGLECLAW_ROLE';
      const identity = await read([...binding.prefix, 'show-environment', '-t', id, key,
        ';', 'show-environment', '-t', id, 'TANGLECLAW_LAUNCH_ID']);
      const launch = project ? project.launchId : identity.split('TANGLECLAW_LAUNCH_ID=')[1];
      requireRaw((project || /^[A-Za-z0-9_-]{22}$/.test(launch)) &&
        identity === `${key}=${project ? projectId : seat}\nTANGLECLAW_LAUNCH_ID=${launch}`);
      binding.launch = crypto.createHash('sha256').update(launch).digest('hex');
    }
    return { binding, proxy, windows, width, height, status };
  };
  const outer = await inspect([]);
  const live = outer.proxy ? await inspect(['-L', tmux.TCC_SOCKET]) : outer;
  const { binding: resolved, windows, width, height, status } = live;
  const { windowId, paneId } = resolved;
  requireRaw(!live.proxy);
  if (!project && outer.proxy) {
    requireRaw(outer.binding.launch === resolved.launch && outer.binding.prefix[1] !== resolved.prefix[1]);
    resolved.proxy = outer.binding;
  }
  // Attaching can resize other windows belonging to the session. A
  // single window may have several panes but has one provable size.
  requireRaw(windows === '1' && /^@\d+$/.test(windowId) && /^%\d+$/.test(paneId));
  requireRaw(/^[1-9]\d{0,3}$/.test(width) && /^[1-9]\d{0,3}$/.test(height) && /^(on|off|[0-5])$/.test(status));
  const extra = status === 'on' ? 1 : status === 'off' ? 0 : Number(status);
  requireRaw(Number(width) <= 1000 && Number(height) + extra <= 1000);
  if (request.mode === 'view') {
    resolved.size = { width, height, status, columns: Number(width), rows: Number(height) + extra };
  }
  return resolved;
}

function rawArgs(socketPath, target, mode) {
  requireRaw(mode === 'view' || mode === 'input');
  const { prefix, pid, id, name, windowId, paneId } = target;
  // Check again INSIDE the server handling the attach. -F interprets only a
  // tmux format, and the sole command targets the verified numeric session.
  let format = '#{pid}/#{session_id}/#{session_name}/#{window_id}/#{pane_id}/#{session_windows}';
  let expected = `${pid}/${id}/${name}/${windowId}/${paneId}/1`;
  if (target.seat) {
    format += '/#{window_panes}/#{pane_dead}';
    expected += '/1/0';
  }
  if (mode === 'view') {
    const { width, height, status } = target.size;
    format += '/#{window_width}/#{window_height}/#{status}';
    expected += `/${width}/${height}/${status}`;
  }
  const guard = `#{==:${format},${expected}}`;
  const attach = `attach-session -E ${mode === 'view' ? '-r ' : ''}-f ignore-size -t '${id}'`;
  return ['--interface', socketPath, '--once', '--client-option', 'disableLeaveAlert=true',
    '--client-option', 'disableReconnect=true', ...(mode === 'input' ? ['--writable'] : []),
    '--', 'tmux', '-N', '-u', ...prefix, 'if-shell', '-F', '-t', `${id}:`, guard, attach];
}

function privateSocket(entry) {
  const st = fs.lstatSync(entry.socketPath);
  requireRaw(st.isSocket() && st.uid === process.getuid() && !(st.mode & 0o077) && st.ino === entry.inode);
  return entry.socketPath;
}

function viewHello({ columns, rows }) {
  return JSON.stringify({ AuthToken: '', columns, rows });
}

// tmux honours ignore-size only when another sizing client is attached.
// A detached target needs exactly its existing dimensions, including the
// status line. ttyd accepts resize messages even in its read-only mode.
// Allow one exact hello, ttyd flow control and WebSocket control frames.
// The local handshake negotiates no extensions. Reject fragments, extended
// lengths and unmasked frames before forwarding any part of that frame.
function viewFrames(size) {
  // The viewer can signal readiness but cannot supply any PTY parameters.
  const hello = Buffer.from(viewHello(size));
  const mask = crypto.randomBytes(4);
  const init = Buffer.concat([Buffer.from([0x82, 0x80 | hello.length]), mask,
    hello.map((byte, i) => byte ^ mask[i % 4])]);
  let pending = Buffer.alloc(0);
  let started = false;
  return new (require('node:stream').Transform)({
    transform(chunk, encoding, done) {
      let bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (bytes.length >= 2) {
        const opcode = bytes[0];
        const length = bytes[1] & 127;
        const control = opcode === 0x88 || opcode === 0x89 || opcode === 0x8a;
        if (!(bytes[1] & 128) || length > 125 || (!control && opcode !== 0x82)) {
          return done(new Error('Invalid viewer frame'));
        }
        if (bytes.length < length + 6) break;
        const frame = bytes.subarray(0, 6 + length);
        if (control) {
          if (opcode === 0x88) return done(new Error('Viewer closed'));
          this.push(frame);
        } else {
          const command = bytes[6] ^ bytes[2];
          if (length !== 1 || (started ? command !== 50 && command !== 51 : command !== 4)) {
            return done(new Error('Invalid viewer message'));
          }
          this.push(started ? frame : init);
          started = true;
        }
        bytes = bytes.subarray(6 + length);
      }
      pending = Buffer.from(bytes);
      done();
    }
  });
}

// The only URL identifier is a non-secret view label. The parent supplies
// the one-use proof in a WebSocket subprotocol, never in a URL or document.
// No parent, stale frame, second connect or missing proof means no socket.
function rawBootstrap(size) {
  return `<script>
(() => {
  const frame = window.frameElement;
  const size = ${size ? viewHello(size) : 'null'};
  // Fit the local display without negotiating a new PTY size.
  function fitViewer() {
    const term = window.term;
    if (!term || !size) return;
    term.resize(size.columns, size.rows);
    const screen = term.element?.querySelector('.xterm-screen');
    if (!screen?.offsetWidth || !screen.offsetHeight) return;
    const scale = Math.min(1, innerWidth / screen.offsetWidth, innerHeight / screen.offsetHeight);
    term.element.style.transformOrigin = 'top left';
    term.element.style.transform = 'scale(' + scale + ')';
  }
  if (size) window.addEventListener?.('resize', () => requestAnimationFrame(fitViewer));
  window.WebSocket = class extends WebSocket {
    constructor() {
      const ticket = frame && frame.takeRawTicket && frame.takeRawTicket();
      if (!ticket) throw new Error('Raw terminal unavailable');
      const url = new URL('ws', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      super(url, ['tty', 'tc-' + ticket]);
      frame.bindRawSocket(this);
    }
    send(bytes) {
      if (!size) return super.send(bytes);
      if (!this.started && bytes[0] === 123) {
        this.started = true;
        super.send(Uint8Array.of(4));
      } else if (this.started && bytes.length === 1 && (bytes[0] === 50 || bytes[0] === 51)) {
        super.send(bytes);
      }
      if (bytes[0] === 123 || bytes[0] === 49) {
        queueMicrotask(fitViewer);
      }
    }
  };
})();
</script>`;
}

/** Serve only the managed runtime's UI. No browser headers reach the private socket. */
async function clientPage(entry) {
  return new Promise((resolve, reject) => {
    const req = require('node:http').get({
      socketPath: privateSocket(entry), path: '/', agent: false,
      headers: { Host: 'localhost', 'Accept-Encoding': 'identity' }, signal: entry.abort.signal
    }, (res) => {
      let page = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', (chunk) => {
        page += chunk;
        if (page.length > 8 * 1024 * 1024) req.destroy(new Error('Invalid terminal client'));
      });
      res.on('end', () => {
        if (res.statusCode !== 200 || !/<head\b[^>]*>/i.test(page)) return reject(new Error('Invalid terminal client'));
        resolve(page.replace(/<head\b[^>]*>/i, (tag) => tag + rawBootstrap(entry.request.mode === 'view' ? entry.target.size : null)));
      });
    });
    req.on('error', reject);
  });
}

/**
 * Process-local Raw attachments. Callers must first pass the dashboard HTTP
 * or upgrade gate, reject mixed principals and check the browser origin.
 * Only mint receives a fresh signed-in Operator + CSRF proof.
 */
function createRawTerminals({ store, runtime = resolveTtydPath, target = rawTarget, start = spawn,
  temp = require('node:os').tmpdir(), now = Date.now, connect = require('node:net').connect }) {
  const entries = new Map();
  let shuttingDown = false;

  function release(entry) {
    clearTimeout(entry.force);
    if (entry.dir) {
      try {
        fs.rmSync(entry.dir, { recursive: true, force: true });
      } catch {
        log.warn('Could not remove a private Raw terminal directory');
      }
    }
    entries.delete(entry.view);
  }

  function close(entry) {
    if (entry.closed) return;
    entry.closed = true;
    entry.ticket = null;
    clearTimeout(entry.timer);
    clearInterval(entry.watch);
    entry.abort.abort();
    entry.browser?.destroy();
    entry.local?.destroy();
    // Keep the slot until the owned process actually exits. Node emits close
    // after either error or exit, including an unsuccessful spawn.
    if (!entry.child || entry.exited) return release(entry);
    entry.force = setTimeout(() => entry.child.kill('SIGKILL'), 1000);
    entry.force.unref();
    entry.child.kill('SIGTERM');
  }

  function current(entry) {
    requireRaw(!entry.closed && now() < entry.deadline && entry.authenticated());
  }

  async function revalidate(entry) {
    current(entry);
    const live = await target(store, entry.request);
    current(entry);
    requireRaw(require('node:util').isDeepStrictEqual(live, entry.target));
  }

  function lookup(view, session) {
    const entry = entries.get(view);
    requireRaw(entry && session && session.id === entry.sessionId && session.userId === entry.userId);
    return entry;
  }

  async function mint(request, session, authenticated, signal) {
    const { seat, project, projectId, sessionId, mode } = request;
    const fixed = seat !== undefined;
    if (fixed) requireRaw((seat === 'master' || seat === 'advisor') &&
      Object.keys(request).sort().join(',') === 'mode,seat');
    requireRaw(!shuttingDown && !signal?.aborted && session?.id && session.userId &&
      (fixed || (Number.isSafeInteger(projectId) && projectId > 0 && Number.isSafeInteger(sessionId) &&
        sessionId > 0 && typeof project === 'string')) && (mode === 'view' || mode === 'input'));
    requireRaw(entries.size < 12 && [...entries.values()].filter(e => e.userId === session.userId).length < 3);
    const view = crypto.randomBytes(16).toString('hex');
    const entry = { view, userId: session.userId, sessionId: session.id, authenticated,
      request: fixed ? { seat, mode } : { project, projectId, sessionId, mode }, deadline: now() + setupMs, abort: new AbortController() };
    entries.set(view, entry);
    const cancel = () => close(entry);
    entry.timer = setTimeout(cancel, setupMs);
    entry.timer.unref();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      current(entry);
      entry.target = await target(store, entry.request);
      current(entry);
      const binary = runtime({ baseDir: store._getBasePath() });
      requireRaw(binary.managed === true && path.isAbsolute(binary.path));
      entry.dir = fs.mkdtempSync(path.join(temp, 'tc-r-'));
      const parent = fs.lstatSync(entry.dir);
      requireRaw(parent.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o777) === 0o700);
      entry.socketPath = path.join(entry.dir, 't.sock');
      requireRaw(path.isAbsolute(entry.socketPath) && Buffer.byteLength(entry.socketPath) < 104);
      entry.child = start(binary.path, rawArgs(entry.socketPath, entry.target, mode), {
        env: terminalEnv(), cwd: entry.dir, stdio: 'ignore', shell: false
      });
      entry.child.once('error', cancel);
      entry.child.once('close', () => {
        entry.exited = true;
        if (entry.closed) release(entry);
        else close(entry);
      });
      while (!fs.existsSync(entry.socketPath)) {
        current(entry);
        await delay(25, undefined, { signal: entry.abort.signal });
      }
      const socket = fs.lstatSync(entry.socketPath);
      requireRaw(socket.isSocket() && socket.uid === process.getuid());
      entry.inode = socket.ino;
      fs.chmodSync(entry.socketPath, 0o600);
      privateSocket(entry);
      await revalidate(entry);
      entry.ticket = crypto.randomBytes(32).toString('hex');
      return { view, ticket: entry.ticket, mode, ...(fixed ? { seat } : { projectId, sessionId }) };
    } catch {
      cancel();
      throw new Error('Raw terminal unavailable');
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  async function page(pathname, session) {
    const match = /^\/raw-terminal\/([a-f0-9]{32})\/(token)?$/.exec(pathname);
    requireRaw(match);
    const entry = lookup(match[1], session);
    current(entry);
    requireRaw(entry.ticket);
    if (match[2]) return { type: 'application/json', body: '{"token":""}' };
    requireRaw(!entry.loading);
    entry.loading = true;
    try {
      const body = await clientPage(entry);
      current(entry);
      return { type: 'text/html; charset=utf-8', body };
    } catch {
      close(entry);
      throw new Error('Raw terminal unavailable');
    }
  }

  async function upgrade(req, browser, head, session) {
    let entry;
    try {
      const route = /^\/raw-terminal\/([a-f0-9]{32})\/ws$/.exec(req.url);
      const proof = /^tty, ?tc-([a-f0-9]{64})$/.exec(req.headers['sec-websocket-protocol']);
      const key = req.headers['sec-websocket-key'];
      requireRaw(route && proof && req.method === 'GET' && req.headers['sec-websocket-version'] === '13' &&
        /^[a-zA-Z0-9+/]{22}==$/.test(key) && !head.length && !browser.destroyed);
      const pending = lookup(route[1], session);
      requireRaw(pending.ticket && crypto.timingSafeEqual(Buffer.from(proof[1]), Buffer.from(pending.ticket)));
      // Claim before the first await. A losing concurrent request cannot close
      // or inherit the winner's connection.
      entry = pending;
      entry.ticket = null;
      entry.browser = browser;
      const cancel = () => close(entry);
      browser.once('error', cancel);
      browser.once('close', cancel);
      current(entry);
      const local = connect(privateSocket(entry));
      entry.local = local;
      local.once('close', cancel);
      local.once('error', cancel);
      await require('node:events').once(local, 'connect', { signal: entry.abort.signal });
      await revalidate(entry);
      privateSocket(entry);
      requireRaw(!browser.destroyed && !local.destroyed);
      // Construct an allowlisted handshake. Never forward cookies, the ticket,
      // an Authorization header, query parameters or a client-supplied path.
      local.write(['GET /ws HTTP/1.1', 'Host: localhost', 'Connection: Upgrade', 'Upgrade: websocket',
        'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Protocol: tty', `Sec-WebSocket-Key: ${key}`, '', ''].join('\r\n'));
      local.pipe(browser);
      if (entry.request.mode === 'view') {
        const filter = viewFrames(entry.target.size);
        filter.once('error', cancel);
        browser.pipe(filter).pipe(local);
      } else {
        browser.pipe(local);
      }
      clearTimeout(entry.timer);
      entry.deadline = Math.min(session.expiresAt, now() + lifetimeMs);
      entry.timer = setTimeout(cancel, entry.deadline - now());
      entry.timer.unref();
      entry.watch = setInterval(async () => {
        if (entry.checking) return;
        entry.checking = true;
        try {
          await revalidate(entry);
        } catch {
          cancel();
        } finally {
          entry.checking = false;
        }
      }, 2000);
      entry.watch.unref();
    } catch {
      if (entry) close(entry);
      browser.destroy();
    }
  }

  return {
    mint, page, upgrade,
    cancel(view, session, fixed = false) {
      const entry = lookup(view, session);
      requireRaw(Boolean(entry.request.seat) === fixed);
      close(entry);
    },
    logout(id) { for (const entry of entries.values()) if (entry.sessionId === id) close(entry); },
    logoutUser(id) { for (const entry of entries.values()) if (entry.userId === id) close(entry); },
    shutdown() {
      shuttingDown = true;
      for (const entry of entries.values()) close(entry);
    }
  };
}

module.exports.createRawTerminals = createRawTerminals;
module.exports.rawTarget = rawTarget;
module.exports.rawArgs = rawArgs;
module.exports.utilityIdentity = utilityIdentity;
