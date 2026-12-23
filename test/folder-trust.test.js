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
const startupDialog = require('../lib/startup-dialog');
const projects = require('../lib/projects');
const store = require('../lib/store');
const { setLevel } = require('../lib/logger');

setLevel('error');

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

  it('reads Grok folder trust at ~/.grok/trusted_folders.toml', () => {
    assert.equal(folderTrust.grokTrustPath(deps()), path.join(home, '.grok', 'trusted_folders.toml'));
  });

  it('reads Antigravity folder trust at ~/.gemini/trustedFolders.json', () => {
    assert.equal(folderTrust.antigravityTrustPath(deps()), path.join(home, '.gemini', 'trustedFolders.json'));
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

  it('never overrides an explicit untrusted decision: an entry saying false is left byte for byte (PRR-A/PRR-B R1 BLOCKING 1)', () => {
    write({ projects: { [project]: { allowedTools: ['Bash'], hasTrustDialogAccepted: false, note: 'operator denied' } } });
    const before = fs.readFileSync(file(), 'utf8');
    const r = folderTrust.ensureClaudeFolderTrust(project, deps());
    assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'entry-exists' });
    assert.equal(fs.readFileSync(file(), 'utf8'), before);
  });

  it('leaves any other existing entry for the folder alone too, whatever it holds', () => {
    for (const entry of [{ allowedTools: [] }, { hasTrustDialogAccepted: 'yes' }, 'yes', null]) {
      write({ projects: { [project]: entry } });
      const before = fs.readFileSync(file(), 'utf8');
      assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps()).reason, 'entry-exists', JSON.stringify(entry));
      assert.equal(fs.readFileSync(file(), 'utf8'), before);
    }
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
    for (const [text, reason] of [['{ not json', 'unparseable'], ['[1,2]', 'unexpected-shape'], ['{"projects": []}', 'unexpected-shape']]) {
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

  it('writes nothing when the file changes after it was read, up to the last check before the rename (PRR-A WARNING / PRR-B R1 BLOCKING 4)', () => {
    write({ projects: {} });
    const racing = deps({
      // Claude Code rewrites its file while this writer's temporary file is being written: after the read, before the check.
      writeFile: (f, text, opts) => { fs.writeFileSync(f, text, opts); fs.writeFileSync(file(), JSON.stringify({ projects: {}, written: 'by claude' }, null, 2)); }
    });
    const r = folderTrust.ensureClaudeFolderTrust(project, racing);
    assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'changed-during-write' });
    assert.deepEqual(read(), { projects: {}, written: 'by claude' }, 'the concurrent write stands, untouched');
    assert.deepEqual(fs.readdirSync(home).filter((n) => n.endsWith('.tmp') || n.endsWith('.tangleclaw-lock')), [], 'no temporary file or lock is left');
  });

  it('pins the symlink target it read: a link retargeted mid-update writes neither the old target nor the new one (PRR-B R1 BLOCKING 4)', () => {
    const a = path.join(home, 'target-a.json');
    const b = path.join(home, 'target-b.json');
    fs.writeFileSync(a, JSON.stringify({ projects: {}, which: 'a' }));
    fs.writeFileSync(b, JSON.stringify({ projects: {}, which: 'b' }));
    fs.symlinkSync(a, file());
    const before = { a: fs.readFileSync(a, 'utf8'), b: fs.readFileSync(b, 'utf8') };
    let swapped = false;
    const retargeting = deps({
      readFile: (f) => {
        const text = fs.readFileSync(f, 'utf8');
        if (!swapped) { swapped = true; fs.unlinkSync(file()); fs.symlinkSync(b, file()); }
        return text;
      }
    });
    const r = folderTrust.ensureClaudeFolderTrust(project, retargeting);
    assert.equal(r.reason, 'changed-during-write');
    assert.equal(fs.readFileSync(a, 'utf8'), before.a, 'the target that was read is unchanged');
    assert.equal(fs.readFileSync(b, 'utf8'), before.b, 'the new target never receives content validated from the old one');
  });

  it('keeps TangleClaw\'s own writers apart with a token-owned lockfile beside the store, released after every outcome', () => {
    write({ projects: {} });
    const lock = `${file()}.tangleclaw-lock`;
    let seenToken = null;
    const peek = deps({ readFile: (f) => { if (f === file() && fs.existsSync(lock)) seenToken = fs.readFileSync(lock, 'utf8'); return fs.readFileSync(f, 'utf8'); } });
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, peek).written, true);
    assert.match(seenToken, new RegExp(`^${process.pid}-[0-9a-f]{16}$`), 'the lock holds this attempt\'s own pid-and-random token while held');
    assert.equal(fs.existsSync(lock), false, 'released after a write');

    write({ projects: { [project]: { hasTrustDialogAccepted: false } } });
    folderTrust.ensureClaudeFolderTrust(project, deps());
    assert.equal(fs.existsSync(lock), false, 'released after a refusal');
  });

  it('never removes another writer\'s lock, fresh or stale: an existing lock fails closed (PRR-B R2)', () => {
    write({ projects: {} });
    const lock = `${file()}.tangleclaw-lock`;
    fs.writeFileSync(lock, '4242-feedfacecafebeef');
    const before = fs.readFileSync(file(), 'utf8');
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps()).reason, 'locked');
    // Older than STALE_LOCK_MS: reported, but still not removed -- deleting it races a writer that takes a fresh one.
    const old = (Date.now() - folderTrust.STALE_LOCK_MS - 5000) / 1000;
    fs.utimesSync(lock, old, old);
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps()).reason, 'stale-lock');
    assert.equal(fs.readFileSync(lock, 'utf8'), '4242-feedfacecafebeef', 'the other writer\'s lock is untouched');
    assert.equal(fs.readFileSync(file(), 'utf8'), before, 'nothing was written');
  });

  it('releases only a lock that still holds its own token: a lock replaced mid-update is left alone', () => {
    write({ projects: {} });
    const lock = `${file()}.tangleclaw-lock`;
    const swapping = deps({
      readFile: (f) => {
        // While this writer holds the lock, something replaces it with another writer's token.
        if (f === file() && fs.existsSync(lock) && !fs.readFileSync(lock, 'utf8').startsWith('other-')) fs.writeFileSync(lock, 'other-writer-token');
        return fs.readFileSync(f, 'utf8');
      }
    });
    folderTrust.ensureClaudeFolderTrust(project, swapping);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'other-writer-token', 'the release never deletes a lock it no longer owns');
  });

  it('two writers at once: the second finds the lock held and writes nothing', () => {
    write({ projects: {} });
    let inner = null;
    const first = deps({
      readFile: (f) => {
        if (inner === null) inner = folderTrust.ensureClaudeFolderTrust(path.join(project, 'nested-not-real'), deps());
        return fs.readFileSync(f, 'utf8');
      }
    });
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, first).written, true);
    assert.equal(inner.reason, 'locked');
    assert.deepEqual(Object.keys(read().projects), [project]);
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

  it('writes nothing to TOML it cannot vouch for: unclosed brackets, strings, headers, or a broken line (PRR-B R1 BLOCKING 3)', () => {
    for (const text of ['broken = [\n', 'broken = [1, 2\n', 'a = "unterminated\n', "a = 'unterminated\n", '[unclosed\n', '[[unclosed]\n',
      'just words\n', 'a = \n', 'a = 1 2\n', 'a = { b = 1\n', 'a = 01\n', '= 1\n', 'a = "bad \\q escape"\n']) {
      write(text);
      const r = folderTrust.ensureCodexFolderTrust(project, deps());
      assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'unexpected-shape' }, JSON.stringify(text));
      assert.equal(fs.readFileSync(file(), 'utf8'), text);
    }
  });

  it('writes nothing to TOML that defines anything twice: duplicate keys, repeated headers, and their aliases (PRR-A R2 BLOCKING 1)', () => {
    const invalid = {
      'duplicate key': 'model = "a"\nmodel = "b"\n',
      'duplicate key, quoted alias': 'model = "a"\n"model" = "b"\n',
      'duplicate key, escaped alias': 'ab = 1\n"a\\u0062" = 2\n',
      'duplicate key in a table': '[profile]\na = 1\na = 2\n',
      'repeated [table] header': '[profile]\na = 1\n[profile]\nb = 2\n',
      'repeated header, quoted alias': "[profile]\n['profile']\n",
      'header over a dotted-key table': 'a.b = 1\n[a]\n',
      'dotted key into a value': 'a = 1\na.b = 2\n',
      'dotted key into an explicit table': '[a.b]\nx = 1\n[a]\nb.y = 2\n',
      'header under a value': 'a = 1\n[a.b]\n',
      '[[array]] over a table': '[a]\n[[a]]\n',
      'table over an [[array]]': '[[a]]\n[a]\n',
      'duplicate key in an inline table': 't = { x = 1, x = 2 }\n',
      'projects as a value': 'projects = 1\n',
      'projects as an array of tables': '[[projects]]\nx = 1\n',
      'projects made by dotted keys': 'projects.x = 1\n'
    };
    for (const [label, text] of Object.entries(invalid)) {
      write(text);
      const r = folderTrust.ensureCodexFolderTrust(project, deps());
      assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'unexpected-shape' }, label);
      assert.equal(fs.readFileSync(file(), 'utf8'), text, `${label}: untouched`);
    }
  });

  it('still accepts what TOML allows: [[array]] elements redefining their sub-tables, an implicit table made explicit, dotted keys, and an existing [projects] table', () => {
    const valid = {
      '[[array]] elements': '[[p]]\nname = "a"\n[p.sub]\nx = 1\n[[p]]\nname = "b"\n[p.sub]\nx = 2\n',
      'implicit then explicit': '[a.b]\nx = 1\n[a]\ny = 2\n',
      'dotted keys in a table': '[a]\nb.c = 1\nb.d = 2\nd.e = 3\n',
      '[projects] with inline entries': '[projects]\n"/x" = { trust_level = "trusted" }\n',
      'other projects tables': '[projects."/Users/x"]\ntrust_level = "trusted"\n[projects."/Users/y"]\ntrust_level = "untrusted"\n'
    };
    for (const [label, text] of Object.entries(valid)) {
      write(text);
      assert.equal(folderTrust.ensureCodexFolderTrust(project, deps()).written, true, label);
      assert.ok(fs.readFileSync(file(), 'utf8').endsWith(`[projects."${project}"]\ntrust_level = "trusted"\n`), label);
    }
  });

  it('writes nothing to a date or time that cannot exist, or to a key that is "projects" spelled with escapes (PRR-B R2)', () => {
    for (const text of ['when = 2026-99-99\n', 'when = 2026-13-01\n', 'when = 2026-02-29\n', 'when = 2026-04-31\n', 'when = 2026-01-00\n',
      'when = 2026-01-01T24:00:00Z\n', 'when = 2026-01-01T23:60:00Z\n', 'when = 2026-01-01T23:59:61Z\n', 't = 25:00:00\n',
      'when = 2026-01-01T00:00:00+24:00\n', '"projec\\u0074s" = {}\n', '"projec\\U00000074s" = {}\n', '"\\u0070rojects".x = 1\n']) {
      write(text);
      const r = folderTrust.ensureCodexFolderTrust(project, deps());
      assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'unexpected-shape' }, JSON.stringify(text));
      assert.equal(fs.readFileSync(file(), 'utf8'), text);
    }
    for (const text of ['when = 2024-02-29\n', 'when = 2000-02-29T12:00:00-07:00\n', 'when = 2026-12-31T23:59:60Z\n', 't = 23:59:59.999\n']) {
      write(text);
      assert.equal(folderTrust.ensureCodexFolderTrust(project, deps()).written, true, JSON.stringify(text));
    }
  });

  it('writes nothing to a date carrying an offset without a time, an escape that names no Unicode scalar, or a broken line continuation (PRR-B R3b)', () => {
    const invalid = {
      'date-only with Z': 'when = 2026-12-13Z\n',
      'date-only with an offset': 'when = 2026-12-13+01:00\n',
      'surrogate escape in a value': 'x = "\\uD800"\n',
      'surrogate escape in a key': '"\\uD800" = 1\n',
      'escape past U+10FFFF': 'x = "\\U00110000"\n',
      'line-ending backslash with content after it': 'm = """a \\   b"""\n',
      'bare carriage return in a multi-line string': 'm = """a\rb"""\n'
    };
    for (const [label, text] of Object.entries(invalid)) {
      write(text);
      const r = folderTrust.ensureCodexFolderTrust(project, deps());
      assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'unexpected-shape' }, label);
      assert.equal(fs.readFileSync(file(), 'utf8'), text, `${label}: untouched`);
    }
    const valid = {
      'line-ending backslash': 'm = """a \\  \n   b"""\n',
      'line-ending backslash before CRLF': 'm = """a \\\r\n b"""\r\n',
      'CRLF inside a multi-line string': 'm = """a\r\nb"""\n',
      'scalar escapes': 'x = "\\u00e9\\U0001F600\\uFFFD"\n',
      'date-time with Z and with an offset': 'a = 2026-12-13T01:02:03Z\nb = 2026-12-13 01:02:03+01:00\n'
    };
    for (const [label, text] of Object.entries(valid)) {
      write(text);
      assert.equal(folderTrust.ensureCodexFolderTrust(project, deps()).written, true, label);
    }
  });

  it('writes nothing where a line-ending backslash\'s trailing whitespace holds a bare carriage return (Arc R-Gate B1)', () => {
    for (const [label, text] of [['LF then a bare CR', 'm = """a \\\n\rb"""\n'], ['CRLF then a bare CR', 'm = """a \\\r\n\rb"""\n'],
      ['blank lines then a bare CR', 'm = """a \\\n  \n\r  b"""\n']]) {
      write(text);
      const r = folderTrust.ensureCodexFolderTrust(project, deps());
      assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'unexpected-shape' }, label);
      assert.equal(fs.readFileSync(file(), 'utf8'), text, `${label}: untouched`);
    }
    for (const [label, text] of [['CRLF continuation over CRLF blank lines', 'm = """a \\\r\n\r\n  b"""\r\n'], ['LF continuation over blank lines', 'm = """a \\\n\n \t\n b"""\n']]) {
      write(text);
      assert.equal(folderTrust.ensureCodexFolderTrust(project, deps()).written, true, label);
    }
  });

  it('accepts the TOML Codex writes: comments, headers, every string kind, numbers, dates, multi-line arrays and inline tables', () => {
    const text = [
      '# Codex config', 'model = "gpt-5.6-sol"  # trailing comment', "approval = 'on-request'", 'n = 1_000', 'f = -3.5e2', 'h = 0xff', 'ok = true',
      'when = 1979-05-27 07:32:00Z', 'at = 07:32:00', 'notes = """', 'two', 'lines"""', "raw = '''", "x'''",
      'list = [', '  "a", # one', '  "b",', ']', 'inline = { a = 1, "b c" = [1, 2] }', '',
      '[mcp_servers.docs]', 'command = "npx"', 'args = ["-y", "server"]', '', '[[profiles]]', 'name = "x"', '',
      '[projects."/Users/someone"]', 'trust_level = "trusted"', ''
    ].join('\n');
    write(text);
    assert.equal(folderTrust.ensureCodexFolderTrust(project, deps()).written, true);
    assert.equal(fs.readFileSync(file(), 'utf8'), `${text}\n[projects."${project}"]\ntrust_level = "trusted"\n`);
  });

  it('refuses a folder whose path holds a control character, which a TOML key cannot carry as written', () => {
    write('');
    for (const name of ['new\nline', 'tab\there']) {
      const odd = path.join(project, name);
      fs.mkdirSync(odd);
      assert.equal(folderTrust.ensureCodexFolderTrust(odd, deps()).reason, 'unsupported-path', JSON.stringify(name));
    }
    assert.equal(fs.readFileSync(file(), 'utf8'), '');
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

describe('ensureAntigravityFolderTrust', () => {
  const file = () => path.join(home, '.gemini', 'trustedFolders.json');
  const write = (value, trailing = '\n') => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(value, null, 2) + trailing);
  };

  it('creates the trust-only store and preserves unrelated entries when appending', () => {
    assert.equal(folderTrust.ensureAntigravityFolderTrust(project, deps()).written, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file(), 'utf8')), { [project]: 'TRUST_FOLDER' });
    assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
    fs.rmSync(file());
    write({ '/other': 'TRUST_FOLDER', setting: 'kept' });
    assert.equal(folderTrust.ensureAntigravityFolderTrust(project, deps()).written, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file(), 'utf8')), { '/other': 'TRUST_FOLDER', setting: 'kept', [project]: 'TRUST_FOLDER' });
  });

  it('never overrides an existing decision and preserves its bytes', () => {
    for (const decision of ['TRUST_FOLDER', 'DO_NOT_TRUST', false, null]) {
      write({ [project]: decision }, '');
      const before = fs.readFileSync(file(), 'utf8');
      assert.equal(folderTrust.ensureAntigravityFolderTrust(project, deps()).reason, 'entry-exists');
      assert.equal(fs.readFileSync(file(), 'utf8'), before);
    }
  });

  it('refuses malformed or non-object JSON without changing it', () => {
    for (const text of ['{ bad', '[]', 'null']) {
      fs.mkdirSync(path.dirname(file()), { recursive: true });
      fs.writeFileSync(file(), text);
      const r = folderTrust.ensureAntigravityFolderTrust(project, deps());
      assert.equal(r.reason, text === '{ bad' ? 'unparseable' : 'unexpected-shape');
      assert.equal(fs.readFileSync(file(), 'utf8'), text);
    }
  });
});

describe('ensureGrokFolderTrust', () => {
  const file = () => path.join(home, '.grok', 'trusted_folders.toml');
  const write = (text) => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), text);
  };

  it('atomically creates the trust-only store with owner-only permissions', () => {
    const r = folderTrust.ensureGrokFolderTrust(project, deps());
    assert.deepEqual({ ...r }, { written: true, reason: 'seeded', store: file() });
    assert.equal(fs.readFileSync(file(), 'utf8'), `[folders."${project}"]\ntrusted = true\n`);
    assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file())).filter((n) => n.includes('.tangleclaw-')), []);
  });

  it('appends a new resolved folder while preserving every existing byte', () => {
    const before = '[folders."/other"]\ntrusted = true\ndecided_at = 1795982811\n';
    write(before);
    assert.equal(folderTrust.ensureGrokFolderTrust(project, deps()).written, true);
    assert.equal(fs.readFileSync(file(), 'utf8'), `${before}\n[folders."${project}"]\ntrusted = true\n`);
  });

  it('never changes an existing decision for the folder, including explicit false', () => {
    for (const trusted of ['true', 'false']) {
      const before = `[folders."${project}"]\ntrusted = ${trusted}\n`;
      write(before);
      const r = folderTrust.ensureGrokFolderTrust(project, deps());
      assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'entry-exists' });
      assert.equal(fs.readFileSync(file(), 'utf8'), before);
    }
  });

  it('refuses malformed TOML and unsupported path characters without changing the store', () => {
    write('broken = [\n');
    assert.equal(folderTrust.ensureGrokFolderTrust(project, deps()).reason, 'unexpected-shape');
    assert.equal(fs.readFileSync(file(), 'utf8'), 'broken = [\n');
    const odd = path.join(project, 'line\nbreak');
    fs.mkdirSync(odd);
    assert.equal(folderTrust.ensureGrokFolderTrust(odd, deps()).reason, 'unsupported-path');
  });

  it('does not replace a store that appears while a first entry is prepared', () => {
    const appearing = '[folders."/engine-won"]\ntrusted = false\n';
    const racing = deps({
      link: (tmp, target) => {
        fs.writeFileSync(target, appearing);
        fs.linkSync(tmp, target);
      }
    });
    const r = folderTrust.ensureGrokFolderTrust(project, racing);
    assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'store-appeared' });
    assert.equal(fs.readFileSync(file(), 'utf8'), appearing);
    assert.deepEqual(fs.readdirSync(path.dirname(file())).filter((n) => n.endsWith('.tmp') || n.endsWith('.tangleclaw-lock')), []);
  });
});

describe('test isolation: no test can write the real stores of the machine running it (PRR-A/PRR-B R1 BLOCKING 2)', () => {
  const underTest = { NODE_TEST_CONTEXT: 'child-v8' };

  it('is decided on where the store resolves, not on which seams were passed', () => {
    const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-folder-trust-realhome-')));
    try {
      const seams = { testEnv: underTest, realHome: () => fakeHome };
      assert.equal(folderTrust.refusesHostStoreUnderTest(path.join(fakeHome, '.claude.json'), seams), true, 'a store inside the real home');
      assert.equal(folderTrust.refusesHostStoreUnderTest(path.join(fakeHome, '.codex', 'config.toml'), seams), true, 'Codex nested inside it');
      assert.equal(folderTrust.refusesHostStoreUnderTest(path.join(fakeHome, '.grok', 'trusted_folders.toml'), seams), true, 'Grok nested inside it');
      assert.equal(folderTrust.refusesHostStoreUnderTest(path.join(fakeHome, '.gemini', 'trustedFolders.json'), seams), true, 'Antigravity nested inside it');
      assert.equal(folderTrust.refusesHostStoreUnderTest(path.join(home, '.claude.json'), seams), false, 'a private test home');
      assert.equal(folderTrust.refusesHostStoreUnderTest(path.join(fakeHome, '.claude.json'), { testEnv: {}, realHome: () => fakeHome }), false,
        'a real launch, outside the test runner, is never refused');
      // A store outside the home that is a symlink into it, or sits in a directory that is one, resolves into it.
      fs.writeFileSync(path.join(fakeHome, 'real.json'), '{}');
      fs.symlinkSync(path.join(fakeHome, 'real.json'), path.join(home, '.claude.json'));
      assert.equal(folderTrust.refusesHostStoreUnderTest(path.join(home, '.claude.json'), seams), true, 'a file symlinked into the home');
      fs.mkdirSync(path.join(fakeHome, 'cfgdir'));
      fs.symlinkSync(path.join(fakeHome, 'cfgdir'), path.join(home, 'linkdir'));
      assert.equal(folderTrust.refusesHostStoreUnderTest(path.join(home, 'linkdir', '.claude.json'), seams), true, 'a directory symlinked into the home');
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('refuses an env seam that still resolves to the default home, and the default home itself, without reading anything', (t) => {
    if (!process.env.NODE_TEST_CONTEXT) return t.skip('only meaningful under `node --test`; run bare, this would reach the real home');
    let touched = false;
    const spy = { readFile: () => { touched = true; return '{}'; }, writeFile: () => { touched = true; }, rename: () => { touched = true; },
      openExclusive: () => { touched = true; } };
    for (const extra of [{ env: {} }, {}, { env: { CLAUDE_CONFIG_DIR: os.homedir(), CODEX_HOME: path.join(os.homedir(), '.codex') } }]) {
      assert.equal(folderTrust.ensureClaudeFolderTrust(project, { ...spy, ...extra }).reason, 'test-isolation', JSON.stringify(extra));
      assert.equal(folderTrust.ensureCodexFolderTrust(project, { ...spy, ...extra }).reason, 'test-isolation', JSON.stringify(extra));
      assert.equal(folderTrust.ensureGrokFolderTrust(project, { ...spy, ...extra }).reason, 'test-isolation', JSON.stringify(extra));
      assert.equal(folderTrust.ensureAntigravityFolderTrust(project, { ...spy, ...extra }).reason, 'test-isolation', JSON.stringify(extra));
    }
    assert.equal(touched, false, 'nothing was read, locked or written');
  });

  it('lets a store under a private home through, so the writers above are tested for real', () => {
    fs.writeFileSync(path.join(home, '.claude.json'), '{}');
    assert.equal(folderTrust.ensureClaudeFolderTrust(project, deps()).written, true);
  });
});

describe('ensureFolderTrust', () => {
  it('writes for Antigravity, Claude, Codex and Grok; any other engine is left to its own dialog', () => {
    assert.deepEqual(Object.keys(folderTrust.WRITERS).sort(), ['antigravity', 'claude', 'codex', 'grok']);
    for (const engine of ['gemini', 'aider', '__proto__', 'constructor']) {
      assert.deepEqual({ ...folderTrust.ensureFolderTrust(engine, project, deps()) }, { written: false, reason: 'no-writer', store: null }, engine);
    }
    fs.writeFileSync(path.join(home, '.claude.json'), '{}');
    assert.equal(folderTrust.ensureFolderTrust('claude', project, deps()).written, true);
  });
});

describe('turning acceptFolderTrust on seeds the engine\'s store at save time (#3741)', () => {
  let base;
  let prevBase;
  let savedEnv;
  const claude = () => path.join(home, '.claude.json');
  const codex = () => path.join(home, 'config.toml');
  const events = () => store.activity.query({ eventType: 'project.folder_trust_preseeded' });

  beforeEach(() => {
    prevBase = store._getBasePath();
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-folder-trust-save-')));
    store.close();
    store._setBasePath(base);
    store.init();
    const config = store.config.load();
    config.projectsDir = path.join(base, 'projects');
    fs.mkdirSync(config.projectsDir);
    store.config.save(config);
    savedEnv = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
    process.env.CLAUDE_CONFIG_DIR = home;
    process.env.CODEX_HOME = home;
    fs.writeFileSync(claude(), '{"theme":"dark"}');
    fs.writeFileSync(codex(), 'model = "x"\n');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(base, { recursive: true, force: true });
  });

  /** A project of `engine` that has not opted in. @returns {object} */
  function make(engine) {
    const { project: made, errors } = projects.createProject({ name: 'seat', engine });
    assert.ok(made, errors.join('; '));
    const row = store.projects.get(made.id);
    store.projectConfig.save(row.path, { ...store.projectConfig.load(row.path), acceptFolderTrust: false });
    return row;
  }

  it('writes the entry before any launch, once, and records the write', async () => {
    const row = make('claude');
    const first = await projects.updateProject('seat', { acceptFolderTrust: true });
    assert.deepEqual(first.errors, []);
    const wrote = fs.readFileSync(claude(), 'utf8');
    assert.deepEqual(JSON.parse(wrote), { theme: 'dark', projects: { [fs.realpathSync(row.path)]: { hasTrustDialogAccepted: true } } });
    assert.equal(events().length, 1);
    await projects.updateProject('seat', { acceptFolderTrust: true });
    assert.equal(fs.readFileSync(claude(), 'utf8'), wrote, 'a second save changes nothing');
    assert.equal(events().length, 1);
  });

  it('writes nothing when the option is turned off, or when another setting is saved', async () => {
    make('claude');
    const before = fs.readFileSync(claude(), 'utf8');
    await projects.updateProject('seat', { acceptFolderTrust: false });
    await projects.updateProject('seat', { medusaEnabled: true });
    assert.equal(fs.readFileSync(claude(), 'utf8'), before);
  });

  it('never overrides a folder the operator marked untrusted', async () => {
    const row = make('claude');
    const denied = JSON.stringify({ projects: { [fs.realpathSync(row.path)]: { hasTrustDialogAccepted: false } } });
    fs.writeFileSync(claude(), denied);
    const out = await projects.updateProject('seat', { acceptFolderTrust: true });
    assert.deepEqual(out.errors, []);
    assert.equal(fs.readFileSync(claude(), 'utf8'), denied);
  });

  it('seeds the engine the same save switches the project to, not the one it leaves', async () => {
    const row = make('claude');
    const before = fs.readFileSync(claude(), 'utf8');
    const out = await projects.updateProject('seat', { engine: 'codex', acceptFolderTrust: true });
    assert.deepEqual(out.errors, []);
    assert.match(fs.readFileSync(codex(), 'utf8'), new RegExp(`\\[projects\\."${fs.realpathSync(row.path)}"\\]\\ntrust_level = "trusted"`));
    assert.equal(fs.readFileSync(claude(), 'utf8'), before);
  });

  it('saves the option even when the engine\'s store cannot be written', async () => {
    const row = make('claude');
    fs.writeFileSync(claude(), 'not json');
    const out = await projects.updateProject('seat', { acceptFolderTrust: true });
    assert.deepEqual(out.errors, []);
    assert.equal(store.projectConfig.load(row.path).acceptFolderTrust, true);
    assert.equal(fs.readFileSync(claude(), 'utf8'), 'not json');
  });
});

describe('the boot-watch fallback on Claude Code 2.1.357 (#3741)', () => {
  // Frames captured from a real `claude` 2.1.357 pane on 2026-12-23, started
  // with a throwaway CLAUDE_CONFIG_DIR: the first in a folder it had never
  // seen, the second in a folder `ensureFolderTrust` had seeded. Its dialog
  // is worded differently from the 2.1.283 one `test/startup-dialog.test.js`
  // pins. Paths shortened; the rule lines trimmed.
  const RULE = '─'.repeat(100);
  const DIALOG = ['', RULE, ' Trust this folder?', '', ' /tmp/scratch/repoA', '', ' Files here can run code without asking. Learn more', '',
    ' ❯ No, exit', '   Yes, I trust this folder', '', ' enter to confirm · esc to cancel', ''];
  const SEEDED = [' ▐▛███▛█   Claude Code v2.1.357', '▝▜██████▀  Opus 5.6 · API Usage Billing', ' ▝▝   ▝▝   /tmp/scratch/repoB', '',
    RULE, '❯ ', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)                       Not logged in · run /login'];
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'claude.json'), 'utf8'));
  const { dialogs, wake } = startupDialog.resolve(profile);

  it('recognises the dialog, whose declared keys move off "No, exit" before confirming', () => {
    const reading = startupDialog.assessBoot(DIALOG, dialogs, wake);
    assert.equal(reading.state, 'dialog');
    assert.equal(reading.dialog.code, 'trust_required');
    assert.deepEqual(dialogs.find((d) => d.code === 'trust_required').acceptKeys, ['Down', 'Enter']);
  });

  it('never reads a half-drawn dialog as clear', () => {
    for (let rows = 1; rows < DIALOG.length; rows++) {
      assert.notEqual(startupDialog.assessBoot(DIALOG.slice(0, rows), dialogs, wake).state, 'clear', `${rows} rows drawn`);
    }
  });

  it('reads a seeded folder\'s first screen as clear, with no dialog', () => {
    assert.equal(startupDialog.assessBoot(SEEDED, dialogs, wake).state, 'clear');
  });
});
