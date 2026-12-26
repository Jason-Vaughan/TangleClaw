'use strict';

/*
 * startupControl capability resolution (#1825). A profile can declare a native
 * startup channel, but only a REGISTERED adapter makes it supported: editing a
 * profile can describe a channel and can never grant one.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sc = require('../lib/startup-control');

/**
 * A well-formed startupControl block with evidence for every field.
 * @param {object} [over] - Field overrides.
 * @returns {object}
 */
function block(over = {}) {
  const b = {
    adapter: 'fake',
    channel: 'a native channel',
    readiness: 'its ready state',
    receipt: 'accepted and applied events',
    blockers: 'auth and approval events',
    verifiedVersions: ['1.0.0'],
    ...over
  };
  const evidence = {};
  for (const k of Object.keys(b)) evidence[k] = { verifiedOn: '2026-09-23', source: 'a live probe' };
  return { ...b, evidence };
}

/**
 * A profile carrying the given startupControl value.
 * @param {*} value - The block, or undefined for none.
 * @returns {object}
 */
function profile(value) {
  const capabilities = value === undefined ? {} : { startupControl: value };
  return { id: 'eng', capabilities };
}

describe('startupControl blockErrors', () => {
  it('accepts a complete block with evidence for every field', () => {
    assert.deepEqual(sc.blockErrors(block()), []);
  });

  it('refuses a non-object', () => {
    assert.ok(sc.blockErrors(null).length > 0);
    assert.ok(sc.blockErrors([]).length > 0);
    assert.ok(sc.blockErrors('codex').length > 0);
  });

  it('requires every field it marks required', () => {
    const required = Object.keys(sc.FIELDS).filter((field) => sc.FIELDS[field].required);
    assert.deepEqual(required.sort(), ['adapter', 'blockers', 'channel', 'readiness', 'receipt', 'verifiedVersions']);
    for (const field of required) {
      const b = block();
      delete b[field];
      delete b.evidence[field];
      assert.ok(sc.blockErrors(b).some((e) => e.includes(`startupControl.${field} is required`)), field);
    }
  });

  describe('remoteTrustPrompt, the versions measured to draw no trust dialog (#2186)', () => {
    /**
     * A valid block that also declares the fact.
     * @param {*} value - The `remoteTrustPrompt` value.
     * @returns {object}
     */
    const withFact = (value) => {
      const b = block();
      b.remoteTrustPrompt = value;
      b.evidence.remoteTrustPrompt = { verifiedOn: '2026-10-07', source: 'a probe' };
      return b;
    };

    it('is optional: a block without it is well-formed', () => {
      assert.deepEqual(sc.blockErrors(block()), []);
    });

    it('accepts an empty list: measured for no version yet', () => {
      assert.deepEqual(sc.blockErrors(withFact({ absentOn: [] })), []);
    });

    it('accepts an exact version that is also a verified one', () => {
      const b = withFact({ absentOn: [block().verifiedVersions[0]] });
      assert.deepEqual(sc.blockErrors(b), []);
    });

    it('refuses a version the channel is not verified on', () => {
      const errors = sc.blockErrors(withFact({ absentOn: ['9.9.9'] }));
      assert.ok(errors.some((e) => e.includes('remoteTrustPrompt.absentOn names 9.9.9, which is not in verifiedVersions')), errors.join('; '));
    });

    it('refuses anything that is not a list of unique exact versions', () => {
      const v = block().verifiedVersions[0];
      for (const bad of [null, [], 'all', { absentOn: 'all' }, { absentOn: ['0.156'] }, { absentOn: ['^0.156.1'] }, { absentOn: [v, v] }, { absentOn: [], extra: true }, {}]) {
        const errors = sc.blockErrors(withFact(bad));
        assert.ok(errors.some((e) => e.includes('startupControl.remoteTrustPrompt must be')), JSON.stringify(bad));
      }
    });

    it('needs its own evidence, like every declared field', () => {
      const b = withFact({ absentOn: [] });
      delete b.evidence.remoteTrustPrompt;
      assert.ok(sc.blockErrors(b).some((e) => e.includes('evidence.remoteTrustPrompt is missing')));
    });
  });

  describe('verifiedRange, a semver span backed by a live capability probe (#3583)', () => {
    /**
     * A valid block that also declares the fact.
     * @param {*} value - The `verifiedRange` value.
     * @returns {object}
     */
    const withRange = (value) => {
      const b = block();
      b.verifiedRange = value;
      b.evidence.verifiedRange = { verifiedOn: '2026-12-09', source: 'a live initialize/config-read probe' };
      return b;
    };

    it('is optional: a block without it is well-formed', () => {
      assert.deepEqual(sc.blockErrors(block()), []);
    });

    it('accepts a range whose floor is a verified version', () => {
      const b = withRange({ min: block().verifiedVersions[0], max: '2.0.0' });
      assert.deepEqual(sc.blockErrors(b), []);
    });

    it('accepts a range collapsed to a single version (min === max)', () => {
      const v = block().verifiedVersions[0];
      assert.deepEqual(sc.blockErrors(withRange({ min: v, max: v })), []);
    });

    it('refuses a range whose floor is not a verified version', () => {
      const errors = sc.blockErrors(withRange({ min: '9.9.9', max: '9.9.10' }));
      assert.ok(errors.some((e) => e.includes('verifiedRange.min (9.9.9) must be one of verifiedVersions')), errors.join('; '));
    });

    it('refuses a range with max below min', () => {
      const v = block().verifiedVersions[0];
      const errors = sc.blockErrors(withRange({ min: v, max: '0.1.0' }));
      assert.ok(errors.some((e) => e.includes('startupControl.verifiedRange must be')), errors.join('; '));
    });

    it('refuses anything that is not exactly {min, max} of exact versions', () => {
      const v = block().verifiedVersions[0];
      for (const bad of [null, [], 'all', { min: v }, { max: v }, { min: v, max: '0.175' }, { min: '^0.156.1', max: v }, { min: v, max: v, extra: true }, {}]) {
        const errors = sc.blockErrors(withRange(bad));
        assert.ok(errors.some((e) => e.includes('startupControl.verifiedRange must be')), JSON.stringify(bad));
      }
    });

    it('refuses a leading-zero numeric component in min, max, or excluding (#3583 PRR-B HOLD)', () => {
      const v = block().verifiedVersions[0]; // '1.0.0'
      for (const bad of [
        { min: '01.0.0', max: '2.0.0' },
        { min: v, max: '2.00.0' },
        { min: v, max: '2.0.00' },
        { min: v, max: '2.0.0', excluding: ['1.05.0'] }
      ]) {
        const errors = sc.blockErrors(withRange(bad));
        assert.ok(errors.some((e) => e.includes('startupControl.verifiedRange must be')), JSON.stringify(bad));
      }
    });

    it('needs its own evidence, like every declared field', () => {
      const v = block().verifiedVersions[0];
      const b = withRange({ min: v, max: v });
      delete b.evidence.verifiedRange;
      assert.ok(sc.blockErrors(b).some((e) => e.includes('evidence.verifiedRange is missing')));
    });

    it('accepts an `excluding` list of exact versions strictly inside the range', () => {
      const v = block().verifiedVersions[0];
      const b = withRange({ min: v, max: '2.0.0', excluding: ['1.5.0', '1.6.0'] });
      assert.deepEqual(sc.blockErrors(b), []);
    });

    it('refuses an `excluding` entry outside the range, equal to an endpoint, malformed, or duplicated', () => {
      const v = block().verifiedVersions[0];
      const base = { min: v, max: '2.0.0' };
      for (const excluding of [['2.1.0'], ['0.9.0'], [v], ['2.0.0'], ['1.5'], [], ['1.5.0', '1.5.0']]) {
        const errors = sc.blockErrors(withRange({ ...base, excluding }));
        assert.ok(errors.some((e) => e.includes('startupControl.verifiedRange must be')), JSON.stringify(excluding));
      }
    });
  });

  describe('versionInRange, the semver helper behind verifiedRange (#3583)', () => {
    it('is true at both inclusive endpoints and anywhere between', () => {
      const range = { min: '0.156.1', max: '0.175.0' };
      assert.equal(sc.versionInRange('0.156.1', range), true);
      assert.equal(sc.versionInRange('0.175.0', range), true);
      assert.equal(sc.versionInRange('0.160.3', range), true);
    });

    it('is false strictly outside the range', () => {
      const range = { min: '0.156.1', max: '0.175.0' };
      assert.equal(sc.versionInRange('0.156.0', range), false);
      assert.equal(sc.versionInRange('0.175.1', range), false);
      assert.equal(sc.versionInRange('1.0.0', range), false);
    });

    it('compares numerically, not lexicographically (0.9.0 < 0.10.0)', () => {
      assert.equal(sc.versionInRange('0.10.0', { min: '0.9.0', max: '0.11.0' }), true);
      assert.equal(sc.versionInRange('0.9.0', { min: '0.10.0', max: '0.11.0' }), false);
    });

    it('excludes a version by exact match even though it falls numerically inside the span', () => {
      const range = { min: '0.156.1', max: '0.175.0', excluding: ['0.161.0', '0.162.0'] };
      assert.equal(sc.versionInRange('0.161.0', range), false);
      assert.equal(sc.versionInRange('0.162.0', range), false);
      // Neighbors of an excluded version are unaffected: exclusion is a point, not a sub-range.
      assert.equal(sc.versionInRange('0.160.9', range), true);
      assert.equal(sc.versionInRange('0.161.1', range), true);
    });

    it('never infers compatibility when the range or the version is missing or malformed', () => {
      const range = { min: '0.156.1', max: '0.175.0' };
      assert.equal(sc.versionInRange(null, range), false);
      assert.equal(sc.versionInRange('0.160', range), false);
      assert.equal(sc.versionInRange('0.160.0-beta', range), false);
      assert.equal(sc.versionInRange('0.160.0', null), false);
      assert.equal(sc.versionInRange('0.160.0', undefined), false);
      assert.equal(sc.versionInRange('0.160.0', {}), false);
    });

    it('rejects a leading-zero numeric component outright, never as an in-range version (#3583 PRR-B HOLD)', () => {
      // A looser parse would read '0.157.01' as numerically equal to
      // '0.157.1' and pass it through the range check — correctly, since
      // the VALUES are equal — but `excluding` is an array of exact
      // strings, so a numeric-only check here would let an excluded
      // version back in under an alias spelling nothing upstream would
      // ever produce on purpose. The fix rejects the non-canonical form
      // before it can reach either check.
      const range = { min: '0.156.1', max: '0.175.0', excluding: ['0.157.1', '0.161.0'] };
      for (const alias of ['0.157.01', '00.157.1', '0.0157.1', '0.161.00', '00.161.0', '0.0156.1', '00.175.0']) {
        assert.equal(sc.versionInRange(alias, range), false, alias);
      }
      // The canonical spellings those aliases numerically match behave as documented.
      assert.equal(sc.versionInRange('0.157.1', range), false, 'canonical excluded version');
      assert.equal(sc.versionInRange('0.161.0', range), false, 'canonical excluded version');
      assert.equal(sc.versionInRange('0.156.1', range), true, 'canonical floor');
      assert.equal(sc.versionInRange('0.175.0', range), true, 'canonical ceiling');
    });

    it('excludes by canonical value, not raw string identity (defense in depth alongside the parser fix)', () => {
      // Even if a future caller compared a value _parseSemver already
      // accepted against `excluding` by string equality alone, the
      // comparison inside versionInRange is parsed-tuple-to-parsed-tuple —
      // asserted directly here so a future edit that reintroduces a bare
      // `.includes(version)` string check regresses this test, not just
      // the parser-tightening test above.
      const range = { min: '0.156.1', max: '0.175.0', excluding: ['0.160.0'] };
      assert.equal(sc.versionInRange('0.160.0', range), false);
      assert.equal(sc.versionInRange('0.160.1', range), true, 'a neighbor of an excluded version is unaffected');
    });
  });

  it('refuses an unknown field', () => {
    const b = block();
    b.socketPath = '/tmp/x';
    b.evidence.socketPath = { verifiedOn: null, source: 'x' };
    assert.ok(sc.blockErrors(b).some((e) => e.includes('socketPath is not a field')));
  });

  it('refuses an empty verifiedVersions list', () => {
    assert.ok(sc.blockErrors(block({ verifiedVersions: [] })).some((e) => e.includes('verifiedVersions')));
  });

  it('requires evidence for every declared field, and for nothing else', () => {
    const missing = block();
    delete missing.evidence.channel;
    assert.ok(sc.blockErrors(missing).some((e) => e.includes('evidence.channel is missing')));

    const extra = block();
    extra.evidence.ghost = { verifiedOn: null, source: 'x' };
    assert.ok(sc.blockErrors(extra).some((e) => e.includes('evidence.ghost has no field')));

    const noEvidence = block();
    delete noEvidence.evidence;
    assert.ok(sc.blockErrors(noEvidence).some((e) => e.includes('evidence is required')));
  });

  it('checks evidence dates and sources', () => {
    const b = block();
    b.evidence.adapter = { verifiedOn: 'yesterday', source: '' };
    const errors = sc.blockErrors(b);
    assert.ok(errors.some((e) => e.includes('verifiedOn must be an ISO date')));
    assert.ok(errors.some((e) => e.includes('source must name')));
  });
});

describe('startupControl resolve', () => {
  // The block() fixture verifies version 1.0.0.
  const registry = { fake: { name: 'fake', installedVersion: () => '1.0.0' } };

  it('is unsupported when the profile declares nothing', () => {
    const r = sc.resolve(profile(undefined), registry);
    assert.equal(r.supported, false);
    assert.match(r.reason, /declares no startupControl/);
    assert.equal(r.reasonCode, 'engine_declares_none');
  });

  it('is unsupported when the block is malformed, even if its adapter exists', () => {
    const r = sc.resolve(profile({ adapter: 'fake' }), registry);
    assert.equal(r.supported, false);
    assert.match(r.reason, /malformed/);
    assert.equal(r.reasonCode, 'profile_block_malformed');
  });

  it('is unsupported when the named adapter is not registered: a profile cannot grant one', () => {
    const r = sc.resolve(profile(block({ adapter: 'nope' })), registry);
    assert.equal(r.supported, false);
    assert.match(r.reason, /"nope".*does not implement/);
    assert.equal(r.adapter, null);
    assert.equal(r.reasonCode, 'adapter_not_registered');
  });

  it('is supported only when a well-formed block names a registered adapter on a verified version', () => {
    const r = sc.resolve(profile(block()), registry);
    assert.equal(r.supported, true);
    assert.equal(r.adapter, registry.fake);
    assert.equal(r.reasonCode, null);
  });

  it('is unsupported on an installed version the block did not verify', () => {
    const r = sc.resolve(profile(block()), { fake: { installedVersion: () => '1.0.1' } });
    assert.equal(r.supported, false);
    assert.equal(r.reasonCode, 'version_unverified');
    assert.match(r.reason, /version 1\.0\.1/);
    assert.equal(r.adapter, null);
  });

  it('admits an unlisted version only through an adapter receipt matching the declared probe contract', () => {
    const b = block();
    b.compatibilityProbe = { probeSchemaVersion: 1, receiptKind: 'digest-bound compatibility receipt' };
    b.evidence.compatibilityProbe = { verifiedOn: '2026-12-15', source: 'bounded digest-bound live probe contract' };
    const receipt = { kind: 'digest-bound compatibility receipt', status: 'pass' };
    const adapter = {
      installedVersion: () => '1.0.1',
      compatibilityStatus: (input) => {
        assert.equal(input.version, '1.0.1');
        assert.deepEqual(input.declaration, b.compatibilityProbe);
        return { compatible: true, receipt };
      }
    };
    const r = sc.resolve(profile(b), { fake: adapter });
    assert.equal(r.supported, true);
    assert.equal(r.compatibilityReceipt, receipt);
    assert.match(r.reason, /digest-bound compatibility receipt/);
  });

  it('resolveForLaunch invokes the bounded probe only for an unlisted version and preserves its exact refusal', () => {
    const b = block();
    b.compatibilityProbe = { probeSchemaVersion: 1, receiptKind: 'digest-bound compatibility receipt' };
    b.evidence.compatibilityProbe = { verifiedOn: '2026-12-15', source: 'bounded digest-bound live probe contract' };
    const adapter = {
      installedVersion: () => '1.0.1',
      probeForLaunch: () => ({ version: '1.0.1', enginePath: '/opt/fake' }),
      compatibilityStatus: () => ({ compatible: false, reasonCode: 'compatibility_receipt_missing', reason: 'missing' }),
      compatibilityForLaunch: () => ({ compatible: false, reasonCode: 'probe_config_schema_unknown', reason: 'unknown shape' })
    };
    const r = sc.resolveForLaunch('fake-engine', () => profile(b), { fake: adapter }, { enginePath: '/opt/fake' });
    assert.equal(r.supported, false);
    assert.equal(r.compatibility.reasonCode, 'probe_config_schema_unknown');
  });

  it('a launch that does not hold the thread waits for the check the same way, where the adapter can', async () => {
    const b = block();
    b.compatibilityProbe = { probeSchemaVersion: 1, receiptKind: 'digest-bound compatibility receipt' };
    b.evidence.compatibilityProbe = { verifiedOn: '2026-12-15', source: 'bounded digest-bound live probe contract' };
    const receipt = { id: 'r' };
    const onThread = {
      installedVersion: () => '1.0.1',
      probeForLaunch: () => ({ version: '1.0.1', enginePath: '/opt/fake' }),
      compatibilityStatus: () => ({ compatible: false }),
      compatibilityForLaunch: () => ({ compatible: false, reasonCode: 'on_the_thread', reason: 'x' })
    };
    const ask = (adapter) => sc.resolveForLaunchAwaiting('fake-engine', () => profile(b), { fake: adapter }, { enginePath: '/opt/fake' });
    assert.equal((await ask(onThread)).compatibility.reasonCode, 'on_the_thread');
    const waited = ask({ ...onThread, compatibilityForLaunchAwaiting: async () => ({ compatible: true, receipt }) });
    assert.ok(waited instanceof Promise);
    assert.deepEqual([(await waited).supported, (await waited).compatibilityReceipt], [true, receipt]);
    const failed = await ask({ ...onThread, compatibilityForLaunchAwaiting: async () => { throw new Error('broke'); } });
    assert.deepEqual([failed.supported, failed.compatibility.reason], [false, 'broke']);
  });

  it('is unsupported when the adapter cannot say its version, or throws', () => {
    for (const adapter of [{}, { installedVersion: () => null }, { installedVersion: () => { throw new Error('probe'); } }]) {
      const r = sc.resolve(profile(block()), { fake: adapter });
      assert.equal(r.supported, false);
      assert.equal(r.reasonCode, 'version_unverified');
    }
  });

  it('resolveEngine degrades an unreadable profile to unsupported instead of throwing', () => {
    const r = sc.resolveEngine('codex', () => { throw new Error('bad json'); }, registry);
    assert.equal(r.supported, false);
    assert.equal(r.reasonCode, 'engine_profile_unreadable');
    assert.match(r.reason, /codex/);
  });

  it('resolveEngine names the engine id when no profile exists', () => {
    const r = sc.resolveEngine('openclaw:abc', () => null, registry);
    assert.equal(r.reasonCode, 'engine_declares_none');
    assert.match(r.reason, /openclaw:abc/);
  });

  describe('a running session is judged by the version its own server runs (#4274)', () => {
    /** An adapter with one installed version and channels that recorded another. */
    const adapterWith = (over = {}) => ({ fake: { installedVersion: () => '9.9.9', recordedVersion: (c) => c.adapterState.version, ...over } });
    const openOn = (version, over = {}) => () => ({ engineId: 'eng', adapter: 'fake', adapterState: { version }, ...over });
    const session = { id: 7, engineId: 'eng' };
    const ask = (openChannel, adapters = adapterWith(), value = block()) => sc.resolveSession(session, openChannel, () => profile(value), adapters);

    it('admitted while running, although another version is installed; refused while running unadmitted, although an admitted one is', () => {
      assert.equal(ask(openOn('1.0.0')).supported, true);
      const old = ask(openOn('0.9.0'), adapterWith({ installedVersion: () => '1.0.0' }));
      assert.deepEqual([old.supported, old.reasonCode, old.adapter], [false, 'version_unverified', null]);
      assert.match(old.reason, /the running session's engine eng is at version 0\.9\.0/);
      assert.match(ask(openOn(null)).reason, /the running session's engine eng's version is unknown/);
    });

    it('a verified range admits a running version as it admits an installed one', () => {
      const ranged = block({ verifiedRange: { min: '1.0.0', max: '1.2.0' } });
      assert.equal(ask(openOn('1.1.0'), adapterWith(), ranged).supported, true);
      assert.equal(ask(openOn('1.3.0'), adapterWith(), ranged).supported, false);
    });

    it('a receipt is looked up on the channel, never for the installed executable', () => {
      const probed = block({ compatibilityProbe: { probeSchemaVersion: 1, receiptKind: 'digest-bound compatibility receipt' } });
      const seen = [];
      const adapters = adapterWith({
        compatibilityStatus: () => ({ compatible: true, receipt: { of: 'installed' } }),
        recordedCompatibility: (about) => { seen.push(about); return { compatible: about.version === '0.9.0', receipt: { of: 'launch' } }; }
      });
      const r = ask(openOn('0.9.0'), adapters, probed);
      assert.deepEqual([r.supported, r.compatibilityReceipt], [true, { of: 'launch' }]);
      assert.deepEqual([seen[0].version, seen[0].declaration, seen[0].channel.adapter], ['0.9.0', probed.compatibilityProbe, 'fake']);
      assert.equal(ask(openOn('0.8.0'), adapters, probed).supported, false);
      assert.equal(ask(openOn('0.9.0'), adapterWith({ compatibilityStatus: () => ({ compatible: true }) }), probed).supported, false,
        'an adapter that cannot read a recorded receipt has none');
    });

    it('without a channel of its own engine the installed version answers, as before', () => {
      const installed = adapterWith({ installedVersion: () => '1.0.0' });
      const cases = {
        'no channel': () => null,
        'a channel of another engine': openOn('0.9.0', { engineId: 'other' }),
        'a channel of an adapter nobody registered': openOn('0.9.0', { adapter: 'gone' }),
        'a channel record that cannot be read': () => { throw new Error('db locked'); }
      };
      for (const [name, openChannel] of Object.entries(cases)) {
        assert.equal(ask(openChannel, installed).supported, true, name);
        assert.equal(ask(openChannel).reasonCode, 'version_unverified', name);
      }
      assert.equal(ask(openOn('0.9.0'), { fake: { installedVersion: () => '1.0.0' } }).supported, true, 'an adapter that records no version');
    });
  });

  it('does not resolve an inherited property as an adapter', () => {
    const r = sc.resolve(profile(block({ adapter: 'toString' })), {});
    assert.equal(r.supported, false);
  });

  it('registers exactly the codex adapter; every other bundled engine declares nothing and is unsupported', () => {
    assert.deepEqual(Object.keys(sc.ADAPTERS), ['codex']);
    const dir = path.join(__dirname, '..', 'data', 'engines');
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
      const p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (p.id === 'codex') continue;
      const r = sc.resolve(p);
      assert.equal(r.supported, false, f);
      assert.equal(r.reasonCode, 'engine_declares_none', f);
    }
  });

  it('the codex profile is supported ONLY on its five exact, independently-probed versions (#3583 Architect Ruling A3583-1 OPTION A; 0.178.0 added by #3776 Architect Ruling A6817-3776-R1, 0.180.0 by #4269)', () => {
    const codex = require('../lib/startup-control-codex');
    const p = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'codex.json'), 'utf8'));
    assert.deepEqual(sc.blockErrors(p.capabilities.startupControl), []);
    assert.deepEqual(p.capabilities.startupControl.verifiedVersions, ['0.156.1', '0.174.0', '0.175.0', '0.178.0', '0.180.0']);
    // No verifiedRange at all: for a pre-1.0 (0.y.z) package, a range is a
    // standing claim that silently admits any future release numerically
    // inside its bounds, probed or not — exactly the version-ordering
    // inference this field exists to avoid. Exact-list-only, fail closed.
    assert.equal('verifiedRange' in p.capabilities.startupControl, false);
    const saved = codex._internal._version.version;
    try {
      codex._internal._version.version = null;
      assert.equal(sc.resolve(p).reasonCode, 'version_unverified', 'no probe yet: unsupported, never assumed');
      codex._internal._version.version = '0.155.9';
      assert.equal(sc.resolve(p).reasonCode, 'version_unverified', 'below every verified version');
      codex._internal._version.version = '0.181.0';
      assert.equal(sc.resolve(p).reasonCode, 'version_unverified', 'above every verified version');
      for (const exact of ['0.156.1', '0.174.0', '0.175.0', '0.178.0', '0.180.0']) {
        codex._internal._version.version = exact;
        const r = sc.resolve(p);
        assert.equal(r.supported, true, exact);
        assert.equal(r.adapter, codex, exact);
        assert.match(r.reason, new RegExp(`verified version ${exact.replace(/\./g, '\\.')}`), exact);
      }
      // Nearby, plausible-looking releases that were never probed must refuse —
      // including hypothetical future patch bumps numerically "between" two
      // verified versions, which a range would have silently admitted.
      for (const neverProbed of ['0.157.1', '0.159.0', '0.160.0', '0.161.0', '0.162.0', '0.170.0', '0.173.0', '0.174.1', '0.175.1', '0.176.0', '0.177.0', '0.179.0']) {
        codex._internal._version.version = neverProbed;
        assert.equal(sc.resolve(p).reasonCode, 'version_unverified', `${neverProbed} was never probed`);
      }
    } finally {
      codex._internal._version.version = saved;
    }
  });

  it('the codex profile lists exactly the versions measured to draw no trust dialog (#2186; 0.178.0 added by #3776, 0.180.0 by #4269)', () => {
    const p = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'codex.json'), 'utf8'));
    const block = p.capabilities.startupControl;
    assert.deepEqual(block.remoteTrustPrompt.absentOn, ['0.156.1', '0.178.0', '0.180.0']);
    for (const version of block.remoteTrustPrompt.absentOn) {
      assert.ok(block.verifiedVersions.includes(version), `${version} is listed for the allowance and not verified`);
    }
    assert.deepEqual(sc.blockErrors(block), []);
  });
});

describe('observeActivity: the generic facade over the optional adapter method (#1628)', () => {
  const session = { id: 1, projectId: 10, engineId: 'codex', status: 'active' };
  const project = { id: 10, path: '/p' };
  const channel = { id: 7, sessionId: 1, sequenceId: 70, engineId: 'codex', adapter: 'fake', state: 'open', adapterState: {} };
  const sequence = { id: 70, sessionId: 1 };
  const target = (over = {}) => ({ session, project, channel, sequence, ...over });
  const answering = (answer) => {
    const seen = [];
    return { seen, adapters: { fake: { observeActivity: async (c, p) => { seen.push([c, p]); return answer; } } } };
  };

  it('passes a registered adapter\'s answer through, marked present', async () => {
    const { seen, adapters } = answering({ state: 'busy', reasonCode: 'thread-active' });
    assert.deepEqual(await sc.observeActivity(target(), adapters), { channel: 'present', state: 'busy', reasonCode: 'thread-active' });
    assert.deepEqual(seen, [[channel, project]]);
  });

  it('the engine version an adapter names is passed on unchanged, and only a non-empty string is one (#2059)', async () => {
    const named = answering({ state: 'idle', reasonCode: 'thread-idle', version: '0.161.0' });
    assert.deepEqual(await sc.observeActivity(target(), named.adapters), { channel: 'present', state: 'idle', reasonCode: 'thread-idle', version: '0.161.0' });
    const busy = answering({ state: 'busy', reasonCode: 'other-thread-active', version: '0.162.0' });
    assert.deepEqual(await sc.observeActivity(target(), busy.adapters), { channel: 'present', state: 'busy', reasonCode: 'other-thread-active', version: '0.162.0' });
    for (const version of [undefined, null, '', 161, ['0.161.0'], { version: '0.161.0' }]) {
      const { adapters } = answering({ state: 'idle', reasonCode: 'thread-idle', version });
      assert.deepEqual(await sc.observeActivity(target(), adapters), { channel: 'present', state: 'idle', reasonCode: 'thread-idle' }, JSON.stringify(version));
    }
    // An answer the facade refuses is not given a version either.
    const malformed = answering({ state: 'resting', version: '0.161.0' });
    assert.deepEqual(await sc.observeActivity(target(), malformed.adapters), { channel: 'present', state: 'unknown', reasonCode: 'adapter-answer-malformed' });
    assert.deepEqual(await sc.observeActivity(target({ channel: null }), named.adapters), { channel: 'absent', state: 'unknown', reasonCode: 'no-channel' });
  });

  it('no channel, or one that is not open, is ABSENT — the one case a caller may treat as "no channel"', async () => {
    const { adapters } = answering({ state: 'idle', reasonCode: 'x' });
    for (const ch of [null, { ...channel, state: 'closed' }]) {
      assert.deepEqual(await sc.observeActivity(target({ channel: ch }), adapters), { channel: 'absent', state: 'unknown', reasonCode: 'no-channel' });
    }
  });

  it('a channel not bound to this active session, its launch, its engine and its project is present-but-unknown, and the adapter is never asked', async () => {
    const cases = [
      [{ channel: { ...channel, sessionId: 2 } }, 'channel-not-this-session'],
      [{ session: { ...session, status: 'wrapped' } }, 'session-not-active'],
      [{ sequence: null }, 'channel-other-launch'],
      [{ sequence: { ...sequence, id: 71 } }, 'channel-other-launch'],
      [{ sequence: { ...sequence, sessionId: 2 } }, 'channel-other-launch'],
      [{ channel: { ...channel, engineId: 'claude' } }, 'channel-other-engine'],
      [{ project: { ...project, id: 11 } }, 'project-mismatch']
    ];
    for (const [over, code] of cases) {
      const { seen, adapters } = answering({ state: 'idle', reasonCode: 'thread-idle' });
      assert.deepEqual(await sc.observeActivity(target(over), adapters), { channel: 'present', state: 'unknown', reasonCode: code }, code);
      assert.equal(seen.length, 0, `${code}: the adapter is not asked`);
    }
  });

  it('an adapter that is not registered, or does not implement it, is present-but-unknown — never idle, never absent', async () => {
    assert.deepEqual(await sc.observeActivity(target(), {}), { channel: 'present', state: 'unknown', reasonCode: 'adapter-cannot-observe' });
    assert.equal((await sc.observeActivity(target(), { fake: {} })).reasonCode, 'adapter-cannot-observe');
    assert.equal((await sc.observeActivity(target({ channel: { ...channel, adapter: 'toString' } }), {})).state, 'unknown', 'no prototype key reads as registered');
  });

  it('an adapter that throws or answers out of vocabulary is present-but-unknown', async () => {
    const throws = { fake: { observeActivity: async () => { throw new Error('boom'); } } };
    assert.deepEqual(await sc.observeActivity(target(), throws), { channel: 'present', state: 'unknown', reasonCode: 'adapter-failed' });
    const { adapters } = answering({ state: 'probably-idle' });
    assert.deepEqual(await sc.observeActivity(target(), adapters), { channel: 'present', state: 'unknown', reasonCode: 'adapter-answer-malformed' });
  });

  it('an adapter that answers held is passed through as held, with its reason code (#2186)', async () => {
    const { adapters } = answering({ state: 'held', reasonCode: 'folder-untrusted' });
    assert.deepEqual(await sc.observeActivity(target(), adapters), { channel: 'present', state: 'held', reasonCode: 'folder-untrusted' });
  });

  it('the Codex adapter implements it', () => {
    assert.equal(typeof sc.ADAPTERS.codex.observeActivity, 'function');
  });
});

describe('declaresObserver: which engines are meant to be judged by their channel (#1628, D2)', () => {
  const profile = (sc0) => () => ({ capabilities: { startupControl: sc0 } });
  const observing = { fake: { observeActivity: async () => ({ state: 'idle' }) } };

  it('true only when the profile names a registered adapter that implements observeActivity', () => {
    assert.equal(sc.declaresObserver('x', profile({ adapter: 'fake' }), observing), true);
    assert.equal(sc.declaresObserver('x', profile({ adapter: 'fake' }), { fake: {} }), false, 'an adapter that cannot observe');
    assert.equal(sc.declaresObserver('x', profile({ adapter: 'other' }), observing), false, 'an unregistered adapter');
    assert.equal(sc.declaresObserver('x', profile(undefined), observing), false, 'no block declared');
    assert.equal(sc.declaresObserver('x', () => null, observing), false, 'no profile');
  });

  it('an unreadable profile is false, never a throw', () => {
    assert.equal(sc.declaresObserver('x', () => { throw new Error('bad json'); }, observing), false);
  });

  it('does not depend on the version probe having answered', () => {
    assert.equal(sc.declaresObserver('x', profile({ adapter: 'fake', verifiedVersions: ['9.9.9'] }), observing), true);
  });
});

describe('awaitLaunchReady: the generic facade over the optional launch-readiness read (#2059)', () => {
  const getProfile = (value) => () => profile(value);
  const session = { id: 5, projectId: 1, engineId: 'eng', tmuxSession: 'tc-eng' };
  const project = { id: 1, path: '/p' };
  /**
   * Ask the facade about an engine whose adapter is `adapter`.
   * @param {object} adapter - The registered adapter.
   * @param {object} [over] - Target overrides.
   * @returns {Promise<object>}
   */
  const ask = (adapter, over = {}) => sc.awaitLaunchReady({ engineId: 'eng', getProfile: getProfile(block()), session, project, sequenceId: 9, ...over }, { fake: adapter });

  it('UNSUPPORTED is only an adapter that does not have the method: none declared, none registered, or one without it', async () => {
    assert.deepEqual(await ask({ installedVersion: () => '1.0.0' }), { answer: 'unsupported' });
    assert.deepEqual(await ask({ awaitLaunchReady: 'yes' }), { answer: 'unsupported' }, 'a property that is not a function is not the method');
    assert.deepEqual(await sc.awaitLaunchReady({ engineId: 'eng', getProfile: getProfile(undefined), session, project }, {}), { answer: 'unsupported' });
    assert.deepEqual(await sc.awaitLaunchReady({ engineId: 'eng', getProfile: getProfile(block({ adapter: 'absent' })), session, project }, {}), { answer: 'unsupported' });
    assert.deepEqual(await sc.awaitLaunchReady({ engineId: 'eng', getProfile: getProfile(block({ adapter: 'toString' })), session, project }, {}), { answer: 'unsupported' }, 'an inherited property is not an adapter');
  });

  it('passes the adapter\'s ready and not-ready answers through, and hands it the launch and the witness', async () => {
    const seen = [];
    const witness = async () => ({ shown: true });
    const adapter = { awaitLaunchReady: async (input, deps) => { seen.push({ input, deps }); return { ready: true }; } };
    assert.deepEqual(await ask(adapter, { witness, windowMs: 50, adapterDeps: { pollMs: 1 } }), { answer: 'ready' });
    assert.deepEqual(seen[0].input, { session, project, sequenceId: 9, witness, windowMs: 50 });
    assert.deepEqual(seen[0].deps, { pollMs: 1 });

    const held = { awaitLaunchReady: async () => ({ ready: false, unavailable: false, observation: 'the composer holds typed text', remedy: 'Press Fire.' }) };
    assert.deepEqual(await ask(held), { answer: 'not-ready', unavailable: false, observation: 'the composer holds typed text', remedy: 'Press Fire.', whole: null });
    const unread = { awaitLaunchReady: async () => ({ ready: false, unavailable: true, observation: 'the pane could not be read', whole: 'A whole sentence.' }) };
    assert.deepEqual(await ask(unread), { answer: 'not-ready', unavailable: true, observation: 'the pane could not be read', remedy: null, whole: 'A whole sentence.' });
  });

  it('UNKNOWN, never unsupported, when an adapter that HAS the method cannot answer: it throws, rejects, answers nonsense, or the launch cannot be read', async () => {
    const unknowns = [
      await ask({ awaitLaunchReady: () => { throw new Error('boom /private/path'); } }),
      await ask({ awaitLaunchReady: async () => { throw new Error('socket gone'); } }),
      await ask({ awaitLaunchReady: async () => null }),
      await ask({ awaitLaunchReady: async () => ({}) }),
      await ask({ awaitLaunchReady: async () => ({ ready: 'true' }) }),
      await ask({ awaitLaunchReady: async () => ({ ready: false }) }),
      await ask({ awaitLaunchReady: async () => ({ ready: true }) }, { session: null }),
      await ask({ awaitLaunchReady: async () => ({ ready: true }) }, { project: null })
    ];
    for (const u of unknowns) {
      assert.equal(u.answer, 'unknown');
      assert.notEqual(u.answer, 'unsupported');
      assert.equal(u.unavailable, true, 'an answer that could not be had is a proof that could not be made');
      assert.ok(u.observation && !u.observation.includes('/private/path'), 'and the fault\'s own text stays in the log');
    }
  });

  it('a profile that cannot be read is unknown: nothing says the adapter lacks the method', async () => {
    const r = await sc.awaitLaunchReady({ engineId: 'eng', getProfile: () => { throw new Error('EACCES'); }, session, project }, {});
    assert.equal(r.answer, 'unknown');
  });

  it('an adapter that does not come back within the window and its grace is unknown, and a late answer changes nothing', async (t) => {
    // The facade's own timer does not hold the process open; this one stands in for the server's.
    const alive = setInterval(() => {}, 1000);
    t.after(() => clearInterval(alive));
    let release;
    const adapter = { awaitLaunchReady: () => new Promise((resolve) => { release = resolve; }) };
    const r = await ask(adapter, { windowMs: 5, graceMs: 5 });
    assert.equal(r.answer, 'unknown');
    assert.match(r.observation, /did not answer the launch-readiness read in time/);
    release({ ready: true });
    const rejecting = { awaitLaunchReady: () => new Promise((resolve, reject) => { setTimeout(() => reject(new Error('late')), 20); }) };
    assert.equal((await ask(rejecting, { windowMs: 1, graceMs: 1 })).answer, 'unknown');
    await new Promise((r2) => setTimeout(r2, 30));
  });

  it('the window is the facade\'s: 90 seconds unless the caller says otherwise, handed to the adapter, and the answer is always bounded by it', async () => {
    assert.equal(sc.LAUNCH_READY_WINDOW_MS, 90000);
    assert.equal(sc.LAUNCH_READY_WINDOW_MS, sc.ADAPTERS.codex._internal.LAUNCH_READY_WINDOW_MS, 'the Codex adapter\'s own default is the same number');
    const seen = [];
    const adapter = { awaitLaunchReady: async (input) => { seen.push(input.windowMs); return { ready: true }; } };
    await ask(adapter);
    await ask(adapter, { windowMs: 1234 });
    await ask(adapter, { windowMs: 'soon' });
    assert.deepEqual(seen, [90000, 1234, 90000]);
  });

  it('the adapter is found by name, not by the version probe: an unverified version is still asked', async () => {
    const adapter = { installedVersion: () => '9.9.9', awaitLaunchReady: async () => ({ ready: true }) };
    assert.deepEqual(await ask(adapter), { answer: 'ready' });
  });

  it('the Codex adapter implements it', () => {
    assert.equal(typeof sc.ADAPTERS.codex.awaitLaunchReady, 'function');
  });
});
