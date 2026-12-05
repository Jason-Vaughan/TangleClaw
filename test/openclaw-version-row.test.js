'use strict';

/*
 * Frontend regression tests for #306 — the OpenClaw Version row in the
 * connection detail list (public/ui.js renderOpenclawConnections) is now
 * ALWAYS rendered, not gated behind `conn.instanceDir`.
 *
 * Before #306 the entire `Version` label+value was wrapped in
 * `${conn.instanceDir ? ... : ''}`, so a connection without an Instance Dir
 * showed no Version row at all — making the #296 version-display feature look
 * absent. Now the label is unconditional; only the *value* branches:
 *   - instanceDir set   → async-fetched `ocVer-<id>` value (current behavior)
 *   - instanceDir unset → muted "Set Instance Dir to enable" hint
 *
 * renderOpenclawConnections() is lifted (test/helpers/lift.js) and run
 * against a fake `state`/`api` and the real `esc`/`jsArg` from landing.js, so
 * these assertions read the actual rendered HTML and the real async-fetch
 * loop's effect, not source text. The CSS declaration (test 5) has no
 * executable behavior to run, so it stays a direct stylesheet check.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration, loadEsc, loadJsArg } = require('./helpers/lift');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

describe('OpenClaw connection detail — Version row always renders (#306)', () => {
  let src;
  let css;

  before(() => {
    src = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
    css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  });

  /**
   * Run the real renderOpenclawConnections() and return the panel + the
   * recorded `/version` fetch calls it made.
   * @param {object} connOverrides
   * @param {{openclawOpen?: boolean, apiResult?: object|null}} [opts]
   * @returns {Promise<{html: string, el: object|null, apiCalls: string[]}>}
   */
  async function renderCard(connOverrides, { openclawOpen = true, apiResult = { version: '1.2.3' } } = {}) {
    const { doc, ids } = makeDocument(['openclawPanel']);
    withIdParsingInnerHTML(ids.openclawPanel, doc);
    const apiCalls = [];
    const state = {
      openclawConnections: [Object.assign({
        id: 'c1', name: 'prod', host: 'h', port: 22, sshUser: 'u',
        sshKeyPath: '~/.ssh/id', cliCommand: 'openclaw-cli', localPort: 4100,
        bridgePort: null, instanceDir: null
      }, connOverrides)],
      openclawItemsOpen: {},
      openclawTunnelStatus: {},
      openclawOpen
    };
    const api = (url) => { apiCalls.push(url); return Promise.resolve(apiResult); };
    new Function('document', 'state', 'esc', 'jsArg', 'api',
      `${liftDeclaration(src, 'function renderOpenclawConnections(')}\nrenderOpenclawConnections();`
    )(doc, state, loadEsc('landing.js'), loadJsArg('landing.js'), api);
    await new Promise((r) => setImmediate(r)); // let the version-fetch .then() settle
    return { html: ids.openclawPanel.innerHTML, el: doc.getElementById('ocVer-c1'), apiCalls };
  }

  it('renders the Version label unconditionally, even with no instanceDir', async () => {
    // THE MUTATION THIS CATCHES: re-gate the label behind conn.instanceDir
    // (the pre-#306 bug) — the label itself must survive either branch.
    const { html: withDir } = await renderCard({ instanceDir: '/srv/oc' });
    const { html: withoutDir } = await renderCard({ instanceDir: null });
    for (const html of [withDir, withoutDir]) {
      assert.match(html, /<span class="oc-detail-label">Version<\/span>/);
    }
  });

  it('async-fetches and fills the version on the instanceDir-set branch', async () => {
    const { html, el, apiCalls } = await renderCard(
      { instanceDir: '/srv/oc' }, { apiResult: { version: '9.9.9' } }
    );
    assert.match(html, /OpenClaw instance image tag \(\/srv\/oc\/\.env\)/, 'tooltip names the instance .env');
    assert.deepEqual(apiCalls, ['/api/openclaw/connections/c1/version']);
    assert.ok(el, 'the ocVer-<id> element must exist to be populated');
    assert.equal(el.text, '9.9.9', 'a successful fetch fills in the real version');
  });

  it('falls back to "unknown" (+ the error as a tooltip) when the version fetch fails to resolve one', async () => {
    const { el } = await renderCard({ instanceDir: '/srv/oc' }, { apiResult: { error: 'SSH timed out' } });
    assert.equal(el.text, 'unknown');
    assert.equal(el.title, 'SSH timed out');
  });

  it('shows a muted, actionable hint when instanceDir is unset, and never fetches for it', async () => {
    const { html, apiCalls } = await renderCard({ instanceDir: null });
    assert.match(html, /oc-detail-value oc-detail-muted/);
    assert.match(html, /Set Instance Dir to enable/);
    assert.match(html, /Set this connection's Instance Dir.*to read its OpenClaw image tag over SSH/);
    assert.deepEqual(apiCalls, [], 'no instanceDir -> nothing fetchable -> no SSH probe');
  });

  it('never probes while the OpenClaw panel is closed, even for a connection with an instanceDir', async () => {
    const { apiCalls } = await renderCard({ instanceDir: '/srv/oc' }, { openclawOpen: false });
    assert.deepEqual(apiCalls, [], 'a closed panel must not hold a browser connection open for an offline host');
  });

  it('defines the .oc-detail-muted style used by the hint', () => {
    assert.match(css, /\.oc-detail-value\.oc-detail-muted\s*\{[^}]*var\(--text-muted\)/);
  });
});
