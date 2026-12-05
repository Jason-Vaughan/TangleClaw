'use strict';

/**
 * The history drawer's half of the honest uploads empty-state (#889).
 *
 * `public/session.js`'s half is pinned in `test/upload-modal-frontend.test.js`;
 * this is the sibling surface, and it reads a DIFFERENT set of field names —
 * `GET /api/continuity/:project/sessions/:sid` prefixes them (`uploadsUnreadable`)
 * because that payload carries several other things that could be unreadable.
 * Two names for one concept is exactly where a consumer drifts from its
 * producer, which is the defect the badge in the other file demonstrates: it
 * branched on `u.secretMatches`, a field the payload has never carried, and
 * rendered for nobody while every test passed.
 *
 * So both halves are DERIVED. The field names come from `server.js`'s own route
 * body rather than from literals typed here, so renaming one side without the
 * other reddens this rather than silently disconnecting the surface.
 *
 * `public/history-drawer.js`'s `openHistorySession` is lifted and run in a
 * `vm` context (same convention as test/governed-wrap-ui.test.js) against the
 * real `esc`/`jsArg` from landing.js and a mini-dom `historyDrill` element, so
 * the rendered HTML these assertions read is the actual OUTPUT of calling the
 * real function with real data — not its source text.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration, loadEsc, loadJsArg } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

describe('history drawer — a session whose uploads could not be read (#889)', () => {
  let js;
  let server;

  before(() => {
    js = fs.readFileSync(path.join(__dirname, '..', 'public', 'history-drawer.js'), 'utf8');
    server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  });

  it('reads exactly the field names the drill-down route emits', () => {
    // The producer side: the keys server.js actually puts on the drill-down
    // body. Derived, so a rename on the server reddens this test rather than
    // quietly disconnecting the drawer from its own payload.
    const emitted = [...server.matchAll(/^\s{4}(uploadsUnreadable\w*):/gm)].map((m) => m[1]);
    assert.ok(emitted.length >= 2,
      `the drill-down route must emit the unreadable fields (found ${emitted.join(', ') || 'none'})`);
    assert.ok(emitted.includes('uploadsUnreadable'), 'the reason itself is emitted');

    // The consumer must read the reason and the remedy. It deliberately does NOT
    // read the code — same as the upload modal, which leaves the machine-readable
    // classification to API consumers.
    for (const field of ['uploadsUnreadable', 'uploadsUnreadableHint']) {
      assert.ok(emitted.includes(field), `producer emits ${field}`);
      assert.ok(js.includes(`data.${field}`), `the drawer must read data.${field}`);
    }
  });

  /**
   * Run the real `openHistorySession` in a vm sandbox against a fake
   * `api()` drill-down payload, and return the real HTML it produced.
   * @param {object} data - What the fake `api()` resolves to.
   * @returns {string} `historyDrill`'s resulting innerHTML.
   */
  async function renderDrill(data) {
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
    vm.runInContext(
      "let historyTarget = 'proj-1';\n"
      + `${liftDeclaration(js, 'function safeSid(')}\n`
      + `${liftDeclaration(js, 'function highlight(')}\n`
      + `${liftDeclaration(js, 'async function openHistorySession(')}\n`
      + 'globalThis.openHistorySession = openHistorySession;',
      sandbox
    );
    await sandbox.openHistorySession('sess-1');
    return ids.historyDrill.innerHTML;
  }

  it('renders the Uploads section for a refusal even when the filtered list is empty', async () => {
    // THE MUTATION THIS CATCHES: gate the section on `uploads.length` alone. A
    // session whose uploads directory refused to be read then renders no Uploads
    // section at all — indistinguishable from a session that never had any,
    // which is the lie this change exists to remove.
    const withRefusal = await renderDrill({ uploads: [], uploadsUnreadable: 'EACCES' });
    assert.match(withRefusal, /Uploads \(0\)/, 'the section must render even with zero uploads');

    const neither = await renderDrill({ uploads: [] });
    assert.doesNotMatch(neither, /Uploads \(/, 'no uploads and no refusal renders no section at all');
  });

  it('claims only what the payload supports — the project may be incomplete, not this session', async () => {
    // `listUploads` walks the legacy pile and every session directory and reports
    // the FIRST refusal it met, so the directory that refused may belong to a
    // different session and this session's list may be complete. A sentence
    // naming THIS session would be more useful and sometimes false.
    const html = await renderDrill({ uploads: [], uploadsUnreadable: 'EACCES: permission denied' });
    assert.match(html, /Some of this project's uploads/,
      'the sentence must be about the project, which is what the payload knows');
    assert.ok(!/could not read this session/i.test(html),
      'claiming this session refused is a stronger fact than listUploads reports');
  });

  it('escapes both interpolated values — they carry a filesystem message', async () => {
    const html = await renderDrill({
      uploads: [],
      uploadsUnreadable: '<script>alert(1)</script>',
      uploadsUnreadableHint: 'retry & check <perms>'
    });
    assert.ok(!html.includes('<script>alert(1)</script>'), 'the raw reason must be escaped, not injected verbatim');
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /retry &amp; check &lt;perms&gt;/);
  });

  it('lists real uploads by name/path once the directory IS readable', async () => {
    const html = await renderDrill({ uploads: [{ name: 'photo.png' }, { path: '/legacy/note.txt' }] });
    assert.match(html, /Uploads \(2\)/);
    assert.match(html, /photo\.png/);
    assert.match(html, /note\.txt/);
  });
});
