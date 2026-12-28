'use strict';
/* ── TangleClaw — Shared reconnect + escalation policy ── */
/* Single source of truth for how every page behaves while the server is not */
/* answering: when unanswered requests count as an outage, how often it       */
/* retries, and when it stops calling the outage a                           */
/* blip. Loaded as a plain script before any page script.                    */

(function (global) {
  /** How long an outage must provably last before it stops being a blip. */
  const DEFAULT_CEILING_MS = 20000;
  /** Nominal gap between reconnect probes. */
  const DEFAULT_BASE_DELAY_MS = 5000;
  /** Fraction of the base delay each probe is randomly spread across. */
  const DEFAULT_JITTER_RATIO = 0.2;
  /** How long the server must give no answer at all before the page says so. */
  const DEFAULT_GRACE_MS = 5000;
  /** Nominal gap between the checks made while an outage is only suspected. */
  const DEFAULT_CONFIRM_DELAY_MS = 2000;
  /** A check with no answer after this long counts as unanswered. */
  const DEFAULT_CONFIRM_TIMEOUT_MS = 5000;

  /**
   * Create the reconnect policy for a page.
   *
   * This exists as ONE module because the dashboard and the session page each
   * carried their own copy of the retry loop, and the escalation that turns a
   * dead server into an honest message was therefore built on the dashboard
   * alone — a session tab looped "Connection lost. Retrying…" against a server
   * that was never coming back. Two copies of a rule produce two behaviors;
   * the page supplies what differs (how to probe, what to render) and nothing
   * else.
   *
   * **The ceiling is elapsed time, not a count of attempts.** Attempts are not
   * a stable measure of how long a server has been gone: browsers clamp timers
   * in a backgrounded tab to roughly one per minute, so a fixed attempt count
   * escalated at about twenty seconds in the foreground tab and about four
   * minutes in a background one. The operator routinely keeps several
   * dashboards and several session tabs open, and watching them disagree about
   * whether the server is down undermines the honesty the escalation exists to
   * provide. Elapsed time makes every tab reach the same verdict without any
   * tab having to talk to another. A throttled tab still escalates only when it
   * next wakes, so its worst case is one throttled interval past the ceiling
   * rather than four times the ceiling.
   *
   * **Probes are jittered** so that N open tabs do not converge into a
   * synchronized burst against a server that is in the middle of booting.
   *
   * Deliberately NOT cross-tab coordinated. Per-tab state is honest — each page
   * really cannot reach the server — and the elapsed-time ceiling removes the
   * visible inconsistency at a fraction of the complexity a shared channel
   * would add.
   *
   * **One failed request is not an outage (#4418).** A page hands every answer
   * and every missing answer to `report()`. A first missing answer opens a
   * SUSPICION, which shows nothing: a light check runs every couple of seconds,
   * and any reported answer ends the suspicion. Only when no answer has been
   * reported for `graceMs` is it an outage, and `onDown` tells the page. So a
   * host that stalls for a few seconds does not flash "Connection lost" and
   * "Reconnected", and a server that is really gone is still named seconds
   * later, without waiting for the page's own next poll.
   *
   * The grace is time without an answer, not a number of failed requests. A
   * page has several requests open at once, so one stall can fail many of them
   * in the same instant, and a count would call that many outages in a row.
   *
   * @param {object} opts
   * @param {() => Promise<void>} opts.probe - One reconnect attempt. Expected to
   *   flip the page's connection state through its own `setConnected`, which is
   *   what calls `end()` on success.
   * @param {(report: (answered: boolean) => void) => Promise<*>} [opts.confirm] -
   *   One light request, made while an outage is only suspected. It gives its
   *   outcome to the `report` it is handed, never to the policy's own: that one
   *   cannot tell a check that ends late from a request made just now. One that
   *   ends without a word was answered with something unreadable. Without a
   *   `confirm`, every check counts as unanswered.
   * @param {() => void} [opts.onDown] - Called when a suspicion becomes an
   *   outage. The page shows it and calls `begin()`.
   * @param {() => void} [opts.onUp] - Called for every answer, outage or not.
   * @param {() => void} [opts.onEscalate] - Called once per outage, the first
   *   time a probe fails at or past the ceiling.
   * @param {() => void} [opts.onRecover] - Called by `end()` when the server
   *   answers again, so the page can dismiss whatever `onEscalate` rendered.
   * @param {number} [opts.ceilingMs] - Escalation ceiling in ms.
   * @param {number} [opts.baseDelayMs] - Nominal probe interval in ms.
   * @param {number} [opts.jitterRatio] - Spread applied to each interval.
   * @param {number} [opts.graceMs] - Time without an answer that makes an outage.
   * @param {number} [opts.confirmDelayMs] - Nominal gap between the checks.
   * @param {number} [opts.confirmTimeoutMs] - When a check counts as unanswered.
   * @param {() => number} [opts.now] - Clock, injectable for tests.
   * @param {(fn: Function, ms: number) => any} [opts.schedule] - Timer factory.
   * @param {(handle: any) => void} [opts.cancel] - Timer canceller.
   * @param {() => number} [opts.random] - Randomness source for jitter.
   * @returns {object} The policy handle.
   */
  function tcCreateReconnectPolicy(opts) {
    const o = opts || {};
    const probe = typeof o.probe === 'function' ? o.probe : async () => {};
    const onEscalate = typeof o.onEscalate === 'function' ? o.onEscalate : () => {};
    const onRecover = typeof o.onRecover === 'function' ? o.onRecover : () => {};
    const confirm = typeof o.confirm === 'function' ? o.confirm : async (report) => report(false);
    const onDown = typeof o.onDown === 'function' ? o.onDown : () => {};
    const onUp = typeof o.onUp === 'function' ? o.onUp : () => {};
    const graceMs = typeof o.graceMs === 'number' ? o.graceMs : DEFAULT_GRACE_MS;
    const confirmDelayMs = typeof o.confirmDelayMs === 'number' ? o.confirmDelayMs : DEFAULT_CONFIRM_DELAY_MS;
    const confirmTimeoutMs = typeof o.confirmTimeoutMs === 'number' ? o.confirmTimeoutMs : DEFAULT_CONFIRM_TIMEOUT_MS;
    const ceilingMs = typeof o.ceilingMs === 'number' ? o.ceilingMs : DEFAULT_CEILING_MS;
    const baseDelayMs = typeof o.baseDelayMs === 'number' ? o.baseDelayMs : DEFAULT_BASE_DELAY_MS;
    const jitterRatio = typeof o.jitterRatio === 'number' ? o.jitterRatio : DEFAULT_JITTER_RATIO;
    const now = typeof o.now === 'function' ? o.now : () => Date.now();
    const schedule = typeof o.schedule === 'function'
      ? o.schedule
      : (fn, ms) => global.setTimeout(fn, ms);
    const cancel = typeof o.cancel === 'function'
      ? o.cancel
      : (handle) => global.clearTimeout(handle);
    const random = typeof o.random === 'function' ? o.random : () => Math.random();

    let timer = null;
    let outageStartedAt = null;
    let escalated = false;
    // Which outage a scheduled callback belongs to. A probe can be in flight
    // when the page flaps connected-then-disconnected (each page runs its own
    // status poller calling the same `setConnected`, so a restarting server
    // produces both transitions inside one probe window). Without this, the
    // resuming `loop()` and the one `begin()` started would each arm a chain
    // and the orphan would double the probe rate against a booting server —
    // the opposite of what the jitter is for.
    let generation = 0;
    // Fires once per outage, at the ceiling, INDEPENDENTLY of any probe. The
    // probe-side checks alone cannot deliver the ceiling: `loop()` re-arms only
    // after `await attempt()` resolves, so while a probe is stalled there is no
    // pending timer at all and nothing to notice that the ceiling passed. That
    // is not a corner case — it is the black-holed host (a sleeping machine, a
    // tailnet route withdrawn), where `fetch` has no deadline and the connect
    // hangs for the browser's own multi-minute timeout. The first probe is
    // scheduled well before the ceiling, so the stall begins while the ceiling
    // is not yet due and the pre-probe check cannot help.
    //
    // Inside the no-UI-timers norm (#98/#268), not an exception to it: this
    // timer changes nothing on its own and navigates nowhere. It only lets the
    // page read a fact whose truth is already fixed by the clock — the outage
    // has lasted `ceilingMs` — and that fact is held in `outageStartedAt`,
    // which is the elsewhere the norm requires.
    let ceilingTimer = null;
    // The open suspicion, or null: when the first unanswered request was
    // reported, and its pending timer. A check compares its own suspicion with
    // this one before it changes anything, so one that ends late cannot speak
    // for a suspicion that was opened after it.
    let suspicion = null;
    // The suspicion the open outage grew from, or null. The answer to one of its
    // own checks ends that outage, and no other.
    let outageFrom = null;
    // Who asked to hear of the next answer, see `onceAnswered`.
    let waiting = [];

    /**
     * Next delay, spread across ±`jitterRatio` of the base.
     * @param {number} base - Nominal delay in ms.
     * @returns {number} Delay in ms, never negative.
     */
    function nextDelayMs(base) {
      const spread = base * jitterRatio;
      const delay = base - spread + random() * spread * 2;
      return Math.max(0, Math.round(delay));
    }

    /** Drop the open suspicion and its timer, if there is one. */
    function clearSuspicion() {
      if (suspicion && suspicion.timer !== null) cancel(suspicion.timer);
      suspicion = null;
    }

    /** Take one answer: whatever was suspected is over, and the page hears it. */
    function answered() {
      clearSuspicion();
      onUp();
      const due = waiting;
      waiting = [];
      for (const fn of due) fn();
    }

    /**
     * Take one missing answer: open a suspicion, or, once nothing has answered
     * for the grace, turn it into an outage. The suspicion is still open while
     * `onDown` runs, so the `begin()` it calls counts the outage from the first
     * missing answer and not from the moment the page said so.
     */
    function unanswered() {
      if (outageStartedAt !== null) return;
      if (!suspicion) {
        suspicion = { since: now(), timer: null };
        scheduleConfirm(suspicion);
        return;
      }
      if (now() - suspicion.since < graceMs) return;
      try {
        onDown();
      } finally {
        clearSuspicion();
      }
    }

    /**
     * Arm the next check of a suspicion.
     * @param {object} mine - The suspicion it belongs to.
     */
    function scheduleConfirm(mine) {
      mine.timer = schedule(async () => {
        mine.timer = null;
        let settled = false;
        /**
         * Take this check's outcome, for its own suspicion only. A missing
         * answer counts once. An answer counts even after the deadline below:
         * the server is speaking now, so it ends the suspicion, or the outage
         * the suspicion became.
         * @param {boolean} ok - Whether the server answered.
         */
        const settle = (ok) => {
          const late = settled;
          settled = true;
          if (ok) {
            if (suspicion === mine || outageFrom === mine) answered();
            return;
          }
          if (late || suspicion !== mine) return;
          if (mine.timer !== null) cancel(mine.timer);
          mine.timer = null;
          unanswered();
          if (suspicion === mine) scheduleConfirm(mine);
        };
        // `fetch` has no deadline: on a host that swallows packets the check
        // itself would hang for minutes, and the suspicion with it.
        mine.timer = schedule(() => {
          mine.timer = null;
          settle(false);
        }, confirmTimeoutMs);
        let threw = false;
        try {
          await confirm(settle);
        } catch (err) {
          // prawduct:allow prawduct/broad-except -- the check is caller-supplied
          // and may fail in any way; it counts as unanswered, and is logged.
          threw = true;
          if (global.console && global.console.warn) {
            global.console.warn('[tc] connection check threw; counting it as unanswered', err);
          }
        }
        if (!settled) settle(!threw);
      }, nextDelayMs(confirmDelayMs));
    }

    /**
     * How long the current outage has provably lasted.
     * @returns {number} Elapsed ms, or 0 when connected.
     */
    function elapsedMs() {
      return outageStartedAt === null ? 0 : now() - outageStartedAt;
    }

    /**
     * Escalate if the outage is still open and has outlived the ceiling.
     *
     * Guarded on the outage still being open because a probe that succeeds
     * calls `end()` re-entrantly through the page's `setConnected`, and
     * escalating after that would render a dead-server message over a live
     * server.
     */
    function escalateIfDue() {
      if (outageStartedAt === null || escalated) return;
      if (elapsedMs() < ceilingMs) return;
      escalated = true;
      onEscalate();
    }

    /**
     * Run one probe, checking the ceiling on both sides of it.
     *
     * Checking BEFORE the probe catches the case where the ceiling fell due
     * while the previous probe was running, so a stalling probe does not push
     * the verdict a further interval out. It is NOT what guarantees the
     * ceiling — a probe that stalls before the ceiling is due leaves no timer
     * pending at all, and no check here can run. The `ceilingTimer` armed in
     * `begin()` is what makes the ceiling a promise; these two checks are what
     * keep it honest in a throttled tab, where that timer fires late.
     *
     * A probe that REJECTS must not take the loop down with it. Neither page
     * can trigger that today (both route through `api()`, which catches), but
     * `probe` is this module's extension point, and an unhandled rejection
     * here would stop the re-arm for the life of the page — silently restoring
     * the exact bug this module exists to remove.
     *
     * @returns {Promise<void>}
     */
    async function attempt() {
      escalateIfDue();
      try {
        await probe();
      } catch (err) {
        // prawduct:allow prawduct/broad-except -- a probe is caller-supplied and
        // may fail in any way; the loop must survive every one of them. Logged,
        // never swallowed.
        if (global.console && global.console.warn) {
          global.console.warn('[tc] reconnect probe threw; continuing to retry', err);
        }
      }
      if (outageStartedAt === null) return; // recovered during the probe
      escalateIfDue();
    }

    /**
     * Schedule the next probe, unless the outage has already ended or this
     * callback belongs to an outage that has.
     * @param {number} gen - The outage generation this chain belongs to.
     */
    function loop(gen) {
      if (outageStartedAt === null || gen !== generation) return;
      timer = schedule(async () => {
        if (outageStartedAt === null || gen !== generation) return;
        await attempt();
        loop(gen);
      }, nextDelayMs(baseDelayMs));
    }

    return {
      /**
       * Take one request's outcome: whether the server answered it. This is
       * what a page gives its `api()` as `setConnected`.
       * @param {boolean} wasAnswered
       */
      report(wasAnswered) {
        if (wasAnswered) answered();
        else unanswered();
      },

      /**
       * Enter (or stay in) the outage state. Idempotent: the outage clock is
       * stamped once, so a repeated disconnection signal cannot keep pushing
       * the ceiling out of reach. An outage that was suspected first is counted
       * from the first missing answer.
       */
      begin() {
        if (outageStartedAt === null) {
          outageStartedAt = suspicion ? suspicion.since : now();
          outageFrom = suspicion;
          escalated = false;
          generation++;
          // Armed here rather than after a probe, so a stalled probe cannot
          // hold the verdict. A tab whose timers are throttled gets it late
          // rather than never, and the probe-side checks still cover that case.
          //
          // No generation guard on this one, unlike `loop`: `escalateIfDue`
          // re-reads the live outage clock, so a timer that somehow outlived
          // its outage re-evaluates the CURRENT one honestly rather than
          // escalating on the old one's behalf. A guard here would be a branch
          // no test could ever turn red.
          ceilingTimer = schedule(() => {
            ceilingTimer = null;
            escalateIfDue();
          }, Math.max(0, ceilingMs - elapsedMs()));
          loop(generation);
        }
      },

      /** Leave the outage state: stop probing, reset, and let the page clean up. */
      end() {
        if (timer !== null) {
          cancel(timer);
          timer = null;
        }
        if (ceilingTimer !== null) {
          cancel(ceilingTimer);
          ceilingTimer = null;
        }
        // Retire this outage's generation so a probe still in flight cannot
        // re-arm a chain after the server has come back.
        generation++;
        outageStartedAt = null;
        outageFrom = null;
        escalated = false;
        onRecover();
      },

      /**
       * Probe immediately rather than waiting out the current interval — what
       * an operator-facing "Retry now" control calls. The scheduled loop keeps
       * running underneath, so this adds an attempt rather than replacing one.
       * @returns {Promise<void>}
       */
      async retryNow() {
        if (outageStartedAt === null) return;
        await attempt();
      },

      /**
       * Run something once, with the next answer from the server, for a caller
       * that lost its request and wants to ask again when that makes sense.
       * @param {() => void} fn
       */
      onceAnswered(fn) { waiting.push(fn); },

      // The reads below exist so this state machine can be ASSERTED on
      // rather than inferred from what a page happened to render — the outage
      // clock, the escalation latch, the open/closed flag and the suspicion are
      // the whole of its state. A `ceilingMs()` accessor was dropped rather than shipped:
      // neither surface names a duration to the operator, so it would have
      // been a reader with no reader.
      elapsedMs,
      /** @returns {boolean} Whether this outage has already escalated. */
      hasEscalated() { return escalated; },
      /** @returns {boolean} Whether an outage is currently open. */
      isOutage() { return outageStartedAt !== null; },
      /** @returns {boolean} Whether an answer is missing but no outage is open yet. */
      isSuspected() { return suspicion !== null; }
    };
  }

  global.tcCreateReconnectPolicy = tcCreateReconnectPolicy;
  global.TC_RECONNECT_DEFAULTS = {
    ceilingMs: DEFAULT_CEILING_MS,
    baseDelayMs: DEFAULT_BASE_DELAY_MS,
    jitterRatio: DEFAULT_JITTER_RATIO,
    graceMs: DEFAULT_GRACE_MS,
    confirmDelayMs: DEFAULT_CONFIRM_DELAY_MS,
    confirmTimeoutMs: DEFAULT_CONFIRM_TIMEOUT_MS
  };
})(typeof window !== 'undefined' ? window : globalThis);
