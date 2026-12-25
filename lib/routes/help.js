'use strict';

/**
 * The read-only help routes, `/api/v6/help/*` (#3485 Part A, v6.9.0
 * look-ahead car `V690-W2-A`, Architect `A690-LA-W2A R1`).
 *
 * Four GET routes over the ONE knowledge base `lib/help-index.js` composes
 * (the manual's pages plus the settings registry's virtual pages, one
 * snapshot — the same instance `/api/v6/kb/search` reads):
 *
 * - `GET /api/v6/help/search?q=&budget=&audience=&version=&topic=` — the
 *   search, in exactly `kb/search`'s shape (`f1.search`'s result), optionally
 *   narrowed to one topic after packing.
 * - `GET /api/v6/help/topics` — every topic: the help pages and the two
 *   virtual registry pages, with section counts.
 * - `GET /api/v6/help/topic/:slug` — one topic's sections, as the caller's
 *   audience may read them, plus a Markdown rendering of them.
 * - `GET /api/v6/help/setting/:key?projectId=` — a setting's registry
 *   metadata with its live value and provenance, under the disclosure rules
 *   below. `Cache-Control: no-store`.
 *
 * Who may read (ruling A690-LA-W2A-1): the signed-in operator, the Project
 * Master, and a launch-bound active project session — resolved by
 * `sharedDocsAccess.resolveAccess`; an unbound or invalid caller is refused
 * through the existing project binding refusal, never a new gate. The same
 * gate is applied by `server.js` to `/api/v6/kb/search` and
 * `/api/v6/kb/contextual-help`, so the canonical route and its alias admit
 * the same callers.
 *
 * What a setting read discloses (ruling A690-LA-W2A-2):
 * - a secret entry (`secret: true`): metadata plus `{ redacted: true, configured }`;
 * - an internal entry (`exposure: 'internal'`): metadata only — no value, no
 *   default, no `configured`; internal wins where an entry is both;
 * - any other GLOBAL entry: the live value, which is never more than
 *   `GET /api/config`'s redacted config exposes for the same key (a parity
 *   test holds the two together);
 * - a PROJECT entry: the operator and the Master may name any `?projectId`; a
 *   project caller only its own, refused 403 BEFORE any lookup so a foreign
 *   id cannot be probed for existence (`lib/project-view.js#seesWhole`).
 *
 * Thin by contract (condition 2): this module validates input, resolves the
 * caller's scope, calls `help-index` / `f1`, and shapes the answer. It ranks
 * nothing, parses nothing, and holds no registry logic.
 *
 * @module lib/routes/help
 */

const store = require('../store');
const projectConfig = require('../project-config');
const projectView = require('../project-view');
const sharedDocsAccess = require('../shared-docs-access');
const helpIndex = require('../help-index');
const f1 = require('../v6/f1-knowledge-base');
const { route, jsonResponse, errorResponse, reqUrl, parseQuery } = require('./_kernel');
const { createLogger } = require('../logger');

const log = createLogger('help-routes');

/** The response schema id of the topic listing and topic read. */
const HELP_SCHEMA = 'tc.help/v1';

/** The longest query accepted (condition 3). */
const MAX_QUERY_CHARS = 256;

/** The budget range a request is clamped into (condition 3). */
const MIN_BUDGET_TOKENS = 64;
const DEFAULT_BUDGET_TOKENS = 1024;

/** A topic slug: a page id of the manifest or a virtual registry page (condition 3). */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;

/** A registry key, in the charset the registry loader admits (a word of letters, digits and underscores). */
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The one hop of config redaction a GLOBAL value needs beyond "not secret, not internal" (see {@link _publicGlobalValue}). */
const MASTER_SECRET_FIELDS = Object.freeze(['apiToken']);

/** The module's collaborators; `register` supplies the knowledge-base accessor. */
const _deps = {
  /** @returns {{snapshots: object[]}|null} The one knowledge base, or null when it cannot be built. */
  getKnowledgeBase: () => null,
  /** @returns {object} The registry the knowledge base was built from. */
  getRegistry: () => helpIndex.loadRegistry(),
  /** @returns {object} The live global config. */
  loadConfig: () => store.config.load()
};

/**
 * Admit the operator, the Master, and a launch-bound active project session;
 * refuse everyone else through the existing project binding refusal (ruling
 * A690-LA-W2A-1). Returns the access, or null once a refusal was written.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} action - Completes a refusal sentence
 * @returns {object|null}
 */
function helpReadCaller(req, res, action) {
  const access = sharedDocsAccess.resolveAccess(req);
  const { KINDS, NEEDS } = sharedDocsAccess;
  if (access.kind === KINDS.OPERATOR || access.kind === KINDS.MASTER || access.kind === KINDS.PROJECT) return access;
  // Unbound or invalid: the project binding refusal is the existing path and
  // its wording; `own-project` is the need that yields it without an
  // operator-only message.
  const refusal = sharedDocsAccess.projectRefusalFor(access, NEEDS.OWN_PROJECT, action);
  log.warn('Help read refused', {
    method: req.method, path: reqUrl(req).pathname, code: refusal.code, kind: access.kind, reason: access.reason || null
  });
  errorResponse(res, refusal.status, refusal.message, refusal.code);
  return null;
}

/**
 * The retrieval context from the query: audience `human` unless `nhe`,
 * the budget clamped into [{@link MIN_BUDGET_TOKENS}, `f1.MAX_BUDGET_TOKENS`],
 * and an optional version.
 * @param {object} query
 * @returns {{audience: 'human'|'nhe', budgetTokens: number, version?: string}}
 */
function _context(query) {
  const q = query || {};
  const asked = Number(q.budget !== undefined ? q.budget : q.budgetTokens);
  const budget = Number.isSafeInteger(asked) ? asked : DEFAULT_BUDGET_TOKENS;
  const ctx = {
    audience: q.audience === 'nhe' ? 'nhe' : 'human',
    budgetTokens: Math.min(f1.MAX_BUDGET_TOKENS, Math.max(MIN_BUDGET_TOKENS, budget))
  };
  if (typeof q.version === 'string' && q.version && q.version !== 'latest') ctx.version = q.version;
  return ctx;
}

/**
 * The knowledge base, or a written 503.
 * @param {http.ServerResponse} res
 * @returns {{snapshots: object[]}|null}
 */
function _kb(res) {
  const kb = _deps.getKnowledgeBase();
  if (!kb) errorResponse(res, 503, 'The knowledge base could not be built from docs/manual-manifest.json and docs/settings-registry.json', 'KB_UNAVAILABLE');
  return kb;
}

/**
 * Write an `f1` result: 200 when ok, else the module's own code as a 4xx.
 * @param {http.ServerResponse} res
 * @param {object} result
 * @returns {void}
 */
function _respondKb(res, result) {
  if (result.ok) return jsonResponse(res, 200, result);
  const status = result.code === 'VERSION_NOT_COVERED' || result.code === 'SECTION_NOT_FOUND' ? 404 : 400;
  errorResponse(res, status, `help request refused: ${result.code}`, result.code, { reason: result.reason });
}

/**
 * The topic a slug names in a snapshot, or null.
 * @param {object} snapshot
 * @param {string} slug
 * @returns {object|null}
 */
function _pageOf(snapshot, slug) {
  return snapshot.pages.find((p) => p.id === slug) || null;
}

/**
 * Whether a page is one of the registry's virtual pages.
 * @param {string} pageId
 * @returns {boolean}
 */
function _isVirtual(pageId) {
  return Object.values(helpIndex.VIRTUAL_PAGES).some((v) => v.id === pageId);
}

/**
 * The public form of a GLOBAL setting's live value: the config field as
 * `GET /api/config` would hand it out. The only field needing a hop beyond
 * "the entry is neither secret nor internal" is `master`, whose object holds
 * the Master's own bearer token; it is replaced by `apiTokenConfigured`,
 * exactly as the config route's redaction does. The parity test holds this
 * function to that route's output for every global entry.
 * @param {object} config - The live global config
 * @param {string} key
 * @returns {*}
 */
function _publicGlobalValue(config, key) {
  const value = config[key];
  if (key === 'master' && value && typeof value === 'object') {
    const copy = { ...value };
    for (const field of MASTER_SECRET_FIELDS) {
      copy[`${field}Configured`] = Boolean(copy[field]);
      delete copy[field];
    }
    return copy;
  }
  return value;
}

/**
 * Whether the stored value is the registry default, structurally.
 * @param {*} value
 * @param {*} defaultValue
 * @returns {boolean}
 */
function _isDefault(value, defaultValue) {
  return JSON.stringify(value) === JSON.stringify(defaultValue);
}

/**
 * The settings read route of each scope. Only what one of these returns is
 * shown live: they are the two the parity tests hold this route's values to.
 */
const READ_ROUTES = Object.freeze({ global: 'GET /api/config', project: 'GET /api/projects/:name' });

/**
 * A project's settings as stored. Its engine and tags are kept in
 * TangleClaw's own record of the project and not in `project.json`, where a
 * read finds their defaults whatever the project really uses.
 * @param {object} project - The stored project row
 * @returns {object}
 */
function _projectSettings(project) {
  return { ...projectConfig.load(project.path), engine: project.engineId, tags: project.tags };
}

/**
 * Where a shown value comes from. A setting the code stores no default for is
 * `unset` while it is absent: saying `default` would name a value that is
 * nowhere to be found.
 * @param {object} entry - A registry entry
 * @param {*} stored - The stored value, undefined when there is none
 * @param {'global'|'project'} scope
 * @returns {'default'|'unset'|'configured'|'override'}
 */
function _provenance(entry, stored, scope) {
  if (entry.noDefault && stored === undefined) return 'unset';
  if (!entry.noDefault && _isDefault(stored, entry.default)) return 'default';
  return scope === 'global' ? 'configured' : 'override';
}

/**
 * One entry's answer under rulings A690-LA-W2A-2 and A690-LA-R1-3, for the
 * scope's live config. Internal wins over secret, and an entry the scope's read
 * route does not return is metadata only: help never shows more than that route.
 * @param {object} entry - A registry entry
 * @param {{config: object, scope: 'global'|'project', projectId?: number, projectName?: string}} live
 * @returns {object}
 */
function _inspect(entry, live) {
  const out = {
    key: entry.key, scope: entry.scope, title: entry.title, summary: entry.summary, type: entry.type,
    exposure: entry.exposure, riskLevel: entry.riskLevel, secret: entry.secret === true, routes: [...entry.routes], help: entry.help
  };
  if (entry.uiSurface) out.uiSurface = entry.uiSurface;
  if (entry.configFile) out.configFile = entry.configFile;
  if (entry.alsoWrittenBy) out.alsoWrittenBy = [...entry.alsoWrittenBy];
  if (entry.restart) out.restart = true;
  if (entry.noDefault) out.noDefault = true;
  if (live.scope === 'project') { out.projectId = live.projectId; out.projectName = live.projectName; }
  if (entry.exposure === 'internal') {
    out.internalReason = entry.internalReason;
    out.disclosure = 'metadata-only';
    return out;
  }
  if (entry.secret === true) {
    out.redacted = true;
    out.configured = Boolean(live.config[entry.key]);
    out.disclosure = 'redacted';
    return out;
  }
  if (!entry.routes.includes(READ_ROUTES[live.scope])) {
    out.disclosure = 'metadata-only';
    return out;
  }
  if (!entry.noDefault) out.default = entry.default;
  const value = live.scope === 'global' ? _publicGlobalValue(live.config, entry.key) : live.config[entry.key];
  out.value = value === undefined ? null : value;
  out.provenance = _provenance(entry, live.config[entry.key], live.scope);
  out.disclosure = 'value';
  return out;
}

/**
 * Register the four routes. `deps.getKnowledgeBase` is the server's one
 * knowledge-base accessor, so these routes and `kb/*` read the same instance.
 * @param {{getKnowledgeBase: function(): ({snapshots: object[]}|null)}} deps
 * @returns {void}
 */
function register(deps) {
  if (!deps || typeof deps.getKnowledgeBase !== 'function') throw new TypeError('help routes need deps.getKnowledgeBase');
  _deps.getKnowledgeBase = deps.getKnowledgeBase;

  // GET /api/v6/help/search — the knowledge-base search, in kb/search's shape.
  route('GET', '/api/v6/help/search', (req, res) => {
    if (!helpReadCaller(req, res, 'search the help')) return;
    const query = parseQuery(reqUrl(req).search) || {};
    const q = typeof query.q === 'string' ? query.q : '';
    if (q.length > MAX_QUERY_CHARS) return errorResponse(res, 400, `q must be at most ${MAX_QUERY_CHARS} characters`, 'QUERY_TOO_LONG');
    if (query.topic !== undefined && !SLUG_RE.test(String(query.topic))) return errorResponse(res, 400, 'topic must be a slug', 'TOPIC_INVALID');
    const kb = _kb(res);
    if (!kb) return;
    const result = helpIndex.searchHelp(kb, q, _context(query));
    if (!result.ok) return _respondKb(res, result);
    if (query.topic === undefined) return jsonResponse(res, 200, result);
    // Narrowing after packing is shaping, not ranking: the budget was applied
    // to the whole ranked list, and `topic` keeps the results of one page.
    jsonResponse(res, 200, { ...result, topic: String(query.topic), results: result.results.filter((r) => r.pageId === query.topic) });
  });

  // GET /api/v6/help/topics — every topic, with its section count.
  route('GET', '/api/v6/help/topics', (req, res) => {
    const access = helpReadCaller(req, res, 'list the help topics');
    if (!access) return;
    const query = parseQuery(reqUrl(req).search) || {};
    const ctx = _context(query);
    const kb = _kb(res);
    if (!kb) return;
    const resolved = f1.resolveSnapshot(kb, ctx.version);
    if (!resolved.ok) return _respondKb(res, resolved);
    const { snapshot } = resolved;
    const topics = snapshot.pages
      .filter((p) => p.audience.includes(ctx.audience))
      .map((p) => {
        const sections = snapshot.sections.filter((s) => s.pageId === p.id);
        const lead = sections.find((s) => s.text.trim().length > 0);
        return {
          slug: p.id,
          title: p.title,
          path: p.path,
          virtual: _isVirtual(p.id),
          sectionCount: sections.length,
          summary: lead ? lead.text.trim().split(/\n\n/)[0].slice(0, 200) : ''
        };
      });
    jsonResponse(res, 200, { schema: HELP_SCHEMA, version: snapshot.version, usedFallback: resolved.usedFallback, audience: ctx.audience, topics });
  });

  // GET /api/v6/help/topic/:slug — one topic's sections and a Markdown rendering.
  route('GET', '/api/v6/help/topic/:slug', (req, res, params) => {
    const access = helpReadCaller(req, res, 'read a help topic');
    if (!access) return;
    if (!SLUG_RE.test(String(params.slug))) return errorResponse(res, 400, 'slug must match ^[a-z0-9][a-z0-9-]{0,99}$', 'SLUG_INVALID');
    const query = parseQuery(reqUrl(req).search) || {};
    const ctx = _context(query);
    const kb = _kb(res);
    if (!kb) return;
    const resolved = f1.resolveSnapshot(kb, ctx.version);
    if (!resolved.ok) return _respondKb(res, resolved);
    const { snapshot } = resolved;
    const page = _pageOf(snapshot, params.slug);
    // Not-found and not-permitted answer alike, as f1.getSection does.
    if (!page || !page.audience.includes(ctx.audience)) return errorResponse(res, 404, `no help topic "${params.slug}"`, 'TOPIC_NOT_FOUND');
    const sections = snapshot.sections
      .filter((s) => s.pageId === page.id)
      .map((s) => ({ citation: s.citation, anchor: s.anchor, heading: s.heading, text: s.text }));
    const markdown = [`# ${page.title}`, ...sections.filter((s) => s.anchor !== page.id || s.text).map((s) => `## ${s.heading}\n\n${s.text}`)].join('\n\n');
    jsonResponse(res, 200, {
      schema: HELP_SCHEMA, version: snapshot.version, usedFallback: resolved.usedFallback, audience: ctx.audience,
      slug: page.id, title: page.title, path: page.path, virtual: _isVirtual(page.id), sections, markdown
    });
  });

  // GET /api/v6/help/setting/:key — registry metadata with live value and provenance.
  route('GET', '/api/v6/help/setting/:key', (req, res, params) => {
    const access = helpReadCaller(req, res, 'inspect a setting');
    if (!access) return;
    res.setHeader('Cache-Control', 'no-store');
    if (!KEY_RE.test(String(params.key))) return errorResponse(res, 400, 'key must be a setting name', 'KEY_INVALID');
    const query = parseQuery(reqUrl(req).search) || {};
    let projectId = null;
    if (query.projectId !== undefined) {
      const n = Number(query.projectId);
      if (!Number.isSafeInteger(n) || n <= 0) return errorResponse(res, 400, 'projectId must be a positive integer', 'PROJECT_ID_INVALID');
      // Scope BEFORE lookup (ruling A690-LA-W2A-2d): a project caller naming
      // another project is refused without the project being looked up.
      if (!projectView.seesWhole(access, { id: n })) {
        return errorResponse(res, 403, 'A session may inspect only its own project\'s settings.', 'PROJECT_SCOPE_FORBIDDEN');
      }
      projectId = n;
    }
    let registry;
    try {
      registry = _deps.getRegistry();
    } catch (err) {
      return errorResponse(res, 503, 'The settings registry could not be read', 'REGISTRY_UNAVAILABLE', { reason: err.message });
    }
    const entries = registry.entries.filter((e) => e.key === params.key);
    if (entries.length === 0) return errorResponse(res, 404, `no setting "${params.key}" in the registry`, 'SETTING_NOT_FOUND');
    const answers = [];
    const globalEntry = entries.find((e) => e.scope === 'global');
    const projectEntry = entries.find((e) => e.scope === 'project');
    if (globalEntry) answers.push(_inspect(globalEntry, { config: _deps.loadConfig(), scope: 'global' }));
    if (projectEntry) {
      if (projectId === null) {
        // No project named: the metadata and default, no live value.
        const meta = _inspect(projectEntry, { config: {}, scope: 'project' });
        delete meta.value; delete meta.provenance; delete meta.configured; delete meta.projectId; delete meta.projectName;
        if (meta.disclosure === 'value') meta.disclosure = meta.noDefault ? 'metadata-only' : 'metadata-and-default';
        answers.push(meta);
      } else {
        const project = store.projects.get(projectId);
        if (!project) return errorResponse(res, 404, `no project ${projectId}`, 'PROJECT_NOT_FOUND');
        answers.push(_inspect(projectEntry, { config: _projectSettings(project), scope: 'project', projectId: project.id, projectName: project.name }));
      }
    }
    jsonResponse(res, 200, { schema: HELP_SCHEMA, key: params.key, projectId, entries: answers });
  });
}

module.exports = {
  HELP_SCHEMA,
  MIN_BUDGET_TOKENS,
  DEFAULT_BUDGET_TOKENS,
  helpReadCaller,
  register
};
