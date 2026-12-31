'use strict';

// #3487 (v6.9.0 look-ahead, Car V690-W2-C): the static public help KB
// exporter. Unit cases over its allowlists and validators, end-to-end exports
// of a synthetic repository into a temp directory (so leaks can be injected
// without touching the real docs), one export of THIS repository (proving its
// docs are clean), and the CLI's exit codes.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const exporter = require('../scripts/export-public-help-kb');
const helpIndex = require('../lib/help-index');
const f1 = require('../lib/v6/f1-knowledge-base');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/export-public-help-kb.js');
const REAL_REGISTRY = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/settings-registry.json'), 'utf8'));

/** A fresh temp directory outside the checkout. */
function tmp(prefix = 'tc-help-kb-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * A synthetic repository: a manifest with two help pages, the API Guide and one private
 * page outside docs/help/, a registry (the real one by default), and a
 * version.json.
 * @param {{pages?: Record<string, string>, extraManifestPages?: object[], registry?: object}} [o]
 * @returns {string} The repo root
 */
function fixtureRepo(o = {}) {
  const root = tmp('tc-help-kb-repo-');
  fs.mkdirSync(path.join(root, 'docs/help'), { recursive: true });
  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: '6.9.0' }));
  const pages = o.pages || {
    'getting-around.md': '# Getting around\n\nOpen the dashboard at http://localhost:3102 or https://tc.example.com:8443.\n\n## The header\n\nThe header shows CPU and memory.\n\n## Settings\n\nThe gear opens Settings; the default engine lives there.\n',
    'ports.md': '# Ports\n\n## Ranges\n\nBind 127.0.0.1 or 192.0.2.10 in examples; the project file is `.tangleclaw/project.json`.\n'
  };
  for (const [name, md] of Object.entries(pages)) fs.writeFileSync(path.join(root, 'docs/help', name), md);
  fs.writeFileSync(path.join(root, 'docs/api-guide.md'), '# API Guide\r\n\r\n## Routes\r\n\r\nCafé\r\n\r\n### Detail\r\n');
  fs.writeFileSync(path.join(root, 'docs/private-charter.md'), '# Private charter\n\n## Lanes\n\nTC-Lane-E owns /Users/someone/secret with token=sk-ant-abcdefghijklmnop.\n');
  const manifest = {
    schema: 'tc.manual-manifest/v1',
    pages: [
      { id: 'private-charter', path: 'docs/private-charter.md', title: 'Private charter', audience: ['nhe'], surfaces: [], sectionDepth: 2, sections: [{ anchor: 'private-charter', heading: 'Private charter' }, { anchor: 'lanes', heading: 'Lanes' }] },
      ...Object.keys(pages).map((name) => {
        const md = pages[name];
        const heads = require('../lib/product-manual').extractHeadings(md).filter((h) => h.level <= 2);
        return { id: `help-${name.replace(/\.md$/, '')}`, path: `docs/help/${name}`, title: heads[0] ? heads[0].text : name, audience: ['human', 'nhe'], surfaces: [], sectionDepth: 2, sections: heads.map((h) => ({ anchor: h.anchor, heading: h.text })) };
      }),
      { id: 'api-guide', path: 'docs/api-guide.md', title: 'API Guide', audience: ['human', 'nhe'], surfaces: [], sectionDepth: 2, sections: [{ anchor: 'api-guide', heading: 'API Guide' }, { anchor: 'routes', heading: 'Routes' }] },
      ...(o.extraManifestPages || [])
    ]
  };
  fs.writeFileSync(path.join(root, 'docs/manual-manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(root, 'docs/settings-registry.json'), JSON.stringify(o.registry || REAL_REGISTRY, null, 2));
  return root;
}

/** Export with the private-name check left out on purpose, unless a test names some. */
const exportKb = (options) => exporter.exportPublicHelpKb({ privateNames: false, ...options });
/** The same for a bundle built in memory. */
const buildKb = (options) => exporter.buildBundle({ privateNames: false, ...options });

/** Run the CLI as a child process. */
function cli(args, opts = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', ...opts });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('allowlists and validators', () => {
  it('allows only loopback and the RFC 5737 documentation ranges as IPs, and example hosts', () => {
    for (const ok of ['127.0.0.1', '192.0.2.1', '192.0.2.255', '198.51.100.7', '203.0.113.42']) assert.ok(exporter.isAllowlistedIp(ok), ok);
    for (const bad of ['10.0.0.5', '192.168.1.1', '100.64.12.34', '8.8.8.8', '192.0.3.1', '172.16.0.1']) assert.ok(!exporter.isAllowlistedIp(bad), bad);
    for (const ok of ['localhost', 'example.com', 'docs.example.com', 'EXAMPLE.ORG']) assert.ok(exporter.isPublicExampleHost(ok), ok);
    assert.ok(!exporter.isPublicExampleHost('studio.tail0a1b2c.ts.net'));
  });

  it('findLeaks: fails closed on every leak class the ruling names, and passes the documented public examples', () => {
    const leaks = (text) => exporter.findLeaks(text).map((l) => l.detector);
    assert.deepEqual(leaks('Open http://localhost:3102, 127.0.0.1, ::1, 192.0.2.10 or https://docs.example.com; see `.tangleclaw/project.json` and `.tangleclaw/plans/`.'), []);
    assert.ok(leaks('TC-Lane-E owns this').includes('fleet-lane-id'));
    assert.ok(leaks('workspace tc-lane-pm-0a1b2c3d').includes('fleet-lane-id'));
    assert.ok(leaks('from operator-bridge-0a1b2c3d').includes('bridge-id'));
    assert.ok(leaks('the project-master-0a1b2c3d workspace').includes('bridge-id'));
    assert.deepEqual(leaks('The project-master-settings card'), [], 'a prose slug is not a workspace id');
    assert.ok(leaks('lives in /Users/alex/Documents/x').includes('home-path'));
    assert.ok(leaks('on /home/alice/project').includes('home-path'));
    assert.ok(leaks('at studio.tail0a1b2c.ts.net').includes('tailnet-host'));
    assert.ok(leaks('bind 10.0.0.5 here').includes('ipv4'));
    assert.ok(leaks('bind 100.64.12.34 here').includes('ipv4'));
    assert.ok(leaks('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdefgh.ijklmnop').includes('bearer'));
    assert.ok(leaks('sk-ant-abcdefghijklmnopqrstuvwxyz').includes('api-key'));
    assert.ok(leaks('token=ghp_abcdefghijklmnopqrstuvwxyz0123').includes('github-token'));
    assert.ok(leaks('the database at .tangleclaw/tangleclaw.db').includes('tangleclaw-path'));
    assert.ok(leaks('read .tangleclaw/run/claude-tmp/x').includes('tangleclaw-path'));
    assert.deepEqual(leaks('Set by hand in .tangleclaw/project.json. Plans are in .tangleclaw/plans/.'), [], 'a full stop ends the sentence, not the path');
    assert.ok(leaks('Kept in .tangleclaw/tangleclaw.db.').includes('tangleclaw-path'));
    assert.ok(leaks('Kept in .tangleclaw/project.json.bak.').includes('tangleclaw-path'));
    assert.ok(leaks('mail me at someone@corp.internal').includes('email'));
    assert.deepEqual(leaks('mail support@example.com'), []);
    assert.ok(leaks('host fe80::1ff:fe23:4567:890a').includes('ipv6'));
    assert.deepEqual(leaks('at 13:03:22 today'), [], 'a clock time is not an address');
  });

  it('findLeaks: refuses what names one machine, network, install or channel, and passes the product\'s own words for them', () => {
    const cases = {
      'discord-webhook': {
        leak: ['https://discord.com/api/webhooks/123456789012345678/AbC-dEf_123', 'https://discordapp.com/api/v10/webhooks/1/x', 'DISCORD.COM/API/WEBHOOKS/1/x', 'https://ptb.discord.com/api/webhooks/1/x'],
        pass: ['https://discord.com/api/webhooks/<id>/<token>', 'a Discord webhook', 'https://discord.com/developers']
      },
      'slack-webhook': {
        leak: ['https://hooks.slack.com/services/T000/B000/XXXX', 'HOOKS.SLACK.COM/workflows/T0/A0/1'],
        pass: ['https://hooks.slack.com/services/<team>/<id>', 'https://slack.com/help', 'a Slack webhook']
      },
      'discord-channel': {
        leak: ['https://discord.com/channels/123456789012345678/234567890123456789', 'https://discord.com/channels/@me/123456789012345678'],
        pass: ['https://discord.com/channels/<server>/<channel>', 'order 123456789012345678', 'a Discord channel']
      },
      'exchange-id': { leak: ['mx_Ab-dEfGhIjKlMnOp', 'exchange `mx_AbCdEfGhIjKlMnOp`.'], pass: ['mx_short', 'an mx record'] },
      uuid: {
        leak: ['12345678-90ab-4cde-8f01-234567890abc', 'session 12345678-90AB-4CDE-8F01-234567890ABC.'],
        pass: ['00000000-0000-0000-0000-000000000000', '2026-12-25', '<session-id>']
      },
      'machine-path': {
        leak: ['/Volumes/Backup/x', '"/Volumes/Work"', '/root/.ssh/id', 'file:///root/x'],
        pass: ['docs/root/x', '<repo>/root/x', 'the root directory', '/rooted/x', '/volumes']
      },
      ipv6: {
        leak: ['fe80::1', 'http://[fe80::1]:3102/', 'fd00::a:1', 'fd7a:115c:a1e0::1', '::ffff:0a00:0005', 'fe80::'],
        pass: ['::1', 'http://[::1]:3102/', 'std::vector', 'p::before', 'at 13:03:22', 'file.test.js::adds', 'a :: b']
      },
      'temp-path': {
        leak: ['/private/var/folders/ab/cd1234/T/tc-x', '/var/folders/ab/cd1234/T', 'file:///private/tmp/x', '/PRIVATE/VAR/x', '/private/etc/hosts'],
        pass: ['/tmp/tc-example', '/var/log/x', 'a private/public split', '/private/varnish']
      },
      'private-host': {
        leak: ['studio.local', 'http://Some-Mac.local:3102/', 'ssh me@studio.local', 'STUDIO.LOCAL', 'nas.home.arpa', 'printer.lan', 'at studio.local.', 'a.b.local', 'db.corp.internal'],
        pass: ['settings.local.json', 'CLAUDE.local.md', '.env.local', 'an internal setting', 'x._internal.tick', 'localhost', 'a local file', 'local.example.com']
      },
      'home-relative-path': {
        leak: ['~/code/x', '~/.ssh/id_ed25519', '~/Projects/client', '~/projects', 'cd ~/', '~someone/x', '$HOME/code', '${HOME}/code', '"~/Documents/taxes"'],
        pass: ['~/Projects', '`~/Projects`', '"~/Projects"', 'outside ~/Documents, ~/Desktop and ~/Downloads.', 'about ~5/10', 'a ~10 ms wait']
      },
      'fleet-project': {
        leak: ['TangleClaw-Architect', 'the TangleClaw-ProjectManager session', 'tangleclaw-shared'],
        pass: ['TangleClaw-managed projects', 'a TangleClaw-launched pane', 'TangleClaw']
      },
      'web-address': {
        leak: ['https://tangle.acme-corp.dev/login', 'https://www.notion.so/acme/Plan-0a1b', '[the sheet](https://docs.google.com/document/d/1AbC/edit)', 'https://claude.ai/artifact/abc', 'HTTP://ACME-CORP.DEV', 'wss://acme-corp.dev/socket', '[x](//acme-corp.dev/x)', 'https:\\\\acme-corp.dev',
          'https://example.com.acme-corp.dev/', 'https://example.com@acme-corp.dev/', 'https://notexample.com', 'http://127.0.0.1.acme-corp.dev', 'http://192.168.1.7:3102', 'https://<name>.acme-corp.dev', 'http://[fd00::a:1]:3102/', 'https:acme-corp.dev/x', 'http://<host>.acme-corp.dev:3102/', 'http://<host>@acme-corp.dev/', 'http://<10.1.2.3>/'],
        pass: ['http://<host>:3102/', 'https://<your host>/', 'open `https://<your-host>`.', 'http://<host>:<port>/x', 'http://localhost:3102', 'open https://docs.example.com:8443/a?b=c#d.', '`https://example.org`', '**https://example.net**', '(http://127.0.0.1:3102)', 'http://192.0.2.10/x', 'http://[::1]:3102/', 'starts with `https://`', 'use https: or http:', 'and/or', '// a comment', 'a//b']
      },
      'tangleclaw-path': {
        leak: ['.tangleclaw/plans/acme-merger-2026.md', '.tangleclaw/memories/alex-salary.md', '.tangleclaw/priming/acme.md', '.tangleclaw/plans/../tangleclaw.db', '.tangleclaw/plans/..', '.tangleclaw/../x', '.tangleclaw/plans/été.md', '.tangleclaw/project.json/x', '.TANGLECLAW/plans/acme.md'],
        pass: ['`.tangleclaw/`', '.tangleclaw/plans', '.tangleclaw/plans/, .tangleclaw/priming/ and .tangleclaw/memories/.', '.tangleclaw/project.json:', '`.tangleclaw/plans/<name>.md`']
      },
      'credential-value': {
        leak: ['export GITHUB_TOKEN=q8Zr71LmXw2', 'DB_PASSWORD=invented1invented1', 'AWS_SECRET_ACCESS_KEY=abc/def+ghi', '"serviceToken": "0a1b2c3d"', "deletePassword: 'invented one'", 'x-api-key-2: abc', 'API_TOKENS=abc,def', 'secrets: Xy12', 'DB_PASSWORD=<your password>invented', 'DB_PASSWORD=12345678', '{\\"loginToken\\": \\"abc\\"}',
          '`token`: q8Zr71LmXw2', '`password`: invented', '"password" = invented', '**token**: q8Zr71LmXw2', '**GITHUB_TOKEN**: q8Zr71LmXw2', '**Token:** q8Zr71LmXw2', '**`DB_PASSWORD`**: `invented`', 'DB_PASS=invented', 'SIGNING_KEY=invented', 'TS_AUTHKEY=invented', 'ADMIN_PWD: invented',
          'API key: q8Zr71LmXw2', '**API key**: q8Zr71LmXw2', '`Access key`: invented', 'Private key = invented', 'Auth key: invented', 'pass phrase: invented', 'DB_PASSWORD=$ecret123', 'DB_PASSWORD=${ecret123}'],
        pass: ['`token`: <your token>', '**GITHUB_TOKEN**: `<your token>`', '**Token:** <your token>', '**Secrets:** the names only', 'SIGNING_KEY=$KEY', 'SIGNING_KEY=${SIGNING_KEY}', 'API key: <your key>', 'an API key is',  'TS_AUTHKEY=<your key>', 'key: value', 'a keyboard: small', 'GITHUB_TOKEN=<your token>', '`DB_PASSWORD=<password>`', '"serviceToken": "<token>"', 'GITHUB_TOKEN=$TOKEN', 'GITHUB_TOKEN="${TOKEN}"', 'serviceTokenEnabled: true', '"deletePassword": null', 'secrets: the names only', 'maxTokens: 4,096', 'the service token', 'a password hash']
      },
      'credential-cell': {
        leak: ['| GITHUB_TOKEN | q8Zr71LmXw2 |', '| `token` | `q8Zr71LmXw2` |', '| **DB_PASS** | hunter2 |', '|password|12345678|', '| API key | q8Zr71LmXw2 |', '| token | q8Zr71LmXw2', '| token | q8Zr71LmXw2\n| next | row |'],
        pass: ['| Token | Meaning |', '| `GITHUB_TOKEN` | The token for GitHub |', '| `token` | `<your token>` |', '| DB_PASS | $DB_PASS |', '| Password | — |', '| token |', '| API key | Optional |', '| API key | Optional', '| token | The token for GitHub\n']
      },
      'credential-option': {
        leak: ['tc login --token q8Zr71LmXw2', '--db-password invented', "--api-key 'q8Zr'", '--pass invented', '--signing-key invented', '--token <your token>q8Zr'],
        pass: ['tc login --token <your token>', '--db-password "$DB_PASSWORD"', '--token --verbose', 'the `--token` option', '--keyboard small', '--monkey x']
      },
      'service-key': {
        leak: ['tcsk_Ab12Cd34Ef56', 'tc_master_Ab12Cd34', 'bht_Ab12Cd34', 'mbk_Ab12Cd34', 'tskey-auth-kAb12Cd34', `sk_${'live'}_Ab12Cd34Ef56`, 'glpat-Ab12Cd34Ef56', `npm_${'Ab12'.repeat(9)}`, `hf_${'Ab12'.repeat(8)}`, `AIza${'Ab12'.repeat(9)}`, `xapp-1-${'Ab12'.repeat(3)}`],
        pass: ['tcsk_', 'tskey-auth-<key>', 'npm_config_registry', 'global-settings', 'sk_live_<key>']
      },
      'telegram-token': { leak: [`123456789:${'Ab1_-'.repeat(7)}`], pass: ['at 12:30:45', '123456:abc'] },
      'discord-token': { leak: [`${'Ab12'.repeat(6)}.Ab12Cd.${'Ab-_1'.repeat(6)}`], pass: ['a.b.c', 'settings.local.json'] },
      'password-hash': { leak: [`$2a$14$${'Ab./1'.repeat(10)}`, '$argon2id$v=19$m=65536,t=3,p=4$YWJj'], pass: ['costs $2', '$HOME', '$1 and $2'] },
      'long-hex': { leak: ['0a1b2c3d'.repeat(8), '0A1B2C3D'.repeat(4)], pass: ['0a1b2c3', '0a1b2c3d'.repeat(3), 'a'.repeat(31)] },
      bearer: { leak: ['Bearer QwErTyUiOpAsDfG', 'Bearer ABCDEFGH', 'bearer abc123'], pass: ['a bearer token', 'Bearer service', 'Bearer <your token>'] },
      'html-comment': { leak: ['<!-- ask Alex -->', 'a <!--\nTODO\n--> b', '<!-- never closed', '<!-- tc:video videos/a.mp4 --> <!-- more -->', '<!-- tc:video videos/a.mp4 ask Alex -->'], pass: ['<!-- tc:video videos/a.mp4 -->', 'a <- b', 'x --> y'] },
      'user-at-host': { leak: ['ssh deploy@buildbox', 'scp x root@build-box.acme:/x', 'deploy@10.1.2.3'], pass: ['ssh deploy@example.com.', 'me@localhost', 'npm i left-pad@1.3.0', '@scope/name', 'at @ once'] },
      'host-and-port': { leak: ['buildbox:3102', 'on build.acme-corp.dev:443.', '"nas:22"'], pass: ['localhost:3102', 'tc.example.com:8443', 'port 3102', 'at 13:03', 'a:b', 'step 1:20', 'gemma3:27b'] },
      'home-path': { leak: ['C:\\Users\\alex\\x'], pass: ['C:\\Windows'] },
      'fleet-lane-id': { leak: ['TC-Lane', 'TC-LANE-E', 'the TC-Lanes'], pass: ['a lane', 'tc-lanelet'] },
      'workspace-id': {
        leak: ['acme-portal-0a1b2c3d', 'to `acme-0A1B2C3D`', 'project-master-0a1b2c3d'],
        pass: ['settings-registry-global', 'project-master-settings', 'a1b2c3d4', 'tab-session-1234567']
      }
    };
    for (const [detector, { leak, pass }] of Object.entries(cases)) {
      const hits = (text) => exporter.findLeaks(text).filter((l) => l.detector === detector).length;
      for (const text of leak) assert.ok(hits(text) > 0, `${detector} should refuse ${text}`);
      for (const text of pass) assert.equal(hits(text), 0, `${detector} should pass ${text}`);
    }
  });

  it('privateNamePatterns: finds a project name however it is joined, whole words only, and never the product\'s own names', () => {
    const patterns = exporter.privateNamePatterns(['Acme Portal', 'x.y+z', 'TangleClaw', 'PortHub', 'Café']);
    const found = (text) => exporter.findLeaks(text, patterns).map((l) => l.detector);
    for (const text of ['Acme Portal', 'the acme-portal repo', 'ACME_PORTAL=1', '"acme  portal"', 'AcmePortal', 'acmeportal', 'acme.portal', 'on x.y+z now', 'café']) assert.deepEqual(found(text), ['private-name'], text);
    for (const text of ['acmeportals', 'Acme Portals', 'an acme', 'xzy+z', 'TangleClaw', 'PortHub', 'cafés']) assert.deepEqual(found(text), [], text);
    for (const [name, text] of [['Caf\u00e9', 'cafe\u0301'], ['Cafe\u0301', 'caf\u00e9']]) {
      assert.equal(exporter.findLeaks(text, exporter.privateNamePatterns([name])).length, 1, 'an accent written the other way is the same name');
    }
    assert.deepEqual(exporter.findLeaks('Acme Portal'), [], 'names are only known when they are given');
    assert.equal(exporter.findLeaks('the acme portal', exporter.privateNamePatterns(['AcmePortal'])).length, 1, 'a name given as one word is found as two');
    for (const bad of [['ok', ''], ['--'], [7], 'Acme', { a: 1 }]) assert.throws(() => exporter.privateNamePatterns(bad), (e) => e.code === 'USAGE', JSON.stringify(bad));
  });

  it('isStructuralAllowance covers exactly the bundle\'s own fixed shapes and nothing credential-like', () => {
    assert.ok(exporter.isStructuralAllowance('key-value', '"secret": false,'));
    assert.ok(exporter.isStructuralAllowance('key-value', '"secret": true'));
    assert.ok(exporter.isStructuralAllowance('key-value', 'Secret: the value is never shown, returned or logged'));
    assert.ok(exporter.isStructuralAllowance('key-value', 'Secret: the value is never shown, returned or logged\\n- Routes: `GET /api/config`\\n- Read more: help-settings#x'));
    assert.ok(!exporter.isStructuralAllowance('key-value', 'Secret: the value is never shown, returned or logged\\ntoken=abc'));
    assert.ok(!exporter.isStructuralAllowance('key-value', '"secret": "hunter2"'));
    assert.ok(!exporter.isStructuralAllowance('key-value', 'secret: hunter2'));
    assert.ok(exporter.isStructuralAllowance('bearer', 'bearer service'));
    assert.ok(!exporter.isStructuralAllowance('bearer', 'Bearer abc123def456'));
    assert.ok(!exporter.isStructuralAllowance('bearer', 'Bearer eyJhbGciOiJIUzI1NiJ9.abc.def'));
    assert.ok(!exporter.isStructuralAllowance('home-path', '/Users/x'));
    // The bundle is pretty-printed, one key per line: that is the shape the allowance admits.
    assert.deepEqual(exporter.findLeaks('{\n  "secret": false,\n  "key": "theme"\n}'), []);
    assert.ok(exporter.findLeaks('{"secret": false, "key": "theme"}').length > 0, 'a one-line object is NOT the bundle\'s shape and still fails closed');
    assert.ok(exporter.findLeaks('{\n  "secret": "hunter2"\n}').length > 0);
  });

  it('validateVideoUrl accepts https:// and safe relative paths, refuses javascript:, data:, protocol-relative and climbing paths', () => {
    assert.equal(exporter.validateVideoUrl('https://videos.example.com/intro.mp4'), 'https://videos.example.com/intro.mp4');
    assert.equal(exporter.validateVideoUrl('videos/intro.mp4'), 'videos/intro.mp4');
    assert.equal(exporter.validateVideoUrl('/docs/videos/intro.mp4'), '/docs/videos/intro.mp4');
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html;base64,AAAA', 'http://videos.example.com/x.mp4', '//evil.example/x.mp4', '../x.mp4', 'videos/../../x.mp4', '%2e%2e/x.mp4', 'videos/.%2E/x.mp4', 'videos/%2e%2e%2fx.mp4', 'https://', 'https:example.com/a', 'https:/example.com/a', 'https://localhost:3102/v', 'https://127.0.0.1/v', 'https://[::1]/v', 'https://2130706433/v', 'https://me@videos.example.com/v', 'file:///etc/passwd', ' https://ok.example.com', 'a b.mp4', '', 42]) {
      assert.throws(() => exporter.validateVideoUrl(bad), (e) => e instanceof exporter.ExportRefused && e.code === 'BAD_VIDEO_URL', String(bad));
    }
  });

  it('sanitizeRegistryEntry keeps metadata only for secret and internal entries and fails closed on a value they carry', () => {
    const secret = REAL_REGISTRY.entries.find((e) => e.key === 'serviceToken');
    const internal = REAL_REGISTRY.entries.find((e) => e.exposure === 'internal');
    const plain = REAL_REGISTRY.entries.find((e) => e.key === 'theme');
    assert.ok(!('default' in exporter.sanitizeRegistryEntry(secret)));
    assert.ok(!('default' in exporter.sanitizeRegistryEntry(internal)));
    assert.equal(exporter.sanitizeRegistryEntry(internal).internalReason, internal.internalReason);
    assert.equal(exporter.sanitizeRegistryEntry(plain).default, 'dark');
    for (const field of ['default', 'value', 'exampleSecret']) {
      assert.throws(() => exporter.sanitizeRegistryEntry({ ...secret, [field]: 'tok_123' }), (e) => e.code === 'REGISTRY_SECRET_VALUE', field);
      assert.throws(() => exporter.sanitizeRegistryEntry({ ...internal, [field]: 'x' }), (e) => e.code === 'REGISTRY_SECRET_VALUE', field);
    }
  });
});

describe('output target vetting (Arc §5)', () => {
  it('requires --out, refuses the checkout, docs/, website/ and any TangleClaw-Website path, and allows those only with --force-tmp-target inside the OS temp dir', () => {
    const opts = { root: ROOT };
    assert.throws(() => exporter.resolveOutDir(undefined, opts), (e) => e.code === 'USAGE');
    assert.throws(() => exporter.resolveOutDir('', opts), (e) => e.code === 'USAGE');
    for (const inside of [ROOT, path.join(ROOT, 'docs'), path.join(ROOT, 'website'), path.join(ROOT, 'docs/help/out'), path.join(ROOT, 'public/kb')]) {
      assert.throws(() => exporter.resolveOutDir(inside, opts), (e) => e.code === 'BAD_TARGET', inside);
      assert.throws(() => exporter.resolveOutDir(inside, { ...opts, forceTmpTarget: true }), (e) => e.code === 'BAD_TARGET', `${inside} even forced: not in tmp`);
    }
    const sibling = path.join(path.dirname(ROOT), 'TangleClaw-Website', 'docs');
    assert.throws(() => exporter.resolveOutDir(sibling, opts), (e) => e.code === 'BAD_TARGET' && /TangleClaw-Website/.test(e.message));
    const tmpSite = path.join(tmp(), 'TangleClaw-Website', 'docs');
    assert.throws(() => exporter.resolveOutDir(tmpSite, opts), (e) => e.code === 'BAD_TARGET');
    assert.equal(path.basename(exporter.resolveOutDir(tmpSite, { ...opts, forceTmpTarget: true })), 'docs', 'forced, and inside tmp');
    const plain = path.join(tmp(), 'bundle');
    assert.equal(path.basename(exporter.resolveOutDir(plain, opts)), 'bundle');
    const file = path.join(tmp(), 'a-file');
    fs.writeFileSync(file, 'x');
    assert.throws(() => exporter.resolveOutDir(file, opts), (e) => e.code === 'BAD_TARGET');
  });

  it('writes only to a missing or empty directory, so a withdrawn page cannot stay behind', () => {
    const root = fixtureRepo();
    const out = path.join(tmp(), 'bundle');
    fs.mkdirSync(out);
    exportKb({ out, root, version: '6.9.0' });
    assert.throws(() => exportKb({ out, root, version: '6.9.0' }), (e) => e.code === 'BAD_TARGET' && /missing or empty/.test(e.message));
    const repo = path.join(tmp(), 'repo');
    fs.mkdirSync(repo);
    const linked = tmp();
    fs.symlinkSync(repo, path.join(linked, 'pages'));
    for (const forceTmpTarget of [false, true]) {
      assert.throws(() => exportKb({ out: linked, root, version: '6.9.0', forceTmpTarget }), (e) => e.code === 'BAD_TARGET');
    }
    assert.throws(() => exporter.writeBundle(linked, { 'pages/x.md': 'x' }), (e) => e.code === 'EEXIST', 'nor does the writer follow the link');
    assert.deepEqual(fs.readdirSync(repo), []);
    const nowhere = path.join(tmp(), 'link');
    fs.symlinkSync(path.join(root, 'not-there'), nowhere);
    assert.throws(() => exporter.resolveOutDir(nowhere, { root }), (e) => e.code === 'BAD_TARGET');
  });

  it('knows the checkout by its name on disk, however the target is typed', () => {
    const root = fixtureRepo();
    const typed = path.join(path.dirname(root), path.basename(root).toUpperCase());
    const target = path.join(typed, 'DOCS', 'newdir');
    if (fs.existsSync(typed)) {
      assert.throws(() => exporter.resolveOutDir(target, { root }), (e) => e.code === 'BAD_TARGET' && /checkout/.test(e.message));
    } else {
      // Where the disk tells the two names apart, this is another folder.
      assert.equal(path.basename(path.dirname(path.dirname(exporter.resolveOutDir(target, { root })))), path.basename(typed));
    }
  });

  it('sees through a symlinked parent into the checkout', () => {
    const dir = tmp();
    const link = path.join(dir, 'link-to-repo');
    fs.symlinkSync(ROOT, link);
    assert.throws(() => exporter.resolveOutDir(path.join(link, 'kb-out'), { root: ROOT }), (e) => e.code === 'BAD_TARGET');
  });
});

describe('end to end over a synthetic repository', () => {
  it('exports only help, the API Guide and the registry without opening unrelated pages', (t) => {
    const root = fixtureRepo();
    const read = t.mock.method(fs, 'readFileSync');
    const walk = t.mock.method(fs, 'readdirSync');
    const out = path.join(tmp(), 'bundle');
    const result = exportKb({ out, root, version: '6.9.0' });
    assert.ok(!read.mock.calls.some((c) => String(c.arguments[0]).endsWith('private-charter.md')));
    assert.ok(!walk.mock.calls.some((c) => String(c.arguments[0]).includes('/docs')));
    assert.deepEqual(result.files, ['bundle.json', 'manifest.json', 'pages/api-guide.md', 'pages/help-getting-around.md', 'pages/help-ports.md', 'pages/settings-registry-global.md', 'pages/settings-registry-project.md', 'search-index.json', 'settings-registry.json']);
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.pages.map((p) => p.id), ['help-getting-around', 'help-ports', 'api-guide', 'settings-registry-global', 'settings-registry-project']);
    assert.ok(!manifest.pages.some((p) => p.id === 'private-charter'));
    const everything = result.files.map((f) => fs.readFileSync(path.join(out, f), 'utf8')).join('\n');
    assert.ok(!/Private charter|TC-Lane-E|sk-ant-|\/Users\/someone/.test(everything), 'no private page content reaches the bundle');
    const guide = manifest.pages.find((p) => p.id === 'api-guide');
    const source = fs.readFileSync(path.join(root, 'docs/api-guide.md'));
    assert.deepEqual(fs.readFileSync(path.join(out, guide.file)), source);
    assert.equal(manifest.schema, 'tc.public-help-kb/v1');
    assert.deepEqual(manifest.pages.filter((p) => 'integrity' in p), [guide]);
    assert.ok(!('sha256' in guide));
    assert.match(guide.integrity, /^sha256-[A-Za-z0-9+/]{43}=$/);
    assert.deepEqual(Buffer.from(guide.integrity.slice(7), 'base64'), createHash('sha256').update(source).digest());
    assert.equal(guide.title, 'API Guide');
    assert.deepEqual(guide.sections.map((s) => s.anchor), ['api-guide', 'routes']);
    assert.equal(manifest.pages.find((p) => p.id === 'help-ports').videoUrl, undefined);
    assert.equal(manifest.pages.find((p) => p.id === 'settings-registry-global').virtual, true);
  });

  it('search-index.json is in parity with lib/help-index.js: same sections, same citations, same slugs, same order (Arc §4)', () => {
    const root = fixtureRepo();
    const out = path.join(tmp(), 'bundle');
    exportKb({ out, root, version: '6.9.0' });
    const index = JSON.parse(fs.readFileSync(path.join(out, 'search-index.json'), 'utf8'));
    const manifest = require('../lib/product-manual').readManualManifest(path.join(root, 'docs/manual-manifest.json'));
    const helpOnly = { ...manifest, pages: manifest.pages.filter((p) => p.path.startsWith('docs/help/') || p.path === 'docs/api-guide.md') };
    const contents = {};
    for (const p of helpOnly.pages) contents[p.path] = fs.readFileSync(path.join(root, p.path), 'utf8');
    const expected = helpIndex.buildHelpSnapshot(helpOnly, contents, helpIndex.loadRegistry(path.join(root, 'docs/settings-registry.json')), '6.9.0');
    assert.deepEqual(index.sections.map((s) => s.citation), expected.sections.map((s) => s.citation));
    assert.deepEqual(index.sections.map((s) => [s.anchor, s.heading, s.text]), expected.sections.map((s) => [s.anchor, s.heading, s.text]));
    // The slugs are f1's own: re-deriving them with sectionsOf agrees.
    for (const p of helpOnly.pages) {
      const anchors = f1.sectionsOf(contents[p.path], 2).map((s) => `${p.id}#${s.anchor}`);
      assert.deepEqual(index.sections.filter((s) => s.pageId === p.id).map((s) => s.citation), anchors);
    }
    const registrySections = index.sections.filter((s) => s.pageId.startsWith('settings-registry-'));
    assert.ok(registrySections.length >= REAL_REGISTRY.entries.length);
    assert.ok(registrySections.some((s) => s.citation === 'settings-registry-global#default-engine-defaultengine'));
  });

  it('is deterministic byte for byte across two exports, and carries no timestamp unless --stamp asks', () => {
    const root = fixtureRepo();
    const a = path.join(tmp(), 'a');
    const b = path.join(tmp(), 'b');
    const first = exportKb({ out: a, root, version: '6.9.0' });
    exportKb({ out: b, root, version: '6.9.0' });
    for (const f of first.files) assert.equal(fs.readFileSync(path.join(a, f), 'utf8'), fs.readFileSync(path.join(b, f), 'utf8'), f);
    assert.ok(!('generatedAt' in JSON.parse(fs.readFileSync(path.join(a, 'bundle.json'), 'utf8'))));
    const c = path.join(tmp(), 'c');
    exportKb({ out: c, root, version: '6.9.0', stamp: true });
    assert.match(JSON.parse(fs.readFileSync(path.join(c, 'bundle.json'), 'utf8')).generatedAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  it('binds integrity to the emitted API Guide including its final newline, and scans the field', () => {
    const root = fixtureRepo();
    const version = '6.9.0';
    const integrity = () => {
      const out = path.join(tmp(), 'bundle');
      exportKb({ root, version, out });
      const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
      const guide = manifest.pages.find((p) => p.id === 'api-guide');
      const bytes = fs.readFileSync(path.join(out, 'pages/api-guide.md'));
      assert.equal(guide.integrity, 'sha256-' + createHash('sha256').update(bytes).digest('base64'));
      return guide.integrity;
    };
    const first = integrity();
    assert.throws(() => buildKb({ root, version, privateNames: [first] }),
      (e) => e.code === 'LEAK' && e.details.leaks.some((l) => l.file === 'manifest.json' && l.detector === 'private-name'));
    const source = path.join(root, 'docs/api-guide.md');
    fs.truncateSync(source, fs.statSync(source).size - 2);
    assert.notEqual(integrity(), first);
    fs.appendFileSync(source, '\n' + 'abcd'.repeat(16));
    assert.throws(() => buildKb({ root, version }),
      (e) => e.code === 'LEAK' && e.details.leaks.some((l) => l.file === 'pages/api-guide.md' && l.detector === 'long-hex'));
  });

  it('video slots: from a --videos map or a page marker, validated; a bad URL refuses the export', () => {
    const root = fixtureRepo({ pages: { 'tour.md': '# Tour\n\n<!-- tc:video https://videos.example.com/tour.mp4 -->\n\n## Start\n\nWatch the tour.\n', 'plain.md': '# Plain\n\n## One\n\nText.\n' } });
    const out = path.join(tmp(), 'bundle');
    exportKb({ out, root, version: '6.9.0', videos: { 'help-plain': 'videos/plain.mp4' } });
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    assert.equal(manifest.pages.find((p) => p.id === 'help-tour').videoUrl, 'https://videos.example.com/tour.mp4');
    assert.equal(manifest.pages.find((p) => p.id === 'help-plain').videoUrl, 'videos/plain.mp4');
    assert.throws(() => exportKb({ out: path.join(tmp(), 'x'), root, version: '6.9.0', videos: { 'help-plain': 'javascript:alert(1)' } }), (e) => e.code === 'BAD_VIDEO_URL');
    for (const id of ['help-plian', 'settings-registry-global']) {
      assert.throws(() => buildKb({ root, version: '6.9.0', videos: { [id]: 'videos/plain.mp4' } }), (e) => e.code === 'BAD_VIDEO_PAGE' && e.message.includes(id), 'a video for no page is a mistake, not a no-op');
    }
    assert.throws(() => buildKb({ root, version: '6.9.0', videos: { 'help-plain': 'https://videos.acme-corp.dev/x.mp4' } }), (e) => e.code === 'BAD_VIDEO_URL' && /videos\.acme-corp\.dev is not on PUBLIC_EXAMPLE_HOSTS/.test(e.message), 'a video host is held to the same list, and the refusal says where to add it');
    const evil = fixtureRepo({ pages: { 'tour.md': '# Tour\n\n<!-- tc:video data:text/html,x -->\n\n## Start\n\nText.\n' } });
    const target = path.join(tmp(), 'y');
    assert.throws(() => exportKb({ out: target, root: evil, version: '6.9.0' }), (e) => e.code === 'BAD_VIDEO_URL');
    assert.ok(!fs.existsSync(path.join(target, 'manifest.json')), 'nothing was written');
  });

  it('requires one exact API Guide pair and at least one ordinary help page', () => {
    const root = fixtureRepo();
    const file = path.join(root, 'docs/manual-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    const guide = manifest.pages.pop();
    for (const extras of [
      [], [guide, guide], [{ ...guide, id: 'wrong' }], [{ ...guide, path: 'docs/private-charter.md' }],
      [{ ...guide, path: 'docs/help/../api-guide.md' }], [guide, { ...guide, id: 'alias' }],
      [guide, { ...guide, id: 'alias', path: 'docs/./api-guide.md' }],
      [guide, { ...guide, id: 'API-Guide', path: 'docs/unrelated.md' }]
    ]) {
      fs.writeFileSync(file, JSON.stringify({ ...manifest, pages: [...manifest.pages, ...extras] }));
      assert.throws(() => exporter.resolveInputs(root), (e) => e instanceof exporter.ExportRefused && e.code === 'BAD_INPUT');
    }
    assert.throws(() => exporter.resolveInputs(fixtureRepo({ pages: {} })), /no page under docs\/help/);
  });

  it('requires the canonical regular API Guide file and parent, with exact UTF-8 bytes', () => {
    const root = fixtureRepo();
    const guide = path.join(root, 'docs/api-guide.md');
    const refuses = () => assert.throws(() => buildKb({ root, version: '6.9.0' }),
      (e) => e instanceof exporter.ExportRefused && e.code === 'BAD_INPUT');
    fs.writeFileSync(guide, Buffer.from([0xff]));
    refuses();
    fs.unlinkSync(guide);
    refuses();
    fs.mkdirSync(guide);
    refuses();
    fs.rmdirSync(guide);
    fs.symlinkSync(path.join(root, 'docs/help/ports.md'), guide);
    refuses();
    const other = fixtureRepo();
    fs.renameSync(path.join(other, 'docs'), path.join(other, 'linked'));
    fs.symlinkSync(path.join(other, 'linked'), path.join(other, 'docs'), 'dir');
    assert.throws(() => exporter.resolveInputs(other), (e) => e.code === 'BAD_INPUT');
  });

  it('fails closed on API Guide leaks in Markdown and derived search or manifest text', () => {
    const root = fixtureRepo();
    const out = path.join(tmp(), 'bundle');
    const guide = path.join(root, 'docs/api-guide.md');
    const clean = fs.readFileSync(guide, 'utf8');
    const refused = (file) => assert.throws(() => exportKb({ root, out, version: '6.9.0', privateNames: ['Orchid Team'] }),
      (e) => e instanceof exporter.ExportRefused && e.code === 'LEAK' && e.details.leaks.some((hit) => hit.file === file));
    for (const leak of ['TC-Lane-E', 'password=forbidden', 'Orchid-Team', '<!-- withheld -->']) {
      fs.writeFileSync(guide, clean + '\n' + leak);
      refused('pages/api-guide.md');
      refused('search-index.json');
    }
    const result = cli(['--root', root, '--out', out, '--no-private-names']);
    assert.equal(result.status, exporter.EXIT.REFUSED);
    fs.writeFileSync(guide, clean);
    const file = path.join(root, 'docs/manual-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.pages.find((p) => p.id === 'api-guide').title = 'Orchid Team';
    fs.writeFileSync(file, JSON.stringify(manifest));
    refused('manifest.json');
    assert.ok(!fs.existsSync(out));
  });

  it('refuses a symlinked help page and a manifest path that escapes docs/help/ (Arc §1)', () => {
    const root = fixtureRepo();
    fs.symlinkSync(path.join(root, 'docs/private-charter.md'), path.join(root, 'docs/help/sneaky.md'));
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'docs/manual-manifest.json'), 'utf8'));
    manifest.pages.push({ id: 'help-sneaky', path: 'docs/help/sneaky.md', title: 'Sneaky', audience: ['human'], surfaces: [], sectionDepth: 2, sections: [{ anchor: 'private-charter', heading: 'Private charter' }, { anchor: 'lanes', heading: 'Lanes' }] });
    fs.writeFileSync(path.join(root, 'docs/manual-manifest.json'), JSON.stringify(manifest));
    assert.throws(() => exporter.resolveInputs(root), (e) => e.code === 'BAD_INPUT' && /symlink/.test(e.message));
    const root2 = fixtureRepo();
    const m2 = JSON.parse(fs.readFileSync(path.join(root2, 'docs/manual-manifest.json'), 'utf8'));
    m2.pages.push({ id: 'help-escape', path: 'docs/help/../private-charter.md', title: 'Escape', audience: ['human'], surfaces: [], sectionDepth: 2, sections: [] });
    fs.writeFileSync(path.join(root2, 'docs/manual-manifest.json'), JSON.stringify(m2));
    assert.throws(() => exporter.resolveInputs(root2), (e) => e.code === 'BAD_INPUT');
    const root3 = fixtureRepo();
    fs.mkdirSync(path.join(root3, 'docs/help/sub'));
    fs.writeFileSync(path.join(root3, 'docs/help/sub/deep.md'), '# Deep\n## A\nx');
    const m3 = JSON.parse(fs.readFileSync(path.join(root3, 'docs/manual-manifest.json'), 'utf8'));
    m3.pages.push({ id: 'help-deep', path: 'docs/help/sub/deep.md', title: 'Deep', audience: ['human'], surfaces: [], sectionDepth: 2, sections: [] });
    fs.writeFileSync(path.join(root3, 'docs/manual-manifest.json'), JSON.stringify(m3));
    assert.throws(() => exporter.resolveInputs(root3), (e) => e.code === 'BAD_INPUT' && /plain file name/.test(e.message));
  });

  it('refuses a page id that is more than a plain name, and a docs/help that lives elsewhere', () => {
    const withId = (id) => {
      const root = fixtureRepo();
      const file = path.join(root, 'docs/manual-manifest.json');
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      manifest.pages.find((p) => p.id === 'help-ports').id = id;
      fs.writeFileSync(file, JSON.stringify(manifest));
      return root;
    };
    for (const id of ['../../escaped', 'help/ports', 'Help-Ports', 'help.ports', 'help ports', 'help-ports\n', 'settings-registry-global']) {
      const out = path.join(tmp(), 'a', 'bundle');
      assert.throws(() => exportKb({ out, root: withId(id), version: '6.9.0' }), (e) => e.code === 'BAD_INPUT' && /page id/.test(e.message), id);
      assert.ok(!fs.existsSync(path.dirname(out)), `${id}: nothing was written`);
    }
    assert.equal(exporter.resolveInputs(withId('help-ports-2')).pages.length, 3);

    const root = fixtureRepo();
    const elsewhere = path.join(tmp(), 'help');
    fs.renameSync(path.join(root, 'docs/help'), elsewhere);
    fs.symlinkSync(elsewhere, path.join(root, 'docs/help'));
    assert.throws(() => exporter.resolveInputs(root), (e) => e.code === 'BAD_INPUT' && /link to another folder/.test(e.message));
  });

  it('checks a JSON value as it is, not only escaped: a line break hides no name', () => {
    const registry = structuredClone(REAL_REGISTRY);
    registry.description = 'One line\ntc-lane-a';
    const root = fixtureRepo({ registry });
    assert.throws(() => buildKb({ root, version: '6.9.0' }), (e) => {
      assert.deepEqual(e.details.leaks, [{ file: 'settings-registry.json', detector: 'fleet-lane-id', sample: 'tc-lane-a' }]);
      return e.code === 'LEAK';
    });
  });

  it('exports the forms a guide should use instead, at the end of a line too', () => {
    const lines = ['Run `export GITHUB_TOKEN=<your token>`', 'or DB_PASSWORD=<password>', 'or GITHUB_TOKEN=$TOKEN', 'Set serviceTokenEnabled: true', 'Open http://localhost:3102', 'or https://tc.example.com:8443.', 'Use ssh deploy@example.com', 'See .tangleclaw/plans/', 'and .tangleclaw/project.json', 'Send a bearer token'];
    const { files } = buildKb({ root: fixtureRepo({ pages: { 'forms.md': `# Forms\n\n## All\n\n${lines.join('\n')}\n` } }), version: '6.9.0' });
    for (const line of lines) assert.ok(files['pages/help-forms.md'].includes(line));
  });

  it('lets a placeholder stand beside any credential name, and nothing else with it', () => {
    const asJson = (text) => JSON.stringify(text);
    const names = ['TOKEN', 'token', 'password', 'GITHUB_TOKEN', 'DB_PASSWORD', 'serviceToken'];
    const placeholders = ['<your token>', '$TOKEN', '${TOKEN}', '"<your token>"', "'$TOKEN'", '`<your token>`'];
    const after = ['', '.', '`', ' and restart.', ', then restart', '\nThen restart.', '\nor GITHUB_TOKEN=$TOKEN'];
    for (const name of names) {
      for (const separator of ['=', ': ']) {
        for (const placeholder of placeholders) {
          for (const end of after) {
            const text = `Set ${name}${separator}${placeholder}${end}`;
            for (const form of [text, asJson(text)]) assert.deepEqual(exporter.findLeaks(form), [], form);
          }
        }
      }
    }
    const leaks = ['q8Zr71LmXw2', '.q8Zr71LmXw2', '-q8Zr71LmXw2', ' and password=q8Zr71LmXw2', '\nDB_PASSWORD=q8Zr71LmXw2', ', API_KEY="q8Zr71LmXw2"', ' or $TOKEN, secret: q8Zr71LmXw2'];
    for (const name of names) {
      for (const placeholder of placeholders) {
        for (const end of leaks) {
          const text = `Set ${name}=${placeholder}${end}`;
          for (const form of [text, asJson(text)]) assert.notDeepEqual(exporter.findLeaks(form), [], form);
        }
      }
    }
    for (const text of ['TOKEN="<your token> q8Zr71LmXw2"', "password='$TOKEN q8Zr71LmXw2'", 'TOKEN="<your token>', 'password=$ecret123', 'TOKEN=<q8Zr71LmXw2>', 'TOKEN=<>', 'TOKEN=<your token']) {
      for (const form of [text, asJson(text)]) assert.notDeepEqual(exporter.findLeaks(form), [], form);
    }
  });

  it('judges a long line of placeholders in time, and still finds the one real value at its end', () => {
    const forms = ['TOKEN="$TOKEN"', "TOKEN='$TOKEN'", 'TOKEN=$TOKEN', 'token: `<your token>`'];
    const lines = Array.from({ length: 200 }, (_, i) => `NAME${i}_${forms[i % forms.length]}`);
    for (const text of [Array(200).fill(forms[0]).join('\n'), lines.join('\n'), lines.join(', ')]) {
      for (const form of [text, JSON.stringify(text), JSON.stringify(JSON.stringify(text))]) {
        const started = performance.now();
        assert.deepEqual(exporter.findLeaks(form), []);
        assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
      }
      for (const end of ['\nTOKEN="q8Zr71LmXw2"', ', password=q8Zr71LmXw2']) {
        for (const form of [text + end, JSON.stringify(text + end)]) assert.notDeepEqual(exporter.findLeaks(form), []);
      }
    }
  });

  it('refuses private names that name nothing to look for', () => {
    const root = fixtureRepo();
    for (const privateNames of [[], ['TangleClaw', 'PortHub'], null, undefined]) {
      assert.throws(() => exporter.buildBundle({ root, version: '6.9.0', privateNames }), (e) => e.code === 'USAGE', JSON.stringify(privateNames));
    }
  });

  it('fails closed, never scrubs: a leak in a help page or in the registry aborts the whole export and writes nothing', () => {
    const cases = [
      ['a lane id', '# Fleet\n\n## Lanes\n\nTC-Lane-E does the work.\n', 'fleet-lane-id'],
      ['a home path', '# Paths\n\n## Where\n\nLook in /Users/alex/Documents/Projects.\n', 'home-path'],
      ['a tailnet host', '# Hosts\n\n## Which\n\nOpen https://studio.tail0a1b2c.ts.net:8443/.\n', 'tailnet-host'],
      ['a private IP', '# IPs\n\n## Bind\n\nBind to 10.0.0.5 instead.\n', 'ipv4'],
      ['a bearer token', '# Auth\n\n## Header\n\nSend Authorization: Bearer abc123DEF456ghi789.\n', 'bearer'],
      ['a tangleclaw secret path', '# Files\n\n## Where\n\nThe database is .tangleclaw/tangleclaw.db.\n', 'tangleclaw-path'],
      ['a workspace id', '# Bridge\n\n## Who\n\nThe operator-bridge-0a1b2c3d workspace relays.\n', 'bridge-id'],
      ['a webhook URL', '# Alerts\n\n## Where\n\nPost to https://discord.com/api/webhooks/123/abc.\n', 'discord-webhook'],
      ['a macOS temp path', '# Temp\n\n## Where\n\nSee /private/var/folders/ab/cd/T/x.\n', 'temp-path'],
      ['a machine name', '# Host\n\n## Which\n\nOpen http://studio.local:3102.\n', 'private-host'],
      ['a home-relative path', '# Code\n\n## Where\n\nLook in ~/Projects/client.\n', 'home-relative-path'],
      ['a coordinator project', '# Fleet\n\n## Who\n\nAsk TangleClaw-Architect.\n', 'fleet-project'],
      ['another workspace id', '# Fleet\n\n## Who\n\nSend it to acme-0a1b2c3d.\n', 'workspace-id'],
      ['an address of the install', '# Host\n\n## Which\n\nOpen https://tangle.acme-corp.dev/login.\n', 'web-address'],
      ['a password', '# Setup\n\n## Database\n\nRun `export DB_PASSWORD=invented1invented1`.\n', 'credential-value'],
      ['a comment', '# Notes\n\n## One\n\n<!-- ask Alex -->\n\nText.\n', 'html-comment'],
      ['a plan', '# Plans\n\n## Where\n\nSee .tangleclaw/plans/acme-merger.md.\n', 'tangleclaw-path'],
      ['a private project', '# Work\n\n## What\n\nAs in the acme-portal project.\n', 'private-name']
    ];
    for (const [label, md, detector] of cases) {
      const root = fixtureRepo({ pages: { 'leaky.md': md } });
      const out = path.join(tmp(), 'bundle');
      assert.throws(() => exportKb({ out, root, version: '6.9.0', privateNames: ['Acme Portal'] }), (e) => {
        return e instanceof exporter.ExportRefused && e.code === 'LEAK' && e.details.leaks.some((l) => l.detector === detector && l.file === 'pages/help-leaky.md');
      }, label);
      assert.ok(!fs.existsSync(path.join(out, 'manifest.json')), `${label}: nothing was written`);
      // The original text was not altered either: no scrubbing in place.
      assert.equal(fs.readFileSync(path.join(root, 'docs/help/leaky.md'), 'utf8'), md);
    }
    // The registry too: a summary that names a lane id.
    const leakyRegistry = JSON.parse(JSON.stringify(REAL_REGISTRY));
    leakyRegistry.entries.find((e) => e.key === 'theme').summary = 'Set by TC-Lane-PM for everyone.';
    const root = fixtureRepo({ registry: leakyRegistry });
    assert.throws(() => exportKb({ out: path.join(tmp(), 'bundle'), root, version: '6.9.0' }), (e) => e.code === 'LEAK' && e.details.leaks.some((l) => l.file === 'settings-registry.json'));
  });

  it('fails closed on a registry whose secret or internal entry carries a value (Arc §2), using the registry\'s real fields', () => {
    for (const [key, field] of [['serviceToken', 'default'], ['basicAuthHash', 'value'], ['setupComplete', 'default'], ['loginOptOutAt', 'exampleSecret']]) {
      const registry = JSON.parse(JSON.stringify(REAL_REGISTRY));
      const entry = registry.entries.find((e) => e.key === key);
      assert.ok(entry.secret === true || entry.exposure === 'internal', `${key} is guarded by the registry's own fields`);
      entry[field] = 'leaked-value';
      const root = fixtureRepo({ registry });
      const out = path.join(tmp(), 'bundle');
      // #3484's own validator refuses such a registry at load; and should a
      // registry ever get past it, sanitizeRegistryEntry refuses again.
      assert.throws(() => exportKb({ out, root, version: '6.9.0' }), (e) => e instanceof helpIndex.HelpIndexError || e.code === 'REGISTRY_SECRET_VALUE', `${key}.${field}`);
      assert.ok(!fs.existsSync(path.join(out, 'manifest.json')));
    }
    const root = fixtureRepo();
    const out = path.join(tmp(), 'bundle');
    exportKb({ out, root, version: '6.9.0' });
    const exported = JSON.parse(fs.readFileSync(path.join(out, 'settings-registry.json'), 'utf8'));
    for (const e of exported.entries.filter((x) => x.secret || x.exposure === 'internal')) {
      assert.ok(!('default' in e) && !('value' in e) && !('exampleSecret' in e), e.key);
    }
    assert.equal(exported.entries.find((e) => e.key === 'theme').default, 'dark');
    assert.equal(exported.entries.length, REAL_REGISTRY.entries.length);
  });
});

describe('this repository\'s own help KB exports cleanly', () => {
  let out;
  before(() => { out = path.join(tmp(), 'bundle'); });
  after(() => { fs.rmSync(path.dirname(out), { recursive: true, force: true }); });

  it('exports every field of the registry, and leaves out only the source file an exclusion names', () => {
    const { files } = buildKb({ root: ROOT, version: '6.9.0' });
    const expected = structuredClone(REAL_REGISTRY);
    for (const exclusion of expected.exclusions) delete exclusion.unusedModule;
    assert.deepEqual(JSON.parse(files['settings-registry.json']), expected);
    assert.ok(expected.entries.some((e) => e.noDefault) && expected.entries.some((e) => e.configFile), 'the registry really has the newer fields');
  });

  it('exports docs/help/*.md and the registry with zero leaks, and the bundle search index matches the in-product index for those pages', () => {
    const result = exportKb({ out, root: ROOT, version: '6.9.0' });
    assert.equal(result.pages, 10, 'seven help pages, API Guide and two virtual registry pages');
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.pages.filter((p) => !p.virtual).map((p) => p.id).sort(),
      ['api-guide', 'help-advisor-and-discord', 'help-continuity', 'help-engines', 'help-fleets-and-roles', 'help-models-and-quota', 'help-settings', 'help-troubleshooting']);
    const index = JSON.parse(fs.readFileSync(path.join(out, 'search-index.json'), 'utf8'));
    const product = helpIndex.buildHelpKnowledgeBase({ version: '6.9.0' }).snapshot;
    const productCitations = new Set(product.sections.filter((s) => s.pageId === 'api-guide' || s.pageId.startsWith('help-') || s.pageId.startsWith('settings-registry-')).map((s) => s.citation));
    const guide = manifest.pages.find((p) => p.id === 'api-guide');
    const bytes = fs.readFileSync(path.join(ROOT, 'docs/api-guide.md'));
    assert.deepEqual(fs.readFileSync(path.join(out, 'pages/api-guide.md')), bytes);
    assert.equal(guide.integrity, 'sha256-' + createHash('sha256').update(bytes).digest('base64'));
    const apiSections = (list) => list.filter((s) => s.pageId === 'api-guide').map((s) => [s.anchor, s.heading, s.text, s.citation]);
    assert.deepEqual(apiSections(index.sections), apiSections(product.sections));
    assert.deepEqual(new Set(index.sections.map((s) => s.citation)), productCitations);
    for (const f of result.files) assert.deepEqual(exporter.findLeaks(fs.readFileSync(path.join(out, f), 'utf8')), [], f);
  });
});

describe('the command line', () => {
  it('exits 2 on usage errors, 3 on a refusal, 0 on success, and prints what it wrote', () => {
    assert.equal(cli([]).status, exporter.EXIT.USAGE);
    assert.equal(cli(['--bogus']).status, exporter.EXIT.USAGE);
    assert.equal(cli(['--help']).status, exporter.EXIT.OK);
    const NO_NAMES = '--no-private-names';
    const names = path.join(tmp(), 'names.json');
    fs.writeFileSync(names, JSON.stringify(['Getting Around']));
    const target = () => ['--out', path.join(tmp(), 'bundle'), '--root', fixtureRepo(), '--version', '6.9.0'];
    for (const args of [target(), [...target(), NO_NAMES, '--private-names', names]]) {
      const r = cli(args);
      assert.equal(r.status, exporter.EXIT.USAGE);
      assert.match(r.stderr, /--no-private-names to export without that check/);
    }
    const none = path.join(tmp(), 'none.json');
    for (const [content, why] of [['[]', /nothing to look for/], ['false', /must be a JSON array/]]) {
      fs.writeFileSync(none, content);
      const unnamed = cli([...target(), '--private-names', none]);
      assert.equal(unnamed.status, exporter.EXIT.USAGE);
      assert.match(unnamed.stderr, why);
    }
    assert.match(cli(['--help']).stdout, /machine and account names/);
    const named = cli([...target(), '--private-names', names]);
    assert.equal(named.status, exporter.EXIT.REFUSED);
    assert.match(named.stderr, /LEAK[\s\S]*private-name/);
    const inside = cli(['--out', path.join(ROOT, 'docs', 'kb-out'), NO_NAMES]);
    assert.equal(inside.status, exporter.EXIT.REFUSED);
    assert.match(inside.stderr, /BAD_TARGET/);
    const root = fixtureRepo({ pages: { 'leaky.md': '# L\n\n## X\n\nSee /Users/alex/x.\n' } });
    const leaky = cli(['--out', path.join(tmp(), 'bundle'), '--root', root, NO_NAMES]);
    assert.equal(leaky.status, exporter.EXIT.REFUSED);
    assert.match(leaky.stderr, /LEAK[\s\S]*home-path/);
    const ok = cli(['--out', path.join(tmp(), 'bundle'), '--root', fixtureRepo(), '--version', '6.9.0', NO_NAMES]);
    assert.equal(ok.status, exporter.EXIT.OK, ok.stderr);
    assert.match(ok.stdout, /exported 5 page\(s\)/);
    assert.match(ok.stdout, /search-index\.json/);
    const videosFile = path.join(tmp(), 'videos.json');
    fs.writeFileSync(videosFile, JSON.stringify({ 'help-ports': 'javascript:alert(1)' }));
    const badVideo = cli(['--out', path.join(tmp(), 'bundle'), '--root', fixtureRepo(), '--version', '6.9.0', '--videos', videosFile, NO_NAMES]);
    assert.equal(badVideo.status, exporter.EXIT.REFUSED);
    assert.match(badVideo.stderr, /BAD_VIDEO_URL/);
  });

  it('parseArgs reads every flag and refuses a flag with no value', () => {
    const parsed = exporter.parseArgs(['--out', 'x', '--root', 'r', '--version', '1.2.3', '--videos', 'v.json', '--private-names', 'n.json', '--stamp', '--force-tmp-target']);
    assert.deepEqual(parsed, { out: 'x', root: 'r', version: '1.2.3', videosFile: 'v.json', privateNamesFile: 'n.json', noPrivateNames: false, stamp: true, forceTmpTarget: true, help: false });
    assert.throws(() => exporter.parseArgs(['--out']), (e) => e.code === 'USAGE');
  });
});
