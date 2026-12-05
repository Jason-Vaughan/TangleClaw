'use strict';

/**
 * v6 (#3275, V6-035 / V6-036 / V6-037, Car V665-W1-C; #3580, Car 3: effective-
 * manifest resolution, path containment, provisioning wiring, and the
 * managed-registry contract): the canonical project/fleet documentation
 * manifest schema, its provisioning for a new workspace, path-containment for
 * reading/writing the documents it names, and the Functional Project
 * Charter's structured schema.
 *
 * Three intake references land in this one module because they are one
 * data model, not three: V6-035 is the manifest a workspace's documents
 * live under, V6-037 is one of those documents (the Charter) with its own
 * richer internal structure, and V6-036 (the in-pane SSOT reader/index
 * view) is the UI that reads both — `public/v6-ssot-charter-view.js`'s
 * markup functions, kept in a separate file because this one has no
 * business touching the DOM.
 *
 * #3580 wires {@link provisionDocsManifest}'s successor
 * ({@link provisionProjectDocsIfAbsent}) into `lib/projects.js`'s
 * `createProject`/`attachProject` (never `lib/fleet-provisioner.js`, which
 * provisions SIBLING PROJECTS by calling `attachProject` itself -- the attach
 * hook already covers every fleet member transitively, with zero change to
 * that file) and adds `lib/routes/ssot-docs.js`'s own containment/resolution
 * primitives here, since they are part of this same data model, not the
 * route's own concern.
 *
 * @module lib/project-docs-ssot
 */

const fs = require('node:fs');
const path = require('node:path');

/** Error for manifest/charter input that does not match this module's contract. */
class ProjectDocsSsotError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Refuse unless `cond` holds.
 * @param {boolean} cond
 * @param {string} code
 * @param {string} message
 * @returns {void}
 * @throws {ProjectDocsSsotError}
 */
function need(cond, code, message) {
  if (!cond) throw new ProjectDocsSsotError(code, message);
}

/** The manifest schema version this module reads and writes. */
const MANIFEST_SCHEMA_VERSION = 1;

/** The document kinds a manifest entry may declare. */
const DOC_KINDS = Object.freeze(['markdown', 'charter', 'directory', 'html']);

/**
 * The canonical default documents every new project/fleet gets (#3275
 * V6-035's own list: Roadmap, Master Document Registry/Index, Functional
 * Project Charter, Artifacts, Sprint Reports). `required: true` entries
 * cannot be removed by a workspace customization — see {@link
 * provisionDocsManifest}.
 * @type {ReadonlyArray<{id: string, title: string, path: string, kind: string, required: boolean}>}
 */
const DEFAULT_DOCUMENTS = Object.freeze([
  Object.freeze({ id: 'roadmap', title: 'Roadmap', path: 'ROADMAP.md', kind: 'markdown', required: true }),
  Object.freeze({ id: 'registry', title: 'Master Document Registry', path: 'PROJECT_DOCUMENTS.md', kind: 'markdown', required: true }),
  Object.freeze({ id: 'charter', title: 'Project Charter', path: 'CHARTER.md', kind: 'charter', required: true }),
  Object.freeze({ id: 'artifacts', title: 'Artifacts', path: 'docs/artifacts', kind: 'directory', required: false }),
  Object.freeze({ id: 'sprint-reports', title: 'Sprint Reports', path: 'sprint-reports', kind: 'directory', required: false })
]);

/**
 * The canonical default manifest, before any workspace customization.
 * @returns {{version: number, documents: object[]}}
 */
function defaultDocsManifest() {
  return { version: MANIFEST_SCHEMA_VERSION, documents: DEFAULT_DOCUMENTS.map((doc) => ({ ...doc })) };
}

/**
 * Validate a manifest's shape (`PROJECT_DOCUMENTS.md` / `.tangleclaw/
 * docs-manifest.json`'s parsed form) — repository-relative paths, a
 * recognized `kind`, and no duplicate `id`.
 * @param {object} manifest
 * @returns {true}
 * @throws {ProjectDocsSsotError} `MANIFEST_REQUIRED`, `MANIFEST_VERSION_INVALID`,
 *   `MANIFEST_DOCUMENTS_REQUIRED`, `DOCUMENT_ID_REQUIRED`, `DOCUMENT_ID_DUPLICATE`,
 *   `DOCUMENT_TITLE_REQUIRED`, `DOCUMENT_PATH_REQUIRED`, `DOCUMENT_PATH_INVALID`,
 *   `DOCUMENT_KIND_INVALID`.
 */
function validateDocsManifest(manifest) {
  need(manifest && typeof manifest === 'object', 'MANIFEST_REQUIRED', 'manifest must be an object');
  need(Number.isInteger(manifest.version) && manifest.version >= 1, 'MANIFEST_VERSION_INVALID', 'manifest.version must be a positive integer');
  need(Array.isArray(manifest.documents) && manifest.documents.length > 0, 'MANIFEST_DOCUMENTS_REQUIRED', 'manifest.documents must be a non-empty array');
  const seenIds = new Set();
  for (const doc of manifest.documents) {
    need(doc && typeof doc.id === 'string' && doc.id.length > 0, 'DOCUMENT_ID_REQUIRED', 'each document needs a non-empty id');
    need(!seenIds.has(doc.id), 'DOCUMENT_ID_DUPLICATE', `duplicate document id ${doc.id}`);
    seenIds.add(doc.id);
    need(typeof doc.title === 'string' && doc.title.length > 0, 'DOCUMENT_TITLE_REQUIRED', `${doc.id} needs a non-empty title`);
    need(typeof doc.path === 'string' && doc.path.length > 0, 'DOCUMENT_PATH_REQUIRED', `${doc.id} needs a non-empty path`);
    need(!doc.path.startsWith('/') && !doc.path.includes('..'), 'DOCUMENT_PATH_INVALID', `${doc.id}'s path must be repository-relative: ${doc.path}`);
    need(DOC_KINDS.includes(doc.kind), 'DOCUMENT_KIND_INVALID', `${doc.id}.kind must be one of ${DOC_KINDS.join(', ')}`);
  }
  return true;
}

/**
 * Provision a new project/fleet's documentation manifest: the canonical
 * default, with a workspace's own customizations applied on top (#3275
 * AC1's "customizable per workspace"). A `required` default document can
 * be renamed but never removed; an added document is appended after the
 * defaults, in the order given.
 * @param {{addDocuments?: object[], removeDocumentIds?: string[], renameTitles?: Object<string,string>}} [overrides]
 * @returns {{version: number, documents: object[]}} A manifest {@link validateDocsManifest} accepts.
 * @throws {ProjectDocsSsotError} `DOCUMENT_REQUIRED_CANNOT_REMOVE`, plus any {@link validateDocsManifest} refusal
 *   on the result (a malformed `addDocuments` entry surfaces that way).
 */
function provisionDocsManifest(overrides = {}) {
  const base = defaultDocsManifest();
  let documents = base.documents;

  if (Array.isArray(overrides.removeDocumentIds) && overrides.removeDocumentIds.length) {
    const required = new Set(documents.filter((doc) => doc.required).map((doc) => doc.id));
    for (const id of overrides.removeDocumentIds) {
      need(!required.has(id), 'DOCUMENT_REQUIRED_CANNOT_REMOVE', `${id} is a required default document and cannot be removed`);
    }
    documents = documents.filter((doc) => !overrides.removeDocumentIds.includes(doc.id));
  }

  if (overrides.renameTitles && typeof overrides.renameTitles === 'object') {
    documents = documents.map((doc) => (
      Object.prototype.hasOwnProperty.call(overrides.renameTitles, doc.id)
        ? { ...doc, title: String(overrides.renameTitles[doc.id]) }
        : doc
    ));
  }

  if (Array.isArray(overrides.addDocuments) && overrides.addDocuments.length) {
    documents = documents.concat(overrides.addDocuments.map((doc) => ({ required: false, ...doc })));
  }

  const manifest = { version: MANIFEST_SCHEMA_VERSION, documents };
  validateDocsManifest(manifest);
  return manifest;
}

/**
 * The Functional Project Charter's structured sections (#3275, V6-037),
 * in display order.
 * @type {ReadonlyArray<string>}
 */
const CHARTER_SECTIONS = Object.freeze(['purpose', 'stakeholders', 'resources', 'scope', 'objectives', 'responsibilities', 'instructions']);

/** Each {@link CHARTER_SECTIONS} key's Markdown heading text. */
const CHARTER_SECTION_TITLES = Object.freeze({
  purpose: 'Purpose',
  stakeholders: 'Stakeholders',
  resources: 'Resources',
  scope: 'Scope',
  objectives: 'Objectives',
  responsibilities: 'Responsibilities',
  instructions: 'Instructions'
});

/**
 * The disposition kinds a Charter's Section 0 Kaizen table may record for
 * one prior-sprint Observer recommendation (#3324 AC#3) — mirrors the
 * fleet's own train-charter convention (e.g.
 * `v666-v667-easy-wins-train-charter.md`'s Section 0 table), structured
 * here as a first-class part of the per-project Functional Charter.
 * @type {ReadonlyArray<string>}
 */
const KAIZEN_DISPOSITION_KINDS = Object.freeze(['ADOPTED_RULE', 'ADOPTED_GUARDRAIL', 'SCHEDULED_ISSUE', 'DEFERRED_WITH_RATIONALE']);

/** The Markdown heading text {@link parseCharterMarkdown}/{@link renderCharterMarkdown} recognize for the Kaizen disposition table (#3324). */
const KAIZEN_SECTION_HEADING = 'Section 0: Prior-Sprint Observer Kaizen Disposition Table';

/** {@link renderCharterMarkdown}'s Kaizen table column order/labels — also what {@link _parseKaizenTable} looks for, case-insensitively. */
const KAIZEN_TABLE_COLUMNS = Object.freeze(['kaizenId', 'finding', 'disposition', 'reference']);
const KAIZEN_TABLE_HEADER_LABELS = Object.freeze({ kaizenId: 'Kaizen ID', finding: 'Finding', disposition: 'Disposition', reference: 'Reference' });

/**
 * Validate a `kaizenDispositions` array (#3324 AC#3): every row names a
 * non-empty `kaizenId`/`finding`/`reference`, and a recognized
 * `disposition`.
 * @param {object[]} rows
 * @returns {true}
 * @throws {ProjectDocsSsotError} `KAIZEN_DISPOSITIONS_INVALID`, `KAIZEN_DISPOSITION_ID_REQUIRED`,
 *   `KAIZEN_DISPOSITION_FINDING_REQUIRED`, `KAIZEN_DISPOSITION_KIND_INVALID`, `KAIZEN_DISPOSITION_REFERENCE_REQUIRED`.
 */
function validateKaizenDispositions(rows) {
  need(Array.isArray(rows), 'KAIZEN_DISPOSITIONS_INVALID', 'kaizenDispositions must be an array');
  for (const row of rows) {
    need(row && typeof row.kaizenId === 'string' && row.kaizenId.trim().length > 0,
      'KAIZEN_DISPOSITION_ID_REQUIRED', 'each kaizenDispositions row needs a non-empty kaizenId');
    need(typeof row.finding === 'string' && row.finding.trim().length > 0,
      'KAIZEN_DISPOSITION_FINDING_REQUIRED', `${row.kaizenId} needs a non-empty finding`);
    need(KAIZEN_DISPOSITION_KINDS.includes(row.disposition),
      'KAIZEN_DISPOSITION_KIND_INVALID', `${row.kaizenId}.disposition must be one of ${KAIZEN_DISPOSITION_KINDS.join(', ')}`);
    need(typeof row.reference === 'string' && row.reference.trim().length > 0,
      'KAIZEN_DISPOSITION_REFERENCE_REQUIRED', `${row.kaizenId} needs a non-empty reference (issue #, rule id, or guardrail id)`);
  }
  return true;
}

/**
 * A blank charter: every section empty, no Kaizen dispositions recorded, every runtime link unset.
 * @returns {{sections: Object<string,string>, kaizenDispositions: object[],
 *   runtimeLinks: {fleetSettings: null, sessionRules: null, roadmap: null}}}
 */
function defaultCharter() {
  const sections = {};
  for (const key of CHARTER_SECTIONS) sections[key] = '';
  return { sections, kaizenDispositions: [], runtimeLinks: { fleetSettings: null, sessionRules: null, roadmap: null } };
}

/**
 * Parse Section 0's Kaizen disposition table from its own raw body lines
 * (already isolated from the rest of the document by {@link parseCharterMarkdown}).
 * Lenient, like the rest of this module's Markdown handling: a header row
 * missing any of the 4 recognized columns reads as "no table here" rather
 * than throwing, and the `---`-only separator row is dropped silently.
 * @param {string} text
 * @returns {object[]}
 */
function _parseKaizenTable(text) {
  const rows = text.split(/\r\n|\n/).map((line) => line.trim()).filter((line) => line.startsWith('|'));
  if (rows.length < 2) return [];
  const cellsOf = (line) => line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const header = cellsOf(rows[0]).map((h) => h.toLowerCase());
  const colIndex = {};
  for (const col of KAIZEN_TABLE_COLUMNS) colIndex[col] = header.indexOf(KAIZEN_TABLE_HEADER_LABELS[col].toLowerCase());
  if (Object.values(colIndex).some((i) => i === -1)) return [];

  const result = [];
  for (const row of rows.slice(1)) {
    const cells = cellsOf(row);
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue; // the header/body separator row
    const kaizenId = cells[colIndex.kaizenId];
    if (!kaizenId) continue;
    result.push({
      kaizenId,
      finding: cells[colIndex.finding] || '',
      disposition: cells[colIndex.disposition] || '',
      reference: cells[colIndex.reference] || ''
    });
  }
  return result;
}

/**
 * Parse a `CHARTER.md`-shaped Markdown document into {@link
 * CHARTER_SECTIONS}' structured form. Recognizes each section by its own
 * `## <Title>` heading (case-insensitive); unrecognized headings and any
 * text before the first recognized one are dropped, not retained
 * anywhere this round-trips from — a charter this module writes only
 * ever carries its own seven headings (see {@link renderCharterMarkdown}).
 * Also recognizes the {@link KAIZEN_SECTION_HEADING} heading (#3324 AC#3,
 * case-insensitive) and parses its Markdown table into `kaizenDispositions`
 * — same "unrecognized heading dropped" treatment otherwise.
 * @param {string} markdown
 * @returns {{sections: Object<string,string>, kaizenDispositions: object[],
 *   runtimeLinks: {fleetSettings: null, sessionRules: null, roadmap: null}}}
 * @throws {ProjectDocsSsotError} `CHARTER_MARKDOWN_REQUIRED`
 */
function parseCharterMarkdown(markdown) {
  need(typeof markdown === 'string', 'CHARTER_MARKDOWN_REQUIRED', 'markdown must be a string');
  const titleToKey = Object.fromEntries(Object.entries(CHARTER_SECTION_TITLES).map(([key, title]) => [title.toLowerCase(), key]));
  const buckets = {};
  const kaizenLines = [];
  let current = null;
  let inKaizenSection = false;
  for (const line of markdown.split(/\r\n|\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const headingText = heading[1].trim();
      inKaizenSection = headingText.toLowerCase() === KAIZEN_SECTION_HEADING.toLowerCase();
      current = titleToKey[headingText.toLowerCase()] || null;
      if (current && !buckets[current]) buckets[current] = [];
      continue;
    }
    if (inKaizenSection) { kaizenLines.push(line); continue; }
    if (current) buckets[current].push(line);
  }
  const sections = {};
  for (const key of CHARTER_SECTIONS) sections[key] = (buckets[key] || []).join('\n').trim();
  return { sections, kaizenDispositions: _parseKaizenTable(kaizenLines.join('\n')), runtimeLinks: defaultCharter().runtimeLinks };
}

/**
 * Render a structured charter back into `CHARTER.md`-shaped Markdown:
 * one `##` heading per {@link CHARTER_SECTIONS} entry, in order, plus a
 * trailing "Linked Runtime Configuration" section naming whichever of
 * `runtimeLinks.fleetSettings`/`sessionRules`/`roadmap` are set — #3275
 * AC3's "linked cleanly to runtime rules and settings."
 * Writes a leading {@link KAIZEN_SECTION_HEADING} table only when
 * `kaizenDispositions` is non-empty (#3324 AC#3) — same "nothing persisted
 * for an absent optional section" rule the trailing runtime-links section
 * already follows.
 * @param {{sections?: Object<string,string>, kaizenDispositions?: object[],
 *   runtimeLinks?: {fleetSettings?: ?string, sessionRules?: ?string, roadmap?: ?string}}} charter
 * @returns {string} Markdown, ending in one trailing newline.
 * @throws {ProjectDocsSsotError} `CHARTER_REQUIRED`
 */
function renderCharterMarkdown(charter) {
  need(charter && typeof charter === 'object', 'CHARTER_REQUIRED', 'charter must be an object');
  const sections = charter.sections || {};
  const parts = ['# Project Charter', ''];
  const kaizenRows = Array.isArray(charter.kaizenDispositions) ? charter.kaizenDispositions : [];
  if (kaizenRows.length) {
    const headerCells = KAIZEN_TABLE_COLUMNS.map((col) => KAIZEN_TABLE_HEADER_LABELS[col]);
    parts.push(
      `## ${KAIZEN_SECTION_HEADING}`, '',
      `| ${headerCells.join(' | ')} |`,
      `| ${headerCells.map(() => '---').join(' | ')} |`,
      ...kaizenRows.map((row) => `| ${KAIZEN_TABLE_COLUMNS.map((col) => String(row[col] || '')).join(' | ')} |`),
      ''
    );
  }
  for (const key of CHARTER_SECTIONS) {
    const body = String(sections[key] || '').trim();
    // An empty section writes NO placeholder text: "_Not yet documented._"
    // is a display-time fallback (public/v6-ssot-charter-view.js's own),
    // never persisted data — writing it here would make it round-trip
    // back through parseCharterMarkdown as real content.
    parts.push(`## ${CHARTER_SECTION_TITLES[key]}`, '', body, '');
  }
  const links = charter.runtimeLinks || {};
  const linkLines = [
    links.fleetSettings ? `- Fleet Settings: ${links.fleetSettings}` : null,
    links.sessionRules ? `- Session rules: ${links.sessionRules}` : null,
    links.roadmap ? `- Roadmap: ${links.roadmap}` : null
  ].filter(Boolean);
  if (linkLines.length) parts.push('## Linked Runtime Configuration', '', ...linkLines, '');
  return `${parts.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

/** Max bytes a single SSOT document's content may be, read or written (#3580). */
const MAX_DOCUMENT_BYTES = 512 * 1024;

/** The delimiters a MANAGED `PROJECT_DOCUMENTS.md`'s auto-written region is wrapped in (#3580). A file lacking both is "unmanaged": readable, never publishable. */
const MANAGED_REGISTRY_BEGIN = '<!-- tangleclaw:managed-registry:begin -->';
const MANAGED_REGISTRY_END = '<!-- tangleclaw:managed-registry:end -->';

/**
 * Whether `candidatePath` — a path that exists on disk — is `realRootDir`
 * itself or strictly beneath it, after resolving every symlink in both, so a
 * path that merely LOOKS confined by string comparison alone is never
 * trusted (#3580). Mirrors `lib/shared-docs-http.js`'s own realpath-prefix
 * check (subdirectories allowed, unlike `lib/plan-docs.js`'s stricter
 * one-level-only check, which would wrongly reject a doc nested under
 * `docs/artifacts/`) — not extracted into a third shared module here, since
 * both of those files sit outside this car's authorized scope; consolidating
 * all three into one shared helper is flagged as follow-up debt, not
 * attempted in this car.
 * @param {string} realRootDir - Already `fs.realpathSync`-resolved.
 * @param {string} candidatePath - Resolved here; need not exist in advance of this call, but must resolve to something that does.
 * @returns {boolean}
 */
function containedWithin(realRootDir, candidatePath) {
  let real;
  try {
    real = fs.realpathSync(candidatePath);
  } catch {
    return false;
  }
  return real === realRootDir || real.startsWith(realRootDir + path.sep);
}

/**
 * Validate a document id or relative path SEGMENT a caller supplied, before
 * it is ever joined onto a root (#3580): rejects a NUL byte, an absolute path
 * (POSIX `/...`, a Windows drive letter `C:\...`, or a UNC `\\...`), and an
 * EXACT `..` path segment — never an innocent name that merely contains
 * "..", like `my..notes.md` (the bug class this test is deliberately narrow
 * to avoid: flagging substrings rather than segments would wrongly refuse
 * real document names).
 * @param {string} value
 * @returns {true}
 * @throws {ProjectDocsSsotError} `SSOT_PATH_INVALID`
 */
function validateRelativeSegment(value) {
  need(typeof value === 'string' && value.length > 0, 'SSOT_PATH_INVALID', 'path must be a non-empty string');
  need(!value.includes('\0'), 'SSOT_PATH_INVALID', 'path must not contain a NUL byte');
  need(!path.isAbsolute(value) && !/^[A-Za-z]:[\\/]/.test(value) && !value.startsWith('\\\\'), 'SSOT_PATH_INVALID', 'path must be relative, never absolute (POSIX or Windows)');
  const segments = value.split(/[\\/]+/);
  need(!segments.includes('..'), 'SSOT_PATH_INVALID', 'path must not contain a ".." segment');
  return true;
}

/**
 * The project-managed manifest override's path, inside a project (#3580).
 * @param {string} projectPath
 * @returns {string}
 */
function manifestFilePath(projectPath) {
  return path.join(projectPath, '.tangleclaw', 'docs-manifest.json');
}

/**
 * Resolve the manifest actually in effect for one project (#3580): its own
 * `.tangleclaw/docs-manifest.json` override if present, else the canonical
 * default, merged with whichever Shared Group documents the CALLER has
 * already resolved and access-checked (this module never touches the Shared
 * Group/shared-docs system itself — `sharedGroupDocs` is handed in already
 * verified reachable from the target project). Deterministic precedence,
 * explicit provenance per document, stable composed ids for shared entries,
 * and no directory crawl whatsoever: every returned document traces to
 * exactly one of the project's own manifest, the canonical default, or a
 * named Shared Group document — nothing is ever inferred by listing a
 * directory.
 *
 * A PRESENT but malformed project manifest fails closed and visibly — never
 * silently substitutes the canonical default — so a broken manifest is
 * reported as broken, not hidden behind what looks like a working one.
 *
 * Never includes an absolute filesystem path in its result: a project-level
 * document's own `path` field is already repository-relative (enforced by
 * {@link validateDocsManifest}), so it is safe to echo back; a shared-group
 * entry's real `sharedDir`/`filePath` are deliberately OMITTED — a caller
 * that needs to actually read or publish one re-resolves it server-side from
 * `groupId`/`sharedDocId`, never from a path this function handed back.
 *
 * `revision` is the manifest-LIST's own revision (add/remove/rename a
 * document) — never bumped by, and never used as the concurrency token for,
 * a single document's own content publication (see `baseSha256` in
 * `lib/routes/ssot-docs.js` for that, a wholly separate mechanism).
 * @param {string} projectPath
 * @param {{sharedGroupDocs?: Array<{groupId: string, docId: string, title: string, kind: string}>}} [opts]
 * @returns {{ok: true, manifest: {version: number, revision: number, documents: object[]}, warnings: string[]}
 *   | {ok: false, code: string, message: string}}
 */
function resolveEffectiveManifest(projectPath, opts = {}) {
  const sharedGroupDocs = Array.isArray(opts.sharedGroupDocs) ? opts.sharedGroupDocs : [];
  const warnings = [];
  const manifestPath = manifestFilePath(projectPath);
  let raw = null;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') return { ok: false, code: 'MANIFEST_UNREADABLE', message: `${manifestPath} could not be read: ${err.message}` };
  }

  let base;
  if (raw === null) {
    const canonical = defaultDocsManifest();
    base = { version: canonical.version, revision: 0, documents: canonical.documents.map((doc) => ({ ...doc, provenance: 'canonical-default' })) };
  } else {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { ok: false, code: 'MANIFEST_MALFORMED', message: `${manifestPath} is not valid JSON: ${err.message}` };
    }
    try {
      validateDocsManifest(parsed);
    } catch (err) {
      if (err instanceof ProjectDocsSsotError) return { ok: false, code: err.code, message: err.message };
      throw err;
    }
    base = {
      version: parsed.version,
      revision: Number.isInteger(parsed.revision) ? parsed.revision : 0,
      documents: parsed.documents.map((doc) => ({ ...doc, provenance: 'project-managed' }))
    };
  }

  const seenIds = new Set(base.documents.map((doc) => doc.id));
  const mergedShared = [];
  for (const shared of sharedGroupDocs) {
    const composedId = `group-${shared.groupId}-doc-${shared.docId}`;
    if (seenIds.has(composedId)) {
      warnings.push(`shared document id "${composedId}" collides with a project-level document; the project-level entry is kept`);
      continue;
    }
    seenIds.add(composedId);
    mergedShared.push({
      id: composedId, title: shared.title, kind: shared.kind, required: false,
      provenance: 'shared-group', groupId: shared.groupId, sharedDocId: shared.docId
    });
  }

  return { ok: true, manifest: { version: base.version, revision: base.revision, documents: [...base.documents, ...mergedShared] }, warnings };
}

/**
 * The canonical default content for one of {@link DEFAULT_DOCUMENTS}' required
 * entries, used only by {@link provisionProjectDocsIfAbsent} (#3580).
 * @param {{id: string, title: string, kind: string}} doc
 * @returns {string}
 */
function _defaultDocumentContent(doc) {
  if (doc.kind === 'charter') return renderCharterMarkdown(defaultCharter());
  if (doc.id === 'registry') {
    return `${MANAGED_REGISTRY_BEGIN}\n\n# ${doc.title}\n\n_No documents customized yet._\n\n${MANAGED_REGISTRY_END}\n`;
  }
  return `# ${doc.title}\n`;
}

/**
 * Provision a project's REQUIRED default SSOT documents that are not already
 * present (#3580) — exclusive-create only (`{flag: 'wx'}`), mirroring
 * `lib/projects.js#attachProject`'s own established convention for
 * `project.json`: a document that already exists, customized or not, is
 * NEVER touched, and an `EEXIST` from a create/attach race is idempotent
 * success, not an error. Called from both `createProject` and
 * `attachProject` right after their existing `CHANGELOG.md` scaffold, and
 * transitively from every fleet member `lib/fleet-provisioner.js` attaches
 * (it calls `attachProject` itself; no change to that file is needed or
 * made). Every other write failure (a read-only directory, for instance) is
 * returned, never thrown, so the caller can push it onto its own existing
 * `errors` array without aborting project creation.
 * @param {string} projectPath
 * @returns {{errors: string[]}}
 */
function provisionProjectDocsIfAbsent(projectPath) {
  const errors = [];
  for (const doc of DEFAULT_DOCUMENTS) {
    if (!doc.required || doc.kind === 'directory') continue;
    const target = path.join(projectPath, doc.path);
    try {
      fs.writeFileSync(target, _defaultDocumentContent(doc), { flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      errors.push(`Failed to provision ${doc.path}: ${err.message}`);
    }
  }
  return { errors };
}

module.exports = {
  ProjectDocsSsotError,
  MANIFEST_SCHEMA_VERSION,
  DOC_KINDS,
  DEFAULT_DOCUMENTS,
  defaultDocsManifest,
  validateDocsManifest,
  provisionDocsManifest,
  CHARTER_SECTIONS,
  CHARTER_SECTION_TITLES,
  KAIZEN_DISPOSITION_KINDS,
  KAIZEN_SECTION_HEADING,
  validateKaizenDispositions,
  defaultCharter,
  parseCharterMarkdown,
  renderCharterMarkdown,
  MAX_DOCUMENT_BYTES,
  MANAGED_REGISTRY_BEGIN,
  MANAGED_REGISTRY_END,
  containedWithin,
  validateRelativeSegment,
  manifestFilePath,
  resolveEffectiveManifest,
  provisionProjectDocsIfAbsent
};
