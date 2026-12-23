'use strict';

/**
 * The Large tier's preload: loaded with `node --test --require` ahead of
 * every test file in the tier, in the runner's child processes too.
 *
 * Unlike `preload-small.js`/`preload-medium.js`, this carries no guard — the
 * Large tier is allowed to spawn subprocesses, open databases and listen on
 * sockets. Its only job (#3819, `A6819-REL-1`) is disabling fsync-per-commit
 * for this tier's temp SQLite databases — see `sqlite-test-sync.js` for the
 * full contract and why.
 *
 * It also writes an absolute `--require` of itself into
 * `process.env.NODE_OPTIONS`, so a grandchild a Large test spawns itself —
 * a scratch `node server.js` (`scripts/with-scratch-server.js`), a helper
 * script — loads this preload too, without that test passing `--require`.
 * A `--require` on the runner's own command line reaches the runner's
 * per-file children but no further, and a scratch server migrating a fresh
 * database with fsync-per-commit missed its 15s ready probe on `monad-1`'s
 * overlayfs `/tmp` (W1-D6, `A6819-W1D6-SCRATCH-DISPOSITION`). Only
 * `node:` built-ins are required here, so loading this preload never pulls
 * `lib/store.js` or `lib/engines.js` into a process that did not ask for them.
 */

const fs = require('node:fs');
const path = require('node:path');
const { installSqliteTestSync } = require('./sqlite-test-sync');

installSqliteTestSync();

/**
 * Split a `NODE_OPTIONS` value into tokens the way Node itself does:
 * whitespace separates tokens outside double quotes; a double quote opens or
 * closes a quoted run; inside quotes a backslash escapes the next character,
 * and outside quotes a backslash is literal.
 * @param {string} value - A `NODE_OPTIONS` value.
 * @returns {string[]}
 */
function tokenizeNodeOptions(value) {
  const tokens = [];
  let current = '';
  let inToken = false;
  let inQuotes = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (inQuotes) {
      if (ch === '\\' && i + 1 < value.length) { current += value[++i]; continue; }
      if (ch === '"') { inQuotes = false; continue; }
      current += ch;
      continue;
    }
    if (ch === '"') { inQuotes = true; inToken = true; continue; }
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(current); current = ''; inToken = false; }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

/**
 * The canonical form of a path for comparison: absolute against `cwd`, and
 * symlinks resolved when the path exists (falling back to the plain absolute
 * form when it does not, so an unresolvable path still compares sanely).
 * @param {string} p - A path as written in a `--require` token.
 * @param {string} cwd - The directory a relative path resolves against.
 * @returns {string}
 */
function canonicalPath(p, cwd) {
  const abs = path.resolve(cwd, p);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Not resolvable on disk (a stale or relative-to-elsewhere token): the
    // plain absolute form is the best comparison available, never a throw.
    return abs;
  }
}

/**
 * Whether `NODE_OPTIONS` already carries a `--require`/`-r` of `target`, in
 * any spelling Node accepts (`--require X`, `--require=X`, `-r X`), with `X`
 * absolute, relative to `cwd`, or a symlink to it.
 * @param {string} value - A `NODE_OPTIONS` value.
 * @param {string} target - The preload's own absolute path.
 * @param {string} [cwd] - The directory a relative token resolves against.
 * @returns {boolean}
 */
function hasRequireOf(value, target, cwd = process.cwd()) {
  const want = canonicalPath(target, cwd);
  const tokens = tokenizeNodeOptions(value);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    let arg = null;
    if ((tok === '--require' || tok === '-r') && i + 1 < tokens.length) arg = tokens[++i];
    else if (tok.startsWith('--require=')) arg = tok.slice('--require='.length);
    if (arg !== null && canonicalPath(arg, cwd) === want) return true;
  }
  return false;
}

/**
 * The `--require <path>` token for `file`, quoted only when Node's
 * `NODE_OPTIONS` parser needs it: a path with whitespace, a double quote or
 * a backslash is wrapped in double quotes with `\` and `"` escaped; any
 * other path is left plain.
 * @param {string} file - An absolute path.
 * @returns {string}
 */
function requireToken(file) {
  if (/^[^\s"\\]+$/.test(file)) return `--require ${file}`;
  return `--require "${file.replace(/[\\"]/g, '\\$&')}"`;
}

/**
 * `value` with a `--require` of `file` appended, or `value` unchanged when
 * it already carries one. Existing content and ordering are kept as is.
 * @param {string|undefined} value - The current `NODE_OPTIONS`.
 * @param {string} file - The preload's own absolute path.
 * @param {string} [cwd] - The directory a relative token resolves against.
 * @returns {string}
 */
function withSelfRequire(value, file, cwd) {
  const current = value || '';
  if (hasRequireOf(current, file, cwd)) return current;
  const token = requireToken(file);
  return current === '' ? token : `${current} ${token}`;
}

process.env.NODE_OPTIONS = withSelfRequire(process.env.NODE_OPTIONS, __filename);

module.exports = { tokenizeNodeOptions, hasRequireOf, requireToken, withSelfRequire };
