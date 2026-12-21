'use strict';

/**
 * The v6 shell UI fix pack: CLI gate choices sent as raw keystrokes with one
 * listener per button (#3626), the sidebar fleet row's Start and Fleet
 * Settings buttons sharing the row (#3644), autofill suppression on
 * non-login inputs (#3645), Docs deep links matching a hand-typed `&doc=`
 * (#3646), and a two-step Kill & Relaunch with a popover placed beside its
 * badge (#3647). Small tier: the real shipped `public/v6-shell.js` in a vm
 * sandbox over the shared mini DOM, and `public/style.css` read as text.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument, makeElement, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow, mountShell, TWO_GROUP_TREE } = require('./helpers/v6-shell');

const API_HELPER = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const LIVE_ROW = {
  id: 11, name: 'TC-Lane-A', engine: { id: 'claude', name: 'Claude Code' },
  session: { active: true, status: 'active', wrapping: false, startupReadiness: { state: 'ready' } }
};

/** Let queued promise callbacks run. */
async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

/**
 * Every rule's selector list (whitespace collapsed) and declarations, in order.
 * Media preludes are skipped; their inner rules still appear.
 * @param {string} css - Comment-stripped stylesheet text (or a media block's body).
 * @returns {Array<{selectors: string[], body: string}>}
 */
function rules(css) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    const prelude = m[1].trim();
    if (prelude.startsWith('@')) continue;
    out.push({ selectors: prelude.split(',').map((x) => x.trim().replace(/\s+/g, ' ')), body: m[2] });
  }
  return out;
}

/**
 * The declarations of the first rule whose selector list is exactly `selector`.
 * @param {string} css - Comment-stripped stylesheet text (or a media block's body).
 * @param {string} selector - A selector list, comma separated.
 * @returns {string|null}
 */
function ruleBody(css, selector) {
  const want = selector.split(',').map((x) => x.trim().replace(/\s+/g, ' ')).join(',');
  const hit = rules(css).find((r) => r.selectors.join(',') === want);
  return hit ? hit.body : null;
}

/**
 * The body of every `@media (pointer: coarse)` block, joined.
 * @param {string} css
 * @returns {string}
 */
function coarseBlocks(css) {
  const out = [];
  const re = /@media \(pointer: coarse\)\s*\{/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    let depth = 1;
    let i = re.lastIndex;
    for (; i < css.length && depth; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
    }
    out.push(css.slice(re.lastIndex, i - 1));
  }
  return out.join('\n');
}

describe('CLI gate choices go to the pane as single raw keystrokes (#3626)', () => {
  /**
   * A live conversation whose pane tail shows a permission gate, with the
   * shell's raw-key fetch and its chat send both recorded.
   * @returns {Promise<object>}
   */
  async function mountGate() {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const api = async (url) => {
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1592 };
      if (/conversation\/events/.test(url)) return { events: [] };
      if (/peek/.test(url)) return { lines: ['❯ 1. Allow', 'Do you want to proceed?'] };
      return null;
    };
    api.lastError = null;
    const fetched = [];
    const chatSends = [];
    const timers = [];
    const pending = [];
    let shell = null;
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => ({ ok: true }), storage: null,
      setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null,
      onRender: (r) => pending.push(live.handleRoute(r)),
      onSendChat: (t) => chatSends.push(t),
      fetch: async (url, init) => {
        if (url === '/api/auth/me') return { ok: true, json: async () => ({ openInstallToken: 'open-tok' }) };
        fetched.push({ url, method: init.method, headers: init.headers, body: JSON.parse(init.body) });
        return { ok: true };
      } });
    pending.push(live.handleRoute(shell.getRoute()));
    while (pending.length) await pending.shift();
    // The page's real proof helpers, as index.html loads them, with a signed-in
    // session's CSRF cookie. Set after the shell and controller are built, so
    // their own document wiring is untouched.
    vm.runInContext(API_HELPER, G);
    G.document = { cookie: 'tc_csrf=csrf-tok' };
    // The mini DOM keeps no class index, so hand the wiring the gate buttons a
    // real page would find: the same elements on every poll, as paintIfChanged
    // leaves them when the card has not changed.
    const buttons = ['1', '2', '3'].map((key) => {
      const btn = makeElement('button', doc);
      btn.setAttribute('data-gate-key', key);
      return btn;
    });
    doc.querySelectorAll = (sel) => (sel === '.v6-chat-gate-action' ? buttons : []);
    const poll = async () => { await timers[timers.length - 1](); await flush(); };
    return { root, fetched, chatSends, buttons, poll };
  }

  it('a click sends the chosen key once as { rawKey } to the session command route, and nothing through the chat send', async () => {
    const m = await mountGate();
    await m.poll();
    assert.match(m.root.innerHTML, /class="v6-chat-gate-action" data-gate-key="3">3 \/ No<\/button>/);
    m.buttons[2].dispatch('click');
    await flush();
    assert.deepEqual(m.fetched.map(({ url, method, body }) => ({ url, method, body })),
      [{ url: '/api/sessions/TC-Lane-PM/command', method: 'POST', body: { rawKey: '3' } }]);
    assert.deepEqual(m.chatSends, [], 'no bracketed paste + Enter, which would confirm the highlighted option');
  });

  it('the answer carries the operator proof the server requires of a choice key: open-install token and CSRF token', async () => {
    const m = await mountGate();
    await m.poll();
    m.buttons[0].dispatch('click');
    await flush();
    assert.equal(m.fetched.length, 1);
    assert.equal(m.fetched[0].headers['X-TC-Open-Token'], 'open-tok');
    assert.equal(m.fetched[0].headers['X-CSRF-Token'], 'csrf-tok');
    assert.equal(m.fetched[0].headers['Content-Type'], 'application/json');
  });

  it('repeated 4s polls over an unchanged card leave one listener per button, so one click is one keystroke', async () => {
    const m = await mountGate();
    await m.poll();
    await m.poll();
    await m.poll();
    await m.poll();
    m.buttons[1].dispatch('click');
    await flush();
    assert.deepEqual(m.fetched.map((f) => f.body), [{ rawKey: '2' }]);
    m.buttons[0].dispatch('click');
    await flush();
    assert.deepEqual(m.fetched.map((f) => f.body), [{ rawKey: '2' }, { rawKey: '1' }]);
  });
});

describe('the sidebar fleet row keeps Start and Fleet Settings side by side (#3644, reworked by #3705)', () => {
  it('the project and fleet names ellipsize inside the row, above a readable floor', () => {
    for (const sel of ['.v6-tree-row > .v6-shell-fleet', '.v6-tree-row > .v6-shell-project']) {
      const body = ruleBody(CSS, sel);
      assert.ok(body, `a rule for ${sel}`);
      assert.match(body, /overflow:\s*hidden/);
      assert.match(body, /text-overflow:\s*ellipsis/);
      assert.match(body, /white-space:\s*nowrap/);
    }
    // #3705: `flex: 1` (basis 0) let the Start label squeeze the name to a
    // few pixels; the name now has a basis and a floor of its own.
    assert.match(ruleBody(CSS, '.v6-tree-row > a'), /flex:\s*1 1 48px;[\s\S]*min-width:\s*48px/);
  });

  it('the gear and the pencil never shrink; a row too narrow for Start wraps it, right-aligned, onto its own line', () => {
    assert.match(ruleBody(CSS, '.v6-tree-row > .v6-tree-fleet-settings-btn'), /flex:\s*none/);
    assert.match(ruleBody(CSS, '.v6-tree-row > .v6-sidebar-rename-btn'), /flex:\s*none/);
    assert.match(ruleBody(CSS, '.v6-tree-row'), /flex-wrap:\s*wrap/);
    const start = ruleBody(CSS, '.v6-tree-row > .v6-tree-start-fleet-btn');
    assert.match(start, /flex:\s*0 1 auto/);
    assert.match(start, /min-width:\s*0/);
    assert.match(start, /margin-left:\s*auto/);
    assert.match(start, /text-overflow:\s*ellipsis/, 'ellipsis only once even its own line is too narrow');
    const both = ruleBody(CSS, '.v6-tree-row > .v6-tree-start-fleet-btn, .v6-tree-row > .v6-tree-fleet-settings-btn');
    assert.match(both, /white-space:\s*nowrap/);
  });

  it('compact on a fine pointer, lifted back to the 44px floor wherever the pointer is coarse', () => {
    const both = ruleBody(CSS, '.v6-tree-row > .v6-tree-start-fleet-btn, .v6-tree-row > .v6-tree-fleet-settings-btn');
    assert.match(both, /min-height:\s*26px/);
    const coarse = coarseBlocks(CSS);
    assert.match(ruleBody(coarse, '.v6-tree-row > .v6-tree-start-fleet-btn, .v6-tree-row > .v6-tree-fleet-settings-btn'), /min-height:\s*44px/);
    assert.match(ruleBody(coarse, '.v6-tree-row > .v6-tree-fleet-settings-btn'), /min-width:\s*44px/);
  });

  it('every new rule is scoped to the sidebar row, so the overview page\'s Start Fleet button keeps its size', () => {
    const touching = rules(CSS).flatMap((r) => r.selectors).filter((sel) => /\.v6-tree-(start-fleet|fleet-settings)-btn/.test(sel));
    assert.ok(touching.length > 0);
    for (const sel of touching) assert.match(sel, /^\.v6-tree-row > \.v6-tree-(start-fleet|fleet-settings)-btn$/, sel);
  });

  it('the row renders the name, then Start (last, after any gear — #3705), all inside one .v6-tree-row', () => {
    const { shell, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([{ id: 11, name: 'TC-Lane-A', engine: { id: 'claude' }, session: null },
      { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: null }]);
    const row = /<div class="v6-tree-row">[^]*?id="v6TreeLink-f0-0"[^]*?<\/div>/.exec(root.innerHTML);
    assert.ok(row, 'the fleet row');
    assert.match(row[0], /id="v6TreeLink-f0-0"[^]*id="v6TreeStartFleet-f0-0"[^]*<\/button><\/div>$/, 'Start is the row\'s last control');
  });
});

describe('non-login inputs opt out of password managers (#3645)', () => {
  const ATTRS = /autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore/;

  it('the sidebar inline rename input and its form', () => {
    const G = loadV6Shell();
    const tree = [{ id: '1', displayName: 'Alpha', fleets: [{ id: '10', displayName: 'Fleet', members: [{ seatId: '5', role: 'Alpha-PM' }] }] }];
    const html = G.tcV6SidebarMarkup(tree, { rename: { key: 'm:5' } });
    const input = /<input id="v6TreeRenameInput-[^"]+"[^>]*>/.exec(html);
    assert.ok(input, 'the rename input renders');
    assert.match(input[0], ATTRS);
    assert.match(html, /<form id="v6TreeRenameForm-[^"]+"[^>]*autocomplete="off"/);
  });

  it('the sidebar filter search', () => {
    const { root } = mountShell({ tree: TWO_GROUP_TREE });
    const input = /<input type="search" id="v6FilterSearch"[^>]*>/.exec(root.innerHTML);
    assert.ok(input);
    assert.match(input[0], ATTRS);
  });

  it('the chat rename input and its form', () => {
    const G = loadV6Shell();
    const html = G.tcV6ConversationViewMarkup({ project: { id: 12, name: 'TC-Lane-A' }, sessionId: null, events: [],
      chat: { mode: 'direct', status: 'offline', members: [], rename: { open: true } } });
    const input = /<input id="v6ChatRenameInput"[^>]*>/.exec(html);
    assert.ok(input, 'the open rename form renders its input');
    assert.match(input[0], ATTRS);
    assert.match(html, /<form id="v6ChatRenameForm"[^>]*autocomplete="off"/);
  });
});

describe('a Docs deep link matches the document it names, however it is spelled (#3646)', () => {
  const G = loadV6Shell();
  const DOCS = [
    { id: 'roadmap', title: 'Roadmap' },
    { id: 'charter', title: 'Project Charter' },
    { id: 'sprint-reports', title: 'Sprint Reports' }
  ];

  it('an exact id wins as before', () => {
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, 'charter'), 'charter');
  });

  it('case, underscores and spaces in place of hyphens still find the id', () => {
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, 'Charter'), 'charter');
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, 'CHARTER'), 'charter');
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, 'sprint_reports'), 'sprint-reports');
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, 'Sprint Reports'), 'sprint-reports');
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, ' SPRINT-reports '), 'sprint-reports');
  });

  it('a title names its document too', () => {
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, 'project_charter'), 'charter');
  });

  it('a name matching nothing, or no name, resolves to nothing and never throws', () => {
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, 'nope'), null);
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, ''), null);
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, '___'), null);
    assert.equal(G.tcV6ResolveSsotDocId(DOCS, null), null);
    assert.equal(G.tcV6ResolveSsotDocId(null, 'charter'), null);
  });

  /**
   * The real shell and controller on a cold load of `hash`, the project list
   * held back until after the first workspace load asks for it.
   * @param {string} hash
   * @returns {Promise<{mounts: string[], poll: () => Promise<void>}>}
   */
  async function coldLoad(hash) {
    const S = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const mounts = [];
    const pageWin = {
      tcV6MountSsotView: (d, o) => { mounts.push(o.activeDocumentId); return '<div></div>'; },
      tcV6AttachSsotViewListeners: () => {}
    };
    let release;
    const gate = new Promise((r) => { release = r; });
    const calls = [];
    const api = async (url) => {
      calls.push(url);
      if (url === '/api/projects') { await gate; return { projects: [{ id: 1, name: 'P1', engine: { id: 'claude' } }] }; }
      if (url === '/api/sessions/P1/status') return { active: true, sessionId: 9 };
      if (url === '/api/v6/projects/1/ssot-docs') return { manifest: { documents: DOCS.map((d) => Object.assign({ kind: 'markdown' }, d)) }, canPublish: false };
      if (url.startsWith('/api/v6/projects/1/ssot-docs/')) return { bodyHtml: '<p>doc</p>' };
      if (/conversation\/events/.test(url)) return { events: [] };
      return null;
    };
    api.lastError = null;
    const timers = [];
    const pending = [];
    let shell = null;
    const live = S.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null,
      window: pageWin, document: { getElementById: () => null },
      setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {}, setTimeout: () => 0 });
    shell = S.tcCreateV6Shell(doc, { root, window: makeFakeWindow(hash), storage: null, onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    await flush();
    release();
    while (pending.length) await pending.shift();
    await flush();
    return {
      mounts,
      calls,
      doc,
      route: () => plain(shell.getRoute()),
      poll: async () => { for (const t of timers) await t(); await flush(); },
      settle: async () => { await flush(); while (pending.length) await pending.shift(); await flush(); }
    };
  }

  for (const [label, hash, want] of [
    ['the canonical id', '#/projects/1?tab=docs&doc=charter', 'charter'],
    ['doc= ahead of tab=', '#/projects/1?doc=charter&tab=docs', 'charter'],
    ['another case', '#/projects/1?tab=docs&doc=Charter', 'charter'],
    ['an underscore for the hyphen', '#/projects/1?tab=docs&doc=sprint_reports', 'sprint-reports']
  ]) {
    it(`a cold load opens the named document, not the first one: ${label}`, async () => {
      const c = await coldLoad(hash);
      assert.ok(c.mounts.length > 0, 'the Docs panel painted');
      assert.ok(c.mounts.every((id) => id === want), `every paint showed ${want}: ${JSON.stringify(c.mounts)}`);
      await c.poll();
      await c.poll();
      assert.ok(c.mounts.every((id) => id === want), `still ${want} after two polls: ${JSON.stringify(c.mounts)}`);
      assert.equal(c.route().tab, 'docs');
    });
  }

  // #3646 (Arc A-V6811-G0-W2-R1.2): live Gate 4 QA found `#/projects/<name>
  // ?tab=docs` stuck on its loading line with no request at all, by deep link
  // and by a click on the Docs tab alike. A route naming its project resolved
  // to no project, so nothing behind it ever loaded.
  const manifestReads = (c) => c.calls.filter((u) => u === '/api/v6/projects/1/ssot-docs').length;

  for (const [label, hash, want] of [
    ['by name', '#/projects/P1?tab=docs&doc=charter', 'charter'],
    ['by name in another case', '#/projects/p1?tab=docs&doc=Sprint%20Reports', 'sprint-reports']
  ]) {
    it(`a cold load of a project named in the route opens Docs on the named document: ${label}`, async () => {
      const c = await coldLoad(hash);
      assert.equal(manifestReads(c), 1, 'the manifest is read once, not stuck and not twice');
      assert.ok(c.mounts.length > 0, 'the Docs panel painted');
      assert.ok(c.mounts.every((id) => id === want), `every paint showed ${want}: ${JSON.stringify(c.mounts)}`);
    });
  }

  it('a cold load of a Docs deep link reads the manifest once, and polls never read it again', async () => {
    const c = await coldLoad('#/projects/1?tab=docs');
    assert.equal(manifestReads(c), 1);
    await c.poll();
    await c.poll();
    assert.equal(manifestReads(c), 1);
  });

  it('clicking the Docs tab on a project named in the route loads it once; leaving and coming back loads it once more', async () => {
    const c = await coldLoad('#/projects/P1');
    assert.equal(manifestReads(c), 0, 'Chat is the default tab, so Docs is not read');
    c.doc.getElementById('v6WorkspaceMode-docs').dispatch('click');
    await c.settle();
    assert.equal(manifestReads(c), 1, 'the click loads Docs, not a loading line forever');
    assert.ok(c.mounts.length > 0);
    c.doc.getElementById('v6WorkspaceMode-chat').dispatch('click');
    await c.settle();
    c.doc.getElementById('v6WorkspaceMode-docs').dispatch('click');
    await c.settle();
    assert.equal(manifestReads(c), 2, 'one read per visit, never two');
  });

  it('chat routing is unchanged: a project route with no tab opens its chat by id or name, and an unknown name resolves to nothing', async () => {
    for (const hash of ['#/projects/1', '#/projects/P1']) {
      const c = await coldLoad(hash);
      assert.ok(c.calls.includes('/api/sessions/P1/status'), `${hash} opened P1's chat`);
      assert.equal(c.calls.filter((u) => /ssot-docs/.test(u)).length, 0, `${hash} read no Docs`);
      assert.equal(c.route().tab, undefined);
    }
    const none = await coldLoad('#/projects/nope?tab=docs');
    assert.equal(none.calls.filter((u) => /\/api\/sessions\/|ssot-docs/.test(u)).length, 0, 'no project, so no chat and no Docs read');
  });
});

describe('Kill & Relaunch takes two steps, like Kill (#3647)', () => {
  /**
   * A mounted sidebar with TC-Lane-A live and its quick-action popover open.
   * @returns {{doc: object, root: object, calls: object}}
   */
  function openPopover() {
    const calls = { kill: [], killAndRelaunch: [] };
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setMemberLifecycleActions({
      kill: async (role) => { calls.kill.push(role); return { ok: true, message: 'killed' }; },
      killAndRelaunch: async (role) => { calls.killAndRelaunch.push(role); return { ok: true, message: 'relaunched' }; }
    });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    return { doc, root, calls };
  }

  it('the first click only arms it: nothing runs, and Confirm and Cancel replace it', async () => {
    const { doc, root, calls } = openPopover();
    doc.getElementById('v6MemberActionKillRelaunch-m0-0-0').dispatch('click');
    await flush();
    assert.deepEqual(calls.killAndRelaunch, []);
    assert.match(root.innerHTML, /id="v6MemberActionKillRelaunchConfirm-m0-0-0" class="btn btn-secondary btn-small v6-member-actions-btn btn-danger">Confirm Kill &amp; Relaunch<\/button>/);
    assert.match(root.innerHTML, /id="v6MemberActionKillRelaunchCancel-m0-0-0"/);
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionKillRelaunch-m0-0-0"/);
  });

  it('Confirm runs it once, by role', async () => {
    const { doc, calls } = openPopover();
    doc.getElementById('v6MemberActionKillRelaunch-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionKillRelaunchConfirm-m0-0-0').dispatch('click');
    await flush();
    assert.deepEqual(calls.killAndRelaunch, ['TC-Lane-A']);
    assert.deepEqual(calls.kill, []);
  });

  it('Cancel disarms it without running anything', async () => {
    const { doc, root, calls } = openPopover();
    doc.getElementById('v6MemberActionKillRelaunch-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionKillRelaunchCancel-m0-0-0').dispatch('click');
    await flush();
    assert.deepEqual(calls.killAndRelaunch, []);
    assert.match(root.innerHTML, /id="v6MemberActionKillRelaunch-m0-0-0"/);
  });

  it('only one of Kill and Kill & Relaunch is armed at a time', () => {
    const { doc, root } = openPopover();
    doc.getElementById('v6MemberActionKillRelaunch-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionKill-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionKillConfirm-m0-0-0"/);
    assert.match(root.innerHTML, /id="v6MemberActionKillRelaunch-m0-0-0"/);
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionKillRelaunchConfirm-m0-0-0"/);
    doc.getElementById('v6MemberActionKillRelaunch-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionKillRelaunchConfirm-m0-0-0"/);
    assert.match(root.innerHTML, /id="v6MemberActionKill-m0-0-0"/);
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionKillConfirm-m0-0-0"/);
  });

  it('closing and reopening the popover starts disarmed', () => {
    const { doc, root } = openPopover();
    doc.getElementById('v6MemberActionKillRelaunch-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionKillRelaunch-m0-0-0"/);
    assert.doesNotMatch(root.innerHTML, /KillRelaunchConfirm/);
  });
});

describe('the quick-action popover sits beside its badge, not on the next row (#3647)', () => {
  const G = loadV6Shell();
  const place = (t, p, v) => plain(G.tcV6MemberPopoverPlacement(t, p, v));
  const trigger = { top: 100, bottom: 122, left: 200, right: 230 };
  const size = { width: 180, height: 160 };

  it('to the right of the trigger when it fits, top-aligned with the row, clear of the row below', () => {
    const p = place(trigger, size, { width: 1280, height: 800 });
    assert.deepEqual(p, { top: 100, left: 238, side: 'right' });
    assert.ok(p.left > trigger.right, 'starts past the badge column, so no sidebar badge is under it');
  });

  it('to the left when the right edge would overflow', () => {
    const p = place({ top: 100, bottom: 122, left: 300, right: 330 }, size, { width: 400, height: 800 });
    assert.equal(p.side, 'left');
    assert.equal(p.left, 300 - 8 - 180);
    assert.ok(p.left + size.width < 300, 'ends before the trigger');
  });

  it('below only as a last resort, clamped into a narrow viewport', () => {
    const p = place({ top: 100, bottom: 122, left: 100, right: 130 }, size, { width: 320, height: 800 });
    assert.equal(p.side, 'below');
    assert.equal(p.top, 130);
    assert.ok(p.left >= 4 && p.left + size.width <= 316);
  });

  it('flips above when there is no room below either', () => {
    const p = place({ top: 700, bottom: 722, left: 100, right: 130 }, size, { width: 320, height: 760 });
    assert.equal(p.side, 'below');
    assert.equal(p.top, 700 - 8 - 160);
  });

  it('a side placement is pulled up to stay inside a short viewport', () => {
    const p = place({ top: 700, bottom: 722, left: 200, right: 230 }, size, { width: 1280, height: 760 });
    assert.equal(p.side, 'right');
    assert.equal(p.top, 760 - 160 - 4);
  });

  it('an unknown viewport falls back to the right side, unclamped', () => {
    assert.deepEqual(place(trigger, size, { width: 0, height: 0 }), { top: 100, left: 238, side: 'right' });
  });
});

describe('the quick-action popover paints over the composer and status bar, from any row (#3684)', () => {
  const MEDUSA_LIVE = { id: 21, name: 'Medusa-PM', engine: { id: 'claude', name: 'Claude Code' },
    session: { active: true, status: 'active', wrapping: false, startupReadiness: { state: 'ready' } } };

  /**
   * A mounted sidebar with both live rows, the document given real
   * listeners (mini-dom's has none), and the BOTTOM row's popover open.
   * @returns {{doc: object, root: object, win: object, shell: object, fire: Function, calls: object}}
   */
  function openBottomRow() {
    const calls = { killAndRelaunch: [] };
    const { shell, doc, root, win } = mountShell({ tree: TWO_GROUP_TREE });
    const docListeners = {};
    doc.addEventListener = (type, fn) => { (docListeners[type] || (docListeners[type] = [])).push(fn); };
    doc.removeEventListener = (type, fn) => { docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn); };
    const fire = (type, evt) => (docListeners[type] || []).slice().forEach((fn) => fn(evt || { type }));
    shell.setMemberLifecycleActions({
      killAndRelaunch: async (role) => { calls.killAndRelaunch.push(role); return { ok: true, message: 'relaunched' }; }
    });
    shell.setProjects([LIVE_ROW, MEDUSA_LIVE]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').dispatch('click');
    return { doc, root, win, shell, fire, calls };
  }

  /**
   * Give the open popover and its trigger a layout, as a browser would.
   * @param {object} doc
   * @param {{top: number, bottom: number, left: number, right: number}} triggerRect
   * @returns {object} The popover element.
   */
  function layout(doc, triggerRect) {
    const popover = doc.getElementById('v6MemberActionsPopover-m1-0-0');
    popover.style = popover.style || {};
    popover.getBoundingClientRect = () => ({ width: 180, height: 160 });
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').getBoundingClientRect = () => triggerRect;
    return popover;
  }

  it('is drawn at the shell\'s top level, after the sidebar, the main pane and the status bar, never inside the sticky sidebar', () => {
    const { root } = openBottomRow();
    const html = root.innerHTML;
    const at = html.indexOf('id="v6MemberActionsPopover-m1-0-0"');
    assert.ok(at > 0, 'the popover is open');
    assert.ok(at > html.indexOf('</nav>'), 'after the sidebar closes');
    assert.ok(at > html.indexOf('</main>'), 'after the main pane (the chat composer)');
    assert.ok(at > html.lastIndexOf('</footer>'), 'after the status bar footer');
    const nav = html.slice(html.indexOf('<nav id="v6ShellSidebar"'), html.indexOf('</nav>'));
    assert.doesNotMatch(nav, /id="v6MemberActionsPopover/);
    assert.match(nav, /id="v6MemberActionsTrigger-m1-0-0"[^>]*aria-expanded="true"[^>]*aria-controls="v6MemberActionsPopover-m1-0-0"/);
  });

  it('is a fixed overlay on the drawer\'s own layer token, no taller than the viewport', () => {
    const { root } = openBottomRow();
    const style = /id="v6MemberActionsPopover-m1-0-0" class="v6-member-actions-popover" style="([^"]*)"/.exec(root.innerHTML)[1];
    assert.match(style, /position:fixed;/);
    assert.match(style, /z-index:var\(--z-drawer,300\);/);
    assert.match(style, /max-height:calc\(100vh - 8px\);overflow-y:auto;/);
    assert.match(CSS, /--z-drawer: 300;/, 'the token exists, so this is the scale\'s own layer, not a guess');
  });

  it('a bottom row near the viewport\'s foot is placed beside its badge and pulled up inside the viewport', () => {
    const { doc, win, fire } = openBottomRow();
    win.innerWidth = 1280;
    win.innerHeight = 768;
    const popover = layout(doc, { top: 740, bottom: 762, left: 200, right: 230 });
    fire('scroll');
    assert.equal(popover.style.position, 'fixed');
    assert.equal(popover.style.top, `${768 - 160 - 4}px`);
    assert.equal(popover.style.left, '238px');
  });

  it('follows its badge when the sidebar scrolls or the window resizes', () => {
    const { doc, win, fire } = openBottomRow();
    win.innerWidth = 1280;
    win.innerHeight = 768;
    const popover = layout(doc, { top: 740, bottom: 762, left: 200, right: 230 });
    fire('scroll');
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').getBoundingClientRect = () => ({ top: 300, bottom: 322, left: 200, right: 230 });
    fire('scroll');
    assert.equal(popover.style.top, '300px');
    win.innerWidth = 360;
    win.dispatch('resize');
    assert.equal(popover.style.left, '12px', 'a narrow window puts it on the left of the badge, clamped');
  });

  it('once closed, it is gone and nothing repositions on scroll or resize', () => {
    const { doc, root, win, fire } = openBottomRow();
    const popover = layout(doc, { top: 100, bottom: 122, left: 200, right: 230 });
    fire('keydown', { key: 'Escape' });
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionsPopover/);
    fire('scroll');
    win.dispatch('resize');
    assert.equal(popover.style.top, undefined, 'the detached listeners never placed it');
  });

  it('keeps #3647\'s two-step Kill & Relaunch: armed in the overlay, confirmed once, by role', async () => {
    const { doc, root, calls } = openBottomRow();
    doc.getElementById('v6MemberActionKillRelaunch-m1-0-0').dispatch('click');
    await flush();
    assert.deepEqual(calls.killAndRelaunch, [], 'the first click only arms it');
    const html = root.innerHTML;
    assert.ok(html.indexOf('id="v6MemberActionKillRelaunchConfirm-m1-0-0"') > html.indexOf('</nav>'), 'Confirm is in the overlay');
    doc.getElementById('v6MemberActionKillRelaunchConfirm-m1-0-0').dispatch('click');
    await flush();
    assert.deepEqual(calls.killAndRelaunch, ['Medusa-PM']);
  });

  it('inside the open mobile drawer, it is drawn after the drawer, so it paints over it on the same layer', () => {
    const { doc, root } = openBottomRow();
    doc.getElementById('v6ShellDrawerToggle').dispatch('click');
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').dispatch('click');
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').dispatch('click');
    const html = root.innerHTML;
    assert.match(html, /class="v6-shell-sidebar is-open"/);
    assert.ok(html.indexOf('id="v6MemberActionsPopover-m1-0-0"') > html.indexOf('</nav>'));
  });

  it('a caller of the pure sidebar markup with no portal still gets the popover in the row', () => {
    const G = loadV6Shell();
    const html = G.tcV6SidebarMarkup(TWO_GROUP_TREE, {
      memberInfo: () => ({ engine: 'claude', sessionActive: true }),
      memberActions: { openKey: 'm:21' }
    });
    assert.match(html, /v6-member-actions-popover" style="position:absolute;/);
  });
});

describe('Active Fleets filter, live fleet names and their hover summary (#3704)', () => {
  const G = loadV6Shell();
  const TREE = [
    { id: 'tc-lane', displayName: 'TC-Lane', fleets: [{ id: 'tc-lane', displayName: 'TC-Lane Fleet',
      members: [{ seatId: '11', role: 'TC-Lane-A' }, { seatId: '12', role: 'TC-Lane-PM' }, { seatId: '13', role: 'TC-Lane-B' }] }] },
    { id: 'medusa', displayName: 'Medusa', fleets: [{ id: 'medusa', displayName: 'Medusa Fleet',
      members: [{ seatId: '21', role: 'Medusa-PM' }] }] }
  ];
  const ROWS = [
    { id: 11, name: 'TC-Lane-A', engine: { id: 'claude' }, session: { active: true } },
    { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: { active: null } },
    { id: 13, name: 'TC-Lane-B', engine: { id: 'claude' }, session: null },
    { id: 21, name: 'Medusa-PM', engine: { id: 'claude' }, session: { active: false } }
  ];
  const byId = new Map(ROWS.map((r) => [String(r.id), r]));

  it('filterTree activeOnly keeps only fleets with a running member — all of their members — and counts a timed-out poll as running', () => {
    const shown = plain(G.tcV6FilterTree(TREE, { activeOnly: true }, byId));
    assert.deepEqual(shown.map((p) => p.id), ['tc-lane']);
    assert.deepEqual(shown[0].fleets[0].members.map((m) => m.role), ['TC-Lane-A', 'TC-Lane-PM', 'TC-Lane-B'], 'offline members of an active fleet stay');
    const onlyNull = new Map([['21', { id: 21, session: { active: null } }]]);
    assert.deepEqual(plain(G.tcV6FilterTree(TREE, { activeOnly: true }, onlyNull)).map((p) => p.id), ['medusa'], '#3405: active === null is live');
    assert.equal(G.tcV6FilterTree(TREE, {}, byId).length, 2, 'off by default');
  });

  it('fleetLiveSummary names who is running, caps the list, and is empty when nothing runs', () => {
    assert.equal(G.tcV6FleetLiveSummary(['TC-Lane-PM', 'TC-Lane-Arc'], 7), '2 of 7 running: TC-Lane-PM, TC-Lane-Arc');
    const ten = Array.from({ length: 10 }, (_, i) => `L${i}`);
    assert.equal(G.tcV6FleetLiveSummary(ten, 12), '10 of 12 running: L0, L1, L2, L3, L4, L5, L6, L7, +2 more');
    assert.equal(G.tcV6FleetLiveSummary([], 3), '');
  });

  it('a fleet and its project with a running member draw their names live green with the summary as the hover title; an idle one stays plain', () => {
    const memberInfo = (seat) => G.tcV6MemberIndicators(byId.get(String(seat)), {});
    const html = G.tcV6SidebarMarkup(TREE, { memberInfo });
    assert.match(html, /<a class="v6-shell-project is-live" id="v6TreeLink-p0" title="2 of 3 running: TC-Lane-A, TC-Lane-PM"/);
    assert.match(html, /<a class="v6-shell-fleet is-live" id="v6TreeLink-f0-0" title="2 of 3 running: TC-Lane-A, TC-Lane-PM"/);
    assert.match(html, /id="v6TreeLink-f0-0"[^>]*>TC-Lane Fleet<span class="sr-only"> \(2 of 3 running\)<\/span><\/a>/,
      'the live state is in the link\'s accessible name too, not only in colour and a hover title');
    assert.match(html, /<a class="v6-shell-project" id="v6TreeLink-p1" data-rename-dblclick/, 'Medusa has nobody running');
    assert.doesNotMatch(html, /id="v6TreeLink-p1"[^>]*>Medusa<span class="sr-only">/);
    assert.doesNotMatch(html, /id="v6TreeLink-p1" title=/);
  });

  it('the catch-all Workspace Projects bucket never goes green — it is not a fleet', () => {
    const tree = [{ id: 'workspace', displayName: 'Workspace Projects', fleets: [{ id: 'workspace', displayName: 'Workspace Projects',
      members: [{ seatId: '11', role: 'TC-Lane-A' }] }] }];
    const html = G.tcV6SidebarMarkup(tree, { memberInfo: (seat) => G.tcV6MemberIndicators(byId.get(String(seat)), {}) });
    assert.doesNotMatch(html, /v6-shell-project is-live/);
  });

  it('choosing Active Fleets narrows the sidebar, is remembered for the tab, goes to Overview, and picking a fleet turns it off', () => {
    const storage = makeStorageLocal();
    const m = mountShell({ tree: TREE, storage });
    m.shell.setProjects(ROWS);
    const pick = (value) => { const el = m.doc.getElementById('v6FilterFleet'); el.value = value; el.dispatch('change'); };
    pick('__active__');
    assert.match(m.root.innerHTML, /<option value="__active__" selected>Active Fleets \(1\+ running\)<\/option>/);
    assert.match(m.root.innerHTML, /<option value="">All Fleets<\/option>/, 'All Fleets no longer selected');
    assert.match(m.root.innerHTML, /TC-Lane Fleet|id="v6TreeLink-p0"/);
    assert.doesNotMatch(m.root.innerHTML, /Medusa Fleet/);
    assert.equal(storage.data.tc_v6_active_fleets_only, 'true');
    assert.equal(m.win.location.hash, '#/overview');
    pick('medusa');
    assert.equal(storage.data.tc_v6_active_fleets_only, 'false');
    assert.doesNotMatch(m.root.innerHTML, /<option value="__active__" selected>/);
  });

  /** A string-valued storage stand-in, like `localStorage`. */
  function makeStorageLocal() {
    const data = Object.create(null);
    return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, removeItem: (k) => { delete data[k]; } };
  }
});

describe('v6 Settings: the Medusa Hub readout (#3610 Part 2)', () => {
  const BEACON_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'update-beacon.js'), 'utf8');
  /** A v6 sandbox with Classic's own shared formatter loaded beside it, as the page loads both. */
  function withBeacon() {
    const G = loadV6Shell();
    vm.runInContext(BEACON_SRC, G);
    return G;
  }
  const ready = (data) => ({ status: 'ready', data });
  const DRIFT = (over) => Object.assign({
    local: { installed: true, gitSha: 'aaaa1111', packageVersion: '1.4.0', commitsBehind: 0 },
    hub: { version: '1.4.1', gitSha: 'bbbb2222', reachable: true },
    updateAvailable: false, hubRestartNeeded: false
  }, over || {});

  it('shows the running version, short SHA and each sync state through the shared formatter', () => {
    const G = withBeacon();
    const html = (hub) => G.tcV6MedusaHubSettingsMarkup(hub);
    assert.match(html(ready(DRIFT())), /class="v6-medusa-hub-status is-synced" role="status"><strong>Synced<\/strong> — [^<]*v1\.4\.1 \(bbbb2222\)/);
    assert.match(html(ready(DRIFT({ hubRestartNeeded: true }))), /is-hubRestartNeeded[^>]*><strong>Restart needed<\/strong> — Running v1\.4\.1 \(bbbb2222\)/);
    assert.match(html(ready(DRIFT({ updateAvailable: true, local: { installed: true, commitsBehind: 3 } }))),
      /is-updateAvailable[^>]*><strong>Update available<\/strong> — Running v1\.4\.1 \(bbbb2222\) — 3 commits behind origin\/main/);
    assert.match(html(ready(DRIFT({ hub: { reachable: false } }))), /is-unreachable[^>]*><strong>Unreachable<\/strong> — Last known v1\.4\.0 \(aaaa1111\) on disk/);
    assert.match(html(ready(DRIFT({ local: { installed: false } }))), /is-uninstalled[^>]*><strong>Not installed<\/strong>/);
    assert.match(html(ready(null)), /is-unavailable[^>]*><strong>Status unavailable<\/strong>/, 'a failed read');
  });

  it('escapes every dynamic piece — no raw HTML from the drift payload reaches the page', () => {
    const G = withBeacon();
    const out = G.tcV6MedusaHubSettingsMarkup(ready(DRIFT({ hub: { version: '<img src=x onerror=alert(1)>', gitSha: '"><b>', reachable: true } })));
    assert.doesNotMatch(out, /<img|<b>/);
    assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  it('while checking or refreshing it says so and the Refresh button is disabled; ready re-enables it', () => {
    const G = withBeacon();
    assert.match(G.tcV6MedusaHubSettingsMarkup({ status: 'loading' }), /Checking the Medusa Hub…/);
    assert.match(G.tcV6MedusaHubSettingsMarkup({ status: 'refreshing' }), /Refreshing…/);
    assert.match(G.tcV6MedusaHubSettingsMarkup({ status: 'loading' }), /id="v6SettingsMedusaHubRefresh"[^>]* disabled/);
    assert.doesNotMatch(G.tcV6MedusaHubSettingsMarkup(ready(DRIFT())), /id="v6SettingsMedusaHubRefresh"[^>]* disabled/);
  });

  it('without the shared formatter on the page it degrades to "Status unavailable", never a throw', () => {
    const G = loadV6Shell();
    assert.match(G.tcV6MedusaHubSettingsMarkup(ready(DRIFT())), /<strong>Status unavailable<\/strong>/);
  });

  it('the Settings view carries the section, under Operating profiles', () => {
    const G = withBeacon();
    const html = G.tcV6SettingsViewMarkup({ medusaHub: ready(DRIFT()) });
    assert.match(html, /Operating profiles<\/h2>[^]*id="v6SettingsMedusaHub"[^]*>Settings<\/h2>/);
  });

  it('the controller shows Settings first, then the Hub status; Refresh forces ?refresh=1; a late answer after leaving is dropped', async () => {
    const G = withBeacon();
    const details = [];
    let refresher = null;
    let releaseDrift = null;
    const urls = [];
    const api = async (url) => {
      urls.push(url);
      if (url === '/api/projects') return { projects: [] };
      if (url.startsWith('/api/system/medusa-drift')) {
        if (url.includes('refresh=1')) return DRIFT({ updateAvailable: true });
        return new Promise((resolve) => { releaseDrift = () => resolve(DRIFT()); });
      }
      return null;
    };
    const known = {
      setDetail: (d) => details.push(d),
      setMedusaHubRefresher: (fn) => { refresher = fn; }
    };
    const shell = new Proxy(known, { get: (t, k) => (k in t ? t[k] : () => {}) });
    const live = G.tcV6CreateLiveController({
      getShell: () => shell, api, apiMutate: async () => null, storage: null, window: {}, document: null,
      setTimeout: () => 0, setInterval: () => 0, clearInterval: () => {}
    });
    const routing = live.handleRoute({ view: 'settings', settingsPath: '' });
    await new Promise((r) => setImmediate(r));
    const settingsNow = () => details.filter((d) => d && d.kind === 'settings').map((d) => d.view.medusaHub.status);
    assert.deepEqual(settingsNow(), ['loading'], 'Settings paints before the Hub answers');
    releaseDrift();
    await routing;
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(settingsNow(), ['loading', 'ready']);
    assert.ok(typeof refresher === 'function', 'the shell was handed the refresher');
    refresher();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(settingsNow(), ['loading', 'ready', 'refreshing', 'ready']);
    assert.ok(urls.includes('/api/system/medusa-drift?refresh=1'));
    assert.equal(plain(details[details.length - 1].view.medusaHub.data).updateAvailable, true);

    // Leave Settings while a read is in flight: its answer must not repaint.
    let releaseLate = null;
    const lateApi = async (url) => {
      if (url.startsWith('/api/system/medusa-drift')) return new Promise((resolve) => { releaseLate = () => resolve(DRIFT()); });
      return url === '/api/projects' ? { projects: [] } : null;
    };
    const details2 = [];
    const shell2 = new Proxy({ setDetail: (d) => details2.push(d) }, { get: (t, k) => (k in t ? t[k] : () => {}) });
    const live2 = G.tcV6CreateLiveController({
      getShell: () => shell2, api: lateApi, apiMutate: async () => null, storage: null, window: {}, document: null,
      setTimeout: () => 0, setInterval: () => 0, clearInterval: () => {}
    });
    await live2.handleRoute({ view: 'settings', settingsPath: '' });
    await live2.handleRoute({ view: 'overview' });
    const before = details2.length;
    releaseLate();
    await new Promise((r) => setImmediate(r));
    assert.equal(details2.slice(before).filter((d) => d && d.kind === 'settings').length, 0, 'no stale repaint after leaving');
  });
});

describe('Convert to Fleet: custom roles, seat names and the live preview (#3683)', () => {
  const G = loadV6Shell();
  const plan = (form, existing, source) => plain(G.tcV6ConvertSeatPlan(form, existing || [], source || null));

  it('presets stay lettered; custom roles are numbered, or bare for a single seat, with their own engine and description', () => {
    const p = plan({ fleetName: 'WhitePapers', engine: 'claude', roles: { Builder: 2 },
      customRoles: [{ name: 'RA', count: 2, description: 'Finds sources.', engine: 'codex' }, { name: 'Editor', count: 1 }] });
    assert.deepEqual(p.seats.map((s) => [s.name, s.role, s.custom, s.engine]), [
      ['WhitePapers-Builder-a', 'Builder', false, 'claude'],
      ['WhitePapers-Builder-b', 'Builder', false, 'claude'],
      ['WhitePapers-RA-1', 'RA', true, 'codex'],
      ['WhitePapers-RA-2', 'RA', true, 'codex'],
      ['WhitePapers-Editor', 'Editor', true, 'claude']
    ]);
    assert.equal(p.seats[2].description, 'Finds sources.');
    assert.deepEqual(p.errors, []);
  });

  it('an inline override replaces a suggested name; outside the namespace, duplicated, or already taken, it is refused with a reason', () => {
    const base = { fleetName: 'WP', customRoles: [{ name: 'RA', count: 2 }] };
    assert.equal(plan(Object.assign({ seatNames: { 'WP-RA-1': 'WP-Research' } }, base)).seats[0].name, 'WP-Research');
    assert.match(plan(Object.assign({ seatNames: { 'WP-RA-1': 'Other-RA' } }, base)).seats[0].error, /Must start with "WP-"/);
    assert.match(plan(Object.assign({ seatNames: { 'WP-RA-2': 'WP-RA-1' } }, base)).seats[1].error, /Another seat in this plan/);
    assert.match(plan(base, ['wp-ra-1']).seats[0].error, /already exists/, 'case-insensitive against existing projects');
    assert.match(plan(Object.assign({ seatNames: { 'WP-RA-1': 'WP-<b>' } }, base)).seats[0].error, /Only letters/);
  });

  it('a source that keeps its name still holds it: no seat may take it (case-insensitive); renamed away, the name is free', () => {
    const form = (renameSource) => ({ fleetName: 'Monad', renameSource, roleForSource: 'PM', customRoles: [{ name: 'RA', count: 2 }],
      seatNames: { 'Monad-RA-1': 'Monad-old' } });
    const kept = plan(form(false), ['Monad-Old', 'Other'], 'Monad-Old');
    assert.match(kept.seats[0].error, /already exists/, 'the kept source name is taken');
    const renamed = plan(form(true), ['Monad-Old', 'Other'], 'Monad-Old');
    assert.equal(renamed.seats[0].error, null, 'renamed away, its old name is free');
  });

  it('refuses a plan the sidebar could not draw as a fleet: fewer than two <Fleet>- members', () => {
    const one = plan({ fleetName: 'Monad', roles: { Builder: 1 } });
    assert.match(one.fleetError, /A fleet needs 2 or more Monad- members/);
    assert.ok(one.errors.includes(one.fleetError));
    assert.equal(plan({ fleetName: 'Monad', roles: { Builder: 2 } }).fleetError, null, 'two seats are a fleet');
    assert.equal(plan({ fleetName: 'Monad', renameSource: true, roles: { Builder: 1 } }).fleetError, null, 'one seat plus the renamed source is a fleet');
    assert.equal(plan({ fleetName: 'Monad' }).fleetError, null, 'an empty plan is left to the "add a seat" message');
  });

  it('a custom role needs a plain name; an unnamed row with seats is called out rather than dropped silently', () => {
    const p = plan({ fleetName: 'WP', customRoles: [{ name: '', count: 1 }, { name: 'R A', count: 1 }] });
    assert.deepEqual(p.seats, []);
    assert.equal(p.roleErrors.length, 2);
  });

  it('renaming the source is opt-in; when on, its new name is checked like a seat (the source may keep a name it already holds)', () => {
    assert.equal(plan({ fleetName: 'WP', roles: { PRR: 1 } }).sourceNewName, null);
    const on = plan({ fleetName: 'WP', roleForSource: 'PM', renameSource: true, roles: { PRR: 1 } }, ['WhitePapers'], 'WhitePapers');
    assert.equal(on.sourceNewName, 'WP-PM');
    assert.equal(on.sourceError, null);
    assert.match(plan({ fleetName: 'WP', renameSource: true, sourceNewName: 'Nope', roles: { PRR: 1 } }).sourceError, /Must start with "WP-"/);
  });

  it('the seeded startup rule states the role, the fleet and the operator\'s description, as a starting point', () => {
    const rule = G.tcV6CustomRoleRuleContent('WhitePapers', 'RA', 'Finds and summarizes sources.');
    assert.match(rule, /^ROLE OVERLAY — RA \(fleet WhitePapers\)\n\nFinds and summarizes sources\.\n\n/);
    assert.match(rule, /Fleet Coordinator or the Operator may refine/);
  });

  it('the form draws custom role rows, an editable live preview with inline errors, the opt-in rename, coordinator and group choices — all escaped', () => {
    const html = G.tcV6WizardConvertMarkup({
      sourceId: '30', fleetName: 'WP', customRoles: [{ name: 'RA', count: 2, description: '<script>x</script>' }],
      seatNames: { 'WP-RA-2': 'Elsewhere' }
    }, [{ seatId: '30', role: 'WhitePapers' }], ['WhitePapers']);
    assert.match(html, /id="v6WizardCustomRoleName-0"[^>]*value="RA"/);
    assert.match(html, /<textarea id="v6WizardCustomRoleDesc-0"[^>]*>&lt;script&gt;x&lt;\/script&gt;<\/textarea>/);
    assert.match(html, /id="v6WizardCustomRoleAdd"[^>]*>\+ Add custom role</);
    assert.match(html, /id="v6WizardConvertSeat-0"[^>]*data-seat-key="WP-RA-1"[^>]*value="WP-RA-1"/);
    assert.match(html, /id="v6WizardConvertSeat-1"[^>]*value="Elsewhere"[^>]*aria-invalid="true"/);
    assert.match(html, /id="v6WizardConvertSeatError-1" class="v6-wizard-seat-error">Must start with &quot;WP-&quot;/);
    assert.match(html, /<input type="checkbox" id="v6WizardConvertRenameSource">/, 'rename is off by default');
    assert.match(html, /WhitePapers keeps its name and directory/);
    assert.match(html, /<input type="checkbox" id="v6WizardConvertCoordinator" checked>/);
    assert.match(html, /<option value="inherit" selected>Join WhitePapers(?:'|&#39;|&#x27;)s shared groups<\/option>/);
    assert.doesNotMatch(html, /<script>/);
  });
});
