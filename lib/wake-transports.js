'use strict';

/**
 * Medusa wake transports (#1839): how a nudge reaches a session, and what can
 * be known afterwards about whether it arrived.
 *
 * The durable inbox is the source of truth for mail; a wake is only a
 * notification that there is some. Each transport says which receipts it can
 * give:
 * - `positive`: an engine-native acknowledgement tied to this attempt can
 *   prove the nudge was accepted (`verify` answers `accepted`). No transport
 *   here has one yet; the wake monitor already records `wake_accepted` from
 *   one, and the Codex-native and Claude Stop-hook adapters are separate issues.
 * - `negative`: the pane can prove only that the nudge was NOT accepted (its
 *   nonce still sitting in the composer), never that it was. Guarded tmux
 *   injection is this kind, so a tmux wake tops out at "attempted".
 * - `none`: nothing observable after the attempt.
 *
 * A transport never decides whether to wake. Every gate (busy turn, draft,
 * wrap, identity, dedup, readiness) is applied by `lib/medusa-wake.js` before
 * `deliver` is called, and a transport never re-sends or presses Enter again.
 *
 * @module lib/wake-transports
 */

const crypto = require('node:crypto');

/**
 * A fresh per-attempt nonce. It rides the nudge line so a later look at the
 * composer can tell THIS attempt's text from any other.
 * @returns {string}
 */
function newNonce() {
  return crypto.randomBytes(6).toString('hex');
}

/**
 * The nudge line with its attempt nonce attached.
 * @param {string} line - The nudge line
 * @param {string} nonce - This attempt's nonce
 * @returns {string}
 */
function withNonce(line, nonce) {
  return `${line} (wake ref ${nonce})`;
}

/**
 * After an attempt, ask whether the pane proves it was NOT accepted. Shared
 * by every negative-receipt transport (#3462: the Project Master's own pane
 * is read exactly the same way a project session's is — the Master's own
 * `session` record carries the same `tmuxSession`/`engineId` fields a
 * project session does, lib/master.js#masterWakeRecord — so there is no
 * Master-specific branch here to get wrong).
 * @param {{session: object, nonce: string}} ctx
 * @param {{verifySubmission: Function}} seams - The negative-receipt check
 * @returns {Promise<{outcome: 'not-accepted'|'unknown', reason: string, paneRead: boolean}>}
 */
function _verifyNegativeReceipt(ctx, seams) {
  return seams.verifySubmission(ctx.session.tmuxSession, ctx.session.engineId, ctx.nonce);
}

/**
 * Recover a nudge whose initial Enter was lost (#1621/#3462) by pressing
 * Enter again, over the same already-pasted text — never by retyping it.
 * Cheaper and faster than waiting for the full re-arm-and-repaste cycle,
 * which must wait out `IDLE_TICKS_REQUIRED` consecutive idle ticks before it
 * retypes a FRESH nudge over whatever is there. Shared by every transport
 * whose pane is read through a plain tmux session name (`sendRawKey` takes
 * one, with no project-ownership check of its own) — tmux project sessions
 * and the Project Master alike.
 *
 * The caller (`lib/medusa-wake.js#_attemptResubmit`) re-captures the pane
 * and re-confirms it still shows exactly THIS attempt's nonce and nothing
 * else unsafe immediately before calling this — this method never
 * re-checks on its own, the same division of labor `deliver` already has
 * with the gates `lib/medusa-wake.js` applies before it.
 * @param {{session: object, nonce: string}} ctx
 * @param {{sendRawKey: Function}} seams - The raw-key seam
 * @returns {{ok: boolean, error?: string}}
 */
function _resubmitByEnter(ctx, seams) {
  try {
    seams.sendRawKey(ctx.session.tmuxSession, 'Enter');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Guarded tmux injection into a project session's pane. Negative receipts only. */
const tmuxTransport = Object.freeze({
  id: 'tmux',
  channel: 'tmux-inject',
  receipts: 'negative',

  /**
   * Inject the nudge into the project's pane.
   * @param {{project: object, sessionId: (string|number), line: string, async?: boolean}} ctx - `async`
   *   asks for a send that does not hold the server's thread (#4129)
   * @param {{injectCommand: Function}} seams - The wake monitor's injection seam
   * @returns {{ok: boolean, error?: string}|Promise<{ok: boolean, error?: string}>} A promise only for `async`
   */
  deliver(ctx, seams) {
    return seams.injectCommand(ctx.project.name, ctx.line, {
      sessionId: ctx.sessionId, controlExempt: 'medusa-wake', ...(ctx.async && { async: true })
    });
  },

  verify: _verifyNegativeReceipt,
  resubmit: _resubmitByEnter
});

/**
 * The Project Master's own injection path (#3462, upgraded from `receipts:
 * 'none'`). The empty-composer precondition — never pasting a new nudge over
 * an existing operator draft or a previously stranded wake — is enforced
 * before `deliver` is ever reached, by `lib/medusa-wake.js`'s own gate
 * (`assessSessionIdle`'s busy/draft read, applied identically whether the
 * session being judged is a project or the Master — nothing in that gate
 * branches on `isMaster`). What this upgrade adds is the AFTER-delivery
 * half that gate cannot provide: whether THIS attempt's own nonce was left
 * sitting unsubmitted, exactly as `tmuxTransport` already proves for a
 * project pane.
 */
const masterTransport = Object.freeze({
  id: 'master',
  channel: 'master-inject',
  receipts: 'negative',

  /**
   * Inject the nudge into the Master pane.
   * @param {{line: string, async?: boolean}} ctx - `async` as for a project's pane
   * @param {{injectMaster: Function, injectMasterAsync: Function}} seams - The wake monitor's two Master seams
   * @returns {{ok: boolean, error?: string}|Promise<{ok: boolean, error?: string}>} A promise only for `async`
   */
  deliver(ctx, seams) {
    return ctx.async ? seams.injectMasterAsync(ctx.line) : seams.injectMaster(ctx.line);
  },

  verify: _verifyNegativeReceipt,
  resubmit: _resubmitByEnter
});

/**
 * The transport for a session. Chosen by what the session is, not by a
 * hard-coded channel at the call site, so a receipt-bearing native adapter can
 * be slotted in per engine without touching the wake gates.
 * @param {{isMaster?: boolean}} session - The session being woken
 * @returns {typeof tmuxTransport}
 */
function forSession(session) {
  return session && session.isMaster ? masterTransport : tmuxTransport;
}

module.exports = { forSession, newNonce, withNonce, tmuxTransport, masterTransport };
