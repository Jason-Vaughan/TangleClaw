'use strict';

/*
 * #3801 (v6.8.19 Wave 1 Car W1-A): the Fleet Shell v6 tab bar
 * (`#v6WorkspaceModeBar`) stays pinned while only `.v6-chat-stream`
 * scrolls on the Chat tab -- but every OTHER tab (Sprint & Cars, Charter,
 * Roadmap, Reports, Kaizen) had no scroll bound of its own, so its content
 * grew `.v6-shell-view` taller than the viewport, and since the tab bar is
 * `.v6-shell-view`'s own first child, the WHOLE view (tab bar included)
 * scrolled away with it instead of only the tab body.
 *
 * Fix, in `public/style.css`: the identical "fills 100% down to the
 * footer, scrolls internally" treatment #3151 already gave Chat
 * (`.v6-shell-root--chat .v6-shell-view`/`.v6-chat`), given to
 * `#v6WorkspacePanel` too -- keyed off `:has()` (already relied on by the
 * Sprint & Cars desktop grid rule a few lines down) rather than a new JS-
 * toggled root class, so it works through a targeted `setWorkspacePanel`
 * repaint, not only a full `render()`. The sizing rules (`flex`,
 * `min-height`, `overflow-y`) are deliberately NOT bundled with
 * `display: flex` the way Chat's rule is, so the existing
 * `@media (min-width: 1200px)` grid rule for Sprint & Cars' own
 * board+matrix layout keeps full control of the panel's own internal
 * `display`.
 *
 * Harness: parses the real `public/style.css` text directly (the same
 * `ruleBodyFor` technique `test/v6-usage-popover-and-composer-layout.test.js`
 * already uses) -- a real browser's actual computed layout is a separate,
 * live Gate 4 MagicDNS QA verification the issue's own acceptance
 * criteria names explicitly, not something this harness can reproduce.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

/**
 * The body of the FIRST `{selector} { ... }` rule found in style.css.
 * @param {string} selector
 * @returns {string|null}
 */
function ruleBodyFor(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`);
  const match = CSS.match(re);
  return match ? match[1] : null;
}

describe('#3801: the workspace panel (Sprint & Cars, Charter, Roadmap, Reports, Kaizen) scrolls internally, keeping the tab bar pinned', () => {
  it('the panel itself fills the remaining flex space and scrolls internally, same bound as Chat\'s own stream', () => {
    const body = ruleBodyFor('#v6WorkspacePanel:not([hidden])');
    assert.ok(body, '#v6WorkspacePanel:not([hidden]) must have its own rule');
    assert.match(body, /flex:\s*1 1 0%;/, 'fills remaining space as a flex child, same as .v6-chat-stream');
    assert.match(body, /min-height:\s*0;/, 'without this a flex item refuses to shrink below its content height');
    assert.match(body, /overflow-y:\s*auto;/, 'scrolls internally instead of growing its parent taller than the viewport');
  });

  it('never sets display on the panel itself, so the existing Sprint & Cars desktop grid rule keeps full control', () => {
    const body = ruleBodyFor('#v6WorkspacePanel:not([hidden])');
    assert.doesNotMatch(body, /display:/, 'display is deliberately left to the panel\'s own content-specific rules (plain flow, or the sprint-wave-board grid)');
  });

  it('.v6-shell-view becomes a flex column whenever the workspace panel is the shown child, via :has() -- no JS root-class toggle needed', () => {
    const body = ruleBodyFor('.v6-shell-view:has(> #v6WorkspacePanel:not([hidden]))');
    assert.ok(body, '.v6-shell-view:has(> #v6WorkspacePanel:not([hidden])) must have its own rule');
    assert.match(body, /display:\s*flex;/);
    assert.match(body, /flex-direction:\s*column;/);
  });

  it('the panel\'s own rule is unconditional -- no @media gate -- so it applies identically at both desktop and mobile widths', () => {
    const idx = CSS.indexOf('#v6WorkspacePanel:not([hidden]) {');
    assert.notEqual(idx, -1);
    // The nearest preceding "@media" before this rule, if any, must have
    // already closed (a lone "}" at column 0) before this rule starts --
    // proving the rule sits at the top level, not nested inside a query.
    const before = CSS.slice(0, idx);
    const lastMediaOpen = before.lastIndexOf('@media');
    if (lastMediaOpen !== -1) {
      const betweenMediaAndRule = before.slice(lastMediaOpen);
      assert.match(betweenMediaAndRule, /\n\}\n/, 'the enclosing @media block must have already closed before this rule');
    }
  });
});
