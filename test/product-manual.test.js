'use strict';

// Cross-checks the two public-facing surfaces this repo documents its
// supported engines on -- docs/engine-guide.md and the marketing website
// (website/src/app/page.tsx) -- so adding (or removing) a Built-in Engine
// on one and forgetting the other is a failing test, not a silent drift
// discovered later by a reader (#3375, xAI Grok Build).
//
// No subprocess, no node:sqlite, no socket: plain fs reads against two
// tracked files, matching the `small` tier's own contract.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ENGINE_GUIDE_PATH = path.join(__dirname, '..', 'docs', 'engine-guide.md');
const WEBSITE_PAGE_PATH = path.join(__dirname, '..', 'website', 'src', 'app', 'page.tsx');

/** @returns {string} */
function readEngineGuide() {
  return fs.readFileSync(ENGINE_GUIDE_PATH, 'utf8');
}

/** @returns {string} */
function readWebsitePage() {
  return fs.readFileSync(WEBSITE_PAGE_PATH, 'utf8');
}

/**
 * Every `### <Name>` heading under docs/engine-guide.md's own
 * `## Built-in Engines` section, in document order.
 * @param {string} engineGuide
 * @returns {string[]}
 */
function builtInEngineNames(engineGuide) {
  const start = engineGuide.indexOf('## Built-in Engines');
  assert.notEqual(start, -1, 'docs/engine-guide.md must still have a "## Built-in Engines" section');
  const end = engineGuide.indexOf('\n## ', start + 1);
  const section = engineGuide.slice(start, end === -1 ? undefined : end);
  return Array.from(section.matchAll(/^### (.+)$/gm)).map((m) => m[1].trim());
}

/** Maps the engine-guide's own prose number word to an integer, for the shipped-profile-count check. */
const NUMBER_WORDS = { three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

describe('docs/engine-guide.md documents Grok Build (#3375)', () => {
  it('lists Grok Build among the Built-in Engines, with its install/login commands, config carrier, and launch modes', () => {
    const guide = readEngineGuide();
    const names = builtInEngineNames(guide);
    assert.ok(names.includes('Grok Build'), `expected "Grok Build" among ${JSON.stringify(names)}`);

    const sectionStart = guide.indexOf('### Grok Build');
    const nextHeading = guide.indexOf('\n### ', sectionStart + 1);
    const section = guide.slice(sectionStart, nextHeading === -1 ? undefined : nextHeading);
    assert.match(section, /curl -fsSL https:\/\/x\.ai\/cli\/install\.sh \| bash/, 'install command');
    assert.match(section, /grok login --device-auth/, 'OAuth device-auth login command');
    assert.match(section, /AGENTS\.md/, 'shared managed-block config carrier');
    assert.match(section, /antigravity-md/, 'the generator Grok Build shares with Antigravity');
    assert.match(section, /[Bb]ypass/, 'the bypassPermissions-style launch mode');
  });

  it('keeps the "ships with N built-in profiles" sentence in sync with the real number of engines documented', () => {
    const guide = readEngineGuide();
    const names = builtInEngineNames(guide);
    const match = /ships with (\w+) built-in profiles/.exec(guide);
    assert.ok(match, 'expected the "ships with N built-in profiles" sentence to still be present');
    assert.equal(
      NUMBER_WORDS[match[1]], names.length,
      `"${match[0]}" claims a different count than the ${names.length} real "### " headings (${names.join(', ')})`
    );
  });
});

describe('the public marketing website mentions Grok Build alongside the other engines (#3375)', () => {
  it('includes Grok Build in the hero engine badge list', () => {
    assert.match(readWebsitePage(), /<span>Grok Build<\/span>/);
  });

  it('includes Grok Build in the cross-engine orchestration feature description', () => {
    const page = readWebsitePage();
    const marker = '"Coordinate across AI engines"';
    const idx = page.indexOf(marker);
    assert.notEqual(idx, -1, 'expected the "Coordinate across AI engines" feature entry to still exist');
    assert.match(page.slice(idx, idx + 300), /Grok Build/);
  });

  it('includes Grok Build in the V6 cross-engine orchestration capability description', () => {
    const page = readWebsitePage();
    const marker = '"Cross-engine orchestration"';
    const idx = page.indexOf(marker);
    assert.notEqual(idx, -1, 'expected the "Cross-engine orchestration" capability entry to still exist');
    assert.match(page.slice(idx, idx + 300), /Grok Build/);
  });
});

describe('every docs/engine-guide.md Built-in Engine name also appears somewhere on the public website (#3375 parity)', () => {
  it('cross-references each engine name, so a future addition to one surface cannot silently skip the other', () => {
    const guide = readEngineGuide();
    const page = readWebsitePage();
    for (const name of builtInEngineNames(guide)) {
      assert.ok(page.includes(name), `"${name}" is documented in docs/engine-guide.md but never appears on the public website`);
    }
  });
});
