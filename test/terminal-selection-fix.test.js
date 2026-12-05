'use strict';

/*
 * Regression tests for the terminal remote-copy selection fix (#431).
 *
 * Bug: modern TUIs (Claude Code) enable xterm mouse tracking, so a mouse drag
 * in the web terminal is consumed by the app — it renders its own highlight
 * and copies the text on the HOST machine (pbcopy on the TC server + a tmux
 * buffer). The clipboard of the device the browser runs on never gets the
 * text, and ttyd's bundled xterm has no OSC 52 handler that could carry it.
 * On macOS there was NO working gesture: xterm's force-local-selection
 * modifier is Option(⌥)+drag, but it is gated behind
 * `macOptionClickForcesSelection`, which defaults to false (Shift+drag, the
 * non-mac equivalent, is ignored on Mac by design in xterm).
 *
 * Fix: flip `macOptionClickForcesSelection` on the xterm instance inside the
 * terminal iframe, so ⌥+drag produces a native xterm selection, which ttyd's
 * copy-on-select writes to the BROWSER's clipboard (verified live: full text
 * with spaces, over plain HTTP, while the app holds mouse capture).
 *
 * Home: the override started life in public/session.js; UI-4C7R moved it to
 * the shared public/api-helper.js (tcEnableLocalSelectionOverride), where the
 * tcWireTerminalFrame readiness pipeline applies it to EVERY terminal surface
 * (session terminal, landing Master pane, in-session Master drawer).
 *
 * api-helper.js binds its helpers to globalThis under Node (mirroring
 * test/terminal-tap-link.test.js), so the real tcEnableLocalSelectionOverride
 * runs here against fake term/doc objects instead of source-text regexes.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');

require('../public/api-helper.js');
const { tcEnableLocalSelectionOverride } = globalThis;

const sessionJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');

/**
 * A fake xterm Terminal exposing just what the override touches.
 * @param {string} [selection] - What getSelection() should return.
 * @returns {object}
 */
function makeTerm(selection) {
  return { options: {}, getSelection: () => selection || '' };
}

/**
 * A fake terminal-frame document with listener capture and an execCommand
 * recorder, optionally rejecting the copy like a browser can.
 * @param {{throwOnCopy?: boolean}} [opts]
 * @returns {object}
 */
function makeDoc(opts = {}) {
  const doc = {
    listeners: {},
    execCommands: [],
    addEventListener(type, cb) {
      (doc.listeners[type] = doc.listeners[type] || []).push(cb);
    },
    execCommand(cmd) {
      doc.execCommands.push(cmd);
      if (opts.throwOnCopy) throw new Error('clipboard refused');
    },
    fire(type, e) {
      (doc.listeners[type] || []).forEach((cb) => cb(e));
    }
  };
  return doc;
}

describe('tcEnableLocalSelectionOverride (#431)', () => {
  it('flips macOptionClickForcesSelection so ⌥+drag can bypass app mouse capture', () => {
    const term = makeTerm();
    tcEnableLocalSelectionOverride(term, makeDoc());
    assert.equal(term.options.macOptionClickForcesSelection, true);
  });

  it('on mouseup, copies when xterm holds a selection and no-ops when it does not', () => {
    const noSel = makeDoc();
    tcEnableLocalSelectionOverride(makeTerm(''), noSel);
    noSel.fire('mouseup', {});
    assert.deepEqual(noSel.execCommands, [], 'no selection -> no copy attempt');

    const withSel = makeDoc();
    tcEnableLocalSelectionOverride(makeTerm('picked text'), withSel);
    withSel.fire('mouseup', {});
    assert.deepEqual(withSel.execCommands, ['copy']);
  });

  it('registers the mouseup listener only once per document (tcCopyOnMouseUp guard)', () => {
    const doc = makeDoc();
    const term = makeTerm('x');
    tcEnableLocalSelectionOverride(term, doc);
    tcEnableLocalSelectionOverride(term, doc);
    assert.equal(doc.tcCopyOnMouseUp, true);
    doc.fire('mouseup', {});
    assert.deepEqual(doc.execCommands, ['copy'], 'one listener fired once, not twice');
  });

  it('swallows a refused clipboard write — Cmd+C remains the fallback', () => {
    const doc = makeDoc({ throwOnCopy: true });
    tcEnableLocalSelectionOverride(makeTerm('selected'), doc);
    assert.doesNotThrow(() => doc.fire('mouseup', {}));
    assert.deepEqual(doc.execCommands, ['copy']);
  });

  it('is null-safe — a missing term/doc, or a term with no options yet, is a no-op, not a throw', () => {
    assert.doesNotThrow(() => tcEnableLocalSelectionOverride(null, null));
    assert.doesNotThrow(() => tcEnableLocalSelectionOverride({}, null));
    const doc = makeDoc();
    assert.doesNotThrow(() => tcEnableLocalSelectionOverride(null, doc));
    assert.deepEqual(doc.execCommands, []);
  });

  it('is exported onto globalThis for the readiness pipeline to call', () => {
    assert.equal(typeof globalThis.tcEnableLocalSelectionOverride, 'function');
  });

  it('session.js delegates frame wiring to the shared pipeline, not its own copy', () => {
    assert.match(sessionJs, /window\.tcWireTerminalFrame\(window, frame,/);
  });
});

describe('attachMasterDrawerFrame — real execution proof, alongside the structural absence check above', () => {
  it('session.js: attachMasterDrawerFrame really invokes the shared tcWireTerminalFrame pipeline', () => {
    const calls = [];
    const stubWindow = { tcWireTerminalFrame: (...args) => calls.push(args) };
    const stubDocument = { getElementById: () => ({ dataset: {} }) };
    const stubSessionState = { config: { theme: 'dark' } };
    const loader = new Function('document', 'window', 'sessionState',
      liftDeclaration(sessionJs, 'function attachMasterDrawerFrame(') + '\nreturn attachMasterDrawerFrame;');
    const attachMasterDrawerFrame = loader(stubDocument, stubWindow, stubSessionState);
    assert.doesNotThrow(() => attachMasterDrawerFrame());
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], stubWindow);
    assert.equal(typeof calls[0][2], 'function');
  });
});
