'use strict';

// #3485 Part A (v6.9.0 look-ahead, Car V690-W2-A): the read-only
// /api/v6/help/* routes over the one knowledge base, and the settings read
// parity audit. Driven through the real server on a scratch store with every
// caller sent through test/_shared-docs-callers.js; nothing here writes.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const tmux = require('../lib/tmux');
const projectConfig = require('../lib/project-config');
const helpIndex = require('../lib/help-index');
const helpRoutes = require('../lib/routes/help');
const f1 = require('../lib/v6/f1-knowledge-base');
const { createServer, _routePatterns } = require('../server');
const { operatorHeaders, bindProject, sendAs } = require('./_shared-docs-callers');

const ROOT = path.join(__dirname, '..');
const registry = helpIndex.loadRegistry();
const GUARDED = registry.entries.filter((e) => e.secret === true || e.exposure === 'internal');
const HELP_ROUTES = ['GET /api/v6/help/search', 'GET /api/v6/help/topics', 'GET /api/v6/help/topic/:slug', 'GET /api/v6/help/setting/:key'];

/** Every string value anywhere in a JSON value, for "no secret appears" sweeps. */
function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out));
  return out;
}

describe('the read-only help routes (#3485 Part A)', () => {
  let tmpDir;
  let server;
  let alpha;
  let beta;
  let bAlpha;
  let bBeta;
  let op;
  let realReadSessionEnv;

  before(async () => {
    // Every request carrying a launch id makes the server ask tmux whether it
    // is the live Advisor's (advisor.isAdvisorRequest). That probe is a
    // subprocess, which this Medium file never starts: answer "no Advisor"
    // in-process, as test/bridge-principal.test.js does.
    realReadSessionEnv = tmux.readSessionEnv;
    tmux.readSessionEnv = () => ({ value: null, answered: true, cause: null });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-help-routes-'));
    store._setBasePath(tmpDir);
    store.init();
    const cfg = store.config.load();
    cfg.setupComplete = true;
    cfg.theme = 'light'; // a configured, non-default global value
    cfg.deletePassword = 'scrypt$not-a-real-hash-but-set';
    cfg.serviceToken = 'tok_live_secret_value_123456';
    cfg.master = { ...cfg.master, apiToken: 'master-bearer-secret-xyz' };
    store.config.save(cfg);
    const mk = (name, tags = []) => { const dir = path.join(tmpDir, name); fs.mkdirSync(dir); return store.projects.create({ name, path: dir, engine: 'claude', tags }); };
    alpha = mk('help-alpha', ['alpha-only']);
    beta = mk('help-beta');
    fs.mkdirSync(path.join(alpha.path, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(alpha.path, '.tangleclaw', 'project.json'), JSON.stringify({ testCommand: 'npm run private-suite', versionFilePath: 'version.json', model: 'claude-opus-5-6', tags: ['stale-copy'] }));
    bAlpha = bindProject(alpha);
    bBeta = bindProject(beta);
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    op = operatorHeaders(server);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmux.readSessionEnv = realReadSessionEnv;
  });

  const get = (url, headers) => sendAs(server, 'GET', url, undefined, headers);

  describe('registration and caller scope (A690-LA-W2A-1)', () => {
    it('registers exactly the four read routes, all GET, under /api/v6/help/', () => {
      const registered = _routePatterns().filter((r) => r.pattern.startsWith('/api/v6/help/')).map((r) => `${r.method} ${r.pattern}`).sort();
      assert.deepEqual(registered, [...HELP_ROUTES].sort());
      assert.ok(_routePatterns().every((r) => !r.pattern.startsWith('/api/v6/help/') || r.method === 'GET'), 'no write route exists under /api/v6/help/');
    });

    it('refuses an anonymous caller and an invalid binding on all four routes, through the existing binding refusal', async () => {
      const urls = ['/api/v6/help/search?q=engine', '/api/v6/help/topics', '/api/v6/help/topic/help-engines', '/api/v6/help/setting/theme'];
      for (const url of urls) {
        const anon = await get(url);
        assert.ok([401, 403].includes(anon.status), `${url}: ${anon.status}`);
        assert.equal(anon.data.code, 'PROJECT_BINDING_REQUIRED', url);
        const forged = await get(url, { 'x-tangleclaw-project-id': String(alpha.id), 'x-tangleclaw-launch-id': 'launch-that-does-not-exist' });
        assert.equal(forged.status, 403, url);
        assert.equal(forged.data.code, 'PROJECT_BINDING_INVALID', url);
      }
    });

    it('admits the operator and a launch-bound session on search, topics and topic; and relaxes kb/search and kb/contextual-help the same way', async () => {
      for (const headers of [op, bAlpha.headers]) {
        assert.equal((await get('/api/v6/help/search?q=engine', headers)).status, 200);
        assert.equal((await get('/api/v6/help/topics', headers)).status, 200);
        assert.equal((await get('/api/v6/help/topic/help-engines', headers)).status, 200);
        assert.equal((await get('/api/v6/kb/search?q=engine', headers)).status, 200, 'the canonical route admits the same callers');
        assert.equal((await get('/api/v6/kb/contextual-help?surface=lib/routes/config.js', headers)).status, 200);
      }
      const anonKb = await get('/api/v6/kb/search?q=engine');
      assert.equal(anonKb.data.code, 'PROJECT_BINDING_REQUIRED');
    });
  });

  describe('one knowledge base (condition 1) and search parity', () => {
    it('help/search returns kb/search\'s shape and the same bytes for the same query, over a corpus that holds the manual AND the registry pages', async () => {
      const a = await get('/api/v6/help/search?q=change%20the%20default%20engine&budget=1500', op);
      const b = await get('/api/v6/kb/search?q=change%20the%20default%20engine&budgetTokens=1500', op);
      assert.equal(a.status, 200);
      assert.deepEqual(a.data, b.data, 'alias and canonical route answer identically');
      assert.equal(a.data.schema, f1.SEARCH_SCHEMA);
      const pages = a.data.results.map((r) => r.pageId);
      assert.ok(pages.includes('help-engines') && pages.includes('settings-registry-global') && pages.includes('user-guide') || pages.includes('engine-guide'), pages.join(', '));
      assert.ok(a.data.results.some((r) => r.citation === 'settings-registry-global#default-engine-defaultengine'));
    });

    it('topic= narrows after packing to one page\'s results, and an invalid topic is 400', async () => {
      const all = await get('/api/v6/help/search?q=default%20engine&budget=2000', op);
      const one = await get('/api/v6/help/search?q=default%20engine&budget=2000&topic=help-engines', op);
      assert.equal(one.status, 200);
      assert.equal(one.data.topic, 'help-engines');
      assert.ok(one.data.results.length > 0 && one.data.results.every((r) => r.pageId === 'help-engines'));
      assert.deepEqual(one.data.results, all.data.results.filter((r) => r.pageId === 'help-engines'), 'the same ranking, narrowed');
      assert.equal((await get('/api/v6/help/search?q=x&topic=../etc', op)).status, 400);
      assert.equal((await get('/api/v6/help/search?q=x&topic=Help-Engines', op)).data.code, 'TOPIC_INVALID');
    });

    it('bounds: q over 256 characters is 400, the budget is clamped to [64, MAX] and the knowledge base\'s own query rules still answer 400', async () => {
      const long = await get(`/api/v6/help/search?q=${'a'.repeat(257)}`, op);
      assert.equal(long.status, 400);
      assert.equal(long.data.code, 'QUERY_TOO_LONG');
      const low = await get('/api/v6/help/search?q=engine&budget=1', op);
      assert.equal(low.data.budgetTokens, helpRoutes.MIN_BUDGET_TOKENS);
      const high = await get('/api/v6/help/search?q=engine&budget=999999', op);
      assert.equal(high.data.budgetTokens, f1.MAX_BUDGET_TOKENS);
      const junk = await get('/api/v6/help/search?q=engine&budget=abc', op);
      assert.equal(junk.data.budgetTokens, helpRoutes.DEFAULT_BUDGET_TOKENS);
      const empty = await get('/api/v6/help/search?q=', op);
      assert.equal(empty.status, 400);
      assert.equal(empty.data.code, 'QUERY_INVALID');
      const tooManyTerms = await get('/api/v6/help/search?q=a%20b%20c%20d%20e%20f%20g%20h%20i%20j%20k%20l%20m', op);
      assert.equal(tooManyTerms.data.code, 'QUERY_INVALID');
    });
  });

  describe('topics and topic', () => {
    it('lists the help pages and the two virtual registry pages with section counts, filtered by audience', async () => {
      const res = await get('/api/v6/help/topics', bAlpha.headers);
      assert.equal(res.status, 200);
      assert.equal(res.data.schema, helpRoutes.HELP_SCHEMA);
      const slugs = res.data.topics.map((t) => t.slug);
      for (const s of ['help-settings', 'help-engines', 'help-troubleshooting', 'settings-registry-global', 'settings-registry-project', 'user-guide']) assert.ok(slugs.includes(s), s);
      const reg = res.data.topics.find((t) => t.slug === 'settings-registry-global');
      assert.equal(reg.virtual, true);
      assert.ok(reg.sectionCount >= registry.entries.filter((e) => e.scope === 'global').length);
      assert.ok(res.data.topics.every((t) => typeof t.summary === 'string' && t.summary.length <= 200));
      assert.equal(res.data.topics.find((t) => t.slug === 'help-engines').virtual, false);
    });

    it('reads one topic as sections plus Markdown; 400 on a bad slug, 404 on an unknown one, no path traversal', async () => {
      const res = await get('/api/v6/help/topic/help-engines', op);
      assert.equal(res.status, 200);
      assert.equal(res.data.slug, 'help-engines');
      assert.ok(res.data.sections.some((s) => s.citation === 'help-engines#change-the-default-engine'));
      assert.match(res.data.markdown, /^# Engines\n/);
      assert.match(res.data.markdown, /## Change the default engine/);
      const virtual = await get('/api/v6/help/topic/settings-registry-project', bAlpha.headers);
      assert.equal(virtual.status, 200);
      assert.equal(virtual.data.virtual, true);
      for (const bad of ['..%2F..%2Fetc', 'Help-Engines', '-leading', 'a'.repeat(101), 'help_engines']) {
        const r = await get(`/api/v6/help/topic/${bad}`, op);
        assert.equal(r.status, 400, bad);
        assert.equal(r.data.code, 'SLUG_INVALID', bad);
      }
      const missing = await get('/api/v6/help/topic/no-such-topic', op);
      assert.equal(missing.status, 404);
      assert.equal(missing.data.code, 'TOPIC_NOT_FOUND');
      assert.equal((await get('/api/v6/help/topic/help-engines?version=1.0.0', op)).status, 404, 'an uncovered version is not-found');
    });
  });

  describe('setting inspection (A690-LA-W2A-2) and the parity audit', () => {
    it('every registry key is inspectable; its scope answers carry the registry metadata and Cache-Control: no-store', async () => {
      const keys = [...new Set(registry.entries.map((e) => e.key))];
      for (const key of keys) {
        const res = await get(`/api/v6/help/setting/${key}`, op);
        assert.equal(res.status, 200, `${key}: ${JSON.stringify(res.data)}`);
        assert.equal(res.headers['cache-control'], 'no-store', key);
        const scopes = res.data.entries.map((e) => e.scope).sort();
        assert.deepEqual(scopes, registry.entries.filter((e) => e.key === key).map((e) => e.scope).sort(), key);
        for (const e of res.data.entries) {
          const entry = helpIndex.entryFor(registry, e.scope, key);
          assert.equal(e.title, entry.title);
          assert.deepEqual(e.routes, entry.routes);
          assert.equal(e.help, entry.help);
          assert.equal(e.riskLevel, entry.riskLevel, key);
          assert.equal(e.configFile, entry.configFile, key);
          assert.deepEqual(e.alsoWrittenBy, entry.alsoWrittenBy, key);
          assert.equal(e.noDefault, entry.noDefault, key);
          if (entry.noDefault) assert.ok(!('default' in e) && e.provenance !== 'default', `${key}: no default is claimed`);
        }
      }
    });

    it('a secret entry answers metadata + {redacted, configured} and an internal entry metadata only — no value, no default, anywhere (condition 4)', async () => {
      for (const entry of GUARDED) {
        const res = await get(`/api/v6/help/setting/${entry.key}${entry.scope === 'project' ? `?projectId=${alpha.id}` : ''}`, op);
        assert.equal(res.status, 200, entry.key);
        const answer = res.data.entries.find((e) => e.scope === entry.scope);
        assert.ok(!('value' in answer), `${entry.key} leaks a value`);
        assert.ok(!('default' in answer), `${entry.key} leaks a default`);
        if (entry.exposure === 'internal') {
          assert.equal(answer.disclosure, 'metadata-only', entry.key);
          assert.ok(!('configured' in answer) && !('redacted' in answer), `${entry.key}: internal wins, no configured`);
          assert.equal(answer.internalReason, entry.internalReason);
        } else {
          assert.equal(answer.disclosure, 'redacted', entry.key);
          assert.equal(answer.redacted, true);
          assert.equal(typeof answer.configured, 'boolean');
        }
        const text = strings(res.data).join('\n');
        for (const secret of ['scrypt$not-a-real-hash-but-set', 'tok_live_secret_value_123456', 'master-bearer-secret-xyz']) {
          assert.ok(!text.includes(secret), `${entry.key}: a configured secret appears in the answer`);
        }
      }
      const del = (await get('/api/v6/help/setting/deletePassword', op)).data.entries[0];
      assert.equal(del.configured, true, 'the delete password IS configured in this scratch store');
      const token = (await get('/api/v6/help/setting/serviceToken', op)).data.entries[0];
      assert.ok(!('configured' in token), 'serviceToken is internal (and secret): internal wins');
    });

    it('never discloses a configured secret through ANY help route: search, topics, topic and setting answers are swept', async () => {
      const secrets = ['scrypt$not-a-real-hash-but-set', 'tok_live_secret_value_123456', 'master-bearer-secret-xyz'];
      const answers = [
        await get('/api/v6/help/search?q=secret%20token%20password&budget=4096', op),
        await get('/api/v6/help/topics', op),
        await get('/api/v6/help/topic/settings-registry-global', op),
        await get('/api/v6/help/setting/master', op)
      ];
      for (const res of answers) {
        const text = strings(res.data).join('\n');
        for (const s of secrets) assert.ok(!text.includes(s), `secret in ${JSON.stringify(res.data).slice(0, 80)}`);
      }
      const master = answers[3].data.entries[0];
      assert.equal(master.value.apiTokenConfigured, true);
      assert.ok(!('apiToken' in master.value), 'the Master bearer token is never a value');
    });

    it('global parity: for every global entry the help route\'s value equals GET /api/config\'s redacted field, or the entry is redacted / metadata-only', async () => {
      const config = (await get('/api/config', op)).data;
      assert.ok(config && typeof config === 'object' && !('deletePassword' in config), 'GET /api/config is redacted');
      for (const entry of registry.entries.filter((e) => e.scope === 'global')) {
        const answer = (await get(`/api/v6/help/setting/${entry.key}`, op)).data.entries.find((e) => e.scope === 'global');
        if (entry.exposure === 'internal') {
          assert.equal(answer.disclosure, 'metadata-only', entry.key);
          continue;
        }
        if (entry.secret) {
          assert.equal(answer.disclosure, 'redacted', entry.key);
          const flag = { deletePassword: 'deleteProtected', basicAuthHash: 'basicAuthConfigured', serviceToken: 'serviceTokenConfigured' }[entry.key];
          if (flag) assert.equal(answer.configured, config[flag], `${entry.key}: configured mirrors GET /api/config's ${flag}`);
          continue;
        }
        if (!entry.routes.includes('GET /api/config')) {
          assert.equal(answer.disclosure, 'metadata-only', entry.key);
          assert.ok(!('value' in answer), `${entry.key}: GET /api/config does not return it, so help does not either`);
          continue;
        }
        if (entry.noDefault && !Object.prototype.hasOwnProperty.call(config, entry.key)) {
          assert.deepEqual([answer.value, answer.provenance], [null, 'unset'], entry.key);
          continue;
        }
        assert.ok(Object.prototype.hasOwnProperty.call(config, entry.key), `${entry.key} is a field GET /api/config exposes`);
        assert.deepEqual(answer.value, config[entry.key], `${entry.key}: the help route never returns more than GET /api/config`);
        assert.ok(['default', 'configured'].includes(answer.provenance));
      }
      const theme = (await get('/api/v6/help/setting/theme', op)).data.entries[0];
      assert.equal(theme.value, 'light');
      assert.equal(theme.provenance, 'configured');
      const chime = (await get('/api/v6/help/setting/chimeEnabled', op)).data.entries[0];
      assert.equal(chime.provenance, 'default');
      assert.equal(chime.default, true);
    });

    it('a launch-bound session may read non-secret global values, and the same secret/internal rules apply to it', async () => {
      const theme = await get('/api/v6/help/setting/theme', bAlpha.headers);
      assert.equal(theme.status, 200);
      assert.equal(theme.data.entries[0].value, 'light');
      const del = await get('/api/v6/help/setting/deletePassword', bAlpha.headers);
      assert.equal(del.data.entries[0].disclosure, 'redacted');
      assert.ok(!('value' in del.data.entries[0]));
      const token = await get('/api/v6/help/setting/serviceToken', bAlpha.headers);
      assert.equal(token.data.entries[0].disclosure, 'metadata-only');
    });

    it('project entries: metadata and default without a projectId; live value and provenance with one; the operator may name any project', async () => {
      const bare = (await get('/api/v6/help/setting/versionFilePath', op)).data.entries.find((e) => e.scope === 'project');
      assert.equal(bare.disclosure, 'metadata-and-default');
      assert.equal(bare.default, null);
      assert.ok(!('value' in bare) && !('provenance' in bare) && !('projectId' in bare));
      const withAlpha = (await get(`/api/v6/help/setting/versionFilePath?projectId=${alpha.id}`, op)).data.entries.find((e) => e.scope === 'project');
      assert.equal(withAlpha.value, 'version.json');
      assert.equal(withAlpha.provenance, 'override');
      assert.equal(withAlpha.projectId, alpha.id);
      assert.equal(withAlpha.projectName, 'help-alpha');
      const withBeta = (await get(`/api/v6/help/setting/versionFilePath?projectId=${beta.id}`, op)).data.entries.find((e) => e.scope === 'project');
      assert.equal(withBeta.value, null);
      assert.equal(withBeta.provenance, 'default');
      // A key that exists in BOTH scopes answers both, each as its own read
      // route does: the project's one is returned by none.
      const quick = (await get(`/api/v6/help/setting/quickCommands?projectId=${alpha.id}`, op)).data;
      assert.deepEqual(quick.entries.map((e) => e.scope).sort(), ['global', 'project']);
      assert.equal(quick.entries.find((e) => e.scope === 'project').disclosure, 'metadata-only');
      assert.deepEqual(quick.entries.find((e) => e.scope === 'global').value, store.DEFAULT_CONFIG.quickCommands);
      assert.deepEqual(projectConfig.DEFAULT_PROJECT_CONFIG.quickCommands, [], 'the project default the registry carries');
    });

    it('a project setting no read route returns is metadata only, value and all, whoever asks (A690-LA-R1-3)', async () => {
      const hidden = registry.entries.filter((e) => e.scope === 'project' && !e.routes.includes('GET /api/projects/:name'));
      assert.ok(hidden.some((e) => e.key === 'testCommand') && hidden.some((e) => e.exposure === 'ui'));
      for (const headers of [op, bAlpha.headers]) {
        for (const e of hidden) {
          const res = await get(`/api/v6/help/setting/${e.key}?projectId=${alpha.id}`, headers);
          const answer = res.data.entries.find((x) => x.scope === 'project');
          assert.equal(answer.disclosure, 'metadata-only', e.key);
          for (const field of ['value', 'default', 'provenance']) assert.ok(!(field in answer), `${e.key} carries ${field}`);
          assert.ok(!strings(res.data).join('\n').includes('private-suite'), `${e.key}: the stored value appears`);
        }
      }
      const byHand = (await get('/api/v6/help/setting/testCommand', op)).data.entries[0];
      assert.equal(byHand.configFile, '.tangleclaw/project.json', 'the answer says where the setting is made');
    });

    it('a project\'s engine and tags are the ones it uses, not the defaults or a stale copy in its file', async () => {
      const of = async (key, id) => (await get(`/api/v6/help/setting/${key}?projectId=${id}`, op)).data.entries.find((e) => e.scope === 'project');
      const engine = await of('engine', alpha.id);
      assert.deepEqual([engine.value, engine.provenance], ['claude', 'override']);
      const tags = await of('tags', alpha.id);
      assert.deepEqual([tags.value, tags.provenance], [['alpha-only'], 'override']);
      const none = await of('tags', beta.id);
      assert.deepEqual([none.value, none.provenance], [[], 'default']);
    });

    it('a setting with no stored default is unset while absent, never called the default', async () => {
      const of = async (id) => (await get(`/api/v6/help/setting/model${id ? `?projectId=${id}` : ''}`, op)).data.entries.find((e) => e.scope === 'project');
      const set = await of(alpha.id);
      assert.deepEqual([set.value, set.provenance, set.noDefault, 'default' in set], ['claude-opus-5-6', 'override', true, false]);
      const absent = await of(beta.id);
      assert.deepEqual([absent.value, absent.provenance, absent.noDefault, 'default' in absent], [null, 'unset', true, false]);
      const bare = await of(null);
      assert.deepEqual([bare.disclosure, 'value' in bare, 'default' in bare], ['metadata-only', false, false]);
    });

    it('cross-project isolation: a session reads only its own project, and a foreign id is refused 403 BEFORE any lookup (no existence oracle)', async () => {
      const own = await get(`/api/v6/help/setting/tags?projectId=${alpha.id}`, bAlpha.headers);
      assert.equal(own.status, 200);
      assert.deepEqual(own.data.entries.find((e) => e.scope === 'project').value, ['alpha-only']);
      const foreign = await get(`/api/v6/help/setting/tags?projectId=${alpha.id}`, bBeta.headers);
      assert.equal(foreign.status, 403, JSON.stringify(foreign.data));
      assert.equal(foreign.data.code, 'PROJECT_SCOPE_FORBIDDEN');
      assert.ok(!strings(foreign.data).join(' ').includes('alpha-only'));
      // The same 403, with the same body, for a project that does not exist:
      // a session cannot tell "not mine" from "not there".
      const ghost = await get('/api/v6/help/setting/tags?projectId=999999', bBeta.headers);
      assert.equal(ghost.status, 403);
      assert.deepEqual(ghost.data, foreign.data);
      // The operator, who sees every project, gets the honest 404 for a ghost.
      const opGhost = await get('/api/v6/help/setting/tags?projectId=999999', op);
      assert.equal(opGhost.status, 404);
      assert.equal(opGhost.data.code, 'PROJECT_NOT_FOUND');
    });

    it('validates the key and the projectId before any lookup, and 404s an unknown key', async () => {
      for (const bad of ['9bad', 'with-dash', 'a'.repeat(65), 'eval%28x%29', 'theme%2F..']) {
        const r = await get(`/api/v6/help/setting/${bad}`, op);
        assert.equal(r.status, 400, bad);
        assert.equal(r.data.code, 'KEY_INVALID', bad);
      }
      const unknown = await get('/api/v6/help/setting/noSuchSettingKey', op);
      assert.equal(unknown.status, 404);
      assert.equal(unknown.data.code, 'SETTING_NOT_FOUND');
      for (const bad of ['0', '-1', 'abc', '1.5']) {
        const r = await get(`/api/v6/help/setting/theme?projectId=${bad}`, op);
        assert.equal(r.status, 400, bad);
        assert.equal(r.data.code, 'PROJECT_ID_INVALID', bad);
      }
    });

    it('every route an entry names is a registered read or write route (read-route registration parity)', () => {
      const registered = new Set(_routePatterns().map((r) => `${r.method} ${r.pattern}`));
      const missing = [];
      for (const e of registry.entries) for (const r of e.routes) if (!registered.has(r)) missing.push(`${e.scope}.${e.key} -> ${r}`);
      assert.deepEqual(missing, []);
      assert.ok(registered.has('GET /api/config') && registered.has('GET /api/projects/:name'));
    });
  });

  describe('thin routes (condition 2)', () => {
    it('lib/routes/help.js contains no ranking, parsing or registry logic of its own', () => {
      const src = fs.readFileSync(path.join(ROOT, 'lib/routes/help.js'), 'utf8');
      assert.ok(!/\.sort\(/.test(src), 'no ranking');
      assert.ok(!/sectionsOf|extractHeadings|buildSnapshot\(/.test(src), 'no parsing of its own');
      assert.ok(!/validateRegistry|renderRegistryPages/.test(src), 'no registry logic of its own');
      assert.ok(/helpIndex\.searchHelp\(/.test(src) && /f1\.resolveSnapshot\(/.test(src), 'it delegates to help-index and f1');
      assert.ok(!/store\.config\.save|projectConfig\.save|fs\.writeFileSync/.test(src), 'it writes nothing');
    });
  });
});
