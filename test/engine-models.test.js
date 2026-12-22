'use strict';

/*
 * #2188 — which models an engine may be launched with, and whether one can be
 * selected now (`lib/engine-models.js`).
 *
 * The module is the single owner of every model question, so these tests pin
 * the three properties the rest of the feature leans on: nothing malformed
 * gets as far as a roster or a command, a model is selectable only when it is
 * both offered and listed by the installed CLI, and an answer that cannot be
 * confirmed is a refusal with a code, never a pass.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const models = require('../lib/engine-models');
const engines = require('../lib/engines');
const store = require('../lib/store');
const { setLevel } = require('../lib/logger');

setLevel('error');

const ENGINES_DIR = path.join(__dirname, '..', 'data', 'engines');
const NOW = Date.parse('2026-10-07T22:00:00Z');

/**
 * A bundled engine profile, as shipped.
 * @param {string} id - Engine id
 * @returns {object}
 */
function bundled(id) {
  return JSON.parse(fs.readFileSync(path.join(ENGINES_DIR, `${id}.json`), 'utf8'));
}

/**
 * A profile offering the given models through the Codex cache reader.
 * @param {string[]} offered - Allowlist
 * @param {object} [roster] - Extra roster config
 * @returns {object}
 */
function profileOffering(offered, roster = {}) {
  return { id: 'codex', name: 'Codex', models: { flag: '--model', offered, roster: { source: 'codex-models-cache', ...roster } } };
}

/**
 * Reader seams over a cache holding the given models.
 * @param {Array<object>|null} cached - `models` entries, or null for no file
 * @param {object} [over] - Overrides: `fetchedAt`, `raw`
 * @returns {object}
 */
function cache(cached, over = {}) {
  return {
    now: () => NOW,
    env: {},
    homedir: () => '/home/op',
    readFile: (file) => {
      assert.equal(file, '/home/op/.codex/models_cache.json');
      if (cached === null) { const e = new Error('ENOENT: no such file'); e.code = 'ENOENT'; throw e; }
      if (over.raw !== undefined) return over.raw;
      return JSON.stringify({ fetched_at: over.fetchedAt === undefined ? '2026-10-07T21:00:00Z' : over.fetchedAt, models: cached });
    }
  };
}

const LISTED = [
  { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', visibility: 'list' },
  { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list' },
  { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide' }
];

describe('#2188 engine-models', () => {
  describe('isWellFormedModelId', () => {
    it('accepts the ids the trial names', () => {
      for (const id of ['gpt-5.6-sol', 'gpt-6-luna', 'gemini-3.1-pro-high', 'claude-opus-5-5-high', 'a', 'A_1']) {
        assert.equal(models.isWellFormedModelId(id), true, id);
      }
    });

    it('refuses anything a shell or a CLI could read as something else', () => {
      const bad = ['', ' gpt-6-luna', 'gpt 6', 'gpt-6-luna;id', '$(id)', '`id`', "gpt'6", 'gpt"6', 'a|b', 'a&b', 'a>b',
        'a\nb', '-m', '--model', '.hidden', '_x', 'a/b', 'a\\b', 'a=b', 'a:b', 'é', 'x'.repeat(101)];
      for (const id of bad) assert.equal(models.isWellFormedModelId(id), false, JSON.stringify(id));
      for (const id of [null, undefined, 7, {}, ['gpt-6-luna'], true]) assert.equal(models.isWellFormedModelId(id), false);
    });

    it('accepts exactly one hundred characters and no more', () => {
      assert.equal(models.isWellFormedModelId('x'.repeat(100)), true);
      assert.equal(models.isWellFormedModelId('x'.repeat(101)), false);
    });
  });

  describe('validateModelsBlock', () => {
    it('finds nothing wrong with an absent block: that engine offers no selection', () => {
      assert.deepEqual(models.validateModelsBlock(undefined), []);
      assert.deepEqual(models.validateModelsBlock(null), []);
    });

    it('names each problem in a block', () => {
      assert.match(models.validateModelsBlock([]).join(' '), /must be an object/);
      const errors = models.validateModelsBlock({ flag: 'model; rm', offered: ['ok', 'not ok', 'ok'], roster: { source: 'shell', maxAgeHours: 0 } }).join(' | ');
      assert.match(errors, /models\.flag/);
      assert.match(errors, /"not ok", which is not a valid model id/);
      assert.match(errors, /lists a model id twice/);
      assert.match(errors, /must name a roster reader/);
      assert.match(errors, /maxAgeHours/);
      assert.match(models.validateModelsBlock({ flag: '--model', offered: [], roster: { source: 'codex-models-cache' } }).join(' '), /at least one model id/);
    });

    it('does not accept a reader name that only exists on Object.prototype', () => {
      for (const source of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
        assert.match(models.validateModelsBlock({ flag: '--model', offered: ['a'], roster: { source } }).join(' '), /must name a roster reader/, source);
      }
    });
  });

  describe('the Codex roster reader', () => {
    it('lists what the cache lists, with the time the CLI fetched it', () => {
      const read = models.roster(profileOffering(['gpt-6-luna']), cache(LISTED));
      assert.deepEqual(read.models.map((m) => m.id), ['gpt-5.6-sol', 'gpt-6-luna', 'gpt-reserve']);
      assert.equal(read.readAt, '2026-10-07T21:00:00.000Z');
      assert.equal(read.source, 'codex-models-cache');
    });

    it('honours CODEX_HOME', () => {
      let asked = null;
      models.roster(profileOffering(['a']), { now: () => NOW, env: { CODEX_HOME: '/srv/codex' }, homedir: () => '/home/op',
        readFile: (file) => { asked = file; return JSON.stringify({ fetched_at: '2026-10-07T21:00:00Z', models: [] }); } });
      assert.equal(asked, '/srv/codex/models_cache.json');
    });

    it('is unavailable, with a reason, for every way the cache can fail to be a roster', () => {
      const p = profileOffering(['gpt-6-luna'], { maxAgeHours: 168 });
      const cases = [
        [cache(null), /no model list on this machine yet/],
        [cache(LISTED, { raw: '{not json' }), /could not be read/],
        [cache(LISTED, { raw: JSON.stringify({ fetched_at: '2026-10-07T21:00:00Z' }) }), /not in a form TangleClaw recognises/],
        [cache(LISTED, { raw: JSON.stringify({ fetched_at: '2026-10-07T21:00:00Z', models: {} }) }), /not in a form TangleClaw recognises/],
        [cache(LISTED, { fetchedAt: null }), /does not say when it was fetched/],
        [cache(LISTED, { fetchedAt: 'last tuesday' }), /does not say when it was fetched/],
        [cache(LISTED, { fetchedAt: '2026-09-20T00:00:00Z' }), /last fetched 17 day\(s\) ago/]
      ];
      for (const [deps, reason] of cases) {
        const read = models.roster(p, deps);
        assert.equal(read.unavailable, true);
        assert.match(read.reason, reason);
        assert.equal(read.models, undefined, 'an unavailable roster carries no list to be mistaken for one');
      }
    });

    it('accepts a cache exactly at the age limit and refuses one past it', () => {
      const p = profileOffering(['gpt-6-luna'], { maxAgeHours: 1 });
      assert.equal(models.roster(p, cache(LISTED, { fetchedAt: '2026-10-07T21:00:00Z' })).unavailable, undefined);
      assert.equal(models.roster(p, cache(LISTED, { fetchedAt: '2026-10-07T20:59:59Z' })).unavailable, true);
    });

    it('refuses a cache dated in the future, and allows for a few minutes of clock drift', () => {
      const p = profileOffering(['gpt-6-luna'], { maxAgeHours: 168 });
      const future = models.roster(p, cache(LISTED, { fetchedAt: '2026-10-08T22:00:00Z' }));
      assert.equal(future.unavailable, true);
      assert.match(future.reason, /dated in the future/);
      // 22:04 against a clock reading 22:00 is drift; 22:06 is not.
      assert.equal(models.roster(p, cache(LISTED, { fetchedAt: '2026-10-07T22:04:00Z' })).unavailable, undefined);
      assert.equal(models.roster(p, cache(LISTED, { fetchedAt: '2026-10-07T22:06:00Z' })).unavailable, true);
      // A future date is refused whether or not the profile sets an age bound.
      assert.equal(models.roster(profileOffering(['gpt-6-luna']), cache(LISTED, { fetchedAt: '2027-01-01T00:00:00Z' })).unavailable, true);
    });

    it('a stale or future-dated cache refuses the selection itself, with ROSTER_UNAVAILABLE', () => {
      const p = profileOffering(['gpt-6-luna'], { maxAgeHours: 168 });
      for (const fetchedAt of ['2026-09-20T00:00:00Z', '2026-10-08T22:00:00Z', null]) {
        const res = models.checkSelection(p, 'gpt-6-luna', cache(LISTED, { fetchedAt }));
        assert.equal(res.code, 'ROSTER_UNAVAILABLE', String(fetchedAt));
      }
    });

    it('drops cache entries whose slug is not a model id instead of passing them on', () => {
      const read = models.roster(profileOffering(['gpt-6-luna']), cache([...LISTED, { slug: 'bad id; rm' }, { display_name: 'no slug' }, null]));
      assert.deepEqual(read.models.map((m) => m.id), ['gpt-5.6-sol', 'gpt-6-luna', 'gpt-reserve']);
    });
  });

  describe('the static-list roster reader (#3214)', () => {
    /** A profile offering the given models through the static-list reader. */
    function profileWithStaticRoster(offered, staticModels) {
      return { id: 'claude', name: 'Claude Code', models: { flag: '--model', offered, roster: { source: 'static-list', models: staticModels } } };
    }

    it('lists exactly what the roster config names, with their labels', () => {
      const p = profileWithStaticRoster(['claude-sonnet-5', 'claude-opus-5-5'], [
        { id: 'claude-sonnet-5', label: 'Sonnet' },
        { id: 'claude-opus-5-5', label: 'Opus' }
      ]);
      const read = models.roster(p, { now: () => NOW });
      assert.deepEqual(read.models, [{ id: 'claude-sonnet-5', label: 'Sonnet' }, { id: 'claude-opus-5-5', label: 'Opus' }]);
      assert.equal(read.source, 'static-list');
      assert.equal(read.readAt, new Date(NOW).toISOString());
    });

    it('is never "unavailable" — a static list has nothing to go stale', () => {
      const p = profileWithStaticRoster(['claude-sonnet-5'], [{ id: 'claude-sonnet-5', label: 'Sonnet' }]);
      const read = models.roster(p, { now: () => NOW });
      assert.equal(read.unavailable, undefined);
    });

    it('falls back to the id as its own label when none is given', () => {
      const p = profileWithStaticRoster(['claude-sonnet-5'], [{ id: 'claude-sonnet-5' }]);
      assert.deepEqual(models.roster(p, { now: () => NOW }).models, [{ id: 'claude-sonnet-5', label: 'claude-sonnet-5' }]);
    });

    it('drops an entry whose id is not a valid model id, or that is missing/null, instead of passing it on', () => {
      const p = profileWithStaticRoster(['claude-sonnet-5'], [
        { id: 'claude-sonnet-5', label: 'Sonnet' }, { id: 'bad id; rm' }, { label: 'no id' }, null
      ]);
      assert.deepEqual(models.roster(p, { now: () => NOW }).models, [{ id: 'claude-sonnet-5', label: 'Sonnet' }]);
    });

    it('a missing or non-array roster.models reads as an empty roster, not a crash', () => {
      assert.deepEqual(models.roster(profileWithStaticRoster(['claude-sonnet-5'], undefined), { now: () => NOW }).models, []);
      assert.deepEqual(models.roster(profileWithStaticRoster(['claude-sonnet-5'], 'not an array'), { now: () => NOW }).models, []);
    });

    it('checkSelection confirms an offered, listed model and refuses one that is not listed', () => {
      const p = profileWithStaticRoster(['claude-sonnet-5', 'claude-fable-5-1'], [{ id: 'claude-sonnet-5', label: 'Sonnet' }]);
      assert.deepEqual(models.checkSelection(p, 'claude-sonnet-5', { now: () => NOW }), { ok: true });
      assert.equal(models.checkSelection(p, 'claude-fable-5-1', { now: () => NOW }).code, 'MODEL_UNAVAILABLE');
    });
  });

  describe('the display cache (#2220)', () => {
    afterEach(() => models._internals._clearDisplayCache());

    /**
     * A Codex cache reader seam that counts how many times it was actually
     * invoked, with a clock the test can move. @returns {object}
     */
    function countingCache(cached, { display, now } = {}) {
      let reads = 0;
      let clock = now === undefined ? NOW : now;
      return {
        display,
        now: () => clock,
        env: {},
        homedir: () => '/home/op',
        readFile: (file) => {
          reads++;
          assert.equal(file, '/home/op/.codex/models_cache.json');
          return JSON.stringify({ fetched_at: '2026-10-07T21:00:00Z', models: cached });
        },
        _reads: () => reads,
        _advance: (ms) => { clock += ms; }
      };
    }

    it('is never consulted without deps.display: true — a save/launch read always re-invokes the reader', () => {
      const p = profileOffering(['gpt-6-luna']);
      const deps = countingCache(LISTED);
      models.roster(p, deps);
      models.roster(p, deps);
      assert.equal(deps._reads(), 2, 'no display: true means no caching, ever');
    });

    it('a display read inside the TTL reuses the prior read instead of invoking the reader again', () => {
      const p = profileOffering(['gpt-6-luna']);
      const deps = countingCache(LISTED, { display: true });
      const first = models.roster(p, deps);
      deps._advance(models._internals.DISPLAY_CACHE_TTL_MS - 1);
      const second = models.roster(p, deps);
      assert.equal(deps._reads(), 1, 'the second read within the TTL must not touch the file again');
      assert.deepEqual(second, first);
    });

    it('a display read at or past the TTL invokes the reader again', () => {
      const p = profileOffering(['gpt-6-luna']);
      const deps = countingCache(LISTED, { display: true });
      models.roster(p, deps);
      deps._advance(models._internals.DISPLAY_CACHE_TTL_MS);
      models.roster(p, deps);
      assert.equal(deps._reads(), 2, 'a read at/after the TTL boundary must refresh');
    });

    it('offeredWithAvailability and checkSelection thread deps through and share one cached read', () => {
      const p = profileOffering(['gpt-6-luna']);
      const deps = countingCache(LISTED, { display: true });
      models.offeredWithAvailability(p, deps);
      models.checkSelection(p, 'gpt-6-luna', deps);
      assert.equal(deps._reads(), 1, 'both callers must share the one cached roster read');
    });

    it('keys the cache on the reader + file, not the engine: two profiles sharing a file share one read', () => {
      const deps = countingCache(LISTED, { display: true });
      models.roster(profileOffering(['gpt-6-luna']), deps);
      models.roster({ id: 'codex2', name: 'Codex 2', models: { flag: '--model', offered: ['gpt-6-luna'], roster: { source: 'codex-models-cache' } } }, deps);
      assert.equal(deps._reads(), 1, 'same reader + same file: one read serves both profiles');
    });

    it('two profiles sharing a file but set to different maxAgeHours never share a cached result', () => {
      // A cache fetched 2 hours ago: fresh for a 24h bound, stale for a 1h one.
      // Reading profile A first must not leave profile B's read answering
      // from A's cached (and wrong, for B's own bound) availability.
      const deps = countingCache(LISTED, { display: true, now: Date.parse('2026-10-07T23:00:00Z') });
      deps.readFile = () => JSON.stringify({ fetched_at: '2026-10-07T21:00:00Z', models: LISTED });
      const generous = profileOffering(['gpt-6-luna'], { maxAgeHours: 24 });
      const strict = profileOffering(['gpt-6-luna'], { maxAgeHours: 1 });

      const first = models.roster(generous, deps);
      const second = models.roster(strict, deps);

      assert.equal(first.unavailable, undefined, 'the generous bound is fresh at 2h old');
      assert.equal(second.unavailable, true, 'the strict bound must see its OWN 2h-old cache as stale');
      assert.match(second.reason, /last fetched/);
    });

    it('a fresh (non-display) call bypasses the cache even moments after a display read filled it', () => {
      const p = profileOffering(['gpt-6-luna']);
      const deps = countingCache(LISTED, { display: true });
      models.roster(p, deps);
      models.roster(p, { ...deps, display: false });
      assert.equal(deps._reads(), 2, 'a save/launch read must never reuse a display-cached value');
    });

    it('_clearDisplayCache empties the cache so the next display read refreshes', () => {
      const p = profileOffering(['gpt-6-luna']);
      const deps = countingCache(LISTED, { display: true });
      models.roster(p, deps);
      models._internals._clearDisplayCache();
      models.roster(p, deps);
      assert.equal(deps._reads(), 2);
    });
  });

  describe('offeredWithAvailability', () => {
    it('offers only the allowlist, never a model that is merely in the roster', () => {
      const offered = models.offeredWithAvailability(profileOffering(['gpt-5.6-sol', 'gpt-6-luna']), cache(LISTED)).models;
      assert.deepEqual(offered.map((m) => m.id), ['gpt-5.6-sol', 'gpt-6-luna']);
      assert.ok(offered.every((m) => m.available && m.reason === null));
      assert.deepEqual(offered.map((m) => m.label), ['GPT-5.6-Sol', 'GPT-6-Luna']);
    });

    it('keeps an offered model the CLI does not list, as unavailable with the reason', () => {
      const offered = models.offeredWithAvailability(profileOffering(['gpt-6-luna', 'gpt-7-nova']), cache(LISTED)).models;
      assert.deepEqual(offered[1], { id: 'gpt-7-nova', label: 'gpt-7-nova', available: false,
        reason: 'The installed Codex CLI does not list this model for this account.' });
      assert.equal(offered[0].available, true);
    });

    it('marks every offered model unavailable when the roster cannot be read', () => {
      const offered = models.offeredWithAvailability(profileOffering(['gpt-5.6-sol', 'gpt-6-luna']), cache(null)).models;
      assert.equal(offered.length, 2);
      for (const m of offered) {
        assert.equal(m.available, false);
        assert.match(m.reason, /^Cannot be confirmed: the Codex CLI has no model list/);
      }
    });

    it('tells an engine that offers nothing from one whose settings are broken', () => {
      // Both have no models to list. Only one of them is a fault, and a caller
      // that could not tell would hide the selector on a profile typo.
      assert.deepEqual(models.offeredWithAvailability({ id: 'x', name: 'X' }, cache(LISTED)), { state: 'none', errors: [], models: [] });
      assert.deepEqual(models.offeredWithAvailability(null, cache(LISTED)), { state: 'none', errors: [], models: [] });
      const broken = models.offeredWithAvailability({ id: 'x', models: { flag: '--model', offered: ['a'], roster: { source: 'nope' } } }, cache(LISTED));
      assert.equal(broken.state, 'invalid');
      assert.deepEqual(broken.models, []);
      assert.match(broken.errors.join(' '), /must name a roster reader/);
      assert.equal(models.offeredWithAvailability(profileOffering(['gpt-6-luna']), cache(LISTED)).state, 'ok');
    });
  });

  describe('selectionState', () => {
    it('has three answers, and never folds a broken block into "none"', () => {
      assert.deepEqual(models.selectionState({ id: 'aider', name: 'Aider' }), { state: 'none' });
      assert.deepEqual(models.selectionState(null), { state: 'none' });
      assert.deepEqual(models.selectionState({ id: 'x', models: null }), { state: 'none' });
      assert.deepEqual(models.selectionState(profileOffering(['gpt-6-luna'])), { state: 'ok' });
      for (const block of [[], 'codex', { flag: '--model' }, { flag: '--model', offered: ['a'], roster: { source: 'constructor' } }]) {
        const standing = models.selectionState({ id: 'x', name: 'X', models: block });
        assert.equal(standing.state, 'invalid', JSON.stringify(block));
        assert.ok(standing.errors.length > 0);
      }
    });
  });

  describe('checkSelection', () => {
    const p = profileOffering(['gpt-5.6-sol', 'gpt-6-luna', 'gpt-7-nova']);

    it('passes a model that is offered and listed', () => {
      assert.deepEqual(models.checkSelection(p, 'gpt-6-luna', cache(LISTED)), { ok: true });
    });

    it('refuses with one code per reason', () => {
      const code = (profile, id, deps) => models.checkSelection(profile, id, deps).code;
      assert.equal(code(p, 'gpt 6', cache(LISTED)), 'MODEL_MALFORMED');
      assert.equal(code({ id: 'aider', name: 'Aider' }, 'gpt-6-luna', cache(LISTED)), 'ENGINE_HAS_NO_MODELS');
      assert.equal(code({ id: 'x', name: 'X', models: [] }, 'gpt-6-luna', cache(LISTED)), 'MODELS_BLOCK_INVALID');
      assert.equal(code(p, 'gemini-3.1-pro-high', cache(LISTED)), 'MODEL_NOT_OFFERED', 'another engine\'s model');
      assert.equal(code(p, 'gpt-reserve', cache(LISTED)), 'MODEL_NOT_OFFERED', 'in the roster, not on the allowlist');
      assert.equal(code(p, 'gpt-6-luna', cache(null)), 'ROSTER_UNAVAILABLE');
      assert.equal(code(p, 'gpt-7-nova', cache(LISTED)), 'MODEL_UNAVAILABLE');
    });

    it('gives every refusal a sentence that names the model or the rule', () => {
      for (const [id, deps] of [['gpt 6', cache(LISTED)], ['gemini-3.1-pro-high', cache(LISTED)], ['gpt-6-luna', cache(null)], ['gpt-7-nova', cache(LISTED)]]) {
        const res = models.checkSelection(p, id, deps);
        assert.equal(res.ok, false);
        assert.ok(typeof res.reason === 'string' && res.reason.length > 20, `${res.code} needs a reason`);
      }
      assert.match(models.checkSelection(p, 'gemini-3.1-pro-high', cache(LISTED)).reason, /offered: gpt-5\.6-sol, gpt-6-luna, gpt-7-nova/);
    });

    it('refuses by name when the profile declares a models block that is invalid, and never as "no selection"', () => {
      const broken = { id: 'codex', name: 'Codex', models: { flag: '--model', offered: ['gpt-6-luna'], roster: { source: 'no-such-reader' } } };
      const res = models.checkSelection(broken, 'gpt-6-luna', cache(LISTED));
      assert.equal(res.code, 'MODELS_BLOCK_INVALID');
      assert.match(res.reason, /Codex's model settings are invalid/);
      assert.match(res.reason, /must name a roster reader/, 'the reason carries what is wrong with the block');
      // The absent case keeps its own code: that is a statement, not a fault.
      assert.equal(models.checkSelection({ id: 'aider', name: 'Aider' }, 'gpt-6-luna', cache(LISTED)).code, 'ENGINE_HAS_NO_MODELS');
      // And nothing downstream can launch with it.
      assert.equal(models.selectionState(broken).state, 'invalid');
      assert.equal(models.offeredWithAvailability(broken, cache(LISTED)).state, 'invalid');
      assert.equal(models.roster(broken, cache(LISTED)).unavailable, true);
      assert.throws(() => models.modelArgv(broken, 'gpt-6-luna'), /no model flag/);
    });

    it('never reads the roster for an id it has already refused', () => {
      const untouched = { readFile: () => assert.fail('the roster must not be read for this refusal'), now: () => NOW, env: {}, homedir: () => '/h' };
      assert.equal(models.checkSelection(p, '$(id)', untouched).code, 'MODEL_MALFORMED');
      assert.equal(models.checkSelection(p, 'gemini-3.1-pro-high', untouched).code, 'MODEL_NOT_OFFERED');
    });
  });

  describe('modelArgv', () => {
    it('is the flag and the bare id, as two elements', () => {
      assert.deepEqual(models.modelArgv(profileOffering(['gpt-6-luna']), 'gpt-6-luna'), ['--model', 'gpt-6-luna']);
    });

    // PRR-A finding on PR #2757 (#2188): the id used to come back quoted, and
    // every one of those quoted elements is outside `PLAIN_ARGUMENT`
    // (`lib/recorded-launch-command.js`), the exact charset the real launch's
    // isolation judge requires — so a quoted argument made every launch with
    // a selected model refused as unparseable. `MODEL_ID` is already a
    // strict subset of that charset, so the bare (unquoted) id this function
    // now returns must stay inside it for any model id the shape check admits.
    it('the bare id is always inside PLAIN_ARGUMENT — the real launch path never refuses a confirmed model as unparseable', () => {
      const PLAIN_ARGUMENT = require('../lib/recorded-launch-command').PLAIN_ARGUMENT;
      for (const id of ['gpt-6-luna', 'claude-opus-5-5', 'a', '0-model_id.v2']) {
        assert.ok(models.isWellFormedModelId(id), `${id} is expected to pass MODEL_ID for this test to mean anything`);
        const [, argv] = models.modelArgv(profileOffering([id]), id);
        assert.equal(argv, id, 'unquoted');
        assert.match(argv, PLAIN_ARGUMENT, `${id} must be inside PLAIN_ARGUMENT or the real launch refuses it`);
      }
    });

    it('throws instead of returning a command without the model', () => {
      assert.throws(() => models.modelArgv(profileOffering(['a']), "a'; rm -rf ~; '"), /not a valid model id/);
      assert.throws(() => models.modelArgv({ id: 'aider' }, 'gpt-6-luna'), /no model flag/);
    });
  });

  describe('the bundled profiles', () => {
    const ids = fs.readdirSync(ENGINES_DIR).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));

    it('the models check adds no validation error to any of them', () => {
      // Compared with the same profile minus its block, not with an empty list:
      // the OpenClaw profile is a connection-backed template that fails
      // `validateProfile` on `main` for reasons that have nothing to do with
      // models, and this test must not start vouching for that.
      for (const id of ids) {
        const profile = bundled(id);
        const without = { ...profile };
        delete without.models;
        assert.deepEqual(engines.validateProfile(profile).errors, engines.validateProfile(without).errors, id);
      }
      assert.deepEqual(engines.validateProfile(bundled('codex')).errors, []);
    });

    it('Codex offers the two trial models and nothing else', () => {
      const codex = bundled('codex');
      assert.deepEqual(models.selectionState(codex), { state: 'ok' });
      assert.deepEqual(codex.models.offered, ['gpt-5.6-sol', 'gpt-6-luna']);
      assert.equal(codex.models.flag, '--model');
      assert.equal(codex.defaults.standard, 'gpt-5.6-sol', '#3672 standard lanes use the quota-conscious default');
      assert.ok(codex.models.offered.includes('gpt-6-luna'), 'gpt-6-luna remains available for explicit opt-in');
    });

    it('Antigravity offers its live agy-models-cli roster, confirmable only via the async entry points (#3440)', () => {
      // #3440: a real `models` block here is safe NOW because
      // `lib/profile-reconciler.js` registers a real, observation-only
      // adapter for this engine (`ANTIGRAVITY_ADAPTER`) — closing the
      // exact UNSUPPORTED_ENGINE/held-forever gap this test used to name
      // ("Giving this engine a real `models` block... would have been a
      // live admission-lock regression"). See
      // `test/engine-models-antigravity-and-migrations.test.js` for the
      // adapter's own dedicated regression-fix coverage.
      const antigravity = bundled('antigravity');
      assert.deepEqual(models.selectionState(antigravity), { state: 'ok' });
      assert.ok(antigravity.models.offered.includes('gemini-4-neon-high'));
      assert.equal(antigravity.models.flag, '--model');
      assert.equal(antigravity.models.roster.source, 'agy-models-cli');
      // The roster source is async-only (a subprocess) — the SYNC
      // `checkSelection` cannot read it (see `roster()`'s own refusal) and
      // reports ROSTER_UNAVAILABLE rather than crash; `checkSelectionAsync`
      // is this engine's real confirmation path.
      assert.equal(models.checkSelection(antigravity, 'gemini-4-neon-high').code, 'ROSTER_UNAVAILABLE');
      assert.ok(require('../lib/profile-reconciler').getAdapter('antigravity'), 'a models block with no adapter is the exact regression this test once guarded against');
    });

    // #3214: Claude now offers a static-list roster (its `--model` flag
    // takes a fixed set of aliases/ids, not an account-queried one — see
    // the dedicated describe block below), so it joins Codex as the second
    // engine with an `ok` models block. #3367/#3368/#3369 add grok and
    // aider, and #3440 adds antigravity, each with their own dedicated
    // assertions (and a registered `lib/profile-reconciler.js` adapter —
    // see the Antigravity test above for why that pairing matters).
    it('every other engine offers none either', () => {
      for (const id of ids.filter((i) => !['codex', 'claude', 'aider', 'grok', 'antigravity'].includes(i))) {
        assert.deepEqual(models.selectionState(bundled(id)), { state: 'none' }, id);
      }
    });

    it('Grok offers its one current model via a static-list roster, never account-queried (#3367)', () => {
      const grok = bundled('grok');
      assert.deepEqual(models.selectionState(grok), { state: 'ok' });
      assert.deepEqual(grok.models.offered, ['grok-4.7']);
      assert.equal(grok.models.flag, '--model');
      assert.equal(grok.models.roster.source, 'static-list');
      const avail = models.offeredWithAvailability(grok);
      assert.deepEqual(avail.models.map((m) => m.id), ['grok-4.7']);
      assert.ok(avail.models.every((m) => m.available === true), 'a static list never reports a model unavailable');
      const profileReconciler = require('../lib/profile-reconciler');
      assert.ok(profileReconciler.getAdapter('grok'), 'grok needs a registered adapter or every selected launch would hold forever (#3214 R-Gate R2)');
    });

    it('Aider offers its starter open-weight model list via a static-list roster (#3368)', () => {
      const aider = bundled('aider');
      assert.deepEqual(models.selectionState(aider), { state: 'ok' });
      assert.equal(aider.models.flag, '--model');
      assert.equal(aider.models.roster.source, 'static-list');
      const avail = models.offeredWithAvailability(aider);
      assert.deepEqual(avail.models.map((m) => m.id), aider.models.offered);
      assert.ok(avail.models.every((m) => m.available === true), 'a static list never reports a model unavailable');
      const profileReconciler = require('../lib/profile-reconciler');
      assert.ok(profileReconciler.getAdapter('aider'), 'aider needs a registered adapter or every selected launch would hold forever (#3214 R-Gate R2)');
    });

    it('Claude offers its current and retained model tiers via a static-list roster, never account-queried', () => {
      const claude = bundled('claude');
      assert.deepEqual(models.selectionState(claude), { state: 'ok' });
      assert.deepEqual(claude.models.offered, ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-sonnet-5', 'claude-opus-5-5', 'claude-fable-5-1']);
      assert.equal(claude.models.flag, '--model');
      assert.equal(claude.models.roster.source, 'static-list');
      const avail = models.offeredWithAvailability(claude);
      assert.deepEqual(avail.models.map((m) => m.id), ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-sonnet-5', 'claude-opus-5-5', 'claude-fable-5-1']);
      assert.deepEqual(models.checkSelection(claude, 'claude-sonnet-5-6'), { ok: true });
      assert.deepEqual(models.checkSelection(claude, 'claude-opus-5-6'), { ok: true });
      assert.ok(avail.models.every((m) => m.available === true), 'a static list never reports a model unavailable');
    });

    it('a profile with a bad models block fails validation', () => {
      const broken = bundled('codex');
      broken.models.offered.push('gpt 6; rm');
      assert.match(engines.validateProfile(broken).errors.join(' '), /not a valid model id/);
    });

    it('declaring models changes no launch command: nothing reads the block at launch yet', () => {
      const sessions = require('../lib/sessions');
      const codex = bundled('codex');
      const without = { ...codex };
      delete without.models;
      for (const mode of [undefined, 'default', 'fullAuto', 'bypassPermissions']) {
        assert.equal(sessions._buildLaunchCommand(codex, null, mode), sessions._buildLaunchCommand(without, null, mode), String(mode));
      }
    });
  });
});

/*
 * #2188 — the project-settings wiring of the predicate above: `lib/projects.js`
 * validates, persists and enriches a project's model selection by calling
 * `checkSelection`, so these pin THAT wiring (refuse-on-reject, the
 * engine-change reset, "current vs next" enrichment, the strict-launch-mode
 * guard) rather than the predicate itself, which the describe block above
 * already owns. `checkSelection` is stubbed throughout — `lib/projects.js`
 * must act correctly on whatever verdict the predicate hands back, which is
 * exactly what stubbing both verdicts, deterministically, lets this prove
 * without depending on a real installed CLI's model roster.
 */
describe('#2188 project settings — model selection (lib/projects.js wiring)', () => {
  const os = require('node:os');
  const projects = require('../lib/projects');
  let tmpDir;
  let projectsDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-selection-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  let realCheckSelection;
  let realCheckSelectionAsync;
  beforeEach(() => {
    realCheckSelection = models.checkSelection;
    realCheckSelectionAsync = models.checkSelectionAsync;
  });
  afterEach(() => {
    models.checkSelection = realCheckSelection;
    models.checkSelectionAsync = realCheckSelectionAsync;
  });

  /**
   * Stub both `checkSelection` and `checkSelectionAsync` to accept or refuse
   * every call, deterministically. Both, not just the sync one, because
   * `lib/projects.js#enrichProject` calls `checkSelectionAsync` (#3440
   * PRR-A/PRR-B R-Gate BLOCKING 1 — an async-only roster like Antigravity's
   * can never answer through the sync entry point), while
   * `validateProjectUpdates`'s model validator still calls the sync one
   * (its own caller chain includes a still-synchronous path — see that
   * validator's own comment in lib/projects.js) — stubbing only one left
   * the other running the REAL reader against this test's real engine
   * profiles, which is what originally caught this when only the sync one
   * was stubbed here.
   */
  function stubCheckSelection(ok, reason = 'stubbed refusal') {
    const result = ok ? { ok: true } : { ok: false, code: 'STUBBED', reason };
    models.checkSelection = () => result;
    models.checkSelectionAsync = async () => result;
  }

  it('createProject persists a model that checkSelection accepts', () => {
    stubCheckSelection(true);
    const { project, errors } = projects.createProject({ name: 'model-create-ok', engine: 'codex', model: 'gpt-5.6-sol' });
    assert.deepEqual(errors, []);
    const cfg = store.projectConfig.load(project.path);
    assert.equal(cfg.model, 'gpt-5.6-sol');
  });

  it('createProject refuses outright when checkSelection refuses — nothing is created', () => {
    stubCheckSelection(false, 'not offered for this engine');
    const { project, errors } = projects.createProject({ name: 'model-create-bad', engine: 'codex', model: 'not-a-real-model' });
    assert.equal(project, null);
    assert.ok(errors[0].includes('not offered for this engine'));
    assert.equal(store.projects.getByName('model-create-bad'), null);
    assert.equal(fs.existsSync(path.join(projectsDir, 'model-create-bad')), false);
  });

  it('updateProject persists a valid model and enrichment reports it available', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-update-ok', engine: 'codex' });
    const result = await projects.updateProject('model-update-ok', { model: 'gpt-6-luna' });
    assert.deepEqual(result.errors, []);
    const enriched = await projects.getProject('model-update-ok');
    assert.equal(enriched.model, 'gpt-6-luna');
    assert.deepEqual(enriched.modelSelection, { id: 'gpt-6-luna', available: true, reason: null });
  });

  it('updateProject refuses an invalid model — project.json is left untouched', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-update-bad', engine: 'codex', model: 'gpt-5.6-sol' });
    stubCheckSelection(false, 'the installed codex CLI does not list this model for this account');
    const result = await projects.updateProject('model-update-bad', { model: 'gpt-6-luna' });
    assert.equal(result.project, null);
    assert.ok(result.errors[0].includes('does not list this model'));
    const cfg = store.projectConfig.load(store.projects.getByName('model-update-bad').path);
    assert.equal(cfg.model, 'gpt-5.6-sol', 'the refused update must not have changed the stored model');
  });

  it('enrichment reports a stored model as unavailable, with a reason, once it stops checking out', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-goes-stale', engine: 'codex', model: 'gpt-5.6-sol' });
    stubCheckSelection(false, 'the installed codex CLI does not list this model for this account');
    const enriched = await projects.getProject('model-goes-stale');
    assert.equal(enriched.model, 'gpt-5.6-sol', 'the stored selection is reported as-is, never silently dropped');
    assert.deepEqual(enriched.modelSelection, {
      id: 'gpt-5.6-sol', available: false, reason: 'the installed codex CLI does not list this model for this account'
    });
  });

  it('an engine change resets the model and warns, when the update does not name a new one', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-engine-reset', engine: 'codex', model: 'gpt-5.6-sol' });
    const result = await projects.updateProject('model-engine-reset', { engine: 'claude' });
    assert.deepEqual(result.errors, []);
    assert.equal(result.project.model, null);
    assert.ok(result.warnings.some((w) => w.includes('Selected model "gpt-5.6-sol" does not carry to the new engine')));
  });

  it('an engine change keeps a model the same request explicitly names for the new engine', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-engine-named', engine: 'codex', model: 'gpt-5.6-sol' });
    const result = await projects.updateProject('model-engine-named', { engine: 'claude', model: 'claude-opus-5-5' });
    assert.deepEqual(result.errors, []);
    assert.equal(result.project.model, 'claude-opus-5-5');
    assert.ok(!result.warnings.some((w) => w.includes('does not carry to the new engine')));
  });

  it('reports the next-launch-only warning when a running session\'s model is changed', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-next-launch', engine: 'codex', model: 'gpt-5.6-sol' });
    const realGetActive = store.sessions.getActive;
    store.sessions.getActive = () => ({ id: 1 });
    let result;
    try {
      result = await projects.updateProject('model-next-launch', { model: 'gpt-6-luna' });
    } finally {
      store.sessions.getActive = realGetActive;
    }
    assert.ok(result.warnings.some((w) => w.includes('Model is saved') && w.includes('next launch')));
  });

  // #3329/#3331 (PR for #3322/#3329/#3331): condition 3 used to refuse ANY
  // selected model whenever the launch mode carried a warning at all, with
  // no override and no regard for whether the picker was even visible —
  // which meant no fleet seat on `bypassPermissions` (the standard posture
  // for an autonomous Builder lane) could ever select a model. The two
  // tests below used to assert exactly that unconditional refusal; they are
  // rewritten here to the corrected contract — the warning is only actually
  // hidden from the launch flow when the picker is ALSO hidden, so that is
  // the only case this condition still refuses, and it now accepts the same
  // `confirmBypassHidden` override the sibling hidden-picker guard already
  // does. Out of this car's declared file scope (`lib/fleet-provisioner.js`
  // / `lib/projects.js` / `public/ui.js` / `test/fleet-provisioner.test.js`
  // / `test/create-launch-posture.test.js`) but required: these two tests
  // asserted the exact ruling (A122) this fix overturns, and leaving them
  // asserting the old behavior would ship a known-failing regression.
  it('condition 3: allows a selected model with a warning-carrying mode once the picker is visible', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-visible-mode', engine: 'codex', model: 'gpt-5.6-sol' });
    // codex's bypassPermissions is a real, warning-carrying mode (data/engines/codex.json).
    // showLaunchModePicker is left at its shipped default (true/visible), so
    // nothing hides the warning — no confirmBypassHidden needed either.
    const result = await projects.updateProject('model-visible-mode', { defaultLaunchMode: 'bypassPermissions' });
    assert.deepEqual(result.errors, []);
    assert.equal(result.project.defaultLaunchMode, 'bypassPermissions');
  });

  it('condition 3: refuses selecting a model once the picker is hidden over a warning-carrying mode, with no confirm', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-hidden-mode', engine: 'codex' });
    const modeResult = await projects.updateProject('model-hidden-mode', {
      defaultLaunchMode: 'bypassPermissions', showLaunchModePicker: false, confirmBypassHidden: true
    });
    assert.deepEqual(modeResult.errors, [], 'the sibling hidden-picker guard is satisfied by the same confirm');
    const result = await projects.updateProject('model-hidden-mode', { model: 'gpt-5.6-sol' });
    assert.equal(result.project, null);
    assert.ok(result.errors[0].includes('a selected model'));
    assert.ok(result.errors[0].includes('confirmBypassHidden'));
  });

  it('condition 3: a selected model satisfies the hidden-picker case too, with confirmBypassHidden', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-hidden-mode-confirmed', engine: 'codex' });
    await projects.updateProject('model-hidden-mode-confirmed', {
      defaultLaunchMode: 'bypassPermissions', showLaunchModePicker: false, confirmBypassHidden: true
    });
    const result = await projects.updateProject('model-hidden-mode-confirmed', {
      model: 'gpt-5.6-sol', confirmBypassHidden: true
    });
    assert.deepEqual(result.errors, []);
    assert.equal(result.project.model, 'gpt-5.6-sol');
  });

  it('allows a model with a non-warning launch mode (default)', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-default-mode', engine: 'codex' });
    const result = await projects.updateProject('model-default-mode', { model: 'gpt-5.6-sol', defaultLaunchMode: 'default' });
    assert.deepEqual(result.errors, []);
    assert.equal(result.project.model, 'gpt-5.6-sol');
  });

  it('null clears a stored model unconditionally', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-clear', engine: 'codex', model: 'gpt-5.6-sol' });
    const result = await projects.updateProject('model-clear', { model: null });
    assert.deepEqual(result.errors, []);
    assert.equal(result.project.model, null);
  });
});
