'use strict';

/*
 * #3440 — Model-sunset hotfix: a live Antigravity roster reader
 * (`lib/engine-models.js`), tiered seat-tier defaults and sunset-migration
 * mappings for every `data/engines/*.json` profile, and the Antigravity
 * `lib/profile-reconciler.js` adapter that makes a real `models` block safe
 * to declare for this engine.
 *
 * The adapter exists because `test/engine-models.test.js`'s "Antigravity
 * offers no model selection until its running model can be observed"
 * documents a real, already-reverted regression: a `models` block with no
 * registered adapter sets `_scheduleModelReconciliation` (lib/sessions.js)
 * to `UNSUPPORTED_ENGINE`/held PERMANENTLY on any launch with a selected
 * model. Live verification on this machine (agy CLI installed, real
 * `~/.gemini/antigravity-cli/{conversation_summaries.db,conversations/*.db}`
 * files present) found a genuine out-of-band observation source — a
 * `<USER_SETTINGS_CHANGE>` block recording `` The user changed setting
 * `Model Selection` from … to <label>. `` inside a conversation's
 * `gen_metadata` blobs — so this car restores the `models`/`effort` block
 * AND registers a real, observation-only adapter, closing the gap instead
 * of reintroducing the regression. See `lib/profile-reconciler.js#
 * _readAntigravityActiveModel`'s own doc comment for exactly what was
 * verified live and what remains an open question (launch-time coverage).
 */

const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const models = require('../lib/engine-models');
const reconciler = require('../lib/profile-reconciler');
const { setLevel } = require('../lib/logger');

setLevel('error');

const ENGINES_DIR = path.join(__dirname, '..', 'data', 'engines');

/**
 * A bundled engine profile, as shipped.
 * @param {string} id - Engine id
 * @returns {object}
 */
function bundled(id) {
  return JSON.parse(fs.readFileSync(path.join(ENGINES_DIR, `${id}.json`), 'utf8'));
}

beforeEach(() => {
  models._internals._clearAgyModelsCache();
  reconciler._resetForTests();
});

/**
 * A `startedAtMs` this many ms in the past, never exactly second-aligned —
 * same convention as `test/profile-reconciler.test.js`'s own helper.
 * @param {number} offsetMs
 * @returns {number}
 */
function startedAtMsAgo(offsetMs) {
  const ts = Date.now() - offsetMs;
  return ts % 1000 === 0 ? ts + 1 : ts;
}

const savedDirs = [];
after(() => { for (const dir of savedDirs) fs.rmSync(dir, { recursive: true, force: true }); });

/** A new folder for a test's own files. @returns {string} */
function savedDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-agy-list-'));
  savedDirs.push(dir);
  return dir;
}

/** The real tab-separated `agy models` output format, built from a list of `[id, label]` pairs. */
function agyModelsStdout(pairs) {
  return `Fetching available models...\n${pairs.map(([id, label]) => `${id}\t${label}`).join('\n')}\n`;
}

describe('readAgyModelsCli / asyncRoster — the live Antigravity roster reader (#3440)', () => {
  const PROFILE = {
    id: 'antigravity', name: 'Antigravity',
    models: { flag: '--model', offered: ['gemini-4-neon-high', 'gemini-4-carbon-high'], roster: { source: 'agy-models-cli' } }
  };

  it('parses the real tab-separated "<id>\\t<label>" output, skipping the leading status line', async () => {
    const stdout = agyModelsStdout([['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)']]);
    const read = await models.asyncRoster(PROFILE, { runAgyModels: async () => stdout });
    assert.deepEqual(read.models, [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' }
    ]);
    assert.equal(read.source, 'agy-models-cli');
  });

  it('defaults to the real "agy models" command/args — no --json flag (verified: none exists)', async () => {
    let seenArgs = null;
    await models.asyncRoster(PROFILE, { runAgyModels: async (args) => { seenArgs = args; return agyModelsStdout([['gemini-4-neon-high', 'x']]); } });
    assert.deepEqual(seenArgs, ['models']);
  });

  it('falls back to parsing a JSON array if a future agy version emits one instead', async () => {
    const read = await models.asyncRoster(PROFILE, { runAgyModels: async () => JSON.stringify(['gemini-4-neon-high']) });
    assert.deepEqual(read.models, [{ id: 'gemini-4-neon-high', label: 'gemini-4-neon-high' }]);
  });

  it('drops a line whose id-looking column is malformed rather than crashing', async () => {
    const stdout = 'gemini-4-neon-high\tGemini 4 Neon (High)\n../not an id\tBad\n';
    const read = await models.asyncRoster(PROFILE, { runAgyModels: async () => stdout });
    assert.deepEqual(read.models, [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
  });

  it('reports unavailable when nothing readable came out of either parse path', async () => {
    const read = await models.asyncRoster(PROFILE, { runAgyModels: async () => 'Fetching available models...\n' });
    assert.equal(read.unavailable, true);
    assert.match(read.reason, /did not contain anything/);
  });

  it('reports unavailable, with the error message, when the CLI itself fails to run', async () => {
    const read = await models.asyncRoster(PROFILE, { runAgyModels: async () => { throw new Error('agy: command not found'); } });
    assert.equal(read.unavailable, true);
    assert.match(read.reason, /agy: command not found/);
  });

  it('caches a read for AGY_MODELS_CACHE_TTL_MS and re-invokes once it elapses', async () => {
    let calls = 0;
    const run = async () => { calls += 1; return agyModelsStdout([['gemini-4-neon-high', 'x']]); };
    let now = 1_000_000;
    await models.asyncRoster(PROFILE, { runAgyModels: run, now: () => now });
    now += 1000;
    await models.asyncRoster(PROFILE, { runAgyModels: run, now: () => now });
    assert.equal(calls, 1, 'second read within the TTL must reuse the cached value');
    now += models._internals.AGY_MODELS_CACHE_TTL_MS + 1;
    await models.asyncRoster(PROFILE, { runAgyModels: run, now: () => now });
    assert.equal(calls, 2);
  });

  it('forceRefresh bypasses the cache even inside the TTL window', async () => {
    let calls = 0;
    const run = async () => { calls += 1; return agyModelsStdout([['gemini-4-neon-high', 'x']]); };
    const now = () => 1_000_000;
    await models.asyncRoster(PROFILE, { runAgyModels: run, now });
    await models.asyncRoster(PROFILE, { runAgyModels: run, now, forceRefresh: true });
    assert.equal(calls, 2);
  });

  it('roster() (the sync entry point) runs nothing: it answers with the last list, or says there is none yet', async () => {
    const ran = [];
    const deps = { runAgyModels: async (args) => { ran.push(args); return agyModelsStdout([['gemini-4-neon-high', 'Neon']]); } };
    const none = models.roster(PROFILE, deps);
    assert.equal(none.unavailable, true);
    assert.match(none.reason, /has not been read yet/);
    assert.equal(ran.length, 0);
    await models.asyncRoster(PROFILE, deps);
    assert.deepEqual(models.roster(PROFILE, deps).models, [{ id: 'gemini-4-neon-high', label: 'Neon' }]);
    assert.equal(ran.length, 1);
  });

  it('asyncRoster() refuses a sync-only source instead of spawning anything', async () => {
    const codexLike = { id: 'codex', models: { flag: '--model', offered: ['x'], roster: { source: 'static-list', models: [] } } };
    const read = await models.asyncRoster(codexLike);
    assert.equal(read.unavailable, true);
    assert.match(read.reason, /roster\(\)/);
  });

  it('validateModelsBlock accepts "agy-models-cli" as a known roster source', () => {
    assert.deepEqual(models.validateModelsBlock(PROFILE.models), []);
  });

  it('reads the REAL installed agy CLI end to end when no runAgyModels seam is given (this machine)', async () => {
    const read = await models.asyncRoster(PROFILE, { forceRefresh: true, savedList: path.join(savedDir(), 'agy-model-list.json') });
    // Only asserted if agy is actually installed here — the same honest,
    // environment-dependent posture `_observeViaTrustedSource`'s own tests
    // take for a real tmux/engine binary.
    if (read.unavailable) return;
    assert.ok(read.models.length > 0);
    assert.ok(read.models.some((m) => m.id === 'gemini-4-neon-high'));
  });
});

describe('offeredWithAvailabilityAsync / checkSelectionAsync (#3440)', () => {
  const PROFILE = {
    id: 'antigravity', name: 'Antigravity',
    models: { flag: '--model', offered: ['gemini-4-neon-high', 'gemini-4-carbon-high'], roster: { source: 'agy-models-cli' } }
  };
  const run = async () => agyModelsStdout([['gemini-4-neon-high', 'Gemini 4 Neon (High)']]);

  it('offeredWithAvailabilityAsync marks a listed model available and an unlisted one not', async () => {
    const avail = await models.offeredWithAvailabilityAsync(PROFILE, { runAgyModels: run });
    assert.equal(avail.state, 'ok');
    const byId = new Map(avail.models.map((m) => [m.id, m]));
    assert.equal(byId.get('gemini-4-neon-high').available, true);
    assert.equal(byId.get('gemini-4-carbon-high').available, false);
  });

  it('checkSelectionAsync confirms a model the async roster actually lists', async () => {
    const result = await models.checkSelectionAsync(PROFILE, 'gemini-4-neon-high', { runAgyModels: run });
    assert.deepEqual(result, { ok: true });
  });

  it('checkSelectionAsync refuses MODEL_UNAVAILABLE for an offered model the roster does not list', async () => {
    const result = await models.checkSelectionAsync(PROFILE, 'gemini-4-carbon-high', { runAgyModels: run });
    assert.equal(result.code, 'MODEL_UNAVAILABLE');
  });

  it('checkSelectionAsync refuses a model that neither the CLI nor the bundled list names, and a retired one before the CLI ever runs (#4265)', async () => {
    assert.equal((await models.checkSelectionAsync(PROFILE, 'not-offered-id', { runAgyModels: run })).code, 'MODEL_NOT_OFFERED');
    const retired = { ...PROFILE, migrations: { 'gemini-3-old': { replaceWith: 'gemini-4-neon-high' } } };
    const result = await models.checkSelectionAsync(retired, 'gemini-3-old', { runAgyModels: () => assert.fail('no need to run the CLI') });
    assert.equal(result.code, 'MODEL_NOT_OFFERED');
  });

  it('checkSelectionAsync refuses ROSTER_UNAVAILABLE when the CLI fails', async () => {
    const result = await models.checkSelectionAsync(PROFILE, 'gemini-4-neon-high', { runAgyModels: async () => { throw new Error('no agy'); } });
    assert.equal(result.code, 'ROSTER_UNAVAILABLE');
  });

  it('both async functions still answer correctly for a sync-sourced engine (uniform entry point)', async () => {
    const codex = { id: 'codex', name: 'Codex', models: { flag: '--model', offered: ['gpt-6-luna'], roster: { source: 'static-list', models: [{ id: 'gpt-6-luna', label: 'Luna' }] } } };
    const avail = await models.offeredWithAvailabilityAsync(codex);
    assert.deepEqual(avail.models, [{ id: 'gpt-6-luna', label: 'Luna', available: true, reason: null }]);
    const check = await models.checkSelectionAsync(codex, 'gpt-6-luna');
    assert.deepEqual(check, { ok: true });
  });

  it('checkSelectionAsync forces a fresh roster read past a still-live cache (#3440 PRR-B R2 BLOCKING 1) — a model dropped from the live roster is refused, not confirmed from a stale cached hit', async () => {
    let calls = 0;
    const run = async () => {
      calls += 1;
      return calls === 1
        ? agyModelsStdout([['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)']])
        : agyModelsStdout([['gemini-4-carbon-high', 'Gemini 4 Carbon (High)']]);
    };
    // Prime the cache with a roster that lists the model, well inside the TTL window.
    const primed = await models.checkSelectionAsync(PROFILE, 'gemini-4-neon-high', { runAgyModels: run });
    assert.deepEqual(primed, { ok: true });
    assert.equal(calls, 1);

    // The live roster has since dropped the model (second `run` call no
    // longer lists it, though the roster itself is still available) — a
    // consequential re-check must see that, not the cached hit.
    const after = await models.checkSelectionAsync(PROFILE, 'gemini-4-neon-high', { runAgyModels: run });
    assert.equal(after.code, 'MODEL_UNAVAILABLE', JSON.stringify(after));
    assert.equal(calls, 2, 'checkSelectionAsync must re-invoke the reader rather than answer from cache');
  });

  it('offeredWithAvailabilityAsync (display/listing) still uses the cache — unlike checkSelectionAsync, it is not required to force a fresh read', async () => {
    let calls = 0;
    const run = async () => {
      calls += 1;
      return calls === 1
        ? agyModelsStdout([['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)']])
        : agyModelsStdout([['gemini-4-carbon-high', 'Gemini 4 Carbon (High)']]);
    };
    const first = await models.offeredWithAvailabilityAsync(PROFILE, { runAgyModels: run });
    assert.equal(first.models.find((m) => m.id === 'gemini-4-neon-high').available, true);
    const second = await models.offeredWithAvailabilityAsync(PROFILE, { runAgyModels: run });
    assert.equal(second.models.find((m) => m.id === 'gemini-4-neon-high').available, true, 'display stays on the cached roster inside the TTL window');
    assert.equal(calls, 1, 'listing must not re-shell out to the CLI on every render');
  });
});

describe('the last list agy gave (#4265)', () => {
  const PROFILE = {
    id: 'antigravity', name: 'Antigravity',
    models: { flag: '--model', offered: ['gemini-4-neon-high'], roster: { source: 'agy-models-cli', maxAgeHours: 168 } }
  };
  const HOUR = 3600 * 1000;
  let clock;
  let runs;
  let answer; // what the next run prints, or an Error it fails with
  let deps;

  beforeEach(() => {
    clock = Date.parse('2026-12-26T00:00:00Z');
    runs = 0;
    answer = agyModelsStdout([['gemini-4-neon-high', 'Neon'], ['gemini-5-brand-new', 'New']]);
    deps = {
      now: () => clock,
      savedList: path.join(savedDir(), 'agy-model-list.json'),
      runAgyModels: async () => {
        runs += 1;
        await new Promise((resolve) => setImmediate(resolve));
        if (answer instanceof Error) throw answer;
        return answer;
      }
    };
  });

  const restart = () => models._internals._clearAgyModelsCache();
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  const poll = (id) => models.checkSelectionAsync(PROFILE, id, { ...deps, display: true });

  it('is kept across a restart, for its owner alone, so a model that is not bundled can be launched at once', async () => {
    await models.offeredWithAvailabilityAsync(PROFILE, deps);
    assert.equal(fs.statSync(deps.savedList).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(deps.savedList)), ['agy-model-list.json'], 'and nothing half written beside it');
    restart();
    assert.deepEqual(models.checkSelection(PROFILE, 'gemini-5-brand-new', deps), { ok: true });
    assert.equal(models.checkSelection(PROFILE, 'gemini-9', deps).code, 'MODEL_NOT_OFFERED');
    assert.equal(runs, 1, 'the launch started no process');
    clock += 169 * HOUR;
    assert.equal(models.checkSelection(PROFILE, 'gemini-5-brand-new', { ...deps, newChoice: true }).code, 'ROSTER_UNAVAILABLE', 'a week later it is too old for a new choice');
    const stored = models.checkSelection(PROFILE, 'gemini-5-brand-new', deps);
    assert.deepEqual([stored.ok, /only confirmed by an old list/.test(stored.note)], [true, true]);
    assert.equal(models.checkSelection(PROFILE, 'gemini-9', deps).code, 'MODEL_NOT_OFFERED');
  });

  it('counts as absent when the saved file is damaged, foreign or holds something else', async () => {
    await models.asyncRoster(PROFILE, deps);
    const good = JSON.parse(fs.readFileSync(deps.savedList, 'utf8'));
    const bad = ['', '{', 'null', '[]', { ...good, models: 'x' }, { ...good, models: [] }, { ...good, models: [{ id: '--flag' }] }, { ...good, readAt: 'soon' }, { ...good, command: 'other models' }];
    for (const content of bad) {
      fs.writeFileSync(deps.savedList, typeof content === 'string' ? content : JSON.stringify(content));
      restart();
      assert.equal(models.checkSelection(PROFILE, 'gemini-4-neon-high', deps).code, 'ROSTER_UNAVAILABLE', JSON.stringify(content));
    }
    fs.writeFileSync(deps.savedList, JSON.stringify({ ...good, models: [{ id: 'gemini-4-neon-high', label: 'two\nlines' }, { id: '../x' }] }));
    restart();
    assert.deepEqual(models.roster(PROFILE, deps).models, [{ id: 'gemini-4-neon-high', label: 'two lines' }], 'what is left is checked like the CLI\'s output');
  });

  it('is only passed by for a bundled model while there is none yet: that one is checked after the launch', () => {
    for (const [id, passes] of [['gemini-4-neon-high', true], ['gemini-5-brand-new', false]]) {
      assert.equal(models.checkSelection(PROFILE, id, deps).code, 'ROSTER_UNAVAILABLE');
      assert.equal(models.needsAsyncConfirmation(PROFILE, id, deps), passes);
    }
  });

  it('is not passed by once there is one, however old it is', async () => {
    await models.asyncRoster(PROFILE, deps);
    const refusal = () => models.checkSelection(PROFILE, 'gemini-4-neon-high', { ...deps, newChoice: true }).reason;
    for (const [time, says] of [[0, undefined], [169 * HOUR, /last read 7 day\(s\) ago \(press Refresh/], [-2 * 169 * HOUR, /dated in the future.*clock, then press Refresh/]]) {
      clock += time;
      assert.equal(models.needsAsyncConfirmation(PROFILE, 'gemini-4-neon-high', deps), false);
      if (says) assert.match(refusal(), says); else assert.equal(refusal(), says);
    }
    answer = new Error('no network');
    await models.asyncRoster(PROFILE, { ...deps, forceRefresh: true });
    assert.equal(models.needsAsyncConfirmation(PROFILE, 'gemini-4-neon-high', deps), false);
    assert.match(refusal(), /it failed \(no network\) \(press Refresh/);
  });

  it('is what a hundred polls get, without waiting; the first one has it read, once', async () => {
    const first = await Promise.all(Array.from({ length: 100 }, () => poll('gemini-4-neon-high')));
    assert.ok(first.every((result) => result.code === 'ROSTER_UNAVAILABLE'));
    await settled();
    assert.equal(runs, 1);
    assert.deepEqual(await poll('gemini-5-brand-new'), { ok: true });
    clock += 23 * HOUR;
    await poll('gemini-4-neon-high');
    await settled();
    assert.equal(runs, 1, 'a list of the same day is good enough for a poll');
    clock += 2 * HOUR;
    assert.deepEqual(await poll('gemini-4-neon-high'), { ok: true });
    await settled();
    assert.equal(runs, 2);
  });

  it('is not asked for again at once when that failed', async () => {
    answer = new Error('no network');
    await poll('gemini-4-neon-high');
    await settled();
    assert.match((await poll('gemini-4-neon-high')).reason, /no network/);
    clock += 4 * 60 * 1000;
    await poll('gemini-4-neon-high');
    await settled();
    assert.equal(runs, 1);
    clock += 60 * 1000;
    await poll('gemini-4-neon-high');
    await settled();
    assert.equal(runs, 2);
  });

  it('is read anew when the installed CLI is another build', async () => {
    const bin = savedDir();
    const agy = path.join(bin, 'agy');
    /** Install an agy that lists this model. */
    const install = (id) => fs.writeFileSync(agy, `#!/bin/sh\nprintf '${id}\\tLabel\\n'\n`, { mode: 0o755 });
    const real = { now: deps.now, savedList: deps.savedList, env: { PATH: bin } };
    const byPath = { ...PROFILE, models: { ...PROFILE.models, roster: { ...PROFILE.models.roster, command: agy } } };
    install('gemini-4-neon-high');
    await models.offeredWithAvailabilityAsync(byPath, real);
    clock += 10 * 60 * 1000;
    const again = () => models.checkSelectionAsync(byPath, 'gemini-5-after-update', { ...real, display: true });
    assert.equal((await again()).code, 'MODEL_NOT_OFFERED');
    install('gemini-5-after-update');
    await again();
    for (let i = 0; i < 100 && !(await again()).ok; i += 1) await settled();
    assert.deepEqual(await again(), { ok: true });
  });

  it('is read once for everybody who presses Refresh at the same time, and not again within seconds', async () => {
    const all = await Promise.all(Array.from({ length: 5 }, () => models.refreshModels(PROFILE, deps)));
    assert.equal(runs, 1);
    assert.ok(all.every((result) => result.source.kind === 'cli' && result.models.length === 2));
    clock += models._internals.REFRESH_MIN_INTERVAL_MS - 1;
    await models.refreshModels(PROFILE, deps);
    assert.equal(runs, 1);
    clock += 1;
    await models.refreshModels(PROFILE, deps);
    assert.equal(runs, 2);
  });

  it('stands when a Refresh fails, and the page is told', async () => {
    await models.refreshModels(PROFILE, deps);
    const readAt = new Date(clock).toISOString();
    answer = new Error('no network');
    clock += HOUR;
    const after = await models.refreshModels(PROFILE, deps);
    assert.deepEqual(after.models.map((m) => [m.id, m.available]), [['gemini-4-neon-high', true], ['gemini-5-brand-new', true]]);
    assert.deepEqual(after.source, { engine: 'Antigravity', kind: 'cli', updated: 'refresh', readAt, cliVersion: null,
      reason: 'the installed Antigravity CLI\'s model list could not be read: it failed (no network)' });
    assert.deepEqual(models.checkSelection(PROFILE, 'gemini-5-brand-new', deps), { ok: true });
  });

  it('says why the real command gave none, without what it printed', async () => {
    const bin = savedDir();
    const agy = path.join(bin, 'agy');
    const roster = { ...PROFILE.models.roster, command: agy };
    const reason = async () => (await models.refreshModels({ ...PROFILE, models: { ...PROFILE.models, roster } }, { ...deps, runAgyModels: undefined })).source.reason;
    assert.match(await reason(), /could not be read: the CLI is not installed$/);
    fs.writeFileSync(agy, '#!/bin/sh\necho marked-secret >&2\nexit 3\n', { mode: 0o755 });
    clock += HOUR;
    assert.match(await reason(), /could not be read: it failed \(3\)$/);
  });
});

describe('a read of agy\'s list that hangs (#4265)', () => {
  let dir;
  let deps;
  const left = path.join(os.tmpdir(), `tc-agy-left-${process.pid}`);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const pidIn = () => Number(fs.readFileSync(left, 'utf8'));

  /** Install an agy that does this. */
  const install = (lines) => fs.writeFileSync(path.join(dir, 'agy'), `#!/bin/sh\n${lines}\n`, { mode: 0o755 });
  const profile = () => ({ id: 'antigravity', name: 'Antigravity', models: { flag: '--model', offered: ['gemini-4-neon-high'], roster: { source: 'agy-models-cli', maxAgeHours: 168, command: path.join(dir, 'agy') } } });
  const read = () => models.asyncRoster(profile(), { ...deps, forceRefresh: true });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-agy-hangs-'));
    deps = { savedList: path.join(dir, 'agy-model-list.json') };
    install("printf 'gemini-4-neon-high\\tNeon\\n'");
    assert.deepEqual((await read()).models.map((m) => m.id), ['gemini-4-neon-high']);
    deps.readLimitMs = 700;
  });
  afterEach(() => {
    if (fs.existsSync(left) && alive(pidIn())) process.kill(pidIn(), 'SIGKILL');
    fs.rmSync(left, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A later read works. */
  const goesOn = async () => {
    install("printf 'gemini-5-after\\tNew\\n'");
    delete deps.readLimitMs;
    assert.deepEqual((await read()).models.map((m) => m.id), ['gemini-5-after']);
  };

  it('ends as a failed one when agy ignores a request to stop, and that agy is gone', { timeout: 20000 }, async () => {
    install(`trap '' TERM\necho $$ > '${left}'\nexec sleep 60`);
    const failed = await read();
    assert.deepEqual([failed.models.map((m) => m.id), failed.failed], [['gemini-4-neon-high'], 'the installed Antigravity CLI\'s model list could not be read: it did not answer in time'], 'the last list stands');
    assert.equal(alive(pidIn()), false);
    await goesOn();
  });

  it('ends when a process that agy left behind keeps the output open, and leaves that process alone', { timeout: 20000 }, async () => {
    const pipes = () => process.getActiveResourcesInfo().filter((kind) => kind === 'PipeWrap').length;
    const before = pipes();
    install(`printf 'gemini-9-whole\\tWhole\\n'\nsleep 60 &\necho $! > '${left}'`);
    assert.deepEqual((await read()).models.map((m) => m.id), ['gemini-9-whole'], 'agy itself finished, so its list counts');
    assert.deepEqual([pipes() <= before, alive(pidIn())], [true, true], 'our ends are closed, and that process is not ours to stop');
    await goesOn();
  });
});

describe('validateDefaultsBlock / defaultModelFor (#3440)', () => {
  it('an absent block is not a problem', () => {
    assert.deepEqual(models.validateDefaultsBlock(undefined), []);
    assert.deepEqual(models.validateDefaultsBlock(null), []);
  });

  it('rejects a non-object', () => {
    assert.ok(models.validateDefaultsBlock('nope').length > 0);
    assert.ok(models.validateDefaultsBlock(['a']).length > 0);
  });

  it('rejects a tier value that is not a valid model id', () => {
    assert.ok(models.validateDefaultsBlock({ standard: '../bad' }).length > 0);
  });

  it('accepts a partial block (not every tier set)', () => {
    assert.deepEqual(models.validateDefaultsBlock({ standard: 'claude-sonnet-5' }), []);
  });

  it('defaultModelFor returns null when the engine has no defaults block', () => {
    assert.equal(models.defaultModelFor({ id: 'x' }, 'standard'), null);
  });

  it('defaultModelFor returns null when the tier is unset', () => {
    const profile = { id: 'x', defaults: { standard: 'm' } };
    assert.equal(models.defaultModelFor(profile, 'minimum'), null);
  });

  it('defaultModelFor returns null when the default names a model not in models.offered', () => {
    const profile = { id: 'x', models: { flag: '--model', offered: ['other'], roster: { source: 'static-list', models: [] } }, defaults: { standard: 'drifted-away' } };
    assert.equal(models.defaultModelFor(profile, 'standard'), null);
  });

  it('defaultModelFor returns the id when it is offered', () => {
    const profile = { id: 'x', models: { flag: '--model', offered: ['m'], roster: { source: 'static-list', models: [] } }, defaults: { standard: 'm' } };
    assert.equal(models.defaultModelFor(profile, 'standard'), 'm');
  });

  it('defaultModelFor returns the id even with no models block at all (declarative metadata, not gated on a selector existing)', () => {
    const profile = { id: 'x', defaults: { standard: 'm' } };
    assert.equal(models.defaultModelFor(profile, 'standard'), 'm');
  });

  it('defaultModelFor returns null for an invalid defaults block rather than guessing', () => {
    const profile = { id: 'x', defaults: { standard: '../bad' } };
    assert.equal(models.defaultModelFor(profile, 'standard'), null);
  });

  it('DEFAULT_TIERS names exactly the three seat tiers', () => {
    assert.deepEqual(models.DEFAULT_TIERS, ['standard', 'lightweight', 'minimum']);
  });
});

describe('validateMigrationsBlock / resolveModelMigration (#3440)', () => {
  it('an absent block is not a problem', () => {
    assert.deepEqual(models.validateMigrationsBlock(undefined), []);
  });

  it('rejects a non-object, a malformed key, and a malformed replaceWith', () => {
    assert.ok(models.validateMigrationsBlock('nope').length > 0);
    assert.ok(models.validateMigrationsBlock({ '../bad': { replaceWith: 'ok' } }).length > 0);
    assert.ok(models.validateMigrationsBlock({ argon: { replaceWith: '../bad' } }).length > 0);
  });

  it('rejects a non-object entry', () => {
    assert.ok(models.validateMigrationsBlock({ argon: 'not-an-object' }).length > 0);
  });

  it('rejects a retiredOn that is not an ISO date', () => {
    assert.ok(models.validateMigrationsBlock({ argon: { replaceWith: 'ok', retiredOn: '12/01/2026' } }).length > 0);
  });

  it('accepts a well-formed entry with and without retiredOn', () => {
    assert.deepEqual(models.validateMigrationsBlock({ argon: { replaceWith: 'ok' } }), []);
    assert.deepEqual(models.validateMigrationsBlock({ argon: { replaceWith: 'ok', retiredOn: '2026-12-01' } }), []);
  });

  it('resolveModelMigration reports {retired: false} for an engine with no migrations block', () => {
    assert.deepEqual(models.resolveModelMigration({ id: 'x' }, 'argon'), { retired: false });
  });

  it('resolveModelMigration reports {retired: false} for a model not in the map', () => {
    const profile = { id: 'x', migrations: { argon: { replaceWith: 'm' } } };
    assert.deepEqual(models.resolveModelMigration(profile, 'still-current'), { retired: false });
  });

  it('resolveModelMigration reports the replacement and retiredOn for a mapped model', () => {
    const profile = { id: 'x', migrations: { argon: { replaceWith: 'gemini-4-neon-high', retiredOn: '2026-12-01' } } };
    assert.deepEqual(models.resolveModelMigration(profile, 'argon'), { retired: true, replaceWith: 'gemini-4-neon-high', retiredOn: '2026-12-01' });
  });

  it('resolveModelMigration defaults retiredOn to null when the entry omits it', () => {
    const profile = { id: 'x', migrations: { argon: { replaceWith: 'm' } } };
    assert.deepEqual(models.resolveModelMigration(profile, 'argon'), { retired: true, replaceWith: 'm', retiredOn: null });
  });

  it('resolveModelMigration ignores an invalid migrations block rather than guessing', () => {
    const profile = { id: 'x', migrations: { argon: { replaceWith: '../bad' } } };
    assert.deepEqual(models.resolveModelMigration(profile, 'argon'), { retired: false });
  });

  it('resolveModelMigration refuses a non-string modelId without throwing', () => {
    const profile = { id: 'x', migrations: { argon: { replaceWith: 'm' } } };
    assert.deepEqual(models.resolveModelMigration(profile, null), { retired: false });
    assert.deepEqual(models.resolveModelMigration(profile, undefined), { retired: false });
  });
});

describe('the bundled profiles — models/defaults/migrations audit (#3440)', () => {
  const ids = fs.readdirSync(ENGINES_DIR).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));

  it('every bundled profile\'s defaults/migrations blocks validate with no errors', () => {
    for (const id of ids) {
      const profile = bundled(id);
      assert.deepEqual(models.validateDefaultsBlock(profile.defaults), [], `${id}.defaults`);
      assert.deepEqual(models.validateMigrationsBlock(profile.migrations), [], `${id}.migrations`);
    }
  });

  it('every tier a profile with a models block actually SETS in defaults resolves to a currently-offered model', () => {
    for (const id of ids) {
      const profile = bundled(id);
      if (!profile.models || !profile.defaults) continue;
      for (const tier of models.DEFAULT_TIERS) {
        if (profile.defaults[tier] === undefined) continue;
        const resolved = models.defaultModelFor(profile, tier);
        assert.notEqual(resolved, null, `${id}.defaults.${tier} ("${profile.defaults[tier]}") must be in models.offered`);
        assert.ok(profile.models.offered.includes(resolved), `${id}.defaults.${tier}`);
      }
    }
  });

  it('a retired id a migrations entry names is never ALSO still in models.offered (it would be ambiguous: current or retired?)', () => {
    for (const id of ids) {
      const profile = bundled(id);
      if (!profile.models || !profile.migrations) continue;
      for (const retiredId of Object.keys(profile.migrations)) {
        assert.ok(!profile.models.offered.includes(retiredId), `${id}: "${retiredId}" is both retired (migrations) and offered`);
      }
    }
  });

  it('Antigravity declares a real models/effort block, backed by an agy-models-cli roster and a registered reconciler adapter (#3440)', () => {
    const antigravity = bundled('antigravity');
    assert.equal(antigravity.models.flag, '--model');
    assert.equal(antigravity.models.roster.source, 'agy-models-cli');
    assert.ok(antigravity.models.offered.includes('gemini-4-neon-high'));
    assert.equal(antigravity.effort.mode, 'flag');
    assert.equal(antigravity.effort.flag, '--effort');
    assert.deepEqual(antigravity.effort.offered, ['low', 'medium', 'high', 'xhigh', 'max']);
    // The exact gap a real models block with no adapter would reopen —
    // see test/engine-models.test.js's own regression assertion.
    assert.ok(reconciler.getAdapter('antigravity'), 'a models block here REQUIRES a registered adapter, or every launch with a selected model holds forever');
  });

  it('Antigravity\'s offered list excludes the retired Argon-tier orchestrator entry', () => {
    const antigravity = bundled('antigravity');
    assert.ok(!antigravity.models.offered.includes('gemini-pro-orchestrator-argon'));
  });

  it('Antigravity\'s #3440 migration mapping (argon / gemini-pro-orchestrator-argon -> gemini-4-neon-high) resolves to an offered model', () => {
    const antigravity = bundled('antigravity');
    for (const retiredId of ['argon', 'gemini-pro-orchestrator-argon']) {
      const result = models.resolveModelMigration(antigravity, retiredId);
      assert.equal(result.retired, true, retiredId);
      assert.ok(antigravity.models.offered.includes(result.replaceWith), `${retiredId} -> ${result.replaceWith}`);
    }
  });

  it('Codex retires gpt-5.6-sol: refused with its date and successor where it is stored, never replaced on its own (#4265)', () => {
    const codex = bundled('codex');
    assert.deepEqual(codex.migrations, { 'gpt-5.6-sol': { retiredOn: '2026-12-23', replaceWith: 'gpt-6.2-sol' } });
    const retired = { retired: true, replaceWith: 'gpt-6.2-sol', retiredOn: '2026-12-23' };
    assert.deepEqual(models.resolveModelRetirementForLaunch(codex, 'gpt-5.6-sol'), { ...retired, action: 'prompt' });
    assert.deepEqual(models.resolveModelRetirementForLaunch(codex, 'gpt-5.6-sol', { autoRemap: true, tier: 'minimum' }), { ...retired, action: 'auto-remap' });
  });

  it('every other engine (claude, grok, aider) still has no migrations entries — nothing else has been retired', () => {
    for (const id of ['claude', 'grok', 'aider']) {
      assert.deepEqual(bundled(id).migrations, {}, id);
    }
  });

  it('claude/codex/grok keep their effort axis in lib/engines.js\'s ENGINE_EFFORT, never duplicated on the on-disk profile', () => {
    // Antigravity is the one exception: its effort block lives directly on
    // the profile (see the test above) because `lib/engines.js` is a
    // sibling lane's owned file for this engine (#3440 Arc ruling).
    for (const id of ['claude', 'codex', 'grok']) {
      assert.equal(bundled(id).effort, undefined, id);
    }
  });
});

describe('Antigravity profile-reconciler adapter (#3440)', () => {
  let tmpHome;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-antigravity-home-'));
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  /** Create `<home>/conversation_summaries.db` with the real schema's columns this reader uses. */
  function writeSummaries(home, rows) {
    const dbPath = path.join(home, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, status TEXT, last_modified_time TEXT)');
      const insert = db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris, status, last_modified_time) VALUES (?, ?, ?, ?)');
      for (const row of rows) {
        insert.run(row.conversation_id, JSON.stringify(row.workspace_uris), row.status || 'CASCADE_RUN_STATUS_IDLE', row.last_modified_time);
      }
    } finally {
      db.close();
    }
  }

  /** Create `<home>/conversations/<id>.db` with a real-shaped `gen_metadata` table, oldest idx first in `blobs`. */
  function writeConversation(home, conversationId, blobs) {
    const dir = path.join(home, 'conversations');
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, `${conversationId}.db`));
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB, size INTEGER)');
      const insert = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
      blobs.forEach((text, i) => {
        const buf = Buffer.from(text, 'latin1');
        insert.run(i, buf, buf.length);
      });
    } finally {
      db.close();
    }
  }

  /** The exact verbatim pattern this reader looks for — matches the real example found live on this machine. */
  function settingsChangeBlob(label, extra = '') {
    return `${extra}<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from  to ${label}. No need to comment on this change if the user doesn't ask about it.\n</USER_SETTINGS_CHANGE>`;
  }

  /**
   * A minimal, explicit Antigravity engine-profile fixture for
   * `deps.engineProfile` (#3440 PRR finding): `_readAntigravityActiveModel`
   * resolves a Model Selection label against the LIVE roster via
   * `engineModels.asyncRoster(engineProfile, deps)`, and without
   * `deps.engineProfile` it falls back to `require('./store').engines.get
   * ('antigravity')` — a real production need (the actual launch call
   * chain in `lib/sessions.js` never supplies `engineProfile` either, and
   * that file is outside this car's scope), but one that makes a TEST
   * depend on whatever `~/.tangleclaw/engines/antigravity.json` happens to
   * hold on the machine running it. A fresh CI checkout has no such file
   * (nothing has ever synced it there), so the implicit fallback silently
   * returned an unusable profile and every assertion here read `null`
   * instead of the real id — passing only on a dev machine that had
   * already synced one. Every test below that needs the roster now
   * injects this fixture explicitly instead of relying on ambient host
   * state.
   */
  const AGY_PROFILE_FIXTURE = Object.freeze({
    id: 'antigravity',
    models: { flag: '--model', offered: ['gemini-4-neon-high', 'gemini-4-neon-low'], roster: { source: 'agy-models-cli' } }
  });

  describe('_extractAntigravityModelSelectionLabel', () => {
    it('extracts the label from a real-shaped <USER_SETTINGS_CHANGE> block', () => {
      const label = reconciler._extractAntigravityModelSelectionLabel(Buffer.from(settingsChangeBlob('Gemini 4 Neon (High)'), 'latin1'));
      assert.equal(label, 'Gemini 4 Neon (High)');
    });

    it('returns null when no <USER_SETTINGS_CHANGE> tag is present at all', () => {
      assert.equal(reconciler._extractAntigravityModelSelectionLabel(Buffer.from('ordinary turn content, no tags here', 'latin1')), null);
    });

    it('returns null for a <USER_SETTINGS_CHANGE> block about a DIFFERENT setting', () => {
      const blob = '<USER_SETTINGS_CHANGE>\nThe user changed setting `Theme` from Light to Dark.\n</USER_SETTINGS_CHANGE>';
      assert.equal(reconciler._extractAntigravityModelSelectionLabel(Buffer.from(blob, 'latin1')), null);
    });

    it('is not fooled by an unrelated model id/label appearing elsewhere in the SAME blob (a tool-schema enumeration)', () => {
      const toolSchema = 'Uses your model. Default to \'inherit\'.*%\nflash_lite\ngemini-3.5-flash-lite\n';
      const blob = `${toolSchema}${settingsChangeBlob('Gemini 4 Neon (High)')}`;
      assert.equal(reconciler._extractAntigravityModelSelectionLabel(Buffer.from(blob, 'latin1')), 'Gemini 4 Neon (High)');
    });

    it('keeps the LAST Model Selection change when several appear in one blob (latest wins)', () => {
      const blob = settingsChangeBlob('Gemini 4 Neon (Low)') + '\n' + settingsChangeBlob('Gemini 4 Neon (High)');
      assert.equal(reconciler._extractAntigravityModelSelectionLabel(Buffer.from(blob, 'latin1')), 'Gemini 4 Neon (High)');
    });

    it('does not truncate a decimal label at the decimal point (PRR-A/PRR-B R-Gate BLOCKING 4)', () => {
      for (const label of ['Claude Opus 5.5 (Low)', 'Claude Opus 5.5 (Medium)', 'Claude Opus 5.5 (High)', 'Claude Sonnet 5.5 (Low)', 'Claude Sonnet 5.5 (Medium)', 'Claude Sonnet 5.5 (High)']) {
        const extracted = reconciler._extractAntigravityModelSelectionLabel(Buffer.from(settingsChangeBlob(label), 'latin1'));
        assert.equal(extracted, label, `must capture "${label}" whole, not truncate at the decimal point`);
      }
    });

    it('a decimal label, once extracted, still resolves to its real model id against the live roster (end to end)', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      writeSummaries(tmpHome, [{ conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: new Date(startedAtMs + 500).toISOString() }]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Claude Sonnet 5.5 (High)')]);
      const result = await reconciler._readAntigravityActiveModel({
        antigravityHome: tmpHome, projectPath: '/project', startedAtMs,
        runAgyModels: async () => agyModelsStdout([
          ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
          ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)']
        ]),
        engineProfile: AGY_PROFILE_FIXTURE
      });
      assert.deepEqual(result, { engine: 'antigravity', model: 'claude-sonnet-5-5-high' });
    });

    it('returns null for non-Buffer input rather than throwing', () => {
      assert.equal(reconciler._extractAntigravityModelSelectionLabel('not a buffer'), null);
      assert.equal(reconciler._extractAntigravityModelSelectionLabel(null), null);
    });
  });

  describe('_antigravityWorkspaceMatches', () => {
    it('matches an exact decoded file:// URI', () => {
      assert.equal(reconciler._antigravityWorkspaceMatches(JSON.stringify(['file:///Users/x/project']), '/Users/x/project'), true);
    });

    it('does not match a different path', () => {
      assert.equal(reconciler._antigravityWorkspaceMatches(JSON.stringify(['file:///Users/x/other']), '/Users/x/project'), false);
    });

    it('matches when the project is one of several listed workspaces', () => {
      assert.equal(reconciler._antigravityWorkspaceMatches(JSON.stringify(['file:///Users/x/other', 'file:///Users/x/project']), '/Users/x/project'), true);
    });

    it('returns false for malformed JSON or a non-array value rather than throwing', () => {
      assert.equal(reconciler._antigravityWorkspaceMatches('not json', '/Users/x/project'), false);
      assert.equal(reconciler._antigravityWorkspaceMatches(JSON.stringify('not-an-array'), '/Users/x/project'), false);
    });
  });

  describe('_readAntigravityActiveModel', () => {
    const roster = async () => agyModelsStdout([
      ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
      ['gemini-4-neon-low', 'Gemini 4 Neon (Low)']
    ]);

    it('returns null without both projectPath and a finite startedAtMs', () => {
      return Promise.all([
        reconciler._readAntigravityActiveModel({ antigravityHome: tmpHome, startedAtMs: Date.now() }).then((r) => assert.equal(r, null)),
        reconciler._readAntigravityActiveModel({ antigravityHome: tmpHome, projectPath: '/p' }).then((r) => assert.equal(r, null))
      ]);
    });

    it('resolves the observed model from a fresh, matching, labeled conversation', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const touchedAt = new Date(startedAtMs + 500).toISOString();
      writeSummaries(tmpHome, [{ conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: touchedAt }]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Gemini 4 Neon (High)')]);
      const result = await reconciler._readAntigravityActiveModel({
        antigravityHome: tmpHome, projectPath: '/project', startedAtMs, runAgyModels: roster, engineProfile: AGY_PROFILE_FIXTURE
      });
      assert.deepEqual(result, { engine: 'antigravity', model: 'gemini-4-neon-high' });
    });

    it('ignores a conversation for a DIFFERENT workspace', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      writeSummaries(tmpHome, [{ conversation_id: 'c1', workspace_uris: ['file:///other-project'], last_modified_time: new Date(startedAtMs + 500).toISOString() }]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Gemini 4 Neon (High)')]);
      const result = await reconciler._readAntigravityActiveModel({ antigravityHome: tmpHome, projectPath: '/project', startedAtMs, runAgyModels: roster, engineProfile: AGY_PROFILE_FIXTURE });
      assert.equal(result, null);
    });

    it('ignores a conversation last modified BEFORE this launch started', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const before = new Date(startedAtMs - 60000).toISOString();
      writeSummaries(tmpHome, [{ conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: before }]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Gemini 4 Neon (High)')]);
      const result = await reconciler._readAntigravityActiveModel({ antigravityHome: tmpHome, projectPath: '/project', startedAtMs, runAgyModels: roster, engineProfile: AGY_PROFILE_FIXTURE });
      assert.equal(result, null);
    });

    it('excludes a conversation id present in excludeSessionIds', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      writeSummaries(tmpHome, [{ conversation_id: 'pre-existing', workspace_uris: ['file:///project'], last_modified_time: new Date(startedAtMs + 500).toISOString() }]);
      writeConversation(tmpHome, 'pre-existing', [settingsChangeBlob('Gemini 4 Neon (High)')]);
      const result = await reconciler._readAntigravityActiveModel({
        antigravityHome: tmpHome, projectPath: '/project', startedAtMs, excludeSessionIds: new Set(['pre-existing']), runAgyModels: roster, engineProfile: AGY_PROFILE_FIXTURE
      });
      assert.equal(result, null);
    });

    it('returns null when the conversation is fresh and matches but has no Model Selection record', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      writeSummaries(tmpHome, [{ conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: new Date(startedAtMs + 500).toISOString() }]);
      writeConversation(tmpHome, 'c1', ['ordinary turn content, no settings change']);
      const result = await reconciler._readAntigravityActiveModel({ antigravityHome: tmpHome, projectPath: '/project', startedAtMs, runAgyModels: roster, engineProfile: AGY_PROFILE_FIXTURE });
      assert.equal(result, null);
    });

    it('returns null when the resolved label is not in the live roster (fails closed, never guesses an id)', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      writeSummaries(tmpHome, [{ conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: new Date(startedAtMs + 500).toISOString() }]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Some Future Model Nobody Has Heard Of')]);
      const result = await reconciler._readAntigravityActiveModel({ antigravityHome: tmpHome, projectPath: '/project', startedAtMs, runAgyModels: roster, engineProfile: AGY_PROFILE_FIXTURE });
      assert.equal(result, null);
    });

    it('returns null (ambiguous) when two distinct fresh matching conversations resolve to DIFFERENT models with no disambiguator', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const touchedAt = new Date(startedAtMs + 500).toISOString();
      writeSummaries(tmpHome, [
        { conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: touchedAt },
        { conversation_id: 'c2', workspace_uris: ['file:///project'], last_modified_time: touchedAt }
      ]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Gemini 4 Neon (High)')]);
      writeConversation(tmpHome, 'c2', [settingsChangeBlob('Gemini 4 Neon (Low)')]);
      const result = await reconciler._readAntigravityActiveModel({ antigravityHome: tmpHome, projectPath: '/project', startedAtMs, runAgyModels: roster, engineProfile: AGY_PROFILE_FIXTURE });
      assert.equal(result, null);
    });

    it('matches only the named engineSessionId when more than one conversation qualifies', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const touchedAt = new Date(startedAtMs + 500).toISOString();
      writeSummaries(tmpHome, [
        { conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: touchedAt },
        { conversation_id: 'c2', workspace_uris: ['file:///project'], last_modified_time: touchedAt }
      ]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Gemini 4 Neon (High)')]);
      writeConversation(tmpHome, 'c2', [settingsChangeBlob('Gemini 4 Neon (Low)')]);
      const result = await reconciler._readAntigravityActiveModel({
        antigravityHome: tmpHome, projectPath: '/project', startedAtMs, engineSessionId: 'c1', runAgyModels: roster, engineProfile: AGY_PROFILE_FIXTURE
      });
      assert.deepEqual(result, { engine: 'antigravity', model: 'gemini-4-neon-high' });
    });

    it('returns null when conversation_summaries.db does not exist at all (fresh install)', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const result = await reconciler._readAntigravityActiveModel({ antigravityHome: tmpHome, projectPath: '/project', startedAtMs, runAgyModels: roster, engineProfile: AGY_PROFILE_FIXTURE });
      assert.equal(result, null);
    });

    it('returns null when the live roster cannot be read', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      writeSummaries(tmpHome, [{ conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: new Date(startedAtMs + 500).toISOString() }]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Gemini 4 Neon (High)')]);
      const result = await reconciler._readAntigravityActiveModel({
        antigravityHome: tmpHome, projectPath: '/project', startedAtMs, runAgyModels: async () => { throw new Error('no agy'); }, engineProfile: AGY_PROFILE_FIXTURE
      });
      assert.equal(result, null);
    });
  });

  describe('snapshotExistingSessionIds / snapshotExistingSessionIdsAsync — antigravity branch (#3440)', () => {
    it('(sync) includes a pre-existing conversation id for this project, excluding other projects', () => {
      writeSummaries(tmpHome, [
        { conversation_id: 'pre-existing', workspace_uris: ['file:///project'], last_modified_time: '2026-01-01 00:00:00+00:00' },
        { conversation_id: 'other-project-conv', workspace_uris: ['file:///other'], last_modified_time: '2026-01-01 00:00:00+00:00' }
      ]);
      const ids = reconciler.snapshotExistingSessionIds('/project', 'antigravity', { antigravityHome: tmpHome });
      assert.equal(ids.has('pre-existing'), true);
      assert.equal(ids.has('other-project-conv'), false);
    });

    it('(async) includes the same pre-existing conversation id', async () => {
      writeSummaries(tmpHome, [{ conversation_id: 'pre-existing', workspace_uris: ['file:///project'], last_modified_time: '2026-01-01 00:00:00+00:00' }]);
      const ids = await reconciler.snapshotExistingSessionIdsAsync('/project', 'antigravity', { antigravityHome: tmpHome });
      assert.equal(ids.has('pre-existing'), true);
    });

    it('a snapshotted id, once passed back as excludeSessionIds, keeps _readAntigravityActiveModel from mistaking it for a new one', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      writeSummaries(tmpHome, [{ conversation_id: 'pre-existing', workspace_uris: ['file:///project'], last_modified_time: new Date(startedAtMs + 500).toISOString() }]);
      writeConversation(tmpHome, 'pre-existing', [settingsChangeBlob('Gemini 4 Neon (High)')]);
      const excludeSessionIds = reconciler.snapshotExistingSessionIds('/project', 'antigravity', { antigravityHome: tmpHome });
      assert.equal(excludeSessionIds.has('pre-existing'), true);
      const result = await reconciler._readAntigravityActiveModel({
        antigravityHome: tmpHome, projectPath: '/project', startedAtMs, excludeSessionIds,
        runAgyModels: async () => agyModelsStdout([['gemini-4-neon-high', 'Gemini 4 Neon (High)']]), engineProfile: AGY_PROFILE_FIXTURE
      });
      assert.equal(result, null, 'the only row is the pre-existing conversation, now excluded');
    });
  });

  describe('ANTIGRAVITY_ADAPTER registration (#3440 regression fix)', () => {
    it('is registered, so getAdapter("antigravity") no longer returns null (the UNSUPPORTED_ENGINE gap)', () => {
      assert.ok(reconciler.getAdapter('antigravity'));
      assert.equal(reconciler.getAdapter('antigravity'), reconciler.ANTIGRAVITY_ADAPTER);
    });

    it('claims no controls, same observation-only shape as codex/grok/aider', () => {
      assert.equal(reconciler.ANTIGRAVITY_ADAPTER.supports(), false);
    });

    it('issueClear/issueModel/issueEffortMode each throw rather than send a guessed keystroke', async () => {
      await assert.rejects(reconciler.ANTIGRAVITY_ADAPTER.issueClear());
      await assert.rejects(reconciler.ANTIGRAVITY_ADAPTER.issueModel());
      await assert.rejects(reconciler.ANTIGRAVITY_ADAPTER.issueEffortMode());
    });

    it('observeActiveProfile routes through _observeViaTrustedSource / _readAntigravityActiveModel, never tmux.capturePane', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      writeSummaries(tmpHome, [{ conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: new Date(startedAtMs + 500).toISOString() }]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Gemini 4 Neon (High)')]);
      const result = await reconciler.ANTIGRAVITY_ADAPTER.observeActiveProfile('session', {
        antigravityHome: tmpHome, projectPath: '/project', startedAtMs,
        runAgyModels: async () => agyModelsStdout([['gemini-4-neon-high', 'Gemini 4 Neon (High)']]), engineProfile: AGY_PROFILE_FIXTURE
      });
      assert.deepEqual(result, { engine: 'antigravity', model: 'gemini-4-neon-high' });
    });
  });

  describe('recheckUnobservedModel — the end-to-end regression proof (#3440)', () => {
    it('matches and sets admission state to "verified" once the Model Selection record appears, mirroring codex/grok/aider — never UNSUPPORTED_ENGINE', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      writeSummaries(tmpHome, [{ conversation_id: 'c1', workspace_uris: ['file:///project'], last_modified_time: new Date(startedAtMs + 500).toISOString() }]);
      writeConversation(tmpHome, 'c1', [settingsChangeBlob('Gemini 4 Neon (High)')]);

      // recheckUnobservedModel is codex-only by contract (see its own doc
      // comment); the equivalent full-adapter path for an engine WITH an
      // adapter is `reconcile`, exercised directly here instead.
      reconciler.setDesiredProfile('session:antigravity-1', { engine: 'antigravity', model: 'gemini-4-neon-high' });
      const result = await reconciler.reconcile('session:antigravity-1', 'tmux-session', {
        projectPath: '/project', startedAtMs,
        antigravityHome: tmpHome,
        runAgyModels: async () => agyModelsStdout([['gemini-4-neon-high', 'Gemini 4 Neon (High)']]), engineProfile: AGY_PROFILE_FIXTURE
      });
      assert.equal(result.ok, true);
      assert.notEqual(result.reason, 'UNSUPPORTED_ENGINE');
      assert.equal(reconciler.getAdmissionState('session:antigravity-1'), 'verified');
    });

    it('stays held, never UNSUPPORTED_ENGINE, when nothing has confirmed the model yet', async () => {
      reconciler.setDesiredProfile('session:antigravity-2', { engine: 'antigravity', model: 'gemini-4-neon-high' });
      const result = await reconciler.reconcile('session:antigravity-2', 'tmux-session', {
        projectPath: '/project', startedAtMs: startedAtMsAgo(1000), antigravityHome: tmpHome
      });
      assert.equal(result.ok, false);
      assert.notEqual(result.reason, 'no control adapter is registered for engine "antigravity"');
    });
  });
});
