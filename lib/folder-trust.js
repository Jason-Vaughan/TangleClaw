'use strict';

/**
 * Pre-seed an engine's own folder-trust store before its pane starts, for a
 * project that opted in with `acceptFolderTrust: true` (#3702).
 *
 * Without this, a folder the engine has never seen stops at its trust
 * dialog on first launch, and the operator has to answer it by hand in the
 * raw CLI. Writing the engine's own record of that answer, before the
 * engine starts, means the dialog is never drawn. The boot watch's
 * keystroke acceptance (`lib/sessions.js`, #2168) stays as the fallback for
 * a launch this could not seed.
 *
 * Every writer here follows the same rules:
 * - Claude and Codex never create a store the engine has not created itself.
 *   Grok's `trusted_folders.toml` and Antigravity's `trustedFolders.json`
 *   contain only folder decisions; those trust-only stores may be created
 *   atomically without replacing a file that appears concurrently.
 * - It never changes an entry the store already has for the folder, whatever
 *   that entry says. An existing entry is either already trusted or the
 *   operator's own answer, and a folder the operator marked untrusted stays
 *   untrusted.
 * - It writes nothing when it cannot be sure what the file says (unreadable,
 *   unparseable, or a shape it does not recognise). The launch then meets
 *   the dialog exactly as it would have without this.
 * - A write is one guarded update ({@link _guardedUpdate}): the store's real
 *   file is resolved once and pinned, TangleClaw's own writers are kept apart
 *   by a token-owned lockfile beside it, the new text goes to a temporary file with the
 *   original's permission bits, and the file is checked unchanged (same
 *   target, inode, size, modification time and content) as the last step
 *   before the rename. A symlinked store is written through to its target,
 *   never replaced by a plain file.
 * - The home folder, the disk root and the projects folder itself, and every
 *   folder above one of them, are never written as trusted
 *   ({@link isProtectedFolder}).
 * - Nothing here throws: every failure is an answer with a reason.
 * - Inside a Node test-runner process, a store that resolves inside the real
 *   home directory is refused ({@link refusesHostStoreUnderTest}), so no test
 *   can write the real stores of the machine running it.
 *
 * What the guard does not do: the engines do not take this lockfile, so an
 * engine that rewrites its own store in the moment between the final check
 * and the rename is still overwritten. That window is the length of one
 * comparison; a write landing anywhere before it is detected and nothing is
 * written.
 *
 * The caller decides whether to seed at all. This module does not read
 * `acceptFolderTrust`; `lib/sessions.js#_preseedFolderTrust` calls it only for
 * a project whose config says exactly `true`, before each launch and, through
 * `lib/projects.js`, when a settings save turns the option on (#3741).
 *
 * @module lib/folder-trust
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * How old a lockfile must be before it is reported as left by a writer that
 * died (`stale-lock`). It is still never removed by a writer: only its owner
 * releases it, so the operator removes a stale one.
 */
const STALE_LOCK_MS = 60 * 1000;

/**
 * The deps every writer takes, filled with the real ones.
 * @param {object} [deps]
 * @returns {{env: object, homedir: Function, readFile: Function, writeFile: Function, rename: Function,
 *   link: Function, unlink: Function, mkdir: Function, stat: Function, lstat: Function, realpath: Function, openExclusive: Function,
 *   now: Function, testEnv: object, realHome: Function}}
 */
function _deps(deps = {}) {
  return {
    env: deps.env || process.env,
    homedir: deps.homedir || os.homedir,
    readFile: deps.readFile || ((f) => fs.readFileSync(f, 'utf8')),
    writeFile: deps.writeFile || ((f, text, opts) => fs.writeFileSync(f, text, opts)),
    rename: deps.rename || fs.renameSync,
    link: deps.link || fs.linkSync,
    unlink: deps.unlink || fs.unlinkSync,
    mkdir: deps.mkdir || fs.mkdirSync,
    stat: deps.stat || fs.statSync,
    lstat: deps.lstat || fs.lstatSync,
    realpath: deps.realpath || fs.realpathSync,
    openExclusive: deps.openExclusive || ((f, token) => {
      const fd = fs.openSync(f, 'wx', 0o600);
      try { fs.writeSync(fd, token); } finally { fs.closeSync(fd); }
    }),
    now: deps.now || Date.now,
    testEnv: deps.testEnv || process.env,
    realHome: deps.realHome || os.homedir
  };
}

/**
 * Whether `child` is `parent` or lies inside it.
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
function _within(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Whether a writer must refuse because it would reach a store in the real
 * home directory from inside a test (#3702 safety invariant). Node's test
 * runner sets `NODE_TEST_CONTEXT` in every test process; without this, a
 * launch test with `acceptFolderTrust: true` writes the real
 * `~/.claude.json` or `~/.codex/config.toml` of whatever machine runs it.
 *
 * Decided on where the store actually is, not on which seams the caller
 * passed: the store's path as given, its file's real path when it exists,
 * and its directory's real path, are each compared with the real home
 * directory (resolved too). Any of them inside it refuses, so neither an env
 * seam that still resolves to the default home nor a symlink pointing into
 * it gets through. Production never runs under the test runner, so this
 * never refuses a real launch.
 * @param {string} storePath - The store a writer is about to touch.
 * @param {object} [deps] - Seams: `testEnv` (where `NODE_TEST_CONTEXT` is read), `realHome`, `realpath`.
 * @returns {boolean}
 */
function refusesHostStoreUnderTest(storePath, deps = {}) {
  const d = _deps(deps);
  if (!d.testEnv.NODE_TEST_CONTEXT) return false;
  const resolve = (p) => { try { return d.realpath(p); } catch { return null; } };
  const home = d.realHome();
  const homes = [home, resolve(home)].filter(Boolean);
  const candidates = [path.resolve(storePath), resolve(storePath), resolve(path.dirname(storePath))].filter(Boolean);
  return candidates.some((c) => homes.some((h) => _within(h, c)));
}

/**
 * Claude Code's global config file: `$CLAUDE_CONFIG_DIR/.claude.json` when
 * that is set, else `~/.claude.json`.
 * @param {object} [deps] - `env`, `homedir`.
 * @returns {string}
 */
function claudeConfigPath(deps = {}) {
  const d = _deps(deps);
  const dir = d.env.CLAUDE_CONFIG_DIR;
  return typeof dir === 'string' && dir ? path.join(dir, '.claude.json') : path.join(d.homedir(), '.claude.json');
}

/**
 * Codex's config file: `$CODEX_HOME/config.toml` when that is set, else
 * `~/.codex/config.toml` (the same rule `lib/engine-models.js` reads it by).
 * @param {object} [deps] - `env`, `homedir`.
 * @returns {string}
 */
function codexConfigPath(deps = {}) {
  const d = _deps(deps);
  const home = d.env.CODEX_HOME;
  return path.join(typeof home === 'string' && home ? home : path.join(d.homedir(), '.codex'), 'config.toml');
}

/**
 * Grok Build's dedicated folder-trust file: `~/.grok/trusted_folders.toml`.
 * @param {object} [deps] - `homedir`.
 * @returns {string}
 */
function grokTrustPath(deps = {}) {
  const d = _deps(deps);
  return path.join(d.homedir(), '.grok', 'trusted_folders.toml');
}

/**
 * Antigravity CLI's dedicated folder-trust file: `~/.gemini/trustedFolders.json`.
 * @param {object} [deps] - `homedir`.
 * @returns {string}
 */
function antigravityTrustPath(deps = {}) {
  const d = _deps(deps);
  return path.join(d.homedir(), '.gemini', 'trustedFolders.json');
}

/**
 * The folder as the engine will see it. A launched engine's working
 * directory is the resolved path (the kernel resolves symlinks for `cwd`),
 * so that is the key its trust lookup uses. Falls back to the path as given
 * when it cannot be resolved.
 * @param {string} projectPath
 * @param {object} d - Filled deps.
 * @returns {string}
 */
function _folderKey(projectPath, d) {
  try {
    return d.realpath(projectPath);
  } catch {
    return projectPath;
  }
}

/** @param {*} v @returns {boolean} Whether `v` is a plain JSON object (not null, not an array). */
function _isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Take the lockfile beside a store, so two TangleClaw writers (two launches
 * at once) never interleave their read and rename. The lockfile is created
 * exclusively (`O_CREAT | O_EXCL`) and holds this attempt's own token.
 *
 * A lockfile that already exists is never removed here, however old (PRR-B
 * R2): deciding it is stale and deleting it is a race another writer can
 * win between the two steps, after which both would be inside. An existing
 * lock fails closed instead -- `locked`, or `stale-lock` once it is older
 * than {@link STALE_LOCK_MS}, which the caller reports so the operator can
 * remove a lock a writer died holding.
 * @param {string} lock
 * @param {object} d - Filled deps.
 * @returns {{token: string}|{reason: string}} This attempt's token once it holds the lock, else why not.
 */
function _takeLock(lock, d) {
  const token = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  try {
    d.openExclusive(lock, token);
    return { token };
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return { reason: 'locked' };
    let stale = false;
    try { stale = d.now() - d.stat(lock).mtimeMs > STALE_LOCK_MS; } catch { stale = false; }
    return { reason: stale ? 'stale-lock' : 'locked' };
  }
}

/**
 * Release the lockfile only while it still holds this attempt's token, so a
 * writer never removes a lock it does not own.
 * @param {string} lock
 * @param {string} token
 * @param {object} d - Filled deps.
 * @returns {void}
 */
function _releaseLock(lock, token, d) {
  try {
    if (d.readFile(lock) === token) d.unlink(lock);
  } catch {
    // Already gone, or unreadable: either way it is not ours to remove.
  }
}

/**
 * One guarded read-transform-replace of a store's file. The real file is
 * resolved once (following every symlink) and that path is used for every
 * read and the rename; TangleClaw's own writers are kept apart by a lockfile
 * beside it ({@link _takeLock}), released only by its owner. After the new text is written to a temporary file, the store is
 * checked unchanged -- the given path still resolves to the same real file,
 * with the same inode, size, modification time and content -- as the last
 * step before the rename. Any difference writes nothing.
 * @param {string} file - The store's path as configured.
 * @param {(text: string) => ({text: string}|{reason: string})} transform - The new
 *   text, or why nothing is to be written.
 * @param {object} d - Filled deps.
 * @returns {{written: boolean, reason: string}}
 */
function _guardedUpdate(file, transform, d) {
  let target;
  try {
    target = d.realpath(file);
  } catch (err) {
    return { written: false, reason: err && err.code === 'ENOENT' ? 'no-store' : 'unreadable' };
  }
  const lock = `${target}.tangleclaw-lock`;
  const held = _takeLock(lock, d);
  if (held.reason) return { written: false, reason: held.reason };
  let tmp = null;
  try {
    let before;
    let text;
    try {
      before = d.stat(target);
      text = d.readFile(target);
    } catch {
      return { written: false, reason: 'unreadable' };
    }
    const next = transform(text);
    if (next.reason) return { written: false, reason: next.reason };
    tmp = path.join(path.dirname(target), `.${path.basename(target)}.tangleclaw-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      d.writeFile(tmp, next.text, { mode: before.mode & 0o777, flag: 'wx' });
    } catch {
      return { written: false, reason: 'write-failed' };
    }
    try {
      const nowTarget = d.realpath(file);
      const after = d.stat(target);
      const unchanged = nowTarget === target && after.ino === before.ino && after.size === before.size
        && after.mtimeMs === before.mtimeMs && d.readFile(target) === text;
      if (!unchanged) return { written: false, reason: 'changed-during-write' };
      d.rename(tmp, target);
      tmp = null;
    } catch {
      return { written: false, reason: 'write-failed' };
    }
    return { written: true, reason: 'seeded' };
  } finally {
    if (tmp) { try { d.unlink(tmp); } catch { /* never created, or already gone */ } }
    _releaseLock(lock, held.token, d);
  }
}

/**
 * Create an engine's trust-only store without replacing a file that appears
 * while the entry is prepared. The completed bytes are written beside the target,
 * then hard-linked into the final name: `link(2)` is atomic and fails if the
 * engine or another process won the name first. The sibling token lock keeps
 * TangleClaw's own creators and updaters apart.
 * @param {string} file
 * @param {string} text
 * @param {object} d - Filled deps.
 * @returns {{written: boolean, reason: string}}
 */
function _guardedCreate(file, text, d) {
  try {
    d.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch {
    return { written: false, reason: 'write-failed' };
  }
  const lock = `${file}.tangleclaw-lock`;
  const held = _takeLock(lock, d);
  if (held.reason) return { written: false, reason: held.reason };
  let tmp = null;
  try {
    try {
      d.lstat(file);
      return { written: false, reason: 'store-appeared' };
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return { written: false, reason: 'unreadable' };
    }
    tmp = path.join(path.dirname(file), `.${path.basename(file)}.tangleclaw-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      d.writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
      d.link(tmp, file);
    } catch (err) {
      return { written: false, reason: err && err.code === 'EEXIST' ? 'store-appeared' : 'write-failed' };
    }
    return { written: true, reason: 'seeded' };
  } finally {
    if (tmp) { try { d.unlink(tmp); } catch { /* never created, or already gone */ } }
    _releaseLock(lock, held.token, d);
  }
}

/**
 * Mark the folder trusted in Claude Code's global config, by adding
 * `projects["<folder>"] = {hasTrustDialogAccepted: true}` and keeping every
 * other project and every other key of the file. A folder that already has
 * an entry, whatever it says, is left alone.
 * @param {string} projectPath
 * @param {object} [deps] - `env`, `homedir`, `readFile`, `writeFile`, `rename`, `unlink`, `stat`, `lstat`,
 *   `realpath`, `openExclusive`, `now`, `testEnv`, `realHome`.
 * @returns {{written: boolean, reason: string, store: string}} `reason` is
 *   `seeded` when written, else why not: `no-store`, `unreadable`,
 *   `unparseable`, `unexpected-shape`, `already-trusted`, `entry-exists`,
 *   `locked`, `stale-lock`, `changed-during-write`, `write-failed`, `test-isolation`.
 */
function ensureClaudeFolderTrust(projectPath, deps = {}) {
  const d = _deps(deps);
  const file = claudeConfigPath(d);
  const answer = (r) => ({ written: r.written, reason: r.reason, store: file });
  if (refusesHostStoreUnderTest(file, deps)) return answer({ written: false, reason: 'test-isolation' });
  const key = _folderKey(projectPath, d);
  return answer(_guardedUpdate(file, (text) => {
    let config;
    try {
      config = JSON.parse(text);
    } catch {
      return { reason: 'unparseable' };
    }
    if (!_isPlainObject(config)) return { reason: 'unexpected-shape' };
    const projects = config.projects;
    if (projects !== undefined && !_isPlainObject(projects)) return { reason: 'unexpected-shape' };
    if (projects && Object.prototype.hasOwnProperty.call(projects, key)) {
      const entry = projects[key];
      return { reason: _isPlainObject(entry) && entry.hasTrustDialogAccepted === true ? 'already-trusted' : 'entry-exists' };
    }
    const next = { ...config, projects: { ...(projects || {}), [key]: { hasTrustDialogAccepted: true } } };
    // Claude Code writes the file with two-space indentation; a trailing
    // newline is kept only when the original had one.
    return { text: JSON.stringify(next, null, 2) + (text.endsWith('\n') ? '\n' : '') };
  }, d));
}

/**
 * Whether a scalar that looks like a TOML date, time or date-time names a
 * real one (PRR-B R2): month 01-12, a day that exists in that month (leap
 * years included), hour 00-23, minute 00-59, second 00-60 (a leap second),
 * and an offset of at most 23:59. A scalar that is not date- or time-shaped
 * answers `true`; this checks fields, not shape.
 * @param {string} token
 * @returns {boolean}
 */
function _validDateTimeFields(token) {
  const date = /^(\d{4})-(\d{2})-(\d{2})/.exec(token);
  if (date) {
    const [y, mo, dd] = [Number(date[1]), Number(date[2]), Number(date[3])];
    if (mo < 1 || mo > 12) return false;
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
    if (dd < 1 || dd > days) return false;
  }
  const time = /(?:^|[Tt ])(\d{2}):(\d{2}):(\d{2})/.exec(token);
  if (time && (Number(time[1]) > 23 || Number(time[2]) > 59 || Number(time[3]) > 60)) return false;
  const offset = /[+-](\d{2}):(\d{2})$/.exec(token);
  if (offset && date && (Number(offset[1]) > 23 || Number(offset[2]) > 59)) return false;
  return true;
}

/**
 * Whether `text` is TOML this module can vouch for: a conservative
 * recogniser of the subset Codex writes (comments, `[table]` and
 * `[[array]]` headers with bare, basic and literal keys, and `key = value`
 * lines whose values are strings of all four kinds, numbers, booleans, dates
 * and times, arrays across lines, and one-line inline tables). It does not
 * build the document's values; it proves every line belongs to that subset,
 * that every bracket and string closes, and that nothing is defined twice
 * (PRR-A R2 BLOCKING 1). Every key and table header is recorded as a
 * normalised path (quotes removed, basic-string escapes decoded, so `"a"`,
 * `'a'` and `a` are one key), and TOML's own redefinition rules are applied
 * as each one arrives: a key assigned twice, a `[table]` header repeated or
 * laid over a table dotted keys already made, dotted keys reaching into an
 * explicitly defined table or a value, an `[[array]]` header over anything
 * else, and a key repeated inside one inline table, are all refused. An
 * `[[array]]` header starts a fresh element, so its sub-tables may be
 * defined again under it. Anything else -- including valid TOML outside the
 * subset -- is answered `false`, which writes nothing.
 *
 * With `appendPath`, also answers `false` unless a `[table]` header for that
 * path could be appended to the end of the file without contradicting it: it
 * must not exist yet, and no table above it may be a value, an array of
 * tables, or a table made by dotted keys (which a later header could only
 * extend in ways this does not try to judge).
 * @param {string} text
 * @param {string[]} [appendPath] - The key path of a `[table]` about to be appended.
 * @returns {boolean}
 */
function _isAcceptedToml(text, appendPath) {
  const src = String(text);
  let i = 0;
  const n = src.length;
  const BARE = /[A-Za-z0-9_-]/;
  const fail = () => { throw new Error('not accepted'); };
  const ws = () => { while (i < n && (src[i] === ' ' || src[i] === '\t')) i += 1; };
  const comment = () => {
    if (src[i] !== '#') return;
    while (i < n && src[i] !== '\n') {
      const c = src.charCodeAt(i);
      if ((c < 0x20 && c !== 0x09) || c === 0x7f) fail();
      i += 1;
    }
  };
  const eol = () => {
    ws(); comment();
    if (i < n && src[i] === '\r' && src[i + 1] === '\n') i += 1;
    if (i < n && src[i] !== '\n') fail();
    i += 1;
  };
  const basicString = (multi) => {
    i += multi ? 3 : 1;
    if (multi && src[i] === '\n') i += 1;
    for (;;) {
      if (i >= n) fail();
      if (multi && src.startsWith('"""', i)) {
        i += 3;
        for (let extra = 0; extra < 2 && src[i] === '"'; extra += 1) i += 1; // up to two quotes may end the content
        return;
      }
      const ch = src[i];
      if (!multi && ch === '"') { i += 1; return; }
      if (!multi && ch === '\n') fail();
      if (ch === '\\') {
        const e = src[i + 1];
        if ('btnfr"\\'.includes(e)) i += 2;
        else if (e === 'u' || e === 'U') {
          // The escape must name a Unicode scalar value: not a surrogate, not past U+10FFFF (PRR-B R3b).
          const width = e === 'u' ? 4 : 8;
          const hex = src.slice(i + 2, i + 2 + width);
          if (!new RegExp(`^[0-9A-Fa-f]{${width}}$`).test(hex)) fail();
          const cp = parseInt(hex, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail();
          i += 2 + width;
        } else if (multi && /[ \t\r\n]/.test(e)) {
          // A line-ending backslash: optional spaces or tabs, then a real newline, then any further whitespace (PRR-B R3b).
          i += 1;
          while (i < n && (src[i] === ' ' || src[i] === '\t')) i += 1;
          if (src[i] === '\r' && src[i + 1] === '\n') i += 1;
          if (src[i] !== '\n') fail();
          // Further blank lines may follow, but a carriage return only as part of `\r\n` (Arc R-Gate B1).
          for (;;) {
            if (src[i] === ' ' || src[i] === '\t' || src[i] === '\n') i += 1;
            else if (src[i] === '\r' && src[i + 1] === '\n') i += 2;
            else break;
          }
        } else fail();
        continue;
      }
      const c = src.charCodeAt(i);
      // A multi-line string may hold newlines, and a carriage return only as part of `\r\n`.
      const lineBreak = multi && (c === 0x0a || (c === 0x0d && src[i + 1] === '\n'));
      if ((c < 0x20 && c !== 0x09 && !lineBreak) || c === 0x7f) fail();
      i += 1;
    }
  };
  const literalString = (multi) => {
    i += multi ? 3 : 1;
    if (multi && src[i] === '\n') i += 1;
    for (;;) {
      if (i >= n) fail();
      if (multi && src.startsWith("'''", i)) {
        i += 3;
        for (let extra = 0; extra < 2 && src[i] === "'"; extra += 1) i += 1;
        return;
      }
      if (!multi && src[i] === "'") { i += 1; return; }
      if (!multi && src[i] === '\n') fail();
      const c = src.charCodeAt(i);
      // A multi-line string may hold newlines, and a carriage return only as part of `\r\n`.
      const lineBreak = multi && (c === 0x0a || (c === 0x0d && src[i + 1] === '\n'));
      if ((c < 0x20 && c !== 0x09 && !lineBreak) || c === 0x7f) fail();
      i += 1;
    }
  };
  /** The value of a one-line basic string's body: its escapes decoded, so a quoted alias of a key compares equal. */
  const unescape = (body) => body.replace(/\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(.))/g, (_m, u4, u8, c) => {
    if (u4 || u8) return String.fromCodePoint(parseInt(u4 || u8, 16));
    return { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' }[c];
  });
  /** A simple key; answers its normalised name (quotes removed, escapes decoded). */
  const simpleKey = () => {
    if (src[i] === '"') { const s = i; basicString(false); return unescape(src.slice(s + 1, i - 1)); }
    if (src[i] === "'") { const s = i; literalString(false); return src.slice(s + 1, i - 1); }
    const s = i;
    while (i < n && BARE.test(src[i])) i += 1;
    if (i === s) fail();
    return src.slice(s, i);
  };
  const dottedKey = () => {
    const parts = [simpleKey()];
    for (;;) {
      ws();
      if (src[i] !== '.') return parts;
      i += 1; ws();
      parts.push(simpleKey());
    }
  };
  // Longest forms first: an alternation takes its first match, so a date must be tried before the integer that starts it.
  const SCALAR = /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?|0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*|[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?|true|false|[+-]?(?:inf|nan))/;
  // What each key path is defined as: 'value', 'table' (an explicit header),
  // 'arraytable', 'implicit' (a table only named as the parent of a header),
  // or 'dotted' (a table made by a dotted key).
  const id = (p) => JSON.stringify(p);
  /**
   * Record a `key = value` at `base` + `parts` in `defs`, or fail where TOML
   * would refuse it.
   * @param {Map<string, string>} defs
   * @param {string[]} base - The table the key sits in.
   * @param {string[]} parts - The (dotted) key.
   * @returns {void}
   */
  const defineKey = (defs, base, parts) => {
    const full = [...base, ...parts];
    for (let k = base.length + 1; k < full.length; k += 1) {
      const kind = defs.get(id(full.slice(0, k)));
      if (kind === undefined) defs.set(id(full.slice(0, k)), 'dotted');
      else if (kind !== 'dotted') fail();
    }
    if (defs.has(id(full))) fail();
    defs.set(id(full), 'value');
  };
  /**
   * Record a `[table]` or `[[array]]` header in `defs`, or fail where TOML
   * would refuse it. An `[[array]]` header forgets everything defined under
   * its previous element.
   * @param {Map<string, string>} defs
   * @param {string[]} parts
   * @param {boolean} isArray
   * @returns {void}
   */
  const defineHeader = (defs, parts, isArray) => {
    for (let k = 1; k < parts.length; k += 1) {
      const kind = defs.get(id(parts.slice(0, k)));
      if (kind === 'value') fail();
      if (kind === undefined) defs.set(id(parts.slice(0, k)), 'implicit');
    }
    const kind = defs.get(id(parts));
    if (isArray) {
      if (kind !== undefined && kind !== 'arraytable') fail();
      const under = `${id(parts).slice(0, -1)},`;
      for (const key of [...defs.keys()]) if (key.startsWith(under)) defs.delete(key);
      defs.set(id(parts), 'arraytable');
    } else {
      if (kind !== undefined && kind !== 'implicit') fail();
      defs.set(id(parts), 'table');
    }
  };
  let value;
  const inlineTable = () => {
    i += 1; ws();
    if (src[i] === '}') { i += 1; return; }
    const local = new Map();
    for (;;) {
      defineKey(local, [], dottedKey()); ws();
      if (src[i] !== '=') fail();
      i += 1; ws(); value(); ws();
      if (src[i] === ',') { i += 1; ws(); continue; }
      if (src[i] === '}') { i += 1; return; }
      fail();
    }
  };
  const arrayValue = () => {
    i += 1;
    const gap = () => {
      for (;;) {
        ws();
        if (src[i] === '#') { comment(); continue; }
        if (src[i] === '\r' && src[i + 1] === '\n') { i += 2; continue; }
        if (src[i] === '\n') { i += 1; continue; }
        return;
      }
    };
    gap();
    if (src[i] === ']') { i += 1; return; }
    for (;;) {
      value(); gap();
      if (src[i] === ',') { i += 1; gap(); if (src[i] === ']') { i += 1; return; } continue; }
      if (src[i] === ']') { i += 1; return; }
      fail();
    }
  };
  value = () => {
    if (i >= n) fail();
    if (src.startsWith('"""', i)) return basicString(true);
    if (src.startsWith("'''", i)) return literalString(true);
    if (src[i] === '"') return basicString(false);
    if (src[i] === "'") return literalString(false);
    if (src[i] === '[') return arrayValue();
    if (src[i] === '{') return inlineTable();
    const m = SCALAR.exec(src.slice(i, i + 64));
    if (!m || !_validDateTimeFields(m[0])) fail();
    i += m[0].length;
    if (i < n && /[A-Za-z0-9_.:+-]/.test(src[i])) fail(); // a scalar that runs on is not one
  };
  try {
    const defs = new Map();
    let current = [];
    while (i < n) {
      ws();
      if (i >= n) break;
      if (src[i] === '#' || src[i] === '\n' || src[i] === '\r') { eol(); continue; }
      if (src[i] === '[') {
        const arrayTable = src[i + 1] === '[';
        i += arrayTable ? 2 : 1; ws();
        const parts = dottedKey(); ws();
        if (src[i] !== ']') fail();
        i += 1;
        if (arrayTable) { if (src[i] !== ']') fail(); i += 1; }
        defineHeader(defs, parts, arrayTable);
        current = parts;
        eol();
        continue;
      }
      const parts = dottedKey(); ws();
      if (src[i] !== '=') fail();
      defineKey(defs, current, parts);
      i += 1; ws(); value(); eol();
    }
    if (appendPath) {
      for (let k = 1; k < appendPath.length; k += 1) {
        const kind = defs.get(id(appendPath.slice(0, k)));
        if (kind !== undefined && kind !== 'table' && kind !== 'implicit') return false;
      }
      defineHeader(defs, appendPath, false);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Mark the folder trusted in Codex's config by appending
 * `[projects."<folder>"]` with `trust_level = "trusted"`, leaving every
 * existing byte of the file as it was.
 *
 * There is no TOML parser here, so this appends only when it is certain the
 * new table is well-formed and cannot collide with anything already in the
 * file:
 * - the file is TOML this module can vouch for ({@link _isAcceptedToml}),
 *   nothing in it is defined twice, and the new table would not contradict
 *   it (a `projects` that is a value, an array of tables, or a dotted-key
 *   table refuses);
 * - the folder appears nowhere in the file, in either quote style (an entry
 *   in any other spelling, or the path inside some other setting, both mean
 *   "leave it alone");
 * - the folder's path holds no control character (a newline or tab in a
 *   directory name), which a TOML key cannot carry unescaped.
 * @param {string} projectPath
 * @param {object} [deps] - `env`, `homedir`, `readFile`, `writeFile`, `rename`, `unlink`, `stat`, `lstat`,
 *   `realpath`, `openExclusive`, `now`, `testEnv`, `realHome`.
 * @returns {{written: boolean, reason: string, store: string}} `reason` is
 *   `seeded` when written, else why not: `no-store`, `unreadable`,
 *   `entry-exists`, `unexpected-shape`, `unsupported-path`, `locked`,
 *   `stale-lock`, `changed-during-write`, `write-failed`, `test-isolation`.
 */
function ensureCodexFolderTrust(projectPath, deps = {}) {
  const d = _deps(deps);
  const file = codexConfigPath(d);
  const answer = (r) => ({ written: r.written, reason: r.reason, store: file });
  if (refusesHostStoreUnderTest(file, deps)) return answer({ written: false, reason: 'test-isolation' });
  const key = _folderKey(projectPath, d);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(key)) return answer({ written: false, reason: 'unsupported-path' });
  const basic = `"${key.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const literal = `'${key}'`;
  return answer(_guardedUpdate(file, (text) => {
    if (text.includes(basic) || text.includes(literal)) return { reason: 'entry-exists' };
    if (!_isAcceptedToml(text, ['projects', key])) return { reason: 'unexpected-shape' };
    let body = text;
    if (body && !body.endsWith('\n')) body += '\n';
    if (body) body += '\n';
    body += `[projects.${basic}]\ntrust_level = "trusted"\n`;
    return { text: body };
  }, d));
}

/**
 * Mark the folder trusted in Grok Build's dedicated trust store by appending
 * `[folders."<folder>"]` with `trusted = true`. Existing bytes and existing
 * decisions are never changed. Unlike the multi-purpose Claude and Codex
 * configs, this trust-only store may be created on first use, preserving the
 * behavior Grok launches have had since #3373.
 * @param {string} projectPath
 * @param {object} [deps] - Writer seams from {@link _deps}.
 * @returns {{written: boolean, reason: string, store: string}}
 */
function ensureGrokFolderTrust(projectPath, deps = {}) {
  let d;
  let file;
  try {
    d = _deps(deps);
    file = grokTrustPath(d);
  } catch {
    return { written: false, reason: 'unreadable', store: null };
  }
  const answer = (r) => ({ written: r.written, reason: r.reason, store: file });
  if (refusesHostStoreUnderTest(file, deps)) return answer({ written: false, reason: 'test-isolation' });
  const key = _folderKey(projectPath, d);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(key)) return answer({ written: false, reason: 'unsupported-path' });
  const basic = `"${key.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const literal = `'${key}'`;
  const entry = `[folders.${basic}]\ntrusted = true\n`;
  const update = _guardedUpdate(file, (text) => {
    if (text.includes(basic) || text.includes(literal)) return { reason: 'entry-exists' };
    if (!_isAcceptedToml(text, ['folders', key])) return { reason: 'unexpected-shape' };
    let body = text;
    if (body && !body.endsWith('\n')) body += '\n';
    if (body) body += '\n';
    return { text: body + entry };
  }, d);
  return answer(update.reason === 'no-store' ? _guardedCreate(file, entry, d) : update);
}

/**
 * Mark the folder trusted in Antigravity CLI's dedicated JSON trust store by
 * adding `"<folder>": "TRUST_FOLDER"`. Any existing decision for the folder
 * is preserved byte for byte, including a future or explicit distrust value.
 * @param {string} projectPath
 * @param {object} [deps] - Writer seams from {@link _deps}.
 * @returns {{written: boolean, reason: string, store: (string|null)}}
 */
function ensureAntigravityFolderTrust(projectPath, deps = {}) {
  let d;
  let file;
  try {
    d = _deps(deps);
    file = antigravityTrustPath(d);
  } catch {
    return { written: false, reason: 'unreadable', store: null };
  }
  const answer = (r) => ({ written: r.written, reason: r.reason, store: file });
  if (refusesHostStoreUnderTest(file, deps)) return answer({ written: false, reason: 'test-isolation' });
  const key = _folderKey(projectPath, d);
  const newline = '\n';
  const initial = JSON.stringify({ [key]: 'TRUST_FOLDER' }, null, 2) + newline;
  const update = _guardedUpdate(file, (text) => {
    let config;
    try {
      config = JSON.parse(text);
    } catch {
      return { reason: 'unparseable' };
    }
    if (!_isPlainObject(config)) return { reason: 'unexpected-shape' };
    if (Object.prototype.hasOwnProperty.call(config, key)) return { reason: 'entry-exists' };
    return { text: JSON.stringify({ ...config, [key]: 'TRUST_FOLDER' }, null, 2) + (text.endsWith(newline) ? newline : '') };
  }, d);
  return answer(update.reason === 'no-store' ? _guardedCreate(file, initial, d) : update);
}

/** The engines whose trust store this module writes, by base engine id. */
const WRITERS = Object.freeze({
  antigravity: ensureAntigravityFolderTrust,
  claude: ensureClaudeFolderTrust,
  codex: ensureCodexFolderTrust,
  grok: ensureGrokFolderTrust
});

/**
 * Seed the engine's trust store for a folder, when this module has a writer
 * for that engine.
 * @param {string} engineId - The base engine id (`startupDialog.profileIdOf`).
 * @param {string} projectPath
 * @param {object} [deps] - Passed to the writer.
 * @returns {{written: boolean, reason: string, store: (string|null)}} `reason`
 *   is `no-writer` for an engine this module does not write for.
 */
function ensureFolderTrust(engineId, projectPath, deps = {}) {
  const writer = Object.prototype.hasOwnProperty.call(WRITERS, engineId) ? WRITERS[engineId] : null;
  if (!writer) return { written: false, reason: 'no-writer', store: null };
  if (isProtectedFolder(projectPath, deps)) return { written: false, reason: 'protected-folder', store: null };
  return writer(projectPath, deps);
}

/**
 * The configured projects folder, or null when it cannot be read. Both modules
 * are loaded here and not at the top: each reaches this one while loading.
 * @returns {string|null}
 */
function _configuredProjectsDir() {
  try {
    return require('./projects').resolveProjectsDir(require('./store').config.load().projectsDir);
  } catch {
    return null;
  }
}

/**
 * Whether two paths are the same folder on disk. Compared by device and inode,
 * so a symlink, a bind mount or another letter case of one folder is still
 * that folder; by resolved path when either cannot be read.
 * @param {string} a
 * @param {string} b
 * @param {object} d - Filled deps.
 * @returns {boolean}
 */
function _sameFolder(a, b, d) {
  try {
    const x = d.stat(a);
    const y = d.stat(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return path.resolve(_folderKey(a, d)) === path.resolve(_folderKey(b, d));
  }
}

/**
 * Whether a folder is too broad to be trusted: the user's home folder, the
 * disk root, the projects folder itself, or any folder above one of them.
 * Trusting one would extend to files no project setting is about.
 * @param {string} folder
 * @param {object} [deps] - Seams: `homedir`, `stat`, `realpath`, and `projectsDir` (`() => string|null`).
 * @returns {boolean} False for no folder at all.
 */
function isProtectedFolder(folder, deps = {}) {
  if (!folder) return false;
  const d = _deps(deps);
  const projectsDir = (deps.projectsDir || _configuredProjectsDir)();
  for (const broad of [d.homedir(), projectsDir]) {
    if (!broad) continue;
    // Both spellings are walked up: the folders above a symlink and those above its target differ.
    for (const start of new Set([path.resolve(broad), path.resolve(_folderKey(broad, d))])) {
      for (let at = start; ; at = path.dirname(at)) {
        if (_sameFolder(folder, at, d)) return true;
        if (path.dirname(at) === at) break;
      }
    }
  }
  return _sameFolder(folder, path.parse(path.resolve(folder)).root, d);
}

/** Why a writer wrote nothing, by its `reason`, completing "… because …". */
const NOT_WRITTEN_BECAUSE = Object.freeze({
  'no-store': 'the engine has not created that file yet',
  unreadable: 'that file could not be read',
  unparseable: 'that file could not be understood',
  'unexpected-shape': 'that file has a form TangleClaw does not know',
  'unsupported-path': 'the folder\'s path has a control character in it',
  'entry-exists': 'that file already has another answer for this folder, which TangleClaw does not change',
  locked: 'another launch was writing that file',
  'stale-lock': 'a lock file left beside it blocks the write',
  'changed-during-write': 'that file changed at the same moment',
  'store-appeared': 'that file was created at the same moment',
  'write-failed': 'the write failed',
  error: 'the write failed',
  'protected-folder': 'this folder is the home folder, the disk root or the projects folder, or lies above one of them'
});

/**
 * Say why a writer left the engine's trust record unwritten.
 * @param {string} reason - A writer's `reason`.
 * @returns {string|null} A clause that completes "because …"; null when nothing is
 *   missing (`seeded`, `already-trusted`) or the engine keeps no such record (`no-writer`).
 */
function whyNotWritten(reason) {
  if (reason === 'seeded' || reason === 'already-trusted' || reason === 'no-writer') return null;
  return Object.hasOwn(NOT_WRITTEN_BECAUSE, reason) ? NOT_WRITTEN_BECAUSE[reason] : `of an unnamed reason (${reason})`;
}

module.exports = {
  refusesHostStoreUnderTest,
  claudeConfigPath,
  codexConfigPath,
  grokTrustPath,
  antigravityTrustPath,
  ensureClaudeFolderTrust,
  ensureCodexFolderTrust,
  ensureGrokFolderTrust,
  ensureAntigravityFolderTrust,
  ensureFolderTrust,
  isProtectedFolder,
  whyNotWritten,
  WRITERS,
  STALE_LOCK_MS
};
