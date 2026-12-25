'use strict';

/*
 * #1478 — on a phone the session banner's actions wrapped with Kill stranded
 * on a line of its own. Wrap and Kill are now one flex item, and the phone
 * rule tightens padding and gaps without shrinking the 30px touch target.
 * Layout itself was measured in headless Chrome at 390/375/360px; these tests
 * pin the markup and the CSS rules that layout rests on.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');
const SESSION_HTML = fs.readFileSync(path.join(PUBLIC, 'session.html'), 'utf8');
const SESSION_CSS = fs.readFileSync(path.join(PUBLIC, 'session.css'), 'utf8');
const SHARED_CSS = fs.readFileSync(path.join(PUBLIC, 'shared-controls.css'), 'utf8');

/**
 * The declarations of the first rule for `selector` inside `css`.
 * @param {string} css
 * @param {string} selector - Exact selector text as written
 * @returns {string|null}
 */
function ruleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`(?:^|[\\s,}])${escaped}\\s*\\{([^}]*)\\}`, 'm'));
  return m ? m[1] : null;
}

/**
 * Every `@media (max-width: 600px)` block's body in `css`.
 * @param {string} css
 * @returns {string[]}
 */
function phoneBlocks(css) {
  return [...css.matchAll(/@media \(max-width: 600px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]);
}

describe('#1478 Wrap and Kill wrap together on a phone', () => {
  it('markup: Wrap and Kill are the only buttons in one wrapper, at the end of the banner actions', () => {
    const m = SESSION_HTML.match(/<span class="banner-end-actions">([\s\S]*?)<\/span>/);
    assert.ok(m, 'the wrapper exists');
    const ids = [...m[1].matchAll(/id="([^"]+)"/g)].map((x) => x[1]);
    assert.deepEqual(ids, ['wrapBtn', 'killBtn']);
    // From the pair's closing tag to the end of the banner actions. Both
    // searches start at the wrapper, so an earlier `</div>` (the Medusa panel)
    // cannot end the slice before it starts.
    const wrapperAt = SESSION_HTML.indexOf('<span class="banner-end-actions">');
    const pairEnd = SESSION_HTML.indexOf('</span>', wrapperAt) + '</span>'.length;
    const actionsEnd = SESSION_HTML.indexOf('</div>', pairEnd);
    const headerEnd = SESSION_HTML.indexOf('</header>', wrapperAt);
    assert.ok(wrapperAt > SESSION_HTML.indexOf('<div class="banner-actions">'), 'the pair is inside the banner actions');
    assert.ok(pairEnd < actionsEnd && actionsEnd < headerEnd, 'the slice is non-empty and ends at the banner actions');
    assert.doesNotMatch(SESSION_HTML.slice(pairEnd, actionsEnd), /<button/, 'nothing follows the pair inside the banner actions');
  });

  it('css: the pair is one flex item that does not shrink or split', () => {
    const body = ruleBody(SESSION_CSS, '.banner-end-actions');
    assert.ok(body, 'a .banner-end-actions rule exists');
    assert.match(body, /display: inline-flex/);
    assert.match(body, /flex-shrink: 0/);
    assert.doesNotMatch(body, /flex-wrap: wrap/);
  });

  it('css: the phone rule tightens padding and gaps but never the touch target', () => {
    const block = phoneBlocks(SESSION_CSS).find((b) => /\.banner-btn \{/.test(b));
    assert.ok(block, 'a phone rule for .banner-btn exists');
    const btn = block.match(/\.banner-btn \{([^}]*)\}/)[1];
    assert.match(btn, /padding: 2px 4px/);
    assert.doesNotMatch(btn, /min-(width|height)/, 'the phone rule must not lower the 30px minimum');
    assert.match(block, /\.banner-actions,\s*\.banner-end-actions \{ gap: 3px; \}/);

    const shared = ruleBody(SHARED_CSS, '.banner-btn');
    assert.match(shared, /min-height: 30px/);
    assert.match(shared, /min-width: 30px/);
  });
});

/*
 * #1571 — the banner cut the project name at a fixed width (160px; 100px on a
 * phone; 200px on a desktop) whatever the row had free, so a 24-character
 * name read as "JasonVaughanCo…" beside empty space. Measured on a scratch
 * server before the fix: 100px of a 187px name at every width from 375 to
 * 600, with 36px free at 412 and 224px free at 600. The name is now a flex
 * item that grows into the row's free space and ellipsizes only when the row
 * is genuinely short. A cap in ANY rule would bring the bug back, so every
 * `.banner-name` rule in the file is checked, comments stripped first (a
 * declaration named in prose must not read as present, and a stray comment
 * closer would delete the rule after it while a substring test stayed green).
 */
describe('#1571 the banner name takes the row\'s free space before it truncates', () => {
  const stripped = SESSION_CSS.replace(/\/\*[\s\S]*?\*\//g, '');

  /**
   * Every rule body for `selector` in `css`, in source order.
   * @param {string} css
   * @param {string} selector - Exact selector text as written
   * @returns {string[]}
   */
  function ruleBodies(css, selector) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return [...css.matchAll(new RegExp(`(?:^|[\\s,}])${escaped}\\s*\\{([^}]*)\\}`, 'gm'))].map((m) => m[1]);
  }

  it('css: the base rule grows into free space, may shrink to zero, and still ellipsizes', () => {
    const body = ruleBody(stripped, '.banner-name');
    assert.ok(body, 'a .banner-name rule exists');
    assert.match(body, /flex: 1 1 auto/);
    assert.match(body, /min-width: 0/);
    assert.match(body, /text-overflow: ellipsis/);
    assert.match(body, /white-space: nowrap/);
  });

  it('css: no rule anywhere in the file caps the name\'s width', () => {
    const bodies = ruleBodies(stripped, '.banner-name');
    assert.ok(bodies.length >= 1, 'at least the base rule exists');
    for (const body of bodies) {
      assert.doesNotMatch(body, /max-width/, `a .banner-name rule caps the width: {${body.trim()}}`);
      assert.doesNotMatch(body, /(^|[^-])width\s*:/, `a .banner-name rule fixes the width: {${body.trim()}}`);
    }
  });

  it('css: the stylesheet still parses as a stylesheet (no orphan comment closer, balanced braces)', () => {
    assert.doesNotMatch(stripped, /\*\//, 'an orphan */ would swallow the rule after it');
    assert.doesNotMatch(stripped, /\/\*/, 'an unterminated /* would swallow the rest of the file');
    const opens = (stripped.match(/\{/g) || []).length;
    const closes = (stripped.match(/\}/g) || []).length;
    assert.equal(opens, closes, 'braces balance');
  });
});

/*
 * #3065 — every Classic page offers a way into the v6 Fleet Shell. The
 * dashboard has its own switcher (#v6ViewToggleBtn); the Classic session page
 * and the OpenClaw view now carry a matching link. The session page's link
 * starts at the shell's default route and is pointed at that session's own
 * conversation once the project row loads.
 */
describe('#3065 a Fleet Shell (v6) link on every Classic page', () => {
  const vm = require('node:vm');
  const { liftDeclaration } = require('./helpers/lift');
  const OPENCLAW_HTML = fs.readFileSync(path.join(PUBLIC, 'openclaw-view.html'), 'utf8');
  const SESSION_JS = fs.readFileSync(path.join(PUBLIC, 'session.js'), 'utf8');

  /**
   * The opening tag of the element with `id` in `html`.
   * @param {string} html
   * @param {string} id
   * @returns {string|null}
   */
  function openingTag(html, id) {
    const m = html.match(new RegExp(`<[a-z]+[^>]*\\bid="${id}"[^>]*>`, 's'));
    return m ? m[0] : null;
  }

  for (const [page, html, id] of [['session.html', SESSION_HTML, 'sessionV6Link'], ['openclaw-view.html', OPENCLAW_HTML, 'openclawV6Link']]) {
    it(`markup: ${page} has the link, labelled and pointing at the shell's default route`, () => {
      const tag = openingTag(html, id);
      assert.ok(tag, `#${id} is missing from ${page}`);
      assert.match(tag, /^<a\b/, 'a real link, so it works without script and opens in a new tab on demand');
      assert.match(tag, /class="banner-btn v6-view-toggle"/);
      assert.match(tag, /href="\/#\/projects\/default"/);
      assert.match(tag, /title="Switch to Fleet Shell \(v6\)"/);
      assert.match(tag, /aria-label="Switch to Fleet Shell \(v6\)"/);
      assert.ok(html.includes(`${tag}Fleet Shell (v6)</a>`), 'the visible text matches the dashboard switcher');
    });
  }

  it('markup: on the session page it leads the banner actions, so Wrap and Kill stay last (#1478)', () => {
    const actions = SESSION_HTML.indexOf('<div class="banner-actions">');
    const link = SESSION_HTML.indexOf('id="sessionV6Link"');
    const endActions = SESSION_HTML.indexOf('<span class="banner-end-actions">');
    assert.ok(actions > -1 && link > actions, 'inside .banner-actions');
    assert.ok(link < endActions, 'before the Wrap/Kill pair');
    assert.ok(link < SESSION_HTML.indexOf('id="projectActions"'), 'ahead of the project actions');
  });

  it('markup: on the OpenClaw view it sits in the banner row', () => {
    const row = OPENCLAW_HTML.indexOf('<div class="banner-row">');
    const link = OPENCLAW_HTML.indexOf('id="openclawV6Link"');
    const rowEnd = OPENCLAW_HTML.indexOf('</div>', row);
    assert.ok(row > -1 && link > row && link < rowEnd);
  });

  it('css: session.css styles the link on its own, because the OpenClaw view does not load shared-controls.css', () => {
    assert.equal(OPENCLAW_HTML.includes('shared-controls.css'), false, 'premise: if this changes, the rule may lean on .banner-btn');
    assert.ok(OPENCLAW_HTML.includes('href="/session.css"'), 'premise: the OpenClaw view does load session.css');
    const body = ruleBody(SESSION_CSS, '.v6-view-toggle');
    assert.ok(body, 'a .v6-view-toggle rule in session.css');
    for (const decl of [/border:\s*1px solid #56d364/, /color:\s*#56d364/, /min-height:\s*30px/, /text-decoration:\s*none/, /white-space:\s*nowrap/]) {
      assert.match(body, decl);
    }
    assert.match(ruleBody(SESSION_CSS, '.v6-view-toggle:focus-visible') || '', /outline:\s*2px solid/, 'a visible keyboard focus ring');
  });

  /**
   * Run the real `loadProject` from session.js against a project row, with
   * every other banner renderer stubbed, and return the link it leaves.
   * @param {object|null} row - What the project API answers
   * @param {boolean} [withLink] - Whether the page has the link at all
   * @returns {Promise<{href: string}|null>}
   */
  async function loadWith(row, withLink = true) {
    const link = withLink ? { href: '/#/projects/default' } : null;
    const el = () => ({ textContent: '', title: '', setAttribute() {} });
    const elements = { sessionV6Link: link, bannerName: el(), bannerEngine: el() };
    const ctx = {
      projectName: 'demo',
      sessionState: {},
      api: async () => row,
      renderCheckoutChip() {}, loadModelStatus: async () => {}, renderModelEffortDivergence() {},
      renderBannerGroups() {}, renderProjectActions() {},
      document: { getElementById: (id) => (id in elements ? elements[id] : el()), title: '' },
      encodeURIComponent
    };
    vm.createContext(ctx);
    vm.runInContext(liftDeclaration(SESSION_JS, 'async function loadProject()'), ctx);
    vm.runInContext('var _lastCheckoutAt = 0;', ctx);
    await ctx.loadProject();
    return link;
  }

  it('script: once the project loads, the link opens that session\'s own conversation', async () => {
    const link = await loadWith({ id: 42, name: 'demo', groups: [], actions: [] });
    assert.equal(link.href, '/#/resources/42/conversation');
  });

  it('script: the project id is URL-encoded into the route', async () => {
    const link = await loadWith({ id: 'a/b c?#', name: 'demo', groups: [], actions: [] });
    assert.equal(link.href, '/#/resources/a%2Fb%20c%3F%23/conversation');
  });

  it('script: with no id, or no project at all, the link keeps the default route', async () => {
    assert.equal((await loadWith({ name: 'demo', groups: [], actions: [] })).href, '/#/projects/default');
    assert.equal((await loadWith(null)).href, '/#/projects/default');
  });

  it('script: a page without the link loads its project without throwing', async () => {
    await assert.doesNotReject(loadWith({ id: 7, name: 'demo', groups: [], actions: [] }, false));
  });
});

describe('the session page reads its project from the URL, path or ?project= (#3073)', () => {
  const vm = require('node:vm');
  const { liftDeclaration } = require('./helpers/lift');
  const SESSION_JS = fs.readFileSync(path.join(PUBLIC, 'session.js'), 'utf8');
  /** Run the real sessionProjectName under a given location. */
  const nameAt = (pathname, search) => {
    const ctx = { window: { location: { pathname, search: search || '' } }, URLSearchParams, decodeURIComponent };
    vm.createContext(ctx);
    vm.runInContext(liftDeclaration(SESSION_JS, 'function sessionProjectName()'), ctx);
    return vm.runInContext('sessionProjectName()', ctx);
  };

  it('the canonical /session/<name> path, decoded, with or without a trailing slash', () => {
    assert.equal(nameAt('/session/TC-Lane-A'), 'TC-Lane-A');
    assert.equal(nameAt('/session/TiLT%20v2/'), 'TiLT v2');
  });

  it('/session.html?project= and /session?project= resolve to the query\'s project, not to "session.html"', () => {
    assert.equal(nameAt('/session.html', '?project=TV-PM'), 'TV-PM');
    assert.equal(nameAt('/session', '?project=A%20B'), 'A B');
    assert.equal(nameAt('/session/', '?project=C'), 'C');
  });

  it('/session.html with no project names none, rather than "session.html"', () => {
    assert.equal(nameAt('/session.html', ''), '');
  });

  it('the page computes its project through that function', () => {
    assert.match(SESSION_JS, /const projectName = sessionProjectName\(\);/);
  });
});

/*
 * #3858: on a phone the banner took three or four rows, and the terminal showed
 * 44 of the 200 columns the server gives every session's tmux window. Both were
 * measured in headless Chrome with a real ttyd and tmux; these tests run the
 * page's own functions against a model of ttyd at 375x812 and pin the rules
 * the one bar rests on.
 */
describe('#3858 one bar and a menu on a phone', () => {
  const vm = require('node:vm');
  const { liftDeclaration } = require('./helpers/lift');
  const SESSION_JS = fs.readFileSync(path.join(PUBLIC, 'session.js'), 'utf8');
  const css = SESSION_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const phone = /@media \(max-width: 640px\) \{([\s\S]*?)\n\}/.exec(css)[1];
  const header = /<header class="banner" id="banner" data-phone-menu>[\s\S]*?<\/header>/.exec(SESSION_HTML)[0].replace(/<!--[\s\S]*?-->/g, '');

  it('markup: only the essentials ask to stay in the bar, so a new control lands in the menu', () => {
    const kept = [...header.matchAll(/<\w+[^>]*\bdata-keep\b[^>]*>/g)].map((m) => (/id="([^"]+)"/.exec(m[0]) || [])[1] || 'back');
    assert.deepEqual(kept, ['back', 'bannerName', 'statusPill', 'sessionV6Link', 'terminalTextBtn', 'bannerMenuBtn', 'medusaLive']);
    assert.match(phone, /\.banner\[data-phone-menu\]:not\(\.is-open\) \.banner-actions > :not\(\[data-keep\], \.banner-more-wrap\)/);
    assert.match(phone, /\.banner\[data-phone-menu\]:not\(\.is-open\) \.banner-row > :not\(\[data-keep\], \.beacon-anchor\)/);
  });

  it('markup: new messages are announced while the menu is closed', () => {
    const control = header.indexOf('id="medusaControl"');
    const live = header.indexOf('id="medusaLive"');
    const between = header.slice(control, live);
    assert.ok(control > -1 && live > control);
    assert.equal((between.match(/<span\b/g) || []).length, (between.match(/<\/span>/g) || []).length, 'the control is closed before the live region');
  });

  it('css: the open menu lies over the page, so it never resizes the terminal', () => {
    assert.match(ruleBody(phone, '.banner[data-phone-menu].is-open'), /position: absolute/);
    assert.match(phone, /body:has\(> \.banner\[data-phone-menu\]\.is-open\) \{ padding-top: var\(--phone-bar\); \}/);
    assert.match(ruleBody(phone, '.banner[data-phone-menu]'), /height: var\(--phone-bar\)/);
  });

  it('css: a hidden banner button is hidden, and ☰ exists only on a phone', () => {
    assert.match(css, /\.banner-btn\[hidden\] \{ display: none; \}/, '`.banner-btn` sets display, which beats the attribute');
    assert.match(css.slice(0, css.indexOf('@media (max-width: 640px)')), /\.banner-menu-btn \{ display: none; \}/);
    assert.match(phone, /\.banner-menu-btn \{ display: flex;/);
  });

  /**
   * The real menu functions on a stand-in banner.
   * @returns {{click: function(object): void, open: function(): boolean, expanded: function(): string}}
   */
  function menu() {
    const classes = new Set();
    let expanded = null;
    const banner = {
      classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) },
      getBoundingClientRect: () => ({ bottom: 300 })
    };
    const ctx = { document: { getElementById: (id) => (id === 'banner' ? banner : { setAttribute: (k, v) => { expanded = v; } }) } };
    vm.createContext(ctx);
    for (const fn of ['setBannerMenu', 'onBannerMenuClick', 'clickHitsSelector']) vm.runInContext(liftDeclaration(SESSION_JS, `function ${fn}(`), ctx);
    ctx.setBannerMenu(true);
    return {
      click: (e) => ctx.onBannerMenuClick({ currentTarget: banner, target: e.on || banner, clientY: e.y || 100, composedPath: () => [e.on || banner] }),
      open: () => classes.has('is-open'),
      expanded: () => expanded
    };
  }

  /** An element that answers `matches` for a class list and an id, `:not(...)` included. */
  function button(cls, id) {
    return {
      matches: (selector) => {
        const [, nots, rest] = /^\.banner-btn:not\(([^)]*)\), \.([\w-]+)$/.exec(selector);
        return (cls === 'banner-btn' && !nots.split(', ').includes(`#${id}`)) || cls === rest;
      }
    };
  }

  it('script: it closes on a tap below it and on a button that acts, and says so', () => {
    for (const e of [{ y: 301 }, { on: button('banner-btn', 'peekBtn') }, { on: button('banner-btn', 'killBtn') }, { on: button('medusa-compose', 'medusaLoop') }]) {
      const m = menu();
      assert.deepEqual([m.open(), m.expanded()], [true, 'true']);
      m.click(e);
      assert.deepEqual([m.open(), m.expanded()], [false, 'false']);
    }
  });

  it('script: it stays for a tap between the buttons, the chime, a pill, and its own button', () => {
    for (const e of [{ y: 299 }, { on: button('banner-btn', 'chimeBtn') }, { on: button('banner-engine', 'bannerEngine') }, { on: button('banner-btn', 'bannerMenuBtn') }]) {
      const m = menu();
      m.click(e);
      assert.equal(m.open(), true);
    }
  });
});

describe('#3858 the terminal shows whole lines on a phone', () => {
  const vm = require('node:vm');
  const { liftDeclaration } = require('./helpers/lift');
  const SESSION_JS = fs.readFileSync(path.join(PUBLIC, 'session.js'), 'utf8');
  const PADDING = 10;
  const SCROLLBAR = 15;

  /**
   * The page's own layout functions on a model of ttyd: a cell is 0.6 x 1.18 of
   * the font size, and `fit()` sets the columns and rows its box has room for.
   * @param {{width: number, height: number, phone: boolean}} at - The frame's size.
   * @returns {object} The page: `term`, `box`, `button`, `fits`, `layout`, `toggle`, `resize`.
   */
  function page(at) {
    const size = { ...at };
    const term = { cols: 80, rows: 24, options: { fontSize: 13 } };
    const px = (v) => (v ? parseFloat(v) : Infinity);
    const body = { style: {}, get clientWidth() { return size.width; } };
    const box = {
      style: {}, ownerDocument: { body },
      get clientWidth() { return box.style.width ? px(box.style.width) : size.width; },
      get clientHeight() { return Math.min(size.height, px(box.style.maxHeight)); }
    };
    const cell = () => ({ w: term.options.fontSize * 0.6, h: term.options.fontSize * 1.18 });
    const fits = [];
    term.fit = () => {
      const cols = Math.floor((box.clientWidth - PADDING - SCROLLBAR) / cell().w);
      const rows = Math.floor((box.clientHeight - PADDING) / cell().h);
      if (cols === term.cols && rows === term.rows) return;
      Object.assign(term, { cols, rows });
      fits.push(`${cols}x${rows}`);
    };
    term.element = { parentElement: box, querySelector: () => ({ getBoundingClientRect: () => ({ width: term.cols * cell().w, height: term.rows * cell().h }) }) };
    const button = { hidden: true, attrs: {}, setAttribute(k, v) { button.attrs[k] = v; } };
    const saved = {};
    const ctx = {
      Math, String,
      window: { matchMedia: () => ({ matches: size.phone }) },
      document: { getElementById: () => button },
      _sessionTerm: () => ctx.current, current: term,
      loadSetting: (k, d) => (k in saved ? saved[k] : d), saveSetting: (k, v) => { saved[k] = v; }
    };
    vm.createContext(ctx);
    const from = SESSION_JS.indexOf('const TERMINAL_COLS');
    vm.runInContext(SESSION_JS.slice(from, SESSION_JS.indexOf('/**', from)), ctx);
    for (const fn of ['smallTerminalFont', 'applyTerminalLayout', 'toggleTerminalText']) vm.runInContext(liftDeclaration(SESSION_JS, `function ${fn}(`), ctx);
    term.fit(); // ttyd fits itself as it loads
    fits.length = 0;
    return { term, box, button, fits, ctx, layout: () => ctx.applyTerminalLayout(), toggle: () => ctx.toggleTerminalText(), resize: (to) => { Object.assign(size, to); ctx.applyTerminalLayout(); } };
  }

  it('375x812: all 200 columns at the normal text size, in one resize', () => {
    const p = page({ width: 375, height: 647, phone: true });
    assert.equal(p.term.cols, 44, 'premise: this is what a phone got');
    p.layout();
    assert.deepEqual([p.term.cols, p.term.options.fontSize, p.button.hidden], [200, 13, false]);
    assert.equal(p.fits.length, 1, 'every resize reaches the tmux window other viewers share');
    p.layout();
    assert.equal(p.fits.length, 1, 'nothing changed, nothing resized');
  });

  it('smaller text is 8px upright, and small enough for whole lines on a phone held sideways', () => {
    const p = page({ width: 375, height: 647, phone: true });
    p.layout();
    p.toggle();
    assert.deepEqual([p.term.options.fontSize, p.button.attrs['aria-pressed']], [8, 'true']);
    assert.ok(p.term.cols === 200 || p.term.cols === 201, `${p.term.cols}: what was left over beside 13px columns can hold one more at 8px`);
    assert.equal(p.term.rows, 51, 'no taller than the window and its status line, or tmux fills up with dots');
    p.resize({ width: 844, height: 219 });
    assert.ok(p.term.cols === 200 || p.term.cols === 201);
    assert.ok(p.term.options.fontSize >= 6.5 && p.box.clientWidth <= 844, `${p.term.options.fontSize}px, ${p.box.clientWidth}px wide`);
    p.toggle();
    assert.deepEqual([p.term.options.fontSize, p.button.attrs['aria-pressed']], [13, 'false']);
  });

  it('a wide page is left as ttyd lays it out, and is put back when a phone layout ends', () => {
    const p = page({ width: 1280, height: 719, phone: false });
    p.layout();
    assert.deepEqual([p.fits.length, p.button.hidden, p.box.style.width], [0, true, undefined]);
    const cols = p.term.cols;
    p.resize({ width: 375, phone: true });
    p.toggle();
    p.resize({ width: 1280, phone: false });
    assert.deepEqual([p.term.cols, p.term.options.fontSize, p.box.style.width, p.box.style.maxHeight, p.button.hidden], [cols, 13, '', '', true]);
  });

  it('a desktop window with room for fewer than 120 columns gets all 200 too, until it is made wider (#4119)', () => {
    const p = page({ width: 700, height: 719, phone: false });
    p.layout();
    assert.deepEqual([p.term.cols, p.term.options.fontSize, p.button.hidden], [200, 13, false]);
    p.toggle();
    assert.equal(p.term.options.fontSize, 8);
    const at = (columns) => Math.ceil(columns * 13 * 0.6 + PADDING + SCROLLBAR);
    p.resize({ width: at(119) });
    assert.ok(p.term.cols >= 200 && !p.button.hidden, `${p.term.cols} columns: the server would widen a window of 119`);
    p.resize({ width: at(121) }); // one more than needed: a part cell measured earlier counts as border
    assert.deepEqual([p.term.cols, p.term.options.fontSize, p.box.style.width, p.button.hidden], [121, 13, '', true]);
    p.resize({ width: at(119) });
    assert.equal(p.button.hidden, false);
    const wide = page({ width: at(120), height: 719, phone: false });
    wide.layout();
    assert.deepEqual([wide.term.cols, wide.button.hidden], [120, true]);
  });

  it('does nothing without a terminal, as for a web-UI session', () => {
    const p = page({ width: 375, height: 647, phone: true });
    p.ctx.current = null;
    assert.doesNotThrow(p.layout);
    assert.equal(p.button.hidden, true);
  });

  it('the size is the one the server gives and restores every window to', () => {
    const tmux = require('../lib/tmux');
    const { ctx } = page({ width: 375, height: 647, phone: true });
    assert.deepEqual(vm.runInContext('[TERMINAL_COLS, TERMINAL_ROWS, TERMINAL_MIN_COLS]', ctx).join(), [tmux.DEFAULT_TMUX_COLS, tmux.DEFAULT_TMUX_ROWS + 1, tmux.MIN_TMUX_COLS].join());
  });

  it('the page lays the terminal out when it is ready and when the page changes size', () => {
    assert.match(liftDeclaration(SESSION_JS, 'function setupTerminal('), /\|\| 'dark', \(\) => applyTerminalLayout\(\)\);/);
    assert.match(SESSION_JS, /window\.addEventListener\('resize', applyTerminalLayout\);/);
  });
});
