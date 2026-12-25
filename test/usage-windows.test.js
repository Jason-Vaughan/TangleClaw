'use strict';

/*
 * Multi-provider usage & quota window telemetry (#2599): Pacific-anchored
 * weekly reset math, parsing Claude Code's and Codex's own transcript JSONL
 * shapes (verified against real local logs on the authoring machine before
 * writing these fixtures — see `lib/usage-windows.js`'s own doc comment),
 * calibration, and the Conservation / Use-It-or-Lose-It policy windows.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel, setConsoleStream } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const uw = require('../lib/usage-windows');

/**
 * A scratch directory this test owns, removed after the callback runs.
 * @param {(dir: string) => void} fn
 * @returns {void}
 */
function withTmpDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-usage-windows-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A fresh (temp) store for every test in this file: any call that omits
// `deps.calibrationStore` reaches the default store, `store.usageCalibration`
// (schema v75), which needs an initialized database — even in tests that are
// not about calibration at all (`windowKind` reads it to decide the policy
// window). Per-test, not per-file, so a calibration one test writes can
// never leak into the next.
let _storeTmpDir;

beforeEach(() => {
  _storeTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-usage-windows-store-'));
  store._setBasePath(_storeTmpDir);
  store.init();
});

afterEach(() => {
  store.close();
  fs.rmSync(_storeTmpDir, { recursive: true, force: true });
});

describe('lib/usage-windows — Pacific time math', () => {
  it('nextWeeklyResetAtMs lands on Thursday 06:00 Pacific', () => {
    const now = Date.UTC(2026, 9, 31, 20, 0); // Sat Oct 31 2026, 13:00 PT
    const reset = uw.nextWeeklyResetAtMs(now);
    const parts = uw.pacificParts(reset);
    assert.equal(parts.weekday, 4); // Thursday
    assert.equal(parts.hour, 6);
    assert.equal(parts.minute, 0);
    assert.ok(reset > now);
  });

  it('rolls to next week when already past Thursday 06:00 Pacific', () => {
    const thu7am = uw.pacificWallClockToUtcMs(2026, 10, 29, 7, 0);
    const reset = uw.nextWeeklyResetAtMs(thu7am);
    const parts = uw.pacificParts(reset);
    assert.equal(parts.day, 5); // the FOLLOWING Thursday, Nov 5
    assert.equal(parts.month, 11);
  });

  it('stays on the same Thursday when still before 06:00 Pacific', () => {
    const thu5am = uw.pacificWallClockToUtcMs(2026, 10, 29, 5, 0);
    const reset = uw.nextWeeklyResetAtMs(thu5am);
    const parts = uw.pacificParts(reset);
    assert.equal(parts.day, 29);
    assert.equal(parts.month, 10);
  });

  it('pacificWallClockToUtcMs round-trips through pacificParts', () => {
    const ms = uw.pacificWallClockToUtcMs(2026, 7, 4, 15, 30); // a DST (PDT) date
    const parts = uw.pacificParts(ms);
    assert.deepEqual(parts, { year: 2026, month: 7, day: 4, hour: 15, minute: 30, weekday: 6 });
  });

  it('pacificWallClockToUtcMs handles a winter (PST) date correctly too', () => {
    const ms = uw.pacificWallClockToUtcMs(2026, 1, 15, 9, 0);
    const parts = uw.pacificParts(ms);
    assert.equal(parts.hour, 9);
    assert.equal(parts.minute, 0);
  });

  it('previousWeeklyResetAtMs is the most recent Thursday 06:00 Pacific at or before now', () => {
    const wedNoon = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0);
    const prev = uw.previousWeeklyResetAtMs(wedNoon);
    assert.deepEqual(uw.pacificParts(prev), { year: 2026, month: 10, day: 22, hour: 6, minute: 0, weekday: 4 });
  });

  it('previousWeeklyResetAtMs on Thursday before 06:00 lands on the PRIOR week\'s reset', () => {
    const thu5am = uw.pacificWallClockToUtcMs(2026, 10, 29, 5, 0);
    const prev = uw.previousWeeklyResetAtMs(thu5am);
    assert.equal(uw.pacificParts(prev).day, 22);
  });

  it('previousWeeklyResetAtMs on Thursday at/after 06:00 lands on TODAY\'s reset', () => {
    const thu7am = uw.pacificWallClockToUtcMs(2026, 10, 29, 7, 0);
    const prev = uw.previousWeeklyResetAtMs(thu7am);
    assert.equal(uw.pacificParts(prev).day, 29);
  });

  it('previousWeeklyResetAtMs stays exactly on 06:00 Pacific across the fall-back DST transition (not off by an hour)', () => {
    // Nov 1 2026 is when America/Los_Angeles falls back from PDT to PST, so
    // the week Thu Oct 29 06:00 PDT -> Thu Nov 5 06:00 PST spans 169 real
    // hours, not the 168 a fixed-millisecond subtraction would assume.
    const beforeNov5Reset = uw.pacificWallClockToUtcMs(2026, 11, 5, 3, 0);
    const prev = uw.previousWeeklyResetAtMs(beforeNov5Reset);
    assert.deepEqual(uw.pacificParts(prev), { year: 2026, month: 10, day: 29, hour: 6, minute: 0, weekday: 4 });
  });

  it('previousWeeklyResetAtMs at the exact reset instant returns that same instant, not a week earlier', () => {
    const exactReset = uw.pacificWallClockToUtcMs(2026, 10, 29, 6, 0);
    assert.equal(uw.previousWeeklyResetAtMs(exactReset), exactReset);
  });
});

describe('lib/usage-windows — windowKind policy', () => {
  it('is use-it-or-lose-it on Wednesday', () => {
    const wedNoon = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0);
    assert.equal(uw.windowKind(wedNoon, 'claude', 15, {}), 'use-it-or-lose-it');
  });

  it('is use-it-or-lose-it on Thursday before 06:00', () => {
    const thu5am = uw.pacificWallClockToUtcMs(2026, 10, 29, 5, 0);
    assert.equal(uw.windowKind(thu5am, 'claude', 15, {}), 'use-it-or-lose-it');
  });

  it('is conservation on Thursday at/after 06:00 (right after reset)', () => {
    const thu7am = uw.pacificWallClockToUtcMs(2026, 10, 29, 7, 0);
    assert.equal(uw.windowKind(thu7am, 'claude', 15, {}), 'conservation');
  });

  it('is conservation Friday through Tuesday', () => {
    for (const [y, m, d] of [[2026, 10, 30], [2026, 10, 31], [2026, 11, 1], [2026, 11, 2], [2026, 11, 3]]) {
      const noon = uw.pacificWallClockToUtcMs(y, m, d, 12, 0);
      assert.equal(uw.windowKind(noon, 'claude', 15, {}), 'conservation', `${y}-${m}-${d}`);
    }
  });

  it('falls back to conservation inside the use-it slot when calibrated weekly headroom is low', () => {
    const wedNoon = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0);
    const calStore = { get: () => ({ provider: 'claude', weeklyPct: 5, fiveHourPct: null, calibratedAt: 0 }), set: () => {} };
    assert.equal(uw.windowKind(wedNoon, 'claude', 15, { calibrationStore: calStore }), 'conservation');
  });

  it('recommendedPolicy reserves the higher tiers in conservation and offers them in use-it-or-lose-it', () => {
    const cons = uw.recommendedPolicy('conservation');
    assert.deepEqual(cons.recommendedModels, ['claude-sonnet-5-6']);
    assert.deepEqual(cons.reservedModels, ['claude-opus-5-6', 'claude-opus-5-5', 'claude-fable-5-1']);
    const useIt = uw.recommendedPolicy('use-it-or-lose-it');
    assert.deepEqual(useIt.recommendedModels, ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-fable-5-1']);
    assert.deepEqual(useIt.reservedModels, []);
  });
});

describe('lib/usage-windows — calibration', () => {
  it('round-trips through the default store (schema v75 usage_calibration, durable across a restart)', () => {
    const result = uw.calibrateUsage({ provider: 'claude', weeklyPct: 42, fiveHourPct: 80 });
    assert.equal(result.ok, true);
    assert.equal(uw.getCalibration('claude').weeklyPct, 42);
    // Durable, not an in-memory cache: a fresh read through the store facade
    // directly sees the same row, not a process-local Map.
    assert.equal(store.usageCalibration.get('claude').weeklyPct, 42);
  });

  it('default store replaces a calibration in place rather than accumulating rows', () => {
    uw.calibrateUsage({ provider: 'claude', weeklyPct: 42 });
    uw.calibrateUsage({ provider: 'claude', weeklyPct: 7 });
    assert.equal(uw.getCalibration('claude').weeklyPct, 7);
  });

  it('round-trips through an injected store without touching the default one', () => {
    const store = new Map();
    const calibrationStore = { get: (p) => store.get(p) || null, set: (p, v) => store.set(p, v) };
    uw.calibrateUsage({ provider: 'codex', weeklyPct: 10 }, { calibrationStore });
    assert.equal(uw.getCalibration('codex', { calibrationStore }).weeklyPct, 10);
    assert.equal(store.size, 1);
  });

  it('rejects an unknown provider', () => {
    const result = uw.calibrateUsage({ provider: 'bogus', weeklyPct: 10 });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /provider must be one of/);
  });

  it('rejects a percentage out of 0-100', () => {
    const result = uw.calibrateUsage({ provider: 'claude', weeklyPct: 150 });
    assert.equal(result.ok, false);
  });

  it('requires at least one percentage field', () => {
    const result = uw.calibrateUsage({ provider: 'claude' });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /at least one of/);
  });
});

describe('lib/usage-windows — parseClaudeTranscripts', () => {
  it('sums usage from an assistant turn, ignoring other line types', () => {
    withTmpDir((dir) => {
      const projectDir = path.join(dir, 'some-project-slug');
      fs.mkdirSync(projectDir);
      const lines = [
        JSON.stringify({ type: 'user', timestamp: '2026-10-28T12:00:00.000Z' }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-10-28T12:00:01.000Z',
          message: { model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 5, cache_read_input_tokens: 3 } }
        }),
        JSON.stringify({ type: 'system', subtype: 'turn_duration' }),
        'not even json'
      ];
      fs.writeFileSync(path.join(projectDir, 'abc.jsonl'), lines.join('\n') + '\n');
      const records = uw.parseClaudeTranscripts(dir);
      assert.equal(records.length, 1);
      assert.equal(records[0].provider, 'claude');
      assert.equal(records[0].model, 'claude-sonnet-5');
      assert.equal(records[0].inputTokens, 10);
      assert.equal(records[0].outputTokens, 20);
      assert.equal(records[0].cacheCreationInputTokens, 5);
      assert.equal(records[0].cacheReadInputTokens, 3);
    });
  });

  it('answers with no records for a directory that does not exist', () => {
    const records = uw.parseClaudeTranscripts('/nonexistent/path/for/this/test');
    assert.deepEqual(records, []);
  });
});

describe('lib/usage-windows — parseCodexSessions', () => {
  it('attributes token_usage_record entries to the most recently seen world_state model', () => {
    withTmpDir((dir) => {
      const sessionDir = path.join(dir, '2026', '10', '31');
      fs.mkdirSync(sessionDir, { recursive: true });
      const lines = [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-10-31T17:00:00.000Z', payload: {} }),
        JSON.stringify({
          type: 'token_usage_record', timestamp: '2026-10-31T17:00:01.000Z',
          payload: { usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0 } }
        }),
        JSON.stringify({
          type: 'world_state', timestamp: '2026-10-31T17:00:02.000Z',
          payload: { state: { collaboration_mode: { model: 'gpt-6-sol' } } }
        }),
        JSON.stringify({
          type: 'token_usage_record', timestamp: '2026-10-31T17:00:03.000Z',
          payload: { usage: { input_tokens: 200, output_tokens: 20, cached_input_tokens: 50, cache_write_input_tokens: 5 } }
        })
      ];
      fs.writeFileSync(path.join(sessionDir, 'rollout-x.jsonl'), lines.join('\n') + '\n');
      const records = uw.parseCodexSessions(dir);
      assert.equal(records.length, 2);
      assert.equal(records[0].model, 'unknown');
      assert.equal(records[0].inputTokens, 100);
      assert.equal(records[1].model, 'gpt-6-sol');
      assert.equal(records[1].inputTokens, 200);
      assert.equal(records[1].cacheReadInputTokens, 50);
      assert.equal(records[1].cacheCreationInputTokens, 5);
    });
  });
});

describe('lib/usage-windows — parseAntigravityTranscripts', () => {
  it('sums usage from a PLANNER_RESPONSE step, ignoring steps with no token fields', () => {
    withTmpDir((dir) => {
      const conversationDir = path.join(dir, 'f833a8a9-dfab-4a30-b0b3-76ddd81fc9a1', '.system_generated', 'logs');
      fs.mkdirSync(conversationDir, { recursive: true });
      const lines = [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-10-15T22:21:40Z', content: 'hello' }),
        JSON.stringify({
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-10-15T22:21:40Z',
          input_tokens: 15862, cache_read_tokens: 0, output_tokens: 100
        }),
        'not even json'
      ];
      fs.writeFileSync(path.join(conversationDir, 'transcript.jsonl'), lines.join('\n') + '\n');
      const records = uw.parseAntigravityTranscripts(dir);
      assert.equal(records.length, 1);
      assert.equal(records[0].provider, 'antigravity');
      assert.equal(records[0].model, 'unknown');
      assert.equal(records[0].inputTokens, 15862);
      assert.equal(records[0].outputTokens, 100);
      assert.equal(records[0].cacheReadInputTokens, 0);
      assert.equal(records[0].cacheCreationInputTokens, 0, 'Antigravity has no cache-write field at all');
    });
  });

  it('answers with no records for a directory that does not exist', () => {
    assert.deepEqual(uw.parseAntigravityTranscripts('/nonexistent/path/for/this/test'), []);
  });

  it('never reads transcript_full.jsonl or anything under logs/chunks/ — a real duplicate of transcript.jsonl, not additional data (#2766 BLOCKING 1/2 root cause, PRR-B Round 2)', () => {
    withTmpDir((dir) => {
      const logsDir = path.join(dir, 'c1', '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.mkdirSync(path.join(logsDir, 'chunks', 'transcript'), { recursive: true });
      fs.mkdirSync(path.join(logsDir, 'chunks', 'transcript_full'), { recursive: true });
      const real = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-10-15T22:21:40Z', input_tokens: 100, output_tokens: 10 });
      // transcript.jsonl: the one file this is supposed to read.
      fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), real + '\n');
      // Three ways the SAME record could be double-counted if any of these
      // were read too — each written with a DIFFERENT token count so a
      // wrong total (not just a wrong record count) would be caught.
      fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-10-15T22:21:40Z', input_tokens: 999, output_tokens: 999 }) + '\n');
      fs.writeFileSync(path.join(logsDir, 'chunks', 'transcript', '00000000.jsonl'),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-10-15T22:21:40Z', input_tokens: 888, output_tokens: 888 }) + '\n');
      fs.writeFileSync(path.join(logsDir, 'chunks', 'transcript_full', '00000000.jsonl'),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-10-15T22:21:40Z', input_tokens: 777, output_tokens: 777 }) + '\n');
      const records = uw.parseAntigravityTranscripts(dir);
      assert.equal(records.length, 1, 'only transcript.jsonl\'s one record, not four copies of it');
      assert.equal(records[0].inputTokens, 100, 'the real file\'s own value, not a duplicate\'s');
    });
  });

  it('never descends into scratch/, .user_uploaded/, or .system_generated/{tasks,messages,steps}/ — only logs/transcript.jsonl is read per conversation', () => {
    withTmpDir((dir) => {
      const convDir = path.join(dir, 'c1');
      fs.mkdirSync(path.join(convDir, '.system_generated', 'logs'), { recursive: true });
      fs.writeFileSync(path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl'),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-10-15T22:21:40Z', input_tokens: 5, output_tokens: 5 }) + '\n');
      // Scratch/artifact subtrees real Antigravity conversations carry,
      // none of them transcripts — a correct implementation never even
      // lists these, let alone reads a `.jsonl` planted inside one.
      for (const sub of ['scratch', '.user_uploaded', path.join('.system_generated', 'tasks'), path.join('.system_generated', 'messages'), path.join('.system_generated', 'steps', '1')]) {
        fs.mkdirSync(path.join(convDir, sub), { recursive: true });
        fs.writeFileSync(path.join(convDir, sub, 'decoy.jsonl'),
          JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-10-15T22:21:40Z', input_tokens: 9999, output_tokens: 9999 }) + '\n');
      }
      const records = uw.parseAntigravityTranscripts(dir);
      assert.equal(records.length, 1);
      assert.equal(records[0].inputTokens, 5, 'the real transcript, none of the decoys planted alongside it');
    });
  });
});

describe('lib/usage-windows — parseGrokSessions (#3373)', () => {
  it('sums usage from every turn in a session\'s usage.json, keyed by the session directory name', () => {
    withTmpDir((dir) => {
      const sessionDir = path.join(dir, encodeURIComponent('/repo/p'), 'sess-1');
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, 'usage.json'), JSON.stringify({
        turns: [
          {
            turnNumber: 1, endedAt: '2026-11-28T22:21:40Z', inputTokens: 100, outputTokens: 50,
            cachedReadTokens: 10, cacheCreationTokens: 5, reasoningTokens: 20, totalTokens: 150,
            modelCalls: 1, costUsdTicks: 42, primaryModelId: 'grok-4.7'
          },
          {
            turnNumber: 2, endedAt: '2026-11-28T22:25:00Z', inputTokens: 30, outputTokens: 15,
            cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, totalTokens: 45,
            modelCalls: 1, costUsdTicks: 10, primaryModelId: 'grok-4.7'
          }
        ]
      }));
      const records = uw.parseGrokSessions(dir);
      assert.equal(records.length, 2);
      assert.ok(records.every((r) => r.provider === 'grok'));
      assert.ok(records.every((r) => r.sessionId === 'sess-1'));
      assert.ok(records.every((r) => r.model === 'grok-4.7'));
      assert.equal(records[0].inputTokens, 100);
      assert.equal(records[0].outputTokens, 50);
      assert.equal(records[0].cacheReadInputTokens, 10, 'cachedReadTokens -> cacheReadInputTokens');
      assert.equal(records[0].cacheCreationInputTokens, 5, 'cacheCreationTokens -> cacheCreationInputTokens');
    });
  });

  it('answers with no records for a directory that does not exist', () => {
    assert.deepEqual(uw.parseGrokSessions('/nonexistent/path/for/this/test'), []);
  });

  it('skips a usage.json that is not valid JSON, or carries no turns array at all', () => {
    withTmpDir((dir) => {
      const cwdDir = path.join(dir, encodeURIComponent('/repo/p'));
      fs.mkdirSync(path.join(cwdDir, 'sess-bad-json'), { recursive: true });
      fs.writeFileSync(path.join(cwdDir, 'sess-bad-json', 'usage.json'), 'not even json');
      fs.mkdirSync(path.join(cwdDir, 'sess-no-turns'), { recursive: true });
      fs.writeFileSync(path.join(cwdDir, 'sess-no-turns', 'usage.json'), JSON.stringify({ somethingElse: true }));
      assert.deepEqual(uw.parseGrokSessions(dir), []);
    });
  });

  it('skips one malformed turn without dropping the rest of the same file\'s turns', () => {
    withTmpDir((dir) => {
      const sessionDir = path.join(dir, encodeURIComponent('/repo/p'), 'sess-1');
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, 'usage.json'), JSON.stringify({
        turns: [
          { turnNumber: 1, endedAt: 'not a real date', inputTokens: 999, outputTokens: 999, primaryModelId: 'grok-4.7' },
          { turnNumber: 2, endedAt: '2026-11-28T22:25:00Z', inputTokens: 30, outputTokens: 15, primaryModelId: 'grok-4.7' },
          null,
          'not an object'
        ]
      }));
      const records = uw.parseGrokSessions(dir);
      assert.equal(records.length, 1);
      assert.equal(records[0].inputTokens, 30);
    });
  });

  it('aggregates across multiple encoded-cwd directories and multiple sessions within each', () => {
    withTmpDir((dir) => {
      const mk = (cwd, sessionId, tokens) => {
        const sessionDir = path.join(dir, encodeURIComponent(cwd), sessionId);
        fs.mkdirSync(sessionDir, { recursive: true });
        fs.writeFileSync(path.join(sessionDir, 'usage.json'), JSON.stringify({
          turns: [{ turnNumber: 1, endedAt: '2026-11-28T22:21:40Z', inputTokens: tokens, outputTokens: tokens, primaryModelId: 'grok-4.7' }]
        }));
      };
      mk('/repo/p1', 'sess-a', 10);
      mk('/repo/p1', 'sess-b', 20);
      mk('/repo/p2', 'sess-c', 30);
      const records = uw.parseGrokSessions(dir);
      assert.equal(records.length, 3);
      assert.deepEqual(records.map((r) => r.inputTokens).sort((a, b) => a - b), [10, 20, 30]);
    });
  });

  it('a session directory with no usage.json at all contributes nothing, not an error', () => {
    withTmpDir((dir) => {
      fs.mkdirSync(path.join(dir, encodeURIComponent('/repo/p'), 'sess-empty'), { recursive: true });
      assert.deepEqual(uw.parseGrokSessions(dir), []);
    });
  });
});

describe('lib/usage-windows — parseSessionTerminalUsage for grok\'s context meter (#3373)', () => {
  it('computes contextRemainingPct from the used/max "k" pair, never a literal percentage', () => {
    const result = uw.parseSessionTerminalUsage('30k / 256k │ [Dashboard]', 'grok');
    assert.equal(result.contextRemainingPct, Math.round((100 - 30 / 256 * 100) * 10) / 10);
    assert.equal(result.weeklyRemainingPct, null);
    assert.equal(result.fiveHourRemainingPct, null);
    assert.equal(result.source, 'terminal-statusline');
  });

  it('reads the bottom-most matching line when the pane has several', () => {
    const result = uw.parseSessionTerminalUsage(['30k / 256k │ [Dashboard]', 'some other line', '64k / 256k │ [Dashboard]'].join('\n'), 'grok');
    assert.equal(result.contextRemainingPct, Math.round((100 - 64 / 256 * 100) * 10) / 10);
  });

  it('answers all-null when no line matches the grok context-meter shape', () => {
    const result = uw.parseSessionTerminalUsage('nothing resembling a context meter here', 'grok');
    assert.deepEqual(result, { contextRemainingPct: null, weeklyRemainingPct: null, fiveHourRemainingPct: null, source: null });
  });

  it('never reads the grok pattern for claude/codex, or the claude/codex pattern for grok', () => {
    // The Claude-shaped `| NN% left` text must not accidentally satisfy
    // grok's own used/max "k" pattern, and vice versa.
    assert.equal(uw.parseSessionTerminalUsage('p1 | Sonnet 5 | 66% left', 'grok').contextRemainingPct, null);
    assert.equal(uw.parseSessionTerminalUsage('30k / 256k │ [Dashboard]', 'claude').contextRemainingPct, null);
  });
});

describe('lib/usage-windows — grok is a fully calibration-ready provider (#3373, usage_calibration v85)', () => {
  it('is a first-class provider for both window aggregation and calibration', () => {
    assert.ok(uw.PROVIDERS.includes('grok'));
    const result = uw.calibrateUsage({ provider: 'grok', weeklyPct: 10, fiveHourPct: 20 });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const stored = store.usageCalibration.get('grok');
    assert.equal(stored.weeklyPct, 10);
    assert.equal(stored.fiveHourPct, 20);
  });

  it('getCalibration("grok") reads back what was just calibrated', () => {
    uw.calibrateUsage({ provider: 'grok', weeklyPct: 33, fiveHourPct: 44 });
    const cal = uw.getCalibration('grok');
    assert.equal(cal.weeklyPct, 33);
    assert.equal(cal.fiveHourPct, 44);
  });

  it('records a calibration for each of the 4 providers independently', () => {
    for (const provider of ['claude', 'codex', 'antigravity', 'grok']) {
      assert.equal(uw.calibrateUsage({ provider, weeklyPct: 10, fiveHourPct: 20 }).ok, true, provider);
    }
  });
});

describe('lib/usage-windows — getUsageWindows composition', () => {
  it('composes windows, reset schedule, calibration and a recommended policy', () => {
    withTmpDir((dir) => {
      const projectDir = path.join(dir, 'claude', 'p');
      fs.mkdirSync(projectDir, { recursive: true });
      const nowMs = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0); // Wednesday noon PT — use-it slot
      fs.writeFileSync(path.join(projectDir, 'a.jsonl'), JSON.stringify({
        type: 'assistant', timestamp: new Date(nowMs - 60000).toISOString(),
        message: { model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
      }) + '\n');
      const result = uw.getUsageWindows({
        claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex-here'), antigravityBrainDir: path.join(dir, 'no-antigravity-here'),
        nowMs, sprintStartMs: null // opted out — this test is not about the sprint window; see the dedicated describe block for it
      });
      assert.equal(result.byProviderModel.claude['claude-sonnet-5'].fiveHour.inputTokens, 10);
      assert.equal(result.byProviderModel.claude['claude-sonnet-5'].fiveHour.totalTokens, 30);
      assert.equal(result.recommendedPolicy.window, 'use-it-or-lose-it');
      assert.ok(result.resetSchedule.hoursUntilWeeklyReset > 0);
      assert.ok(Date.parse(result.resetSchedule.nextWeeklyResetAt) > nowMs);
      assert.ok('claude' in result.calibration);
      assert.ok('codex' in result.calibration);
      assert.equal(result.byProviderModel.claude['claude-sonnet-5'].sprint, null, 'explicit null opt-out');
    });
  });

  describe('sprintStartMs auto-default', () => {
    it('resolves the default from the latest git tag\'s commit time when none is given', () => {
      withTmpDir((dir) => {
        const projectDir = path.join(dir, 'claude', 'p');
        fs.mkdirSync(projectDir, { recursive: true });
        const nowMs = Date.now();
        const tagTimeMs = nowMs - 5 * 86400000;
        fs.writeFileSync(path.join(projectDir, 'a.jsonl'), JSON.stringify({
          type: 'assistant', timestamp: new Date(tagTimeMs + 60000).toISOString(),
          message: { model: 'claude-sonnet-5', usage: { input_tokens: 42, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
        }) + '\n');
        const calls = [];
        const execGit = (args) => {
          calls.push(args);
          if (args[0] === 'describe') return 'v9.9.9\n';
          return `${Math.floor(tagTimeMs / 1000)}\n`;
        };
        const result = uw.getUsageWindows({
          claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex'), antigravityBrainDir: path.join(dir, 'no-antigravity'),
          nowMs, deps: { execGit, repoRoot: '/irrelevant-for-this-test' }
        });
        assert.deepEqual(calls[0], ['describe', '--tags', '--abbrev=0']);
        assert.deepEqual(calls[1], ['log', '-1', '--format=%ct', 'v9.9.9']);
        assert.equal(result.byProviderModel.claude['claude-sonnet-5'].sprint.inputTokens, 42);
      });
    });

    it('falls back to now - 24h when git is unavailable or there is no tag', () => {
      withTmpDir((dir) => {
        const projectDir = path.join(dir, 'claude', 'p');
        fs.mkdirSync(projectDir, { recursive: true });
        const nowMs = Date.now();
        // One record just inside the 24h fallback, one just outside it.
        fs.writeFileSync(path.join(projectDir, 'a.jsonl'), [
          JSON.stringify({ type: 'assistant', timestamp: new Date(nowMs - 23 * 3600000).toISOString(), message: { model: 'claude-sonnet-5', usage: { input_tokens: 7, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }),
          JSON.stringify({ type: 'assistant', timestamp: new Date(nowMs - 25 * 3600000).toISOString(), message: { model: 'claude-sonnet-5', usage: { input_tokens: 99, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
        ].join('\n') + '\n');
        const result = uw.getUsageWindows({
          claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex'), antigravityBrainDir: path.join(dir, 'no-antigravity'),
          nowMs, deps: { execGit: () => { throw new Error('fatal: not a git repository'); } }
        });
        assert.equal(result.byProviderModel.claude['claude-sonnet-5'].sprint.inputTokens, 7, 'only the record inside the 24h fallback window counts');
      });
    });
  });

  it('includes a sprint window, summed from the given sprintStartMs, only when one is given', () => {
    withTmpDir((dir) => {
      const projectDir = path.join(dir, 'claude', 'p');
      fs.mkdirSync(projectDir, { recursive: true });
      const nowMs = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0);
      const sprintStartMs = nowMs - 3 * 86400000;
      fs.writeFileSync(path.join(projectDir, 'a.jsonl'), [
        JSON.stringify({ type: 'assistant', timestamp: new Date(sprintStartMs - 60000).toISOString(), message: { model: 'claude-sonnet-5', usage: { input_tokens: 1000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }),
        JSON.stringify({ type: 'assistant', timestamp: new Date(sprintStartMs + 60000).toISOString(), message: { model: 'claude-sonnet-5', usage: { input_tokens: 5, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
      ].join('\n') + '\n');
      const result = uw.getUsageWindows({ claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex'), antigravityBrainDir: path.join(dir, 'no-antigravity'), nowMs, sprintStartMs });
      assert.equal(result.byProviderModel.claude['claude-sonnet-5'].sprint.inputTokens, 5, 'only the record AT/AFTER sprintStartMs counts');
    });
  });

  it('excludes a record outside the 5-hour window but keeps it in the weekly window', () => {
    withTmpDir((dir) => {
      const projectDir = path.join(dir, 'claude', 'p');
      fs.mkdirSync(projectDir, { recursive: true });
      const nowMs = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0);
      const sixHoursAgo = new Date(nowMs - 6 * 3600000).toISOString();
      fs.writeFileSync(path.join(projectDir, 'a.jsonl'), JSON.stringify({
        type: 'assistant', timestamp: sixHoursAgo,
        message: { model: 'claude-sonnet-5', usage: { input_tokens: 99, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
      }) + '\n');
      const result = uw.getUsageWindows({ claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex'), antigravityBrainDir: path.join(dir, 'no-antigravity'), nowMs });
      assert.equal(result.byProviderModel.claude['claude-sonnet-5'].fiveHour.inputTokens, 0);
      assert.equal(result.byProviderModel.claude['claude-sonnet-5'].weekly.inputTokens, 99);
    });
  });

  it('the weekly window excludes a record from just before the Thursday 06:00 reset, across the fall-back DST transition', () => {
    withTmpDir((dir) => {
      const projectDir = path.join(dir, 'claude', 'p');
      fs.mkdirSync(projectDir, { recursive: true });
      // now = Thu Nov 5 2026 03:00 PST, inside the week that spans the Nov 1
      // fall-back transition. The correct weekly window starts Thu Oct 29
      // 06:00 PDT; a record one minute before THAT reset belongs to the
      // PRIOR week and must be excluded, even though a fixed-168h
      // subtraction from the next reset would have included it.
      const nowMs = uw.pacificWallClockToUtcMs(2026, 11, 5, 3, 0);
      const justBeforePriorReset = new Date(uw.pacificWallClockToUtcMs(2026, 10, 29, 5, 59)).toISOString();
      const justAfterPriorReset = new Date(uw.pacificWallClockToUtcMs(2026, 10, 29, 6, 1)).toISOString();
      fs.writeFileSync(path.join(projectDir, 'a.jsonl'), [
        JSON.stringify({ type: 'assistant', timestamp: justBeforePriorReset, message: { model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }),
        JSON.stringify({ type: 'assistant', timestamp: justAfterPriorReset, message: { model: 'claude-sonnet-5', usage: { input_tokens: 2, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
      ].join('\n') + '\n');
      const result = uw.getUsageWindows({ claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex'), antigravityBrainDir: path.join(dir, 'no-antigravity'), nowMs });
      assert.equal(result.byProviderModel.claude['claude-sonnet-5'].weekly.inputTokens, 2, 'only the record AFTER the correct reset instant counts');
    });
  });

  it('upserts every computed window into usage_window_aggregates (schema v76), readable back via getStoredAggregates', () => {
    withTmpDir((dir) => {
      const projectDir = path.join(dir, 'claude', 'p');
      fs.mkdirSync(projectDir, { recursive: true });
      const nowMs = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0);
      fs.writeFileSync(path.join(projectDir, 'a.jsonl'), JSON.stringify({
        type: 'assistant', timestamp: new Date(nowMs - 60000).toISOString(),
        message: { model: 'claude-sonnet-5', usage: { input_tokens: 11, output_tokens: 22, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
      }) + '\n');
      uw.getUsageWindows({
        claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex'), antigravityBrainDir: path.join(dir, 'no-antigravity'),
        nowMs, sprintStartMs: null
      });
      // Reads through the REAL store (this file's own beforeEach initializes
      // one fresh per test) — no injected aggregatesStore here on purpose,
      // proving the default path actually persists.
      const stored = uw.getStoredAggregates();
      assert.equal(stored.byModel.claude['claude-sonnet-5'].fiveHour.inputTokens, 11);
      assert.equal(stored.byModel.claude['claude-sonnet-5'].fiveHour.outputTokens, 22);
      assert.equal(stored.byModel.claude['claude-sonnet-5'].weekly.inputTokens, 11);
      assert.equal(stored.byModel.claude['claude-sonnet-5'].sprint, undefined, 'opted out of the sprint window, so no sprint row to store');
    });
  });

  it('re-computing upserts in place rather than accumulating duplicate rows', () => {
    withTmpDir((dir) => {
      const projectDir = path.join(dir, 'claude', 'p');
      fs.mkdirSync(projectDir, { recursive: true });
      const nowMs = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0);
      const write = (tokens) => fs.writeFileSync(path.join(projectDir, 'a.jsonl'), JSON.stringify({
        type: 'assistant', timestamp: new Date(nowMs - 60000).toISOString(),
        message: { model: 'claude-sonnet-5', usage: { input_tokens: tokens, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
      }) + '\n');
      const opts = { claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex'), antigravityBrainDir: path.join(dir, 'no-antigravity'), nowMs, sprintStartMs: null };
      write(5);
      uw.getUsageWindows(opts);
      write(9);
      uw.getUsageWindows(opts);
      assert.equal(uw.getStoredAggregates().byModel.claude['claude-sonnet-5'].fiveHour.inputTokens, 9);
    });
  });

  it('upserts distinct per-session aggregates alongside combined per-model aggregates for two sessions on the same model', () => {
    withTmpDir((dir) => {
      const projectDir = path.join(dir, 'claude', 'p');
      fs.mkdirSync(projectDir, { recursive: true });
      const nowMs = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0);
      fs.writeFileSync(path.join(projectDir, 'session-a.jsonl'), JSON.stringify({
        type: 'assistant', timestamp: new Date(nowMs - 60000).toISOString(),
        message: { model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
      }) + '\n');
      fs.writeFileSync(path.join(projectDir, 'session-b.jsonl'), JSON.stringify({
        type: 'assistant', timestamp: new Date(nowMs - 60000).toISOString(),
        message: { model: 'claude-sonnet-5', usage: { input_tokens: 3, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
      }) + '\n');
      const result = uw.getUsageWindows({
        claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex'), antigravityBrainDir: path.join(dir, 'no-antigravity'),
        nowMs, sprintStartMs: null
      });
      assert.equal(result.bySession['session-a'].claude['claude-sonnet-5'].fiveHour.inputTokens, 10);
      assert.equal(result.bySession['session-b'].claude['claude-sonnet-5'].fiveHour.inputTokens, 3);
      assert.equal(result.byProviderModel.claude['claude-sonnet-5'].fiveHour.inputTokens, 13, 'per-model window combines both sessions');

      const storedSessionA = uw.getStoredAggregates({ sessionId: 'session-a' });
      assert.equal(storedSessionA.claude['claude-sonnet-5'].fiveHour.inputTokens, 10);

      const storedAll = uw.getStoredAggregates();
      assert.equal(storedAll.bySession['session-a'].claude['claude-sonnet-5'].fiveHour.inputTokens, 10);
      assert.equal(storedAll.bySession['session-b'].claude['claude-sonnet-5'].fiveHour.inputTokens, 3);
      assert.equal(storedAll.byModel.claude['claude-sonnet-5'].fiveHour.inputTokens, 13);
    });
  });

  it('getStoredAggregates returns null for a sessionId with no rows on file', () => {
    withTmpDir((dir) => {
      assert.equal(uw.getStoredAggregates({ sessionId: 'no-such-session' }), null);
    });
  });

  it('one session that used two model IDs produces separate per-model breakdowns and separate SQLite rows (PRR-A Round 4 BLOCKING 3, #2599)', () => {
    withTmpDir((dir) => {
      const projectDir = path.join(dir, 'claude', 'p');
      fs.mkdirSync(projectDir, { recursive: true });
      const nowMs = uw.pacificWallClockToUtcMs(2026, 10, 28, 12, 0);
      // One transcript FILE (one sessionId, since the Claude parser derives
      // sessionId from the filename) carrying activity under TWO different
      // models — the exact shape a mid-session model switch (#2598) leaves
      // behind. Grouping by sessionId alone would attribute all 13 input
      // tokens to whichever model the FIRST record named.
      fs.writeFileSync(path.join(projectDir, 'session-mixed.jsonl'), [
        JSON.stringify({
          type: 'assistant', timestamp: new Date(nowMs - 120000).toISOString(),
          message: { model: 'claude-opus-4-6', usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
        }),
        JSON.stringify({
          type: 'assistant', timestamp: new Date(nowMs - 60000).toISOString(),
          message: { model: 'claude-sonnet-5', usage: { input_tokens: 3, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
        })
      ].join('\n') + '\n');
      const result = uw.getUsageWindows({
        claudeProjectsDir: projectDir, codexSessionsDir: path.join(dir, 'no-codex'), antigravityBrainDir: path.join(dir, 'no-antigravity'),
        nowMs, sprintStartMs: null
      });
      assert.equal(result.bySession['session-mixed'].claude['claude-opus-4-6'].fiveHour.inputTokens, 10, 'the opus portion must stay separate from the sonnet portion');
      assert.equal(result.bySession['session-mixed'].claude['claude-sonnet-5'].fiveHour.inputTokens, 3);
      // Fleet-wide per-model is unaffected: each model still gets its own
      // row there too (this was never the bug — BLOCKING 3 is specific to
      // the per-session breakdown).
      assert.equal(result.byProviderModel.claude['claude-opus-4-6'].fiveHour.inputTokens, 10);
      assert.equal(result.byProviderModel.claude['claude-sonnet-5'].fiveHour.inputTokens, 3);

      // DB readback: two distinct rows for this one session, not one
      // combined row misattributed to a single model.
      const storedSession = uw.getStoredAggregates({ sessionId: 'session-mixed' });
      assert.equal(storedSession.claude['claude-opus-4-6'].fiveHour.inputTokens, 10);
      assert.equal(storedSession.claude['claude-sonnet-5'].fiveHour.inputTokens, 3);

      const storedAll = uw.getStoredAggregates();
      assert.equal(storedAll.bySession['session-mixed'].claude['claude-opus-4-6'].fiveHour.inputTokens, 10);
      assert.equal(storedAll.bySession['session-mixed'].claude['claude-sonnet-5'].fiveHour.inputTokens, 3);
    });
  });
});

describe('lib/usage-windows — bound-cache & pre-warm (#2766)', () => {
  afterEach(() => {
    uw._resetUsageWindowsCacheForTests();
  });

  it('a warm call never re-scans: the second call for the same key returns the cached result without touching the parsers again', () => {
    uw._resetUsageWindowsCacheForTests();
    let scans = 0;
    const deps = { readdir: () => { scans += 1; return []; } };
    const cold = uw.getUsageWindows({ deps });
    assert.equal(scans, 4, 'the cold call scans all four providers\' directories once each');
    const warm = uw.getUsageWindows({ deps });
    assert.equal(scans, 4, 'the warm call must not scan again — this is the budget #2766 asks for, not a slower-but-still-bounded scan');
    assert.equal(warm, cold, 'the exact cached object is served, not a fresh recomputation that merely looks equal');
  });

  it('a call naming any real-data override (claudeProjectsDir, nowMs, a store, ...) always recomputes fresh, uncached — the caching exists only for the zero-override production shape', () => {
    uw._resetUsageWindowsCacheForTests();
    let scans = 0;
    const deps = { readdir: () => { scans += 1; return []; } };
    uw.getUsageWindows({ deps, nowMs: Date.now() });
    uw.getUsageWindows({ deps, nowMs: Date.now() });
    assert.equal(scans, 8, 'a call that supplies nowMs must bypass the cache every time, exactly like before #2766');
  });

  it('a stale entry (older than USAGE_WINDOWS_CACHE_TTL_MS) is recomputed rather than served indefinitely', () => {
    uw._resetUsageWindowsCacheForTests();
    let scans = 0;
    const deps = { readdir: () => { scans += 1; return []; } };
    uw.getUsageWindows({ deps });
    assert.equal(scans, 4);
    const entry = uw._usageWindowsCacheForTests().get('claude');
    entry.computedAtMs -= (uw.USAGE_WINDOWS_CACHE_TTL_MS + 1);
    uw.getUsageWindows({ deps });
    assert.equal(scans, 8, 'past the TTL, the next call must pay for a fresh scan rather than keep serving stale data forever');
  });

  it('different policyProvider values each get their own cache entry, so one does not shadow the other', () => {
    uw._resetUsageWindowsCacheForTests();
    let scans = 0;
    const deps = { readdir: () => { scans += 1; return []; } };
    uw.getUsageWindows({ deps, policyProvider: 'claude' });
    assert.equal(scans, 4);
    uw.getUsageWindows({ deps, policyProvider: 'codex' });
    assert.equal(scans, 8, 'a different provider key is a cache miss, not a hit against claude\'s entry');
    uw.getUsageWindows({ deps, policyProvider: 'claude' });
    uw.getUsageWindows({ deps, policyProvider: 'codex' });
    assert.equal(scans, 8, 'both keys are now warm');
  });
});

describe('lib/usage-windows — scan budget and per-file cache (#2766 BLOCKING 1/2, PRR-B Round 1)', () => {
  afterEach(() => {
    uw._resetUsageWindowsCacheForTests();
  });

  /**
   * A fake directory listing of `count` files, none of them real — every
   * call here supplies its own `readFile`/`stat`, so nothing under this
   * fake path is ever actually opened.
   * @param {number} count
   * @returns {{name: string, isFile: () => boolean}[]}
   */
  function fakeEntries(count) {
    return Array.from({ length: count }, (_, i) => ({ name: `f${i}.jsonl`, isFile: () => true }));
  }

  /**
   * A true synchronous sleep with no busy-loop CPU burn and no subprocess
   * spawn, so a per-file "slow read" fake is fast to set up and precise.
   * @param {number} ms
   */
  function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  it('a scan deadline stops opening further files once it passes, rather than finishing an unbounded pass', () => {
    // #3488: both the per-file sleep and the test's own deadline are test-
    // controlled here (unlike the fixed-budget tests below), so both scale
    // down together, keeping the same ~4x unbounded-vs-budget ratio the
    // original 2000ms-vs-500ms pairing had. 10 files at 50ms each is 500ms of
    // unbounded work against a 120ms budget — this must come back having
    // read only SOME of them, not all, and well under what the full set
    // would have cost.
    const deps = {
      readdir: () => fakeEntries(10),
      stat: () => ({ mtimeMs: 1000, size: 1 }),
      readFile: () => { sleepSync(50); return ''; },
      scanDeadlineMs: Date.now() + 120
    };
    const started = Date.now();
    const records = uw.parseClaudeTranscripts('/fake/claude', deps);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 450, `a bounded pass must not run anywhere near the full unbounded 500ms (took ${elapsed}ms)`);
    assert.ok(records.length < 10, 'at least one file must have been skipped once the deadline passed');
  });

  it('the upfront stat pass itself is bounded, not just the later read-and-parse loop — a huge file COUNT alone cannot block past budget (#2766 BLOCKING 1, PRR-B Round 2)', () => {
    // A slow `stat`, not a slow `readFile`: proves the deadline is checked
    // during the stat-and-sort phase that runs BEFORE any file is read, the
    // exact phase PRR-B's round 2 named as still unbounded. #3488: scaled
    // down with its sibling test above — see that comment.
    const deps = {
      readdir: () => fakeEntries(10),
      stat: () => { sleepSync(50); return { mtimeMs: 1000, size: 1 }; },
      readFile: () => '',
      scanDeadlineMs: Date.now() + 120
    };
    const started = Date.now();
    const records = uw.parseClaudeTranscripts('/fake/claude', deps);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 450, `stat-ing every file must not run anywhere near the full unbounded 500ms (took ${elapsed}ms)`);
    assert.ok(records.length < 10, 'at least one file must never even have been stat-ed once the deadline passed');
  });

  it('a slow stat pass still converges to complete: true across successive retries — the stat cache lets each one skip what an earlier one already paid for, rather than re-stat-ing from file 0 every time (#2766 BLOCKING 2, PRR-B Round 3)', () => {
    // Without a stat cache this loops forever: every retry re-stats from
    // the start of the list and hits the SAME deadline at the SAME point,
    // never reaching the files that would make the pass complete — exactly
    // what PRR-B's round 3 named. `antigravity` contributes nothing here
    // (`fakeEntries` isn't shaped as conversation directories), so this is
    // really just claude + codex, 10 fake files each, sharing one budget.
    const deps = {
      readdir: () => fakeEntries(10),
      stat: () => { sleepSync(200); return { mtimeMs: 1000, size: 1 }; },
      readFile: () => ''
    };
    let result;
    let calls = 0;
    const CEILING = 10;
    for (; calls < CEILING; calls++) {
      result = uw.getUsageWindows({ deps });
      if (result.complete) break;
    }
    assert.equal(result.complete, true, `must converge to complete within a bounded number of retries (gave up after ${calls + 1})`);
    assert.ok(calls + 1 < CEILING, `should converge comfortably before the ${CEILING}-call ceiling (took ${calls + 1} calls)`);
  });

  it('an unchanged file (same mtimeMs and size) is never re-read on a second pass — the cache that makes a repeat scan cheap', () => {
    let reads = 0;
    const fileRecordCache = new Map();
    const deps = {
      readdir: () => fakeEntries(3),
      stat: () => ({ mtimeMs: 42, size: 7 }),
      readFile: () => { reads += 1; return ''; },
      fileRecordCache
    };
    uw.parseClaudeTranscripts('/fake/claude', deps);
    assert.equal(reads, 3, 'the first pass reads every file once');
    uw.parseClaudeTranscripts('/fake/claude', deps);
    assert.equal(reads, 3, 'the second pass, same (mtimeMs, size) for every file, must not read any of them again');
  });

  it('a file whose mtimeMs or size changed IS re-read — the cache tracks staleness, not just presence', () => {
    let reads = 0;
    let size = 7;
    const fileRecordCache = new Map();
    const deps = {
      readdir: () => fakeEntries(1),
      stat: () => ({ mtimeMs: 42, size }),
      readFile: () => { reads += 1; return ''; },
      fileRecordCache
    };
    uw.parseClaudeTranscripts('/fake/claude', deps);
    assert.equal(reads, 1);
    size = 8; // the file grew — a real append
    uw.parseClaudeTranscripts('/fake/claude', deps);
    assert.equal(reads, 2, 'a changed file must be re-read, not served from the stale cache entry');
  });

  it('getUsageWindows itself stays bounded on a cold call with a lot of slow-to-read history, and honestly reports complete: false — not just the parser in isolation (#2766 BLOCKING 1/2, PRR-B Round 1/2)', () => {
    // The actual BLOCKING 1 finding: the cold path through the cache
    // wrapper, not merely `_scanFiles` on its own, has to honor the
    // budget — this is what a real first `tc usage windows` call after
    // server start goes through. BLOCKING 2: that same call must say so,
    // not look like an ordinary complete snapshot.
    const deps = {
      readdir: () => fakeEntries(20),
      stat: () => ({ mtimeMs: 1000, size: 1 }),
      readFile: () => { sleepSync(300); return ''; }
    };
    const started = Date.now();
    const result = uw.getUsageWindows({ deps });
    const elapsed = Date.now() - started;
    // 20 files * 0.3s * 3 providers would be 18s unbounded; each provider's
    // own scan is bounded by the SAME shared budget
    // (`USAGE_WINDOWS_SCAN_BUDGET_MS`), so the whole cold call must land
    // nowhere near that, comfortably inside `tc usage windows`'s CLI timeout.
    assert.ok(elapsed < uw.USAGE_WINDOWS_SCAN_BUDGET_MS * 3 + 1000,
      `a cold call must stay bounded by the scan budget per provider, not by how much slow history exists (took ${elapsed}ms)`);
    assert.equal(result.complete, false, 'the scan did not finish within budget, and the result must say so');
  });

  it('a forced-stale recompute (what the background warmer also does, on the identical code path) is bounded the same way', () => {
    // The warmer's own `setInterval` tick calls the exact same
    // `_computeUsageWindows({ policyProvider, deps: _boundedScanDeps() })`
    // expression as this recompute does — proving THIS path is bounded is
    // proving the warmer's 20s tick is too, since there is only one such
    // expression in the module, not two.
    const deps = {
      readdir: () => fakeEntries(20),
      stat: () => ({ mtimeMs: 1000, size: 1 }),
      readFile: () => { sleepSync(300); return ''; }
    };
    uw.getUsageWindows({ deps }); // first cold call, populates the cache entry
    const entry = uw._usageWindowsCacheForTests().get('claude');
    entry.computedAtMs -= (uw.USAGE_WINDOWS_CACHE_TTL_MS + 1); // force the next call to recompute
    const started = Date.now();
    uw.getUsageWindows({ deps });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < uw.USAGE_WINDOWS_SCAN_BUDGET_MS * 3 + 1000,
      `a forced recompute must stay bounded exactly like the cold call (took ${elapsed}ms)`);
  });

  it('an ordinary, unbounded-by-nothing-blocking pass reports complete: true', () => {
    const deps = { readdir: () => [], stat: () => ({ mtimeMs: 1, size: 1 }), readFile: () => '' };
    const result = uw.getUsageWindows({ deps });
    assert.equal(result.complete, true);
  });

  it('an incomplete cached entry is not trusted for the TTL — the next call retries immediately rather than serving a known-partial answer for 30s', () => {
    let readdirCalls = 0;
    const deps = {
      readdir: () => { readdirCalls += 1; return fakeEntries(20); },
      stat: () => ({ mtimeMs: 1000, size: 1 }),
      readFile: () => { sleepSync(300); return ''; }
    };
    const first = uw.getUsageWindows({ deps });
    assert.equal(first.complete, false, 'fixture precondition: the first pass must truncate');
    const callsAfterFirst = readdirCalls;
    uw.getUsageWindows({ deps }); // immediately again, well within the 30s TTL
    assert.ok(readdirCalls > callsAfterFirst,
      'an incomplete entry must not be served as a cache hit — the next call must retry rather than wait out the TTL');
  });

  it('a truncated refresh never replaces an existing COMPLETE cached entry with a worse, undercounting one (#2766 BLOCKING 2, PRR-B Round 2)', () => {
    const fastDeps = { readdir: () => [], stat: () => ({ mtimeMs: 1, size: 1 }), readFile: () => '' };
    const complete = uw.getUsageWindows({ deps: fastDeps });
    assert.equal(complete.complete, true, 'fixture precondition: the first pass must complete');
    const entry = uw._usageWindowsCacheForTests().get('claude');
    entry.computedAtMs -= (uw.USAGE_WINDOWS_CACHE_TTL_MS + 1); // force the next call to attempt a refresh
    const slowDeps = {
      readdir: () => fakeEntries(20),
      stat: () => ({ mtimeMs: 1000, size: 1 }),
      readFile: () => { sleepSync(300); return ''; }
    };
    const served = uw.getUsageWindows({ deps: slowDeps });
    assert.equal(served, complete, 'the stale-but-complete snapshot must still be served, not a fresher but truncated one');
    assert.equal(uw._usageWindowsCacheForTests().get('claude').result, complete,
      'the cache entry itself must not have been overwritten with the truncated attempt either');
  });
});

describe('lib/usage-windows — parseSessionTerminalUsage (#2787)', () => {
  it('parses Codex\'s own "Context NN% left" status-row item, with no weekly segment present', () => {
    const pane = ['', '› Ask Codex to do anything', '', '  GPT-6-Astra default · Ready · never · Context 92% left'];
    const result = uw.parseSessionTerminalUsage(pane.join('\n'), 'codex');
    assert.deepEqual(result, { contextRemainingPct: 92, weeklyRemainingPct: null, fiveHourRemainingPct: null, source: 'terminal-statusline' });
  });

  it('parses Codex\'s own live "weekly NN% left" segment alongside context (verified live on three real Codex sessions, 2026-11-02, #2787 Round 2)', () => {
    const pane = ['', '› Ask Codex to do anything', '', '  GPT-6-Sol medium · Ready · never · Context 43% left · weekly 1% left'];
    const result = uw.parseSessionTerminalUsage(pane.join('\n'), 'codex');
    assert.deepEqual(result, { contextRemainingPct: 43, weeklyRemainingPct: 1, fiveHourRemainingPct: null, source: 'terminal-statusline' });
  });

  it('parses Claude Code\'s own trailing "NN% left" status-row segment, never a weekly one (Claude\'s status row carries no quota item at all)', () => {
    const pane = ['done', '───', '  TangleClaw (main) | Opus 5 (1M context) | 77% left'];
    const result = uw.parseSessionTerminalUsage(pane.join('\n'), 'claude');
    assert.deepEqual(result, { contextRemainingPct: 77, weeklyRemainingPct: null, fiveHourRemainingPct: null, source: 'terminal-statusline' });
  });

  it('reads the LAST matching row, not an earlier stale one left in scrollback', () => {
    const pane = ['  TangleClaw (main) | Opus 5 (1M context) | 95% left', 'working...', '  TangleClaw (main) | Opus 5 (1M context) | 60% left'];
    const result = uw.parseSessionTerminalUsage(pane.join('\n'), 'claude');
    assert.equal(result.contextRemainingPct, 60);
  });

  it('returns nulls when the pane has no matching status row at all', () => {
    const result = uw.parseSessionTerminalUsage('just some ordinary pane text\nwith no status row', 'claude');
    assert.deepEqual(result, { contextRemainingPct: null, weeklyRemainingPct: null, fiveHourRemainingPct: null, source: null });
  });

  it('returns nulls for empty or non-string pane text (a capture failure)', () => {
    assert.deepEqual(uw.parseSessionTerminalUsage(null, 'codex'), { contextRemainingPct: null, weeklyRemainingPct: null, fiveHourRemainingPct: null, source: null });
    assert.deepEqual(uw.parseSessionTerminalUsage(undefined, 'claude'), { contextRemainingPct: null, weeklyRemainingPct: null, fiveHourRemainingPct: null, source: null });
  });
});

describe('lib/usage-windows — buildSessionUsageReadings (#2787)', () => {
  // `startedAt` as `store.sessions` actually serves it: a SQLite
  // `datetime('now')` STRING, never epoch ms (the BLOCKING finding this
  // fixture is shaped to catch — see `_launchTimestampMs`'s own doc comment).
  const SESSIONS = [
    { id: 1, projectId: 10, engineId: 'claude', tmuxSession: 'proj-a', startedAt: '2026-11-02 18:00:00' },
    { id: 2, projectId: 20, engineId: 'codex', tmuxSession: 'proj-b', startedAt: '2026-11-02 18:05:00' }
  ];
  const PROJECTS = new Map([
    [10, { id: 10, name: 'proj-a', path: '/repo/a' }],
    [20, { id: 20, name: 'proj-b', path: '/repo/b' }]
  ]);

  it('combines a pane-parsed context reading with a calibrated quota reading into one "combined" row', async () => {
    uw.calibrateUsage({ provider: 'claude', weeklyPct: 40, fiveHourPct: 8 });
    const readings = await uw.buildSessionUsageReadings({
      sessions: [SESSIONS[0]],
      projects: PROJECTS,
      capturePaneOutput: async () => '  proj-a (main) | Sonnet 5 (1M context) | 55% left',
      getActiveModel: async () => ({ engine: 'claude', model: 'claude-sonnet-5' }),
      now: 123456
    });
    assert.equal(readings.length, 1);
    const r = readings[0];
    assert.equal(r.sessionId, 1);
    assert.equal(r.projectId, 10);
    assert.equal(r.projectName, 'proj-a');
    assert.equal(r.engine, 'claude');
    assert.equal(r.provider, 'claude');
    assert.equal(r.model, 'claude-sonnet-5');
    assert.equal(r.contextRemainingPct, 55);
    assert.equal(r.weeklyRemainingPct, 40);
    assert.equal(r.fiveHourRemainingPct, 8);
    assert.equal(r.source, 'combined');
    assert.equal(r.observedAt, new Date(123456).toISOString());
    // fiveHourPct 8 <= the default 12% hand-off threshold.
    assert.equal(r.lowUsageHandOffRecommended, true);
    assert.match(r.handOffReason, /5-hour 8%/);
  });

  it('a session with no calibration on file and no pane match gets an all-null, non-crashing row, sourced "none" with a null observedAt (#2787 Round 2, Critic C4)', async () => {
    const readings = await uw.buildSessionUsageReadings({
      sessions: [SESSIONS[1]],
      projects: PROJECTS,
      capturePaneOutput: async () => null,
      getActiveModel: async () => null
    });
    assert.equal(readings.length, 1);
    const r = readings[0];
    assert.equal(r.contextRemainingPct, null);
    assert.equal(r.weeklyRemainingPct, null);
    assert.equal(r.fiveHourRemainingPct, null);
    assert.equal(r.model, null);
    assert.equal(r.source, 'none');
    assert.equal(r.observedAt, null);
    assert.equal(r.lowUsageHandOffRecommended, false);
    assert.equal(r.handOffReason, null);
  });

  it('a calibration-only session (no pane match, quota from calibration alone) is sourced "provider-window"', async () => {
    uw.calibrateUsage({ provider: 'claude', weeklyPct: 30 });
    const readings = await uw.buildSessionUsageReadings({
      sessions: [SESSIONS[0]],
      projects: PROJECTS,
      capturePaneOutput: async () => null,
      getActiveModel: async () => null
    });
    const r = readings[0];
    assert.equal(r.contextRemainingPct, null);
    assert.equal(r.weeklyRemainingPct, 30);
    assert.equal(r.source, 'provider-window');
    assert.ok(r.observedAt);
  });

  it('prefers a live Codex pane weekly reading over operator calibration when both are present (#2787 Round 2)', async () => {
    uw.calibrateUsage({ provider: 'codex', weeklyPct: 50, fiveHourPct: 20 });
    const readings = await uw.buildSessionUsageReadings({
      sessions: [SESSIONS[1]],
      projects: PROJECTS,
      capturePaneOutput: async () => '  GPT-6-Sol medium · Ready · never · Context 43% left · weekly 7% left',
      getActiveModel: async () => null
    });
    const r = readings[0];
    assert.equal(r.weeklyRemainingPct, 7, 'the live pane reading (7%) wins over the stale calibration (50%)');
    assert.equal(r.fiveHourRemainingPct, 20, 'fiveHourRemainingPct has no pane source, so calibration still supplies it');
    assert.equal(r.source, 'combined', 'context+weekly are pane-sourced, fiveHourRemainingPct is calibration-sourced — a genuine mix');
  });

  it('a capturePaneOutput rejection is swallowed — one bad session never throws out the whole fleet-wide read', async () => {
    const readings = await uw.buildSessionUsageReadings({
      sessions: SESSIONS,
      projects: PROJECTS,
      capturePaneOutput: async (tmuxSession) => {
        if (tmuxSession === 'proj-a') throw new Error('tmux session does not exist');
        return '  GPT-6-Astra default · Ready · never · Context 30% left';
      },
      getActiveModel: async () => null
    });
    assert.equal(readings.length, 2, 'both sessions still get a row');
    assert.equal(readings[0].contextRemainingPct, null);
    assert.equal(readings[1].contextRemainingPct, 30);
  });

  it('honors a caller-supplied lowUsageHandoffThresholdPct, overriding the 12% default', async () => {
    const readings = await uw.buildSessionUsageReadings({
      sessions: [SESSIONS[0]],
      projects: PROJECTS,
      capturePaneOutput: async () => '  proj-a (main) | Sonnet 5 (1M context) | 20% left',
      getActiveModel: async () => null,
      lowUsageHandoffThresholdPct: 25
    });
    assert.equal(readings[0].lowUsageHandOffRecommended, true, '20% is at or below the overridden 25% threshold');
  });

  it('does not recommend a hand-off above the default 12% threshold', async () => {
    const readings = await uw.buildSessionUsageReadings({
      sessions: [SESSIONS[0]],
      projects: PROJECTS,
      capturePaneOutput: async () => '  proj-a (main) | Sonnet 5 (1M context) | 50% left',
      getActiveModel: async () => null
    });
    assert.equal(readings[0].lowUsageHandOffRecommended, false);
  });

  it('converts the session\'s SQLite-string startedAt to epoch ms before calling getActiveModel (BLOCKING finding, rev-20261102T192012Z-68f2d3e9): a trusted-source reader fails CLOSED on a non-numeric startedAtMs, so the raw string must never reach it', async () => {
    let seenDeps = null;
    await uw.buildSessionUsageReadings({
      sessions: [SESSIONS[0]],
      projects: PROJECTS,
      capturePaneOutput: async () => null,
      getActiveModel: async (engineId, tmuxSession, deps) => { seenDeps = deps; return null; }
    });
    assert.ok(Number.isFinite(seenDeps.startedAtMs), 'startedAtMs must be a finite epoch-ms number, not the raw SQLite datetime string');
    assert.equal(seenDeps.startedAtMs, Date.parse('2026-11-02T18:00:00Z'));
  });

  it('accepts `projects` as a plain array, not only a Map', async () => {
    const readings = await uw.buildSessionUsageReadings({
      sessions: [SESSIONS[0]],
      projects: [{ id: 10, name: 'proj-a', path: '/repo/a' }],
      capturePaneOutput: async () => null,
      getActiveModel: async () => null
    });
    assert.equal(readings[0].projectName, 'proj-a');
  });
});

describe('lib/usage-windows — buildSessionUsageReadings SWR cache (#3332)', () => {
  // Deliberately NOT injecting capturePaneOutput/getActiveModel/now: that is
  // exactly the production call shape the cache exists for
  // (`_sessionUsageReadingCacheEligible`) — a call naming any of them opts
  // out, per every OTHER test in this file. `tmux.readPaneAsync` is mocked
  // the same way `lib/routes/sessions`'s own tests mock it, so this suite
  // can count real capture calls without spawning a real tmux process.
  const tmux = require('../lib/tmux');
  const _readPaneAsync = tmux.readPaneAsync;
  let captureCalls;

  beforeEach(() => {
    uw._resetSessionUsageReadingCacheForTests();
    captureCalls = 0;
    tmux.readPaneAsync = async () => { captureCalls += 1; return { cap: { lines: [`call-${captureCalls}`] }, err: null }; };
  });

  afterEach(() => {
    tmux.readPaneAsync = _readPaneAsync;
    uw._resetSessionUsageReadingCacheForTests();
  });

  const session = { id: 501, projectId: 10, engineId: 'claude', tmuxSession: 'cache-proj', startedAt: '2026-11-27 10:00:00' };
  const CACHE_PROJECTS = new Map([[10, { id: 10, name: 'cache-proj', path: '/repo/cache-proj' }]]);

  it('a second call within the TTL serves the cached reading with no new capture at all', async () => {
    const first = await uw.buildSessionUsageReadings({ sessions: [session], projects: CACHE_PROJECTS });
    assert.equal(captureCalls, 1);
    const second = await uw.buildSessionUsageReadings({ sessions: [session], projects: CACHE_PROJECTS });
    assert.equal(captureCalls, 1, 'a fresh-enough cache entry must not trigger a second capture');
    assert.deepEqual(second, first);
  });

  it('a call past the TTL serves the stale reading immediately, then refreshes it in the background', async () => {
    // Lowered rather than waited out: a test seam distinct from
    // capturePaneOutput/getActiveModel/getCalibration/now, so this call
    // stays cache-ELIGIBLE (#3332) -- exercising the real cache engine on a
    // cheap clock, not bypassing it the way injecting `opts.now` would.
    uw._setSessionUsageReadingSwrTtlMsForTests(10);
    await uw.buildSessionUsageReadings({ sessions: [session], projects: CACHE_PROJECTS });
    assert.equal(captureCalls, 1);
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Past the (now 10ms) TTL: this call must return WITHOUT waiting on a
    // second capture (stale-while-revalidate) -- it resolves before the
    // background revalidation's own capture call could possibly have run.
    const before = captureCalls;
    const readings = await uw.buildSessionUsageReadings({ sessions: [{ ...session }], projects: CACHE_PROJECTS });
    assert.equal(captureCalls, before + 1, 'exactly one capture started: the background revalidation, not a second foreground one');
    assert.equal(readings[0].sessionId, session.id, 'the stale reading served is still a usable answer for this session');

    await Promise.all(uw._pendingSessionUsageRevalidationsForTests());
    assert.equal(captureCalls, 2, 'the background revalidation ran exactly once, now awaited to completion');
    const cached = uw._sessionUsageReadingCacheForTests().get(session.id);
    assert.ok(cached.reading.source !== undefined, 'the cache now holds the revalidated reading');
  });

  it('two concurrent calls past the TTL share ONE revalidation, not two', async () => {
    uw._setSessionUsageReadingSwrTtlMsForTests(10);
    await uw.buildSessionUsageReadings({ sessions: [session], projects: CACHE_PROJECTS });
    assert.equal(captureCalls, 1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await Promise.all([
      uw.buildSessionUsageReadings({ sessions: [session], projects: CACHE_PROJECTS }),
      uw.buildSessionUsageReadings({ sessions: [session], projects: CACHE_PROJECTS })
    ]);
    await Promise.all(uw._pendingSessionUsageRevalidationsForTests());
    assert.equal(captureCalls, 2, 'one revalidation serves both concurrent stale reads, never two stacked captures');
  });

  it('a session id reused by a DIFFERENT session (ended, then reused) is never served the old session\'s cached reading', async () => {
    await uw.buildSessionUsageReadings({ sessions: [session], projects: CACHE_PROJECTS });
    assert.equal(captureCalls, 1);
    // Same numeric id, but a different tmux session and start time -- the
    // real shape a wrapped-then-reused session row would have (#3332).
    const reused = { ...session, tmuxSession: 'a-totally-different-session', startedAt: '2026-11-27 11:30:00' };
    const readings = await uw.buildSessionUsageReadings({ sessions: [reused], projects: CACHE_PROJECTS });
    assert.equal(captureCalls, 2, 'the id-reused session must get its OWN fresh capture, never the old one\'s cached reading');
    assert.equal(readings[0].sessionId, reused.id);
  });

  it('_resetSessionUsageReadingCacheForTests actually empties the cache', async () => {
    await uw.buildSessionUsageReadings({ sessions: [session], projects: CACHE_PROJECTS });
    assert.ok(uw._sessionUsageReadingCacheForTests().size > 0);
    uw._resetSessionUsageReadingCacheForTests();
    assert.equal(uw._sessionUsageReadingCacheForTests().size, 0);
  });

  it('documents the real default TTL (#3332 tests lower it; production never overrides it)', () => {
    assert.equal(uw.SESSION_USAGE_READING_SWR_TTL_MS, 5000);
  });
});

describe('lib/routes/sessions — GET /api/usage/sessions (#2787)', () => {
  const sessionsRoutes = require('../lib/routes/sessions');
  const { matchRoute } = require('../lib/routes/_kernel');

  /**
   * A minimal fake `http.ServerResponse`, capturing what `jsonResponse`/
   * `errorResponse` write rather than opening a real socket.
   * @returns {{res: object, status: () => number, body: () => object}}
   */
  function fakeRes() {
    let status = null;
    let chunks = '';
    const res = {
      writeHead(code) { status = code; },
      end(body) { chunks = body || ''; }
    };
    return { res, status: () => status, body: () => (chunks ? JSON.parse(chunks) : null) };
  }

  before(() => {
    sessionsRoutes.register({});
  });

  // These routes have no injectable `capturePaneOutput` seam of their own
  // (`_buildUsageSessionReadings` calls `buildSessionUsageReadings` with
  // none, so it falls back to `_defaultCapturePaneOutput`'s real
  // `tmux.readPaneAsync`). Stubbed here so these route tests never spawn a
  // real `tmux capture-pane -t route-proj` against the default tmux server —
  // CI's "large" suite runs this file alongside test/tmux-tcc.test.js, which
  // exercises that same default server concurrently.
  const tmux = require('../lib/tmux');
  const _readPaneAsync = tmux.readPaneAsync;

  beforeEach(() => {
    store.projects.create({ name: 'route-proj', path: '/repo/route-proj', engine: 'claude' });
    tmux.readPaneAsync = async () => ({ cap: { lines: [] }, err: null });
  });

  afterEach(() => {
    for (const p of store.projects.list()) store.projects.delete(p.id);
    tmux.readPaneAsync = _readPaneAsync;
  });

  it('GET /api/usage/sessions returns one row per live session, with no live sessions returning an empty list', async () => {
    const { handler, params } = matchRoute('GET', '/api/usage/sessions');
    const { res, status, body } = fakeRes();
    await handler({ url: '/api/usage/sessions', headers: {} }, res, params);
    assert.equal(status(), 200);
    assert.deepEqual(body(), { sessions: [] });
  });

  it('GET /api/usage/sessions/:sessionId answers 200 with that session\'s own reading on the success path (Critic BLOCKING: previously untested)', async () => {
    const project = store.projects.list()[0];
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'route-proj' });
    try {
      const { handler, params } = matchRoute('GET', `/api/usage/sessions/${session.id}`);
      const { res, status, body } = fakeRes();
      await handler({ url: `/api/usage/sessions/${session.id}`, headers: {} }, res, params);
      assert.equal(status(), 200);
      const reading = body();
      assert.equal(reading.sessionId, session.id);
      assert.equal(reading.projectId, project.id);
      assert.equal(reading.engine, 'claude');
      // The single-object shape, not { sessions: [...] } — distinct from the list route.
      assert.equal(Array.isArray(reading), false);
      assert.ok('contextRemainingPct' in reading);
    } finally {
      store.sessions.wrap(session.id, 'test cleanup');
    }
  });

  it('GET /api/usage/sessions/:sessionId forwards ?lowUsageHandoffThresholdPct= the same way the list route does (Critic WARNING: previously dropped silently)', async () => {
    const project = store.projects.list()[0];
    const session = store.sessions.start({ projectId: project.id, engineId: 'codex', tmuxSession: 'route-proj-threshold' });
    uw.calibrateUsage({ provider: 'codex', fiveHourPct: 20 }); // above the default 12%, below a raised 25%
    try {
      const { handler, params } = matchRoute('GET', `/api/usage/sessions/${session.id}`);
      const { res, status, body } = fakeRes();
      await handler({ url: `/api/usage/sessions/${session.id}?lowUsageHandoffThresholdPct=25`, headers: {} }, res, params);
      assert.equal(status(), 200);
      assert.equal(body().lowUsageHandOffRecommended, true, '20% is at or below the overridden 25% threshold, forwarded from the query string');
    } finally {
      store.sessions.wrap(session.id, 'test cleanup');
    }
  });

  it('GET /api/usage/sessions/:sessionId answers 404 for a session with no live reading', async () => {
    const { handler, params } = matchRoute('GET', '/api/usage/sessions/999999');
    const { res, status, body } = fakeRes();
    await handler({ url: '/api/usage/sessions/999999', headers: {} }, res, params);
    assert.equal(status(), 404);
    assert.equal(body().code, 'SESSION_NOT_FOUND');
  });

  it('GET /api/usage/sessions/:sessionId answers 400 for a non-numeric sessionId', async () => {
    const { handler, params } = matchRoute('GET', '/api/usage/sessions/not-a-number');
    const { res, status, body } = fakeRes();
    await handler({ url: '/api/usage/sessions/not-a-number', headers: {} }, res, params);
    assert.equal(status(), 400);
    assert.equal(body().code, 'INVALID_SESSION_ID');
  });

  it('GET /api/usage/sessions filters by ?engine=', async () => {
    const project = store.projects.list()[0];
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'route-proj' });
    try {
      const { handler, params } = matchRoute('GET', '/api/usage/sessions');
      const { res, status, body } = fakeRes();
      await handler({ url: '/api/usage/sessions?engine=codex', headers: {} }, res, params);
      assert.equal(status(), 200);
      assert.deepEqual(body().sessions, [], 'the one live session is claude, not codex, so the engine filter excludes it');
    } finally {
      store.sessions.wrap(session.id, 'test cleanup');
    }
  });

  it('GET /api/usage/sessions answers 400 for a non-numeric ?projectId= rather than silently returning no rows (Critic R-3 secondary note)', async () => {
    const { handler, params } = matchRoute('GET', '/api/usage/sessions');
    const { res, status, body } = fakeRes();
    await handler({ url: '/api/usage/sessions?projectId=not-a-number', headers: {} }, res, params);
    assert.equal(status(), 400);
    assert.equal(body().code, 'INVALID_PROJECT_ID');
  });

  it('GET /api/usage/sessions filters by ?projectId= (BLOCKING finding, rev-20261102T192012Z-68f2d3e9: this filter was previously untested)', async () => {
    const projectA = store.projects.list()[0];
    const projectB = store.projects.create({ name: 'route-proj-b', path: '/repo/route-proj-b', engine: 'claude' });
    const sessionA = store.sessions.start({ projectId: projectA.id, engineId: 'claude', tmuxSession: 'route-proj' });
    const sessionB = store.sessions.start({ projectId: projectB.id, engineId: 'claude', tmuxSession: 'route-proj-b' });
    try {
      const { handler, params } = matchRoute('GET', '/api/usage/sessions');
      const { res, status, body } = fakeRes();
      await handler({ url: `/api/usage/sessions?projectId=${projectB.id}`, headers: {} }, res, params);
      assert.equal(status(), 200);
      const ids = body().sessions.map((r) => r.sessionId);
      assert.deepEqual(ids, [sessionB.id], 'only the session under the requested projectId is returned');
    } finally {
      store.sessions.wrap(sessionA.id, 'test cleanup');
      store.sessions.wrap(sessionB.id, 'test cleanup');
      store.projects.delete(projectB.id);
    }
  });

  it('GET /api/usage/sessions filters by ?lowOnly=true (BLOCKING finding, rev-20261102T192012Z-68f2d3e9: this filter was previously untested)', async () => {
    uw.calibrateUsage({ provider: 'codex', fiveHourPct: 3 }); // well under the 12% default hand-off threshold
    const project = store.projects.list()[0];
    const lowSession = store.sessions.start({ projectId: project.id, engineId: 'codex', tmuxSession: 'route-proj-low' });
    const okSession = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'route-proj-ok' });
    try {
      const { handler, params } = matchRoute('GET', '/api/usage/sessions');
      const { res, status, body } = fakeRes();
      await handler({ url: '/api/usage/sessions?lowOnly=true', headers: {} }, res, params);
      assert.equal(status(), 200);
      const ids = body().sessions.map((r) => r.sessionId);
      assert.deepEqual(ids, [lowSession.id], 'only the calibrated-low (codex, 3% five-hour) session passes ?lowOnly=true');
    } finally {
      store.sessions.wrap(lowSession.id, 'test cleanup');
      store.sessions.wrap(okSession.id, 'test cleanup');
    }
  });
});

describe('lib/usage-windows — three engines (#3085, Ruling A753)', () => {
  afterEach(() => {
    uw._resetUsageWindowsCacheForTests();
  });

  /** Nothing to read anywhere: every provider's tree is empty. */
  const EMPTY = { readdir: () => [], stat: () => ({ mtimeMs: 1, size: 1 }), readFile: () => '' };

  it('reports all four providers in byProviderModel and calibration, even with no records', () => {
    const result = uw.getUsageWindows({ deps: EMPTY, aggregatesStore: { upsertMany: () => {} } });
    assert.deepEqual(Object.keys(result.byProviderModel).sort(), ['antigravity', 'claude', 'codex', 'grok']);
    for (const p of ['antigravity', 'claude', 'codex', 'grok']) assert.deepEqual(result.byProviderModel[p], {}, p);
    assert.deepEqual(Object.keys(result.calibration).sort(), ['antigravity', 'claude', 'codex', 'grok']);
    assert.equal(result.calibration.antigravity, null);
    assert.equal(result.calibration.grok, null, 'getCalibration reads grok as null too, even though it is not calibration-ready yet');
  });

  it('splits a bounded scan budget fairly, so a large slow Claude tree cannot starve Codex', () => {
    const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const codexReads = [];
    const truncated = { any: false };
    const deps = {
      readdir: (dir) => (String(dir).includes('fake-claude') || String(dir).includes('fake-codex')
        ? Array.from({ length: 10 }, (_, i) => ({ name: `f${i}.jsonl`, isFile: () => true })) : []),
      stat: () => ({ mtimeMs: 1000, size: 1 }),
      readFile: (file) => {
        if (String(file).includes('fake-claude')) sleepSync(150);
        else codexReads.push(file);
        return '';
      },
      scanDeadlineMs: Date.now() + 600,
      truncated
    };
    uw.getUsageWindows({
      deps, claudeProjectsDir: '/fake-claude', codexSessionsDir: '/fake-codex', antigravityBrainDir: '/fake-agy',
      aggregatesStore: { upsertMany: () => {} }
    });
    // A shared deadline lets Claude's 10 x 150ms spend all 600ms and Codex
    // reads nothing; with fair slices Claude stops at its share and Codex,
    // whose files are instant, reads every one of them.
    assert.equal(codexReads.length, 10, `Codex was starved (${codexReads.length} of 10 read)`);
    assert.equal(truncated.any, true, 'Claude\'s cut-short slice still marks the pass truncated');
  });

  it('records an operator calibration for each of the three providers, and persists Antigravity\'s', () => {
    for (const provider of ['claude', 'codex', 'antigravity']) {
      assert.equal(uw.calibrateUsage({ provider, weeklyPct: 10, fiveHourPct: 20 }).ok, true, provider);
    }
    const agy = store.usageCalibration.get('antigravity');
    assert.equal(agy.weeklyPct, 10);
    assert.equal(agy.fiveHourPct, 20);
  });

});

describe('lib/usage-windows — the Codex 5-hour quota item (#3085, Ruling A753)', () => {
  it('reads "5h NN% left" and "5-hour NN% left" from a Codex status row, alongside weekly', () => {
    const a = uw.parseSessionTerminalUsage('  GPT-6-Sol medium · Ready · Context 43% left · 5h 20% left · weekly 1% left', 'codex');
    assert.deepEqual(a, { contextRemainingPct: 43, weeklyRemainingPct: 1, fiveHourRemainingPct: 20, source: 'terminal-statusline' });
    const b = uw.parseSessionTerminalUsage('  GPT-6-Sol · Context 9% left · 5-hour 7% left', 'codex');
    assert.equal(b.fiveHourRemainingPct, 7);
    assert.equal(b.weeklyRemainingPct, null);
  });

  it('never reads a 5-hour item for Claude, and refuses a percentage over 100', () => {
    const claude = uw.parseSessionTerminalUsage('  TangleClaw (main) | 5h 20% left | Opus 5 | 77% left', 'claude');
    assert.equal(claude.fiveHourRemainingPct, null);
    const silly = uw.parseSessionTerminalUsage('  GPT-6 · Context 50% left · 5h 250% left · weekly 300% left', 'codex');
    assert.equal(silly.fiveHourRemainingPct, null);
    assert.equal(silly.weeklyRemainingPct, null);
  });

  it('prefers a live 5-hour pane reading over calibration, and still falls back to calibration without one', async () => {
    uw.calibrateUsage({ provider: 'codex', weeklyPct: 60, fiveHourPct: 90 });
    const session = { id: 7, projectId: 70, engineId: 'codex', tmuxSession: 'p7', startedAt: '2026-11-02 18:00:00' };
    const projects = new Map([[70, { id: 70, name: 'p7', path: '/repo/p7' }]]);
    const read = (pane) => uw.buildSessionUsageReadings({
      sessions: [session], projects, capturePaneOutput: async () => pane, getActiveModel: async () => null, now: 1
    }).then((r) => r[0]);
    const live = await read('  GPT-6 · Context 40% left · 5h 5% left');
    assert.equal(live.fiveHourRemainingPct, 5, 'the pane wins over the calibrated 90%');
    assert.equal(live.weeklyRemainingPct, 60, 'weekly, absent from the pane, comes from calibration');
    assert.equal(live.source, 'combined');
    assert.equal(live.lowUsageHandOffRecommended, true);
    const paneOnly = await read('  GPT-6 · Context 40% left · 5h 5% left · weekly 2% left');
    assert.equal(paneOnly.source, 'terminal-statusline', 'nothing came from calibration');
    const calOnly = await read('  GPT-6 · Context 40% left');
    assert.equal(calOnly.fiveHourRemainingPct, 90);
    assert.equal(calOnly.weeklyRemainingPct, 60);
  });

  it('gives an Antigravity session its own calibrated quota alongside its pane context reading', async () => {
    const asked = [];
    const r = await uw.buildSessionUsageReadings({
      sessions: [{ id: 8, projectId: 80, engineId: 'antigravity', tmuxSession: 'p8', startedAt: '2026-11-02 18:00:00' }],
      projects: new Map([[80, { id: 80, name: 'p8', path: '/repo/p8' }]]),
      capturePaneOutput: async () => '  p8 | Gemini | 66% left',
      getActiveModel: async () => null,
      getCalibration: (p) => { asked.push(p); return { provider: p, weeklyPct: 44, fiveHourPct: 11 }; },
      now: 1
    });
    assert.equal(r[0].engine, 'antigravity');
    assert.equal(r[0].contextRemainingPct, 66);
    assert.deepEqual(asked, ['antigravity']);
    assert.equal(r[0].weeklyRemainingPct, 44);
    assert.equal(r[0].fiveHourRemainingPct, 11);
    assert.equal(r[0].source, 'combined');
  });

});

describe('usage_calibration v83 -> v84: Antigravity becomes a calibrated provider (#3085, Ruling A758)', () => {
  // The file-wide beforeEach gives every test a fresh store, already at the
  // current schema. To exercise the migration on real data, the old v83 table
  // is swapped in, schema_version is rolled back to 83, and the store is
  // reopened: only the v84 step then runs.
  const OLD_DDL = `CREATE TABLE usage_calibration (
      provider      TEXT    PRIMARY KEY CHECK (provider IN ('claude','codex')),
      weekly_pct    REAL    CHECK (weekly_pct IS NULL OR (weekly_pct >= 0 AND weekly_pct <= 100)),
      five_hour_pct REAL    CHECK (five_hour_pct IS NULL OR (five_hour_pct >= 0 AND five_hour_pct <= 100)),
      calibrated_at INTEGER NOT NULL
    )`;

  /** Put the store back to a v83 usage_calibration holding two calibrations, then reopen it. */
  function reopenFromV83() {
    const db = store.getDb();
    db.exec('DROP TABLE usage_calibration');
    db.exec(OLD_DDL);
    db.prepare('INSERT INTO usage_calibration VALUES (?, ?, ?, ?)').run('claude', 40, 12.5, 1111);
    db.prepare('INSERT INTO usage_calibration VALUES (?, ?, ?, ?)').run('codex', null, 77, 2222);
    // A real v83 install has a v83 row; an EMPTY schema_version reads as a
    // fresh install, which is stamped current without migrating.
    db.prepare('DELETE FROM schema_version WHERE version > 83').run();
    db.prepare('INSERT INTO schema_version (version) VALUES (83)').run();
    assert.throws(() => db.prepare('INSERT INTO usage_calibration VALUES (?, ?, ?, ?)').run('antigravity', 1, 1, 1),
      /CHECK/, 'precondition: the v83 table refuses antigravity');
    store.close();
    store._setBasePath(_storeTmpDir);
    store.init();
  }

  it('a fresh store (now at the current schema version, >= 84) accepts an Antigravity calibration', () => {
    // #3373: the schema has since moved on to v85 (grok) -- this test's own
    // point is that a fresh install's `usage_calibration` already admits
    // antigravity, at whatever the current version is, not a specific
    // version number frozen in time.
    assert.ok(store.CURRENT_SCHEMA_VERSION >= 84);
    assert.equal(uw.calibrateUsage({ provider: 'antigravity', weeklyPct: 33, fiveHourPct: 66 }).ok, true);
    assert.deepEqual(
      { w: uw.getCalibration('antigravity').weeklyPct, f: uw.getCalibration('antigravity').fiveHourPct }, { w: 33, f: 66 });
  });

  it('upgrades a v83 table in place, keeping every Claude and Codex calibration exactly, and then admits Antigravity', () => {
    reopenFromV83();
    const rows = store.getDb().prepare('SELECT provider, weekly_pct, five_hour_pct, calibrated_at FROM usage_calibration ORDER BY provider').all();
    assert.deepEqual(rows.map((r) => ({ ...r })), [
      { provider: 'claude', weekly_pct: 40, five_hour_pct: 12.5, calibrated_at: 1111 },
      { provider: 'codex', weekly_pct: null, five_hour_pct: 77, calibrated_at: 2222 }
    ]);
    // #3373: reopening a v83 store now runs every pending migration, not
    // just this one -- it lands on the CURRENT version (v85, grok's own
    // step included), not frozen at 84.
    assert.equal(store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.equal(uw.calibrateUsage({ provider: 'antigravity', weeklyPct: 5 }).ok, true);
    assert.equal(uw.getCalibration('antigravity').weeklyPct, 5);
    assert.equal(uw.getCalibration('claude').weeklyPct, 40);
  });

  it('is a no-op when run again on a table that already admits Antigravity', () => {
    uw.calibrateUsage({ provider: 'codex', weeklyPct: 9 });
    const schema = require('../lib/store/_schema');
    const ddlBefore = store.getDb().prepare("SELECT sql FROM sqlite_master WHERE name = 'usage_calibration'").get().sql;
    schema._migrateUsageCalibrationAntigravityV84();
    schema._migrateUsageCalibrationAntigravityV84();
    const ddlAfter = store.getDb().prepare("SELECT sql FROM sqlite_master WHERE name = 'usage_calibration'").get().sql;
    assert.equal(ddlAfter, ddlBefore);
    assert.equal(uw.getCalibration('codex').weeklyPct, 9);
  });

  it('the v84 postcondition refuses a rebuild that lost or changed a row, or did not widen the CHECK', () => {
    const schema = require('../lib/store/_schema');
    const db = store.getDb();
    // #3373: the live store is now always at v85 (CHECK admits grok too) --
    // construct a table in EXACTLY v84's own shape (3 providers) to test
    // the v84 verify function's success path in isolation, since v85's
    // later widening is not a shape this function was ever meant to admit.
    db.exec('DROP TABLE usage_calibration');
    db.exec(`CREATE TABLE usage_calibration (
      provider      TEXT    PRIMARY KEY CHECK (provider IN ('claude','codex','antigravity')),
      weekly_pct    REAL    CHECK (weekly_pct IS NULL OR (weekly_pct >= 0 AND weekly_pct <= 100)),
      five_hour_pct REAL    CHECK (five_hour_pct IS NULL OR (five_hour_pct >= 0 AND five_hour_pct <= 100)),
      calibrated_at INTEGER NOT NULL
    )`);
    db.prepare('INSERT INTO usage_calibration VALUES (?, ?, ?, ?)').run('claude', 40, null, 1111);
    const rows = db.prepare('SELECT provider, weekly_pct, five_hour_pct, calibrated_at FROM usage_calibration ORDER BY provider').all();
    assert.doesNotThrow(() => schema._verifyUsageCalibrationAntigravityV84(rows));
    assert.throws(() => schema._verifyUsageCalibrationAntigravityV84([...rows, { provider: 'codex', weekly_pct: 1, five_hour_pct: null, calibrated_at: 2 }]),
      /rows changed across the rebuild/);
    assert.throws(() => schema._verifyUsageCalibrationAntigravityV84([{ ...rows[0], weekly_pct: 41 }]), /rows changed/);
    db.exec('DROP TABLE usage_calibration');
    db.exec("CREATE TABLE usage_calibration (provider TEXT PRIMARY KEY CHECK (provider IN ('claude','codex')), weekly_pct REAL, five_hour_pct REAL, calibrated_at INTEGER NOT NULL)");
    assert.throws(() => schema._verifyUsageCalibrationAntigravityV84([]), /without "antigravity" in its provider CHECK/);
  });

  it('every provider usage windows reports can now be calibrated, and nothing else', () => {
    // #3373: grok joined too, in its own v84->v85 migration below -- this
    // test only exercises the v83->v84 (Antigravity) step, so it stays
    // scoped to the 3 providers that migration itself admits.
    for (const provider of ['claude', 'codex', 'antigravity']) assert.equal(uw.calibrateUsage({ provider, weeklyPct: 50 }).ok, true, provider);
    const bad = uw.calibrateUsage({ provider: 'gemini', weeklyPct: 50 });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(' '), /provider must be one of claude, codex, antigravity, grok/);
  });
});

describe('usage_calibration v84 -> v85: Grok becomes a calibrated provider (#3373)', () => {
  // Same technique as the v83->v84 suite above: swap in the OLD (v84) table
  // shape, roll schema_version back to 84, reopen the store so only the v85
  // step runs.
  const OLD_DDL = `CREATE TABLE usage_calibration (
      provider      TEXT    PRIMARY KEY CHECK (provider IN ('claude','codex','antigravity')),
      weekly_pct    REAL    CHECK (weekly_pct IS NULL OR (weekly_pct >= 0 AND weekly_pct <= 100)),
      five_hour_pct REAL    CHECK (five_hour_pct IS NULL OR (five_hour_pct >= 0 AND five_hour_pct <= 100)),
      calibrated_at INTEGER NOT NULL
    )`;

  /** Put the store back to a v84 usage_calibration holding three calibrations, then reopen it. */
  function reopenFromV84() {
    const db = store.getDb();
    db.exec('DROP TABLE usage_calibration');
    db.exec(OLD_DDL);
    db.prepare('INSERT INTO usage_calibration VALUES (?, ?, ?, ?)').run('claude', 40, 12.5, 1111);
    db.prepare('INSERT INTO usage_calibration VALUES (?, ?, ?, ?)').run('codex', null, 77, 2222);
    db.prepare('INSERT INTO usage_calibration VALUES (?, ?, ?, ?)').run('antigravity', 20, 30, 3333);
    // A real v84 install has a v84 row; an EMPTY schema_version reads as a
    // fresh install, which is stamped current without migrating.
    db.prepare('DELETE FROM schema_version WHERE version > 84').run();
    db.prepare('INSERT INTO schema_version (version) VALUES (84)').run();
    assert.throws(() => db.prepare('INSERT INTO usage_calibration VALUES (?, ?, ?, ?)').run('grok', 1, 1, 1),
      /CHECK/, 'precondition: the v84 table refuses grok');
    store.close();
    store._setBasePath(_storeTmpDir);
    store.init();
  }

  it('a fresh store accepts a Grok calibration', () => {
    assert.equal(uw.calibrateUsage({ provider: 'grok', weeklyPct: 33, fiveHourPct: 66 }).ok, true);
    assert.deepEqual(
      { w: uw.getCalibration('grok').weeklyPct, f: uw.getCalibration('grok').fiveHourPct }, { w: 33, f: 66 });
  });

  it('upgrades a v84 table in place, keeping every existing calibration exactly, and then admits Grok', () => {
    reopenFromV84();
    const rows = store.getDb().prepare('SELECT provider, weekly_pct, five_hour_pct, calibrated_at FROM usage_calibration ORDER BY provider').all();
    assert.deepEqual(rows.map((r) => ({ ...r })), [
      { provider: 'antigravity', weekly_pct: 20, five_hour_pct: 30, calibrated_at: 3333 },
      { provider: 'claude', weekly_pct: 40, five_hour_pct: 12.5, calibrated_at: 1111 },
      { provider: 'codex', weekly_pct: null, five_hour_pct: 77, calibrated_at: 2222 }
    ]);
    assert.equal(store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.equal(uw.calibrateUsage({ provider: 'grok', weeklyPct: 5 }).ok, true);
    assert.equal(uw.getCalibration('grok').weeklyPct, 5);
    assert.equal(uw.getCalibration('claude').weeklyPct, 40);
  });

  it('is a no-op when run again on a table that already admits Grok', () => {
    uw.calibrateUsage({ provider: 'codex', weeklyPct: 9 });
    const schema = require('../lib/store/_schema');
    const ddlBefore = store.getDb().prepare("SELECT sql FROM sqlite_master WHERE name = 'usage_calibration'").get().sql;
    schema._migrateUsageCalibrationGrokV85();
    schema._migrateUsageCalibrationGrokV85();
    const ddlAfter = store.getDb().prepare("SELECT sql FROM sqlite_master WHERE name = 'usage_calibration'").get().sql;
    assert.equal(ddlAfter, ddlBefore);
    assert.equal(uw.getCalibration('codex').weeklyPct, 9);
  });

  it('the v85 postcondition refuses a rebuild that lost or changed a row, or did not widen the CHECK', () => {
    const schema = require('../lib/store/_schema');
    uw.calibrateUsage({ provider: 'claude', weeklyPct: 40, calibratedAt: 1111 });
    const rows = store.getDb().prepare('SELECT provider, weekly_pct, five_hour_pct, calibrated_at FROM usage_calibration ORDER BY provider').all();
    assert.doesNotThrow(() => schema._verifyUsageCalibrationGrokV85(rows));
    assert.throws(() => schema._verifyUsageCalibrationGrokV85([...rows, { provider: 'codex', weekly_pct: 1, five_hour_pct: null, calibrated_at: 2 }]),
      /rows changed across the rebuild/);
    assert.throws(() => schema._verifyUsageCalibrationGrokV85([{ ...rows[0], weekly_pct: 41 }]), /rows changed/);
    const db = store.getDb();
    db.exec('DROP TABLE usage_calibration');
    db.exec("CREATE TABLE usage_calibration (provider TEXT PRIMARY KEY CHECK (provider IN ('claude','codex','antigravity')), weekly_pct REAL, five_hour_pct REAL, calibrated_at INTEGER NOT NULL)");
    assert.throws(() => schema._verifyUsageCalibrationGrokV85([]), /without "grok" in its provider CHECK/);
  });

  it('every provider usage windows reports can now be calibrated, and nothing else', () => {
    for (const provider of ['claude', 'codex', 'antigravity', 'grok']) assert.equal(uw.calibrateUsage({ provider, weeklyPct: 50 }).ok, true, provider);
    const bad = uw.calibrateUsage({ provider: 'gemini', weeklyPct: 50 });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(' '), /provider must be one of claude, codex, antigravity, grok/);
  });
});

describe('lib/usage-windows — large transcript history does not overflow the call stack (#3109)', () => {
  afterEach(() => {
    uw._resetUsageWindowsCacheForTests();
  });

  const RECORD_COUNT = 120000;

  /**
   * A single fake `.jsonl` file's text holding `RECORD_COUNT` valid Claude
   * assistant-usage lines — enough on its own to overflow a spread-into-a-
   * function-call accumulator (`fn.push(...bigArray)` / `fn(...bigArray)`),
   * well past V8's ~65,536-argument call limit, without ever touching disk.
   */
  function hugeClaudeTranscriptText() {
    const lines = new Array(RECORD_COUNT);
    for (let i = 0; i < RECORD_COUNT; i++) {
      lines[i] = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(1700000000000 + i).toISOString(),
        message: { model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 1 } }
      });
    }
    return lines.join('\n');
  }

  it('parseClaudeTranscripts reads a single 120,000-record file without a RangeError (the per-file accumulation in _scanFiles)', () => {
    const text = hugeClaudeTranscriptText();
    const deps = {
      readdir: () => [{ name: 'huge.jsonl', isFile: () => true }],
      readFile: () => text
    };
    const records = uw.parseClaudeTranscripts('/fake/claude-huge', deps);
    assert.equal(records.length, RECORD_COUNT);
  });

  it('getUsageWindows composes a 120,000-record scan without a RangeError (the cross-provider accumulation in _computeUsageWindows)', () => {
    const text = hugeClaudeTranscriptText();
    const deps = {
      readdir: (dir) => (dir === '/fake/claude-huge' ? [{ name: 'huge.jsonl', isFile: () => true }] : []),
      readFile: () => text
    };
    const result = uw.getUsageWindows({
      claudeProjectsDir: '/fake/claude-huge',
      codexSessionsDir: '/fake/codex-empty',
      antigravityBrainDir: '/fake/ag-empty',
      // All synthetic records land in [1700000000000, 1700000000000 +
      // RECORD_COUNT) — placing "now" just past the last one puts the whole
      // batch inside the fiveHour window, so the assertion below proves
      // every record survived the scan, not just that nothing threw.
      nowMs: 1700000000000 + RECORD_COUNT,
      deps
    });
    assert.equal(result.complete, true);
    assert.equal(result.byProviderModel.claude['claude-sonnet-5'].fiveHour.totalTokens, RECORD_COUNT * 2);
  });
});

/**
 * A minimal `{get, set}` probe store this file's own tests inject, so none
 * of them touch `_defaultProbeStore`'s real flat file under this machine's
 * TangleClaw home directory (the same isolation discipline `beforeEach`
 * above already applies to `store.usageCalibration`).
 * @returns {{data: object, get: function(string): (object|null), set: function(string, object): void}}
 */
function fakeProbeStore() {
  return {
    data: {},
    get(key) { return this.data[key] || null; },
    set(key, value) { this.data[key] = value; }
  };
}

describe('lib/usage-windows — #3132 automated CLI usage probe', () => {
  // A probe creates the folder it starts its CLI in, under the TangleClaw
  // home, even when the CLI itself is stubbed. Point the home at a temp
  // directory so no test here writes to this machine's real one (#3931).
  let probeHome;
  let savedTangleclawHome;

  beforeEach(() => {
    savedTangleclawHome = process.env.TANGLECLAW_HOME;
    probeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-usage-probe-unit-'));
    process.env.TANGLECLAW_HOME = probeHome;
  });

  afterEach(() => {
    uw._stopUsageProbeSchedulerForTests();
    uw._resetInFlightProbesForTests();
    if (savedTangleclawHome === undefined) delete process.env.TANGLECLAW_HOME;
    else process.env.TANGLECLAW_HOME = savedTangleclawHome;
    fs.rmSync(probeHome, { recursive: true, force: true });
  });

  describe('_parseClaudeUsageCli (fixtures: `claude -p "/usage"`, verified live 2026-11-16)', () => {
    it('parses the "<h>:<mm><am|pm>" reset form', () => {
      const text = [
        'You are currently using your subscription to power your Claude Code usage',
        '',
        'Current week (all models): 82% used · resets Nov 19 at 4:59am (America/Los_Angeles)',
        'Current week (Fable): 2% used · resets Nov 19 at 4:59am (America/Los_Angeles)',
        ''
      ].join('\n');
      const nowMs = Date.UTC(2026, 10, 16, 12, 0); // Mon Nov 16 2026, before the reset
      const parsed = uw._parseClaudeUsageCli(text, nowMs);
      assert.equal(parsed.weeklyRemainingPct, 18); // 100 - 82
      assert.equal(parsed.weeklyResetAt, new Date(Date.UTC(2026, 10, 19, 12, 59)).toISOString()); // 4:59am PST = UTC-8
      assert.equal(parsed.subTiers.fable.weeklyRemainingPct, 98);
      assert.equal(parsed.subTiers.fable.weeklyResetAt, parsed.weeklyResetAt);
    });

    it('parses the "<h><am|pm>" reset form with no minutes clause (the CLI\'s own text varies this way)', () => {
      const text = 'Current week (all models): 82% used · resets Nov 19 at 5am (America/Los_Angeles)';
      const nowMs = Date.UTC(2026, 10, 16, 12, 0);
      const parsed = uw._parseClaudeUsageCli(text, nowMs);
      assert.equal(parsed.weeklyResetAt, new Date(Date.UTC(2026, 10, 19, 13, 0)).toISOString());
    });

    it('reads the reset time past the "day N of N" part, as Claude Code 2.1.358 prints it (#3936)', () => {
      const text = [
        'You are currently using your subscription to power your Claude Code usage',
        '',
        'Current week (all models): 40% used · day 3 of 7 · resets Dec 28 at 5am (America/Los_Angeles)',
        'Current week (Fable): 2% used · resets Dec 28 at 5am (America/Los_Angeles)',
        ''
      ].join('\n');
      const parsed = uw._parseClaudeUsageCli(text, Date.UTC(2026, 11, 24, 12, 0));
      assert.equal(parsed.weeklyRemainingPct, 60); // 100 - 40
      assert.equal(parsed.weeklyResetAt, new Date(Date.UTC(2026, 11, 28, 13, 0)).toISOString()); // 5am PST = UTC-8
      assert.equal(parsed.subTiers.fable.weeklyResetAt, parsed.weeklyResetAt);
    });

    it('skips any other parts before the reset time, on each of the three lines (#3936)', () => {
      const read = (label, parts) => uw._parseClaudeUsageCli(
        `${label}: 40% used · ${parts}resets Dec 28 at 5am (America/Los_Angeles)`, Date.UTC(2026, 11, 24, 12, 0));
      const resetAt = new Date(Date.UTC(2026, 11, 28, 13, 0)).toISOString();
      for (const parts of ['', 'day 3 of 7 · ', 'day 3 of 7 · on track · ']) {
        assert.equal(read('Current week (all models)', parts).weeklyResetAt, resetAt, parts);
        assert.equal(read('Current week (Fable)', parts).subTiers.fable.weeklyResetAt, resetAt, parts);
        assert.equal(read('Current session (5h)', parts).fiveHourResetAt, resetAt, parts);
      }
    });

    it('never takes the next line\'s reset time for a line that has none (#3936)', () => {
      const text = [
        'Current week (all models): 40% used · day 3 of 7',
        'Current week (Fable): 2% used · resets Dec 28 at 5am (America/Los_Angeles)'
      ].join('\n');
      const parsed = uw._parseClaudeUsageCli(text, Date.UTC(2026, 11, 24, 12, 0));
      assert.equal(parsed.weeklyRemainingPct, 60);
      assert.equal(parsed.weeklyResetAt, null);
      assert.notEqual(parsed.subTiers.fable.weeklyResetAt, null);
    });

    it('returns null when neither line is present (a CLI revision that changed the wording)', () => {
      assert.equal(uw._parseClaudeUsageCli('nothing recognizable here', Date.now()), null);
    });

    it('still reads the percentage when the reset clause is absent entirely', () => {
      const parsed = uw._parseClaudeUsageCli('Current week (all models): 40% used', Date.now());
      assert.equal(parsed.weeklyRemainingPct, 60);
      assert.equal(parsed.weeklyResetAt, null);
    });

    it('resolves a December -> January reset as next year, not this year', () => {
      const text = 'Current week (all models): 10% used · resets Jan 2 at 6am (America/Los_Angeles)';
      const nowMs = Date.UTC(2026, 11, 30, 12, 0); // Dec 30 2026
      const parsed = uw._parseClaudeUsageCli(text, nowMs);
      assert.equal(new Date(parsed.weeklyResetAt).getUTCFullYear(), 2027);
    });

    it('refuses to convert a reset naming a time zone other than the one this module knows how to convert', () => {
      const text = 'Current week (all models): 10% used · resets Nov 19 at 5am (Europe/London)';
      const parsed = uw._parseClaudeUsageCli(text, Date.now());
      assert.equal(parsed.weeklyResetAt, null); // percentage still read; see the test above
      assert.equal(parsed.weeklyRemainingPct, 90);
    });

    it('reads a date written with a comma, as Claude Code 2.1.283 prints it on Windows (#3990)', () => {
      const text = [
        'Current session: 4% used · resets Sep 26, 12:10pm (America/Los_Angeles)',
        'Current week (all models): 64% used · resets Sep 28, 11am (America/Los_Angeles)',
        'Current week (Fable): 88% used · resets Sep 28, 11am (America/Los_Angeles)'
      ].join('\n');
      const parsed = uw._parseClaudeUsageCli(text, Date.UTC(2026, 8, 26, 8, 0));
      assert.equal(parsed.fiveHourResetAt, new Date(Date.UTC(2026, 8, 26, 19, 10)).toISOString()); // 12:10pm PDT = UTC-7
      assert.equal(parsed.weeklyResetAt, new Date(Date.UTC(2026, 8, 28, 18, 0)).toISOString()); // 11am PDT
      assert.equal(parsed.subTiers.fable.weeklyResetAt, parsed.weeklyResetAt);
    });

    describe('5-hour session line (#3174/Car V654-W1-B)', () => {
      it('parses "Current session: NN% used · resets ...", the label Claude Code prints (#3990)', () => {
        const text = 'Current session: 42% used · resets Nov 17 at 2:30pm (America/Los_Angeles)';
        const parsed = uw._parseClaudeUsageCli(text, Date.UTC(2026, 10, 16, 12, 0));
        assert.equal(parsed.fiveHourRemainingPct, 58); // 100 - 42
        assert.equal(parsed.fiveHourResetAt, new Date(Date.UTC(2026, 10, 17, 22, 30)).toISOString()); // 2:30pm PST = UTC-8
      });

      it('does not take one model\'s session line for the 5-hour limit (#3990)', () => {
        assert.equal(uw._parseClaudeUsageCli('Current session (Fable): 42% used', Date.now()), null);
      });

      it('parses "Current session (5h): NN% used · resets ..."', () => {
        const text = [
          'Current week (all models): 82% used · resets Nov 19 at 4:59am (America/Los_Angeles)',
          'Current session (5h): 42% used · resets Nov 17 at 2:30pm (America/Los_Angeles)'
        ].join('\n');
        const nowMs = Date.UTC(2026, 10, 16, 12, 0);
        const parsed = uw._parseClaudeUsageCli(text, nowMs);
        assert.equal(parsed.fiveHourRemainingPct, 58); // 100 - 42
        assert.equal(parsed.fiveHourResetAt, new Date(Date.UTC(2026, 10, 17, 22, 30)).toISOString()); // 2:30pm PST = UTC-8
        // Weekly/Fable parsing untouched by the new line's presence.
        assert.equal(parsed.weeklyRemainingPct, 18);
      });

      it('parses "Current 5-hour...: NN% used · resets ..." (no "session" wrapper)', () => {
        const text = 'Current 5-hour limit: 10% used · resets Nov 17 at 6am (America/Los_Angeles)';
        const nowMs = Date.UTC(2026, 10, 16, 12, 0);
        const parsed = uw._parseClaudeUsageCli(text, nowMs);
        assert.equal(parsed.fiveHourRemainingPct, 90);
        assert.equal(parsed.fiveHourResetAt, new Date(Date.UTC(2026, 10, 17, 14, 0)).toISOString());
      });

      it('parses the "five-hour" spelling too', () => {
        const parsed = uw._parseClaudeUsageCli('Current session (five-hour): 5% used', Date.now());
        assert.equal(parsed.fiveHourRemainingPct, 95);
        assert.equal(parsed.fiveHourResetAt, null);
      });

      it('leaves fiveHourRemainingPct/fiveHourResetAt null when the line is absent, same as before this car', () => {
        const parsed = uw._parseClaudeUsageCli('Current week (all models): 40% used', Date.now());
        assert.equal(parsed.fiveHourRemainingPct, null);
        assert.equal(parsed.fiveHourResetAt, null);
      });

      it('is the only line present: still returns a non-null result rather than falling through to the all-absent null', () => {
        const parsed = uw._parseClaudeUsageCli('Current session (5h): 0% used', Date.now());
        assert.notEqual(parsed, null);
        assert.equal(parsed.fiveHourRemainingPct, 100);
        assert.equal(parsed.weeklyRemainingPct, null);
      });
    });
  });

  describe('formatResetCountdown (#3174/Car V654-W1-B)', () => {
    it('formats an under-a-day gap as "resets in <h>h <m>m"', () => {
      const nowMs = Date.UTC(2026, 10, 17, 0, 0);
      const resetAtIso = new Date(Date.UTC(2026, 10, 17, 4, 48)).toISOString();
      assert.equal(uw.formatResetCountdown(resetAtIso, nowMs), 'resets in 4h 48m');
    });

    it('formats a day-or-more gap as "resets in <d>d <h>h", dropping minutes', () => {
      const nowMs = Date.UTC(2026, 10, 24, 8, 1, 3);
      const resetAtIso = new Date(Date.UTC(2026, 10, 29, 0, 55, 44)).toISOString();
      // 4 days, 16 hours, 54 remaining minutes dropped — see this function's own doc comment.
      assert.equal(uw.formatResetCountdown(resetAtIso, nowMs), 'resets in 4d 16h');
    });

    it('returns "" for null', () => {
      assert.equal(uw.formatResetCountdown(null, Date.now()), '');
    });

    it('returns "" for an unparseable string', () => {
      assert.equal(uw.formatResetCountdown('not a date', Date.now()), '');
    });

    it('returns "" for an instant already in the past', () => {
      const nowMs = Date.UTC(2026, 10, 17, 12, 0);
      const resetAtIso = new Date(Date.UTC(2026, 10, 17, 11, 0)).toISOString();
      assert.equal(uw.formatResetCountdown(resetAtIso, nowMs), '');
    });
  });

  describe('_parseAntigravityUsageCli (fixture: `agy -p "/usage"`, verified live 2026-11-16)', () => {
    const fixture = [
      'Gemini Models\tWeekly Limit Remaining\t39%\t2026-11-20T22:51:42Z',
      'Gemini Models\tFive Hour Limit Remaining\t88%\t2026-11-17T02:49:45Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-11-24T00:21:45Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t2026-11-17T05:21:45Z',
      ''
    ].join('\n');

    it('reports the Gemini Models row at the top level (Antigravity\'s own native quota)', () => {
      const parsed = uw._parseAntigravityUsageCli(fixture);
      assert.equal(parsed.weeklyRemainingPct, 39);
      assert.equal(parsed.weeklyResetAt, '2026-11-20T22:51:42.000Z');
      assert.equal(parsed.fiveHourRemainingPct, 88);
      assert.equal(parsed.fiveHourResetAt, '2026-11-17T02:49:45.000Z');
    });

    it('carries every other model family in subTiers rather than dropping it', () => {
      const parsed = uw._parseAntigravityUsageCli(fixture);
      assert.deepEqual(parsed.subTiers['claude-and-gpt-models'], {
        weeklyRemainingPct: 100,
        weeklyResetAt: '2026-11-24T00:21:45.000Z',
        fiveHourRemainingPct: 100,
        fiveHourResetAt: '2026-11-17T05:21:45.000Z'
      });
    });

    it('keeps a limit with no reset time, as agy 1.6.4 prints one at 100% (#3991)', () => {
      const parsed = uw._parseAntigravityUsageCli([
        'Gemini Models\tWeekly Limit Remaining\t100%\t',
        'Gemini Models\tFive Hour Limit Remaining\t88%\t2026-12-24T10:45:57Z',
        'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
        'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
        ''
      ].join('\n'));
      assert.deepEqual(parsed, {
        weeklyRemainingPct: 100,
        weeklyResetAt: null,
        fiveHourRemainingPct: 88,
        fiveHourResetAt: '2026-12-24T10:45:57.000Z',
        subTiers: {
          'claude-and-gpt-models': {
            weeklyRemainingPct: 100, weeklyResetAt: null, fiveHourRemainingPct: 100, fiveHourResetAt: null
          }
        }
      });
    });

    it('returns null on unrecognized output (no tab-separated rows at all)', () => {
      assert.equal(uw._parseAntigravityUsageCli('I am a prose response, not a table.'), null);
    });

    it('skips a malformed row (missing a column) without discarding the rows around it', () => {
      const partial = 'Gemini Models\tWeekly Limit Remaining\t39%\n' // only 3 columns
        + 'Gemini Models\tFive Hour Limit Remaining\t88%\t2026-11-17T02:49:45Z';
      const parsed = uw._parseAntigravityUsageCli(partial);
      assert.equal(parsed.weeklyRemainingPct, null); // the malformed weekly row never made it in
      assert.equal(parsed.fiveHourRemainingPct, 88);
    });
  });

  describe('_classifyUsageProbeFailure', () => {
    it('classifies an ENOENT spawn failure as not-present', () => {
      const err = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
      assert.equal(uw._classifyUsageProbeFailure(err), 'not-present');
    });

    it('classifies a "command not found" message as not-present even without an ENOENT code', () => {
      const err = new Error('zsh: command not found: claude');
      assert.equal(uw._classifyUsageProbeFailure(err), 'not-present');
    });

    it('classifies any other failure as not-configured (conservative default; see this function\'s own doc comment)', () => {
      const err = new Error('unexpected token in output');
      assert.equal(uw._classifyUsageProbeFailure(err), 'not-configured');
    });

    it('every classification it can return is one of USAGE_PROBE_STATUSES', () => {
      const enoent = Object.assign(new Error('e'), { code: 'ENOENT' });
      const other = new Error('e');
      assert.ok(uw.USAGE_PROBE_STATUSES.includes(uw._classifyUsageProbeFailure(enoent)));
      assert.ok(uw.USAGE_PROBE_STATUSES.includes(uw._classifyUsageProbeFailure(other)));
    });
  });

  describe('refreshUsageProbe — claude/antigravity (cli-print probers)', () => {
    it('runs claude via "-p /usage" with no transcript saved, parses the result, and persists it', async () => {
      const probeStore = fakeProbeStore();
      const execFileAsync = (cmd, args) => {
        assert.equal(cmd, 'claude');
        assert.deepEqual(args, ['-p', '/usage', '--no-session-persistence']);
        return Promise.resolve('Current week (all models): 70% used');
      };
      const result = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync });
      assert.equal(result.status, 'configured');
      assert.equal(result.weeklyRemainingPct, 30);
      assert.equal(result.source, 'cli-print');
      assert.deepEqual(probeStore.get('claude'), result);
    });

    it('runs antigravity via "agy -p /usage"', async () => {
      const probeStore = fakeProbeStore();
      const execFileAsync = (cmd, args) => {
        assert.equal(cmd, 'agy');
        assert.deepEqual(args, ['-p', '/usage']);
        return Promise.resolve('Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-01T00:00:00Z');
      };
      const result = await uw.refreshUsageProbe('antigravity', { probeStore, execFileAsync });
      assert.equal(result.status, 'configured');
      assert.equal(result.weeklyRemainingPct, 50);
    });

    it('classifies a missing binary as not-present rather than throwing', async () => {
      const probeStore = fakeProbeStore();
      const err = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
      const result = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.reject(err) });
      assert.equal(result.status, 'not-present');
      assert.equal(result.weeklyRemainingPct, null);
      assert.equal(result.error, err.message);
    });

    it('reports configured-but-empty (never a crash) when the CLI ran but produced unrecognized output', async () => {
      const probeStore = fakeProbeStore();
      const result = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.resolve('unexpected text') });
      assert.equal(result.status, 'configured');
      assert.equal(result.weeklyRemainingPct, null);
      assert.match(result.error, /no recognizable output/);
    });

    it('rejects an unknown provider', async () => {
      await assert.rejects(() => uw.refreshUsageProbe('bogus', {}), /unknown provider/);
    });
  });

  // These run a real program in place of claude: the code that starts it is
  // what the other tests replace.
  describe('refreshUsageProbe — the program it starts (#3937)', () => {
    let binDir;
    let savedPath;

    beforeEach(() => {
      savedPath = process.env.PATH;
      binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-usage-probe-bin-'));
      process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
    });

    afterEach(() => {
      process.env.PATH = savedPath;
      fs.rmSync(binDir, { recursive: true, force: true });
    });

    /**
     * Run the Claude usage check with a shell script as `claude`.
     * @param {string} script
     * @param {object} [deps]
     * @returns {Promise<object>}
     */
    function checkWith(script, deps = {}) {
      fs.writeFileSync(path.join(binDir, 'claude'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return uw.refreshUsageProbe('claude', { probeStore: fakeProbeStore(), ...deps });
    }

    it('closes its input, so a program that reads to the end of it is not kept waiting', async () => {
      const result = await checkWith("while read -r line; do :; done; echo 'Current week (all models): 70% used'");
      assert.equal(result.error, null);
      assert.equal(result.weeklyRemainingPct, 30);
    });

    it('still reports what a failing program wrote to its error output', async () => {
      const result = await checkWith("echo 'not signed in' >&2; exit 3");
      assert.equal(result.status, 'not-configured');
      assert.match(result.error, /not signed in/);
    });

    it('still stops a program that is not done at the time limit', async () => {
      const result = await checkWith('exec sleep 60', { timeoutMs: 200 });
      assert.equal(result.status, 'not-configured');
    });
  });

  // #3931: started without a folder of its own, claude opened a session in
  // whatever checkout this process runs in, ran that checkout's SessionStart
  // hooks and saved a transcript of it.
  describe('refreshUsageProbe — where claude and antigravity start (#3931)', () => {
    const READING = {
      claude: 'Current week (all models): 70% used',
      antigravity: 'Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-01T00:00:00Z'
    };

    /**
     * An `execFileAsync` that records every run and answers each with the next
     * reply, repeating the last one: an Error rejects, a string is the stdout.
     * @param {...(string|Error)} replies
     * @returns {{runs: object[], execFileAsync: function(string, string[], object): Promise<string>}}
     */
    function recordingExec(...replies) {
      const runs = [];
      const execFileAsync = (cmd, args, { cwd }) => {
        runs.push({ cmd, args, cwd, folderExists: typeof cwd === 'string' && fs.existsSync(cwd) });
        const reply = replies[Math.min(runs.length, replies.length) - 1];
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
      };
      return { runs, execFileAsync };
    }

    /**
     * The error Node reports for a claude run that exits 1. Its message
     * repeats the whole command line, `--no-session-persistence` included.
     * @param {string} stderr
     * @returns {Error}
     */
    function claudeExit(stderr) {
      return Object.assign(new Error(`Command failed: claude -p /usage --no-session-persistence\n${stderr}\n`), { code: 1, stderr: `${stderr}\n` });
    }

    for (const provider of ['claude', 'antigravity']) {
      it(`starts ${provider} in its own folder under the TangleClaw home, never the current directory`, async () => {
        const { runs, execFileAsync } = recordingExec(READING[provider]);
        const result = await uw.refreshUsageProbe(provider, { probeStore: fakeProbeStore(), execFileAsync });
        assert.equal(result.status, 'configured');
        assert.equal(runs.length, 1);
        assert.equal(runs[0].cwd, path.join(probeHome, 'usage-probe', provider));
        assert.notEqual(runs[0].cwd, process.cwd());
        assert.ok(runs[0].folderExists, 'the folder is there before the CLI starts');
      });

      it(`starts ${provider} in deps.workdir when one is given`, async () => {
        const workdir = path.join(probeHome, 'elsewhere');
        const { runs, execFileAsync } = recordingExec(READING[provider]);
        await uw.refreshUsageProbe(provider, { probeStore: fakeProbeStore(), execFileAsync, workdir });
        assert.deepEqual(runs.map((r) => r.cwd), [workdir]);
      });

      it(`never starts ${provider} in a folder that is not an absolute path`, async () => {
        for (const workdir of ['usage-probe', '.', 42]) {
          const { runs, execFileAsync } = recordingExec(READING[provider]);
          const result = await uw.refreshUsageProbe(provider, { probeStore: fakeProbeStore(), execFileAsync, workdir });
          assert.equal(runs.length, 0, `nothing starts for ${JSON.stringify(workdir)}`);
          assert.equal(result.status, 'not-configured');
          assert.match(result.error, /must be an absolute path/);
        }
      });

      it(`reports a folder it cannot create for ${provider} instead of throwing or starting elsewhere`, async () => {
        const notAFolder = path.join(probeHome, 'a-file');
        fs.writeFileSync(notAFolder, '');
        process.env.TANGLECLAW_HOME = notAFolder;
        const { runs, execFileAsync } = recordingExec(READING[provider]);
        const result = await uw.refreshUsageProbe(provider, { probeStore: fakeProbeStore(), execFileAsync });
        assert.equal(runs.length, 0);
        assert.equal(result.status, 'not-configured');
        assert.match(result.error, /ENOTDIR|EEXIST/);
      });
    }

    it('runs a claude too old for --no-session-persistence once more without it, and logs that at debug only', async () => {
      const { runs, execFileAsync } = recordingExec(claudeExit("error: unknown option '--no-session-persistence'"), READING.claude);
      const lines = [];
      setConsoleStream({ write: (line) => lines.push(line) });
      setLevel('debug');
      let result;
      try {
        result = await uw.refreshUsageProbe('claude', { probeStore: fakeProbeStore(), execFileAsync });
      } finally {
        setLevel('error');
        setConsoleStream(null);
      }
      assert.equal(result.weeklyRemainingPct, 30);
      assert.deepEqual(runs.map((r) => r.args), [['-p', '/usage', '--no-session-persistence'], ['-p', '/usage']]);
      assert.equal(runs[1].cwd, runs[0].cwd, 'the second run stays in the same folder');
      const own = lines.filter((line) => line.includes('[usage-windows]'));
      assert.equal(own.length, 1);
      assert.match(own[0], /\[DEBUG\].*--no-session-persistence/);
    });

    it('never starts a third run when the second one fails too', async () => {
      const { runs, execFileAsync } = recordingExec(claudeExit("error: unknown option '--no-session-persistence'"));
      const result = await uw.refreshUsageProbe('claude', { probeStore: fakeProbeStore(), execFileAsync });
      assert.equal(runs.length, 2);
      assert.equal(result.status, 'not-configured');
    });

    it('starts claude only once for any other failure, though each one repeats the command line', async () => {
      const failures = [
        claudeExit("error: unknown option '-p'"),
        claudeExit('Not logged in'),
        Object.assign(claudeExit(''), { code: null, killed: true, signal: 'SIGTERM' })
      ];
      for (const failure of failures) {
        const { runs, execFileAsync } = recordingExec(failure);
        const result = await uw.refreshUsageProbe('claude', { probeStore: fakeProbeStore(), execFileAsync });
        assert.equal(runs.length, 1, failure.message);
        assert.equal(result.error, failure.message);
      }
    });

    it('never starts antigravity a second time, whatever it says', async () => {
      const { runs, execFileAsync } = recordingExec(claudeExit("error: unknown option '--no-session-persistence'"));
      await uw.refreshUsageProbe('antigravity', { probeStore: fakeProbeStore(), execFileAsync });
      assert.equal(runs.length, 1);
    });
  });

  // PM decision, 2026-11-17 (Medusa, Car V651-W1-B): feed a successful probe
  // into calibrateUsage so the EXISTING getUsageWindows().calibration /
  // buildSessionUsageReadings consumers reflect it, without either one
  // learning anything new about this probe.
  describe('refreshUsageProbe — feeds calibrateUsage (PM decision, 2026-11-17)', () => {
    it('calibrates the provider with the probed weekly/5h percentages, via the real default store', async () => {
      const probeStore = fakeProbeStore();
      await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.resolve('Current week (all models): 40% used') });
      const cal = uw.getCalibration('claude');
      assert.equal(cal.weeklyPct, 60);
      assert.equal(cal.fiveHourPct, null);
    });

    it('calibrates with an injected calibrationStore seam, never touching the real store', async () => {
      const probeStore = fakeProbeStore();
      const calibrationStore = fakeProbeStore();
      await uw.refreshUsageProbe('antigravity', {
        probeStore, calibrationStore,
        execFileAsync: () => Promise.resolve('Gemini Models\tWeekly Limit Remaining\t33%\t2026-12-01T00:00:00Z\nGemini Models\tFive Hour Limit Remaining\t77%\t2026-12-01T00:00:00Z')
      });
      const cal = calibrationStore.get('antigravity');
      assert.equal(cal.weeklyPct, 33);
      assert.equal(cal.fiveHourPct, 77);
    });

    it('never calibrates on a not-present/not-configured probe (nothing was actually observed)', async () => {
      const probeStore = fakeProbeStore();
      const calibrationStore = fakeProbeStore();
      const enoent = Object.assign(new Error('e'), { code: 'ENOENT' });
      await uw.refreshUsageProbe('claude', { probeStore, calibrationStore, execFileAsync: () => Promise.reject(enoent) });
      assert.equal(calibrationStore.get('claude'), null);
    });

    it('never calibrates on a configured-but-empty probe — leaves any existing calibration on file untouched rather than overwriting it with nulls', async () => {
      const probeStore = fakeProbeStore();
      const calibrationStore = fakeProbeStore();
      calibrationStore.set('claude', { provider: 'claude', weeklyPct: 42, fiveHourPct: null, calibratedAt: 123 });
      await uw.refreshUsageProbe('claude', { probeStore, calibrationStore, execFileAsync: () => Promise.resolve('unrecognized text') });
      assert.equal(calibrationStore.get('claude').weeklyPct, 42, 'untouched');
    });

    it('a Codex probe calibrates too, via the same path', async () => {
      const probeStore = fakeProbeStore();
      const calibrationStore = fakeProbeStore();
      const tmux = {
        hasSession: () => false, createSession: () => {}, killSession: () => {}, sendRawKey: () => {},
        readPaneAsync: () => Promise.resolve({ cap: { lines: ['Context 100% left · weekly 55% left'] }, cursor: null })
      };
      await uw.refreshUsageProbe('codex', {
        probeStore, calibrationStore, tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0
      });
      assert.equal(calibrationStore.get('codex').weeklyPct, 55);
    });
  });

  // #3208 (BUG-003): a probe that finds nothing must not overwrite a prior,
  // genuinely-observed reading with nulls.
  describe('refreshUsageProbe — partial-failure preservation (#3208)', () => {
    it('a successful refresh sets lastSuccessObservedAt === observedAt, refreshDegraded: false, lastRefreshError: null', async () => {
      const probeStore = fakeProbeStore();
      const result = await uw.refreshUsageProbe('claude', {
        probeStore, execFileAsync: () => Promise.resolve('Current week (all models): 70% used')
      });
      assert.equal(result.status, 'configured');
      assert.equal(result.weeklyRemainingPct, 30);
      assert.equal(result.lastSuccessObservedAt, result.observedAt);
      assert.equal(result.refreshDegraded, false);
      assert.equal(result.lastRefreshError, null);
      assert.deepEqual(probeStore.get('claude'), result);
    });

    it('a partial failure on a previously-valid provider preserves its readings, with refreshDegraded/lastRefreshError/lastRefreshAttemptedAt set', async () => {
      const probeStore = fakeProbeStore();
      const good = await uw.refreshUsageProbe('claude', {
        probeStore, execFileAsync: () => Promise.resolve('Current week (all models): 18% used')
      });
      assert.equal(good.weeklyRemainingPct, 82);

      const err = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
      const degraded = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.reject(err) });

      assert.equal(degraded.status, good.status, 'the PRIOR status is preserved, not the new failed probe\'s');
      assert.equal(degraded.weeklyRemainingPct, 82);
      assert.equal(degraded.fiveHourRemainingPct, good.fiveHourRemainingPct);
      assert.equal(degraded.weeklyResetAt, good.weeklyResetAt);
      assert.equal(degraded.fiveHourResetAt, good.fiveHourResetAt);
      assert.deepEqual(degraded.subTiers, good.subTiers);
      assert.equal(degraded.source, good.source);
      assert.equal(degraded.observedAt, good.observedAt, 'the preserved reading\'s own observedAt is kept, not replaced by this attempt\'s time');
      assert.equal(degraded.lastSuccessObservedAt, good.observedAt);
      assert.equal(degraded.refreshDegraded, true);
      assert.equal(degraded.lastRefreshError, err.message);
      // Not asserted as strictly different from `good.observedAt`: two
      // fast, consecutive calls can legitimately land in the same
      // millisecond-precision ISO timestamp — that coincidence is not a
      // bug. What matters is that it IS the second attempt's own reading,
      // not a copy of the first's (confirmed by `assert.ok` plus the
      // source: `result.observedAt` from the failed probe's own result).
      assert.ok(degraded.lastRefreshAttemptedAt, 'records when THIS failed attempt happened');
      assert.deepEqual(probeStore.get('claude'), degraded);
    });

    it('a SECOND consecutive partial failure keeps lastSuccessObservedAt pinned to the original success, not the first failure\'s own time', async () => {
      const probeStore = fakeProbeStore();
      const good = await uw.refreshUsageProbe('claude', {
        probeStore, execFileAsync: () => Promise.resolve('Current week (all models): 5% used')
      });
      const err = Object.assign(new Error('e1'), { code: 'ENOENT' });
      await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.reject(err) });
      const secondFailure = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.reject(err) });
      assert.equal(secondFailure.weeklyRemainingPct, 95);
      assert.equal(secondFailure.lastSuccessObservedAt, good.observedAt);
    });

    it('a first-time failure with no prior valid reading stores the raw unconfigured/failed result, never fabricating percentages', async () => {
      const probeStore = fakeProbeStore();
      const err = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
      const result = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.reject(err) });
      assert.equal(result.status, 'not-present');
      assert.equal(result.weeklyRemainingPct, null);
      assert.equal(result.fiveHourRemainingPct, null);
      assert.equal(result.refreshDegraded, undefined, 'the raw result is stored as-is, with no fabricated degraded bookkeeping');
      assert.deepEqual(probeStore.get('claude'), result);
    });

    it('a configured-but-empty probe (CLI ran, output unrecognized) also preserves a prior valid reading, same as a hard failure', async () => {
      const probeStore = fakeProbeStore();
      const good = await uw.refreshUsageProbe('claude', {
        probeStore, execFileAsync: () => Promise.resolve('Current week (all models): 12% used')
      });
      const degraded = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.resolve('unrecognized text') });
      assert.equal(degraded.weeklyRemainingPct, good.weeklyRemainingPct);
      assert.equal(degraded.refreshDegraded, true);
      assert.match(degraded.lastRefreshError, /no recognizable output/);
    });
  });

  describe('refreshUsageProbe — codex (disposable utility-session prober)', () => {
    /**
     * A stubbed `tmux` this describe block's tests inject in place of the
     * real module, so none of them spawn a real tmux session or a real
     * `codex` process. `paneSequence` is consumed one capture per call to
     * `readPaneAsync`, so a test can script "trust prompt, then the real
     * status row" across the prober's two reads.
     * @param {string[]} paneSequence
     * @returns {object}
     */
    function fakeTmux(paneSequence) {
      const calls = { created: null, killed: [], rawKeys: [] };
      let reads = 0;
      return {
        calls,
        hasSession: () => false,
        createSession: (name, options) => { calls.created = { name, options }; },
        killSession: (name) => { calls.killed.push(name); },
        sendRawKey: (name, key) => { calls.rawKeys.push(key); },
        readPaneAsync: () => {
          const lines = paneSequence[Math.min(reads, paneSequence.length - 1)].split('\n');
          reads += 1;
          return Promise.resolve({ cap: { lines, alternateScreen: true }, cursor: null });
        }
      };
    }

    it('captures the idle status row and tears the session down afterward', async () => {
      const probeStore = fakeProbeStore();
      const tmux = fakeTmux(['GPT-5.6-Sol medium · Ready · Ask for approval · Context 100% left · weekly 64% left']);
      const result = await uw.refreshUsageProbe('codex', {
        probeStore, tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0
      });
      assert.equal(result.status, 'configured');
      assert.equal(result.weeklyRemainingPct, 64);
      assert.equal(result.source, 'cli-status-pane');
      assert.equal(tmux.calls.created.options.command, 'codex');
      assert.deepEqual(tmux.calls.killed, ['tc-util-codex']); // torn down even on the happy path
    });

    it('accepts the one-time trust-folder dialog, then re-reads the real status row', async () => {
      const probeStore = fakeProbeStore();
      const tmux = fakeTmux([
        '  Trust this folder? Codex can read, edit, and run files here...',
        'GPT-5.6-Sol medium · Ready · Ask for approval · Context 100% left · weekly 100% left'
      ]);
      const result = await uw.refreshUsageProbe('codex', {
        probeStore, tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0
      });
      assert.equal(result.weeklyRemainingPct, 100);
      assert.deepEqual(tmux.calls.rawKeys, ['1', 'Enter']);
    });

    it('tears the session down even when the pane never shows a recognizable status row', async () => {
      const tmux = fakeTmux(['(nothing recognizable)']);
      const result = await uw.refreshUsageProbe('codex', {
        probeStore: fakeProbeStore(), tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0
      });
      assert.equal(result.status, 'configured');
      assert.equal(result.weeklyRemainingPct, null);
      assert.match(result.error, /no recognizable quota item/);
      assert.deepEqual(tmux.calls.killed, ['tc-util-codex']);
    });

    it('tears the session down even when the pane read throws', async () => {
      const tmux = fakeTmux(['irrelevant']);
      tmux.readPaneAsync = () => Promise.reject(new Error('tmux pane read failed'));
      const result = await uw.refreshUsageProbe('codex', {
        probeStore: fakeProbeStore(), tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0
      });
      assert.equal(result.status, 'not-configured');
      assert.deepEqual(tmux.calls.killed, ['tc-util-codex']);
    });

    it('clears a stale same-named session left over from a previous cycle before starting a fresh one', async () => {
      const tmux = fakeTmux(['Context 100% left · weekly 50% left']);
      tmux.hasSession = () => true;
      const result = await uw.refreshUsageProbe('codex', {
        probeStore: fakeProbeStore(), tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0
      });
      assert.equal(result.weeklyRemainingPct, 50);
      // Once for the stale pre-existing session, once for teardown after the probe.
      assert.deepEqual(tmux.calls.killed, ['tc-util-codex', 'tc-util-codex']);
    });
  });

  describe('refreshUsageProbe — grok (disposable utility-session prober, #3381)', () => {
    /**
     * Same shape as the codex `fakeTmux` above, plus `sendKeys` (grok's
     * probe sends `/usage` as text, not a raw key) and `createdCommand`
     * recorded directly so a test can assert the launch flags without
     * reaching into `calls.created.options`.
     * @param {string[]} paneSequence
     * @returns {object}
     */
    function fakeGrokTmux(paneSequence) {
      const calls = { created: null, killed: [], rawKeys: [], sentKeys: [] };
      let reads = 0;
      return {
        calls,
        hasSession: () => false,
        createSession: (name, options) => { calls.created = { name, options }; },
        killSession: (name) => { calls.killed.push(name); },
        sendRawKey: (name, key) => { calls.rawKeys.push(key); },
        sendKeys: (name, text) => { calls.sentKeys.push(text); },
        readPaneAsync: () => {
          const lines = paneSequence[Math.min(reads, paneSequence.length - 1)].split('\n');
          reads += 1;
          return Promise.resolve({ cap: { lines, alternateScreen: true }, cursor: null });
        }
      };
    }

    it('launches with the lowest-usage model flags and tears the session down afterward', async () => {
      const probeStore = fakeProbeStore();
      const tmux = fakeGrokTmux(['Weekly limit left: 72%']);
      const result = await uw.refreshUsageProbe('grok', {
        probeStore, tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0
      });
      assert.equal(result.status, 'configured');
      assert.equal(result.weeklyRemainingPct, 72);
      assert.equal(result.source, 'cli-status-pane');
      assert.equal(tmux.calls.created.options.command, 'grok --model grok-4.7 --reasoning-effort low --no-memory --no-subagents');
      assert.deepEqual(tmux.calls.sentKeys, ['/usage']);
      assert.deepEqual(tmux.calls.killed, ['tc-util-grok']);
    });

    it('accepts the one-time folder-trust dialog, then sends /usage and reads the real modal', async () => {
      const probeStore = fakeProbeStore();
      const tmux = fakeGrokTmux([
        'Do you trust the contents of this directory?',
        'Weekly limit left: 55%'
      ]);
      const result = await uw.refreshUsageProbe('grok', {
        probeStore, tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0
      });
      assert.equal(result.weeklyRemainingPct, 55);
      assert.deepEqual(tmux.calls.rawKeys, ['y', 'Enter']);
    });

    it('dismisses the home menu (Resume session / New worktree) with a single Enter', async () => {
      const probeStore = fakeProbeStore();
      const tmux = fakeGrokTmux([
        'Resume session\nNew worktree',
        'Weekly limit left: 40%'
      ]);
      const result = await uw.refreshUsageProbe('grok', {
        probeStore, tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0
      });
      assert.equal(result.weeklyRemainingPct, 40);
      assert.deepEqual(tmux.calls.rawKeys, ['Enter']);
    });

    it('sends one more Enter when the composer still shows the unsubmitted /usage draft', async () => {
      const probeStore = fakeProbeStore();
      const tmux = fakeGrokTmux([
        '(composer at rest)',
        '│ ❯ /usage',
        'Weekly limit left: 90%'
      ]);
      const result = await uw.refreshUsageProbe('grok', {
        probeStore, tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0
      });
      assert.equal(result.weeklyRemainingPct, 90);
      assert.deepEqual(tmux.calls.rawKeys, ['Enter']);
    });

    it('tears the session down even when the pane never shows a recognizable usage reading', async () => {
      const tmux = fakeGrokTmux(['(nothing recognizable)']);
      const result = await uw.refreshUsageProbe('grok', {
        probeStore: fakeProbeStore(), tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0
      });
      assert.equal(result.status, 'configured');
      assert.equal(result.weeklyRemainingPct, null);
      assert.match(result.error, /no recognizable usage reading/);
      assert.deepEqual(tmux.calls.killed, ['tc-util-grok']);
    });

    it('tears the session down even when the pane read throws', async () => {
      const tmux = fakeGrokTmux(['irrelevant']);
      tmux.readPaneAsync = () => Promise.reject(new Error('tmux pane read failed'));
      const result = await uw.refreshUsageProbe('grok', {
        probeStore: fakeProbeStore(), tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0
      });
      assert.equal(result.status, 'not-configured');
      assert.deepEqual(tmux.calls.killed, ['tc-util-grok']);
    });

    it('clears a stale same-named session left over from a previous cycle before starting a fresh one', async () => {
      const tmux = fakeGrokTmux(['Weekly limit left: 85%']);
      tmux.hasSession = () => true;
      const result = await uw.refreshUsageProbe('grok', {
        probeStore: fakeProbeStore(), tmux, execFileAsync: () => Promise.resolve(''), startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0
      });
      assert.equal(result.weeklyRemainingPct, 85);
      assert.deepEqual(tmux.calls.killed, ['tc-util-grok', 'tc-util-grok']);
    });
  });

  describe('_parseGrokUsagePane (#3381)', () => {
    it('reads the REAL SuperGrok /usage modal (live-captured on the Operator\'s own paid account, 2026-11-29): the bar is USED quota, inverted to remaining', () => {
      // Verbatim capture (#3381 follow-up): a 30-block bar with 2 filled =
      // 6% USED, so weeklyRemainingPct must be 94, never 6.
      const text = '│  Context usage  Usage limit  Session info                                                        │\n'
        + '│─────────────────────────────────────────────────────────────────────────────────────────────────────────│\n'
        + '│  Weekly limit (SuperGrok)                                                                        │\n'
        + '│                                                                                                  │\n'
        + '│  ██░░░░░░░░░░░░░░░░░░░░░░░░░░  6%                                                              │\n'
        + '│  Resets: November 29, 22:15                                                                      │\n'
        + '│                                                                                                  │\n'
        + '│  Session usage: no model calls yet in this session.                                              │';
      const nowMs = Date.parse('2026-11-29T20:00:00Z');
      const result = uw._parseGrokUsagePane(text, nowMs);
      assert.equal(result.weeklyRemainingPct, 94);
      // November 29, 22:15 Pacific is PST (UTC-8) by then -> 06:15 UTC the next day.
      assert.equal(result.weeklyResetAt, '2026-11-30T06:15:00.000Z');
    });

    it('reads a paid-tier weekly-left percentage, a 5-hour figure, and a parseable Next reset', () => {
      const text = 'Weekly limit left: 72%\n5-hour limit left: 88%\nNext reset: 2026-12-05T00:00:00Z │';
      const result = uw._parseGrokUsagePane(text, Date.now());
      assert.equal(result.weeklyRemainingPct, 72);
      assert.equal(result.fiveHourRemainingPct, 88);
      assert.equal(result.weeklyResetAt, '2026-12-05T00:00:00.000Z');
    });

    it('reads a "Current week ...: NN% left" shaped line', () => {
      const result = uw._parseGrokUsagePane('Current week (all models): 64% left', Date.now());
      assert.equal(result.weeklyRemainingPct, 64);
    });

    it('reads a "NN% used" line and inverts it to remaining', () => {
      const result = uw._parseGrokUsagePane('Weekly: 30% used', Date.now());
      assert.equal(result.weeklyRemainingPct, 70);
    });

    it('reports weeklyRemainingPct: 0 for the EXPLICIT weekly-limit exhaustion banner', () => {
      const result = uw._parseGrokUsagePane('You hit your weekly limit for this account.', Date.now());
      assert.equal(result.weeklyRemainingPct, 0);
    });

    it('never infers a weekly percentage from the GENERIC free-usage-limit banner (PRR-B R2, a narrower repeat of R1)', () => {
      // "You hit your free usage limit." (the other real string in grok
      // 1.0.92's own binary table) establishes only that SOME free
      // allotment is gone -- never that it's specifically weekly, or when
      // it resets. Mapping it to weeklyRemainingPct: 0 would be the exact
      // same category-to-weekly inference R1 already removed.
      const result = uw._parseGrokUsagePane('You hit your free usage limit for this account.', Date.now());
      assert.equal(result.weeklyRemainingPct, null);
      assert.match(result.note, /free usage limit/);
      assert.match(result.note, /no weekly window/);
    });

    // Real pane, captured live on `grok` 1.0.92, session `grok-test`, 2026-11-29
    // (PRR-B R1/#3381; PM Ruling, Option A):
    const GROK_FREE_TIER_PANE = 'main ~/D/Projects/grok-test [Click here to Upgrade]   39k / 256k │ [Dashboard]\n'
      + '┃  Unlock all features with SuperGrok.\n'
      + '┃  1 (○) Upgrade to SuperGrok        For everyday coding and productivity tasks\n'
      + '┃  2 (○) Upgrade to SuperGrok Plus   Significantly higher usage and rate limits\n'
      + '┃  3 (○) Upgrade to SuperGrok Heavy  Get the most out of Grok Build. Highest usage limits.\n'
      + '┃  ↑/↓ navigate · y copy   Enter:submit';

    it('never conflates the Free-tier modal\'s context-window header meter (39k / 256k) into weeklyRemainingPct (PRR-B R1 BLOCKING)', () => {
      const result = uw._parseGrokUsagePane(GROK_FREE_TIER_PANE, Date.now());
      assert.equal(result.weeklyRemainingPct, null);
      assert.equal(result.fiveHourRemainingPct, null);
    });

    it('reports the Free promotional tier honestly via note, never a fabricated 100%', () => {
      const result = uw._parseGrokUsagePane(GROK_FREE_TIER_PANE, Date.now());
      assert.equal(result.weeklyRemainingPct, null);
      assert.match(result.note, /Free promotional tier/);
      assert.match(result.note, /upgraded to SuperGrok/);
    });

    it('returns null when nothing recognizable is present at all', () => {
      assert.equal(uw._parseGrokUsagePane('just some ordinary transcript text', Date.now()), null);
    });
  });

  describe('refreshAllUsageProbes / getUsageProbeSnapshot', () => {
    it('refreshes every provider in parallel and keys the result by provider', async () => {
      const probeStore = fakeProbeStore();
      const tmux = {
        hasSession: () => false,
        createSession: () => {},
        killSession: () => {},
        sendRawKey: () => {},
        sendKeys: () => {},
        // Grok and Codex each run their own disposable utility session
        // (#3373/#3381) and share this one mock — keyed by session name so
        // both get a pane shaped for their own parser.
        readPaneAsync: (sessionName) => Promise.resolve({
          cap: { lines: [sessionName === 'tc-util-grok' ? 'Weekly limit left: 30%' : 'Context 100% left · weekly 10% left'] },
          cursor: null
        })
      };
      const execFileAsync = (cmd) => Promise.resolve(
        cmd === 'claude' ? 'Current week (all models): 50% used' : 'Gemini Models\tWeekly Limit Remaining\t20%\t2026-12-01T00:00:00Z'
      );
      const all = await uw.refreshAllUsageProbes({ probeStore, tmux, execFileAsync, startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0 });
      assert.deepEqual(Object.keys(all).sort(), ['antigravity', 'claude', 'codex', 'grok']);
      assert.equal(all.claude.weeklyRemainingPct, 50);
      assert.equal(all.antigravity.weeklyRemainingPct, 20);
      assert.equal(all.codex.weeklyRemainingPct, 10);
      // grok runs its own disposable utility session (#3381), same shape as
      // codex's — reads its own 'Weekly limit left' modal text from the
      // session-keyed mock above.
      assert.equal(all.grok.status, 'configured');
      assert.equal(all.grok.weeklyRemainingPct, 30);
    });

    it('getUsageProbeSnapshot reads what was persisted without re-probing', async () => {
      const probeStore = fakeProbeStore();
      await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.resolve('Current week (all models): 25% used') });
      assert.equal(uw.getUsageProbeSnapshot('claude', { probeStore }).weeklyRemainingPct, 75);
      assert.equal(uw.getUsageProbeSnapshot('codex', { probeStore }), null); // never probed in this test
      assert.equal(uw.getUsageProbeSnapshot('grok', { probeStore }), null); // never probed in this test
      const all = uw.getUsageProbeSnapshot(undefined, { probeStore });
      assert.deepEqual(Object.keys(all).sort(), ['antigravity', 'claude', 'codex', 'grok']);
    });

    // #3208: one provider's probe failing (an ordinary not-configured/
    // not-present RESULT) or outright REJECTING (an unexpected throw in the
    // surrounding machinery — Promise.allSettled's whole reason for being
    // here, since _runUsageProbe itself never throws) must never take the
    // other, healthy providers' results down with it.
    it('a plain failed/not-configured result from one provider never affects its healthy siblings', async () => {
      const probeStore = fakeProbeStore();
      const tmux = {
        hasSession: () => false, createSession: () => {}, killSession: () => {}, sendRawKey: () => {},
        readPaneAsync: () => Promise.resolve({ cap: { lines: ['Context 100% left · weekly 10% left'] }, cursor: null })
      };
      const execFileAsync = (cmd) => cmd === 'claude'
        ? Promise.reject(Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }))
        : Promise.resolve('Gemini Models\tWeekly Limit Remaining\t20%\t2026-12-01T00:00:00Z');
      const all = await uw.refreshAllUsageProbes({ probeStore, tmux, execFileAsync, startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0 });
      assert.equal(all.claude.status, 'not-present');
      assert.equal(all.antigravity.weeklyRemainingPct, 20);
      assert.equal(all.codex.weeklyRemainingPct, 10);
    });

    it('a provider whose refresh REJECTS outright falls back to its last-persisted snapshot, degraded, without affecting healthy siblings', async () => {
      const probeStore = fakeProbeStore();
      probeStore.set('codex', { provider: 'codex', status: 'configured', weeklyRemainingPct: 44, fiveHourRemainingPct: null, weeklyResetAt: null, fiveHourResetAt: null, subTiers: {}, observedAt: '2026-01-01T00:00:00.000Z', source: 'cli-status-pane', error: null });
      // Throws on .set, not .get: the rejection this test is about comes
      // from a write failure mid-refresh (e.g. a disk I/O error persisting
      // the new result) — reading back what's already on file is a
      // separate, unrelated operation, and must still succeed for the
      // fallback below to find it.
      const writeFailingStore = {
        get: (key) => probeStore.get(key),
        set: (key, value) => { if (key === 'codex') throw new Error('store write exploded'); probeStore.set(key, value); }
      };
      const tmux = {
        hasSession: () => false, createSession: () => {}, killSession: () => {}, sendRawKey: () => {},
        readPaneAsync: () => Promise.resolve({ cap: { lines: ['Context 100% left · weekly 10% left'] }, cursor: null })
      };
      const execFileAsync = (cmd) => Promise.resolve(
        cmd === 'claude' ? 'Current week (all models): 50% used' : 'Gemini Models\tWeekly Limit Remaining\t20%\t2026-12-01T00:00:00Z'
      );
      const all = await uw.refreshAllUsageProbes({ probeStore: writeFailingStore, tmux, execFileAsync, startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0 });
      assert.equal(all.claude.weeklyRemainingPct, 50, 'unaffected by codex rejecting');
      assert.equal(all.antigravity.weeklyRemainingPct, 20, 'unaffected by codex rejecting');
      assert.equal(all.codex.weeklyRemainingPct, 44, 'falls back to the last-persisted snapshot');
      assert.equal(all.codex.refreshDegraded, true);
      assert.match(all.codex.lastRefreshError, /store write exploded/);
    });

    it('a provider that REJECTS with no prior snapshot at all still gets a degraded placeholder, never an absent key', async () => {
      const probeStore = fakeProbeStore(); // genuinely empty — codex was never probed before
      const writeFailingStore = {
        get: (key) => probeStore.get(key),
        set: (key, value) => { if (key === 'codex') throw new Error('store write exploded'); probeStore.set(key, value); }
      };
      const tmux = {
        hasSession: () => false, createSession: () => {}, killSession: () => {}, sendRawKey: () => {},
        readPaneAsync: () => Promise.resolve({ cap: { lines: ['Context 100% left · weekly 10% left'] }, cursor: null })
      };
      const execFileAsync = (cmd) => Promise.resolve(
        cmd === 'claude' ? 'Current week (all models): 50% used' : 'Gemini Models\tWeekly Limit Remaining\t20%\t2026-12-01T00:00:00Z'
      );
      const all = await uw.refreshAllUsageProbes({ probeStore: writeFailingStore, tmux, execFileAsync, startupDelayMs: 0, trustDelayMs: 0, usageDelayMs: 0 });
      assert.deepEqual(Object.keys(all).sort(), ['antigravity', 'claude', 'codex', 'grok']);
      assert.equal(all.codex.weeklyRemainingPct, null);
      assert.equal(all.codex.refreshDegraded, true);
      assert.match(all.codex.lastRefreshError, /store write exploded/);
    });
  });

  describe('setUsageProbeInterval / getUsageProbeInterval', () => {
    it('defaults to 30m with nothing on file', () => {
      assert.equal(uw.getUsageProbeInterval({ probeStore: fakeProbeStore() }), uw.DEFAULT_USAGE_PROBE_INTERVAL);
      assert.equal(uw.DEFAULT_USAGE_PROBE_INTERVAL, '30m');
    });

    it('persists a valid interval and reads it back', () => {
      const probeStore = fakeProbeStore();
      const result = uw.setUsageProbeInterval('15m', { probeStore });
      assert.equal(result.ok, true);
      assert.equal(uw.getUsageProbeInterval({ probeStore }), '15m');
    });

    it('refuses an interval outside the enum', () => {
      const result = uw.setUsageProbeInterval('5m', { probeStore: fakeProbeStore() });
      assert.equal(result.ok, false);
      assert.match(result.errors[0], /15m, 30m, 1h, manual/);
    });

    it('falls back to the default when a stored value is no longer a recognized interval (a retired option)', () => {
      const probeStore = fakeProbeStore();
      probeStore.set('_interval', { interval: 'hourly-ish', setAt: new Date().toISOString() });
      assert.equal(uw.getUsageProbeInterval({ probeStore }), uw.DEFAULT_USAGE_PROBE_INTERVAL);
    });

    it('"manual" runs no background timer at all', () => {
      const probeStore = fakeProbeStore();
      uw.setUsageProbeInterval('manual', { probeStore });
      uw.startUsageProbeScheduler({ probeStore });
      // No direct handle on the timer is exported; the contract this proves
      // is indirect — USAGE_PROBE_INTERVALS.manual is the null a scheduler
      // restart reads to skip arming setInterval at all (see
      // _restartUsageProbeScheduler's own guard clause).
      assert.equal(uw.USAGE_PROBE_INTERVALS.manual, null);
    });
  });

  // PRR-B R1 BLOCKING 1a: two concurrent refreshUsageProbe(provider) calls
  // must share one in-flight probe, never each start their own.
  describe('refreshUsageProbe — in-flight deduplication (PRR-B R1 BLOCKING 1a)', () => {
    it('two concurrent calls for the SAME provider share one underlying probe', async () => {
      const probeStore = fakeProbeStore();
      let calls = 0;
      let resolveExec;
      const execFileAsync = () => {
        calls += 1;
        return new Promise((resolve) => { resolveExec = resolve; });
      };
      const p1 = uw.refreshUsageProbe('claude', { probeStore, execFileAsync });
      const p2 = uw.refreshUsageProbe('claude', { probeStore, execFileAsync });
      assert.equal(calls, 1, 'the second call must not start a second probe');
      resolveExec('Current week (all models): 20% used');
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1, r2, 'both callers get the exact same result object');
    });

    it('a call for a DIFFERENT provider is never held back by one already in flight', async () => {
      const probeStore = fakeProbeStore();
      let claudeResolve;
      const execFileAsync = (cmd) => (cmd === 'claude'
        ? new Promise((resolve) => { claudeResolve = resolve; })
        : Promise.resolve('Gemini Models\tWeekly Limit Remaining\t10%\t2026-12-01T00:00:00Z'));
      const claudePromise = uw.refreshUsageProbe('claude', { probeStore, execFileAsync });
      const agyResult = await uw.refreshUsageProbe('antigravity', { probeStore, execFileAsync });
      assert.equal(agyResult.weeklyRemainingPct, 10);
      claudeResolve('Current week (all models): 50% used');
      await claudePromise;
    });

    it('a FRESH call after the first settles starts a real new probe, not the stale cached one', async () => {
      const probeStore = fakeProbeStore();
      let calls = 0;
      const execFileAsync = () => {
        calls += 1;
        return Promise.resolve(`Current week (all models): ${calls === 1 ? 10 : 90}% used`);
      };
      const first = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync });
      const second = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync });
      assert.equal(calls, 2);
      assert.equal(first.weeklyRemainingPct, 90);
      assert.equal(second.weeklyRemainingPct, 10);
    });

    it('clears its own in-flight entry even on a failed probe, so a later call is never wedged', async () => {
      const probeStore = fakeProbeStore();
      const failed = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.reject(new Error('boom')) });
      assert.equal(failed.status, 'not-configured');
      // If the entry were never cleared, this second call would reuse the
      // first (already-settled, discarded) promise forever instead of
      // running fresh.
      const result = await uw.refreshUsageProbe('claude', { probeStore, execFileAsync: () => Promise.resolve('Current week (all models): 5% used') });
      assert.equal(result.weeklyRemainingPct, 95);
    });
  });
});

// PRR-B R1 BLOCKING 3: unit tests for the 3 new HTTP routes and the 3 new
// CLI subverbs. Neither lib/routes/sessions.js nor lib/tc-verbs.js has its
// own test file in this car's scope, but nothing stops a test file this
// car DOES own from importing and exercising them directly — the scope
// boundary is which files this car may EDIT, not which modules a test may
// require.
describe('HTTP routes — GET /api/usage/probe, POST /api/usage/refresh, POST /api/usage/probe/interval (PRR-B R1 BLOCKING 3)', () => {
  const http = require('node:http');
  const { createServer } = require('../server');
  // A mutating (POST) request needs a verified launch binding regardless of
  // which route it targets — `lib/launch-binding-guard.js`'s own
  // caller-agnostic floor, ahead of any route-specific auth, refused every
  // POST below with 403 LAUNCH_BINDING_REQUIRED before this was added.
  const { bindProject } = require('./_shared-docs-callers');

  let server;
  let probeHomeDir;
  let savedTangleclawHome;
  let launchHeaders;

  before(() => {
    savedTangleclawHome = process.env.TANGLECLAW_HOME;
  });

  beforeEach(async () => {
    // Isolates _defaultProbeStore's flat file AND the fixed folder every
    // provider's CLI starts in from this machine's REAL TangleClaw home — a
    // route test must never read or write the operator's own real probe
    // history.
    probeHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-usage-probe-home-'));
    process.env.TANGLECLAW_HOME = probeHomeDir;
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const project = store.projects.create({ name: `usage-probe-route-test-${Date.now()}`, path: probeHomeDir, engine: 'claude' });
    launchHeaders = bindProject(project).headers;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(probeHomeDir, { recursive: true, force: true });
    uw._stopUsageProbeSchedulerForTests();
  });

  after(() => {
    if (savedTangleclawHome === undefined) delete process.env.TANGLECLAW_HOME;
    else process.env.TANGLECLAW_HOME = savedTangleclawHome;
  });

  function httpRequest(method, urlPath, body, callerHeaders = {}) {
    return new Promise((resolve, reject) => {
      const addr = server.address();
      const bodyStr = body != null ? JSON.stringify(body) : null;
      const headers = { 'Content-Type': 'application/json', ...callerHeaders };
      if (bodyStr != null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
      const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
      });
      req.on('error', reject);
      if (bodyStr != null) req.write(bodyStr);
      req.end();
    });
  }

  it('GET /api/usage/probe returns a provider-keyed snapshot (nothing probed yet) plus the configured interval', async () => {
    const res = await httpRequest('GET', '/api/usage/probe');
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body.usage).sort(), ['antigravity', 'claude', 'codex', 'grok']);
    assert.deepEqual(res.body.usage, { claude: null, codex: null, antigravity: null, grok: null });
    assert.equal(res.body.interval, uw.DEFAULT_USAGE_PROBE_INTERVAL);
  });

  it('GET /api/usage/probe?provider= refuses an unknown provider', async () => {
    const res = await httpRequest('GET', '/api/usage/probe?provider=bogus');
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'INVALID_PROVIDER');
  });

  it('GET /api/usage/probe?provider=claude returns a provider-keyed shape, never a bare object', async () => {
    const res = await httpRequest('GET', '/api/usage/probe?provider=claude');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.usage, { claude: null });
  });

  it('POST /api/usage/refresh refuses an unknown provider', async () => {
    const res = await httpRequest('POST', '/api/usage/refresh', { provider: 'bogus' }, launchHeaders);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'INVALID_PROVIDER');
  });

  it('POST /api/usage/refresh for one provider returns a provider-keyed shape plus the interval, with a real (not stubbed) probe behind it', async () => {
    const res = await httpRequest('POST', '/api/usage/refresh', { provider: 'claude' }, launchHeaders);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body.usage), ['claude']);
    // Shape-only, not an exact value: whether the real `claude` binary is
    // installed/authenticated varies by machine, and this route has no
    // deps-injection seam (routes call usageWindows with zero args) — the
    // route's own job is the plumbing, already proven not to crash either way.
    assert.ok(uw.USAGE_PROBE_STATUSES.includes(res.body.usage.claude.status));
    assert.equal(res.body.interval, uw.DEFAULT_USAGE_PROBE_INTERVAL);
    // #3931: where a real `claude` starts on a machine that has one. Without
    // it this test opened a session in the checkout running the tests, whose
    // SessionStart hooks reset the notes of any session at work there.
    assert.ok(fs.existsSync(path.join(probeHomeDir, 'usage-probe', 'claude')), 'claude starts in its own folder under the temp home');
  });

  it('POST /api/usage/probe/interval persists a valid interval, readable back from GET /api/usage/probe', async () => {
    const res = await httpRequest('POST', '/api/usage/probe/interval', { interval: '15m' }, launchHeaders);
    assert.equal(res.status, 200);
    assert.equal(res.body.interval, '15m');
    const probeRes = await httpRequest('GET', '/api/usage/probe');
    assert.equal(probeRes.body.interval, '15m');
  });

  it('POST /api/usage/probe/interval refuses an interval outside the enum', async () => {
    const res = await httpRequest('POST', '/api/usage/probe/interval', { interval: '5m' }, launchHeaders);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'INTERVAL_INVALID');
  });
});

describe('tc usage refresh/probe/interval — CLI subverbs & renderUsageProbe (PRR-B R1 BLOCKING 3)', () => {
  const tcVerbs = require('../lib/tc-verbs');

  function fakeCtx(overrides = {}) {
    return {
      argv: [],
      getJson: async () => { throw new Error('getJson not stubbed for this test'); },
      postJson: async () => { throw new Error('postJson not stubbed for this test'); },
      ...overrides
    };
  }

  describe('renderUsageProbe', () => {
    it('renders a configured provider with its weekly/5h percentages and observedAt', () => {
      const out = tcVerbs.renderUsageProbe({
        claude: { provider: 'claude', status: 'configured', weeklyRemainingPct: 30, fiveHourRemainingPct: null, subTiers: {}, observedAt: '2026-11-17T00:00:00.000Z', source: 'cli-print', error: null }
      });
      assert.match(out, /claude: weekly 30% left/);
      assert.match(out, /2026-11-17T00:00:00\.000Z/);
    });

    it('renders a sub-tier on its own indented line, never dropping it', () => {
      const out = tcVerbs.renderUsageProbe({
        claude: {
          provider: 'claude', status: 'configured', weeklyRemainingPct: 30, fiveHourRemainingPct: null,
          subTiers: { fable: { weeklyRemainingPct: 98, fiveHourRemainingPct: null } },
          observedAt: '2026-11-17T00:00:00.000Z', source: 'cli-print', error: null
        }
      });
      assert.match(out, /^\s+fable: weekly 98% left/m);
    });

    it('renders a not-present/not-configured status with its error, never a fabricated percentage', () => {
      const out = tcVerbs.renderUsageProbe({
        claude: { provider: 'claude', status: 'not-present', weeklyRemainingPct: null, fiveHourRemainingPct: null, subTiers: {}, observedAt: '2026-11-17T00:00:00.000Z', source: 'none', error: 'spawn claude ENOENT' }
      });
      assert.match(out, /claude: not-present — spawn claude ENOENT/);
    });

    it('renders "no probe on file yet" for a provider that was never probed', () => {
      assert.match(tcVerbs.renderUsageProbe({ claude: null }), /claude: no probe on file yet/);
    });

    it('renders an empty map as just the trailing newline every other render ends with, never throwing', () => {
      assert.equal(tcVerbs.renderUsageProbe({}), '\n');
    });
  });

  describe('runUsage — refresh/probe/interval', () => {
    it('"tc usage refresh" (no args) POSTs an empty body and renders the result', async () => {
      let posted = null;
      const ctx = fakeCtx({
        argv: ['refresh'],
        postJson: async (p, body) => {
          posted = { p, body };
          return { usage: { claude: { provider: 'claude', status: 'configured', weeklyRemainingPct: 10, fiveHourRemainingPct: null, subTiers: {}, observedAt: 't', source: 'cli-print', error: null } }, interval: '30m' };
        }
      });
      const result = await tcVerbs.runUsage(ctx);
      assert.equal(result.code, 0);
      assert.equal(posted.p, '/api/usage/refresh');
      assert.deepEqual(posted.body, {});
      assert.match(result.stdout, /weekly 10% left/);
    });

    it('"tc usage refresh --provider claude" POSTs {provider: "claude"}', async () => {
      let posted = null;
      const ctx = fakeCtx({
        argv: ['refresh', '--provider', 'claude'],
        postJson: async (p, body) => { posted = body; return { usage: {}, interval: '30m' }; }
      });
      await tcVerbs.runUsage(ctx);
      assert.deepEqual(posted, { provider: 'claude' });
    });

    it('"tc usage probe" (no args) GETs /api/usage/probe', async () => {
      let got = null;
      const ctx = fakeCtx({ argv: ['probe'], getJson: async (p) => { got = p; return { usage: {}, interval: '30m' }; } });
      const result = await tcVerbs.runUsage(ctx);
      assert.equal(result.code, 0);
      assert.equal(got, '/api/usage/probe');
    });

    it('"tc usage probe --provider codex" GETs with ?provider=codex', async () => {
      let got = null;
      const ctx = fakeCtx({ argv: ['probe', '--provider', 'codex'], getJson: async (p) => { got = p; return { usage: {}, interval: '30m' }; } });
      await tcVerbs.runUsage(ctx);
      assert.equal(got, '/api/usage/probe?provider=codex');
    });

    it('"tc usage interval <value>" POSTs {interval} and confirms the server\'s own answer, not the typed value', async () => {
      let posted = null;
      const ctx = fakeCtx({ argv: ['interval', '15m'], postJson: async (p, body) => { posted = { p, body }; return { interval: '15m' }; } });
      const result = await tcVerbs.runUsage(ctx);
      assert.equal(result.code, 0);
      assert.equal(posted.p, '/api/usage/probe/interval');
      assert.deepEqual(posted.body, { interval: '15m' });
      assert.match(result.stdout, /set to 15m/);
    });

    it('"tc usage interval" with no value refuses locally, never calling postJson at all', async () => {
      let called = false;
      const result = await tcVerbs.runUsage(fakeCtx({ argv: ['interval'], postJson: async () => { called = true; } }));
      assert.equal(result.code, 1);
      assert.equal(called, false);
    });

    // The bug this test caught (PRR-B R1 BLOCKING 3's own test-writing):
    // refresh/probe had no try/catch at all before this fix — a server
    // refusal propagated as an uncaught exception out of runUsage instead
    // of the clean code-2 stderr line calibrate/interval already give.
    it('a server refusal on "tc usage refresh" renders as a code-2 stderr line, never an uncaught exception', async () => {
      const ctx = fakeCtx({
        argv: ['refresh', '--provider', 'bogus'],
        postJson: async () => { throw Object.assign(new Error('bad'), { body: { code: 'INVALID_PROVIDER', error: 'provider must be one of claude, codex, antigravity.' } }); }
      });
      const result = await tcVerbs.runUsage(ctx);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /INVALID_PROVIDER/);
    });

    it('a server refusal on "tc usage probe" renders as a code-2 stderr line, never an uncaught exception', async () => {
      const ctx = fakeCtx({
        argv: ['probe', '--provider', 'bogus'],
        getJson: async () => { throw Object.assign(new Error('bad'), { body: { code: 'INVALID_PROVIDER', error: 'provider must be one of claude, codex, antigravity.' } }); }
      });
      const result = await tcVerbs.runUsage(ctx);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /INVALID_PROVIDER/);
    });

    it('a server refusal on "tc usage interval" renders as a code-2 stderr line', async () => {
      const ctx = fakeCtx({
        argv: ['interval', '5m'],
        postJson: async () => { throw Object.assign(new Error('bad'), { body: { code: 'INTERVAL_INVALID', error: 'interval must be one of 15m, 30m, 1h, manual' } }); }
      });
      const result = await tcVerbs.runUsage(ctx);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /INTERVAL_INVALID/);
    });

    it('rejects an unknown subverb', async () => {
      const result = await tcVerbs.runUsage(fakeCtx({ argv: ['bogus'] }));
      assert.equal(result.code, 1);
      assert.match(result.stderr, /needs a subverb/);
    });
  });
});
