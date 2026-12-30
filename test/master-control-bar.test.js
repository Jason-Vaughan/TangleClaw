'use strict';

/*
 * #768 chunk 2 — the Master control bar.
 *
 * From inside a session there was no route to the Master's settings at all, and
 * the dashboard's status row carried a gear the drawer's did not. The bar is
 * the session banner's control set, rendered by ONE component into both
 * surfaces.
 *
 * The property worth guarding is not "a bar exists" — it is that there is only
 * ONE of it. A hand-written second row is identical on the day it is written
 * and drifted by the third restyle, and every screenshot-style assertion passes
 * throughout. So these tests pin single-sourcing, not appearance.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { spawnSync } = require('node:child_process');
const loadApiHelperGlobals = require('./_api-helper-globals');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
// Slices here are brace-matched, never a fixed-size window or a cut to the next
// `\n}\n`: both cheaper forms landed in the wrong region in this file (the cut
// matched a shorter function's close, the window started at a comment) and
// neither failed loudly.
const { liftDeclaration } = require('./helpers/lift');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const INDEX = read('index.html');
const SESSION_HTML = read('session.html');
const UI = read('ui.js');
const SESSION_JS = read('session.js');
const SW = read('sw.js');

const G = loadApiHelperGlobals();
// `vm.createContext`'s sandbox has no `Blob`/`File` of its own (they're not
// among the handful `_api-helper-globals.js` copies in) — added here, in
// THIS file only, rather than to that shared helper every other test using
// it also loads, so `_tcNormalizeAttachmentFilename`'s real-File-vs-mock
// branch (#3218 R4) is actually exercised rather than silently always
// falling through to the mock path.
G.Blob = Blob;
G.File = File;
// The server's own emitted degradation codes, read as TEXT. Requiring
// `lib/master.js` here would pull the store and its SQLite handle into a
// frontend test file; the codes are string literals, so reading them is honest
// and the assertion is about the two staying in step.
const master = {
  readMasterGuardPostureSource: fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'master.js'), 'utf8')
};

describe('#768 one implementation, two surfaces', () => {
  it('neither page declares the controls itself', () => {
    // The regression this exists to prevent: someone adds "just a status dot"
    // straight into a page and the two bars begin to diverge. Both pages carry
    // a mount root and nothing else.
    assert.match(INDEX, /id="masterPanelBar"/);
    assert.match(SESSION_HTML, /id="masterDrawerBar"/);
    for (const [name, html] of [['index.html', INDEX], ['session.html', SESSION_HTML]]) {
      assert.doesNotMatch(html, /id="master(Panel|Drawer)(Dot|StatusText|RetryBtn|SettingsBtn)"/,
        `${name} must not re-declare a control the shared bar owns`);
    }
  });

  it('both pages construct the same factory', () => {
    assert.match(UI, /window\.tcCreateMasterControlBar\(/,
      'the dashboard must mount the shared bar');
    assert.match(SESSION_JS, /window\.tcCreateMasterControlBar\(/,
      'the session page must mount the same one');
  });

  it('a change to the component reaches both surfaces', () => {
    // The Done-when criterion, expressed as behaviour rather than as a promise:
    // render both surfaces from the same function and assert they differ ONLY by
    // the id prefix and the label. If a page ever grows its own copy, the two
    // stop being substitutable and this fails.
    const panel = G.tcMasterControlBarMarkup('masterPanel', { title: 'X' });
    const drawer = G.tcMasterControlBarMarkup('masterDrawer', { title: 'X' });
    assert.equal(panel.replace(/masterPanel/g, 'P'), drawer.replace(/masterDrawer/g, 'P'),
      'the two surfaces must be the same markup modulo their id prefix');
  });

  it('every control id is prefixed, so the two surfaces cannot collide', () => {
    // Both bars can exist in one document — the session page has the drawer, and
    // nothing stops a future surface. An unprefixed id would mean
    // getElementById returning the one the operator cannot see, which presents
    // as "the control does nothing".
    const drawer = G.tcMasterControlBarMarkup('masterDrawer', {});
    const ids = [...drawer.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(ids.length >= 8, `expected a real control set, got ${ids.length}`);
    const unprefixed = ids.filter((id) => !id.startsWith('masterDrawer'));
    assert.deepEqual(unprefixed, [], 'every id the bar emits must carry its surface prefix');
  });

  it('does not collide with the host session banner\'s own controls', () => {
    // The drawer renders on the SAME page as the session banner, which already
    // owns uploadBtn / wrapBtn / killBtn / settingsBtn. A bare `uploadBtn` here
    // would silently retarget the session's own Upload.
    const drawer = G.tcMasterControlBarMarkup('masterDrawer', {});
    for (const id of ['uploadBtn', 'wrapBtn', 'killBtn', 'settingsBtn', 'medusaControl']) {
      assert.doesNotMatch(drawer, new RegExp(`id="${id}"`),
        `${id} belongs to the host session banner — the bar must not claim it`);
    }
  });
});

describe('#768 controls with no backend are absent WITH a reason', () => {
  it('names a reason for each control that has no route — EMPTY now (#3137)', () => {
    // `access` left this list in #755 chunk 3, `kill` in #968, `medusa` in #996 —
    // each removal was the assertion that a shipped backend took its control's
    // pending treatment WITH it, rather than leaving a reason beside a working
    // button. `upload` and `wrap` are the same move: `POST /api/master/attachments`
    // and `POST /api/master/wrap` now exist (#3137), so the table is empty.
    assert.deepEqual(Object.keys(G.tcMasterPendingReasons).sort(), []);
  });

  it('Upload and Wrap are no longer pending-disabled', () => {
    // The flip side of #755/#741's rule: once a control has a backend, it must
    // NOT still carry the pending treatment — that would be a reason rendered
    // beside a working control, which is its own falsehood (the same check
    // `access`/`kill`/`medusa` passed when THEIR backends landed).
    const bar = G.tcMasterControlBarMarkup('masterPanel', {});
    for (const key of ['Upload', 'Wrap']) {
      const m = new RegExp(`<button[^>]*id="masterPanel${key}Btn"[^>]*>`).exec(bar);
      assert.ok(m, `${key} must render`);
      assert.doesNotMatch(m[0], /\sdisabled(?=[\s>])/, `${key} must be pressable`);
      assert.doesNotMatch(m[0], /aria-disabled="true"/, `${key} must not claim to assistive tech that it is inert`);
      assert.doesNotMatch(m[0], /master-bar-pending/, `${key} must not carry the pending treatment`);
    }
    assert.doesNotMatch(bar, /masterPanelUploadWhy|masterPanelWrapWhy/,
      'no pending-reason description elements should remain for either control');
  });
});

describe('#768 the bar behaves', () => {
  /** @returns {{doc: object, ids: object, bar: object, opened: number[]}} */
  function mounted(prefix) {
    const { doc, ids } = makeDocument([prefix + 'Bar']);
    // The mini-DOM does not parse markup by default, deliberately. This is the
    // narrowest stand-in that lets a component which BUILDS its own DOM be
    // mounted and driven, rather than asserting on its source.
    withIdParsingInnerHTML(ids[prefix + 'Bar'], doc);
    const opened = [];
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: prefix + 'Bar', prefix, title: 'M',
      onOpenSettings: () => opened.push(1)
    });
    return { doc, ids, bar, opened };
  }

  it('keeps the blocked wake separate from the listener and clears it on a missing status', () => {
    for (const prefix of ['masterPanel', 'masterDrawer']) {
      const { bar, doc, ids } = mounted(prefix);
      doc.body.insertBefore = (el) => { doc.body.appendChild(el); doc._register(el); };
      bar.mount();
      const at = Date.now();
      bar.setMedusa({ state: 'listening', unread: 1, enabled: true, wakeBlock: {
        reason: 'unconfirmed', since: new Date(at - 90000).toISOString(), observedAt: new Date(at).toISOString()
      } });
      const notice = ids[prefix + 'WakeBlock'];
      assert.equal(notice.getAttribute('role'), 'status');
      assert.match(notice.textContent, /could not be confirmed ready/);
      assert.equal(bar.medusa.state.state, 'listening');
      bar.setMedusa(null);
      assert.equal(notice.hidden, true);
    }
  });

  it('mount is idempotent — a second mount does not double-bind', () => {
    // Asserted by MOUNTING TWICE, never by matching the source: a regex for the
    // guard passes whether or not the second mount is inert.
    const { doc, bar, opened } = mounted('masterPanel');
    bar.mount();
    bar.mount();
    doc.getElementById('masterPanelSettingsBtn').dispatch('click');
    assert.equal(opened.length, 1, 'the gear must fire once, not once per mount');
  });

  it('Retry actually fires its handler', () => {
    // Behavioural, because the source-regex version of this passes whether or
    // not `mount()` still binds the button — which is exactly the shape this
    // repo's `feedback_measure_against_the_real_shape` learning warns about.
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const fired = [];
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: 'masterPanelBar', prefix: 'masterPanel', onRetry: () => fired.push(1)
    });
    bar.mount();
    doc.getElementById('masterPanelRetryBtn').dispatch('click');
    assert.equal(fired.length, 1, 'Retry must reach the handler the page supplied');
  });

  it('Wrap actually fires deps.onWrap (#3137)', () => {
    // Behavioural, same reasoning as the Retry test above: a source-regex
    // version passes whether or not `mount()` still binds the button.
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const fired = [];
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: 'masterPanelBar', prefix: 'masterPanel', onWrap: () => fired.push(1)
    });
    bar.mount();
    doc.getElementById('masterPanelWrapBtn').dispatch('click');
    assert.equal(fired.length, 1, 'Wrap must reach the handler the page supplied');
  });

  it('does not throw mounting with no onWrap/onUpload supplied', () => {
    // Both are optional deps (the pages that mount this bar always pass them,
    // but the component itself must not assume they exist) — same contract
    // `onRetry`/`onOpenSettings` already have above.
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const bar = G.tcCreateMasterControlBar({ doc, rootId: 'masterPanelBar', prefix: 'masterPanel' });
    assert.doesNotThrow(() => bar.mount());
    assert.doesNotThrow(() => doc.getElementById('masterPanelWrapBtn').dispatch('click'));
  });

  it('Upload opens the file picker, then fires deps.onUpload with the chosen file (#3137)', () => {
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const uploaded = [];
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: 'masterPanelBar', prefix: 'masterPanel', onUpload: (file) => uploaded.push(file)
    });
    bar.mount();
    const input = doc.getElementById('masterPanelUploadInput');
    assert.ok(input, 'the file input must exist');
    const clicked = [];
    input.click = () => clicked.push(1);
    doc.getElementById('masterPanelUploadBtn').dispatch('click');
    assert.equal(clicked.length, 1, 'Upload must open the picker');
    // Simulate a choice, then the input's own change event.
    const fakeFile = { name: 'screenshot.png' };
    input.files = [fakeFile];
    input.dispatch('change');
    assert.deepEqual(uploaded, [fakeFile], 'the chosen file must reach the handler the page supplied');
  });

  it('Upload no longer restricts the file picker to accept="image/*" (#3218)', () => {
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const bar = G.tcCreateMasterControlBar({ doc, rootId: 'masterPanelBar', prefix: 'masterPanel' });
    bar.mount();
    const html = ids.masterPanelBar.innerHTML;
    assert.doesNotMatch(html, /accept="image\/\*"/);
    assert.match(html, /aria-label="Attach a file, photo, or screenshot"/);
    assert.match(html, /title="Attach a file, photo, or screenshot for Admin-PM"/);
  });

  it('Upload hands the picked file off with its sanitized name too (#3218)', () => {
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const uploaded = [];
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: 'masterPanelBar', prefix: 'masterPanel', onUpload: (file, sanitized) => uploaded.push([file, sanitized])
    });
    bar.mount();
    const input = doc.getElementById('masterPanelUploadInput');
    input.files = [{ name: 'Screenshot 2026-11-22 at 9.15.00 PM.png' }];
    input.dispatch('change');
    assert.equal(uploaded.length, 1);
    assert.equal(uploaded[0][1], 'Screenshot-2026-11-22-at-9.15.00-PM.png');
  });

  // #3218 R2 BLOCKING 2: an EXISTING 1-argument onUpload(file) caller —
  // public/ui.js's uploadMasterAttachment(file) reads file.name directly,
  // never the 2nd sanitizedName argument this change added — must receive
  // the SAFE_FILENAME_RE-compliant name through that same file.name read,
  // with no call-site change of its own.
  it('a 1-argument onUpload(file) caller reading file.name gets the sanitized name, not the raw one (#3218)', () => {
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const names = [];
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: 'masterPanelBar', prefix: 'masterPanel', onUpload: (f) => names.push(f.name)
    });
    bar.mount();
    const input = doc.getElementById('masterPanelUploadInput');
    const file = { name: 'Screenshot 2026-11-22 at 9.15.00 PM.png' };
    input.files = [file];
    input.dispatch('change');
    assert.deepEqual(names, ['Screenshot-2026-11-22-at-9.15.00-PM.png']);
    assert.equal(file.name, 'Screenshot-2026-11-22-at-9.15.00-PM.png', 'the file object itself is normalized in place');
    assert.equal(file.rawName, 'Screenshot 2026-11-22 at 9.15.00 PM.png', 'the original name is still recoverable from .rawName');
  });

  // #3218 R4 BLOCKING (R-Gate R2 WARNING, then R-Gate R3): a real File/Blob
  // is reconstructed fresh via the Blob-copy File constructor, never
  // mutated in place and never wrapped in a Proxy — WebIDL's native
  // binding checks an internal [[BlobData]] slot, not JS-visible
  // properties, so a Proxy around a File fails that check (`FileReader.
  // readAsDataURL` throws "parameter 1 is not of type 'Blob'") even
  // though every property read through it looks correct. The delivered
  // file must be a genuine File — instanceof File true, bytes intact via
  // .text() — whether or not the ORIGINAL was frozen, since reconstruction
  // never touches the original's own mutability.
  it('reconstructs a real File (frozen or not) fresh, with a genuine [[BlobData]] slot and the sanitized name', async () => {
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const delivered = [];
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: 'masterPanelBar', prefix: 'masterPanel', onUpload: (f) => delivered.push(f)
    });
    bar.mount();
    const input = doc.getElementById('masterPanelUploadInput');

    const realFile = new File(['hello'], 'Screenshot 2026-11-22.png', { type: 'image/png' });
    input.files = [realFile];
    assert.doesNotThrow(() => input.dispatch('change'));
    assert.equal(delivered[0].name, 'Screenshot-2026-11-22.png');
    assert.equal(delivered[0] instanceof File, true, 'must be a genuine File, not a mutated original or a proxy');
    assert.equal(await delivered[0].text(), 'hello', 'bytes must survive the reconstruction');
    assert.equal(realFile.name, 'Screenshot 2026-11-22.png', 'the ORIGINAL is untouched — reconstruction never mutates it');

    // A frozen File behaves identically: reconstruction builds a NEW
    // object, so the original's own mutability never matters.
    const frozen = Object.freeze(new File(['world'], 'frozen (1).txt', { type: 'text/plain' }));
    input.files = [frozen];
    assert.doesNotThrow(() => input.dispatch('change'));
    assert.equal(delivered[1].name, 'frozen-1.txt');
    assert.equal(delivered[1] instanceof File, true);
    assert.equal(await delivered[1].text(), 'world', 'the frozen original\'s bytes still survive the reconstruction');
    assert.equal(frozen.name, 'frozen (1).txt', 'the frozen File itself is untouched — it could not have been, by definition');
  });

  it('paints the model pill from a real fetch', async () => {
    // BEHAVIOURAL, because the source-pin version of this was itself a review
    // finding: `assert.match(UI, /masterBar\.loadModel\(/)` stays green for
    // `loadModel(status.engine)`, `loadModel(undefined)`, or any other wrong
    // field — which is exactly how the dashboard shipped passing `undefined`
    // while the guard reported the defect fixed.
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const asked = [];
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: 'masterPanelBar', prefix: 'masterPanel',
      api: async (url) => { asked.push(url); return { status: { claude: { status: 'degraded' } } }; }
    });
    bar.mount();
    const pill = doc.getElementById('masterPanelModel');
    assert.equal(pill.hidden, true, 'hidden until a model is known');

    await bar.loadModel('claude');
    assert.deepEqual(asked, ['/api/models/status'], 'it must actually ask');
    assert.equal(pill.hidden, false, 'and the pill must appear');
    assert.match(pill.textContent, /claude/, 'carrying the engine it painted');
    assert.match(pill.className, /engine-pill-degraded/, 'and its health');
  });

  it('each page passes a field that exists on the payload it reads', async () => {
    // The other half of the same defect: the component was correct and the
    // CALLER passed a field the API does not return. Pinning the field names
    // against the shapes their own producers emit is what a regex could not do.
    assert.match(UI, /status\.settings && status\.settings\.resolvedEngine/,
      'the dashboard reads getMasterStatus, whose engine is settings.resolvedEngine');
    assert.match(SESSION_JS, /masterBar\.loadModel\(result\.engine/,
      'the session page reads the ensure response, whose engine IS top-level');
    const master = fs.readFileSync(path.join(__dirname, '..', 'lib', 'master.js'), 'utf8');
    assert.match(master, /resolvedEngine: engineId/,
      'getMasterStatus must still expose resolvedEngine, or the dashboard call is dead again');
    assert.match(master, /engine: engineId, accessLevel/,
      'the ensure response must still carry a top-level engine');
  });

  it('a failed open is visible, not console-only', () => {
    // What chunk 1's review required. Before this, a Master whose status fetch
    // failed looked exactly like a gear that does nothing.
    const { doc, bar } = mounted('masterPanel');
    bar.mount();
    const box = doc.getElementById('masterPanelError');
    assert.equal(box.hidden, true, 'nothing to report at rest');
    bar.setError('the Master did not answer');
    assert.equal(box.hidden, false);
    assert.match(box.textContent, /did not answer/);
    bar.setError('');
    assert.equal(box.hidden, true, 'and it clears, so a stale error cannot outlive its cause');
  });

  it('paints status without touching the other surface', () => {
    const a = mounted('masterPanel');
    const b = mounted('masterDrawer');
    a.bar.mount(); b.bar.mount();
    a.bar.setStatus('live', 'up', false);
    assert.equal(a.doc.getElementById('masterPanelStatusText').textContent, 'up');
    assert.equal(b.doc.getElementById('masterDrawerStatusText').textContent, 'M · checking…',
      'one surface must not paint the other');
  });

  it('hides the model pill when the model is unknown rather than showing an empty one', () => {
    const { doc, bar } = mounted('masterPanel');
    bar.mount();
    bar.setModel({ status: 'operational' }, null);
    assert.equal(doc.getElementById('masterPanelModel').hidden, true,
      'an empty pill would assert a model we cannot name');
    bar.setModel({ status: 'degraded', message: 'elevated_errors' }, 'opus-5');
    const pill = doc.getElementById('masterPanelModel');
    assert.equal(pill.hidden, false);
    assert.match(pill.className, /engine-pill-degraded/,
      'a non-operational model must tint the whole pill, not rest on a 6px dot');
    assert.match(pill.title, /elevated errors/, 'and say what is wrong in words');
  });
});

// ── #2035 — Full screen and Pop out on the Master control bar ──
//
// Both buttons live in the ONE shared markup/mount function (#768's own
// property), so adding them here is what gives BOTH the dashboard panel and
// the session drawer the controls with no change to either surface's own
// page — the thing this chunk is scoped to prove, not just implement.
describe('#2035 Full screen and Pop out', () => {
  /** @returns {{doc: object, ids: object, bar: object, surface: object}} */
  function mountedWithSurface(prefix, extraDeps) {
    const { doc, ids } = makeDocument([prefix + 'Bar', prefix]);
    withIdParsingInnerHTML(ids[prefix + 'Bar'], doc);
    const surface = ids[prefix];
    const bar = G.tcCreateMasterControlBar(Object.assign(
      { doc, rootId: prefix + 'Bar', prefix, title: 'M' }, extraDeps
    ));
    return { doc, ids, bar, surface };
  }

  it('hides Full screen when the surface or the browser has no requestFullscreen', () => {
    const { doc, bar } = mountedWithSurface('masterPanel');
    bar.mount();
    assert.equal(doc.getElementById('masterPanelFullscreenBtn').hidden, true,
      'the lift-and-run stub element has no requestFullscreen, same as an unsupporting browser');
  });

  it('wires Full screen to the surface\'s requestFullscreen when it exists, and toggles exit', () => {
    const { doc, bar, surface } = mountedWithSurface('masterPanel');
    const calls = [];
    surface.requestFullscreen = () => { calls.push('enter'); doc.fullscreenElement = surface; };
    doc.exitFullscreen = () => { calls.push('exit'); doc.fullscreenElement = null; };
    bar.mount();
    const btn = doc.getElementById('masterPanelFullscreenBtn');
    assert.equal(btn.hidden, false, 'Full screen must show once the surface supports it');

    btn.dispatch('click');
    assert.deepEqual(calls, ['enter']);
    assert.equal(doc.fullscreenElement, surface);

    btn.dispatch('click');
    assert.deepEqual(calls, ['enter', 'exit'], 'a second press exits rather than re-entering');
    assert.equal(doc.fullscreenElement, null);
  });

  it('toggleFullscreen is reachable directly, for a caller that is not a click', () => {
    const { doc, bar, surface } = mountedWithSurface('masterDrawer');
    let entered = false;
    surface.requestFullscreen = () => { entered = true; doc.fullscreenElement = surface; };
    bar.mount();
    bar.toggleFullscreen();
    assert.equal(entered, true);
  });

  it('Full screen expands deps.surfaceId when given one, not the bar\'s own prefix', () => {
    const { doc, ids } = makeDocument(['masterPanelBar', 'masterPanel', 'customSurface']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    let targeted = null;
    ids.customSurface.requestFullscreen = () => { targeted = 'customSurface'; };
    ids.masterPanel.requestFullscreen = () => { targeted = 'masterPanel'; };
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: 'masterPanelBar', prefix: 'masterPanel', surfaceId: 'customSurface'
    });
    bar.mount();
    bar.toggleFullscreen();
    assert.equal(targeted, 'customSurface');
  });

  it('hides Pop out on a page that IS a popout, so a popout cannot open another one', () => {
    const { doc, bar } = mountedWithSurface('masterPanel', { isPopout: true });
    bar.mount();
    assert.equal(doc.getElementById('masterPanelPopoutBtn').hidden, true);
  });

  it('Pop out opens the root dashboard with ?master=popout, in a named window', () => {
    const { doc, bar } = mountedWithSurface('masterPanel');
    const opened = [];
    doc.defaultView = {
      location: { href: 'https://tc.example/' },
      URL,
      open: (url, name, features) => opened.push({ url, name, features })
    };
    bar.mount();
    doc.getElementById('masterPanelPopoutBtn').dispatch('click');
    assert.equal(opened.length, 1);
    assert.equal(opened[0].url, 'https://tc.example/?master=popout');
    assert.equal(opened[0].name, 'tc-master-popout');
  });

  it('Pop out from the session drawer still targets the root dashboard, not the session page (PRR-A C1)', () => {
    // The drawer mounts this same bar on `/session/...` or `/session.html?project=...`
    // — a page with no `?master=popout` handling of its own (that lives only in
    // public/ui.js). Carrying the current path forward would open that page
    // normally, with an unused query param, never reaching Master-only mode.
    const { doc, bar } = mountedWithSurface('masterDrawer');
    const opened = [];
    doc.defaultView = {
      location: { href: 'https://example.test/session.html?project=Foo' },
      URL,
      open: (url, name, features) => opened.push({ url, name, features })
    };
    bar.mount();
    doc.getElementById('masterDrawerPopoutBtn').dispatch('click');
    assert.equal(opened.length, 1);
    assert.equal(opened[0].url, 'https://example.test/?master=popout',
      'must be the root dashboard, not /session.html');
    assert.equal(opened[0].name, 'tc-master-popout');
  });

  it('Pop out defers to deps.openPopout when the page supplies one', () => {
    const fired = [];
    const { doc, bar } = mountedWithSurface('masterPanel', { openPopout: () => fired.push(1) });
    bar.mount();
    doc.getElementById('masterPanelPopoutBtn').dispatch('click');
    assert.deepEqual(fired, [1]);
  });
});

// #192, web-terminal layer: `test/tmux.test.js`'s raw-mode PTY regression
// covers the SERVER side (tmux sendKeys to the pane); this covers the CLIENT
// side (pasteToMaster handing the browser clipboard's text to xterm.js) —
// the other half of the same pipe, with its own chance to mangle a multi-line
// payload (e.g. splitting on \n, or re-joining with the wrong line ending).
describe('#192 pasteToMaster passes a multi-line payload to xterm intact', () => {
  /**
   * Mount a bar with a given frame registered at `frameId`, directly on the
   * `ids` map `makeDocument` hands back — the same seam `test/paste-affordance.test.js`
   * uses for this same component, kept local here since that file is outside
   * this chunk's authorized scope.
   * @returns {{doc: object, bar: object}}
   */
  function mountedWithFrame(prefix, frameId, frame, extraDeps) {
    const { doc, ids } = makeDocument([prefix + 'Bar']);
    withIdParsingInnerHTML(ids[prefix + 'Bar'], doc);
    ids[frameId] = frame;
    const bar = G.tcCreateMasterControlBar(Object.assign(
      { doc, rootId: prefix + 'Bar', prefix, title: 'M' }, extraDeps
    ));
    bar.mount();
    return { doc, bar };
  }

  it('a multi-line clipboard payload reaches term.paste() with every line and ending intact', async () => {
    const pasted = [];
    const term = { paste: (t) => pasted.push(t), focus: () => {} };
    const { doc, bar } = mountedWithFrame('masterPanel', 'masterFrame', { contentWindow: { term } });
    const multiLine = 'line one\nline two\nline three\n';
    doc.defaultView = { navigator: { clipboard: { readText: async () => multiLine } } };
    await bar.paste();
    assert.deepEqual(pasted, [multiLine], 'the payload must reach term.paste() byte for byte — no split, re-join, or line-ending change');
  });

  it('the same holds through the fallback prompt, for a client with no clipboard read', async () => {
    const pasted = [];
    const term = { paste: (t) => pasted.push(t), focus: () => {} };
    const multiLine = 'alpha\nbeta\ngamma';
    const { doc, bar } = mountedWithFrame('masterDrawer', 'masterDrawerFrame', { contentWindow: { term } },
      { prompt: () => multiLine });
    doc.defaultView = { navigator: {} };
    await bar.paste();
    assert.deepEqual(pasted, [multiLine]);
  });
});

describe('#2035 the dashboard\'s popout bootstrap (public/ui.js)', () => {
  /** @returns {Function} `isMasterPopoutLoad`, lifted and run for real. */
  function loadIsMasterPopoutLoad() {
    return new Function(`${liftDeclaration(UI, 'function isMasterPopoutLoad(')}\nreturn isMasterPopoutLoad;`)();
  }

  /** @returns {Function} `enterMasterPopoutMode`, lifted and run for real. */
  function loadEnterMasterPopoutMode() {
    return new Function(`${liftDeclaration(UI, 'function enterMasterPopoutMode(')}\nreturn enterMasterPopoutMode;`)();
  }

  it('reads exactly ?master=popout, not any other value or an absent one', () => {
    const isPopout = loadIsMasterPopoutLoad();
    assert.equal(isPopout({ search: '?master=popout' }), true);
    assert.equal(isPopout({ search: '' }), false);
    assert.equal(isPopout({ search: '?master=1' }), false, 'only the exact value "popout" counts');
    assert.equal(isPopout({ search: '?other=popout' }), false, 'the key must be master');
  });

  it('adds the popout-mode class and opens Master, in that order', () => {
    const enter = loadEnterMasterPopoutMode();
    const added = [];
    const doc = { body: { classList: { add: (c) => added.push(c) } } };
    const order = [];
    enter(doc, () => order.push('opened'));
    assert.deepEqual(added, ['master-popout-mode']);
    assert.deepEqual(order, ['opened'], 'openMaster must actually run');
  });
});

// ── #755 chunk 3 — the access toggle goes live ──
//
// The property under guard is NOT "pressing READ sends a PATCH". It is that the
// control can never show, or act on, a level the server did not just state.
// There is exactly one Master — a single reserved tmux session every drawer
// attaches the same iframe to — so an optimistic paint shows one operator a
// level another surface already changed, and a flip computed from a stale bar
// silently reverts someone else's change.
describe('#755 the access toggle is live, and paints only from server state', () => {
  /** Let every already-resolved promise in a flip chain settle. */
  const flush = () => new Promise((r) => setTimeout(r, 0));

  /**
   * Settings payload shaped like `/api/master/status`'s.
   * @param {object} [over] - Fields to override.
   * @returns {object} A settings object.
   */
  const settings = (over) => Object.assign({
    accessLevel: 'read-only',
    enforcement: 'structural',
    levelAppliesAt: 'next-tool-call',
    guardLevel: 'read-only',
    guardDegraded: false,
    guardDegradedCode: null,
    guardDegradedReason: null,
    identityStale: false,
    identityWrittenAt: null
  }, over || {});

  /**
   * A mounted bar with recording fakes for every call it can make.
   *
   * @param {object} [opts]
   * @param {object[]} [opts.statuses] - Successive `/api/master/status` replies;
   *   the last is reused once exhausted. `null` models a failed read.
   * @param {*} [opts.patch] - What the PATCH resolves to; `null` models failure.
   * @param {*} [opts.answer] - What a POST through `api` resolves to (#3978).
   * @param {boolean} [opts.confirm] - What the confirmation returns.
   * @returns {object} The bar, its document and the recorded calls.
   */
  function mountedBar(opts = {}) {
    const prefix = 'masterPanel';
    const { doc, ids } = makeDocument([prefix + 'Bar']);
    withIdParsingInnerHTML(ids[prefix + 'Bar'], doc);
    const calls = [];
    const statuses = opts.statuses || [{ settings: settings() }];
    let i = 0;
    const api = async (path, options) => {
      if (path === '/api/auth/me') return { openInstallToken: 'page-token' };
      if (options && options.method === 'POST') {
        calls.push(['POST', path, options]);
        return opts.answer;
      }
      calls.push(['GET', path]);
      const next = statuses[Math.min(i, statuses.length - 1)];
      i++;
      return next;
    };
    api.lastError = 'the server said no';
    const apiMutate = async (path, method, body) => {
      calls.push([method, path, body]);
      return 'patch' in opts ? opts.patch : { ok: true };
    };
    const prompts = [];
    const bar = G.tcCreateMasterControlBar({
      doc,
      rootId: prefix + 'Bar',
      prefix,
      title: 'M',
      api,
      apiMutate,
      confirm: opts.noConfirm
        ? null
        : (text) => { prompts.push(text); return opts.confirm !== false; }
    });
    bar.mount();
    const el = (suffix) => doc.getElementById(prefix + suffix);
    return { bar, doc, el, calls, prompts };
  }

  it('the toggle ships as real buttons, with no pending treatment left on it', () => {
    // THE MUTATION THIS CATCHES: wiring the behaviour and leaving the dim
    // `master-bar-pending` markup in place — a control that works and looks
    // permanently disabled, which is the worst of both states.
    const markup = G.tcMasterControlBarMarkup('masterPanel', {});
    const group = /<span class="master-access-toggle"[^>]*>/.exec(markup);
    assert.ok(group, 'the toggle must render');
    assert.doesNotMatch(group[0], /master-bar-pending/, 'it is not pending any more');
    assert.doesNotMatch(group[0], /aria-disabled/, 'nor disabled to assistive tech');
    for (const spec of G.tcMasterAccessSegments) {
      const seg = new RegExp(`<button[^>]*id="masterPanel${spec.suffix}"[^>]*>`).exec(markup);
      assert.ok(seg, `${spec.level} must render as a real <button>`);
      // Buttons are focusable, keyboard-operable and announced as pressable for
      // free. A span with a click handler re-implements all three, and usually
      // re-implements two.
      assert.match(seg[0], /aria-pressed="/, `${spec.level} must expose its pressed state`);
      assert.doesNotMatch(seg[0], /\sdisabled(?=[\s>])/, `${spec.level} must be pressable`);
    }
  });

  it('paints the pressed segment from the level the server states', () => {
    // THE MUTATION THIS CATCHES: painting `is-on` from the clicked segment
    // instead of from `accessLevel` — indistinguishable in a happy-path click
    // test, and the entire defect this control is written to avoid.
    const { bar, el } = mountedBar();
    for (const [level, on, off] of [['read-only', 'AccessRead', 'AccessWrite'],
      ['write', 'AccessWrite', 'AccessRead']]) {
      bar.setAccess(settings({ accessLevel: level }));
      assert.equal(el(on).getAttribute('aria-pressed'), 'true', `${level}: pressed`);
      assert.equal(el(off).getAttribute('aria-pressed'), 'false', `${level}: the other is not`);
      assert.equal(el(on).classList.contains('is-on'), true);
      assert.equal(el('Access').getAttribute('aria-label'), `Admin-PM access level: ${level}`,
        'the accessible name carries the LEVEL, not just the control');
    }
    bar.setAccess(settings({ accessLevel: 'write' }));
    assert.equal(el('Access').classList.contains('is-write'), true,
      'write is marked on the group, so it does not rest on one segment tint');
  });

  it('at suggest, neither segment is pressed and a readout names the tier', () => {
    // The bar is a two-segment fast path and the gear is the complete control,
    // so `suggest` is a level the toggle cannot express. Showing it as READ
    // would be false (suggest permits asked writes) and as WRITE would be worse.
    //
    // THE MUTATION THIS CATCHES: falling back to pressing READ for any
    // non-write level — the obvious two-state simplification, which tells an
    // operator at `suggest` that their master is read-only.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({ accessLevel: 'suggest' }));
    assert.equal(el('AccessRead').getAttribute('aria-pressed'), 'false');
    assert.equal(el('AccessWrite').getAttribute('aria-pressed'), 'false');
    assert.equal(el('AccessOther').hidden, false, 'the readout must be visible');
    assert.equal(el('AccessOther').textContent, 'SUGGEST');
    assert.equal(el('Access').getAttribute('aria-label'), 'Admin-PM access level: suggest',
      'and a screen reader must not be left with two unpressed buttons and no tier');

    bar.setAccess(settings({ accessLevel: 'write' }));
    assert.equal(el('AccessOther').hidden, true, 'and it goes away again');
    // #4014: `hidden` alone did not hide it: the rule that lays the readout out sets
    // `display`, which outranks the browser's own rule for the attribute.
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared-controls.css'), 'utf8');
    assert.match(css, /\.master-access-other\[hidden\] \{ display: none; \}/, 'an empty field is not drawn beside Write');
  });

  it('a status it could not read leaves the control inert rather than guessing', () => {
    // THE MUTATION THIS CATCHES: defaulting to 'read-only' when settings are
    // absent. That is the fail-closed instinct applied to the wrong layer — here
    // it invents a level the server never stated, and the operator cannot tell
    // an unknown from a posture.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({ accessLevel: 'write' }));
    bar.setAccess(null);
    for (const spec of G.tcMasterAccessSegments) {
      assert.equal(el(spec.suffix).getAttribute('aria-pressed'), 'false');
      assert.equal(el(spec.suffix).disabled, true, 'inert, because there is nothing to flip from');
    }
    assert.equal(el('Access').getAttribute('aria-label'), 'Admin-PM access level: unknown');
  });

  it('the bar shows the enforcement tier, so two engines stop looking identical', () => {
    // The badge vocabulary existed in the modal only, so a Gemini Master and a
    // Claude Master rendered the same on the bar — and read-only is ALREADY
    // unenforced on the instructional one.
    //
    // THE MUTATION THIS CATCHES: rendering the word and dropping the modifier
    // class, which leaves the distinction resting on a lowercase word in an 10px
    // pill — not a signal caught in passing.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({ enforcement: 'instructional' }));
    assert.equal(el('Enforce').hidden, false);
    assert.equal(el('Enforce').textContent, 'instructional');
    assert.equal(el('Enforce').classList.contains('is-instructional'), true);
    assert.match(el('Enforce').title, /rules-only/);

    bar.setAccess(settings({ enforcement: 'structural' }));
    assert.equal(el('Enforce').classList.contains('is-instructional'), false);
    assert.match(el('Enforce').title, /every tool call/);
  });

  it('a degraded guard is stated in words, on its own line', () => {
    // THE MUTATION THIS CATCHES: marking the toggle with a class and no
    // sentence. `nonfunctional-requirements.md` forbids communicating an error
    // by colour alone, and "the border went amber" does not tell an operator
    // that their master is refusing every write.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({
      accessLevel: 'write',
      guardDegraded: true,
      guardDegradedCode: 'guard-missing',
      guardDegradedReason: 'the write guard is not there — nothing is bounding this master'
    }));
    assert.equal(el('Warn').hidden, false);
    assert.match(el('Warn').textContent, /nothing is bounding/);
    assert.equal(el('Access').classList.contains('is-degraded'), true);

    bar.setAccess(settings());
    assert.equal(el('Warn').hidden, true, 'and it clears when the guard is healthy again');
    assert.equal(el('Access').classList.contains('is-degraded'), false);
  });

  it('every degradation code the server can send has a label on BOTH surfaces', () => {
    // `guardDegradedCode` exists so neither surface has to regex the reason
    // sentence to tell "the guard is gone" from "the level disagrees". A
    // discriminator nothing reads is just a longer payload, so this pins that it
    // IS read — and that the vocabulary is one table, not one per surface.
    //
    // Derived from the server's own emitted codes, so adding a sixth code to
    // `lib/master.js` without labelling it fails here rather than rendering a
    // blank tag in front of the operator.
    const emitted = [...master.readMasterGuardPostureSource.matchAll(/guardDegradedCode: '([a-z-]+)'/g)]
      .map((m) => m[1]);
    assert.ok(emitted.length >= 3, `expected the server to emit real codes, got ${emitted.length}`);
    for (const code of new Set(emitted)) {
      assert.ok(G.tcMasterGuardDegradedLabels[code],
        `${code} is emitted by the server and has no label`);
    }
  });

  it('an unreadable status says so, instead of a bare dimmed pair', () => {
    // Two unpressed segments and no sentence is the operator reading "broken" or
    // "read-only" at random — a control saying nothing, which is this chunk's own
    // subject matter turned on itself.
    //
    // THE MUTATION THIS CATCHES: clearing the warning line whenever settings are
    // absent, which is the tidy-looking `setWarning('')` and leaves the silent
    // control exactly as it was.
    const { bar, el } = mountedBar();
    bar.setAccess(null);
    assert.equal(el('Warn').hidden, false);
    assert.match(el('Warn').textContent, /could not be read/i);
  });

  it('an instructional master shows its level as PENDING, not in force', () => {
    // On that engine the level travels in the regenerated identity, so a flip
    // does not bind until the next ensure. Going back to read-only is where it
    // bites: READ paints as pressed while the identity still grants write.
    //
    // THE MUTATION THIS CATCHES: painting `is-pending` only after a flip rather
    // than from state — which leaves a freshly-loaded bar on a Gemini master
    // asserting a level that is not running.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({
      accessLevel: 'read-only', enforcement: 'instructional', levelAppliesAt: 'next-ensure'
    }));
    assert.equal(el('Access').classList.contains('is-pending'), true);
    assert.match(el('Access').getAttribute('aria-label'), /applies when Admin-PM next starts/);
    assert.equal(el('Warn').hidden, false, 'and it says so in words, not only in a border');

    bar.setAccess(settings());
    assert.equal(el('Access').classList.contains('is-pending'), false,
      'a structural master binds immediately and must not be marked pending');
    assert.equal(el('Warn').hidden, true);
  });

  it('a pending warning with no stated mechanism does not invent one', () => {
    // `pending` is true both when the server SAID `next-ensure` and when the
    // field is ABSENT (payload skew — a cached client against an older server).
    // Only the first licenses naming the mechanism. Printing the instructional
    // sentence on an absent field tells a Claude master it has no write guard,
    // which is the false claim removed from the modal hint and the confirmation
    // in the same commit — and this branch reintroduced it two functions away.
    //
    // THE MUTATION THIS CATCHES: collapsing the two back into one sentence.
    const { bar, el } = mountedBar();
    const skewed = settings();
    delete skewed.levelAppliesAt;
    bar.setAccess(skewed);
    assert.equal(el('Access').classList.contains('is-pending'), true,
      'absence is still cautious about WHEN');
    assert.doesNotMatch(el('Warn').textContent, /rather than a write guard/,
      'but must not assert a mechanism the payload did not state');
    assert.match(el('Warn').textContent, /next time the Admin-PM session starts/);

    bar.setAccess(settings({ enforcement: 'instructional', levelAppliesAt: 'next-ensure' }));
    assert.match(el('Warn').textContent, /rather than a write guard/,
      'a STATED instructional binding does explain the mechanism');
  });

  it('a stale identity says the change is NOT IN EFFECT, and when it was written (#968)', () => {
    // The bug the operator hit: the toggle moved, the guard permitted the write,
    // and the Master went on refusing because it reads its instructions only at
    // launch. The bar has to say that, or the toggle looks like it did nothing.
    //
    // THE MUTATION THIS CATCHES: rendering only the guard posture and ignoring
    // identityStale — which is the shipped behaviour this fixes, and which every
    // other assertion in this file allows.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({
      accessLevel: 'write',
      identityStale: true,
      identityWrittenAt: '2026-07-17T12:00:00.000Z'
    }));
    assert.equal(el('Warn').hidden, false);
    assert.match(el('Warn').textContent, /NOT IN EFFECT/);
    assert.match(el('Warn').textContent, /Restart it to apply/);
    assert.match(el('Warn').textContent, /Jul/,
      'and it names WHEN, so the operator can see how far behind the Master is');
  });

  it('a stale identity outranks a degraded guard — it is the state hit first', () => {
    // Both can hold at once and there is one line. A degraded guard is a
    // boundary not holding; a stale identity is the Master not acting on the
    // level at all, which is what reads as "the toggle did nothing".
    //
    // THE MUTATION THIS CATCHES: ordering guardDegraded first, which hides the
    // reason the operator is actually looking at the bar.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({
      identityStale: true,
      guardDegraded: true,
      guardDegradedCode: 'guard-missing',
      guardDegradedReason: 'nothing is bounding this master'
    }));
    assert.match(el('Warn').textContent, /NOT IN EFFECT/);
  });

  it('an unconfirmable identity says so rather than reassuring', () => {
    // tmux did not answer. The #905 discipline again: silence here would render
    // "all good" from a read that never happened.
    //
    // THE MUTATION THIS CATCHES: treating null like false, which is the tidier
    // two-state version and goes quiet during exactly the tmux wedge this
    // install hits.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({ identityStale: null }));
    assert.equal(el('Warn').hidden, false);
    assert.match(el('Warn').textContent, /Could not confirm/);
  });

  it('a confirmed "not enforced" outranks an unconfirmable identity', () => {
    // Both are non-healthy and there is one line. An UNKNOWN must never suppress
    // a CONFIRMED absence — the first ordering here put the unknown branch above
    // the guard posture, so a tmux that would not answer hid a boundary that was
    // measurably gone.
    //
    // THE MUTATION THIS CATCHES: ranking `identityStale === null` above
    // `guardDegraded`, which was the shipped ordering and which no test held.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({
      identityStale: null,
      guardDegraded: true,
      guardDegradedCode: 'guard-missing',
      guardDegradedReason: 'nothing is bounding this master'
    }));
    assert.match(el('Warn').textContent, /nothing is bounding/,
      'the measured absence is what the operator must see');
    assert.doesNotMatch(el('Warn').textContent, /Could not confirm/);
  });

  it('a fresh identity says nothing at all', () => {
    // The positive control: without it, a warning that ALWAYS renders would pass
    // all three tests above.
    const { bar, el } = mountedBar();
    bar.setAccess(settings());
    assert.equal(el('Warn').hidden, true);
  });

  it('a degraded guard outranks a pending one in the single warning line', () => {
    // Both conditions can hold at once and there is one line. "Nothing is
    // enforcing" is not softened by "and it would arrive at the next start", so
    // the worse one wins.
    //
    // THE MUTATION THIS CATCHES: ordering the branches pending-first, which
    // hides an absent boundary behind a timing note.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({
      enforcement: 'instructional',
      levelAppliesAt: 'next-ensure',
      guardDegraded: true,
      guardDegradedCode: 'guard-missing',
      guardDegradedReason: 'nothing is bounding this master'
    }));
    assert.match(el('Warn').textContent, /nothing is bounding/);
    assert.match(el('Warn').textContent, /NOT ENFORCED/, 'and it carries the code\'s label');
  });

  it('the gear renders the degraded readback too — it is the complete control', () => {
    // The plan calls the modal the complete access-level control and the bar the
    // fast path. A boundary flagged on the fast path and silent on the complete
    // one makes the fuller surface the less honest of the two.
    //
    // THE MUTATION THIS CATCHES: rendering only `enforcement` in the modal, which
    // is what it did before the review and which every other modal test allows.
    const settingsComponent = G.tcCreateMasterSettings({
      api: async () => null, apiMutate: async () => null,
      esc: (v) => String(v), buildEngineOptions: () => '', state: { engines: [] },
      document: { getElementById: (id) => (id === 'masterSettingsBody' ? body : null), querySelector: () => null }
    });
    const body = { innerHTML: '' };
    settingsComponent.renderBody({
      accessLevel: 'write', accessLevels: ['read-only', 'suggest', 'write'],
      enabledAccessLevels: ['read-only', 'suggest', 'write'],
      enforcement: 'structural', levelAppliesAt: 'next-tool-call',
      launchModes: [], scope: 'all', autoStart: false,
      guardLevel: 'read-only', guardDegraded: true, guardDegradedCode: 'level-mismatch',
      guardDegradedReason: 'the guard is permitting LESS than the configured level allows'
    }, []);
    assert.match(body.innerHTML, /master-enforcement-degraded/,
      'the badge must be marked, not just tinted');
    assert.match(body.innerHTML, /permitting LESS/, 'and carry the reason');
    assert.match(body.innerHTML, /MISMATCH/, 'labelled from the shared code table');
    assert.match(body.innerHTML, /applying <strong>read-only<\/strong>/,
      'and name what the guard is ACTUALLY applying — guardLevel\'s only consumer');
  });

  it('the degraded warning survives clearing an error — they have different lifetimes', () => {
    // Opening the gear clears the error line. It does not fix a missing write
    // guard, so folding the two into one element would make a live boundary
    // warning vanish on an unrelated click.
    //
    // THE MUTATION THIS CATCHES: routing `guardDegradedReason` through
    // `setError`, which passes every assertion above and loses the warning on
    // the next gear press.
    const { bar, el } = mountedBar();
    bar.setAccess(settings({ guardDegraded: true, guardDegradedReason: 'the guard is gone' }));
    bar.setError('something else failed');
    bar.setError('');
    assert.equal(el('Warn').hidden, false, 'the standing condition is still standing');
    assert.match(el('Warn').textContent, /the guard is gone/);
  });

  it('re-fetches BEFORE it patches, so a flip cannot act on a stale bar', () => {
    // Decision C: the dangerous half of staleness is closed here rather than
    // with a timer. Order is the whole contract.
    //
    // THE MUTATION THIS CATCHES: patching first and re-reading after. Every
    // happy-path assertion still passes, and the one case it exists for — two
    // surfaces open, one already changed — silently reverts the other's change.
    const { el, calls } = mountedBar({ statuses: [{ settings: settings() }] });
    el('AccessWrite').dispatch('click');
    return flush().then(() => {
      const patchAt = calls.findIndex((c) => c[0] === 'PATCH');
      const getAt = calls.findIndex((c) => c[0] === 'GET' && c[1] === '/api/master/status');
      assert.ok(getAt > -1, 'it must read the status');
      assert.ok(patchAt > -1, 'and it must patch');
      assert.ok(getAt < patchAt, 'and the read must come FIRST');
    });
  });

  it('a press that the re-fetch has turned into a no-op sends no PATCH', async () => {
    // Another surface already moved it to `write`; this bar was showing READ.
    // Re-asserting `write` would be harmless, but re-asserting the level the
    // operator was LOOKING at is not, and the same branch is what stops it.
    //
    // THE MUTATION THIS CATCHES: dropping the equality check, which turns every
    // stale press into a write of whatever the stale bar displayed.
    const { bar, el, calls } = mountedBar({
      statuses: [{ settings: settings({ accessLevel: 'write' }) }]
    });
    bar.setAccess(settings({ accessLevel: 'read-only' }));
    el('AccessWrite').dispatch('click');
    await flush();
    assert.equal(calls.some((c) => c[0] === 'PATCH'), false, 'nothing to change');
    assert.equal(el('AccessWrite').getAttribute('aria-pressed'), 'true',
      'and the bar is corrected to what the server actually says');
  });

  it('warns on the way IN to write, and names the GLOBAL scope', async () => {
    // The blast-radius wording it grew out of was right about reach ("every
    // project it can reach") and silent about scope — and scope is the half an
    // operator flipping from one session's drawer would guess wrong.
    //
    // THE MUTATION THIS CATCHES: reusing the modal's warning verbatim, which
    // says nothing about there being one Master.
    const { el, prompts } = mountedBar({ statuses: [{ settings: settings() }] });
    el('AccessWrite').dispatch('click');
    await flush();
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /one Admin-PM/i, 'it must say the change is global');
    assert.match(prompts[0], /EVERYWHERE|every session/i);
    assert.match(prompts[0], /next tool call/, 'and when it binds, from the server');
    // The operator read this dialog, flipped to write, and hit a Master that
    // refused anyway — because the sentence said "no restart". The restart is
    // the single most actionable thing in it (#968).
    assert.match(prompts[0], /restart/i,
      'and that the RUNNING Master must be restarted before it acts on the change');
  });

  it('the warning reads the engine\'s binding moment rather than promising immediacy', async () => {
    // R-4's lesson, applied to the bar: on an instructional master the level
    // travels in the regenerated identity, so it arrives with the next ensure.
    //
    // THE MUTATION THIS CATCHES: hardcoding "no restart", which puts the
    // structural promise in front of an operator whose master has no guard.
    const { el, prompts } = mountedBar({
      statuses: [{ settings: settings({ enforcement: 'instructional', levelAppliesAt: 'next-ensure' }) }]
    });
    el('AccessWrite').dispatch('click');
    await flush();
    assert.doesNotMatch(prompts[0], /next tool call/);
    assert.match(prompts[0], /next time the Admin-PM session starts/i);
    // The POSITIVE half. Without it, this pair pins only that `next-ensure` is
    // not immediate — and dropping the mechanism sentence entirely, collapsing
    // the three states in the OTHER direction, would stay green. Both sibling
    // call sites pin their positive branch; this one was the half-covered member
    // of the family, which is the same shape the family test above is about.
    assert.match(prompts[0], /rather than a write guard/,
      'a STATED instructional binding must explain the mechanism, not just the timing');
  });

  it('the confirmation is cautious about WHEN and silent about WHY when the field is absent', () => {
    // The third member of the family. `bindsAt` (the modal hint) and `setAccess`
    // (the bar's warning line) both have their absent-field state pinned; this
    // one — the confirmation shown on the way into `write` — did not, and it is
    // the surface where the sentence is read most carefully.
    //
    // Payload skew is the reachable case: a service-worker-cached client against
    // an older server. On a Claude master, "this engine carries the level in its
    // instructions rather than a write guard" is false.
    //
    // THE MUTATION THIS CATCHES: collapsing `writeWarningText`'s three states
    // back to two, which is exactly what the two sibling call sites already
    // guard against and this one did not.
    const skewed = settings();
    delete skewed.levelAppliesAt;
    const { el, prompts } = mountedBar({ statuses: [{ settings: skewed }] });
    el('AccessWrite').dispatch('click');
    return flush().then(() => {
      assert.equal(prompts.length, 1, 'the confirmation must still be shown');
      assert.doesNotMatch(prompts[0], /rather than a write guard/,
        'absence of the field must not become a claim about the engine');
      assert.doesNotMatch(prompts[0], /next tool call/, 'nor a promise of immediacy');
      assert.match(prompts[0], /next time the Admin-PM session starts/,
        'the cautious WHEN still ships');
    });
  });

  it('does NOT warn on the way back to read-only', async () => {
    // Returning to read-only is always the safe direction, and warning there
    // trains the operator to click through the one that matters.
    //
    // THE MUTATION THIS CATCHES: warning on every change — which is the version
    // that looks more careful and is measurably less safe.
    const { el, prompts, calls } = mountedBar({
      statuses: [{ settings: settings({ accessLevel: 'write' }) }]
    });
    el('AccessRead').dispatch('click');
    await flush();
    assert.deepEqual(prompts, [], 'the safe direction is not gated');
    assert.equal(calls.some((c) => c[0] === 'PATCH'), true, 'and it still happens');
  });

  it('warns going suggest → write too, because that is also a move IN', async () => {
    // THE MUTATION THIS CATCHES: gating the warning on the CURRENT level being
    // read-only. An operator at `suggest` — where every write is confirmed —
    // would then reach unconfirmed fleet-wide writes with no prompt at all.
    const { el, prompts } = mountedBar({
      statuses: [{ settings: settings({ accessLevel: 'suggest' }) }]
    });
    el('AccessWrite').dispatch('click');
    await flush();
    assert.equal(prompts.length, 1, 'the destination is what makes it dangerous');
  });

  it('a declined warning changes nothing', async () => {
    // THE MUTATION THIS CATCHES: ignoring the confirmation's return value —
    // a dialog that is shown, dismissed, and obeyed anyway.
    const { el, calls } = mountedBar({
      statuses: [{ settings: settings() }], confirm: false
    });
    el('AccessWrite').dispatch('click');
    await flush();
    assert.equal(calls.some((c) => c[0] === 'PATCH'), false);
    assert.equal(el('AccessRead').getAttribute('aria-pressed'), 'true', 'still read-only');
  });

  it('with no way to confirm, write is REFUSED rather than granted silently', async () => {
    // The recurring defect of this whole issue, caught in this chunk's own code:
    // `typeof ask === 'function' && !ask(...)` reads as "warn before granting
    // write" and, with nothing to warn WITH, evaluates false and carries
    // straight on to fleet-wide write access unconfirmed. A guard that fails by
    // proceeding with the value it was computing is an allow.
    //
    // `global.confirm` is undefined here, which is what makes this reachable at
    // all in a non-browser context — but the shape is wrong regardless of how
    // often the branch is hit.
    //
    // THE MUTATION THIS CATCHES: folding the two checks back into one `&&`.
    const { el, calls } = mountedBar({ statuses: [{ settings: settings() }], noConfirm: true });
    el('AccessWrite').dispatch('click');
    await flush();
    assert.equal(calls.some((c) => c[0] === 'PATCH'), false,
      'no confirmation available must mean no write');
    assert.equal(el('AccessRead').getAttribute('aria-pressed'), 'true', 'still read-only');
    assert.equal(el('Error').hidden, false, 'and the refusal is stated, not silent');
  });

  it('the same missing-confirmation path does NOT block the safe direction', async () => {
    // Returning to read-only is never gated, so a page that cannot confirm must
    // still be able to revoke. Denying both directions would leave a master
    // stuck at write with no way back — the failure the fix above must not
    // introduce while closing the one it targets.
    //
    // THE MUTATION THIS CATCHES: hoisting the confirmation-availability check
    // out of the `level === 'write'` branch, which is the tidier-looking
    // refactor and turns a safety fix into a lockout.
    const { el, calls } = mountedBar({
      statuses: [{ settings: settings({ accessLevel: 'write' }) }], noConfirm: true
    });
    el('AccessRead').dispatch('click');
    await flush();
    assert.equal(calls.some((c) => c[0] === 'PATCH'), true, 'revocation is always available');
  });

  it('a failed PATCH leaves the toggle where the server last put it, and says so', async () => {
    // THE MUTATION THIS CATCHES: painting the requested level before the PATCH
    // resolves. The operator would then be looking at WRITE on a master that is
    // still read-only — the precise inverse of the property this control exists
    // to hold.
    const { el, calls } = mountedBar({
      statuses: [{ settings: settings() }], patch: null
    });
    el('AccessWrite').dispatch('click');
    await flush();
    assert.equal(calls.filter((c) => c[0] === 'GET').length, 1,
      'it must not read the status back after a change that did not happen');
    assert.equal(el('AccessRead').getAttribute('aria-pressed'), 'true');
    assert.equal(el('AccessWrite').getAttribute('aria-pressed'), 'false');
    assert.equal(el('Error').hidden, false, 'and the failure is visible, not console-only');
  });

  it('paints the result from a fresh status read, not from the click', async () => {
    // The read-back is what can tell the operator the guard actually took the
    // change — the invisibility R-15 exists to remove. So the post-PATCH paint
    // comes from the server, including its guard readback.
    //
    // THE MUTATION THIS CATCHES: `setAccess({accessLevel: level})` after a
    // successful PATCH. It renders the right segment and silently drops the
    // enforcement tier and the degraded state.
    const { el, calls } = mountedBar({
      statuses: [
        { settings: settings() },
        { settings: settings({
          accessLevel: 'write',
          guardDegraded: true,
          guardDegradedCode: 'level-mismatch',
          guardDegradedReason: 'the guard is permitting LESS than the configured level allows'
        }) }
      ]
    });
    el('AccessWrite').dispatch('click');
    await flush();
    assert.equal(calls.filter((c) => c[0] === 'GET').length, 2, 'read before AND after');
    assert.equal(el('AccessWrite').getAttribute('aria-pressed'), 'true');
    assert.equal(el('Warn').hidden, false,
      'the post-change state includes whether the guard actually took it');
    assert.match(el('Warn').textContent, /permitting LESS/);
  });

  it('Kill confirms, posts, and repaints from the server (#968)', async () => {
    // The remedy the access toggle needs. Repaints from a status read rather
    // than from the fact that a kill returned 200 — the same rule the toggle
    // follows, and it is also how the stale-identity warning clears, since a
    // fresh session reads the current instructions.
    //
    // THE MUTATION THIS CATCHES: skipping the post-kill repaint, which leaves the
    // bar asserting a stale-identity warning about a Master that no longer
    // exists.
    const { doc, el, calls } = mountedBar({ statuses: [{ settings: settings() }] });
    el('KillBtn').dispatch('click');
    await flush();
    assert.ok(calls.some((c) => c[0] === 'POST' && c[1] === '/api/master/kill'),
      'it must actually call the kill route');
    assert.ok(calls.some((c) => c[0] === 'GET' && c[1] === '/api/master/status'),
      'and repaint from the server afterwards');
    assert.ok(doc, 'sanity');
  });

  it('an UNCONFIRMED kill is not reported as "Admin-PM stopped"', async () => {
    // The gap three reviewers converged on, at the surface end. The route refuses
    // when tmux will not confirm, and the bar must word the outcome from `killed`
    // rather than `wasRunning` — they differ in exactly that case, and
    // `wasRunning` alone prints "Master stopped" about a Master most likely still
    // up. This is also what gives `killed` a reader.
    //
    // WHAT THIS PINS, precisely: the refusal path shows the error and paints NO
    // status. It does NOT catch wording the line from `wasRunning` — measured,
    // and the api-helper comment says why: a refusal is a 500, so `apiMutate`
    // returns null and the status line is never reached. Under the route's
    // contract a 200 always has `killed === wasRunning`, so that mutation is
    // unobservable rather than uncaught. Claiming otherwise here would be the
    // false-confidence this issue is about.
    const { doc, el } = mountedBar({ statuses: [{ settings: settings() }], patch: null });
    el('KillBtn').dispatch('click');
    await flush();
    const line = doc.getElementById('masterPanelStatusText').textContent;
    assert.doesNotMatch(line, /Admin-PM stopped/,
      'a refusal must never read as a completed kill');
    assert.equal(el('Error').hidden, false, 'and the refusal is visible');
  });

  it('Kill is disabled while a press is in flight', async () => {
    // It shares the access toggle's in-flight latch, so leaving it pressable
    // meant the latch silently did a disabled control's job and the operator got
    // no signal that the first press was still running.
    //
    // Asserted mid-flight, with a confirmation that inspects the button at the
    // moment the handler is inside its own guard — a check after `flush()` would
    // pass against a control that was never disabled at all.
    //
    // THE MUTATION THIS CATCHES: dropping Kill from `setBusy`.
    let disabledDuring = null;
    const { doc, ids } = makeDocument(['masterPanelBar']);
    withIdParsingInnerHTML(ids.masterPanelBar, doc);
    const bar = G.tcCreateMasterControlBar({
      doc,
      rootId: 'masterPanelBar',
      prefix: 'masterPanel',
      title: 'M',
      api: async () => ({ settings: settings() }),
      apiMutate: async () => ({ killed: true, wasRunning: true }),
      confirm: () => {
        disabledDuring = doc.getElementById('masterPanelKillBtn').disabled;
        return true;
      }
    });
    bar.mount();
    doc.getElementById('masterPanelKillBtn').dispatch('click');
    await flush();
    assert.equal(disabledDuring, true,
      'Kill must be disabled while its own press is still running');
  });

  it('a declined confirmation kills nothing', async () => {
    // Destructive AND global — there is exactly one Master.
    //
    // THE MUTATION THIS CATCHES: ignoring the confirmation's return value.
    const { el, calls, prompts } = mountedBar({
      statuses: [{ settings: settings() }], confirm: false
    });
    el('KillBtn').dispatch('click');
    await flush();
    assert.equal(prompts.length, 1, 'it must ask');
    assert.match(prompts[0], /EVERYWHERE|every session/i, 'and say the stop is global');
    assert.match(prompts[0], /memory\//, 'and name what SURVIVES, not just what is lost');
    assert.equal(calls.some((c) => c[0] === 'POST'), false, 'and kill nothing when declined');
  });

  it('with no way to confirm, the Master is NOT stopped', async () => {
    // Same fail-closed shape as the write grant: `typeof ask === 'function' &&
    // !ask(...)` reads as "confirm before stopping" and stops it silently when
    // there is nothing to confirm with.
    //
    // THE MUTATION THIS CATCHES: folding the availability check into the `&&`.
    const { el, calls } = mountedBar({ statuses: [{ settings: settings() }], noConfirm: true });
    el('KillBtn').dispatch('click');
    await flush();
    assert.equal(calls.some((c) => c[0] === 'POST'), false);
    assert.equal(el('Error').hidden, false, 'and it says why, rather than doing nothing quietly');
  });

  it('a second press while one is in flight does not send a second PATCH', async () => {
    // THE MUTATION THIS CATCHES: dropping the in-flight latch. Two PATCHes race
    // and the toggle settles on whichever status answered last — a level nobody
    // chose. Driven through the real listeners, because `disabled` alone would
    // be the browser's guard and this must hold without it.
    const { el, calls } = mountedBar({ statuses: [{ settings: settings() }] });
    el('AccessRead').dispatch('click');
    el('AccessRead').dispatch('click');
    await flush();
    assert.equal(calls.filter((c) => c[0] === 'PATCH').length, 0,
      'read-only → read-only is a no-op either way');

    const second = mountedBar({ statuses: [{ settings: settings() }] });
    second.el('AccessWrite').dispatch('click');
    second.el('AccessWrite').dispatch('click');
    await flush();
    assert.equal(second.calls.filter((c) => c[0] === 'PATCH').length, 1,
      'exactly one change reaches the server');
  });

  describe('"Replace token", beside the toggle (#3978)', () => {
    const REPLACED = '2026-12-24T12:00:00.000Z';
    const RESTART = { apiTokenStale: true, apiTokenReplacedAt: REPLACED };
    const answer = (restartNeeded) => ({ replaced: true, replacedAt: REPLACED, restartNeeded });
    /** A status that says there is a token to replace. */
    const withToken = (over) => settings({
      accessLevel: 'write', apiTokenReplaceable: true, apiTokenReplacedAt: null, apiTokenStale: false, ...over
    });
    const posts = (calls) => calls.filter((c) => c[0] === 'POST');
    /** A bar that shows the button, with one press on it carried through. */
    const pressed = async (opts) => {
      const mounted = mountedBar(opts);
      mounted.bar.setAccess(withToken());
      mounted.el('TokenBtn').dispatch('click');
      await flush();
      return mounted;
    };

    it('ships as a real button right after the toggle, hidden until there is a token', () => {
      const markup = G.tcMasterControlBarMarkup('masterPanel', {});
      const [tag, text] = /<button[^>]*id="masterPanelTokenBtn"[^>]*>([^<]*)</.exec(markup);
      assert.equal(text, 'Replace token');
      assert.match(tag, /class="[^"]*\bhidden\b/);
      const order = ['AccessWrite', 'TokenBtn', 'PasteBtn'].map((id) => markup.indexOf(`id="masterPanel${id}"`));
      assert.deepEqual(order, [...order].sort((a, b) => a - b));
    });

    it('is shown while the server says there is a token to replace, and inert while the status cannot be read', () => {
      const { bar, el } = mountedBar();
      const state = () => [el('TokenBtn').classList.contains('hidden') ? 'hidden' : 'shown', el('TokenBtn').disabled];
      bar.setAccess(settings());
      assert.equal(state()[0], 'hidden', 'a server that says nothing about a token');
      bar.setAccess(withToken());
      assert.deepEqual(state(), ['shown', false]);
      bar.setAccess(null);
      assert.deepEqual(state(), ['shown', true]);
    });

    it('asks first, sends the operator\'s proof, and then says that the Master has to be restarted', async () => {
      const { el, calls, prompts } = await pressed({ answer: answer(true), statuses: [{ settings: withToken(RESTART) }] });
      assert.equal(prompts.length, 1);
      assert.match(prompts[0], /old token stops working at once/);
      assert.match(prompts[0], /until you restart it/);
      const [[, path, options], ...more] = posts(calls);
      assert.deepEqual([path, more.length], ['/api/master/api-token/rotate', 0]);
      assert.equal(options.headers['X-TC-Open-Token'], 'page-token');
      assert.equal(el('TokenNote').hidden, false);
      assert.match(el('TokenNote').textContent, /^Restart needed/);
      assert.match(el('TokenNote').textContent, /Dec/, 'and names when the token was replaced');
      assert.equal(el('Error').hidden, true);
    });

    it('goes on saying so on a bar where nothing was pressed, beside another warning, until the restart', () => {
      const { bar, el } = mountedBar();
      bar.setAccess(withToken({ ...RESTART, guardDegraded: true, guardDegradedReason: 'nothing is bounding this master' }));
      assert.match(el('Warn').textContent, /nothing is bounding/);
      assert.match(el('TokenNote').textContent, /^Restart needed/);
      bar.setAccess(null);
      assert.equal(el('TokenNote').hidden, false, 'a status that could not be read says nothing about the token');
      bar.setAccess(withToken({ apiTokenReplacedAt: REPLACED }));
      assert.equal(el('TokenNote').hidden, true);
    });

    it('does not reassure when nobody can tell whether the running Master has the new token', () => {
      const { bar, el } = mountedBar();
      bar.setAccess(withToken({ apiTokenStale: null, apiTokenReplacedAt: REPLACED }));
      assert.equal(el('TokenNote').hidden, false);
      assert.match(el('TokenNote').textContent, /not known whether the running Admin-PM has the new one/);
    });

    it('with no Master running it says that the press worked, until the next press', async () => {
      const { el } = await pressed({ answer: answer(false), statuses: [{ settings: withToken({ apiTokenReplacedAt: REPLACED }) }] });
      assert.equal(el('TokenNote').textContent, 'Token replaced. The old one no longer works.');
      el('AccessWrite').dispatch('click');
      await flush();
      assert.equal(el('TokenNote').hidden, true);
    });

    it('says it from the answer when the status cannot be read back', async () => {
      const { el } = await pressed({ answer: answer(true), statuses: [null] });
      assert.match(el('TokenNote').textContent, /^Restart needed/);
    });

    it('shows a refusal, and reads the status all the same: the answer may only have been lost', async () => {
      const { el } = await pressed({ answer: null, statuses: [{ settings: withToken(RESTART) }] });
      assert.equal(el('Error').textContent, 'the server said no');
      assert.match(el('TokenNote').textContent, /^Restart needed/);
    });

    it('replaces nothing when the operator declines, or when the page cannot ask', async () => {
      const declined = await pressed({ confirm: false });
      assert.deepEqual(posts(declined.calls), []);
      const unasked = await pressed({ noConfirm: true });
      assert.deepEqual(posts(unasked.calls), []);
      assert.match(unasked.el('Error').textContent, /not replaced/);
    });

    it('takes one press at a time', async () => {
      const { bar, el, calls } = mountedBar({ answer: answer(false), statuses: [{ settings: withToken() }] });
      bar.setAccess(withToken());
      el('TokenBtn').dispatch('click');
      assert.equal(el('TokenBtn').disabled, true);
      el('TokenBtn').dispatch('click');
      await flush();
      assert.equal(posts(calls).length, 1);
      assert.equal(el('TokenBtn').disabled, false);
    });

    it('is no smaller a target than the segments beside it', () => {
      const css = read('shared-controls.css').replace(/\/\*[\s\S]*?\*\//g, '');
      const [, rule] = /\.banner-btn\.master-token-btn \{([^}]*)\}/.exec(css);
      assert.ok(Number(/min-height:\s*(\d+)px/.exec(rule)[1]) >= 44);
    });

    it('writes its notice in the warning colour that stays readable in every theme', () => {
      // test/theme-contrast.test.js holds `--warning` to 4.5:1 in each theme. `--amber` has one value for all.
      assert.match(G.tcMasterControlBarMarkup('masterPanel', {}), /<span class="master-bar-warn" id="masterPanelTokenNote"/);
      const css = read('shared-controls.css').replace(/\/\*[\s\S]*?\*\//g, '');
      const [, rule] = /\.master-bar-warn \{([^}]*)\}/.exec(css);
      assert.match(rule, /[^-]color:\s*var\(--warning\b/);
    });
  });
});

describe('#755 both surfaces drive the live toggle, and neither grows a timer', () => {
  it('each page hands the bar the mutating client it needs', () => {
    // Without `apiMutate` the segments are inert — which would be a control that
    // renders live and does nothing, on one page only. Asserted per page because
    // "the component supports it" is not the same as "both callers pass it".
    for (const [name, src, root] of [['ui.js', UI, "rootId: 'masterPanelBar'"],
      ['session.js', SESSION_JS, "rootId: 'masterDrawerBar'"]]) {
      const block = liftDeclaration(src, 'window.tcCreateMasterControlBar({');
      assert.ok(block.includes(root), `${name}'s bar must be the one at ${root}`);
      assert.match(block, /apiMutate/, `${name} must pass apiMutate to the bar`);
    }
  });

  it('the dashboard\'s apiMutate is initialized before ui.js evaluates', () => {
    // A load-order contract this change CREATED, so it gets a guard.
    //
    // `apiMutate` is a top-level `const` in landing.js, shared across the page's
    // classic scripts. Every other ui.js use of it is inside a function, so it
    // resolves at call time and the order never mattered. Passing it into the
    // bar's factory is TOP-LEVEL code: if ui.js ever loaded first it would hit
    // the temporal dead zone and throw at parse-time-adjacent evaluation, taking
    // the whole dashboard down before anything rendered.
    //
    // THE MUTATION THIS CATCHES: reordering the two <script> tags in
    // index.html — a change that looks like tidying and produces a blank page.
    // Note what the sibling test above CANNOT catch: it greps for the token
    // `apiMutate` in the source, which is present either way.
    assert.match(UI, /apiMutate/, 'precondition: ui.js references it at all');
    const landingAt = INDEX.indexOf('/landing.js');
    const uiAt = INDEX.indexOf('/ui.js');
    assert.ok(landingAt > -1 && uiAt > -1, 'both scripts must be on the page');
    assert.ok(landingAt < uiAt,
      'landing.js declares apiMutate; ui.js consumes it at top level, so it must load first');
  });

  it('the session page repaints the level on its EXISTING poll chain', () => {
    // Done-when 4: a flip in one session's bar reaches another's. The mechanism
    // is the visibility-aware chain Medusa already rides — no new timer, which
    // is the arrangement #98/#268 leaves room for and `reconnect-policy.js`
    // records as inside the norm.
    //
    // The whole CHAIN is asserted, not just the one function. "A function
    // mentions loadAccess" is true of dead code; what makes the level actually
    // refresh is that the scheduled tick reaches it.
    const poll = liftDeclaration(SESSION_JS, 'async function pollStatus');
    assert.match(poll, /masterBar\.loadAccess\(\)/,
      'the polled read must refresh the Master access controls');
    assert.match(poll, /masterOpen/,
      'gated on the drawer being open — a closed drawer must not add a request per tick');

    const tick = liftDeclaration(SESSION_JS, 'async function pollTick');
    assert.match(tick, /pollStatus\(\)/, 'and the scheduled tick must reach it');
    assert.match(liftDeclaration(SESSION_JS, 'function startPolling'), /pollTick\(\)/,
      'and the chain that schedules it must be the page\'s existing one');
  });

  it('neither surface grew a timer of its own for the Master level', () => {
    // Decision C. The dashboard has no clock and is not getting one; the
    // residual (a panel left open showing a stale segment) cannot be ACTED on,
    // because the bar re-fetches before every flip.
    //
    // THE MUTATION THIS CATCHES: reaching for setInterval on the dashboard to
    // close the cosmetic half — the reflex this decision exists to refuse.
    const dot = liftDeclaration(UI, 'async function refreshMasterDot');
    assert.doesNotMatch(dot, /setInterval|setTimeout/,
      'the dashboard probe stays one-shot');
  });

  it('the dashboard repaints from the status probe it already makes', () => {
    // One fetch answering one question. Two calls asking the same thing is how
    // the two surfaces came to disagree about everything else the bar reunified.
    const at = UI.indexOf('async function refreshMasterDot');
    assert.ok(at > -1);
    const body = UI.slice(at, UI.indexOf('\n}\n', at));
    assert.match(body, /masterBar\.setAccess\(/,
      'it must paint the access controls from the status it already has');
    assert.doesNotMatch(body, /loadAccess/,
      'and must not issue a second /api/master/status for the same paint');
  });

  it('saving in the gear moves the toggle beside it', () => {
    // The gear sits INSIDE the bar, so these are two controls for one setting
    // visible in the same glance. Without this the operator saves `write` in the
    // modal and watches the toggle two inches away keep saying READ, which reads
    // as the save having failed.
    //
    // Asserted per page, because "the component supports a callback" is not the
    // same as "both callers wire it" — and this is the surface pair #768 exists
    // to stop drifting.
    //
    // THE MUTATION THIS CATCHES: adding `onSaved` to the component and wiring it
    // on one page only, which is the exact shape of every defect #768 removed.
    for (const [name, src] of [['ui.js', UI], ['session.js', SESSION_JS]]) {
      const block = liftDeclaration(src, 'window.tcCreateMasterSettings({');
      assert.match(block, /onSaved:/, `${name} must pass onSaved`);
      assert.match(block, /masterBar\.loadAccess\(\)/,
        `${name}'s onSaved must repaint the bar's access controls`);
    }
  });

  it('the settings component actually fires onSaved — and only when the save worked', async () => {
    // The wiring test above reads SOURCE, which cannot tell a callback that
    // fires from one that is merely passed. This drives the real component.
    //
    // THE MUTATION THIS CATCHES: moving the call outside the success branch, so
    // a failed save repaints the bar and makes the failure look like a change.
    /** @param {*} patchResult - What the PATCH resolves to. */
    const save = async (patchResult) => {
      let fired = 0;
      const doc = {
        getElementById: () => null,
        querySelector: () => ({ value: 'write' })
      };
      const settings = G.tcCreateMasterSettings({
        api: Object.assign(async () => null, { lastError: 'nope' }),
        apiMutate: async () => patchResult,
        esc: (v) => v,
        buildEngineOptions: () => '',
        state: { engines: [] },
        document: doc,
        onSaved: () => { fired++; }
      });
      await settings.save();
      return fired;
    };
    assert.equal(await save({ ok: true }), 1, 'a successful save must notify the surface');
    assert.equal(await save(null), 0, 'a failed save changed nothing, so it must notify nothing');
  });

  it('no surface claims the change needs no restart — the whole family (#968)', () => {
    // The string the operator actually read before hitting the bug, and the one
    // thing a structural master must not say: the guard binds immediately, the
    // Master does not.
    //
    // SCANS EVERY TRACKED MEMBER. The first version read only `api-helper.js` and
    // reported the family held while `docs/configuration-reference.md`, both
    // halves of ADR 0008, the `[Unreleased]` CHANGELOG entry and `FEATURES.md`
    // all still carried it — the CHANGELOG one would have PUBLISHED the
    // disproved claim. A family guard that knows about one member is how the
    // claim survived in the first place.
    //
    // TRACKED is the operative word. A sixth member, `.prawduct/artifacts/
    // api-contract.md`, was briefly added here and had to come out: `.gitignore`
    // is `.prawduct/*`, so that file exists in no clone and the guard would have
    // thrown ENOENT in CI while passing locally — this worktree symlinks
    // `.prawduct/artifacts` into the primary checkout, which is exactly the
    // "passes on the machine that wrote it" trap `test/degraded-reads-frontend.
    // test.js` already documents about the same directory. Its claim IS fixed;
    // it simply cannot be held from a test. Everything listed below is tracked —
    // asserted, not assumed, by the readability check itself.
    //
    // Bans the CLAIM, not the phrase: the corrected docs quote the old wording
    // to explain what changed, and a bare /no restart/ would forbid saying what
    // was fixed.
    const CLAIMS = [
      /next tool call\s*—\s*no restart/i,
      /next write attempt with no restart/i,
      /next tool call with no restart/i,
      /with no restart and no re-ensure/i
    ];
    // Seven now: `README.md` carried the claim in the operator's first-contact
    // document, and `lib/master.js`'s own JSDoc matched the banned patterns —
    // both escaped every earlier widening. The family has been bigger than the
    // last count of it three times running, which is the argument for deriving
    // it rather than listing it; that derivation is #968's own follow-up work,
    // not this branch's.
    const FAMILY = ['public/api-helper.js', 'docs/configuration-reference.md',
      'docs/adr/0008-project-master-session-model.md', 'CHANGELOG.md', 'FEATURES.md',
      'README.md', 'lib/master.js'];
    for (const rel of FAMILY) {
      const abs = path.join(__dirname, '..', rel);
      // TRACKED, not merely present. Existence is the weaker property and would
      // not have caught the member this list already lost: in this worktree
      // `.prawduct/artifacts` is a symlink into the primary checkout, so a
      // gitignored file passes `existsSync` here and still ENOENTs in CI. Asking
      // git is what makes the claim above true rather than nearly true.
      const tracked = spawnSync('git', ['ls-files', '--error-unmatch', rel],
        { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
      assert.equal(tracked.status, 0,
        `${rel} is not tracked by git, so this guard would pass locally and fail in CI — `
        + 'a family member has to exist in every clone');
      const body = fs.readFileSync(abs, 'utf8');
      for (const claim of CLAIMS) {
        assert.doesNotMatch(body, claim,
          `${rel} still says a level change needs no restart — the running Master reads its `
          + 'instructions only at launch');
      }
    }
  });

  it('the modal hint and the confirmation each RENDER the restart, structurally', () => {
    // Behavioural, because the source form of this guard was too coarse: both
    // functions contain the word "restart" for unrelated reasons (the engine hint
    // says "restart via tmux"), so reverting the access-level sentence alone left
    // a source scan green. Measured — that mutation was run.
    //
    // THE MUTATION THIS CATCHES: dropping the restart clause from `bindsAt` OR
    // from `writeWarningText`, one at a time.
    const body = { innerHTML: '' };
    const component = G.tcCreateMasterSettings({
      api: async () => null, apiMutate: async () => null,
      esc: (v) => String(v), buildEngineOptions: () => '', state: { engines: [] },
      document: { getElementById: (id) => (id === 'masterSettingsBody' ? body : null), querySelector: () => null }
    });
    component.renderBody({
      accessLevel: 'read-only', accessLevels: ['read-only', 'suggest', 'write'],
      enabledAccessLevels: ['read-only', 'suggest', 'write'],
      enforcement: 'structural', levelAppliesAt: 'next-tool-call',
      launchModes: [], scope: 'all', autoStart: false
    }, []);
    const hint = body.innerHTML.slice(body.innerHTML.indexOf('read-only'),
      body.innerHTML.indexOf('read-only') + 900);
    assert.match(hint, /restart/i,
      "the modal's tier hint must say the running master needs restarting");
    // The confirmation's half of this is asserted where `mountedBar` lives —
    // see 'warns on the way IN to write', which drives the real dialog.
  });

  it('every place that describes when a level change lands also names the restart', () => {
    // The positive half, and it is PER-SITE. The first version asserted one
    // matching occurrence anywhere in `api-helper.js`, so reverting a single
    // call site left it green — it did not hold the family it was named for.
    //
    // THE MUTATION THIS CATCHES: dropping the restart clause from `bindsAt` OR
    // from `writeWarningText` alone.
    const helper = read('api-helper.js');
    for (const fn of ['function renderMasterSettingsBody', 'function writeWarningText']) {
      const body = liftDeclaration(helper, fn);
      assert.match(body, /restart/i,
        `${fn} describes when a change takes effect and must name the restart`);
    }
  });

  it('the Kill button ships as a real control, with no pending treatment', () => {
    const markup = G.tcMasterControlBarMarkup('masterPanel', {});
    const m = /<button[^>]*id="masterPanelKillBtn"[^>]*>/.exec(markup);
    assert.ok(m, 'Kill must render as a real button');
    assert.doesNotMatch(m[0], /\sdisabled(?=[\s>])/, 'and be pressable');
    assert.doesNotMatch(m[0], /aria-disabled/);
  });

  it('the Launch button ships as a real control, hidden by default, with correct title', () => {
    const markup = G.tcMasterControlBarMarkup('masterPanel', {});
    const m = /<button[^>]*id="masterPanelLaunchBtn"[^>]*>/.exec(markup);
    assert.ok(m, 'Launch must render as a real button');
    assert.match(m[0], /hidden/, 'Launch must be hidden by default');
    assert.match(m[0], /title="Start a fresh Admin-PM session\. Its memory\/ files survive; the conversation does not\."/, 'Must specify fresh conversation');
  });

  it('toggles Launch and Kill visibility mutually exclusively based on status', () => {
    const { doc, ids } = makeDocument(['root']);
    withIdParsingInnerHTML(ids.root, doc);
    const bar = G.tcCreateMasterControlBar({ doc, rootId: 'root', prefix: 'masterPanel' });
    bar.mount();
    const el = (s) => doc.getElementById('masterPanel' + s);

    bar.setStatus('live');
    assert.equal(el('LaunchBtn').classList.contains('hidden'), true, 'Launch hidden when live');
    assert.equal(el('KillBtn').classList.contains('hidden'), false, 'Kill shown when live');

    bar.setStatus('down');
    assert.equal(el('LaunchBtn').classList.contains('hidden'), false, 'Launch shown when down');
    assert.equal(el('KillBtn').classList.contains('hidden'), true, 'Kill hidden when down');

    bar.setStatus('');
    // Rationale for unknown state:
    // Showing Kill on an unknown state is the safer default. The kill route (#968) 
    // refuses safely with MASTER_LIVENESS_UNKNOWN, whereas showing Launch on an 
    // unknown state risks spawning a second Master over one that could just be wedged.
    assert.equal(el('LaunchBtn').classList.contains('hidden'), true, 'Launch hidden when unknown');
    assert.equal(el('KillBtn').classList.contains('hidden'), false, 'Kill shown when unknown');
  });

  it('wires the Launch button to deps.onRetry only if provided', () => {
    let fired = 0;
    const { doc: doc1, ids: ids1 } = makeDocument(['root1']);
    withIdParsingInnerHTML(ids1.root1, doc1);
    const bar1 = G.tcCreateMasterControlBar({ 
      doc: doc1, rootId: 'root1', prefix: 'masterPanel', onRetry: () => fired++ 
    });
    bar1.mount();
    doc1.getElementById('masterPanelLaunchBtn').dispatch('click');
    assert.equal(fired, 1, 'Launch button must invoke deps.onRetry when provided');

    const { doc: doc2, ids: ids2 } = makeDocument(['root2']);
    withIdParsingInnerHTML(ids2.root2, doc2);
    const bar2 = G.tcCreateMasterControlBar({ 
      doc: doc2, rootId: 'root2', prefix: 'masterPanel2' 
    });
    bar2.mount();
    assert.doesNotThrow(() => doc2.getElementById('masterPanel2LaunchBtn').dispatch('click'), 
      'Launch button must not crash when clicked without deps.onRetry');
  });

  it('the segments meet the touch-target minimum the mobile Direction binds', () => {
    // `nonfunctional-requirements.md` § Direction: "Interactive elements are
    // ≥44×44px", ratified, no exception covering this surface — the bar renders
    // in a drawer and a panel, not a banner.
    //
    // THE MUTATION THIS CATCHES: styling the segments to match the 30px
    // `.banner-btn` beside them, which looks tidier and ships a target a thumb
    // misses. The bar's collapse rule (#768 chunk 3) is what answers the height
    // this costs; it is not a reason to ship under the minimum meanwhile.
    const css = read('shared-controls.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const at = css.indexOf('.master-access-seg {');
    assert.ok(at > -1, 'the segments must be styled in the SHARED sheet, or one page loses them');
    const block = css.slice(at, css.indexOf('}', at));
    for (const prop of ['min-height', 'min-width']) {
      const m = new RegExp(`${prop}:\\s*(\\d+)px`).exec(block);
      assert.ok(m, `${prop} must be declared`);
      assert.ok(Number(m[1]) >= 44, `${prop} is ${m[1]}px, below the ≥44px floor`);
    }
  });
});

describe('#768 the shared stylesheet is wired on both pages', () => {
  it('both pages link it, before their own sheet', () => {
    // Order is the contract: base look shared, page overrides still win.
    for (const [name, html, own] of [['index.html', INDEX, '/style.css'],
      ['session.html', SESSION_HTML, '/session.css']]) {
      const shared = html.indexOf('/shared-controls.css');
      const page = html.indexOf(own);
      assert.ok(shared > -1, `${name} must link the shared sheet`);
      assert.ok(shared < page, `${name} must link it BEFORE ${own}`);
    }
  });

  it('the service worker carries it in both lists', () => {
    // A missing shared stylesheet is not a cosmetic skew — the bar renders
    // unstyled. STATIC_ASSETS for offline coherence, NETWORK_FIRST_PATHS so a
    // restyle reaches an operator with an active worker WITHOUT a CACHE_NAME
    // bump, which tears down every browser's worker (#710).
    const statics = SW.slice(SW.indexOf('STATIC_ASSETS'), SW.indexOf('NETWORK_FIRST_PATHS'));
    const network = SW.slice(SW.indexOf('NETWORK_FIRST_PATHS'));
    assert.match(statics, /'\/shared-controls\.css'/);
    assert.match(network, /'\/shared-controls\.css'/);
  });

  it('carries the classes the bar actually emits', () => {
    // Derived from the markup, not hand-listed — the same lesson the settings
    // modal's parity guard learned, where the plan named six classes and the
    // component emitted 23.
    // Comments STRIPPED first. A prose mention of a class — "rather than
    // borrowing `.engine-pill`" — otherwise reads as a declaration, and this
    // guard reported a class as styled purely because a comment named it. A
    // guard that treats documentation as implementation cannot fail.
    const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '');
    const css = strip(read('shared-controls.css'));
    const bar = G.tcMasterControlBarMarkup('masterPanel', {});
    const emitted = new Set();
    for (const m of bar.matchAll(/class="([^"]*)"/g)) {
      for (const c of m[1].trim().split(/\s+/)) if (c) emitted.add(c);
    }
    // EVERY class, not just the `master-*` ones. The first version filtered to
    // the bar's own prefix and therefore could not see the defect that actually
    // shipped: the pill emitted `engine-pill`, a class declared only in
    // style.css, so it was unstyled on the session page.
    //
    // The exemptions below are CHECKED, not asserted. A bare allow-list is the
    // mechanism that would hide the next `engine-pill`-shaped defect — so each
    // exempt class must still satisfy one of the three honest outcomes: it lives
    // in the shared sheet, or it is declared in BOTH page sheets (parity, the
    // older contract), or it is declared nowhere at all and is therefore a hook
    // needing no rule. What is forbidden is the fourth case: declared in exactly
    // one page sheet, which is what "unstyled on the other page" looks like.
    const style = strip(read('style.css'));
    const session = strip(read('session.css'));
    const has = (t, c) => new RegExp(`\\.${c}(?![\\w-])`).test(t);

    // Classes the bar emits purely as selector/JS hooks, carrying no styling of
    // their own. Each is a deliberate claim: `master-status-text` takes its
    // appearance from `.master-status-row`, and `medusa-head` is a positioning
    // hook whose visuals live on the `--in`/`--out` modifiers.
    const ACKNOWLEDGED_HOOKS = new Set(['master-status-text', 'medusa-head']);
    const bad = [];
    for (const c of [...emitted].sort()) {
      const inShared = has(css, c);
      const inStyle = has(style, c);
      const inSession = has(session, c);
      if (inShared) continue;                          // shared: the preferred home
      if (inStyle && inSession) continue;              // parity across both pages
      if (!inStyle && !inSession) {
        // Styled NOWHERE is a legitimate outcome — a pure selector hook — but it
        // has to be a claim someone made, not a bucket anything can fall into.
        // The three-way rule replaced a hand-written allow-list and, left open,
        // would pass a NEW emitted class styled nowhere: the one defect shape the
        // old list did catch. Naming them restores that without going back to
        // "trust me" for the classes that ARE styled.
        if (!ACKNOWLEDGED_HOOKS.has(c)) {
          bad.push(`${c}: styled nowhere and not acknowledged as a hook`);
        }
        continue;
      }
      bad.push(`${c}: shared=${inShared} style=${inStyle} session=${inSession}`);
    }
    assert.deepEqual(bad, [],
      'a class the shared bar emits must be shared, in parity across both page '
      + 'sheets, or styled nowhere — never declared on exactly one page');
  });
});

describe('#3218 tcSanitizeMasterAttachmentFilename', () => {
  it('passes an already-safe name through unchanged', () => {
    assert.equal(G.tcSanitizeMasterAttachmentFilename('notes.md'), 'notes.md');
  });

  it('turns a macOS screenshot name (spaces, internal dots) into a safe one', () => {
    assert.equal(
      G.tcSanitizeMasterAttachmentFilename('Screenshot 2026-11-22 at 9.15.00 PM.png'),
      'Screenshot-2026-11-22-at-9.15.00-PM.png'
    );
  });

  it('strips unicode and parentheses, collapsing the dashes they leave behind', () => {
    assert.equal(G.tcSanitizeMasterAttachmentFilename('my notes (draft) ☕.md'), 'my-notes-draft.md');
  });

  it('caps a long name at 128 chars, preserving the extension rather than truncating it away', () => {
    const long = `${'a'.repeat(200)}.png`;
    const result = G.tcSanitizeMasterAttachmentFilename(long);
    assert.equal(result.length, 128);
    assert.ok(result.endsWith('.png'), 'the extension must survive the truncation');
  });

  it('treats an extension longer than 16 chars as not being one, sanitizing the whole name as a bare stem', () => {
    const result = G.tcSanitizeMasterAttachmentFilename('report.notarealextension');
    assert.equal(result, 'report.notarealextension', 'short enough as a whole name to need no truncation, and the stray dot is a safe character either way');
  });

  it('a dot-only name (rejected outright by SAFE_FILENAME_RE) becomes "attachment"', () => {
    assert.equal(G.tcSanitizeMasterAttachmentFilename('.'), 'attachment');
    assert.equal(G.tcSanitizeMasterAttachmentFilename('..'), 'attachment');
    assert.equal(G.tcSanitizeMasterAttachmentFilename('...'), 'attachment');
  });

  it('an empty or missing name becomes "attachment" too', () => {
    assert.equal(G.tcSanitizeMasterAttachmentFilename(''), 'attachment');
    assert.equal(G.tcSanitizeMasterAttachmentFilename(undefined), 'attachment');
  });

  it('dedupes against a taken set with -2, -3, ... before the extension', () => {
    const taken = new Set(['notes.md']);
    const first = G.tcSanitizeMasterAttachmentFilename('notes.md', taken);
    assert.equal(first, 'notes-2.md');
    taken.add(first);
    const second = G.tcSanitizeMasterAttachmentFilename('notes.md', taken);
    assert.equal(second, 'notes-3.md');
  });

  it('never renames a name that is not actually in the taken set', () => {
    const taken = new Set(['other.md']);
    assert.equal(G.tcSanitizeMasterAttachmentFilename('notes.md', taken), 'notes.md');
  });

  it('every produced name clears the real SAFE_FILENAME_RE from lib/secure-clipboard.js', () => {
    const SAFE_FILENAME_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
    const names = [
      'Screenshot 2026-11-22 at 9.15.00 PM.png', 'my notes (draft) ☕.md', '.', '..', '...',
      '', undefined, `${'a'.repeat(200)}.png`, 'report.notarealextension', '日本語ファイル.txt'
    ];
    for (const n of names) {
      const result = G.tcSanitizeMasterAttachmentFilename(n);
      assert.match(result, SAFE_FILENAME_RE, `"${n}" -> "${result}"`);
    }
  });
});

describe('#3218 tcBindMasterDropzone', () => {
  // #3538: the overlay shows only for a drag over an open, connected,
  // rendered panel, at a point inside it. These fixtures make the panel
  // live and put the drag inside it; the #3538 block below covers every
  // case where it must not show.
  const PANEL_RECT = { left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 };
  const AT = { clientX: 10, clientY: 10 };
  /** @param {object} el - A mini-DOM element, made an open, connected, rendered panel. */
  function makeLive(el) {
    el.classList.add('open');
    el.isConnected = true;
    el.getBoundingClientRect = () => PANEL_RECT;
    return el;
  }
  /** Captures every listener a target registers, by type, without needing a real removeEventListener. */
  function captureAddEventListener(target) {
    const handlers = {};
    const real = typeof target.addEventListener === 'function' ? target.addEventListener.bind(target) : null;
    target.addEventListener = (type, fn) => {
      (handlers[type] = handlers[type] || []).push(fn);
      if (real) real(type, fn);
    };
    return handlers;
  }

  /**
   * Mounts `tcBindMasterDropzone` with capture already installed on every
   * target it will touch, including the overlay it creates internally —
   * `doc.createElement` is wrapped FIRST, so the very div the bind call
   * creates for the overlay is captured as it's made, not retroactively
   * (which would miss listeners already attached before the wrap ran).
   */
  function mountDropzone(onUpload) {
    const { doc, ids } = makeDocument(['masterPanel']);
    makeLive(ids.masterPanel);
    const docHandlers = captureAddEventListener(doc);
    const panelHandlers = captureAddEventListener(ids.masterPanel);
    let overlayHandlers = null;
    let overlay = null;
    const realCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = realCreateElement(tag);
      if (!overlayHandlers) { overlay = el; overlayHandlers = captureAddEventListener(el); }
      return el;
    };
    const bind = G.tcBindMasterDropzone({ doc, panelEl: ids.masterPanel, prefix: 'masterPanel', onUpload: onUpload || (() => {}) });
    return { doc, panel: ids.masterPanel, overlay, docHandlers, panelHandlers, overlayHandlers, bind };
  }

  it('creates a hidden overlay above the panel, mounted inside it', () => {
    const { panel, overlay } = mountDropzone();
    assert.ok(overlay, 'the overlay must be created');
    assert.equal(overlay.classList.contains('hidden'), true, 'hidden until a file drag is in flight');
    assert.ok(panel.childNodes.includes(overlay), 'the overlay mounts inside the panel');
  });

  it('dragenter carrying files on the document reveals the overlay; a non-file drag does not', () => {
    const { overlay, docHandlers } = mountDropzone();
    assert.ok(docHandlers.dragenter && docHandlers.dragenter.length, 'a dragenter listener must be registered on doc');
    docHandlers.dragenter[0]({ dataTransfer: { types: ['text/plain'] } });
    assert.equal(overlay.classList.contains('hidden'), true, 'a text-only drag must not reveal it');
    docHandlers.dragenter[0]({ ...AT, dataTransfer: { types: ['Files'] } });
    assert.equal(overlay.classList.contains('hidden'), false, 'a file drag must reveal it');
  });

  it('drop on the overlay delivers both non-image and image files, with sanitized names, and hides the overlay', () => {
    const uploaded = [];
    // `file.rawName` (set by #3218 R2's own in-place normalization), not
    // `file.name` — by the time `onUpload` runs, `file.name` has ALREADY
    // been overwritten to the sanitized value (BLOCKING 2), so reading it
    // here would just compare the sanitized name to itself.
    const { docHandlers, overlayHandlers, overlay } = mountDropzone((file, sanitized) => uploaded.push([file.rawName, sanitized]));
    docHandlers.dragenter[0]({ ...AT, dataTransfer: { types: ['Files'] } });
    assert.equal(overlay.classList.contains('hidden'), false, 'revealed before the drop');
    let prevented = false;
    const fileA = { name: 'notes (draft).log' };
    const fileB = { name: 'Screenshot 2026-11-22 at 9.15.00 PM.png' };
    overlayHandlers.drop[0]({ preventDefault: () => { prevented = true; }, dataTransfer: { files: [fileA, fileB] } });
    assert.equal(prevented, true, 'drop must prevent the browser\'s own navigate-to-file default');
    assert.equal(overlay.classList.contains('hidden'), true, 'hidden again once the drop is handled');
    assert.deepEqual(uploaded, [
      ['notes (draft).log', 'notes-draft.log'],
      ['Screenshot 2026-11-22 at 9.15.00 PM.png', 'Screenshot-2026-11-22-at-9.15.00-PM.png']
    ], 'both the non-image and the image file must be delivered, sanitized, never restricted to image/*');
    assert.equal(fileA.name, 'notes-draft.log', 'file.name itself must be normalized in place, for a 1-argument onUpload(file) caller');
    assert.equal(fileB.name, 'Screenshot-2026-11-22-at-9.15.00-PM.png');
  });

  // #3218 R2 BLOCKING 1: the same physical drop, bubbling from overlay to
  // panelEl exactly as a real DOM drop event would (both listeners
  // registered, overlay nested inside panelEl) — must upload each file
  // only ONCE, not twice.
  it('a drop on the overlay that then bubbles to panelEl (both listeners firing on the SAME event) uploads each file only once', () => {
    const uploaded = [];
    const { overlayHandlers, panelHandlers } = mountDropzone((file, sanitized) => uploaded.push(sanitized));
    const evt = { preventDefault: () => {}, dataTransfer: { files: [{ name: 'once.png' }] } };
    // A real bubble invokes the TARGET's listener first, then the
    // ancestor's, with the identical Event object throughout.
    overlayHandlers.drop[0](evt);
    panelHandlers.drop[0](evt);
    assert.deepEqual(uploaded, ['once.png'], 'exactly one upload, not two, for the one file in the one drop');
  });

  it('paste on the panel delivers both image and non-image clipboard files (clipboardData.files form)', () => {
    const uploaded = [];
    const { panelHandlers } = mountDropzone((file, sanitized) => uploaded.push([file.rawName, sanitized]));
    const fileA = { name: 'log (1).txt' };
    const fileB = { name: 'clip.png' };
    panelHandlers.paste[0]({ clipboardData: { files: [fileA, fileB] } });
    assert.deepEqual(uploaded, [['log (1).txt', 'log-1.txt'], ['clip.png', 'clip.png']]);
  });

  it('paste also reads clipboardData.items when .files is empty (the items.kind === "file" form)', () => {
    const uploaded = [];
    const { panelHandlers } = mountDropzone((file, sanitized) => uploaded.push([file.rawName, sanitized]));
    const fileItem = { kind: 'file', getAsFile: () => ({ name: 'pasted.png' }) };
    const textItem = { kind: 'string', getAsFile: () => null };
    panelHandlers.paste[0]({ clipboardData: { files: [], items: [textItem, fileItem] } });
    assert.deepEqual(uploaded, [['pasted.png', 'pasted.png']], 'only the file-kind item is delivered, the string item is not');
  });

  it('a drag leaving the panel/overlay itself hides the overlay; crossing a child inside it does not', () => {
    const { overlay, docHandlers, panelHandlers } = mountDropzone();
    docHandlers.dragenter[0]({ ...AT, dataTransfer: { types: ['Files'] } });
    assert.equal(overlay.classList.contains('hidden'), false);
    panelHandlers.dragleave[0]({ target: { id: 'some-unrelated-child' } });
    assert.equal(overlay.classList.contains('hidden'), false, 'leaving a child the drag merely crosses must not hide it');
    panelHandlers.dragleave[0]({ target: overlay });
    assert.equal(overlay.classList.contains('hidden'), true, 'leaving the overlay itself hides it');
  });

  it('returns a destroy() that does not throw even against a DOM with no removeEventListener', () => {
    const { bind } = mountDropzone();
    assert.doesNotThrow(() => bind.destroy());
  });

  // #3218 R4 WARNING: destroying the dropzone mid-drag (the surface it's
  // bound to unmounting while a file is still hovering over it) must not
  // leave the terminal iframe stuck at pointer-events: none forever, and
  // must leave the overlay hidden too.
  it('destroy() called mid-drag restores the frame\'s pointer-events and hides the overlay', () => {
    const { doc, ids } = makeDocument(['masterPanel', 'masterFrame']);
    makeLive(ids.masterPanel);
    ids.masterFrame.style = {};
    const docHandlers = captureAddEventListener(doc);
    let overlay = null;
    const realCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = realCreateElement(tag);
      if (!overlay) overlay = el;
      return el;
    };
    const bind = G.tcBindMasterDropzone({ doc, panelEl: ids.masterPanel, prefix: 'masterPanel', onUpload: () => {} });
    docHandlers.dragenter[0]({ ...AT, dataTransfer: { types: ['Files'] } });
    assert.equal(overlay.classList.contains('hidden'), false, 'revealed mid-drag, before destroy');
    assert.equal(ids.masterFrame.style.pointerEvents, 'none');
    assert.doesNotThrow(() => bind.destroy());
    assert.equal(ids.masterFrame.style.pointerEvents, '', 'restored, not left stuck at none');
    assert.equal(overlay.classList.contains('hidden'), true, 'hidden again after destroy');
  });

  // #3218 R5 BLOCKING: a real drag fires `dragenter` once, then `dragover`
  // repeatedly for as long as it continues — `show()` must capture the
  // frame's pre-existing pointerEvents ONLY on the hidden-to-visible
  // transition, not re-capture it (from its OWN already-'none' value) on
  // every subsequent dragover, or the restore on drop/destroy restores
  // 'none' instead of what was really there before the drag started.
  it('dragenter -> repeated dragover -> drop restores the frame\'s PRE-DRAG pointer-events, not "none" re-captured mid-drag', () => {
    const { doc, ids } = makeDocument(['masterPanel', 'masterFrame']);
    makeLive(ids.masterPanel);
    ids.masterFrame.style = { pointerEvents: 'auto' };
    const docHandlers = captureAddEventListener(doc);
    const panelHandlers = captureAddEventListener(ids.masterPanel);
    G.tcBindMasterDropzone({ doc, panelEl: ids.masterPanel, prefix: 'masterPanel', onUpload: () => {} });
    docHandlers.dragenter[0]({ ...AT, dataTransfer: { types: ['Files'] } });
    assert.equal(ids.masterFrame.style.pointerEvents, 'none', 'disabled after dragenter');
    // Several dragover events, as a real drag would keep firing while it
    // continues over the panel — each must be a no-op on the capture.
    panelHandlers.dragover[0]({ ...AT, preventDefault: () => {}, dataTransfer: { types: ['Files'] } });
    panelHandlers.dragover[0]({ ...AT, preventDefault: () => {}, dataTransfer: { types: ['Files'] } });
    panelHandlers.dragover[0]({ ...AT, preventDefault: () => {}, dataTransfer: { types: ['Files'] } });
    assert.equal(ids.masterFrame.style.pointerEvents, 'none', 'still disabled mid-drag');
    panelHandlers.drop[0]({ preventDefault: () => {}, dataTransfer: { files: [] } });
    assert.equal(ids.masterFrame.style.pointerEvents, 'auto', 'restored to the PRE-DRAG value, not "none"');
  });

  it('dragenter -> repeated dragover -> destroy() restores the frame\'s PRE-DRAG pointer-events, not "none" re-captured mid-drag', () => {
    const { doc, ids } = makeDocument(['masterPanel', 'masterFrame']);
    makeLive(ids.masterPanel);
    ids.masterFrame.style = { pointerEvents: 'auto' };
    const docHandlers = captureAddEventListener(doc);
    const panelHandlers = captureAddEventListener(ids.masterPanel);
    const bind = G.tcBindMasterDropzone({ doc, panelEl: ids.masterPanel, prefix: 'masterPanel', onUpload: () => {} });
    docHandlers.dragenter[0]({ ...AT, dataTransfer: { types: ['Files'] } });
    panelHandlers.dragover[0]({ ...AT, preventDefault: () => {}, dataTransfer: { types: ['Files'] } });
    panelHandlers.dragover[0]({ ...AT, preventDefault: () => {}, dataTransfer: { types: ['Files'] } });
    assert.equal(ids.masterFrame.style.pointerEvents, 'none');
    assert.doesNotThrow(() => bind.destroy());
    assert.equal(ids.masterFrame.style.pointerEvents, 'auto', 'restored to the PRE-DRAG value, not "none"');
  });

  it('does nothing and never throws when doc/panelEl/onUpload are missing', () => {
    assert.doesNotThrow(() => G.tcBindMasterDropzone({}));
    assert.doesNotThrow(() => G.tcBindMasterDropzone({ doc: makeDocument([]).doc }));
  });

  // #3218 R2 BLOCKING (R-Gate R2): the dashboard surface (#masterPanel +
  // #masterFrame) — neither has its own `position` rule in production, so
  // the overlay's `position: absolute; inset: 0` must get one from here,
  // and the iframe itself must go pointer-events: none while a drag is
  // live, not just rely on the overlay's z-index.
  it('dashboard surface: positions the unpositioned panel, and disables/restores the frame\'s pointer-events across show/hide', () => {
    const { doc, ids } = makeDocument(['masterPanel', 'masterFrame']);
    makeLive(ids.masterPanel);
    ids.masterPanel.style = {};
    ids.masterFrame.style = {};
    const docHandlers = captureAddEventListener(doc);
    const panelHandlers = captureAddEventListener(ids.masterPanel);
    G.tcBindMasterDropzone({ doc, panelEl: ids.masterPanel, prefix: 'masterPanel', onUpload: () => {} });
    assert.equal(ids.masterPanel.style.position, 'relative', 'the panel must become a positioned containing block');
    docHandlers.dragenter[0]({ ...AT, dataTransfer: { types: ['Files'] } });
    assert.equal(ids.masterFrame.style.pointerEvents, 'none', 'the iframe must stop intercepting pointer input while a drag is live');
    panelHandlers.drop[0]({ preventDefault: () => {}, dataTransfer: { files: [] } });
    assert.equal(ids.masterFrame.style.pointerEvents, '', 'restored once the drop is handled (even an empty one)');
  });

  // The drawer surface (#masterDrawer + its #masterDrawerFrameWrap +
  // #masterDrawerFrame) is the OTHER shape: #masterDrawer is already
  // `position: fixed` via its own stylesheet rule and must be left alone,
  // while the frame's actual parent (the wrap, not the drawer itself) is
  // the one that needs the fix.
  it('drawer surface: leaves an already-positioned panel alone, positions the frame\'s real (non-panel) parent, and still toggles pointer-events', () => {
    const { doc, ids } = makeDocument(['masterDrawer', 'masterDrawerFrameWrap', 'masterDrawerFrame']);
    makeLive(ids.masterDrawer);
    ids.masterDrawer.style = { position: 'fixed' };
    ids.masterDrawerFrameWrap.style = {};
    ids.masterDrawerFrame.style = {};
    ids.masterDrawerFrameWrap.appendChild(ids.masterDrawerFrame);
    const docHandlers = captureAddEventListener(doc);
    const panelHandlers = captureAddEventListener(ids.masterDrawer);
    G.tcBindMasterDropzone({ doc, panelEl: ids.masterDrawer, prefix: 'masterDrawer', onUpload: () => {} });
    assert.equal(ids.masterDrawer.style.position, 'fixed', 'already positioned via its own stylesheet rule — must not be downgraded to relative');
    assert.equal(ids.masterDrawerFrameWrap.style.position, 'relative', 'the frame\'s REAL parent (not the panel) is what needed the fix');
    docHandlers.dragenter[0]({ ...AT, dataTransfer: { types: ['Files'] } });
    assert.equal(ids.masterDrawerFrame.style.pointerEvents, 'none');
    panelHandlers.drop[0]({ preventDefault: () => {}, dataTransfer: { files: [] } });
    assert.equal(ids.masterDrawerFrame.style.pointerEvents, '');
  });
});

describe('#3538 tcBindMasterDropzone: the overlay never sticks over Admin Fleet', () => {
  const PANEL_RECT = { left: 100, top: 50, right: 500, bottom: 350, width: 400, height: 300 };
  const INSIDE = { clientX: 200, clientY: 100 };
  const OUTSIDE = { clientX: 20, clientY: 20 };
  const files = (at) => Object.assign({ dataTransfer: { types: ['Files'] } }, at);

  /**
   * A target that records every listener it is given and every one removed,
   * with its capture flag, and can dispatch to what is still registered.
   * @param {object} target
   * @returns {{on: Function, live: Function, added: Array, removed: Array}}
   */
  function record(target) {
    const added = [];
    const removed = [];
    const realAdd = typeof target.addEventListener === 'function' ? target.addEventListener.bind(target) : null;
    target.addEventListener = (type, fn, opt) => { added.push({ type, fn, capture: opt === true }); if (realAdd) realAdd(type, fn, opt); };
    target.removeEventListener = (type, fn, opt) => { removed.push({ type, fn, capture: opt === true }); };
    const live = () => added.filter((a) => !removed.some((r) => r.type === a.type && r.fn === a.fn && r.capture === a.capture));
    const on = (type, evt) => { for (const a of live().filter((x) => x.type === type)) a.fn(evt); };
    return { on, live, added, removed };
  }

  /**
   * Mount on a stand-in Master panel and frame, with a recorded document,
   * window, panel and overlay.
   * @param {{open?: boolean, connected?: boolean, rect?: object|null}} [opts]
   */
  function mount(opts) {
    const o = Object.assign({ open: true, connected: true, rect: PANEL_RECT }, opts);
    const { doc, ids } = makeDocument(['masterPanel', 'masterFrame']);
    const panel = ids.masterPanel;
    const frame = ids.masterFrame;
    frame.style = { pointerEvents: 'auto' };
    if (o.open) panel.classList.add('open');
    panel.isConnected = o.connected;
    if (o.rect !== null) panel.getBoundingClientRect = () => o.rect;
    const win = {};
    const d = record(doc);
    const w = record(win);
    const p = record(panel);
    let overlay = null;
    let ov = null;
    const realCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = realCreateElement(tag);
      // A browser element always has a style object; this stand-in's does not.
      if (!el.style) el.style = {};
      if (!overlay) { overlay = el; ov = record(el); }
      return el;
    };
    const uploaded = [];
    const bind = G.tcBindMasterDropzone({ doc, win, panelEl: panel, frameEl: frame, prefix: 'masterPanel', onUpload: (f, n) => uploaded.push(n) });
    const shown = () => !overlay.classList.contains('hidden');
    return { doc, win, panel, frame, overlay, d, w, p, ov, bind, uploaded, shown };
  }

  /** Start a live drag over the open panel. */
  function activate(m) {
    m.d.on('dragenter', files(INSIDE));
    assert.equal(m.shown(), true, 'precondition: the drag over the open panel shows the overlay');
    assert.equal(m.frame.style.pointerEvents, 'none');
  }

  it('REGRESSION: a file drag anywhere in the tab while the panel is CLOSED never shows it or touches the frame', () => {
    const m = mount({ open: false });
    m.d.on('dragenter', files(INSIDE));
    m.p.on('dragover', Object.assign({ preventDefault: () => {} }, files(INSIDE)));
    assert.equal(m.shown(), false);
    assert.equal(m.frame.style.pointerEvents, 'auto', 'Admin Fleet stays interactive');
  });

  it('REGRESSION: with the panel open, a drag OUTSIDE its rect never shows it', () => {
    const m = mount();
    m.d.on('dragenter', files(OUTSIDE));
    assert.equal(m.shown(), false);
    assert.equal(m.frame.style.pointerEvents, 'auto');
  });

  it('fails closed: no coordinates, an empty rect, no rect at all, or a disconnected panel never shows it', () => {
    for (const [label, opts, evt] of [
      ['no coordinates', {}, files({})],
      ['non-numeric coordinates', {}, files({ clientX: 'x', clientY: null })],
      ['an empty rect', { rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } }, files({ clientX: 0, clientY: 0 })],
      ['no getBoundingClientRect', { rect: null }, files(INSIDE)],
      ['a disconnected panel', { connected: false }, files(INSIDE)],
      ['an unknown connection state', { connected: undefined }, files(INSIDE)]
    ]) {
      const m = mount(opts);
      m.d.on('dragenter', evt);
      assert.equal(m.shown(), false, label);
      assert.equal(m.frame.style.pointerEvents, 'auto', label);
    }
  });

  it('a drag that moves off the panel onto the rest of the tab hides it again', () => {
    const m = mount();
    activate(m);
    m.d.on('dragenter', files(OUTSIDE));
    assert.equal(m.shown(), false);
    assert.equal(m.frame.style.pointerEvents, 'auto');
  });

  for (const [label, fire] of [
    ['a drop anywhere on the document (capture phase)', (m) => m.d.on('drop', { dataTransfer: { files: [] } })],
    ['a drop on the window', (m) => m.w.on('drop', { dataTransfer: { files: [] } })],
    ['dragend', (m) => m.d.on('dragend', {})],
    ['the window losing focus', (m) => m.w.on('blur', {})],
    ['Escape', (m) => m.d.on('keydown', { key: 'Escape' })],
    ['the drag leaving the window (dragleave with no relatedTarget)', (m) => m.d.on('dragleave', { relatedTarget: null })],
    ['a click on the overlay', (m) => m.ov.on('click', {})]
  ]) {
    it(`REGRESSION: ${label} hides it and restores the frame's pre-drag pointer-events`, () => {
      const m = mount();
      activate(m);
      fire(m);
      assert.equal(m.shown(), false);
      assert.equal(m.frame.style.pointerEvents, 'auto', 'restored to what it was, never left at none');
    });
  }

  it('the document drop and keydown listeners are capture-phase, so a handler that stops propagation cannot strand it', () => {
    const m = mount();
    const cap = (type) => m.d.added.find((a) => a.type === type);
    assert.equal(cap('drop').capture, true);
    assert.equal(cap('keydown').capture, true);
  });

  it('a dragleave that moves to another element inside the window does not hide it', () => {
    const m = mount();
    activate(m);
    m.d.on('dragleave', { relatedTarget: { id: 'some-element' } });
    assert.equal(m.shown(), true);
  });

  it('Escape while inactive, or another key while active, changes nothing', () => {
    const m = mount();
    assert.doesNotThrow(() => m.d.on('keydown', { key: 'Escape' }));
    assert.equal(m.frame.style.pointerEvents, 'auto');
    assert.equal(m.shown(), false);
    activate(m);
    m.d.on('keydown', { key: 'Enter' });
    assert.equal(m.shown(), true, 'only Escape ends the drag');
  });

  it('cleanup is idempotent and nested paths still restore the PRE-DRAG value; a new drag after it works again', () => {
    const m = mount();
    activate(m);
    m.d.on('dragend', {});
    m.w.on('blur', {});
    m.d.on('dragleave', { relatedTarget: null });
    m.ov.on('click', {});
    assert.equal(m.frame.style.pointerEvents, 'auto', 'never re-captured as none by a second hide');
    m.frame.style.pointerEvents = 'initial';
    activate(m);
    m.d.on('drop', { dataTransfer: { files: [] } });
    assert.equal(m.frame.style.pointerEvents, 'initial', 'the second drag captured its own pre-drag value');
  });

  it('a real drop on the overlay still uploads exactly once, after the document capture listener has hidden it', () => {
    const m = mount();
    activate(m);
    const evt = { preventDefault: () => {}, dataTransfer: { files: [{ name: 'a b.png' }] } };
    m.d.on('drop', evt);
    m.ov.on('drop', evt);
    m.p.on('drop', evt);
    assert.deepEqual(m.uploaded, ['a-b.png']);
    assert.equal(m.shown(), false);
    assert.equal(m.frame.style.pointerEvents, 'auto');
  });

  it('destroy() removes every document, window, panel and overlay listener it added', () => {
    const m = mount();
    m.bind.destroy();
    for (const [name, r] of [['document', m.d], ['window', m.w], ['panel', m.p], ['overlay', m.ov]]) {
      assert.deepEqual(r.live().map((a) => a.type), [], `${name} listeners left behind`);
    }
    assert.ok(m.w.added.length >= 2, 'the window listeners were installed in the first place');
  });

  it('while active the overlay is visibly a drop target: a dashed border and a label; it stays aria-hidden', () => {
    const m = mount();
    assert.match(String(m.overlay.style.border), /dashed/);
    const label = m.overlay.childNodes.find((c) => c.className === 'master-dropzone-label');
    assert.ok(label, 'the label is mounted inside the overlay');
    assert.equal(label.textContent, 'Drop files to attach to Admin-PM');
    assert.equal(m.overlay.getAttribute('aria-hidden'), 'true');
    assert.equal(m.shown(), false, 'and it is hidden until a drag is over the open panel');
  });
});

describe('Car V6510-W1-D: animated ellipsis loading indicator (#3207)', () => {
  it('tcV6AnimatedEllipsisMarkup normalizes trailing dots/ellipsis to the bare stem', () => {
    assert.match(G.tcV6AnimatedEllipsisMarkup('Loading chat...'), /data-v6-loading-stem="Loading chat"/);
    assert.match(G.tcV6AnimatedEllipsisMarkup('Connecting…'), /data-v6-loading-stem="Connecting"/);
    assert.match(G.tcV6AnimatedEllipsisMarkup('Starting session.'), /data-v6-loading-stem="Starting session"/);
    assert.match(G.tcV6AnimatedEllipsisMarkup('Retrieving history'), /data-v6-loading-stem="Retrieving history"/);
  });

  it('tcV6AnimatedEllipsisMarkup renders the label, a static ellipsis span, and the right ARIA/role scaffolding', () => {
    const html = G.tcV6AnimatedEllipsisMarkup('Refreshing usage...');
    assert.match(html, /<span class="v6-loading-indicator" role="status" aria-live="polite"/);
    assert.match(html, /data-v6-loading-state="loading"/);
    assert.match(html, /<span class="v6-loading-label">Refreshing usage<\/span>/);
    assert.match(html, /<span class="v6-loading-ellipsis" aria-hidden="true">\.\.\.<\/span>/);
  });

  it('tcV6AnimatedEllipsisMarkup escapes a custom label', () => {
    assert.match(G.tcV6AnimatedEllipsisMarkup('<b>hi</b>...'), /&lt;b&gt;hi&lt;\/b&gt;/);
    assert.doesNotMatch(G.tcV6AnimatedEllipsisMarkup('<b>hi</b>...'), /<b>hi<\/b>/);
  });

  /**
   * A controller mount with fully injected, synchronous-capture timers, so
   * the test drives ticks itself rather than racing a real one.
   * @param {object} [extra] - Extra options merged over the defaults.
   * @returns {{doc: object, root: object, ctrl: object, tick: () => void,
   *   clearedId: *}}
   */
  function mountEllipsis(extra) {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    let intervalFn = null;
    const state = { clearedId: null };
    const ctrl = G.tcV6CreateAnimatedEllipsisController(Object.assign({
      doc, containerEl: root, label: 'Loading chat...', intervalMs: 350,
      setInterval: (fn) => { intervalFn = fn; return 'timer-1'; },
      clearInterval: (id) => { state.clearedId = id; }
    }, extra || {}));
    return { doc, root, ctrl, tick: () => intervalFn(), state };
  }

  it('cycles the ellipsis . -> .. -> ... -> . on each tick, wrapping back to one dot', () => {
    const { root, tick } = mountEllipsis();
    const el = () => root.querySelector('.v6-loading-ellipsis');
    assert.equal(el().textContent, '...', 'mounts at the full 3 dots, matching the markup function\'s own static form');
    tick();
    assert.equal(el().textContent, '.');
    tick();
    assert.equal(el().textContent, '..');
    tick();
    assert.equal(el().textContent, '...');
    tick();
    assert.equal(el().textContent, '.', 'wraps back to one dot rather than growing past three');
  });

  it('setLabel updates the stem immediately, without disturbing the ellipsis animation', () => {
    const { root, ctrl, tick } = mountEllipsis();
    tick();
    const dotsBefore = root.querySelector('.v6-loading-ellipsis').textContent;
    ctrl.setLabel('Still loading...');
    assert.equal(root.querySelector('.v6-loading-label').textContent, 'Still loading');
    assert.equal(root.querySelector('.v6-loading-indicator').getAttribute('data-v6-loading-stem'), 'Still loading');
    assert.equal(root.querySelector('.v6-loading-ellipsis').textContent, dotsBefore, 'the ellipsis cadence itself is untouched by a label change');
  });

  it('stop() clears the timer and leaves the last-rendered state in place', () => {
    const { root, ctrl, state } = mountEllipsis();
    ctrl.stop();
    assert.equal(state.clearedId, 'timer-1');
    assert.ok(root.querySelector('.v6-loading-indicator'), 'stop() does not tear down the indicator itself');
    ctrl.stop();
    assert.equal(state.clearedId, 'timer-1', 'idempotent — a second stop() is a no-op, not a double-clear');
  });

  it('fail() stops the animation and replaces the indicator with an actionable .v6-loading-error, wiring the given onRetry', () => {
    const { root, ctrl, state } = mountEllipsis();
    let retried = 0;
    ctrl.fail('Could not reach the server.', { onRetry: () => { retried += 1; } });
    assert.equal(state.clearedId, 'timer-1', 'fail() stops the timer, same as stop()');
    assert.doesNotMatch(root.innerHTML, /v6-loading-indicator/, 'the loading indicator itself is gone');
    const err = root.querySelector('.v6-loading-error');
    assert.ok(err, root.innerHTML);
    assert.equal(err.getAttribute('role'), 'alert');
    assert.equal(err.textContent, 'Could not reach the server.');
    const btn = root.querySelector('.v6-loading-retry-btn');
    assert.ok(btn);
    btn.dispatch('click');
    assert.equal(retried, 1);
  });

  it('fail() with no retry callback shows the message alone, no button', () => {
    const { root, ctrl } = mountEllipsis();
    ctrl.fail('Could not reach the server.');
    assert.ok(root.querySelector('.v6-loading-error'));
    assert.equal(root.querySelector('.v6-loading-retry-btn'), null);
  });

  it('prefers-reduced-motion (explicit opt) never starts a timer and renders a static ellipsis', () => {
    let setIntervalCalled = false;
    const { root } = mountEllipsis({
      prefersReducedMotion: true,
      setInterval: () => { setIntervalCalled = true; return 'x'; }
    });
    assert.equal(setIntervalCalled, false);
    assert.equal(root.querySelector('.v6-loading-ellipsis').textContent, '...');
  });

  it('prefers-reduced-motion, read from win.matchMedia, has the same effect as the explicit option', () => {
    let setIntervalCalled = false;
    const win = { matchMedia: (q) => ({ matches: /reduce/.test(q) }) };
    const { root } = mountEllipsis({
      win, prefersReducedMotion: undefined,
      setInterval: () => { setIntervalCalled = true; return 'x'; }
    });
    assert.equal(setIntervalCalled, false);
    assert.equal(root.querySelector('.v6-loading-ellipsis').textContent, '...');
  });
});

describe('Car V6510-W1-D: tcV6FormatResetCountdown (#3209)', () => {
  const NOW = Date.UTC(2026, 10, 23, 0, 0, 0);

  it('formats days+hours, hours+minutes, and minutes-only countdowns', () => {
    assert.equal(G.tcV6FormatResetCountdown(NOW + 4 * 3600000 + 48 * 60000, NOW), 'resets in 4h 48m');
    assert.equal(G.tcV6FormatResetCountdown(NOW + 3 * 86400000 + 12 * 3600000, NOW), 'resets in 3d 12h');
    assert.equal(G.tcV6FormatResetCountdown(NOW + 42 * 60000, NOW), 'resets in 42m');
  });

  it('reads an ISO string the same way as epoch milliseconds', () => {
    const iso = new Date(NOW + 90 * 60000).toISOString();
    assert.equal(G.tcV6FormatResetCountdown(iso, NOW), 'resets in 1h 30m');
  });

  it('reports "resetting soon" at or past the reset time', () => {
    assert.equal(G.tcV6FormatResetCountdown(NOW, NOW), 'resetting soon');
    assert.equal(G.tcV6FormatResetCountdown(NOW - 1000, NOW), 'resetting soon');
  });

  it('returns an empty string for nothing to parse', () => {
    assert.equal(G.tcV6FormatResetCountdown(null, NOW), '');
    assert.equal(G.tcV6FormatResetCountdown(undefined, NOW), '');
    assert.equal(G.tcV6FormatResetCountdown('not a date', NOW), '');
  });

  it('R2 BLOCKING 2: an exact hour (or exact N hours) reads "Nh 0m", not "Nh 1m" -- the minutes-only clamp must not leak into the hours branch', () => {
    assert.equal(G.tcV6FormatResetCountdown(NOW + 3600000, NOW), 'resets in 1h 0m');
    assert.equal(G.tcV6FormatResetCountdown(NOW + 2 * 3600000, NOW), 'resets in 2h 0m');
  });

  it('R2 BLOCKING 2: under a minute remaining still reads "resets in 1m", never "resets in 0m"', () => {
    assert.equal(G.tcV6FormatResetCountdown(NOW + 30000, NOW), 'resets in 1m');
  });
});

describe('Car V6510-W1-D: tcV6RenderEngineUsageCardMarkup (#3209)', () => {
  const NOW = Date.UTC(2026, 10, 23, 0, 0, 0);

  it('renders a provider-probed card with its title, source badge, and last-probed timestamp', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('claude', {
      weeklyRemainingPct: 62, fiveHourRemainingPct: 88,
      weeklyResetAt: NOW + 3 * 86400000, fiveHourResetAt: NOW + 4 * 3600000 + 48 * 60000,
      source: 'probed', lastSuccessObservedAt: '2026-11-23T00:00:00.000Z'
    }, { fiveHour: 12000, weekly: 88000, activeSessions: 2 }, { nowMs: NOW });
    assert.match(html, /<section class="v6-usage-engine-card" data-usage-provider="claude">/);
    assert.match(html, /<h4 class="v6-usage-card-title">Claude<\/h4>/);
    assert.match(html, /<span class="v6-usage-source-badge--probed">Provider Probed<\/span>/);
    assert.match(html, /v6-usage-last-probed">Last probed: 2026-11-23T00:00:00\.000Z/);
  });

  it('renders codex and antigravity with their own titles, and a Local Estimate badge when unprobed', () => {
    const codex = G.tcV6RenderEngineUsageCardMarkup('codex', { source: 'estimated' }, null, { nowMs: NOW });
    assert.match(codex, /data-usage-provider="codex"/);
    assert.match(codex, /<h4 class="v6-usage-card-title">Codex<\/h4>/);
    assert.match(codex, /v6-usage-source-badge--estimated">Local Estimate</);
    const gravity = G.tcV6RenderEngineUsageCardMarkup('antigravity', { source: 'estimated' }, null, { nowMs: NOW });
    assert.match(gravity, /<h4 class="v6-usage-card-title">Antigravity<\/h4>/);
  });

  it('renders distinct, aligned 5-Hour and Weekly quota window rows with progress bars and % left badges', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('claude', {
      weeklyRemainingPct: 62, fiveHourRemainingPct: 88,
      weeklyResetAt: NOW + 3 * 86400000, fiveHourResetAt: NOW + 48 * 60000
    }, null, { nowMs: NOW });
    assert.match(html, /<div class="v6-usage-window-row" data-usage-window="five-hour">[\s\S]*?5-Hour Quota Window[\s\S]*?width: 88%[\s\S]*?88% left[\s\S]*?resets in 48m/);
    assert.match(html, /<div class="v6-usage-window-row" data-usage-window="weekly">[\s\S]*?Weekly Quota Window[\s\S]*?width: 62%[\s\S]*?62% left[\s\S]*?resets in 3d 0h/);
  });

  it('shows "—" instead of a percentage when a window\'s remaining pct is unknown', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('claude', { weeklyRemainingPct: null, fiveHourRemainingPct: undefined }, null, { nowMs: NOW });
    assert.match(html, /data-usage-window="five-hour">[\s\S]*?width: 0%[\s\S]*?<span class="v6-usage-pct-left">—<\/span>/);
    assert.match(html, /data-usage-window="weekly">[\s\S]*?width: 0%[\s\S]*?<span class="v6-usage-pct-left">—<\/span>/);
  });

  it('renders a sub-tier breakdown list only when probeReading.subTiers is non-empty (Claude\'s Fable, Antigravity\'s Claude & GPT models)', () => {
    const withTiers = G.tcV6RenderEngineUsageCardMarkup('claude', {
      subTiers: { Fable: { fiveHourRemainingPct: 50, weeklyRemainingPct: 70 } }
    }, null, { nowMs: NOW });
    assert.match(withTiers, /<ul class="v6-usage-subtiers"><li data-usage-subtier="Fable">/);
    assert.match(withTiers, /Fable · 5h[\s\S]*?width: 50%/);
    assert.match(withTiers, /Fable · Weekly[\s\S]*?width: 70%/);
    const withoutTiers = G.tcV6RenderEngineUsageCardMarkup('codex', {}, null, { nowMs: NOW });
    assert.doesNotMatch(withoutTiers, /v6-usage-subtiers/);
  });

  it('keeps Local Transcript Token & Session Aggregates visually separate from the provider-probed percentages', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('claude', { weeklyRemainingPct: 62 }, { fiveHour: 12000, weekly: 88000, activeSessions: 3 }, { nowMs: NOW });
    assert.match(html, /<div class="v6-usage-local-estimates">[\s\S]*?Local Transcript Token &amp; Session Aggregates[\s\S]*?5h tokens: 12000[\s\S]*?Weekly tokens: 88000[\s\S]*?Active sessions: 3[\s\S]*?<\/div>/);
  });

  it('defaults token aggregates to 0 when no tokenEstimate is given', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('claude', {}, null, { nowMs: NOW });
    assert.match(html, /5h tokens: 0/);
    assert.match(html, /Weekly tokens: 0/);
    assert.match(html, /Active sessions: 0/);
  });

  it('shows a degraded-refresh note, with the real error text, while still keeping the preserved quota bars visible', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('claude', {
      weeklyRemainingPct: 62, fiveHourRemainingPct: 88, refreshDegraded: true, lastRefreshError: 'probe timed out'
    }, null, { nowMs: NOW });
    assert.match(html, /<p class="v6-usage-degraded-note" role="alert">probe timed out<\/p>/);
    assert.match(html, /width: 88%/, 'the 5h bar is still rendered, not hidden by the degraded note');
    assert.match(html, /width: 62%/, 'the weekly bar is still rendered, not hidden by the degraded note');
  });

  it('shows a generic degraded note when refreshDegraded is set but no specific error message is given', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('claude', { refreshDegraded: true }, null, { nowMs: NOW });
    assert.match(html, /v6-usage-degraded-note" role="alert">Usage refresh degraded/);
  });

  it('shows no degraded note at all when the refresh is healthy', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('claude', { weeklyRemainingPct: 62 }, null, { nowMs: NOW });
    assert.doesNotMatch(html, /v6-usage-degraded-note/);
  });

  it('R2 BLOCKING 1: a real persisted probe snapshot (lib/usage-windows.js#getUsageProbeSnapshot\'s own shape) reads as Provider Probed, with its own observedAt as the last-probed timestamp', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('claude', {
      provider: 'claude', status: 'configured', source: 'cli-print', observedAt: '2026-11-23T08:00:00Z',
      fiveHourRemainingPct: 82, weeklyRemainingPct: 64
    }, null, { nowMs: NOW });
    assert.match(html, /v6-usage-source-badge--probed">Provider Probed/);
    assert.match(html, /v6-usage-last-probed">Last probed: 2026-11-23T08:00:00Z/);
  });

  it('R2 BLOCKING 1: a real probe failure (status !== "configured", source: "none", a real error message) shows the degraded note', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('codex', {
      provider: 'codex', status: 'not-configured', source: 'none', observedAt: '2026-11-23T08:05:00Z', error: 'Timed out'
    }, null, { nowMs: NOW });
    assert.match(html, /v6-usage-degraded-note" role="alert">Timed out<\/p>/);
    assert.match(html, /v6-usage-last-probed">Last probed: 2026-11-23T08:05:00Z/, 'observedAt still shows, even though this reading never configured');
    assert.doesNotMatch(html, /v6-usage-source-badge--probed/, 'a failed probe is not "Provider Probed" -- there is no reading to show as probed');
  });

  it('R2 Ruling A956: a sub-tier label containing & escapes exactly once, never doubled', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('antigravity', {
      subTiers: { 'Claude & GPT models': { fiveHourRemainingPct: 50, weeklyRemainingPct: 70 } }
    }, null, { nowMs: NOW });
    assert.match(html, /Claude &amp; GPT models/);
    assert.doesNotMatch(html, /&amp;amp;/);
  });
});

// ── #3541 — the deferred-provider onKilled hook ──
//
// public/ui.js's own harmless R15 onKilled consumers (Refs #3541, Dual-PRR
// reviewed on PR #3798) tolerate this callback existing before this provider
// did; this is the provider side, landing after that PR merged. The property
// under guard: `onKilled` fires exactly once, and ONLY when `killMaster`
// confirms an affirmative kill (`result.killed === true`) — never on a
// decline, a refusal/null/error response, a kill that found nothing running,
// or a thrown/rejected `apiMutate` call.
describe('#3541 tcCreateMasterControlBar: deps.onKilled fires only on an affirmative kill', () => {
  /** Let every already-resolved promise in the kill chain settle. */
  const flush = () => new Promise((r) => setTimeout(r, 0));

  /**
   * A minimal mounted bar, confirmation always accepted, with a controllable
   * `apiMutate` for the kill route alone.
   * @param {{killResult?: *}} [opts]
   * @returns {{el: Function, onKilledCalls: number[]}}
   */
  function mountedKillBar(opts = {}) {
    const prefix = 'masterPanel';
    const { doc, ids } = makeDocument([prefix + 'Bar']);
    withIdParsingInnerHTML(ids[prefix + 'Bar'], doc);
    const api = async () => ({ settings: null });
    const onKilledCalls = [];
    const apiMutate = async (urlPath) => {
      if (urlPath !== '/api/master/kill') return { ok: true };
      return 'killResult' in opts ? opts.killResult : { killed: true, wasRunning: true };
    };
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: prefix + 'Bar', prefix, title: 'M', api, apiMutate,
      confirm: () => true,
      onKilled: () => onKilledCalls.push(1)
    });
    bar.mount();
    return { el: (suffix) => doc.getElementById(prefix + suffix), onKilledCalls };
  }

  /**
   * Same as {@link mountedKillBar}, but also captures the REAL `click`
   * listener `mount()` registers on KillBtn (`killMaster` itself), by
   * wrapping `doc._register` before mounting -- `withIdParsingInnerHTML`'s
   * own `innerHTML` setter calls `_register` for every id BEFORE `mount()`
   * calls `kill.addEventListener('click', killMaster)` on that same
   * element, so the wrap is already in place by the time it happens. This
   * gives the test the handler's OWN returned promise (discarded by a
   * normal `dispatch`, which calls listeners via a bare `forEach` the same
   * way a real browser's dispatch does), so a throw/rejection can be
   * awaited and asserted on directly rather than surfacing as this
   * process's own `unhandledRejection` -- a crash `node --test` attributes
   * to the test as a failure regardless of any listener the test itself adds.
   * @param {{killResult?: *, throwOnKill?: boolean}} [opts]
   * @returns {{clickKill: () => Promise<void>, onKilledCalls: number[]}}
   */
  function mountedKillBarCapturingClick(opts = {}) {
    const prefix = 'masterPanel';
    const { doc, ids } = makeDocument([prefix + 'Bar']);
    withIdParsingInnerHTML(ids[prefix + 'Bar'], doc);
    let captured = null;
    const originalRegister = doc._register.bind(doc);
    doc._register = (el) => {
      originalRegister(el);
      if (el.id !== prefix + 'KillBtn') return;
      const originalAdd = el.addEventListener.bind(el);
      el.addEventListener = (type, fn) => {
        if (type === 'click') captured = fn;
        originalAdd(type, fn);
      };
    };
    const onKilledCalls = [];
    const apiMutate = async (urlPath) => {
      if (urlPath !== '/api/master/kill') return { ok: true };
      if (opts.throwOnKill) throw new Error('network exploded');
      return 'killResult' in opts ? opts.killResult : { killed: true, wasRunning: true };
    };
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: prefix + 'Bar', prefix, title: 'M',
      api: async () => ({ settings: null }), apiMutate,
      confirm: () => true,
      onKilled: () => onKilledCalls.push(1)
    });
    bar.mount();
    return { clickKill: () => captured({}), onKilledCalls };
  }

  it('fires exactly once on an affirmative kill (killed: true)', async () => {
    const { el, onKilledCalls } = mountedKillBar({ killResult: { killed: true, wasRunning: true } });
    el('KillBtn').dispatch('click');
    await flush();
    assert.deepEqual(onKilledCalls, [1]);
  });

  it('never fires when the kill found nothing running (killed: false) -- a 200 is not the same as an affirmative kill', async () => {
    const { el, onKilledCalls } = mountedKillBar({ killResult: { killed: false, wasRunning: false } });
    el('KillBtn').dispatch('click');
    await flush();
    assert.deepEqual(onKilledCalls, []);
  });

  it('never fires on a refused/null mutate response', async () => {
    const { el, onKilledCalls } = mountedKillBar({ killResult: null });
    el('KillBtn').dispatch('click');
    await flush();
    assert.deepEqual(onKilledCalls, []);
  });

  it('never fires when the operator declines the confirmation', async () => {
    const prefix = 'masterPanel';
    const { doc, ids } = makeDocument([prefix + 'Bar']);
    withIdParsingInnerHTML(ids[prefix + 'Bar'], doc);
    const onKilledCalls = [];
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: prefix + 'Bar', prefix, title: 'M',
      api: async () => ({ settings: null }),
      apiMutate: async () => ({ killed: true }),
      confirm: () => false,
      onKilled: () => onKilledCalls.push(1)
    });
    bar.mount();
    doc.getElementById(prefix + 'KillBtn').dispatch('click');
    await flush();
    assert.deepEqual(onKilledCalls, [], 'declined -- apiMutate must never even be reached');
  });

  it('never fires, and the rejection propagates to the caller, when apiMutate throws/rejects (behavioral, #3541 R15)', async () => {
    const { clickKill, onKilledCalls } = mountedKillBarCapturingClick({ throwOnKill: true });
    // `clickKill()` calls the REAL `killMaster` directly (captured via
    // `mountedKillBarCapturingClick`, not a discarding `dispatch`), so its
    // own returned promise is right here to assert on -- both halves of the
    // property, cleanly: it genuinely rejects (never swallowed as a kill)
    // AND onKilled is never reached.
    await assert.rejects(() => clickKill(), /network exploded/);
    assert.deepEqual(onKilledCalls, [], 'never fires when the call itself failed');
  });

  it('is simply absent (no-op, never throws) when the surface never provided one', async () => {
    const prefix = 'masterPanel';
    const { doc, ids } = makeDocument([prefix + 'Bar']);
    withIdParsingInnerHTML(ids[prefix + 'Bar'], doc);
    const bar = G.tcCreateMasterControlBar({
      doc, rootId: prefix + 'Bar', prefix, title: 'M',
      api: async () => ({ settings: null }),
      apiMutate: async () => ({ killed: true }),
      confirm: () => true
      // no onKilled at all
    });
    bar.mount();
    assert.doesNotThrow(() => doc.getElementById(prefix + 'KillBtn').dispatch('click'));
    await flush();
  });
});

describe('blocked wake notice (#4457)', () => {
  function page() {
    const g = loadApiHelperGlobals();
    const { doc, ids } = makeDocument(['alert']);
    const calls = [];
    const url = 'https://local.test/terminal/?arg=example';
    const original = {
      src: url, isConnected: true, contentDocument: { readyState: 'complete' },
      contentWindow: { location: { href: url }, term: { options: {} } },
      focus() { calls.push('focus'); }, scrollIntoView() { calls.push('scroll'); }
    };
    const target = { frame: original, arg: 'example', reveal: () => calls.push('reveal') };
    doc.visibilityState = 'visible';
    doc.documentElement = doc.body;
    g.URL = URL;
    g.location = { origin: 'https://local.test' };
    g.localStorage = { getItem: () => '0' };
    const host = ids.alert;
    host.isConnected = true;
    const now = Date.now();
    const block = { reason: 'input', since: new Date(now - 90000).toISOString(), observedAt: new Date(now).toISOString() };
    const paint = (value) => g.tcPaintWakeBlock(doc, host, value, () => target);
    return { g, doc, target, original, calls, host, block, paint };
  }

  it('keeps a native button across repeated reads and only reveals the existing terminal on click', () => {
    const { calls, host, block, paint, original } = page();
    paint(block);
    assert.match(host.textContent, /unsent input/);
    const button = host.childNodes[0];
    assert.equal(button.type, 'button');
    assert.equal(button.textContent, 'Inspect CLI');
    paint({ ...block });
    assert.equal(host.childNodes[0], button);
    assert.deepEqual(calls, []);
    button.dispatch('click');
    assert.deepEqual(calls, ['reveal', 'scroll']);
    assert.equal(original.src, 'https://local.test/terminal/?arg=example');
    paint(null);
    assert.equal(host.hidden, true);
    button.dispatch('click');
    assert.equal(calls.length, 2);
  });

  for (const [name, change] of [
    ['privacy switched on', (p) => p.doc.body.classList.add('tc-privacy-blur')],
    ['unknown privacy', (p) => { p.g.localStorage = null; }],
    ['session changed', (p) => { p.target.arg = 'another'; }],
    ['terminal restarted', (p) => { p.original.contentWindow.term = { options: {} }; }],
    ['terminal absent', (p) => { p.original.contentWindow.term = null; }],
    ['frame replaced', (p) => { p.target.frame = { ...p.original }; }],
    ['disconnected', (p) => { p.original.isConnected = false; }],
    ['reconnecting', (p) => { p.original.contentDocument.readyState = 'loading'; }],
    ['navigated', (p) => { p.original.contentWindow.location.href = 'https://unrelated.test/terminal/?arg=example'; }]
  ]) {
    it('falls back to guidance on click when ' + name, () => {
      const p = page();
      p.paint(p.block);
      change(p);
      p.host.childNodes[0].dispatch('click');
      assert.deepEqual(p.calls, []);
      assert.equal(p.host.hidden, false);
      assert.match(p.host.textContent, /Save any draft/);
    });
  }

  it('withdraws a stale warning even when the surface no longer polls', () => {
    const p = page();
    let now = Date.parse(p.block.observedAt);
    let expire;
    p.g.Date = { parse: Date.parse, now: () => now };
    p.g.setTimeout = (fn) => { expire = fn; return 1; };
    p.g.clearTimeout = () => {};
    p.paint(p.block);
    now += 120001;
    expire();
    assert.equal(p.host.hidden, true);
    now -= 130000;
    p.paint(p.block);
    assert.equal(p.host.hidden, true);
  });

  it('only shows known current reasons and never displays supplied text', () => {
    const p = page();
    p.g.localStorage = null;
    for (const reason of ['busy', 'unconfirmed', 'unreadable']) {
      p.paint({ ...p.block, reason, preview: 'private' });
      assert.equal(p.host.hidden, false);
      assert.doesNotMatch(p.host.textContent, /private|unsent input/);
      assert.equal(p.host.childNodes.length, 0);
    }
    p.paint({ ...p.block, reason: 'raw private error' });
    assert.equal(p.host.hidden, true);
  });
});
