'use strict';

/**
 * #3580 (v6.8.7 Car 3): the SSOT Master Document Repository's HTTP surface —
 * manifest resolution, document read/render, a bounded directory listing,
 * and publish (project-managed and Shared-Group), reusing every existing
 * primitive this car's approved plan named rather than reinventing any of
 * them: `lib/plan-docs.js#renderPlanBody` for safe markdown rendering,
 * `lib/staged-write.js#writeAtomic` for atomic writes, `lib/shared-docs-
 * access.js`'s `resolveAccess`/`canChangeProject`/`canWriteGroup` for authz,
 * `lib/shared-docs.js`'s `serialize`/`attest` for the cooperative-writer
 * contract, and `store.documentLocks` for Shared-Group locking.
 *
 * Read and write authority are deliberately the SAME narrow set for a
 * project's own manifest/documents — the operator, the project's own bound
 * session, or a verified Fleet Coordinator for its own namespace
 * ({@link _mayAccessProject}, `canChangeProject`) — not opened to every
 * member of an unrelated doc-sharing group merely by group membership. A
 * Shared-Group document's own PUBLISH authority is independent of that gate
 * ({@link canWriteGroup}, checked directly against the caller's own groups),
 * per #3580's correction #7.
 *
 * @module lib/routes/ssot-docs
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('../store');
const projectDocsSsot = require('../project-docs-ssot');
const planDocs = require('../plan-docs');
const sharedDocsAccess = require('../shared-docs-access');
const sharedDocs = require('../shared-docs');
const { writeAtomic } = require('../staged-write');
const { route, jsonResponse, errorResponse } = require('./_kernel');

/** The directory-listing bound (#3580 correction #4): lexicographic, regular files only, no symlinks, this many entries, this deep. */
const LISTING_MAX_ENTRIES = 200;
const LISTING_MAX_DEPTH = 4;

/** Private-read caching for every GET in this module (#3580): docs are editable, never cached across callers. */
const READ_CACHE_CONTROL = 'private, no-cache';

/**
 * Every Shared Group document reachable from a project, shaped for
 * {@link projectDocsSsot.resolveEffectiveManifest}'s `sharedGroupDocs`
 * option. No `kind` is stored for a shared document today — every one is a
 * markdown file by this repo's own established Shared Documents convention
 * (CLAUDE.md's Shared Documents section), so `'markdown'` is a reasoned
 * default, not a guess.
 * @param {number} projectId
 * @returns {Array<{groupId: string, docId: string, title: string, kind: string}>}
 */
function _sharedGroupDocsFor(projectId) {
  return store.sharedDocs.listForProject(projectId)
    .map((doc) => ({ groupId: doc.groupId, docId: doc.id, title: doc.name, kind: 'markdown' }));
}

/**
 * Resolve the target project from a route's `:id`, or answer the
 * enumeration-safe 404 this repo's shared-docs/projects routes already use
 * for "does not exist, or you may not know it exists."
 * @param {object} res
 * @param {string} rawId
 * @returns {object|null} The project row, or null (already answered).
 */
function _requireProject(res, rawId) {
  const projectId = Number(rawId);
  const project = Number.isInteger(projectId) && projectId > 0 ? store.projects.get(projectId) : null;
  if (!project) {
    errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    return null;
  }
  return project;
}

/**
 * Whether a resolved caller may see or change a project's SSOT docs
 * (#3580): the operator, the project's own bound session, or a verified
 * Fleet Coordinator for its own namespace — exactly {@link
 * sharedDocsAccess.canChangeProject}'s own grant, reused identically for
 * read and write here. A deliberately conservative choice: SSOT docs are
 * not opened to every member of a doc-sharing group merely by that group
 * membership.
 * @param {object} access
 * @param {number} projectId
 * @returns {boolean}
 */
function _mayAccessProject(access, projectId) {
  return sharedDocsAccess.canChangeProject(access, projectId);
}

/**
 * Resolve the one manifest entry named by `docId`, or answer 404 (#3580).
 * @param {object} res
 * @param {object} project
 * @param {object} access
 * @returns {{resolved: object, doc: object}|null} Null once already answered.
 */
function _requireResolvedDoc(res, project, access, docId) {
  const resolved = projectDocsSsot.resolveEffectiveManifest(project.path, { sharedGroupDocs: _sharedGroupDocsFor(project.id) });
  if (!resolved.ok) {
    errorResponse(res, 409, resolved.message, resolved.code);
    return null;
  }
  const doc = resolved.manifest.documents.find((d) => d.id === docId);
  if (!doc) {
    errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    return null;
  }
  if (doc.provenance === 'shared-group' && !sharedDocsAccess.canSeeGroup(access, doc.groupId)) {
    errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    return null;
  }
  return { resolved, doc };
}

/**
 * The real, contained root+target for one manifest entry (#3580): a
 * project-level document resolves against the project's own directory; a
 * Shared-Group document resolves against THAT group's own `sharedDir` and
 * registered `filePath` — never the requesting project's root. Returns
 * `null` (never throws) on any containment/lookup failure, so every caller
 * answers the same enumeration-safe 404 regardless of which check failed.
 * @param {object} project
 * @param {object} doc - One entry from a resolved manifest.
 * @returns {{realRoot: string, target: string}|null}
 */
function _resolveRealTarget(project, doc) {
  if (doc.provenance === 'shared-group') {
    const sharedDoc = store.sharedDocs.get(doc.sharedDocId);
    if (!sharedDoc) return null;
    const group = store.projectGroups.get(doc.groupId);
    if (!group || typeof group.sharedDir !== 'string' || !group.sharedDir) return null;
    let realRoot;
    try {
      realRoot = fs.realpathSync(group.sharedDir);
    } catch {
      return null;
    }
    if (!projectDocsSsot.containedWithin(realRoot, sharedDoc.filePath)) return null;
    return { realRoot, target: sharedDoc.filePath };
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(project.path);
  } catch {
    return null;
  }
  const target = path.join(project.path, doc.path);
  return { realRoot, target };
}

/**
 * Read, contain-check, size-cap, and binary-sniff one document's bytes
 * (#3580 correction #4). `null` on any failure (never exists, escapes
 * containment, not a regular file, oversized, binary) — every failure
 * answers the same way to the caller, which decides the exact status/code.
 * @param {string} realRoot
 * @param {string} target
 * @returns {{buf: Buffer, sha256: string}|{error: string}}
 */
function _readContained(realRoot, target) {
  if (!projectDocsSsot.containedWithin(realRoot, target)) return { error: 'NOT_FOUND' };
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return { error: 'NOT_FOUND' };
  }
  if (!stat.isFile()) return { error: 'NOT_A_FILE' };
  if (stat.size > projectDocsSsot.MAX_DOCUMENT_BYTES) return { error: 'TOO_LARGE' };
  let buf;
  try {
    buf = fs.readFileSync(target);
  } catch {
    return { error: 'NOT_FOUND' };
  }
  if (buf.subarray(0, 4096).includes(0)) return { error: 'BINARY' };
  return { buf, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

/**
 * A bounded, safe directory listing (#3580 correction #4): lexicographic
 * order, regular files only (no symlink following — `fs.readdirSync`'s own
 * `withFileTypes` reports a symlink as neither a file nor a directory, so
 * it is silently excluded, never traversed), capped at {@link
 * LISTING_MAX_ENTRIES} entries and {@link LISTING_MAX_DEPTH} levels deep,
 * with explicit truncation metadata rather than a silently incomplete list.
 * @param {string} realRoot
 * @param {string} dirTarget
 * @returns {{entries: Array<{path: string, size: number}>, truncated: boolean}|null}
 */
function _boundedListing(realRoot, dirTarget) {
  if (!projectDocsSsot.containedWithin(realRoot, dirTarget)) return null;
  let rootStat;
  try {
    rootStat = fs.statSync(dirTarget);
  } catch {
    return null;
  }
  if (!rootStat.isDirectory()) return null;

  const entries = [];
  let truncated = false;
  const walk = (dir, relPrefix, depth) => {
    if (truncated || depth > LISTING_MAX_DEPTH) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (truncated) return;
      if (entries.length >= LISTING_MAX_ENTRIES) {
        truncated = true;
        return;
      }
      const full = path.join(dir, item.name);
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (item.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          continue;
        }
        entries.push({ path: rel, size });
      }
      // Anything else (a symlink, device, FIFO) is silently excluded —
      // never followed, never listed.
    }
  };
  walk(dirTarget, '', 0);
  return { entries, truncated };
}

/**
 * The canonical expected string a `ssot:`-scheme custom link remains as,
 * literal and inert, in `renderPlanBody`'s output (#3580 correction #5):
 * `renderInline`'s own href allowlist (`SAFE_HREF_SCHEMES`) rejects any
 * scheme it does not recognize and leaves the ORIGINAL Markdown text
 * unconverted rather than emitting a dead/neutralized anchor — there is no
 * safe anchor in the rendered HTML to post-process, so this module does not
 * attempt to rewrite cross-doc links at all. Deep links to another SSOT
 * document are server-generated INDEX links (`?tab=docs&doc=<id>`) and
 * delegated UI navigation on the index markup, never a rewrite of content
 * inside a rendered document body.
 */

/**
 * @param {object} deps
 * @param {function(object, {surface: string, subject: object}): boolean} deps.controlRefused -
 *   `server.js`'s own durable HOLD/STOP gate (#1861), injected rather than required directly
 *   (a route module requires only the kernel, per `lib/routes/sessions.js`'s own convention).
 * @returns {void}
 */
function register(deps) {
  const { controlRefused } = deps;

  // GET /api/v6/projects/:id/ssot-docs — the resolved manifest.
  route('GET', '/api/v6/projects/:id/ssot-docs', (req, res, params) => {
    const project = _requireProject(res, params.id);
    if (!project) return;
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayAccessProject(access, project.id)) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');

    const resolved = projectDocsSsot.resolveEffectiveManifest(project.path, { sharedGroupDocs: _sharedGroupDocsFor(project.id) });
    if (!resolved.ok) return errorResponse(res, 409, resolved.message, resolved.code);
    res.setHeader('Cache-Control', READ_CACHE_CONTROL);
    jsonResponse(res, 200, { manifest: resolved.manifest, warnings: resolved.warnings, canPublish: _mayAccessProject(access, project.id) });
  });

  // GET /api/v6/projects/:id/ssot-docs/:docId — one document, rendered.
  route('GET', '/api/v6/projects/:id/ssot-docs/:docId', (req, res, params) => {
    const project = _requireProject(res, params.id);
    if (!project) return;
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayAccessProject(access, project.id)) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');

    const found = _requireResolvedDoc(res, project, access, params.docId);
    if (!found) return;
    const { doc } = found;
    if (doc.kind === 'directory') return errorResponse(res, 400, 'This document is a directory; use the listing endpoint', 'SSOT_DOC_IS_DIRECTORY');

    const resolvedTarget = _resolveRealTarget(project, doc);
    if (!resolvedTarget) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    const read = _readContained(resolvedTarget.realRoot, resolvedTarget.target);
    if (read.error === 'NOT_FOUND') return errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    if (read.error === 'NOT_A_FILE') return errorResponse(res, 400, 'Not a regular file', 'SSOT_DOC_NOT_A_FILE');
    if (read.error === 'TOO_LARGE') return errorResponse(res, 413, 'Document too large', 'SSOT_DOC_TOO_LARGE');
    if (read.error === 'BINARY') return errorResponse(res, 415, 'Binary content refused', 'SSOT_DOC_BINARY');

    const etag = `"${read.sha256}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': READ_CACHE_CONTROL });
      return res.end();
    }

    const content = read.buf.toString('utf8');
    const body = doc.kind === 'charter'
      ? { kind: 'charter', charter: projectDocsSsot.parseCharterMarkdown(content) }
      : { kind: doc.kind, bodyHtml: planDocs.renderPlanBody(content) };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ETag: etag, 'Cache-Control': READ_CACHE_CONTROL });
    res.end(JSON.stringify({ doc: { id: doc.id, title: doc.title, kind: doc.kind }, sha256: read.sha256, ...body }));
  });

  // GET /api/v6/projects/:id/ssot-docs/:docId/listing — a bounded directory listing.
  route('GET', '/api/v6/projects/:id/ssot-docs/:docId/listing', (req, res, params) => {
    const project = _requireProject(res, params.id);
    if (!project) return;
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayAccessProject(access, project.id)) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');

    const found = _requireResolvedDoc(res, project, access, params.docId);
    if (!found) return;
    const { doc } = found;
    if (doc.kind !== 'directory') return errorResponse(res, 400, 'This document is not a directory', 'SSOT_DOC_NOT_A_DIRECTORY');

    const resolvedTarget = _resolveRealTarget(project, doc);
    if (!resolvedTarget) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    const listing = _boundedListing(resolvedTarget.realRoot, resolvedTarget.target);
    if (!listing) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    res.setHeader('Cache-Control', READ_CACHE_CONTROL);
    jsonResponse(res, 200, { doc: { id: doc.id, title: doc.title }, ...listing });
  });

  // POST /api/v6/projects/:id/ssot-docs/:docId/publish — publish one
  // document's content: a project-managed document uses the base-SHA
  // optimistic-concurrency path (#3580 correction #6); a Shared-Group
  // document uses the existing cooperative-writer lock+attest contract
  // (#3580 correction #7) and never this path's own write logic directly.
  route('POST', '/api/v6/projects/:id/ssot-docs/:docId/publish', async (req, res, params, body) => {
    const project = _requireProject(res, params.id);
    if (!project) return;
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayAccessProject(access, project.id)) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');

    const found = _requireResolvedDoc(res, project, access, params.docId);
    if (!found) return;
    const { doc } = found;
    if (doc.kind === 'directory') return errorResponse(res, 400, 'A directory entry cannot be published to', 'SSOT_DOC_IS_DIRECTORY');

    const b = body && typeof body === 'object' ? body : {};
    if (typeof b.content !== 'string') return errorResponse(res, 400, 'content must be a string', 'SSOT_PUBLISH_CONTENT_REQUIRED');
    if (typeof b.baseSha256 !== 'string' || !b.baseSha256) return errorResponse(res, 400, 'baseSha256 (or the literal "absent" for a new file) is required', 'SSOT_PUBLISH_BASE_REQUIRED');
    if (Buffer.byteLength(b.content, 'utf8') > projectDocsSsot.MAX_DOCUMENT_BYTES) return errorResponse(res, 413, 'Document too large', 'SSOT_DOC_TOO_LARGE');

    if (doc.provenance === 'shared-group') {
      return _publishSharedGroupDoc(req, res, access, doc, b);
    }
    return _publishProjectDoc(req, res, project, access, doc, b, controlRefused);
  });
}

/**
 * Publish a project-managed document (#3580 correction #6): serialized by
 * its own canonical real target path, reauthorized and rechecked
 * (CONTROL_HELD, containment, target type, current bytes against the
 * caller's claimed base) immediately before the atomic write, inside the
 * same serialized boundary a second concurrent writer with the same base
 * cannot pass. The managed-registry document (`PROJECT_DOCUMENTS.md`)
 * replaces only its own delimited region, byte-for-byte preserving the
 * rest; an existing file lacking the markers entirely is "unmanaged" and
 * refuses with an actionable conflict rather than being overwritten.
 * @param {object} req
 * @param {object} res
 * @param {object} project
 * @param {object} access
 * @param {object} doc
 * @param {{content: string, baseSha256: string}} b
 * @param {function(object, {surface: string, subject: object}): boolean} controlRefused -
 *   `server.js`'s own durable HOLD/STOP gate, called (and, if it refuses, left to answer
 *   `res` itself) immediately before mutation, inside the serialized boundary.
 * @returns {Promise<void>}
 */
async function _publishProjectDoc(req, res, project, access, doc, b, controlRefused) {
  let realRoot;
  try {
    realRoot = fs.realpathSync(project.path);
  } catch {
    return errorResponse(res, 404, 'Not found', 'NOT_FOUND');
  }
  const target = path.join(project.path, doc.path);
  const serializeKey = `ssot-project-doc:${target}`;
  const ALREADY_ANSWERED = { alreadyAnswered: true };

  const outcome = await sharedDocs.serialize(serializeKey, async () => {
    // Reauthorize and recheck CONTROL_HELD immediately before mutation,
    // inside the serialized boundary — never trusted from before the wait.
    if (!_mayAccessProject(access, project.id)) return { status: 404, error: 'Not found', code: 'NOT_FOUND' };
    if (controlRefused(res, { surface: 'ssot-docs-publish', subject: { kind: 'target', projectId: project.id } })) return ALREADY_ANSWERED;

    // Recheck containment and target type fresh — never the manifest's
    // own earlier-computed value.
    const existing = fs.existsSync(target) ? _readContained(realRoot, target) : null;
    if (existing && existing.error) {
      if (existing.error === 'NOT_A_FILE') return { status: 400, error: 'Not a regular file', code: 'SSOT_DOC_NOT_A_FILE' };
      if (existing.error === 'TOO_LARGE') return { status: 413, error: 'Document too large', code: 'SSOT_DOC_TOO_LARGE' };
      if (existing.error === 'BINARY') return { status: 415, error: 'Binary content refused', code: 'SSOT_DOC_BINARY' };
      // NOT_FOUND here means a TOCTOU delete raced us -- fall through and
      // treat exactly like "no existing file" below.
    }
    const fileExists = !!(existing && !existing.error);

    if (fileExists) {
      if (b.baseSha256 === 'absent' || b.baseSha256 !== existing.sha256) {
        return {
          status: 409, error: 'The document changed since baseSha256 was read; publish again against the current content',
          code: 'SSOT_PUBLISH_CONFLICT', extra: { currentSha256: existing.sha256 }
        };
      }
      if (!projectDocsSsot.containedWithin(realRoot, target)) return { status: 404, error: 'Not found', code: 'NOT_FOUND' };
    } else if (b.baseSha256 !== 'absent') {
      return { status: 409, error: 'baseSha256 claims an existing file, but none exists; use "absent" for a new file', code: 'SSOT_PUBLISH_CONFLICT' };
    } else {
      const parentDir = path.dirname(target);
      let realParent;
      try {
        realParent = fs.realpathSync(parentDir);
      } catch {
        return { status: 409, error: `${path.dirname(doc.path)} does not exist; create it before publishing a document inside it`, code: 'SSOT_PUBLISH_PARENT_MISSING' };
      }
      if (!projectDocsSsot.containedWithin(realRoot, realParent)) return { status: 404, error: 'Not found', code: 'NOT_FOUND' };
    }

    let finalContent = b.content;
    if (doc.id === 'registry') {
      if (fileExists) {
        const currentText = fs.readFileSync(target, 'utf8');
        const beginAt = currentText.indexOf(projectDocsSsot.MANAGED_REGISTRY_BEGIN);
        const endAt = currentText.indexOf(projectDocsSsot.MANAGED_REGISTRY_END);
        if (beginAt === -1 || endAt === -1 || endAt < beginAt) {
          return {
            status: 409,
            error: 'This registry file is not managed (it carries no tangleclaw:managed-registry markers) and will not be overwritten; add the markers, or publish under a different document id',
            code: 'SSOT_REGISTRY_UNMANAGED'
          };
        }
        const before = currentText.slice(0, beginAt + projectDocsSsot.MANAGED_REGISTRY_BEGIN.length);
        const after = currentText.slice(endAt);
        finalContent = `${before}\n\n${b.content}\n\n${after}`;
      } else {
        finalContent = `${projectDocsSsot.MANAGED_REGISTRY_BEGIN}\n\n${b.content}\n\n${projectDocsSsot.MANAGED_REGISTRY_END}\n`;
      }
    }

    try {
      if (fileExists) {
        writeAtomic(target, finalContent, 'ssot-docs');
      } else {
        fs.writeFileSync(target, finalContent, { flag: 'wx' });
      }
    } catch (err) {
      return { status: 500, error: `Could not write the document: ${err.message}`, code: 'SSOT_PUBLISH_WRITE_FAILED' };
    }
    const newSha256 = crypto.createHash('sha256').update(Buffer.from(finalContent, 'utf8')).digest('hex');
    return { status: 200, newSha256 };
  });

  if (outcome.alreadyAnswered) return;
  if (outcome.status !== 200) return errorResponse(res, outcome.status, outcome.error, outcome.code, outcome.extra);
  res.setHeader('ETag', `"${outcome.newSha256}"`);
  jsonResponse(res, 200, { sha256: outcome.newSha256 });
}

/**
 * Publish a Shared-Group document (#3580 correction #7): never bypasses the
 * existing cooperative-writer contract. Allowed only to a verified BOUND
 * PROJECT session that `canWriteGroup` AND currently holds the document's
 * own live registered lock (`store.documentLocks.check`) — the Operator and
 * the Project Master cannot mint project-session attestation, so this path
 * is never theirs; they use the existing shared-doc workflow instead.
 * Containment is checked against the GROUP's own `sharedDir`, never the
 * requesting project's root. If bytes are written but the subsequent
 * `attest` call loses an external race, that is reported honestly
 * (`writeApplied: true`, the attestation outcome alongside it) — never
 * rolled back over a newer writer.
 * @param {object} req
 * @param {object} res
 * @param {object} access
 * @param {object} doc
 * @param {{content: string, baseSha256: string}} b
 * @returns {Promise<void>}
 */
async function _publishSharedGroupDoc(req, res, access, doc, b) {
  if (access.kind !== sharedDocsAccess.KINDS.PROJECT) {
    return errorResponse(res, 403, 'Only a project bound session holding this document\'s lock may publish a Shared-Group document directly; the Operator and the Project Master use the existing shared-doc workflow instead', 'SSOT_SHARED_PUBLISH_FORBIDDEN');
  }
  if (!sharedDocsAccess.canWriteGroup(access, doc.groupId)) {
    return errorResponse(res, 404, 'Not found', 'NOT_FOUND');
  }
  if (b.baseSha256 === 'absent') {
    return errorResponse(res, 400, 'A Shared-Group document always already exists; "absent" is not a valid baseSha256 here', 'SSOT_PUBLISH_BASE_REQUIRED');
  }

  const sharedDoc = store.sharedDocs.get(doc.sharedDocId);
  if (!sharedDoc) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');
  const group = store.projectGroups.get(doc.groupId);
  if (!group || typeof group.sharedDir !== 'string' || !group.sharedDir) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');

  // Reauthorize membership/lock/containment and verify current bytes
  // against the caller's claimed base IMMEDIATELY before the atomic
  // write, serialized on the same key `attest` itself uses internally
  // (the shared doc's own id) -- so a second concurrent writer with the
  // same base cannot pass either. `attest` (below) is called SEPARATELY,
  // after this serialized step has fully completed, never nested inside
  // it: `attest` serializes on this identical key itself, and nesting one
  // `serialize(docId, ...)` call inside another already running for the
  // same key would deadlock on its own promise chain.
  const writeOutcome = await sharedDocs.serialize(doc.sharedDocId, async () => {
    const liveLock = store.documentLocks.check(doc.sharedDocId);
    if (!liveLock || liveLock.lockedBySession !== access.sessionId) {
      return { status: 409, code: 'SSOT_SHARED_LOCK_REQUIRED', message: 'This document must be locked by your own session before publishing' };
    }
    let realRoot;
    let realTarget;
    try {
      realRoot = fs.realpathSync(group.sharedDir);
      realTarget = fs.realpathSync(sharedDoc.filePath);
    } catch {
      return { status: 404, code: 'NOT_FOUND', message: 'Not found' };
    }
    if (!projectDocsSsot.containedWithin(realRoot, realTarget)) {
      return { status: 404, code: 'NOT_FOUND', message: 'Not found' };
    }
    let currentBuf;
    try {
      currentBuf = fs.readFileSync(sharedDoc.filePath);
    } catch {
      return { status: 404, code: 'NOT_FOUND', message: 'Not found' };
    }
    const currentSha256 = crypto.createHash('sha256').update(currentBuf).digest('hex');
    if (currentSha256 !== b.baseSha256) {
      return { status: 409, code: 'SSOT_PUBLISH_CONFLICT', message: 'The document changed since baseSha256 was read; publish again against the current content', currentSha256 };
    }
    try {
      writeAtomic(sharedDoc.filePath, b.content, 'ssot-docs-shared');
    } catch (err) {
      return { status: 500, code: 'SSOT_PUBLISH_WRITE_FAILED', message: `Could not write the document: ${err.message}` };
    }
    return { status: 200, newSha256: crypto.createHash('sha256').update(Buffer.from(b.content, 'utf8')).digest('hex') };
  });

  if (writeOutcome.status !== 200) {
    return errorResponse(res, writeOutcome.status, writeOutcome.message, writeOutcome.code, writeOutcome.currentSha256 ? { currentSha256: writeOutcome.currentSha256 } : undefined);
  }

  // The write landed. Record/verify authorship via the EXISTING
  // cooperative-writer contract, reading what is now actually on disk
  // (the bytes this call itself just wrote). If this loses an external
  // race (some other writer's own attest recorded a different revision
  // in the gap between the write above and this call), report that
  // honestly -- `writeApplied: true` stays true regardless, and the
  // write itself is NEVER rolled back over a newer writer.
  const attestOutcome = await sharedDocs.attest(doc.sharedDocId, {
    baseSha256: b.baseSha256,
    sha256: writeOutcome.newSha256,
    projectId: access.projectId,
    sessionId: access.sessionId,
    recheck: (current) => {
      if (!sharedDocsAccess.canWriteGroup(access, current.groupId || doc.groupId)) {
        return { status: 404, code: 'NOT_FOUND', message: 'Not found' };
      }
      return null;
    },
    read: async () => fs.readFileSync(sharedDoc.filePath)
  });

  jsonResponse(res, 200, {
    writeApplied: true,
    attestation: { status: attestOutcome.status, already: attestOutcome.already || false, refused: attestOutcome.status !== 200 },
    sha256: writeOutcome.newSha256
  });
}

// Every internal helper above is exercised through the real HTTP routes in
// test/ssot-docs-security-and-publish.test.js, not called directly by any
// other module -- only `register` is exported.
module.exports = { register };
