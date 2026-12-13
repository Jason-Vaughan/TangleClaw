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
   * Run the real function in a fresh vm context.
   * @param {object|null} data
   * @param {(s: string) => string} [esc] - Defaults to identity.
   * @returns {{state: string, headline: string, detail: string}}
   */
  function status(data, esc) {
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(liftDeclaration(BEACON_SRC, 'function tcMedusaHubStatus('), ctx);
    return ctx.tcMedusaHubStatus(data, esc || ((s) => s));
  }

  it('uninstalled: no data at all, or data with no hub field', () => {
    for (const data of [null, undefined, {}, { updateAvailable: false }]) {
      const s = status(data);
      assert.equal(s.state, 'uninstalled', JSON.stringify(data));
      assert.match(s.detail, /no medusa hub checkout was found/i);
    }
  });

  it('unreachable: hub present but reachable: false, naming the last known version', () => {
    const s = status({ hub: { reachable: false, version: '1.4.1', gitSha: 'abcd1234' } });
    assert.equal(s.state, 'unreachable');
    assert.match(s.detail, /v1\.4\.1 \(abcd1234\)/);
    assert.match(s.detail, /did not answer/);
  });

  it('hubRestartNeeded: reachable, flagged for restart, takes priority over updateAvailable', () => {
    const s = status({
      hub: { reachable: true, version: '1.4.1', gitSha: 'abcd1234' },
      hubRestartNeeded: true,
      updateAvailable: true,
      local: { commitsBehind: 3 }
    });
    assert.equal(s.state, 'hubRestartNeeded');
    assert.match(s.detail, /v1\.4\.1 \(abcd1234\)/);
    assert.match(s.detail, /has not restarted/);
  });

  it('updateAvailable: reachable, not restart-pending, names the commits-behind count when known', () => {
    const s = status({
      hub: { reachable: true, version: '1.4.1', gitSha: 'abcd1234' },
      hubRestartNeeded: false,
      updateAvailable: true,
      local: { commitsBehind: 3 }
    });
    assert.equal(s.state, 'updateAvailable');
    assert.match(s.detail, /3 commits behind origin\/main/);
  });

  it('updateAvailable with no known commitsBehind still reads sensibly', () => {
    const s = status({ hub: { reachable: true, version: '1.4.1' }, hubRestartNeeded: false, updateAvailable: true });
    assert.equal(s.state, 'updateAvailable');
    assert.match(s.detail, /behind origin\/main/);
  });

  it('synced: reachable, no restart pending, no update available', () => {
    const s = status({ hub: { reachable: true, version: '1.4.1', gitSha: 'abcd1234' }, hubRestartNeeded: false, updateAvailable: false });
    assert.equal(s.state, 'synced');
    assert.match(s.detail, /v1\.4\.1 \(abcd1234\)/);
  });

  it('a missing gitSha omits the parenthetical, never rendering "(undefined)" or similar', () => {
    const s = status({ hub: { reachable: true, version: '1.4.1' }, hubRestartNeeded: false, updateAvailable: false });
    assert.equal(s.detail, 'Running v1.4.1.');
  });

  it('every dynamic string is passed through the caller\'s escaper, never interpolated raw', () => {
    const esc = (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const s = status({ hub: { reachable: true, version: '<script>', gitSha: '<bad>' }, hubRestartNeeded: false, updateAvailable: false }, esc);
    assert.ok(!s.detail.includes('<script>'));
    assert.ok(!s.detail.includes('<bad>'));
    assert.match(s.detail, /&lt;script&gt;/);
    assert.match(s.detail, /&lt;bad&gt;/);
  });

  it('defaults to identity when no escaper is supplied, rather than throwing', () => {
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(liftDeclaration(BEACON_SRC, 'function tcMedusaHubStatus('), ctx);
    assert.doesNotThrow(() => ctx.tcMedusaHubStatus({ hub: { reachable: true, version: '1.0.0' }, updateAvailable: false }));
  });
});
