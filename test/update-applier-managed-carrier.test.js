'use strict';

/*
 * #1241 — a regenerated `CLAUDE.md` must not strand the self-updater, and must
 * not cost the operator an uncommitted hand edit either.
 *
 * TangleClaw manages its own clone, so `writeEngineConfig` splices its
 * BEGIN/END:tangleclaw region into `CLAUDE.md` on every launch. Since #833 that
 * file is tracked, so any release that changes generated guide text dirties it.
 * Before this, it landed in `realWork` and `/api/update/apply` returned a hard
 * 409 with no discard offer — the operator stuck on the current version.
 *
 * The ratified rule it collided with is NOT relaxed here. `test/update-applier.test.js`
 * pins it: "a modified CLAUDE.md is not provably TC's even when TC once
 * generated it — a later hand edit must never be discarded". That still holds,
 * because the question changed from *which path is it* to *where is the delta*:
 * a carrier is discardable only when the working copy matches HEAD everywhere
 * OUTSIDE the markers. Content outside is a hand edit, and a hand edit is still
 * real work.
 *
 * The asymmetry that drives every fail-closed branch below: a wrong `false`
 * costs the operator the old refusal; a wrong `true` costs them their work.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const applier = require('../lib/update-applier');
const engines = require('../lib/engines');
const { guardLiveBackups } = require('./helpers/live-backups-guard');

// #4245: from here on, a write into the real backups folder fails this file.
const live = guardLiveBackups(applier);

const M = engines._managedBlockMarkers('markdown');

/** A carrier file: hand-maintained text, TC's block, then a tail. */
const file = (head, block, tail) => `${head}\n${M.begin}\n${block}\n${M.end}\n${tail}\n`;

/**
 * Drive `_managedRegionOnlyDiff` with stubbed HEAD and working-tree content.
 *
 * @param {string|Error} head - Committed content, or an error to throw.
 * @param {string|Error} work - Working content, or an error to throw.
 * @returns {boolean}
 */
function containment(head, work) {
  const realGit = applier._internal.git;
  const realRead = applier._internal.readFile;
  applier._internal.git = () => { if (head instanceof Error) throw head; return head; };
  applier._internal.readFile = () => { if (work instanceof Error) throw work; return work; };
  try {
    return applier._managedRegionOnlyDiff('CLAUDE.md');
  } finally {
    applier._internal.git = realGit;
    applier._internal.readFile = realRead;
  }
}

describe('managed-block containment (#1241)', () => {
  it('is true when only the managed region changed', () => {
    assert.equal(
      containment(file('# Doc', 'old generated body', 'tail'),
        file('# Doc', 'NEW generated body', 'tail')),
      true);
  });

  it('is FALSE when anything above the block changed — the ratified rule', () => {
    // The case the whole decision exists to protect: an uncommitted hand edit
    // outside TC's region must keep the file classified as real work.
    assert.equal(
      containment(file('# Doc', 'body', 'tail'),
        file('# Doc\n\nmy uncommitted note', 'body', 'tail')),
      false);
  });

  it('is FALSE when anything below the block changed', () => {
    assert.equal(
      containment(file('# Doc', 'body', 'tail'),
        file('# Doc', 'body', 'tail plus my edit')),
      false);
  });

  it('is FALSE for a whitespace-only edit outside the block', () => {
    // Trailing whitespace outside the markers is still the operator's change.
    // `_git` trims, which would erase exactly this difference — the helper
    // reads untrimmed for that reason.
    assert.equal(
      containment(file('# Doc', 'body', 'tail'), `${file('# Doc', 'body', 'tail')}   \n`),
      false);
  });

  it('fails closed when the markers are missing on either side', () => {
    const plain = '# Doc\nno markers here\n';
    assert.equal(containment(plain, file('# Doc', 'b', 't')), false);
    assert.equal(containment(file('# Doc', 'b', 't'), plain), false);
  });

  it('fails closed on duplicated markers', () => {
    // The state that makes TC refuse to splice at all; nothing here can be
    // reasoned about, so it must not be discarded.
    const doubled = `${M.begin}\nx\n${M.end}\n${M.begin}\ny\n${M.end}\n`;
    assert.equal(containment(doubled, doubled), false);
  });

  it('fails closed when the end marker precedes the begin marker', () => {
    // Claimed in the JSDoc and the CHANGELOG; asserted here so the claim is
    // not the only thing holding it. Counts are 1/1, so only the ordering
    // check rejects this.
    const inverted = `head\n${M.end}\nbody\n${M.begin}\ntail\n`;
    assert.equal(containment(inverted, inverted), false);
    assert.equal(applier._outsideManagedBlock(inverted, M), null);
  });

  it('fails closed when the file is absent from HEAD or unreadable', () => {
    assert.equal(containment(new Error('fatal: path does not exist'), file('a', 'b', 'c')), false);
    assert.equal(containment(file('a', 'b', 'c'), new Error('ENOENT')), false);
  });
});

describe('_classifyDirty routes carriers on containment, not on path (#1241)', () => {
  const dirty = ' M CLAUDE.md\n';

  it('keeps the pre-#1241 refusal when no containment test is supplied', () => {
    // The default. A caller that cannot answer the question gets the old
    // behavior rather than a guess — which is why the existing ratified-rule
    // test in test/update-applier.test.js still passes unchanged.
    const d = applier._classifyDirty(dirty);
    assert.deepEqual(d.discardable, []);
    assert.deepEqual(d.realWork, ['CLAUDE.md']);
  });

  it('discards a carrier whose delta is confined to the block', () => {
    const d = applier._classifyDirty(dirty, () => true);
    assert.deepEqual(d.discardable, [{ path: 'CLAUDE.md', tracked: true }]);
    assert.deepEqual(d.realWork, []);
  });

  it('keeps a carrier with edits outside the block as real work', () => {
    const d = applier._classifyDirty(dirty, () => false);
    assert.deepEqual(d.discardable, []);
    assert.deepEqual(d.realWork, ['CLAUDE.md']);
  });

  it('treats only an exact `true` as containment', () => {
    // A predicate that returns something truthy-but-not-true must not
    // authorize a discard, mirroring the strict-boolean discard opt-in.
    for (const v of ['yes', 1, {}]) {
      assert.deepEqual(applier._classifyDirty(dirty, () => v).realWork, ['CLAUDE.md'],
        `a ${typeof v} return must not authorize a discard`);
    }
  });

  it('never treats an UNTRACKED carrier as discardable', () => {
    // `git checkout --` has nothing to restore an untracked file from, and TC
    // has written no block into it. The containment test is not even consulted.
    let asked = false;
    const d = applier._classifyDirty('?? CLAUDE.md\n', () => { asked = true; return true; });
    assert.deepEqual(d.realWork, ['CLAUDE.md']);
    assert.equal(asked, false, 'an untracked carrier must not be probed');
  });

  it('consults the proof only for the two proven files; every other path is real work', () => {
    // #1537 retired the `.tangleclaw/` prefix: a `true` from the caller cannot
    // make a path discardable that no proof covers.
    const asked = [];
    const d = applier._classifyDirty(
      ' M .tangleclaw/x\n M .claude/settings.json\n M .claude/settings.local.json\n M lib/a.js\n',
      (p) => { asked.push(p); return true; });
    assert.deepEqual(d.discardable.map((e) => e.path), ['.claude/settings.json']);
    assert.deepEqual(d.realWork, ['.tangleclaw/x', '.claude/settings.local.json', 'lib/a.js']);
    assert.deepEqual(asked, ['.claude/settings.json']);
  });

  it('never treats a STAGED carrier as discardable, even when the proof returns true (#1246)', () => {
    // Index status 'M' (staged), worktree status ' ' (clean on top of the
    // index): the proof is never even consulted, mirroring the untracked
    // case above — a staged edit is the caller's authored work by
    // construction, whatever `_managedRegionOnlyDiff` would say about the
    // worktree-vs-HEAD delta it never looks at the index for.
    let asked = false;
    const d = applier._classifyDirty('M  CLAUDE.md\n', () => { asked = true; return true; });
    assert.deepEqual(d.realWork, ['CLAUDE.md']);
    assert.equal(asked, false, 'a staged carrier must not be probed');
  });

  it('treats a carrier staged AND further modified in the worktree as real work too (#1246)', () => {
    const d = applier._classifyDirty('MM CLAUDE.md\n', () => true);
    assert.deepEqual(d.discardable, []);
    assert.deepEqual(d.realWork, ['CLAUDE.md']);
  });
});

describe('the self-update path does not drag in the engine layer', () => {
  it('loads without pulling lib/engines.js or lib/store.js into require.cache', () => {
    // This module is what repairs a broken install, so an import failure in the
    // engine layer must not take it down with it — which is why the `engines`
    // require lives inside `_managedRegionOnlyDiff` rather than at the top of
    // the file, where this repo's style would otherwise put it.
    //
    // THE MUTATION THIS CATCHES: hoisting that require back to module scope.
    // It is a one-line wiring decision that changes no behaviour any other test
    // can observe — the same shape as the applyUpdate seam, one commit later.
    //
    // Asserted in a FRESH process: this one has loaded `engines` already via
    // other suites, so an in-process check would pass while the defect is live.
    const probe = 'require("./lib/update-applier");'
      + 'process.stdout.write(String(Object.keys(require.cache).some('
      + 'k => k.endsWith("/lib/engines.js") || k.endsWith("/lib/store.js"))))';
    const loaded = execFileSync(process.execPath, ['-e', probe], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8'
    });
    assert.equal(loaded, 'false',
      'update-applier must load without the engine layer or the database');
  });

  it('still answers containment, so the lazy require actually resolves', () => {
    // The isolation above is trivially satisfiable by breaking the require.
    // This proves the deferred import works when it is finally reached.
    assert.equal(
      containment(file('# Doc', 'old', 'tail'), file('# Doc', 'new', 'tail')), true);
  });
});

describe('the carrier list tracks its source of truth', () => {
  const profile = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'data', 'engines', 'claude.json'), 'utf8'));

  it('names the filename the claude engine profile declares', () => {
    // A rename in the profile must fail here rather than leave the list
    // pointing at a file that no longer exists.
    assert.ok(applier.MANAGED_BLOCK_CARRIERS.includes(profile.configFormat.filename),
      `MANAGED_BLOCK_CARRIERS must include "${profile.configFormat.filename}"`);
  });

  it('names the shared hook settings file the engine layer declares', () => {
    // The updater writes this path out so it can load without the engine
    // layer. A move in engines must fail here, not leave the updater refusing
    // every project partway through retiring its old hooks.
    assert.ok(engines.SHARED_HOOK_SETTINGS_PATHS.includes(applier.HOOK_SETTINGS_FILE),
      `SHARED_HOOK_SETTINGS_PATHS must include "${applier.HOOK_SETTINGS_FILE}"`);
    assert.deepEqual([...applier.PROOFS.keys()].sort(),
      [...applier.MANAGED_BLOCK_CARRIERS, applier.HOOK_SETTINGS_FILE].sort(),
      'the proof table holds exactly the carriers and the hook settings file');
  });

  it('locates markers with the syntax that profile declares', () => {
    // The other half of the same coupling, and the quieter one: a syntax change
    // makes the markers unmatchable, so containment answers false forever and
    // #1241 is silently back — with the filename pin above still green.
    assert.equal(applier.MANAGED_BLOCK_SYNTAX, profile.configFormat.syntax);
    assert.ok(engines._managedBlockMarkers(applier.MANAGED_BLOCK_SYNTAX),
      'the declared syntax must resolve to a real comment form');
  });
});

/*
 * The seam between `applyUpdate` and the containment predicate.
 *
 * Both halves were covered in isolation, and that was not enough: deleting the
 * second argument at the single call site restores the #1241 dead end with the
 * whole suite green, because `_classifyDirty`'s default IS the pre-fix
 * behaviour. Only driving `applyUpdate` itself pins the wiring.
 */
describe('applyUpdate wires the containment test in (#1241)', () => {
  // #3823: isolate the SQLite backup + repoDir seams from any real host
  // state. `_backupOrReconcile` (step 4.5 of `applyUpdate`) runs for every
  // `discardDirty: true` call below, and — before this — nothing here stubbed
  // `getDbPath`/`vacuumDb`/`integrityCheck`/`readBackupFile`/`chmodBackupFile`,
  // so each one genuinely ran `VACUUM INTO` against the real live
  // `~/.tangleclaw/tangleclaw.db` and wrote under the real backups directory.
  // Concurrent Testament-pool runs hitting that same real, shared file caused
  // the sub-millisecond flake this isolates against. Same no-op/fixed-value
  // convention `test/update-applier.test.js` already uses for the DB seams,
  // extended to `backupDir`/`repoDir` too so `_backupSqlite`'s own direct
  // `fs.mkdirSync(backupDir())` (not itself a seam) only ever touches this
  // test's own disposable scratch directory.
  let scratchDir;
  let origSeams;

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-managed-carrier-'));
    origSeams = {
      getDbPath: applier._internal.getDbPath,
      vacuumDb: applier._internal.vacuumDb,
      integrityCheck: applier._internal.integrityCheck,
      readBackupFile: applier._internal.readBackupFile,
      chmodBackupFile: applier._internal.chmodBackupFile,
      finishBackup: applier._internal.finishBackup,
      backupDir: applier._internal.backupDir,
      repoDir: applier._internal.repoDir
    };
    applier._internal.getDbPath = () => path.join(scratchDir, 'stub-tangleclaw.db');
    applier._internal.vacuumDb = () => {};
    applier._internal.integrityCheck = () => ['ok'];
    applier._internal.readBackupFile = () => Buffer.from('stub-backup-content');
    applier._internal.chmodBackupFile = () => {};
    applier._internal.finishBackup = () => {};
    applier._internal.backupDir = () => path.join(scratchDir, 'backups');
    applier._internal.repoDir = scratchDir;
  });

  afterEach(() => {
    Object.assign(applier._internal, origSeams);
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  // Mirrors the stub table in test/update-applier.test.js — the same git calls
  // applyUpdate really makes, so this drives the production path rather than a
  // shape invented here.
  const SHA = 'aaaaaaa0000000000000000000000000000000';
  const HAPPY = {
    'rev-parse HEAD': `${SHA}\n`,
    'rev-parse --abbrev-ref HEAD': 'main\n',
    'fetch --tags origin': '',
    'ls-remote --tags origin': 'sha1\trefs/tags/v9.9.9\n',
    'checkout --no-overwrite-ignore v9.9.9': '',
    'diff --name-status -z --no-renames HEAD v9.9.9': '',
    [`diff --name-only ${SHA} ${SHA}`]: ''
  };

  /**
   * @param {string} porcelain - status output, then clean on any later call.
   * @returns {object} `{ fn, calls }` git stub.
   */
  function gitStub(porcelain) {
    const calls = [];
    let n = 0;
    return {
      calls,
      fn: (args) => {
        const key = args.join(' ');
        calls.push(key);
        if (key === 'status --porcelain') return n++ === 0 ? porcelain : '';
        if (key.startsWith('checkout HEAD -- ') || key.startsWith('clean -fd -- ')) return '';
        if (key.startsWith('show HEAD:')) return CONTAINED_HEAD;
        if (!(key in HAPPY)) throw new Error(`unexpected git call: ${key}`);
        return HAPPY[key];
      }
    };
  }

  const CONTAINED_HEAD = file('# Doc', 'old body', 'tail');
  const CONTAINED_WORK = file('# Doc', 'NEW body', 'tail');
  const EDITED_WORK = file('# Doc\n\nmy note', 'NEW body', 'tail');

  /**
   * Run applyUpdate with stubs in place, restoring them afterwards.
   *
   * @param {string} work - Working-tree content for the carrier.
   * @param {object} opts - Passed to applyUpdate.
   * @param {string} [porcelain] - `status --porcelain` line for the carrier;
   *   defaults to an unstaged modification.
   * @returns {object} `{ result, calls }`
   */
  function run(work, opts, porcelain = ' M CLAUDE.md\n') {
    const real = { ...applier._internal };
    const { fn, calls } = gitStub(porcelain);
    applier._internal.git = fn;
    applier._internal.readFile = () => work;
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    try {
      return { result: applier.applyUpdate(opts), calls };
    } finally {
      Object.assign(applier._internal, real);
    }
  }

  it('offers the discard for a carrier whose delta is inside the block', () => {
    const { result } = run(CONTAINED_WORK, {});
    assert.equal(result.ok, false, 'the discard is still opt-in per request');
    assert.equal(result.code, 'dirty-tree');
    assert.deepEqual(result.dirty, { discardable: ['CLAUDE.md'], realWork: [], carried: [] });
    assert.match(result.error, /discard option/,
      'an all-TC refusal must tell the operator the way out exists — this is the #1241 dead end');
  });

  it('discards it and proceeds when asked', () => {
    const { result, calls } = run(CONTAINED_WORK, { discardDirty: true });
    assert.equal(result.ok, true, 'the update must proceed once the tree is provably clean');
    assert.ok(calls.includes('checkout HEAD -- CLAUDE.md'),
      'the carrier is restored from HEAD, and TC rewrites its own region on next boot');
  });

  // #3126 (Rulings A819/A820): a hand edit outside the block, or ANY staged
  // edit regardless of containment, no longer keeps the HARD refusal once
  // `discardDirty: true` is confirmed — it is backed up via `_secureBackup`
  // (stubbed below so nothing writes to a real backup directory) and
  // restored to HEAD, same as any other real-work path. The UNCONFIRMED
  // call's refusal — #1241/#1246's actual guarantee, that nothing happens
  // without the operator's explicit say — is unchanged and pinned first in
  // each test below.
  it('refuses unconfirmed when the operator edited outside the block; backed up and restored once confirmed', () => {
    const unconfirmed = run(EDITED_WORK, {});
    assert.equal(unconfirmed.result.ok, false);
    assert.deepEqual(unconfirmed.result.dirty, { discardable: [], realWork: ['CLAUDE.md'], carried: [] });
    assert.equal(unconfirmed.calls.some((c) => c.startsWith('checkout HEAD -- ')), false,
      'unconfirmed: nothing is discarded without the operator\'s explicit say');

    const real = { ...applier._internal };
    applier._internal.readRepoFileBytes = () => Buffer.from(EDITED_WORK);
    applier._internal.secureBackup = () => '/backups/CLAUDE.md';
    try {
      const { result, calls } = run(EDITED_WORK, { discardDirty: true });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(result.backedUpRealWork, [{ path: 'CLAUDE.md', backup: '/backups/CLAUDE.md' }]);
      assert.ok(calls.includes('checkout HEAD -- CLAUDE.md'), 'confirmed: backed up, then restored from HEAD');
    } finally {
      Object.assign(applier._internal, real);
    }
  });

  it('refuses unconfirmed a staged edit confined to the block, even though containment says true (#1246); backed up and restored once confirmed', () => {
    // Index status 'M', worktree status ' ': staged, nothing further on top.
    // _managedRegionOnlyDiff only ever compares worktree-vs-HEAD, so a staged
    // edit that landed entirely inside the block would still prove contained
    // — this is the gap #1246 closes: a staged change is real/authored work
    // regardless of what containment says.
    const unconfirmed = run(CONTAINED_WORK, {}, 'M  CLAUDE.md\n');
    assert.equal(unconfirmed.result.ok, false);
    assert.deepEqual(unconfirmed.result.dirty, { discardable: [], realWork: ['CLAUDE.md'], carried: [] });
    assert.equal(unconfirmed.calls.some((c) => c.startsWith('checkout HEAD -- ')), false,
      'unconfirmed: a staged edit is never discarded without the operator\'s explicit say, even one containment alone would pass');

    const real = { ...applier._internal };
    applier._internal.readRepoFileBytes = () => Buffer.from(CONTAINED_WORK);
    applier._internal.secureBackup = () => '/backups/CLAUDE.md';
    try {
      const { result, calls } = run(CONTAINED_WORK, { discardDirty: true }, 'M  CLAUDE.md\n');
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(result.backedUpRealWork, [{ path: 'CLAUDE.md', backup: '/backups/CLAUDE.md' }]);
      assert.ok(calls.includes('checkout HEAD -- CLAUDE.md'));
    } finally {
      Object.assign(applier._internal, real);
    }
  });

  it('refuses unconfirmed a staged edit outside the block (#1246); backed up and restored once confirmed', () => {
    // Index status 'M', worktree status ' ': staged, and the staged content
    // itself (mirrored into the working tree by the stub) differs outside
    // the markers — refused unconfirmed on both grounds.
    const unconfirmed = run(EDITED_WORK, {}, 'M  CLAUDE.md\n');
    assert.equal(unconfirmed.result.ok, false);
    assert.deepEqual(unconfirmed.result.dirty, { discardable: [], realWork: ['CLAUDE.md'], carried: [] });
    assert.equal(unconfirmed.calls.some((c) => c.startsWith('checkout HEAD -- ')), false,
      'unconfirmed: a staged edit outside the markers is never discarded without the operator\'s explicit say');

    const real = { ...applier._internal };
    applier._internal.readRepoFileBytes = () => Buffer.from(EDITED_WORK);
    applier._internal.secureBackup = () => '/backups/CLAUDE.md';
    try {
      const { result, calls } = run(EDITED_WORK, { discardDirty: true }, 'M  CLAUDE.md\n');
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(result.backedUpRealWork, [{ path: 'CLAUDE.md', backup: '/backups/CLAUDE.md' }]);
      assert.ok(calls.includes('checkout HEAD -- CLAUDE.md'));
    } finally {
      Object.assign(applier._internal, real);
    }
  });

  it('still discards an UNSTAGED managed-region-only edit, restored against HEAD (#1246)', () => {
    // Index status ' ', worktree status 'M': the ordinary case every other
    // test in this describe block exercises — named explicitly here so the
    // staged-refusal above is pinned against its mirror-image success case.
    const { result, calls } = run(CONTAINED_WORK, { discardDirty: true }, ' M CLAUDE.md\n');
    assert.equal(result.ok, true);
    assert.ok(calls.includes('checkout HEAD -- CLAUDE.md'),
      'an unstaged managed-region-only edit is still restored, and from HEAD');
  });

  it('#3823: rapid back-to-back applyUpdate({ discardDirty: true }) calls, pinned to the identical millisecond, each succeed deterministically', (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const first = run(CONTAINED_WORK, { discardDirty: true });
    const second = run(CONTAINED_WORK, { discardDirty: true });
    assert.equal(first.result.ok, true, JSON.stringify(first.result));
    assert.equal(second.result.ok, true, JSON.stringify(second.result));
  });

  it('#3823: repeated applyUpdate({ discardDirty: true }) calls never contact a real SQLite db or write a real backup file', () => {
    run(CONTAINED_WORK, { discardDirty: true });
    run(CONTAINED_WORK, { discardDirty: true });
    run(CONTAINED_WORK, { discardDirty: true });
    // _backupSqlite's own fs.mkdirSync(backupDir()) still runs for real (it is
    // not itself a seam), but every DB seam stubbed in beforeEach above is a
    // complete no-op -- if any of them had silently fallen back to the real
    // implementation, a genuine backup file would show up here.
    const backups = path.join(scratchDir, 'backups');
    const files = fs.existsSync(backups) ? fs.readdirSync(backups) : [];
    assert.deepEqual(files, [], 'no real backup file written -- the DB seams are complete no-ops');
  });

  it('#4245: a confirmed discard makes its backup folder in the scratch directory, never the real one', () => {
    assert.equal(run(CONTAINED_WORK, { discardDirty: true }).result.ok, true);
    assert.ok(fs.existsSync(path.join(scratchDir, 'backups')));
    assert.deepEqual(live.refused, []);
  });
});
