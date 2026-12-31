'use strict';

/*
 * #2258 — a push to the roadmap publisher's gh-pages branch must skip
 * Vercel deployment, even with a staged guard directory. The decision
 * lives in lib/roadmap-vercel-guard.js; scripts/vercel-ignore-gh-pages.sh is
 * the shell entry point Vercel's "Ignored Build Step" setting would call.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { initRepo } = require('./_temp-repo');
const guard = require('../lib/roadmap-vercel-guard');

const REPO_ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'vercel-ignore-gh-pages.sh');
const ROOT_VERCEL_CONFIG = path.join(REPO_ROOT, 'vercel.json');

/**
 * A fresh temp directory, optionally with a `website` subdirectory.
 * @param {boolean} withWebsite - Whether to create `website` inside it.
 * @returns {string} The directory's path.
 */
function tempRoot(withWebsite) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadmap-vercel-guard-'));
  if (withWebsite) fs.mkdirSync(path.join(dir, 'website'));
  return dir;
}

describe('shouldSkipBuild (#2258)', () => {
  it('skips gh-pages even when the checkout has a website directory', () => {
    assert.equal(guard.shouldSkipBuild({ ref: 'gh-pages', hasWebsiteDir: true }), true);
  });

  it('skips any ref whose checkout has no website directory', () => {
    assert.equal(guard.shouldSkipBuild({ ref: 'main', hasWebsiteDir: false }), true);
    assert.equal(guard.shouldSkipBuild({ ref: 'feat/x', hasWebsiteDir: false }), true);
    assert.equal(guard.shouldSkipBuild({ ref: undefined, hasWebsiteDir: false }), true);
  });

  it('proceeds for main and a feature branch when website exists', () => {
    assert.equal(guard.shouldSkipBuild({ ref: 'main', hasWebsiteDir: true }), false);
    assert.equal(guard.shouldSkipBuild({ ref: 'feat/2258-vercel-guard', hasWebsiteDir: true }), false);
  });

  it('names the ref it checks, so a rename of gh-pages is not silently missed', () => {
    assert.equal(guard.GH_PAGES_REF, 'gh-pages');
    assert.equal(guard.WEBSITE_DIR, 'website');
  });
});

describe('websiteDirExists (#2258)', () => {
  it('is true for a checkout that has a website directory', () => {
    const dir = tempRoot(true);
    assert.equal(guard.websiteDirExists(dir), true);
  });

  it('is false for a checkout with no website directory', () => {
    const dir = tempRoot(false);
    assert.equal(guard.websiteDirExists(dir), false);
  });

  it('is false when the path does not exist at all', () => {
    assert.equal(guard.websiteDirExists(path.join(os.tmpdir(), 'roadmap-vercel-guard-missing-xyz')), false);
  });

  it('is false when website exists but is a file, not a directory', () => {
    const dir = tempRoot(false);
    fs.writeFileSync(path.join(dir, 'website'), 'not a directory');
    assert.equal(guard.websiteDirExists(dir), false);
  });

  it('reads the real repository root when no root is given', () => {
    assert.equal(guard.websiteDirExists(), fs.existsSync(path.join(REPO_ROOT, 'website')));
  });
});

describe('decide (#2258)', () => {
  it('skips for gh-pages regardless of the checkout', () => {
    assert.equal(guard.decide({ VERCEL_GIT_COMMIT_REF: 'gh-pages' }, tempRoot(true)), true);
  });

  it('skips main after retirement, including checkouts with generated files (#4444)', (t) => {
    assert.equal(guard.decide({ VERCEL_GIT_COMMIT_REF: 'main' }, REPO_ROOT), true);
    const root = tempRoot(true);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'website', '.next'));
    fs.writeFileSync(path.join(root, 'website', '.next', 'package.json'), '{}');
    fs.writeFileSync(path.join(root, 'website', 'next-env.d.ts'), '');
    assert.equal(guard.decide({ VERCEL_GIT_COMMIT_REF: 'main' }, root), true);
    fs.writeFileSync(path.join(root, 'website', 'package.json'), '{}');
    assert.equal(guard.decide({ VERCEL_GIT_COMMIT_REF: 'main' }, root), false);
    assert.equal(guard.decide({ VERCEL_GIT_COMMIT_REF: 'gh-pages' }, root), true);
  });

  it('skips when VERCEL_GIT_COMMIT_REF is unset and the checkout has no website', () => {
    assert.equal(guard.decide({}, tempRoot(false)), true);
  });

  // #3116: a `website/` directory alone is not buildable — the orphan
  // `gh-pages` branch can carry one with nothing in it but the staged guard
  // config, which still has no application to build.
  it('skips a non-gh-pages ref whose website directory has no package.json', () => {
    assert.equal(guard.decide({ VERCEL_GIT_COMMIT_REF: 'feat/x' }, tempRoot(true)), true);
  });
});

describe('hasWebsitePackageJson (#3116)', () => {
  it('is true for a checkout whose website directory has a package.json', () => {
    const dir = tempRoot(true);
    fs.writeFileSync(path.join(dir, 'website', 'package.json'), '{}');
    assert.equal(guard.hasWebsitePackageJson(dir), true);
  });

  it('is false for a website directory with no package.json', () => {
    assert.equal(guard.hasWebsitePackageJson(tempRoot(true)), false);
  });

  it('is false when there is no website directory at all', () => {
    assert.equal(guard.hasWebsitePackageJson(tempRoot(false)), false);
  });

  it('reads the real repository root when no root is given', () => {
    assert.equal(guard.hasWebsitePackageJson(), fs.existsSync(path.join(REPO_ROOT, 'website', 'package.json')));
  });
});

describe('stageGhPagesVercelGuard (#3116)', () => {
  it('creates both website/vercel.json and vercel.json with valid JSON and deploymentEnabled.gh-pages === false', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadmap-vercel-guard-stage-'));
    try {
      guard.stageGhPagesVercelGuard(dir);
      for (const relative of ['vercel.json', path.join('website', 'vercel.json')]) {
        const config = JSON.parse(fs.readFileSync(path.join(dir, relative), 'utf8'));
        assert.equal(config.git.deploymentEnabled['gh-pages'], false, relative);
        assert.equal(config.ignoreCommand, 'exit 0', relative);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates the website directory itself when the checkout has none yet', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadmap-vercel-guard-stage-nodir-'));
    try {
      assert.equal(fs.existsSync(path.join(dir, 'website')), false, 'precondition');
      guard.stageGhPagesVercelGuard(dir);
      assert.equal(fs.statSync(path.join(dir, 'website')).isDirectory(), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is deterministic: staging twice overwrites identically rather than failing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadmap-vercel-guard-stage-twice-'));
    try {
      guard.stageGhPagesVercelGuard(dir);
      const first = fs.readFileSync(path.join(dir, 'vercel.json'), 'utf8');
      guard.stageGhPagesVercelGuard(dir);
      const second = fs.readFileSync(path.join(dir, 'vercel.json'), 'utf8');
      assert.equal(second, first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('formatGhPagesCommitMessage (#3116)', () => {
  it('always includes [skip ci] and [vercel skip]', () => {
    const message = guard.formatGhPagesCommitMessage('publish roadmap');
    assert.match(message, /\[skip ci\]/);
    assert.match(message, /\[vercel skip\]/);
    assert.match(message, /^publish roadmap/);
  });
});

describe('retired website checkout (#4444)', () => {
  it('keeps private and generated residue ignored while new source remains visible', (t) => {
    const root = tempRoot(false);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
    initRepo(root, [], { env });
    fs.copyFileSync(path.join(REPO_ROOT, '.gitignore'), path.join(root, '.gitignore'));
    const ignored = [
      '.env.local', '.env.example', '.vercel/project.json', '.next/cache/file', 'next-env.d.ts',
      'node_modules/pkg/index.js', 'out/index.html', 'build/app.js', 'coverage/index.html',
      '.pnp.cjs', '.yarn/cache/pkg.zip', 'local.pem', 'npm-debug.log.1', 'app.tsbuildinfo'
    ].map((file) => 'website/' + file);
    const visible = ['website/package.json', 'website/src/app/page.tsx', 'website/vercel.json',
      'website/README.md', 'docs/website/next-env.d.ts', '.env.example'];
    const result = execFileSync('git', ['check-ignore', '--no-index', '--', ...ignored, ...visible],
      { cwd: root, env, encoding: 'utf8' });
    assert.deepEqual(result.trim().split('\n'), ignored);
  });
});

describe('Vercel repository wiring (#2258)', () => {
  /** Read the retained root settings inside each test. */
  function readConfig() {
    return JSON.parse(fs.readFileSync(ROOT_VERCEL_CONFIG, 'utf8'));
  }

  it('disables gh-pages deployments at the repository root', () => {
    const config = readConfig();
    assert.equal(config.$schema, 'https://openapi.vercel.sh/vercel.json');
    assert.equal(config.git.deploymentEnabled['gh-pages'], false);
  });

  it('runs the guard before a root build', () => {
    assert.equal(readConfig().ignoreCommand, 'bash scripts/vercel-ignore-gh-pages.sh');
  });

  it('preserves legacy flat sprint-report paths', () => {
    assert.deepEqual(readConfig().redirects, [{
      source: '/sprint-:version.html',
      destination: '/reports/:version/',
      permanent: true
    }]);
  });
});

describe('static roadmap and report export contract (#2258)', () => {
  it('names stable public routes below the Next.js public directory', () => {
    assert.deepEqual(
      guard.STATIC_EXPORT_TARGETS.map(({ relativePath, publicPath }) => ({ relativePath, publicPath })),
      [
        { relativePath: 'public/roadmap/index.html', publicPath: '/roadmap/' },
        {
          relativePath: 'public/roadmap/roadmap-sync-status.json',
          publicPath: '/roadmap/roadmap-sync-status.json'
        },
        { relativePath: 'public/reports/index.html', publicPath: '/reports/' }
      ]
    );
  });

  it('reports a complete staged export, including requested release reports', (t) => {
    const website = fs.mkdtempSync(path.join(os.tmpdir(), 'roadmap-vercel-export-'));
    t.after(() => fs.rmSync(website, { recursive: true, force: true }));
    const files = [
      'public/roadmap/index.html',
      'public/roadmap/roadmap-sync-status.json',
      'public/reports/index.html',
      'public/reports/v5.73.0/index.html'
    ];
    for (const file of files) {
      const target = path.join(website, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.endsWith('.json') ? '{}' : '<!doctype html>');
    }

    const result = guard.inspectStaticExport(website, { reportVersions: ['v5.73.0'] });
    assert.equal(result.ready, true);
    assert.equal(result.missing.length, 0);
    assert.equal(result.present.length, 4);
    assert.equal(result.present.at(-1).publicPath, '/reports/v5.73.0/');
  });

  it('fails closed with the exact missing export targets', (t) => {
    const website = fs.mkdtempSync(path.join(os.tmpdir(), 'roadmap-vercel-export-'));
    t.after(() => fs.rmSync(website, { recursive: true, force: true }));
    fs.mkdirSync(path.join(website, 'public', 'roadmap'), { recursive: true });
    fs.writeFileSync(path.join(website, 'public', 'roadmap', 'index.html'), '<!doctype html>');

    const result = guard.inspectStaticExport(website);
    assert.equal(result.ready, false);
    assert.deepEqual(
      result.missing.map(({ relativePath }) => relativePath),
      ['public/roadmap/roadmap-sync-status.json', 'public/reports/index.html']
    );
  });

  it('rejects report versions that could escape the public reports directory', () => {
    assert.throws(
      () => guard.inspectStaticExport(path.join(REPO_ROOT, 'website'), { reportVersions: ['../secrets'] }),
      /invalid report version/
    );
  });
});

describe('scripts/vercel-ignore-gh-pages.sh (#2258)', () => {
  it('is executable', () => {
    const mode = fs.statSync(SCRIPT).mode;
    assert.ok(mode & 0o100, 'owner-executable bit is set');
  });

  it('exits 0 and says it is skipping, for gh-pages', () => {
    const out = execFileSync(SCRIPT, [], { env: { ...process.env, VERCEL_GIT_COMMIT_REF: 'gh-pages' }, encoding: 'utf8' });
    assert.match(out, /skipping build \(ref=gh-pages\)/);
  });

  it('skips the retired main checkout (#4444)', () => {
    const out = execFileSync(SCRIPT, [], { env: { ...process.env, VERCEL_GIT_COMMIT_REF: 'main' }, encoding: 'utf8' });
    assert.match(out, /skipping build \(ref=main\)/);
  });

  it('still proceeds on main with a package in the legacy build root', (t) => {
    const root = tempRoot(true);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const script = path.join(root, 'scripts', path.basename(SCRIPT));
    fs.mkdirSync(path.dirname(script));
    fs.mkdirSync(path.join(root, 'lib'));
    fs.copyFileSync(SCRIPT, script);
    fs.copyFileSync(require.resolve('../lib/roadmap-vercel-guard'), path.join(root, 'lib', 'roadmap-vercel-guard.js'));
    fs.writeFileSync(path.join(root, 'website', 'package.json'), '{}');
    assert.throws(
      () => execFileSync(script, [], { env: { ...process.env, VERCEL_GIT_COMMIT_REF: 'main' }, encoding: 'utf8' }),
      (err) => {
        assert.equal(err.status, 1);
        assert.match(err.stdout, /proceeding with build \(ref=main\)/);
        return true;
      }
    );
  });
});
