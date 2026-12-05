'use strict';

/*
 * #491 (backlog OUI-4T9M) — the OpenClaw connection card's detail grid gains
 * a Bridge Port row, rendered ONLY when the connection has a bridge port set.
 *
 * Surfaced by the VRF-489-bridge-auto operator smoke test: a #490
 * auto-allocated bridge port was invisible on the card (Edit-modal-only), so
 * the operator couldn't tell whether allocation had worked. Non-ClawBridge
 * connections (bridgePort null, the #160 default) must stay clean — no row.
 *
 * ui.js's renderOpenclawConnections() builds the card via innerHTML, so it is
 * lifted (test/helpers/lift.js) and run against a fake `state` + the real
 * `esc`/`jsArg` from landing.js — these assertions read the actual rendered
 * HTML, not the function's source text.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration, loadEsc, loadJsArg } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

describe('OpenClaw connection card — conditional Bridge Port row (#491)', () => {
  let src;

  before(() => {
    const pub = path.join(__dirname, '..', 'public');
    src = fs.readFileSync(path.join(pub, 'ui.js'), 'utf8');
  });

  /**
   * Run the real renderOpenclawConnections() against one fake connection and
   * return the panel's resulting innerHTML.
   * @param {object} connOverrides
   * @returns {string}
   */
  function renderCard(connOverrides) {
    const { doc, ids } = makeDocument(['openclawPanel']);
    const state = {
      openclawConnections: [Object.assign({
        id: 'c1', name: 'prod', host: 'h', port: 22, sshUser: 'u',
        sshKeyPath: '~/.ssh/id', cliCommand: 'openclaw-cli', localPort: 4100,
        bridgePort: null, instanceDir: null
      }, connOverrides)],
      openclawItemsOpen: {},
      openclawTunnelStatus: {}
    };
    new Function('document', 'state', 'esc', 'jsArg',
      `${liftDeclaration(src, 'function renderOpenclawConnections(')}\nrenderOpenclawConnections();`
    )(doc, state, loadEsc('landing.js'), loadJsArg('landing.js'));
    return ids.openclawPanel.innerHTML;
  }

  it('renders a Bridge Port row gated on conn.bridgePort', () => {
    // The whole label+value pair is inside the conditional — a bridge-less
    // connection renders no row at all (not an empty value).
    const withBridge = renderCard({ bridgePort: 5055 });
    assert.match(withBridge, /<span class="oc-detail-label">Bridge Port<\/span>/);
    assert.match(withBridge, /<span class="oc-detail-value"[^>]*>5055<\/span>/);

    const noBridge = renderCard({ bridgePort: null });
    assert.doesNotMatch(noBridge, /Bridge Port/, 'no row at all when bridgePort is unset');
  });

  it('places the row inside the card detail grid, after Local Port, before Version', () => {
    const html = renderCard({ bridgePort: 5055 });
    const local = html.indexOf('Local Port');
    const bridge = html.indexOf('Bridge Port');
    const version = html.indexOf('Version');
    assert.ok(local !== -1 && bridge !== -1 && version !== -1, 'all three rows exist');
    assert.ok(local < bridge && bridge < version,
      'Bridge Port row sits between Local Port and Version in the detail grid');
  });

  it('the row carries an explanatory tooltip', () => {
    const html = renderCard({ bridgePort: 5055 });
    assert.match(html, /<span class="oc-detail-value" title="ClawBridge port[^"]*">5055<\/span>/);
  });
});
