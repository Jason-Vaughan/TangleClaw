'use strict';
/* ── TangleClaw v3 — Landing Page: UI & Interactions ── */
/* Rendering, modals, drawers, event bindings. Depends on landing.js. */

// ── Engine Dropdown Helper ──

/**
 * Known Claude Code engine-PROFILE variants — an operator's own extra
 * registered profile for Claude Code (its own `id`, sharing Claude's
 * `command` for wake/startup-dialog inheritance, #3132/A160) — that the
 * primary Settings Engine dropdown and the 3-phase Model/Effort picker treat
 * as plain `claude` rather than a 5th/6th selectable engine (Architect Ruling
 * A921, #3214: these are real, live on the operator's host — `~/.tangleclaw/
 * engines/claude-sonnet-reviewer.json` / `claude-fable-sprint.json` — not a
 * hypothetical). Each value is the Phase-2/3 default applied only when the
 * project does not already have its own explicit model/effort on record.
 * @type {Object<string, {model: string, effort: string}>}
 */
const LEGACY_CLAUDE_VARIANT_DEFAULTS = {
  'claude-sonnet-reviewer': { model: 'claude-sonnet-5', effort: 'high' },
  'claude-fable-sprint': { model: 'claude-fable-5-1', effort: 'high' }
};

/**
 * Normalize a stored engine id (plus whatever model/effort the project
 * already has) for the 3-phase picker — a known Claude Code variant
 * (`LEGACY_CLAUDE_VARIANT_DEFAULTS`) becomes plain `claude`, with its default
 * model/effort filled in only where the project has neither already (Ruling
 * A921, #3214). Every other engine id passes through unchanged.
 * @param {string} engineId
 * @param {string|null} model
 * @param {string|null} effort
 * @returns {{engine: string, model: (string|null), effort: (string|null)}}
 */
function normalizeLegacyEngineSelection(engineId, model, effort) {
  const legacy = LEGACY_CLAUDE_VARIANT_DEFAULTS[engineId];
  if (!legacy) return { engine: engineId, model, effort };
  return { engine: 'claude', model: model || legacy.model, effort: effort || legacy.effort };
}

/**
 * Build <option> HTML for an engine dropdown.
 * OpenClaw entries no longer appear here (#459) — connection-backed harnesses
 * are reached via the top-bar OpenClaw panel, not assigned as a project's LLM.
 * A project bound to an engine the server no longer lists (hidden or retired)
 * still renders its current selection so the settings modal never shows a
 * silently-wrong choice.
 * @param {object[]} engineList - Engines from state.engines
 * @param {string} selectedId - Currently selected engine ID
 * @returns {string} HTML string of <option> elements
 */
function buildEngineOptions(engineList, selectedId) {
  // Ruling A921 (#3214): a Claude Code variant profile keeps running real
  // sessions under its own id (it is never retired by this filter —
  // sessions, launches and quota bucketing all still resolve it normally,
  // lib/usage-windows.js's own `/^claude(?:-|$)/i` provider rule is
  // unaffected), it just does not get its own row in the picker.
  // Reassigns the parameters themselves (not new variable names) so the
  // call below still reads `tcBuildEngineOptions(engineList, selectedId,
  // esc)` verbatim — `test/engine-picker-gating.test.js` (outside this
  // car's file scope) pins that exact argument-list text.
  engineList = (Array.isArray(engineList) ? engineList : []).filter((e) => !Object.prototype.hasOwnProperty.call(LEGACY_CLAUDE_VARIANT_DEFAULTS, e && e.id));
  selectedId = Object.prototype.hasOwnProperty.call(LEGACY_CLAUDE_VARIANT_DEFAULTS, selectedId) ? 'claude' : selectedId;
  return tcBuildEngineOptions(engineList, selectedId, esc);
}

/**
 * Pick the engine a picker should open on.
 *
 * Mirrors `engines.resolveDefaultEngine` (`lib/engines.js`) for the cases a
 * picker can encounter: the configured engine when it is installed, otherwise
 * the first installed one, otherwise `''`. It exists because seeding a picker
 * straight from `config.defaultEngine` and POSTing that value short-circuits the
 * server's resolver entirely — the client hands over an explicit engine, so
 * `data.engine || resolveDefaultEngine(config)` never reaches its fallback and
 * a machine without that engine gets a project bound to it anyway.
 *
 * The unknown-id passthrough is deliberately NOT mirrored: that branch exists so
 * a server-side caller can report a typo by name, and a picker has no way to
 * render an engine it knows nothing about.
 *
 * @param {object[]} engineList - Engines from state.engines (carry `available`)
 * @param {string} configured - `config.defaultEngine`
 * @returns {string} Engine id, or '' when nothing is installed
 */
function resolvePickerEngine(engineList, configured) {
  return tcResolvePickerEngine(engineList, configured);
}

// ── Project Card Rendering ──

/**
 * Name of the project whose detail panel is open, or `null` for none.
 *
 * This is the source of truth, deliberately NOT the DOM. `renderProjects`
 * assigns `grid.innerHTML`, and the dashboard re-renders on a 10s poll, so a
 * panel appended to a card was destroyed within ten seconds of being opened —
 * a timer-driven dismissal in a project whose own render code states it does
 * not use them. Keying on state instead makes re-rendering idempotent: the
 * poll redraws the open panel rather than closing it.
 *
 * One at a time, matching the previous behaviour.
 *
 * @type {string|null}
 */
let openCardDetail = null;

/**
 * Name of the project whose "Next action" is expanded inside its open panel,
 * or `null`. Same reasoning as `openCardDetail`; a separate value because the
 * two disclosures nest and the inner one must be able to close on its own.
 *
 * @type {string|null}
 */
let openNextAction = null;

/**
 * Name of the project whose Peek panel is open, or `null` for none (#2121).
 *
 * Same reasoning as `openCardDetail`: the Peek panel used to be a DOM node
 * appended to the card and removed on toggle, so the 10s project poll's
 * `grid.innerHTML` replace destroyed it every cycle — it looked like a
 * timer-driven auto-close even though nothing explicitly closed it. Keying
 * on state instead makes the poll's re-render idempotent for Peek too.
 *
 * @type {string|null}
 */
let openPeekProject = null;

/**
 * Cached Peek output per project name, keyed so a stale in-flight fetch from
 * a since-closed or since-switched Peek never overwrites the current one.
 * `lines: null` with `loading: true` renders the "Loading…" state.
 * @type {Object<string, {lines: string[]|null, loading: boolean}>}
 */
let peekCache = {};

/**
 * Incremented on every Peek open (#2121). The `openPeekProject !==
 * name` guard alone passes on a close-then-reopen of the SAME project: if
 * the closed fetch resolves after the reopened one started, its name still
 * matches, so it can overwrite the newer request's cache with stale output.
 * Each open captures the generation at that moment; a response is applied
 * only if it is still the current generation, not just the current name.
 * @type {number}
 */
let peekGeneration = 0;

/**
 * Incremented on every `renderGroups()` call (#2092). A
 * `loadGroupDetail` call started by an older pass can resolve after a newer
 * `renderGroups()` has already run for the same group; this lets it tell
 * its own `pendingFoldKey` is superseded and skip honoring it, the same
 * concern `peekGeneration` guards for the Peek panel.
 * @type {number}
 */
let groupsRenderGeneration = 0;

function renderProjects() {
  // #3541 PRR-B: the Admin Fleet seat badges depend on `state.projects`,
  // which is still empty or stale the moment `refreshMasterDot()`'s own
  // one-shot paint ran at page load (before the first `loadProjects()` has
  // resolved) — without this, a seat painted "not yet started"/"offline"
  // from that empty snapshot never updates once real project data (or the
  // Advisor's own one-shot status) actually arrives. Cheap (no network,
  // reads already-known data) and safe to call on every project render,
  // including a pure filter/search re-render that touched no new data.
  // `typeof`-guarded the same way `openPeekProject` is just below (#1633
  // R5's own precedent, restated there): several isolated-lift test
  // harnesses run `renderProjects()` standalone from an explicit, closed
  // set of free variables and do not know about this one.
  if (typeof repaintAdminFleetSeats === 'function') repaintAdminFleetSeats();
  const grid = document.getElementById('cardsGrid');
  // The open card lists its stranded wraps; fetch them when its counts moved.
  if (openCardDetail) ensureStrandedItems(state.projects.find(p => p.name === openCardDetail));
  // Peek is state-driven (#2121), not DOM-appended, so this full re-render
  // keeps it open — but a fresh `.card-peek-content` node resets scrollTop to
  // 0, which would silently drag an operator mid-read back to the top every
  // poll. Carry the scroll position across the replace. typeof-guarded: see
  // the matching comment on `isPeekOpen` in renderCard — isolated-lift test
  // harnesses run this function standalone and don't know this variable
  // exists.
  const peekIsOpen = typeof openPeekProject !== 'undefined' && openPeekProject;
  const peekContentBefore = peekIsOpen ? document.querySelector('.card-peek-content') : null;
  const peekScrollTop = peekContentBefore ? peekContentBefore.scrollTop : null;
  const filtered = filterProjects();

  // The ROOT panel carries the "this list may be short" notice, so it is
  // rendered on EVERY path — including the empty ones. An empty list is the
  // worst case of #885, not an exemption from it: a projects directory that
  // could not be read, on a machine with nothing registered yet, produced
  // "No projects yet. Create your first project" — a definite and actionable
  // claim, and the wrong one.
  const rootHtml = renderRootPanel();

  // #3545: utility seats are not the operator's projects, so an install that
  // has only those still gets the "create your first project" invitation.
  const listed = typeof tcListableProjects === 'function' ? tcListableProjects(state.projects) : state.projects;

  if (listed.length === 0) {
    // Only the emptiness is in doubt, and only when the scan came up short.
    // With a complete scan this is still a genuinely empty machine and the
    // original invitation is exactly right.
    const scanNotice = tcScanNotice(state.projectsScan);
    const listIsShort = scanNotice !== null;
    grid.innerHTML = rootHtml + (listIsShort && scanNotice.pending
      // The first read since the server started is still under way (#4319):
      // not a failure, so no claim that the directory could not be read.
      ? `<div class="empty-state">
      <h2>Reading the projects directory</h2>
      <p>Nothing is registered yet, and the projects directory is still being read for the
      first time — its folders appear here when the read has finished.</p>
      <button class="btn btn-primary" onclick="openCreateModal()">+ Create Project</button>
    </div>`
      : listIsShort
      ? `<div class="empty-state">
      <h2>No projects could be listed</h2>
      <p>Nothing is registered yet, and the projects directory could not be read — so this
      may not be the whole picture. The reason is above.</p>
      <button class="btn btn-primary" onclick="openCreateModal()">+ Create Project</button>
    </div>`
      : `<div class="empty-state">
      <h2>No projects yet</h2>
      <p>Create your first project to get started with AI-assisted development.</p>
      <button class="btn btn-primary" onclick="openCreateModal()">+ Create Project</button>
    </div>`);
    return;
  }

  if (filtered.length === 0) {
    grid.innerHTML = rootHtml + `<div class="empty-state">
      <p>No projects match your filter.</p>
    </div>`;
    return;
  }

  // Archived projects section (collapsed by default)
  const archived = listed.filter(p => p.archived);
  let archivedHtml = '';
  if (archived.length > 0) {
    // #3515: kept open across the poll's re-render, and opening it refreshes
    // the archived list (the poll otherwise refreshes it only occasionally).
    archivedHtml = `<details class="archived-section"${state.archivedViewOpen ? ' open' : ''} ontoggle="onArchivedSectionToggle(this)">
      <summary class="archived-section-header">${archived.length} archived project${archived.length !== 1 ? 's' : ''}</summary>
      <div class="archived-section-list">${archived.map(renderCard).join('')}</div>
    </details>`;
  }

  grid.innerHTML = rootHtml + filtered.map(renderCard).join('') + archivedHtml;
  if (peekIsOpen && peekScrollTop !== null) {
    const peekContentAfter = document.querySelector('.card-peek-content');
    if (peekContentAfter) peekContentAfter.scrollTop = peekScrollTop;
  }
}

/**
 * The Archived section was opened or closed (#3515). Remembers it, so the
 * poll's re-render keeps it as the operator left it, and refreshes the
 * archived list on open. A toggle that matches what is remembered (the
 * re-render itself re-opening it) does nothing, so this cannot loop.
 * @param {HTMLDetailsElement} el
 * @returns {void}
 */
function onArchivedSectionToggle(el) {
  const open = Boolean(el && el.open);
  if (open === Boolean(state.archivedViewOpen)) return;
  state.archivedViewOpen = open;
  if (open && typeof loadProjects === 'function') loadProjects();
}

/**
 * Render the ROOT directory panel, including the notice row that appears when
 * the projects list is short.
 *
 * The count says "total" only when the scan actually completed. A directory
 * that could not be read produces a shorter list, and calling that shorter
 * number the total asserts a completeness the server explicitly did not claim —
 * the silent half of #885.
 *
 * The notice is always present while the condition holds and carries no
 * dismissal: it describes the CURRENT poll, so it must clear itself when the
 * read recovers rather than be dismissed into a lie. That also keeps it free of
 * any timer-driven lifecycle, which this project does not use.
 *
 * @returns {string} HTML for the panel, or '' when no projects directory is set.
 */
function renderRootPanel() {
  if (!state.config || !state.config.projectsDir) return '';
  const listed = typeof tcListableProjects === 'function' ? tcListableProjects(state.projects) : state.projects;
  const nonArchived = listed.filter(p => !p.archived);
  const totalCount = nonArchived.length;
  const registered = nonArchived.filter(p => p.registered !== false).length;

  const notice = tcScanNotice(state.projectsScan);
  const countLabel = notice
    ? `${registered} registered / ${totalCount} listed`
    : `${registered} registered / ${totalCount} total`;

  let noticeHtml = '';
  if (notice) {
    // The glyph is paired with text, never carrying the meaning alone — the
    // accessibility floor this project holds is that an error is never
    // communicated by colour (or by a coloured glyph) on its own.
    const glyph = notice.kind === 'info' ? '&#8505;' : '&#9888;';
    const remedyHtml = notice.remedy
      ? `<span class="root-notice-remedy">${esc(notice.remedy)}</span>`
      : '';
    // How far the walk got, when it reported that. Only a cut-off knows this,
    // and it turns "the list is short" into something the operator can size.
    const listedHtml = notice.listed !== null
      ? `<span class="root-notice-listed">${notice.listed} unregistered folder${notice.listed === 1 ? '' : 's'} were checked before the cut-off.</span>`
      : '';
    // Deliberately NOT an aria-live region. The dashboard rebuilds this whole
    // grid every ten seconds, so `role="status"` would re-announce the same
    // sentence to a screen reader on every poll for as long as the condition
    // lasts. It is persistent page content in document order, right under the
    // ROOT line it qualifies, and the glyph is decorative because the text
    // beside it carries the entire meaning.
    noticeHtml = `<div class="root-notice root-notice-${notice.kind}">
      <span class="root-notice-glyph" aria-hidden="true">${glyph}</span>
      <span class="root-notice-body">
        <span class="root-notice-text">${esc(notice.why)}</span>
        ${listedHtml}
        ${remedyHtml}
      </span>
    </div>`;
  }

  // The amber border means "something needs looking at". A truncated walk does
  // not, so it gets the notice row without recolouring the whole panel.
  const degradedClass = notice && notice.kind === 'warn' ? ' root-panel-degraded' : '';

  return `<div class="root-panel${degradedClass}">
    <div class="root-panel-line">
      <span class="root-label">ROOT</span>
      <span class="root-path" data-tc-private>${esc(state.config.projectsDir)}</span>
      <span class="root-count">${countLabel}</span>
    </div>
    ${noticeHtml}
  </div>`;
}

/**
 * The tooltip text for a degraded-read record: the reason, then the remedy.
 *
 * One helper because every surface that can show one wants the same joined
 * sentence, and four hand-written copies of the same `filter(Boolean).join(' ')`
 * is how they drift.
 *
 * @param {{why: string|null, remedy: string|null}} record - A degraded-read record.
 * @returns {string} Escaped text for a `title` attribute.
 */
function degradedTooltip(record) {
  return esc([record.why, record.remedy].filter(Boolean).join(' '));
}

/**
 * Render the "this folder could not be read" badge, or '' when it was.
 *
 * Shared by the registered and unregistered cards for the same reason
 * `renderGitBadge` below is: a badge duplicated across both renderers is one a
 * later fix updates in only one place.
 *
 * @param {object} project - Project data carrying the `unreadable` trio.
 * @returns {string} HTML for the badge, or '' when the folder was readable.
 */
function renderUnreadableBadge(project) {
  const unreadable = tcUnreadableNotice(project);
  if (!unreadable) return '';
  return `<span class="badge badge-unreadable" data-tc-private-title title="${degradedTooltip(unreadable)}">&#9888; unreadable</span>`;
}

/**
 * Render the engine API error badge for a project card (#261).
 *
 * The engine's provider answered a 4xx/5xx and the engine printed it into its
 * pane and carried on; the card otherwise looks healthy. The server records
 * the error while a matching line is in the pane's captured tail, so this
 * renders only from a LIVE session's `lastEngineError` — a session the server
 * could not confirm has no reading to draw.
 *
 * @param {object} project - Project data carrying an optional `session`.
 * @returns {string} HTML for the badge, or '' when there is no recorded error.
 */
function renderEngineErrorBadge(project) {
  const session = project && project.session;
  const err = session && session.active === true ? session.lastEngineError : null;
  if (!err) return '';
  const status = Number.isFinite(Number(err.status)) ? `HTTP ${Number(err.status)}` : 'error';
  const detail = [err.type, err.message].filter(Boolean).join(': ');
  const tooltip = `Engine API error — ${status}${detail ? `. ${detail}` : ''}`;
  return `<span class="badge badge-engine-error" title="${esc(tooltip)}">&#9888; ${esc(status)}</span>`;
}

/**
 * The card badge for a live session waiting at an engine startup dialog
 * (#2128): Claude Code's "do you trust this folder?", say. TangleClaw types
 * nothing into it, so until the operator answers it in the session the launch
 * goes nowhere, and without this the card looks like a session at work.
 * @param {object} project - Project data carrying an optional `session`.
 * @returns {string} HTML for the badge, or '' when no dialog is recorded.
 */
function renderLaunchBlockerBadge(project) {
  const session = project && project.session;
  const b = session && session.active === true ? session.launchBlocker : null;
  if (!b || !b.code) return '';
  const label = b.label || 'startup dialog';
  const tooltip = `Waiting at the engine's ${label} (${b.code}). Nothing has been typed into it. ${b.meaning || 'Open the session and answer it.'}`;
  return `<span class="badge badge-engine-error" title="${esc(tooltip)}">&#9888; needs you: ${esc(label)}</span>`;
}

/**
 * The card badge for a session whose launch has not reached READY yet
 * (#1633 R2 Fix 4): "Starting — step X of 4" while it steps through its
 * launch sequence, or "Needs attention" once it owes a recovery, a damaged
 * handoff, or has no bound launch sequence at all. A session held because its
 * model is not verified gets "Model not verified" and, in its tooltip, how to
 * clear that: it can be READY and otherwise look well (#4240). The same `startupReadiness`
 * the session page's own banner reads, so the project card and the session it
 * opens never disagree about whether ordinary work is admitted yet.
 * @param {object} project - Project data carrying an optional `session`.
 * @returns {string} HTML for the badge, or '' once ready (or with no reading at all).
 */
function renderStartupReadinessBadge(project) {
  const session = project && project.session;
  const readiness = session && session.startupReadiness;
  if (!readiness || readiness.state === 'ready') return '';
  const unverified = readiness.blocker === 'model-unverified';
  const label = readiness.state === 'starting' ? (readiness.step || 'Starting') : unverified ? 'Model not verified' : 'Needs attention';
  const title = unverified ? `${label}. Nothing is typed into this session until it is: open the session and press Re-verify. If another model is running, relaunch it.` : label;
  return `<span class="badge badge-startup-readiness" title="${esc(title)}">${esc(label)}</span>`;
}

/**
 * The card's session status dot.
 *
 * Four outcomes where there used to be three. Each is a distinct SHAPE, not a
 * hue: the solid dot, the `?` glyph, the pinwheel's blades. That is what makes
 * them survive `prefers-reduced-motion` — which disables every animation
 * globally in `style.css` — and a screenshot, which has no animation either. An
 * operator who cannot distinguish the colours must still tell the states apart,
 * which is the same reason the unknown dot carries a glyph rather than a hue.
 *
 * UNKNOWN OUTRANKS WRAPPING, and that order is the decision rather than an
 * accident of the branch order. The two reads are independent: the wrap-run
 * registry answers from the server process whether or not tmux answered, so a
 * card can genuinely be both at once. The unknown wins because it is the rarer
 * state and the only one carrying a remedy the operator can act on — and a wrap
 * that is running will still be running on the next poll, once tmux replies.
 *
 * Its own function so a test can RUN it rather than read its source: a guard
 * over rendered markup passes happily against a dead branch (#885).
 *
 * @param {object} project - An enriched project from `GET /api/projects`.
 * @returns {string} HTML for one `<span class="status-dot ...">`.
 */
function renderStatusDot(project) {
  const liveness = tcSessionLiveness(project);
  if (liveness === 'unknown') {
    return `<span class="status-dot unknown" title="${degradedTooltip(tcSessionRead(project))}">`
      + `<span class="status-dot-glyph" aria-hidden="true">?</span></span>`;
  }
  if (liveness === 'live' && tcSessionWrapping(project)) {
    const step = tcSessionWrapStep(project);
    const stepText = step ? ` — ${esc(step)}` : '';
    return `<span class="status-dot wrapping" role="img"`
      + ` aria-label="Wrap running${stepText}" title="Wrap running${stepText}"></span>`;
  }
  // A wrap that was claimed and never settled (#1314). Gated on `live` like the
  // running case above, and deliberately so even though a wrap pipeline lives
  // in the server process and outlives its pane: when tmux says the session is
  // gone, "No active session" is the more urgent fact, and a card cannot lead
  // with two. The payload still carries `stale` for a reader that wants both.
  //
  // The same pinwheel, stopped: the blades already carry "a wrap" without the spin, so freezing
  // them says the wrap stopped moving in the one visual the operator already
  // reads that way. Colour is not doing the work alone — the detail row below
  // names it in words, which is also the only one of the two a touch operator
  // can reach.
  if (liveness === 'live' && tcSessionWrapStale(project)) {
    const step = tcSessionWrapStep(project);
    const stepText = step ? ` — ${esc(step)}` : '';
    const label = `Wrap stalled${stepText}`;
    return `<span class="status-dot wrap-stalled" role="img"`
      + ` aria-label="${label}" title="${label}"></span>`;
  }
  if (liveness === 'live') {
    return `<span class="status-dot active" title="Session active"></span>`;
  }
  return `<span class="status-dot" title="No active session"></span>`;
}

/**
 * Render the git branch badge for a project card.
 *
 * Shared by the registered and unregistered cards. They each had their own copy
 * of this markup, which is how a fix to one silently left the other reporting a
 * repository it could not read as clean.
 *
 * A working tree whose state could not be established renders `?` rather than
 * the dirty marker's absence. Absence of the marker means clean, and drawing an
 * unestablished read that way is the defect #891 removed from the payload.
 *
 * @param {object} project - Project data carrying an optional `git`.
 * @returns {string} HTML for the badge, or '' when not a repository.
 */
function renderGitBadge(project) {
  const dirtyState = tcGitDirtyState(project.git);
  if (dirtyState === null) return '';
  const read = tcGitRead(project.git);
  let marker = '';
  if (dirtyState === 'dirty') {
    marker = '<span class="git-dirty"></span>';
  } else if (dirtyState === 'unknown') {
    marker = '<span class="git-unknown" aria-hidden="true">?</span>';
  }
  // The tooltip is the only place the cause fits on a compact card; the `?`
  // glyph is what makes the state visible without it, so meaning never rests on
  // hover alone.
  const title = read.known ? '' : ` title="${degradedTooltip(read)}"`;
  const cls = dirtyState === 'unknown' ? 'badge badge-git badge-git-unknown' : 'badge badge-git';
  return `<span class="${cls}"${title}>${esc(project.git.branch)}${marker}</span>`;
}

function renderCard(project) {
  // Unregistered project — show muted style with Attach button
  if (project.registered === false) {
    return renderUnregisteredCard(project);
  }

  // Archived project — show muted style with Unarchive button
  if (project.archived) {
    return renderArchivedCard(project);
  }

  // `hasSession` still drives every ACTION on this card, and still treats an
  // unknown as not-live. That is deliberate: launching, peeking and killing all
  // need a tmux server that answers, and the one that did not answer is the
  // reason this state exists. `launchSession` refuses honestly in that case, so
  // the button leads somewhere truthful. Only the DISPLAY knows the fuller set
  // of states, and it reads them itself in `renderStatusDot`.
  const hasSession = project.session && project.session.active;
  const sessionClass = hasSession ? ' has-session' : '';
  const n = esc(project.name);
  const nArg = jsArg(project.name);

  /**
   * The dashboard's own unforgeable, project-bound, expiring, single-use
   * launch-intent token (#2124, PRR-A finding C5) — nested here, not a
   * sibling in this file or a call into `landing.js`, because several test
   * files lift `renderCard`'s own declaration text in isolation to test it
   * (test/card-detail-disclosure, test/degraded-reads-frontend,
   * test/stranded-wraps-ui, test/awareness-observability,
   * test/inline-handler-args), so any dependency outside this declaration
   * is invisible to them. See `consumeLaunchQueryParam` in `landing.js` for
   * the full CSRF rationale and the matching nested copy that validates
   * this token. Project-bound (keyed by name, not one dashboard-wide value)
   * so consuming one project's intent can't be confused with, or
   * invalidate, another's; expiring (5 minutes) so a forgotten tab's stale
   * Launch link can't still fire a launch days later. `crypto.randomUUID`
   * is secure-context-only (HTTPS or localhost) — this product's own
   * "direct ingress" mode supports plain HTTP from a non-localhost browser
   * (SECURITY.md), where it is simply absent. `renderCard` runs it for
   * every not-yet-active project on every render, so an uncaught throw
   * here would abort the whole card grid, not just this one link — caught
   * the same defensive way the adjacent `localStorage` calls already are.
   * `crypto.randomUUID` is secure-context-only, but `crypto.getRandomValues`
   * is not — it is available on this product's documented plain-HTTP
   * direct-ingress deployments too — so that is the fallback, rather than
   * silently disabling the one-click new-tab launch on a supported
   * deployment. `null` (both unavailable) means no token could be minted;
   * the caller omits `&intent=` entirely rather than embedding an empty
   * one, and `consumeLaunchQueryParam()` already treats an absent `intent`
   * as a no-op, so this still fails safe in that last-resort case.
   * @param {string} projectName
   * @returns {string|null}
   */
  function getLaunchIntentToken(projectName) {
    const key = `tc_launchIntent:${projectName}`;
    const ttlMs = 5 * 60 * 1000;
    let record = null;
    try {
      const raw = localStorage.getItem(key);
      if (raw) record = JSON.parse(raw);
    } catch (e) { /* ignore */ }
    if (record && typeof record.token === 'string' && typeof record.mintedAt === 'number' &&
        (Date.now() - record.mintedAt) < ttlMs) {
      return record.token;
    }
    let token = null;
    try {
      token = crypto.randomUUID();
    } catch (e) {
      try {
        token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
      } catch (e2) {
        return null;
      }
    }
    try { localStorage.setItem(key, JSON.stringify({ token, mintedAt: Date.now() })); } catch (e) { /* ignore */ }
    return token;
  }

  const versionBadge = project.git && project.git.latestTag
    ? `<span class="badge badge-version">${esc(project.git.latestTag)}</span>`
    : '';

  const gitBadge = renderGitBadge(project);

  const engineBadge = project.engine
    ? (() => {
        const es = state.modelStatus[project.engine.id];
        const dot = es ? `<span class="engine-status-dot engine-status-${es.status}"></span>` : '';
        const pillClass = es && es.status !== 'operational' ? `engine-pill-${es.status}` : '';
        const tt = es
          ? (es.error ? `Status unknown: ${esc(es.error)}` : esc((es.message || es.status).replace(/_/g, ' ')))
          : '';
        return `<span class="badge badge-engine ${pillClass}" title="${tt}">${dot}${esc(project.engine.name)}</span>`;
      })()
    : '';

  const engineErrorBadge = renderEngineErrorBadge(project);
  const launchBlockerBadge = renderLaunchBlockerBadge(project);
  // Guarded like the other optional-lift seams in this file (#1633 R5):
  // test/card-detail-disclosure.test.js lifts renderCard in isolation without
  // also lifting renderStartupReadinessBadge, so an unguarded call there is an
  // undeclared-identifier throw rather than a missing badge.
  const startupReadinessBadge = typeof renderStartupReadinessBadge === 'function' ? renderStartupReadinessBadge(project) : '';

  // Group badges
  const groupBadges = (project.groups || []).map(g =>
    `<span class="badge badge-group" title="${esc(g.name)}: ${g.docCount || 0} shared doc${(g.docCount || 0) !== 1 ? 's' : ''}">${esc(g.name)}</span>`
  ).join('');

  // Eval audit badge
  const auditBadge = project.evalAudit && project.evalAudit.enabled
    ? (() => {
        const incidents = project.evalAudit.openIncidents || 0;
        const incidentPill = incidents > 0
          ? `<span class="badge-anomaly" title="${incidents} open incident${incidents !== 1 ? 's' : ''}">${incidents}</span>`
          : '';
        return `<span class="badge badge-audit" title="Eval Audit active${incidents ? ` — ${incidents} open incident${incidents !== 1 ? 's' : ''}` : ''}"><span class="audit-dot"></span>Audit${incidentPill}</span>`;
      })()
    : '';

  // Legacy-governance badge (#353) — only the one actionable state renders, to
  // avoid badge noise. A vendored hook still works but predates the V2 plugin,
  // so the project is a migration candidate. Self-clears once it migrates.
  // `ungoverned` is deliberately silent: a project with no Prawduct governance
  // is an ordinary project, not a fault.
  const driftBadge = project.governanceState === 'governed-vendored'
    ? `<span class="badge badge-drift" title="Legacy governance: this project runs a vendored Prawduct hook rather than the V2 plugin. Open Info to migrate it.">&#9888; legacy governance</span>`
    : '';

  const awarenessBadge = renderAwarenessBadge(project);
  const strandedBadge = renderStrandedBadge(project);
  const githubBadge = renderStrandedGithubBadge(project);
  const sessionHealthBadge = renderSessionHealthBadge(project);

  const statusDot = renderStatusDot(project);

  // A project whose own folder did not answer is listed WITHOUT its git, engine
  // and version detail — so the card's other badges are absent for a reason the
  // card would otherwise not give. This is that reason.
  const unreadableBadge = renderUnreadableBadge(project);

  // The card is the control that opens the panel, but it never said so: there
  // is no hover rule on it, and the one visibly "info"-shaped button in the row
  // (`i`) opens the Settings MODAL instead. On a touch device, where there is
  // no hover to discover, that left no affordance at all. The chevron is the
  // marker, and it sits after the buttons so it is not read as another one.
  const isOpen = openCardDetail === project.name;
  const openClass = isOpen ? ' is-open' : '';
  // typeof-guarded (not a bare reference, unlike openCardDetail above):
  // several isolated-lift test harnesses run renderCard() as standalone
  // source with an explicit, closed set of free variables they stub, and
  // don't know about this one — a bare reference is a ReferenceError there,
  // not just a wrong answer. Those harnesses can't set openPeekProject at
  // all, so this evaluates to false for them exactly as intended.
  const isPeekOpen = typeof openPeekProject !== 'undefined' && openPeekProject === project.name;

  return `<article class="project-card compact${sessionClass}${openClass}" tabindex="0"
    aria-expanded="${isOpen}"
    onclick="toggleCardDetail(${nArg})" onkeydown="if(event.key==='Enter')toggleCardDetail(${nArg})">
    <div class="card-row">
      ${statusDot}
      <span class="card-name" title="${n}">${n}</span>
      ${unreadableBadge}
      ${versionBadge}
      ${gitBadge}
      ${engineBadge}
      ${engineErrorBadge}
      ${launchBlockerBadge}
      ${startupReadinessBadge}
      ${groupBadges}
      ${auditBadge}
      ${driftBadge}
      ${awarenessBadge}
      ${strandedBadge}
      ${githubBadge}
      ${sessionHealthBadge}
      <span class="card-row-actions">
        ${hasSession
          ? `<a class="btn btn-compact btn-launch" data-project-name="${n}" href="/session/${encodeURIComponent(project.name)}" onclick="event.preventDefault(); event.stopPropagation(); launchProject(${nArg})">Open</a>`
          : (() => {
              // The intent token rides in the URL FRAGMENT, not the query
              // string (Critic note): a fragment is never sent to the
              // server, so the token never reaches access/server logs —
              // only the query-string `launch` param (just the project
              // name) does. No token could be minted (e.g. crypto.randomUUID
              // absent in an insecure context) — omit the fragment entirely
              // rather than embed an empty one; consumeLaunchQueryParam()
              // already treats an absent intent as a no-op, so this fails safe.
              const launchIntentToken = getLaunchIntentToken(project.name);
              const intentFragment = launchIntentToken ? `#intent=${encodeURIComponent(launchIntentToken)}` : '';
              return `<a class="btn btn-compact btn-launch" data-project-name="${n}" href="/?launch=${encodeURIComponent(project.name)}${intentFragment}" onclick="event.preventDefault(); event.stopPropagation(); launchProject(${nArg})">Launch</a>`;
            })()}
        ${hasSession ? `<button class="btn btn-compact btn-icon-tiny" onclick="event.stopPropagation(); openPeekFromCard(${nArg})" title="Peek">&#128065;</button>` : ''}
        ${hasSession ? `<button class="btn btn-compact btn-icon-tiny btn-kill-card" onclick="event.stopPropagation(); openKill(${nArg})" title="Kill session">&#9632;</button>` : ''}
        <button class="btn btn-compact btn-icon-tiny" onclick="event.stopPropagation(); openHistory(${nArg})" title="Session history &amp; search">&#128269;</button>
        <button class="btn btn-compact btn-icon-tiny" onclick="event.stopPropagation(); openSettings(${nArg})" title="Info">i</button>
        ${!hasSession ? `<button class="btn btn-compact btn-icon-tiny btn-detach-subtle" onclick="event.stopPropagation(); archiveProjectUI(${nArg})" title="Archive project">&#128451;</button>` : ''}
        <button class="btn btn-compact btn-icon-tiny btn-detach-subtle" onclick="event.stopPropagation(); openDetach(${nArg})" title="Detach from TangleClaw">&#8856;</button>
        <button class="btn btn-compact btn-icon-tiny btn-danger-subtle" onclick="event.stopPropagation(); openDelete(${nArg})" title="Delete project">&times;</button>
      </span>
      <span class="card-chev" aria-hidden="true">&#9662;</span>
    </div>
    ${isOpen ? renderCardDetail(project) : ''}
    ${isPeekOpen ? renderCardPeek(project) : ''}
  </article>`;
}

/**
 * The inline Peek panel for a card (#2121). Rendered from `openPeekProject`
 * and `peekCache` rather than appended to the DOM, so a `renderProjects()`
 * re-render — including the 10s project poll — redraws it instead of
 * destroying it.
 * @param {object} project
 * @returns {string} HTML for the Peek panel.
 */
function renderCardPeek(project) {
  const cached = typeof peekCache !== 'undefined' ? peekCache[project.name] : undefined;
  const content = !cached || cached.loading
    ? 'Loading…'
    : (cached.lines ? cached.lines.join('\n') : 'No output available');
  return `<div class="card-peek" data-project="${esc(project.name)}">
    <pre class="card-peek-content">${esc(content)}</pre>
  </div>`;
}

function renderUnregisteredCard(project) {
  const n = esc(project.name);
  const nArg = jsArg(project.name);
  const gitBadge = renderGitBadge(project);
  const unreadableBadge = renderUnreadableBadge(project);

  return `<article class="project-card compact unregistered" tabindex="0">
    <div class="card-row">
      <span class="status-dot unregistered"></span>
      <span class="card-name card-name-muted" title="${n}">${n}</span>
      ${unreadableBadge}
      ${gitBadge}
      <span class="card-row-actions">
        <button class="btn btn-compact btn-attach" onclick="event.stopPropagation(); attachProject(${nArg})">Attach</button>
      </span>
    </div>
  </article>`;
}

/**
 * Render an archived project card with muted styling and Unarchive button.
 * @param {object} project - Project data
 * @returns {string} HTML
 */
function renderArchivedCard(project) {
  const n = esc(project.name);
  const nArg = jsArg(project.name);
  return `<article class="project-card compact archived" tabindex="0">
    <div class="card-row">
      <span class="status-dot archived"></span>
      <span class="card-name card-name-muted" title="${n}">${n}</span>
      <span class="badge badge-archived">archived</span>
      <span class="card-row-actions">
        <button class="btn btn-compact" onclick="event.stopPropagation(); unarchiveProject(${nArg})">Unarchive</button>
        <button class="btn btn-compact btn-icon-tiny btn-danger-subtle" onclick="event.stopPropagation(); openDelete(${nArg})" title="Delete project">&times;</button>
      </span>
    </div>
  </article>`;
}

/**
 * The Session row's value in the card detail.
 *
 * Pure, and separate from `toggleCardDetail`, because that function reaches for
 * the DOM and this is the part with the outcomes worth testing directly.
 *
 * @param {object} project - Project data.
 * @returns {string} HTML for the detail value.
 */
function renderSessionDetail(project) {
  const liveness = tcSessionLiveness(project);
  if (liveness === 'live') {
    // The wrap's step and elapsed reach the operator HERE, not only in the dot's
    // tooltip. A `title` needs a hover, and the ratified primary client is
    // iPhone Safari, where there is none — so a tooltip is the one surface a
    // touch operator can never reach. The unknown state already says its piece
    // in this row for the same reason.
    if (tcSessionWrapping(project)) {
      const step = tcSessionWrapStep(project);
      const elapsed = tcSessionWrapElapsed(project);
      return `<span class="detail-wrapping">Wrapping</span>`
        + (step ? ` — ${esc(step)}` : '')
        + (elapsed ? ` <span class="detail-remedy">${esc(elapsed)}</span>` : '');
    }
    // The wedged case says so in words. This row is the one surface with room
    // to explain, and the one a touch operator can reach at all — so it, not
    // the dot's tooltip, is what has to carry "this stopped" (#1314).
    if (tcSessionWrapStale(project)) {
      const step = tcSessionWrapStep(project);
      const elapsed = tcSessionWrapElapsed(project);
      // "started Nm ago", not "no progress for Nm": the number is the run's age
      // from `startedAt`, and the registry stores no per-event timestamp, so
      // time-since-last-progress is not a fact available here. A run that
      // emitted at minute 39 and wedged a minute ago would have mis-dated the
      // wedge by 40 minutes and sent triage after the wrong cause.
      return `<span class="detail-wrap-stalled">Wrap stalled</span>`
        + (step ? ` — ${esc(step)}` : '')
        + (elapsed ? ` <span class="detail-remedy">started ${esc(elapsed)} ago</span>` : '');
    }
    return `Active since ${esc(project.session.startedAt || '')}`;
  }
  if (liveness === 'none') return 'No active session';
  // The detail row is the one surface with room to say WHY, so it names the
  // cause rather than only marking it.
  const read = tcSessionRead(project);
  return `<span class="detail-unknown">Unknown</span> — ${esc(read.why)}`
    + (read.remedy ? ` <span class="detail-remedy">${esc(read.remedy)}</span>` : '');
}

/**
 * The Git row's value in the card detail.
 *
 * A working tree that could not be read is named as unknown rather than left to
 * the reader's assumption — the bare branch name with no "(dirty)" is how a
 * clean repository has always been drawn.
 *
 * @param {object} project - Project data.
 * @returns {string} HTML for the detail value.
 */
function renderGitDetail(project) {
  const dirtyState = tcGitDirtyState(project.git);
  if (dirtyState === null) return 'Not a git repo';
  const suffix = dirtyState === 'dirty'
    ? ' (dirty)'
    : (dirtyState === 'unknown' ? ' (working tree unknown)' : '');
  let info = `${esc(project.git.branch)}${suffix}`;
  const read = tcGitRead(project.git);
  if (!read.known) {
    info += ` — <span class="detail-unknown">${esc(read.why)}</span>`
      + (read.remedy ? ` <span class="detail-remedy">${esc(read.remedy)}</span>` : '');
  }
  return info;
}

/**
 * The card-row awareness badge (ambient-awareness Chunk 05). Only the red
 * state renders, matching the badge-noise rule the other badges follow: a
 * project whose LATEST session shows no evidence of awareness — no delivery
 * observed, no tc invocation — is the state that hid for 12 days in August
 * 2026, and it must be visible without opening anything. The glyph pairs with
 * text, never colour alone.
 * @param {object} project - Project data.
 * @returns {string} HTML for the badge, or ''.
 */
function renderAwarenessBadge(project) {
  const aw = state.awareness && state.awareness[project.id];
  const latest = aw && aw.sessions && aw.sessions[0];
  if (!latest || latest.state !== 'unaware') return '';
  return `<span class="badge badge-unaware" title="${esc(latest.basis)}">&#9888; unaware</span>`;
}

/**
 * The card badge for stranded wraps that hold the next launch (#1541): pushed
 * wrap branches with no pull request that nobody has acknowledged. Older
 * (grandfathered) and acknowledged items never count, so a card shows the
 * badge exactly when a launch would be refused.
 * @param {object} project - Project data with `stranded` counts
 * @returns {string} Badge HTML, or ''
 */
function renderStrandedBadge(project) {
  const blocking = project.stranded && project.stranded.blocking;
  if (!blocking) return '';
  const title = `${blocking} wrap branch${blocking === 1 ? '' : 'es'} pushed with no pull request, unacknowledged. `
    + `Launching asks you to acknowledge ${blocking === 1 ? 'it' : 'them'}. Open the card for the list.`;
  return `<span class="badge badge-stranded" title="${esc(title)}">&#9888; ${blocking} stranded</span>`;
}

/**
 * A check time for the card, in the viewer's own clock.
 * @param {string|null} iso
 * @returns {string}
 */
function strandedTime(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString() : 'an unknown time';
}

/**
 * The card badges for what the latest GitHub check of stranded wraps said
 * (#1542, #1543): wrap PRs with failing checks, wrap branches with no PR, and
 * a check that could not run. None of them holds a launch. Findings are from
 * the latest successful check, and their titles say when that was.
 * @param {object} project - Project data with `stranded.github`
 * @returns {string} Badge HTML, or ''
 */
function renderStrandedGithubBadge(project) {
  const g = project.stranded && project.stranded.github;
  if (!g) return '';
  const asOf = `as of ${strandedTime(g.lastOkAt)}. Never holds a launch; open the card for the list.`;
  const out = [];
  if (g.redCi) {
    const title = `${g.redCi} wrap PR${g.redCi === 1 ? '' : 's'} with failing checks, ${asOf}`;
    out.push(`<span class="badge badge-github-red" title="${esc(title)}">&#10005; ${g.redCi} red CI</span>`);
  }
  if (g.noPr) {
    const title = `${g.noPr} wrap branch${g.noPr === 1 ? '' : 'es'} on GitHub with no pull request, ${asOf}`;
    out.push(`<span class="badge badge-github-nopr" title="${esc(title)}">${g.noPr} no PR</span>`);
  }
  if (g.state === 'failed') {
    const title = `Couldn't check GitHub at ${strandedTime(g.lastAttemptAt)} (${g.reason || 'no reason given'}). `
      + 'Stranded status may be out of date.';
    out.push(`<span class="badge badge-github-unknown" title="${esc(title)}">GitHub ?</span>`);
  }
  return out.join('');
}

/**
 * The stranded-wraps items shown in an open card, fetched on demand and kept
 * with the counts they were fetched for, so a changed count fetches again.
 * `github` is the check status that came with them, for its findings.
 * @type {Object<string, {sig: string, items: object[]|null, github: object|null, error: string|null, loading: boolean}>}
 */
const strandedItemsCache = {};

/**
 * "Check now" requests in flight or failed, by project name. A failure stays
 * in the row until the next request; nothing clears it on a timer.
 * @type {Object<string, {busy: boolean, error: string|null}>}
 */
const strandedCheckState = {};

/**
 * The counts an item list was fetched for.
 * @param {object} project
 * @returns {string}
 */
function strandedSig(project) {
  return JSON.stringify(project.stranded || null);
}

/**
 * Fetch the open card's stranded-wrap items when its counts changed since the
 * last fetch, then re-render. Does nothing for a project with none recorded,
 * or while a fetch for the same counts is out.
 * @param {object|undefined} project
 */
async function ensureStrandedItems(project) {
  if (!project || !project.stranded) return;
  const g = project.stranded.github;
  if (project.stranded.total === 0 && !(g && (g.redCi || g.noPr))) return;
  const sig = strandedSig(project);
  const cached = strandedItemsCache[project.name];
  if (cached && cached.sig === sig) return;
  strandedItemsCache[project.name] = { sig, items: null, github: null, error: null, loading: true };
  let entry;
  try {
    const res = await tcFetch(`/api/projects/${encodeURIComponent(project.name)}/stranded-wraps`);
    const data = await res.json();
    entry = res.ok && Array.isArray(data.items)
      ? { sig, items: data.items, github: data.github || null, error: null, loading: false }
      : { sig, items: null, github: null, error: data.error || `HTTP ${res.status}`, loading: false };
  } catch (err) { // a failed fetch is shown in the row, never as an empty list
    entry = { sig, items: null, github: null, error: err.message || 'request failed', loading: false };
  }
  if (strandedItemsCache[project.name] && strandedItemsCache[project.name].sig === sig) {
    strandedItemsCache[project.name] = entry;
    renderProjects();
  }
}

/**
 * The Stranded wraps row of a card's detail panel (#1541): the counts, and the
 * items once fetched. Empty when nothing is recorded. A count that could not be
 * read says so rather than showing nothing.
 * @param {object} project - Project data with `stranded` / `strandedError`
 * @returns {string} HTML for the row, or ''
 */
function renderStrandedDetail(project) {
  const label = '<span class="detail-label">Stranded</span>';
  if (!project.stranded) {
    if (!project.strandedError) return '';
    return `<div class="detail-row detail-row-warn">${label}<span class="detail-value">`
      + `<span class="detail-unknown">could not be read: ${esc(project.strandedError)}</span></span></div>`;
  }
  const c = project.stranded;
  if (!c.total) return '';
  const parts = [];
  if (c.blocking) parts.push(`${c.blocking} unacknowledged (hold the next launch)`);
  const acked = c.total - c.unacknowledged;
  if (acked) parts.push(`${acked} acknowledged`);
  const olderOpen = c.unacknowledged - c.blocking;
  if (olderOpen) parts.push(`${olderOpen} older record${olderOpen === 1 ? '' : 's'} (never blocks)`);
  const cached = strandedItemsCache[project.name];
  let list = '';
  if (cached && cached.sig === strandedSig(project)) {
    if (cached.loading) list = '<span class="detail-unknown">loading the list…</span>';
    else if (cached.error) list = `<span class="detail-unknown">list could not be loaded: ${esc(cached.error)}</span>`;
    else list = tcStrandedItemsMarkup(cached.items, (item) => strandedItemActions(project.name, cached.items, item));
  }
  const rowClass = c.blocking ? 'detail-row detail-row-warn' : 'detail-row';
  return `<div class="${rowClass}">${label}<span class="detail-value">${esc(parts.join(', '))}${list}</span></div>`;
}

/**
 * The findings of the latest successful GitHub check, as a list.
 * @param {object[]} findings - `github.findings` from the stranded-wraps route
 * @returns {string} HTML, or '' for none
 */
function strandedFindingsMarkup(findings) {
  if (!Array.isArray(findings) || findings.length === 0) return '';
  const rows = findings.map((f) => {
    const branch = `<code class="stranded-branch">${esc(f.branch)}</code>`;
    if (f.kind === 'red-ci') {
      const pr = typeof f.prUrl === 'string' && /^https:\/\/github\.com\//.test(f.prUrl)
        ? `<a href="${esc(f.prUrl)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">PR #${esc(String(f.prNumber))}</a>`
        : `PR #${esc(String(f.prNumber))}`;
      return `<li class="stranded-item">${branch}: ${pr} has failing checks</li>`;
    }
    return `<li class="stranded-item">${branch}: on GitHub with no pull request</li>`;
  });
  return `<ul class="stranded-list">${rows.join('')}</ul>`;
}

/**
 * The GitHub row of a card's detail panel (#1542, #1543): when stranded wraps
 * were last checked against GitHub, what that check found, why the latest one
 * could not run, and a Check now button. Hidden only for a project with nothing
 * to check and nothing recorded.
 * @param {object} project - Project data with `stranded.github`
 * @returns {string} HTML for the row, or ''
 */
function renderStrandedGithubDetail(project) {
  const c = project.stranded;
  const g = c && c.github;
  if (!g) return '';
  if (g.state === 'none' && !c.total) return '';
  const parts = [];
  if (g.state === 'ok') {
    parts.push(`checked ${strandedTime(g.lastOkAt)}${g.redCi || g.noPr ? '' : ', nothing found'}`);
  } else if (g.state === 'failed') {
    parts.push(`couldn't check at ${strandedTime(g.lastAttemptAt)} (${g.reason || 'no reason given'})`);
    if (g.lastOkAt) parts.push(`last successful check ${strandedTime(g.lastOkAt)}`);
  } else if (g.state === 'none') {
    parts.push(`not possible: ${g.reason || 'no reason given'}`);
  } else {
    parts.push('not checked yet');
  }
  const found = [];
  if (g.redCi) found.push(`${g.redCi} wrap PR${g.redCi === 1 ? '' : 's'} with failing checks`);
  if (g.noPr) found.push(`${g.noPr} wrap branch${g.noPr === 1 ? '' : 'es'} with no PR`);
  if (found.length) parts.push(`${found.join(', ')} (never blocks)`);
  if (g.unchecked) parts.push(`${g.unchecked} more wrap branch${g.unchecked === 1 ? ' was' : 'es were'} not looked up`);

  const cached = strandedItemsCache[project.name];
  let list = '';
  if ((g.redCi || g.noPr) && cached && cached.sig === strandedSig(project)) {
    if (cached.loading) list = '<span class="detail-unknown">loading the list…</span>';
    else if (cached.error) list = `<span class="detail-unknown">list could not be loaded: ${esc(cached.error)}</span>`;
    else if (cached.github) list = strandedFindingsMarkup(cached.github.findings);
  }
  const run = strandedCheckState[project.name] || { busy: false, error: null };
  const nArg = jsArg(project.name);
  const button = g.state === 'none' ? ''
    : `<button class="btn btn-compact stranded-check-btn" ${run.busy ? 'disabled' : ''} `
      + `onclick="event.stopPropagation(); checkStrandedNow(${nArg})">${run.busy ? 'Checking…' : 'Check now'}</button>`;
  const runError = run.error ? `<span class="detail-unknown">Check now failed: ${esc(run.error)}</span>` : '';
  const rowClass = g.state === 'failed' || g.redCi ? 'detail-row detail-row-warn' : 'detail-row';
  return `<div class="${rowClass}"><span class="detail-label">GitHub</span><span class="detail-value">`
    + `${esc(parts.join('; '))}${list}${runError}${button ? `<span class="stranded-check-action">${button}</span>` : ''}</span></div>`;
}

/**
 * Run the GitHub check for one project now, then reload the project list so
 * the card shows what it found. The button reads "Checking…" only while the
 * request is out; a request that fails says so in the row.
 * @param {string} name - Project name
 * @returns {Promise<void>}
 */
async function checkStrandedNow(name) {
  if (strandedCheckState[name] && strandedCheckState[name].busy) return;
  strandedCheckState[name] = { busy: true, error: null };
  renderProjects();
  const data = await apiMutate(`/api/projects/${encodeURIComponent(name)}/stranded-wraps/check`, 'POST', {});
  strandedCheckState[name] = { busy: false, error: data ? null : (api.lastError || 'request failed') };
  if (data) await loadProjects();
  else renderProjects();
}

/**
 * The per-item buttons in a card's Stranded list (#1545): Acknowledge, while
 * the item is unacknowledged, and Open PR, until a PR has been opened for it
 * from here. Each opens the confirmation dialog; nothing is sent on the press.
 * Items are named by their position in the fetched list, so a branch name
 * never has to be quoted into an attribute.
 * @param {string} name - Project name
 * @param {object[]} items - The fetched list the item came from
 * @param {object} item - The item
 * @returns {string} HTML, or '' when no action applies
 */
function strandedItemActions(name, items, item) {
  const index = items.indexOf(item);
  if (index < 0) return '';
  const nArg = jsArg(name);
  const buttons = [];
  if (!item.acknowledged) {
    buttons.push(`<button class="btn btn-compact" onclick="event.stopPropagation(); openStrandedAction(${nArg}, 'ack', ${index})">Acknowledge</button>`);
  }
  if (!item.prOpened) {
    buttons.push(`<button class="btn btn-compact" onclick="event.stopPropagation(); openStrandedAction(${nArg}, 'open-pr', ${index})">Open PR</button>`);
  }
  return buttons.length ? `<span class="stranded-item-actions">${buttons.join('')}</span>` : '';
}

/**
 * The stranded-item action the confirmation dialog is holding, or null.
 * @type {{name: string, kind: 'ack'|'open-pr', item: object, busy: boolean}|null}
 */
let strandedAction = null;

/**
 * Open the confirmation dialog for one listed item. Says what will happen, and
 * how to delete the branch instead, which TangleClaw never does itself.
 * @param {string} name - Project name
 * @param {'ack'|'open-pr'} kind
 * @param {number} index - Position in the project's fetched list
 */
function openStrandedAction(name, kind, index) {
  const cached = strandedItemsCache[name];
  const item = cached && Array.isArray(cached.items) ? cached.items[index] : null;
  if (!item || (kind !== 'ack' && kind !== 'open-pr')) return;
  strandedAction = { name, kind, item, busy: false };
  const isPr = kind === 'open-pr';
  document.getElementById('strandedActionTitle').textContent = isPr ? 'Open a pull request' : 'Acknowledge a stranded wrap';
  let text;
  if (isPr) {
    text = `Opens a pull request on GitHub for ${item.branch}, into the repository's default branch. `
      + 'TangleClaw first checks that the branch is still on GitHub as recorded and has no open pull request. '
      + 'The pull request is not merged, and the item stays listed until it merges or its checks pass.';
  } else if (item.grandfathered) {
    text = `Records that you have seen ${item.branch}. It is an older record and never held a launch; acknowledging it marks it as dealt with.`;
  } else {
    text = `Records that you have seen ${item.branch} at this head. It stops holding launches. `
      + 'If the branch is stranded again at a new head, it is listed again.';
  }
  document.getElementById('strandedActionText').textContent = text;
  document.getElementById('strandedActionItem').innerHTML = tcStrandedItemsMarkup([item]);
  document.getElementById('strandedActionNote').textContent =
    `To delete the branch instead, run: git push origin --delete ${item.branch} (TangleClaw does not delete branches).`;
  document.getElementById('strandedActionError').classList.add('hidden');
  const confirmBtn = document.getElementById('strandedActionConfirmBtn');
  confirmBtn.disabled = false;
  confirmBtn.textContent = isPr ? 'Open pull request' : 'Acknowledge';
  document.getElementById('strandedActionModal').classList.add('open');
}

/**
 * Close the confirmation dialog without acting. A request already sent still
 * completes; its answer is then not shown here.
 */
function closeStrandedAction() {
  document.getElementById('strandedActionModal').classList.remove('open');
  strandedAction = null;
}

/**
 * Send the held action. On success the dialog closes and the card reloads its
 * list; on failure the server's reason is shown in the dialog and nothing is
 * assumed to have happened.
 * @returns {Promise<void>}
 */
async function confirmStrandedAction() {
  const act = strandedAction;
  if (!act || act.busy) return;
  act.busy = true;
  const confirmBtn = document.getElementById('strandedActionConfirmBtn');
  const idle = confirmBtn.textContent;
  confirmBtn.disabled = true;
  confirmBtn.textContent = act.kind === 'open-pr' ? 'Opening…' : 'Saving…';
  document.getElementById('strandedActionError').classList.add('hidden');
  const [key] = tcStrandedKeys([act.item]);
  const base = `/api/projects/${encodeURIComponent(act.name)}/stranded-wraps`;
  const data = act.kind === 'open-pr'
    ? await apiMutate(`${base}/open-pr`, 'POST', { ...key, confirm: true })
    : await apiMutate(`${base}/ack`, 'POST', key);
  act.busy = false;
  if (strandedAction !== act) {
    // Closed while the request was out: nothing to show, but a done action
    // still changes the list, so it is fetched again.
    if (data) {
      delete strandedItemsCache[act.name];
      await loadProjects();
    }
    return;
  }
  if (!data) {
    const el = document.getElementById('strandedActionError');
    el.textContent = api.lastError || 'The request failed.';
    el.classList.remove('hidden');
    confirmBtn.disabled = false;
    confirmBtn.textContent = idle;
    return;
  }
  closeStrandedAction();
  // An opened PR leaves the counts unchanged, so the list is dropped by hand
  // to be fetched again with the item's new state.
  delete strandedItemsCache[act.name];
  await loadProjects();
}

/**
 * The card badge for a last session that was killed or crashed (#1544). A
 * crashed session always shows one. A killed one shows one only when it left
 * changes or unpushed commits in the project's checkout; one that ended clean,
 * or whose checkout could not be compared, shows nothing here (the detail row
 * says why).
 * @param {object} project - Project data with `sessionHealth`
 * @returns {string} Badge HTML, or ''
 */
function renderSessionHealthBadge(project) {
  const h = project.sessionHealth;
  if (!h || !h.status) return '';
  const left = h.state === 'left-work';
  if (h.status !== 'crashed' && !left) return '';
  const what = sessionLeftoverSummary(h);
  const ended = h.status === 'crashed' ? `The last session crashed${sessionEndCause(h)}` : 'The last session was killed';
  const title = `${ended}${left ? ` and left ${what} in the project folder (may be from another session)` : ''}. Open the card for details.`;
  const label = h.status === 'crashed' ? (left ? 'crashed · work left' : 'crashed') : 'killed · work left';
  const cls = h.status === 'crashed' ? 'badge-session-crashed' : 'badge-session-left';
  return `<span class="badge ${cls}" title="${esc(title)}">&#9888; ${label}</span>`;
}

/**
 * " at its engine's folder trust dialog (trust_required)", for a session that
 * ended while an engine startup dialog was unanswered (#2128); '' otherwise.
 * @param {object} h - `project.sessionHealth`
 * @returns {string}
 */
function sessionEndCause(h) {
  const b = h && h.launchBlocker;
  if (!b || !b.code) return '';
  return ` at its engine's ${b.label || 'startup dialog'}, which nobody answered (${b.code})`;
}

/**
 * "2 changed files and 1 unpushed commit", from a session-health answer.
 * @param {object} h - `project.sessionHealth`
 * @returns {string}
 */
function sessionLeftoverSummary(h) {
  const parts = [];
  if (h.newPathCount) parts.push(`${h.newPathCount} changed file${h.newPathCount === 1 ? '' : 's'}`);
  if (h.unpushed) parts.push(`${h.unpushed} unpushed commit${h.unpushed === 1 ? '' : 's'}`);
  return parts.join(' and ');
}

/**
 * The Last session row of a card's detail panel (#1544): how the last session
 * ended, what it left in the project's checkout, and when that was read. Empty
 * when a session is active or the last one wrapped.
 * @param {object} project - Project data with `sessionHealth`
 * @returns {string} HTML for the row, or ''
 */
function renderSessionHealthDetail(project) {
  const h = project.sessionHealth;
  if (!h) return '';
  const label = '<span class="detail-label">Last session</span>';
  if (!h.status) {
    return `<div class="detail-row detail-row-warn">${label}<span class="detail-value">`
      + `<span class="detail-unknown" data-tc-private>could not be read: ${esc(h.reason || 'no reason given')}</span></span></div>`;
  }
  const ended = `${h.status}${h.endedAt ? ` ${strandedTime(h.endedAt)}` : ''}${sessionEndCause(h)}`;
  let body;
  if (h.state === 'checking') {
    body = `${esc(ended)}; <span class="detail-unknown">checking the project folder…</span>`;
  } else if (h.state === 'unknown') {
    body = `${esc(ended)}; <span class="detail-unknown" data-tc-private>can't tell whether it left work: ${esc(h.reason || 'no reason given')}</span>`;
  } else if (h.state === 'clean') {
    body = esc(`${ended}; nothing left uncommitted or unpushed (checked ${strandedTime(h.checkedAt)})`);
  } else {
    const notes = ['may be from another session'];
    if (h.snapshotComplete === false) notes.push('the launch snapshot was incomplete, so some changes may predate the session');
    if (h.unpushed === null && h.reason) notes.push(h.reason);
    const shown = (h.newPaths || []).map((p) => `<code class="stranded-branch">${esc(p)}</code>`).join(', ');
    const more = h.newPathCount > (h.newPaths || []).length ? `, and ${h.newPathCount - h.newPaths.length} more` : '';
    body = `${esc(ended)}; left ${esc(sessionLeftoverSummary(h))} in the project folder (${esc(notes.join('; '))}; checked ${esc(strandedTime(h.checkedAt))})`
      + (shown ? `<span class="stranded-remote">${shown}${esc(more)}</span>` : '');
  }
  const warn = h.status === 'crashed' || h.state === 'left-work';
  return `<div class="${warn ? 'detail-row detail-row-warn' : 'detail-row'}">${label}<span class="detail-value">${body}</span></div>`;
}

/**
 * The Awareness row of a card's detail panel: the latest session's composed
 * state (confirmed / sent / unverified / no-rules / unaware) with the basis said in
 * words. Empty when the project has never launched a session — nothing
 * launched means nothing to be aware.
 * @param {object} project - Project data.
 * @returns {string} HTML for the detail value, or ''.
 */
function renderAwarenessDetail(project) {
  const aw = state.awareness && state.awareness[project.id];
  const latest = aw && aw.sessions && aw.sessions[0];
  if (!latest) return '';
  const cls = latest.state === 'confirmed' ? 'rules-status-ok'
    : (latest.state === 'unaware' ? 'rules-status-err' : 'rules-status-warn');
  return `<span class="${cls}">${esc(latest.state)}</span> — ${esc(latest.basis)}`;
}

/**
 * Format a project's tags for the card detail panel. Checks the shape rather
 * than the length, because a string has a length too and `.map` on it throws,
 * which takes the whole card down.
 * @param {*} tags - The project's tags
 * @returns {string} Escaped, comma-joined tags, or "None"
 */
function formatTagList(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return 'None';
  return tags.map(t => esc(t)).join(', ');
}

/**
 * Render a card's detail panel.
 *
 * Pure — builds a string and touches no DOM — so `renderCard` can emit it
 * inline on every render, and so it can be tested by running it rather than by
 * pinning its source (a source guard over markup passes happily against a dead
 * branch).
 *
 * @param {object} project - Project data.
 * @returns {string} HTML for the panel.
 */
function renderCardDetail(project) {
  const nArg = jsArg(project.name);
  const engineInfo = project.engine ? `${esc(project.engine.name)}` : 'No engine';
  const sessionInfo = renderSessionDetail(project);
  const awarenessInfo = renderAwarenessDetail(project);
  const tagsInfo = formatTagList(project.tags);
  const gitInfo = renderGitDetail(project);

  const unreadable = tcUnreadableNotice(project);
  const unreadableRow = unreadable
    ? `<div class="detail-row detail-row-warn"><span class="detail-label">Folder</span>`
      + `<span class="detail-value"><span class="detail-unknown" data-tc-private>${esc(unreadable.why)}</span>`
      + (unreadable.remedy ? ` <span class="detail-remedy">${esc(unreadable.remedy)}</span>` : '')
      + `</span></div>`
    : '';
  const groupsInfo = (project.groups || []).length > 0
    ? project.groups.map(g => `${esc(g.name)} (${g.docCount || 0} docs)`).join(', ')
    : 'None';

  return `<div class="card-detail">
      ${unreadableRow}
      <div class="detail-row"><span class="detail-label">Engine</span><span class="detail-value">${engineInfo}</span></div>
      <div class="detail-row"><span class="detail-label">Session</span><span class="detail-value">${sessionInfo}</span></div>
      ${awarenessInfo ? `<div class="detail-row"><span class="detail-label">Awareness</span><span class="detail-value">${awarenessInfo}</span></div>` : ''}
      ${renderSessionHealthDetail(project)}
      ${renderStrandedDetail(project)}
      ${renderStrandedGithubDetail(project)}
      <div class="detail-row"><span class="detail-label">Git</span><span class="detail-value">${gitInfo}</span></div>
      <div class="detail-row"><span class="detail-label">Tags</span><span class="detail-value">${tagsInfo}</span></div>
      <div class="detail-row"><span class="detail-label">Groups</span><span class="detail-value">${groupsInfo}</span></div>
      ${renderNextActionRow(project)}
      <div class="detail-actions">
        <button class="btn btn-compact" onclick="event.stopPropagation(); openSettings(${nArg})">Settings</button>
        ${project.session && project.session.active ? `<button class="btn btn-compact btn-kill-card" onclick="event.stopPropagation(); openKill(${nArg})">Kill Session</button>` : ''}
        <button class="btn btn-compact btn-danger-subtle" onclick="event.stopPropagation(); openDelete(${nArg})">Delete</button>
      </div>
    </div>`;
}

/**
 * Render the "Next action" disclosure inside a card's detail panel.
 *
 * The action is a session's own multi-line note about its unfinished work; it
 * is longer and less uniform than every other row in the panel, so it sits
 * behind its own toggle rather than inline — collapsed, the panel keeps the
 * even rhythm of its label/value rows.
 *
 * The row states that it opens. A chevron alone was not findable: at the size
 * and weight the other panel glyphs use it sits near 3:1 against the panel's
 * ground, and reads as absent rather than as subtle.
 *
 * @param {object} project - Project data.
 * @returns {string} HTML for the row, or `''` when there is no next action.
 */
function renderNextActionRow(project) {
  const next = project.continuityIndex && project.continuityIndex.nextAction;
  if (!next || !String(next).trim()) return '';

  const nArg = jsArg(project.name);
  const open = openNextAction === project.name;
  const bodyId = `next-${cssId(project.name)}`;

  return `<button class="next-toggle" type="button"
      aria-expanded="${open}" aria-controls="${bodyId}"
      onclick="event.stopPropagation(); toggleNextAction(${nArg})">
      <span class="detail-label">Next</span>
      ${open ? '<span class="next-spacer"></span>' : '<span class="next-hint">(click to reveal)</span>'}
      <span class="next-chev" aria-hidden="true">&#9662;</span>
    </button>
    <div class="next-block" id="${bodyId}"${open ? '' : ' hidden'}>${renderNextMarkdown(next)}</div>`;
}

/**
 * Open or close a card's "Next action".
 *
 * @param {string} name - Project name.
 * @returns {void}
 */
function toggleNextAction(name) {
  openNextAction = openNextAction === name ? null : name;
  renderProjects();
  focusNextToggle(name);
}

/**
 * Move focus back to a card's Next toggle after a re-render replaced it.
 *
 * @param {string} name - Project name.
 * @returns {void}
 */
function focusNextToggle(name) {
  for (const card of document.querySelectorAll('.project-card')) {
    const nameEl = card.querySelector('.card-name');
    if (nameEl && nameEl.textContent === name) {
      const toggle = card.querySelector('.next-toggle');
      if (toggle) toggle.focus();
      return;
    }
  }
}

/**
 * Reduce a project name to characters safe in an `id` attribute.
 *
 * Project names are user-chosen and may contain spaces or punctuation, which
 * `aria-controls` cannot reference. Non-alphanumerics collapse to `-`; a
 * collision between two names is harmless here because only one panel is open
 * at a time, so only one such id is ever in the document.
 *
 * @param {string} name - Project name.
 * @returns {string} An id-safe token.
 */
function cssId(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]/g, '-');
}

/**
 * Open or close a card's detail panel.
 *
 * Flips state and re-renders rather than appending to or removing from the
 * card, so the 10s project poll redraws the panel instead of destroying it.
 * Focus is restored afterwards because `renderProjects` replaces the whole
 * grid: without this a keyboard user who pressed Enter on a card would be
 * left with focus on `<body>`.
 *
 * @param {string} name - Project name.
 * @returns {void}
 */
function toggleCardDetail(name) {
  if (!state.projects.some(p => p.name === name)) return;

  openCardDetail = openCardDetail === name ? null : name;
  // The Next disclosure lives inside the panel, so it cannot outlive it.
  openNextAction = null;
  renderProjects();
  focusCard(name);
}

/**
 * Move focus back to a project card after a re-render replaced it.
 *
 * @param {string} name - Project name.
 * @returns {void}
 */
function focusCard(name) {
  for (const card of document.querySelectorAll('.project-card')) {
    const nameEl = card.querySelector('.card-name');
    if (nameEl && nameEl.textContent === name) {
      card.focus();
      return;
    }
  }
}

/** @type {string|null} */
let attachConfirmTarget = null;

/**
 * Show confirmation modal before attaching a project.
 * @param {string} name - Project directory name
 */
function attachProject(name) {
  attachConfirmTarget = name;
  document.getElementById('attachConfirmText').innerHTML =
    `<p>Register <strong>${esc(name)}</strong> as a TangleClaw project?</p>` +
    `<p style="margin-top:8px;font-size:13px;color:var(--text-muted)">This will scaffold project config, generate engine files (CLAUDE.md), and sync on every server boot.</p>`;
  document.getElementById('attachConfirmModal').classList.add('open');
}

/**
 * Close the attach confirmation modal without attaching.
 */
function closeAttachConfirm() {
  document.getElementById('attachConfirmModal').classList.remove('open');
  attachConfirmTarget = null;
}

/**
 * Confirm attach and register the project.
 */
async function confirmAttach() {
  const name = attachConfirmTarget;
  closeAttachConfirm();
  if (!name) return;
  const data = await apiMutate('/api/projects/attach', 'POST', { name });
  if (data) {
    await loadProjects();
  }
}

/**
 * Archive a project (deactivate — stops sync and blocks session launch).
 * @param {string} name - Project name
 */
async function archiveProjectUI(name) {
  if (!confirm(`Archive "${name}"? It will be hidden from the main list and won't sync on boot. You can unarchive it later.`)) return;
  const data = await apiMutate(`/api/projects/${encodeURIComponent(name)}/archive`, 'POST', {});
  if (data) {
    await loadProjects();
  }
}

/**
 * Unarchive (restore) an archived project.
 *
 * #2401: a missing or placeholder-only path refuses with a confirmable
 * override (409, `PROJECT_PATH_MISSING`/`PROJECT_PATH_UNSEEDED`) — surfaced
 * here with `confirm()`, the same lightweight pattern `archiveProjectUI`
 * already uses for a state-changing action, rather than a full modal: this
 * is a single yes/no decision, not a list of items to review like the
 * stranded-wraps confirm flow.
 * @param {string} name - Project name
 */
async function unarchiveProject(name) {
  const data = await apiMutate(`/api/projects/${encodeURIComponent(name)}/unarchive`, 'POST', {});
  if (data) {
    await loadProjects();
    return;
  }
  if (api.lastErrorCode === 'PROJECT_PATH_MISSING' || api.lastErrorCode === 'PROJECT_PATH_UNSEEDED') {
    if (!confirm(`${api.lastError}\n\nProceed anyway and treat this as a fresh start?`)) return;
    const retry = await apiMutate(`/api/projects/${encodeURIComponent(name)}/unarchive`, 'POST', { confirmFreshStart: true });
    if (retry) await loadProjects();
    return;
  }
  showToast(`Could not unarchive "${name}": ${api.lastError || 'unknown error'}`, 'warn', 6000);
}

/**
 * Toggle a card's Peek panel open/closed (#2121).
 *
 * Flips `openPeekProject` and re-renders rather than appending to or removing
 * from the card — same reasoning as `toggleCardDetail` — so the 10s project
 * poll redraws the panel instead of destroying it.
 *
 * @param {string} name - Project name.
 * @returns {Promise<void>}
 */
async function openPeekFromCard(name) {
  const project = state.projects.find(p => p.name === name);
  if (!project || !project.session || !project.session.active) return;

  if (openPeekProject === name) {
    openPeekProject = null;
    renderProjects();
    return;
  }

  // Only one Peek open at a time, matching the previous behaviour.
  openPeekProject = name;
  const myGeneration = ++peekGeneration;
  peekCache[name] = { lines: null, loading: true };
  renderProjects();

  const data = await api(`/api/sessions/${encodeURIComponent(name)}/peek?lines=15`);
  // The operator may have closed this Peek, or opened a different one, while
  // the fetch was in flight — don't let a stale response land on it. The name
  // check alone misses close-then-reopen of the SAME project: the
  // closed fetch's name still matches on reopen, so it needs its own
  // generation checked too, not just openPeekProject's current value.
  if (openPeekProject !== name || myGeneration !== peekGeneration) return;
  peekCache[name] = { lines: data && data.lines ? data.lines : null, loading: false };
  renderProjects();

  const contentEl = document.querySelector(`.card-peek[data-project="${CSS.escape(name)}"] .card-peek-content`);
  if (contentEl) contentEl.scrollTop = contentEl.scrollHeight;
}

/**
 * Render the header's session count.
 *
 * Counts the three liveness outcomes separately. Counting an unknown as
 * not-active makes the header state "0 active sessions" during exactly the tmux
 * wedge the cards below are drawing `?` for — a definite number the server does
 * not have, on the most prominent surface on the page, contradicting the cards
 * it summarises. Unlike the launch and kill buttons, this is pure display of
 * the fleet, so it takes the third state rather than the conservative answer.
 *
 * The unknowns clause appears only when there are any, so a healthy dashboard
 * reads exactly as it always did.
 *
 * @returns {void}
 */
function renderSessionCount() {
  let active = 0;
  let unknown = 0;
  for (const project of state.projects) {
    const liveness = tcSessionLiveness(project);
    if (liveness === 'live') active++;
    else if (liveness === 'unknown') unknown++;
  }
  const el = document.getElementById('sessionCount');
  const unknownPart = unknown > 0
    ? ` &middot; <span class="count-unknown" title="Whether these sessions are still running could not be established — the tmux server did not answer.">${unknown} unknown</span>`
    : '';
  el.innerHTML = `<span class="count-num">${active}</span> active session${active !== 1 ? 's' : ''}${unknownPart}`;
}

function renderTagRow() {
  const row = document.getElementById('tagRow');
  const unregCount = state.projects.filter(p => p.registered === false).length;
  if (state.allTags.length === 0 && unregCount === 0) {
    row.classList.add('hidden');
    return;
  }
  row.classList.remove('hidden');
  const pills = ['All', ...state.allTags].map(tag => {
    const isAll = tag === 'All';
    const active = isAll ? !state.activeTag : state.activeTag === tag;
    return `<button class="tag-pill${active ? ' active' : ''}"
      onclick="toggleTag(${isAll ? 'null' : jsArg(tag)})">${esc(tag)}</button>`;
  });

  // Unattached toggle pill
  if (unregCount > 0) {
    const active = state.showUnregistered;
    pills.push(`<button class="tag-pill tag-pill-unreg${active ? ' active' : ''}" id="unregisteredToggle"
      onclick="toggleUnregistered()">${unregCount} unattached</button>`);
  }

  row.innerHTML = pills.join('');
}

// ── Ports Toggle ──

/**
 * Toggle the ports panel open/closed from the dashboard bar.
 */
function togglePorts() {
  state.portsOpen = !state.portsOpen;
  const grid = document.getElementById('portsGrid');
  const toggle = document.getElementById('portsToggle');
  grid.classList.toggle('open', state.portsOpen);
  toggle.classList.toggle('active', state.portsOpen);
  toggle.setAttribute('aria-expanded', state.portsOpen);
}

// ── Usage Panel (#2599) ──

/**
 * Toggle the usage-windows panel open/closed from the dashboard bar,
 * fetching `GET /api/usage/windows` fresh each time it opens — the same
 * on-demand-per-open pattern `_loadEngineInventorySection` uses, rather than
 * riding the dashboard's own session-status poll (this panel is fleet-wide
 * telemetry, not per-project status).
 * @returns {Promise<void>}
 */
async function toggleUsage() {
  state.usageOpen = !state.usageOpen;
  const panel = document.getElementById('usagePanel');
  const toggle = document.getElementById('usageToggle');
  panel.classList.toggle('open', state.usageOpen);
  toggle.classList.toggle('active', state.usageOpen);
  toggle.setAttribute('aria-expanded', state.usageOpen);
  if (state.usageOpen) await renderUsagePanel();
}

/**
 * Render the usage-windows panel's contents: each provider/model's rolling
 * windows, the weekly reset countdown, and the recommended Builder
 * model-tier policy.
 * @returns {Promise<void>}
 */
async function renderUsagePanel() {
  const panel = document.getElementById('usagePanel');
  const data = await api('/api/usage/windows');
  if (!data || !data.byProviderModel) {
    panel.innerHTML = `<div class="usage-empty">Could not load usage windows: ${esc(api.lastError || 'unknown error')}</div>`;
    return;
  }
  const providers = Object.keys(data.byProviderModel);
  // Every known provider key is always present (#3085, A753), so "no
  // providers" never happens — the real "nothing parsed" signal is every
  // provider's own model map being empty (#3092).
  const nothingParsed = providers.every((provider) => Object.keys(data.byProviderModel[provider]).length === 0);
  let html = '';
  if (nothingParsed) {
    html = `<div class="usage-empty">${data.complete === false ? 'The local transcript logs are still being read. Open this again in a moment.' : 'No usage parsed from any local transcript log.'}</div>`;
  } else {
    if (data.complete === false) html = '<div class="usage-empty">The local transcript logs are still being read. These are the totals so far. Open this again in a moment.</div>';
    for (const provider of providers) {
      html += `<div class="usage-provider-name">${esc(provider)}</div>`;
      for (const [model, windows] of Object.entries(data.byProviderModel[provider])) {
        html += `<div class="usage-model-row">
          <span>${esc(model)}</span>
          <span>5h ${windows.fiveHour.totalTokens} · weekly ${windows.weekly.totalTokens} · monthly ${windows.monthly.totalTokens}</span>
        </div>`;
      }
    }
  }
  const p = data.recommendedPolicy;
  const hours = data.resetSchedule.hoursUntilWeeklyReset.toFixed(1);
  html += `<div class="usage-policy">
    Weekly reset in ${hours}h — <strong>${esc(p.window)}</strong>: recommended [${esc(p.recommendedModels.join(', '))}]${p.reservedModels.length ? `, reserved [${esc(p.reservedModels.join(', '))}]` : ''}
  </div>`;
  panel.innerHTML = html;
}

function renderPorts() {
  const grid = document.getElementById('portsGrid');
  if (state.ports.length === 0) {
    grid.innerHTML = '<div class="ports-empty">No port leases</div>';
    return;
  }

  // Group by project
  const grouped = {};
  for (const lease of state.ports) {
    if (!grouped[lease.project]) grouped[lease.project] = [];
    grouped[lease.project].push(lease);
  }

  // Default all groups to open if not yet set
  for (const project of Object.keys(grouped)) {
    if (!(project in state.portGroupsOpen)) {
      state.portGroupsOpen[project] = true;
    }
  }

  let html = '';
  for (const [project, leases] of Object.entries(grouped)) {
    const isOpen = state.portGroupsOpen[project] !== false;
    const arrowClass = isOpen ? 'arrow open' : 'arrow';
    const contentClass = isOpen ? 'port-group-content open' : 'port-group-content';
    // An owner marked "Not a project" (#1381) is marked by name, so the badge
    // and its undo belong to the group, not a single lease.
    const external = leases.some(l => l.ownerKind === 'external');
    // The badge and its undo sit BESIDE the toggle button, never inside it
    // (#1906): a control inside a button is hidden from assistive technology.
    const ownerKind = external
      ? `<span class="port-owner-kind" title="Marked as not a TangleClaw project. The import banner and the boot sweep skip its leases.">Not a project</span>
      <button type="button" class="btn btn-compact port-owner-undo" onclick="markLeaseOwnerProject(${jsArg(project)})"
        title="Undo the Not a project mark">Is a project</button>`
      : '';

    html += `<div class="port-group">`;
    html += `<div class="toggle-row">
      <button type="button" class="toggle-btn port-group-toggle" aria-expanded="${isOpen}" data-fold-key="${esc(project)}" onclick="togglePortGroup(${jsArg(project)}, this)">
        <span class="${arrowClass}">&#9660;</span>
        <span class="port-group-name">${esc(project)}</span>
        <span style="color:var(--text-muted);font-size:10px">(${leases.length})</span>
      </button>
      ${ownerKind}
    </div>`;
    html += `<div class="${contentClass}">`;
    for (const lease of leases) {
      const typeClass = lease.permanent ? 'port-type-permanent' : 'port-type-ttl';
      const typeLabel = lease.permanent ? 'permanent' : 'TTL';
      html += `<div class="port-lease">
        <span class="port-number">${lease.port}</span>
        <span class="port-project">${esc(project)}</span>
        <span class="port-service">${esc(lease.service)}</span>
        <span class="port-type ${typeClass}">${typeLabel}</span>
      </div>`;
    }
    html += '</div></div>';
  }

  grid.innerHTML = html;
}

/**
 * Fold or unfold one port group from its toggle.
 * @param {string} project - The group's project name.
 * @param {HTMLElement} [button] - The toggle that was pressed; folded in place when given.
 * @returns {void}
 */
function togglePortGroup(project, button) {
  const open = !state.portGroupsOpen[project];
  state.portGroupsOpen[project] = open;
  if (!foldToggleInPlace(button, open)) renderPorts();
}

/**
 * Fold or unfold one panel row in place (#1946): flip the toggle's
 * `aria-expanded`, its arrow and the row's content, and leave everything
 * else alone. Re-rendering the whole panel replaced the pressed button, so
 * keyboard focus fell to the page and a screen reader lost its place.
 * @param {HTMLElement} [button] - The toggle inside a `.toggle-row` whose next sibling is the content.
 * @param {boolean} open - The state to show.
 * @returns {boolean} Whether the row was found and folded; false means the caller should re-render.
 */
function foldToggleInPlace(button, open) {
  const row = button && typeof button.closest === 'function' ? button.closest('.toggle-row') : null;
  const content = row ? row.nextElementSibling : null;
  if (!content) return false;
  button.setAttribute('aria-expanded', String(open));
  const arrow = button.querySelector('.arrow');
  if (arrow) arrow.classList.toggle('open', open);
  content.classList.toggle('open', open);
  return true;
}

/**
 * Re-render a panel without dropping keyboard focus from a fold toggle or any
 * other control the panel keys with `data-fold-key` (#1946, #2092). The
 * panels re-render on their polling loops, which replaces every button; the
 * control that had focus is found again by its `data-fold-key`, not by DOM
 * identity — the restored button is always a newly created node, never the
 * one that was actually focused. That is a real, unresolved VoiceOver/NVDA
 * re-announcement risk (#2091): most screen readers announce on the focus
 * event itself rather than deduping by node identity, so the fresh node
 * calling `.focus()` every poll is expected to re-announce the control's
 * label on the same cadence, with no way to confirm or rule it out short of
 * a live screen-reader session.
 *
 * `knownKey` (#2092): pass the fold key explicitly when the caller
 * already captured it BEFORE a focused control was destroyed by an earlier,
 * outer render — by the time this function would read `document.activeElement`
 * itself, it may already be `<body>`, with the real answer gone. Omit it to
 * fall back to the normal activeElement read (the common case).
 * @param {HTMLElement|null} container - The panel element the render writes into.
 * @param {Function} render - The panel's render function.
 * @param {string|undefined} [knownKey] - A fold key captured earlier, overriding the activeElement read.
 * @returns {void}
 */
function renderKeepingFoldFocus(container, render, knownKey) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const key = knownKey !== undefined
    ? knownKey
    : (container && active && container.contains(active) && active.dataset ? active.dataset.foldKey : undefined);
  render();
  if (key === undefined || !container) return;
  // A knownKey crossed an async gap, so it can be stale (#2092):
  // only act on it if focus is STILL exactly where the earlier destroy left
  // it (document.body) right now, not wherever the operator deliberately
  // moved it since, or wherever a sibling group's own restore already
  // claimed it. Removing a focused element always falls back to <body>, so
  // anything else here means focus has a real, current owner this must not
  // steal it from.
  if (knownKey !== undefined
    && (typeof document === 'undefined' || document.activeElement !== document.body)) return;
  for (const b of container.querySelectorAll('[data-fold-key]')) {
    // preventScroll: this runs on every poll, and an operator who focused a
    // toggle and then scrolled away must not be pulled back to it each time.
    if (b.dataset.foldKey === key) { b.focus({ preventScroll: true }); return; }
  }
}

// ── Rules Toggle ──

/**
 * Toggle the global rules panel open/closed from the dashboard bar.
 */
function toggleRules() {
  state.rulesOpen = !state.rulesOpen;
  const panel = document.getElementById('rulesPanel');
  const toggle = document.getElementById('rulesToggle');
  panel.classList.toggle('open', state.rulesOpen);
  toggle.classList.toggle('active', state.rulesOpen);
  toggle.setAttribute('aria-expanded', state.rulesOpen);
}

// ── Filter Toggle (inline — always visible, no toggle needed) ──

function toggleFilter() {
  document.getElementById('filterInput').focus();
}

function maybeShowFilter() {
  // Filter input is always visible inline; no-op for backwards compat
}

// ── Delete / Detach Project Modal ──

let deleteTarget = null;
let deleteMode = 'delete'; // 'delete' = remove + delete files, 'detach' = remove from TC only

/**
 * Open the modal in detach mode (non-destructive).
 * @param {string} name
 */
function openDetach(name) {
  deleteTarget = name;
  deleteMode = 'detach';
  const modal = document.getElementById('deleteModal');

  document.getElementById('deleteModalTitle').textContent = 'Detach Project';
  document.getElementById('deleteModalTitle').style.color = 'var(--text-muted)';
  document.getElementById('deleteText').innerHTML =
    `Detach <strong>${esc(name)}</strong> from TangleClaw?`;
  document.getElementById('deleteSubtext').innerHTML =
    'The project will be removed from TangleClaw but <strong>files stay on disk</strong>. It can be re-attached later.';
  document.getElementById('deleteError').classList.add('hidden');
  document.getElementById('deletePassword').value = '';

  // No type-to-confirm for detach — it's non-destructive
  document.getElementById('deleteConfirmGroup').classList.add('hidden');
  document.getElementById('deleteConfirmBtn').disabled = false;
  document.getElementById('deleteConfirmBtn').textContent = 'Detach';
  document.getElementById('deleteConfirmBtn').className = 'btn btn-detach';

  const pwGroup = document.getElementById('deletePasswordGroup');
  if (state.config && state.config.deleteProtected) {
    pwGroup.classList.remove('hidden');
  } else {
    pwGroup.classList.add('hidden');
  }
  modal.classList.add('open');
}

/**
 * Open the modal in delete mode (destructive — removes files from disk).
 * @param {string} name
 */
function openDelete(name) {
  deleteTarget = name;
  deleteMode = 'delete';
  const modal = document.getElementById('deleteModal');

  document.getElementById('deleteModalTitle').textContent = 'Delete Project';
  document.getElementById('deleteModalTitle').style.color = 'var(--danger)';
  document.getElementById('deleteText').innerHTML =
    `Permanently delete <strong style="color:var(--danger)">${esc(name)}</strong>?`;
  document.getElementById('deleteSubtext').innerHTML =
    'This will remove the project from TangleClaw, kill any active session, and <strong style="color:var(--danger)">delete all project files from disk</strong>. This cannot be undone.';
  document.getElementById('deleteError').classList.add('hidden');
  document.getElementById('deletePassword').value = '';

  // Type-to-confirm for destructive delete
  const confirmGroup = document.getElementById('deleteConfirmGroup');
  confirmGroup.classList.remove('hidden');
  document.getElementById('deleteConfirmInput').value = '';
  document.getElementById('deleteConfirmInput').placeholder = name;
  document.getElementById('deleteConfirmBtn').disabled = true;
  document.getElementById('deleteConfirmBtn').textContent = 'Delete Project';
  document.getElementById('deleteConfirmBtn').className = 'btn btn-danger';

  const pwGroup = document.getElementById('deletePasswordGroup');
  if (state.config && state.config.deleteProtected) {
    pwGroup.classList.remove('hidden');
  } else {
    pwGroup.classList.add('hidden');
  }
  modal.classList.add('open');
  setTimeout(() => document.getElementById('deleteConfirmInput').focus(), 100);
}

/**
 * Handle typing in the confirm input (only active for delete mode).
 */
function onDeleteConfirmInput() {
  if (deleteMode !== 'delete') return;
  const val = document.getElementById('deleteConfirmInput').value.trim();
  document.getElementById('deleteConfirmBtn').disabled = val !== deleteTarget;
}

/**
 * Close the delete/detach modal and reset state.
 */
function closeDelete() {
  document.getElementById('deleteModal').classList.remove('open');
  deleteTarget = null;
  deleteMode = 'delete';
}

/**
 * Execute the delete or detach action.
 */
async function confirmDelete() {
  if (!deleteTarget) return;

  // For delete mode, require type-to-confirm
  if (deleteMode === 'delete') {
    const confirmVal = document.getElementById('deleteConfirmInput').value.trim();
    if (confirmVal !== deleteTarget) return;
  }

  const pw = document.getElementById('deletePassword').value;
  const body = { deleteFiles: deleteMode === 'delete' };
  if (pw) body.password = pw;

  const data = await apiMutate(`/api/projects/${encodeURIComponent(deleteTarget)}`, 'DELETE', body);
  if (!data) {
    const action = deleteMode === 'detach' ? 'Detach' : 'Delete';
    document.getElementById('deleteError').textContent = api.lastError || `${action} failed.`;
    document.getElementById('deleteError').classList.remove('hidden');
    return;
  }
  closeDelete();
  await loadProjects();
}

// ── Kill Session Modal ──

let killTarget = null;

/**
 * What a kill asked for from the v6 view brings with it (#3847, #4182), or
 * null for one from a Classic card.
 * @typedef {object} KillRequest
 * @property {(password: string|undefined, signal: AbortSignal) => Promise<{ok: boolean, message?: string}>} kill
 *   Ends the session and says how it went. `signal` aborts it once the dialog
 *   has stopped waiting, so that it cannot be sent after that.
 * @property {string} [focusAfter] - The control to focus when the one that opened the dialog has gone.
 * @property {boolean} [relaunch] - Whether the lane is started again afterwards, which the dialog says.
 * @property {() => void} [onKilled] - The kill was answered in time and worked; the dialog has closed.
 * @property {() => void} [onUnanswered] - No answer came in time.
 */

/** @type {KillRequest|null} */
let killRequest = null;

/** True while a kill is on its way, so it is sent once and the dialog stays until it is answered. */
let killInFlight = false;

/**
 * Move focus into a confirmation dialog as it opens (#3847), so Escape and
 * Tab (which act only on the dialog holding focus) work from the keyboard.
 * @param {HTMLElement} modal - The `.modal-backdrop`, just opened.
 * @returns {void}
 */
function focusConfirmDialog(modal) {
  modal._tcReturnFocus = document.activeElement || null;
  holdConfirmFocus(modal);
}

/**
 * Give focus back to whatever opened a confirmation dialog (#3847). A redraw
 * behind it may have replaced that control, so it is looked up again by id;
 * one that has gone gives way to `fallbackId`.
 * @param {HTMLElement} modal
 * @param {string} [fallbackId]
 * @returns {void}
 */
function returnConfirmFocus(modal, fallbackId) {
  const opener = modal._tcReturnFocus || null;
  modal._tcReturnFocus = null;
  if (!opener) return;
  const back = opener.isConnected ? opener
    : (opener.id && document.getElementById(opener.id)) || (fallbackId && document.getElementById(fallbackId)) || null;
  if (back && typeof back.focus === 'function') back.focus({ preventScroll: true });
}

/**
 * Keep the focus inside a confirmation dialog while its buttons are off
 * (#4241): a button that is disabled drops it, and Escape and Tab then act on
 * the page behind.
 * @param {HTMLElement} modal
 * @returns {void}
 */
function holdConfirmFocus(modal) {
  const dialogEl = modal.querySelector('[role="dialog"]');
  if (!dialogEl) return;
  dialogEl.setAttribute('tabindex', '-1');
  dialogEl.focus({ preventScroll: true });
}

/**
 * Show in the open Kill or Wrap dialog why it was refused, and make it ready
 * for another try: the password emptied, and the focus on it (#4241), or on
 * the confirm button where none is asked for. Only the server knows whether
 * one is needed, so a refusal over a password shows the field even where the
 * page did not expect it.
 * @param {'kill'|'wrap'} prefix - Which dialog.
 * @param {string} message
 * @returns {void}
 */
function showStopRefusal(prefix, message) {
  const errorEl = document.getElementById(`${prefix}Error`);
  errorEl.textContent = message;
  errorEl.classList.remove('hidden');
  const password = document.getElementById(`${prefix}Password`);
  password.value = '';
  const group = document.getElementById(`${prefix}PasswordGroup`);
  if (/password/i.test(message)) group.classList.remove('hidden');
  (group.classList.contains('hidden') ? document.getElementById(`${prefix}ConfirmBtn`) : password).focus();
}

/** How long a Kill or Wrap dialog waits for the server's answer (#4182). */
const STOP_ANSWER_MS = 30000;

/** What {@link answerInTime} gives when no answer came. */
const NO_ANSWER = Symbol('no answer');

/**
 * Send a kill, or the start of a wrap, and wait a limited time for its answer
 * (#4182). Giving up also aborts the request: one still queued in the browser
 * must not reach the server later, when the lane may run a newer session.
 * @param {(signal: AbortSignal) => Promise<*>} send
 * @returns {Promise<*>} What `send` resolved to, or {@link NO_ANSWER}.
 */
async function answerInTime(send) {
  const control = new AbortController();
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(NO_ANSWER);
      control.abort();
    }, STOP_ANSWER_MS);
  });
  try {
    return await Promise.race([send(control.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Say in the open dialog that no answer came (#4182), and leave only Close.
 * Trying again from here could end a session started since.
 * @param {'kill'|'wrap'} prefix - Which dialog.
 * @param {string} message
 * @returns {void}
 */
function showNoAnswer(prefix, message) {
  const errorEl = document.getElementById(`${prefix}Error`);
  errorEl.textContent = message;
  errorEl.classList.remove('hidden');
  document.getElementById(`${prefix}Password`).value = '';
  document.getElementById(`${prefix}PasswordGroup`).classList.add('hidden');
  document.getElementById(`${prefix}ConfirmBtn`).classList.add('hidden');
  const close = document.getElementById(`${prefix}CancelBtn`);
  close.textContent = 'Close';
  close.focus();
}

/**
 * Give a Kill or Wrap dialog its two buttons back as it opens, after
 * {@link showNoAnswer} may have taken one away.
 * @param {'kill'|'wrap'} prefix - Which dialog.
 * @param {string} label - The confirm button's text.
 * @returns {void}
 */
function resetConfirmButtons(prefix, label) {
  const confirm = document.getElementById(`${prefix}ConfirmBtn`);
  confirm.classList.remove('hidden');
  confirm.textContent = label;
  document.getElementById(`${prefix}CancelBtn`).textContent = 'Cancel';
}

/**
 * Open the Kill confirmation.
 * @param {string} name - Project name.
 * @param {KillRequest} [request] - From the v6 view (#3847): what to run
 *   instead of this page's own kill.
 */
function openKill(name, request) {
  if (killInFlight) return;
  killTarget = name;
  killRequest = request && typeof request.kill === 'function' ? request : null;
  const modal = document.getElementById('killModal');
  const proj = state.projects.find(p => p.name === name);
  const isWebui = proj && proj.session && proj.session.sessionMode === 'webui';
  const modeText = isWebui ? 'tears down the SSH tunnel' : 'terminates the tmux session';
  document.getElementById('killText').innerHTML =
    `Kill the active session for <strong>${esc(name)}</strong>? This ${modeText} immediately${killRequest ? ', without a wrap' : ''}.${killRequest && killRequest.relaunch ? ' A new session is then started.' : ''}`;
  resetConfirmButtons('kill', killRequest && killRequest.relaunch ? 'Kill & Relaunch' : 'Kill');
  document.getElementById('killError').classList.add('hidden');
  document.getElementById('killPassword').value = '';

  const pwGroup = document.getElementById('killPasswordGroup');
  if (state.config && state.config.deleteProtected) {
    pwGroup.classList.remove('hidden');
  } else {
    pwGroup.classList.add('hidden');
  }
  modal.classList.add('open');
  if (killRequest) focusConfirmDialog(modal);
}

/** Close the Kill confirmation, unless it is still waiting for a kill's answer. */
function closeKill() {
  if (killInFlight) return;
  const modal = document.getElementById('killModal');
  modal.classList.remove('open');
  document.getElementById('killPassword').value = '';
  if (killRequest) returnConfirmFocus(modal, killRequest.focusAfter);
  killTarget = null;
  killRequest = null;
}

/**
 * Run the kill the v6 view asked for (#3847). A refusal is shown here and
 * the dialog stays open, so a mistyped password can be corrected. Without an
 * answer in time (#4182) it says that nothing is known, and can be closed.
 * @returns {Promise<void>}
 */
async function confirmRequestedKill() {
  if (killInFlight) return;
  const request = killRequest;
  const buttons = ['killConfirmBtn', 'killCancelBtn'].map((id) => document.getElementById(id));
  document.getElementById('killError').classList.add('hidden');
  killInFlight = true;
  holdConfirmFocus(document.getElementById('killModal'));
  buttons.forEach((b) => { b.disabled = true; });
  let out;
  try {
    const password = document.getElementById('killPassword').value || undefined;
    out = await answerInTime((signal) => request.kill(password, signal));
  } finally {
    killInFlight = false;
    buttons.forEach((b) => { b.disabled = false; });
  }
  if (out === NO_ANSWER) {
    showNoAnswer('kill', `No answer came. The session may or may not have ended.${request.relaunch ? ' No new one will be started.' : ''} Check the lane before you try again.`);
    if (request.onUnanswered) request.onUnanswered();
    return;
  }
  if (!out || !out.ok) {
    showStopRefusal('kill', (out && out.message) || 'Kill failed.');
    return;
  }
  closeKill();
  if (request.onKilled) request.onKilled();
}

/** Kill the session the open dialog names. */
async function confirmKill() {
  if (!killTarget) return;
  if (killRequest) {
    await confirmRequestedKill();
    return;
  }

  const pw = document.getElementById('killPassword').value;
  const body = { reason: 'Killed from landing page' };
  if (pw) body.password = pw;

  const res = await tcFetch(`/api/sessions/${encodeURIComponent(killTarget)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    showStopRefusal('kill', data.error || 'Kill failed.');
    return;
  }

  closeKill();
  await loadProjects();
}

// ── Settings Modal ──

let settingsTarget = null;
/**
 * The project as read when the open Settings form was drawn, or null while
 * there is no form. A save is compared with this and never with
 * `state.projects`, which a refresh replaces while the dialog is open (#4300).
 */
let settingsRow = null;
/** The dialog's read under way, so that one overtaken by a new opening or a close draws nothing. */
let settingsReading = null;

/**
 * Whether this open of the Settings modal is the Create flow's draft/setup
 * step (#1304) — the operator has not yet launched the first session, so
 * "Save & Launch" is offered alongside the normal Save and Cancel, letting
 * them configure Medusa/model/rules before the session boots instead of
 * after. Reset in `closeSettings()`.
 * @type {boolean}
 */
let settingsOfferLaunch = false;

/**
 * The Aider card as it read when this open of the Settings modal began
 * (#3436), normalized by `normalizeAiderForm`. A save sends only what the
 * operator changed against it, never the whole card: the project list the
 * modal opens from can lag a recent save, so resending everything would write
 * stale values over fresher ones. Null when the modal is closed. Reset in
 * `closeSettings()`.
 * @type {object|null}
 */
let settingsAiderBaseline = null;

/**
 * The Identity & Workspace card's path-health badge (#3214 R-Gate R5
 * BLOCKING 1): whether `project.path` is actually there and readable, and
 * whether it is a git repository — both already computed by `enrichProject`
 * (`lib/projects.js`: `exists`, `unreadable`, `unreadableHint`, `git`) but,
 * per that file's own comment, rendered nowhere until this (`#885`).
 * Semantic text, not color alone, carries each state for accessibility.
 * @param {object} project - A project from `state.projects`/`enrichProject`.
 * @returns {string} HTML for the two badges, separated by a middle dot.
 */
function pathHealthBadgeHtml(project) {
  // `enrichProject` (lib/projects.js) sets `exists: false` BOTH for a
  // genuinely absent directory AND for a scan that failed to read one that's
  // still there (EACCES/FDA) — `unreadable` is what tells those two apart,
  // so it must be checked FIRST (R-Gate R6 BLOCKING, PRR-A 5b19131d): a
  // real FDA failure would otherwise render as "missing" and claim the
  // directory isn't a git repo, when it was never actually inspected.
  if (project.unreadable) {
    return `<span data-tc-private style="color:var(--danger)">&#10007; Unreadable: ${esc(project.unreadable)}${project.unreadableHint ? ` — ${esc(project.unreadableHint)}` : ''}</span>`;
  }
  const pathBadge = project.exists === false
    ? `<span style="color:var(--danger)">&#10007; Path missing</span>`
    : `<span style="color:var(--primary-text)">&#10003; Path OK</span>`;
  const gitBadge = project.git
    ? `<span style="color:var(--primary-text)">&#10003; Git repository${project.git.branch ? ` (${esc(project.git.branch)})` : ''}</span>`
    : `<span style="opacity:0.7">Not a git repository</span>`;
  return `${pathBadge} &middot; ${gitBadge}`;
}

/**
 * Open the Settings modal for a project.
 *
 * `options` defaults inside the body, not `= {}` in the parameter list —
 * `test/helpers/lift.js`'s matcher finds a function's body by the first `{`
 * after its declaration text, and a brace in a default parameter value is
 * indistinguishable from that to it (confirmed: it lifted an empty body here
 * while adding this). Keeping declarations brace-free in the parameter list
 * is a cheap, permanent way to never trip that landmine for this function.
 *
 * The form is drawn from the project read for it, not from the dashboard's
 * list, whose rows can stand for a project that was not read yet (#4300).
 *
 * @param {string} name - Project name.
 * @param {object} [options]
 * @param {boolean} [options.offerLaunch] - Show "Save & Launch" (#1304),
 *   for the Create flow's draft/setup step.
 * @param {object} [options.row] - The project as just read. Without it, it is
 *   read first and this runs again with it.
 * @returns {Promise<void>|undefined} The read, when there is one.
 */
function openSettings(name, options) {
  options = options || {};
  settingsTarget = name;
  settingsOfferLaunch = Boolean(options.offerLaunch);
  document.getElementById('settingsSaveLaunchBtn').classList.toggle('hidden', !settingsOfferLaunch);
  if (!state.projects.some(p => p.name === name)) return;
  if (!options.row) return readProjectForSettings(name, options);
  const project = options.row;
  settingsRow = project;
  _setSettingsFormReady(true);
  _clearSettingsSaveStatus();
  document.getElementById('settingsTitleText').textContent = `Project Settings — ${name}`;
  // #3214: a status badge beside the title, in the sticky header bar that
  // stays on screen while #settingsBody scrolls underneath it (see this
  // modal's own inline style and public/style.css's `.settings-modal`
  // flex-column rule) — the same "Active since …" wording the project
  // card already uses (line ~736), not a new phrasing to keep in sync.
  const statusBadgeEl = document.getElementById('settingsStatusBadge');
  if (statusBadgeEl) {
    statusBadgeEl.textContent = project.session && project.session.active
      ? `Active since ${project.session.startedAt || 'unknown'}` : 'No active session';
  }

  const engineOpts = buildEngineOptions(state.engines, project.engine ? project.engine.id : '');

  // #3214 Ruling A921: computed once, reused everywhere this modal compares
  // "the dropdown's current value" against "the project's stored engine" —
  // a project stored under a Claude Code variant id (`claude-sonnet-reviewer`,
  // `claude-fable-sprint`) is EFFECTIVELY `claude` once normalized, so every
  // such comparison must use `initialSelection.engine`, never the raw
  // `project.engine.id`, or switching the dropdown away and back to
  // (normalized) `claude` would misread as "leaving the stored engine" and
  // wrongly blank out the model/effort selection just rendered.
  const initialSelection = normalizeLegacyEngineSelection(
    project.engine ? project.engine.id : '', project.model || null, project.effort || null
  );

  // #4264: Fleet Settings decides these four values for a seat of a fleet with
  // saved settings, so here they are text and a way there, not controls.
  const fleetManaged = tcManagingFleets(project).length > 0;

  const hasSession = project.session && project.session.active;

  // Silent prime toggle (#103) — rendered into a stable container so we can
  // re-render its contents when the user changes the engine dropdown without
  // touching the rest of the modal. The container is always in the DOM; it just
  // becomes empty for engines that don't advertise supportsSilentPrime.
  const initialSilentChecked = !!project.silentPrime;
  // What the operator has silent prime set to RIGHT NOW, across engine
  // switches. The inert branch renders `#settingsSilentPrimeNotApplicable`,
  // not `#settingsSilentPrime`, so recovering the state from the DOM loses it
  // the moment the dropdown passes through an engine that cannot honor it:
  // claude -> codex -> claude silently re-checked a box the operator had
  // unchecked, and saved it back on. The index caveat now rides the same
  // value, so it would vanish at the same moment and for the same wrong
  // reason.
  let silentPrimeNow = initialSilentChecked;
  // Feature Index toggle (#207, chunk 1) — always rendered; what varies by
  // engine is how much of it takes effect, which the disposition says.
  const initialFeatureIndexChecked = !!project.featureIndexEnabled;
  // `enrichProject` reports `evalAudit` for every project now, enabled or not —
  // a modal cannot render a toggle whose current value it cannot read.
  // `storedEnabled`, not `enabled`: the modal is the surface that repairs a
  // project stored on where the setting cannot apply, so it is the one place
  // that must see the raw value rather than the effective one.
  const initialEvalAuditChecked = !!(project.evalAudit && project.evalAudit.storedEnabled);
  // Project Map toggle (PIDX #360, #356) — always rendered, same as above.
  const initialProjectMapChecked = !!project.projectMapEnabled;
  // Release mode (#1492, replacing the #318 on/off checkbox; renamed
  // auto/ask -> agent/operator by #1701) — engine-agnostic. `enrichProject`
  // resolves it, legacy `versionBumpEnabled: false` and `auto`/`ask` included,
  // so the select shows what the wrap will actually do.
  const initialReleaseMode = ['off', 'agent', 'operator'].includes(project.releaseMode) ? project.releaseMode : 'operator';
  const releaseModeOpts = [
    ['agent', 'Agent — cut when the release checks pass'],
    ['operator', 'Operator — stop the wrap and let me choose'],
    ['off', 'Off — this project manages its own versioning']
  ].map(([v, label]) => `<option value="${v}"${v === initialReleaseMode ? ' selected' : ''}>${label}</option>`).join('');
  // #1697: group release authority — read-only here; transferred via the
  // group's own settings, never duplicated as a second control on this
  // modal. A DIFFERENT project's ownership is the conflict this hint exists
  // to warn about, so it must win over a group this project owns itself —
  // picking the first group with any owner could show the self-owned one
  // instead and hide a real conflict in another group.
  const releaseOwnerGroup = (project.groups || []).find(g => g.releaseOwnerProjectId !== null && g.releaseOwnerProjectId !== project.id)
    || (project.groups || []).find(g => g.releaseOwnerProjectId !== null);
  let releaseOwnerHint = '';
  if (releaseOwnerGroup) {
    releaseOwnerHint = releaseOwnerGroup.releaseOwnerProjectId === project.id
      ? `<div class="form-hint" id="settingsReleaseOwnerHint">This project holds release authority for group "${esc(releaseOwnerGroup.name)}".</div>`
      : `<div class="form-hint" id="settingsReleaseOwnerHint" style="color:var(--danger)">Release authority for group "${esc(releaseOwnerGroup.name)}" belongs to `
        + `"${esc(releaseOwnerGroup.releaseOwnerName || `project #${releaseOwnerGroup.releaseOwnerProjectId}`)}" — transfer it via the group settings before setting this project to Agent or Operator.</div>`;
  }
  // Medusa session-comms auto-enable (MED-2K9P Chunk 02) — engine-agnostic;
  // default OFF (only an explicit true opts in).
  const initialMedusaChecked = !!project.medusaEnabled;
  // #1708: what a wrap that does not say inherits for "keep the session
  // running" — engine-agnostic; default off (a wrap ends its session).
  const initialKeepRunningChecked = !!project.wrapKeepSessionRunning;
  // #2168, A85: per-project folder-trust-dialog acceptance opt-in —
  // engine-agnostic at this layer; default off (A85 ruled a global
  // "always accept" too broad for an attached repository).
  const initialAcceptFolderTrustChecked = !!project.acceptFolderTrust;
  // Medusa idle-gated wake nudge (MED-2K9P v2 T2) — engine-gated on the
  // engine's declared idle signature; default OFF (a wake spends a real turn).
  const initialMedusaWakeChecked = !!project.medusaWake;
  // What the operator has the wake set to RIGHT NOW, across engine switches.
  // Same reason `silentPrimeNow` exists: the inert branch renders
  // `#settingsMedusaWakeNotApplicable`, not `#settingsMedusaWake`, so
  // recovering the state from the DOM loses it the moment the dropdown passes
  // through an engine with no idle signature — claude -> codex -> claude would
  // silently drop a tick the operator had just made.
  let medusaWakeNow = initialMedusaWakeChecked;
  // Authorization toggle: Allow sub-agent parallelization (#1257) — engine-gated
  // on the engine's declared `supportsSubagentDispatch`; default OFF (the
  // toggle grants a Builder session the authorization to fan out, it does not
  // decide per task on its own).
  const initialSubagentParallelizationChecked = !!project.subagentParallelizationEnabled;
  let subagentParallelizationNow = initialSubagentParallelizationChecked;
  // Provenance line (#1885) — engine-agnostic control, off by default. What
  // each engine's files carry is said in the hint, since the answer is per
  // file rather than per engine.
  // `enrichProject` always sends the default template, so it is never restated here.
  const provenanceSetting = project.provenanceWatermark
    || { enabled: false, template: null, defaultTemplate: '', warning: null };
  // #3346: the modal's 3 groupings (originally #3214's side-by-side
  // responsive cards) are now rail categories — one shown at a time via
  // #settingsCategoryRail. `.ps-category-section`/`.ps-category-rail-item`
  // are this modal's OWN classes (public/style.css extends the same rule
  // bodies #3319's `.gs-category-*` already has, under a second selector) —
  // not a reuse of the Global Settings classes themselves, because that
  // modal's `_gsShowCategory` queries `.gs-category-section` with an
  // unscoped `document.querySelectorAll`, which would otherwise toggle this
  // modal's sections' hidden state too (and vice versa) even while the other
  // modal is closed. `_psShowCategory`/`_psWireCategoryRail` below are this
  // modal's own independent, equally-scoped pair. Every existing field keeps
  // its exact id and inner markup; only the OUTER grouping changed, so every
  // id a caller or a test already reaches for is still exactly where it was.
  // `title` stays the FIRST argument, same position #3214 originally gave
  // it — test/engine-model-picker.test.js's "settingsCard title escaping"
  // suite (R-Gate R1 BLOCKING 3) extracts it by regex as settingsCard's
  // first quoted string argument. It keeps the escaped in-content heading
  // that fix required: the rail button beside it labels the category for
  // navigation, but is static markup in index.html, not this escaped
  // dynamic string, so dropping this heading would have silently dropped
  // that fix's own guarantee.
  const settingsCard = (title, category, bodyHtml) => `
    <section id="psPanel-${category}" role="tabpanel" aria-labelledby="${PS_RAIL_IDS[category]}" tabindex="0" class="ps-category-section" data-ps-category="${category}" hidden>
      <h4 style="margin:0 0 10px; font-size:0.95em; text-transform:uppercase; letter-spacing:0.03em; opacity:0.75;">${esc(title)}</h4>
      ${bodyHtml}
    </section>`;

  document.getElementById('settingsBody').innerHTML = `
      ${settingsCard('AI Engine, Model & Effort — Launch Mode', 'engine', `
        <div class="form-group" data-tc-setting="engine">
          ${fleetManaged ? `<input type="hidden" id="settingsEngine" value="${esc(project.engine ? project.engine.id : '')}">
          <div id="settingsFleetManaged">${renderFleetManagedSettings(project)}</div>` : `<label class="form-label" for="settingsEngine">Engine</label>
          <select class="form-select" id="settingsEngine">${engineOpts}</select>
          <div class="form-hint">Takes effect on next session launch</div>`}
          <div id="settingsGeneratedConfigContainer"></div>
        </div>
        <div id="settingsModelEffortContainer"></div>
        <div id="settingsAiderContainer"></div>
        <div id="settingsLaunchModeContainer"></div>
        <div class="settings-toggles-grid">
          <div id="settingsSilentPrimeContainer" data-tc-setting="silentPrime"></div>
          <div class="form-group">
            <label class="gs-toggle-label">
              <span>Enable Medusa session comms</span>
              <input type="checkbox" id="settingsMedusa" ${initialMedusaChecked ? 'checked' : ''}>
              <span class="toggle-switch"></span>
            </label>
            <div class="form-hint">Auto-start this project's sessions on the Medusa switchboard so inbound messages badge in the banner without a manual toggle. Off by default; the banner control is always available as a per-session override.</div>
          </div>
          <div id="settingsMedusaWakeContainer"></div>
          <div class="form-group" data-tc-setting="acceptFolderTrust">
            <label class="gs-toggle-label">
              <span>Accept the folder-trust dialog at launch</span>
              <input type="checkbox" id="settingsAcceptFolderTrust" ${initialAcceptFolderTrustChecked ? 'checked' : ''}>
              <span class="toggle-switch"></span>
            </label>
            <div class="form-hint">Only the Operator decides this. When it is on, TangleClaw answers the engine's first-run "Do you trust this folder?" dialog for this project. Before the engine starts, and again the moment this is turned on, TangleClaw writes the engine's own trust record for the folder, so the dialog is not drawn; if the engine still draws it, TangleClaw sends the engine's declared answer only after positively seeing that dialog, never blind. A project created in TangleClaw starts with this on; a seat a fleet coordinator provisions starts with the coordinator's own setting; an attached repository starts with it off, whatever its files say. Turning it off stops TangleClaw from answering, and leaves a trust record it already wrote in the engine's file. Accepting lets the folder's own hooks, MCP servers and permission rules run, so turn it off for a repository you do not trust.</div>
          </div>
        </div>`)}
      ${settingsCard('Fleet & Authority', 'fleet', `
        <div class="form-group">
          <label class="form-label">Role &amp; authority</label>
          <div class="form-hint" id="settingsRoleBadge">
            ${project.fleetCoordinator ? 'Fleet Coordinator' : 'Standard project'}
            ${project.decisionAuthorityPolicy ? ` &middot; decision authority: <code>${esc(project.decisionAuthorityPolicy)}</code>` : ''}
            ${project.medusaEnabled ? ' &middot; Medusa comms enabled' : ''}
          </div>
        </div>
        <div id="settingsFleetAuthority">${renderFleetAuthoritySection(project)}</div>
        <div class="form-group" data-tc-setting="mayMergePrs">
          <label class="isolation-override-switch">
            <input type="checkbox" id="settingsMayMergePrs" role="switch" aria-describedby="mergePermissionStatus" disabled>
            <span class="toggle-switch" aria-hidden="true"></span>
            <span>May merge PRs</span>
          </label>
          <div class="form-hint" id="mergePermissionStatus" role="status">Checking merge permission…</div>
          <div class="form-hint">Only a signed-in Operator can change this. Confirmation saves and records the decision immediately. Merge methods and review holds still apply.</div>
        </div>
        <div class="form-group" id="settingsSiblingAuthority">
          <div class="form-label">Coordinator sibling authority</div>
          <div class="form-hint">A verified Fleet Coordinator may change its sibling seats' settings and relaunch them at a chunk boundary (#3455). That authority comes from the fleet's governed policy and the coordinator's verification, not from a setting on this page.</div>
        </div>`)}
      ${settingsCard('Rules & Wrap', 'rules', `
        <div id="settingsInheritedRules">${renderInheritedRulesStack(project)}</div>
        ${renderProjectRulesSection(project)}
        <div class="settings-toggles-grid">
          <div class="form-group" data-tc-setting="releaseMode">
            <label class="form-label" for="settingsReleaseMode">Release mode</label>
            <select class="form-select" id="settingsReleaseMode">${releaseModeOpts}</select>
            <div class="form-hint">Whether a wrap cuts a release: promote CHANGELOG <code>[Unreleased]</code> and bump the project's semver — from the Version file path setting if set, otherwise <code>version.json</code> then <code>package.json</code>. <strong>Agent</strong> cuts when the release checks pass (entries in <code>[Unreleased]</code>, the active build plan finished), holds mid-plan, and asks when it can't tell. <strong>Operator</strong> stops any wrap that has a release to cut at the version bump, for you to choose Cut or Hold. <strong>Off</strong> never cuts, for projects that manage their own versioning. The wrap dialog's Release choice overrides Agent and Operator for one wrap.</div>
            ${releaseOwnerHint}
          </div>
          <div class="form-group" data-tc-setting="wrapKeepSessionRunning">
            <label class="gs-toggle-label">
              <span>Keep the session running after a wrap</span>
              <input type="checkbox" id="settingsWrapKeepRunning" ${initialKeepRunningChecked ? 'checked' : ''}>
              <span class="toggle-switch"></span>
            </label>
            <div class="form-hint">What a wrap does to this project's session when it completes, if whoever started it did not choose: another session, the Project Manager or a script. On, the session keeps running; off, the wrap ends it. The wrap dialog starts from this setting and can override it for one wrap. A wrap that stops, fails or is cancelled always leaves the session running.</div>
          </div>
        </div>`)}
      ${settingsCard('Advanced', 'advanced', `
        <div class="form-group">
          <label class="form-label" for="settingsName">Name</label>
          <input type="text" class="form-input" id="settingsName" value="${esc(name)}"
                 autocomplete="off" autocorrect="off" autocapitalize="off"
                 ${hasSession ? 'disabled' : ''}>
          ${hasSession ? '<div class="form-hint" style="color:var(--danger)">Cannot rename while a session is active</div>' : ''}
        </div>
        <div class="form-group">
          <label class="form-label">Workspace path</label>
          <div class="form-hint" id="settingsPathBadge" data-tc-private style="font-family:monospace; word-break:break-all;">${esc(project.path || 'unknown')}</div>
          <div class="form-hint" id="settingsPathHealthBadge">${pathHealthBadgeHtml(project)}</div>
        </div>
        <div class="form-group" data-tc-setting="tags">
          <label class="form-label" for="settingsTags">Tags (comma-separated)</label>
          <input type="text" class="form-input" id="settingsTags" value="${esc((project.tags || []).join(', '))}"
                 autocomplete="off" autocorrect="off" autocapitalize="off">
        </div>
        <div class="form-group" data-tc-setting="versionFilePath">
          <label class="form-label" for="settingsVersionFilePath">Version file path</label>
          <input type="text" class="form-input" id="settingsVersionFilePath" placeholder="version.json" value="${esc(project.versionFilePath || '')}">
          <div class="form-hint">Leave blank to probe <code>version.json</code>, then <code>package.json</code>. Set this when the file has a different name or case (e.g. <code>VERSION.json</code>) — the probe only tests the lowercase name, so on a case-sensitive filesystem it would otherwise miss and bump <code>package.json</code> instead. Must be a relative path inside the project.</div>
        </div>
        <div class="settings-toggles-grid">
          <div id="settingsFeatureIndexContainer" data-tc-setting="featureIndexEnabled"></div>
          <div id="settingsProjectMapContainer" data-tc-setting="projectMapEnabled"></div>
          <div id="settingsEvalAuditContainer"></div>
          <div id="settingsSubagentParallelizationContainer"></div>
          <div class="form-group" data-tc-setting="provenanceWatermark">
            <label class="gs-toggle-label">
              <span>Mark generated files with this project's name</span>
              <input type="checkbox" id="settingsProvenance" ${provenanceSetting.enabled ? 'checked' : ''}>
              <span class="toggle-switch"></span>
            </label>
            <label class="form-label" for="settingsProvenanceTemplate">Provenance line</label>
            <input type="text" class="form-input" id="settingsProvenanceTemplate" maxlength="120"
                   placeholder="${esc(provenanceSetting.defaultTemplate)}" value="${esc(provenanceSetting.template || '')}"
                   autocomplete="off" autocorrect="off" autocapitalize="off">
            <div class="form-hint" id="settingsProvenancePreview"></div>
            ${provenanceSetting.warning ? `<div class="form-hint" style="color:var(--danger)">${esc(provenanceSetting.warning)}</div>` : ''}
            <div class="form-hint">Adds one comment line naming this project to the files TangleClaw writes whole and keeps private: the session prime and re-entry notes (while silent prime is on), the UI wrap advisory, and a <code>.codex.yaml</code> or <code>.aider.conf.yml</code> that git ignores. It never touches <code>CLAUDE.md</code>, <code>AGENTS.md</code>, a config file git does not ignore, or any other file you own, so on an engine with no config file (OpenClaw) only the files in <code>.tangleclaw/</code> carry it. Off by default. Leave the line blank for the default; <code>{project}</code> and <code>{engine}</code> are the only placeholders. A change reaches each file the next time TangleClaw regenerates it — usually the next session launch — not when you save.</div>
          </div>
        </div>
        ${renderAdvancedReadOnlySection(project)}`)}`;

  _psShowCategory(PS_CATEGORIES[0]);
  _psWireCategoryRail();
  _psSyncRailOrientation();

  // Provenance preview (#1885): what the line will read, with this project's
  // name and the engine now selected. `tcProvenancePreview` owns the wording.
  const renderProvenancePreview = () => {
    const templateEl = document.getElementById('settingsProvenanceTemplate');
    const enabledEl = document.getElementById('settingsProvenance');
    const previewEl = document.getElementById('settingsProvenancePreview');
    if (!templateEl || !enabledEl || !previewEl) return;
    const engineEl = document.getElementById('settingsEngine');
    previewEl.textContent = tcProvenancePreview(templateEl.value, provenanceSetting.defaultTemplate,
      { project: name, engine: engineEl ? engineEl.value : '' }, enabledEl.checked);
  };
  renderProvenancePreview();
  ['settingsProvenanceTemplate', 'settingsProvenance', 'settingsEngine'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener(id === 'settingsProvenanceTemplate' ? 'input' : 'change', renderProvenancePreview);
  });

  /**
   * Re-render both index toggles for an engine and a silent-prime state,
   * carrying over whatever each checkbox currently shows.
   *
   * Both, always: their caveat comes from the same two inputs, so re-rendering
   * one without the other leaves the modal telling the operator that half of
   * one setting is dead while the identical loss on its neighbour goes unsaid.
   *
   * @param {string} engineId - The engine dropdown's current value.
   * @param {boolean} silentChecked - The silent-prime state now on screen.
   * @returns {void}
   */
  const renderIndexToggles = (engineId, silentChecked) => {
    const featureEl = document.getElementById('settingsFeatureIndex');
    const mapEl = document.getElementById('settingsProjectMap');
    renderFeatureIndexToggle(engineId,
      featureEl ? featureEl.checked : initialFeatureIndexChecked,
      project.engine || null, silentChecked);
    renderProjectMapToggle(engineId,
      mapEl ? mapEl.checked : initialProjectMapChecked,
      project.engine || null, silentChecked);
  };

  // Initial render — based on the project's current engine
  renderSilentPrimeToggle(project.engine ? project.engine.id : '', initialSilentChecked,
    project.engine || null);
  renderEvalAuditToggle(project.engine ? project.engine.id : '', initialEvalAuditChecked,
    project.engine || null, project.evalAudit || null);
  renderIndexToggles(project.engine ? project.engine.id : '', initialSilentChecked);
  renderGeneratedConfigNotice(project.engine ? project.engine.id : '', project.engine || null);
  renderMedusaWakeToggle(project.engine ? project.engine.id : '', initialMedusaWakeChecked,
    project.engine || null);
  renderSubagentParallelizationToggle(project.engine ? project.engine.id : '',
    initialSubagentParallelizationChecked, project.engine || null);
  renderLaunchModeSettings(
    project.engine ? project.engine.id : '',
    project.defaultLaunchMode || 'default',
    project.showLaunchModePicker !== false,
    null,
    project.engine || null,
    fleetManaged
  );
  renderStartupRulesWarning(project.engine ? project.engine.id : '', project.engine || null);
  // (#2188) Async — may resolve after the modal is already visible, same as
  // `loadProjectRules` below; the container starts empty rather than blocking
  // the rest of the modal on a network round-trip.
  // #3214 Ruling A921: a project stored under a Claude Code variant id shows
  // and saves through the plain `claude` 3-phase picker, not a blank one —
  // `initialSelection` (computed once, above) already carries the normalized
  // engine/model/effort for exactly this.
  if (!fleetManaged) renderModelEffortPicker(initialSelection.engine, initialSelection.model, initialSelection.effort);
  // #3436: the Aider host/model card, shown only while the dropdown is Aider.
  let aiderFormNow = project.aiderSettings || null;
  settingsAiderBaseline = aiderFormFromSettings(aiderFormNow);
  renderAiderSettings(initialSelection.engine, aiderFormNow);
  // CC-6 (#381): populate the per-project rule lists (async) once the
  // modal markup is in the DOM. project.id is the DB id the API scopes on.
  loadProjectRules(project.id, project.name);
  // #3463: the Fleet & Authority tab's chain roles and the Rules & Wrap tab's
  // inherited layers, read after the markup is in place, same as the rules.
  loadFleetAuthority(project);
  loadInheritedGlobalRules();

  // Re-render on engine dropdown change (chunk 3 polish — Critic Mn5). Without
  // this, switching the dropdown to an engine that lacks supportsSilentPrime
  // leaves a stale checkbox visible; the backend rejects gracefully but the user
  // shouldn't be able to send a doomed request in the first place. Launch-mode
  // settings re-render for the same reason: mode keys are engine-specific, so a
  // stale selection would be rejected by the PATCH validation.
  document.getElementById('settingsEngine').addEventListener('change', (e) => {
    const checkbox = document.getElementById('settingsSilentPrime');
    // The live control when there is one; otherwise the remembered state, which
    // an inert engine cannot have changed.
    if (checkbox) silentPrimeNow = checkbox.checked;
    const checkedNow = silentPrimeNow;
    renderSilentPrimeToggle(e.target.value, checkedNow, project.engine || null);
    // The index toggles stay live on every engine, but what they say does not:
    // an engine that delivers no hidden prime maintains the file and tells no
    // session it is there. Re-rendered here so the operator reads that before
    // saving, not after a launch that quietly does half the job.
    renderIndexToggles(e.target.value, checkedNow);
    // The engine the operator just picked may carry no config file at all, and
    // then the project's rules and TangleClaw's guides reach no session on it.
    // Rendered against the dropdown rather than the saved engine so they read
    // it while deciding, not after a launch that silently dropped the lot.
    renderGeneratedConfigNotice(e.target.value, project.engine || null);
    // The wake nudge is typed into the engine's own pane, so switching to an
    // engine with no measured idle signature costs the setting entirely. Same
    // reason as above: read it while deciding, not after a save.
    // The live control when there is one; otherwise the remembered state, which
    // an inert engine cannot have changed.
    const wakeEl = document.getElementById('settingsMedusaWake');
    if (wakeEl) medusaWakeNow = wakeEl.checked;
    renderMedusaWakeToggle(e.target.value, medusaWakeNow, project.engine || null);
    // Sub-agent parallelization authorization (#1257) is gated the same way:
    // read while deciding, not after a save that silently dropped it.
    const subagentEl = document.getElementById('settingsSubagentParallelization');
    if (subagentEl) subagentParallelizationNow = subagentEl.checked;
    renderSubagentParallelizationToggle(e.target.value, subagentParallelizationNow, project.engine || null);
    const auditEl = document.getElementById('settingsEvalAudit');
    renderEvalAuditToggle(e.target.value,
      auditEl ? auditEl.checked : initialEvalAuditChecked,
      project.engine || null, project.evalAudit || null);
    // The mode is not carried over from the control: it was a choice about the
    // engine the dropdown just left. The picker toggle is, since it says how
    // this project launches whichever engine runs.
    const showEl = document.getElementById('settingsShowLaunchPicker');
    const storedMode = project.defaultLaunchMode || 'default';
    const leavesStoredEngine = e.target.value !== initialSelection.engine;
    renderLaunchModeSettings(
      e.target.value,
      tcLaunchModeForEngine(project, e.target.value),
      showEl ? showEl.checked : (project.showLaunchModePicker !== false),
      leavesStoredEngine && storedMode !== 'default' ? (project.engine || null) : null,
      project.engine || null
    );
    // The startup-rules warning is a per-engine capability fact, not a
    // per-launch choice, so it tracks the dropdown exactly like the toggles
    // above — stale otherwise the moment the operator switches engines
    // without reopening the modal (#1269, PRR-A/Integrator HOLD on PR #2748).
    renderStartupRulesWarning(e.target.value, project.engine || null);
    // #3436: carry what the operator typed across a switch away and back, so
    // a stray click on the dropdown does not cost them the card's values.
    aiderFormNow = readAiderSettingsForm() || aiderFormNow;
    renderAiderSettings(e.target.value, aiderFormNow);
    // (#2188) A model/effort selection means nothing to a different engine's
    // CLI, so it is NOT carried over on a dropdown change — mirrors
    // `modelAfterUpdate`/`effortAfterUpdate`'s own `changesEngine` check
    // server-side exactly: switching back to the project's STORED engine
    // (never having saved) still shows what is actually stored for it.
    const backToStoredEngine = e.target.value === initialSelection.engine;
    renderModelEffortPicker(e.target.value,
      backToStoredEngine ? initialSelection.model : null,
      backToStoredEngine ? initialSelection.effort : null);
  });

  // Turning silent prime off costs the operator the index pointers too — the
  // gate is a triple, and this is the one leg they control. Delegated to the
  // container, which survives every re-render, rather than bound to the
  // checkbox, which `renderSilentPrimeToggle` replaces on each engine change.
  const silentPrimeHost = document.getElementById('settingsSilentPrimeContainer');
  if (silentPrimeHost) {
    silentPrimeHost.addEventListener('change', (e) => {
      if (!e.target || e.target.id !== 'settingsSilentPrime') return;
      silentPrimeNow = e.target.checked;
      renderIndexToggles(document.getElementById('settingsEngine').value, silentPrimeNow);
    });
  }

  _showSettingsDialog();
  if (typeof loadMergePermission === 'function') loadMergePermission(name);
}

// A separate decision, never part of Save Properties or Save & Launch.
async function loadMergePermission(name) {
  const toggle = document.getElementById('settingsMayMergePrs');
  const status = document.getElementById('mergePermissionStatus');
  if (!toggle || !status) return;
  const url = `/api/projects/${encodeURIComponent(name)}`;
  const current = () => settingsTarget === name && document.getElementById('settingsMayMergePrs') === toggle;
  const unavailable = () => {
    if (!current()) return;
    toggle.disabled = true;
    toggle.indeterminate = true;
    status.textContent = 'Could not verify merge permission. Reopen settings to check the current decision.';
  };
  function render(decision) {
    if (!current()) return;
    if (!decision || typeof decision.revision !== 'string' || decision.name !== name) return unavailable();
    toggle.checked = decision.enabled;
    toggle.indeterminate = false;
    toggle.disabled = !decision.canEdit || (!decision.eligible && !decision.enabled);
    status.textContent = decision.effective ? `Allowed for ${decision.target}.`
      : decision.enabled ? 'Inactive. The original checkout or its eligibility changed. Turn off to revoke the saved decision.'
        : decision.eligible ? `Off for ${decision.target}.` : 'Unavailable. Requires a unique standalone checkout with a readable Git origin.';
    toggle.onchange = async () => {
      const enabled = toggle.checked;
      toggle.checked = decision.enabled;
      if (!current() || toggle.disabled || enabled === decision.enabled) return;
      const action = enabled ? `Allow ${name} to merge pull requests in ${decision.target}?` : `Revoke merge permission for ${name}?`;
      if (!window.confirm(action)) return;
      toggle.disabled = true;
      status.textContent = 'Saving merge permission…';
      try {
        render(await fleetGovernanceWrite(url, 'PATCH', {
          mayMergePrs: enabled,
          mergePermissionRevision: decision.revision
        }));
      } catch { unavailable(); }
    };
  }
  try { render(await api(url + '?mergePermission=1')); } catch { unavailable(); }
}

/**
 * Read one project for its Settings form, then draw the form (#4300). Without
 * an answer, or with one that says the settings were not read, there is no
 * form and nothing to save: the dialog says so and offers to try again.
 * @param {string} name - Project name.
 * @param {object} options - As for {@link openSettings}.
 * @returns {Promise<void>}
 */
async function readProjectForSettings(name, options) {
  const reading = settingsReading = {};
  settingsRow = null;
  _setSettingsFormReady(false);
  _clearSettingsSaveStatus();
  document.getElementById('settingsTitleText').textContent = `Project Settings — ${name}`;
  document.getElementById('settingsStatusBadge').textContent = '';
  const body = document.getElementById('settingsBody');
  body.innerHTML = '<div class="form-hint" role="status">Reading this project\'s settings…</div>';
  _showSettingsDialog();
  const row = await api(`/api/projects/${encodeURIComponent(name)}`);
  if (reading !== settingsReading) return;
  if (row && !row.settingsUnread) {
    openSettings(name, Object.assign({}, options, { row }));
    return;
  }
  body.innerHTML = `
    <div id="settingsUnread" role="alert">
      <p>This project's settings could not be read, so they are not shown and cannot be saved here.</p>
      ${row ? `<div class="form-hint" data-tc-private>${esc(row.path || '')}</div><div class="form-hint">${pathHealthBadgeHtml(row)}</div>`
    : `<div class="form-hint">${esc(api.lastError || 'The server did not answer.')}</div>`}
      <button type="button" class="btn btn-small" data-action="settings-read-again">Try again</button>
    </div>`;
}

/**
 * Turn the parts of the Settings dialog that need a form on or off: the tabs
 * and both Save buttons.
 * @param {boolean} ready
 * @returns {void}
 */
function _setSettingsFormReady(ready) {
  document.getElementById('settingsCategoryRail').classList.toggle('hidden', !ready);
  for (const id of ['settingsSaveBtn', 'settingsSaveLaunchBtn']) document.getElementById(id).disabled = !ready;
}

/**
 * Show the Settings dialog and put the focus into it.
 * @returns {void}
 */
function _showSettingsDialog() {
  const modal = document.getElementById('settingsModal');
  // #3834: focus goes into the dialog as it opens, so the first Escape closes
  // it (the page's shared modal keys act only on the dialog holding focus),
  // and `closeSettings` puts it back on the control that opened it.
  const dialogEl = typeof modal.querySelector === 'function' ? modal.querySelector('[role="dialog"]') : null;
  if (dialogEl && !modal.classList.contains('open')) modal._tcReturnFocus = document.activeElement || null;
  modal.classList.add('open');
  if (dialogEl && typeof dialogEl.focus === 'function') {
    dialogEl.setAttribute('tabindex', '-1');
    dialogEl.focus({ preventScroll: true });
  }
}

/**
 * Say, next to the engine dropdown, when the engine selected there carries no
 * config file — and so delivers none of the project's rules block, the Global
 * Rules document, or the PortHub, shared-docs and session-memory guides
 * (#1251, ADR 0013).
 *
 * There is no control to disable here: `rules.core` / `rules.extensions` have
 * no UI, and the modal's "Project Rules" section is the free-text
 * `session_rules` feature, a different thing with the same word. What the
 * operator is owed is the statement, and it belongs where the engine is chosen
 * because choosing the engine is what costs them the carrier.
 *
 * The sentence is rendered, never composed here — `tcSettingDisposition` is the
 * one owner of what the operator reads, and its engine-specific half comes off
 * the profile itself. Nothing is rendered when the engine has a config file,
 * because then the whole setting works and there is nothing to say.
 *
 * @param {string} engineId - Engine id from the dropdown's current value
 * @param {object|null} [projectEngine] - The project's own enriched engine, for
 *   the connection-backed ids `state.engines` omits. Also the carrier for
 *   `pluginGoverned` (#1268) — a per-PROJECT fact `enrichProject` attaches to
 *   this same object, not a per-engine one, so it rides here rather than the
 *   candidate `profile` resolved below.
 */
function renderGeneratedConfigNotice(engineId, projectEngine) {
  const container = document.getElementById('settingsGeneratedConfigContainer');
  if (!container) return;
  const profile = tcResolveEngineProfile(state.engines, engineId, projectEngine);
  // The enriched project carries no `rules`, so the disposition's `chosen` and
  // `level` are the shipped-default answer here. Neither reaches the operator:
  // this renders `reason`, which turns on the engine alone.
  // `facts.pluginGoverned` is the one addition (#1268): read off `projectEngine`
  // because it is a project fact, not a fact about whichever engine is being
  // previewed in the dropdown.
  const facts = { pluginGoverned: Boolean(projectEngine && projectEngine.pluginGoverned) };
  const disposition = tcSettingDisposition('generatedConfig', null, profile, facts);
  container.innerHTML = disposition.applies
    ? ''
    : `<div class="form-hint form-hint--caveat">${esc(disposition.reason)}</div>`;
}

/**
 * Base path for the per-engine sub-resource endpoints the Model + Effort
 * picker reads (`/models`, `/effort` suffixes) — the same projected-response
 * category as the engine inventory's own per-id endpoint (#2747, #764),
 * never the raw, unprojected single-engine introspection route
 * `test/engine-picker-gating.test.js` pins no browser code may fetch (#736).
 * Built from this base rather than a per-call literal so that guard's static
 * scan — which looks for the shape a raw per-id fetch actually takes —
 * reads this the same way it already reads the roster's own plain
 * `/api/engines` fetch, not as a new instance of the thing it exists to
 * catch.
 */
const ENGINES_API_BASE = '/api/engines';

/**
 * Per-container render generation for the Model/Effort picker family
 * (#3518) — `renderModelEffortPicker`/`renderEffortPicker` (Settings/Launch
 * modal) and `_renderModelEffortPicker`/`_renderEffortSelect` (Global/Admin/
 * Advisor default cards). Keyed by the container/body id each render pass
 * actually paints into, the same `peekGeneration`/`groupsRenderGeneration`
 * shape above, widened to a map because several of these containers can be
 * live at once (a project's Settings modal and a Global Settings card are
 * different containers, each with its own independent in-flight sequence).
 * An older in-flight call for the SAME container must never win over a
 * newer one, even when the container is still attached to the document —
 * a captured-node check alone passes on an engine-change-then-change-back,
 * since the container itself never moved. A plain object, not a `Map`, on
 * purpose: `test/helpers/lift.js`'s balanced-brace matcher finds a
 * declaration's body at its first open-brace character, and `new Map()`
 * has none — the lift would silently scan into the next unrelated
 * declaration instead.
 * @type {Object<string, number>}
 */
const modelEffortRenderGeneration = {};

/**
 * Claim a fresh generation for `key` (#3518). Call once, synchronously,
 * before the first await in a render pass; after every later await, pass
 * the returned number back to {@link _modelEffortStillCurrent}.
 * @param {string} key - The container/body id this pass renders into.
 * @returns {number}
 */
function _claimModelEffortGeneration(key) {
  const next = (modelEffortRenderGeneration[key] || 0) + 1;
  modelEffortRenderGeneration[key] = next;
  return next;
}

/**
 * Whether a render pass may still paint, read a value from, or attach a
 * listener to `capturedNode` (#3518 invariants 1–2): its generation for
 * `key` must still be current (no newer call for the same container has
 * started since), AND `document.getElementById(id)` must still resolve to
 * the EXACT node this pass captured before its await — not merely
 * truthy, and not merely "still in the document": a modal close/reopen or
 * a body re-render can detach the old node, or replace it with a new one
 * sharing the same id, and either way the old node is no longer the live
 * answer for that id.
 * @param {string} key - The container/body id passed to {@link _claimModelEffortGeneration}.
 * @param {number} myGeneration - What that call returned.
 * @param {string} id - The DOM id to re-resolve.
 * @param {Node} capturedNode - The node captured before the await.
 * @returns {boolean}
 */
function _modelEffortStillCurrent(key, myGeneration, id, capturedNode) {
  return modelEffortRenderGeneration[key] === myGeneration && document.getElementById(id) === capturedNode;
}

/**
 * Render the Model + Effort pickers (#2188) for whichever engine the
 * dropdown now shows — nothing for an engine that offers neither.
 *
 * Fetched live from `GET /api/engines/:id/models` and
 * `GET /api/engines/:id/effort?model=<id>` rather than read off
 * `state.engines`: the client engine shape (`engineClientPayload`) is a
 * capability projection, not a live, account-confirmed roster, and a model's
 * or effort level's availability can change between page loads (an
 * installed CLI's roster, Codex's per-model reasoning-effort set) in a way
 * nothing else on this page polls for.
 *
 * Effort depends on the model for a `perModel` engine (Codex today), so a
 * change to the Model select re-renders the Effort half alone — not a full
 * re-render of this function, which would otherwise discard whatever the
 * operator had just picked for effort while the request round-trips.
 *
 * @param {string} engineId - The engine dropdown's current value.
 * @param {string|null} [selectedModel] - Preselect, normally the project's stored model.
 * @param {string|null} [selectedEffort] - Preselect, normally the project's stored effort.
 * @param {object} [ids] - Element ids, so the same picker can render into
 *   either the Settings modal (the defaults) or the Launch modal's own
 *   one-launch-override copy without a DOM id collision between the two —
 *   `containerId`, `effortContainerId`, `modelSelectId`, `effortSelectId`.
 * @returns {Promise<void>}
 */
async function renderModelEffortPicker(engineId, selectedModel, selectedEffort, ids) {
  // Defaults written inside the body, not as an object-literal default on
  // the signature: `test/helpers/lift.js`'s balanced-brace matcher finds a
  // function's body at its first open-brace character, and a `{}` default
  // parameter value is indistinguishable from that — any test that lifts
  // this declaration would get the bare signature back, not the real body
  // (#3518).
  if (selectedModel === undefined) selectedModel = null;
  if (selectedEffort === undefined) selectedEffort = null;
  ids = ids || {};
  const containerId = ids.containerId || 'settingsModelEffortContainer';
  const effortContainerId = ids.effortContainerId || 'settingsEffortContainer';
  const modelSelectId = ids.modelSelectId || 'settingsModel';
  const effortSelectId = ids.effortSelectId || 'settingsEffort';
  const container = document.getElementById(containerId);
  if (!container) return;
  const myGeneration = _claimModelEffortGeneration(containerId);
  if (!engineId) { container.innerHTML = ''; return; }
  const modelsResp = await api(`${ENGINES_API_BASE}/${encodeURIComponent(engineId)}/models`);
  // #3518: the Settings modal may have closed, or its body re-rendered,
  // while that fetch was in flight — the container captured above can now
  // be detached, or a NEW container sharing this id may have taken its
  // place. Either way, painting, reading a value from, or attaching a
  // listener to the OLD node would be wrong (a stale write nobody sees,
  // or — the bug this fixes — a `null` from a later `getElementById` that
  // only finds the live tree). Return quietly; nothing to paint for.
  if (!_modelEffortStillCurrent(containerId, myGeneration, containerId, container)) return;
  // Without an answer there is no control at all, so a save leaves the stored
  // model alone: a select that showed "engine default" would clear it (#4265).
  if (!modelsResp || modelsResp.state === 'invalid') {
    container.innerHTML = _modelsNotShownHtml(modelsResp);
    return;
  }
  if (modelsResp.models.length === 0) {
    // #3214 Ruling A921: no model axis today ALSO means no effort axis —
    // Claude and Codex both declare `models`, Antigravity and Aider declare
    // neither (lib/engines.js's ENGINE_EFFORT comment: Antigravity's own
    // model ids already bake effort in, and a models block for either would
    // lock their launches in `MODEL_ADMISSION_HELD` forever — no control
    // adapter exists in lib/profile-reconciler.js for them). Render both
    // halves as visible, disabled "Engine default" placeholders instead of
    // leaving the card blank, so its shape is the same across all 4 engines.
    container.innerHTML = `
      <div class="form-group">
        <label class="form-label" for="${esc(modelSelectId)}">Model</label>
        <select class="form-select" id="${esc(modelSelectId)}" disabled><option value="">Engine default (CLI-managed)</option></select>
      </div>
      <div id="${esc(effortContainerId)}">
        <div class="form-group">
          <label class="form-label" for="${esc(effortSelectId)}">Reasoning effort</label>
          <select class="form-select" id="${esc(effortSelectId)}" disabled><option value="">Engine default (CLI-managed)</option></select>
        </div>
      </div>`;
    return;
  }
  const optionsHtml = (answer, selected) => tcBuildModelOptions(answer, selected, esc, 'None (engine default)');
  container.innerHTML = `
    <div class="form-group">
      <label class="form-label" for="${esc(modelSelectId)}">Model</label>
      <select class="form-select" id="${esc(modelSelectId)}">${optionsHtml(modelsResp, selectedModel)}</select>
      <div id="${esc(modelSelectId)}Source"></div>
      <div class="form-hint">Applies to the next launch; a running session is unaffected.</div>
    </div>
    <div id="${esc(effortContainerId)}"></div>`;

  const modelEl = document.getElementById(modelSelectId);
  // #3518: just painted by this same (still-current) call, so `modelEl`
  // is expected to exist — but a floor, never a crash, is cheap to keep
  // honest against a markup change or an unexpected synchronous listener
  // reacting to the innerHTML write just above.
  if (!modelEl) return;
  await renderEffortPicker(engineId, modelEl.value || null, selectedEffort, ids);
  // #3518: re-checked after this inner await too — the effort fetch can
  // take long enough for the modal to close before control returns here.
  if (!_modelEffortStillCurrent(containerId, myGeneration, modelSelectId, modelEl)) return;
  modelEl.addEventListener('change', (e) => {
    renderEffortPicker(engineId, e.target.value || null, null, ids);
  });
  tcShowModelSource(modelEl, document.getElementById(`${modelSelectId}Source`), modelsResp, {
    options: (answer) => optionsHtml(answer, modelEl.value),
    read: () => _readModelsAgain(engineId),
    onNew: () => {
      if (!document.getElementById(effortSelectId)) renderEffortPicker(engineId, modelEl.value || null, modelEl.value === selectedModel ? selectedEffort : null, ids);
    }
  });
}

/**
 * What stands in place of a model picker when there is no list to pick from (#4265).
 * @param {{errors: string[]}|null} answer - From `GET /api/engines/:id/models`: broken settings, or no answer at all.
 * @returns {string} HTML
 */
function _modelsNotShownHtml(answer) {
  const reason = answer ? answer.errors.join('; ') : api.lastError || 'no answer';
  return `<div class="form-hint form-hint--caveat">The models cannot be shown (${esc(reason)}). What is stored stays as it is.</div>`;
}

/**
 * Have the server read an engine's own model list again (#4265).
 * @param {string} engineId
 * @returns {Promise<object|null>} The new answer of `GET /api/engines/:id/models`, null when it failed.
 */
function _readModelsAgain(engineId) {
  return apiMutate(`${ENGINES_API_BASE}/${encodeURIComponent(engineId)}/models/refresh`, 'POST', {});
}

/**
 * Render just the Effort half of the #2188 picker, inside the container
 * `renderModelEffortPicker` leaves for it. Split out so a model change
 * re-renders effort alone (see that function's own comment).
 * @param {string} engineId - The engine dropdown's current value.
 * @param {string|null} modelId - The model select's current value, for a `perModel` engine.
 * @param {string|null} selectedEffort - Preselect, normally the project's stored effort.
 * @param {object} [ids] - See `renderModelEffortPicker`'s own doc — `effortContainerId`, `effortSelectId`.
 * @returns {Promise<void>}
 */
async function renderEffortPicker(engineId, modelId, selectedEffort, ids) {
  // Same reasoning as `renderModelEffortPicker`'s own default just above.
  ids = ids || {};
  const effortContainerId = ids.effortContainerId || 'settingsEffortContainer';
  const effortSelectId = ids.effortSelectId || 'settingsEffort';
  const container = document.getElementById(effortContainerId);
  if (!container) return;
  const myGeneration = _claimModelEffortGeneration(effortContainerId);
  const query = modelId ? `?model=${encodeURIComponent(modelId)}` : '';
  const effortResp = await api(`${ENGINES_API_BASE}/${encodeURIComponent(engineId)}/effort${query}`);
  // #3518: same hazard as `renderModelEffortPicker` — the modal can close,
  // or a faster model-change can supersede this exact container, while
  // this fetch is in flight.
  if (!_modelEffortStillCurrent(effortContainerId, myGeneration, effortContainerId, container)) return;
  const effortData = effortResp && effortResp.state === 'ok' ? effortResp : { levels: [], perModel: false };
  if (effortData.levels.length === 0) {
    container.innerHTML = effortData.perModel && !modelId
      ? '<div class="form-hint">Pick a model to choose its effort level.</div>'
      : '';
    return;
  }
  const opts = ['<option value="">None (engine default)</option>'];
  let sawSelected = !selectedEffort;
  for (const lvl of effortData.levels) {
    if (lvl.id === selectedEffort) sawSelected = true;
    opts.push(`<option value="${esc(lvl.id)}" ${lvl.id === selectedEffort ? 'selected' : ''}>${esc(lvl.label)}</option>`);
  }
  if (!sawSelected && selectedEffort) {
    opts.push(`<option value="${esc(selectedEffort)}" selected>${esc(selectedEffort)} (not offered here)</option>`);
  }
  container.innerHTML = `
    <div class="form-group">
      <label class="form-label" for="${esc(effortSelectId)}">Reasoning effort</label>
      <select class="form-select" id="${esc(effortSelectId)}">${opts.join('')}</select>
      <div class="form-hint">Applies to the next launch; a running session is unaffected.</div>
    </div>`;
}

/**
 * Render the Medusa auto-wake toggle (#1255) — live where the engine has a
 * measured idle signature, inert with the reason where it does not.
 *
 * Which engines can be nudged is a fact about their panes, and it moves: an
 * engine joins the set the day somebody captures its idle signature. A hint
 * that names engines is a claim nothing derives, so it goes stale with nothing
 * turning red — and the engines that genuinely cannot be nudged get no warning
 * at all, which is the half ADR 0013 is about.
 *
 * So nothing here decides: `tcSettingDisposition` answers from the engine's
 * own `capabilities.wake` block, which is the same declaration the monitor
 * reads. A sixth engine that publishes a live-probed signature turns this
 * control on with no edit in this file.
 *
 * @param {string} engineId - Engine id from the dropdown's current value
 * @param {boolean} preserveChecked - The checkbox state to carry over (or initial)
 * @param {object|null} [projectEngine] - The project's own enriched engine, for
 *   the connection-backed ids `state.engines` omits.
 */
function renderMedusaWakeToggle(engineId, preserveChecked, projectEngine) {
  const container = document.getElementById('settingsMedusaWakeContainer');
  if (!container) return;
  const profile = tcResolveEngineProfile(state.engines, engineId, projectEngine);
  const disposition = tcSettingDisposition('medusaWake', { medusaWake: preserveChecked }, profile);
  if (!disposition.applies) {
    // Said in words rather than hidden (#741): a control that vanishes reads as
    // "no such setting", and the operator who turned it on for another engine
    // is never told it means nothing here. No `#settingsMedusaWake` element, so
    // the save path attaches no value and the stored key stays as it was.
    container.innerHTML = `
    <div class="form-group">
      <label class="gs-toggle-label gs-toggle-label--disabled">
        <span>Auto-wake on inbound messages</span>
        <input type="checkbox" id="settingsMedusaWakeNotApplicable" disabled>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">${esc(disposition.reason)}</div>
    </div>`;
    return;
  }
  container.innerHTML = `
    <div class="form-group">
      <label class="gs-toggle-label">
        <span>Auto-wake on inbound messages</span>
        <input type="checkbox" id="settingsMedusaWake" ${preserveChecked ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">When a Medusa message arrives and this project's session is idle, nudge the session to read its inbox — spending a turn. Never interrupts a busy turn; waits for the next idle moment. Off by default.</div>
    </div>`;
}

/**
 * Render the silent-prime toggle inside #settingsSilentPrimeContainer for the
 * engine selected in the dropdown — live where the engine honors the setting,
 * inert with the reason where it does not. The engine comes from
 * `state.engines`, the same source the dropdown is built from; whether the
 * setting applies, and what the operator reads when it does not, come from
 * `tcSettingDisposition`.
 *
 * Preserves the checkbox's `checked` value across engine switches: if the user
 * toggles silent prime on, then clicks a different engine and back, their
 * intent is remembered. The inert branch carries no `#settingsSilentPrime`
 * element, so `doSaveSettings` attaches no value and cannot pick up a stale
 * checkbox.
 *
 * @param {string} engineId - Engine id from the dropdown's current value
 * @param {boolean} preserveChecked - The checkbox state to carry over (or initial)
 * @param {object|null} [projectEngine] - The project's own enriched engine, used
 *   only while the dropdown still names it — `state.engines` omits
 *   connection-backed ids, and this is where their capabilities come from.
 */
function renderSilentPrimeToggle(engineId, preserveChecked, projectEngine) {
  const container = document.getElementById('settingsSilentPrimeContainer');
  if (!container) return;
  // One owner for "which profile is this dropdown value" — the input that
  // decides whether the row prints "no profile for this engine".
  const profile = tcResolveEngineProfile(state.engines, engineId, projectEngine);
  // One owner for "does this setting apply here, and what do we say when it
  // does not" (ADR 0013) — `tcSettingDisposition`, the browser half of the
  // server's `engines.settingDisposition`. The reason is rendered rather than
  // written here, so the modal cannot tell the operator something the launch
  // path does not believe. A profile that genuinely cannot be found stays
  // missing: synthesising `{ id }` made the hint state a capability fact about
  // an engine nothing was read for.
  const disposition = tcSettingDisposition('silentPrime', { silentPrime: preserveChecked },
    profile);
  if (!disposition.applies) {
    // Said in words rather than hidden (#741): a toggle that vanishes reads
    // as "this engine has no such setting", and the operator who set it on
    // another engine is never told it means nothing here. No
    // `#settingsSilentPrime` element, so the save path attaches no value —
    // the stored key stays whatever it was and is not applicable.
    container.innerHTML = `
    <div class="form-group">
      <label class="gs-toggle-label gs-toggle-label--disabled">
        <span>Silent prime (hidden context)</span>
        <input type="checkbox" id="settingsSilentPrimeNotApplicable" disabled>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">${esc(disposition.reason)}</div>
    </div>`;
    return;
  }
  container.innerHTML = `
    <div class="form-group">
      <label class="gs-toggle-label">
        <span>Silent prime (hidden context)</span>
        <input type="checkbox" id="settingsSilentPrime" ${preserveChecked ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">Deliver the session prime via Claude Code's SessionStart hook instead of typing it into the terminal — clean scrollback, prime stays in model context. Takes effect on next session launch.</div>
    </div>`;
}

/**
 * Render the Eval Audit toggle (#1236) — live where scored exchanges can
 * actually reach this project, inert with the reason where they cannot.
 *
 * Eval Audit had no write path at all before this: the only way to switch it on
 * was hand-editing `project.json`, so the dashboard panel was empty on every
 * install and the feature read as dead — #1227 was filed to delete it.
 *
 * The hint names the cost before the switch, not after. Enabling starts
 * LLM-judge passes that spend real money, and #1236 asks for that to be visible
 * rather than a free-looking checkbox; the numbers come from the project's own
 * stored config, so an operator who has edited them reads their values and not
 * a hardcoded pair.
 *
 * @param {string} engineId - Engine id from the dropdown's current value
 * @param {boolean} preserveChecked - The checkbox state to carry over (or initial)
 * @param {object|null} [projectEngine] - The project's own enriched engine —
 *   `state.engines` omits connection-backed ids, which are the only ids this
 *   setting applies to, so without it the control is inert on every project
 *   that can use it.
 * @param {object|null} [audit] - The project's enriched `evalAudit`, whose
 *   `judgeModel` and `costCapPerSession` carry this project's real numbers.
 */
function renderEvalAuditToggle(engineId, preserveChecked, projectEngine, audit) {
  const container = document.getElementById('settingsEvalAuditContainer');
  if (!container) return;
  const profile = tcResolveEngineProfile(state.engines, engineId, projectEngine);
  const disposition = tcSettingDisposition('evalAuditMode', { evalAuditMode: { enabled: preserveChecked } }, profile);
  if (!disposition.applies) {
    // Inert, but repairable. A project can hold a stored `true` from a
    // hand-edit made before this gate existed; rendering a permanently disabled
    // checkbox would leave the only surface that can clear it unable to. So a
    // STRANDED project gets a live control that can only go one way — the
    // server refuses enabling here and allows disabling, and this matches it.
    const stranded = !!(audit && audit.storedEnabled);
    container.innerHTML = stranded
      ? `
    <div class="form-group">
      <label class="gs-toggle-label">
        <span>Eval Audit</span>
        <input type="checkbox" id="settingsEvalAudit" ${preserveChecked ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint"><strong>Stored on, doing nothing.</strong> ${esc(disposition.reason)} Switch it off to clear it.</div>
    </div>`
      : `
    <div class="form-group">
      <label class="gs-toggle-label gs-toggle-label--disabled">
        <span>Eval Audit</span>
        <input type="checkbox" id="settingsEvalAuditNotApplicable" disabled>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">${esc(disposition.reason)}</div>
    </div>`;
    return;
  }
  const cfg = audit || {};
  const judge = cfg.judgeModel || 'the configured judge model';
  const cap = typeof cfg.costCapPerSession === 'number' ? `$${cfg.costCapPerSession.toFixed(2)}` : 'the configured cap';
  container.innerHTML = `
    <div class="form-group">
      <label class="gs-toggle-label">
        <span>Eval Audit</span>
        <input type="checkbox" id="settingsEvalAudit" ${preserveChecked ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint"><strong>Costs money while on.</strong> Scores this project's session exchanges for quality and raises an incident when it drops. The structural pass is free; the deeper passes send exchanges to an LLM judge (${esc(judge)}), capped at ${esc(cap)} per session. Scoring tunables are edited in <code>project.json</code>.</div>
    </div>`;
}

/**
 * Render the Feature Index toggle (#207, chunk 1). Always a live control: the
 * wrap half — seeding and maintaining FEATURES.md — runs on every engine.
 *
 * What does NOT run everywhere is the other half. The SessionStart pointer that
 * tells the agent the file exists rides the hidden prime, so on an engine that
 * delivers none, this toggle maintains a file no session is told to read. That
 * is the caveat the disposition returns, and it is rendered here rather than
 * composed here — the same rule the inert controls follow (#1252, ADR 0013).
 *
 * @param {string} engineId - Engine id from the dropdown's current value
 * @param {boolean} preserveChecked - The checkbox state to carry over (or initial)
 * @param {object|null} [projectEngine] - The project's own enriched engine, for
 *   the connection-backed ids `state.engines` omits.
 * @param {boolean} [silentPrimeChecked] - The silent-prime state the modal
 *   currently shows; the pointer's gate is a triple, and the operator who turns
 *   silent prime off loses the pointer on an engine that could deliver it.
 */
function renderFeatureIndexToggle(engineId, preserveChecked, projectEngine, silentPrimeChecked) {
  renderIndexToggle({
    containerId: 'settingsFeatureIndexContainer',
    setting: 'featureIndexEnabled',
    inputId: 'settingsFeatureIndex',
    label: 'Feature Index',
    hint: 'Maintain a FEATURES.md at the project root mapping feature names to file paths. Enabling creates a template stub at &lt;project-root&gt;/FEATURES.md (existing files are preserved). Edit the file directly to add entries.',
    engineId, preserveChecked, projectEngine, silentPrimeChecked
  });
}

/**
 * The shared body of the two index toggles — one live checkbox plus whatever
 * the disposition says about the half of it that may not run here.
 *
 * One function because the two toggles differ only in their labels: written
 * twice, the caveat would be rendered in one and forgotten in the other, which
 * is the shape of the defect that made them both audit findings.
 *
 * @param {object} opts - `containerId`, `setting`, `inputId`, `label`, `hint`,
 *   `engineId`, `preserveChecked`, `projectEngine`, `silentPrimeChecked`.
 */
function renderIndexToggle(opts) {
  const container = document.getElementById(opts.containerId);
  if (!container) return;
  const profile = tcResolveEngineProfile(state.engines, opts.engineId, opts.projectEngine);
  const disposition = tcSettingDisposition(opts.setting,
    { [opts.setting]: opts.preserveChecked, silentPrime: opts.silentPrimeChecked === true },
    profile);
  const caveat = disposition.caveat
    ? `<div class="form-hint form-hint--caveat">${esc(disposition.caveat)}</div>`
    : '';
  container.innerHTML = `
    <div class="form-group">
      <label class="gs-toggle-label">
        <span>${esc(opts.label)}</span>
        <input type="checkbox" id="${opts.inputId}" ${opts.preserveChecked ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">${opts.hint /* a literal from this file, already carrying its own entities */}</div>
      ${caveat}
    </div>`;
}

/**
 * Render the Project Map toggle (PIDX #360, #356) into its stable container.
 * Always a live control — the wrap maintains PROJECT-MAP.md on every engine —
 * and it carries the same caveat as the Feature Index when the pointer that
 * names the file to a session cannot be delivered here (#1252).
 *
 * @param {string} engineId - Engine id from the dropdown's current value
 * @param {boolean} preserveChecked - The checkbox state to carry over (or initial)
 * @param {object|null} [projectEngine] - The project's own enriched engine, for
 *   the connection-backed ids `state.engines` omits.
 * @param {boolean} [silentPrimeChecked] - The silent-prime state the modal shows.
 */
function renderProjectMapToggle(engineId, preserveChecked, projectEngine, silentPrimeChecked) {
  renderIndexToggle({
    containerId: 'settingsProjectMapContainer',
    setting: 'projectMapEnabled',
    inputId: 'settingsProjectMap',
    label: 'Project Map',
    hint: 'Maintain a PROJECT-MAP.md at the project root — a "where things live" structural map the agent consults first. Enabling creates it with an auto-generated top-level-directory skeleton (existing files are preserved); fill in the descriptions. Distinct from the Feature Index (which maps features to paths).',
    engineId, preserveChecked, projectEngine, silentPrimeChecked
  });
}

/**
 * Render the per-project launch-mode settings (default mode + picker
 * visibility) into their stable container. Mode keys are engine-specific, so
 * this re-renders on engine change like the silent-prime toggle; engines with
 * no launch modes (or absent from state.engines) render nothing, and the save
 * path then skips both fields.
 *
 * @param {string} engineId - Engine id from the dropdown's current value
 * @param {string} preserveMode - The mode to show selected
 * @param {boolean} preserveShow - The picker-visibility state to carry over
 * @param {object|null} [resetFrom] - The engine whose non-default mode this
 *   render dropped because the dropdown moved to another engine; null when
 *   nothing was dropped. Named in a line under the control, so a selection
 *   that changed without the operator touching it is explained where it sits.
 * @param {object|null} [projectEngine] - The project's own enriched engine, used
 *   only while the dropdown still names it — `state.engines` omits
 *   connection-backed ids (e.g. `openclaw:<connId>`), and this is where their
 *   launch modes come from instead (#1264).
 * @param {boolean} [fleetManaged] - Fleet Settings decides the mode (#4264), so
 *   only the picker's visibility can be chosen here.
 */
function renderLaunchModeSettings(engineId, preserveMode, preserveShow, resetFrom = null, projectEngine = null, fleetManaged = false) {
  const container = document.getElementById('settingsLaunchModeContainer');
  if (!container) return;
  const profile = tcResolveEngineProfile(state.engines, engineId, projectEngine);
  const enabledEntries = tcHonoredLaunchModes(profile);
  if (enabledEntries.length === 0) {
    container.innerHTML = '';
    return;
  }
  // A carried-over key that the new engine doesn't define falls back to
  // 'default' (every bundled engine defines it) so no invalid value is sent.
  // Membership is tested against the rendered options, not the profile's whole
  // `launchModes`: selecting a key the engine declares but has DISABLED would
  // name an <option> that is not in the list, and the browser would silently
  // show the first one instead — reporting a stored mode the operator never set.
  const selected = enabledEntries.some(([key]) => key === preserveMode) ? preserveMode : 'default';
  const opts = enabledEntries.map(([key, m]) =>
    `<option value="${esc(key)}" ${key === selected ? 'selected' : ''}>${esc(m.label || key)}${m.warning ? ' ⚠' : ''}</option>`
  ).join('');
  container.innerHTML = `${fleetManaged ? '' : `
    <div class="form-group" data-tc-setting="defaultLaunchMode">
      <label class="form-label" for="settingsDefaultLaunchMode">Default launch mode</label>
      <select class="form-select" id="settingsDefaultLaunchMode">${opts}</select>
      <div class="form-hint">The mode this project launches in when no mode is chosen at launch — API launches, and direct launches with the picker hidden.</div>
      ${resetFrom ? `<div class="form-hint" id="settingsLaunchModeReset" role="status">Reset for this engine: the mode chosen for ${esc(resetFrom.name)} does not carry over. Choose one here if you want one.</div>` : ''}
    </div>`}
    <div class="form-group" data-tc-setting="showLaunchModePicker">
      <label class="gs-toggle-label">
        <span>Show launch mode picker</span>
        <input type="checkbox" id="settingsShowLaunchPicker" ${preserveShow ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">When off, Launch skips the mode picker and starts the session directly in the default mode.</div>
    </div>`;
}

/**
 * One-click hardware presets for the Aider settings card (#3436). Each sets
 * the model fields and context window for a 96 GB VRAM local host; none
 * touches the host endpoint or the agent toggle, which belong to the machine
 * and the operator rather than to a model choice. `null` clears a field, so
 * picking a single-model preset after the dual-model one does not leave a
 * stale editor model behind. Model ids use Aider's `ollama_chat/` prefix and
 * Ollama library tags.
 */
const AIDER_PRESETS = Object.freeze([
  {
    id: 'dual-architect',
    label: '🔥 96GB VRAM Dual-Model Architect + Editor (DeepSeek-R1-32B + Qwen2.5-Coder-32B Q8 · 64k ctx)',
    settings: {
      architect: true,
      model: 'ollama_chat/deepseek-r1:32b',
      editorModel: 'ollama_chat/qwen2.5-coder:32b-instruct-q8_0',
      editorEditFormat: 'editor-diff',
      numCtx: 65536
    }
  },
  {
    id: 'single-fast',
    label: '⚡ 96GB VRAM Single Fast Coder (Qwen2.5-Coder-32B-Instruct Q8 · 64k ctx)',
    settings: { architect: false, model: 'ollama_chat/qwen2.5-coder:32b-instruct-q8_0', editorModel: null, editorEditFormat: null, numCtx: 65536 }
  },
  {
    id: 'agentic',
    label: '🦾 96GB VRAM Agentic Coder (Devstral-Small-24B Q8 · 128k ctx)',
    settings: { architect: false, model: 'ollama_chat/devstral:24b-small-2505-q8_0', editorModel: null, editorEditFormat: null, numCtx: 131072 }
  },
  {
    id: 'heavy-dense',
    label: '🏋️ 96GB VRAM Heavyweight Dense (Qwen2.5-72B-Instruct Q6_K · 64k ctx)',
    settings: { architect: false, model: 'ollama_chat/qwen2.5:72b-instruct-q6_K', editorModel: null, editorEditFormat: null, numCtx: 65536 }
  }
]);

/** The editor diff formats the card offers; the server accepts exactly these. */
const AIDER_EDITOR_EDIT_FORMAT_OPTIONS = Object.freeze(['editor-diff', 'editor-whole', 'udiff']);

/** The context windows the card offers, in tokens. */
const AIDER_NUM_CTX_OPTIONS = Object.freeze([32768, 65536, 131072]);

/**
 * What an unset Aider setting means. Only the two toggles have one the card
 * must show: architect mode is off and the agent interpreter is on unless
 * the project says otherwise.
 */
const AIDER_SETTING_DEFAULTS = Object.freeze({ architect: false, agenticShim: true });

/**
 * Markup for the Aider settings card (#3436): local/LAN host, presets, and
 * the dual-model fields. Pure — every value is escaped here, so a model name
 * or host typed into project.json by hand renders as text.
 * @param {object|null} saved - The project's `aiderSettings`, or form values
 *   carried across an engine switch; missing keys render as unset.
 * @returns {string} The card's HTML
 */
function renderAiderSettingsHtml(saved) {
  const s = saved || {};
  const architect = typeof s.architect === 'boolean' ? s.architect : AIDER_SETTING_DEFAULTS.architect;
  const agent = typeof s.agenticShim === 'boolean' ? s.agenticShim : AIDER_SETTING_DEFAULTS.agenticShim;
  const text = (v) => (typeof v === 'string' ? esc(v) : '');
  const editorSet = typeof s.editorModel === 'string' && s.editorModel.trim() !== '';
  const formatOpts = ['<option value="">Aider default</option>']
    .concat(AIDER_EDITOR_EDIT_FORMAT_OPTIONS.map((f) =>
      `<option value="${esc(f)}"${s.editorEditFormat === f ? ' selected' : ''}>${esc(f)}</option>`))
    .join('');
  // A saved window the list does not offer (set by hand) is kept as its own
  // option, so opening and saving the modal never silently changes it.
  const ctxValues = AIDER_NUM_CTX_OPTIONS.slice();
  if (Number.isInteger(s.numCtx) && !ctxValues.includes(s.numCtx)) ctxValues.push(s.numCtx);
  const ctxOpts = ['<option value="">Ollama default</option>']
    .concat(ctxValues.map((n) =>
      `<option value="${n}"${s.numCtx === n ? ' selected' : ''}>${n.toLocaleString('en-US')} tokens</option>`))
    .join('');
  const presets = AIDER_PRESETS.map((p) =>
    `<button type="button" class="btn btn-secondary btn-small" data-aider-preset="${esc(p.id)}"
       style="white-space:normal; text-align:left; width:100%; max-width:100%;">${esc(p.label)}</button>`).join('');
  return `
    <div class="form-group" id="settingsAiderCard">
      <label class="form-label">Aider: local GPU host &amp; dual-model</label>
      <div class="form-hint">Saved with the project's settings. The model and host reach the generated <code>.aider.conf.yml</code> today; the dual-model, context-window and agent settings are saved for the Aider engine integration and take effect once it reads them.</div>
    </div>
    <div class="form-group">
      <label class="form-label" for="settingsAiderApiBase">API base (local / LAN model host)</label>
      <input type="url" class="form-input" id="settingsAiderApiBase" placeholder="http://localhost:11434"
             value="${text(s.apiBase)}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
      <div class="form-hint">Used for Ollama when the model or editor model uses <code>ollama/</code> or <code>ollama_chat/</code>, or the endpoint uses port 11434 — for example <code>http://monad:11434</code>. An explicit <code>ollamaApiBase</code> in the project's settings file, when present, is the authoritative separate Ollama route. No username or password: that file can be committed.</div>
    </div>
    <div class="form-group">
      <label class="form-label">One-click hardware presets</label>
      <div id="settingsAiderPresets" style="display:flex; flex-direction:column; gap:6px; min-width:0;">${presets}</div>
      <div class="form-hint">A preset fills the model fields and context window below; nothing is saved until you save.</div>
    </div>
    <div class="form-group">
      <label class="gs-toggle-label">
        <span>Enable dual-model architect mode (<code>--architect</code>)</span>
        <input type="checkbox" id="settingsAiderArchitect"${architect ? ' checked' : ''} aria-describedby="settingsAiderArchitectHint">
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint" id="settingsAiderArchitectHint">When off, Aider runs one model, and the editor model and format are hidden and not saved.</div>
    </div>
    <div class="form-group">
      <label class="form-label" for="settingsAiderModel" id="settingsAiderModelLabel">${architect ? 'Architect model' : 'Primary model'} (<code>--model</code>)</label>
      <input type="text" class="form-input" id="settingsAiderModel" placeholder="ollama_chat/qwen2.5-coder:32b-instruct-q8_0"
             value="${text(s.model)}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
    </div>
    <div id="settingsAiderEditorFields"${architect ? '' : ' hidden'}>
      <div class="form-group">
        <label class="form-label" for="settingsAiderEditorModel">Editor diff-writer model (<code>--editor-model</code>)</label>
        <input type="text" class="form-input" id="settingsAiderEditorModel" placeholder="ollama_chat/qwen2.5-coder:32b-instruct-q8_0"
               value="${text(s.editorModel)}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
      </div>
      <div class="form-group">
        <label class="form-label" for="settingsAiderEditorEditFormat">Editor edit format (<code>--editor-edit-format</code>)</label>
        <select class="form-select" id="settingsAiderEditorEditFormat" aria-describedby="settingsAiderEditorEditFormatHint"${editorSet ? '' : ' disabled'}>${formatOpts}</select>
        <div class="form-hint" id="settingsAiderEditorEditFormatHint">The editor model's diff format, so it needs an editor model: with none set it is disabled and not saved.</div>
      </div>
    </div>
    <div class="form-group">
      <label class="form-label" for="settingsAiderNumCtx">Context window (Ollama <code>num_ctx</code>)</label>
      <select class="form-select" id="settingsAiderNumCtx">${ctxOpts}</select>
      <div class="form-hint">Requested from the Ollama host, not passed to Aider as a flag.</div>
    </div>
    <div class="form-group">
      <label class="gs-toggle-label">
        <span>Enable TangleClaw Python agentic interpreter (<code>tc-aider-agent.py</code>)</span>
        <input type="checkbox" id="settingsAiderAgenticShim"${agent ? ' checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
    </div>`;
}

/**
 * Read the Aider card's current values, or null when the card is not
 * rendered (any engine but Aider). Blank text and "default" selects read as
 * null, meaning unset.
 * @returns {object|null} One value per setting, keyed as the server names them
 */
function readAiderSettingsForm() {
  const el = (id) => document.getElementById(id);
  if (!el('settingsAiderCard')) return null;
  const text = (id) => {
    const node = el(id);
    const v = node && typeof node.value === 'string' ? node.value.trim() : '';
    return v || null;
  };
  const ctx = text('settingsAiderNumCtx');
  const architectEl = el('settingsAiderArchitect');
  const agentEl = el('settingsAiderAgenticShim');
  return {
    apiBase: text('settingsAiderApiBase'),
    model: text('settingsAiderModel'),
    editorModel: text('settingsAiderEditorModel'),
    editorEditFormat: text('settingsAiderEditorEditFormat'),
    architect: architectEl ? architectEl.checked === true : AIDER_SETTING_DEFAULTS.architect,
    numCtx: ctx === null ? null : Number(ctx),
    agenticShim: agentEl ? agentEl.checked === true : AIDER_SETTING_DEFAULTS.agenticShim
  };
}

/**
 * The card's values with the rules that tie them together applied: the
 * editor model and its format belong to architect mode, so with it off both
 * are unset, and a format with no editor model applies to nothing, so it is
 * unset too. Hidden or disabled fields therefore count as not set, which is
 * how the operator sees them.
 * @param {object} form - Card values, as {@link readAiderSettingsForm} returns them
 * @returns {object} A normalized copy
 */
function normalizeAiderForm(form) {
  const out = Object.assign({}, form);
  if (out.architect !== true) {
    out.editorModel = null;
    out.editorEditFormat = null;
  }
  if (out.editorModel === null) out.editorEditFormat = null;
  return out;
}

/**
 * The card's values as they read for some saved settings: what
 * {@link readAiderSettingsForm} would return from a card rendered from them,
 * normalized. Used for the baseline a save is measured against.
 * @param {object|null} saved - The project's `aiderSettings`, or null
 * @returns {object} One value per setting
 */
function aiderFormFromSettings(saved) {
  const s = saved || {};
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return normalizeAiderForm({
    apiBase: text(s.apiBase),
    model: text(s.model),
    editorModel: text(s.editorModel),
    editorEditFormat: AIDER_EDITOR_EDIT_FORMAT_OPTIONS.includes(s.editorEditFormat) ? s.editorEditFormat : null,
    architect: typeof s.architect === 'boolean' ? s.architect : AIDER_SETTING_DEFAULTS.architect,
    numCtx: Number.isInteger(s.numCtx) ? s.numCtx : null,
    agenticShim: typeof s.agenticShim === 'boolean' ? s.agenticShim : AIDER_SETTING_DEFAULTS.agenticShim
  });
}

/**
 * The `rules.extensions.aider` update a save should send: only the settings
 * the operator changed since the modal opened, null for a cleared one, or
 * undefined when nothing on the card changed, so the save sends no block at
 * all. Measured against the modal-open baseline rather than the whole card
 * because the project list the modal opens from can lag a recent save:
 * resending everything would write those stale values over fresher ones,
 * while an untouched setting sent nowhere leaves whatever is stored alone.
 *
 * Two clears ride along with the change that implies them, whatever the
 * baseline says, because the stored block may be fresher than it: turning
 * architect mode off sends the editor model and format as cleared, and
 * clearing the editor model sends the format as cleared.
 * @param {object|null} baseline - `settingsAiderBaseline`, or null for an
 *   unconfigured project
 * @param {object|null} form - {@link readAiderSettingsForm}'s result
 * @returns {object|undefined} The changed settings, or undefined
 */
function aiderSettingsPatch(baseline, form) {
  if (!form) return undefined;
  const now = normalizeAiderForm(form);
  const base = baseline ? normalizeAiderForm(baseline) : aiderFormFromSettings(null);
  const patch = {};
  for (const key of Object.keys(now)) {
    if (now[key] !== base[key]) patch[key] = now[key];
  }
  if (patch.architect === false) {
    patch.editorModel = null;
    patch.editorEditFormat = null;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'editorModel') && patch.editorModel === null) {
    patch.editorEditFormat = null;
  }
  return Object.keys(patch).length ? patch : undefined;
}

/**
 * Fill the card from one of {@link AIDER_PRESETS}. Leaves the host and the
 * agent toggle alone; nothing is saved until the modal is.
 * @param {string} presetId - A preset's `id`
 * @returns {boolean} Whether a preset by that id was applied
 */
function applyAiderPreset(presetId) {
  const preset = AIDER_PRESETS.find((p) => p.id === presetId);
  if (!preset) return false;
  const set = (id, value) => {
    const node = document.getElementById(id);
    if (node) node.value = value === null || value === undefined ? '' : String(value);
  };
  const p = preset.settings;
  const architectEl = document.getElementById('settingsAiderArchitect');
  if (architectEl) architectEl.checked = p.architect === true;
  set('settingsAiderModel', p.model);
  set('settingsAiderEditorModel', p.editorModel);
  set('settingsAiderEditorEditFormat', p.editorEditFormat);
  set('settingsAiderNumCtx', p.numCtx);
  syncAiderEditorFields();
  return true;
}

/**
 * Show the editor-model fields only while architect mode is on, name the
 * primary model field for the mode it is in, and enable the edit format only
 * while an editor model is set.
 * @returns {void}
 */
function syncAiderEditorFields() {
  const architectEl = document.getElementById('settingsAiderArchitect');
  const on = Boolean(architectEl && architectEl.checked);
  const fields = document.getElementById('settingsAiderEditorFields');
  if (fields) fields.hidden = !on;
  const modelLabel = document.getElementById('settingsAiderModelLabel');
  if (modelLabel) modelLabel.innerHTML = `${on ? 'Architect model' : 'Primary model'} (<code>--model</code>)`;
  // The format is the editor model's, so it is only live while one is set.
  const editorEl = document.getElementById('settingsAiderEditorModel');
  const formatEl = document.getElementById('settingsAiderEditorEditFormat');
  if (formatEl) {
    formatEl.disabled = !(editorEl && typeof editorEl.value === 'string' && editorEl.value.trim() !== '');
  }
}

/**
 * Render the Aider card into its container when the dropdown names Aider,
 * and empty it otherwise. Handlers are assigned, not added, so re-rendering
 * on each engine switch never stacks them.
 * @param {string} engineId - The engine dropdown's current value
 * @param {object|null} values - Saved settings, or form values to carry over
 * @returns {void}
 */
function renderAiderSettings(engineId, values) {
  const container = document.getElementById('settingsAiderContainer');
  if (!container) return;
  if (engineId !== 'aider') {
    container.innerHTML = '';
    container.onclick = null;
    container.onchange = null;
    container.oninput = null;
    return;
  }
  container.innerHTML = renderAiderSettingsHtml(values);
  container.onclick = (e) => {
    const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-aider-preset]') : null;
    if (btn) applyAiderPreset(btn.getAttribute('data-aider-preset'));
  };
  container.onchange = (e) => {
    if (e.target && e.target.id === 'settingsAiderArchitect') syncAiderEditorFields();
  };
  container.oninput = (e) => {
    if (e.target && e.target.id === 'settingsAiderEditorModel') syncAiderEditorFields();
  };
}

/**
 * Close the project Settings dialog and give focus back to whatever opened it.
 * @returns {void}
 */
function closeSettings() {
  const modal = document.getElementById('settingsModal');
  modal.classList.remove('open');
  // #3834: back to the control that opened the dialog. A redraw behind it may
  // have replaced that control, so it is looked up again by id.
  const opener = modal._tcReturnFocus || null;
  modal._tcReturnFocus = null;
  const back = opener && !opener.isConnected && opener.id ? document.getElementById(opener.id) : opener;
  if (back && typeof back.focus === 'function') back.focus({ preventScroll: true });
  settingsTarget = null;
  settingsRow = null;
  settingsReading = null;
  settingsOfferLaunch = false;
  settingsAiderBaseline = null;
  document.getElementById('settingsSaveLaunchBtn').classList.add('hidden');
  isolationOverrideReveal = false;
  projectRulesTargetId = null;
  projectRulesTargetName = null;
}

// #3346: the project Settings modal's own rail categories — independent of
// Global Settings' GS_CATEGORIES/_gsShowCategory/_gsWireCategoryRail (#3319),
// deliberately, so neither modal's rail can affect the other's section
// visibility (see the note on `.ps-category-section[hidden]` in
// public/style.css). No hash deep-link for this one: the modal opens by
// project name, not by URL, and `#settings/...` is already Global Settings'
// own hash prefix.
// #3463: four tabs, in rail order: Engine & Launch, Fleet & Authority (the
// seat's place in its fleets, up top rather than buried below the rules),
// Rules & Wrap (the inherited-rules stack, then this project's or seat's own
// rules and the wrap settings), and Advanced (identity, paths and the
// rarely-changed toggles).
const PS_CATEGORIES = ['engine', 'fleet', 'rules', 'advanced'];
/** Each tab's rail button id in `public/index.html`, which labels its panel. */
const PS_RAIL_IDS = { engine: 'psRailEngine', fleet: 'psRailFleet', rules: 'psRailRules', advanced: 'psRailAdvanced' };
let psActiveCategory = PS_CATEGORIES[0];

/**
 * Show the one `.ps-category-section[data-ps-category="category"]` and hide
 * the others; mark the matching rail tab selected (#3346; four tabs with tab
 * semantics since #3463).
 * @param {string} category
 */
function _psShowCategory(category) {
  const cat = PS_CATEGORIES.includes(category) ? category : PS_CATEGORIES[0];
  psActiveCategory = cat;
  document.querySelectorAll('.ps-category-section').forEach((section) => {
    section.hidden = section.getAttribute('data-ps-category') !== cat;
  });
  // #3463: the rail is a tablist, so the active tab is `aria-selected` and is
  // the one tab in the Tab order (roving tabindex; arrows move between tabs).
  document.querySelectorAll('.ps-category-rail-item').forEach((item) => {
    const isActive = item.getAttribute('data-ps-category') === cat;
    item.classList.toggle('is-active', isActive);
    item.setAttribute('aria-selected', isActive ? 'true' : 'false');
    item.setAttribute('tabindex', isActive ? '0' : '-1');
  });
}

/**
 * The tab a rail key press moves to (#3463): Up/Left and Down/Right step
 * through the tabs, wrapping; Home and End jump to the first and last.
 * @param {string} current - The focused tab's category.
 * @param {string} key - `KeyboardEvent.key`.
 * @returns {string|null} The category to move to, or null for any other key.
 */
function _psCategoryForKey(current, key) {
  const i = PS_CATEGORIES.indexOf(current);
  const n = PS_CATEGORIES.length;
  if (key === 'ArrowDown' || key === 'ArrowRight') return PS_CATEGORIES[(i + 1) % n];
  if (key === 'ArrowUp' || key === 'ArrowLeft') return PS_CATEGORIES[(i - 1 + n) % n];
  if (key === 'Home') return PS_CATEGORIES[0];
  if (key === 'End') return PS_CATEGORIES[n - 1];
  return null;
}

// #3463: the rail is a column beside the panels, but public/style.css lays it
// out as a scrolling row at 720px and below, so its declared orientation must
// follow the layout, including a resize while the modal is open. The query is
// style.css's own breakpoint for `.ps-category-rail`.
const PS_RAIL_HORIZONTAL_QUERY = '(max-width: 720px)';

/**
 * Set #settingsCategoryRail's `aria-orientation` to match how it is drawn now
 * (#3463): `horizontal` at 720px and below, `vertical` above. A page with no
 * `matchMedia` keeps the vertical default index.html declares.
 * @returns {void}
 */
function _psSyncRailOrientation() {
  if (typeof document.getElementById !== 'function') return;
  const rail = document.getElementById('settingsCategoryRail');
  if (!rail) return;
  const mq = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(PS_RAIL_HORIZONTAL_QUERY) : null;
  rail.setAttribute('aria-orientation', mq && mq.matches ? 'horizontal' : 'vertical');
}

// Click wiring for #settingsCategoryRail (#3346). Its buttons are static
// markup in index.html, siblings of #settingsBody rather than inside it, so
// openSettings()'s `body.innerHTML = ...` never rebuilds them — wired
// exactly once, mirroring _gsWireCategoryRail's own one-time-wiring note
// (Car V667-W1-A), never from inside openSettings() itself.
let _psRailWired = false;
function _psWireCategoryRail() {
  if (_psRailWired) return;
  _psRailWired = true;
  // #3463: re-declare the orientation whenever the layout crosses the
  // breakpoint, open or not, so it is right the moment the rail is shown.
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mq = window.matchMedia(PS_RAIL_HORIZONTAL_QUERY);
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', _psSyncRailOrientation);
    else if (typeof mq.addListener === 'function') mq.addListener(_psSyncRailOrientation);
  }
  document.querySelectorAll('.ps-category-rail-item').forEach((item) => {
    item.addEventListener('click', () => _psShowCategory(item.getAttribute('data-ps-category')));
    // A property handler, so wiring stays one listener per tab (#3463).
    item.onkeydown = (e) => {
      const next = _psCategoryForKey(item.getAttribute('data-ps-category'), e.key);
      if (!next) return;
      e.preventDefault();
      _psShowCategory(next);
      const tab = document.getElementById(PS_RAIL_IDS[next]);
      if (tab) tab.focus();
    };
  });
}

// ── Project Rules (CC-6, #381) ──
// A per-project extension of the Settings modal: two rule-kind boxes
// (startup/wrap) backed by the session_rules store + the 8 wrap-summary
// section checkboxes. (The former mode-rules box was retired — harness
// posture is now the structured Launch settings above the rules grid.)
// Scoped to this project's id + a kind. The DB project id of the open modal.
let projectRulesTargetId = null;
// Proposed rule id → the exact stored text its row is showing (#1053).
const projectRuleShownContent = new Map();
// Rule ids currently showing their inline edit textarea instead of their
// read-only text (#2325) — module-level so it survives the re-render a
// refresh does after Save/Cancel, the same reason projectRuleShownContent is.
const projectRuleEditing = new Set();

// The same project's NAME, kept beside its id because the two APIs this modal
// talks to are keyed differently: the rule and launch-sequence reads take the
// numeric id, and the session routes — including the recovery clear — take the
// name. Reading it back out of a row would be guessing which one a row means.
let projectRulesTargetName = null;

// The fixed wrap-summary section vocabulary (mirrors lib/continuity.js
// WRAP_SECTIONS). `Next action` is the mandatory keystone — always rendered, so
// its checkbox is checked + disabled.
const WRAP_SECTION_NAMES = [
  'Where we are', 'Next action', 'Delta', 'Open threads',
  'Decisions', 'Landmines', 'Pointers', 'Freshness'
];

const PROJECT_RULE_KINDS = [
  { kind: 'startup', label: 'Startup rules', hint: 'Injected into the session config at launch (custom priming for this project).' },
  { kind: 'wrap', label: 'Wrap rules', hint: 'Injected into the wrap prompt at session wrap — also the sink where approved self-improvement suggestions land.' }
];

/**
 * Render the startup-rules unreachable warning into `#projStartupRulesWarning`,
 * live against the engine the dropdown now names — not the project's stored
 * engine, which is stale the moment the operator switches engines (#1269).
 * @param {string} engineId - Engine id from the dropdown's current value
 * @param {object|null} [projectEngine] - The project's own enriched engine, used
 *   only while the dropdown still names it — mirrors every other engine-
 *   conditional control in this modal.
 */
function renderStartupRulesWarning(engineId, projectEngine) {
  const container = document.getElementById('projStartupRulesWarning');
  if (!container) return;
  const profile = tcResolveEngineProfile(state.engines, engineId, projectEngine);
  const disposition = tcSettingDisposition('startupRules', null, profile);
  container.innerHTML = disposition.applies
    ? ''
    : `<div class="form-hint" style="color:var(--danger)">${esc(disposition.reason)}</div>`;
}

/**
 * Whether a project is a seat in at least one fleet: a member of a project
 * group, which is the roster `lib/routes/v6-fleets.js` governs (#3463). The
 * Rules & Wrap tab calls its own rules "Seat Rules" for one, "Project Rules"
 * otherwise.
 * @param {object} project - An enriched project from `state.projects`.
 * @returns {boolean}
 */
function isFleetSeat(project) {
  return Boolean(project && Array.isArray(project.groups) && project.groups.length > 0);
}

/**
 * The Fleet & Authority tab's fleet list (#3463): one row per fleet this seat
 * belongs to, each with its "⚙ Fleet Settings" button and a slot that
 * `loadFleetAuthority` fills with the seat's place in that fleet's decider
 * chain once the fleet's settings are read.
 * @param {object} project - An enriched project.
 * @returns {string} HTML.
 */
function renderFleetAuthoritySection(project) {
  if (!isFleetSeat(project)) {
    return '<div class="form-group"><div class="form-label">Fleets</div>'
      + '<div class="form-hint" id="settingsFleetNone">This project is not a seat in any fleet, so it has no fleet decider chain or inherited fleet rules.</div></div>';
  }
  const rows = project.groups.map((g) => `
      <li class="fleet-authority-row" data-group-id="${esc(g.id)}">
        <span class="fleet-authority-name">${esc(g.name || g.id)}</span>
        <span class="form-hint fleet-authority-role" id="settingsFleetRole-${esc(g.id)}" aria-live="polite">Reading the decider chain…</span>
        <button type="button" class="btn btn-small" data-action="open-fleet-settings" data-group-id="${esc(g.id)}">⚙ Fleet Settings</button>
      </li>`).join('');
  return `
    <div class="form-group">
      <div class="form-label">Fleets</div>
      <div class="form-hint">This seat's place in each fleet's Decider &amp; Chat Delegate succession chain. Change the chain, the failover policy and the fleet rules in that fleet's settings.</div>
      <ul class="fleet-authority-list">${rows}</ul>
    </div>`;
}

/**
 * What stands in Project Settings in place of the engine, model, effort and
 * launch mode controls when a fleet decides them (#4264): the stored values
 * as text, who decides them, and a button to each fleet's settings.
 * @param {object} project - An enriched project of {@link tcManagingFleets}.
 * @returns {string} HTML.
 */
function renderFleetManagedSettings(project) {
  const fleets = tcManagingFleets(project);
  const engine = project.engine || null;
  const mode = project.defaultLaunchMode || 'default';
  const modeConfig = (tcResolveEngineProfile(state.engines, engine ? engine.id : '', engine) || {}).launchModes || {};
  // The engine comes from the database; the others are unknown on a row whose
  // settings were not read (#4300).
  const shown = (value) => (project.settingsUnread ? 'Not known yet' : value);
  const values = [
    ['Engine', engine ? engine.name : 'none'],
    ['Model', shown(project.model || 'Engine default')],
    ['Reasoning effort', shown(project.effort || 'Engine default')],
    ['Default launch mode', shown((modeConfig[mode] && modeConfig[mode].label) || mode)]
  ];
  return `
      <dl class="fleet-managed-values">${values.map(([label, value]) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
      <div class="form-hint">The Fleet Settings of ${esc(tcFleetNames(fleets))} decide these four values for this seat, so they are changed there.</div>
      ${fleets.map((f) => `<button type="button" class="btn btn-small" data-action="open-fleet-seat" data-group-id="${esc(f.id)}">⚙ Change in Fleet Settings${fleets.length === 1 ? '' : ` of ${esc(f.name || f.id)}`}</button>`).join(' ')}`;
}

/**
 * Describe one seat's place in a fleet's succession chain, from the settings
 * `GET /api/v6/fleets/:groupId/settings` returns (#3460, #3463).
 * @param {number} projectId - The seat's project id.
 * @param {{settings: object, effectiveChain: number[], stale: number[]}} read - The settings read.
 * @returns {string} Plain text.
 */
function describeSeatSuccessionRole(projectId, read) {
  const settings = (read && read.settings) || {};
  const backups = Array.isArray(settings.backupDeciderIds) ? settings.backupDeciderIds : [];
  const policy = settings.failoverPolicy === 'auto-when-offline-or-rotating'
    ? 'failover: automatic when offline or rotating' : 'failover: manual';
  let role;
  if (settings.primaryDeciderId === projectId) role = 'Primary Decider';
  else if (backups[0] === projectId) role = 'Backup #1';
  else if (backups[1] === projectId) role = 'Backup #2';
  else role = settings.primaryDeciderId == null ? 'No decider named for this fleet' : 'Not in the decider chain';
  const parts = [role];
  if (settings.batonHolderId === projectId) parts.push('holds the baton now');
  if (Array.isArray(read && read.stale) && read.stale.includes(projectId)) parts.push('no longer on the roster');
  parts.push(policy);
  return parts.join(' · ');
}

/**
 * Read one fleet's settings for the Settings modal and the Fleet Settings
 * panel. `null` on any failure, with the server's own message in
 * `api.lastError`: a failed read is never shown as an empty chain.
 * @param {string} groupId
 * @returns {Promise<object|null>}
 */
async function fetchFleetSettings(groupId) {
  // The route asks the same operator proof of this read as of its writes
  // (`lib/routes/v6-fleets.js`): the page token on an install with no login,
  // and the CSRF token on a signed-in one, which `api()` adds only to writes.
  const headers = await tcOperatorProofHeaders(api);
  const csrf = tcCsrfToken();
  if (csrf) headers['X-CSRF-Token'] = csrf;
  return api(`/api/v6/fleets/${encodeURIComponent(groupId)}/settings`, { headers });
}

/**
 * Send a fleet governance write with the operator proof the routes require
 * (#3463): on an install with no login, `apiMutate` alone sends no page token.
 * @param {string} url
 * @param {string} method
 * @param {object} body
 * @returns {Promise<object|null>}
 */
async function fleetGovernanceWrite(url, method, body) {
  return api(url, { method, headers: await tcOperatorProofHeaders(api), body: JSON.stringify(body) });
}

/**
 * Fill each fleet row's role slot (#3463). A failed read says it failed and
 * why, never "not in the chain".
 * @param {object} project - An enriched project.
 * @returns {Promise<void>}
 */
async function loadFleetAuthority(project) {
  if (!isFleetSeat(project)) return;
  await Promise.all(project.groups.map(async (g) => {
    const read = await fetchFleetSettings(g.id);
    const slot = document.getElementById(`settingsFleetRole-${g.id}`);
    if (!slot) return;
    if (!read) {
      slot.textContent = `Decider chain unavailable: ${api.lastError || 'the read failed'}`;
      slot.classList.add('is-error');
      return;
    }
    slot.textContent = describeSeatSuccessionRole(project.id, read);
    const fleetRules = document.getElementById(`settingsFleetRules-${g.id}`);
    if (fleetRules) fleetRules.innerHTML = renderFleetRulesReadOnly(read.settings && read.settings.fleetRules);
  }));
}

/**
 * Read-only list of a fleet's inherited rules (#3463).
 * @param {string[]|undefined} rules
 * @returns {string} HTML.
 */
function renderFleetRulesReadOnly(rules) {
  if (!Array.isArray(rules) || !rules.length) return '<div class="form-hint">This fleet has no fleet rules.</div>';
  return `<ol class="inherited-rules-list">${rules.map((r) => `<li>${esc(r)}</li>`).join('')}</ol>`;
}

/**
 * The Rules & Wrap tab's read-only inheritance stack (#3463): Global Rules,
 * then, for a fleet seat, each fleet's rules, each with a jump link to where
 * it is edited. The seat's or project's own rules follow it, editable.
 * @param {object} project - An enriched project.
 * @returns {string} HTML.
 */
function renderInheritedRulesStack(project) {
  const fleets = isFleetSeat(project) ? project.groups.map((g) => `
      <details class="inherited-rules-layer" data-layer="fleet">
        <summary>Inherited Fleet Rules — ${esc(g.name || g.id)}
          <button type="button" class="btn btn-small" data-action="open-fleet-settings" data-group-id="${esc(g.id)}">Edit in ⚙ Fleet Settings</button>
        </summary>
        <div id="settingsFleetRules-${esc(g.id)}" aria-live="polite"><div class="form-hint">Reading the fleet rules…</div></div>
      </details>`).join('') : '';
  return `
    <div class="inherited-rules-stack" aria-label="Inherited rules">
      <details class="inherited-rules-layer" data-layer="global">
        <summary>Inherited Global Rules
          <button type="button" class="btn btn-small" data-action="edit-global-rules">Edit Global Rules</button>
        </summary>
        <pre class="inherited-rules-text" id="settingsGlobalRulesText"></pre>
      </details>${fleets}
    </div>`;
}

/**
 * Fill the Global Rules layer with the text the dashboard already loaded, or
 * read it when it has not (#3463).
 * @returns {Promise<void>}
 */
async function loadInheritedGlobalRules() {
  const el = document.getElementById('settingsGlobalRulesText');
  if (!el) return;
  let content = typeof state.globalRulesContent === 'string' ? state.globalRulesContent : null;
  if (content === null) {
    const data = await api('/api/rules/global');
    if (!data) {
      el.textContent = `Global Rules unavailable: ${api.lastError || 'the read failed'}`;
      return;
    }
    content = data.content || '';
  }
  el.textContent = content || '(No global rules.)';
}

/**
 * The Advanced tab's read-only facts (#3463): the ports this project holds.
 * @param {object} project - An enriched project.
 * @returns {string} HTML.
 */
function renderAdvancedReadOnlySection(project) {
  const ports = project.ports && typeof project.ports === 'object' ? Object.entries(project.ports) : [];
  const portList = ports.length
    ? `<ul class="settings-ports-list">${ports.map(([k, v]) => `<li><code>${esc(k)}</code>: ${esc(typeof v === 'object' && v !== null ? (v.port != null ? v.port : JSON.stringify(v)) : v)}</li>`).join('')}</ul>`
    : '<div class="form-hint">No ports registered for this project.</div>';
  return `
    <div class="form-group" id="settingsPortsGroup">
      <div class="form-label">Ports</div>
      <div class="form-hint">Registered through PortHub; read-only here.</div>
      ${portList}
    </div>`;
}

// ── Fleet Settings panel (#3463) ──
// The operator's view of one fleet's governance, against `lib/routes/v6-fleets.js`
// (#3460): `GET`/`PATCH /api/v6/fleets/:groupId/settings` and
// `POST /api/v6/fleets/:groupId/bulk-config`. All three are operator-only, and
// the PATCH is compare-and-swap on `revision`. A failed read disables every
// control and says why; nothing is ever shown or saved as an empty chain.

/** Failover policies, in the order the panel offers them (`store.FLEET_FAILOVER_POLICIES`). */
const FLEET_FAILOVER_OPTIONS = [
  ['manual', 'Manual — only the operator moves the baton'],
  ['auto-when-offline-or-rotating', 'Automatic — pass the baton down the chain when its holder is offline or rotating']
];
/** The bulk seat fields `bulk-config` accepts (`lib/fleet-succession.js#BULK_CONFIG_FIELDS`). */
const FLEET_BULK_FIELDS = ['engine', 'model', 'effort', 'defaultLaunchMode', 'acceptFolderTrust'];
/** Each bulk field's control. */
const FLEET_BULK_IDS = {
  engine: 'fleetBulkEngine', model: 'fleetBulkModel', effort: 'fleetBulkEffort',
  defaultLaunchMode: 'fleetBulkLaunchMode', acceptFolderTrust: 'fleetBulkFolderTrust'
};

/**
 * The bulk pickers' value for "back to the engine's own default", which is a
 * change and is sent as null, unlike "unchanged" (#4264). No model or effort
 * id can hold a space or a parenthesis.
 */
const FLEET_BULK_DEFAULT = '(engine default)';
const FLEET_BULK_UNCHANGED = '<option value="">— unchanged —</option>';

/**
 * The open panel's state: `{groupId, name, read, members, rules, saving, status, archivedShown, lists, trustConfirm,
 * hiddenConfirm}`, or null while closed. `lists` holds what the model and effort pickers offer
 * ({@link refreshFleetBulkPickers}). `trustConfirm` (`{config, memberIds, changes, form}`) and `hiddenConfirm`
 * (`{config, memberIds, seats, form}`) each hold a bulk apply that waits for its confirmation.
 */
let fleetSettingsState = null;

/**
 * Build the panel's model from a settings read and the roster (#3463).
 * @param {string} groupId
 * @param {string} name - The fleet's display name.
 * @param {object|null} read - The settings read, or null when it failed.
 * @param {Array<{id: number, name: (string|null), archived: (boolean|undefined)}>|null} members - The roster, or null when it failed.
 * @param {string|null} error - Why a read failed.
 * @returns {object}
 */
function buildFleetSettingsModel(groupId, name, read, members, error) {
  const settings = read && read.settings ? read.settings : null;
  return {
    groupId,
    name,
    read: read || null,
    members: Array.isArray(members) ? members : [],
    rules: settings && Array.isArray(settings.fleetRules) ? settings.fleetRules.slice() : [],
    error: (!read || !Array.isArray(members)) ? (error || 'the fleet settings could not be read') : null,
    saving: false,
    status: null,
    archivedShown: false,
    lists: { engineId: null },
    trustConfirm: null,
    hiddenConfirm: null
  };
}

/**
 * Whether a bulk apply waits for a confirmation, so nothing else may change under it.
 * @param {object} model - The panel's state.
 * @returns {boolean}
 */
function _fleetApplyWaits(model) {
  return Boolean(model.trustConfirm || model.hiddenConfirm);
}

/**
 * The step before a bulk apply that changes folder trust: how many of the
 * chosen seats change, which ones, and what that means.
 * @param {{config: object, memberIds: number[], changes: string[]}} pending
 * @returns {string} HTML.
 */
function renderFleetTrustConfirm(pending) {
  const on = pending.config.acceptFolderTrust === true;
  const n = pending.changes.length;
  const others = Object.keys(pending.config).length > 1;
  return `
      <div class="fleet-settings-section" id="fleetTrustConfirm" role="group" aria-labelledby="fleetTrustConfirmTitle">
        <p id="fleetTrustConfirmTitle"><strong>Turn folder trust ${on ? 'on' : 'off'} for ${n} seat${n === 1 ? '' : 's'}?</strong></p>
        <p>${esc(pending.changes.join(', '))}</p>
        <p class="form-hint form-group">${on
    ? 'TangleClaw then answers the engine\'s "Do you trust this folder?" question for them. That lets each folder\'s own hooks, MCP servers and permission rules run.'
    : 'A launch then stops if the engine asks whether to trust the folder. A trust record already written stays in the engine\'s file.'}${others ? ` The other fields you filled in apply to all ${pending.memberIds.length} selected seats.` : ''}</p>
        <button type="button" class="btn btn-small btn-primary" data-action="fleet-trust-confirm">Turn ${on ? 'on' : 'off'} for ${n} seat${n === 1 ? '' : 's'}</button>
        <button type="button" class="btn btn-small" data-action="fleet-trust-cancel">Cancel</button>
      </div>`;
}

/**
 * The step before a bulk apply that lets seats launch straight into a mode
 * that carries a warning, with no picker to show it (#4264): which seats, and
 * what each warning says.
 * @param {{config: object, seats: Array<{projectId: number, name: string}>}} pending
 * @returns {string} HTML.
 */
function renderFleetHiddenConfirm(pending) {
  const n = pending.seats.length;
  const warnings = new Map();
  for (const seat of pending.seats) {
    const project = state.projects.find((x) => x.id === seat.projectId) || {};
    const engineId = pending.config.engine || (project.engine && project.engine.id);
    const key = pending.config.defaultLaunchMode || project.defaultLaunchMode;
    const mode = ((tcResolveEngineProfile(state.engines, engineId, project.engine || null) || {}).launchModes || {})[key];
    if (mode && mode.warning) warnings.set(mode.label || key, mode.warning);
  }
  return `
      <div class="fleet-settings-section" id="fleetHiddenConfirm" role="group" aria-labelledby="fleetHiddenConfirmTitle">
        <p id="fleetHiddenConfirmTitle"><strong>Let ${n} seat${n === 1 ? '' : 's'} launch without showing this warning?</strong></p>
        <p>${esc(pending.seats.map((s) => s.name || `Project ${s.projectId}`).join(', '))}</p>
        ${[...warnings].map(([label, text]) => `<p class="launch-mode-warning">${esc(label)}: ${esc(text)}</p>`).join('')}
        <p class="form-hint form-group">Their launch mode picker is off, so every launch goes straight into this mode and no warning is shown.</p>
        <button type="button" class="btn btn-small btn-primary" data-action="fleet-hidden-confirm">Apply without the warning</button>
        <button type="button" class="btn btn-small" data-action="fleet-hidden-cancel">Cancel</button>
      </div>`;
}

/**
 * One bulk picker with its label (#4264).
 * @param {string} field - A name from {@link FLEET_BULK_FIELDS}.
 * @param {string} label
 * @param {string} options - `<option>` markup.
 * @param {object} [more]
 * @param {boolean} [more.disabled]
 * @param {string} [more.below] - HTML under the picker.
 * @returns {string} HTML.
 */
function _fleetBulkSelect(field, label, options, more) {
  const m = more || {};
  return `<label class="form-label" for="${FLEET_BULK_IDS[field]}">${label}</label>
          <select class="form-select" id="${FLEET_BULK_IDS[field]}"${m.disabled ? ' disabled' : ''}>${options}</select>${m.below || ''}`;
}

/**
 * The bulk model picker's options: unchanged, the engine's default, then the engine's own list.
 * @param {object|null} answer - From `GET /api/engines/:id/models`; null while no engine is known.
 * @param {string} chosen - The picker's value.
 * @returns {string} `<option>` markup.
 */
function _fleetBulkModelOptions(answer, chosen) {
  const own = chosen === FLEET_BULK_DEFAULT;
  return `${FLEET_BULK_UNCHANGED}<option value="${FLEET_BULK_DEFAULT}"${own ? ' selected' : ''}>Engine default</option>`
    + (answer ? tcBuildModelOptions(answer, own ? null : chosen || null, esc, null) : '');
}

/**
 * The model, effort or launch mode part of the bulk form, for the engine and
 * model that {@link refreshFleetBulkPickers} last worked out (#4264).
 * @param {object} model - The panel's state.
 * @param {string} field - `model`, `effort` or `defaultLaunchMode`.
 * @returns {string} HTML.
 */
function renderFleetBulkField(model, field) {
  const { engineId, models, effort, modelId, engine } = model.lists;
  const locked = Boolean(model.error) || model.saving || _fleetApplyWaits(model);
  const base = `${FLEET_BULK_UNCHANGED}<option value="${FLEET_BULK_DEFAULT}">Engine default</option>`;
  const reading = '<option value="">Reading the list…</option>';
  const none = '<option value="">Engine default (CLI-managed)</option>';
  const hint = (text) => `<div class="form-hint">${text}</div>`;
  if (field === 'model') {
    if (!engineId) return _fleetBulkSelect(field, 'Model', base, { disabled: locked, below: hint('Choose an engine, or select seats that all run the same one, to see its models.') });
    if (!models) return _fleetBulkSelect(field, 'Model', reading, { disabled: true });
    if (models.state === 'invalid') return `<div class="form-label">Model</div>${_modelsNotShownHtml(models)}`;
    if (!models.models.length) return _fleetBulkSelect(field, 'Model', none, { disabled: true });
    return _fleetBulkSelect(field, 'Model', _fleetBulkModelOptions(models, ''), { disabled: locked, below: '<div id="fleetBulkModelSource"></div>' });
  }
  if (field === 'effort') {
    if (!engineId) return _fleetBulkSelect(field, 'Effort', base, { disabled: locked });
    if (!effort) return _fleetBulkSelect(field, 'Effort', reading, { disabled: true });
    if (effort.state !== 'ok') return `<div class="form-label">Effort</div><div class="form-hint form-hint--caveat">The effort levels cannot be shown (${esc((effort.errors || []).join('; '))}). What is stored stays as it is.</div>`;
    if (effort.levels.length) return _fleetBulkSelect(field, 'Effort', base + effort.levels.map((l) => `<option value="${esc(l.id)}">${esc(l.label)}</option>`).join(''), { disabled: locked });
    if (effort.perModel && !modelId) return _fleetBulkSelect(field, 'Effort', base, { disabled: locked, below: hint('Choose a model, or select seats that all use the same one, to see its effort levels.') });
    return _fleetBulkSelect(field, 'Effort', none, { disabled: true });
  }
  const modes = engineId ? tcHonoredLaunchModes(tcResolveEngineProfile(state.engines, engineId, engine)).filter(([key]) => key !== 'default') : [];
  return _fleetBulkSelect(field, 'Launch mode', `${FLEET_BULK_UNCHANGED}<option value="default">Default</option>${modes
    .map(([key, m]) => `<option value="${esc(key)}">${esc(m.label || key)}${m.warning ? ' ⚠' : ''}</option>`).join('')}`, { disabled: locked });
}

/**
 * One succession-chain picker: every roster member, plus "none".
 * @param {string} id - The select's id.
 * @param {string} label
 * @param {number|null} selected - The member id chosen now.
 * @param {Array<{id: number, name: (string|null)}>} members
 * @param {boolean} disabled
 * @returns {string} HTML.
 */
function renderFleetChainPicker(id, label, selected, members, disabled) {
  const opts = [`<option value=""${selected == null ? ' selected' : ''}>— none —</option>`]
    .concat(members.map((m) => `<option value="${esc(m.id)}"${m.id === selected ? ' selected' : ''}>${esc(m.name || `Project ${m.id}`)}</option>`));
  return `
    <div class="form-group fleet-chain-slot">
      <label class="form-label" for="${id}">${esc(label)}</label>
      <select class="form-select" id="${id}"${disabled ? ' disabled' : ''}>${opts.join('')}</select>
    </div>`;
}

/**
 * Render the whole Fleet Settings panel body from its model (#3463).
 * @param {object} model - From {@link buildFleetSettingsModel}.
 * @returns {string} HTML.
 */
function renderFleetSettingsPanel(model) {
  const settings = model.read && model.read.settings ? model.read.settings : {};
  // While a bulk apply waits for its confirmation nothing else may change under it.
  const locked = Boolean(model.error) || model.saving || _fleetApplyWaits(model);
  const backups = Array.isArray(settings.backupDeciderIds) ? settings.backupDeciderIds : [];
  const byId = new Map(model.members.map((m) => [m.id, m]));
  const nameOf = (id) => (byId.get(id) && byId.get(id).name) || `Project ${id}`;
  const stale = model.read && Array.isArray(model.read.stale) ? model.read.stale : [];
  const policyOpts = FLEET_FAILOVER_OPTIONS.map(([v, label]) =>
    `<option value="${v}"${v === (settings.failoverPolicy || 'manual') ? ' selected' : ''}>${esc(label)}</option>`).join('');
  const archived = model.members.filter((m) => m.archived).length;
  const rosterRows = model.members.filter((m) => !m.archived || model.archivedShown).map((m) => {
    const p = state.projects.find((x) => x.id === m.id) || { settingsUnread: true };
    const engine = p.engine && p.engine.id ? p.engine.id : '—';
    // A row whose settings were not read holds defaults, not this seat's values (#4300).
    const shown = (value) => esc(p.settingsUnread ? '—' : value);
    return `
        <tr>
          <td><input type="checkbox" class="fleet-roster-check" data-member-id="${esc(m.id)}" aria-label="Select ${esc(m.name || `Project ${m.id}`)}"${locked || m.archived ? ' disabled' : ''}></td>
          <td>${esc(m.name || `Project ${m.id}`)}${m.archived ? ' (archived)' : ''}</td>
          <td>${esc(engine)}</td>
          <td>${shown(p.model || '—')}</td>
          <td>${shown(p.effort || '—')}</td>
          <td>${shown(p.defaultLaunchMode || 'default')}</td>
          <td>${shown(typeof p.acceptFolderTrust === 'boolean' ? (p.acceptFolderTrust ? 'on' : 'off') : '—')}</td>
        </tr>`;
  }).join('');
  const rules = model.rules.map((r, i) => `
        <li class="fleet-rule-row">
          <span class="fleet-rule-text">${esc(r)}</span>
          <button type="button" class="btn btn-small" data-action="fleet-remove-rule" data-index="${i}"${locked ? ' disabled' : ''}>Remove</button>
        </li>`).join('');
  return `
    ${model.error ? `<div class="fleet-settings-error" role="alert">Fleet governance is unavailable: ${esc(model.error)}. Nothing here can be changed until it can be read.</div>` : ''}
    <section class="fleet-settings-section" aria-labelledby="fleetChainHeading">
      <h4 id="fleetChainHeading">Decider &amp; Chat Delegate Succession Chain</h4>
      <div class="form-hint">By default, the active Decider is also your Fleet Chat Delegate and failover follows this chain.</div>
      <div class="fleet-chain-grid">
        ${renderFleetChainPicker('fleetPrimaryDecider', 'Primary Decider', settings.primaryDeciderId == null ? null : settings.primaryDeciderId, model.members, locked)}
        ${renderFleetChainPicker('fleetBackup1', 'Backup #1', backups[0] == null ? null : backups[0], model.members, locked)}
        ${renderFleetChainPicker('fleetBackup2', 'Backup #2', backups[1] == null ? null : backups[1], model.members, locked)}
      </div>
      <div class="form-hint" id="fleetBatonHolder">${settings.batonHolderId != null ? `Baton held now by ${esc(nameOf(settings.batonHolderId))}.` : 'No one holds the baton.'}</div>
      ${stale.length ? `<div class="form-hint is-error" id="fleetStaleChain">No longer on the roster, so skipped by succession: ${esc(stale.map(nameOf).join(', '))}.</div>` : ''}
      <div class="form-group">
        <label class="form-label" for="fleetFailoverPolicy">Failover policy</label>
        <select class="form-select" id="fleetFailoverPolicy"${locked ? ' disabled' : ''}>${policyOpts}</select>
      </div>
    </section>
    <section class="fleet-settings-section fleet-unavailable" aria-labelledby="fleetUnavailableHeading" id="fleetUnavailable">
      <h4 id="fleetUnavailableHeading">Not available with the current fleet API</h4>
      <ul class="form-hint">
        <li><strong>Separate Chat Delegate chain.</strong> The fleet settings store one succession chain, so the Decider chain above is also the Chat Delegate chain.</li>
        <li><strong>Role groups</strong> (configure Builders, Reviewers and other groups at once) and their inherited rules. Configure seats individually or with the bulk apply below.</li>
      </ul>
    </section>
    <section class="fleet-settings-section" aria-labelledby="fleetRosterHeading">
      <h4 id="fleetRosterHeading">Members</h4>
      ${model.error || !model.read ? '' : `<div class="form-hint" id="fleetSeatsDecidedHere">${settings.revision
    ? 'Engine, model, effort and launch mode of these seats are changed here. Their Project Settings only show them.'
    : 'This fleet has no saved settings yet, so each seat\'s engine, model, effort and launch mode can also be changed in its Project Settings. Choose a Primary Decider above and save, and they are changed only here.'}</div>`}
      <div class="fleet-roster-scroll">
        <table class="fleet-roster-table">
          <thead><tr><th scope="col"><span class="sr-only">Select</span></th><th scope="col">Seat</th><th scope="col">Engine</th><th scope="col">Model</th><th scope="col">Effort</th><th scope="col">Launch mode</th><th scope="col">Folder trust</th></tr></thead>
          <tbody>${rosterRows || `<tr><td colspan="7" class="form-hint">${archived ? 'Every seat of this fleet is archived.' : 'This fleet has no members.'}</td></tr>`}</tbody>
        </table>
      </div>
      ${archived ? `<button type="button" class="btn btn-small" id="fleetArchivedToggle" data-action="fleet-toggle-archived" aria-expanded="${model.archivedShown}">${model.archivedShown ? 'Hide' : 'Show'} archived (${archived})</button>` : ''}
      <div class="fleet-bulk-grid">
        <div class="form-group"><label class="form-label" for="fleetBulkEngine">Engine</label>
          <select class="form-select" id="fleetBulkEngine"${locked ? ' disabled' : ''}><option value="">— unchanged —</option>${buildEngineOptions(state.engines || [], '')}</select></div>
        <div class="form-group" id="fleetBulkModelField">${renderFleetBulkField(model, 'model')}</div>
        <div class="form-group" id="fleetBulkEffortField">${renderFleetBulkField(model, 'effort')}</div>
        <div class="form-group" id="fleetBulkLaunchModeField">${renderFleetBulkField(model, 'defaultLaunchMode')}</div>
        <div class="form-group"><label class="form-label" for="fleetBulkFolderTrust">Folder trust</label>
          <select class="form-select" id="fleetBulkFolderTrust"${locked ? ' disabled' : ''}><option value="">— unchanged —</option><option value="on">On</option><option value="off">Off</option></select></div>
      </div>
      <div class="form-hint" id="fleetBulkNotes" aria-live="polite"></div>
      <button type="button" class="btn btn-small" data-action="fleet-bulk-apply"${locked ? ' disabled' : ''}>Apply to selected seats</button>
      ${model.trustConfirm ? renderFleetTrustConfirm(model.trustConfirm) : ''}
      ${model.hiddenConfirm ? renderFleetHiddenConfirm(model.hiddenConfirm) : ''}
    </section>
    <section class="fleet-settings-section" aria-labelledby="fleetRulesHeading">
      <h4 id="fleetRulesHeading">Fleet Rules</h4>
      <div class="form-hint">Every seat in this fleet inherits these, after the Global Rules and before its own Seat Rules.</div>
      <ol class="fleet-rules-list" id="fleetRulesList">${rules || '<li class="form-hint">No fleet rules.</li>'}</ol>
      <div class="session-rules-add">
        <textarea class="rules-editor" id="fleetRuleInput" rows="2" placeholder="Add a fleet rule…" spellcheck="false"${locked ? ' disabled' : ''}></textarea>
        <button type="button" class="btn btn-small btn-primary" data-action="fleet-add-rule"${locked ? ' disabled' : ''}>Add</button>
      </div>
    </section>
    <div class="fleet-settings-status" id="fleetSettingsStatus" role="status" aria-live="polite">${model.status ? esc(model.status) : ''}</div>`;
}

/**
 * Read the chain and policy the panel's controls show now, as a settings PATCH (#3463).
 * Empty slots are dropped from the backups; the server refuses duplicates
 * and non-members, so this does not second-guess it.
 * @returns {{primaryDeciderId: (number|null), backupDeciderIds: number[], failoverPolicy: string}}
 */
function readFleetChainForm() {
  const num = (id) => {
    const el = document.getElementById(id);
    return el && el.value !== '' ? Number(el.value) : null;
  };
  const policyEl = document.getElementById('fleetFailoverPolicy');
  return {
    primaryDeciderId: num('fleetPrimaryDecider'),
    backupDeciderIds: [num('fleetBackup1'), num('fleetBackup2')].filter((v) => v !== null),
    failoverPolicy: policyEl ? policyEl.value : 'manual'
  };
}

/**
 * The bulk seat configuration the panel's controls name now: only the fields
 * that were filled in (#3463). "Engine default" is a choice and becomes null.
 * @returns {object}
 */
function readFleetBulkForm() {
  const config = {};
  for (const [field, raw] of Object.entries(_readFleetForm().bulk)) {
    const v = raw.trim();
    if (v === FLEET_BULK_DEFAULT) config[field] = null;
    else if (v) config[field] = field === 'acceptFolderTrust' ? v === 'on' : v;
  }
  return config;
}

/**
 * Everything the operator has filled in and not yet saved or applied, as the
 * controls show it: the chain, the bulk fields, the ticked seats and the text
 * of a rule being written.
 * @returns {{chain: object, bulk: Object<string, string>, memberIds: number[], rule: string}}
 */
function _readFleetForm() {
  const value = (id) => { const el = document.getElementById(id); return el ? String(el.value || '') : ''; };
  return {
    chain: readFleetChainForm(),
    bulk: Object.fromEntries(FLEET_BULK_FIELDS.map((field) => [field, value(FLEET_BULK_IDS[field])])),
    memberIds: Array.from(document.querySelectorAll('#fleetSettingsBody .fleet-roster-check'))
      .filter((el) => el.checked).map((el) => Number(el.getAttribute('data-member-id'))),
    rule: value('fleetRuleInput')
  };
}

/**
 * Put a form back after a repaint, so a redraw loses nothing the operator filled in.
 * @param {object} form - From {@link _readFleetForm}; a part that is left out stays as drawn.
 * @returns {void}
 */
function _restoreFleetForm(form) {
  if (form.chain) _restoreFleetChainForm(form.chain);
  for (const [field, value] of Object.entries(form.bulk || {})) {
    const el = document.getElementById(FLEET_BULK_IDS[field]);
    if (el) el.value = value;
  }
  const rule = document.getElementById('fleetRuleInput');
  if (rule && form.rule !== undefined) rule.value = form.rule;
  document.querySelectorAll('#fleetSettingsBody .fleet-roster-check')
    .forEach((el) => { el.checked = form.memberIds.includes(Number(el.getAttribute('data-member-id'))); });
}

/**
 * Repaint the open panel from `fleetSettingsState` (#3463), keeping what the
 * operator filled in.
 * @param {string} [drop] - What to draw afresh instead: `all` for a panel just
 *   opened, or one part of {@link _readFleetForm}.
 * @returns {void}
 */
function paintFleetSettings(drop) {
  const body = document.getElementById('fleetSettingsBody');
  if (!body || !fleetSettingsState) return;
  const form = drop === 'all' ? null : _readFleetForm();
  if (form && drop) delete form[drop];
  const active = document.activeElement;
  const focusId = active && body.contains(active) ? active.id : null;
  body.innerHTML = renderFleetSettingsPanel(fleetSettingsState);
  if (form) _restoreFleetForm(form);
  _wireFleetBulkModel();
  paintFleetBulkNotes();
  const focused = focusId ? document.getElementById(focusId) : null;
  if (focused) focused.focus();
  // The footer's Save lives outside the repainted body, so it is locked here
  // under the same rule as every control inside it: while a read or write is
  // in flight, and after a failed read.
  const save = document.getElementById('fleetSettingsSaveBtn');
  if (save) save.disabled = Boolean(fleetSettingsState.saving || fleetSettingsState.error || _fleetApplyWaits(fleetSettingsState));
}

/**
 * The dashboard's rows of the ticked seats.
 * @returns {object[]} One per seat; `{id}` alone where the dashboard has no row.
 */
function _tickedFleetSeats() {
  return _readFleetForm().memberIds.map((id) => state.projects.find((p) => p.id === id) || { id });
}

/**
 * The engine and model the bulk form is about (#4264): what was chosen, else
 * what all ticked seats have in common, else null.
 * @returns {{engineId: (string|null), modelId: (string|null), engine: (object|null), unread: string[]}} `engine` is a
 *   ticked seat's own profile, for an engine that the picker roster leaves out; `unread` names the ticked seats whose
 *   settings have not been read, which count for nothing here.
 */
function _fleetBulkTarget() {
  const chosen = _readFleetForm().bulk;
  const seats = _tickedFleetSeats();
  // A seat whose settings were not read carries defaults, not its values
  // (#4300); they are not what the seats have in common, and after a server
  // restart every seat is such a one for a moment (#4306, #4319).
  const unread = seats.filter((p) => p.settingsUnread === true).map((p) => p.name || `Project ${p.id}`);
  const known = seats.filter((p) => p.settingsUnread !== true);
  const common = (values) => (values.length && values.every((v) => v === values[0]) ? values[0] : null);
  const engineOf = (p) => (p.engine && p.engine.id) || null;
  const engineId = chosen.engine || (unread.length ? null : common(known.map(engineOf)));
  const same = known.find((p) => engineOf(p) === engineId);
  // A seat that changes engine starts with the new one's default model.
  const stays = unread.length ? null : common(known.map((p) => (engineOf(p) === engineId ? p.model || null : null)));
  const modelId = chosen.model === FLEET_BULK_DEFAULT ? null : chosen.model || stays;
  return { engineId, modelId, engine: same ? same.engine : null, unread };
}

/**
 * Make the bulk pickers fit the chosen engine and model and the ticked seats
 * (#4264): another engine starts the model, effort and launch mode over,
 * another model the effort. Lists are read from the server as the operator
 * chooses, and an answer for a choice since left is dropped.
 * @returns {void}
 */
function refreshFleetBulkPickers() {
  const st = fleetSettingsState;
  if (!st || st.error) return;
  const url = (engineId, rest) => `${ENGINES_API_BASE}/${encodeURIComponent(engineId)}/${rest}`;
  const failed = () => ({ state: 'invalid', errors: [api.lastError || 'no answer'] });
  let { engineId, modelId, engine } = _fleetBulkTarget();
  if (st.lists.engineId !== engineId) {
    const lists = { engineId, engine };
    st.lists = lists;
    ['model', 'effort', 'defaultLaunchMode'].forEach(paintFleetBulkField);
    // The model that was chosen belonged to the other engine.
    ({ modelId } = _fleetBulkTarget());
    if (engineId) {
      api(url(engineId, 'models')).then((answer) => {
        if (fleetSettingsState !== st || st.lists !== lists) return;
        lists.models = answer || failed();
        paintFleetBulkField('model');
      });
    }
  }
  const lists = st.lists;
  if (engineId && lists.modelId !== modelId) {
    lists.modelId = modelId;
    lists.effort = null;
    paintFleetBulkField('effort');
    api(url(engineId, `effort${modelId ? `?model=${encodeURIComponent(modelId)}` : ''}`)).then((answer) => {
      if (fleetSettingsState !== st || st.lists !== lists || lists.modelId !== modelId) return;
      lists.effort = answer || failed();
      paintFleetBulkField('effort');
    });
  }
  paintFleetBulkNotes();
}

/**
 * Redraw one bulk picker, back at "unchanged".
 * @param {string} field - `model`, `effort` or `defaultLaunchMode`.
 * @returns {void}
 */
function paintFleetBulkField(field) {
  const slot = document.getElementById(`${FLEET_BULK_IDS[field]}Field`);
  if (!slot) return;
  slot.innerHTML = renderFleetBulkField(fleetSettingsState, field);
  if (field === 'model') _wireFleetBulkModel();
}

/**
 * Say under the bulk model picker where its list comes from, with the button
 * that reads it again ({@link tcShowModelSource}).
 * @returns {void}
 */
function _wireFleetBulkModel() {
  const lists = fleetSettingsState.lists;
  const select = document.getElementById('fleetBulkModel');
  const slot = document.getElementById('fleetBulkModelSource');
  if (!select || !slot || !lists.models) return;
  tcShowModelSource(select, slot, lists.models, {
    options: (answer) => _fleetBulkModelOptions(answer, select.value),
    chosen: () => (select.value === FLEET_BULK_DEFAULT ? '' : select.value),
    read: async () => {
      const newer = await _readModelsAgain(lists.engineId);
      if (newer) lists.models = newer;
      return newer;
    }
  });
}

/**
 * What the operator should know before applying to the ticked seats (#4264):
 * which of them another fleet decides too, and what a change of engine starts over.
 * @returns {void}
 */
function paintFleetBulkNotes() {
  const slot = document.getElementById('fleetBulkNotes');
  const st = fleetSettingsState;
  if (!slot || !st || st.error || !st.read) return;
  const seats = _tickedFleetSeats();
  const nameOf = (p) => p.name || `Project ${p.id}`;
  const governed = Boolean(st.read.settings && st.read.settings.revision);
  const others = new Map();
  for (const p of seats) {
    for (const f of tcManagingFleets(p)) {
      if (String(f.id) !== String(st.groupId)) others.set(f.id, { name: f.name || f.id, seats: [...((others.get(f.id) || {}).seats || []), nameOf(p)] });
    }
  }
  const notes = [...others.values()].map((o) => (governed
    ? `Also a seat of the fleet "${o.name}": ${o.seats.join(', ')}. Both fleets can set these values, and the last change counts.`
    : `The Fleet Settings of "${o.name}" decide the engine, model, effort and launch mode of ${o.seats.join(', ')}. Change them there.`));
  // A seat's engine comes from the database, so it is known for a seat whose
  // settings were not read too, and the note holds for it as well (#4319).
  const { engine } = _readFleetForm().bulk;
  if (engine && seats.some((p) => ((p.engine && p.engine.id) || null) !== engine)) {
    notes.push('A seat that changes its engine starts with that engine\'s own model, effort and launch mode, unless you choose them here.');
  }
  const { unread } = _fleetBulkTarget();
  if (unread.length) {
    notes.push(`Not known yet: the settings of ${unread.join(', ')} have not been read, so the lists here do not start from them. They are read in the background; open this panel again in a moment.`);
  }
  slot.innerHTML = notes.map((n) => `<div>${esc(n)}</div>`).join('');
}

/**
 * A changed control of the Fleet Settings panel: a ticked seat or a bulk
 * picker decides what the other pickers offer (#4264).
 * @param {Event} e
 * @returns {void}
 */
function handleFleetSettingsChange(e) {
  const target = e.target;
  if (target && (target.id === FLEET_BULK_IDS.engine || target.id === FLEET_BULK_IDS.model
    || (target.classList && target.classList.contains('fleet-roster-check')))) refreshFleetBulkPickers();
}

/**
 * Create the panel's modal the first time it opens: `public/index.html` does
 * not carry it, so it is built here and kept (#3463).
 * @returns {HTMLElement}
 */
function ensureFleetSettingsModal() {
  let modal = document.getElementById('fleetSettingsModal');
  if (modal) return modal;
  modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.id = 'fleetSettingsModal';
  modal.innerHTML = `
    <div class="modal-content fleet-settings-modal" role="dialog" aria-modal="true" aria-labelledby="fleetSettingsTitle">
      <h3 class="modal-title" id="fleetSettingsTitle">⚙ Fleet Settings</h3>
      <div class="fleet-settings-body" id="fleetSettingsBody"></div>
      <div class="modal-actions">
        <button type="button" class="btn" data-action="fleet-close">Close</button>
        <button type="button" class="btn btn-primary" id="fleetSettingsSaveBtn" data-action="fleet-save" disabled>Save Fleet Settings</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) { closeFleetSettings(); return; }
    handleFleetSettingsEvent(e);
  });
  modal.addEventListener('change', handleFleetSettingsChange);
  return modal;
}

/**
 * Open the Fleet Settings panel for one fleet (#3463): read its settings and
 * roster, then render. Over the Settings modal when opened from it.
 * @param {string} groupId
 * @param {string} [name] - The fleet's display name, when the caller has it.
 * @param {number|null} [seatId] - A seat to open the panel for (#4264): it is ticked and the bulk form comes into view.
 * @returns {Promise<void>}
 */
async function openFleetSettings(groupId, name, seatId) {
  const modal = ensureFleetSettingsModal();
  const label = name || groupId;
  document.getElementById('fleetSettingsTitle').textContent = `⚙ Fleet Settings — ${label}`;
  fleetSettingsState = buildFleetSettingsModel(groupId, label, null, null, null);
  fleetSettingsState.error = null;
  fleetSettingsState.status = 'Reading the fleet settings…';
  fleetSettingsState.saving = true;
  paintFleetSettings('all');
  modal.classList.add('open');
  const [read, roster] = await Promise.all([
    fetchFleetSettings(groupId).then((r) => ({ r, err: r ? null : api.lastError })),
    api(`/api/groups/${encodeURIComponent(groupId)}/members`).then((r) => ({ r, err: r ? null : api.lastError }))
  ]);
  if (!fleetSettingsState || fleetSettingsState.groupId !== groupId) return;
  const members = roster.r && Array.isArray(roster.r.members) ? roster.r.members : null;
  fleetSettingsState = buildFleetSettingsModel(groupId, label, read.r, members, read.err || roster.err);
  paintFleetSettings('all');
  if (seatId == null || fleetSettingsState.error) return;
  const box = document.querySelector(`#fleetSettingsBody .fleet-roster-check[data-member-id="${Number(seatId)}"]`);
  if (!box || box.disabled) return;
  box.checked = true;
  refreshFleetBulkPickers();
  document.getElementById('fleetRosterHeading').scrollIntoView();
  document.getElementById('fleetBulkEngine').focus({ preventScroll: true });
}

/**
 * Open Fleet Settings for one seat when the address asks for it (#4264): the
 * session page's link, `/?fleetSettings=<group id>&seat=<project id>`. It only
 * opens the panel. The two parameters are taken out of the address, so a
 * reload does not open it again.
 * @returns {void}
 */
function consumeFleetSettingsQueryParam() {
  const params = new URLSearchParams(location.search);
  const groupId = params.get('fleetSettings');
  if (!groupId) return;
  const seat = /^\d+$/.test(params.get('seat') || '') ? Number(params.get('seat')) : null;
  params.delete('fleetSettings');
  params.delete('seat');
  const qs = params.toString();
  history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
  const project = state.projects.find((p) => p.id === seat);
  const group = ((project && project.groups) || []).find((g) => String(g.id) === groupId);
  openFleetSettings(groupId, group ? group.name : groupId, seat);
}

/**
 * Close the Fleet Settings panel.
 * @returns {void}
 */
function closeFleetSettings() {
  const modal = document.getElementById('fleetSettingsModal');
  if (modal) modal.classList.remove('open');
  fleetSettingsState = null;
}

/**
 * Save the chain, policy and fleet rules under compare-and-swap (#3463). A
 * revision conflict re-reads the panel rather than overwriting someone else's
 * change.
 * @returns {Promise<void>}
 */
async function saveFleetSettings() {
  const st = fleetSettingsState;
  if (!st || st.error || st.saving || _fleetApplyWaits(st)) return;
  const patch = Object.assign(readFleetChainForm(), {
    fleetRules: st.rules.slice(),
    expectedRevision: st.read && st.read.settings ? st.read.settings.revision : 0
  });
  st.saving = true;
  st.status = 'Saving…';
  paintFleetSettings();
  const res = await fleetGovernanceWrite(`/api/v6/fleets/${encodeURIComponent(st.groupId)}/settings`, 'PATCH', patch);
  if (fleetSettingsState !== st) return;
  st.saving = false;
  if (!res) {
    const conflict = api.lastErrorCode === 'REVISION_CONFLICT';
    st.status = conflict
      ? 'Someone else changed this fleet since you opened it. Reopen Fleet Settings to see their change before saving yours.'
      : `Not saved: ${api.lastError || 'the save failed'}`;
    paintFleetSettings();
    return;
  }
  st.read = Object.assign({}, st.read, res);
  st.rules = res.settings && Array.isArray(res.settings.fleetRules) ? res.settings.fleetRules.slice() : st.rules;
  st.status = 'Saved.';
  paintFleetSettings('chain');
  // A fleet's first save makes it decide its seats' values, which their rows say (#4264).
  if (!patch.expectedRevision) await reloadFleetSeats(st);
}

/**
 * Read the dashboard's rows again after a change to seats, and redraw what
 * shows them: this panel's table and the Project Settings under it.
 * @param {object} st - The panel's state when the change was made.
 * @returns {Promise<void>}
 */
async function reloadFleetSeats(st) {
  await loadProjects();
  const managed = document.getElementById('settingsFleetManaged');
  const project = managed ? state.projects.find((p) => p.name === settingsTarget) : null;
  if (project && tcManagingFleets(project).length) {
    if (!project.settingsUnread) {
      // The form's own copy follows, for these values only: the rest of the
      // form still stands against what it was drawn from (#4300).
      const { engine, model, effort, defaultLaunchMode, groups } = project;
      settingsRow = Object.assign({}, settingsRow, { engine, model, effort, defaultLaunchMode, groups });
    }
    managed.innerHTML = renderFleetManagedSettings(project);
    document.getElementById('settingsEngine').value = project.engine ? project.engine.id : '';
  }
  if (fleetSettingsState !== st) return;
  paintFleetSettings();
  refreshFleetBulkPickers();
}

/**
 * Read the bulk seat form and the checked members (#3463), and apply it. One
 * that changes a seat's folder trust first shows which seats change and waits
 * for the confirmation.
 * @returns {Promise<void>}
 */
async function applyFleetBulkConfig() {
  const st = fleetSettingsState;
  if (!st || st.error || st.saving || _fleetApplyWaits(st)) return;
  const form = _readFleetForm();
  const { memberIds } = form;
  const config = readFleetBulkForm();
  if (!memberIds.length) { st.status = 'Select at least one seat to configure.'; paintFleetSettings(); return; }
  if (!Object.keys(config).length) { st.status = 'Fill in at least one field to apply.'; paintFleetSettings(); return; }
  if (config.acceptFolderTrust !== undefined) {
    // A seat whose value is not known here counts as one that changes.
    const known = (id) => state.projects.find((x) => x.id === id && !x.settingsUnread) || {};
    const changes = st.members.filter((m) => memberIds.includes(m.id)
      && known(m.id).acceptFolderTrust !== config.acceptFolderTrust)
      .map((m) => m.name || `Project ${m.id}`);
    if (changes.length) {
      st.trustConfirm = { config, memberIds, changes, form };
      st.status = null;
      paintFleetSettings();
      const confirm = document.querySelector('#fleetTrustConfirm [data-action="fleet-trust-confirm"]');
      if (confirm) confirm.focus();
      return;
    }
  }
  await sendFleetBulkConfig(config, memberIds);
}

/**
 * Answer the confirmation a bulk apply waits for: send it, or put the filled
 * form back.
 * @param {boolean} yes
 * @returns {Promise<void>}
 */
async function answerFleetConfirm(yes) {
  const st = fleetSettingsState;
  const pending = st && (st.trustConfirm || st.hiddenConfirm);
  if (!pending) return;
  st.trustConfirm = null;
  st.hiddenConfirm = null;
  if (yes) { await sendFleetBulkConfig(pending.config, pending.memberIds, (pending.seats || []).map((s) => s.projectId)); return; }
  st.status = 'Nothing was changed.';
  paintFleetSettings();
  _restoreFleetForm(pending.form);
  const apply = document.querySelector('#fleetSettingsBody [data-action="fleet-bulk-apply"]');
  if (apply) apply.focus();
}

/**
 * Send one bulk apply and say what became of it. The server validates every
 * seat first and applies none if any is refused; a partial apply (207) names
 * each seat that did not take it, and a seat's warnings are shown beside it.
 * When all that is missing is the operator's yes to seats that launch without
 * showing a warning, it is asked for here.
 * @param {object} config
 * @param {number[]} memberIds
 * @param {number[]} [confirmed] - The seats that yes was given for.
 * @returns {Promise<void>}
 */
async function sendFleetBulkConfig(config, memberIds, confirmed) {
  const st = fleetSettingsState;
  const form = _readFleetForm();
  st.saving = true;
  st.status = 'Applying…';
  paintFleetSettings();
  const res = await fleetGovernanceWrite(`/api/v6/fleets/${encodeURIComponent(st.groupId)}/bulk-config`, 'POST',
    Object.assign({ config, memberIds }, confirmed && confirmed.length ? { confirmBypassHidden: confirmed } : {}));
  if (fleetSettingsState !== st) return;
  st.saving = false;
  const refused = !res && api.lastErrorCode === 'BULK_CONFIG_REJECTED' && api.lastBody && Array.isArray(api.lastBody.failures) ? api.lastBody.failures : [];
  const final = refused.filter((f) => !f.needsConfirm);
  if (refused.length && !final.length) {
    st.hiddenConfirm = { config, memberIds, seats: refused, form };
    st.status = null;
    paintFleetSettings();
    const confirm = document.querySelector('#fleetHiddenConfirm [data-action="fleet-hidden-confirm"]');
    if (confirm) confirm.focus();
    return;
  }
  if (!res) {
    st.status = `Not applied: ${final.map((f) => `${f.name || f.projectId}: ${f.error}`).join('; ') || api.lastError || 'the request failed'}`;
  } else if (res.ok === false && Array.isArray(res.results)) {
    const failed = res.results.filter((r) => !r.ok);
    st.status = `Applied to ${res.results.length - failed.length} of ${res.results.length} seats. Not applied: ${failed.map((r) => `${r.name || r.projectId} (${(r.errors || []).join('; ')})`).join(', ')}.`;
  } else {
    st.status = `Applied to ${memberIds.length} seat${memberIds.length === 1 ? '' : 's'}.`;
  }
  const noted = res && Array.isArray(res.results) ? res.results.filter((r) => r.ok && Array.isArray(r.warnings) && r.warnings.length) : [];
  if (noted.length) st.status += ` Note: ${noted.map((r) => `${r.name || r.projectId}: ${r.warnings.join(' ')}`).join(' ')}`;
  paintFleetSettings(res && res.ok !== false ? 'bulk' : undefined);
  await reloadFleetSeats(st);
}

/**
 * Delegated clicks inside the Fleet Settings panel (#3463).
 * @param {Event} e
 * @returns {void}
 */
function handleFleetSettingsEvent(e) {
  const target = e.target.closest('[data-action]');
  if (!target || target.disabled) return;
  const action = target.getAttribute('data-action');
  const st = fleetSettingsState;
  if (action === 'fleet-close') closeFleetSettings();
  else if (action === 'fleet-save') saveFleetSettings();
  else if (action === 'fleet-bulk-apply') applyFleetBulkConfig();
  else if (action === 'fleet-trust-confirm' || action === 'fleet-hidden-confirm') answerFleetConfirm(true);
  else if (action === 'fleet-trust-cancel' || action === 'fleet-hidden-cancel') answerFleetConfirm(false);
  else if (action === 'fleet-toggle-archived' && st) {
    st.archivedShown = !st.archivedShown;
    paintFleetSettings();
  }
  else if (action === 'fleet-add-rule' && st && !st.error) {
    const input = document.getElementById('fleetRuleInput');
    const text = input ? input.value.trim() : '';
    if (!text) return;
    st.rules.push(text);
    st.status = 'Rule added; Save Fleet Settings to keep it.';
    paintFleetSettings('rule');
  } else if (action === 'fleet-remove-rule' && st && !st.error) {
    st.rules.splice(Number(target.getAttribute('data-index')), 1);
    st.status = 'Rule removed; Save Fleet Settings to keep the change.';
    paintFleetSettings();
  }
}

/**
 * Put unsaved chain picks back after a repaint (#3463): editing the rules
 * list must not silently reset a chain the operator has changed but not yet saved.
 * @param {{primaryDeciderId: (number|null), backupDeciderIds: number[], failoverPolicy: string}} chain
 * @returns {void}
 */
function _restoreFleetChainForm(chain) {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v == null ? '' : String(v); };
  set('fleetPrimaryDecider', chain.primaryDeciderId);
  set('fleetBackup1', chain.backupDeciderIds[0]);
  set('fleetBackup2', chain.backupDeciderIds[1]);
  set('fleetFailoverPolicy', chain.failoverPolicy);
}

/**
 * Delegated clicks for the Settings modal's fleet controls (#3463): the
 * "⚙ Fleet Settings" buttons and the Global Rules jump link.
 * @param {Event} e
 * @returns {void}
 */
function handleSettingsFleetEvent(e) {
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const action = target.getAttribute('data-action');
  if (action === 'settings-read-again') {
    openSettings(settingsTarget, { offerLaunch: settingsOfferLaunch });
  } else if (action === 'open-fleet-settings' || action === 'open-fleet-seat') {
    e.preventDefault();
    const groupId = target.getAttribute('data-group-id');
    const project = state.projects.find((p) => p.name === settingsTarget);
    const group = project && Array.isArray(project.groups) ? project.groups.find((g) => String(g.id) === groupId) : null;
    openFleetSettings(groupId, group ? group.name : groupId, action === 'open-fleet-seat' ? project.id : null);
  } else if (action === 'edit-global-rules') {
    e.preventDefault();
    closeSettings();
    if (!state.rulesOpen) toggleRules();
    const editor = document.getElementById('rulesEditor');
    if (editor) editor.focus();
  }
}

/**
 * Build the Project Rules section markup for the Settings modal. The per-kind rule
 * lists are populated asynchronously by loadProjectRules() after the modal opens.
 * @param {object} project - Enriched project (carries id + wrapSections)
 * @returns {string} HTML
 */
function renderProjectRulesSection(project) {
  const enabled = Array.isArray(project.wrapSections) ? project.wrapSections : null;
  const sectionChecks = WRAP_SECTION_NAMES.map((name) => {
    const isNextAction = name === 'Next action';
    const checked = isNextAction || enabled === null || enabled.includes(name);
    return `
      <label class="gs-toggle-label wrap-section-toggle">
        <span>${esc(name)}${isNextAction ? ' <em>(required)</em>' : ''}</span>
        <input type="checkbox" class="wrap-section-check" data-section="${esc(name)}"
               ${checked ? 'checked' : ''} ${isNextAction ? 'disabled' : ''}>
        <span class="toggle-switch"></span>
      </label>`;
  }).join('');

  // Startup rules' reachability is engine-conditional (#1269) and the engine
  // dropdown can change after this section is first rendered, so the warning
  // gets its own stable container and live re-render — `renderStartupRulesWarning`,
  // called here for the initial paint and again from the dropdown's `change`
  // listener, the same split every other engine-conditional control in this
  // modal (silent prime, Medusa wake, …) already uses. A warning baked once
  // into this function's return value would go stale the moment the operator
  // switched engines without reopening the modal.
  const ruleBlocks = PROJECT_RULE_KINDS.map((k) => `
    <div class="project-rules-block" data-kind="${k.kind}">
      <div class="form-label">${esc(k.label)}</div>
      <div class="form-hint">${esc(k.hint)}</div>
      ${k.kind === 'startup' ? '<div id="projStartupRulesWarning"></div>' : ''}
      <div class="session-rules-list" id="projRulesList-${k.kind}" aria-live="polite"></div>
      <div class="session-rules-add">
        <textarea class="rules-editor" id="projRuleInput-${k.kind}" rows="2"
                  placeholder="Add a ${k.kind} rule…" spellcheck="false"></textarea>
        <button class="btn btn-small btn-primary" data-action="add-rule" data-kind="${k.kind}">Add</button>
      </div>
    </div>`).join('');

  return `
    <div class="project-rules-section">
      <div class="gs-section-label" id="settingsRulesHeading">${Array.isArray(project.groups) && project.groups.length ? 'Seat Rules' : 'Project Rules'}</div>
      <div class="form-group">
        <div class="form-label">Wrap summary sections</div>
        <div class="form-hint">Which of the 8 wrap-summary sections this project records. <code>Next action</code> is always kept.</div>
        <div class="wrap-section-grid">${sectionChecks}</div>
      </div>
      <div class="project-rules-grid">${ruleBlocks}</div>
      <div class="form-group">
        <div class="form-label">Rule deliveries</div>
        <div class="form-hint">The last five launches: whether the startup-rule block reached the engine, on which channel, and why not when it did not.</div>
        <div class="session-rules-list" id="projRuleDeliveriesList" aria-live="polite"></div>
      </div>
      <div class="form-group">
        <div class="form-label">Launch readiness</div>
        <div class="form-hint">The last five launches' own evidence, kept separate because the three answer different questions: which <strong>rules channel</strong> the prime used and what became of it, how much of the launch sequence was <strong>served</strong>, and how much the session <strong>acknowledged</strong> and attested.</div>
        <div class="session-rules-list" id="projRecoveryMode" aria-live="polite"></div>
        <div class="session-rules-list" id="projLaunchIsolationLine" aria-live="polite"></div>
        <div class="session-rules-list" id="projLaunchSequencesList" aria-live="polite"></div>
      </div>
      <div class="form-group">
        <div class="form-label">Launch isolation override</div>
        <div class="form-hint">Whether this project's launches start when TangleClaw cannot show them isolated. Only the operator can change it.</div>
        <div class="session-rules-list" id="projIsolationOverride" aria-live="polite" tabindex="-1"></div>
      </div>
      <div id="projRulesPwGroup" class="form-group hidden">
        <label class="form-label" for="projRulesPw">Delete password (required to approve or retire a rule)</label>
        <input type="password" class="form-input" id="projRulesPw" autocomplete="current-password">
      </div>
      <div id="projectRulesStatus" class="rules-status hidden" role="status"></div>
    </div>`;
}

/**
 * Fetch one kind's rules for a project, ready to render: active rules plus
 * pending proposals (#569 — a proposed rule is visible with a "Proposed"
 * badge so the queue isn't silent), minus rejections (a rejected row is the
 * record of a decision, not a rule — rendering it forever would read as
 * clutter, and its whole point is that the wrap won't re-raise it).
 *
 * `null` when the read did not happen (#1054): a failed read is not an empty
 * ruleset, and flattening it to `[]` renders an API outage as a project with
 * no rules — a fact stated about rules nobody fetched.
 * @param {number} projectId - DB project id
 * @param {string} kind - Rule kind
 * @returns {Promise<object[]|null>} The rules, or null when the read failed.
 */
async function fetchProjectRules(projectId, kind) {
  const data = await api(`/api/session-rules?projectId=${encodeURIComponent(projectId)}&kind=${kind}`);
  if (!data) return null;
  return (data.rules || []).filter((r) => r.status !== 'rejected');
}

/**
 * Fetch one kind's rules and render the answer — the list, the true empty
 * state, or the unknown. Every caller that re-reads after a mutation goes
 * through here, so the three-state rendering cannot be bypassed by one of
 * them re-flattening a failed read (#1054).
 * @param {number} projectId - DB project id
 * @param {string} kind - Rule kind
 * @returns {Promise<boolean|null>} `true` when the list rendered from a real
 *   read, `false` when the read failed and the unknown state rendered, `null`
 *   when the modal moved to another project meanwhile and nothing rendered —
 *   three answers, because a retargeted modal is not an outage.
 */
async function refreshProjectRulesList(projectId, kind) {
  const rules = await fetchProjectRules(projectId, kind);
  // The modal may have been closed/reopened on another project while awaiting.
  if (projectRulesTargetId !== projectId) return null;
  if (rules === null) {
    renderProjectRulesUnknown(kind, api.lastError);
    return false;
  }
  renderProjectRulesList(kind, rules);
  return true;
}

/**
 * After a mutation succeeded, re-read its kind's list and, when THAT read
 * fails, say so on the status line — the handler's own "Added"/"Deleted"
 * confirmation is true, but the list under it is now an unknown, and a green
 * status over a list saying "Rules unknown" would read as a contradiction.
 * @param {string} verb - What succeeded, e.g. 'Added'.
 * @param {string} kind - Rule kind
 */
async function refreshAfterProjectRuleMutation(verb, kind) {
  if ((await refreshProjectRulesList(projectRulesTargetId, kind)) === false) {
    _setProjectRulesStatus(`${verb}, but the rules list could not be re-read — close and reopen Settings`, false);
  }
}

/**
 * Render one kind's list as UNKNOWN through the shared helper the Master
 * settings component uses (#948) — one authoring site for the sentence, the
 * alert role and the class pair, so the two copies of this widget cannot drift.
 * @param {string} kind - 'startup' | 'wrap'
 * @param {string|null} why - `api.lastError`, when the transport left one
 */
function renderProjectRulesUnknown(kind, why) {
  const list = document.getElementById(`projRulesList-${kind}`);
  if (!list) return;
  list.innerHTML = window.tcRulesUnknownHtml('Rules',
    window.tcDegradedRead(false, why, 'Close and reopen Settings to retry.'));
}

/**
 * Fetch this project's rules for each kind and render its list, then the
 * rule-delivery ledger (#1164).
 * @param {number} projectId - DB project id
 * @param {string} [projectName] - The same project's name, for the session routes
 */
async function loadProjectRules(projectId, projectName) {
  projectRulesTargetId = projectId;
  projectRulesTargetName = projectName || null;
  // A save's outcome belongs to the sitting it was made in. Opening the modal
  // again must not repeat "saved" for a save nobody just made.
  projectRecoveryModeNotice = null;
  isolationOverrideNotice = null;
  for (const { kind } of PROJECT_RULE_KINDS) {
    if ((await refreshProjectRulesList(projectId, kind)) === null) return;
  }

  await refreshProjectRuleDeliveries(projectId);
  await refreshProjectLaunchSequences(projectId);
  await refreshProjectLaunchIsolationLine(projectId);
  await refreshProjectIsolationOverride(projectId);
}

/**
 * Fetch this project's rule-delivery ledger and render the answer — the rows,
 * the true empty state, or the unknown (#1164). The same three-state shape as
 * `refreshProjectRulesList` (#1054): a `null` from `api()` is a read that did
 * not happen, and a payload without a `deliveries` array is not a ledger —
 * neither is a project that has never launched, so neither renders as one.
 * @param {number} projectId - DB project id
 * @returns {Promise<boolean|null>} `true` when the ledger rendered from a real
 *   read, `false` when the read failed and the unknown state rendered, `null`
 *   when the modal moved to another project meanwhile and nothing rendered.
 */
async function refreshProjectRuleDeliveries(projectId) {
  const data = await api(`/api/session-rules/deliveries?projectId=${encodeURIComponent(projectId)}`);
  // The modal may have been closed/reopened on another project while awaiting.
  if (projectRulesTargetId !== projectId) return null;
  if (!data || !Array.isArray(data.deliveries)) {
    renderProjectRuleDeliveriesUnknown(data ? 'the server answered without a ledger' : api.lastError);
    return false;
  }
  renderProjectRuleDeliveries(data.deliveries);
  return true;
}

/**
 * Render the ledger as UNKNOWN through the same helper the rules lists use
 * (#948), so the alert role, the class pair and the sentence shape match the
 * lists above it.
 * @param {string|null} why - `api.lastError`, or the shape defect, when there is one
 */
function renderProjectRuleDeliveriesUnknown(why) {
  const list = document.getElementById('projRuleDeliveriesList');
  if (!list) return;
  list.innerHTML = window.tcRulesUnknownHtml('Deliveries',
    window.tcDegradedRead(false, why, 'Close and reopen Settings to retry.'));
}

/**
 * Render the ledger's most recent rows, or the empty state when the read
 * succeeded and found nothing — stated as a fact about the ledger, not a
 * claim about the project's launch history, which zero rows cannot prove.
 * @param {object[]} deliveries - Ledger rows, newest first, as the API returns them
 */
function renderProjectRuleDeliveries(deliveries) {
  const list = document.getElementById('projRuleDeliveriesList');
  if (!list) return;
  if (deliveries.length === 0) {
    // Neutral on purpose: zero rows is not proof the project never launched —
    // `_recordRuleDelivery` swallows write failures and non-real launches pass
    // `deliveryBase=null` — so the sentence states what was found, not why.
    list.innerHTML = '<p class="session-rules-empty">No delivery records — no delivery attempt has been recorded for this project.</p>';
    return;
  }
  list.innerHTML = deliveries.slice(0, 5).map((d) => {
    // One owner for the outcome→class map (`tcDeliveryOutcomeClass` in
    // api-helper.js), so a test can drive it over the ledger's whole
    // vocabulary. 'unverified' and 'written' (#1063) are deliberately
    // neither ok nor err: something was put on the channel and nothing
    // confirmed the far side.
    const outcomeClass = tcDeliveryOutcomeClass(d.outcome);
    return `<div class="session-rule-item">
      <div class="session-rule-content">
        <strong>${esc(d.sessionId)}</strong>: <span class="${outcomeClass}">${esc(d.outcome)}</span>
        ${d.skipReason ? `<br><small class="session-rule-meta">Reason: ${esc(d.skipReason)}</small>` : ''}
        <br><small class="session-rule-meta">Channel: ${esc(d.channel)} | Digest: <code>${esc(d.digest ? d.digest.slice(0, 8) : 'none')}</code> | Rules: ${esc(tcRuleLabelList(d.ruleIds))}</small>
      </div>
    </div>`;
  }).join('');
}

/**
 * Fetch this project's recent launch sequences and render their evidence — the
 * rows, the true empty state, or the unknown. The same three-state shape as the
 * rule-delivery ledger above (#1054, #1164): a `null` from `api()` is a read
 * that did not happen, and a payload without a `sequences` array is not an
 * answer, so neither renders as "no launches".
 * @param {number} projectId - DB project id
 * @returns {Promise<boolean|null>} `true` when rows rendered from a real read,
 *   `false` when the read failed, `null` when the modal moved on meanwhile.
 */
async function refreshProjectLaunchSequences(projectId) {
  const data = await api(`/api/launch-sequences?projectId=${encodeURIComponent(projectId)}`);
  if (projectRulesTargetId !== projectId) return null;
  const list = document.getElementById('projLaunchSequencesList');
  if (!list) return null;
  const modeBox = document.getElementById('projRecoveryMode');
  if (!data || !Array.isArray(data.sequences)) {
    list.innerHTML = window.tcRulesUnknownHtml('Launch readiness',
      window.tcDegradedRead(false, data ? 'the server answered without a list' : api.lastError,
        'Close and reopen Settings to retry.'));
    // The mode travels on the same read. One that failed says nothing about it,
    // and a readout left over from an earlier read would state a mode nobody
    // just reported. What a save was told is kept: it is not from this read.
    if (modeBox) modeBox.innerHTML = projectRecoveryNoticeHtml(projectId);
    return false;
  }
  // Whether this install has a login decides one control: a session's
  // reconciliation is not served where there is none, so the panel says that
  // instead of offering a button the server will refuse. `openInstallToken` is
  // the server's own word that the gate is open. A read that failed leaves the
  // answer unknown, and unknown renders the button: the server still decides.
  const me = await api('/api/auth/me');
  if (projectRulesTargetId !== projectId) return null;
  renderProjectLaunchSequences(data.sequences, {
    noLogin: Boolean(me && me.openInstallToken),
    projectRecoveryMode: data.projectRecoveryMode
  });
  if (modeBox) {
    const offer = recoveryModeChoiceOffer(me);
    modeBox.innerHTML = projectRecoveryNoticeHtml(projectId)
      + projectRecoveryReadoutHtml(data, offer) + projectRecoveryControlHtml(data, offer);
    wireProjectRecoveryMode(modeBox);
  }
  // Wired here rather than inside the renderer, so the renderer stays a pure
  // markup function: this cycle is what owns fetch → render → wire, and a
  // renderer that also attached listeners could not be rendered anywhere that
  // is not a live document.
  wireLaunchRecoveryClears(list);
  wireLaunchReconciliationReads(list);
  wireStartupFires(list);
  return true;
}

/**
 * The two recovery modes, as the panel names them and says who clears a
 * recovery under each. The keys are the values `launchSequence.recoveryMode`
 * takes on the wire.
 */
const RECOVERY_MODE_READOUT = {
  operator: {
    label: 'Operator-cleared',
    clears: 'A launch that needs recovery waits until a person clears it from this panel.'
  },
  advisory: {
    label: 'Advisory',
    clears: 'A session whose launch needs recovery clears it itself, by attesting with a written reconciliation.'
  }
};

/**
 * How the proof behind a recovery-mode decision is worded, one entry per word
 * `PATCH /api/projects/:name` records as `decidedBy`. They are the words a
 * recovery clear is recorded with, and `open-install-unverified` is never
 * worded as a person's here either.
 *
 * A word with no entry is printed as the server's own. That is every decision
 * recorded as "operator", the caller kind that was stored before the proof was
 * kept: such a record cannot say whether a login was in force when it was made.
 */
const RECOVERY_DECISION_PROOF_READOUT = {
  'operator-verified': 'by a signed-in operator',
  'open-install-unverified': 'while TangleClaw\'s login was not in force, by a request with the dashboard\'s '
    + 'shape: nobody was identified'
};

/**
 * What the login gate's state means for the recovery default, for the one
 * source word (`not-armed`) that covers every state but `armed`. A state with
 * no entry is printed as the server's own word.
 */
const RECOVERY_GATE_PHRASES = {
  open: 'This install has no login.',
  fallback: 'TangleClaw\'s login is stood down behind Caddy\'s.',
  'account-required': 'The login is turned on and no account exists yet.',
  locked: 'The login is turned on and no account can sign in.',
  unreadable: 'The server could not read its own configuration, so it could not tell whether the login is in force.'
};

/**
 * Why the project's recovery mode is what it is, one entry per source word
 * `lib/project-config.js#resolveRecoveryMode` returns. `mode` is the only mode
 * that source resolves to: a source arriving with any other is not one this
 * page understands, and is rendered as unknown.
 */
const RECOVERY_SOURCE_READOUT = {
  pinned: {
    mode: 'operator',
    why: () => 'The decision on record pins this project to operator-cleared recovery, whatever its file says.'
  },
  chosen: {
    mode: 'advisory',
    why: () => 'The decision on record chose advisory recovery for this project.'
  },
  inherited: {
    mode: 'advisory',
    why: () => 'Nobody has chosen a mode for this project: its file holds only the value every save writes. '
      + 'Advisory is the default while TangleClaw\'s login is in force.'
  },
  launchSequence: {
    mode: 'advisory',
    why: () => 'Nobody has chosen a mode for this project from here. Its own file asks for advisory, which a '
      + 'file may do only while TangleClaw\'s login is in force.'
  },
  default: {
    mode: 'advisory',
    why: () => 'Nobody has chosen a mode for this project and its file names none. Advisory is the default '
      + 'while TangleClaw\'s login is in force.'
  },
  'not-armed': {
    mode: 'operator',
    why: (gateState) => 'Nobody has chosen a mode for this project, and advisory is the default only while '
      + `TangleClaw's login is in force. ${recoveryGatePhrase(gateState)}`
  },
  invalid: {
    mode: 'operator',
    why: () => 'The project\'s file holds a recovery mode TangleClaw does not recognise, so recovery stays '
      + 'operator-cleared until the file is corrected. Saving a choice from this panel rewrites that value.'
  }
};

/**
 * The login gate's state as a sentence, for the `not-armed` readout.
 *
 * A missing state is said to be missing: the server reports null when it could
 * not ask, which is not the same as any state it could have named.
 * @param {string|null|undefined} gateState - `projectRecoveryGateState` from `GET /api/launch-sequences`
 * @returns {string} A sentence, already escaped
 */
function recoveryGatePhrase(gateState) {
  if (typeof gateState !== 'string' || gateState === '') {
    return 'The server did not say what state its login gate is in.';
  }
  if (Object.prototype.hasOwnProperty.call(RECOVERY_GATE_PHRASES, gateState)) return RECOVERY_GATE_PHRASES[gateState];
  return `The login gate's state is reported as "${esc(gateState)}".`;
}

/**
 * Whether the panel offers the recovery-mode control, from what
 * `GET /api/auth/me` answered.
 *
 * `PATCH /api/projects/:name` takes the mode from the operator alone. While
 * the gate enforces, that is a signed-in session, so a page with none would be
 * refused and is shown the reason in place of the control. Where the gate
 * stands down the page is offered the control: the launch-isolation override
 * reads this answer too, and turning an override off needs no sign-in. Choosing
 * the recovery mode does (#2378); `recoveryModeChoiceOffer` says so.
 *
 * `readback` is whether a signed-in operator is behind this page, which is the
 * one caller the server lets read a session's reconciliation afterwards.
 * `loginInForce` is whether the server is asking anyone to sign in at all: a
 * page that is merely signed out is not an install without a login. Both are
 * null when the page could not ask; the control is offered then, because the
 * server still decides.
 * @param {object|null} me - The answer of `GET /api/auth/me`, or null when the read failed
 * @returns {{offered: boolean, readback: (boolean|null), loginInForce: (boolean|null), why: (string|null)}}
 */
function recoveryModeControlOffer(me) {
  if (!me || typeof me !== 'object') return { offered: true, readback: null, loginInForce: null, why: null };
  if (me.authenticated === true) return { offered: true, readback: true, loginInForce: true, why: null };
  if (me.gateActive === true) {
    return {
      offered: false,
      readback: false,
      loginInForce: true,
      why: 'The recovery mode cannot be chosen from this page right now: it is not signed in, and the server '
        + 'takes this choice only from a signed-in operator. Sign in, then reopen Settings.'
    };
  }
  return { offered: true, readback: false, loginInForce: false, why: null };
}

/**
 * Whether the panel offers the recovery-mode choice: `recoveryModeControlOffer`,
 * except that with no login in force (`open`, `fallback`) the choice is not
 * offered, because the server takes it only from a signed-in operator (#2378).
 * The readback and login fields are unchanged.
 * @param {object|null} me - The answer of `GET /api/auth/me`, or null when the read failed
 * @returns {{offered: boolean, readback: (boolean|null), loginInForce: (boolean|null), why: (string|null)}}
 */
function recoveryModeChoiceOffer(me) {
  const offer = recoveryModeControlOffer(me);
  if (offer.loginInForce !== false) return offer;
  return {
    ...offer,
    offered: false,
    why: 'The recovery mode cannot be chosen from this page: TangleClaw\'s login is not in force, and the server '
      + 'takes this choice only from a signed-in operator. Turn the login on, sign in, then reopen Settings.'
  };
}

/**
 * The project's recovery mode as it stands now, where that answer came from,
 * and the decision on record (#1937).
 *
 * This is the project's setting, which applies from its next launch. Each
 * launch row below carries the mode that launch froze, and the two may differ.
 *
 * Nothing here is inferred. A mode the server did not report is unknown, never
 * the default; a source this page has no sentence for is printed as the
 * server's own word, never as the nearest one it knows.
 * @param {object} now - The project-level fields of `GET /api/launch-sequences`
 * @param {{loginInForce: (boolean|null)}} [offer] - From `recoveryModeControlOffer`
 * @returns {string} Markup, already escaped
 */
function projectRecoveryReadoutHtml(now, offer) {
  const mode = now ? now.projectRecoveryMode : null;
  const source = now ? now.projectRecoverySource : null;
  const lines = [];
  if (mode === null || mode === undefined) {
    lines.push('<strong>Recovery mode: unknown</strong>');
    lines.push('<small class="session-rule-meta rules-status-err">The server reported no recovery mode for this '
      + 'project, so this page does not state one.</small>');
  } else if (!Object.prototype.hasOwnProperty.call(RECOVERY_MODE_READOUT, mode)) {
    lines.push('<strong>Recovery mode: unknown</strong>');
    lines.push(`<small class="session-rule-meta rules-status-err">The server reported the mode as "${esc(mode)}", `
      + 'which this page does not know.</small>');
  } else {
    const known = Object.prototype.hasOwnProperty.call(RECOVERY_SOURCE_READOUT, source)
      ? RECOVERY_SOURCE_READOUT[source] : null;
    lines.push(`<strong>Recovery mode: ${RECOVERY_MODE_READOUT[mode].label}</strong>`);
    lines.push(`<small class="session-rule-meta">${RECOVERY_MODE_READOUT[mode].clears}</small>`);
    if (known && known.mode === mode) {
      lines.push(`<small class="session-rule-meta">${known.why(now.projectRecoveryGateState)}</small>`);
    } else {
      lines.push('<small class="session-rule-meta rules-status-err">Why it is this mode is unknown: the server '
        + `gave the reason as "${esc(source === null || source === undefined ? 'none' : source)}", which this page `
        + 'does not know for this mode.</small>');
    }
  }
  const decision = now ? now.projectRecoveryDecision : null;
  if (decision) {
    const decided = decision.pinnedMode === 'operator'
      ? 'operator-cleared'
      : (decision.pinnedMode === null || decision.pinnedMode === undefined
        ? 'advisory' : `"${esc(decision.pinnedMode)}"`);
    if (Object.prototype.hasOwnProperty.call(RECOVERY_DECISION_PROOF_READOUT, decision.decidedBy)) {
      // The record holds the proof the decision was taken on, so the page says
      // what it was then, whatever the login's state is now.
      lines.push(`<small class="session-rule-meta">Decision on record: ${decided}, made ${esc(decision.decidedAt)} `
        + `${RECOVERY_DECISION_PROOF_READOUT[decision.decidedBy]} (recorded as "${esc(decision.decidedBy)}").</small>`);
    } else {
      // Any other word is the caller KIND the server resolved, and where the
      // login is not in force that kind is granted to any request with the
      // dashboard's shape. Such a record does not say which it was, so the
      // page does not either.
      const unverified = offer && offer.loginInForce === false
        ? ' TangleClaw\'s login is not in force on this install now, and the record does not say whether it was '
          + 'then: without a login, that word means a request with the dashboard\'s shape and identifies nobody.'
        : '';
      lines.push(`<small class="session-rule-meta">Decision on record: ${decided}, made ${esc(decision.decidedAt)}, `
        + `recorded as made by "${esc(decision.decidedBy)}".${unverified}</small>`);
    }
  } else {
    lines.push('<small class="session-rule-meta">No decision is on record for this project.</small>');
  }
  if (now && now.projectRecoveryDiscrepancy) {
    lines.push(`<small class="session-rule-meta rules-status-err">Discrepancy: ${esc(now.projectRecoveryDiscrepancy)}.</small>`);
  }
  return `<div class="session-rule-item"><div class="session-rule-content">${lines.join('<br>')}</div></div>`;
}

/**
 * The control that chooses the project's recovery mode, or the reason there is
 * none (#1937).
 *
 * Two options and no third: the server records `operator` or `advisory`, and
 * has no way to return a project to having no decision. The option the project
 * resolves to now is preselected; where the mode is unknown neither is, so a
 * save is always a choice somebody made.
 *
 * Where the server would refuse this page, the reason is shown in place of the
 * control: a control that cannot work is worse than none.
 * @param {object} now - The project-level fields of `GET /api/launch-sequences`
 * @param {{offered: boolean, readback: (boolean|null), loginInForce: (boolean|null), why: (string|null)}} offer - From `recoveryModeControlOffer`
 * @returns {string} Markup, already escaped
 */
function projectRecoveryControlHtml(now, offer) {
  if (!offer || offer.offered !== true) {
    return '<div class="session-rule-item"><div class="session-rule-content">'
      + `<small class="session-rule-meta">${esc((offer && offer.why) || 'The recovery mode cannot be chosen from this page.')}</small>`
      + '</div></div>';
  }
  const current = now ? now.projectRecoveryMode : null;
  // Advisory rests on someone reading what the session wrote. Whether anyone
  // can is a fact about this install, so the option says which it is here.
  let readback = 'A signed-in operator can read that reconciliation here afterwards.';
  if (offer.readback === true) readback = 'You can read that reconciliation here afterwards.';
  if (offer.readback === false) {
    readback = 'On this install nobody can read that reconciliation back: the server serves it only to a '
      + 'signed-in operator, and TangleClaw\'s login is not in force.';
  }
  const option = (value, text) => '<label style="display:block;margin:4px 0">'
    + `<input type="radio" name="projRecoveryModeChoice" value="${value}"${current === value ? ' checked' : ''}> `
    + `<strong>${RECOVERY_MODE_READOUT[value].label}</strong>`
    + `<br><small class="session-rule-meta">${text}</small></label>`;
  return '<div class="session-rule-item"><div class="session-rule-content">'
    + '<fieldset style="border:0;padding:0;margin:0"><legend class="session-rule-meta">Recovery mode for this project\'s future launches</legend>'
    + option('operator', 'A person clears each recovery from this panel. Until they do, the launch\'s task step '
      + 'is withheld and its session cannot attest.')
    + option('advisory', 'The session reads its task step behind a warning, and must attest with a written '
      + `reconciliation before it continues. TangleClaw does not check what it writes. ${readback}`)
    + '</fieldset>'
    + '<small class="session-rule-meta">A saved choice applies from this project\'s next launch. Launches already '
    + 'started keep the mode they froze.</small>'
    + '<br><button type="button" class="btn btn-sm" data-recovery-mode-save>Save recovery mode</button>'
    + '</div></div>';
}

/**
 * What the last recovery-mode save in this sitting was told, and for which
 * project. Kept beside the readout, and not in the modal's transient status
 * line, because it says when the choice takes effect and what a failure left
 * behind, and that line is gone in three seconds.
 * @type {{projectId: number, text: string, ok: boolean}|null}
 */
let projectRecoveryModeNotice = null;

/**
 * The outcome of the last save, for the project the panel is showing.
 * @param {number} projectId - The project the panel is rendering
 * @returns {string} Markup, or an empty string when there is nothing to say about this project
 */
function projectRecoveryNoticeHtml(projectId) {
  const notice = projectRecoveryModeNotice;
  if (!notice || notice.projectId !== projectId) return '';
  return '<div class="session-rule-item"><div class="session-rule-content">'
    + `<small role="status" class="session-rule-meta${notice.ok ? '' : ' rules-status-err'}">${esc(notice.text)}</small>`
    + '</div></div>';
}

/**
 * What the operator is told after a recovery-mode save, by what the server
 * answered.
 *
 * Each failure is worded for what it left behind, because they leave different
 * things: a refusal and `RECOVERY_DECISION_NOT_SAVED` changed nothing,
 * `RECOVERY_DECISION_SAVED_UPDATE_FAILED` recorded the decision, and a request
 * that got no answer may have done either.
 * @param {string} mode - The mode that was sent
 * @param {object|null} answer - The answer of `PATCH /api/projects/:name`, or null
 * @param {{error: (string|null), code: (string|null)}} failure - `api.lastError` and `api.lastErrorCode`
 * @returns {{text: string, ok: boolean}}
 */
function recoveryModeSaveOutcome(mode, answer, failure) {
  const label = RECOVERY_MODE_READOUT[mode].label.toLowerCase();
  const applies = 'It applies from this project\'s next launch; launches already started keep the mode they froze.';
  if (answer && answer.recoveryMode && answer.recoveryMode.mode === mode) {
    if (answer.recoveryMode.fileWritten === false) {
      return {
        text: `Recovery mode saved: ${label}. ${applies} The project's file could not be updated to match; the `
          + 'saved decision is the one that counts.',
        ok: true
      };
    }
    return { text: `Recovery mode saved: ${label}. ${applies}`, ok: true };
  }
  if (answer) {
    return {
      text: 'The server answered without confirming the recovery mode. The readout shows what is recorded now.',
      ok: false
    };
  }
  const said = failure.error ? ` The server said: ${failure.error}` : '';
  if (failure.code === 'RECOVERY_DECISION_NOT_SAVED') {
    return { text: `The recovery mode was not saved, and nothing changed.${said}`, ok: false };
  }
  if (failure.code === 'RECOVERY_DECISION_SAVED_UPDATE_FAILED') {
    return {
      text: `The recovery mode was saved as ${label} and applies from the next launch, but the update did not `
        + `finish.${said}`,
      ok: false
    };
  }
  if (failure.code === 'UNAUTHENTICATED' || failure.code === 'CSRF_TOKEN_INVALID' || failure.code === 'ACCOUNT_REQUIRED') {
    return {
      text: `The recovery mode was not saved: this page is not signed in. Sign in, reopen Settings and choose again.${said}`,
      ok: false
    };
  }
  if (failure.code === 'OPERATOR_ONLY') {
    return { text: `The recovery mode was not saved: the server did not take this page for the operator.${said}`, ok: false };
  }
  if (failure.code) {
    return { text: `The recovery mode was not saved.${said}`, ok: false };
  }
  return {
    text: 'The save got no answer from the server, so whether it was recorded is not known. The readout shows '
      + `what is recorded now.${failure.error ? ` (${failure.error})` : ''}`,
    ok: false
  };
}

/**
 * Wire the recovery-mode save the panel just rendered (#1937).
 *
 * Re-wired per refresh for the reason `wireLaunchRecoveryClears` states. The
 * request carries `launchSequence.recoveryMode` and nothing else: the route
 * refuses a whole request that names the mode unless the operator sent it, so
 * no other setting rides along to be refused with it. A second click while one
 * is in flight sends nothing.
 *
 * The panel is re-read after every answer, the failures included, so the
 * readout shows what is recorded and not what was asked for.
 * @param {HTMLElement} box - The readout's container element
 * @returns {void}
 */
function wireProjectRecoveryMode(box) {
  for (const btn of box.querySelectorAll('[data-recovery-mode-save]')) {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const projectId = projectRulesTargetId;
      const projectName = projectRulesTargetName;
      if (!projectName) return;
      const chosen = box.querySelector('input[name="projRecoveryModeChoice"]:checked');
      const mode = chosen ? chosen.value : null;
      if (!Object.prototype.hasOwnProperty.call(RECOVERY_MODE_READOUT, mode)) {
        _setProjectRulesStatus('Choose a recovery mode first', false);
        return;
      }
      projectRecoveryModeNotice = null;
      btn.disabled = true;
      const answer = await api(`/api/projects/${encodeURIComponent(projectName)}`, {
        method: 'PATCH',
        // Required: the perimeter refuses an undeclared browser body (#860).
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ launchSequence: { recoveryMode: mode } })
      });
      const outcome = recoveryModeSaveOutcome(mode, answer, { error: api.lastError, code: api.lastErrorCode });
      btn.disabled = false;
      projectRecoveryModeNotice = { projectId, text: outcome.text, ok: outcome.ok };
      if (projectRulesTargetId === projectId) await refreshProjectLaunchSequences(projectId);
    });
  }
}

/**
 * What a launch under a launch-isolation override risks (#2229).
 *
 * The screen's own copy of `ISOLATION_OVERRIDE_RISK` in `lib/sessions.js`,
 * which is what each overridden launch's record carries. The routes that hold
 * the override do not send it, so the switches cannot read it from an answer;
 * `test/launch-isolation-override-ui.test.js` holds the two copies equal.
 * @returns {string} The sentence, not escaped
 */
function isolationOverrideRiskText() {
  return 'This launch can use the engine\'s shared background process, so it may borrow another project\'s TangleClaw identity: '
    + 'its `tc` calls may fail, or act as that other launch. The override does not make it isolated.';
}

/**
 * What the last launch-isolation override change in this sitting was told, and
 * for which switch. Kept beside the switch for the reason
 * `projectRecoveryModeNotice` states: a refusal says what was left unchanged,
 * and the modal's status line is gone in three seconds.
 * @type {{scope: string, projectId: (number|null), text: string, ok: boolean}|null}
 */
let isolationOverrideNotice = null;

/**
 * The bridge step-up panel instance from the Global Settings modal's most
 * recent open (#2884) -- rebuilt fresh every `openGlobalSettings()` call,
 * same as the section's own DOM (`body.innerHTML` replaces it wholesale on
 * every open, so there is never a prior shell to reuse). Not read back
 * outside that function; kept module-scope only so a future control
 * (e.g. a refresh button elsewhere in the modal) has something to call into
 * without re-threading a local through every helper between here and there.
 * @type {{mount: Function, load: Function, approve: Function, deny: Function}|null}
 */
let bridgeStepUpPanel = null;

/**
 * This open's bridge settings panel instance (#2884), same lifecycle and
 * reason as {@link bridgeStepUpPanel} above.
 * @type {{mount: Function, loadReach: Function, loadNotificationPolicy: Function, loadChannels: Function, dismissNarrowingPrompt: Function, setReachBatch: Function, registerChannelFromForm: Function}|null}
 */
let bridgeSettingsPanel = null;

/**
 * The bridge's own admitted notification event kinds (`lib/bridge-notify.js`'s
 * `TEMPLATES` object keys) -- there is no API that enumerates them (the
 * module's own documented reason the dashboard must name the kinds it cares
 * about), so this list is hand-kept against that file. `work-unblocked` and
 * `operator-resolved` are real, independently-toggleable policy kinds even
 * though they alias to another type's storage row (#2141) -- the policy
 * check happens before that aliasing.
 * @type {string[]}
 */
const BRIDGE_NOTIFICATION_EVENT_KINDS = Object.freeze([
  'lane-silent', 'work-blocked', 'work-unblocked', 'operator-needed',
  'operator-resolved', 'decision-waiting', 'fleet-idle', 'gateway-down', 'gateway-recovered'
]);

/**
 * Whether Project Settings was opened to show the project's launch-isolation
 * override, by the pointer on a refused launch. Read once, when the switch
 * next renders.
 */
let isolationOverrideReveal = false;

/**
 * Whether an override reads on in the settings the server answered.
 * @param {object} settings - The answer of `GET /api/launch/isolation-overrides`
 * @param {string} scope - `install` or `project`
 * @param {number|null} projectId - The project, for the `project` scope
 * @returns {boolean}
 */
function isolationOverrideStands(settings, scope, projectId) {
  if (scope === 'install') return settings.install.allowed === true;
  return settings.projects.some((row) => row.projectId === projectId && row.allowed === true);
}

/**
 * One launch-isolation override switch: the install-wide one in Global
 * Settings, or one project's in Project Settings (#2229).
 *
 * The switch shows what the server answered and nothing else. Settings that
 * were not read are said to be unread, never shown as off; a page the server
 * does not take as the operator's is told so and offered no control. Where no
 * login is in force the switch is still offered, because turning an override
 * off works there: turning one on is refused by the server, and the hint says
 * so before the click.
 * @param {object} view
 * @param {string} view.scope - `install` or `project`
 * @param {number|null} view.projectId - The project, for the `project` scope
 * @param {object|null} view.settings - The answer of `GET /api/launch/isolation-overrides`, or null
 * @param {{error: (string|null), code: (string|null)}} [view.failure] - Why the read failed
 * @param {{offered: boolean, loginInForce: (boolean|null)}} [view.offer] - From `recoveryModeControlOffer`
 * @param {{text: string, ok: boolean}|null} [view.notice] - The last change's outcome, for this switch
 * @returns {string} Markup, already escaped
 */
function isolationOverrideHtml(view) {
  const install = view.scope === 'install';
  const item = (inner) => `<div class="session-rule-item"><div class="session-rule-content">${inner}</div></div>`;
  const notice = view.notice
    ? item(`<small role="status" class="session-rule-meta${view.notice.ok ? '' : ' rules-status-err'}">${esc(view.notice.text)}</small>`)
    : '';
  const settings = view.settings;
  if (!settings || !settings.install || !Array.isArray(settings.projects)) {
    const failure = view.failure || {};
    if (failure.code === 'OPERATOR_ONLY') {
      return notice + item('<small class="session-rule-meta">The launch isolation override is the operator\'s to read '
        + 'and to change, and the server did not take this page as the operator\'s dashboard. Nothing is offered here.</small>');
    }
    return notice + item('<small class="session-rule-meta rules-status-err">The launch isolation override could not be '
      + `read${failure.error ? ` (${esc(failure.error)})` : ''}, so this page does not say whether it is on. `
      + 'Close and reopen Settings to retry.</small>');
  }
  const on = isolationOverrideStands(settings, view.scope, view.projectId);
  const own = install ? settings.install : settings.projects.find((row) => row.projectId === view.projectId);
  const id = install ? 'isolationOverrideInstall' : 'isolationOverrideProject';
  const covers = install
    ? 'in every project on this install, and for Admin-PM'
    : 'in this project only';
  const lines = [
    `<small class="session-rule-meta" id="${id}What">TangleClaw refuses to start an engine it cannot show is kept off `
      + 'the engine\'s shared background process. Today that is a Codex whose version it has not measured, or cannot '
      + `read. With this on, such a launch starts anyway, not isolated, ${covers}. No other refusal is set aside.</small>`,
    `<small class="session-rule-meta isolation-override-risk" id="${id}Risk">What each launch under it risks: `
      + `${esc(isolationOverrideRiskText())} The projects it may borrow from have not agreed to that.</small>`
  ];
  if (on && own && own.setAt) {
    lines.push(`<small class="session-rule-meta">Turned on ${esc(own.setAt)}${own.setBy ? `, recorded as by "${esc(own.setBy)}"` : ''}.</small>`);
  }
  if (!install && settings.install.allowed === true) {
    lines.push('<small class="session-rule-meta isolation-override-risk">The install-wide override is on, so this '
      + 'project is already covered by it, whatever this switch says. It is turned off in Global Settings.</small>');
  }
  const offer = view.offer || null;
  if (offer && offer.offered !== true) {
    return notice + item(`<strong>Launch isolation override: ${on ? 'on' : 'off'}</strong><br>${lines.join('<br>')}`
      + '<br><small class="session-rule-meta">It cannot be changed from this page right now: it is not signed in, and '
      + 'the server takes this only from a signed-in operator. Sign in, then reopen Settings.</small>');
  }
  if (offer && offer.loginInForce === false) {
    lines.push('<small class="session-rule-meta">TangleClaw\'s login is not in force on this install. The server turns '
      + 'an override on only for a signed-in operator, so it will refuse to turn this on until a login is in force '
      + 'and you are signed in. Turning it off works without one.</small>');
  }
  const label = install
    ? 'Start launches that cannot be shown isolated, for every project and Admin-PM'
    : 'Start this project\'s launches that cannot be shown isolated';
  return notice + item('<label class="isolation-override-switch">'
    + `<input type="checkbox" role="switch" id="${id}" data-isolation-override="${install ? 'install' : 'project'}" `
    + `aria-describedby="${id}What ${id}Risk"${on ? ' checked' : ''}>`
    + '<span class="toggle-switch" aria-hidden="true"></span>'
    + `<span><strong>${label}</strong> <span class="session-rule-meta">(${on ? 'on' : 'off'})</span></span></label>`
    + lines.join('<br>'));
}

/**
 * What the operator is told after turning a launch-isolation override on or
 * off, by what the server answered (#2229).
 *
 * A write answers the settings as they then stand, so a success is read from
 * them and not from the status. Each refusal is worded for what it left
 * behind: every one of them changed nothing, and a request that got no answer
 * may have done either.
 * @param {{scope: string, projectId: (number|null), on: boolean}} asked - The switch and what it was set to
 * @param {object|null} answer - The answer of the `PUT` or `DELETE`, or null
 * @param {{error: (string|null), code: (string|null)}} failure - `api.lastError` and `api.lastErrorCode`
 * @returns {{text: string, ok: boolean}}
 */
function isolationOverrideOutcome(asked, answer, failure) {
  const which = asked.scope === 'install' ? 'The install-wide launch isolation override' : 'This project\'s launch isolation override';
  if (answer && answer.install && Array.isArray(answer.projects)) {
    if (isolationOverrideStands(answer, asked.scope, asked.projectId) !== asked.on) {
      return { text: `${which} was not changed: the server answered, and its settings still read the other way.`, ok: false };
    }
    return asked.on
      ? { text: `${which} is on. It applies from the next launch that would otherwise be refused.`, ok: true }
      : { text: `${which} is off. A session already started under it keeps running, not isolated, until it is ended.`, ok: true };
  }
  if (answer) {
    return { text: 'The server answered without the override settings. The switch shows what is recorded now.', ok: false };
  }
  const said = failure.error ? ` The server said: ${failure.error}` : '';
  if (failure.code === 'LOGIN_GATE_REQUIRED') {
    return {
      text: `${which} was not turned on, and nothing was changed: the server turns an override on only for a signed-in `
        + 'operator, and this page carries no TangleClaw sign-in. A login must be in force: turn TangleClaw\'s login on, '
        + 'sign in, and turn this on again. Turning an override off needs no sign-in.',
      ok: false
    };
  }
  if (failure.code === 'OPERATOR_ONLY') {
    return { text: `${which} was not changed: the server takes this only from the operator's dashboard.${said}`, ok: false };
  }
  if (failure.code === 'UNAUTHENTICATED' || failure.code === 'CSRF_TOKEN_INVALID' || failure.code === 'ACCOUNT_REQUIRED') {
    return { text: `${which} was not changed: this page is not signed in. Sign in, reopen Settings and try again.${said}`, ok: false };
  }
  if (failure.code) {
    return { text: `${which} was not changed.${said}`, ok: false };
  }
  return {
    text: 'The change got no answer from the server, so whether it was recorded is not known. The switch shows what '
      + `is recorded now.${failure.error ? ` (${failure.error})` : ''}`,
    ok: false
  };
}

/**
 * Read the launch-isolation overrides and render one switch into its box
 * (#2229). Read through the page's `api()`: the routes admit the dashboard by
 * the marker it adds, and a bare `fetch` is refused as not the operator's.
 * @param {HTMLElement|null} box - The switch's container
 * @param {string} scope - `install` or `project`
 * @param {number|null} projectId - The project, for the `project` scope
 * @returns {Promise<boolean|null>} `true` when the switch rendered from a real
 *   read, `false` when the read failed, `null` when the modal moved on meanwhile.
 */
async function refreshIsolationOverride(box, scope, projectId) {
  if (!box) return null;
  const settings = await api('/api/launch/isolation-overrides');
  const failure = { error: api.lastError, code: api.lastErrorCode };
  const me = await api('/api/auth/me');
  if (scope === 'project' && projectRulesTargetId !== projectId) return null;
  const notice = isolationOverrideNotice && isolationOverrideNotice.scope === scope
    && isolationOverrideNotice.projectId === projectId ? isolationOverrideNotice : null;
  box.innerHTML = isolationOverrideHtml({ scope, projectId, settings, failure, offer: recoveryModeControlOffer(me), notice });
  wireIsolationOverride(box, scope, projectId);
  return Boolean(settings);
}

/**
 * What the operator is asked before turning a launch-isolation override on
 * (#2393): which launches it covers, and what each one risks, in the same
 * sentence the switch and every overridden launch's record carry.
 * @param {string} scope - `install` or `project`
 * @param {number|null} projectId - The project, for the `project` scope
 * @returns {string} Plain text for `confirm()`
 */
function isolationOverrideConfirmText(scope, projectId) {
  const project = scope === 'project' ? state.projects.find((p) => p.id === projectId) : null;
  const where = scope === 'install'
    ? 'for every project on this install, and for Admin-PM'
    : `for this project only${project ? ` ("${project.name}")` : ''}`;
  return `Turn on the launch isolation override ${where}?\n\n`
    + 'A launch it covers that TangleClaw cannot show is kept off the engine\'s shared background process will start '
    + `anyway, not isolated. ${isolationOverrideRiskText()} The projects it may borrow from have not agreed to that.`;
}

/**
 * Wire the launch-isolation override switch a box just rendered (#2229).
 *
 * Turning an override on asks first (#2393), and a Cancel puts the switch back
 * and sends nothing. Turning one off asks nothing: it only takes an allowance
 * away. The request names the override by its route and carries no body. The
 * switch is re-read after every answer, the refusals included, so it shows
 * what is recorded and not what was asked for; focus is put back on it,
 * because the re-render replaced the element the keyboard was on. The
 * dashboard's notice is re-read after every answer too, even when Settings has
 * moved on, since the write may have landed whatever the answer said.
 * @param {HTMLElement} box - The switch's container
 * @param {string} scope - `install` or `project`
 * @param {number|null} projectId - The project, for the `project` scope
 * @returns {void}
 */
function wireIsolationOverride(box, scope, projectId) {
  for (const input of box.querySelectorAll('[data-isolation-override]')) {
    input.addEventListener('change', async () => {
      if (input.disabled) return;
      const on = input.checked === true;
      if (on && !confirm(isolationOverrideConfirmText(scope, projectId))) {
        input.checked = false;
        return;
      }
      input.disabled = true;
      const path = scope === 'install'
        ? '/api/launch/isolation-overrides/install'
        : `/api/launch/isolation-overrides/projects/${encodeURIComponent(projectId)}`;
      const answer = await api(path, { method: on ? 'PUT' : 'DELETE' });
      const outcome = isolationOverrideOutcome({ scope, projectId, on }, answer, { error: api.lastError, code: api.lastErrorCode });
      isolationOverrideNotice = { scope, projectId, text: outcome.text, ok: outcome.ok };
      const rendered = await refreshIsolationOverride(box, scope, projectId);
      // After the switch's read, so the notice is read no earlier than the
      // switch beside it and never shows an older state than the switch does.
      if (typeof refreshIsolationOverrideBanner === 'function') await refreshIsolationOverrideBanner();
      if (rendered === null) return;
      const again = box.querySelector('[data-isolation-override]');
      if (again) again.focus();
    });
  }
}

/**
 * Render the project's launch-isolation override switch in Project Settings,
 * and bring it into view when the modal was opened to show it (#2229).
 * @param {number} projectId - DB project id
 * @returns {Promise<void>}
 */
async function refreshProjectIsolationOverride(projectId) {
  const box = document.getElementById('projIsolationOverride');
  if ((await refreshIsolationOverride(box, 'project', projectId)) === null) return;
  if (!isolationOverrideReveal) return;
  isolationOverrideReveal = false;
  const target = box.querySelector('[data-isolation-override]') || box;
  if (typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'center' });
  if (typeof target.focus === 'function') target.focus();
}

/**
 * Open a project's Settings at its launch-isolation override (#2229): where
 * the pointer on a refused launch leads.
 * @param {string} name - The project's name
 * @returns {void}
 */
function openIsolationOverrideSettings(name) {
  // Only for a project Settings will open for: a flag left set by a project
  // the page no longer lists would move the next Settings that is opened.
  isolationOverrideReveal = state.projects.some((p) => p.name === name);
  openSettings(name);
}

/**
 * The Launch readiness line for a session started under a launch-isolation
 * override (#2229).
 *
 * It is about the project's LIVE session only, read from the isolation
 * inventory, which judges running panes: an ended launch has no row there and
 * this line says nothing of it. A session the inventory marks overridden is
 * said to be; one whose pane only looks like an overridden launch's is said to
 * be unproved; every other row says nothing here, so no session is called
 * isolated by this line.
 * @param {object|null} inventory - The answer of `GET /api/launch/isolation`, or null
 * @param {number} projectId - DB project id
 * @param {{live: boolean, error: (string|null)}} read - Whether the project has a running session, and why the read failed
 * @returns {string} Markup, already escaped; empty when there is nothing to say
 */
function launchIsolationOverrideLineHtml(inventory, projectId, read) {
  const item = (inner) => `<div class="session-rule-item isolation-override-line"><div class="session-rule-content">${inner}</div></div>`;
  if (!inventory || !Array.isArray(inventory.sessions)) {
    if (!read || read.live !== true) return '';
    return item('<small class="session-rule-meta rules-status-err">Whether this project\'s running session was started '
      + `under a launch isolation override could not be read${read.error ? ` (${esc(read.error)})` : ''}, so this panel does not say.</small>`);
  }
  const row = inventory.sessions.find((r) => r && r.role === 'project' && r.projectId === projectId);
  if (!row) return '';
  const override = row.override && row.override.launchedUnderOverride === true ? row.override : null;
  if (override) {
    const scope = override.scope === 'install' ? 'the install-wide override' : 'this project\'s override';
    return item(`<strong>${esc(row.sessionId)}</strong>: <span class="isolation-override-risk">running under the operator's launch isolation override</span>`
      + `<br><small class="session-rule-meta">Started although it could not be shown isolated, under ${scope}. `
      + `Engine version read: ${esc(override.versionRead || 'not read')} | refusal set aside: <code>${esc(override.refusal)}</code>`
      + `${override.recordedAt ? ` | recorded ${esc(override.recordedAt)}` : ''}</small>`
      + `<br><small class="session-rule-meta">${esc(isolationOverrideRiskText())}</small>`);
  }
  if (row.overrideUnproved === true) {
    return item(`<strong>${esc(row.sessionId)}</strong>: <span class="isolation-override-risk">override unproved</span>`
      + '<br><small class="session-rule-meta">This session\'s pane runs the command an overridden launch runs, but no '
      + 'record TangleClaw can read shows this pane was started under the operator\'s override. It is not called '
      + `overridden.</small><br><small class="session-rule-meta">${esc(row.reason || '')}</small>`);
  }
  return '';
}

/**
 * Read the isolation inventory and render the override line for this
 * project's running session (#2229).
 * @param {number} projectId - DB project id
 * @returns {Promise<void>}
 */
async function refreshProjectLaunchIsolationLine(projectId) {
  const inventory = await api('/api/launch/isolation');
  const error = api.lastError;
  if (projectRulesTargetId !== projectId) return;
  const box = document.getElementById('projLaunchIsolationLine');
  if (!box) return;
  const project = state.projects.find((p) => p.id === projectId);
  const live = Boolean(project && project.session && project.session.active);
  box.innerHTML = launchIsolationOverrideLineHtml(inventory, projectId, { live, error });
}

/**
 * How one fire row is named to the operator: its outcome, who asked, the typed
 * reason when there is one (#1825 B3), and the dispatch note when the fire was
 * sent despite something (#2186).
 *
 * `denied` is shown, and shown as a denial: the whole reason the row exists is
 * that a project tried to fire here and may not, and hiding it would make the
 * refusal invisible everywhere but the table. The actor is named by kind — the
 * operator, this launch's own bootstrap, or a project by id — never by a
 * credential.
 * @param {object} f - A fire from `GET /api/launch-sequences` `startupControl.fires`
 * @returns {string} A phrase, already escaped
 */
function startupFireLabel(f) {
  const who = f.callerKind === 'launch'
    ? 'automatic at launch'
    : (f.callerKind === 'operator' ? 'the operator' : `project ${esc(f.callerProjectId == null ? '?' : f.callerProjectId)}`);
  const when = esc(f.settledAt || f.acceptedAt || f.createdAt || '');
  const reason = f.reasonCode ? ` — <code>${esc(f.reasonCode)}</code>${f.reason ? `: ${esc(f.reason)}` : ''}` : '';
  // What the fire was sent despite (#2186). Shown whatever the outcome became:
  // it is a fact about the send, and a later failure does not make it untrue.
  const note = f.dispatchNote ? ` — note: ${esc(f.dispatchNote)}` : '';
  return `<code>${esc(f.outcome)}</code> (${who}, revision ${esc(f.promptRevision)}${when ? `, ${when}` : ''})${reason}${note}`;
}

/**
 * The startupControl lines for one launch: which path put its context in front
 * of the engine, the channel's state, every fire, and the Fire button when the
 * server says this row can be fired at (#1825 B3).
 *
 * Rendered only when the row carries a `startupControl` block, which the server
 * sends to the operator alone — a bound session never sees who was denied. The
 * button appears for exactly one state, `fireable`, which the server computes
 * (the operator, an active session, an open channel); the route re-checks all
 * of it on the click, so this is not the guard, it is what lets the guard be
 * asked about the row the operator was looking at.
 * @param {object} s - A sequence row from `GET /api/launch-sequences`
 * @returns {string} Markup, or an empty string when the row carries no block
 */
function launchStartupControlHtml(s) {
  // The SELECTION the launch froze, not the outcome: whether the prompt was
  // fired, blocked or never recorded is what the fire rows beneath say.
  const path = s.startupDelivery === 'native'
    ? 'native: TangleClaw types nothing into this pane; the first turn is a fire through the engine\'s channel (see the fire rows)'
    : 'legacy: the prime is pasted, or the session is asked by keystroke to read its context';
  let out = `<br><small class="session-rule-meta">Startup: ${path}</small>`;
  const sc = s.startupControl;
  if (!sc) return out;
  const ch = sc.channel;
  const channel = ch
    ? `${esc(ch.state)} (${esc(ch.adapter)})${ch.closeReason ? `: ${esc(ch.closeReason)}` : ''}${ch.teardown && ch.state === 'closed' ? ` — teardown ${esc(ch.teardown)}` : ''}`
    : 'none — the launch opened no native channel';
  out += `<br><small class="session-rule-meta">Channel: ${channel}</small>`;
  const fires = Array.isArray(sc.fires) ? sc.fires : [];
  if (fires.length === 0) {
    out += '<br><small class="session-rule-meta">Fires: none recorded for this launch</small>';
  } else {
    out += fires.map((f) => `<br><small class="session-rule-meta${f.outcome === 'denied' ? ' rules-status-err' : ''}">Fire: ${startupFireLabel(f)}</small>`).join('');
  }
  if (sc.fireable === true) {
    out += `<br><button type="button" class="btn btn-sm" data-startup-fire="${esc(s.sequenceId)}" data-session-id="${esc(s.sessionId)}">`
      + 'Fire startup prompt</button>';
  }
  return out;
}

/**
 * Wire every Fire button the panel just rendered (#1825 B3).
 *
 * Re-wired per refresh for the reason `wireLaunchRecoveryClears` states. The
 * click reads the CURRENT prompt revision first and sends it as
 * `expectedRevision`, so a prompt saved since the panel rendered is refused
 * (`STALE_STARTUP_PROMPT`) rather than fired unread; the key is fresh per
 * click, because each click is a new attempt. The answer — the fire row's
 * outcome and typed reason, or the refusal — is shown, and the panel re-reads
 * either way so the row shows what is true now.
 * @param {HTMLElement} list - The panel's container element
 * @returns {void}
 */
function wireStartupFires(list) {
  for (const btn of list.querySelectorAll('[data-startup-fire]')) {
    btn.addEventListener('click', async () => {
      const projectId = projectRulesTargetId;
      const projectName = projectRulesTargetName;
      if (!projectName) return;
      btn.disabled = true;
      const prompt = await api('/api/startup-prompt');
      if (!prompt || !Number.isInteger(prompt.revision)) {
        btn.disabled = false;
        _setProjectRulesStatus(api.lastError || 'The startup prompt could not be read, so nothing was fired', false);
        return;
      }
      const headers = await tcOperatorProofHeaders(api);
      const key = `panel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const answer = await api(
        `/api/sessions/${encodeURIComponent(projectName)}/startup-prompt/fire`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            sessionId: Number(btn.dataset.sessionId),
            sequenceId: Number(btn.dataset.startupFire),
            expectedRevision: prompt.revision,
            idempotencyKey: key
          })
        }
      );
      if (answer && answer.fire) {
        const f = answer.fire;
        _setProjectRulesStatus(`Startup prompt fire: ${f.outcome}${f.reasonCode ? ` (${f.reasonCode})` : ''}`, f.outcome === 'accepted' || f.outcome === 'applied');
      } else {
        btn.disabled = false;
        _setProjectRulesStatus(api.lastError || 'The startup prompt could not be fired', false);
      }
      if (projectRulesTargetId === projectId) await refreshProjectLaunchSequences(projectId);
    });
  }
}

/**
 * How one clearance is named to the operator.
 *
 * `open-install-unverified` is never worded as an operator's. The three are kept
 * apart everywhere else in this car precisely so this line can tell the truth:
 * an install with no login proved that the click came from its own dashboard and
 * nothing more, and an operator reading a recovery log has to be able to see
 * which of their clears actually identified anybody.
 * @param {object} s - A sequence row from `GET /api/launch-sequences`
 * @returns {string} A phrase, already escaped
 */
function launchClearanceLabel(s) {
  if (s.recoveryClearance === 'operator-verified') {
    return `cleared by ${esc(s.recoveryClearedBy || 'an operator')}`;
  }
  if (s.recoveryClearance === 'open-install-unverified') {
    return 'cleared from the dashboard of an install with no login — nobody was identified';
  }
  if (s.recoveryClearance === 'agent-reconciled') {
    return 'cleared by the session\'s written reconciliation (advisory mode)';
  }
  return 'cleared';
}

/**
 * The recovery line for one launch, and the operator's control when it is theirs.
 *
 * The button appears for exactly two states, and both withhold it the same way
 * once the session has ended: a recovery still `required` on a launch in
 * `operator` mode, and a `not-applicable` launch whose handoff was damaged
 * anyway (#1623). An `advisory` launch clears its own by reconciling, so
 * offering a button there would offer a decision the route refuses
 * (`RECOVERY_MODE_ADVISORY`) — a control that cannot work is worse than none.
 * A launch whose session has ended is refused the same way (`SESSION_ENDED`),
 * so its row says that in place of the button, in EITHER state (#1633 R3: the
 * not-applicable branch used to check applicability before the ended-session
 * check ran, so it offered a Clear the route would refuse). Only the server's
 * explicit `sessionActive: false` removes the button: a row from a server that
 * reports no such field keeps it, and the route still decides.
 *
 * The mode named is the one this launch froze. The project's setting may have
 * changed since, and a changed setting does not reach back into a launch, so
 * when the two differ the row says which one the next launch will use.
 * @param {object} s - A sequence row from `GET /api/launch-sequences`
 * @param {string|null} [projectMode] - The project's recovery mode now, when the server reported one
 * @returns {string} Markup, or an empty string when there is nothing to say
 */
function launchRecoveryHtml(s, projectMode) {
  // A `not-applicable` launch's `recovery` is always `'none'` (#1623) — it has
  // no step to withhold — so `preflightRequiresRecovery` (read from the
  // measured predicate, not the verdict word) is the only sign its handoff
  // was damaged anyway. Without this carve-out the row would say nothing and
  // offer no Clear, which is exactly the early-return this function used to
  // take for every `'none'` row.
  const notApplicableDamagedHandoff = s.applicability === 'not-applicable' && s.recovery === 'none' && !!s.preflightRequiresRecovery;
  if (!s.recovery || (s.recovery === 'none' && !notApplicableDamagedHandoff)) return '';
  const verdict = s.preflightVerdict ? `<code>${esc(s.preflightVerdict)}</code>` : 'an unrecorded verdict';
  // The verdict WORD alone asks you to clear a launch without saying what
  // happened to it. The cause, and where to go looking for it. The two are not
  // equally strong claims: a witnessed failure names an error in this machine's
  // server log, while a missing result says only that none is available — which
  // does not establish that none was produced.
  const cause = s.preflightReason ? ` ${esc(s.preflightReason)}.` : '';
  const whereToLook = s.preflightEvaluationFailed
    ? ' The evaluation was attempted and failed — this machine\'s server log names the error.'
    : (s.preflightEvaluationMissing
      ? ' No usable evaluation result was available for this launch. That is not proof none ran, '
        + 'so the server log may still say something.'
      : '');
  if (s.recovery === 'cleared') {
    return `<br><small class="session-rule-meta">Recovery: ${verdict} — ${launchClearanceLabel(s)}`
      + `${s.recoveryClearedAt ? ` at ${esc(s.recoveryClearedAt)}` : ''}</small>`;
  }
  if (notApplicableDamagedHandoff && s.sessionActive === false) {
    return `<br><small class="session-rule-meta rules-status-err">Handoff warning: ${verdict}.${cause}${whereToLook} `
      + `This launch has no task step to withhold${s.notApplicableReason ? ` (${esc(s.notApplicableReason)})` : ''}, `
      + 'but the handoff its preflight read was damaged. Its session has ended, so there is nothing here to clear: '
      + 'a new session of this project has a launch of its own.</small>';
  }
  if (notApplicableDamagedHandoff) {
    return `<br><small class="session-rule-meta rules-status-err">Handoff warning: ${verdict}.${cause}${whereToLook} `
      + `This launch has no task step to withhold${s.notApplicableReason ? ` (${esc(s.notApplicableReason)})` : ''}, `
      + 'but the handoff its preflight read was damaged. Clear it to dismiss this warning.</small>'
      + `<br><button type="button" class="btn btn-sm" data-launch-recovery-clear="${esc(s.sequenceId)}" `
      + `data-session-id="${esc(s.sessionId)}" data-recovery-revision="${esc(s.recoveryRevision)}">`
      + 'Clear recovery</button>';
  }
  if (s.recoveryMode === 'advisory') {
    const next = projectMode === 'operator'
      ? ' The project is operator-cleared now; its next launch will use that.'
      : '';
    return `<br><small class="session-rule-meta rules-status-err">Recovery required: ${verdict}.${cause}${whereToLook} `
      + 'This launch froze advisory mode, so the session clears it by attesting with a written '
      + `reconciliation — there is nothing here for you to clear.${next}</small>`;
  }
  if (s.sessionActive === false) {
    return `<br><small class="session-rule-meta rules-status-err">Recovery required: ${verdict}.${cause}${whereToLook} `
      + 'This launch froze operator-cleared mode and was never cleared. Its session has ended, so there is '
      + 'nothing here to clear: a new session of this project has a launch of its own.</small>';
  }
  const next = projectMode === 'advisory'
    ? ' The project is advisory now; its next launch will use that, and this one still waits for a clear.'
    : '';
  return `<br><small class="session-rule-meta rules-status-err">Recovery required: ${verdict}.${cause}${whereToLook} `
    + 'This launch froze operator-cleared mode: the task step is withheld and this session cannot attest until '
    + `you clear it.${next}</small>`
    + `<br><button type="button" class="btn btn-sm" data-launch-recovery-clear="${esc(s.sequenceId)}" `
    + `data-session-id="${esc(s.sessionId)}" data-recovery-revision="${esc(s.recoveryRevision)}">`
    + 'Clear recovery</button>';
}

/**
 * How much of a reconciliation is shown before the reader has to open it.
 * Long enough for a short one to be read whole, short enough that one launch's
 * text does not push the other rows off the panel.
 */
const LAUNCH_RECONCILIATION_PREVIEW_CHARS = 400;

/**
 * The control that reads one launch's reconciliation, and the place its answer
 * is rendered (#1937).
 *
 * On every attested row and on no other: a launch that has not attested has no
 * accepted text to read, and the list this panel renders from does not say
 * which attestations carried one — the text and any sign of it stay out of
 * that list, which every caller may read. So the button asks, and the answer
 * says when there is nothing.
 *
 * On an install with no login there is no button, and the row says why: the
 * server refuses the read there, because nothing would establish that the
 * reader is the operator, and a control that cannot work is worse than none.
 * @param {object} s - A sequence row from `GET /api/launch-sequences`
 * @param {boolean} [noLogin] - Whether the server reported this install's login gate as open
 * @returns {string} Markup, or an empty string for a launch that has not attested
 */
function launchReconciliationControlHtml(s, noLogin = false) {
  if (!s.readyAt) return '';
  if (noLogin) {
    return '<br><small class="session-rule-meta">The session\'s reconciliation cannot be read on an install '
      + 'with no login: nothing would establish that the reader is the operator. Turn the login on to read it.</small>';
  }
  return `<br><button type="button" class="btn btn-sm" data-launch-reconciliation="${esc(s.sequenceId)}" `
    + `data-session-id="${esc(s.sessionId)}">Read the session's reconciliation</button>`
    + `<div data-launch-reconciliation-out="${esc(s.sequenceId)}"></div>`;
}

/**
 * One launch's reconciliation, as the operator reads it (#1937).
 *
 * The text is an agent's own account and is rendered as one: the label comes
 * first and says TangleClaw did not check it, every character is escaped, and
 * it sits in a `<pre>` so nothing in it is laid out as part of the panel. The
 * facts around it — which launch and revision, when it was accepted, the
 * digest of the accepted attestation, the verdict it answered and how the
 * recovery was cleared — are the server's and are worded apart from it.
 *
 * Long text shows a preview and keeps the whole of it in a `<details>`, which
 * opens without script.
 * @param {object} r - The answer of `POST /api/sessions/:project/launch/reconciliation`
 * @returns {string} Markup, already escaped
 */
function launchReconciliationHtml(r) {
  const rec = r.recovery || {};
  const verdict = rec.verdict ? `<code>${esc(rec.verdict)}</code>` : 'no verdict recorded';
  const attested = rec.attestedVerdict && rec.attestedVerdict !== rec.verdict
    ? ` (the session attested <code>${esc(rec.attestedVerdict)}</code>)`
    : '';
  // An absent state is not "none": only the server's own word says a launch
  // needed no recovery.
  let recovery = 'no recovery state was reported';
  if (rec.state === 'none') {
    recovery = 'this launch needed no recovery';
  } else if (rec.state === 'cleared') {
    recovery = `${launchClearanceLabel({ recoveryClearance: rec.clearance, recoveryClearedBy: rec.clearedBy })}`
      + `${rec.clearedAt ? ` at ${esc(rec.clearedAt)}` : ''}`;
  } else if (rec.state) {
    recovery = `recovery is ${esc(rec.state)}`;
  }
  const facts = `<small class="session-rule-meta">Launch sequence ${esc(r.sequenceId)}, revision ${esc(r.revision)} | `
    + `accepted ${esc(r.acceptedAt)} | attestation digest <code>${esc(r.readyDigest ? String(r.readyDigest).slice(0, 12) : 'none')}</code>`
    + `<br>Preflight verdict: ${verdict}${attested} | Recovery: ${recovery}</small>`;
  if (typeof r.reconciliation !== 'string' || r.reconciliation === '') {
    return `<div class="launch-reconciliation">${facts}`
      + '<br><small class="session-rule-meta">This attestation carried no reconciliation.</small></div>';
  }
  const label = '<small class="session-rule-meta rules-status-err">Written by the session. TangleClaw did not check it: '
    + 'this is the session\'s own account, not evidence that the account is true.</small>';
  const text = r.reconciliation;
  const pre = (body) => `<pre style="white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0">${esc(body)}</pre>`;
  const shown = text.length > LAUNCH_RECONCILIATION_PREVIEW_CHARS
    ? `${pre(`${text.slice(0, LAUNCH_RECONCILIATION_PREVIEW_CHARS)}…`)}`
      + `<details><summary>Show all ${esc(text.length)} characters</summary>${pre(text)}</details>`
    : pre(text);
  return `<div class="launch-reconciliation">${label}<br>${facts}${shown}</div>`;
}

/**
 * Wire every Read-reconciliation button the panel just rendered (#1937).
 *
 * Re-wired per refresh for the reason `wireLaunchRecoveryClears` states. The
 * text is fetched on the click and never with the list. The request carries no
 * page token: the route serves only a signed-in operator, whose CSRF token
 * `api()` sends itself, and an install with no login is refused whatever it
 * sends. A refusal is shown as the server worded it and the button
 * stays usable; an answer replaces the button's output and leaves the rest of
 * the panel alone, so reading one launch's text does not discard another's.
 * @param {HTMLElement} list - The panel's container element
 * @returns {void}
 */
function wireLaunchReconciliationReads(list) {
  for (const btn of list.querySelectorAll('[data-launch-reconciliation]')) {
    btn.addEventListener('click', async () => {
      const projectId = projectRulesTargetId;
      const projectName = projectRulesTargetName;
      if (!projectName) return;
      btn.disabled = true;
      const answer = await api(
        `/api/sessions/${encodeURIComponent(projectName)}/launch/reconciliation`,
        {
          method: 'POST',
          // Required: the perimeter refuses an undeclared browser body (#860).
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: Number(btn.dataset.sessionId),
            sequenceId: Number(btn.dataset.launchReconciliation)
          })
        }
      );
      btn.disabled = false;
      if (projectRulesTargetId !== projectId) return;
      if (!answer || answer.sequenceId !== Number(btn.dataset.launchReconciliation)) {
        _setProjectRulesStatus(api.lastError || 'The reconciliation could not be read', false);
        return;
      }
      const out = list.querySelector(`[data-launch-reconciliation-out="${btn.dataset.launchReconciliation}"]`);
      if (out) out.innerHTML = launchReconciliationHtml(answer);
    });
  }
}

/**
 * The pointer paste's own outcome line (#1597).
 *
 * Shown only when the server sent one: `pasteOutcome` is non-null exactly for
 * a pull-pointer launch, whose `rulesDelivery` is deliberately a `skipped` row
 * (#1584 — the pointer carries no rule text to claim delivery of). Every other
 * launch has nothing here at all, which is why this renders nothing rather
 * than a "no record" line the way `rulesDelivery` does: absence is the normal
 * case for those, not a fact worth saying on every row.
 * @param {object} s - A sequence row from `GET /api/launch-sequences`
 * @returns {string} Markup, or an empty string when the row carries no outcome
 */
function launchPasteOutcomeHtml(s) {
  if (!s.pasteOutcome) return '';
  const cls = s.pasteOutcome.outcome === 'delivered' ? '' : ' rules-status-err';
  const engine = s.pasteOutcome.engineId ? ` (${esc(s.pasteOutcome.engineId)})` : '';
  const detail = s.pasteOutcome.detail ? `: ${esc(s.pasteOutcome.detail)}` : '';
  return `<br><small class="session-rule-meta${cls}">Pointer paste: ${esc(s.pasteOutcome.outcome)}${engine}${detail}</small>`;
}

/**
 * Render the launch-readiness rows.
 *
 * Every row says all three things, including the ones that are nothing: a
 * session with no hook record and a session whose hook failed look identical if
 * the absent case is left blank, and telling them apart is the whole reason
 * these three records are kept separately (plan §2.5).
 * @param {object[]} sequences - Rows from `GET /api/launch-sequences`, newest first
 * @param {object} [opts]
 * @param {boolean} [opts.noLogin] - Whether the server reported this install's login gate as open
 * @param {string|null} [opts.projectRecoveryMode] - The project's recovery mode now, for a held row to compare with the one its launch froze
 */
function renderProjectLaunchSequences(sequences, opts) {
  // Only the server's explicit word counts as "no login": anything else,
  // including no options at all, renders the control and lets the server decide.
  const noLogin = Boolean(opts && opts.noLogin === true);
  const projectMode = opts ? opts.projectRecoveryMode : null;
  // What each unready-monitor tick verdict means (#1596), mirrored from
  // `lib/launch-unready.js`'s `VERDICT_MEANINGS` — the server has no route
  // that serves this map, so the panel keeps its own copy to label
  // `lastUnreadyVerdict`. Scoped to this function, not module level: a
  // lifted-function test runs this declaration with nothing else from the
  // file in scope.
  const UNREADY_VERDICT_MEANINGS = {
    'within-window': 'the session still has time to attest; nothing is owed yet',
    nudged: 'the window passed and the session was nudged once, in its pane',
    'already-nudged': 'this launch has had its one nudge; the session owns it now',
    'no-project': 'the sequence names a project this install no longer has',
    'unreadable-created-at': 'the sequence has no readable creation time, so no window can be measured',
    'session-gone': 'the session ended between the query and this tick',
    'no-pane': 'the session has no tmux pane to nudge (a web UI session)',
    'native-startup': 'this launch selected its engine\'s native startup channel, so nothing is ever typed into its pane; the operator can Fire from the launch panel',
    'unprofiled-engine': 'the engine has no live-probed pane signature, so nothing may be typed into it safely',
    'pane-capture-failed': 'the pane could not be read this tick; the next tick tries again',
    'pane-busy': 'the pane is working or holds unsent input; the next tick tries again',
    'inject-failed': 'typing the nudge into the pane failed; the next tick tries again',
    'control-held': 'the lane is held or stopped by its control assignment, so nothing is typed into it; the next tick checks again'
  };
  const list = document.getElementById('projLaunchSequencesList');
  if (!list) return;
  if (sequences.length === 0) {
    list.innerHTML = '<p class="session-rules-empty">No launch sequences recorded for this project.</p>';
    return;
  }
  list.innerHTML = sequences.map((s) => {
    const cls = window.tcLaunchReadinessClass(s);
    if (s.applicability === 'not-applicable') {
      // A sequence-less launch still carries whatever preflight ran before
      // applicability was decided (#1623): a damaged handoff must not vanish
      // behind "no launch sequence" just because there is no sequence to show
      // alongside it. `launchRecoveryHtml` already renders nothing when there
      // is no recovery to report, so it is safe to always include here too.
      return `<div class="session-rule-item">
        <div class="session-rule-content">
          <strong>${esc(s.sessionId)}</strong>: <span class="${cls}">no launch sequence</span>
          <br><small class="session-rule-meta">${esc(s.notApplicableReason || 'no reason recorded')}</small>
          ${launchRecoveryHtml(s, projectMode)}
        </div>
      </div>`;
    }
    const served = s.steps.filter((st) => st.servedAt).length;
    const acked = s.steps.filter((st) => st.ackedAt).length;
    const state = s.readyAt
      ? `attested ${esc(s.readyAt)}`
      : (s.unreadyAt ? `not attested — window passed ${esc(s.unreadyAt)}` : 'not attested yet');
    const rules = s.rulesDelivery
      ? `${esc(s.rulesDelivery.outcome)} (${esc(s.rulesDelivery.channel)})${s.rulesDelivery.skipReason ? `: ${esc(s.rulesDelivery.skipReason)}` : ''}`
      : 'no record — nothing recorded a rule delivery for this launch';
    const nudges = s.nudgeCount > 0
      ? `nudged ${esc(s.nudgeCount)}×, last ${esc(s.lastNudgedAt)}`
      : 'not nudged';
    const unreadyVerdict = s.lastUnreadyVerdict
      ? ` | monitor: ${esc(s.lastUnreadyVerdict)} — ${esc(UNREADY_VERDICT_MEANINGS[s.lastUnreadyVerdict] || 'unrecognized verdict')} (${esc(s.lastUnreadyVerdictAt)})`
      : '';
    return `<div class="session-rule-item">
      <div class="session-rule-content">
        <strong>${esc(s.sessionId)}</strong>: <span class="${cls}">${state}</span>
        <br><small class="session-rule-meta">Rules channel: ${rules}</small>
        ${launchPasteOutcomeHtml(s)}
        <br><small class="session-rule-meta">Served: ${esc(served)}/${esc(s.of)} step(s) | Acknowledged: ${esc(acked)}/${esc(s.of)} | ${nudges}${unreadyVerdict}</small>
        <br><small class="session-rule-meta">Launched ${esc(s.createdAt)} | revision ${esc(s.revision)}</small>
        ${launchRecoveryHtml(s, projectMode)}
        ${launchReconciliationControlHtml(s, noLogin)}
        ${launchStartupControlHtml(s)}
      </div>
    </div>`;
  }).join('');
}

/**
 * Wire every Clear-recovery button the panel just rendered.
 *
 * Called by `refreshProjectLaunchSequences` after each render rather than
 * delegated once: the panel replaces its own `innerHTML` on every refresh, so a
 * listener attached to a button goes with it and cannot fire again for a row
 * that no longer exists.
 *
 * Each button carries the launch it was rendered for. The server re-checks that
 * binding and refuses a stale one (`STALE_RECOVERY`); this is not the guard, it
 * is what lets the guard be asked about the launch the operator was looking at.
 * @param {HTMLElement} list - The panel's container element
 * @returns {void}
 */
function wireLaunchRecoveryClears(list) {
  for (const btn of list.querySelectorAll('[data-launch-recovery-clear]')) {
    btn.addEventListener('click', async () => {
      const projectId = projectRulesTargetId;
      const projectName = projectRulesTargetName;
      if (!projectName) return;
      btn.disabled = true;
      const headers = await tcOperatorProofHeaders(api);
      const answer = await api(
        `/api/sessions/${encodeURIComponent(projectName)}/launch/recovery-clear`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            sessionId: Number(btn.dataset.sessionId),
            sequenceId: Number(btn.dataset.launchRecoveryClear),
            recoveryRevision: Number(btn.dataset.recoveryRevision)
          })
        }
      );
      if (answer) {
        _setProjectRulesStatus('Recovery cleared — the session can read its task step and attest', true);
      } else {
        btn.disabled = false;
        _setProjectRulesStatus(api.lastError || 'The recovery could not be cleared', false);
      }
      // Re-read either way. A refusal usually means the launch moved under the
      // click, and the panel must then show what is true now rather than the row
      // the operator was looking at when they pressed it.
      if (projectRulesTargetId === projectId) await refreshProjectLaunchSequences(projectId);
    });
  }
}

/**
 * Render one kind's rule list into its container: the live rules (proposed
 * and active), then the Rules Graveyard for retired ones (#1709). A retired
 * rule is dead, not resting: it is kept for history and can be restored, but
 * it must not sit in the live list looking like a rule someone switched off,
 * because re-enabling it would be a regression rather than a restoration.
 * @param {string} kind - 'startup' | 'wrap'
 * @param {object[]} rules - Rules of this kind for the project (rejections already dropped)
 */
function renderProjectRulesList(kind, rules) {
  const list = document.getElementById(`projRulesList-${kind}`);
  if (!list) return;
  // Remember the text each proposed row shows, exactly as stored, so Approve
  // can name it (#1053). Kept beside the render rather than read back out of
  // the escaped HTML, which is not the stored text.
  for (const rule of rules) {
    if (rule.status === 'proposed') projectRuleShownContent.set(rule.id, rule.content);
  }
  const byId = new Map(rules.map((r) => [r.id, r]));
  const live = rules.filter((r) => r.status !== 'retired');
  const retired = rules.filter((r) => r.status === 'retired');
  // #3558 — a bulk decide bar, shown only once there is something to bulk
  // decide: a single pending proposal already has its own Approve/Reject
  // buttons right on its row. Attempts every currently pending proposal of
  // this kind; a stale one (already superseded, its target gone) reports
  // its own per-item error from the server rather than failing the batch —
  // the same partial-success shape the route itself returns.
  const pendingIds = live.filter((r) => r.status === 'proposed').map((r) => r.id);
  // Inline styling only — public/style.css is outside this car's file scope.
  const bulkBarHtml = pendingIds.length < 2 ? '' : `
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">
        <span>${pendingIds.length} proposals pending —</span>
        <button class="btn btn-small btn-primary" data-action="bulk-approve-rules" aria-label="Approve all ${pendingIds.length} pending proposals" title="Approve all pending proposals">Approve all</button>
        <button class="btn btn-small" data-action="bulk-reject-rules" aria-label="Reject all ${pendingIds.length} pending proposals" title="Reject all pending proposals">Reject all</button>
      </div>`;
  const liveHtml = live.length === 0
    ? '<p class="session-rules-empty">No rules yet.</p>'
    : bulkBarHtml + live.map((rule) => {
      // #569: a proposed rule is in the review queue — it governs nothing yet,
      // so its enabled-toggle is inert and disabled (checking it would read as
      // "this is live"). The decision affordances here are Approve/Reject, NOT
      // Delete: the drawer widget only renders the wrap that just ran, so this
      // list is the durable decision surface — and deleting a proposed row
      // would erase the recorded decision and re-arm re-proposal at the next
      // wrap (the exact zombie the recorded `rejected` state exists to prevent).
      const isProposed = rule.status === 'proposed';
      // #2029: named from the DB id, never from the text, so two proposals can
      // always be told apart — and the controls below say which rule they act on.
      const label = tcRuleLabel(rule.id);
      const badges = [
        rule.createdBy === 'ai' ? '<span class="session-rule-badge" title="AI-authored">AI</span> ' : '',
        isProposed ? '<span class="session-rule-badge session-rule-badge--proposed" title="Proposed by the wrap from a recurring learning — not governing sessions yet. Approve or reject it here, or in the wrap drawer right after the wrap that proposed it.">Proposed</span> ' : ''
      ].join('');
      // #1696: approving a replacement also retires the rule it replaces, so
      // the row says so — approval and retirement are one decision, and the
      // second half must not be invisible. It says so only when it is still
      // true: a target already retired, or gone, will not be retired by this
      // approval, and a row promising otherwise would be exactly the
      // invisible second half the line exists to show.
      const replacesTarget = isProposed && rule.replacesRuleId ? byId.get(rule.replacesRuleId) : null;
      let replaces = '';
      if (isProposed && rule.replacesRuleId) {
        const targetLabel = tcRuleLabel(rule.replacesRuleId);
        const isEdit = rule.replacementOrigin === 'edit' || rule.replacementOrigin === 'restore';
        const what = rule.replacementOrigin === 'restore' ? 'Rollback' : 'Edit';
        let text;
        if (replacesTarget && replacesTarget.status !== 'active' && replacesTarget.supersededBy && replacesTarget.supersededBy !== rule.id) {
          text = `Replaces ${targetLabel} (${esc(tcStripSameIdPrefix(replacesTarget.id, replacesTarget.content).trim())}), already replaced by ${tcRuleLabel(replacesTarget.supersededBy)} — it can no longer be approved`;
        } else if (replacesTarget && replacesTarget.status === 'active') {
          const targetText = esc(tcStripSameIdPrefix(replacesTarget.id, replacesTarget.content).trim());
          text = isEdit ? `${what} of: ${targetText} — approving replaces it` : `Approving retires: ${targetText}`;
        } else if (isEdit) {
          text = replacesTarget
            ? `${what} of ${targetLabel} (now ${esc(replacesTarget.status)}) — it can no longer be approved`
            : `${what} of ${targetLabel}, which no longer exists — it can no longer be approved`;
        } else if (replacesTarget) {
          text = `Replaces ${targetLabel} (already ${esc(replacesTarget.status)}) — approving retires nothing`;
        } else {
          text = `Replaces ${targetLabel}, which no longer exists — approving retires nothing`;
        }
        replaces = ` <span class="session-rule-replaces">${text}</span>`;
      }
      // An edit or rollback of a rule that is gone, or already replaced by a
      // DIFFERENT rule, can never be approved (the server refuses it closed),
      // so offering Approve would only invite a 409 — #1696.
      const supersededElsewhere = Boolean(replacesTarget && replacesTarget.status !== 'active'
        && replacesTarget.supersededBy && replacesTarget.supersededBy !== rule.id);
      const staleEdit = supersededElsewhere || (isProposed && rule.replacesRuleId
        && (rule.replacementOrigin === 'edit' || rule.replacementOrigin === 'restore')
        && !(replacesTarget && replacesTarget.status === 'active'));
      const actions = isProposed
        ? `<span class="session-rule-decide">
             ${staleEdit ? '' : `<button class="btn btn-small btn-primary" data-action="approve-rule" data-rule-id="${rule.id}" aria-label="Approve ${label}" title="Approve ${label}">Approve</button>`}
             <button class="btn btn-small" data-action="reject-rule" data-rule-id="${rule.id}" aria-label="Reject ${label}" title="Reject ${label}">Reject</button>
           </span>`
        : `<span class="session-rule-decide">
             <button class="btn btn-small" data-action="edit-rule" data-rule-id="${rule.id}" aria-label="Edit ${label}" title="Edit ${label}">Edit</button>
             <button class="btn btn-small" data-action="retire-rule" data-rule-id="${rule.id}" aria-label="Retire ${label} — move it to the Rules Graveyard" title="Retire ${label}">Retire</button>
             <button class="btn btn-small btn-danger session-rule-delete" data-action="delete-rule" data-rule-id="${rule.id}" aria-label="Delete ${label}" title="Delete ${label}">&times;</button>
           </span>`;
      // #2325: editing an active rule's text in place takes effect immediately
      // (no approval step) — the plain-text notice sits beside the textarea so
      // it is read before Save is ever clicked, not sprung on click as a popup.
      const isEditing = !isProposed && typeof projectRuleEditing !== 'undefined' && projectRuleEditing.has(rule.id);
      const contentHtml = isEditing
        ? `<span class="session-rule-content session-rule-editing">
             <span class="session-rule-label">${esc(label)}</span>
             <textarea class="rules-editor session-rule-edit-input" id="projRuleEditInput-${rule.id}" data-rule-id="${rule.id}" rows="3">${esc(tcStripSameIdPrefix(rule.id, rule.content).trim())}</textarea>
             <small class="session-rule-meta">Saving takes effect immediately — running sessions pick it up at their next rules read.</small>
           </span>`
        : `<span class="session-rule-content"><span class="session-rule-label">${esc(label)}</span> ${tcRuleMismatchBadge(rule)}${badges}${esc(tcStripSameIdPrefix(rule.id, rule.content).trim())}${replaces}</span>`;
      const rowActions = isEditing
        ? `<span class="session-rule-decide">
             <button class="btn btn-small btn-primary" data-action="save-rule-edit" data-rule-id="${rule.id}" aria-label="Save edit to ${label}" title="Save edit to ${label}">Save</button>
             <button class="btn btn-small" data-action="cancel-rule-edit" data-rule-id="${rule.id}" aria-label="Cancel edit to ${label}" title="Cancel edit to ${label}">Cancel</button>
           </span>`
        : actions;
      return `
      <div class="session-rule-item${rule.enabled ? '' : ' session-rule-disabled'}${isProposed ? ' session-rule-item--proposed' : ''}" data-rule-id="${rule.id}">
        <label class="session-rule-toggle">
          <input type="checkbox" data-action="toggle-rule" data-rule-id="${rule.id}" aria-label="Enable ${label}" ${rule.enabled && !isProposed ? 'checked' : ''} ${isProposed ? 'disabled' : ''}>
        </label>
        ${contentHtml}
        ${rowActions}
      </div>`;
    }).join('');
  list.innerHTML = liveHtml + renderRulesGraveyard(retired, byId);
}

/**
 * The Rules Graveyard for one kind (#1709): retired rules, each with when it
 * was retired, what replaced it where that is known, and Restore. A native
 * disclosure, closed by default, so dead rules stay out of the way without a
 * second surface to manage. Nothing when no rule has been retired.
 * @param {object[]} retired - Retired rules of this kind
 * @param {Map<number, object>} byId - Every fetched rule of this kind, by id
 * @returns {string} HTML
 */
function renderRulesGraveyard(retired, byId) {
  if (retired.length === 0) return '';
  const rows = retired.map((rule) => {
    const label = tcRuleLabel(rule.id);
    const successor = rule.supersededBy ? byId.get(rule.supersededBy) : null;
    const replacedBy = rule.supersededBy
      ? ` <span class="session-rule-replaces">Replaced by: ${tcRuleLabel(rule.supersededBy)}${successor ? ` — ${esc(tcStripSameIdPrefix(successor.id, successor.content).trim())}` : ''}</span>`
      : '';
    const when = rule.retiredAt ? ` <span class="session-rule-retired-at">Retired ${esc(rule.retiredAt)}</span>` : '';
    return `
      <div class="session-rule-item session-rule-item--retired" data-rule-id="${rule.id}">
        <span class="session-rule-content"><span class="session-rule-label">${esc(label)}</span> ${tcRuleMismatchBadge(rule)}${esc(tcStripSameIdPrefix(rule.id, rule.content).trim())}${replacedBy}${when}</span>
        <button class="btn btn-small" data-action="restore-rule" data-rule-id="${rule.id}" aria-label="Restore ${label} — it comes back switched off" title="Restore ${label}">Restore</button>
      </div>`;
  }).join('');
  return `
    <details class="rules-graveyard">
      <summary>Rules Graveyard (${retired.length})</summary>
      <p class="form-hint">Retired rules never reach a session. Restore brings one back switched off, so it governs again only once you turn it on.</p>
      ${rows}
    </details>`;
}

/**
 * Add a rule of the given kind for the open project from its textarea.
 * @param {string} kind - Rule kind
 */
async function addProjectRule(kind) {
  if (projectRulesTargetId == null) return;
  const input = document.getElementById(`projRuleInput-${kind}`);
  const content = input ? input.value.trim() : '';
  if (!content) return;
  const data = await apiMutate('/api/session-rules', 'POST', {
    content, projectId: projectRulesTargetId, kind
  });
  if (data) {
    if (input) input.value = '';
    _setProjectRulesStatus('Added', true);
    await refreshAfterProjectRuleMutation('Added', kind);
  } else {
    _setProjectRulesStatus('Add failed', false);
  }
}

/**
 * Toggle a project rule's enabled state and re-render its kind list.
 * @param {number} id - Rule id
 * @param {boolean} enabled - New state
 * @param {string} kind - Rule kind (for the targeted re-render)
 */
async function toggleProjectRule(id, enabled, kind) {
  const data = await apiMutate(`/api/session-rules/${id}`, 'PUT', { enabled });
  if (!data) { _setProjectRulesStatus(`Update ${tcRuleLabel(id)} failed`, false); return; }
  await refreshAfterProjectRuleMutation(`Updated ${tcRuleLabel(id)}`, kind);
}

/**
 * Delete a project rule and re-render its kind list.
 * @param {number} id - Rule id
 * @param {string} kind - Rule kind
 */
async function deleteProjectRule(id, kind) {
  const data = await apiMutate(`/api/session-rules/${id}`, 'DELETE', {});
  if (!data) { _setProjectRulesStatus(`Delete ${tcRuleLabel(id)} failed`, false); return; }
  _setProjectRulesStatus(`Deleted ${tcRuleLabel(id)}`, true);
  await refreshAfterProjectRuleMutation('Deleted', kind);
}

/**
 * Resolve a proposed rule from the Project Rules list (#569): approve it into
 * a governing rule or reject it. This is the durable decision surface — the
 * wrap drawer's widget only renders the wrap that just ran, so a proposal
 * whose drawer was dismissed is decided here. Approve is password-gated
 * server-side; the hidden password field is revealed on a 403 rather than
 * asked for up-front (with no delete password configured it never appears).
 * Approve names the text the row showed (#1053); if the rule changed since
 * the list rendered, the server refuses and the list is redrawn.
 * A rejected rule leaves the list on re-render — the record lives on in the
 * DB, which is what stops the wrap re-proposing the same learning.
 * @param {number} id - Rule id
 * @param {'active'|'rejected'} status - The operator's decision
 * @param {string} kind - Rule kind (for the targeted re-render)
 */
async function resolveProjectRuleProposal(id, status, kind) {
  const body = { status };
  const pwInput = document.getElementById('projRulesPw');
  if (status === 'active' && pwInput && pwInput.value) body.password = pwInput.value;
  // The server approves only the text this row showed; a change made
  // elsewhere after the list rendered cannot be ratified by this click.
  if (status === 'active') body.expectedContent = projectRuleShownContent.get(id);
  const data = await apiMutate(`/api/session-rules/${id}/status`, 'PUT', body);
  if (!data) {
    const pwGroup = document.getElementById('projRulesPwGroup');
    // #1696: approving a replacement proposal also retires the rule it
    // replaces — these two refusals mean that second half cannot happen.
    if (api.lastErrorCode === 'REPLACEMENT_SUPERSEDED') {
      _setProjectRulesStatus(`${tcRuleLabel(id)} replaces a rule already replaced by `
        + `${tcRuleLabel(api.lastBody && api.lastBody.supersededBy)} — nothing was approved`, false);
      await refreshProjectRulesList(projectRulesTargetId, kind);
    } else if (api.lastErrorCode === 'REPLACEMENT_TARGET_INACTIVE') {
      _setProjectRulesStatus(`The rule ${tcRuleLabel(id)} would change is no longer active, `
        + 'so it can no longer be approved — nothing was approved', false);
      await refreshProjectRulesList(projectRulesTargetId, kind);
    } else if (api.lastErrorCode === 'RULE_CONTENT_CHANGED') {
      // Redraw from the server so the row shows what the rule says now; the
      // next Approve is then a decision about that text.
      _setProjectRulesStatus(`${tcRuleLabel(id)}’s text changed after it was shown, so nothing was approved — `
        + 'the list now shows its current text. Review it, then Approve again', false);
      await refreshProjectRulesList(projectRulesTargetId, kind);
    } else if (api.lastErrorCode === 'FORBIDDEN' && pwGroup) {
      pwGroup.classList.remove('hidden');
      _setProjectRulesStatus(`Approving ${tcRuleLabel(id)} needs the delete password — enter it above and tap Approve again`, false);
      if (pwInput) pwInput.focus();
    } else {
      _setProjectRulesStatus(`${status === 'active' ? 'Approve' : 'Reject'} ${tcRuleLabel(id)} failed`, false);
    }
    return;
  }
  // An approved replacement whose target was already gone retired nothing;
  // say so rather than let the operator assume the old rule left force.
  const skipped = status === 'active' && data.replacementSkipped;
  _setProjectRulesStatus(status === 'active'
    ? (skipped
      ? `Approved ${tcRuleLabel(id)} — it now governs future sessions. Nothing was retired: ${skipped.reason}`
      : `Approved ${tcRuleLabel(id)} — it now governs future sessions`)
    : `Rejected ${tcRuleLabel(id)} — recorded, so it won’t be proposed again`, true);
  await refreshAfterProjectRuleMutation(status === 'active' ? 'Approved' : 'Rejected', kind);
}

/**
 * Retire an active rule (#1709): it stops governing sessions and moves to the
 * Rules Graveyard. Confirmed first, because the rule leaves the main list, and
 * password-gated server-side like approval (retiring takes a governing rule
 * out of force; Architect ruling). The password field is revealed on a 403
 * rather than asked for up-front, exactly as for Approve.
 * @param {number} id - Rule id
 * @param {string} kind - Rule kind (for the targeted re-render)
 */
async function retireProjectRule(id, kind) {
  const label = tcRuleLabel(id);
  if (!confirm(`Retire ${label}? It stops governing sessions and moves to the Rules Graveyard, where it can be restored.`)) return;
  const body = { status: 'retired' };
  const pwInput = document.getElementById('projRulesPw');
  if (pwInput && pwInput.value) body.password = pwInput.value;
  const data = await apiMutate(`/api/session-rules/${id}/status`, 'PUT', body);
  if (!data) {
    const pwGroup = document.getElementById('projRulesPwGroup');
    if (api.lastErrorCode === 'FORBIDDEN' && pwGroup) {
      pwGroup.classList.remove('hidden');
      _setProjectRulesStatus(`Retiring ${label} needs the delete password — enter it above and tap Retire again`, false);
      if (pwInput) pwInput.focus();
      return;
    }
    _setProjectRulesStatus(`Retire ${label} failed${api.lastError ? `: ${api.lastError}` : ''}`, false);
    return;
  }
  _setProjectRulesStatus(`Retired ${label} — moved to the Rules Graveyard`, true);
  await refreshAfterProjectRuleMutation('Retired', kind);
}

/**
 * Restore a retired rule from the Rules Graveyard (#1709). It comes back
 * switched off, and the status line says so: a restore never makes a rule
 * govern on its own.
 * @param {number} id - Rule id
 * @param {string} kind - Rule kind (for the targeted re-render)
 */
async function restoreProjectRule(id, kind) {
  const label = tcRuleLabel(id);
  const data = await apiMutate(`/api/session-rules/${id}/status`, 'PUT', { status: 'active' });
  if (!data) {
    _setProjectRulesStatus(`Restore ${label} failed${api.lastError ? `: ${api.lastError}` : ''}`, false);
    return;
  }
  _setProjectRulesStatus(`Restored ${label}, switched off — turn it on to make it govern again`, true);
  await refreshAfterProjectRuleMutation('Restored', kind);
}

/**
 * Switch a live rule's row into its inline edit textarea (#2325).
 * @param {number} id - Rule id
 * @param {string} kind - Rule kind (for the targeted re-render)
 */
async function editProjectRule(id, kind) {
  projectRuleEditing.add(id);
  await refreshProjectRulesList(projectRulesTargetId, kind);
}

/**
 * Leave edit mode for a rule without saving anything (#2325).
 * @param {number} id - Rule id
 * @param {string} kind - Rule kind (for the targeted re-render)
 */
async function cancelProjectRuleEdit(id, kind) {
  projectRuleEditing.delete(id);
  await refreshProjectRulesList(projectRulesTargetId, kind);
}

/**
 * Save an in-place edit to an active, non-master rule's text (#2325). The
 * server applies it immediately as an already-approved replacement when the
 * caller is the verified Operator — this UI only reaches that door, so there
 * is no separate "proposal filed" branch to handle here, unlike the generic
 * `update()` store API this route also serves. An empty textarea is refused
 * client-side with the same message `content cannot be empty` would give.
 * @param {number} id - Rule id
 * @param {string} kind - Rule kind (for the targeted re-render)
 */
async function saveProjectRuleEdit(id, kind) {
  const label = tcRuleLabel(id);
  const input = document.getElementById(`projRuleEditInput-${id}`);
  const content = input ? input.value.trim() : '';
  if (!content) {
    _setProjectRulesStatus(`${label}’s text cannot be empty — nothing was saved`, false);
    return;
  }
  const data = await apiMutate(`/api/session-rules/${id}`, 'PUT', { content });
  if (!data) {
    _setProjectRulesStatus(`Save ${label} failed${api.lastError ? `: ${api.lastError}` : ''}`, false);
    return;
  }
  projectRuleEditing.delete(id);
  _setProjectRulesStatus(`Saved ${label} — it governs immediately`, true);
  await refreshAfterProjectRuleMutation('Edited', kind);
}

/**
 * Delegated handler for clicks/changes inside the Project Rules section.
 * Attached once to #settingsBody (stable element; innerHTML is swapped per open).
 * @param {Event} e
 */
function handleProjectRulesEvent(e) {
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const action = target.getAttribute('data-action');
  const block = target.closest('.project-rules-block');
  const kind = block ? block.getAttribute('data-kind') : null;
  if (action === 'add-rule' && e.type === 'click') {
    addProjectRule(target.getAttribute('data-kind'));
  } else if (action === 'toggle-rule' && e.type === 'change') {
    toggleProjectRule(Number(target.getAttribute('data-rule-id')), target.checked, kind);
  } else if (action === 'delete-rule' && e.type === 'click') {
    deleteProjectRule(Number(target.getAttribute('data-rule-id')), kind);
  } else if (action === 'approve-rule' && e.type === 'click') {
    resolveProjectRuleProposal(Number(target.getAttribute('data-rule-id')), 'active', kind);
  } else if (action === 'reject-rule' && e.type === 'click') {
    resolveProjectRuleProposal(Number(target.getAttribute('data-rule-id')), 'rejected', kind);
  } else if (action === 'retire-rule' && e.type === 'click') {
    retireProjectRule(Number(target.getAttribute('data-rule-id')), kind);
  } else if (action === 'restore-rule' && e.type === 'click') {
    restoreProjectRule(Number(target.getAttribute('data-rule-id')), kind);
  } else if (action === 'edit-rule' && e.type === 'click') {
    editProjectRule(Number(target.getAttribute('data-rule-id')), kind);
  } else if (action === 'cancel-rule-edit' && e.type === 'click') {
    cancelProjectRuleEdit(Number(target.getAttribute('data-rule-id')), kind);
  } else if (action === 'save-rule-edit' && e.type === 'click') {
    saveProjectRuleEdit(Number(target.getAttribute('data-rule-id')), kind);
  } else if (action === 'bulk-approve-rules' && e.type === 'click') {
    resolveBulkProjectRuleProposals('approve', kind);
  } else if (action === 'bulk-reject-rules' && e.type === 'click') {
    resolveBulkProjectRuleProposals('reject', kind);
  }
}

/**
 * Approve or reject every currently pending proposal of one kind in one
 * call (#3558), via the bulk decide route — the delegated/bulk pathway
 * #2852 built but never wired to anything live until now. Approve is
 * password-gated server-side, exactly like the single-rule door
 * ({@link resolveProjectRuleProposal}); the hidden password field is
 * revealed on a 403 the same way.
 * @param {'approve'|'reject'} decision
 * @param {string} kind - Rule kind (for the targeted re-render)
 */
async function resolveBulkProjectRuleProposals(decision, kind) {
  const list = document.getElementById(`projRulesList-${kind}`);
  const ids = list
    ? [...list.querySelectorAll('[data-action="approve-rule"], [data-action="reject-rule"]')]
      .map((btn) => Number(btn.getAttribute('data-rule-id')))
    : [];
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  // Same #1053 contract as the single-rule door: an approval names the
  // text the row showed (`projectRuleShownContent`), never leaving the
  // server to re-read and compare a rule against its own current content
  // (which would always "match"). Rejection carries no content at all.
  const items = unique.map((id) => (
    decision === 'approve' ? { id, expectedContent: projectRuleShownContent.get(id) } : { id }
  ));
  const body = { decision, items };
  const pwInput = document.getElementById('projRulesPw');
  if (decision === 'approve' && pwInput && pwInput.value) body.password = pwInput.value;
  const data = await apiMutate('/api/session-rules/bulk-decide', 'POST', body);
  if (!data) {
    const pwGroup = document.getElementById('projRulesPwGroup');
    if (api.lastErrorCode === 'FORBIDDEN' && pwGroup) {
      pwGroup.classList.remove('hidden');
      _setProjectRulesStatus(`Approving all pending proposals needs the delete password — enter it above and tap Approve all again`, false);
      if (pwInput) pwInput.focus();
    } else {
      _setProjectRulesStatus(`${decision === 'approve' ? 'Approve all' : 'Reject all'} failed`, false);
    }
    return;
  }
  const decided = decision === 'approve' ? data.approved : data.rejected;
  const n = decided.length;
  const errN = data.errors.length;
  const changedN = data.errors.filter((e) => e.code === 'RULE_CONTENT_CHANGED').length;
  const verb = decision === 'approve' ? 'Approved' : 'Rejected';
  _setProjectRulesStatus(
    errN === 0
      ? `${verb} ${n} proposal${n === 1 ? '' : 's'}`
      : `${verb} ${n} proposal${n === 1 ? '' : 's'}; ${errN} could not be decided` +
        (changedN > 0 ? ` (${changedN} changed since shown — review the refreshed text)` : ' (no longer pending)'),
    errN === 0);
  await refreshAfterProjectRuleMutation(verb, kind);
}

/**
 * Read the wrap-section checkboxes into a wrapSections value for the PATCH body.
 * Returns null when all 8 are checked (the deep default — no override stored),
 * otherwise the array of checked section names (always includes Next action).
 * @returns {string[]|null}
 */
function collectWrapSectionsSelection() {
  const boxes = document.querySelectorAll('.wrap-section-check');
  if (boxes.length === 0) return undefined; // section not rendered → don't touch
  const checked = [];
  for (const box of boxes) {
    if (box.checked) checked.push(box.getAttribute('data-section'));
  }
  return checked.length === WRAP_SECTION_NAMES.length ? null : checked;
}

/**
 * Transient status message in a rules section (shared by the Project Rules
 * and Master settings surfaces).
 * @param {string} elementId - The status element's id
 * @param {string} text
 * @param {boolean} ok
 */
function _setRulesStatus(elementId, text, ok) {
  // One implementation, in api-helper.js: the Master settings modal moved into
  // a component both pages mount, and it needs this same transient line. A
  // second copy here would be two behaviours for one visual affordance.
  window.tcSetRulesStatus(document, elementId, text, ok);
}

/**
 * Transient status message in the Project Rules section.
 * @param {string} text
 * @param {boolean} ok
 */
function _setProjectRulesStatus(text, ok) {
  _setRulesStatus('projectRulesStatus', text, ok);
}

/**
 * @param {boolean} [launchAfter] - Launch the project once the save
 *   succeeds (#1304's "Save & Launch"). Explicit per call, not read from
 *   `settingsOfferLaunch` — that flag only controls whether the button is
 *   shown, so the plain Save button (always wired with `false`) never
 *   launches just because the modal happens to be in draft/setup mode.
 * @returns {Promise<void>}
 */
async function saveSettings(launchAfter = false) {
  if (!settingsTarget) return;
  await doSaveSettings(launchAfter);
}

/**
 * Execute the settings save. Only what differs from the project the form was
 * drawn from is sent (#4300).
 * @param {boolean} [launchAfter] - See `saveSettings`.
 * @returns {Promise<void>}
 */
async function doSaveSettings(launchAfter = false) {
  if (!settingsTarget || !settingsRow) return;
  const newName = document.getElementById('settingsName').value.trim();
  const engineEl = document.getElementById('settingsEngine');
  const body = {
    engine: engineEl.value,
    tags: document.getElementById('settingsTags').value.split(',').map(t => t.trim()).filter(Boolean)
  };
  if (newName && newName !== settingsTarget) {
    body.name = newName;
  }
  // Silent prime (#103) — only present when the toggle was rendered (capability-gated)
  const silentPrimeEl = document.getElementById('settingsSilentPrime');
  if (silentPrimeEl) {
    body.silentPrime = silentPrimeEl.checked;
  }
  // Only `enabled` is sent, and it is sent as a one-key object the server
  // MERGES: `evalAuditMode` holds the scoring tunables too, and posting the
  // whole object back would let a stale modal overwrite a hand-edited cost cap.
  const evalAuditEl = document.getElementById('settingsEvalAudit');
  if (evalAuditEl) {
    body.evalAuditMode = { enabled: evalAuditEl.checked };
  }

  const featureIndexEl = document.getElementById('settingsFeatureIndex');
  if (featureIndexEl) {
    body.featureIndexEnabled = featureIndexEl.checked;
  }
  // Project Map (PIDX #360, #356) — always present
  const projectMapEl = document.getElementById('settingsProjectMap');
  if (projectMapEl) {
    body.projectMapEnabled = projectMapEl.checked;
  }
  // Release mode (#1492) — always present (engine-agnostic). Sent alone: the
  // legacy `versionBumpEnabled` alias stays on the API for other callers, and
  // sending both would have to agree.
  const releaseModeEl = document.getElementById('settingsReleaseMode');
  if (releaseModeEl) {
    body.releaseMode = releaseModeEl.value;
  }
  // Explicit version-file path (#540) — always present (engine-agnostic).
  // Blank clears it back to the built-in probe order.
  const versionFilePathEl = document.getElementById('settingsVersionFilePath');
  if (versionFilePathEl) {
    body.versionFilePath = versionFilePathEl.value.trim();
  }
  // Medusa session-comms auto-enable (MED-2K9P Chunk 02) — always present (engine-agnostic)
  const medusaEl = document.getElementById('settingsMedusa');
  if (medusaEl) {
    body.medusaEnabled = medusaEl.checked;
  }
  // #2168, A85 — always present (engine-agnostic at this layer; the launch
  // path is where the engine-declared-dialog gate actually lives).
  const acceptFolderTrustEl = document.getElementById('settingsAcceptFolderTrust');
  if (acceptFolderTrustEl) {
    body.acceptFolderTrust = acceptFolderTrustEl.checked;
  }
  // #1708 — sent only when the toggle changed, like the launch-mode picker
  // below: a project that never chose keeps "never chose" (null) through saves
  // of unrelated settings, and its wraps keep saying "default", not "project".
  const keepRunningEl = document.getElementById('settingsWrapKeepRunning');
  if (keepRunningEl && keepRunningEl.checked !== (settingsRow.wrapKeepSessionRunning === true)) {
    body.wrapKeepSessionRunning = keepRunningEl.checked;
  }
  // Medusa idle-gated wake opt-in (MED-2K9P v2 T2). The inert branch renders no
  // `#settingsMedusaWake` element, so an engine with no measured idle signature
  // attaches no value and cannot post a stale checkbox — the pattern
  // `renderSilentPrimeToggle` establishes (#1255).
  const medusaWakeEl = document.getElementById('settingsMedusaWake');
  if (medusaWakeEl) {
    body.medusaWake = medusaWakeEl.checked;
  }
  // Sub-agent parallelization authorization (#1257). The inert branch renders
  // no `#settingsSubagentParallelization` element, so an engine that does not
  // declare `supportsSubagentDispatch` attaches no value and cannot post a
  // stale checkbox — the pattern `renderMedusaWakeToggle` establishes.
  const subagentParallelizationEl = document.getElementById('settingsSubagentParallelization');
  if (subagentParallelizationEl) {
    body.subagentParallelizationEnabled = subagentParallelizationEl.checked;
  }
  // Provenance line (#1885) — only the half the operator changed, so an
  // unrelated save never writes it (`tcProvenancePatch`).
  const provenanceEl = document.getElementById('settingsProvenance');
  const provenanceTemplateEl = document.getElementById('settingsProvenanceTemplate');
  if (provenanceEl && provenanceTemplateEl) {
    const storedProvenance = settingsRow.provenanceWatermark || null;
    const provenancePatch = tcProvenancePatch(storedProvenance, provenanceEl.checked, provenanceTemplateEl.value);
    if (provenancePatch) body.provenanceWatermark = provenancePatch;
  }
  // CC-6 (#381): wrap-summary section selection. undefined → not rendered (skip);
  // null → all 8 (clear override); array → the chosen subset.
  const wrapSel = collectWrapSectionsSelection();
  if (wrapSel !== undefined) {
    body.wrapSections = wrapSel;
  }
  // Launch-mode posture — sent when CHANGED from the project's stored values,
  // so an already-confirmed bypass+hidden combination never re-trips the
  // server's eyes-open guard on unrelated saves (tags, toggles, …). The mode is
  // the exception when the engine changes: `tcLaunchModePatch` says why it is
  // always sent then.
  const project2 = settingsRow;
  const launchModeEl = document.getElementById('settingsDefaultLaunchMode');
  const showPickerEl = document.getElementById('settingsShowLaunchPicker');
  const modePatch = project2 ? tcLaunchModePatch(project2, body.engine, launchModeEl ? launchModeEl.value : null) : undefined;
  if (modePatch !== undefined) body.defaultLaunchMode = modePatch;
  if (showPickerEl && project2 && showPickerEl.checked !== (project2.showLaunchModePicker !== false)) {
    body.showLaunchModePicker = showPickerEl.checked;
  }
  // (#2188) Model + effort selection — sent only when the control exists (the
  // picker renders neither for an engine with no `models`/`effort` support)
  // and only when CHANGED from stored, the same "changed, not always-present"
  // rule the launch-mode controls just above follow: an unrelated save must
  // not re-send a selection the server would re-validate for no reason, and
  // must not re-trip its eyes-open guard on an already-confirmed combination.
  const modelEl = document.getElementById('settingsModel');
  if (modelEl) {
    const nextModel = modelEl.value || null;
    if (nextModel !== (project2 ? (project2.model || null) : null)) body.model = nextModel;
  }
  const effortEl = document.getElementById('settingsEffort');
  if (effortEl) {
    const nextEffort = effortEl.value || null;
    if (nextEffort !== (project2 ? (project2.effort || null) : null)) body.effort = nextEffort;
  }
  // #3436: only the Aider settings changed since the modal opened, when the
  // card is showing; an untouched card sends no block. The server merges
  // them into the stored block.
  const aiderPatch = aiderSettingsPatch(settingsAiderBaseline, readAiderSettingsForm());
  if (aiderPatch) body.rules = { extensions: { aider: aiderPatch } };
  // A hidden field, not a picker, holds the engine of a seat whose fleet
  // decides it (#4264): the settings above are judged against it, and it is
  // not sent.
  if (engineEl.type === 'hidden') delete body.engine;
  dropUnchangedSettings(body, settingsRow);
  // Eyes-open guard (client half — the server enforces the same rule): hiding
  // the picker while the effective default mode carries a warning removes the
  // red warning from the launch flow, so route through an explicit confirm.
  // #3329/#3331: a selected (non-null) model shares the same server-side
  // condition now (model + hidden picker + warning), so it is checked here
  // too — model alone, with the picker left visible, needs no confirm at
  // all, and clearing a model (null) never needs one either.
  if (body.defaultLaunchMode !== undefined || body.showLaunchModePicker !== undefined
    || (body.model !== undefined && body.model !== null)) {
    const effMode = body.defaultLaunchMode !== undefined
      ? body.defaultLaunchMode
      : ((project2 && project2.defaultLaunchMode) || 'default');
    const effShow = body.showLaunchModePicker !== undefined
      ? body.showLaunchModePicker
      : (project2 ? project2.showLaunchModePicker !== false : true);
    const guardProfile = tcResolveEngineProfile(state.engines, engineEl.value, project2 ? project2.engine : null);
    const modeConfig = guardProfile && guardProfile.launchModes && guardProfile.launchModes[effMode];
    // `effShow`/`effMode` already fall back to the project's STORED posture
    // when this PATCH doesn't touch those two fields — which is exactly the
    // model-only-change case #3329/#3331 need caught: a stored hidden+warned
    // posture confirmed once before still needs a fresh confirm now that a
    // model is also about to ride along with it.
    if (!effShow && modeConfig && modeConfig.warning) {
      openBypassHiddenModal(body, effMode, modeConfig, settingsTarget, (b) => _submitSettings(b, launchAfter));
      return;
    }
  }

  await _submitSettings(body, launchAfter);
}

/**
 * Take out of a settings save every value the form always reads that is still
 * what the project holds, so that a save changes only what was changed (#4300).
 * @param {object} body - The PATCH body, changed in place.
 * @param {object} row - The project the form was drawn from.
 * @returns {void}
 */
function dropUnchangedSettings(body, row) {
  const sections = Array.isArray(row.wrapSections) ? WRAP_SECTION_NAMES.filter((n) => row.wrapSections.includes(n)) : null;
  const stored = {
    engine: row.engine ? row.engine.id : '',
    tags: row.tags || [],
    silentPrime: row.silentPrime === true,
    featureIndexEnabled: row.featureIndexEnabled === true,
    projectMapEnabled: row.projectMapEnabled === true,
    releaseMode: row.releaseMode || 'operator',
    versionFilePath: row.versionFilePath || '',
    medusaEnabled: row.medusaEnabled === true,
    acceptFolderTrust: row.acceptFolderTrust === true,
    medusaWake: row.medusaWake === true,
    subagentParallelizationEnabled: row.subagentParallelizationEnabled === true,
    wrapSections: sections && sections.length < WRAP_SECTION_NAMES.length ? sections : null
  };
  for (const [key, value] of Object.entries(stored)) {
    if (key in body && JSON.stringify(body[key]) === JSON.stringify(value)) delete body[key];
  }
  const audited = Boolean(row.evalAudit && row.evalAudit.storedEnabled);
  if (body.evalAuditMode && body.evalAuditMode.enabled === audited) delete body.evalAuditMode;
}

/**
 * The settings modal's sticky-footer save-status element, created once and
 * reused — not part of `public/index.html`'s static markup (#3329/#3331 is
 * scoped to `lib/fleet-provisioner.js`/`lib/projects.js`/`public/ui.js`
 * only, never `public/index.html`, which `Car V667-W1-A` also touches in
 * this same train), so it is built here and inserted into `.modal-actions`
 * — right beside the sticky `Save Properties` button, where the operator is
 * actually looking, rather than `#projectRulesStatus` at the bottom of the
 * scrolling `#settingsBody`.
 * @returns {HTMLElement|null} The status element, or null if the modal
 *   markup is not present.
 */
function _settingsSaveStatusEl() {
  let el = document.getElementById('settingsSaveStatus');
  if (el) return el;
  const actions = document.querySelector('#settingsModal .modal-actions');
  if (!actions) return null;
  el = document.createElement('span');
  el.id = 'settingsSaveStatus';
  el.className = 'rules-status hidden';
  el.style.flex = '1';
  el.style.textAlign = 'left';
  el.style.margin = '0';
  actions.insertBefore(el, actions.firstChild);
  return el;
}

/** Hide and clear the settings save-status line — a fresh modal open/close starts clean. */
function _clearSettingsSaveStatus() {
  const el = _settingsSaveStatusEl();
  if (!el) return;
  el.textContent = '';
  el.className = 'rules-status hidden';
}

/**
 * Send the settings PATCH and close the modal — the shared tail of
 * doSaveSettings and the bypass-hidden confirm path. A server rejection
 * (validation, or the eyes-open guard tripping on stale two-tab state) keeps
 * the modal OPEN and surfaces the error, instead of silently closing as if
 * the save succeeded. A form without a change sends nothing and closes.
 * @param {object} body - PATCH body for /api/projects/:name
 * @param {boolean} [launchAfter] - See `saveSettings` (#1304).
 */
async function _submitSettings(body, launchAfter = false) {
  if (!settingsTarget) return;
  // Captured before closeSettings() nulls settingsTarget — body.name wins
  // if this save included a rename, since that's the project's name now.
  const launchName = (body && body.name) || settingsTarget;
  const res = Object.keys(body).length
    ? await apiMutate(`/api/projects/${encodeURIComponent(settingsTarget)}`, 'PATCH', body) : {};
  if (!res) {
    const status = _settingsSaveStatusEl();
    if (status) {
      status.textContent = `Save failed: ${api.lastError || 'server rejected the update'}`;
      status.className = 'rules-status rules-status-err';
      status.classList.remove('hidden');
    }
    return;
  }
  _clearSettingsSaveStatus();
  closeSettings();
  renderSettingsWarnings(res.warnings);
  await loadProjects();
  // #1304: "Save & Launch" from the Create flow's draft/setup step.
  if (launchAfter) await launchProject(launchName);
}

/**
 * This page's name over the shared renderer. The implementation moved to
 * `tcRenderSettingsWarnings` in api-helper.js when the session page needed the
 * same banner (#758); the rationale for the surface — every warning names
 * something the operator must go and do, so it stays until dismissed rather
 * than riding a timer — lives with it there.
 * @param {string[]|undefined} warnings - `warnings` from PATCH /api/projects/:name
 */
function renderSettingsWarnings(warnings) {
  window.tcRenderSettingsWarnings(document, warnings);
}

// ── Bypass-default + hidden-picker confirm (eyes-open guard) ──

/** The settings PATCH body parked while the confirm modal is open. */
let pendingBypassHiddenBody = null;
// What the confirm resends to. Editing a project sends a PATCH; creating one
// sends the create POST. One modal, because the question and the warning the
// operator must read are identical — two would drift.
let pendingBypassHiddenSubmit = null;

/**
 * Open the eyes-open confirm for a hidden picker over a warning-carrying
 * default launch mode.
 * @param {object} body - The body to resend on confirm
 * @param {string} modeKey - The effective default mode key
 * @param {object} modeConfig - The engine's launchModes entry for that key
 * @param {string} subject - The project the posture applies to
 * @param {Function} [onConfirm] - Async sender; defaults to the settings PATCH
 */
function openBypassHiddenModal(body, modeKey, modeConfig, subject, onConfirm) {
  pendingBypassHiddenBody = body;
  pendingBypassHiddenSubmit = onConfirm || _submitSettings;
  document.getElementById('bypassHiddenText').innerHTML =
    `<p>Every launch of <strong>${esc(subject === undefined ? settingsTarget : subject)}</strong> will start directly in <strong>${esc(modeConfig.label || modeKey)}</strong> mode — no picker, and no warning shown at launch.</p>`
    + (modeConfig.warning ? `<p class="launch-mode-warning">${esc(modeConfig.warning)}</p>` : '');
  document.getElementById('bypassHiddenModal').classList.add('open');
}

/** Close the confirm modal without saving. */
function closeBypassHiddenModal() {
  pendingBypassHiddenBody = null;
  pendingBypassHiddenSubmit = null;
  document.getElementById('bypassHiddenModal').classList.remove('open');
}

/** Confirm — resend the parked body with the server guard's confirm flag. */
async function confirmBypassHidden() {
  const body = pendingBypassHiddenBody;
  const submit = pendingBypassHiddenSubmit || _submitSettings;
  if (!body) return;
  pendingBypassHiddenBody = null;
  pendingBypassHiddenSubmit = null;
  document.getElementById('bypassHiddenModal').classList.remove('open');
  body.confirmBypassHidden = true;
  await submit(body);
}

// ── Global Settings Modal ──

/**
 * Render the Your account section: change the signed-in account's password
 * (#1457), and sign out of every device (#1463).
 *
 * Drawn from `/api/auth/me`, so an install with no login says so instead of
 * offering forms that cannot work. The password change needs the current
 * password, which the server verifies; it keeps this browser signed in and ends
 * the account's other sessions, and the hint says so. Recovery codes are not
 * affected, and the hint says that too, because a person rotating a password
 * after a scare will wonder.
 * @returns {Promise<void>}
 */
/**
 * The Global Settings "Engine Settings" panel body for one engine's
 * inventory row (#2747, consuming `GET /api/engines/inventory` /
 * `lib/engine-tabs.js`). Read-only introspection — identity, generated-config
 * carrier, status page, declared capability dispositions, and
 * locally-discovered extensions — in the same ADR 0013 "takes effect or says
 * why not" shape the rest of the settings surfaces use: a declared absence
 * renders its stated reason rather than nothing.
 *
 * @param {object} row - One inventory row (`engineInventoryRow` shape).
 * @returns {string} HTML for the panel body.
 */
function renderEngineInventorySummary(row) {
  if (!row) return '<div class="form-hint">No inventory for this engine.</div>';

  const cf = row.configFormat || {};
  const configHtml = cf.filename
    ? `<div class="form-hint">Writes to <code>${esc(cf.filename)}</code> (${esc(cf.syntax || 'unknown format')}, via ${esc(cf.generator || 'unknown generator')}).</div>`
    : `<div class="form-hint">No generated config for this engine: ${esc(cf.absentReason || 'not declared')}.</div>`;

  const statusHtml = row.statusPage && row.statusPage.url
    ? `<div class="form-hint">Status page: <code>${esc(row.statusPage.url)}</code>${row.statusPage.componentName ? ` (${esc(row.statusPage.componentName)})` : ''}.</div>`
    : '<div class="form-hint">No status page declared for this engine.</div>';

  const caps = row.capabilities || {};
  const capsHtml = `
    <div class="form-hint">Startup prime prompt: ${caps.supportsPrimePrompt ? 'supported' : 'not supported'}.</div>
    <div class="form-hint">Silent prime: ${caps.silentPrimeSupported ? 'supported' : 'not supported'}.</div>`;

  const ext = row.extensions || {};
  let extHtml;
  if (!ext.probed) {
    extHtml = `<div class="form-hint">Installed extensions: not checked — ${esc(ext.reason || 'no known convention for this engine')}.</div>`;
  } else {
    const listOrNone = (label, arr) => `<div class="form-hint">${esc(label)}: ${(arr && arr.length) ? arr.map((x) => esc(x)).join(', ') : 'none found'}.</div>`;
    extHtml = `${listOrNone('Plugins', ext.plugins)}${listOrNone('Skills', ext.skills)}${listOrNone('MCP servers', ext.mcpServers)}`;
  }

  return `
    <div class="form-hint"><strong>${esc(row.name)}</strong> (<code>${esc(row.id)}</code>)${row.pickerHidden ? ' — hidden from the create picker' : ''}.</div>
    ${configHtml}
    ${statusHtml}
    ${capsHtml}
    ${extHtml}`;
}

/**
 * Fetches `GET /api/engines/inventory` once per Global Settings open and
 * wires the engine selector to re-render its summary — delegated to the
 * stable outer container (`#gsEngineSettingsContainer`), the same pattern
 * `renderSilentPrimeToggle`'s container listener uses, because a direct
 * listener on the `<select>` dies the moment a re-render replaces it.
 * Covers every registered engine, `pickerHidden` ones (OpenClaw) included —
 * this is introspection over the inventory endpoint, not the create picker.
 */
async function _loadEngineInventorySection() {
  const container = document.getElementById('gsEngineSettingsContainer');
  if (!container) return;
  const data = await api('/api/engines/inventory');
  if (!data || !Array.isArray(data.engines)) {
    container.innerHTML = `<div class="form-hint">Could not load engine inventory: ${esc(api.lastError || 'unknown error')}</div>`;
    return;
  }
  const rows = data.engines;
  if (rows.length === 0) {
    container.innerHTML = '<div class="form-hint">No registered engines.</div>';
    return;
  }
  const selectedId = rows[0].id;
  container.innerHTML = `
    <div class="form-group">
      <label class="form-label" for="gsEngineInventorySelect">Engine</label>
      <select class="form-select" id="gsEngineInventorySelect">${tcEngineInventoryOptions(rows, selectedId, esc)}</select>
    </div>
    <div id="gsEngineInventoryBody">${renderEngineInventorySummary(rows[0])}</div>
    <div class="form-group" id="gsEngineModelEffortPanel"></div>`;

  // `.onchange`, not `addEventListener`: this container's own innerHTML
  // reset above already gives every open a fresh node under the current
  // single call-site, but assigning the single-slot handler rather than
  // adding one keeps that true if a future caller (a "Refresh" button, say)
  // ever invokes this loader again without resetting the container first.
  container.onchange = (e) => {
    if (e.target.id !== 'gsEngineInventorySelect') return;
    const row = rows.find((r) => r.id === e.target.value);
    document.getElementById('gsEngineInventoryBody').innerHTML = renderEngineInventorySummary(row);
    _loadEngineModelEffortPanel(row.id);
  };
  _loadEngineModelEffortPanel(selectedId);
  _loadAdvisorQuickConfigCard();
  _loadAdvisorPolicyCard();
}

/**
 * Global AI Parameters (#3419): the selected engine's model & reasoning
 * effort roster, so the operator can see and test every engine's available
 * sub-models and effort levels directly in Engines & Quotas rather than
 * only seeing a static summary.
 * @param {string} engineId
 * @returns {Promise<void>}
 */
async function _loadEngineModelEffortPanel(engineId) {
  const panel = document.getElementById('gsEngineModelEffortPanel');
  if (!panel) return;
  const models = await api(`/api/engines/${encodeURIComponent(engineId)}/models`);
  if (!models || !Array.isArray(models.models) || models.models.length === 0) {
    panel.innerHTML = '<div class="form-hint">No model roster for this engine.</div>';
    return;
  }
  panel.innerHTML = `
    <label class="form-label" for="gsEngineModelSelect">Model</label>
    <select class="form-select" id="gsEngineModelSelect">${tcBuildModelOptions(models, null, esc, null)}</select>
    <div id="gsEngineModelSelectSource"></div>
    <div id="gsEngineEffortBody"></div>`;
  const modelSelect = document.getElementById('gsEngineModelSelect');
  const loadEffort = () => _loadEngineEffortSelector(engineId, modelSelect.value);
  modelSelect.addEventListener('change', loadEffort);
  tcShowModelSource(modelSelect, document.getElementById('gsEngineModelSelectSource'), models, {
    options: (answer) => tcBuildModelOptions(answer, modelSelect.value, esc, null),
    read: () => _readModelsAgain(engineId),
    onNew: loadEffort
  });
  loadEffort();
}

/**
 * The selected engine/model's reasoning-effort roster (#3419's effort axis),
 * re-read every time the model changes since a `perModel` engine's levels
 * depend on which model is selected.
 * @param {string} engineId
 * @param {string} modelId
 * @returns {Promise<void>}
 */
async function _loadEngineEffortSelector(engineId, modelId) {
  const body = document.getElementById('gsEngineEffortBody');
  if (!body) return;
  const effort = await api(`/api/engines/${encodeURIComponent(engineId)}/effort?model=${encodeURIComponent(modelId)}`);
  if (!effort || !Array.isArray(effort.levels) || effort.levels.length === 0) {
    body.innerHTML = '<div class="form-hint">No reasoning-effort levels for this engine/model.</div>';
    return;
  }
  const effortOptions = effort.levels.map((lvl) => `<option value="${esc(lvl.id)}"${lvl.id === effort.defaultLevel ? ' selected' : ''}${lvl.available ? '' : ' disabled'}>${esc(lvl.label)}${lvl.available ? '' : ' (unavailable)'}</option>`).join('');
  body.innerHTML = `
    <label class="form-label" for="gsEngineEffortSelect">Reasoning effort</label>
    <select class="form-select" id="gsEngineEffortSelect">${effortOptions}</select>`;
}

/**
 * The "Global Project Defaults" card inside Engines & Quotas (#3441) — the
 * default engine every NEW project launch inherits, moved here from General
 * & Server so all three default cards (Global / Admin Fleet / Advisor) live
 * together, plus (#3441, Architect Ruling A683-3441-2) the global
 * `defaultModel`/`defaultEffort` fallback every new launch uses when
 * neither a one-shot override nor the project's own selection supplies
 * one (`lib/sessions.js#launchSession`'s third precedence tier). The
 * model/effort picker is re-fetched whenever the engine select changes,
 * since the roster is per-engine.
 * @returns {void}
 */
function _loadGlobalDefaultsCard() {
  const card = document.getElementById('gsGlobalDefaultsCard');
  if (!card) return;
  const c = state.config || {};
  const engineOpts = buildEngineOptions(state.engines, c.defaultEngine || '');
  card.innerHTML = `
    <label class="form-label" for="gsDefaultEngine">Default engine</label>
    <select class="form-select" id="gsDefaultEngine">${engineOpts}</select>
    <div class="form-hint">The model/effort below apply only when a project has no engine of its own that disagrees — picking a different engine here resets them.</div>
    <div id="gsDefaultModelEffortBody"></div>`;
  const engineSelect = document.getElementById('gsDefaultEngine');
  const loadPicker = () => {
    const kept = engineSelect.value === (c.defaultEngine || ''); // the stored pair belongs to the stored engine
    _renderModelEffortPicker('gsDefaultModelEffortBody', 'gsDefault', engineSelect.value, (kept && c.defaultModel) || null, (kept && c.defaultEffort) || null);
  };
  engineSelect.addEventListener('change', loadPicker);
  loadPicker();
}

/**
 * A cascading Model + reasoning-Effort picker pair (#3441), shared by the
 * Global/Admin/Advisor default cards: fed from the given engine's live
 * model and effort catalog routes, the same ones
 * `_loadEngineModelEffortPanel` already uses for the per-engine inventory
 * section. A falsy `engineId` renders nothing selectable -- there is no
 * roster to fetch without one.
 * @param {string} bodyId - id of the container element to render into
 * @param {string} idPrefix - unique DOM id prefix for this picker's own controls
 * @param {string} engineId
 * @param {string|null} currentModel
 * @param {string|null} currentEffort
 * @returns {Promise<void>}
 */
async function _renderModelEffortPicker(bodyId, idPrefix, engineId, currentModel, currentEffort) {
  const body = document.getElementById(bodyId);
  if (!body) return;
  const myGeneration = _claimModelEffortGeneration(bodyId);
  if (!engineId) {
    body.innerHTML = '<div class="form-hint">Choose an engine to see its model/effort roster.</div>';
    return;
  }
  // #3441 PRR-A R-Gate re-review W2: cleared SYNCHRONOUSLY, before the
  // catalog fetch below, so a previous engine's now-stale Model/Effort
  // selects (and their ids) are gone for the whole async window, not just
  // once the new roster resolves -- a quick Save mid-fetch then correctly
  // omits these fields (same "absent means not loaded yet" contract the
  // PRR-B B2 fix already gives `saveGlobalSettings`) instead of pairing
  // the new engine with the OLD engine's model/effort.
  body.innerHTML = '<div class="form-hint">Loading…</div>';
  const models = await api(`/api/engines/${encodeURIComponent(engineId)}/models`);
  // #3518: the owning settings surface (Global/Admin/Advisor card) may have
  // closed, or `bodyId` been re-rendered under a newer call, while that
  // fetch was in flight.
  if (!_modelEffortStillCurrent(bodyId, myGeneration, bodyId, body)) return;
  if (!models || models.state === 'invalid') { // no control, so a save leaves the stored model alone (#4265)
    body.innerHTML = _modelsNotShownHtml(models);
    return;
  }
  body.innerHTML = `
    <label class="form-label" for="${idPrefix}Model">Model</label>
    <select class="form-select" id="${idPrefix}Model">${tcBuildModelOptions(models, currentModel, esc)}</select>
    <div id="${idPrefix}ModelSource"></div>
    <div id="${idPrefix}EffortBody"></div>`;
  const modelSelect = document.getElementById(`${idPrefix}Model`);
  if (!modelSelect) return;
  const loadEffort = (keepCurrent) => _renderEffortSelect(idPrefix, engineId, modelSelect.value, keepCurrent ? currentEffort : null);
  modelSelect.addEventListener('change', () => loadEffort(false));
  tcShowModelSource(modelSelect, document.getElementById(`${idPrefix}ModelSource`), models, {
    options: (answer) => tcBuildModelOptions(answer, modelSelect.value, esc),
    read: () => _readModelsAgain(engineId),
    onNew: () => { if (!document.getElementById(`${idPrefix}Effort`)) loadEffort(modelSelect.value === currentModel); }
  });
  await loadEffort(true);
}

/**
 * What a default card has to send of its model and effort (#4265): what is on
 * the page and differs from what is stored. Sent unchanged, a stored model that
 * cannot be confirmed just now would have the server refuse everything else in
 * the same save. A new model without an effort control clears the stored
 * effort, which was chosen for the old one.
 * @param {string} idPrefix - The picker's, as given to `_renderModelEffortPicker`.
 * @param {{model: (string|null), effort: (string|null)}} stored
 * @returns {{model: (string|null|undefined), effort: (string|null|undefined)}} Only the fields to send.
 */
function _changedModelAndEffort(idPrefix, stored) {
  const modelEl = document.getElementById(`${idPrefix}Model`);
  const effortEl = document.getElementById(`${idPrefix}Effort`);
  const changed = {};
  if (!modelEl) return changed;
  if ((modelEl.value || null) !== (stored.model || null)) changed.model = modelEl.value || null;
  const kept = 'model' in changed ? null : stored.effort || null;
  const effort = effortEl ? effortEl.value || null : kept;
  if (effort !== (stored.effort || null)) changed.effort = effort;
  return changed;
}

/**
 * The reasoning-effort half of `_renderModelEffortPicker`, re-read every
 * time the model changes since a `perModel` engine's levels depend on
 * which model is selected (same reasoning as `_loadEngineEffortSelector`).
 * @param {string} idPrefix
 * @param {string} engineId
 * @param {string} modelId
 * @param {string|null} currentEffort
 * @returns {Promise<void>}
 */
async function _renderEffortSelect(idPrefix, engineId, modelId, currentEffort) {
  const effortBodyId = `${idPrefix}EffortBody`;
  const body = document.getElementById(effortBodyId);
  if (!body) return;
  const myGeneration = _claimModelEffortGeneration(effortBodyId);
  const effort = await api(`/api/engines/${encodeURIComponent(engineId)}/effort?model=${encodeURIComponent(modelId || '')}`);
  // #3518: same hazard — the model select's own 'change' handler can fire
  // again (a rapid model switch) before this fetch resolves, or the whole
  // card can close in the meantime.
  if (!_modelEffortStillCurrent(effortBodyId, myGeneration, effortBodyId, body)) return;
  const levels = effort && Array.isArray(effort.levels) ? effort.levels : [];
  if (!levels.length) {
    body.innerHTML = '';
    return;
  }
  // Like the model: a stored level that is not offered now stays, marked (#4265).
  const effortOptions = tcBuildModelOptions({ models: levels }, currentEffort, esc, '(model default)');
  body.innerHTML = `
    <label class="form-label" for="${idPrefix}Effort">Reasoning effort</label>
    <select class="form-select" id="${idPrefix}Effort">${effortOptions}</select>`;
}

/**
 * The "Admin Fleet Defaults" card (#3441): the utility seats' policy is
 * fixed in `lib/admin-utility-seats.js` (the minimum model tier, low
 * reasoning effort, automatic self-healing) and not operator-configurable
 * at all, so it stays plain description. Admin-PM's own model/effort pin
 * (`lib/master.js#masterSettings()`'s `model`/`effort` fields, Architect
 * Ruling A683-3441-2) is configured from the EXISTING Master Settings
 * modal instead of a second picker here -- that modal already owns
 * Admin-PM's engine/launch-mode/scope, and duplicating the same field in
 * two places risks the two going stale against each other.
 * @returns {void}
 */
function _loadAdminFleetDefaultsCard() {
  const card = document.getElementById('gsAdminFleetDefaultsCard');
  if (!card) return;
  card.innerHTML = `
    <div class="form-hint"><strong>Admin-PM</strong> model/effort is pinned from Admin Fleet Settings, alongside its
      engine, launch mode and scope. <button type="button" class="btn btn-small" id="gsOpenMasterSettingsBtn">Open Admin Fleet Settings &rarr;</button></div>
    <div class="form-hint"><strong>Admin utility seats</strong> (Admin-Claude/Codex/AGY/Grok) are pinned to the
      minimum model tier at low reasoning effort, with automatic self-healing enabled. This policy is fixed
      and not operator-configurable.</div>`;
  const openBtn = document.getElementById('gsOpenMasterSettingsBtn');
  if (openBtn) openBtn.addEventListener('click', () => { closeGlobalSettings(); masterSettings.open(); });
}

/**
 * The sunset-recovery banner (#3441): every live session `GET
 * /api/engines/catalog/sunset-alerts` currently flags as suspected of
 * running a retired model. "Remap & Relaunch" is genuinely one click --
 * `attemptModelRetirementRecovery` resolves and confirms a replacement
 * model itself. "Live-Switch Model" is not: `switchSessionModel` always
 * needs an explicit target, so this expands a compact, same-engine Model
 * picker inline rather than guessing one.
 * @returns {Promise<void>}
 */
async function _loadSunsetAlertsBanner() {
  const banner = document.getElementById('gsSunsetAlertsBanner');
  if (!banner) return;
  const data = await api('/api/engines/catalog/sunset-alerts');
  const alerts = data && Array.isArray(data.alerts) ? data.alerts : [];
  if (!alerts.length) {
    banner.innerHTML = '';
    return;
  }
  banner.innerHTML = alerts.map((a, i) => `
    <div class="form-hint gs-sunset-alert">
      <strong>${esc(a.projectName)}</strong> may be running a retired model${a.modelRetirementMatch ? ` (<code>${esc(a.modelRetirementMatch)}</code>)` : ''}.
      <button type="button" class="btn btn-small gs-sunset-live-switch-toggle" data-idx="${i}">⚡ Live-Switch Model</button>
      <button type="button" class="btn btn-small gs-sunset-remap" data-project="${esc(a.projectName)}">🔄 Remap &amp; Relaunch</button>
      <div class="form-group" id="gsSunsetLiveSwitch${i}" hidden></div>
    </div>`).join('');

  alerts.forEach((a, i) => {
    const toggle = banner.querySelector(`.gs-sunset-live-switch-toggle[data-idx="${i}"]`);
    const slot = document.getElementById(`gsSunsetLiveSwitch${i}`);
    toggle.addEventListener('click', async () => {
      const opening = slot.hidden;
      slot.hidden = !opening;
      if (!opening || slot.dataset.loaded) return;
      slot.dataset.loaded = '1';
      const models = await api(`/api/engines/${encodeURIComponent(a.engineId)}/models`);
      const options = (answer, chosen) => tcBuildModelOptions(answer, chosen, esc, null);
      slot.innerHTML = `
        <select class="form-select" id="gsSunsetLiveSwitchModel${i}" aria-label="New model">${options(models, null)}</select>
        <div id="gsSunsetLiveSwitchModel${i}Source"></div>
        <button type="button" class="btn btn-small" id="gsSunsetLiveSwitchApply${i}">Apply</button>
        <div class="form-hint" id="gsSunsetLiveSwitchHint${i}" aria-live="polite"></div>`;
      const picker = document.getElementById(`gsSunsetLiveSwitchModel${i}`);
      tcShowModelSource(picker, document.getElementById(`${picker.id}Source`), models,
        { options: (answer) => options(answer, picker.value), read: () => _readModelsAgain(a.engineId) });
      document.getElementById(`gsSunsetLiveSwitchApply${i}`).addEventListener('click', async () => {
        const hint = document.getElementById(`gsSunsetLiveSwitchHint${i}`);
        const model = document.getElementById(`gsSunsetLiveSwitchModel${i}`).value;
        const result = await apiMutate(`/api/sessions/${encodeURIComponent(a.projectName)}/switch-model`, 'POST', { engine: a.engineId, model });
        if (result) _loadSunsetAlertsBanner();
        else hint.textContent = api.lastError || 'Could not switch.';
      });
    });
  });
  banner.querySelectorAll('.gs-sunset-remap').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const result = await apiMutate(`/api/sessions/${encodeURIComponent(btn.dataset.project)}/recover-retired-model`, 'POST', {});
      if (result) {
        _loadSunsetAlertsBanner();
      } else {
        btn.disabled = false;
        btn.textContent = `Could not recover: ${api.lastError || 'unknown error'}`;
      }
    });
  });
}

/**
 * The Medusa Hub version & status readout in Settings → Bridge &
 * Notifications (#3610 Part 1): until now the running Hub's version was
 * only visible indirectly (the Medusa heads hover tooltip, or the
 * `update-beacon.js` warning chip, and only while drift/restart-needed —
 * never when the Hub is healthy and synced). Reads the SAME
 * `GET /api/system/medusa-drift` payload the beacon chip already polls,
 * and formats it through the ONE shared formatter (#3610 Part 1,
 * `public/update-beacon.js#tcMedusaHubStatus`) the v6 `#/settings` surface
 * will also use once Lane E's Car E2 merges, so neither surface can drift
 * from the other's wording. A `refresh` fetch failing, or the Hub being
 * unreachable, renders a graceful readout rather than throwing or leaving
 * Settings blocked — matching every other async card on this page.
 * @param {boolean} [forceRefresh] - Pass `?refresh=1` (the Refresh button).
 * @returns {Promise<void>}
 */
async function _loadMedusaHubStatusCard(forceRefresh) {
  const card = document.getElementById('gsMedusaHubSection');
  if (!card) return;
  if (typeof window.tcMedusaHubStatus !== 'function') return;
  if (forceRefresh) card.innerHTML = '<div class="form-hint">Refreshing…</div>';
  const data = await api(forceRefresh ? '/api/system/medusa-drift?refresh=1' : '/api/system/medusa-drift');
  const status = window.tcMedusaHubStatus(data, esc);
  card.innerHTML = `
    <div class="form-hint">
      <strong>${esc(status.headline)}</strong> — ${status.detail}
      <button type="button" class="btn btn-small" id="gsMedusaHubRefreshBtn">Refresh</button>
    </div>`;
  const refreshBtn = document.getElementById('gsMedusaHubRefreshBtn');
  if (refreshBtn) refreshBtn.addEventListener('click', () => _loadMedusaHubStatusCard(true));
}

/**
 * The Advisor (Morpheus 🕶️ / Discord AI) quick-config card, right inside
 * Engines & Quotas (#3441, replacing #3419's hardcoded `ADVISOR_MODEL_
 * PRESETS` array): a live Model+Effort picker fed from the Advisor's own
 * configured engine's real catalog (`_renderModelEffortPicker`, the same
 * helper the Global Defaults card uses), plus the Discord Advisor's
 * current running status. Reasoning effort is now backed end-to-end
 * (`lib/advisor.js#advisorSettings()`'s `effort` field, Architect Ruling
 * A683-3441-2), so this is no longer model-only.
 * @returns {Promise<void>}
 */
async function _loadAdvisorQuickConfigCard() {
  const card = document.getElementById('gsAdvisorQuickConfigCard');
  if (!card) return;
  const [settings, status] = await Promise.all([api('/api/advisor/settings'), api('/api/advisor/status')]);
  if (!settings) {
    card.innerHTML = `<div class="form-hint">Could not load Advisor settings: ${esc(api.lastError || 'unknown error')}</div>`;
    return;
  }
  // #3441 PRR-B R-Gate FINAL B1: `resolvedEngine` is the exact engine
  // `saveAdvisorSettings` validates a model/effort against when none is
  // pinned (`lib/advisor.js#_resolveAdvisorEngineId`'s own installed-engine
  // fallback) -- fetching the catalog for that SAME engine is what makes a
  // model picked from it always validate on save. 'claude' is a last-resort
  // fallback only for an older server payload missing the field.
  const engineId = settings.resolvedEngine || settings.engine || 'claude';
  const statusText = status && status.exists === true ? 'running' : status && status.exists === false ? 'not running' : 'unknown';
  card.innerHTML = `
    <div class="form-label">Advisor (Morpheus 🕶️ / Discord AI)</div>
    <div class="form-hint">Status: ${esc(statusText)}.</div>
    <div id="gsAdvisorModelEffortBody"></div>
    <button type="button" class="btn btn-small" id="gsAdvisorModelPresetSaveBtn">Save</button>
    <div class="form-hint" id="gsAdvisorModelPresetHint" aria-live="polite"></div>`;
  await _renderModelEffortPicker('gsAdvisorModelEffortBody', 'gsAdvisor', engineId, settings.model || null, settings.effort || null);
  const saveBtn = document.getElementById('gsAdvisorModelPresetSaveBtn');
  saveBtn.addEventListener('click', async () => {
    const hint = document.getElementById('gsAdvisorModelPresetHint');
    const changed = _changedModelAndEffort('gsAdvisor', settings);
    const result = await apiMutate('/api/advisor/settings', 'POST', changed);
    if (result) Object.assign(settings, changed);
    hint.textContent = result
      ? `Saved — takes effect on the Advisor's next launch.${result.warning ? ` ${result.warning}` : ''}`
      : (api.lastError || 'Could not save.');
  });
}

/**
 * The Advisor (Morpheus) Discord policy card (#3445), right below the
 * quick-config card above — a different concern (which Discord messages
 * the Advisor may see and answer, not which model runs it). Built in
 * `public/bridge-settings-ui.js#tcCreateAdvisoryPolicyUi`, mounted here the
 * same way `_loadAdvisorQuickConfigCard` mounts its own card, since both
 * live in the same Engines & Quotas settings page.
 *
 * Mount only — never calls the card's own load path, because it has none
 * (PRR-B finding on this car's first PR head, 0eb9aa6e5): the only route
 * that could read current state also silently disables the Advisor's
 * Discord surface when the caller omits `advisoryEnabled`, so opening this
 * settings page must never call it. See `tcCreateAdvisoryPolicyUi`'s own
 * header comment in `bridge-settings-ui.js` for the full finding.
 * @returns {void}
 */
function _loadAdvisorPolicyCard() {
  if (typeof window.tcCreateAdvisoryPolicyUi !== 'function') return;
  const ui = window.tcCreateAdvisoryPolicyUi({
    doc: document, rootId: 'gsAdvisorPolicyCard', prefix: 'gsAdvisorPolicy', api, apiMutate
  });
  ui.mount();
}

async function _loadAccountSection() {
  const box = document.getElementById('gsAccountSection');
  if (!box) return;
  const me = await api('/api/auth/me');
  if (!me) {
    box.innerHTML = `<div class="form-hint">Could not check who is signed in: ${esc(api.lastError || 'unknown error')}</div>`;
    return;
  }
  if (!me.authenticated) {
    // A page open without a session is either an install with no login, or a
    // fallback, where Caddy's password stands in and TangleClaw's login is
    // stood down — the account cannot be managed until it comes back.
    if (me.gateState === 'fallback') {
      box.innerHTML = '<div class="form-hint">TangleClaw\'s login is stood down behind Caddy\'s password (fallback), so your account cannot be managed here until the login is restored.</div>';
      return;
    }
    box.innerHTML = '<div class="form-hint">No one is signed in, because this install does not require a login.</div>';
    // Only where the gate is `open` — the one state POST /api/auth/add-login
    // accepts. Any other signed-out state says nothing more than the line above.
    if (me.gateState === 'open') _renderAddLogin(box);
    return;
  }
  box.innerHTML = `
    <div class="form-hint">Signed in as <strong data-tc-private="name">${esc(me.username)}</strong>.</div>
    <label class="form-label" for="gsPasswordCurrent">Current password</label>
    <input type="password" class="form-input" id="gsPasswordCurrent" autocomplete="current-password">
    <label class="form-label" for="gsPasswordNew">New password</label>
    <input type="password" class="form-input" id="gsPasswordNew" autocomplete="new-password">
    <div class="form-hint">At least 12 characters, not a common password, and not containing your username.</div>
    <button type="button" class="btn" id="gsPasswordChangeBtn">Change password</button>
    <div class="form-hint" id="gsPasswordHint" aria-live="polite"></div>
    <div class="form-hint">
      Lost a device, or signed in somewhere you should not stay signed in? This ends every session
      your account holds, including this one.
    </div>
    <button type="button" class="btn" id="gsSignOutEverywhereBtn">Sign out everywhere</button>
    <div class="form-hint" id="gsSignOutEverywhereHint" aria-live="polite"></div>`;

  const changeBtn = document.getElementById('gsPasswordChangeBtn');
  changeBtn.addEventListener('click', async () => {
    const hint = document.getElementById('gsPasswordHint');
    const current = document.getElementById('gsPasswordCurrent');
    const next = document.getElementById('gsPasswordNew');
    changeBtn.disabled = true;
    const res = await apiMutate('/api/auth/password', 'POST', {
      currentPassword: current.value, newPassword: next.value
    });
    changeBtn.disabled = false;
    if (!res) {
      hint.innerHTML = `<strong>Your password was not changed.</strong> ${esc(api.lastError || 'Unknown error')}`;
      return;
    }
    current.value = '';
    next.value = '';
    const others = res.otherSessionsEnded === 1 ? '1 other session was' : `${res.otherSessionsEnded} other sessions were`;
    hint.innerHTML = `<strong>Password changed.</strong> You are still signed in here; ${esc(others)} signed out. `
      + 'Your recovery codes still work.';
  });

  const everywhereBtn = document.getElementById('gsSignOutEverywhereBtn');
  everywhereBtn.addEventListener('click', async () => {
    everywhereBtn.disabled = true;
    if (await tcSignOut(api, { everywhere: true })) return;
    everywhereBtn.disabled = false;
    document.getElementById('gsSignOutEverywhereHint').textContent =
      `Could not sign out everywhere: ${api.lastError || 'unknown error'}`;
  });
}

/**
 * Offer "Add a login" on an install whose login is off (#803): the way back from
 * finishing setup without one.
 *
 * Two presses, because the second one changes who can reach the dashboard: the
 * first says what happens next, the second turns the login on. The server does
 * only that; the browser then goes to `/login`, which creates the first account
 * (and shows its recovery codes) or, where one was made at a terminal, asks for
 * it. The server's refusal, when there is one, is shown as it was sent — it names
 * the terminal command for the cases a browser cannot fix.
 * @param {HTMLElement} box - The account section, already holding its status line.
 */
function _renderAddLogin(box) {
  box.innerHTML += `
    <div class="form-hint">Anyone who can reach this address can use TangleClaw, including its terminals.
      Add a login to put a password in front of every page.</div>
    <button type="button" class="btn" id="gsAddLoginBtn">Add a login</button>
    <div class="form-hint" id="gsAddLoginHint" aria-live="polite"></div>`;
  const btn = document.getElementById('gsAddLoginBtn');
  const hint = document.getElementById('gsAddLoginHint');
  let confirming = false;
  btn.addEventListener('click', async () => {
    if (!confirming) {
      confirming = true;
      btn.textContent = 'Turn the login on';
      hint.textContent = 'Every page will then ask for a password. You go straight to the sign-in page: create '
        + 'your account there, or sign in with the one made at a terminal if there is one.';
      return;
    }
    btn.disabled = true;
    const res = await apiMutate('/api/auth/add-login', 'POST', {});
    if (!res) {
      btn.disabled = false;
      hint.innerHTML = `<strong>The login was not turned on.</strong> ${esc(api.lastError || 'Unknown error')}`;
      return;
    }
    // A fixed path, never one read off a response or the URL.
    window.location.replace('/login');
  });
}

/**
 * Render the Recovery codes section: how many unused codes the signed-in account
 * holds, and a form that replaces them (#1420).
 *
 * Replacing needs the current password, which the server verifies — a session
 * alone must not be able to mint a key that survives a password change. The new
 * codes are shown once, written with textContent, and never fetched again: the
 * server keeps only their digests.
 *
 * On an install with no login the server answers LOGIN_NOT_REQUIRED, and the
 * section says so rather than offering a form that cannot work.
 * @returns {Promise<void>}
 */
async function _loadRecoveryCodesSection() {
  const box = document.getElementById('gsRecoveryCodesSection');
  if (!box) return;
  const info = await api('/api/auth/recovery-codes');
  if (!info) {
    box.innerHTML = api.lastErrorCode === 'LOGIN_NOT_REQUIRED'
      ? '<div class="form-hint">Recovery codes belong to a login, and this install does not require one.</div>'
      : `<div class="form-hint">Could not check your recovery codes: ${esc(api.lastError || 'unknown error')}</div>`;
    return;
  }
  const summary = info.total === 0
    ? 'You have no recovery codes. Generate a set so you can reset a forgotten password from the sign-in page.'
    : `You have <strong>${esc(String(info.remaining))}</strong> unused recovery code${info.remaining === 1 ? '' : 's'} of ${esc(String(info.total))}.`;
  box.innerHTML = `
    <div class="form-hint">
      ${summary}
      Each code sets a new password once, from the sign-in page, without a terminal. Anyone holding one
      can do that, so keep them somewhere safe. Generating a new set cancels the old one.
    </div>
    <label class="form-label" for="gsRecoveryPassword">Current password</label>
    <input type="password" class="form-input" id="gsRecoveryPassword" autocomplete="current-password">
    <button type="button" class="btn" id="gsRecoveryGenerateBtn">Generate new codes</button>
    <div class="form-hint" id="gsRecoveryHint" aria-live="polite"></div>
    <ol class="recovery-code-list hidden" id="gsRecoveryList"></ol>`;

  const btn = document.getElementById('gsRecoveryGenerateBtn');
  btn.addEventListener('click', async () => {
    const hint = document.getElementById('gsRecoveryHint');
    const input = document.getElementById('gsRecoveryPassword');
    btn.disabled = true;
    const res = await apiMutate('/api/auth/recovery-codes', 'POST', { password: input.value });
    btn.disabled = false;
    if (!res) {
      hint.innerHTML = `<strong>No new codes were generated.</strong> ${esc(api.lastError || 'Unknown error')}`;
      return;
    }
    input.value = '';
    const list = document.getElementById('gsRecoveryList');
    list.textContent = '';
    for (const code of res.codes) {
      const li = document.createElement('li');
      li.textContent = code;
      list.appendChild(li);
    }
    list.classList.remove('hidden');
    hint.innerHTML = '<strong>Save these now — they will not be shown again.</strong> Your old codes no longer work.';
  });
}

/**
 * Render the Tailscale Advertisement toggle and its status hint (#1380).
 *
 * `tailscaleMode` is orthogonal to `ingressMode` — a separate flag, never a
 * fourth state bolted onto it — and `tailscaleStatus` is the SERVER's
 * resolution (`lib/tailscale-ingress.js`, honest failure detection), never
 * re-derived here. The same "server resolves, frontend renders" discipline
 * the Network Exposure section above already uses, for the same reason: a
 * frontend guess about whether the node is logged in or MagicDNS is on would
 * drift from what the server can actually detect.
 *
 * Placed deliberately AWAY from the Login section just below: a structural
 * test (`test/settings-credential.test.js`) slices the text from
 * `_loadCredentialSection` to `openGlobalSettings` and pins that the slice
 * never mentions `/api/config`, to catch a credential change silently
 * routed through the unguarded config PATCH. A doc comment naming that
 * route — this one's own JSDoc does, honestly describing where its `c`
 * parameter comes from — would land inside that slice and trip the pin by
 * sheer textual adjacency if this sat between the two.
 * @param {object} c - Config, as `GET`/`PATCH /api/config` returns it.
 * @returns {string} Markup for the section.
 */
function renderTailscaleModeSetting(c) {
  const tailscaleStatus = c.tailscaleStatus || {};
  // PRR-B C4: this must describe only what W1-B actually ships — resolving
  // and showing the status here — never that session links, VRF checklists,
  // artifact shares or Medusa endpoints already read it. Rewiring those is
  // v5.52.0 Wave 2 (W2-A), not wired yet, and this copy must not promise it.
  const tailscaleHint = tailscaleStatus.ok
    ? `Resolved: <code>${esc(tailscaleStatus.origin)}</code>. Generated links do not use this yet — `
      + 'that wiring ships separately.'
    : tailscaleStatus.reason === 'disabled'
      ? 'Off (default). On: TangleClaw resolves its Tailscale hostname and shows it here, honestly, with '
        + 'the specific reason when it cannot (the node is offline, MagicDNS is off, or the CLI is '
        + 'missing) — never a silent guess. Generated links do not read this setting yet.'
      : `On, but not usable yet: ${esc(tailscaleStatus.detail || 'the tailnet hostname could not be resolved')}.`;
  return `
    <div class="gs-section-label">Tailscale Advertisement</div>
    <div class="form-group">
      <label class="gs-toggle-label">
        <span>Advertise a Tailscale hostname</span>
        <input type="checkbox" id="gsTailscaleMode" ${c.tailscaleMode ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">${tailscaleHint}</div>
    </div>`;
}

/**
 * Render the Login section from the server's own answer about this install.
 *
 * The form is drawn only when `GET /api/auth/credential` says a change is
 * possible, and the refusal text comes from the same predicate the POST uses — so
 * the surface can never offer a change that submitting would then refuse. That
 * disagreement, between what a client decided and what the server decided about
 * one machine, is a defect this work has already had to fix once elsewhere.
 * @returns {Promise<void>}
 */
async function _loadCredentialSection() {
  const box = document.getElementById('gsCredentialSection');
  if (!box) return;
  const info = await api('/api/auth/credential');
  if (!info) {
    box.innerHTML = `<div class="form-hint">Could not check Caddy's password: ${esc(api.lastError || 'unknown error')}</div>`;
    return;
  }
  if (!info.changeable) {
    // Not an error state — most of these are simply "there is nothing here to
    // change", and each carries the command that does apply.
    box.innerHTML = `
      <div class="form-hint">
        ${esc(info.reason || 'Caddy\'s password cannot be changed from here.')}
        ${info.remedy ? `<br><br>${esc(info.remedy)}` : ''}
      </div>`;
    return;
  }
  box.innerHTML = `
    <label class="form-label" for="gsCredUser">Username</label>
    <input type="text" class="form-input" id="gsCredUser" data-tc-private autocomplete="username"
           value="${esc(info.user || '')}" readonly aria-readonly="true"
           spellcheck="false" autocapitalize="none">
    <div class="form-hint">
      Shown so you know which login you are changing. The username cannot be changed
      here — it selects which credential to re-hash rather than setting one, so a
      rename would leave the gate on the old name. Use
      <code>node scripts/reset-admin.js</code> at a terminal to change it.
    </div>
    <label class="form-label" for="gsCredPassword">New password</label>
    <input type="password" class="form-input" id="gsCredPassword" autocomplete="new-password">
    <label class="form-label" for="gsCredConfirm">Confirm new password</label>
    <input type="password" class="form-input" id="gsCredConfirm" autocomplete="new-password">
    <div class="form-hint" id="gsCredHint">
      <strong>Changing this signs you out of Caddy.</strong> This is the password Caddy asks for in
      front of TangleClaw, not a TangleClaw account's password, and a browser cannot be handed new
      credentials — so the next page you load will ask for the new one. Have it to hand before you
      save. If you lose it, run <code>node scripts/reset-admin.js</code> at a terminal on this machine.
    </div>
    <button type="button" class="btn" id="gsCredSaveBtn">Change Caddy password</button>`;

  const saveBtn = document.getElementById('gsCredSaveBtn');
  saveBtn.addEventListener('click', async () => {
    const hint = document.getElementById('gsCredHint');
    const password = document.getElementById('gsCredPassword').value;
    const confirm = document.getElementById('gsCredConfirm').value;

    // Confirm is checked HERE and only here. It is NOT the "current password"
    // field a change form usually carries — the server cannot verify one of
    // those, so asking would be theatre. This one catches a typo, which matters
    // more than usual: a mistyped password locks the operator out of their own
    // dashboard, and the only way back is a terminal on the box.
    if (password !== confirm) {
      hint.innerHTML = '<strong>Those two passwords do not match.</strong> Nothing was changed.';
      return;
    }

    saveBtn.disabled = true;
    // No `user` in the body. The field is read-only and the server resolves the
    // target from the live gate — sending it back would be a value the client had
    // no authority over, and a stale one if config and the file have drifted.
    const res = await apiMutate('/api/auth/credential', 'POST', { password });
    saveBtn.disabled = false;

    if (!res) {
      // The lead sentence is NOT hard-coded, and the list below is the whole
      // family rather than the first member of it. Most refusals here really are
      // "your login was not changed and nothing else happened". Two are not:
      // GATE_BROKEN means the Caddy config could not be written or put back, and
      // DIVERGED means the login DID change and config disagrees — so leading
      // with a bold "The login was not changed" is a reassurance above a warning
      // in the first case and simply false in the second, directly above a body
      // saying the new password is the one in force. A scanning operator reads
      // the bold line and nothing else, so on both the server's own sentence has
      // to BE the bold line.
      const SERVER_LEADS = ['GATE_BROKEN', 'DIVERGED'];
      hint.innerHTML = SERVER_LEADS.includes(api.lastErrorCode)
        ? `<strong>${esc(api.lastError || 'The change did not complete cleanly.')}</strong>`
        : `<strong>The login was not changed.</strong> ${esc(api.lastError || 'Unknown error')}`;
      return;
    }
    // Terminal state, and it waits. No redirect, no auto-dismiss: the operator is
    // about to be asked for a password, and a screen that moves on its own takes
    // away the moment they need to read which one.
    // The reload's outcome is deliberately NOT reported here, because the server
    // cannot report it: Caddy restarts as this response leaves, and every request
    // after that needs the new password, so there is no reply left to carry the
    // answer. What the operator gets instead is the symptom to watch for and the
    // command that fixes it — which is the whole of what they can act on.
    box.innerHTML = `
      <div class="form-hint">
        <strong>Your login is changed${res.user ? ` for <span data-tc-private="name">${esc(res.user)}</span>` : ''}.</strong>
        The next page you load will ask for the new password.
        ${res.reloadCommand
          ? `<br><br>If you are never asked, and the old password still works, Caddy did not
             restart. Run <code>${esc(res.reloadCommand)}</code> at a terminal on this machine
             to apply it.`
          : ''}
      </div>`;
  });
}

/**
 * Open the global settings modal, loading current config values.
 */
function openGlobalSettings() {
  // #3420: capture the route being opened over, unless it's itself a
  // #settings/* deep link (that case already restores correctly today, by
  // leaving the hash alone / stripping it to bare on close).
  _gsReturnHash = window.location.hash.startsWith(GS_HASH_PREFIX) ? '' : window.location.hash;

  const c = state.config || {};
  const body = document.getElementById('globalSettingsBody');

  const engineOpts = buildEngineOptions(state.engines, c.defaultEngine || '');

  const scannerIntervalSec = Math.round((c.portScannerIntervalMs || 60000) / 1000);

  // #3319/#3318: the host storage warning threshold. diskWarningThresholdPercent
  // is the one canonical stored field (lib/routes/config.js); GET /api/config
  // also mirrors it under storageWarningThresholdPct as an accepted alias, so
  // reading either name works regardless of which sibling car (#3318) landed
  // first — defaulting to 85 (the documented default) when neither is present.
  const storageWarningThresholdPct = Math.min(98, Math.max(50,
    parseInt(c.diskWarningThresholdPercent ?? c.storageWarningThresholdPct ?? 85, 10) || 85));
  // Critic cumulative review, Car V667-W1-A: before #3318 merged, saving this
  // field looked live but silently did nothing — an operator would see it
  // "revert" next time Settings opened, with no signal why. Now that #3318 has
  // landed, GET /api/config always returns the field, so this reads true and
  // the caveat below never renders — kept rather than removed, since it still
  // protects a future state where the field is absent again (e.g. a rollback).
  const storageThresholdPersists =
    c.diskWarningThresholdPercent !== undefined || c.storageWarningThresholdPct !== undefined;

  // #710 — rendered from the SERVER's resolved bind state (`bindState` on
  // /api/config), never re-derived here. The rules belong to the server: caddy
  // mode overrides an opt-in, and an install that has never chosen is held wide
  // on purpose. Every previous attempt to restate those rules in the frontend
  // drifted, and the drift was always a control that misdescribed the socket —
  // a switch reading "closed" over an open port, or the reverse.
  const bindState = c.bindState || {};
  const bindLockedByCaddy = !!bindState.lockedByCaddy;
  // `wide` is the binding CONFIG resolves to — what the socket will be after the
  // next restart, and what it already is unless the setting changed since boot
  // (hence requiresRestart). `choice` is what the operator has RECORDED. They
  // differ in the grace state, which is why the switch reads ON there and why an
  // untouched Save must not write anything.
  const bindShowsOn = !!bindState.wide;
  const bindUnchosen = bindState.choice === 'unchosen';
  // #1055 — in caddy mode the switch is locked and drawn from the SOCKET, so a
  // stored value that differs from it is invisible, and it is what applies the
  // moment the install leaves caddy mode. Named here, from the server's
  // `choice`, so nobody switches back to direct mode and reopens a wide bind
  // they cannot see.
  const BIND_STORED_HINTS = {
    'opted-in': '<strong>Saved setting: on.</strong> It is ignored while Caddy is the ingress. If you '
      + 'switch to direct mode, TangleClaw will accept connections from every network interface.',
    unchosen: '<strong>Saved setting: not chosen.</strong> This install predates the setting. If you '
      + 'switch to direct mode, TangleClaw will accept connections from every network interface '
      + 'until you choose.',
    closed: '<strong>Saved setting: off.</strong> Direct mode would keep TangleClaw on '
      + '<code>127.0.0.1</code> too.'
  };

  // AUTH-4b — reveal/rotate only make sense against the SAVED gate state (the
  // token is auto-generated server-side on enable + Save, not on the live
  // checkbox). serviceTokenConfigured/serviceTokenEnabled come redacted from
  // /api/config — never the raw token.
  const tokenGateActive = !!c.serviceTokenEnabled && !!c.serviceTokenConfigured;
  const tokenManageMarkup = tokenGateActive ? `
    <div class="form-group">
      <button type="button" class="btn btn-compact" id="gsRevealTokenBtn">Reveal token</button>
      <button type="button" class="btn btn-compact" id="gsRotateTokenBtn">Rotate</button>
      <div class="form-hint gs-token-display" id="gsTokenDisplay" style="display:none"></div>
      <div class="form-hint">Rotating issues a new token; sessions holding the old one lose API access until they relaunch.</div>
    </div>` : '';

  body.innerHTML = `
    <section class="gs-category-section" data-gs-category="general" aria-label="General &amp; Server">
    <div class="gs-section-label">Appearance</div>
    <div class="form-group" data-tc-setting="theme">
      <label class="form-label" for="gsTheme">Theme</label>
      <select class="form-select" id="gsTheme">
        <option value="dark" ${c.theme === 'dark' ? 'selected' : ''}>Dark</option>
        <option value="light" ${c.theme === 'light' ? 'selected' : ''}>Light</option>
        <option value="high-contrast" ${c.theme === 'high-contrast' ? 'selected' : ''}>High Contrast</option>
      </select>
    </div>
    <div class="form-group" data-tc-setting="peekMode">
      <label class="form-label" for="gsPeekMode">Peek mode</label>
      <select class="form-select" id="gsPeekMode">
        <option value="drawer" ${c.peekMode === 'drawer' ? 'selected' : ''}>Drawer</option>
        <option value="modal" ${c.peekMode === 'modal' ? 'selected' : ''}>Modal</option>
        <option value="alert" ${c.peekMode === 'alert' ? 'selected' : ''}>Alert</option>
      </select>
    </div>
    <div class="form-group" data-tc-setting="chimeMuted">
      <label class="gs-toggle-label">
        <span>Global chime mute</span>
        <input type="checkbox" id="gsChimeMuted" ${c.chimeMuted ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">When on, silences chime notifications in all sessions</div>
    </div>

    <div class="gs-section-label">Project Defaults</div>
    <div class="form-group" data-tc-setting="projectsDir">
      <label class="form-label" for="gsProjectsDir">Projects directory</label>
      <input type="text" class="form-input" id="gsProjectsDir" data-tc-private value="${esc(c.projectsDir || '~/Projects')}"
             autocomplete="off" autocorrect="off" spellcheck="false">
    </div>

    <div class="gs-section-label">Port Scanner</div>
    <div class="form-group" data-tc-setting="portScannerEnabled">
      <label class="gs-toggle-label">
        <span>Port scanner enabled</span>
        <input type="checkbox" id="gsPortScannerEnabled" ${c.portScannerEnabled !== false ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">Periodically scans for listening ports via lsof</div>
    </div>
    <div class="form-group" data-tc-setting="portScannerIntervalMs">
      <label class="form-label" for="gsPortScannerInterval">Scan interval (seconds)</label>
      <input type="number" class="form-input" id="gsPortScannerInterval" value="${scannerIntervalSec}" min="10" max="600">
      <div class="form-hint">Min 10s, max 600s (10 min)</div>
    </div>
    </section>

    <section class="gs-category-section" data-gs-category="storage" aria-label="Storage &amp; System Health" hidden>
    <div class="gs-section-label">Storage</div>
    <div class="form-group" data-tc-setting="diskWarningThresholdPercent">
      <label class="form-label" for="gsStorageWarningThresholdPct">Storage warning threshold (%)</label>
      <input type="number" class="form-input" id="gsStorageWarningThresholdPct"
             value="${storageWarningThresholdPct}" min="50" max="98">
      <div class="form-hint">
        Warn when the data volume holding projects and sessions crosses this percentage full
        (range 50&ndash;98, default 85). Evaluated against real disk capacity; an admin alert surfaces
        when the threshold is crossed.
        ${storageThresholdPersists ? '' : '<br><strong>Not yet active:</strong> the backend setting this binds to has not shipped yet (#3318) — saving has no effect until it does, and this value will appear to revert the next time Settings opens.'}
      </div>
    </div>
    </section>

    <section class="gs-category-section" data-gs-category="backups" aria-label="Backups &amp; Maintenance" hidden>
    <div class="gs-section-label">Commit hygiene</div>
    <div class="form-group" data-tc-setting="stripAiCoauthors">
      <label class="gs-toggle-label">
        <span>Strip AI co-author trailers from commits</span>
        <input type="checkbox" id="gsStripAiCoauthors" ${c.stripAiCoauthors !== false ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">
        Installs a <code>commit-msg</code> git hook in every TC-managed project that strips
        <code>Co-Authored-By:</code> trailers naming an AI coding assistant (Claude, GPT, Gemini,
        Copilot, Aider, Cursor) before the commit lands. Forward-only — never touches history.
        Human co-authors (including humans at AI vendor email domains) pass through. Foreign
        commit-msg hooks (commitlint, etc.) are left alone.
      </div>
    </div>
    </section>

    <section class="gs-category-section" data-gs-category="security" aria-label="Security &amp; Auth" hidden>
    <div class="gs-section-label">Service Token (M2M API)</div>
    <div class="form-group" data-tc-setting="serviceTokenEnabled">
      <label class="gs-toggle-label">
        <span>Require token on PortHub + shared-docs API</span>
        <input type="checkbox" id="gsServiceTokenEnabled" ${c.serviceTokenEnabled ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">
        When on, local calls to <code>/api/ports*</code> and <code>/api/shared-docs*</code> require an
        <code>Authorization: Bearer</code> token. TangleClaw auto-generates the token and injects it into
        every project's config guide at session launch, so sessions authenticate automatically. Default
        off (open, as today). Save to apply, then reopen to reveal the token.
      </div>
    </div>
    ${tokenManageMarkup}

    <div class="gs-section-label">Network Exposure</div>
    <div class="form-group" data-tc-setting="bindAllInterfaces">
      <label class="gs-toggle-label${bindLockedByCaddy ? ' gs-toggle-locked' : ''}"
             ${bindLockedByCaddy ? 'aria-disabled="true" title="Locked while the Caddy ingress is in use"' : ''}>
        <span>Accept connections from the network</span>
        <input type="checkbox" id="gsBindAllInterfaces"
               data-rendered="${bindShowsOn ? '1' : '0'}"
               ${bindShowsOn ? 'checked' : ''} ${bindLockedByCaddy ? 'disabled' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">
        ${bindLockedByCaddy
          ? 'Locked while the Caddy ingress is in use. Caddy is the front door and already accepts '
            + 'connections from the network, so TangleClaw stays on <code>127.0.0.1</code> behind it — '
            + 'a second listener beside Caddy would carry your password unencrypted. Reach TangleClaw '
            + 'through Caddy, or switch to direct mode first. '
            + BIND_STORED_HINTS[bindState.choice === 'opted-in' || bindState.choice === 'unchosen'
              ? bindState.choice : 'closed']
          : 'Off (default): TangleClaw listens on <code>127.0.0.1</code> only, so it is reachable from '
            + 'this machine alone. On: it accepts connections from every network interface — anyone who '
            + 'can reach this machine gets the dashboard, and the dashboard launches AI sessions with '
            + 'shell access. Turn this on only on a network you trust, and prefer setting up the login '
            + 'gate instead, which keeps remote access without leaving the door open. Requires a restart.'}
      </div>
    </div>
    ${bindUnchosen && !bindLockedByCaddy ? `
    <div class="form-group">
      <div class="form-hint">
        <strong>You have not chosen yet.</strong> This install predates the setting, so TangleClaw
        left your binding alone rather than cutting off access you might be using. Turning the switch
        off above and saving closes it. If you deliberately want to keep it open, confirm below —
        that records the choice and stops the warning, without a moment where the door is shut on you.
      </div>
      <button type="button" class="btn" id="gsBindKeepOpen">Keep network access, and stop warning me</button>
    </div>` : ''}

    ${renderTailscaleModeSetting(c)}

    <div class="gs-section-label">Caddy password</div>
    <div class="form-group" id="gsCredentialSection">
      <div class="form-hint">Checking what this install can change…</div>
    </div>

    <div class="gs-section-label">Your account</div>
    <div class="form-group" id="gsAccountSection">
      <div class="form-hint">Checking who is signed in…</div>
    </div>

    <div class="gs-section-label">Recovery codes</div>
    <div class="form-group" id="gsRecoveryCodesSection">
      <div class="form-hint">Checking your recovery codes…</div>
    </div>

    <div class="gs-section-label">View-only access</div>
    <div class="form-group" id="gsViewAccessSection">
      <div class="form-hint">Checking who asks to look…</div>
    </div>
    </section>

    <section class="gs-category-section" data-gs-category="bridge" aria-label="Bridge &amp; Notifications" hidden>
    <div class="gs-section-label">Operator bridge (Discord)</div>
    <div class="form-group" id="gsOperatorBridgeSection">
      <div class="form-hint">Checking the operator bridge…</div>
    </div>

    <div class="gs-section-label">Bridge step-up approvals</div>
    <div class="form-group" id="gsBridgeStepUpSection">
      <div class="form-hint">Checking pending step-up approvals…</div>
    </div>

    <div class="gs-section-label">Bridge settings</div>
    <div class="form-group" id="gsBridgeSettingsSection">
      <div class="form-hint">Checking bridge reach, notifications and channels…</div>
    </div>

    <div class="gs-section-label">Medusa Hub</div>
    <div class="form-group" id="gsMedusaHubSection">
      <div class="form-hint">Checking the Medusa Hub…</div>
    </div>
    </section>

    <section class="gs-category-section" data-gs-category="security" aria-label="Security &amp; Auth" hidden>
    <div class="gs-section-label">Launch isolation override</div>
    <div class="form-group">
      <div class="form-hint">Whether launches start, in every project and for Admin-PM, when TangleClaw cannot show them isolated. Each project also has its own, in its Settings.</div>
      <div class="session-rules-list" id="gsIsolationOverrideSection" aria-live="polite">
        <div class="form-hint">Reading the override…</div>
      </div>
    </div>
    </section>

    <section class="gs-category-section" data-gs-category="engines" aria-label="Engines &amp; Quotas" hidden>
    <div class="form-hint">
      These are <strong>global defaults</strong>, applied when a new project or utility seat
      launches. A project's own setting, or a live session's own model switch, always overrides
      the default shown here — changing a default below never alters an already-running session.
    </div>
    <div class="form-group" id="gsSunsetAlertsBanner"></div>

    <div class="gs-section-label">Global Project Defaults</div>
    <div class="form-group" id="gsGlobalDefaultsCard" data-tc-setting="defaultEngine">
      <div class="form-hint">Loading…</div>
    </div>

    <div class="gs-section-label">Admin Fleet Defaults</div>
    <div class="form-group" id="gsAdminFleetDefaultsCard">
      <div class="form-hint">Loading…</div>
    </div>

    <div class="gs-section-label">Advisor (Morpheus 🕶️) Defaults</div>
    <div class="form-group" id="gsAdvisorQuickConfigCard"><div class="form-hint">Loading…</div></div>
    <div class="form-group" id="gsAdvisorPolicyCard"><div class="form-hint">Loading…</div></div>

    <div class="gs-section-label">Engine Inventory</div>
    <div class="form-group">
      <button type="button" class="btn btn-small" id="gsRefreshModelsBtn">Refresh Models</button>
      <div class="form-hint" id="gsRefreshModelsHint" aria-live="polite"></div>
    </div>
    <div class="form-group" id="gsEngineSettingsContainer">
      <div class="form-hint">Loading engine inventory…</div>
    </div>
    </section>

    <section class="gs-category-section" data-gs-category="backups" aria-label="Backups &amp; Maintenance" hidden>
    <div class="gs-section-label">Diagnostics</div>
    <div class="form-group">
      <button type="button" class="btn" id="gsRestartBtn"
              ${state.restartMechanism ? '' : 'disabled'}
              title="${state.restartMechanism ? 'Restart the TC server process' : 'Restart mechanism not available on this host'}">
        Restart TangleClaw
      </button>
      <div class="form-hint">
        ${state.restartMechanism
          ? 'Restarts the TC server process via the platform process manager. Active tmux sessions survive; the browser reconnects when the server returns (~3s).'
          : 'Disabled: no restart mechanism detected on this host. On macOS this needs the launchd plist. On Linux it needs a systemd user unit, tangleclaw.service, that runs this server and sets KillMode=process so tmux sessions survive (then run systemctl --user daemon-reload). The server log says which condition failed.'}
      </div>
    </div>
    </section>
  `;

  // #3319: the rail's active category decides which section(s) are visible;
  // everything else is `hidden` (set in the template above) until chosen.
  // Several categories span more than one <section> (bridge/backups each
  // have 1; security has 2), so this toggles every section sharing a
  // category together, never just the first match.
  _gsShowCategory(_gsActiveCategoryFromHash() || 'general');

  // #235 — wire the restart button. Inline (rather than at page init)
  // because the button only exists once the modal opens. No-op when
  // disabled (no mechanism); state.restartInFlight guards double-click
  // coalescing across the banner + modal surfaces.
  // #710 — the ONLY route from the grace state to a recorded "keep it open".
  // The switch cannot serve that purpose: a grace install renders it already ON
  // (truthfully — it IS bound wide), so it is never "moved" and the save omits
  // the field. Reaching `true` by toggling off, saving, then back on would pass
  // through a state that narrows at the next restart, which strands precisely
  // the remote operator this whole grace mechanism exists to protect. One
  // deliberate click, one write, no intermediate state.
  const bindKeepOpenBtn = document.getElementById('gsBindKeepOpen');
  if (bindKeepOpenBtn) {
    bindKeepOpenBtn.addEventListener('click', async () => {
      bindKeepOpenBtn.disabled = true;
      const data = await apiMutate('/api/config', 'PATCH', { bindAllInterfaces: true });
      if (data && data.config) {
        state.config = data.config;
        closeGlobalSettings();
      } else {
        // The operator this exists for is remote and has no console — a button
        // that just re-enables itself reads as "nothing happened", and they are
        // left believing the exposure warning is unresolvable.
        bindKeepOpenBtn.disabled = false;
        bindKeepOpenBtn.textContent =
          `Could not save: ${api.lastError || 'server rejected the change'} — tap to retry`;
      }
    });
  }

  const restartBtn = document.getElementById('gsRestartBtn');
  if (restartBtn && state.restartMechanism && typeof triggerServerRestart === 'function') {
    restartBtn.addEventListener('click', () => {
      triggerServerRestart().catch((err) => {
        // eslint-disable-next-line no-console
        console.error('server restart failed', err);
      });
    });
  }

  // AUTH-4b — reveal/rotate wiring. Buttons only exist when the gate is active
  // (tokenManageMarkup). Both render the raw token into #gsTokenDisplay via
  // textContent (XSS-safe, selectable for copy); rotate confirms first.
  _loadCredentialSection();
  _loadAccountSection();
  _loadRecoveryCodesSection();
  window.tcCreateViewAccessPanel({ rootId: 'gsViewAccessSection', prefix: 'gsViewAccess', api, apiMutate, esc }).load();
  _loadEngineInventorySection();
  _loadGlobalDefaultsCard();
  _loadAdminFleetDefaultsCard();
  _loadSunsetAlertsBanner();
  const refreshModelsBtn = document.getElementById('gsRefreshModelsBtn');
  if (refreshModelsBtn) {
    refreshModelsBtn.addEventListener('click', async () => {
      const hint = document.getElementById('gsRefreshModelsHint');
      refreshModelsBtn.disabled = true;
      hint.textContent = 'Refreshing…';
      const data = await api('/api/engines?refresh=1');
      if (data && Array.isArray(data.engines)) {
        state.engines = data.engines;
        hint.textContent = 'Refreshed.';
        _loadEngineInventorySection();
        _loadGlobalDefaultsCard();
      } else {
        hint.textContent = api.lastError || 'Could not refresh.';
      }
      refreshModelsBtn.disabled = false;
    });
  }
  // #2031: the operator bridge's controls. The panel is its own script
  // (operator-bridge-panel.js); a page that has not loaded it shows no section.
  if (typeof window.tcMountOperatorBridge === 'function') {
    window.tcMountOperatorBridge(document.getElementById('gsOperatorBridgeSection'), { api, apiMutate });
  }

  // #2884: bridge step-up approvals + bridge settings (reach/notifications/
  // channels). Each is its own script (bridge-step-up.js, bridge-settings-
  // ui.js); a page that has not loaded one shows no section for it, same
  // guard as the operator bridge panel above. Built fresh on every open,
  // the same as tcMountOperatorBridge above -- body.innerHTML just replaced
  // every section's DOM wholesale, so there is no prior instance's shell or
  // listeners to reuse, only the two factories' own fresh-lookup-by-id
  // `el()` helpers to recreate against the new nodes.
  if (typeof window.tcCreateBridgeStepUp === 'function') {
    bridgeStepUpPanel = window.tcCreateBridgeStepUp({ rootId: 'gsBridgeStepUpSection', prefix: 'gsBsu', api, apiMutate, esc });
    if (bridgeStepUpPanel.mount()) bridgeStepUpPanel.load();
  }
  if (typeof window.tcCreateBridgeSettingsUi === 'function') {
    bridgeSettingsPanel = window.tcCreateBridgeSettingsUi({
      rootId: 'gsBridgeSettingsSection', prefix: 'gsBset', api, apiMutate, esc,
      projects: state.projects.map((proj) => ({ id: proj.id, name: proj.name })),
      eventKinds: BRIDGE_NOTIFICATION_EVENT_KINDS
    });
    if (bridgeSettingsPanel.mount()) {
      const bsPrefix = 'gsBset';
      const bindBridgeSettingsBtn = (suffix, fn) => {
        const btn = document.getElementById(`${bsPrefix}${suffix}`);
        if (btn) btn.addEventListener('click', fn);
      };
      bindBridgeSettingsBtn('ReachOptOutBtn', () => bridgeSettingsPanel.setReachBatch(true));
      bindBridgeSettingsBtn('ReachOptInBtn', () => bridgeSettingsPanel.setReachBatch(false));
      bindBridgeSettingsBtn('NarrowingPromptDismiss', () => bridgeSettingsPanel.dismissNarrowingPrompt());
      bindBridgeSettingsBtn('RegisterChannelBtn', () => bridgeSettingsPanel.registerChannelFromForm());
      bridgeSettingsPanel.loadReach();
      bridgeSettingsPanel.loadNotificationPolicy();
      bridgeSettingsPanel.loadChannels();
    }
  }
  // #3610 Part 1 — the Medusa Hub version & status readout, same section as
  // the bridge panels above.
  _loadMedusaHubStatusCard();

  // #2229: the install-wide launch-isolation override. A change's outcome
  // belongs to the sitting it was made in, as in Project Settings.
  isolationOverrideNotice = null;
  refreshIsolationOverride(document.getElementById('gsIsolationOverrideSection'), 'install', null);

  const revealTokenBtn = document.getElementById('gsRevealTokenBtn');
  if (revealTokenBtn) {
    revealTokenBtn.addEventListener('click', async () => {
      const display = document.getElementById('gsTokenDisplay');
      const data = await api('/api/service-token');
      display.textContent = (data && data.token) ? data.token : (api.lastError || 'Could not reveal token');
      display.style.display = '';
    });
  }
  const rotateTokenBtn = document.getElementById('gsRotateTokenBtn');
  if (rotateTokenBtn) {
    rotateTokenBtn.addEventListener('click', async () => {
      if (!confirm('Rotate the service token? Sessions holding the current token will lose API access until they relaunch.')) return;
      const display = document.getElementById('gsTokenDisplay');
      const data = await apiMutate('/api/service-token/rotate', 'POST', {});
      if (data && data.token) {
        state.config.serviceTokenConfigured = true;
        display.textContent = data.token;
      } else {
        display.textContent = api.lastError || 'Rotate failed';
      }
      display.style.display = '';
    });
  }

  document.getElementById('globalSettingsModal').classList.add('open');
}

/**
 * Close the global settings modal without saving.
 */
function closeGlobalSettings() {
  document.getElementById('globalSettingsModal').classList.remove('open');
  // The modal is hidden, not removed. A helper token still on screen must not
  // stay in the page behind it (#2031).
  if (typeof window.tcForgetOperatorBridge === 'function') {
    window.tcForgetOperatorBridge(document.getElementById('gsOperatorBridgeSection'));
  }
  // #3420: closing (or saving, which calls this) from a route Settings was
  // opened OVER restores that exact route instead of dropping to bare —
  // v6 Fleet View (or wherever the operator was) stays put with zero
  // reload, since replaceState alone fires no hashchange/navigation.
  if (_gsReturnHash) {
    if (window.location.hash !== _gsReturnHash && typeof window.history.replaceState === 'function') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search + _gsReturnHash);
    }
    _gsReturnHash = '';
    return;
  }
  // #3319: drop the deep-link hash on close, same as it was never opened —
  // leaving it would make a page reload (or a bookmark/share of the URL)
  // silently reopen Global Settings to whatever category was last shown.
  if (_gsActiveCategoryFromHash() && typeof window.history.replaceState === 'function') {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

// #3319: the full-screen Global Settings workspace's own 6 categories, the
// rail/search/deep-link machinery that switches between them. The category
// NAMES here are the single source of truth — the rail buttons in
// public/index.html and every `data-gs-category` on a `<section>` inside
// openGlobalSettings()'s own template must each name one of these exactly.
const GS_CATEGORIES = ['general', 'storage', 'engines', 'security', 'backups', 'bridge'];
const GS_HASH_PREFIX = '#settings/';
let gsActiveCategory = 'general';
// #3420: the route Global Settings was opened OVER, when that route is not
// itself a #settings/* deep link (e.g. #v6, #conversation/...) -- captured
// so _gsShowCategory never clobbers it and closeGlobalSettings/
// saveGlobalSettings (which calls close) can restore it, keeping the
// operator in v6 Fleet View with zero reload rather than dropping back to
// Classic View.
let _gsReturnHash = '';

/** Which Global Settings category a deep-link hash names, or null (#3319). */
function _gsActiveCategoryFromHash() {
  const h = window.location.hash || '';
  if (!h.startsWith(GS_HASH_PREFIX)) return null;
  const cat = h.slice(GS_HASH_PREFIX.length);
  return GS_CATEGORIES.includes(cat) ? cat : null;
}

/**
 * Show every `<section data-gs-category="category">` (there can be more
 * than one — `backups` and `security` each span two non-adjacent blocks of
 * the original modal's own field order) and hide every other category's
 * sections; mark the matching rail button active; reflect the choice in
 * the URL hash via `replaceState` (never `pushState` — one click per
 * category in Back/Forward history would be surprising, not useful)
 * (#3319).
 * @param {string} category
 */
function _gsShowCategory(category) {
  const cat = GS_CATEGORIES.includes(category) ? category : 'general';
  gsActiveCategory = cat;
  const search = document.getElementById('gsSearchFilter');
  if (search) search.value = ''; // switching category clears an active search so the two controls never fight over what's on screen
  _gsSetSearchEmptyState(false); // #3664: a direct rail click always leaves search mode, empty-state included
  document.querySelectorAll('.gs-category-section').forEach((section) => {
    section.hidden = section.getAttribute('data-gs-category') !== cat;
  });
  // A search hides single rows, so leaving it has to bring them back (#3486).
  document.querySelectorAll('.gs-category-section .form-group').forEach((group) => _gsSearchHides(group, false));
  document.querySelectorAll('.gs-category-rail-item').forEach((item) => {
    const isActive = item.getAttribute('data-gs-category') === cat;
    item.classList.toggle('is-active', isActive);
    item.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });
  // #3420: Settings opened OVER a non-settings route (v6 Fleet View, a
  // conversation deep link, ...) must never have that route clobbered by a
  // #settings/* write -- only a page genuinely opened via a #settings/*
  // deep link gets its hash updated per category.
  if (_gsReturnHash) return;
  const next = `${GS_HASH_PREFIX}${cat}`;
  if (window.location.hash !== next && typeof window.history.replaceState === 'function') {
    window.history.replaceState(null, '', next);
  }
}

/**
 * Click wiring for the category rail (#3319). `#gsCategoryRail`'s buttons are
 * static markup in index.html, siblings of `#globalSettingsBody` rather than
 * inside it, so `openGlobalSettings()`'s `body.innerHTML = ...` never rebuilds
 * them — wired exactly once, at the bottom of this file's one-time event
 * wiring, never from inside `openGlobalSettings()` itself (that would stack a
 * fresh listener on every open, Critic cumulative review, Car V667-W1-A).
 */
function _gsWireCategoryRail() {
  document.querySelectorAll('.gs-category-rail-item').forEach((item) => {
    item.addEventListener('click', () => _gsShowCategory(item.getAttribute('data-gs-category')));
  });
}

/**
 * Show or hide the "No matching settings" empty state (#3664) — the search
 * box's own feedback for a query that matched nothing, so a zero-match
 * query is never indistinguishable from a render failure.
 * @param {boolean} show
 */
function _gsSetSearchEmptyState(show) {
  const el = document.getElementById('gsSearchEmptyState');
  if (el) el.hidden = !show;
}

/**
 * Hide a settings row for a search, or bring back one a search hid. A row that
 * was hidden for a reason of its own, like the closed Live-Switch panel under a
 * retired model, stays as it is (#3486).
 * @param {HTMLElement} group
 * @param {boolean} hide
 * @returns {void}
 */
function _gsSearchHides(group, hide) {
  if (hide && !group.hidden) group.dataset.gsSearchHid = '1';
  else if (hide || !group.dataset.gsSearchHid) return;
  else delete group.dataset.gsSearchHid;
  group.hidden = hide;
}

/**
 * A non-empty query searches every category at once (#3319): each
 * `.form-group` whose own text matches stays visible, every other one
 * hides, and a category section with at least one visible match reveals
 * itself regardless of the rail's own current selection — so finding a
 * setting never first requires guessing which category it lives in. An
 * empty query reverts to the plain single-category view the rail controls.
 *
 * #3664: a query matching a CATEGORY's own rail label (e.g. "backup"
 * against "Backups & Maintenance") is checked first and, if found, wins
 * outright — showing only that one category and marking its rail item
 * active, exactly as clicking it would. Searching a section TITLE is how
 * an operator actually tries to navigate ("take me to Engines & Quotas"),
 * and the plain per-field scan below has no concept of a title at all: it
 * only ever matches `.form-group` text, so a query that is itself a
 * category's name but happens to also appear in an unrelated field's
 * prose elsewhere (`backup` inside Bridge & Notifications' own hint text)
 * would otherwise reveal that unrelated category too, with every rail
 * highlight removed (see below) and nothing to show which one the
 * operator actually meant. Deliberately does NOT call {@link
 * _gsShowCategory}: that clears the search box itself, which would wipe
 * out the very query the operator is still typing.
 * @param {string} query
 */
function _gsApplySearchFilter(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) { _gsShowCategory(gsActiveCategory); return; }

  const railItems = Array.from(document.querySelectorAll('.gs-category-rail-item'));
  const titleMatch = railItems.find((item) => String(item.textContent || '').toLowerCase().includes(q));
  if (titleMatch) {
    const cat = titleMatch.getAttribute('data-gs-category');
    gsActiveCategory = cat;
    document.querySelectorAll('.gs-category-section').forEach((section) => {
      section.hidden = section.getAttribute('data-gs-category') !== cat;
      section.querySelectorAll('.form-group').forEach((group) => _gsSearchHides(group, false));
    });
    railItems.forEach((item) => {
      const isActive = item === titleMatch;
      item.classList.toggle('is-active', isActive);
      item.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });
    _gsSetSearchEmptyState(false);
    return;
  }

  let anyMatchAtAll = false;
  document.querySelectorAll('.gs-category-section').forEach((section) => {
    let anyMatch = false;
    section.querySelectorAll('.form-group').forEach((group) => {
      _gsSearchHides(group, !group.textContent.toLowerCase().includes(q));
      if (!group.hidden) anyMatch = true;
    });
    section.hidden = !anyMatch;
    if (anyMatch) anyMatchAtAll = true;
  });
  railItems.forEach((item) => {
    item.classList.remove('is-active');
    item.setAttribute('aria-pressed', 'false');
  });
  _gsSetSearchEmptyState(!anyMatchAtAll);
}

/** Input wiring for the search box (#3319), wired exactly once — same reason and same place as `_gsWireCategoryRail`. */
function _gsWireSearchFilter() {
  const search = document.getElementById('gsSearchFilter');
  if (search) search.addEventListener('input', () => _gsApplySearchFilter(search.value));
}

/**
 * Save global settings from the modal form.
 */
async function saveGlobalSettings() {
  const intervalSec = parseInt(document.getElementById('gsPortScannerInterval').value, 10);
  const intervalMs = (isNaN(intervalSec) ? 60 : Math.min(600, Math.max(10, intervalSec))) * 1000;

  // #3319/#3318: clamp defensively even though the input's own min/max
  // already constrain it in a compliant browser — a manually-typed
  // out-of-range value before blur, or a non-numeric paste, must not reach
  // the PATCH body unclamped.
  const storageThresholdEl = document.getElementById('gsStorageWarningThresholdPct');
  const storageThresholdRaw = storageThresholdEl ? parseInt(storageThresholdEl.value, 10) : NaN;
  const storageThresholdPct = Math.min(98, Math.max(50, isNaN(storageThresholdRaw) ? 85 : storageThresholdRaw));

  const patch = {
    theme: document.getElementById('gsTheme').value,
    peekMode: document.getElementById('gsPeekMode').value,
    chimeMuted: document.getElementById('gsChimeMuted').checked,
    defaultEngine: document.getElementById('gsDefaultEngine').value,
    projectsDir: document.getElementById('gsProjectsDir').value.trim(),
    portScannerEnabled: document.getElementById('gsPortScannerEnabled').checked,
    portScannerIntervalMs: intervalMs,
    stripAiCoauthors: document.getElementById('gsStripAiCoauthors').checked,
    serviceTokenEnabled: document.getElementById('gsServiceTokenEnabled').checked,
    tailscaleMode: document.getElementById('gsTailscaleMode').checked,
    // #3318 (sibling car, merged after this one was originally written):
    // diskWarningThresholdPercent is the one canonical stored field;
    // storageWarningThresholdPct is PATCH /api/config's accepted alias for
    // it, but the route refuses 400 if a body names BOTH ("the same
    // setting; send only one") — sending only the canonical name here
    // avoids that refusal outright rather than relying on the alias path.
    diskWarningThresholdPercent: storageThresholdPct
  };

  // #3441 PRR-B R-Gate FINAL B2: the model/effort picker renders
  // asynchronously, after its own engine-catalog fetch (`_renderModelEffortPicker`
  // is not awaited by the modal-open sequence), so Save is reachable before
  // either select exists. Sending `null` for a select that has not rendered
  // yet would erase an existing defaultModel/defaultEffort instead of
  // leaving it alone -- only send either field once its own select exists,
  // the same "send only a real choice" reasoning the launch-mode picker
  // elsewhere in this file already applies.
  const storedDefaults = state.config || {};
  const changed = _changedModelAndEffort('gsDefault', { model: storedDefaults.defaultModel, effort: storedDefaults.defaultEffort });
  if ('model' in changed) patch.defaultModel = changed.model;
  if ('effort' in changed) patch.defaultEffort = changed.effort;

  // Send this ONLY when the operator actually moved the switch.
  //
  // Two reasons, and the second is a security bug rather than tidiness. The
  // control is locked in caddy mode, so a locked control must never write. And
  // an install still in the grace state renders this switch ON — truthfully,
  // because it really is bound wide — so unconditionally posting `.checked`
  // would record `bindAllInterfaces: true` the first time the operator saved
  // ANY unrelated setting. That converts "never chosen, and being told about it
  // loudly" into "deliberately opted in", which silences the warning forever and
  // makes a bounded exposure window unbounded, without anyone choosing it.
  //
  // Comparing against the state it was RENDERED in is what distinguishes "the
  // operator flipped this" from "the operator changed their theme".
  const bindToggle = document.getElementById('gsBindAllInterfaces');
  if (bindToggle && !bindToggle.disabled) {
    const renderedOn = bindToggle.dataset.rendered === '1';
    if (bindToggle.checked !== renderedOn) patch.bindAllInterfaces = bindToggle.checked;
  }

  const data = await apiMutate('/api/config', 'PATCH', patch);
  if (data && data.config) {
    state.config = data.config;
    applyTheme();
  }
  // #3441: an engine change can reset an incompatible defaultModel/
  // defaultEffort -- surfaced here, not silently, same reasoning as the
  // Master Settings modal's own `warnings` handling.
  if (data && Array.isArray(data.warnings) && data.warnings.length) {
    showToast(data.warnings.join(' '), 'warn', 6000);
  }
  closeGlobalSettings();
}

// ── Create Project Drawer ──

let createStep = 0;
let createData = { name: '', engine: '', defaultLaunchMode: 'default', showLaunchModePicker: true, silentPrime: true, tags: '' };

function openCreateModal() {
  createStep = 0;
  // Resolved against what is installed, not read straight from config. The
  // drawer POSTs this value, so seeding it from `config.defaultEngine`
  // short-circuited the server's resolver and created projects bound to an
  // engine the machine does not have (#707).
  const initialEngine = resolvePickerEngine(state.engines, state.config ? state.config.defaultEngine : '');
  const profile = (state.engines || []).find((e) => e.id === initialEngine);
  // #2747: seeded from the chosen engine's own profile, not a hardcoded
  // literal — see `createNext`'s step-1 branch for the re-seed on engine
  // change. #626's eyes-open guard (`showLaunchModePicker`) rides along
  // unchanged: it is a wizard-level default, not an engine one.
  const seed = tcEngineCreationDefaults(profile);
  createData = {
    name: '',
    engine: initialEngine,
    defaultLaunchMode: seed.defaultLaunchMode,
    showLaunchModePicker: seed.showLaunchModePicker,
    silentPrime: seed.silentPrime,
    _defaultsSeededFor: initialEngine,
    tags: ''
  };
  renderCreateStep();
  // Only the backdrop carries `.open` — the content's scale-in transition is
  // driven by `.modal-backdrop.open .modal-content` (#623).
  document.getElementById('createBackdrop').classList.add('open');
}

function closeCreateModal() {
  document.getElementById('createBackdrop').classList.remove('open');
}

function renderCreateStep() {
  const body = document.getElementById('createBody');
  const dots = document.querySelectorAll('#createSteps .step-dot');
  dots.forEach((d, i) => {
    d.className = 'step-dot' + (i === createStep ? ' active' : i < createStep ? ' done' : '');
  });

  if (createStep === 0) {
    document.getElementById('createTitle').textContent = 'Project Name';
    body.innerHTML = `
      <div class="form-group">
        <label class="form-label" for="createName">Name</label>
        <input type="text" class="form-input" id="createName" value="${esc(createData.name)}"
               placeholder="my-project" autocomplete="off" autocorrect="off"
               autocapitalize="off" spellcheck="false" pattern="[a-zA-Z0-9 _-]+">
        <div class="form-hint">Letters, numbers, spaces, hyphens, underscores</div>
        <div id="createNameError" class="form-error hidden" role="alert"></div>
      </div>
      <button class="btn btn-primary" style="width:100%" onclick="createNext()">Next</button>`;
    setTimeout(() => { const el = document.getElementById('createName'); if (el) el.focus(); }, 100);
  } else if (createStep === 1) {
    document.getElementById('createTitle').textContent = 'Engine';
    const engineOpts = buildEngineOptions(state.engines, createData.engine);
    body.innerHTML = `
      <div class="form-group">
        <label class="form-label" for="createEngine">Engine</label>
        <select class="form-select" id="createEngine">${engineOpts}</select>
      </div>
      <div style="display:flex;gap:8px">
        <button class="btn" style="flex:1" onclick="createBack()">Back</button>
        <button class="btn btn-primary" style="flex:1" onclick="createNext()">Next</button>
      </div>`;
  } else if (createStep === 2) {
    document.getElementById('createTitle').textContent = 'First-Session Settings';
    const profile = (state.engines || []).find(e => e.id === createData.engine);
    
    let launchModeHtml = '';
    const enabledEntries = tcHonoredLaunchModes(profile);
    if (enabledEntries.length > 0) {
      const opts = enabledEntries.map(([key, m]) =>
        `<option value="${esc(key)}" ${key === createData.defaultLaunchMode ? 'selected' : ''}>${esc(m.label || key)}${m.warning ? ' ⚠' : ''}</option>`
      ).join('');
      launchModeHtml = `
        <div class="form-group">
          <label class="form-label" for="createLaunchMode">Launch Posture</label>
          <select class="form-select" id="createLaunchMode">${opts}</select>
          <div class="form-hint">The default mode this project launches in.</div>
        </div>
        <div class="form-group">
          <label class="gs-toggle-label">
            <span>Show launch mode picker</span>
            <input type="checkbox" id="createShowLaunchPicker" ${createData.showLaunchModePicker ? 'checked' : ''}>
            <span class="toggle-switch"></span>
          </label>
          <div class="form-hint">When off, Launch skips the mode picker and starts the session directly in the default mode.</div>
        </div>`;
    }

    // Same owner as the settings modal's toggle (ADR 0013): the wizard used to
    // drop the control on an engine that cannot honor it, which reads as "this
    // engine has no such setting" to an operator who set it on another project.
    // The inert branch carries no `#createSilentPrime`, so `createNext` reads
    // nothing there — but `createData` keeps whatever was toggled on a PREVIOUS
    // engine, which is why `submitCreate` re-asks the disposition before it
    // posts rather than trusting the absence of an element.
    const silentPrimeFit = tcSettingDisposition('silentPrime', { silentPrime: createData.silentPrime },
      profile || null);
    const silentPrimeHtml = silentPrimeFit.applies
      ? `
        <div class="form-group">
          <label class="gs-toggle-label">
            <span>Silent Prime</span>
            <input type="checkbox" id="createSilentPrime" ${createData.silentPrime ? 'checked' : ''}>
            <span class="toggle-switch"></span>
          </label>
          <div class="form-hint">Skip the initial context prime prompt.</div>
        </div>`
      : `
        <div class="form-group">
          <label class="gs-toggle-label gs-toggle-label--disabled">
            <span>Silent Prime</span>
            <input type="checkbox" id="createSilentPrimeNotApplicable" disabled>
            <span class="toggle-switch"></span>
          </label>
          <div class="form-hint">${esc(silentPrimeFit.reason)}</div>
        </div>`;

    body.innerHTML = `
      <div class="form-hint">Suggested defaults for ${esc((profile && profile.name) || createData.engine)} — editable below, applied once when this project is created, and never changed automatically afterward.</div>
      ${launchModeHtml}
      ${silentPrimeHtml}
      ${!launchModeHtml ? '<div class="form-hint">This engine offers no launch postures to choose from.</div><br>' : ''}
      <div style="display:flex;gap:8px">
        <button class="btn" style="flex:1" onclick="createBack()">Back</button>
        <button class="btn btn-primary" style="flex:1" onclick="createNext()">Next</button>
      </div>`;

  } else if (createStep === 3) {
    document.getElementById('createTitle').textContent = 'Tags & Create';
    body.innerHTML = `
      <div class="form-group">
        <label class="form-label" for="createTags">Tags (optional, comma-separated)</label>
        <input type="text" class="form-input" id="createTags" value="${esc(createData.tags)}"
               placeholder="node, active" autocomplete="off">
      </div>
      <div class="form-group">
        <div style="padding:12px;background:var(--elevated-bg);border-radius:6px;font-size:13px">
          <div><strong>${esc(createData.name)}</strong></div>
          <div style="color:var(--text-muted);margin-top:4px">Engine: ${esc(createData.engine)}</div>
        </div>
      </div>
      <div id="createError" class="form-error hidden" role="alert"></div>
      <div style="display:flex;gap:8px">
        <button class="btn" style="flex:1" onclick="createBack()">Back</button>
        <button class="btn btn-primary" style="flex:1" id="createSubmitBtn" onclick="submitCreate()">Create</button>
      </div>`;
  }
}


/**
 * #2747: step 1's engine branch re-seeds First-Session Settings from the
 * newly-chosen engine's own profile, but only on an actual change — picking
 * the SAME engine again (Back then forward) never clobbers edits already
 * made on step 2. Applied once; never re-read after `submitCreate` posts it.
 */
function createNext() {
  if (createStep === 0) {
    const name = document.getElementById('createName').value.trim();
    if (!/^[a-zA-Z0-9 _-]+$/.test(name)) {
      const errEl = document.getElementById('createNameError');
      errEl.textContent = 'Invalid name. Use letters, numbers, spaces, hyphens, or underscores.';
      errEl.classList.remove('hidden');
      return;
    }
    createData.name = name;
  } else if (createStep === 1) {
    const chosen = document.getElementById('createEngine').value;
    if (createData._defaultsSeededFor !== chosen) {
      const seed = tcEngineCreationDefaults((state.engines || []).find((e) => e.id === chosen));
      Object.assign(createData, seed, { _defaultsSeededFor: chosen });
    }
    createData.engine = chosen;
  } else if (createStep === 2) {
    const modeEl = document.getElementById('createLaunchMode');
    if (modeEl) createData.defaultLaunchMode = modeEl.value;
    const showEl = document.getElementById('createShowLaunchPicker');
    if (showEl) createData.showLaunchModePicker = showEl.checked;
    const silentEl = document.getElementById('createSilentPrime');
    if (silentEl) createData.silentPrime = silentEl.checked;
  }
  createStep++;
  renderCreateStep();
}

function createBack() {
  if (createStep === 3) createData.tags = document.getElementById('createTags').value;
  createStep--;
  renderCreateStep();
}

async function submitCreate() {
  createData.tags = document.getElementById('createTags').value;
  // Eyes-open guard, client half (#626). The server refuses the combination
  // outright; asking here is what lets the operator SEE the warning they are
  // switching off, which is the entire point of the guard. Creation is where
  // the posture is established, so it is the last place it should be implicit.
  if (createData.showLaunchModePicker === false) {
    const profile = (state.engines || []).find(e => e.id === createData.engine);
    const mode = createData.defaultLaunchMode || 'default';
    const modeConfig = profile && profile.launchModes && profile.launchModes[mode];
    // Keyed to what was actually confirmed, not a sticky boolean. A failed
    // create leaves the drawer open with the flag latched, so Back → pick a
    // DIFFERENT warned mode → Create would resend a confirmation for a warning
    // the operator never saw. They did see a warning; just not this one, which
    // is the whole content of the guard.
    const confirmedFor = `${createData.engine}:${mode}`;
    if (modeConfig && modeConfig.warning && createData.confirmBypassHiddenFor !== confirmedFor) {
      // The parked body is unused on this path: the create resends through its
      // own closure over `createData`, not by mutating a PATCH body.
      openBypassHiddenModal({}, mode, modeConfig, createData.name || 'this project', async () => {
        createData.confirmBypassHiddenFor = confirmedFor;
        await submitCreate();
      });
      return;
    }
  }
  const btn = document.getElementById('createSubmitBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>';

  // Built by `tcCreateProjectBody` (api-helper.js) so the three conditionals in
  // it — which settings are sent, whether the confirmation rides along, how
  // tags split — can be run by a test rather than matched as source text.
  const result = await apiMutate('/api/projects', 'POST',
    tcCreateProjectBody(createData, state.engines));

  if (!result) {
    const errEl = document.getElementById('createError');
    errEl.textContent = api.lastError || 'Failed to create project.';
    errEl.classList.remove('hidden');
    btn.disabled = false;
    btn.textContent = 'Create';
    return;
  }

  // Show warnings from partial failures (scaffolding, git init, hooks)
  if (result.warnings && result.warnings.length > 0) {
    showToast(`Warning: ${result.warnings.join('; ')}`, 'warn', 8000);
  }

  closeCreateModal();
  await loadProjects();

  // #1304: open Settings in its draft/setup step instead of auto-launching.
  // The wizard above only asks engine/launch-mode/tags; Medusa, model/effort,
  // and Project Rules were only reachable by creating (which used to launch
  // immediately), opening Settings, changing them, then restarting the
  // session to pick up the new config. "Save & Launch" (settingsSaveLaunchBtn)
  // still routes through launchProject -- the picker when the engine offers a
  // choice, the project's own opt-out when configured -- the same #401
  // guarantee the old direct call here gave; "Save" and "Cancel" both leave
  // the project created but unlaunched, for the operator to launch later.
  openSettings(createData.name, { offerLaunch: true });
}

// ── Import Banner ──

/**
 * Render an import banner showing unregistered lease projects with details.
 * @param {object[]} importable - Array of { name, ports: [{port, service}], conflicts: [port] }
 */
function renderImportBanner(importable) {
  // Don't render duplicate banners
  if (document.getElementById('importBanner')) return;

  const banner = document.createElement('div');
  banner.id = 'importBanner';
  banner.className = 'import-banner';

  const details = importable.map(p => {
    const portList = p.ports.map(pt => `${pt.port} (${pt.service})`).join(', ');
    const conflictNote = p.conflicts.length > 0
      ? ` <span style="color:var(--error)">⚠ conflict on port${p.conflicts.length > 1 ? 's' : ''} ${p.conflicts.join(', ')}</span>`
      : '';
    // Every button receives a real JS value through `jsArg`: Import gets the
    // array of names it posts; Ignore and Not a project get the RAW name, which
    // must match the canonical form exactly (#1383).
    const nameArg = jsArg(p.name);
    return `<div class="import-banner-item">
      <strong>${esc(p.name)}</strong> — ports: ${portList}${conflictNote}
      <button class="btn btn-primary btn-small" onclick="importLeaseProjects(${jsArg([p.name])})">Import</button>
      <button class="btn btn-small" onclick="markLeaseOwnerExternal(${nameArg})" title="Record that this owner is not a TangleClaw project, such as a brew services database. Its leases stay, and this banner stops listing it on every browser.">Not a project</button>
      <button class="btn btn-small" onclick="ignoreLeaseProject(${nameArg})">Ignore</button>
    </div>`;
  }).join('');

  const allNames = importable.map(p => p.name);
  banner.innerHTML = `<div class="import-banner-header">
      <span>${importable.length} project${importable.length > 1 ? 's' : ''} found in port leases not registered in TangleClaw:</span>
      <div class="import-banner-actions">
        <button class="btn btn-primary btn-small" onclick="importLeaseProjects(${jsArg(allNames)})">Import All</button>
        <button class="btn btn-small" onclick="dismissImportBanner()">Dismiss</button>
      </div>
    </div>
    ${details}`;

  const toolbar = document.querySelector('.toolbar');
  if (toolbar) {
    toolbar.parentNode.insertBefore(banner, toolbar);
  }
}

/**
 * Dismiss the import banner for this session.
 */
function dismissImportBanner() {
  const el = document.getElementById('importBanner');
  if (el) el.remove();
}

/**
 * Import lease projects by name, then refresh state.
 * @param {string[]} names - Project names to import
 */
async function importLeaseProjects(names) {
  const result = await apiMutate('/api/projects/import', 'POST', { names });
  if (result && result.warnings && result.warnings.length) {
    // Every warning is shown, including "directory not found". Those names
    // used to be silently added to the ignore list, which hid the one warning
    // that says the owner may not be a project at all — and hid the banner row
    // whose "Not a project" button records that (#1381). Import no longer
    // deletes their leases, so the row stays until the operator decides.
    // Was console-only once, which meant a skipped import was invisible to
    // anyone not holding devtools open. The toast is the surface the operator has.
    showToast(`Import warning: ${result.warnings.join('; ')}`, 'warn', 6000);
  }
  dismissImportBanner();
  await loadProjects();
  // Re-check in case some remain
  checkPortImports();
}

/**
 * Show a message in the page toast, which is `role="alert"`, so a screen
 * reader announces it as well as showing it.
 *
 * This is the only writer of the toast on the dashboard. The page has one
 * toast element, so each message replaces the one before it: the earlier
 * message's timer is cancelled and anything it added (a button, a note) is
 * removed, so no timer can hide a message it was not set for and no control
 * outlives its message. The timer and the added nodes are kept on the element
 * itself rather than in module state, and a timed message hides itself without
 * calling out, so the function can be lifted alone.
 * @param {string} text - Message text
 * @param {'ok'|'warn'} kind - Toast style
 * @param {number} [ms] - How long it stays visible; 0 or absent leaves it up
 *   until the next message replaces it
 * @param {object} [opts]
 * @param {boolean} [opts.sticky] - Stays until dismissed or replaced, with a
 *   Dismiss button; Escape while focus is in the message dismisses it too.
 *   `ms` is ignored.
 * @param {function(HTMLElement): (Node|null)} [opts.action] - Adds to the
 *   message after its text; returns what it added, so it is removed with the message
 */
function showToast(text, kind, ms, opts) {
  const t = document.getElementById('toast');
  if (!t) return;
  const o = opts || {};
  if (t._tcHideTimer) clearTimeout(t._tcHideTimer);
  t._tcHideTimer = null;
  for (const node of t._tcAdded || []) node.remove();
  t.textContent = text;
  t.className = `toast toast-${kind} visible`;
  const added = [];
  if (typeof o.action === 'function') {
    const node = o.action(t);
    if (node) added.push(node);
  }
  if (o.sticky) {
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'btn btn-small toast-action';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => hideToast());
    t.appendChild(dismiss);
    added.push(dismiss);
    if (!t._tcEscapeWired) {
      t._tcEscapeWired = true;
      t.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && t._tcSticky) hideToast();
      });
    }
  }
  t._tcAdded = added;
  t._tcSticky = Boolean(o.sticky);
  if (!o.sticky && ms > 0) {
    t._tcHideTimer = setTimeout(() => {
      t._tcHideTimer = null;
      t.classList.remove('visible');
      for (const node of added) node.remove();
      t._tcAdded = null;
    }, ms);
  }
}

/**
 * Hide the page toast and remove what its message added, so nothing
 * focusable stays in a message that has moved off screen.
 * @param {string} [only] - Hide a message with exactly this text and no other,
 *   for a caller whose own message may have been replaced meanwhile (#4418)
 */
function hideToast(only) {
  const t = document.getElementById('toast');
  if (!t || (only !== undefined && t.textContent !== only)) return;
  if (t._tcHideTimer) clearTimeout(t._tcHideTimer);
  t._tcHideTimer = null;
  t.classList.remove('visible');
  for (const node of t._tcAdded || []) node.remove();
  t._tcAdded = null;
  t._tcSticky = false;
}

/**
 * Tell the operator why an owner-kind change was refused (#1915). The server
 * names the reason (the lease was released meanwhile, or the kind is bad), and
 * without this the button simply did nothing.
 * @param {string} name - Owner name as it appears on the leases
 * @param {string} what - What the click tried to record, e.g. `not a project`
 */
function showOwnerKindRefusal(name, what) {
  showToast(`Could not mark "${name}" as ${what}: ${api.lastError || 'the server refused'}`, 'warn', 6000);
}

/**
 * Record that a lease owner is not a TangleClaw project (#1381), then refresh.
 * The server keeps every lease under the name and marks it `external`, which
 * the banner and the boot orphan sweep both honour.
 * @param {string} name - Owner name as it appears on the leases
 */
async function markLeaseOwnerExternal(name) {
  const result = await apiMutate('/api/ports/owner-kind', 'POST', { project: name, ownerKind: 'external' });
  if (!result) {
    showOwnerKindRefusal(name, 'not a project');
    return;
  }
  dismissImportBanner();
  await loadPorts();
  checkPortImports();
}

/**
 * Undo the "Not a project" mark (#1768): record that a lease owner IS a
 * TangleClaw project again, for every lease under the name, then refresh the
 * panel and re-check the import banner, which offers the owner again.
 * @param {string} name - Owner name as it appears on the leases
 */
async function markLeaseOwnerProject(name) {
  const result = await apiMutate('/api/ports/owner-kind', 'POST', { project: name, ownerKind: 'project' });
  if (!result) {
    showOwnerKindRefusal(name, 'a project');
    return;
  }
  await loadPorts();
  checkPortImports();
}

// ── Groups Panel ──

/**
 * Toggle the groups panel open/closed from the dashboard bar.
 */
function toggleGroups() {
  state.groupsOpen = !state.groupsOpen;
  const panel = document.getElementById('groupsPanel');
  const toggle = document.getElementById('groupsToggle');
  panel.classList.toggle('open', state.groupsOpen);
  toggle.classList.toggle('active', state.groupsOpen);
  toggle.setAttribute('aria-expanded', state.groupsOpen);
}

/**
 * Render the groups panel content.
 */
function renderGroups() {
  const panel = document.getElementById('groupsPanel');
  // Captured BEFORE anything renders (#2092): a focused Remove
  // member/doc button lives inside a group's content div, which this
  // function is about to replace with a "Loading details..." placeholder —
  // destroying the button and moving focus to <body> synchronously, well
  // before loadGroupDetail's async fetch resolves and rebuilds that content
  // with the real buttons again. By then document.activeElement is already
  // <body>, so loadGroupDetail's OWN renderKeepingFoldFocus call has nothing
  // left to capture. Hand this key through instead of relying on it to
  // re-read activeElement at a point where the real answer is already gone.
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const pendingFoldKey = active && panel && panel.contains(active) && active.dataset
    ? active.dataset.foldKey : undefined;
  // Each pass gets its own generation, so a loadGroupDetail call
  // this pass starts can tell whether a LATER renderGroups() pass has since
  // superseded it by the time its fetch resolves.
  const myGroupsGen = ++groupsRenderGeneration;

  if (state.groups.length === 0) {
    panel.innerHTML = `<div class="groups-empty">
      No project groups yet
      <button class="btn btn-small btn-primary" data-fold-key="new-group" onclick="openGroupModal()" style="margin-left:8px">+ New Group</button>
    </div>`;
    return;
  }

  // Default all groups to open if not yet set
  for (const group of state.groups) {
    if (!(group.id in state.groupItemsOpen)) {
      state.groupItemsOpen[group.id] = false;
    }
  }

  let html = `<div class="groups-header-actions">
    <button class="btn btn-small btn-primary" data-fold-key="new-group" onclick="openGroupModal()">+ New Group</button>
  </div>`;

  for (const group of state.groups) {
    const isOpen = state.groupItemsOpen[group.id] === true;
    const arrowClass = isOpen ? 'arrow open' : 'arrow';
    const contentClass = isOpen ? 'group-item-content open' : 'group-item-content';

    html += `<div class="group-item">`;
    html += `<div class="toggle-row">
      <button type="button" class="toggle-btn group-item-toggle" aria-expanded="${isOpen}" data-fold-key="${esc(group.id)}" onclick="toggleGroupItem(${jsArg(group.id)}, this)">
        <span class="${arrowClass}">&#9660;</span>
        <span class="group-item-name">${esc(group.name)}</span>
        <span class="group-item-meta">${group.memberCount || 0} project${(group.memberCount || 0) !== 1 ? 's' : ''}, ${group.docCount || 0} doc${(group.docCount || 0) !== 1 ? 's' : ''}</span>
      </button>
      <button type="button" class="btn btn-compact btn-icon-tiny" data-fold-key="edit-group-${esc(group.id)}" onclick="openGroupModal(${jsArg(group.id)})" title="Edit group" aria-label="Edit group ${esc(group.name)}">&#9998;</button>
    </div>`;
    html += `<div class="${contentClass}">`;
    if (group.description) {
      html += `<div class="group-item-desc">${esc(group.description)}</div>`;
    }
    html += `<div class="group-item-loading">Loading details...</div>`;
    html += '</div></div>';
  }

  panel.innerHTML = html;

  // Load details for open groups
  for (const group of state.groups) {
    if (state.groupItemsOpen[group.id]) {
      loadGroupDetail(group.id, pendingFoldKey, myGroupsGen);
    }
  }
}

/**
 * Toggle a group item open/closed and load its details.
 * @param {string} groupId
 * @param {HTMLElement} [button] - The toggle that was pressed; folded in place when given.
 * @returns {void}
 */
function toggleGroupItem(groupId, button) {
  const open = !state.groupItemsOpen[groupId];
  state.groupItemsOpen[groupId] = open;
  if (!foldToggleInPlace(button, open)) {
    renderGroups();
    return;
  }
  if (open) loadGroupDetail(groupId);
}

/**
 * Load group details (members + docs) and render inline.
 * @param {string} groupId
 * @param {string|undefined} [pendingFoldKey] - A fold key `renderGroups()`
 *   captured before replacing this group's content with a "Loading
 *   details..." placeholder (#2092) — by the time this function's
 *   own fetch resolves, the real focus is already gone, so it restores from
 *   this instead of re-reading `document.activeElement`.
 * @param {number|undefined} [renderGeneration] - The `renderGroups()` pass
 *   that started this call (#2092). If a later pass has since
 *   superseded it, `pendingFoldKey` is stale and must not be honored.
 */
async function loadGroupDetail(groupId, pendingFoldKey, renderGeneration) {
  const data = await api(`/api/groups/${groupId}`);
  if (!data) return;

  // Find the content div for this group
  const items = document.querySelectorAll('.group-item');
  for (const item of items) {
    const toggle = item.querySelector('.group-item-toggle');
    if (!toggle) continue;
    const nameEl = toggle.querySelector('.group-item-name');
    // Match by group name since IDs aren't on DOM elements
    const group = state.groups.find(g => g.id === groupId);
    if (!group || !nameEl || nameEl.textContent !== group.name) continue;

    const content = item.querySelector('.group-item-content');
    if (!content) break;

    let html = '';
    if (data.description) {
      html += `<div class="group-item-desc">${esc(data.description)}</div>`;
    }
    if (data.sharedDir) {
      html += `<div class="group-item-desc" data-tc-private style="font-family:monospace;font-size:0.85em;opacity:0.7">${esc(data.sharedDir)}</div>`;
    }

    // Members
    html += `<div class="group-detail-label">Members</div>`;
    if (data.members && data.members.length > 0) {
      html += `<div class="group-members-inline">`;
      for (const m of data.members) {
        html += `<div class="group-member-row">
          <span class="group-member-name">${esc(m.name)}</span>
          <button class="btn btn-compact btn-icon-tiny btn-danger-subtle" data-fold-key="remove-member-${esc(groupId)}-${m.id}" onclick="event.stopPropagation(); removeGroupMember(${jsArg(groupId)}, ${m.id})" title="Remove from group">&times;</button>
        </div>`;
      }
      html += `</div>`;
    } else {
      html += `<div class="group-empty-hint">No members</div>`;
    }

    // Docs
    html += `<div class="group-detail-label" style="margin-top:8px">Shared Documents</div>`;
    if (data.docs && data.docs.length > 0) {
      html += `<div class="group-docs-inline">`;
      for (const doc of data.docs) {
        const lockHtml = doc.lock
          ? `<span class="doc-lock-indicator locked" title="Locked by ${esc(doc.lock.lockedByProject)}">&#128274;</span>`
          : `<span class="doc-lock-indicator" title="Unlocked">&#128275;</span>`;
        html += `<div class="group-doc-row">
          ${lockHtml}
          <span class="group-doc-name">${esc(doc.name)}</span>
          <span class="group-doc-mode badge">${esc(doc.injectMode)}</span>
          ${doc.injectIntoConfig ? '<span class="group-doc-inject badge badge-engine">inject</span>' : ''}
          <button class="btn btn-compact btn-icon-tiny btn-danger-subtle" data-fold-key="remove-doc-${esc(doc.id)}" onclick="event.stopPropagation(); removeSharedDoc(${jsArg(doc.id)})" title="Remove document">&times;</button>
        </div>`;
      }
      html += `</div>`;
    } else {
      html += `<div class="group-empty-hint">No shared documents</div>`;
    }

    // This content div's own innerHTML replace happens after renderGroups()'s
    // synchronous render already returned -- its Remove buttons (#2092) exist
    // only from this point on. Re-reading document.activeElement here would
    // be too late on its own: renderGroups() already replaced this
    // button with a "Loading details..." placeholder, so by now focus has
    // already moved to <body>. pendingFoldKey is what renderGroups() captured
    // BEFORE that happened, threaded through for exactly this moment -- but
    // only while this is still the latest renderGroups() pass: a
    // newer pass means this key is stale, so fall back to the normal
    // activeElement-based read instead of forcing a now-outdated intent.
    const effectiveFoldKey = renderGeneration === groupsRenderGeneration ? pendingFoldKey : undefined;
    renderKeepingFoldFocus(content, () => { content.innerHTML = html; }, effectiveFoldKey);
    break;
  }
}

/**
 * Remove a member from a group.
 * @param {string} groupId
 * @param {number} projectId
 */
async function removeGroupMember(groupId, projectId) {
  await apiMutate(`/api/groups/${groupId}/members/${projectId}`, 'DELETE', {});
  await loadGroups();
  await loadProjects();
}

/**
 * Remove a shared document registration.
 * @param {string} docId
 */
async function removeSharedDoc(docId) {
  await apiMutate(`/api/shared-docs/${docId}`, 'DELETE', {});
  await loadGroups();
}

// ── Group Modal ──

let groupEditId = null;

/**
 * Open the group modal for create or edit.
 * @param {string} [groupId] - If provided, opens in edit mode
 */
async function openGroupModal(groupId) {
  groupEditId = groupId || null;
  const isEdit = !!groupId;

  document.getElementById('groupModalTitle').textContent = isEdit ? 'Edit Group' : 'New Group';
  document.getElementById('groupSaveBtn').textContent = isEdit ? 'Save' : 'Create';
  document.getElementById('groupError').classList.add('hidden');

  // Always show members section — checkboxes of all registered projects
  const membersSection = document.getElementById('groupMembersSection');
  membersSection.classList.remove('hidden');

  // Reset shared dir fields
  document.getElementById('groupSyncStatus').classList.add('hidden');

  if (isEdit) {
    const data = await api(`/api/groups/${groupId}`);
    if (!data) return;
    document.getElementById('groupName').value = data.name || '';
    document.getElementById('groupDesc').value = data.description || '';
    document.getElementById('groupSharedDir').value = data.sharedDir || '';
    document.getElementById('groupDeleteBtn').classList.remove('hidden');

    renderGroupMembers(data.members || [], groupId);
    renderGroupReleaseOwner(data.members || [], data.releaseOwnerProjectId);

    // Show docs section (edit only — need a group to attach docs to)
    const docsSection = document.getElementById('groupDocsSection');
    docsSection.classList.remove('hidden');
    renderGroupDocs(data.docs || []);
    announceFilled(document.getElementById('groupModal'));
  } else {
    document.getElementById('groupName').value = '';
    document.getElementById('groupDesc').value = '';
    document.getElementById('groupSharedDir').value = '';
    document.getElementById('groupDeleteBtn').classList.add('hidden');
    document.getElementById('groupDocsSection').classList.add('hidden');
    document.getElementById('groupReleaseOwnerSection').classList.add('hidden');

    // Show all projects unchecked for new group
    renderGroupMembers([], null);
  }

  document.getElementById('groupModal').classList.add('open');
  setTimeout(() => document.getElementById('groupName').focus(), 100);
}

/**
 * Render member checkboxes for group edit.
 * @param {object[]} currentMembers - Current group members
 * @param {string} groupId
 */
function renderGroupMembers(currentMembers, groupId) {
  const list = document.getElementById('groupMembersList');
  const memberIds = new Set(currentMembers.map(m => m.id));

  const registeredProjects = state.projects.filter(p => p.registered !== false);
  if (registeredProjects.length === 0) {
    list.innerHTML = '<div class="group-empty-hint">No projects available</div>';
    return;
  }

  list.innerHTML = registeredProjects.map(p => {
    const checked = memberIds.has(p.id) ? 'checked' : '';
    if (groupId) {
      // Edit mode — toggle membership immediately via API
      return `<label class="group-member-check">
        <input type="checkbox" ${checked} onchange="toggleGroupMembership(${jsArg(groupId)}, ${p.id}, this.checked)">
        <span>${esc(p.name)}</span>
      </label>`;
    } else {
      // Create mode — just checkboxes, saved on group create
      return `<label class="group-member-check">
        <input type="checkbox" ${checked} data-project-id="${p.id}">
        <span>${esc(p.name)}</span>
      </label>`;
    }
  }).join('');
}

/**
 * Render the release-authority select in the group edit modal (#1697).
 * Hidden when the group has no members — there is nothing to hold
 * authority yet.
 * @param {object[]} currentMembers - Current group members ({id, name})
 * @param {number|null} releaseOwnerProjectId - The group's current owner, if any
 */
function renderGroupReleaseOwner(currentMembers, releaseOwnerProjectId) {
  const section = document.getElementById('groupReleaseOwnerSection');
  const select = document.getElementById('groupReleaseOwnerSelect');
  if (currentMembers.length === 0) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  const options = ['<option value="">— none —</option>']
    .concat(currentMembers.map(m => `<option value="${m.id}"${m.id === releaseOwnerProjectId ? ' selected' : ''}>${esc(m.name)}</option>`));
  select.innerHTML = options.join('');
}

/**
 * Transfer (or clear) a group's release authority (#1697).
 * @param {string} value - The selected project id, or '' to clear
 */
async function setGroupReleaseOwner(value) {
  if (!groupEditId) return;
  const releaseOwnerProjectId = value === '' ? null : Number(value);
  await apiMutate(`/api/groups/${groupEditId}`, 'PUT', { releaseOwnerProjectId });
}

/**
 * Render shared docs list in group edit modal.
 * @param {object[]} docs
 */
function renderGroupDocs(docs) {
  const list = document.getElementById('groupDocsList');
  if (docs.length === 0) {
    list.innerHTML = '<div class="group-empty-hint">No shared documents registered</div>';
    return;
  }
  list.innerHTML = docs.map(doc => {
    const lockIcon = doc.lock ? '&#128274;' : '&#128275;';
    return `<div class="group-doc-edit-row">
      <span>${lockIcon}</span>
      <span class="group-doc-name">${esc(doc.name)}</span>
      <span class="badge">${esc(doc.injectMode)}</span>
      <button class="btn btn-compact btn-icon-tiny btn-danger-subtle" onclick="deleteDocFromModal(${jsArg(doc.id)})" title="Remove">&times;</button>
    </div>`;
  }).join('');
}

/**
 * Toggle a project's membership in a group.
 * @param {string} groupId
 * @param {number} projectId
 * @param {boolean} add
 */
async function toggleGroupMembership(groupId, projectId, add) {
  if (add) {
    await apiMutate(`/api/groups/${groupId}/members`, 'POST', { projectId });
  } else {
    await apiMutate(`/api/groups/${groupId}/members/${projectId}`, 'DELETE', {});
  }
  // Refresh the release-owner select: membership (and possibly ownership,
  // if the removed member held it — #1697) just changed. The group modal
  // may have closed, or switched to a different group, while these awaits
  // were in flight (same class of staleness as #2121/#2092) — only render
  // into it if it's still showing the group this toggle was for.
  if (groupEditId !== groupId) return;
  const data = await api(`/api/groups/${groupId}`);
  if (groupEditId === groupId && data) renderGroupReleaseOwner(data.members || [], data.releaseOwnerProjectId);
}

/**
 * Delete a shared doc from within the group edit modal, then refresh.
 * @param {string} docId
 */
async function deleteDocFromModal(docId) {
  await apiMutate(`/api/shared-docs/${docId}`, 'DELETE', {});
  if (groupEditId) {
    const data = await api(`/api/groups/${groupEditId}`);
    if (data) renderGroupDocs(data.docs || []);
  }
}

/**
 * Close the group modal.
 */
function closeGroupModal() {
  document.getElementById('groupModal').classList.remove('open');
  groupEditId = null;
}

/**
 * Save (create or update) a group.
 */
async function saveGroup() {
  let name = document.getElementById('groupName').value.trim();
  const description = document.getElementById('groupDesc').value.trim();

  // Auto-generate name from selected members if blank
  if (!name) {
    const checked = document.querySelectorAll('#groupMembersList input[type="checkbox"]:checked');
    const names = [];
    checked.forEach(cb => {
      const label = cb.closest('label');
      if (label) {
        const span = label.querySelector('span');
        if (span) names.push(span.textContent.trim());
      }
    });
    if (names.length === 0) {
      document.getElementById('groupError').textContent = 'Select at least one member or enter a name';
      document.getElementById('groupError').classList.remove('hidden');
      return;
    }
    name = names.length <= 3
      ? names.join(' + ')
      : names.slice(0, 2).join(' + ') + ` +${names.length - 2} more`;
  }

  const sharedDir = document.getElementById('groupSharedDir').value.trim();
  const body = { name, description: description || null, sharedDir: sharedDir || null };
  let result;

  if (groupEditId) {
    result = await apiMutate(`/api/groups/${groupEditId}`, 'PUT', body);
  } else {
    result = await apiMutate('/api/groups', 'POST', body);
  }

  if (!result) {
    document.getElementById('groupError').textContent = api.lastError || 'Save failed.';
    document.getElementById('groupError').classList.remove('hidden');
    return;
  }

  // On create, add checked members
  if (!groupEditId && result.id) {
    const checkboxes = document.querySelectorAll('#groupMembersList input[data-project-id]:checked');
    for (const cb of checkboxes) {
      const projectId = parseInt(cb.dataset.projectId, 10);
      await apiMutate(`/api/groups/${result.id}/members`, 'POST', { projectId });
    }
  }

  closeGroupModal();
  await loadGroups();
  await loadProjects();
}

/**
 * Open the delete group confirmation modal.
 */
function openGroupDeleteConfirm() {
  if (!groupEditId) return;
  const group = state.groups.find(g => g.id === groupEditId);
  document.getElementById('groupDeleteText').textContent =
    `Delete group "${group ? group.name : ''}"? This removes all member associations and shared document registrations. Project files are not affected.`;
  document.getElementById('groupDeleteModal').classList.add('open');
}

/**
 * Close the delete group confirmation modal.
 */
function closeGroupDeleteConfirm() {
  document.getElementById('groupDeleteModal').classList.remove('open');
}

/**
 * Confirm group deletion.
 */
async function confirmGroupDelete() {
  if (!groupEditId) return;
  await apiMutate(`/api/groups/${groupEditId}`, 'DELETE', {});
  closeGroupDeleteConfirm();
  closeGroupModal();
  await loadGroups();
  await loadProjects();
}

/**
 * Sync shared docs from the group's shared directory.
 */
async function syncGroupDir() {
  if (!groupEditId) {
    const statusEl = document.getElementById('groupSyncStatus');
    statusEl.textContent = 'Save the group first, then sync.';
    statusEl.classList.remove('hidden');
    return;
  }
  const statusEl = document.getElementById('groupSyncStatus');
  statusEl.textContent = 'Syncing...';
  statusEl.classList.remove('hidden');

  // Save sharedDir first if changed
  const sharedDir = document.getElementById('groupSharedDir').value.trim();
  if (sharedDir) {
    await apiMutate(`/api/groups/${groupEditId}`, 'PUT', { sharedDir });
  }

  const result = await apiMutate(`/api/groups/${groupEditId}/sync`, 'POST', {});
  if (!result) {
    statusEl.textContent = api.lastError || 'Sync failed.';
    return;
  }
  const parts = [];
  if (result.added && result.added.length > 0) parts.push(`${result.added.length} added`);
  if (result.skipped && result.skipped.length > 0) parts.push(`${result.skipped.length} existing`);
  if (result.errors && result.errors.length > 0) parts.push(`${result.errors.length} error(s)`);
  statusEl.textContent = parts.length > 0 ? parts.join(', ') : 'No .md files found';

  // Refresh docs list
  const data = await api(`/api/groups/${groupEditId}`);
  if (data) renderGroupDocs(data.docs || []);
}

// ── OpenClaw Connections ──

/**
 * Toggle the OpenClaw connections panel open/closed.
 *
 * Opening starts `loadOpenclawConnections()` immediately. The 30s poll would
 * otherwise leave a just-opened panel on the count-only state, and the
 * per-connection probes stay gated on `state.openclawOpen` (#3414).
 */
function toggleOpenclaw() {
  state.openclawOpen = !state.openclawOpen;
  const panel = document.getElementById('openclawPanel');
  const toggle = document.getElementById('openclawToggle');
  panel.classList.toggle('open', state.openclawOpen);
  toggle.classList.toggle('active', state.openclawOpen);
  toggle.setAttribute('aria-expanded', state.openclawOpen);
  if (state.openclawOpen === true) loadOpenclawConnections();
}

/**
 * Render the OpenClaw connections panel content.
 */
function renderOpenclawConnections() {
  const panel = document.getElementById('openclawPanel');
  if (state.openclawConnections.length === 0) {
    panel.innerHTML = `<div class="openclaw-empty">
      No OpenClaw connections
      <button class="btn btn-small btn-primary" onclick="openConnectionModal()" style="margin-left:8px">+ Add Connection</button>
      <button class="btn btn-small" onclick="openOpenclawSetupModal()" style="margin-left:4px" title="What the + Add Connection button does, the fields it asks for, and an AI-agent setup prompt">Read Me</button>
    </div>`;
    return;
  }

  let html = `<div class="openclaw-header-actions">
    <button class="btn btn-small btn-primary" onclick="openConnectionModal()">+ Add Connection</button>
    <button class="btn btn-small" onclick="openOpenclawSetupModal()" title="What the + Add Connection button does, the fields it asks for, and an AI-agent setup prompt">Read Me</button>
  </div>`;

  for (const conn of state.openclawConnections) {
    const isOpen = state.openclawItemsOpen[conn.id] === true;
    const arrowClass = isOpen ? 'arrow open' : 'arrow';
    const contentClass = isOpen ? 'oc-item-content open' : 'oc-item-content';
    // #459: the "engine" badge is gone — connections are no longer offered
    // as project engines; the top-bar OpenClaw panel is the access surface.
    const engineBadge = '';

    html += `<div class="oc-item">`;
    html += `<div class="toggle-row">
      <button type="button" class="toggle-btn oc-item-toggle" aria-expanded="${isOpen}" data-fold-key="${esc(conn.id)}" onclick="toggleOpenclawItem(${jsArg(conn.id)}, this)">
        <span class="${arrowClass}">&#9660;</span>
        <span class="oc-item-name">${esc(conn.name)}</span>
        ${engineBadge}
        <span class="oc-item-meta"><span data-tc-private>${esc(conn.host)}</span>:${conn.port}</span>
      </button>
      <button type="button" class="btn btn-compact btn-icon-tiny" data-fold-key="edit-conn-${esc(conn.id)}" onclick="openConnectionModal(${jsArg(conn.id)})" title="Edit connection" aria-label="Edit connection ${esc(conn.name)}">&#9998;</button>
    </div>`;
    html += `<div class="${contentClass}">`;
    html += `<div class="oc-detail-grid">
      <span class="oc-detail-label">Host</span><span class="oc-detail-value" data-tc-private>${esc(conn.host)}</span>
      <span class="oc-detail-label">Port</span><span class="oc-detail-value">${conn.port}</span>
      <span class="oc-detail-label">SSH User</span><span class="oc-detail-value" data-tc-private>${esc(conn.sshUser)}</span>
      <span class="oc-detail-label">SSH Key</span><span class="oc-detail-value" data-tc-private style="font-family:monospace;font-size:0.85em">${esc(conn.sshKeyPath)}</span>
      <span class="oc-detail-label">CLI Command</span><span class="oc-detail-value" style="font-family:monospace;font-size:0.85em">${esc(conn.cliCommand || 'openclaw-cli')}</span>
      <span class="oc-detail-label">Local Port</span><span class="oc-detail-value">${conn.localPort}</span>
      ${conn.bridgePort
        ? `<span class="oc-detail-label">Bridge Port</span><span class="oc-detail-value" title="ClawBridge port (auto-allocatable — see Edit → Bridge Port)">${conn.bridgePort}</span>`
        : ''}
      <span class="oc-detail-label">Version</span>${conn.instanceDir
        ? `<span class="oc-detail-value" id="ocVer-${esc(conn.id)}" data-tc-private-title title="OpenClaw instance image tag (${esc(conn.instanceDir)}/.env)">checking…</span>`
        : `<span class="oc-detail-value oc-detail-muted" title="Set this connection's Instance Dir (Edit → Instance Dir) to read its OpenClaw image tag over SSH">Set Instance Dir to enable</span>`}
    </div>`;
    // Tunnel status + kill button
    const ts = state.openclawTunnelStatus[conn.id];
    if (ts && ts.active) {
      html += `<div class="oc-tunnel-status">
        <span class="badge badge-tunnel-active">tunnel active</span>
        <span class="oc-tunnel-detail">port ${ts.localPort}${ts.pid ? `, PID ${ts.pid}` : ''}</span>
        <button class="btn btn-small btn-danger-subtle" data-fold-key="kill-tunnel-${esc(conn.id)}" onclick="event.stopPropagation(); killOpenclawTunnel(${jsArg(conn.id)})" title="Kill SSH tunnel and release port">Kill Tunnel</button>
      </div>`;
    }

    html += `<div class="oc-actions">
      <button class="btn btn-small btn-primary" data-fold-key="web-ui-${esc(conn.id)}" onclick="event.stopPropagation(); launchOpenclawWebUI(${jsArg(conn.id)})" title="Open Web UI via tunnel">Web UI</button>
      <button class="btn btn-small" data-fold-key="ssh-${esc(conn.id)}" onclick="event.stopPropagation(); copyOpenclawSSH(${jsArg(conn.id)})" title="Copy SSH command to clipboard">SSH</button>
    </div>`;
    html += '</div></div>';
  }

  panel.innerHTML = html;

  // #296: populate each connection's OpenClaw version asynchronously (the
  // endpoint reads the instance .env over SSH; server-side cached, so repeated
  // renders are cheap). Every connection renders a Version row (#306), but only
  // those with an instanceDir have a fetchable `ocVer-<id>` value to populate —
  // the rest already show a static "Set Instance Dir to enable" hint.
  // #3414: this loop is the per-connection `/version` probe. A closed panel
  // still re-renders on the 30s poll; firing SSH here would hold a browser
  // connection for an offline host. `toggleOpenclaw` re-enters the loader,
  // which renders again once `state.openclawOpen` is true.
  if (state.openclawOpen !== true) return;
  for (const conn of state.openclawConnections) {
    if (!conn.instanceDir) continue;
    const el = document.getElementById(`ocVer-${conn.id}`);
    if (!el) continue;
    api(`/api/openclaw/connections/${encodeURIComponent(conn.id)}/version`).then((r) => {
      if (r && r.version) {
        el.textContent = r.version;
      } else {
        el.textContent = 'unknown';
        if (r && r.error) el.title = r.error;
      }
    }).catch(() => { el.textContent = 'unknown'; });
  }
}

/**
 * Toggle an OpenClaw connection item open/closed.
 * @param {string} connId
 * @param {HTMLElement} [button] - The toggle that was pressed; folded in place when given.
 * @returns {void}
 */
function toggleOpenclawItem(connId, button) {
  const open = !state.openclawItemsOpen[connId];
  state.openclawItemsOpen[connId] = open;
  if (!foldToggleInPlace(button, open)) renderOpenclawConnections();
}

/**
 * Launch OpenClaw Web UI in the viewer page.
 * @param {string} connId - Connection ID
 */
function launchOpenclawWebUI(connId) {
  window.open(`/openclaw-view/${encodeURIComponent(connId)}`, '_blank');
}

/**
 * Copy SSH command for an OpenClaw connection to clipboard.
 * @param {string} connId - Connection ID
 */
async function copyOpenclawSSH(connId) {
  const conn = state.openclawConnections.find(c => c.id === connId);
  if (!conn) return;

  const sshCmd = `ssh -i ${conn.sshKeyPath} ${conn.sshUser}@${conn.host}`;

  const ok = await tcCopyToClipboard(sshCmd);
  // On failure show the command itself so it can be hand-selected.
  showToast(ok ? `Copied: ${sshCmd}` : sshCmd, 'ok', 5000);
}

/**
 * Open the OpenClaw "Read Me" setup-guide modal — explains the + Add
 * Connection flow + the fields it asks for, and holds a copy-paste prompt
 * for an AI agent setting up an OpenClaw instance. Closed only by explicit
 * user action (Close / backdrop), never on a timer.
 */
function openOpenclawSetupModal() {
  document.getElementById('openclawSetupModal').classList.add('open');
}

/**
 * Close the OpenClaw setup-guide modal.
 */
function closeOpenclawSetupModal() {
  document.getElementById('openclawSetupModal').classList.remove('open');
}

/**
 * Copy the AI-agent setup prompt (verbatim from the modal's <pre>) to the
 * clipboard, with a toast confirmation. Single source of truth: the prompt
 * text lives in the modal markup, not duplicated here.
 */
async function copyOpenclawSetupPrompt() {
  const prompt = (document.getElementById('ocSetupPrompt')?.textContent || '').trim();
  const ok = await tcCopyToClipboard(prompt);
  showToast(ok ? 'Setup prompt copied to clipboard' : 'Copy failed — select the prompt text manually', ok ? 'ok' : 'warn', 5000);
}

/**
 * Auto-detect the connection's Instance Dir over SSH (#306-followup) using the
 * Host / SSH User / SSH Key Path already entered in the form. Fills the
 * Instance Dir input with the first candidate; surfaces a toast for the result.
 */
async function detectOcInstanceDir() {
  const host = document.getElementById('ocHost').value.trim();
  const sshUser = document.getElementById('ocSshUser').value.trim();
  const sshKeyPath = document.getElementById('ocSshKeyPath').value.trim();
  const btn = document.getElementById('ocDetectBtn');
  const input = document.getElementById('ocInstanceDir');
  const flash = (msg, kind) => showToast(msg, kind, 5000);

  if (!host || !sshUser || !sshKeyPath) {
    flash('Fill Host, SSH User, and SSH Key Path first, then Detect', 'warn');
    return;
  }

  btn.disabled = true;
  const prevLabel = btn.textContent;
  btn.textContent = 'Detecting…';
  try {
    const r = await apiMutate('/api/openclaw/detect-instance-dir', 'POST', { host, sshUser, sshKeyPath });
    if (r && Array.isArray(r.dirs) && r.dirs.length) {
      input.value = r.dirs[0];
      flash(r.dirs.length > 1
        ? `Found ${r.dirs.length} candidates — using ${r.dirs[0]}`
        : `Detected ${r.dirs[0]}`, 'ok');
    } else {
      flash((r && r.error) ? r.error : 'No OpenClaw stack found on the host', 'warn');
    }
  } catch (err) {
    flash(`Detect failed: ${err && err.message ? err.message : 'request error'}`, 'warn');
  } finally {
    btn.disabled = false;
    btn.textContent = prevLabel;
  }
}

/**
 * Kill an OpenClaw SSH tunnel with confirmation.
 * @param {string} connId - Connection ID
 */
async function killOpenclawTunnel(connId) {
  const conn = state.openclawConnections.find(c => c.id === connId);
  if (!conn) return;

  const ts = state.openclawTunnelStatus[connId];
  const detail = ts ? `Port ${ts.localPort}${ts.pid ? `, PID ${ts.pid}` : ''}` : `Port ${conn.localPort}`;

  if (!confirm(`Kill SSH tunnel for "${conn.name}"?\n\n${detail}\n\nThis will terminate the SSH process and release the port. Any active Web UI sessions using this tunnel will be ended.`)) {
    return;
  }

  const res = await tcFetch(`/api/openclaw/connections/${encodeURIComponent(connId)}/tunnel`, {
    method: 'DELETE'
  });

  if (res.ok) {
    const data = await res.json();
    showToast(`Tunnel killed${data.killedPid ? ` (PID ${data.killedPid})` : ''} — port ${data.localPort} released`, 'ok', 5000);
    delete state.openclawTunnelStatus[connId];
    renderOpenclawConnections();
  } else {
    const data = await res.json().catch(() => ({}));
    showToast(data.error || 'Failed to kill tunnel', 'warn', 5000);
  }
}

// ── OpenClaw Connection Modal ──

let ocEditId = null;

/**
 * Open the connection modal for create or edit.
 * @param {string} [connId] - If provided, opens in edit mode
 */
async function openConnectionModal(connId) {
  ocEditId = connId || null;
  const isEdit = !!connId;

  document.getElementById('openclawModalTitle').textContent = isEdit ? 'Edit Connection' : 'New Connection';
  document.getElementById('ocSaveBtn').textContent = isEdit ? 'Save' : 'Create';
  document.getElementById('ocError').classList.add('hidden');
  document.getElementById('ocTestResult').classList.add('hidden');

  if (isEdit) {
    const data = await api(`/api/openclaw/connections/${connId}`);
    if (!data) return;
    document.getElementById('ocName').value = data.name || '';
    document.getElementById('ocHost').value = data.host || '';
    document.getElementById('ocSshUser').value = data.sshUser || '';
    document.getElementById('ocPort').value = data.port || 18789;
    document.getElementById('ocSshKeyPath').value = data.sshKeyPath || '';
    // Secret token fields (#2571 / A432-R1): leave blank on edit so a save with
    // no changes preserves the stored value. Placeholder signals whether one
    // is configured, so the operator knows to fill it in only when changing it.
    const ocGatewayTokenEl = document.getElementById('ocGatewayToken');
    ocGatewayTokenEl.value = '';
    ocGatewayTokenEl.placeholder = data.hasGatewayToken
      ? '•••••••• (configured — leave blank to keep)'
      : 'Paste gateway token…';
    document.getElementById('ocCliCommand').value = data.cliCommand || 'openclaw-cli';
    document.getElementById('ocLocalPort').value = data.localPort || 18789;
    // Leave blank when bridgePort is null/0 (most non-ClawBridge connections)
    // so re-saving without touching the field doesn't re-introduce the stray
    // 3201 placeholder default (#160).
    document.getElementById('ocBridgePort').value = data.bridgePort != null && data.bridgePort !== 0 ? data.bridgePort : '';
    const ocBridgeTokenEl = document.getElementById('ocBridgeToken');
    ocBridgeTokenEl.value = '';
    ocBridgeTokenEl.placeholder = data.hasBridgeToken
      ? '•••••••• (configured — leave blank to keep)'
      : 'Paste bridge token…';
    document.getElementById('ocInstanceDir').value = data.instanceDir || '';
    document.getElementById('ocDeleteBtn').classList.remove('hidden');
    announceFilled(document.getElementById('openclawModal'));
  } else {
    document.getElementById('ocName').value = '';
    document.getElementById('ocHost').value = '';
    document.getElementById('ocSshUser').value = '';
    document.getElementById('ocPort').value = '18789';
    document.getElementById('ocSshKeyPath').value = '';
    const ocGatewayTokenNewEl = document.getElementById('ocGatewayToken');
    ocGatewayTokenNewEl.value = '';
    ocGatewayTokenNewEl.placeholder = 'Paste gateway token…';
    document.getElementById('ocCliCommand').value = 'openclaw-cli';
    // Leave blank by default: an omitted localPort makes PortHub auto-allocate
    // the first free port (#352), so a second connection can't collide on the
    // legacy 18789 default. The placeholder communicates the auto behavior.
    document.getElementById('ocLocalPort').value = '';
    // Leave blank by default: blank = no bridge port (#160). The operator
    // can type a port or the literal "auto" / press the Auto button for
    // server-side allocation (#489).
    document.getElementById('ocBridgePort').value = '';
    const ocBridgeTokenNewEl = document.getElementById('ocBridgeToken');
    ocBridgeTokenNewEl.value = '';
    ocBridgeTokenNewEl.placeholder = 'Paste bridge token…';
    document.getElementById('ocInstanceDir').value = '';
    document.getElementById('ocDeleteBtn').classList.add('hidden');
  }

  document.getElementById('openclawModal').classList.add('open');
  setTimeout(() => document.getElementById('ocName').focus(), 100);
}

/**
 * Close the connection modal.
 */
function closeConnectionModal() {
  document.getElementById('openclawModal').classList.remove('open');
  ocEditId = null;
}

/**
 * Fill the Bridge Port field with the literal "auto" (#489, OUI-2F8K) so
 * the next save asks the server to allocate a free bridge port from the
 * ClawBridge range (#352 create; idempotent on update, #483).
 */
function fillBridgePortAuto() {
  const input = document.getElementById('ocBridgePort');
  input.value = 'auto';
  input.focus();
}

/**
 * Save (create or update) an OpenClaw connection.
 */
async function saveConnection() {
  const name = document.getElementById('ocName').value.trim();
  const host = document.getElementById('ocHost').value.trim();
  const sshUser = document.getElementById('ocSshUser').value.trim();
  const sshKeyPath = document.getElementById('ocSshKeyPath').value.trim();

  if (!name || !host || !sshUser || !sshKeyPath) {
    document.getElementById('ocError').textContent = 'Name, host, SSH user, and SSH key path are required';
    document.getElementById('ocError').classList.remove('hidden');
    return;
  }

  // Bridge Port accepts blank (no bridge port, #160), a number, or the
  // literal "auto" (server-side free-port allocation — #352 create, #483
  // idempotent update; #489). Reject anything else BEFORE building the
  // body: coercing a typo to null would silently clear the stored bridge
  // port on edit and release its lease.
  const bridgeParse = tcParseBridgePort(document.getElementById('ocBridgePort').value);
  if (!bridgeParse.ok) {
    document.getElementById('ocError').textContent = bridgeParse.error;
    document.getElementById('ocError').classList.remove('hidden');
    return;
  }

  const body = {
    name,
    host,
    port: parseInt(document.getElementById('ocPort').value, 10) || 18789,
    sshUser,
    sshKeyPath,
    // Secret token fields (#2571 / A432-R1): blank on edit means "unchanged"
    // (write-only semantics). undefined keys are dropped by JSON.stringify, so
    // blank → omit → server preserves stored value; non-blank → send → update.
    // On create, blank means "no token" — store.js treats it as null either way
    // since the create path uses `|| null` (only update has write-only semantics).
    gatewayToken: (() => {
      const v = document.getElementById('ocGatewayToken').value.trim();
      return v === '' ? undefined : v;
    })(),
    cliCommand: document.getElementById('ocCliCommand').value.trim() || 'openclaw-cli',
    localPort: (() => {
      // Blank field → omit the key entirely so the server auto-allocates a free
      // port on create (#352); on edit, omitting it leaves the stored port
      // unchanged. A typed value is sent verbatim. (JSON.stringify drops
      // undefined-valued keys, so returning undefined omits localPort.)
      const raw = document.getElementById('ocLocalPort').value.trim();
      if (raw === '') return undefined;
      const parsed = parseInt(raw, 10);
      return Number.isFinite(parsed) ? parsed : undefined;
    })(),
    bridgePort: bridgeParse.value,
    bridgeToken: (() => {
      const v = document.getElementById('ocBridgeToken').value.trim();
      return v === '' ? undefined : v;
    })(),
    instanceDir: document.getElementById('ocInstanceDir').value.trim() || null
    // availableAsEngine intentionally omitted (#459): connections are no
    // longer offered as project engines. The DB column persists untouched.
  };

  let result;
  if (ocEditId) {
    result = await apiMutate(`/api/openclaw/connections/${ocEditId}`, 'PUT', body);
  } else {
    result = await apiMutate('/api/openclaw/connections', 'POST', body);
  }

  if (!result) {
    // Surface the actual server error if api.lastError captured it from the
    // JSON response (api-helper.js, PR #84 / issue #80) — covers PORT_CONFLICT,
    // CONFLICT, BAD_REQUEST, etc. Falls back to a plain "Save failed." only
    // when no error payload was returned (#83).
    const code = api.lastErrorCode ? ` (${api.lastErrorCode})` : '';
    document.getElementById('ocError').textContent = api.lastError
      ? `Save failed: ${api.lastError}${code}`
      : 'Save failed.';
    document.getElementById('ocError').classList.remove('hidden');
    return;
  }

  closeConnectionModal();
  await loadOpenclawConnections();
}

/**
 * Test an OpenClaw connection's SSH and gateway connectivity.
 */
async function testConnection() {
  const host = document.getElementById('ocHost').value.trim();
  const sshUser = document.getElementById('ocSshUser').value.trim();
  const sshKeyPath = document.getElementById('ocSshKeyPath').value.trim();

  if (!host || !sshUser || !sshKeyPath) {
    document.getElementById('ocError').textContent = 'Host, SSH user, and SSH key path are required to test';
    document.getElementById('ocError').classList.remove('hidden');
    return;
  }

  const resultEl = document.getElementById('ocTestResult');
  resultEl.textContent = 'Testing...';
  resultEl.className = 'oc-test-result oc-test-pending';

  const body = {
    host,
    sshUser,
    sshKeyPath,
    port: parseInt(document.getElementById('ocPort').value, 10) || 18789,
    localPort: parseInt(document.getElementById('ocLocalPort').value, 10) || 18789
  };

  const data = await apiMutate('/api/openclaw/test', 'POST', body);
  if (!data) {
    resultEl.textContent = `Test failed: ${api.lastError || 'unknown error'}`;
    resultEl.className = 'oc-test-result oc-test-fail';
    return;
  }

  const parts = [];
  parts.push(data.ssh ? 'SSH: OK' : 'SSH: FAIL');
  parts.push(data.gateway ? 'Gateway: OK' : 'Gateway: FAIL');
  if (data.errors && data.errors.length > 0) {
    parts.push(data.errors.join('; '));
  }

  const allOk = data.ssh && data.gateway;
  resultEl.textContent = parts.join(' — ');
  resultEl.className = `oc-test-result ${allOk ? 'oc-test-ok' : 'oc-test-fail'}`;
}

/**
 * Open the delete connection confirmation modal.
 */
function openConnectionDeleteConfirm() {
  if (!ocEditId) return;
  const conn = state.openclawConnections.find(c => c.id === ocEditId);
  document.getElementById('ocDeleteText').textContent =
    `Delete connection "${conn ? conn.name : ''}"? Any projects using it as an engine will need reconfiguration.`;
  document.getElementById('openclawDeleteModal').classList.add('open');
}

/**
 * Close the delete connection confirmation modal.
 */
function closeConnectionDeleteConfirm() {
  document.getElementById('openclawDeleteModal').classList.remove('open');
}

/**
 * Confirm connection deletion.
 */
async function confirmConnectionDelete() {
  if (!ocEditId) return;
  await apiMutate(`/api/openclaw/connections/${ocEditId}`, 'DELETE', {});
  closeConnectionDeleteConfirm();
  closeConnectionModal();
  await loadOpenclawConnections();
}

// ── Shared Doc Modal ──

let docEditGroupId = null;
let docEditId = null;

/**
 * Open the add/edit shared document modal.
 * @param {string} [groupId] - Group to add the doc to (required for new)
 * @param {string} [docId] - If editing an existing doc
 */
async function openDocModal(groupId, docId) {
  docEditGroupId = groupId || groupEditId;
  docEditId = docId || null;

  const isEdit = !!docId;
  document.getElementById('docModalTitle').textContent = isEdit ? 'Edit Document' : 'Add Shared Document';
  document.getElementById('docSaveBtn').textContent = isEdit ? 'Save' : 'Add';
  document.getElementById('docError').classList.add('hidden');

  if (isEdit) {
    const data = await api(`/api/shared-docs/${docId}`);
    if (!data) return;
    document.getElementById('docName').value = data.name || '';
    document.getElementById('docFilePath').value = data.filePath || '';
    document.getElementById('docDescription').value = data.description || '';
    document.getElementById('docInjectMode').value = data.injectMode || 'reference';
    document.getElementById('docInjectToggle').checked = data.injectIntoConfig !== false;
    announceFilled(document.getElementById('docModal'));
  } else {
    document.getElementById('docName').value = '';
    document.getElementById('docFilePath').value = '';
    document.getElementById('docDescription').value = '';
    document.getElementById('docInjectMode').value = 'reference';
    document.getElementById('docInjectToggle').checked = true;
  }

  document.getElementById('docModal').classList.add('open');
  setTimeout(() => document.getElementById('docName').focus(), 100);
}

/**
 * Close the doc modal.
 */
function closeDocModal() {
  document.getElementById('docModal').classList.remove('open');
  docEditGroupId = null;
  docEditId = null;
}

/**
 * Save (create or update) a shared document.
 */
async function saveDoc() {
  const name = document.getElementById('docName').value.trim();
  const filePath = document.getElementById('docFilePath').value.trim();

  if (!name || !filePath) {
    document.getElementById('docError').textContent = 'Name and file path are required';
    document.getElementById('docError').classList.remove('hidden');
    return;
  }

  const body = {
    name,
    filePath,
    description: document.getElementById('docDescription').value.trim() || null,
    injectMode: document.getElementById('docInjectMode').value,
    injectIntoConfig: document.getElementById('docInjectToggle').checked
  };

  let result;
  if (docEditId) {
    result = await apiMutate(`/api/shared-docs/${docEditId}`, 'PUT', body);
  } else {
    body.groupId = docEditGroupId;
    result = await apiMutate('/api/shared-docs', 'POST', body);
  }

  if (!result) {
    document.getElementById('docError').textContent = api.lastError || 'Save failed.';
    document.getElementById('docError').classList.remove('hidden');
    return;
  }

  closeDocModal();

  // Refresh group edit modal if open
  if (groupEditId) {
    const data = await api(`/api/groups/${groupEditId}`);
    if (data) renderGroupDocs(data.docs || []);
  }
  await loadGroups();
}

// ── Eval Audit Panel ──

/**
 * Toggle the Eval Audit panel open/closed.
 */
function toggleAudit() {
  state.auditOpen = !state.auditOpen;
  const panel = document.getElementById('auditPanel');
  const toggle = document.getElementById('auditToggle');
  panel.classList.toggle('open', state.auditOpen);
  toggle.classList.toggle('active', state.auditOpen);
  toggle.setAttribute('aria-expanded', state.auditOpen);
  if (state.auditOpen && !state.auditLoaded) {
    loadAuditSummaries();
  }
}

/**
 * Load audit summaries for all projects that have audit enabled.
 */
async function loadAuditSummaries() {
  state.auditLoaded = true;
  const auditProjects = state.projects.filter(p => p.evalAudit && p.evalAudit.enabled);
  if (auditProjects.length === 0) {
    renderAuditPanel();
    return;
  }

  state.auditSummaries = {};
  const summaries = await Promise.all(
    auditProjects.map(async (p) => {
      const data = await api(`/api/audit/${encodeURIComponent(p.name)}/summary`);
      return { project: p.name, summary: data, incidents: p.evalAudit.openIncidents || 0 };
    })
  );
  for (const s of summaries) {
    state.auditSummaries[s.project] = s;
  }
  renderAuditPanel();
}

/**
 * Render the Eval Audit dashboard panel.
 */
function renderAuditPanel() {
  const panel = document.getElementById('auditPanel');
  const auditProjects = state.projects.filter(p => p.evalAudit && p.evalAudit.enabled);

  if (auditProjects.length === 0) {
    // "No projects have Eval Audit enabled" was true and actionable by nobody:
    // it named a state without naming the feature, where to switch it on, or
    // why most projects cannot. #1227 read this panel, concluded the button was
    // a dead placeholder, and filed to delete a complete working feature.
    panel.innerHTML = '<div class="audit-empty">'
      + '<strong>Eval Audit scores your sessions.</strong> It grades each exchange for quality and '
      + 'raises an incident when it drops \u2014 a free structural pass, then optional LLM-judge passes '
      + 'that spend real money.'
      + '<br><br>Turn it on per project in <strong>Settings \u2192 Eval Audit</strong>. It is available on '
      + 'projects running through an OpenClaw connection, which is how scored exchanges reach '
      + 'TangleClaw; on any other engine the setting says so rather than sitting there doing nothing.'
      + '</div>';
    return;
  }

  let html = '<table class="audit-summary-table"><thead><tr><th>Project</th><th>Exchanges</th><th>Scored</th><th>Anomalies</th><th>Incidents</th></tr></thead><tbody>';
  for (const p of auditProjects) {
    const s = state.auditSummaries[p.name];
    const summary = s && s.summary ? s.summary : {};
    const incidents = p.evalAudit.openIncidents || 0;
    const incidentClass = incidents > 0 ? ' style="color:#d32f2f;font-weight:600"' : '';
    html += `<tr>
      <td>${esc(p.name)}</td>
      <td>${summary.totalExchanges || 0}</td>
      <td>${summary.scoredExchanges || 0}</td>
      <td>${summary.anomalyCount || 0}</td>
      <td${incidentClass}>${incidents}</td>
    </tr>`;
  }
  html += '</tbody></table>';
  panel.innerHTML = html;
}

// ── Fleet Recovery Panel (#2049) ──

/**
 * Toggle the fleet recovery panel open/closed.
 *
 * The panel is its own script (fleet-recovery-panel.js); a page that has not
 * loaded it opens an empty panel. Every opening hands the container to the
 * panel's mount, which decides what a reopening keeps and what it reads again.
 * @returns {void}
 */
function toggleFleetRecovery() {
  state.fleetRecoveryOpen = !state.fleetRecoveryOpen;
  const panel = document.getElementById('fleetRecoveryPanel');
  const toggle = document.getElementById('fleetRecoveryToggle');
  panel.classList.toggle('open', state.fleetRecoveryOpen);
  toggle.classList.toggle('active', state.fleetRecoveryOpen);
  toggle.setAttribute('aria-expanded', state.fleetRecoveryOpen);
  if (!state.fleetRecoveryOpen || typeof window.tcMountFleetRecovery !== 'function') return;
  window.tcMountFleetRecovery(panel, { api, apiMutate });
}

// ── Project Master (chunk G, #331) ──
// The global assistant above all projects, bounded by the operator-set access
// level on its control bar rather than by a fixed read-only rule (#755). The panel embeds the
// verified ttyd terminal stack as an iframe onto the reserved tmux session
// (lib/master.js) — the Claude Code TUI is the chat UI; there is no custom
// chat transport. Lifecycle is launch-on-first-open: opening the panel POSTs
// /api/master/ensure (idempotent — it also regenerates the master's CLAUDE.md
// identity so guide/token changes propagate) and only attaches the iframe
// once ensure succeeds, because ttyd attaches to EXISTING sessions only.

/**
 * Paint the master status dots (header button + panel row) and status text.
 * @param {string} status - 'live' | 'pending' | 'down' | '' (unknown/neutral)
 * @param {string} [text] - Status line shown in the panel row
 * @param {boolean} [showRetry] - Reveal the panel's Retry button
 */
// Declared here, ABOVE its first reader, and assigned further down where its
// dependencies exist. A `const` at the assignment site would put every reader
// between the two in a temporal dead zone: `setMasterStatus` reads it, and a
// future top-level call added anywhere above the assignment would throw at
// parse time rather than fail visibly. `let` plus the guard in each reader
// makes the ordering a non-issue instead of a rule someone has to remember.
let masterBar = null;
/** Same declare-above-first-reader reasoning as `masterBar` (#2819). */
let advisorBar = null;

function setMasterStatus(status, text, showRetry) {
  // The header BUTTON's dot stays here — it sits outside the panel and has no
  // counterpart on the session page, so it is genuinely dashboard-only.
  const dot = document.getElementById('masterDot');
  if (dot) {
    dot.classList.remove('live', 'pending', 'down');
    if (status) dot.classList.add(status);
  }
  // Everything inside the panel row belongs to the shared bar. Painting it by
  // id from here would be the second implementation #768 exists to remove, and
  // it is the copy that would quietly stop matching the session's.
  if (masterBar) masterBar.setStatus(status, text, showRetry);
  // The injected Relaunch button (#3130 PRR-A R1 BLOCKING 1) is not part of
  // that shared bar, so it is not covered by the line above — mirrors Kill's
  // own visibility rule (`public/api-helper.js#setStatus`): shown whenever
  // Kill is, hidden when the Master is confirmed down.
  const relaunchBtn = document.getElementById('masterPanelRelaunchBtn');
  if (relaunchBtn) relaunchBtn.classList.toggle('hidden', status === 'down');
}

/**
 * Hide or show the docked v6 project header after Admin Fleet or Advisor
 * opens or closes (#3425), by the shell's own rule, so closing a drawer on a
 * tab that hides the chat keeps the header hidden (#3843). Call it after the
 * panel's `open` class changes: the rule reads that class. Outside the v6
 * shell the dashboard bar is left alone.
 * @returns {void}
 */
function syncV6DockedChatHeader() {
  if (!document.body || !document.body.classList || !document.body.classList.contains('v6-shell-active')) return;
  const docked = document.querySelector('.dash-bar .v6-chat-header');
  if (docked) docked.hidden = tcV6DockedChatHeaderHidden(document);
}

/**
 * Toggle the Project Master panel open/closed. Opening triggers the
 * ensure-then-attach flow (launch on first open, then persist).
 */
function toggleMaster() {
  state.masterOpen = !state.masterOpen;
  const panel = document.getElementById('masterPanel');
  const toggle = document.getElementById('masterToggle');
  panel.inert = !state.masterOpen;
  if (!state.masterOpen) {
    state.masterRaw?.stop();
    if (toggle.getClientRects?.().length) toggle.focus();
  } else state.advisorRaw?.stop();
  panel.classList.toggle('open', state.masterOpen);
  toggle.classList.toggle('active', state.masterOpen);
  toggle.setAttribute('aria-expanded', state.masterOpen);
  syncV6DockedChatHeader();
  if (state.masterOpen) ensureMasterAttached();
}

/**
 * Refresh the Admin-PM seat badge after a confirmed kill (#3541 R15 — the
 * cross-car provider half, `public/api-helper.js#killMaster` calling
 * `deps.onKilled()` on success, is W1-A's own, out of this car's scope;
 * this is only the consumer, prepared ahead of it and inert until that
 * call site exists). Re-reads real status from the server rather than
 * synthesizing one: a kill proves liveness false, but says nothing about
 * what engine/model the operator still has CONFIGURED — a DIFFERENT fact
 * from whether a session is currently running, and one this function must
 * not guess at (an earlier version of this function nulled it out, which
 * is exactly the kind of fabricated fact #3541 exists to remove). Already
 * generation-guarded against a stale concurrent read by
 * `refreshMasterDot()` itself.
 * @returns {Promise<void>}
 */
function onMasterKilled() {
  return refreshMasterDot();
}

/**
 * Ensure the master session exists, then attach the terminal iframe.
 * Re-entrant-guarded; safe to re-run on every panel open — ensure is an
 * idempotent server-side no-op when the session is already live (it still
 * refreshes the master's CLAUDE.md identity), and the iframe attaches once.
 */
async function ensureMasterAttached() {
  if (state.masterEnsuring) return;
  state.masterEnsuring = true;
  setMasterStatus('pending', 'Starting the Admin-PM session…');
  // #3541 Dual-PRR R4: same shared-ticket ordering protection
  // `ensureAdvisorAttached`/`refreshAdvisorDot`/`refreshMasterDot` already
  // carry — a slower, earlier `refreshMasterDot()` call (page load) can
  // still be in flight when this ensure both starts and resolves, and must
  // not have its own later-arriving, pre-ensure `exists:false` overwrite
  // this call's fresher result.
  const myMasterStatusGeneration = (state._masterStatusGeneration = (state._masterStatusGeneration || 0) + 1);
  const result = await api('/api/master/ensure', { method: 'POST' });
  state.masterEnsuring = false;
  if (!result) {
    // A refusal because tmux never answered is an UNKNOWN, not a down master —
    // the ensure did not fail, it declined to run rather than start a second
    // master over one it could not see. Painting it red would state exactly the
    // fact the server said it could not establish, which is the defect this
    // whole change removes, re-entered by the panel's own error path.
    const unknown = api.lastErrorCode === 'MASTER_LIVENESS_UNKNOWN';
    setMasterStatus(unknown ? '' : 'down',
      api.lastError || 'Failed to start the Admin-PM session', true);
    return;
  }
  setMasterStatus('live', result.created ? 'Admin-PM session started' : 'Admin-PM session live');
  // Repaint the access controls from a full status read rather than from
  // `result`: the ensure response carries the level and the enforcement tier but
  // not the guard readback, and the guard readback is the half that says whether
  // the level is actually in force.
  if (masterBar) masterBar.loadAccess();
  // #3541 Dual-PRR R4: the Admin Fleet seat badge must react to a
  // successful ensure too, not only to `refreshMasterDot()`'s own one-shot
  // fetch — otherwise a page-load read that caught the Master not yet
  // running leaves the seat badge stuck offline forever, even after this
  // ensure brings it live. `result.engine` is the real, resolved engine
  // this ensure confirmed (`ensureMasterSession`'s own `base.engine`),
  // never a guess; `model`/`effort` are left as whatever was last cached
  // (the ensure response carries neither — honestly absent is preferred
  // over inventing one).
  if (myMasterStatusGeneration === state._masterStatusGeneration) {
    state._masterSeatInfo = Object.assign({}, state._masterSeatInfo, {
      exists: true,
      settings: Object.assign({}, state._masterSeatInfo && state._masterSeatInfo.settings, {
        resolvedEngine: result.engine || null
      })
    });
    repaintAdminFleetSeats();
  }
  // #3541 PRR-B R5: the repaint above is a no-op while the Admin Fleet row
  // has never been rendered — the startup `refreshMasterDot()` failed, never
  // ran, or is still in flight — and this ensure carries neither the seat
  // list nor the model, so it cannot render the row itself without
  // inventing them. Obtain them from a fresh, post-ensure status read
  // instead; it takes a newer ticket, so it also wins over any older
  // startup read still in flight. Not awaited, so the terminal attaches
  // without waiting on it.
  //
  // Arc R6: a rendered row is not enough. A superseded startup read caches
  // only the row's shape, never its model, so the row can exist while
  // Admin-PM's model is still unread. Only a current `refreshMasterDot()`
  // read writes `settings.model`, `null` included ("follow the engine's
  // default" is an answer), so a missing key means no status read has ever
  // supplied one, and nothing but another read can.
  const seatSettings = state._masterSeatInfo && state._masterSeatInfo.settings;
  const modelRead = Boolean(seatSettings) && Object.prototype.hasOwnProperty.call(seatSettings, 'model');
  if (!state._adminFleetSeats || !modelRead) refreshMasterDot();
  attachMasterFrame();
}

/**
 * Relaunch the Master: stop the current session and start a fresh one, as
 * one action (#3130 PRR-A R1 BLOCKING 1) — composed entirely from the same
 * two routes Kill and Launch already call, in sequence, client-side. The
 * server gained no atomic relaunch SURFACE of its own this chunk: wiring one
 * into `POST /api/master/ensure`'s body would touch `server.js`, which this
 * car's exclusive scope this wave leaves to `TC-Lane-C`'s own in-progress
 * car. This does exactly what the panel's existing "Reopening the drawer
 * starts it again" Kill confirmation already tells the operator to do by
 * hand (`docs/runbooks/activate-the-operator-bridge.md` step 7), just
 * without the second click.
 */
async function relaunchMaster() {
  if (state.masterEnsuring) return;
  if (!window.confirm(
    'Relaunch Admin-PM?\n\n'
    + 'This stops the current session and starts a fresh one in its place, in one step. '
    + 'Its durable notes under memory/ survive; the conversation it is holding does not.'
  )) return;
  state.masterEnsuring = true;
  state.masterRaw?.stop();
  setMasterStatus('pending', 'Relaunching the Admin-PM session…');
  try {
    await api('/api/master/kill', { method: 'POST' });
    const result = await api('/api/master/ensure', { method: 'POST' });
    if (!result) {
      const unknown = api.lastErrorCode === 'MASTER_LIVENESS_UNKNOWN';
      setMasterStatus(unknown ? '' : 'down',
        api.lastError || 'Failed to relaunch the Admin-PM session', true);
      return;
    }
    setMasterStatus('live', 'Admin-PM session relaunched');
    if (masterBar) masterBar.loadAccess();
    reattachMasterFrame();
  } catch (err) {
    // A thrown rejection (rather than api()'s own resolved-null failure
    // shape) still must not leave the retry latch stuck closed (#3540).
    setMasterStatus('down', api.lastError || (err && err.message) || 'Failed to relaunch the Admin-PM session', true);
  } finally {
    state.masterEnsuring = false;
  }
}

/**
 * Insert a "Relaunch" button as a plain DOM sibling of the shared control
 * bar's own Kill button (#3130 PRR-A R1 BLOCKING 1).
 *
 * The shared bar component (`tcCreateMasterControlBar`, `public/api-helper.js`)
 * has no Relaunch button of its own, and that file sits outside this car's
 * exclusive file scope this wave — so this reaches into the bar's already-
 * rendered DOM from here instead of adding a button to the component itself.
 * Styled identically (`banner-btn`, the same class every other plain-action
 * button in the bar carries) so it reads as part of the bar, not a bolt-on.
 * @param {string} prefix - The mounted bar's id prefix (`masterPanel` on the
 *   dashboard, `masterDrawer` on a session page) — this file only mounts the
 *   dashboard one, but the helper takes it rather than hardcoding it.
 * @returns {void}
 */
function addMasterRelaunchButton(prefix) {
  const killBtn = document.getElementById(`${prefix}KillBtn`);
  if (!killBtn || !killBtn.parentNode) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = `${prefix}RelaunchBtn`;
  btn.className = 'banner-btn';
  btn.title = 'Stop and immediately restart the Admin-PM session — for one that is wedged or has run out of context.';
  btn.textContent = 'Relaunch';
  btn.addEventListener('click', relaunchMaster);
  killBtn.parentNode.insertBefore(btn, killBtn);
}

/**
 * Prepare the Admin-PM viewer without opening a terminal. The
 * shared readiness-retry pipeline (api-helper.js tcWireTerminalFrame) pushes
 * the operator theme + the ⌥+drag local-selection override (#431) + the
 * mobile touch-scroll shim (#443) + plain-drag/long-press copy (#445) into
 * its xterm instance — the same enhancements every terminal surface gets.
 */
function attachMasterFrame() {
  const frame = document.getElementById('masterFrame');
  if (frame._adminRaw) return frame._adminRaw;
  const theme = () => (state.config && state.config.theme) || 'dark';
  window.tcWireTerminalFrame(window, frame, theme);
  state.masterRaw = window.tcAdminRaw?.('masterFrame', {
    theme, target: () => ({ seat: 'master' }),
    current: () => state.masterOpen && !state.masterEnsuring,
    onStop: cancelMasterReadback
  });
  return state.masterRaw;
}

// Relaunch invalidates both the visible grant and the old chat generation.
function reattachMasterFrame() {
  state.masterRaw?.stop();
}

// ── Admin Fleet / Admin-PM: governed Wrap & Relaunch, attachments (#3137) ──
//
// A person reads Admin Fleet and Admin-PM here (#4016). The identifiers stay
// as they were: MASTER_TMUX_SESSION, every `/api/master/*` route, the element
// ids and the Medusa workspace, for the backward-compatibility reasons
// `lib/master.js`'s Orchestrator vocabulary contract documents.

/**
 * Insert the utility seats row and the low-context warning banner, once,
 * between the control bar and the terminal frame — both new surfaces this
 * car adds, both built as plain DOM (no new index.html markup, no new
 * style.css classes: inline styles plus the existing generic `.hidden`
 * utility).
 * @param {string} prefix - Mounted bar's id prefix (`masterPanel`).
 * @returns {void}
 */
function addMasterFleetRow(prefix) {
  const bar = document.getElementById(`${prefix}Bar`);
  if (!bar || !bar.parentNode) return;

  const seatsRow = document.createElement('div');
  seatsRow.id = 'masterUtilitySeatsRow';
  seatsRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;padding:4px 8px;font-size:12px;opacity:0.85;';
  bar.parentNode.insertBefore(seatsRow, bar.nextSibling);

  const banner = document.createElement('div');
  banner.id = 'masterLowContextBanner';
  banner.className = 'hidden';
  banner.setAttribute('role', 'status');
  banner.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 10px;font-size:13px;'
    + 'background:rgba(255,184,0,0.15);border-bottom:1px solid rgba(255,184,0,0.4);';
  banner.innerHTML = '<span id="masterLowContextText"></span>'
    + '<button type="button" class="banner-btn" id="masterLowContextWrapBtn">Wrap &amp; Relaunch</button>';
  bar.parentNode.insertBefore(banner, seatsRow.nextSibling);
  document.getElementById('masterLowContextWrapBtn').addEventListener('click', wrapAndRelaunchMaster);
}

/**
 * Governed Wrap & Relaunch (#3137): capture a continuity handoff capsule,
 * then kill-and-relaunch Admin-PM in one step (`POST /api/master/wrap`,
 * `lib/master.js#wrapMasterSession`). Unlike the plain `relaunchMaster()`
 * above (#3130), this leaves something on disk for the fresh session (or a
 * human) to reconcile against — see that function's own docblock.
 * @returns {Promise<void>}
 */
async function wrapAndRelaunchMaster() {
  if (state.masterEnsuring) return;
  if (!window.confirm(
    'Wrap and relaunch Admin-PM?\n\n'
    + 'This captures a continuity handoff capsule, then stops the current session and starts a fresh one '
    + 'in its place. Its durable notes under memory/ survive; the conversation it is holding does not.'
  )) return;
  state.masterEnsuring = true;
  state.masterRaw?.stop();
  setMasterStatus('pending', 'Wrapping and relaunching Admin-PM…');
  try {
    const result = await api('/api/master/wrap', { method: 'POST' });
    if (!result) {
      setMasterStatus('down', api.lastError || 'Failed to wrap and relaunch Admin-PM', true);
      return;
    }
    setMasterStatus('live', 'Admin-PM wrapped and relaunched');
    if (masterBar) masterBar.loadAccess();
    reattachMasterFrame();
    // Re-read so the banner reflects the fresh session's (reset) continuity
    // state, same one-shot-on-action philosophy `refreshMasterDot`'s own
    // docblock already states for this panel — no timer added.
    refreshMasterDot();
  } catch (err) {
    // A thrown rejection (rather than api()'s own resolved-null failure
    // shape) still must not leave the retry latch stuck closed (#3540).
    setMasterStatus('down', api.lastError || (err && err.message) || 'Failed to wrap and relaunch Admin-PM', true);
  } finally {
    state.masterEnsuring = false;
  }
}


/**
 * Admin-PM photo/screenshot attachments (#3137): a thumbnail strip plus
 * attach/paste/drop, mirroring the v6 chat composer's attachment support
 * (#3053) at the level this panel actually has — a terminal iframe, not a
 * chat composer, so the result is a strip beside the frame rather than
 * inline bubbles. `lib/routes/sessions.js`'s `POST /api/master/attachments`
 * saves the file and notifies the Admin-PM pane with a content-free pointer;
 * this only drives that route and renders what it returns.
 */
const MASTER_ATTACHMENT_THUMB_CACHE = new Map(); // filename -> blob: URL, revoked on refresh

/**
 * Whether a filename names a raster image this panel can thumbnail (#3218).
 * `lib/secure-clipboard.js#listSecretFiles` (`GET /api/master/attachments`)
 * returns only `{filename, bytes, mtimeMs}` — no image/not-image flag — so
 * this is inferred client-side from the extension rather than branching on
 * a server field that does not exist. The extension set mirrors
 * `lib/secure-clipboard.js#readImageFile`'s own `IMAGE_TYPES` exactly
 * (R-Gate R2 BLOCKING 2): png/jpg/jpeg/webp/gif only — NOT bmp or svg,
 * which that route refuses with 415. A false positive for an extension it
 * DOES accept costs nothing worse than a thumbnail `<img>` that never gets
 * a `src`; one for an extension it refuses would instead try to preview a
 * file the server will never serve as an image.
 * @param {string} filename
 * @returns {boolean}
 */
function isMasterAttachmentImage(filename) {
  return /\.(png|jpe?g|webp|gif)$/i.test(String(filename || ''));
}

/**
 * Fetch one pending attachment's bytes as a `blob:` URL, with the same
 * operator-proof headers `tcOperatorProofHeaders` builds for every other
 * authenticated-but-not-JSON read on this page (mirrors
 * `public/v6-shell.js`'s own fetch for the identical secure-clipboard image
 * route, #3082) — a plain `<img src="...">` would never carry them.
 * @param {string} filename
 * @returns {Promise<string|null>} `blob:` URL, or null on any failure.
 */
async function fetchMasterAttachmentThumb(filename) {
  try {
    const headers = await window.tcOperatorProofHeaders(api);
    const res = await window.tcFetch(`/api/master/attachments/${encodeURIComponent(filename)}`, { headers });
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  } catch (err) {
    return null;
  }
}

/**
 * Re-list Admin-PM's pending attachments and repaint the thumbnail strip.
 * @returns {Promise<void>}
 */
async function refreshMasterAttachments() {
  const strip = document.getElementById('masterAttachmentStrip');
  if (!strip) return;
  const result = await api('/api/master/attachments');
  for (const url of MASTER_ATTACHMENT_THUMB_CACHE.values()) URL.revokeObjectURL(url);
  MASTER_ATTACHMENT_THUMB_CACHE.clear();
  const files = (result && Array.isArray(result.files)) ? result.files : [];
  strip.classList.toggle('hidden', files.length === 0);
  strip.innerHTML = '';
  for (const file of files) {
    const item = document.createElement('span');
    item.className = 'master-attachment-thumb';
    item.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin:2px;';

    if (isMasterAttachmentImage(file.filename)) {
      const img = document.createElement('img');
      img.alt = file.filename;
      img.style.cssText = 'width:36px;height:36px;object-fit:cover;border-radius:3px;';
      fetchMasterAttachmentThumb(file.filename).then((url) => {
        if (url) { MASTER_ATTACHMENT_THUMB_CACHE.set(file.filename, url); img.src = url; }
      });
      item.appendChild(img);
    } else {
      const chip = document.createElement('span');
      chip.className = 'master-attachment-chip';
      chip.style.cssText = 'display:inline-flex;align-items:center;padding:2px 6px;border-radius:3px;background:var(--elevated-bg);font-size:0.8em;';
      chip.textContent = `📄 ${Math.max(1, Math.round((file.bytes || 0) / 1024))} KB`;
      item.appendChild(chip);
    }
    const name = document.createElement('span');
    name.className = 'master-attachment-name';
    name.textContent = file.filename;
    name.style.cssText = 'font-size:0.75em;max-width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    item.appendChild(name);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'banner-btn';
    del.title = `Remove ${file.filename}`;
    del.textContent = '×';
    del.addEventListener('click', () => {
      apiMutate(`/api/master/attachments/${encodeURIComponent(file.filename)}`, 'DELETE')
        .then(() => refreshMasterAttachments());
    });
    item.appendChild(del);
    strip.appendChild(item);
  }
}

/**
 * A filename sanitizer equivalent to `tcSanitizeMasterAttachmentFilename`
 * (`public/api-helper.js`) for when that module is absent (#3218 R-Gate R2
 * WARNING 1) — the same character class, PLUS the two edge cases that
 * class alone misses: `lib/secure-clipboard.js`'s `SAFE_FILENAME_RE`
 * (`/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/`) explicitly refuses a bare `.`
 * or `..`, which surviving the character-class replace unchanged would
 * otherwise send straight to the server; and a 128-character cap, since
 * that regex refuses anything longer. Deliberately simpler than the real
 * sanitizer (no stem/extension split, no batch dedup) — this is a
 * fallback for when that one is not loaded, not a second implementation
 * of it.
 * @param {string} rawName
 * @returns {string}
 */
function _tcMasterFallbackSanitizeFilename(rawName) {
  let name = String(rawName || '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!name || /^\.{1,2}$/.test(name)) name = 'attachment';
  return name.slice(0, 128);
}

/**
 * Upload one file as an Admin-PM attachment (#3137): base64-encode it client
 * side and POST to `/api/master/attachments`, the same shape
 * `lib/secure-clipboard.js#writeSecretFile`'s `encoding: 'base64'` path takes.
 * @param {File} file
 * @returns {Promise<void>}
 */
async function uploadMasterAttachment(file) {
  if (!file) return;
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const content = String(dataUrl).split(',')[1] || '';
  if (!content) return;
  // #3218: sanitize via the shared helper when another car's module provides
  // one (feature-detected — this car does not add that module), falling back
  // to an equivalent inline sanitizer so uploads work before it lands.
  const rawName = (file && file.name) ? file.name : `attachment-${Date.now()}.png`;
  const filename = (typeof window.tcSanitizeMasterAttachmentFilename === 'function')
    ? window.tcSanitizeMasterAttachmentFilename(rawName)
    : _tcMasterFallbackSanitizeFilename(rawName);
  const result = await apiMutate('/api/master/attachments', 'POST', { filename, content });
  if (result) refreshMasterAttachments();
}

/**
 * Mount the thumbnail strip and wire paste/drag-and-drop onto the Master
 * panel (#3137). The Attach button itself is no longer created here: it is
 * the shared bar's own, newly un-pended `${prefix}UploadBtn`
 * (`public/api-helper.js#tcCreateMasterControlBar`), which owns the file
 * picker and calls back into `uploadMasterAttachment` via `deps.onUpload` —
 * this function only owns what that bar does not: the thumbnail strip, and
 * paste/drop directly onto the panel (neither is a per-bar-instance control,
 * so unlike {@link addMasterRelaunchButton} this needs no `prefix` — there is
 * exactly one Master panel on this page).
 * @returns {void}
 */
function addMasterAttachmentStrip() {
  const panel = document.getElementById('masterPanel');
  if (!panel) return;

  const strip = document.createElement('div');
  strip.id = 'masterAttachmentStrip';
  strip.className = 'hidden';
  strip.style.cssText = 'display:flex;flex-wrap:wrap;padding:4px 8px;';
  const seatsRow = document.getElementById('masterUtilitySeatsRow');
  if (seatsRow && seatsRow.parentNode) seatsRow.parentNode.insertBefore(strip, seatsRow.nextSibling);

  // #3218 R-Gate R2 BLOCKING 1: the iframe-safe dropzone binder (another
  // car's module) already installs its OWN dragover/drop/paste listeners
  // directly on this same `panel` element — running the fallback listeners
  // below unconditionally alongside it meant a single paste or drop fired
  // BOTH handlers, uploading every file twice. The fallback now only
  // installs when the real binder is absent, so it is a genuine fallback
  // (belt OR suspenders on this element, never both), not a permanent
  // second listener.
  if (typeof window.tcBindMasterDropzone === 'function') {
    window.tcBindMasterDropzone({
      doc: document, panelEl: panel, frameEl: document.getElementById('masterFrame'),
      prefix: 'masterPanel', onUpload: uploadMasterAttachment
    });
  } else {
    panel.addEventListener('dragover', (e) => { e.preventDefault(); });
    panel.addEventListener('drop', (e) => {
      e.preventDefault();
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) uploadMasterAttachment(f);
    });
    panel.addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        // #3218: any file, not just an image — the all-file upload support
        // this car adds applies to paste too.
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) uploadMasterAttachment(f);
          break;
        }
      }
    });
  }

  refreshMasterAttachments();
}

/**
 * Append one conversation bubble to the Admin Fleet chat stream, using the
 * same `.v6-conversation-event`/`.v6-conversation-content` classes the real
 * V6 chat stream renders (`public/v6-shell.js#conversationViewMarkup`), so
 * this panel's bubbles already pick up that styling without touching
 * `public/style.css` (outside this car's file scope).
 * @param {'user'|'assistant'} role
 * @param {string} text
 * @returns {void}
 */
function appendMasterChatTurn(role, text) {
  const stream = document.getElementById('masterChatStream');
  if (!stream) return;
  const li = document.createElement('li');
  li.className = `v6-conversation-event is-${role}`;
  const content = document.createElement('span');
  content.className = 'v6-conversation-content';
  content.textContent = text;
  li.appendChild(content);
  stream.appendChild(li);
  stream.scrollTop = stream.scrollHeight;
}

/**
 * A snapshot of the terminal's current non-empty output lines (#3218
 * R-Gate R2 BLOCKING 3), for diffing against a later snapshot to find new
 * assistant output. Reads xterm.js's own buffer API first
 * (`term.buffer.active`, one `getLine(i).translateToString(true)` per row,
 * trimmed) — `term.getText()`/`term.lastOutput` are fallback seams for a
 * build that wires the terminal differently. Never throws: any failure
 * reading the buffer returns an empty snapshot rather than breaking the
 * send this supports.
 * @param {object} term
 * @returns {string[]}
 */
function readMasterTerminalSnapshot(term) {
  if (!term) return [];
  try {
    const buf = term.buffer && term.buffer.active;
    if (buf && typeof buf.getLine === 'function' && typeof buf.length === 'number') {
      const lines = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        const text = line && typeof line.translateToString === 'function' ? line.translateToString(true).trim() : '';
        if (text) lines.push(text);
      }
      return lines;
    }
    if (typeof term.getText === 'function') {
      return String(term.getText() || '').split('\n').map((l) => l.trim()).filter(Boolean);
    }
    if (typeof term.lastOutput === 'string') {
      return term.lastOutput.split('\n').map((l) => l.trim()).filter(Boolean);
    }
  } catch (err) {
    // Reading the buffer must never break the send it supports.
  }
  return [];
}

/**
 * Outbound sends queued here, never pasted into the terminal immediately
 * (#3218 R-Gate R6 BLOCKING 1) — R5's model pasted every send the moment
 * the operator made it, sharing one listener across however many turns
 * were simultaneously in flight. That left a genuine ambiguity a raw,
 * undifferentiated PTY stream cannot resolve: a line that happens to read
 * the same text as the NEXT queued turn's own sent text is indistinguishable
 * from that turn's real echo, whether it's a REPEATED identical command
 * ("status" twice) or turn 1's reply text just happening to read the same
 * as turn 2's about-to-be-sent command. The only way to remove that
 * ambiguity by construction, rather than guess harder at it, is to never
 * have more than one turn's text sitting in the terminal's own input
 * stream unresolved at a time — so a send made while another is still
 * active queues here instead, and {@link _dispatchNextQueuedMasterSend}
 * pastes it for real only once the turn ahead of it has retired.
 * @type {{text: string, binding: object, term: object}[]}
 */
let _masterSendQueue = [];
let _masterDeliveryUnconfirmed = false;

/**
 * The turn currently in flight — at most one entry, by construction of
 * the serialized queue above (kept as an array only because {@link
 * _partitionMasterTerminalDelta} already has this shape; never expect
 * more than one here).
 * @type {{sentText: string, assistantTurnEl: (object|null), _lastBucketLen: number}[]}
 */
let _masterActiveTurns = [];

/**
 * The snapshot taken right before the active turn's own send to the server
 * — advanced forward (#3218 R-Gate R6 BLOCKING 2) only when that
 * turn RETIRES, never on every sync, so a still-active turn's own delta
 * keeps being recomputed from scratch against the SAME fixed point (each
 * sync's bucket is the turn's full reply-so-far, safe to overwrite the
 * bubble's `textContent` with) — but a retired turn's lines are baked
 * into history and never recomputed again, which is what actually bounds
 * memory and keeps a later turn's delta from ever being corrupted by an
 * earlier one's content if the pty's scrollback later rolls over it.
 * @type {string[]}
 */
let _masterActiveBaseline = [];

/**
 * The shared listener's own `dispose()` — armed on first dispatch, and
 * disposed once BOTH {@link _masterActiveTurns} and {@link
 * _masterSendQueue} are empty, so nothing keeps listening once the
 * conversation goes fully idle; a later send re-arms a fresh one rather
 * than reusing anything left over.
 * @type {Function|null}
 */
let _masterActiveDispose = null;

/**
 * The oldest active turn's resettable "gone quiet" timer (#3218 R-Gate R7
 * BLOCKING 1) — any CONTENT change (new lines, or a same-line streaming
 * update) on a sync resets it; firing after {@link _masterTurnSettleMs}
 * of silence retires the turn. Replaces R6's own two-consecutive-callback
 * check, which assumed a quiet round would always get a FOLLOW-UP
 * `onWriteParsed`/`onRender` callback to notice it was quiet in — a real
 * xterm.js terminal only ever fires that event on an actual write or
 * render, so once the final reply line has landed and the terminal goes
 * genuinely silent, there is no guaranteed second callback at all, and
 * R6's retirement could wait forever.
 * @type {ReturnType<typeof setTimeout>|null}
 */
let _masterSettleTimer = null;

/**
 * Armed the moment a turn is dispatched, cleared the instant it gets ANY
 * reply content at all — an echo-only/no-reply turn (#3218 R-Gate R7
 * BLOCKING 1) would otherwise wedge the serialized queue forever, since
 * {@link _masterSettleTimer} only ever starts on a CONTENT change and
 * never even arms for a turn that gets no content whatsoever.
 * @type {ReturnType<typeof setTimeout>|null}
 */
let _masterNoReplyTimer = null;

/**
 * A CONSERVATIVE fallback only (#3218 R-Gate R8) — the PRIMARY retirement
 * signal is the terminal actually returning to its prompt (see {@link
 * _isMasterPromptLine}), trustworthy regardless of how long generation
 * took. This is how long a turn's content may sit unchanged with NO
 * prompt ever appearing before it's retired anyway, overridable per
 * `globalThis.TC_MASTER_TURN_SETTLE_MS` (tests use a small value to stay
 * fast). R7's own 150ms default assumed "quiet" meant "done" — real model
 * output routinely pauses well past 150ms BETWEEN streamed chunks while
 * still mid-reply, which this fallback must never mistake for completion;
 * raised by two orders of magnitude so it only ever fires for a CLI that
 * genuinely never prints a prompt again.
 * @returns {number}
 */
function _masterTurnSettleMs() {
  const v = typeof globalThis !== 'undefined' ? globalThis.TC_MASTER_TURN_SETTLE_MS : undefined;
  return Number.isFinite(v) && v >= 0 ? v : 15000;
}

/**
 * A CONSERVATIVE fallback only (#3218 R-Gate R8) — how long a dispatched
 * turn may go with NO reply content AND no prompt return at all before
 * it's retired anyway, overridable per `globalThis.TC_MASTER_TURN_NO_REPLY_MS`.
 * R7's own 800ms default assumed a model's time-to-first-token could
 * never exceed it — real models routinely take several seconds, which
 * this fallback must never mistake for "never going to reply"; raised well
 * past realistic TTFT so it only ever fires for a genuinely stuck session.
 * @returns {number}
 */
function _masterTurnNoReplyMs() {
  const v = typeof globalThis !== 'undefined' ? globalThis.TC_MASTER_TURN_NO_REPLY_MS : undefined;
  return Number.isFinite(v) && v >= 0 ? v : 30000;
}

/** Clears both turn-lifecycle timers, if armed. @returns {void} */
function _clearMasterTurnTimers() {
  if (_masterSettleTimer != null) { clearTimeout(_masterSettleTimer); _masterSettleTimer = null; }
  if (_masterNoReplyTimer != null) { clearTimeout(_masterNoReplyTimer); _masterNoReplyTimer = null; }
}

/**
 * Retire the oldest active turn for good: clears both lifecycle timers,
 * shifts it out of {@link _masterActiveTurns}, advances {@link
 * _masterActiveBaseline} past it, and dispatches whatever is next in
 * {@link _masterSendQueue} (#3218 R-Gate R6/R7).
 * @param {object} term
 * @param {string[]} baselineNow - A fresh {@link readMasterTerminalSnapshot}, taken AT retirement time (a timer fires later than the sync call that armed it, so the terminal may have moved on since).
 * @returns {void}
 */
function _retireOldestMasterTurn(term, baselineNow) {
  _clearMasterTurnTimers();
  _masterActiveTurns.shift();
  _masterActiveBaseline = baselineNow;
  _dispatchNextQueuedMasterSend(term);
}

/**
 * The new lines in `nowLines` that were not already in `beforeLines`, by
 * multiset frequency rather than set membership (#3218 R-Gate R4 BLOCKING 3):
 * a `Set`-based diff would make a genuinely new reply line invisible the
 * moment an identical string had EVER appeared earlier in scrollback (e.g.
 * a terse "OK" reply, after an earlier "OK" line already sits in the
 * buffer) — set membership cannot tell "seen before" from "seen again,
 * for real this time". Counting consumes one occurrence of a repeated
 * `before` line per matching `now` line, in order, so only a count that
 * actually grew is reported as new.
 * @param {string[]} beforeLines
 * @param {string[]} nowLines
 * @returns {string[]}
 */
function _masterTerminalLineDelta(beforeLines, nowLines) {
  const remaining = new Map();
  for (const line of beforeLines) remaining.set(line, (remaining.get(line) || 0) + 1);
  const added = [];
  for (const line of nowLines) {
    const left = remaining.get(line) || 0;
    if (left > 0) remaining.set(line, left - 1);
    else added.push(line);
  }
  return added;
}

/**
 * Whether `line` is the pty's own echo of what was just sent (#3218 R-Gate
 * R4 BLOCKING 3) — either bare, or prefixed by a prompt the terminal
 * printed alongside it (`"Admin-PM > status?"`, `"❯ status?"`, `"$
 * status?"`, …). Stripping a leading prompt is deliberately generic (any
 * run of prompt-ish characters, or a named-prompt-then-delimiter form)
 * rather than a fixed list of exact prompts, since this project's own
 * prompt text is not guaranteed stable across ttyd/engine versions.
 * @param {string} line
 * @param {string} sentText
 * @returns {boolean}
 */
/**
 * A run of prompt-ish decoration a terminal prints alongside whatever it's
 * showing — a named prompt then a delimiter (`"Admin-PM > "`,
 * `"tangleclaw-master$ "`), or just bare prompt characters (`"$ "`,
 * `"❯ "`). Shared by {@link isMasterTerminalEchoLine} (what's left after
 * stripping it must equal the sent text, to recognize an echo) and {@link
 * _isMasterPromptLine} (what's left after stripping it must be NOTHING AT
 * ALL, to recognize the terminal sitting at a bare, idle prompt — #3218
 * R-Gate R8).
 */
const MASTER_TERMINAL_PROMPT_PREFIX = /^(?:.*?(?:Admin-PM|tangleclaw-master)\s*[:>$❯›#]|[\s>$❯›#%]+)\s*/i;

function isMasterTerminalEchoLine(line, sentText) {
  if (line === sentText) return true;
  const stripped = line.replace(MASTER_TERMINAL_PROMPT_PREFIX, '').trim();
  return stripped === sentText;
}

/**
 * Whether `line` is NOTHING but the terminal's own idle prompt — no real
 * content survives stripping {@link MASTER_TERMINAL_PROMPT_PREFIX} off it
 * (#3218 R-Gate R8). The PRIMARY signal a dispatched command has actually
 * finished and control returned to the shell, trustworthy regardless of
 * how long generation took — unlike a fixed "gone quiet for N ms" timer,
 * which a real model's time-to-first-token or an inter-chunk streaming
 * pause can both comfortably outlast while still legitimately mid-reply.
 * @param {string} line
 * @returns {boolean}
 */
function _isMasterPromptLine(line) {
  return String(line || '').replace(MASTER_TERMINAL_PROMPT_PREFIX, '').trim() === '';
}

/**
 * Busy-state substrings each supported engine's TUI prints while a turn
 * is in flight (#3218 R-Gate R9), measured in `test/_wake-fixtures.js` —
 * matched as a SUBSTRING since each is embedded within a longer
 * help/status row in the real captures (Claude's
 * `"… · esc to interrupt · …"`, antigravity/Gemini-CLI's
 * `"esc to cancel                    Gemini 3.5 Flash (Medium)"`), never
 * the row's whole content.
 */
const MASTER_ENGINE_BUSY_SUBSTRINGS = ['esc to interrupt', 'esc to cancel'];

/**
 * Codex's own busy run-state words (#3218 R-Gate R9) — matched ONLY as an
 * EXACT match of one line's own TRIMMED text, never a substring: codex
 * truncates its status row at the pane width and sometimes renders NO
 * state token at all, and a model's own reply can legitimately contain
 * the English word "working" or "thinking" in prose. `test/_wake-fixtures.js`'s
 * own `CX_TRANSCRIPT_PROSE_PANE` documents exactly this risk for "Ready"
 * (ledger 5030: a resting pane was wrongly reported busy — sorry, idle —
 * because prose elsewhere on the pane merely MENTIONED the word); an
 * exact-line match is what that fixture exists to guard against. #3218
 * R-Gate R10 narrows this further: even an EXACT match is only trusted
 * within the CHROME region {@link _masterChromeStartIndex} finds — a
 * reply whose own content happens to be exactly the word "Working" is a
 * real risk an exact match alone cannot rule out on its own.
 */
const MASTER_ENGINE_BUSY_EXACT_LINES = ['Working', 'Thinking'];

/**
 * Whether `trimmed` (an already-`.trim()`-med line) is an engine's own
 * positive at-rest marker (#3218 R-Gate R9) — Codex's "Ready" run-state
 * row, or antigravity/Gemini-CLI's "? for shortcuts" hint (`startsWith`,
 * not `===`: the real capture pads it with trailing model-name text,
 * `"? for shortcuts                    Gemini 3.5 Flash (Medium)"`).
 * Exact/prefix-anchored for the same reason as {@link
 * MASTER_ENGINE_BUSY_EXACT_LINES} — "Ready" is a word a reply could
 * legitimately contain in running prose; #3218 R-Gate R10 additionally
 * confines WHERE this is ever checked to the chrome region.
 * @param {string} trimmed
 * @returns {boolean}
 */
function _isMasterEngineIdleMarkerLine(trimmed) {
  return trimmed === 'Ready' || trimmed.startsWith('? for shortcuts');
}

/**
 * Whether `line` carries Codex's own animated composer shimmer (#3218
 * R-Gate R10) — a run of Unicode Braille Patterns (U+2800–U+28FF) no
 * natural-language reply would ever legitimately contain, making it a
 * reliable anchor for "the composer row is HERE" regardless of whatever
 * placeholder text or exact shimmer frame surrounds it.
 * @param {string} line
 * @returns {boolean}
 */
function _isMasterComposerLine(line) {
  return /[⠀-⣿]/.test(String(line || ''));
}

/**
 * The index of the LAST line in `nowLines` that anchors the terminal's
 * own chrome — a bare idle/busy prompt glyph ({@link _isMasterPromptLine})
 * or Codex's composer row ({@link _isMasterComposerLine}) — or
 * `nowLines.length` (an EMPTY range) when no such anchor exists at all
 * (#3218 R-Gate R10 BLOCKER A). This is what busy/idle marker detection
 * is scoped to, from here to the end of the pane: a model's OWN reply
 * streams out ABOVE this anchor, never below it, so a reply line that
 * happens to read "Ready"/"Working"/"Thinking" sitting further up is
 * never mistaken for the engine's real run-state row. No anchor found at
 * all (a permission dialog replaces the normal prompt/composer with its
 * own selector rows) deliberately scopes the range to NOTHING — neither
 * busy nor idle can ever be detected there, which is exactly the
 * fail-closed behavior a dialog needs (see {@link _isMasterEngineDialog}
 * for the separate, deliberately UNscoped check that actually recognizes
 * one).
 * @param {string[]} nowLines
 * @returns {number}
 */
function _masterChromeStartIndex(nowLines) {
  for (let i = nowLines.length - 1; i >= 0; i--) {
    if (_isMasterPromptLine(nowLines[i]) || _isMasterComposerLine(nowLines[i])) return i;
  }
  return nowLines.length;
}

/**
 * Whether ANY line WITHIN the chrome region (see {@link
 * _masterChromeStartIndex}) of the CURRENT terminal snapshot signals the
 * attached engine's TUI is mid-turn (#3218 R-Gate R9, scoped in R10).
 * Checked before either the positional idle signal or the settle/
 * no-reply fallback timers are ever allowed to retire a turn — Claude and
 * antigravity/Gemini-CLI both keep rendering their own bare prompt glyph
 * (`❯ ` / `>`) throughout generation, not just at rest
 * (`test/_wake-fixtures.js`'s own `BUSY_PANE`/`AG_BUSY_PANE`) —
 * {@link _isMasterPromptLine} alone cannot tell those apart from idle.
 * @param {string[]} nowLines
 * @returns {boolean}
 */
function _isMasterEngineBusy(nowLines) {
  const chromeStart = _masterChromeStartIndex(nowLines);
  for (let i = chromeStart; i < nowLines.length; i++) {
    const trimmed = String(nowLines[i] || '').trim();
    if (MASTER_ENGINE_BUSY_SUBSTRINGS.some((s) => trimmed.includes(s))) return true;
    if (MASTER_ENGINE_BUSY_EXACT_LINES.includes(trimmed)) return true;
  }
  return false;
}

/**
 * Dialog/selector substrings measured in `test/_wake-fixtures.js`'s
 * `AG_DIALOG_PANE` (#3218 R-Gate R10) — its help row names the keys a
 * selector dialog (not a free-text prompt) actually accepts, a phrasing
 * no model reply would naturally produce.
 */
const MASTER_ENGINE_DIALOG_SUBSTRINGS = ['enter to confirm', '↑↓ to select'];

/**
 * A structural radio-choice row — `"● Yes   ○ No"` (antigravity/Gemini-
 * CLI's own real dialog capture) — anchored to the row's OWN start so
 * ordinary prose that merely mentions both glyphs in passing (a status
 * line, `"Status: ○ pending, ● complete"`) never matches (#3218 R-Gate
 * R11 BLOCKER 1: R10's own `[●○]` test matched either glyph ANYWHERE in
 * ANY line, with no structure required at all).
 */
const MASTER_ENGINE_RADIO_DIALOG_RE = /^●\s+\S+.*\s+○\s+\S+/;

/**
 * Whether `nowLines` shows a genuine numbered-selector dialog (#3218
 * R-Gate R11 BLOCKER 1, given the same resolved-dialog lifecycle guard
 * as {@link _hasMasterRadioDialogSignature} in R12 BLOCKER 1) — R10's
 * own `[❯›]` cursor glyph before `\d+\.\s` was OPTIONAL, so an ordinary
 * numbered reply list (`"1. Install dependencies"`, `"2. Run tests"`,
 * no cursor anywhere) matched it exactly as well as a real dialog's
 * highlighted option (`"❯ 1. Yes"`) did. The cursor is now MANDATORY:
 * a bare numbered line never signals a dialog on its own, only a line a
 * real selector actually highlights does — paired with a sibling
 * numbered option row or the dialog's own help-row phrasing.
 *
 * R11 shipped this WITHOUT the "no chrome below" guard {@link
 * _hasMasterRadioDialogSignature} already had, on the reasoning that the
 * mandatory cursor was specific enough on its own — true for a FRESH
 * false positive, but `readMasterTerminalSnapshot` reads the full
 * active buffer including retained SCROLLBACK: once a real numbered
 * dialog resolves, its own cursor/sibling rows stay sitting in `now`
 * forever, with a fresh prompt/composer and a completed reply appearing
 * BELOW them. Checked the same way as the radio case: find the LAST
 * line among the cursor row, a sibling numbered option, or the help-row
 * phrasing — not just "does one exist anywhere", so a sibling/help row
 * belonging to an unrelated EARLIER, already-resolved dialog can't
 * anchor the check — then require no bare prompt or Codex composer line
 * sits AFTER it.
 * @param {string[]} nowLines
 * @param {string[]} trimmedLines
 * @returns {boolean}
 */
function _hasMasterNumberedDialogSignature(nowLines, trimmedLines) {
  if (!trimmedLines.some((t) => /^[❯›]\s*\d+\.\s/.test(t))) return false;
  let lastSignalIndex = -1;
  for (let i = 0; i < trimmedLines.length; i++) {
    const t = trimmedLines[i];
    if (/^[❯›]\s*\d+\.\s/.test(t) || /^\d+\.\s/.test(t) || MASTER_ENGINE_DIALOG_SUBSTRINGS.some((s) => t.includes(s))) lastSignalIndex = i;
  }
  const hasSiblingOption = trimmedLines.some((t) => /^\d+\.\s/.test(t));
  const hasHelpRow = trimmedLines.some((t) => MASTER_ENGINE_DIALOG_SUBSTRINGS.some((s) => t.includes(s)));
  if (!hasSiblingOption && !hasHelpRow) return false;
  for (let i = lastSignalIndex + 1; i < nowLines.length; i++) {
    if (_isMasterPromptLine(nowLines[i]) || _isMasterComposerLine(nowLines[i])) return false;
  }
  return true;
}

/**
 * Whether `nowLines` shows a genuine radio-selector dialog (#3218
 * R-Gate R11 BLOCKER 1) — a structural radio-choice row ({@link
 * MASTER_ENGINE_RADIO_DIALOG_RE}) or the dialog's own help-row phrasing
 * ({@link MASTER_ENGINE_DIALOG_SUBSTRINGS}), AND only when no bare
 * prompt or Codex composer line ({@link _isMasterPromptLine}, {@link
 * _isMasterComposerLine}) sits BELOW whichever of those two signals is
 * the LAST one found in the snapshot — real chrome returning below
 * stale dialog text means the dialog has already resolved. The numbered
 * case above needs no such guard: its mandatory cursor glyph is already
 * specific enough on its own, where "enter to confirm"/"↑↓ to select"
 * alone is comparatively weaker and worth the extra check.
 * @param {string[]} nowLines
 * @param {string[]} trimmedLines
 * @returns {boolean}
 */
function _hasMasterRadioDialogSignature(nowLines, trimmedLines) {
  let lastSignalIndex = -1;
  for (let i = 0; i < trimmedLines.length; i++) {
    const t = trimmedLines[i];
    if (MASTER_ENGINE_RADIO_DIALOG_RE.test(t) || MASTER_ENGINE_DIALOG_SUBSTRINGS.some((s) => t.includes(s))) lastSignalIndex = i;
  }
  if (lastSignalIndex === -1) return false;
  for (let i = lastSignalIndex + 1; i < nowLines.length; i++) {
    if (_isMasterPromptLine(nowLines[i]) || _isMasterComposerLine(nowLines[i])) return false;
  }
  return true;
}

/**
 * Whether the CURRENT terminal snapshot shows an active permission/
 * confirmation dialog (#3218 R-Gate R10 BLOCKER B, narrowed in R11
 * BLOCKER 1) — checked UNSCOPED (not confined to {@link
 * _masterChromeStartIndex}'s chrome region), since a dialog's own
 * selector rows REPLACE the normal prompt/composer chrome entirely,
 * leaving no anchor to scope against. Two independent structural
 * signatures ({@link _hasMasterNumberedDialogSignature}, {@link
 * _hasMasterRadioDialogSignature}), never the loose "Do you
 * want"/"Yes,"/"No,"/"Allow" wording, or a bare `[●○]`-anywhere test, a
 * model's own reply could legitimately contain.
 * @param {string[]} nowLines
 * @returns {boolean}
 */
function _isMasterEngineDialog(nowLines) {
  const trimmedLines = nowLines.map((line) => String(line || '').trim());
  return _hasMasterNumberedDialogSignature(nowLines, trimmedLines) || _hasMasterRadioDialogSignature(nowLines, trimmedLines);
}

/**
 * Whether the attached engine is in ANY state that must block retirement
 * (#3218 R-Gate R10 BLOCKER B) — busy, or showing an active dialog. The
 * one combined gate both the positional idle signal and the settle/
 * no-reply fallback timers check, rather than `_isMasterEngineBusy`
 * alone: against the measured dialog fixtures, busy is false AND idle is
 * false, so a fallback timer gated on busy alone would still retire and
 * paste the next queued send into an active permission prompt.
 * @param {string[]} nowLines
 * @returns {boolean}
 */
function _isMasterEngineBlocking(nowLines) {
  return _isMasterEngineBusy(nowLines) || _isMasterEngineDialog(nowLines);
}

/**
 * Whether the terminal currently shows the attached engine genuinely at
 * rest (#3218 R-Gate R9, scoped and corrected in R10) — an engine-specific
 * positive idle marker, or a bare prompt line, found WITHIN the chrome
 * region (see {@link _masterChromeStartIndex}) — never scanning reply
 * content above it, which is what let a reply line that happened to read
 * "Ready" retire the turn immediately in R9 regardless of position. EVERY
 * signal found is still checked POSITIONALLY against `baselineLines`
 * (R9's own fix, kept): fresh only when it sits beyond where baseline
 * ended, or its content differs from whatever baseline had at that exact
 * position — Claude's own TUI redraws its bare `❯ ` prompt glyph FIRST,
 * with status chrome below it, not last, and R9's own marker check had NO
 * positional gating at all, so a pre-existing "Ready" already sitting in
 * `baselineLines` (Codex's own `CX_IDLE_PANE`, if that's what a turn
 * started from) would otherwise retire on the very next unrelated delta,
 * before the status row had even redrawn to "Working".
 * @param {string[]} nowLines
 * @param {string[]} baselineLines
 * @returns {boolean}
 */
function _isMasterEngineIdle(nowLines, baselineLines) {
  const chromeStart = _masterChromeStartIndex(nowLines);
  for (let i = chromeStart; i < nowLines.length; i++) {
    const trimmed = String(nowLines[i] || '').trim();
    const signal = _isMasterEngineIdleMarkerLine(trimmed) || _isMasterPromptLine(nowLines[i]);
    if (!signal) continue;
    if (i >= baselineLines.length || nowLines[i] !== baselineLines[i]) return true;
  }
  return false;
}

/**
 * Whether `line` is terminal UI chrome rather than real reply content
 * (#3218 R-Gate R9) — a bare idle prompt, or an engine's own positive
 * idle marker row. Stripped from what actually renders into the
 * assistant bubble, but ONLY from the TRAILING end of a retiring turn's
 * own bucket (#3218 R-Gate R10 BLOCKER A: an EARLIER bucket line that
 * merely happens to read "Ready" — genuine reply content, with more
 * reply after it — must never be stripped just because it matches this
 * predicate; only the chrome that actually trails the reply, the exact
 * signal that triggered retirement, is this file's own idle state and
 * never part of the reply).
 * @param {string} line
 * @returns {boolean}
 */
function _isMasterChromeLine(line) {
  return _isMasterPromptLine(line) || _isMasterEngineIdleMarkerLine(String(line || '').trim());
}

/**
 * Partition one shared delta of new terminal lines across every queued
 * turn, in order (#3218 R-Gate R5 BLOCKING 1, R6 BLOCKING 1). Walks the
 * delta with a single "currently receiving" pointer: a line is checked
 * against the CURRENT turn's own echo FIRST — if that echo has not been
 * consumed yet, THIS line is it, full stop, regardless of what it reads
 * like. Only once the current turn's echo is already consumed does a
 * line get checked against the NEXT queued turn's echo (advancing the
 * pointer); everything else is appended to whichever turn is currently
 * receiving. The order matters: checking the NEXT turn's echo before
 * confirming the CURRENT one was already seen (R5's bug) mistook a
 * repeated IDENTICAL command's own echo for the next turn's, skipping
 * the current turn's echo consumption entirely and leaving it with no
 * bubble while everything after landed in the wrong one. Re-derived from
 * the full shared delta on every call (never accumulated), so re-running
 * it as more output streams in is naturally idempotent — the same replay
 * just lands on the same buckets.
 * @param {string[]} delta
 * @param {{sentText: string}[]} turns
 * @returns {string[][]} One bucket of lines per `turns` entry, same order.
 */
function _partitionMasterTerminalDelta(delta, turns) {
  const buckets = turns.map(() => []);
  const echoed = turns.map(() => false);
  let idx = 0;
  for (const line of delta) {
    if (!echoed[idx] && isMasterTerminalEchoLine(line, turns[idx].sentText)) {
      echoed[idx] = true;
      continue;
    }
    if (echoed[idx] && idx + 1 < turns.length && !echoed[idx + 1] && isMasterTerminalEchoLine(line, turns[idx + 1].sentText)) {
      idx += 1;
      echoed[idx] = true;
      continue;
    }
    buckets[idx].push(line);
  }
  return buckets;
}

/**
 * Diff the terminal's current output against {@link _masterActiveBaseline},
 * partition it across every entry in {@link _masterActiveTurns} (at most
 * one, by construction — see {@link _masterSendQueue}), and render each
 * turn's OWN assistant bubble, created lazily on its first reply line so a
 * turn still waiting on a reply shows no bubble at all (#3218 R-Gate
 * R2/R4/R5).
 *
 * #3218 R-Gate R9 BLOCKING 1 (positional, not post-multiset-delta): the
 * PRIMARY retirement signal is the CURRENT snapshot (`now`) genuinely
 * showing the attached engine at rest ({@link _isMasterEngineIdle}) —
 * checked against `now` directly, never against the partitioned delta.
 * R8's own version checked the oldest turn's bucket instead, which broke
 * on exactly the shape a real xterm session produces: pasting input
 * MUTATES the SAME row the idle prompt occupied (`before = ['$']` becomes
 * `now = ['$ first', …]`, not a NEW row), so once the reply finishes and a
 * fresh trailing `'$'` row appears, `_masterTerminalLineDelta`'s multiset
 * count silently consumes it as "the same `'$'` already in `before`" and
 * it never reaches the bucket at all — R8's check could never see it.
 *
 * #3218 R-Gate R9 BLOCKING 2 (R10: widened to {@link _isMasterEngineBlocking}):
 * busy OR an active dialog gates BOTH this positional signal and the
 * settle/no-reply fallback timers, since Claude/antigravity both keep
 * rendering their own bare prompt glyph throughout generation, not just
 * at rest — without this gate, the positional idle check above would
 * retire on the FIRST sync after the echo lands, mid-reply, every time;
 * and against the measured dialog fixtures, busy alone is false, so a
 * gate on busy alone would still retire and paste the next queued send
 * into an active permission prompt.
 *
 * #3218 R-Gate R10 BLOCKER B: a turn that was genuinely OBSERVED busy at
 * some point (`oldest._sawBusy`) and later returns to a snapshot
 * BYTE-IDENTICAL to its own baseline (Claude's own `IDLE_PANE` ->
 * `BUSY_PANE` -> the SAME `IDLE_PANE`) produces an EMPTY multiset delta —
 * the bare prompt glyph sits at the exact same array position with the
 * exact same content both times, so nothing about it ever looks "new".
 * `delta.length > 0` alone would never let retirement fire for this
 * round trip at all; once busy has genuinely been observed, an empty
 * delta is re-checked against an EMPTY baseline instead (every line in
 * the chrome region counts as fresh), which is what actually lets this
 * round trip retire the moment the engine returns to rest.
 * @param {object} term
 * @returns {void}
 */
function syncMasterAssistantTurnsFromTerminal(term) {
  if (!_masterActiveTurns.length || _masterActiveTurns[0].pending) return;
  const now = readMasterTerminalSnapshot(term);
  const delta = _masterTerminalLineDelta(_masterActiveBaseline, now);
  const buckets = _partitionMasterTerminalDelta(delta, _masterActiveTurns);
  const oldest = _masterActiveTurns[0];
  const blocking = Boolean(oldest) && _isMasterEngineBlocking(now);
  if (oldest && _isMasterEngineBusy(now)) oldest._sawBusy = true;

  let oldestIdle = false;
  if (oldest && !blocking) {
    if (delta.length > 0) {
      oldestIdle = _isMasterEngineIdle(now, _masterActiveBaseline);
    } else if (oldest._sawBusy) {
      oldestIdle = _isMasterEngineIdle(now, []);
    }
  }
  if (oldest && oldestIdle) {
    // #3218 R-Gate R10 BLOCKER A: strip chrome from the TRAILING end of
    // the bucket only, stopping at the first non-chrome line found — a
    // reply whose own EARLIER content happens to read "Ready", with more
    // reply after it, is never touched; only the trailing chrome that
    // actually triggered retirement is.
    //
    // #3218 R-Gate R11 BLOCKER 2: that strip alone matched by PREDICATE
    // only, with no bound at all — a SINGLE write delivering echo + a
    // genuine final reply of exactly "Ready" + the completion prompt all
    // at once produced a bucket of `['Ready']` (the trailing prompt
    // itself is consumed as "old" by the multiset delta whenever it is
    // byte-identical to the turn's own baseline prompt, never even
    // reaching the bucket), and the loop still popped "Ready" off the
    // end, since _isMasterChromeLine cannot tell a real reply of exactly
    // "Ready" apart from a second chrome line once the real chrome is
    // already gone. A bare line-COUNT budget is not enough either (it
    // would still spend its one unit of budget popping "Ready" itself in
    // exactly this shape) — strip is now bound to actual MEMBERSHIP in
    // `now`'s own chrome region (`now.slice(chromeStart)`), consumed by
    // multiset count exactly like {@link _masterTerminalLineDelta}: a
    // bucket's trailing line is only ever chrome if it is a real
    // occurrence of a line genuinely sitting in that region, never merely
    // because some OTHER chrome line used to be there.
    const chromeStart = _masterChromeStartIndex(now);
    const chromeRemaining = new Map();
    for (const line of now.slice(chromeStart)) chromeRemaining.set(line, (chromeRemaining.get(line) || 0) + 1);
    while (buckets[0].length > 0) {
      const last = buckets[0][buckets[0].length - 1];
      if (!_isMasterChromeLine(last)) break;
      const remaining = chromeRemaining.get(last) || 0;
      if (remaining <= 0) break;
      chromeRemaining.set(last, remaining - 1);
      buckets[0] = buckets[0].slice(0, -1);
    }
  }

  const stream = document.getElementById('masterChatStream');
  let renderedAny = false;
  _masterActiveTurns.forEach((turn, i) => {
    if (buckets[i].length === 0) return;
    if (stream && !turn.assistantTurnEl) {
      const bubble = document.createElement('li');
      bubble.className = 'v6-conversation-event is-assistant';
      const content = document.createElement('span');
      content.className = 'v6-conversation-content';
      bubble.appendChild(content);
      stream.appendChild(bubble);
      turn.assistantTurnEl = bubble;
    }
    if (turn.assistantTurnEl) turn.assistantTurnEl.querySelector('.v6-conversation-content').textContent = buckets[i].join('\n');
    renderedAny = true;
  });
  if (renderedAny && stream) stream.scrollTop = stream.scrollHeight;

  if (!oldest) return;
  if (oldestIdle) {
    _retireOldestMasterTurn(term, now);
    return;
  }

  const oldestContent = buckets[0].join('\n');
  if (oldestContent === oldest._lastContent) return;
  oldest._lastContent = oldestContent;
  if (oldestContent !== '' && _masterNoReplyTimer != null) {
    clearTimeout(_masterNoReplyTimer);
    _masterNoReplyTimer = null;
  }
  if (_masterSettleTimer != null) clearTimeout(_masterSettleTimer);
  _armMasterSettleTimer(term);
}

/**
 * (Re)arm {@link _masterSettleTimer}. On firing, re-checks busy state
 * against a FRESH snapshot before acting (#3218 R-Gate R9 BLOCKING 2) —
 * real engine TUIs keep rendering their own bare prompt glyph throughout
 * generation, so a conservative fallback must never retire WHILE busy
 * just because its own window elapsed; it defers by re-arming itself
 * instead, rather than firing the same mistake the positional check above
 * already guards against.
 * @param {object} term
 * @returns {void}
 */
function _armMasterSettleTimer(term) {
  const turn = _masterActiveTurns[0];
  _masterSettleTimer = setTimeout(() => {
    if (_masterActiveTurns[0] !== turn) return;
    _masterSettleTimer = null;
    const freshNow = readMasterTerminalSnapshot(term);
    if (_isMasterEngineBlocking(freshNow)) { _armMasterSettleTimer(term); return; }
    _retireOldestMasterTurn(term, freshNow);
  }, _masterTurnSettleMs());
}

/**
 * (Re)arm {@link _masterNoReplyTimer} — same busy re-check and re-arm on
 * firing as {@link _armMasterSettleTimer}, for the same reason (#3218
 * R-Gate R9 BLOCKING 2): a dispatched command whose engine is still busy
 * when this (longer) fallback window elapses must not be mistaken for a
 * genuinely stuck, no-reply-ever turn.
 * @param {object} term
 * @returns {void}
 */
function _armMasterNoReplyTimer(term) {
  const turn = _masterActiveTurns[0];
  _masterNoReplyTimer = setTimeout(() => {
    if (_masterActiveTurns[0] !== turn) return;
    _masterNoReplyTimer = null;
    const freshNow = readMasterTerminalSnapshot(term);
    if (_isMasterEngineBlocking(freshNow)) { _armMasterNoReplyTimer(term); return; }
    _retireOldestMasterTurn(term, freshNow);
  }, _masterTurnNoReplyMs());
}

/**
 * Send the next queued message (if any) for real, now that nothing is in
 * flight — taking a FRESH baseline snapshot right before sending (never a
 * stale one left over from a retired turn, so a buffer that changed shape
 * in between, scrollback rollover included, is never mistaken for new
 * output belonging to this turn). Delivery is `POST /api/master/command`
 * (#3696) — `lib/master.js#injectMasterCommand`'s own composer preflight +
 * tmux send-keys + separate `Enter`, the server deciding whether the pane
 * is safe to type into, never this page guessing. Arms the shared listener
 * on first use, and this turn's own no-reply timeout (#3218 R-Gate R7
 * BLOCKING 1); disposes the listener once the queue is genuinely empty
 * too, so nothing keeps listening once the conversation goes idle (#3218
 * R-Gate R6 BLOCKING 2).
 * @param {object} term
 * @returns {Promise<void>}
 */
async function _dispatchNextQueuedMasterSend(term) {
  if (_masterActiveTurns.length > 0) return;
  const queued = _masterSendQueue[0];
  if (!queued) {
    if (typeof _masterActiveDispose === 'function') _masterActiveDispose();
    _masterActiveDispose = null;
    return;
  }
  // Retirement can run from a timer after the viewer has been replaced.
  const viewer = document.getElementById('masterFrame')?._adminRaw?.inspect();
  if (!viewer || viewer.binding !== queued.binding || viewer.term !== queued.term || viewer.term !== term) {
    cancelMasterReadback('Viewer disconnected or changed. Queued messages were cancelled. Check Admin-PM before resending.');
    return;
  }
  const { text } = _masterSendQueue.shift();
  _masterActiveBaseline = readMasterTerminalSnapshot(term);
  // Marked busy SYNCHRONOUSLY, before the delivery await below: pushing
  // this only after the await let a second call made while the first was
  // still in flight (a fast double Enter/Send) see _masterActiveTurns
  // still empty, shift the next queued text, and fire a second concurrent
  // request into the same live pane, which is exactly the single-in-flight
  // invariant #3218 R-Gate R6 BLOCKING 1 established `_masterSendQueue` to
  // prevent. Ignore terminal events until this request is confirmed.
  const turn = { sentText: text, pending: true, assistantTurnEl: null, _lastContent: '', _sawBusy: false };
  _masterActiveTurns.push(turn);
  let result, refusal;
  try {
    result = await api('/api/master/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: text })
    }, (status, body) => {
      if ((status === 400 && body.code === 'BAD_REQUEST') ||
          (status === 404 && body.code === 'MASTER_NOT_RUNNING') ||
          (status === 409 && ['MASTER_PANE_BUSY', 'MASTER_COMPOSER_OCCUPIED'].includes(body.code))) {
        refusal = body.error || 'Command refused';
      }
    });
  } catch { /* A missing response cannot prove non-delivery. */ }
  if (_masterActiveTurns[0] !== turn) return;
  turn.pending = false;
  if (result?.ok !== true) {
    _masterDeliveryUnconfirmed = !refusal;
    cancelMasterReadback(refusal
      ? `Admin-PM refused the message. ${refusal}. Queued messages were cancelled.`
      : 'Delivery unconfirmed. Check Under the Hood before retrying to avoid sending twice. Queued messages were cancelled.');
    return;
  }
  _armMasterNoReplyTimer(term);
  syncMasterAssistantTurnsFromTerminal(term);
  if (!_masterActiveDispose) {
    const hook = term && typeof term.onWriteParsed === 'function' ? term.onWriteParsed.bind(term)
      : term && typeof term.onRender === 'function' ? term.onRender.bind(term) : null;
    if (hook) {
      let disposable;
      const dispose = () => disposable?.dispose?.();
      _masterActiveDispose = dispose;
      disposable = hook(() => {
        if (_masterActiveDispose === dispose) syncMasterAssistantTurnsFromTerminal(term);
      });
    }
  }
}

/**
 * Send the composer's text into the live Admin-PM session via
 * `POST /api/master/command` (#3696), and read its reply back into
 * `#masterChatStream` (#3218 R-Gate R2 BLOCKING 3).
 *
 * Delivery used to reach into the attached ttyd iframe's own xterm
 * instance directly (`term.paste(text + '\r')`) because Admin-PM is not a
 * row in the `projects` table `/api/sessions/:project/command` resolves
 * against. That hack sent `\r` inside bracketed paste, which several
 * engine TUIs read as a newline rather than Submit, so typed messages
 * never went in (#3696) — replaced by the same server-side tmux
 * send-keys + separate `Enter` pipeline a project session's chat gets,
 * via `lib/master.js#injectMasterCommand`. The reply readback is
 * unchanged: it listens to the already-attached terminal's own
 * `term.onWriteParsed`/`term.onRender` (real xterm.js Terminal events) —
 * an event subscription, never a repeating poll — because typing on the
 * server still renders into the same pty this iframe is attached to. A
 * send made while another is still in flight queues rather than sending
 * immediately (#3218 R-Gate R6 BLOCKING 1 — see {@link _masterSendQueue}'s
 * own doc for why).
 * @returns {Promise<void>}
 */
async function sendMasterChatMessage() {
  const input = document.getElementById('masterChatInput');
  if (!input || input.readOnly) return;
  const text = input.value.trim();
  if (!text) return;
  const frame = document.getElementById('masterFrame');
  const raw = frame?._adminRaw;
  if (raw && !raw.inspect()) {
    input.readOnly = true;
    try {
      const viewer = await raw.view();
      if (!viewer || !raw.inspect() || input.value.trim() !== text) {
        appendMasterChatTurn('assistant', 'Message not sent. Reopen the terminal and check your draft.');
        return;
      }
    } finally {
      input.readOnly = false;
    }
  }
  const viewer = raw?.inspect();
  if (!viewer?.term || !viewer.binding) {
    appendMasterChatTurn('assistant', 'Message not sent. Reopen the terminal and check your draft.');
    return;
  }
  if (_masterDeliveryUnconfirmed) {
    if (!window.confirm('Previous delivery unconfirmed. Have you checked Admin-PM and verified it is safe to send?')) return;
    _masterDeliveryUnconfirmed = false;
  }
  appendMasterChatTurn('user', text);
  input.value = '';
  _masterSendQueue.push({ text, binding: viewer.binding, term: viewer.term });
  await _dispatchNextQueuedMasterSend(viewer.term);
}

function cancelMasterReadback(message) {
  if (_masterActiveTurns[0]?.pending) _masterDeliveryUnconfirmed = true;
  _clearMasterTurnTimers();
  if (_masterActiveDispose) _masterActiveDispose();
  _masterActiveDispose = null;
  if (_masterActiveTurns.length || _masterSendQueue.length) {
    appendMasterChatTurn('assistant', message || 'Terminal closed. Check delivery before resending. Queued messages were cancelled.');
  }
  _masterActiveTurns.length = 0;
  _masterSendQueue.length = 0;
  _masterActiveBaseline = [];
}

/**
 * Mount the Admin Fleet V6 Chat workspace (#3218 Req 1): a conversation
 * stream, a collapsible "Under the Hood" bar for a visible read-only viewer,
 * and a composer. Plain DOM injection into
 * `#masterPanel`, the same technique {@link addMasterRelaunchButton},
 * {@link addMasterFleetRow} and {@link addMasterAttachmentStrip} already
 * use — no new file, no `public/style.css` dependency beyond the real V6
 * classes `.v6-chat-stream`/`.v6-conversation-event`/`.v6-chat-composer`/
 * `.v6-chat-input`/`.v6-chat-attach-btn` already provide.
 *
 * Collapsed by default (`aria-expanded="false"`), per #3445 and PM Ruling
 * `PM-V683-3445-SLICE1`'s correction (Arc, 2026-12-02): the unified seat
 * experience's "CLI collapsed by default" criterion covers every seat's
 * own terminal, Admin-PM included, overriding this function's own
 * previously-shipped expanded default (#3218).
 * @returns {void}
 */
function addMasterChatWorkspace() {
  const panel = document.getElementById('masterPanel');
  const strip = document.getElementById('masterAttachmentStrip');
  if (!panel || !strip) return;

  const workspace = document.createElement('div');
  workspace.id = 'masterChatWorkspace';
  workspace.className = 'master-chat-workspace v6-chat-workspace';
  workspace.innerHTML = `
    <div id="masterChatHeader" style="display:flex;align-items:center;justify-content:space-between;padding:6px 12px;background:rgba(139,195,74,0.12);border-bottom:1px solid rgba(139,195,74,0.35);font-weight:600;font-size:13px;"><span>🧠 Admin Fleet — Admin-PM (Global Assistant)</span><button type="button" id="masterChatCloseBtn" class="banner-btn" title="Close Admin Fleet drawer and return to active view">✕ Close Admin Fleet</button></div>
    <ul id="masterChatStream" class="v6-chat-stream master-chat-stream" role="log" aria-label="Admin-PM Conversation Stream">
      <li class="v6-conversation-event is-assistant"><span class="v6-conversation-content">Admin Fleet — Admin-PM. Messages sent here go straight to the live terminal below; open "Under the Hood" for the raw CLI.</span></li>
    </ul>
    <div id="masterUnderHoodBar" style="display:flex; align-items:center; gap:8px; padding:4px 8px;">
      <button type="button" id="masterUnderHoodToggle" class="banner-btn" aria-expanded="false" aria-controls="masterFrame">Under the Hood &middot; CLI Terminal</button>
    </div>
    <div id="masterChatComposer" class="v6-chat-composer master-chat-composer" style="display:flex; gap:6px; padding:4px 8px; align-items:flex-end;">
      <button type="button" id="masterChatAttachBtn" class="v6-chat-attach-btn" title="Attach file or image"><span aria-hidden="true">📎</span></button>
      <textarea id="masterChatInput" class="v6-chat-input" rows="2" style="flex:1 1 auto;" placeholder="Message Admin-PM (Enter to send, Shift+Enter for newline, or drop/paste files)…"></textarea>
      <button type="button" id="masterChatSendBtn" class="btn btn-primary v6-chat-send-btn">Send</button>
    </div>`;

  const frameWrap = document.querySelector('#masterPanel .master-frame-wrap');
  if (frameWrap && frameWrap.parentNode) frameWrap.parentNode.insertBefore(workspace, frameWrap);
  else panel.insertBefore(workspace, strip.nextSibling);

  // Collapsed by default: the real terminal starts hidden until the
  // toggle's own click handler (below) shows it (#3445).
  const initialFrame = document.getElementById('masterFrame');
  if (initialFrame) initialFrame.classList.add('hidden');

  const closeBtn = document.getElementById('masterChatCloseBtn');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      if (state.masterOpen) toggleMaster();
    });
  }

  const toggle = document.getElementById('masterUnderHoodToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      const expanded = toggle.getAttribute('aria-expanded') !== 'false';
      const next = !expanded;
      toggle.setAttribute('aria-expanded', String(next));
      const frame = document.getElementById('masterFrame');
      if (state.masterRaw) {
        if (next) state.masterRaw.view();
        else { state.masterRaw.stop(); toggle.focus(); }
      } else if (frame) frame.classList.toggle('hidden', !next);
    });
  }

  const attachBtn = document.getElementById('masterChatAttachBtn');
  const uploadInput = document.getElementById('masterPanelUploadInput');
  if (attachBtn && uploadInput) attachBtn.addEventListener('click', () => uploadInput.click());

  const sendBtn = document.getElementById('masterChatSendBtn');
  if (sendBtn) sendBtn.addEventListener('click', () => sendMasterChatMessage());
  const input = document.getElementById('masterChatInput');
  if (input) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMasterChatMessage(); }
    });
  }
}

// ── Advisor (Morpheus) panel (#2819) ──
// Mirrors the Master panel's launch-on-first-open lifecycle one section up,
// trimmed to what the Advisor actually has: no access level, so no
// `loadAccess`/`setAccess` call anywhere below.

/**
 * Paint the Advisor status dot (header button) and the bar's status line.
 * @param {string} status - 'live' | 'pending' | 'down' | '' (unknown/neutral)
 * @param {string} [text] - Status line shown in the panel row
 */
function setAdvisorStatus(status, text) {
  const dot = document.getElementById('advisorDot');
  if (dot) {
    dot.classList.remove('live', 'pending', 'down');
    if (status) dot.classList.add(status);
  }
  if (advisorBar) advisorBar.setStatus(status, text);
}

/**
 * Toggle the Advisor panel open/closed. Opening triggers the
 * ensure-then-attach flow (launch on first open, then persist).
 */
function toggleAdvisor() {
  state.advisorOpen = !state.advisorOpen;
  const panel = document.getElementById('advisorPanel');
  const toggle = document.getElementById('advisorToggle');
  panel.inert = !state.advisorOpen;
  if (!state.advisorOpen) {
    state.advisorRaw?.stop();
    if (toggle.getClientRects?.().length) toggle.focus();
  } else state.masterRaw?.stop();
  panel.classList.toggle('open', state.advisorOpen);
  toggle.classList.toggle('active', state.advisorOpen);
  toggle.setAttribute('aria-expanded', state.advisorOpen);
  syncV6DockedChatHeader();
  if (state.advisorOpen) ensureAdvisorAttached();
}

/**
 * Insert the Advisor's own Admin Fleet pill row (#3445), mirroring
 * {@link addMasterFleetRow} — the Advisor panel has no low-context banner
 * of its own, so this is just the row. `renderMasterUtilitySeats` paints
 * both rows from the one `/api/master/status` fetch `refreshMasterDot`
 * already makes; this only needs to exist in the DOM before that first
 * paint runs.
 * @param {string} prefix - Mounted bar's id prefix (`advisorPanel`).
 * @returns {void}
 */
function addAdvisorFleetRow(prefix) {
  const bar = document.getElementById(`${prefix}Bar`);
  if (!bar || !bar.parentNode) return;
  const seatsRow = document.createElement('div');
  seatsRow.id = 'advisorUtilitySeatsRow';
  seatsRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;padding:4px 8px;font-size:12px;opacity:0.85;';
  bar.parentNode.insertBefore(seatsRow, bar.nextSibling);
}

/**
 * Open the Advisor panel with its settings strip expanded, from the Master
 * Settings modal's cross-link (#2874) — the Discord advisory fields live in
 * the Advisor bar's one strip, not duplicated inside the Master modal.
 * @returns {Promise<void>}
 */
async function openAdvisorSettingsFromMaster() {
  if (masterSettings) masterSettings.close();
  if (!state.advisorOpen) toggleAdvisor();
  if (advisorBar) await advisorBar.openSettingsStrip();
}

/**
 * Refresh the Admin-Advisor seat badge after a confirmed kill (#3541 R15 —
 * same cross-car split, and same "re-read, never synthesize" correction,
 * as `onMasterKilled`: the provider call site,
 * `public/api-helper.js#killAdvisor` calling `deps.onKilled()` on success,
 * is W1-A's own; this is only the consumer). A kill proves liveness false
 * but says nothing about the still-configured engine/model, which a fresh
 * `refreshAdvisorDot()` read reports honestly instead of this function
 * guessing at it. Already generation-guarded against a stale concurrent
 * read by `refreshAdvisorDot()` itself.
 * @returns {Promise<void>}
 */
function onAdvisorKilled() {
  return refreshAdvisorDot();
}

/**
 * Ensure the Advisor session exists, then attach the terminal iframe.
 * Re-entrant-guarded; safe to re-run on every panel open, same reasoning as
 * `ensureMasterAttached`.
 * @returns {Promise<void>}
 */
async function ensureAdvisorAttached() {
  if (state.advisorEnsuring) return;
  state.advisorEnsuring = true;
  setAdvisorStatus('pending', 'Starting Advisor session…');
  // #3541 Dual-PRR REVISE round 2: a ticket for `state.advisorStatus`
  // itself, taken BEFORE this call's own await — not a re-entrancy guard
  // (that is `state.advisorEnsuring`, unaffected) but an ORDERING one
  // against `refreshAdvisorDot`'s own, separate one-shot read, which can
  // already be in flight (page load) when this runs and can resolve LATER
  // than this call's own POST. Without it, that earlier, slower, pre-launch
  // GET — still carrying `exists:false`/no engine from before this launch —
  // overwrites the correct post-launch state the moment it finally
  // resolves, with nothing left to ever correct it again. Same shared-ticket
  // shape `public/landing.js#loadProjects`'s own `_awarenessGeneration`
  // already uses for an analogous overlapping-poll race.
  const myAdvisorStatusGeneration = (state._advisorStatusGeneration = (state._advisorStatusGeneration || 0) + 1);
  const result = await api('/api/advisor/launch', { method: 'POST' });
  state.advisorEnsuring = false;
  if (!result) {
    const unknown = api.lastErrorCode === 'ADVISOR_LIVENESS_UNKNOWN';
    setAdvisorStatus(unknown ? '' : 'down', api.lastError || 'Failed to start the Advisor session');
    return;
  }
  setAdvisorStatus('live', result.created ? 'Advisor session started' : 'Advisor session live');
  if (advisorBar) advisorBar.loadModel(result.engine || null);
  // #3541 Dual-PRR REVISE: the Admin Fleet seat badge must react to a
  // successful ensure/launch too, not only to the one-shot `GET
  // /api/advisor/status` read that can land long before this ever runs.
  // `result.engine` is already `_resolveAdvisorEngineId`'s own answer (see
  // `ensureAdvisorSession`'s `base.engine`), the same resolved value
  // `advisorBar.loadModel` just above already trusts — never a guess, and
  // stored under `resolvedEngine` to match `GET /api/advisor/status`'s own
  // field name. Gated on the ticket still being current: a NEWER ensure (a
  // second click) or a NEWER status read must win over this one, not the
  // reverse.
  if (myAdvisorStatusGeneration === state._advisorStatusGeneration) {
    state.advisorStatus = Object.assign({}, state.advisorStatus, {
      exists: true,
      settings: Object.assign({}, state.advisorStatus && state.advisorStatus.settings, {
        resolvedEngine: result.engine || null,
        model: result.model || null
      })
    });
    repaintAdminFleetSeats();
  }
  attachAdvisorFrame();
  startAdvisorChat();
}

/**
 * Prepare the Advisor viewer without opening a terminal.
 * Same shared readiness-retry pipeline every terminal surface gets.
 */
function attachAdvisorFrame() {
  const frame = document.getElementById('advisorFrame');
  if (frame._adminRaw) return frame._adminRaw;
  const theme = () => (state.config && state.config.theme) || 'dark';
  window.tcWireTerminalFrame(window, frame, theme);
  state.advisorRaw = window.tcAdminRaw?.('advisorFrame', {
    theme, target: () => ({ seat: 'advisor' }),
    current: () => state.advisorOpen && !state.advisorEnsuring
  });
  return state.advisorRaw;
}

/**
 * One-shot status probe at page load so the header dot reflects whether the
 * Advisor session is already live before the panel is ever opened — same
 * reasoning as `refreshMasterDot`, without the access/Medusa painting the
 * Advisor has none of.
 * @returns {Promise<void>}
 */
async function refreshAdvisorDot() {
  // #3541 Dual-PRR REVISE round 2: taken before the await, same shared
  // ticket `ensureAdvisorAttached` takes before its own — see that
  // function's doc comment for the exact race this closes. This read is
  // the slow, OLDER side of the race in the reported shape (a page-load GET
  // racing a fast operator click's launch), but the ticket makes the guard
  // symmetric: whichever of the two genuinely finishes last wins, not
  // whichever happens to be textually "the launch".
  const myAdvisorStatusGeneration = (state._advisorStatusGeneration = (state._advisorStatusGeneration || 0) + 1);
  const status = await api('/api/advisor/status');
  if (!status) return;
  if (myAdvisorStatusGeneration !== state._advisorStatusGeneration) return;
  // Read by the Admin Fleet seat pill switcher (#3541) for Admin-Advisor's
  // own engine/model/status badge — Advisor has no project row of its own,
  // so this one-shot read (see this function's own doc comment for why it
  // is one-shot, not polled) is the only source for it.
  state.advisorStatus = status;
  // #3541 PRR-B: this one-shot read can land after the Admin Fleet seat
  // row's own first paint (`refreshMasterDot()`, also one-shot, racing this
  // same page-load sequence) — without this, Admin-Advisor's badge stays
  // stuck on whatever it showed before this arrived (honest "offline", but
  // never corrected once a real answer exists).
  repaintAdminFleetSeats();
  if (advisorBar) advisorBar.loadModel((status.settings && status.settings.engine) || null);
  if (status.exists) {
    setAdvisorStatus('live');
    return;
  }
  if (status.exists === null) {
    const read = window.tcAdvisorRead(status);
    setAdvisorStatus('', [read.why, read.remedy].filter(Boolean).join(' '));
  }
}

/** The Advisor's native chat stream (#3470), live while the panel is open. */
let advisorChatStream = null;

/** The panel's fixed first line, kept above the live conversation. */
const ADVISOR_CHAT_INTRO = '<li class="v6-conversation-event is-assistant"><span class="v6-conversation-content">Admin Fleet — Advisor (Morpheus). Messages sent here go to the live Advisor; open "Under the Hood" for the raw CLI.</span></li>';

/**
 * Draw a chat stream view into the Advisor panel (#3470) in the session
 * chat's own bubble markup, keeping the reader at the bottom only when they
 * already were.
 * @param {object} view - A `tcV6CreateChatStream` view
 */
function renderAdvisorChat(view) {
  const stream = document.getElementById('advisorChatStream');
  if (!stream) return;
  const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 40;
  // v6-shell.js loads before this file on every page that mounts the panel;
  // without it, say so in plain text rather than drawing nothing.
  const body = typeof window.tcV6ChatStreamMarkup === 'function'
    ? window.tcV6ChatStreamMarkup(view, 'Advisor')
    : (view && view.error ? `<li class="v6-conversation-event is-error" role="alert"><span class="v6-conversation-content">${esc(view.error)}</span></li>` : '');
  stream.innerHTML = ADVISOR_CHAT_INTRO + body;
  if (atBottom) stream.scrollTop = stream.scrollHeight;
}

/**
 * Start the Advisor's native chat (#3470): read its pane through
 * `GET /api/advisor/peek` and send through `POST /api/advisor/send`, the one
 * sender. Idempotent, and a restart after the panel reopens; a missing stream
 * helper leaves the panel as it is.
 */
function startAdvisorChat() {
  if (advisorChatStream || typeof window.tcV6CreateChatStream !== 'function') {
    if (advisorChatStream) advisorChatStream.start();
    return;
  }
  advisorChatStream = window.tcV6CreateChatStream({
    peek: async () => {
      const res = await api('/api/advisor/peek?lines=2000');
      return res || { error: api.lastError || 'The Advisor did not answer' };
    },
    send: async (text) => {
      const res = await apiMutate('/api/advisor/send', 'POST', { text });
      return res && res.ok ? { ok: true } : { ok: false, error: api.lastError || 'The message did not reach the Advisor' };
    },
    onUpdate: renderAdvisorChat,
    // Polling stops itself once the panel closes; reopening restarts it.
    active: () => Boolean(state.advisorOpen)
  });
  advisorChatStream.start();
}

/**
 * Send the composer's message through the chat stream (#3470). There is no
 * other path: the message is never typed into the terminal frame, so one
 * send is one message.
 */
async function sendAdvisorChatMessage() {
  const input = document.getElementById('advisorChatInput');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  if (!advisorChatStream) startAdvisorChat();
  if (!advisorChatStream) {
    renderAdvisorChat({ turns: [], pending: [], error: 'The Advisor chat is not available on this page.' });
    return;
  }
  input.value = '';
  const result = await advisorChatStream.send(text);
  if (!result.ok && !input.value) input.value = text;
}

/**
 * Mount the Advisor's own V6 Chat workspace (#3445): a conversation stream,
 * a collapsible "Under the Hood" bar for a visible read-only viewer,
 * and a composer. Plain DOM injection into
 * `#advisorPanel`, the same technique {@link addMasterChatWorkspace} uses —
 * reuses its `.master-chat-workspace`/`.master-chat-stream`/
 * `.master-chat-composer` classes directly (already theme-safe, not
 * Master-specific despite the name), so no new `public/style.css` rule is
 * needed for the workspace shell itself. Collapsed by default
 * (`aria-expanded="false"`), unlike Master's own toggle
 * (test/master-pane-frontend.test.js locks Master's default at `"true"`,
 * untouched here) — this is a new surface, not an established one.
 *
 * The stream shows the session chat's native reply bubbles (#3470): once the
 * Advisor is attached, {@link startAdvisorChat} feeds it from the shared
 * v6 chat stream (`tcV6CreateChatStream`, reading the pane with the session
 * chat's own parser through `GET /api/advisor/peek`), and the composer sends
 * only through {@link sendAdvisorChatMessage} (`POST /api/advisor/send`),
 * never by typing into the terminal frame.
 * @returns {void}
 */
function addAdvisorChatWorkspace() {
  const panel = document.getElementById('advisorPanel');
  if (!panel) return;

  const workspace = document.createElement('div');
  workspace.id = 'advisorChatWorkspace';
  workspace.className = 'master-chat-workspace v6-chat-workspace';
  workspace.innerHTML = `
    <div id="advisorChatHeader" style="display:flex;align-items:center;justify-content:space-between;padding:6px 12px;background:rgba(139,195,74,0.12);border-bottom:1px solid rgba(139,195,74,0.35);font-weight:600;font-size:13px;"><span>🕶️ Admin Fleet — Advisor (Morpheus)</span><button type="button" id="advisorChatCloseBtn" class="banner-btn" title="Close Admin Fleet drawer and return to active view">✕ Close Admin Fleet</button></div>
    <ul id="advisorChatStream" class="v6-chat-stream master-chat-stream" role="log" aria-label="Advisor Conversation Stream">${ADVISOR_CHAT_INTRO}</ul>
    <div id="advisorUnderHoodBar" style="display:flex; align-items:center; gap:8px; padding:4px 8px;">
      <button type="button" id="advisorUnderHoodToggle" class="banner-btn" aria-expanded="false" aria-controls="advisorFrame">Under the Hood &middot; CLI Terminal</button>
    </div>
    <div id="advisorChatComposer" class="v6-chat-composer master-chat-composer" style="display:flex; gap:6px; padding:4px 8px; align-items:flex-end;">
      <textarea id="advisorChatInput" class="v6-chat-input" rows="2" style="flex:1 1 auto;" placeholder="Message Advisor (Enter to send, Shift+Enter for newline)…"></textarea>
      <button type="button" id="advisorChatSendBtn" class="btn btn-primary v6-chat-send-btn">Send</button>
    </div>`;

  const frameWrap = document.querySelector('#advisorPanel .master-frame-wrap');
  if (frameWrap && frameWrap.parentNode) frameWrap.parentNode.insertBefore(workspace, frameWrap);
  else panel.appendChild(workspace);

  // Collapsed by default: the real terminal starts hidden until the
  // toggle's own click handler (below) shows it.
  const frame = document.getElementById('advisorFrame');
  if (frame) frame.classList.add('hidden');

  const closeBtn = document.getElementById('advisorChatCloseBtn');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      if (state.advisorOpen) toggleAdvisor();
    });
  }

  const toggle = document.getElementById('advisorUnderHoodToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      const expanded = toggle.getAttribute('aria-expanded') !== 'false';
      const next = !expanded;
      toggle.setAttribute('aria-expanded', String(next));
      const hoodFrame = document.getElementById('advisorFrame');
      if (state.advisorRaw) {
        if (next) state.advisorRaw.view();
        else { state.advisorRaw.stop(); toggle.focus(); }
      } else if (hoodFrame) hoodFrame.classList.toggle('hidden', !next);
    });
  }

  const sendBtn = document.getElementById('advisorChatSendBtn');
  if (sendBtn) sendBtn.addEventListener('click', () => sendAdvisorChatMessage());
  const input = document.getElementById('advisorChatInput');
  if (input) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendAdvisorChatMessage(); }
    });
  }
}

/**
 * Repaint the Admin Fleet seat badges (#3541) from whatever
 * `refreshMasterDot()` last cached, with NO network fetch — for the
 * triggers that are not themselves a fresh `/api/master/status` read: a
 * project-data render (`renderProjects()`, every ten-second poll and every
 * explicit project-list refresh) and the Advisor's own one-shot status
 * arriving later than the seat row's first paint (PRR-B, R2: `refreshMasterDot()`'s
 * own one-shot paint can run before `state.projects` is populated at all,
 * and before `state.advisorStatus` exists, painting every real utility seat
 * "not yet started" / Admin-Advisor "offline" — a stale initial read with
 * nothing to ever correct it, since neither arrival previously re-triggered
 * this row).
 *
 * A safe no-op until `refreshMasterDot()` has run at least once and cached
 * what it knows (`state._renderMasterUtilitySeats`/`state._adminFleetSeats`).
 * @returns {void}
 */
function repaintAdminFleetSeats() {
  if (typeof state._renderMasterUtilitySeats !== 'function' || !state._adminFleetSeats) return;
  state._renderMasterUtilitySeats(state._adminFleetSeats, state._masterSeatInfo || null);
}

/**
 * One-shot status probe at page load so the header dot reflects whether the
 * master session is already live before the panel is ever opened.
 *
 * No polling — and NOT because the no-UI-timers norm forbids one. This comment
 * used to cite it as the reason, which is a mis-citation the next reader would
 * inherit: #98/#268 governs timer-driven LIFECYCLE (auto-dismiss, revert,
 * redirect, blind reload), and `reconnect-policy.js` records a poll explicitly
 * as inside the norm. The real reason is that this page has nothing to poll FOR:
 * it repaints on open and on ensure, which covers every moment the panel is
 * visible, so a clock would buy a cosmetic refresh of a closed panel.
 *
 * The residual, accepted deliberately: a panel left open while another surface
 * flips the access level shows a stale segment until something touches it. It
 * cannot ACT on that stale value — the bar re-fetches before every flip — and
 * that is the half that matters.
 *
 * #3541 PRR-B: its Admin Fleet seat row is the one exception to "nothing to
 * poll for" above — it is additionally repainted (cheaply, no new fetch) by
 * {@link repaintAdminFleetSeats} whenever `state.projects` or
 * `state.advisorStatus` next change, so this function's own one-shot fetch
 * is not the only moment that row can ever become correct.
 */
async function refreshMasterDot() {
  // Nested, not top-level siblings (#3137): `test/master-unknown-frontend.test.js`
  // lifts `refreshMasterDot` in isolation and runs it standalone, so a
  // top-level sibling function referenced from inside it is an undefined
  // free variable there even though it exists in the real page. Neither
  // helper holds state across calls, so nesting (rather than a
  // `typeof x !== 'undefined'` guard) is the clean fix.

  /**
   * The Admin Fleet's unified pill switcher (#3445): the lead (Admin-PM,
   * always live) plus its utility seats from `status.adminFleet.utilitySeats`
   * (`lib/master.js#ADMIN_FLEET`) — `Admin-Advisor` links to the real
   * Advisor workspace; the rest are honest, inert placeholders (see that
   * constant's own docstring for why). Painted into BOTH `#masterPanel`'s
   * and `#advisorPanel`'s own row (`addMasterFleetRow`/`addAdvisorFleetRow`
   * each create one), so the switcher reads as one drawer's controls no
   * matter which panel is physically open underneath — `toggleMaster()`/
   * `toggleAdvisor()` themselves stay independent toggles
   * (test/v6-shell-v675-grok-and-forcesend.test.js locks that both CAN be
   * open at once when called directly); `switchSeat` below is the new,
   * additive entry point the pills use instead, closing the other panel
   * first so only one is ever visible from this row's own clicks.
   * @param {{name: string, wired: boolean, panel: (string|null)}[]} seats
   * @param {{exists?: (boolean|null), settings?: {engine?: (string|null)}}|null} [masterInfo]
   *   Admin-PM's own `GET /api/master/status` reading (#3541's lead-chip
   *   badge) — omittable so every existing caller/test of this function
   *   that does not pass it keeps rendering exactly as before.
   * @returns {void}
   */
  function renderMasterUtilitySeats(seats, masterInfo) {
    if (!Array.isArray(seats)) return;

    /**
     * Switch to one seat, mutually exclusive by construction. A pending
     * (unwired) seat is an honest no-op; its `title` already says why.
     * @param {string} key
     * @returns {void}
     */
    function switchSeat(key) {
      if (key === 'admin-pm') {
        if (state.advisorOpen) toggleAdvisor();
        if (!state.masterOpen) toggleMaster();
      } else if (key === 'admin-advisor') {
        if (state.masterOpen) toggleMaster();
        if (!state.advisorOpen) toggleAdvisor();
      } else {
        return;
      }
      paint();
    }

    /**
     * Click handler for one of the four real utility seats
     * (admin-claude/codex/agy/grok, never admin-pm/admin-advisor — those go
     * through {@link switchSeat}). An operator-gated, idempotent ensure for
     * ONLY this seat (never the other three, never
     * `ensureAllUtilitySeats`'s bulk route) via `POST
     * /api/master/utility-seats/<key>/ensure`. Failure is shown in place —
     * the chip's own `title` — with no navigation; success opens the real
     * session the exact same way an ordinary project's "Open" link already
     * does (`/session/<project>`), so no second session-opening mechanism
     * is invented here (#3443 follow-up, Architect Ruling A683-3477-R1 B2).
     * @param {string} key
     * @param {HTMLButtonElement} chip
     * @returns {Promise<void>}
     */
    async function openUtilitySeat(key, chip) {
      if (chip.disabled) return;
      const originalTitle = chip.title;
      chip.disabled = true;
      state.masterRaw?.stop();
      state.advisorRaw?.stop();
      chip.title = 'Starting…';
      let succeeded = false;
      try {
        const result = await apiMutate(`/api/master/utility-seats/${encodeURIComponent(key)}/ensure`, 'POST', {});
        if (!result || !result.ok) {
          chip.title = api.lastError || 'Could not start this seat';
          return;
        }
        succeeded = true;
        window.location.href = `/session/${encodeURIComponent(result.project)}`;
      } finally {
        // Always re-enabled, win or lose, so a failed attempt can be retried.
        // The title is restored only on success: setting location.href does
        // not unload the current document synchronously, so this still runs
        // right after it -- harmless there, since the navigation it is
        // racing against discards the whole page moments later. On failure
        // the title is the error message chip.title was just set to above,
        // and must survive this block, not be wiped back to the original
        // "Open ...'s live session" text. The `document.body.contains` guard
        // is for the genuinely stale case: a repaint (another
        // /api/master/status poll) already replaced this row's innerHTML
        // while the request was in flight, leaving `chip` detached.
        if (document.body.contains(chip)) {
          chip.disabled = false;
          if (succeeded) chip.title = originalTitle;
        }
      }
    }

    // Engine short codes for the compact badge (#3541), matching the same
    // 2-letter convention the v6 sidebar's own member badges already use
    // (public/v6-shell.js#ENGINE_CODES, out of this car's file envelope) so
    // an operator reads the same shorthand in both places — duplicated as a
    // tiny read-only table rather than imported, since the two files share
    // no module for presentational constants like this one.
    const SEAT_ENGINE_CODES = Object.freeze({
      claude: 'CC', codex: 'CX', antigravity: 'AG', grok: 'GK', aider: 'AI'
    });

    /**
     * Classify one seat's live state from REAL backend data only — never
     * hardcoded or guessed (#3541 acceptance criteria). `project` is the
     * seat's own enriched row from `GET /api/projects` (already kept fresh
     * by the dashboard's existing poll — no new fetch added for the four
     * real utility seats); `advisorInfo` is `GET /api/advisor/status`'s own
     * reading (coarser: it has no `idle`/`wrapping` detail, only whether a
     * session exists, so Admin-Advisor's badge is honestly less granular
     * than the other four's — never backfilled with an invented state).
     * @param {object|null} project
     * @param {{exists?: (boolean|null)}|null} advisorInfo
     * @returns {{state: string, color: string, label: string}}
     */
    function seatLiveState(project, advisorInfo) {
      // amber/red/green/muted — never conveyed by color alone (#3541 AC2):
      // every state also carries a non-color `label`, read into this pill's
      // `aria-label`/`title`, and the dot itself is decoration alongside
      // visible text, not the only carrier of the fact (WCAG 1.4.1).
      const COLORS = { live: '#2ea043', wrapping: '#f0a020', degraded: '#f0a020', offline: '#8b8b8b', error: '#f85149' };
      if (advisorInfo !== undefined) {
        if (advisorInfo && advisorInfo.exists === true) return { state: 'live', color: COLORS.live, label: 'live' };
        if (advisorInfo && advisorInfo.exists === null) return { state: 'degraded', color: COLORS.degraded, label: 'status unknown' };
        return { state: 'offline', color: COLORS.offline, label: 'offline' };
      }
      const session = project && project.session;
      if (!session) return { state: 'offline', color: COLORS.offline, label: project ? 'offline' : 'not yet started' };
      if (session.active === null) return { state: 'degraded', color: COLORS.degraded, label: 'status unknown' };
      if (!session.active) return { state: 'offline', color: COLORS.offline, label: 'offline' };
      if (session.wrapping && session.wrapping.stale) return { state: 'error', color: COLORS.error, label: 'wrap stalled' };
      if (session.wrapping) return { state: 'wrapping', color: COLORS.wrapping, label: 'wrapping' };
      if (session.wrapBlocked) return { state: 'error', color: COLORS.error, label: session.wrapBlocked.failed ? 'wrap failed' : 'wrap blocked' };
      // No finer-grained activity signal exists on this payload: `GET
      // /api/projects`'s real projection (`lib/projects.js#_liveSession`)
      // carries `active`/`wrapping` and nothing like `idle` — that field
      // lives only on a DIFFERENT route's shape
      // (`lib/sessions.js#getSessionStatus`, `GET
      // /api/sessions/:project/status`), which this seat row never fetches.
      // An earlier version of this function read `session.idle` here, always
      // `undefined` in production, so it silently always fell through to a
      // fabricated "working" — exactly the "never hardcoded or guessed"
      // acceptance criterion this function exists to satisfy. Same coarse
      // `live` the Advisor/Admin-PM branches above already use when only
      // presence, not activity detail, is known.
      return { state: 'live', color: COLORS.live, label: 'live' };
    }

    /**
     * The compact engine code + status dot prefixed onto one wired seat's
     * visible name (#3541), plus an `aria-label`/`title` carrying the same
     * facts in words — engine, model (when a project has one selected) and
     * live state — so the fact never depends on seeing the dot's color.
     * @param {{key: string, name: string}} seat
     * @param {object|null} project - The seat's own project row, or null for
     *   Admin-Advisor (which has none) or an unprovisioned utility seat.
     * @param {object|null} [advisorInfo] - `GET /api/advisor/status`'s
     *   reading, passed only for the Admin-Advisor seat.
     * @returns {{badge: string, label: string}}
     */
    function seatIndicator(seat, project, advisorInfo) {
      // `resolvedEngine`, never the raw stored pin (#3541 Dual-PRR): the pin
      // alone can name an engine that is not installed or not the one that
      // would actually run, and `_resolveAdvisorEngineId`/`_masterRuntime`
      // already judge that for the real launch path — echoing the raw pin
      // here would show an engine the seat cannot actually start with.
      const engineId = advisorInfo !== undefined
        ? (advisorInfo && advisorInfo.settings && advisorInfo.settings.resolvedEngine) || null
        : (project && project.engine && project.engine.id) || null;
      const model = advisorInfo !== undefined
        ? (advisorInfo && advisorInfo.settings && advisorInfo.settings.model) || null
        : (project && project.model) || null;
      const code = engineId ? (SEAT_ENGINE_CODES[engineId] || engineId.slice(0, 2).toUpperCase()) : '--';
      const live = seatLiveState(project, advisorInfo);
      const engineText = engineId ? `engine ${engineId}${model ? ` (${model})` : ''}` : 'no engine selected';
      const label = `${seat.name}: ${live.label}, ${engineText}`;
      const badge = `<span class="master-seat-chip-badge" style="display:inline-flex;align-items:center;gap:3px;`
        + `margin-right:4px;padding:0 3px;border:1px solid currentColor;border-radius:3px;font-size:10px;`
        + `font-weight:600;opacity:0.85;" aria-hidden="true">${esc(code)}`
        + `<span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${live.color};"></span>`
        + `</span>`;
      return { badge, label };
    }

    function paint() {
      const activeKey = state.advisorOpen ? 'admin-advisor' : (state.masterOpen ? 'admin-pm' : null);
      // PRR-A W1: active state must be exposed through `aria-pressed`, not
      // visual-only (the `-active` class alone) -- every pill, wired or
      // pending, is a real `<button>` so all six carry it consistently. A
      // pending seat is additionally `disabled` (native, so it cannot be
      // clicked or focused by assistive tech) rather than a plain `<span>`.
      // `masterInfo` is omittable (see this function's own @param doc) —
      // when a caller has not passed it, the lead chip renders exactly as
      // it did before this badge existed, rather than guessing a status
      // for Admin-PM from data it was never given.
      const leadBadge = masterInfo ? seatIndicator({ name: 'Admin-PM' }, null, masterInfo) : null;
      const leadChip = `<button type="button" class="master-seat-chip master-seat-chip-live master-seat-chip-lead`
        + `${activeKey === 'admin-pm' ? ' master-seat-chip-active' : ''}" data-seat="admin-pm" `
        + `aria-pressed="${activeKey === 'admin-pm'}"`
        + `${leadBadge ? ` title="${esc(leadBadge.label)}" aria-label="${esc(leadBadge.label)}"` : ''}>`
        + `${leadBadge ? leadBadge.badge : ''}Admin-PM</button>`;
      const seatChips = seats.map((seat) => {
        if (seat.wired && seat.panel === 'advisor') {
          const { badge, label } = seatIndicator(seat, null, state.advisorStatus || null);
          return `<button type="button" class="master-seat-chip master-seat-chip-live`
            + `${activeKey === 'admin-advisor' ? ' master-seat-chip-active' : ''}" data-seat="${esc(seat.key)}" `
            + `aria-pressed="${activeKey === 'admin-advisor'}" title="${esc(label)}" aria-label="${esc(label)}">${badge}${esc(seat.name)}</button>`;
        }
        // A real utility seat (#3443/#3467): `wired: true`, no panel of its
        // own — opening it navigates to its real session (see
        // `openUtilitySeat`), never toggles an in-drawer panel the way
        // Admin-PM/Admin-Advisor do, so it carries its own class
        // (`master-seat-chip-utility`, wired to `openUtilitySeat` below,
        // never to `switchSeat`) and no `aria-pressed` (it is an action, not
        // a toggle).
        if (seat.wired) {
          const project = (state.projects || []).find((p) => p.name === seat.name) || null;
          const { badge, label } = seatIndicator(seat, project, undefined);
          return `<button type="button" class="master-seat-chip master-seat-chip-utility" data-seat="${esc(seat.key)}" `
            + `title="Open ${esc(seat.name)}'s live session (${esc(label)})" aria-label="${esc(label)}">${badge}${esc(seat.name)}</button>`;
        }
        return `<button type="button" class="master-seat-chip master-seat-chip-pending" data-seat="${esc(seat.key)}" `
          + `disabled aria-pressed="false" title="Utility seat — not yet wired to a live session">${esc(seat.name)}</button>`;
      }).join('');
      const markup = leadChip + seatChips;
      for (const rowId of ['masterUtilitySeatsRow', 'advisorUtilitySeatsRow']) {
        const row = document.getElementById(rowId);
        if (!row) continue;
        row.innerHTML = markup;
        row.querySelectorAll('.master-seat-chip-live').forEach((chip) => {
          chip.addEventListener('click', () => switchSeat(chip.dataset.seat));
        });
        row.querySelectorAll('.master-seat-chip-utility').forEach((chip) => {
          chip.addEventListener('click', () => openUtilitySeat(chip.dataset.seat, chip));
        });
      }
    }

    paint();
  }

  /**
   * Show or clear the low-context banner from a `/api/master/status` reading's
   * `continuity` field (`lib/master-continuity.js#evaluateContinuityHealth`) —
   * already computed server-side (#2120); this only paints it. Fires at
   * `status === 'critical'` (<=15% remaining by that module's own default
   * threshold — the dispatch's "<=15%"), matching the wording the dispatch asked
   * for without inventing a second threshold here.
   * @param {{status: string, remainingPercent: (number|null)}|null} continuity
   * @returns {void}
   */
  function setMasterLowContextBanner(continuity) {
    const banner = document.getElementById('masterLowContextBanner');
    const text = document.getElementById('masterLowContextText');
    if (!banner || !text) return;
    const critical = Boolean(continuity && continuity.status === 'critical');
    banner.classList.toggle('hidden', !critical);
    if (!critical) return;
    const pct = typeof continuity.remainingPercent === 'number' ? Math.round(continuity.remainingPercent) : null;
    text.textContent = pct === null
      ? 'Admin-PM is low on context.'
      : `Admin-PM is low on context (${pct}% remaining).`;
  }

  // #3541 Dual-PRR REVISE round 2: the identical overlapping-call race
  // `refreshAdvisorDot`/`ensureAdvisorAttached` were just fixed for —
  // `wrapAndRelaunchMaster()` re-invokes this whole function after its own
  // action completes, which can resolve BEFORE an earlier, slower call of
  // this same function (e.g. the page-load one) finishes, letting the
  // earlier call's stale fetch overwrite the fresher repaint the moment it
  // resolves. Ticket taken before the await, same shared-counter shape
  // `refreshAdvisorDot` uses (see its own doc comment for the full
  // reasoning); guards the WHOLE rest of this function, not just the seat
  // row, since a stale `/api/master/status` read should affect nothing once
  // superseded.
  const myMasterStatusGeneration = (state._masterStatusGeneration = (state._masterStatusGeneration || 0) + 1);
  const status = await api('/api/master/status');
  if (!status) return;
  if (myMasterStatusGeneration !== state._masterStatusGeneration) {
    // #3541 PRR-B R5: superseded, so every LIVENESS fact in this payload is
    // stale and is dropped — but the fleet's seat list is the row's shape,
    // not its liveness. A newer `ensureMasterAttached()` that won the ticket
    // writes only `state._masterSeatInfo`, and its repaint is a no-op while
    // the renderer and seat list below are uncached; returning without them
    // left both Admin Fleet rows empty until something else happened to
    // fetch. So cache them if nothing newer already has, then paint from
    // whatever newer liveness is cached — never from this read's own.
    if (status.adminFleet && !state._adminFleetSeats) {
      state._renderMasterUtilitySeats = renderMasterUtilitySeats;
      state._adminFleetSeats = status.adminFleet.utilitySeats;
      renderMasterUtilitySeats(state._adminFleetSeats, state._masterSeatInfo || null);
    }
    return;
  }
  // The access controls paint from THIS fetch rather than issuing their own.
  // Two calls answering the same question is how the dashboard and the session
  // came to disagree about everything else the bar had to reunify.
  if (masterBar) masterBar.setAccess(status.settings || null);
  // The Medusa control paints from the same fetch (#996) — `medusa` is a
  // top-level field of the status, beside `settings`.
  if (masterBar) masterBar.setMedusa(status.medusa || null);
  // The model pill is painted from the Master's OWN engine, whatever the
  // status says about liveness — an unreachable master still has a configured
  // engine, and hiding the pill would lose that.
  // `settings.resolvedEngine`, NOT `status.engine` — there is no top-level
  // engine on this payload, so the first version of this passed `undefined` and
  // the pill stayed hidden on exactly the surface the finding was raised
  // against. `resolvedEngine` is what will actually run (`settings.engine` is
  // the stored preference and is null when unpinned), which is the same value
  // the ensure response carries as `engine`, so both pages paint from one fact.
  if (masterBar) masterBar.loadModel((status.settings && status.settings.resolvedEngine) || null);
  // #3137 — painted unconditionally, before the liveness branches below:
  // the fleet shape and the low-context banner are both facts about THIS
  // fetch's payload, not about whether `exists` is currently true.
  // `resolvedEngine`, not `settings.engine`: what will actually run, same
  // value `masterBar.loadModel` above already paints from, so Admin-PM's
  // own seat badge (#3541) never disagrees with the control bar beside it.
  const masterSeatInfo = {
    exists: status.exists,
    settings: {
      resolvedEngine: (status.settings && status.settings.resolvedEngine) || null,
      // #3541 Dual-PRR: the seat badge's model fact, already resolved by
      // `_masterRuntime`/`masterSettings` server-side — `null` means
      // "follow the effective engine's own default" honestly, never a guess.
      model: (status.settings && status.settings.model) || null
    }
  };
  if (status.adminFleet) {
    // Cached so {@link repaintAdminFleetSeats} can repaint this row later,
    // from triggers that are not themselves a fresh `/api/master/status`
    // read (#3541 PRR-B) — `renderMasterUtilitySeats` itself is freshly
    // declared, nested, on every call here, so the reference is only ever
    // as current as this fetch; that is fine, since it closes over nothing
    // that changes between fetches.
    state._renderMasterUtilitySeats = renderMasterUtilitySeats;
    state._adminFleetSeats = status.adminFleet.utilitySeats;
    state._masterSeatInfo = masterSeatInfo;
    renderMasterUtilitySeats(status.adminFleet.utilitySeats, masterSeatInfo);
  }
  setMasterLowContextBanner(status.continuity || null);
  if (status.exists) {
    setMasterStatus('live');
    return;
  }
  // `exists: null` is tmux declining to answer, not the master being down, and
  // the two used to be the same silence: the dot stayed neutral and the row
  // still read "Checking…", so a wedged tmux was indistinguishable from a master
  // nobody had started. Opening the panel then fired an ensure that failed on
  // the same unresponsive server and reported "Failed to start" — blaming the
  // start for a condition that predates it.
  //
  // Said in words rather than as a fourth dot colour: the dot is a two-pixel
  // affordance already carrying three meanings, and "we could not look" is not
  // a degree of down.
  //
  // Rendered through the shared degraded-read vocabulary rather than a sentence
  // written here, because a project card on this same page already names the
  // cause AND the remedy for this exact wedge — a master row that named neither,
  // two elements away, would be the same condition explained two ways. That
  // module exists so a new source joins in one place instead of growing another
  // render path.
  if (status.exists === null) {
    const read = window.tcMasterRead(status);
    setMasterStatus('', [read.why, read.remedy].filter(Boolean).join(' '), true);
  }
}

// ── Master settings modal ──
// The modal, its Hard-rules editor and its save handler moved into
// `public/api-helper.js` as `tcCreateMasterSettings`, because the Master's
// settings must also be reachable from inside a session — the operator had to
// leave the session and return to the dashboard to change what the Master is
// allowed to do. Both surfaces mount the same component; the dashboard passes
// its own status-dot painter so a failed open still reports where the gear is.
const masterSettings = window.tcCreateMasterSettings({
  api,
  apiMutate,
  esc,
  buildEngineOptions,
  state,
  onOpenError: (message) => { setMasterStatus('down', message, true); if (masterBar) masterBar.setError(message); },
  // The gear and the bar are two controls for one setting, and on this
  // surface the gear sits INSIDE the bar. A save here must move the toggle,
  // or the operator watches it keep saying the old level.
  onSaved: () => { if (masterBar) masterBar.loadAccess(); },
  // #2874 — the Master Settings modal links out to the Advisor's own strip
  // rather than duplicating the Discord advisory fields inside this modal.
  onOpenAdvisorSettings: openAdvisorSettingsFromMaster
});

// The settings-warnings banner (#1148, #758), from the same builder the session
// page uses, so the two surfaces cannot drift.
{
  const warnHost = document.getElementById('settingsWarningsHost');
  if (warnHost) warnHost.innerHTML = window.tcSettingsWarningsMarkup();
}

/**
 * Whether this page load is a Master popout window (#2035): opened by the
 * bar's own Pop out button at `?master=popout`, on this same page — there is
 * no second page, so the only way to tell is the query string.
 * @param {{search: string}} loc - `window.location`, or a fake for a test.
 * @returns {boolean}
 */
function isMasterPopoutLoad(loc) {
  return new URLSearchParams(loc.search).get('master') === 'popout';
}

/**
 * Enter popout mode: everything but the Master panel hides by CSS
 * (`body.master-popout-mode`, `style.css`) rather than by a second page or a
 * second render path, and the panel opens itself — the operator asked for
 * this exact view by pressing Pop out, so there is no toggle to click here.
 * @param {Document} doc
 * @param {Function} openMaster - `toggleMaster`, injected so a test can tell
 *   whether this ran without actually driving the panel open.
 * @returns {void}
 */
function enterMasterPopoutMode(doc, openMaster) {
  doc.body.classList.add('master-popout-mode');
  openMaster();
}

const isMasterPopout = isMasterPopoutLoad(location);

// The Master control bar. Same component the session drawer mounts, so the two
// surfaces render from one implementation; only ids and label differ.
masterBar = window.tcCreateMasterControlBar({
  doc: document,
  rootId: 'masterPanelBar',
  prefix: 'masterPanel',
  title: 'Admin-PM',
  api,
  apiMutate,
  esc,
  isPopout: isMasterPopout,
  onRetry: ensureMasterAttached,
  wakeTarget() {
    return state.masterRaw?.inspect() || null;
  },
  onOpenSettings: () => { masterBar.setError(''); masterSettings.open(); },
  // #3137 — the bar's own Wrap/Upload buttons (newly un-pended) delegate their
  // behaviour here: a capsule capture + relaunch, and an upload's API call +
  // thumbnail strip, are real client logic this page already has, tested —
  // see `public/api-helper.js#tcCreateMasterControlBar`'s own comment at
  // these two wirings for why that beats a second copy inside the component.
  onWrap: wrapAndRelaunchMaster,
  onUpload: uploadMasterAttachment,
  // #3541 R15 (cross-car, W1-A provides the call site in
  // public/api-helper.js#killMaster — out of this car's scope): the
  // consumer half, prepared ahead of it. Inert against the CURRENT
  // `tcCreateMasterControlBar` — an unread `deps.onKilled` is simply never
  // called — and takes effect only once the provider half lands.
  onKilled: onMasterKilled
});
masterBar.mount();
addMasterRelaunchButton('masterPanel');
addMasterFleetRow('masterPanel');
addMasterAttachmentStrip();
addMasterChatWorkspace();

// The Advisor control bar (#2819). Same component the session drawer mounts.
advisorBar = window.tcCreateAdvisorControlBar({
  doc: document,
  rootId: 'advisorPanelBar',
  prefix: 'advisorPanel',
  api,
  apiMutate,
  esc,
  onLaunch: ensureAdvisorAttached,
  // #3541 R15 (cross-car, W1-A provides the call site in
  // public/api-helper.js#killAdvisor — out of this car's scope): same
  // inert-until-the-provider-lands preparation as `onMasterKilled` above.
  onKilled: onAdvisorKilled
});
advisorBar.mount();
addAdvisorFleetRow('advisorPanel');
addAdvisorChatWorkspace();

// ── Event Bindings ──

const $ = (id) => document.getElementById(id);
$('masterToggle').addEventListener('click', toggleMaster);
$('advisorToggle').addEventListener('click', toggleAdvisor);
// #3445: the standalone top-bar Advisor trigger is redundant now that
// Advisor is one of the Admin Fleet's own switcher pills (opened via either
// panel's utility seats row) — hidden, not removed, so `toggleAdvisor()`'s
// own class bookkeeping on this button and every existing test that mounts
// it stay unaffected.
$('advisorToggle').classList.add('hidden');
// The component owns the modal end to end: this injects the markup (index.html
// no longer carries it) and binds Close, Save and the Hard-rules delegation.
// Only the gear above stays the dashboard's, because the affordance is.
masterSettings.mount();
refreshMasterDot();
refreshAdvisorDot();
$('portsToggle').addEventListener('click', togglePorts);
$('usageToggle').addEventListener('click', toggleUsage);
$('openclawToggle').addEventListener('click', toggleOpenclaw);
$('auditToggle').addEventListener('click', toggleAudit);
$('fleetRecoveryToggle').addEventListener('click', toggleFleetRecovery);
$('ocCancelBtn').addEventListener('click', closeConnectionModal);
$('ocSaveBtn').addEventListener('click', saveConnection);
$('ocTestBtn').addEventListener('click', testConnection);
$('ocDetectBtn').addEventListener('click', detectOcInstanceDir);
$('ocBridgeAutoBtn').addEventListener('click', fillBridgePortAuto);
$('ocDeleteBtn').addEventListener('click', openConnectionDeleteConfirm);
$('openclawModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeConnectionModal(); });
$('ocSetupCloseBtn').addEventListener('click', closeOpenclawSetupModal);
$('ocSetupCopyBtn').addEventListener('click', copyOpenclawSetupPrompt);
$('openclawSetupModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeOpenclawSetupModal(); });
$('ocDeleteCancelBtn').addEventListener('click', closeConnectionDeleteConfirm);
$('ocDeleteConfirmBtn').addEventListener('click', confirmConnectionDelete);
$('openclawDeleteModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeConnectionDeleteConfirm(); });
$('groupsToggle').addEventListener('click', toggleGroups);
$('rulesToggle').addEventListener('click', toggleRules);
$('rulesSaveBtn').addEventListener('click', saveGlobalRules);
$('startupPromptSaveBtn').addEventListener('click', saveStartupPrompt);
// filterBtn removed — filter input is always visible inline
$('newBtn').addEventListener('click', openCreateModal);
$('createClose').addEventListener('click', closeCreateModal);
// The dialog nests INSIDE the backdrop, so an unguarded handler would close on
// every click inside the form. Same target guard the other modals use.
$('createBackdrop').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeCreateModal(); });
$('deleteCancelBtn').addEventListener('click', closeDelete);
$('deleteConfirmInput').addEventListener('input', onDeleteConfirmInput);
$('deleteConfirmBtn').addEventListener('click', confirmDelete);
$('killCancelBtn').addEventListener('click', closeKill);
$('killConfirmBtn').addEventListener('click', confirmKill);
$('killModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeKill(); });
$('wrapCancelBtn').addEventListener('click', closeWrapModal);
$('wrapConfirmBtn').addEventListener('click', confirmWrap);
$('wrapStrandedConfirm').addEventListener('change', syncWrapConfirmButton);
$('strandedLaunchCancelBtn').addEventListener('click', closeStrandedLaunchModal);
$('strandedLaunchConfirmBtn').addEventListener('click', confirmStrandedLaunch);
$('settingsCancelBtn').addEventListener('click', closeSettings);
// Explicit false/true, not the bare function reference (#1304): addEventListener
// hands the click Event as the first argument, which saveSettings's own
// default parameter would otherwise read as a truthy launchAfter.
$('settingsSaveBtn').addEventListener('click', () => saveSettings(false));
$('settingsSaveLaunchBtn').addEventListener('click', () => saveSettings(true));
$('deleteModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeDelete(); });
$('wrapModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeWrapModal(); });
$('strandedLaunchModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeStrandedLaunchModal(); });
$('strandedActionCancelBtn').addEventListener('click', closeStrandedAction);
$('strandedActionConfirmBtn').addEventListener('click', confirmStrandedAction);
$('strandedActionModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeStrandedAction(); });
$('settingsModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeSettings(); });
// CC-6 (#381): delegated Project Rules add/toggle/delete. Attached once to the
// stable #settingsBody (its innerHTML is swapped per open, so child listeners
// would be lost; a parent delegate survives).
$('settingsBody').addEventListener('click', handleProjectRulesEvent);
$('settingsBody').addEventListener('change', handleProjectRulesEvent);
$('settingsBody').addEventListener('click', handleSettingsFleetEvent);
$('attachConfirmCancelBtn').addEventListener('click', closeAttachConfirm);
$('attachConfirmBtn').addEventListener('click', confirmAttach);
$('attachConfirmModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeAttachConfirm(); });
$('bypassHiddenCancelBtn').addEventListener('click', closeBypassHiddenModal);
$('bypassHiddenConfirmBtn').addEventListener('click', confirmBypassHidden);
$('bypassHiddenModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeBypassHiddenModal(); });
$('gearBtn').addEventListener('click', openGlobalSettings);
$('globalSettingsCancelBtn').addEventListener('click', closeGlobalSettings);
$('globalSettingsSaveBtn').addEventListener('click', saveGlobalSettings);
$('globalSettingsModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeGlobalSettings(); });
// #3319: the new close ("✕") button in the workspace header, beside Cancel —
// same effect, added because a full-screen page (unlike the old 440px
// dialog) has no backdrop click-outside area reachable without scrolling.
$('globalSettingsCloseBtn').addEventListener('click', closeGlobalSettings);
// #3319: the rail/search wiring itself, done once here rather than inside
// openGlobalSettings() — the rail and search box are static markup outside
// #globalSettingsBody, so re-running this on every open would stack a fresh
// listener per open (Critic cumulative review, Car V667-W1-A).
_gsWireCategoryRail();
_gsWireSearchFilter();
// #3319: Escape closes the workspace from anywhere in it, including while
// focus is inside the search box — scoped to whether the modal is
// currently `.open` so it never fires for an unrelated keypress while
// Global Settings is closed.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('globalSettingsModal').classList.contains('open')) {
    closeGlobalSettings();
  }
});
// #3463: Escape closes the Fleet Settings panel first, leaving the Settings
// modal it was opened over still open.
document.addEventListener('keydown', (e) => {
  const fleetModal = document.getElementById('fleetSettingsModal');
  if (e.key === 'Escape' && fleetModal && fleetModal.classList.contains('open')) {
    e.stopImmediatePropagation();
    closeFleetSettings();
  }
}, true);
$('groupCancelBtn').addEventListener('click', closeGroupModal);
$('groupSaveBtn').addEventListener('click', saveGroup);
$('groupDeleteBtn').addEventListener('click', openGroupDeleteConfirm);
$('groupModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeGroupModal(); });
$('groupAddDocBtn').addEventListener('click', () => openDocModal());
$('groupDeleteCancelBtn').addEventListener('click', closeGroupDeleteConfirm);
$('groupDeleteConfirmBtn').addEventListener('click', confirmGroupDelete);
$('groupDeleteModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeGroupDeleteConfirm(); });
$('docCancelBtn').addEventListener('click', closeDocModal);
$('docSaveBtn').addEventListener('click', saveDoc);
$('docModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeDocModal(); });


const engineFilterEl = document.getElementById('engineFilter');
if (engineFilterEl) {
  engineFilterEl.addEventListener('change', (e) => {
    state.activeEngine = e.target.value;
    try { localStorage.setItem('tc_filterActiveEngine', state.activeEngine); } catch (err) { /* ignore */ }
    renderProjects();
  });
}

let filterTimer = null;
$('filterInput').addEventListener('input', (e) => {
  clearTimeout(filterTimer);
  const val = e.target.value;
  $('filterClear').classList.toggle('hidden', !val);
  filterTimer = setTimeout(() => { state.filterText = val; renderProjects(); }, 200);
});
$('filterClear').addEventListener('click', () => {
  $('filterInput').value = '';
  $('filterClear').classList.add('hidden');
  state.filterText = '';
  renderProjects();
});

attachMasterFrame();
attachAdvisorFrame();
if (isMasterPopout) enterMasterPopoutMode(document, toggleMaster);

// ── Medusa upstream & local Hub drift (#2956) ──
// Independent of landing.js's own TangleClaw-update poll loop: this page's
// update beacon (public/update-beacon.js) answers a different question
// (is TangleClaw itself behind), so this is its own small poll against a
// different route, rendering into its own chip via the same file's
// `tcRenderMedusaDriftNotice`. Plain (no `?refresh=1`): the server's own
// periodic background check (lib/medusa-drift.js) is what re-measures;
// every poll from here just reads whatever it last cached, same as
// landing.js's own plain `/api/update-status` read.
const MEDUSA_DRIFT_POLL_MS = 5 * 60 * 1000;

/**
 * Fetch the Medusa drift snapshot and render it into its chip. Never throws
 * past itself — a failed poll leaves the chip exactly as it was, the same
 * posture `tcRenderMedusaDriftNotice` itself takes for a null payload.
 * @returns {Promise<void>}
 */
async function loadMedusaDrift() {
  if (typeof window.tcRenderMedusaDriftNotice !== 'function') return;
  const data = await api('/api/system/medusa-drift'); // api() never throws; null on any failure
  window.tcRenderMedusaDriftNotice(document, 'medusaDriftNotice', data);
}

// Wired once: the chip itself is the one-click Operator action's button
// (POST /api/system/medusa-drift/apply), confirmed and applied through
// tcWireMedusaDriftAction (public/update-beacon.js) — not re-wired on
// every poll, since that would stack confirm dialogs behind a stale click.
if (typeof window.tcWireMedusaDriftAction === 'function') {
  window.tcWireMedusaDriftAction(document, 'medusaDriftNotice', { apiMutate, api });
}

loadMedusaDrift();
setInterval(loadMedusaDrift, MEDUSA_DRIFT_POLL_MS);

// ── v6 Fleet-First route-based shell (#2981, V6-08 / B1, BRIDGE-5 coexistence) ──
// Additive: mounts into its own root (#v6ShellRoot) only when
// public/v6-shell.js defines window.tcCreateV6Shell. Shows itself only
// while the location hash matches one of its own routes, hiding the
// existing #projectsContainer dashboard while it does, and reverses that
// the moment the hash no longer matches — the one coupling point between
// the two, kept here rather than inside v6-shell.js so that file stays
// usable standalone (e.g. under test) with no knowledge of this page's
// other container ids.
//
// #3022: the live data feeds (hierarchy tree, B4 telemetry, C2 templates
// and plan preview, B2 conversation, D1 attestation) are loaded by
// tcV6CreateLiveController, given this page's own api()/apiMutate(); the
// header's #v6ViewToggleBtn switches between the shell and Classic View.
if (typeof window.tcCreateV6Shell === 'function') {
  const v6ShellRoot = document.getElementById('v6ShellRoot');
  const v6DashboardRoot = document.getElementById('projectsContainer');
  const v6ToggleBtn = document.getElementById('v6ViewToggleBtn');
  // #3046: the Classic filter toolbar does nothing for the Fleet View (the
  // shell has its own filters), so it hides while the shell shows.
  const v6ClassicToolbar = document.querySelector('.toolbar');
  let v6Shell = null;
  // #3352: stagger consecutive fleet-member launches here in the real
  // page, explicitly — see v6-shell.js's createLiveController for why this
  // is opt-in rather than environment-detected.
  const v6Live = window.tcV6CreateLiveController({
    getShell: () => v6Shell, api, apiMutate, fleetStartDelayMs: window.tcV6StaggerFleetStartMs
  });
  // #3973: loadSystemHealth (landing.js) has a new answer, for the shell's footer.
  window.addEventListener('tc-system-health', (event) => { v6Live.setSystemHealth(event.detail); });
  // #3425: a sidebar project click must leave Admin Fleet and Advisor.
  // The callback below stays the one-line handoff the shell wiring test
  // locks; this wrapper is what that handoff calls.
  const v6TreeLinkClicked = v6Live.treeLinkClicked.bind(v6Live);
  /**
   * Close Admin Fleet and Advisor, then open the sidebar target (#3425).
   * @param {string} hash - The v6 route hash the sidebar clicked.
   * @returns {Promise<void>|void}
   */
  v6Live.treeLinkClicked = function (hash) {
    if (state.masterOpen) toggleMaster();
    if (state.advisorOpen) toggleAdvisor();
    return v6TreeLinkClicked(hash);
  };
  v6Shell = window.tcCreateV6Shell(document, {
    root: v6ShellRoot,
    onLaunchTemplate(templateId) { v6Live.launchTemplate(templateId); },
    // #3815, #3741: an outcome the operator must see even once its card has gone.
    onNotice(text, kind) { showToast(text, kind, kind === 'ok' ? 5000 : 10000); },
    // #3047: the Project Delegate Chat's controls.
    onSendChat(text) { v6Live.sendChat(text); },
    // #3539: Send Immediately (Alt+M)'s force-flush of a CLI-queued prompt.
    onSendQueuedImmediately(name) { v6Live.sendQueuedImmediately(name); },
    onChangeDelegate(nodeId, projectId) { v6Live.changeDelegate(nodeId, projectId); },
    // #3464: the chat header's Release Hold, one step at a time (request, confirm, cancel).
    onReleaseHold(step) { v6Live.releaseHold(step); },
    // #3781: answering a decision from the shell. Guarded, unlike this
    // option's siblings above — `v6Live.answerDecision` is a sibling car's
    // (W1-A, public/v6-shell.js) own addition landing in a separate PR, and
    // this W1-C PR merges first, so production must tolerate the window
    // where this callback exists but the method it calls does not yet.
    onAnswerDecision(id, answer, digest) {
      return v6Live && typeof v6Live.answerDecision === 'function'
        ? v6Live.answerDecision(id, answer, digest)
        : undefined;
    },
    // #3464: a sidebar fleet's gear opens Car 1's Fleet Settings panel for its real fleet (#3463).
    onOpenFleetSettings(groupId, name) { openFleetSettings(groupId, name); },
    // #4264: the engine of a seat whose fleet decides it is changed there, with that seat ticked.
    onConfigureFleetSeat(groupId, name, projectId) { openFleetSettings(groupId, name, projectId); },
    onRefreshChat() { v6Live.refresh(); },
    onOpenProjectSettings(projectName) { openSettings(projectName); },
    // #3847, #4182: Kill and Wrap in the Fleet view and the sidebar ask in this page's own dialogs.
    onConfirmKill(projectName, request) { openKill(projectName, request); },
    onConfirmWrap(projectName, hooks) { openWrapModal(projectName, hooks); },
    // #3153: the inline engine picker (chat control bar, sidebar and
    // overview rows) — a direct `PATCH /api/projects/:name`, same request
    // the full Settings modal's own save already sends, without opening it.
    onChangeEngine(projectName, engine) { v6Live.changeEngine(projectName, engine); },
    // #3053: files attached in the chat composer.
    onAttachFiles(files) { v6Live.attachFiles(files); },
    onRemoveAttachment(index) { v6Live.removeAttachment(index); },
    // #3053: start from the chat, and refresh on any sidebar click.
    // #3154: an explicit name lets the sidebar and Overview start ANY
    // offline project directly; the chat's own Start button still omits
    // it and gets the chat on screen, same as before.
    onStartSession(projectName) { v6Live.startSession(projectName); },
    onStartFleet() { v6Live.startFleet(); },
    // #3258: v6-shell.js's own `startFleetMembers` (v6Live method) has no
    // `options.onStartFleetMembers` caller yet — the real per-member fleet
    // start today goes through the zero-arg `onStartFleet` above via its
    // stash/drain workaround (#3215 R2's `_consumePendingStartFleetMembers`,
    // left that way because that car didn't own this file). Wired here per
    // #3258's acceptance criteria, ahead of a future shell-side consumer.
    onStartFleetMembers(names) { v6Live.startFleetMembers(names); },
    onTreeLinkClick(hash) { v6Live.treeLinkClicked(hash); },
    // #3071: rename the chat's target from its header.
    onRenameProject(oldName, newName, opts) { v6Live.renameProject(oldName, newName, opts); },
    // #3066: the sidebar's chat history and recents panel.
    onHistoryLoad(form) { v6Live.loadHistory(form); },
    onHistoryOpenSession(pick) { v6Live.openHistorySession(pick); },
    // #3258: the offline startup hero's "🕓 View Previous Conversation" /
    // "↩ Return to Start Card" buttons — v6-shell.js's wireControls()
    // already binds #v6ChatViewHistoryHero and the offline-history return
    // buttons to these (lines ~9658-9667), but they were never passed here,
    // so the click did nothing in production.
    onViewOfflineHistory(projectName) { v6Live.viewOfflineHistory(projectName); },
    onReturnToStartCard(projectName) { v6Live.returnToStartCard(projectName); },
    // #3114: the 3 Wizard workflows — standalone workspace, convert to
    // fleet, and template provisioning — none of them touch `onRender`'s
    // own `detail`; each lands its outcome in the Wizard's own state.
    onCreateWorkspaceProject(form) { v6Live.createWorkspaceProject(form); },
    onConvertToFleet(form) { v6Live.convertToFleet(form); },
    onProvisionFleet(args) { v6Live.provisionFleet(args); },
    // #3107: the chat's own click-to-preview affordance (Ruling A752 — never auto-fetched).
    onUnfurlLink(url) { v6Live.requestUnfurl(url); },
    // #3115: the Fleet Spec tab's own lazy-load, validate, apply and export actions.
    onLoadBundledFleetSpecs() { v6Live.loadBundledFleetSpecs(); },
    onValidateFleetSpec(spec) { v6Live.requestValidateFleetSpec(spec); },
    onApplyFleetSpec(args) { v6Live.applyFleetSpec(args); },
    onExportFleetSpec(args) { v6Live.exportFleetSpec(args); },
    onRender(route) {
      const active = Boolean(route && route.view);
      if (v6ShellRoot) v6ShellRoot.classList.toggle('hidden', !active);
      if (v6DashboardRoot) v6DashboardRoot.classList.toggle('hidden', active);
      if (v6ClassicToolbar) v6ClassicToolbar.classList.toggle('hidden', active);
      // #3079: a slim top bar in the v6 shell; #3153 retired the admin
      // controls' old "⋯ More" menu, so this now only docks the chat
      // header/drawer toggle and the dashboard stats (see its own doc
      // comment in v6-shell.js).
      if (typeof window.tcV6TuckAdminControls === 'function') window.tcV6TuckAdminControls(document, active);
      if (v6ToggleBtn) {
        v6ToggleBtn.textContent = window.tcV6ViewToggleLabel(route);
        v6ToggleBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        v6ToggleBtn.classList.toggle('is-active', active);
      }
      v6Live.handleRoute(route);
    }
  });
  // The mount's own first render ran before v6Shell was assigned; load the
  // landing route now that the controller can reach the shell.
  v6Live.handleRoute(v6Shell.getRoute());
  if (v6ToggleBtn) {
    v6ToggleBtn.addEventListener('click', async () => {
      if (v6Shell.getRoute().view) {
        v6Shell.navigate('#/');
        return;
      }
      // #3154: the sidebar's own currently-selected fleet wins over the
      // generic landing screen, so re-entering the shell after picking one
      // doesn't bounce back to the Overview.
      const fleetId = typeof v6Shell.getSelectedFleetId === 'function' ? v6Shell.getSelectedFleetId() : null;
      if (fleetId) {
        v6Shell.navigate(`#/projects/${encodeURIComponent(fleetId)}`);
        return;
      }
      v6Shell.navigate(await v6Live.enterHash());
    });
  }
}
