'use strict';
/* ── TangleClaw — the Release Leases panel (#3831, v6.8.20 W1-E) ── */
/* The signed-in Operator's view of the Rule #292 release-lease policy gate,  */
/* every Operator-minted Release Lease (trusted base version, allowed patch   */
/* versions, remaining uses, UTC expiry countdown, exercised audit trail) and */
/* the one-click Revoke Lease control.                                        */
/*                                                                            */
/* Self-contained: loaded as a plain script after api-helper.js on            */
/* index.html, it injects its own header button next to the Recovery toggle, */
/* its own panel after the Recovery panel, and its own styles. It edits no    */
/* other page script and no stylesheet. Where the anchors it mounts beside    */
/* are absent (session.html), it does nothing at all.                         */
/*                                                                            */
/* It calls the release-lease routes and /api/auth/me, and no others. Every   */
/* write is refused server-side unless the caller is a signed-in Operator;    */
/* the panel adds nothing to that — on a refusal it shows the server's words. */

(function (global) {
  const TOGGLE_ID = 'releaseLeasesToggle';
  const PANEL_ID = 'releaseLeasesPanel';
  const ANCHOR_TOGGLE_ID = 'fleetRecoveryToggle';
  const ANCHOR_PANEL_ID = 'fleetRecoveryPanel';
  const STYLE_ID = 'releaseLeasesStyles';
  const REFRESH_MS = 30000;
  const TICK_MS = 1000;

  /** The routes this panel calls, and no others. */
  const ROUTES = Object.freeze({
    me: '/api/auth/me',
    policy: '/api/release-leases/policy',
    leases: '/api/release-leases',
    revoke: (leaseId) => `/api/release-leases/${encodeURIComponent(String(leaseId))}/revoke`,
    reviewerRoles: '/api/release-leases/reviewer-roles',
    revokeReviewer: (projectId) => `/api/release-leases/reviewer-roles/${encodeURIComponent(String(projectId))}/revoke`
  });

  /**
   * HTML-escape a value for interpolation into markup.
   * @param {*} value - Anything; coerced to a string
   * @returns {string}
   */
  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /** The panel's state: what the server last said, and what the panel is doing. */
  const state = {
    open: false,
    loading: false,
    policy: null,
    active: false,
    trustedBase: null,
    leases: [],
    /** #3848: the Operator's PRR-A / PRR-B grants and whether both are in place. */
    reviewerRoles: { grants: [], readiness: { ready: false, prrA: null, prrB: null } },
    notice: null,
    error: null,
    refreshTimer: null,
    tickTimer: null
  };

  /**
   * Inject the panel's stylesheet once. Mirrors the Recovery panel's
   * collapsed/open behaviour so the two read as one family, and keeps every
   * table scrollable so a 320px viewport never overflows the page.
   * @returns {void}
   */
  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .release-leases-panel { max-height: 0; overflow: hidden; transition: max-height 0.3s ease, padding 0.3s ease; padding: 0 16px; }
      .release-leases-panel.open { max-height: 80vh; padding-top: 4px; padding-bottom: 12px; overflow-y: auto; }
      .release-leases-panel h3 { font-size: 14px; margin: 8px 0 4px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .release-leases-panel .rl-card { border: 1px solid var(--border, #333); border-radius: 8px; padding: 10px 12px; margin: 8px 0; background: var(--card-bg, rgba(255,255,255,0.03)); }
      .release-leases-panel .rl-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 6px 0; }
      .release-leases-panel .rl-row label { display: flex; flex-direction: column; gap: 2px; font-size: 12px; min-width: 140px; flex: 1 1 140px; }
      .release-leases-panel input, .release-leases-panel textarea { font: inherit; font-size: 13px; padding: 4px 6px; border-radius: 4px; border: 1px solid var(--border, #444); background: var(--input-bg, transparent); color: inherit; max-width: 100%; }
      .release-leases-panel .rl-badge { display: inline-block; font-size: 11px; padding: 1px 7px; border-radius: 10px; border: 1px solid currentColor; }
      .release-leases-panel .rl-badge.on { color: #3fb950; }
      .release-leases-panel .rl-badge.off { color: #f0883e; }
      .release-leases-panel .rl-badge.active { color: #3fb950; }
      .release-leases-panel .rl-badge.revoked, .release-leases-panel .rl-badge.expired, .release-leases-panel .rl-badge.exhausted { color: #8b949e; }
      .release-leases-panel .rl-table-wrap { overflow-x: auto; }
      .release-leases-panel table { border-collapse: collapse; font-size: 12px; min-width: 640px; width: 100%; }
      .release-leases-panel th, .release-leases-panel td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--border, #333); vertical-align: top; }
      .release-leases-panel code { font-size: 11px; word-break: break-all; }
      .release-leases-panel .rl-notice { font-size: 12px; margin: 6px 0; }
      .release-leases-panel .rl-notice.error { color: #f85149; }
      .release-leases-panel .rl-notice.ok { color: #3fb950; }
      .release-leases-panel .rl-audit { margin: 4px 0 0 0; padding-left: 16px; font-size: 11px; }
      .release-leases-panel button:disabled { opacity: 0.45; cursor: not-allowed; }
    `;
    document.head.appendChild(style);
  }

  /**
   * Send one request through the page's CSRF-aware fetch and parse its JSON.
   * @param {string} url
   * @param {object} [opts] - fetch options
   * @returns {Promise<{ok: boolean, status: number, data: *}>}
   */
  async function readJson(url, opts) {
    const res = await global.tcFetch(url, opts);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { ok: res.ok, status: res.status, data };
  }

  /**
   * The headers an Operator write needs on this install: JSON, plus the
   * open-install page token when `/api/auth/me` reports one (on an armed
   * install `tcFetch`'s own CSRF header is what the route reads instead).
   * @returns {Promise<Record<string, string>>}
   */
  async function operatorHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    try {
      const me = await readJson(ROUTES.me);
      if (me.ok && me.data && me.data.openInstallToken) headers['X-TC-Open-Token'] = me.data.openInstallToken;
    } catch {
      // No token means the route decides; the panel shows whatever it answers.
    }
    return headers;
  }

  /**
   * The server's own error text for a refused response, or a generic line.
   * @param {{status: number, data: *}} res
   * @returns {string}
   */
  function errorText(res) {
    const d = res.data && typeof res.data === 'object' ? res.data : {};
    const parts = [d.code ? `${d.code}: ` : '', d.error || d.message || `HTTP ${res.status}`];
    if (d.recovery) parts.push(` — ${d.recovery}`);
    return parts.join('');
  }

  /**
   * Format a UTC expiry as a countdown plus the exact instant.
   * @param {string} expiresAt - ISO instant
   * @param {number} [nowMs] - Defaults to Date.now()
   * @returns {string}
   */
  function formatCountdown(expiresAt, nowMs) {
    const end = Date.parse(expiresAt);
    if (!Number.isFinite(end)) return String(expiresAt || '');
    const left = end - (nowMs === undefined ? Date.now() : nowMs);
    const stamp = new Date(end).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, 'Z');
    if (left <= 0) return `expired ${stamp} UTC`;
    const s = Math.floor(left / 1000);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const span = d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m ${sec}s` : `${m}m ${sec}s`;
    return `${span} left (until ${stamp} UTC)`;
  }

  /**
   * Fetch the policy and the leases, then redraw. Errors are shown, never thrown.
   * @returns {Promise<void>}
   */
  async function refresh() {
    state.loading = true;
    render();
    try {
      const [policy, leases, roles] = await Promise.all([readJson(ROUTES.policy), readJson(ROUTES.leases), readJson(ROUTES.reviewerRoles)]);
      if (!policy.ok) throw new Error(errorText(policy));
      if (!leases.ok) throw new Error(errorText(leases));
      if (!roles.ok) throw new Error(errorText(roles));
      state.policy = policy.data.policy;
      state.active = policy.data.active === true;
      state.trustedBase = policy.data.trustedBase || null;
      state.leases = Array.isArray(leases.data.leases) ? leases.data.leases : [];
      state.reviewerRoles = {
        grants: Array.isArray(roles.data.grants) ? roles.data.grants : [],
        readiness: roles.data.readiness || { ready: false, prrA: null, prrB: null }
      };
      state.error = null;
    } catch (err) {
      state.error = err && err.message ? err.message : String(err);
    } finally {
      state.loading = false;
      render();
    }
  }

  /**
   * The policy card's markup: status, what it is bound to, and the controls.
   * @returns {string}
   */
  function policyHtml() {
    const p = state.policy || {};
    const base = state.trustedBase && state.trustedBase.version
      ? `<code>${esc(state.trustedBase.version)}</code> (root version.json)`
      : `<span class="rl-badge off">unavailable${state.trustedBase && state.trustedBase.error ? `: ${esc(state.trustedBase.error)}` : ''}</span>`;
    return `
      <div class="rl-card" data-rl="policy">
        <div class="rl-row">
          <strong>Rule #292 policy gate</strong>
          <span class="rl-badge ${state.active ? 'on' : 'off'}">${state.active ? 'ENABLED' : 'DISABLED (fail-closed)'}</span>
          <span>Trusted base: ${base}</span>
        </div>
        <div class="rl-row" style="font-size:12px;">
          <span>Ratified digest: <code>${esc(p.ratifiedRuleDigest || '—')}</code></span>
          <span>Receipt: ${esc(p.ratificationReceipt || '—')}</span>
          <span>Enabled by: ${esc(p.enabledBy || '—')}${p.enabledAt ? ` at ${esc(p.enabledAt)}` : ''}</span>
        </div>
        ${readinessHtml()}
        <div class="rl-row">
          <label>Ratified Rule #292 digest (hex)<input type="text" id="rlPolicyDigest" placeholder="sha256 of the ratified amendment" autocomplete="off"></label>
          <label>Ratification receipt (optional)<input type="text" id="rlPolicyReceipt" placeholder="where the Operator recorded ratification" autocomplete="off"></label>
          <button type="button" class="btn btn-primary" data-action="policy-enable">Enable policy</button>
          <button type="button" class="btn" data-action="policy-disable" ${state.policy && state.policy.policyEnabled ? '' : 'disabled'}>Disable policy</button>
        </div>
      </div>`;
  }

  /**
   * The policy-enable precondition (#3848): both PRR roles granted. Said
   * before the Enable button, so an Operator never enables a gate whose
   * receipt legs nobody can yet sign.
   * @returns {string}
   */
  function readinessHtml() {
    const r = state.reviewerRoles.readiness || {};
    const who = (g) => (g ? `<code>${esc(g.projectName || g.projectId)}</code>` : '<span class="rl-badge off">ungranted</span>');
    return `
      <div class="rl-row rl-notice ${r.ready ? 'ok' : 'error'}" data-rl="readiness" role="status" style="margin:4px 0;">
        <span>${r.ready ? 'Precondition met:' : 'Precondition NOT met — grant both PRR roles before enabling the policy:'}</span>
        <span>PRR-A ${who(r.prrA)}</span>
        <span>PRR-B ${who(r.prrB)}</span>
      </div>`;
  }

  /**
   * The reviewer-role grants card (#3848): who holds PRR-A and PRR-B by the
   * Operator's grant, a grant form, and a 1-click revoke per holder. A project
   * name never confers a role; only these grants and an architect coordinator
   * role do, and never both on one project.
   * @returns {string}
   */
  function reviewerRolesHtml() {
    const r = state.reviewerRoles.readiness || {};
    const row = (role, g) => `
      <tr data-reviewer-role="${esc(role)}">
        <td><code>${esc(role)}</code></td>
        <td>${g ? esc(g.projectName || g.projectId) : '<span class="rl-badge off">ungranted</span>'}</td>
        <td>${g ? `${esc(g.createdByActor || g.createdBy)} at ${esc(g.createdAt)}${g.note ? ` — ${esc(g.note)}` : ''}` : '—'}</td>
        <td>${g ? `<button type="button" class="btn" data-action="role-revoke" data-project-id="${esc(g.projectId)}" data-role="${esc(role)}">Revoke ${esc(role)}</button>` : ''}</td>
      </tr>`;
    return `
      <div class="rl-card" data-rl="reviewer-roles">
        <div class="rl-row"><strong>Release reviewer roles</strong> <span style="font-size:12px;">(#3848 — Operator grants only; a project name never confers a role; never on an Architect project)</span></div>
        <div class="rl-table-wrap"><table aria-label="Release reviewer roles">
          <thead><tr><th>Role</th><th>Holder</th><th>Granted</th><th></th></tr></thead>
          <tbody>${row('prr-a', r.prrA)}${row('prr-b', r.prrB)}</tbody>
        </table></div>
        <div class="rl-row">
          <label>Project name<input type="text" id="rlRoleProject" placeholder="e.g. TC-Lane-PRR-A" autocomplete="off"></label>
          <label>Role<select id="rlRoleKind"><option value="prr-a">prr-a</option><option value="prr-b">prr-b</option></select></label>
          <label>Note (optional)<input type="text" id="rlRoleNote" placeholder="why this project reviews" autocomplete="off"></label>
          <button type="button" class="btn btn-primary" data-action="role-grant">Grant role</button>
        </div>
      </div>`;
  }

  /**
   * The mint form's markup.
   * @returns {string}
   */
  function mintHtml() {
    return `
      <div class="rl-card" data-rl="mint">
        <div class="rl-row"><strong>Mint a Release Lease</strong> <span style="font-size:12px;">(Operator only; forward patches of the trusted base, same major and minor)</span></div>
        <div class="rl-row">
          <label>Approver project name<input type="text" id="rlMintApprover" placeholder="e.g. TangleClaw-ProjectManager" autocomplete="off"></label>
          <label>Allowed versions (comma-separated, vX.Y.Z)<input type="text" id="rlMintVersions" placeholder="v6.8.21, v6.8.22" autocomplete="off"></label>
          <label>Max uses<input type="number" id="rlMintUses" min="1" max="100" value="1"></label>
          <label>TTL (hours)<input type="number" id="rlMintTtl" min="1" max="720" value="24"></label>
          <label>Note (optional)<input type="text" id="rlMintNote" placeholder="why this lease exists" autocomplete="off"></label>
          <button type="button" class="btn btn-primary" data-action="mint" ${state.active ? '' : 'disabled'}>Mint lease</button>
        </div>
      </div>`;
  }

  /**
   * One lease's exercise audit trail as a list, or a quiet "none".
   * @param {object} lease
   * @returns {string}
   */
  function auditHtml(lease) {
    const items = Array.isArray(lease.exercises) ? lease.exercises : [];
    if (items.length === 0) return '<div style="font-size:11px;opacity:.7;">no exercises yet</div>';
    return `<ul class="rl-audit">${items.map((x) => `<li>${esc(x.recordedAt)} — <code>${esc(x.version)}</code> PR #${esc(x.prNumber)} head <code>${esc(String(x.headSha).slice(0, 12))}</code> tree <code>${esc(String(x.treeSha).slice(0, 12))}</code> by project ${esc(x.callerProjectId)} for decision <code>${esc(x.decisionId)}</code> (receipts ${esc(x.receiptIds.prrA)}, ${esc(x.receiptIds.prrB)}, ${esc(x.receiptIds.architect)})</li>`).join('')}</ul>`;
  }

  /**
   * The leases table.
   * @returns {string}
   */
  function leasesHtml() {
    if (state.leases.length === 0) return '<div class="rl-card">No release leases have been minted on this install.</div>';
    const rows = state.leases.map((l) => `
      <tr data-lease="${esc(l.leaseId)}">
        <td><code>${esc(l.leaseId)}</code><br><span class="rl-badge ${esc(l.state)}">${esc(l.state)}</span></td>
        <td>${esc(l.approverProjectName || l.approverProjectId)}</td>
        <td><code>${esc(l.baseVersion)}</code></td>
        <td>${(l.allowedVersions || []).map((v) => `<code>${esc(v)}</code>`).join(' ')}</td>
        <td>${esc(l.uses)} / ${esc(l.maxUses)} (${esc(l.remainingUses)} left)</td>
        <td data-expires="${esc(l.expiresAt)}">${esc(formatCountdown(l.expiresAt))}</td>
        <td>${l.state === 'active' ? `<button type="button" class="btn" data-action="revoke" data-lease-id="${esc(l.leaseId)}">Revoke lease</button>` : esc(l.revokedAt ? `revoked ${l.revokedAt}${l.revokeReason ? ` — ${l.revokeReason}` : ''}` : '—')}</td>
      </tr>
      <tr><td colspan="7">${auditHtml(l)}</td></tr>`).join('');
    return `
      <div class="rl-table-wrap"><table aria-label="Release leases">
        <thead><tr><th>Lease</th><th>Approver</th><th>Base</th><th>Allowed versions</th><th>Uses</th><th>Expiry (UTC)</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  /**
   * Redraw the whole panel from `state`.
   * @returns {void}
   */
  function render() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const notice = state.error
      ? `<div class="rl-notice error" role="alert">${esc(state.error)}</div>`
      : state.notice ? `<div class="rl-notice ok" role="status">${esc(state.notice)}</div>` : '';
    panel.innerHTML = `
      <h3>Release Leases <span style="font-weight:normal;font-size:12px;">(#3831 — Operator-minted, scoped, fail-closed)</span>
        <button type="button" class="btn" data-action="refresh" ${state.loading ? 'disabled' : ''}>${state.loading ? 'Loading…' : 'Refresh'}</button>
      </h3>
      ${notice}
      ${policyHtml()}
      ${reviewerRolesHtml()}
      ${mintHtml()}
      ${leasesHtml()}`;
  }

  /**
   * Update only the countdown cells, once a second while the panel is open.
   * @returns {void}
   */
  function tick() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const now = Date.now();
    panel.querySelectorAll('[data-expires]').forEach((cell) => {
      cell.textContent = formatCountdown(cell.getAttribute('data-expires'), now);
    });
  }

  /**
   * Read a text input's trimmed value by id, or ''.
   * @param {string} id
   * @returns {string}
   */
  function val(id) {
    const el = document.getElementById(id);
    return el && typeof el.value === 'string' ? el.value.trim() : '';
  }

  /**
   * Run one Operator write and report its outcome, then refresh.
   * @param {string} url
   * @param {string} method
   * @param {object} body
   * @param {string} doneText - What to say on success
   * @returns {Promise<void>}
   */
  async function write(url, method, body, doneText) {
    let notice = null;
    let error = null;
    try {
      const res = await readJson(url, { method, headers: await operatorHeaders(), body: JSON.stringify(body) });
      if (!res.ok) throw new Error(errorText(res));
      notice = doneText;
    } catch (err) {
      error = err && err.message ? err.message : String(err);
    }
    // Re-read first, then say what the write did: a refresh that fails has
    // its own words, and must not erase what the server said about the write.
    await refresh();
    if (error) state.error = error;
    state.notice = error ? null : notice;
    render();
  }

  /**
   * Handle a click on one of the panel's controls.
   * @param {MouseEvent} event
   * @returns {void}
   */
  function onClick(event) {
    const button = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
    if (!button) return;
    const action = button.getAttribute('data-action');
    if (action === 'refresh') { refresh(); return; }
    if (action === 'policy-enable') {
      write(ROUTES.policy, 'PUT', { enabled: true, ratifiedRuleDigest: val('rlPolicyDigest'), ratificationReceipt: val('rlPolicyReceipt') || undefined },
        'Release-lease policy enabled against the ratified digest.');
      return;
    }
    if (action === 'policy-disable') {
      write(ROUTES.policy, 'PUT', { enabled: false }, 'Release-lease policy disabled. No lease may be minted or exercised.');
      return;
    }
    if (action === 'mint') {
      const versions = val('rlMintVersions').split(',').map((v) => v.trim()).filter(Boolean);
      const hours = Number(val('rlMintTtl'));
      write(ROUTES.leases, 'POST', {
        approverProjectName: val('rlMintApprover'),
        allowedVersions: versions,
        maxUses: Number(val('rlMintUses')) || 1,
        ttlMs: Number.isFinite(hours) && hours > 0 ? hours * 3600 * 1000 : undefined,
        note: val('rlMintNote') || undefined
      }, 'Release lease minted.');
      return;
    }
    if (action === 'revoke') {
      const leaseId = button.getAttribute('data-lease-id');
      write(ROUTES.revoke(leaseId), 'POST', { reason: 'revoked from the dashboard' }, `Lease ${leaseId} revoked.`);
      return;
    }
    if (action === 'role-grant') {
      const role = val('rlRoleKind') || 'prr-a';
      write(ROUTES.reviewerRoles, 'POST', { projectName: val('rlRoleProject'), role, note: val('rlRoleNote') || undefined },
        `Reviewer role ${role} granted.`);
      return;
    }
    if (action === 'role-revoke') {
      const projectId = button.getAttribute('data-project-id');
      const role = button.getAttribute('data-role');
      write(ROUTES.revokeReviewer(projectId), 'POST', { reason: 'revoked from the dashboard' }, `Reviewer role ${role} revoked.`);
    }
  }

  /**
   * Open or close the panel, starting and stopping its timers with it.
   * @param {boolean} open
   * @returns {void}
   */
  function setOpen(open) {
    const panel = document.getElementById(PANEL_ID);
    const toggle = document.getElementById(TOGGLE_ID);
    if (!panel || !toggle) return;
    state.open = open;
    panel.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (state.refreshTimer) { clearInterval(state.refreshTimer); state.refreshTimer = null; }
    if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
    if (open) {
      refresh();
      state.refreshTimer = setInterval(refresh, REFRESH_MS);
      state.tickTimer = setInterval(tick, TICK_MS);
    }
  }

  /**
   * Mount the toggle and the panel beside the Recovery ones. A no-op where
   * either anchor is missing or the panel already exists.
   * @returns {boolean} Whether the panel was mounted by this call
   */
  function mount() {
    const anchorToggle = document.getElementById(ANCHOR_TOGGLE_ID);
    const anchorPanel = document.getElementById(ANCHOR_PANEL_ID);
    if (!anchorToggle || !anchorPanel || document.getElementById(PANEL_ID)) return false;
    injectStyles();
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'dash-action';
    toggle.id = TOGGLE_ID;
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', PANEL_ID);
    toggle.title = 'Release Leases — Operator-minted scoped leases that let a named project approve a patch release cut (#3831)';
    toggle.textContent = 'Leases';
    anchorToggle.insertAdjacentElement('afterend', toggle);
    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'release-leases-panel';
    panel.setAttribute('aria-label', 'Release leases');
    anchorPanel.insertAdjacentElement('afterend', panel);
    toggle.addEventListener('click', () => setOpen(!state.open));
    panel.addEventListener('click', onClick);
    render();
    return true;
  }

  /** The small surface a test or another script may drive. */
  global.tcReleaseLeasesPanel = Object.freeze({ mount, refresh, render, setOpen, formatCountdown, _state: state });

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
    else mount();
  }
})(typeof window !== 'undefined' ? window : globalThis);
