'use strict';

/**
 * #3702: `lib/folder-trust.js` writes an engine's own folder-trust store.
 * Every test here points the writers at a throwaway home (`homedir` and an
 * `env` with no CLAUDE_CONFIG_DIR/CODEX_HOME of the host's) so nothing ever
 * reads or writes the real `~/.claude.json` or `~/.codex/config.toml`.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const folderTrust = require('../lib/folder-trust');

let home;
let project;
/** Deps that confine every writer to this test's own home. @returns {object} */
const deps = (extra = {}) => ({ homedir: () => home, env: {}, ...extra });

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-folder-trust-home-')));
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-folder-trust-proj-')));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

describe('store locations', () => {
  it('reads Claude at ~/.claude.json, or $CLAUDE_CONFIG_DIR/.claude.json when that is set', () => {
    assert.equal(folderTrust.claudeConfigPath(deps()), path.join(home, '.claude.json'));
    assert.equal(folderTrust.claudeConfigPath(deps({ env: { CLAUDE_CONFIG_DIR: '/x/cfg' } })), '/x/cfg/.claude.json');
  });

  it('reads Codex at ~/.codex/config.toml, or $CODEX_HOME/config.toml when that is set', () => {
    assert.equal(folderTrust.codexConfigPath(deps()), path.join(home, '.codex', 'config.toml'));
    assert.equal(folderTrust.codexConfigPath(deps({ env: { CODEX_HOME: '/x/codex' } })), '/x/codex/config.toml');
  });
});

describe('ensureClaudeFolderTrust', () => {
  const file = () => path.join(home, '.claude.json');
  const write = (obj, trailing = '') => fs.writeFileSync(file(), JSON.stringify(obj, null, 2) + trailing, { mode: 0o644 });
  const read = () => JSON.parse(fs.readFileSync(file(), 'utf8'));

  it('sets hasTrustDialogAccepted on the folder and keeps every other key, project and top-level setting', () => {
    write({ numStartups: 7, projects: { '/other': { allowedTools: ['x'], hasTrustDialogAccepted: false } }, theme: 'dark' });
    const r = folderTrust.ensureClaudeFolderTrust(project, deps());
    assert.deepEqual({ ...r }, { written: true, reason: 'seeded', store: file() });
    assert.deepEqual(read(), {
      numStartups: 7,
      projects: { '/other': { allowedTools: ['x'], hasTrustDialogAccepted: false }, [project]: { hasTrustDialogAccepted: true } },
      theme: 'dark'
    });
  });

  it('turns an existing entry\'s false into true and keeps its other keys', () => {
    write({ projects: { [project]: { allowedTools: ['Bash'], hasTrustDialogAccepted: false, history: [1] } } });
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps()).written, true);
    assert.deepEqual(read().projects[project], { allowedTools: ['Bash'], hasTrustDialogAccepted: true, history: [1] });
  });

  it('writes two-space JSON, with a trailing newline only when the original had one, and keeps the file\'s permission bits', () => {
    write({ projects: {} });
    fs.chmodSync(file(), 0o600);
    folderTrust.ensureClaudeFolderTrust(project, deps());
    const text = fs.readFileSync(file(), 'utf8');
    assert.ok(text.startsWith('{\n  "projects"'));
    assert.equal(text.endsWith('\n'), false);
    assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
    fs.rmSync(file());
    write({ projects: {} }, '\n');
    folderTrust.ensureClaudeFolderTrust(project, deps());
    assert.equal(fs.readFileSync(file(), 'utf8').endsWith('}\n'), true);
  });

  it('leaves an already-trusted folder alone, byte for byte', () => {
    write({ projects: { [project]: { hasTrustDialogAccepted: true } } });
    const before = fs.readFileSync(file(), 'utf8');
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps()).reason, 'already-trusted');
    assert.equal(fs.readFileSync(file(), 'utf8'), before);
  });

  it('never creates the file: an engine that has never run here is left to its own first run', () => {
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps()).reason, 'no-store');
    assert.equal(fs.existsSync(file()), false);
  });

  it('writes nothing to a file it cannot parse, or whose shape it does not recognise', () => {
    for (const [text, reason] of [['{ not json', 'unparseable'], ['[1,2]', 'unexpected-shape'], ['{"projects": []}', 'unexpected-shape'],
      [JSON.stringify({ projects: { [project]: 'yes' } }), 'unexpected-shape']]) {
      fs.writeFileSync(file(), text);
      assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps()).reason, reason, text);
      assert.equal(fs.readFileSync(file(), 'utf8'), text, `${text} is untouched`);
    }
  });

  it('keys the entry by the resolved folder, the working directory the engine will see', () => {
    write({ projects: {} });
    const link = path.join(home, 'link-to-project');
    fs.symlinkSync(project, link);
    folderTrust.ensureClaudeFolderTrust(link, deps());
    assert.deepEqual(Object.keys(read().projects), [project]);
  });

  it('writes through a symlinked config to its target, leaving the link in place', () => {
    const real = path.join(home, 'dotfiles-claude.json');
    fs.writeFileSync(real, JSON.stringify({ projects: {} }));
    fs.symlinkSync(real, file());
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps()).written, true);
    assert.equal(fs.lstatSync(file()).isSymbolicLink(), true);
    assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).projects[project].hasTrustDialogAccepted, true);
  });

  it('redoes the merge once on what a concurrent writer left, and gives up if it changes again', () => {
    write({ projects: {} });
    let reads = 0;
    const racing = deps({
      readFile: (f) => {
        reads += 1;
        // Claude Code rewrites the file between this writer's read and its check, once.
        if (reads === 2) fs.writeFileSync(f, JSON.stringify({ projects: {}, written: 'by claude' }, null, 2));
        return fs.readFileSync(f, 'utf8');
      }
    });
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, racing).written, true);
    assert.equal(read().written, 'by claude', 'the concurrent write was kept');
    assert.equal(read().projects[project].hasTrustDialogAccepted, true);

    write({ projects: {} });
    let n = 0;
    const alwaysRacing = deps({ readFile: (f) => { n += 1; if (n % 2 === 0) fs.writeFileSync(f, JSON.stringify({ projects: {}, n })); return fs.readFileSync(f, 'utf8'); } });
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, alwaysRacing).reason, 'changed-during-write');
  });

  it('leaves no temporary file behind when the rename fails, and reports it', () => {
    write({ projects: {} });
    const before = fs.readFileSync(file(), 'utf8');
    const r = folderTrust.ensureClaudeFolderTrust(project, deps({ rename: () => { throw new Error('EXDEV'); } }));
    assert.equal(r.reason, 'write-failed');
    assert.equal(fs.readFileSync(file(), 'utf8'), before);
    assert.deepEqual(fs.readdirSync(home).filter((n) => n.endsWith('.tmp')), []);
  });

  it('honours CLAUDE_CONFIG_DIR', () => {
    const cfg = path.join(home, 'cfg');
    fs.mkdirSync(cfg);
    fs.writeFileSync(path.join(cfg, '.claude.json'), '{}');
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps({ env: { CLAUDE_CONFIG_DIR: cfg } })).written, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, '.claude.json'), 'utf8')).projects[project].hasTrustDialogAccepted, true);
  });
});

describe('ensureCodexFolderTrust', () => {
  const dir = () => path.join(home, '.codex');
  const file = () => path.join(dir(), 'config.toml');
  const write = (text) => { fs.mkdirSync(dir(), { recursive: true }); fs.writeFileSync(file(), text, { mode: 0o600 }); };

  it('appends a trusted [projects."<folder>"] table and leaves every existing byte as it was', () => {
    const original = 'model = "gpt-5.6-sol"\n\n[projects."/Users/someone"]\ntrust_level = "trusted"\n';
    write(original);
    const r = folderTrust.ensureCodexFolderTrust(project, deps());
    assert.deepEqual({ ...r }, { written: true, reason: 'seeded', store: file() });
    assert.equal(fs.readFileSync(file(), 'utf8'), `${original}\n[projects."${project}"]\ntrust_level = "trusted"\n`);
    assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
  });

  it('adds the missing newline before the new table when the file did not end in one', () => {
    write('model = "x"');
    folderTrust.ensureCodexFolderTrust(project, deps());
    assert.equal(fs.readFileSync(file(), 'utf8'), `model = "x"\n\n[projects."${project}"]\ntrust_level = "trusted"\n`);
  });

  it('never overrides an entry the operator already has for the folder, trusted or not, in either quote style', () => {
    for (const text of [`[projects."${project}"]\ntrust_level = "untrusted"\n`, `[projects.'${project}']\ntrust_level = "untrusted"\n`,
      `[mcp_servers.x]\ncwd = "${project}"\n`]) {
      write(text);
      assert.equal(folderTrust.ensureCodexFolderTrust(project, deps()).reason, 'entry-exists', text);
      assert.equal(fs.readFileSync(file(), 'utf8'), text);
    }
  });

  it('a trusted parent folder is not this folder: the folder still gets its own entry', () => {
    write(`[projects."${path.dirname(project)}"]\ntrust_level = "trusted"\n`);
    assert.equal(folderTrust.ensureCodexFolderTrust(project, deps()).written, true);
  });

  it('writes nothing where an appended table could collide: projects assigned as a value, or an unclosed multi-line string', () => {
    for (const text of ['projects = { }\n', '  projects = {"/a" = { trust_level = "trusted" }}\n', 'notes = """\nunfinished\n', "notes = '''\nunfinished\n"]) {
      write(text);
      assert.equal(folderTrust.ensureCodexFolderTrust(project, deps()).reason, 'unexpected-shape', text);
      assert.equal(fs.readFileSync(file(), 'utf8'), text);
    }
  });

  it('never creates the file, and honours CODEX_HOME', () => {
    assert.equal(folderTrust.ensureCodexFolderTrust(project, deps()).reason, 'no-store');
    assert.equal(fs.existsSync(file()), false);
    const codexHome = path.join(home, 'alt-codex');
    fs.mkdirSync(codexHome);
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '');
    assert.equal(folderTrust.ensureCodexFolderTrust(project, deps({ env: { CODEX_HOME: codexHome } })).written, true);
    assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), `[projects."${project}"]\ntrust_level = "trusted"\n`);
  });

  it('escapes a backslash or double quote in the folder name in the TOML key', () => {
    const odd = path.join(project, 'we"ird\\name');
    fs.mkdirSync(odd);
    write('');
    folderTrust.ensureCodexFolderTrust(odd, deps());
    assert.match(fs.readFileSync(file(), 'utf8'), /\[projects\."[^\n]*we\\"ird\\\\name"\]\ntrust_level = "trusted"\n$/);
  });

  it('gives up rather than overwrite a write that landed between its read and its rename', () => {
    write('a = 1\n');
    let reads = 0;
    const racing = deps({ readFile: (f) => { reads += 1; if (reads === 2) fs.writeFileSync(f, 'a = 2\n'); return fs.readFileSync(f, 'utf8'); } });
    assert.equal(folderTrust.ensureCodexFolderTrust(project, racing).reason, 'changed-during-write');
    assert.equal(fs.readFileSync(file(), 'utf8'), 'a = 2\n');
  });
});

describe('test isolation: no test can write the real stores of the machine running it', () => {
  it('refuses under the test runner unless the caller pointed the writer at a home or env of its own', () => {
    assert.equal(folderTrust.refusesHostStoreUnderTest({}, { NODE_TEST_CONTEXT: 'child-v8' }), true);
    assert.equal(folderTrust.refusesHostStoreUnderTest({ homedir: () => '/t' }, { NODE_TEST_CONTEXT: 'child-v8' }), false);
    assert.equal(folderTrust.refusesHostStoreUnderTest({ env: {} }, { NODE_TEST_CONTEXT: 'child-v8' }), false);
    assert.equal(folderTrust.refusesHostStoreUnderTest({}, {}), false, 'a real launch, outside the test runner, is never refused');
  });

  it('a writer called with no seams under the test runner answers test-isolation and reads nothing', (t) => {
    if (!process.env.NODE_TEST_CONTEXT) return t.skip('only meaningful under `node --test`; run bare, this would reach the real home');
    let touched = false;
    const spy = { readFile: () => { touched = true; return '{}'; }, writeFile: () => { touched = true; }, rename: () => { touched = true; } };
    // Seams that are NOT a home or an env: the guard still applies, and proves nothing was read or written.
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, spy).reason, 'test-isolation');
    assert.equal(folderTrust.ensureCodexFolderTrust(project, spy).reason, 'test-isolation');
    assert.equal(touched, false);
  });
});

describe('ensureFolderTrust', () => {
  it('writes for Claude and Codex only; any other engine is left to its own dialog', () => {
    assert.deepEqual(Object.keys(folderTrust.WRITERS).sort(), ['claude', 'codex']);
    for (const engine of ['antigravity', 'gemini', 'grok', 'aider', '__proto__', 'constructor']) {
      assert.deepEqual({ ...folderTrust.ensureFolderTrust(engine, project, deps()) }, { written: false, reason: 'no-writer', store: null }, engine);
    }
    fs.writeFileSync(path.join(home, '.claude.json'), '{}');
    assert.equal(folderTrust.ensureFolderTrust('claude', project, deps()).written, true);
  });
});
