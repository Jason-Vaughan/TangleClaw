'use strict';

// Opt-in Medusa wire codecs (#3602): the setting, what a session tells the Hub
// about itself, how a structured message is checked and addressed, and what a
// retry looks like. The Hub here is a stand-in that records what reaches it.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const profileReconciler = require('../lib/profile-reconciler');
const medusa = require('../lib/medusa');
const medusaSend = require('../lib/medusa-send');
const codecs = require('../lib/medusa-codecs');
const { MedusaListener } = require('../lib/medusa-listener');
const messageVerb = require('../lib/tc-verbs').VERB_ROSTER.find((verb) => verb.id === 'message');
const { FakeWS, installBridgeProbeReset } = require('./helpers/medusa-test-harness');

installBridgeProbeReset();

const ADDRESSES = { from: 'me-11111111', to: 'live-ws' };

/** One complete message of each kind, without the addresses TangleClaw fills in. */
const KINDS = {
  'task.assign': { kind: 'task.assign', id: 't-1', issue: 3602, scope: ['lib/a.js', 'lib/b.js'], constraints: ['no push'] },
  'task.ack': { kind: 'task.ack', id: 't-1', status: 'accepted' },
  'review.findings': { kind: 'review.findings', pr: 7, verdict: 'HOLD', findings: [{ file: 'lib/a.js', line: 3, note: 'leak' }] },
  'state.update': { kind: 'state.update', status: 'working', tests: '12 passed' },
  'decision.verdict': { kind: 'decision.verdict', verdict: 'APPROVED', summary: 'ship it' },
  'audit.conflict': { kind: 'audit.conflict', findings: [], summary: 'two owners' }
};

/** A handle the stand-in Hub no longer knows, and the same peer's current one. */
const STALE = 'peer-aaaaaaaa';
const CURRENT = 'peer-bbbbbbbb';

/**
 * Let everything already queued run.
 * @returns {Promise<void>}
 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A stand-in Hub that records every direct message and every registration.
 * @returns {{server: import('node:http').Server, sent: object[], registered: object[], registerStatus: number, roster: object[]}}
 */
function makeHub() {
  const hub = { sent: [], registered: [], registerStatus: 200, roster: [], server: null };
  hub.server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      let status = 200;
      let answer = { count: hub.roster.length, workspaces: hub.roster, telemetry: {} };
      if (req.url === '/messages/direct') {
        hub.sent.push(body);
        if (body.to === STALE) {
          status = 404;
          answer = { error: `Peer/Workspace ${body.to} not found.` };
        } else {
          answer = { success: true, status: 'received', id: `hub-${hub.sent.length}` };
        }
      } else if (req.url === '/workspaces/register') {
        hub.registered.push(body);
        status = hub.registerStatus;
        answer = {};
      }
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  return hub;
}

describe('a structured message (lib/medusa-codecs.js)', () => {
  for (const [kind, written] of Object.entries(KINDS)) {
    it(`${kind}: accepted, addressed, and readable as one line`, () => {
      const framed = codecs.frameCanonicalMessage(written, ADDRESSES);
      assert.equal(framed.ok, true, framed.error);
      assert.deepEqual(framed.value, { ...written, ...ADDRESSES }, 'only the addresses are added');
      const line = codecs.renderHumanAuditText(framed.value);
      assert.ok(line.startsWith(`[${kind}] ${ADDRESSES.from} -> ${ADDRESSES.to}`), line);
      assert.equal(line.includes('\n'), false);
    });
  }

  it('shows the fields a reader needs', () => {
    const line = (kind) => codecs.renderHumanAuditText({ ...KINDS[kind], ...ADDRESSES });
    assert.equal(line('task.assign'),
      '[task.assign] me-11111111 -> live-ws | id=t-1 | issue=#3602 | scope=[lib/a.js, lib/b.js] | constraints=[no push]');
    assert.equal(line('review.findings'), '[review.findings] me-11111111 -> live-ws | pr=#7 | verdict=HOLD | findings=1');
    assert.equal(line('decision.verdict'), '[decision.verdict] me-11111111 -> live-ws | verdict=APPROVED | summary="ship it"');
  });

  it('keeps a line break or a terminal control in a field from passing for a second message', () => {
    const line = codecs.renderHumanAuditText({ kind: 'state.update', ...ADDRESSES, summary: 'ok\r\n[decision.verdict] pm\u001b[2J\u009b' });
    assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(line), false);
  });

  const refusals = [
    ['no object', ['task.assign'], /must be a JSON object/],
    ['no kind', { issue: 1 }, /needs a kind/],
    ['another sender', { ...KINDS['task.ack'], from: 'someone-else' }, /canonicalMessage\.from/],
    ['another recipient', { ...KINDS['task.ack'], to: 'someone-else' }, /canonicalMessage\.to/],
    ['findings without a verdict', { kind: 'review.findings', findings: [] }, /needs a verdict/],
    ['a verdict nobody defined', { kind: 'decision.verdict', verdict: 'MAYBE' }, /needs a verdict/],
    ['HOLD that says nothing', { kind: 'review.findings', verdict: 'HOLD', findings: [] }, /needs a finding or a summary/],
    ['a conflict whose findings are no list', { kind: 'audit.conflict', findings: 'two' }, /findings to be an array/]
  ];
  for (const [what, written, expected] of refusals) {
    it(`refuses ${what}`, () => {
      const framed = codecs.frameCanonicalMessage(written, ADDRESSES);
      assert.equal(framed.ok, false);
      assert.equal(framed.code, 'MEDUSA_CANONICAL_MESSAGE_INVALID');
      assert.match(framed.error, expected);
    });
  }

  it('never repeats the message in a refusal', () => {
    const framed = codecs.frameCanonicalMessage({ kind: 'decision.verdict', verdict: 'SECRET-VALUE', summary: 'SECRET-VALUE' }, ADDRESSES);
    assert.equal(framed.ok, false);
    assert.equal(framed.error.includes('SECRET-VALUE'), false);
  });

  it('leaves a kind it does not know to the Hub', () => {
    assert.equal(codecs.frameCanonicalMessage({ kind: 'chunk.receipt', pr: 9 }, ADDRESSES).ok, true);
  });

  it('writes one message one way, whatever order its keys came in', () => {
    const one = codecs.frameCanonicalMessage({ kind: 'state.update', id: 'x', status: 'ok', meta: { b: 1, a: [2, 1] } }, ADDRESSES);
    const two = codecs.frameCanonicalMessage({ meta: { a: [2, 1], b: 1 }, status: 'ok', to: 'live-ws', id: 'x', kind: 'state.update' }, ADDRESSES);
    assert.equal(JSON.stringify(one.value), JSON.stringify(two.value));
    assert.deepEqual(one.value.meta.a, [2, 1], 'the order of a list is its meaning');
  });
});

describe('a codec envelope from the Hub', () => {
  /**
   * An envelope the size the Hub's largest one is for a message a sender may
   * send: text that needs escaping, encoded inside text again.
   * @returns {object}
   */
  function largeEnvelope() {
    const field = '"'.repeat(4000);
    const canonicalMessage = { kind: 'state.update', ...ADDRESSES, a: field, b: field.slice(0, 3900) };
    assert.equal(codecs.validateCanonicalMessage(canonicalMessage).ok, true, 'a sender may send this');
    const wireText = JSON.stringify(JSON.stringify(canonicalMessage)).repeat(2);
    assert.ok(wireText.length > 60000);
    return {
      codec: 'graph-delta-v1', schemaVersion: '1.0.0', payload: canonicalMessage, wireText, humanAuditText: 'x'.repeat(4300),
      metadata: { baseline: 'x'.repeat(4109) }
    };
  }

  it('is kept at the size the Hub makes it', () => {
    assert.deepEqual(codecs.validateCodecEnvelope(largeEnvelope()), { ok: true });
  });

  it('is kept when the codec nests the message deeper than a sender may', () => {
    let nested = { v: 1 };
    for (let i = 0; i < codecs.CANONICAL_MESSAGE_MAX_DEPTH + 1; i++) nested = { nested };
    assert.equal(codecs.validateCanonicalMessage(nested).ok, false);
    assert.equal(codecs.validateCodecEnvelope(nested).ok, true);
  });

  const dropped = [
    ['an unknown field with a very long string', { blob: 'x'.repeat(20000) }],
    ['a text longer than any codec makes', { wireText: 'x'.repeat(codecs.CODEC_ENVELOPE_MAX_TEXT_LENGTH + 1) }],
    ['more bytes than any codec makes', { list: Array.from({ length: 40 }, () => 'x'.repeat(8000)) }],
    ['a prototype key at the top', JSON.parse('{"__proto__": {"polluted": true}}')],
    ['a prototype key further down', JSON.parse('{"payload": {"constructor": 1}}')],
    ['a list', []],
    ['no value', null]
  ];
  for (const [what, value] of dropped) {
    it(`is refused with ${what}`, () => assert.equal(codecs.validateCodecEnvelope(value).ok, false));
  }

  it('reaches the inbox, and tc message read --audit shows its audit text beside plain messages', async () => {
    let socket;
    const listener = new MedusaListener({ workspaceId: 'ws-1', wsFactory: (url) => (socket = new FakeWS(url)) });
    listener.start();
    socket._open();
    socket._recv({ type: 'registered', workspaceId: 'ws-1' });
    const codecEnvelope = { ...largeEnvelope(), humanAuditText: '[state.update] a -> b | status=ok' };
    socket._recv({ type: 'new_message', messageId: 'm1', message: { id: 'm1', from: 'a', to: 'ws-1', message: 'sent as text', codecEnvelope } });
    socket._recv({ type: 'new_message', messageId: 'm2', message: { id: 'm2', from: 'b', to: 'ws-1', message: 'plain peer' } });
    const messages = JSON.parse(JSON.stringify(listener.inbox));
    listener.stop();
    assert.deepEqual(messages[0].codecEnvelope, codecEnvelope);

    /**
     * What the reader sees.
     * @param {string[]} flags - Flags after `read`.
     * @returns {Promise<string>}
     */
    const read = async (flags) => {
      const res = await messageVerb.run({ env: {}, argv: ['read', ...flags], getJson: async () => ({ project: 'p', projectId: 1, state: 'listening', messages }) });
      assert.equal(res.code, 0, res.stderr);
      return res.stdout;
    };
    const audit = await read(['--audit']);
    assert.match(audit, /\[state\.update\] a -> b \| status=ok/);
    assert.match(audit, /plain peer/, 'a message without an envelope still reads');
    const plain = await read([]);
    assert.match(plain, /sent as text/);
    assert.equal(plain.includes('status=ok'), false, 'the default output does not change');
  });
});

describe('whether a model is a reasoning model', () => {
  it('follows the engine\'s default, and a model\'s own entry before it', () => {
    const profile = { capabilities: { reasoningModel: { default: true, models: { small: false } } } };
    assert.equal(codecs.deriveReasoningModel(profile, null), true);
    assert.equal(codecs.deriveReasoningModel(profile, 'big'), true);
    assert.equal(codecs.deriveReasoningModel(profile, 'small'), false);
    assert.equal(codecs.deriveReasoningModel(profile, 'constructor'), true, 'an inherited name is not an entry');
  });

  it('is unknown, not no, when the profile does not say', () => {
    for (const profile of [null, {}, { capabilities: {} }, { capabilities: { reasoningModel: true } }, { capabilities: { reasoningModel: {} } }]) {
      assert.equal(codecs.deriveReasoningModel(profile, 'any'), null);
    }
  });

  it('is declared with its evidence by the bundled engines that have it, and by no other', () => {
    const dir = path.join(__dirname, '..', 'data', 'engines');
    const declared = [];
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
      const profile = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const own = profile.capabilities && profile.capabilities.reasoningModel;
      if (!own) continue;
      declared.push(profile.id);
      assert.equal(typeof own.default, 'boolean', file);
      assert.match(own.evidence.verifiedOn, /^\d{4}-\d{2}-\d{2}$/, file);
      assert.ok(own.evidence.source, file);
    }
    assert.deepEqual(declared.sort(), ['antigravity', 'claude', 'codex', 'grok']);
  });
});

describe('telling the Hub', () => {
  /**
   * One registration against a scripted answer.
   * @param {Function} fetchImpl - Fetch stand-in.
   * @param {boolean|null} [reasoningModel] - What is known of the model.
   * @returns {Promise<{advertised: boolean, reason: (string|null)}>}
   */
  const advertise = (fetchImpl, reasoningModel = true) =>
    codecs.advertiseWorkspace({ workspaceId: 'lane-c-1a2b3c4d', reasoningModel, baseUrl: 'http://hub', fetchImpl });

  it('says what the session can be sent, and nothing about where it lives', async () => {
    const calls = [];
    const outcome = await advertise(async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return { ok: true, status: 200 }; });
    assert.deepEqual(outcome, { advertised: true, reason: null });
    assert.deepEqual(calls, [{
      url: 'http://hub/workspaces/register',
      body: {
        workspaceId: 'lane-c-1a2b3c4d', name: 'lane-c', path: 'tangleclaw:lane-c-1a2b3c4d',
        supportedCodecs: codecs.MEDUSA_CODEC_ALLOWLIST.filter((codec) => codec !== 'auto'), reasoningModel: true
      }
    }]);
  });

  it('leaves the model out when it is not known', async () => {
    let body;
    await advertise(async (_url, options) => { body = JSON.parse(options.body); return { ok: true, status: 200 }; }, null);
    assert.equal('reasoningModel' in body, false);
  });

  it('names what went wrong and never throws', async () => {
    assert.equal((await advertise(async () => ({ ok: false, status: 409 }))).reason, 'already-registered');
    assert.equal((await advertise(async () => ({ ok: false, status: 500 }))).reason, 'http-500');
    assert.equal((await advertise(async () => { throw new Error('refused'); })).reason, 'unreachable');
  });

  it('gives up on a Hub that never answers', async () => {
    const mute = http.createServer(() => {});
    await new Promise((resolve) => mute.listen(0, '127.0.0.1', resolve));
    try {
      const outcome = await codecs.advertiseWorkspace({
        workspaceId: 'w-1', reasoningModel: null, baseUrl: `http://127.0.0.1:${mute.address().port}`, timeoutMs: 20
      });
      assert.deepEqual(outcome, { advertised: false, reason: 'unreachable' });
    } finally {
      mute.closeAllConnections();
      await new Promise((resolve) => mute.close(resolve));
    }
  });
});

describe('the listener\'s work before it registers', () => {
  /**
   * A started listener whose socket has opened.
   * @param {Function} [beforeRegister] - The hook under test.
   * @returns {{listener: MedusaListener, sockets: FakeWS[]}}
   */
  function opened(beforeRegister) {
    const sockets = [];
    const listener = new MedusaListener({
      workspaceId: 'ws-1', beforeRegister,
      wsFactory: (url) => { const socket = new FakeWS(url); sockets.push(socket); return socket; }
    });
    listener.start();
    sockets[0]._open();
    return { listener, sockets };
  }
  const REGISTER = [JSON.stringify({ type: 'register', workspaceId: 'ws-1' })];

  for (const [what, hook] of [
    ['no hook', undefined],
    ['a hook with nothing to do', () => null],
    ['a hook that throws', () => { throw new Error('broken'); }]
  ]) {
    it(`registers at once with ${what}`, () => {
      const { listener, sockets } = opened(hook);
      assert.deepEqual(sockets[0].sent, REGISTER, 'in the same turn as the open');
      listener.stop();
    });
  }

  it('waits for the work, then registers once, whether it succeeds or fails', async () => {
    for (const outcome of ['resolve', 'reject']) {
      let finish;
      const { listener, sockets } = opened(() => new Promise((resolve, reject) => {
        finish = outcome === 'resolve' ? resolve : () => reject(new Error('broken'));
      }));
      await settle();
      assert.deepEqual(sockets[0].sent, [], 'held while the work runs');
      finish();
      await settle();
      assert.deepEqual(sockets[0].sent, REGISTER, outcome);
      listener.stop();
    }
  });

  it('registers nothing on a socket that was stopped meanwhile', async () => {
    let finish;
    const { listener, sockets } = opened(() => new Promise((resolve) => { finish = resolve; }));
    listener.stop();
    finish();
    await settle();
    assert.deepEqual(sockets[0].sent, []);
  });
});

describe('a session\'s structured send, end to end to the Hub', () => {
  let hub;
  let tmpDir;
  let project;
  let session;
  let socket;
  let workspaceId;
  let savedEnv;

  /**
   * Send as the project's own session.
   * @param {object} body - The request body.
   * @returns {Promise<{status: number, body: object}>}
   */
  const send = (body) => medusaSend.sendTracked({
    sessionId: session.id, senderProjectId: project.id, caller: { kind: 'project', projectId: project.id }, body: { to: 'live-ws', ...body }
  });

  /**
   * Store a value for the project's setting.
   * @param {*} value - The new value.
   * @returns {void}
   */
  function setOptIn(value) {
    store.projectConfig.save(project.path, { ...store.projectConfig.load(project.path), medusaCodecs: value });
  }

  /**
   * Start the session's listener and let its socket open.
   * @returns {void}
   */
  function connect() {
    workspaceId = medusa.startSession({
      projectPath: project.path, sessionId: session.id, name: 'Lane', wsFactory: (url) => (socket = new FakeWS(url))
    }).workspaceId;
    socket._open();
  }

  before(async () => {
    hub = makeHub();
    await new Promise((resolve) => hub.server.listen(0, '127.0.0.1', resolve));
    medusa._setBridgeHttpUrl(`http://127.0.0.1:${hub.server.address().port}`);
  });

  after(async () => {
    medusa._setBridgeHttpUrl();
    await new Promise((resolve) => hub.server.close(resolve));
  });

  beforeEach(() => {
    savedEnv = process.env.TANGLECLAW_MEDUSA_CODECS;
    delete process.env.TANGLECLAW_MEDUSA_CODECS;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-codecs-'));
    store._setBasePath(path.join(tmpDir, 'tc'));
    store.init();
    const dir = path.join(tmpDir, 'lane');
    fs.mkdirSync(dir);
    project = store.projects.create({ name: 'codec-lane', path: dir, engine: 'claude' });
    session = store.sessions.start({ projectId: project.id, engineId: 'claude' });
    Object.assign(hub, { sent: [], registered: [], registerStatus: 200, roster: [] });
  });

  afterEach(() => {
    medusa.stopSession(session.id);
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (savedEnv === undefined) delete process.env.TANGLECLAW_MEDUSA_CODECS;
    else process.env.TANGLECLAW_MEDUSA_CODECS = savedEnv;
  });

  describe('off, as every project starts', () => {
    it('connects and sends plain text exactly as before', async () => {
      connect();
      assert.equal(socket.sent.length, 1, 'registered in the same turn as the open');
      const out = await send({ message: 'hello', requestId: 'plain-1' });
      assert.equal(out.status, 200, JSON.stringify(out.body));
      assert.deepEqual(hub.sent, [{ to: 'live-ws', from: workspaceId, message: 'hello', idempotencyKey: 'plain-1' }]);
      assert.deepEqual(hub.registered, [], 'and tells the Hub nothing');
    });

    it('refuses a structured send, and a request cannot switch it on', async () => {
      connect();
      for (const body of [
        { codec: 'auto' },
        { profile: 'reasoning-safe' },
        { canonicalMessage: KINDS['task.ack'] },
        { canonicalMessage: KINDS['task.ack'], codecsEnabled: true, medusaCodecs: true, reasoningModel: true }
      ]) {
        const out = await send({ message: 'hello', ...body });
        assert.equal(out.status, 400);
        assert.equal(out.body.code, 'MEDUSA_CODECS_DISABLED');
        assert.match(out.body.error, /medusaCodecs/, 'says how to turn it on');
      }
      assert.deepEqual(hub.sent, []);
      assert.equal(store.getDb().prepare('SELECT COUNT(*) AS n FROM medusa_exchanges').get().n, 0, 'nothing is recorded either');
    });

    it('counts only a literal true as opted in', () => {
      for (const value of [undefined, 'true', 1, null]) {
        setOptIn(value);
        assert.equal(codecs.codecsOptedIn(project.path), false, String(value));
      }
      process.env.TANGLECLAW_MEDUSA_CODECS = 'true';
      assert.equal(codecs.codecsOptedIn(project.path), false);
    });
  });

  it('is turned on by the project\'s setting, or by the server-wide switch', () => {
    setOptIn(true);
    assert.equal(codecs.codecsOptedIn(project.path), true);
    assert.equal(codecs.codecsOptedIn(null), false, 'the Project Master has no project to opt in');
    setOptIn(false);
    assert.equal(codecs.codecsOptedIn(project.path), false);
    process.env.TANGLECLAW_MEDUSA_CODECS = '1';
    assert.equal(codecs.codecsOptedIn(project.path), true);
    assert.equal(codecs.codecsOptedIn(null), true);
  });

  describe('opted in', () => {
    beforeEach(() => setOptIn(true));

    it('tells the Hub what the session can be sent, before its socket registers', async () => {
      connect();
      assert.deepEqual(socket.sent, [], 'the socket waits');
      while (socket.sent.length === 0) await settle();
      assert.equal(hub.registered.length, 1);
      assert.equal(hub.registered[0].workspaceId, workspaceId);
      assert.deepEqual(hub.registered[0].supportedCodecs, [...codecs.SUPPORTED_CODECS]);
      assert.equal(hub.registered[0].reasoningModel, true, 'the bundled claude profile declares it');
      assert.equal(JSON.stringify(hub.registered[0]).includes(tmpDir), false, 'no local path');
    });

    it('still connects when the Hub refuses that', async () => {
      hub.registerStatus = 409;
      connect();
      while (socket.sent.length === 0) await settle();
      assert.deepEqual(JSON.parse(socket.sent[0]), { type: 'register', workspaceId });
    });

    it('says nothing for a participant that is no session', () => {
      assert.equal(codecs.advertiseSession({ sessionId: 'master', projectPath: project.path, workspaceId: 'm-1', baseUrl: 'http://hub' }), null);
      assert.equal(codecs.sessionReasoningModel('master'), null);
    });

    it('goes by the model the session is bound to', () => {
      const { getEngineProfile } = codecs._deps;
      codecs._deps.getEngineProfile = () => ({ capabilities: { reasoningModel: { default: true, models: { small: false } } } });
      try {
        assert.equal(codecs.sessionReasoningModel(session.id), true);
        profileReconciler.setDesiredProfile(`session:${session.id}`, { engine: 'claude', model: 'small' });
        assert.equal(codecs.sessionReasoningModel(session.id), false);
        codecs._deps.getEngineProfile = () => { throw new Error('unreadable'); };
        assert.equal(codecs.sessionReasoningModel(session.id), null, 'not knowing never stops a message');
      } finally {
        codecs._deps.getEngineProfile = getEngineProfile;
      }
    });

    it('sends plain text exactly as before', async () => {
      connect();
      await send({ message: 'hello', requestId: 'plain-2' });
      assert.deepEqual(hub.sent, [{ to: 'live-ws', from: workspaceId, message: 'hello', idempotencyKey: 'plain-2' }]);
    });

    it('sends the message addressed, with the codec as asked for and the sender\'s model', async () => {
      connect();
      const out = await send({ message: 'please build', requestId: 'build-1', codec: 'auto', profile: 'reasoning-safe', canonicalMessage: KINDS['task.assign'] });
      assert.equal(out.status, 200, JSON.stringify(out.body));
      assert.deepEqual(hub.sent, [{
        to: 'live-ws', from: workspaceId, message: 'please build', idempotencyKey: 'build-1', codec: 'auto', profile: 'reasoning-safe', reasoningModel: true,
        canonicalMessage: { ...KINDS['task.assign'], from: workspaceId, to: 'live-ws' }
      }]);
    });

    it('gives a plain-text peer the readable line when the sender wrote no text', async () => {
      connect();
      await send({ canonicalMessage: KINDS['task.ack'] });
      assert.equal(hub.sent[0].message, `[task.ack] ${workspaceId} -> live-ws | id=t-1 | status=accepted`);
    });

    it('says the session is not connected, not that text is missing', async () => {
      const out = await send({ canonicalMessage: KINDS['task.ack'] });
      assert.equal(out.body.code, 'NOT_LISTENING', JSON.stringify(out.body));
      assert.deepEqual(hub.sent, []);
    });

    it('refuses a bad structured message before anything is recorded or sent', async () => {
      connect();
      const out = await send({ message: 'x', canonicalMessage: { kind: 'decision.verdict' } });
      assert.equal(out.status, 400);
      assert.equal(out.body.code, 'MEDUSA_CANONICAL_MESSAGE_INVALID');
      assert.deepEqual(hub.sent, []);
      assert.equal(store.getDb().prepare('SELECT COUNT(*) AS n FROM medusa_exchanges').get().n, 0);
    });

    it('follows a peer that came back under a new handle, address and all', async () => {
      connect();
      hub.roster = [{ id: CURRENT, name: 'peer', listener: { active: true }, connected: true }];
      const out = await send({ to: STALE, codec: 'auto', canonicalMessage: KINDS['task.ack'] });
      assert.equal(out.status, 200, JSON.stringify(out.body));
      assert.deepEqual(hub.sent.map((sent) => [sent.to, sent.canonicalMessage.to]), [[STALE, STALE], [CURRENT, CURRENT]]);
    });

    it('reaches the Hub once for a request id, however often it is repeated', async () => {
      connect();
      const body = { requestId: 'once-1', codec: 'auto', canonicalMessage: KINDS['state.update'] };
      assert.equal((await send(body)).status, 200);
      const again = await send(body);
      assert.equal(again.status, 409);
      assert.equal(again.body.code, 'SEND_ALREADY_ATTEMPTED');
      assert.equal(hub.sent.length, 1);
    });
  });
});

describe('what the core send path adds', () => {
  it('names the sender\'s model only beside a structured message', async () => {
    const sessionId = 'core-sender';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-codecs-core-'));
    const bodies = [];
    const fetchImpl = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ success: true, status: 'received', id: 'm1' }) };
    };
    medusa.startSession({ projectPath: dir, sessionId, name: 'Core', wsFactory: (url) => new FakeWS(url) });
    try {
      for (const extra of [{}, { codec: 'auto', codecsEnabled: true }]) {
        await medusa.sendMessage({ sessionId, to: 'live-ws', message: 'hi', reasoningModel: true, fetchImpl, ...extra });
      }
    } finally {
      medusa.stopSession(sessionId);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.deepEqual(bodies.map((body) => body.reasoningModel), [undefined, true]);
  });
});

describe('a stale handle', () => {
  it('moves the message\'s own address with the request\'s', () => {
    const fields = { codec: 'auto', canonicalMessage: { kind: 'task.ack', from: 'a', to: 'old-1' } };
    assert.deepEqual(codecs.retargetCodecFields(fields, 'old-1', 'new-2'), { codec: 'auto', canonicalMessage: { kind: 'task.ack', from: 'a', to: 'new-2' } });
    assert.equal(fields.canonicalMessage.to, 'old-1', 'the original is not changed');
  });

  it('changes nothing else', () => {
    for (const fields of [{}, { codec: 'auto' }, { canonicalMessage: { kind: 'x' } }, { canonicalMessage: { kind: 'x', to: 'other' } }]) {
      assert.equal(codecs.retargetCodecFields(fields, 'old-1', 'new-2'), fields);
    }
  });
});

describe('tc message send with a structured message', () => {
  /**
   * Run the verb and return what it posted.
   * @param {string[]} argv - Arguments after `message`.
   * @returns {Promise<{res: object, posted: object[]}>}
   */
  async function run(argv) {
    const posted = [];
    const res = await messageVerb.run({
      env: {}, argv,
      getJson: async () => ({ project: 'p', projectId: 1 }),
      postJson: async (_url, body) => { posted.push(body); return { status: 'received', id: 'm1', to: 'live-ws' }; }
    });
    return { res, posted };
  }

  it('may leave the text to the server', async () => {
    const { res, posted } = await run(['send', '--codec', 'auto', '--canonical-json', '{"kind":"task.ack"}', 'live-ws']);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(posted.length, 1);
    assert.deepEqual(posted[0].canonicalMessage, { kind: 'task.ack' });
    assert.equal(posted[0].message, undefined);
  });

  it('takes a message up to the size the server takes, and no larger', async () => {
    const envelope = '{"kind":"x","p":""}'.length;
    /** @param {number} bytes - Size of the whole message. @returns {string} */
    const ofSize = (bytes) => JSON.stringify({ kind: 'x', p: 'a'.repeat(bytes - envelope) });
    assert.equal((await run(['send', '--canonical-json', ofSize(codecs.CANONICAL_MESSAGE_MAX_BYTES), 'live-ws'])).res.code, 0);
    const over = await run(['send', '--canonical-json', ofSize(codecs.CANONICAL_MESSAGE_MAX_BYTES + 1), 'live-ws']);
    assert.equal(over.res.code, 1);
    assert.deepEqual(over.posted, []);
  });

  it('still needs text without one', async () => {
    const { res, posted } = await run(['send', '--codec', 'auto', 'live-ws']);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /message text needs a value/);
    assert.deepEqual(posted, []);
  });
});
