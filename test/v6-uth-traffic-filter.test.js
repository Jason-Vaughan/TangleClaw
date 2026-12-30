'use strict';

// Modern Raw has no snapshot filter. Chat still parses the live conversation.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadExtractLiveTurns() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox.tcV6ExtractLiveTurns;
}

describe('Raw and Chat are independent (#4448)', () => {
  it('retires the duplicate filter and keeps wrapped notices out of Chat replies', () => {
    assert.equal(fs.existsSync(path.join(__dirname, '..', 'public', 'v6-uth-filter.js')), false);
    const extract = loadExtractLiveTurns();
    const live = extract(['> hello', 'Hello', '> [TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.'], 'claude', []);
    assert.ok(!live.turns.some(turn => turn.role === 'assistant' && turn.text.includes('Switchboard')));
  });
});

describe('tcV6ExtractLiveTurns: wrapped-URL stitching, #3291', () => {
  const extract = loadExtractLiveTurns();
  const run = (lines) => JSON.parse(JSON.stringify(extract(lines, 'claude', [])));
  const padding = 'x'.repeat(40);

  it('glues a URL wrapped at "https://github.com/Jason-" | "Vaughan/..." with no inserted space', () => {
    const out = run(['> go', `See this issue: ${padding} https://github.com/Jason-`, 'Vaughan/TangleClaw/issues/3290 for details']);
    assert.match(out.turns[1].text, /https:\/\/github\.com\/Jason-Vaughan\/TangleClaw\/issues\/3290/);
    assert.doesNotMatch(out.turns[1].text, /Jason- Vaughan/);
  });

  it('glues a URL wrapped at "https://github" | ".com/Jason-Vaughan/..." with no inserted space', () => {
    const out = run(['> go', `See this issue: ${padding} https://github`, '.com/Jason-Vaughan/TangleClaw/issues/3290 for details']);
    assert.match(out.turns[1].text, /https:\/\/github\.com\/Jason-Vaughan\/TangleClaw\/issues\/3290/);
    assert.doesNotMatch(out.turns[1].text, /github \.com/);
  });

  it('still inserts a space for an ordinary wrapped word, unaffected by the URL fix', () => {
    const out = run(['> go', `${'x'.repeat(55)} and the rest of the sentence.`]);
    assert.equal(out.turns[1].text, `${'x'.repeat(55)} and the rest of the sentence.`);
  });
});
