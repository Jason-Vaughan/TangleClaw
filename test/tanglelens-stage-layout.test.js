'use strict';

/**
 * The TangleLens presenter window on a narrow screen (#3900) and its question
 * block (#4042), read from the stylesheet's text. This proves the rules are
 * there, win over the rules they replace, fit the elements the script builds,
 * and cannot match in the audience window. It cannot prove where a browser
 * puts the boxes: a change to these rules needs a new browser run.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-stage.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const NARROW = '@media (max-width: 760px) {';
const MEDIUM = '@media (max-width: 1100px) {';
const CANVAS = '.tanglelens-deck .tanglelens-stage-slot .tanglelens-canvas';
const BUMPER = '.tanglelens-deck .tanglelens-stage-slot .tanglelens-qr.is-bumper';
const QA = '.tanglelens-presenter-qa';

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
const medium = splitBlock(outside, MEDIUM);
const narrow = rulesOf(inside);
const wide = rulesOf(medium.outside);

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

/**
 * @param {object} node - From `element`.
 * @param {string} selector - Tags, classes, attributes, and the joints ` `, `>` and `+`. Any other form fails the test.
 * @returns {boolean}
 */
function matches(node, selector) {
  const parts = selector.match(/[>+]|[^\s>+]+/g);
  const last = parts.pop();
  const bits = last.match(/\*|\.[\w-]+|\[[\w-]+(?:="[^"]*")?\]|^\w+/g) || [];
  assert.equal(bits.join(''), last, `${selector} is not a form this test can read`);
  const fits = bits.every((bit) => {
    if (bit === '*') return true;
    if (bit[0] === '.') return (node.attrs.class || '').split(' ').includes(bit.slice(1));
    if (bit[0] !== '[') return node.tag === bit;
    const [, name, value] = bit.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    return name in node.attrs && (value === undefined || node.attrs[name] === value);
  });
  if (!fits || parts.length === 0) return fits;
  const joint = /^[>+]$/.test(parts[parts.length - 1]) ? parts.pop() : ' ';
  const rest = parts.join(' ');
  const siblings = node.parent ? node.parent.children : [];
  if (joint === '+') return siblings.indexOf(node) > 0 && matches(siblings[siblings.indexOf(node) - 1], rest);
  for (let up = node.parent; up; up = joint === '>' ? null : up.parent) if (matches(up, rest)) return true;
  return false;
}

/**
 * @param {string} tag
 * @returns {object} The part of a page element that the question script uses.
 */
function element(tag) {
  const node = {
    tag,
    attrs: {},
    children: [],
    parent: null,
    textContent: '',
    value: '',
    get firstChild() { return node.children[0] || null; },
    setAttribute(name, value) { node.attrs[name] = String(value); },
    getAttribute: (name) => (name in node.attrs ? node.attrs[name] : null),
    addEventListener() {},
    appendChild(child) { child.parent = node; node.children.push(child); return child; },
    removeChild(child) { node.children = node.children.filter((item) => item !== child); return child; },
    all: () => node.children.flatMap((child) => [child, ...child.all()]),
    querySelectorAll: (selector) => node.all().filter((child) => matches(child, selector)),
    querySelector: (selector) => node.querySelectorAll(selector)[0] || null
  };
  return node;
}

/**
 * Run the real question script until it shows a card of each of its four kinds, and two of one kind.
 * @returns {Promise<{block: object, deck: object, relay: {down: boolean}}>} `relay.down` makes the stage refuse a change.
 */
async function questionBlock() {
  const sandbox = { console, URL };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-presenter-qa.js'), 'utf8'), sandbox);
  const question = (id, status, epistemicStatus) => ({
    id, status, epistemicStatus, participantName: 'Ada', question: 'What was the gate pass rate?', draftAnswerMarkdown: '16/16.',
    citations: [{ evidenceId: 'metric:gate', type: 'metric', label: 'Gate', url: '' }], suggestedChartAction: { targetChartId: 'chart-gate', targetKey: 'gate' }
  });
  const questions = [question('a', 'pending_review', 'unverified'), question('b', 'pending_review', 'verified'), question('c', 'pending_review', 'verified'), question('d', 'dismissed', 'verified'), question('e', 'pending_review', 'inferred')];
  const relay = { down: false };
  let stage = { sceneIndex: 0, scenes: [] };
  const page = element('body');
  const deck = sandbox.tcCreatePresenterQa({
    document: { createElement: element, body: page },
    mount: page,
    storage: null,
    every() { return 1; },
    cancel() {},
    readStage: async () => stage,
    async request(method, url, payload) {
      if (method === 'GET') return { status: 200, body: { questions } };
      if (url.endsWith('/stage-state')) {
        if (relay.down) return { status: 503, body: {} };
        stage = payload.state;
        return { status: 200, body: { state: stage } };
      }
      const item = questions.find(({ id }) => url.includes(`/${id}/`));
      item.status = payload.action === 'dismiss' ? 'dismissed' : 'approved';
      return { status: 200, body: { question: item } };
    }
  });
  await deck.refresh();
  await deck.approveAndProject('c');
  const block = page.children[0];
  assert.deepEqual(block.querySelectorAll('article').map((card) => card.attrs['data-qa-kind']), ['drafting', 'review', 'review', 'projected', 'dismissed']);
  return { block, deck, relay };
}

/** @type {Array<[string, Object<string, string>]>} Each selector of the sheet that names the block, by itself, with its declarations. */
const own = Object.entries(wide).flatMap(([list, rule]) => list.split(', ').filter((selector) => selector.includes(QA)).map((selector) => [selector, rule]));

describe('TangleLens presenter question block (#4042)', () => {
  it('is a panel of the deck, in line with the two above it', () => {
    const edge = wide['.tanglelens-deck-body'].padding;
    assert.match(edge, /^\d+px$/);
    assert.equal(wide[QA].margin, `0 ${edge} ${edge}`, 'the deck body already leaves its padding above the block');
    assert.equal(wide[QA].padding, wide['.tanglelens-private'].padding);
    assert.equal(wide[QA].background, wide['.tanglelens-canvas'].background);
    assert.equal(wide[QA].border, wide['.tanglelens-canvas'].border);
  });

  it('takes its buttons, the chosen one, and its heading from the deck', async () => {
    assert.ok(wide[`.tanglelens-deck-bar button, .tanglelens-thumb, ${QA} button`]);
    assert.ok(wide[`.tanglelens-thumb.is-active, ${QA} [aria-pressed="true"]`]);
    assert.ok(wide[`.tanglelens-preview-label, .tanglelens-private-label, ${QA} h2`]);
    const { block } = await questionBlock();
    const alone = Object.entries(wide).filter(([list]) => list.split(', ').every((selector) => selector.includes(QA)));
    for (const button of block.querySelectorAll('button')) {
      const looks = alone.filter(([list]) => list.split(', ').some((selector) => matches(button, selector))).flatMap(([, rule]) => Object.keys(rule));
      assert.deepEqual(looks.filter((name) => !/^(display|margin(-\w+)?)$/.test(name)), [], 'the block may place a button, not restyle it');
    }
  });

  it('has a rule for all that the script builds, and none for what it does not', async () => {
    const { block } = await questionBlock();
    const built = [block, ...block.all()];
    for (const [selector] of own) assert.ok(built.some((node) => matches(node, selector)), `${selector} fits nothing`);
    const bare = built.filter((node) => !own.some(([selector]) => !selector.endsWith('*') && matches(node, selector)));
    assert.deepEqual([...new Set(bare.map((node) => `${node.tag} ${Object.keys(node.attrs)}`))], ['div data-qa-list'], 'only the plain wrapper of the cards needs no rule');
  });

  it('puts the groups four in a row, then two, then one', () => {
    assert.equal(wide[QA].display, 'grid');
    assert.equal(wide[QA]['grid-template-columns'], 'repeat(4, minmax(0, 1fr))');
    assert.deepEqual(rulesOf(medium.inside), { [QA]: { 'grid-template-columns': 'repeat(2, minmax(0, 1fr))' } });
    assert.ok(outside.lastIndexOf(`\n${QA} {`) < medium.start, 'both rules weigh the same, so the narrower one has to come last');
    assert.deepEqual(narrow[`.tanglelens-deck ${QA}`], { 'grid-template-columns': 'minmax(0, 1fr)' });
  });

  it('gives the lines above the groups the whole width, and the groups a row of their own', async () => {
    const { block } = await questionBlock();
    const span = Object.keys(wide).find((list) => wide[list]['grid-column'] === '1 / -1');
    const lines = block.children.filter((node) => span.split(', ').some((selector) => matches(node, selector)));
    assert.deepEqual(lines.map((node) => Object.keys(node.attrs)[0] || node.tag), ['h2', 'data-qa-session', 'data-qa-reports', 'data-qa-qr', 'data-qa-status']);
    const first = block.querySelector('[data-qa-group]');
    assert.ok(matches(first, `${QA} > [data-qa-group="drafting"]`));
    assert.equal(wide[`${QA} > [data-qa-group="drafting"]`]['grid-column-start'], '1', 'else it stands beside a retry button');
  });

  it('breaks long text and holds every box inside the panel', () => {
    assert.equal(wide[QA]['overflow-wrap'], 'anywhere');
    assert.equal(wide[`${QA} textarea`].width, '100%');
    assert.equal(wide[`${QA} textarea`].resize, 'vertical', 'a box dragged sideways would leave its card');
    assert.equal(wide[`${QA} input`].width, '100%');
    assert.equal(wide[`${QA} > [data-qa-qr]`]['flex-wrap'], 'wrap');
    for (const [selector, rule] of own) {
      assert.match(rule.width || '100%', /^(100%|fit-content)$/, selector);
      assert.equal(rule['min-width'] || rule['white-space'] || rule.position, undefined, selector);
    }
  });

  it('takes the retry buttons away while they are idle, and shows one the script fills', async () => {
    const { block, deck, relay } = await questionBlock();
    const [hidden] = own.find(([, rule]) => rule.display === 'none');
    const retry = block.querySelector('[data-qa-retry-clear]');
    const recover = block.querySelector('[data-qa-recover]');
    assert.deepEqual([retry, recover].map((node) => [node.textContent, matches(node, hidden)]), [['', true], ['', true]]);
    assert.deepEqual(block.all().filter((node) => matches(node, hidden)), [retry, recover]);
    relay.down = true;
    await deck.dismiss('c');
    assert.deepEqual([retry.textContent, matches(retry, hidden)], ['Retry clearing the stage', false]);
  });

  it('keeps the line of the message, so the cards stay where they are', () => {
    const line = CSS.match(/#tanglelensStage \{[^}]*font: \d+px\/([\d.]+) /)[1];
    assert.equal(wide[`${QA} > [data-qa-status]`]['min-height'], `${line}em`);
  });
});

describe('TangleLens picked metric row (#3893)', () => {
  const PICKED = 'button.tanglelens-bar[aria-pressed="true"] .tanglelens-bar-label, button.tanglelens-node[aria-pressed="true"] .tanglelens-bar-label';
  const TICK = PICKED.split(', ').map((selector) => `${selector}::before`).join(', ');

  it('has the colour of a chosen thumbnail and a tick, which also shows without colours', () => {
    assert.equal(wide[PICKED].color, wide[`.tanglelens-thumb.is-active, ${QA} [aria-pressed="true"]`].color);
    assert.match(wide[TICK].content, /^"\u2713\\00a0"/);
    assert.match(wide[TICK].content, /\/ ""$/, 'a screen reader says pressed, not the tick as well');
    assert.match(CSS, /::before \{\s*content: "\u2713\\00a0";\s*content: /, 'a browser that does not know the silent form still shows the tick');
  });

  it('leaves the outline to focus and to the spotlight', () => {
    const rules = Object.entries(wide).filter(([selector]) => selector.includes('[aria-pressed="true"] .tanglelens-bar-label'));
    assert.equal(rules.length, 2);
    for (const [selector, rule] of rules) assert.deepEqual(Object.keys(rule).filter((name) => /outline|shadow|background/.test(name)), [], selector);
  });
});
