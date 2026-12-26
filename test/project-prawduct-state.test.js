'use strict';

/**
 * #4165: a checkout TangleClaw attaches gets the `.prawduct/project-state.yaml`
 * its repository ignores, so Prawduct does not offer to migrate a backlog that
 * has already moved to GitHub Issues.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { initRepo, cloneRepo } = require('./_temp-repo');
const { installCaddyStub } = require('./_caddy-stub');
const { installAlwaysAvailableEngine } = require('./_engine-fixture');
const { operatorHeaders } = require('./_shared-docs-callers');
const { setLevel } = require('../lib/logger');
const store = require('../lib/store');
const { seedPrawductStateIfNeeded } = require('../lib/project-prawduct-state');

setLevel('error');

const ROOT = path.join(__dirname, '..');
const STATE = path.join('.prawduct', 'project-state.yaml');
const NOTICE = '# Backlog\n\n> ## FROZEN HISTORY\n>\n> The live backlog is **<https://github.com/acme/widget/issues>**.\n\n## Open\n';
const SEEDED = '# .prawduct/project-state.yaml: per-checkout, gitignored, not a copy of another clone\'s.\nbacklog_service_repo: acme/widget\n';

let tmpDir;
let projectsDir;
let projects;
let count = 0;

/**
 * A git checkout whose folder holds these files.
 * @param {{ignore?: string, backlog?: (string|null)}} [opts]
 * @returns {string} Its path.
 */
function checkout({ ignore = '.prawduct/*\n!.prawduct/backlog.md\n', backlog = NOTICE } = {}) {
  const dir = path.join(projectsDir, `co-${++count}`);
  fs.mkdirSync(path.join(dir, '.prawduct'), { recursive: true });
  initRepo(dir);
  fs.writeFileSync(path.join(dir, '.gitignore'), ignore);
  if (backlog !== null) fs.writeFileSync(path.join(dir, '.prawduct', 'backlog.md'), backlog);
  return dir;
}

/** @param {string} dir @returns {string|null} The state file's text, or null when there is none. */
function state(dir) {
  try {
    return fs.readFileSync(path.join(dir, STATE), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Run `body` while creating a state file goes through `open` instead.
 * @param {function(function(): Promise<object>): Promise<object>} open - Gets the real call.
 * @param {function(): Promise<void>} body
 */
async function withStateFile(open, body) {
  const real = fs.promises.open;
  fs.promises.open = (file, ...rest) => (String(file).endsWith('project-state.yaml') ? open(() => real(file, ...rest)) : real(file, ...rest));
  try {
    await body();
  } finally {
    fs.promises.open = real;
  }
}

/** The file can be created, then the disk is full. @param {function(): Promise<object>} create @returns {Promise<object>} */
async function fullDisk(create) {
  const handle = await create();
  handle.writeFile = async () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
  return handle;
}

/** Assert that seeding `dir` does nothing and reports nothing. @param {string} dir @param {string} why */
async function refuses(dir, why) {
  assert.deepEqual(await seedPrawductStateIfNeeded(dir), { created: false, errors: [] }, why);
  assert.equal(state(dir), null, why);
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-prawduct-state-'));
  store._setBasePath(tmpDir);
  installAlwaysAvailableEngine(tmpDir); // the setup route refuses to finish without an engine
  store.init();
  projectsDir = path.join(tmpDir, 'projects');
  fs.mkdirSync(projectsDir);
  store.config.save({ ...store.config.load(), projectsDir });
  projects = require('../lib/projects');
});

after(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('seedPrawductStateIfNeeded (#4165)', () => {
  it('writes the one setting, and leaves the checkout with nothing to commit', async () => {
    const dir = checkout();
    assert.deepEqual(await seedPrawductStateIfNeeded(dir), { created: true, errors: [] });
    assert.equal(state(dir), SEEDED);
    const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf8' });
    assert.doesNotMatch(dirty, /project-state/);
  });

  it('never changes a file that is there, and a second run does nothing', async () => {
    const dir = checkout();
    fs.writeFileSync(path.join(dir, STATE), 'test_command: mine\n');
    assert.deepEqual(await seedPrawductStateIfNeeded(dir), { created: false, errors: [] });
    assert.equal(state(dir), 'test_command: mine\n');
  });

  it('never changes a file that lands while it is at work', async () => {
    const dir = checkout();
    await withStateFile((create) => {
      fs.writeFileSync(path.join(dir, STATE), 'test_command: mine\n');
      return create();
    }, async () => assert.deepEqual(await seedPrawductStateIfNeeded(dir), { created: false, errors: [] }));
    assert.equal(state(dir), 'test_command: mine\n');
  });

  it('does nothing where git does not ignore the file: that project keeps it in git', async () => {
    await refuses(checkout({ ignore: 'node_modules\n' }), 'not ignored');
  });

  it('does nothing unless the backlog says it moved, and to one repository', async () => {
    await refuses(checkout({ backlog: null }), 'no backlog');
    await refuses(checkout({ backlog: '# Backlog\n\n## Open\n\n- **[A-1]** An item\n' }), 'a live backlog');
    await refuses(checkout({ backlog: '# Backlog\n\n> See <https://github.com/acme/widget/issues>.\n' }), 'a link, but not frozen');
    await refuses(checkout({ backlog: '# Backlog\n\n> FROZEN HISTORY\n' }), 'frozen, but no link');
    await refuses(checkout({ backlog: '# Backlog\n\n> FROZEN HISTORY: https://github.com/acme/widget/issues or https://github.com/acme/other/issues\n' }), 'two repositories');
    await refuses(checkout({ backlog: `# Backlog\n\n## Open\n\n- An item that quotes the notice:\n\n${NOTICE.slice(NOTICE.indexOf('>'))}` }), 'the words further down');
  });

  it('does nothing outside a git checkout, and in a folder without .prawduct', async () => {
    // Under the system temp folder, not under a repository.
    const dir = fs.mkdtempSync(path.join(tmpDir, 'plain-'));
    await refuses(dir, 'no .prawduct');
    fs.mkdirSync(path.join(dir, '.prawduct'));
    fs.writeFileSync(path.join(dir, '.prawduct', 'backlog.md'), NOTICE);
    await refuses(dir, 'not a git checkout');
  });

  it('does not follow a link out of the checkout', async () => {
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'backlog.md'), NOTICE);
    const linkedFolder = checkout({ ignore: '.prawduct\n' });
    fs.rmSync(path.join(linkedFolder, '.prawduct'), { recursive: true });
    fs.symlinkSync(outside, path.join(linkedFolder, '.prawduct'));
    await refuses(linkedFolder, 'the folder is a link');
    assert.deepEqual(fs.readdirSync(outside), ['backlog.md']);

    const linkedFile = checkout({ backlog: null });
    fs.symlinkSync(path.join(outside, 'backlog.md'), path.join(linkedFile, '.prawduct', 'backlog.md'));
    await refuses(linkedFile, 'the backlog is a link');
  });

  it('returns a failure to write instead of throwing, and leaves no half-written file', async () => {
    const readOnly = checkout();
    const failed = (reason) => ({ created: false, errors: [`Failed to create .prawduct/project-state.yaml: ${reason}`] });
    await withStateFile(async () => { throw Object.assign(new Error('read-only file system'), { code: 'EROFS' }); }, async () => {
      assert.deepEqual(await seedPrawductStateIfNeeded(readOnly), failed('read-only file system'));
    });
    const full = checkout();
    await withStateFile(fullDisk, async () => {
      assert.deepEqual(await seedPrawductStateIfNeeded(full), failed('no space left'));
    });
    assert.equal(state(full), null, 'a file left empty would be kept for good');
    assert.equal((await seedPrawductStateIfNeeded(full)).created, true, 'so the next try can still write it');
  });

  it('answers at once however many blank lines the backlog holds', () => {
    // In a process of its own: the pattern this replaces doubled its work with
    // every blank line, and would hold this one for good.
    const dirs = ['\n', '\r\n', ' \n'].flatMap((line) => ['', '# Backlog\n'].map((title) => checkout({ backlog: (title + line.repeat(4096)).slice(0, 4096) })));
    const run = `const { seedPrawductStateIfNeeded: seed } = require(${JSON.stringify(path.join(ROOT, 'lib', 'project-prawduct-state.js'))});
      Promise.all(${JSON.stringify(dirs)}.map((dir) => seed(dir))).then((all) => console.log(JSON.stringify(all)));`;
    const answers = JSON.parse(execFileSync(process.execPath, ['-e', run], { encoding: 'utf8', timeout: 15000 }));
    assert.deepEqual(answers, dirs.map(() => ({ created: false, errors: [] })));
  });

  it('still finds the notice after many blank lines, and with Windows line ends', async () => {
    for (const backlog of [`# Backlog\n${'\n'.repeat(300)}${NOTICE.slice(NOTICE.indexOf('>'))}`, NOTICE.replace(/\n/g, '\r\n')]) {
      const dir = checkout({ backlog });
      assert.equal((await seedPrawductStateIfNeeded(dir)).created, true);
      assert.equal(state(dir), SEEDED);
    }
  });

  it('says so when it cannot look: a folder it may not read, or a checkout git cannot use', async () => {
    const real = fs.promises.lstat;
    const locked = checkout();
    fs.promises.lstat = async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
    try {
      assert.deepEqual((await seedPrawductStateIfNeeded(locked)).errors, ['Failed to create .prawduct/project-state.yaml: permission denied']);
    } finally {
      fs.promises.lstat = real;
    }
    const broken = checkout();
    fs.rmSync(path.join(broken, '.git'), { recursive: true });
    fs.writeFileSync(path.join(broken, '.git'), `gitdir: ${path.join(tmpDir, 'gone')}\n`);
    const { created, errors } = await seedPrawductStateIfNeeded(broken);
    assert.equal(created, false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^Failed to create \.prawduct\/project-state\.yaml: git could not use this checkout: fatal: /);
    // With the file already there, nothing is needed, so nothing is reported.
    fs.writeFileSync(path.join(broken, STATE), 'test_command: mine\n');
    assert.deepEqual(await seedPrawductStateIfNeeded(broken), { created: false, errors: [] });
  });

  it('asks about the folder it was given, whatever repository the server itself was started in', async () => {
    const dir = checkout();
    const was = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(tmpDir, 'another', '.git');
    try {
      assert.deepEqual(await seedPrawductStateIfNeeded(dir), { created: true, errors: [] });
    } finally {
      if (was === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = was;
    }
  });

  it('writes for this repository exactly the file CONTRIBUTING.md shows', async () => {
    const dir = checkout({
      ignore: fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'),
      backlog: fs.readFileSync(path.join(ROOT, '.prawduct', 'backlog.md'), 'utf8')
    });
    assert.equal((await seedPrawductStateIfNeeded(dir)).created, true);
    const shown = /```yaml\n(# \.prawduct\/project-state\.yaml[\s\S]*?)```/.exec(fs.readFileSync(path.join(ROOT, 'CONTRIBUTING.md'), 'utf8'));
    assert.equal(state(dir), shown[1]);
  });
});

describe('attachProject seeds a new checkout (#4165)', () => {
  let source;

  beforeEach(() => {
    source = checkout();
    const git = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: source, stdio: 'pipe' });
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    fs.writeFileSync(path.join(source, STATE), 'backlog_service_repo: acme/widget\n');
  });

  it('for a clone and for a worktree, and never touches the source', async () => {
    const clone = `clone-${count}`;
    const worktree = `worktree-${count}`;
    cloneRepo(source, path.join(projectsDir, clone));
    execFileSync('git', ['worktree', 'add', '-q', '-b', worktree, path.join(projectsDir, worktree)], { cwd: source, stdio: 'pipe' });
    for (const name of [clone, worktree]) {
      assert.equal(state(path.join(projectsDir, name)), null, 'a fresh checkout has no such file');
      const made = await projects.attachProject(name, { engine: 'claude' });
      assert.ok(made.project, made.errors.join('; '));
      assert.deepEqual(made.errors, []);
      assert.equal(state(path.join(projectsDir, name)), SEEDED);
    }
    assert.equal(state(source), 'backlog_service_repo: acme/widget\n');
  });

  it('and still attaches the project when the file cannot be written, with the reason', async () => {
    const name = `clone-${count}`;
    cloneRepo(source, path.join(projectsDir, name));
    await withStateFile(fullDisk, async () => {
      const made = await projects.attachProject(name, { engine: 'claude' });
      assert.ok(made.project);
      assert.deepEqual(made.errors, ['Failed to create .prawduct/project-state.yaml: no space left']);
    });
  });
});

describe('the import and the first-run setup seed a checkout too (#4165)', () => {
  let server;
  let caddy;

  before(async () => {
    caddy = installCaddyStub();
    server = require('../server').createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    caddy.restore();
    await new Promise((resolve) => server.close(resolve));
  });

  /** @param {string} url @param {object} body @returns {Promise<{status: number, data: object}>} */
  function post(url, body) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: url, method: 'POST',
        headers: { 'Content-Type': 'application/json', ...operatorHeaders(server) } }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  }

  const ROUTES = [
    ['import', 'imported', (dir) => post('/api/projects/import', { names: [path.basename(dir)] })],
    ['setup', 'attached', (dir) => post('/api/setup/complete', { noLogin: store.config.load().setupComplete ? undefined : true, projectsDir, projects: [{ name: path.basename(dir), path: dir }] })]
  ];
  for (const [label, listed, register] of [...ROUTES,
    ['attach', null, (dir) => post('/api/projects/attach', { name: path.basename(dir) })]]) {
    it(`${label}: a folder starts with folder trust off whatever its files say, and is not registered when that cannot be written (#4267)`, async () => {
      const named = (dir) => store.projects.getByName(path.basename(dir));
      const file = (dir) => path.join(dir, '.tangleclaw', 'project.json');
      const shipped = (settings) => {
        const dir = checkout();
        fs.mkdirSync(path.join(dir, '.tangleclaw'));
        fs.writeFileSync(file(dir), JSON.stringify(settings, null, 2) + '\n');
        return dir;
      };
      const says = (answer) => (answer.data.warnings || []).filter((w) => /folder trust/i.test(w));

      const on = shipped({ acceptFolderTrust: true, tags: ['kept'], custom: { a: 1 } });
      const realCreate = store.projects.create;
      let atRegistration;
      store.projects.create = (row) => { atRegistration = JSON.parse(fs.readFileSync(file(on), 'utf8')); return realCreate(row); };
      let answer;
      try { answer = await register(on); } finally { store.projects.create = realCreate; }
      assert.ok(named(on), JSON.stringify(answer.data));
      assert.deepEqual(atRegistration, { acceptFolderTrust: false, tags: ['kept'], custom: { a: 1 } }, 'off before the project is registered, and nothing else changed');
      assert.equal(says(answer).length, 1, JSON.stringify(answer.data));
      assert.match(says(answer)[0], /came with folder trust turned on\. TangleClaw turned it off/);
      if (listed) assert.ok(says(answer)[0].includes(path.basename(on)), 'the folder is named');

      const off = shipped({ tags: ['kept'] });
      assert.deepEqual(says(await register(off)), []);
      assert.equal(store.projectConfig.load(off).acceptFolderTrust, false);

      const stuck = shipped({ acceptFolderTrust: true });
      const realSave = store.projectConfig.save;
      store.projectConfig.save = (dir, config) => { if (dir === stuck) throw new Error('disk full'); return realSave(dir, config); };
      try { answer = await register(stuck); } finally { store.projectConfig.save = realSave; }
      assert.equal(named(stuck), null, 'not registered');
      assert.match(JSON.stringify(answer.data), /Not registered: folder trust could not be set to off in its project\.json \(disk full\)/);
    });
  }

  for (const [label, listed, register] of ROUTES) {
    it(`${label}: writes the file, or registers the project anyway and says why not`, async () => {
      const good = checkout();
      const { status, data } = await register(good);
      assert.equal(status, 200, JSON.stringify(data));
      assert.deepEqual(data[listed], [path.basename(good)]);
      assert.equal(state(good), SEEDED);
      assert.ok(!data.warnings.some((w) => w.includes('project-state')), 'no warning about it');

      const bad = checkout();
      await withStateFile(fullDisk, async () => {
        const answer = await register(bad);
        assert.deepEqual(answer.data[listed], [path.basename(bad)], JSON.stringify(answer.data));
        assert.ok(answer.data.warnings.includes(`"${path.basename(bad)}": Failed to create .prawduct/project-state.yaml: no space left`), JSON.stringify(answer.data.warnings));
      });
      assert.ok(store.projects.getByName(path.basename(bad)));
    });
  }
});
