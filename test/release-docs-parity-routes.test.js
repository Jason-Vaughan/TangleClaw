'use strict';

/*
 * #4409: this repository's API guide covers what its server answers, the list
 * of the settings fits the code, and a person or an agent finds the section of
 * an operation, a command and a screen of the dashboard through Help.
 *
 * The name starts with `release-` on purpose: a pull request that changes only
 * documentation runs `test/release-*.test.js` and no other test of the
 * documentation (`.github/workflows/test.yml`). `test/ci-workflow.test.js`
 * holds the two together.
 *
 * What a group needs is read or built inside its tests, or at the top of this
 * file. Node does not count an error in the body of a `describe` as a failure:
 * the run would end with 0.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const helpIndex = require('../lib/help-index');
const { extractHeadings } = require('../lib/product-manual');
const { DEFAULT_PROJECT_CONFIG } = require('../lib/project-config');
const { checkRouteDocs, directChecksIn } = require('../lib/surface-docs-parity');
const { createServer, _routePatterns } = require('../server');
const { operatorHeaders, sendAs } = require('./_shared-docs-callers');

const ROOT = path.join(__dirname, '..');
const INDEX = 'docs/api-route-index.json';

/** Read a file of this repository. */
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** Every file under a directory whose name ends as given, by its path in the repository. */
function filesUnder(dir, endings) {
  return fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && endings.some((ending) => entry.name.endsWith(ending)))
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath || entry.path, entry.name)).split(path.sep).join('/'))
    .sort();
}

const index = JSON.parse(read(INDEX));
const guide = read(index.guide.file);
const cli = JSON.parse(read('docs/cli-help-index.json'));
const { screens } = JSON.parse(read('docs/ui-surfaces.json'));
const manual = JSON.parse(read('docs/manual-manifest.json')).pages;
const { version } = JSON.parse(read('version.json'));

/** The programs that call the API, and the pages of the manual but the guide itself. */
const clients = [
  ...filesUnder('public', ['.js', '.html']), ...filesUnder('bin', ['']), ...filesUnder('hooks', ['']), 'lib/tc-verbs.js',
  ...manual.map((page) => page.path).filter((file) => file !== index.guide.file)
].map((file) => ({ file, text: read(file) }));

describe('the API guide and the server agree (#4409)', () => {
  it('lists every operation in one family, and every family has its section', () => {
    const direct = ['server.js', ...filesUnder('lib', ['.js'])].flatMap((file) => directChecksIn(read(file), file, file === 'server.js'));
    const findings = checkRouteDocs({ registered: _routePatterns(), direct, index, guide, clients });
    assert.deepEqual(findings.map(({ kind, what }) => `${kind}: ${what}`), [],
      `${INDEX} and ${index.guide.file} have to name what the server answers: put a new operation into the family it belongs to and check that the section still says what is true`);
  });

  it('is in the manual for people and for agents', () => {
    const page = manual.find((entry) => entry.id === index.guide.page);
    assert.equal(page.path, index.guide.file);
    assert.deepEqual(page.audience, ['human', 'nhe']);
  });
});

describe('the settings and the code agree (#4409)', () => {
  it('lists every setting with the default the code has', () => {
    const { problems } = helpIndex.validateRegistry(helpIndex.loadRegistry(), { globalDefaults: store.DEFAULT_CONFIG, projectDefaults: DEFAULT_PROJECT_CONFIG });
    assert.deepEqual(problems, []);
  });

  it('names only routes the server has and sections the manual has', () => {
    const registered = new Set(_routePatterns().map(({ method, pattern }) => `${method} ${pattern}`));
    const sections = new Set(helpIndex.buildHelpKnowledgeBase({ version: '0.0.0' }).snapshot.sections.map(({ citation }) => citation));
    const lost = helpIndex.loadRegistry().entries.flatMap(({ key, routes, help }) => [
      ...routes.filter((operation) => !registered.has(operation)), ...(sections.has(help) ? [] : [help])
    ].map((what) => `${key}: ${what}`));
    assert.deepEqual(lost, []);
  });
});

describe('Help returns the section of a family, a command and a screen (#4409)', () => {
  /**
   * What to ask for, the section that has to come back, and what its text has to name.
   * The page alone is not enough, nor a part of the section that says nothing of the thing.
   */
  function sectionsToFind() {
    const headings = new Map(extractHeadings(guide).map(({ anchor, text }) => [anchor, text]));
    return [
      ...index.families.map(({ anchor, members }) => ({
        query: `API ${headings.get(anchor)}`, citation: `${index.guide.page}#${anchor}`, names: members.map((operation) => `\`${operation.split(' ')[1]}\``)
      })),
      ...Object.entries(cli.verbs).map(([verb, anchor]) => ({
        query: `tc ${verb}`, citation: `${cli.reference.page}#${anchor}`, names: [`\`tc ${verb}\``, `\`tc ${verb} `]
      })),
      { query: 'finding a tc command', citation: `${cli.guide.page}#${cli.guide.anchor}`, names: ['tc Command Reference'] },
      ...screens.map(({ title, help }) => ({ query: title, citation: help, names: [`**${title}**`] }))
    ];
  }
  let dir;
  let server;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-guide-'));
    store._setBasePath(dir);
    store.init();
    store.config.save({ ...store.config.load(), setupComplete: true });
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Ask the server as the dashboard does. */
  async function ask(url) {
    const { status, data } = await sendAs(server, 'GET', url, undefined, operatorHeaders(server));
    assert.equal(status, 200, url);
    assert.equal(data.version, version, url);
    return data;
  }

  it('has every page of the manual', () => {
    assert.deepEqual(helpIndex.buildHelpKnowledgeBase({ version }).snapshot.missingPages, []);
  });

  for (const audience of ['human', 'nhe']) {
    it(`finds each by a search with the usual budget, for ${audience}`, async () => {
      const lost = [];
      for (const { query, citation, names } of sectionsToFind()) {
        const { results } = await ask(`/api/v6/help/search?audience=${audience}&q=${encodeURIComponent(query)}`);
        const own = results.find((result) => result.citation === citation);
        if (!own || !names.some((name) => own.text.includes(name))) lost.push(`${query}: ${citation}`);
      }
      assert.deepEqual(lost, []);
    });

    it(`shows each in its topic, for ${audience}`, async () => {
      const wanted = sectionsToFind();
      const shown = new Map();
      for (const page of new Set(wanted.map(({ citation }) => citation.split('#')[0]))) {
        const { sections } = await ask(`/api/v6/help/topic/${page}?audience=${audience}`);
        for (const section of sections) shown.set(section.citation, section.text);
      }
      const lost = wanted.filter(({ citation, names }) => !names.some((name) => (shown.get(citation) || '').includes(name)));
      assert.deepEqual(lost.map(({ citation }) => citation), []);
    });
  }
});
