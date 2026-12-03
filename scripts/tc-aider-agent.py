#!/usr/bin/env python3
"""TangleClaw's agentic interpreter for Aider on local open-weight hosts (#3434).

Raw interactive Aider stops at every "Run shell command? (Y)es/(N)o" prompt,
so it cannot carry a multi-step workflow (tc start, git, node --test, gh)
unattended. This interpreter runs its own tool-calling loop against an
OpenAI-compatible /v1/chat/completions endpoint (Ollama on a LAN GPU host, or
any router), executes bounded tools itself, and hands file edits to a headless
one-shot Aider run, so the pane never blocks on a confirmation.

Pane contract (what lib/medusa-wake.js reads for an Aider pane):
  at rest       the last row is a bare "> " prompt (the Aider wake profile's
                promptPattern ^> ?$)
  during a turn "Working… (esc to interrupt)" is printed when the turn starts
                and "Waiting for <model>" before every model request (the
                profile's measured busyMarker); no prompt row is shown until
                the turn ends
Ctrl-C interrupts the turn in flight and returns to the prompt.

Standard library only, so it runs on any host that has python3.

Tool guards: commands run as argv with no shell; each allowed program has a
policy over its subcommands and flags (git without history rewrites or
discards, gh read-only plus opening a pull request, tc limited to the governed
workflow's verbs); every path argument must resolve inside the project root,
symlinks included; calls, output and tool calls per turn are capped; and tool
output has credentials masked before the model or the pane sees it. These are
a guardrail against a model's mistakes, not a sandbox: an allowed program such
as node or npm can still run project code. Run it only where the Aider
engine's own "yesAlways" posture is acceptable.
"""

import argparse
import http.client
import json
import os
import re
import shlex
import subprocess
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request

WORKING_ROW = 'Working… (esc to interrupt)'
PROMPT = '> '
DEFAULT_NUM_CTX = 65536
# Inclusive bounds on the context window, matching lib/aider-agent-shim.js's
# validateAgentConfig. Both the --num-ctx flag and AIDER_NUM_CTX go through
# parse_num_ctx, so neither path can carry a value the other would refuse.
NUM_CTX_MIN = 2048
NUM_CTX_MAX = 1048576
# Matched with fullmatch, never match: in a Python regex "$" also matches just
# before a trailing newline, so an anchored .match accepts "4096\n".
_NUM_CTX_RE = re.compile(r'[0-9]{1,7}')
KEEP_ALIVE = '24h'
PROVIDER_PREFIXES = ('ollama_chat/', 'ollama/', 'openai/')
EDIT_FORMATS = ('whole', 'diff', 'diff-fenced', 'udiff', 'editor-diff', 'editor-whole')
# Same pattern text as lib/aider-agent-shim.js's MODEL_ID_RE (a parity test
# pins them); always applied with fullmatch, for the trailing-newline reason above.
MODEL_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$')

# Program names run_shell may start, each with its own argument policy below.
# Interpreters and shells that would run arbitrary code by themselves (python,
# bash, sh, env, xargs, npx, sudo) are absent on purpose.
ALLOWED_COMMANDS = frozenset([
    'tc', 'git', 'node', 'npm', 'gh',
    'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'grep', 'rg', 'diff', 'find',
])
# No shell ever runs a command, so these would only become literal arguments;
# any argument carrying one is refused so the model runs one program per call.
SHELL_METACHARS_RE = re.compile(r'[;|&<>`$()\n\r]')
MAX_TIMEOUT_SEC = 600
MAX_READ_LINES = 2000
MAX_SEARCH_LINES = 200
MAX_OUTPUT_CHARS = 100000
MAX_TOOL_CALLS_PER_TURN = 50
MAX_EDIT_FILES = 50
MAX_INSTRUCTION_CHARS = 20000

GIT_SUBCOMMANDS = frozenset([
    'status', 'diff', 'log', 'show', 'branch', 'checkout', 'switch', 'add', 'commit',
    'push', 'fetch', 'pull', 'rev-parse', 'ls-files', 'ls-remote', 'grep', 'blame',
    'merge-base', 'remote', 'describe',
])
GIT_REFUSED_FLAGS = {
    'branch': {'-D', '-d', '--delete', '-m', '-M', '--move', '-f', '--force', '-c', '-C', '--copy'},
    'checkout': {'-f', '--force', '-B', '--', '.', '-p', '--patch', '--ours', '--theirs'},
    'switch': {'-f', '--force', '--discard-changes', '-C', '--force-create'},
    'add': {'-f', '--force'},
    'commit': {'-n', '--no-verify'},
    'push': {'-f', '--force', '--force-with-lease', '--force-if-includes', '--mirror',
             '-d', '--delete', '--tags', '--prune', '--all', '--no-verify'},
    'pull': {'-f', '--force'},
}
GH_ALLOWED = {
    'pr': {'view', 'list', 'create', 'checks', 'diff', 'status'},
    'issue': {'view', 'list'},
    'run': {'view', 'list', 'watch'},
    'repo': {'view'},
}
GH_API_REFUSED_FLAGS = ('-f', '-F', '--field', '--raw-field', '--input')
# tc verbs the governed workflow uses (#3434: tc start, tc message, tc
# workload, plus read-only lookups). Writes outside it - finalize, rotation,
# ports, candidate notices, docs attestation, control holds - are refused.
TC_ALLOWED = {
    'whoami': None, 'capabilities': None, 'help': None, 'rules': None,
    'sessions': None, 'freshness': None,
    'start': {'next', 'ready', 'status', 'review'},
    'message': {'read', 'send', 'ack', 'status', 'owed', 'sent', 'close'},
    'workload': {'set', 'show'},
    'control': {'status'},
    'branch': {'check'},
}
NODE_REFUSED_FLAG_PREFIXES = ('-e', '--eval', '-p', '--print', '-r', '--require', '--import',
                              '--loader', '--experimental-loader', '--inspect', '-i', '--interactive')
NPM_ALLOWED = frozenset(['test', 't', 'run', 'run-script', 'ls'])
RG_REFUSED_FLAGS = ('--pre', '--pre-glob', '-z', '--search-zip')
FIND_REFUSED_FLAGS = frozenset(['-exec', '-execdir', '-ok', '-okdir', '-delete',
                                '-fprint', '-fprint0', '-fprintf', '-fls'])

# Output redaction (applied to every tool result before the model or the pane
# sees it). Each pattern fails toward over-redaction: an ordinary line that
# happens to mention "token: 5" loses its value, which is cheaper than leaking.
_SECRET_NAME = r'[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL)[A-Za-z0-9_]*'
_SECRET_ENV_NAME_RE = re.compile(r'(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL)', re.I)
REDACTIONS = [
    (re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----'), '[REDACTED PRIVATE KEY]'),
    (re.compile(r'\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})'), '[REDACTED]'),
    (re.compile(r'\bsk-[A-Za-z0-9_-]{16,}'), '[REDACTED]'),
    (re.compile(r'(?i)(authorization\s*:\s*(?:bearer|token|basic)\s+)\S+'), r'\1[REDACTED]'),
    (re.compile(r'(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{16,}'), 'Bearer [REDACTED]'),
    (re.compile(r'(\b[a-z][a-z0-9+.-]*://)[^/\s:@]+:[^/\s@]+@', re.I), r'\1[REDACTED]@'),
    (re.compile(r'(?im)^(\s*(?:export\s+)?' + _SECRET_NAME + r'\s*[=:]\s*)\S.*$'), r'\1[REDACTED]'),
]


class ToolRefused(Exception):
    """A tool call the guards refuse; its message goes back to the model."""


def redact(text, environ=None):
    """Mask credentials in tool output: secret-named env values and known token shapes."""
    environ = os.environ if environ is None else environ
    for name, value in environ.items():
        if value and len(value) >= 6 and _SECRET_ENV_NAME_RE.search(name):
            text = text.replace(value, '[REDACTED]')
    for pattern, replacement in REDACTIONS:
        text = pattern.sub(replacement, text)
    return text


def parse_num_ctx(raw, label):
    """The one num_ctx validator: plain decimal digits, inclusive NUM_CTX_MIN..NUM_CTX_MAX.

    Refuses signs, whitespace, underscores, decimals, words such as "true",
    and anything too long to be in range, rather than letting int() accept
    "+4096", " 4096" or "1_000".
    """
    if not isinstance(raw, str) or not _NUM_CTX_RE.fullmatch(raw):
        raise ValueError('%s must be a whole number from %d to %d (got %r)' % (label, NUM_CTX_MIN, NUM_CTX_MAX, raw))
    value = int(raw)
    if not NUM_CTX_MIN <= value <= NUM_CTX_MAX:
        raise ValueError('%s must be a whole number from %d to %d (got %r)' % (label, NUM_CTX_MIN, NUM_CTX_MAX, raw))
    return value


def resolve_num_ctx(flag_value, env_value):
    """Resolve the context size from --num-ctx and AIDER_NUM_CTX, failing closed.

    Each one that is present must be valid on its own, and when both are
    present they must agree: a flag silently overriding a different
    environment value (or the reverse) is refused, never resolved by
    precedence. Neither present means DEFAULT_NUM_CTX.
    """
    flag = parse_num_ctx(flag_value, '--num-ctx') if flag_value is not None else None
    env = parse_num_ctx(env_value, 'AIDER_NUM_CTX') if env_value is not None else None
    if flag is not None and env is not None and flag != env:
        raise ValueError('--num-ctx %d conflicts with AIDER_NUM_CTX=%d; set one, or both to the same value' % (flag, env))
    if flag is not None:
        return flag
    return env if env is not None else DEFAULT_NUM_CTX


def api_model_name(model):
    """Drop a LiteLLM-style provider prefix (ollama_chat/, ollama/, openai/).

    Aider's own CLI wants the prefixed id; Ollama's native and
    OpenAI-compatible endpoints want the bare model name.
    """
    for prefix in PROVIDER_PREFIXES:
        if model.startswith(prefix):
            return model[len(prefix):]
    return model


def validate_model(model, label):
    """Refuse a model id that is empty, oversized, or could read as a flag."""
    if not isinstance(model, str) or not MODEL_RE.fullmatch(model):
        raise ValueError('%s must match %s, got %r' % (label, MODEL_RE.pattern, model))
    return model


def prewarm_requests(ollama_base, models, num_ctx):
    """The Ollama /api/generate bodies that load each model and pin it in VRAM.

    An empty prompt loads the model without generating; keep_alive keeps it
    resident and num_ctx sizes its context window, so the Architect and the
    Editor stay loaded side by side instead of swapping between turns.
    """
    base = ollama_base.rstrip('/')
    seen = []
    for model in models:
        name = api_model_name(model)
        if name not in seen:
            seen.append(name)
    return [{
        'url': base + '/api/generate',
        'body': {'model': name, 'prompt': '', 'stream': False,
                 'keep_alive': KEEP_ALIVE, 'options': {'num_ctx': num_ctx}},
    } for name in seen]


def _post_json(url, body, api_key=None, timeout=600):
    """POST a JSON body and return the decoded JSON response."""
    data = json.dumps(body).encode('utf-8')
    headers = {'Content-Type': 'application/json'}
    if api_key:
        headers['Authorization'] = 'Bearer ' + api_key
    req = urllib.request.Request(url, data=data, headers=headers, method='POST')
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


def start_prewarm(requests_, log):
    """Send every pre-warm request on a daemon thread; never blocks the prompt."""
    def run():
        for item in requests_:
            try:
                _post_json(item['url'], item['body'], timeout=900)
                log('pre-warmed %s (keep_alive %s, num_ctx %s)'
                    % (item['body']['model'], KEEP_ALIVE, item['body']['options']['num_ctx']))
            except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as err:
                log('pre-warm of %s failed: %s' % (item['body']['model'], err))
    thread = threading.Thread(target=run, name='tc-aider-prewarm', daemon=True)
    thread.start()
    return thread


def confine_path(root, path, must_exist=True):
    """Resolve `path` against `root` and refuse anything that lands outside it.

    Symlinks are resolved before the check, so a link pointing out of the
    project is refused the same as a literal "../".
    """
    if not isinstance(path, str) or not path or '\x00' in path:
        raise ToolRefused('path must be a non-empty string')
    real_root = os.path.realpath(root)
    candidate = os.path.realpath(os.path.join(real_root, path))
    if candidate != real_root and not candidate.startswith(real_root + os.sep):
        raise ToolRefused('path %r is outside the project root' % path)
    if must_exist and not os.path.exists(candidate):
        raise ToolRefused('path %r does not exist' % path)
    return candidate


def as_cli_path(root, absolute):
    """A project-relative path that can never be read as a command-line flag."""
    rel = os.path.relpath(absolute, os.path.realpath(root))
    return rel if not rel.startswith('-') else os.path.join('.', rel)


def check_command(command, root):
    """Split a run_shell command into argv, or raise ToolRefused saying why.

    Each allowed program has its own policy over subcommands and flags, and
    every argument that names a filesystem path must resolve inside `root`.
    """
    if not isinstance(command, str) or not command.strip():
        raise ToolRefused('command must be a non-empty string')
    try:
        argv = shlex.split(command)
    except ValueError as err:
        raise ToolRefused('command does not parse: %s' % err)
    for token in argv:
        if SHELL_METACHARS_RE.search(token):
            raise ToolRefused('shell metacharacters are not supported (%r); run one program per call' % token)
    head = argv[0]
    if os.path.basename(head) != head:
        raise ToolRefused('run programs by name, not by path (%r)' % head)
    if head not in ALLOWED_COMMANDS:
        raise ToolRefused('%r is not an allowed command; allowed: %s' % (head, ', '.join(sorted(ALLOWED_COMMANDS))))
    rest = argv[1:]
    skip = _POLICIES.get(head, lambda r: set())(rest) or set()
    _check_path_args(root, rest, skip)
    return argv


def _flag_name(arg):
    """`--method=POST` -> `--method`; `-XPOST` stays as is (checked by prefix)."""
    return arg.split('=', 1)[0]


def _git_policy(rest):
    """Allow the branch/commit/push workflow; refuse history rewrites and discards."""
    i = 0
    while i < len(rest) and rest[i].startswith('-'):
        flag = _flag_name(rest[i])
        if flag in ('-c', '--config-env', '--exec-path'):
            raise ToolRefused('git %s can run arbitrary programs; refused' % flag)
        i += 2 if rest[i] in ('-C', '--git-dir', '--work-tree', '--namespace') else 1
    sub = rest[i] if i < len(rest) else ''
    if sub not in GIT_SUBCOMMANDS:
        raise ToolRefused('git %s is not allowed; allowed: %s' % (sub or '(none)', ', '.join(sorted(GIT_SUBCOMMANDS))))
    args = rest[i + 1:]
    refused = GIT_REFUSED_FLAGS.get(sub, set())
    for arg in args:
        if arg in refused or _flag_name(arg) in refused or (sub == 'push' and _flag_name(arg).startswith('--force')):
            raise ToolRefused('git %s %s discards work, rewrites history or skips hooks; refused' % (sub, arg))
    if sub == 'push' and any(a.startswith('+') or (a.startswith(':') and len(a) > 1) for a in args):
        raise ToolRefused('force and delete refspecs are refused')
    if sub == 'remote' and args and args[0] not in ('-v', '--verbose', 'show', 'get-url'):
        raise ToolRefused('git remote may only be read here')
    return set()


def _gh_policy(rest):
    """Allow read-only gh plus opening a pull request; gh api is GET-only."""
    if rest[:1] == ['api']:
        endpoint = None
        for i, arg in enumerate(rest[1:], start=1):
            flag = _flag_name(arg)
            if flag in ('-X', '--method'):
                method = arg.split('=', 1)[1] if '=' in arg else (rest[i + 1] if i + 1 < len(rest) else '')
                if method.upper() != 'GET':
                    raise ToolRefused('gh api is read-only here (got method %s)' % method)
            elif arg.startswith('-X') and len(arg) > 2:
                if arg[2:].upper() != 'GET':
                    raise ToolRefused('gh api is read-only here (got method %s)' % arg[2:])
            elif flag in GH_API_REFUSED_FLAGS:
                raise ToolRefused('gh api %s sends a request body; refused' % flag)
            elif endpoint is None and not arg.startswith('-') and rest[i - 1] not in ('-X', '--method', '-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache'):
                endpoint = i
        return {endpoint} if endpoint else set()
    group = rest[0] if rest else ''
    action = rest[1] if len(rest) > 1 else ''
    if action not in GH_ALLOWED.get(group, set()):
        raise ToolRefused('gh %s %s is not allowed; merges, closes, releases, secrets and auth are reserved' % (group, action))
    return set()


def _tc_policy(rest):
    """Allow the governed workflow's tc verbs and read-only lookups."""
    verb = rest[0] if rest else ''
    if verb not in TC_ALLOWED:
        raise ToolRefused('tc %s is not allowed here; allowed: %s' % (verb or '(none)', ', '.join(sorted(TC_ALLOWED))))
    subs = TC_ALLOWED[verb]
    if subs is not None and (len(rest) < 2 or rest[1] not in subs):
        raise ToolRefused('tc %s %s is not allowed; allowed: %s' % (verb, rest[1] if len(rest) > 1 else '', ', '.join(sorted(subs))))
    return set()


def _node_policy(rest):
    """Allow running test files and project scripts; refuse inline code and loaders."""
    if not rest:
        raise ToolRefused('node needs a script or --test')
    for arg in rest:
        if any(arg == p or arg.startswith(p + '=') or (p.startswith('--') and arg.startswith(p)) for p in NODE_REFUSED_FLAG_PREFIXES):
            raise ToolRefused('node %s loads or evaluates arbitrary code; run a script file instead' % arg)
    return set()


def _npm_policy(rest):
    """Allow package scripts (test, run); refuse installs, exec and publishing."""
    if not rest or rest[0] not in NPM_ALLOWED:
        raise ToolRefused('npm %s is not allowed; allowed: %s' % (rest[0] if rest else '(none)', ', '.join(sorted(NPM_ALLOWED))))
    return set()


def _rg_policy(rest):
    """rg --pre and --search-zip start other programs; refuse them."""
    for arg in rest:
        if _flag_name(arg) in RG_REFUSED_FLAGS:
            raise ToolRefused('rg %s starts other programs; refused' % arg)
    return set()


def _find_policy(rest):
    """find may list files only."""
    for arg in rest:
        if arg in FIND_REFUSED_FLAGS:
            raise ToolRefused('find may only list files here (no %s)' % arg)
    return set()


_POLICIES = {
    'git': _git_policy, 'gh': _gh_policy, 'tc': _tc_policy, 'node': _node_policy,
    'npm': _npm_policy, 'rg': _rg_policy, 'find': _find_policy,
}


def _check_path_args(root, args, skip):
    """Confine every argument (or --flag=value) that names a path to `root`.

    An argument counts as a path when it is absolute, home-relative, has a
    ".." segment, or names something that exists under the root (so a
    symlink pointing out of the project is resolved and refused).
    """
    for index, arg in enumerate(args):
        if index in skip:
            continue
        if arg.startswith('-'):
            if '=' not in arg:
                continue
            value = arg.split('=', 1)[1]
        else:
            value = arg
        if not value:
            continue
        if value.startswith('~'):
            raise ToolRefused('home-relative paths are refused (%r)' % value)
        parts = value.replace('\\', '/').split('/')
        if os.path.isabs(value) or '..' in parts or os.path.lexists(os.path.join(root, value)):
            confine_path(root, value, must_exist=False)


def clamp_timeout(timeout_sec, default=120):
    """A per-call timeout between 1 second and MAX_TIMEOUT_SEC."""
    try:
        value = int(timeout_sec) if timeout_sec else default
    except (TypeError, ValueError):
        value = default
    return max(1, min(value, MAX_TIMEOUT_SEC))


def check_base_url(value, label):
    """Refuse a non-http(s) endpoint or one with credentials embedded in it."""
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme not in ('http', 'https') or not parsed.netloc:
        raise ValueError('%s must be an absolute http(s) URL' % label)
    if parsed.username or parsed.password:
        raise ValueError('%s must not embed credentials; use OPENAI_API_KEY' % label)
    return value.rstrip('/')


def truncate(text, limit):
    """Cap tool output so one call cannot flood the model's context."""
    if len(text) <= limit:
        return text
    return text[:limit] + '\n[... truncated %d characters]' % (len(text) - limit)


class Agent:
    """One interpreter session: config, conversation and tool execution."""

    def __init__(self, args, out=sys.stdout):
        self.args = args
        self.root = os.path.realpath(args.project_root)
        self.out = out
        self.messages = [{'role': 'system', 'content': system_prompt(self.root)}]
        # Pre-warm results land here from a background thread. They are shown
        # at the start of the next turn (or on /status), never printed under
        # the idle prompt, where they would hide the bare "> " row the wake
        # profile reads as at-rest.
        self.notices = []
        self._notice_lock = threading.Lock()

    def notice(self, text):
        with self._notice_lock:
            self.notices.append(text)

    def flush_notices(self):
        with self._notice_lock:
            pending, self.notices = self.notices, []
        for text in pending:
            self.say(text)

    def say(self, line):
        self.out.write(line + '\n')
        self.out.flush()

    # -- tools ---------------------------------------------------------------

    def run_shell(self, command, timeout_sec=120):
        """Run one policy-checked program in the project root."""
        argv = check_command(command, self.root)
        return self._run(argv, clamp_timeout(timeout_sec))

    def read_file(self, path, start_line=1, end_line=None):
        """Numbered lines of one file inside the project, credentials masked."""
        absolute = confine_path(self.root, path)
        if os.path.isdir(absolute):
            raise ToolRefused('%r is a directory; use run_shell ls' % path)
        start = max(1, int(start_line or 1))
        end = int(end_line) if end_line else start + MAX_READ_LINES - 1
        end = min(end, start + MAX_READ_LINES - 1)
        with open(absolute, 'rb') as fh:
            raw = fh.read()
        if b'\x00' in raw[:8192]:
            raise ToolRefused('%r looks binary' % path)
        lines = raw.decode('utf-8', errors='replace').splitlines()
        chunk = lines[start - 1:end]
        body = '\n'.join('%d\t%s' % (start + i, line) for i, line in enumerate(chunk))
        return truncate(redact(body or '(no lines in range)'), self.args.max_output)

    def search_code(self, pattern, path='.'):
        """git grep an extended regex under a project path."""
        absolute = confine_path(self.root, path or '.')
        if not isinstance(pattern, str) or not pattern:
            raise ToolRefused('pattern must be a non-empty string')
        argv = ['git', 'grep', '-n', '-I', '-E', '-e', pattern, '--', as_cli_path(self.root, absolute)]
        result = self._run(argv, 60)
        lines = result.splitlines()
        if len(lines) > MAX_SEARCH_LINES:
            lines = lines[:MAX_SEARCH_LINES] + ['[... %d more matches]' % (len(lines) - MAX_SEARCH_LINES)]
        return '\n'.join(lines)

    def aider_architect_edit(self, instruction, files):
        """Hand an edit to a headless one-shot Aider over confined project files."""
        if not isinstance(instruction, str) or not instruction.strip():
            raise ToolRefused('instruction must be a non-empty string')
        if len(instruction) > MAX_INSTRUCTION_CHARS:
            raise ToolRefused('instruction is longer than %d characters' % MAX_INSTRUCTION_CHARS)
        if not isinstance(files, list) or not files or not all(isinstance(f, str) for f in files):
            raise ToolRefused('files must be a non-empty list of project paths')
        if len(files) > MAX_EDIT_FILES:
            raise ToolRefused('at most %d files per edit' % MAX_EDIT_FILES)
        paths = []
        for f in files:
            absolute = confine_path(self.root, f, must_exist=False)
            if os.path.isdir(absolute):
                raise ToolRefused('%r is a directory; name the files to edit' % f)
            paths.append(as_cli_path(self.root, absolute))
        return self._run(aider_argv(self.args, instruction, paths), self.args.edit_timeout)

    def _run(self, argv, timeout):
        try:
            proc = subprocess.run(argv, cwd=self.root, capture_output=True, text=True,
                                  timeout=timeout, stdin=subprocess.DEVNULL, env=self._child_env())
        except FileNotFoundError:
            raise ToolRefused('%s is not installed on this host' % argv[0])
        except subprocess.TimeoutExpired:
            raise ToolRefused('%s timed out after %ds' % (argv[0], timeout))
        text = (proc.stdout or '') + (('\n[stderr]\n' + proc.stderr) if proc.stderr else '')
        return truncate(redact('[exit %d]\n%s' % (proc.returncode, text)), self.args.max_output)

    def _child_env(self):
        """The environment for tool processes; Aider's ollama_chat/ models read OLLAMA_API_BASE."""
        env = dict(os.environ)
        if self.args.ollama_api_base:
            env['OLLAMA_API_BASE'] = self.args.ollama_api_base
        return env

    def call_tool(self, name, arguments):
        """Run one tool call; guard refusals and errors come back as text."""
        tools = {
            'run_shell': self.run_shell,
            'read_file': self.read_file,
            'search_code': self.search_code,
            'aider_architect_edit': self.aider_architect_edit,
        }
        if name not in tools:
            return 'refused: unknown tool %r' % name
        try:
            params = json.loads(arguments) if isinstance(arguments, str) else (arguments or {})
            if not isinstance(params, dict):
                return 'refused: arguments must be a JSON object'
            return tools[name](**params)
        except ToolRefused as err:
            return 'refused: %s' % err
        except (TypeError, ValueError) as err:
            return 'refused: bad arguments: %s' % err
        except OSError as err:
            return 'error: %s' % err

    # -- the turn loop -------------------------------------------------------

    def turn(self, user_text):
        """Run one user turn to completion: model calls and tool calls."""
        self.say(WORKING_ROW)
        self.flush_notices()
        self.messages.append({'role': 'user', 'content': user_text})
        calls_made = 0
        for _ in range(self.args.max_steps):
            self.say('Waiting for %s' % self.args.model)
            reply = self._complete()
            message = reply['choices'][0]['message']
            self.messages.append(message)
            calls = message.get('tool_calls') or []
            if not calls:
                self.say(message.get('content') or '')
                return
            for call in calls:
                fn = call.get('function', {})
                if calls_made >= MAX_TOOL_CALLS_PER_TURN:
                    result = 'refused: tool-call cap of %d per turn reached; answer with what you have' % MAX_TOOL_CALLS_PER_TURN
                else:
                    calls_made += 1
                    self.say('· %s %s' % (fn.get('name'), truncate(redact(str(fn.get('arguments', ''))), 160)))
                    result = self.call_tool(fn.get('name'), fn.get('arguments'))
                self.messages.append({'role': 'tool', 'tool_call_id': call.get('id', ''), 'content': result})
        self.say('Stopped after %d steps without a final answer.' % self.args.max_steps)

    def _complete(self):
        body = {'model': api_model_name(self.args.model), 'messages': self.messages,
                'tools': TOOL_SCHEMAS, 'stream': False}
        if self.args.ollama_api_base:
            # Ollama accepts these on its OpenAI-compatible route; another
            # OpenAI-compatible server ignores fields it does not know.
            body['keep_alive'] = KEEP_ALIVE
            body['options'] = {'num_ctx': self.args.num_ctx}
        url = self.args.api_base.rstrip('/') + '/chat/completions'
        return _post_json(url, body, api_key=self.args.api_key)

    def repl(self, stdin=sys.stdin):
        """Read turns from stdin until EOF, printing the prompt between them."""
        while True:
            self.out.write(PROMPT)
            self.out.flush()
            try:
                line = stdin.readline()
            except KeyboardInterrupt:
                self.say('')
                continue
            if not line:
                self.say('')
                return 0
            text = line.strip()
            if not text:
                continue
            if text in ('/exit', '/quit'):
                return 0
            if text == '/status':
                self.flush_notices()
                continue
            try:
                self.turn(text)
            except KeyboardInterrupt:
                self.say('Interrupted.')
            except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError, KeyError, IndexError, TypeError) as err:
                self.say('Model request failed: %s' % err)


def aider_argv(args, instruction, paths):
    """The headless one-shot Aider command for one architect edit."""
    argv = ['aider', '--yes-always', '--no-auto-commits', '--no-gitignore', '--no-detect-urls']
    if args.editor_model:
        argv.append('--architect')
    argv += ['--model', args.model]
    if args.editor_model:
        argv += ['--editor-model', args.editor_model]
    if args.editor_edit_format:
        argv += ['--editor-edit-format', args.editor_edit_format]
    return argv + ['--message', instruction] + list(paths)


def system_prompt(root):
    return (
        'You are a coding agent working in the repository at %s inside a TangleClaw '
        'session. Use run_shell for tc, git, node, npm and gh (one program per call, '
        'no pipes, paths inside the project only), read_file and search_code to '
        'inspect code, and aider_architect_edit to change files. gh api is read-only. '
        'Never merge pull requests, force-push, or delete branches. Reply with a '
        'short summary when the task is done.' % root
    )


TOOL_SCHEMAS = [
    {'type': 'function', 'function': {
        'name': 'run_shell',
        'description': 'Run one allowed program (tc, git, node, npm, gh, ls, cat, head, tail, wc, pwd, grep, rg, diff, find) in the project root. No shell: no pipes, redirects or $ expansion; paths must stay inside the project.',
        'parameters': {'type': 'object', 'properties': {
            'command': {'type': 'string'},
            'timeout_sec': {'type': 'integer', 'minimum': 1, 'maximum': MAX_TIMEOUT_SEC}},
            'required': ['command']}}},
    {'type': 'function', 'function': {
        'name': 'read_file',
        'description': 'Read numbered lines of a file inside the project.',
        'parameters': {'type': 'object', 'properties': {
            'path': {'type': 'string'},
            'start_line': {'type': 'integer', 'minimum': 1},
            'end_line': {'type': 'integer', 'minimum': 1}},
            'required': ['path']}}},
    {'type': 'function', 'function': {
        'name': 'search_code',
        'description': 'Search tracked files for an extended regex (git grep).',
        'parameters': {'type': 'object', 'properties': {
            'pattern': {'type': 'string'},
            'path': {'type': 'string'}},
            'required': ['pattern']}}},
    {'type': 'function', 'function': {
        'name': 'aider_architect_edit',
        'description': 'Have Aider apply an edit: the architect model plans and the editor model writes the diff to the listed files.',
        'parameters': {'type': 'object', 'properties': {
            'instruction': {'type': 'string'},
            'files': {'type': 'array', 'items': {'type': 'string'}, 'minItems': 1}},
            'required': ['instruction', 'files']}}},
]


def parse_args(argv):
    env = os.environ
    parser = argparse.ArgumentParser(description='TangleClaw agentic interpreter for Aider (#3434).')
    parser.add_argument('--model', required=True, help='Architect/primary model, as Aider names it (e.g. ollama_chat/deepseek-r1:32b)')
    parser.add_argument('--editor-model', default=None, help='Editor model for Aider --architect mode')
    parser.add_argument('--editor-edit-format', default=None, choices=EDIT_FORMATS)
    parser.add_argument('--ollama-api-base', default=env.get('OLLAMA_API_BASE') or None)
    parser.add_argument('--api-base', default=None, help='OpenAI-compatible base URL; defaults to <ollama-api-base>/v1, then OPENAI_API_BASE')
    parser.add_argument('--num-ctx', default=None, help='Context window, %d..%d (default %d, or AIDER_NUM_CTX)' % (NUM_CTX_MIN, NUM_CTX_MAX, DEFAULT_NUM_CTX))
    parser.add_argument('--project-root', default=os.getcwd())
    parser.add_argument('--max-steps', type=int, default=25)
    parser.add_argument('--max-output', type=int, default=20000)
    parser.add_argument('--edit-timeout', type=int, default=900)
    parser.add_argument('--no-prewarm', action='store_true')
    parser.add_argument('--dry-run', action='store_true', help='Print the resolved plan as JSON; no network, no processes')
    args = parser.parse_args(argv)
    validate_model(args.model, '--model')
    if args.editor_model:
        validate_model(args.editor_model, '--editor-model')
    elif args.editor_edit_format:
        parser.error('--editor-edit-format needs --editor-model')
    try:
        args.num_ctx = resolve_num_ctx(args.num_ctx, env.get('AIDER_NUM_CTX'))
    except ValueError as err:
        parser.error(str(err))
    if not 1 <= args.max_steps <= 100:
        parser.error('--max-steps must be between 1 and 100')
    if not 1000 <= args.max_output <= MAX_OUTPUT_CHARS:
        parser.error('--max-output must be between 1000 and %d' % MAX_OUTPUT_CHARS)
    if not 1 <= args.edit_timeout <= 3600:
        parser.error('--edit-timeout must be between 1 and 3600 seconds')
    try:
        if args.ollama_api_base:
            args.ollama_api_base = check_base_url(args.ollama_api_base, '--ollama-api-base')
        if args.api_base:
            args.api_base = check_base_url(args.api_base, '--api-base')
    except ValueError as err:
        parser.error(str(err))
    if args.api_base is None:
        if args.ollama_api_base:
            args.api_base = args.ollama_api_base.rstrip('/') + '/v1'
        else:
            args.api_base = env.get('OPENAI_API_BASE') or None
            if args.api_base:
                try:
                    args.api_base = check_base_url(args.api_base, 'OPENAI_API_BASE')
                except ValueError as err:
                    parser.error(str(err))
    if not args.api_base and not args.dry_run:
        parser.error('no model endpoint: set --ollama-api-base/OLLAMA_API_BASE or --api-base/OPENAI_API_BASE')
    args.api_key = env.get('OPENAI_API_KEY') or None
    if not os.path.isdir(args.project_root):
        parser.error('--project-root %r is not a directory' % args.project_root)
    return args


def dry_run_plan(args):
    """Everything a real run would do first, as data; nothing is sent or started."""
    models = [args.model] + ([args.editor_model] if args.editor_model else [])
    prewarm = [] if (args.no_prewarm or not args.ollama_api_base) else prewarm_requests(args.ollama_api_base, models, args.num_ctx)
    return {
        'model': args.model,
        'editorModel': args.editor_model,
        'editorEditFormat': args.editor_edit_format,
        'apiBase': args.api_base,
        'chatUrl': (args.api_base.rstrip('/') + '/chat/completions') if args.api_base else None,
        'numCtx': args.num_ctx,
        'projectRoot': os.path.realpath(args.project_root),
        'prewarm': prewarm,
        'tools': [t['function']['name'] for t in TOOL_SCHEMAS],
        'allowedCommands': sorted(ALLOWED_COMMANDS),
        'aiderArgv': aider_argv(args, '<instruction>', ['<files>']),
        'paneContract': {'prompt': PROMPT, 'working': WORKING_ROW, 'waiting': 'Waiting for %s' % args.model},
    }


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.dry_run:
        print(json.dumps(dry_run_plan(args), indent=2))
        return 0
    agent = Agent(args)
    agent.say('tc-aider-agent: %s%s via %s' % (
        args.model, (' + editor ' + args.editor_model) if args.editor_model else '', args.api_base))
    if args.ollama_api_base and not args.no_prewarm:
        models = [args.model] + ([args.editor_model] if args.editor_model else [])
        start_prewarm(prewarm_requests(args.ollama_api_base, models, args.num_ctx), agent.notice)
    return agent.repl()


if __name__ == '__main__':
    sys.exit(main())
