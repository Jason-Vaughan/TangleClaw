'use strict';

/**
 * #3580 (v6.8.7 Car 3): the SSOT Master Document Repository's manifest
 * resolution, path containment, and `createProject`/`attachProject`
 * provisioning. `lib/routes/ssot-docs.js`'s own HTTP-level behavior (authz,
 * publish concurrency, locks) is covered separately, in
 * `test/ssot-docs-security-and-publish.test.js`, so this file stays focused
 * on the pure data-model layer (`lib/project-docs-ssot.js`) plus the
 * provisioning hooks in `lib/projects.js`.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ssot = require('../lib/project-docs-ssot');

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ssot-docs-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('containedWithin', () => {
  it('accepts a path directly inside the root', () => {
    fs.writeFileSync(path.join(tmp, 'a.md'), 'x');
    assert.equal(ssot.containedWithin(fs.realpathSync(tmp), path.join(tmp, 'a.md')), true);
  });

  it('accepts a path nested in a subdirectory of the root', () => {
    fs.mkdirSync(path.join(tmp, 'sub'));
    fs.writeFileSync(path.join(tmp, 'sub', 'b.md'), 'x');
    assert.equal(ssot.containedWithin(fs.realpathSync(tmp), path.join(tmp, 'sub', 'b.md')), true);
  });

  it('rejects a path entirely outside the root', () => {
    assert.equal(ssot.containedWithin(fs.realpathSync(tmp), '/etc/passwd'), false);
  });

  it('rejects a symlink inside the root pointing outside it', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ssot-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.md'), 'x');
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(tmp, 'escape.md'));
    assert.equal(ssot.containedWithin(fs.realpathSync(tmp), path.join(tmp, 'escape.md')), false);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('rejects a path that does not exist', () => {
    assert.equal(ssot.containedWithin(fs.realpathSync(tmp), path.join(tmp, 'nope.md')), false);
  });

  it('accepts the root itself', () => {
    assert.equal(ssot.containedWithin(fs.realpathSync(tmp), fs.realpathSync(tmp)), true);
  });
});

describe('validateRelativeSegment', () => {
  it('rejects a lexical ".." segment (POSIX)', () => {
    assert.throws(() => ssot.validateRelativeSegment('../x'), { code: 'SSOT_PATH_INVALID' });
  });

  it('rejects a ".." segment in the middle of a path', () => {
    assert.throws(() => ssot.validateRelativeSegment('a/../b'), { code: 'SSOT_PATH_INVALID' });
  });

  it('rejects a ".." segment written with backslashes', () => {
    assert.throws(() => ssot.validateRelativeSegment('a\\..\\b'), { code: 'SSOT_PATH_INVALID' });
  });

  it('rejects a POSIX absolute path', () => {
    assert.throws(() => ssot.validateRelativeSegment('/etc/passwd'), { code: 'SSOT_PATH_INVALID' });
  });

  it('rejects a Windows drive-letter absolute path', () => {
    assert.throws(() => ssot.validateRelativeSegment('C:\\Windows\\System32'), { code: 'SSOT_PATH_INVALID' });
  });

  it('rejects a Windows UNC path', () => {
    assert.throws(() => ssot.validateRelativeSegment('\\\\host\\share\\x'), { code: 'SSOT_PATH_INVALID' });
  });

  it('rejects a NUL byte', () => {
    assert.throws(() => ssot.validateRelativeSegment('a\0b'), { code: 'SSOT_PATH_INVALID' });
  });

  it('accepts a name merely CONTAINING ".." — not a lexical escape', () => {
    assert.equal(ssot.validateRelativeSegment('my..notes.md'), true);
  });

  it('accepts an ordinary nested relative path', () => {
    assert.equal(ssot.validateRelativeSegment('docs/artifacts/report.md'), true);
  });
});

describe('manifestFilePath', () => {
  it('names the project-managed override under .tangleclaw', () => {
    assert.equal(ssot.manifestFilePath('/x/y'), path.join('/x/y', '.tangleclaw', 'docs-manifest.json'));
  });
});

describe('resolveEffectiveManifest', () => {
  it('falls back to the canonical default when no project manifest exists, revision 0', () => {
    const r = ssot.resolveEffectiveManifest(tmp, {});
    assert.equal(r.ok, true);
    assert.equal(r.manifest.revision, 0);
    assert.equal(r.manifest.documents.length, ssot.DEFAULT_DOCUMENTS.length);
    assert.ok(r.manifest.documents.every((doc) => doc.provenance === 'canonical-default'));
  });

  it('a present but malformed (invalid JSON) manifest fails closed and visibly, never silently falls back', () => {
    fs.mkdirSync(path.join(tmp, '.tangleclaw'));
    fs.writeFileSync(path.join(tmp, '.tangleclaw', 'docs-manifest.json'), '{not valid json');
    const r = ssot.resolveEffectiveManifest(tmp, {});
    assert.equal(r.ok, false);
    assert.equal(r.code, 'MANIFEST_MALFORMED');
  });

  it('a present but schema-invalid manifest (valid JSON, bad shape) fails closed, naming the real validation error', () => {
    fs.mkdirSync(path.join(tmp, '.tangleclaw'));
    fs.writeFileSync(path.join(tmp, '.tangleclaw', 'docs-manifest.json'), JSON.stringify({ version: 1, documents: [{ id: '', title: 'x', path: 'x.md', kind: 'markdown' }] }));
    const r = ssot.resolveEffectiveManifest(tmp, {});
    assert.equal(r.ok, false);
    assert.equal(r.code, 'DOCUMENT_ID_REQUIRED');
  });

  it('a present, valid manifest is read with its own revision, provenance project-managed', () => {
    fs.mkdirSync(path.join(tmp, '.tangleclaw'));
    fs.writeFileSync(path.join(tmp, '.tangleclaw', 'docs-manifest.json'), JSON.stringify({
      version: 1, revision: 7,
      documents: [{ id: 'roadmap', title: 'R', path: 'ROADMAP.md', kind: 'markdown', required: true }]
    }));
    const r = ssot.resolveEffectiveManifest(tmp, {});
    assert.equal(r.ok, true);
    assert.equal(r.manifest.revision, 7);
    assert.deepEqual(r.manifest.documents.map((d) => d.provenance), ['project-managed']);
  });

  it('merges server-resolved Shared Group documents with deterministic composed ids and shared-group provenance', () => {
    const r = ssot.resolveEffectiveManifest(tmp, { sharedGroupDocs: [{ groupId: 'g1', docId: 'd1', title: 'Shared Roadmap', kind: 'markdown' }] });
    assert.equal(r.ok, true);
    const shared = r.manifest.documents.find((d) => d.provenance === 'shared-group');
    assert.ok(shared);
    assert.equal(shared.id, 'group-g1-doc-d1');
    assert.equal(shared.groupId, 'g1');
    assert.equal(shared.sharedDocId, 'd1');
  });

  it('a shared-group id colliding with a project-level id keeps the project-level entry and records an explicit warning, never silently drops or overwrites', () => {
    fs.mkdirSync(path.join(tmp, '.tangleclaw'));
    fs.writeFileSync(path.join(tmp, '.tangleclaw', 'docs-manifest.json'), JSON.stringify({
      version: 1, documents: [{ id: 'group-g1-doc-d1', title: 'Project Entry', path: 'x.md', kind: 'markdown', required: false }]
    }));
    const r = ssot.resolveEffectiveManifest(tmp, { sharedGroupDocs: [{ groupId: 'g1', docId: 'd1', title: 'Shared', kind: 'markdown' }] });
    assert.equal(r.ok, true);
    assert.equal(r.manifest.documents.length, 1);
    assert.equal(r.manifest.documents[0].title, 'Project Entry');
    assert.ok(r.warnings.some((w) => w.includes('group-g1-doc-d1')));
  });

  it('never includes an absolute filesystem path for a shared-group document', () => {
    const r = ssot.resolveEffectiveManifest(tmp, { sharedGroupDocs: [{ groupId: 'g1', docId: 'd1', title: 'Shared', kind: 'markdown' }] });
    const shared = r.manifest.documents.find((d) => d.provenance === 'shared-group');
    assert.equal(shared.path, undefined);
    assert.equal(shared.sharedDir, undefined);
    assert.equal(shared.filePath, undefined);
  });

  it('performs no directory crawl: an unrelated file sitting in the project root never appears in the manifest', () => {
    fs.writeFileSync(path.join(tmp, 'UNRELATED_FILE.md'), 'surprise');
    const r = ssot.resolveEffectiveManifest(tmp, {});
    assert.ok(!r.manifest.documents.some((d) => d.path === 'UNRELATED_FILE.md'));
  });
});

describe('provisionProjectDocsIfAbsent', () => {
  it('provisions every required default document on a brand-new project', () => {
    const r = ssot.provisionProjectDocsIfAbsent(tmp);
    assert.deepEqual(r.errors, []);
    assert.ok(fs.existsSync(path.join(tmp, 'ROADMAP.md')));
    assert.ok(fs.existsSync(path.join(tmp, 'PROJECT_DOCUMENTS.md')));
    assert.ok(fs.existsSync(path.join(tmp, 'CHARTER.md')));
  });

  it('never provisions optional (non-required) or directory-kind defaults', () => {
    ssot.provisionProjectDocsIfAbsent(tmp);
    assert.ok(!fs.existsSync(path.join(tmp, 'docs', 'artifacts')));
    assert.ok(!fs.existsSync(path.join(tmp, 'sprint-reports')));
  });

  it('never overwrites an existing, customized document — exclusive-create, confirmed byte-identical after', () => {
    fs.writeFileSync(path.join(tmp, 'CHARTER.md'), '# My Hand-Authored Charter\n\nDo not touch.\n');
    const before = fs.readFileSync(path.join(tmp, 'CHARTER.md'), 'utf8');
    const r = ssot.provisionProjectDocsIfAbsent(tmp);
    assert.deepEqual(r.errors, []);
    assert.equal(fs.readFileSync(path.join(tmp, 'CHARTER.md'), 'utf8'), before);
  });

  it('a simulated EEXIST race (file appears between the existence check and the write) is treated as idempotent success, not an error', () => {
    // provisionProjectDocsIfAbsent uses {flag:'wx'} unconditionally -- there
    // is no separate existsSync check to race at all, so simulating the
    // race is simply: the file already exists when the exclusive-create
    // runs, which EEXIST's own catch branch (not an error push) handles.
    fs.writeFileSync(path.join(tmp, 'ROADMAP.md'), 'raced in first');
    const r = ssot.provisionProjectDocsIfAbsent(tmp);
    assert.deepEqual(r.errors, []);
    assert.equal(fs.readFileSync(path.join(tmp, 'ROADMAP.md'), 'utf8'), 'raced in first');
  });

  it('reports a read-only directory honestly, as an error, without throwing', () => {
    fs.chmodSync(tmp, 0o555);
    try {
      const r = ssot.provisionProjectDocsIfAbsent(tmp);
      assert.ok(r.errors.length > 0, 'expected at least one reported error');
      assert.ok(r.errors.every((e) => typeof e === 'string'));
    } finally {
      fs.chmodSync(tmp, 0o755);
    }
  });

  it('a generated PROJECT_DOCUMENTS.md carries the managed delimiters', () => {
    ssot.provisionProjectDocsIfAbsent(tmp);
    const content = fs.readFileSync(path.join(tmp, 'PROJECT_DOCUMENTS.md'), 'utf8');
    assert.ok(content.includes(ssot.MANAGED_REGISTRY_BEGIN));
    assert.ok(content.includes(ssot.MANAGED_REGISTRY_END));
  });

  it('a generated CHARTER.md round-trips through parseCharterMarkdown as a valid, empty charter', () => {
    ssot.provisionProjectDocsIfAbsent(tmp);
    const content = fs.readFileSync(path.join(tmp, 'CHARTER.md'), 'utf8');
    const parsed = ssot.parseCharterMarkdown(content);
    assert.ok(ssot.CHARTER_SECTIONS.every((key) => parsed.sections[key] === ''));
  });
});

describe('createProject / attachProject provision the default SSOT documents (#3580)', () => {
  const projects = require('../lib/projects');
  const store = require('../lib/store');
  let tmpDir;
  let projectsRoot;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssot-projects-'));
    projectsRoot = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsRoot, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const config = store.config.load();
    config.projectsDir = projectsRoot;
    store.config.save(config);
  });
  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('createProject provisions the default SSOT documents into the new project directory', () => {
    const projectPath = path.join(projectsRoot, 'new-project');
    const result = projects.createProject({ name: 'new-project', path: projectPath, gitInit: false });
    assert.ok(result.project, JSON.stringify(result.errors));
    assert.ok(fs.existsSync(path.join(projectPath, 'ROADMAP.md')));
    assert.ok(fs.existsSync(path.join(projectPath, 'PROJECT_DOCUMENTS.md')));
    assert.ok(fs.existsSync(path.join(projectPath, 'CHARTER.md')));
  });

  it('attachProject provisions the default SSOT documents into a pre-existing, bare directory', async () => {
    const projectPath = path.join(projectsRoot, 'attach-target');
    fs.mkdirSync(projectPath, { recursive: true });
    const result = await projects.attachProject('attach-target', { path: projectPath });
    assert.ok(result.project, JSON.stringify(result.errors));
    assert.ok(fs.existsSync(path.join(projectPath, 'ROADMAP.md')));
    assert.ok(fs.existsSync(path.join(projectPath, 'CHARTER.md')));
  });

  it('attachProject never overwrites a pre-existing, hand-authored CHARTER.md', async () => {
    const projectPath = path.join(projectsRoot, 'attach-with-charter');
    fs.mkdirSync(projectPath, { recursive: true });
    fs.writeFileSync(path.join(projectPath, 'CHARTER.md'), '# Already here\n');
    const result = await projects.attachProject('attach-with-charter', { path: projectPath });
    assert.ok(result.project, JSON.stringify(result.errors));
    assert.equal(fs.readFileSync(path.join(projectPath, 'CHARTER.md'), 'utf8'), '# Already here\n');
  });
});
