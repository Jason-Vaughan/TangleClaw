'use strict';

/**
 * The Overview "Fleet lifecycle audit" section (#3629 PR 2, Architect Gate
 * 0 ruling A-V6811-G0-W2-A): a read-only, operator-only view of
 * `GET /api/tc/lifecycle/audit`, loaded on Overview entry and on an
 * explicit Refresh click. Pure-rendering coverage (default/configured/
 * invalid policy sources, the tri-state fence verdict, remediation and
 * warnings, role present/absent, empty/malformed responses, hostile-string
 * escaping) plus controller coverage (single GET only, generation-bound
 * single-flight Refresh, stale-response discarding, 401/403/503/network/
 * malformed failure handling, zero mutations).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, makeFakeWindow, mountShell } = require('./helpers/v6-shell');

/**
 * The server's own authoritative defaults (`lib/project-config.js`'s
 * `LIFECYCLE_POLICY_DEFAULTS`) -- a `source: 'default'` row MUST carry
 * exactly these values (Round 5, PRR-B), so the fixture below uses them
 * verbatim rather than readable-but-impossible numbers.
 */
const REAL_DEFAULTS = { roleRefreshIntervalMinutes: 480, lowContextRemainingPct: 12, deferralMaxMinutes: 60 };

/** @returns {{policy: object, fenceVerdict: string, role: null, remediationNeeded: boolean}} A well-formed audit entry. */
function auditEntry(overrides) {
  return Object.assign({
    projectId: 10,
    name: 'TC-Lane-A',
    policy: {
      roleRefreshIntervalMinutes: REAL_DEFAULTS.roleRefreshIntervalMinutes,
      roleRefreshIntervalMs: REAL_DEFAULTS.roleRefreshIntervalMinutes * 60000,
      lowContextRemainingPct: REAL_DEFAULTS.lowContextRemainingPct,
      deferralMaxMinutes: REAL_DEFAULTS.deferralMaxMinutes,
      deferralMaxMs: REAL_DEFAULTS.deferralMaxMinutes * 60000,
      sources: { roleRefreshIntervalMinutes: 'default', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
      warnings: []
    },
    fenceVerdict: 'not-fenced',
    role: null,
    remediationNeeded: false
  }, overrides || {});
}

const flush = async () => { await new Promise((r) => setImmediate(r)); };

describe('Fleet lifecycle audit — pure rendering (#3629 PR 2)', () => {
  const G = loadV6Shell();

  it('loading state: a disabled Refresh button, no row list', () => {
    const html = G.tcV6LifecycleAuditMarkup({ status: 'loading' });
    assert.match(html, /<h3 class="v6-lifecycle-audit-title">Fleet lifecycle audit<\/h3>/);
    assert.match(html, /<button type="button" id="v6LifecycleAuditRefresh"[^>]* disabled>Refresh audit<\/button>/);
    assert.match(html, /Loading fleet lifecycle audit…/);
    assert.doesNotMatch(html, /v6-lifecycle-audit-list/);
  });

  it('null/undefined audit (never fetched yet) renders the same loading state, never a healthy one', () => {
    assert.match(G.tcV6LifecycleAuditMarkup(null), /Loading fleet lifecycle audit…/);
    assert.match(G.tcV6LifecycleAuditMarkup(undefined), /Loading fleet lifecycle audit…/);
  });

  it('unavailable state: an accessible alert naming the reason, Refresh enabled, no rows', () => {
    const html = G.tcV6LifecycleAuditMarkup({ status: 'unavailable', message: 'OPERATOR_ONLY' });
    assert.match(html, /role="alert">Fleet lifecycle audit unavailable: OPERATOR_ONLY<\/p>/);
    assert.doesNotMatch(html, / disabled>Refresh audit/);
    assert.doesNotMatch(html, /v6-lifecycle-audit-list/);
  });

  it('unavailable with no message falls back to a generic reason — never silently blank', () => {
    assert.match(G.tcV6LifecycleAuditMarkup({ status: 'unavailable' }),
      /Fleet lifecycle audit unavailable: the fleet lifecycle audit could not be read/);
  });

  it('ready + zero projects: an explicit empty state, not a bare absence', () => {
    const html = G.tcV6LifecycleAuditMarkup({ status: 'ready', projects: [] });
    assert.match(html, /<p class="v6-lifecycle-audit-empty">No projects to audit\.<\/p>/);
  });

  it('ready + malformed projects (not an array) still renders the empty state, never throws', () => {
    assert.doesNotThrow(() => G.tcV6LifecycleAuditMarkup({ status: 'ready', projects: 'nope' }));
  });

  it('fence verdict text: "not-fenced" never says "disabled"; each state has distinct wording', () => {
    assert.equal(G.tcV6LifecycleFenceVerdictText('fenced'), 'Fenced (blocking dispatch now)');
    assert.equal(G.tcV6LifecycleFenceVerdictText('not-fenced'), 'Not fenced (active policy; no current fence)');
    assert.equal(G.tcV6LifecycleFenceVerdictText('unknown'), 'Fence unknown (could not be determined)');
    assert.doesNotMatch(G.tcV6LifecycleFenceVerdictText('not-fenced'), /disabled/i);
  });

  it('a default-sourced row shows every threshold with its "default" source, no remediation banner', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry());
    assert.match(html, /Role refresh interval: 480 min \(default\)/);
    assert.match(html, /Low-context threshold: 12% \(default\)/);
    assert.match(html, /Deferral max: 60 min \(default\)/);
    assert.match(html, /Not fenced \(active policy; no current fence\)/);
    assert.doesNotMatch(html, /remediation needed/);
    assert.match(html, /No active coordinator role/);
  });

  it('a configured row shows "lifecyclePolicy" as the source for a project-set value', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({
      policy: {
        roleRefreshIntervalMinutes: 45, lowContextRemainingPct: 10, deferralMaxMinutes: 90,
        sources: { roleRefreshIntervalMinutes: 'lifecyclePolicy', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
        warnings: []
      }
    }));
    assert.match(html, /Role refresh interval: 45 min \(lifecyclePolicy\)/);
  });

  it('an invalid-sourced threshold is labeled "invalid" and the row carries the warning text', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({
      policy: {
        roleRefreshIntervalMinutes: 60, lowContextRemainingPct: 15, deferralMaxMinutes: 120,
        sources: { roleRefreshIntervalMinutes: 'invalid', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
        warnings: ['lifecyclePolicy.roleRefreshIntervalMinutes (a string of 3 characters) must be a number of minutes between 5 and 1440; using 60']
      },
      remediationNeeded: true
    }));
    assert.match(html, /Role refresh interval: 60 min \(invalid\)/);
    assert.match(html, /<ul class="v6-lifecycle-audit-warnings"><li>lifecyclePolicy\.roleRefreshIntervalMinutes/);
    assert.match(html, /remediation needed/);
  });

  it('an unrecognized source string (e.g. a future server value) fails closed to "unknown" and forces remediation, never passed through verbatim (Arc R-Gate M2)', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({
      policy: {
        roleRefreshIntervalMinutes: 60, lowContextRemainingPct: 15, deferralMaxMinutes: 120,
        sources: { roleRefreshIntervalMinutes: 'future-source', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
        warnings: []
      },
      remediationNeeded: false
    }));
    assert.match(html, /Role refresh interval: 60 min \(unknown\)/);
    assert.doesNotMatch(html, /future-source/);
    assert.match(html, /remediation needed/);
  });

  it('a missing source for one threshold fails closed to "unknown" (never mislabeled "default") and forces remediation (Arc R-Gate M2)', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({
      policy: {
        roleRefreshIntervalMinutes: 60, lowContextRemainingPct: 15, deferralMaxMinutes: 120,
        sources: { lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
        warnings: []
      },
      remediationNeeded: false
    }));
    assert.match(html, /Role refresh interval: 60 min \(unknown\)/);
    assert.match(html, /remediation needed/);
  });

  it('a completely missing sources object fails every threshold closed to "unknown" and forces remediation (Arc R-Gate M2)', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({
      policy: { roleRefreshIntervalMinutes: 60, lowContextRemainingPct: 15, deferralMaxMinutes: 120, warnings: [] },
      remediationNeeded: false
    }));
    assert.match(html, /Role refresh interval: 60 min \(unknown\)/);
    assert.match(html, /Low-context threshold: 15% \(unknown\)/);
    assert.match(html, /Deferral max: 120 min \(unknown\)/);
    assert.match(html, /remediation needed/);
  });

  it('(Round 4, PRR-B) non-empty warnings force "remediation needed" even when the server said remediationNeeded: false', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({
      policy: {
        roleRefreshIntervalMinutes: 60, lowContextRemainingPct: 15, deferralMaxMinutes: 120,
        sources: { roleRefreshIntervalMinutes: 'default', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
        warnings: ['policy warning']
      },
      fenceVerdict: 'not-fenced',
      remediationNeeded: false
    }));
    assert.match(html, /remediation needed/);
  });

  it('fenced verdict renders "remediation needed" even when the server did not set the flag', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({ fenceVerdict: 'fenced', remediationNeeded: false }));
    assert.match(html, /Fenced \(blocking dispatch now\)/);
    assert.match(html, /remediation needed/);
  });

  it('an unrecognized fenceVerdict fails closed to "unknown" and forces remediation needed', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({ fenceVerdict: 'something-else', remediationNeeded: false }));
    assert.match(html, /Fence unknown \(could not be determined\)/);
    assert.match(html, /remediation needed/);
    assert.equal(html.includes('data-fence="unknown"'), true);
  });

  it('an active coordinator role renders its id, role and authority version; absent renders the explicit no-role state', () => {
    const withRole = G.tcV6LifecycleAuditRowMarkup(auditEntry({ role: { roleId: 'r-1', role: 'project-manager', authorityVersion: 3 } }));
    assert.match(withRole, /Coordinator role: project-manager \(roleId r-1, authorityVersion 3\)/);
    const noRole = G.tcV6LifecycleAuditRowMarkup(auditEntry({ role: null }));
    assert.match(noRole, /No active coordinator role/);
  });

  it('hostile strings in every server-originated field are escaped, never rendered as live markup', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({
      name: '<img src=x onerror=alert(1)>',
      role: { roleId: '<b>', role: '<i>pm</i>', authorityVersion: '<script>' },
      policy: {
        roleRefreshIntervalMinutes: 60, lowContextRemainingPct: 15, deferralMaxMinutes: 120,
        sources: { roleRefreshIntervalMinutes: 'default', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
        warnings: ['<script>alert(2)</script>']
      }
    }));
    // The literal text "onerror=" surviving inside an escaped, inert
    // `&lt;img ...&gt;` string is harmless (it is never inside a real tag);
    // what must never appear is an actual, unescaped `<img`/`<script` tag.
    assert.doesNotMatch(html, /<img[\s>]|<script[\s>]/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
    assert.match(html, /&lt;b&gt;|&lt;i&gt;pm&lt;\/i&gt;|&lt;script&gt;/);
  });

  it('the unavailable message itself is escaped', () => {
    const html = G.tcV6LifecycleAuditMarkup({ status: 'unavailable', message: '<script>alert(3)</script>' });
    assert.doesNotMatch(html, /<script>alert\(3\)/);
    assert.match(html, /&lt;script&gt;alert\(3\)&lt;\/script&gt;/);
  });

  it('ready with rows renders every row inside one list', () => {
    const html = G.tcV6LifecycleAuditMarkup({ status: 'ready', projects: [auditEntry({ projectId: 1, name: 'A' }), auditEntry({ projectId: 2, name: 'B' })] });
    assert.match(html, /<ul class="v6-lifecycle-audit-list">/);
    assert.match(html, /A \(#1\)/);
    assert.match(html, /B \(#2\)/);
  });
});

describe('Fleet lifecycle audit — source-label and row validator (Arc R-Gate M2, #3629 PR 2)', () => {
  const G = loadV6Shell();

  it('lifecycleSourceLabel passes through exactly the 3 known values, fails closed to "unknown" for anything else', () => {
    assert.equal(G.tcV6LifecycleSourceLabel('default'), 'default');
    assert.equal(G.tcV6LifecycleSourceLabel('lifecyclePolicy'), 'lifecyclePolicy');
    assert.equal(G.tcV6LifecycleSourceLabel('invalid'), 'invalid');
    assert.equal(G.tcV6LifecycleSourceLabel('future-source'), 'unknown');
    assert.equal(G.tcV6LifecycleSourceLabel(undefined), 'unknown');
    assert.equal(G.tcV6LifecycleSourceLabel(null), 'unknown');
    assert.equal(G.tcV6LifecycleSourceLabel(''), 'unknown');
    assert.equal(G.tcV6LifecycleSourceLabel(42), 'unknown');
  });

  it('lifecycleAuditRowWellFormed accepts a fully well-shaped row, with or without a role', () => {
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry()), true);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: { roleId: 'r-1', role: 'project-manager', authorityVersion: 3 } })), true);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: null })), true);
    // An unrecognized fenceVerdict/source VALUE is still well-formed shape-wise
    // -- those fail closed per-field at render time, not by rejecting the row.
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ fenceVerdict: 'something-else' })), true);
  });

  it('rejects a non-object entry, or one missing/mistyped projectId or name', () => {
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(null), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed('nope'), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ projectId: undefined })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ projectId: '10' })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ projectId: NaN })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ name: 42 })), false);
    // Round 3 (Arc + PRR-B): name is REQUIRED (an absent/empty name is
    // malformed, never "no name to show"), and projectId must be a
    // positive safe INTEGER, not merely a finite number.
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ name: undefined })), false, 'absent name');
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ name: '' })), false, 'empty name');
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ name: '   ' })), false, 'whitespace-only name');
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ projectId: 10.5 })), false, 'fractional projectId');
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ projectId: 0 })), false, 'projectId below 1');
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ projectId: -1 })), false, 'negative projectId');
  });

  it('rejects a missing policy object entirely, or a policy that is not an object', () => {
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: undefined })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: 'nope' })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: null })), false);
  });

  it('rejects a policy missing any one of the 3 numeric thresholds, or carrying a non-finite one', () => {
    for (const key of ['roleRefreshIntervalMinutes', 'lowContextRemainingPct', 'deferralMaxMinutes']) {
      const policy = auditEntry().policy;
      const broken = Object.assign({}, policy, { [key]: undefined });
      assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: broken })), false, `missing ${key}`);
      const asString = Object.assign({}, policy, { [key]: '60' });
      assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: asString })), false, `${key} as a string`);
      const infinite = Object.assign({}, policy, { [key]: Infinity });
      assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: infinite })), false, `${key} as Infinity`);
    }
  });

  it('(Round 4, PRR-B) rejects a threshold outside its own authoritative range, even one labeled "default"', () => {
    const ranges = {
      roleRefreshIntervalMinutes: { min: 30, max: 10080 },
      lowContextRemainingPct: { min: 1, max: 50 },
      deferralMaxMinutes: { min: 5, max: 1440 }
    };
    for (const [key, { min, max }] of Object.entries(ranges)) {
      const policy = auditEntry().policy;
      for (const bad of [0, min - 1, max + 1, -1]) {
        const broken = Object.assign({}, policy, { [key]: bad });
        assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: broken })), false, `${key} = ${bad}`);
      }
      // The exact boundary values are the genuinely healthy edge cases --
      // labeled 'lifecyclePolicy' (Round 5: a non-default value can only
      // legitimately carry 'default'/'invalid' when it equals the real
      // default exactly; min/max here is a project-configured value).
      const sources = Object.assign({}, policy.sources, { [key]: 'lifecyclePolicy' });
      const atMin = Object.assign({}, policy, { [key]: min, sources });
      assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: atMin })), true, `${key} at min (${min})`);
      const atMax = Object.assign({}, policy, { [key]: max, sources });
      assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: atMax })), true, `${key} at max (${max})`);
    }
  });

  it('(Round 5, PRR-B) a "default" or "invalid" source paired with any value other than the exact real default fails closed', () => {
    for (const src of ['default', 'invalid']) {
      for (const [key, realDefault] of Object.entries(REAL_DEFAULTS)) {
        const policy = auditEntry().policy;
        // A non-default value (still in-range) claiming 'default'/'invalid' is impossible.
        const wrongValue = Object.assign({}, policy, { [key]: realDefault === 480 ? 500 : realDefault + 1, sources: Object.assign({}, policy.sources, { [key]: src }) });
        assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: wrongValue })), false, `${key} source=${src} wrong value`);
        // The exact real default, correctly labeled, is the one genuinely healthy case.
        const rightValue = Object.assign({}, policy, { [key]: realDefault, sources: Object.assign({}, policy.sources, { [key]: src }) });
        assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: rightValue })), true, `${key} source=${src} exact default`);
      }
    }
  });

  it('(Round 5, PRR-B) "invalid" source forces "remediation needed" even with warnings: [] and remediationNeeded: false', () => {
    const html = G.tcV6LifecycleAuditRowMarkup(auditEntry({
      policy: Object.assign({}, auditEntry().policy, {
        sources: { roleRefreshIntervalMinutes: 'invalid', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
        warnings: []
      }),
      remediationNeeded: false
    }));
    assert.match(html, /remediation needed/);
  });

  it('a missing or empty policy.sources object is still well-formed (the per-field fail-closed render handles it)', () => {
    const policy = auditEntry().policy;
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: Object.assign({}, policy, { sources: undefined }) })), true);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: Object.assign({}, policy, { sources: {} }) })), true);
  });

  it('rejects malformed warnings: not an array, an array containing a non-string, or (Round 3) absent entirely', () => {
    const policy = auditEntry().policy;
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: Object.assign({}, policy, { warnings: 'nope' }) })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: Object.assign({}, policy, { warnings: [42] }) })), false);
    // Round 3 (Arc + PRR-B): the server's own contract always returns
    // `warnings`, even when empty -- an ABSENT field is exactly as
    // malformed as a wrong-typed one, never read as "treat it as []."
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: Object.assign({}, policy, { warnings: undefined }) })), false);
    // An explicit empty array is the genuinely healthy "no warnings" case.
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ policy: Object.assign({}, policy, { warnings: [] }) })), true);
  });

  it('rejects a non-string fenceVerdict or a non-boolean remediationNeeded', () => {
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ fenceVerdict: 42 })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ fenceVerdict: null })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ remediationNeeded: 'true' })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ remediationNeeded: undefined })), false);
  });

  it('rejects a malformed role receipt: wrong shape, empty strings, or a non-numeric authorityVersion', () => {
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: 'nope' })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: {} })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: { roleId: '', role: 'pm', authorityVersion: 1 } })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: { roleId: 'r-1', role: '', authorityVersion: 1 } })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: { roleId: 'r-1', role: 'pm', authorityVersion: '1' } })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: { roleId: 'r-1', role: 'pm' } })), false);
  });

  it('(Round 3, Arc + PRR-B) rejects role: undefined -- only an explicit null means "no role," never an absent field', () => {
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: undefined })), false);
    // Explicit null remains the one genuinely healthy "no role" case.
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: null })), true);
  });

  it('(Round 3, Arc + PRR-B) rejects a fractional role.authorityVersion or one below 1', () => {
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: { roleId: 'r-1', role: 'pm', authorityVersion: 1.5 } })), false);
    assert.equal(G.tcV6LifecycleAuditRowWellFormed(auditEntry({ role: { roleId: 'r-1', role: 'pm', authorityVersion: 0 } })), false);
  });
});

describe('Fleet lifecycle audit — controller behavior (#3629 PR 2)', () => {
  const OVERVIEW_DETAIL = { kind: 'overview', view: { tree: [], projects: [] } };

  /**
   * `tcCreateV6Shell` alone never sets `detail` on a route change — that is
   * `createLiveController#loadRouteDetail`'s job in production. These
   * tests exercise the audit feature in isolation (it is entirely
   * self-contained in `tcCreateV6Shell`, per its own `options.fetch`
   * seam), so each one drives `shell.setDetail(...)` directly the same
   * way the live controller would, instead of standing up a full
   * controller for a feature that does not need one.
   */
  function mount(fetchImpl, hash) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    doc._register(root);
    const win = makeFakeWindow(hash || '#/overview');
    const shell = G.tcCreateV6Shell(doc, { root, window: win, storage: null, fetch: fetchImpl });
    shell.setDetail(OVERVIEW_DETAIL);
    return { shell, doc, root, win, G };
  }

  it('entering Overview fires exactly one GET to /api/tc/lifecycle/audit, nothing else', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: (init && init.method) || 'GET' });
      return { ok: true, json: async () => ({ projects: [auditEntry()] }) };
    };
    const { root } = mount(fetchImpl);
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/tc/lifecycle/audit');
    assert.equal(calls[0].method, 'GET');
    assert.match(root.innerHTML, /Not fenced \(active policy; no current fence\)/);
  });

  it('never calls POST /api/tc/lifecycle/defer or any other mutation from this feature', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, method: (init && init.method) || 'GET' }); return { ok: true, json: async () => ({ projects: [] }) }; };
    const { doc } = mount(fetchImpl);
    await flush();
    doc.getElementById('v6LifecycleAuditRefresh').dispatch('click');
    await flush();
    assert.ok(calls.every((c) => c.method === 'GET'), 'every call is a GET');
    assert.ok(calls.every((c) => c.url === '/api/tc/lifecycle/audit'), 'every call is the audit route, never /defer');
  });

  it('a 403 OPERATOR_ONLY refusal renders the explicit unavailable state, never a healthy one', async () => {
    const fetchImpl = async () => ({ ok: false, status: 403, json: async () => ({ error: 'Only the operator reads the fleet-wide lifecycle audit.', code: 'OPERATOR_ONLY' }) });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /role="alert">Fleet lifecycle audit unavailable: Only the operator reads the fleet-wide lifecycle audit\./);
    assert.doesNotMatch(root.innerHTML, /v6-lifecycle-audit-list/);
  });

  it('a 503 renders unavailable with the HTTP status when the body carries no error string', async () => {
    const fetchImpl = async () => ({ ok: false, status: 503, json: async () => ({}) });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: HTTP 503/);
  });

  it('a network failure (fetch rejects) renders the same unavailable state', async () => {
    const fetchImpl = async () => { throw new Error('network down'); };
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the audit could not be reached/);
  });

  it('a malformed body (ok, but no projects array) renders unavailable, not an empty-but-healthy list', async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ nope: true }) });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });

  it('a body that is not valid JSON (json() throws) renders unavailable rather than crashing', async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });

  it('no window.fetch and no options.fetch renders unavailable instead of throwing', async () => {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    doc._register(root);
    const win = makeFakeWindow('#/overview');
    let shell;
    assert.doesNotThrow(() => { shell = G.tcCreateV6Shell(doc, { root, window: win, storage: null }); });
    shell.setDetail(OVERVIEW_DETAIL);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: no network access is available/);
  });

  it('Refresh re-fetches and single-flight ignores a second click while the first is in flight', async () => {
    const resolvers = [];
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      return new Promise((resolve) => resolvers.push(() => resolve({ ok: true, json: async () => ({ projects: [auditEntry({ name: 'first' })] }) })));
    };
    const { doc, root } = mount(fetchImpl);
    // Let the Overview-entry load start and resolve.
    for (let i = 0; i < 10 && resolvers.length < 1; i++) await flush();
    resolvers.shift()();
    await flush();
    assert.match(root.innerHTML, /first \(#10\)/);
    const callsAfterEntry = calls.length;
    const btn = doc.getElementById('v6LifecycleAuditRefresh');
    btn.dispatch('click');
    await flush();
    // The button renders disabled while loading -- a second click is a no-op.
    btn.dispatch('click');
    btn.dispatch('click');
    await flush();
    assert.equal(calls.length, callsAfterEntry + 1, 'exactly one new fetch from three rapid clicks while one is in flight');
    assert.equal(resolvers.length, 1);
    resolvers.shift()();
    await flush();
  });

  it('route-away then back re-fetches, and a route-away during a slow fetch never lets the stale answer paint over the new route', async () => {
    const resolvers = [];
    const fetchImpl = async () => new Promise((resolve) => resolvers.push(resolve));
    const { shell, root, win } = mount(fetchImpl);
    for (let i = 0; i < 10 && resolvers.length < 1; i++) await flush();
    assert.equal(resolvers.length, 1);
    const staleResolve = resolvers.shift();
    // Navigate away from Overview while the first fetch is still pending --
    // `createLiveController#loadRouteDetail`'s own non-overview, no-
    // resolved-project branch sets `detail` to `null` exactly like this.
    win.location.hash = '#/projects/tc-lane';
    shell.setDetail(null);
    await flush();
    assert.doesNotMatch(root.innerHTML, /v6-lifecycle-audit/);
    // Now the stale fetch resolves -- it must not resurrect the audit
    // section on a screen that is no longer Overview.
    staleResolve({ ok: true, json: async () => ({ projects: [auditEntry({ name: 'late-stale' })] }) });
    await flush();
    assert.doesNotMatch(root.innerHTML, /late-stale/);
    // Re-entering Overview starts a FRESH fetch (a second call total).
    win.location.hash = '#/overview';
    shell.setDetail(OVERVIEW_DETAIL);
    await flush();
    for (let i = 0; i < 10 && resolvers.length < 1; i++) await flush();
    assert.equal(resolvers.length, 1, 'a fresh fetch started on re-entry');
    resolvers.shift()({ ok: true, json: async () => ({ projects: [auditEntry({ name: 'fresh-on-return' })] }) });
    await flush();
    assert.match(root.innerHTML, /fresh-on-return/);
    assert.doesNotMatch(root.innerHTML, /late-stale/);
  });

  it('(Arc R-Gate M1) a route change through the REAL hashchange path -- with no manual shell.setDetail(null) masking it -- still discards a stale in-flight response', async () => {
    // Unlike the test above, `detail` is NEVER touched here: it stays
    // whatever `mount()` set it to (Overview). This is the exact
    // production race Arc's review named -- `render()` runs synchronously
    // on the hashchange, ahead of the live controller's own async
    // `setDetail(...)` call, so proving the discard holds even while
    // `detail.kind` is STILL 'overview' is the real boundary to prove, not
    // a weaker one where the test does the live controller's job for it.
    const resolvers = [];
    const fetchImpl = async () => new Promise((resolve) => resolvers.push(resolve));
    const { root, win } = mount(fetchImpl);
    for (let i = 0; i < 10 && resolvers.length < 1; i++) await flush();
    assert.equal(resolvers.length, 1);
    const staleResolve = resolvers.shift();
    win.location.hash = '#/projects/tc-lane'; // no shell.setDetail(...) call at all
    await flush();
    staleResolve({ ok: true, json: async () => ({ projects: [auditEntry({ name: 'race-stale' })] }) });
    await flush();
    assert.doesNotMatch(root.innerHTML, /race-stale/, 'the stale response must never paint, even though detail.kind is still overview');
  });

  it('(Arc R-Gate M2) a row that fails structural validation (missing policy) fails the WHOLE response closed to unavailable, not just that row', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({ projects: [auditEntry(), { projectId: 2, fenceVerdict: 'not-fenced', remediationNeeded: false }] })
    });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
    assert.doesNotMatch(root.innerHTML, /v6-lifecycle-audit-list/);
  });

  it('(Arc R-Gate M2) an otherwise well-formed row with an unknown source string renders READY, with that one row flagged -- not rejected wholesale', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        projects: [auditEntry({
          policy: {
            roleRefreshIntervalMinutes: 60, lowContextRemainingPct: 12, deferralMaxMinutes: 60,
            sources: { roleRefreshIntervalMinutes: 'future-source', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
            warnings: []
          },
          remediationNeeded: false
        })]
      })
    });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /v6-lifecycle-audit-list/);
    assert.match(root.innerHTML, /Role refresh interval: 60 min \(unknown\)/);
    assert.match(root.innerHTML, /remediation needed/);
    // Scoped to the audit section specifically -- the shell's unrelated
    // telemetry chip also contains the substring "unavailable" when no
    // telemetry has been set, which a bare /unavailable/ would wrongly catch.
    assert.doesNotMatch(root.innerHTML, /v6-lifecycle-audit-unavailable/);
  });

  it('(Arc R-Gate M2) a malformed role receipt on one row fails the whole response closed, never silently dropping just the role', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({ projects: [auditEntry({ role: { roleId: 'r-1', role: 'pm' } })] })
    });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });

  it('(Arc R-Gate M2) malformed warnings (not an array) on one row fails the whole response closed', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({ projects: [auditEntry({ policy: Object.assign({}, auditEntry().policy, { warnings: 'not-an-array' }) })] })
    });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });

  it('(Round 3, Arc + PRR-B) an omitted project name fails the whole response closed -- never a blank/healthy row', async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ projects: [auditEntry({ name: undefined })] }) });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });

  it('(Round 3, Arc + PRR-B) omitted policy.warnings fails the whole response closed -- never rendered as an empty, healthy warning set', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({ projects: [auditEntry({ policy: Object.assign({}, auditEntry().policy, { warnings: undefined }) })] })
    });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });

  it('(Round 3, Arc + PRR-B) role: undefined fails the whole response closed -- never rendered as "No active coordinator role"', async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ projects: [auditEntry({ role: undefined })] }) });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
    assert.doesNotMatch(root.innerHTML, /No active coordinator role/);
  });

  it('(Round 3, Arc + PRR-B) a fractional projectId, or a fractional role.authorityVersion, each fails the whole response closed', async () => {
    const fetchImplA = async () => ({ ok: true, json: async () => ({ projects: [auditEntry({ projectId: 10.5 })] }) });
    const { root: rootA } = mount(fetchImplA);
    await flush();
    assert.match(rootA.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);

    const fetchImplB = async () => ({
      ok: true,
      json: async () => ({ projects: [auditEntry({ role: { roleId: 'r-1', role: 'pm', authorityVersion: 1.5 } })] })
    });
    const { root: rootB } = mount(fetchImplB);
    await flush();
    assert.match(rootB.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });

  it('(Round 4, PRR-B) an out-of-range threshold (e.g. roleRefreshIntervalMinutes: 0 with source "default") fails the whole response closed', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        projects: [auditEntry({
          policy: {
            roleRefreshIntervalMinutes: 0, lowContextRemainingPct: 15, deferralMaxMinutes: 120,
            sources: { roleRefreshIntervalMinutes: 'default', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' },
            warnings: []
          }
        })]
      })
    });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
    assert.doesNotMatch(root.innerHTML, /0 min \(default\)/);
  });

  it('(Round 4, PRR-B) a threshold above its max, or below its min, each fails the whole response closed', async () => {
    const fetchImplHigh = async () => ({
      ok: true,
      json: async () => ({ projects: [auditEntry({ policy: Object.assign({}, auditEntry().policy, { deferralMaxMinutes: 1441 }) })] })
    });
    const { root: rootHigh } = mount(fetchImplHigh);
    await flush();
    assert.match(rootHigh.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);

    const fetchImplLow = async () => ({
      ok: true,
      json: async () => ({ projects: [auditEntry({ policy: Object.assign({}, auditEntry().policy, { lowContextRemainingPct: 0 }) })] })
    });
    const { root: rootLow } = mount(fetchImplLow);
    await flush();
    assert.match(rootLow.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });

  it('(Round 4, PRR-B) non-empty warnings with remediationNeeded: false still render "remediation needed" live, through the full response path', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        projects: [auditEntry({
          policy: Object.assign({}, auditEntry().policy, { warnings: ['policy warning'] }),
          remediationNeeded: false
        })]
      })
    });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /v6-lifecycle-audit-list/);
    assert.match(root.innerHTML, /remediation needed/);
  });

  it('(Round 5, PRR-B) a non-default value labeled source "default" fails the whole response closed', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        projects: [auditEntry({ policy: Object.assign({}, auditEntry().policy, { roleRefreshIntervalMinutes: 30 }) })]
      })
    });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });

  it('(Round 5, PRR-B) a non-default value labeled source "invalid" fails the whole response closed', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        projects: [auditEntry({
          policy: Object.assign({}, auditEntry().policy, {
            deferralMaxMinutes: 90,
            sources: Object.assign({}, auditEntry().policy.sources, { deferralMaxMinutes: 'invalid' })
          })
        })]
      })
    });
    const { root } = mount(fetchImpl);
    await flush();
    assert.match(root.innerHTML, /Fleet lifecycle audit unavailable: the server returned a malformed audit response/);
  });
});
