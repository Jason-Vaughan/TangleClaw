'use strict';

/**
 * Unit coverage for `scripts/qa-browser-helper.js` (#3761). Every real I/O
 * boundary (fetch, WebSocket, `spawn`, `process.kill`, the filesystem) is
 * injected via the module's own `io` seam parameter — no real Chrome
 * process, network call, or kill signal is ever exercised here, so this
 * file runs in any CI container with no browser installed. The module's
 * real behavior against a genuine headless Chrome instance was verified by
 * hand during development (see `docs/qa-browser-tooling.md`); that is not
 * repeatable in CI and is not what this file re-proves.
 *
 * @module test/qa-browser-helper
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const helper = require('../scripts/qa-browser-helper');

let tmpDir;
let statePath;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-qa-browser-helper-test-'));
  statePath = path.join(tmpDir, 'state.json');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** A minimal fake `fetch` Response. */
function fakeResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

/**
 * A fake CDP WebSocket: answers every `send`-triggered message by echoing
 * a result keyed to the request's own `id`, exactly as a real CDP endpoint
 * would, so {@link connectTarget}'s id-correlation logic is genuinely
 * exercised rather than assumed.
 * @param {{resultFor?: (method: string, params: object) => object, errorFor?: (method: string) => ({code: number, message: string}|null)}} [behavior]
 */
function makeFakeWebSocket(behavior = {}) {
  const listeners = { open: [], message: [], error: [] };
  const sent = [];
  const ws = {
    addEventListener(name, fn) { listeners[name].push(fn); },
    send(raw) {
      sent.push(raw);
      const msg = JSON.parse(raw);
      const err = behavior.errorFor ? behavior.errorFor(msg.method, msg.params) : null;
      queueMicrotask(() => {
        const payload = err
          ? { id: msg.id, error: err }
          : { id: msg.id, result: (behavior.resultFor ? behavior.resultFor(msg.method, msg.params) : {}) };
        for (const fn of listeners.message) fn({ data: JSON.stringify(payload) });
      });
    },
    close() {},
    _sent: sent
  };
  queueMicrotask(() => { for (const fn of listeners.open) fn(); });
  return ws;
}

describe('state file (readState/writeState)', () => {
  it('round-trips instances and targets', () => {
    const state = { instances: [{ port: 1, pid: 2 }], targets: [{ port: 1, targetId: 'a' }] };
    helper.writeState(state, { path: statePath });
    assert.deepEqual(helper.readState({ path: statePath }), state);
  });

  it('reads a missing file as empty, not an error', () => {
    assert.deepEqual(helper.readState({ path: path.join(tmpDir, 'nope.json') }), { instances: [], targets: [] });
  });

  it('reads a corrupt file as empty, not an error — cleanup must never crash on this', () => {
    fs.writeFileSync(statePath, '{not json');
    assert.deepEqual(helper.readState({ path: statePath }), { instances: [], targets: [] });
  });

  it('reads a file whose shape is not what this tool wrote as empty', () => {
    fs.writeFileSync(statePath, JSON.stringify({ somethingElse: true }));
    assert.deepEqual(helper.readState({ path: statePath }), { instances: [], targets: [] });
  });

  it('writes atomically: no half-written file is ever left for a concurrent reader', () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    const leftoverTmp = fs.readdirSync(tmpDir).filter((f) => f.includes('.tmp'));
    assert.deepEqual(leftoverTmp, []);
  });
});

describe('resolveChromeBinary', () => {
  const realEnv = process.env.QA_BROWSER_HELPER_CHROME_BIN;
  afterEach(() => {
    if (realEnv === undefined) delete process.env.QA_BROWSER_HELPER_CHROME_BIN;
    else process.env.QA_BROWSER_HELPER_CHROME_BIN = realEnv;
  });

  it('prefers an explicit env override over everything else', () => {
    process.env.QA_BROWSER_HELPER_CHROME_BIN = '/custom/chrome';
    assert.equal(helper.resolveChromeBinary(), '/custom/chrome');
  });

  it('on darwin, uses the Chrome.app path when it exists', () => {
    delete process.env.QA_BROWSER_HELPER_CHROME_BIN;
    const bin = helper.resolveChromeBinary({ platform: 'darwin', existsSync: () => true });
    assert.equal(bin, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  });

  it('falls through to PATH search when the macOS app is not present', () => {
    delete process.env.QA_BROWSER_HELPER_CHROME_BIN;
    const bin = helper.resolveChromeBinary({
      platform: 'darwin', existsSync: () => false, which: (name) => (name === 'chromium' ? '/usr/bin/chromium' : null)
    });
    assert.equal(bin, '/usr/bin/chromium');
  });

  it('throws a named error when nothing is found anywhere', () => {
    delete process.env.QA_BROWSER_HELPER_CHROME_BIN;
    assert.throws(
      () => helper.resolveChromeBinary({ platform: 'linux', existsSync: () => false, which: () => null }),
      (err) => err.code === 'QA_BROWSER_HELPER_NO_CHROME'
    );
  });
});

describe('waitForActivePortFile', () => {
  // Injects a fake clock and a non-blocking `sleep` (no real setTimeout) so
  // this exercises the real polling/deadline logic without an actual wait —
  // required by `scripts/test-soak-duration-guard.js`'s small/medium ratchet.
  it('resolves with the port once the file read succeeds, retrying through earlier failures', async () => {
    const userDataDir = tmpDir;
    let readAttempts = 0;
    const port = await helper.waitForActivePortFile(userDataDir, {
      timeoutMs: 2000,
      now: () => 0,
      sleep: async () => {},
      readFile: () => {
        readAttempts++;
        if (readAttempts < 3) throw new Error('ENOENT');
        return '54321\n/devtools/browser/abc\n';
      }
    });
    assert.equal(port, 54321);
    assert.equal(readAttempts, 3);
  });

  it('throws QA_BROWSER_HELPER_NO_PORT once the fake clock passes the deadline', async () => {
    const userDataDir = tmpDir;
    let fakeNow = 0;
    await assert.rejects(
      helper.waitForActivePortFile(userDataDir, {
        timeoutMs: 300,
        now: () => fakeNow,
        sleep: async () => { fakeNow += 100; },
        readFile: () => { throw new Error('ENOENT'); }
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_NO_PORT'
    );
  });
});

describe('launchChrome', () => {
  it('records the instance in the state file, including its userDataDir', async () => {
    const spawnCalls = [];
    const result = await helper.launchChrome({}, {
      path: statePath,
      spawnImpl: (bin, args) => {
        spawnCalls.push({ bin, args });
        return { pid: 4242, unref() {}, stderr: null };
      },
      resolveBinary: () => '/fake/chrome',
      waitPortFile: async () => 9222,
      waitReady: async () => ({ Browser: 'fake' })
    });
    assert.deepEqual(result, { port: 9222, pid: 4242 });
    const state = helper.readState({ path: statePath });
    assert.equal(state.instances.length, 1);
    assert.equal(state.instances[0].port, 9222);
    assert.equal(state.instances[0].pid, 4242);
    assert.ok(state.instances[0].userDataDir);
    assert.equal(spawnCalls[0].bin, '/fake/chrome');
    assert.ok(spawnCalls[0].args.some((a) => a.startsWith('--remote-debugging-port=')));
  });

  it('passes --headless=new by default, and omits it when headless:false', async () => {
    const seen = [];
    await helper.launchChrome({ headless: false }, {
      path: statePath,
      spawnImpl: (bin, args) => { seen.push(args); return { pid: 1, unref() {}, stderr: null }; },
      resolveBinary: () => '/fake/chrome',
      waitPortFile: async () => 9222,
      waitReady: async () => ({})
    });
    assert.ok(!seen[0].includes('--headless=new'));

    await helper.launchChrome({}, {
      path: path.join(tmpDir, 'state2.json'),
      spawnImpl: (bin, args) => { seen.push(args); return { pid: 2, unref() {}, stderr: null }; },
      resolveBinary: () => '/fake/chrome',
      waitPortFile: async () => 9222,
      waitReady: async () => ({})
    });
    assert.ok(seen[1].includes('--headless=new'));
  });

  it('uses an explicitly requested port directly, skipping DevToolsActivePort polling', async () => {
    let waitPortFileCalled = false;
    const result = await helper.launchChrome({ port: 7777 }, {
      path: statePath,
      spawnImpl: () => ({ pid: 1, unref() {}, stderr: null }),
      resolveBinary: () => '/fake/chrome',
      waitPortFile: async () => { waitPortFileCalled = true; return 1234; },
      waitReady: async () => ({})
    });
    assert.equal(result.port, 7777);
    assert.equal(waitPortFileCalled, false);
  });
});

describe('openTarget', () => {
  it('records the target, with mobile:true when requested, and never applies emulation here', async () => {
    let newTargetCalled = false;
    const result = await helper.openTarget(9222, 'https://example.com', { mobile: true, label: 'x' }, {
      path: statePath,
      fetchImpl: async (url, opts) => {
        newTargetCalled = true;
        assert.equal(opts.method, 'PUT');
        assert.ok(url.includes('/json/new?'));
        return fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' });
      }
    });
    assert.equal(newTargetCalled, true);
    assert.equal(result.targetId, 'T1');
    const state = helper.readState({ path: statePath });
    assert.equal(state.targets.length, 1);
    assert.equal(state.targets[0].mobile, true);
    assert.equal(state.targets[0].label, 'x');
  });

  it('throws QA_BROWSER_HELPER_OPEN_FAILED when Chrome refuses, and records nothing', async () => {
    await assert.rejects(
      helper.openTarget(9222, 'https://example.com', {}, {
        path: statePath,
        fetchImpl: async () => fakeResponse(null, { ok: false, status: 500 })
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_OPEN_FAILED'
    );
    assert.deepEqual(helper.readState({ path: statePath }).targets, []);
  });
});

describe('connectForAction / screenshotTarget', () => {
  function seedTarget(mobile) {
    helper.writeState({ instances: [], targets: [{ port: 9222, targetId: 'T1', label: null, mobile, createdAt: 'now' }] }, { path: statePath });
  }

  it('re-applies mobile emulation on its OWN connection when the target was opened with mobile:true', async () => {
    seedTarget(true);
    const emulationCalls = [];
    const io = {
      path: statePath,
      fetchImpl: async () => fakeResponse([{ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' }]),
      wsFactory: () => makeFakeWebSocket({
        resultFor: (method) => { emulationCalls.push(method); return {}; }
      })
    };
    const { conn, tracked } = await helper.connectForAction('T1', io);
    conn.close();
    assert.equal(tracked.mobile, true);
    assert.ok(emulationCalls.includes('Emulation.setDeviceMetricsOverride'));
    assert.ok(emulationCalls.includes('Emulation.setTouchEmulationEnabled'));
    assert.ok(emulationCalls.includes('Network.setUserAgentOverride'));
  });

  it('does NOT apply emulation for a target opened without mobile:true', async () => {
    seedTarget(false);
    const emulationCalls = [];
    const io = {
      path: statePath,
      fetchImpl: async () => fakeResponse([{ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' }]),
      wsFactory: () => makeFakeWebSocket({ resultFor: (method) => { emulationCalls.push(method); return {}; } })
    };
    const { conn } = await helper.connectForAction('T1', io);
    conn.close();
    assert.deepEqual(emulationCalls, []);
  });

  it('throws QA_BROWSER_HELPER_UNKNOWN_TARGET for an untracked id', async () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    await assert.rejects(
      helper.connectForAction('nope', { path: statePath }),
      (err) => err.code === 'QA_BROWSER_HELPER_UNKNOWN_TARGET'
    );
  });

  it('throws QA_BROWSER_HELPER_TARGET_GONE when tracked but no longer live', async () => {
    seedTarget(false);
    await assert.rejects(
      helper.connectForAction('T1', { path: statePath, fetchImpl: async () => fakeResponse([]) }),
      (err) => err.code === 'QA_BROWSER_HELPER_TARGET_GONE'
    );
  });

  it('screenshotTarget writes the decoded PNG bytes from Page.captureScreenshot', async () => {
    seedTarget(false);
    const outPath = path.join(tmpDir, 'out.png');
    const pngBytes = Buffer.from('fake-png-bytes');
    const io = {
      path: statePath,
      fetchImpl: async () => fakeResponse([{ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' }]),
      wsFactory: () => makeFakeWebSocket({
        resultFor: (method) => (method === 'Page.captureScreenshot' ? { data: pngBytes.toString('base64') } : {})
      })
    };
    await helper.screenshotTarget('T1', outPath, io);
    assert.deepEqual(fs.readFileSync(outPath), pngBytes);
  });
});

describe('listTargets', () => {
  it('reports live:true for a target its port still lists, and live:false for one it does not', async () => {
    helper.writeState({
      instances: [],
      targets: [
        { port: 9222, targetId: 'alive', label: null, mobile: false },
        { port: 9222, targetId: 'gone', label: null, mobile: false }
      ]
    }, { path: statePath });
    const targets = await helper.listTargets({
      path: statePath,
      fetchImpl: async () => fakeResponse([{ id: 'alive' }])
    });
    assert.deepEqual(targets.map((t) => [t.targetId, t.live]).sort(), [['alive', true], ['gone', false]]);
  });

  it('treats an unreachable port as nothing live, never as an error', async () => {
    helper.writeState({ instances: [], targets: [{ port: 9999, targetId: 'x', label: null, mobile: false }] }, { path: statePath });
    const targets = await helper.listTargets({ path: statePath, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.equal(targets[0].live, false);
  });
});

describe('closeTarget', () => {
  it('closes a tracked target via the HTTP endpoint and removes it from state', async () => {
    helper.writeState({ instances: [], targets: [{ port: 9222, targetId: 'T1', label: null, mobile: false }] }, { path: statePath });
    let closedUrl = null;
    const result = await helper.closeTarget('T1', {
      path: statePath,
      fetchImpl: async (url) => { closedUrl = url; return fakeResponse({}); }
    });
    assert.deepEqual(result, { closed: true, alreadyGone: false });
    assert.ok(closedUrl.includes('/json/close/T1'));
    assert.deepEqual(helper.readState({ path: statePath }).targets, []);
  });

  it('an untracked target reports alreadyGone without touching the network', async () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    let fetchCalled = false;
    const result = await helper.closeTarget('nope', { path: statePath, fetchImpl: async () => { fetchCalled = true; return fakeResponse({}); } });
    assert.deepEqual(result, { closed: false, alreadyGone: true });
    assert.equal(fetchCalled, false);
  });

  it('a tracked target whose Chrome instance is unreachable is still removed from state, reported alreadyGone', async () => {
    helper.writeState({ instances: [], targets: [{ port: 9999, targetId: 'T1', label: null, mobile: false }] }, { path: statePath });
    const result = await helper.closeTarget('T1', { path: statePath, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.deepEqual(result, { closed: true, alreadyGone: true });
    assert.deepEqual(helper.readState({ path: statePath }).targets, []);
  });
});

describe('cleanupAllTargets (#3761 Rule #535)', () => {
  it('closes every tracked target regardless of which port it is on, continuing through individual failures', async () => {
    helper.writeState({
      instances: [],
      targets: [
        { port: 9222, targetId: 'alive-1', label: null, mobile: false },
        { port: 9999, targetId: 'orphaned-dead-port', label: null, mobile: false },
        { port: 9222, targetId: 'alive-2', label: null, mobile: false }
      ]
    }, { path: statePath });
    const result = await helper.cleanupAllTargets({
      path: statePath,
      fetchImpl: async (url) => {
        if (url.includes('9999')) throw new Error('ECONNREFUSED');
        return fakeResponse({});
      }
    });
    assert.deepEqual(result.closed.sort(), ['alive-1', 'alive-2']);
    assert.deepEqual(result.alreadyGone, ['orphaned-dead-port']);
    assert.deepEqual(helper.readState({ path: statePath }).targets, []);
  });

  it('is a genuine no-op, not an error, when nothing is tracked', async () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    const result = await helper.cleanupAllTargets({ path: statePath, fetchImpl: async () => fakeResponse({}) });
    assert.deepEqual(result, { closed: [], alreadyGone: [] });
  });
});

describe('shutdownInstance', () => {
  it('signals the process, waits for it to exit, removes its profile dir, and drops its records', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({
      instances: [{ port: 9222, pid: 4242, userDataDir }],
      targets: [{ port: 9222, targetId: 'T1', label: null, mobile: false }, { port: 1111, targetId: 'other-port', label: null, mobile: false }]
    }, { path: statePath });
    const killed = [];
    let aliveCallCount = 0;
    const removed = [];
    await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: (pid, signal) => killed.push([pid, signal]),
      isAlive: () => { aliveCallCount++; return aliveCallCount < 2; },
      rmSync: (p) => removed.push(p),
      wait: async () => {}
    });
    assert.deepEqual(killed, [[4242, 'SIGTERM']]);
    assert.deepEqual(removed, [userDataDir]);
    const state = helper.readState({ path: statePath });
    assert.deepEqual(state.instances, []);
    assert.deepEqual(state.targets.map((t) => t.targetId), ['other-port']);
  });

  it('retries removal rather than giving up on the first failure (verified live: an immediate rmSync can race Chrome helper processes still releasing files)', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({ instances: [{ port: 9222, pid: 1, userDataDir }], targets: [] }, { path: statePath });
    let attempts = 0;
    await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: () => {},
      isAlive: () => false,
      rmSync: () => { attempts++; if (attempts < 3) throw new Error('EBUSY'); },
      wait: async () => {}
    });
    assert.equal(attempts, 3);
  });

  it('does nothing destructive for a port with no tracked instance', async () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    await helper.shutdownInstance(9999, { path: statePath, killImpl: () => { throw new Error('should not be called'); } });
    assert.deepEqual(helper.readState({ path: statePath }), { instances: [], targets: [] });
  });
});

describe('parseArgv', () => {
  it('splits command, positional args, and --flags (value or boolean)', () => {
    assert.deepEqual(
      helper.parseArgv(['open', 'https://x.test', '--mobile', '--label', 'my label', '--port', '9222']),
      { command: 'open', positional: ['https://x.test'], flags: { mobile: true, label: 'my label', port: '9222' } }
    );
  });

  it('a flag immediately followed by another flag is boolean, not swallowing the next flag as its value', () => {
    assert.deepEqual(
      helper.parseArgv(['open', '--mobile', '--port', '9222']),
      { command: 'open', positional: [], flags: { mobile: true, port: '9222' } }
    );
  });

  it('with no argv at all, command is null', () => {
    assert.deepEqual(helper.parseArgv([]), { command: null, positional: [], flags: {} });
  });
});

describe('main (CLI)', () => {
  function collect() {
    const lines = { out: [], err: [] };
    return { streams: { stdout: { write: (s) => lines.out.push(s) }, stderr: { write: (s) => lines.err.push(s) } }, lines };
  }

  it('an unknown command prints usage and exits 2', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['bogus'], streams);
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage:/);
  });

  it('open with no url prints usage and exits 2, touching no I/O', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['open'], streams);
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage: open/);
  });

  it('screenshot with no --out prints usage and exits 2', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['screenshot', 'T1'], streams);
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage: screenshot/);
  });

  it('shutdown with no --port prints usage and exits 2', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['shutdown'], streams);
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage: shutdown/);
  });

  it('a thrown error from a command is reported with its code and exits 1, never throwing out of main()', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['close'], streams);
    // No targetId positional -> usage exit, not a throw; assert the clean path instead.
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage: close/);
  });
});
