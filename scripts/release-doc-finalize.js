#!/usr/bin/env node
'use strict';

/**
 * Keep `docs/releases/vX.Y.Z.md`'s "## Release state" section honest after
 * the actual merge/tag/publish happens (#3533, Track 2 of "tc CLI
 * Shell-Substitution Guard, Post-Merge Release-Doc Refresh & INT Preflight
 * Check" — v6.8.4 Kaizen `6d473048`).
 *
 * The doc is drafted at release-cut time, inside the release-cut PR, before
 * any of that is true — its own closing section says so in plain language
 * ("This PR does not create a tag or publish a release..."). Nothing ever
 * revisited it after the real tag+publish happened, which is how
 * `docs/releases/v6.8.5.md` shipped on `main` still saying "not merged,
 * tagged, or published" well after v6.8.5 genuinely was all three.
 *
 * Adoption starts at v6.8.5 (#3533's binding scope): this module enforces
 * the finalized/pending invariant for v6.8.5 and any later semver release
 * doc, never retroactively for an older one that was never written to carry
 * this contract.
 *
 * Decision logic here is pure and offline wherever possible — every
 * git/`gh` read is a parameter, never a direct call inside the pure
 * functions — so it is testable without a network or a real repository.
 * The one network-touching function, {@link resolveReleaseFacts}, is a
 * thin, injectable wrapper (`deps`) over `git`/`gh`, exactly so a test can
 * replace it.
 *
 * This module only decides WHAT the file's content should be and writes it
 * if it differs — it never runs `git commit`/`git push` itself. The
 * calling workflow step does that, the same way `.github/workflows/release.yml`
 * already handles its own git operations directly in bash: fetch fresh
 * `origin/main`, run this script, and if it changed the file, commit and
 * push that one change on the current parent, failing loudly (never
 * force-pushing, never moving a tag) if the push races.
 *
 * Usage: node scripts/release-doc-finalize.js --version X.Y.Z [--json]
 * Exit: 0 whether the file was finalized, left pending, or already
 *   correct (idempotent) — this answers a question, it does not fail the
 *   way a test does. 2 for a usage/environment error that prevented any
 *   answer (bad version, docs file missing, tag evidence unreadable).
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileArgs, describeFailure } = require('../lib/exec');
const { readRepository, gitIn } = require('./ci-evidence');

/** The first version this module's finalized/pending contract applies to (#3533). Never retroactive. */
const ADOPTION_FLOOR = '6.8.5';

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const RELEASE_STATE_HEADING = '## Release state';
const SHA_SHAPE = /^[0-9a-f]{40}$/;

/** A usage/environment refusal; `main` reports it as exit 2. */
class Refusal extends Error {}

/**
 * Parse `X.Y.Z` into `[major, minor, patch]`, or null.
 * @param {string} v
 * @returns {[number, number, number]|null}
 */
function parseSemver(v) {
  const m = typeof v === 'string' ? SEMVER_RE.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * Whether version `v` is at or after the adoption floor ({@link ADOPTION_FLOOR}).
 * @param {string} v
 * @returns {boolean}
 */
function isAdopted(v) {
  const a = parseSemver(v);
  const b = parseSemver(ADOPTION_FLOOR);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true; // equal
}

/**
 * The exact "## Release state" section text for a version whose tag and
 * Release are both confirmed to exist. One trailing newline, nothing else
 * after it — matches how the section already sits at the end of every
 * `docs/releases/*.md` file.
 * @param {{version: string, tag: string, commit: string, url: string}} facts
 * @returns {string}
 */
function finalizedSection(facts) {
  return `${RELEASE_STATE_HEADING}\n\n`
    + `This release is merged, tagged, and published: commit ${facts.commit}, tag ${facts.tag}, `
    + `published at ${facts.url}.\n`;
}

/**
 * The exact "## Release state" section text for a version with no tag yet —
 * byte-identical to what every release-cut PR has always drafted, so a
 * pre-merge doc this module reads is never rewritten into something new.
 * @returns {string}
 */
function pendingSection() {
  return `${RELEASE_STATE_HEADING}\n\n`
    + 'This document is part of the release-cut PR. The cut is not merged, tagged, or published. '
    + 'This PR does not create a tag or publish a release. The later landing must be a true '
    + 'two-parent merge so the Release workflow tests and tags the landed merge SHA before publishing.\n';
}

/**
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches {@link finalizedSection}'s exact generated shape, and nothing
 * else — fully anchored (`^`...`$`, no `m`/`s` flags) and with every
 * variable field restricted to a single line (`[^\n]+`, or a stricter
 * shape), so a malformed field or an attempted newline injection cannot
 * extend the match past where the real section ends.
 */
const FINALIZED_SECTION_RE = new RegExp(
  '^' + escapeRegExp(RELEASE_STATE_HEADING) + '\\n\\n'
  + 'This release is merged, tagged, and published: commit [0-9a-f]{40}, tag v\\d+\\.\\d+\\.\\d+, '
  + 'published at https://[^\\n]+\\.\\n$'
);

/**
 * Whether `existingSection` (the "## Release state" heading plus everything
 * after it) is byte-identical to {@link pendingSection} or matches the
 * exact shape {@link finalizedSection} generates — the only two bodies this
 * module itself ever writes.
 * @param {string} existingSection
 * @returns {boolean}
 */
function isRecognizedSectionBody(existingSection) {
  return existingSection === pendingSection() || FINALIZED_SECTION_RE.test(existingSection);
}

/**
 * Replace a document's trailing "## Release state" section with `newSection`,
 * verbatim everywhere else. Refuses rather than guesses whenever that is not
 * provably safe: if another top-level (`## `) section follows the heading
 * (so this is not the last section after all), or if the existing section's
 * body is not byte-identical to {@link pendingSection} or shaped exactly
 * like {@link finalizedSection} — unexpected prose, a hand-edited section,
 * or truncated/corrupted generated text all refuse instead of being
 * silently deleted. Content can only ever be replaced after being proven to
 * be one of the two shapes this module itself generates.
 * @param {string} docText
 * @param {string} newSection - Including its own heading line.
 * @returns {{ok: true, text: string}|{ok: false, reason: string}}
 */
function applySection(docText, newSection) {
  const at = docText.lastIndexOf(`\n${RELEASE_STATE_HEADING}`);
  if (at === -1) return { ok: false, reason: `no "${RELEASE_STATE_HEADING}" section found` };
  const existingSection = docText.slice(at + 1);
  const afterHeading = existingSection.slice(RELEASE_STATE_HEADING.length);
  if (/\n## /.test(afterHeading)) {
    return { ok: false, reason: `another top-level section follows "${RELEASE_STATE_HEADING}" — refusing to replace blindly` };
  }
  if (!isRecognizedSectionBody(existingSection)) {
    return { ok: false, reason: `the existing "${RELEASE_STATE_HEADING}" section is not one of the two recognized generated shapes — refusing to replace unexpected content` };
  }
  return { ok: true, text: docText.slice(0, at + 1) + newSection };
}

/**
 * Decide the new content for one release doc, given the facts already
 * resolved about its tag/Release — pure, offline, no I/O. Idempotent: if
 * `docText` already carries byte-identical content, `changed` is false.
 *
 * `facts.url` is validated independently here, at the write boundary, even
 * though {@link resolveReleaseFacts} already validates it upstream -- this
 * is defense at the point that actually writes text into the doc, not a
 * second normalization path: on a bad `url`, this function refuses before
 * ever calling {@link finalizedSection}/{@link applySection}, so `docText`
 * is returned untouched and no injected content can reach it, regardless
 * of how `facts` was constructed or by what caller.
 * @param {string} docText - The current file content.
 * @param {{version: string, tagExists: boolean, released: boolean, tag: string, commit?: string, url?: string}} facts
 * @returns {{ok: true, text: string, changed: boolean}|{ok: false, reason: string}}
 */
function decide(docText, facts) {
  let newSection;
  if (facts.tagExists && facts.released) {
    if (!isValidReleaseUrl(facts.url)) {
      return { ok: false, reason: `facts.url is not a valid, exact-round-trip HTTPS release URL: ${JSON.stringify(facts.url)}` };
    }
    newSection = finalizedSection(facts);
  } else {
    newSection = pendingSection();
  }
  const applied = applySection(docText, newSection);
  if (!applied.ok) return applied;
  return { ok: true, text: applied.text, changed: applied.text !== docText };
}

/**
 * Whether `url` is a nonempty, absolute HTTPS URL with a hostname, AND --
 * the canonical gate, not an optional extra -- parses to EXACTLY itself
 * (`new URL(url).href === url`). `new URL()` silently strips or trims
 * characters this module must never treat as absent: ASCII tab/newline
 * anywhere in the string, leading/trailing C0-control-or-space, and
 * (empirically, not merely per the spec's wording) every Unicode line/
 * paragraph separator tested (U+2028, U+2029, U+0085) all parse without
 * throwing while producing a DIFFERENT `href` than the raw input -- so an
 * attacker-controlled `data.url` containing e.g. a raw `\n` would pass a
 * bare protocol/hostname check while this module went on to write that
 * untouched raw string (newline included) into a committed Markdown file,
 * injecting what reads as a new heading. Exact round-trip equality rejects
 * every one of those shapes in a single check, by construction, rather
 * than by enumerating characters to forbid -- and it costs nothing real:
 * every genuine GitHub Release URL (and every url used by this file's own
 * tests) already round-trips byte-for-byte. This function never WRITES a
 * normalized form; it only ever answers whether the raw string handed to
 * it is already, itself, the canonical one.
 * @param {unknown} url
 * @returns {boolean}
 */
function isValidReleaseUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.href !== url) return false;
  return parsed.protocol === 'https:' && parsed.hostname.length > 0;
}

/**
 * Resolve whether `tag` exists on origin and peels to a real commit, and
 * whether a non-draft, published Release exists for it. Never throws — an
 * unreadable fact is reported, not guessed, and the caller must fail
 * closed on it rather than defaulting to "pending".
 * @param {function} git - `gitIn(cwd)`-shaped seam
 * @param {string} tag
 * @param {object} [deps]
 * @param {function} [deps.exec] - `gh` runner, defaults to the real one
 * @returns {Promise<{ok: true, tagExists: boolean, released: boolean, commit?: string, url?: string}|{ok: false, reason: string}>}
 */
async function resolveReleaseFacts(git, tag, deps = {}) {
  const exec = deps.exec || ((args) => execFileArgs('gh', args, { timeoutMs: 15000, maxBufferBytes: 256 * 1024 }));
  // The tag's own object, not a local guess: fetch it explicitly first (this
  // relies on the same full-fetch invariant test.yml/release.yml's checkout
  // step already establishes with fetch-depth: 0 — a shallow clone would
  // make this fetch the only source of truth for whether the tag is real).
  const fetched = git(['fetch', '--quiet', 'origin', `refs/tags/${tag}:refs/tags/${tag}`]);
  if (fetched.status !== 0) {
    // Non-zero here is ambiguous between "tag genuinely absent" and "fetch
    // itself failed" (network, auth) — and conflating them would let a
    // transient failure read as "not released yet", silently reverting an
    // already-finalized doc to pending. Fail closed instead.
    const probe = git(['ls-remote', '--exit-code', '--tags', 'origin', `refs/tags/${tag}`]);
    if (probe.status === 2) return { ok: true, tagExists: false, released: false };
    return { ok: false, reason: `could not establish whether ${tag} exists on origin (fetch and ls-remote both inconclusive)` };
  }
  const peeled = git(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]);
  const commit = (peeled.stdout || '').trim();
  if (peeled.status !== 0 || !SHA_SHAPE.test(commit)) {
    return { ok: false, reason: `${tag} exists but does not peel to a real commit` };
  }
  let r;
  try {
    r = await exec(['release', 'view', tag, '--json', 'isDraft,url,tagName']);
  } catch (err) {
    return { ok: false, reason: `gh release view could not run: ${err && err.message}` };
  }
  if (r.exitCode !== 0) {
    // gh exits non-zero for "no such release" too — the same ambiguity as
    // the tag fetch above, same fail-closed answer: a release-view failure
    // never defaults to "no Release", it refuses to answer the governing
    // test can act on honestly.
    return { ok: false, reason: describeFailure(r, 'gh release view') };
  }
  let data;
  try {
    data = JSON.parse(r.stdout);
  } catch {
    return { ok: false, reason: 'gh release view answered with something that is not JSON' };
  }
  // JSON.parse succeeding proves nothing about SHAPE -- {} is valid JSON. A
  // falsy-but-wrong-type isDraft (undefined, "false", 0) must never read as
  // "not draft, so released" by accident: every field below is checked by
  // exact type/value, and anything that doesn't fit is refused, not guessed.
  if (typeof data !== 'object' || data === null) {
    return { ok: false, reason: 'gh release view answered with JSON that is not an object' };
  }
  if (data.tagName !== tag) {
    return { ok: false, reason: `gh release view answered for tag ${JSON.stringify(data.tagName)}, not the requested ${tag}` };
  }
  if (data.isDraft === true) return { ok: true, tagExists: true, released: false, commit };
  if (data.isDraft === false && isValidReleaseUrl(data.url)) {
    return { ok: true, tagExists: true, released: true, commit, url: data.url };
  }
  return { ok: false, reason: `gh release view for ${tag} answered with an unreadable isDraft/url shape (isDraft=${JSON.stringify(data.isDraft)}, url=${JSON.stringify(data.url)})` };
}

/**
 * @param {string[]} argv
 * @returns {{version: string, json: boolean}}
 */
function parseArgs(argv) {
  const out = { version: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version') out.version = argv[++i];
    else if (argv[i] === '--json') out.json = true;
    else throw new Refusal(`unknown argument ${argv[i]}`);
  }
  if (!parseSemver(out.version)) throw new Refusal('--version X.Y.Z is required');
  return out;
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err instanceof Refusal) { process.stderr.write(`release-doc-finalize: ${err.message}\n`); return 2; }
    throw err;
  }
  const cwd = process.cwd();
  const docPath = path.join(cwd, 'docs', 'releases', `v${opts.version}.md`);
  if (!fs.existsSync(docPath)) {
    process.stderr.write(`release-doc-finalize: no such file: ${docPath}\n`);
    return 2;
  }
  if (!isAdopted(opts.version)) {
    const out = { version: opts.version, adopted: false, changed: false, reason: `before the adoption floor v${ADOPTION_FLOOR}; not finalized` };
    process.stdout.write(opts.json ? JSON.stringify(out) + '\n' : `v${opts.version} is before the adoption floor v${ADOPTION_FLOOR} — left untouched.\n`);
    return 0;
  }
  const git = gitIn(cwd);
  let repo;
  try {
    repo = readRepository(git, 'origin');
  } catch (err) {
    process.stderr.write(`release-doc-finalize: ${err.message}\n`);
    return 2;
  }
  const facts = await resolveReleaseFacts(git, `v${opts.version}`);
  if (!facts.ok) {
    process.stderr.write(`release-doc-finalize: ${facts.reason}\n`);
    return 2;
  }
  const docText = fs.readFileSync(docPath, 'utf8');
  const result = decide(docText, { version: opts.version, tag: `v${opts.version}`, ...facts });
  if (!result.ok) {
    process.stderr.write(`release-doc-finalize: ${result.reason}\n`);
    return 2;
  }
  if (result.changed) fs.writeFileSync(docPath, result.text);
  const out = { version: opts.version, repo, adopted: true, tagExists: facts.tagExists, released: facts.released, changed: result.changed, path: docPath };
  process.stdout.write(opts.json ? JSON.stringify(out) + '\n' : `v${opts.version}: tagExists=${facts.tagExists} released=${facts.released} changed=${result.changed}\n`);
  return 0;
}

module.exports = {
  Refusal, ADOPTION_FLOOR, parseSemver, isAdopted, finalizedSection, pendingSection,
  applySection, decide, resolveReleaseFacts, parseArgs, main, RELEASE_STATE_HEADING,
  isValidReleaseUrl, isRecognizedSectionBody, FINALIZED_SECTION_RE
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
