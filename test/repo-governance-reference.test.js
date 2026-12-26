'use strict';

/*
 * #833 — this repository's own plugin install reference is a committed artifact.
 *
 * Why it is worth a guard rather than a comment. `CLAUDE.md` is the file Claude
 * Code reads in this directory, and it is now tracked. It is only SAFE to track
 * because `writeEngineConfig` picks its merge strategy from governance:
 *
 *     const mergeStrategy = governed ? 'managed-block' : (declared || 'whole-file')
 *
 * `CLAUDE.md` is not in `SHARED_CONVENTION_CARRIERS` and `data/engines/claude.json`
 * declares no `mergeStrategy`, so an UNGOVERNED clone resolves `whole-file` and
 * the first session launch overwrites the committed file with generated content.
 * Governance is the only thing standing between the two outcomes.
 *
 * And governance is read from `.claude/settings.json` — a file that was ignored
 * until #833, so a fresh clone carried no reference and read as ungoverned. The
 * assertions below are one chain: the file is tracked and un-ignored, it carries
 * a complete reference, and therefore this repo reads as governed. Breaking any
 * link silently re-arms the overwrite, and the damage would only ever appear on
 * someone else's first clone — never on the machine that broke it.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const engines = require('../lib/engines');
const store = require('../lib/store');

const REPO_ROOT = path.join(__dirname, '..');

/**
 * Whether git tracks a path in this repo.
 *
 * `git ls-files --error-unmatch` rather than `fs.existsSync`: the whole failure
 * this guards against is a file that exists on the machine that wrote it and in
 * nobody else's clone, which is exactly what an existence check cannot see.
 *
 * @param {string} relPath - Repo-relative path.
 * @returns {boolean}
 */
function isTracked(relPath) {
  return gitAnswer(['ls-files', '--error-unmatch', relPath]);
}

/**
 * Whether git ignores a path in this repo.
 *
 * @param {string} relPath - Repo-relative path.
 * @returns {boolean}
 */
function isIgnored(relPath) {
  // `--no-index` or this answers nothing: check-ignore consults the index first
  // and reports any TRACKED path as not-ignored, whatever .gitignore says. Since
  // the path under test is tracked on purpose, the plain form returns "not
  // ignored" even with the negation deleted — green for a reason unrelated to
  // the rule it claims to check.
  return gitAnswer(['check-ignore', '-q', '--no-index', '--', relPath]);
}

/**
 * A file's contents as COMMITTED at HEAD.
 *
 * The working tree is not the artifact for anything a clone receives. This used
 * to be doubly true — every launch rewrote machine-local hooks back into
 * `.claude/settings.json`, so a disk read reds on the machine that develops the
 * repo and passed only where nothing had launched. Since #1022 those hooks go to
 * `settings.local.json` and the tracked file stays clean, but the principle is
 * unchanged: what a clone receives is what is committed, and a guard that reads
 * the working tree cannot tell the two apart in CI, where they are identical.
 *
 * @param {string} relPath - Repo-relative path.
 * @returns {string} File contents at HEAD.
 */
function committed(relPath) {
  return execFileSync('git', ['show', `HEAD:${relPath}`], { cwd: REPO_ROOT, encoding: 'utf8' });
}

/**
 * Run a git query whose exit status IS the answer, distinguishing "no" from
 * "git could not answer".
 *
 * Both `ls-files --error-unmatch` and `check-ignore -q` exit 1 for a plain no
 * and 128 for a real failure (not a repo, no git). Folding those together is
 * how a guard passes vacuously outside a checkout, so an unexpected status
 * throws rather than quietly reading as `false`.
 *
 * @param {string[]} args - Arguments to git.
 * @returns {boolean} True on exit 0, false on exit 1.
 */
function gitAnswer(args) {
  try {
    execFileSync('git', args, { cwd: REPO_ROOT, stdio: 'pipe' });
    return true;
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- exit 1 is the negative answer
    // being asked for; anything else is rethrown on the next line.
    if (err && err.status === 1) return false;
    throw new Error(`git ${args.join(' ')} could not answer (status ${err && err.status}) — `
      + 'this guard cannot report a result it did not get');
  }
}

describe("this repo's plugin install reference is committed (#833)", () => {
  // `syncEngineHooks` reads the store (project config, registered engines), so the
  // sync test below needs one — pointed at a temp home so it can never read or
  // write the operator's live database.
  let storeHome;
  before(() => {
    storeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-govref-home-'));
    store._setBasePath(storeHome);
    store.init();
  });
  after(() => {
    store.close();
    fs.rmSync(storeHome, { recursive: true, force: true });
  });

  it('tracks .claude/settings.json', () => {
    assert.ok(isTracked('.claude/settings.json'),
      '.claude/settings.json must be tracked — a clone without it reads as ungoverned, '
      + 'which switches CLAUDE.md to whole-file and destroys it on first launch');
  });

  it('tracks CLAUDE.md', () => {
    assert.ok(isTracked('CLAUDE.md'),
      'CLAUDE.md must be tracked — untracked, a fresh clone gets generated content '
      + 'instead of the hand-maintained file');
  });

  it('keeps the un-ignore one file wide', () => {
    // Asserted with `check-ignore`, not `ls-files`: the risk is a WIDER negation
    // (`!.claude/*`), and everything under `.claude/` would still read as
    // untracked until someone runs `git add -A` — so a tracking probe cannot
    // fail for the reason this test exists.
    assert.equal(isIgnored('.claude/settings.json'), false,
      '.claude/settings.json must not be ignored, or no clone reads as governed');
    // `.claude/worktrees` is the sensitive one: nothing else re-ignores it, so
    // widening the negation to `!.claude/*` reds here. `settings.local.json`
    // carries its own later rule in .gitignore and would survive that widening,
    // so it is asserted for completeness, not as the tripwire.
    assert.equal(isIgnored('.claude/worktrees'), true,
      'agent worktrees must stay ignored — this is what a widened negation breaks');
    assert.equal(isIgnored('.claude/settings.local.json'), true,
      'settings.local.json holds per-machine permissions and must stay ignored');
  });

  it('carries a COMPLETE plugin reference, both halves', () => {
    // Through the repo's own completeness contract rather than a hand-rolled
    // `enabledPlugins` scan. `_isCompletePluginRef` also requires a matching
    // `extraKnownMarketplaces` entry, and its docstring names the failure this
    // guards: enabledPlugins alone installs an unresolvable plugin that fails
    // silently wherever prawduct is not already registered — invisible on the
    // machine that wrote it. The recorded follow-up (splitting machine-local
    // keys out of this file) is exactly the edit that could drop that half.
    const settings = JSON.parse(committed('.claude/settings.json'));
    assert.equal(engines._isCompletePluginRef(settings), true,
      `the committed reference must be complete (got ${JSON.stringify(settings)})`);
  });

  it('commits no absolute path, so a clone at another path is not broken', () => {
    // The property is about what a clone receives: a `hooks` block naming one
    // checkout's absolute paths would, committed, make every other clone run two
    // commands that do not exist at each Claude Code start — and hook failures
    // feed back as synthetic user messages.
    const raw = committed('.claude/settings.json');
    assert.doesNotMatch(raw, /"?\/(Users|home)\//,
      'the COMMITTED settings must carry no machine-absolute path');
    // One hook is committed on purpose: the warning that Prawduct did not load
    // (#4366). It names no checkout, so it holds in every clone. Any other hook
    // is machine-local and belongs in settings.local.json.
    const { hooks } = JSON.parse(raw);
    assert.deepEqual(Object.keys(hooks), ['SessionStart'], 'no hook for another event is committed');
    assert.equal(hooks.SessionStart.length, 1, 'one group');
    assert.equal(hooks.SessionStart[0].hooks.length, 1, 'with one hook');
    assert.ok(hooks.SessionStart[0].hooks[0].command.startsWith(': prawduct-unloaded-tripwire\n'),
      'and that hook is Prawduct\'s own start warning, nothing else');
  });

  describe('the start warning when Prawduct did not load (#4366)', () => {
    const hasPython = spawnSync('python3', ['--version']).status === 0;
    let dir;
    before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-govref-warn-')); });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    /**
     * Run the committed hook as Claude Code would, for this repo, against an install record of our own.
     * @param {string} name - A folder name for this case.
     * @param {object|null} plugins - The record's `plugins`, or null for no record at all.
     * @param {object} [env] - Environment entries laid over the test's own.
     * @returns {{status: number|null, stdout: string, stderr: string}}
     */
    function start(name, plugins, env = {}) {
      const config = path.join(dir, name);
      fs.mkdirSync(path.join(config, 'plugins'), { recursive: true });
      if (plugins) fs.writeFileSync(path.join(config, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins }));
      const { command } = JSON.parse(committed('.claude/settings.json')).hooks.SessionStart[0].hooks[0];
      return spawnSync('/bin/sh', ['-c', command], {
        encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDE_PROJECT_DIR: REPO_ROOT, ...env }
      });
    }

    it('says nothing when Prawduct is installed', { skip: !hasPython && 'needs python3' }, () => {
      const run = start('installed', { 'prawduct@prawduct': [{ scope: 'user' }] });
      assert.deepEqual([run.status, run.stdout, run.stderr], [0, '', '']);
    });

    it('warns when Prawduct is not installed, and does not stop the start', { skip: !hasPython && 'needs python3' }, () => {
      const run = start('absent', {});
      assert.equal(run.status, 0, 'a hook that fails would get in the way of the start');
      assert.match(run.stdout, /PRAWDUCT GOVERNANCE IS NOT ACTIVE IN THIS SESSION/);
      assert.match(run.stdout, /claude plugin install prawduct@prawduct/, 'and says what to do');
    });

    it('says it could not check, and does not stop the start, without python3', () => {
      const run = start('no-python', {}, { PATH: path.join(dir, 'nothing-here') });
      assert.equal(run.status, 0);
      assert.match(run.stdout, /could not verify that prawduct@prawduct is installed .*python3 not found/);
      assert.doesNotMatch(run.stdout, /NOT ACTIVE/, 'it must not claim what it did not see');
    });
  });

  it('survives a real hook sync of THIS repo\'s committed settings, unchanged', () => {
    // The working tree used to be EXPECTED to differ from the committed blob:
    // `syncEngineHooks` wrote its absolute-path hooks straight into this tracked
    // file on every launch, create, attach, PATCH and boot-sync. That permanent
    // modification is what the wrap's `git add -A` swept into a commit the
    // assertion above then rejected, stranding the wrap PR with auto-merge armed
    // while the wrap reported success (#1275).
    //
    // Reading the working tree would NOT prove that. In CI nothing ever launches
    // a session, so the working tree IS the committed blob and the read would
    // restate the test above while passing straight through a regression that
    // reinstated the old write target. So run the sync — against a COPY of this
    // repo's committed `.claude` tree, in a temp project, so the assertion is
    // about this repo's real settings content without touching the repo itself.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-govref-sync-'));
    try {
      fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });
      const settingsFile = path.join(tmp, '.claude', engines.SHARED_SETTINGS_BASENAME);
      const committedSettings = committed('.claude/settings.json');
      fs.writeFileSync(settingsFile, committedSettings);
      fs.mkdirSync(path.join(tmp, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(tmp, '.tangleclaw', 'project.json'),
        JSON.stringify({ engine: 'claude', silentPrime: true }));

      engines.syncEngineHooks(tmp, 'claude');

      const after = fs.readFileSync(settingsFile, 'utf8');
      assert.equal(after, committedSettings,
        'a hook sync must leave this repo\'s tracked settings BYTE-identical — '
        + 'anything else is the permanently-dirty file that stranded the wrap PR (#1242, #1275)');
      assert.doesNotMatch(after, /"?\/(Users|home)\//,
        'and in particular must not put a machine-absolute path back into it');

      // The other half: the hooks did get written, somewhere ignorable. Without
      // this the test passes just as well against a sync that does nothing at all.
      const localFile = path.join(tmp, '.claude', engines.LOCAL_SETTINGS_BASENAME);
      assert.ok(fs.existsSync(localFile), 'the hooks must actually have been emitted');
      assert.ok(JSON.parse(fs.readFileSync(localFile, 'utf8')).hooks.SessionStart,
        'and they belong in the machine-local file');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reads as plugin-governed, which is the property that protects CLAUDE.md', () => {
    // The assertion the other four exist to support. Run against the real repo
    // root through the real predicate — not a fixture, because the question is
    // about THIS checkout.
    assert.equal(engines.isPluginGoverned(REPO_ROOT), true,
      'isPluginGoverned must be true for this repo, or writeEngineConfig resolves '
      + "whole-file for CLAUDE.md and overwrites it");
  });

  it('CLAUDE.md would be spliced, not overwritten, for this repo', () => {
    // Ties the governance fact to the consequence it is being kept for, so the
    // chain is asserted end to end rather than left to the comment above. Read
    // straight from the profile JSON — the raw artifact the assertion is about,
    // with no accessor in between that could normalise a default in later.
    const profile = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'data', 'engines', 'claude.json'), 'utf8'));
    assert.equal(profile.configFormat.filename, 'CLAUDE.md',
      'the claude profile must still carry CLAUDE.md, or this guard is testing nothing');
    assert.ok(!profile.configFormat.mergeStrategy
      || profile.configFormat.mergeStrategy === 'whole-file',
      'the profile still declares no managed-block strategy of its own — governance is '
      + 'what supplies it, which is why the reference has to be committed. If this ever '
      + 'changes, CLAUDE.md is protected on its own and this coupling can be revisited.');
  });

  it('is still spliceable — the real merge accepts the committed file and moves nothing', () => {
    // The whole point of governance here is that TangleClaw splices its region
    // instead of replacing the document. That property dies quietly if the file
    // ever contains a SECOND marker literal: only one begin and one end is
    // actionable, any other count is refused, and both call sites only
    // `log.warn` — so the block silently freezes at whatever it last held while
    // everything still looks fine.
    //
    // Writing prose *about* the markers is exactly how a second literal gets in;
    // this file's own header did it. Driving the real merge rather than counting
    // markers here, so the assertion tracks the predicate instead of restating
    // one half of it.
    //
    // A clean `error` is no longer the whole property. One begin and one end
    // OUT OF ORDER splices without error and rewrites the file around the
    // markers, which would move TangleClaw's region up into the hand-maintained
    // header and falsify that header's own "everything above the BEGIN marker
    // is hand-maintained" claim. So assert the bytes before the marker are
    // untouched, not merely that the call succeeded.
    const claudeMd = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8');
    const markers = engines._managedBlockMarkers('markdown');
    assert.ok(markers, 'markdown must have a managed-block comment form');
    assert.ok(claudeMd.includes(markers.begin),
      'CLAUDE.md must carry the managed block, or this asserts nothing');

    const { merged, error, repaired } = engines._mergeManagedBlock(claudeMd, 'PROBE BODY', 'markdown');
    assert.equal(error, null, `TangleClaw could not splice its own config: ${error}`);
    assert.equal(repaired, false, 'a splice of the committed file must not have to repair it');
    assert.ok(merged.includes('PROBE BODY'), 'the spliced body must land in the file');
    assert.equal(
      merged.slice(0, merged.indexOf(markers.begin)),
      claudeMd.slice(0, claudeMd.indexOf(markers.begin)),
      'every byte above the BEGIN marker must come through the splice unchanged'
    );
    assert.ok(merged.includes('## Core Rules (Enforced)'),
      'hand-maintained content above the markers must survive the splice');
    assert.ok(merged.includes('PRAWDUCT:ANCHOR'),
      'the plugin-owned anchor must survive the splice too');
  });

  it('carries no live service token, now that the file is public', () => {
    // Generation already asks git whether a carrier is committed and writes a
    // fetch pointer instead of the token into any file git does not ignore;
    // `test/tracked-carrier-identity.test.js` pins that through the ungoverned
    // write path. This checks the bytes actually committed here, so a token
    // that reached the file some other way (a hand edit, a stale generator)
    // still fails CI before it is pushed.
    const claudeMd = committed('CLAUDE.md');
    for (const m of claudeMd.matchAll(/Authorization:\s*Bearer\s+(\S+)/gi)) {
      assert.match(m[1], /^[`<]/,
        `CLAUDE.md is tracked and must carry no live bearer token (found "${m[1].slice(0, 12)}…")`);
    }
  });

  it('keeps the Global Rules mirror equal to its source', () => {
    // The section is a hand-maintained copy of data/global-rules.md, and both
    // are now in git with nothing holding them equal. Derived from the source of
    // truth rather than pinned to a snapshot, so editing global-rules.md alone
    // fails here instead of silently leaving this repo on stale canon.
    const claudeMd = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8').split('\n');
    const source = fs.readFileSync(path.join(REPO_ROOT, 'data', 'global-rules.md'), 'utf8');

    const start = claudeMd.indexOf('# Global Rules');
    const end = claudeMd.findIndex((l) => l.startsWith('<!-- PRAWDUCT:ANCHOR'));
    assert.ok(start !== -1, 'CLAUDE.md must contain the mirrored "# Global Rules" heading');
    assert.ok(end > start, 'the PRAWDUCT:ANCHOR marker must follow the mirror, bounding it');

    assert.equal(claudeMd.slice(start, end).join('\n').trimEnd(), source.trimEnd(),
      'CLAUDE.md\'s Global Rules section has drifted from data/global-rules.md — '
      + 'edit the source and copy it here, never one alone');
  });
});

describe("this repo's internal plans and evidence stay out of the public tree", () => {
  // This repo is public, and its own `.tangleclaw/plans/` and `.tangleclaw/archive/`
  // hold internal working documents. They live on each checkout's disk and in the
  // project's private shared storage. Both halves are guarded: nothing is tracked
  // now, and a new file there is ignored, so a routine `git add -A` (the wrap's
  // own commit step included) cannot quietly publish one again.

  /**
   * Every tracked path under a directory, as committed in the index.
   * @param {string} dir - Repo-relative directory.
   * @returns {string[]}
   */
  function trackedUnder(dir) {
    return execFileSync('git', ['ls-files', '--', dir], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split('\n').filter(Boolean);
  }

  it('tracks nothing under .tangleclaw/plans or .tangleclaw/archive', () => {
    assert.deepEqual(trackedUnder('.tangleclaw/plans'), []);
    assert.deepEqual(trackedUnder('.tangleclaw/archive'), []);
  });

  it('ignores a new plan, a nested one, a non-markdown file and a new archive entry', () => {
    for (const p of [
      '.tangleclaw/plans/new-plan.md',
      '.tangleclaw/plans/archive/shipped.md',
      '.tangleclaw/plans/1245-evidence/probe.log',
      '.tangleclaw/plans/manifest.json',
      '.tangleclaw/archive/1839-medusa-delivery-watchdog.md'
    ]) {
      assert.equal(isIgnored(p), true, `${p} must be ignored in this public repo`);
    }
  });

  it('carries no re-include for plans or archive in .gitignore', () => {
    const rules = committed('.gitignore').split('\n').map((l) => l.trim());
    for (const l of rules) {
      assert.doesNotMatch(l, /^!\s*\/?\.tangleclaw\/(plans|archive)/,
        `.gitignore re-includes an internal directory: "${l}"`);
    }
  });
});
