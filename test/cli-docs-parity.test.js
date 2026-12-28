'use strict';

/*
 * #4409: the comparison of a command reference with a manifest, the code and
 * the index that joins them.
 *
 * Every manifest, page, guide and source here is made up. This repository's own
 * are judged by `test/release-docs-parity.test.js`.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnreadableInput, checkCliDocs, describeFinding } = require('../lib/cli-docs-parity');
const { run } = require('../scripts/cli-docs-parity');

const MANIFEST = [
  { id: 'help', usage: 'tc help', subverbs: [] },
  { id: 'ports', usage: 'tc ports', subverbs: [] },
  { id: 'sessions', usage: 'tc sessions', subverbs: [
    { id: null, syntax: 'tc sessions' },
    { id: 'isolation', syntax: 'tc sessions isolation [--replaced <id,...>]' }
  ] },
  { id: 'mail', usage: 'tc mail send|read', subverbs: [
    { id: 'send', syntax: 'tc mail send [--reason <code>] [--no-wake] <to> <text...>' },
    { id: 'read', syntax: 'tc mail read' }
  ] },
  { id: 'nick', usage: 'tc nick name', subverbs: [
    { id: 'name', syntax: 'tc nick name <name>' },
    { id: 'name set', syntax: 'tc nick name set <name> --to <dest>' }
  ] },
  { id: 'notice', usage: 'tc notice mute|default', subverbs: [
    { id: 'mute', syntax: 'tc notice mute <doc>' },
    { id: 'default', syntax: 'tc notice default <doc>' }
  ] }
];

const PAGE = [
  '# `tc` Commands',
  'Applies to the version it came with.',
  '## Help',
  '`tc --help` and `tc <verb> -h`.',
  '| `tc help` | Helps. |',
  '## All of them',
  '| Family | Purpose |',
  '| --- | --- |',
  '| `help`, `ports`, `sessions` | Look around. |',
  '| `mail`, `nick`, `notice` | Talk. |',
  '## Looking around',
  '| Command | What it does |',
  '| --- | --- |',
  '| `tc ports` | Lists ports. |',
  '| `tc sessions` | Lists sessions. |',
  '| `tc sessions isolation --replaced <id,...>` | Checks isolation. |',
  '## Talking',
  '| `tc mail send --reason <code> <to> <text...>` | Sends. |',
  '| `tc mail send --no-wake <to> <text...>` | Sends quietly. |',
  '| `tc mail read` | Reads. |',
  '| `tc nick name <name>` | Explains one. |',
  '| `tc nick name set <name> --to <dest>` | Saves one. |',
  '| `tc notice mute\\|default <doc>` | Sets the notice. |',
  ''
].join('\n');

const GUIDE = '# Trouble\n\n## Finding a command\n\nOpen Help and choose **tc Commands**, or run `tc --help`.\n\n## Other\n\nText.\n';

const SOURCE = `
const FLAGS = { '--reason': 1, "--no-wake": 2 };
function isolation({ argv } = {}) { return argv.map((a) => { if (a === '--replaced') return 1; }); }
async function nick(argv) { return argv[0] === \`--to\` && git(\`x \${argv} }\`, '--short'); }
`;

const INDEX = {
  schema: 'tc.cli-help-index/v1',
  reference: { file: 'docs/page.md', overview: 'all-of-them' },
  guide: { file: 'docs/guide.md', anchor: 'finding-a-command' },
  verbs: { help: 'help', ports: 'looking-around', sessions: 'looking-around', mail: 'talking', nick: 'talking', notice: 'talking' },
  helpForms: ['tc --help', 'tc <verb> -h'],
  flagBlocks: { 'x.js': { FLAGS: ['mail send'], isolation: ['sessions isolation'], nick: ['nick name set'] } },
  otherFlags: [{ file: 'x.js', block: 'nick', flag: '--short', reason: 'an argument of git' }]
};

/** The findings as text, for the given changes to what agrees. */
const found = (over = {}) => checkCliDocs({
  manifest: MANIFEST, page: PAGE, guide: GUIDE, index: INDEX, sources: [{ file: 'x.js', source: SOURCE }], ...over
}).map(describeFinding);

/** The page with one text replaced, which must be there. */
function pageWith(from, to) {
  assert.ok(PAGE.includes(from), `setup: the page has ${from}`);
  return PAGE.replace(from, to);
}

/** The source with one text replaced, as the input takes it. */
function sourceWith(from, to) {
  assert.ok(SOURCE.includes(from), `setup: the source has ${from}`);
  return { sources: [{ file: 'x.js', source: SOURCE.replace(from, to) }] };
}

/** The manifest with one syntax changed. */
const manifestWith = (verb, id, syntax) => MANIFEST.map((v) => (v.id !== verb ? v
  : { ...v, subverbs: v.subverbs.map((s) => (s.id === id ? { ...s, syntax } : s)) }));

describe('the command reference against the manifest (#4409)', () => {
  it('finds nothing where both say the same', () => {
    assert.deepEqual(found(), []);
  });

  it('finds a verb that is nowhere and a subcommand that has no row', () => {
    const more = [...MANIFEST, { id: 'new', usage: 'tc new --now', subverbs: [] }];
    assert.deepEqual(found({ manifest: more }), ['missing-command: tc new', 'missing-in-overview: tc new', 'unused-flag: tc new --now', 'verb-without-section: tc new']);
    assert.deepEqual(found({ page: pageWith('| `tc mail read` | Reads. |\n', '') }), ['missing-command: tc mail read']);
  });

  it('does not take the row of a longer or a shorter name for the one that is missing', () => {
    assert.deepEqual(found({ page: pageWith('| `tc nick name <name>` | Explains one. |\n', '') }), ['missing-command: tc nick name']);
    assert.deepEqual(found({ page: pageWith('| `tc nick name set <name> --to <dest>` | Saves one. |\n', '') }), ['missing-command: tc nick name set']);
  });

  it('finds a row for a verb or a subcommand that is gone', () => {
    for (const command of ['tc old', 'tc mail archive', 'tc sessions archive', 'tc nick name drop']) {
      assert.deepEqual(found({ page: `${PAGE}| \`${command} <id>\` | Gone. |\n` }), [`stale-command: ${command}`]);
    }
  });

  it('finds a flag the page does not name', () => {
    const manifest = manifestWith('mail', 'read', 'tc mail read [--all]');
    const taken = { manifest, ...sourceWith("'--reason': 1", "'--reason': 1, '--all': 3"), index: { ...INDEX, flagBlocks: { 'x.js': { ...INDEX.flagBlocks['x.js'], FLAGS: ['mail send', 'mail read'] } } } };
    assert.deepEqual(found(taken), ['missing-flag: tc mail read --all']);
    assert.deepEqual(found({ ...taken, page: pageWith('| Reads. |', '| Reads. `--all` shows older ones too. |') }), [], 'the text beside the command may name it');
  });

  it('finds a flag that is gone from the command', () => {
    assert.deepEqual(found({ page: pageWith('`tc mail read`', '`tc mail read --all`') }), ['stale-flag: tc mail read --all']);
  });

  it('finds a renamed flag twice, and a flag that moved to another command', () => {
    assert.deepEqual(found({ manifest: manifestWith('nick', 'name set', 'tc nick name set <name> --dest <dest>'), ...sourceWith('`--to`', '`--dest`') }),
      ['missing-flag: tc nick name set --dest', 'stale-flag: tc nick name set --to']);
    const moved = MANIFEST.map((v) => (v.id !== 'mail' ? v : { ...v, subverbs: [
      { id: 'send', syntax: 'tc mail send [--reason <code>] <to> <text...>' }, { id: 'read', syntax: 'tc mail read [--no-wake]' }
    ] }));
    assert.deepEqual(found({ manifest: moved }), [
      'missing-flag: tc mail read --no-wake', 'stale-flag: tc mail send --no-wake', 'undeclared-flag: x.js FLAGS --no-wake', 'unused-flag: tc mail read --no-wake'
    ]);
  });

  it('tells a flag from a longer one that starts the same', () => {
    assert.deepEqual(found({ page: pageWith('--replaced <id,...>', '--replaced-by <id,...>') }),
      ['missing-flag: tc sessions isolation --replaced', 'stale-flag: tc sessions isolation --replaced-by']);
  });

  it('reads every alternative of one row', () => {
    assert.deepEqual(found({ page: pageWith('mute\\|default', 'mute\\|drop') }), ['missing-command: tc notice default', 'stale-command: tc notice drop']);
  });

  it('takes no row from an example in a code block', () => {
    assert.deepEqual(found({ page: pageWith('| `tc ports` | Lists ports. |\n', '```\n| `tc ports` | Lists ports. |\n```\n') }), ['missing-command: tc ports']);
  });

  it('refuses what it cannot judge instead of finding nothing', () => {
    for (const over of [
      { manifest: [] }, { manifest: {} }, { manifest: [{ usage: 'tc x' }] }, { manifest: [{ id: 'x', subverbs: [{ id: 'y' }] }] },
      { page: '' }, { page: '# Commands\n\nNone.\n' }
    ]) assert.throws(() => found(over), UnreadableInput, JSON.stringify(over));
  });
});

describe('the page against the index (#4409)', () => {
  it('finds a row outside the section of its verb', () => {
    const page = pageWith('| `tc mail read` | Reads. |\n', '').replace('## Talking', '| `tc mail read` | Reads. |\n## Talking');
    assert.deepEqual(found({ page }), ['misplaced-command: tc mail read']);
  });

  it('finds a section that is gone, and a verb the index has and tc does not', () => {
    const verbs = { ...INDEX.verbs, notice: 'gone', old: 'talking' };
    assert.deepEqual(found({ index: { ...INDEX, verbs } }), ['misplaced-command: tc notice default', 'misplaced-command: tc notice mute', 'missing-section: #gone', 'stale-verb: tc old']);
  });

  it('finds a verb the overview leaves out, one it should not have, and a lost overview', () => {
    assert.deepEqual(found({ page: pageWith('| `mail`, `nick`', '| `mail`, `old`') }), ['missing-in-overview: tc nick', 'stale-verb: tc old']);
    assert.deepEqual(found({ page: pageWith('## All of them', '## Some of them') }), ['missing-section: #all-of-them']);
  });

  it('finds a form of help the page does not name', () => {
    assert.deepEqual(found({ index: { ...INDEX, helpForms: [...INDEX.helpForms, 'tc -h'] } }), ['missing-help-form: tc -h']);
    assert.deepEqual(found({ page: pageWith('## Help', '## Aid') }),
      ['misplaced-command: tc help', 'missing-help-form: tc --help', 'missing-help-form: tc <verb> -h', 'missing-section: #help'], 'forms outside the section do not count');
  });

  it('finds a page that says it is about one version', () => {
    assert.deepEqual(found({ page: pageWith('Applies to the version it came with.', '**Applies to:** TangleClaw 5.35.0.') }), ['fixed-version: **Applies to:** TangleClaw 5.35.0.']);
  });

  it('finds a guide that does not lead to the reference', () => {
    assert.deepEqual(found({ guide: GUIDE.replace('Finding a command', 'Finding it') }), ['missing-section: docs/guide.md#finding-a-command']);
    assert.deepEqual(found({ guide: '# T\n\n## Finding a command\n\nAsk.\n\n## Other\n\ntc Commands, `tc --help`\n' }),
      ['no-bridge: docs/guide.md#finding-a-command does not name "tc --help"', 'no-bridge: docs/guide.md#finding-a-command does not name "tc Commands"']);
  });

  it('takes no heading from a code block', () => {
    assert.deepEqual(found({ page: pageWith('| `tc mail read`', '~~~\n```\n## Not one\n~~~\n| `tc mail read`') }), []);
  });

  it('refuses an index without its shape', () => {
    for (const over of [
      { schema: 'other' }, { reference: { file: 'x' } }, { guide: null }, { verbs: {} }, { helpForms: [] }, { flagBlocks: {} }, { flagBlocks: { 'x.js': {} } },
      { flagBlocks: { 'x.js': { FLAGS: ['mail send'], nick: [] } } }, { flagBlocks: { 'y.js': { FLAGS: ['mail send'] } } }, { otherFlags: null },
      { otherFlags: [{ ...INDEX.otherFlags[0], reason: ' ' }] }, { otherFlags: [INDEX.otherFlags[0], INDEX.otherFlags[0]] }
    ]) assert.throws(() => found({ index: { ...INDEX, ...over } }), UnreadableInput, JSON.stringify(over));
  });
});

describe('the flags in the code (#4409)', () => {
  it('finds one that is declared for no command of its block, whatever other command has it', () => {
    assert.deepEqual(found(sourceWith("'--replaced'", "'--replaced' || a === '--to'")), ['undeclared-flag: x.js isolation --to']);
  });

  it('finds a declared flag that no block of its command takes', () => {
    assert.deepEqual(found(sourceWith('"--no-wake": 2', '')), ['unused-flag: tc mail send --no-wake']);
  });

  it('finds a block that belongs to no command, one that is gone and one without flags', () => {
    assert.deepEqual(found(sourceWith('const FLAGS', 'const NAMES')), [
      'block-without-owner: x.js NAMES', 'stale-block: x.js FLAGS', 'unused-flag: tc mail send --no-wake', 'unused-flag: tc mail send --reason'
    ]);
    assert.deepEqual(found(sourceWith('\nconst', "\nfunction isIt(a) { return a === '--reason'; } const { a } = b('--to'); const")),
      ['block-without-owner: x.js (outside a block)', 'block-without-owner: x.js isIt']);
    assert.deepEqual(found({ ...sourceWith('\nconst', '\nfunction none() {}\nconst'), index: { ...INDEX, flagBlocks: { 'x.js': { ...INDEX.flagBlocks['x.js'], none: ['ports'] } } } }), ['stale-block: x.js none']);
  });

  it('finds a block that names a command tc does not have', () => {
    const index = { ...INDEX, flagBlocks: { 'x.js': { ...INDEX.flagBlocks['x.js'], nick: ['nick name set', 'nick drop'] } } };
    assert.deepEqual(found({ index }), ['stale-command: x.js nick: tc nick drop']);
  });

  it('finds an exception that is no longer needed', () => {
    assert.deepEqual(found(sourceWith(", '--short'", '')), ['stale-exception: x.js nick --short']);
  });

  it('takes none from a comment, a longer text or a decrement', () => {
    assert.deepEqual(found(sourceWith('\nconst', "\n// '--one'\n/* '--two' */ const u = 'usage: tc x --three'; let n = 2; n--; --n;\nconst")), []);
  });

  it('refuses a source it cannot read to its end', () => {
    assert.throws(() => found(sourceWith('\nconst', '\n/* never closed const')), UnreadableInput);
  });
});

describe('scripts/cli-docs-parity.js (#4409)', () => {
  let root;
  /** Write a file for the script to read. */
  const file = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
    return path.join(root, name);
  };
  let given;
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-cli-docs-'));
    file('docs/cli-help-index.json', JSON.stringify(INDEX));
    file('docs/page.md', PAGE);
    file('docs/guide.md', GUIDE);
    file('x.js', `#!/usr/bin/env node\n${SOURCE}`);
    given = ['--manifest', file('m.json', JSON.stringify(MANIFEST)), '--root', root];
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it('answers 0 where all agree and 1 with every difference', () => {
    assert.deepEqual(run(given), { code: 0, stdout: 'The commands and their documentation agree.\n', stderr: '' });
    const manifest = file('less.json', JSON.stringify(manifestWith('nick', 'name set', 'tc nick name set <name>')));
    assert.deepEqual(run(['--manifest', manifest, '--root', root]), { code: 1, stdout: 'stale-flag: tc nick name set --to\nundeclared-flag: x.js nick --to\n', stderr: '' });
  });

  it('answers 2 and says why when it could not judge', () => {
    const empty = path.dirname(file('empty/x', ''));
    for (const [argv, why] of [
      [[], /usage:/], [['--root', root], /usage:/], [[...given, '--root'], /usage:/], [[...given, '--root', root], /usage:/], [[...given, '--fix', 'x'], /usage:/],
      [['--manifest', path.join(root, 'none'), '--root', root], /none cannot be read: ENOENT/],
      [['--manifest', path.join(root, 'x.js'), '--root', root], /x\.js is not JSON/],
      [['--manifest', given[1], '--root', empty], /cli-help-index\.json cannot be read: ENOENT/]
    ]) {
      const r = run(argv);
      assert.deepEqual([r.code, r.stdout], [2, ''], argv.join(' '));
      assert.match(r.stderr, why);
    }
  });
});
