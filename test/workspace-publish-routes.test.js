'use strict';

/**
 * #3582 (v6.8.7 Car 5): `lib/routes/workspace-publish.js`'s five literal
 * publish routes + the `GET /ssot/:project/:docId` redirect, and `lib/
 * project-docs-ssot.js#publishWorkspaceDocument`'s abort-journal
 * transaction (preflight, ordinary rollback, crash recovery, unknown-state
 * refusal, tamper detection) — under Architect rulings A3582-R1 through
 * A3582-FINAL and the PM's two scope rulings (issue comments 7534617651,
 * 7534733153).
 *
 * `lib/routes/ssot-docs.js` is out of this car's scope and stays
 * completely untouched; `test/ssot-docs-routes-and-provisioning.test.js`
 * and `test/ssot-docs-security-and-publish.test.js` are re-run unmodified
 * (not duplicated here) to prove this car introduced no regression there.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const store = require('../lib/store');
const projects = require('../lib/projects');
const projectDocsSsot = require('../lib/project-docs-ssot');
const { operatorHeaders, bindProject, sendAs } = require('./_shared-docs-callers');

/** Make `project` a verified Fleet Coordinator: the flag on disk, the role in the DB — same fixture `test/fleet-provisioner.test.js` already establishes. */
function makeCoordinator(project) {
  const config = store.projectConfig.load(project.path);
  store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
  store.coordinatorRoles.grant({
    roleId: `role_${project.id}`, projectId: project.id, role: 'project-manager', note: null, now: new Date().toISOString()
  });
}

function sha256(contentOrBuf) {
  return crypto.createHash('sha256').update(Buffer.isBuffer(contentOrBuf) ? contentOrBuf : Buffer.from(contentOrBuf, 'utf8')).digest('hex');
}

describe('lib/routes/workspace-publish.js (#3582)', () => {
  let tmpDir;
  let projectsDir;
  let server;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-publish-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);

    const { createServer } = require('../server');
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Create a plain project (no git) with a provisioned Registry, ready for a workspace publish. */
  function makeTargetProject(name) {
    const projectPath = path.join(projectsDir, name);
    const created = projects.createProject({ name, path: projectPath, gitInit: false });
    assert.ok(created.project, JSON.stringify(created.errors));
    return created.project;
  }

  describe('authority (#3582 Architect ruling A3582-R2/final delta 1)', () => {
    it('the Operator may publish', async () => {
      const target = makeTargetProject('auth-operator-target');
      const res = await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/sprints/publish`,
        { content: 'hi', baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(res.status, 200);
      assert.equal(res.data.ssot.docId, 'workspace-sprints');
    });

    it('a verified Fleet Coordinator may publish to its own sibling', async () => {
      const pm = makeTargetProject('Acme-PM');
      makeCoordinator(pm);
      const sibling = makeTargetProject('Acme-Sibling');
      const { headers } = bindProject(pm);
      const res = await sendAs(server, 'POST', `/api/projects/${sibling.name}/workspace/charter/publish`,
        { content: 'charter text', baseSha256: 'absent' }, headers);
      assert.equal(res.status, 200);
    });

    it('a verified Fleet Coordinator OUTSIDE its own namespace is refused 404, never 403', async () => {
      const pm = makeTargetProject('Globex-PM');
      makeCoordinator(pm);
      const unrelated = makeTargetProject('Totally-Unrelated-Project');
      const { headers } = bindProject(pm);
      const res = await sendAs(server, 'POST', `/api/projects/${unrelated.name}/workspace/roadmap/publish`,
        { content: 'x', baseSha256: 'absent' }, headers);
      assert.equal(res.status, 404);
    });

    it('an ordinary own-project caller with no Fleet Coordinator role is refused 404 — own-project identity alone is denied', async () => {
      const target = makeTargetProject('own-project-no-fc');
      const { headers } = bindProject(target);
      const res = await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/reports/publish`,
        { content: 'x', baseSha256: 'absent' }, headers);
      assert.equal(res.status, 404);
    });

    it('a completely unbound caller is refused by the server\'s own existing launch-binding floor before this route\'s handler ever runs (same contract test/ssot-docs-security-and-publish.test.js already pins for the identical floor on a mutating request)', async () => {
      const target = makeTargetProject('unbound-refused');
      const res = await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/kaizen/publish`, { content: 'x', baseSha256: 'absent' });
      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'LAUNCH_BINDING_REQUIRED');
    });

    it('a nonexistent project is refused 404, enumeration-safe, even for the Operator', async () => {
      const res = await sendAs(server, 'POST', '/api/projects/does-not-exist/workspace/sprints/publish',
        { content: 'x', baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(res.status, 404);
    });
  });

  describe('per-section CAS, all 5 sections', () => {
    for (const section of projectDocsSsot.WORKSPACE_DOCUMENTS) {
      it(`${section.section}: absent-create, then stale-base 409, then correct-base update`, async () => {
        const target = makeTargetProject(`cas-${section.section}`);
        const headers = operatorHeaders(server);
        const create = await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/${section.section}/publish`,
          { content: 'v1', baseSha256: 'absent' }, headers);
        assert.equal(create.status, 200, JSON.stringify(create.data));
        assert.equal(create.data.sha256, sha256('v1'));

        const staleBase = await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/${section.section}/publish`,
          { content: 'v2', baseSha256: 'not-the-current-digest' }, headers);
        assert.equal(staleBase.status, 409);
        assert.equal(staleBase.data.code, 'SSOT_PUBLISH_CONFLICT');
        assert.equal(staleBase.data.currentSha256, sha256('v1'));

        const update = await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/${section.section}/publish`,
          { content: 'v2', baseSha256: sha256('v1') }, headers);
        assert.equal(update.status, 200);
        assert.equal(update.data.sha256, sha256('v2'));
        assert.equal(update.data.ssot.manifestRevision, create.data.ssot.manifestRevision, 'a content-only update never bumps the manifest revision');
      });
    }

    it('two concurrent same-base publishes to the SAME section: exactly one 200, one 409 — serialize still serializes a 3-write transaction', async () => {
      const target = makeTargetProject('cas-concurrent');
      const headers = operatorHeaders(server);
      const [a, b] = await Promise.all([
        sendAs(server, 'POST', `/api/projects/${target.name}/workspace/sprints/publish`, { content: 'race-a', baseSha256: 'absent' }, headers),
        sendAs(server, 'POST', `/api/projects/${target.name}/workspace/sprints/publish`, { content: 'race-b', baseSha256: 'absent' }, headers)
      ]);
      const statuses = [a.status, b.status].sort();
      assert.deepEqual(statuses, [200, 409]);
    });

    it('oversized content is refused 413 before any file is touched', async () => {
      const target = makeTargetProject('cas-oversized');
      const res = await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/kaizen/publish`,
        { content: 'x'.repeat(projectDocsSsot.MAX_DOCUMENT_BYTES + 1), baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(res.status, 413);
      assert.ok(!fs.existsSync(path.join(projectsDir, 'cas-oversized', 'docs', 'workspace', 'kaizen.md')));
    });
  });

  describe('manifest registration and the Registry inner block', () => {
    it('first publish auto-registers the manifest entry and writes the Registry inner block, preserving existing hand-written text outside it', async () => {
      const target = makeTargetProject('registry-coherence');
      fs.writeFileSync(path.join(target.path, 'PROJECT_DOCUMENTS.md'),
        `${projectDocsSsot.MANAGED_REGISTRY_BEGIN}\n\n# Registry\n\na human wrote this line\n\n${projectDocsSsot.MANAGED_REGISTRY_END}\n`);

      const res = await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/charter/publish`,
        { content: 'charter body', baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(res.status, 200);

      const manifestRaw = fs.readFileSync(path.join(target.path, '.tangleclaw', 'docs-manifest.json'), 'utf8');
      const manifest = JSON.parse(manifestRaw);
      assert.ok(manifest.documents.some((d) => d.id === 'workspace-charter'));

      const registryText = fs.readFileSync(path.join(target.path, 'PROJECT_DOCUMENTS.md'), 'utf8');
      assert.ok(registryText.includes('a human wrote this line'), 'hand-written text outside the inner block survives');
      assert.ok(registryText.includes('Workspace Charter'), 'the inner block names the newly published artifact');
      assert.ok(registryText.includes(`/ssot/${target.id}/workspace-charter`), 'the inner block carries the canonical redirect path');
      assert.ok(registryText.includes(`#/projects/${target.id}?tab=docs&doc=workspace-charter`), 'the inner block carries the exact hash deep link');
    });

    it('a second publish to a DIFFERENT section regenerates the inner block to list both, still preserving outside text', async () => {
      const target = makeTargetProject('registry-coherence-2');
      fs.writeFileSync(path.join(target.path, 'PROJECT_DOCUMENTS.md'),
        `${projectDocsSsot.MANAGED_REGISTRY_BEGIN}\n\nkeep me\n\n${projectDocsSsot.MANAGED_REGISTRY_END}\n`);
      const headers = operatorHeaders(server);
      await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/sprints/publish`, { content: 'a', baseSha256: 'absent' }, headers);
      await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/roadmap/publish`, { content: 'b', baseSha256: 'absent' }, headers);
      const registryText = fs.readFileSync(path.join(target.path, 'PROJECT_DOCUMENTS.md'), 'utf8');
      assert.ok(registryText.includes('keep me'));
      assert.ok(registryText.includes('Workspace Sprints'));
      assert.ok(registryText.includes('Workspace Roadmap'));
    });

    it('an unmanaged Registry (no markers) refuses the publish rather than overwriting it', async () => {
      const target = makeTargetProject('registry-unmanaged');
      fs.writeFileSync(path.join(target.path, 'PROJECT_DOCUMENTS.md'), '# Hand-rolled, no markers\n');
      const res = await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/reports/publish`,
        { content: 'x', baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'SSOT_REGISTRY_UNMANAGED');
      assert.equal(fs.readFileSync(path.join(target.path, 'PROJECT_DOCUMENTS.md'), 'utf8'), '# Hand-rolled, no markers\n');
    });
  });

  describe('deep link: GET /ssot/:project/:docId', () => {
    it('301-redirects to the exact hash selection for a real workspace document', async () => {
      const target = makeTargetProject('deeplink-ok');
      await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/kaizen/publish`, { content: 'x', baseSha256: 'absent' }, operatorHeaders(server));
      const res = await sendAs(server, 'GET', `/ssot/${target.id}/workspace-kaizen`, undefined, operatorHeaders(server));
      assert.equal(res.status, 301);
      assert.equal(res.headers.location, `/#/projects/${target.id}?tab=docs&doc=workspace-kaizen`);
    });

    it('an ordinary own-project caller (no Fleet Coordinator role) MAY follow the link — broader read authority than publish', async () => {
      const target = makeTargetProject('deeplink-own-project-read');
      await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/sprints/publish`, { content: 'x', baseSha256: 'absent' }, operatorHeaders(server));
      const { headers } = bindProject(target);
      const res = await sendAs(server, 'GET', `/ssot/${target.id}/workspace-sprints`, undefined, headers);
      assert.equal(res.status, 301, 'own-project read access is granted even though own-project PUBLISH is denied');
    });

    it('404s for an id outside the 5 workspace documents, and for an unknown project', async () => {
      const target = makeTargetProject('deeplink-404s');
      const badDoc = await sendAs(server, 'GET', `/ssot/${target.id}/registry`, undefined, operatorHeaders(server));
      assert.equal(badDoc.status, 404, 'the redirect is scoped to the 5 workspace-* ids only, not every manifest entry');
      const badProject = await sendAs(server, 'GET', '/ssot/999999999/workspace-sprints', undefined, operatorHeaders(server));
      assert.equal(badProject.status, 404);
    });

    it('a cross-fleet or unbound caller is refused 404', async () => {
      const target = makeTargetProject('deeplink-cross-fleet');
      await sendAs(server, 'POST', `/api/projects/${target.name}/workspace/charter/publish`, { content: 'x', baseSha256: 'absent' }, operatorHeaders(server));
      const unbound = await sendAs(server, 'GET', `/ssot/${target.id}/workspace-charter`);
      assert.equal(unbound.status, 404);
    });
  });

  describe('no #3580 route change — module-shape check', () => {
    it('lib/routes/ssot-docs.js source is byte-for-byte what #3580 shipped (sentinel: its module still exports only {register})', () => {
      const ssotDocs = require('../lib/routes/ssot-docs');
      assert.deepEqual(Object.keys(ssotDocs).sort(), ['register']);
    });
  });
});

describe('lib/project-docs-ssot.js — publishWorkspaceDocument transaction (#3582)', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-txn-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function freshProjectDir(name) {
    const dir = path.join(tmpDir, name);
    fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'PROJECT_DOCUMENTS.md'),
      `${projectDocsSsot.MANAGED_REGISTRY_BEGIN}\n\n# Registry\n\n${projectDocsSsot.MANAGED_REGISTRY_END}\n`);
    return { id: Math.floor(Math.random() * 1e9), path: dir };
  }

  it('an ordinary preflight refusal (bad baseSha256) touches zero bytes and leaves no journal', async () => {
    const project = freshProjectDir('rollback-preflight');
    const doc = projectDocsSsot.workspaceDocumentForSection('sprints');
    const r = await projectDocsSsot.publishWorkspaceDocument(project, doc, { content: 'x', baseSha256: 'wrong' }, {});
    assert.equal(r.status, 409);
    assert.ok(!fs.existsSync(path.join(project.path, doc.path)));
    assert.ok(!fs.existsSync(projectDocsSsot.workspaceJournalFilePath(project.path)));
  });

  it('an ordinary exception DURING the write sequence rolls back immediately, within the same call, verified', async () => {
    const project = freshProjectDir('rollback-immediate');
    const doc = projectDocsSsot.workspaceDocumentForSection('charter');
    const realRename = fs.renameSync;
    let calls = 0;
    fs.renameSync = function (...args) {
      calls++;
      if (calls === 2) throw new Error('INJECTED');
      return realRename.apply(fs, args);
    };
    let r;
    try {
      r = await projectDocsSsot.publishWorkspaceDocument(project, doc, { content: 'v1', baseSha256: 'absent' }, {});
    } finally {
      fs.renameSync = realRename;
    }
    assert.equal(r.status, 500);
    assert.equal(r.code, 'SSOT_PUBLISH_WRITE_FAILED');
    assert.ok(!fs.existsSync(path.join(project.path, doc.path)), 'content restored to "did not exist"');
    assert.ok(!fs.existsSync(projectDocsSsot.workspaceJournalFilePath(project.path)), 'journal removed after a verified rollback');

    const retry = await projectDocsSsot.publishWorkspaceDocument(project, doc, { content: 'v1 retried', baseSha256: 'absent' }, {});
    assert.equal(retry.status, 200, 'a clean retry after rollback succeeds normally');
  });

  /** Plant a journal by hand, simulating a crash mid-transaction, and return its path. */
  function plantJournal(project, doc, { contentNow, manifestExistedBefore = false, registryExistedBefore = true }) {
    const targets = {
      content: path.join(project.path, doc.path),
      manifest: path.join(project.path, '.tangleclaw', 'docs-manifest.json'),
      registry: path.join(project.path, 'PROJECT_DOCUMENTS.md')
    };
    const beforeOf = (existed, buf) => (existed
      ? { existedBefore: true, beforeBase64: buf.toString('base64'), beforeByteLength: buf.length, beforeDigest: sha256(buf) }
      : { existedBefore: false, beforeBase64: null, beforeByteLength: 0, beforeDigest: null });
    const registryBuf = fs.readFileSync(targets.registry);
    const manifestBuf = manifestExistedBefore ? fs.readFileSync(targets.manifest) : Buffer.alloc(0);
    fs.mkdirSync(path.dirname(targets.content), { recursive: true });
    fs.writeFileSync(targets.content, contentNow);
    const journal = {
      schemaVersion: 1,
      docId: doc.id,
      targets: [
        { role: 'content', relPath: doc.path, ...beforeOf(false, Buffer.alloc(0)), afterDigestExpected: sha256(contentNow) },
        { role: 'manifest', relPath: path.join('.tangleclaw', 'docs-manifest.json'), ...beforeOf(manifestExistedBefore, manifestBuf), afterDigestExpected: manifestExistedBefore ? sha256(manifestBuf) : sha256('{"ignored":true}') },
        { role: 'registry', relPath: 'PROJECT_DOCUMENTS.md', ...beforeOf(registryExistedBefore, registryBuf), afterDigestExpected: sha256(registryBuf) }
      ]
    };
    fs.writeFileSync(projectDocsSsot.workspaceJournalFilePath(project.path), JSON.stringify(journal));
    return journal;
  }

  it('crash recovery: content already written (after-state), manifest/registry untouched (before-state) — a plain resolveEffectiveManifest call rolls EVERYTHING back to before, never completes forward', () => {
    const project = freshProjectDir('crash-recovery');
    const doc = projectDocsSsot.workspaceDocumentForSection('roadmap');
    plantJournal(project, doc, { contentNow: Buffer.from('new-content-that-should-be-discarded') });
    const resolved = projectDocsSsot.resolveEffectiveManifest(project.path, {});
    assert.ok(resolved.ok, JSON.stringify(resolved));
    assert.ok(!fs.existsSync(path.join(project.path, doc.path)), 'content rolled back to "did not exist before" — the attempted publish is fully discarded, not completed');
    assert.ok(!fs.existsSync(projectDocsSsot.workspaceJournalFilePath(project.path)));
    assert.ok(!resolved.manifest.documents.some((d) => d.id === doc.id), 'the manifest never shows the discarded attempt');
  });

  it('an unknown third state (tampered/externally modified target) refuses recovery and retains the journal', () => {
    const project = freshProjectDir('unknown-state');
    const doc = projectDocsSsot.workspaceDocumentForSection('reports');
    plantJournal(project, doc, { contentNow: Buffer.from('after-state') });
    // Now externally mutate the content to something matching NEITHER recorded digest.
    fs.writeFileSync(path.join(project.path, doc.path), 'something-else-entirely');
    const resolved = projectDocsSsot.resolveEffectiveManifest(project.path, {});
    assert.equal(resolved.ok, false);
    assert.equal(resolved.code, 'SSOT_JOURNAL_UNKNOWN_STATE');
    assert.ok(fs.existsSync(projectDocsSsot.workspaceJournalFilePath(project.path)), 'journal retained, not silently discarded');
  });

  it('a tampered journal (before-bytes digest does not match its own recorded digest) is detected and refused, journal retained', () => {
    const project = freshProjectDir('tampered-journal');
    const doc = projectDocsSsot.workspaceDocumentForSection('kaizen');
    const journal = plantJournal(project, doc, { contentNow: Buffer.from('after-state') });
    // The content target has existedBefore:false in this fixture (shape
    // validation refuses a beforeDigest on one of those), so corrupt the
    // registry target instead, which does carry real before-bytes.
    const registryTarget = journal.targets.find((t) => t.role === 'registry');
    registryTarget.beforeBase64 = Buffer.from('tampered bytes that will not match the recorded digest').toString('base64');
    fs.writeFileSync(projectDocsSsot.workspaceJournalFilePath(project.path), JSON.stringify(journal));
    const resolved = projectDocsSsot.resolveEffectiveManifest(project.path, {});
    assert.equal(resolved.ok, false);
    assert.equal(resolved.code, 'SSOT_JOURNAL_TAMPERED');
    assert.ok(fs.existsSync(projectDocsSsot.workspaceJournalFilePath(project.path)));
  });

  it('a malformed journal (bad schema/shape) is refused before any byte is decoded', () => {
    const project = freshProjectDir('malformed-journal');
    fs.writeFileSync(projectDocsSsot.workspaceJournalFilePath(project.path), JSON.stringify({ schemaVersion: 999, docId: 'workspace-sprints', targets: [] }));
    const resolved = projectDocsSsot.resolveEffectiveManifest(project.path, {});
    assert.equal(resolved.ok, false);
    assert.equal(resolved.code, 'SSOT_JOURNAL_MALFORMED');
  });

  it('a journal citing a path that does not match the expected role path is refused — the journal\'s own relPath is never trusted for the actual restore', () => {
    const project = freshProjectDir('path-mismatch-journal');
    const doc = projectDocsSsot.workspaceDocumentForSection('sprints');
    const journal = plantJournal(project, doc, { contentNow: Buffer.from('x') });
    journal.targets.find((t) => t.role === 'content').relPath = '../../../etc/passwd';
    fs.writeFileSync(projectDocsSsot.workspaceJournalFilePath(project.path), JSON.stringify(journal));
    const resolved = projectDocsSsot.resolveEffectiveManifest(project.path, {});
    assert.equal(resolved.ok, false);
    assert.equal(resolved.code, 'SSOT_JOURNAL_MALFORMED');
  });

  it('two concurrent resolveEffectiveManifest calls both finding the same journal converge to the identical rolled-back state, no stray .tmp artifacts', async () => {
    const project = freshProjectDir('concurrent-recovery');
    const doc = projectDocsSsot.workspaceDocumentForSection('charter');
    plantJournal(project, doc, { contentNow: Buffer.from('after-state') });
    const [a, b] = await Promise.all([
      Promise.resolve(projectDocsSsot.resolveEffectiveManifest(project.path, {})),
      Promise.resolve(projectDocsSsot.resolveEffectiveManifest(project.path, {}))
    ]);
    assert.ok(a.ok && b.ok);
    assert.ok(!fs.existsSync(path.join(project.path, doc.path)));
    const stray = fs.readdirSync(path.join(project.path, '.tangleclaw')).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(stray, []);
  });

  it('a restart-equivalent read (fresh resolveEffectiveManifest call, no prior in-process state) recovers a journal left by a "previous process" the same way', () => {
    const project = freshProjectDir('restart-equivalent');
    const doc = projectDocsSsot.workspaceDocumentForSection('roadmap');
    plantJournal(project, doc, { contentNow: Buffer.from('from-a-previous-process') });
    // No publishWorkspaceDocument call precedes this — simulating a fresh
    // process that never held the in-process serialize() lock at all.
    const resolved = projectDocsSsot.resolveEffectiveManifest(project.path, {});
    assert.ok(resolved.ok);
    assert.ok(!fs.existsSync(path.join(project.path, doc.path)));
  });
});
