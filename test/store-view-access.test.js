'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const store = require('../lib/store');
const view = require('../lib/view-session');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const PASSWORD = 'Fixture-Passphrase-2233';
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

describe('view access in the store (#3836)', () => {
  let tmpDir; let prevBase; let access; let project; let other; let user; let signIn; let caller;

  beforeEach(() => {
    prevBase = store._getBasePath();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-store-view-access-'));
    store.close();
    store._setBasePath(tmpDir);
    store.init();
    access = store.viewAccess;
    project = store.projects.create({ name: 'alpha', path: path.join(tmpDir, 'alpha'), engine: 'claude' });
    other = store.projects.create({ name: 'beta', path: path.join(tmpDir, 'beta'), engine: 'claude' });
    user = store.users.create('operator', PASSWORD);
    signIn = signInAgain();
    caller = callerOf(project);
  });

  afterEach(() => {
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * A live sign-in of the operator.
   * @returns {{id: number, userId: number}}
   */
  function signInAgain() {
    return store.authSessions.resolve(store.authSessions.create({ id: user.id, username: 'operator' }).token);
  }

  /**
   * The current session of a project, as a verified launch names it.
   * @param {object} of - Project
   * @returns {{projectId: number, sessionId: number}}
   */
  function callerOf(of) {
    const active = store.sessions.getActive(of.id) || store.sessions.start({ projectId: of.id, engineId: 'claude', tmuxSession: `t-${of.id}` });
    return { projectId: of.id, sessionId: active.id };
  }

  /**
   * Ask, with a fresh secret.
   * @param {object} [from] - Caller
   * @param {number} [now]
   * @returns {{id: number, secret: string, lapsesAt: number}}
   */
  function ask(from = caller, now = Date.now()) {
    const secret = crypto.randomBytes(32).toString('hex');
    return { secret, ...access.request({ ...from, reason: 'check the page', secretHash: sha256(secret) }, now) };
  }

  /**
   * Ask, approve and collect.
   * @param {number} [minutes]
   * @param {number} [now]
   * @returns {{id: number, secret: string, token: string, expiresAt: number}}
   */
  function viewing(minutes = 60, now = Date.now()) {
    const asked = ask(caller, now);
    assert.equal(access.approve(asked.id, signIn, minutes, now).status, 'approved');
    const got = access.collect(asked.secret, caller, now);
    assert.equal(got.status, 'collected');
    return { ...asked, ...got };
  }

  const steps = () => store.getDb().prepare(
    "SELECT event_type, detail FROM activity_log WHERE event_type LIKE 'view-access.%' ORDER BY id"
  ).all().map((row) => ({ step: row.event_type.slice('view-access.'.length), ...JSON.parse(row.detail) }));

  it('goes from asking to viewing, and records each step', () => {
    const asked = ask();
    assert.deepEqual(access.collect(asked.secret, caller), { status: 'waiting' });
    assert.equal(access.listOpen()[0].state, 'waiting');
    assert.equal(access.approve(asked.id, signIn, 60).status, 'approved');
    const got = access.collect(asked.secret, caller);
    assert.match(got.token, /^[0-9a-f]{64}$/);
    assert.deepEqual(access.resolve(got.token), {
      requestId: asked.id, projectId: project.id, sessionId: caller.sessionId, expiresAt: got.expiresAt
    });
    const [listed] = access.listOpen();
    assert.equal(listed.project, 'alpha');
    assert.equal(listed.reason, 'check the page');
    assert.equal(listed.viewingUntil, got.expiresAt);
    assert.equal(access.closeSession(project.id), true);
    assert.equal(access.resolve(got.token), null);
    assert.equal(access.revoke(asked.id), true);
    assert.deepEqual(steps().map((s) => s.step), ['requested', 'approved', 'collected', 'session-ended', 'ended']);
    assert.equal(steps()[1].by, 'operator');
    assert.equal(steps()[4].by, 'revoked');
  });

  it('keeps neither the secret nor the token anywhere in the store', () => {
    const { secret, token } = viewing();
    const db = store.getDb();
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
      const rows = JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all());
      assert.ok(!rows.includes(secret), `${name} holds the secret`);
      assert.ok(!rows.includes(token), `${name} holds the token`);
    }
    const recorded = JSON.stringify(steps());
    assert.ok(!recorded.includes(sha256(secret)) && !recorded.includes(sha256(token)), 'a record holds a digest');
  });

  it('holds one waiting request per project, and lapses it after twelve hours', () => {
    const now = Date.now();
    const first = ask(caller, now);
    const theirs = ask(callerOf(other), now);
    const second = ask(caller, now);
    assert.deepEqual(access.listOpen(now).map((r) => r.id).sort(), [theirs.id, second.id].sort());
    assert.equal(access.approve(first.id, signIn, 60, now).status, 'gone');
    assert.equal(second.lapsesAt, now + 12 * HOUR);
    assert.equal(access.listOpen(now + 12 * HOUR - 1).length, 2);
    assert.equal(access.approve(second.id, signIn, 60, now + 12 * HOUR).status, 'gone');
    assert.deepEqual(steps().filter((s) => s.step === 'ended').map((s) => s.by), ['replaced', 'lapsed', 'lapsed']);
  });

  it('takes a secret for one request only, and leaves that one as it was (#4196)', () => {
    const now = Date.now();
    const first = ask(caller, now);
    const repeat = (from, at = now) => access.request({ ...from, reason: 'again', secretHash: sha256(first.secret) }, at);
    const recorded = steps();
    assert.equal(repeat(caller), null);
    assert.equal(repeat(callerOf(other)), null, 'from another project neither');
    assert.deepEqual(access.listOpen(now).map((r) => [r.id, r.reason, r.state]), [[first.id, 'check the page', 'waiting']]);
    assert.deepEqual(steps(), recorded, 'nothing happened, so nothing is recorded');
    access.revoke(first.id, now);
    assert.equal(repeat(caller), null, 'nor once it has ended');
    assert.equal(ask(caller, now).id > first.id, true, 'a new secret is a new request');
  });

  it('gives the session only to the project that asked, with the secret it made', () => {
    const asked = ask();
    access.approve(asked.id, signIn, 60);
    assert.deepEqual(access.collect(asked.secret, callerOf(other)), { status: 'none' });
    assert.deepEqual(access.collect('f'.repeat(64), caller), { status: 'none' });
    assert.equal(access.collect(asked.secret, caller).status, 'collected');
  });

  it('collects again until the approval ends, and each session ends the one before', () => {
    const now = Date.now();
    const first = viewing(90, now);
    assert.equal(first.expiresAt, now + HOUR);
    const second = access.collect(first.secret, caller, now + 45 * MINUTE);
    assert.equal(second.expiresAt, now + 90 * MINUTE, 'never past the approval');
    assert.equal(access.resolve(first.token, now + 45 * MINUTE), null);
    assert.ok(access.resolve(second.token, now + 90 * MINUTE - 1));
    assert.deepEqual(access.collect(first.secret, caller, now + 90 * MINUTE), { status: 'none' });
    assert.equal(access.resolve(second.token, now + 90 * MINUTE), null);
  });

  it('ends a session after an hour however much it is used, and leaves the approval', () => {
    const now = Date.now();
    const { token, secret } = viewing(720, now);
    for (let at = 0; at < 60; at += 10) assert.ok(access.resolve(token, now + at * MINUTE));
    assert.equal(access.resolve(token, now + HOUR), null);
    assert.deepEqual(steps().at(-1), { step: 'session-ended', requestId: 1, by: 'expired', sessionId: caller.sessionId });
    assert.equal(access.collect(secret, caller, now + HOUR).status, 'collected');
  });

  it('ends with the launch that collected it, and the next launch of the project can collect', () => {
    const { token, secret } = viewing();
    store.sessions.kill(caller.sessionId, 'test');
    assert.equal(access.resolve(token), null);
    assert.equal(steps().at(-1).by, 'launch-ended');
    const next = callerOf(project);
    assert.notEqual(next.sessionId, caller.sessionId);
    assert.equal(access.resolve(access.collect(secret, next).token).sessionId, next.sessionId);
  });

  it('ends when the approver\'s password changes or their account is disabled', () => {
    const first = viewing();
    store.users.setPassword('operator', 'Another-Passphrase-4455');
    assert.equal(access.resolve(first.token), null);
    assert.deepEqual(access.collect(first.secret, caller), { status: 'none' });
    assert.equal(steps().at(-1).by, 'account-changed');

    signIn = signInAgain();
    const second = viewing();
    store.users.disable('operator');
    assert.deepEqual(access.collect(second.secret, caller), { status: 'none' });
    assert.equal(access.resolve(second.token), null);
  });

  it('ends every approval of an account at once', () => {
    const { token } = viewing();
    const theirs = ask(callerOf(other));
    assert.equal(access.endForApprover(user.id), 1);
    assert.equal(access.resolve(token), null);
    assert.deepEqual(access.listOpen().map((r) => r.id), [theirs.id], 'a request nobody approved is left waiting');
  });

  it('approves nothing with a sign-in that has ended', () => {
    const asked = ask();
    store.authSessions.destroyForUser('operator');
    const later = signInAgain();
    assert.deepEqual(access.approve(asked.id, signIn, 60), { status: 'stale' }, 'another live sign-in of the account does not stand in');
    assert.equal(access.listOpen()[0].state, 'waiting');
    assert.equal(access.approve(asked.id, later, 60).status, 'approved');
  });

  it('replaces the approval before it', () => {
    const first = viewing();
    const again = ask();
    assert.ok(access.resolve(first.token), 'asking again ends nothing');
    access.approve(again.id, signIn, 60);
    assert.equal(access.resolve(first.token), null);
    assert.deepEqual(access.collect(first.secret, caller), { status: 'none' });
    assert.equal(access.collect(again.secret, caller).status, 'collected');
  });

  it('declines once, and says when there is nothing to end', () => {
    const asked = ask();
    assert.equal(access.revoke(asked.id), true);
    assert.equal(access.revoke(asked.id), false);
    assert.equal(access.revoke(null), false);
    assert.equal(steps().at(-1).by, 'declined');
    assert.equal(access.closeSession(project.id), false);
  });

  it('does not take a step it could not record', () => {
    const asked = ask();
    store.getDb().exec("CREATE TRIGGER no_records BEFORE INSERT ON activity_log BEGIN SELECT RAISE(ABORT, 'full'); END");
    assert.throws(() => access.approve(asked.id, signIn, 60), /full/);
    store.getDb().exec('DROP TRIGGER no_records');
    assert.equal(access.listOpen()[0].state, 'waiting');
  });

  it('forgets an ended request after a month', () => {
    const now = Date.now();
    access.revoke(ask(caller, now).id, now);
    const rows = () => store.getDb().prepare('SELECT COUNT(*) AS n FROM view_access').get().n;
    access.listOpen(now + 29 * 24 * HOUR);
    assert.equal(rows(), 1);
    access.listOpen(now + 31 * 24 * HOUR);
    assert.equal(rows(), 0);
  });

  it('adds its table to a database from the version before, and keeps what is there', () => {
    const file = path.join(tmpDir, 'tangleclaw.db');
    store.close();
    const old = new DatabaseSync(file);
    old.exec('DROP TABLE view_access');
    old.prepare('DELETE FROM schema_version WHERE version >= 89').run();
    old.prepare('INSERT OR IGNORE INTO schema_version (version) VALUES (88)').run();
    old.close();
    store.init();
    assert.equal(store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.equal(store.projects.getByName('alpha').id, project.id);
    assert.equal(viewing().status, 'collected');
  });

  it('is limited to what the panel offers', () => {
    assert.deepEqual(view.APPROVAL_MINUTES, { DEFAULT: 60, MIN: 5, MAX: 720 });
  });
});
