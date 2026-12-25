'use strict';

/**
 * The "## Release state" section that closes every `docs/releases/vX.Y.Z.md`
 * (#3533, #3779, #3867).
 *
 * A release document is written once, inside the release-cut pull request,
 * and never rewritten. Its closing section therefore has to be true both
 * before the release is published and long after it. {@link steadySection}
 * is that text: it says where the release is recorded instead of claiming
 * that it happened. `test/release-prepare-script.test.js` holds each document
 * to it byte for byte, and nothing else checks the section, so drift has to
 * fail there, before the release is cut.
 *
 * Documents older than {@link STEADY_FLOOR} said "not merged, tagged, or
 * published" when they were written, and the Release workflow rewrote them
 * after publishing through one more pull request per release. They keep the
 * two shapes that left behind.
 *
 * Pure text and version comparison: no git, no `gh`, no file access.
 */

/** The heading that opens the section. */
const RELEASE_STATE_HEADING = '## Release state';

/** The first version whose document is checked. Older ones never carried this contract (#3533). */
const ADOPTION_FLOOR = '6.8.5';

/** The first version whose document must carry {@link steadySection} (#3867). */
const STEADY_FLOOR = '6.8.22';

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/**
 * Parse `X.Y.Z`. Anything else throws, a leading `v` included: the version is
 * written into the document's text, so a wrong one must not pass quietly.
 * @param {string} version
 * @returns {number[]} Major, minor and patch.
 */
function parseVersion(version) {
  const m = typeof version === 'string' ? VERSION_RE.exec(version) : null;
  if (!m) throw new TypeError(`expected a version like 6.8.22, got ${JSON.stringify(version)}`);
  return m.slice(1).map(Number);
}

/**
 * Whether `version` is `floor` or newer.
 * @param {string} version
 * @param {string} floor
 * @returns {boolean}
 */
function isAtOrAfter(version, floor) {
  const a = parseVersion(version);
  const b = parseVersion(floor);
  const i = a.findIndex((n, k) => n !== b[k]);
  return i === -1 || a[i] > b[i];
}

/**
 * The section for a release from {@link STEADY_FLOOR} on, heading and final
 * newline included. No sentence in it may claim that a tag, a Release or a
 * merge exists: the tag name and the Release URL are fixed by the version, and
 * the text says what it means if the tag is missing.
 * @param {string} version - `X.Y.Z`, without the `v`.
 * @returns {string}
 */
function steadySection(version) {
  parseVersion(version);
  const tag = `v${version}`;
  return `${RELEASE_STATE_HEADING}\n\n`
    + `This document was written inside the release-cut pull request for ${tag} and does not change `
    + `after that pull request lands. Whether ${tag} is released is recorded outside this file, by the `
    + `Release workflow alone: the annotated tag \`${tag}\` on origin names the merge commit the workflow `
    + `tested, \`version.json\` at that commit reads \`${version}\`, and the GitHub Release, once published, `
    + `is at https://github.com/Jason-Vaughan/TangleClaw/releases/tag/${tag}. `
    + `If that tag does not exist, ${tag} is not released, whatever branch this file is read from. This `
    + 'pull request creates no tag and publishes nothing; its landing must be a true two-parent merge so '
    + 'the workflow tags the landed merge SHA.\n';
}

/**
 * The section a release document older than {@link STEADY_FLOOR} was written
 * with, before its release was published.
 * @returns {string}
 */
function legacyPendingSection() {
  return `${RELEASE_STATE_HEADING}\n\n`
    + 'This document is part of the release-cut PR. The cut is not merged, tagged, or published. '
    + 'This PR does not create a tag or publish a release. The later landing must be a true '
    + 'two-parent merge so the Release workflow tests and tags the landed merge SHA before publishing.\n';
}

/**
 * The section the Release workflow used to write into those older documents
 * after publishing. Anchored at both ends, with every variable part held to
 * one line, so nothing can follow the generated sentence.
 */
const LEGACY_FINALIZED_RE = /^## Release state\n\nThis release is merged, tagged, and published: commit [0-9a-f]{40}, tag v\d+\.\d+\.\d+, published at https:\/\/[^\n]+\.\n$/;

/**
 * A document's text from its first "## Release state" heading to the end, or
 * null when it has none. Taking everything after the first heading means a
 * second such section, or any section placed after it, is part of the text
 * that gets compared, and so is refused.
 * @param {string} docText
 * @returns {string|null}
 */
function trailingSection(docText) {
  const at = docText.indexOf(`\n${RELEASE_STATE_HEADING}`);
  return at === -1 ? null : docText.slice(at + 1);
}

/**
 * Whether `sectionText` is what the document for `version` must end with.
 * Before {@link ADOPTION_FLOOR} nothing is checked, so any text passes. Before
 * {@link STEADY_FLOOR} either older shape does. From then on only the exact
 * {@link steadySection} for that version does.
 * @param {string} version - `X.Y.Z`, without the `v`.
 * @param {string|null} sectionText - What {@link trailingSection} returned.
 * @returns {boolean}
 */
function isRecognizedSection(version, sectionText) {
  if (!isAtOrAfter(version, ADOPTION_FLOOR)) return true;
  if (isAtOrAfter(version, STEADY_FLOOR)) return sectionText === steadySection(version);
  return sectionText === legacyPendingSection() || LEGACY_FINALIZED_RE.test(sectionText);
}

module.exports = {
  RELEASE_STATE_HEADING, ADOPTION_FLOOR, STEADY_FLOOR, steadySection, legacyPendingSection,
  LEGACY_FINALIZED_RE, trailingSection, isRecognizedSection
};
