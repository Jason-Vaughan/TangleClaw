'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { KINDS } = require('../lib/shared-docs-access');
const view = require('../lib/project-view');

/** An enriched project row with every workspace field set. */
function row(overrides = {}) {
  return {
    id: 7,
    name: 'alpha',
    path: '/Users/someone/Projects/alpha',
    engine: { id: 'claude', name: 'Claude Code', command: 'claude', capabilities: { x: 1 } },
    tags: ['a'],
    archived: false,
    registered: true,
    groups: [{ id: 'g1', name: 'secret group', docCount: 2 }],
    git: { branch: 'main', dirty: true, headSha: 'abc' },
    ports: { dev: 3200 },
    session: { active: true, status: 'active', startedAt: '2026-09-22', tmuxSession: 'alpha', lastEngineError: { message: 'x' } },
    sessionHealth: { newPaths: ['secret.txt'] },
    futureField: 'added later',
    ...overrides
  };
}

const operator = { kind: KINDS.OPERATOR, projectId: null };
const master = { kind: KINDS.MASTER, projectId: null };
const owner = { kind: KINDS.PROJECT, projectId: 7 };
const stranger = { kind: KINDS.PROJECT, projectId: 8 };
const unbound = { kind: KINDS.UNBOUND, projectId: null };
const invalid = { kind: KINDS.INVALID, projectId: null };

describe('project-view: hoistEngines (#4075)', () => {
  const payload = (id, name) => ({ id, name, interactionModel: 'tui', available: true, command: id, install: null,
    capabilities: { supportsSilentPrime: true, wake: { promptPattern: '>' } }, configFormat: { filename: 'CLAUDE.md' },
    commands: [{ label: 'x', input: '/x' }], launchModes: { default: { label: 'Default' } }, defaultLaunchMode: 'default' });

  it('moves each engine payload into the map once and leaves the row its identity, availability and pluginGoverned', () => {
    const a = row({ id: 1, name: 'a', engine: { ...payload('claude', 'Claude Code'), pluginGoverned: true } });
    const b = row({ id: 2, name: 'b', engine: { ...payload('claude', 'Claude Code'), pluginGoverned: false } });
    const c = row({ id: 3, name: 'c', engine: { ...payload('codex', 'Codex'), pluginGoverned: false } });
    const { projects, engines } = view.hoistEngines([a, b, c]);
    assert.deepEqual(Object.keys(engines).sort(), ['claude', 'codex']);
    assert.deepEqual(engines.claude, payload('claude', 'Claude Code'), 'the map holds the whole client payload, without pluginGoverned');
    assert.equal('pluginGoverned' in engines.claude, false);
    assert.deepEqual(projects[0].engine, { id: 'claude', name: 'Claude Code', available: true, pluginGoverned: true });
    assert.deepEqual(projects[1].engine, { id: 'claude', name: 'Claude Code', available: true, pluginGoverned: false }, 'the per-project fact stays per project');
    assert.deepEqual(projects[2].engine, { id: 'codex', name: 'Codex', available: true, pluginGoverned: false });
    assert.equal(projects[0].futureField, 'added later', 'every other field of the row is untouched');
    assert.deepEqual(a.engine.capabilities, payload('claude').capabilities, 'the input rows are not mutated');
  });

  it('leaves a public projection, a null engine and a row with nothing to hoist exactly as they are', () => {
    const pub = view.shapeProject(stranger, row({ id: 9, name: 'pub' }));
    const none = row({ id: 10, name: 'none', engine: null });
    const thin = row({ id: 11, name: 'thin', engine: { id: 'aider', name: 'Aider', available: false } });
    const { projects, engines } = view.hoistEngines([pub, none, thin]);
    assert.equal(projects[0], pub);
    assert.equal(projects[1], none);
    assert.equal(projects[2], thin);
    assert.deepEqual(engines, {});
  });

  it('hydrates back to the original rows: fold the map into each row and nothing a reader sees has changed', () => {
    const rows = [
      row({ id: 1, name: 'a', engine: { ...payload('claude', 'Claude Code'), pluginGoverned: true } }),
      row({ id: 2, name: 'b', engine: { ...payload('openclaw:conn-1', 'Shop (OpenClaw)'), pluginGoverned: false } })
    ];
    const { projects, engines } = view.hoistEngines(rows);
    const back = projects.map((r) => ({ ...r, engine: { ...engines[r.engine.id], ...r.engine } }));
    assert.deepEqual(back, rows);
  });

  it('tolerates a non-array and an engine without a usable id', () => {
    assert.deepEqual(view.hoistEngines(null), { projects: [], engines: {} });
    const odd = row({ engine: { name: 'no id', capabilities: { x: 1 } } });
    const { projects, engines } = view.hoistEngines([odd]);
    assert.equal(projects[0], odd);
    assert.deepEqual(engines, {});
  });
});

describe('project-view', () => {
  it('gives the operator, the Master and the owning project the row itself', () => {
    const r = row();
    assert.equal(view.shapeProject(operator, r), r);
    assert.equal(view.shapeProject(master, r), r);
    assert.equal(view.shapeProject(owner, r), r);
  });

  for (const [label, access] of [['another project', stranger], ['an unbound caller', unbound], ['an invalid binding', invalid]]) {
    it(`gives ${label} only the allowlisted fields`, () => {
      const shaped = view.shapeProject(access, row());
      assert.deepEqual(shaped, {
        id: 7,
        name: 'alpha',
        registered: true,
        archived: false,
        tags: ['a'],
        engine: { id: 'claude', name: 'Claude Code' },
        session: { active: true, status: 'active', startedAt: '2026-09-22' },
        restricted: true
      });
    });
  }

  it('withholds a field added to the row later, because the projection is an allowlist', () => {
    assert.equal('futureField' in view.shapeProject(unbound, row()), false);
  });

  it('does not treat an unregistered directory (no id) as owned by a bound caller', () => {
    const dir = row({ id: undefined, registered: false });
    const shaped = view.shapeProject({ kind: KINDS.PROJECT, projectId: undefined }, dir);
    assert.equal(shaped.restricted, true);
    assert.equal(shaped.id, null);
    assert.equal(shaped.registered, false);
  });

  it('keeps a null engine and session null', () => {
    const shaped = view.shapeProject(unbound, row({ engine: null, session: null }));
    assert.equal(shaped.engine, null);
    assert.equal(shaped.session, null);
  });

  it('returns a copy of the tags, not the row\'s own array', () => {
    const r = row();
    const shaped = view.shapeProject(unbound, r);
    shaped.tags.push('mutated');
    assert.deepEqual(r.tags, ['a']);
  });

  describe('shapeScan', () => {
    const scan = { dir: '/Users/someone/Projects', complete: false, code: 'EACCES', reason: 'denied', hint: 'grant FDA to /Users/someone', listed: 3 };

    it('gives the operator and the Master the whole scan block', () => {
      assert.equal(view.shapeScan(operator, scan), scan);
      assert.equal(view.shapeScan(master, scan), scan);
    });

    it('gives every other caller whether the list is whole, without the directory', () => {
      for (const access of [owner, stranger, unbound, invalid]) {
        assert.deepEqual(view.shapeScan(access, scan), { complete: false, code: 'EACCES', listed: 3 });
      }
    });

    it('passes a missing scan block through', () => {
      assert.equal(view.shapeScan(unbound, null), null);
    });
  });
});
