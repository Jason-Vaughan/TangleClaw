'use strict';

/*
 * #3579 — a predecessor killed by a GOVERNED outage-takeover must classify as
 * `VERDICTS.OUTAGE_TAKEOVER`, never generic `CRASH_RECOVERY`: the published
 * handoff is genuine and durable (the predecessor's work was snapshotted
 * before the kill), so the next launch should read it as a deliberate
 * transition worth a human's attention (reconciliation), not as evidence of
 * damage worth recovering from.
 *
 * Covers both ends of the chain this car wired together:
 *  - `lib/launch-preflight.js#runPreflight`'s new row, inserted immediately
 *    before the ordinary crash-recovery row, and the exact condition that
 *    must ALL hold for it to fire.
 *  - `lib/tc-verbs.js#renderStartStatus`'s rendering of the predecessor
 *    session from `d.preflight.evidence`, and `renderRules`'s per-rule
 *    content digest label — additive to the existing bracket, never
 *    changing its own exact text (two existing tests in `test/tc-verbs.test.js`
 *    assert on that bracket's contents verbatim).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const preflight = require('../lib/launch-preflight');
const { runPreflight, needsRecovery, needsReconciliation, VERDICTS, FILE_STATES, BASELINES } = preflight;
const { renderStartStatus, renderRules } = require('../lib/tc-verbs');

const PROJECT = 77;
const WORKSPACE = 'tangleclaw-builder-3579';
const DIGEST = 'sha256:outage';
const PREDECESSOR_ID = 42;
const REQUESTER_PROJECT_ID = 91;

/**
 * An outage-takeover `current.json` document, as `lib/model-switch.js`'s
 * `_publishOutageTakeoverHandoff` now builds one.
 * @param {object} [o] - Overrides.
 * @returns {object}
 */
function outageDoc(o = {}) {
  return {
    schema: 'tc.handoff/1', publicationId: 'pid-outage-1', projectId: PROJECT,
    workspaceId: WORKSPACE, sessionId: PREDECESSOR_ID, kind: 'checkpoint',
    worktree: null,
    mode: 'outage-takeover', predecessorSessionId: PREDECESSOR_ID,
    requesterProjectId: REQUESTER_PROJECT_ID, reason: 'unresponsive session',
    capsuleDigest: 'abc123',
    ...o
  };
}

/**
 * A publication row as the store shapes one — every field
 * `_resolveCurrentPublication` validates before trusting the document,
 * since row 4.5 requires the same genuinely-current row every later
 * verdict row does: `state`, `fileDigest`, `eligibleAt`, and `seq` all
 * have to agree, not just `publicationId`.
 * @param {object} [o] - Overrides.
 * @returns {object}
 */
function pub(o = {}) {
  return {
    publicationId: 'pid-outage-1', seq: 1, projectId: PROJECT, sessionId: PREDECESSOR_ID,
    wrapRunId: 'run-outage-1', kind: 'checkpoint', state: 'published', fileDigest: DIGEST,
    eligibleAt: '2026-11-01T00:00:00Z', eligibleVia: 'checkpoint-complete', ...o
  };
}

/**
 * The completion marker `lib/model-switch.js` writes only after a kill is
 * independently proven to have completed, never merely "returned no
 * error" (#3579).
 * @param {object} [o] - Overrides.
 * @returns {object}
 */
function completionMarker(o = {}) {
  return { publicationId: 'pid-outage-1', predecessorSessionId: PREDECESSOR_ID, completedAt: '2026-11-01T00:05:00Z', ...o };
}

/**
 * A minimal `runPreflight` context whose newest session CRASHED, with a
 * current outage-takeover handoff naming it as the predecessor and a
 * matching completion marker.
 * @param {object} [o] - Overrides.
 * @returns {object}
 */
function ctx(o = {}) {
  return {
    projectId: PROJECT,
    workspaceId: WORKSPACE,
    sessions: [{ id: PREDECESSOR_ID, status: 'killed' }],
    publications: [pub()],
    file: { state: FILE_STATES.VALID, doc: outageDoc(), digest: DIGEST },
    stagedFiles: [],
    continuityIndexPresent: true,
    handoffEpoch: { epochSessionId: 0, baseline: BASELINES.EMPTY, baselineReason: null },
    worktreeProbe: { toplevelExists: true, headSha: 'abc123', branch: 'main' },
    fallbackRootHead: null,
    outageTakeoverCompletion: completionMarker(),
    ...o
  };
}

describe('runPreflight — OUTAGE_TAKEOVER verdict (#3579)', () => {
  it('fires when the newest session crashed/killed and the current handoff names it as the outage-takeover predecessor', () => {
    const r = runPreflight(ctx());
    assert.equal(r.verdict, VERDICTS.OUTAGE_TAKEOVER);
    assert.equal(r.evidence.predecessorSessionId, PREDECESSOR_ID);
    assert.equal(r.evidence.requesterProjectId, REQUESTER_PROJECT_ID);
    assert.equal(r.evidence.handoffMode, 'outage-takeover');
  });

  it('fires for a "killed" status just as it does for "crashed" — both are in CRASHED_STATUSES', () => {
    const r = runPreflight(ctx({ sessions: [{ id: PREDECESSOR_ID, status: 'crashed' }] }));
    assert.equal(r.verdict, VERDICTS.OUTAGE_TAKEOVER);
  });

  it('is a reconciliation verdict, not a recovery verdict — the document is sound, a human should still know a takeover happened', () => {
    const r = runPreflight(ctx());
    assert.equal(needsRecovery(r), false);
    assert.equal(needsReconciliation(r), true);
  });

  it('falls through to CRASH_RECOVERY when the handoff names a DIFFERENT predecessor session', () => {
    const r = runPreflight(ctx({ file: { state: FILE_STATES.VALID, doc: outageDoc({ predecessorSessionId: PREDECESSOR_ID + 1, sessionId: PREDECESSOR_ID + 1 }), digest: DIGEST } }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('falls through to CRASH_RECOVERY when the current handoff is not an outage-takeover document at all', () => {
    const r = runPreflight(ctx({
      file: { state: FILE_STATES.VALID, doc: outageDoc({ mode: undefined, predecessorSessionId: undefined }), digest: DIGEST }
    }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('falls through to CRASH_RECOVERY when no handoff was ever published — zero regression on the original path', () => {
    const r = runPreflight(ctx({
      publications: [], file: { state: FILE_STATES.ABSENT, doc: null, digest: null }
    }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('never fires on a healthy newest session, whatever the handoff says', () => {
    const r = runPreflight(ctx({ sessions: [{ id: PREDECESSOR_ID, status: 'wrapped' }] }));
    assert.notEqual(r.verdict, VERDICTS.OUTAGE_TAKEOVER);
  });

  it('carries the three new evidence fields as null, not merely absent, on an ordinary verdict with no document', () => {
    const r = runPreflight(ctx({
      sessions: [{ id: PREDECESSOR_ID, status: 'wrapped' }],
      publications: [], file: { state: FILE_STATES.ABSENT, doc: null, digest: null }
    }));
    assert.equal(r.evidence.handoffMode, null);
    assert.equal(r.evidence.predecessorSessionId, null);
    assert.equal(r.evidence.requesterProjectId, null);
  });

  it('is covered by the module\'s own exhaustiveness bucket — reachable from this file without touching that test', () => {
    assert.ok(preflight.RECONCILIATION_VERDICTS.has(VERDICTS.OUTAGE_TAKEOVER));
    assert.ok(!preflight.RECOVERY_VERDICTS.has(VERDICTS.OUTAGE_TAKEOVER));
  });

  // The verdict must require the SAME validated current
  // publication every later row trusts, never the raw file alone — forged,
  // stale, or mismatched-current coverage.

  it('falls through to CRASH_RECOVERY when current.json parses fine but has no matching publication row at all (forged file)', () => {
    const r = runPreflight(ctx({ publications: [] }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('falls through to CRASH_RECOVERY when the matching row exists but was never bound eligible (staged, not genuinely current)', () => {
    const r = runPreflight(ctx({ publications: [pub({ eligibleAt: null, eligibleVia: null, state: 'staged' })] }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('falls through to CRASH_RECOVERY when the row\'s fileDigest does not match the file actually on disk (stale/tampered file)', () => {
    const r = runPreflight(ctx({ publications: [pub({ fileDigest: 'sha256:a-different-digest' })] }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('falls through to CRASH_RECOVERY when a NEWER publication exists — this current.json is stale, superseded', () => {
    const r = runPreflight(ctx({
      publications: [pub(), pub({ publicationId: 'pid-outage-2', seq: 2, sessionId: PREDECESSOR_ID + 1 })]
    }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('falls through to CRASH_RECOVERY when the validated row\'s own sessionId disagrees with the document\'s claimed predecessorSessionId (two independent sources that do not agree)', () => {
    // The row (SQLite, written at staging time) says one session; the doc
    // (the JSON file, independently readable/editable) claims another.
    // Neither alone is forged — they simply disagree, which must never
    // resolve in outage-takeover's favor.
    const r = runPreflight(ctx({ publications: [pub({ sessionId: PREDECESSOR_ID + 5 })] }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  // A validated publication is published BEFORE the kill (by design), so it
  // can exist whether or not the kill itself ever completed. The
  // completion marker is the one fact that tells "this takeover's kill
  // genuinely completed" apart from "it was staged/published but the kill
  // failed, or the publish itself never finished" — both of which leave no
  // marker, and both of which must fall through to ordinary CRASH_RECOVERY
  // if this same predecessor session later ends for an unrelated reason.

  it('falls through to CRASH_RECOVERY when no completion marker exists at all (kill-failure-then-natural-crash, or publish-failure-then-natural-crash: neither ever wrote one)', () => {
    const r = runPreflight(ctx({ outageTakeoverCompletion: null }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('falls through to CRASH_RECOVERY when the marker names a DIFFERENT publicationId (a stale marker from an earlier, different attempt)', () => {
    const r = runPreflight(ctx({ outageTakeoverCompletion: completionMarker({ publicationId: 'pid-outage-OLD' }) }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('falls through to CRASH_RECOVERY when the marker names a DIFFERENT predecessorSessionId than the newest session', () => {
    const r = runPreflight(ctx({ outageTakeoverCompletion: completionMarker({ predecessorSessionId: PREDECESSOR_ID + 9 }) }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });

  it('grants OUTAGE_TAKEOVER on the ordinary successful path — current.row, row/doc identity, AND a matching completion marker all agree', () => {
    const r = runPreflight(ctx());
    assert.equal(r.verdict, VERDICTS.OUTAGE_TAKEOVER);
  });

  it('is unaffected on ordinary crash recovery with no outage-takeover ever attempted — zero regression', () => {
    const r = runPreflight(ctx({
      publications: [], file: { state: FILE_STATES.ABSENT, doc: null, digest: null }, outageTakeoverCompletion: null
    }));
    assert.equal(r.verdict, VERDICTS.CRASH_RECOVERY);
  });
});

/**
 * A minimal `renderStartStatus` input — every field beyond these is read
 * behind its own truthiness guard in the renderer.
 * @param {object} [o] - Overrides.
 * @returns {object}
 */
function startStatus(o = {}) {
  return {
    sequence: 'active', applicability: 'applicable',
    sequenceId: 'seq-1', sessionId: PREDECESSOR_ID + 1, revision: 1,
    status: { cursor: 0 }, steps: [],
    ...o
  };
}

describe('renderStartStatus — outage-takeover line (#3579)', () => {
  it('names the predecessor session and the requesting project when the preflight verdict is OUTAGE_TAKEOVER', () => {
    const text = renderStartStatus(startStatus({
      preflight: { verdict: VERDICTS.OUTAGE_TAKEOVER, evidence: { predecessorSessionId: PREDECESSOR_ID, requesterProjectId: REQUESTER_PROJECT_ID } }
    }));
    assert.match(text, new RegExp(`Outage takeover: predecessor session ${PREDECESSOR_ID}, requested by project ${REQUESTER_PROJECT_ID}\\.`));
  });

  it('omits the requester clause when none was recorded (an operator- or monitor-triggered takeover, not a coordinator one)', () => {
    const text = renderStartStatus(startStatus({
      preflight: { verdict: VERDICTS.OUTAGE_TAKEOVER, evidence: { predecessorSessionId: PREDECESSOR_ID, requesterProjectId: null } }
    }));
    assert.match(text, /Outage takeover: predecessor session 42\.\n/);
    assert.doesNotMatch(text, /requested by project/);
  });

  it('says nothing about an outage takeover for an ordinary verdict', () => {
    const text = renderStartStatus(startStatus({ preflight: { verdict: VERDICTS.OK, evidence: {} } }));
    assert.doesNotMatch(text, /Outage takeover/);
  });

  it('says nothing about an outage takeover for ordinary CRASH_RECOVERY, even though it shares the same evidence shape', () => {
    const text = renderStartStatus(startStatus({
      preflight: { verdict: VERDICTS.CRASH_RECOVERY, evidence: { predecessorSessionId: null, requesterProjectId: null } }
    }));
    assert.doesNotMatch(text, /Outage takeover/);
  });
});

describe('renderRules — content digest label (#3579)', () => {
  it('keeps exactly the same active rule and digest in both CLI views', () => {
    const data = { rules: [
      { id: 1, kind: 'startup', status: 'active', enabled: true, content: 'active text' },
      { id: 2, kind: 'wrap', status: 'retired', enabled: false, content: 'past text' }
    ] };
    const active = renderRules(data).split('\n').find((line) => line.includes('Rule #1'));
    assert.match(active, /active text \(digest [0-9a-f]{12}\)/);
    const history = renderRules(data, { all: true });
    assert.ok(history.split('\n').includes(active));
    assert.match(history, /past text \(digest [0-9a-f]{12}\)/);
  });

  it('appends a stable per-rule digest AFTER the existing bracket and text, never inside or between them', () => {
    const text = renderRules({
      rules: [{ id: 1, kind: 'startup', status: 'active', enabled: true, content: 'always X' }]
    });
    // The exact bracket text two existing tests in test/tc-verbs.test.js
    // assert on verbatim — this must keep matching unchanged.
    assert.match(text, /\[startup — active\] Rule #1 — always X/);
    assert.match(text, /\[startup — active\] Rule #1 — always X \(digest [0-9a-f]{12}\)/);
  });

  it('is the SAME digest for the same content under a different numeric id — stable across id rotation', () => {
    const a = renderRules({ rules: [{ id: 1, kind: 'startup', status: 'active', enabled: true, content: 'always X' }] });
    const b = renderRules({ rules: [{ id: 999, kind: 'startup', status: 'active', enabled: true, content: 'always X' }] });
    const digestOf = (text) => text.match(/\(digest ([0-9a-f]{12})\)/)[1];
    assert.equal(digestOf(a), digestOf(b));
  });

  it('is a DIFFERENT digest for even a trivial content change — no normalization', () => {
    const a = renderRules({ rules: [{ id: 1, kind: 'startup', status: 'active', enabled: true, content: 'always X' }] });
    const b = renderRules({ rules: [{ id: 1, kind: 'startup', status: 'active', enabled: true, content: 'always X ' }] });
    const digestOf = (text) => text.match(/\(digest ([0-9a-f]{12})\)/)[1];
    assert.notEqual(digestOf(a), digestOf(b));
  });
});
