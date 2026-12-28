'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execSync, execFile, spawnSync } = require('node:child_process');
const store = require('./store');
const provenance = require('./provenance');
const primeHookOutput = require('./prime-hook-output');
const { createLogger } = require('./logger');
const { shellWord } = require('./shell-word');
const { wasTimedOut } = require('./exec-timeout');
const rulesChannel = require('./session-rules-channel');
const tcProjectFiles = require('./tangleclaw-project-files');
const { effectiveServerProtocol, effectiveServerPort } = require('./https-setup');
const { tildeHomePath } = require('./project-paths');
const { tcBootstrapLines, planDocsLine, contextReentryLine, controlStateLine, workloadLine } = require('./ecosystem-primer');
const engineErrors = require('./engine-errors');
const engineModels = require('./engine-models');
const { DEFAULT_PROJECT_CONFIG } = require('./project-config');
const managedBlock = require('./managed-block');
const legacyClaudeMd = require('./legacy-claude-md');
const stagedWrite = require('./staged-write');
const aiderTaskContract = require('./aider-task-contract');
const tangleclawHome = require('./tangleclaw-home');
const updateGate = require('./update-gate');

// Staging-name prefix for `_atomicWriteConfigFile`'s sibling temp files,
// distinct from every other `writeAtomic` caller's own prefix (`lib/provenance.js`,
// `lib/uploads-fs.js`, etc.) so one caller's stray-cleanup sweep can never claim
// another's half-written file in a shared project directory.
const ENGINE_CONFIG_STAGING_PREFIX = '.tc-engine-config-';

const log = createLogger('engines');

// Delimiters for the region TangleClaw owns inside a config file it shares with
// another writer. The pair must survive round-tripping through the host format,
// so each syntax uses its own comment form rather than one universal string.
//
// The name is deliberately specific: a generic marker would collide with the
// other writers this mechanism exists to coexist with. `next dev` already writes
// `<!-- BEGIN:nextjs-agent-rules -->` into the same AGENTS.md files, which is
// both the precedent for the pattern and the reason ours has to be namespaced.
const MANAGED_BLOCK_NAME = 'tangleclaw';

// Carrier filenames that belong to a shared, multi-vendor convention: files an
// operator commits and other tools also write. For these the write strategy is
// NOT a free choice — owning the whole file destroys whatever else lives in it —
// so an absent or whole-file strategy is refused at the write, not merely
// asserted about bundled profiles in a test. An operator profile in
// `~/.tangleclaw/engines/` never passes through those tests.
const SHARED_CONVENTION_CARRIERS = ['AGENTS.md', 'GEMINI.md', 'CONVENTIONS.md'];

// The only carriers TangleClaw may write per-checkout identity or a live
// credential into: engine-private files that are conventionally gitignored
// (#1619).
//
// This list is the CONVENTION, and it is no longer what decides. Generation
// asks git for the carrier's real ignored state in the project itself
// (`_carrierIsCommitted`), because TangleClaw's own ignore file says nothing
// about a managed project that tracks its `.codex.yaml` — and for that project
// the list would call a tracked file private and inline the bearer token into
// it. The list answers only where there is no project to ask about, and an
// unrecognised name still resolves to committed.
//
// The direction of that default is the point. A carrier nobody classified
// must fail toward "shared", because the two failure modes are not
// comparable: withholding identity from a private file costs one API call,
// while writing it into a tracked one publishes a project name — or a live
// bearer token — to the repository and to everywhere that repository is
// pushed. `CLAUDE.md` sat on the wrong side of this for exactly that reason,
// classified by an assumption (`.gitignore:85` says the opposite).
const PRIVATE_ENGINE_CARRIERS = ['.codex.yaml', '.aider.conf.yml'];

/**
 * Whether a carrier file is one the operator commits, and so must contain no
 * checkout-specific identity and no live credential (#1619).
 *
 * @param {string|null|undefined} filename - The carrier's basename.
 * @returns {boolean} True unless the file is a known engine-private carrier.
 */
function _isCommittedCarrier(filename) {
  return !PRIVATE_ENGINE_CARRIERS.includes(filename);
}

/**
 * The carrier classification a generator uses: git's answer for this project
 * where there is one, the conventional list otherwise (#1619).
 *
 * A direct unit call passes no project path — git is never ASKED — and that is
 * the only case the list answers. Git failing to ANSWER is different and does
 * not come here: `_carrierIsCommitted` returns committed for it, because a
 * repository whose git is unavailable is still a repository.
 *
 * @param {string|null|undefined} projectPath
 * @param {string} carrierFilename
 * @returns {boolean}
 */
function _carrierCommitted(projectPath, carrierFilename) {
  if (!projectPath) return _isCommittedCarrier(carrierFilename);
  return _carrierIsCommitted(projectPath, carrierFilename);
}

/**
 * Whether THIS project's carrier is one the operator commits — asked of git
 * rather than assumed from a list (#1619, the chunk 04 gate).
 *
 * `_isCommittedCarrier` encodes the conventional case, and the convention is
 * this repo's. A managed project is free to track its own `.codex.yaml`, and
 * for that project the list is simply wrong — it would classify a tracked file
 * as private and keep inlining the live bearer token into it. Only the
 * project's own git can settle it.
 *
 * `git check-ignore` is the question that matters: a file git ignores will
 * never be committed, whatever it is called. Everything else is treated as
 * committed, which keeps the fail-safe direction — an untracked-but-not-ignored
 * file is one `git add` away from being in the repository.
 *
 * When git cannot answer, the carrier is treated as COMMITTED. It used to fall
 * back to the conventional list, and that was wrong for the reason the Architect
 * reproduced: **missing git is not a non-repository**. A project that tracks its
 * own `.codex.yaml` is a repository whose git happens to be unavailable, and the
 * list would call that tracked file private and inline the live token into it —
 * the defect this whole change exists to remove, reachable by breaking PATH.
 *
 * The cost of the safe direction is one API call for a fetch pointer a private
 * carrier did not strictly need. The cost of the other direction is a credential
 * in a repository. Those are not comparable, so an unknown state is not a
 * judgement call.
 *
 * Note git reports a TRACKED file as "not ignored" even when a rule would
 * otherwise match it — ignore rules do not apply to tracked files — so the
 * tracked-and-ignored carrier lands on `committed` through the status-1 branch,
 * verified rather than assumed.
 *
 * @param {string|null|undefined} projectPath - The project root.
 * @param {string|null|undefined} filename - The carrier's basename.
 * @returns {boolean} False ONLY when git positively says this project ignores it.
 */
function _carrierIsCommitted(projectPath, filename) {
  if (!projectPath || !filename) return _isCommittedCarrier(filename);
  let status = null;
  try {
    // exit 0 = ignored, 1 = not ignored, anything else = we did not learn.
    status = _internal.checkIgnore(projectPath, filename);
  } catch (err) {
    log.warn('Could not ask git whether the carrier is ignored; treating it as committed', {
      projectPath, filename, error: err.message
    });
    return true;
  }
  if (status === 0) return false;
  if (status === 1) return true;
  // Git did not answer (timeout, or a non-zero status that is neither verdict).
  // Said out loud, because silence here is how a broken PATH would quietly
  // decide a carrier's classification — the exact failure shape this issue
  // documents on this very host.
  log.warn('git could not classify the carrier; treating it as committed', {
    projectPath, filename, status
  });
  return true;
}
const MANAGED_BLOCK_COMMENT_FORMS = {
  markdown: (text) => `<!-- ${text} -->`,
  yaml: (text) => `# ${text}`,
  toml: (text) => `# ${text}`
};

/**
 * Resolve the begin/end markers delimiting TangleClaw's managed region for a
 * config syntax.
 *
 * @param {string} syntax - `configFormat.syntax` (markdown, yaml, toml)
 * @returns {{begin: string, end: string}|null} Markers, or null when the syntax
 *   has no comment form this mechanism knows how to write. Null is a refusal,
 *   not a default: guessing a comment form would corrupt the host file.
 */
function _managedBlockMarkers(syntax) {
  const comment = MANAGED_BLOCK_COMMENT_FORMS[syntax];
  if (!comment) return null;
  return {
    begin: comment(`BEGIN:${MANAGED_BLOCK_NAME}`),
    end: comment(`END:${MANAGED_BLOCK_NAME}`)
  };
}

/**
 * Warn — never repair — when a governed carrier still holds legacy sections
 * its managed block duplicates (#1911). A matching heading does not prove the
 * operator left the body alone, so removal needs the operator's approval of a
 * previewed plan (`scripts/repair-governed-claude-md.js`).
 * @param {string} text - The carrier as just written.
 * @param {string} configFilePath
 * @param {string} projectPath
 * @param {string} syntax
 * @returns {void}
 */
function _reportLegacyDuplicates(text, configFilePath, projectPath, syntax) {
  const analysis = analyzeGovernedCarrier(text, syntax);
  const preview = legacyClaudeMd.repairCommand(projectPath);
  if (analysis.refused) {
    log.warn('governed carrier holds legacy TangleClaw content that cannot be bounded — left as is (#1911)', {
      configFilePath, reason: analysis.refused
    });
  } else if (analysis.eligible && analysis.candidates.length > 0) {
    log.warn('governed carrier duplicates TangleClaw operational sections above the Prawduct anchor — left as is (#1911)', {
      configFilePath, candidates: analysis.candidates.length, howToInvestigate: `preview a repair with: ${preview}`
    });
  }
}

/**
 * Analyze a governed carrier for the legacy whole-file sections its managed
 * block now duplicates (#1911). Read-only; see lib/legacy-claude-md.js.
 * @param {string} text - The carrier's contents.
 * @param {string} [syntax='markdown'] - The carrier's managed-block syntax.
 * @returns {object} The `analyzeLegacyCarrier` result.
 */
function analyzeGovernedCarrier(text, syntax = 'markdown') {
  return legacyClaudeMd.analyzeLegacyCarrier(text, legacyCarrierContext(syntax));
}

/**
 * The context lib/legacy-claude-md.js needs: marker lines and header forms.
 * @param {string} [syntax='markdown']
 * @returns {{markers: {begin: string, end: string}, headerMark: string, generatedHeader: string}}
 */
function legacyCarrierContext(syntax = 'markdown') {
  return { markers: _managedBlockMarkers(syntax), headerMark: GENERATED_HEADER_MARK, generatedHeader: CLAUDE_MD_GENERATED_HEADER };
}

/**
 * Demote every top-level markdown heading to `##`, leaving fenced code blocks
 * untouched.
 *
 * The block lands inside a document whose other sections belong to the operator
 * and to tools like `next dev`, so it must not introduce a second H1 — but a
 * `#` inside a fence is a shell comment, not a heading.
 *
 * @param {string} body - Composed markdown body
 * @returns {string} The body with prose-level H1s demoted
 */
function _demoteTopLevelHeadings(body) {
  let inFence = false;
  return body.split('\n').map((line) => {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; return line; }
    if (inFence) return line;
    return line.replace(/^# (?!#)/, '## ');
  }).join('\n');
}

/**
 * Read back the body currently inside the managed markers.
 *
 * @param {string} text - File contents
 * @param {string} syntax - `configFormat.syntax`
 * @returns {string|null} The body between the markers, or null when the file
 *   carries no complete pair (no block yet, or a malformed one).
 */
function _extractManagedBlock(text, syntax) {
  const markers = _managedBlockMarkers(syntax);
  if (!markers) return null;
  return managedBlock.extractManagedBlock(text, markers);
}

/**
 * Splice TangleClaw's generated content into an engine config file that another
 * writer also owns, touching only the region between our markers.
 *
 * The syntax-aware half of the managed-block mechanism: it resolves the comment
 * form for the host format, keeps the composed body from introducing a second
 * H1, and names the engine-side sources a stray marker literal can arrive from.
 * The splice itself — and, crucially, what a marker set means — lives in
 * `lib/managed-block.js`, shared with the wrap pipeline's priming roll so the
 * two cannot drift into different answers again. Only exactly-one-of-each or
 * none-of-either is actionable there; a misordered pair is repaired, and every
 * other count is refused, because a marker literal is not proof the marker is
 * ours.
 *
 * @param {string} existing - Current file contents
 * @param {string} blockBody - Generated content to place inside the markers
 * @param {string} syntax - `configFormat.syntax`, selecting the comment form
 * @returns {{merged: string|null, error: string|null, repaired: boolean}}
 *   `merged` is the full new file contents; `error` is set instead when the
 *   splice cannot be attempted, and then nothing should be written. `repaired`
 *   flags a rewrite outside the managed region, which the caller reports.
 */
function _mergeManagedBlock(existing, blockBody, syntax) {
  const markers = _managedBlockMarkers(syntax);
  if (!markers) {
    return { merged: null, error: `no managed-block comment form for syntax '${syntax}'`, repaired: false };
  }

  // The block lands inside a document whose other sections belong to the
  // operator and to tools like `next dev`, so it must not introduce a second
  // H1. The generator's own header is already demoted, but the injected
  // global-rules body opens with its own `# Global Rules`, so demote every
  // top-level heading in the composed body rather than trusting the header
  // alone — the previous fix addressed the one site it could see.
  // Demote only real headings. The composed body splices porthub-guide.md and
  // shared-docs-guide.md verbatim, and those carry `# …` SHELL COMMENTS inside
  // fenced code blocks; a blanket regex rewrote them to `## …` in every
  // generated file. Track fence state so the pass edits prose, not code.
  const demoted = syntax === 'markdown' ? _demoteTopLevelHeadings(blockBody) : blockBody;

  return managedBlock.spliceManagedBlock(existing, demoted, markers, {
    bodySourceHint: 'check global-rules.md and any injected shared document'
  });
}

/** The header sentence every whole-file generator writes; the retire path detects it (#858). */
const GENERATED_HEADER_MARK = 'Generated by TangleClaw';
// The exact header the whole-file CLAUDE.md generator writes. A governed
// carrier that still opens with it holds that generator's legacy output (#1911).
const CLAUDE_MD_GENERATED_HEADER = `# CLAUDE.md — ${GENERATED_HEADER_MARK}`;

/** The sentence that marks a config file as no longer regenerated (#858). */
const INACTIVE_CONFIG_MARK = 'TangleClaw: INACTIVE engine config';

/**
 * SHA-256 digest of the canonical global rules document (#3453).
 *
 * The one derivation every carrier header and `tc start` receipt stamps, so a
 * carrier regenerated under an older rule set, or a session launched before
 * an edit landed, is mechanically detectable rather than a matter of memory.
 * `lib/launch-sequence.js#buildSourceManifest` reads this same function
 * (`require('./engines').globalRulesDigest()`) for its own `globalRulesHash`
 * field rather than hashing the document a second way — two derivations of
 * "did the global rules change" is how one of them quietly drifts.
 * @returns {string} Full 64-character hex digest.
 */
function globalRulesDigest() {
  // Defensive, not merely tidy: carrier generation already tolerates an
  // unreadable global-rules document (`_getRulesContent` catches its own
  // load and renders `null`) — a digest helper called from the SAME
  // generators must not be the one unprotected read that turns a tolerated
  // failure into a thrown one.
  let text = '';
  try {
    text = String(store.globalRules.load() || '');
  } catch (err) {
    log.warn('Could not load global rules to compute their digest — hashing empty', { error: err.message });
  }
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * The short form of {@link globalRulesDigest} stamped into a carrier header —
 * long enough to tell two edits apart in practice, short enough to read on a
 * single header line.
 * @returns {string} First 12 hex characters of the full digest.
 */
function globalRulesDigestShort() {
  return globalRulesDigest().slice(0, 12);
}

/**
 * The comment line stamped into a generated carrier naming the digest it was
 * built from, in the comment form its own syntax uses (`MANAGED_BLOCK_COMMENT_FORMS`)
 * so it parses as a comment in every carrier format rather than only markdown's.
 * @param {string} [syntax='markdown'] - `configFormat.syntax` for the carrier.
 * @returns {string}
 */
function _globalRulesDigestLine(syntax = 'markdown') {
  const comment = MANAGED_BLOCK_COMMENT_FORMS[syntax] || MANAGED_BLOCK_COMMENT_FORMS.markdown;
  return comment(`global-rules-digest: ${globalRulesDigestShort()}`);
}

/**
 * Codex CLI's documented truncation limit for `AGENTS.md`: a file at or past
 * this byte size is cut off and the rest of the rules never reach the model,
 * silently (#3453). `AGENTS.md` is a shared-convention carrier other tools
 * also read regardless of which engine TangleClaw has configured for a
 * project, so the guard applies whenever this module writes one, not only
 * when Codex is the active engine.
 */
const AGENTS_MD_CODEX_BYTE_LIMIT = 32768;

/**
 * Warn when a generated `AGENTS.md` carrier is at or past Codex's truncation
 * limit, so rules are never silently dropped (#3453).
 * @param {string} content - The fully-rendered carrier content.
 * @param {string} projectName - For the log line; may be undefined for a
 *   direct/preview call with no project.
 * @returns {{overBudget: boolean, bytes: number, limit: number}} Structured
 *   result a caller can also surface as a UI advisory.
 */
function checkAgentsMdByteBudget(content, projectName) {
  const bytes = Buffer.byteLength(content, 'utf8');
  const overBudget = bytes >= AGENTS_MD_CODEX_BYTE_LIMIT;
  if (overBudget) {
    log.warn('Generated AGENTS.md is at or past Codex CLI\'s 32,768-byte truncation limit — rules past that '
      + 'point are silently dropped for any tool reading this file', {
      project: projectName, bytes, limit: AGENTS_MD_CODEX_BYTE_LIMIT
    });
  }
  return { overBudget, bytes, limit: AGENTS_MD_CODEX_BYTE_LIMIT };
}

/**
 * The legacy per-install global rules file the #240 canonical-source model
 * retired (`lib/store.js` BUNDLED_GLOBAL_RULES comment). Its presence beside
 * the canonical `data/global-rules.md` is stale state from before that
 * model landed, never read by production code, but silently misleading to a
 * human inspecting the install.
 * @returns {string} Absolute path.
 */
function _legacyGlobalRulesPath() {
  return path.join(tangleclawHome.baseDir(), 'global-rules.md');
}

/**
 * Warn once per call site if the legacy per-install global rules file still
 * exists beside the canonical one (#3453). Cheap existence check; safe to
 * call on every carrier generation.
 * @returns {boolean} Whether the legacy file was found.
 */
function _maybeWarnLegacyGlobalRulesFile() {
  const legacyPath = _legacyGlobalRulesPath();
  let exists = false;
  try {
    exists = fs.existsSync(legacyPath);
  } catch (err) {
    log.warn('Could not check for the legacy global-rules file', { legacyPath, error: err.message });
    return false;
  }
  if (exists) {
    log.warn('A stale legacy global-rules file exists beside the canonical source — it is never read; '
      + 'the canonical rules live in data/global-rules.md', { legacyPath });
  }
  return exists;
}

/**
 * Today's date from LOCAL components — a UTC timestamp read after ~17:00
 * Pacific is already tomorrow, and a notice dated tomorrow mis-correlates
 * against git log and the session ledger.
 * @returns {string} YYYY-MM-DD
 */
function _localDate() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * The inactive notice for a retired config file, in the file's own comment
 * form (the same forms the managed-block markers use) so it parses wherever
 * the engine would have read it.
 * @param {string} previousEngineId - The engine this file belonged to.
 * @param {string} activeEngineId - The engine now live.
 * @param {string|null} activeFile - The live engine's config filename.
 * @param {string} syntax - `configFormat.syntax` of the retired file.
 * @returns {string|null} Notice text, or null when the syntax has no comment form.
 */
function _inactiveNotice(previousEngineId, activeEngineId, activeFile, syntax) {
  const comment = MANAGED_BLOCK_COMMENT_FORMS[syntax];
  if (!comment) return null;
  const sentences = [
    `${INACTIVE_CONFIG_MARK} — this project's engine switched from ${previousEngineId} to ${activeEngineId} on ${_localDate()}.`,
    activeFile ? `The live config is ${activeFile}.` : `The ${activeEngineId} engine has no config file.`,
    'TangleClaw no longer regenerates this file; nothing here governs sessions.',
    `Switching back to ${previousEngineId} regenerates it.`
  ];
  if (syntax === 'markdown') {
    return [comment(INACTIVE_CONFIG_MARK), `# ${sentences[0]}`, '', ...sentences.slice(1)].join('\n');
  }
  return sentences.map((line) => comment(line)).join('\n');
}

/**
 * Write `content` to `targetPath` atomically, refusing up front when an
 * existing target is read-only (#1291).
 *
 * A direct `fs.writeFileSync` truncates the target before the new bytes
 * land, so a crash or `ENOSPC` mid-write destroys whatever was there —
 * including another writer's content in a co-owned carrier like `AGENTS.md`.
 * The temp-file-then-rename mechanics that prevent that are `lib/staged-
 * write.js`'s `writeAtomic`, shared with `lib/provenance.js` and others
 * rather than reimplemented here — one staging-name scheme (pid + random
 * bytes) and one stray-cleanup sweep to keep right.
 *
 * `writeAtomic` has no read-only check of its own: a rename replaces a
 * read-only file as readily as a writable one, so that check is this
 * function's own addition, run BEFORE any temp file exists, two ways —
 * `fs.accessSync(W_OK)` (so ACLs/immutable flags still refuse) AND the raw
 * mode's write bit (so a root or container run, which `accessSync` lets
 * through regardless of mode, still respects `chmod 0o444`). Skipping it
 * would make every caller here start silently overwriting a file the
 * operator deliberately protected — the exact contract
 * `test/engine-switch-retires-config.test.js` pins against a `chmod 0o444`
 * target.
 *
 * `writeAtomic` also doesn't preserve the destination's existing mode (its
 * temp file is created with the process default): the mode is read before
 * the write and restored with `fs.chmodSync` after the rename lands.
 *
 * Nor does it know about symlinks: `fs.renameSync` on a symlinked `targetPath`
 * does not follow the link — it deletes the link and puts the new file where
 * the link was, severing an operator-managed carrier that was deliberately a
 * symlink (shared across checkouts, say) while leaving its true referent
 * holding stale content. `_resolveWriteTarget` is run first so every check and
 * the write itself land on the REFERENT, leaving the symlink at `targetPath`
 * itself untouched.
 *
 * @param {string} targetPath - Absolute path to the file being written.
 * @param {string} content - The full content to write.
 * @returns {void}
 * @throws {Error} `EACCES` when an existing target (or a symlink's referent)
 *   is not writable; whatever `writeAtomic` itself raises otherwise (e.g.
 *   `ENOSPC`) — its own temp file is removed on that path, so a failure never
 *   leaves a dangling staging file in the project directory.
 */
function _atomicWriteConfigFile(targetPath, content) {
  const writeTarget = _resolveWriteTarget(targetPath);
  let existingMode = null;
  try {
    const stat = fs.statSync(writeTarget);
    existingMode = stat.mode & 0o777;
    let writable = true;
    try {
      fs.accessSync(writeTarget, fs.constants.W_OK);
    } catch {
      writable = false;
    }
    if (!writable || (stat.mode & 0o222) === 0) {
      const err = new Error(`${targetPath} is read-only`);
      err.code = 'EACCES';
      throw err;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  stagedWrite.writeAtomic(writeTarget, content, ENGINE_CONFIG_STAGING_PREFIX);
  if (existingMode !== null) fs.chmodSync(writeTarget, existingMode);
}

/**
 * Resolve the real file `_atomicWriteConfigFile` must read/check/write: itself,
 * unless `targetPath` is a symlink (or a chain of them), in which case the
 * final referent.
 *
 * Walked ONE HOP AT A TIME with `lstatSync`/`readlinkSync` rather than handed
 * to `fs.realpathSync` — `realpathSync` resolves a full chain to a real file
 * in one call, but throws `ENOENT` on a DANGLING chain (one whose final
 * referent does not exist yet) with no way to tell how many hops it already
 * resolved. A single-hop fallback for that case (an earlier version of this
 * function) left every INTERMEDIATE link in a multi-hop dangling chain
 * unresolved, so `_atomicWriteConfigFile`'s rename-based write landed on an
 * intermediate symlink itself rather than its referent — severing it exactly
 * the way a direct write to `targetPath` would have, just one hop downstream
 * (#1291 R-Gate round 2). Walking hop by hop instead means every link in the
 * chain, dangling or not, is followed rather than written through: the write
 * always lands on the final non-symlink path, which the plain `writeFileSync`
 * this replaces would also have followed and created there.
 *
 * `seen` guards a symlink CYCLE (`a -> b -> a`): `fs.realpathSync` would
 * itself detect one and throw `ELOOP`, and an unbounded walk here must do the
 * same rather than loop forever.
 *
 * @param {string} targetPath - The path the caller was asked to write.
 * @returns {string} `targetPath` itself, or the final referent at the end of
 *   its symlink chain (which may not exist yet).
 * @throws {Error} `ELOOP` on a symlink cycle; whatever `lstatSync`/
 *   `readlinkSync` raise otherwise (permission errors on an intermediate hop).
 */
function _resolveWriteTarget(targetPath) {
  const seen = new Set();
  let current = targetPath;
  for (;;) {
    let lst;
    try {
      lst = fs.lstatSync(current);
    } catch (err) {
      if (err.code === 'ENOENT') return current; // nothing here yet — write it directly
      throw err;
    }
    if (!lst.isSymbolicLink()) return current; // a real file (or dir) — this is the write target
    if (seen.has(current)) {
      const err = new Error(`${targetPath}: symlink cycle detected while resolving the write target`);
      err.code = 'ELOOP';
      throw err;
    }
    seen.add(current);
    const referent = fs.readlinkSync(current);
    current = path.isAbsolute(referent) ? referent : path.join(path.dirname(current), referent);
  }
}

/**
 * Retire the previous engine's config file after an engine switch (#858).
 *
 * `generateConfig` writes only the ACTIVE engine's file, so after a switch the
 * previous engine's file stayed on disk unmarked — indistinguishable from a
 * live one, read by convention (`CLAUDE.md` especially), and steadily wrong as
 * the rules moved on. Same failure shape `syncEngineHooks` already clears for
 * a stale hooks block; same answer: what is no longer authoritative says so.
 *
 * Marks, never deletes, and only what TangleClaw wrote: a managed block is
 * replaced by the notice (content outside the markers is the operator's and
 * stays), a whole-file config that carries `GENERATED_HEADER_MARK` is replaced
 * by the notice, and anything else — a hand-written file, a plugin-owned
 * `CLAUDE.md` — is left alone with the reason stated. Switching back
 * regenerates through `writeEngineConfig`, which treats the notice as its own
 * content, not as operator drift.
 *
 * Two shapes of `retired: false`: a deliberate skip carries `reason` only; a
 * FAILURE (unreadable, unwritable, a refused merge) also carries `error`, so
 * the caller can log it at warn — a file left as live canon by accident is
 * the #858 defect, not a choice.
 *
 * @param {string} projectPath - Absolute project root.
 * @param {string} previousEngineId - The engine being switched away from.
 * @param {string} activeEngineId - The engine being switched to.
 * @returns {{retired: boolean, file: (string|null), reason: string, error: (string|null)}}
 */
function retireInactiveEngineConfig(projectPath, previousEngineId, activeEngineId) {
  const skip = (file, reason) => ({ retired: false, file, reason, error: null });
  const failed = (file, reason, error) => ({ retired: false, file, reason, error });
  const prev = store.engines.get(previousEngineId);
  const next = store.engines.get(activeEngineId);
  if (!prev || !prev.configFormat || !prev.configFormat.filename) {
    return skip(null, `engine ${previousEngineId} has no config file`);
  }
  const filename = prev.configFormat.filename;
  const file = path.join(projectPath, filename);
  const activeFile = next && next.configFormat && next.configFormat.filename ? next.configFormat.filename : null;
  if (activeFile === filename) return skip(file, 'both engines share one config file — the active engine regenerates it');
  if (!fs.existsSync(file)) return skip(file, 'no config file on disk');
  if (previousEngineId === 'claude' && isPluginGoverned(projectPath)) {
    return skip(file, 'plugin-governed: the file is the plugin\'s; TangleClaw writes only an operational block there (#1021)');
  }
  let existing;
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return failed(file, 'could not read it', err.message);
  }
  if (existing.includes(INACTIVE_CONFIG_MARK)) return skip(file, 'already marked inactive');
  const syntax = prev.configFormat.syntax;
  const notice = _inactiveNotice(previousEngineId, activeEngineId, activeFile, syntax);
  if (!notice) return skip(file, `no comment form for syntax '${syntax}' — left alone`);
  // Ownership is one question, asked in one place. Testing for BOTH markers
  // read a carrier with a single unmatched one as marker-free, and control then
  // fell through to a whole-file write of the notice — destroying the operator's
  // content in the very file the managed block exists to share — or to a skip
  // whose stated reason ("no managed markers") was untrue of that file, leaving
  // the superseded config live as canon. A file with any marker goes to the
  // merge, which refuses what it cannot read and says so.
  const markers = _managedBlockMarkers(syntax);
  if (markers && managedBlock.hasManagedMarkers(existing, markers)) {
    const { merged, error, repaired } = _mergeManagedBlock(existing, notice, syntax);
    if (error) return failed(file, 'managed-block merge refused', error);
    if (repaired) {
      log.warn('managed-block markers were repaired while retiring the previous engine config', {
        file,
        howToInvestigate: 'the file\'s BEGIN/END:tangleclaw markers were out of order; they have been '
          + 'rewritten as one block and the text that sat between them kept below it'
      });
    }
    try {
      _atomicWriteConfigFile(file, merged);
    } catch (err) {
      return failed(file, 'could not write it', err.message);
    }
    return { retired: true, file, reason: 'managed block replaced by the inactive notice; content outside the markers kept', error: null };
  }
  if (existing.split('\n').slice(0, 3).some((line) => line.includes(GENERATED_HEADER_MARK))) {
    try {
      _atomicWriteConfigFile(file, `${notice}\n`);
    } catch (err) {
      return failed(file, 'could not write it', err.message);
    }
    return { retired: true, file, reason: 'generated file replaced by the inactive notice', error: null };
  }
  return skip(file, 'not TangleClaw-written (no generated header, no managed markers) — left alone');
}


/**
 * Detect which engines are available on the system.
 * Checks each engine profile's detection config.
 * Uses whatever PATH `refreshDetectionPath` last resolved; it does not resolve
 * one itself, so calling this never spawns a login shell.
 * @param {object} [options] - Options, forwarded to each `detectEngine`.
 * @param {boolean} [options.fresh] - Probe now rather than trusting the cache.
 * @returns {{ id: string, available: boolean, path: string|null }[]}
 */
function detect(options = {}) {
  const profiles = store.engines.list();
  const results = [];
  for (const profile of profiles) {
    const result = detectEngine(profile, options);
    results.push(result);
    if (result.available) {
      log.debug('Engine detected', { id: profile.id, path: result.path });
    }
  }

  return results;
}

/**
 * Detect availability of a single engine.
 *
 * Answers from a short-lived cache by default (see `DETECTION_TTL_MS`), because
 * the expensive caller is a poll asking the same question about the same machine
 * once per project. `{ fresh: true }` is for the callers where a stale answer
 * has a cost the poll does not have: a LAUNCH GATE refusing to start a session
 * because a minute-old probe said the binary was missing tells an operator who
 * just installed it that it is not there. A button press can afford a probe; a
 * ten-second poll across a fleet cannot.
 *
 * @param {object} profile - Engine profile object
 * @param {object} [options] - Options.
 * @param {boolean} [options.fresh] - Probe now rather than trusting the cache.
 *   The answer is still cached for everyone else.
 * @returns {{ id: string, available: boolean, path: string|null }}
 */
function detectEngine(profile, options = {}) {
  if (!profile || !profile.detection) {
    return { id: profile ? profile.id : 'unknown', available: false, path: null };
  }

  const { strategy, target } = profile.detection;

  switch (strategy) {
    case 'which':
      return _detectWhich(profile.id, target, options);
    case 'path':
      return _detectPath(profile.id, target, options);
    default:
      log.warn('Unknown detection strategy', { id: profile.id, strategy });
      return { id: profile.id, available: false, path: null };
  }
}

/**
 * Detect availability of a single engine without blocking the event loop.
 *
 * The form `enrichProject` uses: it runs per project on the ten-second poll, so
 * a probe there stops every other route for as long as it takes. Shares one
 * cache with `detectEngine`, so whichever asks first pays and the other does not.
 *
 * The `path` strategy has no async form — see `_detectPath` for why making it
 * one would move a hang rather than remove it. It still honours `fresh`; only
 * `execFn` and `timeout`, which describe a subprocess, mean nothing to it.
 *
 * @param {object} profile - Engine profile object
 * @param {object} [options] - Options, forwarded to whichever probe runs.
 * @param {boolean} [options.fresh] - Probe now rather than trusting the cache.
 *   For gates; see `detectEngine` for why a gate must not remember.
 * @param {Function} [options.execFn] - Injected `execFile` (tests).
 * @param {number} [options.timeout] - Milliseconds before the probe is killed.
 * @returns {Promise<{ id: string, available: boolean, path: string|null }>}
 */
async function detectEngineAsync(profile, options = {}) {
  if (!profile || !profile.detection) {
    return { id: profile ? profile.id : 'unknown', available: false, path: null };
  }

  const { strategy, target } = profile.detection;

  switch (strategy) {
    case 'which':
      return _detectWhichAsync(profile.id, target, options);
    case 'path':
      // `options` forwarded here too, even though this arm has no async form and
      // ignores `execFn`/`timeout`: `fresh` is meaningful for it, and an option
      // a function accepts and silently drops on ONE branch is worse than one it
      // never took — the call site reads as asking for a fresh probe and gets a
      // cached answer.
      return _detectPath(profile.id, target, options);
    default:
      log.warn('Unknown detection strategy', { id: profile.id, strategy });
      return { id: profile.id, available: false, path: null };
  }
}

// The operator's real PATH, resolved once and reused for every engine probe.
// Null until asked for; see `_detectionPath`.
let _loginPathCache = null;
// Did a login shell actually answer for the cached PATH? False means detection
// looked only where launchd could see, which is the difference between "not
// installed" and "we could not look" — and that difference now decides whether
// an operator can finish setup at all.
let _loginProbeSucceeded = false;
// Whether a probe has been ATTEMPTED for the current cache generation, which is
// not the same as whether one succeeded. Without the distinction, "re-probe when
// nothing was found and no shell has answered" re-probes on EVERY request for
// any operator whose shell cannot answer — the people most likely to be sitting
// on the engine step pressing buttons.
let _loginProbeAttempted = false;

// Markers around the PATH the probe shell prints. An interactive rc file is
// someone else's code and routinely writes to stdout — a version notice, a
// prompt framework, a "you have mail" — so taking the whole of stdout as the
// answer yields a PATH with a banner glued to it. Only what sits between these
// counts.
const SHELL_PATH_START = '__TC_PATH_START__';
const SHELL_PATH_END = '__TC_PATH_END__';

/**
 * Ask one shell, invoked with `flags`, what the operator's PATH is.
 *
 * @param {string} shell - Absolute path to the shell binary.
 * @param {string} flags - Invocation flags, e.g. `-lic`.
 * @returns {Promise<string>} The PATH it reported, or `''` if it did not answer usably.
 */
function _probeShellPath(shell, flags) {
  return new Promise((resolve) => {
    // ASYNC, because this is the expensive half: it runs the operator's own
    // profile, which is unbounded work someone else wrote and may block. Run
    // synchronously inside a request handler it would be this branch's own
    // defect — a route that stops the event loop for as long as somebody's
    // shell takes to start.
    execFile(
      shell,
      [flags, `printf "${SHELL_PATH_START}%s${SHELL_PATH_END}" "$PATH"`],
      { timeout: 6000, encoding: 'utf8' },
      (err, stdout) => {
        if (err && !stdout) return resolve('');
        const out = String(stdout || '');
        const start = out.indexOf(SHELL_PATH_START);
        const end = out.indexOf(SHELL_PATH_END);
        if (start === -1 || end === -1 || end < start) return resolve('');
        resolve(out.slice(start + SHELL_PATH_START.length, end).trim());
      }
    );
  });
}

/**
 * The PATH to look for engine binaries on: the operator's login PATH merged
 * with this process's own.
 *
 * The server runs under launchd, whose PATH is `/usr/bin:/bin:/usr/sbin:/sbin`
 * and nothing else. Every common way to install an engine CLI puts it somewhere
 * else — npm-global, nvm, volta, Homebrew's `/opt/homebrew/bin`, `~/.local/bin`
 * — so `which` in this process answers "not installed" about binaries the
 * operator can run by name in their own terminal (#346). Setup now REFUSES to
 * finish with no engine, which turns that wrong answer from a cosmetic label
 * into a door the operator cannot open, so the probe has to look where they
 * actually installed it.
 *
 * MERGED, never replaced. Anything findable today must stay findable: a login
 * shell that returns a narrower PATH than launchd's — or nothing at all — may
 * only ADD candidates, never remove them.
 *
 * One login shell per cycle, not one per engine: a login shell sources the
 * operator's profile, which is unbounded work someone else wrote, and doing it
 * per profile multiplies whatever that costs by the number of engines.
 *
 * @returns {string} A PATH value; never empty, since it always contains this
 *   process's own.
 */
function _detectionPath() {
  if (_loginPathCache !== null) return _loginPathCache;
  // Nobody has resolved it yet. Answer with what this process can see rather
  // than spawning a shell from a synchronous accessor — detection then behaves
  // exactly as it did before any of this existed, which is a worse answer but
  // never a slower request.
  return process.env.PATH || '';
}

/**
 * Resolve the operator's login PATH and cache it. ASYNC and awaited off the
 * request path — at boot, and by the wizard's explicit "Check again".
 *
 * @returns {Promise<{path: string, probed: boolean}>} `probed` is false when no
 *   shell answered: the caller then knows its detection results mean "we could
 *   not look properly", not "it is not installed".
 */
async function refreshDetectionPath() {
  // #737 — "Check again" is an explicit operator ask for current state, so
  // force a bundled-engines re-sync here too, not just a PATH re-probe: a
  // release update that landed new/changed `data/engines/*.json` since boot
  // should be visible the moment the operator asks to refresh.
  store.engines.syncBundled();
  const ownPath = process.env.PATH || '';
  const shell = process.env.SHELL || '/bin/zsh';
  // Interactive-login FIRST. `-l` alone sources the login profile
  // (`.zprofile`/`.profile`), but zsh reads `.zshrc` only for INTERACTIVE
  // shells — and `.zshrc` is where most people's PATH edits actually live.
  // Measured on this machine: `-lc` found the engines under ~/.local/bin and
  // missed the one under ~/.npm-global/bin; the difference was entirely
  // `.zshrc`. `-lc` stays as the fallback for a setup where the interactive rc
  // fails or hangs.
  const loginPath = (await _probeShellPath(shell, '-lic')) || (await _probeShellPath(shell, '-lc'));

  const seen = new Set();
  const merged = [];
  for (const entry of `${loginPath}:${ownPath}`.split(':')) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    merged.push(entry);
  }
  _loginPathCache = merged.join(':');
  _loginProbeSucceeded = loginPath !== '';
  _loginProbeAttempted = true;
  // A newly resolved PATH changes what is findable, and this is the path the
  // wizard's "Check again" takes — so results probed against the OLD PATH must
  // not survive it. See `_clearDetectionResults`.
  _clearDetectionResults();
  if (!_loginProbeSucceeded) {
    log.warn('Could not read the login shell PATH — engine detection can only see the '
      + 'server\'s own PATH, so an installed engine may be reported as missing', {
      shell,
      howToInvestigate: 'Run `' + shell + ' -lic \'echo $PATH\'` yourself. A shell that '
        + 'blocks on a prompt, or a profile that fails, produces this.'
    });
  }
  return { path: _loginPathCache, probed: _loginProbeSucceeded };
}

/**
 * Did a login shell actually answer for the PATH detection is using?
 *
 * False means detection looked only where launchd can see, so a "not installed"
 * result is a guess rather than a finding.
 * @returns {boolean}
 */
function detectionWasProbed() {
  return _loginProbeSucceeded;
}

/**
 * Has a login-PATH probe been attempted since the cache was last cleared?
 *
 * Distinct from `detectionWasProbed`, which asks whether one SUCCEEDED. A
 * caller deciding "should I probe before answering?" wants this one: keyed on
 * success it would re-probe on every request for exactly the operators whose
 * shell cannot answer.
 * @returns {boolean}
 */
function detectionProbeAttempted() {
  return _loginProbeAttempted;
}

/**
 * What the last look for an engine found, however long ago, without looking again.
 * @param {object} profile - Engine profile
 * @returns {boolean|null} null when nobody has looked yet
 */
function lastKnownAvailability(profile) {
  const { strategy, target } = (profile && profile.detection) || {};
  const known = _lastDetections.get(_detectionKey(strategy, target));
  return known === undefined ? null : known;
}

/**
 * Forget the resolved login PATH so the next probe re-reads it.
 * @returns {void}
 */
function resetDetectionCache() {
  _loginPathCache = null;
  _loginProbeSucceeded = false;
  _loginProbeAttempted = false;
  _clearDetectionResults();
}

// An engine profile's detection target is a command NAME, and it is interpolated
// into a shell command below. Profiles are operator-authored and can be added
// through the API, so the shape is enforced rather than trusted: anything with a
// space, quote, slash or shell metacharacter is not a command name.
const DETECTION_TARGET_RE = /^[A-Za-z0-9._-]+$/;

/**
 * How long a detection result stands before the target is probed again.
 *
 * Detection used to run once per project per poll: enriching a fleet asked
 * `command -v claude` separately for every project using Claude, on the event
 * loop, ten seconds apart, forever. The answer is a property of the MACHINE, not
 * of the project asking.
 *
 * 60s rather than "until something clears it". A permanent cache is cheaper and
 * would be correct for a machine nobody touches, but it makes an engine the
 * operator installs mid-session invisible until they either restart the server
 * or find the wizard's "Check again" button — and the operator most likely to
 * have just installed one is the operator least likely to know that button
 * exists. A minute bounds the staleness a person would notice while still
 * collapsing six polls into one probe.
 */
const DETECTION_TTL_MS = 60000;

/** Longest a single availability probe may run before it is killed. */
const DETECTION_PROBE_TIMEOUT_MS = 2000;

// Settled detection results, keyed on WHAT was probed rather than on which
// engine asked: two profiles pointing at the same binary are one question, and
// keying on the engine id would probe once per profile to learn the same fact.
const _detectionResults = new Map();
/** Whether each target was there when last looked for. Kept past the cache's lifetime. */
const _lastDetections = new Map();
// Probes currently running, so concurrent askers share one. Enrichment runs
// under `Promise.all`, so without this a cold cache still spawns once per
// project — the exact multiplication the cache exists to remove, hidden behind a
// cache that looks like it works when called sequentially.
const _detectionInflight = new Map();

/**
 * The cache key for one detection question.
 * @param {string} strategy - Detection strategy (`which` / `path`).
 * @param {string} target - Command name or filesystem path probed.
 * @returns {string}
 */
function _detectionKey(strategy, target) {
  return `${strategy} ${target}`;
}

/**
 * A detection result still within its TTL, or null.
 * @param {string} key - Cache key from `_detectionKey`.
 * @returns {{ available: boolean, path: string|null }|null}
 */
function _cachedDetection(key) {
  const hit = _detectionResults.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= DETECTION_TTL_MS) {
    _detectionResults.delete(key);
    return null;
  }
  return hit.result;
}

// Bumped every time the cache is dropped, so an answer can be checked against
// the world it was probed in. See `_rememberDetection`.
let _detectionGeneration = 0;

/**
 * Remember a detection result, and return it.
 *
 * Only ever called with an ANSWER. A probe our own timeout killed is not one:
 * it says we could not look, and storing it would publish "not installed" as a
 * finding for the next full minute — for an engine that may well be installed.
 *
 * An answer probed BEFORE the cache was last dropped is not one either, and that
 * is the subtle case: an async probe that started under the old PATH can settle
 * after "Check again" has cleared everything, and would then repopulate the
 * fresh cache with the stale finding the operator pressed the button to be rid
 * of. Clearing a map cannot reach a probe already in flight; the generation can.
 *
 * @param {string} key - Cache key from `_detectionKey`.
 * @param {{ available: boolean, path: string|null }} result - The answer.
 * @param {number} generation - `_detectionGeneration` when the probe STARTED.
 * @returns {{ available: boolean, path: string|null }} The same result, stored
 *   or not. The caller still gets the answer it just probed for — it is only
 *   unfit to be reused by anyone else.
 */
function _rememberDetection(key, result, generation) {
  if (generation !== _detectionGeneration) return result;
  _detectionResults.set(key, { at: Date.now(), result });
  _lastDetections.set(key, result.available === true);
  return result;
}

/**
 * Drop every cached detection result.
 *
 * Called both by `resetDetectionCache` and by `refreshDetectionPath`. The second
 * is the load-bearing one: `GET /api/engines?refresh=1` — the wizard's "Check
 * again" — routes through `refreshDetectionPath` and does NOT call
 * `resetDetectionCache`, so hooking only the latter would leave the one button
 * whose entire purpose is "my engine IS installed" answering out of the stale
 * cache that hid it. A newly resolved PATH also changes what is findable, which
 * is the same reason stated a second way.
 *
 * @returns {void}
 */
function _clearDetectionResults() {
  _detectionGeneration += 1;
  _detectionResults.clear();
  _lastDetections.clear();
  _detectionInflight.clear();
}

/**
 * Did the probe process actually run, or did it never start?
 *
 * The difference decides whether "not found" is a finding or a gap, and the two
 * arrive looking almost identical. A shell that ran and exited non-zero reports
 * a NUMERIC exit status — `status` from `execSync`, `code` from `execFile`. A
 * spawn that never happened reports a STRING errno in `code` (`EMFILE`,
 * `EAGAIN`, `ENOMEM`) and no status at all, because there was no process to have
 * one.
 *
 * This matters more here than it looks: this install's known failure mode is
 * process exhaustion (#94/#144/#380 — leaked `tmux attach` children filling the
 * PTY pool). Under it, every spawn fails at once. Treating that as an answer
 * would cache "not installed" for EVERY engine simultaneously, for a full
 * minute, on the machine least able to recover — reporting a resource shortage
 * as a fleet-wide software absence.
 *
 * @param {Error} err - Error thrown by, or handed to, a `child_process` call.
 * @returns {boolean} True when a process ran and exited on its own.
 */
function _probeRan(err) {
  return typeof err.status === 'number' || typeof err.code === 'number';
}

/**
 * Turn one `command -v` outcome into an answer, and decide whether to keep it.
 *
 * Shared by both probe forms so the cache POLICY exists once. The synchronous
 * and asynchronous paths differ only in how they get their result; when the
 * policy lived in both, the two spellings of "is this worth remembering" were
 * free to drift, and the one nobody re-read would be the one that was wrong.
 *
 * @param {string} key - Cache key from `_detectionKey`.
 * @param {number} generation - `_detectionGeneration` when the probe started.
 * @param {Error|null} err - Failure, if the probe failed.
 * @param {string} stdout - Probe output, when it succeeded.
 * @param {object} context - `{ id, target, timeout }`, for the log lines.
 * @returns {{ available: boolean, path: string|null }}
 */
function _settleWhichProbe(key, generation, err, stdout, context) {
  if (!err) {
    const binPath = String(stdout || '').trim();
    return _rememberDetection(key, { available: !!binPath, path: binPath || null }, generation);
  }
  // Our own cap killed it. Said out loud, because a probe that never finishes is
  // invisible otherwise — the sibling `tmux` listing in this same change logs its
  // timeout for the same reason, and #894 is what happens when it does not.
  if (wasTimedOut(err)) {
    log.warn('Engine detection probe timed out — availability not established, not remembered',
      { id: context.id, target: context.target, timeout: context.timeout });
    return { available: false, path: null };
  }
  // The process never started. Not an answer either, and NOT remembered.
  if (!_probeRan(err)) {
    log.warn('Engine detection probe could not be started — availability not established, '
      + 'not remembered', { id: context.id, target: context.target, code: err.code });
    return { available: false, path: null };
  }
  // A shell that ran and exited non-zero: the command is not on the PATH. That
  // IS the answer, and it is worth keeping for the TTL.
  return _rememberDetection(key, { available: false, path: null }, generation);
}

/**
 * Detect engine using `command -v`, on the operator's PATH rather than the
 * server's.
 * @param {string} id - Engine id
 * @param {string} target - Binary name
 * @param {object} [options] - Options.
 * @param {boolean} [options.fresh] - Probe even if a cached answer is in date.
 * @returns {{ id: string, available: boolean, path: string|null }}
 */
function _detectWhich(id, target, options = {}) {
  if (!DETECTION_TARGET_RE.test(String(target || ''))) {
    log.warn('Engine detection target is not a plain command name — refusing to probe it', { id });
    return { id, available: false, path: null };
  }
  const key = _detectionKey('which', target);
  const cached = options.fresh ? null : _cachedDetection(key);
  if (cached) return { id, ...cached };
  const generation = _detectionGeneration;
  const context = { id, target, timeout: DETECTION_PROBE_TIMEOUT_MS };
  try {
    // `command -v` rather than `which`: it is a POSIX shell builtin, so it needs
    // nothing on the PATH it is searching — `which` is itself a binary, and on a
    // PATH that does not contain it the probe fails for the wrong reason.
    const stdout = execSync(`command -v ${target}`, {
      timeout: DETECTION_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
      env: { ...process.env, PATH: _detectionPath() },
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return { id, ..._settleWhichProbe(key, generation, null, stdout, context) };
  } catch (err) {
    // `wasTimedOut`, never `err.killed`: `execSync` sets that flag on
    // `spawnSync`'s result and not on the error it throws, which is how three
    // hand-written versions of this check ended up dead (#891, #894).
    return { id, ..._settleWhichProbe(key, generation, err, '', context) };
  }
}

/**
 * `_detectWhich` without blocking the event loop, and shared between callers.
 *
 * Exists for `enrichProject`, which runs this once per project on the route the
 * dashboard polls every ten seconds. Same cache as the synchronous form, so a
 * warm cache answers either with no subprocess and there is only one cache
 * policy to keep right.
 *
 * @param {string} id - Engine id
 * @param {string} target - Binary name
 * @param {object} [options] - Options.
 * @param {boolean} [options.fresh] - Probe even if a cached answer is in date.
 * @param {Function} [options.execFn] - Injected `execFile` (tests).
 * @param {number} [options.timeout] - Milliseconds before the probe is killed.
 * @returns {Promise<{ id: string, available: boolean, path: string|null }>}
 */
async function _detectWhichAsync(id, target, options = {}) {
  if (!DETECTION_TARGET_RE.test(String(target || ''))) {
    log.warn('Engine detection target is not a plain command name — refusing to probe it', { id });
    return { id, available: false, path: null };
  }
  const key = _detectionKey('which', target);
  const cached = options.fresh ? null : _cachedDetection(key);
  if (cached) return { id, ...cached };

  // A fresh ask still joins a probe already running: that probe is looking right
  // now, which is what `fresh` asked for, and starting a second one would spawn
  // a duplicate to learn the same thing a few milliseconds later.
  const running = _detectionInflight.get(key);
  if (running) return { id, ...(await running) };

  const execFn = options.execFn || execFile;
  const generation = _detectionGeneration;
  const timeout = options.timeout || DETECTION_PROBE_TIMEOUT_MS;
  const context = { id, target, timeout };
  const probe = new Promise((resolve) => {
    execFn('/bin/sh', ['-c', `command -v ${target}`], {
      timeout,
      encoding: 'utf8',
      env: { ...process.env, PATH: _detectionPath() }
    }, (err, stdout) => {
      resolve(_settleWhichProbe(key, generation, err, stdout, context));
    });
  });
  _detectionInflight.set(key, probe);
  try {
    return { id, ...(await probe) };
  } finally {
    // Only if it is still OURS. A `_clearDetectionResults()` during the probe
    // empties the map, and the next caller then installs its own promise under
    // the same key — an unconditional delete here would evict that newer probe,
    // leaving a caller awaiting a promise nothing tracks and the one after it
    // spawning a third. Delete what you put there, not whatever is at the key.
    if (_detectionInflight.get(key) === probe) _detectionInflight.delete(key);
  }
}

/**
 * Detect engine by checking if a path exists.
 * @param {string} id - Engine id
 * @param {string} target - File path to check
 * @param {object} [options] - Options.
 * @param {boolean} [options.fresh] - Check now rather than trusting the cache.
 * @returns {{ id: string, available: boolean, path: string|null }}
 */
function _detectPath(id, target, options = {}) {
  const key = _detectionKey('path', target);
  const cached = options.fresh ? null : _cachedDetection(key);
  if (cached) return { id, ...cached };
  const fs = require('node:fs');
  // Still synchronous, and deliberately so. Making it `fs.promises` would not
  // make it safe: an `open()` the kernel never returns from — what a
  // TCC-protected path does on macOS — holds a libuv threadpool slot instead of
  // the event loop, which is a different way to lose the process rather than a
  // fix (#883, #884; only a killable child process bounds that). What actually
  // protects this path is the cache above, which turns a per-project-per-poll
  // call into at most one a minute, plus the fact that no shipped engine profile
  // uses the `path` strategy — all four use `which`.
  const exists = fs.existsSync(target);
  return { id, ..._rememberDetection(key, { available: exists, path: exists ? target : null },
    _detectionGeneration) };
}

/**
 * List all engine profiles with availability status.
 *
 * Profiles carrying `pickerHidden: true` are excluded (#459): connection-backed
 * harnesses like OpenClaw are never a local project's LLM engine — the agent
 * runs in the REMOTE workspace, so offering them as a peer of "Claude Code"
 * in the engine picker misleads (and rendered as "(not installed)" noise,
 * since `detection: null` can never succeed). Access to registered OpenClaw
 * instances lives in the dedicated top-bar panel instead. Per-connection
 * virtual engines (`openclaw:<connId>`, the old `availableAsEngine` append)
 * were removed for the same reason; `getWithAvailability('openclaw:<id>')`
 * still resolves for launch paths.
 *
 * Reads the PATH already resolved by `refreshDetectionPath` — it never probes
 * for it, so this stays cheap enough to call from a request handler. Callers who
 * need a fresh answer await that function first.
 *
 * @param {object} [options] - Options, forwarded to each engine's probe.
 * @param {boolean} [options.fresh] - Probe now rather than trusting the detection
 *   cache. For gates — `engineReadiness` is the caller that needs it, and
 *   `detectEngine` explains why a gate must not remember.
 * @returns {object[]} - Engine profiles enriched with `available` and `detectedPath` fields
 */
function listWithAvailability(options = {}) {
  const profiles = store.engines.list().filter((p) => !p.pickerHidden);
  const detection = detect(options);
  const detectionMap = new Map(detection.map((d) => [d.id, d]));

  return profiles.map((profile) => {
    const det = detectionMap.get(profile.id) || { available: false, path: null };
    return engineClientPayload(profile, { available: det.available });
  });
}

/**
 * The capability block as the browser receives it.
 *
 * Passed through whole except for `wake`, whose presence is *derived* rather
 * than copied: a declaration is not a capability here. The monitor gates on the
 * block passing `medusaWake.wakeSignature`, so a browser gating on the raw key
 * would render a live Auto-wake control for an operator profile whose block is
 * present but malformed, and that session would then never be nudged. One
 * validity decision, three readers — this projection, the `medusaWake`
 * disposition row, and the monitor's own table.
 *
 * The valid block crosses **whole, `evidence` included**, though nothing in
 * `public/` reads the provenance. Trimming it would make the projected shape
 * one `wakeSignature` itself refuses — `evidence` is required — so the server
 * and the browser would disagree the moment either was handed a projected
 * profile, which is exactly what `test/setting-disposition.test.js` does on
 * purpose. If the payload size ever matters, the fix is to relax what the
 * signature demands of a *projected* block, not to trim here.
 *
 * @param {object} profile - The engine profile to project.
 * @returns {object} The client-facing capabilities.
 */
function _clientCapabilities(profile) {
  const caps = { ...(profile.capabilities || {}) };
  if (!require('./medusa-wake').wakeSignature(profile)) delete caps.wake;
  return caps;
}

/**
 * The engine as the browser receives it — the one definition of which profile
 * fields cross to `public/`.
 *
 * A profile carries more than the client needs, and every field it projects is
 * a field the browser may then read. Written twice — once here for the engine
 * roster, once per project in `enrichProject` — the two shapes drift, and a
 * predicate in `public/api-helper.js` reading a field only one of them sends is
 * indistinguishable from one reading a field nobody sends: it silently answers
 * for every engine as though the capability were absent. `configFormat` is here
 * because `tcSettingDisposition` gates the generated-config row on it, and the
 * routing makes the second shape the load-bearing one — `listWithAvailability`
 * drops `pickerHidden` profiles, so OpenClaw, the one engine that row exists
 * for, reaches the modal ONLY through the per-project payload.
 *
 * @param {object} profile - The engine profile to project.
 * @param {object} [overrides] - Fields the caller knows better than the profile
 *   does: `available` always, plus `id`/`name` for a connection-backed engine
 *   whose identity is the connection's rather than the base profile's.
 * @returns {object} The client-facing engine. Its `name` is always a non-empty
 *   string — the declared name, else the id, else the literal `'Unnamed engine'`
 *   when neither is usable. That is the invariant every render site used to
 *   re-establish for itself (#736), and it is total: a render site reading
 *   `engine.name` straight cannot get `''` or a non-string.
 */
function engineClientPayload(profile, overrides) {
  const payload = {
    id: profile.id,
    name: profile.name,
    interactionModel: profile.interactionModel,
    available: false,
    command: profile.command,
    // How to get it, for an operator who has none. Null on a profile that
    // does not carry one — an operator-added engine is not required to, and
    // an honest "we don't know how you install this" beats a guess.
    install: profile.install || null,
    // Whole, not a picked subset. Two disposition rows already read something
    // in here — `supportsSilentPrime` and the `wake` block — and a projection
    // that enumerated today's keys would silently drop the next one, which
    // reads in the browser exactly like an engine that lacks the capability.
    // The one derived key is `wake`: see `_clientCapabilities`.
    capabilities: _clientCapabilities(profile),
    // The carrier, and why it is absent where it is. The disposition keys on
    // `filename` rather than on `capabilities.supportsConfigFile` because
    // `writeEngineConfig` branches on `filename`: gating the sentence the
    // operator reads on a different field would let the two disagree, which is
    // the drift the cross-realm parity exists to prevent.
    configFormat: profile.configFormat || null,
    commands: profile.commands || [],
    launchModes: profile.launchModes || null,
    defaultLaunchMode: profile.defaultLaunchMode || null,
    ...(overrides || {})
  };
  // `name` is guaranteed a non-empty string here, so no render site has to
  // guard it (#736). Only `id` is validated when a profile is saved, and
  // `engines.get()` JSON-parses whatever is on disk, so a hand-added profile
  // can carry no name — or a truthy non-string, which `esc` renders as ''. The
  // result is a blank, unidentifiable control, and it fails silently: every
  // new surface that shows an engine name has to remember the guard, and
  // nothing goes red when one does not.
  //
  // Normalised AFTER the overrides so it covers the name they supply too — a
  // connection-backed engine's label is built from `conn.name`, which is
  // operator-authored like the rest.
  // Total, including the case where the id is unusable too — the guarantee the
  // render sites now rest on has to hold for every input, not for every input
  // anybody thought of.
  payload.name = _displayName(payload.name, payload.id) || 'Unnamed engine';
  return payload;
}

/**
 * The first usable display string for an engine — its name, else its id — or
 * `null` when neither is usable.
 *
 * `typeof` rather than `||`: a truthy non-string (a number, an object) passes
 * `||` and is then dropped by `esc`, which leaves exactly the blank label this
 * is here to prevent. **`id` gets the same test as `name`**: nothing validates
 * a hand-dropped profile, so falling back to an id that is itself a number
 * re-opens the hole one level down.
 *
 * Returns `null` rather than a fallback string because the two callers want
 * different words for that case — a rendered engine is "Unnamed engine", a
 * sentence about one is "This engine" — and a shared default would put the
 * wrong one in one of them.
 *
 * @param {*} name - The declared name.
 * @param {*} id - The engine id, used when the name is unusable.
 * @returns {string|null}
 */
function _displayName(name, id) {
  if (typeof name === 'string' && name) return name;
  if (typeof id === 'string' && id) return id;
  return null;
}

/**
 * Whether an engine is installed, AND whether we could tell.
 *
 * The single source behind the setup gate and the wizard's engine step. One
 * function rather than each spelling out its own test: the last time two
 * surfaces coordinated around one condition here, one kept the old rule and
 * became a door beside the gate (#710).
 *
 * Cheap first, thorough before refusing. The cached PATH answers the common
 * case with no subprocess at all; only a "no" is worth the cost of re-running
 * the operator's shell profile — and a "no" is exactly the answer that must not
 * be stale, because it is the one that stops them.
 *
 * @returns {Promise<{installed: boolean, certain: boolean}>} `certain` is false
 *   when no login shell answered, so detection could not look where engines are
 *   actually installed.
 */
async function engineReadiness() {
  // `fresh`: this is the third gate, and gates do not remember — the same rule
  // the session and Project Master launches follow. The detection cache exists
  // for a poll asking once per project every ten seconds; nothing about that
  // economics applies to a wizard step a person is standing in front of. A
  // remembered "yes" would let the setup gate open for up to a minute after the
  // engine was removed, and a remembered "no" would spend a login-shell probe
  // recovering from an answer it should not have trusted.
  if (listWithAvailability({ fresh: true }).some((e) => e && e.available)) {
    return { installed: true, certain: true };
  }

  // Nothing found — and that is the answer that stops the operator, so it is
  // the one that must not be stale or uninformed. Re-read the login PATH (off
  // the main thread) and look again.
  const probe = await refreshDetectionPath();
  if (listWithAvailability().some((e) => e && e.available)) {
    return { installed: true, certain: true };
  }

  // Still nothing — but if no shell answered, we did not look where engines
  // actually get installed, we only looked where launchd can see. That is not
  // "no engine installed", and #346 is a standing report of precisely this
  // wrong answer on an ordinary machine.
  //
  // Reported as UNCERTAIN rather than silently decided either way. Answering
  // "installed" here would drop a stated requirement; answering "not installed"
  // would wall an operator into a wizard whose Check again button keeps saying
  // no because the check is broken, not the machine. The caller — the wizard —
  // is the only place that can put that choice in front of the person who knows
  // the truth.
  if (!probe.probed) {
    log.warn('Cannot confirm whether an engine is installed: the login shell PATH could not be '
      + 'read, so detection saw only the PATH launchd gives this service', {
      howToInvestigate: 'Run `$SHELL -lic \'echo $PATH\'` as this user. A shell that blocks on '
        + 'a prompt, or a profile that fails, produces this.'
    });
    return { installed: false, certain: false };
  }
  return { installed: false, certain: true };
}

/**
 * Is at least one engine installed, as far as anyone can tell?
 *
 * The gate's own predicate. Uncertainty counts as installed HERE — the server
 * refuses only what it is sure about, because the alternative is refusing an
 * operator whose engine is present and whose shell merely would not answer. The
 * wizard shows the uncertainty and lets them decide; see `engineReadiness`.
 *
 * @returns {Promise<boolean>}
 */
async function anyEngineInstalled() {
  const readiness = await engineReadiness();
  return readiness.installed || !readiness.certain;
}

/**
 * Resolve the engine to use when nothing more specific was chosen — the single
 * answer behind every "default engine" fallback (new projects, the Project
 * Master session, setup-wizard attachment).
 *
 * Precedence:
 *   1. `config.defaultEngine`, if that engine is actually installed.
 *   2. `config.defaultEngine` unchanged when it names no known engine profile at
 *      all — an unrecognized id is a misconfiguration, not an availability
 *      problem, so it is handed back for the caller to reject by name. Quietly
 *      substituting an installed engine would hide a typo in the config file.
 *   3. The first installed engine, when the configured one is a real profile that
 *      simply isn't installed here. This is the case #707 exists for.
 *   4. `null` when nothing is installed — the caller must surface that, not
 *      substitute a guess.
 *
 * A hardcoded `'claude'` fallback was the previous answer at every call site,
 * which on a machine without Claude Code produced a configured default naming a
 * binary that does not exist. The Project Master then refused to launch
 * (`Engine "claude" not available (binary not found)`) and new projects were
 * created pointing at the same missing engine — surfacing much later than the
 * choice that caused it.
 *
 * Returning `null` rather than a guess is deliberate: with no engine installed
 * there is no correct answer, and inventing one moves the failure away from its
 * cause. Callers that must name something should report the empty case.
 *
 * @param {object} config - Global config (`store.config.load()`).
 * @param {object[]} [engineList] - Pre-resolved `listWithAvailability()` output;
 *   pass to avoid re-running binary detection when the caller already has it.
 * @returns {string|null} Engine id, or null when no engine is installed.
 */
function resolveDefaultEngine(config, engineList) {
  const list = Array.isArray(engineList) ? engineList : _internal.listWithAvailability();
  const available = list.filter((e) => e && e.available);
  const configured = config && config.defaultEngine;
  if (configured) {
    if (available.some((e) => e.id === configured)) return configured;
    // Unknown id → pass through so the caller can name it in the error.
    if (!list.some((e) => e && e.id === configured)) return configured;
  }
  // Sorted by id, not left in `listWithAvailability()` order — that order comes
  // from `readdirSync` over the engine-profile directory, so "the first
  // installed engine" would be filesystem-dependent: the same machine could
  // pick a different engine after a profile file is added, removed, or the
  // directory is recreated by a reinstall. An arbitrary-but-stable choice is
  // fine here; an arbitrary-and-shifting one is not, because this value gets
  // persisted onto projects.
  const picked = available.map((e) => e.id).sort()[0];
  if (picked === undefined) return null;
  if (configured && picked !== configured) {
    // The substitution is the whole point of #707, but it is invisible at every
    // call site — a project quietly recorded against an engine the operator
    // never chose. Say it once, where it is decided.
    log.info('Configured default engine is not installed — falling back', {
      configured, picked, installed: available.map((e) => e.id).sort().join(',')
    });
  }
  return picked;
}

/**
 * Whether an engine will actually honor a launch mode.
 *
 * "Honored" means the profile declares the key as its own AND has not disabled
 * it. `hasOwnProperty` rather than a bare index because the mode string reaches
 * here from request bodies and stored config: `constructor`, `__proto__`, and
 * `toString` all resolve to truthy prototype members, which a naive lookup
 * treats as a valid mode — it then appends no args and reports no problem,
 * which is exactly the silent mismatch this predicate exists to detect.
 *
 * One definition on purpose. Session launch, launch-command assembly, and
 * project reconciliation each answer this question, and they had drifted into
 * three predicates — two checking `disabled`, one not — so the same mode could
 * be honored by one caller and stranded by another.
 *
 * One definition *server-side*. The browser asks the same question — the launch
 * picker, the gate that opens it, the settings modal's default-mode dropdown
 * and the create flow's Launch Posture — and cannot reach this file: `public/`
 * is plain scripts and there is no build step. That copy is
 * `tcHonoredLaunchModes` in `public/api-helper.js`. Changing the rule here
 * without changing it there ships a browser that offers a mode this predicate
 * refuses; `test/launch-mode-picker.test.js` asserts the two agree over every
 * bundled profile, so the drift fails rather than shipping.
 *
 * @param {object|null} engineProfile - Engine profile
 * @param {string} mode - Launch mode key
 * @returns {boolean}
 */
function honorsLaunchMode(engineProfile, mode) {
  if (typeof mode !== 'string' || !mode) return false;
  const modes = engineProfile && engineProfile.launchModes;
  return Boolean(
    modes
    && Object.prototype.hasOwnProperty.call(modes, mode)
    && modes[mode]
    && modes[mode].disabled !== true
  );
}

/**
 * What a project's `silentPrime` setting means on THIS engine (#741).
 *
 * `'on'` / `'off'` are the operator's choice on an engine that can honor it.
 * `'not-applicable'` is an engine without `capabilities.supportsSilentPrime`:
 * the setting is neither honored nor offered there. The settings modal renders
 * the row inert with the reason rather than hiding it, and how loudly the
 * launch path records the drop is `settingDisposition`'s to decide — see its
 * docblock for the provenance rule, which is stated there once.
 *
 * One definition on purpose: the launch path, the settings modal and the
 * delivery ledger all answer this question, and a predicate restated at each
 * site is how one of them ends up warning about a default (Train 11 car 6,
 * Critic R-5). The gate itself now lives in `settingDisposition`, which this
 * calls — the tri-state answer is this function's own, but "can this engine
 * honor it, and what do we tell the operator" is asked of every
 * engine-conditional setting and has one owner.
 *
 * @param {object|null} projConfig - The project's config (defaults merged).
 * @param {object|null} engineProfile - Engine profile.
 * @returns {'on'|'off'|'not-applicable'}
 */
function silentPrimeDisposition(projConfig, engineProfile) {
  if (!settingDisposition('silentPrime', projConfig, engineProfile).applies) return 'not-applicable';
  return projConfig && projConfig.silentPrime === true ? 'on' : 'off';
}

/**
 * The launch mode an engine will actually keep — the requested mode when it is
 * honored, otherwise `'default'`, the universally-valid warning-free mode every
 * engine defines.
 * @param {string} mode - Requested or stored mode
 * @param {object|null} engineProfile - Engine whose modes gate validity
 * @returns {string}
 */
function reconcileLaunchMode(mode, engineProfile) {
  if (mode === 'default') return 'default';
  return honorsLaunchMode(engineProfile, mode) ? mode : 'default';
}

/**
 * The settings whose effect depends on the project's engine, and how each one
 * answers "does this apply here, and if not, why".
 *
 * ADR 0013 binds: a setting TangleClaw offers must take effect, or say — in
 * words the operator reads, where it is offered — that it does not apply and
 * why. Each entry declares the gate, the sentence, and the profile fact behind
 * the sentence, so a call site renders a reason rather than composing one.
 *
 * `applies` is expressed in terms of the existing predicates, never a restated
 * copy of them. `honorsLaunchMode` still owns "will this engine run that mode"
 * because the launch picker asks it about a mode nobody has stored, which is a
 * different question from the one this table answers.
 *
 * `reason` is operator-facing and reaches the settings modal, so it is also
 * restated in `public/api-helper.js` (`tcSettingDisposition`) — `public/` runs
 * in a browser and cannot require this file. A reason that drifts tells the
 * operator something the server does not believe, so
 * `test/setting-disposition.test.js` asserts the two agree over every bundled
 * profile. `evidence` names the profile field instead and is for the log.
 *
 * **A row declares `applies` or `caveat`.** `applies` is the all-or-nothing
 * gate: the setting does nothing here, so the control is inert and the `reason`
 * says why. `caveat` is the partial answer: the setting does take effect, and
 * part of what it promises does not. A setting with two halves — one
 * engine-agnostic, one gated — fits neither boolean honestly, and the two
 * toggles that seed an index file and then point a session at it are exactly
 * that shape (#1252). Reporting them as not applying would be false; reporting
 * them as applying, with nothing said, is the silence ADR 0013 forbids. A row
 * declaring neither is not engine-conditional and does not belong in this
 * table; `test/setting-disposition.test.js` fails one at the table rather than
 * letting it reach the operator as a control that says nothing.
 *
 * One or the other, not both — the server would compose them (a passed gate
 * falls through to the caveat) but the browser mirror cannot: membership in
 * `TC_SETTING_CAVEAT_FILES` answers before any gate runs. Wanting a row that
 * does both is a reason to give that table per-row caveat functions first, not
 * a reason to write the row.
 */
const ENGINE_CONDITIONAL_SETTINGS = {
  silentPrime: {
    shippedDefault: () => DEFAULT_PROJECT_CONFIG.silentPrime,
    applies: (value, engineProfile) => Boolean(
      engineProfile && engineProfile.capabilities
      && engineProfile.capabilities.supportsSilentPrime === true
    ),
    reason: (value, engineProfile) =>
      `${engineDisplayName(engineProfile)} does not deliver a hidden prime, so this setting has no effect on this project.`,
    evidence: () => 'capabilities.supportsSilentPrime is not true'
  },
  evalAuditMode: {
    read: (projConfig) => (projConfig && projConfig.evalAuditMode
      ? projConfig.evalAuditMode.enabled
      : undefined),
    shippedDefault: () => DEFAULT_PROJECT_CONFIG.evalAuditMode.enabled,
    // Scores reach a project through `POST /api/audit/ingest`, which
    // authenticates a bearer token against `openclaw_connections.auditSecret`
    // and resolves the project as the one whose engine is `openclaw:<conn.id>`.
    // That is the only write path into `evalExchanges`, and every score,
    // anomaly and incident is downstream of an exchange — so on any other
    // engine the setting stores a value no row can ever follow. C1's design
    // called this universal from "the route is server-side"; the route is, the
    // feed is not.
    applies: (value, engineProfile) => Boolean(engineProfile
      && typeof engineProfile.id === 'string'
      && engineProfile.id.startsWith('openclaw:')),
    reason: (value, engineProfile) =>
      `${engineDisplayName(engineProfile)} does not feed Eval Audit — scored exchanges arrive over an OpenClaw connection bound to this project, so nothing would be scored here.`,
    evidence: () => 'audit ingestion authenticates an OpenClaw connection and resolves the project by openclaw:<connectionId>'
  },
  defaultLaunchMode: {
    shippedDefault: () => DEFAULT_PROJECT_CONFIG.defaultLaunchMode,
    // `'default'` is the absence of a mode, not a mode an engine must declare:
    // it adds no CLI args downstream, and `reconcileLaunchMode` short-circuits
    // it for the same reason. Asking `honorsLaunchMode` about it would let a
    // profile that declares no modes produce "does not offer the launch mode
    // "default", so this project launches in its engine default instead" — a
    // sentence that contradicts itself in front of the operator.
    applies: (value, engineProfile) => value === 'default'
      || honorsLaunchMode(engineProfile, value),
    reason: (value, engineProfile) => {
      const name = engineDisplayName(engineProfile);
      const mode = typeof value === 'string' && value ? `"${value}"` : 'that launch mode';
      return _modeDisabledHere(engineProfile, value)
        ? `${name} has disabled the launch mode ${mode}, so this project launches in its engine default instead.`
        : `${name} does not offer the launch mode ${mode}, so this project launches in its engine default instead.`;
    },
    evidence: (value, engineProfile) => _modeDisabledHere(engineProfile, value)
      ? 'mode is disabled'
      : 'engine does not define this mode'
  },
  // The two index toggles have two halves each, and only one of them is
  // engine-agnostic (#1252). The wrap seeds and maintains the file on every
  // engine; the SessionStart pointer that tells the agent the file is there
  // rides the hidden prime, which four of five engines cannot deliver. So the
  // toggle is honest as a whole-setting gate on neither answer, and carries a
  // caveat instead.
  // An engine with no config file carries none of the generated content
  // (#1251): the project's rules block, the Global Rules document, and the
  // PortHub, shared-docs and session-memory guides all ride one file, so the
  // unit that applies or does not is the CARRIER, not each rule. Keyed on the
  // carrier for that reason, and named after the file the operator can go and
  // look at rather than after its contents — the settings modal already has a
  // "Project Rules" section, which is the free-text `session_rules` feature and
  // a different thing with the same word.
  generatedConfig: {
    // The row gates on a whole config block, and `chosen` is a scalar
    // comparison, so what it hands back is whether the operator moved any of
    // that block off what ships. `rules.core` is deliberately not consulted:
    // `updateProject` refuses to disable a core rule, so a core flag can never
    // be a choice and counting it would report every project as customized.
    read: (projConfig) => _rulesCustomized(projConfig),
    shippedDefault: () => false,
    // Governance is a per-PROJECT fact (#1268), not a per-engine one — it
    // cannot come off `engineProfile`, which is why this row is the one that
    // reads `facts`. A governed project deferring to the plugin on a
    // non-`claude-md` carrier is `writeEngineConfig`'s OTHER silent skip
    // (#1251 fixed the no-carrier-at-all one): same `applies: false` outcome,
    // different reason, so `_hasConfigCarrier` has to be checked separately
    // from `_deferredToPlugin` rather than folded into one boolean.
    applies: (value, engineProfile, facts) =>
      _hasConfigCarrier(engineProfile) && !_deferredToPlugin(engineProfile, facts),
    // The engine-specific half of this sentence is declared in the profile, not
    // written here: a sixth engine with no config file states its own case in
    // its own file, and the browser mirror reads the same field rather than
    // carrying a second copy of the words.
    reason: (value, engineProfile, facts) => {
      const name = engineDisplayName(engineProfile);
      if (!_hasConfigCarrier(engineProfile)) {
        const declared = engineProfile && engineProfile.configFormat
          && engineProfile.configFormat.absentReason;
        // Scoped to what the FILE carries. The modal also has a Project Rules
        // section a few groups down — free-text `session_rules`, a different
        // feature riding a different channel — and a sentence that read as
        // covering it would make a claim this row has not checked.
        return `${name} has no config file, so the project rule settings and TangleClaw guides it `
          + `would carry never reach a session here.${declared ? ` ${declared}` : ''}`;
      }
      // Mirrors writeEngineConfig's own skip text for the governed/non-claude-md
      // branch (#1268) — one sentence, not a second copy that can drift from it.
      return `This project is governed by the Prawduct V2 plugin, so TangleClaw defers ${name}'s `
        + `config to the plugin — there is no operational block for a non-claude-md carrier here.`;
    },
    evidence: (value, engineProfile, facts) => _hasConfigCarrier(engineProfile)
      ? 'pluginGoverned is true and configFormat.generator is not claude-md'
      : 'configFormat.filename is null'
  },
  // A wake nudge is typed into the engine's own pane, so it needs that engine's
  // live-probed idle/busy signature — the `capabilities.wake` block the profile
  // declares (#1255). Before this row the only operator-facing string about the
  // feature was a hint reading "Claude sessions only for now", which had been
  // wrong since antigravity was profiled (#560): the log knew, the operator did
  // not.
  //
  // ADR 0013 asks that a row be checked for PARTIAL application before an
  // `applies` gate is written for it (#1252's lesson). Checked, and `applies`
  // is right: the monitor's transport/engine gate skips a session with no wake
  // profile before every other gate, so nothing about the setting runs — there
  // is no half to caveat. Recorded here because the next reader's cheapest
  // wrong move is assuming there must be one.
  medusaWake: {
    // Opt-in, and off is what ships: a wake spends a real turn, so both
    // `lib/projects.js` and the monitor require an explicit `true`.
    shippedDefault: () => false,
    // Validity, not presence. A block that is declared but malformed is
    // refused by the monitor, so gating on the raw key here would show a live
    // control for a session that is never nudged — this row's own silence.
    // Declaring badly and declaring nothing are one answer, decided once in
    // `medusaWake.wakeSignature` and read by this row, by the browser
    // projection, and by the monitor's table.
    applies: (value, engineProfile) => Boolean(
      require('./medusa-wake').wakeSignature(engineProfile)
    ),
    reason: (value, engineProfile) =>
      `${engineDisplayName(engineProfile)} has no measured idle signature, so TangleClaw cannot tell a `
      + 'busy pane from a resting one here and will never nudge this project\'s sessions. Typing into a '
      + 'pane on a guessed signature is the one thing the wake monitor refuses to do.',
    // Both halves of what `applies` refuses. A block that is present but
    // malformed is the same answer as none, so a fact naming only the absent
    // case would be false for exactly the profile the read guard exists for.
    evidence: () => 'capabilities.wake is not declared, or is declared malformed'
  },
  // Authorization toggle, not a behavior switch (#1257): the toggle grants a
  // Builder session the AUTHORIZATION to fan a chunk's tasks out to
  // sub-agents; the Builder still decides per task via the Read/Write
  // heuristic (`lib/subagent-parallelization.js#evaluateSubagentTask`). Opt-in
  // and off by default, the same shape as `medusaWake` above: fanning out
  // spends real sub-agent turns and shares this session's git state, so the
  // operator chooses it per project rather than inheriting it.
  subagentParallelizationEnabled: {
    shippedDefault: () => false,
    applies: (value, engineProfile) =>
      require('./subagent-parallelization').supportsSubagentDispatch(engineProfile),
    reason: (value, engineProfile) =>
      require('./subagent-parallelization').subagentDispatchReason(engineProfile),
    evidence: () => 'capabilities.supportsSubagentDispatch is not true'
  },
  featureIndexEnabled: {
    shippedDefault: () => DEFAULT_PROJECT_CONFIG.featureIndexEnabled,
    caveat: (value, engineProfile, projConfig) =>
      _indexPointerCaveat(engineProfile, projConfig, 'FEATURES.md')
  },
  projectMapEnabled: {
    shippedDefault: () => DEFAULT_PROJECT_CONFIG.projectMapEnabled,
    caveat: (value, engineProfile, projConfig) =>
      _indexPointerCaveat(engineProfile, projConfig, 'PROJECT-MAP.md')
  },
  // Startup rules (`session_rules`, kind `startup`) are not a toggle the
  // operator switches — they exist whenever the operator has written one, and
  // whether they REACH a session depends only on which channel the engine
  // offers: the hidden rules-hook (gated on `supportsSilentPrime`) or the
  // pasted prime (gated on `supportsPrimePrompt`, `lib/sessions.js`'s
  // `supportsPaste`). An engine with neither channel is a dead sink for them,
  // independent of this project's own silentPrime choice — the same
  // per-engine fact `silentPrime`'s own row states for the half it covers
  // alone (#1269). No stored value answers this, so `shippedDefault` is a
  // placeholder and `chosen`/`level` are never meaningful for this row.
  startupRules: {
    shippedDefault: () => true,
    applies: (value, engineProfile) => Boolean(
      engineProfile && engineProfile.capabilities
      && (engineProfile.capabilities.supportsPrimePrompt === true
        || engineProfile.capabilities.supportsSilentPrime === true)
    ),
    reason: (value, engineProfile) =>
      `${engineDisplayName(engineProfile)} has no channel that can deliver a project's startup rules to a `
      + 'session here — not a pasted prime, not a hidden one — so rules written for this project will not '
      + 'reach a session on this engine.',
    evidence: () => 'capabilities.supportsPrimePrompt and capabilities.supportsSilentPrime are both not true'
  }
};

/**
 * Record a config write that was skipped because the engine has no carrier for
 * one (#1251), OR because a plugin-governed project defers that carrier's
 * config to the plugin (#1268) — `generatedConfig`'s two `applies: false`
 * reasons, distinguished only by the sentence `settingDisposition` renders.
 *
 * A project whose rules and guides reach no session is owed a trace. The
 * settings modal is where the operator actually learns this — a log line is
 * explicitly not compliance under ADR 0013 — but the log still gets the event,
 * and the LEVEL is the disposition's to derive: losing rules the operator chose
 * is a warning, losing the stock set is a record. Deriving it here is what
 * keeps that asymmetry from depending on each author remembering it.
 *
 * Called by `writeEngineConfig` rather than by its callers, so no writer can
 * fail to report. A skip for any OTHER reason — an empty generated body —
 * passes through untouched and answers `false`.
 *
 * @param {{skipped: boolean, skipReason: string|null}} writeResult - What
 *   `writeEngineConfig` answered.
 * @param {object|null} projConfig - The project's config (defaults merged).
 * @param {object|null} engineProfile - The engine the project runs on.
 * @param {object} [fields] - Extra log fields identifying the project/caller.
 * @param {{pluginGoverned?: boolean}} [facts] - Per-project facts; see
 *   `settingDisposition`. Pass `{ pluginGoverned: true }` for a governed
 *   project so the plugin-deferral branch reports under its own reason
 *   instead of being read as the generic missing-carrier case.
 * @returns {boolean} Whether this skip was one `generatedConfig` already
 *   explains (missing carrier, or plugin deferral) — `false` means the skip
 *   is for some other reason and nothing was logged here.
 */
function reportMissingConfigCarrier(writeResult, projConfig, engineProfile, fields, facts) {
  if (!writeResult || !writeResult.skipped) return false;
  const carrier = settingDisposition('generatedConfig', projConfig, engineProfile, facts);
  if (carrier.applies) return false;
  log[carrier.level === 'warn' ? 'warn' : 'info'](carrier.reason, {
    ...(fields || {}),
    evidence: carrier.evidence,
    rulesCustomized: carrier.chosen,
    skipReason: writeResult.skipReason
  });
  return true;
}

/**
 * Whether the project has moved any `rules.extensions` value off what the
 * product ships — the provenance input for the generated-config row.
 *
 * A rules block has no single stored scalar to compare, and `chosen` is what
 * decides whether losing it warns or merely records. So the comparison is per
 * key against `DEFAULT_PROJECT_CONFIG`: a project that turned `independentCritic`
 * on and gets nothing has lost real intent, while one running stock rules never
 * expressed a preference for anyone to lose.
 *
 * A key the shipped defaults do not declare counts as customized — it is
 * something only an operator could have put there.
 *
 * @param {object|null} projConfig - The project's config (defaults merged).
 * @returns {boolean}
 */
function _rulesCustomized(projConfig) {
  const stored = projConfig && projConfig.rules && projConfig.rules.extensions;
  if (!stored || typeof stored !== 'object') return false;
  const shipped = DEFAULT_PROJECT_CONFIG.rules.extensions;
  return Object.entries(stored).some(([rule, value]) => value !== shipped[rule]);
}

/**
 * Whether an engine profile declares a config file at all.
 * @param {object|null} engineProfile - The engine the project runs on.
 * @returns {boolean}
 */
function _hasConfigCarrier(engineProfile) {
  return Boolean(engineProfile && engineProfile.configFormat && engineProfile.configFormat.filename);
}

/**
 * Whether a plugin-governed project's config write for this engine is
 * deferred to the Prawduct V2 plugin rather than written by TangleClaw
 * (#1268) — `writeEngineConfig`'s second silent skip, now named so the
 * disposition row can see it. Only meaningful when the engine HAS a carrier;
 * a missing carrier is `_hasConfigCarrier`'s question, not this one.
 * @param {object|null} engineProfile - The engine the project runs on.
 * @param {{pluginGoverned?: boolean}|null} facts - Per-project facts; see
 *   `settingDisposition`.
 * @returns {boolean}
 */
function _deferredToPlugin(engineProfile, facts) {
  return Boolean(facts && facts.pluginGoverned && _hasConfigCarrier(engineProfile)
    && engineProfile.configFormat.generator !== 'claude-md');
}

/**
 * What is lost when an index toggle's SessionStart pointer cannot be delivered,
 * or null when the whole setting takes effect.
 *
 * Asks `silentPrimeDisposition` rather than testing the capability, because the
 * pointer this sentence is about is emitted under exactly that predicate in
 * `sessions.js` — a caveat that fired under a different condition would tell
 * the operator about a loss the launch path does not have, or stay quiet
 * through one it does. The gate is a triple (toggle, project `silentPrime`,
 * engine capability), and the two ways it fails read differently to the
 * operator: an engine that cannot deliver a hidden prime is nothing they can
 * change, while their own silent-prime switch is.
 *
 * Phrased as a property of the setting on this engine rather than of the
 * stored value, so it reads true whether the toggle is on or off — the
 * operator deciding whether to turn it on is the one who most needs it.
 *
 * @param {object|null} engineProfile - The engine the project runs on.
 * @param {object|null} projConfig - The project's config (defaults merged).
 * @param {string} file - The index file this toggle maintains.
 * @returns {string|null}
 */
function _indexPointerCaveat(engineProfile, projConfig, file) {
  // No profile is not evidence that a capability is absent — the same rule the
  // disposition's own no-profile branch follows, and the reason a caveat row
  // cannot simply borrow that branch: the wrap half runs regardless, so
  // answering "does not apply" would report a live setting dead.
  if (!engineProfile) {
    return `TangleClaw has no profile for this engine, so it cannot say whether a session here is `
      + `told ${file} exists; the wrap maintains the file either way.`;
  }
  const disposition = silentPrimeDisposition(projConfig, engineProfile);
  if (disposition === 'on') return null;
  const name = engineDisplayName(engineProfile);
  if (disposition === 'not-applicable') {
    return `Only half of this setting takes effect on ${name}: the wrap maintains ${file}, but `
      + `${name} delivers no hidden prime, so no session is told the file exists.`;
  }
  return `Only half of this setting takes effect while silent prime is off: the wrap maintains `
    + `${file}, but the pointer that tells a session ${file} exists rides the hidden prime.`;
}

/**
 * Whether a profile declares a launch-mode key and has switched it off — the
 * difference between "disabled here" and "never offered here", which is the
 * whole content of the reason the operator reads.
 *
 * A key present but holding nothing usable (`null`, a bare `true`) is not
 * "disabled": nothing was ever offered to disable, and telling the operator
 * their engine turned a mode off would send them looking for a switch that
 * does not exist.
 * @param {object|null} engineProfile - Engine profile.
 * @param {*} mode - Launch mode key.
 * @returns {boolean}
 */
function _modeDisabledHere(engineProfile, mode) {
  const modes = engineProfile && engineProfile.launchModes;
  return Boolean(modes && typeof mode === 'string'
    && Object.prototype.hasOwnProperty.call(modes, mode)
    && modes[mode] && modes[mode].disabled === true);
}

/**
 * How an engine is named to the operator. The profile's own `name` where it has
 * one, so the modal says "Codex" rather than "codex".
 *
 * Shares `_displayName` with the client projection rather than repeating the
 * test. Its callers pass a RAW profile (`resolveProfile`, not
 * `engineClientPayload`), so this is the one place the unusable-`name` case is
 * still live server-side — and a `||` here while the projection tests the type
 * would let the two realms narrate the same profile differently.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @returns {string}
 */
function engineDisplayName(engineProfile) {
  if (!engineProfile) return 'This engine';
  return _displayName(engineProfile.name, engineProfile.id) || 'This engine';
}

/**
 * Whether one engine-conditional setting applies to a project, and what to say
 * when it does not (ADR 0013).
 *
 * The generic form of `honorsLaunchMode` / `silentPrimeDisposition`. Two was
 * never the rework signal; what makes this a mechanism rather than a third
 * instance is that the norm is retroactive — every setting whose effect is
 * engine-conditional owes a disposition and a rendered reason, and settings
 * built one at a time is how the shape stopped being a shape.
 *
 * **`level` is derived from provenance, not from the setting's importance, and
 * that is the part most likely to be "cleaned up".** A stored value that
 * differs from what the product ships is a choice the operator made, and
 * dropping it loses real intent, so it warns. A value indistinguishable from
 * the shipped default was never set by anyone, so warning about it would fire
 * an alarm on every launch about a preference nobody expressed — that records
 * at info. `silentPrime` ships `true`, so a stored `true` records; a stored
 * `false` is a choice and warns. Deriving the level is why this takes the
 * shipped default as an input: a signature without it forces every call site
 * to pick a level by hand, and the asymmetry then survives only as long as
 * each author remembers it.
 *
 * **Three answers, not two.** `applies: false` with a `reason` is the setting
 * that does nothing here. `applies: true` with a `caveat` is the setting that
 * does part of what it promises. `applies: true` with neither is the whole
 * setting working. Deriving the third state here rather than at each call site
 * is the point: a caller that composed it would decide for itself what "partly"
 * means, and the two realms would drift on the sentence the operator reads.
 *
 * @param {string} setting - Key in `ENGINE_CONDITIONAL_SETTINGS`.
 * @param {object|null} projConfig - The project's config (defaults merged).
 * @param {object|null} engineProfile - The engine the project runs on.
 * @param {{pluginGoverned?: boolean}} [facts] - Per-project facts no profile
 *   or `projConfig` carries. Only `generatedConfig` reads this today (#1268);
 *   every other row ignores the extra argument, so an omitted `facts` leaves
 *   every existing caller's answer unchanged.
 * @returns {{setting: string, value: *, applies: boolean, chosen: boolean,
 *   reason: string|null, evidence: string|null, caveat: string|null,
 *   level: 'warn'|'info'|null}} `reason` and `evidence` are null unless the
 *   setting does not apply; `caveat` is null unless it applies only partly;
 *   `level` is null only when there is nothing to say at all.
 */
function settingDisposition(setting, projConfig, engineProfile, facts) {
  const spec = Object.prototype.hasOwnProperty.call(ENGINE_CONDITIONAL_SETTINGS, setting)
    ? ENGINE_CONDITIONAL_SETTINGS[setting]
    : null;
  // A key with no entry is a caller asking about a setting nobody declared a
  // gate for. Answering "it applies" would be the silent no-op this exists to
  // end, so it is a programming error and says so.
  if (!spec) throw new TypeError(`settingDisposition: no engine gate declared for "${setting}"`);

  // `read` where a row's value is not `projConfig[setting]` — `evalAuditMode`
  // holds its flag inside an object of tunables. Scalar comparison is the
  // point: `chosen` asks whether the operator moved a value off what ships, and
  // an object is never `!==`-equal to its own default. So a row hands back a
  // scalar — the one it gates on where it gates on one, and otherwise a derived
  // answer to that same question: `generatedConfig` gates on a whole rules
  // block and reports whether any of it was moved off the shipped set.
  const stored = spec.read
    ? spec.read(projConfig)
    : (projConfig && Object.prototype.hasOwnProperty.call(projConfig, setting)
      ? projConfig[setting]
      : undefined);
  // An absent key is the shipped default, not a choice: `projectConfig.load`
  // merges defaults in, so a config that reaches here without the key came from
  // a caller holding a partial object, and neither form was set by the operator.
  const chosen = stored !== undefined && stored !== spec.shippedDefault();
  const value = stored === undefined ? spec.shippedDefault() : stored;
  // Provenance, not importance — see above. One expression, so the caveat
  // branch cannot grow a second rule for the same question.
  const level = chosen ? 'warn' : 'info';

  // The all-or-nothing gate, for the rows that declare one. A row with no
  // `applies` is not engine-gated: it takes effect everywhere and only its
  // caveat varies, so it never reaches either branch below — including the
  // no-profile one, which would otherwise report a running setting as dead.
  if (spec.applies) {
    // No profile is not evidence that a capability is absent. Saying "Codex does
    // not deliver a hidden prime" for an engine TangleClaw holds no profile for
    // states a fact nobody read — the same dishonesty this mechanism exists to
    // end, pointed at the engine instead of the setting. Reachable for a
    // connection-backed id and for an engine retired out of the roster.
    if (!engineProfile) {
      return {
        setting,
        value,
        applies: false,
        chosen,
        reason: 'TangleClaw has no profile for this engine, so it cannot say whether this setting applies here.',
        evidence: 'no engine profile',
        caveat: null,
        level
      };
    }
    if (!spec.applies(value, engineProfile, facts)) {
      return {
        setting,
        value,
        applies: false,
        chosen,
        reason: spec.reason(value, engineProfile, facts),
        evidence: spec.evidence(value, engineProfile, facts),
        caveat: null,
        level
      };
    }
  }

  const caveat = spec.caveat ? spec.caveat(value, engineProfile, projConfig) : null;
  return {
    setting,
    value,
    applies: true,
    chosen,
    reason: null,
    evidence: null,
    caveat,
    level: caveat ? level : null
  };
}

/**
 * The capability flags TangleClaw actually acts on, each mapped to what it
 * decides — the difference between a capability the product READS and one a
 * profile merely DECLARES (#1254).
 *
 * An engine profile declares more than the product consumes, and a reader
 * cannot tell which is which by looking: `supportsCoAuthor: true` on aider
 * reads exactly like `supportsConfigFile: true`, and only one of them changes
 * anything. Rendering the declared set as a capability panel would therefore
 * publish promises the product does not keep. Making the distinction exist is
 * what lets a panel show it; deciding whether to WIRE any particular unread
 * flag is a separate question per flag, and this answers none of them.
 *
 * **Nothing reads this at runtime yet — that is deliberate, not an orphan.**
 * Its consumer is the per-engine capability panel (#764), which is not built;
 * this is the input that panel renders from, and recording it here is what
 * stops the distinction being rebuilt beside it. It does not rot in the
 * meantime because the guard below keeps it true rather than leaving it as a
 * description of what somebody once believed — which is the defect #1254 was.
 *
 * `test/engine-capability-reads.test.js` holds the list to the code both ways:
 * a key here with no reader fails, and a key that gains one without being
 * added here fails too — so the set cannot quietly become a description of
 * what somebody once believed. Its reads are found by spelling, so a reader
 * must name the flag on a line that also names `capabilities` (or `caps`);
 * destructuring the flag onto its own line hides it from the guard.
 *
 * Deliberately not listed, and deliberately not deleted from the profiles:
 * `supportsSlashCommands`, `supportsCoAuthor` (with its `coAuthorFormat`
 * payload), `supportsRemote` and `supportsModes`, which describe engines
 * accurately but drive nothing; and openclaw's `capabilities.awareness`, whose
 * own `reason` text records the gap it stands for.
 */
const READ_CAPABILITIES = {
  supportsPrimePrompt: 'whether a launch may paste the prime into the pane at all',
  supportsConfigFile: 'whether TangleClaw generates this engine a project config file',
  supportsSilentPrime: 'whether the silent-prime setting applies to a project (ADR 0013)',
  supportsSubagentDispatch: 'whether a Builder session on this engine may fan out chunk work to native sub-agents (#1257)',
  startupInjection: 'the payload cap the startup-rules channel budgets the prime against',
  toolOutput: 'the tool-result cap a launch sequence pages `tc start` output against (Train 21)',
  launchSequence: 'whether a session on this engine is served its context as an acknowledged launch sequence',
  readOnlyModeMarker: 'how a wrap step recognises a pane parked in a read-only mode',
  startupDialogs: 'the screens this engine can draw before its prompt that a launch must see, leave untyped, and name as the session\'s blocker',
  wake: 'the live-probed pane signature that decides whether a session here can be judged idle, nudged, and readiness-gated before a prime paste',
  startupControl: 'whether the startup prompt can be fired through a registered native-channel adapter with a semantic receipt, or is refused as unsupported',
  privateTempRoot: 'the variable, socket suffix and byte cap a launch uses to hand the engine a private socket root instead of a shared /tmp (#1904)'
};

/**
 * The config file an engine reads from a project root, or null when it declares
 * none.
 *
 * One derivation, because three readers state it to a session — the prime's
 * rule-sources section, the pulled governance step, and the launch manifest that
 * hashes the file. Reading `configFormat.filename` in each place is how one of
 * them ends up naming a file the others do not.
 * @param {object|null} engineProfile - Engine profile
 * @returns {string|null} The filename, e.g. `CLAUDE.md`
 */
function configFilenameOf(engineProfile) {
  return (engineProfile && engineProfile.configFormat && engineProfile.configFormat.filename) || null;
}

/**
 * Get a single engine profile with availability.
 * @param {string} id - Engine profile id
 * @returns {object|null}
 */
function getWithAvailability(id) {
  const profile = resolveProfile(id);
  if (!profile) return null;

  // Connection-backed engines are reachable by definition — there is no local
  // binary to probe — so they carry availability without a detection pass.
  if (profile.connectionId) {
    return { ...profile, available: true, detectedPath: null, category: 'OpenClaw' };
  }

  const det = detectEngine(profile);
  return { ...profile, available: det.available, detectedPath: det.path };
}

/**
 * Reasoning-effort support per engine (#2188's effort axis — `engineModels`'
 * own module comment explains the shape). Declared here, in code, rather
 * than in each engine's `data/engines/*.json` profile: a CLI flag and its
 * accepted values are a launch-argument concern this file and
 * `lib/engine-models.js` already own the shell-safety contract for, and
 * keeping it here means `engineModels.validateEffortBlock` is the one place
 * that shape can go stale, not a fourth hand-maintained JSON schema.
 *
 * - `claude` — `--effort <level>`, verified directly against the installed
 *   CLI's own `--help` (2026-11-09): "Effort level for the current session
 *   (low, medium, high, xhigh, max)". Static and engine-wide: Claude's model
 *   ids (`claude-sonnet-5`, `claude-opus-5-5`, …) carry no effort suffix, so
 *   nothing here varies by selected model.
 * - `codex` — no dedicated flag at all; confirmed via `codex --help` (only a
 *   generic `-c, --config <key=value>` override) and the live
 *   `~/.codex/config.toml` already on this machine, which holds
 *   `model_reasoning_effort = "medium"`. `perModel: true` because `codex
 *   debug models` (the same JSON as the list file `_codexModels` reads) shows this
 *   differs by model — e.g. `gpt-5.6-sol` offers six levels including
 *   `ultra`, `gpt-6-luna` offers five, missing it — so Codex's levels are
 *   read from that roster per model rather than declared as one static list
 *   here. `persistent` is denied: a session at that level opens with a screen
 *   the start check does not know, so it would not start by itself (#4265).
 * - `antigravity` — still absent from this map, but not for the reason
 *   above any more: `agy --help` (#3440 live verification) now explicitly
 *   supports `--effort low|medium|high|xhigh|max` as its own orthogonal
 *   flag, independent of the baked-in `-low`/`-medium`/`-high` model-id
 *   suffixes some catalog entries also carry. Because that flag's
 *   existence and accepted values live in the INSTALLED CLI rather than
 *   being a fixed fact of the engine the way Claude's/Grok's are, #3440
 *   declares it in Antigravity's own live-synced `data/engines/antigravity.json`
 *   profile instead of here — this file's static, code-level map is for
 *   effort shapes that do not vary with what a live sync observes. Adding
 *   an `antigravity` entry here would be a second, independently-maintained
 *   place for the same fact to go stale.
 * - `grok` — `--effort <level>`, measured live on `grok 1.0.92` (b06756fd6256,
 *   #3367): `grok models`/`~/.grok/models_cache.json` reports
 *   `supports_reasoning_effort: true` for `grok-4.7` with
 *   levels `low`, `medium`, `high` (default), `xhigh`, selectable via either
 *   `--reasoning-effort <EFFORT>` or `--effort <EFFORT>` — the shorter,
 *   Claude-matching flag is used here since both are confirmed equivalent.
 *   `perModel: true` since #4265: grok 1.0.116 lists four models and
 *   `grok-4.5` has no `xhigh`. `offered` answers while no model is chosen.
 * @type {Object<string, object>}
 */
const ENGINE_EFFORT = {
  claude: { mode: 'flag', flag: '--effort', offered: ['low', 'medium', 'high', 'xhigh', 'max'] },
  codex: {
    mode: 'config', configKey: 'model_reasoning_effort', perModel: true,
    deny: { persistent: 'a session at this level opens with a screen that TangleClaw cannot pass by itself yet' }
  },
  grok: { mode: 'flag', flag: '--effort', perModel: true, offered: ['low', 'medium', 'high', 'xhigh'] }
};

/**
 * An engine id resolved to its profile — identity and capabilities, with no
 * detection pass.
 *
 * Split out from `getWithAvailability` because a caller that needs to know what
 * an engine CAN DO should not pay a `command -v` to find out, and more
 * importantly because `store.engines.get()` returns null for a virtual
 * `openclaw:<connectionId>` id. Three sites resolved engines three ways —
 * `store.engines.get` (null for a connection-backed project), a synthesized
 * `{ id }` stub (no `name`, no capabilities), and this function — so the same
 * project could be refused by the API in different words from the ones the
 * settings modal renders, and a disposition row that later reads
 * `capabilities` would silently answer from an empty object.
 *
 * @param {string} id - Engine id, plain or `openclaw:<connectionId>`.
 * @returns {object|null} The profile, or null when nothing claims that id.
 */
function resolveProfile(id) {
  if (typeof id !== 'string' || !id) return null;
  if (id.startsWith('openclaw:')) {
    const conn = store.openclawConnections.get(id.slice('openclaw:'.length));
    if (!conn) return null;
    const baseProfile = store.engines.get('openclaw') || {};
    return {
      ...baseProfile,
      id: `openclaw:${conn.id}`,
      name: `${conn.name} (OpenClaw)`,
      connectionId: conn.id
    };
  }
  const profile = store.engines.get(id);
  if (!profile) return null;
  // Attached in memory only, never written back to the loaded profile object
  // or its source JSON — see `ENGINE_EFFORT`'s own comment for why effort
  // support is declared here rather than in the profile file.
  return Object.prototype.hasOwnProperty.call(ENGINE_EFFORT, id)
    ? { ...profile, effort: ENGINE_EFFORT[id] }
    : profile;
}

/**
 * Validate an engine profile object has required fields.
 * @param {object} profile - Engine profile to validate
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateProfile(profile) {
  const errors = [];
  const required = ['id', 'name', 'command', 'interactionModel', 'configFormat', 'detection'];

  for (const field of required) {
    if (!profile[field]) {
      errors.push(`Missing required field: ${field}`);
    }
  }

  if (profile.interactionModel && !['session', 'persistent'].includes(profile.interactionModel)) {
    errors.push(`interactionModel must be "session" or "persistent", got "${profile.interactionModel}"`);
  }

  if (profile.configFormat) {
    if (!profile.configFormat.filename) errors.push('configFormat.filename is required');
    if (!profile.configFormat.syntax) errors.push('configFormat.syntax is required');
    if (!profile.configFormat.generator) errors.push('configFormat.generator is required');
  }

  if (profile.detection) {
    if (!profile.detection.strategy) errors.push('detection.strategy is required');
    if (!profile.detection.target) errors.push('detection.target is required');
  }

  if (profile.interactionModel === 'session' && !profile.launch) {
    errors.push('launch is required for session-based engines');
  }

  // Optional `errorPatterns` (#261): the regex must compile and the parser
  // must be a strategy `lib/engine-errors.js` names — a profile JSON selects
  // a parser, it never supplies one.
  errors.push(...engineErrors.validatePatterns(profile.errorPatterns));

  // Optional `models` (#2188): the flag and every offered id must be safe to
  // place in a launch command, and the roster source must be a reader
  // `lib/engine-models.js` names — a profile selects a reader, it never
  // supplies one.
  errors.push(...engineModels.validateModelsBlock(profile.models));

  return { valid: errors.length === 0, errors };
}

/**
 * Generate engine-specific config content for a project.
 * Translates the project's rules into the engine's config format.
 * @param {string} engineId - Engine profile id
 * @param {object} projectConfig - Per-project config
 * @param {string} [projectPath] - Absolute project directory. Only used to resolve
 *   the project's NAME for the switchboard section (#904), which is route-scoped;
 *   omitting it drops that section rather than guessing a name from the folder.
 * @returns {string|null} - Generated config content, or null if engine doesn't support config files
 */
function generateConfig(engineId, projectConfig, projectPath) {
  const profile = store.engines.get(engineId);
  if (!profile) {
    log.warn('Engine not found for config generation', { engineId });
    return null;
  }

  if (!profile.capabilities || !profile.capabilities.supportsConfigFile) {
    return null;
  }

  const generator = profile.configFormat.generator;

  // The carrier is classified by the FILE it lands in, not by the generator's
  // format (#1619). An operator profile pairing a shared-convention carrier
  // with a private-format generator would otherwise inline a live bearer token
  // into a tracked file.
  const carrier = profile.configFormat.filename;

  switch (generator) {
    case 'claude-md':
      return _generateClaudeMd(projectConfig, projectPath, carrier, profile);
    case 'codex-yaml':
      return _generateCodexYaml(projectConfig, projectPath, carrier, profile);
    case 'aider-conf':
      return _generateAiderConf(projectConfig, projectPath, carrier);
    case 'gemini-md':
      return _generateGeminiMd(projectConfig, `# GEMINI.md — ${GENERATED_HEADER_MARK}`, projectPath, carrier, profile);
    case 'antigravity-md':
      // A heading, not a title: this content is spliced into a file whose other
      // sections belong to the operator and to `next dev`, so it starts one
      // level down rather than claiming the document's `#`.
      return _generateGeminiMd(projectConfig, '## TangleClaw — generated; edits inside the markers are overwritten', projectPath, carrier, profile);
    default:
      log.warn('Unknown config generator', { engineId, generator });
      return null;
  }
}

/**
 * Get structured rules content for any engine.
 * Returns the text blocks that every engine config should include:
 * core rules, extension rules, global rules, and PortHub guide.
 * @param {object} projectConfig - Per-project config
 * @returns {{ coreRulesLines: string[], extensionRulesLines: string[], porthubGuide: string|null,
 *   sharedDocsGuide: string|null, globalRules: string|null, sharedDocsContent: string|null,
 *   sharedDocsContentShared: string|null, serverPort: number, serverProtocol: string }}
 *   `sharedDocsContent` is the full rendering, for an engine-private carrier;
 *   `sharedDocsContentShared` is the checkout-neutral one a committed carrier
 *   takes (#1619). Both are built; the generator selects by its carrier.
 */
function _getRulesContent(projectConfig, projectPath) {
  const coreRules = projectConfig.rules && projectConfig.rules.core ? projectConfig.rules.core : {};

  // Core rules
  const coreRulesLines = [];
  if (coreRules.changelogPerChange !== false) coreRulesLines.push('Update CHANGELOG.md with every change');
  if (coreRules.jsdocAllFunctions !== false) coreRulesLines.push('All functions must have JSDoc comments');
  if (coreRules.unitTestRequirements !== false) coreRulesLines.push('Write tests alongside implementation');
  if (coreRules.sessionWrapProtocol !== false) coreRulesLines.push('Follow session wrap protocol before ending');
  if (coreRules.porthubRegistration !== false) coreRulesLines.push('All port assignments go through PortHub');

  // Extension rules. `v === true` alone meant a rule whose value is not a
  // boolean could never reach the prose path: `loggingLevel` is the one the
  // product ships that way, and it read as a setting that did nothing on the
  // three markdown generators while two others read it straight off the config
  // (#1253). A rule that carries a value renders WITH its value.
  const extensions = projectConfig.rules && projectConfig.rules.extensions ? projectConfig.rules.extensions : {};
  const activeExtensions = Object.entries(extensions).filter(([, v]) => _rendersAsRule(v));
  const extensionRulesLines = activeExtensions.map(([rule, v]) => _ruleLabel(rule, v));

  // PortHub guide
  let porthubGuide = null;
  if (coreRules.porthubRegistration !== false) {
    const guidePath = path.join(__dirname, '..', 'data', 'porthub-guide.md');
    try {
      if (fs.existsSync(guidePath)) {
        porthubGuide = fs.readFileSync(guidePath, 'utf8').trim();
      }
    } catch (err) {
      log.warn('Failed to read PortHub guide', { guidePath, error: err.message });
    }
  }

  // Shared docs guide
  let sharedDocsGuide = null;
  {
    const guidePath = path.join(__dirname, '..', 'data', 'shared-docs-guide.md');
    try {
      if (fs.existsSync(guidePath)) {
        sharedDocsGuide = fs.readFileSync(guidePath, 'utf8').trim();
      }
    } catch (err) {
      log.warn('Failed to read shared docs guide', { guidePath, error: err.message });
    }
  }

  // Session memory guide
  let sessionMemoryGuide = null;
  {
    const guidePath = path.join(__dirname, '..', 'data', 'session-memory-guide.md');
    try {
      if (fs.existsSync(guidePath)) {
        sessionMemoryGuide = fs.readFileSync(guidePath, 'utf8').trim();
      }
    } catch (err) {
      log.warn('Failed to read session memory guide', { guidePath, error: err.message });
    }
  }

  // Global rules
  let globalRules = null;
  try {
    const content = store.globalRules.load();
    if (content && content.trim()) {
      globalRules = content.trim();
    }
  } catch (err) {
    log.warn('Failed to load global rules', { error: err.message });
  }
  // #3453 — cheap existence check, run once per carrier generation, so a
  // stale per-install copy predating the #240 canonical-source model does
  // not sit beside the real one unnoticed.
  _maybeWarnLegacyGlobalRulesFile();

  // NOTE (#595): per-project session rules are deliberately NOT assembled here
  // any more. Config generation used to be skipped wholesale for plugin-governed
  // projects, so this path delivered the rules tier to nothing on every
  // governed project. Startup rules now ship in the session prime instead —
  // `sessions.buildStartupRulesSection` — which runs per-engine at launch and
  // is not gated on file ownership. #1021 later narrowed the governed skip to
  // an OPERATIONAL block, but rules stay out of it on purpose: do not re-add
  // injection here — two delivery paths for one tier is what made the broken
  // one invisible.

  // Shared documents (via group membership)
  let sharedDocsContent = null;
  // The committed-carrier rendering: names and descriptions only (#1619).
  let sharedDocsContentShared = null;
  if (projectConfig.id) {
    try {
      const injectableDocs = store.sharedDocs.getInjectableForProject(projectConfig.id);
      if (injectableDocs.length > 0) {
        // Explicit now that an omitted classification means COMMITTED: this is
        // the full rendering, for an engine-private carrier.
        sharedDocsContent = _buildSharedDocsSection(injectableDocs, { committedCarrier: false });
        sharedDocsContentShared = _buildSharedDocsSection(injectableDocs, { committedCarrier: true });
      }
    } catch (err) {
      log.warn('Failed to load shared docs for config injection', { error: err.message });
    }
  }

  const config = store.config.load();
  // Both halves of the injected base URL must match what the server actually
  // serves, not what config intends: the plist's TANGLECLAW_PORT overrides
  // config.serverPort, and caddy mode / no-cert installs bind plain HTTP even
  // with httpsEnabled (ENG-5R2W).
  const serverPort = effectiveServerPort(config);
  const serverProtocol = effectiveServerProtocol(config);

  // AUTH-4b — when the M2M service-token gate is on, the PortHub + shared-docs
  // surfaces require a bearer token; surface the raw token so the config
  // generators can inject the required Authorization header (see
  // _serviceTokenAuthLines). When off, leave it null → nothing is injected →
  // the generated config is byte-for-byte what it was before AUTH-4 (the
  // reversibility contract).
  const serviceTokenEnabled = !!config.serviceTokenEnabled;
  const serviceToken = serviceTokenEnabled ? (config.serviceToken || null) : null;

  // Switchboard facts (#904). Only told to a project that has actually opted in
  // (#820 made the same flag gate the UI surface) — teaching a session to use a
  // channel its project has turned off is an instruction it cannot follow.
  // The name comes from the STORE rather than the directory basename: a project
  // may be named differently from its folder, and the routes are name-scoped, so
  // guessing would hand the session a 404 it has no way to diagnose.
  const medusaEnabled = projectConfig.medusaEnabled === true;
  let medusaProjectName = null;
  if (medusaEnabled && projectPath) {
    try {
      const row = store.projects.getByPath(projectPath);
      medusaProjectName = row ? row.name : null;
    } catch (err) {
      log.warn('Could not resolve the project name for the switchboard guide', { projectPath, error: err.message });
    }
  }
  // #2402: a project whose fleet answers by direct input rather than
  // `tc message send` overrides the guidance baked into the engine-private
  // carrier below. Not threaded into the committed carrier
  // (`_medusaDiscoveryLines`), which stays identical across every checkout by
  // design (#1619) — this value is per-project and would make its bytes
  // depend on local, usually-gitignored config.
  const replyGuidance = require('./project-config').resolveReplyGuidance(projectConfig).text;
  return { coreRulesLines, extensionRulesLines, porthubGuide, sharedDocsGuide, sessionMemoryGuide, globalRules, sharedDocsContent, sharedDocsContentShared, serverPort, serverProtocol, serviceTokenEnabled, serviceToken, medusaEnabled, medusaProjectName, replyGuidance };
}

/**
 * Build the service-token Authentication block injected after the API base URL
 * when the M2M gate is enabled (AUTH-4b). Returns `[]` when the gate is off or no
 * token is set, so the surrounding config is unchanged. The token applies to the
 * PortHub (`/api/ports*`) and shared-docs (`/api/shared-docs*`) surfaces.
 *
 * @param {{serviceTokenEnabled: boolean, serviceToken: string|null,
 *   serverProtocol: string, serverPort: number}} rules - The committed-carrier
 *   branch also reads `serverProtocol`/`serverPort` to build the fetch pointer.
 * @param {'md'|'comment'} [format='md'] - `md` for markdown configs (CLAUDE.md,
 *   Gemini, Codex YAML block scalar); `comment` for `#`-prefixed configs (aider).
 * @param {{committedCarrier?: boolean}} [options] - When the target file is tracked
 *   in git, emit a fetch pointer instead of the live token.
 * @returns {string[]} Lines to push into the config (no trailing blank for `comment`).
 */
function _serviceTokenAuthLines(rules, format = 'md', options = {}) {
  // An unclassified carrier fails toward SHARED — including `{}`, which the
  // object-shaped default did not cover (#1619).
  const committedCarrier = options.committedCarrier !== false;
  if (!rules || !rules.serviceTokenEnabled || !rules.serviceToken) return [];

  // A carrier the operator COMMITS must never receive the live token. The
  // engine config used to be a gitignored, engine-private file; `AGENTS.md` is
  // a shared convention that every project here tracks in git, so inlining the
  // bearer would publish it to the repo — and to anywhere that repo is pushed.
  // Name where to fetch it instead: a pointer costs one call, a committed
  // secret costs a rotation.
  if (committedCarrier) {
    const lead = format === 'comment' ? '# ' : '';
    return [
      `${lead}**TangleClaw API authentication**: PortHub (\`/api/ports*\`) and shared-docs `
        + '(`/api/shared-docs*`) require a bearer token when the M2M gate (AUTH-4) is on.',
      `${lead}The token is deliberately NOT written here — this file is tracked in git, and neither is `
        + 'this install\'s API origin. Fetch it from `$TANGLECLAW_API/api/service-token` (the origin your '
        + 'launch exported) and send it as `Authorization: Bearer <token>`.',
      ''
    ];
  }

  // Reaching here means a LIVE credential is about to be written to disk. That
  // is legitimate only for an engine-private carrier, and until #1619 it was
  // also happening for a tracked one — visible to nobody, because the only
  // evidence was the generated file itself. Say so once per write.
  log.info('Inlining the live service token into an engine-private carrier', {
    format, hint: 'a committed carrier must take the fetch pointer instead (#1619)'
  });

  if (format === 'comment') {
    return [
      '#',
      '# API authentication: PortHub (/api/ports*) and shared-docs (/api/shared-docs*)',
      '# require a bearer token. Send this header on every request:',
      `#   Authorization: Bearer ${rules.serviceToken}`
    ];
  }
  return [
    '**TangleClaw API authentication**: PortHub (`/api/ports*`) and shared-docs '
      + '(`/api/shared-docs*`) require a bearer token. Send this header on every request:',
    '',
    `\`Authorization: Bearer ${rules.serviceToken}\``,
    ''
  ];
}

/**
 * How to answer a switchboard message, said the same way in every config form
 * (#1976). A raw reply carrying inReplyTo without the launch headers is refused,
 * and one without inReplyTo records no reply, so the carrier and the order are
 * both named. `/clear` is a context boundary, never an acknowledgement.
 * @type {string}
 */
const MEDUSA_REPLY_GUIDANCE = 'Reply with `tc message send --in-reply-to <message-id> <workspace-id> "<reply>"` '
  + '(a raw send carrying `inReplyTo` needs your launch headers, or it is refused), BEFORE you mark the message handled; '
  + '`tc message owed` lists what you still owe. Never use `/clear` as an acknowledgement.';

/**
 * The checkout-neutral Medusa block for a carrier that is tracked in git.
 *
 * Same routes, no identity: the project name and the API origin are resolved by
 * the session at run time from the launch context TangleClaw exported into its
 * pane. Nothing here differs between two checkouts of one repository, which is
 * the property that makes the file safe to commit.
 *
 * Deliberately names no fallback to a checkout's own `bin/tc`: a fallback that
 * works in one checkout is the defect this block exists to remove.
 *
 * @param {'md'|'comment'} [format='md'] - `md` for markdown carriers; `comment` for `#`-prefixed ones.
 * @returns {string[]} Lines to push into the config.
 */
function _medusaDiscoveryLines(format = 'md') {
  const body = [
    'Medusa Switchboard: you can exchange messages with other TangleClaw sessions.',
    'TangleClaw runs your listener — do NOT open your own. Context, not a task: participate when a message arrives or when asked.',
    'Routes, with `<base>` = `<api>/api/sessions/<project-name>`:',
    'inbox `GET <base>/medusa/messages`; mark handled `POST <base>/medusa/read` with `{"ids": ["<id>", ...]}`;',
    'send (initiate or respond) `POST <base>/medusa/send` with `{"to": "<workspace-id>", "message": "..."}`;',
    'every write (`/read`, `/send`, `/exchanges/.../close`) is refused without your launch headers, `x-tangleclaw-launch-id: $TANGLECLAW_LAUNCH_ID` and `x-tangleclaw-project-id: $TANGLECLAW_PROJECT_ID`; `tc message` sends them for you;',
    'a coordinator (Architect, ProjectManager) bound to a rotation epoch (#2032) is answered only when the call also carries `x-tangleclaw-engine-thread`; only `tc message ...` sends that header, so a raw call following the routes above is refused once that coordinator has rotated — use `tc message` there, never a bare `curl`/`fetch`;',
    'peers `GET <base>/medusa/roster`; why a peer has not picked up `GET <base>/medusa/peers/<workspace-id>`.',
    'Resolve both placeholders at run time — they are launch facts, not repository facts, and this file is shared by every checkout:',
    '`<api>` — the `TANGLECLAW_API` your launch exported.',
    '`<project-name>` — `tc whoami`, or GET `$TANGLECLAW_API/api/tc/whoami?projectId=<id>&workspaceId=<workspace>` with BOTH values from your launch env, URL-encoded. Sending only `projectId` makes the switchboard capability report itself disabled for a session that has it.',
    'URL-encode the name into the path too: names may contain spaces.',
    'whoami ECHOES the workspace you claim — it does not validate it. Check that what comes back is the identity you were launched with (`TANGLECLAW_PROJECT_ID`, `TANGLECLAW_WORKSPACE_ID`); if the project id, name or workspace disagrees with your launch env, stop and report it rather than acting on either. What it does check is your launch id: a `tc whoami` that does not read `Launch binding: verified` means stop and report that too.',
    'Never substitute a name read from a committed file, inferred from the directory, or remembered from another session: if it resolves it addresses someone else\'s queue. If the launch context is missing or inconsistent, say so and refuse rather than guess.',
    'The INITIATOR closes an exchange, so a message you do not answer leaves the sender blocked. Reply over the same channel rather than printing into your own pane — the sender cannot see it.',
    'If you cannot continue without an answer, send with `"priority": "blocking"` (it needs your launch headers; `tc message send --priority blocking` sends them) so an unanswered message escalates instead of waiting silently. Answer one with `"inReplyTo": "<message-id>"`. A message that needs a reply stays open until you close it with `POST <base>/medusa/exchanges/<exchange-id>/close` (`tc message close`); one that needs none closes when its recipient acknowledges it.',
    'The peer route returns the wake monitor\'s latest reason code for a peer on this host, with its `meaning` (`local: false` for one it cannot see).',
    MEDUSA_REPLY_GUIDANCE
  ];
  if (format === 'comment') {
    return ['#', ...body.map((l) => `# ${l.replace(/`/g, '')}`)];
  }
  // Same `## Medusa Switchboard` heading the identity-bearing form emits: the
  // carrier's structure is unchanged, only the values inside it.
  return ['## Medusa Switchboard', '', ...body.slice(1).map((l) => `- ${l}`), ''];
}

/**
 * Where the API lives, for a carrier that is tracked in git — without writing
 * this install's origin into shared bytes (#1619).
 *
 * @param {'md'|'comment'} [format='md']
 * @returns {string[]} Lines to push into the config.
 */
function _apiOriginDiscoveryLines(format = 'md', rules = null) {
  // `rules` non-null means the carrier is engine-private and may hold the
  // literal origin; null means committed, and gets the pointer. One function
  // for both so a caller cannot reach the literal without saying which carrier
  // it is writing — the bypass the three-reviewer round found was two call
  // sites that formatted the origin inline and never consulted the classifier.
  if (rules) {
    const url = `${rules.serverProtocol}://localhost:${rules.serverPort}`;
    return format === 'comment'
      ? ['#', `# TangleClaw API base URL: ${url}`]
      : [`**TangleClaw API base URL**: \`${url}\``, ''];
  }
  const text = 'read it from the `TANGLECLAW_API` environment variable your launch exported (`tc whoami` prints it too). '
    + 'It is deliberately not written here: this file is tracked in git and shared by every checkout, while the origin is per install.';
  return format === 'comment'
    ? ['#', `# TangleClaw API base URL: ${text.replace(/`/g, '')}`]
    : [`**TangleClaw API base URL**: ${text}`, ''];
}

/**
 * The Medusa switchboard section for a generated engine config (#904).
 *
 * Sessions are expected to message each other through the switchboard and
 * nothing at startup told them it exists — PortHub gets ~30 lines with runnable
 * examples in this same file and Medusa got none, so a real, documented
 * capability was unreachable in practice. Teaching it session-to-session does
 * not persist and does not reach the next session; the generated config does.
 *
 * Built once and rendered per format for the same reason `_serviceTokenAuthLines`
 * is: four generators emit this file and a section added to one of them is an
 * engine-specific capability, which this project does not ship.
 *
 * States the base URL outright rather than pointing at a guide (#1020): the
 * guide it used to point at never carried one, and for a plugin-governed project
 * TangleClaw does not write that guide at all — so the pointer dangled and the
 * session's only option was to guess the port.
 *
 * @param {object} rules - The rules content bundle from `_getRulesContent`.
 * @param {'md'|'comment'} [format='md'] - `md` for markdown configs; `comment` for aider.
 * @param {{committedCarrier?: boolean}} [options] - A carrier the operator commits
 *   takes `_medusaDiscoveryLines` instead: same routes, no identity (#1619).
 * @returns {string[]} Lines to push into the config (empty when not opted in).
 */
function _medusaSwitchboardLines(rules, format = 'md', options = {}) {
  // An unclassified carrier fails toward SHARED — including `{}`, which the
  // object-shaped default did not cover (#1619).
  const committedCarrier = options.committedCarrier !== false;
  if (!rules || !rules.medusaEnabled) return [];
  // A committed carrier's block is the same in every checkout, INCLUDING one
  // whose project is not registered here: gating it on a resolved name would
  // make the shared bytes depend on this machine's registry, so an unregistered
  // clone would regenerate the file with the section deleted (#1619).
  if (!committedCarrier && !rules.medusaProjectName) return [];

  // A carrier the operator COMMITS must not name THIS checkout's project or this
  // machine's origin (#1619). Both differ per checkout, so shared bytes carrying
  // them produce a diff on every launch — and the wrap committed it silently,
  // which is how one checkout published its own routes to every other. A stale
  // name that 404s is the benign case; once it resolves it addresses a DIFFERENT
  // live project. Describe the route shape and where identity comes from: those
  // are launch facts, not repository facts.
  if (committedCarrier) {
    return _medusaDiscoveryLines(format);
  }

  const base = `${rules.serverProtocol}://localhost:${rules.serverPort}`;
  const api = `${base}/api/sessions/${encodeURIComponent(rules.medusaProjectName)}/medusa`;
  const replyGuidance = rules.replyGuidance || MEDUSA_REPLY_GUIDANCE;

  if (format === 'comment') {
    return [
      '#',
      '# Medusa Switchboard: you can exchange messages with other TangleClaw',
      '# sessions. TangleClaw runs your listener — do NOT open your own.',
      '# Context, not a task: participate when a message arrives or when asked.',
      `#   inbox     GET  ${api}/messages`,
      `#   handled   POST ${api}/read           {"ids": ["<id>", ...]}`,
      `#   send      POST ${api}/send           {"to": "<workspace-id>", "message": "..."} (initiate or respond)`,
      '#   Every POST is refused without your launch headers, x-tangleclaw-launch-id: $TANGLECLAW_LAUNCH_ID',
      '#   and x-tangleclaw-project-id: $TANGLECLAW_PROJECT_ID; tc message sends them for you.',
      '#   A coordinator (Architect, ProjectManager) bound to a rotation epoch (#2032) is',
      '#   answered only when the call also carries x-tangleclaw-engine-thread; only',
      '#   tc message ... sends that header, so a raw call here is refused once rotated.',
      `#   peers     GET  ${api}/roster`,
      `#   peer why  GET  ${api}/peers/<workspace-id>  (why a peer has not picked up: a reason code + meaning)`,
      '# The INITIATOR closes an exchange, so a message you do not answer',
      '# leaves the sender blocked.',
      `# ${replyGuidance.replace(/`/g, '')}`
    ];
  }
  return [
    '## Medusa Switchboard',
    '',
    'You can exchange messages with other TangleClaw sessions. TangleClaw already '
      + 'runs your WebSocket listener — do NOT register your own for this workspace '
      + '(two consumers on one id fight over the queue).',
    '',
    '**This is context, not a task.** Do not check the inbox or explore the '
      + 'switchboard unprompted — participate when a message actually arrives '
      + '(TangleClaw nudges you), or when the operator asks.',
    '',
    '| | |',
    '|---|---|',
    `| inbox | \`GET ${api}/messages\` |`,
    `| mark handled | \`POST ${api}/read\` — \`{"ids": ["<id>", ...]}\`; they leave the inbox |`,
    `| send (initiate or respond) | \`POST ${api}/send\` — \`{"to": "<workspace-id>", "message": "..."}\` |`,
    `| peers | \`GET ${api}/roster\` |`,
    `| why a peer has not picked up | \`GET ${api}/peers/<workspace-id>\` — the wake monitor's latest reason code for a peer on this host, with its \`meaning\` (\`local: false\` for one it cannot see) |`,
    '',
    'Every `POST` above is refused without your launch headers, `x-tangleclaw-launch-id: $TANGLECLAW_LAUNCH_ID` '
      + 'and `x-tangleclaw-project-id: $TANGLECLAW_PROJECT_ID`; `tc message` sends them for you.',
    '',
    'A coordinator (Architect, ProjectManager) bound to a rotation epoch (#2032) is answered only '
      + 'when the call also carries `x-tangleclaw-engine-thread`; only `tc message ...` sends that '
      + 'header, so a raw call following the routes above is refused once that coordinator has rotated.',
    '',
    '**The initiator closes an exchange**, so a message you do not answer leaves '
      + 'the sender blocked. Reply over the same channel rather than printing into '
      + 'your own pane — the sender cannot see your pane.',
    '',
    replyGuidance,
    ''
  ];
}

/**
 * The versioned chunk-boundary role projection (#1889), as lines for a
 * generated carrier -- same `(format)` shape as {@link _medusaSwitchboardLines},
 * so it plugs into the same call sites. Lazily required: `lib/chunk-boundary.js`
 * has no dependency back on this module, but every cross-module pull-in
 * elsewhere in this file is lazy, and there is no reason for this one to be
 * the exception that risks a cycle if that ever changes.
 * @param {'md'|'comment'} [format]
 * @returns {string[]}
 */
function _chunkBoundaryProjectionLines(format = 'md') {
  return require('./chunk-boundary').roleProjectionLines(format);
}

/**
 * The sub-agent parallelization authorization + Read/Write heuristic
 * guidance, for a generated engine config (#1257, A506-W2C-R6).
 *
 * Gated on BOTH halves `settingDisposition` already decides for the
 * Settings modal: the engine's own declared `supportsSubagentDispatch`
 * capability AND the project's own choice to turn the toggle on. Off,
 * unsupported, or no profile at all all answer `[]` — the same
 * default-config-untouched contract `_medusaSwitchboardLines` already holds,
 * so a project that never turned this on gets byte-for-byte the same
 * generated carrier it always did.
 *
 * @param {object|null} projectConfig - Per-project config.
 * @param {object|null} engineProfile - The project's resolved engine profile.
 * @param {'md'|'comment'} [format='md'] - `md` for markdown configs; `comment` for aider.
 * @returns {string[]} Lines to push into the config (empty when not authorized).
 */
function _subagentParallelizationLines(projectConfig, engineProfile, format = 'md') {
  const disposition = settingDisposition('subagentParallelizationEnabled', projectConfig, engineProfile);
  if (!disposition.applies || !(projectConfig && projectConfig.subagentParallelizationEnabled === true)) {
    return [];
  }
  const text = 'This project authorizes sub-agent parallelization (#1257): fan out on pure '
    + 'reading/discovery, serialize on writing or git-state mutation, and treat a sub-agent\'s '
    + 'finding as a hypothesis the primary session must verify before adopting it.';
  return format === 'comment'
    ? ['#', `# Sub-agent parallelization: ${text.replace(/`/g, '')}`]
    : [`**Sub-agent parallelization is authorized.** ${text}`, ''];
}

/**
 * Generate CLAUDE.md content for Claude Code.
 *
 * **⚠ Regeneration is destructive (#240).** This function is the sole
 * authority for `CLAUDE.md` content. It runs on every session launch
 * (`lib/sessions.js#launchSession`), on engine PATCH
 * (`lib/projects.js#updateProject`), and on startup sync
 * (`lib/projects.js#syncAllProjects`). The resulting file is
 * **overwritten in place** — there is no merge with any on-disk
 * edits. Manual edits to `CLAUDE.md` (or PR-driven raw-file edits
 * via `git`) are silently discarded the next time TC regenerates.
 *
 * To add or change global rules durably:
 *   - Edit via the landing-page gear icon → Global Rules editor
 *   - Or `PUT /api/rules/global` (256 KB body cap) — the operator's alone; a
 *     bound caller that is not the operator, including the Project Master,
 *     is refused `403 OPERATOR_ONLY`, and an unbound caller is refused
 *     earlier, by the launch binding guard, with `403 LAUNCH_BINDING_REQUIRED` (#2021)
 *   - Or call `store.globalRules.save(content)` from a node script
 *     (no body-size limit; bypasses the API parser)
 *
 * Both PR-driven approaches land the content in the DB-stored global
 * rules file (`store.globalRules.load() / .save()`), which this
 * function reads via `_getRulesContent`. Bypassing the DB and
 * committing directly to `CLAUDE.md` makes the change visible in
 * `git log` but functionally absent — see #240 for the diagnosis +
 * recovery procedure.
 *
 * The same regeneration pattern applies to `_generateCodexYaml`,
 * `_generateAiderConf`, and `_generateGeminiMd` below.
 *
 * @param {object} projectConfig - Per-project config
 * @param {string} [engineId] - Engine id the config is generated for
 *   (defaults to the builder's canonical engine for direct callers)
 * @returns {string}
 */
function _generateClaudeMd(projectConfig, projectPath, carrierFilename = 'CLAUDE.md', engineProfile = null) {
  const committedCarrier = _carrierCommitted(projectPath, carrierFilename);
  // The digest rides its OWN line, never the header line: `lib/legacy-claude-md.js`
  // compares line 0 byte-for-byte against `CLAUDE_MD_GENERATED_HEADER` to decide
  // whether an operator hand-edited the header (#1911), and appending anything to
  // that line would make every freshly-generated file read as hand-edited.
  const lines = [CLAUDE_MD_GENERATED_HEADER, _globalRulesDigestLine(), ''];
  const rules = _getRulesContent(projectConfig, projectPath);

  // The tc bootstrap line rides every carrier unconditionally — the live
  // probe showed PATH presence alone creates no discovery intent, so the
  // instruction must be in the channel the engine actually reads.
  lines.push(...tcBootstrapLines('md'), '');
  lines.push(...planDocsLine('md'), '');
  lines.push(...contextReentryLine('md'), '');
  lines.push(...controlStateLine('md'), '');
  lines.push(...workloadLine('md'), '');
  lines.push(..._subagentParallelizationLines(projectConfig, engineProfile, 'md'));

  // Core rules
  lines.push('## Core Rules (Enforced)', '');
  for (const rule of rules.coreRulesLines) {
    lines.push(`- ${rule}`);
  }
  lines.push('');

  // Extension rules
  if (rules.extensionRulesLines.length > 0) {
    lines.push('## Extension Rules', '');
    for (const rule of rules.extensionRulesLines) {
      lines.push(`- ${rule}`);
    }
    lines.push('');
  }

  // Global rules
  if (rules.globalRules) {
    lines.push(rules.globalRules, '');
  }

  // PortHub guide
  if (rules.porthubGuide) {
    lines.push(rules.porthubGuide, '');
    // CLAUDE.md is a committed carrier wherever a project tracks it, which is
    // the normal case — so it gets the same treatment as AGENTS.md: no origin,
    // no project name, and above all no live bearer token (#1619). The
    // token-in-CLAUDE.md path predates the shared-carrier rule, when this file
    // was assumed engine-private and gitignored.
    lines.push(..._apiOriginDiscoveryLines('md', committedCarrier ? null : rules));
    for (const authLine of _serviceTokenAuthLines(rules, 'md', { committedCarrier })) lines.push(authLine);
    for (const line of _medusaSwitchboardLines(rules, 'md', { committedCarrier })) lines.push(line);
    for (const line of _chunkBoundaryProjectionLines('md')) lines.push(line);
  }

  // Shared documents
  // Select, do not assume. After chunk 04 the private case is reachable here
  // too: a project that gitignores its CLAUDE.md gets `committedCarrier ===
  // false`, and it should then receive the full rendering it is entitled to
  // rather than silently lose the doc path, contents and existence check.
  // There is deliberately no `||` fallback between the two: on a committed
  // carrier that would fail open, toward the identity-bearing rendering.
  const docsForCarrier = committedCarrier ? rules.sharedDocsContentShared : rules.sharedDocsContent;
  if (docsForCarrier) {
    lines.push(docsForCarrier, '');
  }

  // Shared docs guide
  if (rules.sharedDocsGuide) {
    lines.push(rules.sharedDocsGuide, '');
  }

  // Session memory guide
  if (rules.sessionMemoryGuide) {
    lines.push(rules.sessionMemoryGuide, '');
  }

  return lines.join('\n');
}

/**
 * Build the OPERATIONAL block spliced into a plugin-governed project's
 * CLAUDE.md (#1021). Deliberately carries only how-to-reach-TangleClaw content
 * — where to read the API base URL, the tc bootstrap line, PortHub guide,
 * service-token pointer, switchboard section, shared docs, session-memory
 * guide — and none of the rules tiers:
 * core/extension/global rules are governance, the plugin's side of the line,
 * and this block lands inside a file the plugin owns.
 *
 * Where to READ the base URL is unconditional: the origin itself is a launch
 * fact, so since #1619 the block says to read `TANGLECLAW_API` rather than
 * naming this install's URL — but it still says it on every governed project,
 * because its absence is the #1020 dangling pointer. The switchboard and auth
 * helpers already return `[]` when their feature is off, so gating them here
 * would only duplicate their own gates.
 *
 * The header is an H2 on purpose — the H1 belongs to the plugin's anchor
 * document — and the token is never inlined: a governed CLAUDE.md is a
 * committed anchor file by construction, so `committedCarrier: true` emits
 * the fetch pointer (the same decision the AGENTS.md carrier records).
 *
 * @param {object} projectConfig - Per-project config
 * @param {string} projectPath - Absolute project root. Also decides the carrier
 *   classification: `git check-ignore` is asked here, and the answer controls
 *   whether this block may carry an origin, a project name or a live token.
 * @param {string} [carrierFilename='CLAUDE.md'] - The file these bytes land in.
 *   Classified by the FILE, not by the generator's format (#1619).
 * @returns {string} Markdown body for the managed block
 */
function _generateOperationalBlock(projectConfig, projectPath, carrierFilename = 'CLAUDE.md', engineProfile = null) {
  const committedCarrier = _carrierCommitted(projectPath, carrierFilename);
  const rules = _getRulesContent(projectConfig, projectPath);
  const lines = ['## TangleClaw Operational Guide — generated; edits inside the markers are overwritten', ''];

  lines.push(..._apiOriginDiscoveryLines('md', committedCarrier ? null : rules));
  // Same unconditional footing as the base URL above: how-to-reach content a
  // governed session cannot rediscover, and the carrier its engine reads.
  lines.push(...tcBootstrapLines('md'), '');
  lines.push(...planDocsLine('md'), '');
  lines.push(...contextReentryLine('md'), '');
  lines.push(...controlStateLine('md'), '');
  lines.push(...workloadLine('md'), '');
  lines.push(..._subagentParallelizationLines(projectConfig, engineProfile, 'md'));
  for (const authLine of _serviceTokenAuthLines(rules, 'md', { committedCarrier })) lines.push(authLine);
  for (const line of _medusaSwitchboardLines(rules, 'md', { committedCarrier })) lines.push(line);
  for (const line of _chunkBoundaryProjectionLines('md')) lines.push(line);

  if (rules.porthubGuide) {
    lines.push(rules.porthubGuide, '');
  }
  // Select, do not assume. After chunk 04 the private case is reachable here
  // too: a project that gitignores its CLAUDE.md gets `committedCarrier ===
  // false`, and it should then receive the full rendering it is entitled to
  // rather than silently lose the doc path, contents and existence check.
  // There is deliberately no `||` fallback between the two: on a committed
  // carrier that would fail open, toward the identity-bearing rendering.
  const docsForCarrier = committedCarrier ? rules.sharedDocsContentShared : rules.sharedDocsContent;
  if (docsForCarrier) {
    lines.push(docsForCarrier, '');
  }
  if (rules.sharedDocsGuide) {
    lines.push(rules.sharedDocsGuide, '');
  }
  if (rules.sessionMemoryGuide) {
    lines.push(rules.sessionMemoryGuide, '');
  }
  return lines.join('\n');
}

/**
 * Generate .codex.yaml content for Codex.
 * Includes full rules in the `instructions` multiline field.
 * @param {object} projectConfig - Per-project config
 * @returns {string}
 */
function _generateCodexYaml(projectConfig, projectPath, carrierFilename = '.codex.yaml', engineProfile = null) {
  const committedCarrier = _carrierCommitted(projectPath, carrierFilename);
  const lines = [`# ${GENERATED_HEADER_MARK}`, _globalRulesDigestLine('yaml')];
  const rules = _getRulesContent(projectConfig, projectPath);

  const extensions = projectConfig.rules && projectConfig.rules.extensions ? projectConfig.rules.extensions : {};
  if (extensions.loggingLevel) {
    lines.push(`logging_level: ${extensions.loggingLevel}`);
  }

  // Build instructions content with all rules
  const instrParts = [];
  // Unconditional tc bootstrap — see _generateClaudeMd for why every carrier
  // ships it.
  instrParts.push(...tcBootstrapLines('md'), '');
  instrParts.push(...planDocsLine('md'), '');
  instrParts.push(...contextReentryLine('md'), '');
  instrParts.push(...controlStateLine('md'), '');
  instrParts.push(...workloadLine('md'), '');
  instrParts.push(..._subagentParallelizationLines(projectConfig, engineProfile, 'md'));
  if (rules.coreRulesLines.length > 0) {
    instrParts.push('## Core Rules (Enforced)');
    for (const rule of rules.coreRulesLines) {
      instrParts.push(`- ${rule}`);
    }
    instrParts.push('');
  }
  if (rules.extensionRulesLines.length > 0) {
    instrParts.push('## Extension Rules');
    for (const rule of rules.extensionRulesLines) {
      instrParts.push(`- ${rule}`);
    }
    instrParts.push('');
  }
  if (rules.globalRules) {
    for (const line of rules.globalRules.split('\n')) {
      instrParts.push(line);
    }
    instrParts.push('');
  }
  if (rules.porthubGuide) {
    // Split multiline guide into individual lines for proper YAML block scalar indentation
    for (const guideLine of rules.porthubGuide.split('\n')) {
      instrParts.push(guideLine);
    }
    instrParts.push('');
    for (const line of _apiOriginDiscoveryLines('md', committedCarrier ? null : rules)) instrParts.push(line);
    for (const line of _medusaSwitchboardLines(rules, 'md', { committedCarrier })) instrParts.push(line);
    for (const line of _chunkBoundaryProjectionLines('md')) instrParts.push(line);
    for (const authLine of _serviceTokenAuthLines(rules, 'md', { committedCarrier })) instrParts.push(authLine);
  }
  const codexDocs = committedCarrier ? rules.sharedDocsContentShared : rules.sharedDocsContent;
  if (codexDocs) {
    for (const line of codexDocs.split('\n')) {
      instrParts.push(line);
    }
    instrParts.push('');
  }
  if (rules.sharedDocsGuide) {
    for (const line of rules.sharedDocsGuide.split('\n')) {
      instrParts.push(line);
    }
    instrParts.push('');
  }
  if (rules.sessionMemoryGuide) {
    for (const line of rules.sessionMemoryGuide.split('\n')) {
      instrParts.push(line);
    }
    instrParts.push('');
  }
  if (instrParts.length > 0) {
    lines.push('instructions: |');
    for (const part of instrParts) {
      lines.push(`  ${part}`);
    }
  }

  return lines.join('\n') + '\n';
}

/**
 * Relative path of the real markdown carrier `.aider.conf.yml`'s `read:` list
 * points at (#2439). Not added to `lib/tangleclaw-project-files.js`'s RELPATH
 * registry — that file is outside this change's authorized scope. If it ever
 * comes into scope, move this literal there and have both this module and
 * `writeEngineConfig` read it from one place, same as every other
 * `.tangleclaw/*` state-file name already does.
 */
const AIDER_CONVENTIONS_RELPATH = '.tangleclaw/aider-conventions.md';

/**
 * Build `.tangleclaw/aider-conventions.md` (#2439) — the real markdown
 * carrier Aider's own `read:` config loads as a read-only reference file on
 * every session. Aider parses `.aider.conf.yml` strictly as YAML config and
 * strips `#` comments before the model ever sees them, so the content
 * `_generateAiderConf` used to write as comments never reached the LLM
 * (#2439's source-verified audit). Renders the same section set
 * `_generateClaudeMd` writes in `'md'` mode — tc bootstrap, plan docs,
 * context re-entry, control state, workload, Core/Extension/Global rules,
 * PortHub guide, shared docs + guide, session memory guide.
 *
 * Written by `writeEngineConfig` as a side effect, not returned through
 * `generateConfig`'s one-string-one-file contract: Aider is the first engine
 * with a SECOND generated carrier file, and `generateConfig` is also called
 * standalone for content-preview (no `projectPath`, no intent to touch disk)
 * — folding a disk write into this file's own generator would make those
 * preview calls write files as a surprise side effect.
 * @param {object} projectConfig - Per-project config
 * @param {string} projectPath - Absolute project root
 * @returns {string}
 */
function _generateAiderConventionsMd(projectConfig, projectPath, engineProfile = null) {
  // Never committed, unlike CLAUDE.md/AGENTS.md: every other file under
  // `.tangleclaw/` (session-prime.md, ui-wrap-advisory.md, ...) is written
  // the same way, with no committed/private branch at all, because the
  // directory itself is gitignored by convention (`lib/tangleclaw-project-files.js`'s
  // whole reason to exist). Asking `_carrierCommitted` per-path here would
  // depend on this ONE file's own gitignore entry existing in a given
  // checkout rather than on the directory convention every sibling state
  // file already relies on — so this always takes the engine-private
  // rendering (live origin, live tokens, name-scoped routes), same as
  // `.aider.conf.yml` itself.
  const committedCarrier = false;
  const rules = _getRulesContent(projectConfig, projectPath);
  const lines = [`# Aider Conventions — ${GENERATED_HEADER_MARK}`, ''];

  lines.push(...tcBootstrapLines('md'), '');
  lines.push(...planDocsLine('md'), '');
  lines.push(...contextReentryLine('md'), '');
  lines.push(...controlStateLine('md'), '');
  lines.push(...workloadLine('md'), '');
  lines.push(..._subagentParallelizationLines(projectConfig, engineProfile, 'md'));

  lines.push('## Core Rules (Enforced)', '');
  for (const rule of rules.coreRulesLines) {
    lines.push(`- ${rule}`);
  }
  lines.push('');

  if (rules.extensionRulesLines.length > 0) {
    lines.push('## Extension Rules', '');
    for (const rule of rules.extensionRulesLines) {
      lines.push(`- ${rule}`);
    }
    lines.push('');
  }

  if (rules.globalRules) {
    lines.push(rules.globalRules, '');
  }

  if (rules.porthubGuide) {
    lines.push(rules.porthubGuide, '');
    lines.push(..._apiOriginDiscoveryLines('md', committedCarrier ? null : rules));
    for (const authLine of _serviceTokenAuthLines(rules, 'md', { committedCarrier })) lines.push(authLine);
    for (const line of _medusaSwitchboardLines(rules, 'md', { committedCarrier })) lines.push(line);
    for (const line of _chunkBoundaryProjectionLines('md')) lines.push(line);
  }

  const docsForCarrier = committedCarrier ? rules.sharedDocsContentShared : rules.sharedDocsContent;
  if (docsForCarrier) {
    lines.push(docsForCarrier, '');
  }

  if (rules.sharedDocsGuide) {
    lines.push(rules.sharedDocsGuide, '');
  }

  if (rules.sessionMemoryGuide) {
    lines.push(rules.sessionMemoryGuide, '');
  }

  return lines.join('\n');
}

/**
 * Generate .aider.conf.yml content for Aider.
 *
 * Carries no rules/guide content itself any more (#2439) — Aider's config
 * format maps to CLI flags with no `instructions` field, and the YAML
 * comments this used to embed them as never reached the model (Aider strips
 * `#` comments before parsing). The conventions instead live in a real
 * markdown file, `.tangleclaw/aider-conventions.md`
 * (`_generateAiderConventionsMd` above, written by `writeEngineConfig`), and
 * this file points Aider at it via `read:`.
 * @param {object} projectConfig - Per-project config
 * @returns {string}
 */
function _generateAiderConf(projectConfig, projectPath, carrierFilename = '.aider.conf.yml') {
  const lines = [`# ${GENERATED_HEADER_MARK}`, '#'];
  lines.push(
    // Deliberately names no feature by name (switchboard included) — this
    // comment is unconditional, and naming an opted-out feature here would
    // break the same silence #820/#904 require of every carrier.
    '# TangleClaw conventions live in the real markdown file below, not as',
    "# comments here — Aider parses this file strictly as YAML and strips `#`",
    '# comments before the model ever sees them, so a comment-only carrier',
    "# (this file's previous shape) never reached the LLM (#2439).",
    ''
  );

  // Real context carrier (#2439): Aider natively loads every `read:` entry as
  // a read-only reference file into the model's context on every session.
  lines.push('read:', `  - ${AIDER_CONVENTIONS_RELPATH}`, '');

  // #193 — Aider's own interactive "Add .aider* to .gitignore?" prompt blocks
  // the pane on a human answer before the pasted startup prime (or anything
  // else) is ever delivered. Suppressed unconditionally: this only turns off
  // Aider's offer to WRITE a .gitignore entry, never an operator's own one.
  lines.push('gitignore: false', '');

  // #2961 — Aider 0.86.2 defaults `detect-urls` on, so the pasted startup
  // prime's localhost API examples are treated as pages to scrape. That path
  // installs Playwright/Chromium on demand before the model sees the prime and
  // then feeds scrape failures back into the conversation. This is the exact
  // config key exposed by `aider --help` / `.aider.conf.yml`; keep it
  // unconditional because a TangleClaw carrier necessarily contains API URLs.
  lines.push('detect-urls: false', '');

  // Functional config settings
  const extensions = projectConfig.rules && projectConfig.rules.extensions ? projectConfig.rules.extensions : {};
  if (extensions.loggingLevel) {
    lines.push(`verbose: ${extensions.loggingLevel === 'debug'}`);
  }

  // Local-token / local-model ergonomics (#2439): Aider has no first-class
  // per-project model/provider configuration surface yet, so these read from
  // a NESTED `extensions.aider` object rather than top-level extension keys.
  // Top-level `extensions.*` entries are also read by `_getRulesContent` and
  // rendered as "Extension Rules" prose on every engine's carrier (CLAUDE.md
  // included) whenever `_rendersAsRule` sees a non-empty string/number/true
  // — a top-level `aiderModel` string would leak into every engine's rules
  // section as a nonsense bullet. A nested object fails that check (it is
  // neither a string, a number, nor `true`), so it renders nowhere but here.
  // Flag names verified live against installed aider 0.86.2's own `--help`
  // (2026-10-31): `--model MODEL`, `--weak-model WEAK_MODEL`, `--edit-format
  // EDIT_FORMAT`, `--openai-api-base OPENAI_API_BASE` (env var
  // AIDER_OPENAI_API_BASE) — the last is exactly the lever a fully local
  // endpoint (Ollama, a local OpenAI-compatible server) needs.
  const aiderSettings = _aiderSettings(projectConfig);
  // Dual-model Architect + Editor (#3435). Each key is written only when its
  // setting is, so a project that sets none of them regenerates the exact file
  // it always did. Flag names are Aider's own: `--architect`, `--editor-model`,
  // `--editor-edit-format`.
  if (aiderSettings.architect === true) lines.push('architect: true');
  if (aiderSettings.model) lines.push(`model: ${JSON.stringify(String(aiderSettings.model))}`);
  if (aiderSettings.editorModel) lines.push(`editor-model: ${JSON.stringify(String(aiderSettings.editorModel))}`);
  if (aiderSettings.editorEditFormat) lines.push(`editor-edit-format: ${JSON.stringify(String(aiderSettings.editorEditFormat))}`);
  if (aiderSettings.weakModel) lines.push(`weak-model: ${JSON.stringify(String(aiderSettings.weakModel))}`);
  if (aiderSettings.editFormat) lines.push(`edit-format: ${JSON.stringify(String(aiderSettings.editFormat))}`);
  if (aiderSettings.apiBase) lines.push(`openai-api-base: ${JSON.stringify(String(aiderSettings.apiBase))}`);
  // Ollama's context size for plain Aider (#3435, PRR-B B1): Aider has no
  // option for it, only a model-settings file. TangleClaw writes its own
  // (`_generateAiderModelSettings`, written by `writeEngineConfig` before this
  // file) and points Aider at it, never at the operator's own
  // `.aider.model.settings.yml`, which Aider still loads first.
  if (_aiderModelSettingsEntries(projectConfig).length > 0) {
    lines.push(`model-settings-file: ${JSON.stringify(AIDER_MODEL_SETTINGS_RELPATH)}`);
  }
  // Only the project's own explicit setting writes this. The launch mode never
  // does: this file outlives the launch that wrote it, so a `yesAlways` launch
  // writing it would make every later Interactive launch auto-confirm too. The
  // `yesAlways` launch mode stays the `--yes-always` argv it already adds.
  if (aiderSettings.yesAlways === true) lines.push('yes-always: true');

  return lines.join('\n') + '\n';
}

/**
 * Default Ollama context size (#3435): the `num_ctx` written for plain Aider in
 * the generated model-settings carrier, and the `AIDER_NUM_CTX` exported for
 * the #3434 interpreter. Aider itself has no `AIDER_NUM_CTX` option (aider
 * 0.86.2); a fixed `num_ctx` reaches it only through a model-settings file's
 * `extra_params`.
 */
const AIDER_DEFAULT_NUM_CTX = 65536;

/**
 * Relative path of TangleClaw's own Aider model-settings carrier (#3435),
 * referenced from `.aider.conf.yml` by `model-settings-file:`. Deliberately not
 * Aider's default `.aider.model.settings.yml`, which belongs to the operator.
 */
const AIDER_MODEL_SETTINGS_RELPATH = '.tangleclaw/aider-model-settings.yml';

/** Ollama's own default port; an `apiBase` on it is read as an Ollama host. */
const OLLAMA_DEFAULT_PORT = '11434';

/** Ollama's canonical local endpoint, handed to the interpreter when an Ollama main model has no configured base. */
const AIDER_DEFAULT_OLLAMA_BASE = 'http://localhost:11434';

/** The #3434 interpreter, relative to the TangleClaw install root. */
const AIDER_INTERPRETER_RELPATH = ['scripts', 'tc-aider-agent.py'];

/**
 * A project's effective Aider settings: `rules.extensions.aider`, over a
 * top-level `aider` object read as a fallback (#3435). Read-only — nothing
 * here writes either location, and the extensions object wins key by key, so
 * a project already configured there is unaffected by a stray top-level copy.
 *
 * The editor fields (`editorModel`, `editorEditFormat`) exist only for
 * Aider's architect mode, so they take effect only when `architect` is
 * exactly `true` (#3519 PRR-A W1 / #3521 PRR-B B1, Arc cross-car contract).
 * With architect false, unset or any other value, editor values a project
 * still has saved are dropped HERE, the one place every consumer reads from —
 * the generated conf, the model-settings carrier, Ollama routing,
 * `AIDER_NUM_CTX` and the interpreter argv — so none of them can see a stale
 * editor field, and a consumer added later cannot either.
 * @param {object|null} projectConfig - Per-project config
 * @returns {object} The merged, effective settings; `{}` when neither is an object.
 */
function _aiderSettings(projectConfig) {
  const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const top = projectConfig && isObj(projectConfig.aider) ? projectConfig.aider : {};
  const extensions = projectConfig && projectConfig.rules && isObj(projectConfig.rules.extensions)
    ? projectConfig.rules.extensions : {};
  const nested = isObj(extensions.aider) ? extensions.aider : {};
  const settings = { ...top, ...nested };
  if (settings.architect !== true) {
    delete settings.editorModel;
    delete settings.editorEditFormat;
  }
  return settings;
}

/**
 * Whether a value may be handed to a launch command line or pane environment:
 * a non-empty string with no control characters. Quoting makes every other
 * character safe; a newline or NUL in a model id or URL is never intended.
 * @param {*} value
 * @returns {boolean}
 */
function _launchSafeString(value) {
  return typeof value === 'string' && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * The #3434 interpreter's own argument contract, mirrored so a launch never
 * hands it a command its argparse would reject (PRR-A B1, both rounds, on
 * #3521). Taken from `scripts/tc-aider-agent.py` at PR #3520's head: `MODEL_RE`
 * for `--model` / `--editor-model` (which also refuses a leading `-`, the
 * shape argparse would read as an option), `EDIT_FORMATS` as the
 * `--editor-edit-format` choices, its `--num-ctx` range (2048..1048576, the
 * ceiling per Arc's coordinated #3520 correction), and its endpoint rule:
 * every base an absolute http(s) URL with no embedded credentials, and at
 * least one of `--ollama-api-base` / `--api-base`. An interpreter
 * that exits on its arguments exits before any fallback, so a mismatch here
 * keeps the launch plain Aider instead.
 */
const AIDER_INTERPRETER_CONTRACT = Object.freeze({
  modelRe: /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/,
  editFormats: Object.freeze(['whole', 'diff', 'diff-fenced', 'udiff', 'editor-diff', 'editor-whole']),
  minNumCtx: 2048,
  maxNumCtx: 1048576
});

/**
 * Why a base URL would fail the #3434 interpreter's `check_base_url`, or null
 * when it passes: it must be an absolute http(s) URL with a host and no
 * embedded username or password.
 * @param {*} value
 * @returns {string|null}
 */
function _interpreterBaseProblem(value) {
  if (!_launchSafeString(value)) return 'is not a usable URL';
  let url;
  try {
    url = new URL(value);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    return 'is not an absolute http(s) URL';
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.host) return 'is not an absolute http(s) URL';
  if (url.username || url.password) return 'must not embed credentials';
  return null;
}

/**
 * Whether Aider settings point at an Ollama host: an `ollama/` or
 * `ollama_chat/` model id, or an `apiBase` on Ollama's default port.
 * @param {object} settings - From {@link _aiderSettings}
 * @param {URL} url - The parsed `apiBase`
 * @returns {boolean}
 */
function _isOllamaBase(settings, url) {
  return _isOllamaModel(settings.model) || _isOllamaModel(settings.editorModel) || url.port === OLLAMA_DEFAULT_PORT;
}

/**
 * Whether a model id is routed to Ollama by Aider's provider prefix.
 * @param {*} model
 * @returns {boolean}
 */
function _isOllamaModel(model) {
  return typeof model === 'string' && /^ollama(_chat)?\//.test(model);
}

/**
 * The project's Ollama context size: `numCtx` when it is a positive integer,
 * else {@link AIDER_DEFAULT_NUM_CTX}.
 * @param {object} settings - From {@link _aiderSettings}
 * @returns {number}
 */
function _aiderNumCtx(settings) {
  return Number.isSafeInteger(settings.numCtx) && settings.numCtx > 0 ? settings.numCtx : AIDER_DEFAULT_NUM_CTX;
}

/**
 * The model-settings entries plain Aider needs (#3435): one per distinct
 * Ollama-routed primary (`model`) or `editorModel`, each fixing `num_ctx`.
 * A non-Ollama model gets none — `num_ctx` is an Ollama parameter.
 * @param {object|null} projectConfig - Per-project config
 * @returns {Array<{name: string, numCtx: number}>} Empty when no Ollama model is configured.
 */
function _aiderModelSettingsEntries(projectConfig) {
  const settings = _aiderSettings(projectConfig);
  const numCtx = _aiderNumCtx(settings);
  const names = [];
  for (const model of [settings.model, settings.editorModel]) {
    if (_isOllamaModel(model) && !names.includes(model)) names.push(model);
  }
  return names.map((name) => ({ name, numCtx }));
}

/**
 * Generate `.tangleclaw/aider-model-settings.yml` (#3435): a YAML list in
 * Aider's model-settings format giving each Ollama model a fixed
 * `extra_params.num_ctx`. Aider loads it after the operator's own model-settings
 * files, and an entry replaces any earlier settings for the same model name.
 * @param {object|null} projectConfig - Per-project config
 * @returns {string|null} The file content, or null when there is nothing to write.
 */
function _generateAiderModelSettings(projectConfig) {
  const entries = _aiderModelSettingsEntries(projectConfig);
  if (entries.length === 0) return null;
  const lines = [
    `# ${GENERATED_HEADER_MARK}`,
    '#',
    '# Ollama context size for this project\'s Aider models (#3435), referenced by',
    '# .aider.conf.yml as model-settings-file. Regenerated on every launch from the',
    '# project\'s aider settings; edit those, not this file.',
    ''
  ];
  for (const entry of entries) {
    lines.push(`- name: ${JSON.stringify(entry.name)}`, '  extra_params:', `    num_ctx: ${entry.numCtx}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Resolve how an Aider launch runs (#3435): the pane environment it needs and
 * whether it runs the #3434 agentic interpreter instead of interactive Aider.
 *
 * Pure apart from one existence check on the interpreter script (a seam).
 *
 * - **Environment.** `OLLAMA_API_BASE`, which Aider's Ollama provider reads,
 *   is exported for an http(s) Ollama base. `AIDER_NUM_CTX` (`numCtx`, else
 *   65536) is added only when the #3434 interpreter is selected for an Ollama
 *   launch (an Ollama base, or an Ollama primary/editor model on the default
 *   endpoint with no base configured); plain Aider
 *   gets its context size from the generated model-settings carrier instead
 *   ({@link _generateAiderModelSettings}). The base is `ollamaApiBase` when it is
 *   set (it names Ollama outright), otherwise `apiBase` when it points at
 *   Ollama ({@link _isOllamaBase}). An `ollamaApiBase` that is set but unusable
 *   exports nothing rather than falling through to `apiBase`.
 * - **Interpreter.** Chosen only for Aider's own autonomous posture, the
 *   `yesAlways` launch mode, when the profile honors it. Aider has no
 *   `bypassPermissions` mode, and that string is never read as one: a caller
 *   that normalizes a generic posture must pass the normalized `yesAlways`.
 *   `agenticShim: false` opts out (the key #3435 names; only `false` does).
 *   It also needs a `model` and the script on disk; when either is missing the
 *   launch stays plain Aider and `reason` says why, never a broken command.
 * - **Interpreter argv** is the #3434 contract only: `--model`, then
 *   `--editor-model` and `--editor-edit-format` only for `architect: true`.
 *   There is no `--architect`: the interpreter runs architect mode whenever it
 *   gets `--editor-model`, so architect off never sends editor fields. Every value is one quoted shell word, and any setting
 *   the interpreter would reject ({@link AIDER_INTERPRETER_CONTRACT}) refuses
 *   it, so the launch stays plain Aider with the reason.
 * - **Interpreter endpoint**: an Ollama base reaches it as `OLLAMA_API_BASE`;
 *   a generic OpenAI-compatible `apiBase` (one not already serving as the
 *   Ollama base) is passed as `--api-base`. An Ollama main model with no
 *   configured route gets Ollama's canonical default as `--ollama-api-base`
 *   ({@link AIDER_DEFAULT_OLLAMA_BASE}). Anything else with no endpoint would
 *   make the interpreter exit, so it is refused and plain Aider runs.
 *
 * @param {object|null} projectConfig - Per-project config
 * @param {object|null} engineProfile - The launch profile
 * @param {string|null|undefined} launchMode - The launch's effective mode
 * @param {object} [opts]
 * @param {string} [opts.tangleclawRoot] - Install root; defaults to this checkout.
 * @param {function(string): boolean} [opts.exists] - Seam for the script check.
 * @returns {{applies: boolean, env: Object<string,string>, interpreter: (null|{shellCommand: string, args: string[], scriptPath: string}), reason: (string|null)}}
 */
function resolveAiderLaunch(projectConfig, engineProfile, launchMode, opts = {}) {
  const out = { applies: false, env: {}, interpreter: null, reason: null };
  if (!engineProfile || engineProfile.id !== 'aider') return out;
  out.applies = true;
  const settings = _aiderSettings(projectConfig);

  const explicitOllama = settings.ollamaApiBase !== undefined && settings.ollamaApiBase !== null && settings.ollamaApiBase !== '';
  const base = explicitOllama ? settings.ollamaApiBase : settings.apiBase;
  if (_launchSafeString(base)) {
    let url = null;
    try {
      url = new URL(base);
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
    }
    if (url && (url.protocol === 'http:' || url.protocol === 'https:') && (explicitOllama || _isOllamaBase(settings, url))) {
      out.env = { OLLAMA_API_BASE: base };
    }
  }

  if (launchMode !== 'yesAlways' || !honorsLaunchMode(engineProfile, 'yesAlways')) return out;
  if (settings.agenticShim === false) {
    out.reason = 'agent interpreter turned off for this project';
    return out;
  }
  if (settings.model === undefined || settings.model === null || settings.model === '') {
    out.reason = 'agent interpreter needs an Aider model, and none is configured';
    return out;
  }
  const refuse = (why) => {
    out.reason = `agent interpreter refused: ${why}; launching plain Aider`;
    return out;
  };
  const contract = AIDER_INTERPRETER_CONTRACT;
  const isSet = (v) => v !== undefined && v !== null && v !== '';
  if (typeof settings.model !== 'string' || !contract.modelRe.test(settings.model)) {
    return refuse("--model is not a model id the interpreter accepts (a leading '-', a control character or another character outside its model-id rule)");
  }
  const argv = [['--model', settings.model]];
  // The interpreter has no --architect flag: it runs Aider's architect mode
  // exactly when it is given --editor-model. So the editor fields are sent
  // only for `architect: true` (#3519 PRR-A W1, Arc cross-car contract): with
  // architect off, editor fields a project still has saved are neither sent
  // nor validated, and the interpreter stays single-model. architect: true
  // with no editorModel cannot be honored by the interpreter; plain Aider
  // honors it through the conf's `architect: true`.
  const architect = settings.architect === true;
  if (architect) {
    if (!isSet(settings.editorModel)) {
      return refuse('architect mode needs an editorModel (the interpreter runs architect mode only with --editor-model)');
    }
    if (typeof settings.editorModel !== 'string' || !contract.modelRe.test(settings.editorModel)) {
      return refuse("--editor-model is not a model id the interpreter accepts (a leading '-', a control character or another character outside its model-id rule)");
    }
    argv.push(['--editor-model', settings.editorModel]);
    if (isSet(settings.editorEditFormat)) {
      if (!contract.editFormats.includes(settings.editorEditFormat)) {
        return refuse(`--editor-edit-format must be one of ${contract.editFormats.join(', ')}`);
      }
      argv.push(['--editor-edit-format', settings.editorEditFormat]);
    }
  }
  // The interpreter's Ollama context (#3435, PRR-B B1 round 2): owed whenever
  // the launch is Ollama — a configured Ollama base, or an ollama/ /
  // ollama_chat/ model the interpreter actually runs (the primary, or the
  // editor when architect sends it) on Ollama's default endpoint, where no
  // base is configured at all. Never for an all-non-Ollama launch.
  const ollamaLaunch = Boolean(out.env.OLLAMA_API_BASE)
    || _isOllamaModel(settings.model) || (architect && _isOllamaModel(settings.editorModel));
  if (ollamaLaunch && _aiderNumCtx(settings) < contract.minNumCtx) {
    return refuse(`numCtx is below the interpreter's minimum of ${contract.minNumCtx}`);
  }
  if (ollamaLaunch && _aiderNumCtx(settings) > contract.maxNumCtx) {
    return refuse(`numCtx is above the interpreter's maximum of ${contract.maxNumCtx}`);
  }
  // Endpoint handoff (#3521 PRR-B cross-car, #3520 contract). The interpreter
  // reads an Ollama base from OLLAMA_API_BASE (already in out.env) and an
  // OpenAI-compatible one from --api-base; with neither it exits ("no model
  // endpoint"), so TangleClaw never relies on an ambient OPENAI_API_BASE it
  // cannot see. Both bases come from the project settings only, and each must
  // pass the interpreter's own URL check.
  const ollamaBase = out.env.OLLAMA_API_BASE || null;
  if (isSet(settings.ollamaApiBase) && !ollamaBase) {
    return refuse('ollamaApiBase is set but is not a usable http(s) URL');
  }
  const apiBase = isSet(settings.apiBase) && settings.apiBase !== ollamaBase ? settings.apiBase : null;
  for (const [label, value] of [['the Ollama base', ollamaBase], ['apiBase', apiBase]]) {
    if (!value) continue;
    const why = _interpreterBaseProblem(value);
    if (why) return refuse(`${label} ${why}`);
  }
  // An active Ollama main model with no configured route runs on Ollama's own
  // default endpoint, as plain Aider does (Arc decision on #3521, keeping the
  // round-2 default-endpoint behaviour). That default is passed explicitly as
  // --ollama-api-base, since the interpreter has none of its own. It is never
  // synthesized for a non-Ollama model, and never in place of a configured
  // base that failed its check above.
  const defaultOllama = !ollamaBase && !apiBase && _isOllamaModel(settings.model) ? AIDER_DEFAULT_OLLAMA_BASE : null;
  if (!ollamaBase && !apiBase && !defaultOllama) {
    return refuse('the interpreter needs a model endpoint: set ollamaApiBase (Ollama) or apiBase (OpenAI-compatible)');
  }
  if (defaultOllama) argv.push(['--ollama-api-base', defaultOllama]);
  if (apiBase) argv.push(['--api-base', apiBase]);
  const root = typeof opts.tangleclawRoot === 'string' && opts.tangleclawRoot ? opts.tangleclawRoot : path.join(__dirname, '..');
  const scriptPath = path.join(root, ...AIDER_INTERPRETER_RELPATH);
  const exists = typeof opts.exists === 'function' ? opts.exists : (p) => fs.existsSync(p);
  if (!_launchSafeString(scriptPath) || !exists(scriptPath)) {
    out.reason = `agent interpreter not installed at ${scriptPath}; launching plain Aider`;
    return out;
  }
  if (ollamaLaunch) out.env.AIDER_NUM_CTX = String(_aiderNumCtx(settings));
  out.interpreter = {
    shellCommand: 'python3',
    args: [shellWord(scriptPath), ...argv.flatMap(([flag, ...value]) => [flag, ...value.map(shellWord)])],
    scriptPath
  };
  return out;
}

/**
 * Apply {@link resolveAiderLaunch} to a launch profile, returning a copy the
 * launch command and pane environment are both built from. A profile it does
 * not change is returned as the same object, so a non-Aider launch, or an
 * Aider launch with no Ollama base and no interpreter, is byte-for-byte what
 * it was.
 *
 * The resolved environment sits under the profile's own `launch.env`: a
 * variable the profile (or an orchestration overlay) already sets wins. With
 * the interpreter, the command becomes `python3 <script> …`, and the
 * `yesAlways` mode's own `--yes-always` argv is cleared on the copy — the
 * mode is still honored, but its Aider flag is not part of the #3434 contract.
 *
 * @param {object} engineProfile - The launch profile
 * @param {object|null} projectConfig - Per-project config
 * @param {string|null|undefined} launchMode - The launch's effective mode
 * @param {object} [opts] - As {@link resolveAiderLaunch}
 * @returns {{profile: object, resolution: object}}
 */
function applyAiderLaunchOverlay(engineProfile, projectConfig, launchMode, opts = {}) {
  const resolution = resolveAiderLaunch(projectConfig, engineProfile, launchMode, opts);
  if (!resolution.applies || (!resolution.interpreter && Object.keys(resolution.env).length === 0)) {
    return { profile: engineProfile, resolution };
  }
  const launch = engineProfile.launch || {};
  const profile = {
    ...engineProfile,
    launch: { ...launch, env: { ...resolution.env, ...(launch.env || {}) } }
  };
  if (resolution.interpreter) {
    profile.launch.shellCommand = resolution.interpreter.shellCommand;
    profile.launch.args = resolution.interpreter.args.slice();
    profile.launchModes = {
      ...engineProfile.launchModes,
      yesAlways: { ...engineProfile.launchModes.yesAlways, args: [] }
    };
  }
  return { profile, resolution };
}

/**
 * Generate GEMINI.md content for Gemini CLI (and, via the `header` param, the
 * Antigravity block — the body format is identical markdown).
 * Nearly identical to CLAUDE.md — markdown format with rules and the PortHub guide.
 * For Antigravity this is spliced into the project's `AGENTS.md` as a managed
 * block; Antigravity discovers `GEMINI.md` / `AGENTS.md` only, so the
 * `.antigravity.md` this used to be written to was never read by anything.
 * @param {object} projectConfig - Per-project config
 * @param {string} [header] - First heading line of the generated file
 * @returns {string}
 */
function _generateGeminiMd(projectConfig, header = `# GEMINI.md — ${GENERATED_HEADER_MARK}`, projectPath, carrierFilename = 'AGENTS.md', engineProfile = null) {
  const committedCarrier = _carrierCommitted(projectPath, carrierFilename);
  const lines = [header, _globalRulesDigestLine('markdown'), ''];
  const rules = _getRulesContent(projectConfig, projectPath);

  // Unconditional tc bootstrap — see _generateClaudeMd for why every carrier
  // ships it.
  lines.push(...tcBootstrapLines('md'), '');
  lines.push(...planDocsLine('md'), '');
  lines.push(...contextReentryLine('md'), '');
  lines.push(...controlStateLine('md'), '');
  lines.push(...workloadLine('md'), '');
  lines.push(..._subagentParallelizationLines(projectConfig, engineProfile, 'md'));

  // Core rules
  lines.push('## Core Rules (Enforced)', '');
  for (const rule of rules.coreRulesLines) {
    lines.push(`- ${rule}`);
  }
  lines.push('');

  // Extension rules
  if (rules.extensionRulesLines.length > 0) {
    lines.push('## Extension Rules', '');
    for (const rule of rules.extensionRulesLines) {
      lines.push(`- ${rule}`);
    }
    lines.push('');
  }

  // Global rules
  if (rules.globalRules) {
    lines.push(rules.globalRules, '');
  }

  // PortHub guide
  if (rules.porthubGuide) {
    lines.push(rules.porthubGuide, '');
    lines.push(..._apiOriginDiscoveryLines('md', committedCarrier ? null : rules));
    for (const authLine of _serviceTokenAuthLines(rules, 'md', { committedCarrier })) lines.push(authLine);
    for (const line of _medusaSwitchboardLines(rules, 'md', { committedCarrier })) lines.push(line);
    for (const line of _chunkBoundaryProjectionLines('md')) lines.push(line);
  }

  // Shared documents
  // Select, do not assume. After chunk 04 the private case is reachable here
  // too: a project that gitignores its CLAUDE.md gets `committedCarrier ===
  // false`, and it should then receive the full rendering it is entitled to
  // rather than silently lose the doc path, contents and existence check.
  // There is deliberately no `||` fallback between the two: on a committed
  // carrier that would fail open, toward the identity-bearing rendering.
  const docsForCarrier = committedCarrier ? rules.sharedDocsContentShared : rules.sharedDocsContent;
  if (docsForCarrier) {
    lines.push(docsForCarrier, '');
  }

  // Shared docs guide
  if (rules.sharedDocsGuide) {
    lines.push(rules.sharedDocsGuide, '');
  }

  // Session memory guide
  if (rules.sessionMemoryGuide) {
    lines.push(rules.sessionMemoryGuide, '');
  }

  return lines.join('\n');
}

/**
 * Build a shared documents section for engine config injection.
 * Groups docs by their group name. For reference mode, lists file paths.
 * For inline mode, reads and embeds file content.
 * Adds lock warnings for locked documents.
 *
 * The generated config is committed by managed projects and often pushed to
 * public remotes, so **every rendered path goes through `tildeHomePath`** — the
 * inline error branches included, since a "file not found" warning discloses the
 * path just as completely as a success. The `fs` calls keep the real path.
 *
 * Doc and group **names** are deliberately kept: a doc reaches this section only
 * because its group opted in per-doc via `injectIntoConfig`, and an agent cannot
 * use a doc it cannot name. That is the opposite call from
 * `projects._buildSharedDirsSection`, which withholds them — see
 * `tildeHomePath` in `lib/project-paths.js` for why the two differ.
 *
 * @param {object[]} docs - Injectable shared docs (with groupName field)
 * @returns {string}
 */
function _buildSharedDocsSection(docs, options = {}) {
  // #1619. A committed carrier must not carry the LOCK line: it names another
  // project and its `expiresAt` is wall-clock, so a single locked shared doc
  // makes the shared bytes differ on every regeneration — the same
  // silent-diff-then-silent-commit mechanism this fix exists to remove, with
  // another project's name riding along.
  //
  // Nor the doc's PATH or its inline CONTENTS. A path is install state — it
  // moves with the machine, the group's shared directory and the operator's
  // layout — and inline contents are that file's bytes at generation time. Two
  // projects on the same policy but different document paths produce different
  // tracked carriers, which is the churn this fix removes.
  //
  // Access is preserved rather than dropped (brief, point 4): the committed
  // carrier still NAMES every doc and its group, and points at the shared-docs
  // API, which serves the path and the content to whoever asks. What leaves
  // the shared bytes is the value, never the capability.
  // Fails toward shared for `{}` as well as for an omitted argument.
  const committed = options.committedCarrier !== false;
  // Group docs by groupName
  const byGroup = new Map();
  for (const doc of docs) {
    const groupName = doc.groupName || 'Unknown Group';
    if (!byGroup.has(groupName)) byGroup.set(groupName, []);
    byGroup.get(groupName).push(doc);
  }

  const lines = committed
    ? ['## Shared Documents', '',
      'These are the group\'s shared documents. Their paths, contents and lock state are install state, so they are not written here — read them through the shared-docs API: `GET $TANGLECLAW_API/api/shared-docs?groupId=<id>`.', '',
    'To find `<id>`: `GET $TANGLECLAW_API/api/groups` lists the groups your project is in, with their ids, and `GET $TANGLECLAW_API/api/groups/<id>/members` says which projects are in one.', '',
    'Send your project binding on every one of these requests: `-H "x-tangleclaw-project-id: $TANGLECLAW_PROJECT_ID" -H "x-tangleclaw-launch-id: $TANGLECLAW_LAUNCH_ID"`. Both are exported into your pane; they identify which project is asking. They are required: a shared-docs or groups request without them is refused with `403`, and with them you can read and change documents only in the groups your project belongs to — on these routes, another project\'s group or document answers `404`, as if it did not exist. Changing a document\'s registration (its file path, name or injection settings) or deleting it, and creating, changing or deleting a group or its members, are the operator\'s alone (`403 OPERATOR_ONLY`): ask the operator. Editing a document\'s contents is not a registration change; lock it first. A pane with no `TANGLECLAW_LAUNCH_ID` predates launch binding: relaunch the session.', '',
    'Any of these may be locked by another project at any moment — the API reports lock state, this file cannot, so check it there before editing.', '',
    'Send `groupId` to name the group you mean. Without it the list holds the documents of every group your project is in, never another project\'s. Lock before editing a document\'s contents.', '']
    : ['## Shared Documents', ''];

  for (const [groupName, groupDocs] of byGroup) {
    lines.push(`### ${groupName}`, '');

    for (const doc of groupDocs) {
      // Check lock status
      let lockWarning = '';
      try {
        const lock = store.documentLocks.check(doc.id);
        if (lock) {
          // A committed carrier gets NOTHING here — not even a generic
          // warning. Emitting one only while a lock happens to exist still
          // makes the shared bytes depend on live state: the same document
          // unlocked and then locked produces two different files, which is
          // the churn this fix removes, one step quieter than the holder's
          // name. The "lock before editing" instruction is unconditional
          // prose in the section header instead, where it is always true.
          lockWarning = committed
            ? ''
            : ` ⚠️ LOCKED by ${lock.lockedByProject} (expires ${lock.expiresAt})`;
        }
      } catch {
        // Ignore lock check errors
      }

      if (doc.injectMode === 'inline' && !committed) {
        // Inline mode: read and embed file content
        lines.push(`**${doc.name}**${doc.description ? ` — ${doc.description}` : ''}${lockWarning}`, '');
        try {
          if (fs.existsSync(doc.filePath)) {
            const content = fs.readFileSync(doc.filePath, 'utf8').trim();
            lines.push('```', content, '```', '');
          } else {
            lines.push(`> ⚠️ File not found: \`${tildeHomePath(doc.filePath)}\``, '');
          }
        } catch (err) {
          lines.push(`> ⚠️ Failed to read: \`${tildeHomePath(doc.filePath)}\` (${err.message})`, '');
        }
      } else {
        // Reference mode: just list file path
        let fileStatus = '';
        try {
          if (!fs.existsSync(doc.filePath)) {
            fileStatus = ' (⚠️ file not found)';
          }
        } catch {
          // Ignore
        }
        if (committed) {
          // Name and description only. `fileStatus` is a per-machine existence
          // check, so it varies too.
          lines.push(`- **${doc.name}**${doc.description ? ` — ${doc.description}` : ''}${lockWarning}`);
        } else {
          lines.push(`- **${doc.name}**: \`${tildeHomePath(doc.filePath)}\`${doc.description ? ` — ${doc.description}` : ''}${fileStatus}${lockWarning}`);
        }
      }
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

/**
 * Whether an extension rule's stored value is something to tell the agent.
 *
 * `true` is the switched-on rule. A string or a finite number is a rule that
 * carries a VALUE — `loggingLevel: 'info'` — and dropping those is what left a
 * shipped setting unrepresented in three of the five generated configs
 * (#1253). Everything else stays out: `false` and an absent key are the
 * off-switch this filter has always had, an empty string expresses nothing,
 * and an object has no one-line prose form to render.
 *
 * @param {*} value - The stored value of one `rules.extensions` key.
 * @returns {boolean}
 */
function _rendersAsRule(value) {
  if (value === true) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Convert a rule key to the sentence the generated config carries.
 *
 * A label may be a function of the value, so a rule that carries one reads as
 * an instruction rather than a key-colon-value pair; a value-carrying rule
 * without an entry still names its value rather than silently dropping it.
 *
 * @param {string} rule - Rule key
 * @param {*} [value] - The rule's stored value, for the rules that carry one
 * @returns {string}
 */
function _ruleLabel(rule, value) {
  const labels = {
    identitySentry: 'Verify identity with sentry checks',
    docsParity: 'Update docs in same commit as code changes',
    decisionFramework: 'Use decision framework before adding code',
    zeroDebtProtocol: 'Zero tech debt protocol',
    independentCritic: 'Independent Critic review after medium+ work',
    adversarialTesting: 'Adversarial stress testing',
    loggingLevel: (level) => `Log at the "${level}" level`
  };
  const label = labels[rule];
  if (typeof label === 'function') return label(value);
  if (label) return label;
  return value === true ? rule : `${rule}: ${value}`;
}

/**
 * Validate rule injection parity across all engines with config file support.
 * Generates config for each engine using a full rule set and checks that
 * core rules, PortHub guide, and global rules are present.
 * Callable from tests and the Independent Critic.
 * @returns {{ valid: boolean, engines: { id: string, valid: boolean, errors: string[] }[] }}
 */
function validateParity() {
  const profiles = store.engines.list().filter(p =>
    p.capabilities && p.capabilities.supportsConfigFile
  );

  const projectConfig = {
    rules: {
      core: {
        changelogPerChange: true,
        jsdocAllFunctions: true,
        unitTestRequirements: true,
        sessionWrapProtocol: true,
        porthubRegistration: true
      },
      extensions: { identitySentry: true }
    }
  };

  const results = [];
  let allValid = true;

  for (const profile of profiles) {
    const errors = [];
    // Aider's rules/guide content lives in a SECOND carrier file since #2439
    // (`.aider.conf.yml`'s own `read:` pointer, rendered by
    // `_generateAiderConventionsMd`) — every other engine still renders
    // everything into the one file `generateConfig` returns, so only aider
    // needs its check to span both.
    const content = profile.id === 'aider'
      ? `${generateConfig('aider', projectConfig)}\n${_generateAiderConventionsMd(projectConfig, null, profile)}`
      : generateConfig(profile.id, projectConfig);

    if (content === null) {
      errors.push('generateConfig returned null — generator may be missing or mismatched');
      results.push({ id: profile.id, valid: false, errors });
      allValid = false;
      continue;
    }

    // Core rules check
    if (!content.includes('CHANGELOG') && !content.includes('changelog')) {
      errors.push('Missing CHANGELOG rule');
    }
    if (!content.includes('JSDoc') && !content.includes('jsdoc') && !content.includes('JSdoc')) {
      errors.push('Missing JSDoc rule');
    }
    if (!content.includes('test') && !content.includes('Test')) {
      errors.push('Missing test/unit-test rule');
    }
    if (!content.includes('session wrap') && !content.includes('session') && !content.includes('Session')) {
      errors.push('Missing session wrap protocol rule');
    }

    // PortHub reference check
    if (!content.includes('Port Management') && !content.includes('TangleClaw API') && !content.includes('PortHub')) {
      errors.push('Missing PortHub guide or API reference');
    }

    // Global rules check
    if (!content.includes('Global Rules') && !content.includes('global') && !content.includes('Global')) {
      errors.push('Missing global rules');
    }

    // Shared docs guide check
    if (!content.includes('Shared Documents') && !content.includes('Shared Docs Guide') && !content.includes('shared-docs')) {
      errors.push('Missing shared docs guide');
    }

    const engineValid = errors.length === 0;
    if (!engineValid) allValid = false;
    results.push({ id: profile.id, valid: engineValid, errors });
  }

  return { valid: allValid, engines: results };
}

/**
 * Validate that all engine profiles have the statusPage field defined.
 * Engines with known upstream providers must have adapter and url.
 * Returns parity result with per-engine details.
 * @returns {{ valid: boolean, engines: { id: string, valid: boolean, errors: string[] }[] }}
 */
function validateStatusParity() {
  const profiles = store.engines.list();
  const results = [];
  let allValid = true;

  for (const profile of profiles) {
    const errors = [];

    if (!('statusPage' in profile)) {
      errors.push('Missing statusPage field — must be an object or null');
    } else if (profile.statusPage !== null) {
      if (!profile.statusPage.adapter) {
        errors.push('statusPage.adapter is required');
      }
      if (!profile.statusPage.url) {
        errors.push('statusPage.url is required');
      }
    }

    const valid = errors.length === 0;
    if (!valid) allValid = false;
    results.push({ id: profile.id, valid, errors });
  }

  return { valid: allValid, engines: results };
}


/**
 * Resolve {{TANGLECLAW_DIR}} placeholders in hook command strings.
 *
 * **The substitution arrives already quoted, so a caller must never add quotes
 * of its own.** The install path is the only part of these commands that comes
 * from outside the code, so making the substitution shell-safe is what makes
 * every command safe — as opposed to each emission site restating the rule,
 * which is how one site shipped unquoted while the site fifteen lines above it
 * carried a comment explaining the hazard (#759).
 *
 * `'<dir>'/data/hooks/x.sh` is one shell word: adjacent quoted and unquoted
 * segments concatenate, and the trailing segment is a literal this file writes.
 *
 * @param {string} str - Command string with placeholders
 * @param {string} [dir] - Install root; defaults to this checkout. A parameter
 *   so a test can pass a hostile path without relocating the install.
 * @returns {string}
 */
function _resolveHookPlaceholders(str, dir) {
  const tangleClawDir = dir === undefined ? path.join(__dirname, '..') : dir;
  return str.replace(/\{\{TANGLECLAW_DIR\}\}/g, () => shellWord(tangleClawDir));
}

/**
 * Deep-clone a hooks object and resolve all {{TANGLECLAW_DIR}} placeholders.
 * @param {object} hooks - Raw hooks declaration from template
 * @param {string} [dir] - Install root, forwarded to {@link _resolveHookPlaceholders};
 *   defaults to this checkout. A parameter so a test can drive the real write
 *   path with a hostile install path without relocating the install.
 * @returns {object}
 */
function _resolveHooksObject(hooks, dir) {
  const resolved = JSON.parse(JSON.stringify(hooks));
  for (const eventName of Object.keys(resolved)) {
    const entries = resolved[eventName];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry.hooks && Array.isArray(entry.hooks)) {
        for (const hook of entry.hooks) {
          if (hook.command && typeof hook.command === 'string') {
            hook.command = _resolveHookPlaceholders(hook.command, dir);
          }
        }
      }
    }
  }
  return resolved;
}

/**
 * The canonical, machine-stable root `syncEngineHooks` resolves hook
 * commands against (#3313) — `lib/tangleclaw-home.js`'s one base directory
 * for this install, read through the `_internal.canonicalInstallRoot` test
 * seam. Never the checkout `lib/engines.js` happens to be running from:
 * that checkout can be a mutable builder/lane clone that resets, switches
 * branch, or is deleted mid-sprint, orphaning any hook command that named
 * it directly (the defect this issue reports).
 * @returns {string}
 */
function _canonicalInstallRoot() {
  return _internal.canonicalInstallRoot();
}

/**
 * Where this sync keeps its own stable copies of `TC_HOOK_SCRIPTS` —
 * matching the `{{TANGLECLAW_DIR}}/data/hooks/<script>` shape
 * `_buildBaselineHooks` already emits, so resolving `{{TANGLECLAW_DIR}}`
 * against {@link _canonicalInstallRoot} lands exactly here.
 * @returns {string}
 */
function _canonicalHooksDir() {
  return path.join(_canonicalInstallRoot(), 'data', 'hooks');
}

/**
 * Copy this running process's own `data/hooks/<TC_HOOK_SCRIPTS>` into the
 * canonical hooks directory (#3313 AC#1) — the "synced from the active
 * production server release" half: whichever checkout is actually running
 * `syncEngineHooks` right now (every call site is server-internal —
 * `lib/sessions.js`, `lib/projects.js`, `lib/session-rules-refresh.js` —
 * so this is always the live server's own checkout, never an unrelated
 * CLI invocation) refreshes the canonical copy on every sync. Refreshes a
 * script only when its content has drifted (byte-for-byte compare, the
 * same refresh-if-drifted convention `lib/git-template.js#installGlobalTemplate`
 * already uses), so a settled install's mtime/inode never churns on a
 * no-op sync. Best-effort: a failure here is logged and does not throw —
 * the hooks-file write still proceeds against whatever copy (fresh or
 * stale) already sits at the canonical path.
 *
 * `TC_HOOK_SCRIPTS` also names a pair of codex scripts, but only the Claude
 * ones ship in `data/hooks/` today — the codex pair is listed there
 * purely for {@link _isTangleClawHookEntry}'s OWNERSHIP recognition
 * (so a future codex-emitted entry is already recognized as TangleClaw's
 * own), not because `_buildBaselineHooks` can reach them yet (no engine
 * profile sets `silentPrimeScript`/`silentRulesScript` to either name). A
 * source script that does not exist on disk is this expected, benign
 * "not shipped yet" case — skipped silently, never counted as `failed`
 * or logged, since every sync would otherwise warn about it forever.
 * @returns {{dir: string, refreshed: string[], failed: Array<{script: string, error: string}>}}
 */
function _syncCanonicalHookScripts() {
  const dir = _canonicalHooksDir();
  const refreshed = [];
  const failed = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    log.warn('Could not create the canonical hooks directory', { dir, error: err.message });
    return { dir, refreshed, failed: TC_HOOK_SCRIPTS.map((script) => ({ script, error: err.message })) };
  }
  for (const script of TC_HOOK_SCRIPTS) {
    const sourcePath = path.join(__dirname, '..', 'data', 'hooks', script);
    const destPath = path.join(dir, script);
    let source;
    try {
      source = fs.readFileSync(sourcePath);
    } catch (err) {
      if (err.code === 'ENOENT') continue; // not shipped for this engine yet — benign
      failed.push({ script, error: err.message });
      log.warn('Could not read a canonical hook script\'s source', { script, sourcePath, error: err.message });
      continue;
    }
    try {
      let current = null;
      try { current = fs.readFileSync(destPath); } catch { /* not yet synced */ }
      if (current !== null && current.equals(source)) continue;
      stagedWrite.writeAtomic(destPath, source, 'tc-hook-sync');
      fs.chmodSync(destPath, 0o755);
      refreshed.push(script);
    } catch (err) {
      failed.push({ script, error: err.message });
      log.warn('Could not sync a canonical hook script', { script, sourcePath, destPath, error: err.message });
    }
  }
  return { dir, refreshed, failed };
}

/**
 * Drop any baseline `SessionStart` entry whose referenced hook script does
 * not actually exist at the canonical hooks directory, checked AFTER
 * {@link _syncCanonicalHookScripts} has run (#3313, R-Gate R1 WARNING on
 * PR #3339) — a sync failure (disk full, permissions, a first-time sync
 * that never succeeded) must never leave a project's hook command pointing
 * at a script that genuinely is not there: no hook at all is strictly
 * safer than one guaranteed to fail at every session start. Checks the
 * real filesystem, not `_syncCanonicalHookScripts`'s own return value, so
 * a sync that failed to REFRESH a script still keeps writing the hook
 * when an earlier, still-usable (if stale) copy survives on disk —
 * exactly the "no usable prior copy" distinction the finding draws.
 * @param {object} hooks - `_buildBaselineHooks`'s own output (placeholders unresolved).
 * @param {string} projectPath - For the log line naming which project was affected.
 * @returns {object}
 */
function _dropUnavailableHookEntries(hooks, projectPath) {
  const entries = hooks.SessionStart;
  if (!Array.isArray(entries) || entries.length === 0) return hooks;
  const dir = _canonicalHooksDir();
  const available = new Set(TC_HOOK_SCRIPTS.filter((script) => {
    try { return fs.statSync(path.join(dir, script)).isFile(); } catch { return false; }
  }));
  const kept = entries.filter((entry) => {
    const hook = entry.hooks && entry.hooks[0];
    const match = hook && typeof hook.command === 'string' && /\/data\/hooks\/([^/\s]+\.sh)/.exec(hook.command);
    const script = match ? match[1] : null;
    if (script && !available.has(script)) {
      log.warn('Dropping a TangleClaw hook entry whose script is missing at the canonical path — no hook is safer than one guaranteed to fail', {
        projectPath, script, canonicalHooksDir: dir
      });
      return false;
    }
    return true;
  });
  if (kept.length === entries.length) return hooks;
  const result = { ...hooks };
  if (kept.length) result.SessionStart = kept;
  else delete result.SessionStart;
  return result;
}

/**
 * Whether `existingHooks` already carries a TangleClaw-owned entry whose
 * command names a root OTHER than the canonical one about to be written
 * (#3313 AC#2's "detects... a hook path pointing at a non-canonical lane
 * checkout"). `_mergeBaselineHooks` already replaces every TangleClaw-owned
 * entry unconditionally on every sync regardless of this check, so a stale
 * path self-heals on the very next sync either way — this only decides
 * whether to log the migration as a distinct, named event rather than an
 * ordinary resync.
 * @param {*} existingHooks - The on-disk `hooks` object, if any.
 * @param {string} canonicalRoot
 * @returns {boolean}
 */
function _hasNonCanonicalHookEntry(existingHooks, canonicalRoot) {
  if (!existingHooks || typeof existingHooks !== 'object' || Array.isArray(existingHooks)) return false;
  for (const entries of Object.values(existingHooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!_isTangleClawHookEntry(entry)) continue;
      for (const hook of entry.hooks) {
        if (typeof hook.command === 'string' && !hook.command.includes(canonicalRoot)) return true;
      }
    }
  }
  return false;
}

// Basenames of every hook script TangleClaw emits into a project's
// .claude/settings.local.json (the tracked settings.json is retired from, never
// written to — see the location constants below). Ownership is decided by these rather than by the resolved
// install path, so an install the operator has since MOVED still recognises its own
// old entries and reconciles them instead of orphaning a duplicate beside them.
//
// The basename IS the identity, so a MOVE is survivable but a RENAME is not:
// renaming an entry here makes every already-written settings.json entry read as
// operator-authored, and `_mergeBaselineHooks` then preserves the dead path forever
// (#1007). RENAMING ANYTHING IN THIS LIST REQUIRES ADDING THE OLD BASENAME TO
// `TC_LEGACY_HOOK_MARKERS` BELOW — the retirement list is what carries a rename
// across installs that were configured before it.
const TC_HOOK_SCRIPTS = ['sessionstart-prime-claude.sh', 'sessionstart-rules-claude.sh', 'sessionstart-verify-rules-claude.sh', 'sessionstart-prime-codex.sh', 'sessionstart-rules-codex.sh'];

// Hooks TangleClaw wrote in the PRE-PLUGIN era and is still responsible for
// removing. The V1 methodology layer emitted `python3 "$CLAUDE_PROJECT_DIR/tools/
// product-hook" <phase>` entries; #538/#570 deleted that layer, and a leftover Stop
// entry must be cleared or it fires the retired vendored gate alongside the plugin's.
//
// Scoped to the vendored script by NAME, which is the same marker `governanceState`
// already uses for `governed-vendored` (see `tools/product-hook` below). The old code
// achieved this cleanup by clearing the ENTIRE hooks block, which is what made it
// destroy operator hooks (#752) — an unconditional "drop any Stop hook" rule cannot
// tell a retired gate from a formatter the operator wrote.
//
// The SessionStart pair joined this list when Train 5 (#982) split the scripts per
// engine — `sessionstart-prime.sh` → `sessionstart-prime-claude.sh`, same for rules.
// That rename changed the ownership identity, so 25 already-written entries across 24
// projects went unrecognised and were preserved as foreign on every regen, each firing
// a "No such file or directory" hook error at every session start (#1007). The same
// markers also retire the older orphans still naming a pre-move install path, which
// are unrecognised for both reasons at once.
//
// Each marker carries its `data/hooks/` directory so it cannot substring-match the
// very variants that replaced it: `data/hooks/sessionstart-prime.sh` is not a
// substring of `data/hooks/sessionstart-prime-claude.sh`.
const TC_LEGACY_HOOK_MARKERS = [
  'tools/product-hook',
  'data/hooks/sessionstart-prime.sh',
  'data/hooks/sessionstart-rules.sh'
];

/**
 * Whether a hooks-array entry is one TangleClaw emitted.
 *
 * Both settings files are shared with the operator: `.claude/settings.json` is where
 * the Claude Code docs tell them to put a project-wide hook, and `settings.local.json`
 * is where their per-machine permissions live. TangleClaw owns only the entries it
 * writes and must be able to name them exactly in either, because the alternative
 * (replacing the whole block) silently discarded every hook the operator put there,
 * on every session launch (#752).
 * @param {*} entry - One element of a `hooks[<Event>]` array.
 * @returns {boolean}
 */
function _isTangleClawHookEntry(entry) {
  if (!entry || !Array.isArray(entry.hooks)) return false;
  return entry.hooks.some((h) => {
    if (!h || typeof h.command !== 'string') return false;
    if (TC_HOOK_SCRIPTS.some((script) => h.command.includes(`data/hooks/${script}`))) return true;
    // Ours historically, and still ours to retire.
    return TC_LEGACY_HOOK_MARKERS.some((marker) => h.command.includes(marker));
  });
}

/**
 * Reconcile TangleClaw's baseline hooks into an existing hooks object.
 *
 * Merges rather than replaces: TangleClaw's own previous entries are dropped and its
 * current ones added, while every foreign event and every foreign entry within a
 * shared event survives verbatim — including shapes this function does not
 * understand, which are passed through untouched rather than normalized away.
 *
 * An event left with no entries is removed, so TangleClaw retiring a hook does not
 * leave an empty array behind; an event that still holds foreign entries is kept even
 * when TangleClaw no longer emits into it.
 * @param {object|undefined} existingHooks - The on-disk `hooks` object, if any.
 * @param {object} baselineHooks - TangleClaw's current emission (already resolved).
 * @returns {{ hooks: object, preservedForeign: number, replacedOwn: number }}
 */
function _mergeBaselineHooks(existingHooks, baselineHooks) {
  const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const existing = isPlainObject(existingHooks) ? existingHooks : {};
  const merged = {};
  let preservedForeign = 0;
  let replacedOwn = 0;

  for (const [event, entries] of Object.entries(existing)) {
    if (!Array.isArray(entries)) {
      // Not a shape this function models. Preserving it verbatim is strictly safer
      // than dropping something an operator or a future Claude Code version wrote.
      merged[event] = entries;
      continue;
    }
    const foreign = entries.filter((entry) => {
      if (_isTangleClawHookEntry(entry)) { replacedOwn += 1; return false; }
      return true;
    });
    preservedForeign += foreign.length;
    if (foreign.length > 0) merged[event] = foreign;
  }

  for (const [event, entries] of Object.entries(baselineHooks || {})) {
    if (!Array.isArray(entries)) continue;
    merged[event] = Array.isArray(merged[event]) ? merged[event].concat(entries) : entries.slice();
  }

  return { hooks: merged, preservedForeign, replacedOwn };
}

/**
 * The SessionStart sources TangleClaw's prime and rules hooks fire on (#1761).
 * An exact-alternatives matcher, which Claude Code matches against the hook's
 * `source`.
 * @type {string}
 */
const SESSION_START_REENTRY_MATCHER = 'startup|clear|compact';

/**
 * Build engine-level baseline hooks based on per-project config and engine
 * capability. syncEngineHooks writes these as the project's hooks block.
 * Currently only emits a SessionStart entry for silent prime delivery (#103)
 * when the project has opted in AND the engine advertises support. Both gates
 * must be true — keeping them symmetric with launchSession's silentPrime
 * derivation prevents an orphaned hook from being written for an engine that
 * cannot actually use it (Critic M1).
 * Rules ride a SEPARATE entry from the prime (#749), one per shard. They are
 * two channels, not two sections of one: the engine enforces its output cap by
 * replacing a payload with a preview rather than shortening it, so anything
 * sharing a channel with a large payload can be dropped whole and silently —
 * which is precisely how operator rules stopped arriving. Separate entries mean
 * the prime's growth and the rule set's growth can no longer harm each other.
 *
 * Both fire on `startup`, `clear` and `compact` (#1761): `/clear` and a
 * compaction drop the context these hooks delivered, and the engine names the
 * cause in the hook's `source`. `resume` and `fork` are left out because they
 * keep the transcript, so nothing was lost. The prime hook reads `source` to
 * put a re-entry preamble first; the rules hook reads it to post its delivery
 * receipt on `startup` only.
 *
 * Last comes the check of the rule files (#4424), for an engine whose profile
 * names a script for it and for no other: there is no default, so an engine
 * nobody decided about gets none. It is registered with no rule in force too,
 * because files that should be gone are a difference like any other.
 *
 * @param {object} projConfig - Per-project config (loaded by store.projectConfig.load)
 * @param {object|null} [engineProfile] - Engine profile for capability gating; when omitted, no engine-gated entries are emitted
 * @param {number} [ruleShardCount=0] - Number of rule shards to register. The
 *   caller computes it, because this function is reached from a module that
 *   must not require `sessions` (it would close a require cycle).
 * @returns {object} Hooks object shaped like { SessionStart: [ ... ] }
 */
function _buildBaselineHooks(projConfig, engineProfile, ruleShardCount = 0) {
  const hooks = {};
  // The same question the modal and the launch record ask, so the same owner
  // answers it. Spelled by hand here, this site would keep the old rule the day
  // the gate grows a second condition — and the operator would then read a live
  // toggle, a green save, and get no startup hook.
  if (silentPrimeDisposition(projConfig, engineProfile) === 'on') {
    const primeScript = engineProfile && engineProfile.silentPrimeScript ? engineProfile.silentPrimeScript : 'sessionstart-prime-claude.sh';
    const rulesScript = engineProfile && engineProfile.silentRulesScript ? engineProfile.silentRulesScript : 'sessionstart-rules-claude.sh';
    const entries = [
      {
        matcher: SESSION_START_REENTRY_MATCHER,
        hooks: [
          {
            type: 'command',
            command: `{{TANGLECLAW_DIR}}/data/hooks/${primeScript}`,
            statusMessage: 'Loading session prime...'
          }
        ]
      }
    ];
    for (let i = 1; i <= ruleShardCount; i += 1) {
      entries.push({
        matcher: SESSION_START_REENTRY_MATCHER,
        hooks: [
          {
            type: 'command',
            command: `{{TANGLECLAW_DIR}}/data/hooks/${rulesScript} ${i}`,
            statusMessage: ruleShardCount === 1
              ? 'Loading project rules...'
              : `Loading project rules (${i}/${ruleShardCount})...`
          }
        ]
      });
    }
    if (engineProfile && engineProfile.silentRulesCheckScript) {
      entries.push({
        matcher: SESSION_START_REENTRY_MATCHER,
        hooks: [
          {
            type: 'command',
            command: `{{TANGLECLAW_DIR}}/data/hooks/${engineProfile.silentRulesCheckScript}`,
            statusMessage: 'Checking the rule files...'
          }
        ]
      });
    }
    hooks.SessionStart = entries;
  }
  return hooks;
}

/**
 * Whether a project has opted into hands-off repo footprint (#1485, Ruling
 * A505-R3 / R3.2): once true, TangleClaw never creates or modifies anything
 * TRACKED in the project's git index. One predicate, read by every writer
 * (`writeEngineConfig` below, and the wrap record-only gate in
 * `lib/wrap-pipeline.js` / `lib/wrap-steps/commit.js` / `lib/wrap-steps/
 * pr-check.js`) rather than a per-writer toggle, which drifts (#1485's own
 * "Recommended Fix" comment on the issue).
 * @param {object|null|undefined} projectConfig
 * @returns {boolean}
 */
function isHandsOffRepo(projectConfig) {
  return Boolean(projectConfig && projectConfig.repoFootprint === 'hands-off');
}

// The untracked sibling a hands-off project's operational guide lands in
// instead of the tracked `CLAUDE.md` (#1485). Never added to
// `SHARED_CONVENTION_CARRIERS` — nothing else reads or co-owns it.
const HANDS_OFF_CARRIER_FILENAME = 'CLAUDE.local.md';

// The two per-clone exclude lines a hands-off project needs (#1485): its own
// state directory, and the untracked carrier above. `.gitignore` is a
// tracked file and hands-off mode may not touch it, so these go in
// `.git/info/exclude` instead — per-clone, never committed, exactly the
// property this mode needs.
const HANDS_OFF_GIT_EXCLUDE_LINES = ['.tangleclaw/', HANDS_OFF_CARRIER_FILENAME];

/**
 * Ensures `.git/info/exclude` carries both hands-off exclude lines, without
 * touching the operator's own tracked `.gitignore` (#1485). `git init` does
 * not create `.git/info/` itself on every git version/template — this
 * creates it on demand rather than skipping whenever a freshly initialized
 * repo has not lazily grown it yet, since a hands-off project with no
 * exclude file would still show `.tangleclaw/`/`CLAUDE.local.md` as
 * untracked in `git status`, exactly the pollution this mode exists to
 * prevent. A no-op only when `.git` itself is not a real directory — a bare
 * repo, or a linked worktree whose `.git` is a file pointing at the common
 * dir — since per-clone excludes belong to the main checkout there, not
 * this one, and nothing else here needs to resolve it.
 * @param {string} projectPath
 * @returns {void}
 */
function _ensureHandsOffGitExclude(projectPath) {
  const gitDir = path.join(projectPath, '.git');
  let gitDirStat;
  try {
    gitDirStat = fs.statSync(gitDir);
  } catch {
    return;
  }
  if (!gitDirStat.isDirectory()) return;

  const infoDir = path.join(gitDir, 'info');
  try {
    fs.mkdirSync(infoDir, { recursive: true });
  } catch (err) {
    log.warn('Could not create .git/info for hands-off mode', { projectPath, error: err.message });
    return;
  }

  const excludePath = path.join(infoDir, 'exclude');
  let existing = '';
  try {
    existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  } catch (err) {
    log.warn('Could not read .git/info/exclude for hands-off mode', { projectPath, error: err.message });
    return;
  }
  const have = new Set(existing.split('\n').map((l) => l.trim()).filter(Boolean));
  const missing = HANDS_OFF_GIT_EXCLUDE_LINES.filter((l) => !have.has(l));
  if (missing.length === 0) return;

  const prefix = existing.length && !existing.endsWith('\n') ? `${existing}\n` : existing;
  try {
    fs.writeFileSync(excludePath, `${prefix}${missing.join('\n')}\n`, 'utf8');
  } catch (err) {
    log.warn('Could not update .git/info/exclude for hands-off mode', { projectPath, error: err.message });
  }
}

/**
 * Whether `projectPath` or any ancestor directory, ON DISK, has a `.git`
 * entry (a directory for an ordinary repo, or a file for a linked
 * worktree/submodule) — the filesystem fact `git`'s own exit code cannot be
 * trusted to answer when its ENVIRONMENT is wrong (#1485, I-Gate Round 4,
 * `GIT_DIR` pointed at a nonexistent path). Walking to the filesystem root
 * rather than stopping at the first miss, because the marker can sit in any
 * ancestor, exactly like git's own repository discovery.
 * @param {string} projectPath
 * @returns {boolean}
 */
function _hasGitMarkerOnDisk(projectPath) {
  let dir = path.resolve(projectPath);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Whether `relPath` is tracked in `projectPath`'s git INDEX right now —
 * distinct from `.gitignore`/`.git/info/exclude`, which only stop a NEW path
 * from being added and do nothing to one already committed (#1485, I-Gate
 * Round 1 Finding 1, #5798923613). `git ls-files --error-unmatch` is the
 * direct question, and its exit code distinguishes three cases, not two:
 * `0` the path IS tracked, `1` the pathspec matched nothing (genuinely
 * untracked — `git`'s own documented exit for `--error-unmatch`), and
 * anything else — another exit code (`128` outside a repository), a killed
 * process (`status === null`), or `spawnSync` failing to launch `git` at all
 * (`result.error`, e.g. `git` missing from `PATH`) — means the probe could
 * not answer at all.
 *
 * I-Gate Round 2 Finding (#5799022282): the first version of this function
 * folded that third case into "not tracked", which a caller reads as
 * "proceed to write" — exactly backwards for a mode that promises never to
 * mutate a tracked file. A probe that could not run proves nothing, and the
 * safe reading of "nothing proven" is "assume tracked", never "assume
 * clear". This reverses the ORIGINAL version's documented fail-open
 * rationale, which reasoned about whether a stale write costs the CALLER
 * much (true for most callers) without noticing this specific caller's
 * contract is "never mutate a tracked file" — where a false negative is the
 * exact failure the contract exists to prevent.
 * @param {string} projectPath
 * @param {string} relPath
 * @returns {'tracked'|'untracked'|'unknown'}
 */
function _gitIndexStatus(projectPath, relPath) {
  const result = spawnSync('git', ['ls-files', '--error-unmatch', relPath], { cwd: projectPath, encoding: 'utf8' });
  if (result.error || result.status === null) return 'unknown';
  if (result.status === 0) return 'tracked';
  if (result.status === 1) return 'untracked';
  // I-Gate Round 3 Finding (#5799167326): exit 128 covers several distinct
  // git failures lumped under one code — a confirmed "not a git repository"
  // answer means nothing in this directory can EVER be tracked, so it is as
  // safe to write as a genuine 'untracked' pathspec miss (exit 1) and must
  // not be folded into the fail-closed 'unknown' bucket meant for a probe
  // that could not actually answer. Any OTHER 128 (a corrupt index, a
  // permission failure) stays unknown — only this one specific, confirmed
  // answer is distinguished.
  //
  // I-Gate Round 4 Finding (#5799233868): that stderr-based "confirmed"
  // reading is not actually confirmed when the ENVIRONMENT lied to git —
  // a stray `GIT_DIR` pointed at a nonexistent path makes git print the
  // exact same "not a git repository" message for a directory that IS a
  // real repository on disk, with CLAUDE.local.md genuinely tracked in it.
  // The stderr message alone cannot distinguish "truly no repository here"
  // from "git was pointed somewhere wrong" — only a direct, environment-
  // independent filesystem check can, so exit 128 is trusted as a
  // confirmed non-repository ONLY when nothing on disk says otherwise.
  if (result.status === 128 && /not a git repository/i.test(result.stderr || '') && !_hasGitMarkerOnDisk(projectPath)) {
    return 'untracked';
  }
  return 'unknown';
}

/**
 * `writeEngineConfig`'s hands-off path (#1485, Ruling A505-R3 / R3.2): never
 * creates or modifies a TRACKED file. `claude-md` is the one carrier a
 * hands-off project still needs written somewhere — TangleClaw's
 * operational guide (API URL, `tc`, PortHub, the switchboard) has no other
 * delivery path — so its content is routed to the untracked
 * `CLAUDE.local.md` instead of the tracked `CLAUDE.md`, using the SAME
 * content the normal path would have generated (the operational block alone
 * on a plugin-governed project, the full generated config otherwise), just
 * written whole-file with no merge strategy: nothing else ever reads or
 * co-owns this carrier, so there is nothing to splice around. Every other
 * engine's config file (`.codex.yaml`, `.aider.conf.yml`, `GEMINI.md`…) is
 * itself tracked with no untracked equivalent, so hands-off mode skips the
 * write entirely for those rather than inventing a carrier the engine does
 * not read.
 * @param {string} engineId
 * @param {string} projectPath
 * @param {object} projectConfig
 * @param {object} engineProfile
 * @returns {{written: boolean, skipped: boolean, skipReason: string|null, drifted: boolean, configFilePath: string|null, error: string|null}}
 */
function _writeEngineConfigHandsOff(engineId, projectPath, projectConfig, engineProfile) {
  _ensureHandsOffGitExclude(projectPath);

  if (!engineProfile || !engineProfile.configFormat || engineProfile.configFormat.generator !== 'claude-md') {
    return { written: false, skipped: true, skipReason: 'repoFootprint=hands-off', drifted: false, configFilePath: null, error: null };
  }

  // I-Gate Round 1 Finding 1 (#5798923613): adding CLAUDE.local.md to
  // .git/info/exclude does not UNTRACK a file already in the git index — an
  // operator who committed CLAUDE.local.md before (or after) opting into
  // hands-off mode would otherwise have it silently overwritten on every
  // launch, which is exactly the tracked-file mutation #1485 exists to
  // prevent. Checked with the index itself, not a cached assumption.
  const indexStatus = _gitIndexStatus(projectPath, HANDS_OFF_CARRIER_FILENAME);
  if (indexStatus !== 'untracked') {
    return {
      written: false, skipped: true,
      skipReason: indexStatus === 'tracked'
        ? `hands-off: ${HANDS_OFF_CARRIER_FILENAME} is tracked in git — left untouched rather than overwriting a tracked file`
        : `hands-off: could not confirm ${HANDS_OFF_CARRIER_FILENAME} is untracked in git (the probe itself failed) — left untouched rather than risk overwriting a tracked file`,
      drifted: false, configFilePath: null, error: null
    };
  }

  const governed = isPluginGoverned(projectPath);
  const content = governed
    ? _generateOperationalBlock(projectConfig, projectPath, HANDS_OFF_CARRIER_FILENAME, engineProfile)
    : generateConfig(engineId, projectConfig, projectPath);
  if (!content) {
    return { written: false, skipped: true, skipReason: 'repoFootprint=hands-off', drifted: false, configFilePath: null, error: null };
  }

  const configFilePath = path.join(projectPath, HANDS_OFF_CARRIER_FILENAME);
  try {
    fs.mkdirSync(path.dirname(configFilePath), { recursive: true });
    _atomicWriteConfigFile(configFilePath, content);
    return { written: true, skipped: false, skipReason: null, drifted: false, configFilePath, error: null };
  } catch (err) {
    return { written: false, skipped: false, skipReason: null, drifted: false, configFilePath, error: err.message };
  }
}

/**
 * Generate engine config AND write it to disk at the conventional path,
 * with drift detection (#240).
 *
 * Before overwriting, compares the existing on-disk file against the
 * would-be-generated content. When they differ in non-whitespace ways,
 * logs a warning naming the file and byte deltas. This surfaces the
 * silent-clobber bug class where someone (a contributor PR, a manual
 * `vim CLAUDE.md`, an autoformatter) edits the file directly and their
 * edit is about to be overwritten by regeneration. The warning lets the
 * operator notice before the loss; without it, the overwrite is silent.
 *
 * The four pre-existing write sites (`launchSession`, `createProject`,
 * `updateProject` engine-switch) all funnel through
 * this helper so the warning fires uniformly regardless of which code
 * path triggers the regeneration.
 *
 * **Whitespace tolerance.** `.trim()` on both sides ignores trailing-
 * newline differences (auto-formatters, editors). Drift is reported
 * only when there's a real semantic change.
 *
 * **Permissive on read failure.** If the existing file is unreadable
 * (permissions, transient FS error), the helper falls through and
 * overwrites without warning. The write is the operation that matters;
 * the warning is best-effort.
 *
 * @param {string} engineId - Engine identifier (claude / codex / aider / etc.)
 * @param {string} projectPath - Absolute path to the project directory
 * @param {object} projectConfig - Per-project config
 * @param {object} engineProfile - Engine profile (needed for `configFormat.filename`)
 * **Return shape.** Distinguishes three outcomes the caller may need to
 * react to differently:
 *   - `{written: true, ...}` — wrote successfully (with `drifted: true|false`
 *     indicating whether the on-disk version differed first).
 *   - `{written: false, skipped: true, skipReason: '<why>', error: null}` —
 *     deliberate no-op (engine has no config file by design, e.g. `openclaw`;
 *     or `generateConfig` returned empty). Callers should
 *     NOT treat this as an error. Pre-refactor this was a silent
 *     `if (configContent && engineProfile.configFormat)` guard; the
 *     explicit field makes the contract visible.
 *   - `{written: false, skipped: false, error: '<message>'}` — real
 *     write failure (permissions, ENOSPC, etc.), OR a managed-block merge
 *     REFUSED because the existing markers are malformed or the generated body
 *     contains a marker literal, OR an unrecognized `mergeStrategy`. All three
 *     leave the target file byte-identical; callers should surface, because a
 *     refusal means this project now has no generated config at all.
 *
 * `drifted` is scoped to what the strategy owns: the whole file under
 * `whole-file`, the region between the markers under `managed-block`. Content
 * the operator keeps outside the markers is never drift.
 *
 * @returns {{written: boolean, skipped: boolean, skipReason: string|null, drifted: boolean, configFilePath: string|null, error: string|null}}
 */
function writeEngineConfig(engineId, projectPath, projectConfig, engineProfile) {
  // An update is moving this very checkout (#4207): a file written now would
  // make it dirty in the middle. It is written again at the next launch or boot.
  if (updateGate.holdsBack(projectPath)) {
    return { written: false, skipped: false, skipReason: null, drifted: false, configFilePath: null, error: updateGate.UPDATE_RUNNING_MESSAGE };
  }
  // One predicate, read here and by every wrap step that also needs it
  // (#1485, Ruling A505-R3 / R3.2) — never a per-writer toggle, which drifts.
  if (isHandsOffRepo(projectConfig)) {
    return _writeEngineConfigHandsOff(engineId, projectPath, projectConfig, engineProfile);
  }
  // Always declare UI wrap availability for the platform before returning.
  // Its text, and the provenance line it may carry, come from the module that
  // also budgets the prime against everything the SessionStart hook prints, so
  // what is written here and what the prime leaves room for cannot disagree.
  const uiWrapAdvisoryPath = tcProjectFiles.resolveIn(projectPath, tcProjectFiles.UI_WRAP_ADVISORY_RELPATH);
  try {
    provenance.writeOwnedFile(uiWrapAdvisoryPath, 'ui-wrap-advisory', primeHookOutput.UI_WRAP_ADVISORY_TEXT,
      _provenanceContext(projectPath, projectConfig, engineId, null));
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- the advisory is a courtesy note; a
    // failed write must not stop the engine config below from being written.
    log.warn('Could not write the UI wrap advisory', { projectPath, error: err.message });
  }

  // Defer GOVERNANCE to the Prawduct V2 Claude Code plugin when it governs
  // this project (#330 hybrid, narrowed by #1021). The plugin owns CLAUDE.md's
  // governance content (a PRAWDUCT:ANCHOR file); regenerating the whole file
  // here would destructively clobber it on every launch/boot/PATCH. But the
  // generated file also carried OPERATIONAL content with no other delivery
  // path — the API base URL, PortHub, shared docs, the switchboard, the M2M
  // auth pointer — and the wholesale skip silently cost every governed project
  // that guide (#1021; live symptoms #1020 and #904's reach gap). So the
  // deferral narrows: governance stays the plugin's, and TC splices only its
  // operational block between managed-block markers — CLAUDE.md becomes a
  // co-owned file exactly like AGENTS.md, plugin outside the markers, TC
  // inside them. Detection keys off the committed plugin install reference,
  // which survives TC's own regeneration — see isPluginGoverned.
  //
  // Scoped to the claude-md carrier: the plugin owns nothing in other engines'
  // files, but writing them on governed projects would whole-file-overwrite
  // files TC has never owned there (a hand-authored .codex.yaml would be
  // destroyed) — so those keep the skip as a recorded bounded decision
  // (`.tangleclaw/plans/ambient-awareness.md` Chunk 01b).
  const governed = isPluginGoverned(projectPath);
  if (governed && (!engineProfile || !engineProfile.configFormat
      || engineProfile.configFormat.generator !== 'claude-md')) {
    const result = { written: false, skipped: true, skipReason: 'project governed by the Prawduct V2 plugin — config generation deferred to the plugin (no operational block for a non-claude-md carrier)', drifted: false, configFilePath: null, error: null };
    // This was writeEngineConfig's OTHER silent skip (#1268) — #1251 fixed the
    // sibling branch below but left this one unreported, so a governed project
    // on codex/aider/antigravity lost its rules and guides with nothing on any
    // operator-facing surface saying so. Reported the same way as the sibling
    // branch now, via the same obligation-discharging call.
    reportMissingConfigCarrier(result, projectConfig, engineProfile,
      { project: projectPath, engine: engineId }, { pluginGoverned: governed });
    return result;
  }
  // Deliberate no-op: engine has no config file (openclaw).
  // Per #240 PR Critic — silently skip so callers don't surface a
  // spurious "failed to write engine config" error/warning every time
  // a non-Claude/Codex/Aider/Gemini project is created or launched.
  if (!engineProfile || !engineProfile.configFormat || !engineProfile.configFormat.filename) {
    const result = { written: false, skipped: true, skipReason: 'engine has no config file (configFormat.filename is null)', drifted: false, configFilePath: null, error: null };
    // Reported HERE rather than by each caller. Every one of the four writers
    // discarded this skip, which is #1251 — and a guard pairing a report with
    // each call site only holds until a fifth writer appears somewhere the
    // guard does not look. This function already holds both inputs the report
    // needs, so the obligation is discharged where it cannot be forgotten.
    reportMissingConfigCarrier(result, projectConfig, engineProfile,
      { project: projectPath, engine: engineId }, { pluginGoverned: governed });
    return result;
  }

  // Aider's second generated carrier (#2439) — see _generateAiderConventionsMd.
  // Reachable only with `!governed`: a governed project using a non-claude-md
  // generator already returned above.
  //
  // A failed write here must STOP before `.aider.conf.yml` is written, not
  // just log and continue (#2756 PRR-A revise): `.aider.conf.yml` points at
  // this file via `read:`, and Aider would then fail confusingly at its own
  // read-time on a missing file instead of TangleClaw surfacing the real
  // cause through the same `{written: false, error}` contract every other
  // real write failure in this function already uses (callers already check
  // for it — see `lib/sessions.js`'s `writeResult.error` handling).
  if (engineProfile.configFormat.generator === 'aider-conf') {
    const conventionsPath = path.join(projectPath, ...AIDER_CONVENTIONS_RELPATH.split('/'));
    try {
      const conventionsContent = _generateAiderConventionsMd(projectConfig, projectPath, engineProfile);
      fs.mkdirSync(path.dirname(conventionsPath), { recursive: true });
      _atomicWriteConfigFile(conventionsPath, conventionsContent);
    } catch (err) {
      log.warn('Could not write the Aider conventions carrier', { projectPath, error: err.message });
      return {
        written: false, skipped: false, drifted: false, configFilePath: null,
        error: `could not write Aider conventions carrier (${AIDER_CONVENTIONS_RELPATH}): ${err.message}`
      };
    }
    // The model-settings carrier (#3435) follows the same rule: `.aider.conf.yml`
    // names it as `model-settings-file`, so a failed write stops here rather
    // than leave Aider pointed at a file that is not there.
    const modelSettingsContent = _generateAiderModelSettings(projectConfig);
    if (modelSettingsContent) {
      const modelSettingsPath = path.join(projectPath, ...AIDER_MODEL_SETTINGS_RELPATH.split('/'));
      try {
        fs.mkdirSync(path.dirname(modelSettingsPath), { recursive: true });
        _atomicWriteConfigFile(modelSettingsPath, modelSettingsContent);
      } catch (err) {
        log.warn('Could not write the Aider model-settings carrier', { projectPath, error: err.message });
        return {
          written: false, skipped: false, drifted: false, configFilePath: null,
          error: `could not write Aider model-settings carrier (${AIDER_MODEL_SETTINGS_RELPATH}): ${err.message}`
        };
      }
    }
  }

  let content = governed
    ? _generateOperationalBlock(projectConfig, projectPath, engineProfile.configFormat.filename, engineProfile)
    : generateConfig(engineId, projectConfig, projectPath);
  if (!content) {
    return { written: false, skipped: true, skipReason: 'generateConfig returned empty (engine does not support config files for this project shape)', drifted: false, configFilePath: null, error: null };
  }
  const configFilePath = path.join(projectPath, engineProfile.configFormat.filename);

  // Managed-block engines share their config file with another writer, so
  // TangleClaw owns a delimited region instead of the whole file. Declared per
  // profile, because whether a file is shared is a fact about the engine's
  // ecosystem — EXCEPT where the filename itself settles it: a carrier on the
  // shared-convention list is co-owned by definition, and there the declaration
  // is checked rather than trusted. Absent elsewhere, the value is 'whole-file',
  // so every engine that has not opted in keeps byte-identical behavior.
  // Governance settles it the same way the filename does (#1021): a governed
  // CLAUDE.md is co-owned with the plugin by definition, so the strategy is
  // forced to managed-block regardless of what the profile declares —
  // whole-file here IS the clobber the deferral existed to prevent.
  const mergeStrategy = governed ? 'managed-block' : (engineProfile.configFormat.mergeStrategy || 'whole-file');

  // An unrecognized value must not fall through to the destructive default.
  // Operator-added profiles never pass through the bundled-profile guards, so a
  // typo like 'managed_block' would silently select whole-file and overwrite a
  // file the author believed was being spliced.
  if (SHARED_CONVENTION_CARRIERS.includes(engineProfile.configFormat.filename)
      && mergeStrategy !== 'managed-block') {
    // Absent is not unknown: a profile that simply omits the field lands here,
    // which is the destructive default the check below cannot catch.
    log.warn('engine config write refused — shared-convention carrier needs managed-block', { configFilePath, engineId, mergeStrategy });
    return { written: false, skipped: false, skipReason: null, drifted: false, configFilePath, error: `${engineProfile.configFormat.filename} is a shared-convention agent file that other tools and the operator also write; configFormat.mergeStrategy must be 'managed-block' (got '${mergeStrategy}') or TangleClaw would destroy their content` };
  }

  if (mergeStrategy !== 'whole-file' && mergeStrategy !== 'managed-block') {
    log.warn('engine config write refused — unknown mergeStrategy', { configFilePath, engineId, mergeStrategy });
    return { written: false, skipped: false, skipReason: null, drifted: false, configFilePath, error: `unknown configFormat.mergeStrategy '${mergeStrategy}' (expected 'whole-file' or 'managed-block')` };
  }

  if (mergeStrategy === 'managed-block') {
    let existing = '';
    if (fs.existsSync(configFilePath)) {
      try {
        existing = fs.readFileSync(configFilePath, 'utf8');
      } catch (err) {
        return { written: false, skipped: false, skipReason: null, drifted: false, configFilePath, error: `could not read existing config to merge: ${err.message}` };
      }
    }
    const { merged, error, repaired } = _mergeManagedBlock(existing, content, engineProfile.configFormat.syntax);
    if (error) {
      // Refusing leaves the operator's file exactly as it was. Surfaced as an
      // error rather than a skip: a skip reads as "nothing to do here", and
      // there is something to do — a human has to look at the markers.
      log.warn('engine config managed-block merge refused — file left untouched', { configFilePath, engineId, reason: error });
      return { written: false, skipped: false, skipReason: null, drifted: false, configFilePath, error: `managed-block merge refused: ${error}` };
    }
    // `drifted` means the same thing here as on the whole-file path: the
    // on-disk content we are about to replace was not what we last generated.
    // Scoped to OUR region, because a change outside the markers is the
    // operator using their own file, which is the whole point and not drift.
    const priorBlock = _extractManagedBlock(existing, engineProfile.configFormat.syntax);
    // A block holding the #858 inactive notice is ours, not an operator edit.
    const priorIsNotice = typeof priorBlock === 'string' && priorBlock.includes(INACTIVE_CONFIG_MARK);
    const nextBlock = _extractManagedBlock(merged, engineProfile.configFormat.syntax);
    const blockDrifted = priorBlock !== null && !priorIsNotice && priorBlock.trim() !== nextBlock.trim();
    if (blockDrifted) {
      log.warn('engine config drift detected inside the managed block — overwriting hand-edits (#240)', {
        configFilePath,
        engineId,
        howToInvestigate: 'edits BETWEEN the BEGIN:tangleclaw / END:tangleclaw markers are regenerated on every '
          + 'launch, boot and engine PATCH; move anything you want to keep OUTSIDE the markers, or edit the '
          + 'source (data/global-rules.md or the landing-page Global Rules editor)'
      });
    }
    // A repair is the one write that changes bytes OUTSIDE the managed region,
    // so it is the one that must not happen quietly. The drift warning cannot
    // cover it: it is computed from the block a well-formed pair yields,
    // which a misordered pair does not have, so a repaired write would log
    // nothing at all.
    if (repaired) {
      log.warn('managed-block markers were repaired — content outside our region moved', {
        configFilePath,
        engineId,
        howToInvestigate: 'the BEGIN:tangleclaw / END:tangleclaw markers were out of order. They have '
          + 'been rewritten as one block in the first marker\'s place, and whatever sat between them is '
          + 'kept immediately below it — check that it landed where you want it'
      });
    }
    // #3453 — checked against the FINAL merged file, not just TangleClaw's own
    // block: Codex CLI's truncation limit applies to the whole file other
    // tools also write into, and a file that was already large before this
    // write arrived can cross the limit from content this generator never
    // produced.
    let agentsMdBudget = null;
    if (engineProfile.configFormat.filename === 'AGENTS.md') {
      agentsMdBudget = checkAgentsMdByteBudget(merged, projectConfig && projectConfig.name);
    }
    try {
      // Atomic (temp file + rename, #1291): a truncated write here would lose
      // the other owners' content too, and a read-only target must stay a
      // reported failure rather than be silently clobbered by the rename.
      fs.mkdirSync(path.dirname(configFilePath), { recursive: true });
      _atomicWriteConfigFile(configFilePath, merged);
      if (governed) _reportLegacyDuplicates(merged, configFilePath, projectPath, engineProfile.configFormat.syntax);
      return {
        written: true, skipped: false, skipReason: null, drifted: blockDrifted, configFilePath, error: null,
        ...(agentsMdBudget ? { agentsMdBudget } : {})
      };
    } catch (err) {
      return { written: false, skipped: false, skipReason: null, drifted: blockDrifted, configFilePath, error: err.message };
    }
  }

  // The provenance line is TangleClaw's, not the operator's, so drift is
  // judged with it left out of both sides. Otherwise every change TangleClaw
  // makes to the line — the setting turned on or off, a new template, a
  // renamed project, a carrier becoming tracked — would be reported as a
  // hand-edit the operator never made. `writeOwnedFile` applies the line.
  const provenanceSurface = _provenanceSurfaceFor(engineId, engineProfile.configFormat.filename);
  const provenanceCtx = provenanceSurface
    ? _provenanceContext(projectPath, projectConfig, engineId, engineProfile.configFormat.filename)
    : null;

  let drifted = false;
  if (fs.existsSync(configFilePath)) {
    try {
      const onDisk = fs.readFileSync(configFilePath, 'utf8');
      // With no config in the context the setting reads as off, which strips the line.
      const existing = provenanceSurface ? provenance.applyProvenance(provenanceSurface, onDisk, {}) : onDisk;
      // Normalize line endings before comparing — Windows editors save
      // CRLF, the regenerator emits LF. Without this normalization a
      // Windows operator who never touched the file would see drift
      // warnings on every session launch. Per #240 PR Critic.
      const normalizedExisting = existing.replace(/\r\n/g, '\n').trim();
      const normalizedContent = content.replace(/\r\n/g, '\n').trim();
      // The #858 inactive notice is ours (a switch back regenerates over it);
      // it is not an operator edit and must not be reported as drift.
      if (normalizedExisting !== normalizedContent && !existing.includes(INACTIVE_CONFIG_MARK)) {
        drifted = true;
        log.warn(
          'engine config drift detected — overwriting on-disk hand-edits (#240)',
          {
            configFilePath,
            engineId,
            existingBytes: onDisk.length,
            regeneratedBytes: content.length,
            howToInvestigate: 'diff the file against `git show HEAD:' + path.basename(configFilePath) + '`; if the on-disk content has rule additions you want to keep, save them via the landing-page Global Rules editor or edit data/global-rules.md and commit before next regeneration'
          }
        );
      }
    } catch { /* unreadable existing file — fall through to overwrite */ }
  }
  try {
    if (provenanceSurface) {
      provenance.writeOwnedFile(configFilePath, provenanceSurface, content, provenanceCtx);
    } else {
      fs.mkdirSync(path.dirname(configFilePath), { recursive: true });
      _atomicWriteConfigFile(configFilePath, content);
    }
    return { written: true, skipped: false, skipReason: null, drifted, configFilePath, error: null };
  } catch (err) {
    return { written: false, skipped: false, skipReason: null, drifted, configFilePath, error: err.message };
  }
}

/**
 * Run a bounded, one-shot Aider Builder task (#1644) against a project's own
 * working tree — the integration entry point production callers (session
 * dispatch, a future Builder-lane runner) use instead of requiring
 * `./aider-task-contract` directly, so this module stays the one place that
 * knows how an Aider engine is actually invoked for TangleClaw.
 * @param {string} projectPath - Absolute project root (or worktree) to run
 *   the task in. Always wins over any `repoPath` in `taskSpec` — every known
 *   call site runs Aider against the project it already has open.
 * @param {object} taskSpec - See `aider-task-contract.js#buildTaskContract`
 *   (`editableFiles`, `message`, `testCommand`, `model`, `timeoutMs`).
 * @param {object} [options] - Forwarded to `aider-task-contract.js#runTask`
 *   (`spawnSync`, `now`, `signal` — the same test/cancellation seams).
 * @returns {object} The task receipt — see `aider-task-contract.js#runTask`.
 */
function runAiderTask(projectPath, taskSpec, options) {
  const contract = aiderTaskContract.buildTaskContract({ ...taskSpec, repoPath: projectPath });
  return aiderTaskContract.runTask(contract, options);
}

/**
 * The provenance surface a whole-file engine carrier is, or null.
 *
 * Named per bundled engine and its carrier file, never inferred from an
 * extension: an operator profile that reuses an id with a different carrier
 * gets no line, because nobody classified that file (ADR 0019).
 *
 * @param {string} engineId
 * @param {string} filename - The profile's `configFormat.filename`.
 * @returns {string|null} A `lib/provenance.js` REGISTRY key.
 */
function _provenanceSurfaceFor(engineId, filename) {
  const surfaces = { codex: 'codex-config', aider: 'aider-config' };
  const surfaceId = Object.prototype.hasOwnProperty.call(surfaces, engineId) ? surfaces[engineId] : null;
  // The carrier's filename is the registry's, never restated here.
  return surfaceId && provenance.REGISTRY[surfaceId].relPath === filename ? surfaceId : null;
}

/**
 * What a whole-file carrier's provenance line needs: the project's config,
 * its stored name, the engine, and whether the carrier is committed. The
 * last is answered by `_carrierCommitted`, the predicate that keeps identity
 * out of committed carriers (#1619), so the line follows the same answer. While
 * the project has the setting off, none of it is looked up.
 *
 * @param {string} projectPath
 * @param {object} projectConfig
 * @param {string} engineId
 * @param {string|null} filename - The carrier's name, or null for a surface
 *   with no tracked state, which then gets no `committed` answer.
 * @returns {{config: object, project: string|null, engine: string, committed?: boolean}}
 */
function _provenanceContext(projectPath, projectConfig, engineId, filename) {
  // Off means no side effects at all: no store lookup that could log, no git
  // call. Removing a line a file already carries needs neither answer, since
  // an unanswered `committed` counts as committed.
  if (!provenance.resolveProvenance(projectConfig).enabled) return { config: projectConfig, engine: engineId };
  let project = null;
  try {
    const row = store.projects.getByPath(projectPath);
    project = row ? row.name : null;
  } catch (err) {
    log.warn('Could not resolve the project name for the provenance line', { projectPath, error: err.message });
  }
  const ctx = { config: projectConfig, project, engine: engineId };
  // Only a carrier asks git: a private `.tangleclaw/` file has no tracked state to answer.
  if (filename) ctx.committed = _carrierCommitted(projectPath, filename);
  return ctx;
}

/**
 * Which provenance surfaces this project's files would carry the line on, and
 * why each of the others would not — asked by read-only reporting (`tc
 * capabilities`), never by a writer.
 *
 * Each answer is the same gate the writer applies: the prime and re-entry
 * files are written only while silent prime is on, and a whole-file carrier
 * gets the line only while `_carrierCommitted` says git ignores it. Only the
 * surfaces this engine has are listed; ids, never paths (ADR 0019).
 *
 * @param {string} projectPath
 * @param {object} projConfig - The project's config (defaults merged).
 * @param {string} engineId
 * @param {object|null} engineProfile
 * @returns {{enabled: boolean, stamped: string[], unstamped: Array<{surfaceId: string, reason: string}>}}
 */
function provenanceSurfaces(projectPath, projConfig, engineId, engineProfile) {
  const stamped = ['ui-wrap-advisory'];
  const unstamped = [];
  const prime = silentPrimeDisposition(projConfig, engineProfile);
  for (const surfaceId of ['session-prime', 'session-reentry']) {
    if (prime === 'on') stamped.push(surfaceId);
    else unstamped.push({ surfaceId, reason: prime === 'off' ? 'silent prime is off' : 'this engine delivers no hidden prime' });
  }
  const filename = engineProfile && engineProfile.configFormat ? engineProfile.configFormat.filename : null;
  const carrier = filename ? _provenanceSurfaceFor(engineId, filename) : null;
  if (carrier) {
    if (_carrierCommitted(projectPath, filename)) unstamped.push({ surfaceId: carrier, reason: 'git does not ignore it, so it may be committed' });
    else stamped.push(carrier);
  }
  return { enabled: provenance.resolveProvenance(projConfig).enabled, stamped, unstamped };
}

// Where TangleClaw's hooks live, and where they no longer do.
//
// `.claude/settings.json` is the SHARED, COMMITTABLE file: the Claude Code docs
// point operators at it, and it carries the plugin install reference
// (`enabledPlugins` + `extraKnownMarketplaces`) that `lib/governance-state.js`
// anchors governance detection on. TangleClaw's own hooks name an ABSOLUTE path
// to this machine's install, which is valid on exactly one machine — so writing
// them there forced every managed project to choose between a clone that works
// and committed governance, and there is no third option while one file holds
// both (#1022).
//
// `.claude/settings.local.json` is the machine-local half Claude Code already
// provides and already ignores, and it is merged over `settings.json` at load.
// That is where an absolute path belongs.
//
// The tracked file is not merely abandoned: TangleClaw wrote entries into it on
// every launch for as long as this function has existed, so every already-
// configured project holds one. `_retireHooksIn` below removes ours from it and
// leaves the operator's, because a relocation that does not retire the old site
// orphans an unresolvable hook in every project it ever touched — 25 entries
// across 24 projects the last time these same two scripts moved (#1007).
const SHARED_SETTINGS_BASENAME = 'settings.json';
const LOCAL_SETTINGS_BASENAME = 'settings.local.json';

/** The project-relative directory holding the hook settings files above. */
const HOOK_SETTINGS_DIR = '.claude';

/**
 * Tracked settings files TangleClaw writes hook entries into or retires them
 * from, repo-root-relative with forward slashes. The wrap's ownership check reads
 * this rather than naming an engine's directory itself, so which files carry
 * TangleClaw hooks stays this module's knowledge.
 */
const SHARED_HOOK_SETTINGS_PATHS = Object.freeze([`${HOOK_SETTINGS_DIR}/${SHARED_SETTINGS_BASENAME}`]);

/**
 * Reconcile TangleClaw's hook entries within ONE settings file.
 *
 * Reads, merges via `_mergeBaselineHooks` (so foreign hooks and every non-hook
 * key survive), and writes back ONLY when the serialized file actually changes.
 *
 * That last condition is load-bearing rather than an optimization. This function
 * runs on every launch, create, attach, PATCH and boot-sync; an unconditional
 * write left the tracked `settings.json` permanently modified in `git status`,
 * which trained everyone to ignore its diffs and, in this repo, fed the file
 * into the wrap's `git add -A` where the repo's own no-absolute-path guard
 * rejected it and stranded the wrap PR with auto-merge armed (#1242, #1275).
 * A sync with nothing to say now says nothing.
 *
 * A file that does not exist and would gain no hooks is NOT created: an empty
 * `{}` appearing in a project TangleClaw had no reason to touch is the same
 * class of unasked-for write this function exists to stop making.
 * @param {string} settingsFile - Absolute path to the settings file.
 * @param {object} baselineHooks - TangleClaw's current emission for this file
 *   (already placeholder-resolved). `{}` means "retire ours, add nothing".
 * @returns {{ written: boolean, refused: boolean, preservedForeign: number,
 *   replacedOwn: number }} `refused` is true when the file could not be merged
 *   into and was left untouched — distinct from `written: false`, which also
 *   covers the ordinary "nothing changed" case.
 */
function _reconcileHooksFile(settingsFile, baselineHooks) {
  const existed = fs.existsSync(settingsFile);
  let raw = null;
  let settings = {};
  if (existed) {
    try {
      raw = fs.readFileSync(settingsFile, 'utf8');
      const parsed = JSON.parse(raw);
      // A JSON scalar or array is not a settings object. Starting fresh from `{}`
      // would DELETE it; refusing leaves the operator's file exactly as found and
      // says why, which is the honest degrade for a shape we cannot merge into.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        log.warn('Settings file is not a JSON object; leaving it untouched', {
          settingsFile,
          projectPath: path.dirname(path.dirname(settingsFile)),
          howToInvestigate: 'the file must hold a JSON object for TangleClaw to merge hooks into it'
        });
        return { written: false, refused: true, preservedForeign: 0, replacedOwn: 0 };
      }
      settings = parsed;
    } catch (err) {
      // Unparseable. The old code started from `{}` here, which silently
      // discarded whatever the operator had — including the install reference
      // governance detection reads. Refuse instead.
      log.warn('Failed to parse settings file; leaving it untouched', {
        settingsFile,
        projectPath: path.dirname(path.dirname(settingsFile)),
        error: err.message
      });
      return { written: false, refused: true, preservedForeign: 0, replacedOwn: 0 };
    }
  }

  // Compare the hooks BEFORE reconciling, and decide on that comparison alone.
  //
  // The tempting predicate — re-serialize the whole file and compare bytes to
  // what was read — answers the wrong question. It conflates "we changed
  // something" with "we would have formatted it differently", so a project whose
  // committed `settings.json` uses four-space indent, tabs, or no trailing
  // newline gets its tracked governance file rewritten by a sync that retired
  // nothing. That is the same unasked-for diff on a committable file this
  // function exists to stop making, one layer up, and it re-arms every time the
  // project's own formatter puts the file back. `repairOrphanHooks` accepts that
  // churn deliberately, but it can: it runs once, by operator request. This runs
  // on every launch, create, attach, PATCH and boot-sync.
  const hooksBefore = JSON.stringify(settings.hooks === undefined ? null : settings.hooks);
  const { hooks: merged, preservedForeign, replacedOwn } = _mergeBaselineHooks(
    settings.hooks, baselineHooks || {}
  );
  if (Object.keys(merged).length > 0) settings.hooks = merged;
  else delete settings.hooks;
  const hooksAfter = JSON.stringify(settings.hooks === undefined ? null : settings.hooks);

  if (hooksBefore === hooksAfter) {
    return { written: false, refused: false, preservedForeign, replacedOwn };
  }
  // Nothing to add and no file to add it to: creating an empty `{}` in a project
  // TangleClaw had no reason to touch is itself an unasked-for write. (Reached
  // only when the hooks DID change, i.e. a baseline exists.)
  if (!existed && Object.keys(settings).length === 0) {
    return { written: false, refused: false, preservedForeign, replacedOwn };
  }

  // tmp + rename, matching `repairOrphanHooks`'s sibling write. The relocation
  // changes who the concurrency partner is: `settings.local.json` is the file
  // Claude Code itself rewrites when the operator approves a permission
  // mid-session, and this function runs on attach and on engine/silentPrime
  // PATCH, either of which can land while a session is live. Same-directory
  // rename is atomic on POSIX, so a crash or a collision mid-write cannot leave
  // a half-written settings file behind.
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const tmpPath = `${settingsFile}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmpPath, settingsFile);
  return { written: true, refused: false, preservedForeign, replacedOwn };
}

/**
 * Remove TangleClaw's hook entries from a settings file, adding none.
 *
 * The retirement half of the relocation, and also how a non-claude engine's
 * stale entries are cleared. Never creates the file: nothing to retire in a file
 * that does not exist.
 * @param {string} settingsFile - Absolute path to the settings file.
 * @returns {{ written: boolean, refused: boolean, preservedForeign: number, replacedOwn: number }}
 */
function _retireHooksIn(settingsFile) {
  if (!fs.existsSync(settingsFile)) {
    return { written: false, refused: false, preservedForeign: 0, replacedOwn: 0 };
  }
  return _reconcileHooksFile(settingsFile, {});
}

/**
 * Make sure the project ignores the file TangleClaw is about to write its
 * machine-specific hooks into.
 *
 * The relocation only helps if the destination is actually untracked. On this
 * operator's machine every managed project already ignores it — but
 * `git check-ignore -v` attributes that to their USER-GLOBAL ignore file, not to
 * any project's own `.gitignore`. A user-global rule travels with a home
 * directory, not with a repository, so on a contributor's clone, a second
 * machine, or CI, those same projects do NOT ignore it. TangleClaw would then be
 * the first thing to create an untracked `settings.local.json` holding an
 * absolute path to one install, and a wrap's `git add -A` would commit it —
 * #1022's exact shape, moved to a file the project had no reason to expect.
 *
 * So the precondition is established rather than assumed. The line goes in
 * `.claude/.gitignore`, not the project root's: TangleClaw already owns that
 * directory, a nested `.gitignore` is ordinary git, and editing the operator's
 * root ignore file to suit ourselves is the kind of unasked-for write this whole
 * change is about. Written only when git says the path is not already ignored,
 * so a project covered by any existing rule is left alone.
 *
 * Best-effort throughout: a project that is not a git repository, or a `git`
 * that cannot be run, is not a reason to skip installing the hook — it just
 * means there is no index for the file to be committed into either.
 * @param {string} projectPath - Absolute path to the project root.
 * @param {string} localFile - Absolute path to the settings.local.json target.
 * @returns {boolean} True when this call wrote the ignore line.
 */
function _ensureLocalSettingsIgnored(projectPath, localFile) {
  const relative = path.relative(projectPath, localFile);
  try {
    // `check-ignore` exits 0 when the path IS ignored, 1 when it is not, and
    // 128 when this is not a git repository. Only a clean 1 means "add it".
    const probe = spawnSync('git', ['check-ignore', '-q', '--', relative], {
      cwd: projectPath, timeout: 5000
    });
    if (probe.error || probe.status !== 1) return false;
  } catch {
    return false;
  }

  const ignoreFile = path.join(path.dirname(localFile), '.gitignore');
  const line = path.basename(localFile);
  try {
    let existing = '';
    if (fs.existsSync(ignoreFile)) {
      existing = fs.readFileSync(ignoreFile, 'utf8');
      // Present but not effective (a negation below it, a different pattern
      // shape) is the operator's arrangement to reason about, not ours to
      // duplicate a line into.
      if (existing.split('\n').some((l) => l.trim() === line)) return false;
      if (existing.length > 0 && !existing.endsWith('\n')) existing += '\n';
    } else {
      existing = '# Written by TangleClaw. This file carries hook commands naming an\n'
        + '# absolute path to one machine\'s install, so it must not be committed.\n';
    }
    fs.writeFileSync(ignoreFile, existing + line + '\n');
    log.info('Added the machine-local settings file to the project\'s ignore rules', {
      projectPath, ignoreFile
    });
    return true;
  } catch (err) {
    log.warn('Could not ignore the machine-local settings file; it may be committed by a wrap', {
      projectPath,
      ignoreFile,
      error: err.message,
      howToInvestigate: `add \`${line}\` to \`${path.relative(projectPath, ignoreFile)}\` by hand — `
        + 'the file holds an absolute path to this machine\'s TangleClaw install and breaks any other clone'
    });
    return false;
  }
}

/**
 * Sync the project's TangleClaw hooks to match its engine.
 *
 * Writes them to `.claude/settings.local.json` and retires any TangleClaw entry
 * still sitting in the tracked `.claude/settings.json` (see the constants above
 * for why the two files are not interchangeable). The tracked file's non-hook
 * keys are never touched by either pass.
 * @param {string} projectPath - Absolute path to project root
 * @param {string} [engineIdOverride] - Engine id when the caller holds state
 *   fresher than the DB (an engine PATCH syncs hooks before its batched DB
 *   write lands, so the DB read below would see the pre-PATCH engine)
 * @param {object} [projConfigOverride] - Project config when the caller
 *   already loaded it (e.g. via `projects.loadConfigForWrite`), so this does
 *   not perform a second, redundant lax read (#2232). Falls back to
 *   `store.projectConfig.load(projectPath)` when omitted.
 */
function syncEngineHooks(projectPath, engineIdOverride, projConfigOverride) {
  // As in `writeEngineConfig`: every caller logs this and goes on.
  if (updateGate.holdsBack(projectPath)) throw new Error(updateGate.UPDATE_RUNNING_MESSAGE);
  const projConfig = projConfigOverride || store.projectConfig.load(projectPath);
  const settingsDir = path.join(projectPath, HOOK_SETTINGS_DIR);
  const sharedFile = path.join(settingsDir, SHARED_SETTINGS_BASENAME);
  const localFile = path.join(settingsDir, LOCAL_SETTINGS_BASENAME);

  // DB is the single source of truth for the engine (same rule as boot-sync
  // and the session-launch path), unless the caller passed a fresher value.
  // The projConfig fallback covers unregistered paths only (fixtures,
  // pre-registration scaffolding) — without the DB-first read, a registered
  // non-claude project whose legacy project.json lacks the `engine` key would
  // silently resolve as claude here and get baseline hooks written.
  const dbProject = engineIdOverride ? null : store.projects.getByPath(projectPath);
  const engineId = engineIdOverride || (dbProject && dbProject.engineId) || projConfig.engine || 'claude';

  // The tracked file is retired on EVERY sync, whatever the engine. A project
  // configured before the relocation holds an entry there that resolves on one
  // machine, and nothing else will ever remove it.
  const retiredShared = _retireHooksIn(sharedFile);

  // When the project's current engine is not claude, `.claude/` is not consulted
  // at runtime — but a stale hooks block left over from a prior claude+silentPrime
  // state is still orphan canon. Clear it from the local file too, so a future
  // engine flip back to claude (or any cross-engine audit) doesn't see a phantom
  // entry (#140). Symmetric-capability-gates: the engine PATCH branch must clean
  // up engine-specific state for the same reason silentPrime PATCH does (#137).
  if (engineId !== 'claude') {
    const retiredLocal = _retireHooksIn(localFile);
    if (retiredShared.written || retiredLocal.written) {
      log.info('Cleared stale TangleClaw hooks for non-claude engine', {
        projectPath,
        engine: engineId,
        sharedRetired: retiredShared.replacedOwn,
        localRetired: retiredLocal.replacedOwn,
        preservedForeign: retiredShared.preservedForeign + retiredLocal.preservedForeign
      });
    }
    return;
  }

  // TC emits only its own L1 baseline (silent-prime) hooks. Governance hooks —
  // the Stop gate and Critic enforcement — belong to the Prawduct V2 Claude Code
  // plugin, which reads its own configuration; TC writing them too would fire the
  // legacy vendored Stop hook alongside the plugin's.
  //
  // Resolve the engine profile so baseline hooks gate on capability, not just
  // projConfig — keeps this in lockstep with launchSession's silentPrime
  // derivation.
  const engineProfile = store.engines.get(engineId);
  // Shard count is computed here rather than inside `_buildBaselineHooks`
  // because it needs the project's rules from the store, and this module must
  // not require `sessions` — `sessions` already requires this one.
  let ruleShardCount = 0;
  try {
    const project = dbProject || store.projects.getByPath(projectPath);
    if (project) {
      const rules = store.sessionRules.listActiveForProject(project.id);
      ruleShardCount = rulesChannel.shardCount(rules, rulesChannel.resolveChannelBudget(engineProfile));
    }
  } catch (err) {
    // A rules-query failure must not block hook sync; the session still gets
    // its prime, and the delivery ledger records the miss at launch.
    log.warn('Could not determine rule shard count for hook sync', {
      projectPath, error: err.message
    });
  }
  const baselineHooks = _buildBaselineHooks(projConfig, engineProfile, ruleShardCount);

  // #3313: hook commands name the canonical, machine-stable install root —
  // never the checkout this process happens to be running from — so a
  // mutable builder/lane checkout resetting, switching branch, or being
  // deleted later cannot orphan an already-written hook. The canonical
  // copy is refreshed from THIS checkout on every sync (see
  // `_syncCanonicalHookScripts`'s own JSDoc for why that is always the
  // live server's own checkout); `_hasNonCanonicalHookEntry` only decides
  // whether to log an existing entry's migration as a distinct event —
  // `_mergeBaselineHooks` below replaces it either way.
  const canonicalRoot = _canonicalInstallRoot();
  _syncCanonicalHookScripts();
  let existingLocalHooks;
  try {
    existingLocalHooks = JSON.parse(fs.readFileSync(localFile, 'utf8')).hooks;
  } catch {
    existingLocalHooks = undefined; // absent, unreadable, or unparseable — nothing to detect
  }
  if (_hasNonCanonicalHookEntry(existingLocalHooks, canonicalRoot)) {
    log.info('Migrating a TangleClaw hook that named a non-canonical install root', { projectPath, canonicalRoot });
  }

  // Merge, never replace. The local file may hold hooks the OPERATOR wrote —
  // `settings.local.json` is where Claude Code puts their per-machine config, and
  // this function runs on every session launch, so a wholesale assignment would
  // discard them silently and repeatedly, which is the defect #752 fixed in the
  // shared file. Only the entries TangleClaw itself emits are reconciled.
  const safeBaselineHooks = _dropUnavailableHookEntries(baselineHooks, projectPath);
  const synced = _reconcileHooksFile(localFile, _resolveHooksObject(safeBaselineHooks, canonicalRoot));

  // Whenever the file exists there is something to keep out of a commit — not
  // only on the sync that created it. Gating on `written` would leave a project
  // whose local file is already in sync unprotected the moment its ignore rule
  // goes away (an operator deleting `.claude/.gitignore`, a `.gitignore` rewrite
  // upstream), and a settled sync is the common case forever after the first.
  if (fs.existsSync(localFile)) _ensureLocalSettingsIgnored(projectPath, localFile);

  if (synced.written || retiredShared.written || synced.refused) {
    log.info('Synced engine hooks', {
      projectPath,
      engine: engineId,
      target: LOCAL_SETTINGS_BASENAME,
      hasBaselineHooks: Object.keys(safeBaselineHooks).length > 0,
      // Stated separately from `written`, because a refused local write beside a
      // successful shared retirement would otherwise read as an installed hook.
      // The refusal's own warn is a different line and easy to miss.
      localWritten: synced.written,
      localRefused: synced.refused,
      // Counted so a regression shows up in the log rather than only in a lost hook.
      preservedForeign: synced.preservedForeign,
      replacedOwn: synced.replacedOwn,
      // Non-zero exactly once per project: the migration off the tracked file.
      retiredFromSharedSettings: retiredShared.replacedOwn
    });
  } else {
    // The settled path writes nothing, which is the point — but it must not also
    // be indistinguishable from never having run. This repo's recurring defect
    // (ADR 0001, #137/#140) is a PATCH path that FORGOT to call this function,
    // and the old unconditional info line was what told those two apart.
    log.debug('Engine hooks already in sync; nothing written', { projectPath, engine: engineId });
  }
}

// Governance detection lives in `governance-state.js` and is re-exported here
// unchanged, so `engines.isPluginGoverned` / `engines.governanceState` remain
// this module's public surface for every existing caller. The split exists
// because the forked directory scanner reads these too, and that process is
// designed to be SIGKILLed — it must never import this module, which opens the
// server's SQLite database via `store.js` at require time. See
// `lib/governance-state.js`.
const { isPluginGoverned, governanceState } = require('./governance-state');

// #262 (C1) — test seam for the machine-scope plugin-install check the
// migration action makes. Overridable in tests so they don't depend on live
// state. (There is deliberately no seam for reading TangleClaw's own settings
// file: the install reference is a reviewed constant, not a runtime read.)
const _internal = {
  // Test seam: the git question `_carrierIsCommitted` asks.
  // Bounded, and its `error` is read: spawnSync REPORTS ENOENT on `{error}`
  // rather than throwing, so a host without git on PATH would otherwise fall
  // back to the hardcoded list in silence — with no warning logged, because
  // nothing threw. This module already records that misreading spawnSync this
  // way broke three earlier checks (#891, #894), and this host's PATH really is
  // stale (#1619), so it is not hypothetical.
  checkIgnore: (projectPath, filename) => {
    const probe = spawnSync(
      'git', ['-C', projectPath, 'check-ignore', '-q', '--', filename],
      { stdio: 'ignore', timeout: 5000 }
    );
    if (probe.error) throw probe.error;
    return probe.status;
  },
  pluginsHome: () => path.join(os.homedir(), '.claude', 'plugins'),
  // #3313: the canonical, machine-stable root `syncEngineHooks` resolves
  // hook commands against -- `lib/tangleclaw-home.js`'s one base directory
  // for this install, read through this seam (not `tangleclawHome.baseDir()`
  // directly at the call sites) so a test can redirect it to a scratch
  // directory without relocating a real `$HOME`/`TANGLECLAW_HOME`.
  canonicalInstallRoot: () => tangleclawHome.baseDir(),
  // Injection seam for "what is installed on this machine". `resolveDefaultEngine`
  // reads it through here so the CALL SITES are testable: engine availability
  // otherwise comes from probing the host's PATH, which makes a test mean
  // different things on a developer box with four engines and on CI with none.
  // The five wired call sites went untested for exactly this reason, and an
  // untested call site is where #707 actually lived — the resolver was never
  // the hard part.
  listWithAvailability: (...args) => listWithAvailability(...args),
  // The settled detection cache, exposed so a test can age an entry and watch
  // the real TTL comparison decide — rather than assert against a helper written
  // to make the test pass.
  detectionResults: _detectionResults,
  // The in-flight probes. A test proves single-flight by firing concurrent asks
  // and reading this before any of them settles; there is no way to observe "how
  // many subprocesses were spawned" from outside, and the count is the claim.
  detectionInflight: _detectionInflight,
  // So a test can look an entry up the way the code does, rather than
  // hand-writing the key format and passing while the real one drifts.
  detectionKeyFor: (strategy, target) => _detectionKey(strategy, target)
};

/**
 * Recursively freeze an object literal and every plain-object value it holds.
 *
 * @param {object} o - Object to freeze in place.
 * @returns {object} The same object, frozen throughout.
 */
function _deepFreeze(o) {
  for (const v of Object.values(o)) {
    if (v && typeof v === 'object') _deepFreeze(v);
  }
  return Object.freeze(o);
}

/**
 * The prawduct plugin install reference TangleClaw writes into a migrated
 * project's `.claude/settings.json`.
 *
 * Mirrors prawduct's own published contract — `INSTALL_REFERENCE` in the
 * installed plugin's `lib/migrate_plugin.py` — which is `ref: "main"` (the
 * release surface) with `autoUpdate: true`, so a migrated project tracks
 * prawduct's current release instead of a frozen point in time.
 *
 * This is deliberately a reviewed literal and NOT a value read from a file at
 * run time. It used to be copied verbatim out of TangleClaw's own
 * `.claude/settings.json` — an untracked, machine-local, freely-mutable file —
 * so whatever that file happened to hold was stamped into every project
 * migrated on that machine, unreviewed and invisible in any diff. Two failures
 * followed. A stale `ref: "v2.1.5"` pin reached eleven repositories and left
 * them months behind upstream. Then the marketplace half of that file was
 * removed, after which migrations wrote `enabledPlugins` with no marketplace
 * to resolve it from — a plugin that silently never loads on any machine where
 * prawduct is not already registered. Sourcing this reference from any file
 * that can be absent, stale, or edited without review reproduces that defect
 * class, so it lives here where it is reviewable and diffable.
 *
 * Upstream currently marks `autoUpdate` provisional pending an empirical
 * check, so this value can legitimately change. Compare against
 * `INSTALL_REFERENCE` in the installed plugin's `lib/migrate_plugin.py` before
 * assuming it is still current; `test/c1-plugin-migration.test.js` pins the
 * expected shape so a divergence fails loudly instead of propagating silently.
 *
 * Both halves are ONE atomic reference: `enabledPlugins` without its
 * `extraKnownMarketplaces` entry is unresolvable, so neither is ever written
 * without the other.
 */
// Frozen all the way down, not just at the top level. This object is exported
// and its nested members are spread by reference into every project TangleClaw
// migrates, so a shallow freeze would leave `…prawduct.source.ref` writable —
// one mutation silently riding into every subsequent migration. That is the
// same unreviewed-mutation failure this constant exists to prevent, so the
// guarantee has to be real rather than nominal.
const PRAWDUCT_INSTALL_REFERENCE = _deepFreeze({
  enabledPlugins: { 'prawduct@prawduct': true },
  extraKnownMarketplaces: {
    prawduct: {
      source: { source: 'github', repo: 'brookstalley/prawduct', ref: 'main' },
      autoUpdate: true
    }
  }
});

/**
 * Whether a plugin reference is complete enough to write — it must name at
 * least one enabled prawduct plugin, and EVERY such plugin must carry the
 * marketplace entry that resolves it. A reference missing either half must
 * never reach a project's settings file: `enabledPlugins` alone installs an
 * unresolvable plugin, which fails silently on any machine where prawduct is
 * not already registered (and is therefore invisible on the machine that
 * wrote it).
 *
 * @param {object} ref - Candidate `{ enabledPlugins, extraKnownMarketplaces }`
 * @returns {boolean} True iff both halves are present and non-empty.
 */
function _isCompletePluginRef(ref) {
  if (!ref || typeof ref !== 'object') return false;
  const enabled = ref.enabledPlugins;
  if (!enabled || typeof enabled !== 'object') return false;
  const enabledKeys = Object.keys(enabled).filter((k) => k.startsWith('prawduct@') && enabled[k] === true);
  if (enabledKeys.length === 0) return false;
  const markets = ref.extraKnownMarketplaces;
  if (!markets || typeof markets !== 'object') return false;
  // Resolve each enabled plugin against ITS OWN marketplace, taken from the
  // `plugin@marketplace` key rather than assumed to be "prawduct". Only
  // `prawduct@prawduct` ships today, so hardcoding the name would pass for the
  // wrong reason and quietly wave through a reference it cannot actually
  // resolve the day a second marketplace exists.
  return enabledKeys.every((k) => {
    const marketplace = k.slice(k.indexOf('@') + 1);
    return Boolean(marketplace && markets[marketplace]);
  });
}

/**
 * Whether the prawduct plugin is installed at machine scope — i.e. writing the
 * reference will actually activate it on this machine's next session (vs. a
 * fresh machine that still needs `/plugin install`). Reads
 * `~/.claude/plugins/installed_plugins.json`. Fails closed (false) on any error:
 * a false negative only yields a `pending-activation` status, never a silent
 * governance gap or a false "migrated" claim.
 *
 * @returns {boolean}
 */
function pluginInstalledAtMachineScope() {
  try {
    const file = path.join(_internal.pluginsHome(), 'installed_plugins.json');
    if (!fs.existsSync(file)) return false;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const plugins = data && data.plugins;
    if (!plugins || typeof plugins !== 'object') return false;
    return Object.keys(plugins).some((k) => k.startsWith('prawduct@'));
  } catch {
    return false;
  }
}

/**
 * Migrate a project to V2-plugin governance (#262, C1). Writes TC's own plugin
 * reference into the project's `.claude/settings.json` — **non-destructive**:
 * every other key is preserved — then re-syncs engine hooks. Because
 * `isPluginGoverned` now returns true, the project reads as governed everywhere
 * TC gates on it; the hook re-sync emits TC's L1 prime into
 * `.claude/settings.local.json` and retires any stale vendored governance hook
 * reference from the tracked file (no destructive delete of the project's
 * vendored file). Idempotent: a no-op when
 * the project is already governed. **Pure config layer** — the caller owns
 * cohort gating (non-Claude) and session-safety.
 *
 * @param {string} projectPath - Absolute project root
 * @param {object} [options]
 * @param {object} [options.pluginRef] - Override the reference (tests); defaults to
 *   `PRAWDUCT_INSTALL_REFERENCE`. Rejected unless complete (both halves).
 * @returns {{written: boolean, alreadyGoverned: boolean, error?: string}}
 */
function migrateToPlugin(projectPath, options = {}) {
  if (isPluginGoverned(projectPath)) {
    return { written: false, alreadyGoverned: true };
  }
  const ref = options.pluginRef || PRAWDUCT_INSTALL_REFERENCE;
  if (!_isCompletePluginRef(ref)) {
    return {
      written: false,
      alreadyGoverned: false,
      error: 'refusing to write an incomplete plugin reference: enabledPlugins without a resolving '
        + 'extraKnownMarketplaces entry yields a plugin that silently never loads'
    };
  }

  const settingsDir = path.join(projectPath, '.claude');
  const settingsFile = path.join(settingsDir, 'settings.json');
  let settings = {};
  if (fs.existsSync(settingsFile)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    } catch (err) {
      // Never clobber a malformed settings.json — surface it for the operator.
      return {
        written: false,
        alreadyGoverned: false,
        error: `existing .claude/settings.json is unparseable, refusing to overwrite: ${err.message}`
      };
    }
  }

  // Non-destructive merge: every unrelated key in the project's settings
  // survives. The prawduct entries themselves are deliberately overwritten, not
  // preserved — a project carrying a stale pin is precisely what needs
  // correcting, so deferring to whatever it already had would defeat the point.
  // Both halves are written unconditionally. The completeness check above — not
  // this merge — is what guarantees a resolvable reference; an earlier version
  // guarded the marketplace merge on the ref carrying one, which silently
  // degraded to writing enabledPlugins alone whenever the ref lacked it. With
  // the ref validated, that branch could never be false, so it is gone: a dead
  // conditional here would read as a safeguard it is not.
  settings.enabledPlugins = { ...(settings.enabledPlugins || {}), ...ref.enabledPlugins };
  settings.extraKnownMarketplaces = { ...(settings.extraKnownMarketplaces || {}), ...ref.extraKnownMarketplaces };

  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');

  // Now that the project reads as governed, re-sync hooks: syncEngineHooks
  // rewrites the hooks block with TC's L1 prime alone, dropping any vendored
  // governance-hook reference. This is the "neutralize the vendored hook" step —
  // by reference-drop, not destructive file delete.
  // A re-sync failure here is non-fatal and self-healing: the reference IS
  // written (the durable effect), and because the project now reads as governed,
  // the NEXT syncEngineHooks — next session launch or boot-sync — drops the
  // vendored governance hook. So a transient throw leaves at worst a brief
  // dual-governance window, never an un-migrated project; returning written:true
  // is correct. We warn rather than fail the write.
  try {
    syncEngineHooks(projectPath);
  } catch (err) {
    log.warn('migrateToPlugin: hook re-sync failed (plugin reference written; self-heals on next sync)', { projectPath, error: err.message });
  }

  log.info('Migrated project to V2 plugin governance (#262)', { projectPath });
  return { written: true, alreadyGoverned: false };
}

module.exports = {
  configFilenameOf,
  _mergeBaselineHooks,
  _isTangleClawHookEntry,
  // Public names for the two helpers the wrap's ownership check relies on to decide
  // what it may commit without asking (#1509) — a caller outside this module.
  isTangleClawHookEntry: _isTangleClawHookEntry,
  managedBlockMarkers: _managedBlockMarkers,
  _reconcileHooksFile,
  _retireHooksIn,
  TC_HOOK_SCRIPTS,
  TC_LEGACY_HOOK_MARKERS,
  // Exported as a pair so no consumer re-types either basename: a guard asserting
  // "our hooks are NOT in the shared file" must name the same string this module
  // writes, or it passes while pointing somewhere else.
  SHARED_SETTINGS_BASENAME,
  LOCAL_SETTINGS_BASENAME,
  SHARED_HOOK_SETTINGS_PATHS,
  detect,
  detectEngine,
  detectEngineAsync,
  anyEngineInstalled,
  engineReadiness,
  // Exported so "Check again" can drop the cached login PATH, and so the merge
  // rule (never lose a path the server could already see) can be pinned.
  resetDetectionCache,
  refreshDetectionPath,
  detectionWasProbed,
  detectionProbeAttempted,
  lastKnownAvailability,
  _detectionPath,
  resolveDefaultEngine,
  honorsLaunchMode,
  silentPrimeDisposition,
  provenanceSurfaces,
  settingDisposition,
  reportMissingConfigCarrier,
  resolveProfile,
  ENGINE_CONDITIONAL_SETTINGS,
  READ_CAPABILITIES,
  reconcileLaunchMode,
  resolveAiderLaunch,
  AIDER_INTERPRETER_CONTRACT,
  applyAiderLaunchOverlay,
  AIDER_DEFAULT_NUM_CTX,
  engineDisplayName,
  isPluginGoverned,
  governanceState,
  migrateToPlugin,
  pluginInstalledAtMachineScope,
  PRAWDUCT_INSTALL_REFERENCE,
  _isCompletePluginRef,
  _internal,
  listWithAvailability,
  engineClientPayload,
  getWithAvailability,
  validateProfile,
  generateConfig,
  writeEngineConfig,
  isHandsOffRepo,
  HANDS_OFF_CARRIER_FILENAME,
  runAiderTask,
  aiderTaskContract,
  retireInactiveEngineConfig,
  _atomicWriteConfigFile,
  INACTIVE_CONFIG_MARK,
  GENERATED_HEADER_MARK,
  validateParity,
  validateStatusParity,
  _getRulesContent,
  _serviceTokenAuthLines,
  _medusaSwitchboardLines,
  MEDUSA_REPLY_GUIDANCE,
  _generateClaudeMd,
  // Exported so the identity pins can reach the generator that produced the
  // #1619 defect: a plugin-governed project's tracked CLAUDE.md comes from
  // here, not from `_generateClaudeMd`.
  _generateOperationalBlock,
  analyzeGovernedCarrier,
  legacyCarrierContext,
  CLAUDE_MD_GENERATED_HEADER,
  _isCommittedCarrier,
  // Exported so the identity matrix can build its fixtures from the real
  // emitters rather than from copied prose (#1619). The others it needs —
  // `_medusaSwitchboardLines`, `_buildSharedDocsSection` and
  // `GENERATED_HEADER_MARK` — are already exported from this same object.
  _apiOriginDiscoveryLines,
  _carrierIsCommitted,
  _generateCodexYaml,
  _generateAiderConf,
  _generateAiderModelSettings,
  AIDER_MODEL_SETTINGS_RELPATH,
  _generateAiderConventionsMd,
  AIDER_CONVENTIONS_RELPATH,
  _generateGeminiMd,
  _mergeManagedBlock,
  _managedBlockMarkers,
  _extractManagedBlock,
  _demoteTopLevelHeadings,
  SHARED_CONVENTION_CARRIERS,
  syncEngineHooks,
  _resolveHookPlaceholders,
  _resolveHooksObject,
  _canonicalInstallRoot,
  _canonicalHooksDir,
  _syncCanonicalHookScripts,
  _hasNonCanonicalHookEntry,
  _dropUnavailableHookEntries,
  _buildSharedDocsSection,
  _buildBaselineHooks,
  SESSION_START_REENTRY_MATCHER,
  // Exported as a pair so a guard can pin BOTH halves of the rename contract: the
  // names TangleClaw has ever emitted must stay retired, and no retirement marker may
  // match a name it currently emits (#1007).
  _TC_LEGACY_HOOK_MARKERS: TC_LEGACY_HOOK_MARKERS,
  _TC_HOOK_SCRIPTS: TC_HOOK_SCRIPTS,
  // #3453 — canonical global-rules digest, the carrier/receipt stamp it feeds,
  // the Codex AGENTS.md byte guard, and the legacy per-install file check.
  globalRulesDigest,
  globalRulesDigestShort,
  _globalRulesDigestLine,
  AGENTS_MD_CODEX_BYTE_LIMIT,
  checkAgentsMdByteBudget,
  _legacyGlobalRulesPath,
  _maybeWarnLegacyGlobalRulesFile
};
