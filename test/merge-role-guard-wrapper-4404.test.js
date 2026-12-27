'use strict';

// #4404: the generated `gh`/`curl` merge-role-guard wrappers, RUN, against an
// isolated stand-in for GitHub. Until this file nothing executed a generated
// wrapper end to end; the classifier was tested alone. The charter's proof
// for v6.9.1 item 6 lives here: TangleClaw's own fleet is permitted a true
// merge and refused squash and rebase, with no configuration able to widen
// it, while a fleet whose repository merges only by squash opts in through
// its checkout's `.tangleclaw/project.json` (`mergeMethods`).
//
// Large tier: it spawns the wrappers (Node scripts), a stub `gh`, a stub
// `tmux` (the lane), a stub `curl` that carries the request to a local HTTP
// server standing in for the GitHub REST endpoint, and `git` for the
// checkout's origin. Nothing leaves the loopback interface.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawnSync } = require('node:child_process');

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

/** The GitHub stand-in: records every request body it is sent. @type {{server: http.Server, port: number, puts: object[]}} */
const api = { server: null, port: 0, puts: [] };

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
  execFileSync('git', ['-C', dir, 'init', '-q']);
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
 * Run a generated wrapper as the named lane would, from a checkout.
 * @param {'gh'|'curl'} binary
 * @param {string[]} args
 * @param {{lane: string, cwd: string}} ctx
 * @returns {{status: number, stdout: string, stderr: string}}
 */
function run(binary, args, ctx) {
  const r = spawnSync(process.execPath, [path.join(WRAPPER_DIR, binary), ...args], {
    cwd: ctx.cwd,
    encoding: 'utf8',
    env: {
      PATH: `${WRAPPER_DIR}:${STUB_DIR}:${NODE_DIR}:/usr/bin:/bin`,
      HOME: path.join(ROOT, 'home'),
      TANGLECLAW_HOME: process.env.TANGLECLAW_HOME,
      TMUX: '/tmp/stub,1,0',
      STUB_LANE: ctx.lane,
      STUB_RECORD: RECORD,
      STUB_API_PORT: String(api.port)
    }
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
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
  // The real `gh`, as far as this test is concerned: whatever reaches it was permitted.
  writeStub('gh', 'require(\'node:fs\').appendFileSync(process.env.STUB_RECORD, `${JSON.stringify({ args: process.argv.slice(2), lane: process.env.STUB_LANE })}\\n`);');
  // The real `curl`: carries a PUT to the local stand-in server, like curl would to api.github.com.
  writeStub('curl', `
const http = require('node:http');
const args = process.argv.slice(2);
const url = new URL(args.find((a) => /^https?:/.test(a)));
const method = args[args.indexOf('-X') + 1] || 'GET';
const body = args.includes('-d') ? args[args.indexOf('-d') + 1] : '';
const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method, headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => process.exit(0)); });
req.on('error', () => process.exit(7));
req.end(body);
`);
  api.server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      if (req.method === 'PUT') api.puts.push({ path: req.url, body: data });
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
  if (api.server) await new Promise((resolve) => api.server.close(resolve));
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('#4404: the generated gh wrapper applies the checkout\'s merge methods, run for real', () => {
  it('a squash-only repository: another fleet\'s Integrator is permitted --squash, which reaches gh', () => {
    const cwd = checkout('squash-only', { mergeMethods: ['squash'] });
    const before = ghCalls().length;
    const r = run('gh', ['pr', 'merge', '7', '--squash', '--match-head-commit', 'abc123'], { lane: 'TV-INT', cwd });
    assert.equal(r.status, 0, r.stderr);
    const calls = ghCalls();
    assert.equal(calls.length, before + 1);
    assert.deepEqual(calls[calls.length - 1].args, ['pr', 'merge', '7', '--squash', '--match-head-commit', 'abc123']);
  });

  it('the same repository refuses --rebase, naming the one method it allows, and gh is never reached', () => {
    const cwd = checkout('squash-only-2', { mergeMethods: ['squash'] });
    const before = ghCalls().length;
    const r = run('gh', ['pr', 'merge', '7', '--rebase'], { lane: 'TV-INT', cwd });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /MERGE_METHOD_FORBIDDEN/);
    assert.match(r.stderr, /this project allows --squash/);
    assert.equal(ghCalls().length, before);
    const last = blocked().pop();
    assert.equal(last.mergePolicy, 'mergeMethods');
    assert.equal(last.lane, 'TV-INT');
  });

  it('TangleClaw\'s own Integrator: true merge permitted, squash and rebase refused, even where the checkout allows all three (zero gap)', () => {
    const cwd = checkout('tc-widened', { mergeMethods: ['merge', 'squash', 'rebase'], origin: 'https://github.com/Jason-Vaughan/TangleClaw.git' });
    const before = ghCalls().length;
    const merge = run('gh', ['pr', 'merge', '4404', '--merge', '--match-head-commit', 'def456'], { lane: 'TC-Lane-INT', cwd });
    assert.equal(merge.status, 0, merge.stderr);
    assert.deepEqual(ghCalls()[before].args, ['pr', 'merge', '4404', '--merge', '--match-head-commit', 'def456']);
    for (const method of ['--squash', '--rebase', '-s', '-r']) {
      const r = run('gh', ['pr', 'merge', '4404', method], { lane: 'TC-Lane-INT', cwd });
      assert.equal(r.status, 1, method);
      assert.match(r.stderr, /MERGE_METHOD_FORBIDDEN/, method);
      assert.match(r.stderr, /TangleClaw's own fleet \(TC-Lane-INT\) merges only via a true merge commit/, method);
    }
    assert.equal(ghCalls().length, before + 1, 'only the true merge reached gh');
  });

  it('a Builder of a squash-only fleet is refused for the role, before the method policy is consulted', () => {
    const cwd = checkout('squash-only-builder', { mergeMethods: ['squash'] });
    const r = run('gh', ['pr', 'merge', '7', '--squash'], { lane: 'TV-Lane-A', cwd });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /MERGE_ROLE_FORBIDDEN/);
  });

  it('a command naming another repository does not borrow this checkout\'s policy; naming its own does', () => {
    const cwd = checkout('squash-only-repo-flag', { mergeMethods: ['squash'], origin: 'git@github.com:acme/widgets.git' });
    const other = run('gh', ['pr', 'merge', '7', '--repo', 'other/repo', '--squash'], { lane: 'TV-INT', cwd });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /MERGE_METHOD_FORBIDDEN/);
    const last = blocked().pop();
    assert.equal(last.mergePolicy, 'default');
    assert.match(last.mergePolicyReason, /names repository other\/repo, not this checkout's origin \(acme\/widgets\)/);
    const own = run('gh', ['pr', 'merge', '7', '--repo', 'acme/widgets', '--squash'], { lane: 'TV-INT', cwd });
    assert.equal(own.status, 0, own.stderr);
  });

  it('no project.json: the Rule #282 default holds for every fleet (--merge yes, --squash no)', () => {
    const cwd = checkout('unconfigured');
    assert.equal(run('gh', ['pr', 'merge', '7', '--merge'], { lane: 'TV-INT', cwd }).status, 0);
    const r = run('gh', ['pr', 'merge', '7', '--squash'], { lane: 'TV-INT', cwd });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /every PR merges via a true merge commit/);
    assert.equal(blocked().pop().mergePolicy, 'default');
  });

  it('an invalid mergeMethods value never widens anything: the default holds and the log says invalid', () => {
    const cwd = checkout('invalid', { mergeMethods: 'squash' });
    const r = run('gh', ['pr', 'merge', '7', '--squash'], { lane: 'TV-INT', cwd });
    assert.equal(r.status, 1);
    const last = blocked().pop();
    assert.equal(last.mergePolicy, 'invalid');
    assert.match(last.mergePolicyReason, /mergeMethods in .*project\.json must be a non-empty array/);
  });

  it('a command that is not a merge passes through untouched, whatever the checkout configures', () => {
    const cwd = checkout('passthrough', { mergeMethods: ['squash'] });
    const before = ghCalls().length;
    const r = run('gh', ['pr', 'view', '7'], { lane: 'TV-Lane-A', cwd });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ghCalls()[before].args, ['pr', 'view', '7']);
  });
});

describe('#4404: the generated curl wrapper, against an isolated REST stand-in', () => {
  it('a squash-only repository\'s Integrator: squash reaches the server; rebase is refused before any request', () => {
    const cwd = checkout('curl-squash-only', { mergeMethods: ['squash'] });
    const url = `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`;
    const before = api.puts.length;
    const ok = run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"squash"}'], { lane: 'TV-INT', cwd });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(api.puts.length, before + 1);
    assert.equal(api.puts[before].path, '/repos/acme/widgets/pulls/7/merge');
    assert.match(api.puts[before].body, /"squash"/);
    const no = run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"rebase"}'], { lane: 'TV-INT', cwd });
    assert.equal(no.status, 1);
    assert.match(no.stderr, /curl: refused \[MERGE_METHOD_FORBIDDEN\]/);
    assert.equal(api.puts.length, before + 1);
  });

  it('TangleClaw\'s own Integrator over REST: a true merge reaches the server, squash and rebase never do', () => {
    const cwd = checkout('curl-tc', { mergeMethods: ['merge', 'squash', 'rebase'], origin: 'https://github.com/Jason-Vaughan/TangleClaw.git' });
    const url = `http://127.0.0.1:${api.port}/repos/Jason-Vaughan/TangleClaw/pulls/4404/merge`;
    const before = api.puts.length;
    const ok = run('curl', ['-X', 'PUT', url, '-d', '{"merge_method":"merge","sha":"def456"}'], { lane: 'TC-Lane-INT', cwd });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(api.puts.length, before + 1);
    assert.match(api.puts[before].body, /"merge"/);
    for (const method of ['squash', 'rebase']) {
      const r = run('curl', ['-X', 'PUT', url, '-d', `{"merge_method":"${method}"}`], { lane: 'TC-Lane-INT', cwd });
      assert.equal(r.status, 1, method);
      assert.match(r.stderr, /TangleClaw's own fleet/, method);
    }
    assert.equal(api.puts.length, before + 1, 'only the true merge reached the server');
  });

  it('a Builder\'s REST merge is refused for the role and never reaches the server', () => {
    const cwd = checkout('curl-builder', { mergeMethods: ['squash'] });
    const before = api.puts.length;
    const r = run('curl', ['-X', 'PUT', `http://127.0.0.1:${api.port}/repos/acme/widgets/pulls/7/merge`, '-d', '{"merge_method":"squash"}'], { lane: 'TV-Lane-B', cwd });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /MERGE_ROLE_FORBIDDEN/);
    assert.equal(api.puts.length, before);
  });
});
