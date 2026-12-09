'use strict';

/**
 * #3582 (v6.8.7 Car 5): a fleet delegate's publish surface for the five
 * fixed workspace artifacts (Sprints, Charter, Roadmap, Reports, Kaizen) —
 * five literal routes sharing one handler, plus the canonical `GET
 * /ssot/:project/:docId` redirect, under the frozen contract Architect
 * rulings A3582-* and the PM's two scope rulings (issue comments
 * 7534617651, 7534733153) settled.
 *
 * Deliberately does not reuse, call into, or claim behavioral equivalence
 * with `lib/routes/ssot-docs.js`'s private write path — that file is out of
 * this car's authorized scope and stays completely untouched. Every
 * persistence/authority primitive this module needs for PUBLISH lives in
 * `lib/project-docs-ssot.js` (`publishWorkspaceDocument`), which is in
 * scope. The GET redirect reuses `lib/shared-docs-access.js`'s existing,
 * already-authorized `canChangeProject` read-access grant directly — a
 * deliberately BROADER check than the publish routes', so an ordinary
 * own-project session can follow its own generated link (Arc's final
 * delta 3).
 *
 * @module lib/routes/workspace-publish
 */

const store = require('../store');
const sharedDocsAccess = require('../shared-docs-access');
const fleetProvisioner = require('../fleet-provisioner');
const projectDocsSsot = require('../project-docs-ssot');
const { route, jsonResponse, errorResponse } = require('./_kernel');

/**
 * Resolve the target project from a route's `:name`, or answer the
 * enumeration-safe 404 this repo's shared-docs/projects/ssot-docs routes
 * already use for "does not exist, or you may not know it exists."
 * @param {object} res
 * @param {string} name
 * @returns {object|null} The project row, or null (already answered).
 */
function _requireProjectByName(res, name) {
  const project = typeof name === 'string' && name ? store.projects.getByName(name) : null;
  if (!project) {
    errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    return null;
  }
  return project;
}

/**
 * Resolve the target project from a route's numeric `:id` segment (the
 * same identifier `GET /api/v6/projects/:id/ssot-docs*` and the generated
 * deep link both already use) — `GET /ssot/:project/:docId`'s own `:project`
 * is this id, never a project name.
 * @param {object} res
 * @param {string} rawId
 * @returns {object|null} The project row, or null (already answered).
 */
function _requireProjectById(res, rawId) {
  const projectId = Number(rawId);
  const project = Number.isInteger(projectId) && projectId > 0 ? store.projects.get(projectId) : null;
  if (!project) {
    errorResponse(res, 404, 'Not found', 'NOT_FOUND');
    return null;
  }
  return project;
}

/**
 * Whether a resolved caller may PUBLISH to one of the five fixed workspace
 * artifacts on `targetProject` (#3582, Architect ruling A3582-R2/final
 * delta 1): the Operator, or a caller whose OWN project independently
 * passes {@link fleetProvisioner.verifyCoordinatorAuthority} (a genuine
 * Fleet Coordinator — the same check a `delegate-assignment.js`-
 * materialized delegate already passes, so "verified Fleet Coordinator"
 * and "explicitly assigned fleet delegate" are one check, not two) AND
 * whose derived prefix places `targetProject` inside its own fleet
 * namespace ({@link fleetProvisioner.isInFleetNamespace}).
 *
 * Deliberately NEVER reaches {@link sharedDocsAccess.canChangeProject}'s
 * own broader own-project branch (`access.projectId === projectId`) — own-
 * project identity alone must be denied here, per the frozen contract.
 * @param {object} access - From {@link sharedDocsAccess.resolveAccess}.
 * @param {{name: string}} targetProject
 * @returns {boolean}
 */
function _mayPublishWorkspace(access, targetProject) {
  if (access.kind === sharedDocsAccess.KINDS.OPERATOR) return true;
  if (access.kind !== sharedDocsAccess.KINDS.PROJECT) return false;
  try {
    const { prefix } = fleetProvisioner.verifyCoordinatorAuthority(access.projectId);
    return fleetProvisioner.isInFleetNamespace(targetProject.name, prefix);
  } catch (err) {
    if (err instanceof fleetProvisioner.FleetProvisionerError) return false;
    throw err;
  }
}

/**
 * Whether a resolved caller may READ/FOLLOW a workspace document's deep
 * link (#3582, Arc's final delta 3) — deliberately the SAME, broader grant
 * every other SSOT read already uses: the Operator, the project's own
 * bound session, or a verified Fleet Coordinator for its own namespace.
 * Reused directly, not reimplemented, so this never drifts from the
 * existing SSOT read-access contract.
 * @param {object} access
 * @param {number} projectId
 * @returns {boolean}
 */
function _maySeeWorkspace(access, projectId) {
  return sharedDocsAccess.canChangeProject(access, projectId);
}

/** The exact hash deep link one workspace document's selection resolves to (#3582). */
function _workspaceHashLink(project, docId) {
  return `#/projects/${project.id}?tab=docs&doc=${encodeURIComponent(docId)}`;
}

/**
 * The request body size bound for each of the 5 publish routes (#3582
 * PRR-Dual P1 finding 2): the route kernel's own default (`MAX_BODY_SIZE`,
 * 10 KiB) is far smaller than a valid 512 KiB document needs on the wire —
 * worst-case JSON escaping of raw content can expand it up to ~6x (every
 * byte needing a `\\u00XX` escape), generously doubled here for the
 * `baseSha256` field and JSON structure overhead. The semantic 512 KiB
 * CONTENT limit is unchanged and still enforced below, independently, on
 * the decoded `content` string -- this bound only stops the kernel from
 * refusing a VALID publish before the handler ever sees it.
 */
const WORKSPACE_PUBLISH_MAX_BODY_SIZE = projectDocsSsot.MAX_DOCUMENT_BYTES * 6 + 4096;

/**
 * @param {object} deps
 * @param {function(object, {surface: string, subject: object}): boolean} deps.controlRefused -
 *   `server.js`'s own durable HOLD/STOP gate (#1861), injected the same way `lib/routes/ssot-docs.js`
 *   already does.
 * @returns {void}
 */
function register(deps) {
  const { controlRefused } = deps;

  for (const section of projectDocsSsot.WORKSPACE_DOCUMENTS) {
    route('POST', `/api/projects/:name/workspace/${section.section}/publish`, async (req, res, params, body) => {
      // (see WORKSPACE_PUBLISH_MAX_BODY_SIZE's own docblock for why this
      // route needs a bound well above the kernel's 10 KiB default)
      const project = _requireProjectByName(res, params.name);
      if (!project) return;
      const access = sharedDocsAccess.resolveAccess(req);
      if (!_mayPublishWorkspace(access, project)) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');

      const b = body && typeof body === 'object' ? body : {};
      if (typeof b.content !== 'string') return errorResponse(res, 400, 'content must be a string', 'SSOT_PUBLISH_CONTENT_REQUIRED');
      if (typeof b.baseSha256 !== 'string' || !b.baseSha256) {
        return errorResponse(res, 400, 'baseSha256 (or the literal "absent" for a new file) is required', 'SSOT_PUBLISH_BASE_REQUIRED');
      }
      if (Buffer.byteLength(b.content, 'utf8') > projectDocsSsot.MAX_DOCUMENT_BYTES) {
        return errorResponse(res, 413, 'Document too large', 'SSOT_DOC_TOO_LARGE');
      }

      const outcome = await projectDocsSsot.publishWorkspaceDocument(project, section, b, {
        controlRefused: () => controlRefused(res, { surface: 'workspace-publish', subject: { kind: 'target', projectId: project.id } })
      });
      if (outcome.alreadyAnswered) return;
      if (outcome.status !== 200) return errorResponse(res, outcome.status, outcome.error, outcome.code, outcome.extra);
      jsonResponse(res, 200, {
        sha256: outcome.sha256,
        ssot: {
          docId: section.id,
          manifestRevision: outcome.manifestRevision,
          deepLink: _workspaceHashLink(project, section.id)
        }
      });
    }, { maxBodySize: WORKSPACE_PUBLISH_MAX_BODY_SIZE });
  }

  // GET /ssot/:project/:docId — canonical redirect to the exact SPA
  // selection, broader read authority than the publish routes (Arc's final
  // delta 3): an ordinary own-project session may follow its own link.
  route('GET', '/ssot/:project/:docId', (req, res, params) => {
    const project = _requireProjectById(res, params.project);
    if (!project) return;
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_maySeeWorkspace(access, project.id)) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');

    const workspaceDoc = projectDocsSsot.WORKSPACE_DOCUMENTS.find((d) => d.id === params.docId);
    if (!workspaceDoc) return errorResponse(res, 404, 'Not found', 'NOT_FOUND');

    // 301, matching PM's own "canonical redirect" wording and this repo's
    // one existing precedent for a stable, permanent pointer (server.js's
    // trailing-slash redirect) — the project/docId -> hash mapping never
    // changes for a given pair.
    const hash = _workspaceHashLink(project, workspaceDoc.id);
    res.writeHead(301, { Location: `/${hash}` });
    res.end();
  });
}

// Every internal helper above is exercised through the real HTTP routes in
// test/workspace-publish-routes.test.js, not called directly by any other
// module -- only register is exported, same convention lib/routes/ssot-docs.js
// already established.
module.exports = { register };
