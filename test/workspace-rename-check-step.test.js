'use strict';

/*
 * The command lib/workspace-rename-check.js prints when it can't move a
 * project's Claude history itself (#4193), run through /bin/sh as a reader
 * would paste it. A file of its own, because starting a process makes a test
 * file large, and the other tests of that module are small.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wrc = require('../lib/workspace-rename-check');
const transcript = require('../lib/transcript');

describe('the manual step, followed as printed, when the target folder already exists (#4193)', () => {
  let tmp;
  let claudeHome;
  let codexHome;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-rename-step-'));
    claudeHome = path.join(tmp, 'claude-home');
    codexHome = path.join(tmp, 'codex-home');
  });

  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  /** The folder a project's transcripts are looked for in. */
  const folderOf = (ws) => path.join(claudeHome, 'projects', transcript._encodeDir(ws));

  /**
   * Put a transcript recorded for a project into its folder.
   * @param {string} ws
   * @param {string} id
   */
  function writeClaudeTranscript(ws, id) {
    fs.mkdirSync(folderOf(ws), { recursive: true });
    fs.writeFileSync(path.join(folderOf(ws), `${id}.jsonl`), `${JSON.stringify({ type: 'message', cwd: ws })}\n`);
  }

  /**
   * Two projects whose folders both exist, the first with a transcript and its companion folder.
   * @returns {{from: string, to: string}}
   */
  function bothThere() {
    const from = path.join(tmp, "it's $HOME");
    const to = path.join(tmp, 'taken');
    writeClaudeTranscript(from, 'sess-from');
    fs.mkdirSync(path.join(folderOf(from), 'sess-from'));
    writeClaudeTranscript(to, 'sess-to');
    return { from, to };
  }

  /** Put a note into the memory folder Claude keeps beside a project's transcripts. */
  const remember = (ws, text) => {
    fs.mkdirSync(path.join(folderOf(ws), 'memory'), { recursive: true });
    fs.writeFileSync(path.join(folderOf(ws), 'memory', 'MEMORY.md'), text);
  };

  /** Run the command a warning ends with, or a printed step, as the reader would paste it. */
  const follow = (step) => spawnSync('/bin/sh', ['-c', step], { encoding: 'utf8' });

  it('puts the history where it is looked for, not one folder deeper, and takes the memory along', () => {
    const { from, to } = bothThere();
    remember(from, 'of from');
    const decision = wrc.decideWorkspaceRename(from, to, { claudeHome, codexHome });
    assert.equal(decision.allowed, false);
    const { migrationSteps } = wrc.inspectWorkspaceRenameImpact(from, to, { claudeHome, codexHome });
    assert.equal(migrationSteps.length, 1, 'nothing clashes, so there is nothing to add');
    assert.ok(decision.warning.includes(migrationSteps[0]));

    const run = follow(migrationSteps[0]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(fs.readdirSync(folderOf(to)).sort(), ['memory', 'sess-from', 'sess-from.jsonl', 'sess-to.jsonl']);
    assert.deepEqual(fs.readdirSync(folderOf(from)), []);
    assert.equal(wrc.decideWorkspaceRename(from, to, { claudeHome, codexHome }).allowed, true, 'and the rename goes through now');
  });

  it('never writes over what the target holds, and says what stays behind, before a rename and after', () => {
    const { from, to } = bothThere();
    remember(from, 'of from');
    remember(to, 'of to');
    const stays = `Both folders hold memory: the command leaves that in ${folderOf(from)}, for you to merge by hand.`;
    const before = wrc.inspectWorkspaceRenameImpact(from, to, { claudeHome, codexHome });
    assert.equal(before.migrationSteps[1], stays);
    assert.ok(wrc.decideWorkspaceRename(from, to, { claudeHome, codexHome }).warning.includes(stays));

    const [warning] = wrc.migrateEngineStateOnRename(from, to, { claudeHome, codexHome }).warnings;
    assert.ok(warning.includes(`${stays} Resolve manually: `), warning);
    follow(warning.slice(warning.indexOf('Resolve manually: ') + 'Resolve manually: '.length));
    assert.deepEqual(fs.readdirSync(folderOf(to)).sort(), ['memory', 'sess-from', 'sess-from.jsonl', 'sess-to.jsonl']);
    assert.deepEqual(fs.readdirSync(path.join(folderOf(to), 'memory')), ['MEMORY.md']);
    assert.equal(fs.readFileSync(path.join(folderOf(to), 'memory', 'MEMORY.md'), 'utf8'), 'of to');
    assert.equal(fs.readFileSync(path.join(folderOf(from), 'memory', 'MEMORY.md'), 'utf8'), 'of from');
  });

  it('says nothing of the kind for a folder two projects share: there the step moves the transcripts alone', () => {
    const [underscore, dash, taken] = ['my_app', 'my-app', 'taken'].map((n) => path.join(tmp, n));
    for (const p of [underscore, dash]) fs.mkdirSync(p);
    writeClaudeTranscript(underscore, 'sess-underscore');
    writeClaudeTranscript(dash, 'sess-dash');
    remember(dash, 'shared');
    writeClaudeTranscript(taken, 'sess-taken');
    remember(taken, 'of taken');
    const { migrationSteps } = wrc.inspectWorkspaceRenameImpact(underscore, taken, { claudeHome, codexHome });
    assert.equal(migrationSteps.length, 1);
    const [warning] = wrc.migrateEngineStateOnRename(underscore, taken, { claudeHome, codexHome }).warnings;
    assert.doesNotMatch(warning, /Both folders hold/);
    assert.equal(follow(migrationSteps[0]).status, 0);
    assert.deepEqual(fs.readdirSync(folderOf(taken)).sort(), ['memory', 'sess-taken.jsonl', 'sess-underscore.jsonl']);
    assert.deepEqual(fs.readdirSync(folderOf(dash)).sort(), ['memory', 'sess-dash.jsonl']);
  });
});
