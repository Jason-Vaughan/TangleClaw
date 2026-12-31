'use strict';
/* ── TangleClaw — the fleet workload panel (#3844) ── */
/* Draws which live sessions have a current workload report, from             */
/* `GET /api/tc/sessions`. Loaded as a plain script before landing.js,        */
/* exposing one render function on `window`. Read-only: it acts on nothing.   */

(function (global) {
  /** Where this browser keeps the operator's Hide/Show choice. */
  const COLLAPSED_KEY = 'tc.fleetWorkload.collapsed';

  const STYLE_ID = 'fleetWorkloadPanelStyle';

  /** The panel's own look, beside the `.health-*` and `.btn` classes it shares. */
  const STYLE = `
.fleet-workload-panel { background: var(--card-bg, #0D0D0D); color: var(--text, #E8E8E8); font-size: 13px; }
.fleet-workload-panel { border: 1px solid var(--border, var(--elevated-bg, #333)); border-radius: var(--radius-card, 10px); }
.fleet-workload-panel { padding: 8px 16px; margin: 0 0 12px 0; }
.fleet-workload-panel [hidden] { display: none; }
.fleet-workload-panel .fwp-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.fleet-workload-panel .health-heading { margin-bottom: 2px; }
.fleet-workload-panel .fwp-summary { font-weight: 600; }
.fleet-workload-panel[data-degraded] .fwp-summary { color: var(--warning, #ffb300); }
.fleet-workload-panel .health-row { overflow-wrap: anywhere; }
.fleet-workload-panel .health-row + .health-row { border-top-color: var(--border, var(--elevated-bg, #333)); }
.fleet-workload-panel .fwp-fact { color: var(--text-muted, #848484); font-size: 12px; }
.fleet-workload-panel .fwp-chip { font-size: 11px; font-weight: 600; }
.fleet-workload-panel .fwp-badge { border: 1px solid; border-radius: 8px; padding: 1px 6px; font-size: 11px; font-weight: 600; }
.fleet-workload-panel .fwp-badge-overdue { color: var(--danger, #EF5350); }
.fleet-workload-panel .fwp-badge-never { color: var(--warning, #ffb300); }
.fleet-workload-panel .fwp-badge-na { color: var(--text-muted, #848484); }
`;

  /** Why the server stopped counting a report (`receiptCurrency`, lib/workload-compose.js), in words. */
  const STALE_WORDS = new Map([
    ['wrap-started', 'wrap started'],
    ['other-launch', 'launch ended'],
    ['session-ended', 'launch ended'],
    ['malformed', 'unreadable report']
  ]);

  /** What was built in each container, so a poll updates it instead of replacing it. */
  const views = new WeakMap();

  /**
   * A value to read fields from, whatever the payload held.
   * @param {*} value
   * @returns {object}
   */
  function fields(value) {
    return value && typeof value === 'object' ? value : {};
  }

  /**
   * Append a new element. Text only ever goes in as `textContent`: every string
   * here comes from a session, and none of it may become markup.
   * @param {HTMLElement} parent
   * @param {string} tag
   * @param {string} className
   * @param {string} [text]
   * @returns {HTMLElement}
   */
  function add(parent, tag, className, text) {
    const el = parent.ownerDocument.createElement(tag);
    el.className = className;
    if (text !== undefined) el.textContent = text;
    parent.appendChild(el);
    return el;
  }

  /**
   * How long ago a lane last reported.
   * @param {*} seconds - `workload.ageSeconds`; null when there is no report.
   * @returns {string}
   */
  function ageText(seconds) {
    if (!Number.isFinite(seconds)) return '—';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + 'm ago';
    const hours = Math.floor(minutes / 60);
    return hours < 48 ? hours + 'h ' + (minutes % 60) + 'm ago' : Math.floor(hours / 24) + 'd ago';
  }

  /**
   * A time of day, as HH:MM:SS on this device's clock.
   * @param {Date} at
   * @returns {string}
   */
  function clockText(at) {
    return [at.getHours(), at.getMinutes(), at.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  }

  /**
   * Why an overdue lane's report stopped counting, and what was done about it.
   * @param {*} reason - `workload.staleReason`.
   * @param {object} nudge - The lane's `nudge` block, or an empty object.
   * @returns {string}
   */
  function overdueText(reason, nudge) {
    const code = String(reason || 'stale');
    const why = code.startsWith('control-') ? 'control event (' + code.slice('control-'.length) + ')' : STALE_WORDS.get(code) || code;
    return 'overdue: ' + why + (nudge.escalatedAt ? ', escalated' : nudge.nudgedAt ? ', nudged' : '');
  }

  /**
   * Where a lane stands, from the verdict the server composed; nothing is judged
   * again here (ADR 0020 §10). `rank` orders the rows, what needs an answer first.
   * @param {object} lane - One entry of the payload's `sessions`.
   * @returns {{status: string, badge: string, rank: number}}
   */
  function standing(lane) {
    const { provenance, staleReason } = fields(lane.workload);
    const reasons = [].concat(fields(lane.composed).reasons);
    const nudge = fields(lane.nudge);
    if (reasons.includes('unsupported-master-lane')) return { status: 'na', badge: 'n/a', rank: 4 };
    if (provenance === 'explicit-receipt') return { status: 'current', badge: 'current', rank: 5 };
    if (provenance === 'stale') {
      return { status: 'overdue', badge: overdueText(staleReason, nudge), rank: nudge.escalatedAt ? 0 : nudge.nudgedAt ? 1 : 2 };
    }
    // A lane the server failed to compose also reads `none`, and may well have reported.
    if (provenance === 'none' && !reasons.includes('compose-failed')) return { status: 'never', badge: 'never reported', rank: 3 };
    return { status: 'unread', badge: 'could not check', rank: 3 };
  }

  /**
   * Everything one row shows.
   * @param {*} entry - One entry of the payload's `sessions`.
   * @returns {object}
   */
  function readLane(entry) {
    const lane = fields(entry);
    const workload = fields(lane.workload);
    const composed = fields(lane.composed);
    return Object.assign(standing(lane), {
      id: lane.id,
      name: String(lane.projectName || '(unknown project)'),
      engine: String(lane.engineId || '?'),
      availability: String(composed.availability || 'UNKNOWN'),
      clearance: String(composed.clearance || 'unknown'),
      age: ageText(workload.ageSeconds),
      summary: String(fields(workload.receipt).summary || '')
    });
  }

  /**
   * The line that stays on screen when the rows are hidden.
   * @param {object[]} lanes - From {@link readLane}.
   * @returns {string}
   */
  function summaryLine(lanes) {
    if (lanes.length === 0) return 'No live TangleClaw sessions — the fleet is idle, not unreachable.';
    const count = (status) => lanes.filter((l) => l.status === status).length;
    const parts = [lanes.length + ' live', count('current') + ' current', count('overdue') + ' overdue', count('never') + ' never reported'];
    if (count('unread')) parts.push(count('unread') + ' could not be checked');
    if (count('na')) parts.push(count('na') + (count('na') === 1 ? ' master lane' : ' master lanes'));
    return parts.join(' · ');
  }

  /**
   * Draw one lane's row.
   * @param {HTMLElement} list
   * @param {object} lane - From {@link readLane}.
   * @returns {void}
   */
  function drawRow(list, lane) {
    const row = add(list, 'li', 'health-row fwp-row');
    add(row, 'span', 'health-title', lane.name);
    add(row, 'span', 'fwp-badge fwp-badge-' + (lane.status === 'unread' ? 'never' : lane.status), lane.badge);
    add(row, 'span', 'fwp-fact', '#' + lane.id + ' · ' + lane.engine);
    add(row, 'span', 'fwp-chip', lane.availability);
    add(row, 'span', 'fwp-fact', 'clearance ' + lane.clearance);
    add(row, 'span', 'fwp-fact', 'last report ' + lane.age);
    if (lane.summary) add(row, 'span', 'health-hint', lane.summary);
  }

  /**
   * Whether this browser last left the rows hidden.
   * @returns {boolean}
   */
  function readCollapsed() {
    try { return global.localStorage.getItem(COLLAPSED_KEY) === '1'; } catch (e) { return false; /* storage is blocked */ }
  }

  /**
   * Remember whether the rows are hidden.
   * @param {boolean} collapsed
   * @returns {void}
   */
  function writeCollapsed(collapsed) {
    try { global.localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0'); } catch (e) { /* the choice lasts until a reload */ }
  }

  /**
   * Build the panel's frame in its container, once. Later renders only change
   * what it holds, so a poll does not take the focus from the Hide button.
   * @param {HTMLElement} container
   * @returns {{summary: HTMLElement, toggle: HTMLElement, rows: HTMLElement, line: string, goodAt: string}}
   */
  function build(container) {
    const doc = container.ownerDocument;
    if (doc.head && !doc.getElementById(STYLE_ID)) {
      add(doc.head, 'style', '', STYLE).id = STYLE_ID;
    }
    const head = add(container, 'div', 'fwp-head');
    const title = add(head, 'div', '');
    add(title, 'div', 'health-heading', 'Fleet workload');
    const summary = add(title, 'div', 'fwp-summary');
    const toggle = add(head, 'button', 'btn btn-small');
    const rows = add(container, 'ul', 'fwp-rows');
    rows.id = 'fleetWorkloadRows';
    // The container is a live region, and the ages change on every poll: only
    // the summary line is worth announcing.
    rows.setAttribute('aria-live', 'off');
    toggle.type = 'button';
    toggle.setAttribute('aria-controls', rows.id);
    const show = (collapsed) => {
      rows.hidden = collapsed;
      toggle.textContent = collapsed ? 'Show' : 'Hide';
      toggle.setAttribute('aria-expanded', String(!collapsed));
    };
    show(readCollapsed());
    toggle.addEventListener('click', () => {
      show(!rows.hidden);
      writeCollapsed(rows.hidden);
    });
    const view = { summary, toggle, rows, line: '', goodAt: '' };
    views.set(container, view);
    return view;
  }

  /**
   * Render the fleet workload panel from a `GET /api/tc/sessions` payload.
   *
   * The panel answers a routine question, "is anyone overdue", so unlike the
   * health panel it stays on screen when the answer is no. A payload that is
   * missing or unreadable is not an idle fleet: the last rows stay, marked with
   * when they were good.
   *
   * @param {HTMLElement|null} container - The panel element (`#fleetWorkloadPanel`).
   * @param {{sessions?: object[]}|null} data - Route payload; null when the read failed.
   * @returns {void}
   */
  function tcRenderFleetWorkloadPanel(container, data) {
    if (!container) return;
    const view = views.get(container) || build(container);
    const sessions = fields(data).sessions;
    const good = Array.isArray(sessions);
    if (good) {
      const lanes = sessions.map(readLane).sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name) || a.id - b.id);
      while (view.rows.firstElementChild) view.rows.firstElementChild.remove();
      lanes.forEach((lane) => drawRow(view.rows, lane));
      view.line = summaryLine(lanes);
      view.goodAt = clockText(new Date());
      delete container.dataset.degraded;
    } else {
      container.dataset.degraded = '1';
    }
    const kept = view.rows.childNodes.length > 0;
    let line = view.line;
    if (!good) line = kept ? view.line + ' · could not refresh (last good ' + view.goodAt + ')' : 'Fleet workload unavailable';
    // Written only when it changed, so an unchanged poll is not announced.
    if (view.summary.textContent !== line) view.summary.textContent = line;
    view.toggle.hidden = !kept;
    container.classList.remove('hidden');
  }

  global.tcRenderFleetWorkloadPanel = tcRenderFleetWorkloadPanel;
})(typeof window !== 'undefined' ? window : globalThis);
