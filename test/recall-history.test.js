'use strict';
/**
 * Optional recall by meaning for `tc history search` (#3700 Phase 2):
 * `lib/history-recall.js` and `lib/history-entities.js` over a real store and a stand-in embedding endpoint
 * that gives words of one concept one direction, so likeness is known exactly.
 *
 * Large tier: the last block starts the real server over a scratch store.
 */

const { createHash } = require('node:crypto');
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');
require('./_tmux-guard').installTmuxGuard();

const store = require('../lib/store');
const historySearch = require('../lib/history-search');
const historyRecall = require('../lib/history-recall');
const historyEntities = require('../lib/history-entities');
const tcVerbs = require('../lib/tc-verbs');
const { createServer } = require('../server');
const { bindProject, sendAs } = require('./_shared-docs-callers');

const SETTING = { enabled: true, endpoint: 'http://localhost:9/api/embed', model: 'stand-in' };
/** Words that mean the same thing share an axis; a text with none of them has an axis of its own. */
const CONCEPTS = [/\b(?:car|automobile|vehicle)s?\b/gi, /\b(?:bug|defect|fault)s?\b/gi, /\b(?:colou?r|paint|hue)s?\b/gi];

/**
 * @param {string} text
 * @returns {number[]} How often the text touches each concept, or a direction no other text has
 */
function meaning(text) {
  const axes = CONCEPTS.map((re) => (text.match(re) || []).length);
  const own = new Array(512).fill(0);
  if (!axes.some(Boolean)) own[createHash('sha256').update(text).digest().readUInt16BE(0) % 512] = 1;
  return [...axes, ...own];
}

/**
 * An endpoint that answers in Ollama's shape and records what it was sent.
 * @param {function(string[]): (Response|null)} [refuse] - Answer instead, when it returns one
 * @returns {{sent: string[][], options: object[], fetch: function}}
 */
function standIn(refuse = () => null) {
  const sent = [];
  const options = [];
  return { sent, options, fetch: async (_url, init) => {
    const { input } = JSON.parse(init.body);
    sent.push(input);
    options.push(init);
    return refuse(input) || new Response(JSON.stringify({ embeddings: input.map(meaning) }));
  } };
}

describe('history recall — settings (#3700 Phase 2)', () => {
  const read = (over) => historyRecall.readSettings({ ...SETTING, ...over });

  it('is off unless enabled is exactly true', () => {
    for (const raw of [undefined, null, 'on', {}, { ...SETTING, enabled: 'true' }, { ...SETTING, enabled: false }]) {
      assert.deepEqual(historyRecall.readSettings(raw), { enabled: false });
    }
  });

  it('accepts this machine and private or tailnet addresses', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]', '10.1.2.3', '172.16.0.9', '172.31.0.9', '192.168.1.4', '100.64.0.1', '100.127.0.1',
      '[fd00::5]', 'gpu-box', 'gpu-box.local', 'gpu-box.example-net.ts.net']) {
      assert.equal(read({ endpoint: `http://${host}:11434/api/embed` }).error, undefined, host);
    }
  });

  it('refuses a public host, a stored login, and what is not an http URL', () => {
    for (const host of ['api.example.com', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1', '[2001:db8::1]', 'localhost.example.com', 'ts.net.example.com', 'evilts.net', 'example.notlocal']) {
      assert.match(read({ endpoint: `https://${host}/v1/embeddings` }).error, /private or tailnet/, host);
    }
    assert.match(read({ endpoint: 'http://user:pw@localhost/x' }).error, /user name or password/);
    assert.match(read({ endpoint: 'file:///etc/hosts' }).error, /http or https/);
    assert.match(read({ endpoint: undefined }).error, /not a URL/);
  });

  it('needs a model, and limits from 0 to 1 in the right order', () => {
    assert.match(read({ model: ' ' }).error, /model/);
    assert.match(read({ minSimilarity: 1.2 }).error, /minSimilarity/);
    assert.match(read({ minSimilarityAlone: 1.2 }).error, /minSimilarityAlone must be a number from 0 to 1/);
    assert.match(read({ minSimilarityAlone: '0.9' }).error, /minSimilarityAlone/);
    assert.match(read({ poolSize: 0 }).error, /poolSize/);
    assert.equal(read({ poolSize: 7 }).poolSize, 7);
    assert.match(read({ minSimilarity: 0.8, minSimilarityAlone: 0.7 }).error, /below/);
    assert.deepEqual(read({}), { ...SETTING, ...historyRecall.DEFAULTS });
  });
});

describe('history recall — what a query names (#3700 Phase 2)', () => {
  const names = (query) => historyEntities.readQuery(query).names;

  it('takes capitals inside a sentence and identifiers for names, and no plain lower-case word', () => {
    assert.deepEqual(names('Which language is the tool behind Project Ouzel written in?'), ['Project', 'Ouzel']);
    assert.deepEqual(names('why does lib/store.js call onRender and tc_wake in v6'), ['lib/store.js', 'onRender', 'tc_wake', 'v6']);
    assert.deepEqual(names('ouzel and long-lived sessions'), []);
    assert.deepEqual(names('What did we decide? Leases stay.'), []);
    assert.deepEqual(names('so What did Ouzel do'), ['Ouzel']);
    assert.deepEqual(names('see PR #12 and Rule 4'), []);
    assert.deepEqual(names('Port Lease Decision For Medusa'), []);
    assert.deepEqual(names('language of "tool-cobbleset" and `sgm index`'), ['tool-cobbleset', 'sgm index']);
    assert.deepEqual(names('"port lease"'), []);
  });

  it('knows a look-up from a question', () => {
    const lookup = (query) => historyEntities.readQuery(query).lookupOnly;
    for (const query of ['#4036', 'Rule 12', 'what is #4036?', 'show me the Ouzel', 'NotebookLM']) assert.equal(lookup(query), true, query);
    for (const query of ['', 'port lease', '#4036 lease', 'Ouzel', 'who replaced the Ouzel']) assert.equal(lookup(query), false, query);
  });
});

describe('history recall — search (#3700 Phase 2)', () => {
  const kept = { ...historyRecall._internal };
  let tmp;
  let db;
  let project;
  let seq;
  let endpoint;

  /**
   * @param {string} content
   * @param {string} [createdAt]
   * @returns {number} The event id
   */
  function say(content, createdAt = '2026-12-20 10:00:00') {
    const session = db.prepare('SELECT id FROM sessions WHERE project_id = ?').get(project.id)
      || (db.prepare("INSERT INTO sessions (project_id, engine_id) VALUES (?, 'claude')").run(project.id), db.prepare('SELECT last_insert_rowid() AS id').get());
    db.prepare(`INSERT INTO conversation_events (project_id, session_id, launch_id, seq, tier, adapter, role, content, created_at)
      VALUES (?, ?, 'L', ?, 'A', 'claude', 'user', ?, ?)`).run(project.id, session.id, ++seq, content, createdAt);
    return Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  }

  /**
   * @param {string} content
   * @param {{status?: string, supersededBy?: number}} [over]
   * @returns {number} The rule id
   */
  function rule(content, over = {}) {
    db.prepare('INSERT INTO session_rules (project_id, content, status, superseded_by) VALUES (?, ?, ?, ?)')
      .run(project.id, content, over.status || 'active', over.supersededBy || null);
    return Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  }

  const ask = (query, over = {}, setting = SETTING) => historyRecall.recall(db, { query, projectIds: [project.id], ...over }, setting);

  /**
   * Index, prepare every vector, and forget the search that did it.
   * @returns {Promise<void>}
   */
  async function ready() {
    await historySearch.indexProject(db, project);
    await ask('prepare the vectors');
    await historyRecall._settled();
    historyRecall._reset();
    endpoint.sent.length = 0;
  }

  /** @param {object} answer @returns {string[]} */
  const refs = (answer) => answer.results.map((r) => r.ref);

  // Creating the store's tables takes most of a test's time: do it once, and give each test a copy.
  let empty;
  before(() => {
    empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-recall-'));
    store._setBasePath(empty);
    store.init();
    store.close();
  });
  after(() => fs.rmSync(empty, { recursive: true, force: true }));

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-recall-'));
    fs.cpSync(empty, tmp, { recursive: true });
    store._setBasePath(tmp);
    store.init();
    db = store.getDb();
    seq = 0;
    project = store.projects.create({ name: 'recall', path: path.join(tmp, 'recall'), engine: 'claude' });
    endpoint = standIn();
    historyRecall._internal.fetch = endpoint.fetch;
    historyRecall._reset();
  });

  afterEach(async () => {
    await historyRecall._settled();
    Object.assign(historyRecall._internal, kept);
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('turned off, it is the Phase 1 answer: no request, no table, no extra field', async () => {
    say('the automobile needs work');
    await historySearch.indexProject(db, project);
    const opts = { query: 'automobile', projectIds: [project.id] };
    assert.deepEqual(await historyRecall.recall(db, opts, undefined), historySearch.search(db, opts));
    assert.equal(endpoint.sent.length, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'history_vectors'").get().n, 0);
  });

  it('finds a record that says it in other words, and says how', async () => {
    const id = say('the automobile needs work');
    say('lunch is at noon');
    await ready();
    const answer = await ask('car');
    assert.deepEqual(refs(answer), [`event:${id}`]);
    assert.deepEqual(answer.results[0].foundBy, ['meaning']);
    assert.equal(answer.results[0].similarity, 1);
    assert.match(answer.results[0].snippet, /automobile/);
    assert.equal(answer.abstained, null);
    assert.equal(answer.total, 1);
    assert.deepEqual(answer.recall.coverage, { embedded: 2, records: 2 });
  });

  it('puts a record both lists agree on first', async () => {
    const both = say('the car needs work');
    const meant = say('the automobile needs work');
    await ready();
    const answer = await ask('car');
    assert.deepEqual(refs(answer), [`event:${both}`, `event:${meant}`]);
    assert.deepEqual(answer.results[0].foundBy, ['text', 'meaning']);
    assert.equal(answer.total, 2);
  });

  it('still abstains for an entity nothing recorded, before asking the endpoint', async () => {
    say('the automobile needs work, see #12');
    await ready();
    const answer = await ask('car #99999');
    assert.equal(answer.abstained.reason, 'absent-entity');
    assert.equal(endpoint.sent.length, 0);
  });

  it('needs a stronger likeness when no word matches than when one does', async () => {
    // One concept of two: likeness to "car" is about 0.71.
    const half = say('an automobile defect');
    await ready();
    const strict = { ...SETTING, minSimilarity: 0.5, minSimilarityAlone: 0.8 };
    const alone = await ask('car', {}, strict);
    assert.equal(alone.abstained.reason, 'no-match');
    assert.equal(alone.recall.used, true);
    const word = say('car');
    await ready();
    assert.deepEqual(refs(await ask('car', {}, strict)).sort(), [`event:${half}`, `event:${word}`].sort());
    assert.deepEqual(refs(await ask('car', {}, { ...strict, minSimilarity: 0.75 })), [`event:${word}`]);
  });

  it('brings a linked record that shares no word with the query onto a full page: Project Ouzel leads to tool-cobbleset', async () => {
    db.prepare("INSERT INTO learnings (project_id, content, tier) VALUES (?, 'tool-cobbleset is written in Elixir.', 'active')").run(project.id);
    const tool = `learning:${db.prepare('SELECT max(id) AS id FROM learnings').get().id}`;
    const seed = say(`Project Ouzel is built on what ${tool.replace(':', ' ')} describes`, '2026-12-21 10:00:00');
    for (let i = 0; i < 12; i++) say(`meeting ${i}: paint`, `2026-12-0${(i % 9) + 1} 10:00:00`);
    await ready();
    const words = historySearch.search(db, { query: 'Project Ouzel', projectIds: [project.id], limit: 200 });
    assert.deepEqual(words.results.filter((r) => r.hop === 0).map((r) => r.ref), [`event:${seed}`], 'the words alone never find it');
    for (const limit of [3, 5, 20]) {
      const answer = await ask('Project Ouzel', { limit });
      assert.equal(answer.recall.gated, false);
      const linked = answer.results.find((r) => r.ref === tool);
      assert.ok(linked, `limit ${limit}: ${refs(answer).join(' ')}`);
      assert.deepEqual(linked.foundBy, ['link']);
      assert.deepEqual([linked.hop, linked.via, linked.rank], [1, { kind: 'conversation', ref: `event:${seed}`, rel: 'mentions' }, null]);
      assert.match(linked.snippet, /^tool-cobbleset/);
      assert.equal(answer.recall.hop.added, 1);
      assert.equal(answer.recall.churned, true);
      const shown = tcVerbs.renderHistorySearch({ project: { name: 'P' }, via: 'own', ...answer });
      assert.match(shown, /via: 1 hop from conversation event:\d+ \(mentions\)\n/);
    }
  });

  it('keeps a fifth of a page, and at least one place, for the best linked records', () => {
    const one = (score, hop) => ({ row: { state: 'current' }, score, own: hop ? 0 : score, hop });
    const candidates = new Map([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((id) => [id, one(11 - id, 0)]));
    for (const [id, score] of [[21, 0.3], [22, 0.2], [23, 0.1]]) candidates.set(id, one(score, 1));
    const page = (limit) => historyRecall._page(candidates, limit);
    assert.deepEqual(page(2), [1, 2]);
    assert.deepEqual(page(3), [1, 2, 21]);
    assert.deepEqual(page(10), [1, 2, 3, 4, 5, 6, 7, 8, 21, 22]);
    candidates.get(21).score = 9.5;
    assert.deepEqual(page(3), [1, 21, 2]);
    candidates.get(1).row.state = 'superseded';
    assert.deepEqual(page(3), [21, 2, 3]);
  });

  it('raises a linked record by half its seed\'s score, but never past the seed', async () => {
    const [a, b, c] = [1, 2, 3].map((n) => rule(`Unrelated text ${n}.`));
    const events = [say(`first, rule ${a} and rule ${b} and rule ${c}`), say(`second, rule ${a}`)];
    await historySearch.indexProject(db, project);
    const row = (ref) => db.prepare('SELECT * FROM history_docs WHERE ref = ?').get(ref);
    const seeds = events.map((id) => row(`event:${id}`));
    const linked = seeds.slice(0, 1).concat([a, b, c].map((id) => row(`rule:${id}`)));
    const promoted = (scores, from = seeds) => {
      const candidates = new Map(scores.map(([r, score]) => [r.id, { row: r, score, own: score, hop: 0, via: null }]));
      const out = historySearch._promoted(db, from, candidates, historySearch._visible({ projectIds: [project.id], since: null, includeSuperseded: false }));
      return (ref) => { const one = out.get(row(`rule:${ref}`).id); return one && [one.score, one.hop, one.via.ref]; };
    };
    const [first, second] = seeds;
    const from = (seed) => `event:${events[seeds.indexOf(seed)]}`;
    // Found only by the link, by two seeds: the better score, not the sum.
    assert.deepEqual(promoted([[first, 0.8], [second, 1]])(a), [0.5, 1, from(second)]);
    assert.deepEqual(promoted([[first, 1], [second, 0.8]])(a), [0.5, 1, from(first)]);
    // Found by itself as well: raised, held at the seed, or left alone.
    assert.deepEqual(promoted([[first, 1], [linked[1], 0.25]], [first])(a), [0.75, 0, from(first)]);
    assert.deepEqual(promoted([[first, 1], [linked[1], 0.75]], [first])(a), [1, 0, from(first)]);
    assert.equal(promoted([[first, 1], [linked[1], 1.5]], [first])(a), undefined);
    // What a seed gives is its score before another seed raised it.
    const [low, end] = [rule(`Unrelated, see rule ${c}.`), c];
    const top = say(`third, rule ${low}`);
    await historySearch.indexProject(db, project);
    const chain = [row(`event:${top}`), row(`rule:${low}`)];
    assert.deepEqual(promoted([[chain[0], 1], [chain[1], 0.5]], chain)(end), [0.25, 1, `rule:${low}`]);
    // Two of each kind: a record that was found takes no place from one that was not.
    const both = promoted([[first, 1], [linked[1], 0.25]], [first]);
    assert.deepEqual([both(a), both(b), both(c)].map((one) => one[1]).sort(), [0, 1, 1]);
  });

  it('does not reorder two hits that link to each other', async () => {
    const less = rule('paint');
    const more = say(`paint paint paint, rule ${less}`);
    await historySearch.indexProject(db, project);
    db.prepare("INSERT INTO history_links (project_id, src_kind, src_ref, rel, dst_kind, dst_ref) VALUES (?, 'rule', ?, 'mentions', 'conversation', ?)").run(project.id, `rule:${less}`, String(more));
    const { results } = historySearch.search(db, { query: 'paint', projectIds: [project.id] });
    const [top, next] = results;
    assert.ok(-top.rank > -next.rank, 'the better match leads');
    assert.equal(top.via, null);
    assert.equal(next.via.ref, top.ref);
    assert.equal(next.score, Math.min(-next.rank - 0.5 * top.rank, -top.rank));
    const shown = tcVerbs.renderHistorySearch({ project: { name: 'P' }, via: 'own', query: 'paint', total: 2, results });
    assert.equal(shown.split(`via: ranked higher for its link with conversation ${top.ref} (mentions)`).length, 2);
  });

  it('finds the linked record, and sees that an attribute is absent, in a whole sentence', async () => {
    const learn = (content) => {
      db.prepare("INSERT INTO learnings (project_id, content, tier) VALUES (?, ?, 'active')").run(project.id, content);
      return db.prepare('SELECT max(id) AS id FROM learnings').get().id;
    };
    const linked = learn('tool-pebbleset is the answer when nothing else fits, says everyone who tried it');
    const seed = say(`Heron chose, see learning ${linked}`);
    for (let i = 0; i < 30; i++) say(`note ${i}: the meeting is about what we say and does run long`);
    await ready();
    const words = (query) => historySearch.search(db, { query, projectIds: [project.id] });
    for (const answer of [words('Heron'), words('what is the Heron'), words("what's the Heron about?")]) {
      assert.deepEqual(refs(answer), [`event:${seed}`, `learning:${linked}`]);
      assert.deepEqual([answer.total, answer.results[1].hop], [2, 1]);
    }
    for (const query of [`learning ${linked} kumquat`, `what does learning ${linked} say about kumquat`]) {
      assert.equal(words(query).abstained.reason, 'absent-attribute', query);
      assert.deepEqual(words(query).abstained.terms, ['kumquat']);
      assert.equal((await ask(query)).abstained.reason, 'absent-attribute', query);
    }
    assert.equal(words(`what does learning ${linked} say`).abstained, null, 'a look-up is not an abstention');
  });

  it('leaves out words that only join, and keeps request verbs, quoted words, prefixes, and a query of nothing else', () => {
    const words = historySearch._matchExpression;
    assert.equal(words('What is the lease about?'), '"lease"');
    assert.equal(words('list the GET routes'), '"list" OR "GET" OR "routes"');
    assert.equal(words('the "the" `is` \'of\' the* lease'), '"the" OR "is" OR "of" OR "the"* OR "lease"');
    assert.equal(words("what's the lease"), '"lease"');
    assert.equal(words('"what is" lease'), '"what" OR "is" OR "lease"');
    assert.equal(words('what is that'), '"what" OR "is" OR "that"');
    assert.deepEqual(historySearch._askedAbout('show me rule 12'), []);
    assert.deepEqual(historySearch._askedAbout('what does lib/tool-a.js say on Art in Artery', ['lib/tool-a.js', 'Art']), ['"Artery"']);
    assert.deepEqual(historySearch._askedAbout('Ouzel or preOuzel', ['Ouzel']), ['"preOuzel"']);
  });

  it('expands once: a link of a linked record is not followed', async () => {
    db.prepare("INSERT INTO learnings (project_id, content, tier) VALUES (?, 'Nobody looks here.', 'active')").run(project.id);
    const far = `learning:${db.prepare('SELECT max(id) AS id FROM learnings').get().id}`;
    const near = rule(`Unrelated, see ${far.replace(':', ' ')}.`);
    const seed = say(`paint, by rule ${near}`);
    await ready();
    const answer = await ask('paint');
    assert.deepEqual(refs(answer), [`event:${seed}`, `rule:${near}`]);
    assert.equal(answer.results[1].score, 0.5);
  });

  it('spreads fused scores from one to nought, so half a seed\'s score can count', () => {
    const scored = historyRecall._fuse([[1, 2, 3].map((id) => ({ id, by: 'text' })), [{ id: 1, by: 'meaning' }]]);
    assert.equal(scored.get(1).score, 1);
    assert.equal(scored.get(3).score, 0);
    assert.ok(scored.get(2).score > 0 && scored.get(2).score < 0.5);
    assert.equal(historyRecall._fuse([[{ id: 7, by: 'text' }]]).get(7).score, 1);
  });

  it('follows two links from each of the three best records, and no more', async () => {
    const [a, b, c] = [1, 2, 3].map((n) => rule(`Unrelated text ${n}.`));
    say(`paint, by rule ${a} and rule ${b} and rule ${c}`);
    await ready();
    assert.equal((await ask('paint')).recall.hop.linked, 2);
    for (let i = 0; i < 3; i++) say('paint');
    await ready();
    assert.equal((await ask('paint')).recall.hop.linked, 0);
  });

  it('follows a link from its far end too', async () => {
    const target = rule('paint approval');
    const event = say(`Decided at lunch, see rule ${target}`);
    await ready();
    const answer = await ask('paint approval');
    assert.deepEqual(refs(answer), [`rule:${target}`, `event:${event}`]);
  });

  it('holds expansion back when the query only looks a name or number up', async () => {
    const target = rule('Always ask twice.');
    say(`#4036: the Ouzel follows rule ${target}`);
    await ready();
    for (const query of ['#4036', 'what is #4036?', 'the Ouzel']) {
      const answer = await ask(query);
      assert.equal(answer.recall.gated, true, query);
      assert.equal(answer.recall.hop.linked, 0, query);
    }
    const about = await ask('#4036 follows');
    assert.equal(about.recall.gated, false);
    assert.equal(about.recall.hop.added, 1);
  });

  it('goes from a replaced rule to the one in force, though the old wording matches far better', async () => {
    const last = rule('Ask once, in writing.');
    const middle = rule('Interim text.', { status: 'retired', supersededBy: last });
    const old = rule('Paint approval: paint needs paint approval from the paint team.', { status: 'retired', supersededBy: middle });
    await ready();
    const answer = await ask('paint approval');
    assert.deepEqual(refs(answer), [`rule:${last}`]);
    assert.deepEqual(answer.results[0].foundBy, ['lineage']);
    assert.equal(answer.recall.hop.linked, 0);
    assert.deepEqual(refs(await ask(`rule ${old}`)), [`rule:${last}`]);
    const all = await ask('paint approval', { includeSuperseded: true });
    assert.deepEqual(refs(all), [`rule:${last}`, `rule:${old}`]);
    assert.equal(all.results[1].state, 'superseded');
  });

  it('reaches the rule in force when only the words fit the replaced one, however old that is', async () => {
    const now = rule('Ask once, in writing.');
    const old = rule('Quokka approval needs a signature.', { status: 'retired', supersededBy: now });
    db.prepare("UPDATE session_rules SET created_at = '2020-01-01 00:00:00' WHERE id = ?").run(old);
    await ready();
    const answer = await ask('quokka signature', { since: '2021-01-01' });
    assert.deepEqual(refs(answer), [`rule:${now}`]);
    assert.deepEqual(answer.results[0].foundBy, ['lineage']);
  });

  it('does not count a linked record as added when it was on the page already', async () => {
    const target = rule('quokka');
    say(`quokka quokka, rule ${target}`);
    await ready();
    const { hop, metrics } = (await ask('quokka')).recall;
    assert.deepEqual([hop.linked, hop.added, metrics.hopAppliedRate], [1, 0, 0]);
  });

  it('reaches the rule in force when only the meaning fits the replaced one, and survives a circle', async () => {
    const now = rule('Ask once, in writing.');
    rule('The automobile policy.', { status: 'retired', supersededBy: now });
    const a = rule('defect', { status: 'retired' });
    const b = rule('defect', { status: 'retired', supersededBy: a });
    db.prepare('UPDATE session_rules SET superseded_by = ? WHERE id = ?').run(b, a);
    await ready();
    assert.deepEqual(refs(await ask('car')), [`rule:${now}`]);
    assert.equal((await ask('bug')).abstained.reason, 'no-match');
  });

  it('abstains for a name no record holds as a whole word, before asking the endpoint', async () => {
    say('the automobile will start in Artery');
    await ready();
    const answer = await ask('is the car in Art');
    assert.equal(answer.abstained.reason, 'absent-entity');
    assert.deepEqual(answer.abstained.entities, [{ kind: 'name', ref: 'Art' }]);
    assert.match(answer.abstained.detail, /mentions "Art";/);
    assert.equal(endpoint.sent.length, 0);
    assert.equal((await ask('is the car in Artery')).results.length, 1);
  });

  it('tells a thing nobody recorded from a thing recorded without the answer', async () => {
    say('Ouzel lunch is at noon, see #12');
    await ready();
    assert.equal((await ask('which car does Ouzel use')).abstained.reason, 'absent-attribute');
    assert.match((await ask('car for #12')).abstained.detail, /knows issue 12, but no record in scope says "car"/);
    assert.equal((await ask('which car does Heron use')).abstained.reason, 'absent-entity');
    assert.equal((await ask('car')).abstained.reason, 'no-match');
  });

  it('never tells whether another project knows a name', async () => {
    say('lunch is at noon');
    await ready();
    const before = await ask('the car of Ouzel');
    const other = store.projects.create({ name: 'other', path: path.join(tmp, 'other'), engine: 'claude' });
    db.prepare('INSERT INTO learnings (project_id, content, tier) VALUES (?, ?, ?)').run(other.id, 'Ouzel is an automobile', 'active');
    await historySearch.indexProject(db, other);
    assert.equal(before.abstained.reason, 'absent-entity');
    assert.deepEqual(await ask('the car of Ouzel'), before);
  });

  it('keeps --since and project scope for records found by meaning or by a link', async () => {
    const other = store.projects.create({ name: 'other', path: path.join(tmp, 'other'), engine: 'claude' });
    const target = rule('Always ask twice.');
    db.prepare("UPDATE session_rules SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(target);
    say('the old automobile', '2026-01-01 10:00:00');
    const recent = say(`the automobile, #7, rule ${target}`, '2026-12-20 10:00:00');
    db.prepare('INSERT INTO learnings (project_id, content, tier) VALUES (?, ?, ?)').run(other.id, 'their automobile #7', 'active');
    await historySearch.indexProject(db, other);
    await historyRecall.recall(db, { query: 'x', projectIds: [other.id] }, SETTING);
    await ready();
    assert.deepEqual(refs(await ask('car for #7', { since: '2026-12-01' })), [`event:${recent}`]);
    assert.equal((await ask('car for #7')).results.length, 3);
  });

  it('reads --since the same for a linked record in every time zone', async () => {
    const target = rule('Always ask twice.');
    db.prepare("UPDATE session_rules SET created_at = '2026-12-20 10:00:00' WHERE id = ?").run(target);
    say(`paint, by rule ${target}`, '2026-12-21 10:00:00');
    await historySearch.indexProject(db, project);
    const zone = process.env.TZ;
    try {
      for (const tz of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
        process.env.TZ = tz;
        const count = (since) => historySearch.search(db, { query: 'paint', projectIds: [project.id], since }).results.length;
        assert.deepEqual([count('2026-12-20T09:30:00Z'), count('2026-12-20T10:30:00Z')], [2, 1], tz);
        assert.equal(historySearch.search(db, { query: 'paint', projectIds: [project.id], since: '2026-12-20T09:30:00Z' }).since, '2026-12-20T09:30:00.000Z');
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('sends only redacted text, the query included, and refuses redirects', async () => {
    const secret = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const login = 'password=' + 'correct-horse-battery';
    say(`the automobile key is ${secret}`);
    await historySearch.indexProject(db, project);
    await ask(`car ${login}`);
    await historyRecall._settled();
    const sent = JSON.stringify(endpoint.sent);
    assert.ok(sent.includes('[redacted:'));
    assert.ok(!sent.includes(secret));
    assert.ok(!sent.includes('correct-horse'));
    assert.ok(endpoint.sent[0][0].includes('[redacted:'));
    assert.ok(endpoint.options.every((o) => o.redirect === 'error'));
  });

  it('answers by words when the endpoint fails, says so, and does not ask again for a minute', async () => {
    let clock = 1000;
    historyRecall._internal.now = () => clock;
    const id = say('the car needs work');
    await ready();
    const down = standIn(() => new Response('no', { status: 500 }));
    historyRecall._internal.fetch = down.fetch;
    const answer = await ask('car');
    assert.deepEqual(refs(answer), [`event:${id}`]);
    assert.equal(answer.results[0].foundBy, undefined);
    assert.equal(answer.recall.used, false);
    assert.equal(answer.recall.reason, 'endpoint-unavailable');
    await ask('car');
    assert.equal(down.sent.length, 1);
    clock += 60001;
    historyRecall._internal.fetch = endpoint.fetch;
    assert.equal((await ask('car')).recall.used, true);
  });

  it('names a bad setting in the answer and still searches', async () => {
    const id = say('the car needs work');
    await historySearch.indexProject(db, project);
    const answer = await ask('car', {}, { ...SETTING, endpoint: 'https://api.example.com/v1/embeddings' });
    assert.deepEqual(refs(answer), [`event:${id}`]);
    assert.equal(answer.recall.reason, 'bad-settings');
    assert.equal(endpoint.sent.length, 0);
  });

  it('embeds in batches, newest first, and only what changed after that', async () => {
    historyRecall._internal.batchSize = 2;
    for (const n of [1, 2, 3, 4, 5]) say(`note ${n}`);
    await historySearch.indexProject(db, project);
    await ask('car');
    await historyRecall._settled();
    assert.deepEqual(endpoint.sent.map((s) => s.length), [1, 2, 2, 1]);
    assert.match(endpoint.sent[1][0], /note 5/);
    await ready();
    const changed = rule('a new rule');
    await ready();
    db.prepare("UPDATE session_rules SET content = 'the automobile rule' WHERE id = ?").run(changed);
    await historySearch.indexProject(db, project);
    // The vector of the old text is not used for the new one.
    assert.deepEqual((await ask('car')).results, []);
    await historyRecall._settled();
    assert.deepEqual(endpoint.sent.map((s) => s.length), [1, 1]);
    assert.deepEqual(refs(await ask('car')), [`rule:${changed}`]);
  });

  it('does not use a vector of a text that has changed', async () => {
    const changed = rule('the automobile rule');
    await ready();
    assert.deepEqual(refs(await ask('car')), [`rule:${changed}`]);
    db.prepare("UPDATE session_rules SET content = 'lunch' WHERE id = ?").run(changed);
    await historySearch.indexProject(db, project);
    assert.deepEqual((await ask('car')).results, []);
  });

  it('embeds everything again for another model', async () => {
    say('the automobile needs work');
    await ready();
    const other = { ...SETTING, model: 'another' };
    assert.deepEqual((await ask('car', {}, other)).results, []);
    await historyRecall._settled();
    assert.equal((await ask('car', {}, other)).results.length, 1);
  });

  it('drops a vector with its record', async () => {
    const id = say('the automobile needs work');
    await ready();
    assert.equal(db.prepare('SELECT count(*) AS n FROM history_vectors').get().n, 1);
    db.prepare("UPDATE conversation_events SET deleted_at = '2026-12-22 10:00:00' WHERE id = ?").run(id);
    await historySearch.indexProject(db, project);
    assert.equal(db.prepare('SELECT count(*) AS n FROM history_vectors').get().n, 0);
  });

  it('sets aside one record the endpoint refuses, and does not send it again', async () => {
    const good = say('the automobile needs work');
    say('POISON');
    endpoint = standIn((input) => (input.some((t) => t.includes('POISON')) ? new Response('too long', { status: 400 }) : null));
    historyRecall._internal.fetch = endpoint.fetch;
    await ready();
    const answer = await ask('car');
    await historyRecall._settled();
    assert.deepEqual(refs(answer), [`event:${good}`]);
    assert.deepEqual(answer.recall.coverage, { embedded: 1, records: 2 });
    assert.deepEqual(endpoint.sent, [['car']]);
  });

  it('marks no record when the endpoint refuses them all', async () => {
    say('one');
    say('two');
    await historySearch.indexProject(db, project);
    historyRecall._internal.fetch = standIn((input) => (input[0] === 'car' ? null : new Response('no', { status: 400 }))).fetch;
    await ask('car');
    await historyRecall._settled();
    assert.equal(db.prepare('SELECT count(*) AS n FROM history_vectors').get().n, 0);
  });

  it('compares a history longer than one page of vectors', async () => {
    historyRecall._internal.scanPage = 2;
    const first = say('the automobile needs work');
    for (const n of [1, 2, 3, 4]) say(`note ${n}`);
    const last = say('one more vehicle');
    await ready();
    assert.deepEqual(refs(await ask('car')).sort(), [`event:${first}`, `event:${last}`].sort());
  });

  it('counts the three rates over the searches it ranked', async () => {
    const target = rule('Always ask twice.');
    say(`paint for #4036, by rule ${target}`);
    say('lunch is at noon');
    await ready();
    await ask('paint');
    await ask('#4036');
    await ask('lunch');
    await ask('is the car in Art');
    const { metrics } = (await ask('noon')).recall;
    assert.deepEqual(metrics, { searches: 4, gateRate: 0.25, hopAppliedRate: 0.25, rankChurn: 0.25 });
    assert.deepEqual(Object.keys(historyRecall.METRICS), Object.keys(metrics).slice(1));
  });

  it('takes few candidates from a small history, never more than sixty, or as many as the setting says', async () => {
    assert.deepEqual([0, 100, 400, 1e6].map(historyRecall._poolSize), [10, 10, 20, 60]);
    for (let i = 0; i < 12; i++) say('the automobile needs work');
    await ready();
    assert.equal((await ask('car')).results.length, 10);
    assert.equal((await ask('car', {}, { ...SETTING, poolSize: 3 })).results.length, 3);
  });
});

describe('history recall — a real endpoint, the route and the command (#3700 Phase 2)', () => {
  let tmp;
  let server;
  let endpoint;
  let headers;
  let answerAs;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-history-recall-'));
    store._setBasePath(tmp);
    store.init();
    historyRecall._reset();
    const project = store.projects.create({ name: 'recall-route', path: path.join(tmp, 'recall-route'), engine: 'claude' });
    store.getDb().prepare('INSERT INTO learnings (project_id, content, tier) VALUES (?, ?, ?)').run(project.id, 'the automobile needs work', 'active');
    store.getDb().prepare('INSERT INTO learnings (project_id, content, tier) VALUES (?, ?, ?)').run(project.id, 'lunch is at noon', 'active');
    headers = bindProject(project).headers;
    endpoint = http.createServer((req, res) => {
      if (answerAs === 'redirect') return res.writeHead(307, { location: '/elsewhere' }).end();
      let body = '';
      req.on('data', (d) => { body += d; });
      return req.on('end', () => {
        const data = JSON.parse(body).input.map((text, index) => ({ index, embedding: meaning(text) }));
        res.end(JSON.stringify({ data: data.reverse() }));
      });
    });
    await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await historyRecall._settled();
    await new Promise((resolve) => server.close(resolve));
    endpoint.closeAllConnections();
    await new Promise((resolve) => endpoint.close(resolve));
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const get = async (q) => (await sendAs(server, 'GET', `/api/tc/history/search?q=${encodeURIComponent(q)}`, undefined, headers)).data;

  it('is off in a new install, and on once config.json says so', async () => {
    const off = await get('car');
    assert.equal(off.abstained.reason, 'no-match');
    assert.equal('recall' in off, false);
    assert.doesNotMatch(tcVerbs.renderHistorySearch(off), /Recall by meaning/);

    const config = store.config.load();
    config.historyRecall = { ...SETTING, endpoint: `http://127.0.0.1:${endpoint.address().port}/v1/embeddings` };
    store.config.save(config);
    await get('car');
    await historyRecall._settled();
    const on = await get('car');
    // The endpoint answers a batch in reverse order: each record still gets its own vector.
    assert.deepEqual(on.results.map((r) => r.ref), ['learning:1']);
    const shown = tcVerbs.renderHistorySearch(on);
    assert.match(shown, /Recall by meaning: 2 of 2 records ready \(stand-in\); links added 0\. Over 2 search\(es\): gate_rate 0, hop_applied_rate 0, rank_churn 0\./);
    assert.match(shown, /\(found by meaning\)/);
  });

  it('does not follow a redirect, and says recall was not used', async () => {
    answerAs = 'redirect';
    const answer = await get('car');
    assert.equal(answer.recall.used, false);
    assert.match(tcVerbs.renderHistorySearch(answer), /Recall by meaning was not used \[endpoint-unavailable\].*by words alone\.\nNo history results/);
  });
});
