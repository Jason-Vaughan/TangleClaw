'use strict';

/**
 * The modal password-field guard (#3645, Ruling A-V6810-3645-ENV-1): the
 * seven governed modal password inputs ship `disabled` and opted in, the
 * guard lifts a field only while its own modal is open, leaves every field
 * it does not own (or did not disable) alone, and both pages load it from a
 * service-worker entry that will not go stale. Small tier: the real page
 * markup read as text, the guard run over plain-object stand-ins built from
 * that markup.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { tcGuardModalPasswordFields, FIELD_SELECTOR } = require('../public/password-field-guard.js');
const cacheBump = require('../scripts/cache-bump-guard.js');

/**
 * Run the real service worker in a sandbox and report what it installs:
 * its precache list (through its own `install` handler), its cache name and
 * its network-first set.
 * @returns {Promise<{precached: string[], cacheName: string, networkFirst: Set<string>}>}
 */
async function runServiceWorker() {
  const handlers = {};
  const precached = [];
  const sandbox = {
    console, URL, Promise, Set,
    self: { addEventListener: (type, fn) => { handlers[type] = fn; }, skipWaiting: () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => ({ addAll: async (list) => { precached.push(...list); } }), keys: async () => [], delete: async () => true }
  };
  vm.runInContext(`${read('public/sw.js')}\n;globalThis.__swCacheName = CACHE_NAME; globalThis.__swNetworkFirst = NETWORK_FIRST_PATHS;`,
    vm.createContext(sandbox));
  let installed = null;
  handlers.install({ waitUntil: (p) => { installed = p; } });
  await installed;
  return { precached, cacheName: sandbox.__swCacheName, networkFirst: sandbox.__swNetworkFirst };
}

const GOVERNED = {
  'public/index.html': ['ocBridgeToken', 'deletePassword', 'killPassword', 'wrapPassword'],
  'public/session.html': ['engineFailoverPassword', 'killPassword', 'wrapPassword']
};

/**
 * A password input as plain data, the way the guard reads one.
 * @param {string} tag - The input's own markup.
 * @returns {{id: string, disabled: boolean, guarded: boolean, dataset: object}}
 */
function inputFrom(tag) {
  return {
    id: (/\bid="([^"]+)"/.exec(tag) || [])[1],
    disabled: /\sdisabled(\s|>|=)/.test(tag),
    guarded: /\sdata-tc-modal-password-guard(\s|>|=)/.test(tag),
    dataset: {}
  };
}

/**
 * A modal backdrop stand-in holding the given inputs.
 * @param {string} id
 * @param {Array<object>} inputs
 * @returns {object}
 */
function backdropOf(id, inputs) {
  const classes = new Set(['modal-backdrop']);
  return {
    id,
    inputs,
    classList: {
      contains: (c) => classes.has(c),
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c)
    },
    querySelectorAll: (sel) => {
      assert.equal(sel, FIELD_SELECTOR, 'the guard selects only opted-in password fields');
      return inputs.filter((i) => i.guarded);
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  };
}

/**
 * Every `.modal-backdrop` in a page's real markup, each with the password
 * inputs it encloses (the inputs between it and the next backdrop).
 * @param {string} html
 * @returns {Array<object>}
 */
function backdropsFromPage(html) {
  const starts = [...html.matchAll(/<div class="modal-backdrop[^"]*" id="([^"]+)"/g)].map((m) => ({ id: m[1], at: m.index }));
  return starts.map((s, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].at : html.length;
    const inputs = [...html.slice(s.at, end).matchAll(/<input type="password"[^>]*>/g)].map((m) => inputFrom(m[0]));
    return backdropOf(s.id, inputs);
  });
}

/** A `MutationObserver` stand-in the test fires by hand. */
class FakeObserver {
  /** @param {Function} cb */
  constructor(cb) { this.cb = cb; this.watched = []; FakeObserver.last = this; }
  /** @param {object} target @param {object} opts */
  observe(target, opts) { this.watched.push({ target, opts }); }
  /** @param {object} target - Report a class change on it. */
  fire(target) { this.cb([{ type: 'attributes', attributeName: 'class', target }]); }
}

/**
 * Run the guard over a set of backdrops.
 * @param {Array<object>} backdrops
 * @param {Function} [Observer]
 * @returns {object|null}
 */
function guard(backdrops, Observer) {
  const doc = { querySelectorAll: (sel) => (assert.equal(sel, '.modal-backdrop'), backdrops) };
  return tcGuardModalPasswordFields(doc, Observer);
}

describe('the governed modal password fields ship disabled and opted in (#3645)', () => {
  for (const [page, ids] of Object.entries(GOVERNED)) {
    it(`${page}: every password input is one of its governed ids, disabled, and opted in`, () => {
      const html = read(page);
      const found = [...html.matchAll(/<input type="password"[^>]*>/g)].map((m) => inputFrom(m[0]));
      assert.deepEqual(found.map((f) => f.id).sort(), [...ids].sort());
      for (const f of found) {
        assert.equal(f.disabled, true, `${f.id} is disabled before any script runs`);
        assert.equal(f.guarded, true, `${f.id} opts in to the guard`);
      }
    });

    it(`${page}: each governed input sits inside a .modal-backdrop`, () => {
      const owned = backdropsFromPage(read(page)).flatMap((b) => b.inputs.map((i) => i.id));
      assert.deepEqual(owned.sort(), [...ids].sort());
    });

    it(`${page}: loads the guard once, before any other script`, () => {
      const html = read(page);
      const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
      assert.equal(scripts.filter((s) => s === '/password-field-guard.js').length, 1);
      assert.equal(scripts[0], '/password-field-guard.js');
      assert.ok(html.indexOf('<script src="/password-field-guard.js">') > html.lastIndexOf('class="modal-backdrop'),
        'after every modal, so they are all parsed when it runs');
    });
  }
});

describe('every filter and search input on both pages opts out of password managers (#3645)', () => {
  const SUPPRESSION = [/\sautocomplete="off"/, /\sdata-1p-ignore[\s>/]/, /\sdata-lpignore="true"/, /\sdata-bwignore[\s>/]/];
  // The History panel's own query fields: a search box and its filters, named
  // for what they filter rather than with "filter" or "search" in the id.
  const HISTORY_FILTERS = new Set(['historySearchInput', 'historyTags', 'historyRefs', 'historyFile']);

  /**
   * Every `<input>` on a page that is a filter or a search box: `type="search"`,
   * a filter/search id or class, or one of the History panel's filters.
   * @param {string} html
   * @returns {Array<{id: string, tag: string}>}
   */
  function filterInputs(html) {
    return [...html.matchAll(/<input\b[^>]*>/g)].map((m) => m[0])
      .filter((tag) => !/type="(?:password|checkbox|radio|hidden|file|range|color|date)"/.test(tag))
      .map((tag) => ({ id: (/\bid="([^"]+)"/.exec(tag) || [])[1] || '', tag }))
      .filter(({ id, tag }) => /type="search"/.test(tag) || /filter|search/i.test(id)
        || /class="[^"]*(?:filter|search)[^"]*"/i.test(tag) || HISTORY_FILTERS.has(id));
  }

  for (const [page, named] of [
    ['public/index.html', ['filterInput', 'gsSearchFilter', 'historySearchInput', 'historyTags', 'historyRefs', 'historyFile']],
    ['public/session.html', ['peekSearchInput']]
  ]) {
    it(`${page}: ${named.join(', ')} -- and any other filter/search input -- carry the full suppression set`, () => {
      const found = filterInputs(read(page));
      for (const id of named) assert.ok(found.some((f) => f.id === id), `${id} is found as a filter/search input`);
      for (const { id, tag } of found) {
        for (const attr of SUPPRESSION) assert.match(tag, attr, `${page} #${id} is missing ${attr}`);
      }
    });
  }
});

describe('the guard keeps each field in step with its own modal (#3645)', () => {
  for (const page of Object.keys(GOVERNED)) {
    it(`${page}: closed on load -> stays disabled; open -> enabled; close -> disabled again`, () => {
      const backdrops = backdropsFromPage(read(page)).filter((b) => b.inputs.length);
      const observer = guard(backdrops, FakeObserver);
      assert.ok(observer);
      for (const b of backdrops) {
        assert.ok(observer.watched.some((w) => w.target === b && w.opts.attributes === true && w.opts.attributeFilter.includes('class')));
        assert.ok(b.inputs.every((i) => i.disabled), `${b.id}: disabled while closed`);
        b.classList.add('open');
        observer.fire(b);
        assert.ok(b.inputs.every((i) => !i.disabled), `${b.id}: enabled while open`);
        for (const other of backdrops.filter((x) => x !== b)) {
          assert.ok(other.inputs.every((i) => i.disabled), `${other.id} stays disabled while ${b.id} is open`);
        }
        b.classList.remove('open');
        observer.fire(b);
        assert.ok(b.inputs.every((i) => i.disabled), `${b.id}: disabled again once closed`);
      }
    });
  }

  it('reopening after a close enables the field again (the guard re-marks what it disables)', () => {
    const field = { id: 'p', disabled: true, guarded: true, dataset: {} };
    const b = backdropOf('m', [field]);
    const observer = guard([b], FakeObserver);
    for (let i = 0; i < 3; i++) {
      b.classList.add('open'); observer.fire(b);
      assert.equal(field.disabled, false);
      b.classList.remove('open'); observer.fire(b);
      assert.equal(field.disabled, true);
    }
  });

  it('a modal already open when the guard starts has its field enabled at once', () => {
    const field = { id: 'p', disabled: true, guarded: true, dataset: {} };
    const b = backdropOf('m', [field]);
    b.classList.add('open');
    guard([b], FakeObserver);
    assert.equal(field.disabled, false);
  });
});

describe('the guard touches nothing it does not own (#3645)', () => {
  it('a password field without the opt-in attribute is never enabled or disabled', () => {
    const plainOpen = { id: 'other', disabled: false, guarded: false, dataset: {} };
    const plainShut = { id: 'other2', disabled: true, guarded: false, dataset: {} };
    const owned = { id: 'p', disabled: true, guarded: true, dataset: {} };
    const b = backdropOf('m', [plainOpen, plainShut, owned]);
    const observer = guard([b], FakeObserver);
    assert.equal(plainOpen.disabled, false);
    b.classList.add('open'); observer.fire(b);
    assert.equal(plainShut.disabled, true, 'not enabled by the guard');
    b.classList.remove('open'); observer.fire(b);
    assert.equal(plainOpen.disabled, false, 'not disabled by the guard');
  });

  it('a backdrop holding no guarded field is not observed at all', () => {
    const b = backdropOf('m', [{ id: 'other', disabled: false, guarded: false, dataset: {} }]);
    const observer = guard([b], FakeObserver);
    assert.deepEqual(observer.watched, []);
  });

  it('a field something else disabled while its modal was open stays disabled through close and reopen', () => {
    const field = { id: 'p', disabled: true, guarded: true, dataset: {} };
    const b = backdropOf('m', [field]);
    const observer = guard([b], FakeObserver);
    b.classList.add('open'); observer.fire(b);
    assert.equal(field.disabled, false);
    field.disabled = true; // e.g. a submit in flight
    b.classList.remove('open'); observer.fire(b);
    b.classList.add('open'); observer.fire(b);
    assert.equal(field.disabled, true, 'the guard never lifts a disable it did not make');
  });

  it('with no MutationObserver, every governed field keeps its declared disabled', () => {
    const field = { id: 'p', disabled: true, guarded: true, dataset: {} };
    const b = backdropOf('m', [field]);
    b.classList.add('open');
    assert.equal(guard([b], undefined), null);
    assert.equal(field.disabled, true);
  });
});

describe('the guard reaches both pages fresh, and is registered (#3645)', () => {
  it('the service worker precaches it and serves it network-first, so a stale copy never runs behind an active worker', async () => {
    const sw = await runServiceWorker();
    assert.ok(sw.precached.includes('/password-field-guard.js'));
    assert.equal(sw.networkFirst.has('/password-field-guard.js'), true);
    assert.equal(cacheBump.isCacheFirstAsset('public/password-field-guard.js', sw.networkFirst), false);
  });

  it('the cache generation moved past the one before this file existed', async () => {
    const { cacheName } = await runServiceWorker();
    const gen = Number((/^tangleclaw-v3-(\d+)$/.exec(cacheName) || [])[1]);
    assert.ok(gen >= 86, `CACHE_NAME ${cacheName}`);
  });

  it('is owned by exactly one area, and both new test files are in a tier and in the Testament manifest', () => {
    const areas = JSON.parse(read('docs/areas.json')).areas;
    const owners = Object.entries(areas).filter(([, a]) => a.paths.some((p) => p === 'public/password-field-guard.js'
      || (p.endsWith('/**') && 'public/password-field-guard.js'.startsWith(p.slice(0, -2)))));
    assert.equal(owners.length, 1, JSON.stringify(owners.map(([k]) => k)));
    const tiers = JSON.parse(read('test/tiers.json'));
    const testament = read('.testament.toml');
    for (const file of ['test/v6-shell-password-field-guard.test.js', 'test/v6-shell-ui-pack.test.js']) {
      assert.ok(tiers.small.includes(file), `${file} is small-tier`);
      assert.ok(testament.includes(`"${file}"`), `${file} is in .testament.toml`);
    }
  });
});
