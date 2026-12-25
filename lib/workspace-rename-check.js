'use strict';

/**
 * Workspace Rename Orphaned Engine State Detector & Warning (#1370 Slice 1,
 * v5.61.0 Car 61-D, Architect Ruling A1370).
 *
 * TangleClaw is engine-neutral: a workspace is just a directory, and renaming
 * or moving it is an ordinary filesystem operation TangleClaw itself never
 * blocks. The problem is that most AI engines key their OWN session state by
 * the workspace's ABSOLUTE PATH, not by any project identity TangleClaw
 * tracks -- so a rename that TangleClaw sees as harmless silently orphans
 * that engine's memory, and the next session in the renamed directory boots
 * with total amnesia (#1370's own words).
 *
 * **Verified, not guessed, engine mechanics** (read from the real,
 * already-shipped adapters in `lib/transcript.js` before writing this
 * module, per this project's own "verify a claim before building on it"
 * discipline):
 * - **Claude Code**: `~/.claude/projects/<path with every character but
 *   letters and digits replaced by `-`>/<session-uuid>.jsonl`
 *   (`lib/transcript.js#_encodeDir`, reused here rather than re-derived). A
 *   rename changes the encoded directory NAME itself, so the old directory
 *   becomes unreachable at the OS level the instant the workspace is renamed
 *   -- the engine state does not move with it.
 * - **Codex**: a flat `~/.codex/sessions/**\/*.jsonl` tree; each rollout
 *   records its OWN `cwd` as content on its first line
 *   (`lib/transcript.js#_codexResolve`), never as a directory name. A
 *   rename does not move or rename any Codex file -- it orphans a rollout
 *   by making its recorded `cwd` stale, so no later lookup by the NEW path
 *   will ever find it again.
 *
 * **Deliberately out of Slice 1** (documented here rather than guessed at):
 * live tmux pane cwd and git worktree pointers, both named in the issue's
 * own sketch. Neither has an existing, verified read path in this codebase
 * (`lib/tmux.js` has no pane-cwd listing today), and inventing one for a
 * narrow Slice 1 risks reporting a false orphan risk. A later slice that
 * adds a verified reader for either should extend {@link detectOrphanedEngineState}
 * -- the `affectedEngines` shape already has room for more entries.
 * Gemini is a documented stub for the same reason: no verified path-keying
 * mechanism for it exists in this codebase yet (`lib/transcript.js`'s own
 * `UNSUPPORTED_HARNESSES` treats it the same way).
 *
 * @module lib/workspace-rename-check
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const transcript = require('./transcript');
const { shellWord } = require('./shell-word');

/** Engines this module can actually detect orphaned state for, today. */
const SUPPORTED_ENGINES = Object.freeze(['claude', 'codex']);

/** Injectable seams so tests never touch the real `~/.claude`/`~/.codex`. */
const _internal = {
  claudeHome: () => path.join(os.homedir(), '.claude'),
  codexHome: () => path.join(os.homedir(), '.codex'),
  ignoresLetterCase: _ignoresLetterCase
};

/**
 * Whether the disk where `place` is, or was, treats names that differ only by
 * letter case as one name, as a Mac's disk does unless it was formatted
 * otherwise (#4193). Asked of the disk, not read from the platform: a Mac can
 * have a case-sensitive disk and a Linux machine a case-insensitive one. The
 * answer comes from a name that is there, looked up with its letters' case
 * swapped; nothing is written. That name is `place`'s own, or one beside it
 * when `place` is gone or has no letter in its name. `false` when no name
 * there has a letter, or the directory cannot be read.
 * @param {string} place - Absolute path.
 * @returns {boolean}
 */
function _ignoresLetterCase(place) {
  const dir = path.dirname(place);
  const own = path.basename(place);
  const hasLetter = (name) => /[a-z]/i.test(name);
  const swapped = (name) => name.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  try {
    const name = hasLetter(own) && fs.existsSync(place) ? own : fs.readdirSync(dir).find(hasLetter);
    if (!name) return false;
    const asWritten = fs.lstatSync(path.join(dir, name));
    const asSwapped = fs.lstatSync(path.join(dir, swapped(name)));
    return asWritten.dev === asSwapped.dev && asWritten.ino === asSwapped.ino;
  } catch {
    return false;
  }
}

/**
 * Whether two absolute paths name the same place: the same spelling, or
 * spellings that differ only by letter case on a disk that ignores it
 * (#4193). Compares spellings, so it also answers for a path that is gone,
 * as a project's old path is once its folder has been renamed.
 * @param {string} a - The one the disk is asked about.
 * @param {string} b
 * @returns {boolean}
 */
function _isSamePlace(a, b) {
  return a === b || (a.toLowerCase() === b.toLowerCase() && _internal.ignoresLetterCase(a));
}

/**
 * Every `.jsonl` file directly inside `dir`, or `[]` when `dir` does not
 * exist or is not a directory. Never throws.
 * @param {string} dir
 * @returns {string[]} Absolute file paths.
 */
function _jsonlFilesIn(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isFile() && e.name.endsWith('.jsonl')).map((e) => path.join(dir, e.name));
}

/**
 * Every `.jsonl` file under `root`, recursively, bounded to a sane depth so
 * a pathological home directory cannot make this walk unbounded. Never
 * throws; a directory this process cannot read is silently skipped.
 * @param {string} root
 * @param {number} [maxDepth]
 * @returns {string[]}
 */
function _walkJsonlFiles(root, maxDepth = 6) {
  const out = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
  }
  return out;
}

/**
 * Read a rollout/transcript file's own recorded `cwd`, from whichever of its
 * first few JSONL lines carries one. Bounded read (first 64 KiB); never
 * throws.
 * @param {string} file
 * @returns {string|null}
 */
function _recordedCwd(file) {
  let text;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(64 * 1024);
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      text = buf.toString('utf8', 0, read);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      const cwd = parsed && (parsed.cwd || (parsed.payload && parsed.payload.cwd));
      if (typeof cwd === 'string' && cwd) return cwd;
    } catch {
      // Not a parseable line (truncated mid-write, or not JSON this early) -- try the next.
    }
  }
  return null;
}

/**
 * The transcripts in Claude Code's encoded directory for `workspacePath`,
 * split by whose they are (#4058). Claude names that directory after the
 * path with every character but letters and digits turned into `-`
 * (`lib/transcript.js#_encodeDir`), so `my_app`, `my-app` and `my app` in
 * one parent all SHARE a directory, and so do `My_App` and `my-app` on a
 * disk that ignores letter case (#4193). The directory name alone cannot say
 * which project a transcript belongs to, but each transcript records its
 * own `cwd` (the same rule `lib/transcript.js#_searchDirs` matches on):
 * - `own`: recorded for `workspacePath`, in any letter case where the disk
 *   ignores it (a folder renamed by hand from `App` to `app` is still the
 *   project stored as `App`);
 * - `foreign`: recorded for a DIFFERENT path that Claude spells as this same
 *   directory and that is still there, i.e. another project's whose name
 *   differs only by punctuation or letter case;
 * - `unattributed`: no `cwd` in its first lines, or a `cwd` that names no
 *   sibling. Claude never rewrites a transcript's recorded `cwd`, so after
 *   `old -> new` the files still say `old`, whether the rename moved them to
 *   another directory or, for `my_app -> my-app`, left them in this one. They
 *   belong to whichever project this directory names, which the name alone
 *   cannot settle when two share it.
 * `shared` says whether any foreign transcript is present. In a directory
 * that is not shared, every transcript is treated as this project's,
 * unattributed ones included (what every caller assumed before #4058, and
 * what keeps a renamed project's moved-in history its own); in a shared one
 * only the attributed `own` files are, since an unattributed file could be
 * either project's and must not be moved on a guess.
 * @param {string} workspacePath
 * @param {object} [options]
 * @param {string} [options.claudeHome]
 * @returns {{dir: string, own: string[], foreign: string[], unattributed: string[], shared: boolean, mine: string[]}}
 */
function _claudeTranscriptsFor(workspacePath, options = {}) {
  const dir = _claudeDirFor(workspacePath, options);
  const own = [];
  const foreign = [];
  const unattributed = [];
  for (const file of _jsonlFilesIn(dir)) {
    const cwd = _recordedCwd(file);
    if (cwd !== null && _isSamePlace(workspacePath, cwd)) own.push(file);
    else if (cwd !== null && _isSamePlace(dir, _claudeDirFor(cwd, options)) && fs.existsSync(cwd)) foreign.push(file);
    else unattributed.push(file);
  }
  const shared = foreign.length > 0;
  return { dir, own, foreign, unattributed, shared, mine: shared ? own : own.concat(unattributed) };
}

/**
 * Claude Code's own transcript state for exactly `workspacePath`, if any:
 * the transcripts in its encoded directory that are this project's by their
 * recorded `cwd` (#4058), never another project's that merely shares the
 * directory because its name differs only by punctuation or letter case. `shared` and
 * `files` are carried so the migration and its manual step can move only
 * those files when the directory is shared.
 * @param {string} workspacePath
 * @param {object} [options]
 * @param {string} [options.claudeHome]
 * @returns {{engine: 'claude', path: string, fileCount: number, shared: boolean, files: string[]}|null}
 */
function _claudeStateFor(workspacePath, options = {}) {
  const t = _claudeTranscriptsFor(workspacePath, options);
  return t.mine.length > 0 ? { engine: 'claude', path: t.dir, fileCount: t.mine.length, shared: t.shared, files: t.mine } : null;
}

/**
 * What of these transcripts is still where it was: each file, and the
 * companion directory Claude keeps beside one under the session id.
 * @param {string[]} files
 * @returns {string[]}
 */
function _stillThere(files) {
  return files.flatMap((f) => [f, _companionOf(f)]).filter((p) => fs.existsSync(p));
}

/**
 * Where Claude keeps the companion directory of a transcript, if it has one.
 * @param {string} file
 * @returns {string}
 */
function _companionOf(file) {
  return file.slice(0, -'.jsonl'.length);
}

/**
 * Codex's own rollout files whose RECORDED `cwd` equals exactly
 * `workspacePath`, if any. Unlike Claude, these files are not themselves
 * misplaced by a rename -- they are orphaned in the sense that nothing will
 * ever look them up again under the new path.
 * @param {string} workspacePath
 * @param {object} [options]
 * @param {string} [options.codexHome]
 * @returns {{engine: 'codex', path: string, fileCount: number}|null}
 */
function _codexStateFor(workspacePath, options = {}) {
  const home = options.codexHome || _internal.codexHome();
  const root = path.join(home, 'sessions');
  const matches = _walkJsonlFiles(root).filter((f) => _recordedCwd(f) === workspacePath);
  return matches.length > 0 ? { engine: 'codex', path: root, fileCount: matches.length } : null;
}

/**
 * Where Claude Code's own encoded directory for `workspacePath` would live.
 * Shared by {@link _migrationStepFor}, {@link migrateEngineStateOnRename}
 * and {@link decideWorkspaceRename} so the three never compute it three
 * slightly different ways.
 * @param {string} workspacePath
 * @param {object} [options]
 * @param {string} [options.claudeHome]
 * @returns {string}
 */
function _claudeDirFor(workspacePath, options = {}) {
  const home = options.claudeHome || _internal.claudeHome();
  return path.join(home, 'projects', transcript._encodeDir(workspacePath));
}

/**
 * What the manual step for a Claude state moves: the project's own files out
 * of a directory it shares, else everything `*` matches, which leaves hidden
 * files out.
 * @param {{path: string, shared: boolean, files: string[]}} state
 * @returns {string[]} Absolute paths.
 */
function _movedByHand(state) {
  if (state.shared) return _stillThere(state.files);
  try {
    return fs.readdirSync(state.path).filter((name) => !name.startsWith('.')).map((name) => path.join(state.path, name));
  } catch {
    return [];
  }
}

/**
 * A sentence naming which of `paths` the target already holds by that name.
 * The manual step never writes over anything (`mv -n`), so those stay where
 * they are; '' when nothing clashes (#4193). Usually that is `memory/`, which
 * Claude keeps beside the transcripts.
 * @param {string[]} paths - What the step moves, all from one directory.
 * @param {string} targetDir
 * @returns {string}
 */
function _staysBehind(paths, targetDir) {
  const both = paths.filter((p) => fs.existsSync(path.join(targetDir, path.basename(p))));
  if (!both.length) return '';
  return `Both folders hold ${both.map((p) => path.basename(p)).join(', ')}: the command leaves that in ${path.dirname(both[0])}, for you to merge by hand.`;
}

/**
 * The manual terminal command(s) that migrate one engine's state from
 * `fromPath` to `toPath`. Claude's is a real, safe `mv` of its encoded
 * directory, or of what is in it when the target directory already exists;
 * Codex's rollouts cannot be usefully "moved" (nothing reads
 * them by directory name), so its step says so and points at the content
 * fix instead -- never a command that would silently do nothing.
 * @param {{engine: string, path: string}} state
 * @param {string} fromPath
 * @param {string} toPath
 * @param {object} [options]
 * @param {string} [options.claudeHome]
 * @returns {string}
 */
function _migrationStepFor(state, fromPath, toPath, options = {}) {
  if (state.engine === 'claude') {
    const target = _claudeDirFor(toPath, options);
    // #4058: a new name that differs from the old only by punctuation
    // encodes to the SAME directory -- there is nothing to move, and the
    // old step (`mv <dir> <dir>`) would have moved a directory onto itself.
    if (_isSamePlace(state.path, target)) return `Claude Code state at ${state.path} already serves "${toPath}" (the new name encodes to the same directory); nothing to move.`;
    // Naive double-quoting breaks (and can inject commands) on a path
    // containing a `"`, `$`, backtick or backslash -- all legal in a macOS
    // directory name. `shellWord` is this repo's one total escape
    // (lib/shell-word.js); reuse it rather than re-deriving one (I-Gate R1).
    // #4058: a directory shared with another project (one whose name differs
    // only by punctuation or letter case) is never moved whole -- only this project's own
    // transcripts are, by file, so the other project keeps its history.
    if (state.shared && Array.isArray(state.files) && state.files.length) {
      return `mkdir -p ${shellWord(target)} && mv -n ${_stillThere(state.files).map(shellWord).join(' ')} ${shellWord(target)}/`;
    }
    // #4193: `mv <dir> <existing dir>` puts the one inside the other, where
    // nobody looks for transcripts. So move what is in it; `-n` never writes
    // over what the target already holds.
    if (fs.existsSync(target)) return `mv -n ${shellWord(state.path)}/* ${shellWord(target)}/`;
    return `mv ${shellWord(state.path)} ${shellWord(target)}`;
  }
  return `Codex rollout state at ${state.path} is keyed by its own recorded cwd ("${fromPath}"), `
    + 'not a directory name -- it cannot be relocated by moving a file. It stays readable under the OLD path; '
    + 'a Codex session started fresh in the renamed workspace begins new, unlinked history.';
}

/**
 * Whether `state` (one entry from {@link detectOrphanedEngineState}'s
 * `orphanedPaths`) would be auto-migrated by {@link migrateEngineStateOnRename}
 * rather than left for a manual `mv` (#3196). Only Claude's directory-keyed
 * state ever qualifies, and only when nothing already occupies the target
 * encoded directory -- a collision there is exactly the case a human needs
 * to resolve, same as Codex's content-keyed rollouts always are. The
 * directory the state already sits in is not a collision (#4058).
 * @param {{engine: string}} state
 * @param {string} newPath
 * @param {object} [options]
 * @param {string} [options.claudeHome]
 * @returns {boolean}
 */
function _isAutoMigratable(state, newPath, options = {}) {
  if (state.engine !== 'claude') return false;
  const target = _claudeDirFor(newPath, options);
  // #4058, #4193: the same directory is not a collision -- the new name encodes to
  // the directory the state is already in, so there is nothing to migrate
  // and nothing for a human to resolve.
  return _isSamePlace(state.path, target) || !fs.existsSync(target);
}

/**
 * Actually migrate the engine state a rename would otherwise orphan (#3196),
 * rather than only reporting it. Call this AFTER the directory itself has
 * already been renamed on disk, with `oldPath`/`newPath` naming that same
 * move -- never before, since Claude's own state is found by `oldPath`
 * still existing at its pre-rename encoded directory.
 *
 * Claude's state is directory-keyed, so it can genuinely be moved: when the
 * target encoded directory does not already exist, `fs.renameSync` relocates
 * it in place and the project's AI engine keeps its history with zero
 * operator action. A target collision, or `fs.renameSync` itself throwing
 * (`EACCES`, `EXDEV` across filesystems, ...), is reported as a `warnings`
 * entry with the manual `mv` fallback -- never thrown, since the project
 * rename this runs after has already succeeded and must not be undone by a
 * migration that could not complete.
 *
 * Codex's state is content-keyed (its own recorded `cwd`, not a directory
 * name) and genuinely cannot be relocated by moving a file -- it is always
 * reported as a `warnings` entry, reusing {@link _migrationStepFor}'s own
 * explanation, never attempted as a migration.
 * @param {string} oldPath - The workspace's path immediately before the rename.
 * @param {string} newPath - The workspace's path immediately after the rename.
 * @param {object} [options]
 * @param {string} [options.claudeHome] - Override for tests.
 * @param {string} [options.codexHome] - Override for tests.
 * **#4058:** Claude's directory is named after the path with every
 * character but letters and digits turned into `-`, so two projects whose
 * names differ only by punctuation share one, as do two whose names differ
 * by letter case on a disk that ignores it (#4193). Which transcripts are this
 * project's is read from each file's own recorded `cwd`
 * ({@link _claudeTranscriptsFor}): a shared directory has only this
 * project's own files moved out of it, one by one, and a rename whose new
 * name encodes to the same directory moves nothing and reports `unchanged`.
 * @returns {{migrated: Array<{engine: string, from: string, to: string, status: ('migrated'|'unchanged'|'failed'), reason?: string, files?: number}>, warnings: string[]}}
 */
function migrateEngineStateOnRename(oldPath, newPath, options = {}) {
  const migrated = [];
  const warnings = [];

  const { dir, shared, unattributed } = _claudeTranscriptsFor(oldPath, options);
  const claudeState = _claudeStateFor(oldPath, options);
  if (claudeState) {
    const sourceDir = claudeState.path;
    const targetDir = _claudeDirFor(newPath, options);
    const manualStep = _migrationStepFor(claudeState, oldPath, newPath, options);
    if (_isSamePlace(sourceDir, targetDir)) {
      // #4058: `my_app` -> `my-app` (or any two names Claude spells the
      // same) keeps the state exactly where it is; reporting this as a
      // collision refused the rename for no reason and proposed moving the
      // directory onto itself.
      migrated.push({ engine: 'claude', from: sourceDir, to: targetDir, status: 'unchanged', reason: 'the new name encodes to the same directory; nothing to move' });
    } else if (fs.existsSync(targetDir)) {
      migrated.push({ engine: 'claude', from: sourceDir, to: targetDir, status: 'failed', reason: 'target directory already exists' });
      const stays = _staysBehind(_movedByHand(claudeState), targetDir);
      warnings.push(`Claude Code engine state at ${sourceDir} was not migrated: ${targetDir} already exists. `
        + `${stays && `${stays} `}Resolve manually: ${manualStep}`);
    } else if (claudeState.shared) {
      // #4058: the directory also holds another project's transcripts (a
      // sibling whose name differs only by punctuation or letter case), so moving it whole
      // would take that project's history along. Move only this project's
      // own transcripts, each with the companion directory Claude keeps
      // beside it under the session id when there is one; the directory
      // itself, the other project's files, anything unattributed and the
      // shared `memory/` stay for the project still named by it.
      const moved = [];
      try {
        fs.mkdirSync(targetDir, { recursive: true });
        for (const file of claudeState.files) {
          fs.renameSync(file, path.join(targetDir, path.basename(file)));
          moved.push(file);
          const companion = _companionOf(file);
          if (fs.existsSync(companion) && fs.statSync(companion).isDirectory()) {
            fs.renameSync(companion, path.join(targetDir, path.basename(companion)));
          }
        }
        migrated.push({ engine: 'claude', from: sourceDir, to: targetDir, status: 'migrated', files: moved.length });
      } catch (err) {
        const left = _stillThere(claudeState.files);
        const isFolderLeft = moved.some((f) => left.includes(_companionOf(f)));
        migrated.push({ engine: 'claude', from: sourceDir, to: targetDir, status: 'failed', reason: err.message, files: moved.length });
        warnings.push(`Claude Code engine state at ${sourceDir} could not be fully migrated (${err.message}; ${moved.length} of ${claudeState.files.length} transcripts moved${isFolderLeft ? ', one without the folder that belongs to it' : ''}). `
          + `Resolve manually: mkdir -p ${shellWord(targetDir)} && mv -n ${left.map(shellWord).join(' ')} ${shellWord(targetDir)}/`);
      }
    } else {
      try {
        fs.renameSync(sourceDir, targetDir);
        migrated.push({ engine: 'claude', from: sourceDir, to: targetDir, status: 'migrated' });
      } catch (err) {
        migrated.push({ engine: 'claude', from: sourceDir, to: targetDir, status: 'failed', reason: err.message });
        warnings.push(`Claude Code engine state at ${sourceDir} could not be migrated (${err.message}). `
          + `Resolve manually: ${manualStep}`);
      }
    }
  }

  // A transcript an earlier rename left under an old name, or one that names no
  // path at all, could be either project's while two share the directory. It is
  // not moved on a guess, so say that it stayed.
  const target = _claudeDirFor(newPath, options);
  if (shared && unattributed.length > 0 && !_isSamePlace(dir, target)) {
    const paths = _stillThere(unattributed);
    const stays = _staysBehind(paths, target);
    warnings.push(`${unattributed.length} Claude Code transcript(s) stayed in ${dir}: another project uses that directory too, `
      + `and they do not say which of the two they belong to. ${stays && `${stays} `}If they are this project's, move them by hand: `
      + `mkdir -p ${shellWord(target)} && mv -n ${paths.map(shellWord).join(' ')} ${shellWord(target)}/`);
  }

  const codexState = _codexStateFor(oldPath, options);
  if (codexState) warnings.push(_migrationStepFor(codexState, oldPath, newPath, options));

  return { migrated, warnings };
}

/**
 * Inventory every SUPPORTED engine's own state keyed by exactly
 * `workspacePath` -- what WOULD be left behind (Claude) or made unfindable
 * (Codex) if this exact path were renamed or moved.
 * @param {string} workspacePath - Absolute path.
 * @param {object} [options]
 * @param {string} [options.claudeHome] - Override for tests.
 * @param {string} [options.codexHome] - Override for tests.
 * @returns {{hasOrphanRisk: boolean, affectedEngines: string[], orphanedPaths: Array<{engine: string, path: string, fileCount: number}>}}
 */
function detectOrphanedEngineState(workspacePath, options = {}) {
  if (typeof workspacePath !== 'string' || !workspacePath || !path.isAbsolute(workspacePath)) {
    return { hasOrphanRisk: false, affectedEngines: [], orphanedPaths: [] };
  }
  const found = [_claudeStateFor(workspacePath, options), _codexStateFor(workspacePath, options)].filter(Boolean);
  return {
    hasOrphanRisk: found.length > 0,
    affectedEngines: found.map((f) => f.engine),
    orphanedPaths: found
  };
}

/**
 * The full pre-rename impact report: what {@link detectOrphanedEngineState}
 * finds for the CURRENT (pre-rename) path, plus the manual migration step
 * for each affected engine, naming the planned NEW path. Call this before
 * executing a rename; a caller that gets `hasOrphanRisk: true` back is
 * expected to warn loudly and require explicit confirmation before
 * proceeding (the issue's own "At Rename Time" requirement) -- this
 * function itself never blocks or performs the rename.
 * @param {string} oldPath - The workspace's current absolute path.
 * @param {string} newPath - The absolute path it would become.
 * @param {object} [options]
 * @param {string} [options.claudeHome] - Override for tests.
 * @param {string} [options.codexHome] - Override for tests.
 * @returns {{hasOrphanRisk: boolean, affectedEngines: string[], orphanedPaths: Array<{engine: string, path: string, fileCount: number}>, migrationSteps: string[]}}
 */
function inspectWorkspaceRenameImpact(oldPath, newPath, options = {}) {
  const detected = detectOrphanedEngineState(oldPath, options);
  const migrationSteps = detected.orphanedPaths.flatMap((state) => {
    const target = _claudeDirFor(newPath, options);
    const moves = state.engine === 'claude' && !_isSamePlace(state.path, target) ? _movedByHand(state) : [];
    return [_migrationStepFor(state, oldPath, newPath, options), _staysBehind(moves, target)].filter(Boolean);
  });
  return { ...detected, migrationSteps };
}

/**
 * The loud, human-readable warning for a rename `inspectWorkspaceRenameImpact`
 * found orphan risk for -- the issue's own "At Rename Time" requirement.
 * Pure text; callers decide where it is shown (CLI prompt, dashboard modal).
 * @param {{hasOrphanRisk: boolean, affectedEngines: string[], migrationSteps: string[]}} impact
 * @param {string} oldPath
 * @param {string} newPath
 * @returns {string|null} `null` when there is nothing to warn about.
 */
function renameWarningFor(impact, oldPath, newPath) {
  if (!impact || !impact.hasOrphanRisk) return null;
  const engines = impact.affectedEngines.join(', ');
  const steps = impact.migrationSteps.map((s) => `  ${s}`).join('\n');
  return `WARNING: renaming "${oldPath}" to "${newPath}" will orphan ${engines} engine state keyed by the old path.\n`
    + 'TangleClaw does not migrate engine state itself (it stays engine-neutral); run this manually if you want to keep it:\n'
    + `${steps}\n`;
}

/**
 * The "At Session Start" check (#1370's own requirement): whether a nearly
 * empty workspace sits beside an "orphaned sibling" -- a directory with the
 * SAME parent whose own engine state looks substantial, as if this
 * workspace were recently renamed from it.
 *
 * **A vetoable heuristic, named here explicitly** (Ruling A1370's own
 * comment does not specify one): a sibling counts as the likely origin
 * only when (a) `workspacePath` itself has NO engine state of its own yet
 * (a genuinely fresh or just-renamed-into workspace) and (b) exactly ONE
 * candidate -- a same-parent sibling directory, OR an explicitly-named prior
 * path (`previousWorkspacePaths`, when the caller actually knows its own
 * rename history rather than making this module guess at it) -- has state
 * for ITS OWN path and is no longer a project TangleClaw's caller still
 * tracks under its own name (`stillTrackedNames`; applied to sibling names
 * only -- an explicitly-named previous path is never filtered by it, since
 * the caller already knows it is the one being renamed FROM). More than one
 * candidate total is reported as ambiguous (`sibling: null`, `candidates`
 * lists every one) rather than guessed at -- the same fail-closed-on-
 * ambiguity discipline `lib/transcript.js#_codexResolve` already applies to
 * a structurally identical problem.
 * @param {string} workspacePath - The newly booted workspace's absolute path.
 * @param {string[]} [stillTrackedNames] - Directory names (not full paths) of every
 *   OTHER project this install still tracks under its own name -- a sibling matching
 *   one of these is still in active use, never reported as an orphan's origin.
 * @param {object} [options]
 * @param {string} [options.claudeHome] - Override for tests.
 * @param {string} [options.codexHome] - Override for tests.
 * @param {string[]} [options.previousWorkspacePaths] - Absolute paths this exact
 *   workspace is known (by the caller's own record, e.g. a launch/rename history)
 *   to have previously lived at -- checked directly, never guessed at by directory
 *   listing, and never filtered by `stillTrackedNames` (#1370 A1370 addendum).
 * @returns {{hasOrphanedSibling: boolean, sibling: string|null, candidates: string[], impact: object|null}}
 */
function findOrphanedSibling(workspacePath, stillTrackedNames = [], options = {}) {
  const own = detectOrphanedEngineState(workspacePath, options);
  if (own.hasOrphanRisk) return { hasOrphanedSibling: false, sibling: null, candidates: [], impact: null };

  const parent = path.dirname(workspacePath);
  const ownName = path.basename(workspacePath);
  const tracked = new Set(stillTrackedNames);
  let siblingNames = [];
  try {
    siblingNames = fs.readdirSync(parent, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== ownName && !tracked.has(e.name))
      .map((e) => e.name);
  } catch {
    siblingNames = [];
  }

  const candidateSet = new Set();
  for (const name of siblingNames) {
    const siblingPath = path.join(parent, name);
    if (detectOrphanedEngineState(siblingPath, options).hasOrphanRisk) candidateSet.add(siblingPath);
  }
  for (const previousPath of Array.isArray(options.previousWorkspacePaths) ? options.previousWorkspacePaths : []) {
    if (typeof previousPath === 'string' && previousPath && previousPath !== workspacePath
      && detectOrphanedEngineState(previousPath, options).hasOrphanRisk) candidateSet.add(previousPath);
  }
  const candidates = [...candidateSet];

  if (candidates.length !== 1) return { hasOrphanedSibling: false, sibling: null, candidates, impact: null };
  const impact = detectOrphanedEngineState(candidates[0], options);
  return { hasOrphanedSibling: true, sibling: candidates[0], candidates, impact };
}

/**
 * The Rename-Time Guard (#1370, A1370 addendum §1.3): the bounded decision a
 * caller enforces BEFORE actually renaming a workspace on disk.
 * `inspectWorkspaceRenameImpact` and `renameWarningFor` only ever REPORT risk
 * and text; neither blocks anything, so a caller that skipped inspection
 * and went straight to its own rename call would silently drop the "warn and
 * require confirmation" half of the Slice 1 contract. This function is the
 * one place that turns the report into a decision: refuse when there is
 * orphan risk and no explicit confirmation, allow otherwise.
 *
 * **I-Gate Round 2 (#2863, review `5756902464`)**: an earlier version took a
 * caller-supplied `impact` and trusted it outright -- a caller that omitted
 * inspection (passing `null`) or passed a report for an unrelated workspace
 * got `allowed: true` with no confirmation check at all, exactly the "warn
 * and require confirmation" guarantee this function exists to enforce.
 * Fixed by removing the parameter: this function now ALWAYS computes its
 * own authoritative impact via {@link inspectWorkspaceRenameImpact} for the
 * exact `oldPath`/`newPath` given, so there is no caller-reachable path that
 * skips inspection or binds it to the wrong workspace.
 * @param {string} oldPath - The workspace's current absolute path.
 * @param {string} newPath - The absolute path it would become.
 * @param {object} [options]
 * @param {boolean} [options.confirmOrphanRisk] - Explicit operator confirmation to
 *   proceed despite known orphan risk. Never defaulted to `true` implicitly.
 * @param {string} [options.claudeHome] - Override for tests, forwarded to the inspection.
 * @param {string} [options.codexHome] - Override for tests, forwarded to the inspection.
 * @returns {{allowed: boolean, requiresConfirmation: boolean, warning: string|null, autoMigratable?: string[]}}
 */
function decideWorkspaceRename(oldPath, newPath, options = {}) {
  const impact = inspectWorkspaceRenameImpact(oldPath, newPath, options);
  if (!impact.hasOrphanRisk) {
    return { allowed: true, requiresConfirmation: false, warning: null };
  }
  // #3196: state `migrateEngineStateOnRename` will actually relocate right
  // after the rename (today, only Claude's directory-keyed state, and only
  // when nothing already occupies the target directory) is never truly
  // orphaned, so it must not refuse the rename or demand confirmation on its
  // own. `autoMigratable` is reported only on the allow path, so a caller
  // cannot read "nothing to migrate" from its absence on a refusal that may
  // still have auto-migratable state sitting alongside genuinely stuck state.
  const autoMigratable = impact.orphanedPaths
    .filter((state) => _isAutoMigratable(state, newPath, options))
    .map((state) => state.engine);
  if (autoMigratable.length === impact.orphanedPaths.length) {
    return { allowed: true, requiresConfirmation: false, warning: null, autoMigratable };
  }
  const warning = renameWarningFor(impact, oldPath, newPath);
  if (options.confirmOrphanRisk === true) {
    return { allowed: true, requiresConfirmation: true, warning };
  }
  return { allowed: false, requiresConfirmation: true, warning };
}

/**
 * The "At Session Start" briefing line (#1370's own requirement): the
 * human-readable warning for a workspace {@link findOrphanedSibling} found a
 * single likely origin for.
 * @param {{hasOrphanedSibling: boolean, sibling: string|null, impact: object|null}} found
 * @param {string} workspacePath
 * @returns {string|null} `null` when there is nothing to warn about.
 */
function orphanedSiblingWarningFor(found, workspacePath) {
  if (!found || !found.hasOrphanedSibling || !found.sibling) return null;
  const engines = found.impact ? found.impact.affectedEngines.join(', ') : '';
  return `NOTE: "${workspacePath}" looks newly set up, and a sibling directory ("${found.sibling}") still holds `
    + `${engines} engine state -- if this workspace was renamed from it, that history was left behind. `
    + 'TangleClaw does not migrate it automatically; see `tc workspace-rename-check` for the manual steps.';
}

module.exports = {
  _internal,
  SUPPORTED_ENGINES,
  detectOrphanedEngineState,
  inspectWorkspaceRenameImpact,
  renameWarningFor,
  decideWorkspaceRename,
  findOrphanedSibling,
  orphanedSiblingWarningFor,
  migrateEngineStateOnRename
};
