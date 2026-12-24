'use strict';

/**
 * The TangleLens presenter window on a narrow screen (#3900), read from the
 * stylesheet's text. This proves the rules are there, win over the rules they
 * replace, and cannot match in the audience window. It cannot prove where a
 * browser puts the boxes: a change to these rules needs a new browser run.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-stage.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const NARROW = '@media (max-width: 760px) {';
const CANVAS = '.tanglelens-deck .tanglelens-stage-slot .tanglelens-canvas';
const BUMPER = '.tanglelens-deck .tanglelens-stage-slot .tanglelens-qr.is-bumper';

/**
 * @param {string} css - Comment-free CSS. A nested block is not supported.
 * @returns {Object<string, Object<string, string>>} Declarations by selector text. A later rule wins.
 */
function rulesOf(css) {
  const rules = {};
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const key = selector.trim().replace(/\s+/g, ' ');
    const pairs = body.split(';').filter((line) => line.includes(':')).map((line) => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
    });
    rules[key] = Object.assign(rules[key] || {}, Object.fromEntries(pairs));
  }
  return rules;
}

/**
 * @param {string} css - Comment-free CSS.
 * @param {string} opening - The block's first line, up to and including its brace.
 * @returns {{start: number, inside: string, outside: string}} The block's text, and the sheet without the block.
 */
function splitBlock(css, opening) {
  const start = css.indexOf(opening);
  assert.notEqual(start, -1, `${opening} is missing`);
  assert.equal(css.indexOf(opening, start + 1), -1, `${opening} appears twice`);
  let end = start + opening.length;
  for (let depth = 1; depth > 0; end += 1) {
    assert.ok(end < css.length, `${opening} is not closed`);
    if (css[end] === '{') depth += 1;
    if (css[end] === '}') depth -= 1;
  }
  return { start, inside: css.slice(start + opening.length, end - 1), outside: css.slice(0, start) + css.slice(end) };
}

const { start, inside, outside } = splitBlock(CSS, NARROW);
const narrow = rulesOf(inside);
const wide = rulesOf(outside);

describe('TangleLens presenter layout on a narrow screen (#3900)', () => {
  it('puts the private panel under the preview, in the order of the page', () => {
    assert.deepEqual(narrow['.tanglelens-deck-body'], { 'grid-template-columns': 'minmax(0, 1fr)' });
    assert.equal(wide['.tanglelens-deck-body']['grid-template-columns'], 'minmax(0, 1.4fr) minmax(280px, 0.8fr)');
    assert.ok(outside.lastIndexOf('.tanglelens-deck-body {') < start, 'both rules weigh the same, so the narrow one has to come last');
    assert.doesNotMatch(inside, /[\s;{]order\s*:/);
  });

  it('lets the preview grow with its scene, so nothing runs over the private panel', () => {
    const canvas = narrow[CANVAS];
    assert.equal(canvas['aspect-ratio'], 'auto');
    assert.equal(canvas['min-height'], '0');
    assert.equal(canvas['max-height'], 'none');
    assert.equal(canvas.padding, '16px 18px');
    assert.equal(canvas.gap, '10px');
    assert.equal(canvas['overflow-wrap'], 'anywhere', 'inherited by the headline, the answer and the labels');
    assert.deepEqual(narrow[`${CANVAS} .tanglelens-headline`], { 'min-width': '0', 'font-size': 'clamp(20px, 6vw, 28px)' });
  });

  it('keeps a chart label closer to its own bar than to the one before', () => {
    const row = narrow[`${CANVAS} .tanglelens-bar, ${CANVAS} .tanglelens-node`];
    assert.deepEqual(row, { 'grid-template-columns': 'minmax(0, 1fr)', gap: '4px' });
    assert.ok(parseInt(row.gap, 10) < parseInt(wide['.tanglelens-chart'].gap, 10));
  });

  it('fits the full-size QR inside the preview', () => {
    assert.deepEqual(narrow[BUMPER], { gap: '10px', padding: '16px', overflow: 'hidden' });
    assert.equal(narrow[`${BUMPER} .tanglelens-qr-caption`]['font-size'], '18px');
    assert.equal(narrow[`${BUMPER} .tanglelens-qr-svg`].width, 'min(100%, 160px)');
  });

  it('leaves the audience window alone', () => {
    for (const selector of Object.keys(narrow).flatMap((list) => list.split(','))) {
      assert.match(selector.trim(), /^\.tanglelens-deck(-body$| )/, 'only the presenter window has a deck');
    }
    assert.doesNotMatch(inside, /tanglelens-audience/);
    assert.deepEqual(wide['.tanglelens-audience-frame'], { 'min-height': '100%', display: 'grid', 'place-items': 'center', padding: '24px', background: '#07080c' });
    assert.deepEqual(wide['.tanglelens-canvas'], {
      'aspect-ratio': '16 / 9', width: 'min(100vw, calc(100vh * 16 / 9))', 'max-height': '100vh', 'box-sizing': 'border-box', display: 'flex',
      'flex-direction': 'column', gap: '16px', padding: '36px 48px', background: '#10141c', color: '#f4f7fb', border: '1px solid #2a3344'
    });
    assert.deepEqual(wide['.tanglelens-headline'], { margin: '0', 'font-size': '40px', 'line-height': '1.15', 'font-weight': '700' });
    assert.deepEqual(wide['.tanglelens-bar, .tanglelens-node'], { display: 'grid', 'grid-template-columns': '180px 1fr', gap: '12px', 'align-items': 'center' });
    assert.equal(wide['.tanglelens-qr.is-bumper .tanglelens-qr-svg'].width, 'min(52vh, 420px)');
  });
});
