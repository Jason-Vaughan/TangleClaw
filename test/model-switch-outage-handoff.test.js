'use strict';

/*
 * #3579 — an outage-takeover must publish a REAL `tc.handoff/1` checkpoint
 * (`lib/handoff-publish.js`'s stage -> bind -> publish sequence), not merely
 * the bespoke `.tangleclaw/outage-handoff.json` this mode already wrote.
 * `lib/launch-preflight.js`'s new `OUTAGE_TAKEOVER` verdict and `tc start
 * status` both read the PUBLISHED document, so a takeover that only wrote
 * the bespoke JSON would be invisible to either.
 *
 * Every scenario here goes through `switchSessionModel`'s public surface —
 * same discipline as `test/model-switch.test.js` — injecting failures
 * through the same `deps` seam `_publishOutageTakeoverHandoff` reads
 * (`writeStaged`, `stageHandoff`, `markCheckpointComplete`, `publishHandoff`,
 * `readCapsuleFile`).  Real git repo, real store, nothing mocked at the
 * module level.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { initRepo } = require('./_temp-repo');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const modelSwitch = require('../lib/model-switch');
const lockfile = require('../lib/handoff-lockfile');
const launchPreflightContext = require('../lib/launch-preflight-context');

require('./_tmux-guard').installTmuxGuard();

/**
 * The project's current published `tc.handoff/1` document.
 * @param {object} proj - Project record.
 * @returns {object} The parsed document (not `readHandoffFile`'s own
 *   `{outcome, doc, digest, ...}` wrapper).
 */
function readCurrentDoc(proj) {
  const result = lockfile.readHandoffFile(lockfile.currentPath(proj));
  assert.equal(result.outcome, 'ok', `current.json should be a valid document (${result.reason})`);
  return result.doc;
}

/**
 * The bare path of the completion-marker file (#3579).
 * @param {object} proj - Project record.
 * @returns {string}
 */
function markerPath(proj) {
  return path.join(proj.path, '.tangleclaw', 'outage-takeover-completed.json');
}

/**
 * A `killSession` result that PROVES this call did the killing — the
 * exact three-field shape `_killGenuinelyCompleted` requires.
 * @param {number} sessionId
 * @param {object} [o] - Overrides, to build an ambiguous/non-matching shape.
 * @returns {object}
 */
function provenKill(sessionId, o = {}) {
  return { error: null, session: { id: sessionId, status: store.SESSION_STATUS.KILLED, stoppedBy: store.SESSION_STOP_SOURCES.MODEL_SWITCH, ...o } };
}

describe('outage-takeover publishes a real tc.handoff/1 checkpoint (#3579)', () => {
  let tmpDir;
  let projectPath;
  let project;

  const target = () => ({
    getEngineProfile: () => ({
      id: 'fake', name: 'Fake',
      models: { flag: '--model', offered: ['claude-sonnet-5'], roster: { source: 'codex-models-cache' } }
    }),
    readFile: () => JSON.stringify({ fetched_at: new Date().toISOString(), models: [{ slug: 'claude-sonnet-5', display_name: 'Sonnet' }] })
  });

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-outage-handoff-'));
    store._setBasePath(tmpDir);
    store.init();
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-outage-handoff-project-'));
    project = store.projects.create({ name: `proj-${Date.now()}-${Math.random().toString(36).slice(2)}`, path: projectPath });
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });
  });

  it('publishes a current, PUBLISHED checkpoint before killing — readable back by store.handoffs.getPublished', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => { killed = true; return { error: null }; },
      launchSuccessor: () => ({ error: null })
    });

    assert.equal(result.ok, true, result.error);
    assert.equal(killed, true, 'the publish must complete BEFORE the kill, and it did since this result is ok');

    const published = store.handoffs.getPublished(project.id);
    assert.ok(published, 'a real publication exists');
    assert.equal(published.kind, 'checkpoint');
    assert.equal(published.sessionId, session.id);

    const doc = readCurrentDoc(project);
    assert.equal(doc.mode, 'outage-takeover');
    assert.equal(doc.predecessorSessionId, session.id);
    assert.equal(doc.reason, 'test outage');
    assert.equal(typeof doc.capsuleDigest, 'string');
    assert.ok(doc.capsuleDigest.length > 0);
  });

  it('carries requesterProjectId from opts.takeoverEligibility when the takeover was coordinator-requested', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'coordinator takeover',
      takeoverEligibility: { requesterProjectId: 55 }
    }, {
      ...target(),
      killSession: () => ({ error: null }),
      launchSuccessor: () => ({ error: null })
    });
    assert.equal(result.ok, true, result.error);
    const doc = readCurrentDoc(project);
    assert.equal(doc.requesterProjectId, 55);
  });

  it('records null requesterProjectId, not undefined or a throw, when none was given', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'self-triggered'
    }, {
      ...target(),
      killSession: () => ({ error: null }),
      launchSuccessor: () => ({ error: null })
    });
    assert.equal(result.ok, true, result.error);
    const doc = readCurrentDoc(project);
    assert.equal(doc.requesterProjectId, null);
  });

  it('capsuleDigest matches a fresh hash of the bespoke outage-handoff.json\'s actual bytes', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => ({ error: null }),
      launchSuccessor: () => ({ error: null })
    });
    assert.equal(result.ok, true, result.error);
    const doc = readCurrentDoc(project);
    const crypto = require('node:crypto');
    const bytes = fs.readFileSync(path.join(projectPath, '.tangleclaw', 'outage-handoff.json'));
    assert.equal(doc.capsuleDigest, crypto.createHash('sha256').update(bytes).digest('hex'));
  });

  // --- Publisher failure ordering: stage/bind/publish failure -> explicit
  // abandon (where the row's own state permits it) -> kill never proceeds. ---

  it('fails closed (HANDOFF_STAGE_WRITE_FAILED) before killing, when the staged bytes cannot be written', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => { killed = true; return { error: null }; },
      writeStaged: () => { throw new Error('disk full writing staged bytes'); }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'HANDOFF_STAGE_WRITE_FAILED');
    assert.match(result.error, /disk full writing staged bytes/);
    assert.equal(killed, false, 'must not kill the wedged session once the handoff could not even be staged');
    assert.equal(store.handoffs.getPublished(project.id), null);
  });

  it('fails closed (HANDOFF_STAGE_FAILED) before killing, when the staged row cannot be recorded', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => { killed = true; return { error: null }; },
      stageHandoff: () => { throw new Error('sqlite busy'); }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'HANDOFF_STAGE_FAILED');
    assert.match(result.error, /sqlite busy/);
    assert.equal(killed, false);
    assert.equal(store.handoffs.getPublished(project.id), null);
  });

  it('fails closed (HANDOFF_BIND_FAILED) before killing, and abandons the unbound row, when markCheckpointComplete refuses', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => { killed = true; return { error: null }; },
      markCheckpointComplete: () => false
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'HANDOFF_BIND_FAILED');
    assert.equal(killed, false, 'must not kill the wedged session once eligibility could not be bound');
    assert.equal(store.handoffs.getPublished(project.id), null);
  });

  it('fails closed (HANDOFF_PUBLISH_FAILED) before killing, when publishHandoff itself refuses — the eligible row is left staged for reconciliation, not abandoned', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    let publishCalledWithId = null;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => { killed = true; return { error: null }; },
      publishHandoff: (proj, publicationId) => { publishCalledWithId = publicationId; return { published: false, reason: 'a newer publication won the race' }; }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'HANDOFF_PUBLISH_FAILED');
    assert.match(result.error, /a newer publication won the race/);
    assert.equal(killed, false, 'must not kill the wedged session without a durable publication');
    assert.equal(store.handoffs.getPublished(project.id), null);
    // The row is staged and ELIGIBLE (bound succeeded) — store.handoffs.abandon
    // only moves a row with a NULL eligible_at, so it is correctly left as-is
    // for later reconciliation, not destroyed.
    const row = store.handoffs.get(publishCalledWithId);
    assert.equal(row.state, 'staged');
  });

  it('rolls back the bespoke continuity artifacts to their exact pre-attempt state on a publish failure', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => ({ error: null }),
      publishHandoff: () => ({ published: false, reason: 'transient' })
    });
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(path.join(projectPath, '.tangleclaw', 'outage-handoff.json')), false,
      'no stale capsule describing an unpublished attempt should remain');
  });

  it('a capsule-digest read failure does NOT block publication — best effort only, per the function\'s own contract', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => { killed = true; return { error: null }; },
      launchSuccessor: () => ({ error: null }),
      readCapsuleFile: () => { throw new Error('unreadable'); }
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(killed, true);
    const doc = readCurrentDoc(project);
    assert.equal(doc.capsuleDigest, null);
  });

  // #3579 — the completion marker that proves a takeover's kill genuinely
  // completed, never merely that `killSession` returned no error.

  it('writes the completion marker, matching the publication, only once the kill is independently proven to have completed', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => provenKill(session.id),
      launchSuccessor: () => ({ error: null })
    });
    assert.equal(result.ok, true, result.error);
    const marker = JSON.parse(fs.readFileSync(markerPath(project), 'utf8'));
    const published = store.handoffs.getPublished(project.id);
    assert.equal(marker.publicationId, published.publicationId);
    assert.equal(marker.predecessorSessionId, session.id);
    assert.equal(typeof marker.completedAt, 'string');
  });

  it('does NOT write the marker when killSession returns an AMBIGUOUS already-ended result (same session id, but status is not "killed")', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      // Mirrors lib/sessions.js#killSession's own `killedByThisCall: false`
      // branch: `error: null`, but the row shows it ended some other way
      // (a wrap finishing first) before this call ever ran.
      killSession: () => provenKill(session.id, { status: store.SESSION_STATUS.WRAPPED }),
      launchSuccessor: () => ({ error: null })
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(fs.existsSync(markerPath(project)), false);
  });

  it('does NOT write the marker when the returned session row names a DIFFERENT session id', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => provenKill(session.id + 999),
      launchSuccessor: () => ({ error: null })
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(fs.existsSync(markerPath(project)), false);
  });

  it('does NOT write the marker when stoppedBy names a different source (someone/something else\'s kill)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => provenKill(session.id, { stoppedBy: store.SESSION_STOP_SOURCES.API }),
      launchSuccessor: () => ({ error: null })
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(fs.existsSync(markerPath(project)), false);
  });

  it('does NOT write the marker when killSession returns a genuine error — the existing TERMINATE_FAILED path, unchanged', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => ({ error: 'pane would not die' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TERMINATE_FAILED');
    assert.equal(fs.existsSync(markerPath(project)), false);
  });

  it('does NOT write the marker when the publish itself fails — the kill never even runs on this path', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => { throw new Error('must never be called'); },
      publishHandoff: () => ({ published: false, reason: 'transient' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'HANDOFF_PUBLISH_FAILED');
    assert.equal(fs.existsSync(markerPath(project)), false);
  });

  it('a marker-write failure is bounded/logged and does not block the rest of the flow (successor launch still proceeds)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let launched = false;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => provenKill(session.id),
      writeMarker: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); },
      launchSuccessor: () => { launched = true; return { error: null }; }
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(launched, true);
    assert.equal(fs.existsSync(markerPath(project)), false);
  });

  it('end-to-end: lib/launch-preflight-context.js#buildContext reads the marker this module wrote, correctly, after a genuinely proven kill', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      killSession: () => provenKill(session.id),
      launchSuccessor: () => ({ error: null })
    });
    assert.equal(result.ok, true, result.error);
    const published = store.handoffs.getPublished(project.id);
    const ctx = launchPreflightContext.buildContext(project);
    assert.deepEqual(ctx.outageTakeoverCompletion, {
      publicationId: published.publicationId,
      predecessorSessionId: session.id,
      completedAt: ctx.outageTakeoverCompletion.completedAt
    });
    assert.equal(typeof ctx.outageTakeoverCompletion.completedAt, 'string');
  });

  // lib/launch-preflight-context.js#buildContext's own marker parsing:
  // fails closed to null on every kind of absence or defect, never throws.

  describe('buildContext\'s outageTakeoverCompletion parsing fails closed (#3579)', () => {
    function writeMarkerRaw(proj, text) {
      const dir = path.join(proj.path, '.tangleclaw');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'outage-takeover-completed.json'), text);
    }

    it('is null when no marker file exists at all', () => {
      const ctx = launchPreflightContext.buildContext(project);
      assert.equal(ctx.outageTakeoverCompletion, null);
    });

    it('is null for corrupt JSON — never throws', () => {
      writeMarkerRaw(project, 'not valid json {{{');
      const ctx = launchPreflightContext.buildContext(project);
      assert.equal(ctx.outageTakeoverCompletion, null);
    });

    it('is null for valid JSON that is not an object (e.g. a bare array)', () => {
      writeMarkerRaw(project, '[1,2,3]');
      const ctx = launchPreflightContext.buildContext(project);
      assert.equal(ctx.outageTakeoverCompletion, null);
    });

    it('is null when publicationId is missing or empty', () => {
      writeMarkerRaw(project, JSON.stringify({ publicationId: '', predecessorSessionId: 1, completedAt: '2026-11-01T00:00:00Z' }));
      const ctx = launchPreflightContext.buildContext(project);
      assert.equal(ctx.outageTakeoverCompletion, null);
    });

    it('is null when predecessorSessionId is not a positive integer', () => {
      for (const bad of [0, -1, 1.5, 'abc', null]) {
        writeMarkerRaw(project, JSON.stringify({ publicationId: 'pid-1', predecessorSessionId: bad, completedAt: '2026-11-01T00:00:00Z' }));
        const ctx = launchPreflightContext.buildContext(project);
        assert.equal(ctx.outageTakeoverCompletion, null, `predecessorSessionId ${JSON.stringify(bad)} must not validate`);
      }
    });

    it('is null when completedAt is missing or unparseable', () => {
      for (const bad of [undefined, '', 'not a date', 123]) {
        writeMarkerRaw(project, JSON.stringify({ publicationId: 'pid-1', predecessorSessionId: 1, completedAt: bad }));
        const ctx = launchPreflightContext.buildContext(project);
        assert.equal(ctx.outageTakeoverCompletion, null, `completedAt ${JSON.stringify(bad)} must not validate`);
      }
    });

    it('is the exact parsed object for a genuinely well-formed marker', () => {
      writeMarkerRaw(project, JSON.stringify({ publicationId: 'pid-1', predecessorSessionId: 7, completedAt: '2026-11-01T00:00:00Z' }));
      const ctx = launchPreflightContext.buildContext(project);
      assert.deepEqual(ctx.outageTakeoverCompletion, { publicationId: 'pid-1', predecessorSessionId: 7, completedAt: '2026-11-01T00:00:00Z' });
    });
  });
});
