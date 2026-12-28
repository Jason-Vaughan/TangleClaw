'use strict';

/*
 * #4409: this repository's manual covers what its dashboard shows. That Help
 * finds those sections is for `test/release-docs-parity-routes.test.js`, which
 * has a server.
 *
 * The name starts with `release-` on purpose: a pull request that changes only
 * documentation runs `test/release-*.test.js` and no other test of the
 * documentation (`.github/workflows/test.yml`). `test/ci-workflow.test.js`
 * holds the two together.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkScreenDocs } = require('../lib/surface-docs-parity');

const ROOT = path.join(__dirname, '..');
const SCREENS = 'docs/ui-surfaces.json';

/** Read a file of this repository. */
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('the manual and the dashboard agree (#4409)', () => {
  it('has every control on one screen, and every screen in a section that was checked for it', () => {
    const files = fs.readdirSync(path.join(ROOT, 'public'), { recursive: true })
      .map((name) => `public/${name.split(path.sep).join('/')}`).filter((file) => /\.(?:js|html)$/.test(file)).sort()
      .map((file) => ({ file, text: read(file) }));
    const manual = Object.fromEntries(JSON.parse(read('docs/manual-manifest.json')).pages.map((page) => [page.id, read(page.path)]));
    const findings = checkScreenDocs({ files, index: JSON.parse(read(SCREENS)), manual });
    assert.deepEqual(findings.map(({ kind, what }) => `${kind}: ${what}`), [],
      `${SCREENS} has to name what the dashboard shows: put a new control on its screen, read that screen's section in the manual, and write into \`checked\` the new digest and what the section says of it`);
  });
});
