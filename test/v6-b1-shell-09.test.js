'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeDocument, makeElement, withIdParsingInnerHTML } = require('./_mini-dom');
const { SRC, loadV6Shell, plain, makeFakeWindow, makeStorage, mountShell, TWO_GROUP_TREE } = require('./helpers/v6-shell');

describe('one top bar in the v6 shell (Rulings A764, A765)', () => {
  const G = loadV6Shell();

  /** A small page with real sibling order: the dashboard bar, and the shell's main and footer. */
  function makePage() {
    const byId = {};
    const node = (tag, id, className) => {
      const classes = new Set(String(className || '').split(/\s+/).filter(Boolean));
      const el = {
        tagName: tag.toUpperCase(), id: id || '', childNodes: [], parentNode: null, open: false, textContent: '', title: '', attrs: {}, listeners: {},
        get className() { return [...classes].join(' '); }, set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
        classList: { contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
        get nextSibling() { const p = el.parentNode; return p ? p.childNodes[p.childNodes.indexOf(el) + 1] || null : null; },
        setAttribute(k, v) { el.attrs[k] = String(v); },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null; },
        removeAttribute(k) { delete el.attrs[k]; },
        addEventListener(t, fn) { (el.listeners[t] = el.listeners[t] || []).push(fn); },
        appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = el; el.childNodes.push(c); return c; },
        insertBefore(c, ref) { if (c.parentNode) c.remove(); c.parentNode = el; el.childNodes.splice(el.childNodes.indexOf(ref), 0, c); return c; },
        prepend(c) { if (c.parentNode) c.remove(); c.parentNode = el; el.childNodes.unshift(c); return c; },
        get firstElementChild() { return el.childNodes[0] || null; },
        // As a browser does, moving a node that holds focus blurs it.
        remove() { const p = el.parentNode; if (p) p.childNodes.splice(p.childNodes.indexOf(el), 1); el.parentNode = null; if (doc.activeElement && el.contains(doc.activeElement)) doc.activeElement = body; },
        contains(other) { for (let n = other; n; n = n.parentNode) if (n === el) return true; return false; },
        focus() { doc.activeElement = el; },
        querySelector(sel) {
          const cls = sel.replace(/^\./, '');
          for (const c of el.childNodes) { if (c.classList.contains(cls)) return c; const d = c.querySelector(sel); if (d) return d; }
          return null;
        }
      };
      if (id) byId[id] = el;
      return el;
    };
    const body = node('body');
    const attached = (el) => { for (let n = el; n; n = n.parentNode) if (n === body) return true; return false; };
    const doc = {
      body, activeElement: null,
      createElement: (tag) => node(tag),
      getElementById: (id) => (byId[id] && attached(byId[id]) ? byId[id] : null),
      querySelector: (sel) => body.querySelector(sel),
      _register: (el) => { if (el.id) byId[el.id] = el; }
    };
    const bar = body.appendChild(node('header', '', 'dash-bar'));
    const brand = bar.appendChild(node('div', '', 'dash-brand'));
    const stats = bar.appendChild(node('div', 'dashStats', 'dash-stats'));
    const actions = bar.appendChild(node('div', '', 'dash-actions'));
    actions.appendChild(node('button', 'v6ViewToggleBtn'));
    const shellRoot = body.appendChild(node('div', 'v6ShellRoot'));
    const drawChat = () => {
      shellRoot.childNodes.slice().forEach((c) => c.remove());
      const main = shellRoot.appendChild(node('main', 'v6ShellMain'));
      const header = main.appendChild(node('header', '', 'v6-chat-header'));
      header.appendChild(node('button', 'v6ChatRename'));
      shellRoot.appendChild(node('footer', '', 'v6-shell-watermark')).appendChild(node('div', 'v6ShellStatusBar', 'v6-shell-status-bar'));
      return header;
    };
    return { doc, bar, brand, stats, actions, drawChat };
  }
  const kids = (el) => el.childNodes.map((c) => c.id || c.className);

  it('docks the chat header into the dashboard bar, before its actions, keeping focus inside it', () => {
    const p = makePage();
    const header = p.drawChat();
    p.doc.getElementById('v6ChatRename').focus();
    G.tcV6TuckAdminControls(p.doc, true);
    assert.deepEqual(kids(p.bar), ['dash-brand', 'v6-chat-header', 'dash-actions']);
    assert.equal(header.parentNode, p.bar);
    assert.equal(p.doc.activeElement, p.doc.getElementById('v6ChatRename'), 'focus stayed in the moved header');
  });

  it('a later drawing replaces the docked header, never leaving two; leaving the shell takes it out', () => {
    const p = makePage();
    p.drawChat();
    G.tcV6TuckAdminControls(p.doc, true);
    const second = p.drawChat();
    G.tcV6TuckAdminControls(p.doc, true);
    assert.equal(kids(p.bar).filter((k) => k === 'v6-chat-header').length, 1);
    assert.equal(p.bar.querySelector('.v6-chat-header'), second);
    G.tcV6TuckAdminControls(p.doc, false);
    assert.equal(p.bar.querySelector('.v6-chat-header'), null);
  });

  it('docks the drawer toggle at the leading edge of the dashboard bar, and a later drawing replaces it rather than doubling it (#3117)', () => {
    const p = makePage();
    const shellRoot = p.doc.getElementById('v6ShellRoot');
    // v6ShellRoot's own markup draws a fresh #v6ShellDrawerToggle each render.
    const drawToggle = () => {
      const t = shellRoot.appendChild(p.doc.createElement('button'));
      t.id = 'v6ShellDrawerToggle';
      t.className = 'btn btn-secondary btn-small v6-shell-drawer-toggle';
      p.doc._register(t);
      return t;
    };
    const first = drawToggle();
    G.tcV6TuckAdminControls(p.doc, true);
    assert.equal(kids(p.bar)[0], 'v6ShellDrawerToggle', 'docked at the leading edge, before .dash-brand');
    assert.equal(first.parentNode, p.bar);
    const second = drawToggle();
    G.tcV6TuckAdminControls(p.doc, true);
    assert.equal(kids(p.bar).filter((k) => k === 'v6ShellDrawerToggle').length, 1, 'never two in .dash-bar at once');
    assert.equal(p.bar.childNodes.find((c) => c.id === 'v6ShellDrawerToggle'), second, 'the stale one was replaced by the freshly drawn one');
    G.tcV6TuckAdminControls(p.doc, false);
    assert.equal(kids(p.bar).filter((k) => k === 'v6ShellDrawerToggle').length, 0, 'leaving the shell takes it out entirely');
  });

  it('moves the CPU/MEM/DISK/UP stats into the footer status bar, and back to their exact place in Classic', () => {
    const p = makePage();
    p.drawChat();
    G.tcV6TuckAdminControls(p.doc, true);
    assert.equal(p.stats.parentNode, p.doc.getElementById('v6ShellStatusBar'));
    assert.ok(!kids(p.bar).includes('dashStats'), 'not shown twice');
    // The footer is a status region; the 30 s refresh must not be announced there.
    assert.equal(p.stats.getAttribute('aria-live'), 'off');
    G.tcV6TuckAdminControls(p.doc, false);
    assert.deepEqual(kids(p.bar), ['dash-brand', 'dashStats', 'dash-actions']);
    assert.equal(p.stats.getAttribute('aria-live'), null, 'back home, as it was');
  });

  it('a shell redraw sends the live stats home first, so the same node survives and moves into the new footer', () => {
    const { doc } = makeDocument([]);
    const bar = doc.createElement('header');
    bar.className = 'dash-bar';
    const stats = doc.createElement('div');
    stats.id = 'dashStats';
    doc._register(stats);
    bar.appendChild(stats);
    doc.body.appendChild(bar);
    doc.querySelector = (sel) => doc.body.querySelector(sel);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    // Where the stats are as the shell hands over to onRender: home in the bar, never left in the
    // footer the redraw just replaced (a browser would have dropped them with it).
    const atHandover = [];
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null,
      onRender: () => { atHandover.push(stats.parentNode); G.tcV6TuckAdminControls(doc, true); } });
    const bar1 = { scope: 'global', metrics: { activeSessions: { value: 1, confidence: 'observed' } } };
    shell.setTelemetry(bar1);
    const footer1 = doc.getElementById('v6ShellStatusBar');
    assert.equal(stats.parentNode, footer1);
    shell.setTelemetry(Object.assign({}, bar1));
    const footer2 = doc.getElementById('v6ShellStatusBar');
    assert.notEqual(footer2, footer1, 'the footer was redrawn');
    assert.equal(doc.getElementById('dashStats'), stats, 'the same live node');
    assert.equal(stats.parentNode, footer2);
    assert.equal(atHandover[atHandover.length - 1], bar, 'the redraw sent the stats home first');
  });

  it('styles the docked header as a segment of the one bar, and the moved stats in the footer', () => {
    const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    // The docked header is outside #v6ShellRoot: the #3063 pills and the shell's tokens are restated for it.
    assert.match(CSS, /\.dash-bar \.v6-chat-header \{\s*--v6-outline: #3d444d;\s*--v6-surface: var\(--card-bg, #0d0d0d\);\s*\}/);
    assert.match(CSS, /\[data-theme="light"\] \.dash-bar \.v6-chat-header \{\s*--v6-outline: #8c959f;\s*\}/);
    assert.match(CSS, /\.dash-bar \.v6-chat-header \.v6-telemetry-chip \{\s*flex-direction: row;/);
    assert.match(CSS, /\.dash-bar \.v6-chat-header \.v6-telemetry-chip\.is-unavailable \{\s*display: none;\s*\}/);
    assert.match(CSS, /\.dash-bar \.v6-chat-header \.v6-telemetry-header \{\s*margin-bottom: 0;/);
    assert.match(CSS, /\.dash-bar \.v6-chat-header \{[^}]*flex: 1 1 auto;[^}]*min-width: 0;[^}]*margin: 0;[^}]*padding: 0;[^}]*border: 0;[^}]*background: transparent;/);
    assert.match(CSS, /\.v6-shell-status-bar \.dash-stats \{[^}]*display: inline-flex;/);
  });
});

describe('the usage meter (#3085, Contract A753-1; grown to 4 engines by #3374)', () => {
  const G = loadV6Shell();
  const windows = (over) => Object.assign({
    resetSchedule: { nextWeeklyResetAt: '2026-11-19T14:00:00.000Z', hoursUntilWeeklyReset: 106.5 },
    byProviderModel: {
      claude: { opus: { fiveHour: { totalTokens: 1000 }, weekly: { totalTokens: 5000 }, sprint: { totalTokens: 700 } }, sonnet: { fiveHour: { totalTokens: 500 }, weekly: { totalTokens: 2500 } } },
      codex: { sol: { fiveHour: { totalTokens: 3e8 }, weekly: { totalTokens: 9.42e8 } } }
    },
    calibration: { claude: { weeklyPct: 40, fiveHourPct: 60 }, codex: null }
  }, over || {});
  const model = (w, sess) => plain(G.tcV6UsageMeterModel(w, sess));

  it('always shows all four engines, summing each one\'s models; a missing engine counts as none', () => {
    const m = model(windows());
    assert.deepEqual(m.engines.map((e) => [e.key, e.label]),
      [['claude', 'Claude'], ['codex', 'Codex'], ['antigravity', 'AGY'], ['grok', 'Grok']]);
    assert.deepEqual(m.engines[0].tokens, { fiveHour: 1500, weekly: 7500, sprint: 700 });
    assert.deepEqual(m.engines[2].tokens, { fiveHour: 0, weekly: 0, sprint: 0 });
    assert.deepEqual(m.engines[3].tokens, { fiveHour: 0, weekly: 0, sprint: 0 });
    assert.equal(m.resetHours, 106.5);
    assert.deepEqual(model(null).engines.map((e) => e.state), ['unknown', 'unknown', 'unknown', 'unknown']);
  });

  it('a session reading that only reports the calibration back is not live; a combined one says so (O-Gate N2)', () => {
    const echoed = model(windows(), { sessions: [{ engine: 'claude', source: 'provider-window', weeklyRemainingPct: 3 }] });
    assert.deepEqual([echoed.engines[0].remainingPct, echoed.engines[0].source, echoed.engines[0].sessions], [40, 'calibrated', 1]);
    const mixed = model(windows(), { sessions: [{ engine: 'claude', source: 'combined', weeklyRemainingPct: 30 },
      { engine: 'codex', source: 'terminal-statusline', weeklyRemainingPct: 50 }] });
    assert.deepEqual(mixed.engines.slice(0, 2).map((e) => [e.remainingPct, e.source]), [[30, 'live and calibrated'], [50, 'live']]);
    assert.equal(model(windows(), { sessions: [{ engine: 'claude', source: 'none', weeklyRemainingPct: 1 }] }).engines[0].source, 'calibrated');
  });

  it('% left is the lowest a live session reports, else the calibration (both REMAINING), else unknown', () => {
    const live = { sessions: [{ engine: 'codex', weeklyRemainingPct: 7 }, { engine: 'codex', fiveHourRemainingPct: 0 }, { engine: 'claude', weeklyRemainingPct: null }] };
    const m = model(windows(), live);
    assert.deepEqual(m.engines.map((e) => [e.remainingPct, e.source, e.sessions]),
      [[40, 'calibrated', 1], [0, 'live', 2], [null, 'none', 0], [null, 'none', 0]]);
    // A live reading wins over a calibration on file, even a more hopeful one.
    const both = model(windows(), { sessions: [{ engine: 'claude', weeklyRemainingPct: 3 }] });
    assert.deepEqual([both.engines[0].remainingPct, both.engines[0].source, both.engines[0].state], [3, 'live', 'critical']);
  });

  it('never mixes a chat session\'s own contextRemainingPct into the engine\'s account-level % left (#3132 Req 2, PRR-B R1 BLOCKING 2a: the #3113 fallback is removed)', () => {
    const w = windows({ calibration: { claude: null, codex: null } });
    // A context-only reading, with no pane/calibration answer, reads unknown — never substituted in.
    const m = model(w, { sessions: [{ engine: 'claude', contextRemainingPct: 18 }, { engine: 'claude', contextRemainingPct: 60 }] });
    assert.deepEqual([m.engines[0].remainingPct, m.engines[0].source], [null, 'none']);
    // A real pane reading is unaffected by a context reading sitting right beside it.
    const both = model(w, { sessions: [{ engine: 'codex', weeklyRemainingPct: 9, contextRemainingPct: 50 }] });
    assert.deepEqual([both.engines[1].remainingPct, both.engines[1].source], [9, 'live']);
    // No pane reading, no calibration, no context: still unknown.
    assert.equal(model(w, { sessions: [{ engine: 'claude' }] }).engines[0].source, 'none');
  });

  it('colours by what is left: above 25 healthy, 25 down to 6 warning, 5 or less critical', () => {
    const at = (pct) => model(windows({ calibration: { claude: { weeklyPct: pct } } })).engines[0].state;
    assert.deepEqual([26, 25, 6, 5, 0].map(at), ['healthy', 'warning', 'warning', 'critical', 'critical']);
  });

  it('draws a pill per engine with its state classes, a fill as wide as what is left, and a summary to screen readers', () => {
    const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows({ calibration: { claude: { weeklyPct: 40 }, codex: { weeklyPct: 20 }, antigravity: { weeklyPct: 3 } } })), { open: false });
    assert.match(html, /<button type="button" id="v6EngineUsageMeter" class="v6-usage-meter" aria-expanded="false" aria-controls="v6EngineUsagePopover"/);
    assert.match(html, /aria-label="Engine usage: Claude 40% left, Codex 20% left, Antigravity 3% left, Grok Build no reading\. Open the breakdown\."/);
    assert.match(html, /<span class="v6-usage-pill is-healthy is-green" data-engine="claude"[^>]*>[\s\S]*?style="width: 40%"[\s\S]*?40% left/);
    assert.match(html, /<span class="v6-usage-pill is-warning is-amber" data-engine="codex"/);
    assert.match(html, /<span class="v6-usage-pill is-critical is-red" data-engine="antigravity"/);
    assert.match(html, /<div id="v6EngineUsagePopover" class="v6-usage-popover" role="dialog" aria-label="Engine usage" hidden>/);
    const none = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), {});
    assert.match(none, /data-engine="codex"[^>]*>[\s\S]*?style="width: 0%"[\s\S]*?942M this week/, 'no % reported: the week\'s tokens');
  });

  it('the breakdown lists 5h, week and sprint tokens, sessions, the reset, and a % left input pair with Set for each engine', () => {
    const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows(), { sessions: [{ engine: 'claude' }] }), { open: true });
    assert.doesNotMatch(html, /v6EngineUsagePopover"[^>]*hidden/);
    assert.match(html, /<p class="v6-usage-reset">Resets in 4d 10h<\/p>/);
    assert.match(html, /<tr data-engine="claude"><th scope="row">Claude<\/th><td>1\.5k<\/td><td>7\.5k<\/td><td>700<\/td><td>1<\/td><td>40%<\/td>/);
    for (const key of ['claude', 'codex', 'antigravity', 'grok']) {
      assert.match(html, new RegExp(`id="v6UsageWeekly-${key}"`));
      assert.match(html, new RegExp(`id="v6UsageFiveHour-${key}"`));
      assert.match(html, new RegExp(`<button type="button" id="v6UsageSave-${key}"`));
    }
  });

  it('escapes a calibration message', () => {
    const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true, status: { kind: 'error', message: 'Codex not set: <img src=x onerror=alert(1)>' } });
    assert.match(html, /<p id="v6EngineUsageStatus" class="v6-usage-status is-error" role="status">Codex not set: &lt;img src=x onerror=alert\(1\)&gt;<\/p>/);
    assert.doesNotMatch(html, /<img src=x/);
  });

  // #3207: a pending calibration/refresh message gets the animated ellipsis
  // treatment, not plain escaped text — an "ok"/"error" message stays plain.
  it('a pending status message renders the animated ellipsis indicator, escaped; ok/error stay plain text', () => {
    const pending = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true, status: { kind: 'pending', message: 'Refreshing usage probe…' } });
    assert.match(pending, /<p id="v6EngineUsageStatus" class="v6-usage-status is-pending" role="status">/);
    assert.match(pending, /<span class="v6-chat-activity-label">Refreshing usage probe<\/span><span class="v6-chat-activity-dots" aria-hidden="true"><\/span>/);
    const ok = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true, status: { kind: 'ok', message: 'Usage probe refreshed.' } });
    assert.match(ok, /<p id="v6EngineUsageStatus" class="v6-usage-status is-ok" role="status">Usage probe refreshed\.<\/p>/);
    assert.doesNotMatch(ok, /v6-chat-activity-dots/);
  });

  it('a pending status message with unsafe characters is still escaped through the ellipsis indicator', () => {
    const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true, status: { kind: 'pending', message: 'Setting auto-refresh to <b>15m</b>…' } });
    assert.doesNotMatch(html, /<b>15m<\/b>/);
    assert.match(html, /Setting auto-refresh to &lt;b&gt;15m&lt;\/b&gt;/);
  });

  // #3209 (UI-006): structured per-engine cards — grouping a provider's
  // probed reading with that SAME engine's local transcript estimate,
  // under one heading, each labelled by which kind of number it is.
  describe('per-engine usage cards (#3209)', () => {
    const probe = {
      claude: { status: 'configured', weeklyRemainingPct: 62, fiveHourRemainingPct: 80, observedAt: '2026-11-22T13:05:00Z' },
      codex: { status: 'not-configured', error: 'no recognizable quota item' },
      antigravity: null,
      grok: null
    };

    it('renders exactly one card per engine, in order, each carrying its own data-engine', () => {
      const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true, probe });
      const cards = html.match(/<div class="v6-usage-engine-card" data-engine="[a-z]+">/g) || [];
      assert.deepEqual(cards, [
        '<div class="v6-usage-engine-card" data-engine="claude">',
        '<div class="v6-usage-engine-card" data-engine="codex">',
        '<div class="v6-usage-engine-card" data-engine="antigravity">',
        '<div class="v6-usage-engine-card" data-engine="grok">'
      ]);
    });

    it('each card carries both a "Provider-reported" and a "Local estimate" labelled section', () => {
      const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true, probe });
      for (const engine of ['claude', 'codex', 'antigravity', 'grok']) {
        const card = new RegExp(`<div class="v6-usage-engine-card" data-engine="${engine}">([\\s\\S]*?)</table></div></div>`).exec(html);
        assert.ok(card, `no card found for ${engine}`);
        assert.match(card[1], /data-kind="provider-probed">\s*<p class="v6-usage-engine-card-kind-label">Provider-reported<\/p>/);
        assert.match(card[1], /data-kind="local-estimate">\s*<p class="v6-usage-engine-card-kind-label">Local estimate \(from transcripts\)<\/p>/);
      }
    });

    it('claude\'s card carries its own probe bars, footnote and manual-calibration inputs together', () => {
      const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true, probe });
      const card = /<div class="v6-usage-engine-card" data-engine="claude">([\s\S]*?)<\/table><\/div><\/div>/.exec(html)[1];
      assert.match(card, /62% left/);
      assert.match(card, /80% left/);
      assert.match(card, /Last probed 2026-11-22 13:05 UTC/);
      assert.match(card, /id="v6UsageWeekly-claude"/);
      assert.match(card, /id="v6UsageSave-claude"/);
    });

    it('codex\'s card surfaces its own probe error inside its own card, not claude\'s or antigravity\'s', () => {
      const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true, probe });
      const claudeCard = /<div class="v6-usage-engine-card" data-engine="claude">([\s\S]*?)<\/table><\/div><\/div>/.exec(html)[1];
      const codexCard = /<div class="v6-usage-engine-card" data-engine="codex">([\s\S]*?)<\/table><\/div><\/div>/.exec(html)[1];
      assert.doesNotMatch(claudeCard, /no recognizable quota item/);
      assert.match(codexCard, /no recognizable quota item/);
    });

    it('the refresh/interval controls are pinned once, above every card, not once per engine', () => {
      const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true, probe, probeInterval: '1h' });
      assert.equal((html.match(/id="v6UsageProbeRefresh"/g) || []).length, 1);
      assert.equal((html.match(/id="v6UsageProbeInterval"/g) || []).length, 1);
      assert.ok(html.indexOf('id="v6UsageProbeRefresh"') < html.indexOf('v6-usage-engine-card'),
        'the controls sit above the first card');
    });
  });

  // #3206/#3209 R3 — delegating to the shared tcV6RenderEngineUsageCardMarkup
  // (Car V6510-W1-D, public/api-helper.js) when it's present on `global`,
  // rather than this file's own fallback card shape.
  describe('per-engine usage card delegation to the shared helper (#3209 R3)', () => {
    /** loadV6Shell, but with fake tcV6* globals pre-set BEFORE the module runs. */
    function loadV6ShellWithSharedHelpers(fakes) {
      const sandbox = { console };
      sandbox.window = sandbox;
      sandbox.globalThis = sandbox;
      Object.assign(sandbox, fakes);
      vm.createContext(sandbox);
      vm.runInContext(SRC, sandbox);
      return sandbox;
    }

    it('calls tcV6RenderEngineUsageCardMarkup with (providerKey, probeReading, tokenEstimate, opts), never a single cardSpec object', () => {
      const calls = [];
      const Gd = loadV6ShellWithSharedHelpers({
        tcV6RenderEngineUsageCardMarkup: (...args) => { calls.push(args); return '<section class="fake-shared-card"></section>'; }
      });
      const windowsFx = { resetSchedule: {}, byProviderModel: {}, calibration: {} };
      const probe = { claude: { status: 'configured', weeklyRemainingPct: 50, fiveHourRemainingPct: 80 }, codex: null, antigravity: null, grok: null };
      Gd.tcV6UsageMeterMarkup(Gd.tcV6UsageMeterModel(windowsFx), { open: true, probe });
      assert.equal(calls.length, 4, 'called once per engine');
      const [providerKey, probeReading, tokenEstimate, opts] = calls[0];
      assert.equal(providerKey, 'claude');
      assert.equal(probeReading, probe.claude);
      assert.deepEqual(plain(tokenEstimate), { fiveHour: 0, weekly: 0, activeSessions: 0 });
      assert.deepEqual(plain(opts), {});
    });

    it('wraps the shared card markup AND still appends the manual-calibration inputs the shared helper has no slot for', () => {
      const Gd = loadV6ShellWithSharedHelpers({
        tcV6RenderEngineUsageCardMarkup: (providerKey) => `<section class="fake-shared-card" data-engine="${providerKey}"></section>`
      });
      const windowsFx = { resetSchedule: {}, byProviderModel: {}, calibration: {} };
      const html = Gd.tcV6UsageMeterMarkup(Gd.tcV6UsageMeterModel(windowsFx), { open: true });
      assert.match(html, /<section class="fake-shared-card" data-engine="claude"><\/section>/, 'the shared helper\'s own markup is used verbatim');
      assert.match(html, /id="v6UsageWeekly-claude"/, 'the manual-calibration input still appears for claude');
      assert.match(html, /id="v6UsageSave-claude"/);
    });

    it('falls back to this file\'s own card markup when the shared helper is not loaded', () => {
      const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows()), { open: true });
      assert.doesNotMatch(html, /fake-shared-card/);
      assert.match(html, /<div class="v6-usage-engine-card" data-engine="claude">/);
    });
  });

  /** A shell with the meter, its calibrate action recorded. */
  function mountMeter(calibrate) {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
    const calls = [];
    shell.setUsageActions({ calibrate: async (...a) => { calls.push(a); return calibrate ? calibrate(...a) : { ok: true }; } });
    shell.setUsage({ windows: windows(), sessions: { sessions: [] } });
    return { shell, doc, root, calls };
  }

  it('renders in the footer even before telemetry, in chat and outside it, and opens in place', () => {
    const m = mountMeter();
    // #3117: the (empty, pre-telemetry) #v6ShellStatusBar now precedes the usage slot.
    assert.match(m.root.innerHTML, /<footer id="v6ShellFooter" class="v6-shell-watermark has-status"><div id="v6ShellStatusBar"[^>]*><\/div><div id="v6EngineUsageSlot" class="v6-usage-slot"><button type="button" id="v6EngineUsageMeter"/);
    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    assert.match(m.doc.getElementById('v6EngineUsageSlot').innerHTML, /aria-expanded="true"/);
    assert.doesNotMatch(m.doc.getElementById('v6EngineUsageSlot').innerHTML, /v6EngineUsagePopover"[^>]*hidden/);
  });

  it('Set records a valid % left through the page\'s action; a bad or empty value says why and calls nothing', async () => {
    const m = mountMeter();
    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    m.doc.getElementById('v6UsageWeekly-codex').value = '150';
    m.doc.getElementById('v6UsageSave-codex').dispatch('click');
    assert.deepEqual(m.calls, []);
    assert.match(m.doc.getElementById('v6EngineUsageSlot').innerHTML, /Codex: enter a weekly or 5-hour % left between 0 and 100\./);
    m.doc.getElementById('v6UsageWeekly-codex').value = '';
    m.doc.getElementById('v6UsageFiveHour-codex').value = '';
    m.doc.getElementById('v6UsageSave-codex').dispatch('click');
    assert.deepEqual(m.calls, []);
    m.doc.getElementById('v6UsageWeekly-antigravity').value = '12';
    m.doc.getElementById('v6UsageFiveHour-antigravity').value = '';
    m.doc.getElementById('v6UsageSave-antigravity').dispatch('click');
    await new Promise((r) => setImmediate(r));
    // The empty 5-hour field is left out (undefined, which JSON shows as null).
    assert.deepEqual(plain(m.calls), [['antigravity', 12, null]]);
    assert.match(m.doc.getElementById('v6EngineUsageSlot').innerHTML, /Antigravity set\./);
  });

  it('a refresh keeps what the operator typed in the breakdown, and their focus; Escape closes it', () => {
    const m = mountMeter();
    // A redraw makes new elements, as a browser's would.
    const slot = withIdParsingInnerHTML(m.doc.getElementById('v6EngineUsageSlot'), m.doc);
    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    m.doc.getElementById('v6UsageWeekly-codex').value = '17';
    m.doc.getElementById('v6UsageFiveHour-codex').focus();
    m.shell.setUsage({ windows: windows(), sessions: { sessions: [] } });
    assert.equal(m.doc.getElementById('v6UsageWeekly-codex').value, '17');
    assert.equal(m.doc.activeElement, m.doc.getElementById('v6UsageFiveHour-codex'));
    // Catch the keydown handler the next redraw gives the breakdown, to send it a real Escape.
    const keydowns = [];
    const realRegister = m.doc._register;
    m.doc._register = (el) => {
      if (el && el.id === 'v6EngineUsagePopover') {
        const add = el.addEventListener;
        el.addEventListener = (type, fn) => { if (type === 'keydown') keydowns.push(fn); return add.call(el, type, fn); };
      }
      return realRegister(el);
    };
    m.shell.setUsage({ windows: windows(), sessions: { sessions: [] } });
    assert.ok(keydowns.length >= 1);
    keydowns[keydowns.length - 1]({ key: 'Enter' });
    assert.match(slot.innerHTML, /aria-expanded="true"/, 'another key closes nothing');
    keydowns[keydowns.length - 1]({ key: 'Escape' });
    assert.match(slot.innerHTML, /aria-expanded="false"/);
    assert.equal(m.doc.activeElement, m.doc.getElementById('v6EngineUsageMeter'), 'focus goes back to the meter');
  });

  it('a refused calibration shows the server\'s reason', async () => {
    const m = mountMeter(() => ({ ok: false, error: 'Only the Operator or the Project Master may calibrate usage windows.' }));
    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    m.doc.getElementById('v6UsageWeekly-claude').value = '50';
    m.doc.getElementById('v6UsageSave-claude').dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.match(m.doc.getElementById('v6EngineUsageSlot').innerHTML, /Claude not set: Only the Operator or the Project Master may calibrate usage windows\./);
  });

  it('the controller loads the meter on a route, posts a calibration with the operator proof, and refreshes every 15 chat reads, or at the next one while the logs are still being read', async () => {
    let complete = true;
    const calls = [];
    const mutations = [];
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell,
      operatorHeaders: async () => ({ 'Content-Type': 'application/json', 'X-TC-Open-Token': 'tok' }),
      api: async (url, init) => {
        calls.push(url);
        // Restated by the cumulative review: the calibration carries the operator proof itself
        // (the page's apiMutate adds it to one config call only).
        if (url === '/api/usage/calibrate') { mutations.push({ url, method: init.method, headers: init.headers, body: JSON.parse(init.body) }); return { calibration: {} }; }
        if (url === '/api/projects') return { projects: [{ id: 12, name: 'P', engine: { id: 'claude' } }] };
        if (/\/status$/.test(url)) return { active: true, sessionId: 1 };
        if (url === '/api/usage/windows') return { ...windows(), complete };
        if (url === '/api/usage/sessions') return { sessions: [] };
        if (/conversation\/events/.test(url)) return { events: [] };
        return null;
      },
      apiMutate: async () => { throw new Error('the calibration must not go through apiMutate'); },
      storage: null, setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {} });
    const timers = [];
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null, onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    for (let i = 0; i < 3; i++) { while (pending.length) await pending.shift(); await new Promise((r) => setImmediate(r)); }
    assert.ok(calls.includes('/api/usage/windows') && calls.includes('/api/usage/sessions'));
    assert.match(root.innerHTML, /id="v6EngineUsageMeter"/);
    doc.getElementById('v6EngineUsageMeter').dispatch('click');
    doc.getElementById('v6UsageWeekly-codex').value = '0';
    doc.getElementById('v6UsageFiveHour-codex').value = '5';
    doc.getElementById('v6UsageSave-codex').dispatch('click');
    const loadsBefore = calls.filter((c) => c === '/api/usage/windows').length;
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(plain(mutations), [{ url: '/api/usage/calibrate', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TC-Open-Token': 'tok' }, body: { provider: 'codex', weeklyPct: 0, fiveHourPct: 5 } }]);
    assert.equal(calls.filter((c) => c === '/api/usage/windows').length, loadsBefore + 1, 'the meter reloads after a calibration');
    const before = calls.filter((c) => c === '/api/usage/windows').length;
    const poll = timers[timers.length - 1];
    for (let i = 0; i < 14; i++) await poll();
    assert.equal(calls.filter((c) => c === '/api/usage/windows').length, before, 'not before the 15th read');
    complete = false; // #4044: the server has not read all of the logs yet
    for (const [loads, next] of [[1, false], [2, true], [3, true], [3, true]]) {
      await poll();
      await new Promise((r) => setImmediate(r));
      assert.equal(calls.filter((c) => c === '/api/usage/windows').length, before + loads);
      complete = next;
    }
  });

  it('styles the thresholds: green, amber, red and pulsing (not under reduced motion)', () => {
    const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(CSS, /\.v6-usage-pill\.is-green \.v6-usage-fill \{\s*background: #2ea043;/);
    assert.match(CSS, /\.v6-usage-pill\.is-amber \.v6-usage-fill \{\s*background: #d4a72c;/);
    assert.match(CSS, /\.v6-usage-pill\.is-red \.v6-usage-fill \{\s*background: #f85149;/);
    assert.match(CSS, /\.v6-usage-pill\.is-critical \{\s*animation: v6-usage-pulse/);
    assert.match(CSS, /@media \(prefers-reduced-motion: reduce\) \{\s*\.v6-usage-pill\.is-critical \{\s*animation: none;/);
  });
});

describe('tcV6EllipsisLoadingMarkup — context-specific animated loading indicator (#3207)', () => {
  const G = loadV6Shell();
  const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

  it('renders a label span (announced) and a CSS-animated dots span (hidden from assistive tech)', () => {
    const html = G.tcV6EllipsisLoadingMarkup('Loading chat');
    assert.match(html, /^<span class="v6-loading-indicator" data-ellipsis-loading="true"><span class="v6-chat-activity-label">Loading chat<\/span><span class="v6-chat-activity-dots" aria-hidden="true"><\/span><\/span>$/);
  });

  it('strips a trailing "..."/"…" from the label so the animated dots are never doubled', () => {
    for (const label of ['Connecting...', 'Connecting..', 'Connecting.', 'Connecting…', 'Connecting']) {
      const html = G.tcV6EllipsisLoadingMarkup(label);
      assert.match(html, /v6-chat-activity-label">Connecting</, label);
    }
  });

  it('falls back to "Loading" for an empty, null or non-string label', () => {
    for (const label of ['', null, undefined, '...']) {
      assert.match(G.tcV6EllipsisLoadingMarkup(label), /v6-chat-activity-label">Loading</, String(label));
    }
  });

  it('escapes the label', () => {
    const html = G.tcV6EllipsisLoadingMarkup('<img src=x onerror=alert(1)>');
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  it('accepts an extra class for the caller\'s own layout', () => {
    const html = G.tcV6EllipsisLoadingMarkup('Loading', 'my-extra-class');
    assert.match(html, /class="v6-loading-indicator my-extra-class"/);
  });

  it('reuses the existing chat-activity dots animation and reduced-motion override — no new CSS', () => {
    assert.match(CSS, /\.v6-chat-activity-dots::after \{[\s\S]*?animation: v6-chat-dots 1\.2s steps\(4, end\) infinite;/);
    assert.match(CSS, /@media \(prefers-reduced-motion: reduce\) \{\s*\.v6-chat-activity-dots::after \{ animation: none; width: auto; \}/);
  });

  // #3206/#3209 R3: delegates to the shared tcV6AnimatedEllipsisMarkup
  // (Car V6510-W1-D, public/api-helper.js) when present on `global`.
  it('delegates to the shared tcV6AnimatedEllipsisMarkup when it is loaded, stripping trailing dots first the same way', () => {
    const calls = [];
    const sandbox = { console };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.tcV6AnimatedEllipsisMarkup = (label) => { calls.push(label); return `<span class="fake-shared-ellipsis">${label}</span>`; };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    const html = sandbox.tcV6EllipsisLoadingMarkup('Loading chat...');
    assert.deepEqual(calls, ['Loading chat'], 'trailing dots stripped before handing the label to the shared helper');
    assert.equal(html, '<span class="fake-shared-ellipsis">Loading chat</span>');
  });

  it('falls back to its own markup when the shared helper is not loaded', () => {
    assert.equal(typeof G.tcV6AnimatedEllipsisMarkup, 'undefined', 'the shared helper really is absent in this sandbox');
    const html = G.tcV6EllipsisLoadingMarkup('Loading chat');
    assert.doesNotMatch(html, /fake-shared-ellipsis/);
  });
});

describe('wireEllipsisLoaders — binding the shared animated-ellipsis controller (#3206/#3209 R4)', () => {
  /** loadV6Shell, but with fake tcV6* globals pre-set BEFORE the module runs. */
  function loadV6ShellWithSharedHelpers(fakes) {
    const sandbox = { console };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    Object.assign(sandbox, fakes);
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    return sandbox;
  }

  /** A fake tcV6AnimatedEllipsisMarkup that carries data-v6-loading-stem, same as the real helper. */
  function fakeAnimatedEllipsisMarkup(label) {
    return `<span class="v6-loading-indicator" data-v6-loading-stem="${label}" data-v6-loading-state="loading">${label}</span>`;
  }

  /**
   * withIdParsingInnerHTML, extended to ALSO build a real, class-and-
   * attribute-queryable child node for each `.v6-loading-indicator` the
   * rendered markup string contains. The shared stub's own `innerHTML`
   * setter only ever recognizes `id="..."` markers (all production code
   * elsewhere needs) — `wireEllipsisLoaders` is the first thing here that
   * finds an element by CLASS instead, so this test file extends it
   * locally rather than widening the shared stub for one caller.
   */
  function withEllipsisParsingInnerHTML(el, doc) {
    withIdParsingInnerHTML(el, doc);
    const idDescriptor = Object.getOwnPropertyDescriptor(el, 'innerHTML');
    Object.defineProperty(el, 'innerHTML', {
      configurable: true,
      get: idDescriptor.get,
      set(v) {
        idDescriptor.set.call(el, v);
        const re = /<span class="v6-loading-indicator" data-v6-loading-stem="([^"]*)"[^>]*>/g;
        let m;
        while ((m = re.exec(String(v))) !== null) {
          const node = makeElement('span', doc);
          node.className = 'v6-loading-indicator';
          node.setAttribute('data-v6-loading-stem', m[1]);
          el.appendChild(node);
        }
      }
    });
    return el;
  }

  function mountWithFakeController() {
    const calls = [];
    const Gd = loadV6ShellWithSharedHelpers({
      tcV6AnimatedEllipsisMarkup: fakeAnimatedEllipsisMarkup,
      tcV6CreateAnimatedEllipsisController: (opts) => {
        const stopped = { value: false };
        calls.push({ opts, stopped });
        return { setLabel() {}, stop() { stopped.value = true; }, fail() {} };
      }
    });
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withEllipsisParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/projects/tc-lane');
    const shell = Gd.tcCreateV6Shell(doc, { root, window: win, storage: null });
    // #3206/#3209 R5: setWorkspacePanel() sets #v6WorkspacePanel's OWN
    // innerHTML directly, never root's — withIdParsingInnerHTML only ever
    // makes the FIRST id it sees a real child of root (everything else is
    // a floating, doc-registered node with no parentNode at all), so
    // #v6WorkspacePanel needs the SAME extended parsing, and a real place
    // in root's tree, for wireEllipsisLoaders's root.querySelectorAll scan
    // to ever find anything rendered through this path.
    const panel = doc.getElementById('v6WorkspacePanel');
    if (panel) {
      withEllipsisParsingInnerHTML(panel, doc);
      root.appendChild(panel);
    }
    return { shell, doc, root, calls };
  }

  it('binds a controller to a mounted shared-helper ellipsis indicator', () => {
    const { shell, calls } = mountWithFakeController();
    shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.equal(calls.length, 1, 'exactly one controller bound for the one mounted indicator');
    assert.equal(calls[0].opts.label, 'Loading chat');
    assert.equal(calls[0].stopped.value, false);
  });

  it('stops the PREVIOUS render\'s controller before binding a new one on re-render', () => {
    const { shell, calls } = mountWithFakeController();
    shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].stopped.value, false);
    shell.setDetail({ kind: 'loading', label: 'Loading settings' });
    assert.equal(calls[0].stopped.value, true, 'the first render\'s controller is stopped once the DOM it ticked against is replaced');
    assert.equal(calls.length, 2, 'a second controller is bound for the new render');
    assert.equal(calls[1].opts.label, 'Loading settings');
    assert.equal(calls[1].stopped.value, false);
  });

  it('stops every bound controller once the route no longer shows any ellipsis indicator at all', () => {
    const { shell, calls } = mountWithFakeController();
    shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.equal(calls.length, 1);
    shell.setDetail(null);
    assert.equal(calls[0].stopped.value, true, 'no ellipsis indicator remains, so the stale controller must still be stopped');
    assert.equal(calls.length, 1, 'nothing new to bind — no indicator is mounted');
  });

  // #3206/#3209 R5 — setWorkspacePanel() is a PARTIAL render (only
  // #v6WorkspacePanel's own innerHTML) outside the full render()/
  // wireControls() cycle wireEllipsisLoaders is otherwise only called
  // from; fleet plan / bundled-template loading states render through
  // THIS path, so a controller bound to the panel's previous content
  // must be stopped, and a freshly-rendered one bound, here too.
  it('setWorkspacePanel() stops the previous panel\'s controller and binds a fresh one for the new content', () => {
    const { shell, calls } = mountWithFakeController();
    shell.setWorkspaceMode('sprint');
    shell.setWorkspacePanel('sprint', fakeAnimatedEllipsisMarkup('Loading plan'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.label, 'Loading plan');
    assert.equal(calls[0].stopped.value, false);

    shell.setWorkspacePanel('sprint', fakeAnimatedEllipsisMarkup('Loading bundled templates'));
    assert.equal(calls[0].stopped.value, true, 'the previous panel content\'s controller must be stopped before the replace');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].opts.label, 'Loading bundled templates');
    assert.equal(calls[1].stopped.value, false);
  });

  it('destroy() stops every bound controller so none survives shell teardown', () => {
    const { shell, calls } = mountWithFakeController();
    shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].stopped.value, false);
    shell.destroy();
    assert.equal(calls[0].stopped.value, true, 'no controller may keep ticking past shell teardown');
  });

  it('never attempts to bind when the shared controller helper is not loaded', () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/projects/tc-lane');
    const shell = loadV6Shell().tcCreateV6Shell(doc, { root, window: win, storage: null });
    // No crash, and this file's own CSS-driven fallback markup renders instead.
    shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.match(root.innerHTML, /v6-chat-activity-dots/);
  });
});

describe('#3207 call sites — loadRouteDetail/handleRoute pass a context label for the loading detail state', () => {
  it('the chat route sets { kind: "loading", label: "Loading chat" } before loadConversation', () => {
    assert.match(SRC, /shell\.setDetail\(\{ kind: 'loading', label: 'Loading chat' \}\);\s*\n\s*await loadConversation\(/);
  });

  it('the settings route sets { kind: "loading", label: "Loading settings" } before loadSettings', () => {
    // #3206: setDetail still fires synchronously, immediately — loadSettings
    // itself now waits on `freshLoad` (the background projects/health
    // refresh) first, so the loading label is not literally the next line,
    // but it is still set before anything else in the settings branch.
    assert.match(SRC, /shell\.setDetail\(\{ kind: 'loading', label: 'Loading settings' \}\);\s*\n\s*await freshLoad;\s*\n\s*if \(mine !== seq\) return;\s*\n\s*await loadSettings\(/);
  });

  it('detailMarkup falls back to plain "Loading" when no label is given', () => {
    assert.match(SRC, /detail\.kind === 'loading'\) return `<p class="v6-detail-loading" role="status">\$\{v6EllipsisLoadingMarkup\(detail\.label \|\| 'Loading'\)\}<\/p>`;/);
  });
});

describe('#3345 (#3325 fast-follow): project/fleet-scoped workspace panel reads', () => {
  it('loadWorkspacePanel appends ?projectId= (and &groupId= when present) to the sprint-waves/sprint-reports read', () => {
    const fn = SRC.slice(SRC.indexOf('async function loadWorkspacePanel('), SRC.indexOf('\n    }\n\n    /**\n     * POST to a train launch'));
    assert.match(fn, /const activeProject = \(current && current\.project\)\s*\n\s*\|\| \(sh0 && projects \? resolveRouteProject\(route0, projects, delegates\(\)\) : null\);/);
    assert.match(fn, /encodeURIComponent\(activeProject\.id\)/);
    // #3465: the active fleet's resolved group id goes first.
    assert.match(fn, /const scopeGroupId = activeProject \? workspaceScopeGroupId\(route0, activeProject\) : null;/);
    assert.match(fn, /scopeGroupId \? `&groupId=\$\{encodeURIComponent\(scopeGroupId\)\}` : ''/);
    assert.match(fn, /\(mode === 'kaizen' \|\| mode === 'reports' \? '\/api\/sprint-reports\/current' : '\/api\/sprint-waves'\) \+ scopeQuery/);
  });

  it('loadWorkspacePanel (#3355) falls back to resolving the project from the current ROUTE when `current` has not resolved yet, and defers an unscoped read on a project/fleet/conversation route until it has', () => {
    const fn = SRC.slice(SRC.indexOf('async function loadWorkspacePanel('), SRC.indexOf('\n    }\n\n    /**\n     * POST to a train launch'));
    assert.match(fn, /const route0 = sh0 && typeof sh0\.getRoute === 'function' \? sh0\.getRoute\(\) : null;/);
    assert.match(fn, /const routeNamesProject = Boolean\(route0\s*&& \(route0\.view === 'project' \|\| route0\.view === 'fleet' \|\| route0\.view === 'conversation'\)\);/);
    // #3730: still waits while projects have not loaded; once they have, an
    // unresolvable route ends in a neutral state on every tab, never an
    // unscoped read. Behaviour: test/v6-ssot-workspace-tab.test.js.
    assert.match(fn, /if \(!activeProject && routeNamesProject\) \{\s*if \(!projects\) return;/);
  });

  it('loadWorkspacePanel (#3355) stamps and checks a PER-MODE generation counter so a stale response from a superseded call for the SAME mode is dropped, without one mode (e.g. charter) superseding an unrelated in-flight call for another (e.g. sprint)', () => {
    assert.match(SRC, /const workspacePanelGenByMode = new Map\(\);/);
    const fn = SRC.slice(SRC.indexOf('async function loadWorkspacePanel('), SRC.indexOf('\n    }\n\n    /**\n     * POST to a train launch'));
    assert.match(fn, /const gen = \(workspacePanelGenByMode\.get\(mode\) \|\| 0\) \+ 1;\s*\n\s*workspacePanelGenByMode\.set\(mode, gen\);/);
    assert.match(fn, /if \(gen !== workspacePanelGenByMode\.get\(mode\)\) return;/);
  });

  it('loadWorkspacePanel appends no query string at all when no project is active, unchanged from before #3345', () => {
    const fn = SRC.slice(SRC.indexOf('async function loadWorkspacePanel('), SRC.indexOf('\n    }\n\n    /**\n     * POST to a train launch'));
    assert.match(fn, /const scopeQuery = activeProject\s*\n\s*\? `\?projectId=/);
    // The ternary's else-branch -- confirms a null activeProject produces ''.
    assert.match(fn, /: '';/);
  });

  it('loadConversation calls refreshOpenWorkspacePanel right after setting `current` to the newly-active project', () => {
    assert.match(SRC,
      /current = \{ project, sessionId, launchId: \(status && status\.launchId\) \|\| null, ctx, mine, view: null \};\s*\n[\s\S]{0,800}?refreshOpenWorkspacePanel\(mine\);/);
  });

  it('refreshOpenWorkspacePanel only re-loads for an OPEN data-mode panel (sprint/charter/kaizen/docs), never chat/wizard, and respects the mine/seq staleness guard', () => {
    const fn = SRC.slice(SRC.indexOf('function refreshOpenWorkspacePanel('), SRC.indexOf('\n    /**\n     * POST to a train launch'));
    assert.match(fn, /if \(mine !== seq\) return;/);
    assert.match(fn, /sh && typeof sh\.getWorkspaceMode === 'function' \? sh\.getWorkspaceMode\(\) : null/);
    assert.match(fn, /if \(mode === 'sprint' \|\| mode === 'charter' \|\| mode === 'roadmap' \|\| mode === 'reports' \|\| mode === 'kaizen' \|\| mode === 'docs'\) loadWorkspacePanel\(mode\);/);
  });

  // #3345's own project/fleet-scoped sprint/kaizen reads turned the
  // pre-existing charter-only staleness guard into a real cross-project
  // paint risk for sprint/kaizen too -- an operator switching projects
  // while either read was still in flight had nothing to stop the OLD
  // project's data from painting over the panel.
  it('loadWorkspacePanel drops a stale read for EVERY data mode (sprint/charter/kaizen), not just charter, if the active project changed during the awaits', () => {
    const fn = SRC.slice(SRC.indexOf('async function loadWorkspacePanel('), SRC.indexOf('\n    }\n\n    /**\n     * POST to a train launch'));
    // The guard now keys off `activeProject` (captured before this
    // function's very first await), not the charter-only `project`.
    assert.match(fn,
      /if \(activeProject && !\(current && current\.project && String\(current\.project\.id\) === String\(activeProject\.id\)\)\) return;/);
    // And the charter-only `project` variable must NOT still be the one
    // guarding this -- confirms the fix replaced it rather than merely
    // adding a second, redundant check beside the old one.
    assert.doesNotMatch(fn,
      /if \(project && !\(current && current\.project && String\(current\.project\.id\) === String\(project\.id\)\)\) return;/);
  });

  it('a project-route switch clears the cached sprint/kaizen panels too, not just charter\'s', () => {
    const idx = SRC.indexOf("workspaceMode = 'chat';\n        // Every data-mode panel belongs to the project that was open");
    assert.ok(idx > -1, 'could not find the route-switch cache-clear block');
    const block = SRC.slice(idx, SRC.indexOf('\n      }', idx));
    assert.match(block, /workspacePanels\.delete\('charter'\);/);
    assert.match(block, /workspacePanels\.delete\('sprint'\);/);
    assert.match(block, /workspacePanels\.delete\('kaizen'\);/);
  });

  // #3355 deliverable 1, end-to-end: a workspace-tab click reaching
  // `loadWorkspacePanel` while `handleRoute`'s own cold-start
  // `loadProjects()` is still in flight previously fired an UNSCOPED
  // `/api/sprint-waves` read -- `current.project` is only set once
  // `loadRouteDetail`/`loadConversation` resolves, well after
  // `setWorkspaceLoader` is wired on the very FIRST `handleRoute` call.
  it('a workspace-tab click while projects are still loading never fires an unscoped read, then scopes correctly once the route resolves', async () => {
    // A minimal stub shell exposing exactly what `handleRoute`/
    // `loadWorkspacePanel` touch (`setWorkspaceLoader`, `getRoute`,
    // `setWorkspacePanel`, and the handful of other setters `handleRoute`
    // calls along the way) -- same pattern the "adds the sprint UI
    // script..." test above already uses, chosen over the real
    // `tcCreateV6Shell` because driving THIS race through the real DOM
    // would need the sprint tab button to exist at the exact moment
    // `loadProjects()` is still unresolved, which the real shell does not
    // guarantee render-order-wise.
    let releaseProjects;
    const projectsPromise = new Promise((resolve) => { releaseProjects = resolve; });
    const rows = [{ id: 7, name: 'TC-Lane-X', engine: { id: 'claude' } }];
    const calls = [];
    const api = async (url) => {
      calls.push(url);
      if (url === '/api/projects') { await projectsPromise; return { projects: rows }; }
      if (url === '/api/v6/fleet-templates') return { templates: [] };
      const st = /^\/api\/sessions\/([^/]+)\/status$/.exec(url);
      if (st) return { active: false };
      if (/conversation\/events/.test(url)) return { events: [] };
      if (url.startsWith('/api/sprint-waves')) return { ok: true, waves: [] };
      return null;
    };
    const G = loadV6Shell();
    const route = { view: 'conversation', resourceId: '7' };
    let loader = null;
    let openMode = null; // mirrors the real shell's own current workspace tab
    const shell = {
      setWorkspaceLoader: (fn) => { loader = fn; },
      setWorkspaceActions: () => {},
      setWorkspacePanel: () => {},
      getRoute: () => route,
      setProjects: () => {}, setEngineHealth: () => {}, setTelemetry: () => {}, setTemplates: () => {},
      setDetail: () => {}, setAttestation: () => {}, setLive: () => {}, setTree: () => {},
      getWorkspaceMode: () => openMode
    };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null,
      setInterval: () => 0, clearInterval: () => {} });
    const first = live.handleRoute(route);
    // The cold start's `loadProjects()` is now in flight, unresolved --
    // simulate an operator clicking the Sprint & Cars tab before it settles.
    await new Promise((r) => setImmediate(r));
    assert.equal(typeof loader, 'function', 'setWorkspaceLoader must have been wired before loadProjects resolves');
    openMode = 'sprint';
    loader('sprint');
    await new Promise((r) => setImmediate(r));
    assert.ok(!calls.some((u) => u.startsWith('/api/sprint-waves')), 'no unscoped read fired while the route\'s project was still unresolved');
    releaseProjects();
    await first;
    await new Promise((r) => setImmediate(r));
    assert.ok(calls.some((u) => u === '/api/sprint-waves?projectId=7'), `expected a scoped read once resolved, got ${JSON.stringify(calls)}`);
  });
});

describe('Car V651-W2-B: drag-resizable sidebar width, composer/stream height persistence, and chatDrafts pruning (#3133)', () => {
  const G = loadV6Shell();

  it('clampSidebarWidth clamps to [180, 480], defaulting an unreadable value', () => {
    assert.equal(G.tcV6ClampSidebarWidth(260), 260);
    assert.equal(G.tcV6ClampSidebarWidth(100), 180, 'below the floor');
    assert.equal(G.tcV6ClampSidebarWidth(900), 480, 'above the ceiling');
    assert.equal(G.tcV6ClampSidebarWidth(NaN), 260);
    assert.equal(G.tcV6ClampSidebarWidth('not a number'), 260);
    assert.equal(G.tcV6ClampSidebarWidth(undefined), 260);
  });

  it('pruneStaleChatDrafts drops any entry over 2KB, keeps the rest, and is pure', () => {
    const small = 'a short draft';
    const big = 'x'.repeat(2049);
    const exactly2k = 'x'.repeat(2048);
    const drafts = { 1: small, 2: big, 3: exactly2k, 4: 42 };
    assert.deepEqual(plain(G.tcV6PruneStaleChatDrafts(drafts)), { 1: small, 3: exactly2k });
    assert.deepEqual(drafts, { 1: small, 2: big, 3: exactly2k, 4: 42 }, 'the input is never mutated');
    assert.deepEqual(plain(G.tcV6PruneStaleChatDrafts({})), {});
    assert.deepEqual(plain(G.tcV6PruneStaleChatDrafts(null)), {}, 'a missing map prunes to empty, never throws');
    assert.deepEqual(plain(G.tcV6PruneStaleChatDrafts({ 1: big }, 4096)), { 1: big }, 'a caller-given threshold is honored');
  });

  it('a drag-resizable handle renders beside the fleet tree, reflecting the persisted width, and disappears while collapsed', () => {
    const storage = makeStorage({ tc_v6_sidebar_width: '340' });
    const { root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage });
    assert.match(root.innerHTML, /id="v6SidebarResizeHandle" class="v6-sidebar-resize-handle" role="separator" aria-orientation="vertical" aria-label="Resize Fleet sidebar" aria-valuenow="340" aria-valuemin="180" aria-valuemax="480"/);
    shell.toggleSidebar(true);
    assert.doesNotMatch(root.innerHTML, /v6SidebarResizeHandle/, 'no drag handle for a column that is not shown');
  });

  it('an unreadable stored width falls back to the 260px CSS default, not NaN or a crash', () => {
    const storage = makeStorage({ tc_v6_sidebar_width: '"not a number"' });
    const { root } = mountShell({ tree: TWO_GROUP_TREE, storage });
    assert.match(root.innerHTML, /aria-valuenow="260"/);
  });

  it('a composer draft is persisted as it is typed, pruned if oversized, seeded back on the next mount, and cleared on send', async () => {
    const storage = makeStorage();
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 42, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [] } } });
    const input = doc.getElementById('v6ChatInput');
    input.value = 'an in-progress message';
    input.dispatch('input');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_chat_drafts), { 42: 'an in-progress message' });
    // A second mount against the SAME storage restores the draft.
    const again = mountShell({ tree: TWO_GROUP_TREE, storage });
    again.shell.setDetail({ kind: 'conversation', view: { project: { id: 42, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [] } } });
    assert.match(again.root.innerHTML, /an in-progress message/);
    // beginSend (a send going out) clears and re-persists it.
    shell.beginSend(42, 'an in-progress message', 'send-1');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_chat_drafts), {});
  });

  it('an oversized leftover draft already on disk is dropped on the next mount, not resurrected', () => {
    const big = 'x'.repeat(5000);
    const storage = makeStorage({ tc_v6_chat_drafts: JSON.stringify({ 42: big, 7: 'kept' }) });
    const { root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 42, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [] } } });
    assert.doesNotMatch(root.innerHTML, /xxxx/, 'the oversized draft never resurfaces in the composer');
    shell.setDetail({ kind: 'conversation', view: { project: { id: 7, name: 'Q' }, sessionId: 3, events: [],
      chat: { status: 'active', members: [] } } });
    assert.match(root.innerHTML, /kept/, 'a small draft is unaffected');
  });
});

describe('Car V651-W2-B: footer telemetry dividers (#3132)', () => {
  const G = loadV6Shell();
  it('a "|" divider separates each footer telemetry chip, hidden from assistive tech', () => {
    const bar = { metrics: { activeSessions: { value: 3, confidence: 'high' }, health: { value: 'ok', confidence: 'high' }, versionDrift: { value: 'v6.5.1', confidence: 'high' } } };
    const html = G.tcV6WatermarkFooterMarkup(true, bar, '');
    const dividers = html.match(/<span class="v6-telemetry-divider" aria-hidden="true">\|<\/span>/g) || [];
    assert.equal(dividers.length, 2, 'two dividers between three chips');
    assert.ok(html.indexOf('v6-telemetry-chip') < html.indexOf('v6-telemetry-divider'), 'a divider sits between chips, not before the first');
  });
});

describe('Car V651-W2-B: the automated CLI usage probe\'s own UI (#3132)', () => {
  const G = loadV6Shell();

  it('a configured provider gets a rich progress bar for week and 5h, plus its real external account-usage link', () => {
    const html = G.tcV6UsageProbeMarkup({
      claude: { status: 'configured', weeklyRemainingPct: 62, fiveHourRemainingPct: 80 },
      codex: null,
      antigravity: null
    }, '30m');
    assert.match(html, /<li class="v6-usage-probe-row" data-engine="claude">/);
    assert.match(html, /<span class="v6-usage-probe-bar-value">62% left<\/span>/);
    assert.match(html, /<span class="v6-usage-probe-bar-value">80% left<\/span>/);
    assert.match(html, /<a class="v6-usage-account-link" href="https:\/\/claude\.ai\/settings\/usage" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">↗ Account Usage<\/a>/);
  });

  it('honestly badges a CLI that is not present or not configured, never a silent blank', () => {
    const html = G.tcV6UsageProbeMarkup({
      claude: { status: 'not-present', error: 'claude: command not found' },
      codex: { status: 'not-configured', error: 'no recognizable quota item' },
      antigravity: null
    }, 'manual');
    assert.match(html, /data-engine="claude"><span class="v6-usage-probe-name">Claude<\/span><span class="v6-usage-probe-badge is-not-present">Not present<\/span>/);
    assert.match(html, /data-engine="codex"><span class="v6-usage-probe-name">Codex<\/span><span class="v6-usage-probe-badge is-not-configured">Not configured<\/span>/);
    assert.match(html, /data-engine="antigravity"><span class="v6-usage-probe-name">Antigravity<\/span><span class="v6-usage-probe-badge is-unknown">Not probed yet<\/span>/);
    assert.match(html, /href="https:\/\/chatgpt\.com\/codex\/settings\/usage"/);
    assert.match(html, /href="https:\/\/antigravity\.google\/"/);
    // #3208: a partial-failure row must surface ITS OWN error text, not a
    // bare badge with no context.
    assert.match(html, /is-not-present">Not present<\/span><span class="v6-usage-probe-footnote">claude: command not found<\/span>/);
    assert.match(html, /is-not-configured">Not configured<\/span><span class="v6-usage-probe-footnote">no recognizable quota item<\/span>/);
  });

  // #3208: tcV6UsageProbeFootnote — the per-provider "last probed" timestamp
  // and non-fatal note/error lib/usage-windows.js#_probeResult always
  // carries, surfaced instead of silently dropped.
  it('tcV6UsageProbeFootnote renders the last-probed timestamp and any note, escaped; nothing for a null result', () => {
    assert.equal(G.tcV6UsageProbeFootnote(null), '');
    assert.equal(G.tcV6UsageProbeFootnote({ observedAt: null, error: null }), '', 'nothing to show');
    assert.equal(
      G.tcV6UsageProbeFootnote({ observedAt: '2026-11-22T13:05:00Z', error: null }),
      '<span class="v6-usage-probe-footnote">Last probed 2026-11-22 13:05 UTC</span>'
    );
    assert.equal(
      G.tcV6UsageProbeFootnote({ observedAt: '2026-11-22T13:05:00Z', error: 'parsed but empty' }),
      '<span class="v6-usage-probe-footnote">Last probed 2026-11-22 13:05 UTC · parsed but empty</span>'
    );
    assert.doesNotMatch(G.tcV6UsageProbeFootnote({ observedAt: null, error: '<b>unsafe</b>' }), /<b>unsafe<\/b>/);
    assert.match(G.tcV6UsageProbeFootnote({ observedAt: null, error: '<b>unsafe</b>' }), /&lt;b&gt;unsafe&lt;\/b&gt;/);
  });

  it('a configured provider\'s row also carries its own last-probed footnote', () => {
    const html = G.tcV6UsageProbeMarkup({
      claude: { status: 'configured', weeklyRemainingPct: 62, fiveHourRemainingPct: 80, observedAt: '2026-11-22T13:05:00Z' },
      codex: null, antigravity: null
    }, '30m');
    assert.match(html, /Last probed 2026-11-22 13:05 UTC/);
  });

  it('the refresh-cadence selector offers 15m/30m/1h/Manual, with the current one selected', () => {
    const html = G.tcV6UsageProbeMarkup({}, '1h');
    assert.match(html, /<select id="v6UsageProbeInterval" class="filter-input"><option value="15m">15m<\/option><option value="30m">30m<\/option><option value="1h" selected>1h<\/option><option value="manual">Manual<\/option><\/select>/);
    assert.match(html, /<button type="button" id="v6UsageProbeRefresh" class="btn btn-secondary btn-small">↻ Refresh now<\/button>/);
    assert.match(G.tcV6UsageProbeMarkup({}), /value="30m" selected/, 'defaults to 30m with no interval given');
  });

  // #3209 (UI-006): the probe's reading and the manual calibration table
  // live together inside ONE per-engine card now, not two separate
  // top-level blocks — updated from the pre-#3209 "probe block follows
  // the manual table" shape to the current per-engine grouping.
  it('the probe reading and the manual calibration table live together inside claude\'s own engine card', () => {
    const windows = { resetSchedule: { nextWeeklyResetAt: 'x', hoursUntilWeeklyReset: 1 }, byProviderModel: {}, calibration: {} };
    const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows), {
      open: true, probe: { claude: { status: 'configured', weeklyRemainingPct: 50, fiveHourRemainingPct: 50 } }, probeInterval: '15m'
    });
    assert.match(html, /<div class="v6-usage-engine-card" data-engine="claude">[\s\S]*?v6-usage-probe-row" data-engine="claude"[\s\S]*?<\/table><\/div><\/div>/,
      'claude\'s probe row and its manual table sit inside the SAME card');
    assert.match(html, /v6-usage-probe-row" data-engine="claude"/);
    assert.match(html, /<option value="15m" selected>15m<\/option>/);
  });

  it('the controller loads the probe on a route, "↻ Refresh now" runs POST /api/usage/refresh, and the interval selector posts the new cadence', async () => {
    const calls = [];
    const mutations = [];
    let probeSnapshot = { usage: { claude: { status: 'not-configured', error: 'not logged in' }, codex: null, antigravity: null }, interval: '30m' };
    let shell = null;
    const pending = [];
    const timers = [];
    const live = G.tcV6CreateLiveController({
      getShell: () => shell,
      api: async (url) => {
        calls.push(url);
        if (url === '/api/usage/probe') return probeSnapshot;
        if (url === '/api/projects') return { projects: [{ id: 12, name: 'P', engine: { id: 'claude' } }] };
        if (/\/status$/.test(url)) return { active: true, sessionId: 1 };
        if (url === '/api/usage/windows') return { resetSchedule: { nextWeeklyResetAt: 'x', hoursUntilWeeklyReset: 1 }, byProviderModel: {}, calibration: {} };
        if (url === '/api/usage/sessions') return { sessions: [] };
        if (/conversation\/events/.test(url)) return { events: [] };
        return null;
      },
      // #3208: "Refresh now" and the interval selector go through apiMutate
      // now (it sets Content-Type: application/json, which the raw api()
      // call these used to make never did — Express's body-parser refused
      // the POST outright, so neither control worked at all). This stub
      // records exactly what a real apiMutate call sends: (url, method, body
      // as a PLAIN OBJECT, never a pre-stringified string).
      apiMutate: async (url, method, body) => {
        mutations.push({ url, method, body });
        if (url === '/api/usage/refresh') {
          probeSnapshot = { usage: { claude: { status: 'configured', weeklyRemainingPct: 77, fiveHourRemainingPct: 90 }, codex: null, antigravity: null }, interval: probeSnapshot.interval };
          return probeSnapshot;
        }
        if (url === '/api/usage/probe/interval') {
          probeSnapshot = Object.assign({}, probeSnapshot, { interval: body.interval });
          return { interval: body.interval };
        }
        return null;
      },
      storage: null, setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {}
    });
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null, onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    for (let i = 0; i < 3; i++) { while (pending.length) await pending.shift(); await new Promise((r) => setImmediate(r)); }
    assert.ok(calls.includes('/api/usage/probe'), 'the probe snapshot loads on the route, same as the meter');
    doc.getElementById('v6EngineUsageMeter').dispatch('click');
    assert.match(doc.getElementById('v6EngineUsageSlot').innerHTML, /is-not-configured">Not configured/);
    doc.getElementById('v6UsageProbeRefresh').dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.ok(mutations.some((m) => m.url === '/api/usage/refresh' && m.method === 'POST'), 'through apiMutate, which always carries Content-Type: application/json');
    assert.match(doc.getElementById('v6EngineUsageSlot').innerHTML, /77% left/, 'the refreshed snapshot redrew the probe section');
    doc.getElementById('v6UsageProbeInterval').value = '1h';
    doc.getElementById('v6UsageProbeInterval').dispatch('change');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(plain(mutations.filter((m) => m.url === '/api/usage/probe/interval')), [{ url: '/api/usage/probe/interval', method: 'POST', body: { interval: '1h' } }]);
    // Every 15th chat read (the same cadence #3085's own meter refreshes on) re-reads the probe too.
    const before = calls.filter((c) => c === '/api/usage/probe').length;
    const poll = timers[timers.length - 1];
    for (let i = 0; i < 14; i++) await poll();
    assert.equal(calls.filter((c) => c === '/api/usage/probe').length, before, 'not before the 15th read');
    await poll();
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.filter((c) => c === '/api/usage/probe').length, before + 1);
  });
});

describe('Car V654-W1-C: per-engine next-reset countdown/timestamp on the usage probe and meter (#3174)', () => {
  const G = loadV6Shell();

  // R2 (PRRA-R1-V654-W1C-PR3176-9FDB9F6E-REVISE): formatResetBadge measures
  // against live Date.now(), so a test timestamp must be computed relative
  // to "now" at run time, never a hardcoded wall-clock value -- a fixed
  // future date eventually becomes the past and silently flips these tests'
  // own "Resets in ..." assertions to "Resets now ...".
  const future = (hours) => new Date(Date.now() + hours * 3600000).toISOString();
  const past = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
  const expectedStamp = (iso) => new Date(iso).toISOString().slice(0, 16).replace('T', ' ');

  it('a bar with a valid resetAt gets a "Resets in Xh Ym · <date> <time> UTC" badge, Week and 5h independently', () => {
    const weeklyIso = future(50);
    const fiveHourIso = future(2);
    const html = G.tcV6UsageProbeMarkup({
      claude: {
        status: 'configured',
        weeklyRemainingPct: 62, weeklyResetAt: weeklyIso,
        fiveHourRemainingPct: 80, fiveHourResetAt: fiveHourIso
      },
      codex: null,
      antigravity: null
    }, '30m');
    assert.match(html, new RegExp(`<span class="v6-usage-probe-bar-value">62% left</span><span class="v6-usage-probe-reset">Resets in [^<]+ · ${expectedStamp(weeklyIso)} UTC</span>`));
    assert.match(html, new RegExp(`<span class="v6-usage-probe-bar-value">80% left</span><span class="v6-usage-probe-reset">Resets in [^<]+ · ${expectedStamp(fiveHourIso)} UTC</span>`));
  });

  it('a resetAt already in the past renders "Resets now · <date> <time> UTC", never a negative countdown', () => {
    const pastIso = past(1);
    const html = G.tcV6UsageProbeMarkup({
      claude: { status: 'configured', weeklyRemainingPct: 5, weeklyResetAt: pastIso, fiveHourRemainingPct: null },
      codex: null, antigravity: null
    });
    assert.match(html, new RegExp(`<span class="v6-usage-probe-reset">Resets now · ${expectedStamp(pastIso)} UTC</span>`));
  });

  it('omits the reset badge entirely when resetAt is missing or unparsable, never a broken one', () => {
    const missing = G.tcV6UsageProbeMarkup({
      claude: { status: 'configured', weeklyRemainingPct: 62, fiveHourRemainingPct: 80 },
      codex: null, antigravity: null
    });
    assert.doesNotMatch(missing, /v6-usage-probe-reset/);
    const bad = G.tcV6UsageProbeMarkup({
      claude: { status: 'configured', weeklyRemainingPct: 62, weeklyResetAt: 'not a date', fiveHourRemainingPct: 80 },
      codex: null, antigravity: null
    });
    assert.doesNotMatch(bad, /v6-usage-probe-reset/);
  });

  it('a sub-tier (Fable, Antigravity non-native families) gets its own independent reset badge', () => {
    const weeklyIso = future(100);
    const fiveHourIso = future(3);
    const html = G.tcV6UsageProbeMarkup({
      claude: {
        status: 'configured', weeklyRemainingPct: 50, fiveHourRemainingPct: 50,
        subTiers: { fable: { weeklyRemainingPct: 10, weeklyResetAt: weeklyIso, fiveHourRemainingPct: 20, fiveHourResetAt: fiveHourIso } }
      },
      codex: null, antigravity: null
    });
    const subtier = html.slice(html.indexOf('data-subtier="fable"'));
    assert.match(subtier, new RegExp(`Resets in [^<]+ · ${expectedStamp(weeklyIso)} UTC`));
    assert.match(subtier, new RegExp(`Resets in [^<]+ · ${expectedStamp(fiveHourIso)} UTC`));
  });

  it('tcV6UsageMeterMarkup surfaces the same per-engine reset badges in the pill tooltip and the breakdown table row', () => {
    const weeklyIso = future(50);
    const fiveHourIso = future(2);
    const windows = { resetSchedule: { nextWeeklyResetAt: 'x', hoursUntilWeeklyReset: 1 }, byProviderModel: {}, calibration: {} };
    const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows), {
      open: true,
      probe: { claude: { status: 'configured', weeklyRemainingPct: 50, weeklyResetAt: weeklyIso, fiveHourRemainingPct: 90, fiveHourResetAt: fiveHourIso } }
    });
    const pill = html.slice(html.indexOf('data-engine="claude"'), html.indexOf('</span></span>', html.indexOf('data-engine="claude"')));
    assert.match(pill, new RegExp(`title="[^"]*Resets in [^"]*${expectedStamp(weeklyIso)} UTC[^"]*${expectedStamp(fiveHourIso)} UTC[^"]*"`), 'both badges land in the tooltip, in Week-then-5h order');
    const row = html.slice(html.indexOf('<tr data-engine="claude">'), html.indexOf('</tr>', html.indexOf('<tr data-engine="claude">')));
    assert.match(row, new RegExp(`<span class="v6-usage-probe-reset">Resets in [^<]+ · ${expectedStamp(weeklyIso)} UTC · Resets in [^<]+ · ${expectedStamp(fiveHourIso)} UTC</span>`));
  });

  it('an engine with no probe result at all shows no reset badge anywhere, no throw', () => {
    const windows = { resetSchedule: {}, byProviderModel: {}, calibration: {} };
    const html = G.tcV6UsageMeterMarkup(G.tcV6UsageMeterModel(windows), { open: true });
    assert.doesNotMatch(html, /v6-usage-probe-reset/);
  });
});

describe('Car V654-W1-C: composer/Under the Hood pane height clamping (#3173)', () => {
  const G = loadV6Shell();

  it('tcV6ClampChatPaneHeights clamps each pane to [min, maxCap] with no real viewport, unreadable values returning null', () => {
    assert.deepEqual(plain(G.tcV6ClampChatPaneHeights({ input: 150, hood: 200 }, 0)), { input: 150, hood: 200 }, 'within range, untouched');
    assert.deepEqual(plain(G.tcV6ClampChatPaneHeights({ input: 10, hood: 10 }, 0)), { input: 64, hood: 80 }, 'below the floor');
    assert.deepEqual(plain(G.tcV6ClampChatPaneHeights({ input: 9000, hood: 9000 }, 0)), { input: 260, hood: 360 }, 'above the cap, no viewport to shrink it further');
    assert.deepEqual(plain(G.tcV6ClampChatPaneHeights({ input: null, hood: undefined }, 0)), { input: null, hood: null }, 'an unreadable height stays null rather than coercing to 0');
    assert.deepEqual(plain(G.tcV6ClampChatPaneHeights({ input: 'not a number' }, 0)), { input: null, hood: null });
    assert.deepEqual(plain(G.tcV6ClampChatPaneHeights({}, 0)), { input: null, hood: null }, 'a missing key is the same as unreadable');
  });

  it('tcV6ClampChatPaneHeights tightens the cap on a small viewport: input to 30%, hood to 40%, floor still wins below that', () => {
    // #3186: individually 120/160 (below), but together they now exceed the
    // joint budget (maxCombined = max(64+80, floor(400*0.62)=248) = 248), so
    // the combined 32px over is trimmed proportionally to each pane's own
    // room above its floor (inputRoom 56, hoodRoom 80 of 136 total) —
    // hoodCut round(32*80/136)=19, inputCut 32-19=13 -> hood 141, input 107.
    assert.deepEqual(plain(G.tcV6ClampChatPaneHeights({ input: 200, hood: 200 }, 400)), { input: 107, hood: 141 }, '120/160 individually, trimmed to the 248 joint budget');
    assert.deepEqual(plain(G.tcV6ClampChatPaneHeights({ input: 200, hood: 200 }, 100)), { input: 64, hood: 80 }, 'floor(100*0.30)=30 and floor(100*0.40)=40, both below their own floor — already at the joint budget too (144 == max(144, 62))');
    assert.deepEqual(plain(G.tcV6ClampChatPaneHeights({ input: 200, hood: 200 }, 2000)), { input: 200, hood: 200 }, 'a tall viewport still defers to the 260/360 cap, not 30%/40% of 2000, and well under its 1240 joint budget');
  });

  function withLayoutStubsLocal(doc) {
    const realGet = doc.getElementById.bind(doc);
    doc.getElementById = (id) => {
      const el = realGet(id);
      if (el && !el.style) {
        el.style = {
          setProperty(name, value) { this[name] = String(value); },
          removeProperty(name) { delete this[name]; },
          getPropertyValue(name) { return this[name] || ''; }
        };
      }
      if (el && el.offsetHeight === undefined) el.offsetHeight = 0;
      return el;
    };
    return doc;
  }

  it('#3173: a saved composer height restores clamped to a small simulated viewport, never full-size', () => {
    const storage = makeStorage({ tc_v6_chat_input_height: '240', tc_v6_chat_uth_height: '300' });
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    withLayoutStubsLocal(doc);
    const fakeWindow = Object.assign(makeFakeWindow('#/projects/x'), { innerHeight: 400 });
    const shell = G.tcCreateV6Shell(doc, { root, window: fakeWindow, storage });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [], chat: { status: 'active', members: [] } } });
    // #3186: 120/160 individually, then joint-budget trimmed the same way
    // as the pure-function case above (same 400 viewport, same inputs).
    assert.equal(doc.getElementById('v6ChatInput').style.height, '107px', 'floor(400*0.30)=120, below the saved 240, then joint-trimmed');
    assert.equal(doc.getElementById('v6ChatHoodTerminalSlot').style.height, '141px', 'floor(400*0.40)=160, below the saved 300, then joint-trimmed');
  });
});

describe('Car V656-W1-A: Gobble & Fill chat pane resizers (#3186)', () => {
  const G = loadV6Shell();

  describe('tcV6TradeChatPaneHeights: stream-bottom / hood-top boundary', () => {
    it('hoodOpen true, drag down: Main Chat gobbles Under the Hood first, within its own room', () => {
      const out = plain(G.tcV6TradeChatPaneHeights({ stream: 200, hood: 200, input: 100, hoodOpen: true }, 'stream-bottom', 50, 0));
      assert.deepEqual(out, { stream: 250, hood: 150, input: 100 });
    });

    it('hoodOpen true, drag down, overflow: Under the Hood hits its floor, the leftover gobbles the composer, zero-sum throughout', () => {
      const before = { stream: 200, hood: 90, input: 100 };
      const out = plain(G.tcV6TradeChatPaneHeights(Object.assign({ hoodOpen: true }, before), 'hood-top', 50, 0));
      assert.deepEqual(out, { stream: 246, hood: 80, input: 64 });
      assert.equal(out.stream + out.hood + out.input, before.stream + before.hood + before.input, 'zero-sum: nothing created or destroyed');
    });

    it('hoodOpen false, drag down: Under the Hood never participates — only the composer gobbles', () => {
      const out = plain(G.tcV6TradeChatPaneHeights({ stream: 200, hood: 80, input: 100, hoodOpen: false }, 'stream-bottom', 30, 0));
      assert.deepEqual(out, { stream: 230, hood: 80, input: 70 });
    });

    it('hoodOpen true, drag up: the open neighbor below grows by gobbling Main Chat', () => {
      const out = plain(G.tcV6TradeChatPaneHeights({ stream: 200, hood: 100, input: 100, hoodOpen: true }, 'hood-top', -50, 0));
      assert.deepEqual(out, { stream: 150, hood: 150, input: 100 });
    });

    it('hoodOpen true, drag up, overflow: Main Chat hits its floor — the drag past that point has no further effect', () => {
      const out = plain(G.tcV6TradeChatPaneHeights({ stream: 130, hood: 100, input: 100, hoodOpen: true }, 'stream-bottom', -50, 0));
      assert.deepEqual(out, { stream: 120, hood: 110, input: 100 });
    });

    it('hoodOpen false, drag up: the composer grows by gobbling Main Chat directly, Under the Hood untouched', () => {
      const out = plain(G.tcV6TradeChatPaneHeights({ stream: 200, hood: 80, input: 100, hoodOpen: false }, 'hood-top', -60, 0));
      assert.deepEqual(out, { stream: 140, hood: 80, input: 160 });
    });
  });

  describe('tcV6TradeChatPaneHeights: hood-bottom / composer-top boundary', () => {
    it('hoodOpen true, drag down: the composer shrinks and Under the Hood grows by exactly that amount — zero dead space', () => {
      const out = plain(G.tcV6TradeChatPaneHeights({ stream: 200, hood: 100, input: 150, hoodOpen: true }, 'hood-bottom', 40, 0));
      assert.deepEqual(out, { stream: 200, hood: 140, input: 110 });
    });

    it('hoodOpen true, drag up: the composer grows by gobbling Under the Hood first, then Main Chat once Under the Hood floors out', () => {
      const before = { stream: 200, hood: 90, input: 70 };
      const out = plain(G.tcV6TradeChatPaneHeights(Object.assign({ hoodOpen: true }, before), 'composer-top', -50, 0));
      assert.deepEqual(out, { stream: 160, hood: 80, input: 120 });
      assert.equal(out.stream + out.hood + out.input, before.stream + before.hood + before.input, 'zero-sum: nothing created or destroyed');
    });

    it('hoodOpen false, drag down: behaves like Main Chat <-> Composer directly', () => {
      const out = plain(G.tcV6TradeChatPaneHeights({ stream: 200, hood: 80, input: 100, hoodOpen: false }, 'hood-bottom', 30, 0));
      assert.deepEqual(out, { stream: 230, hood: 80, input: 70 });
    });

    it('hoodOpen false, drag up: grows the composer upward into Main Chat directly', () => {
      const out = plain(G.tcV6TradeChatPaneHeights({ stream: 150, hood: 80, input: 70, hoodOpen: false }, 'composer-top', -40, 0));
      assert.deepEqual(out, { stream: 120, hood: 80, input: 100 });
    });
  });

  it('tcV6TradeChatPaneHeights applies the same joint-viewport budget as tcV6ClampChatPaneHeights to its own result', () => {
    // Same 400px viewport and same post-individual-clamp 120/160 numbers as
    // the tcV6ClampChatPaneHeights joint-budget test above — reached here
    // via a trade instead of a direct clamp call, to confirm the trade
    // helper's own final clamp pass actually applies it.
    const out = plain(G.tcV6TradeChatPaneHeights({ stream: 120, hood: 150, input: 200, hoodOpen: true }, 'hood-bottom', 10, 400));
    assert.deepEqual(out, { stream: 120, hood: 141, input: 107 });
  });

  it('tcV6TradeChatPaneHeights falls back to each pane\'s own floor for a missing/non-finite starting height', () => {
    const out = plain(G.tcV6TradeChatPaneHeights({ hoodOpen: true }, 'stream-bottom', 20, 0));
    // With no starting numbers given, every pane defaults to its own floor
    // (stream 120, hood 80, input 64) -- hood is already AT its floor, so
    // dragging down has nothing to gobble from it and the drag is a no-op,
    // rather than shrinking hood below its own minimum.
    assert.deepEqual(out, { stream: 120, hood: 80, input: 64 });
  });

  describe('chatPaneResizerMarkup / conversationViewMarkup: all 4 resizers render', () => {
    const view = (chat, extra) => Object.assign({
      project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: Object.assign({ status: 'active', members: [] }, chat || {})
    }, extra || {});

    it('tcV6ChatPaneResizerMarkup renders an accessible separator with the 3 grip spans', () => {
      const html = G.tcV6ChatPaneResizerMarkup('v6ChatStreamResizeBottom', 'stream-bottom', 'bottom', 'Resize Main Chat');
      assert.match(html, /<div id="v6ChatStreamResizeBottom" class="v6-chat-pane-resizer v6-chat-pane-resizer--bottom" role="separator" aria-orientation="horizontal" tabindex="0" data-chat-resizer="stream-bottom" title="Resize Main Chat \(drag or Up\/Down arrows to resize; double-click to reset pane sizes\)" aria-label="Resize Main Chat">/);
      assert.match(html, /<span class="v6-chat-pane-resizer-grip v6-chat-pane-resizer-grip--left" aria-hidden="true"><\/span><span class="v6-chat-pane-resizer-grip v6-chat-pane-resizer-grip--center" aria-hidden="true"><\/span><span class="v6-chat-pane-resizer-grip v6-chat-pane-resizer-grip--right" aria-hidden="true"><\/span><\/div>/);
    });

    it('escapes the label rather than trusting it verbatim into the attributes', () => {
      const html = G.tcV6ChatPaneResizerMarkup('x', 'stream-bottom', 'bottom', '"><script>');
      assert.doesNotMatch(html, /<script>/);
    });

    it('places the stream-bottom resizer right after #v6ChatStream, before Under the Hood', () => {
      const html = G.tcV6ConversationViewMarkup(view());
      const streamEnd = html.indexOf('id="v6ChatStreamResizeBottom"');
      const hoodStart = html.indexOf('id="v6ChatUnderHood"');
      assert.ok(streamEnd > 0 && streamEnd < hoodStart, 'the resizer sits between the two');
    });

    it('places hood-top right after </summary> and hood-bottom right after #v6ChatHoodTerminalSlot, both inside the drawer', () => {
      const html = G.tcV6ConversationViewMarkup(view());
      assert.match(html, /<\/summary>\s*<div id="v6ChatHoodResizeTop"[^>]*data-chat-resizer="hood-top"/);
      assert.match(html, /id="v6ChatHoodTerminalSlot"[^>]*><\/div>\s*<div id="v6ChatHoodResizeBottom"[^>]*data-chat-resizer="hood-bottom"[\s\S]*?<\/details>/);
    });

    it('places composer-top right before <form id="v6ChatForm">, outside the drawer', () => {
      const html = G.tcV6ConversationViewMarkup(view());
      assert.match(html, /<div id="v6ChatComposerResizeTop"[^>]*data-chat-resizer="composer-top"[^>]*>[\s\S]*?<\/div>\s*<form id="v6ChatForm"/);
    });

    // #3203: the offline startup hero replaces the stream, drawer AND
    // composer entirely -- none of the 4 resizers (which exist to resize
    // those exact panes) render while offline anymore.
    it('renders none of the 4 resizers while offline -- the hero replaces every pane they resize', () => {
      const offline = G.tcV6ConversationViewMarkup(view({ status: 'offline' }, { sessionId: null }));
      assert.doesNotMatch(offline, /data-chat-resizer=/);
      assert.match(offline, /v6-chat-offline-hero/);
    });
  });
});

describe('Car V651-W2-B: inline video previews and "Show preview by default" (#3139)', () => {
  const G = loadV6Shell();

  function mountWithChat(storageSeed) {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const storage = makeStorage(storageSeed);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'See https://cdn.example/clip.mp4' }] } } } });
    return { shell, doc, root, storage };
  }

  it('"Show preview by default" is off unless the operator turned it on, and the icon says so', () => {
    const offByDefault = mountWithChat();
    assert.match(offByDefault.root.innerHTML, /id="v6ChatAutoPreview"[^>]*aria-pressed="false"/);
    const rememberedOn = mountWithChat({ tc_v6_auto_preview_links: 'true' });
    assert.match(rememberedOn.root.innerHTML, /id="v6ChatAutoPreview"[^>]*aria-pressed="true"/);
  });

  it('clicking the icon flips the setting and remembers the change across a mount', () => {
    const { doc, root, storage } = mountWithChat();
    doc.getElementById('v6ChatAutoPreview').dispatch('click');
    assert.match(root.innerHTML, /id="v6ChatAutoPreview"[^>]*aria-pressed="true"/);
    assert.equal(storage.data.tc_v6_auto_preview_links, 'true');
    const again = mountWithChat(storage.data);
    assert.match(again.root.innerHTML, /id="v6ChatAutoPreview"[^>]*aria-pressed="true"/, 'restored on the next mount');
    doc.getElementById('v6ChatAutoPreview').dispatch('click');
    assert.match(root.innerHTML, /id="v6ChatAutoPreview"[^>]*aria-pressed="false"/);
    assert.equal(storage.data.tc_v6_auto_preview_links, 'false');
  });
});
