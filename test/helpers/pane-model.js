'use strict';

/*
 * tmux with Claude Code panes in it, as a model (#4129): enough of both to show
 * what a session receives when text is typed into it. No process is started and
 * no real tmux is reached.
 *
 * `lib/tmux.js` asks tmux in two ways, and both end here:
 *
 *   - blocking, through `child_process.execSync` and `execFileSync`, taken over by
 *     `takeOverBlockingTmux` before any product module loads. Each command then
 *     holds the thread for as long as it takes, as the real one does;
 *   - in the background, through `tmux._async.execFile`.
 *
 * A pane holds what is in its composer. A paste is added to it, a line-kill
 * empties the row it is sent on, and Enter submits it.
 */

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const http = require('node:http');
const { Worker } = require('node:worker_threads');

const DIVIDER = '─'.repeat(78);
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
const ROW = 76;

/**
 * Hold the thread, as a blocking child process does.
 * @param {number} ms - Milliseconds
 * @returns {void}
 */
function hold(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Split a shell command as `lib/tmux.js` writes it: words, some in single quotes.
 * @param {string} command - The command
 * @returns {string[]}
 */
const words = (command) => (command.match(/(?:'[^']*'|[^\s'])+/g) || []).map((w) => w.replace(/'/g, ''));

/** The model that blocking commands go to, and every one of them that was asked for. */
const taken = { model: null, blocking: [] };

/**
 * Send every blocking tmux command and `sleep` of this process to the model.
 * Call it before a product module loads: they take these functions by name.
 * @returns {{model: (PaneModel|null), blocking: string[]}}
 */
function takeOverBlockingTmux() {
  for (const name of ['execSync', 'execFileSync', 'spawnSync']) {
    const real = childProcess[name];
    childProcess[name] = (...args) => {
      const argv = Array.isArray(args[1]) ? [args[0], ...args[1]] : words(String(args[0]));
      if (argv[0] !== 'tmux' && argv[0] !== 'sleep') return real(...args);
      taken.blocking.push(argv.join(' '));
      if (argv[0] === 'sleep') { hold(Number(argv[1]) * 1000 * (taken.model ? taken.model.sleepScale : 1)); return ''; }
      if (!taken.model) throw new Error(`no pane model is installed for: ${argv.join(' ')}`);
      hold(taken.model.commandMs);
      const got = taken.model.run(argv.slice(1));
      if (got.error) throw got.error;
      return got.stdout;
    };
  }
  return taken;
}

/** Panes by session name, and everything that was done to them. */
class PaneModel {
  /**
   * @param {object} [options]
   * @param {number} [options.commandMs=0] - How long one tmux command takes
   * @param {number} [options.sleepScale=1] - What a blocking `sleep` is multiplied with
   */
  constructor(options = {}) {
    this.commandMs = options.commandMs || 0;
    this.sleepScale = options.sleepScale ?? 1;
    this.panes = new Map();
    this.buffers = new Map();
    /** Every command that changes a pane, in the order it arrived. */
    this.typed = [];
    /** How many background commands have not answered yet. */
    this.underWay = 0;
    /** Called with each command before it takes effect, so a test can step in. */
    this.onCommand = null;
  }

  /**
   * Add a pane.
   * @param {string} name - Its session's name
   * @param {object} [state]
   * @param {string} [state.composer] - What is in its composer
   * @param {string[]} [state.screen] - Lines shown in place of a composer (a dialog)
   * @param {string[]} [state.history] - Rows that have scrolled off, above the screen
   * @param {string[]} [state.output] - Rows on the screen, above the composer
   * @returns {{composer: string, screen: (string[]|null), history: string[], output: string[], submitted: string[], at: number[]}}
   */
  add(name, state = {}) {
    const pane = { composer: state.composer || '', screen: state.screen || null, history: state.history || [], output: state.output || ['⏺ Done.', ''], submitted: [], at: [] };
    this.panes.set(name, pane);
    return pane;
  }

  /** Answer `lib/tmux.js`'s background commands. @param {object} tmux - The module @returns {void} */
  install(tmux) {
    taken.model = this;
    taken.blocking.length = 0;
    tmux._async.execFile = (bin, args, options, done) => {
      this.underWay += 1;
      setTimeout(() => {
        this.underWay -= 1;
        const got = this.run(args);
        done(got.error || null, got.stdout || '', got.error ? got.error.stderr : '');
      }, this.commandMs);
    };
  }

  /**
   * Wait until whoever asked for background commands has had every answer and
   * asks for no more. However busy the machine is, unlike a fixed wait.
   * @returns {Promise<void>}
   */
  async quiet() {
    // What follows an answer runs before the next turn, so a command it leads to is counted by then.
    do await new Promise((resolve) => { setImmediate(resolve); }); while (this.underWay > 0);
  }

  /**
   * Run one tmux command.
   * @param {string[]} argv - Its arguments
   * @returns {{stdout?: string, error?: Error}}
   */
  run(argv) {
    const fail = (stderr) => ({ error: Object.assign(new Error(`Command failed: ${stderr}`), { code: 1, status: 1, stderr }) });
    if (argv[0] === '-L') return fail("can't find session: the TCC server has none");
    const [command, ...rest] = argv;
    const after = (flag) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : null);
    if (this.onCommand) this.onCommand(command, rest);
    if (command === 'load-buffer') {
      this.buffers.set(after('-b'), require('node:fs').readFileSync(rest[rest.length - 1], 'utf8'));
      return { stdout: '' };
    }
    if (command === 'delete-buffer') return this.buffers.delete(after('-b')) ? { stdout: '' } : fail('unknown buffer');
    const name = String(after('-t') || '').replace(/^=|:$/g, '');
    const pane = this.panes.get(name);
    if (!pane) return fail(`can't find session: ${name}`);
    const drawn = this._draw(pane);
    if (command === 'has-session') return { stdout: '' };
    if (command === 'display-message') return { stdout: this._facts(rest[rest.length - 1], drawn) };
    if (command === 'capture-pane') {
      if (rest.includes('-e')) return { stdout: drawn.lines[drawn.y] };
      const from = Number(after('-S'));
      return { stdout: [...(from < 0 ? pane.history.slice(from) : []), ...drawn.lines, ''].join('\n') };
    }
    if (command === 'paste-buffer') {
      const text = this.buffers.get(after('-b'));
      if (text === undefined) return fail('no buffer');
      this.buffers.delete(after('-b'));
      this.typed.push(`${name} paste`);
      pane.composer += text;
      return { stdout: '' };
    }
    if (command === 'send-keys') return this._keys(name, pane, rest.slice(rest.indexOf('-t') + 2), fail);
    if (command === 'resize-window') return { stdout: '' };
    throw new Error(`the pane model does not know: ${argv.join(' ')}`);
  }

  /** Type keys into a pane. */
  _keys(name, pane, keys, fail) {
    if (keys[0] === '-X') return fail('not in a mode');
    this.typed.push(`${name} ${keys.join(' ')}`);
    if (keys.join(' ') === 'C-u') pane.composer = pane.composer.slice(0, Math.floor((pane.composer.length - 1) / ROW) * ROW);
    if (keys[0] === 'Enter' && pane.composer) {
      pane.submitted.push(pane.composer);
      pane.at.push(performance.now());
      pane.composer = '';
    }
    return { stdout: '' };
  }

  /** The pane as Claude Code draws it, and the row its cursor is on. */
  _draw(pane) {
    if (pane.screen) return { lines: pane.screen, y: 0, x: 0 };
    const rows = [];
    for (let i = 0; i < Math.max(1, pane.composer.length); i += ROW) rows.push(pane.composer.slice(i, i + ROW));
    const drawn = rows.map((r, i) => (i === 0 ? `❯\u00a0${r}` : `  ${r}`));
    const lines = [...pane.output, DIVIDER, ...drawn, DIVIDER, FOOTER];
    return { lines, y: pane.output.length + drawn.length, x: [...drawn[drawn.length - 1]].length };
  }

  /** What `display-message` prints for the formats `lib/tmux.js` asks for. */
  _facts(format, drawn) {
    const values = { alternate_on: 0, cursor_x: drawn.x, cursor_y: drawn.y, cursor_flag: 1, pane_height: drawn.lines.length, pane_current_command: 'node', window_width: 200, session_created: 1798160000 };
    return format.replace(/#\{(\w+)\}/g, (all, key) => {
      if (!(key in values)) throw new Error(`the pane model does not know ${all}`);
      return String(values[key]);
    });
  }
}

/**
 * Wait until `test` holds.
 * @param {() => boolean} test - Condition
 * @param {string} what - For the failure
 * @param {number} [ms] - How long to wait at most
 * @returns {Promise<void>}
 */
async function until(test, what, ms = 30000) {
  const end = Date.now() + ms;
  while (!test()) {
    assert.ok(Date.now() < end, `waited ${ms / 1000} s for ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

/** Let everything that is under way in the model come to rest. @param {number} [ms] - How long to give it @returns {Promise<void>} */
const rest = (ms = 60) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Ask a server of this thread for a page every 10 ms, from a thread of its own,
 * so a held server shows as requests that wait.
 * @param {object} t - The test, at whose end both are closed, also when it fails
 * @returns {Promise<{stop: () => Promise<Array<{sent: number, answered: number}>>}>} Times on this thread's clock
 */
async function askingFromOutside(t) {
  const server = http.createServer((req, res) => { res.end('ok'); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const http = require('node:http');
    const { performance } = require('node:perf_hooks');
    const now = () => performance.timeOrigin + performance.now();
    const got = []; let stop = false; let open = 0;
    const done = () => { if (stop && !open) parentPort.postMessage(got); };
    const timer = setInterval(() => {
      const sent = now(); open += 1;
      http.get({ host: '127.0.0.1', port: workerData, agent: false }, (res) => {
        res.resume(); res.on('end', () => { got.push({ sent, answered: now() }); open -= 1; done(); });
      });
    }, 10);
    parentPort.once('message', () => { clearInterval(timer); stop = true; done(); });
  `, { eval: true, workerData: server.address().port });
  t.after(async () => { await worker.terminate(); server.closeAllConnections(); server.close(); });
  return {
    stop: async () => {
      const answers = new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
      worker.postMessage('stop');
      const got = await answers;
      return got.map((a) => ({ sent: a.sent - performance.timeOrigin, answered: a.answered - performance.timeOrigin }));
    }
  };
}

module.exports = { PaneModel, takeOverBlockingTmux, askingFromOutside, rest, until };
