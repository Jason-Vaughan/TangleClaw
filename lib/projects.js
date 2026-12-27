'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const projectOnboardingRules = require('./project-onboarding-rules');
const projectAuthoritySettings = require('./project-authority-settings');
const git = require('./git');
const engines = require('./engines');
const subagentParallelization = require('./subagent-parallelization');
const gitHooks = require('./git-hooks');
const gitTemplate = require('./git-template');
const projectPaths = require('./project-paths');
const projectDocsSsot = require('./project-docs-ssot');
const projectPrawductState = require('./project-prawduct-state');
const tangleclawHome = require('./tangleclaw-home');
const provenance = require('./provenance');
const wrapStepOverrides = require('./wrap-step-overrides');
const wrapDefaultPipeline = require('./wrap-default-pipeline');
const actions = require('./actions');
const tmux = require('./tmux');
const sessions = require('./sessions');
const startupDialog = require('./startup-dialog');
const folderTrust = require('./folder-trust');
const sessionOwnership = require('./session-ownership');
const continuity = require('./continuity');
const strandedWraps = require('./stranded-wraps');
const strandedCheck = require('./stranded-check');
const sessionLeftovers = require('./session-leftovers');
const dirScanner = require('./dir-scanner');
const launchAgentScan = require('./launchagent-scan');
const engineErrors = require('./engine-errors');
const engineModels = require('./engine-models');
const profileReconciler = require('./profile-reconciler');
const { readProjectFacts } = require('./project-facts');
const {
  DEFAULT_PROJECT_CONFIG, RELEASE_MODES, RELEASE_MODE_ALIASES, resolveReleaseMode, nextReleaseMode,
  PASTE_RULES_MODES, RECOVERY_MODES, UNREADY_WINDOW_MIN_MINUTES, UNREADY_WINDOW_MAX_MINUTES,
  WORKLOAD_NUDGE_KEYS, workloadNudgeProblem, resolveWorkloadNudge,
  AIDER_EXTENSION_KEY, aiderSettingsProblem, aiderSettingsConsistencyProblem, mergeAiderSettings,
  resolveAiderSettings
} = require('./project-config');
const { createLogger } = require('./logger');
const { TCC_PROTECTED_FOLDERS_PROSE } = require('./tcc-folders');
const medusaWake = require('./medusa-wake');
const projectsAsyncIo = require('./projects-async-io');
const updateGate = require('./update-gate');
const workspaceRenameCheck = require('./workspace-rename-check');
const medusaToggleSync = require('./medusa-toggle-sync');

const log = createLogger('projects');

// How long a projects-directory read may take before this server stops waiting.
// Not a performance budget — a local readdir is sub-millisecond. It exists because
// a TCC-protected path on macOS does not fail, it never returns, and a request
// that hangs forever is indistinguishable to the operator from a dead server.
// Generous enough that a slow network mount still succeeds.
const PROJECT_SCAN_TIMEOUT_MS = 5000;

// How much earlier a WALK gives up than the request that raced it. The two
// bounds are not redundant: the race can only answer the request, while the walk
// can stop itself and hand back what it found. Give them the same instant and
// the race wins the tie — the caller gets "this path did not respond" for a
// directory that was responding, just slowly, and the partial results the walk
// had already gathered are thrown away. The inner bound therefore fires first,
// leaving the race as what it is for: the backstop for a call that never returns
// at all, where there is nothing to hand back and nobody to hand it to.
const PROJECT_SCAN_WALK_MARGIN_MS = 250;

// What the CHILD is actually given, derived once so the two request sites and the
// log that reports it cannot disagree. They already did: the truncation warning
// printed the full 5000 while the walk had been handed 4750, so an operator
// reading the log was told a budget nothing was ever measured against.
const PROJECT_WALK_BUDGET_MS = PROJECT_SCAN_TIMEOUT_MS - PROJECT_SCAN_WALK_MARGIN_MS;

const PROJECT_NAME_REGEX = /^[a-zA-Z0-9 _-]+$/;

// ── Password Hashing ──

// Re-exported, not defined here. TangleClaw's own front door needs the same
// scrypt hash/verify this module used for the delete guard, and two copies of a
// hash function is a security defect rather than a duplication one. `lib/password.js`
// owns them; the names stay so every existing `projects.hashPassword` caller is
// unchanged.
const { hashPassword, verifyPassword } = require('./password');

/**
 * Check the delete password. Returns true if allowed (no password set, or password matches).
 * @param {string|undefined} providedPassword - Password from request body
 * @returns {{ allowed: boolean, error: string|null }}
 */
function checkDeletePassword(providedPassword) {
  const config = store.config.load();
  if (!config.deletePassword) {
    return { allowed: true, error: null };
  }
  if (!providedPassword) {
    return { allowed: false, error: 'Password required for this operation' };
  }
  // Support both hashed and plain text passwords (migration path)
  if (config.deletePassword.includes(':')) {
    // Hashed format
    if (verifyPassword(providedPassword, config.deletePassword)) {
      return { allowed: true, error: null };
    }
  } else {
    // Legacy plaintext — verify then upgrade to hash
    if (providedPassword === config.deletePassword) {
      // Upgrade to hashed format
      config.deletePassword = hashPassword(providedPassword);
      store.config.save(config);
      log.info('Upgraded deletePassword to hashed format');
      return { allowed: true, error: null };
    }
  }
  log.warn('Delete password verification failed');
  return { allowed: false, error: 'Incorrect password' };
}

// ── Feature Index (#207) ──

const FEATURE_INDEX_FILENAME = 'FEATURES.md';

const FEATURE_INDEX_TEMPLATE = `# Feature Index

<!--
Maintained automatically: the wrap-step handler appends
stubs when PRs touch new files. Fill in descriptions before
next wrap.

Format: - **Name** — short description. \`file.js\` plus stable anchors:
\`file.js#symbolName\` for a function/const, or a literal route string
for server routes. NO :line pointers — nothing re-verifies them, so
they rot.
-->

## UI / Web

## Server / API

## Governance / Engines

## CLI / Tooling
`;

/**
 * Seed a FEATURES.md template at the project root if one does not already
 * exist. Idempotent — never overwrites an existing file (preserves any
 * hand-authored content). Called from `updateProject` whenever
 * `featureIndexEnabled` is set to true.
 *
 * Non-throwing: a failed write is logged and swallowed. A missing file is
 * benign for the rest of the system (Chunk 2 injection treats absence as
 * "skip"; Chunk 3 wrap-step treats absence as "skip").
 *
 * @param {string} projectPath - Absolute path to the project directory
 * @returns {boolean} true if a file was created, false if pre-existing or failed
 */
function _seedFeatureIndexFile(projectPath) {
  try {
    const filePath = path.join(projectPath, FEATURE_INDEX_FILENAME);
    if (fs.existsSync(filePath)) {
      return false;
    }
    fs.writeFileSync(filePath, FEATURE_INDEX_TEMPLATE);
    log.info('Seeded FEATURES.md from template', { projectPath });
    return true;
  } catch (err) {
    log.warn('Failed to seed FEATURES.md', { projectPath, error: err.message });
    return false;
  }
}

// ── Project Map (PIDX #360, #356) ──

const PROJECT_MAP_FILENAME = 'PROJECT-MAP.md';

// Top-level directory names that are never useful in a "where things live" map.
// Mirrors the features-toc EXCLUDED_PREFIXES set; leading-dot directories are
// filtered separately (hidden content).
const PROJECT_MAP_EXCLUDED_DIRS = new Set([
  'node_modules', 'dist', 'coverage', 'build', '.git'
]);

const PROJECT_MAP_HEADER = `# Project Map

<!--
A "where things live" map: the structural table-of-contents the agent consults
FIRST before grepping or filesystem search. The top-level-directory skeleton is
auto-generated (seeded on toggle-on, refreshed by the project-map wrap-step);
fill in the descriptions. Distinct from FEATURES.md (#207), which maps features
to file paths — this maps the layout itself.
-->
`;

// The two auto-maintained section headings. The seed writer + the slice-3
// freshness wrap-step both key off these exact strings, so they live as
// constants (one source of truth — a heading rename can't desync the two).
const PROJECT_MAP_STRUCTURE_HEADING = '## Structure';
const PROJECT_MAP_SHARED_HEADING = '## Shared directories / doc groups';

// Matches a Structure-section directory bullet, e.g.
// "- `lib/` — <!-- describe -->". Captures the directory name (no slash).
// The em-dash (U+2014) separates the path from its curated description; the
// bullet's whole list item — continuation lines included — is preserved
// verbatim on refresh so descriptions survive (`_bulletItemEnd`, #1363).
const PROJECT_MAP_DIR_LINE_RE = /^- `(.+?)\/`\s+—/;

// Placeholder body emitted when a project has no indexable top-level dirs.
const PROJECT_MAP_NO_DIRS_PLACEHOLDER = '<!-- no top-level directories detected -->';

/**
 * List the project's top-level directories worth putting in the map, sorted.
 * Excludes vendored/build dirs and any hidden (leading-dot) directory.
 *
 * Non-throwing: an unreadable project root yields an empty list (the caller
 * still seeds a valid file with an empty skeleton).
 *
 * @param {string} projectPath - Absolute path to the project directory
 * @returns {string[]} Sorted top-level directory names (no trailing slash)
 */
function _listTopLevelDirs(projectPath) {
  let entries;
  try {
    entries = fs.readdirSync(projectPath, { withFileTypes: true });
  } catch (err) {
    log.warn('Failed to read project root for PROJECT-MAP skeleton', { projectPath, error: err.message });
    return [];
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) => !name.startsWith('.') && !PROJECT_MAP_EXCLUDED_DIRS.has(name))
    .sort();
}

/**
 * Build the full PROJECT-MAP.md seed content: header + an auto-generated
 * top-level-directory skeleton (each dir a describe-stub) + a placeholder
 * Shared-directories section (populated by slice 2 / the wrap-step).
 *
 * @param {string} projectPath - Absolute path to the project directory
 * @returns {string}
 */
function _buildProjectMapContent(projectPath, groups = []) {
  const dirs = _listTopLevelDirs(projectPath);
  const structureLines = dirs.length > 0
    ? dirs.map((d) => `- \`${d}/\` — <!-- describe -->`).join('\n')
    : PROJECT_MAP_NO_DIRS_PLACEHOLDER;
  return `${PROJECT_MAP_HEADER}
${PROJECT_MAP_STRUCTURE_HEADING}

${structureLines}

${PROJECT_MAP_SHARED_HEADING}

${_buildSharedDirsSection(groups)}
`;
}


/**
 * Render the "Shared directories / doc groups" section body — a pointer, never
 * an identifier, a path, or a count. Pure; takes the already-collected
 * `groups` shape (only to decide which of the two fixed sentences applies).
 *
 * **This deliberately publishes no names, no paths, and no count.**
 * `PROJECT-MAP.md` is a tracked file that managed projects commit and
 * routinely push to public remotes, but shared-doc group membership is *this
 * install's* configuration: two clones of the same project on different
 * machines legitimately disagree about it, in COUNT as much as in identity.
 * Rendering the count once wrote `N shared-doc group(s)` into this file,
 * which differs between two checkouts of one repository exactly the way a
 * name or path would — the #1619 rule ("nothing GENERATED into them differs
 * between two checkouts of one repository") applies to a count the same as
 * to an identifier (#1705). A membership-gated choice between two fixed
 * sentences (empty vs. non-empty) has the identical defect: it still varies
 * with this checkout's own local membership, which A1705 requires be
 * repository-tracked-input-only. The section is now ONE fixed sentence for
 * every project, whether a member of zero groups or several.
 *
 * The operator reads the actual membership, and its count, in the TangleClaw
 * UI, where it is per-install state rather than committed content.
 *
 * This is the opposite call from `engines._buildSharedDocsSection`, which DOES
 * name shared docs — those opted in per-doc via `injectIntoConfig` and are
 * unusable without their names. The distinction is written out at `tildeHomePath`
 * in `lib/project-paths.js`; do not generalize either one without reading it.
 *
 * @param {Array<{name:string, sharedDir:string|null, docs:Array<{name:string}>}>} groups - Unused; kept so callers need not branch on it.
 * @returns {string} Markdown for the section body — never any group name, path, or count.
 */
function _buildSharedDirsSection(groups) { // eslint-disable-line no-unused-vars
  return '_Shared-doc group membership is machine-local state, not project structure, so it is not '
    + 'published here — see the TangleClaw UI for this install\'s groups._';
}

/**
 * Collect a project's shared-doc group membership into the shape
 * `_buildSharedDirsSection` consumes: each group's name, absolute sharedDir, and
 * registered docs. Non-throwing — a store error yields `[]` (the map still seeds
 * with the "not a member" note).
 *
 * @param {number} projectId - Project id
 * @param {object} [deps] - Injected for testability
 * @param {object} [deps.store] - Store module (defaults to this module's store)
 * @returns {Array<{name:string, sharedDir:string|null, docs:Array<{name:string}>}>}
 */
function _collectProjectGroups(projectId, deps = {}) {
  const st = deps.store || store;
  try {
    const groups = st.projectGroups.getByProject(projectId) || [];
    return groups.map((g) => ({
      name: g.name,
      sharedDir: g.sharedDir || null,
      docs: (st.sharedDocs.getByGroup(g.id) || []).map((d) => ({ name: d.name }))
    }));
  } catch (err) {
    log.warn('Failed to collect shared-doc groups for PROJECT-MAP', { projectId, error: err.message });
    return [];
  }
}

/**
 * Seed a PROJECT-MAP.md at the project root if one does not already exist.
 * Idempotent — never overwrites an existing file (preserves curated content).
 * Called from `updateProject` whenever `projectMapEnabled` is set to true.
 *
 * Non-throwing: a failed write is logged and swallowed. A missing file is benign
 * (the prime pointer treats absence as "skip"; the wrap-step treats it as "skip").
 *
 * @param {string} projectPath - Absolute path to the project directory
 * @param {Array<{name:string, sharedDir:string|null, docs:Array<{name:string}>}>} [groups] - Shared-doc group membership (PIDX slice 2)
 * @returns {boolean} true if a file was created, false if pre-existing or failed
 */
function _seedProjectMapFile(projectPath, groups = []) {
  try {
    const filePath = path.join(projectPath, PROJECT_MAP_FILENAME);
    if (fs.existsSync(filePath)) {
      return false;
    }
    fs.writeFileSync(filePath, _buildProjectMapContent(projectPath, groups));
    log.info('Seeded PROJECT-MAP.md from template', { projectPath });
    return true;
  } catch (err) {
    log.warn('Failed to seed PROJECT-MAP.md', { projectPath, error: err.message });
    return false;
  }
}

// ── Project Map freshness (PIDX slice 3, #360, #356) ──
//
// The slice-3 wrap-step (`lib/wrap-steps/project-map.js`) keeps the two
// auto-maintained sections current on every wrap. Refresh is section-scoped,
// not a full regenerate: only the bodies of `## Structure` and
// `## Shared directories / doc groups` are rewritten — the header comment,
// curated per-directory descriptions, and any operator-added sections survive
// verbatim. The merge is byte-exact-idempotent (refreshing already-fresh
// content returns it unchanged), which is what lets the wrap-step use a plain
// `newContent === existing` equality as its drift signal.

/**
 * Parse the directory names currently listed in the `## Structure` section.
 * Used by the wrap-step to compute added/removed dirs for the audit body line.
 * Returns `[]` when the section is absent.
 *
 * @param {string} content - Full PROJECT-MAP.md content
 * @returns {string[]} Directory names (no trailing slash), in file order
 */
function _parseStructureDirs(content) {
  const lines = String(content || '').split('\n');
  const start = lines.findIndex((l) => l.trim() === PROJECT_MAP_STRUCTURE_HEADING);
  if (start === -1) return [];
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break;
    const m = lines[i].match(PROJECT_MAP_DIR_LINE_RE);
    if (m) out.push(m[1]);
  }
  return out;
}

/**
 * Replace the body of a `## ` section (everything after the heading up to the
 * next `## ` heading or EOF) with `newBody`, preserving the heading, the
 * canonical blank-line padding, and ALL content outside the section. Returns
 * the content unchanged when the heading is absent — an operator who deleted
 * the section owns that choice; the refresh never re-adds it.
 *
 * @param {string} content
 * @param {string} heading - Exact heading text, e.g. '## Structure'
 * @param {string} newBody - Replacement body (no surrounding blank lines)
 * @returns {string}
 */
function _replaceSectionBody(content, heading, newBody) {
  const lines = String(content || '').split('\n');
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) return content;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) { end = i; break; }
  }
  const before = lines.slice(0, start + 1);
  const after = lines.slice(end);
  return [...before, '', ...newBody.split('\n'), '', ...after].join('\n');
}

/**
 * Where the markdown list item starting at `lines[start]` ends: the index of
 * the first line that is not part of it. A description that wraps is written
 * as continuation lines indented under the bullet, and those belong to the
 * item — reading only the bullet's own line is what cut wrapped descriptions
 * off mid-sentence (#1363). The item continues through:
 *
 * - any text line that does not open a new block at column 0: indented
 *   continuation text, a nested list, or a wrapped line written without
 *   indentation (which markdown also renders as part of the item);
 * - blank lines, but only when an indented line follows them, since a list
 *   item can hold more than one paragraph.
 *
 * It ends at the next list item, heading or horizontal rule, at a blank line
 * followed by an unindented line, or at the end of the file. Prose written
 * directly under a bullet with no blank line between is part of that bullet,
 * as markdown renders it, so it moves and goes with that directory. Trailing blank lines are never
 * part of the item, so the section's own spacing is not duplicated.
 *
 * @param {string[]} lines - The file, split on newlines
 * @param {number} start - Index of the item's `- ` line
 * @returns {number} Index one past the item's last line
 */
function _bulletItemEnd(lines, start) {
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    // Any text that does not open a new top-level block at column 0. Indented
    // lines, including a nested list, never match those, so they continue too.
    // A `#1363`-style issue reference at the start of a wrapped line is text,
    // not a heading, and a `---` / `***` rule is a block of its own.
    if (line.trim() !== '' && !/^([-*+]|\d+[.)])\s/.test(line) && !/^#{1,6}(\s|$)/.test(line)
      && !/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      end += 1;
      continue;
    }
    if (line.trim() === '') {
      let next = end;
      while (next < lines.length && lines[next].trim() === '') next += 1;
      if (next < lines.length && /^[ \t]+\S/.test(lines[next])) {
        end = next;
        continue;
      }
    }
    break;
  }
  return end;
}

/**
 * Build a refreshed `## Structure` body from the live directory list,
 * preserving curated descriptions on surviving directories (each one's
 * existing bullet is kept verbatim, continuation lines included), adding `<!-- describe -->` stubs for
 * new directories, and dropping bullets for directories that no longer exist.
 * Output order follows `currentDirs` (sorted by the caller) — matching the seed.
 *
 * Only recognized dir bullets carry across, each as its whole list item: a
 * description that wraps onto further lines keeps them (`_bulletItemEnd`).
 * Prose in the Structure section that is not part of a dir bullet is NOT
 * preserved — it belongs in an operator-owned section, which the
 * section-scoped refresh leaves untouched.
 *
 * @param {string} existingContent - The full current PROJECT-MAP.md
 * @param {string[]} currentDirs - Live top-level dir names (no slash), sorted
 * @returns {string}
 */
function _mergeStructureBody(existingContent, currentDirs) {
  const lines = String(existingContent || '').split('\n');
  const start = lines.findIndex((l) => l.trim() === PROJECT_MAP_STRUCTURE_HEADING);
  const existingByDir = {};
  if (start !== -1) {
    for (let i = start + 1; i < lines.length; i++) {
      if (/^##\s/.test(lines[i])) break;
      const m = lines[i].match(PROJECT_MAP_DIR_LINE_RE);
      if (!m) continue;
      const end = _bulletItemEnd(lines, i);
      existingByDir[m[1]] = lines.slice(i, end).join('\n');
    }
  }
  if (!Array.isArray(currentDirs) || currentDirs.length === 0) {
    return PROJECT_MAP_NO_DIRS_PLACEHOLDER;
  }
  return currentDirs
    .map((d) => existingByDir[d] || `- \`${d}/\` — <!-- describe -->`)
    .join('\n');
}

/**
 * Refresh a PROJECT-MAP.md's auto-maintained sections against live project
 * state: the Structure skeleton (`currentDirs`, curated descriptions preserved)
 * and the Shared-directories snapshot (`groups`). Everything else — the header
 * and any operator-added sections — is preserved verbatim. Pure: no filesystem
 * or store access (the caller supplies dirs + groups). Idempotent: refreshing
 * already-fresh content returns it byte-for-byte (the wrap-step's drift signal).
 *
 * @param {string} existingContent - Current PROJECT-MAP.md content
 * @param {string[]} currentDirs - From `_listTopLevelDirs`
 * @param {Array<{name:string, sharedDir:string|null, docs:Array<{name:string}>}>} [groups] - From `_collectProjectGroups`
 * @returns {string} Refreshed content
 */
function _refreshProjectMapContent(existingContent, currentDirs, groups = []) {
  // Merge against the ORIGINAL content (reads curated descriptions) BEFORE the
  // structure splice replaces them; the two sections are disjoint so the
  // shared-section splice can chain off the result.
  const structureBody = _mergeStructureBody(existingContent, currentDirs);
  let content = _replaceSectionBody(existingContent, PROJECT_MAP_STRUCTURE_HEADING, structureBody);
  content = _replaceSectionBody(content, PROJECT_MAP_SHARED_HEADING, _buildSharedDirsSection(groups));
  return content;
}

// ── Validation ──

/**
 * Validate a project name.
 * @param {string} name - Project name to validate
 * @returns {{ valid: boolean, error: string|null }}
 */
function validateName(name) {
  if (!name || typeof name !== 'string') {
    return { valid: false, error: 'Project name is required' };
  }
  if (name.length > 64) {
    return { valid: false, error: 'Project name must be 64 characters or fewer' };
  }
  if (!PROJECT_NAME_REGEX.test(name)) {
    return { valid: false, error: 'Project name may only contain letters, numbers, spaces, hyphens, and underscores' };
  }
  return { valid: true, error: null };
}

/**
 * Validate the SHAPE of a project's `tags` value.
 *
 * One predicate with two call sites, deliberately. #1338 exists because the
 * create and update paths held the same rule in two places and then disagreed:
 * `PATCH` refused a value that `POST` accepted, so a project could be created
 * with a `tags` value no edit could repair. A create-side copy of the update-side
 * rule would re-create exactly that, so both paths call this.
 *
 * The PER-ELEMENT rules — tag length, character set, a count cap, whether an
 * empty string is a tag — are deliberately still OPEN and are not invented
 * here; this is the shape floor and nothing more. They are tracked in #1374,
 * NOT in #1287, which raised them and is closed — a deferral whose only record
 * is a closed issue is how #1338 came to exist in the first place.
 *
 * #1374 also carries the structural half this does not do: `createProject`
 * still hand-copies four rules the update table owns, and running the table
 * itself is what stops the two drifting again.
 *
 * @param {unknown} tags - Candidate value for a project's tags.
 * @returns {string|null} Error message, or `null` when the shape is acceptable.
 */
function validateTagsShape(tags) {
  return Array.isArray(tags) && tags.every((t) => typeof t === 'string')
    ? null
    : 'tags must be an array of strings';
}

// ── Project Creation ──

/**
 * The engine a new project gets when the request names none: resolved against
 * what is installed, so a project is not tagged with an engine that is not on
 * the machine while an installed one sits unused. With nothing installed it is
 * the configured intent, because creating a project runs no engine.
 * @param {object} config - Global config (`store.config.load()`).
 * @returns {string} Engine id.
 */
function _defaultEngineForNewProject(config) {
  return engines.resolveDefaultEngine(config)
    || (config && config.defaultEngine)
    || store.DEFAULT_CONFIG.defaultEngine;
}

/**
 * What stands in for the project row while a project is only asked for: no id,
 * because nothing has been inserted yet.
 * @param {string} name
 * @param {string} projectPath
 * @param {string} engineId
 * @returns {object}
 */
function _rowBeforeCreation(name, projectPath, engineId) {
  return { id: null, name, path: projectPath, engineId, orchestrationProfile: null };
}

/**
 * Create a new project: validate → create directory → scaffold →
 * register ports → generate engine config → persist to SQLite.
 * @param {object} data - Project creation data
 * @param {string} data.name - Project directory name
 * @param {string} [data.engine] - Engine profile id
 * @param {string[]} [data.tags] - Tags
 * @param {boolean} [data.gitInit] - Initialize git repo (default true)
 * @param {{defaultEngineId?: string}} [options] - `defaultEngineId` is the
 *   default engine where the caller has already resolved it for this request
 *   ({@link hiddenLaunchModeCreationRefusal}); resolving it asks what is
 *   installed, which holds the server.
 * @returns {{ project: object, errors: string[] }}
 */
function createProject(data, options) {
  const errors = [];

  // Validate name
  const nameCheck = validateName(data.name);
  if (!nameCheck.valid) {
    return { project: null, errors: [nameCheck.error] };
  }

  // Check for duplicate. Case-insensitive so a request for `Foo-1` is
  // rejected when `foo-1` already exists (#221, sibling to #188). Error
  // message reflects the existing project's actual casing so the operator
  // sees exactly what conflicts. Case-insensitive filesystems would catch
  // this at the `fs.existsSync` line below anyway, but rejecting earlier
  // gives a cleaner error and protects case-sensitive filesystems too.
  const existing = store.projects.getByNameCaseInsensitive(data.name);
  if (existing) {
    const msg = existing.name === data.name
      ? `Project "${data.name}" already exists`
      : `Project "${existing.name}" already exists (case-insensitive match for "${data.name}")`;
    return { project: null, errors: [msg] };
  }

  // Resolve project path
  const config = store.config.load();
  const projectsDir = resolveProjectsDir(config.projectsDir);
  const projectPath = path.join(projectsDir, data.name);

  // Check if directory already exists
  if (fs.existsSync(projectPath)) {
    return { project: null, errors: [`Directory "${data.name}" already exists in ${projectsDir}`] };
  }

  // Validate engine exists.
  const engineId = data.engine || (options && options.defaultEngineId) || _defaultEngineForNewProject(config);
  const engineProfile = store.engines.get(engineId);
  if (!engineProfile) {
    return { project: null, errors: [`Engine "${engineId}" not found`] };
  }

  // Launch posture (#626), tags shape (#1338), and every other field
  // `PROJECT_UPDATE_VALIDATORS` governs — run through the SAME shared table
  // `updateProject` runs, rather than a hand-copied subset (#1374). Before this,
  // `createProject` carried its own re-implementation of the silentPrime,
  // showLaunchModePicker, defaultLaunchMode and eyes-open checks, and the two
  // copies were free to drift (and did: #2216-style divergence is exactly what
  // a second copy risks). Validated BEFORE the directory is created, like every
  // other create-time check above, so a refusal leaves nothing on disk.
  //
  // The pre-create context stands in for the row `updateProject` reads: `id:
  // null` because nothing has been inserted yet, `projConfig:
  // DEFAULT_PROJECT_CONFIG` because nothing has been written yet either — both
  // validators that read `projConfig` (`defaultLaunchMode`'s eyes-open guard)
  // only consult it when the request itself is silent on the field, which is
  // exactly the shipped-default case here.
  const precreateRejection = _validateProjectUpdates(data.name,
    _rowBeforeCreation(data.name, projectPath, engineId), data, store.DEFAULT_PROJECT_CONFIG);
  if (precreateRejection) {
    return { project: null, errors: [precreateRejection.message] };
  }

  // Create directory. The parent (`projectsDir`) is created recursively if
  // missing, but the project's own leaf directory is NOT — `recursive: true`
  // on an existing path succeeds silently instead of throwing EEXIST, which
  // would turn the `fs.existsSync` check above into a TOCTOU gap: a second
  // concurrent `createProject` for the same name (or a directory that landed
  // in the window between that check and this write) would be treated as
  // success and then have its `project.json` overwritten with defaults below
  // (#2232). A non-recursive `mkdirSync` throws `EEXIST` on exactly that race.
  try {
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(projectPath);
  } catch (err) {
    return { project: null, errors: [`Failed to create directory: ${err.message}`] };
  }

  // Git init
  if (data.gitInit !== false) {
    try {
      require('node:child_process').execSync('git init', {
        cwd: projectPath,
        timeout: 5000,
        stdio: 'pipe'
      });
    } catch (err) {
      errors.push(`Git init failed: ${err.message}`);
    }
  }

  // Scaffold CHANGELOG.md if not present
  const changelogPath = path.join(projectPath, 'CHANGELOG.md');
  if (!fs.existsSync(changelogPath)) {
    try {
      fs.writeFileSync(changelogPath, `# Changelog\n\nAll notable changes to ${data.name} are documented in this file.\n\n## [Unreleased]\n`);
    } catch (err) {
      errors.push(`Failed to create CHANGELOG.md: ${err.message}`);
    }
  }

  // #3580: provision the default SSOT documents (Roadmap, Registry, Charter)
  // that are not already present -- exclusive-create only, so nothing
  // customized is ever touched; a read-only directory is reported here,
  // never aborts project creation.
  errors.push(...projectDocsSsot.provisionProjectDocsIfAbsent(projectPath).errors);

  // Write per-project config
  const projectConfig = JSON.parse(JSON.stringify(store.DEFAULT_PROJECT_CONFIG));
  projectConfig.engine = engineId;
  if (data.tags) projectConfig.tags = data.tags;
  if (data.defaultLaunchMode) projectConfig.defaultLaunchMode = data.defaultLaunchMode;
  if (data.silentPrime !== undefined) projectConfig.silentPrime = data.silentPrime;
  // #626: the pair of `defaultLaunchMode`, and the last of the settings the
  // issue calls first-session-load-bearing. Without it a project created with a
  // hidden picker had to be created, then edited, to reach the posture the
  // wizard was already asking about.
  if (data.showLaunchModePicker !== undefined) projectConfig.showLaunchModePicker = data.showLaunchModePicker;
  // #2188: the next-launch model selection, already judged against the chosen
  // engine's roster by the shared validator table above.
  if (data.model !== undefined) projectConfig.model = data.model;

  // #3342: default all 8 project feature toggles ON for a new project.
  // DEFAULT_PROJECT_CONFIG's own defaults are false/null/absent for every one
  // of these, so a project created with no explicit value silently got them
  // all off. An explicit caller value — including an explicit `false` — still
  // wins; only the unspecified case changes.
  projectConfig.medusaEnabled = data.medusaEnabled !== undefined ? data.medusaEnabled : true;
  projectConfig.medusaWake = data.medusaWake !== undefined ? data.medusaWake : true;
  projectConfig.featureIndexEnabled = data.featureIndexEnabled !== undefined ? data.featureIndexEnabled : true;
  projectConfig.projectMapEnabled = data.projectMapEnabled !== undefined ? data.projectMapEnabled : true;
  // Same shallow-merge convention `updates.evalAuditMode` already uses on the
  // settings PATCH path (lib/projects.js's saveSettings merge) — never assign
  // over the whole sub-object.
  //
  // #3516: an unspecified `enabled` is NOT always `true` — a project created
  // on an engine Eval Audit cannot serve (anything but an `openclaw:<connId>`
  // connection) would otherwise be stored "stranded" (`storedEnabled: true`,
  // `enabled: false`), and the settings modal's live toggle then sends that
  // stored `true` back on every save, which the PATCH validator above refuses
  // for the same engine. Deriving the default from the same gate the PATCH
  // validator already uses (never a hardcoded engine id or a second copy of
  // its `openclaw:` predicate) keeps the two in agreement by construction. An
  // explicit caller value — including an explicit `false` — still wins; only
  // the unspecified case changes, and an explicit `true` on an unsupported
  // engine is still refused above, via `precreateRejection`.
  const evalAuditDefault = engines.settingDisposition(
    'evalAuditMode', {}, engines.resolveProfile(engineId)
  ).applies;
  projectConfig.evalAuditMode = {
    ...projectConfig.evalAuditMode,
    enabled: (data.evalAuditMode && data.evalAuditMode.enabled !== undefined) ? data.evalAuditMode.enabled : evalAuditDefault
  };
  projectConfig.subagentParallelizationEnabled = data.subagentParallelizationEnabled !== undefined ? data.subagentParallelizationEnabled : true;
  projectConfig.wrapKeepSessionRunning = data.wrapKeepSessionRunning !== undefined ? data.wrapKeepSessionRunning : true;
  projectConfig.acceptFolderTrust = data.acceptFolderTrust !== undefined ? data.acceptFolderTrust : true;

  store.projectConfig.save(projectPath, projectConfig);

  // Create session memory directory and seed file
  try {
    const memoriesDir = path.join(projectPath, '.tangleclaw', 'memories');
    fs.mkdirSync(memoriesDir, { recursive: true });
    const memoryFile = path.join(memoriesDir, 'MEMORY.md');
    if (!fs.existsSync(memoryFile)) {
      fs.writeFileSync(memoryFile, '# Session Memory\n\nThis file persists context across AI sessions. Update it with key decisions, progress, and open questions.\n');
    }
  } catch (err) {
    errors.push(`Failed to create session memory directory: ${err.message}`);
  }

  // Generate + write engine config via the #240 drift-aware helper.
  // The helper logs a warning if the existing on-disk file differs
  // from what we're about to write (surfaces silent-clobber bugs).
  // For createProject the project directory is fresh, so drift should
  // never fire here — but we route through the helper for uniformity
  // with the other three write sites and so a future caller that
  // writes into an existing directory automatically benefits.
  //
  // `skipped: true` is a deliberate no-op (engine has no config file —
  // openclaw) and is not a project-creation error, so only real `error`
  // strings reach the operator here. It is not swallowed either: the helper
  // reports the missing carrier itself.
  const writeResult = engines.writeEngineConfig(engineId, projectPath, projectConfig, engineProfile);
  if (writeResult.error && !writeResult.written && !writeResult.skipped) {
    errors.push(`Failed to write engine config: ${writeResult.error}`);
  }

  // Engine passed explicitly — the DB row is inserted below, after this call,
  // so a DB-first resolution inside syncEngineHooks would find nothing yet.
  // `projectConfig` is also passed through — it is what was just saved to
  // disk above, so syncEngineHooks does not lax-re-read it (#2232).
  try {
    engines.syncEngineHooks(projectPath, engineId, projectConfig);
  } catch (err) {
    log.warn('Failed to sync engine hooks during project creation', { error: err.message });
  }

  // #247 — install commit-msg git hook based on global config. Default ON.
  try {
    gitHooks.syncGitHooks(projectPath, store.config.load());
  } catch (err) {
    log.warn('Failed to sync git hooks during project creation', { error: err.message });
  }

  // Persist to SQLite
  const project = store.projects.create({
    name: data.name,
    path: projectPath,
    engine: engineId,
    tags: data.tags || [],
    ports: {}
  });

  log.info('Project created', { name: data.name, path: projectPath, engine: engineId });
  return { project, errors };
}

/**
 * The async twin of {@link createProject}, backed by `lib/projects-async-io.js`
 * for reads and `fs.promises` for writes (#2864 Ruling A502-W1D-R2). `server.js`
 * keeps calling the synchronous original, which is left untouched — this exists
 * only for a future caller that is itself async and would otherwise block the
 * event loop on project creation's filesystem work. Which fields a caller other
 * than the operator may send is decided by the route, not here.
 * @param {object} data
 * @returns {Promise<{project: object|null, errors: string[]}>}
 */
async function createProjectAsync(data) {
  const errors = [];

  const nameCheck = validateName(data.name);
  if (!nameCheck.valid) {
    return { project: null, errors: [nameCheck.error] };
  }

  const existing = store.projects.getByNameCaseInsensitive(data.name);
  if (existing) {
    const msg = existing.name === data.name
      ? `Project "${data.name}" already exists`
      : `Project "${existing.name}" already exists (case-insensitive match for "${data.name}")`;
    return { project: null, errors: [msg] };
  }

  const config = store.config.load();
  const projectsDir = resolveProjectsDir(config.projectsDir);
  const projectPath = path.join(projectsDir, data.name);

  const pathStat = await projectsAsyncIo.statProjectPathAsync(projectPath, { noCache: true });
  if (pathStat.exists) {
    return { project: null, errors: [`Directory "${data.name}" already exists in ${projectsDir}`] };
  }

  const engineId = data.engine
    || engines.resolveDefaultEngine(config)
    || (config && config.defaultEngine)
    || store.DEFAULT_CONFIG.defaultEngine;
  const engineProfile = store.engines.get(engineId);
  if (!engineProfile) {
    return { project: null, errors: [`Engine "${engineId}" not found`] };
  }

  const precreateRejection = _validateProjectUpdates(data.name, {
    id: null, name: data.name, path: projectPath, engineId, orchestrationProfile: null
  }, data, store.DEFAULT_PROJECT_CONFIG);
  if (precreateRejection) {
    return { project: null, errors: [precreateRejection.message] };
  }

  const fsp = fs.promises;

  // Same non-recursive leaf `mkdir` reasoning as the sync original: a
  // concurrent creator racing this one must hit EEXIST, not succeed silently.
  try {
    await fsp.mkdir(projectsDir, { recursive: true });
    await fsp.mkdir(projectPath);
  } catch (err) {
    return { project: null, errors: [`Failed to create directory: ${err.message}`] };
  }

  if (data.gitInit !== false) {
    try {
      require('node:child_process').execSync('git init', {
        cwd: projectPath,
        timeout: 5000,
        stdio: 'pipe'
      });
    } catch (err) {
      errors.push(`Git init failed: ${err.message}`);
    }
  }

  const changelogPath = path.join(projectPath, 'CHANGELOG.md');
  const changelogStat = await projectsAsyncIo.statProjectPathAsync(changelogPath, { noCache: true });
  if (!changelogStat.exists) {
    try {
      await fsp.writeFile(changelogPath, `# Changelog\n\nAll notable changes to ${data.name} are documented in this file.\n\n## [Unreleased]\n`);
    } catch (err) {
      errors.push(`Failed to create CHANGELOG.md: ${err.message}`);
    }
  }

  const projectConfig = JSON.parse(JSON.stringify(store.DEFAULT_PROJECT_CONFIG));
  projectConfig.engine = engineId;
  if (data.tags) projectConfig.tags = data.tags;
  if (data.defaultLaunchMode) projectConfig.defaultLaunchMode = data.defaultLaunchMode;
  if (data.silentPrime !== undefined) projectConfig.silentPrime = data.silentPrime;
  if (data.showLaunchModePicker !== undefined) projectConfig.showLaunchModePicker = data.showLaunchModePicker;
  if (data.model !== undefined) projectConfig.model = data.model;

  store.projectConfig.save(projectPath, projectConfig);

  try {
    const memoriesDir = path.join(projectPath, '.tangleclaw', 'memories');
    await fsp.mkdir(memoriesDir, { recursive: true });
    const memoryFile = path.join(memoriesDir, 'MEMORY.md');
    const memoryStat = await projectsAsyncIo.statProjectPathAsync(memoryFile, { noCache: true });
    if (!memoryStat.exists) {
      await fsp.writeFile(memoryFile, '# Session Memory\n\nThis file persists context across AI sessions. Update it with key decisions, progress, and open questions.\n');
    }
  } catch (err) {
    errors.push(`Failed to create session memory directory: ${err.message}`);
  }

  const writeResult = engines.writeEngineConfig(engineId, projectPath, projectConfig, engineProfile);
  if (writeResult.error && !writeResult.written && !writeResult.skipped) {
    errors.push(`Failed to write engine config: ${writeResult.error}`);
  }

  try {
    engines.syncEngineHooks(projectPath, engineId, projectConfig);
  } catch (err) {
    log.warn('Failed to sync engine hooks during project creation', { error: err.message });
  }

  try {
    gitHooks.syncGitHooks(projectPath, store.config.load());
  } catch (err) {
    log.warn('Failed to sync git hooks during project creation', { error: err.message });
  }

  const project = store.projects.create({
    name: data.name,
    path: projectPath,
    engine: engineId,
    tags: data.tags || [],
    ports: {}
  });

  log.info('Project created', { name: data.name, path: projectPath, engine: engineId });
  return { project, errors };
}

// ── Project Version Detection (#55) ──

/**
 * The version readers, the live-detection ladder and the cache writer all live
 * in `lib/project-version-files.js` now, and are re-exported from this module
 * under their original names so existing callers and tests keep addressing them
 * here.
 *
 * THEY MOVED BECAUSE A THIRD PROCESS NEEDED THEM. Reading a registered project's
 * version means reading files at a path the operator chose, and on macOS a
 * TCC-protected directory does not fail that read — it never answers it, on this
 * process's event loop, for the life of the process (#884). The scanner child
 * performs the read instead, so `enrichProject` below takes the answer from the
 * child's reply rather than going to disk itself. A module the child requires may
 * not reach the database, which rules out this one; and the readers previously
 * sat on a `projects.js` ↔ `project-version.js` require cycle that a third
 * consumer could not join. Extracting them dissolved the cycle.
 */
const {
  readVersionCacheFile: _readVersionCacheFile,
  readChangelogVersion: _readChangelogVersion,
  readVersionJsonVersion: _readVersionJsonVersion,
  readPackageJsonVersion: _readPackageJsonVersion,
  detectLiveVersion: _detectLiveVersion,
  writeVersionCacheFile: _writeVersionCacheFile,
  detectProjectVersion: _detectProjectVersion
} = require('./project-version-files');

// ── Project Enrichment ──

/**
 * Injectable seams. The require is LAZY for the same reason `lib/medusa-wake.js`
 * keeps its own that way: `lib/sessions.js` already requires the registry at
 * module top and this module sits in the `projects -> sessions ->
 * project-version -> projects` cycle, where a module-top require has already
 * cost this codebase a partial-exports casualty. Lazy keeps the edge out of the
 * graph, and the indirection is what lets a test drive the three answers
 * `_wrapState` can give without standing up a real pipeline.
 */
const _internal = {
  wrapRun: (projectName) => require('./wrap-run-registry').get(projectName),
  // A plain pass-through in production; a test stubs this to count or
  // control calls without reaching into the scanner child itself (#2771).
  readProjectFacts: (project, opts) => readProjectFacts(project, opts)
};

/**
 * This project's wrap state, as the run registry has it.
 *
 * Sourced from `lib/wrap-run-registry.js` rather than a database column
 * because a running pipeline lives in the registry and nowhere else: the
 * column that used to carry it could outlive the process that set it, which
 * is what made a restart leave a session wrapping forever (#1034).
 *
 * Four answers, and the differences between them are the point:
 *
 * - `{step, since, stale: false}` — a run is going, with the step it is on and
 *   when it began.
 * - `{step, since, stale: true}` — a run was claimed and never settled. Not
 *   folded into `false`: that is "no wrap is running", and a wedged pipeline is
 *   a fault worth seeing rather than a plausible absence to hide it behind
 *   (#1314). `step` is the step it wedged ON, which is the most useful thing
 *   the card can say about it.
 * - `false` — ESTABLISHED that none is. The registry is process-local, so an
 *   empty registry after a restart is the truth, not a gap.
 * - `null` — the read itself failed. Named in the payload's `incomplete`, never
 *   reported as `false`, because "no wrap" is an answer this did not get.
 *
 * @param {string} projectName - Registry key, which is the project's name.
 * @returns {false|null|{step: string|null, since: number|null, stale: boolean}}
 */
function _wrapState(projectName) {
  try {
    const run = _internal.wrapRun(projectName);
    if (!run || (!run.running && !run.stale)) return false;
    return {
      step: run.currentStepId || null,
      since: run.startedAt || null,
      stale: Boolean(run.stale)
    };
  } catch (err) {
    // Deliberately NOT fatal, and deliberately not `false`. `lib/medusa-wake.js`
    // reads the same registry and fails CLOSED — it assumes a wrap is running,
    // because withholding a keystroke is its safe error. This is a display, so
    // the safe error points the other way: `renderCard` shows no pinwheel for a
    // null, rather than painting one onto every card because one read threw.
    log.warn('Wrap-run registry unreadable — the card reports its wrap state as unknown', {
      project: projectName, error: err.message
    });
    return null;
  }
}

/**
 * The stopped wrap this session still has to answer (#4312), so every page and
 * every device can say so, whoever started the wrap.
 *
 * `null` both for "none" and for an unreadable registry: `_wrapState` reads the
 * same registry and already names a failed read in the payload's `incomplete`.
 *
 * @param {string} projectName - Registry key, which is the project's name.
 * @param {number} sessionId - The project's active session.
 * @returns {{runId: string, step: string|null, since: number|null, failed: boolean}|null}
 */
function _wrapBlocked(projectName, sessionId) {
  try {
    return require('./wrap-run-registry').openStop(_internal.wrapRun(projectName), sessionId);
  } catch (err) { // prawduct:allow prawduct/broad-except -- a display read; `_wrapState` logs the same failure and reports it as incomplete
    log.debug('Wrap-run registry unreadable — no stopped wrap reported', { project: projectName, error: err.message });
    return null;
  }
}

/**
 * The session payload for a pane tmux confirmed is there.
 *
 * `incomplete` and `cause` are present on the healthy object too, empty and
 * null. A field that appears only on failure makes every consumer probe for its
 * existence instead of reading its value — the same rule `unreadable` follows a
 * few lines below. `wrapping` obeys it as well: `false` is a real answer and is
 * always present, never omitted to mean "not wrapping".
 *
 * @param {object} row - Session row from the store.
 * @param {false|null|{step: string|null, since: number|null, stale: boolean}} wrapping - This
 *   project's wrap state from `_wrapState`; `null` means the read failed and is
 *   named in `incomplete`.
 * @param {{runId: string, step: string|null, since: number|null, failed: boolean}|null} wrapBlocked -
 *   The stopped wrap this session still has to answer, from `_wrapBlocked`.
 * @returns {{active: true, status: string, startedAt: string, tmuxSession: string,
 *   sessionMode: string, engineId: string|null, incomplete: string[], cause: null, lastEngineError: object|null, launchBlocker: object|null,
 *   heldWakeReason: string|null, startupReadiness: object|null,
 *   wrapping: false|null|{step: string|null, since: number|null, stale: boolean},
 *   wrapBlocked: null|{runId: string, step: string|null, since: number|null, failed: boolean}}}
 */
function _liveSession(row, wrapping, wrapBlocked = null) {
  return {
    active: true,
    status: row.status,
    startedAt: row.startedAt,
    tmuxSession: row.tmuxSession,
    // What a kill will tear down — a tmux pane or a webui SSH tunnel. The card's
    // Kill modal words its confirmation from this (#1311). Passed through as the
    // store gives it: `_rowToSession` owns the `'tmux'` default.
    sessionMode: row.sessionMode,
    // The engine this session runs (#3094, Ruling A767), so the member badge
    // shows the running engine rather than only the configured one.
    engineId: row.engineId || null,
    // A wrap state we could not establish names itself here, the same way an
    // unestablished liveness names `active`. It is not folded into `false`:
    // that is the answer "no wrap is running", and a read that threw did not
    // give it.
    incomplete: wrapping === null ? ['wrapping'] : [],
    cause: null,
    // The engine's own last API error, as the engine-error monitor's pane scan saw
    // it (#261) — null on the healthy path, so the card can read the field.
    lastEngineError: engineErrors.get(row.id),
    // The engine startup dialog this session is waiting behind (#2128), as
    // recorded. `enrichProject` replaces it with the value checked against the
    // pane when tmux confirmed the pane, so a dialog answered in the pane does
    // not keep the card saying the launch is waiting.
    launchBlocker: row.launchBlocker || null,
    // The Medusa wake monitor's current hold reason for this session (#2578).
    // `pane-composer-has-input`: pane has unsent prompt input.
    // `pane-not-at-rest`: pane is not at rest (engine busy or showing a dialog/menu).
    // null on the healthy (no-hold) path.
    heldWakeReason: (() => {
      const v = medusaWake.verdictFor(row.id);
      return v && (v.reason === 'pane-not-at-rest' || v.reason === 'pane-composer-has-input')
        ? v.reason : null;
    })(),
    // #1633 R5 — declared here so the card-session contract test sees the key
    // this function emits, even though `enrichProject` is what actually sets
    // it (`sessions.activeStartupReadiness(project)`, which needs the project
    // this function is never given). `null` until `enrichProject` overwrites it.
    startupReadiness: null,
    // (#2188) What this RUNNING session was actually launched with, read
    // from `profileReconciler`'s per-session desired-profile record — the
    // same record `lib/sessions.js` writes at launch and `tc model switch`
    // reads to judge a live boundary switch. null for either field when the
    // session was launched with no model/effort selection at all (nothing
    // chosen, or an engine that offers neither), which the banner reads as
    // "the engine's own default", not as "unknown".
    launchedModel: (profileReconciler.getDesiredProfile(`session:${row.id}`) || {}).model || null,
    launchedEffort: (profileReconciler.getDesiredProfile(`session:${row.id}`) || {}).effort || null,
    wrapping,
    wrapBlocked
  };
}

/**
 * The session payload for a pane whose liveness could not be established.
 *
 * `active: null` rather than `false`: the read did not happen, so there is no
 * negative to report. Falsy, so every consumer that tests `session.active`
 * behaves as it did before this state existed; distinguishable, so a consumer
 * that wants to say "unknown" can.
 *
 * @param {object} row - Session row from the store.
 * @param {string|null} cause - Why the read established nothing, e.g. `read-timed-out`.
 * @param {false|null|{step: string|null, since: number|null, stale: boolean}} wrapping - This
 *   project's wrap state from `_wrapState`. Carried here too: the registry read
 *   is independent of the tmux read and answers whether or not tmux did.
 * @param {{runId: string, step: string|null, since: number|null, failed: boolean}|null} wrapBlocked -
 *   The stopped wrap this session still has to answer, from `_wrapBlocked`.
 * @returns {{active: null, status: string, startedAt: string, tmuxSession: string,
 *   sessionMode: string, engineId: string|null, incomplete: string[], cause: string|null,
 *   wrapping: false|null|{step: string|null, since: number|null, stale: boolean},
 *   wrapBlocked: null|{runId: string, step: string|null, since: number|null, failed: boolean}}}
 */
function _unknownSession(row, cause, wrapping, wrapBlocked = null) {
  return {
    active: null,
    status: row.status,
    startedAt: row.startedAt,
    tmuxSession: row.tmuxSession,
    sessionMode: row.sessionMode,
    // Known from the row even when the pane could not be read (#3094).
    engineId: row.engineId || null,
    incomplete: wrapping === null ? ['active', 'wrapping'] : ['active'],
    cause: cause || null,
    // Carried even here, because the two reads are independent: the registry
    // is in THIS process and answers whether or not tmux did. The card still
    // renders the unknown glyph over the pinwheel — see `renderCard` — but the
    // payload does not throw away an answer it has.
    wrapping,
    wrapBlocked
  };
}

/**
 * Enrich a project record with git info, session status, and engine info.
 *
 * Facts about the project's OWN directory come from `readProjectFacts`
 * (`lib/project-facts.js`), which reads them in a child process a deadline can
 * kill — reading them on this process's event loop is what let one unreadable
 * folder stop the server answering anything (#884). That is why this function is
 * async. Existence, governance, git, config and version all arrive that way; this
 * function opens nothing under `project.path`.
 *
 * NOTHING HERE SPAWNS A SUBPROCESS SYNCHRONOUSLY, which is worth stating because
 * the two calls that used to both looked harmless. `tmux.hasSession` and
 * `engines.detectEngine` each ran on this thread once PER PROJECT, with their own
 * 5s and 2s caps, on the route the dashboard polls every ten seconds — so a
 * fleet's honest worst case was its project count times those caps, for two
 * questions whose answers are properties of the MACHINE and identical for every
 * project asking. Neither reads an operator-chosen directory, so neither belonged
 * in the scanner child; what they needed was to be asked once instead of N times.
 * Session liveness now comes from one shared `tmux list-sessions` snapshot, and
 * engine availability from the cache in `lib/engines.js`, both awaited.
 *
 * One synchronous filesystem call survives, and only for a profile using the
 * `path` detection strategy: `fs.existsSync` on the path that profile configures
 * (`lib/engines.js` `_detectPath`, which explains why making it async would move
 * the hazard rather than remove it). No shipped engine profile uses that
 * strategy — all four detect with `command -v`.
 *
 * `facts` is an optional injection for the ONE caller that has already gathered
 * them: `listProjects` reads its projects' facts one at a time, so a list costs
 * the sum of those reads rather than the slowest of them — see that function for
 * why sequential is a correctness requirement here. That caller is also the only
 * one that reads on the POLLED scanner; an omitted
 * `facts` means an operator-pressed path, which reads interactively so a person
 * who just fixed a permission is not answered from the backoff. It is
 * deliberately NOT defaulted to a plausible-looking value — an omitted argument
 * makes this function do the read itself, so a call site that forgets is slower,
 * never silently wrong. An earlier draft defaulted it to the shape a missing
 * directory produces, and eight call sites then reported every project as
 * governance-less with nothing failing; the tests caught it, but only because
 * they asserted on governance rather than on shape.
 *
 * @param {object} project - Project record from store
 * @param {{exists: boolean, governanceState: string, git: object|null,
 *   config: object|null, version: string|null, unreadable: string|null,
 *   unreadableHint: string|null}} [facts] - Pre-gathered directory facts, from the
 *   polled scanner. Read here interactively when omitted.
 * @param {object} [context] - Work shared across one list of projects.
 * @param {{get: () => Promise<{names: Set<string>, answered: boolean, cause: string|null}>}}
 *   [context.tmuxSessionNames] - Live session names AND whether tmux answered at
 *   all, from `tmux.createSessionNameSnapshot()`. One snapshot serves a whole
 *   list; omitting it makes this call create its own, so a caller that forgets
 *   pays for an extra invocation and is never answered wrongly.
 * @returns {Promise<object>} - Enriched project
 */
async function enrichProject(project, facts, context) {
  if (!facts) facts = await readProjectFacts(project);
  // Engine info — openclaw:<connId> resolves via connection registry
  let engine = null;
  if (project.engineId && project.engineId.startsWith('openclaw:')) {
    const connId = project.engineId.slice('openclaw:'.length);
    const conn = store.openclawConnections.get(connId);
    const baseProfile = store.engines.get('openclaw');
    if (conn) {
      // Projected through the one client-payload definition rather than
      // hand-built, so a field the browser reads cannot be present in the
      // engine roster and missing here — the drift that made the
      // generated-config row answer for the wrong engines. The connection owns
      // the identity; everything else is the base profile's.
      engine = engines.engineClientPayload(baseProfile || { id: 'openclaw' }, {
        id: project.engineId,
        name: `${conn.name} (OpenClaw)`,
        available: true
      });
    }
  } else {
    const engineProfile = store.engines.get(project.engineId);
    if (engineProfile) {
      // Awaited, not blocking. This ran `command -v <name>` on the event loop
      // once per project on the ten-second poll, to learn a fact about the
      // MACHINE that is identical for every project using the engine; the cache
      // behind it now answers all of them from one probe.
      const det = await engines.detectEngineAsync(engineProfile);
      engine = engines.engineClientPayload(engineProfile, { available: det.available });
    }
  }
  // Whether the Prawduct V2 plugin governs THIS PROJECT (#1268) — a fact about
  // the directory, not the engine, and deliberately NOT `facts.governanceState`:
  // that enum answers `not-applicable` for any non-`claude` engineId, which is
  // exactly the case this exists to expose (a plugin-governed project running
  // on codex/aider/antigravity). Attached onto the per-project `engine` payload
  // rather than a new top-level field so `tcSettingDisposition`'s callers in
  // `public/ui.js` need no change — both already pass this object through
  // unmodified as `projectEngine`.
  if (engine) engine.pluginGoverned = _cachedIsPluginGoverned(project.path);

  // Session info — reported as live only when tmux confirmed the pane, and as
  // unknown when it could not be asked. A session mid-wrap is included: it holds
  // `active` for the whole of its wrap, which is why one lookup covers both.
  //
  // A wrap running over this session IS reported, sourced from
  // `lib/wrap-run-registry.js` — where a running pipeline actually lives —
  // rather than from the `wrapping` status column that used to carry it and
  // could outlive the process that set it (#1034). `_wrapState` explains the
  // answers it can give.
  //
  // Liveness comes from ONE `tmux list-sessions` shared across the whole list,
  // not a `tmux has-session` per project: the latter ran on the event loop with
  // its own 5s cap each, so a fleet's worst case scaled with the project count
  // for an answer that fits in a single invocation. The snapshot spawns nothing
  // until something below actually asks, so a project with no session in the
  // database still costs nothing at all.
  //
  // THREE outcomes, not two. A tmux server that did not answer establishes
  // nothing, so a session it could not confirm is reported as UNKNOWN rather
  // than quietly dropped — dropping it told the operator "nothing is running"
  // for a machine where everything was (#900). `active: null` is the same
  // answer `git.dirty` gives for a field its read could not establish (#891),
  // and it is what makes this safe for existing consumers: every one of them
  // tests `session && session.active`, so a null reads exactly as today's
  // not-active until something is taught to look for it.
  let session = null;
  const sessionNames = (context && context.tmuxSessionNames) || tmux.createSessionNameSnapshot();
  const activeSession = store.sessions.getActive(project.id);
  if (activeSession) {
    // Short-circuited so a session with no tmux handle still spawns nothing —
    // the snapshot's laziness is only worth having if the callers preserve it.
    const verdict = activeSession.tmuxSession ? await sessionNames.get() : null;
    // One registry read for the branch, not one per arm: the answer is the
    // same either way, and `_wrapState` is the only thing here that can log.
    const wrapping = _wrapState(project.name);
    const wrapBlocked = _wrapBlocked(project.name, activeSession.id);
    if (!verdict || verdict.names.has(activeSession.tmuxSession)) {
      session = _liveSession(activeSession, wrapping, wrapBlocked);
      // The pane is read for the blocker only where tmux confirmed it; with no
      // tmux handle there is no pane to read, and the record is served.
      if (verdict) session.launchBlocker = sessions.liveLaunchBlocker(activeSession, project);
    } else if (!verdict.answered) {
      session = _unknownSession(activeSession, verdict.cause, wrapping, wrapBlocked);
    }
    // tmux answered and this pane is gone: don't report. The row is claimed by
    // an action — the session page's finalize, or the kill button — never by a
    // read (#910).
    // Unlike `launchBlocker` above, this needs no pane read — it is the same
    // DB-derived read `GET /api/sessions/:project/status` already serves — so
    // it is set whichever branch above answered, not only the tmux-confirmed
    // one (#1633 R2 Fix 4).
    if (session) session.startupReadiness = sessions.activeStartupReadiness(project);
  }

  // The engine the project's most recent session ran (#3094, Ruling A767): the
  // active session's if there is one, else the latest session on record, so a
  // member with no session running still shows the engine it last used. A
  // display read: a store that cannot be read leaves the badge empty and logs,
  // and never stops the project from being listed.
  let lastSessionEngineId = (activeSession && activeSession.engineId) || null;
  if (!lastSessionEngineId) {
    try {
      lastSessionEngineId = (store.sessions.getLatest(project.id) || {}).engineId || null;
    } catch (err) {
      log.warn('could not read the latest session for the engine badge — showing none', { project: project.name, error: err.message });
    }
  }

  // Git info, read in the scanner child. `git.getInfo` shells out with
  // `execSync`, so running it here blocked the event loop by construction —
  // before TCC was even involved, and for as long as several git commands take
  // on a stalled repo. Its two-minute cache now lives in the child, which means
  // a child killed for a hang starts cold: a few repeated git calls after a
  // kill, in exchange for never blocking the server.
  const gitInfo = facts.git || null;

  // Groups membership
  let groups = [];
  // #1697: set when a group this project belongs to already has a release
  // owner that is a DIFFERENT project — feeds resolveReleaseMode's
  // group-owner-elsewhere default below. One shared lookup
  // (store.projectGroups.safeFindReleaseOwnerElsewhere) so this predicate
  // can't diverge from the write-time conflict check, _applyProjectUpdates,
  // version-bump.js, or _release-recommendation.js. Unlike those, this is a
  // display READ rather than a write gate, so an unresolvable lookup still
  // shows "no conflict" rather than refusing to render the project at all,
  // but it logs instead of swallowing the error silently.
  let releaseOwnerElsewhere = null;
  try {
    const { elsewhere, unresolvable } = store.projectGroups.safeFindReleaseOwnerElsewhere(project.id);
    releaseOwnerElsewhere = elsewhere;
    if (unresolvable) {
      log.warn('could not resolve group release ownership for display — showing no conflict', { project: project.name });
    }
    const projectGroups = store.projectGroups.getByProject(project.id);
    groups = projectGroups.map(g => {
      const docs = store.sharedDocs.getByGroup(g.id);
      // #1697: name the current release owner (if any) so the Settings modal
      // can show it without a second round trip.
      let releaseOwnerName = null;
      if (g.releaseOwnerProjectId !== null) {
        const ownerProject = store.projects.get(g.releaseOwnerProjectId);
        releaseOwnerName = ownerProject ? ownerProject.name : null;
      }
      return {
        id: g.id, name: g.name, docCount: docs.length,
        releaseOwnerProjectId: g.releaseOwnerProjectId,
        releaseOwnerName,
        // #4264: a group with a saved governance row is a fleet that decides
        // its seats' engine, model, effort and launch mode.
        governed: Boolean(store.fleetGovernance.get(g.id))
      };
    });
  } catch {
    // Ignore group lookup errors
  }

  // Project version — universal detection chain (see #55), run in the scanner
  // child. It reads up to four files at the operator's path and, when the live
  // value has moved, WRITES the cache back (#165) — so on a TCC-protected
  // directory it was the last thing here that could stall the server outright.
  // The write is atomic in the child because that process gets SIGKILLed; see
  // `lib/project-version-files.js:writeVersionCacheFile`.
  //
  // Null, never a fallback, when the child could not say: a degraded read
  // carries `version: null`, which is the same answer the in-process chain gave
  // for a directory it could not read. `|| null` also normalises the `undefined`
  // a caller passing partial facts would supply, so a forgetful call site
  // renders a project without a version rather than `undefined` on the card.
  const version = facts.version || null;

  // Eval Audit status + silentPrime (per-project Claude SessionStart hook opt-in, #103)
  // + featureIndexEnabled (#207, chunk 1)
  let evalAudit = { enabled: false, storedEnabled: false, openIncidents: 0, judgeModel: null, costCapPerSession: null };
  let silentPrime = false;
  let featureIndexEnabled = false;
  let projectMapEnabled = false;
  // #2168, A85: per-project folder-trust-dialog acceptance opt-in. Default off.
  let acceptFolderTrust = false;
  // #1492: whether the wrap may cut a release, resolved (legacy flag migrated).
  // `versionBumpEnabled` is its boolean shadow, reported for API callers that
  // still read the legacy key: on for every mode but `off`.
  let releaseMode = 'operator';
  let versionBumpEnabled = true;
  // Explicit version-file path (relative to project root). null = the built-in
  // `version.json` → `package.json` probe order.
  let versionFilePath = null;
  // MED-2K9P Chunk 02: per-project Medusa session-comms auto-enable. Default OFF —
  // only an explicit `true` opts the project into auto-starting its listener.
  let medusaEnabled = false;
  // MED-2K9P v2 T2: per-project idle-gated wake nudge. Default OFF — a wake spends
  // a real turn on inbound mail, so only an explicit `true` opts in.
  let medusaWake = false;
  // #1257: per-project authorization for a Builder session to fan chunk work
  // out to sub-agents. Default OFF, same shape as medusaWake — the toggle
  // grants authorization, it does not decide per task on its own.
  let subagentParallelizationEnabled = false;
  // #2864 (#1677 follow-up): whether a live runtime signal disagrees with the
  // persisted medusaEnabled/medusaWake above -- never a substitute for them,
  // per lib/medusa-toggle-sync.js's own invariant. Empty when there is
  // nothing to report, or projConfig itself could not be read (the catch below).
  let medusaToggleDrift = { drifted: false, driftReasons: [] };
  // #1982: operator-authority settings (project.json vs. an operator-owned
  // pin) disagreeing on record — reported, never obeyed. Empty when there is
  // none, or when `projConfig` itself could not be read (the catch below).
  let authorityDiscrepancies = [];
  // #1885: the opt-in provenance line. Default off, with the default template.
  let provenanceWatermark = { enabled: false, template: null, defaultTemplate: provenance.DEFAULT_TEMPLATE, warning: null };
  // #1708: whether a wrap that does not say inherits "keep the session
  // running". The pages pre-tick their keep checkbox from it.
  let wrapKeepSessionRunning = false;
  // CC-6 (#381): per-project wrap-section selection. null = deep default (all 8).
  let wrapSections = null;
  // Per-step wrap overrides, keyed by step id. `{}` = run the default
  // pipeline unmodified.
  let stepOverrides = {};
  // Launch-mode posture (Phase A settings retask): engine launch-mode KEY the
  // project launches in by default, and whether the landing picker is shown.
  let defaultLaunchMode = 'default';
  let showLaunchModePicker = true;
  // #2188: the next-launch model selection, and whether it still checks out
  // for this project's current engine right now. null when none is stored.
  let model = null;
  let modelSelection = null;
  let effort = null;
  let effortSelection = null;
  // #3436: the saved Aider host/model settings the settings card reads back.
  let aiderSettings = null;
  try {
    // Read in the scanner child, not here. `config` is null only when the
    // directory was missing or would not answer, and in THAT case the fallback
    // must not be `store.projectConfig.load(project.path)` — a read of an
    // unreadable path is precisely what this work exists to keep off the event
    // loop, and it would hang here for the same reason it hung in the child.
    // The defaults are what that reader returns for an absent file anyway, so
    // this is the same value by a route that cannot block.
    const projConfig = facts.config || JSON.parse(JSON.stringify(DEFAULT_PROJECT_CONFIG));
    // Reported for every project, enabled or not (#1236): a modal cannot render
    // a toggle whose current value it cannot read, and `null` for "off" made
    // the setting invisible to the only surface that could turn it on. The
    // incident count stays behind the flag — it is a DB query per project on a
    // ten-second poll, and a disabled project has none by construction.
    const auditCfg = projConfig.evalAuditMode || {};
    // `enabled` reported here means "on AND able to do anything", because every
    // consumer treats it as exactly that: the dashboard lists the project, the
    // prime tells the agent it is being scored, the card paints a badge. A
    // project hand-edited to `true` on an engine no exchange can reach is on in
    // storage and inert in fact, and three surfaces answering that differently
    // is the incoherence this train exists to end. `storedEnabled` keeps the
    // raw value for the one surface that must see it — the settings modal,
    // which is where such a project gets switched back off.
    // `resolveProfile`, not the `engine` object built above: that one is the
    // API's shape (id, name, available, capabilities) and carries no
    // `launchModes`, so handing it to the mechanism works only for a row that
    // reads nothing but the id — which is the fabricated-profile trap this
    // chunk already had to close once.
    const auditFits = engines.settingDisposition('evalAuditMode', projConfig,
      engines.resolveProfile(project.engineId)).applies;
    evalAudit = {
      storedEnabled: auditCfg.enabled === true,
      enabled: auditFits && auditCfg.enabled === true,
      openIncidents: auditFits && auditCfg.enabled === true
        ? store.evalIncidents.countByStatus(project.name, 'open')
        : 0,
      // The two numbers the settings control needs to state the cost BEFORE
      // the switch is flipped, read from this project's own config rather than
      // hardcoded in the browser — an operator who has edited them must see
      // what they set, not what ships.
      judgeModel: auditCfg.judgeModel || null,
      costCapPerSession: typeof auditCfg.costCapPerSession === 'number' ? auditCfg.costCapPerSession : null
    };
    authorityDiscrepancies = projectAuthoritySettings.detectAuthorityDiscrepancy(
      projConfig, store.projectRecoveryState.get(project.id));
    silentPrime = projConfig.silentPrime === true;
    featureIndexEnabled = projConfig.featureIndexEnabled === true;
    acceptFolderTrust = projConfig.acceptFolderTrust === true;
    projectMapEnabled = projConfig.projectMapEnabled === true;
    releaseMode = resolveReleaseMode(projConfig, { groupOwnerElsewhere: Boolean(releaseOwnerElsewhere) }).mode;
    versionBumpEnabled = releaseMode !== 'off';
    versionFilePath = projectPaths.normalizeConfiguredPath(projConfig.versionFilePath);
    medusaEnabled = projConfig.medusaEnabled === true;
    medusaWake = projConfig.medusaWake === true;
    subagentParallelizationEnabled = projConfig.subagentParallelizationEnabled === true;
    // #2864: a live listener is a fact about THIS MOMENT, never substituted
    // for the persisted value above -- lib/medusa-toggle-sync.js's own
    // invariant. `medusa` is required lazily, the same reason
    // `_syncLiveMedusaListener` does: this module stays free of a startup
    // dependency on the listener stack.
    if (activeSession) {
      try {
        const medusaStatus = require('./medusa').getStatus(activeSession.id);
        medusaToggleDrift = medusaToggleSync.resolveMedusaToggleState({
          persistedConfig: { medusaEnabled, medusaWake },
          runtimeListener: { enabled: medusaStatus.state !== 'off' }
        });
      } catch (err) {
        log.warn('Could not resolve live Medusa toggle drift', { project: project.name, error: err.message });
      }
    }
    // The stored override, not the resolved line: the modal edits what is
    // stored, and one a hand edit made invalid is shown so it can be fixed,
    // with the warning that says the default renders instead.
    const resolvedProvenance = provenance.resolveProvenance(projConfig);
    const storedProvenance = projConfig.provenanceWatermark;
    provenanceWatermark = {
      enabled: resolvedProvenance.enabled,
      template: resolvedProvenance.templateSource === 'default' ? null
        : String(storedProvenance.template).trim(),
      defaultTemplate: provenance.DEFAULT_TEMPLATE,
      warning: resolvedProvenance.warning || null
    };
    wrapKeepSessionRunning = projConfig.wrapKeepSessionRunning === true;
    wrapSections = Array.isArray(projConfig.wrapSections) ? projConfig.wrapSections : null;
    stepOverrides = (projConfig.wrapStepOverrides && typeof projConfig.wrapStepOverrides === 'object'
      && !Array.isArray(projConfig.wrapStepOverrides))
      ? projConfig.wrapStepOverrides
      : {};
    if (typeof projConfig.defaultLaunchMode === 'string' && projConfig.defaultLaunchMode.trim()) {
      defaultLaunchMode = projConfig.defaultLaunchMode;
    }
    showLaunchModePicker = projConfig.showLaunchModePicker !== false;
    aiderSettings = resolveAiderSettings(projConfig);
    model = typeof projConfig.model === 'string' && projConfig.model.trim() ? projConfig.model : null;
    if (model) {
      // #2188 condition 1: "a pair that is known but not launchable is shown
      // as unavailable with its reason, never as a working choice" — judged
      // live against the CURRENT engine, not whatever engine it was selected
      // for, so a model that stops being selectable (an engine switch, a CLI
      // roster change) is reported rather than silently treated as fine.
      // `display: true` reuses engine-models.js's own bounded read-cache
      // (`roster`'s doc comment) — this runs on the same ten-second poll
      // `detectEngineAsync` above already does.
      const modelProfile = engines.resolveProfile(project.engineId);
      // #3440 PRR-A/PRR-B R-Gate BLOCKING 1: an async-only roster
      // (Antigravity's `agy-models-cli`) cannot be judged by the
      // synchronous `checkSelection` — `enrichProject` is already async,
      // so the async entry point costs nothing extra here and answers
      // correctly for every engine, sync or async roster alike.
      const check = await engineModels.checkSelectionAsync(modelProfile, model, { display: true });
      modelSelection = check.ok
        ? { id: model, available: true, reason: null }
        : { id: model, available: false, reason: check.reason };
    }
    // (#2188 effort axis) Same live-judged shape as model, one axis over —
    // see that block's own comment for why this is judged against the
    // CURRENT engine/model rather than trusted from storage.
    effort = typeof projConfig.effort === 'string' && projConfig.effort.trim() ? projConfig.effort : null;
    if (effort) {
      const effortProfile = engines.resolveProfile(project.engineId);
      const effortCheck = engineModels.checkEffortSelection(effortProfile, model, effort, { display: true });
      effortSelection = effortCheck.ok
        ? { id: effort, available: true, reason: null }
        : { id: effort, available: false, reason: effortCheck.reason };
    }
  } catch {
    // Project config might not be available — skip
  }

  return {
    id: project.id,
    name: project.name,
    path: project.path,
    engine,
    lastSessionEngineId,
    // Server-actionable buttons available to this project, gated on its live
    // governance state — see lib/actions.js `availableActions`.
    actions: actions.availableActions(project, facts.governanceState),
    version,
    tags: project.tags,
    ports: project.ports,
    session,
    git: gitInfo,
    groups,
    // #1982: any disagreement between project.json and an operator-authority
    // pin for this project — empty when there is none.
    authorityDiscrepancies,
    evalAudit,
    silentPrime,
    featureIndexEnabled,
    projectMapEnabled,
    acceptFolderTrust,
    releaseMode,
    versionBumpEnabled,
    versionFilePath,
    medusaEnabled,
    medusaWake,
    subagentParallelizationEnabled,
    medusaToggleDrift,
    provenanceWatermark,
    wrapKeepSessionRunning,
    wrapSections,
    wrapStepOverrides: stepOverrides,
    defaultLaunchMode,
    showLaunchModePicker,
    model,
    modelSelection,
    effort,
    effortSelection,
    aiderSettings,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    archived: project.archived,
    // Governance state (#353). Derived live from on-disk config (engine from
    // the canonical DB row), so it self-clears the moment a project migrates.
    // A directory that isn't there — or won't answer — can't be inspected, so
    // both read as not-applicable; `unreadable` is what distinguishes them.
    governanceState: facts.governanceState,
    // Whether the directory is THERE. Additive (#950), because the pair above
    // cannot answer it: `governanceState: 'not-applicable'` is also what a
    // present-but-ungoverned project reports — eight of them on this machine at
    // the time of writing — so deriving absence from it would declare live
    // projects gone. Carried through so a consumer can tell "this project's
    // directory has been deleted" from "this project is idle", which read
    // identically before. `false` with `unreadable` set means the scan failed
    // rather than the directory being absent; `unreadable` is what separates
    // those two, exactly as the governanceState comment above describes.
    exists: facts.exists !== false,
    // Why this project's directory could not be read, and what to do about it.
    // Always present, `null` on the healthy path — a field that appeared only on
    // failure would make every consumer probe for its existence rather than read
    // its value. `unreadableHint` carries the Full Disk Access remedy only when
    // the failure is the shape that remedy fits: a collateral abort says nothing
    // about this directory, and telling someone to change permissions because of
    // it is the misdiagnosis the scanner exists to remove. Nothing renders these
    // yet — that is #885.
    unreadable: facts.unreadable || null,
    unreadableHint: facts.unreadableHint || null,
    // True when the settings above are defaults because project.json was not
    // read: the folder did not answer, is missing, or a long list did not wait
    // for it (#4300). A reader shows such a row's settings as unknown and never
    // saves them back.
    settingsUnread: !facts.config,
    // Machine-readable cause for #885, so the UI never parses prose:
    unreadableCode: facts.unreadableCode || null,
    continuityIndex: facts.continuityIndex || null,
    // Stranded-wrap counts for the card badge (#1541); `blocking` is what holds a
    // launch. The items themselves are one request away, on the stranded-wraps
    // route. A failed read is `null` with the reason, never a zero.
    ...strandedSummary(project),
    // Whether the last session was killed or crashed and left work in the
    // checkout (#1544). Null when a session is active or the last one wrapped.
    // The answer is read in the background, so a first read says `checking`.
    sessionHealth: sessionHealthSummary(project, facts)
  };
}

// How long a project's plugin-governance check may be served from cache
// before `enrichProject` pays for `engines.isPluginGoverned`'s own
// synchronous fs.existsSync + fs.readFileSync + JSON.parse again (#3332).
// That check runs once PER PROJECT on the same ten-second dashboard poll
// `FACTS_CACHE_TTL_MS` already guards above — a fleet of 98 projects was
// paying for 196 synchronous filesystem calls on every single poll, for an
// answer ("does this directory's .claude/settings.json enable a
// prawduct@ plugin") that changes only when an operator edits that file by
// hand, never once per poll cycle. Set below FACTS_CACHE_TTL_MS so this
// cache is never the SLOWER of the two to refresh.
const PLUGIN_GOVERNED_CACHE_TTL_MS = 15000;
/** @type {Map<string, {at: number, governed: boolean}>} */
const _pluginGovernedCache = new Map();

/**
 * `engines.isPluginGoverned(projectPath)`, cached for
 * `PLUGIN_GOVERNED_CACHE_TTL_MS` (#3332). Keyed by path, not project id: the
 * fact this answers belongs to the DIRECTORY, the same reasoning
 * `isPluginGoverned`'s own call site comment already gives for attaching it
 * to `engine.pluginGoverned` rather than project identity.
 * @param {string} projectPath
 * @returns {boolean}
 */
function _cachedIsPluginGoverned(projectPath) {
  const cached = _pluginGovernedCache.get(projectPath);
  if (cached && (Date.now() - cached.at) < PLUGIN_GOVERNED_CACHE_TTL_MS) return cached.governed;
  const governed = engines.isPluginGoverned(projectPath);
  _pluginGovernedCache.set(projectPath, { at: Date.now(), governed });
  return governed;
}

/** Test-only: empty the plugin-governance cache so a test starts cold. @returns {void} */
function _resetPluginGovernedCacheForTests() {
  _pluginGovernedCache.clear();
}

/**
 * The project list's `sessionHealth`. Never throws: a store that cannot be
 * read is reported as an unknown answer with the reason, never as null, which
 * would read as "nothing to report".
 * @param {object} project - Project record with `id`, `name` and `path`
 * @param {{exists?: boolean, unreadable?: string|null}} [facts] - The scanner's
 *   facts, so a folder it could not find or read is not spawned into
 * @returns {object|null} `lib/session-leftovers.js#read`, or an unknown answer
 */
function sessionHealthSummary(project, facts) {
  try {
    return sessionLeftovers.read(project, facts ? { exists: facts.exists !== false, unreadable: facts.unreadable || null } : null);
  } catch (err) { // prawduct:allow prawduct/broad-except -- the project list renders whatever the store throws, and reports the answer as unknown
    const message = err && err.message ? err.message : String(err);
    log.warn('Last-session state could not be read for the project list', { project: project.name, error: message });
    return {
      scope: 'session', sessionId: null, status: null, endedAt: null, state: 'unknown', checkedAt: null,
      reason: `the session record could not be read: ${message}`,
      newPaths: [], newPathCount: 0, unpushed: null, snapshotComplete: null
    };
  }
}

/**
 * A project's stranded-wrap counts for the project list. Never throws: the list
 * must render whatever the store does, and a count that could not be read is
 * reported as unknown rather than as zero.
 * @param {object} project - Project record with `id` and `name`
 * `stranded.github` carries the latest GitHub check's counts (#1542, #1543);
 * the findings themselves are on the stranded-wraps route.
 * @returns {{stranded: {total: number, unacknowledged: number, grandfathered: number, blocking: number,
 *   github: object}|null, strandedError: string|null}}
 */
function strandedSummary(project) {
  try {
    const counts = strandedWraps.counts(strandedWraps.list(project).items);
    return {
      stranded: { ...counts, github: strandedCheck.summary(strandedCheck.status(project)) },
      strandedError: null
    };
  } catch (err) { // prawduct:allow prawduct/broad-except -- the project list renders whatever the store throws, and reports the count as unknown
    const message = err && err.message ? err.message : String(err);
    log.warn('Stranded-wrap counts could not be read for the project list', { project: project.name, error: message });
    return { stranded: null, strandedError: message };
  }
}

// How long a project's facts may be served from cache before `listProjects`
// pays the scanner-child round trip for it again (#2771). The dashboard polls
// every 10s (`public/landing.js`'s `loop(loadProjects, 10000)`); set well
// above that so most consecutive polls are pure cache hits — the scanner
// sweep below still runs at its full, unchanged per-project cost roughly
// every other poll instead of every one, which is what actually bounds the
// route's latency, not a change to the sweep itself (see the loop's own
// comment: concurrency is unsafe here, caching the RESULT is not).
const FACTS_CACHE_TTL_MS = 20000;
/** @type {Map<number, {at: number, facts: object}>} */
const _factsCache = new Map();
// Single-flight coalescing for `_internal.readProjectFacts` (#2948): when two
// `listProjects()` calls overlap (a browser reload racing the 10s poll), both
// used to issue their own `readProjectFacts` for the same project onto the
// single-threaded dir-scanner child. Keyed by project id; an entry lives only
// between a request starting and settling, so it never serves a result older
// than the request that produced it.
/** @type {Map<number, Promise<object>>} */
const _inflightFacts = new Map();
// #3517 Round 2 (Arc C1 / PRR-A M1 convergent HOLD): a per-project generation
// token. `_invalidateFactsCache` bumps a project's entry; a flight records
// the generation current WHEN IT STARTED and only publishes into
// `_factsCache` if that generation is still current when it SETTLES — a
// flight that started before an invalidation (reading pre-save facts) must
// never resurrect them into the cache after a save that landed while it was
// still in flight. An id with no entry here has generation 0, same as one
// never invalidated.
/** @type {Map<number, number>} */
const _factsGeneration = new Map();

// Serial scheduling for every `readProjectFacts` issue, cold or background
// (PRR-B R-Gate Round 2, #2948): the block comment on `listProjects` below
// explains why the cold path issues one project at a time within a single
// call — the dir-scanner child is single-threaded, and firing N requests at
// once puts N deadlines on its serial queue, each one started when ISSUED
// rather than when the child picks it up. Stale-while-revalidate's
// background refreshes are NOT awaited by their caller, so without this
// queue a poll where many projects go stale in the same tick (the
// documented "every 20s, _factsCache expires for all 98 registered
// projects simultaneously" scenario) would fire all of them at once,
// recreating exactly that pile-up. A cap of 1 — fully serial — rather than
// a small concurrency allowance, because the child buys nothing from
// concurrency anyway; this just makes the QUEUEING safe, the same
// property the cold path already had.
const MAX_CONCURRENT_FACTS_REFRESHES = 1;
let _activeFactsRefreshes = 0;
// The queue is ordered, not first come first served (#4319, the pre-reads of
// #4326): a read for a row that has NO facts entry goes ahead of the background
// refreshes of stale entries, also of those already waiting, and among those
// reads the projects with an active session go first. Two faults this cures:
// at boot the Master's fleet map queues every never-read project by name before
// the server listens, so the first list's own order changed nothing (PRR-A W1);
// on a warm server a project just saved has no entry and stood behind every
// refresh of the same list, so its row came back "not known yet" right after
// the save (PRR-B W1). The order is ruled (A-6827-W1C2-3): just saved, active
// session, never read, refresh; and it holds however a read got into the queue,
// so a list that joins a read already waiting from another list moves it ahead.
// Reads still reach the scanner one at a time, and nothing waits for ever: a
// task that has waited FACTS_REFRESH_MAX_WAIT_MS goes next, but at most every
// second time, and never ahead of a project just saved: a full round took 14.9 s
// live, so a save in the middle of one would otherwise find every waiting
// refresh older than the limit and stand behind them all again. Saves are rare,
// so the aged tasks still get through.
/** The read of a project whose entry an accepted save has just dropped. */
const FACTS_READ_SAVED = 0;
/** The read of a row with no facts entry whose project has an active session. */
const FACTS_READ_LIVE = 1;
/** The read of a row with no facts entry. */
const FACTS_READ_COLD = 2;
/** The background refresh of a stale entry (the default). */
const FACTS_READ_REFRESH = 3;
/**
 * The projects whose facts entry an accepted save dropped and that have not
 * been read since: their reads go first of all (A-6827-W1C2-3).
 * @type {Set<number>}
 */
const _justSaved = new Set();
/** A queued task that has waited this long goes next, whatever stands ahead of it (see above for the two exceptions). */
const FACTS_REFRESH_MAX_WAIT_MS = 10000;
/** Whether the task last started went by age rather than by order: an aged task goes at most every second time. */
let _agedWentLast = false;
/** @type {Array<{run: () => void, priority: number, at: number, key: (number|undefined)}>} */
const _factsRefreshQueue = [];

// The archived list can hold 100+ projects whose facts were never read (a cold
// server). It waits for the first few of them, and for a limited time only
// (#3404, #4239): the reads go through the serial queue above, so on a busy
// disk they can stand behind a minute of other projects' refreshes. A project
// whose facts are not there in time is shown without them, and the read goes on
// for the next call.
/** How many never-read projects the archived list waits for. */
const ARCHIVED_COLD_AWAITED = 8;
/** The longest the archived list waits for them, all together. */
const ARCHIVED_COLD_WAIT_MS = 1000;

// The registered list had no such bound (#4319): on a cold server the first
// `GET /api/projects` awaited one serial facts read per registered project,
// 14.9 s for 145 of them, before the first folder walk was even issued. It now
// waits for ALL of its never-read projects together, but only this long; the
// rows not read in time are placeholders marked `settingsUnread` (#4300), and
// their reads go on in the background for the next poll. Projects with an
// active session are read first, so their rows are real in the first list; the
// reads themselves still go one at a time (A-6827-W1C2-1).
/** The longest the registered list waits for its never-read projects, all together. */
const REGISTERED_COLD_WAIT_MS = 2500;
/**
 * One limit for the first list since the server started, shared by its cold
 * reads and its first folder walk (A-6827-W1C2-2): the walk alone may take its
 * full budget (about 4.75 s), so reads that end just inside their own wait
 * plus an awaited walk made over 7 s. When this runs out the list goes out
 * with `SCAN_PENDING` and the walk goes on in the background.
 */
const FIRST_LIST_LIMIT_MS = 3500;

/**
 * Where a task of `priority` goes in the queue: behind every task of its own
 * or a more urgent priority, ahead of the rest (stable within a priority).
 * @param {number} priority
 * @returns {number}
 */
function _factsQueueSlot(priority) {
  let i = _factsRefreshQueue.length;
  while (i > 0 && _factsRefreshQueue[i - 1].priority > priority) i -= 1;
  return i;
}

/** Start as many queued facts-refresh tasks as the concurrency cap allows. */
function _drainFactsRefreshQueue() {
  while (_activeFactsRefreshes < MAX_CONCURRENT_FACTS_REFRESHES && _factsRefreshQueue.length > 0) {
    // The head of the ordered queue goes, unless a task BEHIND it has waited
    // its fill: then the oldest of those goes, whatever its priority, but not
    // twice in a row and never ahead of a project just saved. The head's own
    // age is not compared (it goes either way); the search costs one pass over
    // the waiting tasks per read.
    let next = 0;
    if (_factsRefreshQueue[0].priority !== FACTS_READ_SAVED && !_agedWentLast) {
      const now = Date.now();
      for (let i = 1; i < _factsRefreshQueue.length; i += 1) {
        const item = _factsRefreshQueue[i];
        if (now - item.at >= FACTS_REFRESH_MAX_WAIT_MS && (next === 0 || item.at < _factsRefreshQueue[next].at)) next = i;
      }
    }
    _agedWentLast = next !== 0;
    const [item] = _factsRefreshQueue.splice(next, 1);
    item.run();
  }
}

/**
 * Run `task` under the facts-refresh concurrency cap, queuing it if every slot
 * is taken: in order of `priority` (`FACTS_READ_SAVED`, `FACTS_READ_LIVE`,
 * `FACTS_READ_COLD`, `FACTS_READ_REFRESH`, the default), first come first
 * served within one, with the exceptions `_drainFactsRefreshQueue` makes for a
 * task that has waited its fill. The slot is freed, and the next queued task
 * started, BEFORE this function's own promise settles.
 * @param {() => Promise<object>} task
 * @param {{priority?: number, key?: number}} [options] `key` names the task
 *   (a project id) so a later caller can move it ahead with `_promoteFactsRefresh`.
 * @returns {Promise<object>}
 */
function _enqueueFactsRefresh(task, options = {}) {
  const priority = Number.isInteger(options.priority) ? options.priority : FACTS_READ_REFRESH;
  return new Promise((resolve, reject) => {
    const run = () => {
      _activeFactsRefreshes += 1;
      task().then(
        (value) => { _activeFactsRefreshes -= 1; _drainFactsRefreshQueue(); resolve(value); },
        (err) => { _activeFactsRefreshes -= 1; _drainFactsRefreshQueue(); reject(err); }
      );
    };
    _factsRefreshQueue.splice(_factsQueueSlot(priority), 0, { run, priority, at: Date.now(), key: options.key });
    _drainFactsRefreshQueue();
  });
}

/**
 * Move the waiting task named `key` ahead to `priority`, when a later caller
 * needs it sooner than the one that queued it (a list finds the read of a
 * project with an active session queued by the boot pass as an ordinary cold
 * read). A task already running, already as urgent, or not queued is left alone.
 * @param {number} key
 * @param {number} priority
 * @returns {boolean} Whether a task moved.
 */
function _promoteFactsRefresh(key, priority) {
  const i = _factsRefreshQueue.findIndex((item) => item.key === key);
  if (i < 0 || _factsRefreshQueue[i].priority <= priority) return false;
  const [item] = _factsRefreshQueue.splice(i, 1);
  item.priority = priority;
  _factsRefreshQueue.splice(_factsQueueSlot(priority), 0, item);
  return true;
}

/**
 * A project's cached facts entry (fresh or stale), or `null` when there is none.
 * @param {number} projectId
 * @returns {{at: number, facts: object}|null}
 */
function _factsEntry(projectId) {
  return _factsCache.get(projectId) || null;
}

/**
 * Drop a project's cached facts entry (#3517) — called once an accepted
 * `updateProject` has finished WRITING `project.json` (every field in the
 * request, not just one), so the next `listProjects()`/`readProjectFacts`
 * pays the scanner round trip instead of serving the pre-save value for up
 * to `FACTS_CACHE_TTL_MS`. Never called for a rejected or pre-persistence
 * failed update — `_applyProjectUpdates` only reaches the call site after
 * every write in the request has landed; an earlier `return`/`throw` (a
 * rename's `fs.renameSync` failure, a disk write that threw) exits before
 * it, leaving a still-valid cache entry alone rather than discarding real
 * data over a change that never happened.
 *
 * #3517 Round 2 (Arc C1 / PRR-A M1): also bumps the project's generation
 * token and drops any `_inflightFacts` entry. Without the generation bump,
 * an in-flight flight that STARTED before this call (reading pre-save
 * facts, e.g. a stale-while-revalidate background refresh) would still
 * publish its pre-save result into `_factsCache` once it settles, silently
 * overwriting whatever a fresh post-save read had just cached. Without
 * dropping `_inflightFacts`, an immediate post-save `listProjects()` cold
 * miss would find that same pre-save flight still registered and JOIN it
 * instead of starting a fresh scan, returning pre-save facts outright.
 * @param {number} projectId
 */
function _invalidateFactsCache(projectId) {
  _factsGeneration.set(projectId, (_factsGeneration.get(projectId) || 0) + 1);
  _factsCache.delete(projectId);
  _inflightFacts.delete(projectId);
  _justSaved.add(projectId);
}

/**
 * Start (or join) the single-flight read for a project's facts, under the
 * serial refresh queue above. Resolving updates the cache; rejecting leaves
 * the existing cache entry (if any) untouched, so a stale value already
 * served stays servable and the next call simply retries — a background
 * refresh failure never corrupts state or throws into a caller that isn't
 * awaiting it.
 *
 * #3517 Round 2: a flight records the generation current when it STARTS
 * and, on settling, publishes into `_factsCache` only if that generation is
 * STILL current — an invalidation that landed while this flight was
 * already running bumped the generation (and cleared this flight's own
 * `_inflightFacts` slot), so a late-arriving, now-stale result must not
 * overwrite whatever a later, current flight already cached. The `finally`
 * clears `_inflightFacts` only if it still points at THIS flight: a flight
 * already detached by `_invalidateFactsCache` — or superseded by a newer
 * flight that has since taken the slot — must not clobber either.
 * @param {object} p - Project with `id`
 * @param {number} [priority] - Where the read goes in the queue (#4319): a row
 *   with no entry reads as `FACTS_READ_COLD` (`FACTS_READ_LIVE` with an active
 *   session), a stale entry's refresh as `FACTS_READ_REFRESH`, the default. A
 *   flight already waiting is moved ahead when this caller is more urgent.
 * @returns {Promise<object>}
 */
function _startFactsRefresh(p, priority = FACTS_READ_REFRESH) {
  let pending = _inflightFacts.get(p.id);
  if (pending) {
    _promoteFactsRefresh(p.id, priority);
  } else {
    const startedAtGen = _factsGeneration.get(p.id) || 0;
    pending = _enqueueFactsRefresh(() => _internal.readProjectFacts(p, { interactive: false }), { priority, key: p.id })
      .then((fresh) => {
        if ((_factsGeneration.get(p.id) || 0) === startedAtGen) {
          _factsCache.set(p.id, { at: Date.now(), facts: fresh });
          _justSaved.delete(p.id);
        }
        return fresh;
      })
      .finally(() => {
        if (_inflightFacts.get(p.id) === pending) _inflightFacts.delete(p.id);
      });
    _inflightFacts.set(p.id, pending);
  }
  return pending;
}

// How long a `listUnregistered` scan result may be served from cache before
// `listAllProjects` pays the scanner-child round trip again (#2948). The
// dashboard polls `GET /api/projects` every 10s; set well above that for the
// same reason as `FACTS_CACHE_TTL_MS` — most consecutive polls are pure cache
// hits, and the walk itself still costs its full, unchanged budget when it
// does run.
const UNREGISTERED_CACHE_TTL_MS = 60000;
/**
 * Keyed on `projectsDir` + the sorted registered-name set actually passed as
 * `skipNames` — a key changes the instant a project is created, attached, or
 * deleted, which is exactly when a cached scan would otherwise misreport a
 * directory's registration status. This makes the cache self-invalidating on
 * every registered-set change with no separate clear call needed at each of
 * `createProject`/`createProjectAsync`/`attachProject`/`deleteProject`/
 * `deleteProjectAsync` — `_resetUnregisteredCache` below exists for tests and
 * for bounding the map's size, not for correctness.
 * Also keyed, per entry, on the `dirScanner.request` function reference that
 * produced it (Architect Ruling A506-W3C-SCOPE-R2): a test that stubs
 * `dirScanner.request` for its own call must not be served a cached result
 * an earlier call produced through a DIFFERENT reference (the real scanner,
 * or a different stub) — a reference change makes any prior entry a miss
 * regardless of its age, so stubbing `dirScanner.request` always reaches it.
 * @type {Map<string, {at: number, result: {unregistered: object[], truncated: boolean}, requestFn: Function}>}
 */
const _unregisteredCache = new Map();
/**
 * Whether any `listUnregistered` walk has ended (answered or failed) since this
 * process started (#4319). Until then a list with no cached walk waits for it
 * only as long as `FIRST_LIST_LIMIT_MS` leaves after the cold reads, and is
 * handed on with `SCAN_PENDING` when that runs out.
 */
let _firstWalkSettled = false;
/**
 * Single-flight coalescing for the `listUnregistered` scanner request itself,
 * same shape and same reason as `_inflightFacts` above: concurrent
 * `listAllProjects()` calls for the same key share one in-flight request
 * instead of queueing duplicate ~4.75s walks onto the scanner child.
 * @type {Map<string, Promise<{unregistered: object[], truncated: boolean}>>}
 */
const _unregisteredInflight = new Map();

/**
 * The cache/inflight key for a `listUnregistered` scan.
 * @param {string} projectsDir
 * @param {Set<string>} allRegisteredNames
 * @returns {string}
 */
function _unregisteredCacheKey(projectsDir, allRegisteredNames) {
  return `${projectsDir}::${[...allRegisteredNames].sort().join(',')}`;
}

/**
 * The cached `listUnregistered` entry for `key` (fresh or stale), or `null`
 * when there is none, or `dirScanner.request` is no longer the same function
 * reference that produced it — a reference change is always a hard miss,
 * never served stale, so a test that stubs the scanner reaches it exactly
 * (stale-while-revalidate only applies to a plain TTL expiry).
 * @param {string} key
 * @returns {{at: number, result: {unregistered: object[], truncated: boolean}, requestFn: Function}|null}
 */
function _unregisteredEntry(key) {
  const entry = _unregisteredCache.get(key);
  if (!entry || entry.requestFn !== dirScanner.request) return null;
  return entry;
}

/**
 * Issue the `listUnregistered` scanner request for `key`, joining one already
 * in flight. Rejects exactly as `dirScanner.request` does; `listAllProjects`
 * is still the one place that interprets a rejection — this only de-dupes and,
 * on success, populates the cache.
 * @param {string} projectsDir
 * @param {Set<string>} allRegisteredNames
 * @param {string} key
 * @returns {Promise<{unregistered: object[], truncated: boolean}>}
 */
function _requestUnregisteredWalk(projectsDir, allRegisteredNames, key) {
  const inflight = _unregisteredInflight.get(key);
  if (inflight) return inflight;

  // Captured now, not read again inside `.then()`: the cache entry must
  // record whichever reference actually produced this result, even if a
  // test reassigns `dirScanner.request` again before this promise settles.
  const requestFn = dirScanner.request;
  // Queued through the SAME serial facts-refresh queue `_startFactsRefresh`
  // uses (#3404): the single-threaded dir-scanner child serves every request
  // one at a time regardless of which caller issued it, but `requestFn`'s own
  // 5000ms deadline timer starts the instant it is CALLED, not when the child
  // picks the request up — so issuing `listUnregistered` directly, alongside
  // a backlog of queued `projectFacts` requests, could burn its own deadline
  // entirely in the queue before the child ever touches it. Wrapping the call
  // in a thunk defers it until this queue actually dequeues it.
  const tracked = _enqueueFactsRefresh(() => requestFn(
    'listUnregistered',
    { dir: projectsDir, skipNames: [...allRegisteredNames], budgetMs: PROJECT_WALK_BUDGET_MS },
    {
      timeoutMs: PROJECT_SCAN_TIMEOUT_MS,
      what: `reading ${projectsDir}`,
      pathKey: projectsDir
    }
  )).then((result) => {
    _unregisteredCache.set(key, { at: Date.now(), result, requestFn });
    return result;
  }).finally(() => {
    _firstWalkSettled = true;
    _unregisteredInflight.delete(key);
  });

  _unregisteredInflight.set(key, tracked);
  return tracked;
}

/**
 * Forget every cached `listUnregistered` result and in-flight request. For
 * tests, and to bound the maps' size: a long-running server's own cache would
 * otherwise keep one entry per registered-set generation forever.
 */
function _resetUnregisteredCache() {
  _unregisteredCache.clear();
  _unregisteredInflight.clear();
  _firstWalkSettled = false;
  // The list snapshot embeds the walk's result, so a caller asking for a
  // fresh walk is asking for a fresh list too (#3515).
  _resetListSnapshots();
}

/**
 * List all projects, enriched with metadata.
 *
 * Facts are gathered ONE PROJECT AT A TIME, for projects whose cached facts
 * are missing or stale — see the comment at the loop for why sequential issue
 * is a correctness requirement and not a throttle. The route's cost for those
 * projects is therefore the SUM of their reads, not the slowest of them; on a
 * healthy fleet that is about a millisecond each (measured; see
 * `architecture.md`'s Scaling Model), and an unreadable directory costs its
 * deadline once before the backoff takes over. A project whose cache is still
 * fresh (`FACTS_CACHE_TTL_MS`) costs nothing here at all — no scanner request
 * is issued for it. The archived list (`options.archived`) does not pay that
 * sum: it waits for a few never-read projects, for a limited time, and lists
 * the others without facts until they are read. Callers MUST await — this
 * returned an array directly before #884.
 *
 * @param {object} [options] - Filter options passed to store.projects.list
 * @returns {Promise<object[]>}
 */
async function listProjects(options = {}) {
  return (await _listProjectsWithMeta(options)).list;
}

/**
 * The projects with no facts entry in the order their reads go (A-6827-W1C2-3):
 * just saved, then with an active session, then the rest, keeping the list
 * order within each, each with the queue priority its read gets (#4319). One
 * store read for the whole list, never one per project.
 * @param {Array<{at: number, p: object}>} cold
 * @returns {Array<{at: number, p: object, priority: number}>}
 */
function _liveFirst(cold) {
  if (cold.length === 0) return [];
  const live = new Set(store.sessions.listLiveAll().map((s) => s.projectId));
  const priorityOf = (p) => (_justSaved.has(p.id) ? FACTS_READ_SAVED : live.has(p.id) ? FACTS_READ_LIVE : FACTS_READ_COLD);
  return cold.map((c) => ({ ...c, priority: priorityOf(c.p) }))
    .sort((a, b) => a.priority - b.priority || a.at - b.at);
}

/**
 * {@link listProjects}, with how many of its rows are placeholders whose read
 * did not finish in time (#4319). The list half's own callers read `unsettled`;
 * everyone else calls `listProjects`.
 * @param {object} [options] - Filter options (see `store.projects.list`).
 * @returns {Promise<{list: object[], unsettled: number, startedAt: number}>} `startedAt`: when
 *   this list began, so the caller can share `FIRST_LIST_LIMIT_MS` between the reads and the walk.
 */
async function _listProjectsWithMeta(options = {}) {
  const startedAt = Date.now();
  const projects = store.projects.list(options);
  // The ten-second poll — the one caller that opts into the failure backoff.
  //
  // ISSUED ONE AT A TIME for every project whose cache entry is missing or
  // stale, and that is a correctness requirement rather than a throttle. The
  // child is single-threaded and each `projectFacts` now performs
  // `git.getInfo` — several `execSync` spawns under one shared budget — plus a
  // governance read and a config parse, all synchronous in that process. Firing N requests in one tick
  // put N deadlines on a SERIAL queue, and `dir-scanner.js` starts each timer
  // when the request is ISSUED, not when the child picks it up. The tail of a
  // large fleet therefore spent its whole deadline waiting its turn, and when it
  // expired the supervisor killed the shared child: healthy-but-queued paths came
  // back `tcAborted`, one of them earned the "grant Full Disk Access" hint this
  // module exists to prevent, they entered the 30s→5min backoff, and the kill
  // discarded `git.getInfo`'s in-child cache so the retry was equally cold. The
  // failure scaled with project count and nothing bounded it.
  //
  // Sequential issue makes each deadline honest — the timer starts when the work
  // does — and means a hung directory cannot take a sibling with it, because no
  // sibling is in flight to abort. Concurrency bought nothing against a worker
  // that was serial anyway — which is exactly why #2771's fix is a cache in
  // front of this loop, never parallelizing it.
  const facts = [];
  // Bounded cold start (#3404 for the archived list, #4319 for the registered
  // one): the sequential-issue rule above is correct and stays unconditional,
  // but a cold server holds 100+ projects with NO cache entry at all yet, and
  // awaiting every one of those in strict sequence serialized the whole
  // request behind 100+ scanner round trips (14.9 s measured for 145
  // registered projects). Every cold project starts as a placeholder while
  // its real facts are read in the background, same stale-while-revalidate
  // shape as a TTL-expired entry. The archived list waits for the first
  // ARCHIVED_COLD_AWAITED only, for at most ARCHIVED_COLD_WAIT_MS; the
  // registered list waits for all of them, for at most
  // REGISTERED_COLD_WAIT_MS. Starting them together does not break the rule
  // above: they still reach the scanner one at a time, through
  // `_enqueueFactsRefresh`, which starts each deadline with its own read.
  const awaited = [];
  /** @type {Array<{at: number, p: object}>} The projects with no facts entry at all, in list order. */
  const cold = [];
  for (const p of projects) {
    const entry = _factsEntry(p.id);
    if (entry && (Date.now() - entry.at) < FACTS_CACHE_TTL_MS) {
      facts.push(entry.facts);
      continue;
    }
    // Single-flight (#2948): an overlapping call for the SAME project joins
    // the request already in flight rather than issuing its own, whether
    // this call ends up awaiting it (no entry at all yet) or not (stale
    // entry, below).
    if (entry) {
      // Stale-while-revalidate (PRR-B R-Gate Round 1, #2948): a TTL-expired
      // entry is still served immediately — this is exactly the periodic
      // cliff the issue is about, every FACTS_CACHE_TTL_MS otherwise — while
      // a background refresh (still single-flighted, so concurrent callers
      // for the same project share it) updates the cache for the NEXT call.
      // A refresh that rejects leaves this entry in place untouched; nothing
      // here awaits it, so the failure neither blocks this response nor
      // becomes an unhandled rejection.
      facts.push(entry.facts);
      _startFactsRefresh(p).catch((err) => {
        log.warn('Background facts refresh failed; the stale cached entry stays in place and the next call retries', {
          project: p.name, error: err && err.message ? err.message : String(err)
        });
      });
      continue;
    }
    const placeholder = { exists: true, governanceState: 'not-applicable', git: null, config: null, version: null };
    cold.push({ at: facts.length, p, placeholder });
    facts.push(placeholder);
  }
  // Issued with the priority they are read at (#4319, A-6827-W1C2-3): a row
  // with no entry goes ahead of the background refreshes queued above, also of
  // those an earlier list left waiting; a project just saved goes first, then
  // the projects with an active session, in every list, the archived one
  // included, since at boot the Master's fleet map asks for that one before the
  // first GET (PRR-A W1 of #4326). The archived list awaits its first
  // ARCHIVED_COLD_AWAITED of this order (#3404).
  const ordered = _liveFirst(cold);
  for (const [i, { at, p, priority }] of ordered.entries()) {
    const reading = _startFactsRefresh(p, priority).catch((err) => {
      log.warn('Facts could not be read for a project; it is listed without them and the next call retries', {
        project: p.name, error: err && err.message ? err.message : String(err)
      });
      return null;
    });
    if (options.archived !== true || i < ARCHIVED_COLD_AWAITED) awaited.push({ at, reading });
  }
  await _fillWithinLimit(facts, awaited, options.archived === true ? ARCHIVED_COLD_WAIT_MS : REGISTERED_COLD_WAIT_MS);
  // How many rows this list hands on as placeholders because their read did not
  // finish in time. `_buildListSnapshot` keeps such a list only briefly (#4319).
  const unsettled = cold.filter(({ at, placeholder }) => facts[at] === placeholder).length;
  // Drop cache entries of projects that no longer exist, so a long-running
  // server's cache does not grow without bound. Asked of the store and not of
  // the list being built: a project missing from a filtered list still exists,
  // and dropping its facts makes the next list that does hold it read them all
  // again (#4239, where every normal list emptied the archived one's).
  if (_factsCache.size > projects.length) {
    const existing = new Set(store.projects.list({ archived: true }).map((p) => p.id));
    for (const id of _factsCache.keys()) {
      if (!existing.has(id)) _factsCache.delete(id);
    }
  }
  // ONE tmux invocation for the whole list, shared by every enrichment below.
  // Built here rather than inside `enrichProject` so the projects that DO have
  // sessions share a single answer instead of each asking for their own; it
  // spawns nothing if none of them has a session to ask about.
  const tmuxSessionNames = tmux.createSessionNameSnapshot();
  // Enriched in chunks, yielding the main thread between them (#3515):
  // `enrichProject` is mostly synchronous store work, and one Promise.all over
  // a large fleet held the loop for the whole list (~110-125ms at 80 projects,
  // with every other route waiting). Each chunk still runs concurrently, so
  // the awaits inside it (engine detection, session names) keep overlapping.
  const enriched = [];
  for (let i = 0; i < projects.length; i += LIST_ENRICH_CHUNK) {
    const chunk = projects.slice(i, i + LIST_ENRICH_CHUNK);
    enriched.push(...await Promise.all(chunk.map((p, j) => enrichProject(p, facts[i + j], { tmuxSessionNames }))));
    if (i + LIST_ENRICH_CHUNK < projects.length) await new Promise((resolve) => setImmediate(resolve));
  }
  return { list: enriched, unsettled, startedAt };
}

/**
 * `promise`'s value if it settles within `limitMs`, else `null`; the promise
 * itself goes on. A limit already used up still gives the promise one turn,
 * so an answer that is ready is never thrown away.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} limitMs
 * @returns {Promise<T|null>}
 */
function _withinLimit(promise, limitMs) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, limitMs)); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * Put each awaited read's facts into its place in `facts`, waiting for all of
 * them together for at most `limitMs`. What arrives later stays out of this
 * list, so a list never changes after it was handed on; the read itself goes on
 * and fills the cache for the next one.
 * @param {object[]} facts - The list's facts, changed in place.
 * @param {Array<{at: number, reading: Promise<object|null>}>} awaited - Reads that
 *   never reject; null leaves the placeholder standing.
 * @param {number} limitMs
 * @returns {Promise<void>}
 */
async function _fillWithinLimit(facts, awaited, limitMs) {
  if (awaited.length === 0) return;
  let open = true;
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, limitMs); });
  const reads = awaited.map(({ at, reading }) => reading.then((fresh) => {
    if (open && fresh) facts[at] = fresh;
  }));
  await Promise.race([Promise.all(reads), limit]);
  open = false;
  clearTimeout(timer);
}

/**
 * Forget every cached project facts entry. For tests.
 */
function _resetFactsCache() {
  _justSaved.clear();
  _agedWentLast = false;
  _factsCache.clear();
  _inflightFacts.clear();
  _factsGeneration.clear();
  _resetListSnapshots();
  _factsRefreshQueue.length = 0;
  _activeFactsRefreshes = 0;
  _resetUnregisteredCache();
}

/**
 * Sync all registered projects: ensure scaffolding and regenerate engine configs.
 * Called on server startup to bring all projects up to date with current code.
 * @returns {{ synced: number, errors: string[] }}
 */
function syncAllProjects() {
  const allProjects = store.projects.list();
  const errors = [];
  let synced = 0;

  // Hoist global config load outside the loop (#247 hardening). Reading
  // ~/.tangleclaw/config.json N times during boot is wasteful, but the
  // more important fix is the concurrency guard: if a PATCH /api/config
  // fires mid-loop and flips stripAiCoauthors, per-project reloads would
  // produce a half-on/half-off end state across the project list. A
  // single hoisted snapshot pins behaviour for the duration of the sync.
  let snapshotConfig = null;
  try {
    snapshotConfig = store.config.load();
  } catch (err) {
    errors.push(`config load failed: ${err.message}`);
    // syncGitHooks defaults to ON for a null config — see git-hooks.js:317
    // — which keeps the failure mode safe (install attempted, foreign
    // hooks preserved by the install-time guard).
  }

  // Hoisted for the same reason as the config snapshot above, plus one specific
  // to engines: `listWithAvailability()` shells out a detection probe per engine
  // profile, so resolving per project would multiply that across the whole list
  // on every boot. `null` means nothing is installed — see the per-project use.
  let defaultEngineId = null;
  try {
    defaultEngineId = engines.resolveDefaultEngine(snapshotConfig);
  } catch (err) {
    errors.push(`engine detection failed: ${err.message}`);
  }

  // #1022 — retire any TangleClaw hook still sitting in the tracked, shared
  // `.claude/settings.json`, for EVERY project including ARCHIVED ones.
  //
  // Its own pass rather than a line in the loop below, because that loop reads
  // `store.projects.list()`, which excludes archived projects — so a sweep inside
  // it could not reach the projects that need it most. The relocation retires
  // from the old file on each sync, but a sync only happens on launch, create,
  // attach, PATCH, or a governed project's boot. A project that is archived, or
  // simply never opened again, would keep an entry naming an absolute path to one
  // install in a file its clones are meant to commit, permanently — and
  // `scanForOrphanHooks` cannot backstop it: on this machine that path still
  // resolves, so it is not an orphan by that predicate, and that scan filters
  // archived projects out too.
  //
  // This repo already ruled the same way once, under #247 — filtering on
  // `{archived: false}` would leave orphan hooks on archived projects — so this is
  // consistency rather than new policy. Retire-only, so it can never install a
  // hook into a project that should not have one; an existsSync plus a parse per
  // project, and `_retireHooksIn` writes only when it actually removes something.
  for (const project of store.projects.list({ archived: true })) {
    // An update that an earlier server left running is moving this checkout (#4207).
    if (!project.path || updateGate.holdsBack(project.path)) continue;
    try {
      engines._retireHooksIn(path.join(project.path, '.claude', engines.SHARED_SETTINGS_BASENAME));
    } catch (err) {
      // A migration sweep must never be the thing that stops a boot.
      log.warn('Could not retire legacy hooks from the tracked settings file', {
        project: project.name, error: err.message
      });
    }
  }

  for (const project of allProjects) {
    try {
      if (!project.path || !fs.existsSync(project.path)) continue;
      if (updateGate.holdsBack(project.path)) {
        errors.push(`${project.name}: ${updateGate.UPDATE_RUNNING_MESSAGE}`);
        continue;
      }

      // Ensure session memory directory exists
      const memoriesDir = path.join(project.path, '.tangleclaw', 'memories');
      if (!fs.existsSync(memoriesDir)) {
        fs.mkdirSync(memoriesDir, { recursive: true });
      }
      const memoryFile = path.join(memoriesDir, 'MEMORY.md');
      if (!fs.existsSync(memoryFile)) {
        fs.writeFileSync(memoryFile, '# Session Memory\n\nThis file persists context across AI sessions. Update it with key decisions, progress, and open questions.\n');
      }

      // Regenerate engine config via the #240 drift-aware helper. This is
      // the startup-sync path that, per the original #240 bug, silently
      // clobbers PR-driven CLAUDE.md edits — the helper's warn fires here
      // first, giving operators visibility BEFORE the overwrite lands.
      const projConfig = store.projectConfig.load(project.path);

      // DB is the single source of truth for the engine, same as the
      // session-launch path (sessions.js — #320). The old
      // `projConfig.engine || project.engine` chain was doubly broken: store
      // rows expose `engineId` (so `project.engine` was always undefined),
      // and any project whose project.json lacked an `engine` key silently
      // fell back to claude — boot regenerated a CLAUDE.md while the true
      // engine's config (e.g. .codex.yaml) went stale forever.
      // A row with no engine falls back to the resolved default rather than a
      // hardcoded 'claude', which on a machine without Claude Code regenerated a
      // CLAUDE.md for an engine that isn't installed. No engine at all → skip
      // this project's config rather than generate one for a guess.
      // No engine at all → skip only the engine-config write, not the rest of
      // the iteration. `continue` here also skipped the #247 git-hooks sync,
      // whose own comment says it is deliberately NOT gated on engine state,
      // and skipped `synced++`, under-reporting the sync. The fallback to the
      // resolved default is defensive: `engine_id` is NOT NULL DEFAULT 'claude',
      // so a row's engine is normally always set, but `projects.update` writes
      // `engine_id` without coalescing and an empty string would reach here.
      const engineId = project.engineId || defaultEngineId;
      const engineProfile = engineId ? store.engines.get(engineId) : null;
      if (engineProfile && engineProfile.configFormat) {
        // The return value is read, not discarded. A managed-block merge can be
        // REFUSED (malformed markers, a marker literal in an injected shared
        // doc), and a refusal means this project silently has no generated
        // config — the same shape as the defect this write path was just fixed
        // for, where a guide nobody could read was reported as delivered.
        const cfgResult = engines.writeEngineConfig(engineId, project.path, projConfig, engineProfile);
        if (cfgResult.error) {
          log.warn('engine config not written at boot sync — project has no generated config', {
            project: project.name,
            engineId,
            configFilePath: cfgResult.configFilePath,
            error: cfgResult.error
          });
        }
        // #330 — for a plugin-governed project, also strip any stale TC-generated
        // `.hooks` block at boot, so the deferral is complete on the first
        // post-onboard restart rather than waiting for the next session
        // launch/create/PATCH (the other `syncEngineHooks` call sites). Gated to
        // governed projects so non-governed boot behavior is unchanged — their
        // hooks are still synced only at launch/create/PATCH, as before. Keeps
        // the two config writers symmetric for governed projects at boot
        // (feedback_symmetric_capability_gates).
        if (engines.isPluginGoverned(project.path)) {
          engines.syncEngineHooks(project.path);
        }
      }


      // #247 — sync the commit-msg git hook on each TC restart so projects
      // that existed before the feature shipped pick up the hook on first
      // boot after upgrade, and so toggle-OFF state is reapplied to any
      // project that may have been mutated externally between restarts.
      // `snapshotConfig` (hoisted above) pins the toggle value for the
      // whole sync — avoids the half-on/half-off race if a PATCH fires
      // mid-loop.
      //
      // Decision (#330): deliberately NOT gated by `isPluginGoverned`. The
      // commit-msg git hook enforces TC's own commit conventions and is
      // orthogonal to Prawduct governance — the V2 plugin owns CLAUDE.md +
      // session (SessionStart/Stop) hooks, not git hooks. A plugin-governed
      // project still wants TC's commit-msg hook, so this stays unconditional.
      try {
        gitHooks.syncGitHooks(project.path, snapshotConfig);
      } catch (err) {
        errors.push(`${project.name} (git hooks): ${err.message}`);
      }

      synced++;
    } catch (err) {
      errors.push(`${project.name}: ${err.message}`);
    }
  }

  // #252 — sync the global git template once per startup, using the
  // same hoisted config snapshot the per-project loop ran under so the
  // toggle value is identical across both surfaces. This catches the
  // case where TC was installed BEFORE #252 shipped and the operator
  // never toggled the field since (default-ON means we want the
  // template directory populated). Failures here don't fail the rest
  // of the sync — the per-project hook installs above are still the
  // primary enforcement layer.
  try {
    gitTemplate.syncGlobalTemplate(snapshotConfig);
  } catch (err) {
    errors.push(`global git template: ${err.message}`);
  }

  return { synced, errors };
}

/**
 * The async twin of {@link syncAllProjects}, backed by `lib/projects-async-io.js`
 * for reads and `fs.promises` for writes (#2864 Ruling A502-W1D-R2). `server.js`
 * keeps calling the synchronous original, which is left untouched.
 * @returns {Promise<{synced: number, errors: string[]}>}
 */
async function syncAllProjectsAsync() {
  const allProjects = store.projects.list();
  const errors = [];
  let synced = 0;

  let snapshotConfig = null;
  try {
    snapshotConfig = store.config.load();
  } catch (err) {
    errors.push(`config load failed: ${err.message}`);
  }

  let defaultEngineId = null;
  try {
    defaultEngineId = engines.resolveDefaultEngine(snapshotConfig);
  } catch (err) {
    errors.push(`engine detection failed: ${err.message}`);
  }

  for (const project of store.projects.list({ archived: true })) {
    if (!project.path) continue;
    try {
      engines._retireHooksIn(path.join(project.path, '.claude', engines.SHARED_SETTINGS_BASENAME));
    } catch (err) {
      log.warn('Could not retire legacy hooks from the tracked settings file', {
        project: project.name, error: err.message
      });
    }
  }

  const fsp = fs.promises;

  for (const project of allProjects) {
    try {
      if (!project.path) continue;
      const projectStat = await projectsAsyncIo.statProjectPathAsync(project.path, { noCache: true });
      if (!projectStat.exists) continue;

      const memoriesDir = path.join(project.path, '.tangleclaw', 'memories');
      const memoriesStat = await projectsAsyncIo.statProjectPathAsync(memoriesDir, { noCache: true });
      if (!memoriesStat.exists) {
        await fsp.mkdir(memoriesDir, { recursive: true });
      }
      const memoryFile = path.join(memoriesDir, 'MEMORY.md');
      const memoryStat = await projectsAsyncIo.statProjectPathAsync(memoryFile, { noCache: true });
      if (!memoryStat.exists) {
        await fsp.writeFile(memoryFile, '# Session Memory\n\nThis file persists context across AI sessions. Update it with key decisions, progress, and open questions.\n');
      }

      const projConfig = store.projectConfig.load(project.path);

      const engineId = project.engineId || defaultEngineId;
      const engineProfile = engineId ? store.engines.get(engineId) : null;
      if (engineProfile && engineProfile.configFormat) {
        const cfgResult = engines.writeEngineConfig(engineId, project.path, projConfig, engineProfile);
        if (cfgResult.error) {
          log.warn('engine config not written at boot sync — project has no generated config', {
            project: project.name,
            engineId,
            configFilePath: cfgResult.configFilePath,
            error: cfgResult.error
          });
        }
        if (engines.isPluginGoverned(project.path)) {
          engines.syncEngineHooks(project.path);
        }
      }

      try {
        gitHooks.syncGitHooks(project.path, snapshotConfig);
      } catch (err) {
        errors.push(`${project.name} (git hooks): ${err.message}`);
      }

      synced++;
    } catch (err) {
      errors.push(`${project.name}: ${err.message}`);
    }
  }

  try {
    gitTemplate.syncGlobalTemplate(snapshotConfig);
  } catch (err) {
    errors.push(`global git template: ${err.message}`);
  }

  return { synced, errors };
}

// ── Orphan Hook Scan + Repair (#145, chunk 2) ──
//
// Bulk-repair pathway for projects whose .claude hook settings files have entries
// referencing $CLAUDE_PROJECT_DIR/<path> targets that no longer exist on disk.
// The chunk-1 `requires` filter (engines.js) prevents NEW orphans from being
// injected by syncEngineHooks. This pathway cleans up EXISTING orphans without
// waiting for each project's next session-launch sync — important because an
// orphan Stop hook triggers an infinite hook-failure → synthetic-user-message
// loop in Claude Code, so users need a non-launch escape hatch.
//
// Scope decisions:
// - Only `$CLAUDE_PROJECT_DIR/...` references are classified. Absolute paths
//   (e.g. the silentPrime hook's `/Users/.../sessionstart-prime-claude.sh`) are not
//   probed: in command strings they're ambiguous with CLI flags / URLs, and
//   the known incident shapes all involve $CLAUDE_PROJECT_DIR.
// - Path traversal (`..`) and absolute path entries are treated as not-orphan
//   (skipped from the check). The requires-filter rejects them; here we just
//   don't touch them — the existence question is meaningless for traversal.
// - Archived projects are skipped — they aren't candidates for live sessions.
// - The scan never mutates; only `repairOrphanHooks` writes. Atomic write via
//   tmp-file + rename so a crash mid-write can't corrupt settings.json.

const CLAUDE_PROJECT_DIR_PATTERNS = [
  /\$CLAUDE_PROJECT_DIR\/([^\s"'$]+)/g,
  /\$\{CLAUDE_PROJECT_DIR\}\/([^\s"'$]+)/g
];

/**
 * Extract `$CLAUDE_PROJECT_DIR/<path>` references from a shell command string.
 * Returns the captured relative paths (without the env-var prefix).
 *
 * The module-level `CLAUDE_PROJECT_DIR_PATTERNS` carry the `/g` flag, which
 * means a shared `lastIndex` would bleed across calls and skip matches on
 * repeated invocations. Per-call `new RegExp(src.source, src.flags)` gives
 * each call its own stateful clone (Critic N1).
 *
 * Out of scope: `~/path`, `$HOME/path`, or any other prefix shape — the known
 * incident shape uses `$CLAUDE_PROJECT_DIR` exclusively, and broadening the
 * matcher risks false-positive auto-strips (Critic T5).
 *
 * @param {string} command
 * @returns {string[]}
 */
function _extractClaudeProjectDirPaths(command) {
  if (typeof command !== 'string' || !command) return [];
  const results = [];
  for (const src of CLAUDE_PROJECT_DIR_PATTERNS) {
    const re = new RegExp(src.source, src.flags);
    let m;
    while ((m = re.exec(command)) !== null) {
      // Strip trailing punctuation that often appears after a path on the
      // command line (closing quote handled by the char-class, but a stray `,`
      // or `;` could trail in compound commands).
      let rel = m[1].replace(/[,;]+$/, '');
      if (rel) results.push(rel);
    }
  }
  return results;
}

/**
 * Return the list of `$CLAUDE_PROJECT_DIR/<path>` references in a hook entry's
 * inner-command strings that don't exist on disk under projectPath. Path
 * traversal and absolute paths inside captured groups are skipped (treated as
 * not-orphan) so this function only ever flags well-formed project-relative
 * references — same conservative posture as `_filterHookEntriesByRequires`
 * but inverted: that one fails-closed (treats traversal as missing/skip),
 * this one fails-open (treats traversal as unknown/ignore) because the
 * consequence of a false positive here is data loss (auto-stripping a hook
 * that the user wants).
 * @param {object} entry - Hook entry like `{ matcher, hooks: [...] }`
 * @param {string} projectPath - Absolute project root
 * @returns {string[]} Missing relative paths
 */
function _hookEntryOrphanMissing(entry, projectPath) {
  if (!entry || !Array.isArray(entry.hooks)) return [];
  const missing = [];
  for (const inner of entry.hooks) {
    if (!inner || typeof inner.command !== 'string') continue;
    const refs = _extractClaudeProjectDirPaths(inner.command);
    for (const rel of refs) {
      // Defensive: skip traversal / absolute. Don't auto-strip on these.
      if (rel.startsWith('/') || rel.split(/[/\\]/).includes('..')) continue;
      if (!fs.existsSync(path.join(projectPath, rel))) {
        missing.push(rel);
      }
    }
  }
  return missing;
}

// Both files Claude Code loads hooks from, in the order it merges them. The scan
// and the repair below read every one, because an orphaned hook is orphaned
// wherever it sits: the operator may write to either, and TangleClaw's own entries
// live in `settings.local.json` since they name an absolute install path (#1022).
// Scanning only the shared file would have gone quiet about exactly the hooks this
// scanner exists to catch — TangleClaw's, the ones whose script paths move.
const HOOK_SETTINGS_BASENAMES = [
  engines.SHARED_SETTINGS_BASENAME,
  engines.LOCAL_SETTINGS_BASENAME
];

/**
 * Classify one project's hook files, yielding the orphans found in each.
 *
 * The single owner of "which files hold hooks, how they are read, and what an
 * orphan record looks like". Both `scanForOrphanHooks` (read-only) and
 * `repairOrphanHooks` (rewrites) call it, so the pair cannot disagree about what
 * counts as an orphan — the failure #145 exists to prevent is a scan that reports
 * one the repair then declines to remove, leaving the operator's only non-launch
 * escape from an infinite hook-failure loop pointing at nothing.
 *
 * Yields one entry per file that exists and parses, whether or not it holds
 * orphans, because the callers' skip reasons need to tell "no file" from "a file
 * with nothing wrong in it".
 * @param {string} projectPath - Absolute path to the project root.
 * @returns {{ files: Array<{basename: string, settingsPath: string, settings: object,
 *   orphans: Array<{event: string, index: number, file: string, matcher: string|undefined,
 *   missing: string[], commands: string[]}>}>, errors: string[] }}
 */
function _classifyHookFiles(projectPath) {
  const files = [];
  const errors = [];
  for (const basename of HOOK_SETTINGS_BASENAMES) {
    const settingsPath = path.join(projectPath, '.claude', basename);
    if (!fs.existsSync(settingsPath)) continue;
    let settings;
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch (err) {
      errors.push(`Failed to parse .claude/${basename}: ${err.message}`);
      continue;
    }
    const orphans = [];
    if (settings && settings.hooks && typeof settings.hooks === 'object') {
      for (const [eventName, entries] of Object.entries(settings.hooks)) {
        if (!Array.isArray(entries)) continue;
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const missing = _hookEntryOrphanMissing(entry, projectPath);
          if (missing.length > 0) {
            orphans.push({
              event: eventName,
              index: i,
              // Which file the entry is in. Without it two orphans at index 0 of
              // the same event are indistinguishable — and that became the common
              // case when TangleClaw's own entries moved to a different file from
              // the operator's (#1022).
              file: basename,
              matcher: entry.matcher,
              missing,
              commands: (entry.hooks || []).map((h) => h && h.command).filter(Boolean)
            });
          }
        }
      }
    }
    files.push({ basename, settingsPath, settings, orphans });
  }
  return { files, errors };
}

/**
 * The async twin of {@link _hookEntryOrphanMissing}, backed by
 * `lib/projects-async-io.js` (#2864 Ruling A502-W1D-R2).
 * @param {object} entry
 * @param {string} projectPath
 * @returns {Promise<string[]>}
 */
async function _hookEntryOrphanMissingAsync(entry, projectPath) {
  if (!entry || !Array.isArray(entry.hooks)) return [];
  const missing = [];
  for (const inner of entry.hooks) {
    if (!inner || typeof inner.command !== 'string') continue;
    const refs = _extractClaudeProjectDirPaths(inner.command);
    for (const rel of refs) {
      if (rel.startsWith('/') || rel.split(/[/\\]/).includes('..')) continue;
      const stat = await projectsAsyncIo.statProjectPathAsync(path.join(projectPath, rel), { noCache: true });
      if (!stat.exists) missing.push(rel);
    }
  }
  return missing;
}

/**
 * The async twin of {@link _classifyHookFiles}, backed by
 * `lib/projects-async-io.js` (#2864 Ruling A502-W1D-R2).
 * @param {string} projectPath
 * @returns {Promise<{files: object[], errors: string[]}>}
 */
async function _classifyHookFilesAsync(projectPath) {
  const files = [];
  const errors = [];
  for (const basename of HOOK_SETTINGS_BASENAMES) {
    const settingsPath = path.join(projectPath, '.claude', basename);
    const stat = await projectsAsyncIo.statProjectPathAsync(settingsPath, { noCache: true });
    if (!stat.exists) continue;
    let settings;
    try {
      settings = JSON.parse(await projectsAsyncIo.readProjectFileAsync(settingsPath, { noCache: true }));
    } catch (err) {
      errors.push(`Failed to parse .claude/${basename}: ${err.message}`);
      continue;
    }
    const orphans = [];
    if (settings && settings.hooks && typeof settings.hooks === 'object') {
      for (const [eventName, entries] of Object.entries(settings.hooks)) {
        if (!Array.isArray(entries)) continue;
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const missing = await _hookEntryOrphanMissingAsync(entry, projectPath);
          if (missing.length > 0) {
            orphans.push({
              event: eventName, index: i, file: basename, matcher: entry.matcher, missing,
              commands: (entry.hooks || []).map((h) => h && h.command).filter(Boolean)
            });
          }
        }
      }
    }
    files.push({ basename, settingsPath, settings, orphans });
  }
  return { files, errors };
}

/**
 * Scan all non-archived registered projects for hook entries in their
 * `.claude/settings.json` or `.claude/settings.local.json` that reference
 * `$CLAUDE_PROJECT_DIR/<path>` targets that don't exist. Read-only: does not
 * write. Returns inventory; each orphan names the `file` it was found in.
 *
 * @returns {{
 *   scanned: number,
 *   projectsWithOrphans: Array<{
 *     name: string,
 *     path: string,
 *     orphans: Array<{ event: string, index: number, file: string, matcher: string|undefined, missing: string[], commands: string[] }>
 *   }>,
 *   errors: Array<{ name: string, error: string }>
 * }}
 */
function scanForOrphanHooks() {
  const result = { scanned: 0, projectsWithOrphans: [], errors: [] };
  const allProjects = store.projects.list({ archived: false });
  for (const project of allProjects) {
    try {
      if (!project.path || !fs.existsSync(project.path)) continue;
      result.scanned++;
      const classified = _classifyHookFiles(project.path);
      for (const error of classified.errors) {
        result.errors.push({ name: project.name, error });
      }
      const orphans = classified.files.flatMap((f) => f.orphans);
      if (orphans.length > 0) {
        result.projectsWithOrphans.push({ name: project.name, path: project.path, orphans });
      }
    } catch (err) {
      result.errors.push({ name: project.name, error: err.message });
    }
  }
  return result;
}

/**
 * The async twin of {@link scanForOrphanHooks} (#2864 Ruling A502-W1D-R2):
 * identical contract, backed by `lib/projects-async-io.js`'s bounded
 * readers so a TCC-protected or stalled project path cannot wedge the
 * event loop the way the synchronous original can. `server.js` is
 * untouched -- it keeps calling the sync original; this is the entry
 * point a future caller awaits instead.
 * @returns {Promise<{scanned: number, projectsWithOrphans: object[], errors: object[]}>}
 */
async function scanForOrphanHooksAsync() {
  const result = { scanned: 0, projectsWithOrphans: [], errors: [] };
  const allProjects = store.projects.list({ archived: false });
  for (const project of allProjects) {
    try {
      if (!project.path) continue;
      const stat = await projectsAsyncIo.statProjectPathAsync(project.path, { noCache: true });
      if (!stat.exists) continue;
      result.scanned++;
      const classified = await _classifyHookFilesAsync(project.path);
      for (const error of classified.errors) {
        result.errors.push({ name: project.name, error });
      }
      const orphans = classified.files.flatMap((f) => f.orphans);
      if (orphans.length > 0) {
        result.projectsWithOrphans.push({ name: project.name, path: project.path, orphans });
      }
    } catch (err) {
      result.errors.push({ name: project.name, error: err.message });
    }
  }
  return result;
}

/**
 * Repair orphan hook entries in a project's hook settings files. Iterates the same
 * candidate set as `scanForOrphanHooks` (or a single named project), strips
 * entries whose inner-command `$CLAUDE_PROJECT_DIR/<path>` references are
 * missing, and writes the file back atomically (tmp + rename). All non-hook
 * keys and all kept hook entries are preserved.
 *
 * Idempotent: a second call on a freshly-repaired project finds nothing to
 * remove and is a no-op (file not rewritten).
 *
 * Atomicity caveat: same-directory `rename(2)` is atomic on POSIX. TC targets
 * macOS / Linux, so the contract holds — but a hypothetical Windows port
 * would need a different strategy (Critic T3).
 *
 * Formatting caveat: the rewritten file uses 2-space indent + trailing
 * newline. A project's settings.json that previously used tabs / 4-space /
 * no trailing newline will incur unrelated diff churn on first repair
 * (Critic N2). Acceptable since this is a one-time hygiene operation.
 *
 * @param {string|null} [projectName] - Optional single-project target
 * @returns {{
 *   repaired: Array<{ name: string, path: string, removed: object[] }>,
 *   skipped: Array<{ name: string, reason: string }>,
 *   errors: Array<{ name: string, error: string }>
 * }}
 */
function repairOrphanHooks(projectName = null) {
  const result = { repaired: [], skipped: [], errors: [] };
  let candidates;
  if (projectName) {
    const single = store.projects.getByName(projectName);
    if (!single) {
      result.errors.push({ name: projectName, error: 'Project not found' });
      return result;
    }
    candidates = [single];
  } else {
    candidates = store.projects.list({ archived: false });
  }
  for (const project of candidates) {
    try {
      if (!project.path || !fs.existsSync(project.path)) {
        result.skipped.push({ name: project.name, reason: 'project path missing' });
        continue;
      }
      if (updateGate.holdsBack(project.path)) {
        result.errors.push({ name: project.name, error: updateGate.UPDATE_RUNNING_MESSAGE });
        continue;
      }
      const classified = _classifyHookFiles(project.path);
      for (const error of classified.errors) {
        result.errors.push({ name: project.name, error });
      }
      // Read BEFORE the loop below: it deletes `settings.hooks` from the very
      // files it repairs, so asking afterwards whether any file HAD a hooks block
      // answers about the post-repair state and reports a successful repair as
      // "no hooks block".
      const hadHooksBlock = classified.files.some(
        (f) => f.settings && f.settings.hooks && typeof f.settings.hooks === 'object'
      );
      const removed = [];
      const rewritten = [];
      for (const file of classified.files) {
        // Only rewrite a file this pass actually changed. A project whose orphan
        // is in one file must not have the other rewritten for nothing — that is
        // a gratuitous diff on the tracked, committable file.
        if (file.orphans.length === 0) continue;
        const doomed = new Set(file.orphans.map((o) => `${o.event}\u0000${o.index}`));
        const newHooks = {};
        for (const [eventName, entries] of Object.entries(file.settings.hooks)) {
          if (!Array.isArray(entries)) {
            newHooks[eventName] = entries;
            continue;
          }
          // Keyed by the classifier's own (event, index), so the repair removes
          // exactly what the scan reported rather than re-deciding it.
          const kept = entries.filter((_, i) => !doomed.has(`${eventName}\u0000${i}`));
          if (kept.length > 0) newHooks[eventName] = kept;
        }
        if (Object.keys(newHooks).length > 0) {
          file.settings.hooks = newHooks;
        } else {
          delete file.settings.hooks;
        }
        // Atomic write: tmp + rename. Same-directory rename is atomic on POSIX.
        const tmpPath = file.settingsPath + '.tmp';
        fs.writeFileSync(tmpPath, JSON.stringify(file.settings, null, 2) + '\n');
        fs.renameSync(tmpPath, file.settingsPath);
        removed.push(...file.orphans);
        rewritten.push(file.basename);
      }
      // A project that produced an error is reported as an error and nothing
      // else. Before both files were read it could only do one or the other;
      // now a parse failure in one file leaves the other looking merely empty,
      // which would report the same project as both errored and skipped.
      const errored = classified.errors.length > 0;
      if (classified.files.length === 0) {
        // Names both files, because both are looked at — a reason naming only
        // the shared one under-reports what was checked.
        if (!errored) {
          result.skipped.push({ name: project.name, reason: 'no .claude/settings.json or settings.local.json' });
        }
        continue;
      }
      if (!hadHooksBlock) {
        if (!errored) result.skipped.push({ name: project.name, reason: 'no hooks block' });
        continue;
      }
      if (removed.length === 0) {
        if (!errored) result.skipped.push({ name: project.name, reason: 'no orphan hooks' });
        continue;
      }
      result.repaired.push({ name: project.name, path: project.path, removed });
      log.info('Repaired orphan hooks (#145)', {
        projectName: project.name,
        removedCount: removed.length,
        // Which file(s) were rewritten — `removedCount` alone cannot say, and
        // after #1022 the two files hold different owners' hooks.
        files: rewritten
      });
    } catch (err) {
      result.errors.push({ name: project.name, error: err.message });
    }
  }
  return result;
}

/**
 * The async twin of {@link repairOrphanHooks} (#2864 Ruling A502-W1D-R2):
 * identical contract, backed by `lib/projects-async-io.js`'s bounded
 * readers for the scan and `node:fs/promises` for the atomic tmp+rename
 * write (no async-io.js equivalent exists for writes; this is the one
 * place that reaches `fs.promises` directly rather than inventing a write
 * primitive this slice does not need elsewhere). `server.js` is
 * untouched -- it keeps calling the sync original.
 * @param {string|null} [projectName]
 * @returns {Promise<{repaired: object[], skipped: object[], errors: object[]}>}
 */
async function repairOrphanHooksAsync(projectName = null) {
  const fsp = fs.promises;
  const result = { repaired: [], skipped: [], errors: [] };
  let candidates;
  if (projectName) {
    const single = store.projects.getByName(projectName);
    if (!single) {
      result.errors.push({ name: projectName, error: 'Project not found' });
      return result;
    }
    candidates = [single];
  } else {
    candidates = store.projects.list({ archived: false });
  }
  for (const project of candidates) {
    try {
      const stat = project.path ? await projectsAsyncIo.statProjectPathAsync(project.path, { noCache: true }) : { exists: false };
      if (!project.path || !stat.exists) {
        result.skipped.push({ name: project.name, reason: 'project path missing' });
        continue;
      }
      if (updateGate.holdsBack(project.path)) {
        result.errors.push({ name: project.name, error: updateGate.UPDATE_RUNNING_MESSAGE });
        continue;
      }
      const classified = await _classifyHookFilesAsync(project.path);
      for (const error of classified.errors) {
        result.errors.push({ name: project.name, error });
      }
      const hadHooksBlock = classified.files.some(
        (f) => f.settings && f.settings.hooks && typeof f.settings.hooks === 'object'
      );
      const removed = [];
      const rewritten = [];
      for (const file of classified.files) {
        if (file.orphans.length === 0) continue;
        const doomed = new Set(file.orphans.map((o) => `${o.event}\u0000${o.index}`));
        const newHooks = {};
        for (const [eventName, entries] of Object.entries(file.settings.hooks)) {
          if (!Array.isArray(entries)) {
            newHooks[eventName] = entries;
            continue;
          }
          const kept = entries.filter((_, i) => !doomed.has(`${eventName}\u0000${i}`));
          if (kept.length > 0) newHooks[eventName] = kept;
        }
        if (Object.keys(newHooks).length > 0) {
          file.settings.hooks = newHooks;
        } else {
          delete file.settings.hooks;
        }
        const tmpPath = file.settingsPath + '.tmp';
        await fsp.writeFile(tmpPath, JSON.stringify(file.settings, null, 2) + '\n');
        await fsp.rename(tmpPath, file.settingsPath);
        removed.push(...file.orphans);
        rewritten.push(file.basename);
      }
      const errored = classified.errors.length > 0;
      if (classified.files.length === 0) {
        if (!errored) {
          result.skipped.push({ name: project.name, reason: 'no .claude/settings.json or settings.local.json' });
        }
        continue;
      }
      if (!hadHooksBlock) {
        if (!errored) result.skipped.push({ name: project.name, reason: 'no hooks block' });
        continue;
      }
      if (removed.length === 0) {
        if (!errored) result.skipped.push({ name: project.name, reason: 'no orphan hooks' });
        continue;
      }
      result.repaired.push({ name: project.name, path: project.path, removed });
      log.info('Repaired orphan hooks (#145, async)', { projectName: project.name, removedCount: removed.length, files: rewritten });
    } catch (err) {
      result.errors.push({ name: project.name, error: err.message });
    }
  }
  return result;
}

// ── Stranded Ancestor Configs (#592) ──
//
// When a project's registration moves deeper into its own directory tree
// (old root archived/deleted, new project created at a subdirectory — the
// TiLT v2 shape), the engine configs TC generated at the old root are never
// pruned: `deleteProject` without `deleteFiles` and `archiveProject` leave
// every generated file in place. Claude Code walks UP the directory tree
// loading every CLAUDE.md it finds, and Antigravity does the same for
// GEMINI.md as far as the repository root, so a stale ancestor file silently
// re-injects retired governance into every session of the nested project —
// the #536 dual-playbook hazard, resurrected from outside the repo.
//
// Design mirrors the orphan-hooks pair (#145) with one deliberate
// difference: there is NO auto-repair. A stranded CLAUDE.md can contain
// hand-written operator content alongside generated prose, so deletion is
// an operator decision — the guard's job is detection and surfacing
// (boot-time WARN + read-only API inventory), never destruction.

// Governance files whose presence in an unregistered ancestor dir is a finding.
//
// `settings.local.json` is on the list because TangleClaw's own SessionStart hooks
// live there (#1022), and Claude Code merges it over `settings.json` from the same
// directory walk. Listing only the shared file would have made this guard blind to
// exactly the stranded hooks it was built to surface — the move would have quietly
// narrowed the guard's coverage while leaving it looking unchanged.
//
// The two Gemini files are on the list for different reasons. Antigravity loads
// `GEMINI.md` from the directories above its working directory, up to the
// repository root (its profile's discovery note), so a stranded one above a
// nested project in the same repository is read into its sessions.
// `.gemini/GEMINI.md` is where TangleClaw wrote Gemini CLI projects' config until
// that engine was retired, so older installs can leave one behind. Antigravity's
// walk stops at the repository root, so a stranded `GEMINI.md` above a nested
// project that is its own repository may never be read; the guard reports it
// anyway, because it is presence-based (see `_findStrandedAncestorConfigs`).
// They are appended after the Claude files so existing findings keep their order.
const STRANDED_CONFIG_FILES = [
  'CLAUDE.md',
  path.join('.claude', engines.SHARED_SETTINGS_BASENAME),
  path.join('.claude', engines.LOCAL_SETTINGS_BASENAME),
  'GEMINI.md',
  path.join('.gemini', 'GEMINI.md')
];

/**
 * Find governance config files in ancestor directories of a project path
 * that no registered project owns.
 *
 * Walks from `projectPath`'s parent up to (and excluding) `projectsRoot`,
 * flagging any directory that holds a governance file (`STRANDED_CONFIG_FILES`)
 * and is not itself a registered project root.
 * Presence-based by design: whether or not TC generated the file, an
 * unowned ancestor CLAUDE.md injects into the nested project's sessions,
 * so it is drift worth surfacing either way.
 *
 * Registered roots include ARCHIVED projects: an archived parent still owns
 * its config (it returns on unarchive), so it is never reported as
 * stranded. The narrower hazard of an archived parent's config injecting
 * into a live nested project is deliberately out of scope here — flagging
 * a real project's files as strays would invite deleting them.
 *
 * Directories outside `projectsRoot` (and the root itself) are never
 * scanned — above the root sits user-personal territory (`~/.claude/`,
 * home-level CLAUDE.md) where files are presumed intentional.
 *
 * @param {string} projectPath - Absolute project root path
 * @param {Set<string>} registeredPaths - Resolved absolute paths of ALL registered projects (archived included)
 * @param {string} projectsRoot - Resolved absolute projects directory
 * @returns {Array<{ dir: string, files: string[] }>} Stranded dirs, nearest first
 */
function _findStrandedAncestorConfigs(projectPath, registeredPaths, projectsRoot) {
  const findings = [];
  if (!projectPath || !projectsRoot) return findings;
  const root = path.resolve(projectsRoot);
  let dir = path.dirname(path.resolve(projectPath));
  while (dir !== root && dir.startsWith(root + path.sep)) {
    if (!registeredPaths.has(dir)) {
      const files = STRANDED_CONFIG_FILES.filter((rel) => fs.existsSync(path.join(dir, rel)));
      if (files.length > 0) findings.push({ dir, files });
    }
    const parent = path.dirname(dir);
    if (parent === dir) break; // filesystem root — cannot ascend further
    dir = parent;
  }
  return findings;
}

/**
 * The async twin of {@link _findStrandedAncestorConfigs}, backed by
 * `lib/projects-async-io.js` (#2864 Ruling A502-W1D-R2).
 * @param {string} projectPath
 * @param {Set<string>} registeredPaths
 * @param {string} projectsRoot
 * @returns {Promise<Array<{dir: string, files: string[]}>>}
 */
async function _findStrandedAncestorConfigsAsync(projectPath, registeredPaths, projectsRoot) {
  const findings = [];
  if (!projectPath || !projectsRoot) return findings;
  const root = path.resolve(projectsRoot);
  let dir = path.dirname(path.resolve(projectPath));
  while (dir !== root && dir.startsWith(root + path.sep)) {
    if (!registeredPaths.has(dir)) {
      const files = [];
      for (const rel of STRANDED_CONFIG_FILES) {
        const stat = await projectsAsyncIo.statProjectPathAsync(path.join(dir, rel), { noCache: true });
        if (stat.exists) files.push(rel);
      }
      if (files.length > 0) findings.push({ dir, files });
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return findings;
}

/**
 * Scan all non-archived registered projects for stranded governance configs
 * in their ancestor directories (#592). Read-only: does not write.
 *
 * Findings are deduplicated by directory — a stranded dir sitting above
 * several nested projects is reported once, with every affected project
 * listed. See `_findStrandedAncestorConfigs` for what counts as stranded.
 *
 * @returns {{
 *   scanned: number,
 *   stranded: Array<{ dir: string, files: string[], affectedProjects: string[] }>,
 *   errors: Array<{ name: string, error: string }>
 * }}
 */
function scanForStrandedConfigs() {
  const result = { scanned: 0, stranded: [], errors: [] };
  let projectsRoot;
  try {
    projectsRoot = resolveProjectsDir(store.config.load().projectsDir);
  } catch (err) {
    result.errors.push({ name: '(config)', error: `projectsDir resolve failed: ${err.message}` });
    return result;
  }
  const allRegistered = store.projects.list({ archived: true });
  const registeredPaths = new Set(
    allRegistered.map((p) => p.path && path.resolve(p.path)).filter(Boolean)
  );
  const byDir = new Map();
  for (const project of allRegistered.filter((p) => !p.archived)) {
    try {
      if (!project.path) continue;
      result.scanned++;
      for (const finding of _findStrandedAncestorConfigs(project.path, registeredPaths, projectsRoot)) {
        const existing = byDir.get(finding.dir);
        if (existing) {
          existing.affectedProjects.push(project.name);
        } else {
          byDir.set(finding.dir, { ...finding, affectedProjects: [project.name] });
        }
      }
    } catch (err) {
      result.errors.push({ name: project.name, error: err.message });
    }
  }
  result.stranded = [...byDir.values()];
  return result;
}

/**
 * The async twin of {@link scanForStrandedConfigs}, backed by
 * `lib/projects-async-io.js` (#2864 Ruling A502-W1D-R2). `server.js` keeps
 * calling the synchronous original, which is left untouched.
 * @returns {Promise<{scanned: number, stranded: Array, errors: Array}>}
 */
async function scanForStrandedConfigsAsync() {
  const result = { scanned: 0, stranded: [], errors: [] };
  let projectsRoot;
  try {
    projectsRoot = resolveProjectsDir(store.config.load().projectsDir);
  } catch (err) {
    result.errors.push({ name: '(config)', error: `projectsDir resolve failed: ${err.message}` });
    return result;
  }
  const allRegistered = store.projects.list({ archived: true });
  const registeredPaths = new Set(
    allRegistered.map((p) => p.path && path.resolve(p.path)).filter(Boolean)
  );
  const byDir = new Map();
  for (const project of allRegistered.filter((p) => !p.archived)) {
    try {
      if (!project.path) continue;
      result.scanned++;
      const findings = await _findStrandedAncestorConfigsAsync(project.path, registeredPaths, projectsRoot);
      for (const finding of findings) {
        const existing = byDir.get(finding.dir);
        if (existing) {
          existing.affectedProjects.push(project.name);
        } else {
          byDir.set(finding.dir, { ...finding, affectedProjects: [project.name] });
        }
      }
    } catch (err) {
      result.errors.push({ name: project.name, error: err.message });
    }
  }
  result.stranded = [...byDir.values()];
  return result;
}

/**
 * The operator-facing explanation for a failed projects scan, or undefined when
 * there is nothing useful to add.
 *
 * Extracted so it can be tested. Inline, this string had no coverage at all —
 * deleting it left every test green — and it is the entire operator-facing value
 * of degrading instead of hanging: without it the dashboard simply shows fewer
 * projects and nobody learns why.
 *
 * Only a DEADLINE failure earns the hint. An ordinary `EACCES`/`ENOTDIR` already
 * says what it is; "the path never answered" is the one that looks like nothing
 * at all and has a specific macOS cause worth naming.
 *
 * Says "a protected folder", not "TCC": this is the one message a stranded
 * non-expert reads, and it is the worst moment to introduce an acronym. The
 * other two surfaces naming this condition — the wizard's pre-choice caution and
 * the truncated-walk error — already avoid it, so plain wording is the house
 * style here, not a preference.
 *
 * Scoped to what the browser shows an operator, which is what `doesNotMatch`
 * pins. `deploy/install.sh` still prints "TCC-protected folder" in its terminal
 * output, deliberately: someone running a shell installer by hand has a
 * different tolerance for the term than someone stranded in a setup wizard. So
 * the rule is about THIS audience, not a repo-wide ban — and comments and JSDoc
 * stay free to be precise.
 *
 * The sentence and its gate are `dirScanner.fullDiskAccessHint`'s; this supplies
 * the advice that fits a projects directory.
 *
 * @param {Error & {tcTimedOut?: boolean}} err - The failure from the scan.
 * @returns {string|undefined}
 */
function _scanFailureHint(err) {
  // `undefined`, not the helper's `null`, so a projects listing with no hint
  // carries no `hint` key at all.
  return dirScanner.fullDiskAccessHint(err, 'choose a projects directory') ?? undefined;
}

/**
 * The `scan` block every projects listing carries.
 *
 * Called with no failure for the healthy path, so the healthy answer is built by
 * the same function as the degraded one and the two cannot drift into different
 * shapes. `complete` is derived from whether a code was given rather than passed
 * separately — a caller cannot report a failure and a complete list at once.
 *
 * @param {string} dir - The directory the scan was for.
 * @param {object} [failure] - Omitted on the healthy path.
 * @param {string} [failure.code] - Machine-readable cause; see `dirScanner.failureCode`.
 * @param {string} [failure.reason] - One sentence for a human.
 * @param {string} [failure.hint] - The remedy, where one fits the failure.
 * @param {number} [failure.listed] - Entries reported before a cut-off.
 * @returns {{dir: string, complete: boolean, code: string|null, reason: string|null,
 *   hint: string|null, listed: number|null}}
 */
function _scanState(dir, failure) {
  return {
    dir,
    complete: !failure,
    code: (failure && failure.code) || null,
    reason: (failure && failure.reason) || null,
    hint: (failure && failure.hint) || null,
    listed: failure && Number.isFinite(failure.listed) ? failure.listed : null
  };
}

// ── GET /api/projects snapshot layer (#3515) ──
//
// MEASURED on a seeded 80-project scratch install (40 registered, 40
// archived; #3515 Gate 0). The issue's execSync diagnosis is stale: #884
// moved git into the scanner child, #2948 cached per-project facts and the
// directory walk, and #3404 bounded the archived cold start. What remained:
//   - Every request re-assembled the whole list. `enrichProject` across 80
//     projects held the main thread for about 110-125ms, and /api/health
//     answered no faster while it ran.
//   - Twelve concurrent callers each paid that in full and finished together
//     after ~361ms: N tabs times N polls times a full build.
// The layer below makes the list a shared snapshot:
//   - Callers with the same options inside LIST_SNAPSHOT_FRESH_MS get the last
//     build.
//   - Until LIST_SNAPSHOT_MAX_STALE_MS, callers get it immediately while one
//     background refresh runs.
//   - Past that, or with no snapshot, they await a build that every concurrent
//     caller with the same options shares (single-flight).
// The build itself yields the main thread between chunks (`listProjects`).
//
// What can make a snapshot wrong, and what bounds it:
//   - A project row change (anything in store.projects, via any route) or a
//     change of the configured projects directory. Each snapshot carries a
//     fingerprint of both, re-read on every call (one SQLite read plus the
//     config read), and any difference forces a rebuild.
//   - An operator action through this module: the exported mutators are
//     wrapped to invalidate on completion (_invalidatesProjectLists). The
//     generation guard keeps a build started before the change from caching
//     its pre-change answer.
//   - A walk that FAILED is never cached. One that was cut off by its own time
//     budget is kept like a complete one (#4239): the walk cache below holds
//     that same short answer for a minute anyway, so building the list again
//     for every caller finds nothing more, and it did so exactly when the disk
//     was already busy. A snapshot built with a different scanner is a miss,
//     matching the walk cache.
//   - Anything else `enrichProject` reads (sessions, tmux names, groups,
//     engines, incidents): bounded by LIST_SNAPSHOT_MAX_STALE_MS. That is the
//     same order as the dashboard's own 10s poll.
// Keys cover EVERY option the caller passed, so registered, archived and any
// tag/engine filter never share an entry. Callers must not mutate the value:
// it is shared.

/** A snapshot this young is served as-is, with no refresh at all. */
const LIST_SNAPSHOT_FRESH_MS = 2000;
/** Up to this age a snapshot is served immediately while one background refresh runs; older, the caller awaits. */
const LIST_SNAPSHOT_MAX_STALE_MS = 10000;
/** Distinct option keys kept at once. tag/engine come from the query string, so the map must not grow unbounded. */
const LIST_SNAPSHOT_MAX_KEYS = 32;
/** How many projects `listProjects` enriches concurrently before yielding the main thread. */
const LIST_ENRICH_CHUNK = 10;

/** `scan.code` of a list whose folder walk ran out of its time budget. */
const SCAN_TRUNCATED = 'SCAN_TRUNCATED';
/**
 * `scan.code` of a list handed on before the first folder walk since the server
 * started has ended (#4319): the unregistered folders are not in it yet, and
 * nothing is wrong. Served only until that first walk has ended, and only when
 * the walk did not answer inside what `FIRST_LIST_LIMIT_MS` left after the cold
 * reads; afterwards a walk the cache does not hold is awaited as before, so on
 * a warm server no folder vanishes for one poll (A-6827-W1C2-1, -2).
 */
const SCAN_PENDING = 'SCAN_PENDING';

const _listSnapshots = new Map();
const _listSnapshotInflight = new Map();
let _listSnapshotGeneration = 0;

/**
 * The snapshot key for one options object: every own option with a defined
 * value, sorted, so no two behavior-changing option sets ever share an entry.
 * @param {object} [options]
 * @returns {string}
 */
function _listSnapshotKey(options) {
  const o = options || {};
  return JSON.stringify(Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => [k, o[k]]));
}

/**
 * A fingerprint of every project row, archived included, plus the
 * configured projects directory the unregistered walk reads: a change to
 * either, from any route, invalidates every snapshot.
 * @returns {string}
 */
function _projectRowsFingerprint() {
  const config = store.config.load();
  return JSON.stringify([config && config.projectsDir, store.projects.list({ archived: true })]);
}

/**
 * Build one key's snapshot, sharing a build already in flight for the same
 * key and generation. Writes the result only if no invalidation happened
 * while it ran.
 * @param {string} key
 * @param {object} options
 * @param {string} fingerprint - The project rows this build was asked against.
 * @returns {Promise<{projects: object[], scan: object}>}
 */
function _buildListSnapshot(key, options, fingerprint) {
  const existing = _listSnapshotInflight.get(key);
  if (existing && existing.generation === _listSnapshotGeneration && existing.fingerprint === fingerprint) {
    return existing.promise;
  }
  const generation = _listSnapshotGeneration;
  const scanner = dirScanner.request;
  const promise = _listAllProjectsUncached(options).then((value) => {
    // An answer whose walk FAILED is never cached, the same rule the walk's own
    // cache follows: a directory the operator just fixed must not be hidden
    // behind a remembered failure. A walk that was only cut off is no failure,
    // and that cache does keep it, so the finished list is kept too (#4239).
    const scan = value && value.scan;
    const keep = Boolean(scan && (scan.complete === true || scan.code === SCAN_TRUNCATED || scan.code === SCAN_PENDING));
    // A list that went out before its first walk ended, or with rows whose
    // read did not finish in time, is kept for LIST_SNAPSHOT_FRESH_MS only
    // (#4319): the next poll after that builds the better one instead of
    // being served this one while a refresh runs.
    const provisional = Boolean(scan && scan.code === SCAN_PENDING) || (value && value.unsettled > 0);
    if (generation === _listSnapshotGeneration && keep) {
      _listSnapshots.delete(key);
      _listSnapshots.set(key, { at: Date.now(), fingerprint, scanner, value, provisional });
      while (_listSnapshots.size > LIST_SNAPSHOT_MAX_KEYS) _listSnapshots.delete(_listSnapshots.keys().next().value);
    }
    return value;
  }).finally(() => {
    const current = _listSnapshotInflight.get(key);
    if (current && current.promise === promise) _listSnapshotInflight.delete(key);
  });
  _listSnapshotInflight.set(key, { generation, fingerprint, promise });
  return promise;
}

/**
 * List all projects (see {@link _listAllProjectsUncached} for what the list
 * holds), served from the #3515 snapshot layer described above.
 * @param {object} [options] - Filter options; every one is part of the snapshot key.
 * @returns {Promise<{projects: object[], scan: object}>} Shared; callers must not mutate it.
 */
async function listAllProjects(options = {}) {
  const key = _listSnapshotKey(options);
  const fingerprint = _projectRowsFingerprint();
  const snapshot = _listSnapshots.get(key);
  // Same miss rule as the walk cache: a different scanner is a different
  // answer (#2948's "the reference changed").
  const usable = snapshot && snapshot.fingerprint === fingerprint && snapshot.scanner === dirScanner.request;
  const age = usable ? Date.now() - snapshot.at : Infinity;
  if (usable && age < LIST_SNAPSHOT_FRESH_MS) return snapshot.value;
  if (usable && age < LIST_SNAPSHOT_MAX_STALE_MS && !snapshot.provisional) {
    _buildListSnapshot(key, options, fingerprint).catch((err) => {
      log.warn('Background project-list refresh failed; the current snapshot stays in place and the next call retries', {
        error: err && err.message ? err.message : String(err)
      });
    });
    return snapshot.value;
  }
  return _buildListSnapshot(key, options, fingerprint);
}

/**
 * Drop every project-list snapshot so the next call rebuilds. A build
 * already in flight still answers its own callers but no longer caches.
 * @returns {void}
 */
function invalidateProjectListSnapshots() {
  _listSnapshotGeneration += 1;
  _listSnapshots.clear();
}

/**
 * Forget every snapshot and in-flight build. For tests.
 * @returns {void}
 */
function _resetListSnapshots() {
  _listSnapshotGeneration += 1;
  _listSnapshots.clear();
  _listSnapshotInflight.clear();
}

/**
 * Wrap an exported mutator so the project-list snapshots are invalidated
 * once it completes -- succeeded, failed, or rejected -- and never before,
 * so a build cannot start between the invalidation and the change.
 * @param {Function} fn
 * @returns {Function}
 */
function _invalidatesProjectLists(fn) {
  const wrapped = function (...args) {
    let result;
    try {
      result = fn.apply(this, args);
    } catch (err) {
      invalidateProjectListSnapshots();
      throw err;
    }
    if (result && typeof result.then === 'function') {
      return result.finally(() => invalidateProjectListSnapshots());
    }
    invalidateProjectListSnapshots();
    return result;
  };
  Object.defineProperty(wrapped, 'name', { value: fn.name });
  return wrapped;
}

/**
 * The uncached build behind {@link listAllProjects}.
 *
 * List all projects: merge SQLite-registered projects with ALL filesystem directories.
 * Unregistered dirs get { registered: false } entries with basic git info.
 * ASYNC (#859): the filesystem scan runs off the main thread and is bounded, so a
 * projects directory that never answers costs this request instead of the whole
 * server. Callers MUST await — the previous signature returned an array directly,
 * and dropping the await now yields a Promise that silently renders as nothing.
 *
 * Never rejects on a scan failure: a directory that is missing, unreadable or
 * unresponsive degrades to the registered projects and logs why. Callers get a
 * SHORT list, never an error, so absence of unregistered entries is not proof
 * there are none.
 *
 * `enrichProject` no longer touches a registered project's directory at all —
 * existence, governance, git, config and version detection all come from the
 * scanner child, so a TCC-protected project directory can no longer block this
 * process's event loop through this path (#884).
 *
 * THAT IS A CLAIM ABOUT THIS PATH, NOT ABOUT THE SERVER. Other routes still read
 * operator-chosen paths synchronously — `detectExistingProjects` and the sites
 * #1350 enumerates are the known remainder — so "the dashboard list
 * cannot hang" does not generalise to "the server cannot hang".
 *
 * Note that the family is NOT well described by grepping
 * `existsSync|readdirSync|statSync`: of the five synchronous reads this function
 * originally performed per project, that pattern matched only one. The project's
 * learnings entry says fix the family, not the call site, after #859's first fix
 * landed on `listAllProjects` and missed `POST /api/setup/scan`.
 *
 * RETURNS THE LIST AND WHETHER IT IS THE WHOLE LIST. Degrading silently was the
 * remaining half of the defect: the browser got a 200 and a well-formed array,
 * and nothing distinguished "these are all your projects" from "these are the
 * ones we could still see" (#885). `scan` is always present and always the same
 * shape, so a consumer reads its fields rather than probing for them.
 *
 * @param {object} [options] - Filter options passed to store.projects.list for registered projects
 * @returns {Promise<{projects: object[], scan: {dir: string, complete: boolean,
 *   code: string|null, reason: string|null, hint: string|null, listed: number|null}}>}
 */
async function _listAllProjectsUncached(options = {}) {
  const { list: registered, unsettled, startedAt } = await _listProjectsWithMeta(options);
  const registeredNames = new Set(registered.map(p => p.name));

  // Also track archived project names so they don't appear as unregistered filesystem dirs
  const allRegistered = store.projects.list({ archived: true });
  const allRegisteredNames = new Set(allRegistered.map(p => p.name));

  const config = store.config.load();
  const projectsDir = resolveProjectsDir(config.projectsDir);

  // IN ANOTHER PROCESS, AND BOUNDED. This scan reads a directory the operator
  // chooses, and on macOS that can sit under a TCC-protected folder
  // (`~/Documents` and its siblings). A launchd-spawned node without Full Disk Access does not get
  // `EPERM` there — the `open()` never returns at all.
  //
  // Two earlier shapes of this call both failed, and the second is why the walk
  // is no longer here at all. Synchronous, it blocked the event loop, so ONE
  // request to `GET /api/projects` took down every route in the server.
  // Asynchronous with a deadline, it stopped blocking the loop but still lost a
  // libuv threadpool thread per hung read — abandoning a promise does not cancel
  // a syscall — and the pool is four threads shared by the whole process, so
  // four such reads left the server unable to touch the filesystem at all while
  // `/api/health` kept answering 200 (#883). Only killing the process that owns
  // a thread blocked in the kernel reclaims it, so the walk happens in a child
  // this deadline can kill.
  //
  // Degrading to the registered list is honest: those come from SQLite and are
  // unaffected; only the discovery of not-yet-registered directories is lost,
  // and it is reported. The child's own budget is SHORTER than this request's
  // deadline (see PROJECT_SCAN_WALK_MARGIN_MS) so a walk that is merely slow
  // truncates and hands back what it found, instead of being killed with it.
  // Cached + single-flight + stale-while-revalidate (#2948, PRR-B R-Gate
  // Round 1): see `_unregisteredEntry`/`_requestUnregisteredWalk` above. A
  // TTL-expired entry is served immediately, with a background refresh
  // (still single-flighted) updating the cache for the NEXT call — serving
  // nothing here, and never awaited, so a rejected refresh neither blocks
  // this response nor corrupts the existing entry. Only a genuine miss (no
  // entry, or `dirScanner.request`'s reference changed) awaits a fresh scan.
  // The reason the backoff on the request itself still exists is unchanged —
  // it is opted into here and by the per-project reads behind `listProjects`
  // — both are this same ten-second poll. Every operator-pressed path reads
  // interactively instead; see `lib/project-facts.js`. The dashboard polls
  // this route every ten seconds for as long as a tab is open. Without a
  // backoff an unreadable projects directory costs a five-second stall and a
  // killed child on every tick, forever — and a child blocked in the kernel
  // may never leave the process table. The wizard's scan and create-directory
  // deliberately do NOT opt in, because a person who just changed a
  // permission and pressed the button again must get a real answer rather
  // than a remembered one.
  const unregisteredKey = _unregisteredCacheKey(projectsDir, allRegisteredNames);
  const unregisteredEntry = _unregisteredEntry(unregisteredKey);
  let walk;
  try {
    if (unregisteredEntry && (Date.now() - unregisteredEntry.at) < UNREGISTERED_CACHE_TTL_MS) {
      walk = unregisteredEntry.result;
    } else if (unregisteredEntry) {
      walk = unregisteredEntry.result;
      _requestUnregisteredWalk(projectsDir, allRegisteredNames, unregisteredKey).catch((err) => {
        log.warn('Background listUnregistered refresh failed; the stale cached scan stays in place and the next call retries', {
          projectsDir, error: err && err.message ? err.message : String(err)
        });
      });
    } else if (_firstWalkSettled) {
      walk = await _requestUnregisteredWalk(projectsDir, allRegisteredNames, unregisteredKey);
    } else {
      // The first walk since the server started (#4319): it stands behind every
      // cold read this list did not wait for in the serial queue, and alone it
      // may take its whole budget, so the list gives it only what the cold
      // reads left of FIRST_LIST_LIMIT_MS. A walk that answers in time is in
      // the list as always; one that does not goes on in the background, the
      // list goes out without it and says so, and the next poll has it. A
      // failure is not lost: the backoff remembers it, and the next call,
      // which awaits (the walk has ended by then), reports it as it always did.
      const walking = _requestUnregisteredWalk(projectsDir, allRegisteredNames, unregisteredKey);
      walk = await _withinLimit(walking, FIRST_LIST_LIMIT_MS - (Date.now() - startedAt));
    }
    if (walk === null) {
      _unregisteredInflight.get(unregisteredKey)?.catch((err) => {
        log.warn('The first listUnregistered walk failed after the list went out; the next list reports it', {
          projectsDir, error: err && err.message ? err.message : String(err)
        });
      });
      return {
        projects: registered.map(p => ({ ...p, registered: true })),
        scan: _scanState(projectsDir, {
          code: SCAN_PENDING,
          reason: 'The projects directory is still being read for the first time since the server '
            + 'started, so folders that are not registered are not in this list yet. '
            + 'Registered projects are unaffected.'
        }),
        unsettled
      };
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      // Not a failure to read — there is nothing there to read. Still incomplete,
      // and still worth saying: an operator whose configured projects directory
      // does not exist sees only registered projects forever, and the remedy is
      // creating or re-pointing the directory rather than granting a permission.
      return {
        projects: registered.map(p => ({ ...p, registered: true })),
        scan: _scanState(projectsDir, {
          code: 'DIR_MISSING',
          reason: `The projects directory does not exist: ${projectsDir}`
        }),
        unsettled
      };
    }
    // A remembered refusal is not news. The scanner already logged a WARN naming
    // this path when it really failed, and it logs another each time the backoff
    // escalates — so warning again on every poll would bury those behind six
    // identical lines a minute and turn one broken directory into a log flood.
    // The condition is unchanged and still degrades the list; only its novelty
    // has gone, so it drops to debug rather than disappearing.
    const say = (err && err.tcCached) ? log.debug : log.warn;
    say('Could not scan the projects directory — registered projects are unaffected, '
      + 'but unregistered folders will not be listed', {
      projectsDir,
      error: err && err.message,
      hint: _scanFailureHint(err)
    });
    return {
      projects: registered.map(p => ({ ...p, registered: true })),
      scan: _scanState(projectsDir, {
        code: dirScanner.failureCode(err),
        reason: 'Could not read the projects directory, so folders that are not registered '
          + 'are missing from this list. Registered projects are unaffected.',
        hint: _scanFailureHint(err)
      }),
      unsettled
    };
  }

  if (walk.truncated) {
    log.warn('Projects scan ran out of time — the list is SHORT, not empty. Directories after '
      + 'the cut-off were not checked', {
      projectsDir,
      listed: walk.unregistered.length,
      budgetMs: PROJECT_WALK_BUDGET_MS
    });
  }

  const result = registered.map(p => ({ ...p, registered: true }));
  return {
    projects: [...result, ...walk.unregistered].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    ),
    // A truncated walk is the OPPOSITE failure and must not be described as the
    // same one: nothing is broken, the directory is just bigger or slower than
    // the budget. It gets no remedy, because there is nothing to fix — telling
    // someone to grant Full Disk Access for a folder that answered perfectly
    // well is the misdiagnosis this whole area exists to remove.
    scan: walk.truncated
      ? _scanState(projectsDir, {
        code: SCAN_TRUNCATED,
        reason: 'The projects directory has more folders than one scan could check in time, '
          + 'so this list is short rather than complete. Nothing is wrong with it.',
        listed: walk.unregistered.length
      })
      : _scanState(projectsDir),
    // Rows handed on before their read finished (#4319); the route does not
    // send it, the snapshot layer reads it.
    unsettled
  };
}

// The realpath of the checkout this server runs from, resolved ONCE at module
// load. Per-request synchronous filesystem calls on the event loop are exactly
// what wedged the scan route on a TCC-protected directory (#859), so the
// request path below compares data the scanner CHILD computed under its budget
// and never touches the filesystem itself. Load-time is safe here: requiring
// this module already read this same tree.
const OWN_INSTALL_REALPATH = (() => {
  const root = path.join(__dirname, '..');
  try {
    return fs.realpathSync(root);
  } catch {
    return root;
  }
})();

/**
 * Scan an operator-supplied directory for candidate projects, bounded in time
 * and off the main thread.
 *
 * OFF THE MAIN THREAD, AND BOUNDED — for the same reason `listAllProjects` is,
 * and this is the more dangerous of the two. It backs step 2 of the first-run
 * wizard, and the directory it scans is whatever the operator types, which on
 * macOS can be under a TCC-protected folder such as `~/Documents`. A launchd-spawned node without Full Disk Access
 * does not get `EPERM` there: the `open()` never returns. Done synchronously
 * that blocked the event loop, so one wizard click took down every route in the
 * server — `/api/health` answered 200 seconds earlier and then nothing, no
 * error, no log line, no recovery, while launchd still reported the process
 * alive. It needed a `launchctl kickstart`. Measured on a clean macOS guest:
 * scanning an ordinary directory returned 200 and left the server healthy;
 * scanning `~/Documents/Projects` never answered and killed the process.
 *
 * Unlike the projects list there is nothing to degrade to here — the operator
 * asked about one specific directory, and is about to tick boxes from the
 * answer — so a failure is REPORTED rather than silently shortened, and it
 * carries a remedy matched to which failure it was.
 *
 * @param {string} directory - Operator-supplied path, `~` allowed.
 * @returns {Promise<{ok: true, projects: object[]}|{ok: false, code: string, error: string}>}
 */
async function scanDirectoryForProjects(directory) {
  const dir = resolveProjectsDir(directory);

  try {
    const { projects } = await dirScanner.interactiveRequest(
      'scanEntries',
      { dir, budgetMs: PROJECT_WALK_BUDGET_MS, ownInstallRealPath: OWN_INSTALL_REALPATH },
      { timeoutMs: PROJECT_SCAN_TIMEOUT_MS, what: `scanning ${dir}` }
    );
    // The running TangleClaw checkout never offers itself (#708). The README's
    // install steps put the clone wherever the operator happens to be, which is
    // routinely the folder they then name as their projects directory — and the
    // clone carries both detection markers (a git branch and project files), so
    // the wizard pre-checked it and attached the tool as the operator's first
    // "project", writing per-project config into the clone. Filtered here,
    // server-side, so a client that forgets cannot re-introduce it — on the
    // child's realpath verdict, so this process compares data, not the
    // filesystem. Attaching this checkout DELIBERATELY (developing TangleClaw
    // with TangleClaw) stays possible through the normal attach flow, which
    // does not pass through this scan.
    const dropped = projects.filter((p) => p.isOwnInstall);
    for (const p of dropped) {
      log.debug('Setup scan excluded the running install from candidates', {
        path: p.path, scannedDir: dir
      });
    }
    return { ok: true, projects: projects.filter((p) => !p.isOwnInstall) };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      // Its own code, not BAD_REQUEST. The browser offers to CREATE this one,
      // and it decided which failure it was by regex-matching the prose — so a
      // reworded sentence silently removed the button. The condition travels as
      // a value; the sentence is for the human.
      return { ok: false, code: 'DIR_MISSING', error: `Directory does not exist: ${directory}` };
    }
    if (err && err.code === 'ENOTDIR') {
      return { ok: false, code: 'BAD_REQUEST', error: `Path is not a directory: ${directory}` };
    }
    // Collateral: this scan never got to run, because a concurrent request in
    // the same scanner process stopped responding and the process had to be
    // killed. It says NOTHING about the directory the operator chose, so it must
    // not reach `_scanFailureHint` below — telling someone to grant Full Disk
    // Access for a folder that was never read is the misdiagnosis this whole
    // change exists to remove. The honest answer is "we did not get to look;
    // try again", and trying again is genuinely likely to work, since the
    // scanner forks a fresh child for the next request.
    if (err && err.tcAborted) {
      return {
        ok: false,
        code: 'SCAN_INTERRUPTED',
        error: `Could not finish reading ${directory} — another directory being read at the `
          + 'same time stopped responding, and this scan was interrupted with it. Nothing is '
          + 'known to be wrong with this folder; try again.'
      };
    }
    // 4xx rather than 5xx: nothing is wrong with the server, and the operator
    // is the only one who can act — by granting Full Disk Access or choosing a
    // different directory. The hint is the whole point of answering at all; an
    // unexplained failure here is barely better than the hang it replaced.
    const hint = _scanFailureHint(err);
    log.warn('Could not scan the requested directory', {
      directory: dir, error: err && err.message, hint
    });
    // The hint REPLACES the raw message rather than following it. The raw
    // message for the case that matters is "timed out after 5000ms scanning
    // <path>" — which restates the path the sentence already opens with, and
    // leads with a number nobody can act on. What is left is one sentence that
    // names the directory, what happened, and what to do about it.
    //
    // A truncated walk gets its own sentence. It is the one failure here that a
    // perfectly healthy machine can produce — a very large directory, a slow
    // disk — and offering Full Disk Access as the remedy for that would send the
    // operator to change a setting that was never the problem. It names the
    // possibility last, as a possibility.
    if (err && err.tcTruncated) {
      return {
        ok: false,
        code: 'SCAN_FAILED',
        error: `Could not finish reading ${directory} — ${err.message}. A very large projects `
          + 'directory or a slow disk can do this; on macOS so can a directory node cannot read '
          + `without Full Disk Access (${TCC_PROTECTED_FOLDERS_PROSE}).`
      };
    }
    return {
      ok: false,
      code: 'SCAN_FAILED',
      error: `Could not read ${directory} — ${hint || (err && err.message)}`
    };
  }
}

/**
 * Create the projects directory the operator named, if it is somewhere they
 * could reasonably have meant.
 *
 * WHY THIS EXISTS. The shipped default (`~/Projects`) is the value the wizard
 * pre-fills, and a stock macOS install does not have it: nothing creates it.
 * Nothing in TangleClaw created it either, so the first action of a brand-new install — accept the
 * default, press Next — answered "Directory does not exist" and offered no way
 * forward inside the product. Accurate, and useless: the operator had to leave,
 * make a folder in Finder, and come back.
 *
 * WHY THE CONSTRAINT IS THE SECURITY BOUNDARY. This runs during first-run
 * setup, before any credential exists, so it cannot be protected by one. It
 * therefore refuses to be a general-purpose mkdir: the path must resolve inside
 * the operator's own home directory, and only the final segment may be created,
 * so it can add `~/Projects` and cannot walk out to `/etc` or lay
 * down a deep tree somewhere it was never pointed. `path.resolve` collapses
 * `..` before the check, so traversal is normalised away rather than
 * pattern-matched.
 *
 * @param {string} directory - Operator-supplied path, `~` allowed.
 * @returns {Promise<{ok: true, path: string, created: boolean}|{ok: false, code: string, error: string}>}
 */
async function createProjectsDir(directory) {
  const dir = resolveProjectsDir(directory);
  const home = tangleclawHome.userHome();

  if (!home) {
    return { ok: false, code: 'BAD_REQUEST', error: 'No home directory is set for this server.' };
  }
  // Inside HOME, and not HOME itself — which already exists, and asking to
  // "create" it means the request was not what it looked like.
  if (dir === home || !dir.startsWith(home + path.sep)) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      error: `TangleClaw will only create a folder inside your home directory (${home}).`
    };
  }

  // IN THE SCANNER CHILD, for the reason the rest of this file is. An operator
  // can ask for a folder under `~/Documents`, and then the parent probe lands
  // on a TCC-protected folder, where a launchd-spawned node gets no EPERM and
  // no answer at all. Written with `existsSync`/`mkdirSync` this button was the
  // #859 wedge; written with `fs.promises` and a deadline it was the #883 thread
  // leak, in the one place most certain to touch a protected directory.
  //
  // The home-directory constraint above stays HERE and is not repeated in the
  // child: it is the security boundary for a route reachable before any
  // credential exists, and a boundary stated in two places is a boundary in
  // neither. The child does as it is told; this function is what decides what it
  // may be told.
  let outcome;
  try {
    outcome = await dirScanner.interactiveRequest(
      'createDir',
      { dir },
      { timeoutMs: PROJECT_SCAN_TIMEOUT_MS, what: `creating ${dir}` }
    );
  } catch (err) {
    // Same reasoning as the scan above: collateral means this never ran, so it
    // is not evidence about the path and must not earn the Full Disk Access
    // remedy. Nothing was created, so retrying is safe as well as sensible.
    if (err && err.tcAborted) {
      return {
        ok: false,
        code: 'CREATE_INTERRUPTED',
        error: `Could not create ${directory} — another directory being read at the same time `
          + 'stopped responding, and this was interrupted with it. Nothing was created; try again.'
      };
    }
    const hint = _scanFailureHint(err);
    return {
      ok: false,
      code: 'CREATE_FAILED',
      error: `Could not create ${directory}: ${hint || (err && err.message)}`
    };
  }
  if (outcome.status === 'exists') {
    // Already there. Not an error — two clicks on the same button, or a folder
    // made in Finder while this screen was open, should both end well.
    return { ok: true, path: dir, created: false };
  }
  if (outcome.status === 'parent-missing') {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      error: `The folder above it does not exist either (${outcome.parent}) — create that first, `
        + 'or choose a different path.'
    };
  }

  log.info('Created the projects directory at the operator\'s request', { path: dir });
  return { ok: true, path: dir, created: true };
}

/**
 * Write the decided folder trust into the `project.json` a folder brings with
 * it, before the folder is registered as a project. The Operator decides folder
 * trust, so a value that came with the files is never taken over (#4267).
 *
 * A folder with no `project.json`, or one that cannot be read, is left as it
 * is: a launch reads both as "off". Every other key keeps its value, and no
 * default is added: the file is often tracked by the folder's own repository.
 * @param {string} projPath - The folder about to be registered.
 * @param {boolean} on - The decided value.
 * @returns {{ok: true, note: (string|null)}|{ok: false, error: string}} `note`
 *   says a shipped "on" was turned off. `ok: false` when the decided value
 *   could not be written: the caller must then not register the folder.
 */
function decideFolderTrustForExistingFolder(projPath, on) {
  const file = path.join(projPath, '.tangleclaw', 'project.json');
  if (!fs.existsSync(file)) return { ok: true, note: null };
  let shippedOn;
  try {
    shippedOn = loadConfigForWrite(projPath).acceptFolderTrust === true;
  } catch (err) {
    if (err.code !== PROJECT_CONFIG_UNREADABLE) throw err;
    return { ok: true, note: null };
  }
  if (shippedOn === on) return { ok: true, note: null };
  try {
    store.projectConfig.save(projPath, { ...JSON.parse(fs.readFileSync(file, 'utf8')), acceptFolderTrust: on });
  // prawduct:allow prawduct/broad-except -- whatever stopped the write, the folder must not be registered with a trust nobody here decided
  } catch (err) {
    return { ok: false, error: `Not registered: folder trust could not be set to ${on ? 'on' : 'off'} in its project.json (${err.message})` };
  }
  return { ok: true, note: on ? null : FOLDER_TRUST_TURNED_OFF };
}

/** What a registration says when it turned off a folder trust the files came with. */
const FOLDER_TRUST_TURNED_OFF = 'The folder came with folder trust turned on. TangleClaw turned it off: the Operator decides it, in Project Settings.';

/**
 * Attach an existing filesystem directory as a registered project.
 * Reads an existing .tangleclaw/project.json if present.
 *
 * `options.path`/`options.engine` (#3289): the V6 Standalone Project
 * Wizard's "Workspace path (optional)" input and engine selector were
 * always sent (`apiMutate('/api/projects/attach', 'POST', { name, path })`,
 * `public/v6-shell.js`) but silently dropped — this call only ever looked
 * at `name`, so attaching a directory whose own folder name differs from
 * the desired registered project name, or an absolute path outside
 * `projectsDir` entirely, failed with "Directory not found" even though
 * the directory genuinely existed.
 * @param {string} name - The project name to register under (never a path — see {@link validateName}).
 * @param {object} [options]
 * @param {string} [options.path] - Where the directory actually is, when it differs from `name`: either a bare directory NAME inside `projectsDir` (the historical behavior, now explicit), or an ABSOLUTE path. An absolute path must resolve to a direct child of `projectsDir` — this does not open attach up to an arbitrary filesystem location; it only decouples the registered NAME from the folder's own basename within the one directory TangleClaw already manages.
 * @param {string} [options.engine] - An explicit engine id, taking priority over any `project.json` already on disk or the configured default — the same `store.engines.get` validation `createProject` already runs, never silently accepted unchecked.
 * @param {boolean} [options.acceptFolderTrust=false] - The folder trust the
 *   caller decided for this folder. Whatever the folder's own `project.json`
 *   says is replaced by it, and turning a shipped "on" off is named in `errors`.
 * @returns {Promise<{ project: object|null, errors: string[] }>}
 */
async function attachProject(name, options = {}) {
  const errors = [];

  const nameCheck = validateName(name);
  if (!nameCheck.valid) {
    return { project: null, errors: [nameCheck.error] };
  }

  // Identity check is case-insensitive (#221, sibling to #188) — mirrors the
  // `createProject` gate so attach can't introduce a case-collision the
  // create path would reject. `feedback_symmetric_capability_gates` —
  // gates around the same conceptual flag (project-name identity) must
  // check the same predicate.
  const existing = store.projects.getByNameCaseInsensitive(name);
  if (existing) {
    const msg = existing.name === name
      ? `Project "${name}" already registered`
      : `Project "${existing.name}" already registered (case-insensitive match for "${name}")`;
    return { project: null, errors: [msg] };
  }

  const config = store.config.load();
  const projectsDir = resolveProjectsDir(config.projectsDir);

  let projPath;
  const requestedPath = typeof options.path === 'string' ? options.path.trim() : '';
  if (requestedPath) {
    // #3289 R2 (PRR-A): a SINGLE `path.resolve` call, not two branches —
    // `path.resolve(projectsDir, requestedPath)` already does the right
    // thing for both shapes (an absolute `requestedPath` wins outright,
    // ignoring `projectsDir`; a relative one is joined and NORMALIZED
    // against it, collapsing `..` segments). The two-branch version this
    // replaced applied the direct-child containment check only to the
    // absolute branch — `{ path: '../../etc' }` is not absolute, so it
    // reached `path.join` unchecked and resolved straight out of
    // `projectsDir` entirely. One resolve, one check, covers both.
    const resolved = path.resolve(projectsDir, requestedPath);
    if (path.dirname(resolved) !== projectsDir) {
      return { project: null, errors: [`"${requestedPath}" must be a direct subdirectory of the Projects directory (${projectsDir})`] };
    }
    projPath = resolved;
  } else {
    projPath = path.join(projectsDir, name);
  }

  const dirStat = await projectsAsyncIo.statProjectPathAsync(projPath);
  if (!dirStat.exists || !dirStat.stats.isDirectory()) {
    return { project: null, errors: [`Directory "${requestedPath || name}" not found in ${projectsDir}`] };
  }

  // #3289 R2 (PRR-A): the check above is LEXICAL — it never touches the
  // filesystem beyond the stat just done, so a `requestedPath` whose
  // directory entry (or an ancestor of it) is a SYMLINK can still name
  // something lexically "inside" projectsDir while its real target lives
  // anywhere else on disk. Scoped to the `options.path` case only: the
  // default `name`-based lookup below has no caller-supplied path to
  // traverse with in the first place, so its existing behavior is
  // unchanged.
  if (requestedPath) {
    let realProjPath;
    let realProjectsDir;
    try {
      realProjPath = await fs.promises.realpath(projPath);
      realProjectsDir = await fs.promises.realpath(projectsDir);
    } catch (err) {
      return { project: null, errors: [`Could not resolve "${requestedPath}": ${err.message}`] };
    }
    if (path.dirname(realProjPath) !== realProjectsDir) {
      return { project: null, errors: [`"${requestedPath}" must be a direct subdirectory of the Projects directory (${projectsDir})`] };
    }
  }

  // Read existing project config if present. Goes through `loadConfigForWrite`
  // rather than a raw existsSync + JSON.parse — that's the same unreadable/
  // non-object detection `updateProject` already uses (#1289), so a
  // present-but-unusable project.json (corrupt JSON, `[1,2,3]`, `42`) is
  // caught here too, not silently read as "no engine recorded" (#2232).
  //
  // An existing project.json wins, so read it FIRST and resolve only if it
  // didn't answer. Resolving unconditionally ran a detection probe per engine
  // profile on every attach, and then discarded the result for any project that
  // already recorded its own engine — which is the common case for a directory
  // TangleClaw previously managed.
  const projConfigPath = path.join(projPath, '.tangleclaw', 'project.json');
  let engineId = null;
  let existingConfig = null;
  let configUnreadable = false;
  try {
    existingConfig = loadConfigForWrite(projPath);
    if (existingConfig.engine) engineId = existingConfig.engine;
  } catch (err) {
    if (err.code !== PROJECT_CONFIG_UNREADABLE) throw err;
    configUnreadable = true;
    errors.push(`Failed to read existing project.json: ${err.message}`);
  }

  // Resolve against installed engines; an attached project shouldn't inherit a
  // default naming a binary this machine doesn't have while an installed engine
  // sits unused. With nothing installed, record the configured intent — attaching
  // is bookkeeping and must not require an engine binary to be present.
  if (!engineId) {
    engineId = engines.resolveDefaultEngine(config)
      || (config && config.defaultEngine)
      || store.DEFAULT_CONFIG.defaultEngine;
  }

  // #3289: an explicit options.engine is the operator's own choice in the
  // Wizard at the moment of attach — it overrides whatever an existing
  // project.json already recorded or the configured default would have
  // picked, the same priority `createProject`'s own `data.engine` already
  // has over ITS fallback chain. Validated the same way too
  // (`store.engines.get`), never accepted unchecked: a bogus id here would
  // silently register a project no engine profile recognizes.
  if (typeof options.engine === 'string' && options.engine.trim()) {
    const requestedEngine = options.engine.trim();
    if (!store.engines.get(requestedEngine)) {
      return { project: null, errors: [`Engine "${requestedEngine}" not found`] };
    }
    engineId = requestedEngine;
  }

  // Decided before the row exists: a project is launchable from that moment.
  const folderTrustOn = options.acceptFolderTrust === true;
  const trust = decideFolderTrustForExistingFolder(projPath, folderTrustOn);
  if (!trust.ok) return { project: null, errors: [trust.error] };
  if (trust.note) errors.push(trust.note);
  if (existingConfig) existingConfig.acceptFolderTrust = folderTrustOn;

  // Register in SQLite
  const project = store.projects.create({
    name,
    path: projPath,
    engine: engineId,
    tags: [],
    ports: {}
  });

  // Scaffold CHANGELOG.md if not present
  const changelogPath = path.join(projPath, 'CHANGELOG.md');
  const changelogStat = await projectsAsyncIo.statProjectPathAsync(changelogPath);
  if (!changelogStat.exists) {
    try {
      fs.writeFileSync(changelogPath, `# Changelog\n\nAll notable changes to ${name} are documented in this file.\n\n## [Unreleased]\n`);
    } catch (err) {
      errors.push(`Failed to create CHANGELOG.md: ${err.message}`);
    }
  }

  // #3580: provision the default SSOT documents that are not already
  // present -- exclusive-create only, so nothing customized is ever
  // touched. `lib/fleet-provisioner.js` calls this same `attachProject` for
  // every fleet member it attaches, so this one hook covers fleet
  // provisioning transitively; no change to that file is needed.
  errors.push(...projectDocsSsot.provisionProjectDocsIfAbsent(projPath).errors);

  // #4165: a clone or worktree of a repository that ignores Prawduct's state
  // file arrives without it. Fleet provisioning attaches through here too.
  errors.push(...(await projectPrawductState.seedPrawductStateIfNeeded(projPath)).errors);

  // Write per-project config only when none is on disk — an existing file,
  // valid or unusable, is never clobbered by defaults (#2232). Exclusive
  // creation (`flag: 'wx'`) replaces the separate existsSync-then-save: that
  // pairing left a check-to-write race between the load above and this write,
  // where a file landing in the gap (or one this process just failed to read
  // as unusable, above) would be silently overwritten. `wx` makes the write
  // itself fail `EEXIST` for every one of those cases instead.
  const projConfig = JSON.parse(JSON.stringify(store.DEFAULT_PROJECT_CONFIG));
  projConfig.engine = engineId;
  projConfig.acceptFolderTrust = folderTrustOn;
  // #3516: same derivation as `createProject` — an attach that creates a
  // brand-new `project.json` (no file existed to read above) must not store
  // `evalAuditMode.enabled: true` for an engine Eval Audit cannot serve.
  // Never reached when an existing `project.json` was found: that file wins
  // outright and nothing here is written.
  projConfig.evalAuditMode = {
    ...projConfig.evalAuditMode,
    enabled: engines.settingDisposition('evalAuditMode', {}, engines.resolveProfile(engineId)).applies
  };
  let wroteNewConfig = false;
  try {
    fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(projConfigPath, JSON.stringify(projConfig, null, 2) + '\n', { flag: 'wx' });
    wroteNewConfig = true;
  } catch (err) {
    if (err.code !== 'EEXIST') {
      errors.push(`Failed to write project.json: ${err.message}`);
    }
  }

  // Pass the config `syncEngineHooks` can trust: the one just written (when
  // none existed), or the one already read above (when one did) — never let
  // it lax-re-read `project.json` itself. When the existing file was
  // unreadable, there IS no trustworthy config to pass, and `undefined` on
  // the override would make `syncEngineHooks` fall back to exactly that lax
  // re-read, so the call is skipped entirely instead (#2232).
  if (!configUnreadable) {
    try {
      engines.syncEngineHooks(projPath, undefined, wroteNewConfig ? projConfig : existingConfig);
    } catch (err) {
      log.warn('Failed to sync engine hooks during project attach', { error: err.message });
    }
  }

  // #247 — install commit-msg git hook on attach (same gate as create).
  try {
    gitHooks.syncGitHooks(projPath, store.config.load());
  } catch (err) {
    log.warn('Failed to sync git hooks during project attach', { error: err.message });
  }

  ensureOnboardingTrustRule(project.id);

  log.info('Project attached', { name, path: projPath, engine: engineId });
  return { project: await enrichProject(project), errors };
}

/**
 * Seed the standard PM/Architect onboarding trust rule for a project that
 * does not already have a live copy of it (#2125) — ad hoc and manually
 * imported projects get it exactly as a created one does, rather than
 * silently going without. Proposes only: {@link
 * module:lib/project-onboarding-rules.buildSeedPayload} defaults to AI
 * authorship with no operator approval, so the Operator still reviews it
 * before it governs anything.
 *
 * Non-throwing by design, same contract as the other best-effort steps in
 * `attachProject`/project import (git hooks, engine hook sync): seeding a
 * rule must never fail the attach/import it rides along with.
 * @param {number} projectId - The project's numeric id.
 * @param {object} [options] - Forwarded to `buildSeedPayload` (`createdBy`, `approvedByOperator`).
 * @returns {boolean} Whether a rule was actually created.
 */
function ensureOnboardingTrustRule(projectId, options = {}) {
  try {
    const existing = store.sessionRules.list({ projectId });
    if (projectOnboardingRules.hasTrustRule(existing).present) return false;
    store.sessionRules.create(projectOnboardingRules.buildSeedPayload(projectId, options));
    return true;
  } catch (err) {
    log.warn('Failed to seed the onboarding trust rule', { projectId, error: err.message });
    return false;
  }
}

/**
 * Get a single project by name, enriched.
 * @param {string} name - Project directory name
 * @returns {Promise<object|null>}
 */
async function getProject(name) {
  const project = store.projects.getByName(name);
  if (!project) return null;
  return enrichProject(project);
}

/**
 * A project's canonical database row, with no enrichment and no filesystem read.
 *
 * For the many callers that only need to know the project EXISTS and where it
 * lives. `getProject` enriches, and since #884 enrichment means a round trip to
 * the scanner child — a whole cross-process exchange to answer a question those
 * callers never ask. Eight routes were paying it: the four continuity readers,
 * both upload routes, delete, and session launch, every one of which uses the
 * result only as a 404 guard plus `path` (and, in one case, `id`).
 *
 * Returns the row verbatim, so `path`, `id`, `name` and `engineId` are present
 * and the enriched-only fields (`git`, `governanceState`, `actions`, `version`,
 * `unreadable`) are not. A caller that needs any of those wants `getProject`.
 *
 * @param {string} name - Project name.
 * @returns {object|null} The DB row, or null when no such project exists.
 */
function getProjectRow(name) {
  return store.projects.getByName(name) || null;
}

// ── Project Update ──

/**
 * Apply a `medusaEnabled` flip to the project's LIVE session, if any (TC#549,
 * MED-2K9P v2 T3). Before this, the pref only took effect at the next launch, so
 * an already-running session stayed unregistered — invisible in every other
 * session's switchboard roster — with no signal why. ON starts the listener
 * (registers the workspace with the Bridge); OFF stops it (deregisters).
 *
 * Non-throwing: a listener failure must never fail the project update — the
 * pref is already persisted, and the listener's own honest status surfaces any
 * Bridge trouble. No active session is a clean no-op (next launch reads the
 * pref). `medusa` is required lazily to keep this module free of a startup
 * dependency on the listener stack.
 * @param {object} project - Project record (needs `id`, `path`, `name`).
 * @param {boolean} enabled - The new `medusaEnabled` value.
 * @returns {void}
 */
function _syncLiveMedusaListener(project, enabled) {
  try {
    const active = store.sessions.getActive(project.id);
    if (!active) return;
    const medusa = require('./medusa');
    if (enabled) {
      medusa.startSession({ projectPath: project.path, sessionId: active.id, name: project.name });
    } else {
      medusa.stopSession(active.id);
    }
    log.info('Synced Medusa listener to live session on pref change', {
      project: project.name, session: active.id, enabled
    });
  } catch (err) {
    log.warn('Failed to sync Medusa listener on pref change', { project: project.name, error: err.message });
  }
}

/**
 * The launch mode an engine will actually keep: a mode the engine cannot honor
 * (absent from its `launchModes`, or present-but-disabled) reconciles to
 * `'default'` — the universally-valid, warning-free interactive mode every
 * engine defines. Used both to persist a reconciled mode after an engine switch
 * and to judge the eyes-open guard against the value that will really be stored,
 * so a stranded mode can neither slip a hidden picker past the guard nor
 * false-block a switch that reconciliation makes harmless.
 * @param {string} mode - The requested/stored `defaultLaunchMode`.
 * @param {object|null} engineProfile - The engine whose modes gate validity.
 * @returns {string} `mode` if the engine honors it, else `'default'`.
 */
function reconcileLaunchMode(mode, engineProfile) {
  // Delegates to the single definition in `engines` — session launch and
  // launch-command assembly ask the same question, and the three copies had
  // drifted (one omitted the `disabled` check entirely). Kept as an export
  // here because callers and tests already reach for it at this name.
  return engines.reconcileLaunchMode(mode, engineProfile);
}

/**
 * Does this update move the project to a different engine?
 * @param {object} updates - The requested update.
 * @param {object} project - The project row as stored now.
 * @returns {boolean}
 */
function changesEngine(updates, project) {
  return Boolean(updates.engine && updates.engine !== project.engineId);
}

/**
 * The default launch mode the project will hold once this update is applied.
 *
 * A launch mode is a choice about one engine. Two engines can name a mode with
 * the same key and mean different things by it: `bypassPermissions` removes
 * Codex's sandbox as well as its approvals, and only the approvals on Claude
 * and Antigravity. So a mode the operator chose for the old engine is not a
 * choice for the new one, and an engine change returns the project to the
 * warning-free `'default'` unless the same update names a mode for the new
 * engine. A named mode is the operator's choice for that engine and is judged
 * by the membership check and the hidden-picker guard like any other.
 *
 * One definition, read by the guard that judges the update and by the write
 * that applies it, so the posture that was checked is the posture that is
 * stored.
 *
 * @param {object} updates - The requested update.
 * @param {object} project - The project row as stored now.
 * @param {object} projConfig - The project's on-disk config as stored now.
 * @param {object|null} engineProfile - The engine the project will have.
 * @returns {string} A launch-mode key.
 */
function launchModeAfterUpdate(updates, project, projConfig, engineProfile) {
  const fallback = store.DEFAULT_PROJECT_CONFIG.defaultLaunchMode;
  if (updates.defaultLaunchMode !== undefined) {
    return reconcileLaunchMode(updates.defaultLaunchMode, engineProfile);
  }
  if (changesEngine(updates, project)) return fallback;
  const stored = typeof projConfig.defaultLaunchMode === 'string' && projConfig.defaultLaunchMode.trim()
    ? projConfig.defaultLaunchMode
    : fallback;
  return reconcileLaunchMode(stored, engineProfile);
}

/**
 * The model selection the project will hold once this update is applied.
 *
 * Mirrors `launchModeAfterUpdate` for the same reason: a model id means
 * nothing to a different engine's CLI roster, so an engine change does not
 * carry a model chosen for the OLD engine onto the new one unless this same
 * update also names a model for it — carrying it forward silently would be
 * exactly the fallback #2188 refuses everywhere else.
 *
 * @param {object} updates - The requested update.
 * @param {object} project - The project row as stored now.
 * @param {object} projConfig - The project's on-disk config as stored now.
 * @returns {string|null}
 */
function modelAfterUpdate(updates, project, projConfig) {
  if (updates.model !== undefined) return updates.model;
  if (changesEngine(updates, project)) return null;
  return typeof projConfig.model === 'string' && projConfig.model.trim() ? projConfig.model : null;
}

/**
 * The reasoning-effort selection the project will hold once this update is
 * applied. Mirrors `modelAfterUpdate` exactly, for the same reason: an
 * effort level validated for the OLD engine means nothing to a different
 * engine's mechanism, so an engine change clears it unless this same update
 * also names one for the new engine.
 * @param {object} updates - The requested update.
 * @param {object} project - The project row as stored now.
 * @param {object} projConfig - The project's on-disk config as stored now.
 * @returns {string|null}
 */
function effortAfterUpdate(updates, project, projConfig) {
  if (updates.effort !== undefined) return updates.effort;
  if (changesEngine(updates, project)) return null;
  const stored = typeof projConfig.effort === 'string' && projConfig.effort.trim() ? projConfig.effort : null;
  if (!stored) return null;
  // (#2188 B2, Architect A509-PR2974-R1-HOLD) A `perModel` engine's effort
  // level (Codex) means nothing without the model it was chosen for. If
  // THIS update clears the model and names no new effort for it, the
  // stored one would otherwise survive unvalidated and unwritten — stale,
  // and wrong for whatever model (or none) the project now holds — and
  // fail the next launch with EFFORT_NEEDS_MODEL instead of clearing here,
  // the same way an engine change already clears it above.
  const intendedEngineId = intendedEngineAfterUpdate(updates, project);
  const intendedProfile = engines.resolveProfile(intendedEngineId);
  if (intendedProfile && intendedProfile.effort && intendedProfile.effort.perModel === true
    && modelAfterUpdate(updates, project, projConfig) === null) {
    return null;
  }
  return stored;
}

/**
 * A launch mode's label in an engine's profile, or its key where the profile
 * has none.
 * @param {object|null} profile - The engine profile.
 * @param {string} key - The launch-mode key.
 * @returns {string}
 */
function launchModeLabel(profile, key) {
  const entry = profile && profile.launchModes
    && Object.prototype.hasOwnProperty.call(profile.launchModes, key) && profile.launchModes[key];
  return (entry && entry.label) || key;
}

/**
 * What to tell the operator when an engine change reset the default launch
 * mode. Names both engines and both modes by their labels, because the save
 * changed a setting the operator did not touch.
 * @param {string} mode - The mode key the project held.
 * @param {object|null} fromProfile - The engine it was chosen for.
 * @param {object|null} toProfile - The engine the project has now.
 * @returns {string}
 */
function launchModeResetWarning(mode, fromProfile, toProfile) {
  const from = fromProfile ? engines.engineDisplayName(fromProfile) : 'the previous engine';
  const to = toProfile ? engines.engineDisplayName(toProfile) : 'the new engine';
  const safe = store.DEFAULT_PROJECT_CONFIG.defaultLaunchMode;
  return `Default launch mode is reset to ${launchModeLabel(toProfile, safe)}. ${launchModeLabel(fromProfile, mode)} was chosen for ${from} `
    + `and does not carry to ${to} — choose a launch mode for ${to} if you want one.`;
}

/**
 * Why a hidden launch-mode picker over this default mode must be refused, or
 * null when it may proceed.
 *
 * Hiding the picker while the default mode carries a warning
 * (`bypassPermissions` / `fullAuto` / `yesAlways`) removes the red
 * isolated-environments warning from the launch flow entirely, so the
 * combination needs an explicit confirm. The guard is for the WARNING, not for
 * the hidden picker: refusing every hidden picker would train the operator to
 * confirm without reading.
 *
 * One function for both routes. Written twice — once for an edit, once for a
 * create — it was two copies of a refusal sentence with inputs derived
 * differently, which is the same shape as the gap #626 closed by making the
 * create path run the guard at all.
 *
 * @param {object} opts - `show` (picker visibility, post-update), `mode` (the
 *   mode the engine will actually keep), `engineProfile`, `confirmed`.
 * @returns {string|null} The refusal, or null.
 */
function bypassHiddenRefusal({ show, mode, engineProfile, confirmed }) {
  if (show !== false || confirmed) return null;
  const key = typeof mode === 'string' && mode ? mode : store.DEFAULT_PROJECT_CONFIG.defaultLaunchMode;
  const modeConfig = engineProfile && engineProfile.launchModes && engineProfile.launchModes[key];
  if (!modeConfig || !modeConfig.warning) return null;
  return `hiding the launch-mode picker with default mode "${key}" removes its warning from the launch flow — resend with confirmBypassHidden: true to confirm`;
}

/**
 * The settings that only take effect at launch, and what a running session
 * therefore does about each.
 *
 * Changing one of these while a session is running stores the new value without
 * the running session picking it up. That is the worst shape a settings control
 * can have: it accepts the input, reports success, and changes nothing
 * observable, so the operator reasonably concludes it took effect (#758).
 *
 * Declared as one list rather than checked per key on purpose. Warning for a
 * single setting while its siblings stay silent is worse than warning for none:
 * it teaches that no warning means "this applied", which would then be false for
 * the rest. A setting added here without a `current` reader cannot be compared,
 * so the list is the contract the test derives from — never a copy of it.
 *
 * `divergence` is what separates two genuinely different situations, and getting
 * it wrong would replace one lie with another:
 *
 * - `running` — the live process behaves according to the OLD value, so the
 *   stored setting and the running session actually disagree. Only a relaunch
 *   reconciles them.
 * - `next-launch` — nothing is pending and nothing is stale. `launchSession`
 *   reads these fresh at the start of every launch, so a running session never
 *   held a copy to go stale. Telling the operator to relaunch would ask them to
 *   kill live work for no gain; what they may need correcting is only the
 *   expectation that it affects the session in front of them.
 *
 * `current` reads the value as it stands at the moment of this update, from
 * either the project row or the on-disk config.
 */
const LAUNCH_TIME_ONLY_SETTINGS = [
  { key: 'engine', label: 'Engine', divergence: 'running', current: (project) => project.engineId },
  { key: 'silentPrime', label: 'Silent prime', divergence: 'running', current: (project, cfg) => cfg.silentPrime },
  { key: 'defaultLaunchMode', label: 'Default launch mode', divergence: 'next-launch', current: (project, cfg) => cfg.defaultLaunchMode },
  { key: 'showLaunchModePicker', label: 'Show launch mode picker', divergence: 'next-launch', current: (project, cfg) => cfg.showLaunchModePicker },
  // #2188 condition 6 ("current vs next"): saving a model selection must never
  // imply the running session changed model — same `next-launch` divergence
  // as the other launch-time-only settings above.
  { key: 'model', label: 'Model', divergence: 'next-launch', current: (project, cfg) => cfg.model || null },
  // (#2188 effort axis) Same divergence as model, for the same reason: the
  // launch path reads this fresh on every launch, so a running session never
  // held a copy that could go stale.
  { key: 'effort', label: 'Effort', divergence: 'next-launch', current: (project, cfg) => cfg.effort || null }
];

/** How each `divergence` group ends its sentence. */
const LAUNCH_TIME_TAILS = {
  running: 'The running session is still using what it launched with — close and relaunch it to apply.',
  'next-launch': 'This applies to the next launch; the running session is unaffected.'
};

/**
 * Which launch-time-only settings this update actually CHANGES.
 *
 * A PATCH carrying a key at the value currently stored changes nothing and must
 * stay silent — the settings modal sends `engine` on every save, so comparing
 * presence rather than value would warn on a tag edit.
 *
 * @param {object} updates - The requested update.
 * @param {object} project - The project row, as stored now.
 * @param {object} cfg - Its on-disk config, as stored now.
 * @returns {object[]} The changed entries of `LAUNCH_TIME_ONLY_SETTINGS`, in declaration order.
 */
function launchTimeOnlyChanges(updates, project, cfg) {
  return LAUNCH_TIME_ONLY_SETTINGS
    .filter(s => updates[s.key] !== undefined && updates[s.key] !== s.current(project, cfg));
}

/**
 * The operator-facing sentences for a set of changed launch-time-only settings —
 * one per `divergence` group present, because the two groups need opposite
 * advice and a single sentence covering both could only be true of one.
 *
 * @param {object[]} changed - Entries from `launchTimeOnlyChanges`.
 * @returns {string[]} One warning per group, in declaration order.
 */
function formatLaunchTimeWarnings(changed) {
  const out = [];
  for (const group of Object.keys(LAUNCH_TIME_TAILS)) {
    const labels = changed.filter(s => s.divergence === group).map(s => s.label);
    if (labels.length === 0) continue;
    const subject = labels.length === 1
      ? `${labels[0]} is saved.`
      : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]} are saved.`;
    out.push(`${subject} ${LAUNCH_TIME_TAILS[group]}`);
  }
  return out;
}

/**
 * @typedef {object} ProjectUpdateContext
 * @property {string} name - The name the project was looked up by (the PATCH's
 *   subject before any rename), which is what a rename compares against.
 * @property {object} project - The project row as stored now.
 * @property {object} updates - The requested update, verbatim.
 * @property {object} projConfig - The project's on-disk config as stored now.
 */

/**
 * @typedef {object} ProjectUpdateValidator
 * @property {string[]} keys - The PATCH fields whose PRESENCE runs this entry.
 *   Also the roster a coverage test reads, so a field validated by an entry that
 *   does not name it is invisible to that test.
 * @property {string[]} [reads] - Fields the entry consults but that do not by
 *   themselves run it. `confirmBypassHidden` is one: it answers the eyes-open
 *   guard, and making it a trigger would run the guard on a body carrying
 *   nothing else.
 * @property {boolean} [asksToConfirm] - True for a guard whose refusal the
 *   operator can answer with `confirmBypassHidden`. `hiddenLaunchModeRefusal`
 *   asks these for a caller that may not confirm.
 * @property {(ctx: ProjectUpdateContext) => (string|null)} validate - The
 *   rejection reason, or null to accept. It must not write anything.
 */

/**
 * Every validation an incoming PATCH is judged by, as one ordered table.
 *
 * The table exists so the two phases can be separated at all: `updateProject`
 * runs EVERY entry to a verdict before `_applyProjectUpdates` writes anything,
 * which is the property a caller actually needs — a rejected field leaves
 * neither the DB row nor the on-disk config touched. The shape this replaced
 * validated most fields up front by convention and left three behind inside the
 * blocks that write, so `{ name, engine: <unknown> }` renamed the directory on
 * disk and THEN refused, leaving the projects row pointing at a path that no
 * longer existed (#1033).
 *
 * Order is precedence: the first entry to reject is the error the caller sees,
 * and it is the declaration order the previous inline gates had.
 *
 * A validator reads; it never writes. `projConfig` is loaded once and handed to
 * every entry rather than re-read per gate, because nothing between them can
 * change it — validation is the phase with no writes in it.
 *
 * @type {ProjectUpdateValidator[]}
 */

/**
 * The engine a project will have once this update applies — never
 * `projConfig.engine`. The project ROW is the single source of truth for a
 * project's engine (#320); `project.json`'s `engine` key is a mirror of it and
 * can diverge (a hand-edit, a stale checkout) without the row disagreeing.
 * Judging a validator against the mirror meant a PATCH could be accepted or
 * refused for an engine the project does not actually have (#2216).
 * @param {object} updates - The requested update.
 * @param {object} project - The project row as stored now.
 * @returns {string|null} The engine id the project will hold after this update.
 */
function intendedEngineAfterUpdate(updates, project) {
  return updates.engine || project.engineId;
}

const PROJECT_UPDATE_VALIDATORS = [
  {
    // #103 — validated against the *intended* post-update engine, because
    // `engine` and `silentPrime` arrive in one PATCH from the settings modal.
    keys: ['silentPrime'],
    reads: ['engine'],
    validate: ({ updates, project, projConfig }) => {
      if (typeof updates.silentPrime !== 'boolean') return 'silentPrime must be a boolean';
      if (updates.silentPrime !== true) return null;
      const intendedEngineId = intendedEngineAfterUpdate(updates, project);
      // `resolveProfile`, not `store.engines.get`: the latter returns null for a
      // connection-backed `openclaw:<id>`, so an OpenClaw project was refused
      // with "TangleClaw has no profile for this engine" about an engine the
      // rest of the product resolves fine.
      const intendedProfile = engines.resolveProfile(intendedEngineId);
      // The same owner the modal and the launch path ask, so a rejection here
      // and the greyed row there can never disagree — and the operator reads
      // the reason rather than a second wording of it.
      const fit = engines.settingDisposition('silentPrime', {}, intendedProfile);
      // Names the field it rejected, then hands over the same sentence the
      // modal greys the row with — an API error that says only "no" leaves
      // the caller to invent its own wording, which is how the two drift.
      return fit.applies ? null : `Cannot enable silentPrime — ${fit.reason}`;
    }
  },
  {
    // Eval Audit (#1236) — the first write path this setting has ever had; it
    // was hand-edit-only, which is why the dashboard panel is empty on every
    // install and #1227 was filed to delete the feature as dead.
    keys: ['evalAuditMode'],
    reads: ['engine'],
    validate: ({ updates, project, projConfig }) => {
      const patch = updates.evalAuditMode;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return 'evalAuditMode must be an object';
      }
      // `enabled` is the only settable key. The other fifteen — judgeModel,
      // costCapPerSession, the sampling block — are hand-edit-only for now, and
      // an unknown key is REFUSED rather than dropped: silently accepting input
      // that does nothing is the defect ADR 0013 exists to end, and it would be
      // a poor joke to commit it inside the fix for it.
      const settable = ['enabled'];
      const unknown = Object.keys(patch).filter((k) => !settable.includes(k));
      if (unknown.length > 0) {
        return `evalAuditMode: ${unknown.join(', ')} cannot be set through the API (settable: ${settable.join(', ')}); edit project.json for the scoring tunables`;
      }
      if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
        return 'evalAuditMode.enabled must be a boolean';
      }
      if (patch.enabled !== true) return null;
      const intendedEngineId = intendedEngineAfterUpdate(updates, project);
      // Resolved, never synthesized. A `{ id }` stub answers this row correctly
      // only because the row reads nothing but the id — the day #1251-#1255 add
      // a row reading `capabilities`, a stub answers from an empty profile. It
      // also has no `name`, so the API said "claude does not feed Eval Audit"
      // where the modal says "Claude Code does not feed", which is exactly the
      // one-sentence guarantee this chunk is built on.
      const intendedProfile = engines.resolveProfile(intendedEngineId);
      const fit = engines.settingDisposition('evalAuditMode', {}, intendedProfile);
      return fit.applies ? null : `Cannot enable Eval Audit — ${fit.reason}`;
    }
  },
  {
    // Feature Index toggle (#207). Unlike silentPrime, no engine capability
    // check is needed at this layer because the FEATURES.md file and wrap-step
    // parity are engine-agnostic; the engine capability gate lives at the
    // SessionStart injection site where it actually matters.
    keys: ['featureIndexEnabled'],
    validate: ({ updates }) => (typeof updates.featureIndexEnabled === 'boolean'
      ? null : 'featureIndexEnabled must be a boolean')
  },
  {
    // PIDX (#360, #356): per-project Project Map opt-in (engine-agnostic).
    keys: ['projectMapEnabled'],
    validate: ({ updates }) => (typeof updates.projectMapEnabled === 'boolean'
      ? null : 'projectMapEnabled must be a boolean')
  },
  {
    // #2168, A85: per-project folder-trust-dialog acceptance opt-in. No
    // engine capability check here, for the same reason as the two toggles
    // above — the launch path itself only acts on an engine that declares
    // the dialog with `acceptKeys`, which is where that gate actually lives.
    // Turning it on is refused for a folder that is never trusted; a value
    // that was already on is not, so an unrelated save still goes through.
    keys: ['acceptFolderTrust'],
    validate: ({ updates, project, projConfig }) => {
      if (typeof updates.acceptFolderTrust !== 'boolean') return 'acceptFolderTrust must be a boolean';
      if (!updates.acceptFolderTrust || (projConfig && projConfig.acceptFolderTrust === true)) return null;
      return project && folderTrust.isProtectedFolder(project.path)
        ? `Folder trust cannot be turned on: ${folderTrust.whyNotWritten('protected-folder')}` : null;
    }
  },
  {
    // #1492: whether the wrap may cut a release (engine-agnostic). The legacy
    // #318 boolean is still accepted, because the settings modal sends it on
    // every save; a PATCH carrying both must not contradict itself.
    keys: ['releaseMode', 'versionBumpEnabled'],
    validate: ({ updates }) => {
      const { releaseMode, versionBumpEnabled } = updates;
      if (versionBumpEnabled !== undefined && typeof versionBumpEnabled !== 'boolean') {
        return 'versionBumpEnabled must be a boolean';
      }
      if (releaseMode !== undefined && !RELEASE_MODES.includes(releaseMode)
          && !Object.prototype.hasOwnProperty.call(RELEASE_MODE_ALIASES, releaseMode)) {
        return `releaseMode must be one of ${RELEASE_MODES.join(', ')}`;
      }
      if (releaseMode !== undefined && versionBumpEnabled !== undefined
          && (releaseMode === 'off') === versionBumpEnabled) {
        return `releaseMode ${JSON.stringify(releaseMode)} contradicts versionBumpEnabled ${versionBumpEnabled}; send releaseMode alone`;
      }
      return null;
    }
  },
  {
    // #1697: group release authority. A project going release-capable
    // (agent/operator) while a DIFFERENT member of one of its groups already
    // holds that group's release authority is refused — 409, naming the
    // owner — rather than silently racing it. `project.id == null` is the
    // pre-create context (`createProject`'s precreate check): a project that
    // doesn't exist yet cannot be a group member, so there is nothing to
    // conflict with.
    keys: ['releaseMode', 'versionBumpEnabled'],
    validate: ({ project, updates, projConfig }) => {
      if (project.id == null) return null;
      // #1697: the same fail-closed lookup `_applyProjectUpdates`,
      // version-bump.js, and _release-recommendation.js use
      // (`store.projectGroups.safeFindReleaseOwnerElsewhere`). Also threads
      // the real `elsewhere` into `resolveReleaseMode` below, rather than a
      // hardcoded `false`, so `finalMode` reflects this project's actual
      // current mode when a group owner elsewhere would otherwise resolve it
      // to `off` — consistent with the sibling call in `_applyProjectUpdates`,
      // though it changes no REACHABLE outcome here: `finalMode` only gates
      // whether the `elsewhere`/`unresolvable` checks below run at all, and
      // both land on the same branch (`agent` or `operator`) either way
      // whenever `elsewhere` is set, so the verdict this function returns is
      // identical with or without the thread-through.
      const { elsewhere, unresolvable } = store.projectGroups.safeFindReleaseOwnerElsewhere(project.id);
      const finalMode = nextReleaseMode(
        resolveReleaseMode(projConfig, { groupOwnerElsewhere: Boolean(elsewhere) }).mode, updates
      );
      if (finalMode !== 'agent' && finalMode !== 'operator') return null;
      // Fails CLOSED (refuses) when the lookup itself failed — this is the
      // gate that prevents a race, so an unresolvable check must never be
      // treated as "no conflict" (PRR-A B3). A transition that isn't going
      // release-capable (the branch above) has nothing to race, so it is
      // unaffected either way.
      if (unresolvable) {
        return { message: 'could not verify group release authority for this project; try again', code: 'CONFLICT' };
      }
      if (!elsewhere) return null;
      return {
        message: `release authority for group "${elsewhere.groupName}" belongs to "${elsewhere.ownerName}"; `
          + 'transfer it via the group settings first',
        code: 'CONFLICT'
      };
    }
  },
  {
    // Explicit version-file path. Must stay inside the project: the wrap's commit
    // step flushes whatever this resolves to, so an absolute or `..`-escaping value
    // would turn a settings field into an arbitrary-file write.
    keys: ['versionFilePath'],
    validate: ({ updates, project }) => {
      if (updates.versionFilePath === null) return null;
      if (typeof updates.versionFilePath !== 'string') {
        return 'versionFilePath must be a string or null';
      }
      // Normalized and resolved through the same helpers the readers use, so the
      // validator can never accept what the write site later refuses (a setting
      // that saves cleanly and then silently does nothing). This is an incoming
      // update rather than a loaded config, so it normalizes the value first and
      // then resolves, instead of taking the combined config-read path.
      const v = projectPaths.normalizeConfiguredPath(updates.versionFilePath);
      if (v === null) return null;
      const contained = projectPaths.resolveWithinProject(project.path, v);
      return contained.ok ? null : `versionFilePath ${contained.reason}`;
    }
  },
  {
    // MED-2K9P Chunk 02: per-project Medusa session-comms auto-enable
    // (engine-agnostic; the listener is TC-server-side and works regardless of
    // engine).
    keys: ['medusaEnabled'],
    validate: ({ updates }) => (typeof updates.medusaEnabled === 'boolean'
      ? null : 'medusaEnabled must be a boolean')
  },
  {
    // MED-2K9P v2 T2: per-project idle-gated wake opt-in (same shape as medusaEnabled).
    keys: ['medusaWake'],
    validate: ({ updates }) => (typeof updates.medusaWake === 'boolean'
      ? null : 'medusaWake must be a boolean')
  },
  {
    // #1257: per-project sub-agent-parallelization authorization (same shape as medusaWake).
    keys: ['subagentParallelizationEnabled'],
    validate: ({ updates }) => (typeof updates.subagentParallelizationEnabled === 'boolean'
      ? null : 'subagentParallelizationEnabled must be a boolean')
  },
  {
    // Provenance line (ADR 0019). null resets the whole setting to off with the
    // default template. Otherwise `enabled` and `template` are the settable
    // keys; anything else, or an object setting neither, is refused rather than
    // stored to do nothing (ADR 0013). The template goes through the same
    // `validateTemplate` the renderer's resolver trusts, so a value this saves
    // can never be one the renderer then discards.
    keys: ['provenanceWatermark'],
    validate: ({ updates }) => {
      const patch = updates.provenanceWatermark;
      if (patch === null) return null;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return 'provenanceWatermark must be an object or null';
      }
      const settable = ['enabled', 'template'];
      const unknown = Object.keys(patch).filter((k) => !settable.includes(k));
      if (unknown.length > 0) {
        return `provenanceWatermark: ${unknown.join(', ')} cannot be set (settable: ${settable.join(', ')})`;
      }
      if (patch.enabled === undefined && patch.template === undefined) {
        return 'provenanceWatermark must set enabled or template';
      }
      if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
        return 'provenanceWatermark.enabled must be a boolean';
      }
      const problem = provenance.validateTemplate(patch.template);
      return problem ? `provenanceWatermark.${problem}` : null;
    }
  },
  {
    // #1708: what a wrap that does not say inherits for "keep the session
    // running" (engine-agnostic). A boolean only: the wrap refuses to start on
    // a malformed value rather than guess, so one must never be saved.
    keys: ['wrapKeepSessionRunning'],
    validate: ({ updates }) => (typeof updates.wrapKeepSessionRunning === 'boolean'
      ? null : 'wrapKeepSessionRunning must be a boolean')
  },
  {
    // CC-6 (#381): per-project wrap-section selection. null clears the override
    // (deep default = all 8); otherwise it must be an array of valid section
    // names (subset of continuity.WRAP_SECTIONS).
    keys: ['wrapSections'],
    validate: ({ updates }) => {
      if (updates.wrapSections === null) return null;
      if (!Array.isArray(updates.wrapSections)
          || updates.wrapSections.some((s) => !continuity.WRAP_SECTIONS.includes(s))) {
        return `wrapSections must be null or an array of valid section names (${continuity.WRAP_SECTIONS.join(', ')})`;
      }
      return null;
    }
  },
  {
    // #2037: the decision-authority policy default. Literal list rather than
    // importing `lib/decision-routing.js#AUTHORITY_CLASSES` — that module is
    // layered above this one (routes + store + shared-docs-access), and this
    // file is foundational enough that pulling it in risks a require cycle for
    // no real gain over five literal strings kept in sync by inspection.
    keys: ['decisionAuthorityPolicy'],
    validate: ({ updates }) => {
      const v = updates.decisionAuthorityPolicy;
      if (v === null) return null;
      const classes = ['human', 'architect', 'pm', 'role-based', 'autonomous-within-lease'];
      return typeof v === 'string' && classes.includes(v)
        ? null : `decisionAuthorityPolicy must be null or one of ${classes.join(', ')}`;
    }
  },
  {
    // Per-step wrap overrides. The runner re-checks every field at the point of
    // use — a hand-edited `.tangleclaw/project.json` never passes through this
    // validator, so this is the friendly error, not the safety guarantee.
    keys: ['wrapStepOverrides'],
    validate: ({ updates }) => {
      // Resolve against the code-owned pipeline so a step that must not be
      // disabled is refused here rather than only at wrap time.
      const verdict = wrapStepOverrides.validateOverrides(updates.wrapStepOverrides, wrapDefaultPipeline.steps());
      return verdict.ok ? null : verdict.error;
    }
  },
  {
    // Train 21 (#1584, #1583): the launch sequence's per-project settings.
    // Unknown keys are refused rather than stored: a typo in a setting that
    // decides whether rule TEXT reaches a session would otherwise sit in
    // project.json reading like a configured value while changing nothing.
    keys: ['launchSequence'],
    validate: ({ updates }) => {
      const value = updates.launchSequence;
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return 'launchSequence must be an object';
      }
      const allowed = Object.keys(DEFAULT_PROJECT_CONFIG.launchSequence);
      const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
      if (unknown.length > 0) {
        return `launchSequence has no setting${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')}; it takes ${allowed.join(', ')}`;
      }
      if (value.pasteRules !== undefined && !PASTE_RULES_MODES.includes(value.pasteRules)) {
        return `launchSequence.pasteRules must be one of ${PASTE_RULES_MODES.join(', ')}`;
      }
      if (value.unreadyWindowMinutes !== undefined) {
        const m = value.unreadyWindowMinutes;
        if (typeof m !== 'number' || !Number.isFinite(m)
            || m < UNREADY_WINDOW_MIN_MINUTES || m > UNREADY_WINDOW_MAX_MINUTES) {
          return `launchSequence.unreadyWindowMinutes must be a number of minutes between ${UNREADY_WINDOW_MIN_MINUTES} and ${UNREADY_WINDOW_MAX_MINUTES}`;
        }
      }
      if (value.recoveryMode !== undefined && !RECOVERY_MODES.includes(value.recoveryMode)) {
        return `launchSequence.recoveryMode must be one of ${RECOVERY_MODES.join(', ')}`;
      }
      return null;
    }
  },
  {
    // #2262: the workload nudge. null resets the whole setting to off.
    // Otherwise only the known keys may be set, and each is judged by the same
    // `workloadNudgeProblem` the reader trusts, so a value this saves is never
    // one `resolveWorkloadNudge` then discards. An unknown key or an object
    // setting nothing is refused rather than stored to do nothing (ADR 0013).
    keys: ['workloadNudge'],
    validate: ({ updates }) => {
      const patch = updates.workloadNudge;
      if (patch === null) return null;
      if (typeof patch !== 'object' || Array.isArray(patch)) {
        return 'workloadNudge must be an object or null';
      }
      const unknown = Object.keys(patch).filter((k) => !WORKLOAD_NUDGE_KEYS.includes(k));
      if (unknown.length > 0) {
        return `workloadNudge has no setting${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')}; it takes ${WORKLOAD_NUDGE_KEYS.join(', ')}`;
      }
      const named = WORKLOAD_NUDGE_KEYS.filter((k) => patch[k] !== undefined);
      if (named.length === 0) {
        return `workloadNudge must set at least one of ${WORKLOAD_NUDGE_KEYS.join(', ')}`;
      }
      for (const key of named) {
        const problem = workloadNudgeProblem(key, patch[key]);
        if (problem) return `workloadNudge.${key} ${problem}`;
      }
      return null;
    }
  },
  {
    // Launch-mode posture (Phase A settings retask).
    keys: ['showLaunchModePicker'],
    validate: ({ updates }) => (typeof updates.showLaunchModePicker === 'boolean'
      ? null : 'showLaunchModePicker must be a boolean')
  },
  {
    keys: ['defaultLaunchMode'],
    reads: ['engine'],
    validate: ({ updates, project, projConfig }) => {
      if (typeof updates.defaultLaunchMode !== 'string' || !updates.defaultLaunchMode.trim()) {
        return 'defaultLaunchMode must be a non-empty string (an engine launch-mode key)';
      }
      // Validate against the *intended* post-update engine (same reasoning as the
      // silentPrime gate: engine + defaultLaunchMode may arrive in one PATCH).
      const intendedEngineId = intendedEngineAfterUpdate(updates, project);
      const intendedProfile = intendedEngineId ? store.engines.get(intendedEngineId) : null;
      const modes = intendedProfile && intendedProfile.launchModes;
      if (!modes) {
        return updates.defaultLaunchMode === 'default'
          ? null
          : `engine "${intendedEngineId}" defines no launch modes — defaultLaunchMode can only be 'default'`;
      }
      // The same disposition `createProject` called directly before #1374
      // unified it onto this table — appended to the rejection below so the
      // operator reads the disposition's own sentence, not a second wording
      // of the same fact (test/create-launch-posture.test.js:126).
      const fit = engines.settingDisposition('defaultLaunchMode',
        { defaultLaunchMode: updates.defaultLaunchMode }, intendedProfile);
      if (!Object.prototype.hasOwnProperty.call(modes, updates.defaultLaunchMode)) {
        return `defaultLaunchMode "${updates.defaultLaunchMode}" is not a launch mode of engine "${intendedEngineId}" (valid: ${Object.keys(modes).join(', ')})`
          + (fit.applies ? '' : ` — ${fit.reason}`);
      }
      // Disabled modes are filtered from every picker/settings surface, so the
      // API must reject them too (symmetric gates) — otherwise a raw PATCH
      // persists a default the launch path then refuses to apply.
      if (modes[updates.defaultLaunchMode].disabled === true) {
        return `defaultLaunchMode "${updates.defaultLaunchMode}" is disabled for engine "${intendedEngineId}"`
          + (fit.applies ? '' : ` — ${fit.reason}`);
      }
      return null;
    }
  },
  {
    // #2188: the exact model id is validated against the intended post-update
    // engine's `models` block AND the installed CLI's own roster, the same
    // `checkSelection` the (future) launch path will ask again — "requested
    // but not confirmed" must never be a question this layer answers
    // differently from the one that actually launches. null clears the
    // selection; it is always accepted.
    keys: ['model'],
    reads: ['engine'],
    validate: ({ updates, project, projConfig }) => {
      if (updates.model === null) return null;
      if (typeof updates.model !== 'string' || !updates.model.trim()) {
        return 'model must be a non-empty string or null';
      }
      const intendedEngineId = intendedEngineAfterUpdate(updates, project);
      const intendedProfile = engines.resolveProfile(intendedEngineId);
      const check = engineModels.checkSelection(intendedProfile, updates.model, { newChoice: updates.model !== projConfig.model });
      if (check.ok) return null;
      // #3440 PRR-A/PRR-B R-Gate BLOCKING 1: this validator chain
      // (`PROJECT_UPDATE_VALIDATORS`) is shared with the still-synchronous
      // `createProject` path, so it cannot become async here without
      // rippling into that caller too. An async-only roster (Antigravity)
      // is judged by the last list it gave (#4265); while it has given none,
      // `checkSelection` fails for a model it genuinely offers — defer to the SAME post-launch reconciliation
      // the launch path (lib/sessions.js) already relies on for this
      // engine, rather than block a settings save the engine can actually
      // honor once it launches.
      if (check.code === 'ROSTER_UNAVAILABLE' && engineModels.needsAsyncConfirmation(intendedProfile, updates.model)) return null;
      return `Cannot select model — ${check.reason}`;
    }
  },
  {
    // (#2188 effort axis) Same shape and reasoning as the model validator
    // above, one axis over: validated against the intended post-update
    // engine's `effort` block (attached by `engines.resolveProfile`, not the
    // profile JSON — see that function's own comment), and for a `perModel`
    // engine (Codex) also against the model the project will hold once this
    // SAME update applies — a per-model effort level is meaningless without
    // one. null clears the selection; it is always accepted.
    keys: ['effort', 'model', 'engine'],
    reads: ['engine'],
    validate: ({ updates, project, projConfig }) => {
      if (updates.effort !== undefined && updates.effort !== null
        && (typeof updates.effort !== 'string' || !updates.effort.trim())) {
        return 'effort must be a non-empty string or null';
      }
      // (#2188 B2, Architect A509-PR2974-R1-HOLD) Validated on the RESULTING
      // effort, not just an explicitly-given one: a `perModel` engine's
      // stored effort is meaningless once this same update clears or
      // changes the model it was chosen for (`effortAfterUpdate` already
      // clears it to null for the clear case) — without this, a request
      // naming only `model` left the stale, now-invalid effort both
      // unvalidated AND unwritten, stranding it in `project.json` to fail
      // the NEXT launch instead of this save.
      const intendedEngineId = intendedEngineAfterUpdate(updates, project);
      const intendedProfile = engines.resolveProfile(intendedEngineId);
      const intendedModel = modelAfterUpdate(updates, project, projConfig);
      const nextEffort = effortAfterUpdate(updates, project, projConfig);
      if (nextEffort === null) return null;
      const check = engineModels.checkEffortSelection(intendedProfile, intendedModel, nextEffort, {
        newChoice: intendedModel !== projConfig.model || nextEffort !== projConfig.effort
      });
      return check.ok ? null : `Cannot select effort level — ${check.reason}`;
    }
  },
  {
    // #2188 condition 3 (Architect ruling A122) — revised under #3329/#3331.
    // The original wording refused EVERY selected model whenever the launch
    // mode carried a warning, with no `confirmBypassHidden` override and no
    // check of `showLaunchModePicker` at all — which meant no fleet seat on
    // `bypassPermissions` / `fullAuto` / `yesAlways` (the standard posture
    // for an autonomous Builder lane) could EVER select a model, visible
    // picker or not. The thing actually worth guarding — the warning being
    // hidden from the launch flow — only happens when the picker is ALSO
    // hidden; a visible picker still shows it at every launch regardless of
    // a pre-selected model. Folded onto the exact same `effectiveShow`/
    // `confirmBypassHidden` condition the sibling guard below already uses,
    // rather than firing on a wider condition of its own. Still needed as
    // its OWN validator (not merged into the sibling): a PATCH that only
    // changes `model`, against an already-stored hidden+warning posture the
    // sibling guard's `keys` wouldn't even re-run for, must still catch it.
    keys: ['model', 'defaultLaunchMode', 'showLaunchModePicker'],
    reads: ['confirmBypassHidden', 'engine'],
    asksToConfirm: true,
    validate: ({ updates, project, projConfig }) => {
      const intendedModel = modelAfterUpdate(updates, project, projConfig);
      if (!intendedModel) return null;
      const intendedEngineId = intendedEngineAfterUpdate(updates, project);
      const intendedProfile = engines.resolveProfile(intendedEngineId);
      const mode = launchModeAfterUpdate(updates, project, projConfig, intendedProfile);
      const modeConfig = intendedProfile && intendedProfile.launchModes && intendedProfile.launchModes[mode];
      if (!modeConfig || !modeConfig.warning) return null;
      const effectiveShow = updates.showLaunchModePicker !== undefined
        ? updates.showLaunchModePicker
        : projConfig.showLaunchModePicker !== false;
      if (effectiveShow !== false) return null;
      if (updates.confirmBypassHidden === true) return null;
      return `launch mode "${mode}" carries a warning, and the launch-mode picker is hidden, so a selected model `
        + `("${intendedModel}") would be applied with no warning shown at launch — resend with confirmBypassHidden: true `
        + 'to confirm, or show the picker';
    }
  },
  {
    // Eyes-open guard: a hidden picker combined with a warning-carrying default
    // mode (bypassPermissions / fullAuto / yesAlways) removes the red
    // isolated-environments warning from the launch flow entirely, so the
    // combination must be confirmed explicitly. Evaluate the POST-update
    // combination — either field alone can create it against the other's stored
    // value — but only when this PATCH touches one of the two fields (a stored
    // combination never blocks unrelated updates; it was confirmed when set),
    // which is why `confirmBypassHidden` is read here and not a trigger.
    keys: ['defaultLaunchMode', 'showLaunchModePicker'],
    reads: ['confirmBypassHidden', 'engine'],
    asksToConfirm: true,
    validate: ({ updates, project, projConfig }) => {
      const effectiveShow = updates.showLaunchModePicker !== undefined
        ? updates.showLaunchModePicker
        : projConfig.showLaunchModePicker !== false;
      const guardEngineId = intendedEngineAfterUpdate(updates, project);
      const guardProfile = guardEngineId ? store.engines.get(guardEngineId) : null;
      // Judge the mode the project will actually hold, from the same function
      // the write uses. An explicit update already passed the membership check
      // above, so it reconciles to itself. An engine change with no mode named
      // resets to 'default', so the guard neither lets the old engine's posture
      // ride a hidden picker onto the new engine nor blocks a switch that the
      // reset has already made harmless.
      return bypassHiddenRefusal({
        show: effectiveShow,
        mode: launchModeAfterUpdate(updates, project, projConfig, guardProfile),
        engineProfile: guardProfile,
        confirmed: updates.confirmBypassHidden === true
      }) || null;
    }
  },
  {
    // #428: per-project active-plan pick (the priming-roll escape hatch, set by
    // the wrap drawer's inline plan-picker). `null`/`''` clears it; otherwise it
    // must be a BARE `.md` filename that exists under the project's plans
    // directory. Path separators are rejected outright — traversal-safe by
    // construction and matches the picker's contract (candidates are always bare
    // filenames); power users can still hand-edit any form into project.json
    // (read by priming-roll._readActivePlan).
    keys: ['activePlan'],
    validate: ({ updates, project }) => {
      const ap = updates.activePlan;
      if (ap === null || ap === '') return null;
      if (typeof ap !== 'string') return 'activePlan must be a string, null, or ""';
      if (ap.includes('/') || ap.includes(path.sep) || path.isAbsolute(ap)) {
        return 'activePlan must be a bare plan filename in the project\'s plans directory (no path separators)';
      }
      // Validate against the SAME directory the wrap step will resolve, not a
      // hardcoded one. Plans moved out of the engine-owned `.claude/` directory;
      // pinning this validator to the old location would make the operator's
      // escape hatch unsettable for any project following the current rule — the
      // drawer would offer plan candidates whose save is guaranteed to fail.
      const plansDir = require('./wrap-steps/priming-roll')._resolvePlansDir(project.path);
      if (!ap.endsWith('.md') || !plansDir || !fs.existsSync(path.join(plansDir.dir, ap))) {
        const where = plansDir ? plansDir.relative : '.tangleclaw/plans/';
        return `activePlan "${ap}" not found under ${where}`;
      }
      return null;
    }
  },
  {
    // Rename. Every reason a rename cannot happen is decided here, so the
    // `fs.renameSync` in the apply phase is the only thing left that can fail —
    // and it fails as I/O, not as a verdict. This is the entry #1033 was filed
    // on: these checks used to sit inside the block that renames, one gate below
    // an `engine` rejection that had not been asked yet.
    keys: ['name'],
    validate: ({ name, updates, project }) => {
      if (!updates.name || updates.name === name) return null;
      // Block rename if session is active
      if (store.sessions.getActive(project.id)) {
        return 'Cannot rename while a session is active';
      }
      // Rename collision check is case-insensitive (#221, sibling to #188) —
      // skip the match when the existing row IS the project being renamed
      // (case-only rename like `foo-1` → `Foo-1` is a legitimate operation,
      // even though it case-collides with itself).
      const existing = store.projects.getByNameCaseInsensitive(updates.name);
      if (existing && existing.id !== project.id) {
        return existing.name === updates.name
          ? `Project "${updates.name}" already exists`
          : `Project "${existing.name}" already exists (case-insensitive match for "${updates.name}")`;
      }
      const newPath = path.join(path.dirname(project.path), updates.name);
      if (fs.existsSync(newPath)) {
        return `Directory "${updates.name}" already exists on disk`;
      }
      // #2864 (#1370 follow-up): refuse an at-risk rename -- one that would
      // orphan engine state keyed by the OLD path -- without explicit
      // confirmation. decideWorkspaceRename always computes its own
      // authoritative impact for the exact oldPath/newPath given (there is
      // no caller-reachable way to skip or mis-bind the inspection); this
      // validator only decides whether to let the refusal through.
      const renameDecision = workspaceRenameCheck.decideWorkspaceRename(project.path, newPath, {
        confirmOrphanRisk: updates.confirmOrphanRisk === true
      });
      if (!renameDecision.allowed) {
        return renameDecision.warning;
      }
      return null;
    }
  },
  {
    // Engine switch. Asked here rather than inside the switch block: a PATCH
    // carrying both a rename and an unknown engine used to rename the directory
    // and then refuse, leaving the projects row pointing at a path that no
    // longer existed (#1033).
    //
    // Still gated on the engine CHANGING, exactly as the switch block is. The
    // settings modal posts `engine` on every save, so validating an unchanged
    // value would start refusing ordinary saves (a tag edit, a toggle) for any
    // project whose engine profile has since gone missing — a field the
    // operator did not touch failing the save of one they did.
    keys: ['engine'],
    validate: ({ updates, project }) => {
      if (!updates.engine || updates.engine === project.engineId) return null;
      return store.engines.get(updates.engine) ? null : `Engine "${updates.engine}" not found`;
    }
  },
  {
    // Rules — extensions only, core cannot be disabled. Also hoisted out of its
    // write block for #1033: this refusal used to land after the rename AND the
    // whole engine switch (config written, hooks re-synced) had already run.
    keys: ['rules'],
    validate: ({ updates, projConfig }) => {
      if (!updates.rules) return null;
      const ext = updates.rules.extensions;
      if (ext !== undefined && (ext === null || typeof ext !== 'object' || Array.isArray(ext))) {
        return 'rules.extensions must be an object';
      }
      // The Aider block is the one extension that holds settings rather than
      // a flag, so its shape is checked here, before anything is written.
      if (ext && Object.prototype.hasOwnProperty.call(ext, AIDER_EXTENSION_KEY)) {
        const aiderProblem = aiderSettingsProblem(ext[AIDER_EXTENSION_KEY]);
        if (aiderProblem) return aiderProblem;
        // Judged on the block the save would leave (stored + update), so an
        // update clearing editorModel under a stored format is caught too.
        const stored = projConfig && projConfig.rules && projConfig.rules.extensions
          ? projConfig.rules.extensions[AIDER_EXTENSION_KEY]
          : undefined;
        const consistency = aiderSettingsConsistencyProblem(mergeAiderSettings(stored, ext[AIDER_EXTENSION_KEY]));
        if (consistency) return consistency;
      }
      if (!updates.rules.core) return null;
      const coreDisabled = Object.entries(updates.rules.core).some(([, v]) => v === false);
      return coreDisabled ? 'Core rules cannot be disabled' : null;
    }
  },
  {
    // #1287 — `store.projects` writes `JSON.stringify(data.tags)` into a TEXT
    // column and `_rowToProject` reads it back with `_jsonParse(row.tags, [])`,
    // so a non-array round-trips as whatever it was: `PATCH {"tags":"a,b"}`
    // comes back as the STRING "a,b" where every reader expects `string[]`.
    // `data-model.md` declares the field `string[]`; this is the write path
    // holding the type the document already promises.
    keys: ['tags'],
    validate: ({ updates }) => validateTagsShape(updates.tags)
  },
  {
    // #1287 — `_applyProjectUpdates` writes `quickCommands` straight into
    // `project.json` with no verdict on its shape.
    //
    // This floor is PROSPECTIVE, and saying so matters because the obvious
    // justification is false: nothing reads the per-project `quickCommands`.
    // `public/session.js` renders `sessionState.config.quickCommands` — the
    // GLOBAL config from `GET /api/config`, a different field — so a malformed
    // per-project value reaches no browser today. #1287's body claims otherwise
    // and it is wrong on that point. The entry earns its place by holding the
    // type `data-model.md` declares before a reader exists to be broken by it,
    // and by closing the declared-unvalidated allowlist, which is the actual
    // subject of the issue.
    //
    // The globally-configured list that IS rendered is allowlisted for
    // `PATCH /api/config` (`server.js`) with no type check at all — a live
    // defect this entry does not reach, tracked as #1339.
    //
    // The floor is the shape `data-model.md` declares (`QuickCommand[]`) and the
    // shape `lib/store.js`'s own default is written in: `{label, command}`, both
    // strings. Per-element limits — tag length and character set, a count cap,
    // whether an empty string is a tag, whether a command is bounded — are named
    // as OPEN in #1374 (raised in #1287, which is closed) and are deliberately
    // not invented here; deciding them
    // silently inside a validation fix is how an undocumented rule gets born.
    // Extra keys are permitted for the same reason: refusing them would decide
    // that question by omission.
    keys: ['quickCommands'],
    validate: ({ updates }) => {
      // `cmd !== null` is load-bearing and not defensive noise: `typeof null` is
      // `'object'`, so without it a `[null]` element reaches `cmd.label` and
      // throws out of a function whose contract is to return a message. An array
      // element needs no separate check — parsed from a request body it cannot
      // carry string `label`/`command` properties, so the type checks below
      // already refuse it, and a clause that can never fire is not a guard.
      const ok = Array.isArray(updates.quickCommands) && updates.quickCommands.every((cmd) => (
        cmd !== null
        && typeof cmd === 'object'
        && typeof cmd.label === 'string'
        && typeof cmd.command === 'string'
      ));
      return ok ? null : 'quickCommands must be an array of objects with string label and command';
    }
  }
];

/**
 * The code on the `Error` `loadConfigForWrite` throws when `project.json`
 * exists but could not be read or does not parse to a plain object.
 *
 * A write path must never fall back to `project-config.js#load`'s built-in
 * defaults: continuing past an unreadable file would save the request's
 * changes merged onto defaults, silently discarding whatever the file
 * actually held (#1289).
 * @type {string}
 */
const PROJECT_CONFIG_UNREADABLE = 'PROJECT_CONFIG_UNREADABLE';

/**
 * Load a project's config for a write path, refusing the defaults fallback
 * `store.projectConfig.load` otherwise returns for an unreadable or malformed
 * `project.json`.
 * @param {string} projectPath - Absolute path to the project root.
 * @returns {object} The loaded config.
 * @throws {Error} With `err.code = PROJECT_CONFIG_UNREADABLE` when the file
 *   exists but could not be read or parsed as a plain object.
 */
function loadConfigForWrite(projectPath) {
  let failure = null;
  const projConfig = store.projectConfig.load(projectPath, { onError: (err) => { failure = err; } });
  if (failure !== null) {
    const err = new Error(`project.json could not be read (${failure.message})`);
    err.code = PROJECT_CONFIG_UNREADABLE;
    err.cause = failure;
    throw err;
  }
  return projConfig;
}

/**
 * Run every validator against an incoming PATCH and return the first rejection.
 *
 * Phase one of `updateProject`. It reads and it decides; it writes nothing, so
 * a rejection here leaves the project exactly as it was found — which is the
 * whole point of the split.
 *
 * A validator normally returns a bare string, which always means
 * `code: 'BAD_REQUEST'` (unchanged for every existing validator). One
 * validator (#1697's group-release-ownership conflict) needs `CONFLICT`
 * instead, so a validator may also return `{message, code}` to name its own
 * code; this function normalizes either shape to `{message, code}` so every
 * caller reads one shape.
 *
 * @param {string} name - The name the project was looked up by.
 * @param {object} project - The project row as stored now.
 * @param {object} updates - Fields to update.
 * @param {object} projConfig - The project's on-disk config, already loaded by `updateProject`
 *   via `loadConfigForWrite` — read here, never reloaded.
 * @returns {{message:string, code:string}|null} The rejection, or null when every field is
 *   acceptable.
 */
function _validateProjectUpdates(name, project, updates, projConfig) {
  const ctx = { name, project, updates, projConfig };
  for (const validator of PROJECT_UPDATE_VALIDATORS) {
    if (!validator.keys.some((k) => updates[k] !== undefined)) continue;
    const error = validator.validate(ctx);
    if (!error) continue;
    return typeof error === 'string' ? { message: error, code: 'BAD_REQUEST' } : error;
  }
  return null;
}

/**
 * The refusal for a caller that may not confirm a launch mode whose warning
 * nobody would see (#4316). It refuses exactly the updates that the guards
 * marked `asksToConfirm` refuse, and says who can allow them instead of naming
 * a flag that such a caller may not send. The mode and the engine are named by
 * the engine profile's labels, never by text from the request.
 * @param {object} project - The project row as stored now.
 * @param {object} updates - The requested update. `confirmBypassHidden` in it is not read.
 * @returns {string|null} The refusal; null when no confirmation is missing, or
 *   when the engine or model is not text or the project's config cannot be
 *   read, which `updateProject` reports.
 */
function hiddenLaunchModeRefusal(project, updates) {
  if (!_engineAndModelAreText(updates)) return null;
  let projConfig;
  try {
    projConfig = loadConfigForWrite(project.path);
  } catch (err) {
    if (err.code !== PROJECT_CONFIG_UNREADABLE) throw err;
    return null;
  }
  const warned = _unseenLaunchWarning(project, updates, projConfig);
  return warned && `${warned}: in Fleet Settings for a seat of a governed fleet, otherwise in the project's settings. `
    + 'Nothing in this request was applied.';
}

/**
 * {@link hiddenLaunchModeRefusal} for a project that does not exist yet. The
 * default engine is resolved only when the request names a field the warning
 * depends on, and is handed back so that `createProject` need not ask again.
 * @param {object} data - The create request. `confirmBypassHidden` in it is not read.
 * @returns {{refusal: (string|null), defaultEngineId?: string}} `refusal` is null
 *   when no confirmation is missing, or when the name, engine or model is
 *   malformed, which `createProject` reports.
 */
function hiddenLaunchModeCreationRefusal(data) {
  const asks = _confirmationGuards().some((guard) => guard.keys.some((k) => data[k] !== undefined));
  if (!asks || !validateName(data.name).valid || !_engineAndModelAreText(data)) return { refusal: null };
  const config = store.config.load();
  const defaultEngineId = data.engine ? undefined : _defaultEngineForNewProject(config);
  const row = _rowBeforeCreation(data.name, path.join(resolveProjectsDir(config.projectsDir), data.name),
    data.engine || defaultEngineId);
  const warned = _unseenLaunchWarning(row, data, store.DEFAULT_PROJECT_CONFIG);
  return {
    refusal: warned && `${warned}, by creating the project or in its settings afterwards. No project was created.`,
    defaultEngineId
  };
}

/**
 * The validators whose refusal the operator can answer with `confirmBypassHidden`.
 * @returns {object[]}
 */
function _confirmationGuards() {
  return PROJECT_UPDATE_VALIDATORS.filter((validator) => validator.asksToConfirm);
}

/**
 * Whether the engine and the model of a request are text or not given. The
 * guards read both and leave a wrong type to the fields' own validators.
 * @param {object} updates
 * @returns {boolean}
 */
function _engineAndModelAreText(updates) {
  return [updates.engine, updates.model].every((v) => v === undefined || v === null || typeof v === 'string');
}

/**
 * The sentence both refusals open with, when a launch mode's warning would be
 * seen by nobody and that has not been confirmed.
 * @param {object} project - The project row, or what stands in for it before creation.
 * @param {object} updates - The request. `confirmBypassHidden` in it is not read.
 * @param {object} projConfig - The project's config.
 * @returns {string|null} Ends without a full stop, so the caller can say where the Operator does it.
 */
function _unseenLaunchWarning(project, updates, projConfig) {
  const asked = { ...updates, confirmBypassHidden: undefined };
  const ctx = { name: project.name, project, updates: asked, projConfig };
  if (!_confirmationGuards().some((guard) => guard.keys.some((k) => asked[k] !== undefined) && guard.validate(ctx))) return null;
  const profile = engines.resolveProfile(intendedEngineAfterUpdate(asked, project));
  const mode = launchModeAfterUpdate(asked, project, projConfig, profile);
  return `"${project.name}" would start without the launch mode picker, so nobody would see the warning that `
    + `${launchModeLabel(profile, mode)} carries on ${engines.engineDisplayName(profile)}. Only the Operator can allow that`;
}

/**
 * Update project configuration (engine, tags, rules).
 *
 * Two phases, in this order and for this reason: every field is validated
 * before any field is written, so a PATCH whose last field is bad leaves the
 * projects row and the on-disk config untouched rather than half applied
 * (#1033). Phase one is `PROJECT_UPDATE_VALIDATORS`; phase two is
 * `_applyProjectUpdates`, which may still report I/O failures in `errors` but
 * never a verdict on the input.
 *
 * Config is loaded once, up front, via `loadConfigForWrite` rather than the
 * defaults-on-failure `store.projectConfig.load` — an unreadable or malformed
 * `project.json` refuses the whole request (`code: PROJECT_CONFIG_UNREADABLE`)
 * rather than silently validating and saving against defaults (#1289). The
 * same strict loader is used for every reload inside `_applyProjectUpdates`,
 * so a file that becomes unreadable mid-apply throws (`err.code =
 * PROJECT_CONFIG_UNREADABLE`) instead of resuming on defaults. A missing
 * project answers `code: 'NOT_FOUND'`; every other rejection from
 * `PROJECT_UPDATE_VALIDATORS` answers `code: 'BAD_REQUEST'` (#1288) — UNLESS the validator names
 * its own code (#1697's group-release-ownership conflict answers `CONFLICT`) — a caller branches
 * on `code`, never on the message text.
 *
 * `errors` on a non-null project are partial failures of the update itself
 * (an engine config that did not write); `warnings` are true of the world
 * after a successful update and need the operator's hand — the LaunchAgents
 * that still name a renamed project's old path (#1148), and a launch-time-only
 * setting changed under a running session (#758).
 *
 * A request naming `launchSequence.recoveryMode` writes two places, the server
 * store and `project.json`, which cannot be made atomic (#1937). The store is
 * written first, here, ahead of phase two. If that fails the result carries
 * `code: RECOVERY_DECISION_NOT_SAVED` and nothing was applied. If the file
 * write fails afterwards the update still succeeds, `recoveryMode.fileWritten`
 * is false and a `RECOVERY_FILE_NOT_WRITTEN` warning says so. If anything else
 * in the request fails after the store write, the decision still stands, and
 * the failure carries it as `recoveryDecisionSaved` with a sentence in
 * `recoveryDecisionSavedMessage`: on the returned result when the failure is
 * returned, and on the thrown error when it is thrown. Every recorded decision
 * writes a `project.recovery-mode-decided` activity event and a log line.
 * @param {string} name - Project name
 * @param {object} updates - Fields to update
 * @param {object} [options]
 * @param {string} [options.recoveryDecisionBy] - The proof behind the request choosing the recovery
 *   mode, in the words a recovery clear is recorded with: `operator-verified` for a signed-in session
 *   with its CSRF token, `open-install-unverified` where the login identified nobody. It is stored and
 *   returned as `decidedBy`, in the response, the activity event and the log line alike.
 *   Required when `updates` names the mode; a request that names it without one is refused whole.
 * @returns {Promise<{ project: object|null, errors: string[], warnings?: string[], code?: string, recoveryMode?: object, recoveryDecisionSaved?: object, recoveryDecisionSavedMessage?: string }>}
 */
async function updateProject(name, updates, options = {}) {
  const project = store.projects.getByName(name);
  if (!project) {
    return { project: null, code: 'NOT_FOUND', errors: [`Project "${name}" not found`] };
  }

  let projConfig;
  try {
    projConfig = loadConfigForWrite(project.path);
  } catch (err) {
    return { project: null, code: PROJECT_CONFIG_UNREADABLE, errors: [err.message] };
  }

  const rejection = _validateProjectUpdates(name, project, updates, projConfig);
  if (rejection) {
    return { project: null, code: rejection.code, errors: [rejection.message] };
  }

  if (!_namesRecoveryMode(updates)) return _applyProjectUpdates(name, project, updates, null);

  // The recovery mode is the operator's decision, and the server store is where
  // it is recorded. A caller that cannot say who decided is not one that may
  // decide, so nothing is written for it, the file included: a hand-carried
  // `operator` in project.json with no decision behind it records nobody's.
  if (typeof options.recoveryDecisionBy !== 'string' || options.recoveryDecisionBy === '') {
    return {
      project: null,
      errors: ['launchSequence.recoveryMode is the operator\'s decision and is recorded with who made it; this caller named none. Nothing in this request was applied.']
    };
  }
  // Store first, before any other write of this request, file second. The
  // store is the authority, so it must never be the half that is missing: a
  // file saying `operator` with no decision behind it would read as a value
  // nobody chose. If this write fails, nothing has changed and the caller is
  // told exactly that.
  let decision;
  try {
    decision = store.projectRecoveryState.recordDecision(project.id, updates.launchSequence.recoveryMode, options.recoveryDecisionBy);
  // prawduct:allow prawduct/broad-except -- any failure of the authoritative write is reported as nothing-changed
  } catch (err) {
    log.error('The recovery-mode decision could not be saved', { project: name, error: err.message });
    return {
      project: null,
      code: RECOVERY_DECISION_NOT_SAVED,
      errors: [`The recovery mode could not be saved (${err.message}). Nothing in this request was applied.`]
    };
  }
  // Recorded where the decision is, so every decision leaves a trace whatever
  // becomes of the rest of the request. The row holds only the latest one;
  // the activity event is what says a project was pinned before a pin was
  // lifted, and on what proof each was taken.
  const recorded = {
    mode: updates.launchSequence.recoveryMode,
    pinnedMode: decision.pinnedMode,
    decidedAt: decision.pinnedAt,
    decidedBy: decision.pinnedBy
  };
  store.activity.log({
    projectId: project.id,
    eventType: 'project.recovery-mode-decided',
    detail: recorded
  });
  log.info('Launch recovery mode decided', { project: name, mode: recorded.mode, decidedBy: recorded.decidedBy });
  // From here the decision stands whatever else happens, and every way out
  // says so, in words and as `recoveryDecisionSaved` for a caller that does
  // not read words: an answer that reported only the later failure would
  // leave the operator believing the mode had not changed.
  const saved = `The recovery mode itself was saved as ${recorded.mode} before this failed, and it applies from the next launch.`;
  let result;
  try {
    result = await _applyProjectUpdates(name, project, updates, decision);
  } catch (err) {
    err.message = `${err.message}. ${saved}`;
    err.recoveryDecisionSaved = recorded;
    err.recoveryDecisionSavedMessage = saved;
    throw err;
  }
  if (!result.project) {
    return { ...result, errors: result.errors.concat(saved), recoveryDecisionSaved: recorded, recoveryDecisionSavedMessage: saved };
  }
  // The store's answer, so a caller never has to read the warning to learn
  // which half landed. The warning's name is the one signal phase two gives
  // that the file write failed behind a saved decision.
  const fileWritten = !(result.warnings || []).some((w) => w.startsWith(RECOVERY_FILE_NOT_WRITTEN));
  return { ...result, recoveryMode: { ...recorded, fileWritten } };
}

/**
 * Whether a PATCH body names the launch recovery mode.
 * @param {object} updates - The validated updates
 * @returns {boolean}
 */
function _namesRecoveryMode(updates) {
  const block = updates && updates.launchSequence;
  return Boolean(block) && typeof block === 'object' && block.recoveryMode !== undefined;
}

/**
 * The result code of a PATCH whose recovery-mode decision could not be written
 * to the store. Nothing in that request was applied.
 * @type {string}
 */
const RECOVERY_DECISION_NOT_SAVED = 'RECOVERY_DECISION_NOT_SAVED';

/**
 * The activity event a settings save leaves when it wrote the engine's own
 * folder-trust store (#3741): the audit record of that write, as
 * `sessions.FOLDER_TRUST_PRESEEDED_EVENT` is of a launch's.
 */
const FOLDER_TRUST_SAVED_EVENT = 'project.folder_trust_preseeded';

/**
 * The code a PATCH answers with when its recovery-mode decision WAS written to
 * the store and something else in the request then failed. The decision
 * stands; the answer carries it as `recoveryMode`.
 * @type {string}
 */
const RECOVERY_DECISION_SAVED_UPDATE_FAILED = 'RECOVERY_DECISION_SAVED_UPDATE_FAILED';

/**
 * Write an already-validated PATCH: disk, then the batched DB row.
 *
 * Phase two. Every field reaching this function has passed
 * `PROJECT_UPDATE_VALIDATORS`, so nothing here rejects the input — an `errors`
 * entry pushed below is an operation that failed (an engine config that would
 * not write), not a field that was refused, and the project is returned rather
 * than nulled. Adding a rejection here would put back the very shape #1033 was
 * filed on; the new field's verdict belongs in the table.
 *
 * Not everything that fails here is reported through `errors`, and the
 * difference matters: `store.projectConfig.save` is a bare `mkdirSync`/
 * `writeFileSync` and THROWS, so a disk failure leaves this function as an
 * exception rather than a return value. That is why the rename writes its row
 * immediately instead of waiting for the batched write at the end.
 *
 * Ordering IS load-bearing, unlike the validators' (which is only precedence):
 * the rename moves `project.path` that every later write resolves against, and
 * the engine switch must land before the hooks that are re-synced from it.
 *
 * @param {string} name - The name the project was looked up by.
 * @param {object} project - The project row; a rename updates its `name` and `path` in place,
 *   so later blocks resolve against the renamed project.
 * @param {object} updates - Fields to update, already validated.
 * @param {object|null} recoveryDecision - The recovery state row `updateProject` has ALREADY written
 *   for this request, or null when the request does not name the recovery mode.
 * @returns {Promise<{ project: object|null, errors: string[], warnings: string[] }>}
 */
async function _applyProjectUpdates(name, project, updates, recoveryDecision) {
  const errors = [];
  const warnings = [];
  const storeUpdates = {};
  /** The new name once a rename has landed, so the final read looks it up. */
  let renamedTo = null;

  // #758 — measured BEFORE any mutation, because this update is about to
  // overwrite the very values it compares against. The basis is what is STORED
  // now, which is what the session launched with until someone changes a setting
  // twice within one session; the difference is benign (a change and a change
  // back would warn), and reading the live process is not something this layer
  // can do. The warning itself is pushed at the end, so an update that fails
  // never claims something was saved.
  const launchTimeChanged = launchTimeOnlyChanges(
    updates, project, loadConfigForWrite(project.path)
  );

  // Name change — rename directory, DB record, and port leases. Every reason to
  // REFUSE a rename was decided in the validator; what is left is the move
  // itself, which can still fail as I/O.
  if (updates.name && updates.name !== name) {
    const oldPath = project.path;
    const newPath = path.join(path.dirname(oldPath), updates.name);
    try {
      fs.renameSync(oldPath, newPath);
    } catch (err) {
      return { project: null, errors: [`Failed to rename directory: ${err.message}`] };
    }
    // The row moves WITH the directory rather than in the batched write at the
    // end of this function. Everything between here and there can throw —
    // `store.projectConfig.save` is a bare `mkdirSync`/`writeFileSync`, and the
    // seed helpers touch the project directory — and a throw with the rename
    // done but the row unwritten leaves the row naming a path that no longer
    // exists: the unopenable project this chunk exists to prevent, reached by an
    // exception instead of a verdict. Two stores cannot be written atomically,
    // so this does not close the window; it shrinks it to this one statement
    // from roughly fifteen. Same reason the port-lease rename below is immediate.
    store.projects.update(project.id, { name: updates.name, path: newPath });
    renamedTo = updates.name;
    // Both fields, for subsequent operations in this function: the row was just
    // written, and an object that still answers the old name disagrees with it.
    // What reads `name` below is the log context of the engine and silentPrime
    // branches — which now say the new name, where the launch-time warning at
    // the end still says the one the caller passed — and
    // `_syncLiveMedusaListener`, the only one that carries it out of this
    // process into a listener registration. That one cannot see the difference:
    // it returns early without an active session, and the rename validator
    // refuses outright when there is one. So this is the object kept level with
    // its row rather than a bug being fixed.
    project.path = newPath;
    project.name = updates.name;
    const renamed = store.portLeases.renameProject(name, updates.name);
    if (renamed > 0) {
      log.info('Port leases renamed with project', { from: name, to: updates.name, count: renamed });
    }
    log.info('Project directory renamed', { from: oldPath, to: newPath });
    // #1148 — a user LaunchAgent that runs something inside the project (the
    // supported pattern for a macOS automation that needs a TCC grant; see
    // docs/macos-tcc-automations.md) carries the OLD absolute path in its
    // plist, and launchd does not follow a rename: the job fails on its next
    // run with nothing pointing back here. Name the plists and leave the edit
    // to the operator — rewriting a LaunchAgent TangleClaw did not write is
    // not ours to do. The scan never throws (the rename already happened).
    const laScan = launchAgentScan.scanLaunchAgents(oldPath, launchAgentScan.defaultLaunchAgentsDir());
    const laWarning = launchAgentScan.formatWarning(oldPath, laScan);
    if (laWarning) {
      warnings.push(laWarning);
      log.warn('LaunchAgents still reference the renamed project path', {
        from: oldPath, to: newPath,
        matches: laScan.matches.map(m => m.file), unreadable: laScan.unreadable
      });
    }
    // #3196 — the rename validator already refused outright when non-
    // migratable engine state existed (a target Claude directory collision,
    // or Codex's content-keyed rollouts) without `confirmOrphanRisk`; what
    // can reach here is only state `migrateEngineStateOnRename` can actually
    // relocate, so attempt it now that the directory move itself has
    // succeeded. Never throws: a migration failure is a warning, not a
    // reason to undo a rename that already landed.
    const engineMigration = workspaceRenameCheck.migrateEngineStateOnRename(oldPath, newPath);
    // PRR-B R4 BLOCKING 1: `migrated` can hold a `status: 'failed'` entry
    // (its own warning already covers that case) -- logging the SUCCESS
    // message whenever the array is merely non-empty logged it alongside a
    // failure too. Filtered to what actually succeeded.
    const succeededMigrations = engineMigration.migrated.filter((m) => m.status === 'migrated');
    if (succeededMigrations.length) {
      log.info('Engine state directory migrated with project rename', {
        from: oldPath, to: newPath, migrated: succeededMigrations
      });
    }
    warnings.push(...engineMigration.warnings);
  }

  // Engine change — the profile was resolved in the validator, so this reads it
  // back knowing it exists.
  if (changesEngine(updates, project)) {
    const engineProfile = store.engines.get(updates.engine);
    storeUpdates.engine_id = updates.engine;

    // Regenerate engine config
    const projConfig = loadConfigForWrite(project.path);
    projConfig.engine = updates.engine;
    // The old engine's launch mode does not follow the project to the new one;
    // `launchModeAfterUpdate` says why. A mode named in this update is written
    // here too, so the config saved with the new engine never pairs it with
    // the previous engine's posture, even for the length of this function.
    // A config with no mode recorded holds the default; reading it as anything
    // else would report a reset on a project that never chose a mode.
    const heldMode = typeof projConfig.defaultLaunchMode === 'string' && projConfig.defaultLaunchMode.trim()
      ? projConfig.defaultLaunchMode
      : store.DEFAULT_PROJECT_CONFIG.defaultLaunchMode;
    const nextMode = launchModeAfterUpdate(updates, project, projConfig, engineProfile);
    if (nextMode !== heldMode) {
      log.info('Default launch mode changed with the engine', {
        project: project.name, from: project.engineId, to: updates.engine,
        heldMode, nextMode, named: updates.defaultLaunchMode !== undefined
      });
      projConfig.defaultLaunchMode = nextMode;
      // Reported whenever the project comes out of the switch on the default
      // having gone in on something else, whether the request left the mode
      // out or sent the default by name. The dashboard does the second: its
      // mode control resets when the engine dropdown moves, and the save sends
      // what the control shows, so keying this on the mode being absent would
      // tell a dashboard operator nothing after the save. A mode other than
      // the default that the request names is a choice, not a reset, and is
      // not described as one.
      if (nextMode === store.DEFAULT_PROJECT_CONFIG.defaultLaunchMode) {
        warnings.push(launchModeResetWarning(heldMode, store.engines.get(project.engineId), engineProfile));
      }
    }

    // #2188: a selected model does not follow an engine change either — a
    // model id means nothing to a different CLI's roster (`modelAfterUpdate`'s
    // doc comment) — unless this same update also names a model for the new
    // engine, already validated against it in the table above.
    const heldModel = typeof projConfig.model === 'string' && projConfig.model.trim() ? projConfig.model : null;
    const nextModel = modelAfterUpdate(updates, project, projConfig);
    if (nextModel !== heldModel) {
      projConfig.model = nextModel;
      if (nextModel === null) {
        warnings.push(`Selected model "${heldModel}" does not carry to the new engine and was cleared — choose a model for it if you want one.`);
      }
    }

    // (#2188 effort axis) Same reasoning and same shape as the model block
    // just above: an effort level means nothing to a different engine's
    // mechanism, so it does not follow an engine change either, unless this
    // same update also names one for the new engine.
    const heldEffort = typeof projConfig.effort === 'string' && projConfig.effort.trim() ? projConfig.effort : null;
    const nextEffort = effortAfterUpdate(updates, project, projConfig);
    if (nextEffort !== heldEffort) {
      projConfig.effort = nextEffort;
      if (nextEffort === null) {
        warnings.push(`Selected effort level "${heldEffort}" does not carry to the new engine and was cleared — choose one for it if you want one.`);
      }
    }
    store.projectConfig.save(project.path, projConfig);

    // #240 drift-aware write — surfaces a warning when the on-disk
    // engine config differs from what we're about to write. Catches
    // operator hand-edits being lost during engine switches. `skipped`
    // (deliberate no-op for engines without config files) is NOT an
    // error and must not be pushed.
    const writeResult = engines.writeEngineConfig(updates.engine, project.path, projConfig, engineProfile);
    if (writeResult.error && !writeResult.written && !writeResult.skipped) {
      errors.push(`Failed to write engine config: ${writeResult.error}`);
    }

    // #858 — the previous engine's config file is orphan canon after the
    // switch: unmarked, read by convention, and never regenerated again. Mark
    // it inactive (or say why it was left alone); the same shape the hooks
    // re-sync below applies to a stale hooks block.
    if (writeResult.error && !writeResult.written && !writeResult.skipped) {
      // The live file was not written; a notice pointing at it would name a
      // file that does not exist. Leave the previous config as it is and say so.
      log.warn('Previous engine config left in place — the new engine config was not written', {
        project: project.name, from: project.engineId, to: updates.engine, error: writeResult.error
      });
    } else {
      try {
        const retire = engines.retireInactiveEngineConfig(project.path, project.engineId, updates.engine);
        const ctx = { project: project.name, from: project.engineId, to: updates.engine, file: retire.file, reason: retire.reason };
        if (retire.error) {
          log.warn('Failed to retire the previous engine config — it is still on disk as live canon', { ...ctx, error: retire.error });
        } else {
          log.info(retire.retired ? 'Previous engine config marked inactive' : 'Previous engine config left alone', ctx);
        }
      } catch (err) {
        log.warn('Failed to retire the previous engine config', { project: project.name, error: err.message });
      }
    }

    // Re-sync hooks so an engine flip away from claude clears any orphan
    // .claude/settings.json SessionStart entry, and a flip onto claude (with
    // silentPrime already true on the project) materializes the correct hook
    // immediately rather than waiting for the next launchSession (#140).
    // Mirrors the silentPrime branch and the project-create /
    // project-attach paths — all hook-affecting mutations call syncEngineHooks
    // on completion (symmetric-capability-gates principle from #103 / #137).
    try {
      // Pass the incoming engine explicitly — the DB row still holds the
      // pre-PATCH engine until the batched store update at the end of this
      // function, so syncEngineHooks' DB-first resolution would act on the
      // old engine (regressing the #140 orphan-hook cleanup). Also pass the
      // `projConfig` this block already strictly loaded and just saved
      // (#2232) — without it, `syncEngineHooks` falls back to its own lax
      // `store.projectConfig.load`, the exact re-read the strict load up
      // front exists to avoid.
      engines.syncEngineHooks(project.path, updates.engine, projConfig);
    } catch (err) {
      log.warn('Failed to sync engine hooks during engine update', { project: project.name, error: err.message });
    }
    // #247 — engine PATCH is a hook-affecting mutation per the Critic's
    // symmetric-capability-gates audit. Re-sync git hooks here too so the
    // PATCH-time gate matches the engine-hooks gate symmetry.
    try {
      gitHooks.syncGitHooks(project.path, store.config.load());
    } catch (err) {
      log.warn('Failed to sync git hooks during engine update', { project: project.name, error: err.message });
    }
  }

  // Tags
  if (updates.tags !== undefined) {
    storeUpdates.tags = updates.tags;
  }

  // Rules update (extensions only — the core-rule refusal is in the validator)
  if (updates.rules) {
    const projConfig = loadConfigForWrite(project.path);
    if (updates.rules.extensions) {
      for (const [rule, value] of Object.entries(updates.rules.extensions)) {
        // No default entry exists for the Aider block (a project that never
        // set it carries none), so the known-keys filter below would drop it.
        // It is merged into what is stored instead of replacing it, so keys
        // the update does not name survive the save.
        if (rule === AIDER_EXTENSION_KEY) {
          const merged = mergeAiderSettings(projConfig.rules.extensions[AIDER_EXTENSION_KEY], value);
          if (merged) projConfig.rules.extensions[AIDER_EXTENSION_KEY] = merged;
          else delete projConfig.rules.extensions[AIDER_EXTENSION_KEY];
          continue;
        }
        if (projConfig.rules.extensions.hasOwnProperty(rule)) {
          projConfig.rules.extensions[rule] = value;
        }
      }
    }
    store.projectConfig.save(project.path, projConfig);
  }

  // Quick commands
  if (updates.quickCommands !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.quickCommands = updates.quickCommands;
    store.projectConfig.save(project.path, projConfig);
  }

  // Silent prime opt-in (#103) — capability/type validation already happened in
  // the validator table so we know the value is safe to persist here. Re-sync
  // the .claude hook settings immediately so the SessionStart entry materializes
  // (or disappears) on PATCH rather than waiting until the next session launch
  // (#137). Mirrors the engine branch's pattern.
  if (updates.silentPrime !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.silentPrime = updates.silentPrime;
    store.projectConfig.save(project.path, projConfig);

    try {
      // `projConfig` is the one this block just strictly loaded, updated with
      // the new silentPrime value, and saved — passed through so
      // `syncEngineHooks` does not lax-re-read it (#2232).
      engines.syncEngineHooks(project.path, undefined, projConfig);
    } catch (err) {
      log.warn('Failed to sync engine hooks during silentPrime update', { project: project.name, error: err.message });
    }
    // #247 — silentPrime PATCH is a hook-affecting mutation; re-sync git
    // hooks here too for symmetric-capability-gates parity.
    try {
      gitHooks.syncGitHooks(project.path, store.config.load());
    } catch (err) {
      log.warn('Failed to sync git hooks during silentPrime update', { project: project.name, error: err.message });
    }

    // On silent→typed transition, clear any stale .tangleclaw/session-prime.md so
    // a future relaunch (with silentPrime back on) doesn't replay the old file.
    // Mirrors launchSession's OFF-branch self-heal at lib/sessions.js:171. The
    // helper is a no-op when the file is absent, so unconditional on the false
    // branch is safe.
    if (updates.silentPrime === false) {
      sessions._removePrimeFile(project.path);
    }
  }

  // Eval Audit (#1236) — type- and disposition-validated in the validator table.
  // MERGED into the stored object, never assigned over it: `evalAuditMode`
  // carries fifteen scoring tunables beside `enabled` (judgeModel,
  // costCapPerSession, the whole sampling block), and a PATCH that replaced the
  // object would silently discard a configured cost cap — a settings save that
  // quietly destroys settings.
  if (updates.evalAuditMode !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.evalAuditMode = { ...(projConfig.evalAuditMode || {}), ...updates.evalAuditMode };
    store.projectConfig.save(project.path, projConfig);
  }

  // Feature Index toggle (#207) — type-validated in the validator table.
  // Persist the flag and, on first toggle-on (any save where new value is true),
  // seed FEATURES.md if the file is absent. The seed helper is idempotent so
  // repeated true-saves do not overwrite hand-authored content; turning the
  // toggle off intentionally does NOT delete FEATURES.md (it remains a
  // git-tracked artifact the user owns).
  if (updates.featureIndexEnabled !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.featureIndexEnabled = updates.featureIndexEnabled;
    store.projectConfig.save(project.path, projConfig);

    if (updates.featureIndexEnabled === true) {
      _seedFeatureIndexFile(project.path);
    }
  }

  // #2168, A85 — folder-trust-dialog acceptance opt-in. Type-validated in the
  // validator table. Persists the flag, which the launch path reads fresh on
  // the next launch, and on opt-in also seeds the engine's own folder-trust
  // store now (#3741), so an engine opened before then does not ask either.
  // The engine is the one this update leaves the project with. Seeding never
  // fails the save and never changes an answer already in the store; a launch
  // tries again. A record left unwritten is a warning, but only on the save
  // that decided it (the setting turned on, or the engine changed): the
  // settings form sends the value on every save. Turning the flag off writes
  // nothing to the engine's store.
  if (updates.acceptFolderTrust !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    const wasOn = projConfig.acceptFolderTrust === true;
    projConfig.acceptFolderTrust = updates.acceptFolderTrust;
    store.projectConfig.save(project.path, projConfig);
    if (updates.acceptFolderTrust === true) {
      const seeded = sessions._preseedFolderTrust(project, projConfig, startupDialog.profileIdOf(intendedEngineAfterUpdate(updates, project)), {
        logActivity: (event) => store.activity.log({ ...event, eventType: FOLDER_TRUST_SAVED_EVENT })
      });
      const why = seeded.written ? null : folderTrust.whyNotWritten(seeded.reason);
      if (why && (!wasOn || (updates.engine !== undefined && updates.engine !== project.engineId))) {
        warnings.push(`Folder trust is on, but the engine's own trust file was not changed, because ${why}. The next launch may stop at the engine's folder-trust question.`);
      }
    }
  }

  // PIDX (#360, #356) — Project Map toggle. Mirrors the Feature Index path:
  // persist the flag, and on toggle-on seed PROJECT-MAP.md if absent (idempotent;
  // turning off does NOT delete the file — it's a git-tracked artifact the user owns).
  if (updates.projectMapEnabled !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.projectMapEnabled = updates.projectMapEnabled;
    store.projectConfig.save(project.path, projConfig);

    if (updates.projectMapEnabled === true) {
      // Slice 2 (#356): seed with the project's current shared-doc group
      // membership. The skeleton + membership are a point-in-time snapshot; the
      // freshness wrap-step (slice 3) keeps them current as membership changes.
      _seedProjectMapFile(project.path, _collectProjectGroups(project.id));
    }
  }

  // #1492: persist the release mode (validated in the table).
  if (updates.releaseMode !== undefined || updates.versionBumpEnabled !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    // #1697: this lookup must fail CLOSED like the validator's, not open — a
    // transient DB failure read as "no owner elsewhere" could write a
    // release-capable mode the validator itself would refuse had its own
    // call hit the same failure moments earlier, the exact race the
    // validator's fail-closed stance exists to prevent.
    const { elsewhere: elsewhereForApply, unresolvable } =
      store.projectGroups.safeFindReleaseOwnerElsewhere(project.id);
    const mode = nextReleaseMode(
      resolveReleaseMode(projConfig, { groupOwnerElsewhere: Boolean(elsewhereForApply) }).mode, updates
    );
    // Mirrors the validator's own precedence: only a transition that is
    // actually going release-capable can race a group's ownership, so an
    // unresolvable lookup blocks THAT, never a transition to 'off' (never
    // racy, whatever the lookup did). Report it through `errors` the way
    // every other failed operation in this function does, rather than
    // proceeding on a guess.
    if ((mode === 'agent' || mode === 'operator') && unresolvable) {
      errors.push('releaseMode: could not verify group release authority for this project; not changed');
    } else {
      projConfig.releaseMode = mode;
      // The legacy key is kept in step rather than deleted, for a TangleClaw
      // rolled back to a version that reads only it. `operator` writes false, so
      // an older reader holds instead of cutting a release nobody chose.
      projConfig.versionBumpEnabled = mode === 'agent';
      store.projectConfig.save(project.path, projConfig);

      // #1697: a project going release-capable claims release authority for
      // every group it belongs to that doesn't have an owner yet. The
      // validator above already refused this request if any group's owner
      // was a DIFFERENT project, so by the time we get here it's always safe:
      // either vacant (claim it) or already this project (no-op).
      if (mode === 'agent' || mode === 'operator') {
        try {
          for (const group of store.projectGroups.getByProject(project.id)) {
            store.projectGroups.claimReleaseOwnerIfVacant(group.id, project.id);
          }
        } catch (err) {
          log.warn('Failed to claim group release ownership', { project: project.name, error: err.message });
        }
      }
    }
  }

  // Persist the explicit version-file path (validated in the table). An empty
  // string clears it back to the built-in probe order.
  if (updates.versionFilePath !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    // The SAME helper the validator normalized with, not a second spelling of
    // it. What was judged and what is persisted must be the same value on a
    // path whose whole point is that a settings field cannot become an
    // arbitrary-file write.
    projConfig.versionFilePath = projectPaths.normalizeConfiguredPath(updates.versionFilePath);
    store.projectConfig.save(project.path, projConfig);
  }

  // MED-2K9P Chunk 02: persist the Medusa auto-enable pref (validated in the
  // table). Read at session launch (lib/sessions.js) to auto-start the listener.
  // TC#549 (v2 T3): the toggle also takes effect LIVE — a running session's
  // listener is started/stopped immediately, so the session doesn't stay
  // invisible in every roster until relaunch. The banner control remains the
  // per-session override.
  if (updates.medusaEnabled !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    // #2864 (#1677 follow-up): the one place that computes the NEXT
    // persisted value, rather than assigning the PATCH input directly --
    // syncMedusaToggleSettings validates it is actually a boolean (already
    // true by the time the validator table admits it here, but this module
    // is now the single source of truth for that rule, not a second copy).
    projConfig.medusaEnabled = medusaToggleSync.syncMedusaToggleSettings(
      projConfig, { medusaEnabled: updates.medusaEnabled }
    ).medusaEnabled;
    store.projectConfig.save(project.path, projConfig);
    _syncLiveMedusaListener(project, updates.medusaEnabled);
  }

  // Provenance line (validated in the table). MERGED, so a PATCH carrying only
  // `enabled` keeps the stored template. A blank template is stored as null:
  // that is the operator's reset to the default, and storing '' would leave a
  // value that means the same thing spelled a second way. Nothing is rewritten
  // here — each file picks the change up at its own next regeneration.
  if (updates.provenanceWatermark !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    if (updates.provenanceWatermark === null) {
      projConfig.provenanceWatermark = null;
    } else {
      const stored = projConfig.provenanceWatermark && typeof projConfig.provenanceWatermark === 'object'
        ? projConfig.provenanceWatermark : {};
      const next = { enabled: stored.enabled === true, template: stored.template ?? null, ...updates.provenanceWatermark };
      if (typeof next.template === 'string') next.template = next.template.trim() || null;
      if (next.template === undefined) next.template = null;
      projConfig.provenanceWatermark = next;
    }
    store.projectConfig.save(project.path, projConfig);
  }

  // MED-2K9P v2 T2: persist the idle-gated wake opt-in (validated in the table).
  // Read each monitor tick (lib/medusa-wake.js), so the flag takes effect live —
  // no relaunch needed.
  if (updates.medusaWake !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.medusaWake = medusaToggleSync.syncMedusaToggleSettings(
      projConfig, { medusaWake: updates.medusaWake }
    ).medusaWake;
    store.projectConfig.save(project.path, projConfig);
  }

  // #1708: persist the wrap keep-running default (validated in the table). Read
  // by each wrap as it starts, so it applies to the next wrap.
  if (updates.wrapKeepSessionRunning !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.wrapKeepSessionRunning = updates.wrapKeepSessionRunning;
    store.projectConfig.save(project.path, projConfig);
  }

  // #1257: persist the sub-agent-parallelization authorization (validated in
  // the table). A plain boolean with no live runtime listener to reconcile
  // against, unlike medusaWake — read by the Builder session itself, not
  // polled by a TangleClaw-side monitor.
  if (updates.subagentParallelizationEnabled !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.subagentParallelizationEnabled = updates.subagentParallelizationEnabled;
    store.projectConfig.save(project.path, projConfig);
    // A506-W2C-R6: the toggle's effect lives in the generated carrier text
    // (`engines._subagentParallelizationLines`), which `generateConfig`/
    // `writeEngineConfig` only render at specific triggers (launch, engine
    // PATCH, startup sync) — not on every settings save, unlike most rows
    // here. The Builder session reading the carrier needs this one to take
    // effect immediately, so this is the one setting that explicitly
    // triggers a regen on its own save. Skipped when `updates.engine` is
    // ALSO present in this same PATCH: the engine-change branch above
    // already wrote the config for the NEW engine, and re-writing it here
    // with the (not-yet-updated) `project.engineId` would overwrite that
    // with the OLD engine's config.
    if (updates.engine === undefined) {
      const engineProfile = engines.resolveProfile(project.engineId);
      const writeResult = engines.writeEngineConfig(project.engineId, project.path, projConfig, engineProfile);
      if (writeResult.error && !writeResult.written && !writeResult.skipped) {
        warnings.push(`Could not refresh the engine config carrier after the sub-agent parallelization toggle changed: ${writeResult.error}`);
      }
    }
  }

  // Launch-mode posture (validated + guard-checked in the table). Read by the
  // landing page (picker gate) and by sessions.launchSession (default-mode
  // resolution), so the setting takes effect on the next launch — no regen needed.
  if (updates.defaultLaunchMode !== undefined || updates.showLaunchModePicker !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    if (updates.defaultLaunchMode !== undefined) projConfig.defaultLaunchMode = updates.defaultLaunchMode;
    if (updates.showLaunchModePicker !== undefined) projConfig.showLaunchModePicker = updates.showLaunchModePicker;
    store.projectConfig.save(project.path, projConfig);
  }

  // #2188: persist the next-launch model selection (validated against the
  // intended engine's roster in the table). Read by the (future) launch path
  // and by settings/launch surfaces to show the next-launch choice distinct
  // from what a running session is using (condition 6, "current vs next").
  if (updates.model !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.model = updates.model;
    store.projectConfig.save(project.path, projConfig);
  }

  // (#2188 effort axis) Persist the next-launch reasoning-effort selection,
  // validated against the intended engine's (and, for Codex, intended
  // model's) effort levels in the table above — same next-launch divergence
  // as model, read by the launch path and by settings/launch surfaces.
  //
  // Triggered by `model` too, not just `effort` (B2, Architect
  // A509-PR2974-R1-HOLD): `effortAfterUpdate` already computes a CLEAR when
  // this same update drops a `perModel` engine's model out from under a
  // stored effort level — triggering only on `effort` meant that clearing
  // was correctly VALIDATED as harmless but never actually WRITTEN, leaving
  // the stale value to strand the next launch with `EFFORT_NEEDS_MODEL`
  // instead of clearing here. Diffed against what's actually stored (not
  // just "is the key present") so a request naming `model` but not
  // changing it, or landing after the engine-change branch above already
  // cleared it, never re-saves or re-warns for nothing.
  if (updates.effort !== undefined || updates.model !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    const heldEffort = typeof projConfig.effort === 'string' && projConfig.effort.trim() ? projConfig.effort : null;
    const nextEffort = effortAfterUpdate(updates, project, projConfig);
    if (nextEffort !== heldEffort) {
      projConfig.effort = nextEffort;
      if (nextEffort === null && updates.effort === undefined) {
        warnings.push(`Selected effort level "${heldEffort}" does not apply without a model and was cleared — choose a model (and effort) for it if you want one.`);
      }
      store.projectConfig.save(project.path, projConfig);
    }
  }

  // CC-6 (#381): persist the per-project wrap-section selection (validated in
  // the table). null clears the override back to the deep default (all 8 sections).
  if (updates.wrapSections !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.wrapSections = updates.wrapSections;
    store.projectConfig.save(project.path, projConfig);
  }

  // #2037: persist the decision-authority policy default. Read by
  // `lib/decision-routing.js` as the fallback `requiredAuthority` a decision
  // request may still name its own, more specific, class over.
  if (updates.decisionAuthorityPolicy !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.decisionAuthorityPolicy = updates.decisionAuthorityPolicy;
    store.projectConfig.save(project.path, projConfig);
  }

  // Launch-sequence settings (validated in the table). Merged rather than
  // replaced, so a save that sends one key does not silently reset the other.
  if (updates.launchSequence !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.launchSequence = { ...(projConfig.launchSequence || {}), ...updates.launchSequence };
    try {
      store.projectConfig.save(project.path, projConfig);
    } catch (err) {
      // Without a recovery decision this is the disk failure it always was.
      // With one, the store already holds the decision and it is what decides
      // the mode, so the request succeeded at the thing that matters and the
      // file is the half to report: it is display and compatibility.
      if (!recoveryDecision) throw err;
      const others = Object.keys(updates.launchSequence).filter((k) => k !== 'recoveryMode');
      warnings.push(`${RECOVERY_FILE_NOT_WRITTEN}: the recovery mode is saved as ${updates.launchSequence.recoveryMode} and applies from the next launch, `
        + `but project.json could not be written (${err.message}), so the file still shows its old value. `
        + 'Where the two differ it is reported on GET /api/launch-sequences and in tc start status until a later save writes the file.'
        + (others.length > 0 ? ` Not saved, because they live only in that file: launchSequence.${others.join(', launchSequence.')}.` : ''));
      log.warn('The recovery mode was saved to the store and project.json could not be written', {
        project: name, mode: updates.launchSequence.recoveryMode, error: err.message
      });
    }
  }

  // #2262: the workload nudge (validated in the table). Merged onto what the
  // stored block RESOLVES to, so a save that sends one key keeps the others,
  // and a hand-edited value the reader was already discarding is not carried
  // forward into a block that otherwise just passed validation.
  if (updates.workloadNudge !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    if (updates.workloadNudge === null) {
      projConfig.workloadNudge = null;
    } else {
      const stored = resolveWorkloadNudge(projConfig);
      const next = {};
      for (const key of WORKLOAD_NUDGE_KEYS) {
        next[key] = updates.workloadNudge[key] !== undefined ? updates.workloadNudge[key] : stored[key];
      }
      projConfig.workloadNudge = next;
    }
    store.projectConfig.save(project.path, projConfig);
  }

  // Per-step wrap overrides (validated in the table). `{}` clears every override
  // and returns the project to the default pipeline.
  if (updates.wrapStepOverrides !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    projConfig.wrapStepOverrides = updates.wrapStepOverrides || {};
    store.projectConfig.save(project.path, projConfig);
  }

  // #428: persist the active-plan pick (validated in the table). null/'' clears
  // the escape hatch; priming-roll._readActivePlan reads it back next wrap.
  if (updates.activePlan !== undefined) {
    const projConfig = loadConfigForWrite(project.path);
    if (updates.activePlan === null || updates.activePlan === '') {
      delete projConfig.activePlan;
    } else {
      projConfig.activePlan = updates.activePlan;
    }
    store.projectConfig.save(project.path, projConfig);
  }

  // Persist store updates
  if (Object.keys(storeUpdates).length > 0) {
    store.projects.update(project.id, storeUpdates);
  }

  // #758 — the change is saved and the running session did not pick it up. Said
  // here rather than in the settings modal so every caller gets it (the API and
  // the session page's own engine picker, not just the dashboard), and said
  // without naming an engine: settings resolve at launch on every engine.
  if (launchTimeChanged.length > 0 && store.sessions.getActive(project.id)) {
    for (const w of formatLaunchTimeWarnings(launchTimeChanged)) warnings.push(w);
    // Logged for the same reason the #1148 warning above is: a later "I changed
    // the engine and nothing happened" report has to be reconcilable against the
    // server log, and a log that only ever shows rename warnings reads as though
    // this path never fires.
    log.warn('Launch-time-only settings changed under a running session', {
      project: name,
      settings: launchTimeChanged.map(s => s.key)
    });
  }

  // #3517: every write above has now landed (or this line is unreached — an
  // earlier failure returned/threw before here). `project.id` is stable
  // across a rename (only `.name`/`.path` move, in place, above), so this is
  // the one key the next `listProjects()` needs dropped for the save to be
  // visible immediately rather than up to `FACTS_CACHE_TTL_MS` later.
  _invalidateFactsCache(project.id);

  const finalName = renamedTo || name;
  const updated = await enrichProject(store.projects.getByName(finalName));
  return { project: updated, errors, warnings };
}

/**
 * The name the warning carries when a recovery-mode decision reached the store
 * and `project.json` could not be written. A caller matches on it rather than
 * on the sentence.
 * @type {string}
 */
const RECOVERY_FILE_NOT_WRITTEN = 'RECOVERY_FILE_NOT_WRITTEN';

// ── Project Deletion ──

/**
 * Delete or archive a project.
 * @param {string} name - Project name
 * @param {object} [options]
 * @param {boolean} [options.deleteFiles] - Delete project directory (default false, archive only)
 * @returns {{ success: boolean, filesDeleted: boolean, errors: string[] }}
 */
function deleteProject(name, options = {}) {
  const project = store.projects.getByName(name);
  if (!project) {
    return { success: false, filesDeleted: false, errors: [`Project "${name}" not found`] };
  }

  const errors = [];

  // Kill any active tmux session
  const tmuxName = tmux.toSessionName(name);
  if (tmux.hasSession(tmuxName)) {
    try {
      tmux.killSession(tmuxName);
    } catch (err) {
      errors.push(`Failed to kill tmux session: ${err.message}`);
    }
  }

  // Release ALL ports registered to this project (not just project.ports)
  try {
    const released = store.portLeases.releaseByProject(name);
    if (released > 0) {
      log.info('Released ports on project delete', { project: name, count: released });
    }
  } catch (err) {
    errors.push(`Failed to release ports: ${err.message}`);
  }

  let filesDeleted = false;
  if (options.deleteFiles && fs.existsSync(project.path)) {
    try {
      // The consolidated per-project continuity store (CC-4) lives under
      // `project.path/.tangleclaw/`, so this recursive remove cascade-deletes
      // the whole store (uploads, wraps, index, changelog) by construction —
      // project delete is the only automated store delete, per the Continuity
      // Contract. When deleteFiles is false the store is deliberately preserved
      // alongside the kept files (it's gitignored local continuity state).
      fs.rmSync(project.path, { recursive: true, force: true });
      filesDeleted = true;
    } catch (err) {
      errors.push(`Failed to delete project files: ${err.message}`);
    }
  }

  // Remove from SQLite (cascades sessions, learnings)
  store.projects.delete(project.id);

  log.info('Project deleted', { name, filesDeleted });
  return { success: true, filesDeleted, errors };
}

/**
 * The async twin of {@link deleteProject}, backed by `lib/projects-async-io.js`
 * for reads and `fs.promises` for writes (#2864 Ruling A502-W1D-R2). `server.js`
 * keeps calling the synchronous original, which is left untouched.
 * @param {string} name
 * @param {object} [options]
 * @returns {Promise<{success: boolean, filesDeleted: boolean, errors: string[]}>}
 */
async function deleteProjectAsync(name, options = {}) {
  const project = store.projects.getByName(name);
  if (!project) {
    return { success: false, filesDeleted: false, errors: [`Project "${name}" not found`] };
  }

  const errors = [];

  const tmuxName = tmux.toSessionName(name);
  if (tmux.hasSession(tmuxName)) {
    try {
      tmux.killSession(tmuxName);
    } catch (err) {
      errors.push(`Failed to kill tmux session: ${err.message}`);
    }
  }

  try {
    const released = store.portLeases.releaseByProject(name);
    if (released > 0) {
      log.info('Released ports on project delete', { project: name, count: released });
    }
  } catch (err) {
    errors.push(`Failed to release ports: ${err.message}`);
  }

  let filesDeleted = false;
  if (options.deleteFiles) {
    const pathStat = await projectsAsyncIo.statProjectPathAsync(project.path, { noCache: true });
    if (pathStat.exists) {
      try {
        await fs.promises.rm(project.path, { recursive: true, force: true });
        filesDeleted = true;
      } catch (err) {
        errors.push(`Failed to delete project files: ${err.message}`);
      }
    }
  }

  store.projects.delete(project.id);

  log.info('Project deleted', { name, filesDeleted });
  return { success: true, filesDeleted, errors };
}

// ── Auto-Detection ──

/**
 * Scan the projects directory for candidate projects that aren't registered.
 * Detects TangleClaw and Prawduct markers and REPORTS what it finds.
 *
 * It reports; it does not register. The previous sentence here said
 * "auto-registers what it finds", which was wrong and outlived whatever it
 * once described — this returns `{detected, errors}`, writes nothing, and has
 * no production caller today.
 *
 * The running TangleClaw checkout is excluded (#920) — see the exclusion
 * comment inline.
 *
 * NOTE (#859, migrated #2864): this used to scan the same operator-chosen
 * projects directory with a SYNCHRONOUS readdir — the defect fixed in
 * `listAllProjects`. A TCC-protected path on macOS does not error, it never
 * returns, and on the event loop that stops the whole server. Every caller
 * was a test, exactly the condition this function's own prior note named as
 * the only reason it was left synchronous — migrated to
 * `lib/projects-async-io.js`'s bounded readers now that #2864 asks for it.
 *
 * @param {object} [options] - Options.
 * @param {string} [options.ownInstallRealPath] - Realpath of the checkout to
 *   exclude. Defaults to this process's own. Injectable for the same reason
 *   `scanDirectoryForProjects` passes it to its child: the exclusion is only
 *   testable against a directory a test is allowed to create, and pointing a
 *   real scan at the install's parent to exercise it would walk the
 *   operator's actual projects directory.
 * @returns {Promise<{ detected: object[], errors: string[] }>}
 */
async function detectExistingProjects(options = {}) {
  const ownInstallRealPath = options.ownInstallRealPath || OWN_INSTALL_REALPATH;
  const config = store.config.load();
  const projectsDir = resolveProjectsDir(config.projectsDir);

  // noCache throughout: this is a one-shot "what's on disk right now" scan
  // (the function's own doc: "it reports what it finds"), never a repeated
  // poll the short TTL cache exists to spare — and a caller that calls it
  // twice in quick succession against a directory it is actively mutating
  // (the real shape of every test here) must see the SECOND call's own
  // reality, not the first call's cached snapshot.
  const dirStat = await projectsAsyncIo.statProjectPathAsync(projectsDir, { noCache: true });
  if (!dirStat.exists) {
    return { detected: [], errors: [] };
  }

  const detected = [];
  const errors = [];

  let entries;
  try {
    entries = await projectsAsyncIo.scanProjectMetadataAsync(projectsDir, { withFileTypes: true, noCache: true });
  } catch (err) {
    return { detected: [], errors: [`Failed to read projects directory: ${err.message}`] };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;

    const dirPath = path.join(projectsDir, entry.name);

    // Skip if already registered — case-insensitive so the filesystem-scan
    // doesn't surface a `Web-API` directory as "unregistered" when DB has
    // `web-api` registered (#221).
    const existing = store.projects.getByNameCaseInsensitive(entry.name);
    if (existing) continue;

    // Two markers say "this directory is a managed project": TangleClaw's own
    // config, and a Prawduct governance directory (a repo can be governed
    // before TC ever registers it).
    const tcConfigStat = await projectsAsyncIo.statProjectPathAsync(path.join(dirPath, '.tangleclaw', 'project.json'), { noCache: true });
    const prawductDirStat = await projectsAsyncIo.statProjectPathAsync(path.join(dirPath, '.prawduct'), { noCache: true });
    const hasTangleclawConfig = tcConfigStat.exists;
    const hasPrawductDir = prawductDirStat.exists;

    if (hasTangleclawConfig || hasPrawductDir) {
      // The running TangleClaw checkout never offers itself (#920 — the other
      // member of the #708 family). The README's install steps put the clone
      // wherever the operator happens to be, which is routinely the folder
      // they then name as their projects directory, and the clone carries both
      // markers — so a scan would hand the tool itself back as a candidate.
      //
      // The harm is what a CALLER would then do with it. #708's own scan fed
      // a pre-checked wizard box that attached the clone as the operator's
      // first project, writing per-project config into it — which dirties the
      // checkout and strands the self-updater behind its dirty-tree guard.
      // This function only reports, and today only tests call it; excluding
      // here means the next caller wired to it cannot reintroduce that, rather
      // than describing damage this function does on its own.
      //
      // Compared by realpath so a symlinked projects directory cannot smuggle
      // the install past a string compare, done only for entries that already
      // matched a marker, so the per-entry cost stays off the common path.
      //
      // Attaching this checkout DELIBERATELY (developing TangleClaw with
      // TangleClaw) stays possible through the normal attach flow, which does
      // not pass through detection.
      let realDirPath;
      try {
        realDirPath = await fs.promises.realpath(dirPath);
      } catch {
        realDirPath = dirPath;
      }
      if (realDirPath === ownInstallRealPath) {
        log.debug('Detection excluded the running install from candidates', {
          path: dirPath, scannedDir: projectsDir
        });
        continue;
      }

      detected.push({
        name: entry.name,
        path: dirPath,
        hasTangleclawConfig
      });
    }
  }

  return { detected, errors };
}

// ── Helpers ──

/**
 * Resolve the projects directory path, expanding ~ to home dir.
 * @param {string} dir - Projects directory (may start with ~)
 * @returns {string}
 */
function resolveProjectsDir(dir) {
  if (dir.startsWith('~')) {
    return path.join(tangleclawHome.userHome(), dir.slice(1));
  }
  return path.resolve(dir);
}

/**
 * Archive a project (soft-delete). Blocks future sync and session launch.
 * @param {string} name - Project name
 * @returns {{ success: boolean, errors: string[] }}
 */
function archiveProject(name) {
  const project = store.projects.getByName(name);
  if (!project) {
    return { success: false, errors: [`Project "${name}" not found`] };
  }
  if (project.archived) {
    return { success: false, errors: [`Project "${name}" is already archived`] };
  }
  // Block if session is active
  const activeSession = store.sessions.getActive(project.id);
  if (activeSession) {
    return { success: false, errors: ['Cannot archive while a session is active'] };
  }
  store.projects.archive(project.id);
  log.info('Project archived', { name, id: project.id });
  return { success: true, errors: [] };
}

/**
 * Unarchive (restore) an archived project.
 * @param {string} name - Project name
 * @param {object} [options]
 * @param {boolean} [options.confirmFreshStart] - Proceed even though the
 *   project's path is missing or looks like an empty TangleClaw-seeded
 *   placeholder (#2401) — the operator has seen the warning and wants to
 *   treat this as a fresh start rather than re-point the path.
 * @returns {{ success: boolean, errors: string[], code?: string }}
 */
function unarchiveProject(name, options = {}) {
  const project = store.projects.getByName(name);
  if (!project) {
    // Archived projects are excluded from default list — search with archived flag
    const allProjects = store.projects.list({ archived: true });
    const found = allProjects.find(p => p.name === name);
    if (!found) {
      return { success: false, errors: [`Project "${name}" not found`] };
    }
    if (options.confirmFreshStart) {
      log.warn('Project unarchive proceeding despite unhealthy path', { name, id: found.id, path: found.path });
    } else {
      const issue = store.checkProjectPathHealth(found.path);
      if (issue) {
        log.warn('Project unarchive refused: unhealthy path', { name, id: found.id, path: found.path, code: issue.code });
        return { success: false, errors: [issue.message], code: issue.code };
      }
    }
    store.projects.unarchive(found.id);
    log.info('Project unarchived', { name, id: found.id });
    return { success: true, errors: [] };
  }
  if (!project.archived) {
    return { success: false, errors: [`Project "${name}" is not archived`] };
  }
  if (options.confirmFreshStart) {
    log.warn('Project unarchive proceeding despite unhealthy path', { name, id: project.id, path: project.path });
  } else {
    const issue = store.checkProjectPathHealth(project.path);
    if (issue) {
      log.warn('Project unarchive refused: unhealthy path', { name, id: project.id, path: project.path, code: issue.code });
      return { success: false, errors: [issue.message], code: issue.code };
    }
  }
  store.projects.unarchive(project.id);
  log.info('Project unarchived', { name, id: project.id });
  return { success: true, errors: [] };
}

/**
 * Migrate a project to V2-plugin governance (#262, C1) — the cohort-aware,
 * session-safe orchestrator over `engines.migrateToPlugin`. `status` is
 * computed transiently on each call (#776 retired the persisted
 * `projects.migration_status` column/property — nothing here is read back
 * from storage):
 *
 * - **Cohort C (non-Claude):** the Claude-only plugin cannot serve it →
 *   `status: 'not-applicable'`, no settings mutation.
 * - **Session-safety:** if the project has a live session (`active`,
 *   via the #347 ownership primitive) the migration **defers** — no mutation,
 *   `status: null`. Never auto-close a session; explicit operator action only.
 * - **Idempotent:** an already-governed project reports `status: 'migrated'`, no write.
 * - **Activation honesty:** on success the status is `migrated` only if the
 *   plugin is installed at machine scope; otherwise `pending-activation` (the
 *   reference is written but a fresh machine still needs `/plugin install`).
 *
 * @param {string} name - Project name
 * @returns {Promise<{ project: object|null, status: string|null, migrated: boolean,
 *   deferred?: boolean, alreadyGoverned?: boolean, reason?: string, error?: string }>}
 */
async function migrateProjectToPlugin(name) {
  const project = store.projects.getByName(name);
  if (!project) {
    return { project: null, status: null, migrated: false, error: `Project "${name}" not found` };
  }

  // Cohort C — non-Claude engines can't run the Claude-only plugin.
  if (project.engineId !== 'claude') {
    return {
      project: await enrichProject(store.projects.get(project.id)),
      status: 'not-applicable',
      migrated: false,
      reason: `engine "${project.engineId}" cannot run the Claude-only V2 plugin`
    };
  }

  // Session-safety — never mutate governance config under a session that
  // might be live. `resolveByProject` returns an ownership object for any
  // `active` DB row, so gate on its computed `.live` flag (a real tmux
  // pane probe for local; db-status for remote) — a stale row whose pane is
  // CONFIRMED gone must NOT falsely defer the migration (same phantom-tab
  // class as #340).
  //
  // `live === null` means the probe could not establish anything, and this is
  // a caller about to ACT, so it takes the opposite branch from the read-only
  // consumers: rewriting governance config out from under a running agent is
  // real damage, while deferring costs a retry. An unknown defers.
  const owner = sessionOwnership.resolveByProject(project.name);
  if (owner && owner.live !== false) {
    const established = owner.live === true;
    // The unknown branch is logged at WARN because it is not the same event as
    // a normal defer: the migration did not run, and the only trace of that
    // (since #776 retired the persisted status) is this log line plus a
    // response body a caller may discard. Without this line the operator sees
    // a migration that silently never happened, with the cause (a wedged
    // tmux) recorded only as an unrelated-looking timeout somewhere further
    // up the log.
    if (established) {
      log.debug('Migration deferred — project has a live session', { project: project.name });
    } else {
      log.warn('Migration deferred — could not establish whether the project has a live session', {
        project: project.name,
        cause: owner.livenessCause || 'unknown',
        incomplete: owner.incomplete || []
      });
    }
    return {
      project: await enrichProject(project),
      status: null,
      migrated: false,
      deferred: true,
      reason: established
        ? 'project has a live session — migrate after it ends (never auto-closed)'
        : `could not establish whether this project has a live session (${owner.livenessCause || 'tmux did not answer'}) — not migrating under a session that might be running`
    };
  }

  // Idempotent — already governed.
  if (engines.isPluginGoverned(project.path)) {
    return {
      project: await enrichProject(store.projects.get(project.id)),
      status: 'migrated',
      migrated: false,
      alreadyGoverned: true
    };
  }

  const result = engines.migrateToPlugin(project.path);
  if (result.error) {
    return {
      project: await enrichProject(project),
      status: null,
      migrated: false,
      error: result.error
    };
  }

  const status = engines.pluginInstalledAtMachineScope() ? 'migrated' : 'pending-activation';
  log.info('Project migrated to V2 plugin (#262)', { project: project.name, status });
  return {
    project: await enrichProject(store.projects.get(project.id)),
    status,
    migrated: true
  };
}

/**
 * Resolve a project by its numeric id, its name, or pass through an
 * already-resolved project record (#1257, Round 3). Accepting a record a
 * caller already holds avoids a second store read when it is resolving
 * several things about the same project in one request.
 *
 * @param {number|string|object} projectOrId - Project id, name, or an
 *   already-resolved project record.
 * @returns {object|null}
 */
function _resolveProjectRecord(projectOrId) {
  if (projectOrId && typeof projectOrId === 'object') return projectOrId;
  if (typeof projectOrId === 'number') return store.projects.get(projectOrId);
  if (typeof projectOrId === 'string') return store.projects.getByName(projectOrId);
  return null;
}

/**
 * The live, project-bound dispatch gate a Builder session calls before
 * fanning a task out to sub-agents (#1257, Round 3, PRR-B's R-Gate HOLD):
 * `subagentParallelization.evaluateSubagentDispatch` is a pure function
 * over `(projectConfig, engineProfile, task)` and was otherwise reachable
 * only from tests and the generated carrier's prose, never from product
 * code. This resolves the project's stored config and its engine profile
 * and hands both to the pure gate, so a Builder needs only a project
 * identifier and a task description, not the plumbing to look either up
 * itself.
 *
 * @param {number|string|object} projectOrId - Project id, name, or an
 *   already-resolved project record.
 * @param {object} task - The task under consideration (`evaluateSubagentTask`'s shape).
 * @param {string} [engineOverride] - An engine id to evaluate against
 *   instead of the project's own stored engine — for a Builder running on
 *   an engine other than the one the project record names (a mid-sprint
 *   engine rebind in progress, say).
 * @returns {{authorized: boolean, reason: string}}
 */
function evaluateProjectSubagentDispatch(projectOrId, task, engineOverride) {
  const project = _resolveProjectRecord(projectOrId);
  if (!project) {
    return { authorized: false, reason: 'no such project' };
  }
  const projectConfig = loadConfigForWrite(project.path);
  const engineProfile = engines.resolveProfile(engineOverride || project.engineId);
  return subagentParallelization.evaluateSubagentDispatch({ projectConfig, engineProfile, task });
}

/**
 * Accept a sub-agent's finding into a project's state (#1257, Round 3) —
 * the project-bound counterpart to `evaluateProjectSubagentDispatch`.
 * Reporting a finding is itself a read, never a write (a sub-agent that
 * writes makes the change directly; it has nothing left to report as a
 * "finding"), so the dispatch check behind this call evaluates the
 * implicit read-only task `{writes: false}` — the same engine-capability
 * and project-authorization gates `evaluateProjectSubagentDispatch` runs,
 * without requiring every call site to restate a task that is always the
 * same shape for this one. Refuses outright, via
 * `subagentParallelization.ingestSubagentFinding`, when the project or
 * engine does not authorize sub-agent work at all.
 *
 * @param {number|string|object} projectOrId - Project id, name, or an
 *   already-resolved project record.
 * @param {*} rawFinding - The sub-agent's raw finding.
 * @param {string} [source] - What produced the finding.
 * @returns {{status: 'hypothesis', finding: *, source: (string|null), verifiedAt: null}|{status: 'refused', reason: string}}
 */
function ingestProjectSubagentFinding(projectOrId, rawFinding, source) {
  const dispatch = evaluateProjectSubagentDispatch(projectOrId, { writes: false });
  return subagentParallelization.ingestSubagentFinding(dispatch, rawFinding, source);
}

module.exports = {
  hashPassword,
  verifyPassword,
  checkDeletePassword,
  migrateProjectToPlugin,
  validateName,
  createProject: _invalidatesProjectLists(createProject),
  evaluateProjectSubagentDispatch,
  ingestProjectSubagentFinding,
  enrichProject,
  listProjects,
  FACTS_CACHE_TTL_MS,
  UNREGISTERED_CACHE_TTL_MS,
  PLUGIN_GOVERNED_CACHE_TTL_MS,
  _resetPluginGovernedCacheForTests,
  MAX_CONCURRENT_FACTS_REFRESHES,
  _resetFactsCache,
  // Exported for tests only: `_resetFactsCache` already calls this, but a
  // test exercising listAllProjects' cache in isolation from the facts cache
  // can reset just this one (#2948).
  _resetUnregisteredCache,
  // Exported for tests only (#3404): lets a test occupy the single
  // concurrency slot directly and observe `_requestUnregisteredWalk`
  // queueing behind it, without needing to fabricate a real stale cache
  // entry through the public API just to get a background task in flight.
  _enqueueFactsRefresh,
  _requestUnregisteredWalk,
  // Exported for tests only (#3517 Round 2): lets a test start a project's
  // facts flight directly, so it can be held in flight across an
  // `updateProject` call to exercise the generation-token race fix, without
  // waiting out `FACTS_CACHE_TTL_MS` to get a real stale-while-revalidate
  // background refresh in flight.
  _startFactsRefresh,
  // The archived list's two limits, and whether a project's facts are held
  // (#4239), so the tests name them.
  _hasCachedFacts: (projectId) => _factsCache.has(projectId),
  ARCHIVED_COLD_AWAITED,
  ARCHIVED_COLD_WAIT_MS,
  // The registered list's bound and the code of a list that went out before
  // its first folder walk (#4319), so the tests name them.
  REGISTERED_COLD_WAIT_MS,
  FIRST_LIST_LIMIT_MS,
  SCAN_PENDING,
  // The order of the facts queue (#4319, the pre-reads of #4326), and the
  // drop of one project's entry an accepted save does, so the tests name them.
  FACTS_READ_SAVED,
  FACTS_READ_LIVE,
  FACTS_READ_COLD,
  FACTS_READ_REFRESH,
  FACTS_REFRESH_MAX_WAIT_MS,
  _invalidateFactsCache,
  _listProjectsWithMeta,
  syncAllProjects,
  listAllProjects,
  // #3515: the snapshot layer's controls and limits.
  invalidateProjectListSnapshots,
  _resetListSnapshots,
  LIST_SNAPSHOT_FRESH_MS,
  LIST_SNAPSHOT_MAX_STALE_MS,
  LIST_SNAPSHOT_MAX_KEYS,
  LIST_ENRICH_CHUNK,
  // Exported for tests: the registry read is a seam so a test can drive the
  // running / established-absent / unreadable answers directly, and
  // `_wrapState` is the mapping from the registry's shape to the card's.
  _internal,
  _wrapState,
  _wrapBlocked,
  // The two card projections, exported so a test can assert that an
  // unestablished wrap state names itself in `incomplete` rather than
  // collapsing into the established `false`.
  _liveSession,
  _unknownSession,
  // Exported for tests: the deadline is what turns a path that never answers
  // into an answered request, and `tcTimedOut` is what lets the caller name the
  // real cause. Both need pinning directly.
  _scanFailureHint,
  scanDirectoryForProjects,
  createProjectsDir,
  attachProject: _invalidatesProjectLists(attachProject),
  decideFolderTrustForExistingFolder,
  ensureOnboardingTrustRule,
  getProject,
  getProjectRow,
  updateProject: _invalidatesProjectLists(updateProject),
  PROJECT_CONFIG_UNREADABLE,
  loadConfigForWrite,
  hiddenLaunchModeRefusal,
  hiddenLaunchModeCreationRefusal,
  RECOVERY_DECISION_NOT_SAVED,
  RECOVERY_DECISION_SAVED_UPDATE_FAILED,
  RECOVERY_FILE_NOT_WRITTEN,
  _PROJECT_UPDATE_VALIDATORS: PROJECT_UPDATE_VALIDATORS,
  intendedEngineAfterUpdate,
  // #758 — the launch-time-only class and its change detector. Exported so the
  // guard DERIVES the roster from the producer instead of restating it: a
  // setting added to the list with no warning path must go red on its own.
  LAUNCH_TIME_ONLY_SETTINGS,
  launchTimeOnlyChanges,
  launchModeAfterUpdate,
  launchModeResetWarning,
  formatLaunchTimeWarnings,
  deleteProject: _invalidatesProjectLists(deleteProject),
  archiveProject: _invalidatesProjectLists(archiveProject),
  unarchiveProject: _invalidatesProjectLists(unarchiveProject),
  detectExistingProjects,
  resolveProjectsDir,
  scanForOrphanHooks,
  repairOrphanHooks: _invalidatesProjectLists(repairOrphanHooks),
  scanForStrandedConfigs,
  // Stranded-config helper (#592) — exposed for direct unit testing
  _findStrandedAncestorConfigs,
  // Version detection helpers (#55) — exposed for direct unit testing
  _detectProjectVersion,
  _detectLiveVersion,
  _writeVersionCacheFile,
  _readVersionCacheFile,
  _readChangelogVersion,
  _readVersionJsonVersion,
  _readPackageJsonVersion,
  // Orphan-hook helpers (#145, chunk 2) — exposed for direct unit testing
  _extractClaudeProjectDirPaths,
  _hookEntryOrphanMissing,
  // Feature Index (#207, chunk 1) — exposed for direct unit testing
  _seedFeatureIndexFile,
  FEATURE_INDEX_FILENAME,
  FEATURE_INDEX_TEMPLATE,
  // Project Map (PIDX #360, #356) — exposed for direct unit testing
  _seedProjectMapFile,
  _listTopLevelDirs,
  _buildProjectMapContent,
  _buildSharedDirsSection,
  _collectProjectGroups,
  // Project Map freshness (PIDX slice 3, #360, #356) — exposed for the
  // wrap-step + direct unit testing
  _refreshProjectMapContent,
  _parseStructureDirs,
  _replaceSectionBody,
  _mergeStructureBody,
  PROJECT_MAP_FILENAME,
  // Async companions (#2864 Ruling A502-W1D-R2) — for callers that are
  // themselves async and would otherwise block the event loop on the sync
  // originals above. `server.js` does not call any of these; it keeps
  // calling the synchronous originals unmodified.
  createProjectAsync: _invalidatesProjectLists(createProjectAsync),
  syncAllProjectsAsync,
  deleteProjectAsync: _invalidatesProjectLists(deleteProjectAsync),
  scanForOrphanHooksAsync,
  repairOrphanHooksAsync: _invalidatesProjectLists(repairOrphanHooksAsync),
  scanForStrandedConfigsAsync,
  _findStrandedAncestorConfigsAsync,
  _classifyHookFilesAsync,
  _hookEntryOrphanMissingAsync
};
