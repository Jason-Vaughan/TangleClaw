'use strict';

/*
 * #4118: the Medusa panels opened without ever being seen. `.group-popover`,
 * which hides a popover until it is `.open`, was moved below the rules that
 * show them, and between two rules of equal weight the later one wins. Each
 * rule looked right on its own, so these tests ask which one wins.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadApiHelperGlobals = require('./_api-helper-globals');
const { makeDocument } = require('./_mini-dom');

const L = loadApiHelperGlobals({ loops: true });

describe('#4118 an open Medusa panel is really shown', () => {
  const pub = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
  const SESSION_HTML = pub('session.html');
  const MASTER_HTML = L.tcMasterControlBarMarkup('masterPanel');
  // Each page's sheets, in the order it links them.
  const PAGES = [
    ['the session banner', SESSION_HTML, L.tcMedusaIds(''), ['shared-controls.css', 'session.css']],
    ['the Master bar on a session page', MASTER_HTML, L.tcMedusaIds('masterPanel'), ['shared-controls.css', 'session.css']],
    ['the Master bar on the dashboard', MASTER_HTML, L.tcMedusaIds('masterPanel'), ['shared-controls.css', 'style.css']]
  ];

  /**
   * The value a browser would use for one property of one element: the rule with
   * the most weight, and the later one on a tie. Reads rules that name only the
   * element's own classes and `hidden`, outside `@media`.
   * @param {string[]} sheets - Files under `public/`, in the order the page links them.
   * @param {{classes: string[], hidden: boolean}} element - The element.
   * @param {string} property - A CSS property.
   * @returns {string|null} The winning value, or null when no rule sets it.
   */
  function winner(sheets, element, property) {
    const css = sheets.map(pub).join('\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/@[\w-]+[^{};]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
    let best = { weight: 0, value: null };
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const value = (new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+)`).exec(body) || [])[1];
      if (!value) continue;
      for (const selector of selectors.split(',').map((x) => x.trim())) {
        const parts = selector.match(/\.[\w-]+|\[hidden\]|:not\(\[hidden\]\)/g) || [];
        const applies = parts.join('') === selector && parts.every((x) => (x === '[hidden]' ? element.hidden
          : x === ':not([hidden])' ? !element.hidden : element.classes.includes(x.slice(1))));
        if (applies && parts.length >= best.weight) best = { weight: parts.length, value: value.trim() };
      }
    }
    return best.value;
  }

  /**
   * @param {string} html - Markup.
   * @param {string} id - An element's id.
   * @returns {string[]} The element's classes.
   */
  function classesOf(html, id) {
    const tag = new RegExp(`<[^>]*\\bid="${id}"[^>]*>`).exec(html);
    assert.ok(tag, `${id} is in the markup`);
    return /class="([^"]*)"/.exec(tag[0])[1].split(/\s+/);
  }

  for (const [where, html, ids, sheets] of PAGES) {
    const panels = [ids.peers, ids.panel, ids.loopsPanel].concat(html === SESSION_HTML ? 'permissionRequestsPanel' : []);

    it(`${where}: shown when it opens, gone when it closes`, () => {
      for (const id of panels) {
        const classes = classesOf(html, id);
        assert.equal(winner(sheets, { classes, hidden: false }, 'display'), 'block', `${id} open`);
        assert.equal(winner(sheets, { classes, hidden: true }, 'display'), 'none', `${id} closed`);
      }
    });

    it(`${where}: as wide as the panel rules say, and starting at the control's left edge`, () => {
      const width = (id) => winner(sheets, { classes: classesOf(html, id), hidden: false }, 'min-width');
      assert.deepEqual([width(ids.panel), width(ids.loopsPanel)], ['220px', '260px']);
      for (const id of panels) {
        assert.equal(winner(sheets, { classes: classesOf(html, id), hidden: false }, 'left'), '0',
          `${id}: aligned right, it would start off the screen on a phone's Master bar`);
      }
    });

    it(`${where}: the loops panel hangs from the control, not from the page`, () => {
      const from = html.indexOf(`id="${ids.control}"`);
      const to = html.indexOf(`id="${ids.loopsPanel}"`);
      assert.ok(from > -1 && to > from);
      const between = html.slice(from, to);
      assert.ok((between.match(/<span\b/g) || []).length >= (between.match(/<\/span>/g) || []).length,
        'the control is still open where the loops panel starts');
    });
  }

  it('an ordinary popover still waits for `.open`', () => {
    const display = (classes) => winner(['shared-controls.css', 'session.css'], { classes, hidden: false }, 'display');
    assert.deepEqual([display(['group-popover']), display(['group-popover', 'open'])], ['none', 'block']);
  });

  it('on the Master bar, opening the inbox closes the loops panel under it', async () => {
    const ids = L.tcMedusaLoopIds('masterPanel');
    const { doc, ids: el } = makeDocument([...Object.values(ids).filter(Boolean), 'masterPanelBar']);
    const on = {};
    for (const id of [ids.badge, ids.loopsChip]) el[id].addEventListener = (type, fn) => { on[id] = fn; };
    doc.addEventListener = () => {};
    for (const id of [ids.panel, ids.loopsPanel]) el[id].hidden = true;
    const bar = L.tcCreateMasterControlBar({ doc, rootId: 'masterPanelBar', prefix: 'masterPanel', api: async () => ({ messages: [] }), apiMutate: async () => null });
    bar.mount();
    bar.setMedusa({ state: 'listening', unread: 0, loops: [{ id: 'l1', role: 'target', initiator: 'peer', state: 'halted', round: 1 }] });
    await on[ids.loopsChip]();
    assert.deepEqual([el[ids.loopsPanel].hidden, el[ids.panel].hidden], [false, true]);
    await on[ids.badge]();
    assert.deepEqual([el[ids.loopsPanel].hidden, el[ids.panel].hidden], [true, false]);
  });
});
