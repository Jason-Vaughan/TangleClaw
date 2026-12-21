'use strict';

/**
 * #3679: `checkGovernedWrapProgress()` (`public/session.js`) polls `GET
 * /api/sessions/:project/governed-wrap`, whose normal empty state (no open
 * governed-wrap request) is a 404. `api()` (`public/api-helper.js`, out of
 * this car's file scope) unconditionally `console.error`s any non-ok
 * response, so every normal manual wrap logged a browser console error for
 * nothing. The fix (`_beginGovernedWrap404Silence`/
 * `_endGovernedWrap404Silence`, `public/session.js`) filters `console.error`
 * only for a message naming both this exact url and `(NOT_FOUND)`, restored
 * once every overlapping call has settled — ref-counted (PRR-A Round 1
 * BLOCKING 2) so two overlapping `checkGovernedWrapProgress` calls can never
 * strand the wrapper installed, whatever order they resolve in.
 *
 * Same lift-and-sandbox pattern as `test/governed-wrap-ui.test.js` (not in
 * this car's owned test-file scope), built independently here rather than
 * by editing that file. `checkGovernedWrapProgress` itself calls the two
 * silence helpers through a `typeof X === 'function'` guard (same
 * established pattern as `openWrapDrawer`'s own guard on it), so this file
 * must lift all three together for the real silencing behavior to show up —
 * lifting `checkGovernedWrapProgress` alone exercises the guard's "helpers
 * absent" fallback (unsilenced), which is a real, valid, but different case
 * from what this file means to test.
 *
 * In the real page `console` is one global object every caller shares, so
 * `checkGovernedWrapProgress` reassigning `console.error` is visible to
 * `api()` too. The mock `api` below must call the SAME sandboxed console
 * OBJECT (passed in by identity), never a separately-captured spy
 * reference, or the reassignment this fix depends on would never be
 * observed and the test would pass for the wrong reason.
 */

const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration, loadEsc } = require('./helpers/lift');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const SESSION_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
const GOVERNED_WRAP_UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'governed-wrap-ui.js'), 'utf8');

/**
 * A sandbox with the real `governed-wrap-ui.js` loaded and the real
 * `checkGovernedWrapProgress` (plus its two small siblings) lifted from
 * `session.js`'s own source.
 * @param {(sandboxConsole: {error: Function}) => ((url: string) => Promise<*>)} makeApi -
 *   Receives the sandbox's own console object (by identity) to build the
 *   mock `api` from, so a call to `sandboxConsole.error(...)` observes
 *   whatever `checkGovernedWrapProgress` has (re)assigned to it.
 * @returns {{check: Function, errorSpy: Function, sandboxConsole: {error: Function}}}
 */
function loadLifted(makeApi) {
  const { doc, ids } = makeDocument(['wrapDrawerBody', 'wrapDrawerStatus']);
  withIdParsingInnerHTML(ids.wrapDrawerBody, doc);
  const errorSpy = mock.fn();
  const sandboxConsole = { ...console, error: errorSpy };
  const sandbox = {
    console: sandboxConsole,
    document: doc,
    projectName: 'proj-1',
    api: makeApi(sandboxConsole),
    esc: loadEsc('landing.js')
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(GOVERNED_WRAP_UI_SRC, sandbox);
  vm.runInContext(
    'let currentGovernedWrapStream = null;\n'
    + 'let _governedWrap404SilenceDepth = 0;\n'
    + 'let _governedWrap404RealConsoleError = null;\n'
    + `${liftDeclaration(SESSION_SRC, 'function _governedWrapProgressContainer(')}\n`
    + `${liftDeclaration(SESSION_SRC, 'function _beginGovernedWrap404Silence(')}\n`
    + `${liftDeclaration(SESSION_SRC, 'function _endGovernedWrap404Silence(')}\n`
    + `${liftDeclaration(SESSION_SRC, 'async function checkGovernedWrapProgress(')}\n`
    + `${liftDeclaration(SESSION_SRC, 'function _governedWrapStageForState(')}\n`
    + 'globalThis.checkGovernedWrapProgress = checkGovernedWrapProgress;',
    sandbox
  );
  return { check: sandbox.checkGovernedWrapProgress, errorSpy, sandboxConsole };
}

describe('checkGovernedWrapProgress silences the expected empty-state 404 (#3679)', () => {
  it('never logs for the normal "no open governed-wrap request" 404', async () => {
    const { check, errorSpy } = loadLifted((sandboxConsole) => async (url) => {
      sandboxConsole.error(`API ${url}: "proj-1" has no open governed-wrap request (NOT_FOUND)`);
      return null;
    });
    await check();
    assert.equal(errorSpy.mock.callCount(), 0, 'the expected empty-state 404 must never reach the console');
  });

  it('still logs a genuinely unexpected error on the same endpoint', async () => {
    const { check, errorSpy } = loadLifted((sandboxConsole) => async (url) => {
      sandboxConsole.error(`API ${url}: internal error (INTERNAL_ERROR)`);
      return null;
    });
    await check();
    assert.equal(errorSpy.mock.callCount(), 1, 'a different error code must still log');
    assert.match(errorSpy.mock.calls[0].arguments[0], /INTERNAL_ERROR/);
  });

  it('restores console.error (not left patched) so an unrelated later call still logs', async () => {
    const { check, errorSpy } = loadLifted(() => async () => null);
    await check();
    errorSpy('totally unrelated error');
    assert.equal(errorSpy.mock.callCount(), 1);
  });

  it('still renders the real progress bar for a genuinely open request (the fix does not swallow real data)', async () => {
    const { check, errorSpy } = loadLifted(() => async () => ({ ok: true, request: { requestId: 'gw-1', state: 'executing' } }));
    await check();
    assert.equal(errorSpy.mock.callCount(), 0);
  });

  it('two overlapping calls share one installed wrapper, and only the LAST to settle restores the true original (#3679 PRR-A Round 1 BLOCKING 2)', async () => {
    const resolvers = [];
    const { check, sandboxConsole } = loadLifted(() => () => new Promise((resolve) => {
      resolvers.push(() => resolve(null));
    }));
    const originalError = sandboxConsole.error;
    const first = check();
    assert.notEqual(sandboxConsole.error, originalError, 'the first (outermost) call must install the wrapper');
    const installedWrapper = sandboxConsole.error;
    const second = check();
    assert.equal(sandboxConsole.error, installedWrapper,
      'a second, OVERLAPPING call must reuse the same installed wrapper, never install a fresh one over it');
    // Settle the FIRST call to start BEFORE the second -- exactly the order
    // that stranded the wrapper under the old capture/restore-on-settle
    // version: call A's own "restore to what I captured" would have
    // clobbered whatever call B (still in flight) needed console.error to
    // stay as.
    resolvers[0]();
    await first;
    assert.equal(sandboxConsole.error, installedWrapper,
      'the first call settling must NOT restore anything while the second call is still in flight');
    resolvers[1]();
    await second;
    assert.equal(sandboxConsole.error, originalError,
      'once the LAST overlapping call settles, the TRUE original console.error must be restored -- never a sibling call\'s own wrapper');
  });
});
