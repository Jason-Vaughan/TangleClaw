'use strict';
/* ── TangleClaw — the update beacon (#931) ── */
/* One update surface for every page. Loaded as a plain script before the  */
/* page script, exposing one factory on `window`.                          */

(function (global) {
  // How long the first pop stays up, and how long its fade takes. Both are
  // CSS-class flips on the toast and nothing else — see the timer rule below.
  const POP_VISIBLE_MS = 3000;
  const FADE_MS = 450;

  // Refusal codes whose body carries more than a sentence, read from the api
  // helper's `lastBody` side channel because `api()` returns null on a 4xx/5xx.
  const STRUCTURED_REFUSALS = new Set(['dirty-tree', 'reconcile-required', 'recovery-failed', 'rebase-conflict']);

  /**
   * Whether an `/api/update-status` payload is an ANSWER — something a surface
   * may act on — rather than the absence of one.
   *
   * THREE ways a payload can fail to be an answer, and all three must leave a
   * beacon exactly as it is. Only the third was obvious:
   *
   *   no payload      — the request itself did not complete.
   *   no `checkedAt`  — the server has not measured yet. `startChecker` waits
   *                     before its first check and reports
   *                     `{updateAvailable: false, checkedAt: null}` until then,
   *                     and since the cache lives in the process, this is also
   *                     the state every restart passes back through (#716).
   *   `checkOk: false`— a check that RAN and could not measure. It carries a
   *                     real `checkedAt` and `updateAvailable: false`, so
   *                     discriminating on `checkedAt` alone reads an offline box
   *                     as "you are up to date" and takes the dot down for an
   *                     update that is genuinely there.
   *                     `lib/update-checker.js#_buildStatus` says the rule
   *                     outright: a check that failed and a check that succeeded
   *                     and found nothing are different facts.
   *
   * Unknown is not a fact. Nothing may render it as one.
   *
   * Shared rather than inlined because two surfaces branch on it: the beacon,
   * deciding whether to repaint, and the session page, deciding whether its next
   * poll is a short retry or a full interval away. Two copies of this rule would
   * drift, and the drift would be invisible — both copies render plausibly, and
   * only the reachable-but-rare states disagree.
   *
   * @param {object|null} data - An `/api/update-status` payload, or null.
   * @returns {boolean} True when the payload states a fact about the remote.
   */
  function tcIsUpdateAnswer(data) {
    const { state } = tcUpdateAnswerState(data);
    return state === 'update' || state === 'current';
  }

  /**
   * Classify an `/api/update-status` payload into the ONE state every surface
   * renders from — the header label, its tooltip and marker, the beacon, and
   * the session page's poll cadence. The five raw signals (`data` present,
   * `checkedAt`, `checkOk` true/false/absent, `updateAvailable`) used to be
   * re-derived into a state at three sites, and the third state added to one
   * ladder was invisible to the other two (#1061); this is the single ladder.
   *
   * `cached` is true when the payload carries no `checkOk` at all: it came
   * from a server older than these assets (`checkOk` and the manual re-check
   * route shipped together), whose cache holds an answer but cannot say
   * whether the check behind it succeeded, and which cannot re-check until it
   * restarts. `cached-unverified` is that server's "no update" — an answer of
   * unknown quality, which is not "up to date".
   *
   * @param {object|null} data - An `/api/update-status` payload, or null.
   * @returns {{state: ('unreachable'|'never-checked'|'check-failed'|'update'|'current'|'cached-unverified'), cached: boolean}}
   */
  function tcUpdateAnswerState(data) {
    if (!data) return { state: 'unreachable', cached: false };
    const cached = data.checkOk === undefined;
    if (!data.checkedAt) return { state: 'never-checked', cached };
    if (data.checkOk === false) return { state: 'check-failed', cached };
    if (data.updateAvailable && data.latestVersion) return { state: 'update', cached };
    return { state: cached ? 'cached-unverified' : 'current', cached };
  }

  /**
   * Create the update beacon for a page.
   *
   * TangleClaw used to announce an update two different ways: a pill in the
   * dashboard header, and a much quieter badge in the session banner whose
   * single un-confirmed tap fired agent instructions. The dashboard pill is
   * the real control and is invisible from the session page, which is where
   * an operator actually works — so the surface that could act was the one
   * nobody saw. Field installs learn that a release exists through this
   * surface, so it has to be the same thing in both places (#931).
   *
   * The beacon is that one thing: a toast that pops from the logo once per
   * detected version, fades on its own, and leaves a red dot on the logo
   * that persists until the update is applied. Clicking the dot re-opens the
   * toast, so the fade loses nothing.
   *
   * **The timer rule.** `feedback_no_ui_timers` (#98/#268) bans timer-driven
   * UI lifecycle, and the auto-fade is inside that ban's boundary rather than
   * an exception to it: a timer here may only change the visibility of a
   * notification whose state is preserved elsewhere. The dot is that
   * elsewhere — set at the same moment the toast pops, never touched by a
   * timer. No timer navigates, dismisses durable state, or invokes an action.
   * `test/update-beacon.test.js` asserts this by inspecting what every
   * scheduled callback touches, rather than trusting this paragraph.
   *
   * @param {object} deps
   * @param {Document} deps.doc - The page document.
   * @param {string} deps.anchorId - Id of the positioned element wrapping the
   *   logo. Resolved on every use, never captured: the dashboard's logo has an
   *   `onerror` swap, and the #235 lesson is that a reference captured at wire
   *   time goes stale under exactly the surfaces that replace themselves.
   * @param {Function} deps.api - The page's `api()` from `tcCreateApi`.
   * @param {Function} deps.apiMutate - The page's `apiMutate()`.
   * @param {() => boolean} deps.getInFlight - Reads the page's restart latch.
   * @param {(v: boolean) => void} deps.setInFlight - Writes it. The dashboard
   *   passes accessors over `state.restartInFlight`, which the #235
   *   stale-server restart also holds, so the two paths still cannot fire
   *   concurrently. A latch owned in here would have silently unbound that.
   * @param {{postServerRestart: Function, pollServerBackAndReload: Function}}
   *   deps.restart - The page's restart plumbing from `tcCreateRestartFlow`.
   *   Injected rather than owned: the dashboard's stale-server restart (#235)
   *   drives those same two functions and is not the beacon.
   * @param {(data: object) => string} [deps.confirmText] - The update confirm's
   *   body, so each page can say what its own surface does during the restart.
   * @param {{label: string, run: (data: object) => void}} [deps.secondaryAction] -
   *   An extra action offered ONLY in the re-opened toast (the session page's
   *   "Ask the agent", #730). The first pop stays single-action deliberately:
   *   the badge it replaces fired agent instructions on one mis-tappable chip.
   * @returns {{render: Function, reopen: Function, apply: Function}}
   */
  function tcCreateUpdateBeacon(deps) {
    const doc = deps.doc;
    const api = deps.api;
    const apiMutate = deps.apiMutate;
    // Required, and checked HERE rather than defaulted. A page that forgets
    // them would get a beacon whose apply is no longer idempotent — the exact
    // property the injected latch exists to preserve — and nothing would say
    // so. Without this assert the failure would land at the first render
    // instead: the moment an update appears, which is the worst time and the
    // hardest to reproduce.
    if (typeof deps.getInFlight !== 'function' || typeof deps.setInFlight !== 'function') {
      throw new TypeError('tcCreateUpdateBeacon: getInFlight and setInFlight are required — '
        + 'the beacon does not own the restart latch, it reads the page\'s');
    }
    const getInFlight = deps.getInFlight;
    const setInFlight = deps.setInFlight;
    const restart = deps.restart;
    const secondary = deps.secondaryAction || null;
    // "or newer", everywhere a version is offered (#994): the applier resolves
    // the target LIVE at apply time (`git ls-remote`, newest tag wins), so the
    // polled number is the floor of what will be installed, not a promise. A
    // release landing between the poll and the click made the pill offer one
    // version and deliver another. The number actually checked out is named
    // afterwards, from the applier's own answer.
    const confirmText = deps.confirmText || ((data) =>
      `Update TangleClaw to v${data.latestVersion} or newer and restart?\n\n`
      + 'TC fetches the release, switches the checkout to it, and restarts. Active tmux '
      + 'sessions survive; the browser reconnects when the server returns (~3 seconds).');

    // The version the toast has already popped for, so a 60s poll re-rendering
    // the same answer does not re-pop it every minute. Per page load by
    // design: a reload is a fresh chance to be told, and the dot is what
    // carries the fact across the quiet in between.
    let poppedVersion = null;
    // The payload the dot currently stands for — the beacon's durable state,
    // and what `reopen` re-renders from. Null means no dot is showing.
    let current = null;
    let fadeTimer = null;
    let removeTimer = null;
    // One warning, not one per poll: `render` runs every 5 minutes on the
    // dashboard and a per-call warn would bury the console.
    let warnedMissingAnchor = false;

    /** @returns {Element|null} The wrapper the dot and toast live in. */
    function anchorEl() {
      return doc.getElementById(deps.anchorId);
    }

    /** @returns {Element|null} The toast element, if it exists yet. */
    function toastEl() {
      const a = anchorEl();
      return a ? a.querySelector('.beacon-toast') : null;
    }

    /** Cancel the pop's fade timers. Called before any state change. */
    function clearTimers() {
      if (fadeTimer) global.clearTimeout(fadeTimer);
      if (removeTimer) global.clearTimeout(removeTimer);
      fadeTimer = null;
      removeTimer = null;
    }

    /** Take the toast down now, leaving the dot alone. */
    function hideToast() {
      clearTimers();
      const t = toastEl();
      if (t) t.remove();
    }

    /**
     * Show or hide the dot for a version.
     * @param {object|null} data - The update-status payload, or null to clear.
     */
    function setDot(data) {
      const a = anchorEl();
      if (!a) return;
      let dot = a.querySelector('.beacon-dot');
      if (!data) {
        if (dot) dot.remove();
        return;
      }
      if (!dot) {
        dot = doc.createElement('button');
        dot.type = 'button';
        dot.className = 'beacon-dot';
        dot.addEventListener('click', (e) => {
          e.stopPropagation();
          reopen();
        });
        a.appendChild(dot);
      }
      // A real button with a real name: the dot is the only thing left on
      // screen once the toast fades, so it has to be reachable by keyboard and
      // announced as actionable — the badge it replaces was neither.
      dot.setAttribute('aria-label',
        `Update available: v${data.latestVersion} or newer. Show details.`);
      dot.title = `v${data.latestVersion} or newer available`;
    }

    /**
     * Only http(s) release URLs become links.
     *
     * The href is server-supplied and `esc()` — what the pill used — escapes
     * markup without constraining the scheme, so a `javascript:` value would
     * have survived it. Cheap to refuse here, and a missing link degrades to
     * plain text exactly as it does for a non-GitHub remote (#149).
     *
     * @param {string} url - Candidate release URL.
     * @returns {boolean}
     */
    function isSafeReleaseUrl(url) {
      return typeof url === 'string' && /^https?:\/\//i.test(url);
    }

    /**
     * Build and show the toast.
     *
     * Composed from DOM nodes rather than an HTML string: the version and the
     * release URL come off the wire, and `textContent` cannot be made to
     * render markup the way a hand-escaped template can be got wrong.
     *
     * @param {object} data - The update-status payload.
     * @param {boolean} reopened - True for the dot-driven re-open, which earns
     *   a ✕ and the secondary action and does NOT auto-fade; false for the
     *   first pop, which fades and stays single-action.
     */
    function showToast(data, reopened) {
      const a = anchorEl();
      if (!a) return;
      hideToast();

      const toast = doc.createElement('div');
      toast.className = 'beacon-toast';
      // `status`, not `alert`: an available update is information, and an
      // assertive live region would interrupt whatever a screen-reader user
      // was doing to say so.
      toast.setAttribute('role', 'status');

      const label = doc.createElement('span');
      label.className = 'beacon-toast-version';
      const versionText = `v${data.latestVersion}`;
      // The version is a floor, never the install target (#994); the
      // qualifier is declared beside it so the pair cannot be split.
      const qualifier = ' or newer — update available';
      if (isSafeReleaseUrl(data.releaseUrl)) {
        const link = doc.createElement('a');
        link.href = data.releaseUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = 'View release notes';
        link.textContent = versionText;
        label.appendChild(link);
      } else {
        label.textContent = versionText;
      }
      const rest = doc.createElement('span');
      rest.textContent = qualifier;
      label.appendChild(rest);
      toast.appendChild(label);

      const applyBtn = doc.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'beacon-toast-apply';
      // Rendered FROM the latch, not as a constant. A toast re-opened during
      // an update would otherwise offer an enabled "Update now" whose handler
      // returns immediately on the in-flight guard — no alert, no label
      // change, so the operator cannot tell whether anything is happening.
      applyBtn.textContent = getInFlight() ? 'Updating…' : 'Update now';
      applyBtn.disabled = getInFlight();
      applyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        applyUpdateAndRestart(data);
      });
      toast.appendChild(applyBtn);

      if (reopened && secondary) {
        const link = doc.createElement('button');
        link.type = 'button';
        link.className = 'beacon-toast-secondary';
        link.textContent = secondary.label;
        link.addEventListener('click', (e) => {
          e.stopPropagation();
          secondary.run(data);
        });
        toast.appendChild(link);
      }

      if (reopened) {
        const close = doc.createElement('button');
        close.type = 'button';
        close.className = 'beacon-toast-close';
        close.setAttribute('aria-label', 'Dismiss');
        close.textContent = '×';
        close.addEventListener('click', (e) => {
          e.stopPropagation();
          hideToast();
        });
        toast.appendChild(close);
      }

      a.appendChild(toast);

      if (reopened) return;
      // The two timers, and the whole of what they are allowed to do: add a
      // class, then remove the element. The dot is untouched by both, which is
      // what makes the fade lossless.
      fadeTimer = global.setTimeout(() => {
        fadeTimer = null;
        const t = toastEl();
        if (t) t.classList.add('fading');
      }, POP_VISIBLE_MS);
      removeTimer = global.setTimeout(() => {
        removeTimer = null;
        const t = toastEl();
        if (t) t.remove();
      }, POP_VISIBLE_MS + FADE_MS);
    }

    /**
     * Re-open (or close) the toast from the dot.
     *
     * A no-op when no dot is showing: without a live update there is nothing
     * to re-open, and clicking a logo that is not announcing anything should
     * do nothing at all.
     *
     * @returns {void}
     */
    function reopen() {
      if (!current) return;
      if (toastEl()) {
        // While an update is running the toast is not a notice to toggle — it
        // is the only place "Updating…" and "Restarting…" appear. Letting a
        // tap tear it down leaves a 3-15s operation with no surface at all.
        if (getInFlight()) return;
        hideToast();
        return;
      }
      showToast(current, true);
    }

    /**
     * Render an `/api/update-status` payload onto the beacon.
     *
     * @param {object|null} data - The payload, or null when the request failed.
     * @returns {void}
     */
    function render(data) {
      // Unknown is not a fact, and this is the one gate that keeps it from
      // being rendered as one. The three shapes it rejects, and why each is
      // reachable, are on `tcIsUpdateAnswer` — where the session page's poll
      // reads the same rule rather than restating it.
      if (!tcIsUpdateAnswer(data)) return;

      // An anchor that is not there is not "nothing to do" — it is this
      // feature failing exactly the way #931 exists to prevent, reached by a
      // new door: renamed in a header refactor, and the beacon renders nothing
      // forever with nothing in the console. Every other consumer of
      // `anchorEl()` returns quietly by design (a throw at page-script load
      // takes the rest of the page's wiring with it); this says so once.
      if (!anchorEl() && !warnedMissingAnchor) {
        warnedMissingAnchor = true;
        console.warn(
          `update beacon: no #${deps.anchorId} in this page, so an update could `
          + 'not be shown if one were available. The logo wrapper was probably '
          + 'renamed or removed.'
        );
      }

      if (!data.updateAvailable || !data.latestVersion) {
        // A real answer, and every path that reaches it must clear a beacon
        // that is showing — this re-runs after a restart, and the state it
        // most often re-runs into is "the update you were offering is now
        // installed".
        current = null;
        poppedVersion = null;
        hideToast();
        setDot(null);
        return;
      }

      current = data;
      setDot(data);
      if (poppedVersion === data.latestVersion) return;
      poppedVersion = data.latestVersion;
      showToast(data, false);
    }

    /**
     * Set the apply button's label and disabled state, re-querying it each
     * time. The toast can be re-rendered or removed mid-flight (the fade, a
     * re-open), so a reference captured at click time goes stale — the same
     * re-query rule the #235 restart button learned.
     *
     * @param {string} labelText - Button label.
     * @param {boolean} disabled - Whether to disable it.
     */
    function setApplyLabel(labelText, disabled) {
      const a = anchorEl();
      const btn = a ? a.querySelector('.beacon-toast-apply') : null;
      if (btn) {
        btn.textContent = labelText;
        btn.disabled = disabled;
      }
    }

    /**
     * Apply the latest release, then restart onto it — one operator gesture
     * (#228/#229). `POST /api/update/apply` (fetch + checkout the tag) → on
     * success `POST /api/server/restart` (the #235 path) → poll
     * `/api/server-info` until the new process is up → full reload onto the
     * fresh assets. A refused safety guard (409: dirty tree / no update /
     * wrong ref / no git) surfaces its reason and restores the button; the
     * working tree is never touched on a refusal.
     *
     * Idempotent via the page's in-flight latch, which on the dashboard is the
     * same one the #235 stale-server restart holds.
     *
     * @param {object} data - The `/api/update-status` payload (carries
     *   `latestVersion`).
     * @returns {Promise<void>}
     */
    async function applyUpdateAndRestart(data) {
      if (getInFlight()) return;

      const proceed = global.confirm(confirmText(data));
      if (!proceed) return;

      // The toast stops being a notice the moment the operator accepts: it is
      // now the only place "Updating…" and "Restarting…" are shown. Left alone,
      // the first pop's fade would take it off screen three seconds in — the
      // operator would watch the thing they just pressed disappear with the
      // update still running. Declining does NOT come here, so a declined
      // confirm still fades on its original schedule, which is right: they
      // have seen it and answered it.
      clearTimers();

      setInFlight(true);
      setApplyLabel('Updating…', true);

      // 1. Apply — fetch + checkout the latest tag (no restart yet).
      let applyResp;
      try {
        applyResp = await apiMutate('/api/update/apply', 'POST', {});
      } catch (err) {
        setInFlight(false);
        setApplyLabel('Update now', false);
        global.alert(`Update failed: ${err && err.message ? err.message : 'request did not complete'}`);
        return;
      }

      // A dirty tree blocked only by TangleClaw's own files (#711): the
      // structured refusal names them, and the operator can discard-and-update
      // in one confirmed step. One real-work path anywhere keeps the hard
      // refusal — then the honest move is showing WHICH files, so "commit or
      // stash" stops being advice about invisible things. `api()` returns null
      // for a 409, so the refusal body arrives through the `api.lastBody` side
      // channel — reading `applyResp.dirty` instead was dead code (#928 R-1).
      const refusal = applyResp || (STRUCTURED_REFUSALS.has(api.lastErrorCode) ? api.lastBody : null);

      /**
       * Show a refusal whose body carries per-file detail, if it is one.
       * Used for the first attempt and for the discard retry alike, so a
       * retry that is refused is never reduced to a one-line error.
       * @param {object|null} r - The result body.
       * @returns {boolean} True when the refusal was shown.
       */
      const showStructured = (r) => {
        // Files the operator must reconcile first (#1730). The server has
        // already checked that nothing moved, and every action is written for
        // the operator, so the dialog shows them as they are. There is no
        // discard here: nothing in this list is TangleClaw's to throw away.
        if (r && !r.ok && r.code === 'reconcile-required' && Array.isArray(r.reconcile)) {
          setInFlight(false);
          setApplyLabel('Update now', false);
          global.alert('Update not applied: these files need your attention first, and nothing was '
            + 'changed.\n\n'
            + r.reconcile.map((item) => `${item.path} (${item.reason})\n  ${item.action}`).join('\n\n')
            + '\n\nUpdate again once they are sorted out.');
          return true;
        }

        // A local branch's commits could not be replayed onto the release tag
        // (#2399): the rebase was aborted and the branch is exactly as it was.
        // The conflicted paths are the operator's to resolve by hand.
        if (r && !r.ok && r.code === 'rebase-conflict') {
          setInFlight(false);
          setApplyLabel('Update now', false);
          const conflicts = Array.isArray(r.conflicts) ? r.conflicts : [];
          global.alert('Update not applied: your local commits could not be replayed onto the new '
            + 'release, and nothing was changed.\n\n'
            + (conflicts.length
              ? `Conflicted files:\n${conflicts.map((c) => `  ${c}`).join('\n')}\n\n`
              : '')
            + 'Resolve the conflicts in a checkout by hand, then update again.');
          return true;
        }

        // A step failed and the checkout could not be verified as put back.
        // Manual recovery is required. The dialog reports only what the server
        // re-observed, fact by fact, and says "unknown" where it could not read
        // one; claiming a clean refusal, a success, or what survived beyond those
        // observations would be false.
        if (r && !r.ok && r.code === 'recovery-failed') {
          setInFlight(false);
          setApplyLabel('Update now', false);
          const rec = r.recovery || {};
          const obs = rec.observed || {};
          const fact = (v) => (v === true ? 'yes' : v === false ? 'no' : 'unknown');
          const backups = rec.backup || [];
          global.alert('The update failed partway and TangleClaw could not verify that the install was '
            + 'put back. Manual recovery is required. Do not update or restart until it is done.\n\n'
            + `Failed step: ${rec.failedStep || 'unknown'}\n`
            + `Started from: ${rec.fromRef || 'unknown'} at ${rec.fromSha || 'unknown'}\n`
            + `Now observed: ${obs.ref || 'unknown'} at ${obs.headSha || 'unknown'}\n`
            + `Edited file matches its original: ${fact(obs.fileMatchesOriginal)}\n`
            + `Its git flags match their original: ${fact(obs.flagsMatchOriginal)}`
            + (backups.length ? `\n\nCopies of your edited files from before the update:\n${backups.map((b) => `  ${b}`).join('\n')}` : ''));
          return true;
        }
        return false;
      };

      /**
       * Re-apply with `discardDirty: true` once the operator has confirmed
       * it — shared by the all-TC (#711) and real-work (#3126) discard
       * paths, which differ only in what they confirmed, never in how the
       * retry itself is sent or a refused retry is shown.
       * @returns {Promise<boolean>} True when the caller should stop (an
       *   error was alerted, or a refusal was already shown in full).
       */
      const retryWithDiscard = async () => {
        try {
          applyResp = await apiMutate('/api/update/apply', 'POST', { discardDirty: true });
        } catch (err) {
          setInFlight(false);
          setApplyLabel('Update now', false);
          global.alert(`Update failed: ${err && err.message ? err.message : 'request did not complete'}`);
          return true;
        }
        return showStructured(applyResp || (STRUCTURED_REFUSALS.has(api.lastErrorCode) ? api.lastBody : null));
      };

      if (showStructured(refusal)) return;

      if (refusal && !refusal.ok && refusal.code === 'dirty-tree' && refusal.dirty) {
        const d = refusal.dirty;
        if (d.realWork.length === 0 && d.discardable.length > 0) {
          const proceedDiscard = global.confirm(
            'The update is blocked only by files TangleClaw itself wrote:\n\n'
            + d.discardable.map((f) => `  ${f}`).join('\n')
            + ((d.carried && d.carried.length)
              ? '\n\nYour edits to these files are not in the list and will be kept. The update merges '
                + 'them into the new release, or stops without changing anything if it cannot:\n'
                + d.carried.map((f) => `  ${f}`).join('\n')
              : '')
            + '\n\nDiscard these files and update? Nothing of yours is in this list — '
            + 'anything TangleClaw could not prove it wrote would have blocked instead. '
            + 'A file TangleClaw shares with you is listed only when TangleClaw proved the '
            + 'whole change is its own, such as its marked section of CLAUDE.md or its old '
            + 'hooks in .claude/settings.json. Discarding restores the committed copy and '
            + 'changes nothing you wrote.'
          );
          if (proceedDiscard && await retryWithDiscard()) return;
        } else if (d.realWork.length > 0) {
          // #3126: a real-work path is no longer a dead end — confirming
          // backs up each file (to ~/.tangleclaw/backups/) and restores or
          // removes it so the update can proceed. The operator sees exactly
          // what that costs before agreeing to it: these files are NOT kept
          // in place, only recoverable from the backup copy afterward.
          const proceedDiscard = global.confirm(
            'Update not yet applied: the checkout has local changes that might be someone\'s work.\n\n'
            + 'In the way:\n'
            + d.realWork.map((f) => `  ${f}`).join('\n')
            + (d.discardable.length
              ? '\n\nAlso present (shared files TangleClaw proved it changed on its own):\n'
                + d.discardable.map((f) => `  ${f}`).join('\n')
              : '')
            + ((d.carried && d.carried.length)
              ? '\n\nDetected and kept (when you update, your edits here are merged into the release, '
                + 'or the update stops without changing anything if they cannot be):\n'
                + d.carried.map((f) => `  ${f}`).join('\n')
              : '')
            + '\n\nConfirming will save a backup copy of each file listed above under '
            + '~/.tangleclaw/backups/, then restore the committed copy (or remove it, if it is '
            + 'untracked) so the update can proceed now. The files are NOT kept in place — only '
            + 'recoverable afterward from their backup copy.'
            + (d.realWork.some((f) => f.startsWith('.tangleclaw/'))
              ? '\n\nThis includes files under .tangleclaw/ — plans, priming prompts or memories '
                + 'someone wrote there.'
              : '')
            + '\n\nBack up and update now?'
          );
          if (!proceedDiscard) {
            setInFlight(false);
            setApplyLabel('Update now', false);
            return;
          }
          if (await retryWithDiscard()) return;
        }
      }

      if (!applyResp || !applyResp.ok) {
        setInFlight(false);
        setApplyLabel('Update now', false);
        const msg = (applyResp && applyResp.error) || api.lastError || 'unknown error';
        global.alert(`Update not applied: ${msg}`);
        return;
      }

      // Edits the operator made through the dashboard, merged into the new
      // release (#1730). Said before the restart, with where the pre-update
      // copy is kept, so a merge they did not expect can be undone by hand.
      if (Array.isArray(applyResp.carried) && applyResp.carried.length > 0) {
        global.alert('Your edits were kept and merged into the new release:\n\n'
          + applyResp.carried.map((c) => `  ${c.path}\n  (copy from before the update: ${c.backup})`).join('\n')
          + '\n\nOpen them after the restart to check the result.');
      }

      // #3126: a real-work path the operator confirmed discarding — NOT
      // merged, unlike `carried` above. Said separately so it is never
      // mistaken for "kept": the committed copy replaced it (or it was
      // removed, if untracked), and the backup is the only way back.
      if (Array.isArray(applyResp.backedUpRealWork) && applyResp.backedUpRealWork.length > 0) {
        global.alert('These files were backed up and then replaced by the update (not kept in place):\n\n'
          + applyResp.backedUpRealWork.map((c) => `  ${c.path}\n  (backup copy: ${c.backup})`).join('\n')
          + '\n\nRestore from the backup copy above if you need them back.');
      }

      // Provisioning this update cannot do for you (#711): deploy assets are
      // never applied from the server (re-running install steps walks into the
      // Full-Disk-Access silent hang), and a dependency manifest appearing
      // means the release reversed the zero-npm-dep norm — the updater reports
      // it, it does not become an npm executor. The one honest move is to say
      // so BEFORE the restart, while the operator is watching. The alert
      // blocks until acknowledged; the restart then proceeds.
      const prov = applyResp.provisioning;
      if (prov && prov.action === 'manual') {
        const lines = [];
        if (prov.assetsChanged && prov.assetsChanged.length > 0) {
          lines.push('Deploy assets changed — on the server machine, run ./deploy/install.sh '
            + '(it works in both ingress modes and restarts the server itself):');
          for (const f of prov.assetsChanged) lines.push(`  ${f}`);
        }
        if (prov.manifestChanged) {
          lines.push('This release introduced or changed a dependency manifest (package.json). '
            + 'TangleClaw does not run npm for you — install dependencies manually in the repo '
            + 'before relying on the new version.');
        }
        global.alert('This release needs manual steps the update does not perform itself:\n\n'
          + lines.join('\n'));
      }

      // 2. Capture the baseline startedAt, then restart onto the new code.
      setApplyLabel('Restarting…', true);
      // The applier names what it checked out; that is the only version this
      // flow may report as installed (#994). Without it, say so rather than
      // fall back to the polled number the applier never promised.
      const appliedLabel = applyResp.toRef || 'the newest release';
      let oldStartedAt = null;
      try {
        const pre = await api('/api/server-info');
        if (pre && pre.startedAt) oldStartedAt = pre.startedAt;
      } catch { /* fall through to the manual-restart message below */ }

      let restartResp;
      let restartErr = null;
      try {
        restartResp = await restart.postServerRestart();
      } catch (err) {
        restartResp = null;
        // A local, not `api.lastError`. That field is an OUTPUT of the api
        // helper, cleared on every success; writing it from a consumer means a
        // later reader can be shown a message no `api()` call produced. It was
        // survivable while this lived in landing.js beside the helper's only
        // other readers — not now that a shared module does it on both pages.
        restartErr = err && err.message;
      }
      if (!restartResp || !restartResp.ok) {
        // The code IS updated on disk; only the auto-restart didn't fire (e.g.
        // no restart mechanism on this host). Degrade honestly to the #199
        // stale path.
        setInFlight(false);
        setApplyLabel('Update now', false);
        const msg = (restartResp && restartResp.error) || restartErr || api.lastError || 'no restart mechanism';
        global.alert(`Updated to ${appliedLabel} on disk, but auto-restart didn't run (${msg}). Restart TangleClaw to finish.`);
        return;
      }

      // 3. Poll until the new process reports a fresh startedAt, then reload —
      // on the observed change, never on a timer alone (#98/#268).
      restart.pollServerBackAndReload(oldStartedAt, () => {
        setInFlight(false);
        setApplyLabel('Update now', false);
      });
    }

    return { render, reopen, apply: applyUpdateAndRestart };
  }

  /**
   * A real HTML escaper (`&`, `<`, `>`, `"`, `'`), used only as
   * `tcMedusaHubStatus`'s own default when its caller omits `esc` — never
   * identity. `hub.version`/`local.packageVersion` are only type-checked by
   * the backend, so a consumer (a future Car E2 integration mistake) that
   * forgets to pass its own escaper must not get raw HTML back.
   * @param {string} s
   * @returns {string}
   */
  function _defaultHubStatusEscape(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Classify a `GET /api/system/medusa-drift` payload into the one status a
   * Settings readout shows (#3610 Part 1) — synced, a restart pending, an
   * update pending, unreachable, not installed, or unavailable (the request
   * itself failed) — with the running Hub's version and short commit SHA
   * formatted once, here, so Classic Settings (`public/ui.js`) and, once
   * Lane E's Car E2 merges, v6 `#/settings` read the identical wording from
   * one place rather than drifting apart.
   *
   * "Not installed" reads `local.installed`, the real endpoint's own
   * checkout-presence signal (`lib/medusa-drift.js#getDrift` always returns
   * both `local` and `hub` objects — `hub` missing is not a real shape this
   * endpoint produces) — never a missing/null `data`, which instead means
   * the request itself failed and is reported as its own `unavailable`
   * state rather than conflated with a confirmed absent checkout.
   *
   * Every dynamic piece (`hub.version`, `hub.gitSha`, `local.packageVersion`,
   * `local.gitSha`) is passed through the caller's own escaper before it
   * reaches `detail`/`headline` — this module renders nothing itself, so it
   * cannot choose its own escaping convention; it takes the caller's, or a
   * real built-in one when none is supplied.
   *
   * @param {object|null} data - A medusa-drift payload (`GET
   *   /api/system/medusa-drift`'s own shape: `local.installed`,
   *   `local.gitSha`, `local.packageVersion`, `local.commitsBehind`,
   *   `hub.version`, `hub.gitSha`, `hub.reachable`, `updateAvailable`,
   *   `hubRestartNeeded`), or null/undefined when the request itself did
   *   not complete.
   * @param {(s: string) => string} [esc] - The caller's HTML-escaping
   *   function; defaults to a real escaper, never identity, when omitted.
   * @returns {{state: ('synced'|'hubRestartNeeded'|'updateAvailable'|'unreachable'|'uninstalled'|'unavailable'),
   *   headline: string, detail: string}}
   */
  function tcMedusaHubStatus(data, esc) {
    const e = typeof esc === 'function' ? esc : _defaultHubStatusEscape;
    if (!data) {
      return {
        state: 'unavailable',
        headline: 'Status unavailable',
        detail: 'Could not read this machine’s Medusa Hub status.'
      };
    }
    const local = data.local || {};
    const hub = data.hub || {};
    if (local.installed === false) {
      return {
        state: 'uninstalled',
        headline: 'Not installed',
        detail: 'No Medusa Hub checkout was found on this machine.'
      };
    }
    const liveVersion = hub.version ? e(String(hub.version)) : null;
    const liveSha = hub.gitSha ? e(String(hub.gitSha)) : null;
    const liveLabel = liveSha ? `v${liveVersion || 'unknown'} (${liveSha})` : (liveVersion ? `v${liveVersion}` : 'unknown version');
    if (!hub.reachable) {
      const lastVersion = local.packageVersion ? e(String(local.packageVersion)) : null;
      const lastSha = local.gitSha ? e(String(local.gitSha)) : null;
      const lastLabel = lastSha ? `v${lastVersion || 'unknown'} (${lastSha})` : (lastVersion ? `v${lastVersion}` : 'unknown version');
      return {
        state: 'unreachable',
        headline: 'Unreachable',
        detail: `Last known ${lastLabel} on disk — the Hub did not answer.`
      };
    }
    if (data.hubRestartNeeded) {
      return {
        state: 'hubRestartNeeded',
        headline: 'Restart needed',
        detail: `Running ${liveLabel} — has not restarted onto the checkout already on disk.`
      };
    }
    if (data.updateAvailable) {
      const behind = typeof local.commitsBehind === 'number' ? local.commitsBehind : null;
      const behindText = behind !== null
        ? `${behind} commit${behind === 1 ? '' : 's'} behind origin/main`
        : 'behind origin/main';
      return {
        state: 'updateAvailable',
        headline: 'Update available',
        detail: `Running ${liveLabel} — ${behindText}.`
      };
    }
    return {
      state: 'synced',
      headline: 'Synced',
      detail: `Running ${liveLabel}.`
    };
  }

  /**
   * Render a Medusa drift notice (#2956) into a warning chip — the same
   * shape as the auth/bind-notice chips elsewhere on this page (amber,
   * hidden until there is something to say, no dismiss control and no
   * timer: the notice clears itself the next time the poll behind it reads
   * clean, exactly like `renderBindNotice`).
   *
   * The chip is itself the one-click Operator action's button — see
   * {@link tcWireMedusaDriftAction}, which wires its click to
   * `POST /api/system/medusa-drift/apply` and re-renders from the fresh
   * snapshot that call returns. This function only ever draws the current
   * state; it never disables or re-labels the chip mid-click, which is
   * `tcWireMedusaDriftAction`'s own job while a request is in flight.
   *
   * @param {Document} doc - The page document.
   * @param {string} elementId - Id of the warning chip element.
   * @param {object|null} data - A `GET /api/system/medusa-drift` payload, or
   *   null when the request itself did not complete (leaves the chip as it was).
   * @returns {void}
   */
  function tcRenderMedusaDriftNotice(doc, elementId, data) {
    const el = doc.getElementById(elementId);
    if (!el) return;
    if (!data) return; // a failed poll says nothing about drift; leave the chip as it was
    if (!data.updateAvailable && !data.hubRestartNeeded) {
      el.textContent = '';
      el.title = '';
      el.classList.add('hidden');
      return;
    }
    const reasons = [];
    if (data.hubRestartNeeded) {
      reasons.push('the running Medusa Hub has not restarted onto the checkout already on disk');
    }
    if (data.updateAvailable) {
      const behind = data.local && typeof data.local.commitsBehind === 'number' ? data.local.commitsBehind : null;
      reasons.push(behind !== null
        ? `the local Medusa checkout is ${behind} commit${behind === 1 ? '' : 's'} behind origin/main`
        : 'the local Medusa checkout is behind origin/main');
    }
    // The Hub's own reported capabilities (#2956, paired with
    // Jason-Vaughan/Medusa#70) -- named here only when the Hub exposes
    // them at all, never guessed at for one that predates that handshake.
    if (data.hub && Array.isArray(data.hub.capabilities) && data.hub.capabilities.length > 0) {
      reasons.push(`the Hub currently reports: ${data.hub.capabilities.join(', ')}`);
    }
    el.textContent = `⚠ ${data.hubRestartNeeded ? 'Medusa Hub restart needed' : 'Medusa update available'}`;
    el.title = `${reasons.join('; ')}. Click to fast-forward/restart now.`;
    el.classList.remove('hidden');
  }

  /**
   * Wire the Medusa drift chip's click to the one-click Operator action
   * (#2956): confirm, then `POST /api/system/medusa-drift/apply`, which
   * fast-forwards the local Medusa checkout and/or restarts
   * `com.medusa.hub` server-side (`lib/medusa-drift.js#applyDriftAction`).
   * Re-renders from the fresh snapshot the apply call itself returns,
   * through {@link tcRenderMedusaDriftNotice} — never from a second poll,
   * so the chip reflects exactly what the action it just ran observed.
   *
   * Idempotent: a second call replaces the click handler rather than
   * stacking a duplicate, the same posture `tcCreateUpdateBeacon`'s own
   * `setDot` takes for its dot's click listener.
   *
   * @param {Document} doc - The page document.
   * @param {string} elementId - Id of the warning chip element (a button).
   * @param {{apiMutate: Function, api?: object, confirm?: Function, alert?: Function}} deps -
   *   `apiMutate(url, method, body)` is the page's own, same contract as
   *   `tcCreateApiMutate` produces -- it returns the parsed body on success,
   *   but **null** on any non-2xx response (R-Gate R2, #2956): the refusal
   *   body then arrives only through `deps.api`'s `lastBody`/`lastErrorCode`
   *   side channel, same as `applyUpdateAndRestart`'s own `STRUCTURED_REFUSALS`
   *   above. `confirm`/`alert` are injectable; an injected `confirm` is used
   *   as given. Without one, the chip confirms in place instead of through
   *   `window.confirm` (#3048): a browser or webview that suppresses native
   *   dialogs makes `confirm()` return false at once, so every click looked
   *   dead. The first click turns the chip into "click again to apply"; a
   *   second click within `MEDUSA_DRIFT_CONFIRM_WINDOW_MS` applies. A refusal
   *   or failure is written onto the chip itself (label and title) as well
   *   as passed to `alert` (`window.alert` by default), so it is visible
   *   even where that alert is suppressed. `now` is injectable for tests and
   *   defaults to `Date.now`.
   * @returns {void}
   */
  function tcWireMedusaDriftAction(doc, elementId, deps) {
    const el = doc.getElementById(elementId);
    if (!el) return;
    // Nested, not module-scope: this function is lifted standalone by its
    // own test file (test/helpers/lift.js), which can only see free
    // variables it is explicitly given -- same reasoning as
    // STRUCTURED_REFUSALS staying reachable only through the full
    // tcCreateUpdateBeacon closure above.
    const MEDUSA_DRIFT_REFUSAL_CODES = new Set([
      'git-error', 'dirty-tree', 'not-fast-forwardable', 'untracked-collision', 'restart-failed', 'restart-unverified'
    ]);
    // The chip's short label per refusal; the full reason goes in its title.
    const MEDUSA_DRIFT_REFUSAL_LABELS = {
      'git-error': 'git error',
      'dirty-tree': 'local changes',
      'not-fast-forwardable': 'cannot fast-forward',
      'untracked-collision': 'untracked files collide',
      'restart-failed': 'Hub restart refused or failed',
      'restart-unverified': 'Hub restart unverified'
    };
    const MEDUSA_DRIFT_CONFIRM_WINDOW_MS = 10000;
    const MEDUSA_DRIFT_ARMED_LABEL = '⚠ Click again to apply the Medusa update';
    const inChipConfirm = typeof deps.confirm !== 'function';
    const confirmFn = deps.confirm;
    const alertFn = deps.alert || ((msg) => global.alert(msg));
    const now = deps.now || (() => Date.now());
    let armedAt = null;
    let armedFromText = '';
    let armedFromTitle = '';
    if (el._tcMedusaDriftHandler) el.removeEventListener('click', el._tcMedusaDriftHandler);
    const handler = async () => {
      if (el.classList.contains('hidden') || el.disabled) return;
      if (inChipConfirm) {
        // A click on the armed chip within the window confirms; any other
        // click (the first one, or one after the window lapsed) arms it.
        const armed = armedAt !== null && el.textContent === MEDUSA_DRIFT_ARMED_LABEL
          && now() - armedAt <= MEDUSA_DRIFT_CONFIRM_WINDOW_MS;
        if (!armed) {
          if (el.textContent !== MEDUSA_DRIFT_ARMED_LABEL) {
            armedFromText = el.textContent;
            armedFromTitle = el.title;
          }
          armedAt = now();
          el.textContent = MEDUSA_DRIFT_ARMED_LABEL;
          el.title = 'Fast-forward the local Medusa checkout and/or restart com.medusa.hub. '
            + `Click again within ${MEDUSA_DRIFT_CONFIRM_WINDOW_MS / 1000} seconds to confirm.`;
          return;
        }
        armedAt = null;
        el.textContent = armedFromText;
        el.title = armedFromTitle;
      } else if (!confirmFn('Fast-forward the local Medusa checkout and/or restart com.medusa.hub now?')) {
        return;
      }
      el.disabled = true;
      el.textContent = '⚠ Applying…';
      let result = null;
      let thrown = null;
      try {
        result = await deps.apiMutate('/api/system/medusa-drift/apply', 'POST', {});
      } catch (err) {
        thrown = err;
      } finally {
        el.disabled = false;
      }
      if (thrown || !result || !result.ok) {
        // Thrown: the request never completed, so there is no response at
        // all -- the thrown error's own message is all there is. Otherwise
        // apiMutate returned null for a real non-2xx refusal, so the reason
        // (dirty-tree's detail, restart-failed's) lives only in
        // deps.api.lastBody, never in `result` itself.
        const api = deps.api;
        const refusal = !thrown && api && MEDUSA_DRIFT_REFUSAL_CODES.has(api.lastErrorCode) ? api.lastBody : null;
        const message = thrown
          ? (thrown.message || 'request did not complete')
          : ((refusal && refusal.error) || (api && api.lastError) || 'request did not complete');
        // #3048: the reason stays on the chip, not only in an alert a
        // browser may suppress. The next drift render replaces it.
        const shortReason = (refusal && MEDUSA_DRIFT_REFUSAL_LABELS[api.lastErrorCode]) || 'request failed';
        // #3600: gated on the CODE too, not just the flags -- `restart-failed`
        // can ALSO carry `fastForwarded: true` (a merge succeeded, then the
        // restart command itself was refused or threw), and that is a known
        // failure, not merely unconfirmed; showing "verification pending"
        // there would be actively misleading. Only `restart-unverified`
        // means "it happened, confirming it did not" -- every other code's
        // wording is unchanged.
        const appliedButUnverified = Boolean(
          refusal && api.lastErrorCode === 'restart-unverified' && (refusal.fastForwarded || refusal.restarted)
        );
        el.textContent = appliedButUnverified
          ? `⚠ Medusa updated/restarted, verification pending: ${shortReason}`
          : `⚠ Medusa update not applied: ${shortReason}`;
        el.title = `${String(message).replace(/\.\s*$/, '')}. Click to try again.`;
        alertFn(`Medusa drift action failed: ${message}`);
        return;
      }
      tcRenderMedusaDriftNotice(doc, elementId, result.snapshot);
    };
    el._tcMedusaDriftHandler = handler;
    el.addEventListener('click', handler);
  }

  global.tcCreateUpdateBeacon = tcCreateUpdateBeacon;
  global.tcIsUpdateAnswer = tcIsUpdateAnswer;
  global.tcUpdateAnswerState = tcUpdateAnswerState;
  global.tcRenderMedusaDriftNotice = tcRenderMedusaDriftNotice;
  global.tcWireMedusaDriftAction = tcWireMedusaDriftAction;
  global.tcMedusaHubStatus = tcMedusaHubStatus;
})(typeof window !== 'undefined' ? window : globalThis);
