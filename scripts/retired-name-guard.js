'use strict';

// #4423. This is also loaded by the records-only job, which has only Node.
const fs = require('node:fs');
const path = require('node:path');

// Match simple concatenations even inside a word, without changing offsets.
// Word boundaries allow an underscore separator but exclude e.g. "mastery".
const join = /['"`]\s*\+\s*['"`]|\\\r?\n/.source;
const word = (value) => [...value].join(`(?:${join})?`);
const gap = /[\s._\p{Pd}]|\\[nrt]/u.source;
const boundary = /[\p{L}\p{N}]/u.source;
const retired = new RegExp(
  `(?<!${boundary})(?:${word('project')}|${word('admin')})(?:${gap}|${join})*${word('master')}(?!${boundary})`,
  'giu'
);
const advice = 'Use Admin-PM for the role, Admin Fleet for the fleet or Admin Fleet Settings for its settings.';

// Each literal context must cover exactly one occurrence, once in that file.
// Keep the old tokens out of the checker's own source text.
const role = ['Project', 'Master'].join(' ');
const slug = role.toLowerCase().replace(' ', '-');
const adr = '0008-' + slug + '-session-model.md';
const history = 'Recorded decision in the original terminology';
const link = 'Published ADR filename or anchor';
const migration = 'Explain how to read older rules and records';
const exceptions = [
  ['README.md', `[ADR 0008](docs/adr/${adr})`, link],
  ['FEATURES.md', `\`@${slug}\` through the server-verified`, 'Legacy Team Chat alias'],
  ['FEATURES.md', `**ADR: ${slug} session model**`, history],
  ['FEATURES.md', `docs/adr/${adr}`, link],
  ['docs/tc-cli-reference.md', `<a id="operator-bridge-${slug}-only"></a>`, link],
  ['docs/runbooks/activate-the-operator-bridge.md',
    `> When the operator bridge is enabled, ${role} is the sole semantic filter and router`, 'Verbatim rule quotation'],
  ['docs/adr/README.md', `[0008](${adr})`, link],
  ['docs/adr/README.md', `| ${role} — Harness-Session Singleton`, history],
  [`docs/adr/${adr}`, `# ADR 0008: ${role} — Harness-Session Singleton`, history],
  [`docs/adr/${adr}`, `**Source issue:** #331 — ${role}.`, history],
  [`docs/adr/${adr}`, `The ${role} is **one persistent,`, history],
  ['docs/adr/0020-session-workload-receipts.md', `**${role} lanes are out of scope.**`, history],
  ['docs/adr/0020-session-workload-receipts.md', `| 2 | ${role} lane |`, history],
  ['docs/adr/0023-master-mediated-operator-bridge.md', `ADR 0008 (the ${role})`, history],
  ['docs/adr/0023-master-mediated-operator-bridge.md', `Master means the ${role} harness session`, history],
  ['docs/adr/0023-master-mediated-operator-bridge.md', `default destination is the ${role} itself.**`, history],
  ['docs/adr/0026-native-conversation-layer-and-open-hood-contract.md', `docs/adr/${adr}`, link],
  ['docs/adr/0026-native-conversation-layer-and-open-hood-contract.md', `global Orchestrator / ${role} and project sessions`, history],
  ['docs/adr/0027-remote-browser-qa-loopback-and-operator-host-boundary.md',
    `relayed via \`TA-PM\` → \`${role}\``, history],

  ['lib/master.js', `const MASTER_MEDUSA_NAME = '${role}';`, 'Discovery name used to mint workspace IDs'],
  ['lib/master.js', `const ORCHESTRATOR_LEGACY_ROLE = '${role}';`, 'Legacy role resolver'],
  ['lib/master.js', `ORCHESTRATOR_LEGACY_ROLE, '${slug}', ORCHESTRATOR_LEGACY_KEY`, 'Legacy role slug'],
  ['lib/master.js', `"${role}" and "Master" in older rules and records mean you.`, migration],
  ['lib/master.js', `_privateTempRoot(engineId, engineProfile, '${slug}')`, 'Existing isolation directory'],
  ['lib/ecosystem-primer.js', `Older rules and records call \`Admin-PM\` "${role}"`, migration],
  ['lib/ecosystem-primer.js', `(id \`${slug}-*\`)`, migration],
  ['public/api-helper.js', `'admin-pm', 'master', '${slug}']);`, 'Existing nickname parser'],
  ['lib/admin-learnings.js', `(?:tc-lane|operator-bridge|${slug})-`, 'Redact workspace IDs'],
  ['scripts/export-public-help-kb.js', `(?:operator-bridge|${slug})-[0-9a-f]`, 'Block workspace IDs in exports']
];

// Mask comments without joining words or losing line numbers. Keep quoted
// URLs and template text intact, including code after a closing comment.
function visibleText(file, source) {
  const blank = (text) => text.replace(/[^\r\n]/g, ' ');
  if (/\.html?$/.test(file)) return source.replace(/<!--[\s\S]*?-->/g, blank);
  if (/\.css$/.test(file)) return source.replace(/\/\*[\s\S]*?\*\//g, blank);
  if (/\.(?:py|sh)$/.test(file)) return source.replace(/^[ \t]*#.*$/gm, blank);
  if (!/\.[cm]?[jt]sx?$/.test(file) && !file.startsWith('bin/tc')) return source;

  // Read left to right so a quote in a regexp cannot start a string and
  // swallow a following comment. Only comments change, one space per code
  // unit except line breaks. In particular keep the patterns we audit.
  const token = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|[\w$]+|\+\+|--|./sy;
  // Escapes and bracket classes can contain a slash without ending the literal.
  const regexp = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/y;
  const startsExpression = /^(?:return|throw|case|typeof|void|delete|in|instanceof|new|yield|await|of|else|do)$/;
  let pos = 0;
  let output = '';

  function template() {
    const generated = file === 'lib/master.js' && source.startsWith('#!/usr/bin/env node', pos);
    const sql = file === 'lib/bridge-schema.js' || file === 'lib/store/_schema.js';
    const delimiter = /\\[\s\S]|\$\{|`/g;
    while (pos < source.length) {
      delimiter.lastIndex = pos;
      let end;
      do { end = delimiter.exec(source); } while (end && end[0][0] === '\\');
      const stop = end ? delimiter.lastIndex : source.length;
      let raw = source.slice(pos, stop);
      if (generated) raw = raw.replace(/^\/\/ Generated by TangleClaw .*$/gm, blank);
      if (sql) raw = raw.replace(/^[ \t]*-- .*$/gm, blank);
      output += raw;
      pos = stop;
      if (!end || end[0] === '`') return;
      code(true); // A template substitution can itself contain templates and comments.
    }
  }

  function code(substitution) {
    let braces = 0;
    let previous = '';
    let canStartRegexp = true;
    const conditions = [];
    while (pos < source.length) {
      token.lastIndex = pos;
      const part = token.exec(source)[0];
      const start = pos;
      pos = token.lastIndex;
      if (part.startsWith('//') || part.startsWith('/*')) {
        output += blank(part);
        continue;
      }
      // A slash after an operand divides. An expression can instead start
      // with a regexp, including after a parenthesized control condition.
      if (part === '/' && canStartRegexp) {
        regexp.lastIndex = start;
        const literal = regexp.exec(source);
        if (literal) {
          output += literal[0];
          pos = regexp.lastIndex;
          previous = 'value';
          canStartRegexp = false;
          continue;
        }
      }
      output += part;
      if (/^\s/.test(part)) continue;
      if (part === '`') template();
      if (part === '{') braces++;
      if (part === '}') {
        if (substitution && braces === 0) return;
        braces--;
      }
      if (part === '(') conditions.push(/^(?:if|for|while|with)$/.test(previous));
      const property = previous === '.' && /^[\w$]/.test(part);
      canStartRegexp = part === ')' ? conditions.pop() :
        /^[=([{,;:!&|?~^%+\-*/<>]$/.test(part) || (!property && startsExpression.test(part));
      previous = property ? 'value' : part;
    }
  }

  code(false);
  return output;
}

/** Check a map of relative source paths to text. Each exception is single-use. */
function scan(files, allowed = []) {
  const findings = [];
  const unused = new Set(allowed);
  if (unused.size !== allowed.length) throw new Error('Duplicate exception');
  for (const [file, context, reason] of allowed) {
    if (!files.has(file) || !reason?.trim() || typeof context !== 'string') {
      throw new Error(`Invalid or missing exception input: ${file}`);
    }
    const names = Array.from(context.matchAll(retired));
    if (names.length !== 1 || !context.replace(retired, '').match(/[a-z0-9]/i)) {
      throw new Error(`Expected one name and specific context in ${file}: ${context}`);
    }
  }

  for (const file of [...files.keys()].sort()) {
    if (/^docs\/releases\/v\d+\.\d+(?:\.\d+)?(?:-status)?\.md$/.test(file)) continue;
    let source = files.get(file);
    if (file === 'CHANGELOG.md') {
      const version = /^## \[\d+\.\d+\.\d+\]/m.exec(source);
      if (version) source = source.slice(0, version.index);
    }
    if (source.search(retired) === -1) continue;
    const text = visibleText(file, source);
    const rules = allowed.filter(([name]) => name === file);
    for (const { index, 0: spelling } of text.matchAll(retired)) {
      const line = source.slice(0, index).split('\n').length;
      const matches = rules.filter(([, context]) => {
        const start = index - context.search(retired);
        return start >= 0 && text.startsWith(context, start);
      });
      if (matches.length > 1) throw new Error(`Overlapping exceptions at ${file}:${line}`);
      if (matches.length && unused.delete(matches[0])) continue;
      findings.push(`${file}:${line}: ${JSON.stringify(spelling)}. ${advice}`);
    }
  }
  if (unused.size) {
    const [[file, context]] = unused;
    throw new Error(`Stale exception in ${file}: ${context}`);
  }
  return findings;
}

const roots = ['public', 'bin', 'lib', 'scripts', 'data', 'docs'];
// data/ also holds ignored runtime state. Only enter the product's source directories.
const productData = new Set(['engines', 'doc-parity', 'hooks', 'global-rules.md', 'orchestration-profiles.json',
  'porthub-guide.md', 'session-memory-guide.md', 'shared-docs-guide.md']);
const ignored = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', 'logs', 'scratch',
  'data/certs', 'docs/screenshots', 'docs/methodology-extractions',
  'website/out', 'website/output', 'website/next-env.d.ts']);
const sourceFile = /\.(?:[cm]?[jt]sx?|css|html?|mdx?|json|txt|sh|py|ya?ml)$/i;

/** Walk only product source. The release cut removes the last fragment directory. */
function readSources(root) {
  const files = new Map();
  const entries = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  function read(file) {
    files.set(file, fs.readFileSync(path.join(root, file), 'utf8'));
  }
  function walk(dir) {
    for (const entry of entries(dir)) {
      const file = dir + '/' + entry.name;
      if (entry.name.startsWith('.') || ignored.has(entry.name) || ignored.has(file)) continue;
      if (file.startsWith('website/') && /^secrets(?:\..*)?\.json$/.test(entry.name)) continue;
      if (dir === 'data' && !productData.has(entry.name)) continue;
      if (entry.isDirectory()) walk(file);
      if (entry.isFile() && (dir === 'bin' ? file.startsWith('bin/tc') : sourceFile.test(file))) read(file);
    }
  }

  if (!fs.lstatSync(root).isDirectory()) throw new Error('Expected source directory');
  const top = entries('');
  for (const entry of top) {
    if (entry.isFile() && !entry.name.startsWith('.') && /\.md$/i.test(entry.name)) read(entry.name);
  }
  for (const dir of roots) {
    // Check every required component without following symlinks.
    let current = root;
    for (const part of dir.split('/')) {
      current = path.join(current, part);
      if (!fs.lstatSync(current).isDirectory()) throw new Error(`Expected source directory: ${dir}`);
    }
    walk(dir);
  }
  // Both roots may be absent. Scan any returning source without following links.
  for (const dir of ['changelog.d', 'website']) {
    if (top.some((entry) => entry.name === dir && entry.isDirectory())) walk(dir);
  }
  if (top.some((entry) => entry.name === 'server.js' && entry.isFile())) read('server.js');
  for (const required of ['server.js', 'bin/tc', 'public/index.html',
    'docs/release-process.md', 'data/global-rules.md', 'CONTRIBUTING.md', 'CHANGELOG.md']) {
    if (!files.has(required)) throw new Error(`Missing source: ${required}`);
  }
  return files;
}

function checkRepository(root) {
  return scan(readSources(root), exceptions);
}

if (require.main === module) {
  try {
    const findings = checkRepository(path.resolve(__dirname, '..'));
    for (const message of findings) console.error(message);
    process.exitCode = findings.length ? 1 : 0;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}

module.exports = { scan, readSources, checkRepository };
