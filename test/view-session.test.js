'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const view = require('../lib/view-session');
const { build, pick } = require('../lib/view-session-answers');
const { stripOwnCookies } = require('../lib/auth-session');

const TOKEN = 'a'.repeat(64);
const session = { requestId: 1 };

describe('the view-only rule (#3836)', () => {
  /**
   * Judge one request, live unless the test says otherwise.
   * @param {object} [over]
   * @returns {object}
   */
  const judge = (over = {}) => view.judge({
    values: [TOKEN], method: 'GET', loginInForce: true, resolve: () => session, ...over
  });

  it('lets a live session read, and only read', () => {
    assert.deepEqual(judge(), { action: 'allow', session });
    assert.equal(judge({ method: 'HEAD' }).action, 'allow');
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'BREW']) {
      const verdict = judge({ method });
      assert.equal(verdict.status, 403, method);
      assert.equal(verdict.code, 'VIEW_ONLY', method);
    }
  });

  it('refuses every value that is not one well-formed token, without asking the store', () => {
    const asked = [];
    for (const values of [[''], ['a'.repeat(63)], ['A'.repeat(64)], [`${TOKEN} `], [TOKEN, TOKEN], ['', TOKEN]]) {
      const verdict = judge({ values, resolve: (token) => { asked.push(token); return session; } });
      assert.equal(verdict.status, 401, JSON.stringify(values));
      assert.equal(verdict.code, 'VIEW_SESSION_INVALID');
    }
    assert.deepEqual(asked, []);
  });

  it('refuses a live session where no login is in force', () => {
    for (const loginInForce of [false, undefined, 'armed']) assert.equal(judge({ loginInForce }).status, 401, String(loginInForce));
  });

  it('refuses when the store knows no such session, or cannot answer', () => {
    assert.equal(judge({ resolve: () => null }).status, 401);
    const verdict = judge({ resolve: () => { throw new Error('the store is away'); } });
    assert.equal(verdict.status, 401);
    assert.equal(verdict.error, 'the store is away');
    assert.ok(!verdict.message.includes('the store is away'));
  });

  it('finds the cookie whatever it is worth, and wherever it stands', () => {
    assert.deepEqual(view.cookieValues(undefined), []);
    assert.deepEqual(view.cookieValues('tc_session=x; other=tc_view'), []);
    assert.deepEqual(view.cookieValues('tc_view'), ['']);
    assert.deepEqual(view.cookieValues('tc_view='), ['']);
    assert.deepEqual(view.cookieValues(`tc_session=x;tc_view=${TOKEN} ; tc_view=b`), [TOKEN, 'b']);
    assert.equal(view.isViewRequest({ headers: { cookie: 'a=b; tc_view=' } }), true);
    assert.equal(view.isViewRequest({ headers: {} }), false);
  });

  it('takes every other identity off the request', () => {
    const headers = {
      host: 'localhost', accept: '*/*', cookie: 'tc_session=x', authorization: 'Bearer x', 'x-csrf-token': 'x',
      'x-tangleclaw-project-id': '1', 'x-tangleclaw-launch-id': 'x', 'x-tangleclaw-cli': '1', 'x-tangleclaw-added-later': 'x'
    };
    view.dropOtherIdentity(headers);
    assert.deepEqual(headers, { host: 'localhost', accept: '*/*' });
  });

  it('never lists a route that carries credentials, what people wrote, or a way into another service', () => {
    for (const pattern of view.API_ROUTES) {
      for (const never of view.NEVER) assert.doesNotMatch(pattern, never, pattern);
    }
  });

  it('has one answer for every listed route, and none besides', () => {
    const answers = build({ version: () => '1', health: async () => ({ status: 200, body: {} }) });
    assert.deepEqual(Object.keys(answers).sort(), [...view.API_ROUTES].sort());
  });

  it('knows the two pages and no other', () => {
    assert.equal(view.pageFor('/'), '/index.html');
    assert.equal(view.pageFor('/index.html'), '/index.html');
    assert.equal(view.pageFor('/session/My%20Project'), '/session.html');
    assert.equal(view.pageFor('/session.html'), '/session.html');
    for (const other of ['/session', '/session/', '/session/a/b', '/terminal/', '/openclaw/a/', '/q/abc']) {
      assert.equal(view.pageFor(other), null, other);
    }
  });

  it('hands over a cookie only this host gets back, and that no script can read', () => {
    assert.equal(view.serializeCookie(TOKEN, true), `tc_view=${TOKEN}; Path=/; HttpOnly; SameSite=Strict; Secure`);
    assert.equal(view.serializeCookie(TOKEN, false), `tc_view=${TOKEN}; Path=/; HttpOnly; SameSite=Strict`);
  });

  it('keeps the cookie from being passed on to another service', () => {
    assert.equal(stripOwnCookies(`theirs=1; tc_view=${TOKEN}; tc_session=x`), 'theirs=1');
  });

  it('keeps a reason to one line of plain text, and refuses one that is too long', () => {
    assert.equal(view.cleanReason('  check\n the  page\u202e\u0007 '), 'check the page');
    assert.equal(view.cleanReason('x'.repeat(view.REASON_MAX)).length, view.REASON_MAX);
    for (const none of ['', ' \n ', '\u202e', 'x'.repeat(view.REASON_MAX + 1), null, 7]) assert.equal(view.cleanReason(none), null);
  });

  it('compares digests, and nothing that is not one', () => {
    assert.equal(view.digestsMatch(TOKEN, TOKEN), true);
    assert.equal(view.digestsMatch(TOKEN, 'b'.repeat(64)), false);
    for (const bad of [null, undefined, '', 'a', 7]) {
      assert.equal(view.digestsMatch(bad, bad), false, String(bad));
      assert.equal(view.digestsMatch(TOKEN, bad), false, String(bad));
    }
  });

  it('copies only the named fields, and only of the kind they should be', () => {
    assert.deepEqual(pick({ a: 'x', b: { deep: 1 }, c: 3, secret: 's' }, { a: 'string', b: 'string', c: 'number', d: 'boolean' }),
      { a: 'x', b: null, c: 3, d: null });
    assert.deepEqual(pick(null, { a: 'string' }), { a: null });
  });
});
