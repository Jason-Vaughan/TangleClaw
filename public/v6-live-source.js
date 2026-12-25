'use strict';

/**
 * Live-view source merge (#3547): the `source` that `GET /api/sessions/:project/peek?…&composer=1`
 * adds to a peek, folded into the chat's live model with its provenance named.
 *
 * `public/v6-shell.js#liveView` parses the deep peek tail into turns
 * (`extractLiveTurns`) and keeps the raw tail on `live.rawLines` for the CLI
 * gate classifier. This module runs right after that, when the server sent a
 * `source`, and changes two things, each only when the server could vouch for
 * it:
 *
 * - **Gate rows.** A rendered-screen reading (`source.screen`, from
 *   `lib/rendered-screen.js`) replaces `live.rawLines` with the visible pane's
 *   bottom prompt region — `[]` when the engine is at its composer — so every
 *   downstream gate reader (`extractCliGates`, `chatBusyLabel`) sees only what
 *   the pane shows at the bottom, never a heading or a quoted dialog from the
 *   scrollback. `live.gateProvenance` says which it got: `rendered-screen` or
 *   `pane-tail`.
 * - **Turns.** Transcript turns (`source.provenance === 'transcript'`, from
 *   `lib/chat-extractor.js`) replace the pane's assistant turns after the
 *   operator's last message, as complete turns with timestamps, when the
 *   transcript has recorded at least one reply to that message and its last
 *   user text agrees with what the pane shows as the operator's last message
 *   (a transcript still behind the pane keeps the pane's parse, reason
 *   `transcript-behind`). The questions queue is recomputed from those turns
 *   by the shell's own rule: every line that ends in `?`, list markers
 *   stripped. `live.provenance` is `transcript` or `pane`, and
 *   `live.sourceReason` names why the pane was kept.
 *
 * Everything else on `live` — activity, switchboard traffic, the composer
 * draft and suggestion — is the pane's own chrome and stays as parsed.
 * Loadable as a module for its tests and attached to the page as
 * `tcV6LiveSource`; the shell calls it only when it is present.
 *
 * @module public/v6-live-source
 */

(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    factory(global);
  }
})(typeof window !== 'undefined' ? window : globalThis, function (attachTo) {
  /**
   * @param {*} text
   * @returns {string} The text with whitespace runs squashed.
   */
  function squash(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  /**
   * Whether two texts are one message: equal squashed, or one a prefix of the
   * other (a record cut short, a pane row wrapped), or, both long enough, one
   * inside the other — the shell's own `sameMessage` tolerance.
   * @param {*} a
   * @param {*} b
   * @returns {boolean}
   */
  function sameMessage(a, b) {
    const x = squash(a);
    const y = squash(b);
    if (!x || !y) return false;
    if (x === y) return true;
    if (Math.min(x.length, y.length) >= 8 && (x.startsWith(y) || y.startsWith(x))) return true;
    return Math.min(x.length, y.length) >= 12 && (x.includes(y) || y.includes(x));
  }

  /**
   * The questions a set of assistant turns asks: every line ending in `?`,
   * its list marker stripped, in order (the shell's rule for the pane).
   * @param {Array<{text: string}>} turns
   * @returns {string[]}
   */
  function transcriptQuestions(turns) {
    const out = [];
    for (const turn of turns) {
      for (const raw of String(turn && turn.text ? turn.text : '').split('\n')) {
        const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
        if (/\?\s*$/.test(line) && !out.includes(line)) out.push(line);
      }
    }
    return out;
  }

  /**
   * Fold the rendered-screen reading into the live model's gate rows.
   * @param {object} live
   * @param {*} screen - `source.screen`.
   * @returns {void}
   */
  function mergeScreen(live, screen) {
    if (!screen || typeof screen !== 'object' || screen.provenance !== 'rendered-screen') {
      live.gateProvenance = 'pane-tail';
      return;
    }
    live.rawLines = Array.isArray(screen.rows) ? screen.rows.map((r) => String(r == null ? '' : r)) : [];
    live.gateProvenance = 'rendered-screen';
    live.screen = { atComposer: Boolean(screen.atComposer), gate: screen.gate || null };
  }

  /**
   * Fold the transcript's turns into the live model, or say why not.
   * @param {object} live
   * @param {object} source
   * @returns {void}
   */
  function mergeTurns(live, source) {
    if (source.provenance !== 'transcript') {
      live.sourceReason = typeof source.reason === 'string' && source.reason ? source.reason : 'pane';
      return;
    }
    const turns = (Array.isArray(source.turns) ? source.turns : [])
      .filter((t) => t && t.role === 'assistant' && squash(t.text));
    if (turns.length === 0) {
      live.sourceReason = 'no-complete-reply';
      return;
    }
    const pane = Array.isArray(live.turns) ? live.turns : [];
    let last = pane.length - 1;
    while (last >= 0 && !(pane[last] && pane[last].role === 'user')) last--;
    if (last >= 0 && typeof source.userText === 'string' && !sameMessage(pane[last].text, source.userText)) {
      live.sourceReason = 'transcript-behind';
      return;
    }
    live.turns = pane.slice(0, last + 1).concat(turns.map((t) => ({
      role: 'assistant', text: String(t.text), provenance: 'transcript', timestamp: t.timestamp || null
    })));
    const questions = transcriptQuestions(turns);
    live.questions = questions;
    live.question = questions.length ? questions[questions.length - 1] : null;
    live.provenance = 'transcript';
    live.transcriptHarness = typeof source.harness === 'string' ? source.harness : null;
    live.sourceReason = null;
  }

  /**
   * Merge a peek's `source` into the live model the shell just built.
   * @param {object} live - `extractLiveTurns`'s result with `rawLines` set; returned, with provenance fields set.
   * @param {{source?: object}|null} res - The peek response.
   * @returns {object} `live`.
   */
  function tcV6LiveSource(live, res) {
    const out = live && typeof live === 'object' ? live : { turns: [], question: null, questions: [] };
    out.provenance = 'pane';
    out.gateProvenance = 'pane-tail';
    out.sourceReason = null;
    const source = res && res.source && typeof res.source === 'object' ? res.source : null;
    if (!source) {
      out.sourceReason = 'no-source';
      return out;
    }
    mergeScreen(out, source.screen);
    mergeTurns(out, source);
    return out;
  }

  if (attachTo) attachTo.tcV6LiveSource = tcV6LiveSource;
  return { tcV6LiveSource, _sameMessage: sameMessage, _transcriptQuestions: transcriptQuestions };
});
