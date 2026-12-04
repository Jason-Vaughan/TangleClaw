'use strict';

/**
 * Shared test-only sandbox for the test/sessions-*.test.js files split out of
 * the former test/sessions.test.js monolith (#3491): a temp-dir-backed store
 * plus the real-tmux guard every block under it needs.
 *
 * `launchSession` calls `tmux.createSession` UNCONDITIONALLY (`lib/sessions.js`),
 * so a block that stubs only `hasSession` still spawns a real engine process
 * that outlives the run (#902) unless the real `createSession` is made
 * unreachable first. See test/_tmux-guard.js for the guard itself.
 */

const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../../lib/store');
const { installTmuxGuard, removeTmuxGuard, reapFixtureSessions } = require('../_tmux-guard');

/**
 * Install the before()/after() pair every split file needs, and return a
 * mutable object whose `projectsDir` is set once `before()` has run (read it
 * from inside an `it()`/nested `describe()`, never at module-evaluation time).
 * @param {string[]} [fixtureSessionNames] - Real tmux session names this
 *   file's tests might create, reaped and asserted-clean in `after()`. Safe
 *   to over-list: reaping a name nothing created is a no-op.
 * @param {object} [opts]
 * @param {boolean} [opts.seedPrimeTestProject] - Create the 'prime-test'
 *   project before any test runs. In the pre-split monolith, `generatePrimePrompt`'s
 *   own `before()` created this project once, and every sibling describe that
 *   ran later in the same file/store implicitly relied on it still being there
 *   (#3491 split exposed this — `getSessionStatus`/`injectCommand`/`peek`/
 *   `triggerWrap`/`killSession`/the wrap-lifecycle and silent-prime describes
 *   all read it by name). Each split file that needs it now seeds its own
 *   copy here instead of depending on another file's test having run first.
 * @returns {{tmpDir: (string|null), projectsDir: (string|null)}}
 */
function installSessionsSandbox(fixtureSessionNames = ['orphan-test', 'stale-wrap', 'prime-test'], opts = {}) {
  const state = { tmpDir: null, projectsDir: null };

  before(() => {
    installTmuxGuard();

    state.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sessions-'));
    store._setBasePath(state.tmpDir);
    store.init();

    state.projectsDir = path.join(state.tmpDir, 'projects');
    fs.mkdirSync(state.projectsDir, { recursive: true });

    const config = store.config.load();
    config.projectsDir = state.projectsDir;
    store.config.save(config);

    if (opts.seedPrimeTestProject) {
      const projDir = path.join(state.projectsDir, 'prime-test');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({ name: 'prime-test', path: projDir, engine: 'claude' });
    }
  });

  after(() => {
    store.close();
    // Reap before the temp root goes: a session whose cwd has been deleted is
    // the exact broken state #902 reported, so order matters here.
    removeTmuxGuard();
    const leaked = reapFixtureSessions(fixtureSessionNames);
    fs.rmSync(state.tmpDir, { recursive: true, force: true });
    assert.deepEqual(leaked, [], `test suite leaked tmux sessions: ${leaked.join(', ')}`);
  });

  return state;
}

module.exports = { installSessionsSandbox };
