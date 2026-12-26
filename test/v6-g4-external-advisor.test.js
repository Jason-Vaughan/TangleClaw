'use strict';

/*
 * v6 (#3003, V6-33 / G4, Car V62-W1-B): the hardened external project
 * advisor (`lib/v6/g4-external-advisor.js`). Medium tier: the cap ledger
 * opens an in-memory `node:sqlite` database; file cases use temp dirs.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const {
  DEFAULT_ADVISOR_ROOT, SLUG_PATTERN, DEFAULT_MAX_FILE_BYTES, DEFAULT_LIMITS, INTERNAL_SCOPE_FIELDS, AdvisorError,
  ensureSchema, readRepoFile, resolveRepoRoot, resolveWorkspace, pinWorkspace, verifyWorkspace, createAdvisorLedger, advise
} = require('../lib/v6/g4-external-advisor');
// The namespace handle, for the one test that must read the live getter
// rather than the snapshot the destructuring above took when this file loaded.
const advisor = require('../lib/v6/g4-external-advisor');
const tangleclawHome = require('../lib/tangleclaw-home');

/**
 * Assert `fn` throws an AdvisorError with `code`.
 * @param {Function} fn
 * @param {string} code
 */
function throwsCode(fn, code) {
  assert.throws(fn, (err) => err instanceof AdvisorError && err.code === code, code);
}

let tmp;
let repo;
let outside;
let protectedRoot;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v6-g4-')));
  repo = path.join(tmp, 'external-repo');
  outside = path.join(tmp, 'outside');
  protectedRoot = path.join(tmp, 'tc-projects');
  for (const d of [repo, path.join(repo, 'src'), outside, protectedRoot, path.join(protectedRoot, 'internal')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello advisor\n');
  fs.writeFileSync(path.join(repo, 'src', 'config.js'), 'module.exports = { password: "hunter2 two words" };\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE SECRET');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Read `rel` from the test repo with the test's protected root. */
const read = (rel, extra = {}) => readRepoFile({ repoRoot: repo, relativePath: rel, protectedRoots: [protectedRoot], ...extra });

describe('constants', () => {
  it('defaults the advisor root under TangleClaw\'s base directory and publishes its caps', () => {
    // #3944: derived from lib/tangleclaw-home.js#baseDir(), never from the
    // home directory directly; the destructured value and baseDir() are read
    // under the same environment, so this holds with or without an override.
    assert.equal(DEFAULT_ADVISOR_ROOT, path.join(tangleclawHome.baseDir(), 'advisor'));
    assert.equal(DEFAULT_MAX_FILE_BYTES, 256 * 1024);
    assert.deepEqual({ ...DEFAULT_LIMITS }, { maxRequests: 30, windowMs: 60000, dailyTokens: 200000, dailyUsd: 5 });
    assert.ok(SLUG_PATTERN.test('acme-repo') && !SLUG_PATTERN.test('Acme'));
    assert.ok(INTERNAL_SCOPE_FIELDS.includes('projectId') && INTERNAL_SCOPE_FIELDS.includes('medusaWorkspaceId'));
  });
});

describe('#3944: the default advisor root follows TANGLECLAW_HOME, read live through the export', () => {
  it('the getter, pinWorkspace and resolveWorkspace with no root all land under <TANGLECLAW_HOME>/advisor', () => {
    // The override is set BEFORE any default-root create: on a main without
    // #3946 that is the only thing keeping this test out of the real
    // ~/.tangleclaw/advisor. Medium tier: nothing is spawned.
    const saved = process.env.TANGLECLAW_HOME;
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v6-g4-home-')));
    process.env.TANGLECLAW_HOME = home;
    try {
      const expected = path.join(home, 'advisor');
      // The namespace read, never the destructured binding: that was a
      // snapshot taken when this file loaded, and would not move.
      assert.equal(advisor.DEFAULT_ADVISOR_ROOT, expected);
      const handle = advisor.pinWorkspace({ tenantId: 'acme', repoSlug: 'widget', create: true });
      assert.equal(handle.path, path.join(expected, 'acme', 'widget'));
      assert.ok(handle.exists && fs.statSync(handle.path).isDirectory(), 'created under the overridden base');
      assert.equal(advisor.resolveWorkspace({ tenantId: 'acme', repoSlug: 'widget' }), handle.path);
      assert.equal(advisor.resolveWorkspace({ tenantId: 'acme', repoSlug: 'gadget', create: true }), path.join(expected, 'acme', 'gadget'));
      assert.ok(fs.statSync(path.join(expected, 'acme', 'gadget')).isDirectory(), 'resolveWorkspace created under the overridden base too');
    } finally {
      if (saved === undefined) delete process.env.TANGLECLAW_HOME;
      else process.env.TANGLECLAW_HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('readRepoFile — read-only, contained, scrubbed', () => {
  it('reads a file and returns scrubbed text with the raw digest', () => {
    const out = read('src/config.js');
    assert.equal(out.relativePath, 'src/config.js');
    assert.match(out.text, /password: "\[REDACTED\]"/);
    assert.ok(!out.text.includes('hunter2'));
    assert.match(out.sha256, /^[0-9a-f]{64}$/);
  });

  it('canonicalizes . and empty segments', () => {
    assert.equal(read('./src//./config.js').relativePath, 'src/config.js');
  });

  it('refuses absolute, backslashed, NUL, traversal and empty paths', () => {
    for (const rel of ['/etc/passwd', 'src\\config.js', 'src/\0x', '../outside/secret.txt', 'src/../../outside/secret.txt', '', '.', './']) {
      throwsCode(() => read(rel), 'PATH_DENIED');
    }
  });

  it('refuses a symlinked file, a symlinked directory on the path, and a dangling link', () => {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(repo, 'link.txt'));
    fs.symlinkSync(outside, path.join(repo, 'linkdir'));
    fs.symlinkSync(path.join(tmp, 'nowhere'), path.join(repo, 'dangling'));
    throwsCode(() => read('link.txt'), 'SYMLINK_DENIED');
    throwsCode(() => read('linkdir/secret.txt'), 'SYMLINK_DENIED');
    throwsCode(() => read('dangling'), 'SYMLINK_DENIED');
  });

  it('refuses a missing file, a directory, an oversized file and a binary file', () => {
    throwsCode(() => read('nope.md'), 'NOT_FOUND');
    throwsCode(() => read('src'), 'NOT_A_FILE');
    fs.writeFileSync(path.join(repo, 'big.txt'), 'x'.repeat(2048));
    throwsCode(() => read('big.txt', { maxBytes: 1024 }), 'FILE_TOO_LARGE');
    fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0x50, 0x4b, 0x00, 0x01]));
    throwsCode(() => read('bin.dat'), 'BINARY_DENIED');
  });

  it('never writes to the target: the tree is byte-identical after reads', () => {
    const snapshot = () => fs.readdirSync(repo, { recursive: true }).sort().map((f) => {
      const p = path.join(repo, f);
      const st = fs.statSync(p);
      return `${f}:${st.isFile() ? fs.readFileSync(p, 'utf8') : 'dir'}:${st.mtimeMs}`;
    });
    const before = snapshot();
    read('README.md');
    read('src/config.js');
    assert.deepEqual(snapshot(), before);
  });

  it('a file swapped for a symlink between check and open is refused', () => {
    const target = path.join(repo, 'README.md');
    const realOpen = fs.openSync;
    let swapped = false;
    fs.openSync = function swapThenOpen(p, ...rest) {
      if (!swapped && p === target) {
        swapped = true;
        fs.rmSync(target);
        fs.symlinkSync(path.join(outside, 'secret.txt'), target);
      }
      return realOpen.call(fs, p, ...rest);
    };
    try {
      throwsCode(() => read('README.md'), 'SYMLINK_DENIED');
    } finally {
      fs.openSync = realOpen;
    }
  });

  it('a file replaced by a different file between check and open is refused', () => {
    // Deterministic: a sibling written beforehand is renamed over the
    // target, so the original inode is still live when the replacement's is
    // allocated — no reliance on the filesystem reusing (or not reusing) an
    // inode number. Same size, so only identity can tell them apart.
    const target = path.join(repo, 'README.md');
    const sibling = path.join(repo, '.replacement');
    fs.writeFileSync(sibling, 'HELLO ADVISOR\n');
    const realOpen = fs.openSync;
    let swapped = false;
    fs.openSync = function replaceThenOpen(p, ...rest) {
      if (!swapped && p === target) {
        swapped = true;
        fs.renameSync(sibling, target);
      }
      return realOpen.call(fs, p, ...rest);
    };
    try {
      throwsCode(() => read('README.md'), 'FILE_CHANGED');
    } finally {
      fs.openSync = realOpen;
    }
  });

  it('inode reuse cannot pass the identity check: same dev and ino, different file', () => {
    // Simulates what Linux did in CI run 43131139450: the replacement got
    // the old inode number. lstat reports the original; fstat is made to
    // report the same dev/ino with the replacement's other fields.
    const target = path.join(repo, 'README.md');
    const realFstat = fs.fstatSync;
    const original = fs.lstatSync(target, { bigint: true });
    fs.fstatSync = function reusedInode(fd, opts) {
      const st = realFstat.call(fs, fd, opts);
      if (!opts || !opts.bigint) return st;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        dev: original.dev, ino: original.ino, size: original.size, ctimeNs: original.ctimeNs + 1n
      });
    };
    try {
      throwsCode(() => read('README.md'), 'FILE_CHANGED');
    } finally {
      fs.fstatSync = realFstat;
    }
  });

  it('a file rewritten in place with the same size between check and open is refused', () => {
    const target = path.join(repo, 'README.md');
    const realOpen = fs.openSync;
    let rewritten = false;
    fs.openSync = function rewriteThenOpen(p, ...rest) {
      if (!rewritten && p === target) {
        rewritten = true;
        const later = new Date(Date.now() + 5000);
        fs.writeFileSync(target, 'HELLO ADVISOR\n');
        fs.utimesSync(target, later, later);
      }
      return realOpen.call(fs, p, ...rest);
    };
    try {
      throwsCode(() => read('README.md'), 'FILE_CHANGED');
    } finally {
      fs.openSync = realOpen;
    }
  });
});

describe('readRepoFile — credential files are not read', () => {
  /** Write `text` at `rel` in the test repo, creating its directories. */
  const put = (rel, text = 'plain text\n') => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };

  const DENIED = ['.env', '.env.local', '.env.example', '.envrc', 'prod.env', 'id_rsa', 'id_ed25519', 'id_ecdsa_sk', 'id_rsa.bak', 'server.pem', 'server.key', 'store.p12',
    'store.pfx', 'store.jks', 'app.keystore', 'login.ppk', 'vault.kdbx', '.npmrc', '.netrc', '.pypirc', '.pgpass', '.git-credentials', '.htpasswd', 'main.tfvars',
    'main.tfvars.json', 'credentials', 'credentials.json', '.ssh/config', '.gnupg/ring.txt', '.aws/config', '.kube/config', '.docker/config.json', 'deep/er/.env',
    '.git/config', 'sub/.git', '.secrets', '.secrets/note.txt', '.vault-token', 'kubeconfig', 'prod.kubeconfig', 'AuthKey_1.p8', 'service-account.json', 'my_service_account-prod.json', 'serviceAccount.json',
    'secrets.yml', 'secret.yaml', 'secrets.json', 'secrets.toml', 'app-secrets.yml', 'terraform.tfstate', 'terraform.tfstate.backup', 'terraform.tfstate.1700000000.backup'];

  it('refuses each name, in any case, whether the file exists or not', () => {
    for (const rel of DENIED) {
      for (const asked of [rel, rel.toUpperCase(), `./src/${rel}`]) throwsCode(() => read(asked), 'PATH_DENIED');
      put(rel);
      for (const asked of [rel, rel.toUpperCase()]) throwsCode(() => read(asked), 'PATH_DENIED');
      fs.rmSync(path.join(repo, rel));
    }
  });

  it('refuses letters a disk may take for the plain ones', () => {
    for (const asked of ['.\u017fsh/config', 'server.\u212aey', '\uff0eenv']) throwsCode(() => read(asked), 'PATH_DENIED');
  });

  it('reads files whose names only resemble these', () => {
    for (const rel of ['environment.md', 'src/env.js', 'id_rsa.pub', 'keys.md', 'credentials.md', 'docs/ssh/config', 'pem.txt', '.gitignore', '.gitmodules', '.github/a.yml', 'docs/secrets.md',
      'src/secrets.js', 'nonsecrets.json', 'service-account.md', 'tfstate.md', 'kubeconfig.md']) {
      put(rel);
      assert.equal(read(rel).text, 'plain text\n', rel);
    }
  });

  it('refuses a plainly named link to such a file, and a link to its directory', () => {
    put('.env');
    put('.ssh/config');
    fs.symlinkSync(path.join(repo, '.env'), path.join(repo, 'notes.txt'));
    fs.symlinkSync(path.join(repo, '.ssh'), path.join(repo, 'notes'));
    throwsCode(() => read('notes.txt'), 'SYMLINK_DENIED');
    throwsCode(() => read('notes/config'), 'SYMLINK_DENIED');
    fs.linkSync(path.join(repo, '.env'), path.join(repo, 'copy.txt'));
    throwsCode(() => read('copy.txt'), 'HARDLINK_DENIED');
  });

  /**
   * Read README.md while the third look at it — the one that checks its name
   * on disk — is answered by `answer`.
   * @param {(real: Function, args: any[]) => any} answer
   * @returns {object}
   */
  function readWithNameCheck(answer) {
    const target = path.join(repo, 'README.md');
    const realOpen = fs.openSync;
    const realLstat = fs.lstatSync;
    let opened = false;
    fs.openSync = (...args) => { opened = true; return realOpen.apply(fs, args); };
    fs.lstatSync = (...args) => (opened && args[1] && args[1].bigint && args[0] === target ? answer(realLstat, args) : realLstat.apply(fs, args));
    try {
      return read('README.md');
    } finally {
      fs.openSync = realOpen;
      fs.lstatSync = realLstat;
    }
  }

  it('refuses when the name on disk cannot be read, or leads to another file', () => {
    let asked = 0;
    assert.equal(readWithNameCheck((real, args) => { asked++; return real.apply(fs, args); }).text, 'hello advisor\n');
    assert.equal(asked, 1, 'the name on disk is looked up once');
    throwsCode(() => readWithNameCheck(() => { throw new Error('gone'); }), 'FILE_CHANGED');
    throwsCode(() => readWithNameCheck((real) => real.call(fs, path.join(repo, 'src', 'config.js'), { bigint: true })), 'FILE_CHANGED');
  });

  it('judges the name the disk has, not only the one that was asked for', () => {
    // A disk may open `.env` for a name that does not look like it. Here the
    // file gets that name just before the disk is asked what it is called.
    const target = path.join(repo, 'README.md');
    const file = require.resolve('../lib/v6/g4-external-advisor');
    const cached = require.cache[file];
    const realNative = fs.realpathSync.native;
    let asked = 0;
    fs.realpathSync.native = (p, ...rest) => {
      if (p !== target) return realNative(p, ...rest);
      asked++;
      fs.renameSync(target, path.join(repo, '.env'));
      return realNative(path.join(repo, '.env'), ...rest);
    };
    delete require.cache[file];
    try {
      const { readRepoFile: readAgain } = require('../lib/v6/g4-external-advisor');
      assert.throws(() => readAgain({ repoRoot: repo, relativePath: 'README.md', protectedRoots: [protectedRoot] }), (err) => err.code === 'PATH_DENIED');
      assert.equal(asked, 1);
    } finally {
      fs.realpathSync.native = realNative;
      require.cache[file] = cached;
    }
  });

  it('a refused read spends nothing and returns only its code', () => {
    put('.env', 'A=1\n');
    const ledger = createAdvisorLedger(new DatabaseSync(':memory:'));
    const result = advise({ tenantId: 't', repoSlug: 'r', repoRoot: repo, relativePath: '.env', estimate: { tokens: 1, usd: 0 } },
      { ledger, protectedRoots: [protectedRoot], now: 1_800_000_000_000 });
    assert.deepEqual(result, { ok: false, code: 'PATH_DENIED' });
    assert.equal(ledger.usage('t', 1_800_000_000_000).tokens, 0);
  });
});

describe('resolveRepoRoot — isolation from internal checkouts', () => {
  it('refuses a target inside, equal to, or containing a protected root', () => {
    throwsCode(() => resolveRepoRoot(path.join(protectedRoot, 'internal'), [protectedRoot]), 'PROTECTED_ROOT');
    throwsCode(() => resolveRepoRoot(protectedRoot, [protectedRoot]), 'PROTECTED_ROOT');
    throwsCode(() => resolveRepoRoot(tmp, [protectedRoot]), 'PROTECTED_ROOT');
  });

  it('a symlink to a protected checkout is refused by its real path', () => {
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(path.join(protectedRoot, 'internal'), alias);
    throwsCode(() => resolveRepoRoot(alias, [protectedRoot]), 'PROTECTED_ROOT');
  });

  it('refuses a relative, missing or non-directory root, and needs a protected-root list', () => {
    throwsCode(() => resolveRepoRoot('external-repo', [protectedRoot]), 'REPO_ROOT_INVALID');
    throwsCode(() => resolveRepoRoot(path.join(tmp, 'missing'), [protectedRoot]), 'REPO_ROOT_INVALID');
    throwsCode(() => resolveRepoRoot(path.join(repo, 'README.md'), [protectedRoot]), 'REPO_ROOT_INVALID');
    assert.throws(() => resolveRepoRoot(repo), TypeError);
  });

  it('accepts a sibling whose name merely shares a prefix with a protected root', () => {
    const sibling = `${protectedRoot}-other`;
    fs.mkdirSync(sibling);
    assert.equal(resolveRepoRoot(sibling, [protectedRoot]), sibling);
  });
});

describe('resolveWorkspace — per-tenant isolated storage', () => {
  it('creates <root>/<tenant>/<repo> with 0700 and returns it', () => {
    const root = path.join(tmp, 'advisor');
    const dir = resolveWorkspace({ tenantId: 'acme', repoSlug: 'widget', root, create: true });
    assert.equal(dir, path.join(root, 'acme', 'widget'));
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(resolveWorkspace({ tenantId: 'acme', repoSlug: 'widget', root }), dir, 'idempotent');
  });

  it('refuses non-slug ids, which also rules out traversal', () => {
    const root = path.join(tmp, 'advisor');
    for (const bad of ['..', 'a/b', 'Acme', '', '-x']) {
      throwsCode(() => resolveWorkspace({ tenantId: bad, repoSlug: 'r', root }), 'TENANT_INVALID');
      throwsCode(() => resolveWorkspace({ tenantId: 't', repoSlug: bad, root }), 'REPO_SLUG_INVALID');
    }
    throwsCode(() => resolveWorkspace({ tenantId: 't', repoSlug: 'r', root: 'relative' }), 'ROOT_INVALID');
  });

  it('refuses a tenant directory that is a symlink', () => {
    const root = path.join(tmp, 'advisor');
    fs.mkdirSync(root);
    fs.symlinkSync(outside, path.join(root, 'evil'));
    throwsCode(() => resolveWorkspace({ tenantId: 'evil', repoSlug: 'r', root, create: true }), 'SYMLINK_DENIED');
  });
});

describe('createAdvisorLedger — persisted caps', () => {
  const NOW = Date.UTC(2026, 10, 12, 12);

  it('ensureSchema is idempotent', () => {
    const db = new DatabaseSync(':memory:');
    ensureSchema(db);
    ensureSchema(db);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'v6_advisor_requests'").get());
  });

  it('enforces the sliding request window per tenant', () => {
    const ledger = createAdvisorLedger(new DatabaseSync(':memory:'), { maxRequests: 2, windowMs: 1000 });
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 1, usd: 0, now: NOW }).ok, true);
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 1, usd: 0, now: NOW + 1 }).ok, true);
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 1, usd: 0, now: NOW + 2 }).code, 'RATE_LIMIT');
    assert.equal(ledger.reserve({ tenantId: 'b', tokens: 1, usd: 0, now: NOW + 2 }).ok, true, 'tenants are independent');
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 1, usd: 0, now: NOW + 1001 }).ok, true, 'the window slides');
  });

  it('enforces the daily token and USD budgets, resetting at UTC midnight', () => {
    const ledger = createAdvisorLedger(new DatabaseSync(':memory:'), { dailyTokens: 150, dailyUsd: 0.15 });
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 100, usd: 0.1, now: NOW }).ok, true);
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 100, usd: 0, now: NOW + 1 }).code, 'DAILY_BUDGET');
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 1, usd: 0.06, now: NOW + 2 }).code, 'DAILY_BUDGET');
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 50, usd: 0.05, now: NOW + 3 }).ok, true, 'exactly at the cap is allowed');
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 100, usd: 0.1, now: Date.UTC(2026, 10, 13) }).ok, true);
  });

  it('a refused reservation spends nothing, and usage reports the stored totals', () => {
    const ledger = createAdvisorLedger(new DatabaseSync(':memory:'), { dailyTokens: 100 });
    ledger.reserve({ tenantId: 'a', tokens: 60, usd: 0.2, now: NOW });
    ledger.reserve({ tenantId: 'a', tokens: 60, usd: 0.2, now: NOW + 1 });
    assert.deepEqual(ledger.usage('a', NOW + 2), { tokens: 60, usd: 0.2, requestsInWindow: 1 });
  });

  it('caps survive a new ledger over the same database (persisted, not per process)', () => {
    const db = new DatabaseSync(':memory:');
    createAdvisorLedger(db, { maxRequests: 1 }).reserve({ tenantId: 'a', tokens: 1, usd: 0, now: NOW });
    assert.equal(createAdvisorLedger(db, { maxRequests: 1 }).reserve({ tenantId: 'a', tokens: 1, usd: 0, now: NOW + 1 }).code, 'RATE_LIMIT');
  });

  it('refuses bad input and bad limits', () => {
    const ledger = createAdvisorLedger(new DatabaseSync(':memory:'));
    assert.equal(ledger.reserve({ tenantId: 'A!', tokens: 1, usd: 0, now: NOW }).code, 'TENANT_INVALID');
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 0, usd: 0, now: NOW }).code, 'BAD_REQUEST');
    assert.equal(ledger.reserve({ tenantId: 'a', tokens: 1, usd: -1, now: NOW }).code, 'BAD_REQUEST');
    assert.throws(() => createAdvisorLedger(new DatabaseSync(':memory:'), { maxRequests: 0 }), TypeError);
  });
});

describe('advise — the projectless entrypoint', () => {
  const NOW = Date.UTC(2026, 10, 12, 12);
  const base = () => ({ tenantId: 'acme', repoSlug: 'widget', repoRoot: repo, relativePath: 'README.md', estimate: { tokens: 10, usd: 0.01 } });
  const deps = (limits) => ({ ledger: createAdvisorLedger(new DatabaseSync(':memory:'), limits), protectedRoots: [protectedRoot], now: NOW });

  it('serves a scrubbed read and charges it', () => {
    const d = deps();
    const out = advise(base(), d);
    assert.equal(out.ok, true);
    assert.equal(out.file.text, 'hello advisor\n');
    assert.deepEqual(out.charged, { tokens: 10, usd: 0.01 });
    assert.equal(d.ledger.usage('acme', NOW).tokens, 10);
  });

  it('refuses any internal identity before reading anything', () => {
    for (const field of INTERNAL_SCOPE_FIELDS) {
      const d = deps();
      assert.equal(advise({ ...base(), [field]: 'x' }, d).code, 'PROJECT_SCOPE_DENIED', field);
      assert.equal(d.ledger.usage('acme', NOW).tokens, 0);
    }
  });

  it('a read that is refused spends nothing', () => {
    const d = deps();
    assert.equal(advise({ ...base(), relativePath: '../outside/secret.txt' }, d).code, 'PATH_DENIED');
    assert.equal(advise({ ...base(), repoRoot: protectedRoot }, d).code, 'PROTECTED_ROOT');
    assert.equal(d.ledger.usage('acme', NOW).requestsInWindow, 0);
  });

  it('a capped read returns no text', () => {
    const d = deps({ maxRequests: 1 });
    advise(base(), d);
    const out = advise(base(), d);
    assert.deepEqual(out, { ok: false, code: 'RATE_LIMIT' });
  });

  it('refuses a bad repo slug', () => {
    assert.equal(advise({ ...base(), repoSlug: '../x' }, deps()).code, 'REPO_SLUG_INVALID');
    assert.equal(advise(null, deps()).code, 'REPO_SLUG_INVALID');
  });
});

describe('PRR-B R1 HOLD regressions (PR #3033)', () => {
  it('a regular hard link to a protected file is refused, before and after open', () => {
    fs.writeFileSync(path.join(protectedRoot, 'internal', 'secret.txt'), 'PROTECTED SECRET');
    fs.linkSync(path.join(protectedRoot, 'internal', 'secret.txt'), path.join(repo, 'hl.txt'));
    throwsCode(() => read('hl.txt'), 'HARDLINK_DENIED');
    const out = advise({ tenantId: 'acme', repoSlug: 'widget', repoRoot: repo, relativePath: 'hl.txt', estimate: { tokens: 1, usd: 0 } },
      { ledger: createAdvisorLedger(new DatabaseSync(':memory:')), protectedRoots: [protectedRoot], now: Date.UTC(2026, 10, 12) });
    assert.deepEqual(out, { ok: false, code: 'HARDLINK_DENIED' });
  });

  it('a file that gains a hard link between check and open is refused', () => {
    const target = path.join(repo, 'README.md');
    const realOpen = fs.openSync;
    let linked = false;
    fs.openSync = function linkThenOpen(p, ...rest) {
      if (!linked && p === target) { linked = true; fs.linkSync(target, path.join(outside, 'alias.md')); }
      return realOpen.call(fs, p, ...rest);
    };
    try {
      throwsCode(() => read('README.md'), 'HARDLINK_DENIED');
    } finally {
      fs.openSync = realOpen;
    }
  });

  it('a symlinked advisor root is refused and nothing is created at its target', () => {
    const linkRoot = path.join(tmp, 'advisor-link');
    fs.symlinkSync(outside, linkRoot);
    throwsCode(() => resolveWorkspace({ tenantId: 't', repoSlug: 'r', root: linkRoot, create: true }), 'ROOT_SYMLINK_DENIED');
    assert.equal(fs.existsSync(path.join(outside, 't')), false);
    throwsCode(() => resolveWorkspace({ tenantId: 't', repoSlug: 'r', root: linkRoot }), 'ROOT_SYMLINK_DENIED');
  });

  it('an advisor root that is a file is refused', () => {
    const fileRoot = path.join(tmp, 'advisor-file');
    fs.writeFileSync(fileRoot, 'x');
    throwsCode(() => resolveWorkspace({ tenantId: 't', repoSlug: 'r', root: fileRoot }), 'ROOT_SYMLINK_DENIED');
  });
});

describe('PRR-B R1 HOLD regressions (PR #3033): advisor root ancestors', () => {
  it('a symlinked ancestor of the advisor root is refused and nothing is created through it', () => {
    const linkParent = path.join(tmp, 'parent-link');
    fs.symlinkSync(outside, linkParent);
    fs.mkdirSync(path.join(outside, 'advisor'));
    throwsCode(() => resolveWorkspace({ tenantId: 't', repoSlug: 'r', root: path.join(linkParent, 'advisor'), create: true }), 'ROOT_SYMLINK_DENIED');
    assert.equal(fs.existsSync(path.join(outside, 'advisor', 't')), false);
  });
});

describe('PRR-B R1 HOLD regressions (PR #3033): nothing is created through a symlinked ancestor', () => {
  it('a not-yet-existing root under a symlinked parent is refused before mkdir runs', () => {
    const linkParent = path.join(tmp, 'parent-link-2');
    fs.symlinkSync(outside, linkParent);
    throwsCode(() => resolveWorkspace({ tenantId: 't', repoSlug: 'r', root: path.join(linkParent, 'new-root', 'advisor'), create: true }), 'ROOT_SYMLINK_DENIED');
    assert.equal(fs.existsSync(path.join(outside, 'new-root')), false, 'mkdir did not create anything at the symlink target');
  });

  it('a plain not-yet-existing root is still created', () => {
    const root = path.join(tmp, 'fresh', 'advisor');
    assert.equal(resolveWorkspace({ tenantId: 't', repoSlug: 'r', root, create: true }), path.join(root, 't', 'r'));
  });
});

describe('PRR-B R3 HOLD regressions (PR #3033): root swapped mid-walk', () => {
  /**
   * Run resolveWorkspace with `hook` patched onto one fs function, restoring it after.
   * @returns {{error: AdvisorError|null, result: string|null}}
   */
  function withHook(name, hook, args) {
    const real = fs[name];
    fs[name] = function hooked(...a) { return hook(real, ...a); };
    try {
      return { result: resolveWorkspace(args), error: null };
    } catch (error) {
      return { result: null, error };
    } finally {
      fs[name] = real;
    }
  }
  const swap = (dir) => { fs.rmSync(dir, { recursive: true }); fs.symlinkSync(outside, dir); };

  it('PRR-B\'s exact case: root swapped for a symlink right after realpathSync(root) returns', () => {
    const root = path.join(tmp, 'advisor');
    fs.mkdirSync(root);
    let calls = 0;
    const out = withHook('realpathSync', (real, p, ...r) => {
      const v = real.call(fs, p, ...r);
      if (p === root && ++calls === 2) swap(root);
      return v;
    }, { tenantId: 't', repoSlug: 'r', root, create: true });
    assert.equal(out.result, null, 'never returns a path');
    assert.equal(out.error.code, 'ROOT_SYMLINK_DENIED');
    assert.equal(fs.existsSync(path.join(outside, 't')), false, 'nothing created outside');
  });

  it('a swap at any realpath or lstat the walk makes is refused; only the final pre-mkdir check can leak one empty dir', () => {
    // The walk can close every window except the one between its last
    // identity check and the mkdir call (Node has no mkdirat). The sweep
    // proves exactly that: every position refuses and never returns a
    // path, and at most one position — that final lstat — creates
    // anything at the swap target.
    const leaks = [];
    for (const fn of ['realpathSync', 'lstatSync']) {
      for (let at = 1; at <= 8; at++) {
        const root = path.join(tmp, `advisor-${fn}-${at}`);
        fs.mkdirSync(root);
        let calls = 0;
        let swapped = false;
        const out = withHook(fn, (real, p, ...r) => {
          const v = real.call(fs, p, ...r);
          if (!swapped && p === root && ++calls === at) { swapped = true; swap(root); }
          return v;
        }, { tenantId: 't', repoSlug: 'r', root, create: true });
        if (swapped) {
          assert.equal(out.result, null, `${fn}#${at} returned ${out.result}`);
          assert.ok(out.error instanceof AdvisorError, `${fn}#${at}`);
          if (fs.existsSync(path.join(outside, 't'))) {
            leaks.push(`${fn}#${at}`);
            fs.rmSync(path.join(outside, 't'), { recursive: true });
          }
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
    assert.ok(leaks.length <= 1, `leaked at ${leaks}`);
    assert.ok(leaks.every((l) => l.startsWith('lstatSync')), `only the final identity check may leak: ${leaks}`);
  });

  it('a tenant directory swapped mid-walk is refused', () => {
    const root = path.join(tmp, 'advisor');
    fs.mkdirSync(path.join(root, 't'), { recursive: true });
    const tenant = path.join(root, 't');
    let calls = 0;
    const out = withHook('realpathSync', (real, p, ...r) => {
      const v = real.call(fs, p, ...r);
      if (p === tenant && ++calls === 1) swap(tenant);
      return v;
    }, { tenantId: 't', repoSlug: 'r', root, create: true });
    assert.equal(out.error && out.error.code, 'SYMLINK_DENIED');
    assert.equal(fs.existsSync(path.join(outside, 'r')), false);
  });

  it('the residual window (swap inside mkdir itself) still never returns a path outside', () => {
    const root = path.join(tmp, 'advisor');
    fs.mkdirSync(root);
    let swapped = false;
    const out = withHook('mkdirSync', (real, p, ...r) => {
      if (!swapped && path.dirname(p) === root) { swapped = true; swap(root); }
      return real.call(fs, p, ...r);
    }, { tenantId: 't', repoSlug: 'r', root, create: true });
    assert.equal(out.result, null, 'never returns a path');
    assert.ok(['ROOT_SYMLINK_DENIED', 'SYMLINK_DENIED'].includes(out.error.code), out.error.code);
  });
});

describe('PRR-A R5 HOLD regressions (PR #3033): repo root or directory swapped mid-read', () => {
  /** Lay out a decoy: an outside tree with the same relative file. */
  function decoy() {
    fs.mkdirSync(path.join(outside, 'src'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'src', 'config.js'), 'OUTSIDE SECRET');
  }

  it('PRR-A\'s case: the repo root swapped for a symlink after resolveRepoRoot is refused, outside never read', () => {
    decoy();
    const realL = fs.lstatSync;
    let done = false;
    fs.lstatSync = function swapRoot(p, ...r) {
      if (!done && p === path.join(repo, 'src')) {
        done = true;
        fs.renameSync(repo, path.join(tmp, 'repo-moved'));
        fs.symlinkSync(outside, repo);
      }
      return realL.call(fs, p, ...r);
    };
    try {
      throwsCode(() => read('src/config.js'), 'SYMLINK_DENIED');
    } finally {
      fs.lstatSync = realL;
    }
  });

  it('a swap of the root or an intermediate directory at ANY fs call of the read never returns outside content', () => {
    let swaps = 0;
    for (const victim of ['root', 'dir']) {
      for (const fn of ['lstatSync', 'realpathSync', 'openSync', 'fstatSync']) {
        for (let at = 1; at <= 6; at++) {
          fs.rmSync(repo, { recursive: true, force: true });
          fs.rmSync(path.join(tmp, 'moved'), { recursive: true, force: true });
          fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
          fs.writeFileSync(path.join(repo, 'src', 'config.js'), 'inside');
          decoy();
          const victimPath = victim === 'root' ? repo : path.join(repo, 'src');
          const victimTarget = victim === 'root' ? outside : path.join(outside, 'src');
          const real = fs[fn];
          let calls = 0;
          let swapped = false;
          fs[fn] = function hooked(...a) {
            const v = real.apply(fs, a);
            if (!swapped && ++calls === at) {
              swapped = true;
              fs.renameSync(victimPath, path.join(tmp, 'moved'));
              fs.symlinkSync(victimTarget, victimPath);
            }
            return v;
          };
          let result = null;
          try {
            result = read('src/config.js');
          } catch (error) {
            assert.ok(error instanceof AdvisorError, `${victim} ${fn}#${at}: ${error}`);
          } finally {
            fs[fn] = real;
          }
          if (swapped) {
            swaps++;
            assert.ok(!result || !result.text.includes('OUTSIDE'), `${victim} ${fn}#${at} read outside content`);
          }
          fs.rmSync(repo, { recursive: true, force: true });
        }
      }
    }
    assert.ok(swaps > 20, `the sweep exercised ${swaps} swap positions`);
  });
});

describe('PRR-A R7 HOLD regressions (PR #3033): approved root replaced by another plain directory', () => {
  /** Rebuild repo + a same-shaped replacement directory. */
  function layout() {
    for (const d of [repo, path.join(tmp, 'alt'), path.join(tmp, 'repo-moved')]) fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'config.js'), 'approved');
    fs.mkdirSync(path.join(tmp, 'alt', 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'alt', 'src', 'config.js'), 'REPLACEMENT DIR');
  }
  const replaceRoot = () => { fs.renameSync(repo, path.join(tmp, 'repo-moved')); fs.renameSync(path.join(tmp, 'alt'), repo); };

  /** Swap the root after the `at`th call to fs[fn] on the root path; return {swapped, result, error}. */
  function sweepOnce(fn, at) {
    layout();
    const real = fs[fn];
    let calls = 0;
    let swapped = false;
    fs[fn] = function hooked(p, ...r) {
      const v = real.call(fs, p, ...r);
      if (!swapped && p === repo && ++calls === at) { swapped = true; replaceRoot(); }
      return v;
    };
    // Run the read BEFORE reading `swapped`: an object literal evaluates its
    // properties in order, so `{ swapped, result: read() }` captured the
    // pre-read `false` and silently skipped every swap that SUCCEEDED in
    // escaping — exactly the outcome this sweep exists to catch.
    try {
      const result = read('src/config.js');
      return { swapped, result, error: null };
    } catch (error) {
      return { swapped, result: null, error };
    } finally {
      fs[fn] = real;
    }
  }

  it('PRR-A\'s case: replaced right after approval finishes, before readRepoFile looks at it', () => {
    // Approval's last act is resolving the protected roots; swapping the
    // repo root there lands exactly in the handoff, in old and new code alike.
    layout();
    const realRp = fs.realpathSync;
    let swapped = false;
    fs.realpathSync = function hooked(p, ...r) {
      const v = realRp.call(fs, p, ...r);
      if (!swapped && p === protectedRoot) { swapped = true; replaceRoot(); }
      return v;
    };
    let out = null;
    try {
      out = read('src/config.js');
    } catch (error) {
      assert.equal(error.code, 'FILE_CHANGED');
    } finally {
      fs.realpathSync = realRp;
    }
    assert.ok(swapped, 'the handoff swap ran');
    assert.equal(out, null, `read the replacement: ${out && out.text}`);
  });

  it('a replacement after any stat-family call on the approved root is refused', () => {
    let positions = 0;
    for (const fn of ['statSync', 'lstatSync']) {
      for (let at = 1; at <= 6; at++) {
        const out = sweepOnce(fn, at);
        if (!out.swapped) continue;
        positions++;
        assert.equal(out.result, null, `${fn}#${at} returned ${out.result && out.result.text}`);
      }
    }
    assert.ok(positions >= 2, `exercised ${positions} stat positions`);
  });

  it('every lstat of the root comes at or after the approval pin, so a replacement after any of them is refused', () => {
    let positions = 0;
    for (let at = 1; at <= 6; at++) {
      const out = sweepOnce('lstatSync', at);
      if (!out.swapped) continue;
      positions++;
      assert.equal(out.result, null, `lstatSync#${at} returned ${out.result && out.result.text}`);
      assert.ok(out.error instanceof AdvisorError, `lstatSync#${at}`);
    }
    assert.ok(positions >= 2, `exercised ${positions} lstat positions`);
  });

  it('a replacement during approval is what gets approved; any later realpath swap is refused', () => {
    // realpath #1 (resolving the caller's path) and #2 (the pin's own
    // realpath) run before the pin's lstat: a directory swapped in there IS
    // the approved root. From #3 on, the approved identity is held.
    let later = 0;
    for (let at = 1; at <= 8; at++) {
      const out = sweepOnce('realpathSync', at);
      if (!out.swapped || at <= 2) continue;
      later++;
      assert.equal(out.result, null, `realpathSync#${at} returned ${out.result && out.result.text}`);
    }
    assert.ok(later >= 1, `exercised ${later} post-approval realpath positions`);
  });
});

describe('PRR-B R8 HOLD regressions (PR #3033, Rulings A656 and A658): the returned workspace identity', () => {
  /** Pre-create root/t/r and return its paths. */
  function precreate() {
    const root = path.join(tmp, 'advisor');
    const finalDir = path.join(root, 't', 'r');
    fs.mkdirSync(finalDir, { recursive: true });
    return { root, finalDir };
  }
  const swapFinal = (finalDir) => { fs.rmSync(finalDir, { recursive: true }); fs.symlinkSync(outside, finalDir); };

  it('PRR-B\'s exact case: final component swapped after its second lstat is refused, not returned', () => {
    const { root, finalDir } = precreate();
    const realL = fs.lstatSync;
    let calls = 0;
    fs.lstatSync = function hooked(p, ...r) {
      const v = realL.call(fs, p, ...r);
      if (p === finalDir && ++calls === 2) swapFinal(finalDir);
      return v;
    };
    try {
      throwsCode(() => resolveWorkspace({ tenantId: 't', repoSlug: 'r', root, create: true }), 'SYMLINK_DENIED');
    } finally {
      fs.lstatSync = realL;
    }
  });

  it('a swap of the final directory at any lstat or realpath is refused by pinWorkspace or by verifyWorkspace at use', () => {
    let positions = 0;
    for (const fn of ['lstatSync', 'realpathSync']) {
      for (let at = 1; at <= 8; at++) {
        fs.rmSync(path.join(tmp, 'advisor'), { recursive: true, force: true });
        const { root, finalDir } = precreate();
        const real = fs[fn];
        let calls = 0;
        let swapped = false;
        fs[fn] = function hooked(p, ...r) {
          const v = real.call(fs, p, ...r);
          if (!swapped && p === finalDir && ++calls === at) { swapped = true; swapFinal(finalDir); }
          return v;
        };
        let handle = null;
        let refusedAtPin = false;
        try {
          handle = pinWorkspace({ tenantId: 't', repoSlug: 'r', root, create: true });
        } catch (error) {
          assert.ok(error instanceof AdvisorError, `${fn}#${at}: ${error}`);
          refusedAtPin = true;
        } finally {
          fs[fn] = real;
        }
        if (!swapped) continue;
        positions++;
        if (!refusedAtPin) throwsCode(() => verifyWorkspace(handle), 'SYMLINK_DENIED');
      }
    }
    assert.ok(positions >= 3, `exercised ${positions} positions`);
  });

  it('verifyWorkspace passes an unchanged handle and refuses one swapped after it was returned', () => {
    const { root, finalDir } = precreate();
    const handle = pinWorkspace({ tenantId: 't', repoSlug: 'r', root });
    assert.equal(verifyWorkspace(handle), finalDir);
    assert.equal(resolveWorkspace({ tenantId: 't', repoSlug: 'r', root }), finalDir, 'resolveWorkspace still returns the path');
    swapFinal(finalDir);
    throwsCode(() => verifyWorkspace(handle), 'SYMLINK_DENIED');
  });

  it('a tenant directory replaced by another plain directory after pinning is refused at use', () => {
    const { root } = precreate();
    const handle = pinWorkspace({ tenantId: 't', repoSlug: 'r', root });
    fs.renameSync(path.join(root, 't'), path.join(tmp, 't-moved'));
    fs.mkdirSync(path.join(root, 't', 'r'), { recursive: true });
    throwsCode(() => verifyWorkspace(handle), 'SYMLINK_DENIED');
  });

  it('a handle for a workspace that did not exist, or a non-handle, is refused', () => {
    const root = path.join(tmp, 'advisor-none');
    fs.mkdirSync(root);
    const handle = pinWorkspace({ tenantId: 't', repoSlug: 'r', root });
    assert.equal(handle.exists, false);
    throwsCode(() => verifyWorkspace(handle), 'WORKSPACE_MISSING');
    assert.throws(() => verifyWorkspace({ path: 'x' }), TypeError);
    assert.throws(() => verifyWorkspace(null), TypeError);
  });
});
