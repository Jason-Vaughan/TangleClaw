'use strict';

// #500 — lib/ttyd-attach.js keeps the ttyd attach script current in a non-TCC
// install path (~/.tangleclaw/deploy/), out of the TCC-protected ~/Documents
// repo where ttyd (denied Full Disk Access) freezes reading it per connection.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ttydAttach = require('../lib/ttyd-attach');

describe('lib/ttyd-attach', () => {
  let tmp, repoDir, baseDir, srcPath, destPath;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ttyd-attach-'));
    repoDir = path.join(tmp, 'repo');
    baseDir = path.join(tmp, 'home', '.tangleclaw');
    fs.mkdirSync(path.join(repoDir, 'deploy'), { recursive: true });
    fs.mkdirSync(baseDir, { recursive: true });
    srcPath = path.join(repoDir, 'deploy', 'ttyd-attach.sh');
    destPath = ttydAttach.attachScriptPath(baseDir);
    fs.writeFileSync(srcPath, '#!/usr/bin/env bash\necho v1\n');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe('attachScriptPath', () => {
    it('resolves under ~/.tangleclaw/deploy (a non-TCC location), never the repo', () => {
      const p = ttydAttach.attachScriptPath(baseDir);
      assert.equal(p, path.join(baseDir, 'deploy', 'ttyd-attach.sh'));
      assert.ok(!p.includes(path.join('repo', 'deploy')), 'must not point back into the repo');
    });
  });

  describe('syncAttachScript', () => {
    it('copies the script (0755) when the destination is missing, creating the dir', () => {
      assert.equal(fs.existsSync(path.dirname(destPath)), false);
      const r = ttydAttach.syncAttachScript({ repoDir, baseDir });
      assert.equal(r.synced, true);
      assert.equal(r.reason, 'copied');
      assert.equal(r.path, destPath);
      assert.equal(fs.readFileSync(destPath, 'utf8'), '#!/usr/bin/env bash\necho v1\n');
      assert.equal(fs.statSync(destPath).mode & 0o777, 0o755, 'exec bit must be set');
    });

    it('is a no-op when the copy already matches (idempotent boot)', () => {
      ttydAttach.syncAttachScript({ repoDir, baseDir });
      const r = ttydAttach.syncAttachScript({ repoDir, baseDir });
      assert.equal(r.synced, false);
      assert.equal(r.reason, 'up-to-date');
    });

    it('refreshes the copy when the repo script changes (drift after an update)', () => {
      ttydAttach.syncAttachScript({ repoDir, baseDir });
      fs.writeFileSync(srcPath, '#!/usr/bin/env bash\necho v2-updated\n');
      const r = ttydAttach.syncAttachScript({ repoDir, baseDir });
      assert.equal(r.synced, true);
      assert.equal(r.reason, 'refreshed');
      assert.equal(fs.readFileSync(destPath, 'utf8'), '#!/usr/bin/env bash\necho v2-updated\n');
    });

    it('re-asserts the exec bit even when the bytes already match', () => {
      ttydAttach.syncAttachScript({ repoDir, baseDir });
      fs.chmodSync(destPath, 0o644); // simulate a copy that lost +x
      const r = ttydAttach.syncAttachScript({ repoDir, baseDir });
      assert.equal(r.reason, 'up-to-date');
      assert.equal(fs.statSync(destPath).mode & 0o777, 0o755, 'up-to-date path must still fix perms');
    });

    it('reports no-source (never throws) when the repo script is absent', () => {
      fs.rmSync(srcPath);
      const r = ttydAttach.syncAttachScript({ repoDir, baseDir });
      assert.equal(r.synced, false);
      assert.equal(r.reason, 'no-source');
      assert.equal(fs.existsSync(destPath), false);
    });

    it('returns an error reason instead of throwing when the dest dir cannot be created (boot must not crash)', () => {
      // Place a FILE where the ~/.tangleclaw/deploy directory needs to be, so
      // mkdirSync throws ENOTDIR — the boot/cutover callers must survive it.
      fs.writeFileSync(path.join(baseDir, 'deploy'), 'not a directory');
      let r;
      assert.doesNotThrow(() => { r = ttydAttach.syncAttachScript({ repoDir, baseDir }); });
      assert.equal(r.synced, false);
      assert.match(r.reason, /^error:/);
    });

    it('the real repo deploy/ttyd-attach.sh is the sync source (keeps copy == repo)', () => {
      // Guards against the install path and the sync source drifting apart:
      // syncing from the actual repo yields byte-identical content.
      const realRepo = path.join(__dirname, '..');
      const r = ttydAttach.syncAttachScript({ repoDir: realRepo, baseDir });
      assert.equal(r.synced, true);
      assert.equal(
        fs.readFileSync(destPath, 'utf8'),
        fs.readFileSync(path.join(realRepo, 'deploy', 'ttyd-attach.sh'), 'utf8')
      );
    });
  });
});

describe('Modern Raw target identity (#4448)', () => {
  const request = { project: 'Example', projectId: 11, sessionId: 7, mode: 'view' };
  const store = {
    projects: { get: () => ({ name: request.project }) },
    sessions: { getActive: () => ({ id: 7, tmuxSession: 'example' }) },
    launchSequences: { getBySession: () => ({ launchId: 'test-only' }) }
  };
  it('declines multi-window views and unknown or unsafe pane dimensions before creating a client', async () => {
    for (const geometry of [
      '@8,%11,2,100,30,on', '@8,,1,100,30,on', ',%11,1,100,30,on',
      '@8,%11,1,0,30,on', '@8,%11,1,100,30,unknown', '@8,%11,1,100,999,2'
    ]) {
      const exec = async (command, args) => ({ stdout: args.includes('show-environment')
        ? 'TANGLECLAW_PROJECT_ID=11\nTANGLECLAW_LAUNCH_ID=test-only\n'
        : `54,$7,example,${geometry},0,cli` });
      for (const mode of ['view', 'input']) {
        await assert.rejects(ttydAttach.rawTarget(store, { ...request, mode }, exec), /Raw terminal unavailable/, geometry);
      }
    }
  });

  it('requires a live launch and exact target even through the TCC proxy', async () => {
    const seen = [];
    const exec = async (command, args, opts) => {
      assert.equal(command, 'tmux');
      assert.ok(!opts.env.TMUX && !opts.env.TANGLECLAW_LAUNCH_ID);
      seen.push(args);
      if (args.includes('show-environment')) return { stdout: 'TANGLECLAW_PROJECT_ID=11\nTANGLECLAW_LAUNCH_ID=test-only\n' };
      return { stdout: args.includes('-L') ? '54,$7,example,@8,%11,1,100,30,on,0,cli' : '8,$2,example,@4,%7,1,80,25,off,1,tmux' };
    };
    const result = await ttydAttach.rawTarget(store, request, exec);
    assert.equal(result.pid, '54');
    assert.equal(result.id, '$7');
    assert.ok(seen[0].includes('=example:'));
    assert.ok(seen[2].includes('$7'));
    assert.ok(!JSON.stringify(result).includes('test-only'));
    await assert.rejects(ttydAttach.rawTarget(store, { ...request, sessionId: 8 }, exec));
    store.launchSequences.getBySession = () => ({ launchId: 'replacement' });
    await assert.rejects(ttydAttach.rawTarget(store, request, exec));
    store.sessions.getActive = () => null;
    await assert.rejects(ttydAttach.rawTarget(store, request, exec));
  });
});

describe('Admin Raw target identity (#4482)', () => {
  const launch = 'abcdefgh0123456789abcd';
  function fixture(seat, options = {}) {
    return async (cmd, args) => {
      assert.equal(cmd, 'tmux');
      assert.equal(args[0], '-N');
      assert.ok(!args.join(' ').includes(launch));
      const backing = args.includes('-L') || args.includes('/tmp/backing');
      if (args.includes('show-environment')) {
        const token = backing ? options.backingLaunch || launch : options.launch ?? launch;
        return { stdout: 'TANGLECLAW_ROLE=' + (options.role || seat) + '\nTANGLECLAW_LAUNCH_ID=' + token + '\n' };
      }
      assert.ok(args.includes('=tangleclaw-' + seat + ':'));
      const socket = backing ? '/tmp/backing' : '/tmp/default';
      const target = options.name || 'tangleclaw-' + seat;
      const processInfo = options.proxy && !backing ? '1,tmux' : '0,cli';
      return { stdout: [socket, options.panes || 1, 0, 87, '$2', target, '@4', options.pane || '%6',
        1, 100, 30, 'on', processInfo].join(',') };
    };
  }

  for (const seat of ['master', 'advisor']) {
    it('pins the role, socket, launch and pane of ' + seat + ' without a project', async () => {
      const resolve = (opts) => ttydAttach.rawTarget({}, { seat, mode: 'view' }, fixture(seat, opts));
      const current = await resolve({ proxy: true });
      assert.deepEqual(current.prefix, ['-S', '/tmp/backing']);
      assert.deepEqual(current.proxy.prefix, ['-S', '/tmp/default']);
      assert.equal(current.seat, seat);
      assert.ok(!JSON.stringify(current).includes(launch));
      const args = ttydAttach.rawArgs('/tmp/client', current, 'view');
      assert.ok(!args.includes('--writable'));
      assert.match(args.at(-1), /attach-session -E -r -f ignore-size/);
      assert.notDeepEqual(await resolve({ pane: '%9' }), await resolve({}));
      assert.notDeepEqual(await resolve({ launch: 'z'.repeat(22) }), await resolve({}));
      for (const opts of [{ panes: 2 }, { role: 'project' }, { launch: '' }, { launch: 'bad' },
        { name: 'other' }, { proxy: true, backingLaunch: 'x'.repeat(22) }]) {
        await assert.rejects(resolve(opts), /Raw terminal unavailable/);
      }
    });
  }

  it('never resolves arbitrary client tmux names as seats', async () => {
    await assert.rejects(ttydAttach.rawTarget({}, { seat: 'tangleclaw-master', mode: 'input' },
      () => assert.fail('unexpected tmux lookup')), /Raw terminal unavailable/);
  });
});

describe('Admin utility seat identity (#4482)', () => {
  const { ADMIN_UTILITY_SEAT_DEFS, ADMIN_SEAT_TAG } = require('../lib/admin-utility-seats');
  const home = require('../lib/tangleclaw-home').baseDir();
  for (const { key, name } of ADMIN_UTILITY_SEAT_DEFS) {
    it('checks both the home and management tag of ' + name, () => {
      const row = { name, path: path.join(home, 'admin-seats', key), tags: [ADMIN_SEAT_TAG] };
      assert.equal(ttydAttach.utilityIdentity(row), key);
      assert.equal(ttydAttach.utilityIdentity({ ...row, path: '/other' }), 'collision');
      assert.equal(ttydAttach.utilityIdentity({ ...row, tags: [] }), 'collision');
      assert.equal(ttydAttach.utilityIdentity({ ...row, name: 'Other' }), 'collision');
      assert.equal(ttydAttach.utilityIdentity({ name: 'Admin-Other' }), null);
    });
  }
});
