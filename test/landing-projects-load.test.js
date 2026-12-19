'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const store = require('../lib/store');
const projects = require('../lib/projects');
const { liftDeclaration } = require('./helpers/lift');

// #2771 — the dashboard's project-list poll was slow/unbounded because every
// poll re-ran the per-project scanner-child read, serially, for the whole
// fleet, and `/api/awareness` was awaited only after `/api/projects`
// resolved. Server side: `lib/projects.js#listProjects` now caches each
// project's facts for `FACTS_CACHE_TTL_MS`. Client side: `public/landing.js`
// `loadProjects` now fetches both endpoints in parallel and shows something
// when the fetch fails, rather than returning silently.

describe('listProjects facts cache (#2771, server side)', () => {
  let tmpDir;
  let originalReadProjectFacts;

  // A fresh store PER TEST (#2948 Round 4), not once for the whole describe:
  // Round 3's global serial facts-refresh queue (MAX_CONCURRENT_FACTS_REFRESHES)
  // means every project any sibling test left registered now competes for the
  // SAME one admission slot, so a test asserting "my project's read starts
  // promptly" could be stuck behind however many sibling projects preceded it
  // in iteration order — exactly what broke two of these tests on a slower CI
  // runner even with a generous poll budget. A fresh store removes the
  // variable entirely rather than tuning tick counts against it.
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-projects-cache-'));
    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const cfg = store.config.load();
    cfg.projectsDir = projectsDir;
    store.config.save(cfg);
    projects._resetFactsCache();
    originalReadProjectFacts = projects._internal.readProjectFacts;
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function afterEachRestore() {
    projects._internal.readProjectFacts = originalReadProjectFacts;
  }

  /** Count calls and delegate to the real implementation. */
  function countingFacts() {
    const calls = [];
    projects._internal.readProjectFacts = async (project, opts) => {
      calls.push(project.name);
      return originalReadProjectFacts(project, opts);
    };
    return calls;
  }

  it('serves cached facts on a second call within the TTL — no second scanner read', async () => {
    const result = projects.createProject({ name: 'cache-hit-project' });
    assert.ok(result.project);
    const calls = countingFacts();
    try {
      await projects.listProjects();
      assert.equal(calls.filter((n) => n === 'cache-hit-project').length, 1, 'first call reads fresh facts');
      await projects.listProjects();
      assert.equal(calls.filter((n) => n === 'cache-hit-project').length, 1,
        'second call within the TTL must not read the scanner again');
    } finally {
      afterEachRestore();
    }
  });

  it('reads fresh facts again once the cache entry is older than FACTS_CACHE_TTL_MS', async () => {
    const result = projects.createProject({ name: 'cache-expiry-project' });
    assert.ok(result.project);
    const calls = countingFacts();
    try {
      await projects.listProjects();
      // Filtered by name, not a raw count, defensively — this store is fresh
      // per test (#2948 Round 4), but the pattern costs nothing to keep.
      assert.equal(calls.filter((n) => n === 'cache-expiry-project').length, 1);
      // Fast-forward past the TTL rather than waiting it out for real.
      const realNow = Date.now;
      Date.now = () => realNow() + projects.FACTS_CACHE_TTL_MS + 1000;
      try {
        await projects.listProjects();
      } finally {
        Date.now = realNow;
      }
      assert.equal(calls.filter((n) => n === 'cache-expiry-project').length, 2,
        'a stale cache entry must be refreshed, not served forever');
    } finally {
      afterEachRestore();
    }
  });

  it('a project with no cache entry yet still gets fresh facts even while a SIBLING project is warm', async () => {
    const a = projects.createProject({ name: 'already-cached-project' });
    assert.ok(a.project);
    await projects.listProjects(); // warms the cache for 'already-cached-project'

    const calls = countingFacts();
    try {
      const b = projects.createProject({ name: 'brand-new-project' });
      assert.ok(b.project);
      await projects.listProjects();
      assert.equal(calls.filter((n) => n === 'already-cached-project').length, 0,
        'the warm project must not be re-read');
      assert.equal(calls.filter((n) => n === 'brand-new-project').length, 1,
        'the new project has no cache entry and must be read');
    } finally {
      afterEachRestore();
    }
  });

  it('coalesces concurrent listProjects() calls into one in-flight read per project (#2948)', async () => {
    const result = projects.createProject({ name: 'concurrent-facts-project' });
    assert.ok(result.project);
    const calls = [];
    const releasers = [];
    projects._internal.readProjectFacts = async (p, opts) => {
      calls.push(p.name);
      if (p.name === 'concurrent-facts-project') {
        await new Promise((resolve) => { releasers.push(resolve); });
      }
      return originalReadProjectFacts(p, opts);
    };
    try {
      const p1 = projects.listProjects();
      const p2 = projects.listProjects();
      // Earlier tests in this describe left their own projects registered
      // (the file's own comment on this pattern applies here too), so this
      // project's turn in each call's sequential per-project loop may be
      // several real reads away — poll instead of assuming one tick reaches it.
      for (let tick = 0; tick < 100 && releasers.length === 0; tick += 1) {
        await new Promise((resolve) => { setImmediate(resolve); });
      }
      assert.equal(releasers.length, 1, 'only one read must actually be pending for the held project');
      assert.equal(calls.filter((n) => n === 'concurrent-facts-project').length, 1,
        'two concurrent listProjects() calls must share one in-flight read for the same project');
      releasers[0]();
      const [facts1, facts2] = await Promise.all([p1, p2]);
      assert.ok(Array.isArray(facts1) && Array.isArray(facts2));
    } finally {
      afterEachRestore();
    }
  });
});

describe('listProjects facts stale-while-revalidate + serial background refresh (#2948, isolated)', () => {
  // A fresh store PER TEST, not per describe or the shared one above: these
  // tests reason about an EXACT count of in-flight/queued background
  // refreshes among a KNOWN set of projects, which only holds if no SIBLING
  // test's own registered project is also competing for
  // MAX_CONCURRENT_FACTS_REFRESHES' one slot — `_resetFactsCache()` alone
  // clears the cache but not the store's registered projects, so a fresh
  // store per test is what actually isolates them from each other.
  let tmpDir;
  let originalReadProjectFacts;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-projects-swr-'));
    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const cfg = store.config.load();
    cfg.projectsDir = projectsDir;
    store.config.save(cfg);
    projects._resetFactsCache();
    originalReadProjectFacts = projects._internal.readProjectFacts;
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function afterEachRestore() {
    projects._internal.readProjectFacts = originalReadProjectFacts;
  }

  it('stale-while-revalidate: answers with the stale snapshot immediately, before a held background refresh completes (PRR-B R-Gate Round 1, #2948)', async () => {
    const result = projects.createProject({ name: 'swr-facts-project' });
    assert.ok(result.project);
    await projects.listProjects(); // warms the cache with the real facts

    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const calls = [];
    projects._internal.readProjectFacts = async (p, opts) => {
      calls.push(p.name);
      if (p.name !== 'swr-facts-project') return originalReadProjectFacts(p, opts);
      await held;
      return originalReadProjectFacts(p, opts);
    };

    const realNow = Date.now;
    Date.now = () => realNow() + projects.FACTS_CACHE_TTL_MS + 1000;
    try {
      const started = Date.now();
      // Must resolve immediately — the stale snapshot — rather than hang on
      // the held background refresh it starts (a bare `await` on the stub
      // without this fix would never return, since `held` isn't released yet).
      await projects.listProjects();
      assert.ok(Date.now() - started < 50,
        'a stale entry must answer immediately, not wait on the background refresh');
      assert.equal(calls.filter((n) => n === 'swr-facts-project').length, 1,
        'the stale-serving call still STARTS exactly one background refresh');

      release();
      // Poll until the background refresh's own chain (held -> readProjectFacts
      // -> cache write -> inflight cleanup) has actually landed: once it has,
      // a further call reads the now-fresh cache rather than starting another
      // refresh, so the call count stops climbing. Each iteration's own call
      // may itself join the still-in-flight single-flighted refresh (another
      // harmless, uncounted join) rather than start a second one, so a flat
      // count across two consecutive polls is the real signal, not a fixed
      // tick budget.
      let countAfter;
      for (let tick = 0; tick < 200; tick += 1) {
        await new Promise((r) => setImmediate(r));
        await projects.listProjects();
        const countNow = calls.filter((n) => n === 'swr-facts-project').length;
        if (countNow === countAfter) break;
        countAfter = countNow;
      }
      assert.equal(countAfter, 1,
        'once the background refresh lands, further calls read the now-fresh cache rather than starting another');
    } finally {
      Date.now = realNow;
      afterEachRestore();
    }
  });

  it('stale-while-revalidate: a rejecting background refresh neither breaks the stale response nor wedges the cache (#2948)', async () => {
    const result = projects.createProject({ name: 'swr-facts-error-project' });
    assert.ok(result.project);
    await projects.listProjects(); // warms the cache

    let shouldFail = true;
    let attempts = 0;
    projects._internal.readProjectFacts = async (p, opts) => {
      if (p.name !== 'swr-facts-error-project') return originalReadProjectFacts(p, opts);
      attempts += 1;
      if (shouldFail) throw new Error('simulated refresh failure');
      return originalReadProjectFacts(p, opts);
    };

    const realNow = Date.now;
    Date.now = () => realNow() + projects.FACTS_CACHE_TTL_MS + 1000;
    try {
      // The failing background refresh must not reject/throw into this call.
      const facts = await projects.listProjects();
      assert.ok(facts.find((f) => f.name === 'swr-facts-error-project'),
        'the stale snapshot still answers even though its background refresh is about to fail');

      for (let tick = 0; tick < 200 && attempts < 1; tick += 1) {
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(attempts, 1, 'the failing refresh must actually have run once');

      // The cache entry is unchanged (still stale, same age) — the next call
      // retries the refresh rather than being stuck forever.
      shouldFail = false;
      await projects.listProjects();
      for (let tick = 0; tick < 200 && attempts < 2; tick += 1) {
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(attempts, 2, 'the next call retries the refresh');

      // `attempts` only proves the stub was INVOKED a second time, not that
      // its promise chain (cache write, inflight/queue release) fully
      // settled — a sibling test later in this file that checks an exact
      // in-flight count would otherwise race a straggling .finally() from
      // here. Poll until `attempts` stays flat across several consecutive
      // calls: a THIRD attempt firing means the second one's cache write
      // had not landed yet, so a call still saw stale state.
      let stableRounds = 0;
      for (let tick = 0; tick < 200 && stableRounds < 10; tick += 1) {
        await new Promise((r) => setImmediate(r));
        await projects.listProjects();
        stableRounds = attempts === 2 ? stableRounds + 1 : 0;
      }
      assert.equal(attempts, 2, 'the second refresh\'s own chain settled — further calls read the now-fresh cache');
    } finally {
      Date.now = realNow;
      afterEachRestore();
    }
  });

  it('serial background-refresh scheduling: many stale projects at once never exceed MAX_CONCURRENT_FACTS_REFRESHES in flight, in issue order, while every call still answers immediately (PRR-B R-Gate Round 2, #2948)', async () => {
    const names = [];
    for (let i = 0; i < 5; i += 1) {
      const name = `swr-many-stale-${i}`;
      const created = projects.createProject({ name });
      assert.ok(created.project);
      names.push(name);
    }
    await projects.listProjects(); // warms all five

    const releasers = new Map(); // name -> resolve
    const order = [];
    let active = 0;
    let maxActive = 0;
    projects._internal.readProjectFacts = async (p, opts) => {
      if (!names.includes(p.name)) return originalReadProjectFacts(p, opts);
      order.push(p.name);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => { releasers.set(p.name, resolve); });
      active -= 1;
      return originalReadProjectFacts(p, opts);
    };

    const realNow = Date.now;
    Date.now = () => realNow() + projects.FACTS_CACHE_TTL_MS + 1000;
    try {
      const started = Date.now();
      await projects.listProjects(); // all five are stale; each queues a refresh
      assert.ok(Date.now() - started < 50,
        'every stale project still answers immediately, even with many queued background refreshes');

      // Only the queue's own cap may actually be running the stub right now —
      // the rest are queued, not yet invoked at all.
      assert.equal(order.length, projects.MAX_CONCURRENT_FACTS_REFRESHES,
        `exactly ${projects.MAX_CONCURRENT_FACTS_REFRESHES} refresh(es) may have started; the rest must still be queued`);

      // Drain the queue one release at a time, confirming the cap holds
      // throughout and that issue order matches queue (FIFO) order. Bounded
      // by wall-clock time, not a tick count (#3534): once `Date.now` is
      // past FACTS_CACHE_TTL_MS, every OTHER project registered earlier in
      // this file is stale too, and its refresh goes through the real
      // scanner child on the same serial queue -- on a slow runner those
      // real round trips can outlast a fixed 1000-tick budget before our
      // five stubbed refreshes are all even issued. `Date.now` here already
      // tracks real elapsed time (offset by a constant), so a time deadline
      // reflects real wall-clock, not runner tick speed.
      const drainDeadline = Date.now() + 10000;
      while (order.length < names.length && Date.now() < drainDeadline) {
        if (releasers.size > 0) {
          const next = [...releasers.keys()][0];
          releasers.get(next)();
          releasers.delete(next);
        }
        await new Promise((r) => setImmediate(r));
      }
      assert.ok(order.length === names.length,
        'the queue must drain within a generous, runner-speed-independent deadline');
      // Release whatever is still held so nothing leaks past this test.
      for (const resolve of releasers.values()) resolve();
      await new Promise((r) => setImmediate(r));

      assert.equal(order.length, names.length, 'every stale project was eventually refreshed');
      assert.deepEqual(order, names, 'issued in FIFO order, matching the stale-serving loop\'s own iteration order');
      assert.ok(maxActive <= projects.MAX_CONCURRENT_FACTS_REFRESHES,
        `saw ${maxActive} concurrent background refreshes, cap is ${projects.MAX_CONCURRENT_FACTS_REFRESHES}`);
    } finally {
      Date.now = realNow;
      afterEachRestore();
    }
  });
});

describe('listAllProjects listUnregistered cache + single-flight (#2948, server side)', () => {
  const dirScanner = require('../lib/dir-scanner');
  let tmpDir;
  let realRequest;
  let seq = 0;

  // A fresh store PER TEST (#2948 Round 4), not once for the whole describe —
  // same reason as the facts-cache describe above: Round 3's global serial
  // facts-refresh queue means listAllProjects()'s own facts phase (every
  // registered project, including whatever sibling tests left behind) now
  // serializes before it ever reaches the unregistered-scan call under test,
  // which is exactly what broke 'coalesces concurrent listAllProjects()
  // calls' on CI even with no project of its own.
  beforeEach(() => {
    seq += 1;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-unreg-cache-'));
    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const cfg = store.config.load();
    cfg.projectsDir = projectsDir;
    store.config.save(cfg);
    projects._resetFactsCache();
    realRequest = dirScanner.request;
  });

  afterEach(() => {
    dirScanner.request = realRequest;
    projects._resetFactsCache();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Stub `dirScanner.request` so only the `listUnregistered` op is counted/faked;
   * any other op (`project-facts.js`'s own per-project POLLED read uses the same
   * function) passes through to the real implementation untouched.
   * @param {(payload: object) => {unregistered: object[], truncated: boolean}|Promise<object>} onListUnregistered
   * @returns {{calls: () => number}}
   */
  function stubListUnregistered(onListUnregistered) {
    let count = 0;
    dirScanner.request = (op, payload, opts) => {
      if (op !== 'listUnregistered') return realRequest(op, payload, opts);
      count += 1;
      return Promise.resolve(onListUnregistered(payload));
    };
    return { calls: () => count };
  }

  it('serves a cached scan on a second call within UNREGISTERED_CACHE_TTL_MS — no second scanner request', async () => {
    const result = projects.createProject({ name: `unreg-cache-${seq}` });
    assert.ok(result.project);
    const scanner = stubListUnregistered(() => ({ unregistered: [], truncated: false }));
    await projects.listAllProjects();
    assert.equal(scanner.calls(), 1, 'first call reads the scanner');
    await projects.listAllProjects();
    assert.equal(scanner.calls(), 1, 'second call within the TTL must not read the scanner again');
  });

  it('reads a fresh scan again once the cache entry is older than UNREGISTERED_CACHE_TTL_MS', async () => {
    const result = projects.createProject({ name: `unreg-expiry-${seq}` });
    assert.ok(result.project);
    const scanner = stubListUnregistered(() => ({ unregistered: [], truncated: false }));
    await projects.listAllProjects();
    assert.equal(scanner.calls(), 1);
    const realNow = Date.now;
    Date.now = () => realNow() + projects.UNREGISTERED_CACHE_TTL_MS + 1000;
    try {
      await projects.listAllProjects();
    } finally {
      Date.now = realNow;
    }
    assert.equal(scanner.calls(), 2, 'a stale unregistered-scan cache entry must be refreshed, not served forever');
  });

  it('invalidates automatically when a new project is registered, since the cache key includes the registered-name set', async () => {
    const a = projects.createProject({ name: `unreg-before-${seq}` });
    assert.ok(a.project);
    const seenSkipNames = [];
    const scanner = stubListUnregistered((payload) => {
      seenSkipNames.push([...payload.skipNames].sort());
      return { unregistered: [], truncated: false };
    });
    await projects.listAllProjects();
    assert.equal(scanner.calls(), 1);

    const b = projects.createProject({ name: `unreg-after-${seq}` });
    assert.ok(b.project);
    await projects.listAllProjects();
    assert.equal(scanner.calls(), 2, 'a newly-registered project must trigger a fresh scan, not reuse the pre-create cache entry');
    assert.ok(seenSkipNames[1].includes(`unreg-after-${seq}`),
      'the fresh scan must skip the newly-registered name so it is not reported as unregistered');
  });

  it('_resetFactsCache also clears the unregistered-scan cache', async () => {
    const result = projects.createProject({ name: `unreg-reset-${seq}` });
    assert.ok(result.project);
    const scanner = stubListUnregistered(() => ({ unregistered: [], truncated: false }));
    await projects.listAllProjects();
    assert.equal(scanner.calls(), 1);
    projects._resetFactsCache();
    await projects.listAllProjects();
    assert.equal(scanner.calls(), 2, '_resetFactsCache must force a fresh scan, not leave the old one cached');
  });

  it('bypasses a stale cache entry when dirScanner.request is reassigned to a different function, even within the TTL', async () => {
    const result = projects.createProject({ name: `unreg-stub-swap-${seq}` });
    assert.ok(result.project);
    const first = stubListUnregistered(() => ({ unregistered: [], truncated: false }));
    await projects.listAllProjects();
    assert.equal(first.calls(), 1);

    // A DIFFERENT stub, same op, same key: Architect Ruling A506-W3C-SCOPE-R2's
    // identity-keying must treat this as a miss regardless of the TTL, which is
    // exactly what every dirScanner-stubbing test elsewhere in this repo relies on.
    const second = stubListUnregistered(() => ({ unregistered: [], truncated: false }));
    await projects.listAllProjects();
    assert.equal(second.calls(), 1, 'a new dirScanner.request reference must not be served the prior reference\'s cached result');
  });

  it('coalesces concurrent listAllProjects() calls into one in-flight scanner request', async () => {
    // Deliberately no registered project here: this isolates the coalescing
    // under test (the `listUnregistered` scanner request) from a concurrent
    // enrichProject() pass over any registered project, which is a separate
    // concern this test is not about.
    let release;
    const scanner = stubListUnregistered(() => new Promise((resolve) => { release = resolve; })
      .then(() => ({ unregistered: [], truncated: false })));
    const p1 = projects.listAllProjects();
    const p2 = projects.listAllProjects();
    for (let tick = 0; tick < 100 && !release; tick += 1) {
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    assert.equal(scanner.calls(), 1, 'two concurrent calls must share one in-flight scanner request');
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.ok(Array.isArray(r1.projects) && Array.isArray(r2.projects));
  });

  it('stale-while-revalidate: answers with the stale scan immediately, before a held background refresh completes (PRR-B R-Gate Round 1, #2948)', async () => {
    const result = projects.createProject({ name: `unreg-swr-${seq}` });
    assert.ok(result.project);

    // ONE stub for the whole test — reassigning dirScanner.request again
    // partway through would itself force a hard (identity) miss, which is
    // not what this test is isolating; only the TTL governs staleness here.
    let mode = 'warm';
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const scanner = stubListUnregistered(() => (mode === 'held'
      ? held.then(() => ({ unregistered: [], truncated: false }))
      : Promise.resolve({ unregistered: [], truncated: false })));

    await projects.listAllProjects(); // warms the cache
    assert.equal(scanner.calls(), 1);

    mode = 'held';
    const realNow = Date.now;
    Date.now = () => realNow() + projects.UNREGISTERED_CACHE_TTL_MS + 1000;
    try {
      const started = Date.now();
      await projects.listAllProjects();
      assert.ok(Date.now() - started < 50,
        'a stale unregistered-scan entry must answer immediately, not wait on the background refresh');

      // The background refresh is STARTED by the stale-serving call, but
      // (#3404) its own scanner call is now queued through the same serial
      // _enqueueFactsRefresh queue projectFacts uses — so it can be issued a
      // tick or two later than the call that triggers it, not necessarily
      // before that call's own `await` settles. Poll rather than assert the
      // count synchronously; the invariant under test is "exactly one more
      // refresh starts," not "it starts before this function returns."
      // Bounded by wall-clock time, not a fixed tick count (#3617, same
      // pattern as ddab5a20d's fix for this file's OTHER serial-queue
      // drain): a loaded CI shard can take real wall-clock time to drain
      // the queue ahead of this call, which a fixed microtask-tick budget
      // does not actually bound. `Date.now` here already tracks real
      // elapsed time (offset by a constant), so a time deadline reflects
      // real wall-clock, not runner tick speed.
      const swrDeadline1 = Date.now() + 5000;
      while (scanner.calls() < 2 && Date.now() < swrDeadline1) {
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(scanner.calls(), 2, 'the stale-serving call STARTS exactly one more background refresh');

      release();
      let countAfter;
      for (let tick = 0; tick < 200; tick += 1) {
        await new Promise((r) => setImmediate(r));
        await projects.listAllProjects();
        const countNow = scanner.calls();
        if (countNow === countAfter) break;
        countAfter = countNow;
      }
      assert.equal(countAfter, 2,
        'once the background refresh lands, further calls read the now-fresh cache rather than starting another');
    } finally {
      Date.now = realNow;
    }
  });

  it('stale-while-revalidate: a rejecting background scan neither breaks the stale response nor wedges the cache (#2948)', async () => {
    const result = projects.createProject({ name: `unreg-swr-error-${seq}` });
    assert.ok(result.project);

    let shouldFail = false;
    const scanner = stubListUnregistered(() => (shouldFail
      ? Promise.reject(new Error('simulated scan failure'))
      : Promise.resolve({ unregistered: [], truncated: false })));

    await projects.listAllProjects(); // warms the cache
    assert.equal(scanner.calls(), 1);

    shouldFail = true;
    const realNow = Date.now;
    Date.now = () => realNow() + projects.UNREGISTERED_CACHE_TTL_MS + 1000;
    try {
      const result2 = await projects.listAllProjects();
      assert.ok(Array.isArray(result2.projects),
        'the stale scan still answers even though its background refresh is about to fail');

      // (#3404) The triggered background refresh's own scanner call is now
      // queued through the same serial _enqueueFactsRefresh queue
      // projectFacts uses, so it can land a tick or two after this await
      // settles rather than within it. Poll for it to actually fire before
      // waiting for its rejection to settle.
      // Bounded by wall-clock time, not a fixed tick count (#3617 -- this
      // exact assertion flaked in CI's large shard, "1 !== 2", at the old
      // 200-tick bound; same fix shape as ddab5a20d's for this file's
      // OTHER serial-queue drain and the sibling poll just above). `Date.now`
      // here already tracks real elapsed time (offset by a constant), so a
      // time deadline reflects real wall-clock, not runner tick speed.
      const swrDeadline2 = Date.now() + 5000;
      while (scanner.calls() < 2 && Date.now() < swrDeadline2) {
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(scanner.calls(), 2, 'the stale-serving call must have started its background refresh by now');
      await new Promise((r) => setImmediate(r)); // let the rejection settle (no unhandledRejection)

      shouldFail = false;
      // #3515: the list snapshot layer above the walk would serve the call
      // just made for its 2s fresh window. This test pins the walk cache
      // beneath it, so drop the snapshot and let the call reach the walk.
      projects.invalidateProjectListSnapshots();
      await projects.listAllProjects();
      assert.ok(scanner.calls() >= 3, 'the next call retries the refresh rather than being stuck forever');
    } finally {
      Date.now = realNow;
    }
  });
});

const LANDING_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');

/**
 * Lift `loadProjects` in isolation and drive it against stubbed globals.
 * @param {(url: string) => Promise<object|null>} apiImpl
 * @returns {{run: () => Promise<void>, state: object, calls: object}}
 */
function liftLoadProjects(apiImpl) {
  const state = { orphanHooksRepairInFlight: false };
  const calls = {
    collectTags: 0, collectEngines: 0, renderProjects: 0, renderSessionCount: 0,
    updateUnregisteredToggle: 0, sendBootBeacon: 0, loadOrphanHooksInventory: 0,
    showToast: [], hideToast: 0
  };
  const ctx = vm.createContext({
    state,
    api: apiImpl,
    collectTags: () => { calls.collectTags += 1; },
    collectEngines: () => { calls.collectEngines += 1; },
    renderProjects: () => { calls.renderProjects += 1; },
    renderSessionCount: () => { calls.renderSessionCount += 1; },
    updateUnregisteredToggle: () => { calls.updateUnregisteredToggle += 1; },
    sendBootBeacon: () => { calls.sendBootBeacon += 1; },
    showToast: (text, kind) => { calls.showToast.push({ text, kind }); },
    hideToast: () => { calls.hideToast += 1; },
    loadOrphanHooksInventory: () => { calls.loadOrphanHooksInventory += 1; return Promise.resolve(); },
    document: { getElementById: () => null }
  });
  vm.runInContext(
    `${liftDeclaration(LANDING_SRC, 'async function loadProjects(')}\n`
    + 'this.__run = loadProjects;',
    ctx
  );
  return { run: () => vm.runInContext('__run()', ctx), state, calls };
}

describe('loadProjects (#2771, client side)', () => {
  it('fetches /api/projects and /api/awareness in PARALLEL, not sequentially', async () => {
    const order = [];
    let projectsResolve;
    let awarenessResolve;
    const { run } = liftLoadProjects((url) => {
      order.push(`start:${url}`);
      if (url.startsWith('/api/projects')) {
        return new Promise((resolve) => { projectsResolve = resolve; });
      }
      return new Promise((resolve) => { awarenessResolve = resolve; });
    });
    const pending = run();
    // Both fetches must have STARTED before either resolves — a sequential
    // await would not start the second until the first settled.
    assert.deepEqual(order.sort(), ['start:/api/awareness', 'start:/api/projects?archived=true'].sort());
    projectsResolve({ projects: [], scan: null });
    awarenessResolve({ projects: [] });
    await pending;
  });

  it('renders the project list as soon as it resolves, WITHOUT waiting for a stalled /api/awareness (PRR-A, PR #2782 round 1)', async () => {
    // The exact regression a bare Promise.all reintroduced: awaiting both
    // together means a slow/hung awareness call keeps the list from
    // appearing even though projects already answered — the "never loads"
    // complaint #2771 itself is about, just relocated.
    let awarenessResolve;
    const { run, state, calls } = liftLoadProjects((url) => {
      if (url.startsWith('/api/projects')) {
        return Promise.resolve({ projects: [{ name: 'a' }], scan: null });
      }
      return new Promise((resolve) => { awarenessResolve = resolve; }); // never resolves during this test
    });
    await run();
    assert.deepEqual(state.projects.map((p) => p.name), ['a'], 'the list rendered without awareness ever answering');
    assert.equal(calls.renderProjects, 1);
    assert.equal(awarenessResolve !== undefined, true, 'sanity: the awareness fetch really is still pending');
  });

  it('re-renders once a LATE awareness answer finally arrives, to pick up its badges', async () => {
    let awarenessResolve;
    const { run, state, calls } = liftLoadProjects((url) => {
      if (url.startsWith('/api/projects')) {
        return Promise.resolve({ projects: [{ name: 'a' }], scan: null });
      }
      return new Promise((resolve) => { awarenessResolve = resolve; });
    });
    await run();
    assert.equal(calls.renderProjects, 1, 'one render already happened without awareness');
    awarenessResolve({ projects: [{ projectId: 'p1', aware: true }] });
    await new Promise((r) => setImmediate(r)); // let the pending .then() settle
    assert.deepEqual(JSON.parse(JSON.stringify(state.awareness)), { p1: { projectId: 'p1', aware: true } });
    assert.equal(calls.renderProjects, 2, 'a second render reflects the late answer');
  });

  it('does not re-render when awareness resolves BEFORE the first render — nothing to patch yet', async () => {
    const { run, calls } = liftLoadProjects((url) => {
      if (url.startsWith('/api/projects')) {
        // Projects resolves LAST this time, after awareness already settled.
        return new Promise((resolve) => setTimeout(() => resolve({ projects: [], scan: null }), 5));
      }
      return Promise.resolve({ projects: [{ projectId: 'p1', aware: true }] });
    });
    await run();
    assert.equal(calls.renderProjects, 1, 'exactly one render — awareness landing early does not add a second');
  });

  it('a stale, out-of-order awareness answer from an OLDER poll does not clobber a NEWER one (PRR-A, PR #2782 round 2)', async () => {
    let awarenessCallNum = 0;
    let staleAwarenessResolve;
    const { run, state } = liftLoadProjects((url) => {
      if (url.startsWith('/api/projects')) return Promise.resolve({ projects: [], scan: null });
      awarenessCallNum += 1;
      if (awarenessCallNum === 1) {
        // Poll 1's awareness fetch stalls indefinitely, until released below.
        return new Promise((resolve) => { staleAwarenessResolve = resolve; });
      }
      // Poll 2's awareness fetch answers immediately, with NEWER data.
      return Promise.resolve({ projects: [{ projectId: 'p1', aware: 'new' }] });
    });

    const firstPoll = run(); // poll 1 starts; its awareness fetch is now pending
    await run(); // poll 2 runs to completion, including its own awareness update
    assert.deepEqual(JSON.parse(JSON.stringify(state.awareness)), { p1: { projectId: 'p1', aware: 'new' } },
      'precondition: the newer poll already applied its answer');

    // NOW poll 1's stale answer finally arrives.
    staleAwarenessResolve({ projects: [{ projectId: 'p1', aware: 'stale' }] });
    await new Promise((r) => setImmediate(r));
    await firstPoll;
    assert.deepEqual(JSON.parse(JSON.stringify(state.awareness)), { p1: { projectId: 'p1', aware: 'new' } },
      'a stale, out-of-order answer must not overwrite the newer one');
  });

  it('renders normally and clears a failing-streak toast once the fetch succeeds', async () => {
    const { run, state, calls } = liftLoadProjects((url) => {
      if (url.startsWith('/api/projects')) {
        return Promise.resolve({ projects: [{ name: 'z' }, { name: 'a' }], scan: { ok: true } });
      }
      return Promise.resolve({ projects: [{ projectId: 'p1', aware: true }] });
    });
    state._projectsLoadFailing = true; // simulate a prior failing streak
    await run();
    assert.deepEqual(state.projects.map((p) => p.name), ['a', 'z'], 'sorted case-insensitively');
    // `state.awareness` is built by `Object.fromEntries` INSIDE the lifted vm
    // script, so it is an object of the vm's own realm, not this file's — a
    // JSON round trip normalizes it to a plain object this file's assert can
    // compare structurally (same reasoning as the #1415 apiMutate-call capture
    // in test/caddy-drift.test.js).
    assert.deepEqual(JSON.parse(JSON.stringify(state.awareness)), { p1: { projectId: 'p1', aware: true } });
    assert.equal(state.projectsScan.ok, true);
    assert.equal(state._projectsLoadFailing, false);
    assert.equal(calls.hideToast, 1, 'the recovery toast-clear fires exactly once');
    assert.equal(calls.renderProjects, 1);
    assert.equal(calls.loadOrphanHooksInventory, 1);
  });

  it('shows a toast on a failed fetch instead of returning silently with no sign of it', async () => {
    const { run, state, calls } = liftLoadProjects(() => Promise.resolve(null));
    await run();
    assert.equal(calls.showToast.length, 1);
    assert.equal(calls.showToast[0].kind, 'warn');
    assert.equal(state._projectsLoadFailing, true);
    assert.equal(calls.renderProjects, 0, 'nothing downstream runs on a failed fetch');
  });

  it('does not re-toast every poll during a SUSTAINED failure — only on the transition into it', async () => {
    const { run, calls } = liftLoadProjects(() => Promise.resolve(null));
    await run();
    await run();
    await run();
    assert.equal(calls.showToast.length, 1, 'one toast for the whole failing streak, not one per poll');
  });
});

// ── #3515: the background poll -- registered-only, archived folded in, shared across tabs ──

/** The real constant, read from landing.js rather than restated. */
const ARCHIVED_REFRESH_EVERY_POLLS = Number(/const ARCHIVED_REFRESH_EVERY_POLLS = (\d+);/.exec(LANDING_SRC)[1]);

/**
 * Lift `loadProjects` with the poll path's own dependencies: the constant and
 * an injectable coalescer (null = no BroadcastChannel).
 * @param {(url: string) => Promise<object|null>} apiImpl
 * @param {object|null} coalescer
 * @returns {{run: (opts?: object) => Promise<void>, state: object}}
 */
function liftLoadProjectsForPoll(apiImpl, coalescer) {
  const state = { orphanHooksRepairInFlight: false };
  const noop = () => {};
  const ctx = vm.createContext({
    state, api: apiImpl, pollCoalescer: coalescer, ARCHIVED_REFRESH_EVERY_POLLS,
    collectTags: noop, collectEngines: noop, renderProjects: noop, renderSessionCount: noop,
    updateUnregisteredToggle: noop, sendBootBeacon: noop, showToast: noop, hideToast: noop,
    loadOrphanHooksInventory: () => Promise.resolve(), document: { getElementById: () => null }
  });
  vm.runInContext(
    `${liftDeclaration(LANDING_SRC, 'async function loadProjects(')}\n`
    + 'this.__run = loadProjects;',
    ctx
  );
  ctx.__opts = undefined;
  return { run: (opts) => { ctx.__opts = opts; return vm.runInContext('__run(__opts)', ctx); }, state };
}

/** A fake server: registered projects plus archived ones, answering by URL. */
function fakeProjectsApi(log) {
  return (url) => {
    log.push(url);
    if (url === '/api/awareness') return Promise.resolve({ projects: [] });
    const registered = [{ name: 'alpha', archived: false }, { name: 'beta', archived: false }];
    const archived = [{ name: 'old-one', archived: true }, { name: 'old-two', archived: true }];
    return Promise.resolve({ projects: url === '/api/projects?archived=true' ? registered.concat(archived) : registered, scan: null });
  };
}

describe('loadProjects -- the background poll (#3515)', () => {
  it('only the first poll (no archived list yet) and every Nth fetch the archived list; the rest fetch registered only', async () => {
    const log = [];
    const { run } = liftLoadProjectsForPoll(fakeProjectsApi(log), null);
    for (let i = 0; i < ARCHIVED_REFRESH_EVERY_POLLS + 1; i++) await run({ poll: true });
    const projectUrls = log.filter((u) => u.startsWith('/api/projects'));
    assert.equal(projectUrls[0], '/api/projects?archived=true', 'first poll: there is no archived list yet');
    assert.equal(projectUrls.filter((u) => u === '/api/projects?archived=true').length, 2,
      'then only once more in the next ARCHIVED_REFRESH_EVERY_POLLS polls');
    assert.ok(projectUrls.filter((u) => u === '/api/projects').length >= ARCHIVED_REFRESH_EVERY_POLLS - 1);
  });

  it('a registered-only poll keeps the archived projects in the list (the Archived section keeps its count)', async () => {
    const log = [];
    const { run, state } = liftLoadProjectsForPoll(fakeProjectsApi(log), null);
    await run({ poll: true }); // archived=true
    await run({ poll: true }); // registered only
    assert.equal(log.filter((u) => u.startsWith('/api/projects')).pop(), '/api/projects');
    assert.deepEqual(state.projects.map((p) => p.name), ['alpha', 'beta', 'old-one', 'old-two']);
  });

  it('a project unarchived elsewhere is not listed twice: the live registered row wins', async () => {
    let unarchived = false;
    const { run, state } = liftLoadProjectsForPoll((url) => {
      if (url === '/api/awareness') return Promise.resolve({ projects: [] });
      if (url === '/api/projects?archived=true') return Promise.resolve({ projects: [{ name: 'alpha', archived: false }, { name: 'old-one', archived: true }], scan: null });
      return Promise.resolve({ projects: [{ name: 'alpha', archived: false }].concat(unarchived ? [{ name: 'old-one', archived: false }] : []), scan: null });
    }, null);
    await run({ poll: true });
    unarchived = true;
    await run({ poll: true });
    assert.deepEqual(JSON.parse(JSON.stringify(state.projects)), [{ name: 'alpha', archived: false }, { name: 'old-one', archived: false }]);
  });

  it('while the Archived section is open, every poll fetches the archived list', async () => {
    const log = [];
    const { run, state } = liftLoadProjectsForPoll(fakeProjectsApi(log), null);
    state.archivedViewOpen = true;
    for (let i = 0; i < 3; i++) await run({ poll: true });
    assert.deepEqual(log.filter((u) => u.startsWith('/api/projects')), Array(3).fill('/api/projects?archived=true'));
  });

  it('a call with NO argument is unchanged: its own full fetch, never through the coalescer', async () => {
    const log = [];
    let coalesced = 0;
    const coalescer = { run: (key, fn) => { coalesced++; return fn(); } };
    const { run } = liftLoadProjectsForPoll(fakeProjectsApi(log), coalescer);
    await run();
    assert.equal(coalesced, 0);
    assert.deepEqual(log.filter((u) => u.startsWith('/api/projects')), ['/api/projects?archived=true']);
  });

  it('the poll goes through the coalescer, keyed by the exact URL it would fetch', async () => {
    const keys = [];
    const coalescer = { run: (key, fn) => { keys.push(key); return fn(); } };
    const { run } = liftLoadProjectsForPoll(fakeProjectsApi([]), coalescer);
    await run({ poll: true });
    await run({ poll: true });
    // #3655: the awareness fetch now goes through the same cross-tab
    // coalescer while polling, keyed by its own URL, right alongside the
    // project list's.
    assert.deepEqual(keys, ['/api/projects?archived=true', '/api/awareness', '/api/projects', '/api/awareness']);
  });

  it('a follower tab renders the leader\'s shared answer without fetching at all', async () => {
    const log = [];
    const shared = { projects: [{ name: 'from-leader', archived: false }], scan: null };
    const coalescer = { run: () => Promise.resolve(shared) };
    const { run, state } = liftLoadProjectsForPoll(fakeProjectsApi(log), coalescer);
    state.archivedProjects = [];
    await run({ poll: true });
    assert.deepEqual(log.filter((u) => u.startsWith('/api/projects')), [], 'no /api/projects request from this tab');
    assert.deepEqual(state.projects.map((p) => p.name), ['from-leader']);
  });
});

describe('loadPorts -- the background poll (#3515)', () => {
  /** Lift loadPorts against a stub api, coalescer and DOM. */
  function liftLoadPorts(apiImpl, coalescer) {
    const state = {};
    const el = { textContent: '' };
    const ctx = vm.createContext({
      state, api: apiImpl, pollCoalescer: coalescer,
      document: { getElementById: () => el },
      renderKeepingFoldFocus: () => {}, renderPorts: () => {}
    });
    vm.runInContext(`${liftDeclaration(LANDING_SRC, 'async function loadPorts(')}\nthis.__run = loadPorts;`, ctx);
    return { run: (opts) => { ctx.__opts = opts; return vm.runInContext('__run(__opts)', ctx); }, state };
  }

  it('the poll goes through the coalescer; any other call fetches for itself', async () => {
    const keys = [];
    let fetched = 0;
    let portsOpts = null;
    const coalescer = { run: (key, fn, opts) => { keys.push(key); portsOpts = opts; return fn(); } };
    const { run, state } = liftLoadPorts(() => { fetched++; return Promise.resolve({ leases: [{ port: 3200 }] }); }, coalescer);
    await run({ poll: true });
    await run();
    assert.deepEqual(keys, ['/api/ports']);
    assert.equal(fetched, 2);
    assert.ok(portsOpts && portsOpts.maxAgeMs > 30000, 'a shared answer must outlive the 30s ports interval, or a follower always refetches');
    assert.equal(state.ports.length, 1);
  });
});

describe('landing.js exports its one page-wide poll coalescer (#3515)', () => {
  /** Run landing.js's own coalescer setup lines, as written, against a stub window. */
  function runSetup(win) {
    const m = /\nconst pollCoalescer = [^\n]*\nif \(pollCoalescer\) pollCoalescer\.attach\(window\);\n(?:\/\/[^\n]*\n)*window\.tcPagePollCoalescer = pollCoalescer;\n/.exec(LANDING_SRC);
    assert.ok(m, 'the coalescer setup and its export are contiguous top-level statements in landing.js');
    vm.runInContext(m[0], vm.createContext({ window: win }));
  }

  it('publishes the SAME instance it polls with, as window.tcPagePollCoalescer', () => {
    const instance = { attach() {} };
    let created = 0;
    const win = { tcCreatePollCoalescer: () => { created++; return instance; } };
    runSetup(win);
    assert.equal(created, 1, 'one coalescer per page');
    assert.equal(win.tcPagePollCoalescer, instance);
  });

  it('with no coalescer available it publishes null rather than leaving a stale or missing value', () => {
    const win = {};
    runSetup(win);
    assert.equal(win.tcPagePollCoalescer, null);
  });
});

// #3655 — a bursty network trace showed /api/awareness,
// /api/projects/orphan-hooks-scan, and /api/server-info each firing more
// than once within a few seconds: more than one caller in the SAME tab
// reaching the same endpoint while an earlier call was still outstanding.
// `pollCoalescer` (#3515) only shares an answer ACROSS tabs; `coalesceInFlight`
// is the same-tab half.

/** Lift `coalesceInFlight` (and its backing map) in isolation. */
function liftCoalesceInFlight() {
  const ctx = vm.createContext({});
  vm.runInContext(
    `${liftDeclaration(LANDING_SRC, 'const _inFlightByUrl')}\n`
    + `${liftDeclaration(LANDING_SRC, 'function coalesceInFlight(')}\n`
    + 'this.__coalesceInFlight = coalesceInFlight;',
    ctx
  );
  return (url, fetchFn) => vm.runInContext('__coalesceInFlight', ctx)(url, fetchFn);
}

describe('coalesceInFlight -- same-tab in-flight request coalescing (#3655)', () => {
  it('a second caller for the SAME url while the first is still outstanding shares its exact answer, never firing a second fetch', async () => {
    const coalesceInFlight = liftCoalesceInFlight();
    let fetches = 0;
    let resolveFetch;
    const fetchFn = () => { fetches += 1; return new Promise((resolve) => { resolveFetch = resolve; }); };
    const first = coalesceInFlight('/api/awareness', fetchFn);
    const second = coalesceInFlight('/api/awareness', fetchFn);
    assert.equal(fetches, 1, 'only the first caller actually fetched');
    resolveFetch({ ok: true });
    assert.deepEqual(await Promise.all([first, second]), [{ ok: true }, { ok: true }], 'both callers get the identical settlement');
  });

  it('a different url is never coalesced with an unrelated one in flight', async () => {
    const coalesceInFlight = liftCoalesceInFlight();
    const calls = [];
    const fetchFn = (tag) => { calls.push(tag); return Promise.resolve(tag); };
    await Promise.all([
      coalesceInFlight('/api/server-info', () => fetchFn('server-info')),
      coalesceInFlight('/api/projects/orphan-hooks-scan', () => fetchFn('orphan-hooks-scan'))
    ]);
    assert.deepEqual(calls.sort(), ['orphan-hooks-scan', 'server-info'], 'each url fetched for itself');
  });

  it('bounded: once the in-flight request settles, the entry is removed, so the very next call starts genuinely fresh', async () => {
    const coalesceInFlight = liftCoalesceInFlight();
    let fetches = 0;
    const fetchFn = () => { fetches += 1; return Promise.resolve(fetches); };
    const firstAnswer = await coalesceInFlight('/api/server-info', fetchFn);
    const secondAnswer = await coalesceInFlight('/api/server-info', fetchFn);
    assert.equal(fetches, 2, 'the second call, after the first settled, is a real second fetch');
    assert.equal(firstAnswer, 1);
    assert.equal(secondAnswer, 2, 'never the first call\'s stale cached answer');
  });

  it('no caching of failures: a rejected in-flight request is cleaned up, so the next caller gets a fresh attempt rather than the same rejection', async () => {
    const coalesceInFlight = liftCoalesceInFlight();
    let attempt = 0;
    const fetchFn = () => {
      attempt += 1;
      return attempt === 1 ? Promise.reject(new Error('transient')) : Promise.resolve('recovered');
    };
    await assert.rejects(coalesceInFlight('/api/server-info', fetchFn), /transient/);
    assert.equal(await coalesceInFlight('/api/server-info', fetchFn), 'recovered', 'the failure was never cached as the answer');
    assert.equal(attempt, 2);
  });

  it('a SECOND caller arriving while the first is still outstanding also sees the eventual rejection, not a silently different outcome', async () => {
    const coalesceInFlight = liftCoalesceInFlight();
    let rejectFetch;
    const fetchFn = () => new Promise((_resolve, reject) => { rejectFetch = reject; });
    const first = coalesceInFlight('/api/server-info', fetchFn);
    const second = coalesceInFlight('/api/server-info', fetchFn);
    rejectFetch(new Error('network down'));
    await assert.rejects(first, /network down/);
    await assert.rejects(second, /network down/);
  });

  it('fetchFn runs synchronously, in the same tick -- never deferred a microtask out (a caller firing two different urls back to back must see both as already started)', () => {
    const coalesceInFlight = liftCoalesceInFlight();
    let started = false;
    coalesceInFlight('/api/awareness', () => { started = true; return Promise.resolve(null); });
    assert.equal(started, true, 'the fetch must have started before this synchronous check, not on a later microtask');
  });
});

describe('loadServerInfo / loadOrphanHooksInventory -- same-tab coalescing + cross-tab poll sharing (#3655)', () => {
  /** Lift loadServerInfo against a stub api/coalescer/renderers. */
  function liftLoadServerInfo(apiImpl, coalescer) {
    const state = { restartMechanism: null };
    const noop = () => {};
    const ctx = vm.createContext({
      state, api: apiImpl, pollCoalescer: coalescer,
      renderAuthUser: noop, renderAuthStatus: noop, renderBindNotice: noop,
      renderCaddyDriftBanner: noop, renderLaunchIdentityBanner: noop, renderRecoveryNotice: noop,
      renderRunningVersion: noop, renderBehindOriginBanner: noop, renderMedusaEscalationBanner: noop,
      renderLiveCheckoutBanner: noop, renderStaleServerBanner: noop, renderStaleUnknownBanner: noop,
      hideStaleServerBanner: noop, loadUpdateStatus: async () => {}
    });
    vm.runInContext(
      `${liftDeclaration(LANDING_SRC, 'const _inFlightByUrl')}\n`
      + `${liftDeclaration(LANDING_SRC, 'function coalesceInFlight(')}\n`
      + `${liftDeclaration(LANDING_SRC, 'async function loadServerInfo(')}\n`
      + 'this.__run = loadServerInfo;',
      ctx
    );
    return { run: (opts) => vm.runInContext('__run(__opts)', Object.assign(ctx, { __opts: opts })), state };
  }

  /** Lift loadOrphanHooksInventory against a stub api/coalescer/DOM. */
  function liftLoadOrphanHooksInventory(apiImpl, coalescer) {
    const state = { orphanHooks: null };
    const ids = { orphanHooksBanner: { classList: { add() {}, remove() {} } }, orphanHooksBannerText: { textContent: '' } };
    const ctx = vm.createContext({
      state, api: apiImpl, pollCoalescer: coalescer,
      document: { getElementById: (id) => ids[id] || null }
    });
    vm.runInContext(
      `${liftDeclaration(LANDING_SRC, 'const _inFlightByUrl')}\n`
      + `${liftDeclaration(LANDING_SRC, 'function coalesceInFlight(')}\n`
      + `${liftDeclaration(LANDING_SRC, 'async function loadOrphanHooksInventory(')}\n`
      + `${liftDeclaration(LANDING_SRC, 'function renderOrphanHooksBanner(')}\n`
      + 'this.__run = loadOrphanHooksInventory;',
      ctx
    );
    return { run: (opts) => vm.runInContext('__run(__opts)', Object.assign(ctx, { __opts: opts })), state };
  }

  it('loadServerInfo: a call with NO argument always fetches fresh, never through the coalescer (mutation-bypass)', async () => {
    let coalesced = 0;
    const coalescer = { run: (key, fn) => { coalesced += 1; return fn(); } };
    let fetches = 0;
    const { run } = liftLoadServerInfo(() => { fetches += 1; return Promise.resolve({ startedAt: 'T1' }); }, coalescer);
    await run();
    assert.equal(coalesced, 0, 'a post-mutation/restart-check caller must never route through the cross-tab coalescer');
    assert.equal(fetches, 1);
  });

  it('loadServerInfo: the poll goes through the coalescer, keyed by the exact URL, with a window wider than its own 60s interval', async () => {
    const keys = [];
    let infoOpts = null;
    const coalescer = { run: (key, fn, opts) => { keys.push(key); infoOpts = opts; return fn(); } };
    const { run } = liftLoadServerInfo(() => Promise.resolve({ startedAt: 'T1' }), coalescer);
    await run({ poll: true });
    assert.deepEqual(keys, ['/api/server-info']);
    assert.ok(infoOpts && infoOpts.maxAgeMs > 60000, 'a shared answer must outlive the 60s server-info interval, or a follower always refetches');
  });

  it('loadServerInfo: two same-tab callers overlapping in time (a scheduled poll and a mutation-triggered refresh) share one real request', async () => {
    let fetches = 0;
    let resolveFetch;
    const { run } = liftLoadServerInfo(() => { fetches += 1; return new Promise((resolve) => { resolveFetch = resolve; }); }, null);
    const pollCall = run({ poll: true });
    const mutationCall = run();
    assert.equal(fetches, 1, 'the second, overlapping caller reuses the first\'s still-outstanding request');
    resolveFetch({ startedAt: 'T1' });
    await Promise.all([pollCall, mutationCall]);
  });

  it('loadOrphanHooksInventory: a post-repair refresh (no argument) always fetches fresh, never through the coalescer (mutation-bypass)', async () => {
    let coalesced = 0;
    const coalescer = { run: (key, fn) => { coalesced += 1; return fn(); } };
    const { run } = liftLoadOrphanHooksInventory(() => Promise.resolve({ projectsWithOrphans: [] }), coalescer);
    await run();
    assert.equal(coalesced, 0);
  });

  it('loadOrphanHooksInventory: the poll goes through the coalescer, keyed by the exact URL, with a window wider than the 10s projects poll', async () => {
    const keys = [];
    let scanOpts = null;
    const coalescer = { run: (key, fn, opts) => { keys.push(key); scanOpts = opts; return fn(); } };
    const { run } = liftLoadOrphanHooksInventory(() => Promise.resolve({ projectsWithOrphans: [] }), coalescer);
    await run({ poll: true });
    assert.deepEqual(keys, ['/api/projects/orphan-hooks-scan']);
    assert.ok(scanOpts && scanOpts.maxAgeMs > 10000, 'a shared answer must outlive the 10s projects-poll interval, or a follower always refetches');
  });

  // PRR-A M1 (Round 2): on a follower tab, `pollCoalescer.run` can resolve
  // from its OWN cross-tab cache without ever calling the `fetchFn` it was
  // given — nothing is actually in flight when that happens. A concurrent
  // non-poll/mutation caller must still get a genuine fresh network read,
  // never that cached (possibly stale) answer, even though both calls
  // share the same URL. Mutation-verified to fail on Round 1 (`b4f6741836`),
  // where `coalesceInFlight` wrapped the OUTER poll-vs-direct choice and so
  // stored the cache-hit promise itself in `_inFlightByUrl`.
  it('loadServerInfo: a follower-tab cross-tab cache hit never answers a concurrent non-poll/mutation caller — that caller always gets its own fresh fetch', async () => {
    let realFetches = 0;
    const cachedAnswer = { startedAt: 'CACHED-FROM-LEADER' };
    const freshAnswer = { startedAt: 'FRESH' };
    // A follower-tab pollCoalescer: resolves from its own cache WITHOUT
    // ever invoking the fetchFn it was handed.
    const coalescer = { run: () => Promise.resolve(cachedAnswer) };
    const { run } = liftLoadServerInfo(() => { realFetches += 1; return Promise.resolve(freshAnswer); }, coalescer);
    const pollCall = run({ poll: true });
    const mutationCall = run(); // concurrent, same tick, no poll flag
    await Promise.all([pollCall, mutationCall]);
    assert.equal(realFetches, 1, 'the mutation caller must have issued its own real network fetch, not reused the follower\'s cached answer');
  });

  it('loadOrphanHooksInventory: a follower-tab cross-tab cache hit never answers a concurrent non-poll/mutation caller — that caller always gets its own fresh fetch', async () => {
    let realFetches = 0;
    const cachedAnswer = { projectsWithOrphans: [{ name: 'cached-stale' }] };
    const freshAnswer = { projectsWithOrphans: [] };
    const coalescer = { run: () => Promise.resolve(cachedAnswer) };
    const { run, state } = liftLoadOrphanHooksInventory(() => { realFetches += 1; return Promise.resolve(freshAnswer); }, coalescer);
    const pollCall = run({ poll: true });
    const mutationCall = run();
    await Promise.all([pollCall, mutationCall]);
    assert.equal(realFetches, 1, 'the mutation caller must have issued its own real network fetch, not reused the follower\'s cached answer');
    assert.deepEqual(state.orphanHooks, freshAnswer, 'the mutation call (which runs after the poll call in this harness) must land the genuinely fresh answer');
  });
});
