'use strict';

/*
 * A real server that stood still says so by itself (#4035): in
 * `GET /api/system/health`, which the next release check reads, and in the
 * footer of the Fleet View. Stopping its process is a pause nothing in it can
 * see coming, as a long piece of work on its one thread is.
 *
 * And its log says which work held it (#4238), also after another piece of work
 * threw: Node ends a process at once when the code that counts the work throws.
 */

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const sqlite = require('node:sqlite');
const { setTimeout: sleep } = require('node:timers/promises');
const { withScratchServer } = require('../scripts/with-scratch-server');
const serverPauses = require('../lib/server-pauses');

it('a server that stood still says for how long, in its health and in the footer', async (t) => {
  // The footer names a part that is down before a pause (#3958), so the scratch
  // server needs a terminal server of its own: its default port is the host's.
  const terminal = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => terminal.listen(0, '127.0.0.1', resolve));
  t.after(() => terminal.close());

  await withScratchServer(async ({ baseUrl, homeDir }) => {
    /** GET a path as the operator's own page does. */
    const get = async (urlPath) => (await fetch(baseUrl + urlPath, { headers: { Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin' } })).json();

    const useTerminalPort = (ttydPort) => {
      const file = path.join(homeDir, 'config.json');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ttydPort }));
    };
    const footerHealth = async () => (await get('/api/v6/projects/1/telemetry')).metrics.health;
    useTerminalPort(terminal.address().port);

    let before = null;
    while (!before) {
      await sleep(20);
      before = (await get('/api/system/health')).pauses; // null until its first samples
    }

    const [, pid] = fs.readFileSync(path.join(homeDir, 'logs', 'tangleclaw.log'), 'utf8').match(/ listening on .* pid=(\d+)/);
    process.kill(Number(pid), 'SIGSTOP');
    await sleep(1500);
    process.kill(Number(pid), 'SIGCONT');

    const { pauses } = await get('/api/system/health');
    assert.ok(pauses.maxMs >= 1400, JSON.stringify(pauses));
    assert.ok(pauses.pausedMs - before.pausedMs >= 1400, `${JSON.stringify(before)}, then ${JSON.stringify(pauses)}`);
    const health = await footerHealth();
    assert.match(health.value, /^server paused \d+(\.\d)? s in the last minute$/);
    assert.equal(health.confidence, 'observed');

    useTerminalPort(1); // nothing listens there
    assert.deepEqual(await footerHealth(), { value: 'degraded (terminal)', confidence: 'observed' }, 'what is down now comes before a pause that is over');
  });
});

it('a server that was held says in its log by what, and goes on after an error in named work', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pauses-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const planted = path.join(dir, 'planted.js');
  // A route that holds the thread. And on a signal a timer that throws, and after
  // it one that holds the thread in the store.
  fs.writeFileSync(planted, `
    const glossary = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'v6', 'h2-educational-walkthroughs.js'))});
    glossary.glossaryTerm = () => {
      const until = performance.now() + 1300;
      while (performance.now() < until);
      return null;
    };
    process.on('SIGUSR2', () => {
      const { during } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'server-pauses.js'))});
      const { getDb } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'store', '_db.js'))});
      during('planted error', () => setTimeout(() => { throw new Error('planted'); }, 1));
      during('planted work', () => setTimeout(() => {
        const until = performance.now() + 1300;
        while (performance.now() < until) getDb().prepare('SELECT count(*) FROM projects').get();
      }, 300));
    });
  `);
  await withScratchServer(async ({ baseUrl, homeDir }) => {
    const log = () => fs.readFileSync(path.join(homeDir, 'logs', 'tangleclaw.log'), 'utf8');
    const [, pid] = log().match(/ listening on .* pid=(\d+)/);
    /** GET a path as the operator's own page does. */
    const get = (urlPath) => fetch(baseUrl + urlPath, { headers: { Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal((await get('/api/v6/glossary/private-name')).status, 404);
    process.kill(Number(pid), 'SIGUSR2');
    let line = null;
    for (const start = Date.now(); !line && Date.now() - start < 25_000; await sleep(100)) {
      line = /Server paused ms=(\d+) at=(\S+) during=planted work duringMs=(\d+) databaseMs=(\d+) databaseCall=(\w+)/.exec(log());
    }
    assert.ok(line, log().split('\n').filter((text) => /server-pauses|Uncaught/.test(text)).join('\n') || 'no pause in the log');
    const [, ms, at, duringMs, databaseMs, call] = line;
    assert.ok(ms >= 1200 && duringMs >= 1300 && databaseMs > 0 && Number(databaseMs) <= Number(duringMs), line[0]);
    assert.ok(Math.abs(Date.now() - Date.parse(at)) < 30_000, at);
    assert.equal(call, 'read');
    assert.match(log(), /Uncaught exception error=planted/);
    assert.match(log(), /Server paused ms=\d+ at=\S+ during=GET \/api\/v6\/glossary\/:term duringMs=\d+ databaseMs=/, 'a request goes by its route');
    assert.equal((await get('/api/system/health')).status, 200);
    // The options that are there stay: test/helpers/preload-large.js keeps the server's database quick with them.
  }, { env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${planted}`.trim() } });
});

it('a timed database returns and throws exactly what a plain one does', () => {
  const Timed = serverPauses.timedDatabase(sqlite);
  assert.notEqual(Timed, sqlite.DatabaseSync);
  /** Everything the store does with a handle, and everything that can go wrong with it. */
  const use = (Database) => {
    const db = new Database(':memory:');
    const kept = [];
    const note = (what) => {
      try {
        kept.push(what());
      } catch (err) {
        kept.push({ class: err.constructor.name, name: err.name, message: err.message, code: err.code, errcode: err.errcode, errstr: err.errstr });
      }
    };
    note(() => db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT UNIQUE, data BLOB); CREATE TABLE b (id INTEGER)'));
    note(() => db.prepare('INSERT INTO a (name, data) VALUES (?, ?)').run('one', new Uint8Array([1, 2])));
    note(() => db.prepare('INSERT INTO a (name) VALUES (:name)').run({ name: 'two' }));
    note(() => db.prepare('INSERT INTO a (name) VALUES (?)').run('two')); // UNIQUE
    note(() => db.prepare('INSERT INTO a (name) VALUES (?)').run({}, Symbol('x'))); // no such value
    note(() => db.prepare('SELECT * FROM a ORDER BY id').all());
    note(() => db.prepare('SELECT * FROM a WHERE id = ?').get(1));
    note(() => db.prepare('SELECT * FROM a WHERE id = ?').get(99));
    note(() => [...db.prepare('SELECT id FROM a').iterate()]);
    note(() => db.prepare('SELECT missing FROM a')); // no such column
    note(() => db.exec('BEGIN; NOT SQL'));
    note(() => db.isTransaction);
    note(() => db.exec('COMMIT'));
    note(() => db.exec('COMMIT')); // no transaction
    note(() => db.exec());
    note(() => db.prepare(7));
    const statement = db.prepare('SELECT id AS n FROM a WHERE id > ?');
    note(() => statement.setReadBigInts(true));
    note(() => statement.all(0));
    note(() => [statement.sourceSQL, statement.expandedSQL, statement.columns(), statement instanceof sqlite.StatementSync]);
    note(() => Object.keys(statement));
    note(() => db instanceof sqlite.DatabaseSync);
    note(() => db.close());
    note(() => statement.all(0)); // closed
    note(() => db.exec('SELECT 1'));
    return kept;
  };
  assert.deepEqual(use(Timed), use(sqlite.DatabaseSync));
});
