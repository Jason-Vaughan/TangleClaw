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

  // #4405, second review: a late refusal must not take the keys from a field
  // the Operator has moved to. The shell's word is then a notice, not a dialog.
  /**
   * The shell with a late refusal on its way while the Operator types in
   * another field of the page: a textarea on the body, focused, holding `x`.
   * @returns {Promise<object>}
   */
  async function typingElsewhere() {
    const ui = openSlow();
    ui.open();
    ui.pick('flake');
    ui.type('the tab went blank');
    await ui.press();
    ui.closeByButton();
    const other = ui.doc.createElement('textarea');
    other.id = 'otherField';
    other.value = 'x';
    ui.doc.body.appendChild(other);
    other.focus();
    assert.equal(ui.doc.activeElement, other, 'test setup: the Operator is typing elsewhere');
    return Object.assign(ui, {
      other,
      // Found through the tree, as the dialog is: the test DOM's id registry never forgets a removed element.
      notices: () => ui.doc.body.querySelector('.v6-friction-notices'),
      notice: () => { const n = ui.notices(); assert.ok(n, 'the notice is on screen'); return n; },
      noticePart: (sel) => { const node = ui.notice().querySelector(sel); assert.ok(node, `the notice has its ${sel}`); return node; }
    });
  }

  it('refusal while the Operator types in another field: a notice, no dialog, the field keeps its text and the focus, nothing sent again', async () => {
    const ui = await typingElsewhere();
    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    assert.equal(ui.dialog(), null, 'no dialog opened over the field');
    assert.equal(ui.noticePart('.v6-friction-notice-text').text,
      'Your friction line, \u201cthe tab went blank\u201d, was not recorded: Too many friction pings.');
    assert.equal(ui.notice().getAttribute('role'), 'status');
    assert.equal(ui.doc.activeElement, ui.other, 'focus stays in the field');
    assert.equal(ui.other.value, 'x', 'and so does its text');
    assert.equal(ui.sent.length, 1, 'nothing was sent again by itself');
  });

  it('Bring it back: the dialog returns with the refused kind, line, reason and page, focus on the line, the notice gone', async () => {
    const ui = await typingElsewhere();
    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    ui.noticePart('.v6-friction-notice-reopen').dispatch('click');
    assert.ok(ui.dialog(), 'the dialog came back');
    assert.equal(ui.part('input').value, 'the tab went blank');
    assert.equal(ui.part('select').value, 'flake');
    assert.equal(ui.status(), 'Not recorded: Too many friction pings.');
    assert.match(ui.dialog().text, /Sent with this page's address: #\/projects\/tc-lane/, 'the page it was filed from');
    assert.equal(ui.doc.activeElement, ui.part('input'), 'focus is on the line, now that the Operator asked for it');
    assert.equal(ui.notices(), null, 'the notice is gone');
    assert.equal(ui.sent.length, 1, 'nothing was sent again by itself');
  });

  it('Dismiss: the notice goes, nothing opens, the field is untouched', async () => {
    const ui = await typingElsewhere();
    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    ui.noticePart('.v6-friction-notice-dismiss').dispatch('click');
    assert.equal(ui.notices(), null);
    assert.equal(ui.dialog(), null);
    // A synthetic click moves no focus in this DOM; that the browser leaves the field focused is the browser run's to prove.
    assert.equal(ui.doc.activeElement, ui.other, 'the focus record is unchanged');
    assert.equal(ui.other.value, 'x');
  });

  it('two refusals while typing elsewhere: two notices in order; dismissing one keeps the other, which brings back its own line, nothing sent again', async () => {
    const ui = openSlow();
    ui.open();
    ui.pick('flake');
    ui.type('the first');
    await ui.press();
    ui.closeByButton();
    ui.open();
    ui.pick('cli');
    ui.type('the second');
    await ui.press();
    ui.closeByButton();
    const other = ui.doc.createElement('textarea');
    other.value = 'x';
    ui.doc.body.appendChild(other);
    other.focus();
    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    await ui.answer(1, { ok: false, message: 'The server is busy.' });
    const notices = () => ui.doc.body.querySelector('.v6-friction-notices');
    const items = () => notices().querySelectorAll('.v6-friction-notice');
    assert.equal(items().length, 2, 'one notice per refused line');
    assert.deepEqual(items().map((n) => n.querySelector('.v6-friction-notice-text').text), [
      'Your friction line, \u201cthe first\u201d, was not recorded: Too many friction pings.',
      'Your friction line, \u201cthe second\u201d, was not recorded: The server is busy.'
    ], 'in order of arrival');
    assert.equal(ui.dialog(), null, 'no dialog opened over the field');
    items()[0].querySelector('.v6-friction-notice-dismiss').dispatch('click');
    assert.equal(items().length, 1, 'the dismissed one is gone');
    assert.equal(items()[0].querySelector('.v6-friction-notice-text').text,
      'Your friction line, \u201cthe second\u201d, was not recorded: The server is busy.', 'the other stays');
    items()[0].querySelector('.v6-friction-notice-reopen').dispatch('click');
    assert.ok(ui.dialog(), 'the dialog came back');
    assert.equal(ui.part('input').value, 'the second', 'with that notice\'s own line');
    assert.equal(ui.part('select').value, 'cli', 'and its kind');
    assert.equal(ui.status(), 'Not recorded: The server is busy.');
    assert.equal(notices(), null, 'the last notice took the holder with it');
    assert.equal(ui.sent.length, 2, 'nothing was sent again by itself');
  });

  it('the notice repeats the line and the reason as text, never as markup, and teardown takes it away', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('<b>bold</b> line');
    await ui.press();
    ui.closeByButton();
    const other = ui.doc.createElement('input');
    ui.doc.body.appendChild(other);
    other.focus();
    await ui.answer(0, { ok: false, message: '<img src=x onerror=1>' });
    const notices = ui.doc.body.querySelector('.v6-friction-notices');
    assert.ok(notices, 'the notice is on screen');
    assert.equal(notices.querySelector('.v6-friction-notice-text').text,
      'Your friction line, \u201c<b>bold</b> line\u201d, was not recorded: <img src=x onerror=1>');
    assert.equal(notices.querySelectorAll('img').length, 0);
    assert.equal(notices.querySelectorAll('b').length, 0);
    ui.shell.destroy();
    assert.equal(ui.doc.body.querySelector('.v6-friction-notices'), null, 'teardown took the notice away');
  });

  it('focus on a button, not a field: the dialog still comes back on its own', async () => {
    const ui = openSlow();
    ui.open();
    ui.type('the first');
    await ui.press();
    ui.closeByButton();
    assert.equal(ui.doc.activeElement, ui.button(), 'test setup: focus is on the flag, a button');
    await ui.answer(0, { ok: false, message: 'Too many friction pings.' });
    assert.ok(ui.dialog(), 'the dialog came back');
    assert.equal(ui.doc.body.querySelector('.v6-friction-notices'), null, 'and no notice was needed');
  });
});
