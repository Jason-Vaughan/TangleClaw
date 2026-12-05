'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../lib/store');
const projects = require('../lib/projects');
const engines = require('../lib/engines');
const tmux = require('../lib/tmux');

describe('projects — directory scanning through the scanner child', () => {
  let tmpDir;
  let projectsDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-projects-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();

    // Set projectsDir in config
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });


  // Enriching a registered project used to read that project's own directory on
  // this process's event loop — `fs.existsSync` plus `engines.governanceState`
  // beneath it — on the route the dashboard polls every ten seconds. #883 moved
  // the walk for UNREGISTERED folders into a killable child and left this half
  // standing, so a single TCC-protected project directory still wedged every
  // route. These pin the delegation and the degradation; whether the scanner
  // really kills a hung child is `test/dir-scanner.test.js`'s job, and the
  // handler's own answers are in `test/dir-scanner-child.test.js`.
  describe('enrichment reads a project directory in the scanner child (#884)', () => {
    const dirScanner = require('../lib/dir-scanner');

    /**
     * The rejection the scanner produces when a path never answered.
     * @returns {Error}
     */
    function timedOut() {
      return Object.assign(new Error('timed out after 2000ms reading /nowhere'),
        { tcTimedOut: true });
    }

    /**
     * Run `fn` with BOTH scanner entry points replaced, then restore them.
     *
     * Both, deliberately. `lib/dir-scanner.js` runs two scanners — a polled one
     * that opts into the per-path failure backoff and an interactive one that
     * does not — and which of them a read travels on is the thing most likely to
     * regress silently here, because using the wrong one still returns a correct
     * answer on a healthy machine. Stubbing only the polled entry point would let
     * an operator-path read fall through to a real child and pass.
     *
     * @param {Function} fake - Stand-in, called as (kind, op, payload, opts).
     * @param {Function} fn - Test body.
     * @returns {Promise<any>}
     */
    async function withScanner(fake, fn) {
      const realReq = dirScanner.request;
      const realInteractive = dirScanner.interactiveRequest;
      dirScanner.request = (op, payload, opts) => fake('polled', op, payload, opts);
      dirScanner.interactiveRequest = (op, payload, opts) => fake('interactive', op, payload, opts);
      try {
        return await fn();
      } finally {
        dirScanner.request = realReq;
        dirScanner.interactiveRequest = realInteractive;
      }
    }

    it('asks the scanner for every registered project, keyed by its own path', async () => {
      projects.createProject({ name: 'facts-delegation' });
      const seen = [];
      await withScanner(
        (kind, op, payload, opts) => {
          seen.push({ kind, op, payload, opts });
          return Promise.resolve({ exists: true, governanceState: 'ungoverned' });
        },
        () => projects.listProjects()
      );

      assert.ok(seen.length > 0, 'the fixture must have registered projects to enrich');
      const mine = seen.find((r) => r.payload.dir.endsWith('facts-delegation'));
      assert.ok(mine, 'the project under test must have reached the scanner');
      assert.equal(mine.op, 'projectFacts');
      // THE MUTATION THIS CATCHES: dropping `pathKey` on the poll. Without it the
      // supervisor's backoff cannot fire, so an unreadable directory costs a
      // killed child on every ten-second poll forever — and a child blocked in
      // the kernel may never leave the process table.
      assert.equal(mine.kind, 'polled', 'the dashboard poll reads on the polled scanner');
      assert.equal(mine.opts.pathKey, mine.payload.dir,
        'the poll must opt into the per-path backoff, since nobody asked for this read');
    });

    it('an operator-pressed read never rides the poll\'s backoff or its child', async () => {
      // THE REGRESSION THIS EXISTS FOR. `enrichProject` gathers its own facts for
      // eight callers, every one of them operator-pressed — attach, PATCH, launch
      // a session, migrate, the continuity routes. Sending those through the
      // polled scanner means someone who grants Full Disk Access and presses the
      // button again is answered from a remembered refusal for up to five
      // minutes, and their click can be killed as collateral for a hung poll.
      // Both halves were recorded decisions before this code existed
      // (architecture.md Decision 8, and lib/dir-scanner.js's own export block),
      // and shipping the second half is a defect this project has already had
      // once, in #883 chunk 2.
      projects.createProject({ name: 'facts-operator' });
      const row = store.projects.getByName('facts-operator');

      const seen = [];
      await withScanner(
        (kind, op, payload, opts) => {
          seen.push({ kind, opts });
          return Promise.resolve({ exists: true, governanceState: 'ungoverned' });
        },
        () => projects.enrichProject(row)
      );

      assert.equal(seen.length, 1, 'exactly one read for a single project');
      assert.equal(seen[0].kind, 'interactive',
        'an operator-pressed read must not share a child with the dashboard poll');
      assert.equal(seen[0].opts.pathKey, undefined,
        'and must not be answered from the poll\'s failure backoff');
    });

    it('one unreadable project does not cost the others their governance state', async () => {
      // The acceptance criterion. Before this, one protected directory did not
      // degrade one card — it stopped the process answering anything at all.
      projects.createProject({ name: 'facts-healthy' });
      projects.createProject({ name: 'facts-stuck' });

      const list = await withScanner(
        (kind, op, payload) => (payload.dir.endsWith('facts-stuck')
          ? Promise.reject(timedOut())
          : Promise.resolve({ exists: true, governanceState: 'governed-plugin' })),
        () => projects.listProjects()
      );

      const stuck = list.find((p) => p.name === 'facts-stuck');
      const healthy = list.find((p) => p.name === 'facts-healthy');
      assert.ok(stuck && healthy, 'both projects must still be listed');
      assert.equal(healthy.governanceState, 'governed-plugin',
        'a healthy project keeps its real answer while a sibling is stuck');
      assert.equal(stuck.governanceState, 'not-applicable');
      assert.match(stuck.unreadable, /timed out/,
        'and the one that failed says so, rather than being indistinguishable from a missing folder');
      assert.equal(healthy.unreadable, null,
        'the healthy project carries no failure reason');
      // A directory that did not answer is the ONE case the Full Disk Access
      // advice fits, and it is the reason the flag exists — dropping the remedy
      // leaves an operator with a broken card and no next step.
      assert.match(stuck.unreadableHint, /Full Disk Access/,
        'a path that did not answer must carry the remedy for the reason it usually did not');
      assert.equal(healthy.unreadableHint, null,
        'and a healthy project must not be told to change its permissions');
    });

    it('enrichProject runs no git subprocess when the facts already carry git', async () => {
      // THE MUTATION THIS CATCHES: `facts.exists ? git.getInfo(project.path) : null`
      // in place of `facts.git`. That reads identically — same branch, same values,
      // every other assertion green — while putting `execSync` back on the event
      // loop, which is the entire defect. Nothing about the RESULT distinguishes
      // the two, so the test has to observe the call rather than the value.
      const git = require('../lib/git');
      projects.createProject({ name: 'facts-nogitcall' });
      const row = store.projects.getByName('facts-nogitcall');

      const realGetInfo = git.getInfo;
      let called = 0;
      git.getInfo = (...args) => { called++; return realGetInfo(...args); };
      try {
        const enriched = await projects.enrichProject(row, {
          exists: true,
          governanceState: 'ungoverned',
          git: { branch: 'from-the-child', dirty: false },
          config: null,
          unreadable: null,
          unreadableHint: null
        });
        assert.equal(enriched.git.branch, 'from-the-child',
          'the git info must be the one the child supplied');
      } finally {
        git.getInfo = realGetInfo;
      }

      assert.equal(called, 0,
        'enrichProject must not shell out to git when the scanner already answered');
    });

    it('enrichProject carries `exists` through, so a deleted directory stays distinguishable', async () => {
      // THE MUTATION THIS CATCHES: deleting `exists: facts.exists !== false` from
      // the returned record. Nothing else in the suite reads `exists` off an
      // enriched project, so removing it leaves every other assertion green while
      // `p.exists === false` silently stops firing downstream — and a project
      // whose directory has been DELETED reverts to rendering exactly like an
      // ordinary idle one in the Master's fleet map (#950).
      //
      // The fleet-map guards cannot catch this: they feed a hand-built fixture
      // that SYNTHESIZES this producer's signal, so they keep passing against a
      // record shape the producer no longer emits. The guard has to live here,
      // against the function that actually emits it.
      //
      // Why the field exists at all: `governanceState: 'not-applicable'` is also
      // what a present-but-ungoverned project reports, so absence cannot be
      // derived from it — checked against live data, where eight registered
      // projects report `not-applicable` with directories that are there.
      projects.createProject({ name: 'facts-exists-through' });
      const row = store.projects.getByName('facts-exists-through');
      const facts = (over) => ({
        governanceState: 'not-applicable', git: null, config: null,
        version: null, unreadable: null, unreadableHint: null, ...over
      });

      const gone = await projects.enrichProject(row, facts({ exists: false }));
      assert.equal(gone.exists, false,
        'a directory that is not there must say so on the record, not just in the scanner');
      assert.equal(gone.unreadable, null,
        'and it is NOT an unreadable — that is what separates "deleted" from "the scan failed"');

      const there = await projects.enrichProject(row, facts({ exists: true }));
      assert.equal(there.exists, true);
    });

    it('enrichProject reads no version from disk — it reports what the child detected', async () => {
      // THE MUTATION THIS CATCHES: restoring `_detectProjectVersion(project.path)`
      // here. The fixture is what makes that observable: the project's directory
      // carries version.json at 1.0.0, while the facts say 9.9.9. Reading disk
      // returns 1.0.0 and every other assertion in this file stays green, because
      // the value is still a plausible version from a real file — which is exactly
      // how the last synchronous read in this function would come back unnoticed.
      projects.createProject({ name: 'facts-noversionread' });
      const row = store.projects.getByName('facts-noversionread');
      fs.writeFileSync(path.join(row.path, 'version.json'), JSON.stringify({ version: '1.0.0' }));

      const enriched = await projects.enrichProject(row, {
        exists: true,
        governanceState: 'ungoverned',
        git: null,
        config: null,
        version: '9.9.9',
        unreadable: null,
        unreadableHint: null
      });

      assert.equal(enriched.version, '9.9.9',
        'the version must be the child\'s answer, not one re-read here');
    });

    it('a project whose directory would not answer carries no version at all', async () => {
      // The honest degrade. A directory that never replied has no known version,
      // and the alternative — the detection chain's `0.0.0-dev` fallback — would
      // render on the card as a fact the server never established.
      projects.createProject({ name: 'facts-versionless' });
      const row = store.projects.getByName('facts-versionless');

      const enriched = await withScanner(
        () => Promise.reject(timedOut()),
        () => projects.enrichProject(row)
      );

      assert.equal(enriched.version, null);
      assert.match(enriched.unreadableHint, /Full Disk Access/,
        'and it still says why, so the null is attributable');
    });

    it('issues one scanner request at a time, so a deadline never times the queue', async () => {
      // THE MUTATION THIS CATCHES: `Promise.all(projects.map(readProjectFacts))`.
      // The child is single-threaded and each request now runs ~six execSync git
      // spawns, but `dir-scanner.js` starts a request's timer when it is ISSUED,
      // not when the child picks it up — so firing N at once put N deadlines on a
      // serial queue. The tail spent its deadline waiting its turn, and expiring
      // killed the SHARED child: healthy siblings came back aborted, one earned
      // the Full Disk Access hint this module exists to prevent, and they entered
      // the 30s→5min backoff. It scaled with project count, and no test here used
      // more than two projects.
      for (const n of ['seq-a', 'seq-b', 'seq-c', 'seq-d']) projects.createProject({ name: n });

      let inFlight = 0;
      let maxInFlight = 0;
      await withScanner(
        () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          // Resolve on a later turn, so an overlapping issue is observable at all.
          return new Promise((resolve) => setImmediate(() => {
            inFlight--;
            resolve({ exists: true, governanceState: 'ungoverned' });
          }));
        },
        () => projects.listProjects()
      );

      assert.ok(maxInFlight > 0, 'the fixture must actually have reached the scanner');
      assert.equal(maxInFlight, 1,
        'the poll must not have two directory reads outstanding against a serial child');
    });

    it('translates every failure shape into the code #885 branches on', async () => {
      // THE MUTATION THIS CATCHES: deleting any of the three lines that produce
      // `unreadableCode`. It shipped as a documented contract field — the one
      // `api-contract.md` tells consumers to branch on instead of parsing prose —
      // with no assertion anywhere, which is the third time in this issue that a
      // fix for a review finding arrived without a guard. The child-side check
      // asserts the raw `code`, which never crosses `readProjectFacts`, so the
      // translation itself was the untested part.
      projects.createProject({ name: 'facts-codes' });
      const row = store.projects.getByName('facts-codes');

      /**
       * Enrich this one project with a scanner that answers `answer`.
       * @param {Function} answer - Stand-in reply or rejection.
       * @returns {Promise<object>} The enriched record.
       */
      const enrichWith = (answer) => withScanner(answer, () => projects.enrichProject(row));

      const timedOut = await enrichWith(() => Promise.reject(
        Object.assign(new Error('timed out after 5000ms'), { tcTimedOut: true })));
      assert.equal(timedOut.unreadableCode, 'SCAN_TIMEOUT');
      assert.match(timedOut.unreadableHint, /Full Disk Access/);

      const cached = await enrichWith(() => Promise.reject(
        Object.assign(new Error('not answering'), { tcTimedOut: true, tcCached: true })));
      assert.equal(cached.unreadableCode, 'SCAN_CACHED',
        'a remembered refusal is distinguishable from a fresh one');

      const aborted = await enrichWith(() => Promise.reject(
        Object.assign(new Error('killed for another path'), { tcAborted: true })));
      assert.equal(aborted.unreadableCode, 'SCAN_ABORTED');
      assert.equal(aborted.unreadableHint, null,
        'collateral earns no remedy — its own directory may be fine');

      const failed = await enrichWith(() => Promise.reject(
        Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' })));
      assert.equal(failed.unreadableCode, 'SCAN_FAILED');

      // The child's own refusal: it answers rather than rejecting, and its raw
      // `code` must be TRANSLATED onto the caller's field rather than forwarded
      // as a second vocabulary.
      const refused = await enrichWith(() => Promise.resolve({
        exists: true, governanceState: 'not-applicable', git: null, config: null,
        unreadable: 'the directory is there but this server may not read it (permission denied)',
        code: 'EACCES'
      }));
      assert.equal(refused.unreadableCode, 'EACCES');
      assert.match(refused.unreadable, /permission denied/);

      const healthy = await enrichWith(() => Promise.resolve(
        { exists: true, governanceState: 'ungoverned', git: null, config: null }));
      assert.equal(healthy.unreadableCode, null, 'and a healthy project carries no code');
    });

    it('getProjectRow answers from the database without touching the scanner', async () => {
      // R-11 from Chunk 01's review. Eight routes — the four continuity readers,
      // both upload routes, delete and session launch — use a project lookup only
      // as a 404 guard plus `path`. Enriching them meant a cross-process round
      // trip to answer a question they never ask.
      projects.createProject({ name: 'facts-rowonly' });

      let reached = false;
      const row = await withScanner(
        () => { reached = true; return Promise.resolve({ exists: true, governanceState: 'ungoverned' }); },
        () => projects.getProjectRow('facts-rowonly')
      );

      assert.ok(row, 'the row must still be returned');
      assert.equal(row.name, 'facts-rowonly');
      assert.ok(row.path, 'and must carry the path those callers need');
      // THE MUTATION THIS CATCHES: routing getProjectRow back through
      // enrichProject "for consistency". That is a whole process spawned to
      // answer a question with a database row.
      assert.equal(reached, false, 'and no scanner request may be made for it');
      assert.equal(row.governanceState, undefined,
        'a row is deliberately not an enriched record — a caller needing that wants getProject');
    });

    it('returns null for a project that does not exist, like getProject', async () => {
      assert.equal(projects.getProjectRow('no-such-project-anywhere'), null);
    });

    it('a read cancelled for a SIBLING\'s hang is not blamed on its own directory', async () => {
      // THE MUTATION THIS CATCHES: collapsing the catch back to one branch, so
      // every failure earns the Full Disk Access remedy. `tcAborted` means this
      // request died because the supervisor killed the child to reclaim a thread
      // some OTHER path blocked — this directory may be perfectly healthy, and
      // telling the operator to change permissions because of it is precisely
      // the misdiagnosis the whole scanner exists to remove. R-16 of #884's first
      // review shipped exactly this collapse, because nothing tested the branch.
      projects.createProject({ name: 'facts-collateral' });

      const list = await withScanner(
        (kind, op, payload) => (payload.dir.endsWith('facts-collateral')
          ? Promise.reject(Object.assign(
            new Error('the scanner process was killed after another request stopped responding'),
            { tcAborted: true }))
          : Promise.resolve({ exists: true, governanceState: 'ungoverned' })),
        () => projects.listProjects()
      );

      const collateral = list.find((p) => p.name === 'facts-collateral');
      assert.ok(collateral, 'the project must still be listed');
      assert.ok(collateral.unreadable, 'and must say it could not be read');
      assert.equal(collateral.unreadableHint, null,
        'but must NOT be given the Full Disk Access remedy — its own path may be fine');
      // Asserted on the REASON, not just the absent hint: the hint is already
      // null for a collateral abort whichever branch runs, because it is gated on
      // tcTimedOut/tcCached. So an assertion about the hint alone passes with the
      // branch deleted, which is a guard that guards nothing. What actually
      // differs is what this says happened.
      assert.match(collateral.unreadable, /cancelled/,
        'a collateral abort must read as cancelled, not as a directory that would not answer');
      assert.doesNotMatch(collateral.unreadable, /did not answer/,
        'because its own directory was never asked and may be perfectly healthy');
    });

    it('does not WARN about a healthy directory that was only collateral', async () => {
      // The other half, and the operator-visible one. A collateral abort logging
      // at WARN puts "Could not read a project directory" in the log naming a
      // path that is fine — the same misdiagnosis in the log that the tcTimedOut
      // hint avoids in the UI. The kill that caused it is already logged once, by
      // the supervisor, naming the path that actually hung.
      const logger = require('../lib/logger');
      projects.createProject({ name: 'facts-quiet' });

      const chunks = [];
      const prevLevel = logger.getLevel();
      logger.setLevel('warn');
      logger.setConsoleStream({ write: (c) => { chunks.push(String(c)); return true; } });
      try {
        await withScanner(
          (kind, op, payload) => (payload.dir.endsWith('facts-quiet')
            ? Promise.reject(Object.assign(new Error('killed'), { tcAborted: true }))
            : Promise.resolve({ exists: true, governanceState: 'ungoverned' })),
          () => projects.listProjects()
        );
      } finally {
        logger.setConsoleStream(null);
        logger.setLevel(prevLevel);
      }

      assert.doesNotMatch(chunks.join(''), /facts-quiet/,
        'a directory that was never actually read must not be named in a warning');
    });

    it('enrichProject reads the facts itself when a caller does not supply them', async () => {
      // THE MUTATION THIS CATCHES: defaulting the `facts` parameter to a
      // plausible-looking literal. An earlier draft defaulted it to the shape a
      // missing directory produces; the eight call sites that pass nothing then
      // reported every project as having no governance, and nothing failed. An
      // omitted argument must make this function do the read — slower, never
      // silently wrong.
      projects.createProject({ name: 'facts-unsupplied' });
      const row = store.projects.getByName('facts-unsupplied');

      let asked = false;
      const enriched = await withScanner(
        (kind, op, payload) => {
          if (payload.dir === row.path) asked = true;
          return Promise.resolve({ exists: true, governanceState: 'governed-vendored' });
        },
        () => projects.enrichProject(row)
      );

      assert.ok(asked, 'enrichProject must gather facts when none were passed in');
      assert.equal(enriched.governanceState, 'governed-vendored');
    });
  });


  // #859 — the projects scan ran synchronously on the event loop, and a
  // projectsDir under ~/Documents (the shipped default until #880) is
  // TCC-protected on macOS. A
  // launchd node without Full Disk Access does not get EPERM there: the open()
  // NEVER RETURNS. So one GET /api/projects took down every route — /api/health
  // answered 200 seconds earlier and then nothing, no error, no log, no recovery,
  // launchd still reporting the process alive. The dashboard loads this route, so
  // it was the first thing a new operator hit.
  describe('listAllProjects — a directory that never answers must not take the server down (#859)', () => {
    const dirScanner = require('../lib/dir-scanner');

    /**
     * Run `fn` with the scanner replaced, then restore it.
     *
     * The hang used to be injected by stubbing `fsp.readdir` in this process.
     * Since #883 the walk happens in a child process, where a stub in this one
     * cannot reach it — so the seam moved to the scanner call itself. What is
     * being pinned here is unchanged: how `listAllProjects` DEGRADES when the
     * scan does not come back. Whether the scanner really kills a hung child is
     * `test/dir-scanner.test.js`'s job, and it is asserted against a genuinely
     * blocked syscall there rather than a stub.
     *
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

    /**
     * The rejection a scan produces when the path never answered.
     * @returns {Error}
     */
    function timedOut() {
      return Object.assign(new Error('timed out after 5000ms reading /nowhere'),
        { tcTimedOut: true });
    }

    it('returns the registered projects instead of failing the request', async () => {
      const { projects: list } = await withScanner(
        () => Promise.reject(timedOut()),
        () => projects.listAllProjects()
      );
      assert.ok(Array.isArray(list), 'must still answer with a list');
      // Registered projects come from the database and are unaffected by a
      // stuck filesystem; only discovery of unregistered folders is lost.
      assert.ok(list.length > 0, 'the fixture must actually have registered projects to degrade to');
      for (const p of list) {
        assert.equal(p.registered, true, 'a degraded scan may only return registered projects');
      }
    });

    it('says the list is short, and why, instead of degrading silently (#885)', async () => {
      // THE MUTATION THIS CATCHES: returning the healthy `scan` on the failure
      // path — which is what a bare array amounted to. The browser got a 200 and
      // a well-formed list, and nothing distinguished "these are all your
      // projects" from "these are the ones we could still see".
      const { scan } = await withScanner(
        () => Promise.reject(timedOut()),
        () => projects.listAllProjects()
      );

      assert.equal(scan.complete, false);
      assert.equal(scan.code, 'SCAN_TIMEOUT', 'consumers branch on the code, never on the prose');
      assert.equal(scan.dir, projects.resolveProjectsDir(store.config.load().projectsDir));
      assert.ok(scan.reason, 'and a human gets a sentence');
      assert.match(scan.hint, /Full Disk Access/,
        'a path that did not answer is the failure the remedy fits');
    });

    it('carries the healthy scan when nothing went wrong', async () => {
      // The other half of the same guard: `complete: true` has to be reachable,
      // or a renderer would warn on every poll of a perfectly healthy machine.
      const { scan } = await withScanner(
        () => Promise.resolve({ unregistered: [], truncated: false }),
        () => projects.listAllProjects()
      );

      assert.equal(scan.complete, true);
      assert.equal(scan.code, null);
      assert.equal(scan.reason, null);
      assert.equal(scan.hint, null);
      assert.equal(scan.listed, null);
    });

    it('says a collateral abort is not this directory refusing', async () => {
      // The scan never ran: a sibling request in the same child stopped
      // responding and the child had to be killed. It says NOTHING about this
      // directory, so it must not be coded as a refusal and must not carry the
      // permission remedy — telling someone to grant Full Disk Access for a
      // folder that was never read is the misdiagnosis the whole scanner exists
      // to remove. Retrying is genuinely likely to work: the next request forks
      // a fresh child.
      const aborted = Object.assign(
        new Error('directory scan abandoned: the scanner was restarted for another path'),
        { tcAborted: true }
      );
      const { scan } = await withScanner(
        () => Promise.reject(aborted),
        () => projects.listAllProjects()
      );

      assert.equal(scan.complete, false);
      assert.equal(scan.code, 'SCAN_ABORTED');
      assert.equal(scan.hint, null);
    });

    it('reports a projects directory that is not there at all', async () => {
      // Its own early return, and the one shape most easily left behind: a
      // missing directory is not a failure to read, so the code returns before
      // the failure path entirely. THE MUTATION THIS CATCHES: keeping that
      // return's bare list, which would show an operator whose configured
      // directory does not exist a permanently short list with no explanation —
      // and the remedy is creating or re-pointing it, not granting a permission.
      const { scan } = await withScanner(
        () => Promise.reject(Object.assign(new Error('no such directory'), { code: 'ENOENT' })),
        () => projects.listAllProjects()
      );

      assert.equal(scan.complete, false);
      assert.equal(scan.code, 'DIR_MISSING');
      assert.match(scan.reason, /does not exist/);
      assert.equal(scan.hint, null);
    });

    it('names a remembered refusal as one, and still offers the remedy', async () => {
      // The fixture carries BOTH flags because that is what the real producer
      // sets: `dir-scanner.js` `_notAnswering` adds `tcCached` on top of
      // `tcTimedOut`, and says why — the CONDITION is unchanged (the directory
      // still is not responding, so the operator still needs the remedy) while
      // the COST is not (no child, no five-second wait), which is what callers
      // log differently. A fixture with `tcCached` alone would let this assert
      // whatever the author expected instead of what a real backoff produces.
      const cached = Object.assign(
        new Error('/x did not answer the last 3 time(s) it was read; not trying again for 42s'),
        { tcTimedOut: true, tcCached: true }
      );
      const { scan } = await withScanner(
        () => Promise.reject(cached),
        () => projects.listAllProjects()
      );

      assert.equal(scan.complete, false);
      // The CODE is what separates this from a live timeout — a consumer that
      // wants to say "not being retried right now" reads it here, not from the
      // presence of a hint.
      assert.equal(scan.code, 'SCAN_CACHED',
        'ordering matters: a cached refusal carries tcTimedOut too, so a check that '
        + 'tested tcTimedOut first would report every backoff as a fresh timeout');
      assert.match(scan.hint, /Full Disk Access/,
        'the directory is still not answering, so the remedy still applies — '
        + '`lib/project-facts.js` gives the same answer for the same condition');
    });

    it('gives the scan a deadline SHORTER than the walk it asks for', async () => {
      // The two bounds are not redundant and their order is the whole point: the
      // child stops itself first and hands back what it found, leaving the
      // supervisor's kill as the backstop for a walk that never returns at all.
      // Equal values let the kill win the tie, which throws away a partial answer
      // and reports a responsive directory as unresponsive.
      let seen;
      await withScanner(
        (op, payload, opts) => { seen = { payload, opts }; return Promise.reject(timedOut()); },
        () => projects.listAllProjects()
      );
      assert.ok(seen, 'the fixture must actually reach the scanner');
      assert.ok(seen.payload.budgetMs < seen.opts.timeoutMs,
        `the walk budget (${seen.payload.budgetMs}ms) must be under the request deadline `
        + `(${seen.opts.timeoutMs}ms)`);
    });

    it('opts the POLLED route into the failure backoff', async () => {
      // This route is polled every ten seconds for as long as a dashboard tab is
      // open. Without opting in, an unreadable projects directory costs a killed
      // child on every tick forever — and a child blocked in the kernel may never
      // leave the process table. Drop the pathKey and that returns silently:
      // everything still works, it just costs a process every ten seconds.
      let seen;
      await withScanner(
        (op, payload, opts) => { seen = opts; return Promise.reject(timedOut()); },
        () => projects.listAllProjects()
      );
      assert.ok(seen, 'the fixture must actually reach the scanner');
      assert.equal(seen.pathKey, projects.resolveProjectsDir(store.config.load().projectsDir),
        'the backoff must be keyed on the directory actually read');
    });

    it('logs a remembered refusal quietly, so one bad directory is not a log flood', async () => {
      // Same condition, same degradation — but the scanner already warned when it
      // really failed, and warns again on each escalation. Repeating that per poll
      // would bury those lines behind six identical ones a minute.
      const logger = require('../lib/logger');
      const chunks = [];
      const prevLevel = logger.getLevel();
      logger.setLevel('warn');
      logger.setConsoleStream({ write: (c) => { chunks.push(String(c)); return true; } });
      try {
        const cached = Object.assign(new Error('remembered'),
          { tcTimedOut: true, tcCached: true });
        await withScanner(() => Promise.reject(cached), () => projects.listAllProjects());
        assert.equal(chunks.join(''), '', 'a remembered refusal must not warn again');

        // ...but a NEW failure still must, or a stuck directory goes unreported.
        await withScanner(() => Promise.reject(timedOut()), () => projects.listAllProjects());
        assert.match(chunks.join(''), /Full Disk Access/);
      } finally {
        logger.setConsoleStream(null);
        logger.setLevel(prevLevel);
      }
    });

    it('names Full Disk Access and the safe directories when the path never answered', () => {
      // This string is the entire operator-facing value of degrading instead of
      // hanging: without it the dashboard just shows fewer projects and nobody
      // learns why. Inline it had NO coverage — deleting it left every test
      // green — which is the failure this pins.
      const timedOut = Object.assign(new Error('timed out'), { tcTimedOut: true });
      const hint = projects._scanFailureHint(timedOut);
      assert.match(hint, /Full Disk Access/, 'must name the actual macOS remedy');
      assert.match(hint, /~\/Documents/, 'must name the protected directories to avoid');
      assert.match(hint, /did not respond/, 'must say what was observed, not just what to do');
    });

    it('says it without the acronym', () => {
      // The three assertions above all pass against the older wording too, which
      // said "a TCC-protected path": they pin the FACTS the message must carry,
      // and nothing pinned the register. This is the one message a stranded
      // non-expert reads, and it is the worst moment to meet a new term — the
      // other two surfaces naming this condition already say "protected folder"
      // and "a directory node cannot read". Without this line, reverting to the
      // acronym leaves every test green.
      const timedOut = Object.assign(new Error('timed out'), { tcTimedOut: true });
      assert.doesNotMatch(projects._scanFailureHint(timedOut), /TCC/,
        'operator-facing text must not carry the acronym; the comments may');
    });

    it('actually PUTS the hint in the log when a scan times out', () => {
      // _scanFailureHint is pinned above, but pinning a helper says nothing
      // about whether anyone calls it: delete `hint: _scanFailureHint(err)` from
      // the log payload and the helper's own tests stay green while the operator
      // sees nothing. This asserts the wiring, through the logger's real sink.
      const logger = require('../lib/logger');
      const chunks = [];
      const prevLevel = logger.getLevel();
      logger.setLevel('warn');
      logger.setConsoleStream({ write: (c) => { chunks.push(String(c)); return true; } });
      const real = dirScanner.request;
      dirScanner.request = () => Promise.reject(
        Object.assign(new Error('timed out'), { tcTimedOut: true })
      );
      return projects.listAllProjects().then(() => {
        const out = chunks.join('');
        assert.match(out, /Full Disk Access/,
          'the remedy must reach the log, not just exist in a helper');
      }).finally(() => {
        dirScanner.request = real;
        logger.setConsoleStream(null);
        logger.setLevel(prevLevel);
      });
    });

    it('adds no hint for an ordinary filesystem error', () => {
      // EACCES already explains itself. The hint exists for the failure that
      // looks like nothing at all, and attaching it everywhere would make the
      // one case it matters for invisible.
      assert.equal(projects._scanFailureHint(Object.assign(new Error('x'), { code: 'EACCES' })), undefined);
      assert.equal(projects._scanFailureHint(null), undefined);
    });

    it('is the scanner\'s remedy sentence, with the advice that fits a projects directory', () => {
      // The sentence and its gate have one owner; this caller supplies only its
      // advice. A projects directory is chosen, not moved.
      const timedOut = Object.assign(new Error('timed out'), { tcTimedOut: true });
      assert.equal(projects._scanFailureHint(timedOut),
        dirScanner.fullDiskAccessHint(timedOut, 'choose a projects directory'));
    });

    // `_withTimeout`'s own two unit tests (the deadline fires and carries
    // `tcTimedOut`; it resolves when the work wins) are gone with the helper.
    // #883 moved every operator-path read into the scanner child, leaving the
    // helper with no production caller, and keeping dead code alive to be a
    // fixture misrepresents the module. Both contracts are asserted against the
    // code that now owns them, in test/dir-scanner.test.js — and against a real
    // blocked syscall rather than a never-settling stub.

    it('still answers when the directory read fails outright', async () => {
      const { projects: list, scan } = await withScanner(
        () => Promise.reject(Object.assign(new Error('boom'), { code: 'EACCES' })),
        () => projects.listAllProjects()
      );
      assert.ok(Array.isArray(list));
      assert.equal(scan.complete, false);
      assert.equal(scan.code, 'SCAN_FAILED');
      assert.equal(scan.hint, null,
        'a failure that is not a path refusing to answer gets no permission remedy');
    });

    it('keeps the directories it found when the walk runs out of time', async () => {
      // Bringing the per-entry loop under the deadline introduced an
      // all-or-nothing failure the old shape did not have: throw mid-loop and
      // the caller degrades to the registered projects, discarding everything
      // already discovered. This route backs the dashboard, and per-entry cost
      // is dominated by a synchronous git.getInfo (several execSync
      // calls per directory, cached two minutes) — so a cold-cache load over a few
      // dozen unregistered folders would show NONE of them, with a log line as
      // the only trace. A discovery walk that ran out of budget still
      // discovered what it got to.
      //
      // The walk now truncates inside the scanner child, so THAT half is pinned
      // in test/dir-scanner-child.test.js. What remains this file's job — and it
      // is the half that regressed before — is that `listAllProjects` RENDERS a
      // truncated result instead of treating it as a failure. Mutation: make the
      // truncated branch degrade to the registered list and `found` goes to zero.
      const partial = [
        { id: null, name: 'walked-1', path: '/x/walked-1', registered: false, git: null },
        { id: null, name: 'walked-2', path: '/x/walked-2', registered: false, git: null }
      ];
      const { projects: all, scan } = await withScanner(
        () => Promise.resolve({ unregistered: partial, truncated: true }),
        () => projects.listAllProjects()
      );
      const found = all.filter(p => p.registered === false);
      assert.deepEqual(found.map(p => p.name).sort(), ['walked-1', 'walked-2'],
        'the directories walked before the deadline must survive, not be discarded');

      // A truncated walk is the OPPOSITE failure and must not be described as the
      // same one: the directory answered fine, there is just more of it than one
      // scan can check. THE MUTATION THIS CATCHES: routing truncation through
      // `_scanFailureHint`, which would tell an operator to grant Full Disk
      // Access for a folder that has no permission problem at all.
      assert.equal(scan.complete, false, 'short is not complete, even when nothing is broken');
      assert.equal(scan.code, 'SCAN_TRUNCATED');
      assert.equal(scan.hint, null, 'nothing to remedy — there is no fault here');
      assert.equal(scan.listed, 2, 'and it says how much it did get through');
    });

    it('says the list is SHORT rather than letting a truncated walk look complete', async () => {
      // A silently-short list reads as "those directories are not there". The
      // log line is the only place that distinction exists, so it is wiring
      // worth pinning: delete the `truncated` branch and this goes red while
      // the test above still passes.
      const logger = require('../lib/logger');
      const chunks = [];
      const prevLevel = logger.getLevel();
      logger.setLevel('warn');
      logger.setConsoleStream({ write: (c) => { chunks.push(String(c)); return true; } });
      try {
        await withScanner(
          () => Promise.resolve({ unregistered: [], truncated: true }),
          () => projects.listAllProjects()
        );
        assert.match(chunks.join(''), /SHORT, not empty/);
      } finally {
        logger.setConsoleStream(null);
        logger.setLevel(prevLevel);
      }
    });

    it('reports an unregistered directory\'s TangleClaw config, end to end', async () => {
      // Pins the ANSWER, because the answer is what two successive rewrites of
      // the mechanism underneath it must not change: this field was a synchronous
      // `fs.existsSync`, then an awaited `fsp.access`, and is now an `access` in
      // the scanner child, and nothing else asserts it for this function.
      //
      // Deliberately end-to-end against real directories through the real
      // scanner — no stub anywhere — so it also proves the walk's result actually
      // survives the process hop with this field intact.
      fs.mkdirSync(path.join(projectsDir, 'has-tc-config', '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(projectsDir, 'has-tc-config', '.tangleclaw', 'project.json'), '{}');
      fs.mkdirSync(path.join(projectsDir, 'no-tc-config'), { recursive: true });

      const all = (await projects.listAllProjects()).projects;
      const withConfig = all.find(p => p.name === 'has-tc-config');
      const without = all.find(p => p.name === 'no-tc-config');
      assert.ok(withConfig && without, 'both unregistered directories must be listed');
      assert.equal(withConfig.hasTangleclawConfig, true);
      assert.equal(without.hasTangleclawConfig, false);
    });
  });


  // The same wedge, the OTHER call site. The projects list was fixed; the
  // first-run wizard's directory scan kept reading the operator's directory
  // synchronously, so a fresh macOS install on the pre-filled default
  // (~/Documents/Projects) still lost the whole server at wizard step 2 —
  // before the operator had any working install to go back to. Reproduced on a
  // clean macOS guest: an ordinary directory scanned 200 and left the server
  // healthy; ~/Documents/Projects never answered and the process needed a
  // launchctl kickstart.
  // The shipped default is the value the wizard pre-fills, and a stock macOS
  // install does not have it; nothing in TangleClaw created it either.
  // So the first action of a brand-new install answered "Directory does not
  // exist" and offered nothing to do about it.
  describe('createProjectsDir — the offer that ends the dead end', () => {
    let home;
    let savedHome;

    beforeEach(() => {
      savedHome = process.env.HOME;
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-home-'));
      process.env.HOME = home;
    });

    afterEach(() => {
      process.env.HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    });

    it('creates the folder the operator was pointed at', async () => {
      const target = path.join(home, 'Projects');
      const result = await projects.createProjectsDir(target);
      assert.equal(result.ok, true);
      assert.equal(result.created, true);
      assert.ok(fs.statSync(target).isDirectory());
    });

    it('expands ~ the same way the scan does', async () => {
      // The wizard sends back exactly what it displayed, and what it displays is
      // `~/Documents/Projects`. Handled anywhere but here and the button would
      // create a folder literally named "~".
      fs.mkdirSync(path.join(home, 'Documents'));
      const result = await projects.createProjectsDir('~/Documents/Projects');
      assert.equal(result.ok, true);
      assert.ok(fs.statSync(path.join(home, 'Documents', 'Projects')).isDirectory());
      assert.equal(fs.existsSync(path.join(process.cwd(), '~')), false,
        'a literal ~ directory must never appear');
    });

    it('creates the shipped default, ~/Projects, from its ~ form (#880)', async () => {
      // The default the wizard pre-fills on a stock Mac, which does not have
      // it: the Create-it offer is the whole first-run path for it.
      const { DEFAULT_CONFIG } = require('../lib/store');
      const result = await projects.createProjectsDir(DEFAULT_CONFIG.projectsDir);
      assert.equal(result.ok, true);
      assert.equal(result.created, true);
      assert.ok(fs.statSync(path.join(home, 'Projects')).isDirectory());
    });

    it('is happy when it is already there', async () => {
      // Two clicks, or a folder made in Finder while this screen was open.
      const target = path.join(home, 'Projects');
      fs.mkdirSync(target);
      const result = await projects.createProjectsDir(target);
      assert.equal(result.ok, true);
      assert.equal(result.created, false, 'it reports that it made nothing');
    });

    it('refuses to create anything outside the home directory', async () => {
      // This route runs during first-run setup, BEFORE any credential exists,
      // so it cannot be protected by one — the constraint is the boundary. It
      // must never become a general-purpose mkdir.
      const result = await projects.createProjectsDir('/tmp/tc-should-never-exist');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'BAD_REQUEST');
      assert.equal(fs.existsSync('/tmp/tc-should-never-exist'), false);
    });

    it('refuses a traversal that climbs back out of home', async () => {
      // `path.resolve` collapses `..` before the check, so this is normalised
      // away rather than pattern-matched — which is why a path that LOOKS like
      // it is under home cannot smuggle its way out.
      const result = await projects.createProjectsDir(path.join(home, '..', '..', 'tc-escape'));
      assert.equal(result.ok, false);
      assert.equal(result.code, 'BAD_REQUEST');
      assert.match(result.error, /home directory/);
    });

    it('refuses to create the home directory itself', async () => {
      const result = await projects.createProjectsDir(home);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'BAD_REQUEST');
    });

    it('creates one level, not a tree nobody asked for', async () => {
      // "You pointed at ~/Documents/Projects and it wasn't there" is one level.
      // Five is building something at a path nobody checked.
      const result = await projects.createProjectsDir(path.join(home, 'a', 'b', 'c'));
      assert.equal(result.ok, false);
      assert.equal(result.code, 'BAD_REQUEST');
      assert.match(result.error, /folder above it/);
      assert.equal(fs.existsSync(path.join(home, 'a')), false);
    });

    it('reports an interrupted create as interrupted, never as a bad directory', async () => {
      // The SECOND of the two doors this fix opened, and it shipped without this
      // test while the scan side had one. Collateral means a concurrent request
      // in the same scanner stopped responding and the process had to be killed —
      // this create never ran, so it says nothing about the folder. Handing the
      // operator the Full Disk Access hint for a path that was never touched is
      // the misdiagnosis #883 exists to remove. Delete the tcAborted branch in
      // createProjectsDir and this goes red; without it, the suite stayed green.
      const dirScanner = require('../lib/dir-scanner');
      const real = dirScanner.interactiveRequest;
      dirScanner.interactiveRequest = () => Promise.reject(Object.assign(
        new Error('directory scan abandoned: the scanner process was killed'),
        { tcAborted: true }
      ));
      try {
        const result = await projects.createProjectsDir(path.join(home, 'Projects'));
        assert.equal(result.ok, false);
        assert.equal(result.code, 'CREATE_INTERRUPTED', 'its own code, not CREATE_FAILED');
        assert.doesNotMatch(result.error, /Full Disk Access/,
          'a folder that was never touched must not be blamed');
        assert.match(result.error, /Nothing was created/,
          'and the operator must be told the retry is safe');
        assert.match(result.error, /try again/);
      } finally {
        dirScanner.interactiveRequest = real;
      }
    });

    it('runs on the scanner the background poll cannot kill underneath it', async () => {
      // Same separation the scan route has. The background entry point rejects
      // and counts its callers; the interactive one answers at once and counts
      // its own. If create still used the poll, the first count would move and
      // the create would fail.
      //
      // Both are stubs, so nothing here spawns a child or touches the disk. A
      // real create races the 5 s deadline on a loaded host, and a red then
      // says "the host was busy", not "the routes crossed".
      const dirScanner = require('../lib/dir-scanner');
      const target = path.join(home, 'Projects');
      const realBackground = dirScanner.request;
      const realInteractive = dirScanner.interactiveRequest;
      const backgroundCalls = [];
      const interactiveCalls = [];
      dirScanner.request = (...args) => {
        backgroundCalls.push(args);
        return Promise.reject(new Error('the poll must not be consulted here'));
      };
      dirScanner.interactiveRequest = (...args) => {
        interactiveCalls.push(args);
        return Promise.resolve({ status: 'created' });
      };
      try {
        const result = await projects.createProjectsDir(target);
        assert.equal(result.ok, true, 'create must be independent of the polled route');
        assert.equal(result.created, true, 'the answer must be the one the interactive scanner gave');
        assert.equal(backgroundCalls.length, 0, 'the polled entry point must never be reached');
        assert.equal(interactiveCalls.length, 1, 'exactly one interactive create');
        assert.equal(interactiveCalls[0][0], 'createDir');
        assert.equal(fs.existsSync(target), false, 'no child ran, so nothing was made');
      } finally {
        dirScanner.request = realBackground;
        dirScanner.interactiveRequest = realInteractive;
      }
    });
  });


  describe('scanDirectoryForProjects — the wizard scan must answer, not hang', () => {
    const dirScanner = require('../lib/dir-scanner');

    /**
     * Run `fn` with the scanner replaced, then restore it.
     *
     * Same seam, and same reason, as the `listAllProjects` block above: since
     * #883 the read happens in a child process, so a `fsp` stub in this one
     * cannot reach it. These tests pin how the WIZARD reports a scan that did
     * not come back; that the scanner really kills a hung child is asserted
     * against a genuinely blocked syscall in test/dir-scanner.test.js.
     *
     * @param {Function} fakeRequest - Stand-in for dirScanner.interactiveRequest.
     * @param {Function} fn - Test body.
     * @returns {Promise<any>}
     */
    async function withScanner(fakeRequest, fn) {
      // `interactiveRequest`, not `request`: this route runs on the scanner
      // reserved for work an operator pressed a button for, so that a hung
      // background poll cannot kill the child out from under it.
      const real = dirScanner.interactiveRequest;
      dirScanner.interactiveRequest = fakeRequest;
      try {
        return await fn();
      } finally {
        dirScanner.interactiveRequest = real;
      }
    }

    it('reports the failure instead of pretending the directory was empty', async () => {
      // The dangerous wrong answer here is not an error, it is `ok: true` with
      // an empty list — the operator ticks nothing, imports nothing, and
      // concludes they have no projects.
      const result = await withScanner(
        () => Promise.reject(Object.assign(new Error('timed out after 5000ms'),
          { tcTimedOut: true })),
        () => projects.scanDirectoryForProjects(projectsDir)
      );
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SCAN_FAILED');
    });

    it('names Full Disk Access in the error the operator will read', async () => {
      // The wizard renders this string verbatim. Without the remedy in it, the
      // operator sees a directory they can open in Finder being refused for no
      // stated reason — the state this whole change exists to prevent.
      const result = await withScanner(
        () => Promise.reject(Object.assign(new Error('timed out after 5000ms'),
          { tcTimedOut: true })),
        () => projects.scanDirectoryForProjects(projectsDir)
      );
      assert.equal(result.code, 'SCAN_FAILED');
      assert.match(result.error, /Full Disk Access/);
      assert.match(result.error, /~\/Documents/);
    });

    it('words a TRUNCATED walk differently, and does not blame Full Disk Access', async () => {
      // A walk that ran out of budget is the one failure a perfectly healthy
      // machine produces — a very large directory, a slow disk. Offering Full
      // Disk Access as the remedy sends the operator to change a setting that
      // was never the problem. The flag has to survive the process hop for this
      // sentence to be reachable at all.
      const result = await withScanner(
        () => Promise.reject(Object.assign(
          new Error('checked 12 of 200 subdirectories in 4750ms and gave up'),
          { tcTruncated: true }
        )),
        () => projects.scanDirectoryForProjects(projectsDir)
      );
      assert.equal(result.code, 'SCAN_FAILED');
      assert.match(result.error, /checked 12 of 200 subdirectories/,
        'must say how far it got, so the operator can tell slow from blocked');
      assert.doesNotMatch(result.error, /Full Disk Access — grant it/,
        'a slow directory must not be diagnosed as a protected one');
    });

    it('gives the scan a deadline SHORTER than the walk it asks for', async () => {
      let seen;
      await withScanner(
        (op, payload, opts) => { seen = { payload, opts }; return Promise.resolve({ projects: [] }); },
        () => projects.scanDirectoryForProjects(projectsDir)
      );
      assert.ok(seen, 'the fixture must actually reach the scanner');
      assert.ok(seen.payload.budgetMs < seen.opts.timeoutMs,
        'the child must give up before the supervisor kills it, so a slow walk can report');
    });

    it('uses a scanner the background poll cannot kill underneath it', async () => {
      // One shared child made every caller collateral for every other: a hung
      // ten-second poll of the projects directory times out, the supervisor kills
      // the child to reclaim its thread, and an operator's scan of a completely
      // HEALTHY folder dies alongside it. The background entry point rejects and
      // counts its callers; the interactive one answers at once and counts its
      // own. If this route still used the poll, the first count would move and the
      // scan would fail.
      //
      // Both are stubs, so nothing here spawns a child or walks a directory. A
      // real scan races the 5 s scan deadline on a loaded host, and a red then
      // says "the host was busy", not "the routes crossed".
      const realBackground = dirScanner.request;
      const realInteractive = dirScanner.interactiveRequest;
      const backgroundCalls = [];
      const interactiveCalls = [];
      dirScanner.request = (...args) => {
        backgroundCalls.push(args);
        return Promise.reject(new Error('the poll must not be consulted here'));
      };
      dirScanner.interactiveRequest = (...args) => {
        interactiveCalls.push(args);
        return Promise.resolve({ projects: [{ name: 'alpha', path: path.join(projectsDir, 'alpha') }] });
      };
      try {
        const result = await projects.scanDirectoryForProjects(projectsDir);
        assert.equal(result.ok, true, 'the wizard scan must be independent of the polled route');
        assert.deepEqual(result.projects.map((p) => p.name), ['alpha'],
          'the answer must be the one the interactive scanner gave');
        assert.equal(backgroundCalls.length, 0, 'the polled entry point must never be reached');
        assert.equal(interactiveCalls.length, 1, 'exactly one interactive scan');
        assert.equal(interactiveCalls[0][0], 'scanEntries');
      } finally {
        dirScanner.request = realBackground;
        dirScanner.interactiveRequest = realInteractive;
      }
    });

    it('reports an interrupted scan as interrupted, never as a bad directory', async () => {
      // Collateral says NOTHING about the folder the operator chose. Reporting it
      // through the Full Disk Access hint would tell someone to change a system
      // permission because an unrelated directory hung — the misdiagnosis this
      // whole issue exists to remove, arriving by another door.
      const result = await withScanner(
        () => Promise.reject(Object.assign(
          new Error('directory scan abandoned: the scanner process was killed'),
          { tcAborted: true }
        )),
        () => projects.scanDirectoryForProjects(projectsDir)
      );
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SCAN_INTERRUPTED', 'its own code, not SCAN_FAILED');
      assert.doesNotMatch(result.error, /Full Disk Access/,
        'a folder that was never read must not be blamed');
      assert.match(result.error, /try again/, 'and the operator must be told what to do');
    });

    it('does NOT opt an operator-pressed button into the failure backoff', async () => {
      // The polled route opts in; this one must not. Someone who has just granted
      // Full Disk Access and pressed Scan again is entitled to a real answer — a
      // remembered refusal would tell them their fix did not work, which is a
      // worse version of the misdiagnosis this whole issue is about. The cost of
      // leaving it out is bounded by how fast a person can click.
      let seen;
      await withScanner(
        (op, payload, opts) => { seen = opts; return Promise.resolve({ projects: [] }); },
        () => projects.scanDirectoryForProjects(projectsDir)
      );
      assert.ok(seen, 'the fixture must actually reach the scanner');
      assert.equal(seen.pathKey, undefined);
    });

    it('reports a missing directory under its OWN code, not a generic bad request', async () => {
      // The browser offers to CREATE this one, and it used to decide which
      // failure it was by regex-matching the message — so rewording a sentence
      // silently removed the button. The condition travels as a value now.
      const result = await projects.scanDirectoryForProjects(path.join(tmpDir, 'no-such-dir'));
      assert.equal(result.ok, false);
      assert.equal(result.code, 'DIR_MISSING');
      assert.match(result.error, /does not exist/);
    });

    it('reports a file path as a bad request', async () => {
      const filePath = path.join(tmpDir, 'not-a-dir.txt');
      fs.writeFileSync(filePath, 'x');
      const result = await projects.scanDirectoryForProjects(filePath);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'BAD_REQUEST');
      assert.match(result.error, /not a directory/);
    });

    it('classifies real directories end to end, through the real scanner', async () => {
      // The classification RULES are pinned in test/dir-scanner-child.test.js,
      // where `fs` can be stubbed. This is the same question asked with no stub
      // anywhere — real directories, real child process — so the two together
      // catch both a wrong rule and a correct rule whose answer does not survive
      // the hop. Deliberate duplication at two levels, not an oversight.
      const scanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scan-'));
      fs.mkdirSync(path.join(scanRoot, 'with-marker'));
      fs.writeFileSync(path.join(scanRoot, 'with-marker', 'go.mod'), 'module example.com/x\n');
      fs.mkdirSync(path.join(scanRoot, 'bare'));
      fs.mkdirSync(path.join(scanRoot, '.hidden'));
      fs.writeFileSync(path.join(scanRoot, 'loose-file.txt'), 'x');
      try {
        const result = await projects.scanDirectoryForProjects(scanRoot);
        assert.equal(result.ok, true);
        const names = result.projects.map(p => p.name).sort();
        assert.deepEqual(names, ['bare', 'with-marker'],
          'hidden directories and loose files are not candidate projects');
        assert.equal(result.projects.find(p => p.name === 'with-marker').detected, true);
        assert.equal(result.projects.find(p => p.name === 'bare').detected, false);
      } finally {
        fs.rmSync(scanRoot, { recursive: true, force: true });
      }
    });
  });


  describe('listAllProjects', () => {
    // Architect Ruling A506-W3C-SCOPE-R2 (#2948): these tests use the REAL,
    // unstubbed scanner throughout, so the identity-keying that lets a
    // STUBBED dirScanner.request always bypass a stale cache entry (see the
    // `#859` describe block above) does not apply here — the reference never
    // changes. An explicit reset is what makes each test's own filesystem
    // change (creating `unregistered-proj` here, for instance) visible on its
    // very next scan instead of being served a scan cached before it existed.
    beforeEach(() => {
      projects._resetFactsCache();
    });

    it('includes both registered and unregistered projects', async () => {
      // Create an unregistered directory
      fs.mkdirSync(path.join(projectsDir, 'unregistered-proj'), { recursive: true });

      const all = (await projects.listAllProjects()).projects;
      const registered = all.filter(p => p.registered === true);
      const unregistered = all.filter(p => p.registered === false);

      assert.ok(registered.length > 0, 'Should have registered projects');
      assert.ok(unregistered.some(p => p.name === 'unregistered-proj'), 'Should include unregistered dir');
    });

    it('unregistered projects have expected shape', async () => {
      const all = (await projects.listAllProjects()).projects;
      const unreg = all.find(p => p.name === 'unregistered-proj');
      assert.ok(unreg);
      assert.equal(unreg.registered, false);
      assert.equal(unreg.engine, null);
      assert.equal(unreg.session, null);
      assert.deepEqual(unreg.tags, []);
      assert.ok('path' in unreg);
    });

    it('results are sorted by name', async () => {
      const all = (await projects.listAllProjects()).projects;
      for (let i = 1; i < all.length; i++) {
        assert.ok(all[i - 1].name.toLowerCase() <= all[i].name.toLowerCase(),
          `${all[i - 1].name} should be before ${all[i].name}`);
      }
    });

    it('does not include hidden directories', async () => {
      const all = (await projects.listAllProjects()).projects;
      assert.ok(!all.some(p => p.name.startsWith('.')));
    });
  });


  // ── #3515: GET /api/projects snapshot layer ──
  describe('listAllProjects snapshot layer (#3515)', () => {
    const { mock } = require('node:test');
    const dirScanner = require('../lib/dir-scanner');

    beforeEach(() => {
      projects._resetFactsCache();
    });

    afterEach(() => {
      mock.restoreAll();
    });

    /**
     * Pin Date.now to a controllable clock for the duration of a test.
     * @param {number} start
     * @returns {{advance: function(number): void}}
     */
    function fakeClock(start) {
      let now = start;
      mock.method(Date, 'now', () => now);
      return { advance(ms) { now += ms; } };
    }

    it('serves the same snapshot to a second caller inside the fresh window, with no rebuild at all', async () => {
      // One tmux session-name snapshot is taken per list build: counting it counts builds.
      const real = tmux.createSessionNameSnapshot;
      let builds = 0;
      mock.method(tmux, 'createSessionNameSnapshot', (...args) => { builds++; return real(...args); });
      const a = await projects.listAllProjects();
      const b = await projects.listAllProjects();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(a, b, 'the second call must be the first call\'s snapshot');
      assert.equal(builds, 1, 'inside the fresh window there is no background refresh either');
    });

    it('N concurrent cold callers share ONE build', async () => {
      const results = await Promise.all(Array.from({ length: 10 }, () => projects.listAllProjects()));
      for (const r of results) assert.equal(r, results[0]);
    });

    it('keys by every option: the registered and archived lists never share an entry', async () => {
      const name = `snap-archived-${Date.now()}`;
      const dir = path.join(projectsDir, name);
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name, path: dir, engine: 'claude' });
      store.projects.archive(store.projects.getByName(name).id);
      projects._resetFactsCache();
      const registered = await projects.listAllProjects();
      const archived = await projects.listAllProjects({ archived: true });
      assert.notEqual(registered, archived);
      assert.equal(registered.projects.some((p) => p.name === name), false, 'an archived project is not in the registered list');
      assert.equal(archived.projects.some((p) => p.name === name), true);
      assert.equal(await projects.listAllProjects(), registered, 'each key keeps its own snapshot');
      assert.equal(await projects.listAllProjects({ archived: true }), archived);
      assert.notEqual(await projects.listAllProjects({ tag: 'x' }), registered, 'a tag filter is its own key');
    });

    it('a project-row change from ANY route (here: the store directly) forces a rebuild', async () => {
      const before = await projects.listAllProjects();
      const name = `snap-row-${Date.now()}`;
      const dir = path.join(projectsDir, name);
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name, path: dir, engine: 'claude' });
      const after = await projects.listAllProjects();
      assert.notEqual(after, before);
      assert.ok(after.projects.some((p) => p.name === name && p.registered === true), 'the new row is in the very next list');
    });

    it('an exported mutator invalidates on completion even when no project row changes', async () => {
      const before = await projects.listAllProjects();
      await projects.repairOrphanHooksAsync();
      assert.notEqual(await projects.listAllProjects(), before);
    });

    it('a save through updateProject (e.g. #3436\'s Aider block) rebuilds the list: it never answers from a pre-save snapshot', async () => {
      const name = `snap-aider-${Date.now()}`;
      const created = projects.createProject({ name });
      assert.ok(created.project, JSON.stringify(created.errors));
      const before = await projects.listAllProjects();
      const result = await projects.updateProject(name, { rules: { extensions: { aider: {
        apiBase: 'http://monad:11434', model: 'ollama_chat/deepseek-r1:32b'
      } } } });
      assert.ok(result && !(result.errors && result.errors.length), JSON.stringify(result && result.errors));
      const after = await projects.listAllProjects();
      assert.notEqual(after, before, 'the save invalidated the snapshot, so this is a fresh build');
      // The snapshot adds no staleness of its own: the list agrees with the
      // layer beneath it. (That layer's per-project facts cache, which holds a
      // project's config for FACTS_CACHE_TTL_MS, is unchanged by #3515 and
      // behaves the same on main.)
      const beneath = (await projects.listProjects()).find((p) => p.name === name);
      assert.deepEqual(after.projects.find((p) => p.name === name).aiderSettings, beneath.aiderSettings);
    });

    it('a build started BEFORE an invalidation never caches its pre-change answer (generation guard)', async () => {
      const inFlight = projects.listAllProjects();
      projects.invalidateProjectListSnapshots();
      const stale = await inFlight;
      const next = await projects.listAllProjects();
      assert.notEqual(next, stale, 'the pre-invalidation build answered its own caller but was not cached');
    });

    it('inside the stale window: serves the snapshot immediately and refreshes once in the background', async () => {
      const clock = fakeClock(1e12);
      const first = await projects.listAllProjects();
      clock.advance(projects.LIST_SNAPSHOT_FRESH_MS + 1);
      const served = await projects.listAllProjects();
      assert.equal(served, first, 'a stale-but-bounded snapshot is served as-is');
      // Let the background refresh land, then the next call sees it.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const refreshed = await projects.listAllProjects();
      assert.notEqual(refreshed, first, 'the background refresh replaced the snapshot');
    });

    it('past the stale bound: the caller awaits a fresh build instead of old data', async () => {
      const clock = fakeClock(2e12);
      const first = await projects.listAllProjects();
      clock.advance(projects.LIST_SNAPSHOT_MAX_STALE_MS + 1);
      assert.notEqual(await projects.listAllProjects(), first);
    });

    it('a failing background refresh keeps the snapshot and raises no unhandled rejection', async () => {
      const clock = fakeClock(3e12);
      const first = await projects.listAllProjects();
      const unhandled = [];
      const onUnhandled = (reason) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        mock.method(tmux, 'createSessionNameSnapshot', () => { throw new Error('refresh boom'); });
        clock.advance(projects.LIST_SNAPSHOT_FRESH_MS + 1);
        assert.equal(await projects.listAllProjects(), first, 'served immediately despite the refresh about to fail');
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(unhandled, [], 'the background refresh failure is handled');
        assert.equal(await projects.listAllProjects(), first, 'the snapshot stays in place after a failed refresh');
      } finally {
        process.removeListener('unhandledRejection', onUnhandled);
      }
    });

    it('a degraded scan is never cached: the next call asks again', async () => {
      const real = dirScanner.request;
      dirScanner.request = () => Promise.reject(Object.assign(new Error('timed out'), { tcTimedOut: true }));
      try {
        const a = await projects.listAllProjects();
        assert.equal(a.scan.complete, false);
        const b = await projects.listAllProjects();
        assert.notEqual(b, a, 'a failure is not remembered as an answer');
      } finally {
        dirScanner.request = real;
      }
    });

    it('a different scanner is a miss, matching the walk cache\'s own rule', async () => {
      const a = await projects.listAllProjects();
      const real = dirScanner.request;
      dirScanner.request = (...args) => real(...args);
      try {
        assert.notEqual(await projects.listAllProjects(), a);
      } finally {
        dirScanner.request = real;
      }
    });

    it('the build yields the main thread between enrichment chunks', async () => {
      const base = `snap-yield-${Date.now()}`;
      for (let i = 0; i < projects.LIST_ENRICH_CHUNK + 2; i++) {
        const dir = path.join(projectsDir, `${base}-${i}`);
        fs.mkdirSync(dir, { recursive: true });
        store.projects.create({ name: `${base}-${i}`, path: dir, engine: 'claude' });
      }
      projects._resetFactsCache();
      await projects.listAllProjects(); // warm the per-project facts so the build is pure enrichment
      projects.invalidateProjectListSnapshots();
      let ranBetweenChunks = false;
      const build = projects.listAllProjects().then(() => ranBetweenChunks);
      setImmediate(() => { ranBetweenChunks = true; });
      assert.equal(await build, true, 'a setImmediate queued after the build started ran before it finished');
    });
  });
});
