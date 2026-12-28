'use strict';

/*
 * #4409: this repository's manual covers its commands and what its dashboard
 * shows, and the export for the website holds the pages meant for it and no
 * other. That Help finds those sections is for
 * `test/release-docs-parity-routes.test.js`, which has a server. That every
 * form of help answers is for `test/tc-cli-reference.test.js`.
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

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const helpIndex = require('../lib/help-index');
const { checkCliDocs, describeFinding } = require('../lib/cli-docs-parity');
const { checkScreenDocs } = require('../lib/surface-docs-parity');
const { renderHelpManifest } = require('../lib/tc-verbs');
const { readCliDocs } = require('../scripts/cli-docs-parity');
const { buildBundle } = require('../scripts/export-public-help-kb');

const ROOT = path.join(__dirname, '..');
const SCREENS = 'docs/ui-surfaces.json';

/** Read a file of this repository. */
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const { pages } = JSON.parse(read('docs/manual-manifest.json'));
const { version } = JSON.parse(read('version.json'));

describe('the command reference and tc agree (#4409)', () => {
  it('has every command and flag in the section of its verb, and nothing else', () => {
    const findings = checkCliDocs({ manifest: JSON.parse(renderHelpManifest()), ...readCliDocs(ROOT) });
    assert.deepEqual(findings.map(describeFinding), [],
      'docs/tc-cli-reference.md, docs/cli-help-index.json and what a verb declares have to name the same commands and flags');
  });
});

describe('the manual and the dashboard agree (#4409)', () => {
  it('has every control on one screen, and every screen in a section that was checked for it', () => {
    const files = fs.readdirSync(path.join(ROOT, 'public'), { recursive: true })
      .map((name) => `public/${name.split(path.sep).join('/')}`).filter((file) => /\.(?:js|html)$/.test(file)).sort()
      .map((file) => ({ file, text: read(file) }));
    const manual = Object.fromEntries(pages.map((page) => [page.id, read(page.path)]));
    const findings = checkScreenDocs({ files, index: JSON.parse(read(SCREENS)), manual });
    assert.deepEqual(findings.map(({ kind, what }) => `${kind}: ${what}`), [],
      `${SCREENS} has to name what the dashboard shows: put a new control on its screen, read that screen's section in the manual, and write into \`checked\` the new digest and what the section says of it`);
  });
});

describe('the export for the website and the manual agree (#4409)', () => {
  /** The files of the export, by name. */
  const build = () => buildBundle({ root: ROOT, version, privateNames: false }).files;

  it('holds the guides and the settings, in the order of the manual, for this version', () => {
    const files = build();
    const inBundle = (file) => JSON.parse(files[file]);
    const { snapshot } = helpIndex.buildHelpKnowledgeBase({ version });
    assert.deepEqual(snapshot.missingPages, []);
    const settings = Object.values(helpIndex.VIRTUAL_PAGES).map(({ id }) => id);
    const wanted = [...pages.filter((page) => page.path.startsWith('docs/help/')).map(({ id }) => id), ...settings];
    assert.deepEqual(inBundle('manifest.json').pages.map(({ id }) => id), wanted);
    assert.deepEqual(inBundle('search-index.json').sections.map(({ citation }) => citation),
      snapshot.sections.filter(({ pageId }) => wanted.includes(pageId)).map(({ citation }) => citation));
    for (const file of ['bundle.json', 'manifest.json', 'search-index.json']) assert.equal(inBundle(file).version, version, file);
  });

  // What a guide says about a command or a screen in its own words is meant to be there.
  it('holds neither the lists of commands, operations and screens nor the two reference pages', () => {
    const files = build();
    assert.deepEqual(Object.keys(files).filter((file) => /cli|api|route|screen|surface/.test(file)), []);
    const all = Object.values(files).join('\n');
    for (const list of ['docs/cli-help-index.json', 'docs/api-route-index.json', SCREENS]) {
      const { schema } = JSON.parse(read(list));
      assert.ok(schema && !all.includes(schema), `${list} is for this repository`);
    }
    for (const id of ['tc-cli-reference', 'api-guide']) {
      const page = pages.find((entry) => entry.id === id);
      assert.ok(page, id);
      assert.ok(!all.includes(`"${id}#`) && !all.includes(read(page.path).split('\n')[0]), `${page.path} is for the manual inside the product`);
    }
  });
});
