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
 * @param {{lane: string, cwd: string, supported?: string[]}} ctx - `supported`: the merge methods the
 *   stub `gh`'s repository accepts (all three when omitted)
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
      TMUX: '/tmp/stub,1,0',
      STUB_LANE: ctx.lane,
      STUB_RECORD: RECORD,
      STUB_API_PORT: String(api.port),
      STUB_GH_SUPPORTED: (ctx.supported || ['merge', 'squash', 'rebase']).join(',')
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
  const written = guard.createRoleGuardWrapperScripts(WRAPPER_DIR);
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
    assert.equal(last.mergeTarget, 'acme/widgets');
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
    assert.match(r.stderr, /the TangleClaw repository \(Jason-Vaughan\/TangleClaw\) merges only via a true merge commit/);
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
    assert.match(other.stderr, /names repository other\/repo, not this checkout's origin \(acme\/widgets\)/);
    const last = blocked().pop();
    assert.equal(last.mergePolicy, 'undeterminable');
    assert.equal(last.mergeTarget, 'other/repo');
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
    const cwd = checkout('curl-unrestricted');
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
    const cwd = checkout('curl-squash-only', { mergeMethods: ['squash'] });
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
    const cwd = checkout('curl-tc', { mergeMethods: ['merge', 'squash', 'rebase'], origin: 'https://github.com/Jason-Vaughan/TangleClaw.git' });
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
    const cwd = checkout('curl-builder', { mergeMethods: ['squash'] });
    const before = api.puts.length;
    const r = await run('curl', ['-X', 'PUT', `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`, '-d', '{"merge_method":"squash"}'], { lane: 'TV-Lane-B', cwd });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /MERGE_ROLE_FORBIDDEN/);
    assert.equal(api.puts.length, before);
  });
});
