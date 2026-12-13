'use strict';

const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../lib/store');
const projects = require('../lib/projects');
const { createServer } = require('../server');
const { operatorHeaders, bindProject, signInOperator } = require('./_shared-docs-callers');
const master = require('../lib/master');
const masterAuthority = require('../lib/master-authority');
const sharedDocsAccess = require('../lib/shared-docs-access');
const strandedCheck = require('../lib/stranded-check');

describe('api-projects', () => {
  let server;
  let port;
  let tmpDir;
  let projectsDir;

  /**
   * Make an HTTP request and return { status, data }.
   * @param {string} method
   * @param {string} urlPath
   * @param {object} [body]
   * @param {Record<string, string>} [headers] - Which caller the request plays
   * @returns {Promise<{ status: number, data: object }>}
   */
  function request(method, urlPath, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const options = {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: { 'Content-Type': 'application/json', ...headers }
      };

      const bodyStr = body ? JSON.stringify(body) : null;
      if (bodyStr) {
        options.headers['Content-Length'] = Buffer.byteLength(bodyStr);
      }

      const req = http.request(options, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            data = raw;
          }
          resolve({ status: res.statusCode, data });
        });
      });

      req.on('error', reject);
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-projects-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();

    // Set projectsDir
    const config = store.config.load();
    config.projectsDir = projectsDir;
    config.deletePassword = null;
    store.config.save(config);

    server = createServer();
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });
  });

  /** @returns {Record<string, string>} Headers that make a request the operator's dashboard */
  const asOperator = () => operatorHeaders(server);

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('POST /api/projects', () => {
    it('creates a project', async () => {
      const { status, data } = await request('POST', '/api/projects', {
        name: 'api-test-project',
        tags: ['test']
      }, asOperator());

      assert.equal(status, 201);
      assert.equal(data.name, 'api-test-project');
      assert.deepEqual(data.tags, ['test']);
      assert.ok(data.id);
      assert.ok(data.path);
      assert.ok(data.createdAt);
    });

    it('returns 400 for missing name', async () => {
      const { status, data } = await request('POST', '/api/projects', {}, asOperator());
      assert.equal(status, 400);
      assert.equal(data.code, 'BAD_REQUEST');
    });

    it('returns 400 for invalid name', async () => {
      const { status, data } = await request('POST', '/api/projects', {
        name: 'bad name!'
      }, asOperator());
      assert.equal(status, 400);
    });

    it('returns 409 for duplicate project', async () => {
      const { status, data } = await request('POST', '/api/projects', {
        name: 'api-test-project'
      }, asOperator());
      assert.equal(status, 409);
      assert.equal(data.code, 'CONFLICT');
    });
  });

  describe('GET /api/projects', () => {
    it('lists projects', async () => {
      const { status, data } = await request('GET', '/api/projects');
      assert.equal(status, 200);
      assert.ok(Array.isArray(data.projects));
      assert.ok(data.projects.some((p) => p.name === 'api-test-project'));
    });

    it('returns enriched project data to the operator', async () => {
      const { data } = await request('GET', '/api/projects', null, asOperator());
      const project = data.projects.find((p) => p.name === 'api-test-project');
      assert.ok(project);
      assert.ok(project.hasOwnProperty('engine'));
      assert.ok(project.hasOwnProperty('actions'));
      assert.ok(project.hasOwnProperty('session'));
      assert.ok(project.hasOwnProperty('git'));
    });

    it('says whether the list is the whole list (#885)', async () => {
      // THE MUTATION THIS CATCHES: dropping `scan` from the route body. The list
      // degrades to registered projects when the projects directory cannot be
      // read, and a 200 with a well-formed array looks identical either way —
      // which is the entire defect. The field has to cross the boundary, not
      // just exist inside `listAllProjects`.
      const { status, data } = await request('GET', '/api/projects', null, asOperator());

      assert.equal(status, 200);
      assert.ok(data.scan, 'the response must carry the scan state');
      assert.equal(typeof data.scan.complete, 'boolean');
      assert.ok('code' in data.scan && 'reason' in data.scan && 'hint' in data.scan,
        'always present, null when healthy — a consumer reads these, never probes for them');
      assert.ok(data.scan.dir, 'and names the directory it is talking about');
    });

    it('filters by tag', async () => {
      const { data } = await request('GET', '/api/projects?tag=test');
      assert.ok(data.projects.every((p) => p.tags.includes('test')));
    });
  });

  describe('GET /api/projects/:name', () => {
    it('returns project detail to the operator', async () => {
      const { status, data } = await request('GET', '/api/projects/api-test-project', null, asOperator());
      assert.equal(status, 200);
      assert.equal(data.name, 'api-test-project');
      assert.ok(data.engine);
      assert.ok(Array.isArray(data.actions));
    });

    it('returns 404 for unknown project', async () => {
      const { status, data } = await request('GET', '/api/projects/nonexistent');
      assert.equal(status, 404);
      assert.equal(data.code, 'NOT_FOUND');
    });
  });

  describe('PATCH /api/projects/:name', () => {
    it('updates tags', async () => {
      const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
        tags: ['updated', 'test']
      }, asOperator());
      assert.equal(status, 200);
      assert.deepEqual(data.tags, ['updated', 'test']);
    });

    it('rejects core rule disabling', async () => {
      const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
        rules: { core: { changelogPerChange: false } }
      }, asOperator());
      assert.equal(status, 400);
      assert.ok(data.error.includes('Core rules'));
    });

    it('updates extension rules', async () => {
      const { status } = await request('PATCH', '/api/projects/api-test-project', {
        rules: { extensions: { identitySentry: true } }
      }, asOperator());
      assert.equal(status, 200);
    });

    describe('Aider settings block (#3436)', () => {
      const AIDER = {
        apiBase: 'http://monad:11434',
        model: 'ollama_chat/deepseek-r1:32b',
        editorModel: 'ollama_chat/qwen2.5-coder:32b-instruct-q8_0',
        editorEditFormat: 'editor-diff',
        architect: true,
        numCtx: 65536,
        agenticShim: true
      };

      /**
       * The project's own project.json, read from disk rather than through
       * the API, so a save the route reported but never wrote is caught.
       * @returns {Promise<object>} The parsed file
       */
      async function savedConfig() {
        const { data } = await request('GET', '/api/projects/api-test-project', null, asOperator());
        return JSON.parse(fs.readFileSync(path.join(data.path, '.tangleclaw', 'project.json'), 'utf8'));
      }

      it('saves the block through PATCH and reads it back through GET (a real reload)', async () => {
        const patch = await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: { aider: AIDER } }
        }, asOperator());
        assert.equal(patch.status, 200);
        assert.deepEqual((await savedConfig()).rules.extensions.aider, AIDER);
        const { status, data } = await request('GET', '/api/projects/api-test-project', null, asOperator());
        assert.equal(status, 200);
        assert.deepEqual(data.aiderSettings, AIDER);
      });

      it('keeps the block through an unrelated partial update, and through another extension\'s update', async () => {
        assert.equal((await request('PATCH', '/api/projects/api-test-project', {
          tags: ['after-aider']
        }, asOperator())).status, 200);
        assert.equal((await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: { docsParity: true } }
        }, asOperator())).status, 200);
        const saved = await savedConfig();
        assert.deepEqual(saved.rules.extensions.aider, AIDER);
        assert.equal(saved.rules.extensions.docsParity, true);
        const { data } = await request('GET', '/api/projects/api-test-project', null, asOperator());
        assert.deepEqual(data.aiderSettings, AIDER);
        assert.deepEqual(data.tags, ['after-aider']);
      });

      it('merges a partial block: named keys change, null clears one, unnamed keys stay', async () => {
        assert.equal((await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: { aider: { model: 'ollama_chat/qwen2.5:72b', numCtx: null } } }
        }, asOperator())).status, 200);
        const expected = { ...AIDER, model: 'ollama_chat/qwen2.5:72b' };
        delete expected.numCtx;
        assert.deepEqual((await savedConfig()).rules.extensions.aider, expected);
      });

      it('refuses an unsafe or malformed block with 400 and writes nothing', async () => {
        const before = (await savedConfig()).rules.extensions.aider;
        const bad = [
          { aider: { weakModel: 'x' } },
          { aider: JSON.parse('{"__proto__": {"polluted": true}}') },
          { aider: { apiBase: 'http://user:secret@monad:11434' } },
          { aider: { apiBase: ' http://monad:11434 ' } },
          { aider: { numCtx: '65536' } },
          { aider: { editorEditFormat: 'whole' } },
          { aider: [] },
          { aider: { model: 'ok', architect: 'yes' } }
        ];
        for (const extensions of bad) {
          const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
            rules: { extensions }
          }, asOperator());
          assert.equal(status, 400, JSON.stringify(extensions));
          assert.match(data.error, /rules\.extensions\.aider/);
        }
        assert.deepEqual((await savedConfig()).rules.extensions.aider, before);
        assert.equal({}.polluted, undefined);
      });

      it('refuses a whitespace-padded apiBase with 400 and leaves the stored config unchanged (#3525)', async () => {
        assert.equal((await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: { aider: AIDER } }
        }, asOperator())).status, 200);
        const before = await savedConfig();
        for (const padded of [' http://monad:11434', 'http://monad:11434 ', ' http://monad:11434 ']) {
          const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
            rules: { extensions: { aider: { apiBase: padded } } }
          }, asOperator());
          assert.equal(status, 400, JSON.stringify(padded));
          assert.match(data.error, /must not have leading or trailing whitespace/);
        }
        assert.deepEqual(await savedConfig(), before);
      });

      it('refuses an edit format with no editor model before writing anything (PRR-A B1)', async () => {
        const { data: proj } = await request('GET', '/api/projects/api-test-project', null, asOperator());
        const file = path.join(proj.path, '.tangleclaw', 'project.json');
        // Start from a block with no editor model.
        assert.equal((await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: { aider: { editorModel: null, editorEditFormat: null } } }
        }, asOperator())).status, 200);
        const before = fs.readFileSync(file);
        for (const aider of [
          { editorEditFormat: 'udiff' },
          { editorEditFormat: 'editor-diff', editorModel: null }
        ]) {
          const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
            tags: ['must-not-land'], rules: { extensions: { aider } }
          }, asOperator());
          assert.equal(status, 400, JSON.stringify(aider));
          assert.match(data.error, /editorEditFormat needs an editorModel/);
        }
        assert.ok(fs.readFileSync(file).equals(before), 'project.json is byte-for-byte unchanged');
        const { data: after } = await request('GET', '/api/projects/api-test-project', null, asOperator());
        assert.equal(after.tags.includes('must-not-land'), false, 'no field of a refused PATCH is applied');
      });

      it('refuses clearing the editor model under a stored format, and accepts clearing both (PRR-A B1)', async () => {
        assert.equal((await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: { aider: { editorModel: 'ollama_chat/x:1', editorEditFormat: 'udiff' } } }
        }, asOperator())).status, 200);
        const before = await savedConfig();
        const refused = await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: { aider: { editorModel: null } } }
        }, asOperator());
        assert.equal(refused.status, 400);
        assert.deepEqual(await savedConfig(), before, 'the stored block is semantically unchanged');
        const cleared = await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: { aider: { editorModel: null, editorEditFormat: null } } }
        }, asOperator());
        assert.equal(cleared.status, 200);
        const saved = (await savedConfig()).rules.extensions.aider;
        assert.equal(saved && ('editorModel' in saved || 'editorEditFormat' in saved), false);
      });

      it('refuses rules.extensions that is not an object', async () => {
        const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: 'aider' }
        }, asOperator());
        assert.equal(status, 400);
        assert.match(data.error, /rules\.extensions must be an object/);
      });

      it('removes the whole block when it is set to null', async () => {
        assert.equal((await request('PATCH', '/api/projects/api-test-project', {
          rules: { extensions: { aider: null } }
        }, asOperator())).status, 200);
        const saved = await savedConfig();
        assert.equal(Object.prototype.hasOwnProperty.call(saved.rules.extensions, 'aider'), false);
        const { data } = await request('GET', '/api/projects/api-test-project', null, asOperator());
        assert.equal(data.aiderSettings, null);
      });
    });

    it('returns 404 for unknown project', async () => {
      const { status, data } = await request('PATCH', '/api/projects/nonexistent', {
        tags: []
      }, asOperator());
      assert.equal(status, 404);
      assert.equal(data.code, 'NOT_FOUND');
    });

    // The route branches on the structured `code` `updateProject` returns
    // (server.js), not on searching the first error for "not found" — #1288
    // fixed exactly the case below, where an engine typo's message happens to
    // say "not found" too, but the project it names is the CONFIG, not gone.
    it('answers 400 for a field the validator refuses on shape', async () => {
      const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
        featureIndexEnabled: 'not-a-boolean'
      }, asOperator());
      assert.equal(status, 400);
      assert.ok(data.error.includes('featureIndexEnabled'));
    });

    it('answers 400 — not 404 — for an unknown engine, even though the message says "not found" (#1288)', async () => {
      const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
        engine: 'no-such-engine'
      }, asOperator());
      assert.equal(status, 400);
      assert.equal(data.code, 'BAD_REQUEST');
      assert.ok(data.error.includes('Engine "no-such-engine" not found'));
    });

    // #1289 — a `project.json` that parses but is not a plain object (here,
    // an array) must refuse the save rather than validate and write against
    // the defaults `project-config.js#load` would otherwise fall back to,
    // which would silently discard whatever the file actually held.
    it('answers 409 when project.json cannot be read as an object', async () => {
      await request('POST', '/api/projects', { name: 'api-unreadable-config' }, asOperator());
      const projPath = path.join(projectsDir, 'api-unreadable-config');
      fs.writeFileSync(path.join(projPath, '.tangleclaw', 'project.json'), '[1,2,3]');

      const { status, data } = await request('PATCH', '/api/projects/api-unreadable-config', {
        tags: ['x']
      }, asOperator());
      assert.equal(status, 409);
      assert.equal(data.code, 'PROJECT_CONFIG_UNREADABLE');
    });

    // #1148 — a rename's after-the-fact warning (a LaunchAgent still naming
    // the old path) must reach the wire on the same `warnings` field the
    // dashboard already reads for partial failures, with the rename still 200.
    it('carries a rename\'s LaunchAgent warning on the response warnings field', async () => {
      const launchAgentScan = require('../lib/launchagent-scan');
      const laDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-la-'));
      const realDir = launchAgentScan.defaultLaunchAgentsDir;
      launchAgentScan.defaultLaunchAgentsDir = () => laDir;
      try {
        projects.createProject({ name: 'api-la-src', gitInit: false });
        const oldPath = store.projects.getByName('api-la-src').path;
        fs.writeFileSync(path.join(laDir, 'com.example.sync.plist'),
          `<plist version="1.0"><dict><key>Label</key><string>com.example.sync</string>`
          + `<key>WorkingDirectory</key><string>${oldPath}</string></dict></plist>\n`);

        const { status, data } = await request('PATCH', '/api/projects/api-la-src', { name: 'api-la-dst' }, asOperator());
        assert.equal(status, 200);
        assert.equal(data.name, 'api-la-dst');
        assert.equal(Array.isArray(data.warnings) && data.warnings.length, 1, 'exactly one warning on the wire');
        assert.match(data.warnings[0], /1 LaunchAgent still references the old path /);
        assert.match(data.warnings[0], /com\.example\.sync/);
      } finally {
        launchAgentScan.defaultLaunchAgentsDir = realDir;
        fs.rmSync(laDir, { recursive: true, force: true });
      }
    });

    // #103 chunk 2 — per-project silentPrime opt-in via PATCH
    it('persists silentPrime=true and surfaces it on the enriched response', async () => {
      const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
        silentPrime: true
      }, asOperator());
      assert.equal(status, 200);
      assert.equal(data.silentPrime, true);

      const { data: fetched } = await request('GET', '/api/projects/api-test-project', null, asOperator());
      assert.equal(fetched.silentPrime, true);
    });

    it('rejects silentPrime with non-boolean value', async () => {
      const { status, data } = await request('PATCH', '/api/projects/api-test-project', {
        silentPrime: 'yes'
      }, asOperator());
      assert.equal(status, 400);
      assert.ok(data.error.toLowerCase().includes('boolean'));
    });

    // #137 — PATCH must sync the hooks immediately, not defer to next launch.
    // The target is `.claude/settings.local.json`: the command is an absolute path to
    // this machine's install, which is valid nowhere else, so it must not land in the
    // shared, committable file (#1022).
    it('PATCH silentPrime=true writes SessionStart hook to .claude/settings.local.json on disk', async () => {
      // Use a dedicated project so we don't entangle with the existing api-test-project assertions
      await request('POST', '/api/projects', { name: 'sp-api-sync' }, asOperator());

      const { status } = await request('PATCH', '/api/projects/sp-api-sync', { silentPrime: true }, asOperator());
      assert.equal(status, 200);

      const claudeDir = path.join(projectsDir, 'sp-api-sync', '.claude');
      const settingsFile = path.join(claudeDir, 'settings.local.json');
      assert.equal(fs.existsSync(settingsFile), true, 'settings.local.json should be written by PATCH');
      assert.equal(fs.existsSync(path.join(claudeDir, 'settings.json')), false,
        'the shared, committable file must not receive a machine-absolute hook path (#1022)');
      const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.ok(settings.hooks && settings.hooks.SessionStart, 'SessionStart hook should be present');
      const cmd = settings.hooks.SessionStart[0].hooks[0].command;
      // Quoting is no longer asserted by shape here: a `/^"/` match is true of
      // `"$HOME/x"`, which still expands. `test/engines-hook-shell-safety.test.js`
      // proves the real property by running each emitted command through `/bin/sh`.
      assert.match(cmd, /\/data\/hooks\/sessionstart-prime-claude\.sh$/);
    });
  });

  describe('DELETE /api/projects/:name', () => {
    it('requires password when configured', async () => {
      // Set a password
      const config = store.config.load();
      config.deletePassword = projects.hashPassword('deleteme');
      store.config.save(config);

      const { status, data } = await request('DELETE', '/api/projects/api-test-project', {}, asOperator());
      assert.equal(status, 403);
      assert.equal(data.code, 'FORBIDDEN');
    });

    it('rejects incorrect password', async () => {
      const { status } = await request('DELETE', '/api/projects/api-test-project', {
        password: 'wrong'
      }, asOperator());
      assert.equal(status, 403);
    });

    it('deletes with correct password', async () => {
      // Create a project for deletion
      await request('POST', '/api/projects', { name: 'to-api-delete' }, asOperator());

      const { status, data } = await request('DELETE', '/api/projects/to-api-delete', {
        password: 'deleteme'
      }, asOperator());
      assert.equal(status, 200);
      assert.ok(data.ok);
      assert.equal(data.name, 'to-api-delete');
    });

    it('returns 404 for unknown project', async () => {
      // Clear password for simpler test
      const config = store.config.load();
      config.deletePassword = null;
      store.config.save(config);

      const { status } = await request('DELETE', '/api/projects/nonexistent', {}, asOperator());
      assert.equal(status, 404);
    });

    it('deletes without password for the operator when none is configured', async () => {
      await request('POST', '/api/projects', { name: 'no-pass-delete' }, asOperator());
      const { status, data } = await request('DELETE', '/api/projects/no-pass-delete', {}, asOperator());
      assert.equal(status, 200);
      assert.ok(data.ok);
    });
  });

  describe('each caller sees only the projects it owns (#1739)', () => {
    // Fields that describe a project's workspace. None may reach a caller that
    // does not own the project.
    const WORKSPACE_FIELDS = ['path', 'groups', 'git', 'ports', 'sessionHealth', 'stranded', 'evalAudit', 'actions', 'checkout'];
    let own;
    let other;
    let binding;

    before(async () => {
      await request('POST', '/api/projects', { name: 'view-own' }, asOperator());
      await request('POST', '/api/projects', { name: 'view-other' }, asOperator());
      own = store.projects.getByName('view-own');
      other = store.projects.getByName('view-other');
      binding = bindProject(own);
    });

    /**
     * Assert a row is the public projection and carries no workspace field.
     * @param {object} row - A project row from the API
     */
    function assertRestricted(row) {
      assert.equal(row.restricted, true, `${row.name} should be the public projection`);
      for (const field of WORKSPACE_FIELDS) {
        assert.equal(field in row, false, `${row.name} must not carry ${field}`);
      }
      assert.ok(row.engine === null || Object.keys(row.engine).every((k) => k === 'id' || k === 'name'),
        'the engine is named, not profiled');
    }

    it('an unbound caller gets every row as the public projection, and no projects directory', async () => {
      const { status, data } = await request('GET', '/api/projects');
      assert.equal(status, 200);
      assert.ok(data.projects.length >= 2);
      for (const row of data.projects) assertRestricted(row);
      const names = data.projects.map((p) => p.name);
      assert.ok(names.includes('view-own') && names.includes('view-other'), 'the roster itself stays readable');
      assert.equal(typeof data.scan.complete, 'boolean');
      assert.equal('dir' in data.scan, false);
      assert.equal('hint' in data.scan, false);
    });

    it('a bound project sees its own row whole and every other row restricted', async () => {
      const { status, data } = await request('GET', '/api/projects', null, binding.headers);
      assert.equal(status, 200);
      const mine = data.projects.find((p) => p.name === 'view-own');
      assert.equal(mine.path, own.path);
      assert.ok(Array.isArray(mine.groups));
      assert.equal('restricted' in mine, false);
      for (const row of data.projects.filter((p) => p.name !== 'view-own')) assertRestricted(row);
      assert.equal('dir' in data.scan, false, 'the projects directory is not one project\'s');
    });

    it('a binding whose project claim disagrees with its launch is treated as unbound', async () => {
      const headers = { ...binding.headers, 'x-tangleclaw-project-id': String(other.id) };
      const { data } = await request('GET', '/api/projects', null, headers);
      for (const row of data.projects) assertRestricted(row);
    });

    it('the operator sees every row whole', async () => {
      const { data } = await request('GET', '/api/projects', null, asOperator());
      const theirs = data.projects.find((p) => p.name === 'view-other');
      assert.equal(theirs.path, other.path);
      assert.equal('restricted' in theirs, false);
      assert.ok(data.scan.dir);
    });

    it('GET /api/projects/:name is shaped the same way', async () => {
      const unbound = await request('GET', '/api/projects/view-other');
      assert.equal(unbound.status, 200);
      assertRestricted(unbound.data);

      const foreign = await request('GET', '/api/projects/view-other', null, binding.headers);
      assertRestricted(foreign.data);

      const mine = await request('GET', '/api/projects/view-own', null, binding.headers);
      assert.equal(mine.data.path, own.path);
      // #1678: the checkout block rides the whole row only.
      assert.equal(typeof mine.data.checkout, 'object');
      assert.equal(mine.data.checkout.owner.project, 'view-own');
      assert.ok('upstream' in mine.data.checkout && 'vsUpstream' in mine.data.checkout);

      const operator = await request('GET', '/api/projects/view-other', null, asOperator());
      assert.equal(operator.data.checkout.owner.project, 'view-other');
    });
  });

  describe('deleting, archiving and unarchiving are the operator\'s (#1746)', () => {
    let binding;

    before(async () => {
      const config = store.config.load();
      config.deletePassword = null;
      store.config.save(config);
      await request('POST', '/api/projects', { name: 'op-only' }, asOperator());
      binding = bindProject(store.projects.getByName('op-only'));
    });

    // A caller with no binding is refused by the server's launch-binding floor
    // before any write reaches its route (#2233); the route's own answer is
    // for a caller it can name.
    for (const [label, headersFor, code] of [
      ['an unbound caller', () => ({}), 'LAUNCH_BINDING_REQUIRED'],
      ['the project itself', () => binding.headers, 'OPERATOR_ONLY']
    ]) {
      it(`refuses DELETE to ${label} when no password is set, and the project survives`, async () => {
        const { status, data } = await request('DELETE', '/api/projects/op-only', { deleteFiles: true }, headersFor());
        assert.equal(status, 403);
        assert.equal(data.code, code);
        assert.ok(store.projects.getByName('op-only'), 'the project must still exist');
        assert.ok(fs.existsSync(path.join(projectsDir, 'op-only')), 'and so must its directory');
      });

      it(`refuses archive and unarchive to ${label}`, async () => {
        for (const verb of ['archive', 'unarchive']) {
          const { status, data } = await request('POST', `/api/projects/op-only/${verb}`, {}, headersFor());
          assert.equal(status, 403, verb);
          assert.equal(data.code, code, verb);
        }
        assert.equal(store.projects.getByName('op-only').archived, false);
      });
    }

    it('refuses before any lookup, so a missing project reads the same as a present one', async () => {
      const { status, data } = await request('DELETE', '/api/projects/no-such-project', {});
      assert.equal(status, 403);
      assert.equal(data.code, 'LAUNCH_BINDING_REQUIRED');
      const known = await request('DELETE', '/api/projects/no-such-project', {}, binding.headers);
      assert.equal(known.status, 403);
      assert.equal(known.data.code, 'OPERATOR_ONLY');
    });

    it('lets the operator archive, unarchive and delete', async () => {
      // A project with no live session: archiving refuses one that has a session.
      await request('POST', '/api/projects', { name: 'op-lifecycle' }, asOperator());
      assert.equal((await request('POST', '/api/projects/op-lifecycle/archive', {}, asOperator())).status, 200);
      assert.equal(store.projects.list({ archived: true }).find((p) => p.name === 'op-lifecycle').archived, true);
      assert.equal((await request('POST', '/api/projects/op-lifecycle/unarchive', {}, asOperator())).status, 200);
      const { status } = await request('DELETE', '/api/projects/op-lifecycle', {}, asOperator());
      assert.equal(status, 200);
      assert.equal(store.projects.getByName('op-lifecycle'), null);
    });

    it('refuses to unarchive with 409 when the path is gone, and accepts a confirmFreshStart retry (#2401)', async () => {
      await request('POST', '/api/projects', { name: 'op-gone-xyz' }, asOperator());
      const project = store.projects.getByName('op-gone-xyz');
      await request('POST', '/api/projects/op-gone-xyz/archive', {}, asOperator());
      fs.rmSync(project.path, { recursive: true, force: true });

      const refused = await request('POST', '/api/projects/op-gone-xyz/unarchive', {}, asOperator());
      assert.equal(refused.status, 409);
      assert.equal(refused.data.code, 'PROJECT_PATH_MISSING');
      assert.equal(store.projects.list({ archived: true }).find((p) => p.name === 'op-gone-xyz').archived, true,
        'must still be archived -- the refusal must not have unarchived it anyway');

      const confirmed = await request('POST', '/api/projects/op-gone-xyz/unarchive',
        { confirmFreshStart: true }, asOperator());
      assert.equal(confirmed.status, 200);
      assert.ok(store.projects.getByName('op-gone-xyz'), 'now unarchived');
    });
  });

  describe('the other project write routes answer only the callers they should (#1752)', () => {
    let a;
    let b;

    before(async () => {
      await request('POST', '/api/projects', { name: 'gate-a', tags: ['orig'] }, asOperator());
      await request('POST', '/api/projects', { name: 'gate-b', tags: ['orig'] }, asOperator());
      a = bindProject(store.projects.getByName('gate-a'));
      b = bindProject(store.projects.getByName('gate-b'));
    });

    describe('operator-only routes', () => {
      const OPERATOR_ONLY_ROUTES = [
        ['create', 'POST', '/api/projects', { name: 'gate-created' }],
        ['attach', 'POST', '/api/projects/attach', { name: 'gate-attach-dir' }],
        ['import', 'POST', '/api/projects/import', { names: ['gate-attach-dir'] }],
        ['repair-orphan-hooks', 'POST', '/api/projects/repair-orphan-hooks', { project: 'gate-a' }],
        ['migrate-to-plugin', 'POST', '/api/projects/gate-a/migrate-to-plugin', {}]
      ];

      before(() => {
        fs.mkdirSync(path.join(projectsDir, 'gate-attach-dir'), { recursive: true });
      });

      for (const [label, method, urlPath, body] of OPERATOR_ONLY_ROUTES) {
        it(`${label} refuses an unbound caller at the floor and a bound project with OPERATOR_ONLY`, async () => {
          for (const [headers, code] of [[{}, 'LAUNCH_BINDING_REQUIRED'], [a.headers, 'OPERATOR_ONLY']]) {
            const { status, data } = await request(method, urlPath, body, headers);
            assert.equal(status, 403, label);
            assert.equal(data.code, code, label);
          }
        });
      }

      it('a refused create and attach register nothing', () => {
        assert.equal(store.projects.getByName('gate-created'), null);
        assert.equal(store.projects.getByName('gate-attach-dir'), null);
        assert.equal(fs.existsSync(path.join(projectsDir, 'gate-created')), false);
      });

      it('the operator can still attach', async () => {
        const { status } = await request('POST', '/api/projects/attach', { name: 'gate-attach-dir' }, asOperator());
        assert.equal(status, 201);
      });
    });

    describe('PATCH /api/projects/:name', () => {
      it('lets a project change its own settings', async () => {
        const { status, data } = await request('PATCH', '/api/projects/gate-a', { tags: ['mine'] }, a.headers);
        assert.equal(status, 200);
        assert.deepEqual(data.tags, ['mine']);
      });

      it('refuses a project changing another project, and leaves it unchanged', async () => {
        const { status, data } = await request('PATCH', '/api/projects/gate-b', { tags: ['theirs'] }, a.headers);
        assert.equal(status, 403);
        assert.equal(data.code, 'OTHER_PROJECT');
        assert.deepEqual(store.projects.getByName('gate-b').tags, ['orig']);
      });

      it('refuses an unbound caller before any lookup', async () => {
        for (const name of ['gate-b', 'no-such-project']) {
          const { status, data } = await request('PATCH', `/api/projects/${name}`, { tags: ['x'] });
          assert.equal(status, 403, name);
          assert.equal(data.code, 'LAUNCH_BINDING_REQUIRED', name);
        }
      });

      it('answers 404 to a bound project naming a project that does not exist', async () => {
        const { status } = await request('PATCH', '/api/projects/no-such-project', { tags: ['x'] }, a.headers);
        assert.equal(status, 404);
      });

      it('refuses a project renaming itself: a rename is the operator\'s', async () => {
        const { status, data } = await request('PATCH', '/api/projects/gate-a', { name: 'gate-a-renamed' }, a.headers);
        assert.equal(status, 403);
        assert.equal(data.code, 'OPERATOR_ONLY');
        assert.ok(store.projects.getByName('gate-a'), 'the project keeps its name');
      });

      it('sending the project\'s own current name is not a rename', async () => {
        const { status } = await request('PATCH', '/api/projects/gate-a', { name: 'gate-a', tags: ['same'] }, a.headers);
        assert.equal(status, 200);
      });

      // #2037: decisionAuthorityPolicy is project-owned (every authority
      // class answers through the Operator alone regardless of this value —
      // see lib/decision-routing.js's module docstring), so only its shape
      // is validated, not who may set it.
      it('refuses a malformed decisionAuthorityPolicy value even from the operator', async () => {
        const { status } = await request('PATCH', '/api/projects/gate-a', { decisionAuthorityPolicy: 'king' }, asOperator());
        assert.equal(status, 400);
      });

      it('lets a project set its own decisionAuthorityPolicy', async () => {
        const { status } = await request('PATCH', '/api/projects/gate-a', { decisionAuthorityPolicy: 'architect' }, a.headers);
        assert.equal(status, 200);
        assert.equal(store.projectConfig.load(store.projects.getByName('gate-a').path).decisionAuthorityPolicy, 'architect');
      });

      // #1937, Architect ruling: the recovery mode decides whether a session may
      // clear its own launch gate, so a session choosing it would be loosening
      // its own gate. Presence of the field is what is refused, not a change of
      // value, and the WHOLE request is refused before anything is written.
      describe('the recovery mode is the operator\'s (#1937)', () => {
        let signedIn;
        let loginWas;
        // Choosing the mode needs the operator signed in (#2378): this suite
        // turns the login on, and the operator here is a signed-in session.
        const asOperator = () => signedIn;

        before(async () => {
          const config = store.config.load();
          loginWas = { authEnabled: config.authEnabled, basicAuthUser: config.basicAuthUser, basicAuthHash: config.basicAuthHash };
          store.config.save({ ...config, authEnabled: true, basicAuthUser: null, basicAuthHash: null });
          signedIn = await signInOperator(server);
        });

        after(() => {
          store.config.save({ ...store.config.load(), ...loginWas });
        });

        /**
         * The project's stored launch settings, read from its config file.
         * @param {string} name - Project name
         * @returns {object} The `launchSequence` block, or `{}`
         */
        const launchSettings = (name) => {
          const row = store.projects.getByName(name);
          return store.projectConfig.load(row.path).launchSequence || {};
        };

        it('refuses a project setting its own recovery mode, and writes nothing else in the request', async () => {
          const before = store.projects.getByName('gate-a').tags;
          const { status, data } = await request('PATCH', '/api/projects/gate-a',
            { tags: ['smuggled'], launchSequence: { recoveryMode: 'advisory' } }, a.headers);
          assert.equal(status, 403);
          assert.equal(data.code, 'OPERATOR_ONLY');
          assert.notEqual(launchSettings('gate-a').recoveryMode, 'advisory');
          assert.deepEqual(store.projects.getByName('gate-a').tags, before, 'the rest of a refused request is not applied');
        });

        it('refuses it even when the value is the one already stored', async () => {
          for (const recoveryMode of ['operator', null]) {
            const { status, data } = await request('PATCH', '/api/projects/gate-a',
              { launchSequence: { recoveryMode } }, a.headers);
            assert.equal(status, 403, JSON.stringify(recoveryMode));
            assert.equal(data.code, 'OPERATOR_ONLY');
          }
        });

        it('refuses an unbound caller at the floor, as a rename is', async () => {
          const { status, data } = await request('PATCH', '/api/projects/gate-a', { launchSequence: { recoveryMode: 'advisory' } });
          assert.equal(status, 403);
          assert.equal(data.code, 'LAUNCH_BINDING_REQUIRED');
        });

        it('still lets a project change its other launch settings', async () => {
          const { status } = await request('PATCH', '/api/projects/gate-a',
            { launchSequence: { unreadyWindowMinutes: 20 } }, a.headers);
          assert.equal(status, 200);
          assert.equal(launchSettings('gate-a').unreadyWindowMinutes, 20);
        });

        it('lets the operator choose it, and keeps the project\'s other launch settings', async () => {
          // Sets the other setting itself, so the merge it asserts does not
          // rest on what an earlier test happened to leave behind.
          const seeded = await request('PATCH', '/api/projects/gate-a',
            { launchSequence: { unreadyWindowMinutes: 25 } }, asOperator());
          assert.equal(seeded.status, 200);
          const { status } = await request('PATCH', '/api/projects/gate-a',
            { launchSequence: { recoveryMode: 'advisory' } }, asOperator());
          assert.equal(status, 200);
          assert.equal(launchSettings('gate-a').recoveryMode, 'advisory');
          assert.equal(launchSettings('gate-a').unreadyWindowMinutes, 25, 'PATCH merges the launch block');
          const back = await request('PATCH', '/api/projects/gate-a', { launchSequence: { recoveryMode: 'operator' } }, asOperator());
          assert.equal(back.status, 200);
          assert.equal(launchSettings('gate-a').recoveryMode, 'operator');
        });

        it('records the operator\'s decision in the store, with the proof it was taken on, and answers with it', async () => {
          const id = store.projects.getByName('gate-a').id;
          const pin = await request('PATCH', '/api/projects/gate-a', { launchSequence: { recoveryMode: 'operator' } }, asOperator());
          assert.equal(pin.status, 200);
          assert.equal(pin.data.recoveryMode.mode, 'operator');
          assert.equal(pin.data.recoveryMode.pinnedMode, 'operator');
          // A signed-in operator decided it, and the record says so (#2244).
          assert.equal(pin.data.recoveryMode.decidedBy, 'operator-verified');
          assert.equal(pin.data.recoveryMode.fileWritten, true);
          assert.equal(store.projectRecoveryState.get(id).pinnedMode, 'operator');
          const lift = await request('PATCH', '/api/projects/gate-a', { launchSequence: { recoveryMode: 'advisory' } }, asOperator());
          assert.equal(lift.data.recoveryMode.pinnedMode, null);
          const row = store.projectRecoveryState.get(id);
          assert.equal(row.pinnedMode, null);
          assert.ok(row.pinnedAt, 'choosing advisory is recorded as a decision');
          assert.equal(row.pinnedBy, 'operator-verified');
        });

        it('refuses the dashboard\'s request on an install with no login, and records no decision (#2378)', async () => {
          const id = store.projects.getByName('gate-b').id;
          store.config.save({ ...store.config.load(), authEnabled: false });
          let answer;
          try {
            answer = await request('PATCH', '/api/projects/gate-b', { launchSequence: { recoveryMode: 'operator' } }, operatorHeaders(server));
          } finally {
            store.config.save({ ...store.config.load(), authEnabled: true });
          }
          assert.equal(answer.status, 403);
          assert.equal(answer.data.code, 'LOGIN_GATE_REQUIRED');
          assert.equal(store.projectRecoveryState.get(id), null);
        });

        it('a refused session request records no decision', async () => {
          const id = store.projects.getByName('gate-b').id;
          const { status } = await request('PATCH', '/api/projects/gate-b', { launchSequence: { recoveryMode: 'operator' } }, a.headers);
          assert.equal(status, 403);
          assert.equal(store.projectRecoveryState.get(id), null);
        });

        it('a request that names no recovery mode carries no recoveryMode in its answer', async () => {
          const { status, data } = await request('PATCH', '/api/projects/gate-a', { tags: ['plain'] }, asOperator());
          assert.equal(status, 200);
          assert.equal(data.recoveryMode, undefined);
        });

        it('answers 500 and applies nothing when the decision cannot be saved', async () => {
          const before = store.projects.getByName('gate-a').tags;
          const real = store.projectRecoveryState.recordDecision;
          store.projectRecoveryState.recordDecision = () => { throw new Error('injected store failure'); };
          let answer;
          try {
            answer = await request('PATCH', '/api/projects/gate-a',
              { tags: ['half'], launchSequence: { recoveryMode: 'operator' } }, asOperator());
          } finally {
            store.projectRecoveryState.recordDecision = real;
          }
          assert.equal(answer.status, 500);
          assert.equal(answer.data.code, 'RECOVERY_DECISION_NOT_SAVED');
          assert.match(answer.data.error, /Nothing in this request was applied/);
          assert.deepEqual(store.projects.getByName('gate-a').tags, before);
          assert.equal(launchSettings('gate-a').recoveryMode, 'advisory', 'the file was not touched');
        });

        it('says the decision was saved when a later write in the same request throws', async () => {
          const id = store.projects.getByName('gate-a').id;
          await request('PATCH', '/api/projects/gate-a', { launchSequence: { recoveryMode: 'advisory' } }, asOperator());
          const real = store.projectConfig.save;
          // The first file write of this request is `wrapSections`, after the
          // store has taken the decision.
          store.projectConfig.save = () => { throw new Error('injected later failure'); };
          let answer;
          try {
            answer = await request('PATCH', '/api/projects/gate-a',
              { wrapSections: null, launchSequence: { recoveryMode: 'operator' } }, asOperator());
          } finally {
            store.projectConfig.save = real;
          }
          assert.equal(answer.status, 500);
          assert.equal(answer.data.code, 'RECOVERY_DECISION_SAVED_UPDATE_FAILED');
          assert.match(answer.data.error, /The recovery mode itself was saved as operator before this failed/);
          assert.equal(answer.data.recoveryMode.mode, 'operator');
          assert.equal(answer.data.recoveryMode.pinnedMode, 'operator');
          assert.equal(store.projectRecoveryState.get(id).pinnedMode, 'operator', 'and it was');
        });

        // PRR-B R1 finding (#1289 x #1937 interaction): a mid-apply reload of
        // `project.json` can fail AFTER the recovery decision already reached
        // the store — `_applyProjectUpdates` reloads via `loadConfigForWrite`
        // more than once. That must answer the SAME way any other post-decision
        // failure does (500 `RECOVERY_DECISION_SAVED_UPDATE_FAILED`, carrying
        // `recoveryMode`), never the bare 409 `PROJECT_CONFIG_UNREADABLE` a
        // config failure gets when no decision is in play — losing
        // `recoveryMode` from the response would read as "nothing happened"
        // when the mode was, in fact, saved and applies from the next launch.
        it('says the decision was saved when project.json becomes unreadable on a later reload in the same request', async () => {
          const id = store.projects.getByName('gate-a').id;
          await request('PATCH', '/api/projects/gate-a', { launchSequence: { recoveryMode: 'advisory' } }, asOperator());
          const real = store.projectConfig.load;
          let calls = 0;
          // Call 1 is `updateProject`'s up-front `loadConfigForWrite` — must
          // succeed, or the decision is never reached at all. Every call
          // after that simulates the file going unreadable mid-apply.
          store.projectConfig.load = (projPath, opts = {}) => {
            calls += 1;
            if (calls === 1) return real(projPath, opts);
            if (typeof opts.onError === 'function') {
              opts.onError(new Error('injected unreadable config'), projPath);
            }
            return store.DEFAULT_PROJECT_CONFIG;
          };
          let answer;
          try {
            answer = await request('PATCH', '/api/projects/gate-a',
              { launchSequence: { recoveryMode: 'operator' } }, asOperator());
          } finally {
            store.projectConfig.load = real;
          }
          assert.equal(answer.status, 500);
          assert.equal(answer.data.code, 'RECOVERY_DECISION_SAVED_UPDATE_FAILED');
          assert.match(answer.data.error, /The recovery mode itself was saved as operator before this failed/);
          assert.equal(answer.data.recoveryMode.mode, 'operator');
          assert.equal(answer.data.recoveryMode.pinnedMode, 'operator');
          assert.equal(store.projectRecoveryState.get(id).pinnedMode, 'operator', 'and it was');
        });

        /**
         * A project with no session, so a rename of it reaches the move
         * itself. `gate-a` has a live binding, and its rename is refused in
         * validation before anything is written.
         * @param {string} name - Project and directory name
         * @returns {object} The project record
         */
        const idleProject = (name) => {
          const dir = path.join(projectsDir, name);
          fs.mkdirSync(dir, { recursive: true });
          return store.projects.create({ name, path: dir, engine: 'claude' });
        };

        it('says the decision was saved when a rename in the same request will not move', async () => {
          const project = idleProject('gate-rename-decided');
          const realRename = fs.renameSync;
          fs.renameSync = () => { throw new Error('injected rename failure'); };
          let answer;
          try {
            answer = await request('PATCH', '/api/projects/gate-rename-decided',
              { name: 'gate-rename-decided-moved', launchSequence: { recoveryMode: 'operator' } }, asOperator());
          } finally {
            fs.renameSync = realRename;
          }
          assert.equal(answer.status, 400);
          assert.equal(answer.data.code, 'RECOVERY_DECISION_SAVED_UPDATE_FAILED');
          assert.match(answer.data.error, /Failed to rename directory: injected rename failure\. The recovery mode itself was saved as operator/);
          assert.equal(answer.data.recoveryMode.mode, 'operator');
          assert.equal(answer.data.recoveryMode.pinnedMode, 'operator');
          assert.ok(store.projects.getByName('gate-rename-decided'), 'the project keeps its name');
          assert.equal(store.projectRecoveryState.get(project.id).pinnedMode, 'operator', 'and the pin was set');
        });

        it('a failed rename with no recovery mode in the request answers as it always did', async () => {
          idleProject('gate-rename-plain');
          const realRename = fs.renameSync;
          fs.renameSync = () => { throw new Error('injected rename failure'); };
          let answer;
          try {
            answer = await request('PATCH', '/api/projects/gate-rename-plain', { name: 'gate-rename-plain-moved' }, asOperator());
          } finally {
            fs.renameSync = realRename;
          }
          assert.equal(answer.status, 400);
          assert.equal(answer.data.code, 'BAD_REQUEST');
          assert.equal(answer.data.error, 'Failed to rename directory: injected rename failure', 'the move itself was reached');
          assert.equal(answer.data.recoveryMode, undefined);
        });

        it('answers 200 with a named warning when the decision is saved and the file is not', async () => {
          const id = store.projects.getByName('gate-a').id;
          const real = store.projectConfig.save;
          store.projectConfig.save = () => { throw new Error('injected file failure'); };
          let answer;
          try {
            answer = await request('PATCH', '/api/projects/gate-a', { launchSequence: { recoveryMode: 'operator' } }, asOperator());
          } finally {
            store.projectConfig.save = real;
          }
          assert.equal(answer.status, 200);
          assert.equal(answer.data.recoveryMode.fileWritten, false);
          assert.ok(answer.data.warnings.some((w) => w.startsWith('RECOVERY_FILE_NOT_WRITTEN')));
          assert.equal(store.projectRecoveryState.get(id).pinnedMode, 'operator', 'the pin is saved');
          assert.equal(launchSettings('gate-a').recoveryMode, 'advisory', 'the file still shows the old value');
          const seen = await request('GET', `/api/launch-sequences?projectId=${id}`, null, asOperator());
          assert.equal(seen.data.projectRecoveryMode, 'operator', 'the store decides');
          assert.equal(seen.data.projectRecoverySource, 'pinned');
          assert.match(seen.data.projectRecoveryDiscrepancy, /the pin decides/);
          const mended = await request('PATCH', '/api/projects/gate-a', { launchSequence: { recoveryMode: 'operator' } }, asOperator());
          assert.equal(mended.data.recoveryMode.fileWritten, true);
          const after = await request('GET', `/api/launch-sequences?projectId=${id}`, null, asOperator());
          assert.equal(after.data.projectRecoveryDiscrepancy, null, 'a later save that writes the file ends the report');
        });
      });
    });

    describe('actions and stranded wraps', () => {
      const OWN_PROJECT_ROUTES = [
        ['actions', (name) => `/api/projects/${name}/actions/invoke-critic`, {}],
        ['stranded-wraps check', (name) => `/api/projects/${name}/stranded-wraps/check`, {}],
        ['stranded-wraps ack', (name) => `/api/projects/${name}/stranded-wraps/ack`, { branch: 'wrap/x', headSha: 'abc' }],
        ['stranded-wraps open-pr', (name) => `/api/projects/${name}/stranded-wraps/open-pr`, { branch: 'wrap/x', headSha: 'abc', confirm: true }]
      ];

      for (const [label, urlFor, body] of OWN_PROJECT_ROUTES) {
        it(`${label} refuses another project with OTHER_PROJECT and an unbound caller at the floor`, async () => {
          const other = await request('POST', urlFor('gate-b'), body, a.headers);
          assert.equal(other.status, 403, label);
          assert.equal(other.data.code, 'OTHER_PROJECT', label);
          const unbound = await request('POST', urlFor('gate-b'), body);
          assert.equal(unbound.status, 403, label);
          assert.equal(unbound.data.code, 'LAUNCH_BINDING_REQUIRED', label);
        });
      }

      it('lets a project run its own stranded-wrap check and open-pr: the handler is reached', async () => {
        // The handlers talk to GitHub; stand them in, so what is under test is the gate.
        const checked = mock.method(strandedCheck, 'check', async () => ({ state: 'ok' }));
        const opened = mock.method(strandedCheck, 'openPr', async () => ({ ok: true, prUrl: 'https://example.invalid/pr/1', item: null }));
        try {
          const check = await request('POST', '/api/projects/gate-b/stranded-wraps/check', {}, b.headers);
          assert.equal(check.status, 200);
          assert.equal(checked.mock.calls.length, 1);
          assert.equal(checked.mock.calls[0].arguments[0].name, 'gate-b');
          const pr = await request('POST', '/api/projects/gate-b/stranded-wraps/open-pr',
            { branch: 'wrap/x', headSha: 'abc', confirm: true }, b.headers);
          assert.equal(pr.status, 201);
          assert.equal(opened.mock.calls.length, 1);
        } finally {
          checked.mock.restore();
          opened.mock.restore();
        }
      });

      it('lets a project reach its own actions and stranded wraps past the gate', async () => {
        // Past the gate the handlers answer for themselves: this project is not
        // plugin-governed, and it has no stranded wrap by that name.
        const action = await request('POST', '/api/projects/gate-b/actions/invoke-critic', {}, b.headers);
        assert.equal(action.status, 404);
        assert.equal(action.data.code, 'NOT_FOUND');
        const ack = await request('POST', '/api/projects/gate-b/stranded-wraps/ack', { branch: 'wrap/x', headSha: 'abc' }, b.headers);
        assert.notEqual(ack.status, 403);
      });
    });

    describe('the Project Master changes no project through the API absent an explicit grant, whatever its access level', () => {
      const MASTER_ID = 'api-projects-master-launch';
      let live;

      before(() => {
        live = mock.method(master, 'liveMasterLaunchId', () => ({ launchId: MASTER_ID, answered: true, cause: null }));
      });

      after(() => live.mock.restore());

      /**
       * Master headers carrying a REAL bearer token for the current config,
       * so every refusal in this describe block is actually about the
       * #3697 capability/access-level in question — never a bare
       * MASTER_API_TOKEN_DISABLED masking it because no token was ever
       * minted at all.
       * @returns {Record<string, string>}
       */
      function masterHeadersWithToken() {
        const config = store.config.load();
        // Break the reference before mutating: `load()` can hand back the
        // literal shared `DEFAULT_CONFIG.master` object when the saved file
        // has no `master` key of its own, and mutating that in place would
        // corrupt every other test's defaults for the rest of this process.
        config.master = (config.master && typeof config.master === 'object') ? { ...config.master } : {};
        config.master.apiTokenEnabled = true;
        masterAuthority.ensureApiTokenWhenEnabled(config);
        store.config.save(config);
        // #3697 requires the generation header on every fleet-provisioning
        // call, not optional — sent here with the CURRENT live generation
        // so these tests reach the refusal they are actually about
        // (PROJECT_READ_ONLY / OPERATOR_ONLY / FLEET_PROVISIONING_DISABLED),
        // rather than being preempted by AUTHORITY_GENERATION_REQUIRED.
        const generation = masterAuthority.getAuthorityState(config).generation;
        return {
          'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': MASTER_ID,
          Authorization: `Bearer ${config.master.apiToken}`,
          [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: String(generation)
        };
      }

      it('an own-project route refuses it with PROJECT_READ_ONLY and points at #966', async () => {
        // silentPrime, unlike tags/engine/medusaEnabled/defaultLaunchMode, is
        // NOT in #3697's MASTER_PROVISIONING_PATCH_ALLOWLIST — chosen so this
        // test keeps exercising the plain, untouched own-project boundary.
        const { status, data } = await request('PATCH', '/api/projects/gate-b', { silentPrime: true }, masterHeadersWithToken());
        assert.equal(status, 403);
        assert.equal(data.code, 'PROJECT_READ_ONLY');
        assert.match(data.error, /#966/);
        assert.deepEqual(store.projects.getByName('gate-b').tags, ['orig']);
      });

      // #3697 — a safe PATCH field IS in the additive allowlist, but with no
      // explicit Operator grant (fleetProvisioningEnabled defaults false) the
      // Master is still refused — just with the specific reason named, not
      // the generic own-project refusal above.
      it('a safe-field PATCH is refused with FLEET_PROVISIONING_DISABLED, not PROJECT_READ_ONLY, absent the grant', async () => {
        const { status, data } = await request('PATCH', '/api/projects/gate-b', { tags: ['master'] }, masterHeadersWithToken());
        assert.equal(status, 403);
        assert.equal(data.code, 'FLEET_PROVISIONING_DISABLED');
        assert.deepEqual(store.projects.getByName('gate-b').tags, ['orig']);
      });

      it('a plain operator-only route (no #3697 carve-out at all) refuses it with OPERATOR_ONLY', async () => {
        const { status, data } = await request('POST', '/api/projects/gate-b/migrate-to-plugin', {}, masterHeadersWithToken());
        assert.equal(status, 403);
        assert.equal(data.code, 'OPERATOR_ONLY');
      });

      // #3697 — the additive fleet-provisioning routes: with no explicit grant
      // they are STILL refused, same 403, but naming the specific reason.
      it('the additive #3697 routes are refused with FLEET_PROVISIONING_DISABLED, not OPERATOR_ONLY, absent the grant', async () => {
        const { status, data } = await request('POST', '/api/projects', { name: 'gate-by-master' }, masterHeadersWithToken());
        assert.equal(status, 403);
        assert.equal(data.code, 'FLEET_PROVISIONING_DISABLED');
        assert.equal(store.projects.getByName('gate-by-master'), null);
      });

      // The access level governs the Master's FILE writes (its guard: read-only
      // denies, suggest asks, write allows — test/master.test.js). It grants no
      // API authority at any tier on its own (ADR 0008, #966) — only the
      // SEPARATE, explicit fleetProvisioningEnabled toggle does (#3697) — and
      // refusing an API call must not touch the stored level either.
      for (const level of ['read-only', 'suggest', 'write']) {
        it(`at access level ${level}, every project API mutation is refused (absent the #3697 grant) and the stored level is unchanged`, async () => {
          const config = store.config.load();
          const previous = config.master;
          config.master = { ...(previous || {}), accessLevel: level };
          store.config.save(config);
          const MASTER = masterHeadersWithToken();
          try {
            const own = [
              ['PATCH', '/api/projects/gate-b', { silentPrime: true }],
              ['POST', '/api/projects/gate-b/actions/invoke-critic', {}],
              ['POST', '/api/projects/gate-b/stranded-wraps/check', {}],
              ['POST', '/api/projects/gate-b/stranded-wraps/ack', { branch: 'wrap/x', headSha: 'abc' }],
              ['POST', '/api/projects/gate-b/stranded-wraps/open-pr', { branch: 'wrap/x', headSha: 'abc', confirm: true }]
            ];
            for (const [method, urlPath, body] of own) {
              const { status, data } = await request(method, urlPath, body, MASTER);
              assert.equal(status, 403, `${level} ${method} ${urlPath}`);
              assert.equal(data.code, 'PROJECT_READ_ONLY', `${level} ${method} ${urlPath}`);
            }
            const operatorOnly = [
              ['POST', '/api/projects/attach', { name: 'gate-attach-dir' }],
              ['POST', '/api/projects/repair-orphan-hooks', {}],
              ['POST', '/api/projects/gate-b/migrate-to-plugin', {}],
              ['PATCH', '/api/projects/gate-b', { name: 'gate-b-renamed' }]
            ];
            for (const [method, urlPath, body] of operatorOnly) {
              const { status, data } = await request(method, urlPath, body, MASTER);
              assert.equal(status, 403, `${level} ${method} ${urlPath}`);
              assert.equal(data.code, 'OPERATOR_ONLY', `${level} ${method} ${urlPath}`);
            }
            // #3697 — additive fleet-provisioning routes: refused the same way
            // at every access level (the lifecycle accessLevel grants this
            // capability nothing — only the separate toggle does), but with
            // the specific reason named rather than a generic operator-only.
            const fleetProvisioningGated = [
              ['POST', '/api/projects', { name: `gate-master-${level}` }],
              ['POST', '/api/projects/import', { names: ['gate-attach-dir'] }],
              ['POST', '/api/projects/gate-b/archive', {}],
              ['DELETE', '/api/projects/gate-b', {}]
            ];
            for (const [method, urlPath, body] of fleetProvisioningGated) {
              const { status, data } = await request(method, urlPath, body, MASTER);
              assert.equal(status, 403, `${level} ${method} ${urlPath}`);
              assert.equal(data.code, 'FLEET_PROVISIONING_DISABLED', `${level} ${method} ${urlPath}`);
            }
            const after = store.projects.getByName('gate-b');
            assert.ok(after, 'the project still exists under its name');
            assert.deepEqual(after.tags, ['orig']);
            assert.equal(after.archived, false);
            assert.equal(store.projects.getByName(`gate-master-${level}`), null);
            assert.equal(store.config.load().master.accessLevel, level, 'the stored access level is unchanged');
          } finally {
            const restore = store.config.load();
            restore.master = previous;
            store.config.save(restore);
          }
        });
      }
    });

    describe('a dashboard on plain http with the gate stood down (#1753)', () => {
      const LABEL = { 'X-TangleClaw-Client': 'dashboard' };

      it('its reads, which carry only the dashboard label, get the operator\'s rows', async () => {
        const { status, data } = await request('GET', '/api/projects', null, LABEL);
        assert.equal(status, 200);
        const row = data.projects.find((p) => p.name === 'gate-b');
        assert.equal(row.path, path.join(projectsDir, 'gate-b'));
      });

      it('without the label the same read is the public view', async () => {
        const { data } = await request('GET', '/api/projects');
        const row = data.projects.find((p) => p.name === 'gate-b');
        assert.equal(row.path, undefined);
      });
    });
  });

  describe('GET /api/projects — a directory that never answers must not wedge the server (#883)', () => {
    const dirScanner = require('../lib/dir-scanner');
    const fsp = require('node:fs').promises;
    const { execFileSync } = require('node:child_process');

    it('survives more hung scans than the threadpool has threads', async () => {
      // THE WHOLE POINT, asserted through the real route rather than at the unit
      // level. Before #883 this route answered every request on time and lost a
      // libuv threadpool thread each time — four of them and the server could no
      // longer touch the filesystem AT ALL, on any path, while /api/health kept
      // returning 200. Every earlier test and every VRF row used a fresh process,
      // which is exactly how that survived six Critic rounds and 5,700 tests.
      //
      // The hang is produced by a fixture child blocking on a reader-less FIFO —
      // a real blocked syscall holding a real pool thread. A real `readdir` hang
      // needs TCC and cannot be reproduced on a CI runner (a FIFO answers
      // `readdir` with ENOTDIR in 0ms), so what this proves is the property that
      // matters here: hung scans, however induced, no longer cost THIS process
      // anything.
      const fifoDir = fs.mkdtempSync(path.join(tmpDir, 'fifo-'));
      const hungScanner = dirScanner.createScanner({
        childPath: path.join(__dirname, '_dir-scanner-hang-child.js'),
        timeoutMs: 300,
        exitGraceMs: 0
      });

      const poolSize = Number(process.env.UV_THREADPOOL_SIZE) || 4;
      const attempts = poolSize + 1;
      const real = dirScanner.request;
      let n = 0;
      dirScanner.request = () => {
        const fifo = path.join(fifoDir, `pipe-${n++}`);
        execFileSync('mkfifo', [fifo]);
        return hungScanner.request('hang', { fifo });
      };

      try {
        for (let i = 0; i < attempts; i++) {
          const before = n;
          const { status, data } = await request('GET', '/api/projects');
          // Degraded, not failed: registered projects come from SQLite and are
          // unaffected, so the dashboard still renders.
          assert.equal(status, 200, `request ${i + 1} of ${attempts} must still be answered`);
          assert.ok(Array.isArray(data.projects), 'must answer with a list, not an error');
          // Checked per request rather than as one total at the end. The route
          // used to make exactly one scanner call, so a total of `attempts` said
          // "every request reached the fixture"; since #884 it makes one per
          // registered project as well, and a total would silently pass if one
          // request bypassed the scanner while another made two. Asserting the
          // count MOVED on every iteration is what the total was standing in for.
          assert.ok(n > before,
            `request ${i + 1} of ${attempts} must actually have reached the scanner`);
        }

        // The assertion #883 is about, and the reason it is RACED rather than
        // awaited: with the pool destroyed this readdir never resolves at all, so
        // awaiting it would hang the suite instead of failing it. Timers do not
        // use the threadpool, which is what makes the stuck case observable.
        // Verified by mutation — putting the hang back in this process makes this
        // line report, where a bare await simply never returned.
        const started = Date.now();
        const outcome = await Promise.race([
          fsp.readdir(tmpDir).then(() => 'ok', () => 'ok'),
          new Promise((resolve) => setTimeout(() => resolve('stuck'), 2000))
        ]);
        assert.equal(outcome, 'ok',
          `the server's own filesystem must still work after ${attempts} hung scans — `
          + 'an ordinary readdir on an unrelated path never completed, which is #883 exactly');
        assert.ok(Date.now() - started < 2000, 'and it must be prompt, not merely eventual');

        // And the route is genuinely healthy again, not merely returning cached
        // work: a normal request still answers once the scanner is restored.
        dirScanner.request = real;
        const { status } = await request('GET', '/api/projects');
        assert.equal(status, 200);
      } finally {
        dirScanner.request = real;
        await hungScanner.shutdown();
      }
    });
  });

  describe('GET /api/projects — a slow scan must not delay the switchboard (#2557)', () => {
    const dirScanner = require('../lib/dir-scanner');
    const { monitorEventLoopDelay } = require('node:perf_hooks');

    // Generous on purpose: a CI runner under load answers a local GET in tens of
    // milliseconds, while work that blocks the loop costs the whole of what it
    // blocks for, once per project on this route.
    const FAST_ROUTE_BOUND_MS = 500;
    // How slow each directory read is made. On a real fleet the reads take
    // seconds in all; several of these keep the projects request in flight long
    // enough for the switchboard to be asked many times while it runs.
    const SCAN_READ_MS = 200;
    const PROJECT_COUNT = 4;

    it('keeps answering switchboard reads promptly for the whole of a slow project scan', async () => {
      const names = [];
      for (let i = 0; i < PROJECT_COUNT; i++) {
        const name = `slow-scan-2557-${i}`;
        const dir = path.join(projectsDir, name);
        fs.mkdirSync(dir, { recursive: true });
        store.projects.create({ name, path: dir, engine: 'claude' });
        names.push(name);
      }

      // Every scanner read is slow but asynchronous, as the real child is: the
      // route spends the whole request awaiting reads one project at a time, so
      // work on that path that blocked the loop for as long as the bound below
      // would land between two of the switchboard reads and show up as one of
      // them stalling. Shorter blocking passes; the bound is what CI tolerates.
      const real = dirScanner.request;
      let reads = 0;
      dirScanner.request = (op, payload, opts) => {
        reads++;
        return new Promise((resolve) => setTimeout(resolve, SCAN_READ_MS))
          .then(() => real(op, payload, opts));
      };

      const lag = monitorEventLoopDelay({ resolution: 10 });
      lag.enable();
      try {
        let projectsSettled = false;
        const slow = request('GET', '/api/projects').then((r) => { projectsSettled = true; return r; });

        const timings = [];
        while (!projectsSettled) {
          const started = Date.now();
          const fast = await request('GET', `/api/sessions/${names[0]}/medusa/messages`);
          timings.push(Date.now() - started);
          assert.equal(fast.status, 200, 'every switchboard read must be answered');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        lag.disable();

        const { status, data } = await slow;
        assert.equal(status, 200);
        for (const name of names) {
          assert.ok(data.projects.some((p) => p.name === name), `${name} must be listed once the scan answers`);
        }
        // The overlap is what makes the timings mean anything: the projects
        // request read every project slowly, and the switchboard was asked
        // throughout rather than once before or after it.
        assert.ok(reads > PROJECT_COUNT, `the scan must have read each project and the folder (${reads} reads)`);
        assert.ok(timings.length >= PROJECT_COUNT,
          `the switchboard must have been asked throughout the scan, not ${timings.length} time(s)`);
        const worst = Math.max(...timings);
        assert.ok(worst < FAST_ROUTE_BOUND_MS,
          `a switchboard read took ${worst}ms while a project scan was in flight (all: ${timings.join(', ')})`);
        assert.ok(lag.max / 1e6 < FAST_ROUTE_BOUND_MS,
          `the event loop stalled for ${(lag.max / 1e6).toFixed(0)}ms while a project scan was in flight`);
      } finally {
        lag.disable();
        dirScanner.request = real;
      }
    });
  });

  // Last in the file deliberately: it registers projects with no tags, which
  // would break an earlier "every project has tag X" assertion that runs
  // against the whole (shared, cumulative) project list.
  describe('POST /api/projects/import (#2180)', () => {
    it('skips a name that fails validateName, with a warning, and does not register it', async () => {
      const badDir = path.join(projectsDir, 'bad name!');
      fs.mkdirSync(badDir, { recursive: true });

      const { status, data } = await request('POST', '/api/projects/import', {
        names: ['bad name!']
      }, asOperator());

      assert.equal(status, 200);
      assert.deepEqual(data.imported, []);
      assert.ok(data.warnings.some((w) => w.includes('Skipped "bad name!"')));
      assert.equal(store.projects.getByName('bad name!'), null);
    });

    it('imports a validly-named existing directory', async () => {
      const dir = path.join(projectsDir, 'api-import-ok');
      fs.mkdirSync(dir, { recursive: true });

      const { status, data } = await request('POST', '/api/projects/import', {
        names: ['api-import-ok']
      }, asOperator());

      assert.equal(status, 200);
      assert.deepEqual(data.imported, ['api-import-ok']);
    });
  });
});
