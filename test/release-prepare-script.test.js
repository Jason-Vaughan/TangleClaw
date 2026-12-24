'use strict';

/*
 * `scripts/release-prepare.js` — this repo's releasePrepareCommand (#1502).
 *
 * It must produce exactly what the two release guards demand
 * (`readme-version-pins`, `changelog-released-immutable`), and it must never
 * relock a published section, which is the change the lock exists to catch.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const prep = require('../scripts/release-prepare');
const docState = require('../scripts/release-doc-state');

const REPO_ROOT = path.resolve(__dirname, '..');
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

/**
 * A repo-shaped temp dir holding copies of this repo's release files.
 * @returns {string} Root path.
 */
function copyOfRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-relprep-script-'));
  dirs.push(root);
  for (const rel of ['version.json', 'README.md', 'CHANGELOG.md', 'test/fixtures/changelog-released-sections.lock.json']) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(root, rel));
  }
  return root;
}

/**
 * Simulate a wrap's cut in `root`: bump version.json and promote [Unreleased].
 * @param {string} root - Copy root.
 * @param {string} version - New version.
 * @returns {void}
 */
function cut(root, version) {
  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version }, null, 2) + '\n');
  const p = path.join(root, 'CHANGELOG.md');
  const text = fs.readFileSync(p, 'utf8');
  fs.writeFileSync(p, text.replace('## [Unreleased]\n', `## [Unreleased]\n\n## [${version}] - 2099-01-01\n\n### Fixed\n- a release-prepare test entry\n`));
}

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const LOCK = 'test/fixtures/changelog-released-sections.lock.json';

describe('scripts/release-prepare.js (#1502)', () => {
  it('on this repo as committed, it changes nothing (the lock and pins are already current)', () => {
    const root = copyOfRepo();
    const r = prep.prepareRelease(root, {});
    assert.deepEqual(r.changed, []);
  });

  it('after a cut, it moves every pin and adds only the new section to the lock', () => {
    const root = copyOfRepo();
    const before = JSON.parse(read(root, LOCK));
    cut(root, '99.0.0');
    const r = prep.prepareRelease(root, { TANGLECLAW_RELEASE_VERSION: '99.0.0' });

    assert.deepEqual(r.changed, ['README.md', LOCK]);
    const pins = [...read(root, 'README.md').matchAll(/--branch\s+v(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
    assert.ok(pins.length > 0);
    assert.ok(pins.every((v) => v === '99.0.0'), `every pin moved: ${pins.join(', ')}`);
    const lock = JSON.parse(read(root, LOCK));
    assert.deepEqual(Object.keys(lock)[0], '99.0.0', 'the new release leads, as the CHANGELOG lists it');
    const { ['99.0.0']: added, ...rest } = lock;
    assert.match(added, /^[0-9a-f]{16}$/);
    assert.deepEqual(rest, before, 'every existing entry is untouched');
  });

  it('is idempotent', () => {
    const root = copyOfRepo();
    cut(root, '99.0.0');
    prep.prepareRelease(root, {});
    assert.deepEqual(prep.prepareRelease(root, {}).changed, []);
  });

  it('what it writes satisfies both release guards, run as CI runs them', () => {
    const root = copyOfRepo();
    cut(root, '99.0.0');
    prep.prepareRelease(root, {});
    for (const guard of ['readme-version-pins.test.js', 'changelog-released-immutable.test.js']) {
      fs.mkdirSync(path.join(root, 'test'), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, 'test', guard), path.join(root, 'test', guard));
      // Throws with the guard's own output when it fails.
      execFileSync(process.execPath, ['--test', path.join(root, 'test', guard)], { cwd: root, stdio: 'pipe' });
    }
  });

  it('refuses to relock a published section that changed', () => {
    const root = copyOfRepo();
    cut(root, '99.0.0');
    const p = path.join(root, 'CHANGELOG.md');
    const text = read(root, 'CHANGELOG.md');
    const published = Object.keys(JSON.parse(read(root, LOCK)))[0];
    fs.writeFileSync(p, text.replace(new RegExp(`(## \\[${published.replace(/\./g, '\\.')}\\] - [^\\n]*\\n)`), '$1\n- smuggled into a released section\n'));
    const lockBefore = read(root, LOCK);

    assert.throws(() => prep.prepareRelease(root, {}), new RegExp(`already-released CHANGELOG sections changed since they were locked: ${published.replace(/\./g, '\\.')}`));
    assert.equal(read(root, LOCK), lockBefore, 'the lock is not written');
  });

  it('refuses when the wrap and version.json disagree about the release', () => {
    const root = copyOfRepo();
    cut(root, '99.0.0');
    assert.throws(() => prep.prepareRelease(root, { TANGLECLAW_RELEASE_VERSION: '98.0.0' }), /releasing 98\.0\.0 but version\.json says 99\.0\.0/);
  });

  it('refuses when the release has no CHANGELOG section, or the README pins nothing', () => {
    const root = copyOfRepo();
    fs.writeFileSync(path.join(root, 'version.json'), '{"version":"99.0.0"}\n');
    assert.throws(() => prep.prepareRelease(root, {}), /no "## \[99\.0\.0\] - <date>" section/);
    assert.throws(() => prep.updatePins('no pins here\n', '1.0.0'), /no `--branch vX\.Y\.Z` clone pin/);
  });

  it('refuses to lock a released section other than the one it is preparing', () => {
    assert.throws(
      () => prep.extendLock({}, '## [2.0.0] - d\n\n- b\n\n## [1.0.0] - d\n\n- a\n', '2.0.0'),
      /released sections other than 2\.0\.0 are not locked: 1\.0\.0/
    );
  });

  it('refuses, before writing anything, while changelog.d/ still holds a fragment the release did not compile (#1220)', () => {
    const root = copyOfRepo();
    cut(root, '99.0.0');
    fs.mkdirSync(path.join(root, 'changelog.d'), { recursive: true });
    fs.writeFileSync(path.join(root, 'changelog.d', '42.left-behind.fixed.md'), '- an entry the cut did not compile (#42)\n');
    fs.writeFileSync(path.join(root, 'changelog.d', '43.also.added.md'), '- another (#43)\n');
    const readmeBefore = read(root, 'README.md');
    const lockBefore = read(root, LOCK);

    assert.throws(() => prep.prepareRelease(root, { TANGLECLAW_RELEASE_VERSION: '99.0.0' }),
      /changelog\.d\/ still holds 2 changelog fragment\(s\) the release did not compile: 42\.left-behind\.fixed\.md, 43\.also\.added\.md/);
    assert.equal(read(root, 'README.md'), readmeBefore, 'the pins were not moved');
    assert.equal(read(root, LOCK), lockBefore, 'the lock was not written');
  });

  it('as a CLI, exits 1 with the reason on stderr', () => {
    const root = copyOfRepo();
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'release-prepare.js'), path.join(root, 'scripts', 'release-prepare.js'));
    // The script requires the fragment contract from its own repo (#1220), so the
    // copy needs that module and the logger it requires beside it.
    fs.mkdirSync(path.join(root, 'lib'));
    for (const rel of ['changelog-fragments.js', 'logger.js']) {
      fs.copyFileSync(path.join(REPO_ROOT, 'lib', rel), path.join(root, 'lib', rel));
    }
    fs.writeFileSync(path.join(root, 'version.json'), '{"version":"99.0.0"}\n');
    let err;
    try {
      execFileSync(process.execPath, [path.join(root, 'scripts', 'release-prepare.js')], { stdio: 'pipe' });
    } catch (e) { err = e; }
    assert.ok(err, 'the CLI failed');
    assert.equal(err.status, 1);
    assert.match(String(err.stderr), /release-prepare refused: .*99\.0\.0/);
  });
});

/**
 * Validate that the four public release records agree on the current version,
 * canonical release title, and links. Kept pure so each failure mode can be
 * exercised independently without editing the checkout.
 * @param {{versionJson: string, readme: string, releaseDoc: string, index: string}} records - Record contents.
 * @returns {{ok: boolean, errors: string[]}} Fail-closed parity result.
 */
function validateReleaseRecordParity(records) {
  const errors = [];
  let version;
  try {
    version = JSON.parse(records.versionJson).version;
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('invalid version');
  } catch {
    return { ok: false, errors: ['version.json: invalid release version'] };
  }

  const releaseHeading = records.releaseDoc.match(/^# v(\d+\.\d+\.\d+) — ([^\n]+)$/m);
  if (!releaseHeading || releaseHeading[1] !== version) {
    errors.push(`docs/releases/v${version}.md: H1 version must be v${version}`);
  }
  const title = releaseHeading?.[2] || null;

  const banner = records.readme.match(/^\*\*Latest release:\*\*\s+`v(\d+\.\d+\.\d+)`\s+—\s+“([^”]+)”\s+\(\[release status\]\(([^)]+)\)/m);
  if (!banner) {
    errors.push('README.md: missing parseable Latest release banner');
  } else {
    if (banner[1] !== version) errors.push(`README.md: Latest release version must be v${version}`);
    if (title && banner[2] !== title) errors.push(`README.md: Latest release title must match the release H1`);
    if (banner[3] !== `docs/releases/v${version}.md`) {
      errors.push(`README.md: release status link must be docs/releases/v${version}.md`);
    }
  }

  const current = records.index.match(/^## Current release\s*\n([\s\S]*?)(?=^## |\s*$)/m)?.[1] || '';
  const firstEntry = current.split('\n').find((line) => line.trim())?.trim() || '';
  const indexEntry = firstEntry.match(/^- \[v(\d+\.\d+\.\d+) — ([^\]]+)\]\(([^)]+)\)$/);
  if (!indexEntry) {
    errors.push('docs/releases/index.md: missing first Current release entry');
  } else {
    if (indexEntry[1] !== version) errors.push(`docs/releases/index.md: first Current release version must be v${version}`);
    if (title && indexEntry[2] !== title) errors.push('docs/releases/index.md: first Current release title must match the release H1');
    if (!['v' + version + '.md', './v' + version + '.md'].includes(indexEntry[3])) {
      errors.push(`docs/releases/index.md: first Current release link must target v${version}.md`);
    }
  }

  return { ok: errors.length === 0, errors };
}

describe('v6 release-record parity (Records Gate)', () => {
  /**
   * Read the live records using the version as the release-document path.
   * @returns {{versionJson: string, readme: string, releaseDoc: string, index: string}}
   */
  function liveRecords() {
    const versionJson = fs.readFileSync(path.join(REPO_ROOT, 'version.json'), 'utf8');
    const version = JSON.parse(versionJson).version;
    return {
      versionJson,
      readme: fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8'),
      releaseDoc: fs.readFileSync(path.join(REPO_ROOT, 'docs', 'releases', `v${version}.md`), 'utf8'),
      index: fs.readFileSync(path.join(REPO_ROOT, 'docs', 'releases', 'index.md'), 'utf8')
    };
  }

  it('live version, README banner, release H1, and first Current release entry agree', () => {
    const result = validateReleaseRecordParity(liveRecords());
    assert.deepEqual(result, { ok: true, errors: [] }, result.errors.join('; '));
  });

  it('fails independently when the README release title is stale', () => {
    const records = liveRecords();
    records.readme = records.readme.replace(
      /(^\*\*Latest release:\*\*[^\n]*— “)[^”]+/m,
      '$1stale release title'
    );
    const result = validateReleaseRecordParity(records);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.startsWith('README.md: Latest release title')));
    assert.ok(!result.errors.some((error) => error.startsWith('docs/releases/index.md:')));
  });

  it('fails independently when the first Current release entry is missing', () => {
    const records = liveRecords();
    records.index = records.index.replace(/(^## Current release\s*\n)\s*- \[[^\n]*\]\([^\n]*\)\s*/m, '$1');
    const result = validateReleaseRecordParity(records);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error === 'docs/releases/index.md: first Current release version must be v' + JSON.parse(records.versionJson).version));
    assert.ok(!result.errors.some((error) => error.startsWith('README.md:')));
  });

  it('fails independently when the first Current release title is stale', () => {
    const records = liveRecords();
    records.index = records.index.replace(
      /(^## Current release\s*\n\s*- \[v\d+\.\d+\.\d+ — )([^\]]+)/m,
      '$1stale release title'
    );
    const result = validateReleaseRecordParity(records);
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes('docs/releases/index.md: first Current release title must match the release H1'));
    assert.ok(!result.errors.some((error) => error.startsWith('README.md:')));
  });

  it('fails cleanly on version and release-link mismatches', () => {
    const records = liveRecords();
    const [major, minor, patch] = JSON.parse(records.versionJson).version.split('.').map(Number);
    records.versionJson = JSON.stringify({ version: `${major}.${minor}.${patch + 1}` });
    const result = validateReleaseRecordParity(records);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.startsWith('README.md: Latest release version')));
    assert.ok(result.errors.some((error) => error.startsWith('README.md: release status link')));
    assert.ok(result.errors.some((error) => error.startsWith('docs/releases/index.md: first Current release link')));
  });
});

describe('docs/releases/*.md "## Release state" byte-exact parity (Records Gate, #3779)', () => {
  // A release document is never rewritten once its pull request lands (#3867),
  // so this is the only check on the section: drift has to fail here, before
  // the release is cut.
  const checkedDocs = fs.readdirSync(path.join(REPO_ROOT, 'docs', 'releases'))
    .map((name) => /^v(\d+\.\d+\.\d+)\.md$/.exec(name))
    .filter(Boolean)
    .map((m) => ({ file: m[0], version: m[1] }))
    // Below the adoption floor a document passes without the section.
    .filter((d) => !docState.isRecognizedSection(d.version, null));

  it('found at least one adopted-floor release doc to check', () => {
    assert.ok(checkedDocs.length > 0, 'expected docs/releases/vX.Y.Z.md at or after the adoption floor');
  });

  for (const { file, version } of checkedDocs) {
    it(`docs/releases/${file}: "## Release state" is byte-exact for its version`, () => {
      const section = docState.trailingSection(fs.readFileSync(path.join(REPO_ROOT, 'docs', 'releases', file), 'utf8'));
      assert.ok(section, `docs/releases/${file}: missing "${docState.RELEASE_STATE_HEADING}" section`);
      assert.ok(
        docState.isRecognizedSection(version, section),
        `docs/releases/${file}: "## Release state" is not the text scripts/release-doc-state.js gives for ` +
        `v${version} (from v${docState.STEADY_FLOOR} on, exactly steadySection('${version}')) — got:\n` + section
      );
    });
  }
});

describe('scripts/release-doc-state.js (#3867)', () => {
  // Both floors are written out in these tests, not read from the module: a
  // test that reads a constant moves with it, and never sees it change (#3966).
  const FLOOR = '6.8.22';
  const steady = docState.steadySection(FLOOR);
  const pending = docState.legacyPendingSection();
  const finalized = (version) => `## Release state\n\nThis release is merged, tagged, and published: commit ${'a'.repeat(40)}, `
    + `tag v${version}, published at https://github.com/Jason-Vaughan/TangleClaw/releases/tag/v${version}.\n`;

  it('steadySection is exactly the agreed text, with the version filled in', () => {
    assert.equal(docState.steadySection('6.8.22'), '## Release state\n\n'
      + 'This document was written inside the release-cut pull request for v6.8.22 and does not change after that pull request lands. '
      + 'Whether v6.8.22 is released is recorded outside this file, by the Release workflow alone: the annotated tag `v6.8.22` on '
      + 'origin names the merge commit the workflow tested, `version.json` at that commit reads `6.8.22`, and '
      + 'the GitHub Release, once published, is at https://github.com/Jason-Vaughan/TangleClaw/releases/tag/v6.8.22. If that tag '
      + 'does not exist, v6.8.22 is not released, whatever branch this file is read from. This pull request creates no tag and '
      + 'publishes nothing; its landing must be a true two-parent merge so the workflow tags the landed merge SHA.\n');
  });

  it('from the steady floor on, accepts that text for that version and nothing else', () => {
    for (const version of [FLOOR, '6.8.23', '6.9.0', '6.10.0', '7.0.0']) {
      const own = docState.steadySection(version);
      assert.equal(docState.isRecognizedSection(version, own), true, version);
      for (const [label, text] of Object.entries({
        'a claim that the release is published': own.replace('If that tag', `v${version} is published. If that tag`),
        'a commit SHA': own.replace('the merge commit the workflow tested', `the merge commit ${'a'.repeat(40)} the workflow tested`),
        'the text of another version': docState.steadySection('6.8.99'),
        'the older unpublished text': pending,
        'the older published text': finalized(version),
        'a missing final newline': own.slice(0, -1),
        'a line after it': `${own}\n`,
        'Windows line endings': own.replace(/\n/g, '\r\n'),
        'no section': null
      })) {
        assert.notEqual(text, own, `${label} differs from the text`);
        assert.equal(docState.isRecognizedSection(version, text), false, `v${version}: ${label}`);
      }
    }
  });

  it('from the adoption floor to the steady floor, accepts only the two older shapes', () => {
    for (const version of ['6.8.5', '6.8.6', '6.8.21']) {
      assert.equal(docState.isRecognizedSection(version, pending), true, version);
      assert.equal(docState.isRecognizedSection(version, finalized(version)), true, version);
      for (const [label, text] of Object.entries({
        'the steady text': docState.steadySection(version),
        'an extra sentence in the unpublished text': pending.replace(/\n$/, ' One more sentence.\n'),
        'an extra sentence in the published text': finalized(version).replace(/\n$/, ' One more sentence.\n\n'),
        'a shortened commit': finalized(version).replace('a'.repeat(40), 'a'.repeat(39)),
        'no section': null
      })) {
        assert.equal(docState.isRecognizedSection(version, text), false, `v${version}: ${label}`);
      }
    }
  });

  it('checks nothing before the adoption floor', () => {
    for (const version of ['6.8.4', '6.7.99', '5.9.9']) {
      assert.equal(docState.isRecognizedSection(version, 'any text'), true, version);
      assert.equal(docState.isRecognizedSection(version, null), true, version);
    }
  });

  it('trailingSection returns the heading and everything after it, so nothing can hide behind the text', () => {
    assert.equal(docState.trailingSection(`# Title\n\nProse.\n\n${steady}`), steady);
    assert.equal(docState.trailingSection('# Title\n\nProse.\n'), null);
    for (const [label, doc] of Object.entries({
      'a section after it': `# Title\n\n${steady}\n## Appendix\n\nMore.\n`,
      'a second Release state section before it': `# Title\n\n## Release state\n\nPublished.\n\n${steady}`
    })) {
      assert.equal(docState.isRecognizedSection(FLOOR, docState.trailingSection(doc)), false, label);
    }
  });

  it('refuses anything that is not X.Y.Z, instead of writing or judging it', () => {
    for (const bad of ['v6.8.22', '6.8', '6.8.22-rc.1', '6.8.22\n', '', undefined, null, 6]) {
      assert.throws(() => docState.steadySection(bad), /expected a version like 6\.8\.22/, JSON.stringify(bad));
      assert.throws(() => docState.isRecognizedSection(bad, steady), /expected a version like 6\.8\.22/, JSON.stringify(bad));
    }
  });
});

module.exports = { validateReleaseRecordParity };
