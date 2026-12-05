'use strict';

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const testReset = require('../lib/store/_test-reset');
const porthub = require('../lib/porthub');
const tunnel = require('../lib/tunnel');
const portScanner = require('../lib/port-scanner');

// Ports this suite's own servers bound. PortHub's listener probe is answered
// from this set instead of the machine's lsof, so a lease decision here depends
// on what the test set up and never on what else this host is running — while
// a tunnel port the test really bound still reads as listening, which is what
// makes `_registerTunnelPort`'s `adoptListener` load-bearing in these tests.
const boundByTest = new Set();

/** Answer lsof for PortHub from `boundByTest`. */
function probeAnswersFromTestServers() {
  portScanner._setExec((cmd) => {
    const m = /^lsof .*-iTCP:(\d+) /.exec(cmd);
    const port = m ? Number(m[1]) : null;
    if (port !== null && boundByTest.has(port)) {
      return `COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnode ${process.pid} me 7u IPv4 0x1 0t0 TCP 127.0.0.1:${port} (LISTEN)`;
    }
    const err = new Error('no listener');
    err.status = 1;
    err.stdout = '';
    err.stderr = '';
    throw err;
  });
}

// #288/#291 test helpers. `httpServer` answers any request with an HTTP status
// → `httpRoundTrip` reads it as alive. `zombieServer` accepts the TCP
// connection (port is bound/connectable) but never responds — the exact shape
// of a half-dead SSH forward, so the round-trip times out → dead.
function httpServer(status = 200) {
  return net.createServer((socket) => {
    socket.on('data', () => {
      socket.write(`HTTP/1.1 ${status} OK\r\nContent-Length: 2\r\n\r\nok`);
      socket.end();
    });
  });
}
function zombieServer() {
  return net.createServer(() => { /* accept, never respond */ });
}
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    boundByTest.add(server.address().port);
    resolve(server.address().port);
  }));
}
/** Bind a server to IPv6 loopback only (#295); resolves port, or null if IPv6 is unavailable. */
function listenIPv6(server) {
  return new Promise((resolve) => {
    server.once('error', () => resolve(null));
    server.listen(0, '::1', () => resolve(server.address().port));
  });
}

describe('tunnel', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tunnel-'));
    testReset.fastInit(store, tmpDir);
    probeAnswersFromTestServers();
  });

  afterEach(() => {
    portScanner._reset();
    // Clean up tracked tunnels between tests
    tunnel._tunnels.clear();
    mock.restoreAll();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('tcpProbe', () => {
    it('should return true when port is connectable', async () => {
      // Start a temporary TCP server
      const server = net.createServer();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      try {
        const result = await tunnel.tcpProbe(port);
        assert.equal(result, true);
      } finally {
        server.close();
      }
    });

    it('should return false when port is not connectable', async () => {
      // Use a port that is almost certainly not in use
      const result = await tunnel.tcpProbe(19999, '127.0.0.1', 500);
      assert.equal(result, false);
    });

    it('should return false on timeout', async () => {
      // Use a non-routable address to trigger timeout
      const result = await tunnel.tcpProbe(80, '10.255.255.1', 200);
      assert.equal(result, false);
    });
  });

  describe('ensureTunnel', () => {
    it('should detect an already-up port (end-to-end round-trip) and skip spawning', async () => {
      const server = httpServer();
      const port = await listen(server);

      try {
        const result = await tunnel.ensureTunnel('test-project', {
          host: '198.51.100.10',
          port: 18789,
          localPort: port,
          sshUser: 'test',
          sshKeyPath: '~/.ssh/id_rsa'
        });

        assert.equal(result.ok, true);
        assert.equal(result.alreadyUp, true);
        assert.equal(result.pid, null);
        assert.equal(result.error, null);
      } finally {
        server.close();
      }
    });

    it('should detect an already-up port bound IPv6-only ([::1]) and skip spawning (#295)', async (t) => {
      // Exercises the family-aware bind-check pre-gate (_loopbackConnectable) +
      // round-trip through the public ensureTunnel API for an IPv6-only bind.
      const server = httpServer();
      const port = await listenIPv6(server);
      if (port === null) { server.close(); t.skip('IPv6 loopback unavailable in this environment'); return; }
      try {
        const result = await tunnel.ensureTunnel('ipv6-project', {
          host: '198.51.100.10',
          port: 18789,
          localPort: port,
          sshUser: 'test',
          sshKeyPath: '~/.ssh/id_rsa'
        });
        assert.equal(result.ok, true);
        assert.equal(result.alreadyUp, true, 'must find the [::1]-bound tunnel via the family-aware bind check, not spawn a duplicate');
      } finally {
        server.close();
      }
    });

    it('should return error when SSH tunnel fails to come up', async () => {
      // Use a bogus host/key so SSH fails immediately
      const result = await tunnel.ensureTunnel('fail-project', {
        host: '127.0.0.1',
        port: 99999,
        localPort: 19998,
        sshUser: 'nobody',
        sshKeyPath: '/nonexistent/key'
      });

      // SSH will fail — port won't become connectable
      assert.equal(result.ok, false);
      assert.equal(result.alreadyUp, false);
      assert.ok(result.error);
    });
  });

  describe('killTunnel', () => {
    it('should return ok when no tunnel is tracked', () => {
      const result = tunnel.killTunnel('nonexistent');
      assert.equal(result.ok, true);
      assert.equal(result.error, null);
    });

    it('should remove tracked tunnel entry', () => {
      // Manually track a tunnel with a fake PID
      tunnel._tunnels.set('test-project', {
        pid: 999999,
        localPort: 19997,
        host: '198.51.100.10',
        remotePort: 18789
      });

      const result = tunnel.killTunnel('test-project');
      assert.equal(result.ok, true);
      assert.equal(tunnel._tunnels.has('test-project'), false);
    });
  });

  describe('checkHealth', () => {
    it('should return healthy when server responds with ok:true', async () => {
      // Start a minimal HTTP server that returns healthz
      const server = net.createServer((socket) => {
        socket.on('data', () => {
          const body = JSON.stringify({ ok: true });
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`
          );
          socket.end();
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      try {
        const result = await tunnel.checkHealth({ localPort: port });
        assert.equal(result.healthy, true);
        assert.equal(result.error, null);
      } finally {
        server.close();
      }
    });

    it('should return unhealthy when server responds with ok:false', async () => {
      const server = net.createServer((socket) => {
        socket.on('data', () => {
          const body = JSON.stringify({ ok: false });
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`
          );
          socket.end();
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      try {
        const result = await tunnel.checkHealth({ localPort: port });
        assert.equal(result.healthy, false);
        assert.ok(result.error);
      } finally {
        server.close();
      }
    });

    it('should return unhealthy when server is not reachable', async () => {
      const result = await tunnel.checkHealth({ localPort: 19996 }, 500);
      assert.equal(result.healthy, false);
      assert.ok(result.error);
    });

    it('should return unhealthy on HTTP error status', async () => {
      const server = net.createServer((socket) => {
        socket.on('data', () => {
          const body = 'Internal Server Error';
          socket.write(
            `HTTP/1.1 500 Internal Server Error\r\nContent-Length: ${body.length}\r\n\r\n${body}`
          );
          socket.end();
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      try {
        const result = await tunnel.checkHealth({ localPort: port });
        assert.equal(result.healthy, false);
        assert.equal(result.error, 'HTTP 500');
      } finally {
        server.close();
      }
    });
  });

  // #295 — the local ssh-forward end can bind IPv6-only ([::1]) on some
  // hosts/configs. Both local probes (checkHealth, httpRoundTrip) must try both
  // loopback families and accept whichever answers, instead of hardcoding
  // 127.0.0.1 and falsely reporting a healthy tunnel as dead.
  describe('loopback family fallback (#295)', () => {
    it('checkHealth finds a tunnel bound IPv6-only ([::1])', async (t) => {
      const server = net.createServer((socket) => {
        socket.on('data', () => {
          const body = JSON.stringify({ ok: true });
          socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
          socket.end();
        });
      });
      const port = await listenIPv6(server);
      if (port === null) { server.close(); t.skip('IPv6 loopback unavailable in this environment'); return; }
      try {
        const result = await tunnel.checkHealth({ localPort: port });
        assert.equal(result.healthy, true, 'must fall back to [::1] and find the healthz endpoint');
        assert.equal(result.error, null);
      } finally {
        server.close();
      }
    });

    it('httpRoundTrip finds a tunnel bound IPv6-only ([::1])', async (t) => {
      const server = httpServer(200);
      const port = await listenIPv6(server);
      if (port === null) { server.close(); t.skip('IPv6 loopback unavailable in this environment'); return; }
      try {
        assert.equal(await tunnel.httpRoundTrip(port), true, 'must fall back to [::1] for the end-to-end probe');
      } finally {
        server.close();
      }
    });

    it('detectTunnel reports active for an [::1]-only-bound tunnel', async (t) => {
      // detectTunnel's tcpProbe pre-gate also defaulted to 127.0.0.1; an
      // IPv6-only bind would short-circuit to active:false before the
      // round-trip ran (Critic-caught completeness gap on this fix).
      const server = httpServer(200);
      const port = await listenIPv6(server);
      if (port === null) { server.close(); t.skip('IPv6 loopback unavailable in this environment'); return; }
      try {
        const result = await tunnel.detectTunnel(port);
        assert.equal(result.connectable, true, 'bind-check must find the [::1] bind');
        assert.equal(result.active, true, 'end-to-end round-trip must succeed over [::1]');
      } finally {
        server.close();
      }
    });

    it('still reports dead when neither loopback family answers', async () => {
      // Nothing bound on either family at this port → both attempts fail → dead.
      assert.equal(await tunnel.httpRoundTrip(19997), false);
      const health = await tunnel.checkHealth({ localPort: 19997 }, 500);
      assert.equal(health.healthy, false);
    });
  });

  describe('getTunnel', () => {
    it('should return null when no tunnel tracked', () => {
      assert.equal(tunnel.getTunnel('nonexistent'), null);
    });

    it('should return tunnel info when tracked', () => {
      tunnel._tunnels.set('my-project', {
        pid: 12345,
        localPort: 18789,
        host: '198.51.100.10',
        remotePort: 18789
      });

      const info = tunnel.getTunnel('my-project');
      assert.equal(info.pid, 12345);
      assert.equal(info.localPort, 18789);
    });
  });

  describe('listTunnels', () => {
    it('should return empty array when no tunnels', () => {
      assert.deepEqual(tunnel.listTunnels(), []);
    });

    it('should list all tracked tunnels', () => {
      tunnel._tunnels.set('proj-a', { pid: 1, localPort: 18789, host: 'a', remotePort: 18789 });
      tunnel._tunnels.set('proj-b', { pid: 2, localPort: 18790, host: 'b', remotePort: 18790 });

      const list = tunnel.listTunnels();
      assert.equal(list.length, 2);
      assert.equal(list[0].projectName, 'proj-a');
      assert.equal(list[1].projectName, 'proj-b');
    });
  });

  describe('detectTunnel (#288 end-to-end)', () => {
    it('reports active when the round-trip succeeds', async () => {
      const server = httpServer();
      const port = await listen(server);
      try {
        const result = await tunnel.detectTunnel(port);
        assert.equal(result.active, true);
        assert.equal(result.connectable, true);
        assert.equal(result.roundTrip, true);
        assert.equal(result.port, port);
      } finally {
        server.close();
      }
    });

    it('reports INACTIVE for a zombie: connectable but no round-trip (the #288 bug)', async () => {
      const server = zombieServer();
      const port = await listen(server);
      try {
        const result = await tunnel.detectTunnel(port);
        assert.equal(result.connectable, true, 'port is bound');
        assert.equal(result.roundTrip, false, 'but nothing answers');
        assert.equal(result.active, false, 'so the tunnel is reported down, not up');
      } finally {
        server.close();
      }
    });

    it('should return inactive when port is not connectable and no SSH process', async () => {
      const result = await tunnel.detectTunnel(19991);
      assert.equal(result.active, false);
      assert.equal(result.connectable, false);
      assert.equal(result.roundTrip, false);
      assert.equal(result.pid, null);
    });
  });

  describe('killTunnelByPort', () => {
    it('should release port from PortHub even when no SSH process found', async () => {
      const localPort = 19993;
      porthub.registerPort(localPort, 'stale-project', 'openclaw-tunnel');

      const result = await tunnel.killTunnelByPort(localPort);
      assert.equal(result.ok, true);
      assert.equal(result.pid, null);
      assert.equal(result.released, true, 'nothing was bound, so the port is free');

      const lease = store.portLeases.get(localPort);
      assert.equal(lease, null, 'port lease should be released');
    });

    it('should clean up tracked tunnel entry matching the port', async () => {
      tunnel._tunnels.set('tracked-proj', {
        pid: 999999,
        localPort: 19994,
        host: '198.51.100.10',
        remotePort: 18789
      });

      const result = await tunnel.killTunnelByPort(19994);
      assert.equal(result.ok, true);
      assert.equal(tunnel._tunnels.has('tracked-proj'), false);
    });
  });

  describe('ensureTunnel force mode', () => {
    it('should skip force kill when port is not in use', async () => {
      // Port not in use — force flag should not cause issues
      const result = await tunnel.ensureTunnel('force-test', {
        host: '127.0.0.1',
        port: 99999,
        localPort: 19992,
        sshUser: 'nobody',
        sshKeyPath: '/nonexistent/key',
        force: true
      });

      // SSH will fail (bogus config), but force shouldn't cause errors
      assert.equal(result.alreadyUp, false);
    });
  });

  describe('_findSshPidByPort', () => {
    it('should return null when no SSH process on that port', () => {
      const pid = tunnel._findSshPidByPort(19990);
      assert.equal(pid, null);
    });
  });

  describe('httpRoundTrip (#288 end-to-end liveness)', () => {
    it('returns true for any HTTP status (alive transport)', async () => {
      for (const status of [200, 404, 502]) {
        const server = httpServer(status);
        const port = await listen(server);
        try {
          assert.equal(await tunnel.httpRoundTrip(port, 2000), true, `status ${status} → alive`);
        } finally {
          server.close();
        }
      }
    });

    it('returns false for a bound-but-silent zombie (times out)', async () => {
      const server = zombieServer();
      const port = await listen(server);
      try {
        assert.equal(await tunnel.httpRoundTrip(port, 800), false);
      } finally {
        server.close();
      }
    });

    it('returns false when nothing is listening', async () => {
      assert.equal(await tunnel.httpRoundTrip(19989, 800), false);
    });
  });

  describe('_findSshPidByPortLsof (#288 reliable kill)', () => {
    it('returns null when nothing holds the port', () => {
      assert.equal(tunnel._findSshPidByPortLsof(19988), null);
    });

    it('does NOT return a non-ssh holder (scoped to our ssh -L signature)', async () => {
      // A plain node listener holds the port, but it is not an `ssh -L` tunnel
      // — killTunnelByPort must never target it. (Also returns null when lsof
      // is unavailable, so this is robust across environments.)
      const server = httpServer();
      const port = await listen(server);
      try {
        assert.equal(tunnel._findSshPidByPortLsof(port), null, 'node listener is scoped out');
      } finally {
        server.close();
      }
    });
  });

  describe('FORWARD_TARGETS (#291)', () => {
    it('tries IPv4 first, then bracketed IPv6', () => {
      assert.deepEqual(tunnel.FORWARD_TARGETS, ['127.0.0.1', '[::1]']);
    });
  });

  describe('PortHub integration', () => {
    it('ensureTunnel registers port with PortHub when already up', async () => {
      const server = httpServer();
      const port = await listen(server);

      try {
        await tunnel.ensureTunnel('test-porthub', {
          host: '198.51.100.10',
          port: 18789,
          localPort: port,
          sshUser: 'test',
          sshKeyPath: '~/.ssh/id_rsa'
        });

        // Verify the port was registered with PortHub
        const lease = store.portLeases.get(port);
        assert.ok(lease, 'port lease should exist');
        assert.equal(lease.project, 'test-porthub');
        assert.equal(lease.service, 'openclaw-tunnel');
        assert.equal(lease.permanent, false);
      } finally {
        server.close();
      }
    });

    // #613 — the ownership check that used to sit in ensureTunnel was deleted
    // once the store began enforcing it. These pin the two behaviors that
    // changed, so re-adding the old guard cannot pass silently.
    it('leaves another project\'s live lease alone and still reports the tunnel up', async () => {
      const server = httpServer();
      const port = await listen(server);
      store.portLeases.lease({ port, project: 'someone-else', service: 'dev-server' });

      try {
        const result = await tunnel.ensureTunnel('test-contended', {
          host: '198.51.100.10',
          port: 18789,
          localPort: port,
          sshUser: 'test',
          sshKeyPath: '~/.ssh/id_rsa'
        });

        assert.equal(result.ok, true, 'a lease refusal must not fail the tunnel');
        const lease = store.portLeases.get(port);
        assert.equal(lease.project, 'someone-else', "the owner's lease must survive");
        assert.equal(lease.service, 'dev-server');
      } finally {
        server.close();
      }
    });

    it('claims a port whose foreign lease has expired', async () => {
      // The old guard skipped registration whenever ANY other project appeared
      // in the table, expired or not — leaving the port bound and unrecorded.
      const server = httpServer();
      const port = await listen(server);
      store.portLeases.lease({ port, project: 'long-gone', service: 'old', ttlMs: -1000 });

      try {
        await tunnel.ensureTunnel('test-expired', {
          host: '198.51.100.10',
          port: 18789,
          localPort: port,
          sshUser: 'test',
          sshKeyPath: '~/.ssh/id_rsa'
        });

        const lease = store.portLeases.get(port);
        assert.equal(lease.project, 'test-expired', 'an expired lease must not block registration');
        assert.equal(lease.service, 'openclaw-tunnel');
      } finally {
        server.close();
      }
    });

    // The two ensureTunnel branches register through one helper, so testing it
    // directly covers the spawn-path call site too — that branch needs a real
    // `ssh -f -N -L` fork to reach, which this suite deliberately avoids.
    it('_registerTunnelPort refuses a live foreign lease and claims an expired one', () => {
      store.portLeases.lease({ port: 19980, project: 'live-owner', service: 'dev-server' });
      tunnel._registerTunnelPort(19980, 'tunnel-project');
      assert.equal(store.portLeases.get(19980).project, 'live-owner',
        'a live foreign lease is left alone');

      store.portLeases.lease({ port: 19981, project: 'expired-owner', service: 'old', ttlMs: -1000 });
      tunnel._registerTunnelPort(19981, 'tunnel-project');
      assert.equal(store.portLeases.get(19981).project, 'tunnel-project',
        'an expired foreign lease does not block registration');
      assert.equal(store.portLeases.get(19981).service, 'openclaw-tunnel');
    });

    it('killTunnel releases port from PortHub', () => {
      const localPort = 19997;
      // Register the port first (simulating what ensureTunnel does)
      porthub.registerPort(localPort, 'test-kill', 'openclaw-tunnel');
      tunnel._tunnels.set('test-kill', {
        pid: 999999,
        localPort,
        host: '198.51.100.10',
        remotePort: 18789
      });

      tunnel.killTunnel('test-kill');

      // Verify the port was released from PortHub
      const lease = store.portLeases.get(localPort);
      assert.equal(lease, null, 'port lease should be released');
    });
  });

  describe('_formatTunnelError (#160)', () => {
    it('returns a generic message when stderr is empty', () => {
      assert.equal(
        tunnel._formatTunnelError('', []),
        'SSH tunnel spawned but port not connectable',
        'empty stderr falls through to the pre-#160 generic message'
      );
      assert.equal(
        tunnel._formatTunnelError('   \n  ', []),
        'SSH tunnel spawned but port not connectable',
        'whitespace-only stderr also treated as empty'
      );
      assert.equal(
        tunnel._formatTunnelError(undefined, []),
        'SSH tunnel spawned but port not connectable',
        'missing stderr argument tolerated'
      );
    });

    it('recognizes a local-bind conflict on a primary local port and names the port', () => {
      const stderr = 'bind [127.0.0.1]:28789: Address already in use\nchannel_setup_fwd_listener_tcpip: cannot listen to port: 28789';
      const msg = tunnel._formatTunnelError(stderr, []);
      assert.match(msg, /Local port 28789 is already in use/);
      assert.match(msg, /SSH refused the forward/i,
        'message should mention why the tunnel failed');
    });

    it('recognizes a local-bind conflict on an extra forward and suggests clearing it (the canonical #160 incident)', () => {
      const stderr = 'bind [127.0.0.1]:3201: Address already in use\nchannel_setup_fwd_listener_tcpip: cannot listen to port: 3201';
      const extras = [{ localPort: 3201, remotePort: 3201 }];
      const msg = tunnel._formatTunnelError(stderr, extras);
      assert.match(msg, /Local port 3201 is already in use/);
      assert.match(msg, /Clear the secondary forward/i,
        'when the conflicting port matches an extra forward, hint at clearing it (Bridge Port)');
    });

    it('recognizes auth failures (Permission denied / publickey)', () => {
      const msg = tunnel._formatTunnelError(
        'jason@198.51.100.10: Permission denied (publickey).',
        []
      );
      assert.match(msg, /SSH authentication failed:/);
      assert.match(msg, /Permission denied/);
    });

    it('recognizes connection-level failures (refused, no route, DNS)', () => {
      assert.match(
        tunnel._formatTunnelError('ssh: connect to host 1.2.3.4 port 22: Connection refused', []),
        /SSH connection failed:.*Connection refused/
      );
      assert.match(
        tunnel._formatTunnelError('ssh: connect to host bad.example.com port 22: No route to host', []),
        /SSH connection failed:.*No route to host/
      );
      assert.match(
        tunnel._formatTunnelError('ssh: Could not resolve hostname not-a-host: nodename nor servname provided', []),
        /SSH connection failed:.*Could not resolve hostname/
      );
    });

    it('falls back to the first non-empty line for unrecognized stderr', () => {
      const stderr = '\n\nSome unrecognized error happened\nfollow-up detail';
      const msg = tunnel._formatTunnelError(stderr, []);
      assert.equal(msg, 'SSH tunnel failed: Some unrecognized error happened');
    });

    it('handles multi-line bind error where address segment uses different bracket formatting', () => {
      // Some SSH versions print `bind: 0.0.0.0:port` without brackets; the
      // regex should still extract the port number.
      const variants = [
        'bind 0.0.0.0:28789: Address already in use',
        'bind [0.0.0.0]:28789: Address already in use',
        'bind 127.0.0.1:28789: Address already in use',
        'bind [127.0.0.1]:28789: Address already in use'
      ];
      for (const v of variants) {
        const msg = tunnel._formatTunnelError(v, []);
        assert.match(msg, /Local port 28789 is already in use/, `failed for variant: ${v}`);
      }
    });

    it('exports _formatTunnelError on the module', () => {
      // The helper is exported specifically for unit-testability; if a future
      // refactor inlines it, this canary will catch the drop.
      assert.equal(typeof tunnel._formatTunnelError, 'function');
    });

    it('skips the `Warning: Permanently added` first-connect noise line (Critic MAJOR-1)', () => {
      // Real-world stderr when SSH connects to a previously-unseen host. The
      // Warning line was hijacking auth/network/fallback messages — failed
      // auth would render "SSH authentication failed: Warning: Permanently
      // added 'host' (ECDSA) to the list of known hosts." instead of the
      // actual Permission-denied line.
      const auth = tunnel._formatTunnelError(
        "Warning: Permanently added '198.51.100.10' (ECDSA) to the list of known hosts.\njason@198.51.100.10: Permission denied (publickey).",
        []
      );
      assert.match(auth, /SSH authentication failed:/);
      assert.match(auth, /Permission denied/);
      assert.doesNotMatch(auth, /Warning: Permanently added/);

      const net = tunnel._formatTunnelError(
        "Warning: Permanently added '198.51.100.10' (ECDSA) to the list of known hosts.\nssh: connect to host 198.51.100.10 port 22: Connection refused",
        []
      );
      assert.match(net, /SSH connection failed:.*Connection refused/);
      assert.doesNotMatch(net, /Warning: Permanently added/);

      const fallback = tunnel._formatTunnelError(
        "Warning: Permanently added '198.51.100.10' (ECDSA) to the list of known hosts.\nSomething unrecognized went wrong",
        []
      );
      assert.match(fallback, /SSH tunnel failed: Something unrecognized went wrong/);
    });

    it('recognizes an IPv6 bind-conflict and extracts the port (Critic MINOR-1)', () => {
      // SSH formats IPv6 bind addresses as `bind [::1]:port` — the pre-Critic
      // regex `[^:]*:(\d+):` failed to match because the address segment
      // itself contains colons.
      const msg = tunnel._formatTunnelError('bind [::1]:28789: Address already in use', []);
      assert.match(msg, /Local port 28789 is already in use/,
        'IPv6 bind-conflict should be recognized like the IPv4 form');
    });
  });
});
