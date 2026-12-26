'use strict';

/**
 * #4340 — TangleLens reads the reports the public site serves, and nothing
 * else. No test here uses the network: the site is a function.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../lib/tanglelens-engine');
const routes = require('../lib/tanglelens-routes');
const {
  createPublishedReports, siteFor, publishedVersions, MAX_REPORTS, MAX_PAGE_BYTES, AUTO_LOAD_MS
} = require('../lib/tanglelens-reports');

const REPO = 'Some-Owner/Some-Repo';
const SITE = 'https://some-owner.github.io/Some-Repo/reports/';
const NOON = Date.parse('2026-12-26T12:00:00.000Z');

/**
 * A report page with one sentence.
 * @param {string} sentence
 * @returns {string}
 */
const page = (sentence) => `<html><body><section id="overview"><p>${sentence}</p></section></body></html>`;

/**
 * A hub page that links the given addresses.
 * @param {string[]} hrefs
 * @returns {string}
 */
const hub = (hrefs) => hrefs.map((href) => `<a class="card" href="${href}">Report</a>`).join('\n');

/**
 * A public site. `answers` maps an address to a page, a status number, or an
 * error to fail with; an address that is not in it answers 404.
 * @param {Object<string, string|number|Error>} answers
 * @returns {{fetch: function, asked: Array<{url: string, init: object}>, answers: object}}
 */
function publicSite(answers) {
  const site = {
    answers,
    asked: [],
    fetch: async (url, init) => {
      site.asked.push({ url, init });
      const answer = site.answers[url];
      if (answer instanceof Error) throw answer;
      if (typeof answer === 'number') return new Response('no', { status: answer });
      return answer === undefined ? new Response('no', { status: 404 }) : new Response(answer, { status: 200 });
    }
  };
  return site;
}

/**
 * The site with two reports.
 * @returns {ReturnType<typeof publicSite>}
 */
const twoReports = () => publicSite({
  [SITE]: hub(['./v6.8.9/', './v6.8.10/']),
  [`${SITE}v6.8.9/`]: page('The sprint closed 11 issues.'),
  [`${SITE}v6.8.10/`]: page('The sprint closed 18 issues.')
});

describe('the reports TangleLens reads (#4340)', () => {
  let dir;
  let clock;
  let warnings;
  /**
   * The published reports of one server process.
   * @param {{fetch: function}} site
   * @returns {ReturnType<typeof createPublishedReports>}
   */
  const server = (site) => createPublishedReports({
    repo: REPO, dir: () => dir, fetch: site.fetch, now: () => clock, log: { warn: (message) => warnings.push(message) }
  });
  /** @returns {string[]} The versions of an index. */
  const versions = (reports) => reports.index().reports.map((report) => report.id);

  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-reports-')), 'reports');
    clock = NOON;
    warnings = [];
  });
  afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

  it('takes only versions from the hub page, newest first, and builds every address itself', async () => {
    const hrefs = ['./v6.8.9/', './v6.8.10/', './v6.8.10/', './v6.10.0/', './v5.72.0-v5.74.0-retrospective/', './metrics/',
      'https://elsewhere.example/reports/v9.9.9/', '../v9.9.8/', './v9.9.7/../../secret/', '//elsewhere.example/v9.9.6/', './v9.9/'];
    assert.deepEqual(publishedVersions(hub(hrefs)), ['v6.10.0', 'v6.8.10', 'v6.8.9']);
    assert.equal(publishedVersions(hub(Array.from({ length: 30 }, (_, at) => `./v6.8.${at}/`))).length, MAX_REPORTS);
    assert.equal(publishedVersions(hub(Array.from({ length: 30 }, (_, at) => `./v6.8.${at}/`)))[0], 'v6.8.29');
    assert.equal(siteFor(REPO), SITE);
    for (const repo of ['', 'owner', 'owner/../x', 'own.er/repo', 'owner/re po', undefined]) assert.throws(() => siteFor(repo), TypeError);

    const site = publicSite({ [SITE]: hub(hrefs) });
    await server(site).load();
    assert.deepEqual(site.asked.map((call) => call.url), [SITE, `${SITE}v6.10.0/`, `${SITE}v6.8.10/`, `${SITE}v6.8.9/`]);
  });

  it('lists the newest report first', async () => {
    const all = ['v6.8.9', 'v6.8.10', 'v6.8.11'];
    const reports = server(publicSite({
      [SITE]: hub(all.map((version) => `./${version}/`)),
      ...Object.fromEntries(all.map((version) => [`${SITE}${version}/`, page('The sprint closed 11 issues.')]))
    }));
    await reports.load();
    assert.deepEqual(versions(reports), ['v6.8.11', 'v6.8.10', 'v6.8.9']);
  });

  it('asks without login data and refuses a redirect', async () => {
    const site = twoReports();
    await server(site).load();
    assert.equal(site.asked.length, 3);
    for (const { init } of site.asked) {
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      assert.deepEqual(Object.keys(init.headers), ['accept']);
      assert.ok(init.signal instanceof AbortSignal);
    }
  });

  it('asks nobody before a loading is started', async () => {
    const site = twoReports();
    const reports = server(site);
    const reading = reports.restore();
    assert.deepEqual([reports.status().loading, reports.status().message], [true, 'Reading the kept reports…']);
    await reading;
    assert.deepEqual(reports.index(), { reports: [], evidence: [] });
    assert.deepEqual(reports.status(), { loading: false, message: 'No reports are loaded yet.', site: SITE, loadedAt: null, reports: 0 });
    assert.equal(site.asked.length, 0);
    assert.equal(fs.existsSync(dir), false, 'and an unused TangleLens leaves no folder');
  });

  it('answers from the loaded reports, with citations that open the public page', async () => {
    const reports = server(twoReports());
    const status = await reports.load();
    assert.deepEqual(status, {
      loading: false,
      message: '2 published reports (v6.8.9 to v6.8.10), read 2026-12-26 12:00 UTC.',
      site: SITE,
      loadedAt: '2026-12-26T12:00:00.000Z',
      reports: 2
    });
    const answer = engine.query(reports.index(), { question: 'sprint closed issues', reportId: 'v6.8.10' }).body;
    assert.equal(answer.epistemicStatus, 'verified');
    assert.match(answer.answerMarkdown, /18 issues/);
    assert.equal(answer.citations[0].url, `${SITE}v6.8.10/#overview`);
  });

  it('reads the passages while it loads, not at the first question', async () => {
    const reports = server(twoReports());
    await reports.load();
    const passage = reports.index().evidence.find((item) => item.reportId === 'v6.8.10' && item.type === 'report_section');
    passage.snippet = 'The sprint, in a text that was put here after the loading.';
    assert.equal(engine.query(reports.index(), { question: 'sprint closed issues', reportId: 'v6.8.10' }).body.epistemicStatus, 'verified');
  });

  it('answers after a restart without a network, and tells the date of its copy', async () => {
    await server(twoReports()).load();
    const offline = publicSite({ [SITE]: new Error('no network') });
    const reports = server(offline);
    await reports.restore();
    assert.deepEqual(versions(reports), ['v6.8.10', 'v6.8.9']);
    assert.equal(offline.asked.length, 0);
    clock += 3 * 60 * 60 * 1000;
    const status = await reports.load();
    assert.equal(status.message, 'The public site did not answer. In use: 2 published reports (v6.8.9 to v6.8.10), read 2026-12-26 12:00 UTC.');
    assert.deepEqual(versions(reports), ['v6.8.10', 'v6.8.9']);
    assert.equal(engine.query(reports.index(), { question: 'sprint closed issues' }).body.epistemicStatus, 'verified');
  });

  it('never indexes a file that is not on its list, or that was changed', async () => {
    await server(twoReports()).load();
    const [older, newer] = ['v6.8.9', 'v6.8.10'].map((version) => fs.readdirSync(dir).find((name) => name.startsWith(`${version}.`)));
    fs.writeFileSync(path.join(dir, 'v6.8.11.0123456789abcdef.html'), page('The unpublished sprint closed 99 issues.'));
    fs.mkdirSync(path.join(dir, 'v6.8.12'));
    fs.writeFileSync(path.join(dir, 'v6.8.12', 'index.html'), page('The unpublished sprint closed 99 issues.'));
    fs.writeFileSync(path.join(dir, newer), page('The unpublished sprint closed 99 issues.'));
    const reports = server(publicSite({}));
    await reports.restore();
    assert.deepEqual(versions(reports), ['v6.8.9']);
    assert.equal(JSON.stringify(reports.index()).includes('unpublished'), false);

    const list = JSON.parse(fs.readFileSync(path.join(dir, 'list.json'), 'utf8'));
    // A real file beside the folder, with the right checksum: only the version is wrong.
    const secret = page('The unpublished sprint closed 99 issues.');
    const sha256 = crypto.createHash('sha256').update(secret).digest('hex');
    fs.writeFileSync(path.join(dir, `../secret.${sha256.slice(0, 16)}.html`), secret);
    const planted = [{ ...list.reports[0], version: '../secret', sha256 }, { ...list.reports[1], sha256: '../../secret' }, null, 7];
    fs.writeFileSync(path.join(dir, 'list.json'), JSON.stringify({ ...list, reports: planted }));
    const bent = server(publicSite({}));
    await bent.restore();
    assert.deepEqual(versions(bent), [], 'a row that is no version and checksum builds no file name');
    assert.ok(fs.existsSync(path.join(dir, older)));
  });

  it('takes no copy of another site and no broken list', async () => {
    await server(twoReports()).load();
    const list = JSON.parse(fs.readFileSync(path.join(dir, 'list.json'), 'utf8'));
    for (const content of [JSON.stringify({ ...list, site: 'https://other.github.io/x/reports/' }), '{', 'null', '[]', JSON.stringify({ ...list, loadedAt: 'soon' })]) {
      fs.writeFileSync(path.join(dir, 'list.json'), content);
      const reports = server(publicSite({}));
      await reports.restore();
      assert.deepEqual(versions(reports), [], content.slice(0, 40));
    }
  });

  it('drops what is no longer public, from the index and from the folder', async () => {
    const site = twoReports();
    const reports = server(site);
    await reports.load();
    const files = () => fs.readdirSync(dir).map((name) => name.replace(/\.[0-9a-f]{16}\.html$/, '')).sort();
    assert.deepEqual(files(), ['list.json', 'v6.8.10', 'v6.8.9']);

    site.answers[`${SITE}v6.8.10/`] = 404;
    await reports.load();
    assert.deepEqual(versions(reports), ['v6.8.9'], 'the page is gone');
    assert.deepEqual(files(), ['list.json', 'v6.8.9']);

    site.answers[`${SITE}v6.8.10/`] = page('The sprint closed 18 issues.');
    site.answers[SITE] = hub(['./v6.8.10/']);
    await reports.load();
    assert.deepEqual(versions(reports), ['v6.8.10'], 'the hub no longer links the other');
    assert.deepEqual(files(), ['list.json', 'v6.8.10']);

    site.answers[SITE] = hub(['./v6.8.10/', './v6.8.9/']);
    await reports.load();
    assert.deepEqual(versions(reports), ['v6.8.10', 'v6.8.9']);
    site.answers[`${SITE}v6.8.10/`] = 410;
    await reports.load();
    assert.deepEqual(versions(reports), ['v6.8.9'], 'gone for good, while another page is there');
    assert.deepEqual(files(), ['list.json', 'v6.8.9']);
  });

  it('keeps the copy as it is when the site lists reports and not one of them can be read', async () => {
    const site = twoReports();
    const pages = { ...site.answers };
    const reports = server(site);
    await reports.load();
    const folder = () => Object.fromEntries(fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
    const before = { folder: folder(), loadedAt: reports.status().loadedAt, evidence: reports.index().evidence.length };
    const copy = `In use: 2 published reports (v6.8.9 to v6.8.10), read 2026-12-26 ${before.loadedAt.slice(11, 16)} UTC.`;
    for (const answer of [404, 410, 503]) {
      clock += 60 * 60 * 1000;
      site.answers[`${SITE}v6.8.10/`] = answer;
      site.answers[`${SITE}v6.8.9/`] = answer;
      const status = await reports.load();
      assert.equal(status.message, `The public site lists 2 reports, but none could be read. ${copy}`, String(answer));
      assert.deepEqual({ folder: folder(), loadedAt: status.loadedAt, evidence: reports.index().evidence.length }, before, String(answer));
    }
    site.answers[SITE] = hub(['./v6.8.11/']);
    assert.match((await reports.load()).message, /^The public site lists 1 report, but none could be read\. In use: 2 /);

    const restarted = server(site);
    await restarted.restore();
    assert.deepEqual(versions(restarted), ['v6.8.10', 'v6.8.9'], 'after a restart');
    site.answers = pages;
    clock += 60 * 60 * 1000;
    const back = await restarted.load();
    assert.deepEqual(versions(restarted), ['v6.8.10', 'v6.8.9']);
    assert.equal(back.message, `2 published reports (v6.8.9 to v6.8.10), read 2026-12-26 ${new Date(clock).toISOString().slice(11, 16)} UTC.`, 'the site is back');
  });

  it('says that nothing is loaded when the site lists reports, none can be read and there is no copy', async () => {
    const reports = server(publicSite({ [SITE]: hub(['./v6.8.10/', './v6.8.9/']) }));
    const status = await reports.load();
    assert.equal(status.message, 'The public site lists 2 reports, but none could be read. No reports are loaded.');
    assert.deepEqual([versions(reports), status.loadedAt], [[], null]);
  });

  it('is not emptied by a hub page that is missing or lists nothing', async () => {
    const site = twoReports();
    const reports = server(site);
    await reports.load();
    const both = '2 published reports (v6.8.9 to v6.8.10), read 2026-12-26';
    for (const answer of [404, 410, '<p>Back in a minute.</p>', hub(['/reports/v6.8.10/', './metrics/'])]) {
      site.answers[SITE] = answer;
      clock += 60 * 60 * 1000;
      site.asked.length = 0;
      const status = await reports.load();
      assert.deepEqual(versions(reports), ['v6.8.10', 'v6.8.9']);
      assert.equal(status.message, `The list of reports on the public site could not be read. In use: ${both} ${new Date(clock).toISOString().slice(11, 16)} UTC.`);
      assert.deepEqual(site.asked.map((call) => call.url), [SITE, `${SITE}v6.8.10/`, `${SITE}v6.8.9/`], 'each kept page is asked at its own address');
      const restarted = server(publicSite({}));
      await restarted.restore();
      assert.deepEqual(versions(restarted), ['v6.8.10', 'v6.8.9'], 'and after a restart');
    }
    site.answers[`${SITE}v6.8.10/`] = 404;
    await reports.load();
    assert.deepEqual(versions(reports), ['v6.8.9'], 'only the page that is gone leaves');
    const restarted = server(publicSite({}));
    await restarted.restore();
    assert.deepEqual(versions(restarted), ['v6.8.9']);
  });

  it('keeps its copy while the whole site is away', async () => {
    await server(twoReports()).load();
    clock += 60 * 60 * 1000;
    const kept = 'The list of reports on the public site could not be read. In use: 2 published reports (v6.8.9 to v6.8.10), read 2026-12-26 12:00 UTC.';
    for (const answers of [{}, { [`${SITE}v6.8.9/`]: 503 }]) {
      const reports = server(publicSite(answers));
      const status = await reports.load();
      assert.deepEqual([status.message, status.loadedAt], [kept, '2026-12-26T12:00:00.000Z']);
      assert.deepEqual(versions(reports), ['v6.8.10', 'v6.8.9']);
      const restarted = server(publicSite({}));
      await restarted.restore();
      assert.deepEqual(versions(restarted), ['v6.8.10', 'v6.8.9']);
    }
    fs.rmSync(dir, { recursive: true });
    const status = await server(publicSite({})).load();
    assert.equal(status.message, 'The list of reports on the public site could not be read. No reports are loaded.');
    assert.equal(fs.existsSync(dir), false, 'nothing was read, so nothing is written');
  });

  it('keeps a report whose page gives no usable answer, and says so', async () => {
    const site = twoReports();
    const reports = server(site);
    await reports.load();
    clock += 60 * 60 * 1000;
    const kept = '2 published reports (v6.8.9 to v6.8.10), read between 2026-12-26 12:00 UTC and 2026-12-26 13:00 UTC.';
    for (const answer of [500, 302, new Error('timeout'), 'x'.repeat(MAX_PAGE_BYTES + 1)]) {
      site.answers[`${SITE}v6.8.10/`] = answer;
      const status = await reports.load();
      assert.deepEqual(versions(reports), ['v6.8.10', 'v6.8.9']);
      assert.equal(status.message, `${kept} 1 of 2 could not be read this time.`);
    }
    const restarted = server(publicSite({}));
    await restarted.restore();
    assert.equal(restarted.status().message, kept, 'a restart does not make the older copy younger');
    fs.rmSync(dir, { recursive: true });
    const first = await server(site).load();
    assert.equal(first.message, '1 published report (v6.8.9), read 2026-12-26 13:00 UTC. 1 of 2 could not be read this time.');
    fs.rmSync(dir, { recursive: true });
    const none = await server(publicSite({ [SITE]: hub(['./v6.8.9/']), [`${SITE}v6.8.9/`]: 503 })).load();
    assert.equal(none.message, 'The public site lists 1 report, but none could be read. No reports are loaded.');
    fs.rmSync(dir, { recursive: true, force: true });
    const silent = server(publicSite({ [SITE]: 503 }));
    assert.equal((await silent.load()).message, 'The public site did not answer, so no reports are loaded.');
  });

  it('replaces a changed report and leaves no half file', async () => {
    const site = twoReports();
    const reports = server(site);
    await reports.load();
    const half = `.${crypto.randomUUID()}.tmp`;
    for (const name of [`list.json${half}`, `v6.8.10.0123456789abcdef.html${half}`]) fs.writeFileSync(path.join(dir, name), 'half');
    const foreign = ['notes.txt', 'notes.tmp', `notes${half}`, 'list.json.old.tmp', 'v6.8.10.html'];
    for (const name of foreign) fs.writeFileSync(path.join(dir, name), 'not ours');
    site.answers[`${SITE}v6.8.10/`] = page('The sprint closed 20 issues.');
    await reports.load();
    assert.match(engine.query(reports.index(), { question: 'sprint closed issues', reportId: 'v6.8.10' }).body.answerMarkdown, /20 issues/);
    const names = fs.readdirSync(dir);
    assert.equal(names.filter((name) => /^v6\.8\.10\.[0-9a-f]{16}\.html$/.test(name)).length, 1, 'the older page is gone');
    assert.equal(names.length, 3 + foreign.length, 'and both halves');
    for (const name of foreign) assert.ok(names.includes(name), `${name}: a file this module did not write stays`);
  });

  it('loads by itself at most once in ten minutes, and always on the button', async () => {
    const site = twoReports();
    const reports = server(site);
    await reports.load({ auto: true });
    assert.equal(site.asked.length, 3);
    clock += AUTO_LOAD_MS - 1;
    await reports.load({ auto: true });
    assert.equal(site.asked.length, 3, 'too soon');
    await reports.load();
    assert.equal(site.asked.length, 6, 'the button');
    clock += AUTO_LOAD_MS;
    await reports.load({ auto: true });
    assert.equal(site.asked.length, 9);
    await server(site).load({ auto: true });
    assert.equal(site.asked.length, 9, 'a restart does not ask again so soon');
  });

  it('joins a loading that runs, and says so from the first moment', async () => {
    const site = twoReports();
    const reports = server(site);
    const first = reports.load();
    assert.deepEqual([reports.status().loading, reports.status().message], [true, 'Loading the published reports…']);
    await Promise.all([first, reports.load(), reports.load({ auto: true })]);
    assert.equal(site.asked.length, 3);
    assert.equal(reports.status().loading, false);
  });

  it('answers also when it cannot keep a copy', async () => {
    fs.writeFileSync(dir, 'a file where the folder should be');
    const reports = server(twoReports());
    const status = await reports.load();
    assert.deepEqual(versions(reports), ['v6.8.10', 'v6.8.9']);
    assert.match(status.message, /They could not be saved, so a restart loses them\.$/);
    assert.ok(warnings.length > 0);
  });
});

describe('who may load the reports, and what the page is told (#4340)', () => {
  const TOKEN = 'a-live-demo-token-of-some-length';
  let dir;
  let site;
  let published;
  let table;
  let kind;
  /**
   * Call one route.
   * @param {string} method
   * @param {string} pattern
   * @param {object} [call]
   * @returns {{status: number, body: object}}
   */
  const hit = (method, pattern, call = {}) => {
    const res = { status: 0, body: null };
    table.find((row) => row.method === method && row.pattern === pattern)
      .handler({ headers: call.headers || {}, socket: { remoteAddress: '192.0.2.1' } }, res, call.params || {}, call.body);
    return res;
  };
  const LOAD = ['POST', '/api/v6/tanglelens/reports/load'];

  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tanglelens-routes-')), 'reports');
    site = twoReports();
    published = createPublishedReports({ repo: REPO, dir: () => dir, fetch: site.fetch, now: () => NOON });
    table = [];
    kind = 'operator';
    routes.register({
      route: (method, pattern, handler) => table.push({ method, pattern, handler }),
      jsonResponse: (res, status, body) => Object.assign(res, { status, body }),
      errorResponse: (res, status, error, code) => Object.assign(res, { status, body: { error, code } }),
      resolveAccess: () => ({ kind }),
      liveDemoToken: TOKEN,
      repo: REPO,
      published
    });
  });
  afterEach(async () => {
    await published.load({ auto: true });
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it('starts a loading for a signed-in operator only', async () => {
    kind = 'none';
    for (const headers of [{}, { 'x-tangleclaw-live-demo': TOKEN }]) {
      const refused = hit(...LOAD, { headers, body: {} });
      assert.deepEqual([refused.status, refused.body.code], [401, 'TANGLELENS_OPERATOR_ONLY']);
    }
    assert.equal(hit('GET', '/api/v6/tanglelens/reports', { headers: { 'x-tangleclaw-live-demo': TOKEN } }).status, 200, 'the token still reads');
    await published.restore();
    assert.equal(site.asked.length, 0);
    kind = 'operator';
    const started = hit(...LOAD, { body: {} });
    assert.deepEqual([started.status, started.body.source.loading], [202, true]);
    await published.load();
    const listed = hit('GET', '/api/v6/tanglelens/reports').body;
    assert.deepEqual(listed.reports.map((report) => report.id), ['v6.8.10', 'v6.8.9']);
    assert.match(listed.source.message, /^2 published reports/);
  });

  it('says why there is no report instead of calling a question unverified', async () => {
    await published.restore();
    const calls = [
      hit('POST', '/api/v6/tanglelens/qa/session', { body: { action: 'create', reportId: 'v6.8.10' } }),
      hit('POST', '/api/v6/tanglelens/query', { body: { question: 'How many issues were closed?' } }),
      hit('GET', '/api/v6/tanglelens/reports/:id/context', { params: { id: 'v6.8.10' } })
    ];
    for (const res of calls) assert.deepEqual([res.status, res.body], [503, { error: 'No reports are loaded yet.', code: 'REPORTS_NOT_LOADED' }]);
    assert.equal(site.asked.length, 0, 'and no question starts a loading');
    await published.load();
    const unknown = hit('POST', '/api/v6/tanglelens/qa/session', { body: { action: 'create', reportId: 'v9.9.9' } });
    assert.deepEqual([unknown.status, unknown.body.code], [404, 'REPORT_NOT_FOUND']);
    const opened = hit('POST', '/api/v6/tanglelens/qa/session', { body: { action: 'create', reportId: 'v6.8.10' } });
    assert.equal(opened.status, 201);
    const sent = hit('POST', '/api/v6/tanglelens/qa/:code/submit', { params: { code: opened.body.code }, body: { question: 'sprint closed issues' } });
    assert.ok(sent.status >= 200 && sent.status < 300, JSON.stringify(sent.body));
    assert.equal(site.asked.length, 3, 'the audience starts none either');
  });
});
