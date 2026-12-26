'use strict';

/**
 * Grounded Sprint Report indexer and epistemic query core for TangleLens (#3428).
 *
 * Reads sprint reports into deterministic evidence chunks: the published pages
 * that `lib/tanglelens-reports.js` hands over, or a folder tree of HTML,
 * Markdown, and JSON metric bundles. A query is
 * answered only with verbatim snippets from that index. There is no model
 * call. A request that includes a caller-authored draft is rejected. The
 * citation checker never returns that prose, never treats a known evidence
 * id as verification, and never copies a caller chart target.
 *
 * Internal and live-demo use only. This module writes nothing and does not
 * register a static public export.
 *
 * @module lib/tanglelens-engine
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  CANONICAL_SECTIONS,
  extractJsonAnchor,
  extractSection,
  toPlainText
} = require('./v6/sprint-report-validator-v3');

/** Citation types the query contract allows. */
const EVIDENCE_TYPES = Object.freeze(['pr', 'issue', 'commit', 'metric', 'report_section']);

/** Chart actions a grounded answer may request. */
const CHART_ACTIONS = Object.freeze(['highlight_bar', 'filter_series', 'zoom_metric', 'show_evidence', 'reset']);

/** Default GitHub slug for pull, issue, and commit URLs. */
const DEFAULT_REPO = 'Jason-Vaughan/TangleClaw';

/** Longest accepted question, in characters. */
const MAX_QUESTION_CHARS = 500;

/** Longest verbatim snippet stored on a chunk. */
const MAX_SNIPPET_CHARS = 240;

/** How many evidence chunks one answer may cite. */
const MAX_CITATIONS = 4;

/** Files larger than this are skipped so one artifact cannot dominate the index. */
const MAX_FILE_BYTES = 1000000;

/**
 * How many files one signature walk records. The walk stops after this many
 * so a huge tree cannot be stated on the request path. Files past the cap
 * are absent from the index as well.
 */
const MAX_SIGNATURE_FILES = 256;

/**
 * How many bytes one signature walk may hash. Once the next file would pass
 * this total, that file and every later file are recorded from size and
 * mtime only. The cap is the sum of the files actually read.
 */
const MAX_SIGNATURE_HASH_BYTES = 2000000;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'what', 'does', 'how', 'are',
  'was', 'were', 'from', 'into', 'about', 'have', 'has', 'had', 'but',
  'you', 'your', 'our', 'its', 'can', 'any', 'all',
  // Of one or two letters. Any other short word is compared, because "QA", "UI" and "CI" change a question.
  // "no" is a negation: questionHasNegation sees it.
  'a', 'am', 'an', 'as', 'at', 'be', 'by', 'do', 'he', 'i', 'if', 'in', 'is', 'it', 'me', 'my', 'no',
  'of', 'on', 'or', 'so', 'to', 'us', 'we'
]);

/** Question words that flip a claim. With one of them no answer is verified. */
const NEGATIONS = new Set(['not', 'no', 'never', 'without', 'nor', 'neither']);

/** The value of each number word that is read like its digits. */
const SPELLED_VALUES = new Map([
  ...['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
    'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'].map((word, at) => [word, at]),
  ...['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'].map((word, at) => [word, (at + 2) * 10])
]);

/** Number words from one to nine, those from twenty to ninety, and any number below one hundred. */
const SPELLED_UNIT = [...SPELLED_VALUES.keys()].slice(1, 10).join('|');
const SPELLED_TENS = [...SPELLED_VALUES.keys()].slice(20).join('|');
const SPELLED_BELOW_100 = `(?:${SPELLED_TENS})(?:[\\s-]+(?:${SPELLED_UNIT}))?|${[...SPELLED_VALUES.keys()].slice(0, 20).join('|')}`;

/** A number in words, up to "nine hundred and ninety-nine". The "one" in "one-off" is none. */
const SPELLED_PATTERN = new RegExp(
  `\\b(?:(?:(${SPELLED_UNIT})\\s+)?(hundred)(?:\\s+(?:and\\s+)?(${SPELLED_BELOW_100}))?|(${SPELLED_BELOW_100}))\\b(?!-[a-z0-9])`, 'g');

/**
 * One token: a version or a number with its percent sign, or a word. Whatever
 * is written in one piece stays one token, so no number is read as a part of a
 * longer one: "17.6h", "13,227ms", "14:43Z", "2026-12-26" and "18-20" hold
 * neither 17 nor 13, 14, 26 or 18. A word joined by hyphens is one word too:
 * "fail-closed" does not say that something was closed.
 */
const TOKEN_PATTERN = /(?:v?\d+(?:\.\d+)+|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+)(?![\p{L}\p{N}]|[.,:_'–-]\d)(?:\s?%|\s+percent\b)?|[\p{L}\p{N}]+(?:(?:['-]|(?<=\d)[.,:_–](?=\d))[\p{L}\p{N}]+)*/gu;

/** A version as {@link readText} writes it. */
const VERSION_FIGURE = /^v\d+(?:\.\d+)+$/;

const PR_PATTERN = /\bPR\s*#(\d{1,6})\b/gi;
const ISSUE_PATTERN = /\b(?:issue|fixes|closes)\s*#(\d{1,6})\b|\(\s*#(\d{1,6})\s*\)/gi;
const COMMIT_PATTERN = /\b(?:commit|sha)\s+([0-9a-f]{7,40})\b/gi;
const KAIZEN_PATTERN = /\b((?:KR|KAIZEN|KZ)-[A-Za-z0-9-]+)\b/g;
const GATE_PATTERN = /\bgate pass(?: rate)?\s*[:=]?\s*(\d+\s*\/\s*\d+|\d+(?:\.\d+)?%)/i;
const ENGINE_PATTERN = /\b(claude|codex|grok|antigravity)\b[^.\n]{0,24}\b(\d+)\b/gi;

/**
 * A GitHub `owner/name` slug, or the default when the option is unusable.
 * @param {string} [repo]
 * @returns {string}
 */
function repoSlug(repo) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || '') ? repo : DEFAULT_REPO;
}

/**
 * A resolvable GitHub blob URL for one report artifact. The anchor is the
 * section id, preserved so a citation opens that section.
 * @param {string} repo
 * @param {string} rel - Path under `docs/reports`.
 * @param {string} [anchor]
 * @returns {string}
 */
function reportBlobUrl(repo, rel, anchor) {
  const base = `https://github.com/${repo}/blob/main/docs/reports/${rel}`;
  return anchor ? `${base}#${anchor}` : base;
}

/**
 * Lowercase an identifier and keep only characters that are safe in an evidence id.
 * @param {string} value
 * @returns {string}
 */
function sanitizeKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

/**
 * Collapse whitespace and clamp a verbatim passage.
 * @param {string} text
 * @returns {string}
 */
function snippetOf(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_SNIPPET_CHARS) return flat;
  return `${cutAtWord(flat, MAX_SNIPPET_CHARS - 1)}…`;
}

/**
 * The first `end` characters, less a word or number that the cut would split:
 * half of "13,227" is another number. One unbroken string is cut as it stands.
 * @param {string} text
 * @param {number} end
 * @returns {string}
 */
function cutAtWord(text, end) {
  const head = text.slice(0, end);
  if (end >= text.length || /\s/.test(text[end])) return head.trimEnd();
  const space = head.search(/\s\S*$/);
  return space > 0 ? head.slice(0, space).trimEnd() : head;
}

/**
 * The sentence-sized window around one match, still verbatim.
 * @param {string} text
 * @param {number} at
 * @returns {string}
 */
function windowAround(text, at) {
  const start = Math.max(0, text.lastIndexOf('. ', Math.max(0, at - 1)) + 1);
  const next = text.indexOf('. ', at);
  if (next === -1) return snippetOf(text.slice(start, at) + cutAtWord(text.slice(at), 180));
  return snippetOf(text.slice(start, next + 1));
}

/**
 * Signature of the regular files under `root`, in walk order, bounded by
 * file count and hashed bytes. A file the indexer would read is
 * `relative:size:mtimeMs:sha256`. A file larger than `MAX_FILE_BYTES`, or a
 * file that would push the hashed total past `MAX_SIGNATURE_HASH_BYTES`, is
 * not read; its row is `relative:size:mtimeMs:metadata`. The walk records at
 * most `MAX_SIGNATURE_FILES` files and then adds `truncated:file-cap`. A
 * missing directory is `missing`.
 * @param {string} root
 * @returns {string}
 */
function treeSignature(root) {
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) return 'missing';
  const { files, truncated } = collectFiles(root);
  const rows = [];
  let hashedBytes = 0;
  let hashCapped = false;
  for (const file of files) {
    const stat = fs.statSync(file);
    const rel = path.relative(root, file).split(path.sep).join('/');
    const prefix = `${rel}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    const oversize = stat.size > MAX_FILE_BYTES;
    const overBudget = !oversize && (hashCapped || hashedBytes + stat.size > MAX_SIGNATURE_HASH_BYTES);
    if (oversize || overBudget) {
      if (overBudget) hashCapped = true;
      rows.push(`${prefix}:metadata`);
      continue;
    }
    hashedBytes += stat.size;
    const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    rows.push(`${prefix}:${digest}`);
  }
  if (truncated) rows.push('truncated:file-cap');
  return rows.join('\n');
}

/**
 * Regular files under `root`, in deterministic walk order, skipping dot
 * directories and symlinks. The walk stops once `MAX_SIGNATURE_FILES` files
 * have been recorded. One extra file sets `truncated` and is not recorded.
 * @param {string} root
 * @returns {{files: string[], truncated: boolean}}
 */
function collectFiles(root) {
  const files = [];
  let truncated = false;
  /**
   * @param {string} dir
   * @returns {void}
   */
  const walk = (dir) => {
    if (truncated) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= MAX_SIGNATURE_FILES) {
        truncated = true;
        return;
      }
      files.push(abs);
    }
  };
  walk(root);
  return { files, truncated };
}

/**
 * Report id for one artifact: its directory name, or the file stem at the root.
 * @param {string} root
 * @param {string} file
 * @returns {string}
 */
function reportIdFor(root, file) {
  const rel = path.relative(root, file).split(path.sep).join('/');
  const dir = path.posix.dirname(rel);
  if (dir !== '.') return sanitizeKey(dir.split('/')[0]);
  return sanitizeKey(path.posix.basename(rel, path.posix.extname(rel)));
}

/**
 * @param {string} file
 * @returns {string}
 */
function readCapped(file) {
  const stat = fs.statSync(file);
  if (stat.size > MAX_FILE_BYTES) return '';
  return fs.readFileSync(file, 'utf8');
}

/**
 * Sections of an HTML report. Canonical contract sections come first.
 * @param {string} html
 * @returns {Array<{id: string, text: string}>}
 */
function sectionsFromHtml(html) {
  const found = [];
  const seen = new Set();
  const push = (id, raw) => {
    const key = sanitizeKey(id);
    const text = toPlainText(raw);
    if (!key || !text || seen.has(key)) return;
    seen.add(key);
    found.push({ id: key, text });
  };
  for (const id of CANONICAL_SECTIONS) push(id, extractSection(html, id));
  const re = /<section[^>]+id="([^"]+)"[^>]*>([\s\S]*?)<\/section>/gi;
  let match;
  while ((match = re.exec(html))) push(match[1], match[2]);
  if (found.length === 0) push('document', html);
  return found;
}

/**
 * Sections of a Markdown report, split on headings.
 * @param {string} markdown
 * @returns {Array<{id: string, text: string}>}
 */
function sectionsFromMarkdown(markdown) {
  const parts = String(markdown || '').split(/\n(?=#{1,3} )/);
  const found = [];
  for (const part of parts) {
    const heading = (part.split('\n')[0] || '').replace(/^#{1,3}\s+/, '').trim();
    const body = part.replace(/^#{1,3}.*\n?/, '').trim() || part.trim();
    const id = sanitizeKey(heading) || 'document';
    const text = body.replace(/\s+/g, ' ').trim();
    if (text) found.push({ id, text });
  }
  return found;
}

/**
 * Build one evidence record.
 * @param {object} fields
 * @returns {object}
 */
function chunk(fields) {
  return {
    evidenceId: `${fields.type}:${fields.reportId}:${fields.key}`,
    type: fields.type,
    reportId: fields.reportId,
    key: fields.key,
    label: fields.label,
    url: fields.url,
    snippet: snippetOf(fields.snippet)
  };
}

/**
 * Pull PR, issue, commit, gate, engine, and Kaizen mentions out of one section.
 * @param {object} section
 * @param {string} reportId
 * @param {string} sectionUrl
 * @param {string} repo
 * @param {Map<string, object>} into
 * @returns {void}
 */
function chunksFromText(section, reportId, sectionUrl, repo, into) {
  const text = section.text;
  const take = (pattern, describe) => {
    const re = new RegExp(pattern.source, pattern.flags);
    let match;
    while ((match = re.exec(text))) {
      const described = describe(match);
      if (!described || into.has(described.evidenceId)) continue;
      described.snippet = described.snippet || windowAround(text, match.index);
      into.set(described.evidenceId, described);
    }
  };
  take(PR_PATTERN, (match) => chunk({
    type: 'pr',
    reportId,
    key: match[1],
    label: `PR #${match[1]}`,
    url: `https://github.com/${repo}/pull/${match[1]}`,
    snippet: ''
  }));
  take(ISSUE_PATTERN, (match) => {
    const number = match[1] || match[2];
    return chunk({
      type: 'issue',
      reportId,
      key: number,
      label: `Issue #${number}`,
      url: `https://github.com/${repo}/issues/${number}`,
      snippet: ''
    });
  });
  take(COMMIT_PATTERN, (match) => chunk({
    type: 'commit',
    reportId,
    key: match[1].toLowerCase(),
    label: `Commit ${match[1].slice(0, 7)}`,
    url: `https://github.com/${repo}/commit/${match[1].toLowerCase()}`,
    snippet: ''
  }));
  take(KAIZEN_PATTERN, (match) => chunk({
    type: 'metric',
    reportId,
    key: sanitizeKey(match[1]),
    label: match[1].toUpperCase(),
    url: sectionUrl,
    snippet: ''
  }));
  const gate = GATE_PATTERN.exec(text);
  if (gate) {
    const item = chunk({
      type: 'metric',
      reportId,
      key: 'gate-pass-rate',
      label: 'Gate pass rate',
      url: sectionUrl,
      snippet: windowAround(text, gate.index)
    });
    if (!into.has(item.evidenceId)) into.set(item.evidenceId, item);
  }
  const engineRe = new RegExp(ENGINE_PATTERN.source, ENGINE_PATTERN.flags);
  const engineMatch = engineRe.exec(text);
  if (engineMatch) {
    const item = chunk({
      type: 'metric',
      reportId,
      key: 'engine-mix',
      label: 'Engine mix',
      url: sectionUrl,
      snippet: windowAround(text, engineMatch.index)
    });
    if (!into.has(item.evidenceId)) into.set(item.evidenceId, item);
  }
}

/**
 * Metric chunks from a JSON object (engine mix, gate rate, Kaizen, release commit).
 * @param {object} value
 * @param {string} reportId
 * @param {string} url
 * @param {string} repo
 * @param {Map<string, object>} into
 * @returns {void}
 */
function chunksFromJson(value, reportId, url, repo, into) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const put = (item) => {
    if (item && item.snippet && !into.has(item.evidenceId)) into.set(item.evidenceId, item);
  };
  if (value.gatePassRate != null) {
    put(chunk({
      type: 'metric', reportId, key: 'gate-pass-rate', label: 'Gate pass rate', url,
      snippet: `Gate pass rate: ${value.gatePassRate}`
    }));
  }
  if (value.engineMix && typeof value.engineMix === 'object' && !Array.isArray(value.engineMix)) {
    const parts = Object.keys(value.engineMix).sort().map((key) => `${key}=${value.engineMix[key]}`);
    put(chunk({
      type: 'metric', reportId, key: 'engine-mix', label: 'Engine mix', url,
      snippet: `Engine mix: ${parts.join(', ')}`
    }));
  }
  if (typeof value.releaseCommit === 'string' && /^[0-9a-f]{7,40}$/i.test(value.releaseCommit)) {
    const sha = value.releaseCommit.toLowerCase();
    put(chunk({
      type: 'commit', reportId, key: sha, label: `Commit ${sha.slice(0, 7)}`,
      url: `https://github.com/${repo}/commit/${sha}`,
      snippet: `Release commit ${sha}`
    }));
  }
  const kaizen = Array.isArray(value.kaizen) ? value.kaizen : [];
  for (const item of kaizen) {
    if (!item || typeof item.id !== 'string') continue;
    const detail = item.measurement || item.status || '';
    put(chunk({
      type: 'metric', reportId, key: sanitizeKey(item.id), label: item.id,
      url, snippet: detail ? `${item.id}: ${detail}` : item.id
    }));
  }
  const flat = [];
  for (const key of Object.keys(value).sort()) {
    if (flat.length >= 12) break;
    if (['gatePassRate', 'engineMix', 'releaseCommit', 'kaizen'].includes(key)) continue;
    const field = value[key];
    if (typeof field === 'string' || typeof field === 'number') flat.push(`${key}: ${field}`);
  }
  if (flat.length) {
    put(chunk({
      type: 'metric', reportId, key: 'bundle', label: 'Metric bundle', url,
      snippet: flat.join('; ')
    }));
  }
}

/**
 * Evidence of one report page or document: a chunk for each section, then what
 * its text and its metrics block name. A chunk that is already known stays.
 * @param {string} text
 * @param {{reportId: string, markdown: boolean, repo: string, urlFor: function(string=): string}} page -
 *   `urlFor` gives the page's address, or that of one section.
 * @param {Map<string, object>} into
 * @returns {void}
 */
function chunksFromPage(text, page, into) {
  const { reportId, repo, urlFor } = page;
  for (const section of page.markdown ? sectionsFromMarkdown(text) : sectionsFromHtml(text)) {
    const url = urlFor(section.id);
    const sectionChunk = chunk({
      type: 'report_section',
      reportId,
      key: section.id,
      label: section.id.replace(/-/g, ' '),
      url,
      snippet: section.text
    });
    if (!into.has(sectionChunk.evidenceId)) into.set(sectionChunk.evidenceId, sectionChunk);
    chunksFromText(section, reportId, url, repo, into);
  }
  if (page.markdown) return;
  const anchor = extractJsonAnchor(text, 'tc-canonical-metrics');
  if (anchor.ok) chunksFromJson(anchor.value, reportId, urlFor(), repo, into);
}

/**
 * Index one HTML report that is served at `url`. Its citations open that page
 * at the cited section. The words of each passage are read here, so that the
 * first question does not wait for all of them.
 * @param {string} reportId
 * @param {string} html
 * @param {string} url
 * @param {{repo?: string}} [options]
 * @returns {{reports: object[], evidence: object[]}}
 */
function indexPage(reportId, html, url, options = {}) {
  const items = new Map();
  const urlFor = (section) => (section ? `${url}#${section}` : url);
  chunksFromPage(html, { reportId, markdown: false, repo: repoSlug(options.repo), urlFor }, items);
  items.forEach((item) => { readingOf(item); });
  return mergeIndexes([{
    reports: [{ id: reportId, title: reportId, url, evidenceCount: items.size }],
    evidence: [...items.values()]
  }]);
}

/**
 * One index out of several, in the fixed order every index has.
 * @param {Array<{reports: object[], evidence: object[]}>} indexes - No report is in two of them.
 * @returns {{reports: object[], evidence: object[]}}
 */
function mergeIndexes(indexes) {
  return {
    reports: indexes.flatMap((index) => index.reports).sort((a, b) => a.id.localeCompare(b.id)),
    evidence: indexes.flatMap((index) => index.evidence).sort((a, b) => a.evidenceId.localeCompare(b.evidenceId))
  };
}

/**
 * Index every sprint-report artifact under `root`.
 * The result is sorted by evidence id and does not depend on directory entry order.
 * @param {string} root - Absolute or relative reports directory. A missing directory is an empty index.
 * @param {{repo?: string}} [options]
 * @returns {{reports: object[], evidence: object[]}}
 */
function buildIndex(root, options = {}) {
  const repo = repoSlug(options.repo);
  const byReport = new Map();
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { reports: [], evidence: [] };
  }
  for (const file of collectFiles(root).files) {
    const ext = path.extname(file).toLowerCase();
    if (!['.html', '.htm', '.md', '.json'].includes(ext)) continue;
    const reportId = reportIdFor(root, file);
    if (!reportId) continue;
    const rel = path.relative(root, file).split(path.sep).join('/');
    const group = byReport.get(reportId) || { id: reportId, url: reportBlobUrl(repo, rel), items: new Map() };
    const text = readCapped(file);
    if (!text) {
      byReport.set(reportId, group);
      continue;
    }
    if (ext === '.json') {
      try {
        chunksFromJson(JSON.parse(text), reportId, reportBlobUrl(repo, rel), repo, group.items);
      } catch {
        // A metric file that is not JSON contributes no evidence.
      }
    } else {
      chunksFromPage(text, {
        reportId, repo, markdown: ext === '.md', urlFor: (section) => reportBlobUrl(repo, rel, section)
      }, group.items);
    }
    if (!group.url.endsWith('.html') && ext === '.html') group.url = reportBlobUrl(repo, rel);
    byReport.set(reportId, group);
  }
  return mergeIndexes([...byReport.values()].map((group) => ({
    reports: [{ id: group.id, title: group.id, url: group.url, evidenceCount: group.items.size }],
    evidence: [...group.items.values()]
  })));
}

/**
 * Words of a question, lowercased, punctuation stripped.
 * @param {string} question
 * @returns {string[]}
 */
function questionWords(question) {
  return String(question || '').toLowerCase().match(/[a-z0-9]+(?:'[a-z0-9]+)*/g) || [];
}

/**
 * The value of a number below one hundred written in words.
 * @param {string|undefined} words - For example "twenty-six".
 * @returns {number}
 */
function spelledValue(words) {
  return (words || '').split(/[\s-]+/).reduce((sum, word) => sum + (SPELLED_VALUES.get(word) || 0), 0);
}

/**
 * The words and the figures of a text, each in one form, so that a question
 * and a passage can be compared. A figure is a version, a number, or any token
 * with a digit in it: "13,227" and "13227" are one figure, so are "eighteen"
 * and "18", and "6.8.26" and "v6.8.26". "60%" and "60" are two.
 * @param {string} text
 * @returns {{words: Set<string>, figures: Set<string>}}
 */
function readText(text) {
  const plain = String(text || '').toLowerCase().replace(/’/g, "'").replace(SPELLED_PATTERN, (all, hundreds, hundred, rest, below) => (
    String(hundred ? (SPELLED_VALUES.get(hundreds) || 1) * 100 + spelledValue(rest) : spelledValue(below))
  )).replace(/(?<![\p{L}\p{N}.])\.(?=\d)/gu, '0.');
  const words = new Set();
  const figures = new Set();
  for (const [token] of plain.matchAll(TOKEN_PATTERN)) {
    if (!/\d/.test(token)) {
      words.add(token);
      continue;
    }
    const bare = token.replace(/\s?%$|\s+percent$/, '');
    const digits = bare.replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');
    if (/^\d+(?:\.\d+){2,}$/.test(digits)) figures.add(`v${digits}`);
    else figures.add(bare === token ? digits : `${digits}%`);
  }
  return { words, figures };
}

/** What {@link readText} found in each evidence chunk. A chunk never changes once it is indexed. */
const READINGS = new WeakMap();

/**
 * The words and figures of one chunk's label and snippet.
 * @param {object} item
 * @returns {{words: Set<string>, figures: Set<string>}}
 */
function readingOf(item) {
  let reading = READINGS.get(item);
  if (!reading) {
    reading = readText(`${item.label} | ${item.snippet}`);
    READINGS.set(item, reading);
  }
  return reading;
}

/**
 * Whether a chunk holds every figure of the question as a whole. A passage of
 * the v6.8.26 report holds "v6.8.26" even when its sentence does not repeat
 * it; the report's version counts for nothing but that version.
 * This cannot tell what a number counts: "99 files, 18 issues" holds 99.
 * @param {object} item
 * @param {string[]} figures
 * @returns {boolean}
 */
function holdsFigures(item, figures) {
  const held = readingOf(item).figures;
  return figures.every((figure) => held.has(figure) || (figure === item.reportId && VERSION_FIGURE.test(figure)));
}

/**
 * How well a chunk holds one word of the question: 2 as a whole word, 1 only
 * inside a longer one, else 0. A word of one or two letters counts only as a
 * whole: "ci" stands in "decision".
 * @param {object} item
 * @param {string} token
 * @param {string} hay - The chunk's text, lowercased.
 * @returns {0|1|2}
 */
function wordMatch(item, token, hay) {
  if (readingOf(item).words.has(token)) return 2;
  return token.length >= 3 && hay.includes(token) ? 1 : 0;
}

/**
 * What a question is compared by. `tokens` are its words without the common
 * ones in {@link STOPWORDS}; `figures` are its versions and numbers, whatever
 * their length; `versions` and `numbers` are the two kinds of them.
 * @param {string} question
 * @returns {{tokens: string[], figures: string[], versions: string[], numbers: string[]}}
 */
function readQuestion(question) {
  const { words, figures } = readText(question);
  const tokens = [...words].filter((word) => !STOPWORDS.has(word));
  return {
    // "PR" alone only says what the number is: "What is PR #4275?" claims nothing that could be verified.
    tokens: tokens.every((word) => word === 'pr') ? [] : tokens,
    figures: [...figures],
    versions: [...figures].filter((figure) => VERSION_FIGURE.test(figure)),
    numbers: [...figures].filter((figure) => !VERSION_FIGURE.test(figure))
  };
}

/**
 * Whether the question contains a negation or a contraction such as "didn't".
 * There is no claim-level entailment in this engine, so this is fail-closed:
 * a negated question is never verified, even when the word also appears in
 * some cited snippet.
 * @param {string} question
 * @returns {boolean}
 */
function questionHasNegation(question) {
  return questionWords(question).some((word) => NEGATIONS.has(word) || word.endsWith("n't"));
}

/**
 * Evidence in scope for one query.
 * @param {{evidence: object[]}} index
 * @param {string|null} reportId
 * @returns {object[]}
 */
function evidenceInContext(index, reportId) {
  const all = index && Array.isArray(index.evidence) ? index.evidence : [];
  if (!reportId) return all;
  return all.filter((item) => item.reportId === reportId);
}

/**
 * Rank the chunks that hold every figure of the question by its words: a whole
 * word counts two, a hit inside a longer word one. A question that names only
 * a number ("What is PR #3427?") gets the chunks that hold it, the one named
 * after it first. Ties go to the report of a version the question names, then
 * by evidence id.
 * @param {object[]} evidence
 * @param {{tokens: string[], figures: string[], versions: string[], numbers: string[]}} asked - From {@link readQuestion}.
 * @returns {object[]}
 */
function rankEvidence(evidence, asked) {
  const scored = [];
  for (const item of evidence) {
    if (!holdsFigures(item, asked.figures)) continue;
    const hay = `${item.label} ${item.snippet} ${item.evidenceId}`.toLowerCase();
    let score = asked.tokens.reduce((sum, token) => sum + wordMatch(item, token, hay), 0);
    if (asked.tokens.length === 0) {
      const named = readText(item.label).figures;
      score = asked.numbers.every((number) => named.has(number)) ? 2 : 1;
    }
    if (score > 0) scored.push({ item, score, own: Number(asked.versions.includes(item.reportId)) });
  }
  scored.sort((a, b) => b.score - a.score || b.own - a.own || a.item.evidenceId.localeCompare(b.item.evidenceId));
  return scored.slice(0, MAX_CITATIONS).map((row) => row.item);
}

/**
 * Force 2–4 sentences. A single extracted sentence gains one grounding sentence
 * that names no new fact.
 * @param {string} text
 * @returns {string}
 */
function boundSentences(text) {
  const parts = String(text || '').split(/(?<=[.!?])\s+/).map((part) => part.trim()).filter(Boolean);
  const sentences = parts.slice(0, 4);
  if (sentences.length === 1) sentences.push('No further indexed sentence is attached to that evidence.');
  if (sentences.length === 0) {
    return 'The indexed sprint reports do not contain evidence for this question. No citation is available.';
  }
  return sentences.map((sentence) => /[.!?]$/.test(sentence) ? sentence : `${sentence}.`).join(' ');
}

/**
 * The fixed answer used when nothing in context supports the question.
 * @returns {object}
 */
function unverifiedAnswer() {
  return {
    answerMarkdown: 'The indexed sprint reports do not contain evidence for this question. No citation is available.',
    citations: [],
    epistemicStatus: 'unverified',
    chartAction: null,
    suggestedFollowups: []
  };
}

/**
 * A chart action derived only from the question's own verbs, aimed at a real chunk.
 * @param {string} question
 * @param {object[]} chunks
 * @returns {object|null}
 */
function chartFromQuestion(question, chunks) {
  const text = String(question || '').toLowerCase();
  let action = null;
  if (/\breset\b/.test(text)) action = 'reset';
  else if (/\bzoom\b/.test(text)) action = 'zoom_metric';
  else if (/\bfilter\b/.test(text)) action = 'filter_series';
  else if (/\bhighlight\b/.test(text)) action = 'highlight_bar';
  else if (/\b(evidence|citation|cite)\b/.test(text)) action = 'show_evidence';
  if (!action || !CHART_ACTIONS.includes(action) || chunks.length === 0) return null;
  const metric = chunks.find((item) => item.type === 'metric') || chunks[0];
  return {
    action,
    targetChartId: metric.type === 'metric' ? `chart-${metric.key}` : 'sprint-metrics',
    targetKey: metric.key || metric.evidenceId,
    caption: metric.label
  };
}

/**
 * Follow-up questions drawn from real labels, never from invented topics.
 * @param {object[]} pool
 * @param {object[]} used
 * @returns {string[]}
 */
function followupsFrom(pool, used) {
  const usedIds = new Set(used.map((item) => item.evidenceId));
  const labels = [];
  for (const item of [...pool].sort((a, b) => a.evidenceId.localeCompare(b.evidenceId))) {
    if (usedIds.has(item.evidenceId) || !item.label) continue;
    const line = `What does "${item.label}" record?`;
    if (!labels.includes(line)) labels.push(line);
    if (labels.length === 3) break;
  }
  return labels;
}

/**
 * The public citation object. Snippets stay on the context route.
 * @param {object} item
 * @returns {{evidenceId: string, type: string, label: string, url: string}}
 */
function toCitation(item) {
  return {
    evidenceId: item.evidenceId,
    type: item.type,
    label: item.label,
    url: item.url
  };
}

/**
 * How far the cited chunks, which hold every figure of the question, bear out
 * its words. `verified` says that one chunk holds every word and figure of the
 * question, each as a whole; only common words ({@link STOPWORDS}: "the",
 * "were", "in") are left out. It does not say that the answer is true. Words
 * from different chunks do not add up: "Milestone #142 held 11 open issues"
 * and "Issues closed, by area" do not say that a milestone was closed. That, a
 * hit inside a longer word, a negation, a question without words of its own, or
 * a version named only by another report gives `inferred` at most: "6 closed,
 * against 0.48 in v6.8.27" stands in the report of v6.8.28 and counts its issues.
 * @param {{tokens: string[], versions: string[], numbers: string[]}} asked - From {@link readQuestion}.
 * @param {object[]} chunks
 * @param {string} question
 * @returns {'verified'|'inferred'|'unverified'}
 */
function statusFor(asked, chunks, question) {
  const { tokens, versions, numbers } = asked;
  if (chunks.length === 0) return 'unverified';
  if (tokens.length === 0) return numbers.length > 0 ? 'inferred' : 'unverified';
  const held = (item) => tokens.some((token) => wordMatch(item, token, `${item.label} ${item.snippet}`.toLowerCase()) > 0);
  if (!chunks.some(held)) return 'unverified';
  if (questionHasNegation(question)) return 'inferred';
  const holdsAll = (item) => (versions.length === 0 || versions.includes(item.reportId))
    && tokens.every((token) => readingOf(item).words.has(token));
  return chunks.some(holdsAll) ? 'verified' : 'inferred';
}

/**
 * Fail closed on a caller-supplied draft. Prose, epistemic status, chart
 * targets, and follow-ups from the caller are discarded. A citation is kept
 * only when its evidence id is in `allowed`, and the answer text is rebuilt
 * from that chunk's indexed label and snippet. Known ids do not verify the
 * draft, so the status stays `unverified` and `chartAction` is null.
 * When no cited id is indexed, the answer is the fixed unverified sentence.
 * @param {object[]} allowed - Evidence in the indexed context.
 * @param {object} draft - A candidate answer. Its prose is not returned.
 * @returns {object} The query contract.
 */
function validateCitations(allowed, draft) {
  const known = new Map((allowed || []).filter((item) => item && item.evidenceId).map((item) => [item.evidenceId, item]));
  const incoming = draft && Array.isArray(draft.citations) ? draft.citations : [];
  const kept = [];
  const seen = new Set();
  for (const cite of incoming) {
    if (!cite || typeof cite.evidenceId !== 'string' || seen.has(cite.evidenceId) || !known.has(cite.evidenceId)) continue;
    seen.add(cite.evidenceId);
    kept.push(known.get(cite.evidenceId));
  }
  if (kept.length === 0) return unverifiedAnswer();
  const cited = kept.slice(0, MAX_CITATIONS);
  const sentences = cited.map((item) => `${item.label}: ${item.snippet}`);
  return {
    answerMarkdown: boundSentences(sentences.join(' ')),
    citations: cited.map(toCitation),
    epistemicStatus: 'unverified',
    chartAction: null,
    suggestedFollowups: []
  };
}

/**
 * Answer one question from an index. A present `draft` is rejected: caller
 * prose and chart targets are not an answer. A `chartAction` field on the
 * request is ignored; the only chart action returned comes from the question
 * and the chunks the index selected.
 * @param {{reports?: object[], evidence: object[]}} index
 * @param {{question: string, reportId?: string, draft?: object}} request
 * @returns {{ok: true, body: object}|{ok: false, status: number, code: string, message: string}}
 */
function query(index, request) {
  const body = request && typeof request === 'object' ? request : {};
  if (Object.prototype.hasOwnProperty.call(body, 'draft')) {
    return {
      ok: false,
      status: 400,
      code: 'DRAFT_REJECTED',
      message: 'A caller-authored draft is not accepted. The answer is taken only from indexed snippets.'
    };
  }
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question || question.length > MAX_QUESTION_CHARS) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: `question must be a string of 1 to ${MAX_QUESTION_CHARS} characters`
    };
  }
  let reportId = null;
  if (body.reportId != null && body.reportId !== '') {
    reportId = sanitizeKey(body.reportId);
    const knownReport = (index.reports || []).some((report) => report.id === reportId);
    if (!knownReport) {
      return { ok: false, status: 404, code: 'REPORT_NOT_FOUND', message: `No indexed report "${reportId}"` };
    }
  }
  const context = evidenceInContext(index, reportId);
  const asked = readQuestion(question);
  const ranked = rankEvidence(context, asked);
  const status = statusFor(asked, ranked, question);
  if (status === 'unverified') {
    const empty = unverifiedAnswer();
    empty.suggestedFollowups = followupsFrom(context, []);
    return { ok: true, body: empty };
  }
  const sentences = ranked.slice(0, 4).map((item) => `${item.label}: ${item.snippet}`);
  return {
    ok: true,
    body: {
      answerMarkdown: boundSentences(sentences.join(' ')),
      citations: ranked.map(toCitation),
      epistemicStatus: status,
      chartAction: chartFromQuestion(question, ranked),
      suggestedFollowups: followupsFrom(context, ranked)
    }
  };
}

/**
 * The context payload for one report, or null when the id is not indexed.
 * @param {{reports?: object[], evidence: object[]}} index
 * @param {string} reportId
 * @returns {object|null}
 */
function reportContext(index, reportId) {
  const id = sanitizeKey(reportId);
  const report = (index.reports || []).find((item) => item.id === id);
  if (!report) return null;
  const evidence = evidenceInContext(index, id).map((item) => ({
    evidenceId: item.evidenceId,
    type: item.type,
    label: item.label,
    url: item.url,
    snippet: item.snippet
  }));
  return { id: report.id, title: report.title, url: report.url, evidence };
}

module.exports = {
  EVIDENCE_TYPES,
  buildIndex,
  indexPage,
  mergeIndexes,
  treeSignature,
  query,
  reportContext,
  validateCitations
};
