'use strict';

/**
 * #3758: `.sprint-stage-pill.is-pending` (the Sprint & Cars board's "Draft"
 * PR badge) was the only one of the 8 pill states with `background:
 * rgba(0,0,0,0)` -- transparent, outline-only -- rather than a solid,
 * mutually distinct fill like its 7 siblings. This gives it a solid
 * background and checks its foreground still clears WCAG AA (4.5:1) on it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const STYLE_CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

/** WCAG relative luminance of an `#rgb`/`#rrggbb` colour. */
function luminance(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const channels = (h.match(/../g) || []).map((pair) => {
    const v = parseInt(pair, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/** WCAG contrast ratio between two `#rrggbb` colours. */
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** A declared `--token: #hex;` value from `:root`. */
function rootToken(name) {
  const m = new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{3,6})\\s*;`).exec(STYLE_CSS);
  assert.ok(m, `${name} must be declared in style.css`);
  return m[1];
}

describe('.sprint-stage-pill.is-pending has a solid, accessible fill (#3758)', () => {
  it('declares a non-transparent background, matching the other 7 pill states', () => {
    const start = STYLE_CSS.indexOf('.sprint-stage-pill.is-pending {');
    assert.ok(start >= 0, '.sprint-stage-pill.is-pending must exist in style.css');
    const block = STYLE_CSS.slice(start, STYLE_CSS.indexOf('}', start));
    assert.doesNotMatch(block, /rgba\(0,\s*0,\s*0,\s*0\)/, 'must no longer be fully transparent');
    assert.match(block, /background\s*:\s*(#[0-9a-fA-F]{3,6}|var\(--[\w-]+\))\s*;/, 'must declare a solid background');
  });

  it('clears WCAG AA (4.5:1) for its own declared background/foreground pair', () => {
    const start = STYLE_CSS.indexOf('.sprint-stage-pill.is-pending {');
    const block = STYLE_CSS.slice(start, STYLE_CSS.indexOf('}', start));
    const resolve = (raw) => {
      const varMatch = /var\((--[\w-]+)\)/.exec(raw);
      return varMatch ? rootToken(varMatch[1]) : raw;
    };
    const bgMatch = /background\s*:\s*([^;]+);/.exec(block);
    const colorMatch = /(?:^|[^-])color\s*:\s*([^;]+);/.exec(block);
    assert.ok(bgMatch && colorMatch, 'both background and color must be declared');
    const bg = resolve(bgMatch[1].trim());
    const fg = resolve(colorMatch[1].trim());
    assert.ok(contrast(bg, fg) >= 4.5, `expected >=4.5:1, got ${contrast(bg, fg).toFixed(2)}:1 for ${fg} on ${bg}`);
  });

  it('stays visually distinct from the other 7 pill states\' own backgrounds', () => {
    const pendingBg = (() => {
      const start = STYLE_CSS.indexOf('.sprint-stage-pill.is-pending {');
      const block = STYLE_CSS.slice(start, STYLE_CSS.indexOf('}', start));
      const m = /background\s*:\s*([^;]+);/.exec(block);
      const varMatch = /var\((--[\w-]+)\)/.exec(m[1]);
      return varMatch ? rootToken(varMatch[1]) : m[1].trim();
    })();
    const siblingStates = ['is-closed', 'is-open', 'is-in-progress', 'is-in-review', 'is-deployed', 'is-blocked', 'is-dropped'];
    for (const state of siblingStates) {
      const start = STYLE_CSS.indexOf(`.sprint-stage-pill.${state} {`);
      assert.ok(start >= 0, `${state} must exist`);
      const block = STYLE_CSS.slice(start, STYLE_CSS.indexOf('}', start));
      const m = /background\s*:\s*([^;]+);/.exec(block);
      const varMatch = /var\((--[\w-]+)\)/.exec(m[1]);
      const siblingBg = varMatch ? rootToken(varMatch[1]) : m[1].trim();
      assert.notEqual(pendingBg.toLowerCase(), siblingBg.toLowerCase(), `is-pending must not share ${state}'s exact background`);
    }
  });
});
