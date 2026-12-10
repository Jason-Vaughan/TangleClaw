'use strict';

// #1947: governed control hooks on a direct-mode HTTPS install. The server
// serves `https://localhost` with a certificate from the operator's mkcert
// root, which Node's bundled roots do not include, so the hook's plain fetch
// refused every governed commit, push and wrap. The hook now trusts that root,
// recorded in the marker as `caFile`, for a literal loopback origin only, with
// full verification. Everything here uses a throwaway CA made with openssl in
// a temp dir: no mkcert, and never the live service.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const { execSync, execFileSync, spawnSync, spawn } = require('node:child_process');
const { setLevel, setConsoleStream } = require('../lib/logger');

setLevel('error');

const hooks = require('../lib/control-hooks');
const httpsSetup = require('../lib/https-setup');
const store = require('../lib/store');
const commitStep = require('../lib/wrap-steps/commit');
const { initRepo } = require('./_temp-repo');
const { cleanLaunchScope } = require('./_wrap-scope-fixture');

let tmpDir;
let pki;
let stub;

/**
 * Make a root CA (key + self-signed cert) in `dir`, named like mkcert's.
 * @param {string} dir - Destination (created)
 * @param {string} cn - Subject common name
 * @returns {{dir: string, cert: string, key: string}}
 */
function makeCa(dir, cn) {
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, 'rootCA-key.pem');
  const cert = path.join(dir, 'rootCA.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${cn}`,
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return { dir, cert, key };
}

/**
 * Issue a leaf from a CA: by default for localhost, 127.0.0.1 and ::1 (mkcert's defaults).
 * @param {{cert: string, key: string}} ca - Issuer
 * @param {string} dir - Destination (created)
 * @param {string} [san] - The subjectAltName value, when not mkcert's defaults
 * @param {string} [cn] - Subject common name. A leaf with no DNS name in its
 *   SAN is checked against its CN, so a single-name leaf needs one that names nothing.
 * @returns {{cert: string, key: string}}
 */
function makeLeaf(ca, dir, san = 'DNS:localhost,IP:127.0.0.1,IP:::1', cn = 'localhost') {
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, 'key.pem');
  const csr = path.join(dir, 'leaf.csr');
  const cert = path.join(dir, 'cert.pem');
  const ext = path.join(dir, 'leaf.ext');
  fs.writeFileSync(ext, `subjectAltName=${san}\nextendedKeyUsage=serverAuth\n`);
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${cn}`, '-keyout', key, '-out', csr], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', ca.cert, '-CAkey', ca.key, '-CAcreateserial',
    '-days', '2', '-extfile', ext, '-out', cert], { stdio: 'ignore' });
  return { cert, key };
}

/**
 * A stub control API over HTTPS in a child process: git runs hooks through a
 * synchronous spawn, which would block a stub served from this process. It
 * answers from a JSON file and appends one line per request to a hits file,
 * so a test can prove the hook never connected.
 */
const STUB_API = `
const https = require('https'); const fs = require('fs');
const [answers, hits, cert, key, host = '127.0.0.1'] = process.argv.slice(1);
const srv = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (req, res) => {
  fs.appendFileSync(hits, req.url + '\\n');
  const id = new URL(req.url, 'https://x').searchParams.get('assignmentId');
  let all = {}; try { all = JSON.parse(fs.readFileSync(answers, 'utf8')); } catch {}
  const body = all[id];
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body || { code: 'ASSIGNMENT_NOT_FOUND' }));
});
srv.on('error', (err) => { process.stdout.write('LISTEN_FAILED ' + err.code + '\\n'); process.exit(1); });
srv.listen(0, host, () => process.stdout.write(String(srv.address().port) + '\\n'));
`;

/**
 * Start a stub control API serving `leaf` on `host`. A stub that cannot listen
 * rejects with the reason, so a test that needs one fails rather than hangs.
 * @param {{cert: string, key: string}} leaf - Served certificate
 * @param {string} [host] - Listen address (default 127.0.0.1)
 * @returns {Promise<{proc: import('node:child_process').ChildProcess, port: string}>}
 */
function startStub(leaf, host = '127.0.0.1') {
  const proc = spawn(process.execPath, ['-e', STUB_API, stub.answers, stub.hits, leaf.cert, leaf.key, host], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    proc.stdout.once('data', (d) => {
      const out = String(d).trim();
      if (out.startsWith('LISTEN_FAILED')) reject(new Error(`stub could not listen on ${host}: ${out}`));
      else resolve({ proc, port: out });
    });
    proc.once('error', reject);
  });
}

/**
 * Set what the stub answers for an assignment.
 * @param {string} id - Assignment id
 * @param {string} state - `active`, `held` or `stopped`
 * @returns {void}
 */
function setState(id, state) {
  const all = JSON.parse(fs.readFileSync(stub.answers, 'utf8'));
  const blocked = state === 'held' || state === 'stopped';
  all[id] = { assignmentId: id, state, stateGeneration: 2, blocked, code: blocked ? `CONTROL_${state.toUpperCase()}` : null };
  fs.writeFileSync(stub.answers, JSON.stringify(all));
}

/**
 * How many requests the stub has served.
 * @returns {number}
 */
function hitCount() {
  return fs.readFileSync(stub.hits, 'utf8').split('\n').filter(Boolean).length;
}

/**
 * A fresh repo with one commit on main and an empty hooks directory.
 * @param {string} name - Prefix
 * @returns {string} Path
 */
function repo(name) {
  const dir = fs.mkdtempSync(path.join(tmpDir, `${name}-`));
  initRepo(dir);
  execSync('git config user.email t@example.com && git config user.name Test && git config commit.gpgsign false', { cwd: dir, shell: '/bin/sh' });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  execSync('git add a.txt && git commit --quiet -m init && git branch -M main', { cwd: dir, shell: '/bin/sh' });
  fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
  return dir;
}

/**
 * Try a commit; return whether git accepted it and what it said.
 * @param {string} dir - Checkout
 * @returns {{ok: boolean, stderr: string}}
 */
function tryCommit(dir) {
  fs.appendFileSync(path.join(dir, 'a.txt'), 'x\n');
  const r = spawnSync('git', ['commit', '-am', 'change'], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) execSync('git checkout -- a.txt', { cwd: dir });
  return { ok: r.status === 0, stderr: r.stderr };
}

/**
 * A governed checkout whose marker points at `api`, with `caFile` when given.
 * @param {string} name - Repo prefix
 * @param {string} api - Marker origin
 * @param {string|null} caFile - Local trust anchor
 * @returns {string} Checkout path
 */
function governed(name, api, caFile) {
  const dir = repo(name);
  hooks.install(dir, { assignmentId: `asg_${name}`, api, caFile });
  return dir;
}

describe('control hooks over direct-mode HTTPS (#1947)', () => {
  let localApi;

  before(async () => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-control-hooks-https-')));
    const ca = makeCa(path.join(tmpDir, 'caroot'), 'Throwaway mkcert-like CA');
    const other = makeCa(path.join(tmpDir, 'other-caroot'), 'Some other CA');
    const leafDir = path.join(tmpDir, 'certs');
    fs.mkdirSync(leafDir);
    pki = { ca, other, leaf: makeLeaf(ca, leafDir) };
    stub = { answers: path.join(tmpDir, 'answers.json'), hits: path.join(tmpDir, 'hits.log') };
    fs.writeFileSync(stub.answers, '{}');
    fs.writeFileSync(stub.hits, '');
    ({ proc: stub.proc, port: stub.port } = await startStub(pki.leaf));
    localApi = `https://localhost:${stub.port}`;
  });

  after(() => {
    stub.proc.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => fs.writeFileSync(stub.answers, '{}'));

  describe('the hook', () => {
    it('trusts the local root for https://localhost: an ACTIVE lane commits, a HELD one is refused', () => {
      const dir = governed('ok', localApi, pki.ca.cert);
      setState('asg_ok', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, true, r.stderr);
      setState('asg_ok', 'held');
      const held = tryCommit(dir);
      assert.equal(held.ok, false);
      assert.match(held.stderr, /CONTROL_HELD/);
    });

    it('trusts the local root for the literal https://127.0.0.1 too', () => {
      const dir = governed('ip', `https://127.0.0.1:${stub.port}`, pki.ca.cert);
      setState('asg_ip', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, true, r.stderr);
    });

    it('with no trust anchor, the mkcert-style certificate is untrusted and the commit fails closed, saying so, without retrying (#3612)', () => {
      const dir = governed('untrusted', localApi, null);
      setState('asg_untrusted', 'active');
      const certStart = Date.now();
      const r = tryCommit(dir);
      const certMs = Date.now() - certStart;
      assert.equal(r.ok, false);
      assert.match(r.stderr, /certificate at localhost:\d+ is not trusted \([A-Z_]+\)/);
      assert.match(r.stderr, /fails closed/);

      // A certificate problem is never retried: retrying cannot change a
      // trust decision. Measured RELATIVE to a case that IS retried (an
      // unreachable origin, same machine, same moment) rather than against a
      // fixed wall-clock bound, so this does not flake under a loaded
      // concurrent run — both measurements absorb the same ambient slowdown.
      const retryDir = governed('untrusted-retrycheck', 'https://localhost:9', pki.ca.cert);
      const retryStart = Date.now();
      tryCommit(retryDir);
      const retryMs = Date.now() - retryStart;
      assert.ok(certMs < retryMs - 150,
        `a certificate failure (${certMs}ms) must be meaningfully faster than a retried connection failure (${retryMs}ms)`);
    });

    it('a trust anchor that did not issue the certificate fails closed', () => {
      const dir = governed('wrongca', localApi, pki.other.cert);
      setState('asg_wrongca', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, false);
      assert.match(r.stderr, /is not trusted/);
    });

    it('an unreachable or refusing HTTPS origin fails closed as unreachable, after retrying once (#3612)', () => {
      const dir = governed('down', 'https://localhost:9', pki.ca.cert);
      const started = Date.now();
      const r = tryCommit(dir);
      assert.equal(r.ok, false);
      assert.match(r.stderr, /TangleClaw is unreachable, so this governed checkout fails closed/);
      // A connection-level failure IS retried once (400ms) before failing
      // closed, unlike a certificate problem above — proves the retry delay
      // actually ran rather than failing on the very first attempt.
      assert.ok(Date.now() - started >= 380, 'a refusing origin must be retried once before failing closed');
    });

    it('refuses the trust anchor for any non-loopback origin before connecting — including names that resolve to loopback', () => {
      const before = hitCount();
      for (const host of ['localhost.', 'example.invalid', '127.0.0.1.nip.io', 'localhost.example.com']) {
        const dir = governed(`nonloop-${host.replace(/\W/g, '')}`, `https://${host}:${stub.port}`, pki.ca.cert);
        const r = tryCommit(dir);
        assert.equal(r.ok, false, host);
        assert.match(r.stderr, /refusing a local trust anchor for the non-loopback origin/, host);
      }
      assert.equal(hitCount(), before, 'no request reached the API');
    });

    it('a trust anchor beside a plain-http origin, or an unreadable one, fails closed', () => {
      const http = governed('anchorhttp', `http://127.0.0.1:${stub.port}`, pki.ca.cert);
      assert.match(tryCommit(http).stderr, /local trust anchor for a non-HTTPS origin/);
      const missing = governed('anchorgone', localApi, path.join(tmpDir, 'nope', 'rootCA.pem'));
      assert.match(tryCommit(missing).stderr, /local trust anchor .*rootCA\.pem is unreadable/);
    });

    it('a push is checked over HTTPS the same way: allowed ACTIVE, refused HELD', () => {
      const dir = governed('push', localApi, pki.ca.cert);
      const remote = fs.mkdtempSync(path.join(tmpDir, 'remote-'));
      initRepo(remote, ['--bare']);
      execSync(`git remote add origin ${remote}`, { cwd: dir });
      setState('asg_push', 'active');
      const ok = spawnSync('git', ['push', '-q', 'origin', 'main'], { cwd: dir, encoding: 'utf8' });
      assert.equal(ok.status, 0, ok.stderr);
      setState('asg_push', 'held');
      execSync('git commit --quiet --allow-empty --no-verify -m more', { cwd: dir });
      const held = spawnSync('git', ['push', '-q', 'origin', 'main'], { cwd: dir, encoding: 'utf8' });
      assert.notEqual(held.status, 0);
      assert.match(held.stderr, /pre-push refused: this lane is CONTROL_HELD/);
    });
  });

  describe('the hostname check (#2142)', () => {
    // mkcert's default leaf names localhost, 127.0.0.1 AND ::1, so it passes
    // whichever name the hook checks. A leaf naming only one of them shows
    // which name is checked.
    const stubs = {};

    before(async () => {
      const dnsOnly = makeLeaf(pki.ca, path.join(tmpDir, 'leaf-dns-only'), 'DNS:localhost', 'single-name test leaf');
      const ipOnly = makeLeaf(pki.ca, path.join(tmpDir, 'leaf-ip-only'), 'IP:127.0.0.1', 'single-name test leaf');
      stubs.dnsOnly = await startStub(dnsOnly);
      stubs.ipOnly = await startStub(ipOnly);
      // A failure to bind ::1 fails these cases: the [::1] arm is never skipped.
      stubs.v6 = await startStub(pki.leaf, '::1');
      stubs.v6DnsOnly = await startStub(dnsOnly, '::1');
      // Leaves that put `::1` everywhere except an IP SAN: the CN, and a DNS
      // SAN spelled like the address. Neither may stand in for it.
      stubs.v6Ipv4Only = await startStub(makeLeaf(pki.ca, path.join(tmpDir, 'leaf-v4-cn-v6'), 'IP:127.0.0.1', '::1'), '::1');
      stubs.v6DnsLoopback = await startStub(makeLeaf(pki.ca, path.join(tmpDir, 'leaf-dns-loopback'), 'DNS:::1', '::1'), '::1');
    });

    after(() => {
      for (const s of Object.values(stubs)) s.proc.kill();
    });

    it('https://localhost checks the name localhost: a leaf naming only 127.0.0.1 is refused', () => {
      // Without `servername: 'localhost'` the hook would check 127.0.0.1, the
      // address it connects to, and this leaf would pass.
      const dir = governed('ip-only', `https://localhost:${stubs.ipOnly.port}`, pki.ca.cert);
      setState('asg_ip-only', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, false);
      assert.match(r.stderr, /is not trusted \(ERR_TLS_CERT_ALTNAME_INVALID\)/);
    });

    it('a leaf naming only localhost is accepted at https://localhost, so the refusal above is the name check', () => {
      const dir = governed('dns-only-ok', `https://localhost:${stubs.dnsOnly.port}`, pki.ca.cert);
      setState('asg_dns-only-ok', 'active');
      assert.equal(tryCommit(dir).ok, true);
    });

    it('https://127.0.0.1 checks the address: a leaf naming only localhost is refused', () => {
      // A hook that skipped the identity check would accept it: the root signed it.
      const dir = governed('dns-only', `https://127.0.0.1:${stubs.dnsOnly.port}`, pki.ca.cert);
      setState('asg_dns-only', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, false);
      assert.match(r.stderr, /is not trusted \(ERR_TLS_CERT_ALTNAME_INVALID\)/);
    });

    it('https://[::1] trusts the local root: an ACTIVE lane commits, a HELD one is refused', () => {
      const dir = governed('v6', `https://[::1]:${stubs.v6.port}`, pki.ca.cert);
      setState('asg_v6', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, true, r.stderr);
      setState('asg_v6', 'held');
      const held = tryCommit(dir);
      assert.equal(held.ok, false);
      assert.match(held.stderr, /this lane is CONTROL_HELD/);
    });

    it('https://[::1] checks the address: a leaf naming only localhost is refused', () => {
      const dir = governed('v6-dns-only', `https://[::1]:${stubs.v6DnsOnly.port}`, pki.ca.cert);
      setState('asg_v6-dns-only', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, false);
      assert.match(r.stderr, /is not trusted \(ERR_TLS_CERT_ALTNAME_INVALID\)/);
    });

    it('https://[::1] matches ::1 itself: a leaf whose only IP is 127.0.0.1, with CN ::1, is refused', () => {
      const dir = governed('v6-v4-only', `https://[::1]:${stubs.v6Ipv4Only.port}`, pki.ca.cert);
      setState('asg_v6-v4-only', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, false);
      assert.match(r.stderr, /is not trusted \(ERR_TLS_CERT_ALTNAME_INVALID\)/);
    });

    it('https://[::1] needs an IP SAN: a trusted leaf naming ::1 only as a DNS name and its CN is refused', () => {
      const dir = governed('v6-dns-loopback', `https://[::1]:${stubs.v6DnsLoopback.port}`, pki.ca.cert);
      setState('asg_v6-dns-loopback', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, false);
      assert.match(r.stderr, /is not trusted \(ERR_TLS_CERT_ALTNAME_INVALID\)/);
    });

    it('https://[::1] still verifies the chain first: the right name under a root that did not issue it is refused', () => {
      const dir = governed('v6-wrong-ca', `https://[::1]:${stubs.v6.port}`, pki.other.cert);
      setState('asg_v6-wrong-ca', 'active');
      const r = tryCommit(dir);
      assert.equal(r.ok, false);
      assert.match(r.stderr, /is not trusted \((?!ERR_TLS_CERT_ALTNAME_INVALID)[A-Z_]+\)/, 'refused by the chain, not by the name');
    });
  });

  describe('the marker', () => {
    it('records caFile only when one is given', () => {
      const withAnchor = governed('marker-a', localApi, pki.ca.cert);
      const m = JSON.parse(fs.readFileSync(path.join(withAnchor, '.git', hooks.MARKER_FILE), 'utf8'));
      assert.equal(m.caFile, pki.ca.cert);
      const without = governed('marker-b', `http://127.0.0.1:${stub.port}`, null);
      const n = JSON.parse(fs.readFileSync(path.join(without, '.git', hooks.MARKER_FILE), 'utf8'));
      assert.equal('caFile' in n, false);
    });
  });

  describe('localTrustAnchor', () => {
    const httpsConfig = () => ({ httpsEnabled: true, httpsCertPath: pki.leaf.cert, httpsKeyPath: pki.leaf.key });

    it('returns the rootCA.pem that issued the served certificate', () => {
      assert.equal(httpsSetup.localTrustAnchor(httpsConfig(), { caroots: [pki.other.dir, pki.ca.dir] }), pki.ca.cert);
    });

    it('returns null for a root that did not issue it, for plain http, behind Caddy, and for an unreadable certificate', () => {
      assert.equal(httpsSetup.localTrustAnchor(httpsConfig(), { caroots: [pki.other.dir] }), null);
      assert.equal(httpsSetup.localTrustAnchor({ httpsEnabled: false }, { caroots: [pki.ca.dir] }), null);
      assert.equal(httpsSetup.localTrustAnchor({ ...httpsConfig(), ingressMode: 'caddy' }, { caroots: [pki.ca.dir] }), null);
      assert.equal(httpsSetup.localTrustAnchor({ ...httpsConfig(), httpsCertPath: path.join(tmpDir, 'none.pem') }, { caroots: [pki.ca.dir] }), null);
    });
  });

  describe('localTrustAnchorSearch (#2142)', () => {
    const httpsConfig = () => ({ httpsEnabled: true, httpsCertPath: pki.leaf.cert, httpsKeyPath: pki.leaf.key });
    const noMkcert = () => ({ dir: null, error: 'mkcert not found' });
    let bad;

    before(() => {
      bad = {
        empty: path.join(tmpDir, 'caroot-empty'),
        unreadable: path.join(tmpDir, 'caroot-unreadable'),
        garbage: path.join(tmpDir, 'caroot-garbage')
      };
      fs.mkdirSync(bad.empty);
      // A directory where the file should be: unreadable on every platform and as any user.
      fs.mkdirSync(path.join(bad.unreadable, 'rootCA.pem'), { recursive: true });
      fs.mkdirSync(bad.garbage);
      fs.writeFileSync(path.join(bad.garbage, 'rootCA.pem'), 'not a certificate\n');
    });

    beforeEach(() => httpsSetup._resetMkcertCarootMemo());

    it('names each directory tried and what was wrong with it', () => {
      const r = httpsSetup.localTrustAnchorSearch(httpsConfig(), { caroots: [bad.empty, bad.unreadable, bad.garbage, pki.other.dir] });
      assert.equal(r.caFile, null);
      assert.deepEqual(r.tried, [
        { source: 'caroots[0]', dir: bad.empty, reason: 'no rootCA.pem' },
        { source: 'caroots[1]', dir: bad.unreadable, reason: 'rootCA.pem unreadable (EISDIR)' },
        { source: 'caroots[2]', dir: bad.garbage, reason: 'rootCA.pem is not a certificate' },
        { source: 'caroots[3]', dir: pki.other.dir, reason: 'did not issue the served certificate' }
      ]);
      assert.equal(r.fingerprint, new (require('node:crypto').X509Certificate)(fs.readFileSync(pki.leaf.cert)).fingerprint256);
    });

    it('stops at the issuing root, which it returns with no reason', () => {
      const r = httpsSetup.localTrustAnchorSearch(httpsConfig(), { caroots: [pki.other.dir, pki.ca.dir, bad.empty] });
      assert.equal(r.caFile, pki.ca.cert);
      assert.deepEqual(r.tried.map((t) => t.reason), ['did not issue the served certificate', null]);
    });

    it('by default tries $CAROOT, the mkcert default, then `mkcert -CAROOT`, saying which was unset or a repeat', () => {
      const unset = httpsSetup.localTrustAnchorSearch(httpsConfig(), { env: {}, mkcertCaroot: noMkcert });
      assert.deepEqual(unset.tried[0], { source: '$CAROOT', dir: null, reason: 'not set' });
      assert.equal(unset.tried[1].source, 'the mkcert default');
      assert.deepEqual(unset.tried.at(-1), { source: '`mkcert -CAROOT`', dir: null, reason: 'mkcert not found' });

      const repeat = httpsSetup.localTrustAnchorSearch(httpsConfig(), { env: { CAROOT: pki.other.dir }, mkcertCaroot: () => ({ dir: pki.other.dir, error: null }) });
      assert.deepEqual(repeat.tried[0], { source: '$CAROOT', dir: pki.other.dir, reason: 'did not issue the served certificate' });
      assert.deepEqual(repeat.tried.at(-1), { source: '`mkcert -CAROOT`', dir: pki.other.dir, reason: 'same directory as $CAROOT' });
    });

    it('says why the served certificate could not be read, and tries nothing', () => {
      const r = httpsSetup.localTrustAnchorSearch({ ...httpsConfig(), httpsCertPath: path.join(tmpDir, 'none.pem') }, { caroots: [pki.ca.dir] });
      assert.equal(r.caFile, null);
      assert.deepEqual(r.tried, []);
      assert.match(r.certError, /ENOENT/);
    });

    it('asks `mkcert -CAROOT` once across repeated misses, and reads $CAROOT fresh on every call', () => {
      let asked = 0;
      const mkcertCaroot = () => { asked += 1; return { dir: bad.empty, error: null }; };
      // The injected lookup stands in for the per-process one, so this proves
      // the search uses its answer; the memo itself is the next case.
      const env = { CAROOT: pki.other.dir };
      const first = httpsSetup.localTrustAnchorSearch(httpsConfig(), { env, mkcertCaroot });
      assert.equal(first.caFile, null);
      assert.equal(first.tried.at(-1).reason, 'no rootCA.pem');
      env.CAROOT = pki.ca.dir;
      const second = httpsSetup.localTrustAnchorSearch(httpsConfig(), { env, mkcertCaroot });
      assert.equal(second.caFile, pki.ca.cert, 'a $CAROOT changed between calls is honoured at once');
      assert.equal(asked, 1, 'the second search found its anchor before the fallback');
    });

    it('remembers the default `mkcert -CAROOT` answer for the process, until reset', () => {
      // A stand-in mkcert first on PATH counts how often it is asked.
      const bin = path.join(tmpDir, 'fake-mkcert-bin');
      const calls = path.join(bin, 'caroot-calls');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(calls, '');
      fs.writeFileSync(path.join(bin, 'mkcert'), `#!/bin/sh\nif [ "$1" = "-CAROOT" ]; then echo x >> '${calls}'; echo '${bad.empty}'; fi\nexit 0\n`, { mode: 0o755 });
      const asked = () => fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length;
      const savedPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
      try {
        const env = { CAROOT: pki.other.dir };
        const a = httpsSetup.localTrustAnchorSearch(httpsConfig(), { env });
        const b = httpsSetup.localTrustAnchorSearch(httpsConfig(), { env });
        assert.deepEqual(a.tried.at(-1), { source: '`mkcert -CAROOT`', dir: bad.empty, reason: 'no rootCA.pem' });
        assert.deepEqual(b.tried, a.tried);
        assert.equal(asked(), 1, 'mkcert was asked once for two misses');
        httpsSetup._resetMkcertCarootMemo();
        httpsSetup.localTrustAnchorSearch(httpsConfig(), { env });
        assert.equal(asked(), 2, 'a reset asks again');
      } finally {
        process.env.PATH = savedPath;
        httpsSetup._resetMkcertCarootMemo();
      }
    });

    it('tells an mkcert that cannot run from one that is missing, and from one whose -CAROOT fails', () => {
      const bin = path.join(tmpDir, 'broken-mkcert-bin');
      fs.mkdirSync(bin, { recursive: true });
      const env = { CAROOT: pki.other.dir };
      const savedPath = process.env.PATH;
      /**
       * Search once with a stand-in mkcert first on PATH, from a fresh memo.
       * @param {string} script - The stand-in's shell body
       * @returns {{source: string, dir: string|null, reason: string|null}} The fallback's entry
       */
      const fallbackWith = (script) => {
        fs.writeFileSync(path.join(bin, 'mkcert'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
        httpsSetup._resetMkcertCarootMemo();
        process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
        try {
          return httpsSetup.localTrustAnchorSearch(httpsConfig(), { env }).tried.at(-1);
        } finally {
          process.env.PATH = savedPath;
          httpsSetup._resetMkcertCarootMemo();
        }
      };
      // Installed but unable to run: the cause is kept, not reported as absent.
      const unusable = fallbackWith('echo broken >&2; exit 3');
      assert.equal(unusable.source, '`mkcert -CAROOT`');
      assert.equal(unusable.dir, null);
      assert.match(unusable.reason, /^mkcert unusable \(.*broken.*\)$/, 'the cause is kept, on one line');
      assert.doesNotMatch(unusable.reason, /not found/);
      // Runs, but cannot say where its root CA is.
      const noCaroot = fallbackWith('[ "$1" = "-CAROOT" ] && exit 1; exit 0');
      assert.deepEqual(noCaroot, { source: '`mkcert -CAROOT`', dir: null, reason: '`mkcert -CAROOT` failed' });
    });

    it('gives localTrustAnchor its answer', () => {
      const opts = { caroots: [pki.other.dir, pki.ca.dir] };
      assert.equal(httpsSetup.localTrustAnchor(httpsConfig(), opts), httpsSetup.localTrustAnchorSearch(httpsConfig(), opts).caFile);
    });
  });

  describe('the wrap commit', () => {
    let storeDir;
    let n = 0;

    before(() => {
      storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-control-hooks-https-store-'));
      store._setBasePath(storeDir);
      store.init();
    });

    after(() => {
      store.close();
      fs.rmSync(storeDir, { recursive: true, force: true });
    });

    /**
     * Run the wrap's commit step on a governed HTTPS checkout with one edit.
     * @param {string} state - What the stub answers for the lane
     * @returns {Promise<{result: object, dir: string, headBefore: string}>}
     */
    async function wrapCommit(state) {
      n += 1;
      const dir = governed(`wrap${n}`, localApi, pki.ca.cert);
      const cfg = store.projectConfig.load(dir);
      cfg.wrapAutoPrEnabled = false;
      store.projectConfig.save(dir, cfg);
      execSync('git add -f .tangleclaw/project.json && git commit --quiet --no-verify -m config', { cwd: dir, shell: '/bin/sh' });
      fs.writeFileSync(path.join(dir, 'a.txt'), 'the session\'s work\n');
      setState(`asg_wrap${n}`, state);
      const project = store.projects.create({ name: `wrap-https-${n}`, path: dir });
      const headBefore = execSync('git rev-parse HEAD', { cwd: dir }).toString().trim();
      const result = await commitStep.run({
        project: { name: project.name, path: dir, id: project.id },
        session: null,
        step: { id: 'commit', kind: 'commit', blocker: true },
        previousResults: [],
        staged: {},
        options: { allowDirectToMain: true },
        scope: cleanLaunchScope(dir)
      });
      return { result, dir, headBefore };
    }

    it('commits through the hook on an ACTIVE lane — the path #1947 refused', async () => {
      const { result, dir, headBefore } = await wrapCommit('active');
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.notEqual(execSync('git rev-parse HEAD', { cwd: dir }).toString().trim(), headBefore);
    });

    it('is refused by the hook on a HELD lane, committing nothing', async () => {
      const { result, dir, headBefore } = await wrapCommit('held');
      assert.equal(result.ok, false);
      assert.match(JSON.stringify(result), /CONTROL_HELD/);
      assert.equal(execSync('git rev-parse HEAD', { cwd: dir }).toString().trim(), headBefore);
    });
  });

  describe('end to end: a real HTTPS instance writes the marker and its hook answers', () => {
    let storeDir;
    let server;
    const saved = { port: process.env.TANGLECLAW_PORT, caroot: process.env.CAROOT };

    before(async () => {
      // A launched pane exports TANGLECLAW_PORT, which outranks config: left
      // in place, the marker would name the live server.
      delete process.env.TANGLECLAW_PORT;
      process.env.CAROOT = pki.ca.dir;
      storeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-control-hooks-https-e2e-')));
      store._setBasePath(storeDir);
      store.init();
      const { createServer } = require('../server');
      server = createServer({ httpsEnabled: true, certPath: pki.leaf.cert, keyPath: pki.leaf.key });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      store.config.save({ ...store.config.load(), serverPort: server.address().port, httpsEnabled: true, httpsCertPath: pki.leaf.cert, httpsKeyPath: pki.leaf.key });
    });

    after(async () => {
      for (const [k, v] of [['TANGLECLAW_PORT', saved.port], ['CAROOT', saved.caroot]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await new Promise((resolve) => server.close(resolve));
      store.close();
      fs.rmSync(storeDir, { recursive: true, force: true });
    });

    // Both memos are per process: start each case from neither.
    beforeEach(() => {
      require('../lib/sessions')._resetTrustAnchorWarnings();
      httpsSetup._resetMkcertCarootMemo();
    });

    /**
     * A JSON request to the HTTPS test instance, trusting the throwaway root.
     * @param {string} method - HTTP method
     * @param {string} urlPath - Path
     * @param {object} [body] - JSON body
     * @returns {Promise<{status: number, raw: string, data: object}>}
     */
    function send(method, urlPath, body) {
      const port = server.address().port;
      return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : '';
        const r = https.request({
          host: '127.0.0.1', port, path: urlPath, method, ca: fs.readFileSync(pki.ca.cert), agent: false,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Origin: `https://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' }
        }, (res) => {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            let data = null;
            try { data = JSON.parse(raw); } catch { data = null; }
            resolve({ status: res.statusCode, raw, data });
          });
        });
        r.on('error', reject);
        r.end(payload);
      });
    }

    /**
     * Run a command without blocking this process's event loop, which serves the API the hook calls.
     * @param {string} cmd - Command
     * @param {string[]} args - Arguments
     * @param {string} cwd - Directory
     * @returns {Promise<{code: number, stderr: string}>}
     */
    function run(cmd, args, cwd) {
      return new Promise((resolve, reject) => {
        const p = spawn(cmd, args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        p.stderr.on('data', (d) => { stderr += d; });
        p.on('error', reject);
        p.on('close', (code) => resolve({ code, stderr }));
      });
    }

    it('governing a project writes https://localhost with the issuing root, and a shell commit passes through the real server', async () => {
      const dir = repo('e2e');
      const project = store.projects.create({ name: 'e2e-https', path: dir, engine: 'claude' });
      const created = await send('POST', '/api/control/assignments', { projectId: project.id, requestId: 'https-e2e', issueRef: '#1947' });
      assert.equal(created.status, 201, created.raw);
      require('../lib/sessions').syncControlHooks(project);
      const marker = JSON.parse(fs.readFileSync(path.join(dir, '.git', hooks.MARKER_FILE), 'utf8'));
      assert.equal(marker.api, `https://localhost:${server.address().port}`);
      assert.equal(marker.caFile, path.join(pki.ca.dir, 'rootCA.pem'));
      fs.appendFileSync(path.join(dir, 'a.txt'), 'x\n');
      const r = await run('git', ['commit', '-am', 'governed commit over https'], dir);
      assert.equal(r.code, 0, r.stderr);
    });

    it('an https origin with no issuing root on record is logged, naming where it looked, and the marker carries no caFile', async () => {
      const dir = repo('e2e-noroot');
      const project = store.projects.create({ name: 'e2e-https-noroot', path: dir, engine: 'claude' });
      const created = await send('POST', '/api/control/assignments', { projectId: project.id, requestId: 'https-e2e-noroot', issueRef: '#1947' });
      assert.equal(created.status, 201, created.raw);
      process.env.CAROOT = pki.other.dir;
      let out = '';
      setConsoleStream({ write: (line) => { out += line; } });
      setLevel('warn');
      try {
        require('../lib/sessions').syncControlHooks(project);
      } finally {
        setLevel('error');
        setConsoleStream(null);
        process.env.CAROOT = pki.ca.dir;
      }
      assert.match(out, /no local root CA issued the served certificate/);
      assert.match(out, /mkcert -CAROOT/);
      // #2142: each directory tried, and what was wrong with it.
      assert.ok(out.includes(`$CAROOT ${pki.other.dir}: did not issue the served certificate`), out);
      assert.match(out, /the mkcert default/);
      assert.match(out, /`mkcert -CAROOT`[^"]*: /);
      assert.match(out, /project=e2e-https-noroot/);
      const marker = JSON.parse(fs.readFileSync(path.join(dir, '.git', hooks.MARKER_FILE), 'utf8'));
      assert.equal('caFile' in marker, false);
    });

    describe('a repeated miss (#2142)', () => {
      const MISS = 'no local root CA issued the served certificate';
      let project;
      let dir;

      before(async () => {
        dir = repo('e2e-repeat');
        project = store.projects.create({ name: 'e2e-https-repeat', path: dir, engine: 'claude' });
        const created = await send('POST', '/api/control/assignments', { projectId: project.id, requestId: 'https-e2e-repeat', issueRef: '#2142' });
        assert.equal(created.status, 201, created.raw);
      });

      afterEach(() => { process.env.CAROOT = pki.ca.dir; });

      /**
       * Sync the project's hooks once, returning the miss lines it logged by
       * level and what the marker then holds.
       * @returns {{warn: string[], debug: string[], marker: object}}
       */
      function sync() {
        let out = '';
        setConsoleStream({ write: (line) => { out += line; } });
        setLevel('debug');
        try {
          require('../lib/sessions').syncControlHooks(project);
        } finally {
          setLevel('error');
          setConsoleStream(null);
        }
        const lines = out.split('\n').filter((l) => l.includes(MISS));
        return {
          warn: lines.filter((l) => l.includes('[WARN]')),
          debug: lines.filter((l) => l.includes('[DEBUG]')),
          marker: JSON.parse(fs.readFileSync(path.join(dir, '.git', hooks.MARKER_FILE), 'utf8'))
        };
      }

      it('warns once, then logs the same miss at debug, saying so; the marker and the search are the same both times', () => {
        process.env.CAROOT = pki.other.dir;
        const config = store.config.load();
        const firstAnchor = httpsSetup.localTrustAnchor(config);
        const first = sync();
        const second = sync();
        assert.equal(first.warn.length, 1);
        assert.equal(first.debug.length, 0);
        assert.match(first.warn[0], /project=e2e-https-repeat/);
        assert.match(first.warn[0], /once per certificate and reasons for this server process; later launches repeat it at debug/);
        assert.equal(second.warn.length, 0);
        assert.equal(second.debug.length, 1);
        // The memo decides the log level only.
        assert.equal('caFile' in first.marker, false);
        assert.deepEqual(second.marker, first.marker);
        assert.equal(firstAnchor, null);
        assert.equal(httpsSetup.localTrustAnchor(config), firstAnchor);
      });

      it('warns again when a reason changes', () => {
        process.env.CAROOT = pki.other.dir;
        assert.equal(sync().warn.length, 1);
        process.env.CAROOT = path.join(tmpDir, 'caroot-empty');
        const changed = sync();
        assert.equal(changed.warn.length, 1);
        assert.match(changed.warn[0], /no rootCA\.pem/);
      });

      it('warns again for a different served certificate with the same reasons', () => {
        process.env.CAROOT = pki.other.dir;
        assert.equal(sync().warn.length, 1);
        const config = store.config.load();
        const second = makeLeaf(pki.ca, path.join(tmpDir, 'leaf-second'));
        store.config.save({ ...config, httpsCertPath: second.cert, httpsKeyPath: second.key });
        try {
          assert.equal(sync().warn.length, 1);
        } finally {
          store.config.save(config);
        }
      });

      it('finds the issuing root at once after a miss: the warning memo hides nothing', () => {
        process.env.CAROOT = pki.other.dir;
        assert.equal('caFile' in sync().marker, false);
        process.env.CAROOT = pki.ca.dir;
        const hit = sync();
        assert.equal(hit.marker.caFile, pki.ca.cert);
        assert.equal(hit.warn.length + hit.debug.length, 0);
      });
    });
  });
});
