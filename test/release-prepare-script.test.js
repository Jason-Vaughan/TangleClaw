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
const finalize = require('../scripts/release-doc-finalize');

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

/**
 * The "## Release state" heading plus everything after it, the same
 * trailing-section slice `release-doc-finalize.js#applySection` reads
 * (#3779) — so this test exercises the exact text the real finalize/release
 * tooling acts on, not a re-derived approximation of it.
 * @param {string} docText
 * @returns {string|null}
 */
function releaseStateSection(docText) {
  const at = docText.lastIndexOf(`\n${finalize.RELEASE_STATE_HEADING}`);
  return at === -1 ? null : docText.slice(at + 1);
}

describe('docs/releases/*.md "## Release state" byte-exact parity (Records Gate, #3779)', () => {
  // PRR-A caught (v6.8.16 PR #3778 R1) that a drafted release doc's pending
  // section carried extra wording that did not match `pendingSection()`
  // byte-for-byte — which `applySection` would then have refused post-tag,
  // discovering the drift only after the release cut, not before. This scans
  // every adopted-floor release doc so a future drift fails locally instead.
  const adoptedDocs = fs.readdirSync(path.join(REPO_ROOT, 'docs', 'releases'))
    .map((name) => /^v(\d+\.\d+\.\d+)\.md$/.exec(name))
    .filter(Boolean)
    .map((m) => ({ file: m[0], version: m[1] }))
    .filter((d) => finalize.isAdopted(d.version));

  it('found at least one adopted-floor release doc to check', () => {
    assert.ok(adoptedDocs.length > 0, 'expected docs/releases/vX.Y.Z.md at or after the adoption floor');
  });

  for (const { file, version } of adoptedDocs) {
    it(`docs/releases/${file}: "## Release state" is byte-exact pendingSection or the finalized shape`, () => {
      const docText = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'releases', file), 'utf8');
      const section = releaseStateSection(docText);
      assert.ok(section, `docs/releases/${file}: missing "${finalize.RELEASE_STATE_HEADING}" section`);
      assert.ok(
        finalize.isRecognizedSectionBody(section),
        `docs/releases/${file}: "## Release state" section is neither byte-exact pendingSection() nor the ` +
        `finalizedSection() shape (v${version} is at/after the adoption floor v${finalize.ADOPTION_FLOOR}) — ` +
        'got:\n' + section
      );
    });
  }

  it('regression: extra wording appended to the pending section is detected as drift, not silently accepted', () => {
    // Reproduces the exact PR #3778 R1 shape: a real pendingSection() body
    // with one extra trailing sentence a drafting pass accidentally added.
    const drifted = finalize.pendingSection().replace(/\n$/, '') + ' This extra sentence was not generated by release-doc-finalize.js.\n';
    assert.notEqual(drifted, finalize.pendingSection());
    assert.equal(finalize.isRecognizedSectionBody(drifted), false);
  });

  it('regression: the real pendingSection() text round-trips as recognized', () => {
    assert.equal(finalize.isRecognizedSectionBody(finalize.pendingSection()), true);
  });
});

module.exports = { validateReleaseRecordParity };
