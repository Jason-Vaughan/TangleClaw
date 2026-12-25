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
 *   is classified, an `internal` entry says why, a `file` entry names the file
 *   it is set in, a setting the code stores no default for says so
 *   (`noDefault`), and a secret or internal entry carries metadata only, never
 *   a value.
 * - {@link renderRegistryPages} — the virtual pages, one per scope, one
 *   section per setting, so a search can cite `settings-registry-global#defaultengine`.
 * - {@link buildHelpKnowledgeBase} — the manual manifest's pages from disk
 *   plus the virtual registry pages, as one `f1` knowledge base.
 * - {@link searchHelp} / {@link helpFor} / {@link helpSection} — convenience
 *   calls into `f1`'s `search`, `contextualHelp` and `getSection` on that
 *   knowledge base, unchanged.
 * - {@link findUiSettingControls} — the `data-tc-setting` controls under
 *   `public/`, for the parity test's loud failure on a control with no entry.
 * - {@link findDashboardWrites} / {@link findDashboardCalls} — every line under
 *   `public/` that assigns or sends a setting's key, or calls a route, so both
 *   exposure claims are held by the code rather than by the author: an entry
 *   that is not `ui` has no control, and a `ui` entry has one in the file it
 *   names. The only other binding is the `data-tc-setting` attribute, which no
 *   control carries yet, and without these scans settings that no page offers
 *   were listed as dashboard settings.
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

/**
 * How a setting reaches the operator. `file` is a setting no settings PATCH
 * accepts: the route answers 200 and stores nothing, so an entry that named it
 * would send a reader to a save that never happens (ruling A690-LA-R1-3).
 */
const EXPOSURES = Object.freeze(['ui', 'api', 'file', 'internal']);

/** The file each scope's settings are kept in, as a `file` entry names it. */
const CONFIG_FILES = Object.freeze({ global: 'config.json', project: '.tangleclaw/project.json' });

/** What a setting holds: one of these, with `|null` where null is a value it can hold. */
const TYPE_RE = /^(string|number|boolean|object|array)(\|null)?$/;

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
 * Whether a default is a value the entry's own `type` allows. An entry typed by
 * its null default alone ("null") told nobody what to enter.
 * @param {*} value - The entry's default
 * @param {string} type - The entry's `type`, already in {@link TYPE_RE}'s shape
 * @returns {boolean}
 */
function _matchesType(value, type) {
  const [base, nullable] = type.split('|');
  if (value === null) return nullable === 'null';
  return (Array.isArray(value) ? 'array' : typeof value) === base;
}

/**
 * The problems with a registry's `exclusions`: names that look like settings
 * and are not, each with its reason. Optional, because a registry with nothing
 * to exclude is complete.
 * @param {*} exclusions - The registry's `exclusions`
 * @param {Set<string>} entryIds - `scope.key` of every entry
 * @returns {string[]}
 */
function _exclusionProblems(exclusions, entryIds) {
  if (exclusions === undefined) return [];
  if (!Array.isArray(exclusions)) return ['registry.exclusions must be an array'];
  const problems = [];
  exclusions.forEach((x, i) => {
    const where = `exclusions[${i}]${x && x.key ? ` (${x.scope}.${x.key})` : ''}`;
    if (!x || typeof x !== 'object') { problems.push(`${where} must be an object`); return; }
    if (typeof x.key !== 'string' || !x.key) problems.push(`${where}.key must be a name`);
    if (!SCOPES.includes(x.scope)) problems.push(`${where}.scope must be one of ${SCOPES.join(', ')}`);
    if (typeof x.reason !== 'string' || !x.reason.trim()) problems.push(`${where}.reason must say why it is not a setting`);
    if (entryIds.has(`${x.scope}.${x.key}`)) problems.push(`${where} is also an entry: it is a setting or it is not`);
  });
  return problems;
}

/**
 * The problems with how an entry says it is set: the parts that differ by
 * exposure. A `file` entry may have no route at all, because a project setting
 * can be one that no route returns either.
 * @param {object} e - A registry entry
 * @param {string} where - How the problem names the entry
 * @returns {string[]}
 */
function _exposureProblems(e, where) {
  const problems = [];
  const isFile = e.exposure === 'file';
  const routesOk = Array.isArray(e.routes) && e.routes.every((r) => typeof r === 'string' && ROUTE_RE.test(r));
  if (!routesOk || (e.routes.length === 0 && !isFile)) {
    problems.push(`${where}.routes must be a non-empty array of "METHOD /path" strings`);
  } else if (isFile && e.routes.some((r) => !r.startsWith('GET '))) {
    problems.push(`${where} is set in a file, so its routes may only be GET routes that return it`);
  }
  if (isFile && e.configFile !== CONFIG_FILES[e.scope]) problems.push(`${where} is file and must name its configFile (${CONFIG_FILES[e.scope]})`);
  if (!isFile && e.configFile !== undefined) problems.push(`${where} has a configFile but is not file`);
  if (e.alsoWrittenBy !== undefined && (!Array.isArray(e.alsoWrittenBy) || e.alsoWrittenBy.length === 0
      || !e.alsoWrittenBy.every((w) => typeof w === 'string' && w.trim()))) {
    problems.push(`${where}.alsoWrittenBy must be a non-empty array of sentences`);
  }
  if (e.exposure === 'internal' && (typeof e.internalReason !== 'string' || !e.internalReason.trim())) {
    problems.push(`${where} is internal and must say why in internalReason`);
  }
  if (e.exposure === 'ui' && (typeof e.uiSurface !== 'string' || !e.uiSurface)) problems.push(`${where} is ui and must name its uiSurface`);
  return problems;
}

/**
 * The problems with what an entry says about its default. Exactly one of
 * `default` and `noDefault: true` for a setting whose value may be shown, and
 * neither a default nor a value for one whose value may not.
 * @param {object} e - A registry entry
 * @param {string} where - How the problem names the entry
 * @returns {string[]}
 */
function _defaultProblems(e, where) {
  const has = (field) => Object.prototype.hasOwnProperty.call(e, field);
  if (e.noDefault !== undefined && e.noDefault !== true) return [`${where}.noDefault must be true when it is given`];
  if (e.secret || e.exposure === 'internal') {
    return has('default') || has('value')
      ? [`${where} is ${e.secret ? 'secret' : 'internal'} and must carry metadata only, never a default or value`] : [];
  }
  if (has('default') && e.noDefault) return [`${where} says noDefault and carries a default: one or the other`];
  if (!has('default') && !e.noDefault) return [`${where} must carry its live default, or noDefault: true`];
  if (has('default') && typeof e.type === 'string' && TYPE_RE.test(e.type) && !_matchesType(e.default, e.type)) {
    return [`${where}.type is ${e.type} but its default is ${JSON.stringify(e.default)}`];
  }
  return [];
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
    if (typeof e.type !== 'string' || !TYPE_RE.test(e.type)) bad(`${where}.type must be string, number, boolean, object or array, with |null where null is a value`);
    if (!EXPOSURES.includes(e.exposure)) bad(`${where}.exposure must be one of ${EXPOSURES.join(', ')}`);
    if (!RISK_LEVELS.includes(e.riskLevel)) bad(`${where}.riskLevel must be one of ${RISK_LEVELS.join(', ')}`);
    if (typeof e.secret !== 'boolean') bad(`${where}.secret must be a boolean`);
    if (typeof e.help !== 'string' || !/^[a-z0-9-]+#[a-z0-9-]+$/.test(e.help)) bad(`${where}.help must be a pageId#anchor citation`);
    _exposureProblems(e, where).forEach(bad);
    _defaultProblems(e, where).forEach(bad);
  });
  _exclusionProblems(doc.exclusions, seen).forEach(bad);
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
      const hasLive = Object.prototype.hasOwnProperty.call(defaults, entry.key);
      if (!hasLive && !entry.noDefault) bad(`${scope}.${entry.key} is in the registry but the code has no such default`);
      if (hasLive && entry.noDefault) bad(`${scope}.${entry.key} says noDefault but the code has one: carry it`);
    }
  }
  return { problems, entries: doc.entries };
}

/**
 * Inline-code a value, bounded so a long default (a rules tree) does not swamp
 * the page. A backtick would end the code early; the value is JSON, so its JSON
 * escape says the same. Never called for a secret or internal entry: those
 * carry no value to show.
 * @param {*} value
 * @returns {string}
 */
function _showDefault(value) {
  const text = JSON.stringify(value);
  const shown = text.length > 160 ? `${text.slice(0, 157)}...` : text;
  return `\`${shown.replace(/`/g, '\\u0060')}\``;
}

/**
 * How a rendered section says a setting is changed.
 * @param {object} e - A validated registry entry
 * @returns {string}
 */
function _showExposure(e) {
  if (e.exposure === 'ui') return `ui (control in \`${e.uiSurface}\`)`;
  if (e.exposure === 'file') return `file — set it by hand in \`${e.configFile}\`; no settings PATCH accepts it`;
  if (e.exposure === 'internal') return `internal — ${e.internalReason}`;
  return e.exposure;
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
      ? 'Every global setting TangleClaw reads from its `config.json`, with its live default, how it is set, and where to read more. Each one says how it is changed: from the dashboard, with a route it names, or by hand in the file.'
      : 'Every per-project setting TangleClaw reads from the project\'s `.tangleclaw/project.json`, with its live default, how it is set, and where to read more. Each one says how it is changed: from the dashboard, with a route it names, or by hand in the file.',
    ''
  ];
  for (const e of entries) {
    lines.push(`## ${e.title} (\`${e.key}\`)`, '');
    lines.push(e.summary, '');
    lines.push(`- Key: \`${e.key}\` (${scope} setting, type ${e.type})`);
    lines.push(`- Exposure: ${_showExposure(e)}`);
    if (e.alsoWrittenBy) lines.push(`- Also written by: ${e.alsoWrittenBy.join('; ')}`);
    lines.push(`- Risk: ${e.riskLevel}`);
    if (e.secret) lines.push('- Secret: the value is never shown, returned or logged');
    else if (e.noDefault) lines.push('- Default: none is stored; the text above says what happens while it is absent');
    else if (e.exposure !== 'internal') lines.push(`- Default: ${_showDefault(e.default)}`);
    lines.push(`- Routes: ${e.routes.length > 0 ? e.routes.map((r) => `\`${r}\``).join(', ') : 'none returns or saves it'}`);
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
 * base for `version`. A page that cannot be read is left out and listed in the
 * snapshot's `missingPages`: one bad file must not take the search over all the
 * others down with it. A manifest or registry that cannot be read still throws,
 * because without them there is nothing to serve.
 * @param {{root?: string, version: string, manifestPath?: string, registryPath?: string}} options
 * @returns {{kb: {snapshots: object[]}, snapshot: object, manifest: object, registry: object}}
 */
function buildHelpKnowledgeBase(options) {
  const root = options.root || path.join(__dirname, '..');
  const manifest = productManual.readManualManifest(options.manifestPath || path.join(root, MANIFEST_PATH));
  const registry = loadRegistry(options.registryPath || path.join(root, REGISTRY_PATH));
  const contentsByPath = {};
  for (const page of manifest.pages) {
    try {
      contentsByPath[page.path] = fs.readFileSync(path.join(root, page.path), 'utf8');
    } catch (err) {
      // Only what the file system refuses is a missing page; anything else is a fault here.
      if (typeof err.code !== 'string') throw err;
    }
  }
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
 * Every line of code in a `.js` file under `public/`, as `visit` is called with
 * it. Comment lines are skipped: a control described is not a control.
 * @param {string|undefined} publicDir - Absolute path; defaults to the repo's `public/`
 * @param {function(string, {file: string, line: number, text: string}): void} visit - The raw line, and where it is
 * @returns {void}
 */
function _eachDashboardLine(publicDir, visit) {
  const dir = publicDir || path.join(__dirname, '..', 'public');
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.js$/.test(entry.name)) continue;
      const file = path.relative(path.join(dir, '..'), full);
      fs.readFileSync(full, 'utf8').split('\n').forEach((line, i) => {
        const text = line.trim();
        if (text.startsWith('//') || text.startsWith('*') || text.startsWith('/*')) return;
        visit(line, { file, line: i + 1, text });
      });
    }
  };
  walk(dir);
}

/**
 * Every line under `public/` that writes a setting's key the way a dashboard
 * control's save does: an assignment (`body.key =`, `wizard['key'] =`), an
 * object field at the start of a line (`key: value,` or `{ key: value }`), or
 * a field of the payload a call to `apiMutate` carries on the same line.
 * Lexical, so a field in a view model matches as a payload field would: the
 * parity test names each such lookalike with the reason it is not a setting
 * write, and proves the reason still holds. It backs both claims: a setting
 * that is not `ui` has no write here, and one that is has a write in the file
 * it names, or a call there to a route of its own ({@link findDashboardCalls}).
 * @param {string[]} keys - The setting keys to look for.
 * @param {string} [publicDir] - Absolute path; defaults to the repo's `public/`
 * @returns {Array<{key: string, file: string, line: number, text: string}>} Repo-relative files, 1-based lines.
 */
function findDashboardWrites(keys, publicDir) {
  const out = [];
  const patterns = keys.map((key) => ({
    key,
    re: new RegExp(`(?:^\\s*(?:\\{\\s*)?${key}\\s*:(?!:)|[.]${key}\\s*=[^=]|\\[['"]${key}['"]\\]\\s*=[^=]|\\bapiMutate\\([^{]*\\{(?:[^{]*,)?\\s*${key}\\s*[:,}])`)
  }));
  _eachDashboardLine(publicDir, (line, where) => {
    for (const { key, re } of patterns) if (re.test(line)) out.push({ key, ...where });
  });
  return out;
}

/**
 * Every line under `public/` that names a route's path as a whole string, which
 * is how a control with a route of its own saves (the login, the Advisor).
 * @param {string[]} paths - Route paths, without a method.
 * @param {string} [publicDir] - Absolute path; defaults to the repo's `public/`
 * @returns {Array<{path: string, file: string, line: number, text: string}>} Repo-relative files, 1-based lines.
 */
function findDashboardCalls(paths, publicDir) {
  const out = [];
  _eachDashboardLine(publicDir, (line, where) => {
    for (const p of paths) if (line.includes(`'${p}'`) || line.includes(`"${p}"`)) out.push({ path: p, ...where });
  });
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
  findDashboardWrites,
  findDashboardCalls
};
