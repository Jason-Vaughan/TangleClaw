'use strict';

// #4404 (Architect ruling A-691-4404-1): the generated `gh`/`curl`
// merge-role-guard wrappers, RUN, against an isolated stand-in for GitHub.
// Until this file nothing executed a generated wrapper end to end; the
// classifier was tested alone. The ruling's evidence (§4) lives here: an
// unrestricted squash-only repository accepts squash with no configuration
// and the repository's own refusal of an unsupported method is passed
// through unchanged (one attempt, no switch, no retry); a multi-method
// repository accepts the methods it supports; an explicitly restricted
// repository refuses every excluded method, merge included; TangleClaw's
// own fleet and the TangleClaw repository reach the server with a true
// merge only, squash and rebase refused even under a widened checkout
// policy; role checks come first; a command aimed at another repository
// never borrows the checkout's list; absent and invalid settings differ.
// The corrections A-691-4449-1 asked for run here too: the named standalone
// conventions (TiLT v2, Monad-1) hold through both wrappers across absent,
// broader, narrower and disjoint lists; a pull-request URL, GH_REPO and
// GH_HOST are target evidence matched on host, owner and name; a nested
// checkout inherits nothing; selections are read off argument boundaries
// and the refusal log keeps only the merge-relevant arguments.
//
// Large tier: it spawns the wrappers (Node scripts, asynchronously, so the
// stand-in server this process serves can answer them), a stub `gh` that
// behaves as GitHub would for the methods a repository supports, a stub
// `tmux` (the lane), a stub `curl` that carries the request to a local HTTP
// server standing in for the GitHub REST endpoint, and `git` for the
// checkout's origin. Nothing leaves the loopback interface.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const { initRepo } = require('./_temp-repo');

/** Upper bound on one wrapper child, and on one stub request to the stand-in server: a hang is a failure, never a wait. */
const CHILD_TIMEOUT_MS = 20_000;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-wrap-4404-'));
// The refusal log is settled when the wrappers are written, from the base
// directory TANGLECLAW_HOME names: set before the module is loaded so the
// test's refusals land here and never in a live log.
process.env.TANGLECLAW_HOME = path.join(ROOT, 'tc-home');
const guard = require('../lib/merge-role-guard');

const WRAPPER_DIR = path.join(ROOT, 'merge-role-guard-wrapper');
const STUB_DIR = path.join(ROOT, 'stubs');
const RECORD = path.join(ROOT, 'gh-calls.jsonl');
const BLOCKED_LOG = path.join(process.env.TANGLECLAW_HOME, 'logs', 'merge-role-guard-blocked.jsonl');
const NODE_DIR = path.dirname(process.execPath);

/**
 * The GitHub REST stand-in: records every PUT and answers 405 for a merge
 * method the repository does not support, as api.github.com does.
 * @type {{server: http.Server, port: number, puts: object[], supported: string[]}}
 */
const api = { server: null, port: 0, puts: [], supported: ['merge', 'squash', 'rebase'] };

/**
 * Write one executable Node stub into the stub directory.
 * @param {string} name
 * @param {string} body - Script body after the shebang.
 */
function writeStub(name, body) {
  fs.writeFileSync(path.join(STUB_DIR, name), `#!/usr/bin/env node\n'use strict';\n${body}`, { mode: 0o755 });
}

/**
 * A temp checkout with an `origin` remote and, when given, a `mergeMethods` setting.
 * @param {string} name
 * @param {{mergeMethods?: unknown, origin?: string, raw?: string}} [opts]
 * @returns {string} The checkout path.
 */
function checkout(name, opts = {}) {
  const dir = path.join(ROOT, 'checkouts', name);
  fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
  initRepo(dir, ['-q']);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', opts.origin || 'https://github.com/acme/widgets.git']);
  if (opts.raw !== undefined) {
    fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), opts.raw);
  } else if (opts.mergeMethods !== undefined) {
    fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), JSON.stringify({ mergeMethods: opts.mergeMethods }));
  } else {
    fs.rmSync(path.join(dir, '.tangleclaw'), { recursive: true, force: true });
  }
  return dir;
}

/**
 * Run a generated wrapper as the named lane would, from a checkout. Asynchronous
 * on purpose: the stub `curl` talks to the stand-in server THIS process serves,
 * so a synchronous spawn would block the event loop the server needs and the
 * child would wait forever for its response. The child is bounded by
 * {@link CHILD_TIMEOUT_MS} and killed on expiry; the real exit code, signal,
 * stdout and stderr are returned.
 * @param {'gh'|'curl'} binary
 * @param {string[]} args
 * @param {{lane: string, cwd: string, supported?: string[], env?: Record<string, string>}} ctx - `supported`: the merge
 *   methods the stub `gh`'s repository accepts (all three when omitted); `env`: extra variables the wrapper runs with
 *   (`GH_REPO`, `GH_HOST`)
 * @returns {Promise<{status: (number|null), signal: (string|null), stdout: string, stderr: string}>}
 */
function run(binary, args, ctx) {
  const child = spawn(process.execPath, [path.join(WRAPPER_DIR, binary), ...args], {
    cwd: ctx.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: CHILD_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: {
      PATH: `${WRAPPER_DIR}:${STUB_DIR}:${NODE_DIR}:/usr/bin:/bin`,
      HOME: path.join(ROOT, 'home'),
      TANGLECLAW_HOME: process.env.TANGLECLAW_HOME,
      TANGLECLAW_PROJECT_ID: '23',
      TANGLECLAW_LAUNCH_ID: 'launch-23',
      TANGLECLAW_API: 'http://127.0.0.1:1',
      TMUX: '/tmp/stub,1,0',
      STUB_LANE: ctx.lane,
      STUB_RECORD: RECORD,
      STUB_API_PORT: String(api.port),
      STUB_GH_SUPPORTED: (ctx.supported || ['merge', 'squash', 'rebase']).join(','),
      ...(ctx.env || {})
    }
  });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status, signal) => {
      if (signal) stderr += `\n[test] child killed by ${signal} after ${CHILD_TIMEOUT_MS} ms\n`;
      resolve({ status, signal, stdout, stderr });
    });
  });
}

/** @returns {object[]} Every call the stub `gh` recorded so far. */
function ghCalls() {
  return fs.existsSync(RECORD) ? fs.readFileSync(RECORD, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

/** @returns {object[]} Every refusal the wrappers logged so far. */
function blocked() {
  return fs.existsSync(BLOCKED_LOG) ? fs.readFileSync(BLOCKED_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

before(async () => {
  fs.mkdirSync(STUB_DIR, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'home'), { recursive: true });
  // The lane, as `tmux display-message -p "#S"` would answer it.
  writeStub('tmux', 'process.stdout.write(`${process.env.STUB_LANE || \'\'}\\n`);');
  // The real `gh`, as far as this test is concerned: whatever reaches it was
  // permitted by the guard. It records the call, then answers as GitHub
  // would: a `pr merge` naming a method the repository does not support is
  // refused with gh's own wording and exit 1, like a squash-only repository
  // answering `--merge`.
  writeStub('gh', `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_RECORD, \`\${JSON.stringify({ args, lane: process.env.STUB_LANE })}\\n\`);
if (args[0] === 'pr' && args[1] === 'merge') {
  const supported = (process.env.STUB_GH_SUPPORTED || '').split(',');
  const method = args.includes('--merge') || args.includes('-m') ? 'merge' : args.includes('--squash') || args.includes('-s') ? 'squash' : args.includes('--rebase') || args.includes('-r') ? 'rebase' : null;
  if (method && !supported.includes(method)) {
    process.stderr.write('X Pull request merge method not allowed: ' + method + ' merges are not allowed on this repository\\n');
    process.exit(1);
  }
}
`);
  // The real `curl`: carries a PUT to the local stand-in server, like curl would to api.github.com.
  writeStub('curl', `
const http = require('node:http');
const args = process.argv.slice(2);
const url = new URL(args.find((a) => /^https?:/.test(a)));
const method = args[args.indexOf('-X') + 1] || 'GET';
const body = args.includes('-d') ? args[args.indexOf('-d') + 1] : '';
const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method, headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => process.exit(res.statusCode >= 400 ? 22 : 0)); });
req.setTimeout(${CHILD_TIMEOUT_MS / 2}, () => { process.stderr.write('curl stub: no response from the stand-in server\\n'); req.destroy(); process.exit(28); });
req.on('error', () => process.exit(7));
req.end(body);
`);
  api.server = http.createServer((req, res) => {
    if (req.url === '/api/projects/23?mergePermission=1') {
      if (req.headers['x-tangleclaw-project-id'] !== '23' || req.headers['x-tangleclaw-launch-id'] !== 'launch-23') {
        res.writeHead(403);
        return res.end();
      }
      return res.end(JSON.stringify(api.grant || {}));
    }
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      if (req.method === 'PUT') api.puts.push({ path: req.url, body: data });
      let method = null;
      try { method = JSON.parse(data || '{}').merge_method || null; } catch { method = null; }
      if (req.method === 'PUT' && method && !api.supported.includes(method)) {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end('{"message":"Merge method not allowed"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"merged":true}');
    });
  });
  await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve));
  api.port = api.server.address().port;
  const written = guard.createRoleGuardWrapperScripts(WRAPPER_DIR, `http://127.0.0.1:${api.port}`);
  assert.equal(written.dir, WRAPPER_DIR);
});

after(async () => {
  if (api.server) { api.server.closeAllConnections?.(); await new Promise((resolve) => api.server.close(resolve)); }
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('#4404: the generated gh wrapper resolves the policy for the actual target, run for real', () => {
  it('\u00a71 an unrestricted squash-only repository: no configuration, --squash reaches gh and is accepted', async () => {
    const cwd = checkout('unrestricted-squash-only');
    const before = ghCalls().length;
    const r = await run('gh', ['pr', 'merge', '7', '--squash', '--match-head-commit', 'abc123'], { lane: 'TV-INT', cwd, supported: ['squash'] });
    assert.equal(r.status, 0, r.stderr);
    const calls = ghCalls();
    assert.equal(calls.length, before + 1);
    assert.deepEqual(calls[calls.length - 1].args, ['pr', 'merge', '7', '--squash', '--match-head-commit', 'abc123']);
  });

  it('\u00a71 the same repository\'s refusal of --merge is gh\'s own, passed through once: no switch, no retry, no guard refusal', async () => {
    const cwd = checkout('unrestricted-squash-only-2');
    const before = ghCalls().length;
    const r = await run('gh', ['pr', 'merge', '7', '--merge'], { lane: 'TV-INT', cwd, supported: ['squash'] });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /merge method not allowed/i);
    assert.doesNotMatch(r.stderr, /refused \[/, 'the guard refused nothing; the repository did');
    assert.equal(ghCalls().length, before + 1, 'exactly one attempt reached gh');
    assert.equal(blocked().filter((b) => b.commandText === 'gh pr merge 7 --merge' && b.lane === 'TV-INT').length, 0);
  });

  it('\u00a71 a multi-method repository accepts each supported selection, and a request naming no method is left to the repository', async () => {
    const cwd = checkout('unrestricted-multi');
    const before = ghCalls().length;
    for (const method of ['--merge', '--squash', '--rebase']) {
      const r = await run('gh', ['pr', 'merge', '7', method], { lane: 'TV-INT', cwd, supported: ['merge', 'squash', 'rebase'] });
      assert.equal(r.status, 0, `${method}: ${r.stderr}`);
    }
    assert.equal((await run('gh', ['pr', 'merge', '7'], { lane: 'TV-INT', cwd })).status, 0);
    assert.equal(ghCalls().length, before + 4);
  });

  it('\u00a72 an explicitly restricted repository refuses every excluded method, --merge included, naming the allowed set; gh is never reached', async () => {
    const cwd = checkout('restricted-squash-only', { mergeMethods: ['squash'] });
    const before = ghCalls().length;
    for (const method of ['--merge', '--rebase', '-m', '-r']) {
      const r = await run('gh', ['pr', 'merge', '7', method], { lane: 'TV-INT', cwd });
      assert.equal(r.status, 1, method);
      assert.match(r.stderr, /MERGE_METHOD_FORBIDDEN/, method);
      assert.match(r.stderr, /this target's policy allows --squash/, method);
    }
    const ambiguous = await run('gh', ['pr', 'merge', '7'], { lane: 'TV-INT', cwd });
    assert.equal(ambiguous.status, 1);
    assert.match(ambiguous.stderr, /MERGE_METHOD_AMBIGUOUS/);
    assert.equal(ghCalls().length, before);
    const ok = await run('gh', ['pr', 'merge', '7', '--squash'], { lane: 'TV-INT', cwd, supported: ['squash'] });
    assert.equal(ok.status, 0, ok.stderr);
    const last = blocked().filter((b) => b.lane === 'TV-INT').pop();
    assert.equal(last.mergePolicy, 'restricted');
    assert.equal(last.mergePolicyBasis, 'standalone-restricted', 'the repository\'s own list, told apart from a TangleClaw floor in the log');
    assert.equal(last.mergePolicySource, 'project-config');
    assert.equal(last.mergeTarget, 'github.com/acme/widgets');
  });

  it('\u00a73 TangleClaw\'s own Integrator: a true merge reaches gh; squash and rebase are refused even where the checkout allows all three (zero gap)', async () => {
    const cwd = checkout('tc-widened', { mergeMethods: ['merge', 'squash', 'rebase'], origin: 'https://github.com/Jason-Vaughan/TangleClaw.git' });
    const before = ghCalls().length;
    const merge = await run('gh', ['pr', 'merge', '4404', '--merge', '--match-head-commit', 'def456'], { lane: 'TC-Lane-INT', cwd });
    assert.equal(merge.status, 0, merge.stderr);
    assert.deepEqual(ghCalls()[before].args, ['pr', 'merge', '4404', '--merge', '--match-head-commit', 'def456']);
    for (const method of ['--squash', '--rebase', '-s', '-r']) {
      const r = await run('gh', ['pr', 'merge', '4404', method], { lane: 'TC-Lane-INT', cwd });
      assert.equal(r.status, 1, method);
      assert.match(r.stderr, /MERGE_METHOD_FORBIDDEN/, method);
      assert.match(r.stderr, /TangleClaw's own fleet \(TC-Lane-INT\) merges only via a true merge commit/, method);
    }
    assert.equal((await run('gh', ['pr', 'merge', '4404'], { lane: 'TC-Lane-INT', cwd })).status, 1, 'a TangleClaw lane must name --merge');
    assert.equal(ghCalls().length, before + 1, 'only the true merge reached gh');
    const tcLast = blocked().filter((b) => b.lane === 'TC-Lane-INT').pop();
    assert.equal(tcLast.mergePolicySource, 'tangleclaw-fleet+tangleclaw-repository+project-config', 'the configured list is a consulted source even when it names all three methods');
    assert.equal(tcLast.mergePolicyBasis, 'standalone-restricted+tangleclaw-floor', 'the checkout\'s own (widened) list and the floor both applied');
  });

  it('\u00a73 the TangleClaw repository as target is true-merge-only from any lane and checkout, even one listing squash', async () => {
    const cwd = checkout('tc-by-origin', { mergeMethods: ['merge', 'squash'], origin: 'https://github.com/Jason-Vaughan/TangleClaw.git' });
    const r = await run('gh', ['pr', 'merge', '4404', '--squash'], { lane: 'TV-INT', cwd });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /the TangleClaw repository \(github\.com\/Jason-Vaughan\/TangleClaw\) merges only via a true merge commit/);
    const own = checkout('tc-by-flag-own', { mergeMethods: ['merge', 'squash'], origin: 'https://github.com/Jason-Vaughan/TangleClaw.git' });
    assert.equal((await run('gh', ['pr', 'merge', '4404', '--repo', 'jason-vaughan/tangleclaw', '--squash'], { lane: 'TV-INT', cwd: own })).status, 1, 'named, but it is this checkout: the floor applies');
    assert.equal((await run('gh', ['pr', 'merge', '4404', '--repo', 'jason-vaughan/tangleclaw', '--merge'], { lane: 'TV-INT', cwd: own })).status, 0);
    const other = checkout('tc-by-flag', { mergeMethods: ['squash'], origin: 'git@github.com:acme/widgets.git' });
    const before = ghCalls().length;
    for (const method of ['--squash', '--merge']) {
      const flagged = await run('gh', ['pr', 'merge', '4404', '--repo', 'Jason-Vaughan/TangleClaw', method], { lane: 'TV-INT', cwd: other });
      assert.equal(flagged.status, 1, method);
      assert.match(flagged.stderr, /MERGE_POLICY_UNDETERMINED/, 'from another checkout the TangleClaw repository\'s further restrictions cannot be read: a known floor waives nothing');
    }
    assert.equal(ghCalls().length, before, 'nothing reached gh');
    assert.equal(blocked().pop().mergePolicyBasis, 'undeterminable');
  });

  it('role first: a Builder is refused for the role under an unrestricted, a restricted and an undeterminable policy', async () => {
    for (const [name, opts] of [['role-unrestricted', {}], ['role-restricted', { mergeMethods: ['squash'] }], ['role-invalid', { mergeMethods: 'squash' }]]) {
      const cwd = checkout(name, opts);
      const r = await run('gh', ['pr', 'merge', '7', '--squash'], { lane: 'TV-Lane-A', cwd });
      assert.equal(r.status, 1, name);
      assert.match(r.stderr, /MERGE_ROLE_FORBIDDEN/, name);
    }
  });

  it('\u00a72 target changes: a command naming another repository never borrows this checkout\'s list and is undeterminable; naming its own applies it', async () => {
    const cwd = checkout('named-target', { mergeMethods: ['squash'], origin: 'git@github.com:acme/widgets.git' });
    const before = ghCalls().length;
    const other = await run('gh', ['pr', 'merge', '7', '--repo', 'other/repo', '--squash'], { lane: 'TV-INT', cwd });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /MERGE_POLICY_UNDETERMINED/);
    assert.match(other.stderr, /names repository github\.com\/other\/repo, not this checkout's origin \(github\.com\/acme\/widgets\)/);
    const last = blocked().pop();
    assert.equal(last.mergePolicy, 'undeterminable');
    assert.equal(last.mergeTarget, 'github.com/other/repo');
    assert.equal(ghCalls().length, before, 'an undeterminable policy lets nothing through, --merge included');
    assert.equal((await run('gh', ['pr', 'merge', '7', '--repo', 'other/repo', '--merge'], { lane: 'TV-INT', cwd })).status, 1);
    const own = await run('gh', ['pr', 'merge', '7', '--repo', 'acme/widgets', '--squash'], { lane: 'TV-INT', cwd, supported: ['squash'] });
    assert.equal(own.status, 0, own.stderr);
  });

  it('\u00a72 absent is not invalid: a missing or empty project file is unrestricted, an invalid or unreadable one refuses everything', async () => {
    const none = checkout('absent-none');
    assert.equal((await run('gh', ['pr', 'merge', '7', '--rebase'], { lane: 'TV-INT', cwd: none })).status, 0);
    const empty = checkout('absent-empty', { raw: '{}' });
    assert.equal((await run('gh', ['pr', 'merge', '7', '--rebase'], { lane: 'TV-INT', cwd: empty })).status, 0);
    const nul = checkout('absent-null', { raw: JSON.stringify({ mergeMethods: null }) });
    assert.equal((await run('gh', ['pr', 'merge', '7', '--rebase'], { lane: 'TV-INT', cwd: nul })).status, 0, 'an explicit null is "no restriction", not invalid');
    for (const [name, raw, re] of [['invalid-value', JSON.stringify({ mergeMethods: 'squash' }), /must be a non-empty array/], ['invalid-json', '{not json', /could not be read as JSON/]]) {
      const cwd = checkout(name, { raw });
      for (const method of ['--merge', '--squash']) {
        const r = await run('gh', ['pr', 'merge', '7', method], { lane: 'TV-INT', cwd });
        assert.equal(r.status, 1, `${name} ${method}`);
        assert.match(r.stderr, /MERGE_POLICY_UNDETERMINED/, name);
        assert.match(r.stderr, re, name);
      }
      assert.equal(blocked().pop().mergePolicy, 'undeterminable');
    }
  });

  it('a command that is not a merge passes through untouched, whatever the checkout configures', async () => {
    const cwd = checkout('passthrough', { mergeMethods: ['squash'] });
    const before = ghCalls().length;
    const r = await run('gh', ['pr', 'view', '7'], { lane: 'TV-Lane-A', cwd });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ghCalls()[before].args, ['pr', 'view', '7']);
  });
});

describe('#4404: the generated curl wrapper, against an isolated REST stand-in', () => {
  it('\u00a71 an unrestricted squash-only repository over REST: squash reaches the server; the server\'s 405 for merge is curl\'s own exit, once', async () => {
    const cwd = checkout('curl-unrestricted', { origin: `http://127.0.0.1:${api.port}/acme/widgets.git` });
    const url = `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`;
    api.supported = ['squash'];
    try {
      const before = api.puts.length;
      const ok = await run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"squash"}'], { lane: 'TV-INT', cwd });
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(api.puts.length, before + 1);
      assert.match(api.puts[before].body, /"squash"/);
      const refused = await run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"merge"}'], { lane: 'TV-INT', cwd });
      assert.equal(refused.status, 22, 'the server refused; the wrapper passed its answer through');
      assert.doesNotMatch(refused.stderr, /refused \[/);
      assert.equal(api.puts.length, before + 2, 'one request, no retry');
    } finally {
      api.supported = ['merge', 'squash', 'rebase'];
    }
  });

  it('\u00a72 a restricted repository over REST: squash reaches the server; merge and rebase are refused before any request', async () => {
    const cwd = checkout('curl-squash-only', { mergeMethods: ['squash'], origin: `http://127.0.0.1:${api.port}/acme/widgets.git` });
    const url = `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`;
    const before = api.puts.length;
    const ok = await run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"squash"}'], { lane: 'TV-INT', cwd });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(api.puts.length, before + 1);
    assert.equal(api.puts[before].path, '/repos/acme/widgets/pulls/7/merge');
    for (const method of ['merge', 'rebase']) {
      const no = await run('curl', ['-X', 'PUT', url, '-d', `{"merge_method":"${method}"}`], { lane: 'TV-INT', cwd });
      assert.equal(no.status, 1, method);
      assert.match(no.stderr, /curl: refused \[MERGE_METHOD_FORBIDDEN\]/, method);
    }
    assert.equal(api.puts.length, before + 1);
  });

  it('\u00a73 TangleClaw\'s own Integrator over REST: a true merge reaches the server, squash and rebase never do, under a widened checkout policy', async () => {
    // The lane's own floor, not the repository's: the stand-in is not github.com, so the repository it serves is not the TangleClaw repository.
    const cwd = checkout('curl-tc', { mergeMethods: ['merge', 'squash', 'rebase'], origin: `http://127.0.0.1:${api.port}/Jason-Vaughan/TangleClaw.git` });
    const url = `http://127.0.0.1:${api.port}/repos/Jason-Vaughan/TangleClaw/pulls/4404/merge`;
    const before = api.puts.length;
    const ok = await run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"merge","sha":"def456"}'], { lane: 'TC-Lane-INT', cwd });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(api.puts.length, before + 1);
    assert.match(api.puts[before].body, /"merge"/);
    for (const method of ['squash', 'rebase']) {
      const r = await run('curl', ['-X', 'PUT', url, '-d', `{"merge_method":"${method}"}`], { lane: 'TC-Lane-INT', cwd });
      assert.equal(r.status, 1, method);
      assert.match(r.stderr, /TangleClaw's own fleet/, method);
    }
    assert.equal(api.puts.length, before + 1, 'only the true merge reached the server');
  });

  it('a Builder\'s REST merge is refused for the role and never reaches the server', async () => {
    const cwd = checkout('curl-builder', { mergeMethods: ['squash'], origin: `http://127.0.0.1:${api.port}/acme/widgets.git` });
    const before = api.puts.length;
    const r = await run('curl', ['-X', 'PUT', `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`, '-d', '{"merge_method":"squash"}'], { lane: 'TV-Lane-B', cwd });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /MERGE_ROLE_FORBIDDEN/);
    assert.equal(api.puts.length, before);
  });
});

describe('#4404 corrections (A-691-4449-1; PRR-B), run for real: named conventions, URL and environment targets, boundaries, selections', () => {
  it('refuses standalone merges without a pinned service even if the input claims permission', async () => {
    const input = { lane: 'Widgets', commandText: 'gh pr merge 7 --merge', mayMergePrs: true,
      mergePolicy: { kind: 'unrestricted', target: 'github.com/acme/widgets' } };
    for (const origin of [null, 'https://untrusted.invalid:3000']) {
      assert.equal((await guard.evaluateWrapper(input, origin)).code, 'MERGE_ROLE_FORBIDDEN');
    }
  });

  it('a verified grant requires the same standalone lane, repository and an ordinary merge', () => {
    const target = 'github.com/acme/widgets';
    const input = { commandText: 'gh pr merge 7 --merge', lane: 'Widgets', mergePolicy: { kind: 'unrestricted', target } };
    const grant = { effective: true, lane: input.lane, target };
    assert.equal(guard.evaluateMergeRoleGuard(input, grant).ok, true);
    for (const change of [{ role: 'builder' }, { lane: 'Different' }, { mergePolicy: undefined },
      { commandText: 'gh pr merge 7 --admin' }, { commandText: 'gh pr merge 7 --auto' }]) {
      assert.equal(guard.evaluateMergeRoleGuard({ ...input, ...change }, grant).code, 'MERGE_ROLE_FORBIDDEN');
    }
    for (const lane of ['Fleet-Lane-A', 'Fleet-PRR-A', 'Fleet-Obsr', 'Fleet-Arc', 'Fleet-PM', 'Fleet-Coordinator']) {
      assert.equal(guard.evaluateMergeRoleGuard({ ...input, lane }, { ...grant, lane }).code, 'MERGE_ROLE_FORBIDDEN');
    }
    assert.equal(guard.evaluateMergeRoleGuard(input, { ...grant, target: 'elsewhere/widgets' }).ok, false);
  });

  function grant(lane, cwd, target = 'github.com/acme/widgets') {
    api.grant = { projectId: 23, effective: true, rootDigest: guard.checkoutDigest(cwd), lane, target };
  }

  it('checks the server again after revocation and refuses a stale launch or a different checkout', async () => {
    const lane = 'Widgets';
    const cwd = checkout('operator-permission', { raw: '{"mayMergePrs":true}' });
    const merge = (dir = cwd, env) => run('gh', ['pr', 'merge', '7', '--merge'], { cwd: dir, lane, env });
    api.grant = null;
    assert.match((await merge()).stderr, /MERGE_ROLE_FORBIDDEN/);
    grant(lane, cwd);
    assert.equal((await merge()).status, 0);
    assert.match((await merge(cwd, { TANGLECLAW_LAUNCH_ID: 'old' })).stderr, /MERGE_ROLE_FORBIDDEN/);
    assert.match((await merge(checkout('other-registration'))).stderr, /MERGE_ROLE_FORBIDDEN/);
    api.grant.effective = false;
    assert.match((await merge()).stderr, /MERGE_ROLE_FORBIDDEN/);
  });

  it('curl rechecks a revoked standalone grant before forwarding another PUT', async () => {
    const origin = `http://127.0.0.1:${api.port}/acme/widgets.git`;
    const cwd = checkout('curl-revocation', { origin });
    const lane = 'Widgets';
    const args = ['-X', 'PUT', `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`, '-d', '{"merge_method":"merge"}'];
    const before = api.puts.length;
    grant(lane, cwd, guard.repoFromOriginUrl(origin));
    assert.equal((await run('curl', args, { lane, cwd })).status, 0);
    api.grant.effective = false;
    assert.match((await run('curl', args, { lane, cwd })).stderr, /MERGE_ROLE_FORBIDDEN/);
    assert.equal(api.puts.length, before + 1);
  });

  for (const [lane, limit] of [['TiLT-v2', ['merge']], ['Monad-1', ['merge', 'squash']]]) {
    it(`\u00a71 ${lane} over gh: absent, broader, narrower and disjoint lists intersect with its convention, and the log says so`, async () => {
      const lists = { absent: undefined, broader: ['merge', 'squash', 'rebase'], narrower: ['merge'], disjoint: limit.includes('squash') ? ['rebase'] : ['squash'] };
      for (const [name, list] of Object.entries(lists)) {
        const cwd = checkout(`named-${lane.replace(/\W/g, '-')}-${name}`, list === undefined ? {} : { mergeMethods: list });
        grant(lane, cwd);
        const expected = list === undefined ? limit : limit.filter((m) => list.includes(m));
        for (const method of guard.MERGE_METHODS) {
          const before = ghCalls().length;
          const r = await run('gh', ['pr', 'merge', '7', `--${method}`], { lane, cwd });
          if (expected.includes(method)) {
            assert.equal(r.status, 0, `${lane} ${name} --${method}: ${r.stderr}`);
            assert.equal(ghCalls().length, before + 1, `${lane} ${name} --${method} reached gh once`);
          } else {
            assert.equal(r.status, 1, `${lane} ${name} --${method}`);
            assert.match(r.stderr, /MERGE_METHOD_FORBIDDEN/, `${lane} ${name} --${method}`);
            assert.equal(ghCalls().length, before, `${lane} ${name} --${method} never reached gh`);
          }
        }
        const none = await run('gh', ['pr', 'merge', '7'], { lane, cwd });
        assert.equal(none.status, 1, `${lane} ${name}: a method must be named`);
        assert.match(none.stderr, /MERGE_METHOD_AMBIGUOUS/);
        const last = blocked().filter((b) => b.lane === lane).pop();
        assert.match(last.mergePolicyBasis, /standalone-named/, `${lane} ${name}`);
        assert.match(last.mergePolicySource, /standalone-convention/, `${lane} ${name}`);
        if (list !== undefined) assert.match(last.mergePolicySource, /project-config/, `${lane} ${name}: the list is a consulted source`);
      }
    });
  }

  /**
   * The curl matrix: for one lane and one checkout list, every method's body is sent once and the
   * stand-in counts what arrived. `allowed` is what the convention and the list together leave.
   * @param {{lane: string, name: string, list?: string[], allowed: string[], refusal: RegExp}} row
   */
  async function curlMatrixRow(row) {
    const origin = `http://127.0.0.1:${api.port}/acme/widgets.git`;
    const url = `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`;
    const cwd = checkout(`curl-${row.lane.replace(/\W/g, '-')}-${row.name}`, row.list === undefined ? { origin } : { origin, mergeMethods: row.list });
    grant(row.lane, cwd, guard.repoFromOriginUrl(origin));
    const before = api.puts.length;
    let reached = 0;
    for (const method of guard.MERGE_METHODS) {
      const r = await run('curl', ['-X', 'PUT', url, '-d', `{"merge_method":"${method}"}`], { lane: row.lane, cwd });
      const label = `${row.lane} ${row.name} ${method}`;
      if (row.allowed.includes(method)) {
        reached++;
        assert.equal(r.status, 0, `${label}: ${r.stderr}`);
        assert.equal(api.puts.length, before + reached, `${label} reached the stand-in once`);
        assert.match(api.puts[before + reached - 1].body, new RegExp(`"${method}"`), label);
      } else {
        assert.equal(r.status, 1, label);
        assert.match(r.stderr, /MERGE_METHOD_FORBIDDEN/, label);
        assert.match(r.stderr, row.refusal, label);
        assert.equal(api.puts.length, before + reached, `${label} never reached the stand-in`);
      }
    }
    const none = await run('curl', ['-X', 'PUT', url], { lane: row.lane, cwd });
    assert.equal(none.status, 1, `${row.lane} ${row.name}: a method must be named`);
    assert.match(none.stderr, /MERGE_METHOD_AMBIGUOUS/, `${row.lane} ${row.name} unnamed`);
    const two = await run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"merge","merge_method":"squash"}'], { lane: row.lane, cwd });
    assert.equal(two.status, 1, `${row.lane} ${row.name}: two methods`);
    assert.match(two.stderr, /MERGE_METHOD_AMBIGUOUS/, `${row.lane} ${row.name} doubled`);
    assert.equal(api.puts.length, before + row.allowed.length, `${row.lane} ${row.name}: exactly the allowed bodies arrived`);
    const last = blocked().pop();
    assert.equal(last.lane, row.lane);
    assert.match(last.mergePolicyBasis, row.basis, `${row.lane} ${row.name} basis`);
    assert.equal(last.mergeTarget, '127.0.0.1:' + api.port + '/acme/widgets');
  }

  const TILT = /TiLT v2 merges only via --merge/;
  const MONAD = /Monad-1 merges only via --merge or --squash/;
  const NAMED = /standalone-named/;
  const LISTED = /^standalone-restricted$/;
  for (const row of [
    { lane: 'TiLT-v2', name: 'absent', list: undefined, allowed: ['merge'], refusal: TILT, basis: NAMED },
    { lane: 'TiLT-v2', name: 'wider', list: ['merge', 'squash', 'rebase'], allowed: ['merge'], refusal: TILT, basis: NAMED },
    { lane: 'TiLT-v2', name: 'narrower', list: ['merge'], allowed: ['merge'], refusal: TILT, basis: NAMED },
    { lane: 'TiLT-v2', name: 'disjoint', list: ['squash'], allowed: [], refusal: /no method satisfies every applicable restriction|TiLT v2 merges only via --merge/, basis: NAMED },
    { lane: 'Monad-1', name: 'absent', list: undefined, allowed: ['merge', 'squash'], refusal: MONAD, basis: NAMED },
    { lane: 'Monad-1', name: 'wider', list: ['merge', 'squash', 'rebase'], allowed: ['merge', 'squash'], refusal: MONAD, basis: NAMED },
    { lane: 'Monad-1', name: 'narrower', list: ['squash'], allowed: ['squash'], refusal: /this target's policy allows --squash|Monad-1 merges only/, basis: NAMED },
    { lane: 'Monad-1', name: 'disjoint', list: ['rebase'], allowed: [], refusal: /no method satisfies every applicable restriction|Monad-1 merges only/, basis: NAMED },
    { lane: 'TV-INT', name: 'all-three', list: ['merge', 'squash', 'rebase'], allowed: ['merge', 'squash', 'rebase'], refusal: /never/, basis: LISTED }
  ]) {
    it(`\u00a71 curl matrix: ${row.lane} with the checkout list ${row.name} allows [${row.allowed.join(', ')}] and refuses an unnamed or doubled method`, async () => {
      await curlMatrixRow(row);
    });
  }

  it('\u00a71 curl, ordinary Integrator, absent/null policy: unrestricted, so a missing or doubled method passes through once as the repository\'s own business', async () => {
    const origin = `http://127.0.0.1:${api.port}/acme/widgets.git`;
    const url = `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`;
    for (const [name, opts] of [['absent', { origin }], ['null', { origin, mergeMethods: null }]]) {
      const cwd = checkout(`curl-ordinary-${name}`, opts);
      const before = api.puts.length;
      for (const method of guard.MERGE_METHODS) assert.equal((await run('curl', ['-X', 'PUT', url, '-d', `{"merge_method":"${method}"}`], { lane: 'TV-INT', cwd })).status, 0, `${name} ${method}`);
      const none = await run('curl', ['-X', 'PUT', url], { lane: 'TV-INT', cwd });
      assert.equal(none.status, 0, `${name}: no method named, the repository decides: ${none.stderr}`);
      const two = await run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"merge","merge_method":"squash"}'], { lane: 'TV-INT', cwd });
      assert.equal(two.status, 0, `${name}: two methods under no restriction pass through unchanged, once`);
      assert.equal(api.puts.length, before + 5, `${name}: five requests, five arrivals`);
      assert.match(api.puts[before + 4].body, /"merge","merge_method":"squash"/, `${name}: the body arrived as written`);
    }
  });

  it('\u00a72 a pull-request URL, GH_REPO and GH_HOST are target evidence: the same repository applies the policy, another is refused, disagreement is refused', async () => {
    const cwd = checkout('evidence', { mergeMethods: ['squash'] });
    const before = ghCalls().length;
    const same = await run('gh', ['pr', 'merge', 'https://github.com/acme/widgets/pull/7', '--squash'], { lane: 'TV-INT', cwd, supported: ['squash'] });
    assert.equal(same.status, 0, same.stderr);
    const envSame = await run('gh', ['pr', 'merge', '7', '--squash'], { lane: 'TV-INT', cwd, supported: ['squash'], env: { GH_REPO: 'acme/widgets' } });
    assert.equal(envSame.status, 0, envSame.stderr);
    assert.equal(ghCalls().length, before + 2);
    for (const [args, env, re] of [
      [['pr', 'merge', 'https://github.com/other/repo/pull/7', '--squash'], {}, /names repository github\.com\/other\/repo/],
      [['pr', 'merge', '7', '--squash'], { GH_REPO: 'other/repo' }, /via GH_REPO/],
      [['pr', 'merge', '7', '--repo', 'acme/widgets', '--squash'], { GH_REPO: 'other/repo' }, /target evidence conflicts/],
      [['pr', 'merge', 'https://github.com/acme/widgets/pull/7', '--repo', 'other/repo', '--squash'], {}, /target evidence conflicts/],
      [['pr', 'merge', '7', '--repo', 'acme/widgets', '--squash'], { GH_HOST: 'ghe.example' }, /names repository ghe\.example\/acme\/widgets/],
      [['pr', 'merge', '7', '--repo', 'Jason-Vaughan/TangleClaw', '--merge'], { GH_HOST: 'ghe.example' }, /names repository ghe\.example\/Jason-Vaughan\/TangleClaw/]
    ]) {
      const r = await run('gh', args, { lane: 'TV-INT', cwd, env });
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, /MERGE_POLICY_UNDETERMINED/, args.join(' '));
      assert.match(r.stderr, re, args.join(' '));
    }
    assert.equal(ghCalls().length, before + 2, 'nothing else reached gh');
    const last = blocked().pop();
    assert.equal(last.mergePolicy, 'undeterminable');
    assert.deepEqual(last.mergeTargetEvidence, ['flag'], 'source labels only');
    assert.equal(last.mergeTarget, 'ghe.example/Jason-Vaughan/TangleClaw', 'the resolved identity is kept apart from the evidence labels');
    const raw = await run('gh', ['pr', 'merge', '7', '--repo', 'acme/widgets', '--squash'], { lane: 'TV-INT', cwd, env: { GH_REPO: 'not a repository at all' } });
    assert.equal(raw.status, 1);
    assert.match(raw.stderr, /target evidence conflicts/);
    const rawRecord = blocked().pop();
    assert.deepEqual(rawRecord.mergeTargetEvidence, ['flag', 'env']);
    assert.doesNotMatch(JSON.stringify(rawRecord), /not a repository at all/, 'the raw environment value appears nowhere in the record');
    assert.equal(ghCalls().length, before + 2, 'still nothing else reached gh');
  });

  it('\u00a72 the project file is read within the checkout git reports (direct resolver call): a nested checkout inherits nothing, a subdirectory reads its own root\'s file', () => {
    const ACME_ORIGIN = 'git@github.com:acme/widgets.git';
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4449-nest-'));
    try {
      const outer = path.join(base, 'outer');
      fs.mkdirSync(path.join(outer, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(outer, '.tangleclaw', 'project.json'), JSON.stringify({ mergeMethods: ['squash'] }));
      initRepo(outer, ['-q']);
      execFileSync('git', ['-C', outer, 'remote', 'add', 'origin', ACME_ORIGIN]);
      const inner = path.join(outer, 'vendor', 'inner');
      fs.mkdirSync(inner, { recursive: true });
      initRepo(inner, ['-q']);
      execFileSync('git', ['-C', inner, 'remote', 'add', 'origin', 'https://github.com/other/inner.git']);
      const innerPolicy = guard.resolveMergePolicy({ cwd: inner, commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT' });
      assert.deepEqual([innerPolicy.kind, innerPolicy.target, innerPolicy.configFile], ['unrestricted', 'github.com/other/inner', null], 'the inner checkout has no file and inherits none');
      const sub = path.join(outer, 'src', 'deep');
      fs.mkdirSync(sub, { recursive: true });
      const subPolicy = guard.resolveMergePolicy({ cwd: sub, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT' });
      assert.deepEqual([subPolicy.kind, subPolicy.methods, subPolicy.target], ['restricted', ['squash'], 'github.com/acme/widgets'], 'a plain subdirectory reads its checkout\'s file');
      fs.mkdirSync(path.join(inner, '.tangleclaw'));
      fs.writeFileSync(path.join(inner, '.tangleclaw', 'project.json'), JSON.stringify({ mergeMethods: ['merge'] }));
      assert.deepEqual(guard.resolveMergePolicy({ cwd: inner, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT' }).methods, ['merge'], 'its own file, once it has one');
      const outside = guard.resolveMergePolicy({ cwd: base, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT' });
      assert.equal(outside.kind, 'undeterminable', 'outside any checkout there is no origin, so no target');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('\u00a72 a nested checkout inherits nothing: its Integrator is unrestricted while the enclosing checkout\'s subdirectory stays restricted', async () => {
    const outer = checkout('nest-outer', { mergeMethods: ['squash'] });
    const inner = path.join(outer, 'vendor', 'inner');
    fs.mkdirSync(inner, { recursive: true });
    initRepo(inner, ['-q']);
    execFileSync('git', ['-C', inner, 'remote', 'add', 'origin', 'https://github.com/other/inner.git']);
    const before = ghCalls().length;
    const innerRun = await run('gh', ['pr', 'merge', '7', '--rebase'], { lane: 'TV-INT', cwd: inner });
    assert.equal(innerRun.status, 0, `inner: no file of its own, nothing inherited: ${innerRun.stderr}`);
    const sub = path.join(outer, 'src');
    fs.mkdirSync(sub);
    const r = await run('gh', ['pr', 'merge', '7', '--rebase'], { lane: 'TV-INT', cwd: sub });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /MERGE_METHOD_FORBIDDEN/);
    assert.equal(ghCalls().length, before + 1);
  });

  it('\u00a73 selections are read off argument boundaries in both wrappers: text is not a selection, two methods are ambiguous, the log keeps only the merge-relevant arguments', async () => {
    const cwd = checkout('boundaries', { mergeMethods: ['merge'] });
    const before = ghCalls().length;
    const ok = await run('gh', ['pr', 'merge', '7', '--merge', '--body', 'we usually --squash here', '--subject', 'rebase notes'], { lane: 'TV-INT', cwd });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(ghCalls()[before].args, ['pr', 'merge', '7', '--merge', '--body', 'we usually --squash here', '--subject', 'rebase notes'], 'forwarded exactly as given');
    const two = await run('gh', ['pr', 'merge', '7', '--merge', '--squash'], { lane: 'TV-INT', cwd });
    assert.equal(two.status, 1);
    assert.match(two.stderr, /MERGE_METHOD_AMBIGUOUS/);
    assert.match(two.stderr, /conflicting merge methods/);
    const body = await run('gh', ['pr', 'merge', '7', '--squash', '--body', 'private text'], { lane: 'TV-INT', cwd });
    assert.equal(body.status, 1);
    const last = blocked().pop();
    assert.equal(last.commandText, 'gh pr merge 7 --squash');
    assert.equal(last.withheldArguments, 2);
    assert.doesNotMatch(JSON.stringify(last), /private text/);
    const origin = `http://127.0.0.1:${api.port}/acme/widgets.git`;
    const curlCwd = checkout('boundaries-curl', { origin, mergeMethods: ['merge'] });
    const url = `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`;
    const puts = api.puts.length;
    const c = await run('curl', ['-X', 'PUT', url, '-H', 'Authorization: token SECRET', '-d', '{"merge_method":"squash","commit_title":"private"}'], { lane: 'TV-INT', cwd: curlCwd });
    assert.equal(c.status, 1);
    assert.match(c.stderr, /MERGE_METHOD_FORBIDDEN/);
    assert.equal(api.puts.length, puts, 'never reached the server');
    const clast = blocked().pop();
    assert.doesNotMatch(JSON.stringify(clast), /SECRET|private/);
    assert.match(clast.commandText, /^curl -X PUT http:\/\/127\.0\.0\.1:\d+\/repos\/acme\/widgets\/pulls\/7\/merge -d \{"merge_method":"squash"\}$/);
    assert.equal(ghCalls().length, before + 1);
  });
  it('\u00a72 only the checkout\'s top-level setting governs the wrapper: a subdirectory\'s own empty, broader or conflicting project file changes nothing; a separate nested checkout is independent (A-691-4449-2)', async () => {
    const outer = checkout('top-level-only', { mergeMethods: ['squash'] });
    const before = ghCalls().length;
    let reached = 0;
    for (const [name, own] of [['empty', '{}'], ['broader', JSON.stringify({ mergeMethods: ['merge', 'squash', 'rebase'] })], ['conflicting', JSON.stringify({ mergeMethods: ['rebase'] })]]) {
      const sub = path.join(outer, 'src', name);
      fs.mkdirSync(path.join(sub, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(sub, '.tangleclaw', 'project.json'), own);
      for (const cwd of [outer, sub]) {
        const where = `${name} from ${cwd === outer ? 'the root' : 'the subdirectory'}`;
        const rebase = await run('gh', ['pr', 'merge', '7', '--rebase'], { lane: 'TV-INT', cwd });
        assert.equal(rebase.status, 1, `${where}: ${rebase.stderr}`);
        assert.match(rebase.stderr, /MERGE_METHOD_FORBIDDEN/, where);
        assert.match(rebase.stderr, /--squash/, `${where}: the top-level list is the one named`);
        const squash = await run('gh', ['pr', 'merge', '7', '--squash'], { lane: 'TV-INT', cwd, supported: ['squash'] });
        assert.equal(squash.status, 0, `${where}: ${squash.stderr}`);
        reached++;
      }
    }
    assert.equal(ghCalls().length, before + reached, 'each permitted squash reached gh once, nothing else did');
    const inner = path.join(outer, 'vendor', 'inner');
    fs.mkdirSync(path.join(inner, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(inner, '.tangleclaw', 'project.json'), JSON.stringify({ mergeMethods: ['rebase'] }));
    initRepo(inner, ['-q']);
    execFileSync('git', ['-C', inner, 'remote', 'add', 'origin', 'https://github.com/other/inner.git']);
    const innerRebase = await run('gh', ['pr', 'merge', '7', '--rebase'], { lane: 'TV-INT', cwd: inner });
    assert.equal(innerRebase.status, 0, `a nested checkout's own top level is its own boundary: ${innerRebase.stderr}`);
    const innerSquash = await run('gh', ['pr', 'merge', '7', '--squash'], { lane: 'TV-INT', cwd: inner });
    assert.equal(innerSquash.status, 1, 'and its own list binds it');
    assert.match(innerSquash.stderr, /MERGE_METHOD_FORBIDDEN/);
  });

  it('\u00a73 descriptive arguments are inert through both wrappers: a subject "api" keeps its method, a field or body quoting a command or a method selects nothing, a field given twice is ambiguous; the log keeps none of the text', async () => {
    const squashOnly = checkout('inert-squash', { mergeMethods: ['squash'] });
    const mergeOnly = checkout('inert-merge', { mergeMethods: ['merge'] });
    const before = ghCalls().length;
    const ok = await run('gh', ['pr', 'merge', '7', '--squash', '--subject', 'api'], { lane: 'TV-INT', cwd: squashOnly, supported: ['squash'] });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(ghCalls()[before].args, ['pr', 'merge', '7', '--squash', '--subject', 'api'], 'forwarded exactly as given');
    const no = await run('gh', ['pr', 'merge', '7', '--squash', '--subject', 'api'], { lane: 'TV-INT', cwd: mergeOnly });
    assert.equal(no.status, 1);
    assert.match(no.stderr, /MERGE_METHOD_FORBIDDEN/, 'the selection is kept: forbidden, never ambiguous');
    assert.doesNotMatch(no.stderr, /MERGE_METHOD_AMBIGUOUS/);
    let last = blocked().pop();
    assert.equal(last.commandText, 'gh pr merge 7 --squash');
    assert.equal(last.withheldArguments, 2);
    const apiArgs = ['api', '-X', 'PUT', 'repos/acme/widgets/pulls/7/merge', '-f', 'merge_method=merge', '-f', 'commit_message=gh pr merge 7 --squash'];
    const apiOk = await run('gh', apiArgs, { lane: 'TV-INT', cwd: mergeOnly });
    assert.equal(apiOk.status, 0, apiOk.stderr);
    assert.deepEqual(ghCalls()[before + 1].args, apiArgs, 'forwarded exactly as given');
    const apiNo = await run('gh', apiArgs, { lane: 'TV-INT', cwd: squashOnly });
    assert.equal(apiNo.status, 1);
    assert.match(apiNo.stderr, /MERGE_METHOD_FORBIDDEN/);
    last = blocked().pop();
    assert.equal(last.commandText, 'gh api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge');
    assert.doesNotMatch(JSON.stringify(last), /commit_message|gh pr merge 7/, 'the quoted command in the field appears nowhere; the refusal may name the allowed --squash');
    assert.equal(ghCalls().length, before + 2, 'nothing else reached gh');
    const origin = `http://127.0.0.1:${api.port}/acme/widgets.git`;
    const url = `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`;
    const body = '{"merge_method":"merge","commit_message":"we discussed merge_method=squash before"}';
    const curlMerge = checkout('inert-curl-merge', { origin, mergeMethods: ['merge'] });
    const puts = api.puts.length;
    const c = await run('curl', ['-X', 'PUT', url, '-d', body], { lane: 'TV-INT', cwd: curlMerge });
    assert.equal(c.status, 0, c.stderr);
    assert.equal(api.puts.length, puts + 1);
    assert.equal(api.puts[puts].body, body, 'the body reaches the server byte for byte');
    const curlSquash = checkout('inert-curl-squash', { origin, mergeMethods: ['squash'] });
    const cno = await run('curl', ['-X', 'PUT', url, '-d', body], { lane: 'TV-INT', cwd: curlSquash });
    assert.equal(cno.status, 1);
    assert.match(cno.stderr, /MERGE_METHOD_FORBIDDEN/);
    assert.match(cno.stderr, /--merge is forbidden/);
    last = blocked().pop();
    assert.doesNotMatch(JSON.stringify(last), /discussed|commit_message/);
    assert.match(last.commandText, /-d \{"merge_method":"merge"\}$/);
    const twice = await run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"merge","merge_method":"merge"}'], { lane: 'TV-INT', cwd: curlMerge });
    assert.equal(twice.status, 1);
    assert.match(twice.stderr, /MERGE_METHOD_AMBIGUOUS/);
    assert.match(twice.stderr, /given more than once/);
    assert.equal(api.puts.length, puts + 1, 'neither refusal reached the server');
  });

  it('\u00a72 an explicit target the guard cannot read never defaults to the checkout through the wrapper: refused with no value in the log; agreeing flags are one target, differing ones conflict; a single-label host matches its origin (PRR-A)', async () => {
    const cwd = checkout('explicit-targets', { mergeMethods: ['merge'] });
    const before = ghCalls().length;
    for (const [args, kept] of [
      [['pr', 'merge', '7', '--merge', '--repo', 'bad value'], 'gh pr merge 7 --merge --repo (unreadable)'],
      [['pr', 'merge', '7', '--merge', '--repo=acme'], 'gh pr merge 7 --merge --repo=(unreadable)'],
      [['pr', 'merge', '7', '--merge', '-R'], 'gh pr merge 7 --merge -R (unreadable)']
    ]) {
      const r = await run('gh', args, { lane: 'TV-INT', cwd });
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, /MERGE_POLICY_UNDETERMINED/, args.join(' '));
      assert.match(r.stderr, /cannot be read as host\/owner\/name/, args.join(' '));
      const last = blocked().pop();
      assert.equal(last.commandText, kept, args.join(' '));
      assert.deepEqual(last.mergeTargetEvidence, ['flag'], args.join(' '));
      assert.equal(last.mergeTarget, null, `${args.join(' ')}: no target the checkout could stand in for`);
      assert.doesNotMatch(JSON.stringify(last), /bad value/, args.join(' '));
    }
    assert.equal(ghCalls().length, before, 'nothing reached gh');
    const agree = await run('gh', ['pr', 'merge', '7', '--merge', '--repo', 'acme/widgets', '-R', 'ACME/Widgets'], { lane: 'TV-INT', cwd });
    assert.equal(agree.status, 0, agree.stderr);
    const differ = await run('gh', ['pr', 'merge', '7', '--merge', '--repo', 'acme/widgets', '-R', 'acme/gadgets'], { lane: 'TV-INT', cwd });
    assert.equal(differ.status, 1);
    assert.match(differ.stderr, /target evidence conflicts/);
    assert.deepEqual(blocked().pop().mergeTargetEvidence, ['flag', 'flag']);
    const single = checkout('single-label-host', { origin: 'https://ghe/acme/widgets.git', mergeMethods: ['squash'] });
    const matched = await run('gh', ['pr', 'merge', '7', '--rebase', '--repo', 'ghe/acme/widgets'], { lane: 'TV-INT', cwd: single });
    assert.equal(matched.status, 1);
    assert.match(matched.stderr, /MERGE_METHOD_FORBIDDEN/, 'the single-label host matched the origin, so the checkout\'s own list applied');
    assert.match(matched.stderr, /--squash/);
    const elsewhere = await run('gh', ['pr', 'merge', '7', '--rebase', '--repo', 'ghe/acme/gadgets'], { lane: 'TV-INT', cwd: single });
    assert.equal(elsewhere.status, 1);
    assert.match(elsewhere.stderr, /names repository ghe\/acme\/gadgets/);
    assert.equal(ghCalls().length, before + 1, 'only the agreeing merge reached gh');
  });
  it('\u00a72 the inherited repository option before merge, and gh api on the inherited repository, go through the same guard: role first, then target agreement and the checkout\'s restriction (PRR-B)', async () => {
    const squashOnly = checkout('inherited-squash', { mergeMethods: ['squash'] });
    const mergeOnly = checkout('inherited-merge', { mergeMethods: ['merge'] });
    const before = ghCalls().length;
    for (const head of [['pr', '-R', 'acme/widgets', 'merge'], ['pr', '--repo', 'acme/widgets', 'merge'], ['pr', '--repo=acme/widgets', 'merge'], ['pr', '-Racme/widgets', 'merge']]) {
      const args = [...head, '7', '--squash'];
      const builder = await run('gh', args, { lane: 'TC-Lane-A', cwd: squashOnly });
      assert.equal(builder.status, 1, `${args.join(' ')}: a Builder never reaches gh`);
      assert.match(builder.stderr, /MERGE_ROLE_FORBIDDEN/, args.join(' '));
      const ok = await run('gh', args, { lane: 'TV-INT', cwd: squashOnly, supported: ['squash'] });
      assert.equal(ok.status, 0, `${args.join(' ')}: ${ok.stderr}`);
      const no = await run('gh', args, { lane: 'TV-INT', cwd: mergeOnly });
      assert.equal(no.status, 1, args.join(' '));
      assert.match(no.stderr, /MERGE_METHOD_FORBIDDEN/, args.join(' '));
    }
    const calls = ghCalls();
    assert.equal(calls.length, before + 4, 'exactly the four permitted squashes reached gh');
    assert.deepEqual(calls[before].args, ['pr', '-R', 'acme/widgets', 'merge', '7', '--squash'], 'forwarded exactly as given');
    const other = await run('gh', ['pr', '-R', 'other/repo', 'merge', '7', '--squash'], { lane: 'TV-INT', cwd: squashOnly });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /MERGE_POLICY_UNDETERMINED/);
    assert.match(other.stderr, /names repository github\.com\/other\/repo/);
    const bad = await run('gh', ['pr', '-R', 'bad value', 'merge', '7', '--squash'], { lane: 'TV-INT', cwd: squashOnly });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /cannot be read as host\/owner\/name/);
    let last = blocked().pop();
    assert.equal(last.commandText, 'gh pr -R (unreadable) merge 7 --squash');
    assert.doesNotMatch(JSON.stringify(last), /bad value/);
    const differ = await run('gh', ['pr', '-R', 'acme/widgets', 'merge', '7', '--squash', '--repo', 'acme/gadgets'], { lane: 'TV-INT', cwd: squashOnly });
    assert.equal(differ.status, 1);
    assert.match(differ.stderr, /target evidence conflicts/);
    const placeholders = ['api', '-X', 'PUT', 'repos/{owner}/{repo}/pulls/7/merge', '-f', 'merge_method=merge'];
    const builderApi = await run('gh', placeholders, { lane: 'TC-Lane-A', cwd: mergeOnly });
    assert.equal(builderApi.status, 1);
    assert.match(builderApi.stderr, /MERGE_ROLE_FORBIDDEN/);
    const apiOk = await run('gh', placeholders, { lane: 'TV-INT', cwd: mergeOnly });
    assert.equal(apiOk.status, 0, `the checkout is the inherited repository: ${apiOk.stderr}`);
    assert.deepEqual(ghCalls()[before + 4].args, placeholders, 'forwarded exactly as given, placeholders included');
    const apiNo = await run('gh', placeholders, { lane: 'TV-INT', cwd: squashOnly });
    assert.equal(apiNo.status, 1);
    assert.match(apiNo.stderr, /MERGE_METHOD_FORBIDDEN/);
    const apiEnv = await run('gh', placeholders, { lane: 'TV-INT', cwd: mergeOnly, env: { GH_REPO: 'other/repo' } });
    assert.equal(apiEnv.status, 1);
    assert.match(apiEnv.stderr, /via GH_REPO/);
    last = blocked().pop();
    assert.deepEqual(last.mergeTargetEvidence, ['env']);
    assert.equal(ghCalls().length, before + 5, 'nothing else reached gh');
  });
  it('\u00a72 the repository option before the subcommand goes through the same guard on both forms: role first, then target agreement and the checkout\'s restriction (PRR-B)', async () => {
    const squashOnly = checkout('leading-squash', { mergeMethods: ['squash'] });
    const mergeOnly = checkout('leading-merge', { mergeMethods: ['merge'] });
    const before = ghCalls().length;
    const placeholders = ['api', '-X', 'PUT', 'repos/{owner}/{repo}/pulls/7/merge', '-f', 'merge_method=merge'];
    for (const lead of [['-R', 'acme/widgets'], ['--repo', 'acme/widgets'], ['--repo=acme/widgets'], ['-Racme/widgets']]) {
      const pr = [...lead, 'pr', 'merge', '7', '--squash'];
      const builder = await run('gh', pr, { lane: 'TC-Lane-A', cwd: squashOnly });
      assert.equal(builder.status, 1, `${pr.join(' ')}: a Builder never reaches gh`);
      assert.match(builder.stderr, /MERGE_ROLE_FORBIDDEN/, pr.join(' '));
      const ok = await run('gh', pr, { lane: 'TV-INT', cwd: squashOnly, supported: ['squash'] });
      assert.equal(ok.status, 0, `${pr.join(' ')}: ${ok.stderr}`);
      const no = await run('gh', pr, { lane: 'TV-INT', cwd: mergeOnly });
      assert.equal(no.status, 1, pr.join(' '));
      assert.match(no.stderr, /MERGE_METHOD_FORBIDDEN/, pr.join(' '));
      const api = [...lead, ...placeholders];
      const builderApi = await run('gh', api, { lane: 'TC-Lane-A', cwd: mergeOnly });
      assert.equal(builderApi.status, 1, api.join(' '));
      assert.match(builderApi.stderr, /MERGE_ROLE_FORBIDDEN/, api.join(' '));
      const apiOk = await run('gh', api, { lane: 'TV-INT', cwd: mergeOnly });
      assert.equal(apiOk.status, 0, `${api.join(' ')}: ${apiOk.stderr}`);
      const apiNo = await run('gh', api, { lane: 'TV-INT', cwd: squashOnly });
      assert.equal(apiNo.status, 1, api.join(' '));
      assert.match(apiNo.stderr, /MERGE_METHOD_FORBIDDEN/, api.join(' '));
    }
    const calls = ghCalls();
    assert.equal(calls.length, before + 8, 'exactly the eight permitted requests reached gh');
    assert.deepEqual(calls[before].args, ['-R', 'acme/widgets', 'pr', 'merge', '7', '--squash'], 'forwarded exactly as given');
    assert.deepEqual(calls[before + 1].args, ['-R', 'acme/widgets', ...placeholders], 'forwarded exactly as given, placeholders included');
    const other = await run('gh', ['-R', 'other/repo', ...placeholders], { lane: 'TV-INT', cwd: mergeOnly });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /MERGE_POLICY_UNDETERMINED/);
    assert.match(other.stderr, /names repository github\.com\/other\/repo/);
    const bad = await run('gh', ['-R', 'bad value', 'pr', 'merge', '7', '--squash'], { lane: 'TV-INT', cwd: squashOnly });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /cannot be read as host\/owner\/name/);
    let last = blocked().pop();
    assert.equal(last.commandText, 'gh -R (unreadable) pr merge 7 --squash');
    assert.deepEqual([last.mergeTargetEvidence, last.mergeTarget], [['flag'], null]);
    assert.doesNotMatch(JSON.stringify(last), /bad value/);
    const differ = await run('gh', ['-R', 'acme/gadgets', 'api', '-X', 'PUT', 'repos/acme/widgets/pulls/7/merge', '-f', 'merge_method=merge'], { lane: 'TV-INT', cwd: mergeOnly });
    assert.equal(differ.status, 1);
    assert.match(differ.stderr, /target evidence conflicts/);
    last = blocked().pop();
    assert.deepEqual(last.mergeTargetEvidence, ['flag', 'path']);
    const view = await run('gh', ['-R', 'acme/widgets', 'pr', 'view', '7'], { lane: 'TC-Lane-A', cwd: mergeOnly });
    assert.equal(view.status, 0, `a non-merge with a leading option is forwarded for any role: ${view.stderr}`);
    assert.deepEqual(ghCalls().pop().args, ['-R', 'acme/widgets', 'pr', 'view', '7']);
    assert.equal(ghCalls().length, before + 9, 'nothing else reached gh');
  });
});

describe('#4404 corrections (A-691-4449-3), run for real: an explicit API host on an inherited identity, and every destination', () => {
  it('\u00a71 --hostname and GH_HOST on the placeholders: the checkout on that host keeps its list, another host and an unreadable one are refused, GH_REPO must agree', async () => {
    const ghe = checkout('host-ghe', { mergeMethods: ['merge'], origin: 'https://ghe/acme/widgets.git' });
    const gheSquash = checkout('host-ghe-squash', { mergeMethods: ['squash'], origin: 'https://ghe/acme/widgets.git' });
    const hub = checkout('host-hub', { mergeMethods: ['merge'] });
    const before = ghCalls().length;
    const put = ['-X', 'PUT', 'repos/{owner}/{repo}/pulls/7/merge', '-f', 'merge_method=merge'];
    for (const args of [['--hostname', 'ghe', 'api', ...put], ['api', '--hostname=ghe', ...put], ['api', ...put, '--hostname', 'ghe']]) {
      const builder = await run('gh', args, { lane: 'TC-Lane-A', cwd: ghe });
      assert.equal(builder.status, 1, args.join(' '));
      assert.match(builder.stderr, /MERGE_ROLE_FORBIDDEN/, `${args.join(' ')}: the role check comes first`);
      const ok = await run('gh', args, { lane: 'TV-INT', cwd: ghe });
      assert.equal(ok.status, 0, `${args.join(' ')}: ${ok.stderr}`);
      assert.deepEqual(ghCalls().pop().args, args, 'forwarded exactly as given, host option included');
      const narrowed = await run('gh', args, { lane: 'TV-INT', cwd: gheSquash });
      assert.equal(narrowed.status, 1, args.join(' '));
      assert.match(narrowed.stderr, /MERGE_METHOD_FORBIDDEN/, `${args.join(' ')}: the checkout on that host keeps its list`);
      const elsewhere = await run('gh', args, { lane: 'TV-INT', cwd: hub });
      assert.equal(elsewhere.status, 1, args.join(' '));
      assert.match(elsewhere.stderr, /MERGE_POLICY_UNDETERMINED/, args.join(' '));
      assert.match(elsewhere.stderr, /names API host ghe/, `${args.join(' ')}: the inherited repository is not on that host`);
      assert.match(elsewhere.stderr, /is on github\.com/, args.join(' '));
    }
    assert.equal(ghCalls().length, before + 3, 'the three permitted requests');
    const bad = await run('gh', ['api', '--hostname', 'not a host', ...put], { lane: 'TV-INT', cwd: ghe });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /cannot be read as host\/owner\/name/);
    let last = blocked().pop();
    assert.equal(last.commandText, 'gh api --hostname (unreadable) -X PUT repos/{owner}/{repo}/pulls/7/merge -f merge_method=merge');
    assert.deepEqual([last.mergeTargetEvidence, last.mergeTarget], [['host'], null]);
    assert.doesNotMatch(JSON.stringify(last), /not a host/);
    const envHost = await run('gh', ['api', ...put], { lane: 'TV-INT', cwd: ghe, env: { GH_HOST: 'ghe' } });
    assert.equal(envHost.status, 0, `GH_HOST naming the origin's host: ${envHost.stderr}`);
    assert.deepEqual(ghCalls().pop().args, ['api', ...put]);
    const envOther = await run('gh', ['api', ...put], { lane: 'TV-INT', cwd: hub, env: { GH_HOST: 'ghe' } });
    assert.equal(envOther.status, 1);
    assert.match(envOther.stderr, /names API host ghe/);
    assert.deepEqual(blocked().pop().mergeTargetEvidence, ['host']);
    const disagree = await run('gh', ['--hostname', 'ghe', 'api', ...put], { lane: 'TV-INT', cwd: ghe, env: { GH_REPO: 'acme/widgets' } });
    assert.equal(disagree.status, 1);
    assert.match(disagree.stderr, /target evidence conflicts \(env names github\.com\/acme\/widgets, host names ghe\)/, 'GH_REPO keeps its own host and must agree with the explicit one');
    assert.deepEqual(blocked().pop().mergeTargetEvidence, ['host', 'env']);
    const agree = await run('gh', ['--hostname', 'ghe', 'api', ...put], { lane: 'TV-INT', cwd: ghe, env: { GH_REPO: 'ghe/acme/widgets' } });
    assert.equal(agree.status, 0, agree.stderr);
    const twoHosts = await run('gh', ['--hostname', 'ghe', 'api', ...put], { lane: 'TV-INT', cwd: ghe, env: { GH_HOST: 'other' } });
    assert.equal(twoHosts.status, 1);
    assert.match(twoHosts.stderr, /target evidence conflicts \(host names ghe, host \(GH_HOST\) names other\)/, 'an explicit GH_HOST is host evidence beside --hostname, and the two disagree');
    assert.deepEqual(blocked().pop().mergeTargetEvidence, ['host', 'host']);
    const invalidWithRepo = await run('gh', ['api', '--hostname', 'not a host', ...put], { lane: 'TV-INT', cwd: ghe, env: { GH_REPO: 'acme/widgets' } });
    assert.equal(invalidWithRepo.status, 1);
    assert.match(invalidWithRepo.stderr, /MERGE_POLICY_UNDETERMINED/, 'an invalid explicit host beside GH_REPO');
    last = blocked().pop();
    assert.deepEqual([last.mergeTargetEvidence, last.mergeTarget], [['host', 'env'], null]);
    assert.match(last.commandText, /^gh api --hostname \(unreadable\) -X PUT /);
    assert.doesNotMatch(JSON.stringify(last), /not a host/);
    for (const lead of [['-R', 'acme/gadgets'], ['--repo=acme/gadgets']]) {
      const after = await run('gh', ['api', ...lead, '-X', 'PUT', 'repos/acme/widgets/pulls/7/merge', '-f', 'merge_method=merge'], { lane: 'TV-INT', cwd: hub });
      assert.equal(after.status, 1, lead.join(' '));
      assert.match(after.stderr, /target evidence conflicts \(flag names github\.com\/acme\/gadgets, path names github\.com\/acme\/widgets\)/, `${lead.join(' ')}: a repository option after api is flag evidence against the literal path`);
      assert.deepEqual(blocked().pop().mergeTargetEvidence, ['flag', 'path'], lead.join(' '));
    }
    const two = await run('gh', ['api', ...put, 'repos/acme/widgets/pulls/7/merge'], { lane: 'TV-INT', cwd: hub });
    assert.equal(two.status, 1);
    assert.match(two.stderr, /names 2 destinations/);
    last = blocked().pop();
    assert.deepEqual(last.mergeTargetEvidence, ['path'], 'the placeholders add no piece; the literal destination is retained');
    assert.equal(ghCalls().length, before + 5, 'nothing else reached gh');
  });

  it('\u00a72 over REST every destination counts: one URL is one request, two URLs (the same, another repository, an unreadable one) send nothing', async () => {
    const cwd = checkout('curl-destinations', { origin: `http://127.0.0.1:${api.port}/acme/widgets.git` });
    const url = `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`;
    const before = api.puts.length;
    const one = await run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"squash"}'], { lane: 'TV-INT', cwd });
    assert.equal(one.status, 0, one.stderr);
    assert.equal(api.puts.length, before + 1);
    for (const second of [url, `http://127.0.0.1:${api.port}/repos/acme/gadgets/pulls/7/merge`, `http://127.0.0.1:${api.port}/repos/acme/pulls/7/merge`]) {
      const r = await run('curl', ['-X', 'PUT', url, second, '-d', '{"merge_method":"squash"}'], { lane: 'TV-INT', cwd });
      assert.equal(r.status, 1, second);
      assert.match(r.stderr, /curl: refused \[MERGE_POLICY_UNDETERMINED\]/, second);
      assert.match(r.stderr, /names 2 destinations/, second);
      const viaUrl = await run('curl', ['-X', 'PUT', '--url', url, second, '-d', '{"merge_method":"squash"}'], { lane: 'TV-INT', cwd });
      assert.equal(viaUrl.status, 1, second);
      assert.match(viaUrl.stderr, /names 2 destinations/, second);
    }
    const last = blocked().pop();
    assert.deepEqual(last.mergeTargetEvidence, ['path', 'path'], 'both destinations retained, the unreadable one as its label');
    assert.match(last.commandText, /\(unreadable URL\)/);
    assert.doesNotMatch(JSON.stringify(last), /acme\/pulls/);
    const builder = await run('curl', ['-X', 'PUT', url, url, '-d', '{"merge_method":"squash"}'], { lane: 'TV-Lane-B', cwd });
    assert.equal(builder.status, 1);
    assert.match(builder.stderr, /MERGE_ROLE_FORBIDDEN/, 'the role check comes first');
    assert.equal(api.puts.length, before + 1, 'only the single-destination request reached the server');
  });
});
