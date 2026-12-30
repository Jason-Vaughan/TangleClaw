'use strict';

// #3486: public/help-ui.js, the in-app help. Run against a small DOM of its
// own (this repo has no dependencies, so no jsdom): a real tree that parses
// the markup the module writes, finds elements by the selectors it uses, and
// sends events down and back up, so what is tested is what the page does
// rather than what the source says.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const help = require('../public/help-ui.js');
require('../public/api-helper.js'); // the page's shared helpers, as globals
const { liftDeclaration } = require('./helpers/lift');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, makeFakeWindow, makeStorage } = require('./helpers/v6-shell');

const PUBLIC = path.join(__dirname, '..', 'public');
const INDEX = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const UI = fs.readFileSync(path.join(PUBLIC, 'ui.js'), 'utf8');
const CSS = fs.readFileSync(path.join(PUBLIC, 'style.css'), 'utf8');
const LANDING = fs.readFileSync(path.join(PUBLIC, 'landing.js'), 'utf8');
const HISTORY = fs.readFileSync(path.join(PUBLIC, 'history-drawer.js'), 'utf8');

// ── A small DOM ──

const VOID = /^(INPUT|BR|IMG|HR)$/;
/** @param {string} s @returns {string} */
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** One node of the tree: an element, or a text node when `data` is given. */
class Node {
  /** @param {object} doc @param {string|null} tag @param {string} [data] */
  constructor(doc, tag, data) {
    Object.assign(this, { ownerDocument: doc, tagName: tag && tag.toUpperCase(), nodeType: tag ? 1 : 3, data, parentElement: null, childNodes: [], attrs: {}, on: [], style: {}, box: { left: 10, top: 10, width: 100, height: 20 }, typed: undefined });
    const el = this;
    this.classList = {
      list: () => (el.attrs.class || '').split(/\s+/).filter(Boolean),
      contains: (c) => this.classList.list().includes(c),
      add: (c) => { if (!this.classList.contains(c)) el.attrs.class = [...this.classList.list(), c].join(' '); },
      remove: (c) => { el.attrs.class = this.classList.list().filter((x) => x !== c).join(' '); },
      toggle: (c, want) => ((want === undefined ? !this.classList.contains(c) : want) ? this.classList.add(c) : this.classList.remove(c))
    };
  }
  get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = v; }
  get className() { return this.attrs.class || ''; } set className(v) { this.attrs.class = v; }
  get type() { return this.attrs.type || ''; } set type(v) { this.attrs.type = v; }
  get disabled() { return 'disabled' in this.attrs; }
  get hidden() { return 'hidden' in this.attrs; } set hidden(v) { if (v) this.attrs.hidden = ''; else delete this.attrs.hidden; }
  get dataset() { const name = (k) => 'data-' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()); return new Proxy(this.attrs, { get: (t, k) => t[name(k)], set: (t, k, v) => { t[name(k)] = String(v); return true; }, deleteProperty: (t, k) => delete t[name(k)] }); }
  get value() { return this.typed !== undefined ? this.typed : this.tagName === 'SELECT' ? (this.querySelector('option') || { textContent: '' }).textContent : this.attrs.value || ''; } set value(v) { this.typed = v; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get nextElementSibling() { const k = this.parentElement.children; return k[k.indexOf(this) + 1] || null; }
  get previousElementSibling() { const k = this.parentElement.children; return k[k.indexOf(this) - 1] || null; }
  get isConnected() { for (let n = this; n; n = n.parentElement) if (n === this.ownerDocument.documentElement) return true; return false; }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(v) { this.childNodes = []; this.put(new Node(this.ownerDocument, null, String(v)), 0); }
  set innerHTML(html) { [...this.childNodes].forEach((n) => n.remove()); parse(this.ownerDocument, html).forEach((n) => this.put(n, this.childNodes.length)); }
  put(n, at) { n.remove(); n.parentElement = this; this.childNodes.splice(at, 0, n); this.ownerDocument.changed({ type: 'childList', target: this, addedNodes: [n], removedNodes: [] }); }
  appendChild(n) { this.put(n, this.childNodes.length); return n; }
  remove() { const p = this.parentElement; if (!p) return; p.childNodes.splice(p.childNodes.indexOf(this), 1); this.parentElement = null; p.ownerDocument.changed({ type: 'childList', target: p, addedNodes: [], removedNodes: [this] }); }
  insertAdjacentElement(_where, n) { this.parentElement.put(n, this.parentElement.childNodes.indexOf(this) + 1); }
  insertAdjacentHTML(_where, html) { parse(this.ownerDocument, html).reverse().forEach((n) => this.insertAdjacentElement('afterend', n)); }
  getAttribute(a) { return a in this.attrs ? this.attrs[a] : null; }
  hasAttribute(a) { return a in this.attrs; }
  setAttribute(a, v) { this.attrs[a] = String(v); }
  get all() { return this.children.flatMap((c) => [c, ...c.all]); }
  matches(sel) { return sel.split(',').some((s) => matchPath(this, s.trim().split(/\s+/))); }
  closest(sel) { for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n; return null; }
  contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
  querySelectorAll(sel) { return this.all.filter((n) => n.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn, capture) { this.on.push({ type, fn, capture: Boolean(capture) }); }
  removeEventListener(type, fn) { this.on = this.on.filter((l) => l.type !== type || l.fn !== fn); }
  getClientRects() { for (let n = this; n; n = n.parentElement) if ('hidden' in n.attrs || n.gone) return []; return [this.box]; }
  getBoundingClientRect() { const b = this.box; return { ...b, right: b.left + b.width, bottom: b.top + b.height }; }
  scrollIntoView(o) { this.scrolled = o; }
  focus() { this.ownerDocument.activeElement = this; }
  select() { this.selected = true; this.focus(); }
  click() { this.ownerDocument.send(this, 'click'); }
  dispatchEvent(e) { this.ownerDocument.send(this, e.type); }
}
/** @param {Node} n @param {string[]} chain A selector's parts, outermost first. @returns {boolean} */
function matchPath(n, chain) {
  const want = [...chain[chain.length - 1].matchAll(/^(\w+)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)];
  const own = want.length > 0 && want.every(([, tag, id, cls, attr, v]) => (tag ? n.tagName === tag.toUpperCase() : id ? n.id === id : cls ? n.classList.contains(cls) : n.hasAttribute(attr) && (v === undefined || n.getAttribute(attr) === v)));
  if (!own || chain.length === 1) return own;
  for (let p = n.parentElement; p; p = p.parentElement) if (matchPath(p, chain.slice(0, -1))) return true;
  return false;
}
/** @param {object} doc @param {string} html @returns {Node[]} */
function parse(doc, html) {
  const top = { childNodes: [] };
  const stack = [top];
  for (const [, close, tag, attrs, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g)) {
    const at = stack[stack.length - 1];
    if (close) { stack.pop(); continue; }
    const n = text !== undefined ? new Node(doc, null, unescape(text)) : new Node(doc, tag);
    for (const [, a, v] of (attrs || '').matchAll(/([\w-]+)(?:="([^"]*)")?/g)) n.attrs[a] = unescape(v || '');
    n.parentElement = at === top ? null : at;
    at.childNodes.push(n);
    if (n.nodeType === 1 && !VOID.test(n.tagName)) stack.push(n);
  }
  assert.equal(stack.length, 1, `balanced markup: ${html.slice(0, 200)}`);
  return top.childNodes;
}

/**
 * A page: the dashboard's header, both settings windows, and what drives them.
 * @param {object} [o]
 * @param {function(string): object} [o.answer] - `{status, body}` for an address
 * @param {boolean} [o.highlights] - Whether the browser has custom highlights
 * @param {object} [o.saved] - What this browser has stored
 * @returns {object}
 */
function page(o = {}) {
  const watchers = [];
  const doc = { activeElement: null, on: [], changed: (r) => watchers.forEach((w) => { if (w.root.contains(r.target)) w.records.push(r); }) };
  doc.documentElement = new Node(doc, 'html');
  doc.body = doc.documentElement.appendChild(new Node(doc, 'body'));
  Object.assign(doc, { createElement: (t) => new Node(doc, t), addEventListener: Node.prototype.addEventListener, removeEventListener: Node.prototype.removeEventListener,
    getElementById: (id) => doc.documentElement.all.find((n) => n.id === id) || null, querySelectorAll: (s) => doc.documentElement.querySelectorAll(s), querySelector: (s) => doc.documentElement.querySelector(s),
    createTreeWalker(root) { const list = []; (function walk(n) { n.childNodes.forEach((c) => (c.nodeType === 3 ? list.push(c) : walk(c))); }(root)); let i = -1; return { nextNode() { this.currentNode = list[++i]; return Boolean(this.currentNode); } }; } });
  /** Send an event down to its target and back up, honouring a stop. */
  doc.send = (target, type, init) => {
    let stopped = false;
    const e = { type, target, ...init, preventDefault() { e.prevented = true; }, stopImmediatePropagation() { stopped = true; } };
    const up = []; for (let n = target; n; n = n.parentElement) up.push(n); up.push(doc);
    for (const [nodes, capture] of [[[...up].reverse(), true], [up, false]]) for (const n of nodes) for (const l of [...n.on]) if (!stopped && l.type === type && l.capture === capture) l.fn(e);
    doc.flush(); return e;
  };
  doc.flush = () => { for (let i = 0; i < 9; i++) watchers.forEach((w) => { const r = w.records.splice(0); if (r.length) w.fn(r); }); };
  const highlights = new Map();
  const win = { Event, on: [], innerWidth: 375, innerHeight: 700, location: { hostname: o.host || 'localhost' }, addEventListener: Node.prototype.addEventListener,
    MutationObserver: class { constructor(fn) { this.w = { fn, records: [] }; } observe(root, how) { this.w.root = root; this.w.how = how; watchers.push(this.w); } disconnect() { watchers.splice(watchers.indexOf(this.w), 1); } },
    ...(o.highlights === false ? {} : { CSS: { highlights }, Highlight: Set, StaticRange: class { constructor(i) { Object.assign(this, i); } } }) };
  doc.body.innerHTML = `<button id="helpBtn" data-tc-panel="help">?</button><button id="portsToggle" data-tc-panel="ports" aria-controls="portsGrid" aria-expanded="false">Ports</button><button id="masterToggle" data-tc-panel="master" aria-expanded="false">Master</button><span id="authUser">${o.user ? `👤 <span data-tc-private="name">${o.user}</span>` : ''}</span><div id="portsGrid" hidden>grid</div>
    <div class="modal-backdrop" id="settingsModal"><div role="dialog"><button data-ps-category="advanced" data-tc-tab="project.advanced">Advanced</button><div id="settingsBody"></div></div></div>
    <div class="modal-backdrop" id="globalSettingsModal"><div role="dialog"><button data-gs-category="security" data-tc-tab="global.security">Security</button><div id="globalSettingsBody"></div></div></div>`;
  const $ = (s) => doc.querySelector(s);
  const log = [];
  // As in a browser, what watches the page has seen a window (and put the ? into it) before anything else goes on.
  const open = (id, body, html) => { $(id).classList.add('open'); $(body).innerHTML = html; doc.flush(); };
  const dash = {
    current: null, projects: () => o.projects || [{ id: 7, name: 'Alpha' }, { id: 8, name: 'Beta' }], settingsProject: () => dash.current,
    openGlobalSettings: () => { log.push('open global'); open('#globalSettingsModal', '#globalSettingsBody', '<section data-gs-category="general"><div class="form-group" data-tc-setting="theme"><label class="form-label" for="t">Theme</label><select id="t"><option>dark</option></select></div><div class="form-group" data-tc-setting="chimeMuted"><label class="gs-toggle-label"><span>Mute</span><input id="c"></label></div></section><section data-gs-category="engines"><div id="card" class="form-group" data-tc-setting="defaultEngine"><label class="form-label">Engine</label><select></select><div id="late"></div></div></section>'); },
    openSettings: (name) => { log.push(`open ${name}`); dash.current = name; open('#settingsModal', '#settingsBody', '<section data-ps-category="advanced"><div class="form-group" data-tc-setting="tags"><label class="form-label">Tags</label><input id="tags"></div></section>'); },
    showGlobalTab: (c) => log.push(`tab ${c}`), showProjectTab: (c) => log.push(`tab ${c}`)
  };
  const asked = [];
  const waiting = [];
  const fetch = async (url) => { asked.push(url); if (o.hold) await new Promise((go) => waiting.push(go)); const { status = 200, body = {} } = (o.answer && o.answer(url)) || { status: 404, body: { error: 'Not found' } }; return { ok: status < 300, status, json: async () => { if (body === 'broken') throw new Error('not JSON'); return body; } }; };
  const saved = o.saved || {};
  const storage = o.storage || { getItem: (k) => (k in saved ? saved[k] : null), setItem: (k, v) => { saved[k] = v; } };
  $('#portsToggle').addEventListener('click', () => { $('#portsToggle').setAttribute('aria-expanded', 'true'); delete $('#portsGrid').attrs.hidden; });
  $('#masterToggle').addEventListener('click', () => log.push('master started'));
  const ui = help.mountHelp({ document: doc, window: win, fetch, page: dash, storage, wait: async () => { doc.flush(); } });
  return { doc, win, $, ui, dash, log, asked, waiting, highlights, saved, settle: async () => { for (let i = 0; i < 12; i++) await null; doc.flush(); }, esc: () => doc.send(doc.activeElement || doc.body, 'keydown', { key: 'Escape' }),
    covered: () => [...(highlights.get('tc-private') || [])].map((r) => r.startContainer.data.slice(r.startOffset, r.endOffset)) };
}

const THEME = { key: 'theme', scope: 'global', title: 'Theme', summary: 'How it `looks`.', help: 'help-settings#global-settings', default: 'dark', value: 'light', provenance: 'configured' };

describe('#3486 help text', () => {
  it('lets no HTML through, and links only web addresses', () => {
    const html = help.renderMarkdown('<img src=x onerror=alert(1)> **b `c`** [ok](https://x.test/a?b=1&c="2") [no](javascript:alert(1)) [doc](../a.md) ![pic](https://x.test/p.png)');
    assert.doesNotMatch(html, /<img|javascript:|<a href="(?!https:)|p\.png/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; <strong>b <code>c<\/code><\/strong>/);
    assert.match(html, /<a href="https:\/\/x\.test\/a\?b=1&amp;c=&quot;2&quot;" target="_blank" rel="noopener noreferrer">ok<\/a> no.* doc pic/);
  });

  it('draws the shapes the manual uses', () => {
    assert.equal(help.renderMarkdown('one\ntwo\n\n- a\n  more\n- b\n1. c\n\n## H\n```\n**raw** <b>\n```\n| A | B |\n|---|---|\n| 1 | 2 |'),
      '<p>one two</p><ul><li>a more</li><li>b</li></ul><ol><li>c</li></ol><h5>H</h5><pre><code>**raw** &lt;b&gt;</code></pre><div class="tc-help-table"><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>');
    assert.equal(help.renderMarkdown('- a\nafter'), '<ul><li>a</li></ul><p>after</p>');
    assert.equal(help.renderMarkdown(null), '');
  });

  it('shortens a section around the word searched for', () => {
    const text = `${'filler '.repeat(60)}the **needle** is here ${'after '.repeat(60)}`;
    const out = help.excerpt(text, 'needle');
    assert.match(out, /^… .*the needle is here.* …$/);
    assert.ok(out.length < 220);
    assert.equal(help.excerpt('short `code`\n- item\n|---|---|', 'x'), 'short code item');
  });
});

describe('#3486 reading the help', () => {
  const read = (status, body) => help.readHelp(async () => ({ ok: status < 300, status, json: async () => { if (body === undefined) throw new Error('bad'); return body; } }), '/x');

  it('tells a missing route from a missing topic, and an error from both', async () => {
    assert.deepEqual(await read(404, { error: 'Not found' }), { state: 'absent' });
    assert.deepEqual(await read(404), { state: 'absent' });
    assert.deepEqual(await read(404, { error: 'no help topic "x"', code: 'TOPIC_NOT_FOUND' }), { state: 'error', message: 'no help topic "x"' });
    assert.equal((await read(401, {})).message, 'Sign in to read the help.');
    assert.equal((await read(503, {})).message, 'The help could not be read (status 503).');
    assert.match((await read(200)).message, /could not be read \(bad\)/);
    assert.match((await help.readHelp(async () => { throw new Error('offline'); }, '/x')).message, /Could not reach TangleClaw \(offline\)/);
  });

  it('falls back to the older manual search only when the new one is missing', async () => {
    const asked = [];
    const server = (first) => async (url) => { asked.push(url); return url.includes('/help/') ? first : { ok: true, status: 200, json: async () => ({ results: [] }) }; };
    const old = await help.searchHelp(server({ ok: false, status: 404, json: async () => ({}) }), 'a&b');
    assert.equal(old.manualOnly, true);
    assert.deepEqual(asked, ['/api/v6/help/search?q=a%26b&budget=2048', '/api/v6/kb/search?q=a%26b&budgetTokens=2048']);
    const broken = await help.searchHelp(server({ ok: false, status: 503, json: async () => ({ error: 'down' }) }), 'x');
    assert.deepEqual(broken, { state: 'error', message: 'down' });
  });

  it('shows a value only as the server sent it', () => {
    assert.deepEqual(help.settingFacts(THEME), [['Now', 'light'], ['Default', 'dark'], ['Comes from', 'Set for this whole install']]);
    assert.deepEqual(help.settingFacts({ redacted: true, configured: true, restart: true, riskLevel: 'sensitive' }), [['Now', 'Set (the value is never shown)'], ['Risk', 'sensitive'], ['Takes effect', 'After TangleClaw restarts']]);
    assert.deepEqual(help.settingFacts({ redacted: true }), [['Now', 'Hidden']]);
    assert.deepEqual(help.settingFacts({ disclosure: 'metadata-only' }), []);
    assert.deepEqual([true, false, null, '', 0, ['a']].map(help.showValue), ['On', 'Off', 'Not set', 'Not set', '0', '["a"]']);
  });

  it('offers "Show me" only for settings it can reach', () => {
    assert.equal(help.targetOfSection('settings-registry-global', 'Theme (`theme`)'), 'global.theme');
    assert.equal(help.targetOfSection('settings-registry-project', 'Theme (`theme`)'), null);
    assert.equal(help.targetOfSection('settings-registry-global', 'Port (`serverPort`)'), null);
    assert.equal(help.targetOfSection('help-settings', 'Theme (`theme`)'), null);
    assert.equal(help.targetOfSection('settings-registry-constructor', 'x (`name`)'), null);
  });

  it('escapes everything a server sends into the drawer', () => {
    const evil = '"><script>x</script>';
    const drawn = [help.topicsMarkup({ state: 'ok', data: { topics: [{ slug: evil, title: evil, summary: evil }] } }),
      help.resultsMarkup({ state: 'ok', data: { results: [{ pageId: evil, pageTitle: evil, heading: evil, anchor: evil, text: evil }] } }, evil),
      help.resultsMarkup({ state: 'ok', data: { results: [] } }, evil), help.topicMarkup({ state: 'ok', data: { title: evil, slug: 'a', sections: [{ heading: evil, anchor: evil, text: evil }] } }),
      help.settingMarkup({ state: 'ok', data: { entries: [{ scope: 'global', summary: evil, value: evil, default: evil, help: evil }] } }, 'global'), help.topicMarkup({ state: 'error', message: evil })];
    drawn.forEach((html) => { assert.doesNotMatch(html, /<script/); assert.match(html, /&lt;script&gt;/); });
  });
});

describe('#3486 the page', () => {
  it('has a control for every setting "Show me" lists, and lists every control', () => {
    const inPage = UI.split('data-tc-setting="').slice(1).map((rest) => rest.slice(0, rest.indexOf('"')));
    const listed = [...help.SETTINGS.global, ...help.SETTINGS.project];
    assert.deepEqual([...inPage, ...Object.values(help.ANCHOR_BY_ID)].sort(), [...listed].sort());
    assert.equal(new Set(listed).size, listed.length, 'a bare key names one setting');
  });

  it('names every tab and header panel', () => {
    const tabs = [...INDEX.matchAll(/data-(gs|ps)-category="(\w+)" data-tc-tab="(\w+)\.(\w+)"/g)].map(([, kind, cat, scope, tab]) => { assert.equal(cat, tab); return `${kind === 'gs' ? 'global' : 'project'}` === scope && tab; });
    assert.deepEqual(tabs, ['engine', 'fleet', 'rules', 'advanced', 'general', 'storage', 'engines', 'security', 'backups', 'bridge']);
    const panels = [...INDEX.matchAll(/data-tc-panel="(\w+)"/g)].map((m) => m[1]);
    help.OPENABLE_PANELS.forEach((p) => assert.ok(panels.includes(p), p));
    assert.ok(!help.OPENABLE_PANELS.includes('master') && !help.OPENABLE_PANELS.includes('advisor'), 'opening these starts a session');
  });

  it('loads before ui.js, is cached with it, and asks the server through the page\'s own client', async () => {
    const at = (file) => INDEX.indexOf(`src="/${file}"`);
    assert.ok(at('api-helper.js') > 0 && at('api-helper.js') < at('help-ui.js') && at('help-ui.js') < at('ui.js'));
    const swSrc = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');
    const worker = vm.createContext({ self: { addEventListener() {} } });
    vm.runInContext(`${swSrc}\n;self.lists = [STATIC_ASSETS, NETWORK_FIRST_PATHS].map((l) => [...l]);`, worker);
    worker.self.lists.forEach((list) => assert.ok(list.includes('/help-ui.js')));

    // Both scripts as the page runs them, so what is asked here is asked by the reader the page gets.
    const p = page();
    const sent = [];
    const left = [];
    let answer = [200, { topics: [] }];
    const win = Object.assign(p.win, { document: p.doc, console, setTimeout, clearTimeout, setInterval: () => ({}), location: { hostname: 'localhost', pathname: '/', replace: (to) => left.push(to) },
      fetch: async (url, init) => { sent.push([url, init.headers]); const [status, body] = answer; const res = { ok: status < 300, status, headers: { get: () => 'application/json' }, json: async () => body, clone: () => res }; return res; } });
    win.window = win;
    vm.createContext(win);
    ['api-helper.js', 'help-ui.js'].forEach((file) => vm.runInContext(fs.readFileSync(path.join(PUBLIC, file), 'utf8'), win, { filename: file }));
    const settled = () => new Promise((done) => { setImmediate(done); }); // every answer is a promise, so all of them are in by then
    win.tcOpenHelp();
    await settled();
    win.tcOpenHelp('help-settings#global-settings');
    await settled();
    assert.deepEqual(sent.map(([url]) => url), ['/api/v6/help/topics', '/api/v6/help/topic/help-settings']);
    // The label by which the server knows the dashboard over plain http (lib/shared-docs-access.js).
    sent.forEach(([url, headers]) => assert.deepEqual({ ...headers }, { Accept: 'application/json', 'X-TangleClaw-Client': 'dashboard' }, url));
    assert.deepEqual(left, []);
    answer = [401, { error: 'Sign in first', code: 'UNAUTHENTICATED' }];
    win.tcOpenHelp();
    await settled();
    assert.deepEqual(left, ['/login'], 'an ended session leads to the sign-in page');
  });

  it('keeps rows the settings search hides hidden, covers rather than blurs, and has 44px targets', () => {
    assert.match(CSS, /\.tc-help-group\[hidden\] \{ display: none; \}/);
    assert.match(CSS, /::highlight\(tc-private\) \{ color: transparent; background-color: #7a7a7a; \}/);
    assert.match(CSS, /\.tc-help-btn \{[^}]*width: 44px;\s*height: 44px;/);
    assert.doesNotMatch(CSS.slice(CSS.indexOf('In-app help (#3486)'), CSS.indexOf('#3580: the pre-existing Charter')), /blur\(/);
  });

  it('brings back the rows a settings search hid, and leaves a closed Live-Switch panel to its button', async () => {
    const p = page();
    p.doc.body.innerHTML = '<button class="gs-category-rail-item" data-gs-category="general">General</button><button class="gs-category-rail-item" data-gs-category="engines">Engines</button>'
      + '<section class="gs-category-section" data-gs-category="general"><div class="form-group" id="theme">Theme</div></section>'
      + '<section class="gs-category-section" data-gs-category="engines"><div class="form-group" id="gsSunsetAlertsBanner"></div><div class="form-group" id="def">Default</div></section>';
    const api = async (url) => (/sunset-alerts$/.test(url) ? { alerts: [{ projectName: 'Alpha', engineId: 'e' }] } : { models: [{ id: 'm', label: 'Model M', available: true }] });
    const { tcBuildModelOptions, tcShowModelSource } = globalThis;
    const ctx = vm.createContext({ document: p.doc, window: { location: { hash: '' } }, api, console, encodeURIComponent, tcBuildModelOptions, tcShowModelSource });
    vm.runInContext(`const GS_CATEGORIES=['general','engines']; const GS_HASH_PREFIX='#settings/'; let gsActiveCategory='general'; let _gsReturnHash='#x'; const _gsSetSearchEmptyState=()=>{};
      ${liftDeclaration(LANDING, 'function esc(')}\n${liftDeclaration(UI, 'function _gsSearchHides(')}\n${liftDeclaration(UI, 'function _gsShowCategory(')}\n${liftDeclaration(UI, 'function _gsApplySearchFilter(')}\n${liftDeclaration(UI, 'async function _loadSunsetAlertsBanner(')}`, ctx);
    const press = async () => { p.$('.gs-sunset-live-switch-toggle').click(); await p.settle(); return !p.$('#gsSunsetLiveSwitch0').hidden; };
    const ways = {
      'choosing its category': () => ctx._gsShowCategory('engines'),
      'searching for its category': () => ctx._gsApplySearchFilter('engines'),
      'searching for a setting, then leaving': () => { ctx._gsApplySearchFilter('theme'); assert.ok(p.$('#def').hidden && !p.$('#theme').hidden); ctx._gsApplySearchFilter(''); ctx._gsShowCategory('engines'); assert.ok(!p.$('#def').hidden); }
    };
    for (const [how, go] of Object.entries(ways)) {
      await ctx._loadSunsetAlertsBanner(); go();
      assert.ok(p.$('#gsSunsetLiveSwitch0').hidden, how);
      assert.ok(await press(), `${how}: the first press opens it`);
      assert.match(p.$('#gsSunsetLiveSwitch0').textContent, /Model M/);
    }
    ctx._gsApplySearchFilter('theme'); assert.ok(p.$('#gsSunsetLiveSwitch0').hidden); ctx._gsApplySearchFilter('');
    assert.ok(!p.$('#gsSunsetLiveSwitch0').hidden, 'an open one is open again after the search');
    assert.ok(!(await press()));
    ctx._gsApplySearchFilter('model m'); assert.ok(p.$('#gsSunsetLiveSwitch0').hidden, 'and a search that matches inside a closed one leaves it closed');
    ctx._gsApplySearchFilter('zzz'); assert.ok(p.doc.querySelectorAll('.gs-category-section').every((el) => el.hidden));
  });
});

describe('#3486 the Help drawer', () => {
  const answer = (url) => (url === '/api/v6/help/topics' ? { body: { topics: [{ slug: 'help-settings', title: 'Settings', summary: 'All of them.' }] } }
    : url.startsWith('/api/v6/help/topic/') ? { body: { slug: 'help-settings', title: 'Settings', sections: [{ anchor: 'top', heading: 'Settings', text: 'x' }, { anchor: 'global-settings', heading: 'Global', text: 'y' }] } }
      : url.startsWith('/api/v6/help/setting/') ? { body: { entries: [THEME, { ...THEME, scope: 'project', key: 'tags', provenance: 'override' }] } } : { body: { results: [{ pageId: 'settings-registry-project', pageTitle: 'Reg', anchor: 'tags', heading: 'Tags (`tags`)', text: 'words' }], omittedForBudget: 1 } });

  it('opens from the ? with the search ready, lists topics, opens one at a section, and gives focus back', async () => {
    const p = page({ answer });
    p.$('#helpBtn').focus(); p.$('#helpBtn').click(); await p.settle();
    assert.ok(p.$('#helpDrawer').classList.contains('open') && p.doc.activeElement.id === 'helpSearch' && p.doc.activeElement.selected);
    p.$('[data-help-topic]').click(); await p.settle();
    assert.equal(p.doc.activeElement.tagName, 'H3');
    p.ui.open('help-settings#global-settings'); await p.settle();
    assert.equal(p.doc.activeElement.getAttribute('data-help-section'), 'global-settings');
    assert.equal(p.$('#helpBody').querySelectorAll('h4').length, 1, 'the page title is not repeated as a section heading');
    p.$('[data-help-back]').click(); await p.settle();
    assert.ok(p.$('[data-help-topic]'));
    const e = p.esc();
    assert.ok(e.prevented && !p.$('#helpDrawer').classList.contains('open'));
    assert.equal(p.doc.activeElement.id, 'helpBtn');
  });

  it('says what a server without the help routes cannot do', async () => {
    const p = page();
    p.ui.open(); await p.settle();
    assert.match(p.$('#helpBody').textContent, /cannot list the help by topic yet/);
    p.dash.openGlobalSettings(); p.doc.flush();
    p.$('[data-tc-setting="theme"] .tc-help-btn').click(); await p.settle();
    assert.match(p.$('.tc-help-pop').textContent, /cannot explain single settings yet/);
  });

  it('drops an answer that comes back after something newer was asked for', async () => {
    const p = page({ answer, hold: true });
    p.ui.open(); await p.settle();
    p.ui.open('help-settings'); await p.settle();
    p.waiting[1](); await p.settle();
    p.waiting[0](); await p.settle();
    assert.ok(p.$('[data-help-section]') && !p.$('[data-help-topic]'), 'the late topic list did not replace the topic');
  });

  it('asks which project a project setting is wanted in, then goes there', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const p = page({ answer });
    p.ui.open(); p.$('#helpSearch').value = 'tags';
    p.doc.send(p.$('#helpSearch'), 'input'); t.mock.timers.tick(200); await p.settle();
    assert.match(p.$('#helpBody').textContent, /1 more match is not shown/);
    p.$('[data-help-show="project.tags"]').click();
    const pick = p.$('.tc-help-pick select');
    assert.deepEqual(pick.querySelectorAll('option').map((o) => o.textContent), ['Alpha', 'Beta']);
    pick.value = 'Beta'; p.$('[data-help-picked]').click(); await p.settle();
    assert.ok(!p.$('#helpDrawer').classList.contains('open'));
    assert.deepEqual(p.log, ['open Beta', 'tab advanced']);
    assert.ok(p.$('[data-tc-setting="tags"]').classList.contains('tc-spotlight'));
  });

  it('puts one ? beside each setting, outside its label, and opens the setting it is for', async () => {
    const p = page({ answer });
    p.dash.openGlobalSettings(); p.doc.flush(); p.doc.flush();
    assert.equal(p.doc.querySelectorAll('.tc-help-btn').length, 3);
    const late = p.$('#late'); late.innerHTML = '<label class="form-label">Model</label><select id="gsDefaultModel"></select>'; p.doc.flush();
    assert.equal(p.$('#gsDefaultModel').previousElementSibling.getAttribute('aria-label'), 'Help for Model');
    assert.equal(p.$('#gsDefaultModel').getAttribute('data-tc-setting'), 'defaultModel');
    p.doc.querySelectorAll('.tc-help-btn').forEach((b) => assert.equal(b.closest('label'), null, 'a button in a label would flip its switch'));
    const b = p.$('[data-tc-setting="chimeMuted"] .tc-help-btn'); b.click(); await p.settle();
    assert.equal(p.asked.pop(), '/api/v6/help/setting/chimeMuted');
    assert.ok(p.$('#globalSettingsModal [role="dialog"]').contains(p.$('.tc-help-pop')), 'inside the window, so Tab can reach it');
    assert.match(p.$('.tc-help-pop').textContent, /Set for this whole install/);
    assert.equal(b.getAttribute('aria-expanded'), 'true');
    p.esc();
    assert.ok(!p.$('.tc-help-pop') && p.$('#globalSettingsModal').classList.contains('open') && p.doc.activeElement === b && b.getAttribute('aria-expanded') === 'false');
    b.click(); p.$('#card').click();
    assert.equal(p.$('.tc-help-pop'), null, 'a click elsewhere closes it');
  });

  it('asks about the project whose settings are open, and opens the guide over them', async () => {
    const p = page({ answer });
    p.dash.openSettings('Beta'); p.doc.flush();
    p.$('[data-tc-setting="tags"] .tc-help-btn').click(); await p.settle();
    assert.equal(p.asked.pop(), '/api/v6/help/setting/tags?projectId=8');
    assert.match(p.$('.tc-help-pop').textContent, /Set for this project/);
    p.$('[data-help-cite]').click(); await p.settle();
    assert.equal(p.asked.pop(), '/api/v6/help/topic/help-settings');
    let reached = 0; p.doc.addEventListener('keydown', () => { reached++; }, true);
    p.esc();
    assert.ok(p.$('#settingsModal').classList.contains('open') && !p.$('#helpDrawer').classList.contains('open'));
    assert.equal(reached, 0, 'the settings window never hears that Escape');
    p.esc(); assert.equal(reached, 1, 'and does hear the next one');
  });
});

describe('#3486 the workspace Help tab', () => {
  it('is the same Help, keeps what was typed when the shell draws its panel again, and follows the switch', async () => {
    const p = page({ answer: (url) => (url === '/api/v6/help/topics' ? { body: { topics: [{ slug: 'a', title: 'A', summary: '' }] } } : null) });
    const holder = () => { const d = new Node(p.doc, 'div'); d.textContent = 'Help did not load.'; return p.doc.body.appendChild(d); };
    const one = holder(); p.ui.mountTab(one); await p.settle();
    assert.ok(one.querySelector('[data-help-topic]'));
    assert.doesNotMatch(one.textContent, /did not load/);
    p.$('#helpTabSearch').value = 'half a wo';
    p.ui.mountTab(one);
    const two = holder(); one.remove(); p.ui.mountTab(two); await p.settle();
    assert.equal(two.querySelector('input').value, 'half a wo');
    assert.equal(p.asked.length, 1, 'and is not read again');
    p.ui.open();
    p.$('#helpPrivacy').click();
    assert.deepEqual(p.doc.querySelectorAll('[data-help-privacy]').map((b) => b.getAttribute('aria-checked')), ['true', 'true']);
    const ids = p.doc.documentElement.all.map((n) => n.id).filter(Boolean);
    assert.equal(new Set(ids).size, ids.length, 'no id is used twice');
  });
});

describe('#3486 the workspace Help tab in the v6 shell', () => {
  const G = loadV6Shell();

  it('is handed its holder each time it is drawn, and says so if the help script is missing', () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/projects/tc-lane');
    const shell = G.tcCreateV6Shell(doc, { root, window: win, storage: makeStorage() });
    const panel = doc.getElementById('v6WorkspacePanel');
    withIdParsingInnerHTML(panel, doc);
    shell.setWorkspaceMode('help');
    assert.match(panel.innerHTML, /<h2 class="v6-workspace-panel-title">Help<\/h2><div id="v6HelpTab"><p[^>]*>Help did not load\. Reload the page to try again\.<\/p><\/div>/);
    const got = [];
    win.tcMountHelpTab = (place) => got.push(place.id);
    shell.setWorkspaceMode('sprint');
    assert.deepEqual(got, []);
    shell.setWorkspaceMode('help');
    assert.deepEqual(got, ['v6HelpTab']);
  });

  it('makes the shell read nothing for it', async () => {
    const urls = [];
    const panels = [];
    let load = null;
    const shell = { setWorkspaceLoader: (fn) => { load = fn; }, setWorkspacePanel: (mode) => panels.push(mode) };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api: async (url) => { urls.push(url); return { ok: true, waves: [] }; },
      apiMutate: async () => null, storage: null, window: {}, setTimeout: () => 0, setInterval: () => 0, clearInterval: () => {},
      document: { head: { appendChild() {} }, createElement: () => ({ setAttribute() {}, addEventListener() {} }), getElementById: () => null, querySelector: () => null } });
    await live.handleRoute(null);
    urls.length = 0;
    load('help');
    await new Promise((r) => { setImmediate(r); });
    assert.deepEqual([urls, panels], [[], []]);
    load('sprint');
    await new Promise((r) => { setImmediate(r); });
    assert.notEqual(urls.length, 0, 'while a data tab does read');
  });
});

describe('#3486 Show me', () => {
  it('knows its targets and refuses anything else', () => {
    const { plan } = page().ui.spotlight;
    for (const bad of ['', null, 'nope', 'global.tags', 'global.__proto__', 'constructor.name', 'panel.nope', 'panel."],*', 'tab.global.nope', 'a.b.c.d']) assert.equal(plan(bad).reason, 'unknown-target', String(bad));
    assert.equal(plan('theme').scope, 'global');
    assert.equal(plan('project.tags', { project: 'Beta' }).project, 'Beta');
    assert.equal(plan('project.tags', { project: 'Nope' }).reason, 'unknown-project');
    assert.deepEqual(plan('project.tags').projects, ['Alpha', 'Beta']);
    assert.equal(page({ projects: [{ id: 1, name: 'Only' }] }).ui.spotlight.plan('tags').project, 'Only');
    assert.match(page({ projects: [] }).ui.spotlight.plan('tags').message, /there is no project yet/);
  });

  it('opens, turns to the tab, scrolls, rings, captions as text, and cleans up', async () => {
    const p = page(); p.win.matchMedia = () => ({ matches: true });
    assert.deepEqual(await p.ui.spotlight.show('theme', { caption: '<b>here</b>' }), { ok: true });
    const el = p.$('[data-tc-setting="theme"]');
    assert.deepEqual(p.log, ['open global', 'tab general']);
    assert.deepEqual(el.scrolled, { block: 'center', behavior: 'auto' }, 'no glide for someone who asked for less motion');
    assert.equal(p.$('.tc-spotlight-caption span').textContent, '<b>here</b>');
    assert.ok(p.$('.tc-spotlight-caption').closest('[role="dialog"]'));
    assert.equal(p.$('#t').previousElementSibling.getAttribute('aria-label'), 'Help for Theme', 'the ? stands before the field');
    assert.equal(p.doc.activeElement.id, 't', 'and the field has the keyboard all the same');
    await p.ui.spotlight.show('chimeMuted');
    assert.deepEqual([p.doc.querySelectorAll('.tc-spotlight').length, p.doc.querySelectorAll('.tc-spotlight-caption').length, p.log.filter((l) => l === 'open global').length], [1, 1, 1], 'one ring at a time, and an open window is not drawn again over your edits');
    assert.equal(p.$('.tc-spotlight-caption span').textContent, 'Here it is: Mute');
    p.esc();
    assert.ok(!p.$('.tc-spotlight') && !p.$('.tc-spotlight-caption') && p.$('#globalSettingsModal').classList.contains('open'));
    assert.deepEqual(await p.ui.spotlight.show('tab.global.security'), { ok: true });
    assert.equal(p.log.pop(), 'tab security');
  });

  it('turns to a tab of Project Settings only once the project has been read, and gives way to a newer request', async () => {
    const p = page(); const draw = p.dash.openSettings; let read; const tab = p.$('[data-tc-tab="project.advanced"]');
    p.dash.openSettings = (name) => { p.$('#settingsModal').classList.add('open'); tab.hidden = true; return new Promise((done) => { read = () => { tab.hidden = false; draw(name); done(); }; }); };
    const shown = p.ui.spotlight.show('tab.project.advanced', { project: 'Beta' });
    await p.settle();
    assert.deepEqual(p.log, [], 'the tabs are not there yet');
    read();
    assert.deepEqual([await shown, p.log, tab.classList.contains('tc-spotlight')], [{ ok: true }, ['open Beta', 'tab advanced'], true]);
    p.$('#settingsModal').classList.remove('open');
    const older = p.ui.spotlight.show('tab.project.advanced', { project: 'Beta' }); p.$('#settingsModal').classList.remove('open');
    await p.ui.spotlight.show('theme'); read();
    assert.equal((await older).reason, 'replaced');
    assert.equal(p.log.filter((l) => l === 'tab advanced').length, 1);
  });

  it('names one thing where a fleet decides the engine and the row has terms instead of a label', async () => {
    const p = page();
    p.dash.openSettings = (name) => {
      p.dash.current = name; p.$('#settingsModal').classList.add('open');
      p.$('#settingsBody').innerHTML = '<section data-ps-category="engine"><div class="form-group" data-tc-setting="engine"><dl><div><dt>Engine</dt><dd>Claude Code</dd></div><div><dt>Model</dt><dd>Engine default</dd></div></dl></div></section>';
    };
    assert.deepEqual(await p.ui.spotlight.show('project.engine', { project: 'Beta' }), { ok: true });
    assert.equal(p.$('.tc-spotlight-caption span').textContent, 'Here it is: Engine');
  });

  it('gives the keyboard to the ? only where the setting itself cannot be used', async () => {
    const p = page(); p.dash.openGlobalSettings(); p.$('#t').setAttribute('disabled', '');
    assert.deepEqual(await p.ui.spotlight.show('theme'), { ok: true });
    assert.equal(p.doc.activeElement.getAttribute('aria-label'), 'Help for Theme');
  });

  it('will not replace a window that may hold unsaved typing', async () => {
    const p = page(); p.dash.openSettings('Alpha');
    assert.equal(p.ui.spotlight.plan('tags').alreadyOpen, true);
    for (const [t, o] of [['theme'], ['panel.ports'], ['tags', { project: 'Beta' }]]) assert.equal((await p.ui.spotlight.show(t, o)).reason, 'window-open', t);
    assert.deepEqual(p.log, ['open Alpha']);
  });

  it('opens a panel, but only points at the ones that would start a session', async () => {
    const p = page();
    assert.ok((await p.ui.spotlight.show('panel.ports')).ok && p.$('#portsGrid').classList.contains('tc-spotlight'));
    assert.equal(p.$('.tc-spotlight-caption span').textContent, 'Here it is: Ports', 'its name, not everything in it');
    assert.ok((await p.ui.spotlight.show('panel.master')).ok && p.$('#masterToggle').classList.contains('tc-spotlight'));
    assert.deepEqual(p.log, []);
  });

  it('says so when the control never appears', async () => {
    const r = await page().ui.spotlight.show('defaultModel');
    assert.equal(r.reason, 'not-on-page');
  });
});

describe('#3486 the privacy mask', () => {
  /** @param {string} t @param {string[]} [names] @returns {string[]} */
  const hits = (t, names) => help.findPrivate(t, names).map(([a, b]) => t.slice(a, b));

  it('finds paths, tailnet and email addresses and known names, and leaves ordinary text', () => {
    assert.deepEqual(hits('Saved to /Users/pat/a.md, see ~/x/y.'), ['/Users/pat/a.md', '~/x/y']);
    assert.deepEqual(hits('at C:\\Users\\pat\\x and /home/pat.'), ['C:\\Users\\pat\\x', '/home/pat']);
    assert.deepEqual(hits('/Users/pat/My Work/x'), ['/Users/pat/My Work/x'], 'a path on its own, spaces and all');
    assert.deepEqual(hits('open https://box.tail1.ts.net:8443/plans/1?a=b now, or box.tail1.ts.net'), ['https://box.tail1.ts.net:8443/plans/1?a=b', 'box.tail1.ts.net']);
    assert.deepEqual(hits('100.101.2.3:80 100.20.2.3 100.130.2.3 1.100.101.2 http://100.64.0.1'), ['100.101.2.3:80', 'http://100.64.0.1']);
    assert.deepEqual(hits('mail pat.lee+x@mail.test.org.'), ['pat.lee+x@mail.test.org']);
    assert.deepEqual(hits('Pat and pat, not patch or spat', ['pat']), ['Pat', 'pat']);
    assert.deepEqual(hits('a.b (pat)', ['a.b']), ['a.b']); assert.deepEqual(hits('axb', ['a.b']), []);
    assert.deepEqual(hits('GET /api/users/home/x, v6.8.23, 3 / 4, docs/help/a.md, https://example.com/home/x'), []);
  });

  it('finds file links, .local names, home network and IPv6 tailnet addresses', () => {
    assert.deepEqual(hits('open file:///Users/pat/a.md or http://den.local:3102 on den.local.'), ['file:///Users/pat/a.md', 'http://den.local:3102', 'den.local']);
    assert.deepEqual(hits('10.0.0.5:22 http://192.168.1.20 172.16.0.1 172.32.0.1 192.169.1.1 1.10.0.0.5'), ['10.0.0.5:22', 'http://192.168.1.20', '172.16.0.1']);
    assert.deepEqual(hits('http://[fd7a:115c:a1e0::12]:80 fd7a:115c:a1e0:ab12::1 fd00::1'), ['http://[fd7a:115c:a1e0::12]:80', 'fd7a:115c:a1e0:ab12::1']);
    assert.deepEqual(hits('.claude/settings.local.json, v6.8.24, localhost, notes.localised'), []);
    const p = page({ host: 'den.local' }); p.doc.body.appendChild(new Node(p.doc, 'p')).textContent = 'on den'; p.ui.privacy.set(true);
    assert.deepEqual(p.covered(), ['den'], "this machine's own name, from the page's address");
  });

  it('stays quick on long unbroken text', () => {
    const n = 20000;
    const words = { letters: 'a'.repeat(n), digits: '1'.repeat(n), dashes: 'a-'.repeat(n / 2), labels: 'a.'.repeat(n / 2), 'a path and dots': `/Users/x${'.'.repeat(n)}y`, ssh: 'ssh '.repeat(n / 4), 'ssh and words': `ssh ${'a '.repeat(n / 2)}` };
    const slow = Object.entries(words).filter(([, t]) => { const at = performance.now(); help.findPrivate(t, ['pat']); help.learnNames(t); return performance.now() - at > 250; }).map(([k]) => k);
    assert.deepEqual(slow, []);
  });

  it('permits Raw only after a known unmasked state and closes it synchronously on masking', () => {
    const p = page();
    const html = p.doc.documentElement;
    const allowed = () => html.getAttribute('data-tc-raw-allowed');
    assert.equal(allowed(), 'yes');
    let stopped = 0;
    html.addEventListener('tc:raw-stop', () => {
      assert.equal(allowed(), 'no');
      assert.ok(html.classList.contains('tc-privacy-blur'));
      stopped++;
    });
    p.ui.privacy.set(true);
    assert.equal(stopped, 1);
    p.ui.privacy.set(false);
    assert.equal(allowed(), 'yes');
    p.saved.tc_privacyBlur = '1';
    p.doc.send(p.win, 'storage', { key: 'tc_privacyBlur' });
    assert.equal(stopped, 2);
    assert.match(CSS, /\.tc-privacy-blur \.v6-chat-hood-terminal-frame,[^{]+\{\s*display: none !important;/);
    for (const value of ['1', 'unknown']) {
      const masked = page({ saved: { tc_privacyBlur: value } });
      assert.equal(masked.doc.documentElement.getAttribute('data-tc-raw-allowed'), 'no');
    }
    const blocked = page({ storage: { getItem() { throw new Error('blocked'); } } });
    assert.equal(blocked.doc.documentElement.getAttribute('data-tc-raw-allowed'), 'no');
  });

  it('shows a dropdown again when its private options are gone', () => {
    for (const highlights of [true, false]) {
      const p = page({ highlights }); const sel = new Node(p.doc, 'select'); p.doc.body.appendChild(sel);
      sel.innerHTML = '<option>/Users/pat/a</option><option>/Users/pat/b</option>'; p.ui.privacy.set(true);
      const is = () => sel.classList.contains('tc-private-field');
      assert.ok(is()); sel.children[0].remove(); p.doc.flush(); assert.ok(is(), 'one is left');
      sel.innerHTML = '<option>plain</option>'; p.doc.flush(); assert.ok(!is());
    }
  });

  it('learns names from paths and addresses, but not words everyone uses', () => {
    assert.deepEqual(help.learnNames('/Users/pat/x /home/sam:/y https://box.tail1.ts.net /Users/Shared/z /home/root/q'), ['pat', 'sam', 'box', 'tail1']);
  });

  it('covers what is there, what arrives, fields and tooltips, and puts everything back', () => {
    const p = page({ user: 'robin', host: 'den.tail9.ts.net' });
    const add = (html) => { const d = new Node(p.doc, 'div'); d.innerHTML = html; p.doc.body.appendChild(d); return d; };
    add('<p title="/Users/pat/notes">hello pat</p><script>/Users/pat/s</script>'); const field = add('<input value="/Users/pat/dir">').children[0];
    p.ui.privacy.set(true);
    assert.deepEqual(p.covered().sort(), ['pat', 'robin']);
    assert.equal(p.$('[title]').getAttribute('title'), '•••');
    assert.ok(field.classList.contains('tc-private-field') && p.doc.documentElement.classList.contains('tc-privacy-blur') && p.saved.tc_privacyBlur === '1');
    assert.match(p.$('#helpBtn').getAttribute('aria-label') || '', /^$|Help/);
    add('sam again'); p.doc.flush(); assert.deepEqual(p.covered().sort(), ['pat', 'robin']);
    const late = add('sam asked den to open /home/sam/x'); p.doc.flush();
    assert.deepEqual(p.covered().filter((t) => !/pat|robin/.test(t)).sort(), ['/home/sam/x', 'den', 'sam', 'sam'], 'a name learned late covers earlier text too');
    late.childNodes[0].data = 'nothing private'; p.doc.changed({ type: 'characterData', target: late.childNodes[0] }); p.doc.flush();
    assert.deepEqual(p.covered().filter((t) => /sam|den/.test(t)), ['sam']);
    late.parentElement.children.filter((c) => /sam again/.test(c.textContent)).forEach((c) => c.remove()); p.doc.flush();
    assert.deepEqual(p.covered().sort(), ['pat', 'robin'], 'text that left the page is forgotten');
    field.value = 'plain'; p.doc.send(field, 'input'); assert.ok(!field.classList.contains('tc-private-field'));
    field.value = '~/x'; p.doc.send(field, 'input'); assert.ok(field.classList.contains('tc-private-field'));
    p.ui.privacy.set(false);
    assert.ok(!p.highlights.has('tc-private') && !field.classList.contains('tc-private-field') && p.saved.tc_privacyBlur === '0' && !p.doc.documentElement.classList.contains('tc-privacy-blur'));
    assert.equal(p.$('[title]').getAttribute('title'), '/Users/pat/notes');
    const after = add('<input value="/Users/pat/more">').children[0]; p.doc.flush();
    assert.ok(!p.highlights.has('tc-private') && !after.classList.contains('tc-private-field'), 'and it stops watching');
  });

  it('watches text, tooltips and values as well as new elements', () => {
    const p = page(); let how; const Real = p.win.MutationObserver;
    p.win.MutationObserver = class extends Real { observe(root, h) { how = h; super.observe(root, h); } };
    p.ui.privacy.set(true);
    assert.deepEqual(how, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'value'] });
  });

  it('is on again after a reload, shown on the ?, switched from the drawer', () => {
    const p = page({ saved: { tc_privacyBlur: '1' } });
    assert.ok(p.ui.privacy.on() && p.$('#helpBtn').classList.contains('is-private'));
    assert.equal(p.$('#helpBtn').getAttribute('aria-label'), 'Help. Private details are hidden');
    p.ui.open();
    assert.equal(p.$('#helpPrivacy').getAttribute('aria-checked'), 'true');
    p.$('#helpPrivacy').click();
    assert.ok(!p.ui.privacy.on() && p.$('#helpPrivacy').getAttribute('aria-checked') === 'false' && !p.$('#helpBtn').classList.contains('is-private'));
    assert.match(p.$('#helpPrivacyNote').textContent, /does not cover terminals, pictures or the browser's address bar\. It can miss some, so look over the page before you share it\.$/);
  });

  it('covers the whole element where the browser has no highlights', () => {
    const p = page({ highlights: false });
    const el = new Node(p.doc, 'p'); el.textContent = 'in /Users/pat/x'; p.doc.body.appendChild(el);
    p.ui.privacy.set(true); assert.ok(el.classList.contains('tc-private-text'));
    p.ui.privacy.set(false); assert.ok(!el.classList.contains('tc-private-text'));
  });

  it('keeps an element covered while another text in it is private, without highlights', () => {
    const p = page({ highlights: false });
    const el = new Node(p.doc, 'p'); el.innerHTML = '/Users/pat/a<b>and</b>/Users/pat/c'; p.doc.body.appendChild(el);
    p.ui.privacy.set(true);
    const say = (i, text) => { el.childNodes[i].data = text; p.doc.changed({ type: 'characterData', target: el.childNodes[i] }); p.doc.flush(); };
    say(0, 'nothing'); assert.ok(el.classList.contains('tc-private-text'), 'the second one still is');
    say(2, 'nothing'); assert.ok(!el.classList.contains('tc-private-text'));
  });

  /**
   * Run some of the dashboard's own functions against a test page.
   * @param {object} p - The page
   * @param {string} code - The functions, lifted from the script they are in
   * @param {object} [more] - What else they reach for
   * @returns {object} The sandbox
   */
  function run(p, code, more) {
    const ctx = vm.createContext({ document: p.doc, setTimeout: () => 0, CustomEvent: class { constructor(type) { this.type = type; } }, ...more });
    const shared = `${liftDeclaration(LANDING, 'function esc(')}\n${liftDeclaration(LANDING, 'function jsArg(')}\n${liftDeclaration(LANDING, 'function announceFilled(')}`;
    vm.runInContext(`${shared}\n${code}`, ctx);
    return ctx;
  }
  /** @param {object} p @param {string} html @returns {Node} */
  const put = (p, html) => { const d = new Node(p.doc, 'div'); d.innerHTML = html; p.doc.body.appendChild(d); return d; };
  /** @param {Node} root @param {string} text @returns {Node[]} The innermost elements that show it. */
  const showing = (root, text) => root.all.filter((n) => n.childNodes.some((c) => c.nodeType === 3 && c.data.includes(text)));

  it('hides the places marked private by style alone', () => {
    assert.match(CSS, /\.tc-privacy-blur \[data-tc-private\]:not\(input\) \{ color: transparent !important; background: #7a7a7a !important; \}/);
    assert.match(CSS, /\.tc-privacy-blur input\[data-tc-private\] \{ -webkit-text-security: disc; \}/);
    for (const id of ['ocHost', 'ocSshUser', 'ocSshKeyPath', 'ocInstanceDir', 'groupSharedDir', 'docFilePath']) assert.match(INDEX, new RegExp(`<input [^>]*id="${id}" data-tc-private `), id);
  });

  it('marks the host, SSH user, key and folder of a connection, bare names too', () => {
    const p = page(); const panel = put(p, '<div id="openclawPanel"></div>').children[0];
    const conn = { id: 'c1', name: 'Build', host: 'buildbox', port: 1, sshUser: 'deploy', sshKeyPath: '/opt/keys/k', localPort: 2, instanceDir: '/opt/claw' };
    run(p, liftDeclaration(UI, 'function renderOpenclawConnections('), { state: { openclawConnections: [conn], openclawItemsOpen: {}, openclawTunnelStatus: {} } }).renderOpenclawConnections();
    for (const [text, times] of [['buildbox', 2], ['deploy', 1], ['/opt/keys/k', 1]]) {
      const els = showing(panel, text);
      assert.equal(els.length, times, text); assert.ok(els.every((n) => n.hasAttribute('data-tc-private') && n.textContent === text), text);
    }
    p.ui.privacy.set(true);
    assert.equal(p.$('#ocVer-c1').getAttribute('title'), '•••');
  });

  it('marks the projects folder in its explanation, wherever it is, and no other value', () => {
    const draw = (entry) => { const p = page(); return put(p, help.settingMarkup({ state: 'ok', data: { entries: [{ ...THEME, ...entry }] } }, 'global')); };
    const FOLDER = '/srv/projects';
    assert.deepEqual(help.findPrivate(FOLDER, []), [], 'the patterns do not know this one');
    const now = showing(draw({ key: 'projectsDir', value: FOLDER, default: '~/Projects' }), FOLDER);
    assert.deepEqual(now.map((n) => [n.tagName, n.hasAttribute('data-tc-private')]), [['DD', true]]);
    assert.equal(draw({}).querySelectorAll('[data-tc-private]').length, 0);
  });

  it('marks the folder of a project that could not be read, and every reason that names it', async () => {
    const FOLDER = '/srv/projects/garden';
    const why = `timed out after 5000ms reading ${FOLDER}`;
    const row = { name: 'Garden', path: FOLDER, settingsUnread: true, exists: false, unreadable: why };
    const p = page();
    const spot = put(p, '<b id="settingsTitleText"></b><b id="settingsStatusBadge"></b><div id="historyDrill"></div><div id="card"></div>');
    const nothing = () => '';
    const names = ['function degradedTooltip(', 'function renderUnreadableBadge(', 'function renderCardDetail(', 'function renderSessionHealthDetail(', 'function pathHealthBadgeHtml(', 'async function readProjectForSettings('];
    const ui = run(p, `${names.map((n) => liftDeclaration(UI, n)).join('\n')}\n${liftDeclaration(HISTORY, 'function safeSid(')}\n${liftDeclaration(HISTORY, 'function highlight(')}\n${liftDeclaration(HISTORY, 'async function openHistorySession(')}`, {
      tcUnreadableNotice: globalThis.tcUnreadableNotice, strandedTime: nothing, sessionEndCause: nothing, renderSessionDetail: nothing, renderAwarenessDetail: nothing, renderStrandedDetail: nothing, renderStrandedGithubDetail: nothing,
      renderGitDetail: nothing, renderNextActionRow: nothing, formatTagList: nothing, _setSettingsFormReady: nothing, _clearSettingsSaveStatus: nothing, _showSettingsDialog: nothing, historyTarget: 'g',
      api: async (url) => (url.startsWith('/api/projects/') ? row : { uploads: [], uploadsUnreadable: why })
    });
    p.doc.getElementById('historyDrill').scrollIntoView = nothing;
    put(p, '<input id="historySearchInput">');
    const health = [{ status: 'crashed', state: 'unknown', reason: `the project folder is missing (${FOLDER})` }, { reason: why }];
    p.$('#card').innerHTML = ui.renderUnreadableBadge(row) + health.map((sessionHealth) => ui.renderCardDetail({ ...row, sessionHealth })).join('');
    await ui.readProjectForSettings('Garden', {});
    await ui.openHistorySession('s1');
    for (const [where, root, times] of [['card', p.$('#card'), 4], ['settings', p.$('#settingsBody'), 2], ['history', p.$('#historyDrill'), 1]]) {
      const els = showing(root, FOLDER);
      assert.equal(els.length, times, where);
      assert.deepEqual(els.filter((n) => !n.closest('[data-tc-private]')).map((n) => n.textContent), [], where);
    }
    p.ui.privacy.set(true);
    assert.deepEqual(spot.all.map((n) => n.getAttribute('title') || '').filter((title) => title.includes(FOLDER)), [], 'nor does a tooltip say it');
    assert.equal(p.$('.badge-unreadable').getAttribute('title'), '•••');
  });

  it('covers the signed-in name when it arrives after a reload with the mask on', () => {
    const p = page({ saved: { tc_privacyBlur: '1' } });
    put(p, '<p>last changed by robin</p>'); p.doc.flush();
    assert.deepEqual(p.covered(), []);
    const { renderAuthUser } = run(p, liftDeclaration(LANDING, 'function renderAuthUser('));
    renderAuthUser('robin'); p.doc.flush();
    assert.ok(showing(p.$('#authUser'), 'robin')[0].hasAttribute('data-tc-private'));
    assert.deepEqual(p.covered(), ['robin', 'robin'], 'in its own place, and elsewhere');
    renderAuthUser('admin'); p.doc.flush();
    assert.ok(showing(p.$('#authUser'), 'admin')[0].hasAttribute('data-tc-private'));
    assert.deepEqual(p.covered(), ['robin'], 'a name everyone uses is hidden in its own place only');
  });

  it('sees what the dashboard fills in by script', async () => {
    const p = page(); const PRIVATE = 'see /Users/pat/x';
    const make = (id, tag) => put(p, `<${tag} id="${id}"></${tag}>`).children[0];
    for (const [id, fields] of [['groupModal', ['groupDesc', 'groupName']], ['openclawModal', ['ocCliCommand', 'ocName']], ['docModal', ['docDescription', 'docName']]]) make(id, 'div').innerHTML = fields.map((f) => `<textarea id="${f}"></textarea>`).join('');
    for (const id of ['rulesEditor', 'startupPromptEditor']) make(id, 'textarea');
    const find = p.doc.getElementById; p.doc.getElementById = (id) => find(id) || new Node(p.doc, 'i');
    const api = async (url) => (url === '/api/rules/global' ? { content: PRIVATE } : url === '/api/startup-prompt' ? { text: PRIVATE, revision: 1, firerProjectIds: [] } : { name: 'plain', description: PRIVATE, cliCommand: PRIVATE });
    put(p, '<p>/Users/pat/known</p>'); // a name learned later would have the whole page looked at again
    p.ui.privacy.set(true);
    const covered = (id) => p.$('#' + id).classList.contains('tc-private-field');
    const ui = run(p, `${liftDeclaration(UI, 'async function openGroupModal(')}\n${liftDeclaration(UI, 'async function openConnectionModal(')}\n${liftDeclaration(UI, 'async function openDocModal(')}`, { api, renderGroupMembers() {}, renderGroupReleaseOwner() {}, renderGroupDocs() {} });
    await ui.openGroupModal('g'); await ui.openConnectionModal('c'); await ui.openDocModal('g', 'd');
    const landing = run(p, `${liftDeclaration(LANDING, 'async function loadGlobalRules(')}\n${liftDeclaration(LANDING, 'async function loadStartupPrompt(')}`, { api, state: { projects: [{ id: 1, name: 'A' }] } });
    await landing.loadGlobalRules(); await landing.loadStartupPrompt();
    assert.deepEqual(['groupDesc', 'ocCliCommand', 'docDescription', 'rulesEditor', 'startupPromptEditor'].filter((id) => !covered(id)), []);
    assert.deepEqual(['groupName', 'ocName', 'docName'].filter(covered), []);
    p.ui.privacy.set(false); landing.announceFilled(p.$('#rulesEditor')); landing.announceFilled(null);
    assert.ok(!covered('rulesEditor'), 'and not once it is off');
  });

  it('covers who and where in an ssh command, bare names too', () => {
    assert.deepEqual(hits('Copied: ssh -i /opt/k deploy@build-box'), ['deploy@build-box']);
    assert.deepEqual(hits('ssh sam@box, then plugin@market'), ['sam@box']);
  });

  it('gives back the tooltip the page last set, not the one it covered', () => {
    const p = page(); const div = new Node(p.doc, 'div'); p.doc.body.appendChild(div);
    div.innerHTML = '<p title="/Users/pat/old">x</p><p title="/Users/pat/b">x</p><p title="/Users/pat/c">x</p><p title="any words" data-tc-private-title>x</p>';
    const [a, b, c, d] = div.children; p.ui.privacy.set(true);
    assert.deepEqual([a, b, c, d].map((el) => el.getAttribute('title')), ['•••', '•••', '•••', '•••']);
    const say = (el, t) => { el.setAttribute('title', t); p.doc.changed({ type: 'attributes', target: el }); };
    say(a, 'Ready'); say(b, 'in /Users/pat/new'); p.doc.flush(); c.setAttribute('title', 'set just before');
    assert.deepEqual([a, b].map((el) => el.getAttribute('title')), ['Ready', 'in •••']);
    p.ui.privacy.set(false);
    assert.deepEqual([a, b, c, d].map((el) => el.getAttribute('title')), ['Ready', 'in /Users/pat/new', 'set just before', 'any words']);
  });
});
