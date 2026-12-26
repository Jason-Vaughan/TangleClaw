'use strict';

/*
 * Which model a session runs, read from the engine's own session files without
 * reading them whole (#4035). A transcript grows past a hundred megabytes and
 * every session on the machine has one, so what these tests pin is where the
 * readers look, how much they read, and that they do not read it twice. What a
 * record means is pinned in test/profile-reconciler.test.js.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const reconciler = require('../lib/profile-reconciler');

const KB = 1024;

/** A launch a minute ago, not on a whole second (a whole second means "low resolution" to the readers). */
const startedAtMs = Math.floor(Date.now() / 1000) * 1000 - 60_000 + 250;

let home;
let disk;
const real = {};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-bounded-read-'));
  reconciler._resetForTests();
  disk = { opened: [], bytes: 0, listed: [] };
  for (const name of ['openSync', 'readSync', 'readdirSync']) real[name] = fs[name];
  fs.openSync = (file, ...rest) => {
    if (String(file).endsWith('.jsonl')) disk.opened.push(path.basename(String(file), '.jsonl'));
    return real.openSync(file, ...rest);
  };
  fs.readSync = (...args) => {
    const n = real.readSync(...args);
    disk.bytes += n;
    return n;
  };
  fs.readdirSync = (dir, ...rest) => {
    disk.listed.push(path.basename(String(dir)));
    return real.readdirSync(dir, ...rest);
  };
});

afterEach(() => {
  Object.assign(fs, real);
  delete performance.now;
  fs.rmSync(home, { recursive: true, force: true });
  reconciler._resetForTests();
});

/** What `work` returned, and what it did to the disk. */
function watched(work) {
  Object.assign(disk, { opened: [], bytes: 0, listed: [] });
  const result = work();
  return { result, opened: [...disk.opened].sort(), bytes: disk.bytes, listed: [...disk.listed] };
}

const turn = (model) => ({ type: 'assistant', message: { model, content: [] } });
const words = (kb) => ({ type: 'user', message: { content: 'x'.repeat(kb * KB) } });
const ask = (uuid, id) => ({ type: 'user', uuid, message: { content: `<command-name>/model</command-name>\n<command-args>${id}</command-args>` } });
const accepted = (parentUuid) => ({ type: 'user', parentUuid, message: { content: '<local-command-stdout>Set model to `A Model` and saved as your default for new sessions</local-command-stdout>' } });
const refused = (parentUuid, id) => ({ type: 'system', parentUuid, content: `<local-command-stdout>Model '${id}' not found</local-command-stdout>`, commandRun: { command: 'model', args: id } });

/**
 * Write a Claude transcript the way Claude Code does: a first line that names
 * neither folder nor time, then one record a second from the launch on.
 * @param {string} folder - Under `projects`.
 * @param {string} session
 * @param {string} cwd - For every row that does not name its own.
 * @param {object[]} rows
 * @returns {string} The file.
 */
function transcript(folder, session, cwd, rows) {
  const file = path.join(home, 'projects', folder, `${session}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stamped = rows.map((row, i) => ({ cwd, sessionId: session, timestamp: new Date(startedAtMs + (i + 1) * 1000).toISOString(), ...row }));
  fs.writeFileSync(file, [{ type: 'summary' }, ...stamped].map((row) => `${JSON.stringify(row)}\n`).join(''));
  return file;
}

/** The model the Claude reader reports for the session launched in `projectPath`. */
function claudeModel(projectPath, deps = {}) {
  const read = reconciler._readClaudeActiveModel({ claudeHome: home, projectPath, startedAtMs, ...deps });
  return read && read.model;
}

/**
 * Write the transcript of a subagent that session `mine` started in
 * `/invented/lane`, in every place the reader or the snapshot could meet one:
 * where Claude Code keeps it, beside the sessions' own, and in a folder that
 * only its name tells apart. Every record names the project's folder and its
 * parent session's id.
 */
function subagentTranscripts() {
  const rows = [{ ...turn('model-of-the-subagent'), sessionId: 'mine' }];
  transcript('-invented-lane/mine/subagents', 'agent-1', '/invented/lane', rows);
  transcript('-invented-lane', 'agent-2', '/invented/lane', rows);
  transcript('subagents', 'three', '/invented/lane', rows);
}

/** Let `ms` pass on the clock the readers use, without waiting. */
function passTime(ms) {
  const now = performance.now.bind(performance);
  performance.now = () => now() + ms;
}

describe('where the Claude reader looks', () => {
  it('goes straight to the folder of a project whose path has a space in it', () => {
    transcript('-invented-TiLT-v2', 'mine', '/invented/TiLT v2', [turn('model-a')]);
    transcript('-invented-other', 'other', '/invented/other', [turn('model-b')]);
    const read = watched(() => claudeModel('/invented/TiLT v2'));
    assert.equal(read.result, 'model-a');
    assert.deepEqual(new Set(read.opened), new Set(['mine']), 'no other project was read');
    assert.deepEqual(read.listed, ['-invented-TiLT-v2'], 'nor even listed');
  });

  it('tells apart projects that share one folder by the folder their records name', () => {
    for (const [session, cwd] of [['spaced', '/invented/TiLT v2'], ['dashed', '/invented/TiLT-v2'], ['dotted', '/invented/TiLT.v2']]) {
      transcript('-invented-TiLT-v2', session, cwd, [turn(`model-of-${session}`)]);
    }
    assert.equal(claudeModel('/invented/TiLT v2'), 'model-of-spaced');
    assert.equal(claudeModel('/invented/TiLT-v2'), 'model-of-dashed');
    assert.equal(claudeModel('/invented/TiLT.v2'), 'model-of-dotted');
  });

  it('keeps a session that works in a subfolder of its project', () => {
    transcript('-invented-lane', 'mine', '/invented/lane', [turn('model-a'), { ...turn('model-b'), cwd: '/invented/lane/.tangleclaw/plans' }]);
    assert.equal(claudeModel('/invented/lane'), 'model-b');
  });

  it('rules out a transcript that names a folder outside the project, a sibling of a longer name included', () => {
    for (const outside of ['/invented/TiLT v2-other', '/invented']) {
      transcript('-invented-TiLT-v2', 'mine', '/invented/TiLT v2', [turn('model-a'), { ...turn('model-b'), cwd: outside }]);
      reconciler._resetForTests();
      assert.equal(claudeModel('/invented/TiLT v2'), null, outside);
    }
  });

  it('rules out a transcript that began in a subfolder: that is another session', () => {
    transcript('-invented-lane', 'mine', '/invented/lane/sub', [turn('model-a')]);
    assert.equal(claudeModel('/invented/lane'), null);
  });

  it('never takes a subagent for the session that started it, though its records name both', () => {
    subagentTranscripts();
    assert.equal(claudeModel('/invented/lane'), null);
    assert.equal(claudeModel('/invented/lane', { engineSessionId: 'mine' }), null, 'nor by the parent\'s id');
    transcript('-invented-lane', 'mine', '/invented/lane', [turn('model-a')]);
    assert.equal(claudeModel('/invented/lane'), 'model-a');
  });
});

describe('how much the Claude reader reads', () => {
  it('reads 64 KB at each end of a transcript, then nothing until it changes, then 64 KB', () => {
    const file = transcript('-invented-lane', 'mine', '/invented/lane', [turn('model-a'), ...Array(60).fill(words(100)), turn('model-b')]);
    const first = watched(() => claudeModel('/invented/lane'));
    assert.equal(first.result, 'model-b');
    assert.equal(first.bytes, 128 * KB, 'of about 6 MB');

    const again = watched(() => claudeModel('/invented/lane'));
    assert.equal(again.result, 'model-b');
    assert.deepEqual(again.opened, []);

    fs.appendFileSync(file, `${JSON.stringify({ cwd: '/invented/lane', timestamp: new Date().toISOString(), ...turn('model-c') })}\n`);
    const grown = watched(() => claudeModel('/invented/lane'));
    assert.equal(grown.result, 'model-c');
    assert.deepEqual(grown.opened, ['mine']);
    assert.equal(grown.bytes, 64 * KB);
  });

  it('reads further back when the newest records do not name the model', () => {
    transcript('-invented-lane', 'mine', '/invented/lane',
      [...Array(20).fill(words(100)), turn('model-a'), words(300), ask('q', 'no-such-model'), refused('q', 'no-such-model')]);
    const read = watched(() => claudeModel('/invented/lane'));
    assert.equal(read.result, 'model-a', 'a refused switch changes nothing');
    assert.ok(read.bytes <= 640 * KB, `${read.bytes} bytes of about 2.3 MB`);
  });

  it('reads further back past the messages Claude Code wrote itself (#4056)', () => {
    transcript('-invented-lane', 'mine', '/invented/lane', [...Array(20).fill(words(100)), turn('model-a'), words(300), turn('<synthetic>')]);
    const read = watched(() => claudeModel('/invented/lane'));
    assert.equal(read.result, 'model-a');
    assert.ok(read.bytes <= 640 * KB, `${read.bytes} bytes of about 2.3 MB`);
  });

  it('reports an accepted /model switch that no turn has followed yet', () => {
    transcript('-invented-lane', 'mine', '/invented/lane', [turn('model-a'), words(500), ask('q', 'model-b'), accepted('q')]);
    assert.equal(claudeModel('/invented/lane'), 'model-b');
  });

  it('reads back to the /model request when the newest records hold only its answer, after an older turn', () => {
    transcript('-invented-lane', 'mine', '/invented/lane', [words(500), ask('q', 'model-b'), words(100), turn('model-a'), words(20), accepted('q')]);
    assert.equal(claudeModel('/invented/lane'), 'model-b');
  });

  it('stops at the records of the time asked about', () => {
    transcript('-invented-lane', 'mine', '/invented/lane', [turn('model-a'), ...Array(20).fill(words(100))]);
    const read = watched(() => claudeModel('/invented/lane', { minRecordTimestampMs: startedAtMs + 20_500 }));
    assert.equal(read.result, null, 'the turn came before the time asked about');
    assert.ok(read.bytes <= 320 * KB, `${read.bytes} bytes of about 2 MB`);
  });
});

describe('a session whose transcript is not in its project\'s folder', () => {
  /** Three other projects with two transcripts each. */
  function neighbours() {
    for (const name of ['one', 'two', 'three']) {
      for (const n of [1, 2]) transcript(`-invented-${name}`, `${name}-${n}`, `/invented/${name}`, [turn('model-b'), ...Array(3).fill(words(100))]);
    }
  }

  it('costs one look at the first records of the others, and then nothing', () => {
    neighbours();
    const first = watched(() => claudeModel('/invented/lane'));
    assert.equal(first.result, null);
    assert.deepEqual(first.opened, ['one-1', 'one-2', 'three-1', 'three-2', 'two-1', 'two-2']);
    assert.equal(first.bytes, 6 * 64 * KB, 'first records only');

    const again = watched(() => claudeModel('/invented/lane'));
    assert.deepEqual(again.opened, []);
    assert.deepEqual(again.listed, ['-invented-lane'], 'its own folder, and no other');
  });

  it('looks later only where a file has come or gone, and reads no first records twice', () => {
    neighbours();
    claudeModel('/invented/lane');
    transcript('-invented-two', 'two-3', '/invented/two', [turn('model-b')]);
    passTime(6000);
    const later = watched(() => claudeModel('/invented/lane'));
    assert.equal(later.result, null);
    assert.deepEqual(later.opened, ['two-3']);
    assert.deepEqual(later.listed, ['-invented-lane', 'projects', '-invented-two']);
  });

  it('is found once its transcript appears under a name nobody expected, at once and from then on', () => {
    neighbours();
    assert.equal(claudeModel('/invented/lane'), null);
    const file = transcript('a-new-way-to-name-folders', 'mine', '/invented/lane', [turn('model-a')]);
    assert.equal(claudeModel('/invented/lane'), 'model-a');
    fs.appendFileSync(file, `${JSON.stringify({ cwd: '/invented/lane', timestamp: new Date().toISOString(), ...turn('model-c') })}\n`);
    const next = watched(() => claudeModel('/invented/lane'));
    assert.equal(next.result, 'model-c');
    assert.deepEqual(next.listed, ['-invented-lane', 'a-new-way-to-name-folders'], 'the folder is remembered');
  });

  it('looks again when the folder it was found in no longer holds it', () => {
    transcript('one-name', 'mine', '/invented/lane', [turn('model-a')]);
    assert.equal(claudeModel('/invented/lane'), 'model-a');
    fs.renameSync(path.join(home, 'projects', 'one-name'), path.join(home, 'projects', 'another-name'));
    assert.equal(claudeModel('/invented/lane'), 'model-a');
  });

  it('waits for a transcript that does not say yet whose it is', () => {
    const file = path.join(home, 'projects', 'some-name', 'mine.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ type: 'summary' })}\n`);
    assert.equal(claudeModel('/invented/lane'), null);
    fs.appendFileSync(file, `${JSON.stringify({ cwd: '/invented/lane', timestamp: new Date(startedAtMs + 1000).toISOString(), ...turn('model-a') })}\n`);
    passTime(6000);
    assert.equal(claudeModel('/invented/lane'), 'model-a');
  });

  it('holds the server for 200 ms at most, and the next look goes on from there', () => {
    for (let i = 0; i < 9; i += 1) transcript('-invented-busy', `busy-${i}`, '/invented/busy', [turn('model-b')]);
    transcript('some-name', 'mine', '/invented/lane', [turn('model-a')]);
    let clock = 0;
    performance.now = () => clock;
    const open = fs.openSync;
    fs.openSync = (...args) => {
      clock += 60; // a very slow disk
      return open(...args);
    };
    const looks = [];
    let model = null;
    while (model === null && looks.length < 10) {
      const look = watched(() => claudeModel('/invented/lane'));
      model = look.result;
      looks.push(look.opened);
    }
    assert.equal(model, 'model-a');
    assert.ok(looks.length > 1, 'one look was not enough');
    for (const opened of looks.slice(0, -1)) assert.equal(opened.length, 4, 'a look ends with the read that passes 200 ms');
    const heads = looks.flat().filter((session) => session !== 'mine');
    assert.equal(new Set(heads).size, heads.length, 'no first records read twice');
  });
});

/** Write a Codex rollout: `session_meta` records first, then the rest. */
function rollout(name, records) {
  const file = path.join(home, 'sessions', '2026', '12', '24', `rollout-${name}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
}

const meta = (id, cwd, ms) => ({ type: 'session_meta', timestamp: new Date(ms).toISOString(), payload: { id, cwd, timestamp: new Date(ms).toISOString() } });
const context = (model) => ({ type: 'turn_context', timestamp: new Date().toISOString(), payload: { model } });
const output = (kb) => ({ type: 'response_item', timestamp: new Date().toISOString(), payload: { output: 'x'.repeat(kb * KB) } });

describe('the Codex reader', () => {
  const read = () => reconciler._readCodexActiveModel({ codexHome: home, projectPath: '/invented/lane', startedAtMs });

  it('reads the first and the newest records of a rollout, and nothing again until it changes', () => {
    rollout('mine', [meta('s1', '/invented/lane', startedAtMs + 500), context('model-a'), ...Array(50).fill(output(100)), context('model-b'), output(300)]);
    const first = watched(read);
    assert.deepEqual(first.result, { engine: 'codex', model: 'model-b' });
    assert.ok(first.bytes < 700 * KB, `${first.bytes} bytes of about 5.3 MB`);
    assert.deepEqual(watched(read).opened, []);
  });

  it('takes a forked session\'s rollout for its own, though it goes on to repeat its parent\'s', () => {
    rollout('fork', [meta('child', '/invented/lane', startedAtMs + 500), meta('parent', '/invented/elsewhere', startedAtMs - 3_600_000), context('model-a')]);
    assert.deepEqual(read(), { engine: 'codex', model: 'model-a' });
    assert.deepEqual([...reconciler.snapshotExistingSessionIds('/invented/lane', 'codex', { codexHome: home })], ['child']);
  });
});

describe('the launch snapshot', () => {
  const snapshot = () => [...reconciler.snapshotExistingSessionIds('/invented/lane', 'claude', { claudeHome: home })].sort();

  it('asks each transcript whose it is once, from its first records', () => {
    const long = [turn('model-a'), ...Array(5).fill(words(100))];
    transcript('-invented-lane', 'mine', '/invented/lane', long);
    transcript('an-older-name', 'mine-too', '/invented/lane', long);
    transcript('-invented-other', 'other', '/invented/other', long);
    const first = watched(snapshot);
    assert.deepEqual(first.result, ['mine', 'mine-too'], 'both folders, and no other project');
    assert.equal(first.bytes, 3 * 64 * KB);

    transcript('-invented-lane', 'newer', '/invented/lane', long);
    const second = watched(snapshot);
    assert.deepEqual(second.result, ['mine', 'mine-too', 'newer']);
    assert.deepEqual(second.opened, ['newer']);
  });

  it('records no subagent as a session', async () => {
    subagentTranscripts();
    assert.deepEqual(snapshot(), []);
    assert.equal((await reconciler.snapshotExistingSessionIdsAsync('/invented/lane', 'claude', { claudeHome: home })).size, 0);
    transcript('-invented-lane', 'mine', '/invented/lane', [turn('model-a')]);
    assert.deepEqual(snapshot(), ['mine']);
  });

  it('gives the server a turn while it works, in the variant that can', async () => {
    for (let i = 0; i < 50; i += 1) transcript('-invented-lane', `s${i}`, '/invented/lane', [turn('model-a')]);
    let turns = 0;
    let done = false;
    const count = () => {
      turns += 1;
      if (!done) setImmediate(count);
    };
    setImmediate(count);
    const ids = await reconciler.snapshotExistingSessionIdsAsync('/invented/lane', 'claude', { claudeHome: home });
    done = true;
    assert.equal(ids.size, 50);
    assert.ok(turns >= 2, `${turns} turns for 50 transcripts`);
  });
});
