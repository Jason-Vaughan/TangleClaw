'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const server = require('../server');
const guard = require('../lib/launch-binding-guard');
const bridgeApi = require('../lib/bridge-api');
const { KINDS } = require('../lib/shared-docs-access');

// The routes as the running server registered them, dynamic registrations
// included. Read from the route table, never from the source text: the bridge
// and control routes are registered in loops a text scan cannot see.
const ROUTES = server._routePatterns();
const MUTATING = ROUTES.filter((r) => guard.isMutating(r.method));
const key = (r) => `${r.method} ${r.pattern}`;

// A caller the guard must refuse, so a route that still passes was let through
// by an exception and by nothing else.
const UNBOUND = { resolveAccess: () => ({ kind: KINDS.UNBOUND, reason: null }), currentSession: () => null };

/** The routes an unidentified caller reaches, as `METHOD pattern`. */
const admitted = MUTATING
  .filter((r) => guard.judge({ headers: {} }, { method: r.method, pattern: r.pattern, options: r.options }, UNBOUND).allowed)
  .map(key)
  .sort();

// Every mutating route an unidentified caller may reach, and why. Adding a
// route to this list is a decision about who may change state without saying
// who they are; it is made here, in review, and not by registering a route.
const LISTED = Object.freeze([
  'POST /api/audit/heartbeat',
  'POST /api/audit/ingest',
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'POST /api/auth/recover',
  'POST /api/auth/set-password',
  'POST /api/tc/rule-receipt',
  'POST /api/tc/start/next',
  'POST /api/tc/start/ready',
  'POST /api/v6/tanglelens/qa/:code/submit'
]);

describe('launch-binding guard: every mutating route is guarded or listed (#2233)', () => {
  it('finds the mutating routes, the dynamically registered ones included', () => {
    assert.ok(MUTATING.length > 100, `only ${MUTATING.length} mutating routes found`);
    assert.ok(MUTATING.some((r) => r.pattern.startsWith('/api/bridge/')), 'bridge routes are in the table');
    assert.ok(MUTATING.some((r) => r.pattern.startsWith('/api/control/')), 'control routes are in the table');
    assert.ok(MUTATING.some((r) => /\/medusa\/send$/.test(r.pattern)), 'Medusa routes are in the table');
  });

  it('lets an unidentified caller reach exactly the listed routes and the bridge\'s own-credential routes', () => {
    const ownCredential = bridgeApi.ROUTES
      .filter((entry) => guard.isMutating(entry.method) && bridgeApi.provesOwnPrincipal(entry))
      .map((entry) => `${entry.method} ${entry.path}`);
    assert.deepEqual(admitted, [...LISTED, ...ownCredential].sort());
  });

  it('holds every listed exception to a route that exists', () => {
    const registered = new Set(MUTATING.map(key));
    for (const listed of [...Object.keys(guard.EXCEPTIONS), ...guard.SERVICE_TOKEN_ROUTES, ...guard.ENDED_LAUNCH_ROUTES]) {
      assert.ok(registered.has(listed), `${listed} is on a guard list and is not a registered mutating route`);
    }
  });

  it('matches the guard\'s exception list to the list reviewed here', () => {
    assert.deepEqual(Object.keys(guard.EXCEPTIONS).sort(), [...LISTED].sort());
  });

  it('marks own-principal only on bridge routes, and only the Master\'s and the helper\'s', () => {
    const marked = MUTATING.filter((r) => r.options && r.options.ownPrincipal === true);
    assert.ok(marked.length > 0);
    for (const r of marked) {
      const entry = bridgeApi.ROUTES.find((e) => e.method === r.method && e.path === r.pattern);
      assert.ok(entry, `${key(r)} is marked own-principal and is not a declared bridge route`);
      assert.ok(['master', 'helper'].includes(entry.principal), `${key(r)} is marked own-principal for "${entry.principal}"`);
    }
    for (const entry of bridgeApi.ROUTES.filter((e) => ['operator', 'session'].includes(e.principal))) {
      const r = ROUTES.find((x) => x.method === entry.method && x.pattern === entry.path);
      assert.notEqual(r.options.ownPrincipal, true, `${entry.method} ${entry.path} must be held to the floor`);
    }
  });

  it('does not take a principal the bridge does not declare, or an entry it did not declare, as proof', () => {
    assert.deepEqual([...bridgeApi.OWN_CREDENTIAL_PRINCIPALS], ['master', 'helper']);
    const declared = bridgeApi.ROUTES.find((e) => e.principal === 'master');
    assert.equal(bridgeApi.provesOwnPrincipal(declared), true);
    assert.equal(bridgeApi.provesOwnPrincipal({ ...declared }), false, 'a copy is not a declared entry');
    assert.equal(bridgeApi.provesOwnPrincipal({ method: 'POST', path: '/api/bridge/x', principal: 'somebody-new' }), false);
    for (const principal of ['operator', 'session']) {
      const entry = bridgeApi.ROUTES.find((e) => e.principal === principal);
      assert.equal(bridgeApi.provesOwnPrincipal(entry), false, principal);
    }
  });

  it('guards every state-changing merge queue route: an unidentified caller reaches none (#2322)', () => {
    const queueRoutes = MUTATING.filter((r) => r.pattern.startsWith('/api/merge-queue')).map(key).sort();
    assert.deepEqual(queueRoutes, [
      'POST /api/merge-queue',
      'POST /api/merge-queue/:id/clear-halt',
      'POST /api/merge-queue/advance',
      'POST /api/merge-queue/entries',
      'POST /api/merge-queue/entries/:id/operator-gate',
      'POST /api/merge-queue/entries/:id/settle-landing',
      'POST /api/merge-queue/entries/:id/withdraw'
    ]);
    for (const queueRoute of queueRoutes) assert.ok(!admitted.includes(queueRoute), `${queueRoute} must not be reachable unidentified`);
  });

  it('guards both state-changing check watch routes: an unidentified caller reaches neither (#2323)', () => {
    const watchRoutes = MUTATING.filter((r) => r.pattern.startsWith('/api/tc/check-watches')).map(key).sort();
    assert.deepEqual(watchRoutes, [
      'POST /api/tc/check-watches',
      'POST /api/tc/check-watches/:id/cancel'
    ]);
    for (const watchRoute of watchRoutes) assert.ok(!admitted.includes(watchRoute), `${watchRoute} must not be reachable unidentified`);
  });

  it('guards every state-changing launch-isolation override route: an unidentified caller reaches none (#2229)', () => {
    const overrideRoutes = MUTATING.filter((r) => r.pattern.startsWith('/api/launch/isolation-overrides')).map(key).sort();
    assert.deepEqual(overrideRoutes, [
      'DELETE /api/launch/isolation-overrides/install',
      'DELETE /api/launch/isolation-overrides/projects/:id',
      'PUT /api/launch/isolation-overrides/install',
      'PUT /api/launch/isolation-overrides/projects/:id'
    ]);
    for (const overrideRoute of overrideRoutes) assert.ok(!admitted.includes(overrideRoute), `${overrideRoute} must not be reachable unidentified`);
  });

  it('guards the shared-doc attestation route: an unidentified caller can neither capture a base nor attest (#2389)', () => {
    assert.ok(MUTATING.some((r) => key(r) === 'POST /api/shared-docs/:id/attest'), 'the attest route is registered as mutating');
    assert.ok(!admitted.includes('POST /api/shared-docs/:id/attest'), 'the attest route must not be reachable unidentified');
  });

  it('guards both notice-setting routes: an unidentified caller can mute or subscribe no one (#2389)', () => {
    for (const noticeRoute of ['POST /api/shared-docs/:id/notices', 'POST /api/groups/:id/notices']) {
      assert.ok(MUTATING.some((r) => key(r) === noticeRoute), `${noticeRoute} is registered as mutating`);
      assert.ok(!admitted.includes(noticeRoute), `${noticeRoute} must not be reachable unidentified`);
    }
  });

  it('admits the audit heartbeat unidentified, exactly as ingest is, now that it proves its own credential too (#2239)', () => {
    assert.ok(MUTATING.some((r) => key(r) === 'POST /api/audit/heartbeat'));
    assert.ok(admitted.includes('POST /api/audit/heartbeat'),
      'an unidentified caller must reach the handler so a valid audit-secret Bearer token can be checked there; ' +
      'the handler itself refuses a caller with neither that token nor a verified launch binding/operator proof ' +
      '(test/api-audit.test.js covers the handler-level refusal)');
  });
});

// The operator routes that grant or approve authority over sessions, each of
// which needs the operator signed in (#2378). On an install with no login the
// operator is recognised by a request's shape, which any process on the host
// can send; these routes refuse that. Adding a route here, or taking one off,
// is a decision about what that shape may authorize. It is made here, in
// review, and not by registering a route.
const SIGNED_IN_OPERATOR = Object.freeze([
  'DELETE /api/release-leases/:leaseId',
  'DELETE /api/release-leases/reviewer-roles/:projectId',
  'DELETE /api/session-rules/:id',
  'PATCH /api/config/medusa-cross-fleet-policy',
  'POST /api/caddy-drift/resolve',
  'POST /api/control/assignments/:id/close',
  'POST /api/control/assignments/:id/release',
  'POST /api/coordinator-roles',
  'POST /api/groups/:id/members',
  'POST /api/master/rules/restore-defaults',
  'POST /api/merge-queue',
  'POST /api/merge-queue/:id/clear-halt',
  'POST /api/merge-queue/entries/:id/operator-gate',
  'POST /api/merge-queue/entries/:id/settle-landing',
  // #3831: minting, revoking and enabling Operator-minted release leases
  // grants a project the authority to approve a release cut — reviewed the
  // same way any other authority-granting route here is. The DELETE and PUT
  // spellings sit in their alphabetical places below.
  'POST /api/release-leases',
  'POST /api/release-leases/:leaseId/revoke',
  // #3848: reviewer-role grant/revoke decide who may sign a receipt leg.
  'POST /api/release-leases/reviewer-roles',
  'POST /api/release-leases/reviewer-roles/:projectId/revoke',
  'POST /api/rules/global/reset',
  // #3366: rotates the TangleClaw service token — GET /api/service-token
  // is a non-mutating route and sits outside this list by construction
  // (checked directly via _requireSignedInOperator in its own handler,
  // since the guard never resolves access kind for a non-mutating method).
  'POST /api/service-token/rotate',
  'POST /api/session-rules',
  'POST /api/session-rules/:id/restore',
  // #3558: the delegated/bulk approve/reject door — operator-only,
  // reviewed the same way the single-rule approval door above is.
  'POST /api/session-rules/bulk-decide',
  'POST /api/session-rules/promote',
  'POST /api/sessions/:project/raw-terminal',
  'POST /api/admin-fleet/raw-terminal',
  // #2956: fast-forwards the local Medusa checkout and/or restarts
  // com.medusa.hub — a mutation against a real git checkout and a real
  // system service, reviewed the same way any other authority-granting
  // route here is.
  'POST /api/system/medusa-drift/apply',
  // #2937: grants (or revokes) a project's "Fleet Coordinator / Decider"
  // authority — a standing self-service delegation (coordinator_roles +
  // the fleetCoordinator flag), reviewed the same way any other
  // authority-granting route here is.
  'POST /api/tc/fleet/coordinator',
  'PUT /api/launch/isolation-overrides/install',
  'PUT /api/launch/isolation-overrides/projects/:id',
  'PUT /api/learnings/:id/tier',
  'PUT /api/release-leases/policy',
  'PUT /api/rules/global',
  'PUT /api/session-rules/:id',
  'PUT /api/session-rules/:id/status',
  'PUT /api/shared-docs/:id',
  'PUT /api/startup-prompt'
]);

// The route that needs a signed-in operator on one branch only (choosing a
// project's launch recovery mode); its handler asks, so it carries no option.
const SIGNED_IN_OPERATOR_BRANCH = Object.freeze(['PATCH /api/projects/:name']);

describe('signed-in operator routes: the reviewed list is the route table (#2378)', () => {
  const marked = ROUTES.filter((r) => r.options && r.options.signedInOperator);

  it('marks exactly the reviewed routes', () => {
    assert.deepEqual(marked.map(key).sort(), [...SIGNED_IN_OPERATOR].sort());
  });

  it('marks only mutating routes, none of which the guard admits without the operator being judged', () => {
    const skipping = new Set([...Object.keys(guard.EXCEPTIONS), ...guard.SERVICE_TOKEN_ROUTES, ...guard.ENDED_LAUNCH_ROUTES]);
    for (const r of marked) {
      assert.ok(guard.isMutating(r.method), `${key(r)} is marked and is not mutating`);
      assert.ok(!skipping.has(key(r)), `${key(r)} is marked and sits on a guard exception list`);
      assert.notEqual(r.options.ownPrincipal, true, `${key(r)} is marked and proves its own principal`);
    }
  });

  it('gives every marked route the action its refusal names', () => {
    for (const r of marked) {
      const action = r.options.signedInOperator.action;
      assert.equal(typeof action, 'string', key(r));
      assert.ok(action.trim().length > 0, key(r));
    }
  });

  it('keeps the release-qualification receipt write launch-bound, never operator-listed (#3831, charter R7)', () => {
    // A reviewer's verdict comes from that reviewer's own verified launch:
    // the route is mutating, carries no signedInOperator mark (an operator's
    // shape must not be able to author a receipt), and sits on no guard
    // exception list, so the launch-binding guard judges every caller.
    const listed = 'POST /api/release-qualification-receipts';
    const r = MUTATING.find((x) => key(x) === listed);
    assert.ok(r, `${listed} is not a registered mutating route`);
    assert.ok(!r.options.signedInOperator, `${listed} must not be an operator-listed route`);
    assert.ok(!SIGNED_IN_OPERATOR.includes(listed), `${listed} must not be in the reviewed operator list`);
    const skipping = new Set([...Object.keys(guard.EXCEPTIONS), ...guard.SERVICE_TOKEN_ROUTES, ...guard.ENDED_LAUNCH_ROUTES]);
    assert.ok(!skipping.has(listed), `${listed} must not sit on a guard exception list`);
    assert.equal(guard.exceptionFor(r.method, r.pattern, r.options), null, `${listed} must carry no route-option exception`);
  });

  it('keeps the branch-level route registered, mutating and unmarked', () => {
    for (const listed of SIGNED_IN_OPERATOR_BRANCH) {
      const r = MUTATING.find((x) => key(x) === listed);
      assert.ok(r, `${listed} is not a registered mutating route`);
      assert.ok(!r.options.signedInOperator, `${listed} would refuse every branch if it were marked`);
    }
  });
});

describe('Modern Raw terminal isolation (#4448)', () => {
  const { beforeEach, afterEach } = require('node:test');
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const ttydAttach = require('../lib/ttyd-attach');
  const { EventEmitter, once } = require('node:events');
  const { Duplex } = require('node:stream');
  const request = { project: 'Example', projectId: 11, sessionId: 7, mode: 'view' };
  const session = { id: 3, userId: 2, expiresAt: Date.now() + 600000 };
  const exact = { name: 'example', id: '$7', pid: '54', prefix: [], launch: 'one',
    windowId: '@8', paneId: '%9', size: { width: '100', height: '30', status: 'on', columns: 100, rows: 31 } };
  let temp, broker, owned, live, time, signedIn, store, options;

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-'));
    owned = [];
    live = exact;
    signedIn = true;
    time = Date.now();
    store = { _getBasePath: () => temp };
    options = {
      temp, store, now: () => time, runtime: () => ({ path: '/fixture/ttyd', managed: true }),
      target: async () => live,
      start(file, args, opts) {
        const socket = args[args.indexOf('--interface') + 1];
        const child = new EventEmitter();
        const listener = require('node:http').createServer((req, res) => {
          res.end('<html><head></head><body>client</body></html>');
        });
        const instance = { file, args, opts, socket, child, listener, kills: 0 };
        owned.push(instance);
        listener.on('upgrade', (req, connection) => {
          instance.upgrade = req;
          instance.connection = connection;
          connection.on('error', () => connection.destroy());
          connection.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
        });
        listener.listen(socket);
        child.kill = () => {
          instance.kills++;
          instance.connection?.destroy();
          listener.close(() => child.emit('close'));
        };
        return child;
      }
    };
    broker = ttydAttach.createRawTerminals(options);
  });

  afterEach(async () => {
    const closed = owned.filter(o => !o.kills).map(o => once(o.child, 'close'));
    broker.shutdown();
    await Promise.all(closed);
    for (const o of owned) assert.equal(o.kills, 1);
    assert.deepEqual(fs.readdirSync(temp), []);
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const mint = (changes, signal) => broker.mint({ ...request, ...changes }, session, () => signedIn, signal);
  const open = async (grant, identity = session, extra = '') => {
    const browser = new Duplex({ read() {}, write(chunk, enc, done) { done(); } });
    await broker.upgrade({
      method: 'GET', url: `/raw-terminal/${grant.view}/ws${extra}`,
      headers: { cookie: 'private', authorization: 'secret',
        'sec-websocket-version': '13', 'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==',
        'sec-websocket-protocol': `tty, tc-${grant.ticket}` }
    }, browser, Buffer.alloc(0), identity);
    return browser;
  };

  it('binds fixed grants to their owner and rejects replacement before attach (#4482)', async () => {
    const fixed = (seat, mode) => broker.mint({ seat, mode }, session, () => signedIn);
    await assert.rejects(mint({ seat: 'master' }));
    await assert.rejects(fixed('other', 'input'));
    const grant = await fixed('master', 'view');
    assert.equal(grant.seat, 'master');
    assert.ok(!('projectId' in grant) && !('sessionId' in grant));
    assert.throws(() => broker.cancel(grant.view, session));
    assert.throws(() => broker.cancel(grant.view, { ...session, id: 999 }, true));
    live = { ...exact, launch: 'replaced' };
    const closed = once(owned[0].child, 'close');
    assert.ok((await open(grant)).destroyed);
    await closed;
    const second = await fixed('advisor', 'input');
    assert.ok(owned[1].args.includes('--writable'));
    const done = once(owned[1].child, 'close');
    broker.cancel(second.view, session, true);
    await done;
  });

  it('isolates a view from writable ttyd, script args, history, updates and resizing', async () => {
    const grant = await mint();
    const { socket, file, args, opts } = owned[0];
    assert.equal(file, '/fixture/ttyd');
    assert.equal(fs.statSync(path.dirname(socket)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
    assert.equal(opts.shell, false);
    assert.doesNotMatch(JSON.stringify(opts.env), /LAUNCH|SECRET|TOKEN/);
    assert.ok(args.includes('--once'));
    assert.doesNotMatch(args.join(' '), /--writable|--url-arg|--port|capture-pane|ttyd-attach\.sh/);
    assert.equal(args.at(-1), "attach-session -E -r -f ignore-size -t '$7'");
    assert.match(args.at(-2), /54\/\$7\/example/);
    const url = `/raw-terminal/${grant.view}/`;
    await assert.rejects(broker.page(url, { ...session, id: 4 }));
    const page = await broker.page(url, session);
    assert.ok(!page.body.includes(grant.ticket));
    assert.match(page.body, /takeRawTicket/);
    await assert.rejects(broker.page(url, session));
    assert.equal((await broker.page(url + 'token', session)).body, '{"token":""}');
  });

  it('keeps tickets out of the page and refuses a stale frame or automatic reconnect', async () => {
    const grant = await mint();
    const url = `https://example.test/raw-terminal/${grant.view}/`;
    const page = await broker.page(new URL(url).pathname, session);
    const source = page.body.match(/<script>([\s\S]*?)<\/script>/)[1];
    const frame = {
      takeRawTicket() { this.takeRawTicket = null; return grant.ticket; },
      bindRawSocket(socket) { this.socket = socket; }
    };
    const browser = { URL, location: new URL(url), frameElement: frame,
      queueMicrotask, WebSocket: class {
        constructor(address, protocols) { this.url = address.href; this.protocols = protocols; this.sent = []; }
        send(bytes) { this.sent.push([...bytes]); }
      } };
    browser.window = browser;
    require('node:vm').runInNewContext(source, browser);
    const socket = new browser.WebSocket();
    assert.equal(socket.url, `wss://example.test/raw-terminal/${grant.view}/ws`);
    assert.deepEqual([...socket.protocols], ['tty', 'tc-' + grant.ticket]);
    assert.equal(frame.socket, socket);
    socket.send(Buffer.from('{"columns":60,"rows":14}'));
    socket.send(Buffer.from('1{"columns":120,"rows":50}'));
    socket.send(Buffer.from('0input'));
    assert.deepEqual(socket.sent, [[4]], 'view sends readiness alone');
    assert.throws(() => new browser.WebSocket(), /unavailable/);
    browser.frameElement = null;
    require('node:vm').runInNewContext(source, browser);
    assert.throws(() => new browser.WebSocket(), /unavailable/);
  });

  it('initializes ttyd from trusted dimensions only and blocks input, resize and malformed frames', async () => {
    const masked = (byte, opcode = 0x82) => Buffer.from([opcode, 0x81, 1, 2, 3, 4, byte ^ 1]);
    for (const bad of [masked(48), masked(49), masked(4), masked(50, 0x02), masked(50, 0xc2),
      Buffer.from([0x82, 0xfe]), Buffer.from([0x82, 1, 4])]) {
      const grant = await mint();
      const o = owned.at(-1);
      const upgraded = once(o.listener, 'upgrade');
      const browser = await open(grant);
      await upgraded;
      let data = Buffer.alloc(0);
      const ready = masked(4);
      browser.push(ready.subarray(0, 3));
      const resume = masked(51);
      browser.push(Buffer.concat([ready.subarray(3), masked(50), resume]));
      const length = Buffer.byteLength('{"AuthToken":"","columns":100,"rows":31}');
      const signal = AbortSignal.timeout(3000);
      while (data.length < 6 + length + 14) {
        const [bytes] = await once(o.connection, 'data', { signal });
        data = Buffer.concat([data, bytes]);
      }
      assert.equal(data[0], 0x82);
      assert.equal(data[1], 128 | length);
      const hello = data.subarray(6, 6 + length).map((b, i) => b ^ data[2 + i % 4]);
      assert.deepEqual(JSON.parse(hello.toString()), { AuthToken: '', columns: 100, rows: 31 });
      assert.deepEqual(data.subarray(6 + length), Buffer.concat([masked(50), resume]));
      const closed = once(o.child, 'close');
      browser.push(bad);
      await closed;
      assert.ok(browser.destroyed);
      assert.equal(data.length, 6 + length + 14);
    }
  });

  it('tears down on disconnect and refuses attachment if the owned socket changed', async () => {
    const grant = await mint();
    const closed = once(owned[0].child, 'close');
    const browser = await open(grant);
    browser.destroy();
    await closed;
    const next = await mint();
    const again = once(owned[1].child, 'close');
    fs.chmodSync(owned[1].socket, 0o666);
    assert.ok((await open(next)).destroyed);
    await again;
  });

  it('requires an explicit fresh mode and refuses an unverified runtime or absent proof', async () => {
    for (const mode of [undefined, null, 'default', 'writable']) await assert.rejects(mint({ mode }));
    signedIn = false;
    await assert.rejects(mint());
    signedIn = true;
    const unmanaged = ttydAttach.createRawTerminals({ ...options, runtime: () => ({ managed: false }) });
    await assert.rejects(unmanaged.mint(request, session, () => true));
    assert.equal(owned.length, 0);
    await mint({ mode: 'input' });
    assert.ok(owned[0].args.includes('--writable'));
    assert.match(owned[0].args.at(-2), /54\/\$7\/example\/@8\/%9\/1}/);
    assert.equal(owned[0].args.at(-1), "attach-session -E -f ignore-size -t '$7'");
    await mint();
    assert.ok(!owned[1].args.includes('--writable'));
  });

  it('admits a single matching upgrade, strips credentials and closes on logout', async () => {
    const grant = await mint();
    assert.ok((await open(grant, { ...session, id: 9 })).destroyed);
    assert.ok((await open(grant, session, '?arg=bad')).destroyed);
    assert.ok((await open({ ...grant, ticket: '1'.repeat(64) })).destroyed);
    const instance = owned[0];
    const forwarded = once(instance.listener, 'upgrade');
    const [one, two] = await Promise.all([open(grant), open(grant)]);
    assert.ok(!one.destroyed && two.destroyed);
    await forwarded;
    assert.equal(instance.upgrade.url, '/ws');
    assert.deepEqual(instance.upgrade.headers['sec-websocket-protocol'], 'tty');
    assert.doesNotMatch(JSON.stringify(instance.upgrade.headers), /cookie|authorization|tc-/);
    const closed = once(instance.child, 'close');
    broker.logout(session.id);
    await closed;
    assert.ok(one.destroyed);
    assert.ok((await open(grant)).destroyed);
  });

  it('rejects stale grants, session replacements and logout before forwarding', async () => {
    for (const change of [() => { time += 16000; }, () => { signedIn = false; },
      () => { live = { ...exact, id: '$8' }; }, () => { live = { ...exact, pid: '72' }; },
      () => { live = { ...exact, windowId: '@4' }; }, () => { live = { ...exact, paneId: '%10' }; },
      () => { live = { ...exact, launch: 'replacement' }; }]) {
      signedIn = true;
      live = exact;
      const grant = await mint();
      const o = owned.at(-1);
      const closed = once(o.child, 'close');
      change();
      assert.ok((await open(grant)).destroyed);
      await closed;
      assert.equal(o.upgrade, undefined);
    }
  });

  it('bounds pending slots, reaps cancellation once and refuses new work after shutdown', async () => {
    const grants = await Promise.all([mint(), mint(), mint()]);
    await assert.rejects(mint());
    const closed = once(owned[0].child, 'close');
    broker.cancel(grants[0].view, session);
    broker.cancel(grants[0].view, session);
    await closed;
    await mint();
    const rest = owned.slice(1).map(o => once(o.child, 'close'));
    broker.shutdown();
    await Promise.all(rest);
    await assert.rejects(mint());
  });

  it('reclaims failed setup and aborted requests without starting an unrelated service', async () => {
    const abort = new AbortController();
    const pending = mint({}, abort.signal);
    abort.abort();
    await assert.rejects(pending);
    const failed = ttydAttach.createRawTerminals({ ...options, start() { throw new Error('spawn failed'); } });
    for (let i = 0; i < 4; i++) await assert.rejects(failed.mint(request, session, () => true));
    assert.equal(owned.length, 0);
  });
});

it('admits only an unmixed signed-in operator from the dashboard for Raw (#4448)', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const store = require('../lib/store');
  const { signInOperator, sendAs, operatorHeaders } = require('./_shared-docs-callers');
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'raw-gate-'));
  const seen = [];
  const broker = {
    mint: async (request, who, current) => {
      assert.ok(who.id && current());
      seen.push(request);
      return { view: 'a'.repeat(32), ticket: 'b'.repeat(64) };
    },
    cancel: () => {}, shutdown: () => {},
    upgrade(req, socket, head, session) { seen.push(['upgrade', session.id]); socket.destroy(); },
    logout(id) { seen.push(['logout', id]); },
    logoutUser(id) { seen.push(['everywhere', id]); },
    page: async () => ({ type: 'application/json', body: '{}' })
  };
  t.mock.method(require('../lib/ttyd-attach'), 'createRawTerminals', () => broker);
  t.mock.method(require('../lib/host-inventory')._internal, 'execSync', () => '{}');
  t.mock.method(require('../lib/tmux'), 'readSessionEnv', () => ({ value: null, answered: true, cause: null }));
  store._setBasePath(tmp);
  store.init();
  const listener = server.createServer();
  try {
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    const url = '/api/sessions/example/raw-terminal';
    const body = { mode: 'view', projectId: 2, sessionId: 8 };
    const adminBody = { seat: 'advisor', mode: 'view' };
    const admin = (headers, payload = adminBody) => sendAs(listener, 'POST', '/api/admin-fleet/raw-terminal', payload, headers);
    const post = (headers, payload = body) => sendAs(listener, 'POST', url, payload, headers);
    store.config.save({ ...store.config.load(), setupComplete: true, authEnabled: true, basicAuthUser: null, basicAuthHash: null });
    const signed = await signInOperator(listener);
    for (const headers of [{}, operatorHeaders(listener), { ...signed, Origin: 'https://bad.example' },
      { ...signed, Origin: 'http://127.0.0.1:1' }, { ...signed, 'X-CSRF-Token': 'invalid' },
      { ...signed, Authorization: 'Bearer other' }, { ...signed, 'X-TangleClaw-Project-Id': '2' },
      { ...signed, 'X-TangleClaw-Engine-Thread': 'mixed' }, { ...signed, 'X-TangleClaw-Workspace-Id': 'other' }]) {
      assert.ok((await post(headers)).status >= 400);
      assert.ok((await admin(headers)).status >= 400);
    }
    assert.equal((await post(signed, { ...body, mode: null })).status, 400);
    assert.equal(seen.length, 0);
    for (const bad of [body, { ...adminBody, seat: 'admin-agy' }, { ...adminBody, mode: 'write' },
      { ...adminBody, tmux: 'other' }, { ...adminBody, projectId: 3 }, { ...adminBody, cancel: 'a'.repeat(32) }]) {
      assert.equal((await admin(signed, bad)).status, 400);
    }
    assert.equal((await admin(signed)).status, 200);
    assert.deepEqual(seen.pop(), adminBody);
    assert.equal((await admin(signed, { cancel: 'a'.repeat(32) })).status, 200);
    const reply = await post(signed);
    assert.equal(reply.status, 200, JSON.stringify(reply.data?.code));
    assert.match(reply.headers['cache-control'], /no-store/);
    assert.deepEqual(seen, [{ project: 'example', ...body }]);
    const page = '/raw-terminal/' + reply.data.view + '/token';
    assert.equal((await sendAs(listener, 'GET', page, undefined, signed)).status, 200);
    assert.equal((await sendAs(listener, 'GET', page, undefined, { ...signed, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    const upgrade = headers => new Promise((resolve, reject) => {
      const request = require('node:http').request({
        host: '127.0.0.1', port: listener.address().port, path: page.replace(/token$/, 'ws'),
        headers: { ...headers, Connection: 'Upgrade', Upgrade: 'websocket' }
      }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
      request.on('error', err => err.code === 'ECONNRESET' ? resolve() : reject(err));
      request.end();
    });
    for (const ws of [false, true]) {
      await t.test(`Raw ${ws ? 'upgrade' : 'HTTP'} identity failures log no view or ticket`, async sub => {
        const logger = require('../lib/logger');
        const level = logger.getLevel();
        const lines = [];
        sub.mock.method(store.authSessions, 'resolve', () => { throw new Error('fixture lookup failure'); });
        logger.setLevel('debug');
        logger.setConsoleStream({ write: line => lines.push(line) });
        try {
          const headers = { ...signed, 'X-Auth-User': 'ignored' };
          if (ws) {
            headers['X-Forwarded-For'] = '192.0.2.1';
            headers['Sec-WebSocket-Protocol'] = `tty, tc-${reply.data.ticket}`;
            assert.equal(await upgrade(headers), 401);
          } else {
            assert.equal((await sendAs(listener, 'GET', page, undefined, headers)).status, 401);
            assert.equal((await sendAs(listener, 'POST', page, {}, { ...signed, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
            const foreign = await sendAs(listener, 'POST', page, {}, { ...signed, Host: 'unserved.invalid' });
            assert.equal(foreign.status, 403);
            assert.equal(foreign.data.code, 'HOST_NOT_SERVED');
          }
        } finally {
          logger.setConsoleStream(null);
          logger.setLevel(level);
        }
        const logged = lines.join('');
        assert.match(logged, ws ? /Dropped an X-Auth-User/ : /Refused an X-Auth-User/);
        assert.match(logged, /Session lookup failed.*path=\/raw-terminal\//);
        assert.match(logged, ws ? /Unauthenticated WebSocket upgrade refused/ : /Unauthenticated request refused/);
        assert.ok(!logged.includes(reply.data.view));
        assert.ok(!logged.includes(reply.data.ticket));
        assert.equal(seen.length, 1);
      });
    }
    for (const headers of [{}, { Cookie: signed.Cookie }, { ...signed, Origin: 'https://foreign.example' },
      { ...signed, 'X-TangleClaw-Launch-Id': 'other' }, { ...signed, Authorization: 'Bearer other' }]) {
      await upgrade(headers);
    }
    assert.equal(seen.length, 1);
    await upgrade(signed);
    assert.equal(seen[1][0], 'upgrade');
    assert.equal((await sendAs(listener, 'POST', '/api/auth/logout', {}, signed)).status, 200);
    assert.deepEqual(seen[2], ['logout', seen[1][1]]);
    await upgrade(signed);
    assert.equal(seen.length, 3);
    const next = await signInOperator(listener);
    assert.equal((await sendAs(listener, 'POST', '/api/auth/logout-everywhere', {}, next)).status, 200);
    assert.equal(seen[3][0], 'everywhere');
  } finally {
    await new Promise(resolve => listener.close(resolve));
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
