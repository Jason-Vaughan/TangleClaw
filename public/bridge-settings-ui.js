'use strict';
/* ── TangleClaw — Bridge reach/notification/channel settings UI (#2843 Slice 2, Car 63-C) ── */
/*
 * A standalone module, same status as `bridge-step-up.js` beside it: not
 * mounted into any page yet (Architect Scope Ruling A500-W1C-R1 defers
 * that, and any server.js/lib/tc-verbs.js singleton wiring, to #2884),
 * lift-and-run tested the same way `api-helper.js` already is.
 *
 * Four pieces, one factory, each independently loadable/saveable so a
 * future host page can mount only the sections it needs:
 *
 * 1. Batch reach opt-out + the one-time group-narrowing prompt
 *    (`lib/bridge-reach.js`).
 * 2. Global + per-project notification policy (`lib/bridge-awareness.js`,
 *    via the routes Car 63-C wired -- there is no enumerated event-kind
 *    list, so the caller names the kinds it cares about via
 *    `deps.eventKinds`, same reasoning `resolveNotificationPolicy` itself
 *    documents).
 * 3. Multi-channel watch inventory (`lib/bridge-channels.js`).
 * 4. One channel's watched messages, read-only.
 *
 * Dynamically-rendered list markup is exported as its own pure function
 * (`tcBridgeChannelItemMarkup`), the same answer `bridge-step-up.js` gives
 * to the mini-dom harness's id-extraction wall for its own dynamic list.
 */

(function (global) {
  /**
   * Markup for the settings panel's static shell: one status line and one
   * list/editor host per section, all filled by the factory's own loaders.
   * @param {string} p - Id prefix.
   * @returns {string}
   */
  function tcBridgeSettingsUiMarkup(p, projects, esc) {
    const projectOptions = (projects || []).map((proj) => `<option value="${proj.id}">${esc(proj.name)}</option>`).join('');
    return `
      <section class="bridge-settings-section" aria-label="Reach">
        <div class="bridge-settings-status" id="${p}ReachStatus" role="status"></div>
        <div class="bridge-settings-narrowing-prompt hidden" id="${p}NarrowingPrompt">
          <span id="${p}NarrowingPromptText"></span>
          <button type="button" class="btn btn-small" id="${p}NarrowingPromptDismiss">Dismiss</button>
        </div>
        <input type="text" class="bridge-settings-search" id="${p}ProjectSearch" placeholder="Search projects…">
        <div class="bridge-settings-select-bar">
          <button type="button" class="btn btn-small" id="${p}SelectVisibleBtn">Select visible</button>
          <button type="button" class="btn btn-small" id="${p}ClearSelectionBtn">Clear selection</button>
        </div>
        <ul class="bridge-settings-project-list" id="${p}ProjectList"></ul>
        <button type="button" class="btn btn-small" id="${p}ReachOptOutBtn">Take checked projects out of reach</button>
        <button type="button" class="btn btn-small" id="${p}ReachOptInBtn">Bring checked projects back into reach</button>
      </section>
      <section class="bridge-settings-section" aria-label="Notification policy">
        <div class="bridge-settings-status" id="${p}PolicyStatus" role="status"></div>
        <label class="bridge-settings-policy-scope-label">
          Scope:
          <select id="${p}PolicyScope"><option value="">Global default</option>${projectOptions}</select>
        </label>
        <ul class="bridge-settings-policy-list" id="${p}PolicyList"></ul>
      </section>
      <section class="bridge-settings-section" aria-label="Watched channels">
        <div class="bridge-settings-status" id="${p}ChannelsStatus" role="status"></div>
        <ul class="bridge-settings-channel-list" id="${p}ChannelList"></ul>
        <input type="text" id="${p}NewChannelId" placeholder="Channel id">
        <input type="text" id="${p}NewChannelName" placeholder="Name">
        <select id="${p}NewChannelMode"><option value="watch-only">watch-only</option><option value="two-way">two-way</option></select>
        <button type="button" class="btn btn-small" id="${p}RegisterChannelBtn">Register channel</button>
      </section>`;
  }

  /**
   * Markup for one project row in the batch opt-out list -- exported for
   * the same mini-dom reason `bridge-step-up.js`'s own item markup is.
   * @param {string} p - Id prefix.
   * @param {{id: number, name: string}} project
   * @param {boolean} outOfReach - Whether this project is currently opted out.
   * @param {Function} esc - HTML-escaping function.
   * @returns {string}
   */
  function tcBridgeReachProjectMarkup(p, project, outOfReach, esc) {
    return `
      <li class="bridge-settings-project-row">
        <label>
          <input type="checkbox" id="${p}ProjectCheck_${project.id}">
          ${esc(project.name)} ${outOfReach ? '<em>(out of reach)</em>' : ''}
        </label>
      </li>`;
  }

  /**
   * Markup for one notification-policy row -- exported for the same
   * mini-dom reason {@link tcBridgeChannelItemMarkup} is: the list host's
   * own innerHTML is replaced wholesale every `loadNotificationPolicy()`.
   * One toggle button, labelled by the OPPOSITE of the current state
   * (`answer.enabled`); a "Clear override" button appears only when the
   * current scope is a project AND that kind's resolution actually came
   * from a project-level override (`answer.source === 'project'`) -- there
   * is nothing to clear from the global layer, and clearing a GLOBAL kind
   * no project has overridden would silently do nothing.
   * @param {string} p - Id prefix.
   * @param {string} kind - Event kind.
   * @param {{enabled: boolean, source: string}|null} answer - A `resolveNotificationPolicy` result, or null if unread.
   * @param {boolean} scoped - Whether the current scope is a project (not global).
   * @param {Function} esc - HTML-escaping function.
   * @returns {string}
   */
  function tcBridgeNotificationPolicyItemMarkup(p, kind, answer, scoped, esc) {
    const stateText = answer ? `${answer.enabled ? 'on' : 'off'} (${esc(answer.source)})` : 'unknown (unread)';
    const toggleLabel = answer && answer.enabled ? 'Turn off' : 'Turn on';
    const clearBtn = scoped && answer && answer.source === 'project'
      ? ` <button type="button" class="btn btn-small" id="${p}PolicyClear_${kind}">Clear override</button>`
      : '';
    return `
      <li class="bridge-settings-policy-row">
        ${esc(kind)}: ${stateText}
        <button type="button" class="btn btn-small" id="${p}PolicyToggle_${kind}">${toggleLabel}</button>${clearBtn}
      </li>`;
  }

  /**
   * Markup for one watched channel row -- exported for the same reason.
   * @param {string} p - Id prefix.
   * @param {object} channel - `lib/bridge-channels.js#getChannel`'s own shape.
   * @param {Function} esc - HTML-escaping function.
   * @returns {string}
   */
  function tcBridgeChannelItemMarkup(p, channel, esc) {
    return `
      <li class="bridge-settings-channel-row" id="${p}Channel_${channel.channelId}">
        <strong>${esc(channel.name)}</strong> (${esc(channel.mode)}${channel.sendAllowed ? ', send-allowed' : ''})
        <button type="button" class="btn btn-small" id="${p}ToggleSend_${channel.channelId}">
          ${channel.sendAllowed ? 'Revoke send' : 'Allow send'}
        </button>
      </li>`;
  }

  /**
   * Create a bridge settings panel bound to one surface.
   * @param {object} deps
   * @param {Document} [deps.doc] - Owning document (defaults to global).
   * @param {string} deps.rootId - Id of the element to render into.
   * @param {string} deps.prefix - Id prefix for this surface's controls.
   * @param {Function} deps.api - GET helper returning parsed JSON or null.
   * @param {Function} [deps.apiMutate] - Mutating helper; without it every write is inert.
   * @param {Function} [deps.esc] - HTML-escaping function; defaults to the identity.
   * @param {{id: number, name: string}[]} [deps.projects] - The project list to show in the reach section (a host page's own `/api/projects` read -- out of this car's envelope to fetch itself).
   * @param {string[]} [deps.eventKinds] - The notification event kinds this host page cares about; there is no enumerated list to discover them from.
   * @returns {object} Every load/save function, by section.
   */
  function tcCreateBridgeSettingsUi(deps) {
    const doc = deps.doc || global.document;
    const p = deps.prefix;
    const esc = deps.esc || ((s) => String(s));
    const el = (suffix) => doc.getElementById(p + suffix);
    const projects = Array.isArray(deps.projects) ? deps.projects : [];
    const eventKinds = Array.isArray(deps.eventKinds) ? deps.eventKinds : [];
    let channels = [];
    // #3420: the reach project list's own live-filter state, so the search
    // input and the Select visible/Clear selection buttons can re-derive
    // the filtered set without re-fetching -- the same cached-then-rendered
    // shape `channels` already uses for its own list.
    let _reachOutOfReachIds = new Set();
    // #2884 I-Gate R2 finding 2: bumped on every loadNotificationPolicy()
    // call; a call whose reads resolve after a newer one has already
    // started discards its own answer instead of painting over it.
    let _policyRequestGen = 0;

    /**
     * Render the static shell into the root. Idempotent.
     * @returns {boolean} True when the panel is present after this call.
     */
    function mount() {
      const root = doc.getElementById(deps.rootId);
      if (!root) return false;
      if (!el('ReachStatus')) {
        root.innerHTML = tcBridgeSettingsUiMarkup(p, projects, esc);
        // The scope <select> is part of the STATIC shell, built once per
        // mount -- unlike the per-kind toggle/clear buttons below, which are
        // rebound every `loadNotificationPolicy()` because the dynamic list
        // host's innerHTML (and everything inside it) is replaced wholesale
        // each time.
        const scopeEl = el('PolicyScope');
        if (scopeEl) scopeEl.addEventListener('change', () => loadNotificationPolicy());
        const searchEl = el('ProjectSearch');
        if (searchEl) searchEl.addEventListener('input', () => _renderProjectList(searchEl.value));
        const selectVisibleBtn = el('SelectVisibleBtn');
        if (selectVisibleBtn) selectVisibleBtn.addEventListener('click', () => _setVisibleChecked(true));
        const clearSelectionBtn = el('ClearSelectionBtn');
        if (clearSelectionBtn) clearSelectionBtn.addEventListener('click', () => _setVisibleChecked(false));
      }
      return true;
    }

    /**
     * Re-render the reach project list, filtered to names matching `term`
     * (case-insensitive substring; empty/whitespace-only shows every
     * project) — live as the operator types (#3420). Re-derives from the
     * cached `_reachOutOfReachIds` rather than re-fetching.
     * @param {string} [term]
     * @returns {void}
     */
    function _renderProjectList(term) {
      const needle = (term || '').trim().toLowerCase();
      const list = el('ProjectList');
      if (!list) return;
      const visible = needle ? projects.filter((proj) => String(proj.name).toLowerCase().includes(needle)) : projects;
      list.innerHTML = visible.map((proj) => tcBridgeReachProjectMarkup(p, proj, _reachOutOfReachIds.has(proj.id), esc)).join('');
    }

    /**
     * Check or uncheck every CURRENTLY VISIBLE (i.e. not filtered out)
     * project's checkbox — "Select visible" / "Clear selection" (#3420).
     * @param {boolean} checked
     * @returns {void}
     */
    function _setVisibleChecked(checked) {
      const searchEl = el('ProjectSearch');
      const needle = (searchEl && searchEl.value || '').trim().toLowerCase();
      for (const proj of projects) {
        if (needle && !String(proj.name).toLowerCase().includes(needle)) continue;
        const checkbox = el(`ProjectCheck_${proj.id}`);
        if (checkbox) checkbox.checked = checked;
      }
    }

    // ── Reach: batch opt-out + narrowing prompt ──

    /**
     * Load the narrowing prompt's current answer and the project list
     * (checked against each project's current opt-out state).
     * @returns {Promise<void>}
     */
    async function loadReach() {
      if (!deps.api) return;
      const [prompt, status] = await Promise.all([
        deps.api('/api/bridge/operator/reach/narrowing-prompt'),
        deps.api('/api/bridge/operator/status')
      ]);
      const promptEl = el('NarrowingPrompt');
      if (promptEl) promptEl.classList.toggle('hidden', !(prompt && prompt.shouldPrompt));
      const promptText = el('NarrowingPromptText');
      if (promptText && prompt && prompt.shouldPrompt) {
        promptText.textContent = prompt.suggested && prompt.suggested.type === 'group'
          ? `Narrow bridge activation to "${prompt.suggested.groupName}"?` : 'Narrow bridge activation to one project group?';
      }
      _reachOutOfReachIds = new Set((status && status.reach && status.reach.optouts || []).map((o) => o.projectId));
      const searchEl = el('ProjectSearch');
      _renderProjectList(searchEl && searchEl.value);
      // #3420: a reach summary count, since ${p}ReachStatus previously
      // rendered nothing at all.
      const statusEl = el('ReachStatus');
      if (statusEl) {
        const outCount = projects.filter((proj) => _reachOutOfReachIds.has(proj.id)).length;
        statusEl.textContent = `${projects.length - outCount} project(s) in reach, ${outCount} opted out`;
      }
    }

    /** @returns {Promise<void>} */
    async function dismissNarrowingPrompt() {
      if (!deps.apiMutate) return;
      await deps.apiMutate('/api/bridge/operator/reach/narrowing-prompt/dismiss', 'POST', {});
      await loadReach();
    }

    /**
     * Take every CHECKED project in and out of reach.
     * @param {boolean} outOfReach
     * @returns {Promise<boolean>} True on success.
     */
    async function setReachBatch(outOfReach) {
      if (!deps.apiMutate) return false;
      const projectIds = projects.filter((proj) => {
        const checkbox = el(`ProjectCheck_${proj.id}`);
        return checkbox && checkbox.checked;
      }).map((proj) => proj.id);
      if (projectIds.length === 0) return false;
      const result = await deps.apiMutate('/api/bridge/operator/reach/batch', 'POST', { projectIds, outOfReach });
      if (!result) return false;
      await loadReach();
      return true;
    }

    // ── Notification policy ──

    /**
     * Load the policy for every named `deps.eventKinds` kind, at whatever
     * scope the `${p}PolicyScope` select currently names -- global (the
     * default, no selector yet mounted) or one project.
     *
     * Freshness-guarded (#2884 I-Gate R2 finding 2): the scope this call
     * reads is captured ONCE, at the start, into `scopeProjectId` -- never
     * re-read from the live select afterward. `_policyRequestGen` is bumped
     * on every call and the answer is discarded unless this call is still
     * the latest one outstanding when its reads return. Without this, an
     * operator who starts a project-scope read then switches back to
     * Global before it resolves could have the slower project answer paint
     * over the newer Global selection -- the list would show "off
     * (project)" while the selector reads "Global default", and its
     * toggle would post to the project-scoped route for a kind the
     * operator believes is the global one.
     * @returns {Promise<void>}
     */
    async function loadNotificationPolicy() {
      if (!deps.api) return;
      const scopeEl = el('PolicyScope');
      const scopeProjectId = scopeEl && scopeEl.value ? scopeEl.value : '';
      const qs = scopeProjectId ? `?projectId=${encodeURIComponent(scopeProjectId)}` : '';
      const gen = ++_policyRequestGen;
      const answers = await Promise.all(
        eventKinds.map((kind) => deps.api(`/api/bridge/operator/notification-policy/${encodeURIComponent(kind)}${qs}`))
      );
      if (gen !== _policyRequestGen) return; // a newer call has already started; this answer is stale
      const list = el('PolicyList');
      if (list) {
        list.innerHTML = eventKinds.map((kind, i) => tcBridgeNotificationPolicyItemMarkup(p, kind, answers[i], !!scopeProjectId, esc)).join('');
      }
      _bindPolicyRows(answers, scopeProjectId);
    }

    /**
     * Bind each rendered policy row's toggle/clear buttons directly, by the
     * unique id {@link tcBridgeNotificationPolicyItemMarkup} gave them --
     * fresh every `loadNotificationPolicy()`, the same reason
     * {@link _bindChannelRows} rebinds its own list each render.
     * @param {Array<{enabled: boolean, source: string}|null>} answers - This load's own answers, same order as `eventKinds`.
     * @param {string} scopeProjectId - The scope select's current value ('' for global).
     * @returns {void}
     */
    function _bindPolicyRows(answers, scopeProjectId) {
      eventKinds.forEach((kind, i) => {
        const answer = answers[i];
        const toggleBtn = el(`PolicyToggle_${kind}`);
        if (toggleBtn) {
          toggleBtn.addEventListener('click', () => {
            const nextEnabled = !(answer && answer.enabled);
            if (scopeProjectId) setProjectNotificationOverride(Number(scopeProjectId), kind, nextEnabled);
            else setGlobalNotificationPolicy(kind, nextEnabled);
          });
        }
        const clearBtn = el(`PolicyClear_${kind}`);
        if (clearBtn) clearBtn.addEventListener('click', () => setProjectNotificationOverride(Number(scopeProjectId), kind, null));
      });
    }

    /**
     * Set the fleet-wide global default for one event kind.
     * @param {string} eventKind
     * @param {boolean} enabled
     * @returns {Promise<boolean>} True on success.
     */
    async function setGlobalNotificationPolicy(eventKind, enabled) {
      if (!deps.apiMutate) return false;
      const result = await deps.apiMutate('/api/bridge/operator/notification-policy/global', 'POST', { eventKind, enabled });
      if (!result) return false;
      await loadNotificationPolicy();
      return true;
    }

    /**
     * Set, or clear, one project's override for one event kind.
     * @param {number} projectId
     * @param {string} eventKind
     * @param {boolean|null} enabled - `null` clears the override.
     * @returns {Promise<boolean>} True on success.
     */
    async function setProjectNotificationOverride(projectId, eventKind, enabled) {
      if (!deps.apiMutate) return false;
      const result = await deps.apiMutate(`/api/bridge/operator/notification-policy/project/${encodeURIComponent(projectId)}`, 'POST', { eventKind, enabled });
      if (!result) return false;
      // #2884 I-Gate R2 finding 1: without this, `_bindPolicyRows`'s
      // captured `answer.enabled` never updates, so a second click on the
      // same still-visible "Turn off" button posts `enabled: false` again
      // instead of toggling back on, and a cleared override's own "Clear"
      // button stays rendered.
      await loadNotificationPolicy();
      return true;
    }

    // ── Watched channels ──

    /**
     * Bind each rendered channel row's toggle-send button directly, by
     * the unique id {@link tcBridgeChannelItemMarkup} gave it -- fresh
     * every `loadChannels()`, the same reason `bridge-step-up.js` rebinds
     * its own list each render.
     * @returns {void}
     */
    function _bindChannelRows() {
      for (const channel of channels) {
        const btn = el(`ToggleSend_${channel.channelId}`);
        if (btn) btn.addEventListener('click', () => updateChannel(channel.channelId, { sendAllowed: !channel.sendAllowed }));
      }
    }

    /** @returns {Promise<void>} */
    async function loadChannels() {
      if (!deps.api) return;
      const result = await deps.api('/api/bridge/operator/channels');
      const status = el('ChannelsStatus');
      if (!result) {
        if (status) status.textContent = deps.api.lastError || 'Could not load watched channels.';
        return;
      }
      channels = result.channels || [];
      if (status) status.textContent = channels.length ? `${channels.length} watched channel(s)` : 'No watched channels';
      const list = el('ChannelList');
      if (list) list.innerHTML = channels.map((ch) => tcBridgeChannelItemMarkup(p, ch, esc)).join('');
      _bindChannelRows();
    }

    /**
     * Register a new watched channel from the form fields.
     * @returns {Promise<boolean>} True on success.
     */
    async function registerChannelFromForm() {
      if (!deps.apiMutate) return false;
      const channelId = el('NewChannelId');
      const name = el('NewChannelName');
      const mode = el('NewChannelMode');
      if (!channelId || !channelId.value) return false;
      const result = await deps.apiMutate('/api/bridge/operator/channels', 'POST', {
        channelId: channelId.value.trim(), guildId: deps.guildId || '', name: (name && name.value.trim()) || channelId.value.trim(),
        mode: (mode && mode.value) || 'watch-only'
      });
      if (!result) return false;
      await loadChannels();
      return true;
    }

    /**
     * Update one channel's fields (e.g. toggling `sendAllowed`).
     * @param {string} channelId
     * @param {object} patch
     * @returns {Promise<boolean>} True on success.
     */
    async function updateChannel(channelId, patch) {
      if (!deps.apiMutate) return false;
      const result = await deps.apiMutate(`/api/bridge/operator/channels/${encodeURIComponent(channelId)}`, 'PATCH', patch);
      if (!result) return false;
      await loadChannels();
      return true;
    }

    /**
     * The messages watched in one channel, read-only.
     * @param {string} channelId
     * @returns {Promise<object[]>}
     */
    async function loadWatchedMessages(channelId) {
      if (!deps.api) return [];
      const result = await deps.api(`/api/bridge/operator/channels/${encodeURIComponent(channelId)}/watched-messages`);
      return (result && result.messages) || [];
    }

    return {
      mount, loadReach, dismissNarrowingPrompt, setReachBatch,
      loadNotificationPolicy, setGlobalNotificationPolicy, setProjectNotificationOverride,
      loadChannels, registerChannelFromForm, updateChannel, loadWatchedMessages
    };
  }

  // ── Advisor (Morpheus) Discord policy card (#3445) ──
  // A separate, independently-mountable piece from the four reach/
  // notification/channel sections above -- Architect Scope Ruling
  // A500-W1C-R1 defers mounting THOSE into any page to #2884; this is a
  // different, new surface this car adds (Global Settings' own Advisor
  // policy card), not a reactivation of what that ruling deferred.
  //
  // Backed only by the real, live routes `lib/bridge-api.js` already ships:
  // `POST /api/bridge/operator/advisory-allowlist` (channel id, allowed
  // bot/peer ids, require-mention, enabled, turn cap) and
  // `POST /api/bridge/operator/advisory-loop-reset` ("Reset Loop Pause").
  //
  // There is NO safe way to read the current allowlist, and this card does
  // not try to (PRR-B finding on this car's first PR head, 0eb9aa6e5):
  // `operatorAdvisoryAllowlist` does NOT fall back every omitted field to
  // its stored value -- `advisoryEnabled` specifically defaults to `false`
  // when the body omits it (`lib/bridge-api.js`'s own
  // `body.advisoryEnabled === undefined ? false : body.advisoryEnabled`),
  // unlike every other field in that same handler. A card that "loads" by
  // POSTing an empty body therefore silently DISABLES the Advisor's Discord
  // surface, and audits `advisory-allowlist-off`, the instant Global
  // Settings is opened while it was on. There is no GET route for this
  // allowlist anywhere, and adding one is backend scope (`lib/bridge-api.js`,
  // C's exclusive file) this car cannot touch -- so the card never calls
  // this route except on an explicit Save (which always sends every field,
  // `advisoryEnabled` included, straight from the checkbox) or an explicit
  // Reset Loop Pause click (which never touches `advisoryEnabled` at all).
  // `mount()` paints its own honest static status instead of auto-loading.
  //
  // Several fields the dispatch also asked for have NO backing route
  // anywhere in this repo -- grepped lib/bridge-api.js, lib/bridge-gateway.js
  // and lib/bridge-store.js end to end and found zero hits: per-author/
  // global hourly rate limits, a response cooldown or max length, and an
  // editable "protected topics"/"Fleet Pack IP" list ("Fleet Pack" exists
  // elsewhere only as the unrelated fleet-template-export spec). Those are
  // deliberately NOT built here -- an inert control that saves nothing
  // would be worse than the gap it hides. Flagged to the Architect before
  // building and enumerated in the PR body as a scoped followup.

  /**
   * Markup for the Advisor policy card's static shell.
   * @param {string} p - Id prefix.
   * @returns {string}
   */
  function tcAdvisoryPolicyMarkup(p) {
    return `
      <div class="form-label">Advisor (Morpheus 🕶️) — Discord policy</div>
      <div class="bridge-settings-status" id="${p}AdvisoryStatus" role="status"></div>
      <label class="form-label" for="${p}AdvisoryChannelId">Advisory channel id</label>
      <input type="text" class="form-input" id="${p}AdvisoryChannelId" placeholder="Discord channel id">
      <label class="form-label" for="${p}AdvisoryAuthorIds">Allowed bot/peer ids (one per line or comma-separated — e.g. Elliot's AI assistant)</label>
      <textarea class="form-input" id="${p}AdvisoryAuthorIds" rows="3"></textarea>
      <label class="form-label">
        <input type="checkbox" id="${p}AdvisoryRequireMention">
        Require a mention or reply before responding (off = free chat)
      </label>
      <label class="form-label" for="${p}AdvisoryMaxTurns">Consecutive AI-to-AI turn cap</label>
      <input type="number" class="form-input" id="${p}AdvisoryMaxTurns" min="0" step="1" style="max-width:120px;">
      <label class="form-label">
        <input type="checkbox" id="${p}AdvisoryEnabled">
        Advisory surface enabled
      </label>
      <div class="form-hint">Only the fields above have a live route behind them. Per-author/global rate
        limits, a response cooldown or max length, and an editable protected-topics list have no backing
        route yet in this codebase (#3445 followup) — not shown here rather than shipped as controls that
        would save nothing.</div>
      <button type="button" class="btn btn-small" id="${p}AdvisorySaveBtn">Save</button>
      <button type="button" class="btn btn-small" id="${p}AdvisoryLoopResetBtn">Reset Loop Pause</button>`;
  }

  /**
   * Create the Advisor policy card, bound to one surface.
   * @param {object} deps
   * @param {Document} [deps.doc]
   * @param {string} deps.rootId - Id of the element to render into.
   * @param {string} deps.prefix - Id prefix for this surface's controls.
   * @param {Function} deps.api - GET helper returning parsed JSON or null (read for `.lastError`).
   * @param {Function} [deps.apiMutate] - Mutating helper; without it save/reset are inert.
   * @returns {object} `{mount, save, resetLoopPause}`.
   */
  function tcCreateAdvisoryPolicyUi(deps) {
    const doc = deps.doc || global.document;
    const p = deps.prefix;
    const el = (suffix) => doc.getElementById(p + suffix);

    /**
     * Paint the form from one `gateway.allowlist()` shape.
     * @param {object|null} allowlist
     * @returns {void}
     */
    function _paint(allowlist) {
      const a = allowlist || {};
      if (el('AdvisoryChannelId')) el('AdvisoryChannelId').value = a.advisoryChannelId || '';
      if (el('AdvisoryAuthorIds')) el('AdvisoryAuthorIds').value = (a.advisoryAuthorIds || []).join('\n');
      if (el('AdvisoryRequireMention')) el('AdvisoryRequireMention').checked = a.advisoryRequireMention !== false;
      if (el('AdvisoryMaxTurns')) {
        el('AdvisoryMaxTurns').value = Number.isInteger(a.advisoryMaxConsecutiveTurns) ? a.advisoryMaxConsecutiveTurns : 6;
      }
      if (el('AdvisoryEnabled')) el('AdvisoryEnabled').checked = Boolean(a.advisoryEnabled);
      const status = el('AdvisoryStatus');
      if (status) {
        status.textContent = a.advisoryEnabled
          ? `Advisory surface on (channel ${a.advisoryChannelId || '—'})` : 'Advisory surface off';
      }
    }

    /**
     * Mount the static shell. Deliberately does NOT fetch or paint current
     * state — see this section's own header comment for why no call this
     * card could make on open is safe, and `test/admin-fleet-and-advisor-ui.
     * test.js`'s route-level characterization of the real hazard.
     * @returns {boolean} True after the static shell is present.
     */
    function mount() {
      const root = doc.getElementById(deps.rootId);
      if (!root) return false;
      if (!el('AdvisoryStatus')) {
        root.innerHTML = tcAdvisoryPolicyMarkup(p);
        const status = el('AdvisoryStatus');
        if (status) {
          status.textContent = 'Current state not shown: there is no safe way to read it without risking '
            + 'a write (see the hint below). Enter the values you want and Save, or use Reset Loop Pause on its own.';
        }
        const saveBtn = el('AdvisorySaveBtn');
        if (saveBtn) saveBtn.addEventListener('click', () => save());
        const resetBtn = el('AdvisoryLoopResetBtn');
        if (resetBtn) resetBtn.addEventListener('click', () => resetLoopPause());
      }
      return true;
    }

    /**
     * Save every field on the form.
     * @returns {Promise<boolean>} True on success.
     */
    async function save() {
      if (!deps.apiMutate) return false;
      const authorIds = ((el('AdvisoryAuthorIds') && el('AdvisoryAuthorIds').value) || '')
        .split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
      const body = {
        advisoryChannelId: (el('AdvisoryChannelId') && el('AdvisoryChannelId').value.trim()) || null,
        advisoryAuthorIds: authorIds,
        advisoryEnabled: Boolean(el('AdvisoryEnabled') && el('AdvisoryEnabled').checked),
        advisoryRequireMention: Boolean(el('AdvisoryRequireMention') && el('AdvisoryRequireMention').checked),
        advisoryMaxConsecutiveTurns: Number((el('AdvisoryMaxTurns') && el('AdvisoryMaxTurns').value) || 6)
      };
      const result = await deps.apiMutate('/api/bridge/operator/advisory-allowlist', 'POST', body);
      const status = el('AdvisoryStatus');
      if (!result) {
        if (status) status.textContent = (deps.api && deps.api.lastError) || 'Could not save.';
        return false;
      }
      _paint(result.allowlist);
      if (status) status.textContent += ' — saved.';
      return true;
    }

    /**
     * "Reset Loop Pause" (#2874): clear the advisory loop's own paused state.
     * @returns {Promise<boolean>} True on success.
     */
    async function resetLoopPause() {
      if (!deps.apiMutate) return false;
      const result = await deps.apiMutate('/api/bridge/operator/advisory-loop-reset', 'POST', {});
      const status = el('AdvisoryStatus');
      if (!result) {
        if (status) status.textContent = (deps.api && deps.api.lastError) || 'Could not reset.';
        return false;
      }
      _paint(result.allowlist);
      if (status) status.textContent += ' — loop pause reset.';
      return true;
    }

    return { mount, save, resetLoopPause };
  }

  global.tcBridgeSettingsUiMarkup = tcBridgeSettingsUiMarkup;
  global.tcBridgeReachProjectMarkup = tcBridgeReachProjectMarkup;
  global.tcBridgeNotificationPolicyItemMarkup = tcBridgeNotificationPolicyItemMarkup;
  global.tcBridgeChannelItemMarkup = tcBridgeChannelItemMarkup;
  global.tcCreateBridgeSettingsUi = tcCreateBridgeSettingsUi;
  global.tcAdvisoryPolicyMarkup = tcAdvisoryPolicyMarkup;
  global.tcCreateAdvisoryPolicyUi = tcCreateAdvisoryPolicyUi;
})(typeof window !== 'undefined' ? window : globalThis);
