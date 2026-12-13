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
 * - It never creates a store the engine has not created itself. A missing
 *   file is an engine that has never run here, and its first run writes
 *   more than a trust entry.
 * - It never changes an entry the store already has for the folder. An
 *   existing entry is either already trusted or the operator's own answer,
 *   and a folder the operator marked untrusted stays untrusted.
 * - It writes nothing when it cannot be sure what the file says (unreadable,
 *   unparseable, or a shape it does not recognise). The launch then meets
 *   the dialog exactly as it would have without this.
 * - A write goes to a temporary file in the same directory, keeps the
 *   original's permission bits, and is renamed over the original, so a
 *   reader never sees a half-written file. A symlinked store is written
 *   through to its target, never replaced by a plain file.
 * - Nothing here throws: every failure is an answer with a reason.
 * - Inside a Node test-runner process, a writer that was not pointed at a
 *   store of its own refuses ({@link refusesHostStoreUnderTest}), so no test
 *   can write the real stores of the machine running it.
 *
 * The caller decides whether to seed at all. This module does not read
 * `acceptFolderTrust`; `lib/sessions.js` calls it only for a project whose
 * config says exactly `true`.
 *
 * @module lib/folder-trust
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * The deps every writer takes, filled with the real ones.
 * @param {object} [deps]
 * @returns {{env: object, homedir: Function, readFile: Function, writeFile: Function, rename: Function,
 *   unlink: Function, stat: Function, lstat: Function, realpath: Function}}
 */
function _deps(deps = {}) {
  return {
    env: deps.env || process.env,
    homedir: deps.homedir || os.homedir,
    readFile: deps.readFile || ((f) => fs.readFileSync(f, 'utf8')),
    writeFile: deps.writeFile || ((f, text, opts) => fs.writeFileSync(f, text, opts)),
    rename: deps.rename || fs.renameSync,
    unlink: deps.unlink || fs.unlinkSync,
    stat: deps.stat || fs.statSync,
    lstat: deps.lstat || fs.lstatSync,
    realpath: deps.realpath || fs.realpathSync
  };
}

/**
 * Whether a writer must refuse because it would reach the host's own store
 * from inside a test (#3702 safety invariant): Node's test runner sets
 * `NODE_TEST_CONTEXT` in every test process, and a test that has not pointed
 * the writer at a store of its own (`deps.homedir` or `deps.env`) would
 * otherwise write the real `~/.claude.json` or `~/.codex/config.toml` of
 * whatever machine runs the suite -- a launch test with `acceptFolderTrust:
 * true` is enough. Production never runs under the test runner, so this
 * never refuses a real launch.
 * @param {object} [deps]
 * @param {object} [env] - The process environment to read (seam).
 * @returns {boolean}
 */
function refusesHostStoreUnderTest(deps = {}, env = process.env) {
  return !!env.NODE_TEST_CONTEXT && !deps.homedir && !deps.env;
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
 * Read a store's text, or say why not.
 * @param {string} file
 * @param {object} d - Filled deps.
 * @returns {{text: string}|{reason: string}}
 */
function _read(file, d) {
  try {
    return { text: d.readFile(file) };
  } catch (err) {
    return { reason: err && err.code === 'ENOENT' ? 'no-store' : 'unreadable' };
  }
}

/**
 * Replace `file`'s contents with `text` without a reader ever seeing a
 * partial file: write a sibling temporary file with the original's
 * permission bits, then rename it over the original. A symlink is followed
 * to its target, so the link itself survives.
 * @param {string} file
 * @param {string} text
 * @param {object} d - Filled deps.
 * @returns {void}
 * @throws When the write or rename fails; the temporary file is removed first.
 */
function _atomicReplace(file, text, d) {
  let target = file;
  if (d.lstat(file).isSymbolicLink()) target = d.realpath(file);
  const mode = d.stat(target).mode & 0o777;
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.tangleclaw-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    d.writeFile(tmp, text, { mode, flag: 'wx' });
    d.rename(tmp, target);
  } catch (err) {
    try { d.unlink(tmp); } catch { /* the temporary file was never created, or is already gone */ }
    throw err;
  }
}

/**
 * Mark the folder trusted in Claude Code's global config, by setting
 * `projects["<folder>"].hasTrustDialogAccepted = true` and keeping every
 * other key of that entry, of every other project, and of the file.
 *
 * Claude Code rewrites this file itself while it runs, so the file is read
 * again just before the rename; when another writer changed it in between,
 * the merge is redone on what that writer left, once. A second change in
 * that window gives up rather than overwrite it.
 * @param {string} projectPath
 * @param {object} [deps] - `env`, `homedir`, `readFile`, `writeFile`, `rename`, `unlink`, `stat`, `lstat`, `realpath`.
 * @returns {{written: boolean, reason: string, store: string}} `reason` is
 *   `seeded` when written, else why not: `no-store`, `unreadable`,
 *   `unparseable`, `unexpected-shape`, `already-trusted`, `changed-during-write`, `write-failed`,
 *   `test-isolation` ({@link refusesHostStoreUnderTest}).
 */
function ensureClaudeFolderTrust(projectPath, deps = {}) {
  const d = _deps(deps);
  const file = claudeConfigPath(d);
  const answer = (written, reason) => ({ written, reason, store: file });
  if (refusesHostStoreUnderTest(deps)) return answer(false, 'test-isolation');
  const key = _folderKey(projectPath, d);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const read = _read(file, d);
    if (read.reason) return answer(false, read.reason);
    let config;
    try {
      config = JSON.parse(read.text);
    } catch {
      return answer(false, 'unparseable');
    }
    if (!_isPlainObject(config)) return answer(false, 'unexpected-shape');
    const projects = config.projects;
    if (projects !== undefined && !_isPlainObject(projects)) return answer(false, 'unexpected-shape');
    const entry = projects ? projects[key] : undefined;
    if (entry !== undefined && !_isPlainObject(entry)) return answer(false, 'unexpected-shape');
    if (entry && entry.hasTrustDialogAccepted === true) return answer(false, 'already-trusted');
    const next = { ...config, projects: { ...(projects || {}), [key]: { ...(entry || {}), hasTrustDialogAccepted: true } } };
    // Claude Code writes the file with two-space indentation; a trailing
    // newline is kept only when the original had one.
    const text = JSON.stringify(next, null, 2) + (read.text.endsWith('\n') ? '\n' : '');
    const again = _read(file, d);
    if (again.reason) return answer(false, again.reason);
    if (again.text !== read.text) continue;
    try {
      _atomicReplace(file, text, d);
    } catch {
      return answer(false, 'write-failed');
    }
    return answer(true, 'seeded');
  }
  return answer(false, 'changed-during-write');
}

/**
 * The TOML basic-string spelling of a key: backslash and double quote are
 * the only characters a filesystem path could carry that need escaping.
 * @param {string} s
 * @returns {string}
 */
function _tomlBasicString(s) {
  return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Mark the folder trusted in Codex's config by appending
 * `[projects."<folder>"]` with `trust_level = "trusted"`, leaving every
 * existing byte of the file as it was.
 *
 * There is no TOML parser here, so this appends only when it is certain the
 * new table cannot collide with anything already in the file:
 * - the folder appears nowhere in the file, in either quote style (an entry
 *   in any other spelling, or the path inside some other setting, both mean
 *   "leave it alone");
 * - nothing assigns `projects` as a value (`projects = {...}`), which a
 *   `[projects."..."]` table would contradict;
 * - the file's `"""` and `'''` multi-line strings are all closed, so the
 *   appended text is not swallowed by one.
 * @param {string} projectPath
 * @param {object} [deps] - `env`, `homedir`, `readFile`, `writeFile`, `rename`, `unlink`, `stat`, `lstat`, `realpath`.
 * @returns {{written: boolean, reason: string, store: string}} `reason` is
 *   `seeded` when written, else why not: `no-store`, `unreadable`,
 *   `entry-exists`, `unexpected-shape`, `changed-during-write`, `write-failed`,
 *   `test-isolation` ({@link refusesHostStoreUnderTest}).
 */
function ensureCodexFolderTrust(projectPath, deps = {}) {
  const d = _deps(deps);
  const file = codexConfigPath(d);
  const answer = (written, reason) => ({ written, reason, store: file });
  if (refusesHostStoreUnderTest(deps)) return answer(false, 'test-isolation');
  const key = _folderKey(projectPath, d);
  const read = _read(file, d);
  if (read.reason) return answer(false, read.reason);
  const text = read.text;
  const basic = _tomlBasicString(key);
  const literal = `'${key}'`;
  if (text.includes(basic) || text.includes(literal)) return answer(false, 'entry-exists');
  if (/^[ \t]*projects[ \t]*=/m.test(text)) return answer(false, 'unexpected-shape');
  if ((text.split('"""').length - 1) % 2 !== 0 || (text.split("'''").length - 1) % 2 !== 0) return answer(false, 'unexpected-shape');
  let body = text;
  if (body && !body.endsWith('\n')) body += '\n';
  if (body) body += '\n';
  body += `[projects.${basic}]\ntrust_level = "trusted"\n`;
  const again = _read(file, d);
  if (again.reason) return answer(false, again.reason);
  if (again.text !== text) return answer(false, 'changed-during-write');
  try {
    _atomicReplace(file, body, d);
  } catch {
    return answer(false, 'write-failed');
  }
  return answer(true, 'seeded');
}

/** The engines whose trust store this module writes, by base engine id. */
const WRITERS = Object.freeze({ claude: ensureClaudeFolderTrust, codex: ensureCodexFolderTrust });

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
  return writer(projectPath, deps);
}

module.exports = {
  refusesHostStoreUnderTest,
  claudeConfigPath,
  codexConfigPath,
  ensureClaudeFolderTrust,
  ensureCodexFolderTrust,
  ensureFolderTrust,
  WRITERS
};
