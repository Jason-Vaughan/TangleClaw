'use strict';

/*
 * #4075 -- `tcHydrateProjectEngines` (public/api-helper.js): `GET /api/projects`
 * now sends each engine's client payload once, in `engines`, and every browser
 * reader of a row still expects the enriched `engine` it always had. This file
 * proves the fold-back on the shipped helper, loaded the way the page loads it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const loadApiHelperGlobals = require('./_api-helper-globals');

const ctx = loadApiHelperGlobals();
const hydrate = ctx.tcHydrateProjectEngines;

/** Objects the helper builds live in the vm realm; compare their contents, not their prototype. */
const plain = (v) => JSON.parse(JSON.stringify(v));

const CLAUDE = { id: 'claude', name: 'Claude Code', interactionModel: 'tui', available: true, command: 'claude', install: null,
  capabilities: { supportsSilentPrime: true, wake: { promptPattern: '>' } }, configFormat: { filename: 'CLAUDE.md' },
  commands: [{ label: 'x', input: '/x' }], launchModes: { default: { label: 'Default' } }, defaultLaunchMode: 'default' };
const OPENCLAW = { ...CLAUDE, id: 'openclaw:conn-1', name: 'Shop (OpenClaw)', configFormat: { filename: null, absentReason: 'remote' } };

describe('tcHydrateProjectEngines (#4075)', () => {
  it('is exported by api-helper.js', () => {
    assert.equal(typeof hydrate, 'function');
  });

  it('folds the map into each row, the row\'s own fields winning, and returns the same body', () => {
    const body = {
      projects: [
        { id: 1, name: 'a', engine: { id: 'claude', name: 'Claude Code', available: true, pluginGoverned: true } },
        { id: 2, name: 'b', engine: { id: 'claude', name: 'Claude Code', available: true, pluginGoverned: false } },
        { id: 3, name: 'c', engine: { id: 'openclaw:conn-1', name: 'Shop (OpenClaw)', available: true, pluginGoverned: false } }
      ],
      engines: { claude: CLAUDE, 'openclaw:conn-1': OPENCLAW },
      scan: { complete: true }
    };
    const out = hydrate(body);
    assert.equal(out, body, 'the body itself comes back, so a fetch can be wrapped in place');
    assert.deepEqual(plain(out.projects[0].engine), { ...CLAUDE, pluginGoverned: true });
    assert.deepEqual(plain(out.projects[1].engine), { ...CLAUDE, pluginGoverned: false }, 'pluginGoverned is per project, never the map\'s');
    assert.deepEqual(plain(out.projects[2].engine), { ...OPENCLAW, pluginGoverned: false }, 'a connection-backed OpenClaw engine the roster omits is whole again');
    // The two readers the issue names see what they always saw.
    assert.equal(out.projects[0].engine.capabilities.supportsSilentPrime, true);
    assert.equal(out.projects[2].engine.configFormat.filename, null);
    assert.equal(ctx.tcResolveEngineProfile([], 'openclaw:conn-1', out.projects[2].engine), out.projects[2].engine);
  });

  it('leaves a body with no map, a public row, a null engine and an engine absent from the map as they are', () => {
    const noMap = { projects: [{ id: 1, engine: { id: 'claude', name: 'Claude Code' } }] };
    assert.equal(hydrate(noMap), noMap);
    assert.deepEqual(noMap.projects[0].engine, { id: 'claude', name: 'Claude Code' });
    const body = { projects: [{ id: 1, engine: null }, { id: 2, engine: { id: 'aider', name: 'Aider' } }, { id: 3 }], engines: { claude: CLAUDE } };
    hydrate(body);
    assert.equal(body.projects[0].engine, null);
    assert.deepEqual(body.projects[1].engine, { id: 'aider', name: 'Aider' });
    assert.equal('engine' in body.projects[2], false);
  });

  it('is total on junk and idempotent on a hydrated body', () => {
    assert.equal(hydrate(null), null);
    assert.equal(hydrate(undefined), undefined);
    assert.deepEqual(hydrate({ projects: 'nope' }), { projects: 'nope' });
    const body = { projects: [{ id: 1, engine: { id: 'claude', name: 'Claude Code', available: true } }], engines: { claude: CLAUDE } };
    hydrate(body);
    const once = JSON.stringify(body);
    hydrate(body);
    assert.equal(JSON.stringify(body), once);
  });
});
