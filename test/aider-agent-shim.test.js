'use strict';

/**
 * #3434: lib/aider-agent-shim.js (config validation, argv/env construction,
 * pre-warm planning) and scripts/tc-aider-agent.py (its dry-run plan, tool
 * guards, and one full turn against a stub OpenAI-compatible server on
 * loopback). No real model, Aider or Ollama is ever contacted.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const shim = require('../lib/aider-agent-shim');
const wake = require('../lib/medusa-wake');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, shim.SCRIPT_RELPATH);
const ARCHITECT = 'ollama_chat/deepseek-r1:32b';
const EDITOR = 'ollama_chat/qwen2.5-coder:32b-instruct-q8_0';
const DUAL = Object.freeze({
  model: ARCHITECT,
  editorModel: EDITOR,
  editorEditFormat: 'editor-diff',
  ollamaApiBase: 'http://monad.local:11434/'
});

describe('validateAgentConfig', () => {
  it('accepts a dual-model Ollama config and normalizes its endpoint and context size', () => {
    const res = shim.validateAgentConfig(DUAL);
    assert.equal(res.ok, true, res.errors.join('; '));
    assert.equal(res.config.ollamaApiBase, 'http://monad.local:11434');
    assert.equal(res.config.apiBase, 'http://monad.local:11434/v1');
    assert.equal(res.config.numCtx, shim.DEFAULT_NUM_CTX);
    assert.equal(res.config.editorModel, EDITOR);
  });

  it('keeps an explicit OpenAI-compatible apiBase over the Ollama default', () => {
    const res = shim.validateAgentConfig({ model: 'deepseek-v3', apiBase: 'https://router.lan/v1' });
    assert.equal(res.ok, true);
    assert.equal(res.config.apiBase, 'https://router.lan/v1');
    assert.equal(res.config.ollamaApiBase, null);
  });

  const refusals = [
    ['a missing model', { ollamaApiBase: 'http://h:1' }, /model must be/],
    ['a model id that would read as a flag', { model: '--yes-always', ollamaApiBase: 'http://h:1' }, /model must be/],
    ['an editor format without an editor model', { model: 'm', editorEditFormat: 'diff', ollamaApiBase: 'http://h:1' }, /needs editorModel/],
    ['an unknown editor format', { ...DUAL, editorEditFormat: 'rewrite' }, /editorEditFormat must be one of/],
    ['a non-http endpoint', { model: 'm', apiBase: 'file:///etc/passwd' }, /http or https/],
    ['an endpoint with embedded credentials', { model: 'm', apiBase: 'https://u:secret@router.lan/v1' }, /must not embed credentials/],
    ['no endpoint at all', { model: 'm' }, /set ollamaApiBase/],
    ['an out-of-range context size', { ...DUAL, numCtx: 512 }, /numCtx must be an integer/],
    ['a non-boolean noPrewarm', { ...DUAL, noPrewarm: 'yes' }, /noPrewarm must be a boolean/]
  ];
  for (const [label, config, re] of refusals) {
    it(`refuses ${label}`, () => {
      const res = shim.validateAgentConfig(config);
      assert.equal(res.ok, false);
      assert.equal(res.config, null);
      assert.match(res.errors.join('; '), re);
    });
  }

  it('refuses a model id with a trailing or embedded newline, in the shim and in the interpreter', () => {
    const shapes = ['m\n', 'ollama_chat/x:1\n', 'm\r\n', '\nm', 'm\nx'];
    for (const model of shapes) assert.equal(shim.validateAgentConfig({ model, apiBase: 'http://h/v1' }).ok, false, JSON.stringify(model));
    const py = runPython([
      'out = []',
      'for m in data:',
      '    try:',
      '        agent.validate_model(m, "--model"); out.append("ok")',
      '    except ValueError:',
      '        out.append("refused")',
      'print(json.dumps(out))'
    ].join('\n'), shapes);
    assert.deepEqual(py, shapes.map(() => 'refused'));
    assert.throws(() => execFileSync('python3', [SCRIPT, '--model', 'm\n', '--api-base', 'http://h/v1', '--dry-run'], { stdio: 'pipe' }),
      (err) => err.status !== 0 && /--model must match/.test(String(err.stderr)));
  });

  it('refuses a non-object config', () => {
    assert.equal(shim.validateAgentConfig(null).ok, false);
    assert.equal(shim.validateAgentConfig([]).ok, false);
  });
});

describe('buildAgentCommand', () => {
  it('builds the exact interpreter argv and environment, with no shell string', () => {
    const built = shim.buildAgentCommand(DUAL, { tangleclawRoot: '/opt/tc', projectRoot: '/work/proj' });
    assert.equal(built.command, 'python3');
    assert.deepEqual(built.args, [
      '/opt/tc/scripts/tc-aider-agent.py',
      '--model', ARCHITECT,
      '--editor-model', EDITOR,
      '--editor-edit-format', 'editor-diff',
      '--ollama-api-base', 'http://monad.local:11434',
      '--api-base', 'http://monad.local:11434/v1',
      '--num-ctx', '65536',
      '--project-root', '/work/proj'
    ]);
    assert.deepEqual(built.env, { AIDER_NUM_CTX: '65536', OLLAMA_API_BASE: 'http://monad.local:11434' });
  });

  it('adds --max-steps, --no-prewarm and --dry-run only when asked', () => {
    const built = shim.buildAgentCommand({ ...DUAL, maxSteps: 7, noPrewarm: true },
      { tangleclawRoot: '/opt/tc', projectRoot: '/w', python: '/usr/bin/python3', dryRun: true });
    assert.equal(built.command, '/usr/bin/python3');
    assert.deepEqual(built.args.slice(-4), ['--max-steps', '7', '--no-prewarm', '--dry-run']);
  });

  it('throws one coded error naming every problem in an invalid config', () => {
    assert.throws(() => shim.buildAgentCommand({ model: '-x' }, { tangleclawRoot: '/a', projectRoot: '/b' }),
      (err) => err.code === 'INVALID_AIDER_AGENT_CONFIG' && err.errors.length === 2);
  });

  it('requires absolute roots', () => {
    assert.throws(() => shim.buildAgentCommand(DUAL, { tangleclawRoot: 'rel', projectRoot: '/b' }), /tangleclawRoot must be an absolute path/);
    assert.throws(() => shim.buildAgentCommand(DUAL, { tangleclawRoot: '/a' }), /projectRoot must be an absolute path/);
  });
});

describe('planPrewarm', () => {
  it('loads both models with keep_alive 24h and the configured num_ctx, provider prefix stripped', () => {
    assert.deepEqual(shim.planPrewarm({ ...DUAL, numCtx: 32768 }), [
      { url: 'http://monad.local:11434/api/generate', body: { model: 'deepseek-r1:32b', prompt: '', stream: false, keep_alive: '24h', options: { num_ctx: 32768 } } },
      { url: 'http://monad.local:11434/api/generate', body: { model: 'qwen2.5-coder:32b-instruct-q8_0', prompt: '', stream: false, keep_alive: '24h', options: { num_ctx: 32768 } } }
    ]);
  });

  it('sends one request when the architect and editor are the same model', () => {
    assert.equal(shim.planPrewarm({ ...DUAL, editorModel: ARCHITECT }).length, 1);
  });

  it('plans nothing without an Ollama host or with the pre-warm switched off', () => {
    assert.deepEqual(shim.planPrewarm({ model: 'm', apiBase: 'https://router.lan/v1' }), []);
    assert.deepEqual(shim.planPrewarm({ ...DUAL, noPrewarm: true }), []);
  });
});

describe('formatShellCommand', () => {
  it('quotes every word with the shared shellWord escaper', () => {
    const line = shim.formatShellCommand({
      command: 'python3',
      args: ['/opt/t c/script.py', '--model', "it's"],
      env: { OLLAMA_API_BASE: 'http://h:1', AIDER_NUM_CTX: '65536' }
    });
    assert.equal(line, "AIDER_NUM_CTX='65536' OLLAMA_API_BASE='http://h:1' 'python3' '/opt/t c/script.py' '--model' 'it'\\''s'");
  });

  it('survives a real shell: every word and env value arrives intact, nothing expands', () => {
    const words = ['/opt/t c/script.py', "it's", '$(id)', '`id`', '$HOME', 'a"b\\c'];
    const line = shim.formatShellCommand({ command: 'printf', args: ['%s\\n', ...words], env: { TC_PROBE: 'x y $(id)' } });
    assert.deepEqual(execFileSync('sh', ['-c', line], { encoding: 'utf8' }).split('\n').slice(0, -1), words);
    const env = shim.formatShellCommand({ command: 'printenv', args: ['TC_PROBE'], env: { TC_PROBE: "x y $(id) it's" } });
    assert.equal(execFileSync('sh', ['-c', env], { encoding: 'utf8' }), "x y $(id) it's\n");
  });
});

describe('runAgentDryRun', () => {
  it('runs the interpreter with --dry-run and the built environment, through the seam', () => {
    let seen;
    const plan = shim.runAgentDryRun(DUAL, { tangleclawRoot: '/opt/tc', projectRoot: '/w' }, {
      spawnSync: (cmd, args, opts) => { seen = { cmd, args, opts }; return { status: 0, stdout: '{"ok":1}', stderr: '' }; }
    });
    assert.deepEqual(plan, { ok: 1 });
    assert.equal(seen.cmd, 'python3');
    assert.equal(seen.args.at(-1), '--dry-run');
    assert.equal(seen.opts.env.OLLAMA_API_BASE, 'http://monad.local:11434');
  });

  it('throws with the interpreter stderr on a non-zero exit', () => {
    assert.throws(() => shim.runAgentDryRun(DUAL, { tangleclawRoot: '/opt/tc', projectRoot: '/w' }, {
      spawnSync: () => ({ status: 2, stdout: '', stderr: 'bad flag' })
    }), /exited 2: bad flag/);
  });

  it('matches the real interpreter: its dry-run plan carries the same pre-warm requests and pane contract', () => {
    const plan = shim.runAgentDryRun(DUAL, { tangleclawRoot: ROOT, projectRoot: ROOT });
    assert.deepEqual(plan.prewarm, shim.planPrewarm(DUAL));
    assert.equal(plan.chatUrl, 'http://monad.local:11434/v1/chat/completions');
    assert.deepEqual(plan.tools, ['run_shell', 'read_file', 'search_code', 'aider_architect_edit']);
    assert.deepEqual(plan.aiderArgv, [
      'aider', '--yes-always', '--no-auto-commits', '--no-gitignore', '--no-detect-urls', '--architect',
      '--model', ARCHITECT, '--editor-model', EDITOR, '--editor-edit-format', 'editor-diff',
      '--message', '<instruction>', '<files>'
    ]);
    assert.deepEqual(plan.paneContract, { prompt: '> ', working: 'Working… (esc to interrupt)', waiting: `Waiting for ${ARCHITECT}` });
  });
});

/**
 * Load the interpreter as a module in python3 and run `body` against it,
 * returning whatever `body` prints as JSON.
 * @param {string} body - Python statements; `agent` is the loaded module.
 * @param {object} [input] - JSON passed in as `data`.
 * @returns {*}
 */
function runPython(body, input = null) {
  const program = [
    'import importlib.util, json, sys',
    `spec = importlib.util.spec_from_file_location('agent', ${JSON.stringify(SCRIPT)})`,
    'agent = importlib.util.module_from_spec(spec); spec.loader.exec_module(agent)',
    'data = json.loads(sys.stdin.read())',
    body
  ].join('\n');
  return JSON.parse(execFileSync('python3', ['-c', program], { input: JSON.stringify(input), encoding: 'utf8' }));
}

describe('shim and interpreter agree', () => {
  it('accept the same edit formats and the same model id shape', () => {
    const py = runPython('print(json.dumps({"formats": list(agent.EDIT_FORMATS), "model_re": agent.MODEL_RE.pattern}))');
    assert.deepEqual(py.formats, [...shim.EDIT_FORMATS]);
    assert.equal(py.model_re, shim.MODEL_ID_RE.source);
  });

  it('strip the same provider prefixes before calling Ollama', () => {
    const ids = [ARCHITECT, EDITOR, 'ollama/llama3.3:70b', 'openai/gpt-x', 'deepseek-v3', 'other/model'];
    const py = runPython('print(json.dumps([agent.api_model_name(m) for m in data]))', ids);
    assert.deepEqual(ids.map(shim.apiModelName), py);
    assert.deepEqual(py, ['deepseek-r1:32b', 'qwen2.5-coder:32b-instruct-q8_0', 'llama3.3:70b', 'gpt-x', 'deepseek-v3', 'other/model']);
  });
});

describe('num_ctx bounds: one inclusive 2048..1048576 contract across the shim, the flag and AIDER_NUM_CTX', () => {
  /**
   * Run the interpreter's --dry-run with a controlled environment (AIDER_NUM_CTX
   * removed unless given) and report the resolved numCtx or the refusal.
   * @param {string[]} extraArgs
   * @param {Object<string, string>} [env]
   * @returns {{ok: boolean, numCtx?: number, prewarm?: number[], error?: string}}
   */
  function dryRun(extraArgs, env = {}) {
    const base = { ...process.env };
    delete base.AIDER_NUM_CTX;
    delete base.OLLAMA_API_BASE;
    try {
      const out = execFileSync('python3', [SCRIPT, '--model', 'ollama_chat/m:1', '--ollama-api-base', 'http://127.0.0.1:9', ...extraArgs, '--dry-run'],
        { env: { ...base, ...env }, encoding: 'utf8', stdio: 'pipe' });
      const plan = JSON.parse(out);
      return { ok: true, numCtx: plan.numCtx, prewarm: plan.prewarm.map((p) => p.body.options.num_ctx) };
    } catch (err) {
      return { ok: false, error: String(err.stderr) };
    }
  }

  // Python's "$" also matches before one trailing newline, so the newline
  // shapes here guard the fullmatch the validator relies on.
  const NEWLINE_SHAPES = ['4096\n', '4096\r\n', '4096\n\n', '\n4096', '40\n96', '4096\r', '\t4096'];
  const OUT_OF_CONTRACT = ['2047', '1048577', '99999999999999999999', '0', 'abc', '1_000', '+4096', ' 4096', '4096 ', '4096.0', '0x800', 'true', '',
    '４０９６', ...NEWLINE_SHAPES];

  it('parse_num_ctx accepts only ASCII digits spanning the whole value: every newline shape is refused directly', () => {
    const res = runPython([
      'out = {}',
      'for raw in data:',
      '    try:',
      '        out[raw] = agent.parse_num_ctx(raw, "x")',
      '    except ValueError:',
      '        out[raw] = "refused"',
      'print(json.dumps(out))'
    ].join('\n'), ['2048', '4096', '1048576', ...OUT_OF_CONTRACT]);
    assert.deepEqual([res['2048'], res['4096'], res['1048576']], [2048, 4096, 1048576]);
    for (const bad of OUT_OF_CONTRACT) assert.equal(res[bad], 'refused', `parse_num_ctx(${JSON.stringify(bad)}) should be refused`);
  });

  it('the shim and the interpreter declare the same bounds', () => {
    const py = runPython('print(json.dumps([agent.NUM_CTX_MIN, agent.NUM_CTX_MAX, agent.DEFAULT_NUM_CTX]))');
    assert.deepEqual(py, [shim.NUM_CTX_MIN, shim.NUM_CTX_MAX, shim.DEFAULT_NUM_CTX]);
    assert.deepEqual([shim.NUM_CTX_MIN, shim.NUM_CTX_MAX], [2048, 1048576]);
  });

  it('validateAgentConfig accepts both inclusive edges and refuses everything outside or non-integer', () => {
    for (const n of [2048, 1048576]) assert.equal(shim.validateAgentConfig({ ...DUAL, numCtx: n }).config.numCtx, n);
    for (const bad of [2047, 1048577, Number.MAX_SAFE_INTEGER, 4096.5, NaN, true, '4096', -4096]) {
      const res = shim.validateAgentConfig({ ...DUAL, numCtx: bad });
      assert.equal(res.ok, false, `numCtx ${String(bad)} should be refused`);
      assert.match(res.errors.join('; '), /numCtx must be an integer from 2048 to 1048576/);
    }
  });

  it('the --num-ctx flag accepts both edges (dry-run and pre-warm carry them) and refuses every out-of-contract value', () => {
    assert.deepEqual(dryRun(['--num-ctx', '2048']), { ok: true, numCtx: 2048, prewarm: [2048] });
    assert.deepEqual(dryRun(['--num-ctx', '1048576']), { ok: true, numCtx: 1048576, prewarm: [1048576] });
    for (const bad of OUT_OF_CONTRACT) {
      const res = dryRun([`--num-ctx=${bad}`]);
      assert.equal(res.ok, false, `--num-ctx ${JSON.stringify(bad)} should be refused`);
      assert.match(res.error, /--num-ctx must be a whole number from 2048 to 1048576/);
    }
  });

  it('AIDER_NUM_CTX accepts both edges and refuses every out-of-contract value, never falling back to the default', () => {
    assert.deepEqual(dryRun([], { AIDER_NUM_CTX: '2048' }), { ok: true, numCtx: 2048, prewarm: [2048] });
    assert.deepEqual(dryRun([], { AIDER_NUM_CTX: '1048576' }), { ok: true, numCtx: 1048576, prewarm: [1048576] });
    for (const bad of OUT_OF_CONTRACT) {
      const res = dryRun([], { AIDER_NUM_CTX: bad });
      assert.equal(res.ok, false, `AIDER_NUM_CTX=${JSON.stringify(bad)} should be refused`);
      assert.match(res.error, /AIDER_NUM_CTX must be a whole number from 2048 to 1048576/);
    }
  });

  it('flag and environment must agree when both are set; a malformed one fails even beside a valid one', () => {
    assert.match(dryRun(['--num-ctx', '4096'], { AIDER_NUM_CTX: '8192' }).error, /conflicts with AIDER_NUM_CTX=8192/);
    assert.deepEqual(dryRun(['--num-ctx', '4096'], { AIDER_NUM_CTX: '4096' }), { ok: true, numCtx: 4096, prewarm: [4096] });
    assert.match(dryRun(['--num-ctx', '4096'], { AIDER_NUM_CTX: '1048577' }).error, /AIDER_NUM_CTX must be a whole number/);
    assert.match(dryRun(['--num-ctx', '1048577'], { AIDER_NUM_CTX: '4096' }).error, /--num-ctx must be a whole number/);
    for (const shape of NEWLINE_SHAPES) {
      assert.match(dryRun(['--num-ctx', '4096'], { AIDER_NUM_CTX: shape }).error, /AIDER_NUM_CTX must be a whole number/, `valid flag beside env ${JSON.stringify(shape)}`);
      assert.match(dryRun([`--num-ctx=${shape}`], { AIDER_NUM_CTX: '4096' }).error, /--num-ctx must be a whole number/, `flag ${JSON.stringify(shape)} beside valid env`);
    }
    assert.deepEqual(dryRun([]), { ok: true, numCtx: 65536, prewarm: [65536] });
  });

  it('the shim launches the interpreter at the maximum: flag and environment it builds agree', () => {
    const plan = shim.runAgentDryRun({ ...DUAL, numCtx: shim.NUM_CTX_MAX }, { tangleclawRoot: ROOT, projectRoot: ROOT });
    assert.equal(plan.numCtx, 1048576);
    assert.deepEqual(plan.prewarm.map((p) => p.body.options.num_ctx), [1048576, 1048576]);
  });
});

describe('tc-aider-agent.py tool guards', () => {
  /**
   * A scratch project root with one file, a flag-shaped file, a directory and
   * a symlink pointing out of the project.
   * @returns {string}
   */
  function scratchRoot() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-aider-agent-'));
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'x');
    fs.writeFileSync(path.join(tmp, '-rf'), 'x');
    fs.mkdirSync(path.join(tmp, 'lib'));
    fs.symlinkSync('/etc', path.join(tmp, 'escape'));
    return tmp;
  }

  const ALLOWED = [
    'git status', 'git -C . status', 'git log --oneline -5', 'git diff origin/main', 'git checkout -b car/x',
    'git switch car/x', 'git add a.txt', 'git commit -m "fix: x"', 'git push origin car/x', 'git push -u origin car/x',
    'git fetch origin', 'git remote -v', 'git rev-parse HEAD',
    'tc start next', 'tc message read', 'tc message send peer-1 "done"', 'tc workload set working --clearance do-not-clear --summary "x y"',
    'tc control status', 'tc branch check car/x', 'tc whoami',
    'gh pr view 12', 'gh pr create --title t --body b', 'gh pr checks 12', 'gh issue view 3', 'gh run view 9',
    'gh api repos/o/r/pulls/1', 'gh api -X GET /repos/o/r',
    'node --test test/a.test.js', 'node scripts/x.js', 'npm test', 'npm run lint',
    'ls', 'ls lib', 'cat a.txt', 'head -n 5 a.txt', 'grep -n x a.txt', 'rg -n x lib', 'diff a.txt a.txt', 'find . -name x', 'wc -l a.txt', 'pwd'
  ];
  const REFUSED = {
    'not an allowed program': ['rm -rf a.txt', 'bash -c ls', 'sh x', 'python3 x.py', 'env', 'npx x', 'sudo ls', 'xargs ls', '/bin/ls', ''],
    'shell metacharacters': ['git status | cat', 'git log a;b', 'ls > out', 'cat < a.txt', 'git log $(id)', 'git log `id`', 'echo $HOME', 'ls && ls', 'git log (x)'],
    'destructive git': [
      'git reset --hard HEAD', 'git clean -fdx', 'git stash', 'git rebase main', 'git tag v1', 'git config user.name x',
      'git push --force origin x', 'git push -f', 'git push --force-with-lease', 'git push --force-if-includes', 'git push origin +main',
      'git push origin :old', 'git push --delete origin x', 'git push --tags', 'git push --mirror', 'git push --no-verify',
      'git commit --no-verify -m x', 'git branch -D x', 'git branch -m y', 'git checkout -- .', 'git checkout -B x', 'git checkout -f main',
      'git switch -C x', 'git switch --discard-changes main', 'git add -f .env', 'git restore .', 'git rm a.txt', 'git remote add x y',
      'git -c core.pager=x log', 'git --exec-path=/tmp log'
    ],
    'gh mutations': [
      'gh pr merge 3', 'gh pr close 3', 'gh pr comment 3 -b x', 'gh issue close 1', 'gh auth token', 'gh secret list',
      'gh release create v1', 'gh repo delete x', 'gh workflow run x', 'gh api -X POST repos/x', 'gh api -XPATCH x',
      'gh api --method=DELETE x', 'gh api --method PUT x', 'gh api repos/x -f a=b', 'gh api repos/x -F a=@f', 'gh api repos/x --input body.json',
      'gh api repos/x --raw-field a=b'
    ],
    'tc writes outside the workflow': [
      'tc finalize --reason x', 'tc rotation prepare', 'tc ports lease', 'tc control hold a b', 'tc control stop a b',
      'tc control release a 1 b c', 'tc candidate submit', 'tc docs attest x', 'tc wrap', 'tc start', 'tc workload clear', ''.concat('tc')
    ],
    'code-running flags': [
      'node -e 1', 'node --eval=1', 'node -p 1', 'node --require=x a.js', 'node -r x a.js', 'node --import x a.js',
      'node --inspect-brk a.js', 'node', 'npm install x', 'npm exec x', 'npm publish', 'npm ci',
      'rg --pre cat x', 'rg --pre-glob x y', 'rg -z x', 'find . -delete', 'find . -exec rm {} +', 'find . -fprint out'
    ],
    'paths outside the project': [
      'ls /', 'cat /etc/passwd', 'cat ../outside', 'find / -name x', 'grep -r x /', 'git -C / status', 'cat ~/.ssh/id_rsa',
      'cat escape/hosts', 'diff a.txt /etc/hosts', 'grep --file=/etc/passwd x', 'gh pr create --body-file /etc/passwd', 'head lib/../../x'
    ]
  };

  it('allows the governed workflow commands and refuses every class the policy covers', () => {
    const tmp = scratchRoot();
    try {
      const all = [...ALLOWED, ...Object.values(REFUSED).flat()];
      const verdicts = runPython([
        'out = {}',
        'for cmd in data["commands"]:',
        '    try:',
        '        agent.check_command(cmd, data["root"]); out[cmd] = "ok"',
        '    except agent.ToolRefused as err:',
        '        out[cmd] = "refused: " + str(err)',
        'print(json.dumps(out))'
      ].join('\n'), { root: tmp, commands: all });
      for (const cmd of ALLOWED) assert.equal(verdicts[cmd], 'ok', cmd);
      for (const [kind, cmds] of Object.entries(REFUSED)) {
        for (const cmd of cmds) assert.match(verdicts[cmd], /^refused: /, `${kind}: expected refusal of ${JSON.stringify(cmd)}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('confines paths to the project root, symlinks included, and never yields a flag-shaped path', () => {
    const tmp = scratchRoot();
    try {
      const res = runPython([
        'root = data["root"]; out = {}',
        'for p in ["a.txt", "../x", "/etc/passwd", "escape/hosts", "missing.txt"]:',
        '    try:',
        '        agent.confine_path(root, p); out[p] = "ok"',
        '    except agent.ToolRefused as err:',
        '        out[p] = "refused: " + str(err)',
        'out["new-file-allowed"] = agent.confine_path(root, "new.txt", must_exist=False).endswith("new.txt")',
        'out["cli"] = agent.as_cli_path(root, agent.confine_path(root, "-rf"))',
        'print(json.dumps(out))'
      ].join('\n'), { root: tmp });
      assert.equal(res['a.txt'], 'ok');
      assert.match(res['../x'], /outside the project root/);
      assert.match(res['/etc/passwd'], /outside the project root/);
      assert.match(res['escape/hosts'], /outside the project root/);
      assert.match(res['missing.txt'], /does not exist/);
      assert.equal(res['new-file-allowed'], true);
      assert.equal(res.cli, './-rf');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('gives aider_architect_edit the same confinement, refusing escapes, directories and oversized calls without starting Aider', () => {
    const tmp = scratchRoot();
    try {
      const res = runPython([
        'args = agent.parse_args(["--model", "m", "--api-base", "http://127.0.0.1:9/v1", "--project-root", data["root"]])',
        'a = agent.Agent(args)',
        'def edit(files, instruction="change it"):',
        '    return a.call_tool("aider_architect_edit", json.dumps({"instruction": instruction, "files": files}))',
        'print(json.dumps({',
        '  "escape": edit(["escape/hosts"]), "parent": edit(["../x.js"]), "absolute": edit(["/etc/hosts"]),',
        '  "dir": edit(["lib"]), "empty": edit([]), "too_many": edit(["f%d" % i for i in range(51)]),',
        '  "long": edit(["a.txt"], "x" * 20001), "not_list": a.call_tool("aider_architect_edit", json.dumps({"instruction": "x", "files": "a.txt"}))',
        '}))'
      ].join('\n'), { root: tmp });
      assert.match(res.escape, /^refused: .*outside the project root/);
      assert.match(res.parent, /^refused: .*outside the project root/);
      assert.match(res.absolute, /^refused: .*outside the project root/);
      assert.match(res.dir, /^refused: .*is a directory/);
      assert.match(res.empty, /^refused: files must be/);
      assert.match(res.too_many, /^refused: at most 50 files/);
      assert.match(res.long, /^refused: instruction is longer than/);
      assert.match(res.not_list, /^refused: files must be/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('masks credentials in tool output: secret-named env values and known token shapes', () => {
    const sample = [
      'gh token ghp_abcdefghijklmnopqrstuvwxyz0123456789 and github_pat_11ABCDEFG0123456789_abcdefghij',
      'key sk-proj-abcdefghijklmnop1234',
      'Authorization: Bearer abc.def.ghi',
      'curl -H "authorization: token zzz"',
      'remote https://bot:hunter2@github.com/o/r.git',
      'export GITHUB_TOKEN=plainvalue',
      'DB_PASSWORD: s3cret value',
      'my env value is service-secret-value-123',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----',
      'an ordinary line about tokenization stays'
    ].join('\n');
    const out = runPython('print(json.dumps(agent.redact(data["text"], {"FAKE_SERVICE_TOKEN": "service-secret-value-123", "HOME": "/home/x"})))',
      { text: sample });
    for (const secret of ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'github_pat_11ABCDEFG0123456789_abcdefghij', 'sk-proj-abcdefghijklmnop1234',
      'abc.def.ghi', 'zzz', 'hunter2', 'plainvalue', 's3cret', 'service-secret-value-123', 'AAAA']) {
      assert.ok(!out.includes(secret), `leaked ${secret}:\n${out}`);
    }
    assert.match(out, /https:\/\/\[REDACTED\]@github\.com/);
    assert.match(out, /an ordinary line about tokenization stays/);
  });

  it('caps per-call timeouts and output size', () => {
    const res = runPython('print(json.dumps({"big": agent.clamp_timeout(99999), "zero": agent.clamp_timeout(0), "neg": agent.clamp_timeout(-5), "bad": agent.clamp_timeout("x"), "cut": agent.truncate("a" * 50, 10)}))');
    assert.deepEqual([res.big, res.zero, res.neg, res.bad], [600, 120, 1, 120]);
    assert.equal(res.cut, 'aaaaaaaaaa\n[... truncated 40 characters]');
  });

  it('refuses at startup a flag-shaped model id, a credentialed endpoint and out-of-range caps', () => {
    const cases = [
      [['--model=-x', '--dry-run'], /--model must match/],
      [['--model', 'm', '--api-base', 'https://u:p@h/v1', '--dry-run'], /must not embed credentials/],
      [['--model', 'm', '--api-base', 'ftp://h/v1', '--dry-run'], /absolute http\(s\) URL/],
      [['--model', 'm', '--api-base', 'http://h/v1', '--max-output', '999999', '--dry-run'], /--max-output must be between/],
      [['--model', 'm', '--api-base', 'http://h/v1', '--edit-timeout', '0', '--dry-run'], /--edit-timeout must be between/],
      [['--model', 'm', '--api-base', 'http://h/v1', '--max-steps', '0', '--dry-run'], /--max-steps must be between/]
    ];
    for (const [args, re] of cases) {
      assert.throws(() => execFileSync('python3', [SCRIPT, ...args], { stdio: 'pipe' }),
        (err) => err.status !== 0 && re.test(String(err.stderr)), args.join(' '));
    }
  });

  it('pre-warm returns at once on a daemon thread and records a failure instead of raising', () => {
    const res = runPython([
      'import time',
      'log = []',
      'reqs = agent.prewarm_requests("http://127.0.0.1:9", ["ollama_chat/a:1", "ollama_chat/b:2"], 65536)',
      't0 = time.monotonic(); th = agent.start_prewarm(reqs, log.append); started = time.monotonic() - t0',
      'th.join(20)',
      'print(json.dumps({"daemon": th.daemon, "alive": th.is_alive(), "started_fast": started < 1.0, "log": log}))'
    ].join('\n'));
    assert.equal(res.daemon, true);
    assert.equal(res.alive, false);
    assert.equal(res.started_fast, true);
    assert.equal(res.log.length, 2);
    for (const line of res.log) assert.match(line, /^pre-warm of (a:1|b:2) failed: /);
  });

  it('dry-run opens no socket and starts no process (checked with a Python audit hook)', () => {
    const res = runPython([
      'import runpy',
      'events = []',
      'WATCH = ("subprocess.Popen", "os.system", "os.posix_spawn", "os.exec", "os.fork", "os.spawn", "socket.connect", "socket.getaddrinfo", "urllib.Request", "http.client.connect")',
      'sys.addaudithook(lambda ev, a: events.append(ev) if ev in WATCH else None)',
      `sys.argv = [${JSON.stringify(SCRIPT)}, "--model", "ollama_chat/deepseek-r1:32b", "--editor-model", "ollama_chat/qwen2.5-coder:32b-instruct-q8_0", "--ollama-api-base", "http://127.0.0.1:9", "--dry-run"]`,
      'import io, contextlib',
      'buf = io.StringIO(); code = 0',
      'with contextlib.redirect_stdout(buf):',
      '    try:',
      `        runpy.run_path(${JSON.stringify(SCRIPT)}, run_name="__main__")`,
      '    except SystemExit as e:',
      '        code = e.code',
      'plan = json.loads(buf.getvalue())',
      'print(json.dumps({"events": events, "code": code, "prewarm": len(plan["prewarm"])}))'
    ].join('\n'));
    assert.deepEqual(res, { events: [], code: 0, prewarm: 2 });
  });
});

describe('tc-aider-agent.py turn loop against a stub endpoint', () => {
  let server;
  let base;
  let tmp;
  const generate = [];
  const chat = [];

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-aider-agent-turn-'));
    fs.writeFileSync(path.join(tmp, 'README.md'), 'hello world\n');
    let prewarmed;
    const prewarmDone = new Promise((resolve) => { prewarmed = resolve; });
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', async () => {
        const body = JSON.parse(raw || '{}');
        if (req.url === '/api/generate') {
          generate.push(body);
          if (generate.length === 2) prewarmed();
          res.end('{}');
          return;
        }
        if (req.url !== '/v1/chat/completions') { res.statusCode = 404; res.end('{}'); return; }
        chat.push(body);
        // Hold the first reply until both pre-warm requests have arrived, so
        // the assertions below never race the interpreter's background thread.
        await Promise.race([prewarmDone, new Promise((r) => setTimeout(r, 10000))]);
        const message = chat.length === 1
          ? { role: 'assistant', content: null, tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path": "README.md"}' } },
            { id: 'c2', type: 'function', function: { name: 'run_shell', arguments: '{"command": "git reset --hard"}' } }
          ] }
          : { role: 'assistant', content: 'Summary: the README says hello world.' };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message }] }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('pre-warms both models, runs the tools, answers, and returns to a bare prompt the Aider wake profile reads correctly', async () => {
    const built = shim.buildAgentCommand({ ...DUAL, ollamaApiBase: base }, { tangleclawRoot: ROOT, projectRoot: tmp });
    const child = spawn(built.command, built.args, { env: { ...process.env, ...built.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.stdin.end('Summarize the README\n');
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error(`interpreter hung; stdout so far:\n${stdout}`)); }, 30000);
      child.on('close', (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 0, stderr);

    // Pre-warm: both models, pinned for 24h at the configured context.
    assert.deepEqual(generate.map((b) => b.model).sort(), ['deepseek-r1:32b', 'qwen2.5-coder:32b-instruct-q8_0']);
    for (const b of generate) {
      assert.equal(b.keep_alive, '24h');
      assert.deepEqual(b.options, { num_ctx: 65536 });
    }

    // Chat: bare model name, all four tools offered, the tool results fed back.
    assert.equal(chat.length, 2);
    assert.equal(chat[0].model, 'deepseek-r1:32b');
    assert.deepEqual(chat[0].tools.map((t) => t.function.name), ['run_shell', 'read_file', 'search_code', 'aider_architect_edit']);
    const toolReplies = chat[1].messages.filter((m) => m.role === 'tool');
    assert.equal(toolReplies.length, 2);
    assert.match(toolReplies[0].content, /^1\thello world$/);
    assert.match(toolReplies[1].content, /^refused: git reset is not allowed/);

    // Pane: the turn shows its working row, a measured busy row before each
    // model call, the answer, then a bare prompt.
    assert.match(stdout, /Working… \(esc to interrupt\)/);
    assert.equal((stdout.match(/^Waiting for ollama_chat\/deepseek-r1:32b$/gm) || []).length, 2);
    assert.match(stdout, /Summary: the README says hello world\./);

    const lines = stdout.split('\n');
    // Built from the committed engine profile, not the store-backed
    // ENGINE_WAKE_PROFILES getter, so the check never depends on a local store.
    const aider = wake._buildWakeProfiles([JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'engines', 'aider.json'), 'utf8'))]).aider;
    assert.ok(aider && aider.promptRe, 'the committed Aider profile declares a wake block');
    const busyAt = lines.findIndex((l) => l.startsWith('Waiting for '));
    assert.equal(wake._assessPane(lines.slice(0, busyAt + 1), aider, null).idle, false, 'a model call in flight reads busy');
    const workingAt = lines.findIndex((l) => l.includes('Working…'));
    assert.equal(wake._assessPane(lines.slice(0, workingAt + 1), aider, null).idle, false, 'the working row reads busy');
    const lastPrompt = lines.lastIndexOf('> ');
    assert.ok(lastPrompt > busyAt, 'the turn ends back at a prompt');
    assert.deepEqual(wake._assessPane(lines.slice(0, lastPrompt + 1), aider, null), { idle: true, reason: 'at-prompt' });
  });
});

describe('tc-aider-agent.py loop caps against a stub endpoint that never stops calling tools', () => {
  let server;
  let base;
  let tmp;
  const chat = [];

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-aider-agent-caps-'));
    fs.writeFileSync(path.join(tmp, 'README.md'), 'hello\n');
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        if (req.url !== '/v1/chat/completions') { res.statusCode = 404; res.end('{}'); return; }
        chat.push(JSON.parse(raw));
        const tool_calls = Array.from({ length: 30 }, (_, i) => ({
          id: `c${chat.length}-${i}`, type: 'function', function: { name: 'read_file', arguments: '{"path": "README.md"}' }
        }));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls } }] }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('runs at most 50 tool calls per turn and stops after --max-steps model calls', async () => {
    const built = shim.buildAgentCommand({ model: 'deepseek-v3', apiBase: `${base}/v1`, maxSteps: 3 }, { tangleclawRoot: ROOT, projectRoot: tmp });
    const child = spawn(built.command, built.args, { env: { ...process.env, ...built.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.stdin.end('loop forever\n');
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error(`interpreter hung; stdout so far:\n${stdout}`)); }, 30000);
      child.on('close', (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 0, stderr);
    assert.equal(chat.length, 3, 'one model call per step, three steps');
    assert.equal((stdout.match(/^· read_file /gm) || []).length, 50, 'exactly 50 tool calls ran');
    const sent = chat[2].messages.filter((m) => m.role === 'tool');
    assert.equal(sent.length, 60);
    assert.equal(sent.filter((m) => /^refused: tool-call cap of 50 per turn/.test(m.content)).length, 10);
    assert.match(stdout, /Stopped after 3 steps without a final answer\./);
    assert.equal(stdout.split('\n').at(-2), '> ', 'the pane returns to a bare prompt');
  });
});
