'use strict';

/*
 * #2188 — which models an engine may be launched with, and whether one can be
 * selected now (`lib/engine-models.js`).
 *
 * The module is the single owner of every model question, so these tests pin
 * the three properties the rest of the feature leans on: nothing malformed
 * gets as far as a roster or a command, a model is selectable only when the
 * installed CLI lists it and neither hides it nor is it retired or denied
 * (#4265), and an answer that cannot be confirmed is a refusal with a code,
 * never a pass.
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
require('./_tmux-guard').installTmuxGuard(); // one test asks for a launch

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

    it('honours GROK_HOME', () => {
      const asked = [];
      const grok = { id: 'grok', models: { flag: '--model', offered: ['a'], roster: { source: 'grok-models-cache' } } };
      for (const env of [{ GROK_HOME: '/srv/grok' }, {}]) {
        models.roster(grok, { now: () => NOW, env, homedir: () => '/home/op', readFile: (file) => { asked.push(file); return '{}'; } });
      }
      assert.deepEqual(asked, ['/srv/grok/models_cache.json', '/home/op/.grok/models_cache.json']);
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

    it('a stale or future-dated cache refuses a new choice, with ROSTER_UNAVAILABLE', () => {
      const p = profileOffering(['gpt-6-luna'], { maxAgeHours: 168 });
      for (const fetchedAt of ['2026-09-20T00:00:00Z', '2026-10-08T22:00:00Z', null]) {
        const res = models.checkSelection(p, 'gpt-6-luna', { ...cache(LISTED, { fetchedAt }), newChoice: true });
        assert.equal(res.code, 'ROSTER_UNAVAILABLE', String(fetchedAt));
      }
      assert.equal(models.checkSelection(p, 'gpt-6-luna', cache(LISTED, { fetchedAt: null })).code, 'ROSTER_UNAVAILABLE', 'a list without a time is no list, for a stored model too');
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
    it('offers what the CLI lists, in its order, bundled or not, and never what it hides', () => {
      const offered = models.offeredWithAvailability(profileOffering(['gpt-6-luna']), cache(LISTED)).models;
      assert.deepEqual(offered.map((m) => m.id), ['gpt-5.6-sol', 'gpt-6-luna']);
      assert.ok(offered.every((m) => m.available && m.reason === null));
      assert.deepEqual(offered.map((m) => m.label), ['GPT-5.6-Sol', 'GPT-6-Luna']);
    });

    it('keeps an offered model the CLI does not list, as unavailable with the reason', () => {
      const offered = models.offeredWithAvailability(profileOffering(['gpt-6-luna', 'gpt-7-nova']), cache(LISTED)).models;
      assert.deepEqual(offered.map((m) => m.id), ['gpt-5.6-sol', 'gpt-6-luna', 'gpt-7-nova']);
      assert.deepEqual(offered[2], { id: 'gpt-7-nova', label: 'gpt-7-nova', available: false,
        reason: 'The installed Codex CLI does not list this model for this account.' });
      assert.equal(offered[1].available, true);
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
      assert.equal(code(p, 'gpt-reserve', { ...cache(LISTED), newChoice: true }), 'MODEL_NOT_OFFERED', 'the CLI hides it');
      assert.equal(code(p, 'gpt-6-luna', cache(null)), 'ROSTER_UNAVAILABLE');
      assert.equal(code(p, 'gpt-7-nova', cache(LISTED)), 'MODEL_UNAVAILABLE');
    });

    it('gives every refusal a sentence that names the model or the rule', () => {
      for (const [id, deps] of [['gpt 6', cache(LISTED)], ['gemini-3.1-pro-high', cache(LISTED)], ['gpt-6-luna', cache(null)], ['gpt-7-nova', cache(LISTED)]]) {
        const res = models.checkSelection(p, id, deps);
        assert.equal(res.ok, false);
        assert.ok(typeof res.reason === 'string' && res.reason.length > 20, `${res.code} needs a reason`);
      }
      assert.match(models.checkSelection(p, 'gemini-3.1-pro-high', cache(LISTED)).reason, /\(offered: gpt-5\.6-sol, gpt-6-luna\)$/, 'what can be chosen now');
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
      const ruledOut = { ...p, models: { ...p.models, deny: { 'gpt-6-luna': 'it is broken' } }, migrations: { 'gpt-5.6-sol': { replaceWith: 'gpt-7-nova' } } };
      assert.equal(models.checkSelection(ruledOut, 'gpt-5.6-sol', untouched).code, 'MODEL_NOT_OFFERED');
      assert.equal(models.checkSelection(ruledOut, 'gpt-6-luna', untouched).code, 'MODEL_NOT_OFFERED');
    });
  });

  describe('the CLI\'s own list decides (#4265)', () => {
    const cli = [
      { slug: 'gpt-7-new', display_name: 'GPT-7 New', visibility: 'list' },
      { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna' }, // an older CLI does not say whether it shows a model
      { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', visibility: 'hide', upgrade: { model: 'gpt-7-new' } },
      { slug: 'gpt-old', display_name: 'GPT-Old', visibility: 'list' },
      { slug: 'gpt-costly', display_name: 'GPT-Costly', visibility: 'list' }
    ];
    const profile = { ...profileOffering(['gpt-5.6-sol', 'gpt-6-luna']), migrations: { 'gpt-old': { replaceWith: 'gpt-7-new' } } };
    profile.models.deny = { 'gpt-costly': 'It does not work here.' };
    const check = (id, over = {}) => models.checkSelection(profile, id, { ...cache(cli), ...over });

    it('offers a model that no release of TangleClaw knows, and leaves out what is hidden, retired or denied', () => {
      const { models: shown, leftOut, source } = models.offeredWithAvailability(profile, cache(cli));
      assert.deepEqual(leftOut, [
        { id: 'gpt-old', label: 'GPT-Old', available: false, reason: 'This model has been retired. Use "gpt-7-new" instead.' },
        { id: 'gpt-costly', label: 'GPT-Costly', available: false, reason: 'It does not work here.' }
      ]);
      assert.deepEqual(shown, [
        { id: 'gpt-7-new', label: 'GPT-7 New', available: true, reason: null },
        { id: 'gpt-6-luna', label: 'GPT-6-Luna', available: true, reason: null },
        { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', available: false, reason: 'The installed Codex CLI no longer shows this model and names "gpt-7-new" as its successor.', stays: true }
      ]);
      assert.deepEqual(source, { engine: 'Codex', kind: 'cli', updated: 'cli-start', readAt: '2026-10-07T21:00:00.000Z', cliVersion: null, reason: null });
      assert.deepEqual(check('gpt-7-new', { newChoice: true }), { ok: true });
    });

    it('never lets a retired or denied model through, however it was chosen', () => {
      for (const newChoice of [true, false]) {
        assert.deepEqual(check('gpt-old', { newChoice }), { ok: false, code: 'MODEL_NOT_OFFERED',
          reason: '"gpt-old" is not offered for Codex: This model has been retired. Use "gpt-7-new" instead.' });
        assert.deepEqual(check('gpt-costly', { newChoice }), { ok: false, code: 'MODEL_NOT_OFFERED',
          reason: '"gpt-costly" is not offered for Codex: It does not work here.' });
      }
    });

    it('says of a hidden model that it goes on working only where it does', () => {
      const answer = (over) => models.offeredWithAvailability({ ...profile, ...over }, cache(cli));
      const unbundled = { models: { ...profile.models, offered: ['gpt-6-luna'] } };
      const row = (over) => { const { reason, stays } = answer(over).leftOut.find((m) => m.id === 'gpt-5.6-sol'); return [reason, stays === true]; };
      assert.deepEqual(row(unbundled), ['The installed Codex CLI no longer shows this model and names "gpt-7-new" as its successor.', true]);
      assert.deepEqual(row({ ...unbundled, migrations: { 'gpt-5.6-sol': { replaceWith: 'gpt-7-new' } } }), ['This model has been retired. Use "gpt-7-new" instead.', false]);
      assert.deepEqual(answer({ models: { ...profile.models, roster: { source: 'static-list', models: [{ id: 'gpt-9', label: 'GPT-9' }] } } }).leftOut, []);
    });

    it('goes on launching a stored choice the CLI has hidden since, and refuses it as a new one', async () => {
      const note = 'The installed Codex CLI no longer shows this model and names "gpt-7-new" as its successor.';
      assert.deepEqual(check('gpt-5.6-sol'), { ok: true, note });
      assert.deepEqual(await models.checkSelectionAsync(profile, 'gpt-5.6-sol', cache(cli)), { ok: true, note });
      const refused = { ok: false, code: 'MODEL_NOT_OFFERED', reason: `"gpt-5.6-sol" cannot be chosen for Codex any more. ${note}` };
      assert.deepEqual(check('gpt-5.6-sol', { newChoice: true }), refused);
      assert.deepEqual(await models.checkSelectionAsync(profile, 'gpt-5.6-sol', { ...cache(cli), newChoice: true }), refused);
    });

    it('shows the bundled list, and launches nothing from it, while the CLI\'s cannot be read', () => {
      const { models: shown, source } = models.offeredWithAvailability(profile, cache(null));
      assert.deepEqual(shown.map((m) => [m.id, m.available]), [['gpt-5.6-sol', false], ['gpt-6-luna', false]]);
      assert.equal(source.kind, 'bundled');
      assert.match(source.reason, /no model list on this machine yet/);
      for (const id of ['gpt-6-luna', 'gpt-7-new']) assert.equal(models.checkSelection(profile, id, cache(null)).code, 'ROSTER_UNAVAILABLE');
    });

    it('takes labels and versions as text of a page, whatever the CLI wrote', () => {
      const read = models.offeredWithAvailability(profileOffering(['a']), cache([
        { slug: 'a', display_name: 'two\nlines\u0007 and \u202Eback' }, { slug: 'b', display_name: 'x'.repeat(500) }, { slug: 'c', display_name: { html: 1 } }, { slug: 'd', display_name: ' \u0000 ' }
      ])).models;
      assert.deepEqual(read.map((m) => m.label), ['two lines and back', 'x'.repeat(80), 'c', 'd']);
      const raw = (version) => ({ ...cache([]), readFile: () => JSON.stringify({ fetched_at: '2026-10-07T21:00:00Z', client_version: version, models: [] }) });
      assert.equal(models.roster(profileOffering(['a']), raw('0.180.0')).cliVersion, '0.180.0');
      for (const bad of ['<b>1</b>', '1.0 /home/op', 7, 'x'.repeat(50)]) assert.equal(models.roster(profileOffering(['a']), raw(bad)).cliVersion, null);
    });

    it('names the problems of a deny list', () => {
      const errors = (deny) => models.validateModelsBlock({ ...profileOffering(['a']).models, deny });
      assert.deepEqual(errors({ 'gpt-6-luna': 'Too slow.' }), []);
      for (const bad of [['gpt-6-luna'], 'gpt-6-luna', null, { 'bad id': 'x' }, { 'gpt-6-luna': ' ' }, { 'gpt-6-luna': true }]) assert.equal(errors(bad).length, 1, JSON.stringify(bad));
    });
  });

  describe('the list files on disk (#4265)', () => {
    let home;
    const SECRET = 'sk-marked-secret';
    const file = (cli) => path.join(home, `.${cli}`, 'models_cache.json');
    const deps = (over = {}) => ({ homedir: () => home, env: {}, now: () => NOW, ...over });
    let writes = 0;
    /** Write a CLI's list file as that CLI does. */
    const write = (cli, content) => {
      fs.mkdirSync(path.dirname(file(cli)), { recursive: true });
      fs.writeFileSync(file(cli), typeof content === 'string' ? content : JSON.stringify(content));
      // A file's clock can be too coarse to tell two writes of one length apart.
      const at = NOW / 1000 + (writes += 1);
      fs.utimesSync(file(cli), at, at);
    };
    const codexList = (...slugs) => ({ fetched_at: '2026-10-07T21:00:00Z', identity: SECRET, client_version: '0.180.0', models: slugs.map((slug) => ({ slug })) });
    const grokEntry = (id, over = {}) => ({ [id]: { api_key: SECRET, env_key: SECRET, api_base_url: SECRET, info: { id, name: id.toUpperCase(), hidden: false,
      extra_headers: SECRET, reasoning_efforts: ['high', 'medium', 'low'].map((value) => ({ id: value, value })), reasoning_effort: 'high', ...over } } });
    const grokList = (...entries) => ({ fetched_at: '2026-10-07T21:00:00Z', grok_version: '1.0.116', auth_method: SECRET, identity: SECRET, models: Object.assign({}, ...entries) });
    const codex = profileOffering(['gpt-a'], { maxAgeHours: 168 });
    const grok = { id: 'grok', name: 'Grok', models: { flag: '--model', offered: ['grok-4.7'], roster: { source: 'grok-models-cache', maxAgeHours: 168 } },
      effort: { mode: 'flag', flag: '--effort', perModel: true, offered: ['low', 'medium', 'high', 'xhigh'] } };

    /** Count what is read from disk while `fn` runs, by kind. */
    const counted = async (fn) => {
      const count = { sync: 0, async: 0 };
      const real = { readFileSync: fs.readFileSync, readFile: fs.promises.readFile };
      const ours = (name) => String(name).startsWith(home);
      fs.readFileSync = (name, ...rest) => { if (ours(name)) count.sync += 1; return real.readFileSync(name, ...rest); };
      fs.promises.readFile = (name, ...rest) => { if (ours(name)) count.async += 1; return real.readFile(name, ...rest); };
      try {
        await fn();
      } finally {
        fs.readFileSync = real.readFileSync;
        fs.promises.readFile = real.readFile;
      }
      return count;
    };

    beforeEach(() => { home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tc-models-')); });
    afterEach(() => {
      models._internals._clearDisplayCache();
      fs.rmSync(home, { recursive: true, force: true });
    });

    it('is parsed once, and again when the CLI has written it anew', async () => {
      write('codex', codexList('gpt-a'));
      assert.deepEqual(await counted(() => { for (let i = 0; i < 5; i += 1) models.checkSelection(codex, 'gpt-a', deps()); }), { sync: 1, async: 0 });
      write('codex', codexList('gpt-a', 'gpt-brand-new'));
      assert.deepEqual(await counted(() => { assert.deepEqual(models.checkSelection(codex, 'gpt-brand-new', deps()), { ok: true }); }), { sync: 1, async: 0 });
      const late = deps({ now: () => NOW + 168 * 3600000 });
      assert.equal(models.checkSelection(codex, 'gpt-a', { ...late, newChoice: true }).code, 'ROSTER_UNAVAILABLE', 'its age is asked at every use');
    });

    it('is read once and without holding the server for a hundred polls at a time', async () => {
      write('codex', codexList('gpt-a'));
      const reads = await counted(async () => {
        const all = await Promise.all(Array.from({ length: 100 }, () => models.checkSelectionAsync(codex, 'gpt-a', deps({ display: true }))));
        assert.ok(all.every((answer) => answer.ok));
      });
      assert.deepEqual(reads, { sync: 0, async: 1 });
    });

    it('shows a page the newer list as soon as somebody pressed Refresh', async () => {
      write('codex', codexList('gpt-a'));
      const page = async () => (await models.offeredWithAvailabilityAsync(codex, deps({ display: true }))).models.map((m) => m.id);
      assert.deepEqual(await page(), ['gpt-a']);
      write('codex', codexList('gpt-a', 'gpt-b'));
      assert.deepEqual(await page(), ['gpt-a'], 'a page may show a list some seconds old');
      assert.deepEqual((await models.refreshModels(codex, deps({ display: true }))).models.map((m) => m.id), ['gpt-a', 'gpt-b']);
      assert.deepEqual(await page(), ['gpt-a', 'gpt-b']);
    });

    it('is refused when it is too large or no file, and the reason names no path and quotes nothing', async () => {
      const reasons = async () => {
        const sync = models.roster(grok, deps());
        assert.equal(sync.unavailable, true);
        assert.deepEqual(await models.offeredWithAvailabilityAsync(grok, deps()).then((answer) => answer.source.reason), sync.reason);
        assert.ok(!sync.reason.includes(home) && !sync.reason.includes(SECRET), sync.reason);
        return sync.reason;
      };
      assert.match(await reasons(), /no model list on this machine yet \(start Grok once/);
      write('grok', SECRET); // a parse error quotes a text that begins like this
      assert.match(await reasons(), /: it is not valid JSON$/);
      write('grok', { fetched_at: '2026-10-07T21:00:00Z', models: [] });
      assert.match(await reasons(), /not in a form TangleClaw recognises/);
      write('grok', ' '.repeat(models._internals.MAX_LIST_BYTES + 1));
      assert.deepEqual(await counted(async () => assert.match(await reasons(), /too large/)), { sync: 0, async: 0 });
      fs.rmSync(file('grok'));
      fs.mkdirSync(file('grok'));
      assert.match(await reasons(), /it is not a file/);
    });

    it('gives nothing of Grok\'s but the named fields: a key beside each model stays where it is', async () => {
      write('grok', grokList(grokEntry('grok-4.7'), grokEntry('grok-4.5', { reasoning_efforts: [{ value: 'high' }, { value: '--x' }, null] }), grokEntry('grok-secret', { hidden: true }), { odd: null }, { odder: { info: { id: 'not an id' } } }));
      const logged = [];
      require('../lib/logger').setConsoleStream({ write: (line) => logged.push(line) });
      setLevel('debug');
      try {
        const answers = [models.roster(grok, deps()), await models.offeredWithAvailabilityAsync(grok, deps()), models.checkSelection(grok, 'grok-nope', deps()),
          models.offeredEffortsWithAvailability(grok, 'grok-4.7', deps()), await models.refreshModels(grok, deps())];
        assert.ok(!JSON.stringify(answers).includes(SECRET));
        assert.deepEqual(answers[0].models.map((m) => Object.keys(m)), Array(3).fill(['id', 'label', 'hidden', 'successor', 'effortLevels', 'defaultEffortLevel']));
        assert.deepEqual(answers[1].models.map((m) => [m.id, m.label]), [['grok-4.7', 'GROK-4.7'], ['grok-4.5', 'GROK-4.5']]);
        assert.equal(answers[1].source.cliVersion, '1.0.116');
      } finally {
        setLevel('error');
        require('../lib/logger').setConsoleStream(null);
      }
      assert.ok(!logged.join('').includes(SECRET));
    });

    it('gives each Grok model its own effort levels, and the bundled ones while no model is chosen', () => {
      write('grok', grokList(grokEntry('grok-4.7', { reasoning_efforts: ['xhigh', 'high'].map((value) => ({ value })) }), grokEntry('grok-4.5')));
      const levels = (model) => models.offeredEffortsWithAvailability(grok, model, deps()).levels.map((level) => level.id);
      assert.deepEqual(levels('grok-4.7'), ['xhigh', 'high']);
      assert.deepEqual(levels('grok-4.5'), ['high', 'medium', 'low']);
      assert.deepEqual(levels(null), ['low', 'medium', 'high', 'xhigh']);
      assert.equal(models.checkEffortSelection(grok, 'grok-4.5', 'xhigh', deps()).code, 'EFFORT_NOT_OFFERED');
      assert.deepEqual(models.checkEffortSelection(grok, null, 'xhigh', deps()), { ok: true }, 'such a project goes on launching');
      assert.equal(models.checkEffortSelection(grok, null, 'ultra', deps()).code, 'EFFORT_NOT_OFFERED');
    });

    describe('when it is too old, or not there at all', () => {
      const OLD = { fetched_at: '2026-09-20T00:00:00Z' };
      const FUTURE = { fetched_at: '2026-10-20T00:00:00Z' };
      const level = (value) => [{ effort: value, value }];
      const effortful = { ...codex, effort: { mode: 'config', configKey: 'model_reasoning_effort', perModel: true } };
      const oldCodex = (time) => ({ ...codexList(), ...time, models: ['gpt-a', 'gpt-live', 'gpt-gone'].map((slug) => ({ slug, supported_reasoning_levels: level('low') })) });
      const oldGrok = (time) => ({ ...grokList(...['grok-4.7', 'grok-live', 'grok-gone'].map((id) => grokEntry(id, { reasoning_efforts: level('low') }))), ...time });
      /** The answer for a model and for its effort, asked in every way there is. */
      const ask = async (profile, id, effort, who = {}) => {
        const model = models.checkSelection(profile, id, deps(who));
        assert.deepEqual(await models.checkSelectionAsync(profile, id, deps(who)), model);
        assert.deepEqual(await models.checkSelectionAsync(profile, id, deps({ ...who, display: true })), model, 'the project list says the same');
        const its = models.checkEffortSelection(profile, id, effort, deps(who));
        assert.deepEqual(models.checkEffortSelection(profile, id, effort, deps({ ...who, display: true })), its);
        return [model.ok || model.code, its.ok || its.code];
      };

      it('still lets a stored model launch that it names, with its own effort levels and a note', async () => {
        for (const time of [OLD, FUTURE]) {
          write('codex', oldCodex(time));
          write('grok', oldGrok(time));
          for (const [profile, id] of [[effortful, 'gpt-a'], [effortful, 'gpt-live'], [grok, 'grok-4.7'], [grok, 'grok-live']]) {
            assert.deepEqual(await ask(profile, id, 'low'), [true, true], id);
            assert.deepEqual(await ask(profile, id, 'high'), [true, 'EFFORT_NOT_OFFERED'], id);
          }
          models._internals._clearDisplayCache();
        }
        write('codex', oldCodex(OLD));
        assert.equal(models.checkSelection(codex, 'gpt-a', deps()).note, '"gpt-a" is only confirmed by an old list: the Codex CLI\'s model list was last fetched 17 day(s) ago (start Codex once to refresh it).');
      });

      it('confirms nothing that somebody chooses now, and no replacement of a retired model', async () => {
        write('codex', oldCodex(OLD));
        write('grok', oldGrok(OLD));
        for (const who of [{ newChoice: true }, { recentList: true }]) {
          assert.deepEqual(await ask(effortful, 'gpt-a', 'low', who), ['ROSTER_UNAVAILABLE', 'ROSTER_UNAVAILABLE']);
          assert.deepEqual(await ask(grok, 'grok-4.7', 'low', who), ['ROSTER_UNAVAILABLE', 'ROSTER_UNAVAILABLE']);
        }
      });

      it('refuses a stored model that it does not name, or that is retired or denied', async () => {
        write('codex', oldCodex(OLD));
        write('grok', oldGrok(OLD));
        const ruled = (profile, id) => ({ ...profile, models: { ...profile.models, deny: { [id]: 'no' } }, migrations: { [profile.models.offered[0]]: { replaceWith: 'x' } } });
        assert.deepEqual(await ask(effortful, 'gpt-other', 'low'), ['MODEL_NOT_OFFERED', 'MODEL_NOT_FOUND']);
        for (const [profile, gone] of [[effortful, 'gpt-gone'], [grok, 'grok-gone']]) {
          for (const id of [gone, profile.models.offered[0]]) assert.equal(models.checkSelection(ruled(profile, gone), id, deps()).code, 'MODEL_NOT_OFFERED', id);
        }
        write('grok', { ...grokList(grokEntry('grok-live')), ...OLD });
        assert.deepEqual(await ask(grok, 'grok-4.7', 'low'), ['MODEL_UNAVAILABLE', 'MODEL_NOT_FOUND'], 'an old list is still a list');
        assert.match(models.checkSelection(grok, 'grok-4.7', deps()).reason, /does not list "grok-4.7" for this account; the Grok CLI's model list was last fetched 17 day/);
      });

      it('lets a stored bundled Grok model launch without any list, on its fixed effort levels, and no other engine\'s', async () => {
        for (const content of [null, '{', { models: [] }]) {
          if (content !== null) for (const cli of ['grok', 'codex']) write(cli, content);
          assert.deepEqual(await ask(grok, 'grok-4.7', 'xhigh'), [true, true]);
          assert.deepEqual(await ask(grok, 'grok-4.7', 'ultra'), [true, 'EFFORT_NOT_OFFERED']);
          assert.deepEqual(await ask(grok, 'grok-live', 'low'), ['ROSTER_UNAVAILABLE', 'ROSTER_UNAVAILABLE'], 'only what is bundled');
          assert.deepEqual(await ask(grok, 'grok-4.7', 'low', { newChoice: true }), ['ROSTER_UNAVAILABLE', 'ROSTER_UNAVAILABLE']);
          assert.deepEqual(await ask(effortful, 'gpt-a', 'low'), ['ROSTER_UNAVAILABLE', 'ROSTER_UNAVAILABLE']);
          models._internals._clearDisplayCache();
        }
        assert.match(models.checkSelection(grok, 'grok-4.7', deps()).note, /^"grok-4.7" cannot be confirmed for Grok: the Grok CLI's model list is not in a form TangleClaw recognises\.$/);
      });

      it('tells a page of each stored model whether it goes on working', async () => {
        const stays = async (profile) => { const { models: shown, leftOut } = await models.offeredWithAvailabilityAsync(profile, deps()); return [...shown, ...leftOut].map((m) => [m.id, m.available, m.stays === true]); };
        assert.deepEqual([await stays(codex), await stays(grok)], [[['gpt-a', false, false]], [['grok-4.7', false, true]]]);
        write('codex', oldCodex(OLD));
        assert.deepEqual(await stays({ ...codex, migrations: { 'gpt-gone': { replaceWith: 'x' } } }), [['gpt-a', false, true], ['gpt-live', false, true], ['gpt-gone', false, false]]);
      });
    });

    it('leaves out an effort level the profile denies, in the picker and at the launch', async () => {
      const list = codexList('gpt-a');
      list.models[0].supported_reasoning_levels = ['low', 'persistent'].map((effort) => ({ effort }));
      list.models[0].default_reasoning_level = 'persistent';
      write('codex', list);
      const denying = { ...codex, effort: { mode: 'config', configKey: 'model_reasoning_effort', perModel: true, deny: { persistent: 'it opens with a screen of its own' } } };
      const page = await models.offeredEffortsWithAvailabilityAsync(denying, 'gpt-a', deps());
      assert.deepEqual([page.levels.map((level) => level.id), page.defaultLevel], [['low'], null]);
      const refusal = models.checkEffortSelection(denying, 'gpt-a', 'persistent', deps());
      assert.equal(refusal.code, 'EFFORT_NOT_OFFERED');
      assert.match(refusal.reason, /it opens with a screen of its own$/);
      assert.match(models.checkEffortSelection(denying, 'gpt-a', 'max', deps()).reason, /\(offered: low\)$/);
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

    it('Codex comes with the default the Operator chose and one more model (#4265)', () => {
      const codex = bundled('codex');
      assert.deepEqual(models.selectionState(codex), { state: 'ok' });
      assert.deepEqual(codex.models.offered, ['gpt-6.2-sol', 'gpt-6-luna']);
      assert.equal(codex.models.flag, '--model');
      const { standard, lightweight, minimum } = codex.defaults;
      assert.deepEqual([standard, lightweight, minimum], ['gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6.2-sol'], 'one default for every tier, as before (#3672)');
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
      models._internals._clearAgyModelsCache();
      const savedList = path.join(ENGINES_DIR, 'no-saved-list.json'); // not one that this machine has
      assert.equal(models.checkSelection(antigravity, 'gemini-4-neon-high', { savedList }).code, 'ROSTER_UNAVAILABLE');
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

    it('Grok offers what its CLI lists, and its one bundled model unconfirmed while there is no list (#3367, #4265)', () => {
      const grok = bundled('grok');
      assert.deepEqual(models.selectionState(grok), { state: 'ok' });
      assert.deepEqual(grok.models.offered, ['grok-4.7']);
      assert.equal(grok.models.flag, '--model');
      assert.deepEqual(grok.models.roster, { source: 'grok-models-cache', maxAgeHours: 168 });
      const list = { fetched_at: '2026-10-07T21:00:00Z', models: Object.fromEntries(['grok-4.7', 'grok-4.5'].map((id) => [id, { info: { id, name: id } }])) };
      const shown = (readFile) => models.offeredWithAvailability(grok, { readFile, now: () => NOW, env: {}, homedir: () => '/h' }).models.map((m) => [m.id, m.available]);
      assert.deepEqual(shown(() => JSON.stringify(list)), [['grok-4.7', true], ['grok-4.5', true]]);
      assert.deepEqual(shown(() => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); }), [['grok-4.7', false]]);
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

  it('says whether the model is a new choice, so that one the CLI hides can stay but not be chosen (#4265)', async () => {
    const asked = [];
    models.checkSelection = (_profile, id, deps = {}) => { asked.push([id, deps.newChoice]); return { ok: true }; };
    models.checkSelectionAsync = async () => ({ ok: true });
    projects.createProject({ name: 'model-new-choice', engine: 'codex', model: 'gpt-5.6-sol' });
    await projects.updateProject('model-new-choice', { model: 'gpt-5.6-sol' });
    await projects.updateProject('model-new-choice', { model: 'gpt-6-luna' });
    assert.deepEqual(asked, [['gpt-5.6-sol', true], ['gpt-5.6-sol', false], ['gpt-6-luna', true]]);
  });

  it('gives one answer for a stored model in the project list, before a launch and at the launch, while its list is old or missing (#4265)', async (t) => {
    const sessions = require('../lib/sessions');
    const enginesModule = require('../lib/engines');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-old-list-'));
    const before = { detect: enginesModule.detectEngine, GROK_HOME: process.env.GROK_HOME, CODEX_HOME: process.env.CODEX_HOME };
    enginesModule.detectEngine = () => ({ available: true, path: '/fake/bin/engine' });
    Object.assign(process.env, { GROK_HOME: home, CODEX_HOME: home });
    t.after(() => {
      enginesModule.detectEngine = before.detect;
      for (const name of ['GROK_HOME', 'CODEX_HOME']) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
      fs.rmSync(home, { recursive: true, force: true });
    });
    const days = (count) => new Date(Date.now() - count * 24 * 3600000).toISOString();
    const levels = [{ value: 'high', effort: 'high' }];
    const LISTS = {
      grok: { fetched_at: days(8), models: { x: { info: { id: 'grok-4.7', reasoning_efforts: levels } }, y: { info: { id: 'grok-4.5', reasoning_efforts: levels } } } },
      codex: { fetched_at: days(8), models: ['gpt-6-luna', 'gpt-live'].map((slug) => ({ slug, supported_reasoning_levels: levels })) }
    };
    const probeEngineAuth = () => ({ authenticated: true });
    for (const [engine, stored, other] of [['grok', 'grok-4.7', 'grok-4.5'], ['codex', 'gpt-6-luna', 'gpt-live']]) {
      const name = `old-list-${engine}`;
      const project = store.projects.create({ name, path: path.join(projectsDir, name), engine });
      fs.mkdirSync(project.path, { recursive: true });
      const answers = async (options = {}) => {
        models._internals._clearDisplayCache();
        store.projectConfig.save(project.path, { model: stored, effort: 'high' });
        const checks = sessions.preflightSessionLaunch(name, { probeEngineAuth, ...options }).checks;
        const passed = (id) => { const check = checks.find((c) => c.id === id); return check ? check.ok : null; };
        const listed = await projects.getProject(name);
        // A level nobody has: the launch stops there, and only when the model has passed.
        const launch = sessions.launchSession(name, { ...options, effort: 'nobody-has-this' }).code;
        return { list: [listed.modelSelection.available, listed.effortSelection.available], preflight: [passed('model_confirmed'), passed('effort_confirmed')], launch };
      };
      const goesOn = { list: [true, true], preflight: [true, true], launch: 'EFFORT_UNCONFIRMED' };
      const refused = { list: [false, false], preflight: [false, null], launch: 'MODEL_UNCONFIRMED' };
      fs.rmSync(path.join(home, 'models_cache.json'), { force: true });
      assert.deepEqual(await answers(), engine === 'grok' ? goesOn : refused, `${engine}, no list`);
      fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify(LISTS[engine]));
      const logged = [];
      require('../lib/logger').setConsoleStream({ write: (line) => logged.push(line) });
      setLevel('warn');
      try {
        assert.deepEqual(await answers(), goesOn, `${engine}, an old list`);
      } finally {
        setLevel('error');
        require('../lib/logger').setConsoleStream(null);
      }
      assert.equal(logged.filter((line) => /Launching with the stored model .*only confirmed by an old list/s.test(line)).length, 1, 'the launch says so in the log, once');
      const chosen = await answers({ model: other });
      assert.deepEqual([chosen.preflight, chosen.launch], [refused.preflight, refused.launch], `${engine}, another model for this launch`);
      const save = async (patch) => (await projects.updateProject(name, patch)).errors.length;
      assert.deepEqual([await save({ model: other }), await save({ model: stored, effort: 'high' })], [1, 0], `${engine}, what a save may change`);
    }
  });

  it('refuses a new choice from an old Antigravity list where a model is saved, before a launch and at the launch, and passes it only without any list (#4265)', async (t) => {
    const sessions = require('../lib/sessions');
    const enginesModule = require('../lib/engines');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-old-agy-list-'));
    const list = path.join(home, 'agy-model-list.json');
    const before = { detect: enginesModule.detectEngine, TANGLECLAW_HOME: process.env.TANGLECLAW_HOME, PATH: process.env.PATH };
    enginesModule.detectEngine = () => ({ available: true, path: '/fake/bin/agy' });
    // A page that shows the project has the CLI asked again: this one never answers with a list.
    fs.writeFileSync(path.join(home, 'agy'), '#!/bin/sh\nexit 7\n', { mode: 0o755 });
    Object.assign(process.env, { TANGLECLAW_HOME: home, PATH: `${home}${path.delimiter}${process.env.PATH}` });
    t.after(() => {
      enginesModule.detectEngine = before.detect;
      for (const name of ['TANGLECLAW_HOME', 'PATH']) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
      models._internals._clearAgyModelsCache();
      fs.rmSync(home, { recursive: true, force: true });
    });
    const [stored, other] = ['gemini-4-neon-high', 'gemini-4-carbon-high'];
    const project = store.projects.create({ name: 'old-list-agy', path: path.join(projectsDir, 'old-list-agy'), engine: 'antigravity' });
    fs.mkdirSync(project.path, { recursive: true });
    /** Start again with a list of these models that is this many days old, or with none. */
    let listed = [stored, other];
    const given = (days, model = stored) => {
      fs.rmSync(list, { force: true });
      if (days !== null) {
        fs.writeFileSync(list, JSON.stringify({ command: 'agy models', readAt: new Date(Date.now() - days * 24 * 3600000).toISOString(), binary: null, models: listed.map((id) => ({ id, label: id })) }));
      }
      models._internals._clearAgyModelsCache();
      store.projectConfig.save(project.path, { model });
    };
    // A level nobody has: the launch stops there, and only when the model has passed.
    const launch = (options) => sessions.launchSession('old-list-agy', { ...options, effort: 'nobody-has-this' }).code === 'EFFORT_UNCONFIRMED';
    const passes = async (days, model) => {
      given(days);
      const options = model === stored ? {} : { model };
      const check = sessions.preflightSessionLaunch('old-list-agy', { probeEngineAuth: () => ({ authenticated: true }), ...options }).checks.find((c) => c.id === 'model_confirmed');
      return [(await projects.updateProject('old-list-agy', { model })).errors.length === 0, check.ok, (given(days), launch(options))];
    };
    for (const [days, what] of [[8, 'an old list'], [-8, 'a list from the future']]) {
      given(days);
      assert.match(models.checkSelection(store.engines.get('antigravity'), stored).note, /only confirmed by an old list: .*Refresh/, what);
      assert.deepEqual(await passes(days, stored), [true, true, true], `${what}, the stored model`);
      assert.deepEqual(await passes(days, other), [false, false, false], `${what} that names the new choice`);
      listed = [stored];
      assert.deepEqual(await passes(days, other), [false, false, false], `${what} that does not name the new choice`);
      listed = [other];
      assert.deepEqual((await passes(days, stored)).slice(1), [false, false], `${what} that does not name the stored model`);
      listed = [stored, other];
    }
    assert.deepEqual(await passes(null, stored), [true, true, true], 'no list, the stored model');
    assert.deepEqual(await passes(null, other), [true, true, true], 'no list, a new choice: checked after the launch');
    assert.deepEqual(await passes(0, other), [true, true, true], 'a list of today');
    // What replaces a retired model is nobody's stored choice either.
    const replaced = (days) => { given(days, 'argon'); return launch({ autoRemapRetiredModel: true }); };
    assert.deepEqual([8, -8, null, 0].map(replaced), [false, false, true, true]);
  });

  it('null clears a stored model unconditionally', async () => {
    stubCheckSelection(true);
    projects.createProject({ name: 'model-clear', engine: 'codex', model: 'gpt-5.6-sol' });
    const result = await projects.updateProject('model-clear', { model: null });
    assert.deepEqual(result.errors, []);
    assert.equal(result.project.model, null);
  });
});

describe('who asks for a model (#4265)', () => {
  /**
   * Every call that judges a model or an effort level outside the module, by
   * file: how many say whether it is a new choice, and how many judge what is
   * stored already. A new caller has to be entered on one side: a page that
   * saves a model and does not say so would let somebody choose one that the CLI
   * hides, or that only an old list names.
   */
  const CALLERS = {
    'lib/advisor.js': { model: { says: 1, stored: 2 }, effort: { says: 1, stored: 2 } }, // an engine change, and the Advisor's launch
    'lib/master.js': { model: { says: 1, stored: 1 }, effort: { says: 1, stored: 1 } }, // an engine change
    'lib/model-switch.js': { model: { says: 2, stored: 0 }, effort: { says: 0, stored: 0 } },
    'lib/projects.js': { model: { says: 1, stored: 1 }, effort: { says: 1, stored: 1 } }, // the project list
    'lib/routes/config.js': { model: { says: 1, stored: 1 }, effort: { says: 1, stored: 1 } }, // an engine change
    'lib/sessions.js': { model: { says: 2, stored: 0 }, effort: { says: 2, stored: 0 } },
    'lib/v6/e6b-report-narrative-synthesizer.js': { model: { says: 0, stored: 1 }, effort: { says: 0, stored: 1 } } // a report's own setting
  };

  it('is known for every caller', () => {
    const root = path.join(__dirname, '..');
    const files = ['server.js', ...fs.readdirSync(path.join(root, 'lib'), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => path.join('lib', f))];
    const found = {};
    for (const file of files) {
      if (file === path.join('lib', 'engine-models.js')) continue;
      const code = fs.readFileSync(path.join(root, file), 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
      const count = (calls) => {
        const says = calls.filter((call) => /\b(?:newChoice|recentList|chosenNow)\b/.test(call)).length;
        return { says, stored: calls.length - says };
      };
      const [model, effort] = [/\.checkSelection(?:Async)?\([^;]*/g, /\.checkEffortSelection\([^;]*/g].map((call) => code.match(call) || []);
      if (model.length + effort.length) found[file.split(path.sep).join('/')] = { model: count(model), effort: count(effort) };
    }
    assert.deepEqual(found, CALLERS);
  });
});
