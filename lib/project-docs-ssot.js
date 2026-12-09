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
const crypto = require('node:crypto');
const sharedDocs = require('./shared-docs');
const { writeAtomic } = require('./staged-write');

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
 * The five fixed, server-owned workspace-publish artifacts (#3582) — a
 * delegate's own publishable Sprints/Charter/Roadmap/Reports/Kaizen
 * artifacts, distinct ids and paths from `DEFAULT_DOCUMENTS`' pre-existing
 * `charter`/`roadmap` entries (a separate file-backed concept each — PM
 * Ruling comment 7534617651). Every `path` here is a compile-time literal,
 * never derived from caller input, so there is no traversal surface on the
 * path half at all for these five.
 * @type {ReadonlyArray<{id: string, section: string, title: string, path: string}>}
 */
const WORKSPACE_DOCUMENTS = Object.freeze([
  Object.freeze({ id: 'workspace-sprints', section: 'sprints', title: 'Workspace Sprints', path: 'docs/workspace/sprints.md' }),
  Object.freeze({ id: 'workspace-charter', section: 'charter', title: 'Workspace Charter', path: 'docs/workspace/charter.md' }),
  Object.freeze({ id: 'workspace-roadmap', section: 'roadmap', title: 'Workspace Roadmap', path: 'docs/workspace/roadmap.md' }),
  Object.freeze({ id: 'workspace-reports', section: 'reports', title: 'Workspace Reports', path: 'docs/workspace/reports.md' }),
  Object.freeze({ id: 'workspace-kaizen', section: 'kaizen', title: 'Workspace Kaizen', path: 'docs/workspace/kaizen.md' })
]);

/**
 * One {@link WORKSPACE_DOCUMENTS} entry by its URL section key (`sprints`,
 * `charter`, `roadmap`, `reports`, `kaizen`), or `null`.
 * @param {string} section
 * @returns {{id: string, section: string, title: string, path: string}|null}
 */
function workspaceDocumentForSection(section) {
  return WORKSPACE_DOCUMENTS.find((d) => d.section === section) || null;
}

/** The managed Registry's own relative path inside a project — the `registry` default document's `path` (#3580), reused verbatim here so the two never drift. */
const WORKSPACE_REGISTRY_RELPATH = DEFAULT_DOCUMENTS.find((d) => d.id === 'registry').path;

/** The project-managed manifest override's path, relative to the project root — the same shape {@link manifestFilePath} builds, kept as its own constant for journal role validation (#3582). */
const WORKSPACE_MANIFEST_RELPATH = path.join('.tangleclaw', 'docs-manifest.json');

/** The three roles a workspace-publish transaction's journal always carries, exactly once each (#3582). */
const WORKSPACE_JOURNAL_ROLES = Object.freeze(['content', 'manifest', 'registry']);

/** The journal schema this module reads and writes (#3582). */
const WORKSPACE_JOURNAL_SCHEMA_VERSION = 1;

/**
 * Bound for any single file this module reads as a workspace-publish
 * target (content/manifest/Registry) or recovers from a journal (#3582
 * PRR-Dual P2 finding 4) — content is semantically capped at {@link
 * MAX_DOCUMENT_BYTES} already; the generated manifest and Registry are
 * always far smaller in practice, but bounded identically here rather
 * than trusted to stay that way. An oversize read fails closed before
 * anything is allocated, parsed, or mutated.
 */
const MAX_WORKSPACE_TARGET_READ_BYTES = MAX_DOCUMENT_BYTES + 8192;

/**
 * A single journal target's `beforeBase64` is refused above this length
 * (#3582 PRR-Dual round 2 finding: this must be derived FROM {@link
 * MAX_WORKSPACE_TARGET_READ_BYTES}, the actual largest raw-byte snapshot
 * this module will ever read, never from the smaller {@link
 * MAX_DOCUMENT_BYTES} alone — a snapshot taken at the real read ceiling
 * base64-encodes to more bytes than `MAX_DOCUMENT_BYTES`'s own ~4/3
 * inflation allows for, so a legitimately-sized snapshot could pass the
 * read bound and then fail journal-shape validation, producing an
 * unrecoverable crash journal).
 */
const MAX_JOURNAL_TARGET_BASE64 = Math.ceil((MAX_WORKSPACE_TARGET_READ_BYTES * 4) / 3) + 4096;

/** Bound for the journal file itself: three targets' worth of base64 (~4/3 inflation) plus JSON structure overhead, generously doubled (#3582 PRR-Dual P2 finding 4). */
const MAX_JOURNAL_FILE_BYTES = MAX_WORKSPACE_TARGET_READ_BYTES * 2 * WORKSPACE_JOURNAL_ROLES.length + 8192;

/**
 * A pending workspace-publish transaction's own journal file, inside a
 * project (#3582) — distinct from {@link manifestFilePath}'s override file.
 * Its PRESENCE means "not yet committed"; recovery always resolves toward
 * removing it, never toward completing the transaction it describes (see
 * {@link _recoverWorkspaceJournalIfPresent}).
 * @param {string} projectPath
 * @returns {string}
 */
function workspaceJournalFilePath(projectPath) {
  return path.join(projectPath, '.tangleclaw', 'workspace-publish.journal.json');
}

/**
 * @param {Buffer} buf
 * @returns {string} Lowercase hex sha256.
 */
function _sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * `fs.lstatSync(p)`, or `null` if it does not exist — never follows a
 * symlink, unlike `fs.statSync` (#3582 PRR-Dual BLOCKER finding 1).
 * @param {string} p
 * @returns {import('node:fs').Stats|null}
 * @throws {Error} Any error other than `ENOENT`.
 */
function _lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Whether `dirPath`'s every existing ancestor (down to `realRoot`) is a
 * real, non-symlinked directory contained under `realRoot` — read-only,
 * creates nothing (#3582 PRR-Dual BLOCKER finding 1). A missing ancestor
 * is reported true: there is nothing there to have escaped through, and
 * the caller (a read/restore/unlink) treats the target itself as absent.
 * This is the check every read/restore/unlink runs immediately before
 * touching a path; {@link _safeEnsureContainedDir} is the create-capable
 * counterpart a write uses first.
 * @param {string} realRoot - Already `fs.realpathSync`-resolved.
 * @param {string} targetPath - Absolute; checks its PARENT chain, not itself.
 * @returns {boolean}
 */
function _verifyContainedParentChain(realRoot, targetPath) {
  const dirPath = path.dirname(targetPath);
  const rel = path.relative(realRoot, dirPath);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  let current = realRoot;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, seg);
    const st = _lstatOrNull(current);
    if (!st) return true; // nothing here yet -- nothing to have escaped through
    if (!st.isDirectory()) return false; // a symlink (even to a real directory) reports isDirectory()===false under lstat
  }
  return true;
}

/**
 * Create `dirPath` (and any missing ancestors) ONE LEVEL AT A TIME under
 * `realRoot`, refusing — and creating nothing further — the moment any
 * existing ancestor is a symlink or escapes containment (#3582 PRR-Dual
 * BLOCKER finding 1). `fs.mkdirSync`'s own `{recursive: true}` would
 * silently walk through an existing symlinked ancestor (e.g. a `docs`
 * that is itself a symlink to `/etc`); this never calls it. Idempotent: a
 * chain that already exists and verifies safe is left untouched.
 * @param {string} realRoot - Already `fs.realpathSync`-resolved.
 * @param {string} dirPath - Absolute; must be `realRoot` or beneath it.
 * @returns {boolean} Whether `dirPath` now exists as a real, contained,
 *   non-symlinked directory.
 */
function _safeEnsureContainedDir(realRoot, dirPath) {
  const rel = path.relative(realRoot, dirPath);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  let current = realRoot;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, seg);
    let st = _lstatOrNull(current);
    if (!st) {
      try {
        fs.mkdirSync(current);
      } catch (err) {
        if (err.code !== 'EEXIST') return false;
      }
      st = _lstatOrNull(current);
      if (!st) return false;
    }
    if (!st.isDirectory()) return false;
  }
  return true;
}

/**
 * The leaf-open flags {@link _safeReadExistingFile} opens a target with
 * (#3582 PRR-Dual round 2, mandatory item 3): `O_NOFOLLOW` refuses the
 * open outright if the leaf is (or has just become) a symlink, closing the
 * TOCTOU window between the leaf `lstat` below and the actual read.
 * `fs.constants.O_NOFOLLOW` is POSIX-only and absent on Windows, where this
 * degrades to a plain `O_RDONLY` open — the lstat-based checks already run
 * (here and in {@link _verifyContainedParentChain}) remain the real
 * protection there, consistent with the PM's binding threat-model ruling
 * that arbitrary concurrent out-of-band symlink swaps are out of scope.
 */
const _SAFE_READ_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

/**
 * Read `absPath`'s current bytes, safely (#3582 PRR-Dual BLOCKER finding 1
 * + P2 finding 4 + round-2 mandatory item 3): its parent chain must be
 * real/contained/non-symlinked ({@link _verifyContainedParentChain},
 * rechecked here, immediately before this read — never trusted from an
 * earlier check in the same call), the leaf must be a regular file if it
 * exists at all, and the byte ceiling is enforced on the ACTUAL READ
 * itself — opened with `O_NOFOLLOW` where supported, the open file
 * descriptor's own `fstat` re-verified (authoritative against a swap after
 * the leaf `lstat` below), and at most `maxBytes + 1` bytes ever read via a
 * bounded `readSync` loop — so growth of the underlying file at ANY point
 * after the leaf check, including after the descriptor is open, can never
 * cause an unbounded allocation or read.
 * @param {string} realRoot
 * @param {string} absPath
 * @param {number} maxBytes
 * @param {string} label - Named in a refusal message.
 * @returns {{ok: true, buf: (Buffer|null)}|{ok: false, code: string, message: string}}
 *   `buf: null` means the target does not exist — a valid, safe outcome.
 */
function _safeReadExistingFile(realRoot, absPath, maxBytes, label) {
  if (!_verifyContainedParentChain(realRoot, absPath)) {
    return { ok: false, code: 'SSOT_PATH_ESCAPES_ROOT', message: `${label}'s parent escapes the project root (symlink)` };
  }
  const lst = _lstatOrNull(absPath);
  if (!lst) return { ok: true, buf: null };
  if (!lst.isFile()) {
    return { ok: false, code: 'SSOT_PATH_ESCAPES_ROOT', message: `${label} exists and is not a regular file (symlink or other)` };
  }

  let fd;
  try {
    fd = fs.openSync(absPath, _SAFE_READ_OPEN_FLAGS);
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true, buf: null };
    if (err.code === 'ELOOP' || err.code === 'EISDIR' || err.code === 'ENOTDIR') {
      return { ok: false, code: 'SSOT_PATH_ESCAPES_ROOT', message: `${label} became a symlink or non-regular file at the moment it was opened` };
    }
    return { ok: false, code: 'SSOT_PUBLISH_WRITE_FAILED', message: `${label} could not be opened: ${err.message}` };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      return { ok: false, code: 'SSOT_PATH_ESCAPES_ROOT', message: `${label} exists and is not a regular file (symlink or other)` };
    }
    const cap = maxBytes + 1;
    const buf = Buffer.alloc(cap);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, total, cap - total, null);
      if (n === 0) break;
      total += n;
      if (total >= cap) break;
    }
    if (total > maxBytes) {
      return { ok: false, code: 'SSOT_TARGET_TOO_LARGE', message: `${label} is larger than this module will read (more than ${maxBytes} bytes)` };
    }
    return { ok: true, buf: buf.subarray(0, total) };
  } catch (err) {
    return { ok: false, code: 'SSOT_PUBLISH_WRITE_FAILED', message: `${label} could not be read: ${err.message}` };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed, or closing failed with nothing further to do about it
    }
  }
}

/**
 * Write `contents` to `absPath` atomically, safely (#3582 PRR-Dual
 * BLOCKER finding 1): ensures the parent chain exists and is real/
 * contained/non-symlinked ({@link _safeEnsureContainedDir}), THEN —
 * immediately before the write, not relying on the ensure call above
 * alone — rechecks the exact target path itself: if something already
 * exists there, it must be a regular file, never a symlink placed at the
 * target's own path between the two checks.
 * @param {string} realRoot
 * @param {string} absPath
 * @param {Buffer|string} contents
 * @param {string} prefix - `writeAtomic`'s staging-name prefix.
 * @param {string} label - Named in a refusal message.
 * @returns {{ok: true}|{ok: false, code: string, message: string}}
 */
function _safeWriteAtomic(realRoot, absPath, contents, prefix, label) {
  if (!_safeEnsureContainedDir(realRoot, path.dirname(absPath))) {
    return { ok: false, code: 'SSOT_PATH_ESCAPES_ROOT', message: `${label}'s parent escapes the project root, or is a symlink` };
  }
  const st = _lstatOrNull(absPath);
  if (st && !st.isFile()) {
    return { ok: false, code: 'SSOT_PATH_ESCAPES_ROOT', message: `${label} exists and is not a regular file (symlink or other)` };
  }
  try {
    writeAtomic(absPath, contents, prefix);
  } catch (err) {
    return { ok: false, code: 'SSOT_PUBLISH_WRITE_FAILED', message: `could not write ${label}: ${err.message}` };
  }
  return { ok: true };
}

/**
 * Remove `absPath` if it exists, safely (#3582 PRR-Dual BLOCKER finding 1
 * — "apply equally to absent-before rollback/unlink"): the parent chain is
 * rechecked immediately before the unlink, and if something unexpected
 * (not a regular file — a symlink, a directory) sits at the exact target
 * path, this refuses rather than silently unlinking it or ignoring it.
 * @param {string} realRoot
 * @param {string} absPath
 * @param {string} label - Named in a refusal message.
 * @returns {{ok: true}|{ok: false, code: string, message: string}}
 */
function _safeUnlinkIfExists(realRoot, absPath, label) {
  if (!_verifyContainedParentChain(realRoot, absPath)) {
    return { ok: false, code: 'SSOT_PATH_ESCAPES_ROOT', message: `${label}'s parent escapes the project root (symlink)` };
  }
  const st = _lstatOrNull(absPath);
  if (!st) return { ok: true };
  if (!st.isFile()) {
    return { ok: false, code: 'SSOT_PATH_ESCAPES_ROOT', message: `${label} exists and is not a regular file -- refusing to remove it` };
  }
  try {
    fs.unlinkSync(absPath);
  } catch (err) {
    if (err.code !== 'ENOENT') return { ok: false, code: 'SSOT_PUBLISH_WRITE_FAILED', message: `could not remove ${label}: ${err.message}` };
  }
  return { ok: true };
}

/**
 * The role a journal target must carry, given which {@link WORKSPACE_JOURNAL_ROLES}
 * it claims — the ONLY source of truth for the relative path a restore ever
 * joins onto the project root. A journal's own `relPath` field is read only
 * to be CHECKED against this, never used to build a filesystem path itself
 * (#3582, Arc's binding security note 2: never trust a caller/journal-
 * supplied path).
 * @param {string} role
 * @param {{path: string}} workspaceDoc
 * @returns {string|null}
 */
function _expectedJournalRelPath(role, workspaceDoc) {
  if (role === 'content') return workspaceDoc.path;
  if (role === 'manifest') return WORKSPACE_MANIFEST_RELPATH;
  if (role === 'registry') return WORKSPACE_REGISTRY_RELPATH;
  return null;
}

/**
 * Snapshot one target's current bytes for a journal, before any mutation
 * (#3582) — via {@link _safeReadExistingFile}, so a symlinked target/
 * parent or an oversized existing file refuses here, BEFORE a journal is
 * ever created (#3582 PRR-Dual BLOCKER finding 1 / P2 finding 4), rather
 * than being discovered only once the transaction is already underway.
 * `existedBefore: false` when the target does not exist yet — a target
 * that does not exist is itself a valid, exactly-representable before-
 * state (restore-by-deletion), not a special case.
 * @param {string} realRoot
 * @param {string} role
 * @param {string} relPath
 * @param {string} absPath
 * @param {string} label
 * @returns {{ok: true, snapshot: {role: string, relPath: string, existedBefore: boolean, beforeBase64: (string|null), beforeByteLength: number, beforeDigest: (string|null)}}
 *   | {ok: false, code: string, message: string}}
 */
function _snapshotJournalTarget(realRoot, role, relPath, absPath, label) {
  const read = _safeReadExistingFile(realRoot, absPath, MAX_WORKSPACE_TARGET_READ_BYTES, label);
  if (!read.ok) return read;
  if (!read.buf) return { ok: true, snapshot: { role, relPath, existedBefore: false, beforeBase64: null, beforeByteLength: 0, beforeDigest: null } };
  const bytes = read.buf;
  return { ok: true, snapshot: { role, relPath, existedBefore: true, beforeBase64: bytes.toString('base64'), beforeByteLength: bytes.length, beforeDigest: _sha256Hex(bytes) } };
}

/**
 * Validate a journal's shape and every field's type/size/role/path identity
 * — BEFORE any byte is decoded or trusted (#3582, Arc's binding security
 * note 1: JSON cannot preserve raw Buffer identity, so `beforeBase64` is
 * validated as a bounded string here and decoded only by {@link
 * _decodeAndVerifyJournalTarget}, never implicitly). Throws on any defect;
 * never repairs or guesses past one.
 * @param {*} journal - Parsed JSON, untrusted.
 * @param {{id: string}} workspaceDoc - The doc this journal MUST belong to.
 * @returns {true}
 * @throws {ProjectDocsSsotError} `SSOT_JOURNAL_MALFORMED`
 */
function _validateWorkspaceJournalShape(journal, workspaceDoc) {
  const bad = (message) => { throw new ProjectDocsSsotError('SSOT_JOURNAL_MALFORMED', message); };
  if (!journal || typeof journal !== 'object' || Array.isArray(journal)) bad('journal must be an object');
  if (journal.schemaVersion !== WORKSPACE_JOURNAL_SCHEMA_VERSION) bad('journal.schemaVersion is not one this module recognizes');
  if (typeof journal.docId !== 'string' || journal.docId !== workspaceDoc.id) bad('journal.docId does not match the document this transaction is for');
  if (!Array.isArray(journal.targets) || journal.targets.length !== WORKSPACE_JOURNAL_ROLES.length) bad('journal.targets must carry exactly one entry per role');
  const seenRoles = new Set();
  for (const t of journal.targets) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) bad('each journal target must be an object');
    if (typeof t.role !== 'string' || !WORKSPACE_JOURNAL_ROLES.includes(t.role) || seenRoles.has(t.role)) {
      bad('journal targets must cover content/manifest/registry exactly once each, no duplicates');
    }
    seenRoles.add(t.role);
    const expectedRelPath = _expectedJournalRelPath(t.role, workspaceDoc);
    if (typeof t.relPath !== 'string' || t.relPath !== expectedRelPath) {
      bad(`${t.role} target's relPath does not match the expected workspace transaction set`);
    }
    if (typeof t.existedBefore !== 'boolean') bad(`${t.role} target's existedBefore must be a boolean`);
    if (t.existedBefore) {
      if (typeof t.beforeBase64 !== 'string' || t.beforeBase64.length === 0 || t.beforeBase64.length > MAX_JOURNAL_TARGET_BASE64) {
        bad(`${t.role} target's beforeBase64 is missing, empty, or too large`);
      }
      if (!Number.isInteger(t.beforeByteLength) || t.beforeByteLength < 0) bad(`${t.role} target's beforeByteLength is invalid`);
      if (typeof t.beforeDigest !== 'string' || !/^[0-9a-f]{64}$/.test(t.beforeDigest)) bad(`${t.role} target's beforeDigest is missing or malformed`);
    } else if (t.beforeBase64 !== null || t.beforeByteLength !== 0 || t.beforeDigest !== null) {
      bad(`${t.role} target claims existedBefore:false but carries before-state bytes`);
    }
    if (typeof t.afterDigestExpected !== 'string' || !/^[0-9a-f]{64}$/.test(t.afterDigestExpected)) {
      bad(`${t.role} target's afterDigestExpected is missing or malformed`);
    }
  }
  return true;
}

/**
 * Decode and verify one already-shape-validated journal target's recorded
 * before-state bytes (#3582) — only ever called after {@link
 * _validateWorkspaceJournalShape} has passed on the whole journal, per
 * Arc's binding security note 1 ("validate ... before use, and decode only
 * after validation").
 * @param {object} t - One validated journal target.
 * @returns {Buffer|null} The original bytes, or `null` when the target did not exist.
 * @throws {ProjectDocsSsotError} `SSOT_JOURNAL_TAMPERED` when the decoded bytes
 *   do not match the recorded length/digest — the journal itself was altered
 *   or corrupted after being written.
 */
function _decodeAndVerifyJournalTarget(t) {
  if (!t.existedBefore) return null;
  const buf = Buffer.from(t.beforeBase64, 'base64');
  if (buf.length !== t.beforeByteLength || _sha256Hex(buf) !== t.beforeDigest) {
    throw new ProjectDocsSsotError('SSOT_JOURNAL_TAMPERED', `${t.role} target's recorded before-state does not verify against its own digest`);
  }
  return buf;
}

/**
 * The three real, contained, server-owned absolute targets for one
 * workspace document's transaction — reconstructed from {@link
 * WORKSPACE_DOCUMENTS}' own fixed relative paths, never from anything a
 * journal or a caller supplied (#3582, Arc's binding security note 2).
 *
 * Takes the project's ALREADY-`fs.realpathSync`-resolved root, never the
 * nominal `project.path` — on a host where some ancestor of the project
 * directory is itself a symlink (macOS's `/var` -> `/private/var` is the
 * ambient case every test on this machine hits, not an attack), joining a
 * relative segment onto the nominal path and then comparing the result
 * against a REALPATH'd root via `path.relative` finds no common prefix at
 * all and reads as an escape. Building every target from the realpath'd
 * root instead keeps every containment check internally consistent.
 * @param {string} realRoot - Already `fs.realpathSync`-resolved.
 * @param {{path: string}} workspaceDoc
 * @returns {{content: string, manifest: string, registry: string}}
 */
function _workspaceTargetPaths(realRoot, workspaceDoc) {
  return {
    content: path.join(realRoot, workspaceDoc.path),
    manifest: path.join(realRoot, WORKSPACE_MANIFEST_RELPATH),
    registry: path.join(realRoot, WORKSPACE_REGISTRY_RELPATH)
  };
}

/**
 * Restore every target in a validated journal to its recorded before-state,
 * in reverse role order, then verify each restoration before declaring it
 * done (#3582) — abort/rollback only; this function never completes a
 * transaction forward, only ever undoes one. Deletion restores "did not
 * exist"; `writeAtomic` restores exact original bytes.
 * @param {string} realRoot - Already `fs.realpathSync`-resolved project root.
 * @param {{content: string, manifest: string, registry: string}} targets - From {@link _workspaceTargetPaths}.
 * @param {object[]} validatedTargets - `journal.targets`, already shape-validated.
 * @returns {void}
 * @throws {Error} Whatever the underlying restore/verify throws — the caller
 *   (recovery) decides whether to retain the journal on this failure.
 */
function _rollbackWorkspaceJournalTargets(realRoot, targets, validatedTargets) {
  // Phase 1 (#3582 PRR-Dual P1 finding 3): decode and verify EVERY target's
  // recorded before-state bytes before mutating ANY target. A corrupt
  // snapshot on the LAST target checked must not leave the first two
  // already restored -- this phase touches no file at all.
  const decoded = {};
  for (const t of validatedTargets) {
    decoded[t.role] = t.existedBefore ? _decodeAndVerifyJournalTarget(t) : null;
  }
  // Phase 2: apply, in reverse role order, now that every byte is proven
  // good. Each write/unlink is itself containment-safe (#3582 PRR-Dual
  // BLOCKER finding 1), applied equally whether restoring real bytes or
  // restoring "did not exist".
  const order = [...WORKSPACE_JOURNAL_ROLES].reverse();
  for (const role of order) {
    const t = validatedTargets.find((x) => x.role === role);
    const absPath = targets[role];
    const label = `${role} target`;
    if (t.existedBefore) {
      const write = _safeWriteAtomic(realRoot, absPath, decoded[role], 'ssot-workspace-rollback', label);
      if (!write.ok) throw new ProjectDocsSsotError(write.code, write.message);
      const verify = _safeReadExistingFile(realRoot, absPath, MAX_WORKSPACE_TARGET_READ_BYTES, label);
      if (!verify.ok) throw new ProjectDocsSsotError(verify.code, verify.message);
      if (!verify.buf || verify.buf.length !== t.beforeByteLength || _sha256Hex(verify.buf) !== t.beforeDigest) {
        throw new ProjectDocsSsotError('SSOT_JOURNAL_RECOVERY_FAILED', `${label} did not verify after restoration`);
      }
    } else {
      const unlink = _safeUnlinkIfExists(realRoot, absPath, label);
      if (!unlink.ok) throw new ProjectDocsSsotError(unlink.code, unlink.message);
      if (_lstatOrNull(absPath)) {
        throw new ProjectDocsSsotError('SSOT_JOURNAL_RECOVERY_FAILED', `${label} still exists after restoring "did not exist"`);
      }
    }
  }
}

/**
 * If a pending workspace-publish journal exists for `projectPath`, resolve
 * it — ALWAYS toward full rollback, synchronously, before returning (#3582).
 * A present journal means "not yet committed": every one of its three
 * targets is restored to its recorded before-state, verified, and the
 * journal removed, regardless of how far the interrupted write had
 * progressed — there is no forward-completion path. A target whose current
 * bytes match neither the recorded before- nor after-digest is an unknown
 * third state (external tampering, or a bug) and refuses outright, keeping
 * the journal rather than guessing which side to resolve toward. A
 * restoration failure itself also keeps the journal and fails closed.
 * @param {string} projectPath
 * @returns {{ok: true}|{ok: false, code: string, message: string}}
 */
function _recoverWorkspaceJournalIfPresent(projectPath) {
  let realRoot;
  try {
    realRoot = fs.realpathSync(projectPath);
  } catch (err) {
    return { ok: false, code: 'SSOT_JOURNAL_RECOVERY_FAILED', message: `project root unreadable: ${err.message}` };
  }
  // Built from realRoot, not the nominal projectPath — see _workspaceTargetPaths'
  // own docblock for why the two can disagree even with no attack involved.
  const journalPath = workspaceJournalFilePath(realRoot);
  // #3582 PRR-Dual P2 finding 4: lstat + bound the journal itself before
  // ever reading or JSON-parsing it.
  const journalRead = _safeReadExistingFile(realRoot, journalPath, MAX_JOURNAL_FILE_BYTES, 'the pending transaction journal');
  if (!journalRead.ok) return journalRead;
  if (!journalRead.buf) return { ok: true };
  let parsed;
  try {
    parsed = JSON.parse(journalRead.buf.toString('utf8'));
  } catch (err) {
    return { ok: false, code: 'SSOT_JOURNAL_MALFORMED', message: `${journalPath} is not valid JSON: ${err.message}` };
  }
  const workspaceDoc = WORKSPACE_DOCUMENTS.find((d) => d.id === parsed.docId);
  if (!workspaceDoc) return { ok: false, code: 'SSOT_JOURNAL_MALFORMED', message: 'journal.docId does not name a known workspace document' };
  try {
    _validateWorkspaceJournalShape(parsed, workspaceDoc);
  } catch (err) {
    if (err instanceof ProjectDocsSsotError) return { ok: false, code: err.code, message: err.message };
    throw err;
  }
  const targets = _workspaceTargetPaths(realRoot, workspaceDoc);
  // Classify every target against its OWN recorded digests before touching
  // anything: an unknown third state on even one target refuses the whole
  // recovery rather than partially rolling back. Each read is itself
  // containment-safe and bounded (#3582 PRR-Dual BLOCKER finding 1 / P2
  // finding 4).
  for (const t of parsed.targets) {
    const absPath = targets[t.role];
    const read = _safeReadExistingFile(realRoot, absPath, MAX_WORKSPACE_TARGET_READ_BYTES, `${t.role} target`);
    if (!read.ok) return read;
    const currentDigest = read.buf ? _sha256Hex(read.buf) : null;
    const matchesBefore = t.existedBefore ? currentDigest === t.beforeDigest : read.buf === null;
    const matchesAfter = currentDigest === t.afterDigestExpected;
    if (!matchesBefore && !matchesAfter) {
      return { ok: false, code: 'SSOT_JOURNAL_UNKNOWN_STATE', message: `${t.role} target matches neither its recorded before- nor after-state; refusing to guess` };
    }
  }
  try {
    _rollbackWorkspaceJournalTargets(realRoot, targets, parsed.targets);
  } catch (err) {
    if (err instanceof ProjectDocsSsotError) return { ok: false, code: err.code, message: err.message };
    return { ok: false, code: 'SSOT_JOURNAL_RECOVERY_FAILED', message: err.message };
  }
  const removeJournal = _safeUnlinkIfExists(realRoot, journalPath, 'the pending transaction journal');
  if (!removeJournal.ok) return { ok: false, code: 'SSOT_JOURNAL_RECOVERY_FAILED', message: removeJournal.message };
  return { ok: true };
}

/**
 * Render the Registry's workspace-sections inner block (#3582): one line
 * per {@link WORKSPACE_DOCUMENTS} entry currently present in `manifest`,
 * naming its title, canonical redirect, and exact hash deep link — a pure
 * function of the manifest's current workspace-* entries, so re-rendering
 * it on every publish is naturally idempotent (never append-only
 * bookkeeping). Nested inside the EXISTING outer `MANAGED_REGISTRY_BEGIN`/
 * `END` markers so the pre-existing direct-publish-to-'registry' route's own
 * free-text writes outside this inner block are never touched.
 * @param {{id: number}} project
 * @param {{documents: object[]}} manifest
 * @returns {string} The inner block's own text, markers included.
 */
function renderWorkspaceRegistryBlock(project, manifest) {
  const present = WORKSPACE_DOCUMENTS.filter((d) => manifest.documents.some((doc) => doc.id === d.id));
  const lines = present.map((d) => {
    const hash = `#/projects/${project.id}?tab=docs&doc=${encodeURIComponent(d.id)}`;
    return `- **${d.title}**: [canonical](/ssot/${encodeURIComponent(project.id)}/${encodeURIComponent(d.id)}) · [direct link](${hash})`;
  });
  return `${WORKSPACE_REGISTRY_BLOCK_BEGIN}\n\n${lines.length ? lines.join('\n') : '_No workspace documents published yet._'}\n\n${WORKSPACE_REGISTRY_BLOCK_END}`;
}

/** The inner markers {@link renderWorkspaceRegistryBlock} nests inside the existing outer {@link MANAGED_REGISTRY_BEGIN}/{@link MANAGED_REGISTRY_END} markers (#3582). */
const WORKSPACE_REGISTRY_BLOCK_BEGIN = '<!-- tangleclaw:workspace-sections:begin -->';
const WORKSPACE_REGISTRY_BLOCK_END = '<!-- tangleclaw:workspace-sections:end -->';

/**
 * Splice {@link renderWorkspaceRegistryBlock}'s freshly rendered inner block
 * into the Registry's CURRENT full text (#3582): replaces an existing inner
 * block in place, or inserts a new one just inside the existing outer END
 * marker on first use — every byte outside the inner markers (including
 * anything the pre-existing direct-publish route's own caller wrote)
 * survives untouched. Refuses (never silently overwrites the whole file) if
 * the outer managed markers are themselves absent — same "unmanaged, will
 * not be overwritten" refusal {@link MANAGED_REGISTRY_BEGIN}'s own comment
 * already documents for the existing route.
 * @param {string} currentRegistryText
 * @param {string} innerBlock - From {@link renderWorkspaceRegistryBlock}.
 * @returns {string} The complete, updated registry file text.
 * @throws {ProjectDocsSsotError} `SSOT_REGISTRY_UNMANAGED`
 */
/**
 * How many non-overlapping times `marker` occurs in `text` (#3582 PRR-Dual
 * P2 finding 6) — the strict-structure check below refuses on more than
 * one occurrence of ANY marker, rather than silently matching only the
 * first via `indexOf`.
 * @param {string} text
 * @param {string} marker
 * @returns {number}
 */
function _countMarkerOccurrences(text, marker) {
  let count = 0;
  let idx = text.indexOf(marker);
  while (idx !== -1) {
    count++;
    idx = text.indexOf(marker, idx + marker.length);
  }
  return count;
}

function spliceWorkspaceRegistryBlock(currentRegistryText, innerBlock) {
  const bad = (message) => { throw new ProjectDocsSsotError('SSOT_REGISTRY_UNMANAGED', message); };

  // #3582 PRR-Dual P2 finding 6: exactly one ordered outer begin/end pair —
  // not merely "both present somewhere", via `indexOf` alone, which is
  // blind to a duplicate.
  const outerBeginCount = _countMarkerOccurrences(currentRegistryText, MANAGED_REGISTRY_BEGIN);
  const outerEndCount = _countMarkerOccurrences(currentRegistryText, MANAGED_REGISTRY_END);
  if (outerBeginCount === 0 || outerEndCount === 0) {
    bad('the Registry carries no tangleclaw:managed-registry markers and will not be overwritten');
  }
  if (outerBeginCount > 1 || outerEndCount > 1) {
    bad('the Registry carries duplicate tangleclaw:managed-registry markers and will not be overwritten');
  }
  const outerBeginAt = currentRegistryText.indexOf(MANAGED_REGISTRY_BEGIN);
  const outerEndAt = currentRegistryText.indexOf(MANAGED_REGISTRY_END);
  if (outerEndAt < outerBeginAt + MANAGED_REGISTRY_BEGIN.length) {
    bad('the Registry\'s managed markers are reversed or overlapping and will not be overwritten');
  }

  // Exactly one ordered inner pair, or neither (first use) — never a lone
  // begin/end, never a duplicate.
  const innerBeginCount = _countMarkerOccurrences(currentRegistryText, WORKSPACE_REGISTRY_BLOCK_BEGIN);
  const innerEndCount = _countMarkerOccurrences(currentRegistryText, WORKSPACE_REGISTRY_BLOCK_END);
  if (innerBeginCount === 0 && innerEndCount === 0) {
    // First use: insert just inside the outer END marker, after whatever
    // free text is already there.
    const before = currentRegistryText.slice(0, outerEndAt);
    const after = currentRegistryText.slice(outerEndAt);
    return `${before.replace(/\s*$/, '')}\n\n${innerBlock}\n\n${after}`;
  }
  if (innerBeginCount !== 1 || innerEndCount !== 1) {
    bad('the Registry carries a malformed (duplicate or partial) workspace-sections inner block and will not be overwritten');
  }
  const innerBeginAt = currentRegistryText.indexOf(WORKSPACE_REGISTRY_BLOCK_BEGIN);
  const innerEndAt = currentRegistryText.indexOf(WORKSPACE_REGISTRY_BLOCK_END);
  // The inner pair must be wholly INSIDE the outer region, correctly
  // ordered — begin before end, and both strictly between the outer markers.
  const innerWhollyInsideOuter = innerBeginAt > outerBeginAt
    && innerEndAt >= innerBeginAt + WORKSPACE_REGISTRY_BLOCK_BEGIN.length
    && innerEndAt + WORKSPACE_REGISTRY_BLOCK_END.length <= outerEndAt;
  if (!innerWhollyInsideOuter) {
    bad('the Registry\'s workspace-sections inner block is not wholly inside the managed outer region (reversed, partial, or escaping it) and will not be overwritten');
  }
  const before = currentRegistryText.slice(0, innerBeginAt);
  const after = currentRegistryText.slice(innerEndAt + WORKSPACE_REGISTRY_BLOCK_END.length);
  return `${before}${innerBlock}${after}`;
}

/**
 * Publish one workspace document for `project` (#3582): operator-proof CAS
 * publish, auto-manifest-registration on first publish, and a coherent
 * managed-Registry update — all three or none, via a durable abort-journal
 * (see {@link _recoverWorkspaceJournalIfPresent} for the recovery half this
 * same journal format drives). Serialized per project so two concurrent
 * publishes for the SAME project never race each other's preflight; the
 * entire mutation section after acquiring that lock runs synchronously, no
 * `await` inside it, matching the frozen contract.
 * @param {{id: number, path: string}} project
 * @param {{id: string, section: string, title: string, path: string}} workspaceDoc - One {@link WORKSPACE_DOCUMENTS} entry.
 * @param {{content: string, baseSha256: string}} body
 * @param {{sharedGroupDocs?: object[], controlRefused?: function(): boolean}} [opts]
 * @returns {Promise<{status: number, error?: string, code?: string, extra?: object, sha256?: string, manifestRevision?: number}>}
 */
async function publishWorkspaceDocument(project, workspaceDoc, body, opts = {}) {
  const sharedGroupDocs = opts.sharedGroupDocs || [];
  const controlRefused = opts.controlRefused || (() => false);
  return sharedDocs.serialize(`workspace-publish:${project.id}`, () => {
    if (controlRefused()) return { status: 409, error: 'This project is held or stopped', code: 'CONTROL_HELD' };

    // ---- PREFLIGHT: pure computation, nothing written yet. resolveEffectiveManifest
    // itself recovers (rolls back) any journal a crashed prior attempt left behind,
    // before this preflight ever reads the manifest it returns. ----
    const resolved = resolveEffectiveManifest(project.path, { sharedGroupDocs });
    if (!resolved.ok) return { status: 409, error: resolved.message, code: resolved.code };

    let realRoot;
    try {
      realRoot = fs.realpathSync(project.path);
    } catch (err) {
      return { status: 404, error: 'Not found', code: 'NOT_FOUND', extra: { cause: err.message } };
    }
    const targets = _workspaceTargetPaths(realRoot, workspaceDoc);

    const contentSnap = _snapshotJournalTarget(realRoot, 'content', workspaceDoc.path, targets.content, 'the document');
    if (!contentSnap.ok) return { status: 409, error: contentSnap.message, code: contentSnap.code };
    const contentBefore = contentSnap.snapshot;
    if (contentBefore.existedBefore) {
      if (body.baseSha256 === 'absent' || body.baseSha256 !== contentBefore.beforeDigest) {
        return {
          status: 409, error: 'The document changed since baseSha256 was read; publish again against the current content',
          code: 'SSOT_PUBLISH_CONFLICT', extra: { currentSha256: contentBefore.beforeDigest }
        };
      }
    } else if (body.baseSha256 !== 'absent') {
      return { status: 409, error: 'baseSha256 claims an existing file, but none exists; use "absent" for a new file', code: 'SSOT_PUBLISH_CONFLICT' };
    }

    const existingDocEntry = resolved.manifest.documents.find((d) => d.id === workspaceDoc.id);
    if (existingDocEntry) {
      // #3582 PRR-Dual P2 finding 5: a workspace-* id already in the
      // manifest must still carry its canonical title/path/kind/required —
      // never publish real content to the canonical path while a hand-
      // edited (or corrupted) manifest entry still points the reader
      // somewhere else, or describes it differently.
      const fields = [];
      if (existingDocEntry.title !== workspaceDoc.title) fields.push('title');
      if (existingDocEntry.path !== workspaceDoc.path) fields.push('path');
      if (existingDocEntry.kind !== 'markdown') fields.push('kind');
      if (existingDocEntry.required !== false) fields.push('required');
      if (fields.length) {
        return {
          status: 409,
          error: `${workspaceDoc.id}'s manifest entry has been altered (${fields.join(', ')} no longer match the canonical value) and will not be published to while inconsistent`,
          code: 'SSOT_WORKSPACE_ENTRY_MISMATCH',
          extra: { fields }
        };
      }
    }
    // Strip the read-only `provenance` field resolveEffectiveManifest adds —
    // never persisted; re-derived fresh on every future read.
    const ownDocuments = resolved.manifest.documents
      .filter((d) => d.provenance !== 'shared-group')
      .map(({ provenance, ...rest }) => rest);
    const nextManifestObject = existingDocEntry
      ? { version: resolved.manifest.version, revision: resolved.manifest.revision, documents: ownDocuments }
      : { version: resolved.manifest.version, revision: resolved.manifest.revision + 1,
        documents: [...ownDocuments, { id: workspaceDoc.id, title: workspaceDoc.title, path: workspaceDoc.path, kind: 'markdown', required: false }] };
    const manifestNeedsWrite = !existingDocEntry;
    const manifestSnap = _snapshotJournalTarget(realRoot, 'manifest', WORKSPACE_MANIFEST_RELPATH, targets.manifest, 'the document manifest');
    if (!manifestSnap.ok) return { status: 409, error: manifestSnap.message, code: manifestSnap.code };
    const manifestBefore = manifestSnap.snapshot;

    const registryRead = _safeReadExistingFile(realRoot, targets.registry, MAX_WORKSPACE_TARGET_READ_BYTES, 'the Registry');
    if (!registryRead.ok) return { status: 409, error: registryRead.message, code: registryRead.code };
    if (!registryRead.buf) return { status: 409, error: 'The Registry does not exist for this project', code: 'SSOT_REGISTRY_UNMANAGED' };
    const currentRegistryText = registryRead.buf.toString('utf8');
    const manifestForRegistry = { documents: [...nextManifestObject.documents, { id: workspaceDoc.id }] };
    let newRegistryText;
    try {
      newRegistryText = spliceWorkspaceRegistryBlock(currentRegistryText, renderWorkspaceRegistryBlock(project, manifestForRegistry));
    } catch (err) {
      if (err instanceof ProjectDocsSsotError) return { status: 409, error: err.message, code: err.code };
      throw err;
    }
    const registryBefore = { role: 'registry', relPath: WORKSPACE_REGISTRY_RELPATH, existedBefore: true,
      beforeBase64: registryRead.buf.toString('base64'), beforeByteLength: registryRead.buf.length, beforeDigest: _sha256Hex(registryRead.buf) };

    const contentBuf = Buffer.from(body.content, 'utf8');
    const manifestBuf = Buffer.from(JSON.stringify(nextManifestObject), 'utf8');
    const registryBuf = Buffer.from(newRegistryText, 'utf8');

    // ---- DURABLE COMMIT POINT: once this write returns, the transaction WILL be resolved (committed if it finishes below, rolled back if anything interrupts it) by whoever next looks. ----
    const journal = {
      schemaVersion: WORKSPACE_JOURNAL_SCHEMA_VERSION,
      docId: workspaceDoc.id,
      targets: [
        { ...contentBefore, afterDigestExpected: _sha256Hex(contentBuf) },
        manifestNeedsWrite
          ? { ...manifestBefore, afterDigestExpected: _sha256Hex(manifestBuf) }
          // The manifest is only ever already-registered (manifestBefore.existedBefore===true)
          // when manifestNeedsWrite is false — the workspace-* id can only have
          // reached resolved.manifest.documents via a PRIOR write to this same
          // override file. Its after-state is identical to its before-state:
          // this transaction does not touch it.
          : { ...manifestBefore, afterDigestExpected: manifestBefore.beforeDigest },
        { ...registryBefore, afterDigestExpected: _sha256Hex(registryBuf) }
      ]
    };
    const journalPath = workspaceJournalFilePath(realRoot);
    const journalWrite = _safeWriteAtomic(realRoot, journalPath, JSON.stringify(journal), 'ssot-workspace-journal', 'the pending transaction journal');
    if (!journalWrite.ok) return { status: 409, error: journalWrite.message, code: journalWrite.code };

    try {
      // Each write rechecks containment immediately before it runs (#3582
      // PRR-Dual BLOCKER finding 1) — never relying on the snapshot phase's
      // earlier checks alone.
      const w1 = _safeWriteAtomic(realRoot, targets.content, contentBuf, 'ssot-workspace-content', 'the document');
      if (!w1.ok) throw new ProjectDocsSsotError(w1.code, w1.message);
      if (manifestNeedsWrite) {
        const w2 = _safeWriteAtomic(realRoot, targets.manifest, manifestBuf, 'ssot-workspace-manifest', 'the document manifest');
        if (!w2.ok) throw new ProjectDocsSsotError(w2.code, w2.message);
      }
      const w3 = _safeWriteAtomic(realRoot, targets.registry, registryBuf, 'ssot-workspace-registry', 'the Registry');
      if (!w3.ok) throw new ProjectDocsSsotError(w3.code, w3.message);
      // Verify every after-digest actually landed before the journal is
      // removed — only past this point is the commit allowed to be visible.
      for (const t of journal.targets) {
        const verify = _safeReadExistingFile(realRoot, targets[t.role], MAX_WORKSPACE_TARGET_READ_BYTES, `${t.role} target`);
        if (!verify.ok || !verify.buf || _sha256Hex(verify.buf) !== t.afterDigestExpected) {
          throw new ProjectDocsSsotError('SSOT_PUBLISH_WRITE_FAILED', `${t.role} target did not verify after writing`);
        }
      }
    } catch (err) {
      try {
        _rollbackWorkspaceJournalTargets(realRoot, targets, journal.targets);
        const removeJournal = _safeUnlinkIfExists(realRoot, journalPath, 'the pending transaction journal');
        if (!removeJournal.ok) throw new ProjectDocsSsotError(removeJournal.code, removeJournal.message);
      } catch { // prawduct:allow prawduct/broad-except -- rollback-of-a-rollback is a second, separate failure; the journal stays and this call fails closed regardless of which of the two errors surfaces
        return { status: 500, error: `Write failed and could not be rolled back; a pending transaction journal was retained: ${err.message}`, code: 'SSOT_JOURNAL_RECOVERY_FAILED' };
      }
      return { status: 500, error: `Could not write the document: ${err.message}`, code: 'SSOT_PUBLISH_WRITE_FAILED' };
    }

    const removeJournal = _safeUnlinkIfExists(realRoot, journalPath, 'the pending transaction journal');
    if (!removeJournal.ok) return { status: 500, error: `All writes landed but the journal could not be removed: ${removeJournal.message}`, code: 'SSOT_JOURNAL_RECOVERY_FAILED' };

    return { status: 200, sha256: _sha256Hex(contentBuf), manifestRevision: nextManifestObject.revision };
  });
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
  // #3582: recover (always toward rollback — see _recoverWorkspaceJournalIfPresent's
  // own docblock) a pending workspace-publish transaction BEFORE this function
  // reads anything else, so no reader (this one included) ever observes a
  // cross-file in-flight state. A recovery failure is reported the same way a
  // malformed manifest already is — refuse, never guess.
  const recovered = _recoverWorkspaceJournalIfPresent(projectPath);
  if (!recovered.ok) return { ok: false, code: recovered.code, message: recovered.message };

  // #3582 PRR-Dual round 2 mandatory item 1: the manifest load below used to
  // be a direct, unbounded fs.readFileSync with no symlink/containment check
  // at all -- the one normal (non-recovery) read path that _recoverWorkspaceJournalIfPresent's
  // own hardening never covered. Routed through the same safe, bounded,
  // realRoot-anchored helper every other #3582 target read already uses.
  let realRoot;
  try {
    realRoot = fs.realpathSync(projectPath);
  } catch (err) {
    return { ok: false, code: 'MANIFEST_UNREADABLE', message: `project root unreadable: ${err.message}` };
  }

  const sharedGroupDocs = Array.isArray(opts.sharedGroupDocs) ? opts.sharedGroupDocs : [];
  const warnings = [];
  const manifestPath = manifestFilePath(realRoot);
  const manifestRead = _safeReadExistingFile(realRoot, manifestPath, MAX_WORKSPACE_TARGET_READ_BYTES, 'the document manifest');
  if (!manifestRead.ok) return { ok: false, code: manifestRead.code, message: manifestRead.message };
  const raw = manifestRead.buf ? manifestRead.buf.toString('utf8') : null;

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
  provisionProjectDocsIfAbsent,
  // #3582: the five fixed workspace-publish artifacts and their transaction —
  // the journal and Registry-splicing internals are exercised only through
  // these two entry points (resolveEffectiveManifest for recovery,
  // publishWorkspaceDocument for a new transaction), not called directly.
  // The two size bounds are exported only so tests can construct an exact-
  // boundary fixture deterministically, not for another module to reuse.
  WORKSPACE_DOCUMENTS,
  workspaceDocumentForSection,
  workspaceJournalFilePath,
  publishWorkspaceDocument,
  MAX_WORKSPACE_TARGET_READ_BYTES,
  MAX_JOURNAL_FILE_BYTES,
  WORKSPACE_REGISTRY_BLOCK_BEGIN,
  WORKSPACE_REGISTRY_BLOCK_END
};
