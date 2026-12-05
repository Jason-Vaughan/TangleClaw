'use strict';

/**
 * Fast store reset for tests (#3488). `store.init()` on a fresh base path
 * pays for first-boot work (schema DDL, migrations, bridge-schema creation,
 * bundled-engine-profile sync, orchestration-profile seeding) that is
 * identical across the thousands of tests whose own `beforeEach()` calls it
 * on a brand-new temp directory every time. This builds that state ONCE,
 * into a memoized template directory, then has every later reset copy the
 * template's files into the caller's base path and open them with
 * `store._initFast()`, which skips the DDL/migration/sync work the copy
 * already carries.
 *
 * Opt-in, not a replacement for `store.init()` everywhere: a test that
 * exercises `init()`'s own first-boot behavior (seeding, migration from an
 * older schema, a corrupted or missing file) must keep calling the real
 * thing — this is for tests that only need a working, fully-migrated store
 * to act on.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let _templateDir = null;

/**
 * Build the template once per process, memoized. A template whose directory
 * has gone missing (an unrelated `rmSync` sweep, a prior test's cleanup
 * reaching further than it should have) is rebuilt rather than trusted.
 *
 * @param {object} store - the `lib/store` module
 * @returns {string} The template's directory
 */
function _template(store) {
  if (_templateDir && fs.existsSync(_templateDir)) return _templateDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-store-template-'));
  const savedBase = store._getBasePath();
  store._setBasePath(dir);
  store.init();
  store.close();
  store._setBasePath(savedBase);
  _templateDir = dir;
  return dir;
}

/**
 * Reset `basePath` to a freshly-initialized store — equivalent to
 * `store._setBasePath(basePath); store.init();` on an empty `basePath` —
 * without repeating `init()`'s first-boot work.
 *
 * @param {object} store - the `lib/store` module (passed in rather than
 *   required here, so this file never requires `lib/store.js` — it is
 *   required BY test files alongside `lib/store`, never by `lib/store.js`
 *   itself, which would be a cycle)
 * @param {string} basePath - an existing, empty directory
 */
function fastInit(store, basePath) {
  const template = _template(store);
  fs.cpSync(template, basePath, { recursive: true });
  store._setBasePath(basePath);
  store._initFast();
}

/**
 * Test-only: drop the memoized template so the next `fastInit` rebuilds it.
 * For a test that must prove template-building itself, not for ordinary use.
 */
function _resetTemplate() {
  if (_templateDir) fs.rmSync(_templateDir, { recursive: true, force: true });
  _templateDir = null;
}

module.exports = { fastInit, _resetTemplate };
