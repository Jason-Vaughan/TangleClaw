'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { initRepo, cloneRepo } = require('./_temp-repo');

describe('test/_temp-repo — initRepo isolates the suite from the machine\'s git template', () => {
  let scratch;
  let gitconfigPath;
  let templateDir;

  before(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-temp-repo-'));
    // A global config that points init.templateDir at a template carrying a
    // hook — the exact shape TangleClaw installs on a developer machine. A
    // repository that inherits it gets the hook copied into .git/hooks/.
    templateDir = path.join(scratch, 'template');
    fs.mkdirSync(path.join(templateDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(templateDir, 'hooks', 'commit-msg'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    gitconfigPath = path.join(scratch, 'gitconfig');
    fs.writeFileSync(gitconfigPath, `[init]\n\ttemplateDir = ${templateDir}\n`);
  });

  after(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  /**
   * Environment with the sandboxed global config active, so neither the
   * machine's real config nor its real template is consulted.
   *
   * @returns {object} Environment for the git child
   */
  function sandboxEnv() {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: gitconfigPath };
    // GIT_TEMPLATE_DIR outranks init.templateDir — even when empty, which
    // means "no template" and would disable the very thing the control
    // proves. Drop it so the sandboxed config is what decides.
    delete env.GIT_TEMPLATE_DIR;
    return env;
  }

  it('the sandbox is real: a bare `git init` under it DOES copy the template hook', () => {
    // The control. Without this, the assertion below could pass because the
    // sandbox never reached git at all.
    const dir = fs.mkdtempSync(path.join(scratch, 'bare-'));
    execFileSync('git', ['init', '-q'], { cwd: dir, env: sandboxEnv(), stdio: 'pipe' });
    assert.ok(fs.existsSync(path.join(dir, '.git', 'hooks', 'commit-msg')),
      'control failed — the sandboxed template was not applied, so the test below proves nothing');
  });

  it('initRepo does NOT copy the template hook — the machine\'s template is never read (#831)', () => {
    const dir = fs.mkdtempSync(path.join(scratch, 'isolated-'));
    initRepo(dir, [], { env: sandboxEnv() });
    assert.ok(fs.existsSync(path.join(dir, '.git')), 'a repository was initialised');
    assert.equal(fs.existsSync(path.join(dir, '.git', 'hooks', 'commit-msg')), false,
      'the template hook was copied — initRepo inherited the global template dir');
  });

  it('passes extra arguments through: -b names the initial branch, --bare makes a bare repo', () => {
    const dir = fs.mkdtempSync(path.join(scratch, 'branch-'));
    initRepo(dir, ['-b', 'trunk']);
    const head = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim();
    assert.equal(head, 'ref: refs/heads/trunk');

    const bare = fs.mkdtempSync(path.join(scratch, 'bare-'));
    initRepo(bare, ['--bare']);
    assert.ok(fs.existsSync(path.join(bare, 'HEAD')), 'bare repo has HEAD at its root');
    assert.equal(fs.existsSync(path.join(bare, '.git')), false);
  });

  it('a bare `git clone` under the sandbox DOES copy the template hook — clone is init', () => {
    // Control for the clone half, for the same reason as the init control.
    const src = fs.mkdtempSync(path.join(scratch, 'clone-src-'));
    initRepo(src, ['--bare']);
    const dest = path.join(scratch, 'clone-bare-dest');
    execFileSync('git', ['clone', '-q', src, dest], { env: sandboxEnv(), stdio: 'pipe' });
    assert.ok(fs.existsSync(path.join(dest, '.git', 'hooks', 'commit-msg')),
      'control failed — a bare clone did not apply the sandboxed template');
  });

  it('cloneRepo does NOT copy the template hook', () => {
    const src = fs.mkdtempSync(path.join(scratch, 'clone-src2-'));
    initRepo(src, ['--bare']);
    const dest = path.join(scratch, 'clone-iso-dest');
    cloneRepo(src, dest, [], { env: sandboxEnv() });
    assert.ok(fs.existsSync(path.join(dest, '.git')), 'a clone was made');
    assert.equal(fs.existsSync(path.join(dest, '.git', 'hooks', 'commit-msg')), false,
      'the template hook was copied — cloneRepo inherited the global template dir');
  });

  it('cloneRepo resolves a relative destination against execOpts.cwd', () => {
    const src = fs.mkdtempSync(path.join(scratch, 'clone-src3-'));
    initRepo(src, ['--bare']);
    const parent = fs.mkdtempSync(path.join(scratch, 'clone-parent-'));
    cloneRepo(src, 'here', [], { cwd: parent });
    assert.ok(fs.existsSync(path.join(parent, 'here', '.git')));
  });

  it('returns the directory, and throws (does not swallow) when git refuses', () => {
    const dir = fs.mkdtempSync(path.join(scratch, 'ret-'));
    assert.equal(initRepo(dir), dir);
    assert.throws(() => initRepo(path.join(scratch, 'does-not-exist')));
  });
});

describe('test/_temp-repo — loading it takes the machine\'s git settings away from the suite (#3929)', () => {
  let scratch;
  let hookMarker;
  let signing;
  let hooks;
  let both;

  before(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-temp-repo-host-'));
    hookMarker = path.join(scratch, 'hook-ran');
    const hookDir = path.join(scratch, 'hooks');
    fs.mkdirSync(hookDir);
    fs.writeFileSync(path.join(hookDir, 'pre-commit'), `#!/bin/sh\n: > '${hookMarker}'\nexit 1\n`, { mode: 0o755 });
    // `false` stands for a signing key that nobody is there to unlock.
    const signs = '[commit]\n\tgpgsign = true\n[tag]\n\tgpgsign = true\n[gpg]\n\tprogram = /usr/bin/false\n';
    const runsHook = `[core]\n\thooksPath = ${hookDir}\n`;
    signing = machineSettings('signing', signs);
    hooks = machineSettings('hooks', runsHook);
    both = machineSettings('both', signs + runsHook);
  });

  after(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  /**
   * Write a global git config such as a developer machine may have.
   *
   * @param {string} name - What the settings do, for the file name
   * @param {string} text - The file's contents
   * @returns {string} Its path, for GIT_CONFIG_GLOBAL
   */
  function machineSettings(name, text) {
    const file = path.join(scratch, `${name}.gitconfig`);
    fs.writeFileSync(file, text);
    return file;
  }

  /**
   * Run git in `dir`, naming the author on the command line as the suite does.
   *
   * @param {string} dir - Where to run it
   * @param {object} env - Environment for git
   * @param {...string} args - Its arguments
   * @returns {string} What it printed
   */
  function git(dir, env, ...args) {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', ...args],
      { cwd: dir, env, encoding: 'utf8', stdio: 'pipe' });
  }

  it('points git at a private file that takes `--global` writes, and turns the system settings off', () => {
    assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1');
    const file = process.env.GIT_CONFIG_GLOBAL;
    // In the temp folder, so it is never the machine's own ~/.gitconfig.
    assert.match(path.relative(os.tmpdir(), String(file)), /^tc-temp-repo-gitconfig-[^/\\]+[/\\]gitconfig$/);
    assert.ok(fs.statSync(file).isFile());
    // TangleClaw's server makes such a write when it starts, and on /dev/null
    // it would fail, which is why this is a real file. The throwaway HOME is
    // for a git older than 2.32: it ignores the variable and writes there.
    git(scratch, { ...process.env, HOME: scratch }, 'config', '--global', 'tangleclaw.probe', 'written');
    assert.match(fs.readFileSync(file, 'utf8'), /probe = written/);
  });

  it('control: on a machine that signs everything, a commit and a tag fail when signing does', (t) => {
    if (process.platform === 'win32') return t.skip('the settings name a POSIX program');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: signing };
    const dir = initRepo(fs.mkdtempSync(path.join(scratch, 'signing-')), [], { env });
    assert.throws(() => git(dir, env, 'commit', '--allow-empty', '-m', 'x'), /gpg|sign/);
    git(dir, env, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'x');
    assert.throws(() => git(dir, env, 'tag', '-a', 'v1', '-m', 'x'), /gpg|sign/);
  });

  it('control: on a machine with a global hooks folder, its failing hook runs and stops the commit', (t) => {
    if (process.platform === 'win32') return t.skip('the hook is a POSIX script');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: hooks };
    const dir = initRepo(fs.mkdtempSync(path.join(scratch, 'hooks-')), [], { env });
    assert.throws(() => git(dir, env, 'commit', '--allow-empty', '-m', 'x'));
    assert.ok(fs.existsSync(hookMarker), 'the commit failed, but not because of the hook');
    fs.rmSync(hookMarker);
  });

  it('a test file that loads the helper on such a machine can commit and tag, and the hook never runs', (t) => {
    if (process.platform === 'win32') return t.skip('the settings name POSIX programs');
    // Load the helper afresh with those settings inherited, as a test file
    // there would. It leaves a sandbox behind that is as good as the first.
    process.env.GIT_CONFIG_GLOBAL = both;
    delete require.cache[require.resolve('./_temp-repo')];
    const fresh = require('./_temp-repo');
    const dir = fresh.initRepo(fs.mkdtempSync(path.join(scratch, 'isolated-')));
    git(dir, process.env, 'commit', '--allow-empty', '-m', 'x');
    git(dir, process.env, 'tag', '-a', 'v1', '-m', 'x');
    assert.equal(git(dir, process.env, 'tag').trim(), 'v1');
    assert.equal(fs.existsSync(hookMarker), false, 'the machine\'s hook ran');
  });

  it('removes its folder from the temp directory when the process ends', () => {
    const file = execFileSync(process.execPath, ['-e',
      'require(process.argv[1]); process.stdout.write(process.env.GIT_CONFIG_GLOBAL)',
      require.resolve('./_temp-repo')], { encoding: 'utf8' });
    assert.notEqual(file, process.env.GIT_CONFIG_GLOBAL, 'the child has no folder of its own, so the check below proves nothing');
    assert.equal(fs.existsSync(path.dirname(file)), false, `${path.dirname(file)} is still there`);
  });
});

describe('test/ — every `git init` and `git clone` goes through the helper (the #831 family guard)', () => {
  const TEST_DIR = __dirname;

  // The places an `init`/`clone` invocation is allowed to live, and how many
  // each may carry. `_temp-repo.js` IS the helper (one of each). `git-template.test.js`
  // has one end-to-end case whose subject is the template mechanism itself; it
  // sandboxes its own global config and must keep reading a template.
  const SANCTIONED = {
    '_temp-repo.js': 2,
    'git-template.test.js': 1
  };
  // This file is not scanned: it holds the scanner's own fixture strings and
  // the sandboxed control case above, both of which name the command on
  // purpose. Its one real `git init` runs under a private global config.
  const SELF = path.basename(__filename);

  // The PROPERTY: no test reads the machine's git template. Every way git can
  // do that is a subcommand — `init` or `clone` — so the scanner keys on the
  // subcommand wherever it appears, not on one call syntax. The first version
  // pinned two syntaxes and stayed green over four survivors (a local
  // `git(cmd)` wrapper, and clones); this list is what it missed, kept so the
  // next shape is added here rather than discovered by the next flake.
  const SHAPES = [
    // a command string: execSync('git init …'), a `git clone …` template
    // literal, or such a string assembled in an array and joined later
    /['"`]git (init|clone)(\s|['"`])/,
    // an argv whose subcommand is init/clone, with any -c/--flag elements
    // before it: execFileSync('git', ['init', …]) or ['-c', 'x=y', 'init', …],
    // or a `-C <dir>` pair: execFileSync('git', ['-C', dir, 'init', '-q'])
    // (elements before the subcommand must look like options — `-x`,
    // `key=value`, or the expression `-C` takes — so a commit MESSAGE of
    // "init" is not a match, with or without `-C`)
    /\bgit['"],\s*\[(?:\s*(?:['"]-C['"]\s*,\s*(?:[A-Za-z_$][\w$.]*(?:\([^()]*\))?|'[^']*'|"[^"]*"|`[^`]*`)|['"](?:-[^'"]*|[^'"]*=[^'"]*)['"])\s*,)*\s*['"](init|clone)['"]/,
    // a local wrapper: const git = (cmd) => execSync(`git ${cmd}`); git('init -q')
    /\bgit\s*\(\s*['"`](init|clone)(\s|['"`])/,
    // a wrapper returned by a call and called at once, whatever its name:
    // const at = (cwd) => (...args) => execFileSync('git', args, { cwd });
    // at(dir)('init', '--bare', remote)
    // A wrapper called directly by its name — run('init'), git(dir, 'init'),
    // git(dir, ['clone', …]), run(['init', …]) — is found by the per-file
    // pass below, keyed on the wrapper's definition; matching every call
    // whose argument is 'init' would also hit a temp directory named 'clone',
    // so that shape stays out of this list. Still invisible to this scanner:
    // a subcommand held in a variable (git(dir, sub)); a wrapper whose body
    // does anything before `return exec*('git', …)`; a wrapper imported from
    // another module; an argv the wrapper spreads from an array it was given;
    // a leading argument with nested calls (path.join(a, b(c))); and a call
    // split across lines.
    /\)\s*\(\s*['"`](init|clone)(\s|['"`])/,
    // the workaround the helper replaces: a second isolation path is a second
    // place to forget
    /init\.templateDir=/
  ];

  // A git wrapper, keyed on its definition: only a name defined in the same
  // file as `exec*('git', <argv>)` with argv built from a parameter is treated
  // as git, so `mk('clone')` or a wrapper around another program called with
  // 'init' is not a match. The argv may be any of its parameters:
  //   run = (...args) => execFileSync('git', ['-C', dir, ...args], …
  //   function git(cwd, ...args) { return execFileSync('git', args, …
  //   function git(dir, ...args) { return execFileSync('git', ['-C', dir, ...args], …
  //   function git(cwd, args, env = {}) { return execFileSync('git', args, …
  //   const run = (args) => execFileSync('git', args, …
  // Matched over the file's text rather than line by line, because a
  // function body's `return` usually sits on the line after its signature.
  // Groups: function name, function params, arrow name, arrow params, argv.
  const GIT_PARAM_WRAPPER_DEF = new RegExp(
    '(?<![\\w$.])(?:function\\s+([A-Za-z_$][\\w$]*)\\s*\\(([^()]*)\\)\\s*\\{\\s*return\\s+'
    + '|(?:(?:const|let|var)\\s+)?([A-Za-z_$][\\w$]*)\\s*=\\s*\\(([^()]*)\\)\\s*=>\\s*(?:\\{\\s*return\\s+)?)'
    + '(?:[A-Za-z_$][\\w$]*\\.)*exec\\w*\\(\\s*[\'"`]git[\'"`]\\s*,\\s*(\\[[^\\]]*\\]|[A-Za-z_$][\\w$]*)',
    'g'
  );

  // One argument expression before the subcommand: a name or member chain,
  // optionally called with flat arguments, or a string literal.
  const CALL_ARG = '(?:[A-Za-z_$][\\w$.]*(?:\\([^()]*\\))?|\'[^\']*\'|"[^"]*"|`[^`]*`)';

  /**
   * Where a parameterised git wrapper takes its argv: which parameter, and
   * whether the call passes the subcommand bare (a rest parameter) or as the
   * first element of an array.
   *
   * @param {string} params - The definition's parameter list
   * @param {string} argv - The expression it hands git as argv
   * @returns {{position: number, rest: boolean}|null} null when the argv is not
   *   built from a parameter, so the definition is not a call-through wrapper
   */
  function argvParameter(params, argv) {
    const names = params.split(',').map((p) => p.trim()).filter(Boolean)
      .map((p) => ({ rest: p.startsWith('...'), name: p.replace(/^\.\.\./, '').split('=')[0].trim() }));
    if (/^\[/.test(argv)) {
      // An array argv may spread several things — ['-C', dir, ...extra, ...args]
      // — so look at every spread, not the first: the one that is the
      // wrapper's rest parameter is where the call's subcommand lands.
      const spreads = [...argv.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
      const position = names.findIndex((p) => p.rest && spreads.includes(p.name));
      return position < 0 ? null : { position, rest: true };
    }
    const position = names.findIndex((p) => p.name === argv);
    if (position < 0) return null;
    // A rest parameter handed over as argv is called bare; a plain one is
    // called with an array.
    return { position, rest: names[position].rest };
  }

  /**
   * The shape of a call to a parameterised git wrapper that makes a
   * repository: the leading arguments, then `'init'`/`'clone'` bare for a rest
   * parameter or as an array's first element otherwise.
   *
   * @param {string} name - Wrapper identifier, as defined in the file
   * @param {{position: number, rest: boolean}} where - From argvParameter
   * @returns {RegExp} Pattern for a call of that wrapper
   */
  function paramWrapperCallShape(name, where) {
    const escaped = name.replace(/\$/g, '\\$');
    const leading = `(?:\\s*${CALL_ARG}\\s*,)`.repeat(where.position);
    const sub = where.rest
      ? `\\s*['"\`](init|clone)(\\s|['"\`])`
      : `\\s*\\[\\s*['"\`](init|clone)['"\`]`;
    return new RegExp(`(?<![\\w$.])${escaped}\\s*\\(${leading}${sub}`);
  }

  /**
   * Count the lines in a file that make a repository — `git init` or
   * `git clone` in any of the shapes above, or through a git wrapper the file
   * defines by name, with or without leading arguments such as the
   * directory — ignoring comments and test titles.
   *
   * @param {string} file - Absolute path
   * @returns {string[]} The offending lines, trimmed
   */
  function gitInitInvocations(file) {
    const lines = fs.readFileSync(file, 'utf8').split('\n')
      .map((l) => l.trim())
      .filter((l) => !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'))
      .filter((l) => !/^(describe|it|test)\(/.test(l));
    const shapes = [...SHAPES];
    for (const m of lines.join('\n').matchAll(GIT_PARAM_WRAPPER_DEF)) {
      const where = argvParameter(m[2] ?? m[4], m[5]);
      if (where) shapes.push(paramWrapperCallShape(m[1] ?? m[3], where));
    }
    return lines.filter((l) => shapes.some((re) => re.test(l)));
  }

  it('no test file makes a repository on its own — only the helper and the sanctioned template test', () => {
    const found = {};
    for (const name of fs.readdirSync(TEST_DIR)) {
      if (!name.endsWith('.js') || name === SELF) continue;
      const hits = gitInitInvocations(path.join(TEST_DIR, name));
      if (hits.length > 0) found[name] = hits;
    }
    const offenders = Object.entries(found)
      .filter(([name, hits]) => (SANCTIONED[name] || 0) < hits.length)
      .map(([name, hits]) => `${name}:\n    ${hits.join('\n    ')}`);
    assert.deepEqual(offenders, [],
      'a bare `git init` or `git clone` inherits the machine\'s global template dir, which TangleClaw '
      + 'rewrites under the running suite (#831). Call initRepo()/cloneRepo() from test/_temp-repo.js instead.');
  });

  it('the sanctioned sites are still present — a stale allowance would let one new site in unnoticed', () => {
    for (const [name, allowed] of Object.entries(SANCTIONED)) {
      const hits = gitInitInvocations(path.join(TEST_DIR, name));
      assert.equal(hits.length, allowed, `${name} was expected to carry exactly ${allowed} git init invocation(s)`);
    }
  });

  it('the scanner recognises every shape — string, argv (with -c prefix), wrapper, returned wrapper, clone, templateDir — and ignores comments and titles', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scan-'));
    try {
      const f = path.join(dir, 'x.js');
      const ignored = [
        '// a comment about `git init` is fine',
        ' * so is a JSDoc line mentioning git init',
        "it('runs `git init` somewhere', () => {",
        "describe('git init picks up the hook', () => {"
      ];
      const matches = [
        "execSync('git init -q', { cwd });",
        "execFileSync('git', ['init', '--template=', '-q'], { cwd });",
        'execFileSync("git", ["init"], { cwd });',
        "const setup = ['git init -q -b main', 'git config user.name t'];",
        "execFileSync('git', ['-c', 'init.templateDir=', 'init', '-q', root]);",
        "git('init -q .');",
        "git(`clone ${src} dest`);",
        "execSync(`git clone -q ${JSON.stringify(remote)} cloned`);",
        "execFileSync('git', ['clone', '--quiet', '--depth', '1', src, dest]);",
        "at(dir)('init', '--quiet', '--bare', '--initial-branch=main', remote);",
        "at(dir)('clone', '--quiet', remote, clone);"
      ];
      const clean = [
        "at(dir)('config', 'user.name', 't');",
        "at(dir)('status');",
        "execSync('git status');",
        "execSync('git initialise-nothing');",
        "git('config user.name t');",
        "execFileSync('git', ['-c', 'user.name=t', 'commit', '-m', 'x']);",
        "execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'init'], { cwd: repo });"
      ];
      fs.writeFileSync(f, [...ignored, ...matches, ...clean].join('\n'));
      assert.deepEqual(gitInitInvocations(f), matches);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the scanner sees a `-C <dir>` argv and a named git wrapper, keyed on the wrapper\'s definition', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scan-'));
    try {
      const f = path.join(dir, 'x.js');
      const definitions = [
        "const run = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', env: GIT_ENV });",
        "const g = (...a) => execFileSync('git', a, { cwd });",
        "const npm = (...args) => execFileSync('npm', args, { cwd });"
      ];
      const ignored = [
        "// run('init') is how this file used to make its repo",
        "it('run(\\'init\\') makes a repo', () => {"
      ];
      const matches = [
        "execFileSync('git', ['-C', dir, 'init', '-q']);",
        "require('node:child_process').execFileSync('git', ['-C', projPath, 'init', '-q']);",
        "execFileSync('git', ['-c', 'k=v', '-C', dir, 'clone', src, dest]);",
        "execFileSync('git', ['-C', path.join(root, 'sub'), 'init']);",
        "execFileSync('git', ['-C', '/tmp/x', 'init']);",
        "run('init', '-q', '-b', 'main');",
        "run('clone', src, dest);",
        "g('init');"
      ];
      const clean = [
        "execFileSync('git', ['-C', dir, 'commit', '-m', 'init']);",
        "execFileSync('git', ['-C', dir, 'status']);",
        "run('config', 'user.email', 'guard@test.invalid');",
        "run('commit', '-q', '-m', 'init');",
        "g('add', '-A');",
        "npm('init', '-y');",
        "mk('clone');",
        "helper.run('init');"
      ];
      fs.writeFileSync(f, [...definitions, ...ignored, ...matches, ...clean].join('\n'));
      assert.deepEqual(gitInitInvocations(f), matches);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the scanner sees a git wrapper that takes the directory first or an argv array, keyed on its definition', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scan-'));
    try {
      const f = path.join(dir, 'x.js');
      // Each wrapper is defined the way the suite defines them, the body's
      // `return` on the line after the signature included.
      const definitions = [
        'function git(cwd, ...args) {',
        "  return childProcess.execFileSync('git', args, {",
        '    cwd, encoding: \'utf8\'',
        '  });',
        '}',
        'function gitC(dir, ...args) {',
        "  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });",
        '}',
        'function gitA(cwd, args, env = {}) {',
        "  return execFileSync('git', args, { cwd, env: { ...process.env, ...env } });",
        '}',
        "const g2 = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });",
        "const run = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });",
        // more than one spread: the rest parameter is not the first of them
        "const runE = (...args) => execFileSync('git', ['-C', dir, ...extra, ...args], { cwd });",
        'function gitE(dir, ...args) {',
        "  return execFileSync('git', ['-C', dir, ...EXTRA_ARGS, ...args], { encoding: 'utf8' });",
        '}',
        // spreads nothing it was given, so it is not a call-through wrapper
        "const runN = (...args) => execFileSync('git', [...EXTRA_ARGS], { cwd });",
        "const npm = (cwd, ...a) => execFileSync('npm', a, { cwd });",
        'const git2 = fakeGit({ status: \'\' });'
      ];
      const ignored = [
        "// git(dir, 'init') is how this file used to make its repo",
        "it('git(dir, [\\'clone\\']) makes a clone', () => {"
      ];
      const matches = [
        "git(base, 'init', '-q', '--bare', '-b', 'main', origin);",
        "git(root, 'clone', '-q', bare, a);",
        "gitC(dir, 'init');",
        "gitA(tmpDir, ['init', '-q', '--bare', bare]);",
        "gitA(root, ['clone', '-q', src, dest]);",
        "g2(path.join(root, 'w'), 'init', '-q');",
        "run(['init', '-q', '-b', 'main']);",
        "run(['clone', src, dest]);",
        "runE('init', '-q', '-b', 'main');",
        "runE('clone', src, dest);",
        "gitE(dir, 'init', '--bare', origin);",
        "gitE(root, 'clone', '-q', origin, a);"
      ];
      const clean = [
        "git(dir, 'commit', '-q', '-m', 'init');",
        "gitA(dir, ['commit', '-m', 'init']);",
        "run(['commit', '-q', '-m', 'init']);",
        "run(['config', 'user.name', 'init']);",
        "mk(dir, 'clone');",
        "npm(dir, 'init', '-y');",
        "git2(dir, 'init');",
        "helper.run(['init']);",
        "other.git(dir, 'init');",
        "runE('commit', '-q', '-m', 'init');",
        "gitE(dir, 'status');",
        "runN('init');"
      ];
      fs.writeFileSync(f, [...definitions, ...ignored, ...matches, ...clean].join('\n'));
      assert.deepEqual(gitInitInvocations(f), matches);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
