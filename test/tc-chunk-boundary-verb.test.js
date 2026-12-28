'use strict';

// #4406: the chunk-boundary protocol from a pane. What the routes decide is
// tested with the routes (test/api-chunk-boundary.test.js, which also runs these
// subcommands against them); here it is what `tc` sends, what it refuses before
// sending anything, and what it says when the answer is no or does not come.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { VERB_ROSTER, CHUNK_BOUNDARY_SUBVERBS, CHUNK_BOUNDARY_SYNTAX, receiptVerbLabel } = require('../lib/tc-verbs');
const { subverbsFor } = require('../lib/operating-primer');

const verb = VERB_ROSTER.find((v) => v.id === 'chunk-boundary');
const SHA = 'a'.repeat(40);
const BASE = '/api/sessions/Lane%20B/chunk-boundary';

/**
 * A receipt as the API returns it.
 * @param {object} [over] - Fields to replace
 * @returns {object}
 */
function receipt(over = {}) {
  return {
    receiptId: 'cbr_1', assignmentId: 'asg-1', chunkNumber: 1, train: 'v6.9.1', lane: 'Lane B', builder: 'Lane B',
    planRef: 'plans/x.md', commitSha: SHA, verificationReceipt: { passed: 12 }, planCheckpoint: { step: 1 },
    reflectionDetail: null, childAccountingDetail: null, state: 'prepare_clear', clearAttempts: 0, clearTargetSessionId: null, clearOutcome: null, supersededAt: null, ...over
  };
}

/**
 * Run `tc chunk-boundary` against answers given per route.
 * @param {string[]} argv
 * @param {Object<string, *>} [answers] - Keyed `GET <path>` or `POST <path>`; an Error is thrown
 * @returns {Promise<{code: number, stdout: string, stderr: string, calls: Array}>} `calls` leaves out the identity lookup
 */
async function run(argv, answers = {}) {
  const calls = [];
  const request = (method) => async (p, body) => {
    if (p.startsWith('/api/tc/whoami')) {
      if (answers.whoami instanceof Error) throw answers.whoami;
      return answers.whoami || { project: { id: 7, name: 'Lane B' }, sessionId: 41 };
    }
    calls.push(method === 'GET' ? [method, p] : [method, p, body]);
    const answer = answers[`${method} ${p}`];
    if (answer === undefined) throw new Error(`unexpected ${method} ${p}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const r = await verb.run({ argv, env: { TANGLECLAW_LAUNCH_ID: 'launch-1' }, getJson: request('GET'), postJson: request('POST') });
  return { stdout: '', stderr: '', ...r, calls };
}

/**
 * The error `bin/tc` throws for a refused request.
 * @param {number} status
 * @param {string} code
 * @param {string} error
 * @returns {Error}
 */
function refused(status, code, error) {
  return Object.assign(new Error(`answered ${status}`), { status, code, body: { code, error } });
}

/**
 * The error `bin/tc` throws when no answer came in time.
 * @returns {Error}
 */
function noAnswer() {
  return Object.assign(new Error('no answer within 10 s'), { code: 'API_UNREACHABLE_FROM_CONTEXT', timedOut: true });
}

describe('tc chunk-boundary (#4406)', () => {
  let dir;
  let good;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-cb-verb-'));
    fs.writeFileSync(path.join(dir, 'v.json'), '{"passed":12}');
    fs.writeFileSync(path.join(dir, 'c.json'), '{"step":1}');
    good = ['create', '--assignment', 'asg-1', '--train', 'v6.9.1', '--chunk', '1', '--commit', SHA, '--plan', 'plans/x.md',
      '--verification-file', path.join(dir, 'v.json'), '--checkpoint-file', path.join(dir, 'c.json'),
      '--reflection-complete', '--children-accounted', '--acknowledge'];
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  /**
   * The valid `create` arguments with one flag left out or its value replaced.
   * @param {string} flag
   * @param {string} [value] - Left out together with the flag when not given
   * @returns {string[]}
   */
  function createWith(flag, value) {
    const i = good.indexOf(flag);
    const bare = good[i + 1] === undefined || good[i + 1].startsWith('--');
    return [...good.slice(0, i), ...(value === undefined ? [] : [flag, value]), ...good.slice(i + (bare ? 1 : 2))];
  }

  it('is listed in help with every subverb, and each has its line in the manifest', () => {
    for (const sub of CHUNK_BOUNDARY_SUBVERBS) {
      assert.ok(verb.usage.includes(sub), sub);
      assert.equal(receiptVerbLabel('chunk-boundary', [sub, 'cbr_1']), `chunk-boundary.${sub}`);
    }
    assert.equal(receiptVerbLabel('chunk-boundary', ['cbr_secret']), 'chunk-boundary');
    const listed = subverbsFor('chunk-boundary');
    assert.deepEqual(listed.map((s) => s.id), CHUNK_BOUNDARY_SUBVERBS);
    for (const s of listed) assert.equal(s.syntax, `tc chunk-boundary ${s.id} ${CHUNK_BOUNDARY_SYNTAX[s.id]}`);
    for (const id of ['create', 'ready-to-clear', 'clear-intent', 'clear', 'clear-outcome', 'ready-after-clear']) {
      assert.match(listed.find((s) => s.id === id).exitRefusal, /\bno (clear )?answer\b/, `${id}: a missing answer is not a refusal`);
    }
  });

  describe('create', () => {
    it('sends the evidence, the statements and this pane\'s own identity', async () => {
      const r = await run([...good, '--reflection-detail', 'no defect'], { [`POST ${BASE}`]: { ok: true, receipt: receipt() } });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.calls, [['POST', BASE, {
        assignmentId: 'asg-1', train: 'v6.9.1', chunkNumber: 1, commitSha: SHA, planRef: 'plans/x.md', lane: 'Lane B', builder: 'Lane B',
        verificationReceipt: { passed: 12 }, planCheckpoint: { step: 1 },
        reflectionComplete: true, reflectionDetail: 'no defect', childAccountingComplete: true, childAccountingDetail: undefined,
        builderAcknowledged: true, sessionId: 41, launchId: 'launch-1'
      }]]);
      assert.match(r.stdout, /^Recorded\. Chunk 1 of asg-1 \(v6\.9\.1\): prepare_clear; commit aaaaaaaaaaaa; receipt cbr_1\n$/);
    });

    it('assumes none of the statements and none of the evidence: nothing is sent without each of them', async () => {
      for (const flag of good.filter((a) => a.startsWith('--'))) {
        const r = await run(createWith(flag));
        assert.deepEqual([r.code, r.calls.length], [1, 0], flag);
        assert.ok(r.stderr.includes(`missing ${flag}`), r.stderr);
      }
    });

    it('refuses a value it cannot use before sending anything', async () => {
      const file = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
      const cases = [
        ['--chunk', '0', /--chunk must be/], ['--chunk', '1.5', /--chunk must be/], ['--chunk', '1e1', /--chunk must be/],
        ['--commit', 'abc123', /full 40-character/], ['--train', '--chunk', /--train needs a value/], ['--plan', ' ', /--plan needs a value/],
        ['--verification-file', path.join(dir, 'none.json'), /ENOENT/],
        ['--verification-file', file('list.json', '[1]'), /JSON object/], ['--checkpoint-file', file('empty.json', '{}'), /at least one field/]
      ];
      for (const [flag, value, why] of cases) {
        const r = await run(createWith(flag, value));
        assert.deepEqual([r.code, r.calls.length], [1, 0], `${flag} ${value}`);
        assert.match(r.stderr, why);
      }
      const secret = await run(createWith('--checkpoint-file', file('bad.json', 'SECRET-abc')));
      assert.equal(secret.code, 1);
      assert.match(secret.stderr, /not valid JSON/);
      assert.ok(!secret.stderr.includes('SECRET'), 'the file\'s content is not repeated');
      assert.equal((await run([...good, '--acknowledge'])).code, 1, 'a flag given twice');
      assert.equal((await run([...good, '--force', 'yes'])).code, 1, 'an unknown flag');
    });

    it('calls a repeat harmless only when it says the same as the receipt on record', async () => {
      const same = await run(good, { [`POST ${BASE}`]: { ok: true, replay: true, receipt: receipt() } });
      assert.equal(same.code, 0);
      assert.match(same.stdout, /^Already recorded\./);
      const shouted = await run(good.map((arg) => (arg === SHA ? SHA.toUpperCase() : arg)), { [`POST ${BASE}`]: { ok: true, replay: true, receipt: receipt() } });
      assert.deepEqual([shouted.code, shouted.stderr], [0, ''], 'the server keeps the commit in lower case');
      assert.match(shouted.stdout, /^Already recorded\./);
      assert.equal(shouted.calls[0][2].commitSha, SHA.toUpperCase());
      const one = (flag, text) => (text === null ? good : [...good, flag, text]);
      for (const [flag, field] of [['--reflection-detail', 'reflectionDetail'], ['--children-detail', 'childAccountingDetail']]) {
        for (const [given, onRecord] of [[null, null], ['text A', 'text A'], ['text A', 'text B'], ['text A', null], [null, 'text B']]) {
          const r = await run(one(flag, given), { [`POST ${BASE}`]: { ok: true, replay: true, receipt: receipt({ [field]: onRecord }) } });
          const what = `${field}: ${given} on ${onRecord}`;
          if (given === onRecord) assert.deepEqual([r.code, /^Already recorded\./.test(r.stdout)], [0, true], what);
          else assert.deepEqual([r.code, r.stdout, /nothing was recorded.*differs in (\w+)\./.exec(r.stderr)?.[1]], [2, '', field], what);
        }
      }
      for (const [over, field] of [[{ commitSha: 'b'.repeat(40) }, 'commitSha'], [{ verificationReceipt: { passed: 11 } }, 'verificationReceipt'], [{ train: 'v6.9.0' }, 'train']]) {
        const other = await run(good, { [`POST ${BASE}`]: { ok: true, replay: true, receipt: receipt(over) } });
        assert.deepEqual([other.code, other.stdout], [2, '']);
        assert.ok(other.stderr.includes('nothing was recorded') && other.stderr.includes(field), other.stderr);
      }
    });

    it('records nothing from a pane bound to no project', async () => {
      const r = await run(good, { whoami: { project: null } });
      assert.deepEqual([r.code, r.calls.length], [2, 0]);
    });
  });

  it('sends each step to its own route with only what that route takes', async () => {
    const cases = [
      [['ready-to-clear', 'cbr_1'], 'ready-to-clear', {}],
      [['clear-intent', 'cbr_1', '--session', '88'], 'clear-intent', { targetSessionId: 88 }],
      [['clear-outcome', 'cbr_1', '--outcome', 'failed', '--detail', 'pane gone'], 'clear-outcome', { outcome: 'failed', detail: 'pane gone' }],
      [['ready-after-clear', 'cbr_1', '--generation', 'g2'], 'ready-after-clear', { sessionGeneration: 'g2' }]
    ];
    for (const [argv, route, body] of cases) {
      const r = await run(argv, { [`POST ${BASE}/cbr_1/${route}`]: { ok: true, receipt: receipt({ state: 'ready_to_clear' }) } });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.calls, [['POST', `${BASE}/cbr_1/${route}`, body]]);
    }
  });

  it('lets a coordinator name another lane, and offers that nowhere the Builder speaks for itself', async () => {
    const other = '/api/sessions/Lane%20C/chunk-boundary';
    const r = await run(['clear-intent', 'cbr_1', '--session', '88', '--project', 'Lane C'],
      { [`POST ${other}/cbr_1/clear-intent`]: { ok: true, receipt: receipt({ state: 'clear_intent_sent', clearAttempts: 1, clearTargetSessionId: 88 }) } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /clear attempt 1 for session 88: no outcome recorded/);
    assert.match(r.stdout, /Nothing was typed yet: tc chunk-boundary clear cbr_1 --project "Lane C"/);
    for (const argv of [[...good, '--project', 'Lane C'], ['ready-to-clear', 'cbr_1', '--project', 'Lane C'], ['ready-after-clear', 'cbr_1', '--project', 'Lane C']]) {
      const refusedLocally = await run(argv);
      assert.deepEqual([refusedLocally.code, refusedLocally.calls.length], [1, 0], argv[0]);
    }
  });

  it('refuses malformed steps before sending anything', async () => {
    for (const argv of [
      ['ready-to-clear'], ['ready-to-clear', '--session'], ['ready-to-clear', 'cbr_1', 'cbr_2'], ['clear-intent', 'cbr_1'],
      ['clear-intent', 'cbr_1', '--session', 'x'], ['clear-outcome', 'cbr_1'], ['clear-outcome', 'cbr_1', '--outcome', 'ok'], ['clear'],
      ['show'], ['show', '--assignment', 'asg-1'], ['show', 'cbr_1', '--chunk', '1'], ['show', '--assignment', 'a', '--chunk', 'x'], ['list'],
      ['validate-next-dispatch', '--assignment', 'a', '--train', 'v1', '--next-chunk', '1'],
      ['validate-next-dispatch', '--assignment', 'a', '--train', 'v1', '--next-chunk', '2', '--expected-commit', 'abc'], ['supersede', 'cbr_1']
    ]) {
      const r = await run(argv);
      assert.deepEqual([r.code, r.calls.length, r.stdout], [1, 0, ''], argv.join(' '));
      assert.match(r.stderr, /usage: tc chunk-boundary/);
    }
  });

  it('says what the server refused, with its code, and that an unanswered write is open', async () => {
    const no = await run(['ready-to-clear', 'cbr_1'], { [`POST ${BASE}/cbr_1/ready-to-clear`]: refused(409, 'CHUNK_BOUNDARY_TRANSITION_INVALID', 'Cannot move.') });
    assert.deepEqual([no.code, no.stdout], [2, '']);
    assert.match(no.stderr, /refused \[CHUNK_BOUNDARY_TRANSITION_INVALID\]: Cannot move\./);
    const open = await run(good, { [`POST ${BASE}`]: noAnswer() });
    assert.equal(open.code, 2);
    assert.match(open.stderr, /may have been recorded all the same/);
    await assert.rejects(run(['show', 'cbr_1'], { [`GET ${BASE}/cbr_1`]: noAnswer() }), /no answer/, 'a read leaves nothing open');
    await assert.rejects(run(['ready-to-clear', 'cbr_1'], { [`POST ${BASE}/cbr_1/ready-to-clear`]: refused(503, 'X', 'down') }));
  });

  it('says that nothing was sent when it is a lookup before the change that got no answer', async () => {
    const intent = { boundClear: true, receipt: receipt({ state: 'clear_intent_sent', clearAttempts: 1, clearTargetSessionId: 41 }) };
    for (const [argv, answers] of [
      [good, { whoami: noAnswer() }],
      [['ready-to-clear', 'cbr_1'], { whoami: noAnswer() }],
      [['clear', 'cbr_1'], { [`GET ${BASE}/cbr_1`]: noAnswer() }],
      [['clear', 'cbr_1'], { [`GET ${BASE}/cbr_1`]: intent, 'GET /api/sessions/Lane%20B/status': noAnswer() }]
    ]) {
      const r = await run(argv, answers);
      assert.deepEqual([r.code, r.stdout, r.calls.filter((c) => c[0] === 'POST')], [2, '', []], argv[0]);
      assert.match(r.stderr, /sent nothing.*\[API_UNREACHABLE_FROM_CONTEXT\]: no answer within 10 s/);
      assert.doesNotMatch(r.stderr, /may have been recorded/);
    }
  });

  it('passes on any other failure as it is, sent or not', async () => {
    const down = Object.assign(new Error('refused'), { code: 'API_UNREACHABLE_FROM_CONTEXT' });
    await assert.rejects(run(['ready-to-clear', 'cbr_1'], { [`POST ${BASE}/cbr_1/ready-to-clear`]: down }), /refused/);
    await assert.rejects(run(['ready-to-clear', 'cbr_1'], { whoami: new TypeError('a fault of ours') }), /a fault of ours/);
  });

  it('prints the arguments of one subverb with --help and asks the server nothing, and names a subverb it does not have', async () => {
    for (const sub of CHUNK_BOUNDARY_SUBVERBS) {
      for (const flag of ['--help', '-h']) {
        const r = await run([sub, flag]);
        assert.deepEqual([r.code, r.stderr, r.calls], [0, '', []]);
        assert.equal(r.stdout, `usage: tc chunk-boundary ${sub} ${CHUNK_BOUNDARY_SYNTAX[sub]}\n`);
      }
    }
    assert.match((await run([])).stderr, /^tc: chunk-boundary needs a subverb\.\nusage: /);
    const unknown = await run(['supersede', 'cbr_1']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /^tc: chunk-boundary has no subverb 'supersede'\.\nusage: /);
  });

  describe('clear', () => {
    const sent = (over) => ({ boundClear: true, receipt: receipt({ state: 'clear_intent_sent', clearAttempts: 1, clearTargetSessionId: 41, ...over }) });
    const at = (receiptAnswer, status, command) => ({
      [`GET ${BASE}/cbr_1`]: receiptAnswer, 'GET /api/sessions/Lane%20B/status': status, 'POST /api/sessions/Lane%20B/command': command
    });
    const live = { active: true, sessionId: 41, incomplete: [], cause: null };
    const posts = (r) => r.calls.filter((c) => c[0] === 'POST');

    it('sends the receipt, the attempt and the session and no command, and leaves the outcome to the coordinator', async () => {
      const r = await run(['clear', 'cbr_1'], at(sent({ clearAttempts: 3 }), live, { ok: true }));
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(posts(r), [['POST', '/api/sessions/Lane%20B/command', { chunkBoundaryClear: { receiptId: 'cbr_1', attempt: 3, sessionId: 41 } }]]);
      assert.match(r.stdout, /clear-outcome cbr_1 --project "Lane B" --outcome success/);
    });

    it('types nothing without an open intent for the session that is live now', async () => {
      for (const [answer, status, why] of [
        [{ receipt: receipt({ state: 'ready_to_clear' }) }, live, /record a clear-intent first/],
        [sent({ clearOutcome: 'uncertain' }), live, /needs a new clear-intent/],
        [sent({ supersededAt: '2026-12-27T10:00:00.000Z' }), live, /superseded/],
        [sent(), { active: true, sessionId: 42 }, /names session 41, but "Lane B" now runs session 42/],
        [sent(), { active: false }, /now runs no session/]
      ]) {
        const r = await run(['clear', 'cbr_1'], at(answer, status, { ok: true }));
        assert.equal(r.code, 2);
        assert.match(r.stderr, why);
        assert.deepEqual(r.calls.filter((c) => c[0] === 'POST'), [], String(why));
      }
    });

    it('says that it does not know when the server could not find out whether a session is live', async () => {
      for (const [status, why] of [
        [{ active: null, incomplete: ['active'], cause: 'read-timed-out', lastSession: { sessionId: 41 } }, /nothing was sent\. Whether "Lane B" has a live session is unknown \(read-timed-out\);/],
        [{ active: null, incomplete: ['active'], cause: null, lastSession: null }, /nothing was sent\. Whether "Lane B" has a live session is unknown;/]
      ]) {
        const r = await run(['clear', 'cbr_1'], at(sent(), status, { ok: true }));
        assert.deepEqual([r.code, r.stdout], [2, '']);
        assert.match(r.stderr, why);
        assert.doesNotMatch(r.stderr, /no session/);
        assert.deepEqual(r.calls.filter((c) => c[0] === 'POST'), []);
      }
    });

    it('says that a live pane without a session record has no recorded session ID', async () => {
      const untracked = {
        active: true, project: 'Lane B', engine: null, tmuxSession: 'Lane-B', startedAt: null, durationSeconds: null,
        incomplete: ['idle', 'lastOutputAge'], cause: null, idle: null, lastOutputAge: null, untracked: true
      };
      const r = await run(['clear', 'cbr_1'], at(sent(), untracked, { ok: true }));
      assert.deepEqual([r.code, r.stdout], [2, '']);
      assert.match(r.stderr, /nothing was sent\. The intent names session 41, but the live pane of "Lane B" has no recorded session ID\./);
      assert.doesNotMatch(r.stderr, /undefined|no session/);
      assert.deepEqual(r.calls.filter((c) => c[0] === 'POST'), []);
    });

    it('sends nothing when the pane could not be seen, and does not call the session gone', async () => {
      for (const over of [
        { cause: 'read-timed-out', incomplete: ['idle', 'lastOutputAge'] }, { cause: 'read-failed', incomplete: [] }, { cause: null, incomplete: ['idle'] }
      ]) {
        const r = await run(['clear', 'cbr_1'], at(sent(), { ...live, ...over }, { ok: true }));
        assert.deepEqual([r.code, r.stdout, posts(r)], [2, '', []], JSON.stringify(over));
        assert.match(r.stderr, /nothing was sent\. The pane of "Lane B" could not be seen/);
        assert.ok(!over.cause || r.stderr.includes(`(${over.cause})`), r.stderr);
        assert.doesNotMatch(r.stderr, /no session|gone/);
      }
    });

    it('sends nothing to a server that does not say it binds the clear', async () => {
      for (const boundClear of [undefined, false, 'true', 1]) {
        const r = await run(['clear', 'cbr_1'], at({ ...sent(), boundClear }, live, { ok: true }));
        assert.deepEqual([r.code, r.stdout, posts(r)], [2, '', []], String(boundClear));
        assert.match(r.stderr, /nothing was sent\. This server cannot bind the clear/);
      }
    });

    it('types nothing through a server from before the bound clear, even when the receipt was read from a newer one', async () => {
      const typed = [];
      /**
       * How the command route began before it knew the bound clear: raw keys first, then the text it cannot do without.
       * @param {object} body - The request body
       * @returns {object} The answer
       */
      const olderServer = (body) => {
        if (body && typeof body.rawKey === 'string') { typed.push(body.rawKey); return { ok: true }; }
        if (!body || !body.command) throw refused(400, 'BAD_REQUEST', 'command is required');
        typed.push(body.command);
        return { ok: true };
      };
      const answers = at(sent(), live, null);
      const asked = [];
      const r = await verb.run({
        argv: ['clear', 'cbr_1', '--project', 'Lane B'], env: {}, getJson: async (p) => answers[`GET ${p}`],
        postJson: async (p, body) => { asked.push(p); return olderServer(body); }
      });
      assert.deepEqual([r.code, typed, asked], [2, [], ['/api/sessions/Lane%20B/command']]);
      assert.match(r.stderr, /did not paste \/clear\. Refused \[BAD_REQUEST\]: command is required/);
    });

    it('says that the request did not paste only for a refusal known to come before the paste, and sends once whatever the answer', async () => {
      const known = {
        400: ['BAD_REQUEST'], 403: ['LAUNCH_BINDING_REQUIRED', 'LAUNCH_BINDING_INVALID', 'SLASH_COMMAND_OPERATOR_ONLY'], 423: ['CONTROL_HELD', 'CONTROL_STOPPED'],
        409: ['COORDINATOR_FENCED', 'COORDINATOR_REFRESH_DUE', 'COORDINATOR_EPOCH_MISMATCH', 'CLEAR_BINDING_CHANGED', 'TARGET_NOT_SAFE_TO_CLEAR',
          'STARTUP_NOT_READY', 'STARTUP_DIALOG', 'WRAP_RUNNING', 'MODEL_ADMISSION_HELD']
      };
      for (const [status, codes] of Object.entries(known)) {
        for (const code of codes) {
          const no = await run(['clear', 'cbr_1'], at(sent(), live, refused(Number(status), code, 'the reason')));
          assert.deepEqual([no.code, no.stderr, posts(no).length], [2, `tc: this request did not paste /clear. Refused [${code}]: the reason\n`, 1]);
        }
      }
      for (const err of [
        noAnswer(), refused(500, 'INTERNAL_ERROR', 'tmux failed'), refused(503, 'CLEAR_BINDING_CHANGED', 'a known code that is not a refusal'),
        refused(404, 'NOT_FOUND', 'tmux session not found'), refused(409, 'SOMETHING_NEW', 'unknown'), refused(409, undefined, 'no code'),
        Object.assign(new Error('answered 409 with a page'), { status: 409 }), Object.assign(new Error('no status'), { code: 'CONTROL_HELD' })
      ]) {
        const open = await run(['clear', 'cbr_1'], at(sent(), live, err));
        assert.deepEqual([open.code, open.stdout, posts(open).length], [2, '', 1], err.message);
        assert.match(open.stderr, /may or may not have been typed.*Do not send it again.*--outcome uncertain/, err.message);
        assert.doesNotMatch(open.stderr, /did not paste/);
      }
    });
  });

  it('shows a receipt by id or by chunk, and says when there is none', async () => {
    const byId = await run(['show', 'cbr_1'], { [`GET ${BASE}/cbr_1`]: { receipt: receipt() } });
    assert.match(byId.stdout, /Commit: a{40}\n[\s\S]*Verification: {"passed":12}\n/);
    const query = `GET ${BASE}?assignmentId=asg-1&chunkNumber=3`;
    const json = await run(['show', '--assignment', 'asg-1', '--chunk', '3', '--json'], { [query]: { receipt: receipt({ chunkNumber: 3 }) } });
    assert.deepEqual(JSON.parse(json.stdout), receipt({ chunkNumber: 3 }));
    const none = await run(['show', '--assignment', 'asg-1', '--chunk', '3'], { [query]: { receipt: null } });
    assert.deepEqual([none.code, none.stdout], [2, '']);
    assert.match(none.stderr, /chunk 3 of asg-1 has no receipt in "Lane B"/);
  });

  it('lists from chunk 1 and says where it stopped reading', async () => {
    const chunk = (n) => `GET ${BASE}?assignmentId=asg-1&chunkNumber=${n}`;
    const r = await run(['list', '--assignment', 'asg-1'], {
      [chunk(1)]: { receipt: receipt({ state: 'ready_after_clear' }) },
      [chunk(2)]: { receipt: receipt({ chunkNumber: 2, receiptId: 'cbr_2', supersededAt: '2026-12-27T10:00:00.000Z' }) }, [chunk(3)]: { receipt: null }
    });
    assert.deepEqual([r.code, r.stdout.split('\n')], [0, [
      'Chunk 1 of asg-1 (v6.9.1): ready_after_clear; commit aaaaaaaaaaaa; receipt cbr_1',
      'Chunk 2 of asg-1 (v6.9.1): superseded (was prepare_clear); commit aaaaaaaaaaaa; receipt cbr_2',
      'Chunk 3 of asg-1 has no receipt; higher chunk numbers were not read.', '']]);
  });

  it('exits 0 for the next chunk only when the server admits it in so many words', async () => {
    const route = `POST ${BASE}/validate-next-dispatch`;
    const argv = ['validate-next-dispatch', '--assignment', 'asg-1', '--train', 'v6.9.1', '--next-chunk', '2', '--expected-commit', SHA];
    const yes = await run(argv, { [route]: { ok: true, receipt: receipt({ state: 'ready_after_clear' }) } });
    assert.equal(yes.code, 0);
    assert.deepEqual(yes.calls[0][2], { candidate: { assignmentId: 'asg-1', train: 'v6.9.1', lane: 'Lane B', builder: 'Lane B', nextChunkNumber: 2, expectedPriorCommit: SHA } });
    for (const answer of [{ ok: false, hold: true, reason: 'receipt-stale', message: 'too old', receipt: null }, {}, { ok: 'yes' }]) {
      const hold = await run(argv, { [route]: answer });
      assert.deepEqual([hold.code, hold.stdout], [2, ''], JSON.stringify(answer));
      assert.match(hold.stderr, /HOLD \[(receipt-stale|unknown)\]: do not dispatch chunk 2/);
    }
  });
});
