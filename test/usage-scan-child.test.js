'use strict';

/*
 * The reader behind the usage windows (#4044, Rulings A6823-LA-4035 D1/D3 and
 * A6823-LA-4044): it goes on from where it stopped in every file, leaves out
 * files no window reaches, and works in slices. Real files in a scratch
 * folder; the process it runs in is `test/usage-windows-serving.test.js`'s
 * business.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUsageReader, handlersFor, sumUp, defaultLogDirs } = require('../lib/usage-scan-child');

const NOW = Date.parse('2026-12-24T12:00:00Z');
const HOUR = 3600000;
const DAY = 24 * HOUR;

let dir;
let bytesRead;
let opened;
const realRead = fs.readSync;
const realOpen = fs.openSync;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-usage-scan-'));
  bytesRead = 0;
  opened = [];
  fs.readSync = (...args) => {
    const got = realRead(...args);
    bytesRead += got;
    return got;
  };
  fs.openSync = (file, ...rest) => {
    opened.push(path.basename(String(file)));
    return realOpen(file, ...rest);
  };
});

afterEach(() => {
  fs.readSync = realRead;
  fs.openSync = realOpen;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** One finished Claude turn, as the CLI logs it, without the line end. */
const turn = (input, { at = NOW - HOUR, model = 'claude-sonnet-5-6', pad = '' } = {}) => JSON.stringify({
  type: 'assistant', pad, timestamp: new Date(at).toISOString(), message: { model, usage: { input_tokens: input, output_tokens: 0 } }
});

/** A log file in the scratch folder. */
const at = (name) => path.join(dir, name);

/** Input tokens of every record counted, in order. */
const inputs = (reader, provider = 'claude') => reader.records(provider).map((r) => r.inputTokens);

/** Put a file's last write `agoMs` before {@link NOW}. */
const age = (file, agoMs) => fs.utimesSync(file, new Date(NOW - agoMs), new Date(NOW - agoMs));

describe('usage reader: a file that has grown', () => {
  it('reads only what was appended, and holds a line back until it is finished', () => {
    const reader = createUsageReader();
    const file = at('s.jsonl');
    fs.writeFileSync(file, `${turn(1)}\n${turn(2)}\n`);
    reader.advance('claude', dir, { pass: 1 });
    assert.deepEqual(inputs(reader), [1, 2]);

    const third = turn(3);
    fs.appendFileSync(file, third.slice(0, 40));
    reader.advance('claude', dir, { pass: 2 });
    assert.deepEqual(inputs(reader), [1, 2], 'half a line is not a record');

    bytesRead = 0;
    fs.appendFileSync(file, `${third.slice(40)}\n${turn(4)}\n`);
    reader.advance('claude', dir, { pass: 3 });
    assert.deepEqual(inputs(reader), [1, 2, 3, 4]);
    // One byte more than the two lines: the line end before them.
    assert.equal(bytesRead, third.length + turn(4).length + 3, 'nothing before the held-back line is read again');

    bytesRead = 0;
    opened = [];
    reader.advance('claude', dir, { pass: 4 });
    assert.deepEqual([bytesRead, opened], [0, []], 'an unchanged file is not even opened');
    assert.deepEqual(inputs(reader), [1, 2, 3, 4]);
  });

  it('counts a complete last line that has no line end yet, once', () => {
    const reader = createUsageReader();
    const file = at('s.jsonl');
    fs.writeFileSync(file, `${turn(1)}\n${turn(2)}`);
    reader.advance('claude', dir, { pass: 1 });
    assert.deepEqual(inputs(reader), [1, 2]);
    fs.appendFileSync(file, `\n${turn(3)}`);
    reader.advance('claude', dir, { pass: 2 });
    assert.deepEqual(inputs(reader), [1, 2, 3]);
  });

  it('carries a Codex session\'s model over to the lines appended later, but not from a line that is not finished', () => {
    const state = (model) => JSON.stringify({ type: 'world_state', payload: { state: { collaboration_mode: { model } } } });
    const used = (n) => JSON.stringify({ type: 'token_usage_record', timestamp: new Date(NOW).toISOString(), payload: { session_id: 's', usage: { input_tokens: n } } });
    const reader = createUsageReader();
    const file = at('rollout.jsonl');
    const counted = () => reader.records('codex').map((r) => `${r.model}:${r.inputTokens}`);
    fs.writeFileSync(file, `${state('gpt-a')}\n${used(1)}\n`);
    reader.advance('codex', dir, { pass: 1 });
    fs.appendFileSync(file, `${used(2)}\n${state('gpt-b')}`);
    reader.advance('codex', dir, { pass: 2 });
    assert.deepEqual(counted(), ['gpt-a:1', 'gpt-a:2']);
    fs.appendFileSync(file, `\n${used(3)}\n`);
    reader.advance('codex', dir, { pass: 3 });
    assert.deepEqual(counted(), ['gpt-a:1', 'gpt-a:2', 'gpt-b:3']);
    // It looked finished, but more of it came, and that made it no JSON at all.
    fs.appendFileSync(file, state('gpt-c'));
    reader.advance('codex', dir, { pass: 4 });
    fs.appendFileSync(file, `x\n${used(4)}\n`);
    reader.advance('codex', dir, { pass: 5 });
    assert.equal(counted().at(-1), 'gpt-b:4');
  });

  it('reads a line longer than one step, and a character cut in two by a step', () => {
    const reader = createUsageReader();
    // Three bytes each, so that wherever a step ends, some line has one across it.
    const lines = [turn(1), turn(2, { pad: '€'.repeat(900000), model: 'modèle-€' }), ...Array.from({ length: 400 }, (_, i) => turn(i, { pad: '€'.repeat(3000), model: 'm€' }))];
    fs.writeFileSync(at('s.jsonl'), `${lines.join('\n')}\n`);
    reader.advance('claude', dir);
    const records = reader.records('claude');
    assert.equal(records.length, 402);
    assert.equal(records[1].model, 'modèle-€');
    assert.ok(records.slice(2).every((r, i) => r.model === 'm€' && r.inputTokens === i));
  });

  it('gives up on a line that has no end, keeps what came before it, and does not read it again', () => {
    const reader = createUsageReader();
    const file = at('s.jsonl');
    fs.writeFileSync(file, `${turn(1)}\n`);
    fs.truncateSync(file, 150 * 1024 * 1024); // zeros that take no room on the disk
    fs.writeFileSync(at('t.jsonl'), `${turn(2)}\n`);
    assert.equal(reader.advance('claude', dir, { pass: 1 }), 0);
    assert.deepEqual(inputs(reader).sort(), [1, 2]);
    bytesRead = 0;
    fs.appendFileSync(file, 'x');
    assert.equal(reader.advance('claude', dir, { pass: 2 }), 0);
    assert.equal(bytesRead, 0);
    assert.deepEqual(inputs(reader).sort(), [1, 2]);
  });

  it('reads less than 1 MB, in under 50 ms, when a 100 MB transcript has grown by 10 KB', () => {
    const reader = createUsageReader();
    const file = at('long.jsonl');
    const filler = `${JSON.stringify({ type: 'user', text: 'x'.repeat(4000) })}\n`.repeat(250);
    const megabyte = `${filler}${turn(1)}\n`;
    const fd = realOpen(file, 'w');
    for (let written = 0; written < 100 * 1024 * 1024; written += megabyte.length) fs.writeSync(fd, megabyte);
    fs.closeSync(fd);
    reader.advance('claude', dir, { pass: 1 });
    const before = reader.records('claude').length;
    assert.ok(bytesRead >= 100 * 1024 * 1024 && before >= 100);

    const took = [];
    for (let pass = 2; pass <= 4; pass++) {
      const added = `${JSON.stringify({ type: 'user', text: 'y'.repeat(10000) })}\n${turn(pass)}\n`;
      fs.appendFileSync(file, added);
      bytesRead = 0;
      const startedAt = performance.now();
      reader.advance('claude', dir, { pass });
      took.push(performance.now() - startedAt);
      assert.equal(bytesRead, added.length + 1, 'only what was appended');
    }
    assert.equal(reader.records('claude').length, before + 3);
    assert.ok(Math.min(...took) < 50, `took ${took.map((ms) => ms.toFixed(1)).join(', ')} ms`);
  });
});

describe('usage reader: a file that is not the one it read', () => {
  const original = `${turn(1)}\n${turn(2)}\n`;
  // Other lines, longer in all, but with a line's end where the reader stopped:
  // read on from there, only the last one would be seen.
  const others = `${turn(5)}\n${turn(6)}\n${turn(7)}\n`;
  const cases = {
    'got shorter': (file) => fs.writeFileSync(file, `${turn(7)}\n`),
    // No line ends where the reader stopped, which is all that gives this one away.
    'was written anew and has grown past its old size': (file) => fs.writeFileSync(file, `${turn(7, { pad: 'long' })}\n${turn(8, { pad: 'er' })}\n${turn(9)}\n`),
    'was written anew at the same size': (file) => {
      fs.writeFileSync(file, original.replace('"input_tokens":1', '"input_tokens":7'));
      age(file, 1000);
    },
    'has gone back in time': (file) => {
      fs.writeFileSync(file, others);
      age(file, DAY);
    },
    'is another file under the same name': (file) => {
      fs.writeFileSync(`${file}.new`, others);
      fs.renameSync(`${file}.new`, file);
    }
  };
  for (const [what, change] of Object.entries(cases)) {
    it(`is read from the start when it ${what}`, () => {
      const reader = createUsageReader();
      const file = at('s.jsonl');
      fs.writeFileSync(file, original);
      age(file, HOUR);
      reader.advance('claude', dir, { pass: 1 });
      assert.deepEqual(inputs(reader), [1, 2]);
      change(file);
      reader.advance('claude', dir, { pass: 2 });
      const fresh = createUsageReader();
      fresh.advance('claude', dir);
      assert.deepEqual(inputs(reader), inputs(fresh), 'the same as reading the file for the first time');
      assert.notDeepEqual(inputs(reader), [1, 2]);
    });
  }

  it('reads a Grok document whole again when it has changed', () => {
    const file = at('cwd/session/usage.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const write = (...counts) => fs.writeFileSync(file, JSON.stringify({ turns: counts.map((n) => ({ endedAt: new Date(NOW).toISOString(), inputTokens: n })) }, null, 2));
    const reader = createUsageReader();
    write(1);
    reader.advance('grok', dir, { pass: 1 });
    write(1, 2);
    reader.advance('grok', dir, { pass: 2 });
    assert.deepEqual(inputs(reader, 'grok'), [1, 2]);
    opened = [];
    reader.advance('grok', dir, { pass: 3 });
    assert.deepEqual(opened, []);
  });
});

describe('usage reader: which files', () => {
  it('leaves out a file last written before the cutoff, and only that', () => {
    const files = { 'new.jsonl': HOUR, 'nine-days.jsonl': 9 * DAY, 'last-month.jsonl': 40 * DAY };
    for (const [name, ago] of Object.entries(files)) {
      fs.writeFileSync(at(name), `${turn(ago / HOUR, { at: NOW - ago })}\n`);
      age(at(name), ago);
    }
    const reader = createUsageReader();
    reader.advance('claude', dir, { pass: 1, cutoffMs: NOW - 23 * DAY });
    assert.deepEqual(opened, ['new.jsonl', 'nine-days.jsonl'], 'newest first; older than a week but inside the month is read');
    reader.advance('claude', dir, { pass: 2, cutoffMs: NOW - 60 * DAY });
    assert.deepEqual(opened, ['new.jsonl', 'nine-days.jsonl', 'last-month.jsonl'], 'a window further back adds the older file, and reads no other again');
  });

  it('goes on without a file that cannot be opened, and tries it again in the next pass', () => {
    fs.writeFileSync(at('a.jsonl'), `${turn(1)}\n`);
    fs.writeFileSync(at('b.jsonl'), `${turn(2)}\n`);
    let hidden = true;
    const reader = createUsageReader({
      stat: (file) => {
        const st = fs.statSync(file);
        // Gone between the look and the read.
        if (hidden && file.endsWith('a.jsonl')) fs.renameSync(file, `${file}.gone`);
        return st;
      }
    });
    assert.equal(reader.advance('claude', dir, { pass: 1 }), 0);
    assert.deepEqual(inputs(reader), [2]);
    hidden = false;
    fs.renameSync(at('a.jsonl.gone'), at('a.jsonl'));
    reader.advance('claude', dir, { pass: 2 });
    assert.deepEqual(inputs(reader).sort(), [1, 2]);
  });

  it('loses only the subfolder that vanishes while the folder is listed', () => {
    for (const name of ['p1', 'p2', 'p3/deeper']) {
      fs.mkdirSync(at(name), { recursive: true });
      fs.writeFileSync(at(`${name}/s.jsonl`), `${turn(name.length)}\n`);
    }
    const reader = createUsageReader({
      readdir: (folder) => {
        if (folder.endsWith('p2')) fs.rmSync(folder, { recursive: true });
        return fs.readdirSync(folder, { withFileTypes: true });
      }
    });
    reader.advance('claude', dir);
    assert.deepEqual(inputs(reader).sort(), [2, 9]);
  });

  it('forgets a file no pass has counted for a while, and reads it again if one does, but never one in use', () => {
    fs.writeFileSync(at('old.jsonl'), `${turn(1)}\n`);
    age(at('old.jsonl'), 40 * DAY);
    fs.writeFileSync(at('in-use.jsonl'), `${turn(2)}\n`);
    age(at('in-use.jsonl'), HOUR);
    const states = new Map();
    const reader = createUsageReader({ fileRecordCache: states });
    reader.advance('claude', dir, { pass: 1 });
    for (let pass = 2; pass < 100; pass++) reader.advance('claude', dir, { pass, cutoffMs: NOW - DAY });
    assert.equal(states.size, 2, 'kept for some minutes, in case it is asked for again');
    for (let pass = 100; pass < 200; pass++) reader.advance('claude', dir, { pass, cutoffMs: NOW - DAY });
    assert.deepEqual([...states.keys()], [at('in-use.jsonl')]);
    reader.advance('claude', dir, { pass: 200 });
    assert.deepEqual(inputs(reader), [2, 1]);
    assert.deepEqual(opened, ['in-use.jsonl', 'old.jsonl', 'old.jsonl'], 'the one in use is read once in all these passes');
  });
});

describe('usage reader: slices', () => {
  /** Call `advance` with no time at all until nothing is left, so that each call takes a single step. */
  const steps = (reader, opts, limit = 1000) => {
    let left = Infinity;
    for (let n = 1; n <= limit; n++) {
      const now = reader.advance('claude', dir, { ...opts, deadlineMs: 0 });
      assert.ok(now <= left, `${now} files left after ${left}`);
      if (now === 0) return n;
      left = now;
    }
    return assert.fail(`not done after ${limit} slices`);
  };

  it('goes on where the last slice stopped, within a file too, and reads nothing twice', () => {
    const megabyte = `${JSON.stringify({ type: 'user', text: 'x'.repeat(1020) })}\n`.repeat(1000);
    let size = 0;
    for (const name of ['a', 'b', 'c']) {
      const text = `${turn(1)}\n${megabyte.repeat(3)}${turn(2)}\n`;
      fs.writeFileSync(at(`${name}.jsonl`), text);
      size += text.length;
    }
    let listings = 0;
    const reader = createUsageReader({ readdir: (folder) => { listings += 1; return fs.readdirSync(folder, { withFileTypes: true }); } });
    const slices = steps(reader, { pass: 1 });
    assert.ok(slices > 9, `each slice is short (${slices})`);
    assert.deepEqual(inputs(reader), [1, 2, 1, 2, 1, 2]);
    // A step may stop inside a line, which the next one then starts with.
    assert.ok(bytesRead < size * 1.02, `read ${bytesRead} of ${size} bytes`);
    assert.equal(listings, 1, 'the folder is listed once per pass, not once per slice');
  });

  it('gets to the end when even looking at the files takes longer than a slice', () => {
    for (let i = 0; i < 30; i++) fs.writeFileSync(at(`${i}.jsonl`), `${turn(i)}\n`);
    let looks = 0;
    const reader = createUsageReader({ stat: (file) => { looks += 1; return fs.statSync(file); } });
    steps(reader, { pass: 1 }, 70);
    assert.equal(looks, 30, 'each file is looked at once');
    assert.equal(inputs(reader).length, 30);
  });

  it('keeps two passes with different cutoffs apart while both are under way', () => {
    for (const [name, days] of [['a', 0], ['b', 1], ['c', 40], ['d', 41]]) {
      fs.writeFileSync(at(`${name}.jsonl`), `${turn(days, { at: NOW - days * DAY })}\n`);
      age(at(`${name}.jsonl`), days * DAY);
    }
    const reader = createUsageReader();
    const far = { pass: 1, cutoffMs: NOW - 60 * DAY, deadlineMs: 0 };
    const near = { pass: 2, cutoffMs: NOW - 7 * DAY, deadlineMs: 0 };
    let farDone = false;
    let nearDone = false;
    for (let i = 0; i < 40 && !(farDone && nearDone); i++) {
      if (!farDone) farDone = reader.advance('claude', dir, far) === 0;
      if (!nearDone) nearDone = reader.advance('claude', dir, near) === 0;
    }
    assert.ok(farDone && nearDone);
    assert.equal(reader.records('claude', near.cutoffMs).length, 2);
    reader.advance('claude', dir, { ...far, deadlineMs: Infinity });
    assert.equal(reader.records('claude', far.cutoffMs).length, 4);
    assert.equal(opened.length, 4, 'no file is read for each of them');
  });

  it('has a look round before it touches each file', () => {
    fs.writeFileSync(at('a.jsonl'), `${turn(1)}\n`);
    fs.writeFileSync(at('b.jsonl'), `${turn(2)}\n`);
    let looks = 0;
    const reader = createUsageReader({ beforeEachStep: () => { if (++looks === 4) throw new Error('the server is gone'); } });
    assert.throws(() => reader.advance('claude', dir), /the server is gone/);
    assert.equal(opened.length, 1, 'two looks at files, one read, and then no more');
  });
});

describe('usage reader: a synthetic Claude line (#4074)', () => {
  it('skips an assistant line whose model is "<synthetic>" and keeps the real turns around it', () => {
    // Claude Code writes this line itself (an API error relayed into the
    // transcript, an interrupted-turn notice): type assistant, a timestamp,
    // an all-zero usage block. No model ran, so it is not a turn.
    fs.writeFileSync(at('a.jsonl'), `${turn(1)}\n${turn(0, { model: '<synthetic>' })}\n${turn(2, { model: 'claude-opus-5-6' })}\n`);
    const reader = createUsageReader();
    reader.advance('claude', dir, {});
    assert.deepEqual(inputs(reader), [1, 2]);
    assert.deepEqual(reader.records('claude').map((r) => r.model), ['claude-sonnet-5-6', 'claude-opus-5-6']);
  });
});

describe('usage reader: a Claude reply written over several lines (#4227)', () => {
  /** One line of a reply: Claude Code writes one per content block, each with the reply's id and its usage so far. */
  const block = (id, output, { input = 100, model = 'claude-opus-5-6', ...rest } = {}) => JSON.stringify({
    type: 'assistant', timestamp: new Date(rest.at || NOW - HOUR).toISOString(),
    message: { id, model, usage: { input_tokens: input, output_tokens: output, cache_creation_input_tokens: 10, cache_read_input_tokens: 1000 } }
  });
  const outputs = (reader) => reader.records('claude').map((r) => r.outputTokens);

  it('counts it once, with its largest output, whatever is written between its lines', () => {
    const toolResult = JSON.stringify({ type: 'user', message: { content: [] } });
    fs.writeFileSync(at('s.jsonl'), `${[block('m1', 3), toolResult, block('m1', 50), block('m2', 7), block('m1', 20)].join('\n')}\n`);
    const reader = createUsageReader();
    reader.advance('claude', dir);
    assert.deepEqual(outputs(reader), [50, 7]);
    const { models } = sumUp(reader.records('claude'), NOW, { fiveHour: NOW - 5 * HOUR, weekly: NOW - DAY, monthly: NOW - DAY, sprint: null });
    assert.equal(models['claude-opus-5-6'].fiveHour.totalTokens, 50 + 7 + 2 * (100 + 10 + 1000), 'its input and cache tokens are counted once too');
  });

  it('counts it once when its lines arrive in two reads of the file, also from a last line without a line end', () => {
    const file = at('s.jsonl');
    const reader = createUsageReader();
    fs.writeFileSync(file, `${block('m1', 3)}\n`);
    reader.advance('claude', dir, { pass: 1 });
    assert.deepEqual(outputs(reader), [3]);

    bytesRead = 0;
    const second = block('m1', 40);
    fs.appendFileSync(file, second);
    reader.advance('claude', dir, { pass: 2 });
    assert.equal(bytesRead, second.length + 1, 'the first line is not read again');
    assert.deepEqual(outputs(reader), [40]);

    fs.appendFileSync(file, `\n${block('m1', 50)}\n${block('m2', 7)}\n`);
    reader.advance('claude', dir, { pass: 3 });
    assert.deepEqual(outputs(reader), [50, 7]);
  });

  it('counts it once, for the session that has it whole, when a forked subagent\'s log repeats a line of it', () => {
    fs.mkdirSync(at('s/subagents'), { recursive: true });
    fs.writeFileSync(at('s.jsonl'), `${block('m1', 50)}\n${block('m1', 50)}\n`);
    fs.writeFileSync(at('s/subagents/agent-a.jsonl'), `${block('m1', 2)}\n${block('m2', 7)}\n`);
    // Whichever of the two is read first.
    for (const [older, newer] of [['s.jsonl', 's/subagents/agent-a.jsonl'], ['s/subagents/agent-a.jsonl', 's.jsonl']]) {
      age(at(older), 2 * HOUR);
      age(at(newer), HOUR);
      const reader = createUsageReader();
      reader.advance('claude', dir);
      assert.deepEqual(reader.records('claude').map((r) => `${r.sessionId}:${r.outputTokens}`).sort(), ['agent-a:7', 's:50']);
    }
  });

  it('puts a reply that was being written when a window began in or out of it whole', () => {
    fs.writeFileSync(at('s.jsonl'), `${block('m1', 50, { at: NOW - 2 * HOUR })}\n${block('m1', 50, { at: NOW })}\n`);
    const reader = createUsageReader();
    reader.advance('claude', dir);
    assert.equal(reader.records('claude', NOW - 3 * HOUR).length, 1);
    assert.equal(reader.records('claude', NOW - HOUR).length, 0, 'its second line is not taken for a reply of its own');
  });

  it('counts every line that names no reply', () => {
    fs.writeFileSync(at('s.jsonl'), `${[block(undefined, 5), block(undefined, 5), block('', 5)].join('\n')}\n`);
    const reader = createUsageReader();
    reader.advance('claude', dir);
    assert.deepEqual(outputs(reader), [5, 5, 5]);
  });
});

describe('usage reader: cached tokens in the total (#4233)', () => {
  const when = new Date(NOW - HOUR).toISOString();
  const starts = { fiveHour: NOW - 5 * HOUR, weekly: NOW - DAY, monthly: NOW - DAY, sprint: NOW - DAY };
  /** One record of each engine as its own log has it: 90 cached tokens, 5 written. */
  const logs = {
    // These two count the cached tokens in their input, and their own total is input and output.
    codex: { file: 'rollout.jsonl', total: 105, input: 100, text: { type: 'token_usage_record', timestamp: when, payload: { session_id: 's', usage: { input_tokens: 100, cached_input_tokens: 90, output_tokens: 5, total_tokens: 105 } } } },
    grok: { file: 'cwd/s/usage.json', total: 105, input: 100, text: { turns: [{ endedAt: when, inputTokens: 100, cachedReadTokens: 90, outputTokens: 5, totalTokens: 105 }] } },
    // These two leave them out of it.
    claude: { file: 's.jsonl', total: 105, input: 10, text: { type: 'assistant', timestamp: when, message: { id: 'm1', usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } } } },
    antigravity: { file: 's/.system_generated/logs/transcript.jsonl', total: 105, input: 10, text: { created_at: when, input_tokens: 10, cache_read_tokens: 90, output_tokens: 5 } }
  };
  for (const [provider, { file, total, input, text }] of Object.entries(logs)) {
    it(`counts them once for ${provider}, in every window, and leaves the numbers per kind as they are`, () => {
      fs.mkdirSync(path.dirname(at(file)), { recursive: true });
      fs.writeFileSync(at(file), JSON.stringify(text));
      const reader = createUsageReader();
      reader.advance(provider, dir);
      const { models, sessions } = sumUp(reader.records(provider), NOW, starts);
      const { fiveHour, weekly, monthly, sprint } = models.unknown;
      assert.deepEqual([fiveHour, weekly, monthly, sprint, sessions.s.unknown.weekly].map((w) => w.totalTokens), Array(5).fill(total));
      assert.deepEqual([fiveHour.inputTokens, fiveHour.cacheReadInputTokens, fiveHour.outputTokens], [input, 90, 5]);
    });
  }
});

describe('usage reader: the sums', () => {
  const starts = { fiveHour: NOW - 5 * HOUR, weekly: NOW - 7 * DAY, monthly: NOW - 23 * DAY, sprint: NOW - 2 * DAY };
  const record = (agoMs, inputTokens, extra = {}) => ({
    provider: 'claude', model: 'm', sessionId: 's', timestampMs: NOW - agoMs, inputTokens, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, ...extra
  });
  const totals = (windows) => Object.fromEntries(Object.entries(windows).map(([kind, w]) => [kind, w && w.totalTokens]));

  it('sums each window from its own start, per model and per session and model', () => {
    const { models, sessions } = sumUp([record(0, 2), record(HOUR, 1), record(DAY, 10), record(3 * DAY, 100), record(9 * DAY, 1000), record(HOUR, 5, { model: 'n' })], NOW, starts);
    assert.deepEqual(totals(models.m), { fiveHour: 3, weekly: 113, monthly: 1113, sprint: 13 }, 'up to and including this instant');
    assert.deepEqual(Object.keys(sessions.s), ['m', 'n'], 'a session that switched models has both');
    assert.deepEqual(totals(sessions.s.m), { fiveHour: 3, weekly: 113, sprint: 13 });
  });

  it('gives no sprint window without a sprint start', () => {
    assert.equal(sumUp([record(HOUR, 1)], NOW, { ...starts, sprint: null }).models.m.sprint, null);
  });

  it('answers a slice with sums only when it ends the pass, or when partial ones are asked for', () => {
    fs.writeFileSync(at('a.jsonl'), `${turn(1)}\n`);
    fs.writeFileSync(at('b.jsonl'), `${turn(2)}\n`);
    fs.writeFileSync(at('gone-by.jsonl'), `${turn(3, { at: NOW - 30 * DAY })}\n`);
    const { read } = handlersFor(createUsageReader());
    const slice = { provider: 'claude', dir, pass: 1, nowMs: NOW, starts, budgetMs: 60000, partial: false };
    assert.deepEqual(read({ ...slice, budgetMs: -1 }), { pass: 1, filesLeft: 3, complete: false });
    const partial = read({ ...slice, budgetMs: -1, partial: true });
    assert.deepEqual({ ...partial, models: null, sessions: null }, { pass: 1, filesLeft: 3, complete: false, models: null, sessions: null });
    const whole = read(slice);
    assert.deepEqual([whole.pass, whole.filesLeft, whole.complete], [1, 0, true]);
    assert.equal(whole.models['claude-sonnet-5-6'].fiveHour.totalTokens, 3);
    assert.deepEqual(Object.keys(whole.sessions).sort(), ['a', 'b'], 'a session without a record since the earliest window began is not listed, though its file was read');
  });

  it('knows where each engine keeps its logs', () => {
    assert.deepEqual(defaultLogDirs('/h'), {
      claude: '/h/.claude/projects', codex: '/h/.codex/sessions', antigravity: '/h/.gemini/antigravity-cli/brain', grok: '/h/.grok/sessions'
    });
  });
});
