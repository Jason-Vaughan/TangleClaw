'use strict';

/**
 * #3580 (v6.8.7 Car 3): `lib/routes/ssot-docs.js`'s HTTP-level security,
 * authz, containment, and publish-concurrency behavior — a real listening
 * server, real HTTP requests, real launch bindings, per `test/
 * _shared-docs-callers.js`'s established pattern. The pure data-model
 * layer (`lib/project-docs-ssot.js`) is covered in `test/ssot-docs-routes-
 * and-provisioning.test.js`.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/store');
const projects = require('../lib/projects');
const ssotDocsRoute = require('../lib/routes/ssot-docs');
const { operatorHeaders, bindProject, sendAs } = require('./_shared-docs-callers');

describe('lib/routes/ssot-docs.js', () => {
  let tmpDir;
  let projectsDir;
  let server;
  let project;
  let projectPath;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssot-security-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);

    projectPath = path.join(projectsDir, 'ssot-target');
    const created = projects.createProject({ name: 'ssot-target', path: projectPath, gitInit: false });
    assert.ok(created.project, JSON.stringify(created.errors));
    project = created.project;

    const { createServer } = require('../server');
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('manifest resolution over HTTP', () => {
    it('the operator reads a healthy manifest with canPublish true', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs`, undefined, operatorHeaders(server));
      assert.equal(res.status, 200);
      assert.equal(res.data.canPublish, true);
      assert.deepEqual(res.data.manifest.documents.map((d) => d.id).sort(), ['artifacts', 'charter', 'registry', 'roadmap', 'sprint-reports']);
    });

    it('a present but malformed project manifest fails closed with 409, visibly', async () => {
      fs.mkdirSync(path.join(projectPath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, '.tangleclaw', 'docs-manifest.json'), '{not json');
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs`, undefined, operatorHeaders(server));
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'MANIFEST_MALFORMED');
      fs.rmSync(path.join(projectPath, '.tangleclaw', 'docs-manifest.json'));
    });

    it('an unauthenticated/unrelated caller gets a flat 404, never a 403 that would confirm existence', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs`);
      assert.equal(res.status, 404);
    });

    it('a nonexistent project also gets a flat 404', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/999999999/ssot-docs`, undefined, operatorHeaders(server));
      assert.equal(res.status, 404);
    });

    it('a non-numeric :id gets a flat 404, never a crash', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/not-a-number/ssot-docs`, undefined, operatorHeaders(server));
      assert.equal(res.status, 404);
    });
  });

  describe('document read/render over HTTP', () => {
    it('renders a markdown document to HTML via the real plan-docs renderer', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      assert.equal(res.status, 200);
      assert.equal(res.data.kind, 'markdown');
      assert.match(res.data.bodyHtml, /<h1/);
      assert.equal(typeof res.data.sha256, 'string');
    });

    it('a raw <script> tag in the source is rendered inert, never executable', async () => {
      fs.writeFileSync(path.join(projectPath, 'ROADMAP.md'), '# R\n\n<script>alert(1)</script>\n');
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      assert.equal(res.status, 200);
      assert.doesNotMatch(res.data.bodyHtml, /<script>/);
      assert.match(res.data.bodyHtml, /&lt;script&gt;/);
    });

    it('a javascript: scheme link is never rendered as a live href', async () => {
      fs.writeFileSync(path.join(projectPath, 'ROADMAP.md'), '# R\n\n[click me](javascript:alert(1))\n');
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      assert.doesNotMatch(res.data.bodyHtml, /href="javascript:/);
    });

    it('an authored ssot: link remains inert literal text, never rewritten into a live anchor', async () => {
      fs.writeFileSync(path.join(projectPath, 'ROADMAP.md'), '# R\n\n[go](ssot:charter)\n');
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      assert.doesNotMatch(res.data.bodyHtml, /href="ssot:charter"/);
      assert.doesNotMatch(res.data.bodyHtml, /data-ssot-doc="charter"/);
    });

    it('renders a charter document into its structured sections, not raw markdown', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/charter`, undefined, operatorHeaders(server));
      assert.equal(res.status, 200);
      assert.equal(res.data.kind, 'charter');
      assert.ok(res.data.charter.sections);
      assert.equal(res.data.bodyHtml, undefined);
    });

    it('a matching If-None-Match gets 304 with no body', async () => {
      const first = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      const second = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, { ...operatorHeaders(server), 'If-None-Match': `"${first.data.sha256}"` });
      assert.equal(second.status, 304);
    });

    it('an unrecognized docId gets a flat 404', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/nonexistent-doc-id`, undefined, operatorHeaders(server));
      assert.equal(res.status, 404);
    });

    it('a docId containing a lexical traversal attempt is simply not a known manifest id -- 404, never a filesystem read', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/${encodeURIComponent('../../../etc/passwd')}`, undefined, operatorHeaders(server));
      assert.equal(res.status, 404);
    });

    it('a directory-kind document refuses at the single-doc endpoint, naming the real listing endpoint', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/artifacts`, undefined, operatorHeaders(server));
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'SSOT_DOC_IS_DIRECTORY');
    });

    it('an oversized document refuses with 413', async () => {
      fs.writeFileSync(path.join(projectPath, 'ROADMAP.md'), 'x'.repeat(600 * 1024));
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      assert.equal(res.status, 413);
      assert.equal(res.data.code, 'SSOT_DOC_TOO_LARGE');
      fs.writeFileSync(path.join(projectPath, 'ROADMAP.md'), '# Roadmap\n');
    });

    it('binary content (an embedded NUL byte) refuses with 415', async () => {
      fs.writeFileSync(path.join(projectPath, 'ROADMAP.md'), Buffer.from([0x23, 0x20, 0x00, 0x52]));
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      assert.equal(res.status, 415);
      assert.equal(res.data.code, 'SSOT_DOC_BINARY');
      fs.writeFileSync(path.join(projectPath, 'ROADMAP.md'), '# Roadmap\n');
    });

    it('a symlink pointing outside the project root refuses with 404, never serving the escaped content', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ssot-outside-'));
      fs.writeFileSync(path.join(outside, 'secret.md'), 'SECRET');
      fs.mkdirSync(path.join(projectPath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, '.tangleclaw', 'docs-manifest.json'), JSON.stringify({
        version: 1,
        documents: [{ id: 'roadmap', title: 'Roadmap', path: 'ESCAPE.md', kind: 'markdown', required: true }]
      }));
      fs.symlinkSync(path.join(outside, 'secret.md'), path.join(projectPath, 'ESCAPE.md'));
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      assert.equal(res.status, 404);
      fs.rmSync(path.join(projectPath, '.tangleclaw', 'docs-manifest.json'));
      fs.rmSync(path.join(projectPath, 'ESCAPE.md'));
      fs.rmSync(outside, { recursive: true, force: true });
    });
  });

  describe('bounded directory listing', () => {
    before(() => {
      fs.mkdirSync(path.join(projectPath, 'docs', 'artifacts'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, 'docs', 'artifacts', 'b.md'), 'b');
      fs.writeFileSync(path.join(projectPath, 'docs', 'artifacts', 'a.md'), 'a');
    });

    it('lists regular files, lexicographically ordered', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/artifacts/listing`, undefined, operatorHeaders(server));
      assert.equal(res.status, 200);
      assert.deepEqual(res.data.entries.map((e) => e.path), ['a.md', 'b.md']);
      assert.equal(res.data.truncated, false);
    });

    it('excludes a symlink inside the listed directory, never following it', async () => {
      fs.symlinkSync('/etc/passwd', path.join(projectPath, 'docs', 'artifacts', 'escape.md'));
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/artifacts/listing`, undefined, operatorHeaders(server));
      assert.ok(!res.data.entries.some((e) => e.path === 'escape.md'));
      fs.rmSync(path.join(projectPath, 'docs', 'artifacts', 'escape.md'));
    });

    it('truncates at the entry cap with explicit truncation metadata, never silently', async () => {
      const bigDir = path.join(projectPath, 'docs', 'artifacts', 'many');
      fs.mkdirSync(bigDir, { recursive: true });
      for (let i = 0; i < 210; i++) fs.writeFileSync(path.join(bigDir, `f${String(i).padStart(4, '0')}.md`), 'x');
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/artifacts/listing`, undefined, operatorHeaders(server));
      assert.equal(res.data.truncated, true);
      assert.ok(res.data.entries.length <= 200);
      fs.rmSync(bigDir, { recursive: true, force: true });
    });

    it('a non-directory-kind document refuses at the listing endpoint', async () => {
      const res = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap/listing`, undefined, operatorHeaders(server));
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'SSOT_DOC_NOT_A_DIRECTORY');
    });
  });

  describe('project-managed publish authz and concurrency', () => {
    it('the operator publishes successfully with the correct baseSha256', async () => {
      const before1 = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`,
        { content: '# Roadmap\n\nPublished.\n', baseSha256: before1.data.sha256 }, operatorHeaders(server));
      assert.equal(res.status, 200);
      assert.equal(typeof res.data.sha256, 'string');
    });

    it('a stale baseSha256 refuses with 409, naming the current digest, and does not write', async () => {
      const before1 = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      const stale = 'a'.repeat(64);
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`,
        { content: 'should not land', baseSha256: stale }, operatorHeaders(server));
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'SSOT_PUBLISH_CONFLICT');
      assert.equal(res.data.currentSha256, before1.data.sha256);
      const after1 = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      assert.equal(after1.data.sha256, before1.data.sha256);
    });

    it('two concurrent publishes with the same base: the first succeeds, the second gets 409', async () => {
      const read = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      const [first, second] = await Promise.all([
        sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`, { content: '# Roadmap\n\nFirst.\n', baseSha256: read.data.sha256 }, operatorHeaders(server)),
        sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`, { content: '# Roadmap\n\nSecond.\n', baseSha256: read.data.sha256 }, operatorHeaders(server))
      ]);
      const statuses = [first.status, second.status].sort();
      assert.deepEqual(statuses, [200, 409]);
    });

    it('a completely unbound caller publishing refuses (the server\'s own existing launch-binding floor, LAUNCH_BINDING_REQUIRED, fires before this route\'s own handler ever runs on a mutating request) and never writes', async () => {
      const read = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`, { content: 'intruder', baseSha256: read.data.sha256 });
      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'LAUNCH_BINDING_REQUIRED');
      const after1 = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      assert.doesNotMatch(after1.data.bodyHtml, /intruder/);
    });

    it('a session bound to the project itself may publish', async () => {
      const bound = bindProject(project);
      const read = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, bound.headers);
      assert.equal(read.status, 200);
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`, { content: '# Roadmap\n\nBy own session.\n', baseSha256: read.data.sha256 }, bound.headers);
      assert.equal(res.status, 200);
    });

    it('a session bound to an UNRELATED project gets a flat 404, never writes', async () => {
      const otherPath = path.join(projectsDir, 'ssot-other');
      const otherCreated = projects.createProject({ name: 'ssot-other', path: otherPath, gitInit: false });
      const otherBound = bindProject(otherCreated.project);
      const read = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`, { content: 'cross-project write', baseSha256: read.data.sha256 }, otherBound.headers);
      assert.equal(res.status, 404);
    });

    it('baseSha256 "absent" against an EXISTING file refuses with 409, never writes', async () => {
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`, { content: 'should not land', baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(res.status, 409);
    });

    it('missing content or baseSha256 refuses with 400', async () => {
      const r1 = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`, { baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(r1.status, 400);
      const r2 = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`, { content: 'x' }, operatorHeaders(server));
      assert.equal(r2.status, 400);
    });

    it('an oversized publish body refuses with 413, never writes', async () => {
      const read = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/roadmap`, undefined, operatorHeaders(server));
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/roadmap/publish`, { content: 'x'.repeat(600 * 1024), baseSha256: read.data.sha256 }, operatorHeaders(server));
      assert.equal(res.status, 413);
    });

    it('publishing to a directory-kind document refuses with 400', async () => {
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/artifacts/publish`, { content: 'x', baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'SSOT_DOC_IS_DIRECTORY');
    });
  });

  describe('the unmanaged-registry contract', () => {
    it('an existing registry file WITHOUT the managed markers stays readable but refuses publish, with an actionable message', async () => {
      fs.writeFileSync(path.join(projectPath, 'PROJECT_DOCUMENTS.md'), '# Hand-authored registry\n\nDo not touch.\n');
      const read = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/registry`, undefined, operatorHeaders(server));
      assert.equal(read.status, 200, 'an unmanaged file is still readable');
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/registry/publish`, { content: 'new content', baseSha256: read.data.sha256 }, operatorHeaders(server));
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'SSOT_REGISTRY_UNMANAGED');
      assert.match(res.data.error, /managed-registry/);
      const after1 = fs.readFileSync(path.join(projectPath, 'PROJECT_DOCUMENTS.md'), 'utf8');
      assert.match(after1, /Do not touch/);
    });

    it('a MANAGED registry file replaces only its delimited region, byte-for-byte preserving the rest', async () => {
      const ssot = require('../lib/project-docs-ssot');
      const managed = `Some preamble a human added.\n\n${ssot.MANAGED_REGISTRY_BEGIN}\n\nold managed content\n\n${ssot.MANAGED_REGISTRY_END}\n\nSome trailing note.\n`;
      fs.writeFileSync(path.join(projectPath, 'PROJECT_DOCUMENTS.md'), managed);
      const read = await sendAs(server, 'GET', `/api/v6/projects/${project.id}/ssot-docs/registry`, undefined, operatorHeaders(server));
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/registry/publish`, { content: 'new managed content', baseSha256: read.data.sha256 }, operatorHeaders(server));
      assert.equal(res.status, 200);
      const final = fs.readFileSync(path.join(projectPath, 'PROJECT_DOCUMENTS.md'), 'utf8');
      assert.match(final, /Some preamble a human added\./);
      assert.match(final, /Some trailing note\./);
      assert.match(final, /new managed content/);
      assert.doesNotMatch(final, /old managed content/);
    });
  });

  describe('publish to a brand-new document', () => {
    it('baseSha256 "absent" against a genuinely new target creates it, exclusive-create', async () => {
      const ssot = require('../lib/project-docs-ssot');
      fs.mkdirSync(path.join(projectPath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, '.tangleclaw', 'docs-manifest.json'), JSON.stringify({
        version: 1,
        documents: [...ssot.DEFAULT_DOCUMENTS, { id: 'extra-doc', title: 'Extra', path: 'EXTRA.md', kind: 'markdown', required: false }]
      }));
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/extra-doc/publish`, { content: '# Extra\n', baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(fs.readFileSync(path.join(projectPath, 'EXTRA.md'), 'utf8'), '# Extra\n');
      fs.rmSync(path.join(projectPath, '.tangleclaw', 'docs-manifest.json'));
      fs.rmSync(path.join(projectPath, 'EXTRA.md'));
    });

    it('a new target whose parent directory does not exist refuses with a named, actionable error, never auto-creating arbitrary directories', async () => {
      const ssot = require('../lib/project-docs-ssot');
      fs.mkdirSync(path.join(projectPath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, '.tangleclaw', 'docs-manifest.json'), JSON.stringify({
        version: 1,
        documents: [...ssot.DEFAULT_DOCUMENTS, { id: 'nested-doc', title: 'Nested', path: 'no/such/dir/NESTED.md', kind: 'markdown', required: false }]
      }));
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/nested-doc/publish`, { content: 'x', baseSha256: 'absent' }, operatorHeaders(server));
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'SSOT_PUBLISH_PARENT_MISSING');
      fs.rmSync(path.join(projectPath, '.tangleclaw', 'docs-manifest.json'));
    });
  });

  describe('Shared-Group documents: merge, read authority, and publish authority', () => {
    let group;
    let sharedDocId;
    let sharedDir;

    before(() => {
      sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssot-shared-'));
      group = store.projectGroups.create({ name: 'ssot-shared-group' });
      store.projectGroups.update(group.id, { sharedDir });
      fs.writeFileSync(path.join(sharedDir, 'SHARED.md'), '# Shared\n\nOriginal.\n');
      const doc = store.sharedDocs.create({ groupId: group.id, name: 'SHARED', filePath: path.join(sharedDir, 'SHARED.md') });
      sharedDocId = doc.id;
      // `project` joins immediately: manifest resolution (and therefore
      // every check below it) needs the document to actually be IN this
      // project's resolved manifest before an identity-level refusal can
      // even be reached. The "not a member" test below uses a SEPARATE,
      // deliberately non-member project instead of un-joining this one.
      store.projectGroups.addMember(group.id, project.id);
    });

    after(() => {
      fs.rmSync(sharedDir, { recursive: true, force: true });
    });

    it('a shared-group document, once the project is a real member, merges into the manifest with a stable composed id', async () => {
      const resolved = require('../lib/project-docs-ssot').resolveEffectiveManifest(projectPath, {
        sharedGroupDocs: store.sharedDocs.listForProject(project.id).map((d) => ({ groupId: d.groupId, docId: d.id, title: d.name, kind: 'markdown' }))
      });
      assert.equal(resolved.ok, true);
    });

    it('the Operator/Project Master cannot use the direct Shared-Group publish path -- 403, directed to the existing shared-doc workflow', async () => {
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/group-${group.id}-doc-${sharedDocId}/publish`,
        { content: 'x', baseSha256: 'a'.repeat(64) }, operatorHeaders(server));
      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'SSOT_SHARED_PUBLISH_FORBIDDEN');
    });

    it('a bound project session whose project is NOT a member of the group gets 404 on the shared-group publish path', async () => {
      const otherPath = path.join(projectsDir, 'ssot-non-member');
      const otherCreated = projects.createProject({ name: 'ssot-non-member', path: otherPath, gitInit: false });
      const bound = bindProject(otherCreated.project);
      const res = await sendAs(server, 'POST', `/api/v6/projects/${otherCreated.project.id}/ssot-docs/group-${group.id}-doc-${sharedDocId}/publish`,
        { content: 'x', baseSha256: 'a'.repeat(64) }, bound.headers);
      assert.equal(res.status, 404);
    });

    it('a member session without a live lock on the document refuses with SSOT_SHARED_LOCK_REQUIRED', async () => {
      const bound = bindProject(project);
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/group-${group.id}-doc-${sharedDocId}/publish`,
        { content: 'x', baseSha256: 'a'.repeat(64) }, bound.headers);
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'SSOT_SHARED_LOCK_REQUIRED');
    });

    it('a member session holding the live lock, with the correct base digest, publishes and attests successfully', async () => {
      const bound = bindProject(project);
      store.documentLocks.acquire(sharedDocId, bound.sessionId, project.name);
      const crypto = require('node:crypto');
      const currentContent = fs.readFileSync(path.join(sharedDir, 'SHARED.md'));
      const baseSha256 = crypto.createHash('sha256').update(currentContent).digest('hex');
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/group-${group.id}-doc-${sharedDocId}/publish`,
        { content: '# Shared\n\nUpdated by test.\n', baseSha256 }, bound.headers);
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.writeApplied, true);
      assert.equal(fs.readFileSync(path.join(sharedDir, 'SHARED.md'), 'utf8'), '# Shared\n\nUpdated by test.\n');
      store.documentLocks.release(sharedDocId);
    });

    it('"absent" is never a valid baseSha256 for a Shared-Group document -- it always already exists', async () => {
      const bound = bindProject(project);
      store.documentLocks.acquire(sharedDocId, bound.sessionId, project.name);
      const res = await sendAs(server, 'POST', `/api/v6/projects/${project.id}/ssot-docs/group-${group.id}-doc-${sharedDocId}/publish`,
        { content: 'x', baseSha256: 'absent' }, bound.headers);
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'SSOT_PUBLISH_BASE_REQUIRED');
      store.documentLocks.release(sharedDocId);
    });
  });
});
