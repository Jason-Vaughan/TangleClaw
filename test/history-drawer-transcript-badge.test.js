'use strict';

/*
 * #2881 (#2074 Slice 3): public/history-drawer.js#openHistorySession calls
 * public/session-history-ui.js#transcriptSourceBadge and includes its result
 * in the rendered detail.
 *
 * openHistorySession is lifted and run in a vm context (same convention as
 * test/governed-wrap-ui.test.js, and test/history-drawer-uploads.test.js's
 * sibling conversion for this same function) against the real `esc` from
 * landing.js and the real `transcriptSourceBadge` from session-history-ui.js,
 * so these assertions read the actual rendered HTML rather than source text.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration, loadEsc, loadJsArg } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

describe('history drawer -- transcript provenance badge (#2881)', () => {
  let drawerJs;
  let badgeJs;
  let serverJs;

  before(() => {
    drawerJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'history-drawer.js'), 'utf8');
    badgeJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'session-history-ui.js'), 'utf8');
    serverJs = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  });

  /**
   * Run the real `openHistorySession` in a vm sandbox against a fake drill-down
   * payload, with `transcriptSourceBadge` either the real session-history-ui.js
   * function or absent (an unupgraded worker).
   * @param {object} data - What the fake `api()` resolves to.
   * @param {{withBadge?: boolean}} [opts]
   * @returns {string} `historyDrill`'s resulting innerHTML.
   */
  async function renderDrill(data, { withBadge = true } = {}) {
    const { doc, ids } = makeDocument(['historyDrill', 'historySearchInput']);
    ids.historySearchInput.value = '';
    ids.historyDrill.scrollIntoView = () => {};
    doc.querySelectorAll = (sel) => doc.body.querySelectorAll(sel);
    const sandbox = {
      console,
      document: doc,
      api: async () => data,
      esc: loadEsc('landing.js'),
      jsArg: loadJsArg('landing.js')
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    let src = "let historyTarget = 'proj-1';\n"
      + `${liftDeclaration(drawerJs, 'function safeSid(')}\n`
      + `${liftDeclaration(drawerJs, 'function highlight(')}\n`;
    if (withBadge) {
      src += `${liftDeclaration(badgeJs, 'function transcriptSourceBadge(')}\n`;
    }
    src += `${liftDeclaration(drawerJs, 'async function openHistorySession(')}\n`
      + 'globalThis.openHistorySession = openHistorySession;';
    vm.runInContext(src, sandbox);
    await sandbox.openHistorySession('sess-1');
    return ids.historyDrill.innerHTML;
  }

  it('guards the call the same way every other optional cross-file panel call in this codebase does', async () => {
    // A worker that has not yet learned session-history-ui.js (transcriptSourceBadge
    // undefined in its context) must degrade to no badge, never a ReferenceError.
    const html = await renderDrill(
      { transcript: { captured: true, source: 'live-pane-capture', harness: 'claude' } },
      { withBadge: false }
    );
    assert.doesNotMatch(html, /badge-git/, 'no badge function available -> no badge rendered');
  });

  it('openHistorySession calls transcriptSourceBadge and renders its result into transcriptHtml', async () => {
    const html = await renderDrill({
      transcript: { captured: true, source: 'live-pane-capture', harness: 'claude', capturedAt: '2026-01-02' }
    });
    assert.match(html, /badge-git/, 'the badge must actually render into the drill-down HTML');
    assert.match(html, /live-capture/);

    // The badge only applies in the "transcript exists" branch — a session
    // with no transcript at all must render no badge (nothing to attribute).
    const noTranscript = await renderDrill({ transcript: null });
    assert.doesNotMatch(noTranscript, /badge-git/);
    assert.match(noTranscript, /No transcript captured for this session\./);
  });

  it('maps the server\'s own `harness` field name to the badge function\'s `engine` parameter', async () => {
    // The producer side: server.js's _publicTranscriptMeta names it `harness`
    // (kept for backward compat with the pre-#2881 response shape).
    assert.match(serverJs, /harness:\s*result\.engine/, 'server.js must still name the field harness');
    // The consumer side (session-history-ui.js) reads `.engine`, never `.harness` --
    // derived from its own real source, not re-typed here.
    assert.match(badgeJs, /transcript\.engine\b/, 'transcriptSourceBadge must read .engine');
    assert.doesNotMatch(badgeJs, /transcript\.harness\b/, 'transcriptSourceBadge has no reason to read .harness directly');

    // End-to-end: a drill-down payload naming the engine `harness` (the wire
    // field) must surface that exact engine name inside the rendered badge
    // title — proving the rename is bridged at the real call site, not just
    // present in both files' source independently.
    const html = await renderDrill({
      transcript: { captured: true, source: 'native-log-backfill', harness: 'codex-cli', backfilledAt: '2026-02-01' }
    });
    assert.match(html, /codex-cli/, 'the harness field\'s value must reach the badge as its engine');
  });

  it('transcriptSourceBadge is loaded on index.html before history-drawer.js, which calls it', () => {
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    // The actual <script> TAGS, not a bare filename substring -- a comment
    // mentioning "history-drawer.js" earlier in the file (as this very
    // wiring's own comment does) would otherwise give a false match.
    const badgeScriptIdx = indexHtml.indexOf('<script src="/session-history-ui.js">');
    const drawerScriptIdx = indexHtml.indexOf('<script src="/history-drawer.js">');
    assert.ok(badgeScriptIdx !== -1 && drawerScriptIdx !== -1, 'both scripts must be loaded on index.html');
    assert.ok(badgeScriptIdx < drawerScriptIdx, 'session-history-ui.js must load before history-drawer.js');
  });
});
