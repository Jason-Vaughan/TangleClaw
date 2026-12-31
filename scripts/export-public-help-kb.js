#!/usr/bin/env node
'use strict';

/**
 * Export the public help knowledge base as a static bundle (#3487, v6.9.0
 * look-ahead car `V690-W2-C`, Architect `A690-LA-W1B R1`).
 *
 * The bundle is what a public site (TangleClaw-Website's `/docs`) serves:
 * the `docs/help/*.md` guides, the API Guide, the sanitized settings registry, and a
 * client-side `search-index.json` whose sections and slugs are exactly the
 * ones the in-product knowledge base uses. It is built from an **allowlist of
 * inputs** and nothing else, and it **fails closed**: a leak is a reason to
 * fix the source document, never something this script scrubs on the way out.
 *
 * Inputs (the allowlist, resolved by realpath; a symlink is refused, and so is
 * a `docs/help` that is itself a link to a folder elsewhere):
 * - `docs/manual-manifest.json`, but only its pages whose path resolves inside
 *   `docs/help/` or match PUBLIC_EXTRA_PAGES, each with an id of `a-z`, `0-9` and `-`, because the id names
 *   the file written; every other page (user guide, configuration reference, CLI
 *   reference, release notes) is neither read nor walked.
 * - those `docs/help/*.md` files and exactly `docs/api-guide.md`.
 * - `docs/settings-registry.json` (#3484).
 * Nothing under `.tangleclaw/`, `data/`, plans, charters, roadmaps, sprint
 * reports or git history is ever opened.
 *
 * Protection (Arc conditions 2 and 3):
 * - A registry entry with `secret: true` or `exposure: 'internal'` — the
 *   registry's own fields, from #3484 — exports metadata only. An input entry
 *   that carries a `default`, `value` or `exampleSecret` for such a setting
 *   fails the export (exit 3).
 * - Every output text is checked with `lib/v6/f3-support-diagnostic-scrubber.js#findSecrets`
 *   plus this script's own detectors ({@link EXPORT_DETECTORS}): fleet, lane
 *   and workspace identifiers, `.tangleclaw/` paths outside the documented
 *   product paths, exchange and session ids, home-relative, temp and other
 *   one-machine paths, private-network host names and IPv6 addresses,
 *   Discord and Slack addresses, every web address, `user@host` and `host:port`
 *   whose host is not a documented example, a value written beside a
 *   credential's name with `:` or `=`, in the next table cell or after an
 *   option such as `--token`, keys known by their form, and HTML comments. The
 *   values of the JSON files are checked as they are and again as the bytes
 *   written, where a line break reads `\n`. Any hit
 *   outside the documented allowlist ({@link PUBLIC_EXAMPLE_HOSTS},
 *   {@link PUBLIC_TANGLECLAW_PATHS}, {@link PUBLIC_HOME_PATHS},
 *   {@link isAllowlistedIp}) aborts the export (exit 3) naming the file, the
 *   detector and a sample.
 * - The names of an install's own projects cannot be a pattern, and listing
 *   them here would publish them. They come from a local file, a JSON array of
 *   strings, given with `--private-names`; a page that uses one is a leak too.
 *   The file should also hold the machine and account names. A list that names
 *   nothing to look for is refused.
 *   Leave out a project whose name is an everyday word (`shared`): the guides
 *   use the word, so it would refuse every export.
 *   The command line refuses to run without that file unless
 *   `--no-private-names` says it was left out on purpose.
 *
 * The check knows the forms it lists and no others, so a person reads the
 * pages before they are published. Not covered:
 * - people's names, and a private name missing from the list;
 * - a host name in prose with no scheme, user or port (`acme-corp.dev`);
 * - a secret in prose without `:` or `=` ("the password is ..."), after an
 *   arrow, or in an option whose name does not say so (`curl -u admin:...`);
 * - in a table, a secret that is one plain word, that shares its cell with
 *   other words, or that is not in the cell after the name;
 * - a key with neither a known form nor a credential's name beside it, `PASS`
 *   and `KEY` alone or joined without `_` included.
 *
 * One parser, one slug source (Arc condition 4): sections and anchors come
 * from `lib/help-index.js#buildHelpSnapshot` over `lib/v6/f1-knowledge-base.js`,
 * the same call the in-product search uses; this script derives no slug of
 * its own.
 *
 * Output (Arc condition 5): `--out <dir>` is required and must be missing or
 * empty, so a page withdrawn since an earlier export cannot stay in it; a target inside the
 * repository checkout, under `docs/` or `website/`, or on any
 * `TangleClaw-Website` path is refused (exit 3) unless the test-only
 * `--force-tmp-target` flag is set AND the target is inside the OS temp
 * directory. Nothing is published. Output is deterministic by default:
 * no timestamps unless `--stamp` asks for one, and then only in
 * `bundle.json`. A `videoUrl` is accepted only as `https://…` or a relative
 * path with no `..`, `//` or scheme; `javascript:` and `data:` are refused, and
 * so is a page id that is not in the export.
 *
 * Usage:
 *   node scripts/export-public-help-kb.js --out <dir> (--private-names <json> | --no-private-names)
 *     [--root <repo>] [--version X.Y.Z] [--videos <json>] [--stamp] [--force-tmp-target]
 * Exit: 0 exported · 2 usage · 3 refused (leak, secret value, bad target, bad video) · 1 unexpected.
 *
 * @module scripts/export-public-help-kb
 */

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const productManual = require('../lib/product-manual');
const helpIndex = require('../lib/help-index');
const f3 = require('../lib/v6/f3-support-diagnostic-scrubber');

/** The bundle's schema id. */
const BUNDLE_SCHEMA = 'tc.public-help-kb/v1';

/** Exit codes, named once. */
const EXIT = Object.freeze({ OK: 0, UNEXPECTED: 1, USAGE: 2, REFUSED: 3 });

/** The one directory help pages may live in, repo-relative. */
const HELP_DIR = 'docs/help';

/** Required exceptions to HELP_DIR. Each identity reserves both its id and its path. */
const PUBLIC_EXTRA_PAGES = Object.freeze([
  Object.freeze({ id: 'api-guide', path: 'docs/api-guide.md' })
]);

/**
 * Hostnames public documentation may name, in a web address or an email
 * address. Subdomains count. A page or a video that needs another host adds it
 * here, where the change is reviewed.
 */
const PUBLIC_EXAMPLE_HOSTS = Object.freeze(['localhost', 'example.com', 'example.org', 'example.net']);

/**
 * `.tangleclaw/` paths the product documents publicly. Each stands for itself
 * alone: what lies below a folder is somebody's own plan or memory. Any other
 * `.tangleclaw/...` reference in an output text is a leak.
 */
const PUBLIC_TANGLECLAW_PATHS = Object.freeze(['project.json', 'plans', 'priming', 'memories']);

/**
 * Home-relative paths the documentation names: the default projects directory,
 * and the folders macOS protects. Each stands for itself alone; anything below
 * one, `~/Projects/<name>` included, is somebody's own path.
 */
const PUBLIC_HOME_PATHS = Object.freeze(['~/Projects', '~/Documents', '~/Desktop', '~/Downloads']);

/** Names of the product and its parts, which a project on the install may share. */
const PUBLIC_PROJECT_NAMES = Object.freeze(['tangleclaw', 'porthub']);

/** Words that make a name the name of a credential. A guide writes `API key` with a space. */
const CREDENTIAL_WORD = 'token|password|passwd|pass[ _-]?phrase|secret|api[ _-]?key|access[ _-]?key|private[ _-]?key|auth[ _-]?key|credential';
/** Such a name: one of the words with anything joined to it, or an ending such as `_KEY`. */
const CREDENTIAL_NAME = `(?<![\\w-])(?:[\\w-]*(?:${CREDENTIAL_WORD})[\\w-]*|\\w+_(?:pass|pwd|pw|key))`;
/** What stands beside it: a placeholder with anything glued to it, a quoted text, or one word. */
const CREDENTIAL_VALUE = `(?:<[^<>\\n]*>[^\\s"'\`\\\\]*|\\\\?["'\`][^"'\`\\n]*|[^\\s"'\`\\\\]+)`;

/**
 * The detectors this script adds to `f3.findSecrets`: instance identifiers a
 * fleet leaves in prose, places on one machine or network, and `.tangleclaw/`
 * paths that are not product paths.
 * Each has a `name`, a global `pattern`, and an `allow` predicate for a match
 * that is public documentation rather than a leak.
 */
const EXPORT_DETECTORS = Object.freeze([
  { name: 'fleet-lane-id', pattern: /\btc-lanes?(?:-[A-Za-z0-9-]+)?\b/gi, allow: () => false },
  // The projects a fleet's coordinators run in. Case matters in the first
  // form: `TangleClaw-managed` is prose.
  { name: 'fleet-project', pattern: /\bTangleClaw-[A-Z][A-Za-z0-9]*|\btangleclaw-(?:architect|projectmanager|shared|website)\b/g, allow: () => false },
  // Every switchboard workspace id is a slug and eight hex characters
  // (`lib/medusa-registry.js`), whatever the project is called.
  { name: 'workspace-id', pattern: /\b[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8}\b/gi, allow: () => false },
  // A bridge workspace id is `operator-bridge-<hex>` / `project-master-<hex>`
  // (eight or more hex characters). A prose slug such as
  // `project-master-settings` is the product's own vocabulary, not an id.
  { name: 'bridge-id', pattern: /\b(?:operator-bridge|project-master)-[0-9a-f]{6,}\b/gi, allow: () => false },
  {
    name: 'tangleclaw-path',
    pattern: /\.tangleclaw\/[^\s"'`<>()|\\*,;]*/gi,
    allow: (m) => {
      // One mark after a name ends the sentence, not the path.
      const rest = m.slice('.tangleclaw/'.length).replace(/(?<=[A-Za-z0-9/])[.:!?\]}]$/, '').replace(/\/$/, '');
      return rest === '' || PUBLIC_TANGLECLAW_PATHS.includes(rest);
    }
  },
  // A name that holds a word for a credential, whatever is joined to it
  // (`DB_PASSWORD`, `"serviceToken"`, `**token**`), with a value beside it.
  {
    name: 'credential-value',
    pattern: new RegExp(`${CREDENTIAL_NAME}[\\\\"'\`*]*\\s*[:=][\\s*]*${CREDENTIAL_VALUE}`, 'gi'),
    allow: isNamedNotShown
  },
  // The same in a table row, and after an option (`--token abc`).
  {
    name: 'credential-cell',
    pattern: new RegExp(`${CREDENTIAL_NAME}[\\\\"'\`*]*[ \\t]*\\|[^|\\n]*(?=\\||\\n|$)`, 'gi'),
    allow: (m) => isCellWithoutSecret(m.slice(m.indexOf('|') + 1))
  },
  {
    name: 'credential-option',
    pattern: new RegExp(`--(?:[\\w-]*-)?(?:pass|pwd|key|${CREDENTIAL_WORD})[ \\t]+${CREDENTIAL_VALUE}`, 'gi'),
    allow: (m) => /^\S+\s+(?:-|\||\\)/.test(m) || isPlaceholderValue(m.replace(/^\S+\s+/, ''))
  },
  // Keys known by their form, wherever they stand.
  { name: 'service-key', pattern: /\b(?:(?:tcsk_|tc_master_|bht_|mbk_|tskey-[a-z]+-|[srp]k_(?:live|test)_|whsec_|gl(?:pat|oas|soat|dt|rt|cbt|ptt|ft|imt|agent)-|xapp-|xox[a-z]-|GOCSPX-)[\w-]{8,}|(?:npm_|hf_|AIza)[\w-]{20,})/g, allow: () => false },
  { name: 'telegram-token', pattern: /(?<!\d)\d{6,12}:[\w-]{30,}/g, allow: () => false },
  { name: 'discord-token', pattern: /(?<![\w-])[\w-]{23,28}\.[\w-]{6}\.[\w-]{27,}/g, allow: () => false },
  { name: 'password-hash', pattern: /\$(?:2[abxy]?|argon2[a-z]*|scrypt|[156])\$[\w./$,=+-]{8,}/g, allow: () => false },
  { name: 'long-hex', pattern: /(?<![0-9a-z])[0-9a-f]{32,}(?![0-9a-z])/gi, allow: () => false },
  // A reader of the page does not see a comment; a reader of its source does.
  // Only this script's own video marker passes.
  { name: 'html-comment', pattern: /<!--[\s\S]*?(?:-->|$)/g, allow: (m) => /^<!--\s*tc:video\s+[^\s<>]+\s*-->$/.test(m) },
  // `deploy@buildbox`, and `buildbox:3102`. `name@1.2.3` is a version.
  { name: 'user-at-host', pattern: /(?<![\w.@/-])[\w.+-]+@\w[\w.-]*/g, allow: (m) => isPublicHost(m.split('@')[1]) || /@\d+(?:\.\d+){1,2}\.?$/.test(m) },
  { name: 'host-and-port', pattern: /(?<![\w./@:-])[a-z][\w-]*(?:\.[\w-]+)*:\d{2,5}(?!\w)/gi, allow: (m) => isPublicHost(m.split(':')[0]) },
  // Any address with a host, `//host.name` included. Which hosts belong to an
  // install or a private document cannot be told by looking, so only the
  // documented examples pass.
  {
    name: 'web-address',
    pattern: /(?:\bhttps?:[\\/]*|\b[a-z][\w+.-]*:\/\/+|(?<![\w:\\/.])\/\/(?=[\w-]+\.[a-z]))(?![\\/\s"'`)]|$)(?:<[^<>\n]*>)?[^\s\\/?#"'`<>()|]*/gi,
    allow: isPublicWebAddress
  },
  // The address is the credential: whoever has it can post. A documented
  // placeholder (`/webhooks/<id>/<token>`) does not match.
  { name: 'discord-webhook', pattern: /\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/[^\s<>"'`)\\]+/gi, allow: () => false },
  { name: 'slack-webhook', pattern: /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/[^\s<>"'`)\\]+/gi, allow: () => false },
  // A channel's address, never a bare run of digits, which could be anything.
  { name: 'discord-channel', pattern: /\bdiscord(?:app)?\.com\/channels\/(?:@me|\d+)(?:\/\d+)*/gi, allow: () => false },
  // A switchboard exchange, and the ids sessions, launches and messages carry.
  { name: 'exchange-id', pattern: /\bmx_[\w-]{16}(?![\w-])/g, allow: () => false },
  {
    name: 'uuid',
    pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    allow: (m) => /^[0-]+$/.test(m)
  },
  // macOS gives every account its own directory under `/var/folders`, and
  // `/private` is where `/var`, `/tmp` and `/etc` really live.
  { name: 'temp-path', pattern: /\/var\/folders\b|\/private\/(?:var|tmp|etc)\b/gi, allow: () => false },
  // A disk's name, and the superuser's home. `docs/root/x` is neither.
  { name: 'machine-path', pattern: /(?<![\w.~>)}-])\/(?:Volumes|root)\/[^\s"'`<>]+/g, allow: () => false },
  // A name only a private network answers to. `settings.local.json` and
  // `CLAUDE.local.md` are files, and `.local/bin` a directory.
  { name: 'private-host', pattern: /(?<![\w.-])[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal|home\.arpa)(?![\w-]|\.\w)/gi, allow: () => false },
  {
    name: 'home-relative-path',
    pattern: /(?:~(?:[a-z_][\w.-]*)?|\$HOME|\$\{HOME\})\/[^\s"'`<>()\\,;]*/gi,
    allow: (m) => PUBLIC_HOME_PATHS.includes(m.replace(/[.:!?]+$/, ''))
  }
]);

/** Thrown for every refusal this script makes on purpose. */
class ExportRefused extends Error {
  /**
   * @param {string} code - A short code such as `LEAK` or `BAD_TARGET`
   * @param {string} message
   * @param {object} [details]
   */
  constructor(code, message, details) {
    super(message);
    this.name = 'ExportRefused';
    this.code = code;
    this.details = details || null;
  }
}

/**
 * Whether an IPv4 literal is one public documentation may show: loopback or
 * the three RFC 5737 documentation ranges.
 * @param {string} ip
 * @returns {boolean}
 */
function isAllowlistedIp(ip) {
  if (ip === '127.0.0.1') return true;
  return /^192\.0\.2\.\d{1,3}$/.test(ip) || /^198\.51\.100\.\d{1,3}$/.test(ip) || /^203\.0\.113\.\d{1,3}$/.test(ip);
}

/**
 * Whether a hostname is a documented public example.
 * @param {string} host
 * @returns {boolean}
 */
function isPublicExampleHost(host) {
  const h = String(host).toLowerCase();
  return /^[a-z0-9.-]+$/.test(h) && PUBLIC_EXAMPLE_HOSTS.some((x) => h === x || h.endsWith(`.${x}`));
}

/**
 * Whether a web address, up to the end of its host and port, names a
 * documented public example: {@link isPublicExampleHost}, or a loopback or
 * documentation IP. An address with a user name in it never does.
 * @param {string} address - Such as `https://docs.example.com:8443`
 * @returns {boolean}
 */
function isPublicWebAddress(address) {
  const authority = address.replace(/^(?:[a-z][\w+.-]*:)?[\\/]*/i, '');
  // `<host>` stands for a host only when it is all of it: `<name>.acme-corp.dev` still names one.
  if (/^(?:\[::1\]|<[a-z][a-z _-]*>)(?::\d+)?[.,;:!*_]*$/i.test(authority)) return true;
  // Marks after the address belong to the sentence around it.
  return isPublicHost(authority.replace(/[.,;:!*_~\]]+$/, '').replace(/:\d+$/, ''));
}

/**
 * Whether a host, by name or IPv4 address, is a documented public example.
 * @param {string} host - A full stop after it ends the sentence
 * @returns {boolean}
 */
function isPublicHost(host) {
  const h = host.replace(/\.$/, '');
  return isPublicExampleHost(h) || isAllowlistedIp(h);
}

/**
 * Whether a value beside a credential's name shows none: a placeholder in angle
 * brackets, a reference to a variable, or a word that says yes, no or nothing.
 * @param {string} raw - The value, with any quotes or marks around it
 * @returns {boolean}
 */
function isPlaceholderValue(raw) {
  const value = raw.trim().replace(/^[\\"'`*]+/, '').replace(/[\\"'`*,;.)\]}]+$/, '');
  // Only capitals name a variable: `$ecret123` can be a password.
  return /^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Z_][A-Z0-9_]*)$/.test(value) || /^(?:<[a-z][a-z _-]*>|true|false|null|)$/i.test(value);
}

/**
 * Whether the table cell after a credential's name shows no credential: prose,
 * one plain word (`Optional`), a placeholder, or no letters and digits at all.
 * @param {string} raw - The cell's text
 * @returns {boolean}
 */
function isCellWithoutSecret(raw) {
  const cell = raw.replace(/[\\"'`*]/g, '').trim();
  return isPlaceholderValue(raw) || /\s/.test(cell) || /^[A-Za-z]?[a-z]*$/.test(cell) || !/[\p{L}\p{N}]/u.test(cell);
}

/**
 * Whether a `credential-value` match names a credential without showing one.
 * A bare `password: ` or `secret = ` with no marks around the name is left to
 * `findSecrets`, which knows the bundle's own forms of it; `secrets: the names`
 * and `tokens: 4096` are prose and a count.
 * @param {string} match - A name, `:` or `=`, and a value
 * @returns {boolean}
 */
function isNamedNotShown(match) {
  const [, name, sep, raw] = /^([\w -]+?)([\\"'`*]*\s*[:=][\s*]*)([\s\S]*)$/.exec(match);
  if (/^\s*[:=]\s*$/.test(sep) && /^(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|client[_-]?secret)$/i.test(name)) return true;
  if (isPlaceholderValue(raw)) return true;
  const value = raw.replace(/^\\?["'`]/, '').replace(/[\\,;.)\]}]+$/, '');
  if (/^(?:secret|token|password|credential)s$/i.test(name)) return /:[\s*]*\s[\s*]*$/.test(sep) && /^[a-z]{1,15}$/.test(value);
  return /tokens$/i.test(name) && /^[\d.,]+[km]?$/i.test(value);
}

/** `<your token>`, `$TOKEN` or `${TOKEN}`. Only capitals name a variable: `$ecret123` can be a password. */
const PLACEHOLDER = '(?:<[A-Za-z][A-Za-z _-]*>|\\$[A-Z_][A-Z0-9_]*|\\$\\{[A-Z_][A-Z0-9_]*\\})';

/**
 * A credential's name, `:` or `=`, and a placeholder that is the whole value: a
 * quote that opens before it closes right behind it, and only marks of the
 * sentence stand between it and a space, a line break (`\n` in JSON text) or the end.
 */
const PLACEHOLDER_VALUE_RE = new RegExp(`^[^:=]*[:=][\\s*]*(?:(\\\\*["'\`])${PLACEHOLDER}\\1|${PLACEHOLDER})[\\\\"'\`*,;.)\\]}]*?(?=\\s|\\\\n|$)`);

/** The scrubber's detectors for a credential's name with a value beside it. */
const KEY_VALUE_DETECTORS = Object.freeze(f3.DETECTORS.filter((d) => ['key-value', 'key-value-quoted', 'key-value-unterminated'].includes(d.name)));

/**
 * Whether a match of {@link KEY_VALUE_DETECTORS} shows a placeholder and no
 * credential. Such a match can run on to the end of the line, and in a JSON
 * file a whole section is one line, so what follows the placeholder is checked
 * again by itself. Every match found there is judged once: two detectors can
 * find the same rest, and judging it for each would double the work with every
 * placeholder.
 *
 * Not covered: a value that follows the placeholder without a credential's name
 * beside it (`TOKEN=<your token> q8Zr71`). It cannot be told from prose; a key
 * of a known form is still found there by its own detector.
 * @param {string} match
 * @returns {boolean}
 */
function isPlaceholderShown(match) {
  const matches = new Set([match]);
  // A Set hands out what is added while it is walked, each value once.
  for (const text of matches) {
    const shown = PLACEHOLDER_VALUE_RE.exec(text);
    if (!shown) return false;
    const rest = text.slice(shown[0].length);
    for (const { name, pattern } of KEY_VALUE_DETECTORS) {
      for (const [found] of rest.matchAll(pattern)) if (!isBundleForm(name, found)) matches.add(found);
    }
  }
  return true;
}

/**
 * Whether a key-value match is one of the two forms this bundle emits by
 * construction, described at {@link isStructuralAllowance}.
 * @param {string} detector
 * @param {string} match
 * @returns {boolean}
 */
function isBundleForm(detector, match) {
  if (detector !== 'key-value' && detector !== 'key-value-quoted') return false;
  if (/^"?secret"?\s*:\s*(?:true|false)\s*,?$/.test(match.trim())) return true;
  // The same fixed sentence as JSON text, where the detector's match runs
  // on through the escaped newline into the bullet lines that follow it in
  // the rendered section. Allowed only when every following escaped line
  // is a bullet of that rendering (`- Routes: ...`, `- Read more: ...`).
  const lines = match.trim().split('\\n');
  return lines[0] === 'Secret: the value is never shown, returned or logged' && lines.slice(1).every((l) => l === '' || l.startsWith('- '));
}

/**
 * The documented structural allowances for the scrubber's credential-shape
 * detectors, each a fixed form this bundle emits by construction and that no
 * credential can take. Anything else those detectors find is a leak.
 *
 * - `key-value` / `key-value-quoted` on the registry's own `secret` field
 *   with a JSON boolean value (`"secret": true` / `"secret": false`): the
 *   field says WHETHER a setting is secret; it is never a secret.
 * - `key-value` on the fixed sentence `lib/help-index.js` renders for a
 *   secret entry, `Secret: the value is never shown, returned or logged`.
 * - {@link KEY_VALUE_DETECTORS} on a placeholder (`GITHUB_TOKEN=<your token>`),
 *   the form a guide should use: {@link isPlaceholderShown}.
 * - `bearer` on prose: `Bearer` / `bearer` followed by one plain lowercase
 *   word of fewer than 16 letters and no digits (`a bearer service token`).
 *   A real bearer credential is longer, mixed-case or carries digits and
 *   punctuation; those still fail closed.
 * @param {string} detector
 * @param {string} match
 * @returns {boolean}
 */
function isStructuralAllowance(detector, match) {
  if (KEY_VALUE_DETECTORS.some((d) => d.name === detector)) return isBundleForm(detector, match) || isPlaceholderShown(match);
  if (detector === 'bearer') return /^[Bb]earer\s+[a-z]{1,15}$/.test(match.trim());
  return false;
}

/**
 * A pattern for each private name, however its words are joined: `Acme Portal`
 * also finds `acme-portal`, `ACME_PORTAL`, `acme.portal` and `AcmePortal`, and
 * not `acmeportals`. The product's own names are left out.
 * @param {string[]} names
 * @returns {RegExp[]}
 * @throws {ExportRefused} `USAGE` when a name is not text, or holds no letter or digit
 */
function privateNamePatterns(names) {
  if (!Array.isArray(names)) throw new ExportRefused('USAGE', 'the private names must be a JSON array of strings');
  const patterns = [];
  for (const name of names) {
    const words = typeof name === 'string' ? name.normalize('NFC').replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').split(/[\s._-]+/).filter(Boolean) : [];
    if (!words.some((w) => /[\p{L}\p{N}]/u.test(w))) throw new ExportRefused('USAGE', `not a project name: ${JSON.stringify(name)}`);
    if (PUBLIC_PROJECT_NAMES.includes(words.join('').toLowerCase())) continue;
    const joined = words.map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('[\\s._-]*');
    patterns.push(new RegExp(`(?<![\\p{L}\\p{N}])${joined}(?![\\p{L}\\p{N}])`, 'giu'));
  }
  return patterns;
}

/**
 * Every leak in one text: `f3.findSecrets`' detector hits, re-examined
 * against the allowlist where a detector has a documented public form
 * ({@link isAllowlistedIp}, {@link isPublicExampleHost},
 * {@link isStructuralAllowance}), plus this script's own detectors. Each
 * finding names the detector and a short sample so the source document can
 * be fixed.
 * @param {string} text
 * @param {RegExp[]} [privateNames] - From {@link privateNamePatterns}
 * @returns {Array<{detector: string, sample: string}>}
 */
function findLeaks(text, privateNames = []) {
  const s = String(text);
  const findings = [];
  for (const name of f3.findSecrets(s)) {
    const detector = f3.DETECTORS.find((d) => d.name === name);
    detector.pattern.lastIndex = 0;
    const matches = [...s.matchAll(detector.pattern)].map((m) => m[0]);
    for (const m of matches) {
      if (name === 'ipv4' && isAllowlistedIp(m)) continue;
      if (name === 'email' && isPublicExampleHost(m.split('@')[1] || '')) continue;
      if (isStructuralAllowance(name, m)) continue;
      findings.push({ detector: name, sample: m.slice(0, 60) });
    }
  }
  for (const d of EXPORT_DETECTORS) {
    d.pattern.lastIndex = 0;
    for (const m of s.matchAll(d.pattern)) {
      if (d.allow(m[0])) continue;
      findings.push({ detector: d.name, sample: m[0].slice(0, 60) });
    }
  }
  // An accent can be written as one character or as two; both read the same.
  const composed = s.normalize('NFC');
  for (const pattern of privateNames) {
    for (const m of composed.matchAll(pattern)) findings.push({ detector: 'private-name', sample: m[0].slice(0, 60) });
  }
  // IPv6 loopback is allowed; any other IPv6 literal in prose is a leak.
  for (const m of s.matchAll(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi)) {
    if (m[0] === '::1') continue;
    if (/^(?:\d{1,2}:){2}\d{1,2}$/.test(m[0])) continue; // a clock time, not an address
    findings.push({ detector: 'ipv6', sample: m[0].slice(0, 60) });
  }
  // The shortened forms (`fe80::1`, `fd00::a:1`), which the pattern above misses.
  for (const m of s.matchAll(/(?<![\w:.])[0-9a-f:]*::[0-9a-f:]*(?![\w:])/gi)) {
    if (m[0] === '::' || m[0] === '::1' || !net.isIPv6(m[0])) continue;
    findings.push({ detector: 'ipv6', sample: m[0].slice(0, 60) });
  }
  return findings;
}

/**
 * Validate a video URL: `https://` with a host on {@link PUBLIC_EXAMPLE_HOSTS}, or a relative path with no
 * `..` segment, no leading `//`, and no scheme. Everything else is refused,
 * `javascript:` and `data:` by name.
 * @param {*} url
 * @returns {string} The URL as given, when acceptable
 * @throws {ExportRefused} `BAD_VIDEO_URL`
 */
function validateVideoUrl(url) {
  if (typeof url !== 'string' || url.trim() === '' || url !== url.trim() || /[\s<>"'\\]/.test(url)) {
    throw new ExportRefused('BAD_VIDEO_URL', `videoUrl must be a non-empty string with no whitespace or quotes: ${JSON.stringify(url)}`);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (scheme) {
    if (scheme[1].toLowerCase() !== 'https') {
      throw new ExportRefused('BAD_VIDEO_URL', `videoUrl scheme "${scheme[1]}:" is refused; only https:// or a relative path is accepted`);
    }
    let parsed;
    try { parsed = new URL(url); } catch { throw new ExportRefused('BAD_VIDEO_URL', `videoUrl is not a valid URL: ${url}`); }
    if (!/^https:\/\/[^/]/i.test(url) || !parsed.hostname) throw new ExportRefused('BAD_VIDEO_URL', `videoUrl must be https:// with a host: ${url}`);
    if (parsed.username || parsed.password || /(?:^|\.)localhost$|^\[|^[\d.]+$/.test(parsed.hostname)) {
      throw new ExportRefused('BAD_VIDEO_URL', `videoUrl must name a public host, without a user name: ${url}`);
    }
    if (!isPublicHost(parsed.hostname)) {
      throw new ExportRefused('BAD_VIDEO_URL', `videoUrl host ${parsed.hostname} is not on PUBLIC_EXAMPLE_HOSTS in this script; add it there in a reviewed change: ${url}`);
    }
    return url;
  }
  if (url.startsWith('//')) throw new ExportRefused('BAD_VIDEO_URL', `videoUrl must not be protocol-relative: ${url}`);
  // A browser reads `%2e%2e/` as `../`.
  if (url.replace(/%2e/gi, '.').replace(/%2f|%5c/gi, '/').split(/[\\/]/).includes('..')) throw new ExportRefused('BAD_VIDEO_URL', `videoUrl must not climb with "..": ${url}`);
  return url;
}

/**
 * The realpath of a file that must exist and must not be a symlink.
 * @param {string} file - Absolute path
 * @param {string} what - For the refusal
 * @returns {string}
 * @throws {ExportRefused} `BAD_INPUT`
 */
function _realFile(file, what) {
  let st;
  try { st = fs.lstatSync(file); } catch { throw new ExportRefused('BAD_INPUT', `${what} is missing: ${file}`); }
  if (st.isSymbolicLink()) throw new ExportRefused('BAD_INPUT', `${what} is a symlink and is refused: ${file}`);
  if (!st.isFile()) throw new ExportRefused('BAD_INPUT', `${what} is not a file: ${file}`);
  return fs.realpathSync.native(file);
}

/**
 * Whether `child` is inside `parent` (both absolute, both real).
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
function _inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Validate reserved identities before reading any page. Compare aliases as
 * strings so unrelated manifest paths are never probed on disk.
 * @param {object[]} pages
 */
function validateExtraPages(pages) {
  for (const required of PUBLIC_EXTRA_PAGES) {
    const matches = pages.filter((page) =>
      page.id.toLowerCase() === required.id ||
      path.posix.normalize(page.path.replaceAll('\\', '/')).toLowerCase() === required.path);
    if (matches.length !== 1 || matches[0].id !== required.id || matches[0].path !== required.path) {
      throw new ExportRefused('BAD_INPUT', `expected exactly one ${required.id} at ${required.path}`);
    }
  }
}

/**
 * Resolve only the help pages, required public extras and registry.
 * @param {string} root - The repository checkout (absolute)
 * @returns {{manifest: object, helpManifest: object, pages: Array<{id: string, path: string, file: string}>, registry: object}}
 * @throws {ExportRefused} `BAD_INPUT`
 */
function resolveInputs(root) {
  const realRoot = fs.realpathSync.native(root);
  const helpDir = path.join(realRoot, HELP_DIR);
  let realHelpDir;
  try { realHelpDir = fs.realpathSync.native(helpDir); } catch { throw new ExportRefused('BAD_INPUT', `${HELP_DIR} is missing under ${realRoot}`); }
  if (realHelpDir !== helpDir) throw new ExportRefused('BAD_INPUT', `${HELP_DIR} is a link to another folder and is refused: ${realHelpDir}`);
  const manifestFile = _realFile(path.join(realRoot, helpIndex.MANIFEST_PATH), 'the manual manifest');
  let manifest;
  try {
    manifest = productManual.readManualManifest(manifestFile);
  } catch (err) {
    if (!(err instanceof productManual.ProductManualError)) throw err;
    throw new ExportRefused('BAD_INPUT', err.message);
  }
  validateExtraPages(manifest.pages);
  const pages = [];
  let helpCount = 0;
  for (const page of manifest.pages) {
    if (PUBLIC_EXTRA_PAGES.some((extra) => extra.id === page.id)) {
      const expected = path.join(realRoot, page.path);
      const file = _realFile(expected, page.id);
      if (file !== expected || path.dirname(file) !== path.join(realRoot, 'docs')) {
        throw new ExportRefused('BAD_INPUT', `${page.id} must resolve to ${page.path}`);
      }
      pages.push({ id: page.id, path: page.path, file });
      continue;
    }
    if (!page.path.startsWith(`${HELP_DIR}/`)) continue;
    if (!/^[a-z0-9-]+$/.test(page.id)) throw new ExportRefused('BAD_INPUT', `help page id may hold only a-z, 0-9 and "-": ${JSON.stringify(page.id)}`);
    if (Object.values(helpIndex.VIRTUAL_PAGES).some((v) => v.id === page.id)) throw new ExportRefused('BAD_INPUT', `help page id belongs to a page made from the registry: ${page.id}`);
    const base = path.basename(page.path);
    if (page.path !== `${HELP_DIR}/${base}` || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(base)) {
      throw new ExportRefused('BAD_INPUT', `help page path is not a plain file name under ${HELP_DIR}/: ${page.path}`);
    }
    const file = _realFile(path.join(realRoot, page.path), `help page ${page.id}`);
    if (!_inside(file, realHelpDir) || path.dirname(file) !== realHelpDir) {
      throw new ExportRefused('BAD_INPUT', `help page ${page.id} resolves outside ${HELP_DIR}/: ${file}`);
    }
    pages.push({ id: page.id, path: page.path, file });
    helpCount += 1;
  }
  if (helpCount === 0) throw new ExportRefused('BAD_INPUT', `the manifest names no page under ${HELP_DIR}/`);
  const registryFile = _realFile(path.join(realRoot, helpIndex.REGISTRY_PATH), 'the settings registry');
  if (!_inside(registryFile, realRoot)) throw new ExportRefused('BAD_INPUT', `the settings registry resolves outside the checkout: ${registryFile}`);
  const registry = helpIndex.loadRegistry(registryFile);
  const helpManifest = { ...manifest, pages: manifest.pages.filter((p) => pages.some((x) => x.id === p.id)) };
  return { manifest, helpManifest, pages, registry };
}

/**
 * The public form of one registry entry: metadata for every entry, and the
 * default only for an entry that is neither secret nor internal. A setting the
 * code stores no default for says `noDefault` instead.
 * @param {object} entry
 * @returns {object}
 * @throws {ExportRefused} `REGISTRY_SECRET_VALUE` when a guarded entry carries a value
 */
function sanitizeRegistryEntry(entry) {
  const guarded = entry.secret === true || entry.exposure === 'internal';
  const forbidden = ['default', 'value', 'exampleSecret'].filter((k) => Object.prototype.hasOwnProperty.call(entry, k));
  if (guarded && forbidden.length > 0) {
    throw new ExportRefused('REGISTRY_SECRET_VALUE',
      `registry entry ${entry.scope}.${entry.key} is ${entry.secret ? 'secret' : 'internal'} but carries ${forbidden.join(', ')}; fix docs/settings-registry.json`);
  }
  const out = {
    key: entry.key, scope: entry.scope, title: entry.title, summary: entry.summary, type: entry.type,
    exposure: entry.exposure, secret: entry.secret === true, routes: [...entry.routes], help: entry.help
  };
  if (entry.uiSurface) out.uiSurface = entry.uiSurface;
  if (entry.restart) out.restart = true;
  if (entry.exposure === 'internal') out.internalReason = entry.internalReason;
  if (entry.riskLevel) out.riskLevel = entry.riskLevel;
  if (entry.configFile) out.configFile = entry.configFile;
  if (entry.alsoWrittenBy) out.alsoWrittenBy = [...entry.alsoWrittenBy];
  if (entry.noDefault) out.noDefault = true;
  else if (!guarded) out.default = entry.default;
  return out;
}

/**
 * The video slot for a page, from an explicit map first, else from a
 * `<!-- tc:video <url> -->` marker in the page itself. Validated either way.
 * @param {string} pageId
 * @param {string} markdown
 * @param {Record<string, string>} videos - pageId -> url
 * @returns {string|null}
 */
function _videoFor(pageId, markdown, videos) {
  if (videos && Object.prototype.hasOwnProperty.call(videos, pageId)) return validateVideoUrl(videos[pageId]);
  const marker = /<!--\s*tc:video\s+(\S+)\s*-->/.exec(markdown);
  return marker ? validateVideoUrl(marker[1]) : null;
}

/**
 * Every text inside a JSON value: its strings, and the names of its fields.
 * @param {*} value
 * @returns {string[]}
 */
function _textsIn(value) {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, inner]) => [...(Array.isArray(value) ? [] : [key]), ..._textsIn(inner)]);
}

/**
 * Build the whole bundle in memory. Nothing is written here, so a refusal
 * anywhere leaves no partial bundle behind. `privateNames: false` exports
 * without that check on purpose; no list, or one with nothing to look for, is
 * refused, because the export would pass as checked.
 * @param {{root: string, version: string, videos?: Record<string, string>, privateNames: string[]|false, stamp?: boolean}} options
 * @returns {{files: Record<string, string>, snapshot: object, leaks: never[]}} `files` maps bundle-relative path -> contents
 * @throws {ExportRefused} `LEAK`, `REGISTRY_SECRET_VALUE`, `BAD_VIDEO_URL`, `BAD_VIDEO_PAGE`, `BAD_INPUT`, `USAGE`
 */
function buildBundle(options) {
  const privateNames = options.privateNames === false ? [] : privateNamePatterns(options.privateNames);
  if (options.privateNames !== false && privateNames.length === 0) {
    throw new ExportRefused('USAGE', 'the private names hold nothing to look for; list this install\'s project, machine and account names, or use --no-private-names');
  }
  const { manifest, helpManifest, pages, registry } = resolveInputs(options.root);
  const contents = {};
  for (const page of pages) {
    const bytes = fs.readFileSync(page.file);
    if (!isUtf8(bytes)) throw new ExportRefused('BAD_INPUT', `${page.path} must be UTF-8`);
    contents[page.path] = bytes.toString('utf8');
  }
  for (const id of Object.keys(options.videos || {})) {
    if (!pages.some((page) => page.id === id)) throw new ExportRefused('BAD_VIDEO_PAGE', `--videos names no help page of this export: ${id}`);
  }
  // One snapshot for all public Markdown and the registry's virtual pages.
  const snapshot = helpIndex.buildHelpSnapshot(helpManifest, contents, registry, options.version);
  if (snapshot.missingPages.length > 0) throw new ExportRefused('BAD_INPUT', `pages without text: ${snapshot.missingPages.join(', ')}`);

  const sanitizedRegistry = {
    schema: registry.schema,
    description: registry.description || null,
    exposures: registry.exposures || null,
    riskLevels: registry.riskLevels || null,
    entries: registry.entries.map(sanitizeRegistryEntry),
    // `unusedModule` stays out: it names a source file, for the registry's own test.
    exclusions: (registry.exclusions || []).map(({ key, scope, reason }) => ({ key, scope, reason }))
  };
  const pageFileName = (id) => `pages/${id}.md`;
  const outManifest = {
    schema: BUNDLE_SCHEMA,
    version: options.version,
    pages: snapshot.pages.map((p) => {
      const isVirtual = Object.values(helpIndex.VIRTUAL_PAGES).some((v) => v.id === p.id);
      const source = isVirtual ? null : pages.find((x) => x.id === p.id);
      const entry = {
        id: p.id,
        title: p.title,
        file: pageFileName(p.id),
        virtual: isVirtual,
        audience: [...p.audience],
        sections: snapshot.sections.filter((s) => s.pageId === p.id).map((s) => ({ anchor: s.anchor, heading: s.heading, citation: s.citation }))
      };
      if (p.id === 'api-guide') {
        // Hash the exact UTF-8 page, including its original line endings.
        entry.integrity = 'sha256-' + createHash('sha256').update(contents[source.path]).digest('base64');
      }
      const videoUrl = isVirtual ? null : _videoFor(p.id, contents[source.path], options.videos || {});
      if (videoUrl) entry.videoUrl = videoUrl;
      return entry;
    })
  };
  const searchIndex = {
    schema: BUNDLE_SCHEMA,
    version: options.version,
    sections: snapshot.sections.map((s) => ({
      citation: s.citation, pageId: s.pageId, pageTitle: s.pageTitle, anchor: s.anchor, heading: s.heading, text: s.text, audience: [...s.audience]
    }))
  };
  const files = {};
  for (const page of pages) files[pageFileName(page.id)] = contents[page.path];
  const rendered = helpIndex.renderRegistryPages(registry);
  for (const scope of helpIndex.SCOPES) files[pageFileName(helpIndex.VIRTUAL_PAGES[scope].id)] = rendered.contentsByPath[helpIndex.VIRTUAL_PAGES[scope].path];
  const json = { 'manifest.json': outManifest, 'settings-registry.json': sanitizedRegistry, 'search-index.json': searchIndex };
  const bundle = { schema: BUNDLE_SCHEMA, version: options.version, files: [...Object.keys(files), ...Object.keys(json)].sort(), source: { manualManifestPages: manifest.pages.length, helpPages: pages.length, registryEntries: registry.entries.length } };
  if (options.stamp) bundle.generatedAt = new Date().toISOString();
  json['bundle.json'] = bundle;
  for (const [file, value] of Object.entries(json)) files[file] = `${JSON.stringify(value, null, 2)}\n`;

  // Fail closed: every byte that would be published is checked, and one hit
  // anywhere refuses the whole bundle. A JSON value is also checked before it
  // is escaped: `\n` glues its `n` to the word after a line break.
  const found = new Map();
  for (const [file, text] of Object.entries(files)) {
    for (const part of [text, ..._textsIn(json[file])]) {
      for (const hit of findLeaks(part, privateNames)) found.set(JSON.stringify([file, hit.detector, hit.sample]), { file, ...hit });
    }
  }
  const leaks = [...found.values()];
  if (leaks.length > 0) {
    throw new ExportRefused('LEAK',
      `refusing to export: ${leaks.length} possible leak(s); fix the source document, this script never scrubs\n`
      + leaks.map((l) => `  ${l.file}: ${l.detector}: ${l.sample}`).join('\n'), { leaks });
  }
  return { files, snapshot, leaks: [] };
}

/**
 * Resolve and vet the output directory. It must be missing or empty. Refuses a
 * target inside the repository checkout, under `docs/` or `website/`, or on any
 * path that names `TangleClaw-Website`, unless `forceTmpTarget` is set and the
 * target is inside the OS temp directory. The comparison uses the names on disk
 * (`realpathSync.native`): a Mac opens `DOCS` as `docs`.
 * @param {string|undefined} out - As given on the command line
 * @param {{root: string, forceTmpTarget?: boolean}} options
 * @returns {string} The absolute target
 * @throws {ExportRefused} `USAGE` when missing, `BAD_TARGET` when refused
 */
function resolveOutDir(out, options) {
  if (typeof out !== 'string' || out.trim() === '') throw new ExportRefused('USAGE', '--out <dir> is required');
  const target = path.resolve(out);
  // Realpath the nearest existing ancestor so a symlinked parent cannot hide the checkout.
  let probe = target;
  while (!fs.lstatSync(probe, { throwIfNoEntry: false })) probe = path.dirname(probe);
  let realProbe;
  try { realProbe = fs.realpathSync.native(probe); } catch { throw new ExportRefused('BAD_TARGET', `--out goes through a link to nowhere: ${probe}`); }
  const realTarget = path.join(realProbe, path.relative(probe, target));
  const realRoot = fs.realpathSync.native(options.root);
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const inTmp = _inside(realTarget, realTmp);
  const namesWebsite = /(^|[\\/])TangleClaw-Website([\\/]|$)/i.test(realTarget) || /(^|[\\/])TangleClaw-Website([\\/]|$)/i.test(target);
  const insideRepo = _inside(realTarget, realRoot);
  const refusedWhy = insideRepo ? 'inside the repository checkout' : namesWebsite ? 'on a TangleClaw-Website path' : null;
  if (refusedWhy && !(options.forceTmpTarget && inTmp)) {
    throw new ExportRefused('BAD_TARGET', `refusing to write ${refusedWhy}: ${target} (this script never publishes; export to a directory outside the checkout${options.forceTmpTarget ? '' : ', or use --force-tmp-target against a temp directory in tests'})`);
  }
  if (fs.existsSync(realTarget)) {
    if (!fs.statSync(realTarget).isDirectory()) throw new ExportRefused('BAD_TARGET', `--out is not a directory: ${target}`);
    if (fs.readdirSync(realTarget).length > 0) throw new ExportRefused('BAD_TARGET', `--out must be missing or empty, so that no page of an earlier export stays in it: ${target}`);
  }
  return realTarget;
}

/**
 * Write a built bundle to disk, creating `pages/`. Nothing that is already
 * there is written over or followed.
 * @param {string} outDir - A vetted absolute directory
 * @param {Record<string, string>} files
 * @returns {string[]} The bundle-relative paths written, sorted
 */
function writeBundle(outDir, files) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(path.join(outDir, 'pages'));
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(outDir, rel), text, { flag: 'wx' });
  return Object.keys(files).sort();
}

/**
 * The whole export: resolve inputs, build, vet the target, write.
 * @param {{out: string, root?: string, version?: string, videos?: Record<string, string>, privateNames: string[]|false, stamp?: boolean, forceTmpTarget?: boolean}} options
 * @returns {{outDir: string, files: string[], sections: number, pages: number}}
 */
function exportPublicHelpKb(options) {
  const root = options.root || path.join(__dirname, '..');
  const version = options.version || JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8')).version;
  const outDir = resolveOutDir(options.out, { root, forceTmpTarget: options.forceTmpTarget === true });
  const built = buildBundle({ root, version, videos: options.videos, privateNames: options.privateNames, stamp: options.stamp === true });
  const files = writeBundle(outDir, built.files);
  return { outDir, files, sections: built.snapshot.sections.length, pages: built.snapshot.pages.length };
}

/**
 * Parse the command line.
 * @param {string[]} argv - Arguments after the script name
 * @returns {{out?: string, root?: string, version?: string, videosFile?: string, privateNamesFile?: string, noPrivateNames: boolean, stamp: boolean, forceTmpTarget: boolean, help: boolean}}
 * @throws {ExportRefused} `USAGE`
 */
function parseArgs(argv) {
  const opts = { noPrivateNames: false, stamp: false, forceTmpTarget: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new ExportRefused('USAGE', `${a} needs a value`); i += 1; return argv[i]; };
    if (a === '--out') opts.out = val();
    else if (a === '--root') opts.root = val();
    else if (a === '--version') opts.version = val();
    else if (a === '--videos') opts.videosFile = val();
    else if (a === '--private-names') opts.privateNamesFile = val();
    else if (a === '--no-private-names') opts.noPrivateNames = true;
    else if (a === '--stamp') opts.stamp = true;
    else if (a === '--force-tmp-target') opts.forceTmpTarget = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new ExportRefused('USAGE', `unknown argument: ${a}`);
  }
  return opts;
}

/** The usage text. */
const USAGE = 'usage: node scripts/export-public-help-kb.js --out <dir> (--private-names <json> | --no-private-names) [--root <repo>] [--version X.Y.Z] [--videos <json>] [--stamp] [--force-tmp-target]\n'
  + '  --out must be missing or empty.\n'
  + '  --private-names is a JSON array of this install\'s project names; put its machine and account names in it too.';

/**
 * CLI entry.
 * @param {string[]} argv
 * @param {{stdout: function(string): void, stderr: function(string): void}} io
 * @returns {number} Exit code
 */
function main(argv, io) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.stderr(`${err.message}\n${USAGE}\n`);
    return EXIT.USAGE;
  }
  if (opts.help) { io.stdout(`${USAGE}\n`); return EXIT.OK; }
  try {
    if (Boolean(opts.privateNamesFile) === opts.noPrivateNames) {
      throw new ExportRefused('USAGE', 'give --private-names <json>, a JSON array of this install\'s project, machine and account names, so that a page naming one is refused; or --no-private-names to export without that check');
    }
    const privateNames = opts.privateNamesFile ? JSON.parse(fs.readFileSync(path.resolve(opts.privateNamesFile), 'utf8')) : false;
    let videos;
    if (opts.videosFile) {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(opts.videosFile), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ExportRefused('USAGE', '--videos must be a JSON object of pageId -> url');
      videos = parsed;
    }
    if (privateNames === false && !opts.noPrivateNames) throw new ExportRefused('USAGE', 'the private names must be a JSON array of strings');
    const result = exportPublicHelpKb({ out: opts.out, root: opts.root, version: opts.version, videos, privateNames, stamp: opts.stamp, forceTmpTarget: opts.forceTmpTarget });
    io.stdout(`exported ${result.pages} page(s), ${result.sections} section(s) to ${result.outDir}\n${result.files.map((f) => `  ${f}`).join('\n')}\n`);
    return EXIT.OK;
  } catch (err) {
    if (err instanceof ExportRefused) {
      io.stderr(`export refused [${err.code}]: ${err.message}\n`);
      return err.code === 'USAGE' ? EXIT.USAGE : EXIT.REFUSED;
    }
    io.stderr(`export failed: ${err && err.stack ? err.stack : err}\n`);
    return EXIT.UNEXPECTED;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2), { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) });
}

module.exports = {
  BUNDLE_SCHEMA,
  EXIT,
  HELP_DIR,
  PUBLIC_EXTRA_PAGES,
  PUBLIC_EXAMPLE_HOSTS,
  PUBLIC_TANGLECLAW_PATHS,
  PUBLIC_HOME_PATHS,
  EXPORT_DETECTORS,
  ExportRefused,
  isAllowlistedIp,
  isPublicExampleHost,
  isPublicWebAddress,
  isNamedNotShown,
  isStructuralAllowance,
  privateNamePatterns,
  findLeaks,
  validateVideoUrl,
  resolveInputs,
  sanitizeRegistryEntry,
  buildBundle,
  resolveOutDir,
  writeBundle,
  exportPublicHelpKb,
  parseArgs,
  main
};
