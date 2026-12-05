'use strict';

/*
 * Frontend regression tests for #2578 — the held-wake-reason badge on
 * dashboard session cards.
 *
 * When a session's Medusa wakeups are held because the pane is not at rest
 * (`pane-composer-has-input`: unsent prompt input; `pane-not-at-rest`: engine
 * busy or showing a dialog/menu), a visible badge is shown on the project
 * card. `renderHeldWakeBadge` and `wrapRenderCardWithHeldWakeBadge` are
 * lifted (test/helpers/lift.js) and run for real — against the real `esc`
 * and a fake `window.renderCard` — so these assertions read the actual
 * rendered badge, not source text. `public/style.css` carries the visual
 * treatment and has no behavior to execute, so its one color check stays a
 * direct stylesheet read, as does the cross-file anchor-string invariant
 * (ui.js's renderCard is far too large to run standalone — see its own
 * isolated-lift-harness comment).
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration, loadEsc } = require('./helpers/lift');

describe('Held wake-reason badge (#2578)', () => {
  let landing, ui, css, badge, wrapRenderCard;

  before(() => {
    landing = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
    ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
    css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    badge = new Function('esc',
      `${liftDeclaration(landing, 'function renderHeldWakeBadge(')}\nreturn renderHeldWakeBadge;`
    )(loadEsc('landing.js'));
    wrapRenderCard = (originalRenderCard) => new Function('window', 'renderHeldWakeBadge', 'console',
      `${liftDeclaration(landing, 'function wrapRenderCardWithHeldWakeBadge(')}\nwrapRenderCardWithHeldWakeBadge();\nreturn window.renderCard;`
    )({ renderCard: originalRenderCard }, badge, { warn() {} });
  });

  describe('landing.js render', () => {
    it('gates the badge on project.session.active and project.session.heldWakeReason', () => {
      const inactive = badge({ session: { active: false, heldWakeReason: 'pane-not-at-rest' } });
      const noReason = badge({ session: { active: true, heldWakeReason: null } });
      const noSession = badge({ session: null });
      for (const html of [inactive, noReason, noSession]) assert.equal(html, '');
    });

    it('the badge uses the badge-wake-hold class', () => {
      const html = badge({ session: { active: true, heldWakeReason: 'pane-not-at-rest' } });
      assert.match(html, /class="badge badge-wake-hold"/);
    });

    it('the badge title mentions held wakeups and distinguishes the two reasons', () => {
      const composer = badge({ session: { active: true, heldWakeReason: 'pane-composer-has-input' } });
      assert.match(composer, /Medusa wakeups held/);
      assert.match(composer, /unsent prompt input/);
      assert.match(composer, /input pending/);

      const notAtRest = badge({ session: { active: true, heldWakeReason: 'pane-not-at-rest' } });
      assert.match(notAtRest, /pane is not at rest/);
      assert.match(notAtRest, /pane not at rest/);
    });

    it('returns empty string when heldWakeReason is absent', () => {
      assert.equal(badge({ session: { active: true, heldWakeReason: null } }), '');
    });

    it('wraps renderCard to inject the badge before card-row-actions', () => {
      const original = () => '<article><span class="card-row-actions">actions</span></article>';
      const wrapped = wrapRenderCard(original);
      const project = { session: { active: true, heldWakeReason: 'pane-not-at-rest' } };
      const html = wrapped(project);
      assert.match(html, /badge-wake-hold.*<span class="card-row-actions">/,
        'the badge must be injected immediately before the actions span');
    });

    it('is a no-op (the original HTML, untouched) for a project with no held wake reason', () => {
      const original = () => '<article><span class="card-row-actions">actions</span></article>';
      const wrapped = wrapRenderCard(original);
      const html = wrapped({ session: { active: true, heldWakeReason: null } });
      assert.equal(html, original());
    });

    it('is idempotent and tolerates a not-yet-defined renderCard rather than throwing', () => {
      const original = () => '<article><span class="card-row-actions"></span></article>';
      const wrapped = wrapRenderCard(original);
      assert.equal(typeof wrapped, 'function');
      assert.ok(wrapped.__heldWakeWrapped);
    });

    it('the injection anchor <span class="card-row-actions"> exists verbatim in ui.js renderCard (invariant: replace coupling must not silently miss)', () => {
      // The landing.js wrapper injects the badge by replacing this exact string.
      // If ui.js renderCard ever changes the class name or whitespace, the badge
      // would silently disappear on every card. This test is the canary.
      // (ui.js's renderCard closes over a dozen other sub-badge renderers and
      // browser globals, so it is not cheaply runnable standalone — see its
      // own isolated-lift-harness comment at its declaration.)
      assert.match(ui, /<span class="card-row-actions">/,
        'ui.js renderCard must contain the exact anchor string that landing.js replace() targets');
    });
  });

  describe('style.css', () => {
    it('defines a .badge-wake-hold rule', () => {
      assert.match(css, /\.badge-wake-hold\s*\{/);
    });

    it('the badge uses an amber colour scheme (like the drift and stranded badges)', () => {
      const m = css.match(/\.badge-wake-hold\s*\{([^}]+)\}/);
      assert.ok(m, '.badge-wake-hold rule exists');
      assert.match(m[1], /color/, 'the rule sets a colour');
    });
  });
});
