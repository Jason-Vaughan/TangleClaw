'use strict';

/*
 * #4409: this repository's manual covers its commands and what its dashboard
 * shows, the commands that share code use the flags they declare, and the export
 * for the website holds the pages meant for it and no other. That Help finds those sections is for
 * `test/release-docs-parity-routes.test.js`, which has a server. That every
 * form of help answers is for `test/tc-cli-reference.test.js`.
 *
 * The name starts with `release-` on purpose: a pull request that changes only
 * documentation runs `test/release-*.test.js` and no other test of the
 * documentation (`.github/workflows/test.yml`). `test/ci-workflow.test.js`
 * holds the two together.
 *
 * What a group needs is read or built inside its tests or its `before`, or at the
 * top of this file. Node does not count an error in the body of a `describe` as a failure:
 * the run would end with 0.
 */

const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helpIndex = require('../lib/help-index');
const { verifyManifestParity } = require('../lib/product-manual');
const { checkCliDocs, commandsOf, describeFinding } = require('../lib/cli-docs-parity');
const { checkScreenDocs } = require('../lib/surface-docs-parity');
const { VERB_ROSTER, renderHelpManifest } = require('../lib/tc-verbs');
const { readCliDocs } = require('../scripts/cli-docs-parity');
const { buildBundle } = require('../scripts/export-public-help-kb');
const { scan, readSources, checkRepository } = require('../scripts/retired-name-guard');

const ROOT = path.join(__dirname, '..');
const SCREENS = 'docs/ui-surfaces.json';

/** Read a file of this repository. */
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** Where the guides are that the export publishes. */
const GUIDES = 'docs/help/';

const manifest = JSON.parse(read('docs/manual-manifest.json'));
const { pages } = manifest;
const { version } = JSON.parse(read('version.json'));

describe('the retired names stay out of active copy (#4423)', () => {
  const inspect = (file, text, rules) => scan(new Map([[file, text]]), rules);

  it('checks the repository in both the small tier and the records job', () => {
    assert.deepEqual(checkRepository(ROOT), []);
  });

  function sourceFixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-name-guard-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    function write(file, text = '') {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    for (const file of ['server.js', 'bin/tc', 'public/index.html', 'lib/app.js', 'scripts/check.js',
      'docs/release-process.md', 'data/global-rules.md', 'CONTRIBUTING.md', 'CHANGELOG.md']) write(file);
    return { root, write };
  }

  it('scans returning website source but skips private files and build residue (#4444)', (t) => {
    const { root, write } = sourceFixture(t);
    const absent = readSources(root);
    assert.deepEqual(scan(absent), []);
    for (const file of ['.next/cache.js', '.vercel/project.json', '.env.local.json', 'secrets.json',
      'secrets.dev.json', 'node_modules/pkg/index.js', 'next-env.d.ts', 'build/main.js',
      'out/index.html', 'output/page.html', 'coverage/report.html']) {
      write('website/' + file, 'Project Master');
    }
    assert.deepEqual(readSources(root), absent);

    write('website/src/app/page.tsx', '<h1>Project Master</h1>');
    const hits = scan(readSources(root));
    assert.equal(hits.length, 1);
    assert.ok(hits[0].startsWith('website/src/app/page.tsx:1: "Project Master"'));
  });

  it('does not follow links at or within the optional website root', (t) => {
    const { root, write } = sourceFixture(t);
    write('outside/page.tsx', 'Project Master');
    const link = path.join(root, 'website');
    fs.symlinkSync('outside', link, 'dir');
    assert.deepEqual(scan(readSources(root)), []);
    fs.unlinkSync(link);
    write('website/src/index.js');
    fs.symlinkSync('../outside', path.join(link, 'linked'), 'dir');
    fs.symlinkSync('../outside/page.tsx', path.join(link, 'copy.tsx'));
    assert.deepEqual(scan(readSources(root)), []);
  });

  it('flags retired names in active files, including nested website directories', (t) => {
    const { root, write } = sourceFixture(t);
    const copy = '<h1>Project Master</h1>';
    const paths = ['docs/website/guide.md', 'lib/website/src/app/page.tsx', 'public/index.html',
      'public/website/src/app/page.tsx'];
    for (const file of paths) write(file, copy);
    assert.deepEqual(scan(readSources(root)).map((hit) => hit.split('. Use ')[0]),
      paths.map((file) => `${file}:1: "Project Master"`));
  });

  it('points to every spelling, including the start of wrapped or split text', () => {
    for (const [file, sample] of [
      ['public/view.js', 'title = "Project Master"'],
      ['public/website/src/app/page.tsx', '<h1>Admin-Master</h1>'],
      ['bin/tc', 'say("projectMaster")'],
      ['docs/help/start.md', 'ADMIN\tMaster'],
      ['docs/release-process.md', 'Project\n Master'],
      ['README.md', 'Project‑Master'],
      ['data/global-rules.md', 'admin—MASTER'],
      ['changelog.d/1.entry.fixed.md', 'Project.Master'],
      ['lib/primer.js', 'const role = "Admin_Master"'],
      ['lib/routes/example.js', "logEvent: 'ProjectMaster'"],
      ['server.js', "log.info('Project Master relaunch')"],
      ['server.js', "log.warn('Admin ' +\n  'Master')"],
      ['scripts/show.js', "print('Pro' + 'ject-Mas' + 'ter')"]
    ]) {
      const hits = inspect(file, 'first\n' + sample);
      assert.equal(hits.length, 1, sample);
      assert.ok(hits[0].startsWith(file + ':2: '), hits[0]);
      assert.match(hits[0], /Admin-PM.*Admin Fleet Settings/);
    }
  });

  it('keeps the order stable and checks strings on both sides of comments', () => {
    const hits = scan(new Map([
      ['z.js', '// Project Master\nlog("https://example.org", "Admin-Master"); // AdminMaster'],
      ['a.js', '/* Project Master */ show(`Project Master`); /* AdminMaster */ show("projectMaster")']
    ]));
    assert.deepEqual(hits.map((hit) => hit.split('. Use ')[0]),
      ['a.js:1: "Project Master"', 'a.js:1: "projectMaster"', 'z.js:2: "Admin-Master"']);
    assert.deepEqual(inspect('a.html', '<!-- Project Master -->'), []);
    assert.deepEqual(inspect('a.css', '/* Admin-Master */'), []);
    assert.deepEqual(inspect('a.md', 'Admin Fleet, Admin Fleet Settings, Admin-PM, Project Manager, project mastery, /api/master'), []);
  });

  it('keeps comment boundaries after regex literals with backticks, slashes and quotes', () => {
    const lines = [
      "const fence = /^[ \\t]*(```|~~~)/; // Project Master",
      "/** Project Master's `id` is historical. */ show('Admin-Master');",
      "const key = cell.replace(/`/g, ''); // Project Master",
      "/** Project Master",
      " * Keep the caller's `id` here.",
      " */ log('Project Master'); // project-master",
      "const url = /https?:[/]{2}[^\\s\"'`\\/]+/gi; /* Project Master */ show('projectMaster')",
      "if (ready()) /[`'/]/.test(s); // Project Master",
      "function hasTick(s) { return /`/.test(s); } /* Admin-Master */",
      "show(total / divisor, 'https://example.org/Project-Master'); // Project Master"
    ];
    assert.deepEqual(inspect('lib/example.js', lines.join('\r\n')).map((hit) => hit.split('. Use ')[0]), [
      'lib/example.js:2: "Admin-Master"', 'lib/example.js:6: "Project Master"',
      'lib/example.js:7: "projectMaster"', 'lib/example.js:10: "Project-Master"'
    ]);
  });

  it('checks template text and nested code without treating quoted comment markers as comments', () => {
    const lines = [
      "const label = `It's https://example.org/Project-Master",
      "  ${name.replace(/`/g, '') /* Project Master */} // Admin-Master",
      "  ${ok ? `nested ${value} Project Master` : '/* adminMaster */'}`; // Project Master",
      "/** Project Master */ show(\"it's \\\"// Project Master\\\"\"); // AdminMaster",
      "const pattern = /project-master/; // Project Master"
    ];
    assert.deepEqual(inspect('public/example.js', lines.join('\n')).map((hit) => hit.split('. Use ')[0]), [
      'public/example.js:1: "Project-Master"', 'public/example.js:2: "Admin-Master"',
      'public/example.js:3: "Project Master"', 'public/example.js:3: "adminMaster"',
      'public/example.js:4: "Project Master"', 'public/example.js:5: "project-master"'
    ]);
  });

  it('keeps the exact alias position beside comments and another use on the same line', () => {
    const file = 'lib/legacy.js';
    const alias = "const id = 'project-master';";
    const source = "/** Project Master's old `id` */\n/* 🗨 */ " + alias + " log('Project Master');";
    const hits = inspect(file, source, [[file, alias, 'Existing identifier']]);
    assert.deepEqual(hits.map((hit) => hit.split('. Use ')[0]), ['lib/legacy.js:2: "Project Master"']);
  });

  it('permits one exact occurrence and rejects stale, broad or overlapping exceptions', () => {
    const file = 'lib/compat.js';
    const alias = "const alias = 'project-master';";
    const rule = [file, alias, 'Stored alias'];
    assert.deepEqual(inspect(file, alias, [rule]), []);
    assert.equal(inspect(file, alias + ' show("Project Master")', [rule]).length, 1);
    assert.equal(inspect(file, alias + '\n' + alias, [rule]).length, 1);
    assert.equal(inspect('other.js', alias).length, 1);
    assert.throws(() => inspect(file, '// ' + alias, [rule]), /Stale/);
    assert.throws(() => inspect(file, alias, [[file, 'project-master', 'too broad']]), /specific context/);
    assert.throws(() => inspect(file, alias, [rule, [...rule]]), /Overlapping/);
    assert.throws(() => inspect(file, alias, [[file, alias, '']]), /Invalid/);
    assert.throws(() => scan(new Map(), [rule]), /missing exception input/);
  });

  it('checks the unreleased changelog and release index but preserves published notes', () => {
    const retired = 'Project Master';
    const released = '\n## [1.2.3] - 2026-01-01\n' + retired;
    assert.deepEqual(inspect('CHANGELOG.md', '## [Unreleased]' + released), []);
    assert.equal(inspect('CHANGELOG.md', retired + released).length, 1);
    assert.deepEqual(inspect('docs/releases/v1.2.3.md', retired), []);
    assert.equal(inspect('docs/releases/index.md', retired).length, 1);
    assert.equal(inspect('docs/adr/0999-new.md', retired).length, 1);
  });

  it('fails closed when required source directories are absent', () => {
    assert.throws(() => checkRepository(path.join(ROOT, 'docs')), /ENOENT|Expected source directory/);
  });
});

describe('the command reference and tc agree (#4409)', () => {
  it('has every command and flag in the section of its verb, and nothing else', () => {
    const findings = checkCliDocs({ manifest: JSON.parse(renderHelpManifest()), ...readCliDocs(ROOT) });
    assert.deepEqual(findings.map(describeFinding), [],
      'docs/tc-cli-reference.md, docs/cli-help-index.json and what a verb declares have to name the same commands and flags');
  });
});

describe('each flag that several commands share is used by those that declare it (#4409)', () => {
  /** Ends a run: the request is on its way, and what is in it is all that is asked. */
  class Sent extends Error {}

  /** What the server is made to answer where a command asks before it sends. */
  const ANSWERS = {
    '/api/tc/whoami': { project: { name: 'mine' } },
    '/api/tc/rotation': { rotation: { rotationId: 'r-1', attemptKey: 'k-1', generation: 1, state: 'x' } },
    '/api/groups': { groups: [{ id: 'g-9', name: 'zebra' }] }
  };

  /** Flags of which a command takes only one. */
  const INSTEAD = { '--text-file': '--text', '--withdraw': '--requeue' };

  /** Commands whose flags no other code may take unseen: each command that begins like this has its example. */
  const WHOLE = ['usage', 'rotation', 'decision', 'bridge', 'docs manual', 'docs router'];

  let folder;
  /** A file for a command to read. */
  const file = (name, text) => {
    fs.writeFileSync(path.join(folder, name), text);
    return path.join(folder, name);
  };

  /**
   * For the commands that share code: a line each that runs, and for each flag what
   * to give and the one field in which that has to arrive.
   */
  let groups;
  before(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-flag-use-'));
    const elsewhere = (list, key) => JSON.stringify({ ...JSON.parse(read(list)), [key]: JSON.parse(read(list))[key].map((one) => ({ ...one, path: 'docs/zebra.md' })) });
    const version = { give: '9.9.9', shows: 'usedFallback=false' };
    groups = [{
      commands: ['usage windows', 'usage calibrate --provider codex', 'usage refresh', 'usage probe', 'usage interval 1h'],
      flags: {
        '--provider': { give: 'zebra', shows: 'provider=zebra' }, '--weekly-pct': { give: '37', shows: 'weeklyPct=37' },
        '--five-hour-pct': { give: '38', shows: 'fiveHourPct=38' }, '--sprint-start': { give: '90001', shows: 'sprintStartMs=90001' }
      }
    }, {
      commands: ['rotation prepare --checkpoint c-1', 'rotation show', 'rotation advance', 'rotation resume --receipt r-1'],
      flags: {
        '--checkpoint': { give: 'zebra', shows: 'checkpoint.file=zebra' }, '--key': { give: 'zebra', shows: 'attemptKey=zebra' }, '--receipt': { give: 'zebra', shows: 'receipt.file=zebra' }
      }
    }, {
      commands: ['decision ask --prompt p --choice a --choice b --gate g --authority human --ttl 1', 'decision list', 'decision show d-1', 'decision answer d-1 --answer a --digest d'],
      flags: {
        '--prompt': { give: 'zebra', shows: 'prompt=zebra' }, '--choice': { give: 'zebra', shows: 'choices=zebra' }, '--gate': { give: 'zebra', shows: 'gate=zebra' },
        '--authority': { give: 'zebra', shows: 'requiredAuthority=zebra' }, '--ttl': { give: '90001', shows: 'ttlMs=90001' }, '--head': { give: 'zebra', shows: 'headSha=zebra' },
        '--recommendation': { give: 'zebra', shows: 'recommendation=zebra' }, '--reversible': { shows: 'reversible=true' }, '--request-id': { give: 'zebra', shows: 'requestId=zebra' },
        '--state': { give: 'zebra', shows: 'state=zebra' }, '--answer': { give: 'zebra', shows: 'answer=zebra' }, '--digest': { give: 'zebra', shows: 'expectedPromptDigest=zebra' },
        '--rationale': { give: 'zebra', shows: 'auditRationale=zebra' }
      }
    }, {
      commands: [
        'bridge status', 'bridge destinations', 'bridge nicknames', 'bridge nickname nick', 'bridge routes', 'bridge read r-1', 'bridge candidates', 'bridge candidate c-1', 'bridge blocked',
        'bridge nickname set nick --to master --answered-by r-2', 'bridge nickname rename nick newer --answered-by r-2', 'bridge nickname forget nick --answered-by r-2',
        'bridge route r-1 --version 3 --to master', 'bridge ask r-1 --version 3 --text t', 'bridge ask-launch r-1 --version 3 --project p', 'bridge launch r-1 --version 3 --answered-by r-2',
        'bridge decline r-1 --version 3 --answered-by r-2', 'bridge answer r-1 --version 3 --text t', 'bridge release r-1 --version 3', 'bridge pin r-1 --version 3 --to master', 'bridge close r-1 --version 3',
        'bridge approve c-1 --version 3', 'bridge reject c-1 --version 3', 'bridge merge c-1 --version 3 --into c-2', 'bridge requeue 12', 'bridge withdraw 12', 'bridge circuit ack 5', 'bridge reset --requeue'
      ],
      flags: {
        '--version': { give: '90001', shows: 'expectedVersion=90001' }, '--request-id': { give: 'zebra', shows: 'requestId=zebra' }, '--to': { give: 'zebra', shows: 'to=zebra' },
        '--text': { give: 'zebra', shows: 'text=zebra' }, '--text-file': { give: file('text', 'striped'), shows: 'text=striped' }, '--answered-by': { give: 'zebra', shows: 'answeredBy=zebra' },
        '--project': { give: 'zebra', shows: 'project=zebra' }, '--into': { give: 'zebra', shows: 'into=zebra' }, '--state': { give: 'zebra', shows: 'states=zebra' },
        '--requeue': { shows: 'decision=requeue' }, '--withdraw': { shows: 'decision=withdraw' }
      }
    }, {
      commands: ['docs manual list', 'docs manual show help-settings'],
      flags: { '--file': { give: file('manual', elsewhere('docs/manual-manifest.json', 'pages')), shows: 'path=docs/zebra.md' }, '--version': version }
    }, {
      commands: ['docs router topic tc-command-reference', 'docs router role worker', 'docs router command tc'],
      flags: { '--file': { give: file('topics', elsewhere('docs/ai-doc-manifest.json', 'topics')), shows: 'path=docs/zebra.md' }, '--version': version }
    }, {
      commands: ['docs mute --group g', 'docs unmute --group g', 'docs subscribe --group g', 'docs default --group g'],
      flags: { '--group': { give: 'zebra', shows: 'address=g-9' } }
    }, {
      commands: [
        'chunk-boundary clear-intent r-1 --session 7', 'chunk-boundary clear r-1', 'chunk-boundary clear-outcome r-1 --outcome success', 'chunk-boundary ready-after-clear r-1 --generation 2',
        'chunk-boundary show --assignment a-1 --chunk 1', 'chunk-boundary list --assignment a-1'
      ],
      flags: {
        '--project': { give: 'zebra', shows: 'address=zebra' }, '--session': { give: '90001', shows: 'targetSessionId=90001' }, '--outcome': { give: 'uncertain', shows: 'outcome=uncertain' },
        '--detail': { give: 'zebra', shows: 'detail=zebra' }, '--generation': { give: 'zebra', shows: 'sessionGeneration=zebra' }, '--assignment': { give: 'zebra', shows: 'assignmentId=zebra' },
        '--chunk': { give: '90001', shows: 'chunkNumber=90001' }, '--json': { shows: 'note=striped', answers: { '/api/sessions/mine/chunk-boundary': { receipt: { note: 'striped' } } } }
      }
    }];
  });
  after(() => fs.rmSync(folder, { recursive: true, force: true }));

  /** Each value in a request or an answer with the field it is in, such as `body.name=x`. A list has the name of its field. */
  const fieldsOf = (value, name = '') => {
    if (value === null || value === undefined) return [];
    if (typeof value !== 'object') return [`${name}=${value}`];
    return Object.entries(value).flatMap(([key, one]) => fieldsOf(one, Array.isArray(value) ? name : [name, key].filter(Boolean).join('.')));
  };

  /**
   * Run a command line of `tc` without a server.
   * @returns {Promise<string[]|null>} The fields of what it sent, or printed as JSON. Null when it refused.
   */
  async function fieldsSent(words, answers = {}) {
    const fields = [];
    const ask = async (address, body) => {
      const url = new URL(address, 'http://none.invalid');
      fields.push(...url.pathname.split('/').filter(Boolean).map((part) => `address=${decodeURIComponent(part)}`), ...fieldsOf(Object.fromEntries(url.searchParams)), ...fieldsOf(body));
      const answer = { ...ANSWERS, ...answers }[url.pathname];
      if (!answer || body !== undefined) throw new Sent();
      return answer;
    };
    const ctx = {
      argv: words.slice(1), env: {}, cwd: '/', gitRoot: () => '/none', readFile: (name) => JSON.stringify({ file: name }),
      getJson: (address) => ask(address), postJson: (address, body) => ask(address, body)
    };
    try {
      const { code, stdout = '' } = await VERB_ROSTER.find(({ id }) => id === words[0]).run(ctx);
      if (code !== 0) return null;
      return /^[[{]/.test(stdout) ? [...fields, ...fieldsOf(JSON.parse(stdout))] : fields;
    } catch (err) {
      if (!(err instanceof Sent)) throw err;
      return fields;
    }
  }

  /** The words of an example, with a flag set to what the group gives for it. */
  function wordsWith(example, flag, flags) {
    const words = example.split(' ');
    const size = (one) => (flags[one].give === undefined ? 1 : 2);
    const other = INSTEAD[flag];
    if (other && words.includes(other)) words.splice(words.indexOf(other), size(other));
    const given = [flag, flags[flag].give].filter((word) => word !== undefined);
    if (words.includes(flag)) words.splice(words.indexOf(flag), size(flag), ...given);
    else words.push(...given);
    return words;
  }

  /** The command that an example is for: the longest name it begins with. */
  const nameOf = (example, commands) => [...commands.keys()].filter((name) => `tc ${example} `.startsWith(`${name} `)).sort((a, b) => b.length - a.length)[0];

  it('has an example of every command that shares its code', () => {
    const commands = commandsOf(JSON.parse(renderHelpManifest()));
    const examples = groups.flatMap((group) => group.commands).map((example) => nameOf(example, commands));
    const { flagBlocks, takesAny } = readCliDocs(ROOT).index;
    const shared = Object.values(flagBlocks).flatMap(Object.values).filter((owner) => !Array.isArray(owner) || owner.length > 1).flatMap((owner) => Object.values(owner).flat());
    const any = takesAny.flatMap((e) => Object.values(flagBlocks[e.file][e.block]).flat());
    const alike = [...commands.keys()].filter((name) => WHOLE.some((start) => name.startsWith(`tc ${start} `)));
    const needed = new Set([...[...shared, ...any].map((name) => `tc ${name}`), ...alike]);
    assert.deepEqual([...examples].sort(), [...needed].sort(), 'each command has one example here');
  });

  // It looks where a value arrives, not at what the code or the index says of it.
  it('sends each flag in its field where the command declares it, and nowhere else', async () => {
    const commands = commandsOf(JSON.parse(renderHelpManifest()));
    const differences = [];
    for (const { commands: examples, flags } of groups) {
      for (const example of examples) {
        const command = commands.get(nameOf(example, commands));
        for (const flag of new Set([...Object.keys(flags), ...command.flags])) {
          if (!flags[flag]) { differences.push(`${command.name} ${flag}: no example`); continue; }
          const { shows, answers } = flags[flag];
          const valueOf = (field) => field.slice(field.indexOf('=') + 1);
          const sent = (await fieldsSent(wordsWith(example, flag, flags), answers)) || [];
          const found = [...new Set(sent.filter((field) => valueOf(field) === valueOf(shows)))].map((field) => field.replace(/^(?:entry|entries|page)\./, '')).join(', ');
          const wanted = command.flags.has(flag) ? shows : '';
          if (found !== wanted) differences.push(`${command.name} ${flag}: ${found || 'not used'}, declared: ${wanted || 'no'}`);
        }
      }
    }
    assert.deepEqual(differences, []);
  });

  it('sends every value of a flag that may be given more than once, in order', async () => {
    const all = async (line, name) => ((await fieldsSent(line.split(' '))) || []).filter((field) => field.startsWith(`${name}=`));
    assert.deepEqual(await all('decision ask --prompt p --choice zebra --choice striped --choice plain --gate g --authority human --ttl 1', 'choices'),
      ['choices=zebra', 'choices=striped', 'choices=plain'], 'a list keeps all its choices');
    assert.deepEqual(await all('bridge routes --state zebra --state striped', 'states'), ['states=zebra,striped'], 'a list keeps all its states');
  });

  // Written down here as well, so that the index alone cannot add, double or move an exception.
  it('has an exception for exactly the three branches of tc decision that refuse no flag', () => {
    const { flagBlocks, takesAny } = JSON.parse(read('docs/cli-help-index.json'));
    assert.deepEqual(takesAny.map(({ file: source, block }) => [source, block, flagBlocks[source][block]]), [
      ['lib/tc-verbs.js', 'runDecision ask', ['decision ask']], ['lib/tc-verbs.js', 'runDecision list', ['decision list']], ['lib/tc-verbs.js', 'runDecision', ['decision answer']]
    ], 'only these three, each once');
  });

  it('refuses no flag in the places of which the index says so', async () => {
    const commands = commandsOf(JSON.parse(renderHelpManifest()));
    const examples = groups.flatMap((group) => group.commands);
    const { flagBlocks, takesAny } = readCliDocs(ROOT).index;
    const refusing = [];
    for (const { file: source, block } of takesAny) {
      for (const name of Object.values(flagBlocks[source][block]).flat()) {
        const example = examples.find((one) => nameOf(one, commands) === `tc ${name}`);
        if (!example || !(await fieldsSent([...example.split(' '), '--zebra', 'zebra']))) refusing.push(`${block}: tc ${name}`);
      }
    }
    assert.deepEqual(refusing, [], 'docs/cli-help-index.json has to take these out of `takesAny`');
  });
});

describe('the manual and the dashboard agree (#4409)', () => {
  it('has every control on one screen, and every screen in a section that was checked for it', () => {
    const files = fs.readdirSync(path.join(ROOT, 'public'), { recursive: true })
      .map((name) => `public/${name.split(path.sep).join('/')}`).filter((file) => /\.(?:js|html)$/.test(file)).sort()
      .map((file) => ({ file, text: read(file) }));
    const manual = Object.fromEntries(pages.map((page) => [page.id, read(page.path)]));
    const findings = checkScreenDocs({ files, index: JSON.parse(read(SCREENS)), manual });
    assert.deepEqual(findings.map(({ kind, what }) => `${kind}: ${what}`), [],
      `${SCREENS} has to name what the dashboard shows: put a new control on its screen, read that screen's section in the manual, and write into \`checked\` the new digest and what the section says of it`);
  });
});

describe('the export for the website and the manual agree (#4409)', () => {
  /** The files of the export, by name. */
  const build = () => buildBundle({ root: ROOT, version, privateNames: false }).files;

  // The export takes its guides from the manual's list, so one that is missing there would be missing in both.
  it('holds every guide in the folder, and the manual lists each heading of it', () => {
    const inFolder = fs.readdirSync(path.join(ROOT, GUIDES), { recursive: true }).map((name) => `${GUIDES}${name.split(path.sep).join('/')}`)
      .filter((file) => file.endsWith('.md') && !path.basename(file).startsWith('_')).sort();
    const listed = pages.filter((page) => page.path.startsWith(GUIDES));
    assert.deepEqual(listed.map((page) => page.path).sort(), inFolder, 'docs/manual-manifest.json has to list the guides that are in docs/help/, and no other');
    const parity = verifyManifestParity(manifest, Object.fromEntries(inFolder.map((file) => [file, read(file)])));
    assert.deepEqual(listed.map(({ id }) => ({ id, ...parity.pages[id] })).filter(({ ok }) => !ok), [], 'docs/manual-manifest.json has to list the headings of each guide');
    const exported = JSON.parse(build()['manifest.json']).pages.map(({ id }) => id);
    assert.deepEqual(listed.filter(({ id }) => !exported.includes(id)).map((page) => page.path), [], 'the export has to hold each guide');
  });

  it('holds the API Guide, help guides and settings in manual order for this version', () => {
    const files = build();
    const inBundle = (file) => JSON.parse(files[file]);
    const { snapshot } = helpIndex.buildHelpKnowledgeBase({ version });
    assert.deepEqual(snapshot.missingPages, []);
    const settings = Object.values(helpIndex.VIRTUAL_PAGES).map(({ id }) => id);
    const api = pages.filter((p) => p.id === 'api-guide' || p.path === 'docs/api-guide.md');
    assert.deepEqual(api.map(({ id, path }) => [id, path]), [['api-guide', 'docs/api-guide.md']]);
    const wanted = [...pages.filter((page) => page === api[0] || page.path.startsWith(GUIDES)).map(({ id }) => id), ...settings];
    assert.deepEqual(inBundle('manifest.json').pages.map(({ id }) => id), wanted);
    assert.deepEqual(inBundle('search-index.json').sections.map(({ citation }) => citation),
      snapshot.sections.filter(({ pageId }) => wanted.includes(pageId)).map(({ citation }) => citation));
    for (const file of ['bundle.json', 'manifest.json', 'search-index.json']) assert.equal(inBundle(file).version, version, file);
  });

  // What a guide says about a command or a screen in its own words is meant to be there.
  it('includes the exact API Guide but excludes the CLI reference and machine indexes', () => {
    const files = build();
    assert.deepEqual(Object.keys(files).filter((file) => /cli|api|route|screen|surface/.test(file)), ['pages/api-guide.md']);
    assert.deepEqual(Buffer.from(files['pages/api-guide.md']), fs.readFileSync(path.join(ROOT, 'docs/api-guide.md')));
    const all = Object.values(files).join('\n');
    for (const list of ['docs/cli-help-index.json', 'docs/api-route-index.json', SCREENS]) {
      const { schema } = JSON.parse(read(list));
      assert.ok(schema && !all.includes(schema), `${list} is for this repository`);
    }
    const cli = pages.find((entry) => entry.id === 'tc-cli-reference');
    assert.ok(cli);
    assert.ok(!all.includes('"tc-cli-reference#') && !all.includes(read(cli.path).split('\n')[0]), `${cli.path} is for the manual inside the product`);
  });
});
