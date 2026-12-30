'use strict';

// Compare the guide and public README with the profiles shipped by this repo.
// Live site parity is checked at release exit (docs/release-process.md).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ENGINE_GUIDE_PATH = path.join(__dirname, '..', 'docs', 'engine-guide.md');
const ENGINE_DIR = path.join(__dirname, '..', 'data', 'engines');

/** @returns {string} */
function readEngineGuide() {
  return fs.readFileSync(ENGINE_GUIDE_PATH, 'utf8');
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

describe('public engine documentation matches the shipped profiles (#3375, #4444)', () => {
  it('documents every shipped engine exactly once and lists no retired engines', () => {
    const shipped = fs.readdirSync(ENGINE_DIR)
      .filter((file) => file.endsWith('.json'))
      .map((file) => JSON.parse(fs.readFileSync(path.join(ENGINE_DIR, file), 'utf8')).name);
    assert.deepEqual(builtInEngineNames(readEngineGuide()).sort(), shipped.sort());
  });

  it('names every built-in engine in the public README', () => {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    for (const name of builtInEngineNames(readEngineGuide())) {
      assert.ok(readme.includes(name), `Missing built-in engine in README.md: ${name}`);
    }
  });
});
