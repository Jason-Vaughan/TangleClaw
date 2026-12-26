'use strict';

/**
 * v6 (#3003, V6-33 / G4, Car V62-W1-B): the hardened external project
 * advisor — a projectless, read-only, rate- and spend-capped entrypoint for
 * advising on a repository TangleClaw does not manage.
 *
 * What it guarantees, each covered by a test:
 *
 * - **Read-only on the target.** {@link readRepoFile} opens files
 *   `O_RDONLY | O_NOFOLLOW` and has no write path at all. Nothing here
 *   writes into a target repository.
 * - **No escape from the target.** A relative path is canonicalized and
 *   refused if absolute, backslashed, or carrying `..`; every component is
 *   `lstat`ed from the target's real root and a symlink anywhere on the
 *   way — including the file itself — is refused (`SYMLINK_DENIED`); the
 *   opened descriptor must be the same inode the walk checked, so a swap
 *   between check and open is caught (`FILE_CHANGED` — compared on device,
 *   inode, size and nanosecond change/modification/birth times, since an
 *   inode number alone can be reused); the root and every
 *   directory below it are pinned by (dev, ino) during the walk and
 *   re-checked after the open, before any byte is read, so a directory
 *   swapped for a symlink mid-read is refused; a file with a second
 *   hard link is refused (`HARDLINK_DENIED`), since it may be a protected
 *   file reached by another name and nothing can prove otherwise.
 * - **No credential files.** A path is refused (`PATH_DENIED`) when any part
 *   of it has the name of a credential file or directory
 *   ({@link isCredentialName}). The requested names are judged before any
 *   file access, so the answer does not say whether the file exists, and the
 *   opened file's real name on disk is judged again before any byte is read.
 * - **Isolated from internal checkouts and the switchboard.** A target root
 *   that equals, contains, or sits inside a protected root (TangleClaw's
 *   projects directory, its home) is refused (`PROTECTED_ROOT`), and a
 *   request naming a project, workspace, session or Medusa identity is
 *   refused before anything else (`PROJECT_SCOPE_DENIED`).
 * - **Scrubbed output.** File text passes through the F3 scrubber
 *   (`lib/v6/f3-support-diagnostic-scrubber.js`) before it is returned.
 * - **Capped.** A per-tenant sliding request window and a per-tenant UTC
 *   daily token and USD budget, persisted in SQLite and checked inside one
 *   `BEGIN IMMEDIATE`, so concurrent requests cannot both pass a limit. A
 *   refused request spends nothing; spend is stored as integer micro-USD.
 * - **Isolated workspace.** {@link resolveWorkspace} gives each tenant and
 *   repository its own directory under the advisor root (default
 *   `<base>/advisor/<tenantId>/<repoSlug>`, `<base>` being TangleClaw's base
 *   directory from `lib/tangleclaw-home.js#baseDir()`, #3944), created `0700`, with
 *   ids restricted to a slug alphabet and no symlinked component.
 *
 * Adapted from the INT Phase 6 advisor-broker prototype, whose caps were an
 * in-memory per-process Map over a curated KB catalog; this keeps its cap
 * model (window, daily tokens, daily USD, refusals spend nothing) and
 * persists it, and adds the repository reader the issue describes.
 *
 * @module lib/v6/g4-external-advisor
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const tangleclawHome = require('../tangleclaw-home');
const { scrub } = require('./f3-support-diagnostic-scrubber');

/**
 * The advisor's default storage root, derived on every call from TangleClaw's
 * one base directory (`lib/tangleclaw-home.js#baseDir()`, #3944):
 * `<base>/advisor`. Derived at call time, so a `TANGLECLAW_HOME` override —
 * or the test runner's temporary base — relocates it with the rest of the
 * install (#828's rule: all of it or none of it). Internal: the public
 * surface is the `DEFAULT_ADVISOR_ROOT` getter on the export object.
 * @returns {string} Absolute path.
 */
function defaultAdvisorRoot() {
  return path.join(tangleclawHome.baseDir(), 'advisor');
}

/** What a tenant id or repository slug must look like. */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Largest file the advisor will read. */
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;

/** Default caps: requests per window, window length, daily tokens, daily USD. */
const DEFAULT_LIMITS = Object.freeze({ maxRequests: 30, windowMs: 60_000, dailyTokens: 200_000, dailyUsd: 5 });

/** Request fields that name an internal identity; any of them refuses the request. */
const INTERNAL_SCOPE_FIELDS = Object.freeze(['projectId', 'projectName', 'workspaceId', 'sessionId', 'launchId', 'medusaWorkspaceId']);

/** Directories and files that hold credentials, by their exact name, case-folded. */
const CREDENTIAL_NAMES = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.npmrc', '.netrc', '.pypirc', '.pgpass',
  '.git-credentials', '.htpasswd', 'credentials', 'credentials.json', '.git', '.secrets', '.vault-token', 'kubeconfig']);

/** Credential files by the shape of their name, case-folded: environment files, SSH private keys, key stores, service accounts, Terraform states. */
const CREDENTIAL_NAME_SHAPE = /^\.env|\.env$|^id_(?:rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)|\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx|tfvars|tfvars\.json|p8|kubeconfig)$|service[-_]?account.*\.json$|(?:^|[-_.])secrets?\.(?:ya?ml|json|toml)$|\.tfstate(?:\..*)?$/;

/**
 * The real name of a file as the disk has it. Taken when this module loads:
 * it is a property of `fs.realpathSync` itself, so it would be gone whenever
 * that function is replaced by a plain one.
 */
const realpathNative = fs.realpathSync.native;

/** A typed refusal with a stable `code`. */
class AdvisorError extends Error {
  /** @param {string} code @param {string} [message] */
  constructor(code, message) {
    super(message || code);
    this.name = 'AdvisorError';
    this.code = code;
  }
}

/**
 * @param {string} code
 * @param {string} [message]
 * @returns {never}
 */
function refuse(code, message) {
  throw new AdvisorError(code, message);
}

/**
 * Whether `child` is `parent` or inside it (both already real, absolute paths).
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
function isWithin(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Canonicalize a repository-relative path into its segments. Refuses
 * absolute paths, backslashes, NUL, `..`, and an empty result; drops `.`
 * and empty segments.
 * @param {string} relativePath
 * @returns {string[]}
 * @throws {AdvisorError} `PATH_DENIED`.
 */
function pathSegments(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.startsWith('/')
      || relativePath.includes('\\') || relativePath.includes('\0')) refuse('PATH_DENIED', 'path must be repository-relative');
  const segments = relativePath.split('/').filter((s) => s !== '' && s !== '.');
  if (!segments.length || segments.includes('..')) refuse('PATH_DENIED', 'path must not leave the repository');
  return segments;
}

/**
 * Whether one part of a path is named like a credential file or directory.
 * Judged without case and in one Unicode form, because a disk may ignore
 * both and open `.env` for `.ENV`.
 * @param {string} name - One path segment.
 * @returns {boolean}
 */
function isCredentialName(name) {
  // Up, then down: some letters fold to a plain one in only one direction.
  const folded = name.normalize('NFKC').toUpperCase().toLowerCase();
  return CREDENTIAL_NAMES.has(folded) || CREDENTIAL_NAME_SHAPE.test(folded);
}

/**
 * Refuse a path when any of its parts is named like a credential.
 * @param {string[]} segments
 * @returns {void}
 * @throws {AdvisorError} `PATH_DENIED`.
 */
function refuseCredentialNames(segments) {
  if (segments.some(isCredentialName)) refuse('PATH_DENIED', 'files with this name are not read');
}

/**
 * The names an opened file and its directories really have on disk, below the
 * repository root. The name must lead to the very file that is open; if it
 * does not, or cannot be read, the file is refused.
 * @param {string} target - Absolute path the file was opened by, free of symlinks.
 * @param {import('node:fs').BigIntStats} opened - fstat of the open descriptor.
 * @param {number} depth - How many segments the path has below the root.
 * @returns {string[]}
 * @throws {AdvisorError} `FILE_CHANGED`.
 */
function namesOnDisk(target, opened, depth) {
  let real;
  let named;
  try {
    real = realpathNative(target);
    named = fs.lstatSync(real, { bigint: true });
  } catch {
    refuse('FILE_CHANGED', 'the name of the opened file could not be read');
  }
  if (named.dev !== opened.dev || named.ino !== opened.ino) refuse('FILE_CHANGED', 'the opened file no longer has this name');
  return real.split(path.sep).slice(-depth);
}

/**
 * Resolve a target repository root, refusing anything that is not an
 * existing directory or that overlaps a protected root.
 * @param {string} repoRoot - Absolute.
 * @param {string[]} protectedRoots - Absolute; TangleClaw's projects directory, its home, the advisor root.
 * @returns {string} The root's real path.
 * @throws {AdvisorError} `REPO_ROOT_INVALID`, `PROTECTED_ROOT`.
 */
function resolveRepoRoot(repoRoot, protectedRoots) {
  return approveRepoRoot(repoRoot, protectedRoots).root;
}

/**
 * {@link resolveRepoRoot}, also returning the (dev, ino) pin taken at the
 * moment of approval. readRepoFile carries this exact pin forward instead of
 * pinning the root afresh, so a root replaced by a different plain
 * directory between approval and the read is refused (PRR-A R7 HOLD on
 * PR #3033) — a fresh pin would have approved the replacement.
 * @param {string} repoRoot
 * @param {string[]} protectedRoots
 * @returns {{root: string, pin: {dev: number, ino: number}}}
 * @throws {AdvisorError} `REPO_ROOT_INVALID`, `PROTECTED_ROOT`.
 */
function approveRepoRoot(repoRoot, protectedRoots) {
  if (typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot)) refuse('REPO_ROOT_INVALID', 'repoRoot must be absolute');
  if (!Array.isArray(protectedRoots)) throw new TypeError('protectedRoots required');
  let real;
  try {
    real = fs.realpathSync(repoRoot);
  } catch {
    refuse('REPO_ROOT_INVALID', 'repoRoot does not exist');
  }
  // Pinned before the protected-root check, so the identity checked is
  // the identity approved.
  const pin = pinDirectory(real, 'REPO_ROOT_INVALID');
  for (const root of protectedRoots) {
    let protectedReal;
    try {
      protectedReal = fs.realpathSync(root);
    } catch {
      protectedReal = path.resolve(root);
    }
    if (isWithin(real, protectedReal) || isWithin(protectedReal, real)) refuse('PROTECTED_ROOT', 'target overlaps a protected root');
  }
  return { root: real, pin };
}

/**
 * Read one file from an external repository, read-only, with no symlink
 * on its path, scrubbed before it is returned.
 * @param {{repoRoot: string, relativePath: string, protectedRoots: string[], maxBytes?: number}} args
 * @returns {{relativePath: string, bytes: number, sha256: string, text: string}} `sha256` is of the raw bytes.
 * @throws {AdvisorError} `PATH_DENIED`, `REPO_ROOT_INVALID`, `PROTECTED_ROOT`, `NOT_FOUND`,
 *   `SYMLINK_DENIED`, `NOT_A_FILE`, `HARDLINK_DENIED`, `FILE_TOO_LARGE`, `BINARY_DENIED`, `FILE_CHANGED`.
 */
function readRepoFile({ repoRoot, relativePath, protectedRoots, maxBytes = DEFAULT_MAX_FILE_BYTES }) {
  const segments = pathSegments(relativePath);
  refuseCredentialNames(segments);
  const { root, pin: rootPin } = approveRepoRoot(repoRoot, protectedRoots);
  // The approved root, not a fresh look at whatever is at that path now.
  recheckPin(root, rootPin, 'FILE_CHANGED');
  // Pinned walk (PRR-A R5 HOLD on PR #3033): the root and every directory
  // below it are pinned by (dev, ino) with real path === literal path, so a
  // directory swapped for a symlink after resolveRepoRoot — which would
  // make every later lstat, and the open, follow it outside — is refused.
  const pins = [{ dir: root, pin: rootPin }];
  let current = root;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]);
    let lst;
    try {
      lst = fs.lstatSync(current);
    } catch {
      refuse('NOT_FOUND', 'no such file');
    }
    if (lst.isSymbolicLink()) refuse('SYMLINK_DENIED', 'a symlink is on the path');
    if (!lst.isDirectory()) refuse('NOT_FOUND', 'no such file');
    pins.push({ dir: current, pin: pinDirectory(current, 'SYMLINK_DENIED') });
  }
  const target = path.join(current, segments[segments.length - 1]);
  let st;
  try {
    st = fs.lstatSync(target, { bigint: true });
  } catch {
    refuse('NOT_FOUND', 'no such file');
  }
  if (st.isSymbolicLink()) refuse('SYMLINK_DENIED', 'a symlink is on the path');
  if (!st.isFile()) refuse('NOT_A_FILE', 'not a regular file');
  // A second hard link makes the file's provenance unknowable: it may be a
  // protected file reached by another name, and no inode or O_NOFOLLOW
  // check can tell. Refuse it (PRR-B R1 HOLD on PR #3033).
  if (st.nlink > 1n) refuse('HARDLINK_DENIED', 'files with more than one hard link are not read');
  if (st.size > BigInt(maxBytes)) refuse('FILE_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ELOOP') refuse('SYMLINK_DENIED', 'the file became a symlink');
    refuse('NOT_FOUND', 'file could not be opened');
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    // Hard links first: adding one also bumps the change time, and the more
    // specific refusal is the useful one.
    if (opened.nlink > 1n) refuse('HARDLINK_DENIED', 'files with more than one hard link are not read');
    if (!opened.isFile() || !sameFileIdentity(st, opened)) refuse('FILE_CHANGED', 'the file changed between check and open');
    if (opened.size > BigInt(maxBytes)) refuse('FILE_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
    // After the open, before any read: every pinned directory must still be
    // the same one, and the file must still resolve to its literal path.
    for (const { dir, pin } of pins) recheckPin(dir, pin, 'SYMLINK_DENIED');
    let realTarget;
    try {
      realTarget = fs.realpathSync(target);
    } catch {
      refuse('FILE_CHANGED', 'the file moved after it was opened');
    }
    if (realTarget !== target) refuse('SYMLINK_DENIED', 'the file no longer resolves inside the repository');
    refuseCredentialNames(namesOnDisk(target, opened, segments.length));
    const size = Number(opened.size);
    const buffer = Buffer.alloc(size);
    const read = size ? fs.readSync(fd, buffer, 0, size, 0) : 0;
    const raw = buffer.subarray(0, read);
    if (raw.includes(0)) refuse('BINARY_DENIED', 'binary files are not read');
    return {
      relativePath: segments.join('/'),
      bytes: raw.length,
      sha256: crypto.createHash('sha256').update(raw).digest('hex'),
      text: scrub(raw.toString('utf8'))
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Whether two nanosecond-precision stats describe the same file, unchanged.
 * (dev, ino) alone is not enough: Linux can hand a deleted file's inode
 * number to the next file created, so a delete-and-recreate between check
 * and open keeps the pair (CI run 43131139450). The change time cannot be
 * set by a user (utimes itself bumps it), so a recreated or rewritten file
 * differs there even when its inode number is reused; size, modification
 * time and — where the filesystem records one — birth time back it up.
 * @param {import('node:fs').BigIntStats} a
 * @param {import('node:fs').BigIntStats} b
 * @returns {boolean}
 */
function sameFileIdentity(a, b) {
  if (a.dev !== b.dev || a.ino !== b.ino || a.size !== b.size) return false;
  if (a.ctimeNs !== b.ctimeNs || a.mtimeNs !== b.mtimeNs) return false;
  if (a.birthtimeNs > 0n && b.birthtimeNs > 0n && a.birthtimeNs !== b.birthtimeNs) return false;
  return true;
}

/**
 * Pin a directory: it must be a plain directory (not a symlink) whose real
 * path is exactly its literal path. Returns its identity for re-checking.
 * @param {string} dir - Absolute, literal.
 * @param {string} code - The refusal code if it is not.
 * @returns {{dev: number, ino: number}}
 * @throws {AdvisorError} `code`.
 */
function pinDirectory(dir, code) {
  // Real path first, lstat LAST: the identity check is the operation
  // closest to whatever the caller does next, so a swap after the
  // real-path check is still seen.
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    refuse(code, `${dir} disappeared`);
  }
  if (real !== dir) refuse(code, `a symlink is on the path to ${dir}`);
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch {
    refuse(code, `${dir} disappeared`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) refuse(code, `${dir} is not a plain directory`);
  return { dev: st.dev, ino: st.ino };
}

/**
 * Re-check, immediately before using it, that a pinned directory is still
 * the same plain directory at the same literal path.
 * @param {string} dir
 * @param {{dev: number, ino: number}} pin
 * @param {string} code
 * @returns {void}
 * @throws {AdvisorError} `code`.
 */
function recheckPin(dir, pin, code) {
  const now = pinDirectory(dir, code);
  if (now.dev !== pin.dev || now.ino !== pin.ino) refuse(code, `${dir} was replaced`);
}

/**
 * The advisor's own working directory for one tenant and repository,
 * created `0700` if asked, returned with the identity it must keep. Refuses
 * a non-slug id and any symlink on the path, root and ancestors included.
 *
 * Walk, not `mkdir -p`: the expected path is fixed once as the literal
 * path and never re-derived from the filesystem. Starting at the nearest
 * existing ancestor, each directory is pinned by (dev, ino) with its real
 * path equal to its literal path — an existing directory's pin must match
 * the identity its first lstat saw — and its parent is re-checked against
 * its pin immediately before each single-level `mkdir`. Before returning,
 * every pin on the path is re-checked once more (PRR-B R3/R8 HOLDs on
 * PR #3033).
 *
 * What this does NOT guarantee, stated rather than hidden (Rulings A656 and A658):
 * Node has no `mkdirat`/`openat`, so two windows remain. (1) A swap between
 * the final re-check and a `mkdir` call can create one empty directory at
 * the swap target; the post-create pin refuses it (Ruling A650). (2) A
 * returned pathname is a name, not a capability: a rename after the final
 * re-check, before the caller uses the path, cannot be prevented here. The
 * returned handle carries every pin, so callers must call
 * {@link verifyWorkspace} immediately before each use.
 * @param {{tenantId: string, repoSlug: string, root?: string, create?: boolean}} args
 * @returns {{path: string, exists: boolean, dev: number|null, ino: number|null,
 *   pins: Array<{dir: string, pin: {dev: number, ino: number}}>}}
 * @throws {AdvisorError} `TENANT_INVALID`, `REPO_SLUG_INVALID`, `ROOT_INVALID`, `ROOT_SYMLINK_DENIED`, `SYMLINK_DENIED`.
 */
function pinWorkspace({ tenantId, repoSlug, root = defaultAdvisorRoot(), create = false }) {
  if (typeof tenantId !== 'string' || !SLUG_PATTERN.test(tenantId)) refuse('TENANT_INVALID', 'tenantId must be a lowercase slug');
  if (typeof repoSlug !== 'string' || !SLUG_PATTERN.test(repoSlug)) refuse('REPO_SLUG_INVALID', 'repoSlug must be a lowercase slug');
  if (typeof root !== 'string' || !path.isAbsolute(root)) refuse('ROOT_INVALID', 'advisor root must be absolute');
  const expectedRoot = path.resolve(root);
  const expectedWorkspace = path.join(expectedRoot, tenantId, repoSlug);

  // lstat, so a dangling symlink counts as existing and is refused rather
  // than walked past; the stat is kept so an existing directory's later pin
  // can be bound to the identity first seen.
  const look = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
  let current = expectedRoot;
  while (!look(current) && path.dirname(current) !== current) current = path.dirname(current);
  const rootDepth = path.relative(current, expectedRoot).split(path.sep).filter(Boolean).length;
  let pin = pinDirectory(current, 'ROOT_SYMLINK_DENIED');
  const pins = [{ dir: current, pin, code: 'ROOT_SYMLINK_DENIED' }];

  const steps = [...path.relative(current, expectedWorkspace).split(path.sep).filter(Boolean)];
  for (let i = 0; i < steps.length; i++) {
    const code = i < rootDepth ? 'ROOT_SYMLINK_DENIED' : 'SYMLINK_DENIED';
    const child = path.join(current, steps[i]);
    const first = look(child);
    if (!first) {
      if (!create) return { path: expectedWorkspace, exists: false, dev: null, ino: null, pins: pins.map(({ dir, pin: p }) => ({ dir, pin: p })) };
      // `current` is the parent: still the root or an ancestor while i <= rootDepth.
      recheckPin(current, pin, i <= rootDepth ? 'ROOT_SYMLINK_DENIED' : 'SYMLINK_DENIED');
      fs.mkdirSync(child, { mode: 0o700 });
    }
    pin = pinDirectory(child, code);
    if (first && (first.dev !== pin.dev || first.ino !== pin.ino)) refuse(code, `${child} was replaced during the walk`);
    pins.push({ dir: child, pin, code });
    current = child;
  }
  if (current !== expectedWorkspace) refuse('SYMLINK_DENIED', 'workspace resolved to an unexpected path');
  for (const p of pins) recheckPin(p.dir, p.pin, p.code);
  return { path: current, exists: true, dev: pin.dev, ino: pin.ino, pins: pins.map(({ dir, pin: p }) => ({ dir, pin: p })) };
}

/**
 * {@link pinWorkspace}, returning only the path. Kept for callers that need
 * a name; anything that then uses the directory should take the handle from
 * pinWorkspace and call {@link verifyWorkspace} at the point of use, because
 * a bare path cannot carry the identity it was checked with (Rulings A656, A658).
 * @param {{tenantId: string, repoSlug: string, root?: string, create?: boolean}} args
 * @returns {string} The absolute workspace path.
 * @throws {AdvisorError} As {@link pinWorkspace}.
 */
function resolveWorkspace(args) {
  return pinWorkspace(args).path;
}

/**
 * Re-check a workspace handle immediately before using it: every directory
 * on its path must still be the same plain directory, at its literal path,
 * that {@link pinWorkspace} pinned.
 * @param {ReturnType<typeof pinWorkspace>} handle
 * @returns {string} The verified path.
 * @throws {AdvisorError} `WORKSPACE_MISSING` for a handle of a workspace that did not exist,
 *   `SYMLINK_DENIED` when any pinned directory changed.
 * @throws {TypeError} On something that is not a handle.
 */
function verifyWorkspace(handle) {
  if (!handle || typeof handle.path !== 'string' || !Array.isArray(handle.pins)) throw new TypeError('a pinWorkspace handle is required');
  if (!handle.exists) refuse('WORKSPACE_MISSING', 'the workspace did not exist when it was pinned');
  for (const { dir, pin } of handle.pins) recheckPin(dir, pin, 'SYMLINK_DENIED');
  const last = handle.pins[handle.pins.length - 1];
  if (!last || last.dir !== handle.path || last.pin.dev !== handle.dev || last.pin.ino !== handle.ino) refuse('SYMLINK_DENIED', 'handle does not pin its own path');
  return handle.path;
}

/**
 * Create the advisor's request ledger table if it does not exist. Idempotent.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {void}
 */
function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS v6_advisor_requests (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id   TEXT    NOT NULL,
      at_ms       INTEGER NOT NULL,
      day         TEXT    NOT NULL,
      tokens      INTEGER NOT NULL CHECK (tokens >= 0),
      usd_micros  INTEGER NOT NULL CHECK (usd_micros >= 0),
      repo_slug   TEXT,
      rel_path    TEXT
    );
    CREATE INDEX IF NOT EXISTS v6_advisor_requests_tenant_time ON v6_advisor_requests (tenant_id, at_ms);
    CREATE INDEX IF NOT EXISTS v6_advisor_requests_tenant_day ON v6_advisor_requests (tenant_id, day);
  `);
}

/**
 * A persisted per-tenant cap ledger.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{maxRequests?: number, windowMs?: number, dailyTokens?: number, dailyUsd?: number}} [limits]
 * @returns {{reserve: (req: {tenantId: string, tokens: number, usd: number, now: number, repoSlug?: string, relativePath?: string}) => object,
 *   usage: (tenantId: string, now: number) => {tokens: number, usd: number, requestsInWindow: number}}}
 * @throws {TypeError} On a non-positive limit.
 */
function createAdvisorLedger(db, limits = {}) {
  const l = { ...DEFAULT_LIMITS, ...limits };
  if (![l.maxRequests, l.windowMs, l.dailyTokens, l.dailyUsd].every((x) => Number.isFinite(x) && x > 0)) throw new TypeError('invalid limits');
  ensureSchema(db);
  const dailyUsdMicros = Math.round(l.dailyUsd * 1e6);
  const counts = (tenantId, now) => {
    const day = new Date(now).toISOString().slice(0, 10);
    const inWindow = db.prepare('SELECT COUNT(*) AS n FROM v6_advisor_requests WHERE tenant_id = ? AND at_ms > ? AND at_ms <= ?')
      .get(tenantId, now - l.windowMs, now).n;
    const spent = db.prepare('SELECT COALESCE(SUM(tokens), 0) AS tokens, COALESCE(SUM(usd_micros), 0) AS usd FROM v6_advisor_requests WHERE tenant_id = ? AND day = ?')
      .get(tenantId, day);
    return { day, inWindow: Number(inWindow), tokens: Number(spent.tokens), usdMicros: Number(spent.usd) };
  };
  return {
    reserve({ tenantId, tokens, usd, now, repoSlug = null, relativePath = null }) {
      if (typeof tenantId !== 'string' || !SLUG_PATTERN.test(tenantId)) return { ok: false, code: 'TENANT_INVALID' };
      if (!Number.isSafeInteger(tokens) || tokens < 1 || !Number.isFinite(usd) || usd < 0 || !Number.isFinite(now)) {
        return { ok: false, code: 'BAD_REQUEST' };
      }
      const usdMicros = Math.round(usd * 1e6);
      db.exec('BEGIN IMMEDIATE');
      try {
        const c = counts(tenantId, now);
        let result;
        if (c.inWindow >= l.maxRequests) result = { ok: false, code: 'RATE_LIMIT' };
        else if (c.tokens + tokens > l.dailyTokens || c.usdMicros + usdMicros > dailyUsdMicros) result = { ok: false, code: 'DAILY_BUDGET' };
        else {
          db.prepare('INSERT INTO v6_advisor_requests (tenant_id, at_ms, day, tokens, usd_micros, repo_slug, rel_path) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(tenantId, now, c.day, tokens, usdMicros, repoSlug, relativePath);
          result = { ok: true, day: c.day, charged: { tokens, usd: usdMicros / 1e6 } };
        }
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* the failed statement already ended the transaction */ }
        throw error;
      }
    },
    usage(tenantId, now) {
      const c = counts(tenantId, now);
      return { tokens: c.tokens, usd: c.usdMicros / 1e6, requestsInWindow: c.inWindow };
    }
  };
}

/**
 * Serve one advisor read: refuse any internal identity, read the file
 * (refusing before any spend if it cannot be read), then reserve the
 * estimated cost; only a reserved read returns its text.
 * @param {{tenantId: string, repoSlug: string, repoRoot: string, relativePath: string,
 *   estimate: {tokens: number, usd: number}}} request
 * @param {{ledger: ReturnType<typeof createAdvisorLedger>, protectedRoots: string[], now: number, maxBytes?: number}} deps
 *   - `now` is trusted server time, never a client value.
 * @returns {{ok: true, file: object, charged: object}|{ok: false, code: string}}
 */
function advise(request, { ledger, protectedRoots, now, maxBytes }) {
  const req = request && typeof request === 'object' ? request : {};
  if (INTERNAL_SCOPE_FIELDS.some((f) => req[f] !== undefined)) return { ok: false, code: 'PROJECT_SCOPE_DENIED' };
  if (typeof req.repoSlug !== 'string' || !SLUG_PATTERN.test(req.repoSlug)) return { ok: false, code: 'REPO_SLUG_INVALID' };
  const estimate = req.estimate || {};
  let file;
  try {
    file = readRepoFile({ repoRoot: req.repoRoot, relativePath: req.relativePath, protectedRoots, maxBytes });
  } catch (error) {
    if (error instanceof AdvisorError) return { ok: false, code: error.code };
    throw error;
  }
  const reservation = ledger.reserve({
    tenantId: req.tenantId, tokens: estimate.tokens, usd: estimate.usd, now,
    repoSlug: req.repoSlug, relativePath: file.relativePath
  });
  if (!reservation.ok) return { ok: false, code: reservation.code };
  return { ok: true, file, charged: reservation.charged };
}

module.exports = {
  /**
   * The advisor's default storage root, read live: `<baseDir()>/advisor` at
   * the moment of the read (#3944), so `g4Advisor.DEFAULT_ADVISOR_ROOT`
   * follows a later `TANGLECLAW_HOME` change. A destructured
   * `const { DEFAULT_ADVISOR_ROOT } = require(…)` is a snapshot taken at that
   * moment: as `lib/store.js` documents for its own require-time copy, set
   * `TANGLECLAW_HOME` before TangleClaw's modules load.
   * @type {string}
   */
  get DEFAULT_ADVISOR_ROOT() { return defaultAdvisorRoot(); },
  SLUG_PATTERN,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_LIMITS,
  INTERNAL_SCOPE_FIELDS,
  AdvisorError,
  ensureSchema,
  readRepoFile,
  resolveRepoRoot,
  resolveWorkspace,
  pinWorkspace,
  verifyWorkspace,
  createAdvisorLedger,
  advise
};
