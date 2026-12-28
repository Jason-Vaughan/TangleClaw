'use strict';

/*
 * #4409: this repository's API guide covers what its server answers, and a
 * person or an agent finds the section of an operation through Help.
 *
 * The name starts with `release-` on purpose: a pull request that changes only
 * documentation runs `test/release-*.test.js` and no other test of the
 * documentation (`.github/workflows/test.yml`). `test/ci-workflow.test.js`
 * holds the two together.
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
const manual = JSON.parse(read('docs/manual-manifest.json')).pages;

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

describe('Help returns the section of a family (#4409)', () => {
  const { version } = JSON.parse(read('version.json'));
  const headings = new Map(extractHeadings(guide).map(({ anchor, text }) => [anchor, text]));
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
      for (const { anchor, members } of index.families) {
        const { results } = await ask(`/api/v6/help/search?audience=${audience}&q=${encodeURIComponent(`API ${headings.get(anchor)}`)}`);
        const own = results.find((result) => result.citation === `${index.guide.page}#${anchor}`);
        // The page alone is not enough: the text that comes back has to name an operation.
        if (!own || !members.some((operation) => own.text.includes(`\`${operation.split(' ')[1]}\``))) lost.push(anchor);
      }
      assert.deepEqual(lost, []);
    });

    it(`shows each in the topic, for ${audience}`, async () => {
      const { sections } = await ask(`/api/v6/help/topic/${index.guide.page}?audience=${audience}`);
      const shown = new Map(sections.map((section) => [section.anchor, section.text]));
      const lost = index.families.filter(({ anchor, members }) => !members.some((operation) => (shown.get(anchor) || '').includes(`\`${operation.split(' ')[1]}\``)));
      assert.deepEqual(lost.map(({ anchor }) => anchor), []);
    });
  }
});
