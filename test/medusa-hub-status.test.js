'use strict';

/*
 * #3610 Part 1 — `tcMedusaHubStatus` (public/update-beacon.js), the
 * reusable Medusa Hub version/status formatter Classic Settings
 * (public/ui.js) and, once Lane E's Car E2 merges, v6 `#/settings` both
 * read from, so neither surface's wording can drift from the other's.
 * Split out of test/update-beacon.test.js (#3490 test-size guard) rather
 * than folded in: unlike that file's own `tcCreateUpdateBeacon`/
 * `tcRenderMedusaDriftNotice`/`tcWireMedusaDriftAction` coverage (the
 * TangleClaw-self-update beacon's own DOM mechanics), this is a pure,
 * standalone formatter with no DOM or timer surface of its own, and no
 * shared fixtures with that file either.
 *
 * Payloads below match `lib/medusa-drift.js#getDrift`'s real, always-both
 * shape: `local` (the on-disk checkout: `installed`, `gitSha`,
 * `packageVersion`, `commitsBehind`) and `hub` (the running Hub process:
 * `reachable`, `version`, `gitSha`) are both always present objects — the
 * endpoint never omits either one, so a test payload that omits `hub` or
 * `local` entirely does not represent a shape this endpoint can produce.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration } = require('./helpers/lift');

const BEACON_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'update-beacon.js'), 'utf8');

describe('tcMedusaHubStatus (#3610 Part 1) — the reusable Settings status formatter', () => {
  /**
   * Run the real function (and its default-escaper helper) in a fresh vm
   * context.
   * @param {object|null} data
   * @param {(s: string) => string} [esc] - Omit to exercise the real default.
   * @returns {{state: string, headline: string, detail: string}}
   */
  function status(data, esc) {
    const ctx = {};
    vm.createContext(ctx);
    const src = liftDeclaration(BEACON_SRC, 'function _defaultHubStatusEscape(')
      + '\n' + liftDeclaration(BEACON_SRC, 'function tcMedusaHubStatus(');
    vm.runInContext(src, ctx);
    return esc === undefined ? ctx.tcMedusaHubStatus(data) : ctx.tcMedusaHubStatus(data, esc);
  }

  const IDENTITY = (s) => s;

  it('unavailable: the request itself failed (null/undefined data) — distinct from a confirmed-absent checkout', () => {
    for (const data of [null, undefined]) {
      const s = status(data, IDENTITY);
      assert.equal(s.state, 'unavailable', JSON.stringify(data));
      assert.match(s.detail, /could not read/i);
    }
  });

  it('uninstalled: local.installed === false, the real endpoint\'s own checkout-presence signal', () => {
    const s = status({ local: { installed: false }, hub: { reachable: false, version: null, gitSha: null } }, IDENTITY);
    assert.equal(s.state, 'uninstalled');
    assert.match(s.detail, /no medusa hub checkout was found/i);
  });

  it('a hub object with reachable: false is NOT "not installed" when local.installed is true (the real B2 bug: hub is always present)', () => {
    const s = status({ local: { installed: true, gitSha: 'deadbee', packageVersion: '1.3.0' }, hub: { reachable: false, version: null, gitSha: null } }, IDENTITY);
    assert.notEqual(s.state, 'uninstalled');
    assert.equal(s.state, 'unreachable');
  });

  it('unreachable: checkout installed but the Hub process did not answer — names the last known on-disk version/sha, not the (always null) live hub fields', () => {
    const s = status({
      local: { installed: true, gitSha: 'abcd1234567', packageVersion: '1.4.1' },
      hub: { reachable: false, version: null, gitSha: null }
    }, IDENTITY);
    assert.equal(s.state, 'unreachable');
    assert.match(s.detail, /v1\.4\.1 \(abcd1234567\)/);
    assert.match(s.detail, /on disk/);
    assert.match(s.detail, /did not answer/);
  });

  it('unreachable with no known local version/sha still reads sensibly', () => {
    const s = status({ local: { installed: true, gitSha: null, packageVersion: null }, hub: { reachable: false } }, IDENTITY);
    assert.equal(s.state, 'unreachable');
    assert.match(s.detail, /unknown version/);
  });

  it('hubRestartNeeded: reachable, flagged for restart, takes priority over updateAvailable', () => {
    const s = status({
      local: { installed: true, commitsBehind: 3 },
      hub: { reachable: true, version: '1.4.1', gitSha: 'abcd1234' },
      hubRestartNeeded: true,
      updateAvailable: true
    }, IDENTITY);
    assert.equal(s.state, 'hubRestartNeeded');
    assert.match(s.detail, /v1\.4\.1 \(abcd1234\)/);
    assert.match(s.detail, /has not restarted/);
  });

  it('updateAvailable: reachable, not restart-pending, names the commits-behind count when known', () => {
    const s = status({
      local: { installed: true, commitsBehind: 3 },
      hub: { reachable: true, version: '1.4.1', gitSha: 'abcd1234' },
      hubRestartNeeded: false,
      updateAvailable: true
    }, IDENTITY);
    assert.equal(s.state, 'updateAvailable');
    assert.match(s.detail, /3 commits behind origin\/main/);
  });

  it('updateAvailable with no known commitsBehind still reads sensibly', () => {
    const s = status({ local: { installed: true, commitsBehind: null }, hub: { reachable: true, version: '1.4.1' }, hubRestartNeeded: false, updateAvailable: true }, IDENTITY);
    assert.equal(s.state, 'updateAvailable');
    assert.match(s.detail, /behind origin\/main/);
  });

  it('synced: reachable, no restart pending, no update available', () => {
    const s = status({ local: { installed: true }, hub: { reachable: true, version: '1.4.1', gitSha: 'abcd1234' }, hubRestartNeeded: false, updateAvailable: false }, IDENTITY);
    assert.equal(s.state, 'synced');
    assert.match(s.detail, /v1\.4\.1 \(abcd1234\)/);
  });

  it('a missing gitSha omits the parenthetical, never rendering "(undefined)" or similar', () => {
    const s = status({ local: { installed: true }, hub: { reachable: true, version: '1.4.1', gitSha: null }, hubRestartNeeded: false, updateAvailable: false }, IDENTITY);
    assert.equal(s.detail, 'Running v1.4.1.');
  });

  it('every dynamic string is passed through the caller\'s escaper, never interpolated raw', () => {
    const esc = (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const s = status({ local: { installed: true }, hub: { reachable: true, version: '<script>', gitSha: '<bad>' }, hubRestartNeeded: false, updateAvailable: false }, esc);
    assert.ok(!s.detail.includes('<script>'));
    assert.ok(!s.detail.includes('<bad>'));
    assert.match(s.detail, /&lt;script&gt;/);
    assert.match(s.detail, /&lt;bad&gt;/);
  });

  it('the unreachable "last known" path also escapes through the caller\'s escaper', () => {
    const esc = (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const s = status({ local: { installed: true, packageVersion: '<script>', gitSha: '<bad>' }, hub: { reachable: false } }, esc);
    assert.ok(!s.detail.includes('<script>'));
    assert.ok(!s.detail.includes('<bad>'));
    assert.match(s.detail, /&lt;script&gt;/);
    assert.match(s.detail, /&lt;bad&gt;/);
  });

  it('defaults to a REAL built-in HTML escaper when no esc is supplied — never identity (#3610 W1)', () => {
    const s = status({ local: { installed: true }, hub: { reachable: true, version: '<script>&"\'', gitSha: null }, hubRestartNeeded: false, updateAvailable: false });
    assert.ok(!s.detail.includes('<script>'), 'must not leak raw HTML when the caller forgets to pass esc');
    assert.match(s.detail, /&lt;script&gt;&amp;&quot;&#39;/);
  });

  it('the default escaper does not throw and still produces a usable result end to end', () => {
    assert.doesNotThrow(() => status({ local: { installed: true }, hub: { reachable: true, version: '1.0.0' }, updateAvailable: false }));
  });
});
