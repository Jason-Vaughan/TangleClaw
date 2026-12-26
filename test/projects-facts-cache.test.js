'use strict';

/**
 * #3404: the dir-scanner child is single-threaded, and two independent gaps
 * let it be overloaded.
 *
 * (a) `_requestUnregisteredWalk`'s own `dirScanner.request('listUnregistered',
 * ...)` call used to run outside `_enqueueFactsRefresh`'s serial queue
 * entirely — the same queue `_startFactsRefresh` already uses for
 * `projectFacts` (#2948) — so a `listUnregistered` walk and a backlog of
 * queued `projectFacts` refreshes could both be in flight against the child
 * at once, each with its own deadline started at ISSUE time rather than when
 * the child actually picks it up.
 *
 * (b) `listProjects({ archived: true })` can legitimately face 100+ projects
 * with no cache entry at all (a cold server, or the archive growing past the
 * registered-fleet cache's own eviction window) — awaiting every one of
 * those in strict sequence serialized the whole request behind 100+ scanner
 * round trips. Only the first 8 cold misses are now awaited; the rest get a
 * fast placeholder immediately while their real facts refresh in the
 * background.
 *
 * (c) is `lib/dir-scanner-child.js`'s own fix, not `lib/projects.js`'s, but
 * lives here per the dispatch: one unregistered directory's `git.getInfo`
 * call is now bounded to 250ms per entry, so one slow repo cannot consume
 * the whole walk's remaining budget and starve every entry listed after it.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/store');
const projects = require('../lib/projects');
const dirScanner = require('../lib/dir-scanner');
const git = require('../lib/git');
const { HANDLERS } = require('../lib/dir-scanner-child');

describe('projects facts-cache / dir-scanner serialization (#3404)', () => {
  let tmpDir;
  let projectsDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-projects-facts-cache-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    projects._resetFactsCache();
  });

  describe('(a) _requestUnregisteredWalk queues behind the facts-refresh serial slot', () => {
    it('does not issue its own scanner request while the single slot is occupied', async () => {
      const realRequest = dirScanner.request;
      let unregisteredCalled = false;
      dirScanner.request = (op) => {
        if (op === 'listUnregistered') unregisteredCalled = true;
        return Promise.resolve({ unregistered: [], truncated: false });
      };

      let releaseSlot;
      const occupyPromise = new Promise((resolve) => { releaseSlot = resolve; });

      try {
        // Occupy the single concurrency slot directly, exactly as a queued
        // projectFacts refresh would.
        const occupying = projects._enqueueFactsRefresh(() => occupyPromise);
        const walkPromise = projects._requestUnregisteredWalk(projectsDir, new Set(), 'test-key-3404-a');

        // A few event-loop turns: if the walk's own scanner call were issued
        // immediately (the pre-fix bug), this would already be true.
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        assert.equal(unregisteredCalled, false,
          'the walk must not call the scanner while the facts-refresh slot is occupied');

        releaseSlot();
        await occupying;
        await walkPromise;
        assert.equal(unregisteredCalled, true,
          'the walk must call the scanner once the slot frees up');
      } finally {
        dirScanner.request = realRequest;
        projects._resetUnregisteredCache();
      }
    });

    it('still runs the real listUnregistered walk once queued (no slot contention)', async () => {
      const realRequest = dirScanner.request;
      dirScanner.request = (op) => Promise.resolve(op === 'listUnregistered'
        ? { unregistered: [{ name: 'a-walk-result' }], truncated: false }
        : { exists: true, governanceState: 'ungoverned' });

      try {
        const result = await projects._requestUnregisteredWalk(projectsDir, new Set(), 'test-key-3404-b');
        assert.deepEqual(result, { unregistered: [{ name: 'a-walk-result' }], truncated: false });
      } finally {
        dirScanner.request = realRequest;
        projects._resetUnregisteredCache();
      }
    });
  });

  describe('(b) listProjects({ archived: true }) bounds awaited cold facts to 8', () => {
    const NAMES = Array.from({ length: 12 }, (_, i) => `cold-archived-3404-${i}`);

    before(() => {
      for (const name of NAMES) {
        projects.createProject({ name });
        projects.archiveProject(name);
      }
    });

    /**
     * Run `fn` with `dirScanner.request` replaced, then restore it.
     * @param {Function} fakeRequest - Stand-in for dirScanner.request.
     * @param {Function} fn - Test body.
     * @returns {Promise<any>}
     */
    async function withScanner(fakeRequest, fn) {
      const real = dirScanner.request;
      dirScanner.request = fakeRequest;
      try {
        return await fn();
      } finally {
        dirScanner.request = real;
      }
    }

    it('awaits only the first 8 cold misses, placeholder-filling the rest', async () => {
      const archivedFacts = await withScanner(
        () => Promise.resolve({ exists: true, governanceState: 'ungoverned' }),
        () => projects.listProjects({ archived: true })
      );

      assert.equal(archivedFacts.length, NAMES.length);
      // listProjects returns the full ENRICHED record (enrichProject(p, facts[i], ...)),
      // not the bare facts object -- governanceState/git/config/version are the
      // fields it copies straight from facts, so those are what distinguish a
      // real scanner answer from the fast placeholder.
      const real = archivedFacts.filter((f) => f.governanceState === 'ungoverned');
      const placeholders = archivedFacts.filter((f) => f.governanceState === 'not-applicable');
      assert.equal(real.length, 8, 'only the first 8 cold misses are awaited for their real answer');
      assert.equal(placeholders.length, NAMES.length - 8, 'the remaining cold misses get the fast placeholder');
      for (const p of placeholders) {
        assert.equal(p.git, null);
        assert.equal(p.version, null);
      }
    });

    it('still refreshes the bounded-cold placeholders in the background (stale-while-revalidate)', async () => {
      const seen = [];
      await withScanner(
        (op, payload) => {
          seen.push(payload.dir);
          return Promise.resolve({ exists: true, governanceState: 'ungoverned' });
        },
        () => projects.listProjects({ archived: true })
      );
      // Give the un-awaited background refreshes a turn to fire.
      await new Promise((r) => setImmediate(r));
      assert.equal(seen.length, NAMES.length,
        'every cold project is still scanned eventually -- the bound only changes what blocks the response, not whether a fact is ever gathered');
    });
  });

  describe('(c) dir-scanner-child caps each entry\'s git.getInfo call at 250ms', () => {
    let tmpRoot;

    before(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-dir-scanner-child-facts-cache-'));
    });

    after(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('never passes git.getInfo a budget above 250ms, even with far more time left in the walk', async () => {
      const root = path.join(tmpRoot, 'bounded-git-info');
      fs.mkdirSync(root);
      for (const name of ['proj-a', 'proj-b', 'proj-c']) {
        fs.mkdirSync(path.join(root, name));
      }

      const realGetInfo = git.getInfo;
      const budgets = [];
      git.getInfo = (dir, options) => {
        budgets.push(options && options.budgetMs);
        return null;
      };

      try {
        const { unregistered } = await HANDLERS.listUnregistered({ dir: root, skipNames: [], budgetMs: 10000 });
        assert.equal(unregistered.length, 3);
        assert.equal(budgets.length, 3);
        for (const budgetMs of budgets) {
          assert.ok(Number.isFinite(budgetMs) && budgetMs <= 250,
            `expected a budget <= 250ms, got ${budgetMs}`);
        }
      } finally {
        git.getInfo = realGetInfo;
      }
    });

    it('still honors a genuinely SHORTER remaining budget, never rounding it up to 250ms', async () => {
      const root = path.join(tmpRoot, 'bounded-git-info-short');
      fs.mkdirSync(root);
      fs.mkdirSync(path.join(root, 'proj-only'));

      const realGetInfo = git.getInfo;
      const budgets = [];
      git.getInfo = (dir, options) => {
        budgets.push(options && options.budgetMs);
        return null;
      };

      try {
        // A tiny overall walk budget: by the time the single entry is
        // reached, far less than 250ms remains.
        await HANDLERS.listUnregistered({ dir: root, skipNames: [], budgetMs: 10 });
        assert.equal(budgets.length, 1);
        assert.ok(budgets[0] <= 10, `expected the short remaining budget to be honored, got ${budgets[0]}`);
      } finally {
        git.getInfo = realGetInfo;
      }
    });
  });

  describe('(d) updateProject invalidates _factsCache immediately (#3517)', () => {
    /**
     * Stub `dirScanner.request('projectFacts', ...)` to read the project's
     * REAL on-disk config at the moment it is called — the same shape
     * `lib/dir-scanner-child.js`'s real handler returns, minus the git/
     * governance detail this test does not need — so a cache entry built
     * from it reflects whatever `project.json` actually held when the
     * (fake) scan ran, exactly like the real scanner would.
     * @returns {Function} The stub; restore `dirScanner.request` to its
     *   original value in a `finally`.
     */
    function stubProjectFactsFromDisk() {
      return async (op, args) => {
        if (op !== 'projectFacts') return realRequest(op, args);
        const config = store.projectConfig.load(args.dir);
        return {
          exists: true, governanceState: 'clean', git: null, config, version: null,
          unreadable: null, unreadableHint: null, unreadableCode: null
        };
      };
    }

    let realRequest;
    beforeEach(() => {
      realRequest = dirScanner.request;
    });

    it('the immediate next listProjects() reflects a just-saved config field, no TTL wait', async () => {
      const created = projects.createProject({ name: 'facts-cache-invalidate-3517' });
      assert.ok(created.project);

      dirScanner.request = stubProjectFactsFromDisk();
      try {
        const before = await projects.listProjects();
        const row = before.find((p) => p.name === created.project.name);
        assert.equal(row.featureIndexEnabled, true, 'precondition: #3342 default is true');

        const updated = await projects.updateProject(created.project.name, { featureIndexEnabled: false });
        assert.deepEqual(updated.errors, []);

        // No sleep, no TTL wait: FACTS_CACHE_TTL_MS is 20s and this call runs
        // immediately after the save. Before #3517's fix, the pre-save entry
        // (`featureIndexEnabled: true`) would still be well within its TTL
        // and would be served unchanged here.
        const after = await projects.listProjects();
        const row2 = after.find((p) => p.name === created.project.name);
        assert.equal(row2.featureIndexEnabled, false,
          'the facts cache must not serve the pre-save value immediately after an accepted update');
      } finally {
        dirScanner.request = realRequest;
      }
    });

    it('a rejected update does not invalidate an already-cached entry', async () => {
      const created = projects.createProject({ name: 'facts-cache-reject-3517' });
      assert.ok(created.project);

      // Keyed by directory, not a global total: `listProjects()` scans EVERY
      // registered project in this shared-store test file (fixtures from
      // other describe blocks included), so only this project's own call
      // count says whether ITS entry was invalidated.
      const callsByDir = new Map();
      dirScanner.request = async (op, args) => {
        if (op !== 'projectFacts') return realRequest(op, args);
        callsByDir.set(args.dir, (callsByDir.get(args.dir) || 0) + 1);
        const config = store.projectConfig.load(args.dir);
        return {
          exists: true, governanceState: 'clean', git: null, config, version: null,
          unreadable: null, unreadableHint: null, unreadableCode: null
        };
      };
      try {
        await projects.listProjects();
        assert.equal(callsByDir.get(created.project.path), 1, 'the first call is a cold miss');

        const rejected = await projects.updateProject(created.project.name, { featureIndexEnabled: 'not-a-boolean' });
        assert.equal(rejected.project, null, 'the bad-type update must be refused');
        assert.equal(rejected.code, 'BAD_REQUEST');

        // A rejection never reaches `_applyProjectUpdates`, so the cache entry
        // from the first call must still be in place: a second listProjects()
        // inside the same TTL window is a cache HIT for THIS project, not a
        // second scan of it.
        await projects.listProjects();
        assert.equal(callsByDir.get(created.project.path), 1,
          'a rejected update must not invalidate an already-fresh cache entry');
      } finally {
        dirScanner.request = realRequest;
      }
    });

    it('invalidates by the stable project id across a rename, not the old name', async () => {
      const created = projects.createProject({ name: 'facts-cache-rename-3517-old' });
      assert.ok(created.project);
      const projectId = created.project.id;

      dirScanner.request = stubProjectFactsFromDisk();
      try {
        const before = await projects.listProjects();
        assert.ok(before.find((p) => p.name === 'facts-cache-rename-3517-old'));

        const updated = await projects.updateProject('facts-cache-rename-3517-old', {
          name: 'facts-cache-rename-3517-new',
          featureIndexEnabled: false
        });
        assert.deepEqual(updated.errors, []);
        assert.equal(updated.project.name, 'facts-cache-rename-3517-new');
        assert.equal(updated.project.id, projectId, 'the id survives a rename');

        const after = await projects.listProjects();
        const renamed = after.find((p) => p.id === projectId);
        assert.ok(renamed, 'the renamed project is found by its stable id');
        assert.equal(renamed.name, 'facts-cache-rename-3517-new');
        assert.equal(renamed.featureIndexEnabled, false,
          'the rename-and-save together must be visible immediately, with no stale reversion');
      } finally {
        dirScanner.request = realRequest;
      }
    });

    // #3517 Round 2 (Arc C1 / PRR-A M1 convergent HOLD): a facts scan that
    // started BEFORE a save (a stale-while-revalidate background refresh,
    // or any cold miss that happened to race one) could still, on settling
    // AFTER the save, (a) be unknowingly JOINED by the immediate post-save
    // read instead of that read starting its own fresh scan, and (b)
    // publish its pre-save result into `_factsCache` and overwrite
    // whatever the fresh scan had already cached. `_invalidateFactsCache`
    // bumping a generation token (and dropping the stale flight's
    // `_inflightFacts` slot) is what both of these prove against.
    it('an in-flight pre-save scan cannot be joined by, or resurrect stale facts after, a post-save read', async () => {
      const created = projects.createProject({ name: 'facts-cache-inflight-race-3517' });
      assert.ok(created.project);
      const projectId = created.project.id;

      // Each `projectFacts` call for THIS test's project is held open until
      // the test explicitly resolves it, in issue order, so pre-save and
      // post-save scans can be released independently and in whatever
      // order the assertions need. A call for any OTHER project — this
      // file's shared store carries every project earlier tests created —
      // reads straight from disk and resolves immediately: `listProjects()`
      // below iterates every registered project, and a held-forever
      // promise for one this test never intends to release would hang it.
      const deferred = [];
      dirScanner.request = async (op, args) => {
        if (op !== 'projectFacts') return realRequest(op, args);
        if (args.dir !== created.project.path) {
          return { exists: true, governanceState: 'clean', git: null,
            config: store.projectConfig.load(args.dir), version: null,
            unreadable: null, unreadableHint: null, unreadableCode: null };
        }
        return new Promise((resolve) => { deferred.push({ args, resolve }); });
      };
      const factsWith = (featureIndexEnabled) => ({
        exists: true, governanceState: 'clean', git: null,
        config: { featureIndexEnabled }, version: null,
        unreadable: null, unreadableHint: null, unreadableCode: null
      });

      try {
        // The PRE-save flight: starts with nothing yet cached, same as a
        // stale-while-revalidate background refresh kicked off moments
        // before the save below. Its underlying scanner call is held open.
        const oldFlight = projects._startFactsRefresh(created.project);
        assert.equal(deferred.length, 1, 'the pre-save scan must have been issued');

        const updated = await projects.updateProject(created.project.name, { featureIndexEnabled: false });
        assert.deepEqual(updated.errors, []);

        // The immediate next facts request (a second, independent caller —
        // not the `listProjects()` cold-miss path, which this project
        // already has no cache entry for either way) must NOT join the
        // pre-save flight: `_invalidateFactsCache` detached it from
        // `_inflightFacts`, so this creates its own, SEPARATE flight. Its
        // own scanner call does not fire yet — `MAX_CONCURRENT_FACTS_
        // REFRESHES` (1) is still held by the pre-save flight's own,
        // still-open scanner call — proving the two flights are tracked
        // independently rather than one silently becoming the other.
        const newFlight = projects._startFactsRefresh(created.project);
        assert.notEqual(newFlight, oldFlight, 'the post-save caller must not join the stale pre-save flight');
        assert.equal(deferred.length, 1, 'the post-save flight must be queued behind the single concurrency slot, not yet scanning');

        // Release the PRE-save flight. This both (1) frees the concurrency
        // slot, letting the post-save flight's own scanner call fire, and
        // (2) is proof point (b): settling after the save must not
        // resurrect stale facts into the cache, nor clobber the newer
        // flight's still-live `_inflightFacts` entry.
        deferred[0].resolve(factsWith(true));
        const staleResult = await oldFlight;
        assert.equal(staleResult.config.featureIndexEnabled, true,
          'the flight itself still answers its own caller with what it actually read');
        await new Promise((r) => setImmediate(r));
        assert.equal(deferred.length, 2, 'releasing the pre-save flight must free the slot for the post-save scan');

        // Proof the pre-save flight's cleanup didn't clobber the newer
        // entry: a THIRD caller, asked right now while the post-save flight
        // is still pending, must join IT (no third scan issued) rather than
        // start yet another one.
        const joinedFlight = projects._startFactsRefresh(created.project);
        assert.equal(joinedFlight, newFlight, 'a concurrent caller must still join the live post-save flight');
        assert.equal(deferred.length, 2, 'the old flight settling must not have triggered a third scan');

        // Now release the post-save flight and let it publish.
        deferred[1].resolve(factsWith(false));
        const fresh = await newFlight;
        assert.equal(fresh.config.featureIndexEnabled, false);

        // Proof point (a), end to end: the next listProjects() must be a
        // cache HIT reflecting the fresh, post-save value — not the stale
        // pre-save value the first flight resolved with moments earlier.
        const rows = await projects.listProjects();
        const row = rows.find((p) => p.id === projectId);
        assert.equal(row.featureIndexEnabled, false,
          'the stale pre-save flight settling after the save must not have re-poisoned the cache');
        assert.equal(deferred.length, 2, 'the cache hit above must not have issued a third scan');
      } finally {
        dirScanner.request = realRequest;
      }
    });
  });

  describe('(e) one list never costs another its facts, and the archived one waits for a second at most (#4239)', () => {
    const { mock } = require('node:test');
    const LIVE = 144;
    const ARCHIVED = 18;
    const FACTS = { exists: true, governanceState: 'ungoverned' };
    let realRequest;
    let answered;

    before(() => {
      for (let i = 0; i < LIVE + ARCHIVED; i++) {
        const name = `list-4239-${i < LIVE ? 'live' : 'archived'}-${i}`;
        const row = store.projects.create({ name, path: path.join(projectsDir, name), engine: 'claude' });
        if (i >= LIVE) store.projects.archive(row.id);
      }
    });

    beforeEach(() => {
      realRequest = dirScanner.request;
      answered = 0;
    });

    afterEach(() => {
      dirScanner.request = realRequest;
      mock.timers.reset();
      mock.restoreAll();
      projects._resetFactsCache();
    });

    /** A scanner that answers every folder read at once, and counts them. */
    function answeringScanner() {
      dirScanner.request = async () => { answered += 1; return FACTS; };
    }

    /**
     * Load the archived list until every project's facts have been read.
     * @returns {Promise<object[]>} The last list.
     */
    async function readEverything() {
      let rows = await projects.listProjects({ archived: true });
      for (let turn = 0; turn < 50 && rows.some((r) => r.governanceState !== 'ungoverned'); turn++) {
        await new Promise((resolve) => setImmediate(resolve));
        rows = await projects.listProjects({ archived: true });
      }
      return rows;
    }

    it('144 live and 18 archived projects: a normal list first does not slow the archived one', async () => {
      answeringScanner();
      const everything = await readEverything();
      const archived = everything.filter((r) => r.name.startsWith('list-4239-archived-'));
      assert.equal(archived.length, ARCHIVED);
      const reads = answered;
      assert.ok(reads >= LIVE + ARCHIVED, 'precondition: every folder was read');

      // From here on the scanner answers nobody, and every live project is due
      // for a refresh: the archived list would have to stand behind all of them.
      dirScanner.request = () => new Promise(() => {});
      const start = Date.now();
      mock.method(Date, 'now', () => start + projects.FACTS_CACHE_TTL_MS + 1);
      const live = await projects.listProjects();
      assert.ok(live.length >= LIVE && live.length < everything.length, 'the normal list holds the live projects only');

      mock.timers.enable({ apis: ['setTimeout'] });
      const rows = await projects.listProjects({ archived: true });
      assert.equal(rows.length, everything.length);
      assert.deepEqual(rows.filter((r) => r.governanceState !== 'ungoverned').map((r) => r.name), [],
        'every project still has its facts: the normal list dropped none of them');
    });

    it('a list for one tag keeps the facts of the projects it leaves out', async () => {
      answeringScanner();
      await readEverything();
      const reads = answered;
      assert.deepEqual(await projects.listProjects({ tag: 'no-project-has-this-tag' }), []);
      const rows = await projects.listProjects({ archived: true });
      assert.ok(rows.every((r) => r.governanceState === 'ungoverned'));
      assert.equal(answered, reads, 'nothing was read again');
    });

    it('a project that no longer exists does not keep its facts', async () => {
      answeringScanner();
      const name = 'list-4239-removed';
      const row = store.projects.create({ name, path: path.join(projectsDir, name), engine: 'claude' });
      await readEverything();
      assert.ok(projects._hasCachedFacts(row.id));
      store.projects.delete(row.id);
      await projects.listProjects();
      assert.equal(projects._hasCachedFacts(row.id), false);
    });

    it('waits for folder reads that do not come for a second in all, then lists without them', async () => {
      const waiting = [];
      dirScanner.request = () => new Promise((resolve) => { waiting.push(resolve); });
      mock.timers.enable({ apis: ['setTimeout'] });
      let rows = null;
      const list = projects.listProjects({ archived: true }).then((value) => { rows = value; });
      const turns = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };

      mock.timers.tick(projects.ARCHIVED_COLD_WAIT_MS - 1);
      await turns();
      assert.equal(rows, null, 'it still waits just before the limit');
      mock.timers.tick(1);
      await list;
      assert.ok(rows.length >= LIVE + ARCHIVED);
      assert.ok(rows.every((r) => r.governanceState === 'not-applicable'), 'no facts arrived, so none are shown');
      assert.equal(waiting.length, 1, 'the scanner still gets one folder at a time');

      // The reads were not given up: the next list has them.
      answeringScanner();
      waiting[0](FACTS);
      const next = await readEverything();
      assert.ok(next.every((r) => r.governanceState === 'ungoverned'));
    });

    it('a folder read that fails costs its own project the facts, not the whole list', async () => {
      answeringScanner();
      const read = projects._internal.readProjectFacts;
      let failed = null;
      mock.method(projects._internal, 'readProjectFacts', (p) => {
        if (failed === null) { failed = p.id; return Promise.reject(new Error('the read itself broke')); }
        return read(p);
      });
      const rows = await projects.listProjects({ archived: true });
      assert.ok(rows.length >= LIVE + ARCHIVED);
      assert.equal(rows.find((r) => r.id === failed).governanceState, 'not-applicable');
      assert.equal(rows.filter((r) => r.governanceState === 'ungoverned').length, projects.ARCHIVED_COLD_AWAITED - 1);
    });
  });

  describe('(f) a list whose folder scan was cut off is kept like a complete one (#4239)', () => {
    let realRequest;
    let walk;

    beforeEach(() => {
      realRequest = dirScanner.request;
      walk = { unregistered: [], truncated: true };
      dirScanner.request = async (op) => {
        if (op !== 'listUnregistered') return { exists: true, governanceState: 'ungoverned' };
        if (walk instanceof Error) throw walk;
        return walk;
      };
    });

    afterEach(() => {
      dirScanner.request = realRequest;
      projects._resetFactsCache();
    });

    it('answers the next caller with the same list, which still says it is short', async () => {
      const first = await projects.listAllProjects();
      assert.deepEqual([first.scan.complete, first.scan.code], [false, 'SCAN_TRUNCATED']);
      assert.equal(await projects.listAllProjects(), first, 'one build answers both');
    });

    it('a changed project, or a change through this module, still builds a new one', async () => {
      const first = await projects.listAllProjects();
      store.projects.create({ name: 'cut-off-4239', path: path.join(projectsDir, 'cut-off-4239'), engine: 'claude' });
      const second = await projects.listAllProjects();
      assert.notEqual(second, first);
      assert.ok(second.projects.some((p) => p.name === 'cut-off-4239' && p.registered));
      projects.invalidateProjectListSnapshots();
      assert.notEqual(await projects.listAllProjects(), second);
    });

    it('a scan that failed is still never kept', async () => {
      walk = Object.assign(new Error('timed out'), { tcTimedOut: true });
      const first = await projects.listAllProjects();
      assert.equal(first.scan.complete, false);
      assert.notEqual(first.scan.code, 'SCAN_TRUNCATED');
      assert.notEqual(await projects.listAllProjects(), first);
    });
  });
});

describe('a row says when its settings were not read (#4300)', () => {
  let tmpDir;
  const configOf = (name) => path.join(tmpDir, 'projects', name, '.tangleclaw', 'project.json');
  const STORED = {
    engine: 'claude', acceptFolderTrust: true, medusaEnabled: true, medusaWake: true, silentPrime: true,
    releaseMode: 'agent', versionFilePath: 'v.json', model: 'opus', defaultLaunchMode: 'plan', wrapKeepSessionRunning: true
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-settings-unread-'));
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const config = store.config.load();
    config.projectsDir = path.join(tmpDir, 'projects');
    store.config.save(config);
    for (let i = 10; i < 22; i += 1) {
      fs.mkdirSync(path.dirname(configOf(`P${i}`)), { recursive: true });
      fs.writeFileSync(configOf(`P${i}`), `${JSON.stringify(STORED, null, 2)}\n`);
      store.projects.create({ name: `P${i}`, path: path.join(tmpDir, 'projects', `P${i}`), engine: 'claude' });
    }
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => { projects._resetFactsCache(); });

  it('the rows a cold list does not wait for are marked; the ones it read, and a single read, are not', async () => {
    const list = await projects.listProjects({ archived: true });
    assert.equal(list.length, 12);
    assert.ok(list.slice(projects.ARCHIVED_COLD_AWAITED).every((p) => p.settingsUnread), 'not waited for');
    for (const p of list) assert.equal(p.acceptFolderTrust, !p.settingsUnread, `${p.name}: only a marked row holds a default`);
    assert.deepEqual((await projects.listProjects({})).map((p) => [p.settingsUnread, p.acceptFolderTrust]), list.map(() => [false, true]));
    projects._resetFactsCache();
    const last = await projects.getProject(list.at(-1).name);
    assert.deepEqual([last.settingsUnread, last.acceptFolderTrust, last.releaseMode], [false, true, 'agent']);
  });

  it('a project whose folder is gone is marked in the list and in its own answer', async () => {
    store.projects.create({ name: 'Gone', path: path.join(tmpDir, 'projects', 'Gone'), engine: 'claude' });
    assert.equal((await projects.getProject('Gone')).settingsUnread, true);
    assert.equal((await projects.listProjects({})).find((p) => p.name === 'Gone').settingsUnread, true);
  });

  it('a save of one setting leaves the rest of project.json as it was, byte for byte', async () => {
    const was = fs.readFileSync(configOf('P21'), 'utf8');
    const first = await projects.updateProject('P21', { medusaWake: false });
    assert.deepEqual(first.errors, []);
    const once = fs.readFileSync(configOf('P21'), 'utf8');
    assert.deepEqual({ ...JSON.parse(once), medusaWake: true }, { ...JSON.parse(once), ...JSON.parse(was) });
    assert.deepEqual((await projects.updateProject('P21', { tags: ['x'] })).errors, []);
    assert.equal(fs.readFileSync(configOf('P21'), 'utf8'), once, 'tags are not kept in the file');
  });
});
