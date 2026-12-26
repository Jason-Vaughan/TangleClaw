'use strict';

// #3414 Part 1 — OpenClaw version reads stay cached for five minutes on both
// a real tag and an SSH timeout, concurrent callers share one read, and the
// dashboard does not probe /tunnel, /version or /update-available while the
// OpenClaw panel is closed.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration } = require('./helpers/lift');

const ocv = require('../lib/openclaw-version');
const LANDING_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

/**
 * A connection record shaped the way fetchVersion validates it.
 * @param {object} [over] - Fields that replace the fixture's.
 * @returns {object}
 */
function conn(over = {}) {
  return {
    id: 'c1',
    host: 'habitat.tail123678.ts.net',
    sshUser: 'u',
    sshKeyPath: '~/.ssh/k',
    instanceDir: '~/openclaw',
    ...over
  };
}

/**
 * An SSH rejection with the stderr an offline host produces.
 * @returns {Error}
 */
function sshTimeout() {
  return Object.assign(new Error('timeout'), { stderr: 'Connection timed out' });
}

describe('openclaw version cache (#3414)', () => {
  /** @type {Function} */
  let originalExec;

  beforeEach(() => {
    originalExec = ocv._internal.execAsync;
    ocv.clearRemoteVersionCache();
  });

  afterEach(() => {
    ocv._internal.execAsync = originalExec;
    ocv.clearRemoteVersionCache();
  });

  it('caches a positive version for the five-minute TTL', async () => {
    let calls = 0;
    ocv._internal.execAsync = async () => {
      calls += 1;
      return { stdout: 'OPENCLAW_IMAGE=ghcr.io/openclaw/openclaw:2026.5.28\n' };
    };
    const first = await ocv.fetchVersion(conn());
    const second = await ocv.fetchVersion(conn());
    assert.equal(first.version, '2026.5.28');
    assert.equal(first.cached, false);
    assert.equal(second.version, '2026.5.28');
    assert.equal(second.cached, true);
    assert.equal(calls, 1, 'a second read inside the TTL does not ssh');
    assert.equal(ocv._remoteVersionCache, ocv._cache, 'the named cache is the map callers already use');
    assert.equal(ocv.TTL_MS, 5 * 60 * 1000);
    ocv._cache.get('c1').fetchedAt -= 60 * 1000 + 1;
    await ocv.fetchVersion(conn());
    assert.equal(calls, 1, 'still cached past the old one-minute failure window');
    ocv._cache.get('c1').fetchedAt -= ocv.TTL_MS;
    const again = await ocv.fetchVersion(conn());
    assert.equal(again.cached, false);
    assert.equal(calls, 2, 'a read older than five minutes sshs again');
  });

  it('caches a null SSH timeout for the same five minutes', async () => {
    let calls = 0;
    ocv._internal.execAsync = async () => {
      calls += 1;
      throw sshTimeout();
    };
    const first = await ocv.fetchVersion(conn());
    const second = await ocv.fetchVersion(conn());
    assert.equal(first.version, null);
    assert.equal(first.cached, false);
    assert.match(first.error, /ssh read failed/);
    assert.equal(second.version, null);
    assert.equal(second.cached, true);
    assert.equal(second.error, first.error);
    assert.equal(calls, 1);
    assert.equal(ocv._cache.get('c1').failed, true);
    ocv._cache.get('c1').fetchedAt -= 60 * 1000 + 1;
    const within = await ocv.fetchVersion(conn());
    assert.equal(within.cached, true);
    assert.equal(calls, 1, 'an offline host is not contacted again after 60s');
    ocv.clearRemoteVersionCache();
    await ocv.fetchVersion(conn());
    assert.equal(calls, 2, 'clearRemoteVersionCache drops the negative entry');
    assert.equal(ocv._inflight.size, 0);
  });

  it('coalesces concurrent callers onto one SSH, including a timeout', async () => {
    let calls = 0;
    /** @type {Function[]} */
    const releases = [];
    ocv._internal.execAsync = () => {
      calls += 1;
      return new Promise((resolve, reject) => {
        releases.push(() => reject(sshTimeout()));
      });
    };
    const a = ocv.fetchVersion(conn());
    const b = ocv.fetchVersion(conn());
    const c = ocv.fetchVersion(conn({ id: 'c1' }));
    assert.equal(calls, 1, 'the second and third callers join the read already in flight');
    assert.equal(ocv._remoteVersionInFlight, ocv._inflight);
    assert.equal(ocv._inflight.size, 1);
    releases[0]();
    const results = await Promise.all([a, b, c]);
    for (const result of results) {
      assert.equal(result.version, null);
      assert.match(result.error, /timed out/);
    }
    assert.equal(calls, 1);
    assert.equal(ocv._inflight.size, 0, 'the in-flight entry is dropped once the read settles');
    const follow = await ocv.fetchVersion(conn());
    assert.equal(follow.cached, true);
    assert.equal(calls, 1, 'the shared timeout is what the next caller is served');
  });
});

/**
 * URLs that are the per-connection OpenClaw probes, not the connection list.
 * @param {Array<{url: string}>} calls - Recorded api() calls.
 * @returns {string[]}
 */
function probeUrls(calls) {
  return calls
    .map((call) => call.url)
    .filter((url) => url.includes('/tunnel') || url.includes('/version') || url.includes('/update-available'));
}

/**
 * Drain microtasks so a probe the loader does not await still records its URL.
 * @returns {Promise<void>}
 */
async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/**
 * A sandbox running the real landing and ui functions against a fake document.
 * @returns {object}
 */
function browserSandbox() {
  const calls = [];
  const connections = [{
    id: 'c1',
    name: 'Habitat',
    host: 'habitat.tail123678.ts.net',
    port: 18789,
    sshUser: 'u',
    sshKeyPath: '~/.ssh/k',
    instanceDir: '~/openclaw',
    localPort: 18789
  }];
  /**
   * One stand-in element.
   * @param {string} id
   * @returns {object}
   */
  const element = (id) => ({
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    className: '',
    disabled: false,
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    dispatchEvent() {},
    contains: () => false,
    querySelectorAll: () => []
  });
  const els = {
    openclawPanel: element('openclawPanel'),
    openclawToggle: element('openclawToggle'),
    openclawCount: element('openclawCount'),
    startupPromptEditor: element('startupPromptEditor'),
    startupPromptRevision: element('startupPromptRevision'),
    startupPromptFirers: element('startupPromptFirers')
  };
  const api = async (url) => {
    calls.push({ url });
    if (url === '/api/openclaw/connections') return { connections };
    if (url === '/api/startup-prompt') return { revision: 3, text: 'read the launch context', firerProjectIds: [] };
    if (url === '/api/projects') return { projects: [{ id: 1, name: 'alpha' }] };
    if (url.endsWith('/tunnel')) return { active: false };
    if (url.endsWith('/version')) return { version: '2026.5.28' };
    if (url.endsWith('/update-available')) return { updateAvailable: false };
    return null;
  };
  const document = {
    activeElement: null,
    querySelector: () => null,
    getElementById: (id) => {
      if (els[id]) return els[id];
      if (els.openclawPanel.innerHTML.includes(`id="${id}"`)) {
        return { textContent: '', title: '' };
      }
      return null;
    }
  };
  const state = {
    projects: [],
    openclawConnections: [],
    openclawOpen: false,
    openclawItemsOpen: {},
    openclawTunnelStatus: {}
  };
  const ctx = {
    state,
    api,
    document,
    calls,
    els,
    JSON,
    Number,
    Set,
    Array,
    Promise,
    String,
    encodeURIComponent,
    CustomEvent
  };
  vm.createContext(ctx);
  vm.runInContext([
    liftDeclaration(LANDING_SRC, 'function esc('),
    liftDeclaration(LANDING_SRC, 'function jsArg(value)'),
    liftDeclaration(UI_SRC, 'function renderKeepingFoldFocus('),
    liftDeclaration(UI_SRC, 'function renderOpenclawConnections('),
    liftDeclaration(LANDING_SRC, 'async function _checkOpenclawUpdatesAvailable('),
    liftDeclaration(LANDING_SRC, 'async function loadOpenclawConnections('),
    liftDeclaration(UI_SRC, 'function toggleOpenclaw('),
    liftDeclaration(LANDING_SRC, 'function announceFilled('),
    liftDeclaration(LANDING_SRC, 'async function loadStartupPrompt(')
  ].join('\n'), ctx);
  return ctx;
}

describe('lazy OpenClaw probes and startup-prompt reuse (#3414)', () => {
  it('a closed panel refreshes the count and does not probe', async () => {
    const ctx = browserSandbox();
    await ctx.loadOpenclawConnections();
    await flush();
    assert.equal(String(ctx.els.openclawCount.textContent), '1');
    assert.deepEqual(probeUrls(ctx.calls), []);
    assert.equal(ctx.calls.filter((call) => call.url === '/api/openclaw/connections').length, 1);
  });

  it('an open panel probes tunnel, version and update-available', async () => {
    const ctx = browserSandbox();
    ctx.state.openclawOpen = true;
    await ctx.loadOpenclawConnections();
    await flush();
    const urls = probeUrls(ctx.calls);
    assert.ok(urls.some((url) => url.endsWith('/c1/tunnel')), urls.join(','));
    assert.ok(urls.some((url) => url.endsWith('/c1/version')), urls.join(','));
    assert.ok(urls.some((url) => url.endsWith('/c1/update-available')), urls.join(','));
  });

  it('opening the panel starts the probes; closing it does not', async () => {
    const ctx = browserSandbox();
    ctx.toggleOpenclaw();
    await flush();
    assert.equal(ctx.state.openclawOpen, true);
    const opened = probeUrls(ctx.calls);
    assert.ok(opened.some((url) => url.includes('/version')), opened.join(','));
    ctx.calls.length = 0;
    ctx.toggleOpenclaw();
    await flush();
    assert.equal(ctx.state.openclawOpen, false);
    assert.deepEqual(probeUrls(ctx.calls), [], 'closing does not start another probe round');
  });

  it('loadStartupPrompt reuses state.projects when the list is already loaded', async () => {
    const ctx = browserSandbox();
    ctx.state.projects = [{ id: 2, name: 'Zeta' }, { id: 1, name: 'alpha' }];
    await ctx.loadStartupPrompt();
    assert.equal(ctx.calls.some((call) => call.url === '/api/projects'), false);
    assert.ok(ctx.calls.some((call) => call.url === '/api/startup-prompt'));
    assert.match(ctx.els.startupPromptFirers.innerHTML, /Zeta/);
    assert.ok(ctx.els.startupPromptFirers.innerHTML.indexOf('alpha') < ctx.els.startupPromptFirers.innerHTML.indexOf('Zeta'));
  });

  it('loadStartupPrompt still fetches projects when the list is empty', async () => {
    const ctx = browserSandbox();
    await ctx.loadStartupPrompt();
    assert.ok(ctx.calls.some((call) => call.url === '/api/projects'));
    assert.match(ctx.els.startupPromptFirers.innerHTML, /alpha/);
  });
});
