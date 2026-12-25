'use strict';

/*
 * The operator's side of view-only access (#3836), run against the mini DOM:
 * what the panel shows, and what each button sends.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const PUBLIC = path.join(__dirname, '..', 'public');
const SOURCE = fs.readFileSync(path.join(PUBLIC, 'view-access-panel.js'), 'utf8');
const MINUTES = { DEFAULT: 60, MIN: 5, MAX: 720 };

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const waiting = { id: 7, project: 'alpha', reason: 'check the page', state: 'waiting', approvedUntil: null, viewingUntil: null };

/**
 * Draw the panel over a scripted API.
 * @param {object} script
 * @param {Array<object|null>} script.lists - One answer per load; the last one repeats
 * @param {(url: string, method: string, body: object) => (object|null)} [script.mutate]
 * @param {{message: string, code: string}} [script.error] - What the API helper last failed with
 * @returns {Promise<{panel: object, root: object, el: Function, sent: Array}>}
 */
async function draw({ lists, mutate = () => ({ ok: true }), error = {} }) {
  const { doc, ids } = makeDocument(['root']);
  const root = withIdParsingInnerHTML(ids.root, doc);
  const sent = [];
  const api = async (url) => { assert.equal(url, '/api/view-access'); return lists.length > 1 ? lists.shift() : lists[0]; };
  Object.assign(api, { lastError: error.message, lastErrorCode: error.code });
  const context = { window: {}, document: doc };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  const panel = context.window.tcCreateViewAccessPanel({
    doc, rootId: 'root', prefix: 'va', api, esc: escHtml,
    apiMutate: async (...args) => { sent.push(args.map((a) => (a && typeof a === 'object' ? { ...a } : a))); return mutate(...args); }
  });
  await panel.load();
  return { panel, root, el: (suffix) => doc.getElementById(`va${suffix}`), sent };
}

describe('the view-only access panel (#3836)', () => {
  it('says so when nobody asks', async () => {
    const { root } = await draw({ lists: [{ minutes: MINUTES, requests: [] }] });
    assert.match(root.innerHTML, /Nobody is asking, and nothing is approved/);
    assert.match(root.innerHTML, /cannot change anything/);
  });

  it('shows who asks and why as plain text', async () => {
    const { root } = await draw({
      lists: [{ minutes: MINUTES, requests: [{ ...waiting, project: '<b>x</b>', reason: '<img src=x onerror="alert(1)">' }] }]
    });
    assert.ok(!root.innerHTML.includes('<img') && !root.innerHTML.includes('<b>x'));
    assert.match(root.innerHTML, /&lt;b&gt;x&lt;\/b&gt;<\/strong> asks: &lt;img/);
  });

  it('offers one hour first, and nothing the server would refuse', async () => {
    const { root } = await draw({ lists: [{ minutes: MINUTES, requests: [waiting] }] });
    const offered = [...root.innerHTML.matchAll(/<option value="(\d+)"( selected)?>/g)];
    assert.deepEqual(offered.filter((o) => o[2]).map((o) => Number(o[1])), [MINUTES.DEFAULT]);
    for (const [, value] of offered) assert.ok(Number(value) >= MINUTES.MIN && Number(value) <= MINUTES.MAX, value);
  });

  it('approves with the password and the time beside the request, and keeps neither', async () => {
    const until = Date.now() + 60 * 60 * 1000;
    const { root, el, sent } = await draw({
      lists: [{ minutes: MINUTES, requests: [waiting] }, { minutes: MINUTES, requests: [{ ...waiting, state: 'approved', approvedUntil: until }] }],
      mutate: () => ({ ok: true, approvedUntil: until })
    });
    const password = el('Password_7');
    password.value = 'the-password';
    el('Minutes_7').value = '240';
    el('Approve_7').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sent, [['/api/view-access/7/approve', 'POST', { password: 'the-password', minutes: 240 }]]);
    assert.equal(password.value, '');
    assert.match(root.innerHTML, /Approved until/);
    assert.match(root.innerHTML, /End now/);
    assert.match(el('Hint').textContent, /^Approved until /);
  });

  it('says why an approval was refused, and stays ready for another try', async () => {
    const { el, panel } = await draw({
      lists: [{ minutes: MINUTES, requests: [waiting] }], mutate: () => null,
      error: { message: 'That password did not match. Nothing was approved.' }
    });
    el('Password_7').value = 'wrong';
    el('Minutes_7').value = '60';
    await panel.approve(7);
    assert.equal(el('Hint').textContent, 'Not approved. That password did not match. Nothing was approved.');
    assert.equal(el('Approve_7').disabled, false);
    assert.equal(el('Password_7').value, '');
  });

  it('declines a request and ends an approval with one click, without a password', async () => {
    const approved = { ...waiting, id: 8, state: 'approved', approvedUntil: Date.now() + 1000, viewingUntil: Date.now() + 1000 };
    const { root, el, sent, panel } = await draw({ lists: [{ minutes: MINUTES, requests: [waiting, approved] }] });
    assert.match(root.innerHTML, /A view-only session is open until/);
    assert.equal(el('Approve_8'), null);
    await panel.end(7);
    await panel.end(8);
    assert.deepEqual(sent, [['/api/view-access/7/revoke', 'POST'], ['/api/view-access/8/revoke', 'POST']]);
    assert.match(el('Hint').textContent, /^Ended\./);
  });

  it('explains itself where no login is asked for, and does not hide another failure', async () => {
    for (const code of ['LOGIN_GATE_REQUIRED', 'GATE_FALLBACK']) {
      const { root } = await draw({ lists: [null], error: { code, message: 'x' } });
      assert.match(root.innerHTML, /does not ask for a sign-in right now/);
    }
    const { root } = await draw({ lists: [null], error: { code: 'INTERNAL_ERROR', message: '<i>broken</i>' } });
    assert.match(root.innerHTML, /Could not check view-only access: &lt;i&gt;broken/);
  });

  it('is loaded by the dashboard before the script that draws Settings', () => {
    const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
    assert.ok(html.indexOf('/view-access-panel.js') > 0 && html.indexOf('/view-access-panel.js') < html.indexOf('/ui.js'));
  });
});
