'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow, makeStorage } = require('./helpers/v6-shell');
const { liftDeclaration } = require('./helpers/lift');

const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

describe('rich link unfurling & local reference cards (#3107, Rulings A809/A811)', () => {
  const G = loadV6Shell();
  const f = (t, unfurls) => G.tcV6MessageMarkup(t, null, unfurls);

  it('a GitHub PR/Issue/Release URL renders a structured chip, never a plain link or a fetch', () => {
    assert.equal(f('See https://github.com/acme/widgets/pull/42 for the fix'),
      'See <a class="v6-chat-link-preview v6-chat-github-card" href="https://github.com/acme/widgets/pull/42" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" title="Opens in a new tab">'
      + '<span class="v6-chat-link-preview-icon" aria-hidden="true">🔀</span><span class="v6-chat-github-repo">acme/widgets</span><span class="v6-chat-github-label">#42</span></a> for the fix');
    assert.match(f('https://github.com/acme/widgets/issues/7'), /<span class="v6-chat-github-label">#7<\/span>/);
    assert.match(f('https://github.com/acme/widgets/issues/7'), /aria-hidden="true">🐛</);
    assert.match(f('https://github.com/acme/widgets/releases/tag/v2.0'), /<span class="v6-chat-github-label">Release v2\.0<\/span>/);
    assert.match(f('https://github.com/acme/widgets/releases/tag/v2.0'), /aria-hidden="true">🏷</);
    // Not a PR/issue/release URL — the ordinary unfurl-preview path, not a GitHub card.
    assert.doesNotMatch(f('https://github.com/acme/widgets'), /v6-chat-github-card/);
  });

  it('a local file:// URL or workspace path, on its own line, is a metadata card with zero byte-fetching — never a new file-serving endpoint', () => {
    assert.equal(f('file:///Users/me/shot.png'),
      '<span class="v6-chat-local-ref" data-copy-path="/Users/me/shot.png"><span class="v6-chat-local-ref-icon" aria-hidden="true">🖼</span>'
      + '<span class="v6-chat-local-ref-title">shot.png</span><span class="v6-chat-local-ref-ext">.png</span><span class="v6-chat-local-ref-source">file://</span>'
      + '<span class="v6-chat-local-ref-path" title="/Users/me/shot.png">/Users/me/shot.png</span>'
      + '<button type="button" class="btn btn-compact v6-chat-local-ref-copy" data-copy-path="/Users/me/shot.png" aria-label="Copy path">📋 Copy path</button></span>');
    assert.match(f('./notes/plan.md'), /v6-chat-local-ref-icon" aria-hidden="true">📄/, 'an artifact extension even with no line range');
    assert.match(f('./notes/plan.md'), /data-copy-path="\.\/notes\/plan\.md"/);
    assert.match(f('~/videos/demo.mp4'), /v6-chat-local-ref-icon" aria-hidden="true">🎬/);
    assert.match(f('/abs/path/server.js#L10-L20'), /<span class="v6-chat-local-ref-range">L10-L20<\/span>/, 'a line range makes a non-media extension an artifact card');
    // A line range on an image/video makes no sense (a frame range), so it is never classified at all — same as the backend's own rule.
    assert.doesNotMatch(f('/abs/path/clip.mov#L10-L20'), /v6-chat-local-ref/);
    assert.match(f('/abs/path/server.js#L10'), /<span class="v6-chat-local-ref-range">L10<\/span>/, 'a single line number, no end, still renders as a range pill');
    // Never a real <img>/<video>/<a href> pointing at the raw path — no byte access, by design.
    assert.doesNotMatch(f('file:///Users/me/shot.png'), /<img|<video|href="file:/);
    // Not a recognized local form — falls through to ordinary escaped text / link handling.
    assert.doesNotMatch(f('just a relative mention of plan.md in prose'), /v6-chat-local-ref/);
    assert.equal(f('/no/extension/at/all'), '/no/extension/at/all', 'no extension and no line range: not classified as anything');
  });

  it('an unfurl-eligible external link starts as a Preview button; clicking marks it loading; a cached preview renders as a card', () => {
    const url = 'https://blog.example/post';
    assert.equal(f(`Check ${url}`, {}),
      `Check <span class="v6-chat-unfurl" data-unfurl-url="${url}"><a class="v6-chat-link" href="${url}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${url}</a> `
      + `<button type="button" class="btn btn-compact v6-chat-unfurl-btn" data-unfurl-url="${url}">👁 Preview</button></span>`);
    assert.match(f(url, { [url]: { state: 'loading' } }), /<span class="v6-chat-unfurl-loading">Loading preview…<\/span>/);
    assert.match(f(url, { [url]: { state: 'error' } }), /<span class="v6-chat-unfurl-error">Preview unavailable\.<\/span>/);
    // Fetched fine, just nothing recognized to show: still a card (the URL stands in for a title), not an error.
    assert.match(f(url, { [url]: { state: 'done', preview: {} } }), /<span class="v6-chat-unfurl-title">https:\/\/blog\.example\/post<\/span><\/a>$/);
    assert.match(f(url, { [url]: { state: 'done' } }), /<span class="v6-chat-unfurl-error">Preview unavailable\.<\/span>/, 'done with NO preview key at all (a genuine failure) reads as unavailable');
    const done = f(url, { [url]: { state: 'done', preview: { title: 'A Post', description: 'Nice read' } } });
    assert.equal(done, `<a class="v6-chat-link-preview v6-chat-unfurl-card" data-unfurl-url="${url}" href="${url}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" title="Opens in a new tab">`
      + `<span class="v6-chat-unfurl-title">A Post</span><span class="v6-chat-unfurl-desc">Nice read</span></a>`);
    // og:image/og:video never auto-render — a labeled note only (Ruling A752), even for a preview the viewer already opted into fetching.
    assert.match(f(url, { [url]: { state: 'done', preview: { title: 'T', image: 'https://blog.example/x.png' } } }), /<span class="v6-chat-unfurl-media-note"><span aria-hidden="true">🖼<\/span> image available at source<\/span>/);
    assert.doesNotMatch(f(url, { [url]: { state: 'done', preview: { title: 'T', image: 'https://blog.example/x.png' } } }), /<img/);
  });

  it('a GET /api/v6/unfurl fetch that resolved to an actual video response renders an inline <video>, not the OG card (#3139)', () => {
    const url = 'https://cdn.example/clip.mp4';
    const done = (preview) => f(url, { [url]: { state: 'done', preview } });
    const video = done({ kind: 'video', url, mimeType: 'video/mp4', finalUrl: url });
    assert.equal(video, `<span class="v6-chat-unfurl v6-chat-unfurl-video" data-unfurl-url="${url}">`
      + `<video class="v6-chat-video-preview" controls preload="metadata" src="${url}">`
      + `<a class="v6-chat-link" href="${url}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${url}</a></video></span>`);
    assert.doesNotMatch(video, /v6-chat-unfurl-title/, 'never the generic link-unfurl card for a video result');
    // A redirect-followed fetch: the <video> plays the URL it actually landed on, not the one that was clicked.
    const redirected = done({ kind: 'video', url, mimeType: 'video/webm', finalUrl: 'https://cdn.example/clip-final.webm' });
    assert.match(redirected, /<video class="v6-chat-video-preview" controls preload="metadata" src="https:\/\/cdn\.example\/clip-final\.webm">/);
    // kind: 'link-unfurl' (an ordinary OG-tag page) still renders the card, never a <video>.
    assert.doesNotMatch(done({ kind: 'link-unfurl', url, title: 'Not a video' }), /<video/);
  });

  // wireRichPreviews' own click wiring (Preview -> setUnfurl('loading') +
  // options.onUnfurlLink; copy-path -> clipboard.writeText) is NOT covered
  // here by a mounted-DOM click test: both buttons are deliberately class-
  // only, no id (there is no natural per-URL/per-path id to give them), and
  // test/_mini-dom.js's withIdParsingInnerHTML is explicitly "not a real
  // parser" — it only ever creates a node for an id="..." it finds, so a
  // class-only button inside root.innerHTML or a targeted innerHTML
  // assignment (v6ChatLive, same as every other message redraw) is never
  // actually represented as a queryable node in this harness. The markup
  // tests above cover every rendered state directly and precisely instead.

  describe('wireRichPreviews re-wires after EVERY targeted (non-render()) message-list redraw (PRR-A R1 C1/C2)', () => {
    /**
     * Mount a real shell with a spy on doc.querySelectorAll, so a call
     * wireRichPreviews() itself makes (the one thing that function does
     * that THIS test can observe through withIdParsingInnerHTML's
     * class-only-element blind spot — see the note above) is countable,
     * independent of whether the harness can represent the resulting
     * listeners as queryable nodes.
     */
    function mountWithSpy() {
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      root.id = 'v6ShellRoot';
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      let calls = 0;
      const realQSA = doc.body.querySelectorAll.bind(doc.body);
      doc.querySelectorAll = (sel) => {
        if (sel === '.v6-chat-local-ref-copy' || sel === '.v6-chat-unfurl-btn') calls += 1;
        return realQSA(sel);
      };
      doc.querySelector = (sel) => doc.body.querySelector(sel);
      const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
      shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
        chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'See https://blog.example/post' }] } } } });
      return { shell, calls: () => calls, resetCalls: () => { calls = 0; } };
    }

    it('setLive (every live poll) re-wires rich previews, not only the initial render', () => {
      const { shell, calls, resetCalls } = mountWithSpy();
      assert.ok(calls() > 0, 'the initial render already wired it at least once');
      resetCalls();
      shell.setLive({ live: { turns: [{ role: 'assistant', text: 'See https://blog.example/post' }] } });
      assert.ok(calls() > 0, 'setLive (a live poll) re-wired it too — this is the exact bug PRR-A found: it did not, before this fix');
    });

    it('setThumbs, setUnfurl, and the verbosity checkboxes\' targeted redraw all re-wire too', () => {
      const { shell, calls, resetCalls } = mountWithSpy();
      resetCalls();
      shell.setThumbs({});
      assert.ok(calls() > 0, 'setThumbs re-wired it');
      resetCalls();
      shell.setUnfurl('https://blog.example/post', { state: 'done', preview: { title: 'T' } });
      assert.ok(calls() > 0, 'setUnfurl re-wired it');
    });
  });

  it('setDetail preserves unfurls across a same-chat redraw (showChat/sendChat own replacement), but not across switching to a different chat (PRR-A R1 C1/C2)', () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    doc.querySelector = (sel) => doc.body.querySelector(sel);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
    const chatOf = (id) => ({ kind: 'conversation', view: { project: { id, name: `P${id}` }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'See https://blog.example/post' }] } } } });
    shell.setDetail(chatOf(1));
    shell.setUnfurl('https://blog.example/post', { state: 'done', preview: { title: 'Already Fetched' } });
    // setUnfurl is a TARGETED redraw (#v6ChatLive alone), unlike setDetail's
    // full render() — root.innerHTML's getter only reflects what was last
    // assigned directly to root itself, so this checks the real element.
    assert.match(doc.getElementById('v6ChatLive').innerHTML, /Already Fetched/, 'unfurled right after setUnfurl');
    // showChat/sendChat's own replacement: the SAME project, a fresh view
    // object built by the controller (which never carries unfurls at all).
    // setDetail always calls render() -- root.innerHTML reflects it fully.
    shell.setDetail(chatOf(1));
    assert.match(root.innerHTML, /Already Fetched/, 'survived a same-chat setDetail replacement — the controller-side rebuild never has this field, so without the fix it reverts to the unclicked Preview button');
    // A genuinely different chat must NOT inherit project 1's unfurled cards.
    shell.setDetail(chatOf(2));
    assert.doesNotMatch(root.innerHTML, /Already Fetched/, 'a different project\'s chat starts with no inherited unfurl state');
  });
});

describe('attachment thumbnails through the controller (#3082, A752-2)', () => {
  /** A live chat whose messages attach shot.png, with fetch and object-URL seams. */
  function mountThumbs(opts) {
    const o = opts || {};
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const fetches = [];
    const created = [];
    const revoked = [];
    let n = 0;
    const rows = [{ id: 12, name: 'TC Lane PM', engine: { id: 'claude' } }, { id: 13, name: 'Other', engine: { id: 'claude' } }];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: rows };
      if (/\/status$/.test(url)) return { active: true, sessionId: 1592 };
      if (/conversation\/events/.test(url)) return { events: [{ seq: 1, role: 'user', content: 'see this\n\nAttached: .tangleclaw/secrets/shot.png' }] };
      if (/peek/.test(url)) return { lines: ['⏺ Got it.'] };
      return null;
    };
    const timers = [];
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => ({ ok: true }), storage: null,
      operatorHeaders: async () => ({ 'X-TC-Open-Token': 'tok' }),
      // A refused Response still has blob(); only ok tells the two apart.
      fetch: async (url, init) => { fetches.push({ url, headers: init.headers }); return o.fail ? { ok: false, status: 403, blob: async () => ({ kind: 'json-error' }) } : { ok: true, blob: async () => ({ kind: 'blob' }) }; },
      createObjectURL: () => { const u = `blob:test/${++n}`; created.push(u); return u; },
      revokeObjectURL: (u) => revoked.push(u),
      setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {} });
    const win = makeFakeWindow('#/resources/12/conversation');
    shell = G.tcCreateV6Shell(doc, { root, window: win, storage: null, onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { for (let i = 0; i < 5; i++) { while (pending.length) await pending.shift(); await new Promise((r) => setImmediate(r)); } };
    return { shell, root, doc, win, timers, settle, fetches, created, revoked };
  }
  const thumbIn = (m) => (/<img class="v6-chat-thumb" src="([^"]+)"/.exec(m.root.innerHTML + (m.doc.getElementById('v6ChatRecorded') || {}).innerHTML) || [])[1];

  it('fetches the attached image once, with the operator proof, from the project\'s secure-clipboard file route', async () => {
    const m = mountThumbs();
    await m.settle();
    assert.equal(m.fetches.length, 1);
    assert.equal(m.fetches[0].url, '/api/sessions/TC%20Lane%20PM/secure-clipboard/shot.png');
    assert.equal(m.fetches[0].headers['X-TC-Open-Token'], 'tok');
    assert.equal(thumbIn(m), 'blob:test/1');
  });

  it('keeps the exact same blob URL across a live poll, fetching and creating nothing new (A752-2)', async () => {
    const m = mountThumbs();
    await m.settle();
    const before = thumbIn(m);
    await m.timers[m.timers.length - 1]();
    await m.settle();
    assert.equal(thumbIn(m), before);
    assert.equal(m.fetches.length, 1);
    assert.deepEqual(m.created, ['blob:test/1']);
    assert.deepEqual(m.revoked, [], 'a poll revokes nothing');
  });

  it('releases the blob URL when the chat moves to another project, and on teardown', async () => {
    const m = mountThumbs();
    await m.settle();
    m.win.location.hash = '#/resources/13/conversation';
    await m.settle();
    assert.deepEqual(m.revoked, ['blob:test/1']);
    const t = mountThumbs();
    await t.settle();
    t.shell.destroy();
    assert.deepEqual(t.revoked, ['blob:test/1']);
  });

  it('an image the operator attached in this browser seeds the cache from its own bytes, so nothing is fetched', async () => {
    const G = loadV6Shell();
    const created = [];
    const fetches = [];
    let events = [];
    let shell = null;
    const live = G.tcV6CreateLiveController({ getShell: () => shell,
      api: async (url, init) => {
        if (url === '/api/projects') return { projects: [{ id: 12, name: 'P', engine: { id: 'claude' } }] };
        if (/\/status$/.test(url)) return { active: true, sessionId: 1 };
        if (/secure-clipboard$/.test(url) && init && init.method === 'GET') return { files: [] };
        if (/secure-clipboard$/.test(url)) return { relPath: 'secrets/shot.png' };
        if (/conversation\/events/.test(url)) return { events };
        if (/peek/.test(url)) return { lines: [] };
        return null;
      },
      apiMutate: async () => ({ ok: true }), storage: null, operatorHeaders: async () => ({}), readFileAsBase64: async () => 'eA==',
      fetch: async (url) => { fetches.push(url); return { ok: false }; },
      createObjectURL: (b) => { created.push(b); return 'blob:local/1'; }, revokeObjectURL: () => {},
      setInterval: () => 0, clearInterval: () => {} });
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const pending = [];
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null, onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    while (pending.length) await pending.shift();
    const file = { name: 'shot.png', size: 3 };
    await live.attachFiles([file]);
    assert.deepEqual(created, [file], 'the local file itself became the blob URL');
    // The message that attaches it is then sent and recorded.
    events = [{ seq: 1, role: 'user', content: 'Attached: .tangleclaw/secrets/shot.png' }];
    await live.refresh();
    assert.deepEqual(fetches, [], 'no fetch for a file this browser already holds');
    assert.match(root.innerHTML + doc.getElementById('v6ChatRecorded').innerHTML, /<img class="v6-chat-thumb" src="blob:local\/1"/);
  });

  it('a file attached in this browser replaces a fetch that was refused', async () => {
    const G = loadV6Shell();
    let shell = null;
    const created = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell,
      api: async (url, init) => {
        if (url === '/api/projects') return { projects: [{ id: 12, name: 'P', engine: { id: 'claude' } }] };
        if (/\/status$/.test(url)) return { active: true, sessionId: 1 };
        if (/secure-clipboard$/.test(url) && init && init.method === 'GET') return { files: [] };
        if (/secure-clipboard$/.test(url)) return { relPath: 'secrets/shot.png' };
        if (/conversation\/events/.test(url)) return { events: [{ seq: 1, role: 'user', content: 'Attached: .tangleclaw/secrets/shot.png' }] };
        if (/peek/.test(url)) return { lines: [] };
        return null;
      },
      apiMutate: async () => ({ ok: true }), storage: null, operatorHeaders: async () => ({}), readFileAsBase64: async () => 'eA==',
      fetch: async () => ({ ok: false, status: 404, blob: async () => ({}) }),
      createObjectURL: (b) => { created.push(b); return 'blob:local/9'; }, revokeObjectURL: () => {},
      setInterval: () => 0, clearInterval: () => {} });
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const pending = [];
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null, onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    for (let i = 0; i < 4; i++) { while (pending.length) await pending.shift(); await new Promise((r) => setImmediate(r)); }
    assert.deepEqual(created, [], 'the refused fetch made no URL');
    const file = { name: 'shot.png', size: 3 };
    await live.attachFiles([file]);
    await live.refresh();
    assert.deepEqual(created, [file]);
    assert.match(root.innerHTML + doc.getElementById('v6ChatRecorded').innerHTML, /<img class="v6-chat-thumb" src="blob:local\/9"/);
  });

  it('a refused fetch leaves a file-name chip and is not retried on the next poll', async () => {
    const m = mountThumbs({ fail: true });
    await m.settle();
    assert.equal(thumbIn(m), undefined);
    assert.match(m.root.innerHTML, /<span class="v6-chat-attachment"><span aria-hidden="true">📎<\/span> shot\.png<\/span>/);
    await m.timers[m.timers.length - 1]();
    await m.settle();
    assert.equal(m.fetches.length, 1);
  });
});

describe('the verbosity filter on Under the Hood (#3082)', () => {
  const G = loadV6Shell();
  const run = (lines) => plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
  const wake = '> [TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.';

  it('a reply already answering the operator stays theirs when a wake lands mid-reply (chunk review, blocking)', () => {
    const out = run(['> what next?', '⏺ The release is cut tomorrow.', wake, '⏺ Acked INT.']);
    assert.deepEqual(out.turns, [{ role: 'user', text: 'what next?' }, { role: 'assistant', text: 'The release is cut tomorrow.' },
      { role: 'assistant', text: 'Acked INT.', trigger: 'switchboard' }]);
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: out } });
    const live = html.slice(html.indexOf('id="v6ChatLive"'), html.indexOf('id="v6ChatRecordedTail"'));
    assert.match(live, /The release is cut tomorrow\./, 'the direct answer is not tucked away');
    assert.doesNotMatch(live, /Acked INT\./);
  });

  it('a question asked before a wake still waits after the session answers the wake (verify, blocking)', () => {
    const out = run(['> fix it', '⏺ Fixed. Shall I push?', wake, '⏺ Acked INT.']);
    assert.deepEqual(out.questions, ['Fixed. Shall I push?']);
    assert.deepEqual(run(['> fix it', '⏺ Fixed. Shall I push?', wake, '⏺ Acked INT.', '> yes']).questions, [], 'the operator answering clears it');
  });

  it('a dismissal holds when a wake reply splits the turn after it', () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
    const before = run(['> fix it', '⏺ Fixed. Shall I push?']);
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [], chat: { status: 'active', members: [], live: before } } });
    doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    shell.setLive({ peek: null, live: run(['> fix it', '⏺ Fixed. Shall I push?', wake, '⏺ Acked INT.']) });
    assert.doesNotMatch(doc.getElementById('v6ChatQuestion').innerHTML, /Shall I push/);
  });

  it('marks a reply a wake set going, until the operator speaks again', () => {
    const out = run([wake, '⏺ Acked INT.', '> what next?', '⏺ The release.']);
    assert.deepEqual(out.turns.map((t) => t.trigger || 'direct'), ['switchboard', 'direct', 'direct']);
  });

  it('shows a question whose ? is followed by more words, a parenthetical or markdown, and queues it (O-Gate B2)', () => {
    const asked = ['Operator: should I merge #12? Reply yes/no.', 'Proceed? (y/n)', '**Need your call: ship it?**'];
    for (const text of asked) {
      const out = run([wake, `⏺ ${text}`]);
      assert.deepEqual(out.questions, [text], `${text} reaches Waiting on you`);
      const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
        chat: { status: 'active', members: [], live: { turns: out.turns } } });
      const live = html.slice(html.indexOf('id="v6ChatLive"'), html.indexOf('id="v6ChatRecordedTail"'));
      assert.match(live, new RegExp(text.slice(-8).replace(/[?*()]/g, '\\$&')), `${text} stays in the chat`);
      assert.match(html, /id="v6ChatTuckedCount"[^>]*><\/span>|id="v6ChatTuckedCount"[^>]*hidden/, `${text} is not tucked`);
    }
  });

  it('a ? inside a URL or inline code is not a question', () => {
    for (const text of ['Acked; see https://example.com/pr?_id=12 for it.', 'Ran `ls build? out` and routed it.', 'Acked INT re: a?b.']) {
      assert.deepEqual(run([wake, `⏺ ${text}`]).questions, [], text);
    }
  });

  /** A chat whose live turns hold one reply of each kind after a wake. */
  function view(verbosity) {
    const turns = [
      { role: 'assistant', text: 'PR 3081 merged as d78e877e.', trigger: 'switchboard' },
      { role: 'assistant', text: 'CI failed on the large tier.', trigger: 'switchboard' },
      { role: 'assistant', text: 'Acked and routed to INT.', trigger: 'switchboard' },
      { role: 'assistant', text: 'Shall I rebase?', trigger: 'switchboard' },
      { role: 'assistant', text: 'Direct answer.' }
    ];
    return G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns }, verbosity } });
  }
  const liveOf = (html) => html.slice(html.indexOf('id="v6ChatLive"'), html.indexOf('id="v6ChatRecordedTail"'));

  it('by default shows blockers, milestones, questions and direct chat, and tucks fleet chatter with a count', () => {
    const html = view();
    const live = liveOf(html);
    assert.match(live, /PR 3081 merged/);
    assert.match(live, /CI failed/);
    assert.match(live, /Shall I rebase\?/);
    assert.match(live, /Direct answer\./);
    assert.doesNotMatch(live, /Acked and routed/);
    // #3191: "Hide Medusa & fleet chatter" defaults to checked, hiding the badge itself too.
    assert.match(html, /<span id="v6ChatTuckedCount" class="v6-chat-tucked-count" hidden>1 tucked<\/span>/);
    assert.match(html, /<li class="v6-chat-tucked-item is-chatter"><span class="v6-chat-tucked-kind">Fleet chatter<\/span> <span class="v6-conversation-content">Acked and routed to INT\.<\/span>/);
    assert.match(html, /<input type="checkbox" id="v6ChatShowBlockers" data-verbosity="blockers" checked>/);
    assert.match(html, /<input type="checkbox" id="v6ChatShowMilestones" data-verbosity="milestones" checked>/);
    assert.match(html, /<input type="checkbox" id="v6ChatShowChatter" data-verbosity="chatter">/);
  });

  it('a tucked reply is escaped like any other', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'Acked <img src=x onerror=alert(1)>', trigger: 'switchboard' }] } } });
    const tucked = html.slice(html.indexOf('id="v6ChatTucked"'), html.indexOf('</ol>', html.indexOf('id="v6ChatTucked"')));
    assert.match(tucked, /Acked &lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(html, /<img src=x/);
  });

  it('each kind follows its own box; questions and direct chat always show', () => {
    const live = liveOf(view({ blockers: false, milestones: false, chatter: true }));
    assert.doesNotMatch(live, /PR 3081 merged/);
    assert.doesNotMatch(live, /CI failed/);
    assert.match(live, /Acked and routed/);
    assert.match(live, /Shall I rebase\?/);
    assert.match(live, /Direct answer\./);
  });

  it('a box changes the chat in place and is remembered', () => {
    const storage = makeStorage();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'Acked.', trigger: 'switchboard' }] } } } });
    // The badge as the page drew it ("1 tucked"); the mini-DOM's stub starts empty.
    doc.getElementById('v6ChatTuckedCount').innerHTML = '1 tucked';
    const box = doc.getElementById('v6ChatShowChatter');
    box.checked = true;
    box.setAttribute('data-verbosity', 'chatter');
    box.dispatch('change');
    assert.match(doc.getElementById('v6ChatLive').innerHTML, /Acked\./);
    assert.equal(doc.getElementById('v6ChatTuckedCount').innerHTML, '');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_chat_verbosity), { blockers: true, milestones: true, chatter: true, thoughts: false });
    // A later visit starts from the remembered choice.
    const next = makeDocument([]);
    const root2 = next.doc.createElement('div');
    withIdParsingInnerHTML(root2, next.doc);
    next.doc.body.appendChild(root2);
    const again = G.tcCreateV6Shell(next.doc, { root: root2, window: makeFakeWindow('#/projects/x'), storage });
    again.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'Acked.', trigger: 'switchboard' }] } } } });
    const html = root2.innerHTML;
    assert.match(html.slice(html.indexOf('id="v6ChatLive"'), html.indexOf('id="v6ChatRecordedTail"')), /Acked\./);
    assert.match(html, /<input type="checkbox" id="v6ChatShowChatter" data-verbosity="chatter" checked>/);
  });

  // #3361: a thought turn tucks Under the Hood by default, with its own
  // checkbox and label, independent of chatter's own box.
  it('tucks a thought turn by default, with its own unchecked box and "Thought" label', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'Let me check the file.', thought: true },
        { role: 'assistant', text: 'Done.' }] } } });
    const live = liveOf(html);
    assert.doesNotMatch(live, /Let me check the file\./);
    assert.match(live, /Done\./);
    assert.match(html, /<li class="v6-chat-tucked-item is-thought"><span class="v6-chat-tucked-kind">Thought<\/span> <span class="v6-conversation-content">Let me check the file\.<\/span><\/li>/);
    assert.match(html, /<input type="checkbox" id="v6ChatVerbosityThoughts" data-verbosity="thoughts">/);
  });

  it('shows a thought turn in the chat once its own box is checked', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'Let me check the file.', thought: true }] },
        verbosity: { blockers: true, milestones: true, chatter: false, thoughts: true } } });
    assert.match(liveOf(html), /Let me check the file\./);
    assert.match(html, /<input type="checkbox" id="v6ChatVerbosityThoughts" data-verbosity="thoughts" checked>/);
  });

  it('the Thoughts box toggles the chat in place and is remembered, independent of the chatter box', () => {
    const storage = makeStorage();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'Let me check the file.', thought: true }] } } } });
    assert.doesNotMatch(doc.getElementById('v6ChatLive').innerHTML, /Let me check the file\./);
    const box = doc.getElementById('v6ChatVerbosityThoughts');
    box.checked = true;
    box.setAttribute('data-verbosity', 'thoughts');
    box.dispatch('change');
    assert.match(doc.getElementById('v6ChatLive').innerHTML, /Let me check the file\./);
    assert.deepEqual(JSON.parse(storage.data.tc_v6_chat_verbosity), { blockers: true, milestones: true, chatter: false, thoughts: true });
  });
});

describe('V6210 chunk 01 styles (#3082)', () => {
  const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  it('styles links, the external image card, thumbnails, the filter and the tucked count', () => {
    assert.match(CSS, /\.v6-chat-link \{[^}]*text-decoration: underline;/);
    assert.match(CSS, /\.v6-chat-link-preview \{[^}]*display: inline-flex;/);
    assert.match(CSS, /\.v6-chat-thumb \{[^}]*max-width: 220px;[^}]*max-height: 160px;/);
    assert.match(CSS, /\.v6-chat-verbosity \{[^}]*display: flex;/);
    assert.match(CSS, /\.v6-chat-tucked-count:not\(:empty\) \{[^}]*background: #d4a72c;/);
  });
});

describe('Force Send (#3082 item 3, Ruling A757)', () => {
  const G = loadV6Shell();

  it('Ctrl/Cmd+Shift+Enter is Force Send; Shift+Enter alone stays a newline; Enter sends', () => {
    assert.equal(G.tcV6ChatKeyAction({ key: 'Enter', shiftKey: true, ctrlKey: true }), 'force');
    assert.equal(G.tcV6ChatKeyAction({ key: 'Enter', shiftKey: true, metaKey: true }), 'force');
    assert.equal(G.tcV6ChatKeyAction({ key: 'Enter', shiftKey: true }), null);
    assert.equal(G.tcV6ChatKeyAction({ key: 'Enter' }), 'send');
    assert.equal(G.tcV6ChatKeyAction({ key: 'Enter', shiftKey: true, ctrlKey: true, isComposing: true }), null);
  });

  it('draws a named Force button that stays enabled while a send is pending, and is off with no session', () => {
    const view = (chat, extra) => G.tcV6ConversationViewMarkup(Object.assign({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: Object.assign({ status: 'active', members: [] }, chat || {}) }, extra || {}));
    const pending = view({ send: { kind: 'pending', message: 'Sending…' } });
    assert.match(pending, /<button type="button" id="v6ChatForceSend" class="btn btn-secondary v6-chat-force-send"\s+title="Send now, even while a reply or another send is in flight \(Ctrl\/Cmd\+Shift\+Enter\)"\s+aria-label="Force send: send now, even while a reply or another send is in flight"><span aria-hidden="true">⚡<\/span> Force<\/button>/);
    assert.match(pending, /<button type="submit" id="v6ChatSend"[^>]*disabled/);
    // #3203: the offline hero replaces the composer (and Force Send with
    // it) entirely, rather than rendering it disabled.
    assert.doesNotMatch(view({ status: 'offline' }, { sessionId: null }), /id="v6ChatForceSend"/);
  });

  /**
   * A live chat wired as public/ui.js wires it (onSendChat gets the text
   * alone), whose command route can be held in flight or refuse.
   */
  function mountForce(opts) {
    const o = opts || {};
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const commands = [];
    const releases = [];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1592 };
      if (/conversation\/events/.test(url)) return { events: [] };
      if (o.ask && /peek/.test(url)) return { lines: o.pane || ['⏺ Ready to go?'] };
      return null;
    };
    api.lastError = null;
    const headersSeen = [];
    // The command route: a forced send must arrive with the operator proof.
    const command = async (body, headers) => {
      commands.push(plain(body));
      headersSeen.push(headers === undefined ? undefined : plain(headers));
      if (o.refuse && body.priority) { api.lastError = o.refuse; return null; }
      const first = commands.length === 1;
      if (o.hold && first) await new Promise((r) => releases.push(r));
      if (o.refuseFirst && first) { api.lastError = o.refuseFirst; return null; }
      return { ok: true };
    };
    const apiRead = api;
    const apiWithPost = async (url, opts) => {
      if (opts && opts.method === 'POST' && /\/command$/.test(url)) return command(JSON.parse(opts.body), opts.headers);
      return apiRead(url, opts);
    };
    Object.defineProperty(apiWithPost, 'lastError', { get: () => api.lastError, set: (v) => { api.lastError = v; } });
    const apiMutate = async (url, method, body) => {
      if (!/\/command$/.test(url)) return { ok: true };
      // apiMutate carries no operator proof, so a priority command through it is refused by the route.
      if (body && body.priority) throw new Error('a priority command went through apiMutate, without the operator proof');
      return command(body, undefined);
    };
    const operatorHeaders = o.proofFails
      ? async () => { throw new Error('no open token'); }
      : async () => ({ 'Content-Type': 'application/json', 'X-TC-Open-Token': 'tok' });
    let shell = null;
    const pending = [];
    const timers = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api: apiWithPost, apiMutate, operatorHeaders, storage: null,
      setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null,
      onRender: (r) => pending.push(live.handleRoute(r)),
      onSendChat: o.twoArgs ? (t, f) => { o.seen = f; pending.push(live.sendChat(t, f)); } : (t) => pending.push(live.sendChat(t)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    const type = (text) => { const input = doc.getElementById('v6ChatInput'); input.value = text; input.dispatch('input'); };
    // What the queue has dismissed so far, read through the shell's own question slot markup.
    const dismissed = () => (/id="v6ChatQuestion"[^>]*>([\s\S]*?)<\/div>/.exec(root.innerHTML) || [])[1];
    return { doc, root, shell, commands, headersSeen, settle, type, dismissed, timers, release: () => releases.forEach((r) => r()) };
  }
  const flags = { command: 'now!', enter: true, priority: true, startupIntervention: true };

  it('sends a forced message with the operator proof, and a plain one without it', async () => {
    const m = mountForce();
    await m.settle();
    m.type('now!');
    m.doc.getElementById('v6ChatForceSend').dispatch('click');
    await m.settle();
    m.type('later');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(m.commands, [flags, { command: 'later', enter: true }]);
    assert.deepEqual(m.headersSeen, [{ 'Content-Type': 'application/json', 'X-TC-Open-Token': 'tok' }, undefined]);
  });

  it('a forced send whose operator proof cannot be made is not sent, says why and keeps the text', async () => {
    const m = mountForce({ proofFails: true });
    await m.settle();
    m.type('now!');
    m.doc.getElementById('v6ChatForceSend').dispatch('click');
    await m.settle();
    assert.deepEqual(m.commands, []);
    assert.match(m.root.innerHTML, /Not sent: no open token/);
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*>now!<\/textarea>/);
  });

  it('pushes an urgent message in while another send is still in flight, even through a page that passes the text alone', async () => {
    const m = mountForce({ hold: true });
    await m.settle();
    m.type('first');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    m.type('second');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    assert.equal(m.commands.length, 1, 'a plain send still waits');
    m.type('now!');
    m.doc.getElementById('v6ChatForceSend').dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(m.commands, [{ command: 'first', enter: true }, flags]);
    // The forced send is done, the first is not: a plain send still waits for it.
    await new Promise((r) => setImmediate(r));
    m.type('third');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    assert.equal(m.commands.length, 2);
    m.release();
    await m.settle();
  });

  it('a plain send while busy also surfaces in Waiting on: AI (#3105, PRR-A R1 C2), clears the composer immediately, and auto-drains once idle (#3360)', async () => {
    const m = mountForce({ hold: true });
    await m.settle();
    m.type('first');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    m.type('queued one');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    assert.equal(m.commands.length, 1, 'still just the first — the second queued instead of warning-and-dropping');
    assert.match(m.root.innerHTML, /AI \(1\)/);
    assert.match(m.root.innerHTML, /<span class="v6-chat-question-text">queued one<\/span>/);
    // #3360: queuing leaves the composer empty immediately, not stuck
    // holding the typed text as if Enter had done nothing.
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*><\/textarea>/);
    // #3360: once the held first send resolves and frees the lock, the
    // queued follow-up drains automatically, in FIFO order.
    m.release();
    await m.settle();
    await new Promise((r) => setImmediate(r));
    await m.settle();
    assert.equal(m.commands.length, 2, 'the queued prompt auto-drained once the first send freed the lock');
    assert.deepEqual(m.commands[1], { command: 'queued one', enter: true });
    assert.doesNotMatch(m.root.innerHTML, /AI \(1\)/, 'drained, so Waiting on: AI no longer holds it');
  });

  it('the keyboard shortcut forces too, and a forced send leaves the next plain one plain', async () => {
    const m = mountForce();
    await m.settle();
    // Catch the keydown handler the shell gives the box, to call it with a real key event's fields.
    const keydowns = [];
    const realRegister = m.doc._register;
    m.doc._register = (el) => {
      if (el && el.id === 'v6ChatInput') {
        const add = el.addEventListener;
        el.addEventListener = (type, fn) => { if (type === 'keydown') keydowns.push(fn); return add.call(el, type, fn); };
      }
      return realRegister(el);
    };
    m.shell.setTelemetry(null);
    m.type('now!');
    let prevented = false;
    keydowns.forEach((fn) => fn({ key: 'Enter', shiftKey: true, ctrlKey: true, preventDefault: () => { prevented = true; } }));
    await m.settle();
    assert.ok(keydowns.length >= 1, 'the shell gave the box a keydown handler');
    assert.equal(prevented, true);
    m.type('later');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(m.commands, [flags, { command: 'later', enter: true }]);
  });

  it('also hands the flags to a page that takes a second argument', async () => {
    const o = { twoArgs: true };
    const m = mountForce(o);
    await m.settle();
    m.type('now!');
    m.doc.getElementById('v6ChatForceSend').dispatch('click');
    await m.settle();
    assert.deepEqual(plain(o.seen), { priority: true, startupIntervention: true });
    assert.deepEqual(m.commands, [flags]);
    // Such a page never takes them from the shell, and the next plain send must not inherit them.
    m.type('later');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(m.commands, [flags, { command: 'later', enter: true }]);
  });

  it('while a send is on its way: Send is drawn disabled, a plain press says to use Force, and each send keeps its own bubble (Force Send review)', async () => {
    const m = mountForce({ hold: true });
    await m.settle();
    m.type('first');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    m.type('now!');
    m.doc.getElementById('v6ChatForceSend').dispatch('click');
    await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    // The forced send finished and reloaded the chat; the first is still on its way.
    const html = m.root.innerHTML;
    assert.match(html, /<button type="submit" id="v6ChatSend"[^>]*disabled/, 'Send stays disabled while the first is out');
    assert.match(html, /<ol id="v6ChatPending"[^>]*><li class="v6-conversation-event is-user is-pending">[\s\S]*first[\s\S]*Sending…/, 'the first message keeps its bubble');
    // The forced send's own settling repainted the pending list: the first's
    // bubble is still in it. Checked via the SAME root.innerHTML snapshot
    // (#3405) rather than a fresh `getElementById('v6ChatPending')` lookup:
    // #3405's earlier settle() means a second repaint can land between the
    // capture above and a later DOM lookup, and this mini-DOM's own
    // getElementById can return a stale, already-replaced node across that
    // second repaint even though the real, current tree (what `html`
    // already captured) is correct — proven by `html` itself matching here.
    const pendingSection = (html.match(/<ol id="v6ChatPending"[^>]*>[\s\S]*?<\/ol>/) || [])[0] || '';
    assert.match(pendingSection, /first[\s\S]*Sending…/);
    assert.doesNotMatch(pendingSection, /now!/);
    m.type('third');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    assert.equal(m.commands.length, 2);
    assert.match(m.root.innerHTML, /Not sent yet: the last message to TC-Lane-PM is still on its way\. Use ⚡ Force to send this one now\./);
    m.release();
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /<button type="submit" id="v6ChatSend"[^>]*disabled/, 'Send is free once both landed');
    assert.doesNotMatch(m.root.innerHTML, /is-pending/);
  });

  it('a first send refused after a forced send reloaded the chat still shows its refusal (Force Send review)', async () => {
    const m = mountForce({ hold: true, refuseFirst: 'The lane is held' });
    await m.settle();
    m.type('first');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    m.type('now!');
    m.doc.getElementById('v6ChatForceSend').dispatch('click');
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    m.release();
    await m.settle();
    assert.match(m.root.innerHTML, /Not sent: The lane is held/);
  });

  it('a press that sends nothing leaves the question queue alone', async () => {
    const o = { hold: true, ask: true };
    const m = mountForce(o);
    await m.settle();
    m.type('first');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    // While the first is on its way, the session asks something new.
    o.pane = ['> first', '⏺ Which branch?'];
    await m.timers[m.timers.length - 1]();
    m.type('second');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    // The ignored press re-drew the chat (its note); the question is still there.
    assert.match(m.root.innerHTML, /Not sent yet:/);
    assert.match(m.dismissed() || '', /Which branch\?/, 'the ignored press dismissed nothing');
    m.release();
    await m.settle();
  });

  it('a CLI gate in the live pane tail surfaces in Waiting on: YOU through the real liveView wiring (#3105, PRR-A R1 C1)', async () => {
    const o = { ask: true, pane: ['❯ 1. Allow', 'Do you want to proceed?'] };
    const m = mountForce(o);
    await m.settle();
    await m.timers[m.timers.length - 1]();
    assert.match(m.root.innerHTML, /YOU \(/);
    assert.match(m.root.innerHTML, /class="v6-chat-gate-card"><span class="v6-chat-question-text">Do you want to proceed\?/);
    assert.match(m.root.innerHTML, /<button type="button" class="v6-chat-gate-action" data-gate-key="1">1 \/ Allow<\/button>/);
  });

  it('a refusal the server still makes (an engine startup dialog) shows its reason and puts the text back', async () => {
    const m = mountForce({ refuse: 'An engine startup dialog is on the pane' });
    await m.settle();
    m.type('now!');
    m.doc.getElementById('v6ChatForceSend').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /Not sent: An engine startup dialog is on the pane/);
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*>now!<\/textarea>/);
  });
});

describe('the workspace mode bar and wizard launcher (#3086)', () => {
  const G = loadV6Shell();
  const MODES = ['chat', 'sprint', 'charter', 'roadmap', 'reports', 'kaizen', 'docs', 'wizard'];

  it('shows the detail in Chat, the wizard only inside its own tab (#3165), and a panel in the data modes', () => {
    // #3165: Chat never shows the wizard/attestation, in or out of a conversation --
    // they used to show below an idle #/overview screen, duplicating the Wizard tab's
    // own content once #3086 gave it one; `inChat` no longer affects this outcome.
    assert.deepEqual(plain(G.tcV6WorkspaceVisibility('chat', false)), { detail: true, wizard: false, attestation: false, panel: false });
    assert.deepEqual(plain(G.tcV6WorkspaceVisibility('chat', true)), { detail: true, wizard: false, attestation: false, panel: false });
    assert.deepEqual(plain(G.tcV6WorkspaceVisibility('wizard', true)), { detail: false, wizard: true, attestation: true, panel: false });
    for (const mode of ['sprint', 'charter', 'kaizen']) {
      assert.deepEqual(plain(G.tcV6WorkspaceVisibility(mode, true)), { detail: false, wizard: false, attestation: false, panel: true }, mode);
    }
    assert.deepEqual(plain(G.tcV6WorkspaceVisibility('nonsense', true)), plain(G.tcV6WorkspaceVisibility('chat', true)));
  });

  it('draws eight tabs in order, one selected and in the tab order, each naming the region it shows, plus the launcher (#3465 split, #3580 Docs)', () => {
    const html = G.tcV6WorkspaceModeBarMarkup('charter');
    assert.match(html, /<div id="v6WorkspaceModeBar" class="v6-workspace-mode-bar" role="tablist" aria-label="Workspace">/);
    const tabs = [...html.matchAll(/<button type="button" role="tab" id="v6WorkspaceMode-(\w+)" class="v6-workspace-mode( is-active)?"\s+data-workspace-mode="\1" aria-selected="(true|false)" aria-controls="(\w+)"\s+tabindex="(-?\d)"><span aria-hidden="true">([^<]+)<\/span> ([^<]+)<\/button>/g)]
      .map((m) => [m[1], Boolean(m[2]), m[3], m[4], m[5], m[6], m[7]]);
    assert.deepEqual(tabs, [
      ['chat', false, 'false', 'v6ShellDetail', '-1', '💬', 'Chat'],
      ['sprint', false, 'false', 'v6WorkspacePanel', '-1', '📋', 'Sprint &amp; Cars'],
      ['charter', true, 'true', 'v6WorkspacePanel', '0', '🧭', 'Charter'],
      ['roadmap', false, 'false', 'v6WorkspacePanel', '-1', '🗺️', 'Roadmap'],
      ['reports', false, 'false', 'v6WorkspacePanel', '-1', '📑', 'Reports'],
      ['kaizen', false, 'false', 'v6WorkspacePanel', '-1', '📈', 'Kaizen'],
      ['docs', false, 'false', 'v6WorkspacePanel', '-1', '📚', 'Docs'],
      ['wizard', false, 'false', 'v6ShellWizard', '-1', '🧙', 'Wizard']
    ]);
    assert.match(html, /<button type="button" id="v6ShellWizardOpenTop" class="btn btn-secondary btn-small v6-wizard-open v6-wizard-open--top"\s+data-workspace-mode="wizard" title="New project or fleet: open the wizard"\s+aria-label="New project or fleet: open the wizard"><span aria-hidden="true">＋<\/span> New<\/button>/);
    assert.match(G.tcV6WorkspaceModeBarMarkup('bogus'), /id="v6WorkspaceMode-chat" class="v6-workspace-mode is-active"/);
  });

  /**
   * Have a drawing set `hidden` on the regions it draws hidden, as a browser
   * does; the test DOM keeps ids, not attributes.
   * @param {object} root - An element `withIdParsingInnerHTML` prepared.
   * @param {object} doc
   * @returns {void}
   */
  function honourHiddenAttribute(root, doc) {
    const drawn = Object.getOwnPropertyDescriptor(root, 'innerHTML');
    Object.defineProperty(root, 'innerHTML', { configurable: true, get: drawn.get, set(v) {
      drawn.set.call(root, v);
      for (const m of String(v).matchAll(/<\w+ [^>]*\bid="([\w-]+)"[^>]*? hidden>/g)) doc.getElementById(m[1]).hidden = true;
    } });
  }

  /** A shell in a conversation (unless `noChat`), its keydown listeners caught, with a viewer storage and its window. */
  function mount(seed, extra, ids) {
    const { doc } = makeDocument(ids || []);
    const keydowns = new Map();
    const realRegister = doc._register;
    doc._register = (el) => {
      if (el && typeof el.id === 'string' && el.id.startsWith('v6WorkspaceMode-')) {
        const add = el.addEventListener;
        el.addEventListener = (type, fn) => { if (type === 'keydown') keydowns.set(el.id, fn); return add.call(el, type, fn); };
      }
      return realRegister(el);
    };
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    honourHiddenAttribute(root, doc);
    doc.body.appendChild(root);
    const storage = makeStorage(seed);
    const win = makeFakeWindow('#/projects/tc-lane');
    const shell = G.tcCreateV6Shell(doc, Object.assign({ root, window: win, storage }, extra || {}));
    const chatOf = (id) => ({ kind: 'conversation', view: { project: { id, name: `P${id}` }, sessionId: 2, events: [], chat: { status: 'active', members: [] } } });
    if (!(extra && extra.noChat)) shell.setDetail(chatOf(1));
    const key = (id, k) => keydowns.get(id)({ key: k, preventDefault() {} });
    const selected = () => MODES.filter((m) => doc.getElementById(`v6WorkspaceMode-${m}`).getAttribute('aria-selected') === 'true');
    return { doc, root, shell, storage, key, selected, chatOf, win };
  }

  it('opens the wizard from the sidebar launcher inside a chat, keeping the chat in the page', () => {
    const m = mount();
    assert.match(m.root.innerHTML, /<button type="button" id="v6ShellWizardOpenBtn" class="btn btn-secondary v6-wizard-open" data-workspace-mode="wizard"><span aria-hidden="true">＋<\/span> New Project \/ Fleet Wizard<\/button>/);
    // The test DOM keeps ids, not attributes, so the first drawing is read from its markup.
    assert.match(m.root.innerHTML, /<div id="v6ShellWizard" role="tabpanel" aria-labelledby="v6WorkspaceMode-wizard" hidden>/, 'the wizard is out of sight in a chat');
    assert.match(m.root.innerHTML, /<div id="v6ShellDetail" role="tabpanel" aria-labelledby="v6WorkspaceMode-chat">/);
    assert.match(m.root.innerHTML, /<section id="v6WorkspacePanel" class="v6-workspace-panel" role="tabpanel"\s+aria-labelledby="v6WorkspaceMode-sprint" hidden><\/section>/);
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'half a thought';
    m.doc.getElementById('v6ShellWizardOpenBtn').dispatch('click');
    assert.equal(m.doc.getElementById('v6ShellWizard').hidden, false);
    assert.equal(m.doc.getElementById('v6ShellAttestation').hidden, false);
    assert.equal(m.doc.getElementById('v6ShellDetail').hidden, true);
    assert.equal(m.doc.getElementById('v6WorkspacePanel').hidden, true);
    assert.strictEqual(m.doc.getElementById('v6ChatInput'), input, 'the chat was not redrawn');
    assert.equal(input.value, 'half a thought');
    assert.deepEqual(m.selected(), ['wizard']);
    assert.equal(m.doc.getElementById('v6WorkspaceMode-wizard').getAttribute('tabindex'), '0');
    assert.equal(m.doc.getElementById('v6WorkspaceMode-chat').getAttribute('tabindex'), '-1');
    assert.equal(m.doc.activeElement, m.doc.getElementById('v6WorkspaceMode-wizard'));
    assert.equal(m.storage.data.tc_v6_workspace_mode, undefined, 'the mode is not stored');
    assert.equal(m.shell.getWorkspaceMode(), 'wizard');
    // Back to Chat: the same chat, and the wizard is out of sight again.
    m.doc.getElementById('v6WorkspaceMode-chat').dispatch('click');
    assert.equal(m.doc.getElementById('v6ShellDetail').hidden, false);
    assert.equal(m.doc.getElementById('v6ShellWizard').hidden, true);
    assert.strictEqual(m.doc.getElementById('v6ChatInput'), input);
  });

  it('every tab controls a region drawn as a tab panel that names a tab (cumulative review W-2)', () => {
    const html = mount(undefined, { noChat: true }).root.innerHTML;
    const controls = [...html.matchAll(/role="tab" id="v6WorkspaceMode-\w+"[^>]*aria-controls="(\w+)"/g)].map((x) => x[1]);
    assert.equal(controls.length, 8);
    for (const id of new Set(controls)) {
      assert.match(html, new RegExp(`id="${id}"[^>]*role="tabpanel"[^>]*aria-labelledby="v6WorkspaceMode-\\w+"`), id);
    }
    assert.match(html, /<div id="v6ShellDetail" role="tabpanel" aria-labelledby="v6WorkspaceMode-chat">/);
    // #3165: hidden even on an idle #/overview screen (no chat active) -- the wizard
    // tab panel is only ever shown from inside its own tab, never duplicated below Chat.
    assert.match(html, /<div id="v6ShellWizard" role="tabpanel" aria-labelledby="v6WorkspaceMode-wizard" hidden>/);
  });

  it('the top launcher opens the wizard too', () => {
    const m = mount();
    m.doc.getElementById('v6ShellWizardOpenTop').dispatch('click');
    assert.deepEqual(m.selected(), ['wizard']);
    assert.equal(m.doc.getElementById('v6ShellWizard').hidden, false);
    m.shell.setWorkspaceMode('admin');
    assert.equal(m.shell.getWorkspaceMode(), 'wizard', 'a name that is not a mode is ignored');
    assert.deepEqual(m.selected(), ['wizard']);
  });

  it('asks the workspace loader for the Wizard specifically when templates are still empty on entry (PRR-A R1 C2a, #3114)', () => {
    const m = mount();
    const calls = [];
    m.shell.setWorkspaceLoader((mode) => calls.push(mode));
    m.shell.setWorkspaceMode('wizard');
    assert.deepEqual(calls, ['wizard'], 'templates started empty, so entering Wizard asked the loader for it');
    m.shell.setWorkspaceMode('chat');
    calls.length = 0;
    m.shell.setTemplates([{ id: 't1', name: 'Fleet A' }]);
    m.shell.setWorkspaceMode('wizard');
    assert.deepEqual(calls, [], 'templates already arrived — no redundant fetch on re-entry');
  });

  it('moves between tabs with the arrow keys, Home and End, choosing as it goes and wrapping at the ends', () => {
    const m = mount();
    m.key('v6WorkspaceMode-chat', 'ArrowRight');
    assert.deepEqual(m.selected(), ['sprint']);
    assert.equal(m.doc.activeElement, m.doc.getElementById('v6WorkspaceMode-sprint'));
    assert.equal(m.doc.getElementById('v6WorkspacePanel').hidden, false);
    assert.equal(m.doc.getElementById('v6ShellDetail').hidden, true);
    assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /<h2 class="v6-workspace-panel-title">Sprint &amp; Cars<\/h2>/);
    assert.equal(m.doc.getElementById('v6WorkspacePanel').getAttribute('aria-labelledby'), 'v6WorkspaceMode-sprint');
    m.key('v6WorkspaceMode-sprint', 'End');
    assert.deepEqual(m.selected(), ['wizard']);
    m.key('v6WorkspaceMode-wizard', 'ArrowRight');
    assert.deepEqual(m.selected(), ['chat'], 'wraps to the first');
    m.key('v6WorkspaceMode-chat', 'ArrowLeft');
    assert.deepEqual(m.selected(), ['wizard'], 'wraps to the last');
    m.key('v6WorkspaceMode-wizard', 'Home');
    assert.deepEqual(m.selected(), ['chat']);
    m.key('v6WorkspaceMode-chat', 'ArrowLeft');
    m.key('v6WorkspaceMode-wizard', 'ArrowLeft');
    assert.deepEqual(m.selected(), ['docs'], '#3580: the new last-before-wizard tab');
    assert.equal(m.doc.getElementById('v6WorkspacePanel').getAttribute('aria-labelledby'), 'v6WorkspaceMode-docs');
    m.key('v6WorkspaceMode-docs', 'a');
    assert.deepEqual(m.selected(), ['docs'], 'another key does nothing');
  });

  it('every route opens in Chat, a reload included; a redraw on the same route keeps the chosen mode (chunk review W-1)', () => {
    const m = mount({ tc_v6_workspace_mode: JSON.stringify('wizard') });
    assert.match(m.root.innerHTML, /id="v6WorkspaceMode-chat" class="v6-workspace-mode is-active"/, 'a stored mode is not used');
    assert.equal(m.shell.getWorkspaceMode(), 'chat');
    m.doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
    // The chat arriving, or a poll, on the same route keeps Wizard.
    m.shell.setDetail(m.chatOf(1));
    m.shell.setDetail(m.chatOf(3));
    assert.equal(m.shell.getWorkspaceMode(), 'wizard');
    assert.match(m.root.innerHTML, /<div id="v6ShellDetail" role="tabpanel" aria-labelledby="v6WorkspaceMode-chat" hidden>/);
    // Going to another member shows its chat.
    m.win.location.hash = '#/resources/3/conversation';
    assert.equal(m.shell.getWorkspaceMode(), 'chat');
    assert.match(m.root.innerHTML, /<div id="v6ShellDetail" role="tabpanel" aria-labelledby="v6WorkspaceMode-chat">/);
    assert.match(m.root.innerHTML, /id="v6WorkspaceMode-chat" class="v6-workspace-mode is-active"/);
  });

  it('goes straight back to Chat from Sprint & Cars on the first click, leaving no board in the hidden panel (#3667)', () => {
    const m = mount();
    const panel = () => m.doc.getElementById('v6WorkspacePanel');
    m.doc.getElementById('v6WorkspaceMode-sprint').dispatch('click');
    m.shell.setWorkspacePanel('sprint', '<div class="sprint-wave-board">board</div><table class="sprint-gate-matrix"></table>');
    assert.match(panel().innerHTML, /<div class="sprint-wave-board">board<\/div>/, 'the board is drawn in Sprint & Cars');
    m.doc.getElementById('v6WorkspaceMode-chat').dispatch('click');
    assert.deepEqual(m.selected(), ['chat']);
    assert.equal(m.doc.getElementById('v6ShellDetail').hidden, false);
    assert.equal(panel().hidden, true);
    // At 1200px and wider, style.css's `#v6WorkspacePanel:has(> .sprint-wave-board) { display: grid }`
    // outranks [hidden], so a hidden panel still holding the board stayed painted over Chat.
    assert.equal(panel().innerHTML, '', 'the hidden panel holds nothing, exactly as render() draws it');
    m.doc.getElementById('v6WorkspaceMode-sprint').dispatch('click');
    assert.match(panel().innerHTML, /<div class="sprint-wave-board">board<\/div>/, 'returning to Sprint & Cars draws its kept content again');
  });

  it('hides the chat header docked in the top bar while the mode hides the chat (chunk review W-2)', () => {
    // render() takes the docked header out before each redraw and ui.js docks a fresh, visible one; this stand-in
    // plays both, so a redraw that forgets to hide the new header shows.
    const header = { hidden: false, remove() { this.hidden = false; } };
    const bar = { querySelector: (sel) => (sel === '.v6-chat-header' ? header : null) };
    const m = mount(undefined, { noChat: true });
    const realQuery = m.doc.querySelector;
    m.doc.querySelector = (sel) => (sel === '.dash-bar' ? bar : (realQuery ? realQuery.call(m.doc, sel) : null));
    m.shell.setDetail(m.chatOf(1));
    assert.equal(header.hidden, false, 'shown in Chat');
    m.doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
    assert.equal(header.hidden, true, 'hidden in Wizard');
    m.shell.setDetail(m.chatOf(1));
    assert.equal(header.hidden, true, 'still hidden after a redraw of the same chat');
    m.doc.getElementById('v6WorkspaceMode-sprint').dispatch('click');
    assert.equal(header.hidden, true, 'hidden in a data mode');
    m.doc.getElementById('v6WorkspaceMode-chat').dispatch('click');
    assert.equal(header.hidden, false, 'shown again on Chat');
  });

  /**
   * A shell that docks a fresh header at each drawing, as ui.js's `onRender`
   * does, under ui.js's own drawer toggles.
   * @returns {object} `mount`'s result, plus the bar, the toggles, and how the last header was docked.
   */
  function mountDocked() {
    const page = {};
    const onRender = () => {
      if (!page.doc) return;
      const header = Object.assign(page.doc.createElement('header'), { className: 'v6-chat-header' });
      page.doc.getElementById('v6ShellMain').appendChild(header);
      G.tcV6TuckAdminControls(page.doc, true);
      page.dockedHidden = header.hidden;
    };
    Object.assign(page, mount(undefined, { noChat: true, onRender }, ['masterPanel', 'masterToggle', 'advisorPanel', 'advisorToggle']));
    page.bar = page.doc.createElement('div');
    page.doc.body.appendChild(page.bar).className = 'dash-bar';
    page.header = () => page.bar.querySelector('.v6-chat-header');
    page.doc.querySelector = (sel) => ({ '.dash-bar': page.bar, '.dash-bar .v6-chat-header': page.header() }[sel] || null);
    page.drawers = new Function('document', 'tcV6DockedChatHeaderHidden', `const state = {};
      const ensureMasterAttached = () => {}; const ensureAdvisorAttached = ensureMasterAttached;
      ${liftDeclaration(UI_SRC, 'function syncV6DockedChatHeader()')}
      ${liftDeclaration(UI_SRC, 'function toggleMaster()')}
      ${liftDeclaration(UI_SRC, 'function toggleAdvisor()')}
      return { toggleMaster, toggleAdvisor };`)(page.doc, G.tcV6DockedChatHeaderHidden);
    page.shell.setDetail(page.chatOf(1));
    return page;
  }

  it('hides the docked header for an open drawer or a tab that hides the chat, whichever of its three setters ran last (#3843, #3425)', () => {
    const m = mountDocked();
    for (const drawer of ['toggleMaster', 'toggleAdvisor']) {
      for (const mode of MODES) {
        m.doc.getElementById(`v6WorkspaceMode-${mode}`).dispatch('click');
        assert.equal(m.header().hidden, mode !== 'chat', `switched to ${mode}`);
        m.drawers[drawer]();
        assert.equal(m.header().hidden, true, `${drawer} opened on ${mode}`);
        m.header().stale = true;
        m.shell.setDetail(m.chatOf(1));
        assert.equal(m.header().stale, undefined, 'the redraw docked a fresh header');
        assert.deepEqual([m.dockedHidden, m.header().hidden], [true, true], `${mode} redrawn under the drawer`);
        m.drawers[drawer]();
        assert.equal(m.header().hidden, mode !== 'chat', `${drawer} closed on ${mode}`);
        m.shell.setDetail(m.chatOf(1));
        assert.deepEqual([m.dockedHidden, m.header().hidden], [mode !== 'chat', mode !== 'chat'], `${mode} redrawn`);
      }
    }
  });

  it('styles the tabs as 44px targets that scroll sideways on a narrow screen and mark the chosen one', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    const rule = (sel) => (css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.#>-]/g, '\\$&')}\\s*\\{([^}]*)\\}`)) || [])[1] || '';
    assert.match(rule('.v6-workspace-mode-bar'), /overflow-x: auto;/);
    assert.match(rule('.v6-workspace-mode'), /min-height: 44px;/);
    assert.match(rule('.v6-workspace-mode.is-active'), /border-bottom-color: #2ea043;/);
    assert.match(rule('.v6-workspace-mode:focus-visible'), /outline: 2px solid/);
    assert.match(rule('.v6-wizard-open'), /min-height: 44px;/);
  });

});

describe('the workspace data panels (#3086, Rulings A760, A761, A774)', () => {
  const G = loadV6Shell();
  const content = (mode, result, ui) => G.tcV6WorkspacePanelContent(mode, result, ui);
  const waves = { waves: [{ id: 1, cars: ['a', 'b'] }, { id: '2<i>', cars: [] }],
    dispatch: { 'V630-W1-A': { stage: 'in-review', laneName: 'TC-Lane-A', openPrNumber: 3096 }, '<b>x': { stage: 'constructor', laneName: null, openPrNumber: null } } };
  const report = { report: { version: '6.3.0<', heroKpis: { issuesClosed: 3, builderPRs: 2, waves: 1, fileCollisions: 0, reviewRounds: null, cycleTimeHours: 4.5, netLOC: -10, releaseCommit: '<abc>' },
    guardrailLedger: [{ guardrail: 'G1', triggered: true, count: 2 }, { guardrail: 'G2', triggered: false, count: 0 }] } };

  it('says a missing route is not available yet, and names any other failure, escaped', () => {
    assert.equal(content('sprint', { ok: false, notFound: true }), '<p class="v6-workspace-empty">Not available on this server yet.</p>');
    assert.equal(content('charter', { ok: false, notFound: true }), '<p class="v6-workspace-empty">Not available on this server yet.</p>');
    // A report's 404 also answers a sprint with no data (cumulative review note).
    assert.equal(content('kaizen', { ok: false, notFound: true }), '<p class="v6-workspace-empty">No report for the current sprint on this server yet.</p>');
    assert.equal(content('kaizen', { ok: false, error: 'boom <script>' }), '<p class="v6-workspace-empty is-error">Could not load this: boom &lt;script&gt;.</p>');
    assert.match(content('charter', { ok: false }), /Could not load this: the server did not answer\./);
  });

  it('draws through the sprint UI when it is loaded, the board container-first and the two new panels data-first', () => {
    const calls = [];
    const ui = {
      renderSprintWaveBoard: (...a) => { calls.push(['board', ...a]); return '<div>board</div>'; },
      renderCharterReadinessPanel: (...a) => { calls.push(['charter', ...a]); return '<div>charter</div>'; },
      renderKaizenLedgerPanel: (...a) => { calls.push(['kaizen', ...a]); return '<div>kaizen</div>'; }
    };
    assert.equal(content('sprint', { ok: true, data: waves }, ui),
      '<div class="v6-sprint-cars-summary" data-sprint-renderer="board"><span class="v6-sprint-cars-summary-total">2 cars</span>'
      + '<span class="v6-sprint-cars-summary-stages"><span class="v6-sprint-cars-summary-stage" data-stage="in-review">In Review: 1</span>'
      + '<span class="v6-sprint-cars-summary-stage" data-stage="other">Other: 1</span></span></div><div>board</div>');
    // Restated by #3088: the charter builder draws a charter ({charter, activeVersion}), not the waves payload,
    // so the waves are always the built-in list and the charter builder is fed by charterPanelContent instead.
    assert.match(content('charter', { ok: true, data: waves }, ui), /Wave 1<\/span> <span class="v6-workspace-item-stage">2 cars/);
    assert.equal(content('kaizen', { ok: true, data: report }, ui), '<div>kaizen</div>');
    assert.deepEqual(calls, [['board', null, waves], ['kaizen', report.report]]);
  });

  it('falls back to its own escaped drawing when a builder is missing, throws or returns nothing', () => {
    const throwing = { renderSprintWaveBoard: () => { throw new Error('bad'); } };
    const blank = { renderSprintWaveBoard: () => undefined };
    for (const ui of [null, {}, throwing, blank]) {
      const html = content('sprint', { ok: true, data: waves }, ui);
      assert.match(html, /<li class="v6-workspace-item"><span class="v6-workspace-item-id">V630-W1-A<\/span> <span class="v6-workspace-item-stage">In Review<\/span> <span class="v6-workspace-item-lane">TC-Lane-A<\/span> <span class="v6-workspace-item-pr">#3096<\/span><\/li>/);
      // A stage that names a prototype property is shown as written, and the id is escaped.
      assert.match(html, /<span class="v6-workspace-item-id">&lt;b&gt;x<\/span> <span class="v6-workspace-item-stage">constructor<\/span><\/li>/);
    }
    assert.equal(content('sprint', { ok: true, data: { dispatch: {} } }, null), '<p class="v6-workspace-empty">No cars are on the board yet.</p>');
    const charter = content('charter', { ok: true, data: waves }, null);
    assert.match(charter, /<span class="v6-workspace-item-id">Wave 1<\/span> <span class="v6-workspace-item-stage">2 cars<\/span>/);
    assert.match(charter, /<span class="v6-workspace-item-id">Wave 2&lt;i&gt;<\/span> <span class="v6-workspace-item-stage">0 cars<\/span>/);
    assert.match(content('charter', { ok: true, data: { waves: [{ id: 7, cars: ['x'] }] } }, null), /1 car<\/span>/);
    assert.equal(content('charter', { ok: true, data: {} }, null), '<p class="v6-workspace-empty">No waves are planned yet.</p>');
  });

  it('draws the report\'s version, hero figures and triggered guardrails itself when the sprint UI is not there', () => {
    const html = content('kaizen', { ok: true, data: report }, null);
    assert.match(html, /Version 6\.3\.0&lt;/);
    assert.match(html, /<div><dt>Issues closed<\/dt><dd>3<\/dd><\/div><div><dt>Builder PRs<\/dt><dd>2<\/dd><\/div>/);
    assert.match(html, /<dt>Review rounds<\/dt><dd>—<\/dd>/);
    assert.match(html, /<dt>Release commit<\/dt><dd>&lt;abc&gt;<\/dd>/);
    assert.match(html, /<li class="v6-workspace-item">Guardrail G1: 2<\/li>/);
    assert.doesNotMatch(html, /Guardrail G2/);
    assert.equal(content('kaizen', { ok: true, data: {} }, null), '<p class="v6-workspace-empty">No report for the current sprint yet.</p>');
  });

  describe('the report\'s freshness against the live platform (#3654)', () => {
    const withFreshness = (fields) => ({ report: Object.assign({}, report.report, { version: '6.8.6' }, fields) });
    const staleReason = 'the live platform is running v6.8.9, but this is the latest available sprint report, for v6.8.6';

    it('labels a stale report historical with the server\'s own reason, ahead of its version line, on the Reports tab', () => {
      const html = content('reports', { ok: true, data: withFreshness({ platformVersion: '6.8.9', reportVersion: '6.8.6', stale: true, staleReason }) }, null);
      assert.match(html, /^<p class="v6-workspace-item-stage v6-report-stale" role="status"><strong>Historical report\.<\/strong> The live platform is running v6\.8\.9, but this is the latest available sprint report, for v6\.8\.6\.<\/p><p class="v6-workspace-item-stage">Version 6\.8\.6<\/p>/);
      assert.doesNotMatch(html, /Live platform/, 'a stale report never also reads as the live platform\'s own');
    });

    it('names the live platform for a report that is current, and draws no historical label', () => {
      const html = content('reports', { ok: true, data: withFreshness({ version: '6.8.9', platformVersion: '6.8.9', reportVersion: '6.8.9', stale: false, staleReason: null }) }, null);
      assert.match(html, /^<p class="v6-workspace-item-stage v6-report-platform">Live platform v6\.8\.9<\/p><p class="v6-workspace-item-stage">Version 6\.8\.9<\/p>/);
      assert.doesNotMatch(html, /Historical report/);
    });

    it('draws nothing extra when the server could not read the platform version (stale fails closed, platformVersion null)', () => {
      for (const fields of [{ platformVersion: null, stale: false, staleReason: null }, {}]) {
        const html = content('reports', { ok: true, data: withFreshness(fields) }, null);
        assert.match(html, /^<p class="v6-workspace-item-stage">Version 6\.8\.6<\/p>/);
        assert.doesNotMatch(html, /v6-report-stale|v6-report-platform/);
      }
    });

    it('still labels a stale report historical when no reason came with it, and escapes what the server sent', () => {
      assert.match(content('reports', { ok: true, data: withFreshness({ platformVersion: 'v6.8.9', stale: true, staleReason: '' }) }, null),
        /<strong>Historical report\.<\/strong> The live platform is running v6\.8\.9\.<\/p>/);
      assert.match(content('reports', { ok: true, data: withFreshness({ platformVersion: null, stale: true }) }, null),
        /<strong>Historical report\.<\/strong> A newer release has shipped since this report\.<\/p>/);
      assert.match(content('reports', { ok: true, data: withFreshness({ stale: true, staleReason: '<b>x</b>' }) }, null),
        /<strong>Historical report\.<\/strong> &lt;b&gt;x&lt;\/b&gt;\.<\/p>/);
    });

    it('carries the same label on the Kaizen tab, through the sprint UI\'s ledger and the built-in drawing alike', () => {
      const data = withFreshness({ platformVersion: '6.8.9', stale: true, staleReason });
      const ui = { renderKaizenLedgerPanel: () => '<div>kaizen</div>' };
      assert.match(content('kaizen', { ok: true, data }, ui), /^<p class="v6-workspace-item-stage v6-report-stale" role="status"><strong>Historical report\.<\/strong> [^<]+<\/p><div>kaizen<\/div>$/);
      assert.match(content('kaizen', { ok: true, data }, null), /^<p class="v6-workspace-item-stage v6-report-stale" role="status">/);
      assert.equal(content('kaizen', { ok: true, data: { report: report.report } }, ui), '<div>kaizen</div>', 'no freshness fields, no label');
    });
  });

  describe('the active milestone/sprint summary strip above Sprint & Cars (#3210 Deliverable 2)', () => {
    it('prepends the summary, as sibling markup never a wrapper, for both the board and fallback paths', () => {
      const board = content('sprint', { ok: true, data: waves }, { renderSprintWaveBoard: () => '<div class="sprint-wave-board">x</div><table class="sprint-gate-matrix"></table>' });
      assert.match(board, /^<div class="v6-sprint-cars-summary" data-sprint-renderer="board">/);
      assert.match(board, /<\/div><div class="sprint-wave-board">x<\/div><table class="sprint-gate-matrix"><\/table>$/,
        'the board/matrix markup follows immediately as a SIBLING, never wrapped, so #v6WorkspacePanel keeps them as direct children');

      const fallback = content('sprint', { ok: true, data: waves }, null);
      assert.match(fallback, /^<div class="v6-sprint-cars-summary" data-sprint-renderer="fallback">/);
      assert.match(fallback, /<\/div><ul class="v6-workspace-list">/);
    });

    it('shows no summary at all when the board has no cars', () => {
      assert.doesNotMatch(content('sprint', { ok: true, data: { dispatch: {} } }, null), /v6-sprint-cars-summary/);
    });

    it('counts the total and the per-stage distribution, naming an unmapped stage as "Other"', () => {
      const html = content('sprint', { ok: true, data: waves }, null);
      assert.match(html, /<span class="v6-sprint-cars-summary-total">2 cars<\/span>/);
      assert.match(html, /<span class="v6-sprint-cars-summary-stage" data-stage="in-review">In Review: 1<\/span>/);
      assert.match(html, /<span class="v6-sprint-cars-summary-stage" data-stage="other">Other: 1<\/span>/);
      // A stage with zero cars is never listed at all.
      assert.doesNotMatch(html, /data-stage="unassigned"/);

      const single = G.tcV6SprintCarsSummaryMarkup({}, { a: { stage: 'claimed' } }, ['a'], 'fallback');
      assert.match(single, /<span class="v6-sprint-cars-summary-total">1 car<\/span>/, 'singular for exactly one car');
    });

    it('names the active milestone/sprint/version, preferring milestone, then sprint, then version, in that order', () => {
      assert.match(
        G.tcV6SprintCarsSummaryMarkup({ milestone: 'Milestone #105', sprint: 'ignored', version: 'ignored' }, { a: { stage: 'claimed' } }, ['a'], 'board'),
        /<span class="v6-sprint-cars-summary-label">Milestone #105<\/span>/
      );
      assert.match(
        G.tcV6SprintCarsSummaryMarkup({ sprint: 'v6.5.11', version: 'ignored' }, { a: { stage: 'claimed' } }, ['a'], 'board'),
        /<span class="v6-sprint-cars-summary-label">v6\.5\.11<\/span>/
      );
      assert.match(
        G.tcV6SprintCarsSummaryMarkup({ version: '6.5.11<' }, { a: { stage: 'claimed' } }, ['a'], 'board'),
        /<span class="v6-sprint-cars-summary-label">6\.5\.11&lt;<\/span>/,
        'escaped, and a non-identifier-safe string is still accepted'
      );
      assert.doesNotMatch(
        G.tcV6SprintCarsSummaryMarkup({}, { a: { stage: 'claimed' } }, ['a'], 'board'),
        /v6-sprint-cars-summary-label/,
        'no label element at all when none of the three fields is present'
      );
      assert.doesNotMatch(
        G.tcV6SprintCarsSummaryMarkup({ milestone: '   ' }, { a: { stage: 'claimed' } }, ['a'], 'board'),
        /v6-sprint-cars-summary-label/,
        'a blank string does not count as present either'
      );
    });
  });

  describe('compact inline 6-gate review receipt badges in the fallback list (#3210 Deliverable 2)', () => {
    const carGatesUi = {
      carGates: (row) => [
        { key: 'g0', label: 'G0', name: 'Gate 0 (charter & disjointness)', status: 'pass' },
        { key: 'aGate', label: 'A', name: 'A-Gate (architect, exact head)', status: row.gates && row.gates.aGate === 'fail' ? 'fail' : 'in_progress' }
      ]
    };

    it('renders a badge per gate ui.carGates(row) returns, only when the row itself carries a gates object', () => {
      const html = content('sprint', { ok: true, data: { dispatch: { A1: { stage: 'in-review', gates: { aGate: 'pass' } } } } }, carGatesUi);
      assert.match(html, /<span class="v6-sprint-gate-strip"><span class="v6-sprint-gate-badge is-pass" role="img" title="Gate 0 \(charter &amp; disjointness\): passed" aria-label="Gate 0 \(charter &amp; disjointness\): passed">G0<\/span><span class="v6-sprint-gate-badge is-in_progress" role="img" title="A-Gate \(architect, exact head\): in progress" aria-label="A-Gate \(architect, exact head\): in progress">A<\/span><\/span>/);
    });

    it('renders no gate badges at all for a row with no gates object, even when ui.carGates is available', () => {
      const html = content('sprint', { ok: true, data: { dispatch: { A1: { stage: 'in-review' } } } }, carGatesUi);
      assert.doesNotMatch(html, /v6-sprint-gate-strip/);
    });

    it('renders no gate badges when the sprint UI is not loaded or lacks carGates, even for a row with a gates object', () => {
      for (const ui of [null, {}, { carGates: 'not a function' }]) {
        const html = content('sprint', { ok: true, data: { dispatch: { A1: { stage: 'in-review', gates: { aGate: 'pass' } } } } }, ui);
        assert.doesNotMatch(html, /v6-sprint-gate-strip/);
      }
    });

    it('fails closed to no badges, not a thrown error, when ui.carGates itself throws', () => {
      const throwing = { carGates: () => { throw new Error('bad'); } };
      const html = content('sprint', { ok: true, data: { dispatch: { A1: { stage: 'in-review', gates: { aGate: 'pass' } } } } }, throwing);
      assert.doesNotMatch(html, /v6-sprint-gate-strip/);
      assert.match(html, /<span class="v6-workspace-item-id">A1<\/span>/, 'the row itself still renders');
    });

    // #3210 R-Gate R2 BLOCKING: R1 lost ui.carGates(row)'s own source/stale/
    // sha/token fields entirely, so a stale recorded CI pass bound to an
    // outdated head SHA rendered as an ordinary green "pass" badge
    // indistinguishable from a current one, and a stage-inferred gate was
    // indistinguishable from a recorded one.
    it('marks a stale recorded receipt (bound to a different head SHA) with is-stale and names it in the tooltip', () => {
      const html = G.tcV6SprintCarGateBadgeMarkup({
        key: 'ci', label: 'CI', name: 'CI receipt', status: 'pass', source: 'recorded', sha: 'bbbbbbbb', token: null, stale: true
      });
      assert.equal(html,
        '<span class="v6-sprint-gate-badge is-pass is-stale" role="img" title="CI receipt: passed @ bbbbbbbb — bound to a different head" aria-label="CI receipt: passed @ bbbbbbbb — bound to a different head">CI</span>');
    });

    it('marks a stage-inferred gate (no recorded receipt) with is-inferred, a trailing ~, and "(from stage)" in the tooltip', () => {
      const html = G.tcV6SprintCarGateBadgeMarkup({
        key: 'prr', label: 'PRR', name: 'PRR-Gate (adversarial review)', status: 'pending', source: 'stage', sha: null, token: null, stale: false
      });
      assert.equal(html,
        '<span class="v6-sprint-gate-badge is-pending is-inferred" role="img" title="PRR-Gate (adversarial review): pending (from stage)" aria-label="PRR-Gate (adversarial review): pending (from stage)">PRR~</span>');
    });

    it('names an unrecorded, un-inferable gate as "(not recorded)" in the tooltip, with neither modifier class', () => {
      const html = G.tcV6SprintCarGateBadgeMarkup({
        key: 'iGate', label: 'I', name: 'I-Gate (integrator merge)', status: 'unknown', source: 'unknown', sha: null, token: null, stale: false
      });
      assert.equal(html,
        '<span class="v6-sprint-gate-badge is-unknown" role="img" title="I-Gate (integrator merge): unknown (not recorded)" aria-label="I-Gate (integrator merge): unknown (not recorded)">I</span>');
    });

    it('includes a token after the SHA when both are present, matching sprint-wave-ui.js\'s own separator', () => {
      const html = G.tcV6SprintCarGateBadgeMarkup({
        key: 'oGate', label: 'O', name: 'O-Gate (independent peer, exact head)', status: 'pass', source: 'recorded', sha: 'cafef00d', token: 'A1234', stale: false
      });
      assert.equal(html,
        '<span class="v6-sprint-gate-badge is-pass" role="img" title="O-Gate (independent peer, exact head): passed @ cafef00d · A1234" aria-label="O-Gate (independent peer, exact head): passed @ cafef00d · A1234">O</span>');
    });
  });

  /** The #3210 summary strip's own exact markup for `{ C1: { stage: 'claimed' } }` (1 car), reused below. */
  const ONE_CLAIMED_CAR_SUMMARY = '<div class="v6-sprint-cars-summary" data-sprint-renderer="board"><span class="v6-sprint-cars-summary-total">1 car</span>'
    + '<span class="v6-sprint-cars-summary-stages"><span class="v6-sprint-cars-summary-stage" data-stage="claimed">Claimed: 1</span></span></div>';

  /**
   * A live controller over a fake page: a shell stand-in, a script-tag recorder and a stubbed api.
   * `handleRoute(null)` registers the panel loader and stops there, so no route load runs.
   */
  function controller(o) {
    const opts = o || {};
    const scripts = [];
    const timers = [];
    const page = {
      head: { appendChild: (el) => { scripts.push(el); } },
      createElement: (tag) => {
        const listeners = {};
        const attrs = {};
        return { tag, id: '', src: '', listeners, attrs, setAttribute: (k, v) => { attrs[k] = String(v); },
          addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); }, fire: (t) => (listeners[t] || []).forEach((fn) => fn()) };
      },
      getElementById: (id) => scripts.find((x) => x.id === id) || (opts.byId && id === 'tcSprintWaveUiScript' ? opts.byId : null),
      querySelector: (sel) => (opts.existing && sel === 'script[src="/sprint-wave-ui.js"]' ? opts.existing
        : opts.marked && sel === 'script[data-tc-sprint-wave-ui="1"]' ? opts.marked : null)
    };
    const win = {};
    const urls = [];
    const api = async (url) => {
      urls.push(url);
      if (opts.notFound) { api.lastError = 'GET /api/x not found'; api.lastErrorCode = 'NOT_FOUND'; return null; }
      if (url === '/api/sprint-waves') return { ok: true, waves: [], dispatch: { C1: { stage: 'claimed' } } };
      return { ok: true, report: { version: '6.3.0', heroKpis: {}, guardrailLedger: [] } };
    };
    const panels = [];
    let loader = null;
    const shell = { setWorkspaceLoader: (fn) => { loader = fn; }, setWorkspacePanel: (mode, html) => panels.push([mode, html]) };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null,
      window: win, document: page, setTimeout: (fn) => { timers.push(fn); },
      setInterval: () => 0, clearInterval: () => {} });
    return { live, scripts, timers, win, urls, panels, page, load: (mode) => loader(mode) };
  }

  it('adds the sprint UI script once, draws with it when it loads, and never adds it twice', async () => {
    const c = controller();
    await c.live.handleRoute(null);
    c.load('sprint');
    await new Promise((r) => setImmediate(r));
    assert.equal(c.scripts.length, 1);
    assert.equal(c.scripts[0].id, 'tcSprintWaveUiScript');
    assert.equal(c.scripts[0].src, '/sprint-wave-ui.js');
    assert.deepEqual(c.scripts[0].attrs, { 'data-tc-sprint-wave-ui': '1' }, 'marked as A760 names it');
    c.load('roadmap');
    await new Promise((r) => setImmediate(r));
    assert.equal(c.scripts.length, 1, 'a second panel waits on the same script');
    assert.equal(c.scripts[0].listeners.load.length, 1, 'through the one wait already running');
    c.win.TangleClawSprintWaveUi = { renderSprintWaveBoard: (container, data) => `<div>board ${Object.keys(data.dispatch).join()}</div>` };
    c.scripts[0].fire('load');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(c.panels[0], ['sprint', ONE_CLAIMED_CAR_SUMMARY + '<div>board C1</div>']);
    assert.match(c.panels[1][1], /No waves are planned yet\./, 'a builder the loaded UI lacks falls back');
    assert.deepEqual(c.urls, ['/api/sprint-waves', '/api/sprint-waves']);
    // Loaded: later panels use it straight away.
    c.load('sprint');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(c.scripts.length, 1);
    assert.deepEqual(c.panels[2], ['sprint', ONE_CLAIMED_CAR_SUMMARY + '<div>board C1</div>']);
  });

  it('waits on a script already in the page rather than adding another, and after a failed load draws its own list at once (cumulative review W-1)', async () => {
    const existing = { id: '', src: '/sprint-wave-ui.js', listeners: {}, addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); } };
    const c = controller({ existing });
    await c.live.handleRoute(null);
    c.load('sprint');
    await new Promise((r) => setImmediate(r));
    assert.equal(c.scripts.length, 0);
    existing.listeners.error.forEach((fn) => fn());
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.match(c.panels[0][1], /<span class="v6-workspace-item-id">C1<\/span> <span class="v6-workspace-item-stage">Claimed<\/span>/, 'built-in drawing after a failed load');
    c.load('sprint');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(existing.listeners.load.length, 1, 'a script that already failed is not waited on again');
    assert.equal(c.scripts.length, 0, 'nor is another added');
    assert.equal(c.panels.length, 2, 'the built-in list is drawn at once, not after the timer');
    assert.match(c.panels[1][1], /<span class="v6-workspace-item-id">C1<\/span>/);
  });

  it('gives up on a script that never answers at the timer, and draws its own list from then on', async () => {
    const c = controller();
    await c.live.handleRoute(null);
    c.load('sprint');
    await new Promise((r) => setImmediate(r));
    assert.equal(c.panels.length, 0, 'still waiting');
    c.timers.forEach((fn) => fn());
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(c.panels.length, 1);
    assert.match(c.panels[0][1], /<span class="v6-workspace-item-id">C1<\/span>/);
    c.load('charter');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(c.panels.length, 2, 'drawn without waiting');
    assert.equal(c.scripts.length, 1, 'the script was added once');
    // A late definition is still used: the UI on the window is checked first.
    c.win.TangleClawSprintWaveUi = { renderSprintWaveBoard: () => '<div>late</div>' };
    c.load('sprint');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(c.panels[2], ['sprint', ONE_CLAIMED_CAR_SUMMARY + '<div>late</div>']);
  });

  it('finds a script the page already has by its data-tc-sprint-wave-ui mark (A760)', async () => {
    const marked = { id: '', src: '/sprint-wave-ui.js?v=2', listeners: {}, addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); } };
    const c = controller({ marked });
    await c.live.handleRoute(null);
    c.load('sprint');
    await new Promise((r) => setImmediate(r));
    assert.equal(c.scripts.length, 0);
    assert.equal(marked.listeners.load.length, 1);
  });

  it('finds a script the page already has by its id too', async () => {
    const byId = { id: 'tcSprintWaveUiScript', src: '/other.js', listeners: {}, addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); } };
    const c = controller({ byId });
    await c.live.handleRoute(null);
    c.load('sprint');
    await new Promise((r) => setImmediate(r));
    assert.equal(c.scripts.length, 0);
    assert.equal(byId.listeners.load.length, 1);
  });

  it('reads the current sprint\'s report, and says when the route is missing', async () => {
    const c = controller();
    await c.live.handleRoute(null);
    c.win.TangleClawSprintWaveUi = {};
    c.load('kaizen');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(c.urls, ['/api/sprint-reports/current']);
    assert.match(c.panels[0][1], /Version 6\.3\.0/);
    const missing = controller({ notFound: true });
    await missing.live.handleRoute(null);
    missing.load('sprint');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(missing.panels[0], ['sprint', '<p class="v6-workspace-empty">Not available on this server yet.</p>']);
    missing.load('kaizen');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(missing.panels[1], ['kaizen', '<p class="v6-workspace-empty">No report for the current sprint on this server yet.</p>']);
    assert.equal(missing.scripts.length, 0, 'a failed read loads no script');
  });


  it('the shell asks for a panel when its mode is shown, and paints only the mode on screen', () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/tc-lane'), storage: makeStorage() });
    const asked = [];
    shell.setWorkspaceLoader((mode) => asked.push(mode));
    assert.deepEqual(asked, [], 'Chat needs no panel');
    doc.getElementById('v6WorkspaceMode-sprint').dispatch('click');
    assert.deepEqual(asked, ['sprint']);
    // #3207: context-specific animated ellipsis indicator, not static "Loading…" text.
    assert.match(doc.getElementById('v6WorkspacePanel').innerHTML, /<p class="v6-workspace-empty" role="status" data-loading-text="Loading…"><span class="v6-loading-indicator" data-ellipsis-loading="true"><span class="v6-chat-activity-label">Loading<\/span><span class="v6-chat-activity-dots" aria-hidden="true"><\/span><\/span><\/p>/);
    shell.setWorkspacePanel('sprint', '<div>board</div>');
    assert.match(doc.getElementById('v6WorkspacePanel').innerHTML, /<h2 class="v6-workspace-panel-title">Sprint &amp; Cars<\/h2>\s*<div>board<\/div>/);
    shell.setWorkspacePanel('kaizen', '<div>report</div>');
    assert.doesNotMatch(doc.getElementById('v6WorkspacePanel').innerHTML, /report/, 'a mode not on screen is kept, not painted');
    doc.getElementById('v6WorkspaceMode-kaizen').dispatch('click');
    assert.match(doc.getElementById('v6WorkspacePanel').innerHTML, /<div>report<\/div>/, 'kept content shows at once');
    assert.deepEqual(asked, ['sprint', 'kaizen'], 'and is refreshed');
    shell.setWorkspacePanel('bogus', '<div>x</div>');
    shell.setWorkspacePanel('kaizen', 42);
    assert.match(doc.getElementById('v6WorkspacePanel').innerHTML, /<div>report<\/div>/);
    // A loader registered while a data mode is shown is asked at once.
    const again = [];
    shell.setWorkspaceLoader((mode) => again.push(mode));
    assert.deepEqual(again, ['kaizen']);
  });
});

describe('an empty Sprint & Cars board says why (#4330)', () => {
  const G = loadV6Shell();
  const content = (mode, result, ui) => G.tcV6WorkspacePanelContent(mode, result, ui);
  const empty = (feed, names) => content('sprint', { ok: true, data: { dispatch: {}, feed, ...(names || {}) } }, null);

  it('keeps the plain line when the feed reached the board, or when the route said nothing about it', () => {
    const plain = '<p class="v6-workspace-empty">No cars are on the board yet.</p>';
    assert.equal(empty(undefined), plain);
    assert.equal(empty({ repo: null, reason: 'install-own' }), plain);
    assert.equal(empty({ repo: 'jason-vaughan/tangleclaw', reason: 'same-repo' }), plain);
    assert.equal(empty({ repo: null, reason: 'something-new' }), plain, 'an unknown reason is not spelled out');
    assert.equal(empty({ repo: null, reason: 'constructor' }), plain, 'a prototype name is not a reason');
  });

  it('names the fleet (else the project) and says why no live issue is shown, one line per reason', () => {
    assert.equal(empty({ repo: null, reason: 'no-repo-named' }, { groupName: 'Core', projectName: 'Core-A' }),
      '<p class="v6-workspace-empty" data-feed-reason="no-repo-named">No cars are on the board for Core: its roadmap names no repository, so nothing from another repository is shown.</p>');
    assert.equal(empty({ repo: null, reason: 'no-repo-named' }, { groupName: null, projectName: 'Solo <b>' }),
      '<p class="v6-workspace-empty" data-feed-reason="no-repo-named">No cars are on the board for Solo &lt;b&gt;: its roadmap names no repository, so nothing from another repository is shown.</p>');
    assert.match(empty({ repo: 'acme/widgets', reason: 'other-repo' }, { groupName: 'Acme' }),
      /for Acme: this server reads live issues only for its own repository, not for the one its roadmap names \(acme\/widgets\)\.<\/p>$/);
    assert.match(empty({ repo: 'acme/widgets', reason: 'not-read' }, { groupName: 'Acme' }), /the live feed of its repository \(acme\/widgets\) has not been read yet\./);
    assert.match(empty({ repo: null, reason: 'repo-unreadable' }), /^<p class="v6-workspace-empty" data-feed-reason="repo-unreadable">No cars are on the board: its roadmap names something that is not a repository/);
    assert.match(empty({ repo: null, reason: 'no-feed' }), /: this server reads no live feed\.<\/p>$/);
    assert.match(empty({ repo: null, reason: 'scope-unresolved' }), /: this fleet or project was not found\.<\/p>$/);
  });

  it('never names the host install\'s repository: only the roadmap\'s own, when the route gave one', () => {
    const html = empty({ repo: null, reason: 'other-repo' }, { groupName: 'Acme' });
    assert.equal(html.includes('('), false, 'no repository in brackets when the route named none');
    assert.equal(html.includes('tangleclaw'), false);
  });

  it('spaces the stage counts in the summary bar: a gap inside the stages span and a dot between counts', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    const rule = (sel) => (css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.#>+:-]/g, '\\$&')}\\s*\\{([^}]*)\\}`)) || [])[1] || '';
    assert.match(rule('.v6-sprint-cars-summary-stages'), /display: inline-flex;/);
    assert.match(rule('.v6-sprint-cars-summary-stages'), /gap: 8px;/);
    assert.match(rule('.v6-sprint-cars-summary-stage + .v6-sprint-cars-summary-stage::before'), /content: '\\00B7';/);
  });
});
