'use strict';

// #1370 Slice 1 (v5.61.0 Car 61-D, Architect Ruling A1370): the workspace
// rename orphaned-engine-state detector, via `lib/workspace-rename-check.js`.
// Real temp fixtures standing in for `~/.claude` and `~/.codex`, passed
// explicitly through `options.claudeHome`/`options.codexHome` -- no global
// home-directory stubbing needed, since every public function here takes
// them directly.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const wrc = require('../lib/workspace-rename-check');
const transcript = require('../lib/transcript');
const { shellWord } = require('../lib/shell-word');

let tmp;
let claudeHome;
let codexHome;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-workspace-rename-'));
  claudeHome = path.join(tmp, 'claude-home');
  codexHome = path.join(tmp, 'codex-home');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * Write a Claude Code transcript for `workspacePath` into the fake `~/.claude`.
 * @param {string} workspacePath
 * @param {string} [uuid]
 * @returns {string} The file written.
 */
function writeClaudeTranscript(workspacePath, uuid = 'sess-1') {
  const dir = path.join(claudeHome, 'projects', transcript._encodeDir(workspacePath));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${uuid}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'summary' })}\n${JSON.stringify({ type: 'message', cwd: workspacePath, content: 'hi' })}\n`);
  return file;
}

/**
 * Write a Codex rollout recording `cwd` as its content into the fake `~/.codex`.
 * @param {string} cwd
 * @param {string} [uuid]
 * @returns {string} The file written.
 */
function writeCodexRollout(cwd, uuid = 'rollout-1') {
  const dir = path.join(codexHome, 'sessions', '2026', '11');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${uuid}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { cwd, timestamp: '2026-11-03T00:00:00.000Z' } })}\n`);
  return file;
}

describe('SUPPORTED_ENGINES', () => {
  it('names exactly the engines this slice has a verified read path for', () => {
    assert.deepEqual(wrc.SUPPORTED_ENGINES, ['claude', 'codex']);
  });
});

describe('detectOrphanedEngineState', () => {
  it('reports no risk for a path with no engine state at all', () => {
    const r = wrc.detectOrphanedEngineState(path.join(tmp, 'fresh'), { claudeHome, codexHome });
    assert.deepEqual(r, { hasOrphanRisk: false, affectedEngines: [], orphanedPaths: [] });
  });

  it('finds Claude Code state keyed by the encoded directory name', () => {
    const ws = path.join(tmp, 'my-project');
    writeClaudeTranscript(ws);
    const r = wrc.detectOrphanedEngineState(ws, { claudeHome, codexHome });
    assert.equal(r.hasOrphanRisk, true);
    assert.deepEqual(r.affectedEngines, ['claude']);
    assert.equal(r.orphanedPaths[0].fileCount, 1);
  });

  it('finds Claude Code state of a path with a space in it, which the directory name spells as a dash (#4035)', () => {
    const ws = path.join(tmp, 'my project');
    const written = writeClaudeTranscript(ws);
    const asClaudeNamesIt = path.join(claudeHome, 'projects', `${transcript._encodeDir(tmp)}-my-project`);
    assert.equal(path.dirname(written), asClaudeNamesIt);
    const r = wrc.detectOrphanedEngineState(ws, { claudeHome, codexHome });
    assert.deepEqual(r.affectedEngines, ['claude']);
    assert.deepEqual(r.orphanedPaths.map((o) => o.path), [asClaudeNamesIt]);
  });

  it('finds Codex state by its own RECORDED cwd, not a directory name', () => {
    const ws = path.join(tmp, 'my-project');
    writeCodexRollout(ws);
    const r = wrc.detectOrphanedEngineState(ws, { claudeHome, codexHome });
    assert.equal(r.hasOrphanRisk, true);
    assert.deepEqual(r.affectedEngines, ['codex']);
  });

  it('reports both engines when both have state for the same path', () => {
    const ws = path.join(tmp, 'my-project');
    writeClaudeTranscript(ws);
    writeCodexRollout(ws);
    const r = wrc.detectOrphanedEngineState(ws, { claudeHome, codexHome });
    assert.deepEqual(r.affectedEngines.slice().sort(), ['claude', 'codex']);
  });

  it('never matches a Codex rollout recorded for a DIFFERENT cwd', () => {
    writeCodexRollout(path.join(tmp, 'other-project'));
    const r = wrc.detectOrphanedEngineState(path.join(tmp, 'my-project'), { claudeHome, codexHome });
    assert.equal(r.hasOrphanRisk, false);
  });

  it('refuses a non-absolute or non-string path rather than guess', () => {
    assert.equal(wrc.detectOrphanedEngineState('relative/path', { claudeHome, codexHome }).hasOrphanRisk, false);
    assert.equal(wrc.detectOrphanedEngineState(undefined, { claudeHome, codexHome }).hasOrphanRisk, false);
  });
});

describe('inspectWorkspaceRenameImpact', () => {
  it('names a real mv command for Claude\'s own encoded directory', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeClaudeTranscript(oldPath);
    const impact = wrc.inspectWorkspaceRenameImpact(oldPath, newPath, { claudeHome, codexHome });
    assert.equal(impact.hasOrphanRisk, true);
    assert.equal(impact.migrationSteps.length, 1);
    assert.match(impact.migrationSteps[0], /^mv /);
    assert.ok(impact.migrationSteps[0].includes(transcript._encodeDir(oldPath)));
    assert.ok(impact.migrationSteps[0].includes(transcript._encodeDir(newPath)));
  });

  it('never proposes a command for Codex -- its rollouts cannot be relocated by moving a file', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeCodexRollout(oldPath);
    const impact = wrc.inspectWorkspaceRenameImpact(oldPath, newPath, { claudeHome, codexHome });
    assert.equal(impact.hasOrphanRisk, true);
    assert.ok(!/^mv /.test(impact.migrationSteps[0]));
    assert.match(impact.migrationSteps[0], /cannot be relocated/);
  });

  it('reports no risk and no migration steps for a workspace with no engine state', () => {
    const impact = wrc.inspectWorkspaceRenameImpact(path.join(tmp, 'old'), path.join(tmp, 'new'), { claudeHome, codexHome });
    assert.equal(impact.hasOrphanRisk, false);
    assert.deepEqual(impact.migrationSteps, []);
  });

  it('shell-escapes a path containing quotes, dollar signs, and shell metacharacters (I-Gate R1)', () => {
    // All legal in a macOS directory name. A naive `"${path}"` wrap would
    // place `; echo injected; #` outside quotes and execute it.
    const dangerous = path.join(tmp, '"; echo injected; #$(whoami)`id`\'x');
    const newPath = path.join(tmp, 'safe-new-name');
    writeClaudeTranscript(dangerous);
    const impact = wrc.inspectWorkspaceRenameImpact(dangerous, newPath, { claudeHome, codexHome });
    const step = impact.migrationSteps[0];
    const expectedTarget = path.join(claudeHome, 'projects', transcript._encodeDir(newPath));
    const expectedSource = path.join(claudeHome, 'projects', transcript._encodeDir(dangerous));
    assert.equal(step, `mv ${shellWord(expectedSource)} ${shellWord(expectedTarget)}`,
      'uses this repo\'s one shell-quoting primitive, not a hand-rolled escape');
  });
});

describe('renameWarningFor', () => {
  it('is null when there is no orphan risk', () => {
    assert.equal(wrc.renameWarningFor({ hasOrphanRisk: false }, '/a', '/b'), null);
  });

  it('names every affected engine and every migration step', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeClaudeTranscript(oldPath);
    const impact = wrc.inspectWorkspaceRenameImpact(oldPath, newPath, { claudeHome, codexHome });
    const warning = wrc.renameWarningFor(impact, oldPath, newPath);
    assert.match(warning, /WARNING/);
    assert.match(warning, /claude/);
    assert.match(warning, new RegExp(oldPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

describe('decideWorkspaceRename', () => {
  it('allows a rename outright when there is no orphan risk', () => {
    assert.deepEqual(wrc.decideWorkspaceRename('/a', '/b', { claudeHome, codexHome }), { allowed: true, requiresConfirmation: false, warning: null });
  });

  // #3196: Claude's own state, with its target encoded directory still
  // free, is exactly what migrateEngineStateOnRename will relocate right
  // after the rename -- never truly orphaned, so this must auto-allow.
  it('allows outright, with autoMigratable: ["claude"], when the only state is Claude\'s own and its target directory is free (#3196)', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeClaudeTranscript(oldPath);
    const decision = wrc.decideWorkspaceRename(oldPath, newPath, { claudeHome, codexHome });
    assert.deepEqual(decision, { allowed: true, requiresConfirmation: false, warning: null, autoMigratable: ['claude'] });
  });

  // Pre-#3196 behavior (A1370 addendum §1.3), now exercised with CONTENT-
  // KEYED Codex state -- never auto-migratable, so it still must refuse.
  it('refuses an at-risk rename without explicit confirmation when the state is NOT auto-migratable', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeCodexRollout(oldPath);
    const decision = wrc.decideWorkspaceRename(oldPath, newPath, { claudeHome, codexHome });
    assert.equal(decision.allowed, false);
    assert.equal(decision.requiresConfirmation, true);
    assert.match(decision.warning, /WARNING/);
  });

  // #3196: being Claude's own state is not enough on its own -- a target
  // collision is exactly the case a human must resolve.
  it('refuses when Claude state exists but its target encoded directory already exists (#3196)', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeClaudeTranscript(oldPath);
    fs.mkdirSync(path.join(claudeHome, 'projects', transcript._encodeDir(newPath)), { recursive: true });
    const decision = wrc.decideWorkspaceRename(oldPath, newPath, { claudeHome, codexHome });
    assert.equal(decision.allowed, false);
    assert.equal(decision.requiresConfirmation, true);
    assert.equal(decision.autoMigratable, undefined);
  });

  it('never defaults confirmation to true implicitly -- only an explicit confirmOrphanRisk: true passes, for non-migratable state', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeCodexRollout(oldPath);
    for (const bad of [undefined, null, false, 'true', 1]) {
      assert.equal(wrc.decideWorkspaceRename(oldPath, newPath, { claudeHome, codexHome, confirmOrphanRisk: bad }).allowed, false,
        `confirmOrphanRisk: ${JSON.stringify(bad)} must not pass as confirmation`);
    }
  });

  it('allows an at-risk (non-migratable) rename once explicitly confirmed, and still returns the warning for the caller to log', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeCodexRollout(oldPath);
    const decision = wrc.decideWorkspaceRename(oldPath, newPath, { claudeHome, codexHome, confirmOrphanRisk: true });
    assert.equal(decision.allowed, true);
    assert.equal(decision.requiresConfirmation, true);
    assert.match(decision.warning, /WARNING/);
  });

  // I-Gate Round 2 (#2863, review 5756902464): the earlier signature took a
  // caller-supplied impact and trusted it outright -- omitting inspection
  // (passing null) or passing a report for an unrelated workspace got
  // allowed: true with no confirmation check. Fixed by removing the
  // parameter entirely: there is no longer a caller-reachable argument
  // position where a missing or mismatched report could be supplied, so
  // these regressions prove the fix by construction -- there is no way to
  // ask this function to skip its own inspection anymore. Content-keyed
  // Codex state keeps this genuinely non-migratable post-#3196.
  it('refuses a genuinely risky (non-migratable) rename even when the caller never computed or saw any risk report itself', () => {
    const oldPath = path.join(tmp, 'risky-old');
    const newPath = path.join(tmp, 'new-name');
    writeCodexRollout(oldPath);
    // The caller supplies only oldPath/newPath/options -- exactly the
    // vulnerable repro from the review (`decideWorkspaceRename('/risky/old',
    // '/new', null)`), now structurally impossible to reproduce since the
    // third argument IS options, never an impact report.
    const decision = wrc.decideWorkspaceRename(oldPath, newPath, { claudeHome, codexHome });
    assert.equal(decision.allowed, false);
    assert.equal(decision.requiresConfirmation, true);
  });

  it('refuses when Claude state is auto-migratable but Codex state alongside it is not (#3196 -- mixed state)', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeClaudeTranscript(oldPath);
    writeCodexRollout(oldPath);
    const decision = wrc.decideWorkspaceRename(oldPath, newPath, { claudeHome, codexHome });
    assert.equal(decision.allowed, false);
    assert.equal(decision.requiresConfirmation, true);
  });
});

describe('migrateEngineStateOnRename (#3196)', () => {
  it('moves Claude\'s encoded directory (and every file in it) when the target is free', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    const file = writeClaudeTranscript(oldPath, 'sess-1');
    const sourceDir = path.dirname(file);
    const targetDir = path.join(claudeHome, 'projects', transcript._encodeDir(newPath));

    const result = wrc.migrateEngineStateOnRename(oldPath, newPath, { claudeHome, codexHome });

    assert.deepEqual(result, { migrated: [{ engine: 'claude', from: sourceDir, to: targetDir, status: 'migrated' }], warnings: [] });
    assert.equal(fs.existsSync(sourceDir), false);
    assert.equal(fs.existsSync(path.join(targetDir, 'sess-1.jsonl')), true);
  });

  it('does nothing and reports nothing when there is no engine state at all', () => {
    const result = wrc.migrateEngineStateOnRename(path.join(tmp, 'a'), path.join(tmp, 'b'), { claudeHome, codexHome });
    assert.deepEqual(result, { migrated: [], warnings: [] });
  });

  it('does not overwrite an existing target directory, and surfaces a warning with the manual mv fallback', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    const file = writeClaudeTranscript(oldPath, 'sess-1');
    const sourceDir = path.dirname(file);
    const targetDir = path.join(claudeHome, 'projects', transcript._encodeDir(newPath));
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'existing-session.jsonl'), 'already here');

    const result = wrc.migrateEngineStateOnRename(oldPath, newPath, { claudeHome, codexHome });

    assert.equal(result.migrated.length, 1);
    assert.equal(result.migrated[0].status, 'failed');
    assert.equal(result.migrated[0].reason, 'target directory already exists');
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /already exists/);
    assert.match(result.warnings[0], new RegExp(`mv -n ${shellWord(sourceDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\* `));
    // Neither side was touched: the pre-existing target content survives,
    // and the source was never moved out from under it.
    assert.equal(fs.existsSync(path.join(targetDir, 'existing-session.jsonl')), true);
    assert.equal(fs.existsSync(path.join(sourceDir, 'sess-1.jsonl')), true);
  });

  it('reports a failed migration (never throws) when fs.renameSync itself errors, e.g. EACCES', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    const file = writeClaudeTranscript(oldPath, 'sess-1');
    const sourceDir = path.dirname(file);
    const projectsDir = path.join(claudeHome, 'projects');
    fs.chmodSync(projectsDir, 0o555); // read+execute only: blocks the rename's own directory-entry rewrite
    try {
      assert.doesNotThrow(() => {
        const result = wrc.migrateEngineStateOnRename(oldPath, newPath, { claudeHome, codexHome });
        assert.equal(result.migrated[0].status, 'failed');
        assert.ok(typeof result.migrated[0].reason === 'string' && result.migrated[0].reason.length > 0);
        assert.equal(result.warnings.length, 1);
        assert.match(result.warnings[0], /could not be migrated/);
      });
    } finally {
      fs.chmodSync(projectsDir, 0o755); // restore so afterEach's rmSync can clean up
    }
    assert.equal(fs.existsSync(sourceDir), true, 'the source is left exactly where it was on a failed migration');
  });

  it('never attempts to move Codex state -- always a non-fatal warning, reusing the content-keyed explanation', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeCodexRollout(oldPath);
    const result = wrc.migrateEngineStateOnRename(oldPath, newPath, { claudeHome, codexHome });
    assert.deepEqual(result.migrated, []);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /cannot be relocated/);
  });

  it('migrates Claude and warns about Codex independently when both have state for the same path', () => {
    const oldPath = path.join(tmp, 'old-name');
    const newPath = path.join(tmp, 'new-name');
    writeClaudeTranscript(oldPath);
    writeCodexRollout(oldPath);
    const result = wrc.migrateEngineStateOnRename(oldPath, newPath, { claudeHome, codexHome });
    assert.equal(result.migrated.length, 1);
    assert.equal(result.migrated[0].status, 'migrated');
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /cannot be relocated/);
  });
});

// #4058: Claude names a project's folder after its path with every character
// but letters and digits turned into `-` (#4035 made TangleClaw follow that
// rule in full), so `my_app`, `my-app` and `my app` in one parent share ONE
// folder. The folder's name cannot say whose a transcript is; each file's own
// recorded `cwd` can. Before this, renaming `my_app` moved the whole shared
// folder (taking `my-app`'s history along) and renaming `my_app` -> `my-app`
// was refused as a "target directory already exists" collision with itself.
describe('names that differ only by punctuation share one Claude folder (#4058)', () => {
  /** The one folder `my_app` and `my-app` share under the fake `~/.claude`. */
  const sharedDir = (ws) => path.join(claudeHome, 'projects', transcript._encodeDir(ws));

  /** Paths of these projects, each with its folder on disk. */
  const projectsNamed = (...names) => names.map((name) => {
    fs.mkdirSync(path.join(tmp, name));
    return path.join(tmp, name);
  });

  /** Rename a project's folder on disk, then its engine state, as TangleClaw does. */
  function rename(from, to) {
    fs.renameSync(from, to);
    return wrc.migrateEngineStateOnRename(from, to, { claudeHome, codexHome });
  }

  it('detectOrphanedEngineState counts only the transcripts recorded for THIS path, never the sibling\'s in the same folder', () => {
    const [underscore, dash] = projectsNamed('my_app', 'my-app');
    assert.equal(sharedDir(underscore), sharedDir(dash), 'the fixture really does share one folder');
    writeClaudeTranscript(underscore, 'sess-underscore');
    assert.deepEqual(wrc.detectOrphanedEngineState(dash, { claudeHome, codexHome }).hasOrphanRisk, false, 'my-app has no history of its own yet');
    writeClaudeTranscript(dash, 'sess-dash');
    const u = wrc.detectOrphanedEngineState(underscore, { claudeHome, codexHome });
    const d = wrc.detectOrphanedEngineState(dash, { claudeHome, codexHome });
    assert.equal(u.orphanedPaths[0].fileCount, 1);
    assert.equal(d.orphanedPaths[0].fileCount, 1);
    assert.equal(u.orphanedPaths[0].shared, true);
  });

  it('a folder with no other project\'s transcripts still counts an unattributed file as this project\'s (unchanged from before)', () => {
    const ws = path.join(tmp, 'solo');
    writeClaudeTranscript(ws, 'sess-1');
    fs.writeFileSync(path.join(sharedDir(ws), 'sess-no-cwd.jsonl'), `${JSON.stringify({ type: 'summary' })}\n`);
    const r = wrc.detectOrphanedEngineState(ws, { claudeHome, codexHome });
    assert.equal(r.orphanedPaths[0].fileCount, 2);
    assert.equal(r.orphanedPaths[0].shared, false);
  });

  it('renaming one of the pair moves only its own transcripts (with their companion directories); the sibling keeps its history and the folder', () => {
    const [underscore, dash] = projectsNamed('my_app', 'my-app');
    const other = path.join(tmp, 'other');
    const mine = writeClaudeTranscript(underscore, 'sess-underscore');
    fs.mkdirSync(mine.slice(0, -'.jsonl'.length)); // Claude's per-session companion dir
    fs.writeFileSync(path.join(mine.slice(0, -'.jsonl'.length), 'tool-result.txt'), 'x');
    writeClaudeTranscript(dash, 'sess-dash');
    fs.writeFileSync(path.join(sharedDir(dash), 'sess-no-cwd.jsonl'), `${JSON.stringify({ type: 'summary' })}\n`);
    fs.mkdirSync(path.join(sharedDir(dash), 'memory'));

    const decision = wrc.decideWorkspaceRename(underscore, other, { claudeHome, codexHome });
    assert.deepEqual(decision, { allowed: true, requiresConfirmation: false, warning: null, autoMigratable: ['claude'] });
    const impact = wrc.inspectWorkspaceRenameImpact(underscore, other, { claudeHome, codexHome });
    assert.match(impact.migrationSteps[0], /^mkdir -p .* && mv -n .*sess-underscore\.jsonl.* .*\/$/, 'the manual step moves the file, never the shared folder');

    const result = wrc.migrateEngineStateOnRename(underscore, other, { claudeHome, codexHome });
    const targetDir = sharedDir(other);
    assert.deepEqual(result.migrated, [{ engine: 'claude', from: sharedDir(underscore), to: targetDir, status: 'migrated', files: 1 }]);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /^1 Claude Code transcript\(s\) stayed in .*sess-no-cwd\.jsonl/, 'the file that names no project is reported, not left behind silently');
    assert.equal(fs.existsSync(path.join(targetDir, 'sess-underscore.jsonl')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'sess-underscore', 'tool-result.txt')), true, 'the companion directory travelled with its transcript');
    assert.equal(fs.existsSync(path.join(sharedDir(dash), 'sess-dash.jsonl')), true, 'my-app keeps its transcript');
    assert.equal(fs.existsSync(path.join(sharedDir(dash), 'sess-no-cwd.jsonl')), true, 'an unattributed file in a shared folder is not moved on a guess');
    assert.equal(fs.existsSync(path.join(sharedDir(dash), 'memory')), true, 'the shared memory directory stays');
    // Afterwards each folder is one project's: `other`'s holds the moved
    // transcript (still recording its OLD cwd, which Claude never rewrites),
    // and the no-longer-shared folder's unattributed file now counts as
    // my-app's, as it would have before #4058.
    assert.equal(wrc.detectOrphanedEngineState(other, { claudeHome, codexHome }).orphanedPaths[0].fileCount, 1);
    assert.equal(wrc.detectOrphanedEngineState(dash, { claudeHome, codexHome }).orphanedPaths[0].fileCount, 2);
  });

  it('a transcript an earlier rename moved in (its recorded cwd is the old path) is still the folder\'s own project\'s, so a later rename takes it along', () => {
    const oldName = path.join(tmp, 'old name');
    const renamed = path.join(tmp, 'renamed');
    const later = path.join(tmp, 'later');
    writeClaudeTranscript(oldName, 'sess-1');
    assert.equal(wrc.migrateEngineStateOnRename(oldName, renamed, { claudeHome, codexHome }).migrated[0].status, 'migrated');
    const own = wrc.detectOrphanedEngineState(renamed, { claudeHome, codexHome });
    assert.equal(own.orphanedPaths[0].fileCount, 1, 'the moved transcript still says cwd "old name", and is renamed\'s all the same');
    assert.equal(own.orphanedPaths[0].shared, false);
    const again = wrc.migrateEngineStateOnRename(renamed, later, { claudeHome, codexHome });
    assert.equal(again.migrated[0].status, 'migrated');
    assert.equal(fs.existsSync(path.join(sharedDir(later), 'sess-1.jsonl')), true);
  });

  it('renaming between two names Claude spells the same is allowed with no warning, and the migration moves nothing', () => {
    const underscore = path.join(tmp, 'my_app');
    const dash = path.join(tmp, 'my-app');
    const file = writeClaudeTranscript(underscore, 'sess-1');

    const decision = wrc.decideWorkspaceRename(underscore, dash, { claudeHome, codexHome });
    assert.equal(decision.allowed, true);
    assert.equal(decision.requiresConfirmation, false);
    assert.equal(decision.warning, null);
    const impact = wrc.inspectWorkspaceRenameImpact(underscore, dash, { claudeHome, codexHome });
    assert.equal(impact.migrationSteps.length, 1, 'one folder, so nothing is in two');
    assert.match(impact.migrationSteps[0], /nothing to move/);
    assert.doesNotMatch(impact.migrationSteps[0], /^mv /);

    const result = wrc.migrateEngineStateOnRename(underscore, dash, { claudeHome, codexHome });
    assert.deepEqual(result, { migrated: [{ engine: 'claude', from: sharedDir(underscore), to: sharedDir(dash), status: 'unchanged', reason: 'the new name encodes to the same directory; nothing to move' }], warnings: [] });
    assert.equal(fs.existsSync(file), true);
  });

  it('two renames in a row, the first between two names Claude spells the same, take the whole history along', () => {
    const [underscore] = projectsNamed('my_app');
    const dash = path.join(tmp, 'my-app');
    const other = path.join(tmp, 'other');
    writeClaudeTranscript(underscore, 'sess-1');
    writeClaudeTranscript(underscore, 'sess-2');
    assert.equal(rename(underscore, dash).migrated[0].status, 'unchanged');
    writeClaudeTranscript(dash, 'sess-3');
    assert.equal(wrc.detectOrphanedEngineState(dash, { claudeHome, codexHome }).orphanedPaths[0].fileCount, 3, 'the files that still say my_app are my-app\'s now');

    const second = rename(dash, other);
    assert.deepEqual([second.migrated[0].status, second.warnings], ['migrated', []]);
    assert.deepEqual(fs.readdirSync(sharedDir(other)).sort(), ['sess-1.jsonl', 'sess-2.jsonl', 'sess-3.jsonl']);
    assert.equal(fs.existsSync(sharedDir(dash)), false);
  });

  it('files under a name that is gone stay, with a warning, while a third project shares the folder', () => {
    const [underscore, spaced] = projectsNamed('my_app', 'my app');
    const dash = path.join(tmp, 'my-app');
    const other = path.join(tmp, 'other');
    writeClaudeTranscript(underscore, 'sess-old');
    writeClaudeTranscript(spaced, 'sess-spaced');
    assert.deepEqual(rename(underscore, dash).warnings, []);
    writeClaudeTranscript(dash, 'sess-new');

    const second = rename(dash, other);
    assert.equal(second.migrated[0].files, 1);
    assert.deepEqual(fs.readdirSync(sharedDir(other)), ['sess-new.jsonl']);
    assert.deepEqual(fs.readdirSync(sharedDir(dash)).sort(), ['sess-old.jsonl', 'sess-spaced.jsonl']);
    assert.equal(second.warnings.length, 1);
    assert.match(second.warnings[0], /^1 Claude Code transcript\(s\) stayed in .*do not say which of the two they belong to/);
    assert.ok(second.warnings[0].endsWith(`&& mv -n ${shellWord(path.join(sharedDir(dash), 'sess-old.jsonl'))} ${shellWord(sharedDir(other))}/`));
  });

  it('the same warning is given when the renamed project has no transcript under its own name', () => {
    const [underscore, spaced] = projectsNamed('my_app', 'my app');
    const dash = path.join(tmp, 'my-app');
    writeClaudeTranscript(underscore, 'sess-old');
    writeClaudeTranscript(spaced, 'sess-spaced');
    rename(underscore, dash);
    const second = rename(dash, path.join(tmp, 'other'));
    assert.deepEqual([second.migrated, second.warnings.length], [[], 1]);
    assert.match(second.warnings[0], /stayed in/);
  });

  it('a file from a name spelled differently is named in the warning too, once a second project shares the folder', () => {
    const [old] = projectsNamed('old');
    const underscore = path.join(tmp, 'my_app');
    const other = path.join(tmp, 'other');
    writeClaudeTranscript(old, 'sess-old');
    assert.equal(rename(old, underscore).migrated[0].status, 'migrated');
    const [dash] = projectsNamed('my-app');
    writeClaudeTranscript(dash, 'sess-dash');
    writeClaudeTranscript(underscore, 'sess-new');

    const { warnings } = rename(underscore, other);
    assert.deepEqual(fs.readdirSync(sharedDir(other)), ['sess-new.jsonl']);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].endsWith(`&& mv -n ${shellWord(path.join(sharedDir(dash), 'sess-old.jsonl'))} ${shellWord(sharedDir(other))}/`));
  });

  it('a companion folder that could not be moved is named in the warning, and so is its command', (t) => {
    const [underscore, dash] = projectsNamed('my_app', 'my-app');
    const other = path.join(tmp, 'other');
    const companion = writeClaudeTranscript(underscore, 'sess-a').slice(0, -'.jsonl'.length);
    fs.mkdirSync(companion);
    writeClaudeTranscript(dash, 'sess-dash');
    const move = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (from === companion) throw new Error('busy');
      return move(from, to);
    });
    const { migrated, warnings } = wrc.migrateEngineStateOnRename(underscore, other, { claudeHome, codexHome });
    assert.deepEqual([migrated[0].status, migrated[0].files], ['failed', 1]);
    assert.match(warnings[0], /busy; 1 of 1 transcripts moved, one without the folder that belongs to it/);
    assert.ok(warnings[0].endsWith(`&& mv -n ${shellWord(companion)} ${shellWord(sharedDir(other))}/`));
  });

  it('a partly failed per-file move reports failed, says how many moved, and leaves a manual step for the rest (never throws)', () => {
    const [underscore, dash] = projectsNamed('my_app', 'my-app');
    const other = path.join(tmp, 'other');
    writeClaudeTranscript(underscore, 'sess-a');
    writeClaudeTranscript(underscore, 'sess-b');
    writeClaudeTranscript(dash, 'sess-dash');
    const targetDir = sharedDir(other);
    fs.mkdirSync(targetDir, { recursive: true }); // target exists -> the collision refusal still applies to a shared source
    fs.writeFileSync(path.join(targetDir, 'existing.jsonl'), 'already here');
    const collided = wrc.migrateEngineStateOnRename(underscore, other, { claudeHome, codexHome });
    assert.equal(collided.migrated[0].status, 'failed');
    assert.equal(collided.migrated[0].reason, 'target directory already exists');
    assert.match(collided.warnings[0], /mkdir -p .* && mv -n .*sess-a\.jsonl/, 'the manual step for a shared source names the files, not the folder');
    fs.rmSync(targetDir, { recursive: true, force: true });

    const projectsDir = path.join(claudeHome, 'projects');
    fs.chmodSync(projectsDir, 0o555); // mkdir of the target itself is what fails
    try {
      assert.doesNotThrow(() => {
        const result = wrc.migrateEngineStateOnRename(underscore, other, { claudeHome, codexHome });
        assert.equal(result.migrated[0].status, 'failed');
        assert.equal(result.migrated[0].files, 0);
        assert.match(result.warnings[0], /0 of 2 transcripts moved/);
        assert.match(result.warnings[0], /mv .*sess-a\.jsonl.*sess-b\.jsonl/);
      });
    } finally {
      fs.chmodSync(projectsDir, 0o755);
    }
    assert.equal(fs.existsSync(path.join(sharedDir(underscore), 'sess-a.jsonl')), true);
  });

  it('findOrphanedSibling sees a fresh my-app beside a my_app whose history sits in their shared folder', () => {
    const underscore = path.join(tmp, 'my_app');
    const dash = path.join(tmp, 'my-app');
    fs.mkdirSync(underscore);
    fs.mkdirSync(dash);
    writeClaudeTranscript(underscore, 'sess-underscore');
    const found = wrc.findOrphanedSibling(dash, [], { claudeHome, codexHome });
    assert.equal(found.hasOrphanedSibling, true, 'my-app has no history of its own; the shared folder\'s files are my_app\'s');
    assert.equal(found.sibling, underscore);
  });
});

describe('names that differ only by letter case share one Claude folder on a disk that ignores it (#4193)', () => {
  /** @type {(place: string) => boolean} The real question asked of the disk. */
  const askTheDisk = wrc._internal.ignoresLetterCase;

  afterEach(() => { wrc._internal.ignoresLetterCase = askTheDisk; });

  /**
   * Make every disk answer the same, so a test says the same thing on a Mac
   * and on a Linux machine.
   * @param {boolean} ignoresIt
   */
  const diskIgnoresCase = (ignoresIt) => { wrc._internal.ignoresLetterCase = () => ignoresIt; };

  /** The folder a project's transcripts are looked for in. */
  const folderOf = (ws) => path.join(claudeHome, 'projects', transcript._encodeDir(ws));

  /**
   * Put a transcript recorded for `cwd` into the folder named after `named`,
   * which is where a disk that ignores letter case puts it.
   * @param {string} named
   * @param {string} cwd
   * @param {string} id
   */
  function transcriptIn(named, cwd, id) {
    fs.mkdirSync(folderOf(named), { recursive: true });
    fs.writeFileSync(path.join(folderOf(named), `${id}.jsonl`), `${JSON.stringify({ type: 'message', cwd })}\n`);
  }

  /** Two projects, `My_App` and `my-app`, whose transcripts are in the one folder. */
  function sharingPair() {
    const [upper, lower] = ['My_App', 'my-app'].map((n) => path.join(tmp, n));
    for (const p of [upper, lower]) fs.mkdirSync(p);
    transcriptIn(upper, upper, 'sess-upper');
    transcriptIn(upper, lower, 'sess-lower');
    return { upper, lower };
  }

  it('renaming My_App leaves my-app\'s history where it is', () => {
    diskIgnoresCase(true);
    const { upper } = sharingPair();
    const state = wrc.detectOrphanedEngineState(upper, { claudeHome, codexHome }).orphanedPaths[0];
    assert.deepEqual([state.fileCount, state.shared], [1, true]);

    const renamed = path.join(tmp, 'other');
    fs.renameSync(upper, renamed);
    const result = wrc.migrateEngineStateOnRename(upper, renamed, { claudeHome, codexHome });
    assert.deepEqual(result, { migrated: [{ engine: 'claude', from: folderOf(upper), to: folderOf(renamed), status: 'migrated', files: 1 }], warnings: [] });
    assert.deepEqual(fs.readdirSync(folderOf(renamed)), ['sess-upper.jsonl']);
    assert.deepEqual(fs.readdirSync(folderOf(upper)), ['sess-lower.jsonl']);
  });

  it('on a disk where letter case counts, the two names are two folders, and a rename moves the whole of its own', () => {
    diskIgnoresCase(false);
    const { upper } = sharingPair();
    const state = wrc.detectOrphanedEngineState(upper, { claudeHome, codexHome }).orphanedPaths[0];
    assert.deepEqual([state.fileCount, state.shared], [2, false]);
  });

  it('renaming My_App to my-app is allowed and moves nothing: the folder already serves the new name', () => {
    diskIgnoresCase(true);
    const upper = path.join(tmp, 'My_App');
    const lower = path.join(tmp, 'my-app');
    transcriptIn(upper, upper, 'sess-1');
    fs.mkdirSync(folderOf(lower), { recursive: true }); // there on every disk, as it is where both names are one folder
    const decision = wrc.decideWorkspaceRename(upper, lower, { claudeHome, codexHome });
    assert.deepEqual([decision.allowed, decision.requiresConfirmation, decision.warning], [true, false, null]);
    assert.match(wrc.inspectWorkspaceRenameImpact(upper, lower, { claudeHome, codexHome }).migrationSteps[0], /nothing to move/);
    const result = wrc.migrateEngineStateOnRename(upper, lower, { claudeHome, codexHome });
    assert.deepEqual([result.migrated[0].status, result.warnings], ['unchanged', []]);
    assert.equal(fs.existsSync(path.join(folderOf(upper), 'sess-1.jsonl')), true);
  });

  it('a transcript of unknown origin is not said to have stayed behind when the new name is the same folder', () => {
    diskIgnoresCase(true);
    const { upper, lower } = sharingPair();
    transcriptIn(upper, path.join(tmp, 'long gone'), 'sess-unknown');
    fs.rmSync(lower, { recursive: true });
    const spaced = path.join(tmp, 'my app');
    fs.mkdirSync(spaced);
    transcriptIn(upper, spaced, 'sess-spaced');
    assert.deepEqual(wrc.migrateEngineStateOnRename(upper, lower, { claudeHome, codexHome }).warnings, []);
  });

  it('a project whose folder was renamed by hand from App to app keeps its own history, before and after a rename', () => {
    diskIgnoresCase(true);
    const stored = path.join(tmp, 'App');
    const onDisk = path.join(tmp, 'app');
    fs.mkdirSync(onDisk);
    transcriptIn(stored, onDisk, 'sess-1');
    const state = wrc.detectOrphanedEngineState(stored, { claudeHome, codexHome }).orphanedPaths[0];
    assert.deepEqual([state.fileCount, state.shared], [1, false], 'app is the same project, not another one');

    // Another project shares the folder, so only what is known to be this one's moves.
    const neighbour = path.join(tmp, 'a', 'pp');
    fs.mkdirSync(neighbour, { recursive: true });
    const nested = path.join(tmp, 'a-pp');
    transcriptIn(nested, neighbour, 'sess-neighbour');
    transcriptIn(nested, path.join(tmp, 'A-pp'), 'sess-own');
    const renamed = path.join(tmp, 'renamed');
    const result = wrc.migrateEngineStateOnRename(nested, renamed, { claudeHome, codexHome });
    assert.deepEqual([result.migrated[0].files, result.warnings], [1, []]);
    assert.deepEqual(fs.readdirSync(folderOf(renamed)), ['sess-own.jsonl']);
  });

  it('asks the disk itself, and says what a lookup in the other letter case finds', () => {
    fs.writeFileSync(path.join(tmp, 'Probe'), '');
    const finds = fs.existsSync(path.join(tmp, 'pROBE'));
    assert.equal(askTheDisk(path.join(tmp, 'Probe')), finds);
    assert.equal(askTheDisk(path.join(tmp, 'gone')), finds, 'from its neighbour, once the place itself is gone');
    fs.writeFileSync(path.join(tmp, '2026'), '');
    assert.equal(askTheDisk(path.join(tmp, '2026')), finds, 'from its neighbour, when its own name has no letter');
  });

  it('needs no listing for a place that is there: a folder may be open to enter and closed to list', (t) => {
    fs.writeFileSync(path.join(tmp, 'Probe'), '');
    t.mock.method(fs, 'readdirSync', () => { throw new Error('EACCES'); });
    t.mock.method(fs, 'lstatSync', () => ({ dev: 1, ino: 1 })); // both spellings find the same thing
    assert.equal(askTheDisk(path.join(tmp, 'Probe')), true);
    assert.equal(askTheDisk(path.join(tmp, 'gone')), false, 'and with nothing to ask about, letter case counts');
  });

  it('two names that differ only by letter case, both really there, are a disk where it counts', (t) => {
    fs.writeFileSync(path.join(tmp, 'Probe'), '');
    const real = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (p) => (path.basename(p) === 'pROBE' ? { dev: 1, ino: 2 } : real(p)));
    assert.equal(askTheDisk(path.join(tmp, 'Probe')), false);
  });

  it('answers no in a folder that is missing, empty, or has no letter in any name', () => {
    assert.equal(askTheDisk(path.join(tmp, 'missing', 'gone')), false);
    assert.equal(askTheDisk(path.join(tmp, 'gone')), false);
    fs.writeFileSync(path.join(tmp, '123'), '');
    assert.equal(askTheDisk(path.join(tmp, 'gone')), false);
    assert.equal(askTheDisk(path.join(tmp, '123')), false);
  });
});

describe('findOrphanedSibling', () => {
  it('finds nothing when the workspace itself already has engine state (not freshly renamed)', () => {
    const ws = path.join(tmp, 'ws');
    writeClaudeTranscript(ws);
    const found = wrc.findOrphanedSibling(ws, [], { claudeHome, codexHome });
    assert.equal(found.hasOrphanedSibling, false);
  });

  it('finds a single candidate sibling with orphaned state, when the workspace itself has none', () => {
    const parent = path.join(tmp, 'projects');
    fs.mkdirSync(parent, { recursive: true });
    const oldSibling = path.join(parent, 'old-name');
    const ws = path.join(parent, 'new-name');
    fs.mkdirSync(oldSibling);
    fs.mkdirSync(ws);
    writeClaudeTranscript(oldSibling);
    const found = wrc.findOrphanedSibling(ws, [], { claudeHome, codexHome });
    assert.equal(found.hasOrphanedSibling, true);
    assert.equal(found.sibling, oldSibling);
    assert.deepEqual(found.impact.affectedEngines, ['claude']);
  });

  it('never reports a sibling that is still tracked under its own name', () => {
    const parent = path.join(tmp, 'projects');
    fs.mkdirSync(parent, { recursive: true });
    const stillActive = path.join(parent, 'still-active');
    const ws = path.join(parent, 'new-name');
    fs.mkdirSync(stillActive);
    fs.mkdirSync(ws);
    writeClaudeTranscript(stillActive);
    const found = wrc.findOrphanedSibling(ws, ['still-active'], { claudeHome, codexHome });
    assert.equal(found.hasOrphanedSibling, false);
    assert.deepEqual(found.candidates, []);
  });

  it('refuses to guess between more than one candidate sibling', () => {
    const parent = path.join(tmp, 'projects');
    fs.mkdirSync(parent, { recursive: true });
    const a = path.join(parent, 'a');
    const b = path.join(parent, 'b');
    const ws = path.join(parent, 'new-name');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    fs.mkdirSync(ws);
    writeClaudeTranscript(a);
    writeClaudeTranscript(b);
    const found = wrc.findOrphanedSibling(ws, [], { claudeHome, codexHome });
    assert.equal(found.hasOrphanedSibling, false);
    assert.equal(found.sibling, null);
    assert.deepEqual(found.candidates.slice().sort(), [a, b].sort());
  });

  // A1370 addendum: the caller's own known rename history, checked directly
  // -- never guessed at by listing a directory -- so it works even when the
  // previous path has a DIFFERENT parent entirely (a cross-volume move).
  it('finds an explicitly-named previous path with orphaned state, even outside the same parent', () => {
    const elsewhere = path.join(tmp, 'elsewhere-entirely', 'old-name');
    fs.mkdirSync(elsewhere, { recursive: true });
    const ws = path.join(tmp, 'projects', 'new-name');
    fs.mkdirSync(ws, { recursive: true });
    writeClaudeTranscript(elsewhere);
    const found = wrc.findOrphanedSibling(ws, [], { claudeHome, codexHome, previousWorkspacePaths: [elsewhere] });
    assert.equal(found.hasOrphanedSibling, true);
    assert.equal(found.sibling, elsewhere);
    assert.deepEqual(found.impact.affectedEngines, ['claude']);
  });

  it('ignores a previousWorkspacePaths entry with no orphaned state', () => {
    const ws = path.join(tmp, 'ws');
    const noState = path.join(tmp, 'never-had-state');
    const found = wrc.findOrphanedSibling(ws, [], { claudeHome, codexHome, previousWorkspacePaths: [noState] });
    assert.equal(found.hasOrphanedSibling, false);
    assert.deepEqual(found.candidates, []);
  });

  it('is ambiguous (fails closed) when a previousWorkspacePaths entry AND a same-parent sibling both have state', () => {
    const parent = path.join(tmp, 'projects');
    fs.mkdirSync(parent, { recursive: true });
    const sibling = path.join(parent, 'sibling-with-state');
    const ws = path.join(parent, 'new-name');
    fs.mkdirSync(sibling);
    fs.mkdirSync(ws);
    writeClaudeTranscript(sibling);
    const elsewhere = path.join(tmp, 'elsewhere', 'old-name');
    fs.mkdirSync(elsewhere, { recursive: true });
    writeClaudeTranscript(elsewhere);
    const found = wrc.findOrphanedSibling(ws, [], { claudeHome, codexHome, previousWorkspacePaths: [elsewhere] });
    assert.equal(found.hasOrphanedSibling, false);
    assert.deepEqual(found.candidates.slice().sort(), [elsewhere, sibling].sort());
  });

  it('never reports the workspace\'s own current path back to itself via previousWorkspacePaths', () => {
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const found = wrc.findOrphanedSibling(ws, [], { claudeHome, codexHome, previousWorkspacePaths: [ws] });
    assert.equal(found.hasOrphanedSibling, false);
    assert.deepEqual(found.candidates, []);
  });
});

describe('orphanedSiblingWarningFor', () => {
  it('is null when nothing was found', () => {
    assert.equal(wrc.orphanedSiblingWarningFor({ hasOrphanedSibling: false }, '/ws'), null);
  });

  it('names the sibling and its affected engines', () => {
    const parent = path.join(tmp, 'projects');
    fs.mkdirSync(parent, { recursive: true });
    const oldSibling = path.join(parent, 'old-name');
    const ws = path.join(parent, 'new-name');
    fs.mkdirSync(oldSibling);
    fs.mkdirSync(ws);
    writeClaudeTranscript(oldSibling);
    const found = wrc.findOrphanedSibling(ws, [], { claudeHome, codexHome });
    const note = wrc.orphanedSiblingWarningFor(found, ws);
    assert.match(note, /NOTE/);
    assert.ok(note.includes('old-name'));
    assert.match(note, /claude/);
  });
});
