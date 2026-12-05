'use strict';

/*
 * AUTH-2K9D — dashboard warning for an auth config-vs-live mismatch.
 *
 * Backend (auth-identity.resolveAuthStatus) + wiring (/api/server-info) are
 * covered by test/auth-identity.test.js and test/api-auth-identity.test.js.
 * This file covers the frontend surface with source-level structural
 * assertions — same pattern as test/update-release-link.test.js and
 * test/orphan-hooks-banner.test.js (landing.js is a browser global script,
 * not a require()-able module).
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');
const { AUTH_STATUSES } = require('../lib/auth-identity');

describe('AUTH-2K9D dashboard warning surface', () => {
  let landing;
  let indexHtml;
  let css;

  before(() => {
    const root = path.resolve(__dirname, '..');
    landing = fs.readFileSync(path.join(root, 'public/landing.js'), 'utf8');
    indexHtml = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
  });

  it('index.html carries the warning chip element with a live-region role', () => {
    assert.match(indexHtml, /id="authStatusWarning"/);
    assert.match(indexHtml, /id="authStatusWarning"[^>]*role="status"/);
    // Hidden by default — only shown when a mismatch is detected.
    assert.match(indexHtml, /id="authStatusWarning"[^>]*class="[^"]*hidden/);
  });

  it('loadServerInfo renders authStatus from the poll', () => {
    assert.match(landing, /renderAuthStatus\(data\.authStatus\)/);
  });

  /** The real _authStatusWarning, lifted and run. */
  function authStatusWarning(status) {
    return new Function(`${liftDeclaration(landing, 'function _authStatusWarning(')}\nreturn _authStatusWarning;`)()(status);
  }

  /**
   * Run the real renderAuthStatus against a mini-dom chip.
   * @param {string|null} authStatus
   * @returns {{el: object, bannerCalls: Array}}
   */
  function render(authStatus) {
    const { doc, ids } = makeDocument(['authStatusWarning']);
    ids.authStatusWarning.classList.add('hidden');
    const bannerCalls = [];
    new Function('document', 'renderNoLoginBanner',
      `${liftDeclaration(landing, 'function _authStatusWarning(')}\n${liftDeclaration(landing, 'function renderAuthStatus(')}\nrenderAuthStatus(${JSON.stringify(authStatus)});`
    )(doc, (s) => bannerCalls.push(s));
    return { el: ids.authStatusWarning, bannerCalls };
  }

  it('warns on the four states that need the operator, and only those (#1420)', () => {
    const warned = [];
    for (const status of AUTH_STATUSES) {
      const msg = authStatusWarning(status);
      if (msg) warned.push(status);
    }
    assert.deepEqual(warned.sort(), ['account-required', 'fallback', 'locked', 'unreadable'].sort());
    assert.equal(authStatusWarning('open'), null, 'open must stay silent');
    assert.equal(authStatusWarning('armed'), null, 'armed must stay silent');
    // A locked install names the one recovery that works for it.
    assert.match(authStatusWarning('locked'), /reset-admin\.js --store/);
    // A fallback is temporary by design, so the chip names the way back.
    assert.match(authStatusWarning('fallback'), /gate-fallback\.js --undo/);
    // The proxy-header diagnostics are gone: nothing reads that header any more.
    assert.doesNotMatch(landing, /configured-inert|configured-no-identity|configured-bypassed|header_up X-Auth-User/);
  });

  it('every status the server can send has a decided rendering', () => {
    // A value the mapper has never heard of renders nothing, which is right for
    // `open`/`armed` and wrong for a closed state — so the enum (the gate's own
    // states) and the real mapper's actual output are checked against each
    // other. A state added to the gate turns this red until its rendering is
    // decided.
    for (const status of AUTH_STATUSES) {
      const warns = authStatusWarning(status) !== null;
      const silent = status === 'open' || status === 'armed';
      assert.equal(warns, !silent, `${status}: ${silent ? 'silent' : 'warns'}`);
    }
  });

  it('is state-driven: shows on a message, hides (clears) otherwise — no dismiss/timer', () => {
    const warning = render('locked');
    assert.equal(warning.el.classList.contains('hidden'), false);
    assert.match(warning.el.text, /reset-admin\.js/);
    assert.equal(warning.el.title, authStatusWarning('locked'));
    assert.deepEqual(warning.bannerCalls, ['locked'], 'the no-login banner is driven by the same one poll');

    const clear = render('open');
    assert.equal(clear.el.classList.contains('hidden'), true, 'a resolved state self-clears and hides');
    assert.equal(clear.el.text, '');

    // No timer-driven lifecycle on this chip (per the no-UI-timers rule): the
    // render body must not schedule its own dismissal.
    const renderBody = landing.slice(landing.indexOf('function renderAuthStatus('));
    const fnBody = renderBody.slice(0, renderBody.indexOf('\n}\n') + 2);
    assert.doesNotMatch(fnBody, /setTimeout|setInterval/);
  });

  it('style.css carries the amber warning chip rule', () => {
    assert.match(css, /\.dash-auth-warning/);
    assert.match(css, /\.dash-auth-warning\.hidden\s*\{\s*display:\s*none/);
  });
});
