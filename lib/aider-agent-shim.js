'use strict';

/**
 * Node-side config and launch helper for TangleClaw's agentic interpreter
 * for Aider, `scripts/tc-aider-agent.py` (#3434).
 *
 * It validates a dual-model (Architect + Editor) configuration, turns it into
 * the exact argv and environment the interpreter is started with, and plans
 * the Ollama pre-warm requests the interpreter will send, all as plain data.
 * Nothing here launches a session: wiring a launch to this helper belongs to
 * the engine profile (#3435), which can call {@link buildAgentCommand} and
 * {@link formatShellCommand} to get a pane command. {@link runAgentDryRun} is
 * the one function that starts a process, and it runs the interpreter in its
 * own `--dry-run` mode, which sends nothing and starts nothing.
 *
 * @module lib/aider-agent-shim
 */

const path = require('node:path');
const childProcess = require('node:child_process');

/** Where the interpreter lives, relative to the TangleClaw checkout. */
const SCRIPT_RELPATH = 'scripts/tc-aider-agent.py';

/** The context window the pre-warm pins both models at unless configured otherwise. */
const DEFAULT_NUM_CTX = 65536;

/** Aider's edit formats an editor model may be given (`--editor-edit-format`). */
const EDIT_FORMATS = Object.freeze(['whole', 'diff', 'diff-fenced', 'udiff', 'editor-diff', 'editor-whole']);

/**
 * A model id as Aider names it, provider prefix included
 * (`ollama_chat/qwen2.5-coder:32b-instruct-q8_0`). The first character may not
 * be `-`, so a model id can never be read as a command-line flag. Matches the
 * interpreter's own MODEL_RE.
 */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

/** LiteLLM-style provider prefixes Ollama's own endpoints do not use. */
const PROVIDER_PREFIXES = Object.freeze(['ollama_chat/', 'ollama/', 'openai/']);

/**
 * Check one model id field.
 * @param {*} value - The configured value.
 * @param {string} field - Field name, for the error message.
 * @param {string[]} errors - Collects the problem found, if any.
 * @returns {void}
 */
function _checkModel(value, field, errors) {
  if (typeof value !== 'string' || !MODEL_ID_RE.test(value)) {
    errors.push(`${field} must be a model id matching ${MODEL_ID_RE} (got ${JSON.stringify(value)})`);
  }
}

/**
 * Check a base URL: http(s) only, and no embedded credentials, since the URL
 * ends up in a process argv that any local user can read with `ps`.
 * @param {*} value - The configured value.
 * @param {string} field - Field name, for the error message.
 * @param {string[]} errors - Collects the problem found, if any.
 * @returns {string|null} The URL without a trailing slash, or null when invalid.
 */
function _checkBaseUrl(value, field, errors) {
  let url;
  try {
    url = new URL(value);
  } catch {
    errors.push(`${field} must be an absolute http(s) URL (got ${JSON.stringify(value)})`);
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    errors.push(`${field} must use http or https (got ${url.protocol})`);
    return null;
  }
  if (url.username || url.password) {
    errors.push(`${field} must not embed credentials; pass an API key through the environment instead`);
    return null;
  }
  return String(value).replace(/\/+$/, '');
}

/**
 * Check an optional integer field against inclusive bounds.
 * @param {*} value - The configured value (undefined/null means "use the default").
 * @param {string} field - Field name, for the error message.
 * @param {number} min - Smallest allowed value.
 * @param {number} max - Largest allowed value.
 * @param {string[]} errors - Collects the problem found, if any.
 * @returns {number|null} The value, or null when absent or invalid.
 */
function _checkInt(value, field, min, max, errors) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    errors.push(`${field} must be an integer from ${min} to ${max} (got ${JSON.stringify(value)})`);
    return null;
  }
  return value;
}

/**
 * Validate a dual-model interpreter configuration.
 *
 * Fields: `model` (required, the Architect or only model), `editorModel`,
 * `editorEditFormat` (needs `editorModel`), `ollamaApiBase` (an Ollama host;
 * enables the pre-warm and becomes the default chat endpoint at `<base>/v1`),
 * `apiBase` (any OpenAI-compatible base URL), `numCtx`, `maxSteps`,
 * `noPrewarm`. At least one of `ollamaApiBase` / `apiBase` must be set.
 * @param {object} config - The configuration to check.
 * @returns {{ok: boolean, errors: string[], config: object|null}} `config` is
 *   the normalized configuration when `ok`, else null.
 */
function validateAgentConfig(config) {
  const errors = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, errors: ['config must be an object'], config: null };
  }
  _checkModel(config.model, 'model', errors);
  const hasEditor = config.editorModel !== undefined && config.editorModel !== null && config.editorModel !== '';
  if (hasEditor) _checkModel(config.editorModel, 'editorModel', errors);
  const format = config.editorEditFormat;
  if (format !== undefined && format !== null) {
    if (!EDIT_FORMATS.includes(format)) {
      errors.push(`editorEditFormat must be one of ${EDIT_FORMATS.join(', ')} (got ${JSON.stringify(format)})`);
    } else if (!hasEditor) {
      errors.push('editorEditFormat needs editorModel');
    }
  }
  const ollamaApiBase = config.ollamaApiBase ? _checkBaseUrl(config.ollamaApiBase, 'ollamaApiBase', errors) : null;
  const apiBase = config.apiBase ? _checkBaseUrl(config.apiBase, 'apiBase', errors) : null;
  if (!config.ollamaApiBase && !config.apiBase) {
    errors.push('set ollamaApiBase (an Ollama host) or apiBase (an OpenAI-compatible endpoint)');
  }
  const numCtx = _checkInt(config.numCtx, 'numCtx', 2048, 1048576, errors);
  const maxSteps = _checkInt(config.maxSteps, 'maxSteps', 1, 100, errors);
  if (config.noPrewarm !== undefined && typeof config.noPrewarm !== 'boolean') {
    errors.push('noPrewarm must be a boolean');
  }
  if (errors.length) return { ok: false, errors, config: null };
  return {
    ok: true,
    errors: [],
    config: {
      model: config.model,
      editorModel: hasEditor ? config.editorModel : null,
      editorEditFormat: format || null,
      ollamaApiBase,
      apiBase: apiBase || `${ollamaApiBase}/v1`,
      numCtx: numCtx === null ? DEFAULT_NUM_CTX : numCtx,
      maxSteps,
      noPrewarm: config.noPrewarm === true
    }
  };
}

/**
 * Validate, or throw one error naming every problem.
 * @param {object} config - The configuration to check.
 * @returns {object} The normalized configuration.
 * @throws {Error} With `code: 'INVALID_AIDER_AGENT_CONFIG'` and `errors`.
 */
function _requireValid(config) {
  const result = validateAgentConfig(config);
  if (!result.ok) {
    const err = new Error(`invalid aider agent config: ${result.errors.join('; ')}`);
    err.code = 'INVALID_AIDER_AGENT_CONFIG';
    err.errors = result.errors;
    throw err;
  }
  return result.config;
}

/**
 * The argv and environment that start the interpreter for `config`.
 *
 * The environment carries `OLLAMA_API_BASE` (Aider's own `ollama_chat/`
 * models read it) and `AIDER_NUM_CTX`; everything else is an explicit flag,
 * so the command reads the same in `ps` as in the pane.
 * @param {object} config - A configuration {@link validateAgentConfig} accepts.
 * @param {object} opts
 * @param {string} opts.tangleclawRoot - Absolute path of the TangleClaw checkout holding the script.
 * @param {string} opts.projectRoot - Absolute path of the project the agent works in.
 * @param {string} [opts.python='python3'] - Interpreter to run the script with.
 * @param {boolean} [opts.dryRun=false] - Add `--dry-run`.
 * @returns {{command: string, args: string[], env: Object<string, string>}}
 * @throws {Error} When the configuration is invalid or a root is not absolute.
 */
function buildAgentCommand(config, { tangleclawRoot, projectRoot, python = 'python3', dryRun = false } = {}) {
  const cfg = _requireValid(config);
  for (const [name, value] of [['tangleclawRoot', tangleclawRoot], ['projectRoot', projectRoot]]) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
      throw new Error(`${name} must be an absolute path (got ${JSON.stringify(value)})`);
    }
  }
  const args = [path.join(tangleclawRoot, SCRIPT_RELPATH), '--model', cfg.model];
  if (cfg.editorModel) args.push('--editor-model', cfg.editorModel);
  if (cfg.editorEditFormat) args.push('--editor-edit-format', cfg.editorEditFormat);
  if (cfg.ollamaApiBase) args.push('--ollama-api-base', cfg.ollamaApiBase);
  args.push('--api-base', cfg.apiBase, '--num-ctx', String(cfg.numCtx), '--project-root', projectRoot);
  if (cfg.maxSteps !== null) args.push('--max-steps', String(cfg.maxSteps));
  if (cfg.noPrewarm) args.push('--no-prewarm');
  if (dryRun) args.push('--dry-run');
  const env = { AIDER_NUM_CTX: String(cfg.numCtx) };
  if (cfg.ollamaApiBase) env.OLLAMA_API_BASE = cfg.ollamaApiBase;
  return { command: python, args, env };
}

/**
 * Strip a provider prefix the way the interpreter does before calling Ollama.
 * @param {string} model - A model id as Aider names it.
 * @returns {string}
 */
function apiModelName(model) {
  const prefix = PROVIDER_PREFIXES.find((p) => model.startsWith(p));
  return prefix ? model.slice(prefix.length) : model;
}

/**
 * The Ollama `/api/generate` requests the interpreter sends at startup to load
 * both models and keep them resident (`keep_alive: "24h"`, `num_ctx`). Empty
 * when there is no Ollama host or the pre-warm is switched off. Mirrors the
 * interpreter's own `prewarm_requests`, which its `--dry-run` reports.
 * @param {object} config - A configuration {@link validateAgentConfig} accepts.
 * @returns {Array<{url: string, body: object}>}
 * @throws {Error} When the configuration is invalid.
 */
function planPrewarm(config) {
  const cfg = _requireValid(config);
  if (!cfg.ollamaApiBase || cfg.noPrewarm) return [];
  const names = [];
  for (const model of [cfg.model, cfg.editorModel].filter(Boolean)) {
    const name = apiModelName(model);
    if (!names.includes(name)) names.push(name);
  }
  return names.map((name) => ({
    url: `${cfg.ollamaApiBase}/api/generate`,
    body: { model: name, prompt: '', stream: false, keep_alive: '24h', options: { num_ctx: cfg.numCtx } }
  }));
}

/**
 * Quote one word for a POSIX shell: bare when it is plainly safe, otherwise
 * single-quoted with embedded quotes escaped.
 * @param {string} word
 * @returns {string}
 */
function _shellQuote(word) {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * One shell command line for a pane (`ENV=... python3 script --flags`), every
 * word quoted, for launchers that type a command rather than spawn argv.
 * @param {{command: string, args: string[], env: Object<string, string>}} built - A {@link buildAgentCommand} result.
 * @returns {string}
 */
function formatShellCommand(built) {
  const envWords = Object.keys(built.env).sort().map((k) => `${k}=${_shellQuote(built.env[k])}`);
  return [...envWords, _shellQuote(built.command), ...built.args.map(_shellQuote)].join(' ');
}

/**
 * Run the interpreter in `--dry-run` mode and return the plan it prints: the
 * resolved endpoint, pre-warm requests, tool list, Aider argv and pane
 * contract. It sends no request and starts no other process.
 * @param {object} config - A configuration {@link validateAgentConfig} accepts.
 * @param {object} opts - As for {@link buildAgentCommand}; `dryRun` is forced on.
 * @param {{spawnSync?: Function}} [seams] - Test seam for the process call.
 * @returns {object} The parsed plan.
 * @throws {Error} When the interpreter exits non-zero or prints invalid JSON.
 */
function runAgentDryRun(config, opts, { spawnSync = childProcess.spawnSync } = {}) {
  const built = buildAgentCommand(config, { ...opts, dryRun: true });
  const res = spawnSync(built.command, built.args, {
    env: { ...process.env, ...built.env },
    encoding: 'utf8',
    timeout: 30000
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`tc-aider-agent --dry-run exited ${res.status}: ${String(res.stderr || '').trim()}`);
  }
  return JSON.parse(res.stdout);
}

module.exports = {
  SCRIPT_RELPATH,
  DEFAULT_NUM_CTX,
  EDIT_FORMATS,
  MODEL_ID_RE,
  validateAgentConfig,
  buildAgentCommand,
  apiModelName,
  planPrewarm,
  formatShellCommand,
  runAgentDryRun
};
