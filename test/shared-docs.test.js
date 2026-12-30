'use strict';

/*
 * #3496: Admin Fleet (project-master-1ad424e1) accumulated 60 unread Medusa
 * messages, 59 of them shared_doc_updated broadcasts, burying the one real
 * actionable message. Two fixes, in the two files this issue names:
 *
 * 1. lib/shared-docs.js (notifyMaster, sendOne, pendingNoticeAgeMs): a hard
 *    cap of at most one unread shared_doc_updated notice per docId, ever --
 *    the stale one is withdrawn (medusa.markHandled) before a fresh one is
 *    sent past the coalescing staleness bound, rather than left stacked
 *    alongside it. Regression coverage for this half already lives in
 *    test/shared-doc-broadcast-coalesce.test.js (updated for the new
 *    withdraw-before-resend contract), cited here rather than duplicated.
 *
 * 2. lib/medusa-wake.js (the wake-nudge gate) + lib/master.js
 *    (masterWakeRecord/masterSettings): Admin-PM skips routine notices
 *    by default. Projects still opt in separately.
 *    Unit-level coverage (a hand-built masterRecord fixture) already lives
 *    in test/medusa-wake.test.js's "#2402 reply-guidance override and
 *    non-actionable-notice suppression" describe block; this file adds the
 *    one thing that coverage does not reach: the REAL config-to-record
 *    plumbing (store.config -> master.masterSettings -> master.masterWakeRecord),
 *    not a fixture standing in for it.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const master = require('../lib/master');

describe('lib/master — masterWakeRecord carries suppressNonActionableWakes end to end (#3496)', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-shared-docs-master-'));
    store._setBasePath(tmpDir);
    store.init();
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** A tmux stub reporting the Master's pane as live, for masterWakeRecord's own probe. */
  const LIVE_TMUX = { probeSession: () => ({ answered: true, live: true }) };

  it('defaults to true through the real config -> masterSettings -> masterWakeRecord chain', () => {
    const config = store.config.load();
    delete config.master;
    store.config.save(config);
    const record = master.masterWakeRecord({ tmuxLib: LIVE_TMUX, config: store.config.load() });
    assert.equal(record.suppressNonActionableWakes, true);
    assert.equal(record.medusaWake, false, 'a quiet default must not enable wakes');
  });

  for (const value of [false, true]) {
    it(`carries a saved preference of ${value} through the real wake record`, () => {
      const config = store.config.load();
      config.master = { ...(config.master || {}), suppressNonActionableWakes: value };
      store.config.save(config);
      const record = master.masterWakeRecord({ tmuxLib: LIVE_TMUX, config: store.config.load() });
      assert.equal(record.suppressNonActionableWakes, value);
    });
  }

  it('a non-boolean stored value defaults safely to false, same as every other masterSettings boolean', () => {
    const config = store.config.load();
    config.master = { ...(config.master || {}), suppressNonActionableWakes: 'yes' };
    store.config.save(config);
    const record = master.masterWakeRecord({ tmuxLib: LIVE_TMUX, config: store.config.load() });
    assert.equal(record.suppressNonActionableWakes, false);
  });
});
