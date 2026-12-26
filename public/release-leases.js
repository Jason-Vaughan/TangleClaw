'use strict';
/* ── TangleClaw — the Release Leases panel (#3831, v6.8.20 W1-E) ── */
/* The signed-in Operator's view of the Rule #541 (replaces #292)            */
/* release-lease policy gate, every Operator-minted Release Lease (trusted    */
/* base version, allowed patch versions, remaining uses, UTC expiry           */
/* countdown, exercised audit trail) and the one-click Revoke Lease control.  */
/*                                                                            */
/* Self-contained: loaded as a plain script after api-helper.js on            */
/* index.html, it injects its own header button next to the Recovery toggle, */
/* its own panel after the Recovery panel, and its own styles. It edits no    */
/* other page script and no stylesheet. Where the anchors it mounts beside    */
/* are absent (session.html), it does nothing at all.                         */
/*                                                                            */
/* It calls the release-lease routes, /api/projects, /api/coordinator-roles   */
/* (for the seat dropdowns) and /api/auth/me, and no others. Every write is   */
/* refused server-side unless the caller is a signed-in Operator; the panel   */
/* adds nothing to that — on a refusal it shows the server's words.           */
/*                                                                            */
/* #4036: the forms are built ONCE and never rebuilt. A refresh — the 30 s    */
/* poll or the re-read after a write — repaints only the read-only parts      */
/* (status, readiness, the roles and leases tables, the dropdowns' options),  */
/* so what the Operator is typing, has selected or has focused is never       */
/* wiped; a form is cleared only after its own write succeeds.                */

(function (global) {
  const TOGGLE_ID = 'releaseLeasesToggle';
  const PANEL_ID = 'releaseLeasesPanel';
  const ANCHOR_TOGGLE_ID = 'fleetRecoveryToggle';
  const ANCHOR_PANEL_ID = 'fleetRecoveryPanel';
  const STYLE_ID = 'releaseLeasesStyles';
  const REFRESH_MS = 30000;
  const TICK_MS = 1000;
  const TOAST_OK_MS = 3500;
  const TOAST_WARN_MS = 7000;
  const RULE_LABEL = 'Rule #541 (replaces #292)';

  const ROUTES = Object.freeze({
    me: '/api/auth/me',
    policy: '/api/release-leases/policy',
    leases: '/api/release-leases',
    revoke: (leaseId) => `/api/release-leases/${encodeURIComponent(String(leaseId))}/revoke`,
    reviewerRoles: '/api/release-leases/reviewer-roles',
    revokeReviewer: (projectId) => `/api/release-leases/reviewer-roles/${encodeURIComponent(String(projectId))}/revoke`,
    projects: '/api/projects',
    coordinatorRoles: '/api/coordinator-roles'
  });

  /**
   * HTML-escape a value for the read-only containers.
   * @param {*} value
   * @returns {string}
   */
  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  const state = {
    open: false,
    loading: false,
    policy: null,
    active: false,
    trustedBase: null,
    leases: [],
    reviewerRoles: { grants: [], readiness: { ready: false, prrA: null, prrB: null } },
    seats: [],
    coordinatorRoles: [],
    seatsError: null,
    coordinatorsError: null,
    notice: null,
    error: null,
    pending: null,
    refreshTimer: null,
    tickTimer: null
  };

  /**
   * The idempotency key one Mint click carries (#4048): the server returns
   * the same lease for a replay of it instead of minting a twin.
   * @returns {string}
   */
  function newRequestId() {
    try {
      if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID();
    } catch { /* fall through */ }
    return `mint-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  /** The form controls and read-only containers, built once by buildSkeleton(). */
  const ui = {};

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    // Red, orange and grey come from the page's theme. The themes have no green for
    // "ok", so the panel has one, darker in the light theme (#4088).
    style.textContent = `
      .release-leases-panel { --rl-ok: #3fb950; max-height: 0; overflow: hidden; transition: max-height 0.3s ease, padding 0.3s ease; padding: 0 16px; }
      [data-theme="light"] .release-leases-panel { --rl-ok: #1a7431; }
      .release-leases-panel.open { max-height: 80vh; padding-top: 4px; padding-bottom: 12px; overflow-y: auto; }
      .release-leases-panel h3 { font-size: 14px; margin: 8px 0 4px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .release-leases-panel .rl-card { border: 1px solid var(--border, #333); border-radius: 8px; padding: 10px 12px; margin: 8px 0; background: var(--card-bg, #111); }
      .release-leases-panel .rl-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 6px 0; }
      .release-leases-panel .rl-row label { display: flex; flex-direction: column; gap: 2px; font-size: 12px; min-width: 140px; flex: 1 1 140px; }
      .release-leases-panel input, .release-leases-panel textarea, .release-leases-panel select { font: inherit; font-size: 13px; padding: 4px 6px; border-radius: 4px; border: 1px solid var(--border, #333); background: var(--input-bg, transparent); color: inherit; min-height: 44px; }
      .release-leases-panel input::placeholder, .release-leases-panel textarea::placeholder { color: var(--text-muted); opacity: 1; }
      [data-theme="light"] .release-leases-panel .btn-primary:not(:active) { color: var(--rl-ok); border-color: var(--rl-ok); }
      .release-leases-panel select option:disabled { opacity: 0.55; }
      .release-leases-panel .rl-badge { display: inline-block; font-size: 11px; padding: 1px 7px; border-radius: 10px; border: 1px solid currentColor; }
      .release-leases-panel .rl-badge.on { color: var(--rl-ok); }
      .release-leases-panel .rl-badge.off { color: var(--warning); }
      .release-leases-panel .rl-badge.active { color: var(--rl-ok); }
      .release-leases-panel .rl-badge.revoked, .release-leases-panel .rl-badge.expired, .release-leases-panel .rl-badge.exhausted { color: var(--text-muted); }
      .release-leases-panel .rl-table-wrap { overflow-x: auto; }
      .release-leases-panel table { border-collapse: collapse; font-size: 12px; min-width: 640px; width: 100%; }
      .release-leases-panel th, .release-leases-panel td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--border, #333); vertical-align: top; }
      .release-leases-panel code { font-size: 11px; word-break: break-all; }
      .release-leases-panel .rl-notice { font-size: 12px; margin: 6px 0; }
      .release-leases-panel .rl-notice.error { color: var(--danger); }
      .release-leases-panel .rl-notice.ok { color: var(--rl-ok); }
      .release-leases-panel .rl-notice:empty { display: none; }
      .release-leases-panel .rl-audit { margin: 4px 0 0 0; padding-left: 16px; font-size: 11px; }
      .release-leases-panel .rl-hint { font-size: 11px; opacity: 0.75; }
      .release-leases-panel button:disabled { opacity: 0.45; cursor: not-allowed; }
      .release-leases-panel button.is-busy { opacity: 0.8; cursor: progress; }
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
   * The headers an Operator write carries: JSON, plus the open-install token
   * where the install is open (the route decides what that is worth).
   * @returns {Promise<object>}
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
   * The server's words for a refused request, code first, recovery last.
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
   * "Xd Yh Zm left (until <UTC>)" for a lease's expiry.
   * @param {string} expiresAt - ISO timestamp
   * @param {number} [nowMs]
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
   * The versions a Mint form will send (#4036 addendum): comma- or
   * space-separated tokens, trimmed, a bare `X.Y.Z` given its `v` (the
   * Operator types `6.8.23`; the server wants `v6.8.23`), duplicates dropped,
   * and anything else left exactly as typed so the server's strict
   * validation still has the last word.
   * @param {string} raw
   * @returns {string[]}
   */
  function normalizeVersionTokens(raw) {
    const seen = new Set();
    const out = [];
    for (const piece of String(raw === undefined || raw === null ? '' : raw).split(/[,\s]+/)) {
      const t = piece.trim();
      if (!t) continue;
      const v = /^\d+\.\d+\.\d+$/.test(t) ? `v${t}` : t;
      if (!seen.has(v)) { seen.add(v); out.push(v); }
    }
    return out;
  }

  /**
   * A toast on the dashboard, when the page has one (`showToast` lives in
   * ui.js); the inline notice says the same thing and stays.
   * @param {string} text
   * @param {'ok'|'warn'} kind
   * @returns {void}
   */
  function toast(text, kind) {
    if (typeof global.showToast !== 'function') return;
    try { global.showToast(text, kind, kind === 'ok' ? TOAST_OK_MS : TOAST_WARN_MS); } catch { /* a toast is a courtesy */ }
  }

  /**
   * Re-read everything the panel shows. Never touches the forms: paint()
   * repaints the read-only containers and the dropdowns' options only.
   * The seat list and coordinator roles feed the dropdowns; a failure there
   * is said beside the dropdowns and does not fail the panel.
   * @returns {Promise<void>}
   */
  async function refresh() {
    state.loading = true;
    paint();
    try {
      const [policy, leases, roles, projects, coordinators] = await Promise.all([
        readJson(ROUTES.policy), readJson(ROUTES.leases), readJson(ROUTES.reviewerRoles),
        readJson(ROUTES.projects).catch((err) => ({ ok: false, status: 0, data: { error: String(err && err.message || err) } })),
        readJson(ROUTES.coordinatorRoles).catch((err) => ({ ok: false, status: 0, data: { error: String(err && err.message || err) } }))
      ]);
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
      if (projects.ok && projects.data && Array.isArray(projects.data.projects)) {
        state.seats = projects.data.projects;
        state.seatsError = null;
      } else {
        state.seatsError = `Seat list unavailable: ${errorText(projects)}`;
      }
      if (coordinators.ok && coordinators.data && Array.isArray(coordinators.data.roles)) {
        state.coordinatorRoles = coordinators.data.roles;
        state.coordinatorsError = null;
      } else {
        state.coordinatorsError = `Coordinator roles unavailable: ${errorText(coordinators)} — an Architect's seat may not be greyed, but the server still refuses it.`;
      }
      state.error = null;
    } catch (err) {
      state.error = err && err.message ? err.message : String(err);
    } finally {
      state.loading = false;
      paint();
    }
  }

  // ── Seats (the fleet's lanes) and who holds which role ──────────────────

  /**
   * The longest dash-separated prefix every name shares (`TC-Lane` for
   * `TC-Lane-PM` and `TC-Lane-PRR-A`).
   * @param {string[]} names
   * @returns {string}
   */
  function commonDashPrefix(names) {
    const parts = names.map((n) => String(n).split('-'));
    const out = [];
    for (let i = 0; i < parts[0].length; i++) {
      const seg = parts[0][i];
      if (!parts.every((p) => p[i] === seg)) break;
      out.push(seg);
    }
    return out.join('-');
  }

  /**
   * Each seat's fleet name, by the rule the Fleet View's sidebar uses when
   * it synthesizes fleets from project names (`synthesizeTreeFromProjects`
   * in v6-shell.js): seats whose names share the segment before the first
   * `-` form a fleet when there are at least two of them, named by their
   * longest common dash prefix (`TC-Lane` for `TC-Lane-PM`, `TC-Lane-A`,
   * `TC-Lane-PRR-A`). A name nobody shares a head with belongs to no fleet.
   * @param {Array<{name: string}>} seats
   * @returns {Map<string, string>} seat name → fleet name
   */
  function fleetOf(seats) {
    const byHead = new Map();
    for (const s of seats) {
      const name = String(s.name);
      const head = name.includes('-') ? name.split('-')[0] : null;
      if (!head) continue;
      if (!byHead.has(head)) byHead.set(head, []);
      byHead.get(head).push(name);
    }
    const out = new Map();
    for (const names of byHead.values()) {
      if (names.length < 2) continue;
      const prefix = commonDashPrefix(names) || names[0].split('-')[0];
      for (const name of names) out.set(name, prefix);
    }
    return out;
  }

  /**
   * Every seat's roles, from the records the panel already holds: the active
   * reviewer grant (prr-a / prr-b) and the active coordinator role.
   * @returns {Map<string, {reviewer: (string|null), coordinator: (string|null)}>}
   */
  function rolesBySeat() {
    const map = new Map();
    const at = (id) => {
      const key = String(id);
      if (!map.has(key)) map.set(key, { reviewer: null, coordinator: null });
      return map.get(key);
    };
    for (const g of state.reviewerRoles.grants || []) {
      if (g && g.projectId != null && (g.status === undefined || g.status === 'active') && !g.revokedAt) at(g.projectId).reviewer = g.role || null;
    }
    const r = state.reviewerRoles.readiness || {};
    if (r.prrA && r.prrA.projectId != null) at(r.prrA.projectId).reviewer = 'prr-a';
    if (r.prrB && r.prrB.projectId != null) at(r.prrB.projectId).reviewer = 'prr-b';
    for (const c of state.coordinatorRoles || []) {
      if (c && c.projectId != null && c.status === 'active') at(c.projectId).coordinator = c.role || null;
    }
    return map;
  }

  /**
   * The dropdown entries for one form, from the live seat list (#4036): one
   * per seat that is not archived, grouped by fleet, named exactly as the
   * database names it, with its roles beside it and the seats a write would
   * be refused for disabled with the reason.
   * - `role`: a seat with an active Architect coordinator role, or one that
   *   holds the OTHER PRR role, cannot be granted (RELEASE_REVIEWER_ROLE_EXCLUSIVE /
   *   _CONFLICT); the seat that already holds the chosen role is marked.
   * - `approver`: a PRR reviewer or an Architect cannot approve its own gate.
   * @param {'role'|'approver'} kind
   * @param {string} [role] - For `role`: the role being granted
   * @returns {Array<{value: string, label: string, group: (string|null), disabled: boolean, title: string}>}
   */
  function seatOptions(kind, role) {
    const seats = (state.seats || []).filter((p) => p && p.id != null && p.name && !p.archived);
    const fleets = fleetOf(seats);
    const roles = rolesBySeat();
    const out = seats.map((s) => {
      const held = roles.get(String(s.id)) || { reviewer: null, coordinator: null };
      const fleet = fleets.get(String(s.name)) || null;
      const tags = [];
      let disabled = false;
      let why = '';
      // The server names the PM role `project-manager`; older rows and tests say `pm`. Both read PM.
      if (held.coordinator) tags.push(held.coordinator === 'architect' ? 'Architect' : (held.coordinator === 'pm' || held.coordinator === 'project-manager') ? 'PM' : held.coordinator);
      if (held.reviewer) tags.push(held.reviewer.toUpperCase());
      if (kind === 'role') {
        if (held.coordinator === 'architect') { disabled = true; why = 'an Architect may not also be a PRR reviewer'; }
        else if (held.reviewer && role && held.reviewer !== role) { disabled = true; why = `holds ${held.reviewer}; revoke it first`; }
        else if (held.reviewer && role && held.reviewer === role) { why = `already holds ${role}`; }
      } else if (kind === 'approver') {
        if (held.coordinator === 'architect') { disabled = true; why = 'an Architect may not approve its own gate'; }
        else if (held.reviewer) { disabled = true; why = `a ${held.reviewer.toUpperCase()} reviewer may not approve its own gate`; }
      }
      const suffix = tags.length ? ` (${tags.join(', ')}${disabled ? ' — ineligible' : ''})` : '';
      return {
        value: String(s.id),
        label: `${s.name}${suffix}`,
        group: fleet ? `${fleet} Fleet` : null,
        disabled,
        title: [fleet ? `Fleet ${fleet}` : 'No fleet', `seat ${s.name}`, why].filter(Boolean).join(' · ')
      };
    });
    // Fleets first (ICU collation would put the no-fleet marker before letters), then by fleet, then by seat.
    out.sort((a, b) => ((a.group ? 0 : 1) - (b.group ? 0 : 1)) || (a.group || '').localeCompare(b.group || '') || a.label.localeCompare(b.label));
    return out;
  }

  /**
   * Empty a node, on a real DOM or a double without removeChild.
   * @param {object} node
   * @returns {void}
   */
  function clearChildren(node) {
    while (node.firstChild && typeof node.removeChild === 'function') node.removeChild(node.firstChild);
    if (Array.isArray(node.childNodes) && node.childNodes.length) node.childNodes.length = 0;
  }

  /**
   * One line per option a dropdown would show, in order, with everything
   * the Operator can see or that decides eligibility: group, value, label,
   * disabled, title. Two equal lists would render the same `<option>`s.
   * @param {Array<{value: string, label: string, group: (string|null), disabled: boolean, title: string}>} options
   * @param {string} placeholderText - The first, empty-valued option's text.
   * @returns {string}
   */
  function optionsSignature(options, placeholderText) {
    const rows = [`\u0000|${placeholderText}|0|`];
    for (const o of options) rows.push(`${o.group || ''}\u0000${o.value}|${o.label}|${o.disabled ? 1 : 0}|${o.title || ''}`);
    return rows.join('\n');
  }

  /**
   * The same signature read back from what a dropdown holds right now, so a
   * refresh can tell an unchanged list from a changed one before touching
   * the DOM. Only element children count (optgroups and options).
   * @param {HTMLSelectElement} select
   * @returns {string}
   */
  function selectSignature(select) {
    const rows = [];
    const optionRow = (opt, group) => {
      const title = typeof opt.getAttribute === 'function' ? (opt.getAttribute('title') || opt.title || '') : (opt.title || '');
      rows.push(`${group}\u0000${opt.value}|${opt.textContent}|${opt.disabled ? 1 : 0}|${title}`);
    };
    let first = true;
    for (const child of select.childNodes || []) {
      if (!child || !child.tagName) continue;
      if (String(child.tagName).toUpperCase() === 'OPTGROUP') {
        const label = (typeof child.getAttribute === 'function' && child.getAttribute('label')) || child.label || '';
        for (const opt of child.childNodes || []) if (opt && opt.tagName) optionRow(opt, label);
      } else if (first) {
        first = false;
        rows.push(`\u0000|${child.textContent}|0|`);
      } else {
        optionRow(child, '');
      }
    }
    return rows.join('\n');
  }

  /**
   * Rebuild a dropdown's options in place, keeping the Operator's selection
   * when that seat is still offered and still eligible. The `<select>` node
   * itself is never replaced, so focus and the selection survive a refresh.
   * When the list it would build is the one already shown, nothing is
   * touched at all: the periodic refresh repaints every 30 s, and rebuilding
   * identical options makes macOS Chrome close and redraw a native dropdown
   * the Operator has open (#4151).
   * @param {HTMLSelectElement} select
   * @param {Array<{value: string, label: string, group: (string|null), disabled: boolean, title: string}>} options
   * @param {string} placeholder
   * @returns {boolean} Whether the options were rebuilt.
   */
  function fillSelect(select, options, placeholder) {
    if (!select) return false;
    const placeholderText = options.length ? placeholder : (state.seatsError || 'No seats to choose from');
    const previous = select.value || '';
    const keep = options.find((o) => o.value === previous && !o.disabled);
    if (selectSignature(select) === optionsSignature(options, placeholderText)) {
      // Same list: the options stay as they are. A pick the list does not
      // offer as eligible still falls back to none, a value write only.
      if (!keep && previous) select.value = '';
      return false;
    }
    const doc = select.ownerDocument || document;
    clearChildren(select);
    const first = doc.createElement('option');
    first.value = '';
    first.textContent = placeholderText;
    select.appendChild(first);
    const groups = new Map();
    for (const o of options) {
      let parent = select;
      if (o.group) {
        if (!groups.has(o.group)) {
          const og = doc.createElement('optgroup');
          og.label = o.group;
          og.setAttribute('label', o.group);
          select.appendChild(og);
          groups.set(o.group, og);
        }
        parent = groups.get(o.group);
      }
      const opt = doc.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      opt.title = o.title;
      opt.setAttribute('title', o.title);
      if (o.disabled) { opt.disabled = true; opt.setAttribute('disabled', ''); }
      parent.appendChild(opt);
    }
    select.value = keep ? previous : '';
    return true;
  }

  // ── Read-only containers ────────────────────────────────────────────────

  function policyStatusHtml() {
    const p = state.policy || {};
    const base = state.trustedBase && state.trustedBase.version
      ? `<code>${esc(state.trustedBase.version)}</code> (root version.json)`
      : `<span class="rl-badge off">unavailable${state.trustedBase && state.trustedBase.error ? `: ${esc(state.trustedBase.error)}` : ''}</span>`;
    return `
        <div class="rl-row">
          <strong>${esc(RULE_LABEL)} policy gate</strong>
          <span class="rl-badge ${state.active ? 'on' : 'off'}">${state.active ? 'ENABLED' : 'DISABLED (fail-closed)'}</span>
          <span>Trusted base: ${base}</span>
        </div>
        <div class="rl-row" style="font-size:12px;">
          <span>Ratified digest: <code>${esc(p.ratifiedRuleDigest || '—')}</code></span>
          <span>Receipt: ${esc(p.ratificationReceipt || '—')}</span>
          <span>Enabled by: ${esc(p.enabledBy || '—')}${p.enabledAt ? ` at ${esc(p.enabledAt)}` : ''}</span>
        </div>`;
  }

  /**
   * What to call a reviewer grant's holder. A deleted project has no name
   * left, only the id its grant still carries.
   * @param {{projectId: number, projectName: (string|null)}} grant
   * @returns {string} Plain text; the caller escapes it
   */
  function holderName(grant) {
    return grant.projectName || `Project ${grant.projectId}`;
  }

  /**
   * Why a granted reviewer role no longer counts and what to do about it
   * (#3903). The server's `verified` says whether it counts, and `problem` says
   * why not. A reason this page doesn't know is shown as the server sent it,
   * never dropped: an open tab can be older than the server.
   * @param {string} role - `prr-a` or `prr-b`
   * @param {object|null} grant - The role's holder in the readiness answer
   * @returns {string} Markup, or '' for an ungranted role and one that counts
   */
  function grantProblemHtml(role, grant) {
    if (!grant || grant.verified !== false) return '';
    const who = `<code>${esc(holderName(grant))}</code>`;
    if (grant.problem === 'architect-role') return `${who} is also an Architect. End one of the two roles.`;
    if (grant.problem === 'project-missing') return `${who} no longer exists. Revoke its role, then grant it to another seat.`;
    if (grant.problem === 'project-archived') return `${who} is archived. Unarchive it, or revoke its role and grant it to another seat.`;
    const reason = grant.problem && grant.problem !== 'role-mismatch' ? ` (${esc(grant.problem)})` : '';
    return `${who} no longer counts as ${esc(role)}${reason}. Revoke the role and grant it again.`;
  }

  /**
   * The policy-enable precondition (#3848): both PRR roles granted, to holders
   * that still count. Said before the Enable button, so an Operator never
   * enables a gate whose receipt legs nobody can yet sign. "Grant both" is
   * said only while a role has no holder; a holder that stopped counting gets
   * its own reason and fix instead (#3903).
   * @returns {string}
   */
  function readinessHtml() {
    const r = state.reviewerRoles.readiness || {};
    const slot = (label, role, grant) => {
      if (!grant) return `<span>${label} <span class="rl-badge off">ungranted</span></span>`;
      const problem = grantProblemHtml(role, grant);
      return `<span>${label}${problem ? `: ${problem}` : ` <code>${esc(holderName(grant))}</code>`}</span>`;
    };
    const todo = r.prrA && r.prrB ? 'fix this' : 'grant both PRR roles';
    return `
      <div class="rl-row rl-notice ${r.ready ? 'ok' : 'error'}" data-rl="readiness" role="status" style="margin:4px 0;">
        <span>${r.ready ? 'Precondition met:' : `Precondition NOT met — ${todo} before enabling the policy:`}</span>
        ${slot('PRR-A', 'prr-a', r.prrA)}
        ${slot('PRR-B', 'prr-b', r.prrB)}
      </div>`;
  }

  /**
   * The reviewer-role table (#3848): which seat holds PRR-A and PRR-B by the
   * Operator's grant, and a 1-click revoke per holder. A holder that stopped
   * counting is marked beside its Revoke button (#3903). A seat's name never
   * confers a role; only these grants and an Architect coordinator role do,
   * and never both on one seat.
   * @returns {string}
   */
  function rolesTableHtml() {
    const r = state.reviewerRoles.readiness || {};
    const row = (role, g) => `
      <tr data-reviewer-role="${esc(role)}">
        <td><code>${esc(role)}</code></td>
        <td>${g ? esc(holderName(g)) : '<span class="rl-badge off">ungranted</span>'}</td>
        <td>${g ? `${esc(g.createdByActor || g.createdBy)} at ${esc(g.createdAt)}${g.note ? ` — ${esc(g.note)}` : ''}` : '—'}</td>
        <td>${g ? `<button type="button" class="btn" data-action="role-revoke" data-project-id="${esc(g.projectId)}" data-role="${esc(role)}"${state.pending ? ' disabled' : ''}>${state.pending === `role-revoke:${g.projectId}` ? 'Revoking…' : `Revoke ${esc(role)}`}</button>${grantProblemHtml(role, g) ? ' <span class="rl-badge off">no longer counts</span>' : ''}` : ''}</td>
      </tr>`;
    return `
        <div class="rl-table-wrap"><table aria-label="Release reviewer roles">
          <thead><tr><th>Role</th><th>Seat (lane)</th><th>Granted</th><th></th></tr></thead>
          <tbody>${row('prr-a', r.prrA)}${row('prr-b', r.prrB)}</tbody>
        </table></div>`;
  }

  /**
   * One lease's exercise audit trail as a list, or a quiet "none".
   * @param {object} lease
   * @returns {string}
   */
  function auditHtml(lease) {
    const items = Array.isArray(lease.exercises) ? lease.exercises : [];
    if (items.length === 0) return '<div style="font-size:11px;opacity:.7;">no exercises yet</div>';
    // The fields `_rowToExercise` (lib/release-leases.js) exposes, and only
    // those: an earlier cut read `exercisedByActor || exercisedBy`, which no
    // row carries, and rendered "by undefined" (PRR-B R1 on #4036).
    return `<ul class="rl-audit">${items.map((x) => `<li>${esc(x.recordedAt)} — <code>${esc(x.version)}</code> PR #${esc(x.prNumber)} head <code>${esc(String(x.headSha).slice(0, 12))}</code> tree <code>${esc(String(x.treeSha).slice(0, 12))}</code> by project ${esc(x.callerProjectId)} for decision <code>${esc(x.decisionId)}</code> (receipts ${esc(x.receiptIds.prrA)}, ${esc(x.receiptIds.prrB)}, ${esc(x.receiptIds.architect)})</li>`).join('')}</ul>`;
  }

  /**
   * What the Mint form gets from an earlier lease (#4254). The form is a fresh
   * mint, so the versions are judged against the trusted base as it is NOW, not
   * the one the old lease was minted on: only forward patches of it stay in.
   * Whatever could not be carried over is said in `remarks`, never dropped
   * silently, and its field is left for the Operator.
   * @param {object} lease - A row of the leases route
   * @returns {{approver: string, versions: string[], uses: string, ttl: string, remarks: string[]}}
   */
  function renewalFields(lease) {
    const remarks = [];
    const seat = seatOptions('approver').find((o) => o.value === String(lease.approverProjectId));
    const seatName = lease.approverProjectName || `Project ${lease.approverProjectId}`;
    if (!seat && state.seatsError) remarks.push('The seat list cannot be read, so no approver was filled in.');
    else if (!seat) remarks.push(`${seatName} is not in the seat list any more: choose an approver seat.`);
    else if (seat.disabled) remarks.push(`${seatName} cannot approve now (${seat.title.split(' · ').pop()}): choose another approver seat.`);

    const parse = (v) => { const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v)); return m ? m.slice(1).map(Number) : null; };
    const old = Array.isArray(lease.allowedVersions) ? lease.allowedVersions : [];
    const baseText = state.trustedBase && state.trustedBase.version;
    const base = parse(baseText);
    let versions = [];
    if (!base) {
      remarks.push('The trusted base cannot be read, so no version was filled in.');
    } else {
      const ahead = (v) => { const p = parse(v); return Boolean(p) && p[0] === base[0] && p[1] === base[1] && p[2] > base[2]; };
      versions = old.filter(ahead);
      const left = old.filter((v) => !ahead(v));
      if (left.length) remarks.push(`Left out, not a forward patch of the trusted base ${baseText}: ${left.join(', ')}.`);
      if (!versions.length) remarks.push('No version is left: type the ones this lease should allow.');
    }

    const hours = Math.round((Date.parse(lease.expiresAt) - Date.parse(lease.createdAt)) / 3600000);
    const ttl = hours > 0 ? Math.min(hours, 720) : 24;
    if (!(hours > 0)) remarks.push('How long the old lease ran cannot be read, so the TTL is the usual 24 hours.');
    return { approver: seat && !seat.disabled ? seat.value : '', versions, uses: String(lease.maxUses || 1), ttl: String(ttl), remarks };
  }

  /**
   * Fill the Mint form from an earlier lease and take the Operator there. It
   * sends nothing: the Operator checks the form and presses Mint, which makes a
   * new lease with its own request id. The old lease is not touched.
   * @param {string} leaseId
   * @returns {void}
   */
  function renew(leaseId) {
    const lease = state.leases.find((l) => l.leaseId === leaseId);
    if (!lease || state.pending) return;
    const f = renewalFields(lease);
    ui.mintApprover.value = f.approver;
    ui.mintVersions.value = f.versions.join(', ');
    ui.mintUses.value = f.uses;
    ui.mintTtl.value = f.ttl;
    ui.renewHint.textContent = [`Filled in from lease ${leaseId}. Nothing has been sent: check the form, then press Mint lease.`, ...f.remarks].join(' ');
    paintVersionsHint();
    // The card, not a field: focusing a field would open a phone's keyboard over it.
    if (typeof ui.mintCard.focus === 'function') ui.mintCard.focus();
  }

  /**
   * The leases table. Renew has a column of its own, on every row: a lease that
   * is used up, expired or revoked is the usual one to renew.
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
        <td>${l.state === 'active' ? `<button type="button" class="btn" data-action="revoke" data-lease-id="${esc(l.leaseId)}"${state.pending ? ' disabled' : ''}>${state.pending === `revoke:${l.leaseId}` ? 'Revoking…' : 'Revoke lease'}</button>` : esc(l.revokedAt ? `revoked ${l.revokedAt}${l.revokeReason ? ` — ${l.revokeReason}` : ''}` : '—')}</td>
        <td><button type="button" class="btn" data-action="renew" data-lease-id="${esc(l.leaseId)}" aria-label="Renew lease ${esc(l.leaseId)}" title="Fill the Mint form from this lease; nothing is sent"${state.pending ? ' disabled' : ''}>Renew</button></td>
      </tr>
      <tr><td colspan="8">${auditHtml(l)}</td></tr>`).join('');
    return `
      <div class="rl-table-wrap"><table aria-label="Release leases">
        <thead><tr><th>Lease</th><th>Approver seat</th><th>Base</th><th>Allowed versions</th><th>Uses</th><th>Expiry (UTC)</th><th></th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  // ── The skeleton: built once, forms included ────────────────────────────

  /**
   * Make an element with attributes, text and children.
   * @param {Document} doc
   * @param {string} tag
   * @param {object} [attrs] - Attributes; `text` sets textContent, `className` the class.
   * @param {Array<Node>} [children]
   * @returns {HTMLElement}
   */
  function make(doc, tag, attrs, children) {
    const node = doc.createElement(tag);
    const a = attrs || {};
    for (const [key, value] of Object.entries(a)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'text') node.textContent = String(value);
      else if (key === 'className') node.className = String(value);
      else if (key === 'html') node.innerHTML = String(value);
      else {
        node.setAttribute(key, value === true ? '' : String(value));
        if (key === 'id' || key === 'type' || key === 'value' || key === 'placeholder' || key === 'min' || key === 'max' || key === 'title') {
          try { node[key] = value === true ? '' : String(value); } catch { /* read-only on some doubles */ }
        }
      }
    }
    for (const child of children || []) if (child) node.appendChild(child);
    return node;
  }

  /**
   * A labelled control in a form row.
   * @param {Document} doc
   * @param {string} text
   * @param {HTMLElement} control
   * @returns {HTMLElement}
   */
  function labelled(doc, text, control) {
    return make(doc, 'label', { text }, [control]);
  }

  /**
   * Build the panel's structure once: headings, the read-only containers, and
   * the three forms. Nothing here is rebuilt by a refresh.
   * @param {HTMLElement} panel
   * @returns {void}
   */
  function buildSkeleton(panel) {
    const doc = panel.ownerDocument || document;
    ui.refreshBtn = make(doc, 'button', { type: 'button', className: 'btn', 'data-action': 'refresh', text: 'Refresh' });
    ui.title = make(doc, 'h3', {}, [
      make(doc, 'span', { text: 'Release Leases ' }),
      make(doc, 'span', { style: 'font-weight:normal;font-size:12px;', text: '(#3831 — Operator-minted, scoped, fail-closed)' }),
      ui.refreshBtn
    ]);
    ui.notice = make(doc, 'div', { className: 'rl-notice', role: 'status', 'aria-live': 'polite', 'data-rl': 'notice' });

    // Policy card: status + readiness (repainted), then the enable/disable form.
    ui.policyStatus = make(doc, 'div', { 'data-rl': 'policy-status' });
    ui.readiness = make(doc, 'div', { 'data-rl': 'readiness-wrap' });
    ui.policyDigest = make(doc, 'input', { type: 'text', id: 'rlPolicyDigest', placeholder: 'sha256 of the ratified amendment', autocomplete: 'off' });
    ui.policyReceipt = make(doc, 'input', { type: 'text', id: 'rlPolicyReceipt', placeholder: 'where the Operator recorded ratification', autocomplete: 'off' });
    ui.policyEnable = make(doc, 'button', { type: 'button', className: 'btn btn-primary', 'data-action': 'policy-enable', text: 'Enable policy' });
    ui.policyDisable = make(doc, 'button', { type: 'button', className: 'btn', 'data-action': 'policy-disable', text: 'Disable policy' });
    ui.policyCard = make(doc, 'div', { className: 'rl-card', 'data-rl': 'policy' }, [
      ui.policyStatus,
      ui.readiness,
      make(doc, 'div', { className: 'rl-row' }, [
        labelled(doc, `Ratified ${RULE_LABEL} digest (hex)`, ui.policyDigest),
        labelled(doc, 'Ratification receipt (optional)', ui.policyReceipt),
        ui.policyEnable,
        ui.policyDisable
      ])
    ]);

    // Reviewer roles card: the table (repainted), then the grant form.
    ui.rolesTable = make(doc, 'div', { 'data-rl': 'roles-table' });
    ui.roleSeat = make(doc, 'select', { id: 'rlRoleProject', 'aria-label': 'Seat (lane) to grant the role to' });
    ui.roleKind = make(doc, 'select', { id: 'rlRoleKind' }, [
      make(doc, 'option', { value: 'prr-a', text: 'prr-a' }),
      make(doc, 'option', { value: 'prr-b', text: 'prr-b' })
    ]);
    ui.roleNote = make(doc, 'input', { type: 'text', id: 'rlRoleNote', placeholder: 'why this seat reviews', autocomplete: 'off' });
    ui.roleGrant = make(doc, 'button', { type: 'button', className: 'btn btn-primary', 'data-action': 'role-grant', text: 'Grant role' });
    ui.rolesHint = make(doc, 'div', { className: 'rl-hint', 'data-rl': 'roles-hint' });
    ui.rolesCard = make(doc, 'div', { className: 'rl-card', 'data-rl': 'reviewer-roles' }, [
      make(doc, 'div', { className: 'rl-row' }, [
        make(doc, 'strong', { text: 'Release reviewer roles' }),
        make(doc, 'span', { style: 'font-size:12px;', text: '(#3848 — Operator grants only; a seat\'s name never confers a role; never on an Architect; one role per seat)' })
      ]),
      ui.rolesTable,
      make(doc, 'div', { className: 'rl-row' }, [
        labelled(doc, 'Seat (lane)', ui.roleSeat),
        labelled(doc, 'Role', ui.roleKind),
        labelled(doc, 'Note (optional)', ui.roleNote),
        ui.roleGrant
      ]),
      ui.rolesHint
    ]);

    // Mint card: the form only.
    ui.mintApprover = make(doc, 'select', { id: 'rlMintApprover', 'aria-label': 'Approver seat (lane)' });
    ui.mintVersions = make(doc, 'input', { type: 'text', id: 'rlMintVersions', placeholder: 'v6.8.21, v6.8.22', autocomplete: 'off' });
    ui.mintUses = make(doc, 'input', { type: 'number', id: 'rlMintUses', min: '1', max: '100', value: '1' });
    ui.mintTtl = make(doc, 'input', { type: 'number', id: 'rlMintTtl', min: '1', max: '720', value: '24' });
    ui.mintNote = make(doc, 'input', { type: 'text', id: 'rlMintNote', placeholder: 'why this lease exists', autocomplete: 'off' });
    ui.mintBtn = make(doc, 'button', { type: 'button', className: 'btn btn-primary', 'data-action': 'mint', text: 'Mint lease' });
    ui.mintHint = make(doc, 'div', { className: 'rl-hint', 'data-rl': 'mint-hint' });
    ui.versionsHint = make(doc, 'div', { className: 'rl-hint', 'data-rl': 'versions-preview', 'aria-live': 'polite' });
    ui.renewHint = make(doc, 'div', { className: 'rl-notice', 'data-rl': 'renew-hint', role: 'status', 'aria-live': 'polite' });
    ui.mintCard = make(doc, 'div', { className: 'rl-card', 'data-rl': 'mint', role: 'group', 'aria-label': 'Mint a Release Lease', tabindex: '-1' }, [
      make(doc, 'div', { className: 'rl-row' }, [
        make(doc, 'strong', { text: 'Mint a Release Lease' }),
        make(doc, 'span', { style: 'font-size:12px;', text: '(Operator only; forward patches of the trusted base, same major and minor)' })
      ]),
      ui.renewHint,
      make(doc, 'div', { className: 'rl-row' }, [
        labelled(doc, 'Approver seat (lane)', ui.mintApprover),
        labelled(doc, 'Allowed versions (comma-separated, vX.Y.Z)', ui.mintVersions),
        labelled(doc, 'Max uses', ui.mintUses),
        labelled(doc, 'TTL (hours)', ui.mintTtl),
        labelled(doc, 'Note (optional)', ui.mintNote),
        ui.mintBtn
      ]),
      ui.versionsHint,
      ui.mintHint
    ]);

    ui.leases = make(doc, 'div', { 'data-rl': 'leases' });

    for (const node of [ui.title, ui.notice, ui.policyCard, ui.rolesCard, ui.mintCard, ui.leases]) panel.appendChild(node);
    ui.built = true;
    ui.roleKind.addEventListener('change', () => paintDropdowns());
    ui.mintVersions.addEventListener('input', () => paintVersionsHint());
  }

  /**
   * Say what the Mint form will send for its versions, as it is typed.
   * @returns {void}
   */
  function paintVersionsHint() {
    if (!ui.built) return;
    const raw = val(ui.mintVersions);
    const tokens = normalizeVersionTokens(raw);
    const typed = raw.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
    const added = typed.some((t) => /^\d+\.\d+\.\d+$/.test(t));
    ui.versionsHint.textContent = tokens.length
      ? `Will send: ${tokens.join(', ')}${added ? ' (a bare X.Y.Z gets its v)' : ''}`
      : 'Versions as vX.Y.Z — a bare X.Y.Z gets its v when sent.';
  }

  /**
   * The form controls a write disables while it is in flight.
   * @returns {HTMLElement[]}
   */
  function formControls() {
    return [ui.policyDigest, ui.policyReceipt, ui.policyEnable, ui.policyDisable, ui.roleSeat, ui.roleKind, ui.roleNote, ui.roleGrant,
      ui.mintApprover, ui.mintVersions, ui.mintUses, ui.mintTtl, ui.mintNote, ui.mintBtn].filter(Boolean);
  }

  /**
   * Set or clear `disabled` on a control, without touching it when unchanged.
   * @param {HTMLElement} node
   * @param {boolean} disabled
   * @returns {void}
   */
  function setDisabled(node, disabled) {
    if (!node || Boolean(node.disabled) === disabled) return;
    node.disabled = disabled;
    if (disabled) node.setAttribute('disabled', '');
    else if (typeof node.removeAttribute === 'function') node.removeAttribute('disabled');
  }

  /**
   * Repaint the two seat dropdowns from the live seat list, keeping selections.
   * @returns {void}
   */
  function paintDropdowns() {
    if (!ui.built) return;
    fillSelect(ui.roleSeat, seatOptions('role', ui.roleKind.value || 'prr-a'), 'Choose a seat…');
    fillSelect(ui.mintApprover, seatOptions('approver'), 'Choose the approver seat…');
    const n = seatOptions('approver').length;
    const unread = [state.seatsError, state.coordinatorsError].filter(Boolean).join(' ');
    ui.rolesHint.textContent = unread || (n ? 'Seats come from the live project list, grouped by fleet; a seat the server would refuse is greyed with the reason.' : '');
    ui.mintHint.textContent = unread || (n ? 'A PRR reviewer or an Architect cannot approve its own gate; those seats are greyed.' : '');
  }

  /**
   * Bring the read-only parts of the panel in step with `state`. The forms
   * are left exactly as the Operator has them.
   * @returns {void}
   */
  function paint() {
    if (!ui.built) return;
    ui.refreshBtn.textContent = state.loading ? 'Loading…' : 'Refresh';
    setDisabled(ui.refreshBtn, Boolean(state.loading || state.pending));
    ui.notice.className = `rl-notice${state.error ? ' error' : state.notice ? ' ok' : ''}`;
    ui.notice.setAttribute('role', state.error ? 'alert' : 'status');
    ui.notice.textContent = state.error || state.notice || '';
    ui.policyStatus.innerHTML = policyStatusHtml();
    ui.readiness.innerHTML = readinessHtml();
    ui.rolesTable.innerHTML = rolesTableHtml();
    ui.leases.innerHTML = leasesHtml();
    paintDropdowns();
    paintVersionsHint();
    const busy = Boolean(state.pending);
    for (const node of formControls()) setDisabled(node, busy);
    if (!busy) {
      setDisabled(ui.policyDisable, !(state.policy && state.policy.policyEnabled));
      setDisabled(ui.mintBtn, !state.active);
    }
    const labels = {
      'policy-enable': [ui.policyEnable, 'Enable policy', 'Applying…'],
      'policy-disable': [ui.policyDisable, 'Disable policy', 'Applying…'],
      'role-grant': [ui.roleGrant, 'Grant role', 'Granting…'],
      mint: [ui.mintBtn, 'Mint lease', 'Minting…']
    };
    for (const [action, [node, idle, working]] of Object.entries(labels)) {
      const active = state.pending === action;
      node.textContent = active ? working : idle;
      node.className = node.className.replace(/\s*\bis-busy\b/, '') + (active ? ' is-busy' : '');
      if (active) node.setAttribute('aria-busy', 'true');
      else if (typeof node.removeAttribute === 'function') node.removeAttribute('aria-busy');
    }
  }

  /**
   * Redraw the whole panel from `state`: build the skeleton the first time,
   * repaint the read-only parts every time.
   * @returns {void}
   */
  function render() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    if (!ui.built) buildSkeleton(panel);
    paint();
  }

  /**
   * Every second: the expiry countdowns, in place.
   * @returns {void}
   */
  function tick() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel || typeof panel.querySelectorAll !== 'function') return;
    const now = Date.now();
    panel.querySelectorAll('[data-expires]').forEach((cell) => {
      cell.textContent = formatCountdown(cell.getAttribute('data-expires'), now);
    });
  }

  /**
   * A control's trimmed value.
   * @param {HTMLElement} node
   * @returns {string}
   */
  function val(node) {
    return node && typeof node.value === 'string' ? node.value.trim() : '';
  }

  /**
   * Clear one form after its write succeeded — the only time a form is cleared.
   * @param {string} action
   * @returns {void}
   */
  function clearForm(action) {
    const fields = {
      'policy-enable': [ui.policyDigest, ui.policyReceipt],
      'role-grant': [ui.roleSeat, ui.roleNote],
      mint: [ui.mintApprover, ui.mintVersions, ui.mintNote]
    }[action] || [];
    for (const node of fields) if (node) node.value = '';
    if (action === 'mint') ui.renewHint.textContent = '';
  }

  /**
   * One Operator write: the pressed control shows it is in flight and every
   * form control is disabled until the answer; success clears that form,
   * says so inline and in a toast, and re-reads the panel; a refusal shows
   * the server's words inline and in a toast and leaves the form as typed.
   * @param {string} action - The `data-action` (plus `:id` for a per-row revoke)
   * @param {string} url
   * @param {string} method
   * @param {object} body
   * @param {string} doneText
   * @returns {Promise<void>}
   */
  async function write(action, url, method, body, doneText) {
    if (state.pending) return;
    state.pending = action;
    state.error = null;
    state.notice = null;
    paint();
    let notice = null;
    let error = null;
    try {
      const res = await readJson(url, { method, headers: await operatorHeaders(), body: JSON.stringify(body) });
      if (!res.ok) throw new Error(errorText(res));
      notice = doneText;
    } catch (err) {
      error = err && err.message ? err.message : String(err);
    }
    if (!error) clearForm(action.split(':')[0]);
    state.pending = null;
    // Re-read first, then say what the write did: a refresh that fails has
    // its own words, and must not erase what the server said about the write.
    await refresh();
    if (error) state.error = error;
    state.notice = error ? null : notice;
    paint();
    if (error) toast(error, 'warn');
    else toast(notice, 'ok');
  }

  /**
   * The nearest ancestor-or-self carrying `data-action`.
   * @param {object} target
   * @returns {object|null}
   */
  function actionButton(target) {
    let cur = target;
    while (cur) {
      if (typeof cur.getAttribute === 'function' && cur.getAttribute('data-action')) return cur;
      cur = cur.parentNode || null;
    }
    return null;
  }

  /**
   * Say, inline and in a toast, why a form was not sent.
   * @param {string} text
   * @returns {void}
   */
  function refuseLocally(text) {
    state.error = text;
    state.notice = null;
    paint();
    toast(text, 'warn');
  }

  function onClick(event) {
    const button = actionButton(event && event.target);
    if (!button || button.disabled) return;
    const action = button.getAttribute('data-action');
    if (action === 'refresh') { refresh(); return; }
    if (action === 'policy-enable') {
      write('policy-enable', ROUTES.policy, 'PUT', { enabled: true, ratifiedRuleDigest: val(ui.policyDigest), ratificationReceipt: val(ui.policyReceipt) || undefined },
        'Release-lease policy enabled against the ratified digest.');
      return;
    }
    if (action === 'policy-disable') {
      write('policy-disable', ROUTES.policy, 'PUT', { enabled: false }, 'Release-lease policy disabled. No lease may be minted or exercised.');
      return;
    }
    if (action === 'mint') {
      const approverProjectId = Number(val(ui.mintApprover));
      if (!Number.isInteger(approverProjectId) || approverProjectId <= 0) { refuseLocally('Choose the approver seat (lane) first.'); return; }
      const versions = normalizeVersionTokens(val(ui.mintVersions));
      const hours = Number(val(ui.mintTtl));
      const approver = (state.seats || []).find((s) => String(s.id) === String(approverProjectId));
      write('mint', ROUTES.leases, 'POST', {
        requestId: newRequestId(),
        approverProjectId,
        allowedVersions: versions,
        maxUses: Number(val(ui.mintUses)) || 1,
        ttlMs: Number.isFinite(hours) && hours > 0 ? hours * 3600 * 1000 : undefined,
        note: val(ui.mintNote) || undefined
      }, `Release lease minted for ${approver ? approver.name : `seat ${approverProjectId}`}.`);
      return;
    }
    if (action === 'renew') { renew(button.getAttribute('data-lease-id')); return; }
    if (action === 'revoke') {
      const leaseId = button.getAttribute('data-lease-id');
      write(`revoke:${leaseId}`, ROUTES.revoke(leaseId), 'POST', { reason: 'revoked from the dashboard' }, `Lease ${leaseId} revoked.`);
      return;
    }
    if (action === 'role-grant') {
      const role = val(ui.roleKind) || 'prr-a';
      const projectId = Number(val(ui.roleSeat));
      if (!Number.isInteger(projectId) || projectId <= 0) { refuseLocally('Choose the seat (lane) to grant the role to.'); return; }
      const seat = (state.seats || []).find((s) => String(s.id) === String(projectId));
      write('role-grant', ROUTES.reviewerRoles, 'POST', { projectId, role, note: val(ui.roleNote) || undefined },
        `Reviewer role ${role} granted to ${seat ? seat.name : `seat ${projectId}`}.`);
      return;
    }
    if (action === 'role-revoke') {
      const projectId = button.getAttribute('data-project-id');
      const role = button.getAttribute('data-role');
      write(`role-revoke:${projectId}`, ROUTES.revokeReviewer(projectId), 'POST', { reason: 'revoked from the dashboard' }, `Reviewer role ${role} revoked.`);
    }
  }

  function setOpen(open) {
    const panel = document.getElementById(PANEL_ID);
    const toggle = document.getElementById(TOGGLE_ID);
    if (!panel || !toggle) return;
    state.open = open;
    panel.classList[open ? 'add' : 'remove']('open');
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
   * Put `node` right after `anchor`, on a real DOM or a double.
   * @param {HTMLElement} anchor
   * @param {HTMLElement} node
   * @returns {void}
   */
  function placeAfter(anchor, node) {
    if (typeof anchor.insertAdjacentElement === 'function') { anchor.insertAdjacentElement('afterend', node); return; }
    const parent = anchor.parentNode;
    if (!parent) return;
    if (typeof parent.insertBefore === 'function') parent.insertBefore(node, anchor.nextSibling || null);
    else parent.appendChild(node);
  }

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
    toggle.title = 'Release Leases — Operator-minted scoped leases that let a named seat (lane) approve a patch release cut (#3831)';
    toggle.textContent = 'Leases';
    placeAfter(anchorToggle, toggle);
    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'release-leases-panel';
    panel.setAttribute('aria-label', 'Release leases');
    placeAfter(anchorPanel, panel);
    if (typeof document._register === 'function') { document._register(toggle); document._register(panel); }
    toggle.addEventListener('click', () => setOpen(!state.open));
    panel.addEventListener('click', onClick);
    render();
    return true;
  }

  global.tcReleaseLeasesPanel = Object.freeze({
    mount, refresh, render, setOpen, formatCountdown, seatOptions, fleetOf, commonDashPrefix, normalizeVersionTokens,
    _state: state, _ui: ui, _onClick: onClick, _paint: paint
  });

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
    else mount();
  }
})(typeof window !== 'undefined' ? window : globalThis);
