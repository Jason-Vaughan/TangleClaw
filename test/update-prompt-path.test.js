'use strict';

/*
 * #183 — the self-update prompt must never hardcode the install path.
 *
 * Source-level structural assertions over public/session.js, same pattern as
 * test/ub-self-update-action.test.js. The backend contract (repoRoot on the
 * /api/update-status payload) is behaviorally tested in update-checker.test.js;
 * these lock the client side: buildUpdatePrompt derives its `cd` step from
 * data.repoRoot, and no public script regresses to a hardcoded checkout path.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');

describe('update prompt install path (#183)', () => {
  let js;
  let buildUpdatePrompt;

  before(() => {
    js = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
    buildUpdatePrompt = new Function(`${liftDeclaration(js, 'function buildUpdatePrompt(')}\nreturn buildUpdatePrompt;`)();
  });

  it('buildUpdatePrompt derives the cd step from data.repoRoot', () => {
    const prompt = buildUpdatePrompt({ repoRoot: '/srv/tangleclaw', currentVersion: '1.0.0', latestVersion: '1.1.0' });
    assert.ok(prompt.split('\n').includes('1. cd /srv/tangleclaw'), 'the cd step must use the real repoRoot, not a hardcoded path');
  });

  it('degrades honestly when repoRoot is absent — asks the operator, no invented path', () => {
    const prompt = buildUpdatePrompt({ repoRoot: null, currentVersion: '1.0.0', latestVersion: '1.1.0' });
    const cdStep = prompt.split('\n').find((l) => l.startsWith('1. cd '));
    assert.match(cdStep, /ask the operator for the path/);
    assert.doesNotMatch(cdStep, /Documents\/Projects\/TangleClaw/, 'absence must never fall back to an invented/hardcoded path');
  });

  it('no public script hardcodes a checkout path (regression guard)', () => {
    const publicDir = path.join(__dirname, '..', 'public');
    for (const file of fs.readdirSync(publicDir)) {
      if (!file.endsWith('.js')) continue;
      const src = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.doesNotMatch(
        src,
        /Documents\/Projects\/TangleClaw/,
        `${file} hardcodes an install path`
      );
    }
  });
});
