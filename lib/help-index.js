'use strict';

/**
 * The settings and help registry's thin composition layer over the one
 * knowledge base (#3484, v6.9.0 look-ahead car `V690-W1-A`, Architect
 * pre-decision `b568ac5d` and `A690-LA R1`).
 *
 * `docs/settings-registry.json` is the single source of truth for every
 * operator-facing setting: scope, exposure, routes, live default and help
 * page. This module renders that registry into manual-shaped Markdown pages
 * and feeds them into the SAME snapshot as the product manual, through
 * `lib/v6/f1-knowledge-base.js#buildSnapshot`, under virtual paths that exist
 * only in `contentsByPath`. Everything that ranks, filters by audience,
 * budgets and packs stays in `f1`: this file never ranks, re-orders,
 * truncates or packs anything, and never merges a registry list into a search
 * result after the fact. One corpus, one ranker, one budget.
 *
 * What it adds is composition and validation:
 *
 * - {@link loadRegistry} / {@link validateRegistry} — the registry's own
 *   shape, plus the day-one parity facts the test holds it to: every live
 *   default key has an entry whose default matches the code, every exposure
 *   is classified, an `internal` entry says why, and a secret or internal
 *   entry carries metadata only, never a value.
 * - {@link renderRegistryPages} — the virtual pages, one per scope, one
 *   section per setting, so a search can cite `settings-registry-global#defaultengine`.
 * - {@link buildHelpKnowledgeBase} — the manual manifest's pages from disk
 *   plus the virtual registry pages, as one `f1` knowledge base.
 * - {@link searchHelp} / {@link helpFor} / {@link helpSection} — convenience
 *   calls into `f1`'s `search`, `contextualHelp` and `getSection` on that
 *   knowledge base, unchanged.
 * - {@link findUiSettingControls} — the `data-tc-setting` controls under
 *   `public/`, for the parity test's loud failure on a control with no entry.
 * - {@link findDashboardWrites} — every line under `public/` that assigns or
 *   sends a setting's key, so an entry declared `api` ("no dashboard control
 *   today") is held to that claim by the code rather than by the author
 *   (the Integrator's finding on PR #3865: two `api` entries had Settings
 *   controls, and nothing noticed because the only binding was the
 *   `data-tc-setting` attribute no control carried yet).
 *
 * @module lib/help-index
 */

const fs = require('node:fs');
const path = require('node:path');
const productManual = require('./product-manual');
const f1 = require('./v6/f1-knowledge-base');

/** The registry schema id. */
const REGISTRY_SCHEMA = 'tc.settings-registry/v1';

/** The two scopes a setting lives in. */
const SCOPES = Object.freeze(['global', 'project']);

/** How a setting reaches the operator. */
const EXPOSURES = Object.freeze(['ui', 'api', 'internal']);

/**
 * What changing a setting can cost (#3484): `safe` is reversible from the
 * same control; `sensitive` changes who can reach TangleClaw or its machine,
 * what runs or is spent on the operator's behalf, or a credential;
 * `destructive` can lose data or end work that cannot be resumed. The
 * registry's `riskLevels` header carries the same three sentences.
 */
const RISK_LEVELS = Object.freeze(['safe', 'sensitive', 'destructive']);

/** The registry's path, repo-relative. */
const REGISTRY_PATH = 'docs/settings-registry.json';

/** The manual manifest's path, repo-relative. */
const MANIFEST_PATH = 'docs/manual-manifest.json';

/** `METHOD /path`, as `lib/v6/f2-code-doc-parity.js#extractRoutes` prints a route. */
const ROUTE_RE = /^(GET|POST|PUT|PATCH|DELETE) \/[^\s]*$/;

/** The virtual pages the registry renders to, by scope. Paths exist only inside a snapshot. */
const VIRTUAL_PAGES = Object.freeze({
  global: Object.freeze({ id: 'settings-registry-global', path: 'docs/help/_registry-global.md', title: 'Settings registry: global settings' }),
  project: Object.freeze({ id: 'settings-registry-project', path: 'docs/help/_registry-project.md', title: 'Settings registry: project settings' })
});

/** Thrown for a registry that fails its own shape. */
class HelpIndexError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = 'HelpIndexError';
  }
}

/**
 * Read and shape-check the registry.
 * @param {string} [file] - Absolute path; defaults to the repo's own registry
 * @returns {object} The registry document
 * @throws {HelpIndexError} When the file cannot be read or fails its shape
 */
function loadRegistry(file) {
  const target = file || path.join(__dirname, '..', REGISTRY_PATH);
  let raw;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (err) {
    throw new HelpIndexError(`cannot read ${target}: ${err.message}`);
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    throw new HelpIndexError(`${target} is not JSON: ${err.message}`);
  }
  const shape = validateRegistry(doc);
  if (shape.problems.length > 0) throw new HelpIndexError(`${target}: ${shape.problems[0]}`);
  return doc;
}

/**
 * Whether two defaults are the same value, structurally.
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
function _sameDefault(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Validate a registry's shape and, when live defaults are given, its parity
 * with the code. Returns every problem found rather than the first, so a
 * failing gate names all of its drift at once.
 * @param {*} doc - The registry document
 * @param {{globalDefaults?: object, projectDefaults?: object}} [live] - The code's own defaults
 * @returns {{problems: string[], entries: object[]}}
 */
function validateRegistry(doc, live = {}) {
  const problems = [];
  const bad = (msg) => { problems.push(msg); };
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { problems: ['registry must be an object'], entries: [] };
  if (doc.schema !== REGISTRY_SCHEMA) bad(`registry.schema must be ${REGISTRY_SCHEMA}`);
  if (!Array.isArray(doc.entries)) return { problems: [...problems, 'registry.entries must be an array'], entries: [] };
  const seen = new Set();
  doc.entries.forEach((e, i) => {
    const where = `entries[${i}]${e && e.key ? ` (${e.scope}.${e.key})` : ''}`;
    if (!e || typeof e !== 'object') { bad(`${where} must be an object`); return; }
    if (typeof e.key !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(e.key)) bad(`${where}.key must be an identifier`);
    if (!SCOPES.includes(e.scope)) bad(`${where}.scope must be one of ${SCOPES.join(', ')}`);
    const id = `${e.scope}.${e.key}`;
    if (seen.has(id)) bad(`${where} duplicates ${id}`);
    seen.add(id);
    if (typeof e.title !== 'string' || !e.title.trim()) bad(`${where}.title must be a non-empty string`);
    if (typeof e.summary !== 'string' || !e.summary.trim()) bad(`${where}.summary must be a non-empty string`);
    if (typeof e.type !== 'string' || !e.type) bad(`${where}.type must be a non-empty string`);
    if (!EXPOSURES.includes(e.exposure)) bad(`${where}.exposure must be one of ${EXPOSURES.join(', ')}`);
    if (!RISK_LEVELS.includes(e.riskLevel)) bad(`${where}.riskLevel must be one of ${RISK_LEVELS.join(', ')}`);
    if (typeof e.secret !== 'boolean') bad(`${where}.secret must be a boolean`);
    if (!Array.isArray(e.routes) || e.routes.length === 0 || !e.routes.every((r) => typeof r === 'string' && ROUTE_RE.test(r))) {
      bad(`${where}.routes must be a non-empty array of "METHOD /path" strings`);
    }
    if (typeof e.help !== 'string' || !/^[a-z0-9-]+#[a-z0-9-]+$/.test(e.help)) bad(`${where}.help must be a pageId#anchor citation`);
    if (e.exposure === 'internal' && (typeof e.internalReason !== 'string' || !e.internalReason.trim())) {
      bad(`${where} is internal and must say why in internalReason`);
    }
    if (e.exposure === 'ui' && (typeof e.uiSurface !== 'string' || !e.uiSurface)) bad(`${where} is ui and must name its uiSurface`);
    const carriesValue = Object.prototype.hasOwnProperty.call(e, 'default') || Object.prototype.hasOwnProperty.call(e, 'value');
    if ((e.secret || e.exposure === 'internal') && carriesValue) {
      bad(`${where} is ${e.secret ? 'secret' : 'internal'} and must carry metadata only, never a default or value`);
    }
    if (!e.secret && e.exposure !== 'internal' && !Object.prototype.hasOwnProperty.call(e, 'default')) {
      bad(`${where} must carry its live default`);
    }
  });
  for (const scope of SCOPES) {
    const defaults = scope === 'global' ? live.globalDefaults : live.projectDefaults;
    if (!defaults || typeof defaults !== 'object') continue;
    const entries = doc.entries.filter((e) => e && e.scope === scope);
    for (const key of Object.keys(defaults)) {
      const entry = entries.find((e) => e.key === key);
      if (!entry) { bad(`${scope}.${key} has a live default but no registry entry`); continue; }
      if (Object.prototype.hasOwnProperty.call(entry, 'default') && !_sameDefault(entry.default, defaults[key])) {
        bad(`${scope}.${key}: registry default ${JSON.stringify(entry.default)} differs from the live default ${JSON.stringify(defaults[key])}`);
      }
    }
    for (const entry of entries) {
      if (!Object.prototype.hasOwnProperty.call(defaults, entry.key)) bad(`${scope}.${entry.key} is in the registry but the code has no such default`);
    }
  }
  return { problems, entries: doc.entries };
}

/**
 * Inline-code a value for a Markdown table cell, bounded so a long default
 * (a rules tree) does not swamp the page. Never called for a secret or
 * internal entry: those carry no value to show.
 * @param {*} value
 * @returns {string}
 */
function _showDefault(value) {
  const text = JSON.stringify(value);
  const shown = text.length > 160 ? `${text.slice(0, 157)}...` : text;
  return `\`${shown.replace(/`/g, '`')}\``;
}

/**
 * Render one scope's entries as a manual-shaped page: an H1, a short lead,
 * then one H2 per setting so each becomes its own addressable section.
 * @param {string} scope - `global` or `project`
 * @param {object[]} entries - That scope's entries, in registry order
 * @returns {string} Markdown
 */
function _renderScopePage(scope, entries) {
  const page = VIRTUAL_PAGES[scope];
  const lines = [
    `# ${page.title}`,
    '',
    scope === 'global'
      ? 'Every global setting TangleClaw reads from its `config.json`, with its live default, how it is set, and where to read more. Change a global setting from Settings or with `PATCH /api/config`.'
      : 'Every per-project setting TangleClaw reads from the project\'s `.tangleclaw/project.json`, with its live default, how it is set, and where to read more. Change a project setting from Project Settings or with `PATCH /api/projects/:name`.',
    ''
  ];
  for (const e of entries) {
    lines.push(`## ${e.title} (\`${e.key}\`)`, '');
    lines.push(e.summary, '');
    lines.push(`- Key: \`${e.key}\` (${scope} setting, type ${e.type})`);
    lines.push(`- Exposure: ${e.exposure}${e.uiSurface ? ` (control in \`${e.uiSurface}\`)` : ''}${e.exposure === 'internal' ? ` — ${e.internalReason}` : ''}`);
    lines.push(`- Risk: ${e.riskLevel}`);
    if (e.secret) lines.push('- Secret: the value is never shown, returned or logged');
    else if (e.exposure !== 'internal') lines.push(`- Default: ${_showDefault(e.default)}`);
    lines.push(`- Routes: ${e.routes.map((r) => `\`${r}\``).join(', ')}`);
    if (e.restart) lines.push('- Takes effect after a restart');
    lines.push(`- Read more: ${e.help}`, '');
  }
  return lines.join('\n');
}

/**
 * Render the registry into the two virtual pages, as manifest page entries
 * plus their Markdown, ready for `buildSnapshot`. The section list is derived
 * from the rendered headings with the manual's own extractor, so the manifest
 * entry is in parity with its page by construction.
 * @param {object} registry - A validated registry
 * @returns {{pages: object[], contentsByPath: Record<string, string>}}
 */
function renderRegistryPages(registry) {
  const pages = [];
  const contentsByPath = {};
  for (const scope of SCOPES) {
    const entries = registry.entries.filter((e) => e.scope === scope);
    const markdown = _renderScopePage(scope, entries);
    const page = VIRTUAL_PAGES[scope];
    contentsByPath[page.path] = markdown;
    pages.push({
      id: page.id,
      path: page.path,
      title: page.title,
      audience: ['human', 'nhe'],
      surfaces: scope === 'global' ? ['lib/routes/config.js', 'lib/store.js'] : ['lib/project-config.js', 'lib/routes/projects.js'],
      sectionDepth: 2,
      sections: productManual.extractHeadings(markdown).filter((h) => h.level <= 2).map((h) => ({ anchor: h.anchor, heading: h.text }))
    });
  }
  return { pages, contentsByPath };
}

/**
 * Compose the manual manifest's pages with the virtual registry pages into
 * one manifest and one `contentsByPath`, then build the single snapshot.
 * @param {object} manifest - A validated `tc.manual-manifest/v1` document
 * @param {Record<string, string>} contentsByPath - The manual pages' Markdown by path
 * @param {object} registry - A validated registry
 * @param {string} version - `MAJOR.MINOR.PATCH`
 * @returns {ReturnType<typeof f1.buildSnapshot>}
 */
function buildHelpSnapshot(manifest, contentsByPath, registry, version) {
  const rendered = renderRegistryPages(registry);
  const composed = { ...manifest, pages: [...manifest.pages, ...rendered.pages] };
  return f1.buildSnapshot(composed, { ...contentsByPath, ...rendered.contentsByPath }, version);
}

/**
 * The repo's manual plus its registry, read from disk, as one `f1` knowledge
 * base for `version`.
 * @param {{root?: string, version: string, manifestPath?: string, registryPath?: string}} options
 * @returns {{kb: {snapshots: object[]}, snapshot: object, manifest: object, registry: object}}
 */
function buildHelpKnowledgeBase(options) {
  const root = options.root || path.join(__dirname, '..');
  const manifest = productManual.readManualManifest(options.manifestPath || path.join(root, MANIFEST_PATH));
  const registry = loadRegistry(options.registryPath || path.join(root, REGISTRY_PATH));
  const contentsByPath = {};
  for (const page of manifest.pages) contentsByPath[page.path] = fs.readFileSync(path.join(root, page.path), 'utf8');
  const snapshot = buildHelpSnapshot(manifest, contentsByPath, registry, options.version);
  return { kb: f1.createKnowledgeBase([snapshot]), snapshot, manifest, registry };
}

/**
 * Search the help knowledge base. Exactly `f1.search`: same ranking, same
 * budget, same bytes.
 * @param {{snapshots: object[]}} kb
 * @param {string} query
 * @param {{audience: 'human'|'nhe', budgetTokens: number, version?: string}} ctx
 * @returns {ReturnType<typeof f1.search>}
 */
function searchHelp(kb, query, ctx) {
  return f1.search(kb, query, ctx);
}

/**
 * Contextual help for a surface. Exactly `f1.contextualHelp`.
 * @param {{snapshots: object[]}} kb
 * @param {string} surface
 * @param {{audience: 'human'|'nhe', budgetTokens: number, version?: string}} ctx
 * @returns {ReturnType<typeof f1.contextualHelp>}
 */
function helpFor(kb, surface, ctx) {
  return f1.contextualHelp(kb, surface, ctx);
}

/**
 * One cited section. Exactly `f1.getSection`.
 * @param {{snapshots: object[]}} kb
 * @param {string} citation
 * @param {{audience: 'human'|'nhe', version?: string}} ctx
 * @returns {ReturnType<typeof f1.getSection>}
 */
function helpSection(kb, citation, ctx) {
  return f1.getSection(kb, citation, ctx);
}

/**
 * The registry entry for a setting, or null.
 * @param {object} registry
 * @param {string} scope
 * @param {string} key
 * @returns {object|null}
 */
function entryFor(registry, scope, key) {
  return registry.entries.find((e) => e.scope === scope && e.key === key) || null;
}

/**
 * Every `data-tc-setting="<key>"` control under `public/`, with where it is.
 * A control's key is looked up by project scope first, then global; the
 * parity test fails loudly for any control with no entry. Finding none is a
 * valid answer today (`public/` declares no such controls yet), never a
 * failure of this function.
 * @param {string} [publicDir] - Absolute path; defaults to the repo's `public/`
 * @returns {Array<{key: string, file: string, line: number}>}
 */
function findUiSettingControls(publicDir) {
  const dir = publicDir || path.join(__dirname, '..', 'public');
  const out = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(html|js)$/.test(entry.name)) continue;
      const text = fs.readFileSync(full, 'utf8');
      text.split('\n').forEach((line, i) => {
        for (const m of line.matchAll(/data-tc-setting=["'`]([A-Za-z][A-Za-z0-9_.]*)["'`]/g)) {
          out.push({ key: m[1], file: path.relative(path.join(dir, '..'), full), line: i + 1 });
        }
      });
    }
  };
  walk(dir);
  return out;
}

/**
 * Every line under `public/` that writes a setting's key the way a dashboard
 * control's save does: an assignment (`body.key =`, `wizard['key'] =`) or an
 * object field at the start of a line (`key: value,` in a payload literal).
 * Comment lines are skipped. Lexical, so a field in a view model matches as a
 * payload field would: the parity test names each such lookalike with the
 * reason it is not a setting write, and proves the reason still holds. The
 * contract this backs is one-directional — an `api` entry must have no
 * write here — because a control can also build its payload dynamically,
 * which no line scan can see, so a `ui` entry with no write is not a defect.
 * @param {string[]} keys - The setting keys to look for.
 * @param {string} [publicDir] - Absolute path; defaults to the repo's `public/`
 * @returns {Array<{key: string, file: string, line: number, text: string}>} Repo-relative files, 1-based lines.
 */
function findDashboardWrites(keys, publicDir) {
  const dir = publicDir || path.join(__dirname, '..', 'public');
  const out = [];
  const patterns = keys.map((key) => ({ key, re: new RegExp(`(?:^\\s*${key}\\s*:(?!:)|[.]${key}\\s*=[^=]|\\[['"]${key}['"]\\]\\s*=[^=])`) }));
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.js$/.test(entry.name)) continue;
      const lines = fs.readFileSync(full, 'utf8').split('\n');
      lines.forEach((line, i) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
        for (const { key, re } of patterns) {
          if (re.test(line)) out.push({ key, file: path.relative(path.join(dir, '..'), full), line: i + 1, text: trimmed });
        }
      });
    }
  };
  walk(dir);
  return out;
}

module.exports = {
  REGISTRY_SCHEMA,
  REGISTRY_PATH,
  MANIFEST_PATH,
  SCOPES,
  EXPOSURES,
  RISK_LEVELS,
  VIRTUAL_PAGES,
  HelpIndexError,
  loadRegistry,
  validateRegistry,
  renderRegistryPages,
  buildHelpSnapshot,
  buildHelpKnowledgeBase,
  searchHelp,
  helpFor,
  helpSection,
  entryFor,
  findUiSettingControls,
  findDashboardWrites
};
