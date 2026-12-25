'use strict';

/**
 * Give a new checkout the `.prawduct/project-state.yaml` it needs (#4165).
 *
 * In a repository that ignores that file, a clone or a worktree arrives
 * without it. Where the project's backlog has moved to GitHub Issues, Prawduct
 * then takes the old `.prawduct/backlog.md` for the live one and offers to
 * migrate it a second time, which would create every issue twice.
 *
 * The file switches a project to GitHub Issues, so it is written only when the
 * checkout itself says that already happened: git ignores the file (elsewhere
 * a missing one is the project's own business, and writing it would leave the
 * checkout with a change to commit), and `backlog.md` opens with the "frozen
 * history" notice that links the issues. The repository is read from that
 * notice, never from the `origin` remote, which in a fork is another one.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const STATE_FILE = '.prawduct/project-state.yaml';
/** The notice stands at the top of the file; this much of it is read. */
const NOTICE_BYTES = 4096;
const GIT_TIMEOUT_MS = 5000;

/**
 * Read the start of a regular file, or null when there is none. A link is not
 * followed: a repository could point one anywhere on this machine.
 * @param {string} file
 * @returns {Promise<string|null>}
 */
async function _readStart(file) {
  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) return null;
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(NOTICE_BYTES), 0, NOTICE_BYTES, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(err.code)) return null;
    throw err;
  } finally {
    if (handle) await handle.close();
  }
}

/**
 * The GitHub repository a frozen backlog says its items moved to.
 * @param {string|null} text - The start of `backlog.md`.
 * @returns {string|null} `owner/repo`, or null when the notice is missing or names no repository, or several.
 */
function _movedTo(text) {
  // Only the quoted block at the top is the notice: an item further down can
  // quote the same words. A blank line is spelled without `\s`, which matches a
  // line break too: a run of them could then be split in 2^n ways, and trying
  // them all would hold the server.
  const notice = /^(?:#[^\n]*\n|[^\S\n]*\n)*((?:>[^\n]*(?:\n|$))+)/.exec(text || '');
  if (!notice || !/\bFROZEN HISTORY\b/i.test(notice[1])) return null;
  const links = notice[1].matchAll(/https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9._-]*)\/issues\b/g);
  const repos = new Set([...links].map((m) => m[1]));
  return repos.size === 1 ? [...repos][0] : null;
}

/**
 * Whether git ignores the state file in this checkout.
 * @param {string} projectPath
 * @returns {Promise<boolean>} False too when the folder is not a git checkout.
 * @throws {Error} When git could not answer, as for a checkout another user owns.
 */
function _isIgnored(projectPath) {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  return new Promise((resolve, reject) => {
    execFile('git', ['check-ignore', '--quiet', '--', STATE_FILE], { cwd: projectPath, env, timeout: GIT_TIMEOUT_MS }, (err, _stdout, stderr) => {
      if (!err) resolve(true);
      else if (err.code === 1) resolve(false);
      // 128 is any fatal error: no checkout here, or one git cannot use.
      else if (err.code === 128 && !fs.existsSync(path.join(projectPath, '.git'))) resolve(false);
      else if (err.code === 128) reject(new Error(`git could not use this checkout: ${stderr.trim().split('\n')[0]}`));
      else reject(new Error(err.killed ? 'git did not answer in time' : `git failed (${err.code})`));
    });
  });
}

/**
 * What stands at a path, without following a link.
 * @param {string} file
 * @returns {Promise<fs.Stats|null>} Null when nothing is there.
 */
async function _lstat(file) {
  try {
    return await fs.promises.lstat(file);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

/**
 * Write a file that is not there yet. When the writing fails, the file is
 * removed again: one left empty would count as the project's own from then on.
 * @param {string} file
 * @param {string} text
 * @returns {Promise<void>}
 * @throws {Error} `EEXIST` when a file is already there, or lands meanwhile: that one wins.
 */
async function _createFile(file, text) {
  const handle = await fs.promises.open(file, 'wx');
  try {
    await handle.writeFile(text);
  } catch (err) {
    await fs.promises.rm(file, { force: true });
    throw err;
  } finally {
    await handle.close();
  }
}

/**
 * Create `.prawduct/project-state.yaml` in a checkout that needs it, and do
 * nothing in any other. An existing file is never changed. A failure is
 * returned, not thrown, so that it cannot stop the project from being set up.
 * @param {string} projectPath - The checkout's folder.
 * @returns {Promise<{created: boolean, errors: string[]}>}
 */
async function seedPrawductStateIfNeeded(projectPath) {
  const nothing = { created: false, errors: [] };
  try {
    const folder = await _lstat(path.join(projectPath, '.prawduct'));
    if (!folder || !folder.isDirectory()) return nothing;
    const repo = _movedTo(await _readStart(path.join(projectPath, '.prawduct', 'backlog.md')));
    if (!repo || await _lstat(path.join(projectPath, STATE_FILE)) || !(await _isIgnored(projectPath))) return nothing;
    await _createFile(path.join(projectPath, STATE_FILE),
      `# ${STATE_FILE}: per-checkout, gitignored, not a copy of another clone's.\nbacklog_service_repo: ${repo}\n`);
    return { created: true, errors: [] };
  } catch (err) {
    if (err.code === 'EEXIST') return nothing;
    return { created: false, errors: [`Failed to create ${STATE_FILE}: ${err.message}`] };
  }
}

module.exports = { seedPrawductStateIfNeeded };
