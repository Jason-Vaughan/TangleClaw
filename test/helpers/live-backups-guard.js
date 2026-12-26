'use strict';

/**
 * Keeps the self-updater's tests out of the machine's real backups folder
 * (#4245).
 *
 * The updater writes a database copy and copies of edited files into
 * `~/.tangleclaw/backups` before it changes anything. A test that forgets to
 * point that at a folder of its own writes into the real one, where its files
 * look like the operator's rollback copies. This guard refuses the write before
 * it happens.
 *
 * It looks at the paths passed to `fs` and at nothing else: it never lists,
 * opens or stats the folder. SQLite writes past `fs`, but the updater creates
 * the folder through `fs.mkdirSync` first, so that route is refused there.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** The `fs` functions that can create, change or remove something at a path. */
const WRITERS = ['appendFileSync', 'chmodSync', 'copyFileSync', 'cpSync', 'createWriteStream', 'linkSync', 'mkdirSync', 'mkdtempSync',
  'openSync', 'renameSync', 'rmSync', 'rmdirSync', 'symlinkSync', 'truncateSync', 'unlinkSync', 'utimesSync', 'writeFileSync'];

/**
 * Refuse every `fs` write into these folders until `release()` is called.
 * @param {string[]} dirs - Absolute folder paths
 * @returns {{refused: string[], release: () => void}} `refused` has one line per
 *   refused write: the function and where the test asked for it
 */
function refuseWritesInto(dirs) {
  const roots = dirs.map((d) => path.resolve(d));
  const inside = (p) => typeof p === 'string' && roots.some((r) => path.resolve(p) === r || path.resolve(p).startsWith(r + path.sep));
  const refused = [];
  const originals = {};
  for (const name of WRITERS) {
    const original = fs[name];
    originals[name] = original;
    fs[name] = function guardedWrite(...args) {
      // The second argument is a path only for the calls that take two; for the
      // others it is text or options, and text never resolves into the folder.
      const paths = ['copyFileSync', 'cpSync', 'linkSync', 'renameSync', 'symlinkSync'].includes(name) ? args.slice(0, 2) : args.slice(0, 1);
      if (!paths.some(inside)) return original.apply(this, args);
      const frame = (new Error().stack || '').split('\n').find((line) => /\.test\.js:\d+/.test(line));
      refused.push(`fs.${name}, asked for${frame ? ` ${frame.trim()}` : ' outside a test file'}`);
      throw new Error(`live backups guard: fs.${name} into the real backups folder is refused; point applier._internal.backupDir at a folder of the test's own`);
    };
  }
  return { refused, release: () => { Object.assign(fs, originals); } };
}

/**
 * Guard the real backups folder for the rest of this process: the one the
 * updater would use now, and the one under this user's home. Call it once, at
 * the top of a test file, before any test redirects the updater.
 *
 * The updater turns a failed backup into an ordinary refusal, which a test may
 * well expect. So a refused write also fails the whole file when it ends, the
 * way the tier guards do (`preload-medium.js`).
 * @param {object} applier - `lib/update-applier`
 * @returns {{refused: string[], dirs: string[]}}
 */
function guardLiveBackups(applier) {
  const dirs = [applier._internal.backupDir(), path.join(os.homedir(), '.tangleclaw', 'backups')];
  const { refused } = refuseWritesInto(dirs);
  process.on('exit', () => {
    if (refused.length === 0) return;
    process.stderr.write(`[live-backups-guard] ${refused.length} write(s) into the real backups folder refused:\n${refused.map((r) => `  ${r}\n`).join('')}`);
    process.exitCode = 1;
  });
  return { refused, dirs };
}

module.exports = { guardLiveBackups, refuseWritesInto };
