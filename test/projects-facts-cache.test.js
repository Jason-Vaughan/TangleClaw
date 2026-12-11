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

const { describe, it, before, after, beforeEach } = require('node:test');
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
  });
});
