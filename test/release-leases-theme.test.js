'use strict';

/*
 * The Release Leases panel brings its own stylesheet (`injectStyles()` in
 * public/release-leases.js), so the guards that read the shared stylesheets
 * never see it. That is how its fields stayed at 32px (#3960) and its colours
 * too pale for the light theme (#4088). This runs the real panel script and
 * checks the stylesheet it injects against the page's own palettes. Whether an
 * element really gets a rule needs a browser; these are the values themselves.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument } = require('./_mini-dom');

const PANEL_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'release-leases.js'), 'utf8');
const PAGE_CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
const THEMES = [':root', '[data-theme="light"]', '[data-theme="high-contrast"]'];
/** What the panel's text stands on: the leases table on the page, the rest on cards. */
const SURFACES = ['--bg', '--card-bg'];
const CONTRAST_FLOOR = 4.5;
const TOUCH_FLOOR = 44;

/**
 * Split a flat stylesheet into rules. No at-rules: the panel has none.
 * @param {string} css
 * @returns {Array<{selectors: string[], props: Object<string, string>}>}
 */
function rulesOf(css) {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
    selectors: selectors.split(',').map((s) => s.trim()),
    props: Object.fromEntries(body.split(';').filter((d) => d.includes(':')).map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()]))
  }));
}

/**
 * Run the panel script on an empty page and read the stylesheet it adds.
 * @returns {string}
 */
function injectedCss() {
  const { doc } = makeDocument(['fleetRecoveryToggle', 'fleetRecoveryPanel']);
  doc.head = doc.createElement('head');
  const page = { document: doc, tcFetch: async () => ({ ok: false, status: 503, json: async () => ({}) }) };
  page.window = page;
  vm.runInNewContext(PANEL_SRC, page);
  const style = doc.head.childNodes.find((n) => n.id === 'releaseLeasesStyles');
  assert.ok(style, 'the panel added its stylesheet');
  return style.textContent;
}

const PANEL_RULES = rulesOf(injectedCss());
const PAGE_RULES = rulesOf(PAGE_CSS);

/**
 * Every custom property in force on the panel in one theme.
 * @param {string} theme
 * @returns {Object<string, string>}
 */
function tokensIn(theme) {
  const scopes = [':root', theme, '.release-leases-panel', `${theme} .release-leases-panel`];
  const out = {};
  for (const scope of scopes) {
    for (const rule of [...PAGE_RULES, ...PANEL_RULES].filter((r) => r.selectors.includes(scope))) {
      for (const [name, value] of Object.entries(rule.props)) if (name.startsWith('--')) out[name] = value;
    }
  }
  return out;
}

/**
 * WCAG contrast ratio between two `#rrggbb` colours.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function contrast(a, b) {
  const [hi, lo] = [a, b].map((hex) => {
    const [r, g, blue] = hex.match(/[0-9a-f]{2}/gi).map((pair) => parseInt(pair, 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
  }).sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('the Release Leases panel\'s own stylesheet', () => {
  it('gives every field and dropdown the 44px touch floor (#3960)', () => {
    for (const control of ['input', 'select', 'textarea']) {
      const heights = PANEL_RULES.filter((r) => r.selectors.includes(`.release-leases-panel ${control}`) && r.props['min-height']).map((r) => parseFloat(r.props['min-height']));
      assert.ok(heights.length > 0 && heights.every((h) => h >= TOUCH_FLOOR), `${control}: ${heights}`);
    }
    for (const rule of PANEL_RULES.filter((r) => r.selectors.some((s) => /\.btn|button/.test(s)))) {
      for (const prop of ['min-height', 'height', 'max-height']) assert.equal(rule.props[prop], undefined, `buttons keep the page's own 44px: ${rule.selectors}`);
    }
  });

  for (const theme of THEMES) {
    it(`has only readable text colours in ${theme} (#4088)`, () => {
      const tokens = tokensIn(theme);
      const coloured = PANEL_RULES.filter((r) => r.props.color && r.props.color !== 'inherit' && r.selectors.some((s) => !s.startsWith('[data-theme') || s.startsWith(theme)));
      assert.ok(coloured.length >= 7, 'badges, notices and placeholders are all found');
      for (const rule of coloured) {
        const token = /^var\((--[\w-]+)\)$/.exec(rule.props.color);
        assert.ok(token && /^#[0-9a-f]{6}$/i.test(tokens[token[1]] || ''), `${rule.selectors}: "${rule.props.color}" is a colour this theme sets`);
        for (const surface of SURFACES) {
          const ratio = contrast(tokens[token[1]], tokens[surface]);
          assert.ok(ratio >= CONTRAST_FLOOR, `${rule.selectors} on ${surface}: ${ratio.toFixed(2)}:1`);
        }
      }
    });
  }

  it('darkens the green buttons in the light theme, but not while one is pressed', () => {
    const green = PANEL_RULES.filter((r) => r.selectors.some((s) => s.includes('.btn-primary')));
    assert.deepEqual(green.map((r) => [r.selectors, r.props.color]), [[['[data-theme="light"] .release-leases-panel .btn-primary:not(:active)'], 'var(--rl-ok)']],
      'a pressed button keeps the page\'s white on green');
  });
});
