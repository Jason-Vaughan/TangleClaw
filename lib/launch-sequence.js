'use strict';

/**
 * The launch sequence (Train 21): a session's context served over `tc start`
 * in four acknowledged steps instead of one unconfirmed push.
 *
 * This module owns three things:
 * - **The snapshot.** At launch the four steps are rendered once, paged, and
 *   frozen in the store with the session row (`buildSnapshot`). Every serve
 *   returns the stored bytes, so a digest the agent was shown always describes
 *   what it was served, across restarts and rule edits.
 * - **The identity handshake.** A pane carries `TANGLECLAW_LAUNCH_ID`, minted
 *   before tmux starts and bound in the transaction that creates the session
 *   row. The server never infers "the latest active session".
 * - **The ack protocol.** `next` serves pages and applies acknowledgements
 *   inside one transaction, by fixed rules evaluated in a fixed order.
 *
 * The launch id is attribution, not authentication. A local process that
 * forges one gains nothing beyond marking steps read.
 *
 * @module lib/launch-sequence
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const recoveryDefault = require('./recovery-default');
const authGate = require('./auth-gate');
const projectConfig = require('./project-config');
const engines = require('./engines');
const startupControlCodex = require('./startup-control-codex');
const continuity = require('./continuity');
const { pageOverhead, ackCommand, reviewCommand, REVISION_REASONS } = require('./launch-page');
const ruleDriftOf = require('./launch-rule-drift');
const launchBindingGuard = require('./launch-binding-guard');
const launchBootstrap = require('./launch-bootstrap');
const medusa = require('./medusa');
const medusaRegistry = require('./medusa-registry');
const primerLaunchWiring = require('./primer-launch-wiring');
const startupAnnounce = require('./medusa-startup-announce');
const operatingPrimer = require('./operating-primer');
const { RESUME_AND_STOP, READY_VERDICT_PLACEHOLDER } = launchBootstrap;
// `NOT_EVALUATED` became gate-bearing when it joined RECOVERY_VERDICTS, so it is
// imported rather than spelled. `launch-preflight` requires nothing, so this is
// cycle-free.
const PREFLIGHT_VERDICTS_MODULE = require('./launch-preflight');
const { VERDICTS: PREFLIGHT_VERDICTS } = PREFLIGHT_VERDICTS_MODULE;
const { createLogger } = require('./logger');

const log = createLogger('launch-sequence');

/** The envelope schema `next` answers with. */
const LAUNCH_SCHEMA = 'tc.launch/1';

/** The schema `status` answers with. */
const STATUS_SCHEMA = 'tc.launch-status/1';

/** The attestation schema `ready` accepts. */
const READY_SCHEMA = 'tc.ready/1';

/** The envelope schema `review` answers with: a re-read, never a serve. */
const REVIEW_SCHEMA = 'tc.launch-review/1';

/**
 * The shortest reconciliation the server accepts where one is required.
 *
 * A structural check, never a quality judgment: the server cannot tell a good
 * reconciliation from a bad one, and pretending otherwise would put it in the
 * business of grading prose. What it can tell is that a field holding four
 * words is not an account of anything.
 * @type {number}
 */
const MIN_RECONCILIATION_CHARS = 40;

/**
 * The tool-output limit assumed for an engine that declares none. Low on
 * purpose: an unmeasured engine gets more, smaller pages rather than a page it
 * may silently truncate.
 * @type {number}
 */
const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 8000;

/**
 * The smallest page budget a sequence is created with. A declared limit so
 * small that the footer leaves less than this is treated as a misdeclaration,
 * not honoured into one-line pages.
 * @type {number}
 */
const MIN_PAGE_BUDGET = 1000;

/** How long a caller should wait before asking about a launch id that is not bound yet. */
const NOT_BOUND_RETRY_MS = 500;

/** A launch id is 128 random bits, base64url: 22 characters. */
const LAUNCH_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/**
 * What a launch records when NO evaluation evidence reached it at all.
 *
 * This is missing evidence, not a benign default. An applicable launch owes the
 * check, so a result that is absent, null or malformed at the snapshot boundary
 * **requires recovery**: failing to establish current continuity is not evidence
 * that continuity is sound, and a launch that checked nothing must not reach an
 * ungated READY.
 *
 * It is NOT the shape of a legitimate first launch. The evaluator reaches
 * `first-launch` only after establishing no sessions, no publication rows, no
 * continuity index and an absent handoff, with integrity checks preceding it —
 * a positively evaluated verdict that happens to be benign. A failed read or an
 * omitted argument cannot establish those absences, so a healthy launch passes
 * its explicit successful evaluation rather than leaving `preflight` out. That
 * is also why there is ONE default and not a permissive constructor case beside
 * a restrictive fallback: the permissive one would be the hole, reopened.
 *
 * `evaluationMissing` says only that NO USABLE RESULT IS AVAILABLE. It is not a
 * claim that nothing ran — a result may have been produced and then lost,
 * dropped or malformed on its way here, and this constant cannot tell which.
 * `evaluationFailed` is reserved for a POSITIVELY OBSERVED failure: the
 * evaluator was called and it threw. Neither satisfies a required successful
 * check, and treating the absence of evidence as evidence of absence is the
 * very mistake this whole constant exists to stop.
 * @type {{verdict: string, reason: string, requiresRecovery: boolean, requiresReconciliation: boolean, worktreeDirty: null, evaluationFailed: boolean, evaluationMissing: boolean}}
 */
const PREFLIGHT_NOT_EVALUATED = {
  verdict: PREFLIGHT_VERDICTS.NOT_EVALUATED,
  reason: 'no usable preflight result is available for this launch, so the previous session\'s handoff is unchecked',
  requiresRecovery: true,
  requiresReconciliation: false,
  worktreeDirty: null,
  evaluationFailed: false,
  evaluationMissing: true
};

/**
 * The parts of the protocol no version has filled in yet. Named in every status
 * answer so a reader can tell "not built yet" from "checked, and false" — the
 * same honesty the preflight verdict keeps.
 *
 * Empty since #1587: the recovery gate was the last stage this protocol was
 * serving without, and it now gates step 4 and READY. The field stays, and stays
 * a list, because the answer "nothing is pending" is worth being able to READ —
 * a reader who finds no field cannot tell it from a reader whose version never
 * had one.
 * @type {{stages: string[], reason: string}}
 */
const PENDING_STAGES = {
  stages: [],
  reason: 'every stage of this launch protocol ships in this version: the steps are served, acknowledged and attested, the handoff preflight states a verdict, and the recovery gate acts on it'
};

/**
 * Per-stage prose for the all-acked page (#1693). `banner`/`sequence` are
 * already done by the time every step is acknowledged, so only `freshness`
 * and `propose` ever apply — but which comes first still walks
 * `launchBootstrap.OPENING_ORDER` at call time rather than being written in a
 * fixed order here, so a reorder there is not a silent drift on this page.
 * @type {Record<string, string>}
 */
const _ALL_ACKED_STAGE_PROSE = {
  freshness: 'Do the read-only freshness checks the task step asked for, then attest — so the operator can '
    + 'see the context arrived and was read:\n'
    + `  tc start ready --verdict <${READY_VERDICT_PLACEHOLDER}> --first-action "<the first action you propose>"`,
  propose: 'READY records initialization, not authorization: it does not approve the action you propose, '
    + `and every confirmation rule in your context still applies. Then ${RESUME_AND_STOP}.`
};

/** The text served once every step is acknowledged (#1693). @returns {string} */
function _allAckedContent() {
  const stages = launchBootstrap.OPENING_ORDER.filter((id) => Object.prototype.hasOwnProperty.call(_ALL_ACKED_STAGE_PROSE, id));
  return 'All four launch steps are acknowledged. Your session context is complete.\n\n'
    + stages.map((id) => _ALL_ACKED_STAGE_PROSE[id]).join('\n\n');
}

/**
 * Per-stage prose for the already-attested page (#1693) — only `propose`
 * applies once READY is recorded, reframed past tense, but it is still
 * selected by walking `launchBootstrap.OPENING_ORDER` rather than written
 * unconditionally, so a stage added after `propose` has somewhere to land.
 * @type {Record<string, (readyAt: string) => string>}
 */
const _ALREADY_ATTESTED_STAGE_PROSE = {
  propose: (readyAt) => `All four launch steps are acknowledged and this launch attested READY at ${readyAt}. `
    + `There is nothing left to pull. ${RESUME_AND_STOP.charAt(0).toUpperCase()}${RESUME_AND_STOP.slice(1)}`
    + ' — READY recorded that your context arrived, not that the work is approved.'
};

/**
 * The text served once a sequence has attested READY (#1693).
 * @param {string} readyAt - When this sequence attested READY
 * @returns {string}
 */
function _alreadyAttestedContent(readyAt) {
  const stages = launchBootstrap.OPENING_ORDER.filter((id) => Object.prototype.hasOwnProperty.call(_ALREADY_ATTESTED_STAGE_PROSE, id));
  return stages.map((id) => _ALREADY_ATTESTED_STAGE_PROSE[id](readyAt)).join('\n\n');
}

/**
 * Mint a launch id.
 * @returns {string}
 */
function mintLaunchId() {
  return crypto.randomBytes(16).toString('base64url');
}

/**
 * A step's digest: the first 16 hex characters of the SHA-256 of its content.
 * @param {string} content - The frozen step content
 * @returns {string}
 */
function stepDigest(content) {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/**
 * The tool-output limit an engine declares, or the conservative default with
 * the reason it applies.
 * @param {object|null} engineProfile - Engine profile
 * @returns {{maxChars: number, measured: boolean, reason: string|null}}
 */
function resolveToolOutput(engineProfile) {
  const declared = engineProfile && engineProfile.capabilities && engineProfile.capabilities.toolOutput;
  const maxChars = declared && declared.maxChars;
  if (Number.isInteger(maxChars) && maxChars > 0) {
    return { maxChars, measured: true, reason: null };
  }
  if (declared) {
    log.warn('Engine declares an unusable toolOutput.maxChars — using the default', {
      engine: engineProfile.id, maxChars
    });
  }
  return {
    maxChars: DEFAULT_TOOL_OUTPUT_MAX_CHARS,
    measured: false,
    reason: `the engine declares no measured tool-output limit, so ${DEFAULT_TOOL_OUTPUT_MAX_CHARS} characters is assumed`
  };
}

/**
 * The page budget for a tool-output limit: what is left once the printed
 * footer is taken out.
 * @param {number} maxChars - The engine's tool-output limit
 * @returns {number}
 */
function pageBudgetFor(maxChars) {
  return Math.max(MIN_PAGE_BUDGET, maxChars - pageOverhead());
}

/**
 * Whether a launch gets a sequence, and why not when it does not.
 *
 * Decided from the engine's declared `launchSequence` capability, never from
 * its name. An engine that declares nothing is not assumed to run `tc`.
 * @param {object|null} engineProfile - Engine profile
 * @param {string|null} [launchReason] - A reason this launch opts out
 *   regardless of engine (for example, a launch with its prime disabled)
 * @returns {{applicable: boolean, reason: string|null}}
 */
function resolveApplicability(engineProfile, launchReason = null) {
  if (launchReason) return { applicable: false, reason: launchReason };
  const declared = engineProfile && engineProfile.capabilities && engineProfile.capabilities.launchSequence;
  if (declared && declared.supported === true) return { applicable: true, reason: null };
  if (declared && declared.supported === false) {
    return { applicable: false, reason: declared.reason || 'the engine declares no launch-sequence support' };
  }
  return { applicable: false, reason: `engine ${engineProfile ? engineProfile.id : '(unknown)'} does not declare launch-sequence support` };
}

/**
 * Split content into pages of at most `budget` characters.
 *
 * Pages end on a paragraph boundary where one fits. A paragraph larger than the
 * budget is split on a line boundary, and a line larger than the budget on a
 * character boundary (never inside a surrogate pair).
 * @param {string} content - The step content
 * @param {number} budget - Characters per page
 * @returns {Array<[number, number]>} Half-open `[start, end)` offsets; one
 *   empty page for empty content
 */
function paginate(content, budget) {
  if (content.length === 0) return [[0, 0]];
  const pages = [];
  let start = 0;
  while (start < content.length) {
    if (content.length - start <= budget) {
      pages.push([start, content.length]);
      break;
    }
    const window = content.slice(start, start + budget);
    let end;
    const paragraph = window.lastIndexOf('\n\n');
    const line = window.lastIndexOf('\n');
    if (paragraph > 0) end = start + paragraph + 2;
    else if (line > 0) end = start + line + 1;
    else {
      end = start + budget;
      const code = content.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    pages.push([start, end]);
    start = end;
  }
  return pages;
}

/**
 * Whether a page starts part-way through a paragraph.
 * @param {string} content - The step content
 * @param {number} start - The page's start offset
 * @returns {boolean}
 */
function pageIsContinued(content, start) {
  return start > 0 && content.slice(start - 2, start) !== '\n\n';
}

/**
 * SHA-256 of a file, or null when it cannot be read.
 * @param {string|null} file - Absolute path
 * @returns {string|null}
 */
function _fileHash(file) {
  if (!file) return null;
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * The identity of a rule set: one entry per rule, hashed over its content.
 *
 * One derivation, because two readers compare it — the manifest a snapshot is
 * built with, and the live check that asks whether the rules changed under it.
 * A second copy of this shape would eventually hash a different thing and
 * report a rule change on every request, or none ever.
 * The `source` is a parameter rather than a literal because car 21.10 fingerprints
 * three kinds of governing text with one helper. It stays `project` by default so
 * every existing caller keeps producing exactly the rows it produced before.
 * @param {Array<{id: number, content: string}>} rules - Active startup rules, as rendered
 * @param {string} [source] - Which governing source these rows came from
 * @returns {Array<{id: number, source: string, revision: number|null, contentHash: string}>}
 */
function ruleFingerprints(rules, source = 'project') {
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  return (rules || []).map((rule) => {
    let revision = null;
    try {
      const versions = store.sessionRules.listVersions(rule.id);
      revision = versions.length > 0 ? versions[0].versionNo : null;
    } catch {
      revision = null;
    }
    return { id: rule.id, source, revision, contentHash: sha(rule.content.trim()) };
  });
}

/**
 * The full governing-text manifest: project rules, the global rule set, and
 * every shared document this project can reach.
 *
 * This is what a wrap freezes into its handoff and what a launch compares
 * against it (car 21.10). It is deliberately NOT what `buildSourceManifest`
 * stores under `rules`: that array is the input to §2.2's revision check, whose
 * ratified trigger is a change to the PROJECT rules served in step 2. Widening
 * it would make a global-rules edit re-render four steps and move the cursor
 * back, which is a change to Chunk 02's approved protocol and not this car's to
 * make.
 *
 * `manifestSources` is what makes the diff honest: it records which sources
 * were actually looked at, so a reader can tell a project with no shared
 * documents from a wrap that never examined any.
 *
 * **It reads every source itself, and takes no rules from its caller.** An
 * earlier cut let the launch pass the rules it had already rendered, to save a
 * query. That made the two manifests the diff compares come from different
 * populations: the launch's bundle is filtered to rules with usable content,
 * the wrap's read is not, so a project holding one empty rule reported it as
 * removed on every launch and blocked READY forever for a deletion that never
 * happened. Worse, a caller whose own rules query THREW handed in `[]`, which
 * is indistinguishable from "this project has no rules" and rendered as every
 * rule removed. One reader, one failure mode, both sides identical.
 *
 * @param {object} project - Project record
 * @returns {{rules: object[], manifestSources: string[]}} The manifest
 */
function manifestFingerprints(project) {
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const rules = [];
  const sources = [];

  try {
    const rows = store.sessionRules.listActiveForProject(project.id)
      // The same usability predicate the prime applies, imported rather than
      // restated: a rule counted by one population and not the other reads as
      // drift nobody caused.
      .filter(ruleDriftOf.isUsableRule);
    rules.push(...ruleFingerprints(rows, 'project'));
    sources.push('project');
  // prawduct:allow prawduct/broad-except -- a source that cannot be read is left UNDECLARED, so
  // the diff reports it as unreadable rather than as an empty set that reads like "none exist"
  } catch (err) {
    log.warn('Project rules unreadable for the governing manifest', {
      project: project.name, error: err.message
    });
  }

  try {
    // `loadMeasured`, not `load`: the latter answers `''` for a document that is
    // missing, unreadable AND genuinely empty, and `sha('')` is a real-looking
    // hash for a measurement nobody took. Unreadable on both sides it compares
    // equal and prints "nothing changed"; unreadable on one side it reports a
    // global-rules edit nobody made and refuses READY over it. The try/catch
    // below cannot cover this: `load` catches its own errors and the missing
    // file, so it does not throw for either realistic failure.
    const { text, measured } = store.globalRules.loadMeasured();
    // One row, because the global rules are one document on this install — there
    // is no per-rule identity to diff below the set. Trimmed, and `globalRulesHash`
    // on the handoff document is NOT: that field predates this car and is read by
    // 21.8's preflight, so it keeps its own rule. This row is the one the drift
    // diff reads; see the handoff document's own note.
    rules.push({
      id: 'global',
      source: 'global',
      revision: null,
      // null, not a hash of the empty string — the same treatment `_fileHash`
      // gives an unreadable shared document.
      contentHash: measured ? sha(String(text || '').trim()) : null,
      measured,
      label: 'the global rules'
    });
    sources.push('global');
    if (!measured) {
      log.warn('Global rules could not be read for the governing manifest — drift cannot speak for them', {
        project: project.name
      });
    }
  // prawduct:allow prawduct/broad-except -- see above: undeclared beats a fabricated empty set
  } catch (err) {
    log.warn('Global rules unreadable for the governing manifest', {
      project: project.name, error: err.message
    });
  }

  try {
    const unreadable = [];
    for (const doc of store.sharedDocs.listForProject(project.id)) {
      const hash = _fileHash(doc.filePath);
      // `_fileHash` answers null for a file it could not read, and null is not
      // a hash. Left as one, a document unreadable at BOTH the wrap and this
      // launch compares equal to itself and is reported as unchanged — a
      // measurement nobody took, on the one source this car adds, with nothing
      // anywhere saying the read failed.
      if (hash === null) unreadable.push({ id: doc.id, path: doc.filePath });
      rules.push({
        id: doc.id,
        source: 'shared',
        revision: null,
        contentHash: hash,
        measured: hash !== null,
        label: `shared document ${doc.name}`
      });
    }
    if (unreadable.length > 0) {
      log.warn('Shared documents could not be hashed for the governing manifest — drift cannot speak for them', {
        project: project.name, documents: unreadable
      });
    }
    sources.push('shared');
  // prawduct:allow prawduct/broad-except -- see above
  } catch (err) {
    log.warn('Shared documents unreadable for the governing manifest', {
      project: project.name, error: err.message
    });
  }

  return { rules, manifestSources: sources };
}

/**
 * What a snapshot was built from, so a later check can tell whether a rule or
 * a governing file changed underneath it.
 * @param {object} project - Project record
 * @param {object} engineProfile - Engine profile
 * @param {Array<{id: number, content: string}>} rules - The active startup rules the steps rendered
 * @param {{maxChars: number, measured: boolean, reason: string|null}} toolOutput - The limit the
 *   pages were sized against, and whether it was measured or assumed
 * @param {object|null} [renderContext] - The launch-time inputs the steps were rendered with, kept
 *   so a later revision can re-render the same content rather than a degraded version of it
 * @returns {object}
 */
function buildSourceManifest(project, engineProfile, rules, toolOutput, renderContext = null) {
  const configFile = engines.configFilenameOf(engineProfile);
  let sharedDocs = [];
  try {
    // The same traversal the governance step renders from (`store.sharedDocs
    // .listForProject`): the manifest answers "did a source change under this
    // snapshot", which it cannot do if it hashes a different set than the step
    // served.
    sharedDocs = store.sharedDocs.listForProject(project.id)
      .map((doc) => ({ id: doc.id, hash: _fileHash(doc.filePath) }));
  // prawduct:allow prawduct/broad-except -- a manifest read must not fail the launch; the gap is recorded as null
  } catch (err) {
    log.warn('Shared documents unreadable for the launch manifest', { project: project.name, error: err.message });
    sharedDocs = null;
  }
  return {
    // Recorded, not only used: an assumed limit is a fact about this snapshot
    // that `tc start status` has to be able to tell its reader (#1580).
    toolOutput,
    // The inputs only the launch has. Steps 2-4 are re-rendered when the rules
    // change under a snapshot, and the collector that renders them takes facts
    // no later request can recompute (the launch heal's report, the operator
    // host, the workspace id). Recorded here rather than in a column of their
    // own: the manifest's question is "what was this built from", and these are
    // part of the answer. A sequence that carries none (one created before they
    // were recorded) re-renders from what is knowable then, and says so.
    renderContext,
    rules: ruleFingerprints(rules),
    // The SAME derivation `lib/engines.js` stamps into every generated carrier
    // header (#3453) — `engines.globalRulesDigest()`, not a second hash of the
    // document computed here, so a carrier and this manifest can never report
    // two different answers for "what digest was this built from". The full
    // hash stays under its pre-existing name (read by the drift comparison at
    // line ~1294); `globalRulesDigestShort` is the explicit, human-comparable
    // receipt a reader can hold up against a carrier's own stamped header line.
    globalRulesHash: engines.globalRulesDigest(),
    globalRulesDigestShort: engines.globalRulesDigestShort(),
    engineConfig: configFile ? { file: configFile, hash: _fileHash(path.join(project.path, configFile)) } : null,
    sharedDocs,
    continuityIndexHash: _fileHash(continuity.indexPath(project.path)),
    // #1675 — the publication this launch's Resume was drawn from, so it can be
    // compared with the one a wrap's result named. Null when the launch read
    // none. Taken from the render context rather than re-read: a second read of
    // `current.json` could name a different document than the one rendered.
    handoffDigest: _consumedHandoff(renderContext).digest,
    handoffPublicationId: _consumedHandoff(renderContext).publicationId
  };
}

/**
 * Whether a launch's global-rules digest reads stale against today's live
 * one, and why (#3453, PRR-B B1).
 *
 * A manifest recorded before this digest field existed carries no
 * `globalRulesHash` at all — not "the rules were empty", an absent value
 * `_fileHash`-style callers already treat as "could not be measured", not as
 * "measured and equal". Reading that absence as `stale: false` would report
 * a pre-feature session as freshly built against text it may never have
 * seen, which is the one direction this check exists to catch. An absent
 * digest and a MISMATCHED digest are therefore both `stale: true`, but kept
 * distinguishable by `reason` — a caller that only cares "is this safe to
 * trust" treats them the same; one that wants to explain why does not have
 * to guess.
 * @param {object|null} sourceManifest - `sequence.sourceManifest`, or null.
 * @returns {{stale: boolean, reason: (string|null)}}
 */
function _governingTextStaleness(sourceManifest) {
  const atLaunch = sourceManifest && sourceManifest.globalRulesHash;
  if (!atLaunch) {
    return {
      stale: true,
      reason: 'this launch recorded no global-rules digest at all (it predates digest tracking, or ran '
        + 'with no launch sequence) — treated as stale because freshness cannot be confirmed; relaunch to pick '
        + 'up a current receipt'
    };
  }
  if (atLaunch !== engines.globalRulesDigest()) {
    return {
      stale: true,
      reason: 'the global rules changed since this launch — relaunch, or resync carriers, to pick up the current text'
    };
  }
  return { stale: false, reason: null };
}

/**
 * Which publication a launch consumed, from its render context (#1675).
 * @param {object|null} renderContext
 * @returns {{digest: (string|null), publicationId: (string|null)}}
 */
function _consumedHandoff(renderContext) {
  const h = renderContext && renderContext.handoffResume;
  return {
    digest: h && typeof h.digest === 'string' ? h.digest : null,
    publicationId: h && typeof h.publicationId === 'string' ? h.publicationId : null
  };
}

/**
 * Build the sequence `store.sessions.start` binds to the new session.
 * @param {object} args
 * @param {string} args.launchId - From `mintLaunchId`
 * @param {object} args.project - Project record
 * @param {object} args.engineProfile - Engine profile
 * @param {{applicable: boolean, reason: string|null}} args.applicability - From `resolveApplicability`
 * @param {{identity: string, governance: string, state: string, task: string}|null} args.rendered -
 *   From `sessions.renderLaunchSteps`; null for a not-applicable launch
 * @param {Array<{id: number, content: string}>} args.rules - The startup rules the steps rendered
 * @param {{verdict: string, requiresRecovery: boolean, reason: string}} [args.preflight] -
 *   The verdict step 3 was rendered with. BOTH `verdict` and a boolean
 *   `requiresRecovery` are required: a result carrying only one is not usable
 *   (`launchPreflight.isUsableResult`) and is normalized to missing evidence,
 *   which owes recovery. Omitting the argument does the same — a healthy launch
 *   states its successful evaluation rather than leaving this out.
 * @param {'operator'|'advisory'} [args.recoveryMode] - The project's recovery mode, frozen with the launch.
 *   Omitted means `operator`, the blocking side: this is not the product's default, which the launch
 *   resolves from the login gate and passes in (`lib/sessions.js#_resolveLaunchRecoveryMode`)
 * @param {object|null} [args.renderContext] - The launch-time render inputs, for a later revision
 * @param {object|null} [args.ruleDrift] - What changed in the governing text since the handoff,
 *   frozen so step 3 and the READY gate cannot disagree about it
 * @param {object|null} [args.attestedManifest] - The live governing-text manifest this launch
 *   read (`launchSequence.manifestFingerprints`), frozen beside `ruleDrift` so a later, POST-READY
 *   check (#2191) can ask "did anything change since this launch attested" against what the launch
 *   actually read, rather than recomputing live each time and risking mid-request drift
 * @returns {object} The `launchSequence` argument of `store.sessions.start`
 */
function buildSnapshot({
  launchId, project, engineProfile, applicability, rendered, rules, preflight = PREFLIGHT_NOT_EVALUATED,
  recoveryMode = 'operator', renderContext = null, ruleDrift = null, attestedManifest = null
}) {
  const tool = resolveToolOutput(engineProfile);
  const pageBudget = pageBudgetFor(tool.maxChars);
  // Normalized HERE, not left to the default parameter, because a default only
  // fires for `undefined`. An explicit `null` or a malformed object slips past
  // it and then reads as falsy at the gate below — which is the same open gate
  // an omitted argument used to give, reached by a different route. One
  // normalization, so storage, renderer and gate cannot disagree about what a
  // result we do not have means.
  // A verdict STRING is not a usable result. The gate below reads
  // `requiresRecovery`, so an object carrying a verdict and nothing else passes
  // a verdict-only guard and then reads falsy — recording `recovery: 'none'` for
  // a launch nobody evaluated. Both fields are required, or this is missing
  // evidence.
  const usablePreflight = PREFLIGHT_VERDICTS_MODULE.isUsableResult(preflight);
  const measuredPreflight = usablePreflight ? preflight : PREFLIGHT_NOT_EVALUATED;
  if (!usablePreflight) {
    // The attempted-failure path logs from its catch; without this, the
    // missing-evidence half is the only recovery demand with no destination for
    // the reader it sends looking. Says WHAT ARRIVED rather than what happened
    // upstream: "nothing was passed" and "something malformed was passed" are
    // different bugs at the call site, and neither is proof that no evaluation
    // ran.
    log.warn('No usable preflight result for this launch snapshot — recording missing evidence, which owes recovery', {
      project: project && project.name,
      received: preflight === undefined ? 'nothing' : (preflight === null ? 'null' : typeof preflight)
    });
  }
  const base = {
    launchId,
    pageBudget,
    preflight: measuredPreflight,
    // Read from the predicate the preflight decided, never re-derived from the
    // verdict word: `requiresRecovery` is not a function of the verdict for
    // `workspace-unavailable`, so a recomputation would answer `false` for the
    // one case nobody measured (`lib/sessions.js#_storedPreflight`).
    recovery: measuredPreflight.requiresRecovery === true ? 'required' : 'none',
    // Frozen with the launch, like the rules and the verdict. A project whose
    // setting is edited while a pane is mid-launch keeps playing by the rules it
    // was told at step 1 — the alternative is a session that is withheld step 4
    // and then, one edit later, allowed to attest without anyone clearing it.
    recoveryMode,
    sourceManifest: {
      ...buildSourceManifest(project, engineProfile, rules || [], tool, renderContext),
      // Rides the manifest rather than taking a column: it is a fact about what
      // this snapshot was built against, which is exactly what the manifest
      // answers, and a revision recomputes nothing about it (a revision is
      // about THIS launch's rules changing, not about the previous session's).
      ruleDrift,
      // The live governing-text manifest this launch read when it computed
      // `ruleDrift` above — the baseline a post-READY check (#2191) diffs the
      // CURRENT live manifest against, so "did anything change since this
      // launch attested" compares against what the launch actually read rather
      // than something recomputed fresh (and possibly inconsistent) each time.
      attestedManifest
    }
  };
  if (!applicability.applicable) {
    // A launch with no steps has nothing to withhold and can never attest —
    // `_serve` and `ready` both refuse it with SEQUENCE_NOT_APPLICABLE first —
    // so `required` here would be a demand nothing enforces and no surface
    // shows. The verdict itself is still recorded in `preflight`, which is
    // where a reader asking "was this project's handoff sound" should look.
    return {
      ...base,
      recovery: 'none',
      applicability: 'not-applicable',
      notApplicableReason: applicability.reason,
      steps: []
    };
  }
  const steps = store.LAUNCH_STEP_IDS.map((id) => {
    const content = rendered[id];
    return { id, content, digest: stepDigest(content), pageOffsets: paginate(content, pageBudget) };
  });
  return { ...base, applicability: 'applicable', notApplicableReason: null, steps };
}

/**
 * A protocol refusal.
 * @param {number} status - HTTP status
 * @param {string} code - Stable machine code
 * @param {string} error - What happened and what to do
 * @param {object} [extra] - Fields a client branches on
 * @returns {{status: number, body: object}}
 */
function _refuse(status, code, error, extra = {}) {
  // Logged here rather than at each site: a session that received no sequence
  // and one that received all four looked identical from outside, because every
  // refusal is built through this one helper and none of them narrated.
  // LAUNCH_NOT_BOUND is the expected race while a launch finishes recording,
  // and `tc` retries it: at info it would be the loudest line in a healthy
  // launch. Everything else is a refusal somebody has to be able to find.
  log[code === 'LAUNCH_NOT_BOUND' ? 'debug' : 'info']('Launch-sequence request refused', { code, status, ...extra });
  return { status, body: { ...extra, error, code } };
}

/**
 * The sentence for a launch whose binding the write floor would also refuse:
 * the floor's cause, what that means for the sequence, and the floor's
 * recovery. Read from `lib/launch-binding-guard.js` because these routes are on
 * its exception list and answer for themselves, and a pane must be told the
 * same thing by both.
 * @param {string} reason - The binding reason, as the floor names it
 * @param {string} consequence - What it means for this sequence, one sentence
 * @returns {string}
 */
function _bindingRefusal(reason, consequence) {
  const { causeFor, recoveryFor, BINDING_STATES } = launchBindingGuard;
  return `${causeFor(reason)} ${consequence} ${recoveryFor(BINDING_STATES.STALE, reason)}`;
}

/**
 * Resolve the sequence a request is about, or the refusal that says why not.
 * @param {object} args
 * @param {string|null} args.launchId - The pane's launch id, if it sent one
 * @param {number|null} args.projectId - The pane's project id, if it sent one
 * @param {boolean} args.mutating - Whether the caller wants to change the sequence
 * @returns {{sequence: object}|{refusal: {status: number, body: object}}|{legacy: true}}
 */
function _resolve({ launchId, projectId, mutating }) {
  if (!launchId) {
    if (!mutating) return { legacy: true };
    return {
      refusal: _refuse(409, 'LAUNCH_ID_REQUIRED',
        'This pane carries no TANGLECLAW_LAUNCH_ID, so it predates phased launch and has no sequence to advance. '
        + 'Your context arrived in the pushed prime; carry on without `tc start next`.')
    };
  }
  if (!LAUNCH_ID_PATTERN.test(launchId)) {
    return { refusal: _refuse(400, 'BAD_LAUNCH_ID', 'The launch id is not one TangleClaw minted.') };
  }
  const sequence = store.launchSequences.getByLaunchId(launchId);
  if (!sequence) {
    return {
      refusal: _refuse(409, 'LAUNCH_NOT_BOUND',
        'This launch is not recorded yet. Retry shortly; if it never appears, the launch failed to record its session.',
        { retryAfterMs: NOT_BOUND_RETRY_MS })
    };
  }
  if (!Number.isInteger(projectId) || projectId !== sequence.projectId) {
    return {
      refusal: _refuse(409, 'SEQUENCE_SESSION_MISMATCH', _bindingRefusal('project-mismatch', 'Nothing was served.'))
    };
  }
  const session = store.sessions.get(sequence.sessionId);
  if (!session || session.status !== store.SESSION_STATUS.ACTIVE) {
    return {
      refusal: _refuse(409, 'SESSION_ENDED',
        _bindingRefusal('session-not-active', `It is ${session ? session.status : 'gone'}, and its sequence can no longer change.`))
    };
  }
  return { sequence };
}

/**
 * Why this sequence sits unread at its very first step, when that is a known
 * sandbox-vs-loopback limitation rather than a stalled launch (#1836): the
 * session's own launch mode, on its own engine profile, declaring it cannot
 * reach the TangleClaw API from inside a turn. `data/engines/codex.json`
 * holds the declaration; this only reads it back, for the one engine (Codex)
 * that has one today — any other engine's profile simply has nothing to read.
 * What Codex said about this very session, kept on its channel, comes before
 * the declaration (#4344).
 *
 * Gated on `unreadyAt`, not bare `cursor === 0` (PRR-B C1): a sequence only a
 * moment old sits at cursor 0 too, and is not evidence of anything — firing
 * there would misdiagnose a launch that is about to read its first step
 * normally. `lib/launch-unready.js`'s own monitor already decides "this has
 * sat too long with no attestation" on its own time window; reusing its
 * verdict here means this diagnostic only ever adds to a conclusion the
 * system already independently reached, never substitutes its own guess at
 * how long is too long.
 * @param {object} sequence - The sequence
 * @returns {{code: string, reason: string, remedy: string}|null}
 */
function _loopbackSandboxNote(sequence) {
  if (sequence.cursor !== 0 || !sequence.unreadyAt) return null;
  const session = store.sessions.get(sequence.sessionId);
  if (!session || typeof session.launchMode !== 'string') return null;
  const profile = engines.resolveProfile(sequence.engineId);
  const channel = store.startupControlChannels.getLatestBySession(session.id);
  const started = channel && channel.sequenceId === sequence.id ? channel.adapterState : null;
  return startupControlCodex.loopbackSandboxNote(profile, session.launchMode, started);
}

/**
 * The status block every answer carries.
 * @param {object} sequence - The sequence
 * @returns {{cursor: number, ready: boolean, recovery: string, unready: boolean}}
 */
function _statusBlock(sequence) {
  const sandboxNote = _loopbackSandboxNote(sequence);
  return {
    cursor: sequence.cursor,
    ready: Boolean(sequence.readyAt),
    recovery: sequence.recovery || 'none',
    // Beside `recovery` rather than derived from it by the reader: `required`
    // means two different things to a pane depending on the mode — withheld in
    // `operator`, served behind a warning in `advisory` — and a client that had
    // to look the mode up elsewhere would guess for the window in between.
    // A sequence with no recorded mode ran operator-cleared: it predates the
    // setting. This fallback is about old rows, not about the current default.
    recoveryMode: sequence.recoveryMode || 'operator',
    recoveryRevision: sequence.recoveryRevision === undefined ? null : sequence.recoveryRevision,
    // The gate's own answer (#1937), so `tc start status` and the unready
    // nudge describe the gate rather than each re-deciding it from the fields
    // above and drifting from it when the gate changes.
    taskWithheld: taskStepWithheld(sequence),
    // Why this launch is operator-held and what can be done about it right
    // now, in the one sentence every surface prints. Present only while the
    // launch is held, and computed when asked: what can be done depends on the
    // login gate as it stands, not as it stood at launch.
    ...(_operatorHeld(sequence) ? { recoveryHint: operatorHeldHintFor(sequence).text } : {}),
    // Present only once the unready monitor has already flagged this
    // sequence as stalled, on an engine/mode pair that declares it cannot
    // reach the API at all from inside a turn — so a caller querying from
    // OUTSIDE that blocked context (the dashboard, the operator's own
    // terminal, a peer session) sees the sandbox cause named, not a silent
    // stall. Never on a sequence that is merely new (#1836, PRR-B C1).
    ...(sandboxNote ? { sandboxNote } : {}),
    unready: Boolean(sequence.unreadyAt)
  };
}

/**
 * Whether this launch's recovery is waiting on an operator: required, and
 * frozen in any mode but advisory.
 * @param {object} sequence - The sequence
 * @returns {boolean}
 */
function _operatorHeld(sequence) {
  return sequence.recovery === 'required' && sequence.recoveryMode !== 'advisory';
}

/**
 * Why a project's launch is in operator-cleared recovery, by the project's
 * mode and source as they stand now.
 *
 * `not-armed` is worded for every state it covers. It must not say the install
 * has no login: that is true of one of the five states behind the word.
 * @param {{projectRecoveryMode: (string|null), projectRecoverySource: (string|null)}|null} projectNow
 * @returns {string}
 */
function _operatorHeldReason(projectNow) {
  const mode = projectNow ? projectNow.projectRecoveryMode : null;
  const source = projectNow ? projectNow.projectRecoverySource : null;
  if (mode === 'advisory') {
    return 'This launch froze operator-cleared recovery even though the project now uses advisory recovery; '
      + 'this launch keeps its frozen gate until an operator clears it.';
  }
  if (mode === 'operator' && source === 'pinned') {
    return 'This project is pinned to operator-cleared recovery by the operator.';
  }
  if (mode === 'operator' && source === 'not-armed') {
    return 'Recovery is operator-cleared by default here, because a session reconciles its own recovery only '
      + 'while TangleClaw\'s login is in force.';
  }
  if (mode === 'operator' && source === 'invalid') {
    return 'This project\'s recovery setting is unrecognised, so recovery stays operator-cleared until the '
      + 'operator corrects it.';
  }
  return 'This launch is in operator-cleared recovery.';
}

/**
 * Where the mode itself is chosen, said to a held launch after the way to
 * clear it. Only where that way is the Launch readiness panel: the sentence
 * points at the panel, and a state whose action must not send anyone there
 * does not carry it.
 * @type {string}
 */
const HELD_SETTING_POINTER = 'That panel also sets the recovery mode this project\'s future launches use.';

/**
 * What can be done about an operator-held launch in a given login gate state.
 *
 * Each row states what `POST /api/sessions/:project/launch/recovery-clear`
 * does in that state (`server.js#_requireOperatorWrite`), and `clear` is the
 * same answer as a word, so a test can hold each sentence against the route:
 *
 * The two rows whose action is the panel also say that the panel is where the
 * mode for future launches is chosen ({@link HELD_SETTING_POINTER}).
 *
 * - `signed-in-operator` (`armed`): cleared by a signed-in operator.
 * - `unverified` (`open`): cleared by any request with the dashboard's shape.
 *   A local process can produce that shape, so the sentence names no operator
 *   and claims no proof of who cleared.
 * - `unavailable` (`fallback`, and every other named state): the route
 *   refuses, so the sentence must not point at the panel as a way through.
 * - `unknown` (no gate state): this process could not ask.
 * @param {string|null} gateState - From `recoveryDefault.gateAnswer`
 * @returns {{clear: 'signed-in-operator'|'unverified'|'unavailable'|'unknown', action: string}}
 */
function _operatorHeldAction(gateState) {
  const states = authGate.GATE_STATES;
  if (gateState === states.ARMED) {
    return {
      clear: 'signed-in-operator',
      action: `Ask the operator to sign in and clear it from this project's Launch readiness panel. ${HELD_SETTING_POINTER}`
    };
  }
  if (gateState === states.OPEN) {
    return {
      clear: 'unverified',
      action: 'This install has no login, so ask whoever runs it to clear it from this project\'s Launch '
        + 'readiness panel; that clear is recorded as unverified, because without a login nothing shows who '
        + `or what made it. ${HELD_SETTING_POINTER}`
    };
  }
  if (gateState === states.FALLBACK) {
    return {
      clear: 'unavailable',
      action: 'It cannot be cleared right now: TangleClaw\'s login is stood down behind Caddy\'s. Tell the '
        + 'operator; the clear works again once they restore the login and end the fallback.'
    };
  }
  if (typeof gateState === 'string' && gateState) {
    return {
      clear: 'unavailable',
      action: `It cannot be cleared while TangleClaw's login gate is "${gateState}". Tell the operator; the `
        + 'clear works once the gate is resolved.'
    };
  }
  return { clear: 'unknown', action: 'Tell the operator; nothing you can run opens it.' };
}

/**
 * The sentence an operator-held launch is told: why it is held, then what can
 * be done about it. One line, because the unready nudge types it into a pane
 * and a second line would submit half a sentence.
 *
 * The two halves come from different facts on purpose. Why is the project's
 * mode and source; what can be done is the login gate's state, because that is
 * what the clear route reads. A pinned project on an install whose login is
 * stood down gets the pinned reason and the stood-down action.
 * @param {{projectRecoveryMode: (string|null), projectRecoverySource: (string|null)}|null} projectNow -
 *   From `projectRecoveryNow`, or null when it could not be read
 * @param {string|null} gateState - The login gate's state now, or null when not known
 * @returns {{text: string, clear: string}}
 */
function operatorHeldHint(projectNow, gateState) {
  const { clear, action } = _operatorHeldAction(gateState);
  return { text: `${_operatorHeldReason(projectNow)} ${action}`, clear };
}

/**
 * {@link operatorHeldHint} for a sequence, read fresh. A describer must not be
 * the reason an answer fails, so a project that cannot be read gets the
 * sentence without a reason.
 * @param {object} sequence - The sequence
 * @returns {{text: string, clear: string}}
 */
function operatorHeldHintFor(sequence) {
  let projectNow = null;
  try {
    projectNow = projectRecoveryNow(sequence.projectId);
  // prawduct:allow prawduct/broad-except -- describing a held launch must survive an unreadable recovery-state row
  } catch (err) {
    log.warn('The project\'s recovery mode could not be read for a held launch\'s hint', {
      sequence: sequence.id, error: err.message
    });
    return operatorHeldHint(null, recoveryDefault.gateAnswer().gateState);
  }
  return operatorHeldHint(projectNow, projectNow.projectRecoveryGateState);
}

/**
 * The index of the task step, which is the one the recovery gate guards.
 *
 * Derived from the step roster rather than written as 3: the roster is what
 * decides how many steps there are, and a number copied from it here would
 * survive a change to it and guard the wrong step in silence.
 * @type {number}
 */
const TASK_STEP_INDEX = store.LAUNCH_STEP_IDS.indexOf('task');

/**
 * Whether serving this sequence's cursor step is blocked by an uncleared
 * recovery, and what the caller should do about it.
 *
 * Reads `recovery` and the frozen mode, and NOTHING else. `unready_at` is
 * deliberately not an input (§2.3): the unready window is an observation, so a
 * launch that sat too long must not become a launch that may skip its gate.
 * @param {object} sequence - The sequence
 * @returns {{gate: 'open'}|{gate: 'withheld'}|{gate: 'warn'}}
 */
function _recoveryGate(sequence) {
  if (sequence.recovery !== 'required') return { gate: 'open' };
  if (sequence.cursor !== TASK_STEP_INDEX) return { gate: 'open' };
  return { gate: sequence.recoveryMode === 'advisory' ? 'warn' : 'withheld' };
}

/**
 * Whether the recovery gate is withholding this sequence's task step right now.
 *
 * The answer the status block carries, and through it `tc start status` and
 * the unready nudge, so those three do not re-derive the gate from recovery,
 * mode and cursor. Other sites still decide the operator-held condition for
 * themselves: `ready()`'s `RECOVERY_UNCLEARED` refusal,
 * `_reconciliationRequired`, `lib/bridge-gateway.js#_awaitLaunch` and the
 * recovery line of `lib/tc-verbs.js#renderStartStatus`.
 * @param {object} sequence - The sequence
 * @returns {boolean}
 */
function taskStepWithheld(sequence) {
  return _recoveryGate(sequence).gate === 'withheld';
}

/**
 * Whether this launch is the one that claimed its project's once-only notice
 * that its launches now use the advisory default.
 *
 * Read from the marker the claim wrote, which names the launch: the claim is
 * one statement inside the launch's insert, so exactly one launch of a project
 * can ever match, and re-serving that launch's task step matches again. A
 * notice must not be the reason a page fails to serve, so an unreadable marker
 * means no notice.
 * @param {object} sequence - The sequence
 * @returns {boolean}
 */
function _claimedInheritedNotice(sequence) {
  if (!sequence.launchId || sequence.projectId === null || sequence.projectId === undefined) return false;
  try {
    const row = store.projectRecoveryState.get(sequence.projectId);
    return Boolean(row && row.inheritedNoticeLaunchId === sequence.launchId);
  // prawduct:allow prawduct/broad-except -- serving a step must survive an unreadable recovery-state row
  } catch (err) {
    log.warn('The recovery-mode notice marker could not be read; the task step is served without the notice', {
      sequence: sequence.id, error: err.message
    });
    return false;
  }
}

/**
 * Serve a page of the cursor step and record it served.
 * @param {object} sequence - The sequence
 * @param {object[]} steps - Its steps at the current revision
 * @param {number|undefined} requestedPage - An explicit page, or undefined for the next unserved one
 * @returns {{status: number, body: object}}
 */
function _serve(sequence, steps, requestedPage) {
  const common = {
    schema: LAUNCH_SCHEMA,
    sessionId: sequence.sessionId,
    sequenceId: sequence.id,
    revision: sequence.revision
  };
  if (sequence.cursor >= steps.length) {
    // An attested sequence is told so rather than asked again: a second
    // `tc start ready` with a different artifact is a conflict, so inviting one
    // would be inviting a refusal.
    const content = sequence.readyAt
      ? _alreadyAttestedContent(sequence.readyAt)
      : _allAckedContent();
    return {
      status: 200,
      body: {
        ...common,
        step: null,
        page: null,
        content,
        ack: null,
        status: _statusBlock(sequence),
        next: sequence.readyAt ? 'done' : 'ready'
      }
    };
  }
  const gate = _recoveryGate(sequence);
  if (gate.gate === 'withheld') {
    // Withheld, not refused: the request was well formed and the sequence is
    // healthy — what is missing is an operator's decision. Nothing is marked
    // served, so the ack rules never see a page that did not go out, and the
    // step is served whole once the recovery is cleared.
    const verdict = (sequence.preflight && sequence.preflight.verdict) || 'unknown';
    const fleet = sequence.preflight && sequence.preflight.fleetHealth;
    const fleetHeld = fleet && fleet.requiresReconciliation === true;
    return {
      status: 200,
      body: {
        ...common,
        step: null,
        page: null,
        withheld: true,
        content: fleetHeld
          ? `The task step is withheld: coordinator Fleet Health is \`${fleet.fleetHealth}\`. Review the per-lane evidence in the state step. An Operator must explicitly clear this launch recovery before the task step is served. ${operatorHeldHintFor(sequence).text} \`tc start ready\` will still require a written reconciliation.`
          : `The task step is withheld: the launch preflight returned \`${verdict}\`, so this project's `
            + 'handoff state needs recovering before a session builds on it, and this launch clears recovery in '
            + `OPERATOR mode. ${operatorHeldHintFor(sequence).text} \`tc start ready\` will refuse until it is `
            + 'cleared.',
        reason: (sequence.preflight && sequence.preflight.reason) || null,
        verdict,
        recoveryRevision: sequence.recoveryRevision,
        ack: null,
        status: _statusBlock(sequence),
        next: 'recovery-clear'
      }
    };
  }

  const step = steps[sequence.cursor];
  const pageCount = step.pageOffsets.length;
  let page;
  if (requestedPage !== undefined) {
    if (!Number.isInteger(requestedPage) || requestedPage < 0 || requestedPage >= pageCount) {
      return _refuse(400, 'PAGE_OUT_OF_RANGE',
        `Step ${step.id} has ${pageCount} page(s), numbered from 0; page ${requestedPage} does not exist.`,
        { step: step.id, pageCount });
    }
    page = requestedPage;
  } else {
    const served = new Set(step.pagesServed);
    page = step.pageOffsets.findIndex((_, i) => !served.has(i));
    // Every page already went out: repeat the last one, which carries the ack.
    if (page === -1) page = pageCount - 1;
  }
  store.launchSequences.markPageServed(sequence.id, sequence.revision, step.index, page);
  const [start, end] = step.pageOffsets[page];
  const last = page === pageCount - 1;
  return {
    status: 200,
    body: {
      ...common,
      step: { index: step.index, id: step.id, of: steps.length },
      page: { index: page, of: pageCount, continued: pageIsContinued(step.content, start) },
      content: step.content.slice(start, end),
      // The advisory warning rides in its own field, never prepended to
      // `content`: the content is the frozen snapshot the digest covers, and
      // text mixed into it would either change what the digest describes or
      // make the digest describe something other than what was served. The
      // renderer prints it above the page, and `pageOverhead` budgets for it.
      ...(gate.gate === 'warn'
        ? { recovery: { verdict: (sequence.preflight && sequence.preflight.verdict) || 'unknown', recoveryRevision: sequence.recoveryRevision } }
        : {}),
      // Its own field for the same reason, and on every page of the task step
      // for the reason the recovery notice is.
      ...(step.index === TASK_STEP_INDEX && _claimedInheritedNotice(sequence) ? { advisoryDefaultNotice: true } : {}),
      ack: last ? { digest: step.digest, command: ackCommand(step.id, sequence.revision, step.digest) } : null,
      status: _statusBlock(sequence),
      next: last ? 'step' : 'page'
    }
  };
}

/**
 * Apply an acknowledgement. The rules run in this order and the first match
 * decides: (e) wrong revision, (a) already acked with this digest, (b) wrong
 * digest, (d) not the cursor step, (f) pages unserved, (c) advance.
 * @param {object} sequence - The sequence
 * @param {object[]} steps - Its steps at the current revision
 * @param {object} ack - `{step, revision, digest}` from the request
 * @returns {{refusal: {status: number, body: object}}|{advanced: boolean}}
 */
function _applyAck(sequence, steps, ack) {
  if (!ack || typeof ack !== 'object' || typeof ack.digest !== 'string'
      || !Number.isInteger(ack.revision) || (typeof ack.step !== 'string' && !Number.isInteger(ack.step))) {
    return { refusal: _refuse(400, 'BAD_ACK', 'An ack needs {step, revision, digest}: run the command the step printed.') };
  }
  const where = { cursor: sequence.cursor };
  // (e) — first, so a replay from a superseded revision can never read as
  // an idempotent success against content it did not cover.
  if (ack.revision !== sequence.revision) {
    return {
      refusal: _refuse(409, 'SNAPSHOT_REVISED',
        `The sequence is now at revision ${sequence.revision}; that ack is for revision ${ack.revision}. Run \`tc start next\` to read the current step.`,
        { revision: sequence.revision, ...where })
    };
  }
  const target = steps.find((st) => st.id === ack.step || st.index === ack.step);
  if (!target) {
    return { refusal: _refuse(400, 'UNKNOWN_STEP', `There is no launch step "${ack.step}".`, where) };
  }
  // (a)
  if (target.ackedAt && ack.digest === target.digest) return { advanced: false };
  // (b) — the digest is never echoed back.
  if (ack.digest !== target.digest) {
    return {
      refusal: _refuse(409, 'ACK_DIGEST_MISMATCH',
        `That digest does not match step ${target.id}. Acknowledge with the exact command the step's last page printed.`,
        { step: target.id, ...where })
    };
  }
  // (d)
  if (target.index !== sequence.cursor) {
    return {
      refusal: _refuse(409, 'ACK_OUT_OF_ORDER',
        `Step ${target.id} is not the current step. Run \`tc start next\` and acknowledge steps in the order they are served.`,
        { step: target.id, ...where })
    };
  }
  // (f)
  const served = new Set(target.pagesServed);
  const missingPages = target.pageOffsets.map((_, i) => i).filter((i) => !served.has(i));
  if (missingPages.length > 0) {
    return {
      refusal: _refuse(409, 'PAGES_UNSERVED',
        `Step ${target.id} has page(s) you were not served: ${missingPages.join(', ')}. Fetch each with \`tc start next --page <n>\`, then acknowledge.`,
        { step: target.id, missingPages, ...where })
    };
  }
  // (c)
  const advanced = store.launchSequences.ackStep(sequence.id, sequence.revision, target.index);
  if (advanced) {
    store.activity.log({
      projectId: sequence.projectId,
      sessionId: sequence.sessionId,
      eventType: 'launch.step_acked',
      detail: { sequenceId: sequence.id, revision: sequence.revision, step: target.id }
    });
  }
  return { advanced };
}

/**
 * The engine profile and project a sequence was built against.
 *
 * `openclaw:<connId>` resolves to the base profile, the same reduction the
 * launch path makes — a revision that rendered against a different profile
 * than the launch did would produce content the engine's own limits never sized.
 * @param {object} sequence - The sequence
 * @returns {{project: object|null, engineProfile: object|null}}
 */
function _sequenceContext(sequence) {
  const project = store.projects.get(sequence.projectId) || null;
  const baseEngineId = sequence.engineId && sequence.engineId.startsWith('openclaw:')
    ? 'openclaw'
    : sequence.engineId;
  return { project, engineProfile: baseEngineId ? (store.engines.get(baseEngineId) || null) : null };
}

/**
 * Re-render a sequence's snapshot at a new revision when the rules it was built
 * from have changed, and answer whether anything moved.
 *
 * The rule set is read through the same bundle the renderer uses, so "the rules
 * changed" means the rules the next render would use differ from the ones this
 * snapshot's steps were rendered with — not that some other query disagrees.
 *
 * Step 1 carries its acknowledgement over ONLY when the global rules hash and
 * its re-rendered bytes are both unchanged (§2.2). That is the whole condition:
 * an ack is evidence about content, so carrying one onto different content
 * would make the evidence a lie about what was read.
 * @param {object} sequence - The sequence, as resolved
 * @param {object[]} steps - Its steps at the current revision
 * @returns {{sequence: object, steps: object[], revised: boolean, reason: string|null}}
 */
function _reviseIfRulesChanged(sequence, steps) {
  const unchanged = { sequence, steps, revised: false, reason: null };
  // An attested sequence is never revised, whichever entry point asks (§2.2:
  // "after READY a rule change does not invalidate readiness"). The guard lives
  // here rather than in one caller because both `next` and `ready` reach this
  // one function, and a launch revised after attesting would carry `ready: true`
  // beside a cursor back at step 1 — a state the protocol cannot otherwise
  // produce, with the stored attestation bound to step rows that no longer exist
  // at the current revision. Delivering a later rule change is the rules
  // channel's job; the sequence records initialization, not compliance.
  if (sequence.readyAt) return unchanged;
  const manifest = sequence.sourceManifest;
  if (!manifest || !Array.isArray(manifest.rules)) return unchanged;
  const { project, engineProfile } = _sequenceContext(sequence);
  if (!project || !engineProfile) return unchanged;

  let bundle;
  try {
    bundle = _internal.buildStartupRules(project.id);
  // prawduct:allow prawduct/broad-except -- a rules read that fails must not refuse a step the
  // snapshot can still serve; the stored snapshot stands and the next request checks again
  } catch (err) {
    log.warn('Live rules unreadable — serving the stored snapshot unrevised', {
      sequence: sequence.id, error: err.message
    });
    return unchanged;
  }
  const live = ruleFingerprints(bundle.rules || []);
  if (JSON.stringify(live) === JSON.stringify(manifest.rules)) return unchanged;

  const renderContext = manifest.renderContext || null;
  let rendered;
  try {
    rendered = _internal.renderLaunchSteps(project, engineProfile, {
      ...(renderContext || {}),
      startupRules: bundle,
      preflight: sequence.preflight,
      // Re-served with the same drift it was first rendered with. Leaving it
      // out would re-render step 3 without the drift section while the READY
      // gate still demanded a reconciliation for it — a requirement whose
      // stated reason had vanished from the text the agent is handed.
      ruleDrift: manifest.ruleDrift ?? null
    });
  // prawduct:allow prawduct/broad-except -- a render failure leaves the previous revision in
  // place, which is content the agent can still read; losing the sequence would be worse
  } catch (err) {
    log.warn('Launch steps could not be re-rendered for a rule change — the snapshot stands', {
      sequence: sequence.id, error: err.message
    });
    return unchanged;
  }

  const revision = sequence.revision + 1;
  const previous = new Map(steps.map((st) => [st.id, st]));
  // The drift is carried, never recomputed. It answers "what changed since the
  // PREVIOUS session's handoff", and a revision is this launch's own rules
  // moving — which says nothing about that comparison. Rebuilding the manifest
  // without carrying it would silently drop the reconciliation trigger the
  // agent was already shown in step 3.
  const nextManifest = {
    ...buildSourceManifest(project, engineProfile, bundle.rules || [], manifest.toolOutput, renderContext),
    ruleDrift: manifest.ruleDrift ?? null,
    // Refreshed here, NOT carried: a revision IS this launch re-reading the
    // governing text, so the manifest it has now attested against is the live
    // one, not whatever was true at launch kickoff (or an earlier revision).
    // Carrying the old value made `_liveGoverningDrift`'s post-READY diff
    // (#2191) compare live rules against a stale baseline, so a pre-READY
    // rule change — already re-rendered and reconciled through THIS revision
    // — reported again as fresh drift once the launch reached READY.
    attestedManifest: manifestFingerprints(project)
  };
  const identityId = store.LAUNCH_STEP_IDS[0];
  const newSteps = store.LAUNCH_STEP_IDS.map((id, index) => {
    const content = rendered[id];
    const old = previous.get(id);
    const carries = id === identityId
      && old
      && nextManifest.globalRulesHash === manifest.globalRulesHash
      && old.content === content;
    if (carries) {
      return {
        index,
        id,
        content: old.content,
        digest: old.digest,
        pageOffsets: old.pageOffsets,
        carriedFromRevision: sequence.revision,
        pagesServed: old.pagesServed,
        servedAt: old.servedAt,
        ackedAt: old.ackedAt
      };
    }
    return {
      index,
      id,
      content,
      digest: stepDigest(content),
      pageOffsets: paginate(content, sequence.pageBudget),
      carriedFromRevision: null,
      pagesServed: [],
      servedAt: null,
      ackedAt: null
    };
  });
  // The first step this revision has no acknowledgement for. A carried step 1
  // keeps its own, so the cursor lands on step 2 rather than re-asking for
  // content the agent has already read and acknowledged unchanged.
  const cursor = newSteps.findIndex((st) => !st.ackedAt);
  const revisedSequence = store.launchSequences.revise(sequence.id, {
    revision,
    cursor: cursor === -1 ? newSteps.length : cursor,
    sourceManifest: nextManifest,
    steps: newSteps
  });
  store.activity.log({
    projectId: sequence.projectId,
    sessionId: sequence.sessionId,
    eventType: 'launch.snapshot_revised',
    detail: { sequenceId: sequence.id, revision, reason: REVISION_REASONS.RULES_CHANGED, carriedStep1: Boolean(newSteps[0].carriedFromRevision) }
  });
  log.info('Launch snapshot revised because the project rules changed', {
    sequence: sequence.id, revision, cursor: revisedSequence.cursor
  });
  return {
    sequence: revisedSequence,
    steps: store.launchSequences.listSteps(sequence.id, revision),
    revised: true,
    reason: REVISION_REASONS.RULES_CHANGED
  };
}

/**
 * The canonical form of a READY artifact, and its digest.
 *
 * Canonical means the fields the server accepted, in a fixed order, with
 * nothing else: a duplicate must be recognised as the same attestation however
 * the caller spelled its JSON, and a field the server ignored must not be able
 * to turn a duplicate into a conflict.
 * @param {object} artifact - The validated artifact
 * @param {object} sequence - The sequence it was accepted against
 * @returns {{canonical: object, digest: string}}
 */
function _canonicalReady(artifact, sequence) {
  const canonical = {
    schema: READY_SCHEMA,
    sequenceId: sequence.id,
    revision: sequence.revision,
    preflightVerdict: artifact.preflightVerdict,
    reconciliation: artifact.reconciliation ? String(artifact.reconciliation).trim() : null,
    proposedFirstAction: String(artifact.proposedFirstAction).trim()
  };
  return {
    canonical,
    digest: crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
  };
}

/**
 * Does this sequence's state require the agent to reconcile in writing before
 * it may attest?
 *
 * FOUR triggers, and the order below is the answer: the FIRST match supplies
 * the wording, because an agent handed a list cannot tell which gate it is
 * actually standing at.
 *
 * 1. An uncleared recovery in `advisory` mode — the only mode where a
 *    reconciliation can substitute for an operator's clear. In `operator` mode
 *    an uncleared recovery is not a reconciliation requirement at all: it is a
 *    refusal (`RECOVERY_UNCLEARED`), and reporting it here would tell an agent
 *    to write its way past a gate only a person can open.
 * 2. A snapshot revised under the agent, so part of what it acknowledged has
 *    been replaced.
 * 3. A preflight verdict that declares it. The verdict declares it as a field
 *    rather than being matched against a list of verdict names here, so the
 *    preflight owns which of its verdicts demand reconciliation.
 * 4. Governing rules that drifted since the previous session's handoff.
 *
 * Drift is last deliberately: each trigger above names a stronger condition,
 * and drift is the one an agent can most readily act on from step 3's own text.
 * @param {object} sequence - The sequence
 * @returns {string|null} Why one is required, or null
 */
function _reconciliationRequired(sequence) {
  if (sequence.recovery === 'required' && sequence.recoveryMode === 'advisory') {
    const verdict = (sequence.preflight && sequence.preflight.verdict) || 'unknown';
    return `this launch's preflight returned \`${verdict}\`, so its handoff state needs recovering, and this `
      + 'project clears recovery by reconciliation';
  }
  // ANY revision demands one — the plan's acceptance condition, unnarrowed.
  // What the earlier-revision read decides is the WORDING, not the requirement:
  // telling an agent that "part of what you acknowledged has been replaced"
  // when it had been served nothing states a proxy as a fact, which is the only
  // thing wrong with the strict rule.
  if (sequence.revision > 1) {
    return store.launchSequences.anyStepReadBefore(sequence.id, sequence.revision)
      ? `this launch's snapshot was revised to revision ${sequence.revision} after you had already been served part of it, so some of what you read has been replaced`
      : `this launch's snapshot was revised to revision ${sequence.revision} before you were served any of it, so the steps you read are not the ones this launch first rendered`;
  }
  const preflight = sequence.preflight;
  if (preflight && preflight.requiresReconciliation === true) {
    return `the launch preflight verdict \`${preflight.verdict}\` requires it: ${preflight.reason || 'no reason was recorded'}`;
  }
  // Rule drift (car 21.10). Last of the four, because each trigger above names a
  // stronger condition — an uncleared recovery, replaced content, a verdict that
  // demanded one — and the FIRST match supplies the wording. Drift added to one
  // of those would bury the reason that matters behind a list.
  //
  // Read from the frozen snapshot, never recomputed: the requirement has to be
  // the one step 3 stated. Only a source both manifests recorded can reach
  // `hasDrift`, so an unrecorded source never gates an attestation.
  const drift = sequence.sourceManifest && sequence.sourceManifest.ruleDrift;
  if (drift && drift.hasDrift) {
    return `the governing rules changed since the previous session's handoff — ${ruleDriftOf.driftSummary(drift)}`;
  }
  return null;
}

/**
 * A stable fingerprint of a rule-drift result, so a reconciliation recorded
 * against it can be matched again later without storing the drift itself.
 * `added`/`removed`/`changed` are already sorted by `diffRuleManifests`, so
 * the same drift always serializes the same way.
 * @param {object} drift - From `ruleDriftOf.diffRuleManifests`
 * @returns {string} 64-char sha256 hex digest
 */
function _driftDigest(drift) {
  const canonical = JSON.stringify({ added: drift.added, removed: drift.removed, changed: drift.changed });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Live governing-rule/shared-doc drift against what THIS launch attested to
 * (#2191, Architect ruling A477-COSIGN-20261027T2307Z) — recomputed now,
 * against `sourceManifest.attestedManifest`, never read off the frozen
 * `sourceManifest.ruleDrift`. That field answers a DIFFERENT, earlier
 * question (what changed between the previous session's handoff and this
 * launch's render) and stops updating once rendered; reading it here would
 * report whatever drift happened to exist before READY forever, and report
 * nothing for every rule or shared document that changed AFTER READY, which
 * is exactly the condition this function exists to catch.
 *
 * Unlike `_postReadyReconciliation` below, this does NOT check whether the
 * drift was already reconciled — a retried `tc start ready --reconciliation`
 * for drift that is already on record still needs the digest to route its
 * append through `launchReconciliations.append`'s own idempotency.
 * @param {object} sequence - An attested sequence (`readyAt` set)
 * @returns {{digest: string, reason: string, drift: object}|null} The live
 *   drift, or null when there is none to report — either nothing changed, or
 *   this sequence predates #2191 and carries no `attestedManifest` to diff
 *   against
 */
function _liveGoverningDrift(sequence) {
  const attested = sequence.sourceManifest && sequence.sourceManifest.attestedManifest;
  if (!attested) return null;
  const { project } = _sequenceContext(sequence);
  if (!project) return null;
  let live;
  try {
    live = manifestFingerprints(project);
  // prawduct:allow prawduct/broad-except -- a live drift check is advisory; it must not fail a status read or a READY append
  } catch (err) {
    log.warn('Live governing rules unreadable while checking post-READY drift', {
      sequence: sequence.id, error: err.message
    });
    return null;
  }
  const drift = ruleDriftOf.diffRuleManifests(attested, live);
  if (!drift.hasDrift) return null;
  return {
    digest: _driftDigest(drift),
    reason: `the governing rules changed since this launch attested READY — ${ruleDriftOf.driftSummary(drift)}`,
    drift
  };
}

/**
 * Whether an ALREADY-ATTESTED launch still OWES a reconciliation for live
 * governing-rule/shared-doc drift (#2191, same ruling). Of
 * `_reconciliationRequired`'s four triggers, only drift can still be true
 * post-READY: a revision never advances past READY, and an uncleared advisory
 * recovery is cleared in the same transaction as the attestation that reaches
 * here.
 * @param {object} sequence - An attested sequence (`readyAt` set)
 * @returns {{digest: string, reason: string}|null} What is owed, or null when
 *   nothing is, either because there is no live drift or because a matching
 *   reconciliation is already on record
 */
function _postReadyReconciliation(sequence) {
  const live = _liveGoverningDrift(sequence);
  if (!live) return null;
  if (store.launchReconciliations.isReconciled(sequence.id, sequence.revision, live.digest)) return null;
  return { digest: live.digest, reason: live.reason };
}

/**
 * Who a readiness receipt names as recipient: the project-manager role bound
 * to this project's OPEN control assignment, read from durable
 * `control_assignments`/`coordinator_roles` data only — never a nickname or a
 * workspace prefix (#1877, same ruling). Best-effort: a resolution failure
 * leaves the receipt itself recorded with no recipient, which is the durable
 * fact that matters more than who it is addressed to.
 * @param {number} projectId - The launch's project
 * @returns {{assignmentId: (string|null), recipientProjectId: (number|null)}}
 */
function _resolveReceiptRecipient(projectId) {
  let assignmentId = null;
  let recipientProjectId = null;
  try {
    const assignment = store.control.getOpenForProject(projectId);
    if (assignment) {
      assignmentId = assignment.assignment_id;
      const authority = JSON.parse(assignment.authority_json);
      const principals = [
        ...(Array.isArray(authority.lifecycle) ? authority.lifecycle : []),
        ...((authority.escalation && Array.isArray(authority.escalation.critical)) ? authority.escalation.critical : []),
        ...((authority.escalation && Array.isArray(authority.escalation.blocking)) ? authority.escalation.blocking : [])
      ];
      for (const principal of principals) {
        const match = typeof principal === 'string' && principal.startsWith('project:')
          ? Number(principal.slice('project:'.length)) : NaN;
        if (!Number.isSafeInteger(match)) continue;
        const role = store.coordinatorRoles.getActiveForProject(match);
        if (role && role.role === 'project-manager') { recipientProjectId = match; break; }
      }
    }
  // prawduct:allow prawduct/broad-except -- recipient resolution is best-effort; an unresolved
  // recipient still leaves the receipt itself recorded, which is the durable fact that matters
  } catch (err) {
    log.warn('Readiness receipt recipient could not be resolved', { projectId, error: err.message });
  }
  return { assignmentId, recipientProjectId };
}

/**
 * Emit the durable readiness receipt for a freshly accepted READY (#1877,
 * same ruling). Idempotent on (sequenceId, revision, assignmentId): a receipt
 * already on record for this exact key is returned rather than duplicated,
 * which is what makes a repeated READY (the race at the call site below, or a
 * genuine retry) answer with the SAME receipt. Call inside the markReady
 * transaction — the receipt and the attestation land together.
 * @param {object} sequence - The accepted sequence
 * @param {string} digest - The accepted artifact's digest
 * @returns {{created: boolean, row: object}}
 */
function _emitReadinessReceipt(sequence, digest) {
  const { assignmentId, recipientProjectId } = _resolveReceiptRecipient(sequence.projectId);
  const receiptId = crypto.createHash('sha256')
    .update(`launch-readiness-receipt:${sequence.id}:${sequence.revision}:${assignmentId || ''}`)
    .digest('hex');
  return store.launchReadinessReceipts.emit({
    receiptId,
    sequenceId: sequence.id,
    launchId: sequence.launchId,
    sessionId: sequence.sessionId,
    projectId: sequence.projectId,
    assignmentId,
    revision: sequence.revision,
    readyDigest: digest,
    recipientProjectId,
    recipientWorkspaceId: null,
    projectionState: recipientProjectId ? 'pending' : 'skipped'
  });
}

/**
 * Best-effort Medusa projection of a freshly emitted readiness receipt.
 *
 * Deliberately NOT part of the `markReady` transaction, and deliberately
 * never thrown past: a delivery failure, or the recipient simply having no
 * live reachable session right now, must never undo the READY it reports on.
 * This runs after that transaction has already committed and only ever
 * updates the receipt row.
 *
 * The actual Medusa send is intentionally not attempted by this car: wiring a
 * system-authored send correctly (message body, Hub dispatch) belongs to
 * `lib/medusa-exchanges.js`, outside this car's authorized scope, and the
 * issue states the projection is secondary to the receipt itself. What this
 * DOES do, honestly, is resolve and record whether the recipient has a live
 * workspace right now, so the follow-up that wires the send has durable data
 * to work from rather than nothing.
 * @param {object} row - A receipt with `projectionState === 'pending'`
 * @returns {void}
 */
function _projectReadinessReceipt(row) {
  if (row.projectionState !== 'pending' || !row.recipientProjectId) return;
  let target = null;
  try {
    target = require('./bridge-gateway').liveTarget(row.recipientProjectId);
  // prawduct:allow prawduct/broad-except -- a projection attempt must never throw past this best-effort step
  } catch (err) {
    log.warn('Readiness receipt projection could not resolve a live target', { receiptId: row.receiptId, error: err.message });
  }
  store.launchReadinessReceipts.updateProjection(row.receiptId, {
    state: 'skipped',
    workspaceId: target ? target.workspaceId : null,
    error: target
      ? 'the Medusa send for this receipt is deferred past this car (#1877 follow-up); the receipt itself is durable and idempotent'
      : 'the recipient project has no live, reachable session right now'
  });
}

/**
 * The latest readiness receipt for an attested sequence, read by `tc start
 * status` and by `projectReadinessSummary` below — the two surfaces that show
 * a reader the PM has something durable to read.
 * @param {object} sequence - An attested sequence
 * @returns {object|null}
 */
function _latestReceiptSummary(sequence) {
  const rows = store.launchReadinessReceipts.listForSequence(sequence.id);
  if (!rows.length) return null;
  const row = rows[rows.length - 1];
  return {
    receiptId: row.receiptId,
    revision: row.revision,
    createdAt: row.createdAt,
    assignmentId: row.assignmentId,
    recipientProjectId: row.recipientProjectId,
    projectionState: row.projectionState
  };
}

/**
 * The durable readiness receipt and any post-READY reconciliations for a
 * project's most recent attested launch, read by PROJECT NAME rather than a
 * pane's own launch binding (#1877 follow-up, #2191).
 *
 * `status` above answers only the calling pane's own launch, through
 * `_resolve`, which refuses `SESSION_ENDED` once that pane's session has
 * ended. The receipt #1877 built is specifically for the PM named as
 * recipient to read — a DIFFERENT project's session, polling after the
 * lane's own session may already be gone — so it needs a surface that asks
 * nothing of a pane's own binding or its session's liveness. This reads the
 * stored row directly.
 *
 * Reconciliation TEXT is deliberately left off: `reconciliationReadback`'s own
 * header states that an agent's unverified prose is served to the operator
 * and nobody else. Only the digest/revision/timestamp a reconciliation was
 * recorded under are given here — enough for the PM to see that live drift
 * was reconciled, without crossing that line.
 * @param {string} projectName - The project to read
 * @returns {object|null} null when the project does not exist or has never
 *   attested a launch — never null merely because the most RECENT launch has
 *   not yet reached READY; `mostRecentAttested` looks past an unready launch
 *   to the attested one under it, which is what an already-READY project with
 *   a fresh unready session on top of it still is
 */
function projectReadinessSummary(projectName) {
  const project = store.projects.getByName(projectName);
  if (!project) return null;
  const sequence = store.launchSequences.mostRecentAttested(project.id);
  if (!sequence) return null;
  return {
    sequenceId: sequence.id,
    sessionId: sequence.sessionId,
    revision: sequence.revision,
    readyAt: sequence.readyAt,
    readinessReceipt: _latestReceiptSummary(sequence),
    reconciliations: store.launchReconciliations.listForSequence(sequence.id).map((row) => ({
      revision: row.revision,
      driftDigest: row.driftDigest,
      recordedAt: row.createdAt
    }))
  };
}

/**
 * Is this even a `tc.ready/1` artifact? The checks that need no sequence.
 *
 * Separated from the rest because they answer before the record does: whether
 * an artifact is well formed does not depend on whether this launch has already
 * attested, and routing a malformed one through the duplicate check would call
 * it a conflict with the stored artifact.
 * @param {object} artifact - The artifact as sent
 * @returns {{status: number, body: object}|null} A refusal, or null when the shape is fine
 */
function _readyShapeRefusal(artifact) {
  if (!artifact || typeof artifact !== 'object') {
    return _refuse(400, 'BAD_READY', `A READY attestation is a ${READY_SCHEMA} object; none was sent.`);
  }
  if (artifact.schema !== READY_SCHEMA) {
    return _refuse(400, 'BAD_READY', `A READY attestation carries "schema": "${READY_SCHEMA}".`);
  }
  if (typeof artifact.proposedFirstAction !== 'string' || artifact.proposedFirstAction.trim().length === 0) {
    return _refuse(400, 'BAD_READY',
      'A READY attestation states the first action you PROPOSE to take. It is a proposal, not an '
      + 'authorization: the operator\'s confirmation rules are unchanged.');
  }
  return null;
}

/**
 * Validate a `tc.ready/1` artifact against the sequence, or say why not.
 * @param {object} sequence - The sequence
 * @param {object[]} steps - Its steps at the current revision
 * @param {object} artifact - The artifact as sent
 * @returns {{refusal: {status: number, body: object}}|{ok: true}}
 */
function _validateReady(sequence, steps, artifact) {
  const shape = _readyShapeRefusal(artifact);
  if (shape) return { refusal: shape };
  if (Number.isInteger(artifact.revision) && artifact.revision !== sequence.revision) {
    return {
      refusal: _refuse(409, 'SNAPSHOT_REVISED',
        `The sequence is now at revision ${sequence.revision}; that attestation is for revision ${artifact.revision}. Run \`tc start next\` to read the current step.`,
        { revision: sequence.revision, cursor: sequence.cursor })
    };
  }
  const storedVerdict = (sequence.preflight && sequence.preflight.verdict) || null;
  if (artifact.preflightVerdict !== storedVerdict) {
    // The server's verdict is never echoed back in the refusal: the point of
    // the field is that the agent read step 3, and handing it the answer here
    // would let a retry pass without ever having read it.
    return {
      refusal: _refuse(409, 'READY_VERDICT_MISMATCH',
        'The preflight verdict in your attestation is not the one this launch recorded. Read step 3 again (`tc start next --page 0`) and attest with the verdict it states.',
        { cursor: sequence.cursor })
    };
  }
  // BEFORE the unacked-steps check, not after. In `operator` mode the task step
  // is withheld, so the cursor CANNOT reach the end while recovery stands —
  // answering `STEPS_UNACKED` would send the agent back to acknowledge a step
  // nothing will ever serve it, and it would loop there. The recovery refusal
  // is the actionable truth, and it names the person who can act.
  //
  // It also precedes the reconciliation check below, because in `operator` mode
  // no text satisfies this: the clear is a person's, and an attestation that
  // reconciled its way through would record consent nobody gave.
  if (_operatorHeld(sequence)) {
    const fleet = sequence.preflight && sequence.preflight.fleetHealth;
    const fleetHeld = fleet && fleet.requiresReconciliation === true;
    return {
      refusal: _refuse(409, 'RECOVERY_UNCLEARED',
        fleetHeld
          ? `Coordinator Fleet Health is \`${fleet.fleetHealth}\`; review the frozen per-lane evidence in the state step. An Operator must explicitly clear this launch recovery. ${operatorHeldHintFor(sequence).text}`
          : `This launch's preflight returned \`${(sequence.preflight && sequence.preflight.verdict) || 'unknown'}\`, `
            + 'so its handoff state needs recovering, and this launch clears recovery in OPERATOR mode. '
            + `${operatorHeldHintFor(sequence).text} A reconciliation cannot stand in for that clear.`,
        { recovery: sequence.recovery, recoveryMode: sequence.recoveryMode, recoveryRevision: sequence.recoveryRevision })
    };
  }
  if (sequence.cursor < steps.length) {
    return {
      refusal: _refuse(409, 'STEPS_UNACKED',
        `${steps.length - sequence.cursor} launch step(s) are not acknowledged yet. Run \`tc start next\` until every step is acknowledged, then attest.`,
        { cursor: sequence.cursor, of: steps.length })
    };
  }
  const needsReconciliation = _reconciliationRequired(sequence);
  if (needsReconciliation) {
    const text = typeof artifact.reconciliation === 'string' ? artifact.reconciliation.trim() : '';
    if (text.length < MIN_RECONCILIATION_CHARS) {
      return {
        refusal: _refuse(409, 'RECONCILIATION_REQUIRED',
          `This attestation needs a reconciliation of at least ${MIN_RECONCILIATION_CHARS} characters, because ${needsReconciliation}. Say what changed and what you are carrying forward.`,
          { reason: needsReconciliation, minChars: MIN_RECONCILIATION_CHARS })
      };
    }
  }
  return { ok: true };
}

/**
 * `POST /api/tc/start/ready`: record the agent's attestation that it read and
 * acknowledged its whole launch sequence.
 *
 * READY is **initialization, not task authorization**. It says the context
 * arrived and was read; it grants nothing, and the operator's resume and
 * confirmation rules are untouched by it. It is also an attestation by a local
 * process, so it carries no authentication meaning (§2.5).
 *
 * The recovery condition of §2.3 is evaluated here. An `operator`-mode launch
 * with an uncleared recovery is refused outright; an `advisory` one is accepted
 * only with a reconciliation, and the acceptance and the clearing land in ONE
 * transaction — a launch that is attested but still `required` would be a
 * session already running against a gate that never opened.
 * @param {object} args
 * @param {string|null} args.launchId - The pane's launch id
 * @param {number|null} args.projectId - The pane's project id
 * @param {object} args.artifact - The `tc.ready/1` artifact
 * @returns {{status: number, body: object}}
 */
/**
 * #1732 — fire the startup announcement once a FRESH (non-duplicate) READY
 * attestation has committed, if this session's Medusa presence is already
 * listening (the listener-start call site in `lib/sessions.js` covers the
 * other ordering). Never throws and never awaited by its caller's own
 * return value: a notification failure must not turn a successful READY
 * into an error.
 * @param {object} accepted - The sequence row `ready()` just accepted.
 * @returns {void}
 */
function _attemptStartupAnnounce(accepted) {
  try {
    const session = store.sessions.get(accepted.sessionId);
    const project = store.projects.get(accepted.projectId);
    if (!session || !project) return;
    const status = medusa.getStatus(accepted.sessionId);
    const isListening = status && status.state !== 'off';
    const workspaceId = medusaRegistry.getWorkspaceId(project.path, accepted.sessionId);
    if (!isListening || !workspaceId) return;
    const projConfig = projectConfig.load(project.path);
    const role = primerLaunchWiring.resolveSessionRole({ projectId: project.id });
    startupAnnounce.maybeAnnounceStartup(
      {
        sequenceId: accepted.id, sessionId: session.id, sessionName: project.name,
        role, workspaceId, isReady: true, isListening: true, projConfig
      },
      {
        resolveRecipients: () => startupAnnounce.resolveProjectRecipients(project.id, session.id),
        sendSystemMessage: ({ to, message }) => medusa.sendSystemMessage({ to, message })
      }
    ).catch(() => {});
  } catch (_err) {
    // Best-effort, same tier as the module's own contract -- never let a
    // notification failure touch the READY attestation that already landed.
  }
}

function ready({ launchId, projectId, artifact }) {
  // Captured from inside the transaction below so the Medusa projection
  // attempt (#1877) can run AFTER it commits — that attempt must never be
  // able to roll back a READY that already landed.
  let freshReceipt = null;
  // #1732 — same reasoning: captured here so the startup announcement
  // attempt runs after commit, never inside the transaction it must not
  // be able to roll back.
  let freshlyReady = null;
  const result = store.launchSequences.transaction(() => {
    const resolved = _resolve({ launchId, projectId, mutating: true });
    if (resolved.refusal) return resolved.refusal;
    let sequence = resolved.sequence;
    if (sequence.applicability !== 'applicable') {
      return _refuse(409, 'SEQUENCE_NOT_APPLICABLE',
        `This session has no launch sequence to attest: ${sequence.notApplicableReason}.`,
        { reason: sequence.notApplicableReason });
    }
    let steps = store.launchSequences.listSteps(sequence.id, sequence.revision);
    // Shape first, before the record answers. A malformed artifact is malformed
    // whether or not this launch has attested, and answering it with
    // READY_CONFLICT would tell the caller its artifact differed from the stored
    // one when the truth is that it is not an artifact.
    const shape = _readyShapeRefusal(artifact);
    if (shape) return shape;
    // An accepted attestation answers from the record: a replay is idempotent
    // and a different artifact is a conflict. (The revision check below cannot
    // move an attested sequence either — `_reviseIfRulesChanged` refuses that
    // for every caller — so this is about the answer, not about the guard.)
    if (sequence.readyAt) {
      // An attested launch APPENDING a reconciliation against live
      // governing-rule/shared-doc drift (#2191): additive, and the original
      // attestation is never rewritten. Checked before the duplicate/conflict
      // logic below, which is about re-attesting the same artifact — a
      // different question from "I have something to reconcile now".
      const reconciliationText = typeof artifact.reconciliation === 'string' ? artifact.reconciliation.trim() : '';
      // LIVE drift, recomputed now against what this launch attested
      // (`_liveGoverningDrift`) — never the frozen `sourceManifest.ruleDrift`,
      // which answers a different, earlier question (handoff vs. render) and
      // stops updating once rendered. Reading that frozen field here would
      // gate this append on whatever drift existed before READY, and miss
      // every rule or shared document that changed after.
      const live = _liveGoverningDrift(sequence);
      // Gated on there BEING live drift to reconcile against, not on whether
      // it is still outstanding: `launchReconciliations.append` is itself
      // idempotent on (sequence, revision, digest), so a retried append for
      // drift that was already reconciled must land here too and answer 200
      // — the alternative is a retry of the exact call this feature exists
      // for falling through to the stale-digest conflict below.
      if (reconciliationText.length >= MIN_RECONCILIATION_CHARS && live) {
        const driftDigest = live.digest;
        const { row } = store.launchReconciliations.append({
          sequenceId: sequence.id,
          sessionId: sequence.sessionId,
          projectId: sequence.projectId,
          revision: sequence.revision,
          driftDigest,
          reconciliation: reconciliationText
        });
        return {
          status: 200,
          body: {
            schema: READY_SCHEMA,
            accepted: true,
            reconciled: true,
            readyAt: sequence.readyAt,
            artifact: sequence.readyArtifact,
            reconciliation: { recordedAt: row.createdAt, driftDigest: row.driftDigest },
            status: _statusBlock(sequence)
          }
        };
      }
      const { canonical, digest } = _canonicalReady(
        { ...artifact, revision: sequence.revision }, sequence
      );
      if (digest === sequence.readyDigest) {
        return { status: 200, body: { schema: READY_SCHEMA, accepted: true, duplicate: true, readyAt: sequence.readyAt, artifact: sequence.readyArtifact, status: _statusBlock(sequence) } };
      }
      return _refuse(409, 'READY_CONFLICT',
        'This launch has already attested READY with a different artifact. The attestation on record stands; nothing was changed.',
        { readyAt: sequence.readyAt, sent: canonical.schema });
    }

    const revision = _reviseIfRulesChanged(sequence, steps);
    sequence = revision.sequence;
    steps = revision.steps;
    if (revision.revised) {
      return _refuse(409, 'SNAPSHOT_REVISED',
        `The project rules changed while this launch was initializing, so steps were re-rendered at revision ${sequence.revision}. Run \`tc start next\` to read them, then attest with a reconciliation.`,
        { revision: sequence.revision, cursor: sequence.cursor, reason: revision.reason });
    }

    const validated = _validateReady(sequence, steps, artifact);
    if (validated.refusal) return validated.refusal;

    const { canonical, digest } = _canonicalReady(artifact, sequence);
    const recorded = store.launchSequences.markReady(sequence.id, sequence.revision, canonical, digest);
    if (recorded && sequence.recovery === 'required') {
      // Only `advisory` reaches here — `_validateReady` refused the other mode
      // above. `clearedBy` stays null: no operator was involved, and the
      // clearance word is what says who did.
      const cleared = store.launchSequences.clearRecovery(sequence.id, {
        sessionId: sequence.sessionId,
        recoveryRevision: sequence.recoveryRevision,
        clearance: 'agent-reconciled'
      });
      if (!cleared) {
        // Inside the same transaction as the attestation, so this throw rolls
        // BOTH back. An accepted READY beside a recovery still marked
        // `required` is the one state this car exists to make impossible, and a
        // half-written pair is worse than a refusal the agent can retry.
        throw new Error(
          `Launch sequence ${sequence.id} attested READY but its recovery could not be cleared at revision `
          + `${sequence.recoveryRevision}; neither was recorded.`
        );
      }
    }
    if (!recorded) {
      // Another request won the race inside this transaction's window. Whether
      // that is the same attestation or a different one is the stored digest's
      // answer, not a guess: re-read and route it through the same two outcomes.
      const current = store.launchSequences.getByLaunchId(launchId);
      if (current && current.readyDigest === digest) {
        return { status: 200, body: { schema: READY_SCHEMA, accepted: true, duplicate: true, readyAt: current.readyAt, artifact: current.readyArtifact, status: _statusBlock(current) } };
      }
      return _refuse(409, 'READY_CONFLICT',
        'This launch attested READY with a different artifact while this one was being validated. The attestation on record stands.',
        { readyAt: current ? current.readyAt : null });
    }
    const accepted = store.launchSequences.getByLaunchId(launchId);
    store.activity.log({
      projectId: sequence.projectId,
      sessionId: sequence.sessionId,
      eventType: 'launch.ready',
      detail: { sequenceId: sequence.id, revision: sequence.revision, reconciled: Boolean(canonical.reconciliation) }
    });
    if (sequence.recovery === 'required') {
      // The same event type the route's operator clear writes. One word names
      // clearances, so it has to cover all three of them: an operator reading
      // the activity log for `launch.recovery-cleared` would otherwise see a
      // history missing every clear an advisory session gave itself.
      store.activity.log({
        projectId: sequence.projectId,
        sessionId: sequence.sessionId,
        eventType: 'launch.recovery-cleared',
        detail: {
          sequenceId: sequence.id,
          clearance: 'agent-reconciled',
          clearedBy: null,
          recoveryRevision: sequence.recoveryRevision
        }
      });
    }
    log.info('Session attested its launch sequence READY', {
      sequence: sequence.id, session: sequence.sessionId, revision: sequence.revision
    });
    const emitted = _emitReadinessReceipt(accepted, digest);
    if (emitted.created) freshReceipt = emitted.row;
    freshlyReady = accepted;
    return {
      status: 200,
      body: {
        schema: READY_SCHEMA,
        accepted: true,
        duplicate: false,
        readyAt: accepted.readyAt,
        artifact: canonical,
        status: _statusBlock(accepted)
      }
    };
  });
  if (freshReceipt) _projectReadinessReceipt(freshReceipt);
  if (freshlyReady) _attemptStartupAnnounce(freshlyReady);
  return result;
}

/**
 * `POST /api/tc/start/next`: apply an optional ack, then serve a page.
 * The whole exchange runs in one immediate transaction.
 * @param {object} args
 * @param {string|null} args.launchId - The pane's launch id
 * @param {number|null} args.projectId - The pane's project id
 * @param {object} [args.ack] - `{step, revision, digest}`
 * @param {number} [args.page] - An explicit page to (re)serve
 * @returns {{status: number, body: object}}
 */
function next({ launchId, projectId, ack, page }) {
  return store.launchSequences.transaction(() => {
    const resolved = _resolve({ launchId, projectId, mutating: true });
    if (resolved.refusal) return resolved.refusal;
    let sequence = resolved.sequence;
    if (sequence.applicability !== 'applicable') {
      return _refuse(409, 'SEQUENCE_NOT_APPLICABLE',
        `This session has no launch steps to serve: ${sequence.notApplicableReason}.`,
        { reason: sequence.notApplicableReason });
    }
    let steps = store.launchSequences.listSteps(sequence.id, sequence.revision);
    // Checked on every `next`, per §2.2: a snapshot is frozen against the rules
    // it was built from, so a rule edit mid-launch produces a NEW revision
    // rather than changing what an advertised digest covers. An ack for the old
    // revision then meets rule (e) below and is refused, never read as agreement
    // to content it never saw.
    const revision = _reviseIfRulesChanged(sequence, steps);
    sequence = revision.sequence;
    steps = revision.steps;
    let servePage = page;
    if (ack !== undefined && ack !== null) {
      const outcome = _applyAck(sequence, steps, ack);
      if (outcome.refusal) return outcome.refusal;
      if (outcome.advanced) {
        sequence = store.launchSequences.getByLaunchId(launchId);
        steps = store.launchSequences.listSteps(sequence.id, sequence.revision);
        // A page number was chosen for the step just acknowledged; against the
        // next step it means nothing, so the new step starts where it starts.
        servePage = undefined;
      }
    }
    const served = _serve(sequence, steps, servePage);
    if (revision.revised && served.status === 200) {
      // Never silently: an agent holding digests from the previous revision has
      // to learn they are dead, or it will ack content that no longer exists.
      served.body.revised = {
        code: 'SNAPSHOT_REVISED',
        reason: revision.reason,
        revision: sequence.revision
      };
    }
    return served;
  });
}

/**
 * The project's recovery mode as it stands NOW, and why (#1937).
 *
 * A live read, the counterpart of the mode each launch froze: the two may
 * differ, which is the point of reporting both. It has one owner because two
 * surfaces print it (`GET /api/launch-sequences` and `tc start status`) and
 * they must not disagree about the same project.
 *
 * `projectRecoveryDecision` is the operator's decision on record, either way,
 * and is null when there is none. A recovery state row is not a decision: one
 * created by the notice claim alone reports null here and its marker below.
 *
 * `projectRecoveryGateState` is the login gate's state the mode was resolved
 * against, and null when this process could not ask. Advisory is the default
 * only in `armed`; the state is reported so a reader can tell the other states
 * apart, which the source word `not-armed` deliberately does not.
 * @param {number|null|undefined} projectId - The project
 * @returns {{projectRecoveryMode: (string|null), projectRecoverySource: (string|null), projectRecoveryGateState: (string|null), projectRecoveryDiscrepancy: (string|null), projectRecoveryDecision: ({pinnedMode: (string|null), decidedAt: string, decidedBy: string}|null), projectRecoveryInheritedNotice: ({at: string, launchId: string}|null)}}
 *   Every field except `projectRecoveryGateState` is null for a project this install does not
 *   have — the gate state is a property of this process, not of the project, so it is reported
 *   either way.
 */
function projectRecoveryNow(projectId) {
  const project = projectId === null || projectId === undefined ? null : store.projects.get(projectId);
  const gate = recoveryDefault.gateAnswer();
  if (!project) {
    return {
      projectRecoveryMode: null,
      projectRecoverySource: null,
      projectRecoveryGateState: gate.gateState,
      projectRecoveryDiscrepancy: null,
      projectRecoveryDecision: null,
      projectRecoveryInheritedNotice: null
    };
  }
  const row = store.projectRecoveryState.get(project.id);
  const resolved = projectConfig.resolveRecoveryMode(store.projectConfig.load(project.path), row,
    { advisoryDefault: gate.advisoryDefault });
  return {
    projectRecoveryMode: resolved.mode,
    projectRecoverySource: resolved.source,
    projectRecoveryGateState: gate.gateState,
    projectRecoveryDiscrepancy: resolved.discrepancy || null,
    projectRecoveryDecision: row && row.pinnedAt
      ? { pinnedMode: row.pinnedMode, decidedAt: row.pinnedAt, decidedBy: row.pinnedBy }
      : null,
    projectRecoveryInheritedNotice: row && row.inheritedNoticeAt
      ? { at: row.inheritedNoticeAt, launchId: row.inheritedNoticeLaunchId }
      : null
  };
}

/**
 * `GET /api/tc/start/status`: where the sequence stands. Read-only, and
 * answered for a pane that predates phased launch too.
 * @param {object} args
 * @param {string|null} args.launchId - The pane's launch id
 * @param {number|null} args.projectId - The pane's project id
 * @returns {{status: number, body: object}}
 */
function status({ launchId, projectId }) {
  const resolved = _resolve({ launchId, projectId, mutating: false });
  if (resolved.legacy) {
    return {
      status: 200,
      body: { schema: STATUS_SCHEMA, sequence: 'none', reason: 'this pane predates phased launch: it carries no TANGLECLAW_LAUNCH_ID' }
    };
  }
  if (resolved.refusal) return resolved.refusal;
  const sequence = resolved.sequence;
  const steps = store.launchSequences.listSteps(sequence.id, sequence.revision);
  return {
    status: 200,
    body: {
      schema: STATUS_SCHEMA,
      sequence: 'present',
      sessionId: sequence.sessionId,
      sequenceId: sequence.id,
      revision: sequence.revision,
      applicability: sequence.applicability,
      notApplicableReason: sequence.notApplicableReason,
      preflight: sequence.preflight,
      pageBudget: sequence.pageBudget,
      // The limit the pages were frozen against. `measured: false` means no
      // engine measurement exists and the conservative default was assumed —
      // the reader is told which, rather than shown a number of unstated origin.
      toolOutput: (sequence.sourceManifest && sequence.sourceManifest.toolOutput) || null,
      // Said plainly rather than published as a state the reader could take for
      // "checked and false" (the preflight's own shape).
      pending: PENDING_STAGES,
      // The attestation and the window, as recorded. `nudgeCount` counts nudges
      // SENT, so a session can see it was reminded — and the dashboard can see
      // it too, which is the point of keeping it on the row rather than in the
      // pruned activity log.
      // Whether this snapshot can be re-rendered faithfully if the rules change
      // under it. A sequence created before render contexts were recorded
      // re-renders from what is knowable then, and the gap is stated here
      // rather than left for a reader to infer from a thinner step 3.
      renderContext: sequence.sourceManifest && sequence.sourceManifest.renderContext ? 'recorded' : 'absent',
      // #1675 — the handoff publication this launch's Resume came from, to set
      // beside the one a wrap's result named. Both null when it read none, or
      // for a sequence recorded before this was.
      handoff: {
        publicationId: (sequence.sourceManifest && sequence.sourceManifest.handoffPublicationId) || null,
        digest: (sequence.sourceManifest && sequence.sourceManifest.handoffDigest) || null
      },
      // #3453 — the receipt a reader can hold up against a generated carrier's
      // own stamped header line (`lib/engines.js#_globalRulesDigestLine`) to
      // tell whether this launch and its carriers were built from the same
      // global-rules edit. `current` is today's live digest, independent of
      // what this snapshot froze, so a session can tell "built under an older
      // edit" from "built under today's" without re-deriving either by hand.
      governingText: {
        globalRulesDigestAtLaunch: (sequence.sourceManifest && sequence.sourceManifest.globalRulesDigestShort) || null,
        globalRulesDigestCurrent: engines.globalRulesDigestShort(),
        ..._governingTextStaleness(sequence.sourceManifest)
      },
      readiness: {
        readyAt: sequence.readyAt,
        unreadyAt: sequence.unreadyAt,
        nudgeCount: sequence.nudgeCount,
        lastNudgedAt: sequence.lastNudgedAt,
        // Before READY, any of `_reconciliationRequired`'s four triggers can
        // be outstanding. After READY, only live governing-rule/shared-doc
        // drift can still be (#2191): a revision never advances past READY,
        // and an uncleared advisory recovery clears in the same transaction
        // as the attestation. `_postReadyReconciliation` also checks whether
        // one was already appended for this exact drift, so recording one
        // (`tc start ready --reconciliation`) clears the line without
        // rewriting the original attestation.
        reconciliationRequired: sequence.readyAt
          ? (_postReadyReconciliation(sequence)?.reason ?? null)
          : _reconciliationRequired(sequence)
      },
      // The durable readiness receipt (#1877), the one surface this car
      // exposes it on — not a new endpoint, just what `status` already shows.
      readinessReceipt: sequence.readyAt ? _latestReceiptSummary(sequence) : null,
      // What has already been reconciled against post-READY live drift
      // (#2191), beside `readiness.reconciliationRequired`'s "what is still
      // owed" — so a reader who ran `tc start ready --reconciliation` can see
      // it landed without needing the operator-only reconciliation TEXT
      // readback. No reconciliation text here, same restriction
      // `projectReadinessSummary` holds to: that stays on the operator-only
      // route (`reconciliationReadback`).
      postReadyReconciliations: sequence.readyAt
        ? store.launchReconciliations.listForSequence(sequence.id).map((row) => ({
          revision: row.revision, driftDigest: row.driftDigest, recordedAt: row.createdAt
        }))
        : [],
      status: _statusBlock(sequence),
      // The project's mode NOW, beside the mode this launch froze in `status`
      // above. The launch keeps its own; this is here so a pane can see a
      // setting that changed under it, or a file that disagrees with it.
      projectRecovery: projectRecoveryNow(sequence.projectId),
      steps: steps.map((st) => ({
        index: st.index,
        id: st.id,
        pageCount: st.pageCount,
        pagesServed: st.pagesServed,
        servedAt: st.servedAt,
        ackedAt: st.ackedAt,
        // Which revision this step's acknowledgement was made against. Set
        // only on a carry-over, and a carry-over happens only on byte-equal
        // content, so it reads as "acknowledged earlier, unchanged since".
        carriedFromRevision: st.carriedFromRevision
      }))
    }
  };
}

/**
 * Which step a review asks for: a 1-based index or a step id, the first step
 * when none is named.
 * @param {object[]} steps - The sequence's steps at its current revision
 * @param {string|number|undefined} requested - What the caller named
 * @returns {object|null} The step, or null when nothing matches
 */
function _reviewTarget(steps, requested) {
  if (requested === undefined || requested === null || requested === '') return steps[0] || null;
  if (Number.isInteger(requested)) return steps[requested - 1] || null;
  return steps.find((st) => st.id === requested) || null;
}

/**
 * `GET /api/tc/start/review`: re-serve a page of an ATTESTED launch, read-only.
 *
 * The read a session needs after `/clear` or a compaction has dropped the
 * context it attested: `next` has nothing left to pull once READY is recorded,
 * so without this the launch context is unrecoverable mid-session.
 *
 * It changes nothing — no page is marked served, no ack is taken, the snapshot
 * is never revised against live rules, and the cursor and `readyAt` stay as
 * they are. That is what makes it safe to call at any point after READY, and
 * it is also why it refuses BEFORE READY: a page shown here and then
 * acknowledged through `next` would look served when `next` never served it.
 *
 * It serves the frozen snapshot the session attested, not the current rules:
 * after READY a rule change does not reopen the launch, and the rules channel
 * delivers it instead.
 * @param {object} args
 * @param {string|null} args.launchId - The pane's launch id
 * @param {number|null} args.projectId - The pane's project id
 * @param {string|number} [args.step] - A 1-based step index or a step id; the first step when omitted
 * @param {number} [args.page] - A page of that step, from 0; the first when omitted
 * @returns {{status: number, body: object}}
 */
function review({ launchId, projectId, step, page }) {
  const resolved = _resolve({ launchId, projectId, mutating: false });
  if (resolved.legacy) {
    return _refuse(409, 'LAUNCH_ID_REQUIRED',
      'This pane carries no TANGLECLAW_LAUNCH_ID, so it predates phased launch and has no attested sequence to '
      + 're-read. Its context arrived in the pushed prime; `tc rules` still re-reads the project rules.');
  }
  if (resolved.refusal) return resolved.refusal;
  const sequence = resolved.sequence;
  if (sequence.applicability !== 'applicable') {
    return _refuse(409, 'SEQUENCE_NOT_APPLICABLE',
      `This session has no launch steps to re-read: ${sequence.notApplicableReason}.`,
      { reason: sequence.notApplicableReason });
  }
  if (!sequence.readyAt) {
    return _refuse(409, 'NOT_READY',
      'Your launch is not attested yet, so there is nothing to re-read: `tc start next` still serves it. '
      + 'Nothing was served or changed.',
      { cursor: sequence.cursor });
  }
  const steps = store.launchSequences.listSteps(sequence.id, sequence.revision);
  const target = _reviewTarget(steps, step);
  if (!target) {
    return _refuse(400, 'UNKNOWN_STEP',
      `There is no launch step "${step}". Name one by number (1-${steps.length}) or by id (${steps.map((st) => st.id).join(', ')}).`,
      { stepCount: steps.length });
  }
  const pageCount = target.pageOffsets.length;
  const pageIndex = page === undefined || page === null ? 0 : page;
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
    return _refuse(400, 'PAGE_OUT_OF_RANGE',
      `Step ${target.id} has ${pageCount} page(s), numbered from 0; page ${pageIndex} does not exist.`,
      { step: target.id, pageCount });
  }
  const [start, end] = target.pageOffsets[pageIndex];
  let nextRef = null;
  if (pageIndex < pageCount - 1) {
    nextRef = { step: target.id, page: pageIndex + 1, command: reviewCommand(target.id, pageIndex + 1) };
  } else if (target.index < steps.length - 1) {
    const following = steps[target.index + 1];
    nextRef = { step: following.id, page: 0, command: reviewCommand(following.id, 0) };
  }
  const artifact = sequence.readyArtifact || {};
  return {
    status: 200,
    body: {
      schema: REVIEW_SCHEMA,
      sessionId: sequence.sessionId,
      sequenceId: sequence.id,
      revision: sequence.revision,
      step: { index: target.index, id: target.id, of: steps.length },
      page: { index: pageIndex, of: pageCount, continued: pageIsContinued(target.content, start) },
      content: target.content.slice(start, end),
      review: {
        readyAt: sequence.readyAt,
        attestedVerdict: artifact.preflightVerdict || null,
        attestedFirstAction: artifact.proposedFirstAction || null
      },
      status: _statusBlock(sequence),
      next: nextRef ? (nextRef.step === target.id ? 'page' : 'step') : 'done',
      nextRef
    }
  };
}

/** Schema tag of the reconciliation readback. */
const RECONCILIATION_READBACK_SCHEMA = 'tc.launch-reconciliation/1';

/**
 * What the readback says about where its text came from. A constant, so no
 * caller can describe a session's own account as anything stronger: the server
 * checks the text's length and nothing else.
 */
const RECONCILIATION_PROVENANCE = 'agent-authored-unverified';

/**
 * The stored reconciliation of an attested launch, with the launch it belongs
 * to, for the operator to read.
 *
 * A projection of the row as it stands: it reads the accepted READY artifact
 * and the recovery columns and writes nothing. Who may call it is the route's
 * to prove; this function has no caller check and must not be reached from a
 * surface a session can read (`status`, `review`, the broad launch list).
 *
 * `revision` is the revision the attestation was accepted against, which the
 * artifact records, because a reader needs to know which snapshot the session
 * was answering. `verdict` is what the launch's preflight returned and
 * `attestedVerdict` is what the session wrote; the two agree on an accepted
 * attestation, and both are given so a reader can see that rather than assume
 * it.
 * @param {object} sequence - An attested launch-sequence row
 * @returns {object|null} The readback, or null when the launch has not attested
 */
function reconciliationReadback(sequence) {
  if (!sequence || !sequence.readyAt) return null;
  const artifact = sequence.readyArtifact || {};
  const text = typeof artifact.reconciliation === 'string' && artifact.reconciliation !== ''
    ? artifact.reconciliation
    : null;
  return {
    schema: RECONCILIATION_READBACK_SCHEMA,
    sequenceId: sequence.id,
    sessionId: sequence.sessionId,
    revision: Number.isInteger(artifact.revision) ? artifact.revision : sequence.revision,
    acceptedAt: sequence.readyAt,
    readyDigest: sequence.readyDigest || null,
    recovery: {
      state: sequence.recovery || null,
      mode: sequence.recoveryMode || null,
      verdict: (sequence.preflight && sequence.preflight.verdict) || null,
      attestedVerdict: artifact.preflightVerdict || null,
      clearance: sequence.recoveryClearance || null,
      clearedAt: sequence.recoveryClearedAt || null,
      clearedBy: sequence.recoveryClearedBy || null
    },
    reconciliation: text,
    provenance: RECONCILIATION_PROVENANCE,
    // Appended AFTER attestation, against live drift discovered post-READY
    // (#2191) — additive to the one above, which is what the ORIGINAL
    // attestation carried. Both are the same provenance: a session's own
    // unverified account of what changed.
    postReadyReconciliations: store.launchReconciliations.listForSequence(sequence.id).map((row) => ({
      revision: row.revision,
      driftDigest: row.driftDigest,
      reconciliation: row.reconciliation,
      recordedAt: row.createdAt
    }))
  };
}

/**
 * Seams for the two renderers this module calls.
 *
 * Required lazily through here because `lib/sessions.js` requires this module
 * at load: the launch path builds a snapshot, and a revision re-renders one, so
 * the dependency genuinely runs both ways. A test replaces these to drive a
 * revision without a project on disk.
 * @type {{buildStartupRules: (projectId: number) => object,
 *   renderLaunchSteps: (project: object, engineProfile: object, options: object) => object}}
 */
const _internal = {
  buildStartupRules: (projectId) => require('./sessions').buildStartupRulesSection(projectId),
  renderLaunchSteps: (project, engineProfile, options) => require('./sessions').renderLaunchSteps(project, engineProfile, options)
};

/**
 * #1578's session-hierarchy addendum for `project`'s own startup primer, if
 * it holds either role (a configured subordinate, or a configured
 * superior of some OTHER live project) -- `null` if it holds neither, so a
 * caller can tell "nothing to add" from "added empty text".
 *
 * Built from `lib/operating-primer.js`'s `appendSessionHierarchySection`
 * (the tested composition logic lives there, once). Called directly from
 * `lib/sessions.js`'s `_collectPrimeSections` (Ruling A506-W2B-SCOPE-R1),
 * right after the scope-guard section -- the actual text a live session
 * reads at `tc start next` and in the pasted push-mode prime, not a
 * dead-code seam waiting on a follow-up car.
 * @param {{id: number, name: string, path: string}} project
 * @returns {string|null}
 */
function sessionHierarchyAddendum(project) {
  const withSection = operatingPrimer.appendSessionHierarchySection('', project);
  const trimmed = withSection.trim();
  return trimmed === '' ? null : trimmed;
}

module.exports = {
  sessionHierarchyAddendum,
  // The module's contract: the launch path builds a snapshot, the routes serve,
  // advance and attest it. Everything below `ready` is reached only by tests,
  // which pin the pieces (pagination, budgets, applicability, rule identity)
  // that no single caller exercises on its own.
  LAUNCH_SCHEMA,
  READY_SCHEMA,
  MIN_RECONCILIATION_CHARS,
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  MIN_PAGE_BUDGET,
  NOT_BOUND_RETRY_MS,
  LAUNCH_ID_PATTERN,
  PREFLIGHT_NOT_EVALUATED,
  mintLaunchId,
  resolveToolOutput,
  resolveApplicability,
  pageBudgetFor,
  paginate,
  pageIsContinued,
  buildSnapshot,
  ruleFingerprints,
  manifestFingerprints,
  REVIEW_SCHEMA,
  next,
  ready,
  status,
  review,
  RECONCILIATION_READBACK_SCHEMA,
  RECONCILIATION_PROVENANCE,
  reconciliationReadback,
  projectRecoveryNow,
  operatorHeldHint,
  operatorHeldHintFor,
  taskStepWithheld,
  _reconciliationRequired,
  _operatorHeld,
  _allAckedContent,
  _alreadyAttestedContent,
  _driftDigest,
  _liveGoverningDrift,
  _postReadyReconciliation,
  projectReadinessSummary,
  _attemptStartupAnnounce,
  _internal
};
