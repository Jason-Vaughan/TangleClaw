'use strict';

/**
 * Satisfaction predicate `learnings-entry` for the `learnings-capture` wrap step.
 *
 * The step's gate asks "did the AI change learnings.md while this step ran?" That
 * is the wrong question for an entry that already landed: the session wrote it
 * while preparing to wrap, or the AI finished it after a blocked attempt and the
 * operator pressed Retry. The file carries the entry, nothing changes during the
 * step, and the gate blocks. The only way through was writing more, which the
 * step's own prompt forbids (#843, #1405).
 *
 * This predicate answers "does the file already carry this session's entry?"
 * Both of these must hold:
 *
 *   1. **Written this session** — the file's modification time is at or after the
 *      session's start. An old file nobody touched cannot satisfy the step.
 *   2. **A dated entry inside the session** — a `## YYYY-MM-DD` heading, or the
 *      prompt's no-op line `- YYYY-MM-DD: no novel learnings`, dated on or after
 *      the session's start day and no later than today (local dates, the prompt's
 *      convention). A write that added no entry cannot satisfy the step.
 *
 * Each condition closes the other's hole: a modification time alone credits any
 * edit, and a date alone credits a previous session's entry from earlier today.
 * The remaining limit is an edit that adds no entry while a same-day entry from a
 * previous session is still in the file. It passes, because nothing records the
 * file's content at launch for a path git ignores. The cost is a missing learning,
 * not lost work.
 *
 * The gate stays hard: this is evidence in the file, the same second route
 * `changelog-coverage` gives `changelog-update`, not a waiver. A session whose
 * start time is unknown gets `unavailable`, and the gate falls back to the
 * mutation check.
 *
 * @module lib/wrap-steps/learnings-coverage
 */

const fs = require('node:fs');
const path = require('node:path');
const tangleclawHome = require('../tangleclaw-home');
const { isoLocalDate } = require('./_date');

const VERDICTS = Object.freeze({
  COVERED: 'covered',
  UNCOVERED: 'uncovered',
  UNAVAILABLE: 'unavailable'
});

const HEADING_RE = /^##\s+(\d{4}-\d{2}-\d{2})\b/;
const NO_OP_RE = /^-\s+(\d{4}-\d{2}-\d{2}):\s*no novel learnings/i;

// PRR-A R-Gate R4 (PR #3239): distinct from `null` ("the lookup ran and
// confirmed no project is registered at this path" — safe to fall back
// to the checkout's basename) — this means the lookup itself THREW
// (a closed/corrupt store, a thrown `getByPath`), which tells us nothing
// about whether a DIFFERENT project is actually registered under this
// checkout's basename. `_managedFallbackCandidatePaths` fails closed on
// this value rather than guessing.
const LOOKUP_FAILED = Symbol('learnings-coverage:lookup-failed');

/**
 * The entry dates a learnings file carries, in file order.
 *
 * @param {string} content - File content
 * @returns {string[]} `YYYY-MM-DD` dates from entry headings and no-op lines
 */
function entryDates(content) {
  const dates = [];
  for (const line of String(content).split(/\r?\n/)) {
    const m = HEADING_RE.exec(line) || NO_OP_RE.exec(line);
    if (m) dates.push(m[1]);
  }
  return dates;
}

/**
 * The project's own registered name for `projectPath`, when it can be
 * determined with more confidence than the final path segment (PRR-A
 * R-Gate R1 BLOCKING 1, PR #3239): many registered projects have
 * `project.name !== path.basename(project.path)` (e.g. a checkout cloned
 * under a different directory name than the project was registered
 * under). Resolution order:
 *   1. `deps.projectName`, when the caller already has the project row
 *      (`learnings-db-write.js`'s `context.project.name`).
 *   2. `deps.store.projects.getByPath(projectPath)`, when a store handle
 *      is available but the caller didn't thread a name through
 *      (`evaluate` itself receives only `projectPath`).
 *   3. `null` — caller falls back to `path.basename(projectPath)`.
 *
 * PRR-A R-Gate R2 BLOCKING 1 (PR #3239): `deps.store` defaults to the
 * REAL `../store` whenever it is `undefined` — production's own call site
 * (`lib/wrap-steps/ai-content.js`'s `learningsCoverage` seam) invokes
 * `evaluate(projectPath, paths, scope)` with no 4th argument at all, so
 * `deps` is `evaluate`'s own `{}` default and `deps.store` is always
 * `undefined` there — without this default, step 2 above could never
 * actually run in production. Lazily required (not at module load) so a
 * test can still opt OUT of the store lookup entirely with an EXPLICIT
 * `deps.store: null`, distinct from simply omitting it.
 *
 * PRR-A R-Gate R4 (PR #3239): a THROWN lookup (a closed/corrupt store,
 * or `getByPath` itself throwing) returns the distinct `LOOKUP_FAILED`
 * sentinel, never `null` — `null` means the lookup ran and confirmed
 * nothing is registered at this path, the only case safe to fall back
 * to the checkout's basename. `_managedFallbackCandidatePaths` fails
 * closed on `LOOKUP_FAILED` instead of guessing.
 * @param {string} projectPath
 * @param {object} deps - `{projectName, store}` seams
 * @returns {string|null|symbol} A name, `null` (confirmed unregistered), or `LOOKUP_FAILED`
 */
function _resolveProjectName(projectPath, deps) {
  if (typeof deps.projectName === 'string' && deps.projectName.trim()) {
    return deps.projectName.trim();
  }
  const storeImpl = deps.store !== undefined ? deps.store : require('../store');
  if (!(storeImpl && storeImpl.projects && typeof storeImpl.projects.getByPath === 'function')) {
    return null;
  }
  try {
    const row = storeImpl.projects.getByPath(projectPath);
    return (row && typeof row.name === 'string' && row.name.trim()) ? row.name.trim() : null;
  } catch {
    return LOOKUP_FAILED;
  }
}

/**
 * The TCC-exempt managed workspace mirror of a project-relative path
 * (#3216 Pillar 4): `~/.tangleclaw/workspaces/<project>/<rel>` (under
 * `TANGLECLAW_HOME` when that is set, #4010), never
 * under a TCC-protected root like `~/Documents` — so a `learnings.md`
 * write a session's shell made THERE (because `<project.path>` itself hit
 * macOS TCC `EPERM`/`EACCES`) can still satisfy this step.
 *
 * `deps.projectName` (or a store lookup via `_resolveProjectName`), when
 * available, names the project directly; otherwise this falls back to
 * `path.basename(projectPath)`, which is only an approximation used when
 * no canonical name resolves at all (`_managedFallbackCandidatePaths`
 * never checks both). This single-path helper always resolves to SOME
 * path (falls back to basename on `LOOKUP_FAILED` too) — the fail-closed
 * decision ("check no managed candidate at all") belongs to
 * `_managedFallbackCandidatePaths`, which decides how many candidates to
 * build, not to this best-effort path constructor.
 * @param {string} projectPath - Absolute project root (the primary path's own base)
 * @param {string} rel - The step's declared `verifyChanged` path, relative to `projectPath`
 * @param {object} deps - `{managedWorkspacesDir, projectName, store}` seams
 * @returns {string}
 */
function _managedFallbackPath(projectPath, rel, deps) {
  const managedWorkspacesDir = deps.managedWorkspacesDir || path.join(tangleclawHome.baseDir(), 'workspaces');
  const resolved = _resolveProjectName(projectPath, deps);
  const name = (typeof resolved === 'string' && resolved) ? resolved : path.basename(projectPath);
  return path.join(managedWorkspacesDir, name, rel);
}

/**
 * Every managed-fallback path worth checking (PRR-A R-Gate R1 BLOCKING 1 /
 * R2 BLOCKING 2 / R4, PR #3239): a tri-state decision on `_resolveProjectName`'s
 * own tri-state result —
 *   1. A resolved canonical name → that name is the ONLY candidate.
 *   2. `null` (the lookup ran and CONFIRMED nothing is registered here) →
 *      `path.basename(projectPath)` is the fallback candidate.
 *   3. `LOOKUP_FAILED` (the lookup THREW — a closed/corrupt store) →
 *      `[]`, no candidate at all. A thrown lookup tells us nothing about
 *      whether a DIFFERENT project is registered under this checkout's
 *      basename, so guessing the basename here would re-open exactly the
 *      cross-project read/mirror risk case 1 exists to close — failing
 *      closed (no managed fallback checked this run) is the safe default,
 *      not a guess.
 *
 * Once a project is registered, its canonical name is authoritative —
 * ALSO checking the checkout's basename risks a registered project
 * reading a DIFFERENT project's managed fallback whose checkout happens
 * to share that basename (e.g. two projects both cloned under a generic
 * directory name like `checkout` on different machines, or at different
 * times). The basename is a true fallback: used only when the lookup
 * itself confirms there is no registered name to trust instead.
 * @param {string} projectPath
 * @param {string} rel
 * @param {object} deps
 * @returns {string[]} 0 or 1 absolute paths
 */
function _managedFallbackCandidatePaths(projectPath, rel, deps) {
  const canonical = _resolveProjectName(projectPath, deps);
  if (canonical === LOOKUP_FAILED) {
    return [];
  }
  const name = canonical || path.basename(projectPath);
  return [_managedFallbackPath(projectPath, rel, { ...deps, projectName: name })];
}

/**
 * Stat + read one candidate path, never throwing.
 * @param {string} abs - Absolute path
 * @param {function} stat
 * @param {function} read
 * @returns {{ok: true, path: string, mtimeMs: number, content: string}|{ok: false, path: string, error: string}}
 */
function _readCandidate(abs, stat, read) {
  try {
    const mtimeMs = stat(abs).mtimeMs;
    const content = read(abs);
    return { ok: true, path: abs, mtimeMs, content };
  } catch (err) {
    return { ok: false, path: abs, error: String((err && (err.code || err.message)) || err) };
  }
}

/**
 * Best-effort control-plane mirror sync (#3216 Pillar 4): whenever the
 * managed workspace fallback was the chosen candidate — because the
 * primary path is TCC-blocked, or simply fresher — try to write that same
 * content back to the primary path, so a later read (this session's own,
 * or a human's) converges on it once TCC allows writing again. NEVER
 * throws and never affects a caller's verdict: a TCC-blocked primary
 * fails the write exactly as it failed the read, and that failure is the
 * expected case, not an error to surface.
 * @param {string} primaryAbs - `<projectPath>/<rel>` — the write target
 * @param {string} content - The chosen (managed-fallback) candidate's content
 * @param {object} [deps] - `{write}` seam: `(abs, content) => void`, throws on failure
 * @returns {boolean} Whether the mirror write succeeded
 */
function _mirrorBack(primaryAbs, content, deps = {}) {
  const write = deps.write || ((abs, c) => {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, c);
  });
  try {
    write(primaryAbs, content);
    return true;
  } catch {
    return false;
  }
}

/**
 * Judge whether the declared learnings file already carries this session's entry.
 *
 * #3216 (Pillar 4): each declared path is checked at its ordinary
 * location (`<projectPath>/<rel>`) and its TCC-exempt managed workspace
 * mirror (`_managedFallbackCandidatePaths` — the project's canonical
 * registered name, or `path.basename(projectPath)` only when no canonical
 * name resolves at all; never both) — covering the macOS TCC `EPERM`/
 * `EACCES` case (the primary is unreadable at all), the case where both
 * are readable but the managed copy is the fresher one, and a checkout
 * whose directory name doesn't match the project's registered name.
 *
 * PRR-A R-Gate R1 BLOCKING 2 (PR #3239): every READABLE candidate is
 * first checked against the SAME two conditions this predicate has
 * always required (written this session, a dated entry inside it) —
 * validity is judged BEFORE a candidate can win, not after. Among the
 * candidates that are both readable and valid, the fresher one (by
 * `mtimeMs`) wins; a tie keeps the primary. A readable-but-INVALID
 * candidate (e.g. a newer managed fallback with no entry for this
 * session) can never win over a readable, valid primary just for being
 * fresher — it is excluded from the pick entirely. Whenever the winning
 * candidate is a managed fallback, a best-effort mirror write copies its
 * content back to the primary path (`_mirrorBack`) — never gates the
 * verdict, reported only as `mirroredBack`.
 * @param {string} projectPath - Absolute root the paths are relative to
 * @param {string[]} paths - The step's `verifyChanged` paths
 * @param {object|null} scope - The wrap run's scope; `startedAtMs` is the session start
 * @param {object} [deps] - Test seams: `{stat, read, write, now, managedWorkspacesDir, projectName, store}`
 * @returns {{verdict: string, path: (string|null), entryDate: (string|null), reason: (string|null), source?: ('primary'|'managed-fallback'), mirroredBack?: boolean}}
 */
function evaluate(projectPath, paths, scope, deps = {}) {
  const stat = deps.stat || ((p) => fs.statSync(p));
  const read = deps.read || ((p) => fs.readFileSync(p, 'utf8'));
  const now = deps.now || (() => Date.now());

  const startedAtMs = scope && Number.isFinite(scope.startedAtMs) ? scope.startedAtMs : null;
  if (startedAtMs === null) {
    return { verdict: VERDICTS.UNAVAILABLE, path: null, entryDate: null, reason: 'the session start time is unknown' };
  }

  const fromDate = isoLocalDate(startedAtMs);
  const toDate = isoLocalDate(now());
  const reasons = [];

  for (const rel of paths) {
    const primaryAbs = path.join(projectPath, rel);
    const candidates = [
      { ..._readCandidate(primaryAbs, stat, read), source: 'primary' },
      ..._managedFallbackCandidatePaths(projectPath, rel, deps)
        .map((abs) => ({ ..._readCandidate(abs, stat, read), source: 'managed-fallback' }))
    ];

    let best = null;
    const unreadableErrors = [];
    const invalidReasons = [];
    for (const c of candidates) {
      if (!c.ok) {
        unreadableErrors.push(`${c.source === 'primary' ? 'the project path' : 'the managed workspace fallback'} (${c.path}: ${c.error})`);
        continue;
      }
      if (!(c.mtimeMs >= startedAtMs)) {
        invalidReasons.push(`${rel} (${c.source}) has not been written since this session started`);
        continue;
      }
      const inSession = entryDates(c.content).filter((d) => d >= fromDate && d <= toDate);
      if (inSession.length === 0) {
        invalidReasons.push(fromDate === toDate
          ? `${rel} (${c.source}) carries no entry dated ${toDate}`
          : `${rel} (${c.source}) carries no entry dated ${fromDate} through ${toDate}`);
        continue;
      }
      if (!best || c.mtimeMs > best.mtimeMs) {
        best = { ...c, entryDate: inSession[inSession.length - 1] };
      }
    }

    if (best) {
      const mirroredBack = best.source === 'managed-fallback'
        ? _mirrorBack(primaryAbs, best.content, deps)
        : undefined;
      return {
        verdict: VERDICTS.COVERED, path: rel, entryDate: best.entryDate, reason: null, source: best.source,
        ...(best.source === 'managed-fallback' ? { mirroredBack } : {})
      };
    }

    if (unreadableErrors.length > 0 && invalidReasons.length === 0) {
      reasons.push(`${rel} could not be read from ${unreadableErrors.join(' or ')}`);
    } else {
      reasons.push(...invalidReasons);
      if (unreadableErrors.length > 0) {
        reasons.push(`${rel} additionally could not be read from ${unreadableErrors.join(' or ')}`);
      }
    }
  }

  return { verdict: VERDICTS.UNCOVERED, path: null, entryDate: null, reason: reasons.join('; ') || 'no path declared' };
}

module.exports = {
  evaluate, entryDates, VERDICTS,
  _managedFallbackPath, _managedFallbackCandidatePaths, _resolveProjectName,
  _readCandidate, _mirrorBack
};
