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

  // ── Advisor (Morpheus) Discord policy card (#3445, #3473) ──
  // A separate, independently-mountable piece from the four reach/
  // notification/channel sections above -- Architect Scope Ruling
  // A500-W1C-R1 defers mounting THOSE into any page to #2884; this is a
  // different surface (Global Settings' own Advisor policy card), not a
  // reactivation of what that ruling deferred.
  //
  // Read-before-write (#3473, Arc Gate-0 Ruling A). The card reads the
  // current policy from `GET /api/bridge/operator/status` (its `allowlist`
  // carries every advisory field) and writes it back through
  // `POST /api/bridge/operator/advisory-allowlist`. That write is not a
  // patch: `operatorAdvisoryAllowlist` defaults an omitted `advisoryEnabled`
  // to `false` (persisting and auditing it), and every other field it is
  // sent replaces the stored one -- so a Save from a form that never showed
  // the stored values would silently disable the surface or reset the rate
  // limits and protected topics. Hence:
  //   - mount() reads; neither it nor load() ever POSTs.
  //   - Save (and every form control) stays disabled until the latest read
  //     succeeded, and is refused in code too, not only by the disabled
  //     button. Every control is also disabled while a save is in flight,
  //     so no edit can be accepted and then overwritten by its response.
  //   - Every Save sends every field, `advisoryEnabled` included, straight
  //     from a form painted from that read.
  //   - Reads, saves and Reset Loop Pause are serialized: one at a time,
  //     each holding a token taken before it dispatches (one gate,
  //     `tcAdvisoryOperationGate`), and every path handling its response runs
  //     only when that token still owns the in-flight slot. An
  //     automatic read never paints over unsaved edits.
  // A read that carries no allowlist is not a successful read: `gateway.
  // allowlist()` answers `null` until the bridge's own author/space/channel
  // allowlist is pinned, even when advisory values are stored -- painting
  // defaults there and letting Save send them would overwrite those values
  // unseen. The card treats that answer (from a read, a write or a reset)
  // as a failed read -- and likewise any allowlist that is partial or
  // malformed (`tcAdvisoryAllowlistProblem`): nothing is painted from it and
  // no missing field is defaulted.
  // Client-side checks mirror the route's own (integers, the reply length's
  // floor of 1, comma-free topics within 200 joined characters); the
  // route's validation stays authoritative and its 400 message is shown.
  // "Reset Loop Pause" (`POST /api/bridge/operator/advisory-loop-reset`)
  // never touches `advisoryEnabled` and works whether or not a read has
  // succeeded.

  /**
   * The card's numeric controls: id suffix, allowlist/body key, the route's
   * own minimum, and the label. No painted default: a response missing one
   * of these is not painted at all (`tcAdvisoryAllowlistProblem`).
   * @type {Array<{suffix: string, key: string, min: number, label: string}>}
   */
  const ADVISORY_NUMBER_FIELDS = [
    { suffix: 'AdvisoryMaxTurns', key: 'advisoryMaxConsecutiveTurns', min: 0,
      label: 'Consecutive AI-to-AI turn cap' },
    { suffix: 'AdvisoryAuthorHourlyCap', key: 'advisoryAuthorHourlyCap', min: 0,
      label: 'Per-author hourly reply cap' },
    { suffix: 'AdvisoryGlobalHourlyCap', key: 'advisoryGlobalHourlyCap', min: 0,
      label: 'Global hourly reply cap' },
    { suffix: 'AdvisoryReplyCooldown', key: 'advisoryReplyCooldownSeconds', min: 0,
      label: 'Reply cooldown (seconds)' },
    { suffix: 'AdvisoryMaxReplyLength', key: 'advisoryMaxReplyLength', min: 1,
      label: 'Max reply length (characters)' }
  ];

  /** The route's ceiling on the comma-joined protected-topics value. */
  const ADVISORY_TOPICS_MAX_JOINED = 200;

  /** `gateway.CHAT_ID`: the shape of every channel and author id the route accepts. */
  const ADVISORY_CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/;

  /**
   * Check that one authoritative answer carries a COMPLETE, valid advisory
   * policy before the card paints it or enables Save (PRR-A B1 on #3523).
   * Every field `gateway.allowlist()` returns for the advisory surface must
   * be present with the type and range the route itself enforces -- a
   * missing or malformed field is never filled with a default, because a
   * Save from a form holding a default would replace the stored value the
   * operator never saw.
   * @param {*} allowlist - `allowlist` from a read, a write's or a reset's response.
   * @returns {string|null} What is wrong, or null when the shape is complete and valid.
   */
  function tcAdvisoryAllowlistProblem(allowlist) {
    if (allowlist === null || allowlist === undefined) return 'no allowlist';
    if (typeof allowlist !== 'object' || Array.isArray(allowlist)) return 'allowlist is not an object';
    const a = allowlist;
    const has = (key) => Object.prototype.hasOwnProperty.call(a, key);
    const isId = (v) => typeof v === 'string' && ADVISORY_CHAT_ID.test(v);
    if (!has('advisoryChannelId') || (a.advisoryChannelId !== null && !isId(a.advisoryChannelId))) {
      return 'advisoryChannelId is missing or malformed';
    }
    if (!Array.isArray(a.advisoryAuthorIds) || !a.advisoryAuthorIds.every(isId)) {
      return 'advisoryAuthorIds is missing or malformed';
    }
    for (const key of ['advisoryEnabled', 'advisoryRequireMention']) {
      if (typeof a[key] !== 'boolean') return `${key} is missing or not true/false`;
    }
    for (const field of ADVISORY_NUMBER_FIELDS) {
      if (!Number.isInteger(a[field.key]) || a[field.key] < field.min) {
        return `${field.key} is missing or not a whole number of at least ${field.min}`;
      }
    }
    const topics = a.advisoryProtectedTopics;
    if (!Array.isArray(topics)
        || topics.some((t) => typeof t !== 'string' || !t.trim() || t.includes(','))
        || topics.join(',').length > ADVISORY_TOPICS_MAX_JOINED) {
      return 'advisoryProtectedTopics is missing or malformed';
    }
    return null;
  }

  /** Every form control the card disables until a read has succeeded. */
  const ADVISORY_FORM_SUFFIXES = ['AdvisoryChannelId', 'AdvisoryAuthorIds', 'AdvisoryRequireMention',
    'AdvisoryEnabled', 'AdvisoryProtectedTopics'].concat(ADVISORY_NUMBER_FIELDS.map((f) => f.suffix));

  /**
   * Markup for the Advisor policy card's static shell.
   * @param {string} p - Id prefix.
   * @returns {string}
   */
  function tcAdvisoryPolicyMarkup(p) {
    const numberInputs = ADVISORY_NUMBER_FIELDS.map((f) => `
      <label class="form-label" for="${p}${f.suffix}">${f.label}</label>
      <input type="number" class="form-input" id="${p}${f.suffix}" min="${f.min}" step="1" style="max-width:120px;">`).join('');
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
      </label>${numberInputs}
      <div class="form-hint">For the turn cap, both hourly caps and the cooldown, 0 means no limit.
        The max reply length is at least 1.</div>
      <label class="form-label" for="${p}AdvisoryProtectedTopics">Protected topics — Fleet Pack IP Shield (one per line, no commas, 200 characters in total)</label>
      <textarea class="form-input" id="${p}AdvisoryProtectedTopics" rows="3"></textarea>
      <label class="form-label">
        <input type="checkbox" id="${p}AdvisoryEnabled">
        Advisory surface enabled
      </label>
      <button type="button" class="btn btn-small advisory-policy-save" id="${p}AdvisorySaveBtn" disabled>Save</button>
      <button type="button" class="btn btn-small" id="${p}AdvisoryReloadBtn">Reload (discards unsaved edits)</button>
      <button type="button" class="btn btn-small" id="${p}AdvisoryLoopResetBtn">Reset Loop Pause</button>`;
  }

  /**
   * Read the card's form into a route body, applying the same checks the
   * route does. Pure over the values it is given, so the checks are
   * testable without a DOM.
   * @param {object} raw - Field values as the form holds them.
   * @param {string} raw.channelId
   * @param {string} raw.authorIds
   * @param {boolean} raw.requireMention
   * @param {boolean} raw.enabled
   * @param {string} raw.protectedTopics
   * @param {Object<string, string>} raw.numbers - Keyed by allowlist key.
   * @returns {{body: object}|{error: string}}
   */
  function tcAdvisoryPolicyBody(raw) {
    const body = {
      advisoryChannelId: String(raw.channelId || '').trim() || null,
      advisoryAuthorIds: String(raw.authorIds || '').split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
      advisoryEnabled: Boolean(raw.enabled),
      advisoryRequireMention: Boolean(raw.requireMention)
    };
    for (const f of ADVISORY_NUMBER_FIELDS) {
      const text = String((raw.numbers || {})[f.key] ?? '').trim();
      if (!/^\d+$/.test(text) || Number(text) < f.min) {
        return { error: `${f.label} must be a whole number of at least ${f.min}.` };
      }
      body[f.key] = Number(text);
    }
    const topics = String(raw.protectedTopics || '').split('\n').map((s) => s.trim()).filter(Boolean);
    if (topics.some((t) => t.includes(','))) {
      return { error: 'A protected topic may not contain a comma — put one topic per line.' };
    }
    if (topics.join(',').length > ADVISORY_TOPICS_MAX_JOINED) {
      return { error: `Protected topics, joined, must be at most ${ADVISORY_TOPICS_MAX_JOINED} characters.` };
    }
    body.advisoryProtectedTopics = topics;
    return { body };
  }

  /**
   * The Advisor policy card's operation gate: one in-flight slot plus the
   * token that owns it. `begin` refuses while the slot is held; `finish`
   * releases it only for the token that holds it, exactly once. There is
   * deliberately no other way to move either -- a token bump that left the
   * slot held would strand the card busy forever (PRR-A B1 on #3523).
   * @returns {{begin: function(string): number, finish: function(number): boolean, busy: function(): (string|null)}}
   */
  function tcAdvisoryOperationGate() {
    let inFlight = null;
    let generation = 0;
    return {
      /**
       * Take the slot.
       * @param {string} kind
       * @returns {number} A new token, or 0 when the slot is held.
       */
      begin(kind) {
        if (inFlight) return 0;
        inFlight = kind;
        generation++;
        return generation;
      },
      /**
       * Release the slot, if `token` holds it.
       * @param {number} token
       * @returns {boolean} True only for the holder's first finish.
       */
      finish(token) {
        if (!inFlight || token !== generation) return false;
        inFlight = null;
        return true;
      },
      /** @returns {string|null} The in-flight operation's kind, or null. */
      busy() { return inFlight; }
    };
  }

  /**
   * Create the Advisor policy card, bound to one surface.
   * @param {object} deps
   * @param {Document} [deps.doc]
   * @param {string} deps.rootId - Id of the element to render into.
   * @param {string} deps.prefix - Id prefix for this surface's controls.
   * @param {Function} deps.api - GET helper returning parsed JSON or null (read for `.lastError`).
   * @param {Function} [deps.apiMutate] - Mutating helper; without it save/reset are inert.
   * @returns {object} `{mount, load, save, resetLoopPause, loadState}`.
   */
  function tcCreateAdvisoryPolicyUi(deps) {
    const doc = deps.doc || global.document;
    const p = deps.prefix;
    const el = (suffix) => doc.getElementById(p + suffix);
    // 'idle' before mount, 'pending' while a read is in flight, 'ok' once
    // the latest read (or a write's own response) painted the form,
    // 'failed' when the latest read did not succeed.
    let loadState = 'idle';
    let dirty = false;
    // Operations are serialized (PRR-A W1 on #3523) through one gate: at
    // most one read, save or reset is in flight, each holds the token it
    // took BEFORE it dispatched, and every path handling its response --
    // paint, failure, status, unlock -- runs only when its own token finishes
    // it. Nothing outside the gate can move a token or the in-flight slot
    // (PRR-A B1: the controller exposes no such mutator).
    const gate = tcAdvisoryOperationGate();

    /**
     * Start one operation, if none is in flight, and lock the controls.
     * @param {string} kind - 'load', 'save' or 'reset'.
     * @returns {number} Its token, or 0 when another operation is in flight.
     */
    function _begin(kind) {
      const token = gate.begin(kind);
      if (token) _syncControls();
      return token;
    }

    /**
     * Finish the operation holding `token`.
     * @param {number} token
     * @returns {boolean} False when `token` does not own the in-flight slot:
     *   the caller must then do nothing at all with its response.
     */
    function _finish(token) {
      return gate.finish(token);
    }

    /**
     * Await one request helper call, turning a throw into a failed result so
     * that the token-gated finish below it always runs -- a helper that
     * threw would otherwise leave every control locked for good.
     * @param {Function} call - Returns the helper's promise.
     * @returns {Promise<{value: *, error: (string|null)}>}
     */
    async function _settle(call) {
      try {
        return { value: await call(), error: null };
      } catch (err) {
        // A request helper may reject with anything (a TypeError from fetch,
        // an abort); every such case means "no usable answer".
        return { value: null, error: (err && err.message) || String(err) };
      }
    }

    /**
     * Set one status line.
     * @param {string} text
     * @returns {void}
     */
    function _status(text) {
      const status = el('AdvisoryStatus');
      if (status) status.textContent = text;
    }

    /**
     * Append to the status line.
     * @param {string} text
     * @returns {void}
     */
    function _appendStatus(text) {
      const status = el('AdvisoryStatus');
      if (status) status.textContent += text;
    }

    /**
     * Enable the form and Save only while the form holds a successful read
     * and no operation is in flight. While a read, a save or a reset is
     * pending, every control -- fields, Save, Reload and Reset Loop Pause --
     * is disabled: an edit accepted then could be overwritten by that
     * operation's response (PRR-B B1 on #3523), and a second operation
     * could race it (PRR-A W1). The root carries `aria-busy` for the span.
     * @returns {void}
     */
    function _syncControls() {
      const busy = gate.busy() !== null;
      const editable = loadState === 'ok' && !busy;
      for (const suffix of ADVISORY_FORM_SUFFIXES) {
        if (el(suffix)) el(suffix).disabled = !editable;
      }
      if (el('AdvisorySaveBtn')) el('AdvisorySaveBtn').disabled = !editable;
      if (el('AdvisoryReloadBtn')) el('AdvisoryReloadBtn').disabled = busy;
      if (el('AdvisoryLoopResetBtn')) el('AdvisoryLoopResetBtn').disabled = busy;
      const root = doc.getElementById(deps.rootId);
      if (root) root.setAttribute('aria-busy', busy ? 'true' : 'false');
    }

    /**
     * Paint the form from one allowlist that `tcAdvisoryAllowlistProblem`
     * has already accepted -- never called otherwise, so it fills no defaults.
     * @param {object} a - A complete, valid advisory allowlist.
     * @param {boolean} [loopPaused] - `GET operator/status`'s `advisoryLoopPaused`, when known.
     * @returns {void}
     */
    function _paint(a, loopPaused) {
      if (el('AdvisoryChannelId')) el('AdvisoryChannelId').value = a.advisoryChannelId === null ? '' : a.advisoryChannelId;
      if (el('AdvisoryAuthorIds')) el('AdvisoryAuthorIds').value = a.advisoryAuthorIds.join('\n');
      if (el('AdvisoryRequireMention')) el('AdvisoryRequireMention').checked = a.advisoryRequireMention;
      for (const f of ADVISORY_NUMBER_FIELDS) {
        if (el(f.suffix)) el(f.suffix).value = String(a[f.key]);
      }
      if (el('AdvisoryProtectedTopics')) el('AdvisoryProtectedTopics').value = a.advisoryProtectedTopics.join('\n');
      if (el('AdvisoryEnabled')) el('AdvisoryEnabled').checked = a.advisoryEnabled;
      dirty = false;
      _status((a.advisoryEnabled ? `Advisory surface on (channel ${a.advisoryChannelId || '—'})` : 'Advisory surface off')
        + (loopPaused ? ' — loop paused' : ''));
    }

    /**
     * Take one authoritative answer (a read, a write's or a reset's
     * response): paint it and allow Save, or -- when it carries no
     * allowlist, or one that is partial or malformed -- fail closed without
     * painting anything from it. See this section's header comment.
     * @param {object|null} allowlist
     * @param {boolean} [loopPaused]
     * @returns {boolean} True when the form now holds a readable policy.
     */
    function _apply(allowlist, loopPaused) {
      if (allowlist === null || allowlist === undefined) {
        loadState = 'failed';
        _syncControls();
        _status('The advisory policy cannot be read back until the bridge\'s own allowlist (operator, server and '
          + 'channel) is set, so Save stays off — saving now could overwrite stored values unseen.');
        return false;
      }
      const problem = tcAdvisoryAllowlistProblem(allowlist);
      if (problem) {
        loadState = 'failed';
        _syncControls();
        _status(`The server's answer did not carry a complete advisory policy (${problem}), so nothing was `
          + 'shown from it and Save stays off. Use Reload to read it again.');
        return false;
      }
      loadState = 'ok';
      _paint(allowlist, loopPaused);
      _syncControls();
      return true;
    }

    /**
     * Read the current policy and paint it. Never mutates anything. Refused
     * (no request) while another operation is in flight.
     * @param {{discardEdits: boolean}} [opts] - `discardEdits` (the Reload
     *   button) repaints over unsaved edits; an automatic read does not.
     * @returns {Promise<boolean>} True when this read was applied.
     */
    async function load(opts) {
      const discardEdits = Boolean(opts && opts.discardEdits);
      if (dirty && !discardEdits) return false;
      const previous = loadState;
      const token = _begin('load');
      if (!token) return false;
      loadState = 'pending';
      _syncControls();
      _status('Reading the current policy…');
      const settled = deps.api ? await _settle(() => deps.api('/api/bridge/operator/status')) : { value: null, error: null };
      if (!_finish(token)) return false;
      const status = settled.value;
      if (dirty && !discardEdits) {
        // Edits began while this read was in flight: keep them, and keep
        // Save available only if the form already held a successful read.
        loadState = previous === 'ok' ? 'ok' : 'failed';
        _syncControls();
        _status('Kept your unsaved edits; the newer read was not applied. Use Reload to discard them.');
        return false;
      }
      if (!status) {
        loadState = 'failed';
        _syncControls();
        _status(`Could not read the current policy: ${settled.error || (deps.api && deps.api.lastError) || 'unknown error'}. `
          + 'Save stays off until a read succeeds — nothing here is safe to send. Use Reload to try again.');
        return false;
      }
      return _apply(status.allowlist, status.advisoryLoopPaused);
    }

    /**
     * Mount the shell, wire it, and start the first read.
     * @returns {boolean} True after the shell is present.
     */
    function mount() {
      const root = doc.getElementById(deps.rootId);
      if (!root) return false;
      if (!el('AdvisoryStatus')) {
        root.innerHTML = tcAdvisoryPolicyMarkup(p);
        for (const suffix of ADVISORY_FORM_SUFFIXES) {
          const control = el(suffix);
          if (control) {
            control.addEventListener('input', () => { dirty = true; });
            control.addEventListener('change', () => { dirty = true; });
          }
        }
        const saveBtn = el('AdvisorySaveBtn');
        if (saveBtn) saveBtn.addEventListener('click', () => save());
        const reloadBtn = el('AdvisoryReloadBtn');
        if (reloadBtn) reloadBtn.addEventListener('click', () => load({ discardEdits: true }));
        const resetBtn = el('AdvisoryLoopResetBtn');
        if (resetBtn) resetBtn.addEventListener('click', () => resetLoopPause());
        _syncControls();
        load();
      }
      return true;
    }

    /**
     * Save every field on the form — refused unless the form holds a
     * successful read.
     * @returns {Promise<boolean>} True on success.
     */
    async function save() {
      if (!deps.apiMutate || gate.busy()) return false;
      if (loadState !== 'ok') {
        _status('Save is off: the current policy has not been read successfully, so nothing here is safe to send.');
        return false;
      }
      const value = (suffix) => (el(suffix) && el(suffix).value) || '';
      const numbers = {};
      for (const f of ADVISORY_NUMBER_FIELDS) numbers[f.key] = value(f.suffix);
      const built = tcAdvisoryPolicyBody({
        channelId: value('AdvisoryChannelId'),
        authorIds: value('AdvisoryAuthorIds'),
        requireMention: Boolean(el('AdvisoryRequireMention') && el('AdvisoryRequireMention').checked),
        enabled: Boolean(el('AdvisoryEnabled') && el('AdvisoryEnabled').checked),
        protectedTopics: value('AdvisoryProtectedTopics'),
        numbers
      });
      if (built.error) {
        _status(built.error);
        return false;
      }
      const token = _begin('save');
      if (!token) return false;
      const settled = await _settle(() => deps.apiMutate('/api/bridge/operator/advisory-allowlist', 'POST', built.body));
      if (!_finish(token)) return false;
      const result = settled.value;
      if (!result) {
        _syncControls();
        _status((deps.api && deps.api.lastError) || settled.error || 'Could not save.');
        return false;
      }
      if (_apply(result.allowlist)) _appendStatus(' — saved.');
      return true;
    }

    /**
     * "Reset Loop Pause" (#2874): clear the advisory loop's own paused state.
     * Serialized with every read and save like any other operation, and
     * needs no successful read first. Repaints from the route's response
     * only when there are no unsaved edits.
     * @returns {Promise<boolean>} True on success.
     */
    async function resetLoopPause() {
      if (!deps.apiMutate) return false;
      const token = _begin('reset');
      if (!token) return false;
      const settled = await _settle(() => deps.apiMutate('/api/bridge/operator/advisory-loop-reset', 'POST', {}));
      if (!_finish(token)) return false;
      const result = settled.value;
      if (!result) {
        _syncControls();
        _status((deps.api && deps.api.lastError) || settled.error || 'Could not reset.');
        return false;
      }
      if (!dirty) {
        if (_apply(result.allowlist)) _appendStatus(' — loop pause reset.');
      } else {
        _syncControls();
        _status('Loop pause reset. Your unsaved edits were kept.');
      }
      return true;
    }

    return {
      mount, load, save, resetLoopPause,
      loadState: () => loadState,
      busy: () => gate.busy()
    };
  }

  global.tcBridgeSettingsUiMarkup = tcBridgeSettingsUiMarkup;
  global.tcBridgeReachProjectMarkup = tcBridgeReachProjectMarkup;
  global.tcBridgeNotificationPolicyItemMarkup = tcBridgeNotificationPolicyItemMarkup;
  global.tcBridgeChannelItemMarkup = tcBridgeChannelItemMarkup;
  global.tcCreateBridgeSettingsUi = tcCreateBridgeSettingsUi;
  global.tcAdvisoryPolicyMarkup = tcAdvisoryPolicyMarkup;
  global.tcAdvisoryPolicyBody = tcAdvisoryPolicyBody;
  global.tcAdvisoryAllowlistProblem = tcAdvisoryAllowlistProblem;
  global.tcAdvisoryOperationGate = tcAdvisoryOperationGate;
  global.tcCreateAdvisoryPolicyUi = tcCreateAdvisoryPolicyUi;
})(typeof window !== 'undefined' ? window : globalThis);
