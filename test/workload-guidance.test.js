'use strict';

/*
 * #1912, ADR 0020 §9: every engine's durable config tells the session to
 * report its workload, and `tc capabilities` names the verb. The guidance
 * claims only what the composition does.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { setLevel } = require('../lib/logger');

setLevel('error');

const engines = require('../lib/engines');
const { workloadLine } = require('../lib/ecosystem-primer');
const { DEFAULT_PROJECT_CONFIG } = require('../lib/project-config');

describe('workload guidance (#1912)', () => {
  it('the line names the verb, every emission point, the expiries, and that silence reads UNKNOWN', () => {
    const text = workloadLine('md').join(' ');
    assert.match(text, /tc workload set/);
    for (const point of ['dispatch acceptance', 'task transition', 'external wait', 'completion', 'before wrap', 'before exit', 'before it expires']) {
      assert.match(text, new RegExp(point), point);
    }
    // Derived from the constants the server enforces, not a copy of them.
    const { EXPIRY_MS } = require('../lib/workload-compose');
    const { STATES, CLEARANCES, WAIT_KINDS } = require('../lib/workload');
    assert.match(text, new RegExp(`${EXPIRY_MS.working / 60000} min working, ${EXPIRY_MS.complete / 60000} min otherwise`));
    assert.ok(text.includes(STATES.join('|')) && text.includes(CLEARANCES.join('|')) && text.includes(WAIT_KINDS.join('|')));
    assert.match(text, /reads UNKNOWN, never available/);
  });

  it('follows a changed expiry instead of repeating a stale one', () => {
    const compose = require('../lib/workload-compose');
    const { workloadSentence } = require('../lib/ecosystem-primer');
    const original = compose.EXPIRY_MS;
    try {
      Object.defineProperty(compose, 'EXPIRY_MS', { value: { ...original, working: 45 * 60000 }, configurable: true, writable: true });
      assert.match(workloadSentence(), /45 min working/);
    } finally {
      Object.defineProperty(compose, 'EXPIRY_MS', { value: original, configurable: true, writable: true });
    }
  });

  it('the comment form is #-prefixed and carries the same sentence', () => {
    const lines = workloadLine('comment');
    assert.ok(lines.every((l) => l.startsWith('#')));
    assert.match(lines.join(' ').replace(/\s*#\s*/g, ' '), /tc workload set/);
  });

  it('every engine\'s generated config carries it', () => {
    const generated = {
      'claude-md': engines._generateClaudeMd(DEFAULT_PROJECT_CONFIG, null),
      'operational-block': engines._generateOperationalBlock(DEFAULT_PROJECT_CONFIG, null),
      'codex-yaml': engines._generateCodexYaml(DEFAULT_PROJECT_CONFIG, null),
      // Moved to the real `.tangleclaw/aider-conventions.md` carrier since
      // #2439 — `.aider.conf.yml` itself no longer carries any rules/guide
      // prose, so this check needs both files' content concatenated.
      'aider-conf': `${engines._generateAiderConf(DEFAULT_PROJECT_CONFIG, null)}\n${engines._generateAiderConventionsMd(DEFAULT_PROJECT_CONFIG, null)}`,
      'gemini-md': engines._generateGeminiMd(DEFAULT_PROJECT_CONFIG, '# GEMINI.md', null)
    };
    for (const [name, text] of Object.entries(generated)) {
      const flat = String(text).replace(/\n#\s*/g, ' ');
      assert.match(flat, /tc workload set/, `${name} tells the session to report its workload`);
    }
  });
});

describe('the workload capability (#1912)', () => {
  it('whoami reports it for a registered project, and says why not otherwise', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const http = require('node:http');
    const store = require('../lib/store');
    const { createServer } = require('../server');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-workload-cap-'));
    store._setBasePath(tmp);
    store.init();
    const dir = path.join(tmp, 'p');
    fs.mkdirSync(dir);
    const project = store.projects.create({ name: 'cap-lane', path: dir, engine: 'claude' });
    const server = createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = (q) => new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port: server.address().port, path: `/api/tc/whoami${q}` }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve(JSON.parse(raw)));
      }).on('error', reject);
    });
    try {
      const withProject = await get(`?projectId=${project.id}`);
      const cap = withProject.capabilities.find((c) => c.id === 'workload');
      assert.ok(cap, 'workload is on the roster');
      assert.equal(cap.enabled, true);
      assert.match(cap.detail, /tc workload set/);
      const without = await get('');
      const none = (without.capabilities || []).find((c) => c.id === 'workload');
      if (none) assert.equal(none.enabled, false);
    } finally {
      await new Promise((r) => server.close(r));
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// Exercise the actual CLI verbs against a scripted listener and receipt store.
// The caller chooses each action. This checks guidance and effects, not a scheduler.
it('guides recovery after reply and ack, even if a partial or expired receipt hides work (#4460)', async () => {
  const { VERB_ROSTER } = require('../lib/tc-verbs');
  let messages = [{ id: 'm1', from: 'manager', fromConfiguredSuperior: true, message: 'Check A', replyRequired: true }];
  let workload = {};
  const writes = [];
  const getJson = async (path) => {
    if (path.startsWith('/api/tc/whoami')) return { project: { id: 1, name: 'p' } };
    if (path.endsWith('/messages')) return { messages };
    if (path.endsWith('/status')) return { state: 'listening' };
    if (path.includes('/exchanges?')) return { exchanges: [] };
    if (path === '/api/tc/workload') return workload;
    assert.fail(path);
  };
  const postJson = async (path, body) => {
    writes.push(path.split('/').pop());
    if (path.endsWith('/send')) {
      assert.equal(body.inReplyTo, 'm1');
      return { status: 'received' };
    }
    if (path === '/api/tc/workload') {
      const { tasks, ...fields } = body;
      workload = { receipt: { ...fields, seq: 1, refs: { tasks } } };
      return workload;
    }
    if (path.endsWith('/read')) {
      assert.deepEqual(body.ids, ['m1']);
      messages = [];
      return { state: 'listening' };
    }
    if (path.endsWith('/close')) return { exchange: { state: 'closed' } };
    assert.fail(path);
  };
  const run = async (id, ...argv) => {
    const result = await VERB_ROSTER.find((v) => v.id === id).run({ argv, env: {}, getJson, postJson });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  assert.match(await run('message', 'read'), /start the first authorized step now/);
  assert.deepEqual(writes, []);
  await run('message', 'send', '--in-reply-to', 'm1', 'manager', 'Checking A');
  await run('workload', 'set', 'working', '--clearance', 'do-not-clear', '--summary', 'Check A then B',
    '--task', 'A', '--task', 'B');
  for (const args of [['ack', 'm1'], ['read'], ['owed'], ['close', 'outbound']]) {
    assert.match(await run('message', ...args), /mail only.*tc workload show/);
  }
  const active = await run('workload', 'show');
  assert.match(active, /working, do-not-clear/);
  assert.match(active, /refs: A, B/);
  const receipt = workload.receipt;
  for (workload of [
    { receipt, workload: { receipt, provenance: 'stale', staleReason: 'expired' },
      composed: { availability: 'unknown', clearance: 'unknown' } },
    { receipt: { ...receipt, seq: 2, state: 'complete', refs: { tasks: ['A'] } } },
    {}
  ]) {
    const recovery = await run('workload', 'show');
    assert.match(recovery, /expire or be overwritten.*every governed task/);
    assert.match(recovery, /HOLD\/STOP.*exact gap to the owner/);
    assert.match(recovery, /next unfinished authorized step.*Never replay.*verified terminal evidence/);
    assert.match(recovery, /all outstanding .*--task/);
  }
  assert.deepEqual(writes, ['send', 'workload', 'read', 'close'], 'no automatic reply, replay or workload mutation');
});
