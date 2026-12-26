'use strict';

/*
 * A colour the operator cannot read carries nothing.
 *
 * `nonfunctional-requirements.md` § Direction binds 4.5:1 for body text, and
 * nothing enforced it — so `var(--warning, #ffb300)` was spelled at five sites
 * with `--warning` declared in neither stylesheet, meaning every one of them
 * took the literal amber, which is 1.8:1 on the Light theme's white card. The
 * sentence that says half a setting does not work here (#1252) was the fifth.
 *
 * Scoped deliberately to the tokens a theme declares, not to every rule in the
 * sheets: a real audit of arbitrary selectors needs the cascade, and a guard
 * that pretends to do it while reading text would be worse than none. What is
 * checkable without a browser is that a semantic colour token clears the floor
 * against the surfaces its own theme defines — which is the whole of this
 * defect, root cause included.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUB = path.join(__dirname, '..', 'public');
// Both sheets, because the token is spelled in both and a theme fixed in one
// leaves the other's readers below the floor — the dashboard and the session
// page are the same product to the operator.
const SHEETS = ['style.css', 'session.css'];
// The blocks that define a palette. `:root` is the dark default.
const THEMES = [':root', '[data-theme="light"]', '[data-theme="high-contrast"]'];
// Every background a token's text can land on within a theme.
const SURFACES = ['--bg', '--card-bg', '--elevated-bg'];
// Semantic text tokens that must be readable wherever they are used. Not the
// surfaces themselves, and not decorative accents that never carry text.
const TEXT_TOKENS = ['--warning', '--danger', '--text', '--text-muted', '--primary-text'];
const FLOOR = 4.5;

/*
 * Pairs known to sit below the floor, each pinned to the ratio it measures
 * TODAY rather than merely excused.
 *
 * #1265 (Ruling A1265, Car 60-D) remediated all six of these pairs in
 * `public/style.css` -- `--text-muted` and the light theme's own `--danger`
 * override now clear the 4.5:1 floor there, so `style.css`'s entries were
 * deleted per this file's own "Expected" contract above. `#2862` (Ruling
 * A503-R1, Car 66-A) applies the identical remediation to `session.css`, so
 * its six entries are deleted here too -- both sheets now carry the same
 * remediated palette, with none below the floor.
 *
 * Pinned to the exact ratio so the waiver cannot absorb a REGRESSION: making
 * either pair worse fails here, and making it pass means deleting its entry.
 */
const KNOWN_BELOW_FLOOR = [];

/**
 * The custom properties a theme block declares, as `{ token: '#rrggbb' }`.
 *
 * A block, not the file: the same token is declared once per theme and the
 * whole point is to compare each theme's value against that theme's surfaces.
 *
 * @param {string} src - Stylesheet source.
 * @param {string} selector - The theme block's selector.
 * @returns {Record<string, string>}
 */
function themeTokens(src, selector) {
  const start = src.indexOf(`${selector} {`);
  if (start < 0) return {};
  const block = src.slice(start, src.indexOf('\n}', start));
  const out = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\s*[;}]/g)) {
    out[m[1]] = m[2];
  }
  return out;
}

/**
 * WCAG relative luminance of an `#rgb` or `#rrggbb` colour.
 * @param {string} hex - Colour.
 * @returns {number}
 */
function luminance(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const channels = (h.match(/../g) || []).map((pair) => {
    const v = parseInt(pair, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/**
 * WCAG contrast ratio between two colours.
 * @param {string} a - Colour.
 * @param {string} b - Colour.
 * @returns {number}
 */
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('a semantic colour token is readable on its own theme\'s surfaces', () => {
  it('computes the ratios WCAG defines', () => {
    // The arithmetic itself, against values with published ratios — without
    // this the whole file could be reporting 21:1 for everything and pass.
    assert.equal(contrast('#000000', '#FFFFFF').toFixed(2), '21.00');
    assert.equal(contrast('#FFFFFF', '#FFFFFF').toFixed(2), '1.00');
    assert.ok(contrast('#ffb300', '#FFFFFF') < 2,
      'the literal this defect shipped must still measure as unreadable on white');
  });

  for (const sheet of SHEETS) {
    const src = fs.readFileSync(path.join(PUB, sheet), 'utf8');

    describe(sheet, () => {
      it('declares every semantic text token in the default palette', () => {
        // The root cause, not the symptom: `--warning` was spelled at five
        // sites and declared nowhere, so every reader silently took its
        // fallback literal and no theme could correct it.
        const root = themeTokens(src, ':root');
        assert.ok(Object.keys(root).length > 0, `${sheet} has no :root palette — nothing parsed`);
        for (const token of TEXT_TOKENS) {
          assert.ok(root[token], `${token} is used by this sheet but declared in no palette`);
        }
      });

      for (const theme of THEMES) {
        it(`keeps them above ${FLOOR}:1 in ${theme}`, () => {
          const base = themeTokens(src, ':root');
          const tokens = { ...base, ...themeTokens(src, theme) };
          assert.ok(Object.keys(tokens).length > 0, `${theme} did not parse`);
          for (const token of TEXT_TOKENS) {
            for (const surface of SURFACES) {
              if (!tokens[token] || !tokens[surface]) continue;
              const ratio = contrast(tokens[token], tokens[surface]);
              const known = KNOWN_BELOW_FLOOR.find((k) => k.sheet === sheet
                && k.theme === theme && k.token === token && k.surface === surface);
              if (known) {
                assert.equal(ratio.toFixed(2), known.ratio.toFixed(2),
                  `${sheet} ${theme}: ${token} on ${surface} is recorded below the floor at `
                  + `${known.ratio}:1 and now measures ${ratio.toFixed(2)}:1 — if this is the fix, `
                  + 'delete its entry; if it is a regression, it is one the palette cannot absorb');
                continue;
              }
              assert.ok(ratio >= FLOOR,
                `${sheet} ${theme}: ${token} (${tokens[token]}) on ${surface} `
                + `(${tokens[surface]}) is ${ratio.toFixed(2)}:1, below the ${FLOOR}:1 floor`);
            }
          }
        });
      }
    });
  }
});

/*
 * #4014: `--amber` is one value in every theme, and as text it is 1.8:1 on the
 * light one. `--warning` is the same signal darkened there. A rule may keep
 * `--amber` for its text only on a background it sets itself to a fixed colour,
 * where `--warning` would be the unreadable one.
 */
describe('orange text is readable in every theme (#4014)', () => {
  const ALL = ['style.css', 'session.css', 'shared-controls.css', 'beacon.css'];

  /**
   * Every innermost rule of a stylesheet that sets `color` to a given token.
   * @param {string} sheet - File name under public/.
   * @param {string} token - For example `--amber`.
   * @returns {Array<{selector: string, body: string}>}
   */
  function textRules(sheet, token) {
    const src = fs.readFileSync(path.join(PUB, sheet), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const uses = new RegExp(`(?:^|[;\\s])color:\\s*var\\(${token}\\b`);
    return [...src.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => uses.test(m[2]))
      .map((m) => ({ selector: m[1].trim(), body: m[2] }));
  }

  /**
   * An `rgba()` tint laid over an opaque surface.
   * @param {string[]} tint - Red, green, blue and alpha, as text.
   * @param {string} surface - `#rrggbb`.
   * @returns {string} `#rrggbb`.
   */
  function over(tint, surface) {
    const alpha = Number(tint[3]);
    return '#' + (surface.slice(1).match(/../g)).map((pair, i) => Math.round(Number(tint[i]) * alpha + parseInt(pair, 16) * (1 - alpha))
      .toString(16).padStart(2, '0')).join('');
  }

  it('uses --amber for text only on a fixed background it is readable on', () => {
    const kept = ALL.flatMap((sheet) => textRules(sheet, '--amber'));
    assert.deepEqual(kept.map((r) => r.selector).sort(), ['.orphan-banner-btn', '.toast .toast-action']);
    for (const { selector, body } of kept) {
      const bg = (body.match(/background:\s*(#[0-9a-f]{3,6})\s*;/i) || [])[1];
      assert.ok(bg, `${selector} sets its own fixed background`);
      assert.ok(contrast('#FFA726', bg) >= FLOOR, `${selector}: --amber on ${bg}`);
      assert.ok(contrast('#7A4F00', bg) < FLOOR, `${selector}: the light theme's --warning would not be readable on ${bg}`);
    }
  });

  it('keeps --warning text above the floor on the orange tints it sits on, in every theme', () => {
    let tinted = 0;
    for (const { selector, body } of ALL.flatMap((sheet) => textRules(sheet, '--warning'))) {
      const tint = body.match(/background:\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/);
      if (!tint) continue;
      tinted += 1;
      for (const sheet of SHEETS) {
        const src = fs.readFileSync(path.join(PUB, sheet), 'utf8');
        for (const theme of THEMES) {
          const tokens = { ...themeTokens(src, ':root'), ...themeTokens(src, theme) };
          for (const surface of SURFACES) {
            const ratio = contrast(tokens['--warning'], over(tint.slice(1), tokens[surface]));
            assert.ok(ratio >= FLOOR, `${selector} in ${theme} over ${surface}: ${ratio.toFixed(2)}:1`);
          }
        }
      }
    }
    assert.ok(tinted >= 10, `read the tinted rules (found ${tinted})`);
  });
});

/*
 * #3133: the official TangleClaw Dark Brand Palette, declared once in
 * `style.css`'s `:root` for the v6 shell's own dark-locked surfaces
 * (scrollbars, Under the Hood, the Sprint & Cars board, Waiting-On) —
 * unlike the semantic tokens above, these are NOT re-themed per
 * `data-theme`, so they are checked separately, against their own
 * intended dark canvas rather than against THEMES/SURFACES: pairing a
 * near-white brand text token against the Light theme's own near-white
 * surfaces would fail for a reason that has nothing to do with this
 * palette, which never renders under that theme.
 */
describe('the TangleClaw Dark Brand Palette (#3133) is readable on its own canvas', () => {
  const BRAND_TEXT_TOKENS = ['--tc-fang-ivory', '--tc-muted-sage', '--tc-predator-gold', '--tc-predator-gold-alt'];
  const BRAND_SURFACES = ['--tc-obsidian-void', '--tc-panel-surface', '--tc-panel-surface-alt'];
  const src = fs.readFileSync(path.join(PUB, 'style.css'), 'utf8');
  const tokens = themeTokens(src, ':root');

  it('declares every brand text token and canvas surface', () => {
    for (const token of [...BRAND_TEXT_TOKENS, ...BRAND_SURFACES]) {
      assert.ok(tokens[token], `${token} is expected in style.css's :root but was not declared`);
    }
  });

  for (const token of BRAND_TEXT_TOKENS) {
    for (const surface of BRAND_SURFACES) {
      it(`keeps ${token} above ${FLOOR}:1 on ${surface}`, () => {
        const ratio = contrast(tokens[token], tokens[surface]);
        assert.ok(ratio >= FLOOR,
          `${token} (${tokens[token]}) on ${surface} (${tokens[surface]}) `
          + `is ${ratio.toFixed(2)}:1, below the ${FLOOR}:1 floor`);
      });
    }
  }
});

/*
 * #4101: status colours written as fixed values (`#d4a72c`, `#f85149`, ...) were
 * chosen for a dark background, and no theme token can correct them: they are
 * 1.7:1 to 3.8:1 on the Light theme's white card. Each needs a Light rule for
 * the same element, unless it stands on a background that is dark in every theme.
 */
describe('fixed warm text colours have a readable Light replacement (#4101)', () => {
  const RULES = ['style.css', 'session.css', 'shared-controls.css', 'beacon.css'].flatMap((sheet) => {
    const src = fs.readFileSync(path.join(PUB, sheet), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    return [...src.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map((m) => ({ selectors: m[1].split(',').map((s) => s.trim()), body: m[2] }));
  });
  const LIGHT = '[data-theme="light"] ';
  const light = { ...themeTokens(fs.readFileSync(path.join(PUB, 'style.css'), 'utf8'), LIGHT.trim()) };
  // Text on a panel that is dark in every theme, with that panel's background.
  const ON_DARK = {
    '.root-notice-glyph': '#060d14',
    '.root-notice-text': '#060d14',
    '.action-findings-panel__fallback-body': '#1c1f24'
  };
  const rgb = (hex) => hex.slice(1, 7).match(/../g).map((pair) => parseInt(pair, 16));
  const property = (body, name) => (body.match(new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+)`)) || [])[1];
  /** The rule's fixed text colour, when it is a red, orange or yellow too pale for the white card. */
  const paleWarm = (body) => {
    const hex = (/^#[0-9a-f]{6}$/i.exec((property(body, 'color') || '').trim()) || [])[0];
    if (!hex || contrast(hex, '#FFFFFF') >= FLOOR || /^#[0-9a-f]{6}$/i.test((property(body, 'background') || '').trim())) return null;
    const [red, green, blue] = rgb(hex);
    return red > blue * 1.25 && red >= green ? hex : null;
  };
  /** A rule's own see-through background laid over an opaque surface, or the surface itself. */
  const ground = (body, surface) => {
    const bg = (property(body, 'background') || '').trim();
    const fn = bg.match(/^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/);
    const hex8 = /^#[0-9a-f]{8}$/i.test(bg);
    if (!fn && !hex8) return surface;
    const tint = fn ? fn.slice(1, 4).map(Number) : rgb(bg);
    const alpha = fn ? Number(fn[4]) : parseInt(bg.slice(7), 16) / 255;
    return '#' + rgb(surface).map((v, i) => Math.round(tint[i] * alpha + v * (1 - alpha)).toString(16).padStart(2, '0')).join('');
  };
  const pale = RULES.filter((r) => paleWarm(r.body))
    .flatMap((r) => r.selectors.map((selector) => ({ selector, body: r.body, hex: paleWarm(r.body) })));

  it('replaces every one of them, at 4.5:1 or more on its own background', () => {
    assert.ok(pale.length >= 35, `the scan finds them (found ${pale.length})`);
    for (const { selector, body } of pale.filter((r) => !ON_DARK[r.selector])) {
      const replacement = RULES.find((r) => property(r.body, 'color')
        && r.selectors.some((s) => s === LIGHT + selector || s === `${LIGHT}${selector}:not(:active)`));
      assert.ok(replacement, `${selector} has no Light rule for its text`);
      const value = property(replacement.body, 'color').trim();
      const colour = value.startsWith('var(') ? light[value.match(/--[\w-]+/)[0]] : value;
      for (const surface of ['--card-bg', '--bg']) {
        const ratio = contrast(colour, ground(property(replacement.body, 'background') ? replacement.body : body, light[surface]));
        assert.ok(ratio >= FLOOR, `${selector} (${value}) over ${surface}: ${ratio.toFixed(2)}:1`);
      }
    }
  });

  it('keeps the bright colour only on a panel that is dark in every theme', () => {
    for (const [selector, dark] of Object.entries(ON_DARK)) {
      const rule = pale.find((r) => r.selector === selector);
      assert.ok(rule, `${selector} still has its fixed colour`);
      assert.ok(contrast(rule.hex, dark) >= FLOOR, selector);
    }
    for (const [panel, dark] of [['.root-panel', '#060d14'], ['.action-findings-panel', '#1c1f24']]) {
      assert.ok(RULES.some((r) => r.selectors.includes(panel) && (property(r.body, 'background') || '').includes(dark)), `${panel} is ${dark}`);
    }
  });
});

/*
 * #3167: full-width chat wrapping and the busy-indicator CSS. Both new
 * colors used here (`--tc-venom-green`) are already brand text tokens
 * checked against their own canvas by the describe block above, so no new
 * token needs adding to TEXT_TOKENS/BRAND_TEXT_TOKENS — these assertions
 * only confirm the new rules exist with the properties this car's
 * acceptance criteria name, the same scope-limited style the other CSS
 * regression tests in this repo use (property presence, not a cascade
 * audit).
 */
describe('full-width chat wrapping and the busy-indicator CSS (#3167)', () => {
  const css = fs.readFileSync(path.join(PUB, 'style.css'), 'utf8');

  it('spans the conversation stream/event/content to the full center-pane width and wraps long tokens', () => {
    assert.match(css, /\.v6-conversation-stream,\s*\.v6-conversation-event,\s*\.v6-conversation-event\.is-assistant,\s*\.v6-conversation-content \{\s*width: 100%;\s*max-width: none;\s*box-sizing: border-box;\s*overflow-wrap: anywhere;\s*word-break: normal;\s*\}/);
  });

  it('gives #v6ChatActivity.is-busy a rotating spinner that respects reduced motion', () => {
    assert.match(css, /\.v6-chat-activity\.is-busy::before \{[^}]*content: '⟳';[^}]*animation: spin 1s linear infinite;/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.v6-chat-activity\.is-busy::before \{ animation: none; \}/);
  });

  it('defines .v6-uth-status--busy as a pulsing badge for the Under the Hood summary bar, respecting reduced motion', () => {
    assert.match(css, /\.v6-uth-status--busy \{[^}]*display: inline-flex;/);
    assert.match(css, /\.v6-uth-status--busy::before \{[^}]*animation: v6-uth-status-pulse 1\.2s ease-in-out infinite;/);
    assert.match(css, /@keyframes v6-uth-status-pulse \{\s*0%, 100% \{ opacity: 1; transform: scale\(1\); \}\s*50% \{ opacity: 0\.4; transform: scale\(0\.7\); \}\s*\}/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.v6-uth-status--busy::before \{ animation: none; \}/);
  });
});

/*
 * #4106: the accent and engine colours had one value for every theme, 2.1:1 to
 * 4.8:1 on the Light theme's white card, and a link with no colour of its own
 * took the browser's pale link colour for dark pages.
 */
describe('blue links and labels are readable in the Light theme (#4106)', () => {
  const LIGHT = '[data-theme="light"]';
  const read = (sheet) => fs.readFileSync(path.join(PUB, sheet), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const sources = Object.fromEntries(['style.css', 'session.css', 'shared-controls.css'].map((sheet) => [sheet, read(sheet)]));
  const rulesOf = (src) => [...src.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => ({ selectors: m[1].split(/,(?![^(]*\))/).map((s) => s.trim()), body: m[2] }));
  const property = (body, name) => (body.match(new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+)`)) || [])[1];
  /** An `rgba()` background laid over an opaque surface; any other value leaves the surface as it is. */
  const ground = (body, surface) => {
    const tint = (property(body, 'background') || '').match(/^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/);
    if (!tint) return surface;
    const base = surface.slice(1).match(/../g).map((pair) => parseInt(pair, 16));
    return '#' + base.map((v, i) => Math.round(tint[i + 1] * tint[4] + v * (1 - tint[4])).toString(16).padStart(2, '0')).join('');
  };
  const ACCENT = /^var\((--root-accent|--engine-(?:codex|aider|antigravity))\b/;

  for (const [page, sheets] of [['style.css', ['style.css', 'shared-controls.css']], ['session.css', ['session.css', 'shared-controls.css']]]) {
    it(`reads at 4.5:1 or more wherever ${page} uses an accent or engine colour for text`, () => {
      const light = themeTokens(sources[page], LIGHT);
      const used = sheets.flatMap((sheet) => rulesOf(sources[sheet]))
        .map((r) => ({ ...r, token: (ACCENT.exec((property(r.body, 'color') || '').trim()) || [])[1] }))
        // The root panel is dark in every theme; the next test covers it.
        .filter((r) => r.token && !r.selectors.every((s) => s.startsWith('.root-')));
      assert.ok(used.length >= 10, `the scan finds them (found ${used.length})`);
      for (const { selectors, body, token } of used) {
        assert.ok(light[token], `${page} has a Light value for ${token}`);
        for (const surface of SURFACES) {
          const ratio = contrast(light[token], ground(body, light[surface]));
          assert.ok(ratio >= FLOOR, `${selectors.join(', ')} over ${surface}: ${ratio.toFixed(2)}:1`);
        }
      }
      // The accent also fills buttons and banners, under white text.
      assert.ok(contrast('#ffffff', light['--root-accent']) >= FLOOR);
    });
  }

  it('keeps the bright accent inside the root panel, which is dark in every theme', () => {
    const src = sources['style.css'];
    const panel = property(rulesOf(src).find((r) => r.selectors.includes('.root-panel')).body, 'background').trim();
    const inside = themeTokens(src, `${LIGHT} .root-panel`);
    for (const token of ['--root-accent', '--text-muted']) {
      const ratio = contrast(inside[token] || themeTokens(src, LIGHT)[token], panel);
      assert.ok(ratio >= FLOOR, `${token} on ${panel}: ${ratio.toFixed(2)}:1`);
    }
  });

  it('gives a link with no colour of its own the accent, without outweighing a rule that has one', () => {
    const rule = rulesOf(sources['style.css']).find((r) => r.selectors.includes(`:where(${LIGHT} a:any-link)`));
    assert.ok(rule, 'the rule exists and is wrapped in :where()');
    assert.equal(property(rule.body, 'color').trim(), 'var(--root-accent)');
  });

  it('reads at 4.5:1 or more in a chat message, whose tint is darker than the page behind it (#4194)', () => {
    const rules = rulesOf(sources['style.css']);
    const light = themeTokens(sources['style.css'], LIGHT);
    const value = property(rules.find((r) => r.selectors.includes(`${LIGHT} .v6-chat-link`)).body, 'color').trim();
    const colour = light[(value.match(/^var\((--[\w-]+)/) || [])[1]] || value;
    for (const who of ['is-user', 'is-assistant']) {
      const message = rules.find((r) => r.selectors.includes(`${LIGHT} .v6-conversation-event.${who}`));
      for (const surface of SURFACES) {
        const behind = ground(message.body, light[surface]);
        assert.notEqual(behind, light[surface], `read the tint of ${who}`);
        const ratio = contrast(colour, behind);
        assert.ok(ratio >= FLOOR, `a link (${colour}) in ${who} over ${surface}: ${ratio.toFixed(2)}:1`);
      }
    }
  });

  it('replaces the fixed blues, purples and greys, and the black on a pressed Detach', () => {
    for (const [sheet, selector, tint] of [
      ['style.css', '.badge-group', '.badge-group'],
      ['style.css', '.badge-meth', '.badge-meth'],
      ['style.css', '.audit-summary-table th'],
      ['style.css', '.card-chev'],
      ['style.css', '.next-chev'],
      ['style.css', '.next-toggle:not(:hover) .next-hint'],
      ['style.css', '.next-block strong'],
      ['session.css', '.shared-doc-group'],
      ['session.css', '.project-action-btn']
    ]) {
      const rules = rulesOf(sources[sheet]);
      const light = themeTokens(sources[sheet], LIGHT);
      const rule = rules.find((r) => r.selectors.includes(`${LIGHT} ${selector}`));
      assert.ok(rule, `${selector} has a Light rule`);
      const value = property(rule.body, 'color').trim();
      const colour = light[(value.match(/^var\((--[\w-]+)/) || [])[1]] || value.match(/#[0-9a-f]{6}/i)[0];
      const body = tint ? rules.find((r) => r.selectors.includes(tint)).body : '';
      for (const surface of SURFACES) {
        const ratio = contrast(colour, ground(body, light[surface]));
        assert.ok(ratio >= FLOOR, `${selector} (${colour}) over ${surface}: ${ratio.toFixed(2)}:1`);
      }
    }
    const pressed = rulesOf(sources['style.css']).find((r) => r.selectors.includes(`${LIGHT} .btn-detach:active`));
    assert.equal(property(pressed.body, 'color').trim(), '#fff');
  });
});

/*
 * #3173: `.v6-shell-root`'s `align-items: start` let `.v6-shell-view` size to
 * its own content instead of the bounded `1fr` track, overflowing the root's
 * `overflow: hidden` and disabling the view's own `overflow-y: auto` — the
 * same property-presence style as the other CSS regression blocks in this
 * file (#3167 above), scoped to the properties this car's fix added rather
 * than a cascade/layout audit a browser check already covers.
 */
describe('v6 shell internal scroll and chat reachability (#3173)', () => {
  const css = fs.readFileSync(path.join(PUB, 'style.css'), 'utf8');

  it('stretches .v6-shell-view to the grid row it is bound to instead of sizing to its content', () => {
    assert.match(css, /\.v6-shell-view \{[^}]*align-self: stretch;[^}]*height: 100%;[^}]*min-height: 0;[^}]*overflow-y: auto;/s);
  });

  it('bounds the chat column, #v6ShellDetail and the chat view to the viewport as a fallback alongside their flex-column rule', () => {
    assert.match(css, /\.v6-shell-root--chat \.v6-shell-view,\s*#v6ShellDetail:not\(\[hidden\]\),\s*\.v6-chat \{\s*max-height: 100%;\s*overflow-y: auto;\s*\}/);
  });

  it('keeps the chat stream scrollable with iOS momentum scroll, without reintroducing its retired resize handle', () => {
    assert.match(css, /\.v6-chat-stream \{[^}]*overflow-y: auto;[^}]*-webkit-overflow-scrolling: touch;/s);
    assert.doesNotMatch(css, /\.v6-chat-stream \{[^}]*resize: vertical;/s);
  });

  it('caps Under the Hood\'s drag-resize so it cannot push the composer off-screen', () => {
    assert.match(css, /\.v6-chat-under-hood\[open\] \{[^}]*resize: vertical;[^}]*max-height: 45vh;/s);
  });

  it('caps the composer\'s drag-resize the same way, with its own scroll for taller content', () => {
    assert.match(css, /\.v6-chat-input \{[^}]*max-height: 30vh;[^}]*overflow-y: auto;[^}]*resize: vertical;/s);
  });
});

/*
 * #4096: `--primary` fills backgrounds, dots and outlines, and as text it is
 * 2.1:1 on the Light theme's white card. `--primary-text` is the same green
 * darkened there. Reads the rules, not the cascade: a rule may keep a bright
 * green for its text only when a Light rule for the same element replaces it,
 * or when the rule sets its own fixed background.
 */
describe('green text is readable in every theme (#4096)', () => {
  const RULES = ['style.css', 'session.css', 'shared-controls.css', 'beacon.css'].flatMap((sheet) => {
    const src = fs.readFileSync(path.join(PUB, sheet), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    return [...src.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map((m) => ({ selectors: m[1].split(',').map((s) => s.trim()), body: m[2] }));
  });
  const LIGHT = '[data-theme="light"] ';
  /** The rule's fixed `#rrggbb` text colour, when that is a green the Light theme's white card cannot carry. */
  const fixedGreen = ({ body }) => {
    const hex = (body.match(/(?:^|[;\s])color:\s*(#[0-9a-f]{6})\b/i) || [])[1];
    if (!hex || contrast(hex, '#FFFFFF') >= FLOOR) return false;
    const [red, green, blue] = hex.slice(1).match(/../g).map((pair) => parseInt(pair, 16));
    return green > red * 1.08 && green > blue * 1.08;
  };
  /** Every rule whose `color` is the given token or tokens. */
  const usersOf = (tokens) => RULES.filter((r) => new RegExp(`(?:^|[;\\s])color:\\s*var\\((?:${tokens})\\s*[,)]`).test(r.body));

  it('uses no bright green for text without a Light replacement', () => {
    const readable = RULES.filter((r) => /(?:^|[;\s])color:/.test(r.body) && !fixedGreen(r));
    const replaced = new Set(readable.flatMap((r) => r.selectors)
      .filter((s) => s.startsWith(LIGHT)).map((s) => s.slice(LIGHT.length)));
    const ownDarkGround = (r) => /background:\s*#[0-9a-f]{6}\s*(?:;|$)/i.test(r.body);
    const bright = [...usersOf('--primary|--primary-bright|--tc-venom-green'), ...RULES.filter((r) => fixedGreen(r) && !ownDarkGround(r))].flatMap((r) => r.selectors);
    assert.ok(bright.length > 15, `the scan finds the rules that keep one (found ${bright.length})`);
    assert.deepEqual(bright.filter((s) => !replaced.has(s)), []);
  });

  it('keeps it above the floor on the green tints it sits on', () => {
    const tints = usersOf('--primary-text').map((r) => r.body.match(/background:\s*rgba\(139, 195, 74, ([\d.]+)\)/)).filter(Boolean).map((m) => Number(m[1]));
    assert.ok(tints.length >= 10, `read the tinted rules (found ${tints.length})`);
    const alpha = Math.max(...tints);
    for (const sheet of SHEETS) {
      const src = fs.readFileSync(path.join(PUB, sheet), 'utf8');
      for (const theme of THEMES) {
        const tokens = { ...themeTokens(src, ':root'), ...themeTokens(src, theme) };
        for (const surface of SURFACES) {
          const under = tokens[surface].slice(1).match(/../g).map((pair) => parseInt(pair, 16));
          const tinted = '#' + [139, 195, 74].map((v, i) => Math.round(v * alpha + under[i] * (1 - alpha)).toString(16).padStart(2, '0')).join('');
          const ratio = contrast(tokens['--primary-text'], tinted);
          assert.ok(ratio >= FLOOR, `${sheet} ${theme} over ${surface}: ${ratio.toFixed(2)}:1`);
        }
      }
    }
  });

  it('leaves the green unchanged where the theme is dark', () => {
    for (const sheet of SHEETS) {
      const src = fs.readFileSync(path.join(PUB, sheet), 'utf8');
      for (const theme of [':root', '[data-theme="high-contrast"]']) {
        const tokens = themeTokens(src, theme);
        assert.equal(tokens['--primary-text'], tokens['--primary'], `${sheet} ${theme}`);
      }
    }
  });
});
