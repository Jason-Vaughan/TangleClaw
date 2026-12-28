'use strict';
// #4405: a refusal that arrives after the Report Friction dialog (#3551) was
// closed must still be seen. The dialog hands a late answer back to the shell
// with the line it is about; the shell brings the dialog back with that line
// and the reason when none is open, or tells an open one about the earlier
// line without touching its own line, choice, status or focus. A late
// success needs nothing on screen, nothing is ever sent again by itself, and
// once the shell is gone there is no screen to tell. Mounts the real shipped
// `public/v6-shell.js` through `test/helpers/v6-shell.js`; no server.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { mountShell, TWO_GROUP_TREE } = require('./helpers/v6-shell');

const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The shell with Report Friction over a server that answers each send only
 * when told to, by its order of sending, so answers can come late and out of
 * order.
 * @returns {object}
 */
function openSlow() {
  const sent = [];
  const waiting = [];
  const m = mountShell({ tree: TWO_GROUP_TREE, storage: null, initialHash: '#/projects/tc-lane' });
  m.shell.setFrictionReporter((r) => { sent.push(r); return new Promise((resolve) => waiting.push(resolve)); });
  const dialog = () => m.doc.body.querySelector('.modal-backdrop');
  // A missing dialog or paragraph is a named failure, never a dereference of null.
  const onScreen = () => { const d = dialog(); assert.ok(d, 'the Report Friction dialog is on screen'); return d; };
  const part = (sel) => { const node = onScreen().querySelector(sel); assert.ok(node, `the dialog has its ${sel}`); return node; };
  const paragraph = (id) => {
    const p = Array.from(onScreen().querySelectorAll('p')).find((node) => node.id === id);
    assert.ok(p, `the dialog has its paragraph #${id}`);
    return p;
  };
  return Object.assign(m, {
    sent,
    dialog,
    part,
    button: () => m.doc.getElementById('v6ReportFriction'),
    open: () => m.doc.getElementById('v6ReportFriction').dispatch('click'),
    type: (text) => { const line = part('input'); if (!line.readOnly && !line.disabled) line.value = text; },
    pick: (value) => { const kind = part('select'); if (!kind.disabled) kind.value = value; },
    press: async () => { part('form').dispatch('submit'); await settle(); },
    closeByButton: () => part('.btn-secondary').dispatch('click'),
    closeByBackdrop: () => dialog().dispatch('click'),
    answer: async (index, result) => { waiting[index](result); await settle(); },
    status: () => paragraph('v6FrictionStatus').text,
    earlier: () => paragraph('v6FrictionEarlier').text
  });
}

describe('#4405 — Report Friction: a refusal that comes after the dialog was closed is still seen', () => {
  it('refusal after Close: the dialog is back with the refused kind, line and reason, focus on the line, nothing sent again', async () => {
    const ui = openSlow();
    ui.open();
    ui.pick('flake');
    ui.type('the tab went blank');
    await ui.press();
    ui.closeByButton();
    assert.equal(ui.dialog(), null, 'test setup: closed while the line is on its way');
    assert.equal(ui.doc.activeElement, ui.button(), 'closing gave focus back to the button');

    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    assert.ok(ui.dialog(), 'the dialog came back');
    assert.equal(ui.part('input').value, 'the tab went blank', 'the refused line is in the box again');
    assert.equal(ui.part('select').value, 'flake', 'with the kind it was sent as');
    assert.equal(ui.status(), 'Not recorded: Too many friction pings.');
    assert.equal(ui.earlier(), '');
    assert.match(ui.dialog().text, /Sent with this page's address: #\/projects\/tc-lane/, 'the page it was filed from');
    assert.equal(ui.doc.activeElement, ui.part('input'), 'focus is on the line');
    assert.equal(ui.part('.btn-primary').disabled, false, 'Send is free');
    assert.equal(ui.sent.length, 1, 'nothing was sent again by itself');

    ui.type('the tab went blank twice');
    await ui.press();
    await ui.answer(1, { ok: true });
    assert.deepEqual(ui.sent.map((r) => [r.kind, r.summary, r.route]),
      [['flake', 'the tab went blank', '#/projects/tc-lane'], ['flake', 'the tab went blank twice', '#/projects/tc-lane']]);
    assert.equal(ui.status(), 'Recorded. Thank you.');
  });

  it('refusal after a click on the backdrop closed it: the same return', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('it broke');
    await ui.press();
    ui.closeByBackdrop();
    assert.equal(ui.dialog(), null);
    await ui.answer(0, { ok: false, message: 'Say what got in the way.' });
    assert.equal(ui.part('input').value, 'it broke');
    assert.equal(ui.status(), 'Not recorded: Say what got in the way.');
  });

  it('a success after Close opens nothing: there is nothing to say', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('all fine');
    await ui.press();
    ui.closeByButton();
    await ui.answer(0, { ok: true });
    assert.equal(ui.dialog(), null, 'no dialog came back');
    assert.equal(ui.doc.activeElement, ui.button(), 'focus stayed where Close put it');
    assert.equal(ui.sent.length, 1);
  });

  it('refusal while the Operator already has the dialog open again: told as an earlier line, the new line, choice, status and focus untouched', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('the first');
    await ui.press();
    ui.closeByButton();
    ui.open();
    ui.pick('cli');
    ui.type('a newer line');
    assert.equal(ui.status(), '', 'test setup: the new dialog has no status yet');

    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    assert.equal(ui.part('input').value, 'a newer line', 'the new line is not touched');
    assert.equal(ui.part('select').value, 'cli', 'nor the new choice');
    assert.equal(ui.status(), '', 'nor the new dialog\'s own status');
    assert.equal(ui.earlier(), 'An earlier line, \u201cthe first\u201d, was not recorded: Too many friction pings.',
      'the refusal names the earlier line it is about');
    assert.equal(ui.doc.activeElement, ui.part('input'), 'focus stays on the line');
    assert.equal(ui.sent.length, 1, 'nothing was sent again by itself');
    assert.equal(ui.doc.body.querySelectorAll('.modal-backdrop').length, 1, 'one dialog, not two');
  });

  it('answers out of order: a late refusal of the earlier line never displaces the newer line\'s own status', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('the first');
    await ui.press();
    ui.closeByButton();
    ui.open();
    ui.type('the second');
    await ui.press();
    assert.equal(ui.sent.length, 2);

    await ui.answer(1, { ok: true });
    assert.equal(ui.status(), 'Recorded. Thank you.');
    assert.equal(ui.part('input').value, '');
    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    assert.equal(ui.status(), 'Recorded. Thank you.', 'the newer status stands');
    assert.equal(ui.earlier(), 'An earlier line, \u201cthe first\u201d, was not recorded: Too many friction pings.');
    assert.equal(ui.part('input').value, '', 'the box is not refilled over the Operator\'s newer work');
    assert.equal(ui.sent.length, 2);
  });

  it('answers out of order the other way: the earlier refusal stays while the newer line\'s success arrives', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('the first');
    await ui.press();
    ui.closeByButton();
    ui.open();
    ui.type('the second');
    await ui.press();
    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    assert.equal(ui.status(), 'Sending…', 'the newer line is still on its way');
    assert.match(ui.earlier(), /An earlier line, \u201cthe first\u201d, was not recorded/);
    await ui.answer(1, { ok: true });
    assert.equal(ui.status(), 'Recorded. Thank you.');
    assert.match(ui.earlier(), /An earlier line, \u201cthe first\u201d, was not recorded/, 'the word about the earlier line is still there');
  });

  it('after the shell is torn down, a late refusal brings nothing back and throws nothing', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('the first');
    await ui.press();
    ui.closeByButton();
    ui.shell.destroy();
    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    assert.equal(ui.dialog(), null);
  });

  it('a dialog open at teardown is closed, and its late refusal brings nothing back either', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('the first');
    await ui.press();
    ui.shell.destroy();
    assert.equal(ui.dialog(), null, 'teardown closed it');
    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    assert.equal(ui.dialog(), null);
  });

  it('the reason and the line come back as text, never as markup', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('<b>bold</b>');
    await ui.press();
    ui.closeByButton();
    await ui.answer(0, { ok: false, message: '<img src=x onerror=alert(1)>' });
    assert.equal(ui.status(), 'Not recorded: <img src=x onerror=alert(1)>');
    assert.equal(ui.part('input').value, '<b>bold</b>');
    for (const node of [ui.dialog(), ...['p', 'form', 'div'].flatMap((t) => Array.from(ui.dialog().querySelectorAll(t)))]) {
      assert.equal(node.innerHTML, '', 'nothing in the dialog is written as markup');
    }
  });
  it('the page moved on while the line was on its way: the refusal brings the line back naming the page it was filed from', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('the sidebar hid the button');
    await ui.press();
    ui.closeByButton();
    ui.win.location.hash = '#/projects/medusa';
    await settle();
    assert.equal(ui.dialog(), null, 'test setup: closed, and the shell is on another page');

    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    assert.ok(ui.dialog(), 'the dialog came back on the new page');
    assert.equal(ui.part('input').value, 'the sidebar hid the button');
    assert.equal(ui.status(), 'Not recorded: Too many friction pings.');
    assert.match(ui.dialog().text, /Sent with this page's address: #\/projects\/tc-lane/, 'it still names the page the line was filed from');
    assert.doesNotMatch(ui.dialog().text, /#\/projects\/medusa/);
    await ui.press();
    assert.deepEqual(ui.sent.map((r) => [r.summary, r.route]),
      [['the sidebar hid the button', '#/projects/tc-lane'], ['the sidebar hid the button', '#/projects/tc-lane']],
      'sent again by the Operator, for the page it was about');
  });
});
