'use strict';

/*
 * #1912, ADR 0020 §5: the bounded background activity observer. The tests
 * drive it with a fake clock and fake captures, so the budget, the round-robin
 * and the freshness contract are asserted exactly rather than timed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { uniqueSessionName } = require('./_tmux-session-names');
const { createTmuxSandbox } = require('./helpers/tmux-sandbox');

const observerMod = require('../lib/activity-observer');
const { createObserver, ACTIVITY, TICK_BUDGET_MS, FRESH_MS, captureAsync } = observerMod;

require('./_tmux-guard').installTmuxGuard();

/**
 * A fake clock and harness.
 * @param {object} opts - Sessions, per-capture cost, verdict function
 * @returns {{obs: object, clock: {t: number}, captured: string[]}}
 */
function harness({ sessions, captureMs = 100, verdict, profile = { busyMarker: 'esc to interrupt' }, capture } = {}) {
  const clock = { t: 1_000_000 };
  const captured = [];
  const obs = createObserver({
    listSessions: () => sessions,
    profileFor: () => profile,
    now: () => clock.t,
    capture: capture || (async (name) => {
      captured.push(name);
      clock.t += captureMs;
      return { lines: [name], cursor: null };
    }),
    assess: verdict || (() => ({ idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 2 }))
  });
  return { obs, clock, captured };
}

const S = (id) => ({ id, engineId: 'claude', tmuxSession: `s${id}`, sessionMode: 'tmux' });

describe('activity observer budget and round-robin (ADR 0020 §5)', () => {
  it('stops starting captures once the tick budget is spent, and resumes there next tick', async () => {
    const sessions = [S(1), S(2), S(3), S(4), S(5)];
    const { obs, captured } = harness({ sessions, captureMs: 1500 });
    const first = await obs.tick();
    assert.deepEqual(first.observed, [1, 2], 'two 1.5 s captures spend the 3 s budget');
    assert.deepEqual(first.skipped, [3, 4, 5]);
    const second = await obs.tick();
    assert.deepEqual(second.observed, [3, 4], 'the next tick starts where the last stopped');
    const third = await obs.tick();
    assert.deepEqual(third.observed, [5, 1]);
    assert.deepEqual(captured, ['s1', 's2', 's3', 's4', 's5', 's1']);
  });

  it('gives each capture only what is left of the tick, so a late capture cannot overrun the budget', async () => {
    const sessions = [S(1), S(2), S(3)];
    const clock = { t: 0 };
    const given = [];
    const obs = createObserver({
      listSessions: () => sessions,
      profileFor: () => ({ busyMarker: 'x' }),
      now: () => clock.t,
      capture: async (_name, timeoutMs) => { given.push(timeoutMs); clock.t += 1300; return { lines: [], cursor: null }; },
      assess: () => ({ idle: false, reason: 'at-prompt', digest: 'd', idleTicks: 1 })
    });
    const r = await obs.tick();
    assert.deepEqual(given, [1000, 1000, 400], 'the third capture gets the 400 ms left of the 3 s budget');
    assert.deepEqual(r.observed, [1, 2, 3]);
  });

  it('never starts a capture after the budget, even one that would be quick', async () => {
    const sessions = [S(1), S(2)];
    const { obs } = harness({ sessions, captureMs: TICK_BUDGET_MS });
    const r = await obs.tick();
    assert.deepEqual(r.observed, [1]);
    assert.deepEqual(r.skipped, [2]);
  });

  it('observes every session within ceil(n / per-tick) ticks: no session starves', async () => {
    const sessions = Array.from({ length: 9 }, (_, i) => S(i + 1));
    const { obs } = harness({ sessions, captureMs: 1000 });
    const seen = new Set();
    for (let k = 0; k < 3; k++) (await obs.tick()).observed.forEach((id) => seen.add(id));
    assert.equal(seen.size, 9, 'with 3 captures per tick, 3 ticks reach all 9');
  });

  it('forgets a session that is no longer live', async () => {
    const sessions = [S(1), S(2)];
    const { obs } = harness({ sessions });
    await obs.tick();
    assert.equal(obs.get(2).activity, ACTIVITY.AT_REST);
    sessions.pop();
    await obs.tick();
    assert.equal(obs.get(2).reason, 'not-observed');
  });
});

// #3514: how long a session's current activity class has held, so a governed
// coordinator takeover can require 15 minutes of rest (or of being unknown)
// rather than one idle snapshot.
describe('activitySince / activityForSeconds (#3514)', () => {
  /** A harness whose verdict is switched by the test between ticks. */
  function switchable() {
    const state = { verdict: { idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 2 }, fail: false };
    const h = harness({
      sessions: [S(1)],
      captureMs: 0,
      verdict: () => state.verdict,
      capture: async (name) => { if (state.fail) throw new Error('tmux gone'); return { lines: [name], cursor: null }; }
    });
    return { ...h, state };
  }
  const BUSY = { idle: false, reason: 'pane-writing', digest: 'x', idleTicks: 0 };
  const REST = { idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 2 };

  it('starts at the first observation of a class and carries over while the class holds', async () => {
    const { obs, clock } = switchable();
    const t0 = clock.t;
    await obs.tick();
    assert.equal(obs.get(1).activitySince, new Date(t0).toISOString());
    assert.equal(obs.get(1).activityForSeconds, 0);
    clock.t += 20000;
    await obs.tick();
    assert.equal(obs.get(1).activitySince, new Date(t0).toISOString(), 'unchanged class keeps its onset');
    assert.equal(obs.get(1).activityForSeconds, 20);
  });

  it('resets on every class change (at-rest to busy and back)', async () => {
    const { obs, clock, state } = switchable();
    await obs.tick();
    clock.t += 10000;
    state.verdict = BUSY;
    await obs.tick();
    const busyAt = clock.t;
    assert.equal(obs.get(1).activity, ACTIVITY.BUSY);
    assert.equal(obs.get(1).activitySince, new Date(busyAt).toISOString());
    clock.t += 10000;
    state.verdict = REST;
    await obs.tick();
    assert.equal(obs.get(1).activitySince, new Date(clock.t).toISOString(), 'back at rest starts a new onset');
  });

  it('a capture failure drops to unknown and resets the onset; recovery resets it again', async () => {
    const { obs, clock, state } = switchable();
    await obs.tick();
    clock.t += 10000;
    state.fail = true;
    await obs.tick();
    assert.equal(obs.get(1).activity, ACTIVITY.UNKNOWN);
    assert.equal(obs.get(1).activitySince, new Date(clock.t).toISOString());
    const failedAt = clock.t;
    clock.t += 10000;
    await obs.tick();
    assert.equal(obs.get(1).activitySince, new Date(failedAt).toISOString(), 'repeated failures keep the unknown onset');
    clock.t += 5000;
    state.fail = false;
    await obs.tick();
    assert.equal(obs.get(1).activity, ACTIVITY.AT_REST);
    assert.equal(obs.get(1).activitySince, new Date(clock.t).toISOString());
  });

  it('a stale observation reports no duration: its unknown is synthetic', async () => {
    const { obs, clock } = switchable();
    await obs.tick();
    clock.t += FRESH_MS + 1;
    const r = obs.get(1);
    assert.equal(r.activity, ACTIVITY.UNKNOWN);
    assert.equal(r.activitySince, null);
    assert.equal(r.activityForSeconds, null);
  });

  it('a restarted observer starts every duration fresh', async () => {
    const first = switchable();
    await first.obs.tick();
    for (let k = 0; k < 60; k++) { first.clock.t += 10000; await first.obs.tick(); }
    assert.equal(first.obs.get(1).activityForSeconds, 600, 'captures 10 s apart are continuous');
    const second = switchable();
    second.clock.t = first.clock.t;
    await second.obs.tick();
    assert.equal(second.obs.get(1).activityForSeconds, 0);
  });

  // PR #3529 R-Gate: same class is not enough — a gap longer than FRESH_MS
  // between captures breaks continuity, so the onset restarts.
  it('a gap longer than FRESH_MS between at-rest captures restarts the onset', async () => {
    const { obs, clock } = switchable();
    await obs.tick();
    clock.t += FRESH_MS;
    await obs.tick();
    assert.equal(obs.get(1).activityForSeconds, FRESH_MS / 1000, 'exactly FRESH_MS apart is still continuous');
    clock.t += FRESH_MS + 1;
    await obs.tick();
    const gapAt = clock.t;
    assert.equal(obs.get(1).activitySince, new Date(gapAt).toISOString(), 'one ms past FRESH_MS restarts it at the new capture');
    assert.equal(obs.get(1).activityForSeconds, 0);
  });

  it('leaves every existing field unchanged', async () => {
    const { obs } = switchable();
    await obs.tick();
    const r = obs.get(1);
    for (const k of ['activity', 'reason', 'observedAt', 'ageSeconds', 'provenance', 'modelRetirementSuspected', 'modelRetirementMatch']) {
      assert.ok(k in r, k);
    }
    assert.equal(r.activity, ACTIVITY.AT_REST);
    assert.equal(r.reason, 'at-rest');
  });
});

describe('activity observer freshness and failure (ADR 0020 §5)', () => {
  it('one failed assessment reads unknown for that session and does not stall the rest of the tick', async () => {
    const { obs } = harness({
      sessions: [S(1), S(2), S(3)],
      verdict: (o) => { if (o.lines[0] === 's2') throw new Error('bad pane'); return { idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 2 }; }
    });
    const r = await obs.tick();
    assert.deepEqual(r.observed, [1, 2, 3], 'the rotation advanced past the failure');
    assert.equal(obs.get(2).reason, 'assess-failed');
    assert.equal(obs.get(3).activity, ACTIVITY.AT_REST);
  });

  it('a never-observed session is unknown', () => {
    const { obs } = harness({ sessions: [] });
    assert.deepEqual(obs.get(42), {
      activity: 'unknown', reason: 'not-observed', observedAt: null, ageSeconds: null, provenance: 'engine-observed',
      modelRetirementSuspected: false, modelRetirementMatch: null, startupDialogCode: null,
      activitySince: null, activityForSeconds: null
    });
  });

  it('an observation older than 30 s reads as unknown, and reports its age', async () => {
    const { obs, clock } = harness({ sessions: [S(1)] });
    await obs.tick();
    assert.equal(obs.get(1).activity, ACTIVITY.AT_REST);
    clock.t += FRESH_MS;
    assert.equal(obs.get(1).activity, ACTIVITY.AT_REST, 'exactly 30 s is still fresh');
    clock.t += 1;
    const stale = obs.get(1);
    assert.equal(stale.activity, ACTIVITY.UNKNOWN);
    assert.equal(stale.reason, 'stale-observation');
    assert.equal(stale.ageSeconds, 30);
    assert.equal(stale.provenance, 'engine-observed');
  });

  it('an engine with no wake profile is unknown, and its pane is never captured', async () => {
    const { obs, captured } = harness({ sessions: [S(1)], profile: null });
    await obs.tick();
    assert.equal(obs.get(1).activity, ACTIVITY.UNKNOWN);
    assert.equal(obs.get(1).reason, 'no-wake-profile');
    assert.deepEqual(captured, []);
  });

  it('a session that is not a tmux pane is unknown and never captured', async () => {
    const { obs, captured } = harness({ sessions: [{ ...S(1), sessionMode: 'webui' }] });
    await obs.tick();
    assert.equal(obs.get(1).reason, 'not-a-tmux-pane');
    assert.deepEqual(captured, []);
  });

  it('a capture that times out or fails is unknown, never a guess', async () => {
    const timeout = harness({
      sessions: [S(1)],
      capture: async () => { throw Object.assign(new Error('slow'), { tcTimedOut: true }); }
    });
    await timeout.obs.tick();
    assert.equal(timeout.obs.get(1).activity, ACTIVITY.UNKNOWN);
    assert.equal(timeout.obs.get(1).reason, 'capture-timeout');

    const failed = harness({ sessions: [S(1)], capture: async () => { throw new Error('gone'); } });
    await failed.obs.tick();
    assert.equal(failed.obs.get(1).reason, 'capture-failed');
  });
});

describe('detectModelRetirementFailure (#3440, whole-line grammars #4421)', () => {
  const { detectModelRetirementFailure, MODEL_RETIREMENT_PATTERNS } = observerMod;
  const suspected = (line) => detectModelRetirementFailure([line]).suspected;

  it('is not suspected for ordinary pane text', () => {
    assert.deepEqual(detectModelRetirementFailure(['> ', 'Thinking…', 'Wrote 3 files.']), { suspected: false, match: null });
  });

  it('matches an "unknown model key" refusal', () => {
    const result = detectModelRetirementFailure(['Error: unknown model key "argon"']);
    assert.equal(result.suspected, true);
    assert.equal(result.match, 'Error: unknown model key "argon"');
  });

  it('matches a "model not found" refusal', () => {
    const result = detectModelRetirementFailure(['model not found: gemini-pro-orchestrator-argon']);
    assert.equal(result.suspected, true);
  });

  it('matches a MODEL_PLACEHOLDER_* sentinel', () => {
    const result = detectModelRetirementFailure(['code: MODEL_PLACEHOLDER_RETIRED']);
    assert.equal(result.suspected, true);
    assert.match(result.match, /MODEL_PLACEHOLDER_RETIRED/);
  });

  it('matches the words deprecated, retired and sunset, case-insensitively', () => {
    assert.equal(detectModelRetirementFailure(['This model has been DEPRECATED.']).suspected, true);
    assert.equal(detectModelRetirementFailure(['model retired on 2026-11-30']).suspected, true);
    assert.equal(detectModelRetirementFailure(['sunset notice: argon']).suspected, true);
  });

  it('requires a whole word, so a longer word merely containing one as a substring does not match', () => {
    // "unretired" has no word boundary before "retired" (a word character
    // on both sides of that join), so the \b-bounded pattern must not fire.
    assert.equal(detectModelRetirementFailure(['the flag is unretired now']).suspected, false);
  });

  it('returns the first matching line when several lines are captured', () => {
    const result = detectModelRetirementFailure(['ordinary line', 'model not found: x', 'deprecated: y']);
    assert.equal(result.match, 'model not found: x');
  });

  it('is not suspected for non-array input', () => {
    assert.deepEqual(detectModelRetirementFailure(null), { suspected: false, match: null });
    assert.deepEqual(detectModelRetirementFailure(undefined), { suspected: false, match: null });
  });

  it('exports one pattern per documented signature', () => {
    assert.equal(MODEL_RETIREMENT_PATTERNS.length, 4);
  });

  // #4421 — the engine's and the launch path's own exact notices stay recognized.
  it('matches the engine refusal sentence with its replacement, exactly as lib/engine-models.js prints it', () => {
    const line = 'This model has been retired. Use "replacement-id" instead.';
    assert.deepEqual(detectModelRetirementFailure([line]), { suspected: true, match: line });
    assert.equal(suspected('⎿  This model has been retired. Use "replacement-id" instead.'), true);
  });

  it('matches the launch refusal sentence exactly as lib/sessions.js prints it, dated or not', () => {
    assert.equal(suspected('Model "example-id" has been retired on 2026-11-30. Suggested replacement: "next-id".'), true);
    assert.equal(suspected('Model "example-id" has been retired. Suggested replacement: "next-id".'), true);
  });

  it('matches a tight one-line error form where the model itself is the subject', () => {
    assert.equal(suspected('API Error: 404 the model "example-id" is deprecated'), true);
    assert.equal(suspected('Error: model "example-id" was sunset'), true);
    assert.equal(suspected("  Error: unknown model key 'example-id'"), true);
  });

  it('accepts only horizontal whitespace, a ⎿ marker, Error:, API Error: or code: in front of the message', () => {
    assert.equal(suspected('\tmodel not found: x  '), true);
    assert.equal(suspected('⎿ model not found: x'), true);
    assert.equal(suspected('  MODEL_PLACEHOLDER_X '), true);
    assert.equal(suspected('⏺ model not found: x'), false);
    assert.equal(suspected('>> model not found: x'), false);
  });

  it('treats a trailing period as the only closing punctuation it accepts', () => {
    assert.equal(suspected('model not found: x.'), true);
    assert.equal(suspected('sunset notice: argon.'), true);
    assert.equal(suspected('This model has been retired. Use "x" instead'), false, 'the exact engine form keeps its final period');
    assert.equal(suspected('This model has been retired. Suggested replacement: "x".'), false, 'the tail of the other source form');
    assert.equal(suspected('Model "x" has been retired. Use "y" instead.'), false, 'the tail of the other source form');
  });

  // #4421 — the issue's own examples: ordinary assistant prose on a healthy pane.
  it('is not suspected for the prose the issue observed', () => {
    assert.equal(suspected('⏺ I checked the roster and that session then retired, so the lane went quiet'), false);
    assert.equal(suspected('that session then retired'), false);
    assert.equal(suspected('in a retired session the queue row stays as it was'), false);
  });

  it('is not suspected for a quoted or Markdown-quoted report of a refusal, in any family', () => {
    assert.equal(suspected('> Error: unknown model key "argon"'), false);
    assert.equal(suspected('\x60model not found: argon\x60'), false);
    assert.equal(suspected('⏺ The pane said "code: MODEL_PLACEHOLDER_RETIRED"'), false);
    assert.equal(suspected('⏺ It printed "This model has been retired. Use "x" instead." so I switched'), false);
    assert.equal(suspected('"sunset notice: argon" is the legacy label'), false);
    assert.equal(suspected('> This model has been retired?'), false);
  });

  it('reads a quoted model key as an argument, never a quoted sentence as a notice', () => {
    assert.equal(suspected('Error: unknown model key "argon"'), true);
    assert.equal(suspected('For example, "model not found: x" would mean the key is gone'), false);
  });

  it('is not suspected for a model key or the state words inside prose', () => {
    assert.equal(suspected('I restored the retired model claude-example in the config and relaunched'), false);
    assert.equal(suspected('I fixed the error about the retired model'), false);
    assert.equal(suspected('Deprecated: this helper will be removed in v7'), false);
    assert.equal(suspected('sunset over the bay, then I wrote the test'), false);
  });

  it('is not suspected for a negation or a bare word standing where an adverb could', () => {
    assert.equal(suspected('The model has not been retired; the roster still lists it'), false);
    assert.equal(suspected('This model never was retired'), false);
    assert.equal(suspected('model not found yesterday'), false);
    assert.equal(suspected('unknown model key yesterday'), false);
  });

  it('is not suspected for an unrelated error, alone or followed by prose', () => {
    assert.equal(suspected("Error: ENOENT: no such file or directory, open 'x'"), false);
    assert.equal(suspected('API /api/v6/kaizen/pings: Too many friction pings (429)'), false);
    assert.equal(suspected('Error: the roster call failed, so the retired model stays'), false);
  });

  it('is not suspected for a notice label other than the legacy sunset one', () => {
    assert.equal(suspected('deprecation notice: argon'), false);
    assert.equal(suspected('retirement notice: argon'), false);
    assert.equal(suspected('Model-retirement notice: example-id'), false);
  });

  it('requires the sentinel to be nonempty, uppercase and the whole message', () => {
    assert.equal(suspected('MODEL_PLACEHOLDER_'), false);
    assert.equal(suspected('model_placeholder_retired'), false);
    assert.equal(suspected('xMODEL_PLACEHOLDER_RETIRED'), false);
    assert.equal(suspected('MODEL_PLACEHOLDER_RETIRED trailing words'), false);
  });

  it('is not suspected for a long near miss that carries a notice and more', () => {
    assert.equal(suspected('This model has been retired. Use "x" instead. Then I reran the tests and everything passed, so the roster was the problem'), false);
    assert.equal(suspected('⏺ Earlier the model list was refreshed; the lane has been quiet since then, and nothing was retired on our side, so I left the roster alone and moved on to the next queue row without changing anything else in the configuration'), false);
    assert.equal(suspected('model retired on 2026-11-30 because the vendor said so and the roster still listed it the next morning'), false);
    assert.equal(suspected('This model has been retired for a while now in my opinion'), false);
    assert.equal(suspected('sunset notice: argon and others'), false);
    assert.equal(suspected('model not found in the roster list after the refresh'), false);
  });

  it('does not join rows, so a notice wrapped across two pane rows matches on neither', () => {
    assert.deepEqual(detectModelRetirementFailure(['This model has been', 'retired. Use "x" instead.']), { suspected: false, match: null });
  });

  it('returns the first accepted line, trimmed, after a rejected prose row', () => {
    const result = detectModelRetirementFailure(['⏺ I noticed the lane was in a retired session', '  Error: unknown model key "argon"  ']);
    assert.deepEqual(result, { suspected: true, match: 'Error: unknown model key "argon"' });
  });

  it('ignores non-string entries and gives the same answer on repeated calls', () => {
    const lines = [null, 42, { text: 'model not found: x' }, undefined, 'model not found: x'];
    const first = detectModelRetirementFailure(lines);
    assert.deepEqual(first, { suspected: true, match: 'model not found: x' });
    assert.deepEqual(detectModelRetirementFailure(lines), first);
    assert.deepEqual(detectModelRetirementFailure([]), { suspected: false, match: null });
    assert.deepEqual(detectModelRetirementFailure('model not found: x'), { suspected: false, match: null });
  });

  it('keeps the fixed phrases literal: a doubled space or a tab inside one is not the refusal', () => {
    assert.equal(suspected('unknown  model key "argon"'), false);
    assert.equal(suspected('model\tnot found: x'), false);
    assert.equal(suspected('This  model has been retired.'), false);
  });

  it('accepts a dotted model key and refuses trailing punctuation beyond one period', () => {
    assert.equal(suspected('model not found: gpt-4.1-mini'), true);
    assert.equal(suspected('sunset notice: example.model.v2'), true);
    assert.equal(suspected('Error: unknown model key "vendor/model.v2:latest"'), true);
    assert.equal(suspected('model not found: x.'), true);
    assert.equal(suspected('model not found: x..'), false);
    assert.equal(suspected('sunset notice: argon...'), false);
  });

  it('accepts a status code only after API Error:', () => {
    assert.equal(suspected('API Error: 404 model not found: x'), true);
    assert.equal(suspected('API Error: model not found: x'), true);
    assert.equal(suspected('Error: 404 model not found: x'), false);
  });

  it('exports stateless patterns: RegExp objects with no global or sticky flag', () => {
    for (const pattern of MODEL_RETIREMENT_PATTERNS) {
      assert.ok(pattern instanceof RegExp);
      assert.equal(pattern.global, false);
      assert.equal(pattern.sticky, false);
    }
  });
});

describe('model-retirement detection wired into tick()/get() (#3440)', () => {
  it('surfaces modelRetirementSuspected/Match on the session record after a capture that shows the signature', async () => {
    const { obs } = harness({
      sessions: [S(1)],
      capture: async () => ({ lines: ['> ', 'Error: model not found: argon'], cursor: null })
    });
    await obs.tick();
    const rec = obs.get(1);
    assert.equal(rec.modelRetirementSuspected, true);
    assert.equal(rec.modelRetirementMatch, 'Error: model not found: argon');
  });

  it('reads false/null for an ordinary capture', async () => {
    const { obs } = harness({ sessions: [S(1)] });
    await obs.tick();
    const rec = obs.get(1);
    assert.equal(rec.modelRetirementSuspected, false);
    assert.equal(rec.modelRetirementMatch, null);
  });

  it('blanks the retirement signal once the observation goes stale, same as activity', async () => {
    const { obs, clock } = harness({
      sessions: [S(1)],
      capture: async () => ({ lines: ['model not found: argon'], cursor: null })
    });
    await obs.tick();
    assert.equal(obs.get(1).modelRetirementSuspected, true);
    clock.t += FRESH_MS + 1;
    const stale = obs.get(1);
    assert.equal(stale.modelRetirementSuspected, false);
    assert.equal(stale.modelRetirementMatch, null);
  });

  it('does not surface a retirement signal for a session that was never captured (no profile)', async () => {
    const { obs } = harness({ sessions: [S(1)], profile: null });
    await obs.tick();
    const rec = obs.get(1);
    assert.equal(rec.modelRetirementSuspected, false);
    assert.equal(rec.modelRetirementMatch, null);
  });

  // #4421 — the issue's scenario end to end: prose on a healthy pane reads false/null.
  it('reads false/null when the capture holds only the prose the issue observed', async () => {
    const { obs } = harness({
      sessions: [S(1)],
      capture: async () => ({ lines: ['⏺ I checked the roster and that session then retired, so the lane went quiet', 'in a retired session the queue row stays as it was', '> '], cursor: null })
    });
    await obs.tick();
    const rec = obs.get(1);
    assert.equal(rec.modelRetirementSuspected, false);
    assert.equal(rec.modelRetirementMatch, null);
  });

  it('propagates the refusal line, trimmed, past a rejected prose row', async () => {
    const { obs } = harness({
      sessions: [S(1)],
      capture: async () => ({ lines: ['⏺ the lane was in a retired session', '  Error: unknown model key "argon"'], cursor: null })
    });
    await obs.tick();
    const rec = obs.get(1);
    assert.equal(rec.modelRetirementSuspected, true);
    assert.equal(rec.modelRetirementMatch, 'Error: unknown model key "argon"');
  });

  it('clears the signal on the next capture once the refusal is gone (true → clean)', async () => {
    const frames = [['Error: model not found: argon'], ['> ', 'Wrote 3 files.']];
    const { obs } = harness({ sessions: [S(1)], capture: async () => ({ lines: frames.shift() || ['> '], cursor: null }) });
    await obs.tick();
    assert.equal(obs.get(1).modelRetirementSuspected, true);
    await obs.tick();
    const rec = obs.get(1);
    assert.equal(rec.modelRetirementSuspected, false);
    assert.equal(rec.modelRetirementMatch, null);
  });
});

describe('model-retirement signal as its consumers read it, from real observer output (#4421)', () => {
  // The consumers' own suites set the flag on fake observers; these drive the
  // real tick()/get() record into them, so a prose capture must reach neither
  // the terminal takeover path nor an unattended seat recovery, and a genuine
  // refusal must reach both. No session, store, tmux or model switch is touched:
  // the store, the sessions library and the recovery are injected doubles.
  const PROSE = ['⏺ I checked the roster and that session then retired, so the lane went quiet', 'in a retired session the queue row stays as it was'];
  const REFUSAL = ['> ', 'Error: unknown model key "argon"'];
  let modelSwitch;
  let adminSeats;
  before(() => {
    modelSwitch = require('../lib/model-switch');
    adminSeats = require('../lib/admin-utility-seats');
  });

  /**
   * One observed session on a fresh, known at-rest activity, as get() reports it.
   * @param {string[]} lines - The captured pane lines
   * @returns {Promise<{obs: object, observation: object, nowMs: number}>}
   */
  async function observed(lines) {
    const { obs, clock } = harness({ sessions: [S(1)], capture: async () => ({ lines, cursor: null }) });
    await obs.tick();
    const observation = obs.get(1);
    assert.equal(observation.activity, ACTIVITY.AT_REST, 'a fresh, known activity on both controls');
    assert.notEqual(observation.observedAt, null);
    assert.equal(observation.ageSeconds, 0);
    return { obs, observation, nowMs: clock.t };
  }

  /**
   * Takeover evidence for a launch that is READY with a current receipt.
   * @param {object} observation - The observer's get() record
   * @param {number} nowMs - Clock
   * @returns {object}
   */
  const readyEvidence = (observation, nowMs) => ({
    nowMs,
    readinessState: 'ready',
    readinessBlocker: null,
    readyAt: new Date(nowMs - 60_000).toISOString(),
    notReadySince: null,
    launchStartedAt: new Date(nowMs - 120_000).toISOString(),
    receipt: { current: true, staleSince: null, staleReason: null },
    observation
  });

  it('a prose capture leaves a READY launch with a current receipt healthy and not eligible for takeover', async () => {
    const { observation, nowMs } = await observed(PROSE);
    assert.equal(observation.modelRetirementSuspected, false);
    const verdict = modelSwitch.assessTakeoverEligibility(readyEvidence(observation, nowMs));
    assert.equal(verdict.eligible, false);
    assert.equal(verdict.healthy, true);
    assert.equal(verdict.path, null);
  });

  it('a genuine refusal makes the same launch eligible on the terminal-error-loop path', async () => {
    const { observation, nowMs } = await observed(REFUSAL);
    assert.equal(observation.modelRetirementSuspected, true);
    const verdict = modelSwitch.assessTakeoverEligibility(readyEvidence(observation, nowMs));
    assert.equal(verdict.eligible, true);
    assert.equal(verdict.healthy, false);
    assert.equal(verdict.path, 'terminal-error-loop');
  });

  /**
   * Run the unattended seat check against one isolated fake seat with a live
   * session whose id the harness observes, every lifecycle call replaced.
   * @param {object} obs - The real observer
   * @returns {Promise<{seat: object, results: object, calls: Array<{name: string, observer: object}>}>}
   */
  async function seatCheck(obs) {
    const seat = adminSeats.ADMIN_UTILITY_SEAT_DEFS[0];
    const calls = [];
    const results = await adminSeats.checkAndRecoverUtilitySeats({
      observer: obs,
      store: { projects: { getByName: (name) => (name === seat.name ? { id: 1, name } : null) }, engines: { get: () => null } },
      sessionsLib: { getSessionStatus: (name) => (name === seat.name ? { active: true, sessionId: 1 } : null) },
      modelSwitch: { attemptModelRetirementRecovery: (name, deps) => { calls.push({ name, observer: deps.observer }); return Promise.resolve({ ok: true, to: 'replacement-id' }); } }
    });
    return { seat, results, calls };
  }

  it('a prose capture starts no unattended seat recovery', async () => {
    const { obs } = await observed(PROSE);
    const { seat, results, calls } = await seatCheck(obs);
    assert.equal(calls.length, 0);
    assert.equal(results[seat.key], null);
    for (const def of adminSeats.ADMIN_UTILITY_SEAT_DEFS) assert.equal(results[def.key], null);
  });

  it('a genuine refusal starts exactly one recovery for that seat, through the injected recovery', async () => {
    const { obs } = await observed(REFUSAL);
    const { seat, results, calls } = await seatCheck(obs);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, seat.name);
    assert.equal(calls[0].observer, obs);
    assert.deepEqual(results[seat.key], { ok: true, to: 'replacement-id' });
    for (const def of adminSeats.ADMIN_UTILITY_SEAT_DEFS.slice(1)) assert.equal(results[def.key], null);
  });
});

describe('activity observer classification: the strict at-rest gate (ADR 0020 §5)', () => {
  const classify = async (verdict) => {
    const { obs } = harness({ sessions: [S(1)], verdict: () => verdict });
    await obs.tick();
    return obs.get(1).activity;
  };

  it('a turn in flight, running agents or a moving pane is busy', async () => {
    for (const reason of ['turn-in-flight', 'agents-running', 'pane-writing']) {
      assert.equal(await classify({ idle: false, reason, digest: 'd', idleTicks: 0 }), ACTIVITY.BUSY, reason);
    }
  });

  it('a filled composer, a dialog, a missing at-rest marker or a first unconfirmed observation is not-at-rest', async () => {
    // A missing at-rest marker is what a permission prompt, a menu or a resting
    // Codex pane shows: rest is not established, but no turn is in flight.
    for (const reason of ['composer-has-input', 'no-prompt', 'not-at-rest', 'at-prompt']) {
      assert.equal(await classify({ idle: false, reason, digest: 'd', idleTicks: 1 }), ACTIVITY.NOT_AT_REST, reason);
    }
  });

  it('asks the wake assessment for the strictest form: typeable, two stable observations', async () => {
    let asked;
    const { obs } = harness({ sessions: [S(1)], verdict: (o) => { asked = o; return { idle: false, reason: 'at-prompt', digest: 'x', idleTicks: 1 }; } });
    await obs.tick();
    assert.equal(asked.mustBeTypeable, true);
    assert.equal(asked.ticksRequired, 2);
    assert.equal(asked.prevDigest, undefined, 'the first observation has no previous digest');
    await obs.tick();
    assert.equal(asked.prevDigest, 'x', 'the second carries the first digest forward');
    assert.equal(asked.idleTicks, 1);
  });

  it('through the real wake assessment: a busy marker is busy, and one resting observation is not yet at rest', async () => {
    const os = require('node:os');
    const store = require('../lib/store');
    const medusaWake = require('../lib/medusa-wake');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-observer-profile-'));
    store._setBasePath(tmp);
    store.init();
    const profile = medusaWake.ENGINE_WAKE_PROFILES.claude;
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.ok(profile && profile.busyMarker, 'the claude engine has a wake profile');
    const run = async (lines, ticks) => {
      const { obs } = harness({
        sessions: [S(1)], profile,
        capture: async () => ({ lines, cursor: null }),
        verdict: (o) => medusaWake.assessSessionIdle(o)
      });
      for (let k = 0; k < ticks; k++) await obs.tick();
      return obs.get(1).activity;
    };
    assert.equal(await run(['working...', `✻ Thinking… (${profile.busyMarker})`, '>'], 1), ACTIVITY.BUSY);
    assert.notEqual(await run(['done.', '>'], 1), ACTIVITY.AT_REST, 'one observation never establishes rest');
  });
});

describe('reading the observer never captures (ADR 0020 §10)', () => {
  it('get() answers from memory: no capture, however often it is called', async () => {
    let captures = 0;
    const { obs } = harness({ sessions: [S(1)], capture: async () => { captures++; return { lines: [], cursor: null }; } });
    await obs.tick();
    const after = captures;
    for (let k = 0; k < 50; k++) { obs.get(1); obs.get(2); }
    assert.equal(captures, after);
  });
});

describe('busy reasons are the wake assessment\'s own (ADR 0020 §5)', () => {
  const medusaWake = require('../lib/medusa-wake');

  it('the observer\'s busy set is built from the exported reason names, and excludes not-at-rest', () => {
    const R = medusaWake.ACTIVITY_REASONS;
    assert.deepEqual([...observerMod.BUSY_REASONS].sort(), [R.AGENTS_RUNNING, R.PANE_WRITING, R.TURN_IN_FLIGHT].sort());
    assert.ok(!observerMod.BUSY_REASONS.has(R.NOT_AT_REST));
  });

  it('the real assessment returns those names for a busy marker and for a running agent fleet', () => {
    const profile = { busyMarker: 'esc to interrupt' };
    const R = medusaWake.ACTIVITY_REASONS;
    assert.equal(medusaWake._assessActivity('✻ Working (esc to interrupt)', profile).reason, R.TURN_IN_FLIGHT);
    assert.equal(medusaWake._assessActivity('  ◯ reviewer running tests', profile).reason, R.AGENTS_RUNNING);
    assert.equal(medusaWake._assessActivity('done', { ...profile, idleMarker: '? for shortcuts' }).reason, R.NOT_AT_REST);

    // A moving transcript: the same idle-looking pane with a different digest.
    const moved = medusaWake.assessSessionIdle({ lines: ['new output'], profile, prevDigest: 'an-older-digest', mustBeTypeable: false });
    assert.equal(moved.reason, R.PANE_WRITING);
  });
});

// #3568: a fleet lane's own interactive `AskUserQuestion` selector left
// `tc sessions` reading generic `not-at-rest (no-prompt)` with no alert
// (Kaizen finding, v6.8.6) -- the real failure mode is the FULL get() path,
// not just `_assessPane`'s own return value, so this drives the real
// `assessSessionIdle` through `tick()`/`get()` exactly as production does.
describe('waiting-operator-prompt is surfaced through get(), not silently read as no-prompt (#3568)', () => {
  const medusaWake = require('../lib/medusa-wake');

  it('a captured AskUserQuestion menu reads as NOT_AT_REST with the explicit reason, through the real assessment', async () => {
    const profile = medusaWake.ENGINE_WAKE_PROFILES.claude;
    const menuLines = [
      ' Pick one:',
      ' ❯ 1. Option A',
      '   2. Option B',
      '',
      'Enter to select · navigate · Esc to cancel'
    ];
    const { obs } = harness({
      sessions: [S(1)],
      profile,
      capture: async () => ({ lines: menuLines, cursor: null }),
      verdict: (o) => medusaWake.assessSessionIdle({ lines: o.lines, profile: o.profile, mustBeTypeable: true })
    });
    await obs.tick();
    const r = obs.get(1);
    assert.equal(r.activity, ACTIVITY.NOT_AT_REST, 'not busy -- nothing is running, a human has to act');
    assert.equal(r.reason, 'waiting-operator-prompt');
  });

  it('an ordinary dialog/scroll with no AskUserQuestion footer still reads generic no-prompt', async () => {
    const profile = medusaWake.ENGINE_WAKE_PROFILES.claude;
    const { obs } = harness({
      sessions: [S(1)],
      profile,
      capture: async () => ({ lines: ['some unrelated dialog text'], cursor: null }),
      verdict: (o) => medusaWake.assessSessionIdle({ lines: o.lines, profile: o.profile, mustBeTypeable: true })
    });
    await obs.tick();
    assert.equal(obs.get(1).reason, 'no-prompt');
  });
});

// #3845: a startup dialog draws its selected option with the composer's own
// glyph, so the wake assessment can only say "not safe to type". These drive
// the REAL assessment and the REAL startup-dialog classifier over captured
// frames; only the engine profile lookup is injected.
describe('a confirmed startup dialog is named, and never reads as rest (#3845)', () => {
  const medusaWake = require('../lib/medusa-wake');
  const { CLAUDE, WAKE, TRUST_DIALOG, COMPOSER, QUOTING_SESSION, SUGGESTION_CURSOR } = require('./_startup-dialog-fixtures');
  const startupDialog = require('../lib/startup-dialog');
  // The profile's own declaration and measured prompt are used; the store is not.
  const seams = { ...startupDialog._internal };
  before(() => {
    startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
    startupDialog._internal.engineProfiles = () => [CLAUDE];
    startupDialog.reset();
  });
  after(() => {
    Object.assign(startupDialog._internal, seams);
    startupDialog.reset();
  });

  /** The frame exactly as #3845 reports it. */
  const ISSUE_FRAME = [
    ' Trust this folder?',
    ' /Users/someone/Projects/Lane',
    ' Files here can run code without asking. Learn more',
    ' ❯ No, exit',
    '   Yes, I trust this folder'
  ];
  /** Where the cursor may sit on the dialog; each gives the assessment a different refusal. */
  const CURSORS = {
    'on the glyph': { visible: true, x: 1, y: 3, line: ' ❯ No, exit' },
    'after the glyph': { visible: true, x: 3, y: 3, line: ' ❯ No, exit' },
    unknown: null
  };

  /**
   * Observe one pane through the real assessment.
   * @param {string[]} lines - The frame
   * @param {object} [opts] - `cursor`, `ticks`, or an `engineProfileFor` override
   * @returns {Promise<{obs: object, clock: object}>}
   */
  async function watch(lines, { cursor = null, ticks = 3, engineProfileFor = () => CLAUDE } = {}) {
    const clock = { t: 1_000_000 };
    const obs = createObserver({
      listSessions: () => [S(1)],
      profileFor: () => WAKE,
      engineProfileFor,
      checkRuleReceipts: async () => {},
      now: () => clock.t,
      capture: async () => ({ lines, cursor }),
      assess: (o) => medusaWake.assessSessionIdle(o)
    });
    for (let k = 0; k < ticks; k++) { clock.t += 10000; await obs.tick(); }
    return { obs, clock };
  }

  for (const [where, cursor] of Object.entries(CURSORS)) {
    it(`names Claude's folder-trust dialog with the cursor ${where}: not-at-rest, startup-dialog, trust_required`, async () => {
      const { obs } = await watch(ISSUE_FRAME, { cursor });
      const r = obs.get(1);
      assert.equal(r.activity, ACTIVITY.NOT_AT_REST);
      assert.equal(r.reason, 'startup-dialog');
      assert.equal(r.startupDialogCode, 'trust_required');
    });
  }

  it('names the taller measured trust dialog, styling included', async () => {
    const { obs } = await watch([...TRUST_DIALOG]);
    const r = obs.get(1);
    assert.equal(r.activity, ACTIVITY.NOT_AT_REST);
    assert.equal(r.reason, 'startup-dialog');
    assert.equal(r.startupDialogCode, 'trust_required');
  });

  it('names the bypass-permissions confirmation by its own declared code', async () => {
    const { obs } = await watch([
      ' WARNING: Claude Code running in Bypass Permissions mode', '', ' ❯ No, exit', '   Yes, I accept', '', ' Enter to confirm · Esc to cancel'
    ]);
    const r = obs.get(1);
    assert.equal(r.activity, ACTIVITY.NOT_AT_REST);
    assert.equal(r.startupDialogCode, 'bypass_permissions_confirm');
  });

  it('names nothing for a partial frame, and keeps the assessment\'s own reason', async () => {
    const lines = [' Trust this folder?', ' ❯ No, exit'];
    const { dialogs, wake } = startupDialog.resolve(CLAUDE);
    assert.equal(startupDialog.classify(lines, dialogs, wake, null).state, 'partial', 'the frame is the partial case');
    const { obs } = await watch(lines);
    const r = obs.get(1);
    assert.equal(r.activity, ACTIVITY.NOT_AT_REST);
    assert.notEqual(r.reason, 'startup-dialog');
    assert.equal(r.startupDialogCode, null);
  });

  it('names nothing on a resting composer, nor in a session that only quotes the dialog', async () => {
    const resting = await watch([...COMPOSER], { cursor: SUGGESTION_CURSOR });
    assert.equal(resting.obs.get(1).startupDialogCode, null);
    const quoting = await watch([...QUOTING_SESSION]);
    assert.equal(quoting.obs.get(1).startupDialogCode, null);
    assert.notEqual(quoting.obs.get(1).reason, 'startup-dialog');
  });

  it('a pane that is busy stays busy, whatever dialog text it shows', async () => {
    const { obs } = await watch([...ISSUE_FRAME, `✻ Working (${WAKE.busyMarker})`]);
    const r = obs.get(1);
    assert.equal(r.activity, ACTIVITY.BUSY);
    assert.notEqual(r.reason, 'startup-dialog');
    assert.equal(r.startupDialogCode, null);
  });

  it('the code goes stale with the record, and a never-observed session has none', async () => {
    const { obs, clock } = await watch(ISSUE_FRAME);
    assert.equal(obs.get(1, clock.t + FRESH_MS).startupDialogCode, 'trust_required', 'exactly FRESH_MS old is still fresh');
    const stale = obs.get(1, clock.t + FRESH_MS + 1);
    assert.equal(stale.activity, ACTIVITY.UNKNOWN);
    assert.equal(stale.reason, 'stale-observation');
    assert.equal(stale.startupDialogCode, null);
    assert.equal(obs.get(2).startupDialogCode, null);
  });

  it('a profile that cannot be read names no dialog and leaves the observation standing', async () => {
    const { obs } = await watch(ISSUE_FRAME, { engineProfileFor: () => { throw new Error('profile store closed'); } });
    const r = obs.get(1);
    assert.equal(r.activity, ACTIVITY.NOT_AT_REST, 'never unknown: unknown would lift the takeover veto');
    assert.notEqual(r.reason, 'startup-dialog');
    assert.equal(r.startupDialogCode, null);
  });

  it('by default the profile comes from the store, by the session\'s engine id', async () => {
    const store = require('../lib/store');
    const realGet = store.engines.get;
    const asked = [];
    store.engines.get = (id) => { asked.push(id); return id === 'claude' ? CLAUDE : null; };
    try {
      const real = createObserver({
        listSessions: () => [S(1)], profileFor: () => WAKE, checkRuleReceipts: async () => {},
        now: () => 1_000_000, capture: async () => ({ lines: ISSUE_FRAME, cursor: null }),
        assess: () => ({ idle: false, reason: 'no-prompt', digest: 'd', idleTicks: 0 })
      });
      await real.tick();
      assert.equal(real.get(1).startupDialogCode, 'trust_required');
      assert.ok(asked.length > 0 && asked.every((id) => id === 'claude'));
    } finally {
      store.engines.get = realGet;
    }
  });
});

describe('activity observer scope (ADR 0020 §5, §8)', () => {
  // Code only: the module's comments explain what it deliberately does NOT do,
  // and naming those things there is not doing them.
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'activity-observer.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

  it('reads no mail and no inbox state: it observes independently of the switchboard', () => {
    assert.doesNotMatch(src, /medusa\/messages|inbox|unread|listOpenForRecipient|medusaExchanges/);
  });

  it('never derives workload or clearance from pane text', () => {
    assert.doesNotMatch(src, /SAFE TO CLEAR|DO NOT CLEAR|safe-to-clear|do-not-clear|clearance/);
  });

  it('uses no synchronous child process', () => {
    assert.doesNotMatch(src, /execSync|execFileSync|spawnSync/);
  });
});

/**
 * The time a read of a real pane gets here, where what it answers matters and
 * not how fast. One read is five tmux calls, and on a loaded machine each can
 * take a third of a second, so the observer's own second is not enough (#4183).
 * Only a tmux that hangs reaches this.
 */
const ANSWER_TIMEOUT = 60000;

describe('captureAsync against a real tmux pane', () => {
  let hasTmux = true;
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); } catch { hasTmux = false; }
  // Private tmux server for this describe (#3254): raw execFileSync calls
  // with no socket override otherwise reach the host's shared tmux server.
  const sandbox = createTmuxSandbox();
  before(() => { if (hasTmux) sandbox.start(); });
  after(() => { if (hasTmux) sandbox.stop(); });

  it('captures a live pane asynchronously and refuses a missing one', { skip: hasTmux ? false : 'tmux not installed' }, async () => {
    const name = uniqueSessionName('observer');
    execFileSync('tmux', ['new-session', '-d', '-s', name, '-x', '80', '-y', '10', 'sh -c "echo observer-probe; exec sleep 600"']);
    try {
      const until = Date.now() + ANSWER_TIMEOUT;
      let cap = await captureAsync(name, ANSWER_TIMEOUT);
      while (!cap.lines.join('\n').includes('observer-probe') && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 50));
        cap = await captureAsync(name, ANSWER_TIMEOUT);
      }
      assert.ok(cap.lines.join('\n').includes('observer-probe'));
      assert.ok(cap.cursor === null || Number.isInteger(cap.cursor.y));
      await assert.rejects(captureAsync(`${name}-missing`, ANSWER_TIMEOUT), (err) => /does not exist/.test(err.message) && !err.tcTimedOut,
        'refused because it is missing, not because tmux was slow');
    } finally {
      execFileSync('tmux', ['kill-session', '-t', `=${name}`]);
    }
  });
});
