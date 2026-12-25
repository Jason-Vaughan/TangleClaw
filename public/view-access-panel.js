'use strict';
/* ── TangleClaw — view-only access: the operator's side (#3836) ── */
/*
 * Lists what sessions have asked to look at and what is approved, and lets the
 * signed-in operator approve with their password, decline, or end it at once.
 * A project's name and reason are written by others, so both are escaped.
 *
 * The whole panel is drawn again on every load, so its buttons are bound by the
 * ids they were just given.
 */

(function (global) {
  /** What the operator can choose, in minutes. The server holds the limits. */
  const DURATIONS = [[30, '30 minutes'], [60, '1 hour'], [240, '4 hours'], [720, '12 hours']];

  /**
   * A moment as the operator reads it on their own clock.
   * @param {number} ms - Epoch ms
   * @returns {string}
   */
  function clock(ms) {
    const when = new Date(ms);
    const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return when.toDateString() === new Date().toDateString()
      ? time : `${when.toLocaleDateString([], { weekday: 'short' })} ${time}`;
  }

  /**
   * One request, waiting or approved.
   * @param {string} p - Id prefix
   * @param {object} item - One entry of `GET /api/view-access`
   * @param {object} minutes - The server's limits
   * @param {(s: string) => string} esc
   * @returns {string} Markup
   */
  function itemMarkup(p, item, minutes, esc) {
    const id = Number(item.id);
    const who = `<div><strong>${esc(item.project)}</strong> asks: ${esc(item.reason)}</div>`;
    if (item.state === 'approved') {
      const viewing = item.viewingUntil ? ` A view-only session is open until ${esc(clock(item.viewingUntil))}.` : '';
      return `<li class="view-access-item">${who}
        <div class="form-hint">Approved until ${esc(clock(item.approvedUntil))}.${viewing}</div>
        <button type="button" class="btn btn-small btn-kill" id="${p}End_${id}">End now</button></li>`;
    }
    const options = DURATIONS.map(([value, label]) => (
      `<option value="${value}"${value === minutes.DEFAULT ? ' selected' : ''}>${label}</option>`)).join('');
    return `<li class="view-access-item">${who}
      <label class="form-label" for="${p}Minutes_${id}">Approve for</label>
      <select class="form-input" id="${p}Minutes_${id}">${options}</select>
      <label class="form-label" for="${p}Password_${id}">Current password</label>
      <input type="password" class="form-input" id="${p}Password_${id}" autocomplete="current-password">
      <div class="view-access-actions">
        <button type="button" class="btn btn-small" id="${p}Approve_${id}">Approve</button>
        <button type="button" class="btn btn-small btn-kill" id="${p}End_${id}">Decline</button>
      </div></li>`;
  }

  /**
   * Create the panel for one place on a page.
   * @param {object} deps
   * @param {Document} [deps.doc] - Defaults to the page's
   * @param {string} deps.rootId - Id of the element to draw in
   * @param {string} deps.prefix - Id prefix of its controls
   * @param {Function} deps.api - GET helper, null on failure, `lastError`/`lastErrorCode` on itself
   * @param {Function} deps.apiMutate - (url, method, body) helper
   * @param {(s: string) => string} deps.esc
   * @returns {{load: (message?: string) => Promise<void>, approve: (id: number) => Promise<void>, end: (id: number) => Promise<void>}}
   */
  function tcCreateViewAccessPanel(deps) {
    const doc = deps.doc || global.document;
    const p = deps.prefix;
    const el = (suffix) => doc.getElementById(p + suffix);

    /**
     * Say how an action went.
     * @param {string} message
     * @returns {void}
     */
    function say(message) {
      const hint = el('Hint');
      if (hint) hint.textContent = message;
    }

    /**
     * Fetch and draw.
     * @param {string} [message] - How the action before this went
     * @returns {Promise<void>}
     */
    async function load(message) {
      const root = doc.getElementById(deps.rootId);
      if (!root) return;
      const data = await deps.api('/api/view-access');
      if (!data) {
        const without = deps.api.lastErrorCode === 'LOGIN_GATE_REQUIRED' || deps.api.lastErrorCode === 'GATE_FALLBACK';
        root.innerHTML = `<div class="form-hint">${without
          ? 'View-only access takes the place of signing in, and this install does not ask for a sign-in right now.'
          : `Could not check view-only access: ${deps.esc(deps.api.lastError || 'unknown error')}`}</div>`;
        return;
      }
      const items = data.requests;
      root.innerHTML = `
        <div class="form-hint">A session can ask to look at the dashboard and at session pages, for a check in its own
          browser. It cannot change anything, open a terminal, or read what is in a pane or a chat.</div>
        ${items.length ? `<ul class="view-access-list">${items.map((item) => itemMarkup(p, item, data.minutes, deps.esc)).join('')}</ul>`
    : '<div class="form-hint">Nobody is asking, and nothing is approved.</div>'}
        <div class="form-hint" id="${p}Hint" aria-live="polite"></div>`;
      for (const item of items) {
        const approveBtn = el(`Approve_${item.id}`);
        if (approveBtn) approveBtn.addEventListener('click', () => approve(item.id));
        const endBtn = el(`End_${item.id}`);
        if (endBtn) endBtn.addEventListener('click', () => end(item.id));
      }
      if (message) say(message);
    }

    /**
     * Approve one request with the password and the time chosen beside it.
     * @param {number} id
     * @returns {Promise<void>}
     */
    async function approve(id) {
      const button = el(`Approve_${id}`);
      const password = el(`Password_${id}`);
      if (button) button.disabled = true;
      const done = await deps.apiMutate(`/api/view-access/${id}/approve`, 'POST', {
        password: password.value, minutes: Number(el(`Minutes_${id}`).value)
      });
      if (button) button.disabled = false;
      password.value = '';
      if (done) await load(`Approved until ${clock(done.approvedUntil)}.`);
      else say(`Not approved. ${deps.api.lastError || 'Unknown error'}`);
    }

    /**
     * Decline a request that waits, or end an approval and its open session.
     * @param {number} id
     * @returns {Promise<void>}
     */
    async function end(id) {
      const done = await deps.apiMutate(`/api/view-access/${id}/revoke`, 'POST');
      await load(done ? 'Ended. It takes effect with the next request.' : `Nothing changed. ${deps.api.lastError || 'Unknown error'}`);
    }

    return { load, approve, end };
  }

  global.tcCreateViewAccessPanel = tcCreateViewAccessPanel;
})(typeof window !== 'undefined' ? window : globalThis);
