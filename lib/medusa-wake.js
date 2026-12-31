'use strict';

/**
 * Medusa wake-nudge monitor (MED-2K9P v2 Slice 1, chunk T2) — the idle-gated
 * inbox-watcher.
 *
 * An idle LLM session is free but not self-triggering: it won't *notice* an
 * inbound Medusa message on its own (switchboard-v2-design.md §4). This
 * monitor supplies the one mechanical primitive the plumbing must add — when a
 * session with a live listener has fresh inbound mail, it types a minimal,
 * fixed nudge line into the session's tmux pane so the agent spends a turn
 * reading its inbox via TC's existing API. Everything else (drain, act, reply)
 * is the agent + the consumer contract; the boundary stays crisp.
 *
 * Safety properties (each one is load-bearing):
 *
 * 1. **Idle-gated — a busy turn is never interrupted.** The T2 spike
 *    (2026-07-11, live probe over 4 sessions) found Claude Code's status line
 *    carries a deterministic busy marker: `esc to interrupt` is present iff a
 *    turn is in flight — strictly more truthful than the 3-line output-age
 *    heuristic in `sessions.detectIdle` (a long quiet tool call reads
 *    false-idle under output-age alone). A pane is judged idle only when the
 *    engine's `busyMarker` is absent AND a bare input-prompt line matching the
 *    engine's `promptRe` is present (a pending permission dialog replaces the
 *    bare prompt with option rows — Claude's `❯ 1. Yes` — so requiring a BARE
 *    prompt line also refuses to type into a dialog, where injected text could
 *    answer it, or over an operator's half-typed input). An engine whose bare
 *    prompt PERSISTS during a turn (antigravity/Gemini-CLI keeps `>` while
 *    "Generating…", #560 live spike) also carries a positive `idleMarker` that
 *    must be present — its at-rest status hint (`? for shortcuts`), absent
 *    during both generation and any dialog/menu — so the busy-marker gate is
 *    never the only thing standing between a nudge and a busy pane. Two
 *    consecutive idle ticks are required (debounce against capture races at
 *    turn boundaries).
 * 2. **Zero attacker-controlled bytes.** The nudge is a fixed template — the
 *    inbound message text is NEVER typed into the pane (cross-session text
 *    typed into a terminal is an injection surface; the agent fetches it over
 *    HTTP instead, where it's data, not keystrokes).
 * 3. **One nudge per fresh-mail edge.** A per-session watermark (the newest
 *    inbox message key at last nudge) re-arms only on a genuinely new arrival,
 *    so an unhandled backlog never re-fires a nudge loop; a burst that piled
 *    up while busy drains FIFO on the single wake (the agent GETs the whole
 *    inbox). When the inbox goes read (`unread === 0`), the watermark advances
 *    silently so only future arrivals nudge.
 * 4. **Opt-in, per project.** Gated on the `medusaWake` project preference
 *    (default OFF): a wake spends a real turn (tokens/money), which v1's
 *    passive badge never did — upgrading TC must not change what an inbound
 *    message costs without the operator choosing it. Requires the listener
 *    already `listening` (i.e. `medusaEnabled`/banner opt-in) on top.
 * 5. **Profiled tmux engines only (#560 — engine-aware).** A supported engine
 *    declares its live-probed idle/busy markers as a `capabilities.wake` block
 *    in its own profile (#1255), and `ENGINE_WAKE_PROFILES` is derived from
 *    those: Claude (`esc to interrupt` + bare `❯`) and antigravity/Gemini-CLI
 *    (`esc to cancel` + bare `>` + the `? for shortcuts` at-rest marker),
 *    and Aider 0.86.2 (`Waiting for ` + its bare `>` composer).
 *    webui/gateway sessions (no tmux pane — injection unsupported) and engines
 *    with no measured block
 *    are skipped and logged once per session, never silent. Guessing an
 *    unprofiled engine's idle signature is exactly the false-idle hazard
 *    property 1 forbids, so an unknown engine stays off until probed — which is
 *    also why a MALFORMED block leaves its engine unprofiled rather than
 *    half-loaded.
 *
 * Lifecycle mirrors the other boot-time monitors (`engine-error-monitor`,
 * `tunnel-monitor`): `start()` arms a `setInterval` tick wired in `server.js`;
 * `stop()` clears it. The monitor's own state is in-memory — a TC restart
 * re-baselines (an un-nudged backlog nudges again on the first post-restart
 * idle tick, which is at-most-once-late, never lost, because the inbox itself
 * is the source). Mail tracked as a Medusa exchange (#1839) is the exception:
 * its wake attempts are durable, and a restart consults them before nudging
 * again, so a restart never sends a wake outside the watchdog's re-arm budget.
 */

const { createLogger } = require('./logger');
const { createHash } = require('crypto');
const wakeTransports = require('./wake-transports');
const { createTickMeter, summarize } = require('./tick-meter');
const { classifyForSender } = require('./medusa-delivery-disposition');

const log = createLogger('medusa-wake');

const DEFAULT_INTERVAL_MS = 5000;
/** Consecutive idle ticks required before injecting (capture-race debounce). */
const IDLE_TICKS_REQUIRED = 2;
/** Pane tail depth — enough to see the input box + status line. */
const TMUX_TAIL_LINES = 15;

/**
 * How often the periodic `medusa_deliveries` ledger sweep runs (#2720),
 * independent of `record()` — the only trigger before this, which a dormant
 * project (every session ended, nothing left to call `record()`) never
 * reaches again, so its ended-session rows sat untrimmed indefinitely.
 * Mirrors `lib/bridge-gateway.js`'s own `PRUNE_EVERY_MS`: this is ledger
 * hygiene, not a correctness deadline, so a once-a-day cadence is plenty.
 */
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * How old an engine activity observation may be and still decide a tick. Two
 * default intervals: the read is started on one tick and answers before the
 * next, so anything older was taken before the pane the tick is judging.
 */
const ENGINE_ACTIVITY_MAX_AGE_MS = 2 * DEFAULT_INTERVAL_MS;

/**
 * How long the wake holds after a launch's thread is first seen idle. One
 * monitor interval: an engine can answer idle a moment before it has finished
 * drawing the screen it will rest on (Codex 0.156.1 was measured answering
 * idle 10 ms before a pane sample that still showed its `model: loading`
 * header), and nothing typed in that moment lands where it was aimed. The idle
 * streak happens to cover the same gap, but it is a debounce on the pane and
 * may be retuned; this hold is the rule, and does not depend on it.
 */
const ENGINE_SETTLING_MS = DEFAULT_INTERVAL_MS;

/**
 * How long the engine's own native-channel idle answer must hold, past
 * {@link ENGINE_SETTLING_MS}'s one-tick grace, before a {@link
 * _paneTurnInFlight} match is no longer trusted as evidence of a still-
 * streaming answer (#3621).
 *
 * `_paneTurnInFlight` exists because two profiled Codex versions (0.161.0,
 * 0.162.0) draw no busy row while streaming, so a turn row with no
 * recognized end row below it is the only pane-text evidence a turn is
 * still in flight — and that evidence is indistinguishable from a renderer
 * that simply STOPPED drawing after the thread already went idle.
 * `data/engines/codex.json`'s own `restRows.source` evidence documents this
 * exact gap for both versions and names the fix this constant backs: "a
 * gate that positively refuses a pane not redrawn since the turn ended."
 * #3621's live report (`TA-Release-Review`, 45+ minutes held) is that gap
 * with no escape hatch at all — once matched, the hold never self-clears.
 *
 * Long enough that even a long, multi-tool-call turn has certainly finished
 * redrawing by the time it elapses (ordinary turns resolve in seconds to
 * low minutes); far short of the 45+ minutes #3621 reported, so a genuinely
 * stale frame clears promptly once the engine's protocol has said idle this
 * long. Never excuses the OTHER refusals in `_assessPane` (a busy marker,
 * a filled composer, an agent fleet): only `_paneTurnInFlight`'s own
 * stopped-renderer ambiguity, which is exactly the limitation this constant
 * closes.
 * @type {number}
 */
const TURN_IN_FLIGHT_STALE_AFTER_MS = 5 * 60 * 1000;

/**
 * How long a session may hold its wake as `engine-thread-unknown`, with mail
 * waiting, before the operator is told (#1978). The code means the engine's
 * channel exists but could not prove the session idle; when that never
 * resolves, every message waits unseen, and without this the only signal was
 * an unread badge somebody had to notice.
 */
const WAKE_STALL_ALERT_MS = 10 * 60 * 1000;

/** The wake verdict a stall alert watches. */
const WAKE_STALL_CODE = 'engine-thread-unknown';

/**
 * How long an edge may sit `nudged` -- the attempt reached the pane, was not
 * negatively receipted, and nothing durable re-armed it -- before the
 * operator is told (#3586). Longer than `WAKE_STALL_ALERT_MS`: unlike
 * `engine-thread-unknown` (a channel that cannot even answer idle/busy),
 * `nudged` is the agent's own edge to finish, and a background task or a
 * long review can legitimately hold it for a while. #3586's own live
 * incidents reported the operator's workload report going stale around 40
 * minutes with no verdict; this fires somewhat before that, as an early,
 * non-blocking signal rather than a report that something has already gone
 * fully silent.
 */
const NUDGE_STALL_ALERT_MS = 30 * 60 * 1000;

// An attempt that remains unread while the engine is repeatedly observed idle
// at an empty, typeable prompt may have been swallowed upstream (#3796). This
// is intentionally much longer than the normal idle debounce and is reached
// only after every existing pane/draft/activity gate has passed continuously.
// The resulting negative receipt goes through medusa-watchdog's capped re-arm
// budget; this monitor never retries without that durable authorization.
const UNCONFIRMED_IDLE_REARM_MS = 3 * 60 * 1000;
const WAKE_NONCE_RE = /^[0-9a-f]{12}$/;

// How long one pane read may take before it is abandoned (#2086). Shorter than
// the tick interval, so a read is always settled before the next tick looks at
// the same session.
const PANE_READ_TIMEOUT_MS = 0.8 * DEFAULT_INTERVAL_MS;

// A pane read this long is slow, and so is one that timed out. An ordinary
// read takes about a tenth of a second, and about a second when thirty are
// in flight at once on a busy machine.
const SLOW_PANE_READ_MS = 0.75 * PANE_READ_TIMEOUT_MS;

// The least time between two at-rest observations of one pane for the second
// to count (#2086). On the blocking path two observations are a tick apart by
// construction. A non-blocking read can answer late in one tick and early in
// the next, and a pane that only paused for a second is not at rest.
const MIN_OBSERVATION_GAP_MS = 0.8 * DEFAULT_INTERVAL_MS;

// What `_judgeSession` returns when it has started a pane read and will finish
// judging when the read answers, or when the nudge is still being typed (#4129).
// Never stamped as a verdict: the session keeps the last one it earned until
// there is a new one.
const PANE_READ_STARTED = 'pane-read-started';

// How long a pane whose read was slow is left alone, by how many slow reads in
// a row it has had, so a pane that stays hung is not asked again every tick.
// One ordinary read clears it.
const PANE_BACKOFF_MS = Object.freeze([10 * 1000, 30 * 1000, 60 * 1000]);

/**
 * How long a hold that no tick can clear stands before its cause is asked about
 * again, by how many times in a row the answer was the same (#4240). Its last
 * step is also how soon at the latest the monitor notices that someone cleared
 * it, and how long an answer that nothing holds the session is kept.
 */
const STANDING_HOLD_MS = Object.freeze([10 * 1000, 30 * 1000, 60 * 1000]);

/**
 * The shape a profile's `capabilities.wake` block must satisfy, field by field.
 *
 * Every entry is a signature read off a LIVE pane, never guessed — a false-idle
 * read is the core injection hazard (header, safety property 1), so an engine
 * with no live signature declares no `wake` block at all and is
 * skipped-and-logged. That is why each field is REQUIRED rather than defaulted:
 * an author who has not measured a value writes `null` and says so in
 * `evidence`, which is a recorded gap; an omitted field would be the same gap
 * with nobody able to tell it from an oversight.
 *
 * - `busyMarker` (string): substring present iff a turn is in flight; its
 *   presence blocks a nudge. Load-bearing when the prompt persists during a turn.
 * - `promptPattern` (string): source of a regex matching a BARE input-prompt
 *   line (no dialog/menu row, no operator half-typed text). At least one line
 *   must match for idle. Compiled once, here, so a pattern that will not
 *   compile is refused as a broken profile rather than read as "no profile".
 * - `promptGlyph` (string): the composer's own glyph — how the composer line is
 *   located, since a pane with a running subagent fleet draws rows below it.
 * - `promptPad` (string|null): the separator the prompt itself draws between
 *   glyph and first input column. `null` for an engine whose separator has
 *   never been measured, which keeps the older laxer composer reading.
 * - `placeholderSgr` (Array<number|string>): the SGR attributes this engine
 *   renders text the operator did NOT type in. Any one entry is enough. A
 *   string names attributes that must ALL be in force (`3;38;2;88;88;88`,
 *   italic in that one grey), for an engine whose typed text shares one of them.
 * - `idleMarker` (string|null): a POSITIVE at-rest signal that must be present
 *   for idle. Set only for engines whose bare prompt persists during a turn
 *   (antigravity keeps `>` while "Generating…"), so the busy-marker gate is
 *   never the sole guard; also excludes dialog/menu states that drop the hint.
 * - `pasteRejectedMarker` (string, optional): the engine's own words when it
 *   discards a submission. Optional because it is declared only where a
 *   discarding state was actually observed; the reasoning for watching a
 *   rejection rather than a landing lives with the code that acts on it
 *   (`sessions._observePasteRejected`).
 * - `headerPattern` and `startingPattern` (regex sources, optional, declared
 *   together or not at all): `headerPattern` matches any row of the engine's
 *   header that names what `startingPattern` reads, and `startingPattern`
 *   matches that row while the engine is still starting. The pane is refused
 *   while the NEWEST header row in the read matches it (`_engineStarting`).
 * - `restRows` (object, optional): what an exact engine version draws below
 *   its composer besides its status row, keyed by that version
 *   (`MAJOR.MINOR.PATCH`). Each entry holds `footerPattern`, the regex source
 *   of the one footer row, and its own `evidence`. Read by the pane gate here
 *   (`_footerOpening`) and by the engine's startup adapter, which hands the
 *   compiled pattern to the pane witness. An entry may also hold `turnEnd`:
 *   `turnRowPattern`, a row that starts a turn's drawing, and
 *   `endRowPatterns`, rows that say a turn ended, each anchored at the row's
 *   start, with their own `evidence`. Read only by the pane gate here
 *   (`_paneTurnInFlight`).
 *
 * @type {Object<string, {required: boolean, check: (value: *) => boolean, expects: string}>}
 */
const WAKE_FIELDS = {
  busyMarker: { required: true, check: _isText, expects: 'a non-empty string' },
  promptPattern: { required: true, check: _compiles, expects: 'a string that compiles as a regex' },
  // Both are compared against a SINGLE terminal cell (`_composerEmpty`), so a
  // multi-character value is not a lenient declaration, it is one that can
  // never match: the composer then reads non-empty on every capture and the
  // engine is never idle, never nudged, never chimed, with nothing logged. The
  // realistic way to write one is copying ` ` out of a document as six
  // literal characters, which is why the check is here and not a sentence in
  // the guide.
  promptGlyph: { required: true, check: _isOneCell, expects: 'exactly one character' },
  promptPad: { required: true, check: (v) => v === null || _isOneCell(v), expects: 'exactly one character or null' },
  placeholderSgr: {
    required: true,
    check: (v) => Array.isArray(v) && v.every((n) => Number.isFinite(n) || _isSgrStyle(n)),
    expects: 'an array of SGR attribute numbers, or strings of attributes in force together ("3;38;2;88;88;88")'
  },
  idleMarker: { required: true, check: (v) => v === null || _isText(v), expects: 'a non-empty string or null' },
  pasteRejectedMarker: { required: false, check: _isText, expects: 'a non-empty string' },
  // Optional because most engines draw nothing like this. Declared where an
  // engine ANIMATES decoration the operator did not type — codex paints a
  // braille shimmer across and above its composer, continuously, at rest
  // (#1344). Without it that engine is unwakeable twice over: the transcript
  // digest never repeats, so the movement gate reports `pane-writing` forever,
  // and a decorative cell landing between glyph and cursor reads as typed
  // input. Both were measured on a live pane, not predicted.
  decorativePattern: {
    required: false,
    // Not just 'compiles', and not a blacklist of the obvious offenders
    // either. A pattern that matches anything an operator can TYPE turns both
    // gates off silently: `_paneDigest` blanks every line so the pane always
    // looks settled, and `_composerEmpty` discounts every cell so typed input
    // reads as empty — the engine is then nudged mid-turn, over the operator's
    // own half-written text. Enumerating known-bad patterns is the wrong
    // shape, because `\S`, `\w` and `[a-z]` are as broad as `.`.
    //
    // The rule instead: decoration must not match any character an operator
    // types — all of printable ASCII, plus a sample of common non-ASCII letters. Decoration lives outside it —
    // codex's shimmer is U+2800-U+28FF. Same fail-closed spirit as
    // `_isOneCell`: refuse the declaration rather than ship a gate that passes
    // everything.
    check: (v) => _compiles(v) && _matchesNoTypedText(v),
    expects: 'a regex matching decoration only — it must not match the empty string, any printable ASCII character, or a common non-ASCII letter'
  },
  // Optional because most engines draw no header that says they are starting.
  // Declared where an engine shows a usable-looking composer BEFORE it is
  // usable: Codex draws its empty composer on the screen it opens with, under
  // a header whose model row still reads `loading` (#2187). Neither may match
  // the empty string. A header pattern that does makes the last row of every
  // read the "newest header"; a starting pattern that does refuses every pane
  // with a header in view, and the engine is then never nudged with nothing
  // logged.
  headerPattern: { required: false, check: _matchesSomeText, expects: 'a string that compiles as a regex and does not match the empty string' },
  startingPattern: { required: false, check: _matchesSomeText, expects: 'a string that compiles as a regex and does not match the empty string' },
  // Optional because most engine versions draw one row below the composer and
  // nothing else. Declared for a version measured to draw a footer row beneath
  // its status row at rest, and that same footer ALONE on the screen it opens
  // and resumes with: Codex 0.161.0 and 0.162.0 over the `--remote` channel
  // (#2059). The footer is then the only thing on the pane that tells an
  // opening screen from a composer in use, so its pattern must take one whole
  // row and nothing looser: a pattern that also matched a status row would
  // refuse every pane at rest, and one that matched part of a row would call
  // some other row the footer.
  //
  // `turnEnd` is a version's own rows around a turn, for a version that draws
  // no busy row while an answer streams: the pane at rest and the pane mid-turn
  // differ only in whether an end-of-turn row is the last thing drawn above the
  // composer. Its patterns are anchored at the row's start only, because the
  // end-of-turn row carries the turn's duration and a clock.
  restRows: {
    required: false,
    check: _isRestRows,
    expects: 'an object keyed by exact engine version (MAJOR.MINOR.PATCH), each entry holding only `footerPattern` (a regex source anchored with ^ and $, with no alternation, that does not match the empty string), `evidence` ({verifiedOn: an ISO date, source: where it was measured}) and optionally `turnEnd` ({turnRowPattern, endRowPatterns: a non-empty list, evidence}, each pattern anchored with ^, with no alternation, that does not match the empty string), `borderPattern` (a whole-row pattern like `footerPattern`), and, together, `statusPatterns` (a non-empty list of whole-row patterns, each naming `{model}` and `{effort}` once, with `{percent}` where a percentage is drawn) and `efforts` (the measured effort words, lower-case letters only)'
  }
};

/**
 * The two fields that say "this engine is still starting". One without the
 * other is half a rule: a pattern with no header row to read it on, or header
 * rows nobody asks anything of.
 */
const STARTING_FIELDS = Object.freeze(['headerPattern', 'startingPattern']);

/**
 * Letters outside ASCII that an operator plausibly types: accented Latin,
 * Greek, Cyrillic, CJK, kana, Hangul, Arabic, Hebrew and Devanagari. A sample,
 * not the whole of Unicode — enough to refuse "everything but ASCII" (`[^ -~]`)
 * and similar, which would otherwise pass the ASCII check.
 */
const _TYPED_NON_ASCII = 'éñüßçøåÉÑΩλДжЯ中文字あアカ한글عبשאहि';

/**
 * Would this decorative pattern also match text the operator could type?
 *
 * The question is what the regex ACCEPTS, so it is asked of the characters
 * themselves rather than read off the pattern's source. Every use of the
 * pattern tests exactly one cell (`_isDecorative`, and `_paneDigest` blanks
 * cell by cell), so testing single characters is the whole question: a
 * multi-cell pattern such as `ab` can never match a single cell, and so can
 * never discount anything.
 *
 * @param {string} source - Regex source from `capabilities.wake.decorativePattern`.
 * @returns {boolean} True when it matches no typed character.
 */
function _matchesNoTypedText(source) {
  const re = new RegExp(source);
  if (re.test('')) return false;
  for (let code = 0x20; code <= 0x7e; code++) {
    if (re.test(String.fromCharCode(code))) return false;
  }
  for (const ch of _TYPED_NON_ASCII) if (re.test(ch)) return false;
  return true;
}

/**
 * Does this profile declare decoration to discount?
 * @param {{decorativeRe?: RegExp}|undefined} profile
 * @returns {boolean}
 */
function _hasDecoration(profile) {
  return Boolean(profile && profile.decorativeRe);
}

/**
 * Is this a non-empty string?
 * @param {*} value - Candidate.
 * @returns {boolean}
 */
function _isText(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Is this exactly one code point — the width of a terminal cell the composer
 * check compares it against?
 * @param {*} value - Candidate.
 * @returns {boolean}
 */
function _isOneCell(value) {
  return _isText(value) && [...value].length === 1;
}

/**
 * Does this string compile as a regex?
 * @param {*} value - Candidate pattern source.
 * @returns {boolean}
 */
function _compiles(value) {
  if (!_isText(value)) return false;
  try {
    new RegExp(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Does this string compile as a regex that needs some text to match?
 * @param {*} value - Candidate pattern source.
 * @returns {boolean}
 */
function _matchesSomeText(value) {
  return _compiles(value) && !new RegExp(value).test('');
}

/**
 * Is this a regex source that can only match one whole row: anchored at both
 * ends, with no alternation to carry an unanchored branch, and needing some
 * text to match?
 * @param {*} value - Candidate pattern source.
 * @returns {boolean}
 */
function _isWholeRowPattern(value) {
  return _matchesSomeText(value) && value.startsWith('^') && value.endsWith('$') && !value.endsWith('\\$') && !value.includes('|');
}

/**
 * Is this a regex source that can only match from the start of a row, with no
 * alternation to carry an unanchored branch, and needing some text to match?
 * Unlike `_isWholeRowPattern` it may leave the rest of the row open: an
 * end-of-turn row carries a duration and a clock that change every turn.
 * @param {*} value - Candidate pattern source.
 * @returns {boolean}
 */
function _isRowStartPattern(value) {
  return _matchesSomeText(value) && value.startsWith('^') && !value.includes('|');
}

/**
 * Is this the provenance one `restRows` entry, or one of its members, carries:
 * an ISO date it was measured on and where?
 * @param {*} evidence - Candidate `{verifiedOn, source}`.
 * @returns {boolean}
 */
function _isRowEvidence(evidence) {
  return !!evidence && typeof evidence === 'object' && !Array.isArray(evidence)
    && typeof evidence.verifiedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(evidence.verifiedOn) && !Number.isNaN(Date.parse(evidence.verifiedOn))
    && _isText(evidence.source);
}

/**
 * Is this a well-formed `turnEnd` member of a `restRows` entry: the pattern of
 * a row that starts a turn's drawing, at least one pattern of a row that says
 * the turn ended, each anchored at the row's start, and its own provenance,
 * and nothing else?
 * @param {*} value - Candidate `restRows.<version>.turnEnd`.
 * @returns {boolean}
 */
function _isTurnEnd(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => key !== 'turnRowPattern' && key !== 'endRowPatterns' && key !== 'evidence')) return false;
  return _isRowStartPattern(value.turnRowPattern)
    && Array.isArray(value.endRowPatterns) && value.endRowPatterns.length > 0 && value.endRowPatterns.every(_isRowStartPattern)
    && _isRowEvidence(value.evidence);
}

/** The members one `restRows` entry may hold. */
const REST_ROW_KEYS = Object.freeze(['footerPattern', 'borderPattern', 'statusPatterns', 'efforts', 'turnEnd', 'evidence']);

/**
 * Is this a well-formed status row of a `restRows` entry: a whole-row pattern
 * that names the thread's `{model}` once and its `{effort}` once, may name
 * `{percent}`, and holds no other placeholder? The reader puts the values in,
 * so the pattern is checked with a value in each place.
 * @param {*} value - Candidate pattern source.
 * @returns {boolean}
 */
function _isStatusPattern(value) {
  if (typeof value !== 'string' || value.split('{model}').length !== 2 || value.split('{effort}').length !== 2) return false;
  const filled = value.replace('{model}', 'm').replace('{effort}', 'e').replaceAll('{percent}', '1');
  return !/\{[a-z]/i.test(filled) && _isWholeRowPattern(filled);
}

/**
 * Are the two halves of an entry's status row both absent, or both well
 * formed: its patterns, and the effort words they may be filled with?
 * @param {object} entry - Candidate `restRows.<version>`.
 * @returns {boolean}
 */
function _isStatusRow(entry) {
  const { statusPatterns, efforts } = entry;
  if (statusPatterns === undefined && efforts === undefined) return true;
  return Array.isArray(statusPatterns) && statusPatterns.length > 0 && statusPatterns.every(_isStatusPattern)
    && Array.isArray(efforts) && efforts.length > 0 && efforts.every((word) => typeof word === 'string' && /^[a-z]+$/.test(word));
}

/**
 * Is this a well-formed `restRows` table: at least one exact version, each
 * with a whole-row footer pattern and its own provenance, optionally the rule
 * it draws above its status row (`borderPattern`), that row's own shapes
 * (`statusPatterns` with `efforts`) and the rows that version draws around a
 * turn (`turnEnd`), and nothing else?
 * @param {*} value - Candidate `capabilities.wake.restRows`.
 * @returns {boolean}
 */
function _isRestRows(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const versions = Object.keys(value);
  if (versions.length === 0) return false;
  return versions.every((version) => {
    const entry = value[version];
    if (!/^\d+\.\d+\.\d+$/.test(version) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    if (Object.keys(entry).some((key) => !REST_ROW_KEYS.includes(key))) return false;
    if (entry.turnEnd !== undefined && !_isTurnEnd(entry.turnEnd)) return false;
    if (entry.borderPattern !== undefined && !_isWholeRowPattern(entry.borderPattern)) return false;
    if (!_isStatusRow(entry)) return false;
    return _isWholeRowPattern(entry.footerPattern) && _isRowEvidence(entry.evidence);
  });
}

/**
 * What is wrong with one engine's declared `wake` block, if anything.
 *
 * **The guard runs at the READ, not only over the bundled files.** The runtime
 * reads profiles from the user-local engines directory, and an operator profile
 * dropped in there never passes through this repo's tests — `lib/engines.js`
 * records the same asymmetry and refuses a bad write strategy at the write for
 * it. A half-loaded wake profile is worse than none: a `promptPattern` that
 * will not compile, or a field the schema does not know, would reach the gate
 * that decides whether to type into a live pane.
 *
 * The `evidence` map is checked in BOTH directions on purpose. A field added
 * without provenance is a measurement nobody made, and a stale entry for a
 * field since removed is provenance for nothing — both read as "this was
 * verified" to the next author, which is the claim this migration exists to
 * keep true.
 *
 * @param {*} block - The profile's `capabilities.wake` value.
 * @returns {string[]} Problems, empty when the block is well-formed.
 */
function _wakeBlockErrors(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return ['wake must be an object'];
  const errors = [];
  const declared = Object.keys(block).filter((k) => k !== 'evidence');

  for (const [field, spec] of Object.entries(WAKE_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(block, field)) {
      if (spec.required) errors.push(`wake.${field} is required (${spec.expects})`);
      continue;
    }
    if (!spec.check(block[field])) errors.push(`wake.${field} must be ${spec.expects}`);
  }
  for (const field of declared) {
    if (!Object.prototype.hasOwnProperty.call(WAKE_FIELDS, field)) {
      errors.push(`wake.${field} is not a field this gate reads`);
    }
  }
  const starting = STARTING_FIELDS.filter((field) => declared.includes(field));
  if (starting.length === 1) {
    const missing = STARTING_FIELDS.find((field) => !declared.includes(field));
    errors.push(`wake.${starting[0]} is declared without wake.${missing} — the two say together that the engine is still starting, so declare both or neither`);
  }

  const evidence = block.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    errors.push('wake.evidence is required — every declared field names where it was measured');
    return errors;
  }
  for (const field of declared) {
    const entry = evidence[field];
    if (!entry || typeof entry !== 'object') {
      errors.push(`wake.evidence.${field} is missing — a value with no provenance reads as measured`);
      continue;
    }
    // `verifiedOn: null` is the honest form for a value nobody has measured
    // (antigravity's separator). A date that does not parse is not.
    if (entry.verifiedOn !== null
      && !(/^\d{4}-\d{2}-\d{2}$/.test(entry.verifiedOn) && !Number.isNaN(Date.parse(entry.verifiedOn)))) {
      errors.push(`wake.evidence.${field}.verifiedOn must be an ISO date or null`);
    }
    if (!_isText(entry.source)) errors.push(`wake.evidence.${field}.source must name where this was measured`);
  }
  for (const field of Object.keys(evidence)) {
    if (!declared.includes(field)) {
      errors.push(`wake.evidence.${field} has no field to vouch for`);
    }
  }
  return errors;
}

/**
 * The wake signature this engine can actually be gated on, or null.
 *
 * **One decision, three readers.** The monitor asks whether an engine can be
 * nudged; `engines.engineClientPayload` decides what the browser is allowed to
 * see; and the `medusaWake` disposition row decides whether the settings
 * control is live. If any of them answered from the raw declaration instead,
 * an operator profile with a *present but malformed* block would render a live
 * checkbox for a session the monitor then refuses to nudge — the ADR 0013
 * silence, produced by the guard built to end it. Declaring badly and
 * declaring nothing are the same answer here on purpose.
 *
 * @param {object|null} profile - An engine profile.
 * @returns {object|null} The declared block, or null when there is none or it
 *   is malformed.
 */
function wakeSignature(profile) {
  const block = profile && profile.capabilities && profile.capabilities.wake;
  if (block === undefined) return null;
  return _wakeBlockErrors(block).length === 0 ? block : null;
}

/**
 * Build the runtime wake table from a list of engine profiles.
 *
 * A malformed block is refused and logged, leaving that engine unprofiled —
 * the existing honest skip — rather than half-loaded into the injection gate.
 *
 * @param {object[]} profiles - Engine profiles as the store holds them.
 * @returns {Object<string, object>} Wake profiles keyed by engine id.
 */
function _buildWakeProfiles(profiles) {
  const table = {};
  for (const profile of profiles) {
    const declared = profile && profile.capabilities && profile.capabilities.wake;
    if (declared === undefined) continue;
    // Through `wakeSignature`, not a second `_wakeBlockErrors` call standing in
    // for it: the whole point is that this table, the browser projection and
    // the disposition row cannot answer differently. The errors are recomputed
    // for the log payload only, once per malformed engine per table build.
    const block = wakeSignature(profile);
    if (!block) {
      log.warn('medusa-wake: engine declares a malformed wake block — it stays unprofiled and is never nudged', {
        engineId: profile.id, errors: _wakeBlockErrors(declared)
      });
      continue;
    }
    table[profile.id] = {
      busyMarker: block.busyMarker,
      // The compiled form is what every consumer reads; the pattern is the
      // injection gate, so it is compiled here once rather than per capture.
      promptRe: new RegExp(block.promptPattern),
      promptGlyph: block.promptGlyph,
      promptPad: block.promptPad,
      placeholderSgr: block.placeholderSgr,
      idleMarker: block.idleMarker,
      ...(block.pasteRejectedMarker === undefined
        ? {}
        : { pasteRejectedMarker: block.pasteRejectedMarker }),
      // Compiled once, like `promptRe`, and deliberately NOT global: both
      // gates test ONE cell at a time with it, so there is no `lastIndex` to
      // carry between calls, and a pattern can never mean more than one cell.
      ...(block.decorativePattern === undefined
        ? {}
        : { decorativeRe: new RegExp(block.decorativePattern) }),
      // Both or neither: `_wakeBlockErrors` refuses a block with one of them.
      ...(block.headerPattern === undefined
        ? {}
        : { headerRe: new RegExp(block.headerPattern), startingRe: new RegExp(block.startingPattern) }),
      // Keyed by exact version and frozen: a reader asks for one version's own
      // entry and can neither fall back to another's nor add one. An entry with
      // no `turnEnd` compiles to its footer alone, so a reader of that member
      // finds nothing to hold on.
      ...(block.restRows === undefined
        ? {}
        : { restRows: Object.freeze(Object.fromEntries(Object.entries(block.restRows)
          .map(([version, entry]) => [version, Object.freeze({
            footerRe: new RegExp(entry.footerPattern),
            ...(entry.borderPattern === undefined ? {} : { borderRe: new RegExp(entry.borderPattern) }),
            // Sources, not patterns: the thread's model is known only to the reader.
            ...(entry.statusPatterns === undefined
              ? {}
              : { statusPatterns: Object.freeze([...entry.statusPatterns]), efforts: Object.freeze([...entry.efforts]) }),
            ...(entry.turnEnd === undefined
              ? {}
              : {
                  turnRowRe: new RegExp(entry.turnEnd.turnRowPattern),
                  endRowRes: Object.freeze(entry.turnEnd.endRowPatterns.map((pattern) => new RegExp(pattern)))
                })
          })]))) })
    };
  }
  return table;
}

/** @type {Object<string, object>|null} The built table, once the store has one. */
let _wakeProfiles = null;
/**
 * Whether the unreadable-store condition has been reported.
 *
 * Latched per process, the way `_scanSession` latches `skipLogged`: the read is
 * retried on every access so the table recovers the moment the file is fixed,
 * but every one of those retries would otherwise re-log — once per session per
 * five-second tick, plus every dashboard poll through `detectAtPrompt` — and
 * bury the one line naming what broke.
 * @type {boolean}
 */
let _unreadableLogged = false;

/**
 * The wake table, derived from the engine profiles on first use (#1255).
 *
 * **Derived lazily, and that is load-bearing.** The runtime reads engine
 * profiles from the user-local engines directory, which `store.init()`
 * canonical-source-overwrites from the bundle on every boot — that sync is what
 * carries a new `wake` block to an existing install with no migration. But
 * `server.js` requires every module BEFORE it calls `store.init()`, so a table
 * built at module load would read that directory in its pre-sync state: empty
 * on a fresh install, and stale on any other. Zero wake profiles, silently, is
 * the exact failure this migration exists to end.
 *
 * An empty directory is therefore treated as "not initialised yet" rather than
 * as an answer, and is not cached — the next access after `init()` builds the
 * real table. Once built it is memoised: a profile added to the directory while
 * TangleClaw runs takes effect on the next restart, which is the same contract
 * the canonical-source sync already has.
 *
 * @returns {Object<string, object>} Wake profiles keyed by engine id.
 */
function _resolveWakeProfiles() {
  if (_wakeProfiles) return _wakeProfiles;
  let profiles;
  try {
    profiles = require('./store').engines.list();
  } catch (err) {
    // The store parses every profile in one pass, so ONE unreadable file
    // answers for all of them — the per-engine isolation below it cannot help
    // here. Say the whole set of gates that just went dark rather than the one
    // this module owns: the same table decides the wake nudge, the session
    // chime's at-prompt read, and whether a prime paste is readiness-gated (it
    // degrades to the blind timed paste, recorded `unverified`).
    if (!_unreadableLogged) {
      _unreadableLogged = true;
      log.warn('medusa-wake: engine profiles unreadable — no session can be nudged, the chime falls '
        + 'back to staleness, and every prime paste degrades to the blind timed one', {
        error: err.message,
        howToInvestigate: 'One unparsable file in the engines directory throws for all of them. '
          + 'The parse error carries a byte offset rather than a filename — run '
          + '`for f in ~/.tangleclaw/engines/*.json; do node -e "require(process.argv[1])" "$f" || echo "$f"; done` '
          + 'to find it. Reported once per process; the read is retried on every access, so fixing '
          + 'the file restores the table with no restart.'
      });
    }
    return {};
  }
  if (!profiles.length) return {};
  _wakeProfiles = _buildWakeProfiles(profiles);
  return _wakeProfiles;
}

// CSI escape sequences + bare CR, built from explicit unicode escapes so no raw
// ESC byte sits in source; newlines are preserved so line structure survives.
// eslint-disable-next-line no-control-regex
const ANSI_RE = new RegExp('\\u001b\\[[0-9;:?]*[ -/]*[@-~]|\\u001b[()][AB0-2]|\\r', 'g');

/** @type {NodeJS.Timeout|null} */
let _timer = null;

/**
 * Per-session monitor state.
 * @type {Map<number, {idleTicks: number, lastNudgedKey: string|null, skipLogged: boolean, configWarnLogged: boolean, cursorWarnLogged: boolean}>}
 */
const _sessions = new Map();

// What each tick cost (#2086): how late it started, how long it took, and where
// each session sat in the scan. It observes the pass and decides nothing.
const _meter = createTickMeter({ clock: () => _internal.clock() });

/** After how many of the timer's rounds the log says what they cost: five minutes at the default interval. */
const ROUNDS_PER_REPORT = 60;

/**
 * The timer's rounds since the log last said what they cost (#4419): how long
 * each held the server, how late it began, and how many inboxes with mail it read.
 * @type {Array<{ms: number, lateMs: number, inboxes: number}>}
 */
let _rounds = [];

/** The sessions whose inbox the round now running has read and found mail in. */
const _withMailThisRound = new Set();

// Sessions something has asked the monitor to look at now (#2086), keyed by
// session id, with the reason last given. They are looked at together on the
// next turn of the event loop, so any number of requests for one session
// before then cost one look.
const _requested = new Map();
let _requestsScheduled = false;

// Bumped by `stop()`. A pane read carries the value it started under, and a
// read that answers under a different one is dropped, so nothing that began
// before a stop can type into a pane after it.
let _generation = 0;

/** When the periodic `medusa_deliveries` sweep last ran (#2720), `_internal.now()` scale. 0 means never. */
let _lastMedusaDeliveryPruneAt = 0;

/**
 * Whether the last tick found the Project Master running, or null before any
 * tick has asked (#918 — what `peerReachability` reports for a stopped Master).
 * @type {{live: boolean, since: string, observedAt: string}|null}
 */
let _masterPresence = null;

// The question whether the Project Master runs, while tmux has not answered it
// (#4055), or null. `stop()` drops it, and with it the answer.
let _masterAsk = null;

/**
 * Strip ANSI escape sequences (and CR), preserving newlines.
 * @param {string} text - Raw pane text.
 * @returns {string} Plain text.
 */
function _strip(text) {
  return String(text == null ? '' : text).replace(ANSI_RE, '');
}

/** The box-drawing characters an engine draws a composer border with. */
const _DIVIDER_RE = /^[\u2500\u2501\u2504\u2505\u2508\u2509-]+$/;

/**
 * Is this row a composer border: nothing but box-drawing characters?
 *
 * One definition for every reader of the composer's edges — the transcript
 * digest trims it, and the draft reader bounds a draft with it.
 *
 * @param {string} row - A captured row, ANSI already stripped.
 * @returns {boolean}
 */
function _isDivider(row) {
  return _DIVIDER_RE.test(String(row).trim());
}

/** A single leading vertical box-border cell an engine may draw before its own glyph. */
const _LEADING_VBORDER_RE = /^│\s*/;

/**
 * Is this row (ANSI already stripped) led by the engine's prompt glyph?
 *
 * One definition for every reader that asks "is this a prompt row" by
 * content, so the leading-border tolerance below cannot drift between them
 * (`_paneDigest`'s composer scan, `locateComposer`'s `glyphLed`, the
 * busy-row glyph scan, and the two nudge-detection glyph scans all used
 * their own inline `trimStart().startsWith(glyph)` before this, and all
 * five needed the identical fix — #3373).
 *
 * `trimStart()` alone only tolerates leading WHITESPACE before the glyph,
 * which is all every engine measured before Grok ever drew there. Grok
 * frames its own composer row in a box (`│ ❯ draft   │`), so the glyph is
 * not the first non-whitespace character — one leading vertical border cell
 * (plus the whitespace after it) is also accepted, but only ONE: a row that
 * is nothing but box-drawing pipes (a vertical divider *column*, were an
 * engine ever to draw one) must still read as not glyph-led, the same
 * guard `_isDivider` keeps for horizontal borders.
 *
 * @param {string} row - A captured row, ANSI-stripped.
 * @param {string} glyph - `profile.promptGlyph`.
 * @returns {boolean}
 */
function _glyphLeads(row, glyph) {
  const trimmed = String(row).trimStart();
  if (trimmed.startsWith(glyph)) return true;
  const afterBorder = trimmed.replace(_LEADING_VBORDER_RE, '');
  return afterBorder !== trimmed && afterBorder.startsWith(glyph);
}

/**
 * Fingerprint of the pane ABOVE the composer, for detecting a turn in flight.
 *
 * Every gate in this module used to ask a lexical question — does the capture
 * contain this engine's marker string? That question has now been wrong four
 * times (#1101, #1103, #1105, #1114), because a marker is a rendering an engine
 * is free to change, and Claude Code changed this one between builds. Worse,
 * measurement showed there is NO string that separates the states: while a
 * session streams output, the spinner is absent, the bare prompt is present,
 * and the status rows are byte-identical to a session at rest.
 *
 * So this asks a behavioural question instead: did the transcript move? A
 * working session writes — streaming output changes the pane on every tick, and
 * a thinking one animates its spinner glyph and elapsed clock. A session at
 * rest writes nothing. That holds for every engine without naming any of them,
 * which is why it is preferred over a per-engine marker.
 *
 * Everything from the composer down is excluded deliberately: the input line
 * carries an inline suggestion the engine rotates on its own, and the status
 * row carries a context-remaining percentage that ticks down as the session
 * fills — both change while the session is idle and would fake liveness.
 *
 * Measured on a live pane: the region changed on every tick across a streaming
 * turn, then held byte-identical for 21 consecutive ticks (63s) at rest.
 *
 * @param {string[]} lines - Pane tail lines (raw, may carry ANSI).
 * @param {{promptGlyph: string}} profile - The engine's detection profile.
 * @returns {string} A stable digest of the transcript region, or the digest of
 *   the whole capture when no composer line can be located (in which case the
 *   caller still gets a usable liveness signal rather than a constant).
 */
function _paneDigest(lines, profile) {
  // Decorative cells are removed BEFORE hashing: an engine that animates
  // decoration in the transcript region would otherwise change the digest on
  // every tick while completely idle, and the movement gate would read a
  // session at rest as one that is still writing — forever, not occasionally
  // (#1344, measured: 8 distinct digests over 8 idle samples).
  // Each decorative cell becomes ONE space, tested one cell at a time — the
  // same reading `_isDecorative` uses. Deleting a cell, or collapsing a run
  // into one space, shortens the line by however many cells the animation is
  // drawing, so two frames of the same idle pane would hash differently and
  // the permanent `pane-writing` failure this exists to fix would come back.
  // Cell by cell also means a pattern can only ever discount single cells,
  // which is exactly what `_matchesNoTypedText` checks. The trailing trim
  // below absorbs a decorative tail.
  const stripped = (lines || []).map((l) => {
    const text = _strip(l);
    const kept = _hasDecoration(profile)
      ? Array.from(text, (ch) => (_isDecorative(ch, profile) ? ' ' : ch)).join('')
      : text;
    return kept.replace(/\s+$/, '');
  });
  const glyph = profile && profile.promptGlyph;
  let composer = -1;
  if (glyph) {
    for (let i = stripped.length - 1; i >= 0; i--) {
      if (_glyphLeads(stripped[i], glyph)) { composer = i; break; }
    }
  }
  // Drop the box divider directly above the composer along with it — but only
  // when it IS one. Chopping a fixed line would discard real transcript on a
  // short pane, which silently costs the signal this function exists to give.
  let end = composer >= 0 ? composer : stripped.length;
  while (end > 0 && _isDivider(stripped[end - 1])) end -= 1;
  return createHash('sha1').update(stripped.slice(0, end).join('\n')).digest('hex');
}

/**
 * The activity reasons the pane assessment returns when an engine is doing
 * something, for a reader outside this module (the fleet activity observer,
 * #1912). The returns below keep their string literals, because the peer
 * reason vocabulary test derives emitted codes from them; the observer's
 * tests pin each name here to what the real assessment returns, so a rename
 * on one side fails a test rather than drifting.
 */
const ACTIVITY_REASONS = Object.freeze({
  TURN_IN_FLIGHT: 'turn-in-flight',
  AGENTS_RUNNING: 'agents-running',
  NOT_AT_REST: 'not-at-rest',
  PANE_WRITING: 'pane-writing'
});

/**
 * @type {RegExp} The running-subagent-fleet indicator: an unfocused row of
 * Claude Code's agent block, rendered directly above the composer while a fleet
 * is live. The block appears when the fleet starts and clears when the last
 * agent finishes, so a block row is present iff agents are actually running.
 *
 * The glyphs mark FOCUS, not liveness — `⏺` is the focused entry and `◯` the
 * unfocused one, which is why the two live captures disagree about which name
 * carries which:
 *
 *   #783 (agent focused):   `◯ main` / `⏺ prawduct-critic  Composing …  7m 20s`
 *   2026-08-21 (main focused): `⏺ main` / `◯ general-purpose  Find lib …  4s`
 *
 * Keying on `◯` therefore works from either side: the block lists `main` plus
 * every agent, so whenever it renders at least one row is unfocused. Matching
 * `⏺` instead would be wrong — Claude Code uses it for ordinary transcript
 * lines too (`⏺ Agent "…" finished`, `⏺ Running 1 shell command…`).
 *
 * Anchored at line start, because an unanchored scan matches the glyph anywhere
 * in ordinary terminal output — the pane tail is 15 lines of arbitrary content,
 * not a status line.
 *
 * NOT the `← N agents` text in the status line, which this gate used until it
 * was measured. That is the "press ← to view agents" affordance on the
 * empty-composer hint row: it renders because the input box is EMPTY, which is
 * the at-rest state this monitor exists to act on, and it clears the instant any
 * character is typed. Keying the gate on it inverted the gate — idle sessions
 * read busy, and never recovered, because an idle composer never fills on its
 * own. Measured across four live states (at rest / at rest with the hint cleared
 * / agent running / agent finished): the hint is present in three of them and
 * the count does not track live agents in either direction.
 *
 * The hazard #783 identified is real and this still guards it: with a subagent
 * focused the busy marker MOVES into the agent block, so `esc to interrupt` is
 * absent and a bare prompt IS rendered — a session minutes into a turn reads
 * `at-prompt`, and the two-tick debounce confirms the false read rather than
 * rejecting it, because the state is stable. Second, the paste buffer targets
 * whichever view holds focus, so the nudge would land in the subagent's
 * composer — telling a reviewer mid-review to act on someone else's mail.
 */
const _FLEET_RE = /^[ \t]*◯[ \t]+\S/m;

/** The SGR attributes that carry a colour of their own in the parameters after them. */
const _EXTENDED_COLOURS = new Set([38, 48, 58]);

/**
 * The attributes one SGR sequence names, in its order.
 *
 * An extended colour is ONE attribute with its values in it
 * (`38;2;88;88;88`, `38;5;248`), written as a string. Read as single numbers,
 * the 2 of a true colour is SGR 2, faint, and coloured text the operator typed
 * would pass for a suggestion (#4393). The colon form (`38:2::88:88:88`) comes
 * out the same. A colour whose values are missing is no colour, and after one
 * written with semicolons the reading ends: what follows it cannot be told
 * apart from its values.
 *
 * @param {string} params - What stands between `ESC[` and `m`; empty means reset.
 * @returns {Array<number|string>}
 */
function _sgrAttributes(params) {
  const out = [];
  const parts = params.split(';');
  for (let i = 0; i < parts.length; i++) {
    const sub = parts[i].split(':');
    const n = Number(sub[0]);
    if (!_EXTENDED_COLOURS.has(n)) { out.push(n); continue; }
    const colon = sub.length > 1;
    const [mode, ...rest] = colon ? sub.slice(1) : parts.slice(i + 1);
    const wanted = { 2: 3, 5: 1 }[mode];
    // The colon form may name a colour space before the values, so they are its last ones.
    const values = colon ? rest.slice(-wanted) : rest.slice(0, wanted);
    if (!wanted || values.length < wanted || values.includes('')) {
      if (colon) continue;
      return out;
    }
    out.push([n, mode, ...values].map(Number).join(';'));
    if (!colon) i += 1 + wanted;
  }
  return out;
}

/**
 * Which colour an SGR attribute sets: a new one replaces the old of its kind.
 * @param {number|string} attribute - From {@link _sgrAttributes}.
 * @returns {string|null} Null for an attribute that is no colour.
 */
function _colourKind(attribute) {
  const n = Number.parseInt(attribute, 10);
  if ((n >= 30 && n <= 39) || (n >= 90 && n <= 97)) return 'text';
  if ((n >= 40 && n <= 49) || (n >= 100 && n <= 107)) return 'background';
  return n === 58 || n === 59 ? 'underline' : null;
}

/**
 * Is this a style an engine profile may name: attributes, written the way
 * {@link _sgrAttributes} returns them, that one cell can hold together? So no
 * reset, no second colour of a kind, and no colour with a value missing, which
 * would leave a looser style than the one that was meant.
 * @param {*} value
 * @returns {boolean}
 */
function _isSgrStyle(value) {
  if (typeof value !== 'string' || !/^\d+(;\d+)*$/.test(value)) return false;
  const named = _sgrAttributes(value);
  const [cell] = _cells(`\x1b[${value}m.`);
  return named.join(';') === value && named.every((a) => cell.sgr.has(a));
}

/**
 * Split a raw pane line into visible cells, each with the styling in force.
 *
 * The styling is the whole point: a TUI draws an inline suggestion faint, grey
 * or in italics and real input plain, so it is the only thing in the rendered
 * line that separates "the operator typed this" from "the editor is offering
 * this". SGR 22 and 23 end faint and italic, SGR 0 clears everything, and a
 * bare `ESC[m` is an alias for `ESC[0m`.
 *
 * Cell indices line up with tmux's `cursor_x` because both count visible
 * columns, so a cursor column can be used to index the returned array.
 *
 * @param {string} line - One raw pane line, escape sequences retained.
 * @returns {Array<{ch: string, sgr: Set<number|string>}>} One entry per visible column.
 */
function _cells(line) {
  const out = [];
  /** @type {Set<number|string>} SGR attributes in force at the current column. */
  const active = new Set();
  const src = String(line == null ? '' : line);

  /**
   * Apply one SGR attribute to `active`. Only the resets that actually end a
   * placeholder span are modelled; every other attribute is simply recorded, so
   * a profile can name whichever one its engine uses.
   * @param {number|string} a - From `_sgrAttributes`.
   * @returns {void}
   */
  const apply = (a) => {
    if (a === 0) { active.clear(); return; }                       // reset all
    if (a === 22) { active.delete(1); active.delete(2); return; }  // normal intensity
    if (a === 23) { active.delete(3); return; }                    // not italic
    // 39, 49 and 59 restore a default colour; a new colour replaces the old one
    // of its kind rather than stacking, so all of them clear what was in force.
    const kind = _colourKind(a);
    if (kind) for (const b of [...active]) if (_colourKind(b) === kind) active.delete(b);
    if (a === 39 || a === 49 || a === 59) return;
    active.add(a);
  };
  // eslint-disable-next-line no-control-regex
  const sgr = /\[([0-9;:]*)m/y;
  // eslint-disable-next-line no-control-regex
  const other = /\[[0-9;:?]*[ -/]*[@-~]|[()][AB0-2]|\r/y;

  for (let i = 0; i < src.length;) {
    sgr.lastIndex = i;
    const m = sgr.exec(src);
    if (m) {
      for (const a of _sgrAttributes(m[1])) apply(a);
      i = sgr.lastIndex;
      continue;
    }
    other.lastIndex = i;
    if (other.exec(src)) { i = other.lastIndex; continue; }
    out.push({ ch: src[i], sgr: new Set(active) });
    i += 1;
  }
  return out;
}

/**
 * Is this cell styled the way its engine styles a prompt placeholder?
 *
 * Per-engine rather than one shared rule, because the two engines express the
 * same idea with different attributes and neither should inherit the other's
 * assumption (#1105): Claude Code dims its inline suggestion with SGR 2, while
 * antigravity greys its mode banner with SGR 90. Verified against live captures
 * of both — and, importantly, of genuinely typed input in both, which carries no
 * styling at all. That last check is what makes this safe: treating a colour as
 * "not real input" would be reckless without evidence that real input is never
 * rendered in it. Grok colours typed text too, so its entry asks for the
 * suggestion's italics and its exact grey together (#4393).
 *
 * @param {{sgr: Set<number|string>}} cell - One cell from `_cells`.
 * @param {Array<number|string>} codes - The engine's `placeholderSgr`.
 * @returns {boolean} True when any entry is in force, a string with all it names.
 */
function _isPlaceholder(cell, codes) {
  if (!cell || !codes) return false;
  return codes.some((c) => (typeof c === 'string' ? _sgrAttributes(c).every((a) => cell.sgr.has(a)) : cell.sgr.has(c)));
}

/** @type {RegExp} Blank cell: ordinary space, or the NBSP a prompt pads with. */
const _BLANK_RE = /[\s ]/;

/**
 * Is this cell decoration the ENGINE drew, rather than something typed?
 *
 * Only true for an engine that declares `decorativePattern` — the field exists
 * because codex animates a braille shimmer at rest (#1344). Scoped that way on
 * purpose: for every other engine this returns false, so a character an
 * operator actually types is never discounted as decoration.
 *
 * @param {string|undefined} ch - The cell's character.
 * @param {{decorativeRe?: RegExp}} profile - The engine's detection profile.
 * @returns {boolean}
 */
function _isDecorative(ch, profile) {
  if (!ch || !profile || !profile.decorativeRe) return false;
  // `decorativeRe` is deliberately NOT global, so there is no `lastIndex` to
  // carry between calls and nothing here to remember to reset.
  return profile.decorativeRe.test(ch);
}

/**
 * Is the cell at `i` a trailing vertical box-border — a `│` with nothing but
 * blank cells after it, to the end of the row, on a row that is ALSO
 * confirmed to open with a leading `│` border?
 *
 * A box that frames its own composer row on BOTH sides (Grok: `│ ❯ draft
 * │`) draws this border at whatever column the pane's width puts it, not a
 * fixed one, so it cannot be recognised by position — but recognising it by
 * character alone is unsafe: an ordinary, unboxed engine's composer (every
 * profile measured before Grok) never opens with `│`, but its operator can
 * still TYPE one as the literal last character of a draft, and a bare
 * "trailing │ is a border" rule would silently drop it from the extracted
 * text (PRR-B R1, #3373). Requiring the SAME row's own first NON-BLANK cell
 * to be `│` ties the rule to a row that is doubly-boxed, which only a
 * Grok-shaped composer draws — an ordinary engine's row never opens with
 * one (after any leading blanks), so this never fires for it, whatever its
 * operator typed at the end of the line. Checking the first NON-BLANK cell,
 * not literally `cells[0]`, is what lets this still recognise a real
 * 2-space-indented Grok composer row (`"  │ ❯ … │"`, #3389) — Grok's own
 * composer box is not always drawn flush against column 0. This is
 * independent of whether an engine's profile ALSO happens to list `│` in
 * `decorativeRe` — it must work even when it does not.
 *
 * @param {{ch: string}[]} cells - A row's cells, as `_cells` returns them.
 * @param {number} i - The index to test.
 * @returns {boolean}
 */
function _isTrailingVBorder(cells, i) {
  const firstNonBlank = cells.findIndex((c) => !_BLANK_RE.test(c.ch));
  if (firstNonBlank === -1 || cells[firstNonBlank].ch !== '│') return false;
  if (!cells[i] || cells[i].ch !== '│' || i <= firstNonBlank) return false;
  for (let j = i + 1; j < cells.length; j++) {
    if (!_BLANK_RE.test(cells[j].ch)) return false;
  }
  return true;
}

/**
 * Has the operator typed anything into the composer?
 *
 * Answered from the cursor rather than from the rendered text, because the two
 * disagree exactly when it matters (#1103): a pending inline suggestion draws
 * a full sentence on the prompt line while the composer is still empty, so any
 * check that reads the line as characters concludes the operator is mid-input
 * and refuses to nudge a session that is in fact at rest.
 *
 * Both sides of the cursor are checked, and each catches a case the other
 * cannot:
 *
 *   - **Before the cursor** must be blank. Typed text pushes the cursor to its
 *     right, so anything non-blank there is real input.
 *   - **After the cursor** must be blank or placeholder-styled. Without this, an
 *     operator who typed and then pressed Home would sit at the first input
 *     column with their text intact to the right, and the cursor check alone
 *     would read the pane as empty and paste over it.
 *
 * @param {{x: number, line: string}} cursor - Cursor column and its raw line.
 * @param {{promptGlyph: string, placeholderSgr: Array<number|string>}} profile - The
 *   engine's detection profile.
 * @returns {boolean|null} `true` if the composer is empty, `false` if it holds
 *   typed input, `null` if the cursor is not on a prompt line at all — a
 *   dialog, a menu, or a scrolled pane, where the caller must not infer rest.
 */
function _composerEmpty(cursor, profile) {
  if (!cursor || !profile || !profile.promptGlyph) return null;
  const cells = _cells(cursor.line);
  const glyph = cells.findIndex((c) => c.ch === profile.promptGlyph);
  // No prompt glyph on the cursor's line: not the composer. Undecidable here,
  // never "empty" — guessing rest is the failure this module exists to avoid.
  if (glyph === -1) return null;
  if (!Number.isInteger(cursor.x) || cursor.x <= glyph) return null;
  // Anything typed sits between the glyph and the cursor — but the prompt
  // draws its OWN separator there, so the scan must start after it or every
  // at-rest pane reads as holding input. An engine that declares `promptPad`
  // has been measured: Claude Code renders the empty composer as the glyph
  // plus one NBSP, with the cursor at the first input column. Past that
  // separator every cell is the operator's, whitespace included — a typed
  // space is input, and treating it as blank let a nudge paste over a
  // half-typed line (#1109).
  // Exactly ONE cell after the glyph is the separator, and either character
  // is accepted as one: the measured NBSP, or an ordinary space, in case a
  // build renders it differently. Accepting one cell rather than a run is
  // what keeps the hole closed — a typed space lands at the first input
  // column, past the separator, and is still read as input.
  const pad = profile.promptPad;
  const sep = cells[glyph + 1] && cells[glyph + 1].ch;
  // A decorative separator needs no special case here: an engine that animates
  // decoration can OVERWRITE its own pad (measured live on codex as
  // `›⠁Ask Codex to do anything`), but the scan below skips decorative cells
  // wherever they land, so the only effect of accepting one here would be to
  // shift `contentStart` past a cell that is skipped anyway. Adding that
  // condition left no mutation visible, which is the tell that it was dead.
  const padded = pad && (sep === pad || sep === ' ');
  const contentStart = padded ? glyph + 2 : glyph + 1;
  for (let i = contentStart; i < cursor.x && i < cells.length; i++) {
    // The engine drew it, not the operator, so it is not input. Scoped to
    // engines that declare the range, so nothing changes for the rest.
    if (_isDecorative(cells[i].ch, profile)) continue;
    // Engines with no measured `promptPad` keep the older, laxer reading: a
    // blank cell may be padding this module has never seen rendered, and
    // inventing a separator for an unmeasured engine would be a guess.
    if (pad || !_BLANK_RE.test(cells[i].ch)) return false;
  }
  // Anything to the right must be the suggestion (faint), padding, or a box's
  // own right-hand border (Grok frames its composer row on both sides, #3373).
  for (let i = cursor.x; i < cells.length; i++) {
    // A decorative cell counts as blank: the engine drew it, not the operator,
    // so treating it as typed input refuses to wake a session that is at rest
    // (#1344 — codex's shimmer lands between glyph and cursor about a third of
    // the time).
    if (_isDecorative(cells[i].ch, profile) || _isTrailingVBorder(cells, i)) continue;
    if (!_isPlaceholder(cells[i], profile.placeholderSgr) && !_BLANK_RE.test(cells[i].ch)) return false;
  }
  return true;
}

/**
 * One device-attributes reply, as a terminal writes it back to the program
 * that asked: `ESC [ ? 62 ; 22 c` (primary) or `ESC [ > 0 ; 276 ; 0 c`
 * (secondary). A reply that lands in a composer instead of being consumed
 * shows with its ESC dropped, and often its `[` and marker too, so the bare
 * form is accepted as well; it must carry a `;`, so a typed `3c` is never one.
 */
const _DA_REPLY = String.raw`(?:\x1b?\[[?>=]?\d+(?:;\d+)*c|[?>=]?\d+(?:;\d+)+c)`;
const _DA_REPLY_ONLY_RE = new RegExp(`^(?:${_DA_REPLY})+$`);

/**
 * Is this text nothing but terminal device-attributes replies?
 *
 * A terminal answers a device-attributes query by typing the reply into the
 * program's input. When the program has stopped reading for it, the reply
 * lands in the composer as text nobody typed (`0;276;0c`), and the wake gate
 * would hold the session as `composer-has-input` until someone cleared it by
 * hand. Only text made entirely of such replies qualifies: anything else
 * beside one, however little, is the operator's and is still refused.
 *
 * @param {string} text - Composer text.
 * @returns {boolean}
 */
function isTerminalReplyResidue(text) {
  if (typeof text !== 'string') return false;
  const flat = text.replace(/[\s ]+/g, '');
  return flat.length > 0 && _DA_REPLY_ONLY_RE.test(flat);
}

/**
 * Does the cursor's composer row hold only terminal reply residue?
 *
 * Read the way `_composerEmpty` reads the same row, by the same glyph,
 * separator and decorative rules, so the two cannot disagree about where
 * input starts: the text between the separator and the cursor must be residue
 * (`isTerminalReplyResidue`), and everything after the cursor blank or the
 * engine's own suggestion. One row only: a reply is short, and a composer
 * holding more than one row of it is not something this has been asked to
 * recognise.
 *
 * @param {{x: number, line: string}|null} cursor - Cursor column and its raw line.
 * @param {{promptGlyph: string, placeholderSgr: Array<number|string>}} profile - Engine wake profile.
 * @returns {boolean}
 */
function _composerHoldsOnlyTerminalReply(cursor, profile) {
  if (!cursor || !profile || !profile.promptGlyph) return false;
  const cells = _cells(cursor.line);
  const glyph = cells.findIndex((c) => c.ch === profile.promptGlyph);
  if (glyph === -1 || !Number.isInteger(cursor.x) || cursor.x <= glyph) return false;
  const sep = cells[glyph + 1] && cells[glyph + 1].ch;
  const contentStart = profile.promptPad && (sep === profile.promptPad || sep === ' ') ? glyph + 2 : glyph + 1;
  let typed = '';
  for (let i = contentStart; i < cursor.x && i < cells.length; i++) {
    if (!_isDecorative(cells[i].ch, profile)) typed += cells[i].ch;
  }
  for (let i = cursor.x; i < cells.length; i++) {
    if (_isDecorative(cells[i].ch, profile) || _isTrailingVBorder(cells, i)) continue;
    if (!_isPlaceholder(cells[i], profile.placeholderSgr) && !_BLANK_RE.test(cells[i].ch)) return false;
  }
  return isTerminalReplyResidue(typed);
}

/**
 * Locate the composer region in a capture, and say whether it was found at all.
 *
 * Returns the composer's text only. The transcript above it is deliberately NOT
 * returned — nothing reads it, and the checks that once did are gone.
 *
 * Two readers need the same boundary: the wrap's delivery receipt, which looks
 * for its own unsubmitted paste there, and the prompt clear before an
 * injection (`tmux._clearPromptLine`), which records the operator's draft from
 * it before `C-u` destroys it (#1507). One definition, so the two cannot
 * disagree about where the box is.
 *
 * The composer is where an unsubmitted paste renders, which is what makes it
 * the evidence: finding THIS SEND'S nonce there means the text was pasted and
 * never submitted. Getting the boundary wrong is how a reader of the pane
 * mistakes the box for the transcript, and four earlier attempts at it were
 * wrong — each is recorded because the current rule
 * has to survive all of them:
 *
 * 1. **By row index** (`lines[cursor.y]`) — `capturePane` issues `-S -N` off the
 *    alternate screen, so row 0 is N rows ABOVE the pane top while `cursor_y` is
 *    pane-relative. No shared origin.
 * 2. **By matching the cursor's ONE row** — a wrap prompt renders across many
 *    composer rows, and the nonce is not last in it (`_completionInstruction`
 *    puts ~110 characters after it), so the nonce lands on a non-cursor composer
 *    row and survives a one-row filter.
 * 3. **By region, but FALLING BACK to one row when no glyph row was found.**
 *    That is this function's own previous version. The tail is bounded
 *    (`RECEIPT_TAIL_LINES`), and a composer taller than the visible pane scrolls
 *    internally, so for a multi-thousand-character prompt the glyph row is
 *    routinely absent — and the fallback silently restored defect 2.
 * 4. **By the nearest glyph-led row, even inside a box.** Wrapped text can
 *    start a continuation row with the glyph, and Antigravity's glyph `>` is in
 *    the switchboard's own nudge. That row was taken as the first, the head of
 *    the text was cut off, and the nudge was not recognised (#2358). With a box
 *    in view (a border above the cursor and one below it) the first row is now
 *    the glyph-led row directly under its upper border; only with no box in
 *    view does the nearest glyph-led row decide.
 *
 * So a boundary that cannot be found is reported as NOT FOUND. Both halves then
 * mean nothing and the caller must not read either: no echo may be trusted, and
 * no composer claim may be made. Returning an empty string for that case is what
 * let the previous version conflate "the composer starts at row 0" with "I could
 * not find it".
 *
 * @param {Array<string>} lines - Captured pane lines.
 * @param {{line: string}|null} cursor - `cursorInfo` result.
 * @param {object} profile - Engine wake profile, for `promptGlyph`.
 * @returns {{located: boolean, composer: string, rows?: string[], cursorIndex?: number}}
 *   `rows` is the composer region as captured, and `cursorIndex` the cursor's row
 *   within it; both are present only when located. The transcript half is NOT
 *   returned: nothing reads it since the accept inference was removed, and an
 *   unread field is an invitation to rebuild the inference this module's
 *   history argues against.
 */
function locateComposer(lines, cursor, profile) {
  const NOT_LOCATED = { located: false, composer: '' };
  const rows = lines || [];
  if (!cursor || typeof cursor.line !== 'string' || !profile || !profile.promptGlyph) return NOT_LOCATED;
  const composerLine = _strip(cursor.line).trim();
  if (!composerLine) return NOT_LOCATED;

  // The cursor's row, located by CONTENT because the index cannot be trusted.
  // Last match wins: the composer is at the bottom, so a coincidental earlier
  // match in scrollback must not take the boundary with it.
  let cursorRow = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (_strip(String(rows[i])).trim() === composerLine) { cursorRow = i; break; }
  }
  if (cursorRow === -1) return NOT_LOCATED;

  // `trimStart().startsWith(glyph)` rather than `includes`, matching
  // `medusa-wake._paneDigest`: a glyph appearing mid-line is transcript text
  // that happens to contain the character, not a prompt.
  const glyphLed = (i) => _glyphLeads(_strip(String(rows[i])), profile.promptGlyph);
  // A box in view anchors the first row: the glyph-led row directly under the
  // nearest border above the cursor. The nearest glyph-led row is not enough
  // inside a box, because wrapped text can start a continuation row with the
  // glyph (Antigravity's is `>`, which the switchboard's own nudge contains),
  // and anchoring there cuts the composer's head off. Every reader of this
  // boundary then misses the whole text: the wake gate and the prompt clear's
  // residue check alike (#2358).
  // A box has a border below the cursor too. Without that check, a rule row in
  // the transcript of an engine that draws no box (Codex) would make the
  // message drawn under it the composer's head.
  const isBorder = (i) => _isDivider(_strip(String(rows[i])));
  let border = -1;
  for (let i = cursorRow; i >= 0; i--) {
    if (isBorder(i)) { border = i; break; }
  }
  let lowerBorder = false;
  for (let i = cursorRow + 1; !lowerBorder && i < rows.length; i++) lowerBorder = isBorder(i);
  let start = border !== -1 && border < cursorRow && lowerBorder && glyphLed(border + 1) ? border + 1 : -1;
  // With no box in view (an engine that draws none, or a border out of the
  // read), the first row is the nearest glyph-led row at or above the cursor.
  for (let i = cursorRow; start === -1 && i >= 0; i--) {
    if (glyphLed(i)) start = i;
  }
  // NO FALLBACK. An absent glyph row means the composer's head scrolled out of
  // the bounded tail, and guessing the boundary is how defect 2 came back.
  if (start === -1) return NOT_LOCATED;

  // `rows` and `cursorIndex` let a reader stop at the cursor: the rows below it
  // are the engine's own chrome (dividers, the status footer), never input.
  const region = rows.slice(start);
  return { located: true, composer: region.join('\n'), rows: region, cursorIndex: cursorRow - start };
}

/**
 * What the operator has typed into the composer, read from a captured pane.
 *
 * The draft half of the composer reading that `_composerEmpty` does for the wake
 * gate, built from the same rules so the two cannot disagree: the engine's own
 * glyph and separator, its decorative cells, and the composer region
 * `locateComposer` finds. Its reader is the prompt clear before an injection
 * (`tmux._clearPromptLine`), which must record a draft it is about to destroy
 * (#1507) and must never record something else as one.
 *
 * - The cursor on the glyph row, with input: the draft.
 * - The cursor on a row WITHOUT the glyph: where it rests after a draft wraps
 *   onto more rows, and also in a dialog, a menu or a scrolled pane. Only a
 *   composer box tells those apart — the glyph row directly under a border and
 *   no border between it and the cursor — so without one this answers "not
 *   located", never a guess.
 * - The draft runs from the glyph row to the composer's lower border. With no
 *   lower border in view it stops at the cursor's row and says it may be
 *   incomplete (`complete: false`), because below the cursor is where an
 *   unboxed engine draws its footer.
 *
 * @param {string[]} lines - Captured pane rows.
 * @param {{x: number, line: string}|null} cursor - `tmux.cursorInfo` result.
 * @param {object|null} profile - The engine's wake profile.
 * @returns {{state: 'empty'|'draft'|'not-located', text: string, reason: (string|null),
 *   draftPresent: (boolean|null), rows: number, complete: boolean}}
 */
function readComposerDraft(lines, cursor, profile) {
  const notLocated = (reason, draftPresent = null) => ({ state: 'not-located', text: '', reason, draftPresent, rows: 0, complete: false });
  if (!profile || !profile.promptGlyph) return notLocated('no composer profile');
  if (!cursor) return notLocated('the cursor position was unavailable');
  const empty = _composerEmpty(cursor, profile);
  if (empty === true) return { state: 'empty', text: '', reason: null, draftPresent: false, rows: 0, complete: true };

  const rows = (lines || []).map((r) => _strip(String(r)));
  const located = locateComposer(rows, cursor, profile);
  if (empty === false && !located.located) {
    return notLocated('the composer holds input, but its first row is not in the captured tail', true);
  }
  if (empty === null) {
    const start = located.located ? rows.length - located.rows.length : -1;
    const boxed = start >= 1 && _isDivider(rows[start - 1])
      && !located.rows.slice(1, located.cursorIndex + 1).some(_isDivider);
    if (!boxed) {
      return notLocated('the cursor is not on a composer row this engine\'s profile can identify (a dialog, a menu, a scrolled pane, or a wrapped draft with no composer border)');
    }
  }
  return _draftFromRegion(located, profile);
}

/**
 * The operator's text from a located composer region.
 *
 * @param {{rows: string[], cursorIndex: number}} located - From `locateComposer`, stripped rows.
 * @param {object} profile - The engine's wake profile.
 * @returns {{state: 'draft', text: string, reason: null, draftPresent: true, rows: number, complete: boolean}}
 */
function _draftFromRegion(located, profile) {
  const border = located.rows.findIndex((r, i) => i > 0 && _isDivider(r));
  const complete = border !== -1;
  const region = located.rows.slice(0, complete ? border : located.cursorIndex + 1);
  // Mapped into cell-shape once per row so the trailing-border rule
  // (`_isTrailingVBorder`) can be the exact same one `_composerEmpty` uses,
  // rather than a second, string-specific copy of it (#3373).
  const cells = (row) => {
    const rowCells = [...row].map((ch) => ({ ch }));
    return rowCells.filter((c, i) => !_isDecorative(c.ch, profile) && !_isTrailingVBorder(rowCells, i)).map((c) => c.ch).join('');
  };
  const first = cells(region[0]);
  const glyphAt = first.indexOf(profile.promptGlyph);
  let body = first.slice(glyphAt + profile.promptGlyph.length);
  // The separator rule `_composerEmpty` applies: an engine with a measured pad
  // draws exactly one separator cell (its pad, or a plain space); an engine
  // with none measured keeps the laxer reading, where leading blanks may be
  // padding this module has never seen rendered.
  let column = glyphAt + profile.promptGlyph.length;
  if (profile.promptPad) {
    if (body[0] === profile.promptPad || body[0] === ' ') { body = body.slice(1); column += 1; }
  } else {
    const blanks = body.length - body.replace(/^[\s\u00a0]+/, '').length;
    body = body.slice(blanks);
    column += blanks;
  }
  // A wrapped row is indented to the first row's text column; that indent is
  // layout, not something the operator typed.
  const unindent = (row) => row.slice(Math.min(column, row.length - row.replace(/^[\s\u00a0]+/, '').length));
  const text = [body, ...region.slice(1).map((r) => unindent(cells(r)))]
    .map((r) => r.replace(/[\s\u00a0]+$/, '')).join('\n').trim();
  return { state: 'draft', text, reason: null, draftPresent: true, rows: region.length, complete };
}

/**
 * The full at-rest judgement for a pane: markers, movement, and a streak.
 *
 * `_assessPane` alone is NOT this decision — it is one third of it, and using
 * it by itself is the mistake #1114 measured and rejected. For Claude the
 * busy marker does not render on an ordinary turn and the bare prompt is drawn
 * throughout, so the marker gates call a mid-stream pane `at-prompt`
 * (`test/medusa-wake.test.js` asserts exactly that as a precondition). What
 * separates working from resting is the transcript MOVING, plus a streak so a
 * single quiet sample cannot decide.
 *
 * Pure and state-passing: the caller owns `prevDigest` and `idleTicks` and
 * feeds back what this returns. That is what lets two different consumers —
 * the Medusa wake monitor and the session status the chime reads — share one
 * gate instead of growing two that drift.
 *
 * **What it does not do.** A tool call that prints nothing looks, to any pane
 * reader, exactly like a session waiting at its prompt. This composition is
 * strictly more conservative than a staleness timer (it additionally requires
 * the pane to LOOK at rest and to hold still across ticks) but it cannot see
 * work that produces no output.
 *
 * @param {object} opts
 * @param {string[]} opts.lines - Captured pane lines.
 * @param {object} opts.profile - Engine wake profile.
 * @param {object|null} [opts.cursor] - `cursorInfo` result, or null when unavailable.
 * @param {string} [opts.prevDigest] - Digest from the previous tick; undefined on the first.
 * @param {number} [opts.idleTicks] - Consecutive idle ticks so far.
 * @param {number} [opts.ticksRequired] - Streak needed; defaults to IDLE_TICKS_REQUIRED.
 * @param {boolean} [opts.mustBeTypeable=true] - Require the pane be safe to type into
 *   (an injector must; a notifier must not, or it goes silent on a permission
 *   dialog and on a composer holding the operator's half-typed text).
 * @param {boolean} [opts.engineIdle=false] - The engine's own protocol says its
 *   thread is idle; see `_assessActivity` for the one gate that lifts.
 * @param {string} [opts.engineVersion] - The engine version its channel
 *   proved, when the channel named one; see `_footerOpening` for the one
 *   refusal it adds.
 * @param {number} [opts.engineIdleForMs] - How long the engine's own
 *   protocol has read this session idle (#3621); see `_paneTurnInFlight`'s
 *   `TURN_IN_FLIGHT_STALE_AFTER_MS` escape.
 * @returns {{idle: boolean, reason: string, digest: string, idleTicks: number}}
 */
function assessSessionIdle(opts) {
  const o = opts || {};
  const lines = o.lines || [];
  const profile = o.profile;
  const required = typeof o.ticksRequired === 'number' ? o.ticksRequired : IDLE_TICKS_REQUIRED;
  const digest = _paneDigest(lines, profile);
  const moved = o.prevDigest !== undefined && o.prevDigest !== digest;

  // `mustBeTypeable` picks the question. The wake monitor TYPES into the pane,
  // so it needs paste safety and must refuse a dialog or a filled composer.
  // A notifier only reports, and those two states are the ones it most needs
  // to fire on: a session blocked on a permission prompt is exactly what the
  // operator is waiting to hear about.
  const typeable = o.mustBeTypeable !== false;
  const verdict = typeable
    ? _assessPane(lines, profile, o.cursor === undefined ? null : o.cursor, o.engineIdle === true, typeof o.engineVersion === 'string' ? o.engineVersion : null, Number.isFinite(o.engineIdleForMs) ? o.engineIdleForMs : null)
    : (() => {
      const a = _assessActivity(_strip(lines.join('\n')).split('\n'), profile, o.engineIdle === true);
      return { idle: !a.working, reason: a.working ? a.reason : 'at-rest' };
    })();
  if (!verdict.idle) {
    return { idle: false, reason: verdict.reason, digest, idleTicks: 0 };
  }
  // Sits BELOW the marker gates so their reasons stay reportable, and above the
  // streak so a pane that is still writing can never accumulate one.
  if (moved) {
    return { idle: false, reason: 'pane-writing', digest, idleTicks: 0 };
  }
  const idleTicks = (o.idleTicks || 0) + 1;
  return { idle: idleTicks >= required, reason: verdict.reason, digest, idleTicks };
}

/**
 * How many of the READ's own trailing rows hold a profile's measured
 * busy/idle status chrome, used ONLY as the last-resort fallback by {@link
 * _statusChromeFor} (#3247 R4) — a FIXED row count is a knife-edge against a
 * short fixture: a 1-line reply sitting immediately above a 3-to-5-row
 * pane (`IDLE_PANE`, `AG_IDLE_PANE`, `AG_DIALOG_PANE`) still falls INSIDE
 * an 8-row tail, so a quoted marker in that one line still false-triggers
 * — on `AG_DIALOG_PANE`, a quoted `"? for shortcuts"` one line above it
 * made `_assessPane` read a live permission dialog as `at-prompt`. Kept
 * only for a bare synthetic fragment with neither a divider nor a prompt
 * glyph anywhere in it, where there is nothing structural left to anchor
 * on at all.
 */
const STATUS_CHROME_TAIL_ROWS = 8;

/**
 * The rows of the bottom status/composer chrome — the last
 * {@link STATUS_CHROME_TAIL_ROWS} rows of the read, clamped to the read's
 * own length when it is shorter.
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @returns {string[]}
 */
function _statusChromeRows(rows) {
  return rows.slice(Math.max(0, rows.length - STATUS_CHROME_TAIL_ROWS));
}

/** Codex's own full busy-status-row shape (#3247 R6) — matches the WHOLE row, not merely its start, so a multi-word transcript sentence that happens to begin "Working (" or contain "esc to interrupt" mid-sentence is excluded. The bullet is optional per Codex's own `busyDefaultLayout` evidence (pane width can clip it). */
const CODEX_BUSY_ROW_RE = /^\s*(?:•\s+)?Working\s*\([^)]*esc to interrupt\)\s*$/;

/** Aider's own full busy-status-row shape (#3247 R6) — "Waiting for " followed by exactly one non-whitespace model-id token and nothing else, so a multi-word transcript sentence that happens to START with the literal busyMarker ("Waiting for model is ordinary transcript prose.") is excluded: a real model id never contains whitespace, but ordinary prose almost always does right after the first word. */
const AIDER_BUSY_ROW_RE = /^\s*Waiting for \S+\s*$/;

/** Claude's own live-turn spinner row (#3247 R7), drawn ABOVE the composer/divider rather than in the status footer below it — e.g. `"✻ Churning… (12s · esc to interrupt)"`, caught missing by test/medusa-wake-stranded-nudge.test.js's own pre-existing coverage. */
const CLAUDE_SPINNER_ROW_RE = /^\s*[✻✳✶✢✽·•]\s+.*\(\d+s\s*[·•]\s*esc to interrupt\)\s*$/;

/**
 * Does `row` have the measured shape of an UNBORDERED engine's own busy
 * status row (#3247 R5, tightened to the FULL row shape in R6) — Codex's
 * `"• Working (<elapsed>s • esc to interrupt)"` or Aider's `"Waiting for
 * <model>"`, both drawn immediately above their composer/prompt row —
 * rather than arbitrary transcript prose that happens to mention either
 * phrase mid-sentence OR start with it (`'The phrase "esc to interrupt" is
 * only documentation.'`, `'esc to interrupt is only documentation.'`,
 * `'Waiting for model is ordinary transcript prose.'`)? R5's own
 * `startsWith(profile.busyMarker)` check for Aider matched that LAST case
 * too, since "Waiting for model is..." genuinely starts with "Waiting for
 * " — a full-row match is what a `startsWith` prefix check cannot give.
 * `_statusChromeFor`'s unbordered branch asks this of the ONE row it would
 * otherwise add to `busyRows` unconditionally.
 *
 * Also accepts `row` trimmed being EXACTLY `profile.busyMarker` trimmed, a
 * bare reading distinct from both prose and the full dressed row —
 * `test/wrap-delivery-receipt.test.js` (an external caller, outside this
 * car's own file scope) constructs exactly this minimal shape to test ITS
 * OWN ambiguous-verdict branch, and R5's own generic prefix check happened
 * to satisfy it by accident; a bare, undressed marker with nothing else on
 * the row is still structurally distinct from the prose shape this R6 fix
 * targets (prose always carries MORE text around the phrase), so admitting
 * it does not reopen the gap.
 * @param {string} row
 * @param {{busyMarker?: string}} [profile]
 * @returns {boolean}
 */
function _isUnborderedBusyStatusRow(row, profile) {
  if (profile && typeof profile.busyMarker === 'string' && row.trim() === profile.busyMarker.trim()) return true;
  return CODEX_BUSY_ROW_RE.test(row) || AIDER_BUSY_ROW_RE.test(row);
}

/**
 * The structural bottom status/composer chrome busyMarker/idleMarker are
 * checked against (#3247 R4) — a STRUCTURAL boundary, not a row count, so
 * it holds regardless of how short the transcript above the real chrome
 * happens to be:
 *
 * 1. **Divider-bordered engines** (Claude, Antigravity — whenever any row
 *    is a divider, {@link _isDivider}): both draw a horizontal divider
 *    immediately above their status footer row. `idleRows` is strictly
 *    every row BELOW the LAST divider — the composer box and everything
 *    above it, transcript included, is never in scope for the IDLE
 *    marker (this is where Antigravity's `AG_DIALOG_PANE` "? for
 *    shortcuts" isolation lives). `busyRows` is the SAME below-divider
 *    rows PLUS any row ABOVE the divider matching
 *    {@link CLAUDE_SPINNER_ROW_RE} (#3247 R7) — Claude draws its own live
 *    turn spinner (`"✻ Churning… (12s · esc to interrupt)"`) ABOVE the
 *    composer/divider, not in the status footer below it, so scoping
 *    `busyRows` to belowDivider alone missed it entirely (caught by a
 *    sibling test file's own pre-existing coverage,
 *    `test/medusa-wake-stranded-nudge.test.js`, not by anything in this
 *    car's own two files).
 * 2. **Unbordered engines** (Codex, Aider — no divider anywhere): anchored
 *    on the LAST row starting with `profile.promptGlyph`. `idleRows` is
 *    the WHOLE read, UNSCOPED (#3247 R7) — unlike the divider-bordered
 *    case, these engines have no reliable composer anchor to scope the
 *    IDLE marker against at all (Codex's composer draws identically
 *    whether idle or mid-turn), and a sibling test file's own precondition
 *    (`test/medusa-wake-engine-activity.test.js`, "ledger 5030") explicitly
 *    asserts that `_assessPane` ALONE still reads a Codex pane that quotes
 *    its idle marker in prose as idle — that is precisely the FALSE idle a
 *    SEPARATE mechanism (the engine-channel `engine-channel-absent` hold)
 *    exists to catch, not this gate. `busyRows` is `idleRows` (all rows),
 *    plus the one nearest non-blank row ABOVE the glyph row — IF that row
 *    itself has the measured shape of an actual busy status row ({@link
 *    _isUnborderedBusyStatusRow}), never unconditionally: an idle pane
 *    whose transcript's own last line happens to mention `"esc to
 *    interrupt"`/`"Waiting for model"` mid-sentence is not a busy status
 *    row (#3247 R5/R6), only Codex's own `"• Working (0s • esc to
 *    interrupt)"` or Aider's own `"Waiting for <model>"` are, both sitting
 *    immediately above their composer/prompt rather than below it (with
 *    Codex's own padding blank rows possibly in between, which is why
 *    this looks at the nearest NON-BLANK row, not literally the row
 *    before).
 * 3. **Neither found** (a bare synthetic fragment with no divider and no
 *    glyph row at all): falls back to {@link _statusChromeRows}'s fixed
 *    trailing window — there is nothing structural left to anchor on.
 *
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @param {object} profile - Engine wake profile, for `promptGlyph`.
 * @returns {{busyRows: string[], idleRows: string[]}}
 */
function _statusChromeFor(rows, profile) {
  let lastDivider = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (_isDivider(rows[i])) { lastDivider = i; break; }
  }
  if (lastDivider !== -1) {
    const belowDivider = rows.slice(lastDivider + 1);
    const spinnerAbove = rows.slice(0, lastDivider).filter((r) => CLAUDE_SPINNER_ROW_RE.test(r));
    return { busyRows: [...spinnerAbove, ...belowDivider], idleRows: belowDivider };
  }
  let lastGlyph = -1;
  if (profile && profile.promptGlyph) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (_glyphLeads(rows[i], profile.promptGlyph)) { lastGlyph = i; break; }
    }
  }
  if (lastGlyph !== -1) {
    // idleRows is deliberately the WHOLE read, unscoped (#3247 R7) — see
    // this function's own doc comment above. busyRows stays scoped to
    // rows.slice(lastGlyph + 1) (R5/R6's own narrow band) plus the one
    // conditional row above the glyph: it must NOT be derived from the
    // now-unscoped idleRows, or it would re-admit the exact leading-prose
    // false positives R5/R6 exist to exclude.
    const idleRows = rows;
    const belowGlyph = rows.slice(lastGlyph + 1);
    let lastNonEmptyAbove = -1;
    for (let i = lastGlyph - 1; i >= 0; i--) {
      if (rows[i].trim() !== '') { lastNonEmptyAbove = i; break; }
    }
    const busyRows = lastNonEmptyAbove !== -1 && _isUnborderedBusyStatusRow(rows[lastNonEmptyAbove], profile)
      ? [rows[lastNonEmptyAbove], ...belowGlyph]
      : belowGlyph;
    return { busyRows, idleRows };
  }
  const fallback = _statusChromeRows(rows);
  return { busyRows: fallback, idleRows: fallback };
}

/**
 * Is a turn in flight in this pane?
 *
 * The activity half of the old combined check: the engine's busy marker, a
 * running subagent fleet (#783 — the agent block is the signal, not the
 * status-line hint), and, where a profile declares one, an at-rest marker
 * whose ABSENCE means the engine is doing something.
 *
 * Deliberately says nothing about whether the pane is safe to type into. A
 * notifier wants exactly this question; an injector wants `_assessPane`, which
 * adds the composer and bare-prompt checks on top.
 *
 * An engine whose own protocol has said its thread is idle (`engineIdle`) is
 * excused the at-rest marker, and only that. The marker is a rendering the
 * operator's status-line layout can omit, which held Codex mail for hours
 * (#1628); the protocol answer is the thing the marker was standing in for.
 * The busy marker and the fleet block still refuse: a pane that SHOWS work
 * outranks a protocol that says there is none.
 *
 * `busyMarker`/`idleMarker` are each checked only within the structural
 * bottom status/composer chrome `_statusChromeFor` finds (#3247 R4) — the
 * region a profile's own measured evidence actually shows these markers
 * living in (below the last divider for Claude/Antigravity; around the
 * composer/prompt row for Codex/Aider), never arbitrary conversation
 * TRANSCRIPT lines above it, however short that transcript is. Before
 * this, a reply or Medusa switchboard notice merely QUOTING `"esc to
 * interrupt"`/`"esc to cancel"`/`"? for shortcuts"` in its own prose —
 * this project's own wake instructions, pasted back by an engine
 * summarizing what it read, are exactly such a case — locked an otherwise
 * at-rest pane into `turn-in-flight` forever (or, worse, read a LIVE
 * permission dialog as `at-prompt` when the quote happened to name the
 * idle marker), since nothing ever removes a transcript line once it has
 * scrolled into the read. The fleet check stays UNscoped: an
 * agent-dispatch block is itself transcript content, legitimately
 * detected wherever it sits, not a status-chrome phenomenon.
 *
 * Accepts either the rows array `_assessPane` already has split, or a
 * single ANSI-stripped string — `lib/wrap-delivery-receipt.js` and
 * `test/activity-observer.test.js` are existing external callers of this
 * EXPORTED function that pass the joined string, predating #3247's own
 * two internal callers switching to rows; normalized here so both keep
 * working unchanged rather than requiring every caller to split first.
 *
 * @param {string[]|string} rowsOrText - The pane's ANSI-stripped rows, or
 *   the same text already joined with `\n`.
 * @param {object} profile - Engine wake profile.
 * @param {boolean} [engineIdle=false] - The engine's protocol reports its thread idle.
 * @returns {{working: boolean, reason: string|null}} `reason` names the gate that fired.
 */
function _assessActivity(rowsOrText, profile, engineIdle = false) {
  const rows = Array.isArray(rowsOrText) ? rowsOrText : String(rowsOrText == null ? '' : rowsOrText).split('\n');
  const text = rows.join('\n');
  const { busyRows, idleRows } = _statusChromeFor(rows, profile);
  if (busyRows.join('\n').includes(profile.busyMarker)) return { working: true, reason: 'turn-in-flight' };
  // A running subagent fleet makes the pane unsafe to type into, so this gate
  // sits above the prompt checks rather than beside them (#783) — see
  // `_FLEET_RE` for why the agent block is the signal and the status-line
  // `← N agents` hint is not.
  if (_FLEET_RE.test(text)) return { working: true, reason: 'agents-running' };
  if (profile.idleMarker && !engineIdle && !idleRows.join('\n').includes(profile.idleMarker)) {
    return { working: true, reason: 'not-at-rest' };
  }
  return { working: false, reason: null };
}

/**
 * Structural facts about why a `not-at-rest` skip fired, for the diagnostic
 * log at the skip site (#3536 item 2) — never the pane's own text, which
 * this module otherwise avoids logging (switchboard message content,
 * operator drafts). Every field here is a count, a boolean, or an engine
 * id: enough to tell "the chrome region had rows but none matched the
 * measured idleMarker" apart from "the chrome region came up structurally
 * empty" (a capture/geometry anomaly) without exposing anything typed in
 * the pane.
 *
 * Deliberately independent of `_assessActivity`'s own return shape rather
 * than threaded through it/`_assessPane`/`assessSessionIdle`: those three
 * are pinned byte-for-byte by a large pre-existing test surface across
 * several files, and widening their return value for every caller — most
 * of which never skip on `not-at-rest` at all — would touch dozens of
 * assertions for a diagnostic only the skip site itself needs. Recomputing
 * `_statusChromeFor` here is cheap (the same string ops `_assessActivity`
 * already did on this read) and the two are called with identical inputs,
 * so staying in sync is a single shared helper's problem, not two.
 * @param {string[]} lines - Captured pane lines (ANSI-stripped already, or not — `_strip` handles either).
 * @param {object} profile - Engine wake profile.
 * @param {boolean} engineIdle - Whether the engine's own protocol reports idle.
 * @returns {{idleMarkerDeclared: boolean, idleRowCount: number, busyRowCount: number, idleRegionBlank: boolean, engineIdle: boolean}}
 */
function _notAtRestDiagnostic(lines, profile, engineIdle) {
  const rows = _strip((lines || []).join('\n')).split('\n');
  const { busyRows, idleRows } = _statusChromeFor(rows, profile);
  return {
    idleMarkerDeclared: typeof profile.idleMarker === 'string' && profile.idleMarker.length > 0,
    idleRowCount: idleRows.length,
    busyRowCount: busyRows.length,
    idleRegionBlank: idleRows.length === 0 || idleRows.every((r) => r.trim() === ''),
    engineIdle
  };
}

/**
 * Is a row that starts with the prompt glyph drawn below the last bare prompt
 * row of this read?
 *
 * A bare prompt row is evidence of a usable composer only while it is the
 * composer the engine is showing NOW. An engine that draws on the terminal's
 * main screen leaves the composer it opened with in the history above
 * whatever it draws next, and a read reaches that history. Codex 0.156.1's
 * folder-trust and update dialogs are drawn that way: a selector row
 * (`› 1. Trust and continue`) below a composer row that is no longer live.
 *
 * Anchored on the LAST bare row, because rows that start with the glyph are
 * ordinary above a live composer: Codex draws every submitted message as one.
 * Nothing an engine has been seen to draw below its live, empty composer
 * starts with the glyph; what it draws there is its status line.
 *
 * It names no dialog. A row that starts with the glyph below the last bare
 * prompt is refused whatever it is, which includes a composer holding typed
 * text below a stale bare row: that pane is not safe to type into either.
 *
 * A composer holding text draws no bare row, so with no older bare row in the
 * read this has nothing to anchor on. For the switchboard's own stranded
 * nudge, `_glyphRowBelowComposer` asks the same question below that composer.
 *
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @param {{promptRe: RegExp, promptGlyph: string}} profile - Engine wake profile.
 * @param {{start: number, end: number}|null} [excused] - Rows that are the
 *   switchboard's own stranded nudge (`_ownNudgeRegion`), which are not asked;
 *   rows below them still are.
 * @returns {boolean}
 */
function _glyphRowBelowPrompt(rows, profile, excused = null) {
  let bare = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (profile.promptRe.test(rows[i])) { bare = i; break; }
  }
  if (bare === -1) return false;
  for (let i = bare + 1; i < rows.length; i++) {
    if (excused && i >= excused.start && i < excused.end) continue;
    if (_glyphLeads(rows[i], profile.promptGlyph)) return true;
  }
  return false;
}

/**
 * Is a row that starts with the prompt glyph drawn below the composer holding
 * the switchboard's own stranded nudge?
 *
 * The nudge is excused only as the composer the engine is showing now, and
 * nothing an engine has been seen to draw below its live composer starts with
 * the glyph: a dialog's selector does. Unlike `_glyphRowBelowPrompt` this
 * needs no bare prompt row, so it still answers when the composer holds the
 * nudge and no older bare row is in the read. Rows above the composer are the
 * transcript and are not asked.
 *
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @param {{promptGlyph: string}} profile - Engine wake profile.
 * @param {{start: number, end: number}} region - The nudge's rows (`_ownNudgeRegion`).
 * @returns {boolean}
 */
function _glyphRowBelowComposer(rows, profile, region) {
  return rows.slice(region.end).some((row) => _glyphLeads(row, profile.promptGlyph));
}

/**
 * The rows of a composer that holds the switchboard's own stranded nudge and
 * nothing else, or null.
 *
 * Only a composer seen to its lower border qualifies: without the border,
 * operator text after the nudge could sit below the read. An engine whose
 * composer draws no border therefore never qualifies, which is the existing
 * limit of the stranded-nudge recovery and not a new one.
 *
 * The rows are returned, not a yes, because one reader excuses exactly them
 * and no other row: a wrapped nudge can put a row that starts with the prompt
 * glyph inside the composer, and a selector row drawn outside it must still
 * refuse. A glyph-led row below the composer refuses even when no bare prompt
 * row is in the read (`_glyphRowBelowComposer`).
 *
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @param {{x: number, line: string}|null} cursor - `cursorInfo` result, or null.
 * @param {object} profile - Engine wake profile.
 * @returns {{start: number, end: number}|null} First row and the row after the last.
 */
function _ownNudgeRegion(rows, cursor, profile) {
  if (!cursor) return null;
  const draft = readComposerDraft(rows, cursor, profile);
  if (draft.state !== 'draft' || !draft.complete || !isOwnNudge(draft.text)) return null;
  const located = locateComposer(rows, cursor, profile);
  if (!located.located) return null;
  const start = rows.length - located.rows.length;
  return { start, end: start + draft.rows };
}

/**
 * The composer row that holds only terminal reply residue, or null.
 *
 * The cursor must sit on the composer's glyph row, and that row must hold
 * nothing but residue (`_composerHoldsOnlyTerminalReply`). The row is returned,
 * as `_ownNudgeRegion` returns its rows, so that the checks for a dialog below
 * the composer ask about every other row and excuse only this one.
 *
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @param {{x: number, line: string}|null} cursor - `cursorInfo` result, or null.
 * @param {object} profile - Engine wake profile.
 * @returns {{start: number, end: number}|null} The row, and the row after it.
 */
function _terminalReplyRegion(rows, cursor, profile) {
  if (!_composerHoldsOnlyTerminalReply(cursor, profile)) return null;
  const located = locateComposer(rows, cursor, profile);
  if (!located.located || located.cursorIndex !== 0) return null;
  const start = rows.length - located.rows.length;
  return { start, end: start + 1 };
}

/**
 * Is the hint slot at the left of the engine's status row empty?
 *
 * The status row is the last non-blank row of the read, and it must lie at or
 * below `from`. Antigravity draws its hint there: `? for shortcuts` at rest,
 * `esc to cancel` mid-turn, a dialog's key help in a dialog. While its
 * composer holds text it draws nothing there (two live captures, 179x44 and
 * 167x27, #2358), so an empty slot is the positive sign that nothing but the
 * composer is waiting. Any text in the slot answers no, whatever it says, so a
 * hint this module has never seen refuses rather than passes.
 *
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @param {number} from - The first row the status row may be.
 * @returns {boolean} False when no non-blank row is at or below `from`.
 */
function _hintSlotEmpty(rows, from) {
  for (let i = rows.length - 1; i >= from; i--) {
    if (rows[i].trim()) return /^\s/.test(rows[i]);
  }
  return false;
}

/**
 * Does the engine's own header say it is still starting?
 *
 * Asked of the NEWEST header row in the read. On the main screen a superseded
 * header stays in the history above the one that replaced it, so an older row
 * that still reads as starting says nothing about now.
 *
 * A read with no header row is not refused. In an established session the
 * header has scrolled out of the read, and the engine's own channel has
 * already answered for it before this gate is asked.
 *
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @param {{headerRe?: RegExp, startingRe?: RegExp}} profile - Engine wake profile.
 * @returns {boolean} False for a profile that declares no starting pattern.
 */
function _engineStarting(rows, profile) {
  if (!profile.headerRe || !profile.startingRe) return false;
  let newest = null;
  for (const row of rows) if (profile.headerRe.test(row)) newest = row;
  return newest !== null && profile.startingRe.test(newest);
}

/**
 * Is the footer row this engine version declares the FIRST thing drawn below
 * the composer, with no status row above it?
 *
 * That is the screen such a version opens and resumes with: an empty composer
 * with the cursor on it, drawn before the engine is taking input, and on a
 * resume while the thread already reads idle. Nothing else on the pane says
 * so, since these versions draw no header row that names a model
 * (`_engineStarting` has nothing to read). At rest the same footer has the
 * status row above it.
 *
 * A version that declares a rule between the composer and those rows
 * (`borderPattern`) is asked below that rule, and there one row alone is the
 * opening screen whatever it says: codex-cli 0.180.0 opens with a shorter
 * footer (`  ? for shortcuts`) than the one it rests with.
 *
 * Asked only for the exact version the engine's own channel proved. With no
 * version, or one the profile declares nothing for, nothing is refused here:
 * the pane is then judged exactly as it was before this rule existed.
 *
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @param {{promptRe: RegExp, restRows?: Object<string, {footerRe: RegExp, borderRe?: RegExp}>}} profile - Engine wake profile.
 * @param {string|null} engineVersion - The engine version its channel proved, or null.
 * @returns {boolean}
 */
function _footerOpening(rows, profile, engineVersion) {
  const table = profile.restRows;
  if (!table || typeof engineVersion !== 'string' || !Object.prototype.hasOwnProperty.call(table, engineVersion)) return false;
  let bare = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (profile.promptRe.test(rows[i])) { bare = i; break; }
  }
  if (bare === -1) return false;
  const { footerRe, borderRe } = table[engineVersion];
  const below = rows.slice(bare + 1).map((row) => row.replace(/\s+$/, '')).filter((row) => row !== '');
  if (borderRe && below.length > 0 && borderRe.test(below[0])) return below.length === 2;
  return below.length > 0 && footerRe.test(below[0]);
}

/**
 * Is a turn still being drawn above the composer, by the rows this exact
 * engine version declares around a turn (`restRows.<version>.turnEnd`)?
 *
 * For a version that draws no busy row while it answers, a pane mid-answer
 * and a pane at rest show the same empty composer, status row and footer. What
 * differs is above the composer: once a turn has ended the version draws an
 * end-of-turn row (`Worked for …`, or the interrupted notice) as the last
 * thing in the transcript. So a pane whose transcript holds a turn row and
 * whose last row above the composer is not an end row is a turn still being
 * drawn. That holds the frame a stopped renderer leaves on screen while the
 * thread already reports the turn over: the thread's answer comes from the
 * engine's server and the pane from its client, and they can disagree.
 *
 * Its limit is the read: a turn is recognised by a turn row on the pane, so
 * an answer long enough to scroll its one opening row off the visible pane is
 * not.
 *
 * Asked only for the exact version the channel proved, and only of that
 * version's own entry: with no version, or one that declares no turn rows,
 * nothing is refused here.
 *
 * #3621: this heuristic's own limit above (the thread and the pane can
 * disagree) cuts both ways once the thread has read idle a LONG time, not
 * just a moment — `engineIdleForMs` past {@link TURN_IN_FLIGHT_STALE_AFTER_MS}
 * excuses the match: nothing that real still needed this many minutes to
 * finish rendering, so the turn row left behind is a stopped renderer's
 * stale frame, not a still-streaming answer.
 *
 * @param {string[]} rows - The read's rows, ANSI-stripped.
 * @param {{promptRe: RegExp, restRows?: Object<string, {turnRowRe?: RegExp, endRowRes?: RegExp[]}>}} profile - Engine wake profile.
 * @param {string|null} engineVersion - The engine version its channel proved, or null.
 * @param {number|null} [engineIdleForMs] - How long the engine's own protocol has read this session idle, or null when unknown/not applicable.
 * @returns {boolean}
 */
function _paneTurnInFlight(rows, profile, engineVersion, engineIdleForMs = null) {
  const table = profile.restRows;
  if (!table || typeof engineVersion !== 'string' || !Object.prototype.hasOwnProperty.call(table, engineVersion)) return false;
  if (Number.isFinite(engineIdleForMs) && engineIdleForMs >= TURN_IN_FLIGHT_STALE_AFTER_MS) return false;
  const { turnRowRe, endRowRes } = table[engineVersion];
  if (!turnRowRe || !endRowRes) return false;
  let bare = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (profile.promptRe.test(rows[i])) { bare = i; break; }
  }
  if (bare === -1) return false;
  // An older empty composer left above the live one starts with the same
  // glyph as a submitted message, but nothing was submitted from it.
  const above = rows.slice(0, bare).map((row) => row.replace(/\s+$/, ''))
    .filter((row) => row !== '' && !profile.promptRe.test(row));
  if (!above.some((row) => turnRowRe.test(row))) return false;
  const last = above[above.length - 1];
  return !endRowRes.some((re) => re.test(last));
}

/**
 * The three substrings Claude Code's own mid-session `AskUserQuestion`
 * interactive selector always draws together in its footer row (`Enter to
 * select` / `↑/↓ to navigate` / `Esc to cancel`), matched as substrings
 * across the whole captured frame rather than one exact line so minor
 * separator/whitespace rendering differences never cost a real match.
 *
 * Mirrors `lib/startup-dialog.js#ASK_USER_QUESTION_FOOTER_MARKERS` (#2826)'s
 * own declared evidence set exactly; duplicated rather than imported because
 * that module's constant is private (unexported) and out of this file's
 * #3568 envelope — two independent declarations of the same literal text,
 * not two different definitions of the signal.
 * @type {ReadonlyArray<string>}
 */
const INTERACTIVE_MENU_FOOTER_MARKERS = Object.freeze(['Enter to select', 'navigate', 'Esc to cancel']);

/**
 * Whether captured pane rows carry Claude Code's own mid-session
 * `AskUserQuestion` selector footer (#3568) — declared-text evidence only,
 * never a guess from a selector's shape alone.
 * @param {string[]} rows - Captured, stripped pane rows.
 * @returns {boolean}
 */
function _hasInteractiveMenuFooter(rows) {
  const joined = rows.join('\n');
  return INTERACTIVE_MENU_FOOTER_MARKERS.every((marker) => joined.includes(marker));
}

/**
 * Is this pane at rest AND safe to type into?
 *
 * Two questions in one answer, which is exactly what an INJECTOR needs: it
 * must not paste over a dialog or over text the operator has half-typed. A
 * consumer that only wants to know whether the engine has stopped — a
 * notifier — should ask `_assessActivity` instead, because a permission dialog
 * (`no-prompt`) and a filled composer (`composer-has-input`) are both refusals
 * here while being precisely the moments a notifier exists for.
 *
 * The two refusal codes replaced a single `no-bare-prompt`. Delivery-ledger
 * rows written before the split still carry `pane-no-bare-prompt`; they are
 * read verbatim and mean "one of the two, undistinguished" — rewriting them
 * would require knowing which, and nothing recorded that.
 *
 * One activity refusal is lifted here that `_assessActivity` keeps: a missing
 * at-rest marker, when the composer holds exactly the switchboard's own
 * stranded nudge, seen whole, with nothing glyph-led below it and nothing in
 * the status row's hint slot (`_hintSlotEmpty`). An engine that
 * hides its marker while the composer holds text (Antigravity) would otherwise
 * hold that nudge until it escalated, since nothing but the next nudge clears it.
 *
 * The own nudge reads `at-prompt` only with no glyph-led row drawn below its
 * composer, whether or not an older bare prompt row is in the read (#2452).
 *
 * @param {string[]} lines - Captured pane lines.
 * @param {object} profile - Engine wake profile.
 * @param {object|null} cursor - `cursorInfo` result, or null.
 * @param {boolean} [engineIdle=false] - The engine's protocol reports its thread idle.
 * @param {string|null} [engineVersion=null] - The engine version its channel proved, where the profile
 *   declares what that version draws below its composer (`restRows`); see `_footerOpening`
 *   and `_paneTurnInFlight`.
 * @param {number|null} [engineIdleForMs=null] - How long the engine's own protocol has read this
 *   session idle (#3621); see `_paneTurnInFlight`'s own `TURN_IN_FLIGHT_STALE_AFTER_MS` escape.
 * @returns {{idle: boolean, reason: string}}
 */
function _assessPane(lines, profile, cursor, engineIdle = false, engineVersion = null, engineIdleForMs = null) {
  const text = _strip((lines || []).join('\n'));
  const rows = text.split('\n');
  const ownNudge = _ownNudgeRegion(rows, cursor, profile);
  // Terminal reply residue is excused as typed input only. Unlike the own
  // nudge it never excuses a missing at-rest marker: residue does not hide one.
  const residue = ownNudge ? null : _terminalReplyRegion(rows, cursor, profile);
  const activity = _assessActivity(rows, profile, engineIdle);
  // The missing at-rest marker is excused for the switchboard's own stranded
  // nudge and nothing else. Antigravity hides its `? for shortcuts` hint while
  // its composer holds text, so the nudge the monitor typed is itself what
  // removes the marker, and refusing on that would hold it there until it
  // escalated (#2358). The excuse is safe only for text this monitor typed, in
  // a composer seen whole, and only while nothing else can be up: the marker's
  // absence is also what refuses a dialog. So no glyph-led row may be drawn
  // below the composer (agy draws no bare prompt row while its composer holds
  // text, so `_glyphRowBelowPrompt` has none to anchor on), and the status row's
  // hint slot must be empty (`_hintSlotEmpty`), which a dialog drawn above the
  // composer fills with its key help. The busy marker and an agent fleet are
  // never excused.
  const excused = activity.reason === 'not-at-rest' && ownNudge !== null
    && !_glyphRowBelowComposer(rows, profile, ownNudge)
    && _hintSlotEmpty(rows, ownNudge.end);
  if (activity.working && !excused) {
    // Antigravity hides its idle hint for drafts too. Refine only the
    // refusal, never the decision to type, clear, or retry (#4482).
    if (activity.reason === 'not-at-rest' && profile.idleMarker && !ownNudge && !residue &&
        _composerEmpty(cursor, profile) === false && !_hasInteractiveMenuFooter(rows) &&
        !_engineStarting(rows, profile) &&
        !_footerOpening(rows, profile, engineVersion) &&
        !_paneTurnInFlight(rows, profile, engineVersion, engineIdleForMs)) {
      const located = locateComposer(rows, cursor, profile);
      const start = located.located ? rows.length - located.rows.length : -1;
      if (start > 0 && _isDivider(rows[start - 1]) && located.cursorIndex === 0) {
        const draft = _draftFromRegion(located, profile);
        const end = start + draft.rows;
        if (draft.complete && !_glyphRowBelowComposer(rows, profile, { start, end }) &&
            _hintSlotEmpty(rows, end + 1)) {
          return { idle: false, reason: 'composer-has-input' };
        }
      }
    }
    return { idle: false, reason: activity.reason };
  }
  const composerEmpty = _composerEmpty(cursor, profile);
  // The two refusals below come before anything that can answer `at-prompt`,
  // the cursor included. A stale composer row and an opening screen both hold
  // an EMPTY composer, so the cursor resting on one says "empty" and is right;
  // what makes the pane unsafe is on other rows (#2187).
  //
  // The dialog first, so a dialog drawn while the header still says the engine
  // is starting is reported as the dialog it is. The cursor keeps its own code
  // when it sits on a row holding input: that refusal is the same one, and
  // "someone is typing" is what the sender can act on.
  //
  // The switchboard's own stranded nudge is the one composer excused, and only
  // its own rows: it is text this monitor typed, in a composer seen whole, and
  // refusing it here would leave it there for good, since nothing but the next
  // nudge clears it (#1621). A glyph-led row below its composer still refuses,
  // whether or not an older bare row is in the read: with none, the last-bare-row
  // check has nothing to anchor on, and that row is a dialog's selector (#2452).
  const excusedRows = ownNudge || residue;
  if (_glyphRowBelowPrompt(rows, profile, excusedRows)
    || (excusedRows && _glyphRowBelowComposer(rows, profile, excusedRows))) {
    return { idle: false, reason: composerEmpty === false ? 'composer-has-input' : 'no-prompt' };
  }
  if (_engineStarting(rows, profile) || _footerOpening(rows, profile, engineVersion)) return { idle: false, reason: 'engine-starting' };
  // Before the cursor for the same reason: a version that draws no busy row
  // keeps its composer empty, with the cursor on it, while an answer is still
  // being drawn above it (`_paneTurnInFlight`). The reason is the busy
  // marker's, because it is the same state: a turn is in flight.
  if (_paneTurnInFlight(rows, profile, engineVersion, engineIdleForMs)) return { idle: false, reason: 'turn-in-flight' };
  // Cursor first when it is available, because it answers the question the
  // rendered text only approximates (#1103): a pending inline suggestion draws
  // a sentence on the prompt line that the text check cannot tell from typed
  // input. `null` means the cursor is not on a prompt line at all, which is not
  // evidence of rest — fall through to the text check rather than assume.
  if (composerEmpty === true) return { idle: true, reason: 'at-prompt' };
  // The switchboard's own nudge, stranded by a lost Enter, is not the
  // operator's input: the injector's prompt clear removes it and the fresh
  // nudge replaces it (#1621). Checked before both refusals below, because a
  // wrapped nudge leaves the cursor on a continuation row, where the cursor
  // check is undecidable and the text check alone would say `no-prompt`.
  if (ownNudge) return { idle: true, reason: 'at-prompt' };
  // A device-attributes reply the terminal typed into the composer is not the
  // operator's input either, and the injector's prompt clear removes it.
  if (residue) return { idle: true, reason: 'at-prompt' };
  // Only the cursor can say the operator typed something: it sits on the
  // composer line with input before or after it. That is the one refusal a
  // sender can act on differently ("they are mid-sentence"), so it gets its
  // own code. Its limit is the cursor check's own: text on a glyph-led line
  // under the cursor is read as input, so a selector row drawn with the prompt
  // glyph AND holding the cursor would also land here. No per-engine dialog
  // pattern is added to tell them apart — a mislabelled refusal is still a
  // refusal, and a guessed dialog signature is the hazard this module avoids.
  if (composerEmpty === false) return { idle: false, reason: 'composer-has-input' };

  // Everything else the text check refuses is `no-prompt`: a dialog, a menu, a
  // scrolled pane — and also typed text seen WITHOUT a cursor, because the
  // rendered line alone cannot tell typed input from option rows or a pending
  // suggestion. Naming it `composer-has-input` there would claim an
  // observation this path never made.
  const hasBarePrompt = rows.some((l) => profile.promptRe.test(l));
  if (!hasBarePrompt) {
    // #3568: a fleet lane's own interactive `AskUserQuestion` selector is
    // headless-blocked exactly as any other dialog, but the generic
    // `no-prompt` reading left it indistinguishable from an ordinary
    // dialog/scroll — `tc sessions` reported `not-at-rest (no-prompt)` with
    // no alert, and nothing nudged a coordinator to unblock it (Kaizen
    // finding, v6.8.6). Declared footer-text evidence only, checked last so
    // every other refusal above (a filled composer, a busy marker, a glyph
    // row) still wins when it applies.
    if (_hasInteractiveMenuFooter(rows)) return { idle: false, reason: 'waiting-operator-prompt' };
    return { idle: false, reason: 'no-prompt' };
  }
  return { idle: true, reason: 'at-prompt' };
}

/**
 * Is this pane at rest with nothing in its composer but text nobody typed?
 *
 * For the gate on a launch's own sends (`startup-dialog.check`), which must let
 * through exactly what the idle gate excuses and nothing else (#4159): the
 * switchboard's own stranded nudge and a terminal's reply. So it is the idle
 * gate's own answer (`_assessPane`), with everything that gate asks around such
 * a text (nothing led by the prompt glyph below it, no dialog's key help, no
 * busy marker), and not a second reading of either. The engine's version is not
 * known here, so what only a version tells is left to the idle gate, which the
 * senders ask themselves.
 *
 * @param {string[]} lines - Captured pane lines.
 * @param {object} profile - Engine wake profile.
 * @param {{x: number, line: string}|null} cursor - `cursorInfo` result, or null.
 * @returns {boolean} False for an empty composer, too: there is nothing to excuse.
 */
function restsOnStrayText(lines, profile, cursor) {
  const rows = _strip((lines || []).join('\n')).split('\n');
  const stray = _ownNudgeRegion(rows, cursor, profile) || _terminalReplyRegion(rows, cursor, profile);
  return stray !== null && _assessPane(lines, profile, cursor).idle;
}

/**
 * The id the exchange record knows an inbox message by, or null when it
 * carries none. The record is keyed on the body's `id` alone: that is what an
 * arrival and a read are recorded under. Not the watermark's key, which may
 * prefer another field: see `_newestKey`.
 * @param {object} message - An inbox message
 * @returns {string|null}
 */
function _recordId(message) {
  return message && message.id != null ? String(message.id) : null;
}

/**
 * Identity key of the newest inbox message, for the nudge watermark. Prefers
 * the Bridge's `messageId`/`id`; falls back to a length-stamped key so a
 * missing id still advances the watermark on new arrivals.
 * @param {Array<object>} inbox - The session's inbox (oldest first).
 * @returns {string|null} Key of the newest message, or null when empty.
 */
function _newestKey(inbox) {
  if (!inbox || inbox.length === 0) return null;
  const last = inbox[inbox.length - 1];
  const id = last && (last.messageId != null ? last.messageId : last.id);
  return id != null ? String(id) : `len:${inbox.length}`;
}

/**
 * Whether an inbox entry is an un-handled `shared_doc_updated` system
 * notice — nothing to act on, never a message to answer (#2402).
 *
 * Matches the real producer's shape, not a convenient one: `lib/shared-docs.js#sendIntents`
 * sends the notice through `medusa.sendSystemMessage`, whose envelope carries
 * `from: 'system'` with the notice itself JSON-encoded INTO `message` (a
 * string), never as top-level `type`/`event` fields on the entry. This is
 * the same test `lib/shared-docs.js#noticeDocId` already applies before
 * treating an entry as a notice — duplicated rather than imported, because
 * `lib/shared-docs.js` requires `./master`, which transitively requires this
 * module (see the deferred `require('./master')` elsewhere in this file);
 * a top-level import here would complete that cycle. Only `from` is
 * trusted to mean `system`: a peer could type the same JSON into its own
 * message body, and a peer message has a sender waiting on it, so one must
 * still wake the session rather than being read as a notice.
 * @param {object} entry - An inbox message, as `medusa.getMessages` returns it.
 * @returns {boolean}
 */
function _isNonActionableSystemNotice(entry) {
  if (!entry || entry.from !== 'system') return false;
  let payload = entry.message;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { return false; }
  }
  return !!payload && typeof payload === 'object' && payload.event === 'shared_doc_updated';
}

/**
 * Hub message ids sent with `noWake: true` (#3155) — `lib/medusa-send.js`
 * calls {@link markNoWake} with the Hub's own id for the send right after a
 * successful delivery. That id, not the sender's or recipient's own
 * in-memory message object, is the one thing both sides can agree names the
 * same message (`_recordId` already keys the durable wake-attempt record the
 * same way), so this Set is the mechanism for a sender and a LOCAL
 * recipient's wake monitor — which run in the same process on this fleet,
 * every lane on one TangleClaw install — to agree a message needs no wake,
 * with no change to the Hub's own wire envelope (out of this car's file
 * scope; `lib/medusa.js#sendMessage` posts only `{to, from, message,
 * idempotencyKey}`, nothing a sender can hang metadata off today). A
 * cross-host send still reaches `markNoWake`, but a DIFFERENT host's wake
 * monitor is a different process with its own empty Set — it never sees the
 * mark, so cross-host `noWake` has no suppressing effect yet. That is an
 * honest gap, not a silent one: it is called out in #3155's own PR body
 * rather than papered over with a wire-format change this file's scope does
 * not reach.
 * @type {Set<string>}
 */
const _noWakeIds = new Set();

/** Oldest-first insertion order is what a `Set` already gives; capped so a
 * long-idle install's sends cannot grow this without bound. */
const MAX_NO_WAKE_IDS = 1000;

/**
 * Record a Hub message id as sent with `noWake: true`.
 * @param {string|number} hubMessageId - The id `medusa.sendMessage` returned for the send.
 * @returns {void}
 */
function markNoWake(hubMessageId) {
  if (hubMessageId == null) return;
  const key = String(hubMessageId);
  _noWakeIds.add(key);
  if (_noWakeIds.size > MAX_NO_WAKE_IDS) {
    const oldest = _noWakeIds.values().next().value;
    _noWakeIds.delete(oldest);
  }
}

/** Test seam: clear every id {@link markNoWake} has recorded. @returns {void} */
function _resetNoWakeForTesting() {
  _noWakeIds.clear();
}

/**
 * Whether an inbox entry is marked `noWake` — either directly on the entry
 * (the literal shape #3155 describes, honored if the Hub envelope ever
 * carries it through) or via {@link markNoWake}'s same-process record of the
 * Hub id that sent it.
 * @param {object} entry - An inbox message, as `medusa.getMessages` returns it.
 * @returns {boolean}
 */
function _isNoWakeEntry(entry) {
  if (!entry) return false;
  if (entry.noWake === true) return true;
  return _noWakeIds.has(_recordId(entry));
}

/**
 * Build the fixed nudge line for a project. Contains ONLY TC-controlled bytes
 * (safety property 2) — never message content; single line (no embedded
 * newlines — `tmux.sendKeys` sends one Enter, after the full line).
 * @param {string} projectName - The receiving session's project.
 * @param {number} unread - Unread count (informational only).
 * @param {string|null} [replyGuidanceOverride] - #2402: the project's own
 *   `replyGuidance` text (`resolveReplyGuidance`), replacing the default
 *   "reply via `tc message send`" instruction; null keeps the default.
 * @returns {string} The nudge line.
 */
function _nudgeLine(projectName, unread, replyGuidanceOverride = null) {
  return _nudgeLineFor(`/api/sessions/${encodeURIComponent(projectName)}/medusa`, unread, undefined, replyGuidanceOverride);
}

/**
 * The origin a woken session should call.
 *
 * The nudge used to say the base URL was "in your project guide". It is not —
 * and for a plugin-governed project TangleClaw does not write that guide at
 * all, so the pointer dangled and the session's only option was to guess the
 * port (#1020). Worse, the one concrete base URL anywhere in the prime is
 * MEDUSA's own `:3009` from the embedded consumer contract, so a session
 * following the instruction faithfully lands on the wrong server.
 *
 * Read from what the server ACTUALLY serves, not from config intent: the
 * plist's `TANGLECLAW_PORT` overrides `config.serverPort`, and caddy / no-cert
 * installs bind plain HTTP even with `httpsEnabled` set.
 *
 * Loopback rather than a hostname because the reader is an agent in a tmux pane
 * on this host — the same reason the generated engine configs state
 * `localhost`. That is not the operator's front door, which is a different
 * question with a different helper.
 * @returns {string} e.g. `http://localhost:3102`
 */
function _apiOrigin() {
  try {
    const https = require('./https-setup');
    const config = require('./store').config.load();
    return `${https.effectiveServerProtocol(config)}://localhost:${https.effectiveServerPort(config)}`;
  } catch (err) {
    log.warn('Could not resolve the API origin for the wake nudge', { error: err.message });
    return 'the TangleClaw API';
  }
}

/** The Project Master's switchboard API base: the one base that is not a project's. */
const MASTER_API_BASE = '/api/master/medusa';

/**
 * The longest paste the Claude Code composer shows verbatim. One character
 * more and it shows `[Pasted text #N]` instead (measured on 2.1.283, at 80 and
 * at 160 columns). A nudge is pasted, and one whose Enter is lost is recognised
 * only by reading the composer back, so a nudge that collapses to a placeholder
 * can never be recognised as ours: every nudge must stay under this, wake
 * reference included.
 */
const COMPOSER_VERBATIM_MAX = 800;

/**
 * The nudge text in one of its two forms. A project session is told to reply
 * through `tc message`, which sends its launch headers. The Project Master is
 * not: `tc message` resolves a project name and the Master has none, so every
 * `tc message` command refuses in its pane. Its line names only the raw routes
 * mounted for it.
 *
 * The project form names the API base once and its three routes relative to
 * it. The base carries the URL-encoded project name, which can reach 192
 * characters, so each further mention costs that much again against
 * `COMPOSER_VERBATIM_MAX`.
 *
 * The Master's form further depends on whether its current access level
 * permits sending at all (#2176): a `read-only` Master is refused 403
 * `ACCESS_LEVEL` on `/send`, so a nudge that told it to POST a reply would be
 * instructing it to do what its own contract and the route both refuse. That
 * Master is told to describe the reply for the operator instead, mirroring
 * its baseline rule's own wording for an action it cannot take itself.
 * @param {string} apiBase - The recipient's switchboard API base path.
 * @param {number|string} unread - Unread count (informational only).
 * @param {string} origin - The API origin to state.
 * @param {boolean} forMaster - Build the Master's form.
 * @param {boolean} [outboundAllowed] - For the Master's form only: whether
 *   its current access level permits sending (`masterMedusaOutbound`).
 *   Ignored for the project form, which can always reply via `tc message`.
 * @param {string|null} [replyGuidanceOverride] - #2402: see {@link _nudgeLine}.
 *   Applies only to the project form; the Master has no project config to
 *   read one from.
 * @returns {string} The nudge line.
 */
function _nudgeText(apiBase, unread, origin, forMaster, outboundAllowed = true, replyGuidanceOverride = null) {
  if (forMaster) {
    if (!outboundAllowed) {
      return `[TangleClaw Switchboard] You have ${unread} unread Medusa message(s). ` +
        `Fetch them from the TangleClaw API at ${origin}: ` +
        `GET ${apiBase}/messages — act on them as appropriate. ` +
        `Sending is disabled at your current access level: for one that needs an answer, ` +
        `describe the exact reply for the operator to send, rather than attempting to send it yourself. ` +
        `Mark it handled once dealt with: POST ${apiBase}/read {"ids":[...]}, which needs the headers ` +
        `x-tangleclaw-role: master and x-tangleclaw-launch-id: $TANGLECLAW_LAUNCH_ID. ` +
        `Never use /clear as an acknowledgement.`;
    }
    return `[TangleClaw Switchboard] You have ${unread} unread Medusa message(s). ` +
      `Fetch them from the TangleClaw API at ${origin}: ` +
      `GET ${apiBase}/messages — act on them as appropriate. ` +
      `Reply to each one that needs an answer BEFORE marking it handled: ` +
      `POST ${apiBase}/send {"to":"<sender-workspace-id>","message":"<reply>","inReplyTo":"<message-id>"}; ` +
      `then mark it handled: POST ${apiBase}/read {"ids":[...]}. ` +
      `Both POSTs need the headers x-tangleclaw-role: master and x-tangleclaw-launch-id: $TANGLECLAW_LAUNCH_ID. ` +
      `The initiator closes the exchange, so a message you do not answer leaves them blocked. ` +
      `Never use /clear as an acknowledgement.`;
  }
  // Reply BEFORE the ack, through `tc` (#1976), unless the project overrode
  // the instruction (#2402). Every raw write is refused without the launch
  // headers, and a send without inReplyTo records no reply, so the order and
  // the carrier are both named: the nudge is what is in front of the model
  // when it acts.
  const replyStep = replyGuidanceOverride
    || 'tc message send --in-reply-to <id> <from> "<reply>". Start approved work or flag blockers. tc message ack <id>';
  return `[TangleClaw Switchboard] You have ${unread} unread Medusa message(s): tc message read. ` +
    `Reply where an answer is needed, BEFORE marking it handled: ${replyStep}. ` +
    `The initiator closes the exchange, so no answer leaves them blocked; ` +
    `tc message owed lists what you owe. Never use /clear as an acknowledgement. ` +
    `Without tc: API at ${origin}${apiBase}: ` +
    `GET /messages; POST /send (inReplyTo) and /read need launch headers.`;
}

/**
 * The nudge line for any switchboard API base — a project session's
 * `/api/sessions/:project/medusa` or the Master's `/api/master/medusa`. The
 * base decides the form (see `_nudgeText`), so no caller can hand the Master
 * the project wording; the bytes are fixed TC-controlled text either way
 * (safety property 2).
 *
 * For the Master's form, the current access level is read fresh from config
 * (never cached) and passed to `_nudgeText` as `outboundAllowed` — a flip
 * between `read-only` and `suggest`/`write` must change the very next nudge,
 * not whatever was true when this module first loaded. `require('./master')`
 * is deferred to this call rather than hoisted, the same way line ~3468
 * already defers it elsewhere in this file: `master.js` transitively requires
 * this module, so a top-level `require` here would complete that cycle.
 * @param {string} apiBase - The recipient's switchboard API base path.
 * @param {number} unread - Unread count (informational only).
 * @param {string} [origin] - The API origin to state; resolved when omitted.
 * @param {string|null} [replyGuidanceOverride] - #2402: see {@link _nudgeLine}.
 * @returns {string} The nudge line.
 */
function _nudgeLineFor(apiBase, unread, origin, replyGuidanceOverride = null) {
  const forMaster = apiBase === MASTER_API_BASE;
  let outboundAllowed = true;
  if (forMaster) {
    const masterLib = require('./master');
    const level = masterLib.masterSettings(require('./store').config.load()).accessLevel;
    outboundAllowed = masterLib.masterMedusaOutbound(level).allowed;
  }
  return _nudgeText(apiBase, unread, origin || _internal.apiOrigin(), forMaster, outboundAllowed, replyGuidanceOverride);
}

/**
 * Compile the stranded-nudge pattern for one form of the nudge.
 * @param {boolean} forMaster - Which form of `_nudgeText` to derive from.
 * @param {boolean} [outboundAllowed] - For the Master's form only: matches the
 *   `_nudgeText` parameter of the same name, since that form now has two
 *   possible texts (#2176) and either could be the one stranded in the composer.
 * @param {string|null} [legacyStep] - Exact previous project wording during upgrades.
 * @returns {RegExp} Anchored pattern over whitespace-stripped composer text.
 */
function _ownNudgePattern(forMaster, outboundAllowed = true, legacyStep = null) {
  const S = { unread: '\u0000UNREAD\u0000', base: '\u0000BASE\u0000', origin: '\u0000ORIGIN\u0000', nonce: '\u0000NONCE\u0000' };
  const template = wakeTransports.withNonce(_nudgeText(S.base, S.unread, S.origin, forMaster, outboundAllowed, legacyStep), S.nonce);
  const escaped = template.replace(/[\s ]+/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const firstBase = forMaster ? '(/api/master/medusa)' : '(/api/sessions/[^/\\s]+/medusa)';
  let seenBase = false;
  const body = escaped
    .replace(S.unread, '\\d+')
    .replace(S.origin, '(?:https?://[^/\\s]+|theTangleClawAPI)')
    .replace(S.nonce, '[0-9a-f]{12}')
    .split(S.base)
    .reduce((acc, part, i) => {
      if (i === 0) return part;
      const slot = seenBase ? '\\1' : firstBase;
      seenBase = true;
      return acc + slot + part;
    }, '');
  return new RegExp(`^${body}$`);
}

/**
 * The line that tells a session its decision was answered (#3830). Like the
 * mail nudge it carries only TC-controlled bytes: the id TangleClaw minted,
 * never the prompt or the answer, which the session reads for itself.
 * @param {string} decisionId - The answered decision's id.
 * @returns {string}
 */
function _decisionNudgeText(decisionId) {
  return `[TangleClaw Decision] The Operator answered a decision you asked for: tc decision show ${decisionId}. ` +
    'Read the answer there and resume the work it was blocking. If you have already acted on it, nothing is owed.';
}

/**
 * Compile the stranded-line pattern for {@link _decisionNudgeText}, derived
 * from it for the same reason `_ownNudgePattern` derives its own.
 * @returns {RegExp} Anchored pattern over whitespace-stripped composer text.
 */
function _ownDecisionPattern() {
  const template = wakeTransports.withNonce(_decisionNudgeText('\u0000ID\u0000'), '\u0000NONCE\u0000');
  const body = template.replace(/[\s ]+/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace('\u0000ID\u0000', 'dec_[0-9a-f]{24}')
    .replace('\u0000NONCE\u0000', '[0-9a-f]{12}');
  return new RegExp(`^${body}$`);
}

/** Built on first use: one pattern per form of the nudge, from `_nudgeText` and `withNonce`. */
let _ownNudgeRes = null;

/**
 * Does this composer text consist of one switchboard nudge and nothing else?
 *
 * A nudge whose Enter is lost stays in the composer unsubmitted (#1621). The
 * receipt check sees its nonce there and the watchdog re-arms the wake, but the
 * re-arm passes the same draft gate as any wake. Without this, that gate reads
 * the stranded nudge as the operator's half-typed text and refuses the re-arm
 * it earned, and every later wake too, until the exchange escalates.
 *
 * The patterns are derived from `_nudgeText` and `withNonce` rather than
 * restated, one for the project form and one for the Master's, so a change to
 * either wording cannot leave this behind. Every
 * variable slot is pinned to what those functions can produce: a count, an
 * `http(s)://host` origin or the unresolved-origin fallback, one switchboard
 * base of that form's kind repeated in every path, and a 12-hex nonce.
 * Whitespace is removed from both sides before comparing, because the composer
 * wraps the line wherever its width falls, words included. Text before or after the nudge,
 * however little, fails the match; a line that only happens to resemble the
 * nudge is refused unless every slot fits.
 *
 * @param {string} text - The composer's text, as `readComposerDraft` returns it.
 * @returns {boolean}
 */
function isOwnNudge(text) {
  if (typeof text !== 'string' || !text) return false;
  if (!_ownNudgeRes) {
    // A pre-upgrade wake may still be stranded. Never wildcard custom instructions.
    _ownNudgeRes = [
      _ownNudgePattern(false),
      _ownNudgePattern(false, true, 'tc message send --in-reply-to <message-id> <sender-workspace-id> "<reply>"; then tc message ack <message-id>'),
      _ownNudgePattern(true, true), _ownNudgePattern(true, false), _ownDecisionPattern()
    ];
  }
  const flat = text.replace(/[\s ]+/g, '');
  return _ownNudgeRes.some((re) => re.test(flat));
}

// #4457. This is evidence about an outstanding delivery, independent of the
// listener state and the sender's verdict. Never retain pane text or a message
// body. Busy time belongs to the wait, not to the age of observed input.
const BLOCKED_AFTER_MS = 90_000;
const BLOCK_EXPIRES_MS = 120_000;
const PANE_BLOCK = new Map([
  ['pane-composer-has-input', 'input'],
  ['pane-not-at-rest', 'unconfirmed'],
  ['pane-no-prompt', 'unconfirmed'],
  ['pane-turn-in-flight', 'busy'],
  ['pane-agents-running', 'busy'],
  ['pane-writing', 'busy'],
  ['pane-capture-failed', 'unreadable']
]);

/** Track the oldest actionable item after the last delivered edge. */
function _wakeAnchor(inbox, lastNudgedKey) {
  let anchor = null;
  for (const item of inbox) {
    const key = _newestKey([item]);
    if (key === lastNudgedKey) anchor = null;
    else if (anchor == null && item && (item.id != null || item.messageId != null)
      && !_isNoWakeEntry(item) && !_isNonActionableSystemNotice(item)) anchor = key;
  }
  return anchor;
}

/** Identity only, internal to the monitor. No extra pane or terminal read. */
function _wakeTarget(session, launchId, workspaceId) {
  return JSON.stringify([session.projectId, session.id, session.startedAt, session.tmuxSession,
    session.engineId, session.wakeIncarnation, launchId, workspaceId]);
}

/** Only a completed eligible pane observation can advance this clock. */
function _observeWakeBlock(st, code) {
  const sample = st.wakeSample;
  st.wakeSample = null;
  // The final Admin-PM guard is stricter than the monitor's idle gate.
  // Its refusal can recur on every attempt with debounce ticks in between.
  const guard = code === 'inject-failed' && sample?.guard;
  const reason = guard || PANE_BLOCK.get(code);
  if (code === 'pane-at-prompt' && st.wakeWait?.guard && sample
    && st.wakeWait.anchor === sample.anchor && st.wakeWait.target === sample.target) return;
  if (!reason || !sample || sample.anchor == null) {
    if (code !== 'pane-read-backoff') st.wakeWait = null;
    return;
  }
  const now = _internal.now();
  const prior = st.wakeWait;
  if (prior && now <= prior.at) return;
  const same = prior && prior.target === sample.target && prior.anchor === sample.anchor
    && now - prior.at <= BLOCK_EXPIRES_MS;
  st.wakeWait = {
    ...sample, reason, at: now,
    since: same ? prior.since : now,
    reasonSince: same && reason === prior.reason ? prior.reasonSince : now
  };
}

/**
 * Return only bounded facts about the current delivery. Reading status cannot
 * start or advance a wait. Recheck outstanding mail so a drain between scans
 * withdraws the warning even if a new message takes its place.
 * @param {object} session - Currently live session, or the current master record.
 * @returns {object|null} No message, pane, sender, or session identifiers.
 */
function wakeBlockFor(session) {
  if (!session) return null;
  const st = _sessions.get(session.id);
  const wait = st && st.wakeWait;
  if (!wait || wait.at - wait.since < BLOCKED_AFTER_MS) return null;
  const age = _internal.now() - wait.at;
  if (age < 0 || age > BLOCK_EXPIRES_MS) return null;
  try {
    const status = _internal.getStatus(session.id);
    if (status.state !== 'listening' || !status.unread) return null;
    if (session.isMaster) {
      if (session.medusaWake !== true) return null;
    } else {
      const project = _internal.getProject(session.projectId);
      if (!project || _internal.loadProjectConfig(project.path)?.medusaWake !== true) return null;
    }
    const launchId = session.isMaster ? null : _internal.launchSequence(session.id)?.launchId || null;
    // Dashboard reads have no engine probe. The current Admin-PM generation
    // still has to match, and a known engine must agree with the observation.
    const live = session.isMaster && session.engineId === undefined
      ? { ...session, engineId: wait.engineId } : session;
    if (wait.target !== _wakeTarget(live, launchId, status.workspaceId)
      || wait.anchor !== _wakeAnchor(_internal.getMessages(session.id), st.lastNudgedKey)) return null;
    return {
      reason: wait.reason,
      since: new Date(wait.since).toISOString(),
      reasonSince: new Date(wait.reasonSince).toISOString(),
      observedAt: new Date(wait.at).toISOString()
    };
  } catch {
    // A missing roster, launch or inbox cannot prove a current wait.
    return null;
  }
}

/**
 * Fresh per-session monitor state.
 * @returns {object}
 */
function _newSessionState() {
  return { idleTicks: 0, lastNudgedKey: null, skipLogged: false, configWarnLogged: false, cursorWarnLogged: false, lastRecorded: null, verdict: null };
}

/**
 * Scan one live session and keep its latest verdict for senders to read.
 *
 * The verdict is written HERE, around the judgement, rather than at each of its
 * exits: every path through `_judgeSession` must return the code for what it
 * observed, so a new gate that forgets to name itself is recorded as
 * `unclassified` and logged (once, on entering that state — see `_noteVerdict`)
 * instead of leaving the previous tick's verdict standing as if it were
 * current. The test that derives the monitor's codes from this file's return
 * sites is what catches it before it ships.
 * @param {object} session - A `store.sessions.listLiveAll()` record.
 * @param {object} [opts]
 * @param {boolean} [opts.async=false] - Read the pane without blocking, and
 *   finish the judgment when the read answers.
 * @param {boolean} [opts.prompt=false] - A look something asked for, not the
 *   timer's: if it finds the pane at rest, one follow-up look is booked.
 * @param {boolean} [opts.followUp=false] - That booked follow-up look.
 * @returns {string} The verdict this scan stamped on the session, or
 *   `pane-read-started` when the judgment is waiting on a pane read.
 */
function _scanSession(session, opts = {}) {
  const sessionId = session.id;
  let st = _sessions.get(sessionId);
  if (!st) {
    st = _newSessionState();
    _sessions.set(sessionId, st);
  }
  st.projectId = session.projectId ?? null;
  st.ownedIdleThisScan = false;
  // What the monitor has observed belongs to one pane of one launch. If this
  // id now names another, none of it carries over: the streak, the digest, the
  // backoff and any booked follow-up were all about a pane that is not this one.
  const identity = `${session.tmuxSession ?? ''}|${session.startedAt ?? ''}|${session.projectId ?? ''}`;
  if (st.identity !== undefined && st.identity !== identity) {
    _cancelFollowUp(st);
    st.idleTicks = 0;
    st.paneDigest = undefined;
    st.lastPaneAnswerAt = null;
    st.slowPaneReads = 0;
    st.paneBackoffUntil = null;
    st.modelHold = null;
    st.versionHold = null;
    st.ownedIdleSince = null;
    st.wakeWait = null;
    st.lastAttemptNonce = null;
  }
  st.identity = identity;
  // A second look is booked for this session, at the first moment it can count
  // as a second observation. The timer leaves the session to it: a tick landing
  // in between would be too close to the first observation and would restart
  // the streak the follow-up exists to complete. Only while the booking is
  // still due: one that is overdue has been lost, and holding the session for
  // it would mean never looking at it again.
  if (st.followUp && !opts.followUp) {
    if (_followUpPending(st)) return PANE_READ_STARTED;
    _cancelFollowUp(st);
  }
  // One pane read per session at a time. A read still in flight when the next
  // tick comes round means that tick does not look at the pane, so the idle
  // streak ends: the read's answer, when it lands, is a first observation.
  // The same goes for a nudge still being typed into that pane.
  if (st.readInFlight || st.typing) {
    st.idleTicks = 0;
    return PANE_READ_STARTED;
  }
  const reason = _judgeSession(session, st, opts.async ? { async: true, prompt: opts.prompt === true } : null);
  if (reason === PANE_READ_STARTED) return reason;
  if (!st.ownedIdleThisScan) st.ownedIdleSince = null;
  _noteVerdict(st, reason, sessionId);
  _noteStall(st, sessionId);
  return st.verdict.reason;
}

/**
 * Resolve the one exact nonce shared by the workspace's durable, unsettled
 * wake attempts. A new exchange with no attempt is deliberately ignored: the
 * caller will pass the returned nonce back to `recordWakeForRecipient`, whose
 * attemptNonce filter leaves that newer exchange untouched. Any attempted row
 * with a missing/invalid nonce, or two current attempts with different nonces,
 * makes the identity unprovable and fails closed (#3796 R1).
 *
 * @param {object[]} rows - Open recipient exchange rows.
 * @param {function(string): object[]} factsFor - Durable facts by exchange id.
 * @returns {string|null} The exact current attempt nonce, or null when it is not uniquely provable.
 */
function _unsettledAttemptNonceFrom(rows, factsFor) {
  const exchanges = require('./medusa-exchanges');
  let nonce = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    const facts = factsFor(row.exchange_id);
    if (!Array.isArray(facts)) return null;
    if (facts.some((f) => f.fact === 'read' || f.fact === 'acknowledged')) continue;
    const standing = exchanges.wakeStanding(facts);
    if (!standing.attempt || standing.outcome || standing.rearmPending || standing.readyAfterAttempt) continue;
    let detail;
    try {
      detail = JSON.parse(standing.attempt.detail_json || '{}');
    } catch {
      return null;
    }
    const candidate = detail && detail.nonce;
    if (typeof candidate !== 'string' || !WAKE_NONCE_RE.test(candidate)) return null;
    if (nonce !== null && nonce !== candidate) return null;
    nonce = candidate;
  }
  return nonce;
}

/** Read the exact unsettled attempt nonce from the durable exchange ledger. */
function _durableUnsettledAttemptNonce(workspaceId) {
  if (!workspaceId) return null;
  const exchangeStore = require('./store').medusaExchanges;
  return _unsettledAttemptNonceFrom(
    exchangeStore.listOpenForRecipient(workspaceId),
    (exchangeId) => exchangeStore.facts(exchangeId)
  );
}

/**
 * Every wake verdict this file alerts on if it holds long enough, each with
 * its own threshold, its own one-shot flag on `st` (so the two classes
 * alert independently — a session can only ever hold ONE verdict at a time,
 * but which class that verdict belongs to can change across its lifetime),
 * and the log line a prolonged episode is said with (#1978, #3586).
 */
const STALL_WATCH = Object.freeze({
  [WAKE_STALL_CODE]: {
    alertMs: WAKE_STALL_ALERT_MS,
    flagKey: 'stallAlerted',
    message: 'medusa-wake: wakes to this session have been held for want of an engine answer — its mail is waiting unseen'
  },
  nudged: {
    alertMs: NUDGE_STALL_ALERT_MS,
    flagKey: 'nudgeStallAlerted',
    message: 'medusa-wake: a nudged session has shown no further activity for a long time — it may be stuck on a '
      + 'background task, suppressing the notification (a content filter), or otherwise not engaging with its mail (#3586)'
  },
  // The two holds only a person can clear (#4240). The first also stands over a
  // launch that is not READY yet, with or without mail, so its line claims none.
  'startup-model-unverified': {
    alertMs: WAKE_STALL_ALERT_MS,
    flagKey: 'modelHoldAlerted',
    message: 'medusa-wake: a session is held because its launch model is not verified, and nothing wakes it until that is cleared — '
      + 're-verify the model on the session page, or relaunch the session if another model is running'
  },
  'engine-version-mismatch': {
    alertMs: WAKE_STALL_ALERT_MS,
    flagKey: 'versionHoldAlerted',
    message: 'medusa-wake: a session\'s engine server runs another version than the session was launched on, and its mail is waiting '
      + 'unseen — relaunch the session'
  }
});

/**
 * Say once, per episode, that a session's wake has been held as one of
 * {@link STALL_WATCH}'s codes past that code's own alert threshold. An
 * episode is one unbroken run of that verdict — the verdict's own `since` —
 * so any other verdict (an idle or busy answer, the mail read, the session
 * gone, a different stall class) ends it, and the next one is said again.
 * @param {object} st - Per-session monitor state, its verdict just stamped.
 * @param {string|number} sessionId - The session.
 * @returns {void}
 */
function _noteStall(st, sessionId) {
  const v = st.verdict;
  for (const [code, watch] of Object.entries(STALL_WATCH)) {
    if (!v || v.reason !== code) {
      st[watch.flagKey] = false;
      continue;
    }
    if (st[watch.flagKey] || _internal.now() - Date.parse(v.since) < watch.alertMs) continue;
    st[watch.flagKey] = true;
    log.warn(watch.message, {
      sessionId, projectId: st.projectId, engineReason: st.engineReason || null, since: v.since
    });
  }
}

/**
 * The stall evidence `/api/server-info` reports (#1978, widened #3586, #4240):
 * live sessions whose wake verdict has held at or past that verdict's own
 * {@link STALL_WATCH} threshold, and the oldest of them across
 * every watched class. Derived from the verdicts the monitor already keeps,
 * so it stands exactly as long as the condition does, with no timer of its
 * own, and it never injects, sends or asks anything.
 * @param {number} [now] - Server time.
 * @returns {{count: number, oldest: {sessionId: number, project: (string|null), engineReason: (string|null), ageMinutes: number, since: string, reasonCode: string, meaning: string}}|null}
 */
function wakeStallSummary(now = _internal.now()) {
  const stalled = [];
  for (const [sessionId, st] of _sessions) {
    const v = st.verdict;
    const watch = v ? STALL_WATCH[v.reason] : null;
    if (!watch) continue;
    const age = now - Date.parse(v.since);
    if (!(age >= watch.alertMs)) continue;
    stalled.push({ sessionId, st, age, since: v.since, reasonCode: v.reason });
  }
  if (stalled.length === 0) return null;
  stalled.sort((a, b) => b.age - a.age);
  const o = stalled[0];
  let project = null;
  try {
    const p = o.st.projectId != null ? _internal.getProject(o.st.projectId) : null;
    project = p ? p.name : null;
  } catch (err) {
    log.warn('medusa-wake: could not name the stalled session\'s project', { sessionId: o.sessionId, error: err.message });
  }
  return {
    count: stalled.length,
    oldest: {
      sessionId: o.sessionId, project, engineReason: o.st.engineReason || null,
      ageMinutes: Math.floor(o.age / 60000), since: o.since, reasonCode: o.reasonCode, meaning: peerReasonMeaning(o.reasonCode)
    }
  };
}

/**
 * Stamp a session's verdict. `since` marks when this reason began and survives
 * repeat observations of it; `observedAt` moves on every tick, so a reader can
 * tell a verdict the monitor re-confirmed a moment ago from one it has not
 * looked at since.
 *
 * A gate that returned no code is a defect in this file, and it is said out
 * loud: one warning when a session ENTERS `unclassified`, never one per tick
 * while it stays there (the monitor runs every five seconds, and a line per
 * tick would bury the one that names the session).
 * @param {object} st - Per-session monitor state.
 * @param {string} reason - The code `_judgeSession` returned.
 * @param {string|number} [sessionId] - The session judged, for the log line.
 * @returns {void}
 */
function _noteVerdict(st, reason, sessionId) {
  const now = new Date(_internal.now()).toISOString();
  const code = typeof reason === 'string' && reason ? reason : 'unclassified';
  _observeWakeBlock(st, code);
  const previous = st.verdict ? st.verdict.reason : null;
  if (code === 'unclassified' && previous !== 'unclassified') {
    log.warn('medusa-wake: a gate returned no reason code — senders see `unclassified` for this session', {
      sessionId, returned: reason === undefined ? String(reason) : JSON.stringify(reason)
    });
  }
  const since = previous === code ? st.verdict.since : now;
  st.verdict = { reason: code, since, observedAt: now };
}

/**
 * Which startup hold to report for a session whose launch has not admitted
 * it to ordinary task work (#3578). `startup-not-ready` keeps meaning "still
 * starting -- waiting fixes it"; two holds waiting never fixes get their own
 * codes so a sender is told who has to act:
 *
 *  - `startup-control-held`: the lane's control assignment is HELD (or
 *    STOPPED). The kickoff and the unready nudge are refused as pane writes
 *    (#1861), so the launch cannot attest READY until the hold is released --
 *    and this monitor types nothing into it either. Reported FIRST when it
 *    coexists with a model blocker: the release is the step that lets the
 *    ordinary unready retry and the model recheck run at all.
 *  - `startup-model-unverified`: the reconcile window has closed and the
 *    launch's model was never observed, or another model was; an Operator
 *    re-verify, or in the second case a relaunch, is what clears it.
 *
 * Both reads are server-owned facts behind lazy `_internal` seams. A seam
 * that throws falls back to `startup-not-ready` with a log -- never to a
 * hard-blocker the monitor did not actually observe.
 * @param {{id: number, name: string}} project - The session's project row.
 * @param {object} session - The session being judged.
 * @param {object|null} sequence - Its launch sequence row, or null.
 * @param {object} st - Per-session monitor state.
 * @returns {'startup-control-held'|'startup-model-unverified'|'startup-not-ready'}
 */
function _startupHoldReason(project, session, sequence, st) {
  try {
    const blocking = _internal.controlBlocking(project.id);
    if (blocking && blocking.blocked) return 'startup-control-held';
  } catch (err) {
    log.warn('medusa-wake: control state unreadable — reporting the plain startup hold', {
      sessionId: session.id, project: project.name, error: err.message
    });
    return 'startup-not-ready';
  }
  return (sequence && _modelAdmissionHold(session, sequence, st)) || 'startup-not-ready';
}

/**
 * When to ask again about a hold no tick can clear, after an answer to it.
 * @param {{code: (string|null), repeats: number}|null|undefined} kept - The last answer.
 * @param {string|null} code - The new one: the hold's code, or null when nothing holds.
 * @returns {{code: (string|null), repeats: number, askAt: number}}
 */
function _standingAnswer(kept, code) {
  const last = STANDING_HOLD_MS.length - 1;
  const repeats = kept && kept.code === code ? kept.repeats + 1 : 0;
  return { code, repeats, askAt: _internal.now() + STANDING_HOLD_MS[code === null ? last : Math.min(repeats, last)] };
}

/**
 * Whether a kept answer still speaks. One dated further ahead than any step
 * reaches was kept before the clock was set back, and does not.
 * @param {{askAt: number}|null|undefined} kept
 * @returns {boolean}
 */
function _stillStands(kept) {
  const left = kept ? kept.askAt - _internal.now() : 0;
  return left > 0 && left <= STANDING_HOLD_MS[STANDING_HOLD_MS.length - 1];
}

/**
 * The wake code of a model admission block, as `sessions.injectCommand` and
 * `startupReadiness` name it; null for anything that is not one.
 * @param {string|null|undefined} block
 * @returns {'startup-model-unverified'|'startup-not-ready'|null}
 */
function _modelHoldCode(block) {
  if (block === 'model-unverified') return 'startup-model-unverified';
  return block === 'model-verification-pending' ? 'startup-not-ready' : null;
}

/**
 * Whether the model check holds a session (#4240). `sessions.injectCommand`
 * refuses every line typed into such a session, whether or not its launch is
 * READY, so there is no point in reading its pane or trying.
 *
 * The answer is kept for a {@link STANDING_HOLD_MS} step and not asked for on
 * every tick: while a model has never been observed, asking can read the
 * engine's own files. A launch that turns READY is asked about at once. A hold
 * that begins in between is still refused where the nudge is typed, and an
 * admission that cannot be read is left to that refusal.
 * @param {object} session - The session being judged.
 * @param {object} sequence - Its launch sequence row.
 * @param {object} st - Per-session monitor state.
 * @returns {'startup-model-unverified'|'startup-not-ready'|null}
 */
function _modelAdmissionHold(session, sequence, st) {
  const kept = st.modelHold && st.modelHold.readyAt === sequence.readyAt ? st.modelHold : null;
  if (_stillStands(kept)) return kept.code;
  let block = null;
  try {
    const readiness = _internal.startupReadiness(sequence);
    block = readiness ? readiness.blocker : null;
  } catch (err) {
    log.warn('medusa-wake: model admission unreadable; it holds nothing by itself', { sessionId: session.id, error: err.message });
  }
  st.modelHold = { ..._standingAnswer(kept, _modelHoldCode(block)), readyAt: sequence.readyAt };
  return st.modelHold.code;
}

/** The engine's answer while its server runs on another version than the launch. */
const VERSION_MISMATCH = Object.freeze({ channel: 'present', state: 'unknown', reasonCode: 'version-mismatch' });

/** What `_engineActivity` says when it has no current answer, which is no answer about the version. */
const NO_CURRENT_ANSWER = Object.freeze(new Set(['not-yet-observed', 'observation-stale']));

/**
 * The engine's activity, asked for at {@link STANDING_HOLD_MS} steps while its
 * server is on another version than the launch: only a relaunch changes that
 * (#4240). The answer to a question arrives a tick after it, so the hold stands
 * until then, but no longer than one more step.
 * @param {object} session - The session being judged.
 * @param {object} project - Its project.
 * @param {object} st - Per-session monitor state.
 * @returns {{channel: string, state?: string, reasonCode?: string, version?: string}}
 */
function _engineAnswer(session, project, st) {
  const kept = st.versionHold;
  if (_stillStands(kept)) return VERSION_MISMATCH;
  const engine = _engineActivity(session, project, st);
  if (engine.reasonCode === VERSION_MISMATCH.reasonCode) {
    st.versionHold = _standingAnswer(kept, VERSION_MISMATCH.reasonCode);
    return engine;
  }
  const late = kept ? _internal.now() - kept.askAt : -1;
  if (NO_CURRENT_ANSWER.has(engine.reasonCode) && late >= 0 && late < STANDING_HOLD_MS[STANDING_HOLD_MS.length - 1]) return VERSION_MISMATCH;
  st.versionHold = null;
  return engine;
}

/**
 * Gate one session (transport → engine → pref → listener → fresh mail → idle
 * debounce), then inject the nudge and advance the watermark.
 * @param {object} session - A `store.sessions.listLiveAll()` record.
 * @param {object} st - Per-session monitor state.
 * @param {object|null} [read] - How the pane is read (#2086). Absent, it is
 *   read synchronously through the `capturePane` and `cursorInfo` seams.
 *   `{async: true}` starts a non-blocking read and returns
 *   `pane-read-started`. `{prefetched}` is that read's answer: the whole gate
 *   chain runs again from the top, so whatever changed while tmux was being
 *   asked is judged as it is now, and only the pane read itself is reused.
 * @returns {string} The reason code for what this tick observed — the vocabulary
 *   `peerReachability` hands a sender.
 */
function _judgeSession(session, st, read = null) {
  st.wakeSample = null;
  const sessionId = session.id;
  // This look came through a read that did not hold the thread; its nudge must not either.
  const async = Boolean(read && read.prefetched);
  // #3830: an answered decision this look is about, instead of mail. Set only
  // once no fresh mail is waiting, so everything recorded about mail below is
  // skipped while it is set.
  let resume = null;
  let launchId = null;
  let sequence = null;

  /**
   * Record what became of the nudge for the session's current inbox edge (#792).
   *
   * Two rules keep this a ledger of EVENTS rather than of polling. First, it
   * records a transition: the monitor runs on a timer, so a row per tick would
   * bury the one moment that matters and blow through retention within an hour.
   * Second, it records only when there is mail to miss — a session with an empty
   * inbox has not been failed by anything, and rows saying so would drown the
   * ones that mean something.
   *
   * Non-throwing by design, for the same reason the rules ledger is: an audit
   * write must never be the reason a nudge does not happen.
   *
   * @param {string} outcome - One of `nudged` | `skipped` | `failed`.
   * @param {string} channel - Delivery channel, or `none` when never attempted.
   * @param {string|null} reason - Why not; required unless nudged.
   * @returns {void}
   */
  function record(outcome, channel, reason) {
    if (resume) return; // the look is about a decision, not about any mail
    let status;
    try {
      status = _internal.getStatus(sessionId);
    } catch {
      return; // no identity, nothing to say about its mail
    }
    if (!status || status.unread === 0) return;

    let key;
    try {
      key = _newestKey(_readInbox(sessionId));
    } catch {
      key = null;
    }
    if (key === null) return;

    const stamp = `${key}|${outcome}|${reason || ''}`;
    if (st.lastRecorded === stamp) return;
    st.lastRecorded = stamp;

    try {
      _internal.recordDelivery({
        sessionId,
        projectId: session.projectId ?? null,
        workspaceId: status.workspaceId || null,
        messageKey: key,
        unread: status.unread,
        channel,
        outcome,
        skipReason: reason || undefined
      });
    } catch (err) {
      log.warn('medusa-wake: failed to record a delivery outcome', {
        sessionId, outcome, error: err.message
      });
    }
    // #1839: the same verdict on each exchange the wake is about. A nudge is
    // recorded where it is made, with its nonce.
    if (outcome !== 'nudged') _wakeFact(sessionId, status.workspaceId, 'wake_blocked', outcome === 'failed' ? 'inject-failed' : reason);
  }


  // Transport + engine gates (#560 — engine-aware): a live tmux pane and a
  // known wake profile for the session's engine. webui has no pane; an
  // unprofiled engine has no live-captured idle signature to type against
  // safely. Logged once per session so an unsupported-but-opted-in session is
  // never a silent no-op.
  //
  // The level is fixed at info rather than derived from `settingDisposition`
  // the way `engines.reportMissingConfigCarrier` derives its own, and that is
  // deliberate: this gate runs BEFORE the opt-in read below, so the provenance
  // the level would come from — whether the operator actually set
  // `medusaWake` — is not known here, and loading every unprofiled session's
  // project config on every five-second tick to find out is a cost this gate
  // exists to avoid. ADR 0013's operator-facing half is met by the settings
  // modal, which reads the same disposition; the log is for after the fact.
  const profile = _resolveWakeProfiles()[session.engineId];
  if (session.sessionMode === 'webui' || !session.tmuxSession || !profile) {
    if (!st.skipLogged) {
      st.skipLogged = true;
      log.info('medusa-wake: session skipped (unsupported transport or unprofiled engine)', {
        sessionId, sessionMode: session.sessionMode, engineId: session.engineId
      });
    }
    const why = session.sessionMode === 'webui' ? 'no-pane' : 'unprofiled-engine';
    record('skipped', 'none', why);
    return why;
  }

  // A session that has ended — never nudge it. This fires on the race where a
  // session ends between the roster read and this scan; `listLiveAll` returns
  // only live rows, so it is not the ordinary path.
  //
  // It is NOT the mid-wrap guard. It used to be one, back when a wrapping
  // session held its own status; a session now holds `active` for the whole of
  // its wrap, and the wrap gate below is what keeps this monitor from typing
  // into a pane the pipeline is driving.
  // Lazily required like every other store reference in this file — the
  // module-level requires are deliberately absent to keep the store graph
  // out of anyone who requires the wake monitor.
  if (session.status && session.status !== require('./store').SESSION_STATUS.ACTIVE) {
    st.idleTicks = 0;
    record('skipped', 'none', `session-${session.status}`);
    return `session-${session.status}`;
  }

  // Who is being scanned decides two things and nothing else: where the opt-in
  // is read from, and how the nudge is delivered. Every gate between — listener
  // state, fresh mail, the idle verdict, the debounce — is identical, because
  // the safety property those gates protect (never type into a busy pane) does
  // not care whose pane it is.
  //
  // The Master carries its opt-in ON the record (`lib/master.js#masterWakeRecord`
  // reads it from global config) because it has no project config to load; a
  // project session's lives in its project config, read here.
  let project = null;
  let optedIn;
  // #2402: hoisted so the reply-guidance override (below, near the real nudge)
  // and the non-actionable-notice suppression (below, at the fresh-mail gate)
  // can both read it; stays null for the Master, which has no project config.
  let projConfig = null;
  if (session.isMaster) {
    optedIn = session.medusaWake === true;
  } else {
    project = _internal.getProject(session.projectId);
    if (!project) { st.idleTicks = 0; record('skipped', 'none', 'no-project'); return 'no-project'; }

    // Never type into a pane while the registry reports a wrap live over it.
    // The at-prompt and debounce gates below make a collision unlikely, not
    // impossible: a wrap pauses between steps, and a pane that looks at rest
    // there is exactly the shape this monitor acts on. The registry is the only
    // thing that knows a wrap is running — it is process-local module state in
    // this same process, and it is what replaced the session status that used
    // to carry this.
    //
    // A registry read that throws must not cost the tick: the gate's job is to
    // withhold a nudge, and an unreadable registry is a reason to withhold it,
    // not a reason to send one.
    let wrapRunning;
    try {
      wrapRunning = _internal.wrapRunning(project.name);
    } catch (err) {
      log.warn('medusa-wake: wrap-run registry unreadable — holding the nudge', {
        sessionId, project: project.name, error: err.message
      });
      wrapRunning = true;
    }
    if (wrapRunning) {
      st.idleTicks = 0;
      record('skipped', 'none', 'wrap-running');
      return 'wrap-running';
    }
    // #1321 — the one-shot stale-wrap warning is NOT recorded here. `wrapRunning`
    // reading false for a STALE run only means this ONE gate did not withhold
    // the nudge; rotation, opt-in, the listener, fresh mail and the idle
    // debounce all still can, and each of those runs after this point. Warning
    // here would be speculative — exactly what `warnStale`'s own contract
    // forbids (PRR-A, PR #2646 review) — and the one-shot latch would then
    // suppress the warning on the LATER tick that actually nudges. The real
    // call site is beside the real nudge, below.
    // Never type into a coordinator in managed context rotation (#2032): the
    // rotation types its own /clear and delivers its own re-entry turn, and
    // mail that arrives meanwhile is the replacement context's to reconcile.
    // Once its resume receipt is accepted the rotation closes and this gate
    // opens; a newer inbox edge is then nudged once like any other. An
    // unreadable rotation record withholds the nudge, as the wrap gate does.
    let rotating;
    try {
      rotating = _internal.rotationOpen(project.id);
    } catch (err) {
      log.warn('medusa-wake: rotation record unreadable — holding the nudge', {
        sessionId, project: project.name, error: err.message
      });
      rotating = true;
    }
    if (rotating) {
      st.idleTicks = 0;
      record('skipped', 'none', 'coordinator-rotating');
      return 'coordinator-rotating';
    }
    // Inside the project branch, so the Master gets no wrap gate. Correct while
    // the Master has no wrap of its own to run; if it ever gains one, this gate
    // has to move above the Master/project split with a key the registry knows.

    // #1633: a launch still short of READY has not been admitted to ordinary
    // task work — hold the nudge the same way the rotation and wrap gates do,
    // so a session is not woken onto new mail before its startup sequence
    // attests. Every project session is read here, not just the ones with a
    // native observer channel: the admission gate is about the session's
    // launch, not about how its engine happens to be observed.
    //
    // This mirrors `lib/sessions.js#activeStartupReadiness` exactly (R3,
    // #1633 revision): a session with no sequence bound at all holds the
    // nudge too, not as nothing to wait on — every launch binds one at
    // start, so a bare session is never a healthy ready one. Reported as the
    // same `startup-not-ready` code the other two holds below use, not a
    // code of its own: from a sender's perspective all three are the same
    // thing — the session's startup has not yet admitted it to ordinary task
    // work — and `lib/medusa-delivery-disposition.js` already classifies
    // that code `actionable`/`wait`. A `not-applicable` sequence still holds
    // the nudge while its preflight reports an uncleared damaged handoff, the
    // same predicate the recovery-clear route gates on
    // (`lib/launch-recovery-clear.js`), so wake and the recovery UI can never
    // disagree about whether it is still damaged.
    try {
      sequence = _internal.launchSequence(sessionId);
    } catch (err) {
      log.warn('medusa-wake: launch sequence unreadable — holding the nudge', {
        sessionId, project: project.name, error: err.message
      });
      sequence = { applicability: 'applicable', readyAt: null };
    }
    launchId = (sequence && sequence.launchId) || null;
    if (!sequence) {
      st.idleTicks = 0;
      // Spelled as an inline literal map on one line, not a bare call: the
      // vocabulary test derives every code this function can return from its
      // return sites' single-line `const` definitions, and must keep seeing
      // all three (#3578).
      const startupHold = { 'startup-control-held': 'startup-control-held', 'startup-model-unverified': 'startup-model-unverified' }[_startupHoldReason(project, session, sequence, st)] || 'startup-not-ready';
      record('skipped', 'none', startupHold);
      return startupHold;
    }
    if (sequence.applicability === 'applicable' && !sequence.readyAt) {
      st.idleTicks = 0;
      // Spelled as an inline literal map on one line, not a bare call: the
      // vocabulary test derives every code this function can return from its
      // return sites' single-line `const` definitions, and must keep seeing
      // all three (#3578).
      const startupHold = { 'startup-control-held': 'startup-control-held', 'startup-model-unverified': 'startup-model-unverified' }[_startupHoldReason(project, session, sequence, st)] || 'startup-not-ready';
      record('skipped', 'none', startupHold);
      return startupHold;
    }
    if (sequence.applicability === 'not-applicable' && _internal.isNotApplicableDamagedHandoff(sequence)) {
      st.idleTicks = 0;
      // Spelled as an inline literal map on one line, not a bare call: the
      // vocabulary test derives every code this function can return from its
      // return sites' single-line `const` definitions, and must keep seeing
      // all three (#3578).
      const startupHold = { 'startup-control-held': 'startup-control-held', 'startup-model-unverified': 'startup-model-unverified' }[_startupHoldReason(project, session, sequence, st)] || 'startup-not-ready';
      record('skipped', 'none', startupHold);
      return startupHold;
    }

    // Opt-in gate: the wake spends a turn — explicit `medusaWake: true` only.
    try {
      projConfig = _internal.loadProjectConfig(project.path);
    } catch (err) {
      // Unreadable config — treat as opted out this tick, but never silently:
      // log once per session (the module's no-silent-skip discipline).
      if (!st.configWarnLogged) {
        st.configWarnLogged = true;
        log.warn('medusa-wake: project config unreadable — treating as opted out', {
          sessionId, project: project.name, error: err.message
        });
      }
      st.idleTicks = 0;
      record('skipped', 'none', 'config-unreadable');
      return 'config-unreadable';
    }
    optedIn = Boolean(projConfig) && projConfig.medusaWake === true;
  }
  // The most consequential skip in the file: a session sitting on unread mail
  // that nothing will ever tell it about, because the wake is off. Silent until
  // #792, and indistinguishable from an empty inbox from anywhere outside.
  if (!optedIn) { st.idleTicks = 0; record('skipped', 'none', 'wake-not-opted-in'); return 'wake-not-opted-in'; }

  // Listener + fresh-mail gates. The two non-nudge outcomes are distinct:
  // HOLD (listener not `listening`) vs CONSUME (inbox read). The listener
  // preserves inbox/unread across a reconnect, so a tick landing in a
  // `connecting`/`error` backoff window must NOT advance the watermark — the
  // pending wake fires once the listener is back (Critic cumulative WARNING,
  // 2026-07-11). Only a genuinely-read inbox (`unread === 0`) consumes the edge.
  const status = _internal.getStatus(sessionId);
  if (status.state !== 'listening') {
    st.idleTicks = 0;
    record('skipped', 'none', `listener-${status.state}`);
    return `listener-${status.state}`; // hold — watermark untouched, wake survives the reconnect window
  }
  if (status.unread === 0) {
    // Nothing pending: keep the watermark at the inbox edge so only a FUTURE
    // arrival nudges (a backlog the operator/agent already read never fires).
    st.lastNudgedKey = _newestKey(_readInbox(sessionId));
    st.contextCleared = false;
    // #3536 R2 (Arc A-V6811-3660-DIAG-1): the mail edge this episode's
    // diagnostic sig belongs to is gone, so a LATER edge that happens to hit
    // the identical not-at-rest cause is a new incident, not a repeat --
    // never suppressed by a signature from mail that has since been cleared.
    // An answered decision waiting here (#3830) is an episode of its own, and
    // its streak and signature are kept while it is the thing being judged.
    resume = _dueDecision(sessionId, launchId, project, st);
    if (!resume) {
      st.idleTicks = 0;
      st.notAtRestDiagnosticSig = null;
      return 'no-mail';
    }
  }
  const inbox = _readInbox(sessionId);
  const newest = _newestKey(inbox);
  if (!resume && newest === null) {
    // An unread count with nothing in the inbox to read: the listener's own
    // view is that there is no mail here, so that is what is reported.
    resume = _dueDecision(sessionId, launchId, project, st);
    if (!resume) {
      st.idleTicks = 0;
      st.notAtRestDiagnosticSig = null; // same no-mail boundary as above
      return 'no-mail';
    }
  }
  // Projects opt in to skipping routine notices. Admin-PM's wake record
  // already carries its resolved preference (on by default, #4456).
  // Sender-requested noWake applies independently. Check the whole inbox
  // so even an older actionable message still gets a wake.
  const nonActionableSuppressed = session.isMaster
    ? session.suppressNonActionableWakes === true
    : Boolean(projConfig && projConfig.suppressNonActionableWakes === true);
  if (!resume && inbox.every((entry) => _isNoWakeEntry(entry)
      || _hostMail(entry, session, status.workspaceId)
      || (nonActionableSuppressed && _isNonActionableSystemNotice(entry)))) {
    st.lastNudgedKey = newest;
    record('skipped', 'none', 'non-actionable-notice-only');
    resume = _dueDecision(sessionId, launchId, project, st);
    if (!resume) {
      st.idleTicks = 0;
      return 'non-actionable-notice-only';
    }
  }
  // #3830: the context that was told about this mail is gone, so whatever it
  // was told is no evidence that the new one knows. The mail is still
  // unhandled, so the edge is nudged once more, through every gate below.
  if (!resume && st.contextCleared) st.lastNudgedKey = null;
  // #1839: the watermark is in memory and a restart loses it. When the durable
  // record shows every message in the inbox already read or already nudged,
  // the edge is the recipient's, whatever this process remembers. Asked by
  // each message's own id (#2086): the Hub redelivers mail that was fetched
  // and never marked handled, and a restart is not a reason to nudge for it.
  if (!resume && !st.contextCleared && newest !== st.lastNudgedKey) {
    try {
      if (_internal.alreadyAttempted(status.workspaceId, inbox.map(_recordId))) st.lastNudgedKey = newest;
    } catch (err) {
      log.warn('medusa-wake: could not read durable wake attempts; judging from memory', { sessionId, error: err.message });
    }
  }

  // #1839: an owned edge in observe-only mode runs the gates below to record
  // what they find, and never injects.
  let observeOnly = false;
  if (!resume && newest === st.lastNudgedKey) {
    // #1839: already nudged for this edge, so the agent owns it now, unless
    // the watchdog has re-armed it on a durable trigger (a negative receipt,
    // or a readiness change recorded after the attempt). A re-armed edge goes
    // back through every gate below; nothing here injects directly.
    let rearmed = false;
    let watching = false;
    try {
      rearmed = _internal.rearmDue(status.workspaceId);
      watching = !rearmed && _internal.awaitingReadiness(status.workspaceId);
    } catch (err) {
      log.warn('medusa-wake: could not read re-arm state; treating the edge as owned', { sessionId, error: err.message });
    }
    if (!rearmed) resume = _dueDecision(sessionId, launchId, project, st);
    if (rearmed) {
      st.lastNudgedKey = null;
    } else if (resume) {
      // #3830: the mail edge is owned, and an answered decision is not. The
      // gates below judge the pane for the decision; the edge waits its turn.
    } else if (watching) {
      // The attempt is unsettled: keep judging the pane so an ineligible to
      // eligible change after the nudge is recorded durably.
      observeOnly = true;
    } else {
      st.idleTicks = 0;
      _noteAwaitingRead(sessionId, status.workspaceId);
      return 'nudged';
    }
  }

  // A launch that is READY can still be held for its model, and then nothing
  // may be typed into it (#4240). Named here, before the engine and the pane
  // are asked: no look at either would change it.
  if (project) {
    const modelHold = { 'startup-model-unverified': 'startup-model-unverified', 'startup-not-ready': 'startup-not-ready' }[_modelAdmissionHold(session, sequence, st)] || null;
    if (modelHold) {
      st.idleTicks = 0;
      if (observeOnly) {
        _wakeFact(sessionId, status.workspaceId, 'wake_blocked', modelHold);
        return 'nudged';
      }
      record('skipped', 'none', modelHold);
      return modelHold;
    }
  }

  // What the engine's own protocol says (#1628), for an engine MEANT to be
  // judged that way — its profile names an adapter that can observe it. For
  // such an engine the pane's at-rest marker is not trusted on its own: it has
  // been measured reading at rest on transcript prose that merely quotes it.
  // Only a fresh, identity-bound `idle` goes on to the pane gate below, where
  // it excuses the at-rest marker and nothing else; every other answer holds.
  // One of those is `held`: the thread is idle and the engine's own config
  // says the folder is not trusted. It is named before the settling hold,
  // which it neither starts nor resets, because it is the reason that lasts.
  // Asked only here — a live, opted-in session with fresh mail — so a quiet
  // fleet costs no socket traffic. Every other engine skips this block and
  // keeps the pane gate exactly as it was.
  let engineIdle = false;
  // The engine version the channel proved, when its idle answer named one: the
  // pane gate reads what that exact version draws below its composer.
  let engineVersion = null;
  if (_declaresObserver(session.engineId)) {
    // The Master has no project and so no launch channel: nothing it can do
    // restores one, and its code says so rather than advising a relaunch.
    const engine = session.isMaster ? { channel: 'none-possible' } : _engineAnswer(session, project, st);
    const engineCode = engine.channel === 'none-possible' ? 'master-engine-unobserved'
      : engine.channel === 'absent' ? 'engine-channel-absent'
        : engine.state === 'busy' ? 'engine-thread-busy'
          : engine.state === 'held' && engine.reasonCode === 'folder-untrusted' ? 'engine-folder-untrusted'
            : engine.state === 'unknown' && engine.reasonCode === 'version-mismatch' ? 'engine-version-mismatch'
              : engine.state !== 'idle' ? 'engine-thread-unknown'
                : _threadSettling(st) ? 'engine-thread-settling'
                  : null;
    _noteEngineReason(st, sessionId, engine.reasonCode || null);
    if (engineCode) {
      st.idleTicks = 0;
      if (observeOnly) {
        _wakeFact(sessionId, status.workspaceId, 'wake_blocked', engineCode);
        return 'nudged';
      }
      record('skipped', 'none', engineCode);
      return engineCode;
    }
    engineIdle = true;
    engineVersion = typeof engine.version === 'string' ? engine.version : null;
  }

  // A pane whose last read was slow is left alone until its backoff passes
  // (#2086). The hold comes before the read and judges nothing, so it can only
  // delay a nudge: the session passes every gate below on the tick that reads
  // it. The idle streak ends here, because a tick that did not look at the
  // pane is not an observation of it.
  if (st.paneBackoffUntil && _internal.now() < st.paneBackoffUntil) {
    st.idleTicks = 0;
    if (observeOnly) {
      _wakeFact(sessionId, status.workspaceId, 'wake_blocked', 'pane-read-backoff');
      return 'nudged';
    }
    record('skipped', 'none', 'pane-read-backoff');
    return 'pane-read-backoff';
  }

  // Idle gate + debounce.
  // Observation-only scans follow an already attempted wake. Neither they
  // nor decisions or routine notices prove an undelivered message.
  const sample = resume || observeOnly ? null : {
    anchor: _wakeAnchor(inbox, st.lastNudgedKey),
    engineId: session.engineId,
    target: _wakeTarget(session, launchId, status.workspaceId)
  };
  const pending = read?.prefetched?.wakeSample;
  if (read?.prefetched && (pending?.target !== sample?.target || pending?.anchor !== sample?.anchor)) {
    st.wakeWait = null;
  } else {
    st.wakeSample = sample;
  }
  let cap;
  let cursor = null;
  let captureFailed = false;
  let slowRead = false;
  if (read && read.prefetched) {
    // The answer to a non-blocking read this session started. It was read for
    // the session and workspace named on it; a different workspace now means
    // the pane belongs to someone else's mail, and the read is discarded.
    const got = read.prefetched;
    slowRead = _notePaneRead(st, got.ms, got.timedOut);
    if (got.workspaceId !== (status.workspaceId || null)) {
      st.idleTicks = 0;
      return 'pane-read-stale';
    }
    captureFailed = Boolean(got.error);
    cap = got.cap;
    cursor = got.cursor || null;
    // An answer that follows the last one too closely does not extend the
    // streak: it becomes the first observation of a new one.
    if (!captureFailed && got.answeredAt != null) {
      if (st.lastPaneAnswerAt != null && got.answeredAt - st.lastPaneAnswerAt < MIN_OBSERVATION_GAP_MS) st.idleTicks = 0;
      st.lastPaneAnswerAt = got.answeredAt;
    }
  } else if (read && read.async) {
    _beginPaneRead(session, st, status.workspaceId || null, read.prompt === true);
    // The literal, so the vocabulary guard can read this site. It is the value of PANE_READ_STARTED.
    return 'pane-read-started';
  } else {
    const readStartedAt = _clockMs();
    try {
      cap = _internal.capturePane(session.tmuxSession, { lines: TMUX_TAIL_LINES });
    } catch {
      captureFailed = true;
    }
    if (!captureFailed) {
      // Best-effort: a pane that cannot report a cursor still gets judged, just by
      // the weaker text check. Never fatal — a nudge must not be lost to a tmux
      // query that failed while the pane itself captured fine.
      try {
        cursor = _internal.cursorInfo(session.tmuxSession);
      } catch (err) {
        if (!st.cursorWarnLogged) {
          st.cursorWarnLogged = true;
          log.warn('medusa-wake: cursor probe failed — falling back to the text prompt check', {
            sessionId, error: err.message
          });
        }
      }
    }
    const endedAt = _clockMs();
    slowRead = _notePaneRead(st, readStartedAt === null || endedAt === null ? null : endedAt - readStartedAt, false);
  }
  if (captureFailed) {
    st.idleTicks = 0; // pane vanished mid-poll (session dying) — prune pass drops it
    if (observeOnly) {
      _wakeFact(sessionId, status.workspaceId, 'wake_blocked', 'pane-capture-failed');
      return 'nudged';
    }
    record('skipped', 'none', 'pane-capture-failed');
    return 'pane-capture-failed';
  }
  // A read that answered, slowly. What it returned is seconds old, so it is no
  // observation of the pane: nothing is assessed, the idle streak ends, and
  // the backoff `_notePaneRead` just set is what the session reports.
  if (slowRead) {
    st.idleTicks = 0;
    if (observeOnly) {
      _wakeFact(sessionId, status.workspaceId, 'wake_blocked', 'pane-read-backoff');
      return 'nudged';
    }
    record('skipped', 'none', 'pane-read-backoff');
    return 'pane-read-backoff';
  }
  // Whether a turn is in flight is answered by the transcript MOVING, not by a
  // marker string (#1114). Claude's `busyMarker` stopped rendering on an
  // ordinary turn, and measurement found no string that separates the states:
  // mid-stream the spinner is absent, the bare prompt is present and the status
  // rows match a resting pane exactly. A working session writes; a resting one
  // does not. The digest excludes the composer and status rows, which the
  // engine rotates on its own while idle.
  //
  // #3621: how long THIS channel/launch's idle answer has held, for
  // `_paneTurnInFlight`'s own stale-frame escape. `st.engineIdleSince` is
  // only trustworthy for the exact channel `_engineActivity` just set
  // `st.engineKey` to above -- a fresher channel (a relaunch) starts this
  // at null, same as `engineIdle` itself starting false for it.
  const engineIdleForMs = engineIdle && st.engineIdleSince && st.engineIdleSince.key === st.engineKey
    ? _internal.now() - st.engineIdleSince.at
    : null;
  const assessed = assessSessionIdle({
    lines: cap.lines || [], profile, cursor,
    prevDigest: st.paneDigest, idleTicks: st.idleTicks,
    ticksRequired: _internal.idleTicksRequired(),
    engineIdle,
    ...(engineVersion ? { engineVersion } : {}),
    ...(Number.isFinite(engineIdleForMs) ? { engineIdleForMs } : {})
  });
  st.paneDigest = assessed.digest;
  st.idleTicks = assessed.idleTicks;
  if (!assessed.idle) {
    // `at-prompt` here means the gates passed but the streak is short — that is
    // a hold, not a skip, and recording it would spam the ledger every tick.
    const code = assessed.reason === 'pane-writing' ? 'pane-writing' : `pane-${assessed.reason}`;
    // Structured diagnostic (#3536 item 2): the durable `record()` call below
    // carries only the bare code string, which collapsed a real live incident
    // (#3536's own "53 pane-not-at-rest, 0 nudged" observation) down to
    // nothing a later session could act on. Logged once per distinct
    // diagnostic signature, not every tick, the same one-shot-until-changed
    // shape as `st.skipLogged`/`st.cursorWarnLogged` elsewhere in this file —
    // a long stall would otherwise spam identical lines every tick interval.
    if (code === 'pane-not-at-rest') {
      const diagnostic = _notAtRestDiagnostic(cap.lines || [], profile, engineIdle);
      const sig = JSON.stringify(diagnostic);
      if (st.notAtRestDiagnosticSig !== sig) {
        st.notAtRestDiagnosticSig = sig;
        log.info('medusa-wake: pane-not-at-rest diagnostic', {
          sessionId, engineId: session.engineId, isMaster: session.isMaster === true, ...diagnostic
        });
      }
    } else {
      st.notAtRestDiagnosticSig = null;
    }
    if (observeOnly) {
      // The owned edge's ledger row stays `nudged`; the verdict goes on the exchanges.
      if (assessed.reason !== 'at-prompt') _wakeFact(sessionId, status.workspaceId, 'wake_blocked', code);
      return 'nudged';
    }
    if (assessed.reason !== 'at-prompt') {
      record('skipped', 'none', code);
    } else if (!resume) {
      // #1839: waiting only on the streak is pending, not blocked.
      _wakeFact(sessionId, status.workspaceId, 'wake_pending', code);
    }
    // `pane-at-prompt` is reported to a sender, though never ledgered: every
    // gate passed and the nudge is waiting only on the debounce streak.
    return code;
  }

  // #3536 R1 (Arc A-V6811-3660-DIAG-1): reaching here means the streak
  // completed -- the pane genuinely recovered to at-rest, not merely one
  // quiet sample -- so any not-at-rest diagnostic sig from before this
  // recovery belongs to an episode that has now ended. A LATER stall that
  // happens to hit the identical signature is a new incident, not a repeat.
  st.notAtRestDiagnosticSig = null;

  if (resume) {
    // #3830: every gate a mail nudge passes has passed, draft protection
    // (Rule #38) included, so the answer is announced.
    if (!resume.watchId) st.idleTicks = 0;
    const typed = resume.watchId
      ? _deliverSettlement(session, project, resume, st)
      : _deliverDecisionResume(session, project, resume, async);
    if (_whenTyped(session, st, typed, (ok) => (ok ? 'nudged' : 'inject-failed'))) return 'pane-read-started';
    if (!typed) return 'inject-failed';
    return 'nudged';
  }

  // Inject into the session we just JUDGED (MED-7Q4C). Addressing by project
  // name alone would let injectCommand re-resolve `getActive` independently, so
  // the nudge could land in a pane this scan never assessed once a project holds
  // more than one live session. The explicit handle keeps judgment and delivery
  // on one session; injectCommand re-checks it is still an active session of
  // this project, so a session that ended mid-tick fails closed rather than
  // misrouting.
  //
  // Watermark advances only on a successful injection so a transient tmux
  // failure retries next tick instead of silently dropping the wake.
  //
  // The Master goes through its own injector rather than `injectCommand`,
  // because that function's ownership check — the addressed session must be an
  // active session OF the named project — is exactly the property the Master
  // cannot satisfy: it belongs to no project. `injectMasterCommand` applies the
  // checks that do transfer (length cap, confirmed-live pane) itself.
  //
  // #1839: the transport is chosen per session (`lib/wake-transports.js`), and
  // each attempt carries its own nonce so a later look at the composer can tell
  // this attempt's text from any other.
  if (observeOnly) {
    // Eligible again after being found ineligible since the nudge: that change
    // is the durable readiness observation a re-arm needs. Nothing is typed.
    // If it was never found ineligible, a continuously idle, empty composer
    // is instead evidence that the prior attempt was not accepted upstream.
    // Only this point in the gate chain may start that clock: a draft, a busy
    // thread, a non-prompt pane, or any other refusal resets it in
    // `_scanSession`, preserving Rule #38 and every existing safety hold.
    st.ownedIdleThisScan = true;
    const now = _internal.now();
    if (st.ownedIdleSince == null) st.ownedIdleSince = now;
    if (now - st.ownedIdleSince >= UNCONFIRMED_IDLE_REARM_MS) {
      try {
        const attemptNonce = _internal.unsettledAttemptNonce(status.workspaceId);
        if (!attemptNonce || (st.lastAttemptNonce && st.lastAttemptNonce !== attemptNonce)) {
          log.warn('medusa-wake: bounded idle recovery refused an unbound negative receipt', {
            sessionId, workspaceId: status.workspaceId, reason: 'attempt-nonce-unproven'
          });
        } else {
          const recorded = _internal.recordWakeFacts(status.workspaceId, 'wake_not_accepted', {
            code: 'idle-unread-after-attempt',
            detail: { recovery: 'bounded-idle-unread', nonce: attemptNonce },
            attemptNonce
          });
          if (recorded > 0) {
            const rearmed = _internal.rearmWorkspace(status.workspaceId);
            log.warn('medusa-wake: bounded recovery recorded an unaccepted unread wake after continuous safe idle', {
              sessionId, workspaceId: status.workspaceId, reason: 'idle-unread-after-attempt', rearmed
            });
          }
        }
      } catch (err) {
        log.warn('medusa-wake: bounded idle recovery could not record or re-arm the wake', {
          sessionId, workspaceId: status.workspaceId, reason: 'idle-unread-after-attempt', error: err.message
        });
      }
      st.ownedIdleSince = now;
    }
    try {
      _internal.noteReadiness(status.workspaceId);
    } catch (err) {
      log.warn('medusa-wake: failed to record a readiness change', { sessionId, error: err.message });
    }
    return 'nudged';
  }
  const label = session.isMaster ? session.name : project.name;
  // #1321 — every gate above has passed and this tick is about to nudge: the
  // one point that is never speculative, unlike the wrap-running check far
  // above (PRR-A, PR #2646 review — a nudge this far along can still only be
  // withheld by the transport itself, which is a delivery failure, not a gate
  // this project's wrap state controls). No-op for the Master, which has no
  // wrap of its own, and a no-op per `warnStale`'s own contract unless the
  // registry actually reports this project's run as stale right now.
  if (project) {
    try {
      _internal.warnStaleWrap(project.name);
    } catch (err) { // prawduct:allow prawduct/broad-except -- a one-shot log must never cost the tick that already decided to nudge
      log.warn('medusa-wake: could not record the stale-wrap one-shot warning', { sessionId, project: project.name, error: err.message });
    }
  }
  const transport = _internal.transportFor(session);
  const nonce = _internal.newNonce();
  // #2402: resolved once, here, rather than inside `_nudgeLine` — `projConfig`
  // is already loaded for the opt-in gate above, and a second load per nudge
  // would be a config read this module otherwise avoids paying twice.
  const replyGuidanceOverride = projConfig ? require('./project-config').resolveReplyGuidance(projConfig).text : null;
  const line = session.isMaster ? _nudgeLineFor(session.apiBase, status.unread) : _nudgeLine(project.name, status.unread, replyGuidanceOverride);
  const clears = st.clearGeneration;
  const sent = transport.deliver({ project, sessionId, line: wakeTransports.withNonce(line, nonce), async }, {
    injectCommand: _internal.injectCommand, injectMaster: _internal.injectMaster, injectMasterAsync: _internal.injectMasterAsync
  });
  const channel = transport.channel;
  st.idleTicks = 0;
  const conclude = (result) => {
    // A model hold that began after it was last asked about: refused before
    // anything was typed, so it is the hold, not a failed injection (#4240).
    const heldNow = { 'startup-model-unverified': 'startup-model-unverified', 'startup-not-ready': 'startup-not-ready' }[result.ok ? null : _modelHoldCode(result.modelAdmission)] || null;
    if (heldNow) {
      st.modelHold = { ..._standingAnswer(st.modelHold, heldNow), readyAt: sequence.readyAt };
      record('skipped', 'none', heldNow);
      return heldNow;
    }
    if (!result.ok) {
      if (session.isMaster && st.wakeSample === sample && sample) {
        if (result.code === 'MASTER_COMPOSER_OCCUPIED') sample.guard = 'unconfirmed';
        if (result.code === 'MASTER_PANE_UNREADABLE') sample.guard = 'unreadable';
        if (result.code === 'MASTER_PANE_BUSY') sample.guard = 'busy';
      }
      log.warn('medusa-wake: nudge injection failed', { project: label, sessionId, error: result.error });
      // #791: an injection that reached the pane and did not land used to leave
      // no trace anywhere, so a broken channel read exactly like a quiet peer.
      record('failed', channel, `inject-failed: ${result.error || 'unknown'}`);
      // The code alone: the error text is tmux's, and a sender needs to know the
      // channel failed, not the local diagnostics of how.
      return 'inject-failed';
    }
    st.lastNudgedKey = newest;
    // A `/clear` that came while the nudge was being typed may have taken it along.
    if (st.clearGeneration === clears) st.contextCleared = false;
    st.lastAttemptNonce = nonce;
    record('nudged', channel, null);
    _wakeFact(sessionId, status.workspaceId, 'wake_attempted', transport.id, { nonce, transport: transport.id });
    _verifyWake(session, transport, nonce, status.workspaceId);
    log.info('medusa-wake: nudged idle session about fresh inbox mail', {
      project: label, sessionId, unread: status.unread
    });
    return 'nudged';
  };
  if (_whenTyped(session, st, sent, conclude)) return 'pane-read-started';
  const heldAtOnce = { 'startup-model-unverified': 'startup-model-unverified', 'startup-not-ready': 'startup-not-ready' }[sent.ok ? null : _modelHoldCode(sent.modelAdmission)] || null;
  if (heldAtOnce) return heldAtOnce;
  if (!sent.ok) return 'inject-failed';
  return 'nudged';
}

/**
 * Conclude a look whose nudge has been typed: at once when the send held the
 * thread, and when it ends when it did not (#4129). Until then the session is
 * not looked at again, and every other session is.
 * @param {object} session - The session record judged.
 * @param {object} st - Its monitor state.
 * @param {*} sent - What the send answered, or the promise of it. That promise does not reject.
 * @param {(result: *) => string} conclude - Records the outcome and names the look's verdict.
 * @returns {boolean} Whether the nudge is still being typed. The verdict is then
 *   stamped when it ends.
 */
function _whenTyped(session, st, sent, conclude) {
  if (!sent || typeof sent.then !== 'function') {
    conclude(sent);
    return false;
  }
  const typing = {};
  st.typing = typing;
  sent.then((result) => {
    if (st.typing === typing) st.typing = null;
    _noteVerdict(st, conclude(result), session.id);
    _noteStall(st, session.id);
  }).catch((err) => {
    log.warn('medusa-wake: the outcome of a nudge could not be noted', { sessionId: session.id, error: err.message });
  });
  return true;
}

/**
 * Monotonic milliseconds for timing a pane read, or null when the clock cannot
 * be read. A scan is never failed by its own measurement.
 * @returns {number|null}
 */
function _clockMs() {
  try {
    const t = _internal.clock();
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/**
 * Account for one session's pane read (#2086): back the session off when the
 * read was slow or timed out, and clear its backoff when it was ordinary.
 * @param {object} st - Per-session monitor state.
 * @param {number|null} ms - How long the read took, or null when unmeasured.
 * @param {boolean} timedOut - Whether tmux did not answer in time.
 * @returns {boolean} Whether the read was slow.
 */
function _notePaneRead(st, ms, timedOut) {
  const slow = timedOut || (Number.isFinite(ms) && ms >= SLOW_PANE_READ_MS);
  if (!slow) {
    st.slowPaneReads = 0;
    st.paneBackoffUntil = null;
    return false;
  }
  st.slowPaneReads = (st.slowPaneReads || 0) + 1;
  const step = PANE_BACKOFF_MS[Math.min(st.slowPaneReads, PANE_BACKOFF_MS.length) - 1];
  st.paneBackoffUntil = _internal.now() + step;
  return true;
}

/**
 * Start a non-blocking read of one session's pane (#2086). The tick returns at
 * once; `_onPaneRead` finishes the judgment when tmux answers or the read
 * times out. Every session holding mail is read at the same time, so a pane
 * that hangs holds up nobody else, and the server is never held at all.
 * @param {object} session - The session record being judged.
 * @param {object} st - Per-session monitor state.
 * @param {string|null} workspaceId - The workspace the read is for.
 * @param {boolean} [prompt=false] - Whether a request, not the timer, asked for this look.
 * @returns {void}
 */
function _beginPaneRead(session, st, workspaceId, prompt = false) {
  const token = {
    generation: _generation,
    prompt,
    sessionId: session.id,
    isMaster: session.isMaster === true,
    projectId: session.projectId ?? null,
    tmuxSession: session.tmuxSession,
    sessionStartedAt: session.startedAt ?? null,
    wakeSample: st.wakeSample,
    workspaceId,
    startedAt: _clockMs()
  };
  st.readInFlight = token;
  let reading;
  try {
    reading = Promise.resolve(_internal.readPaneAsync(session.tmuxSession, { lines: TMUX_TAIL_LINES, timeout: PANE_READ_TIMEOUT_MS }));
  } catch (err) {
    reading = Promise.reject(err);
  }
  reading.then(
    (got) => _onPaneRead(token, { cap: got && got.cap, cursor: got && got.cursor, error: got && got.cap ? null : new Error('pane read returned nothing') }),
    (err) => _onPaneRead(token, { cap: null, cursor: null, error: err || new Error('pane read failed') })
  ).catch((err) => {
    // `_onPaneRead` contains its own failures. This is for the one it cannot:
    // a rejection nobody handles would take the server down with it.
    log.warn('medusa-wake: judging a pane read failed', { sessionId: token.sessionId, error: err && err.message });
  });
}

/**
 * The session a pane read was for, as it is now, without asking tmux (#2086).
 *
 * This runs once per answered read, so it must not block. A project session is
 * re-read from the store. The Master has no store row: its record is rebuilt
 * from configuration, and its liveness is not probed again. The read that just
 * answered probed that exact pane itself, without blocking. When the read
 * failed there is no such proof, and none is needed, because a failed read
 * cannot lead to a nudge: it is judged only so the failure is recorded.
 *
 * @param {object} token - What `_beginPaneRead` stamped on the read.
 * @returns {object|null} The live session record, or null when it is gone.
 */
function _sessionNow(token) {
  if (token.isMaster) return _internal.masterWakeRecord({ tmuxLib: _ASSUMED_LIVE }) || null;
  return _internal.listLiveAll().find((s) => s.id === token.sessionId) || null;
}

// Stands in for the tmux module where `masterWakeRecord` would probe the
// Master's pane, on the one path that has just had the answer another way.
const _ASSUMED_LIVE = Object.freeze({ probeSession: () => ({ live: true, answered: true, cause: null }) });

/**
 * Finish judging a session whose pane read has answered (#2086).
 *
 * Time passed while tmux was being asked, so nothing the tick decided is
 * trusted. The read is dropped when the monitor was stopped since, when the
 * session's state was pruned or it has a newer read, or when the session is
 * no longer live in the same pane. Otherwise the whole gate chain runs again
 * on the session as it is now, with the read standing in for the pane
 * capture: a wrap that began, a rotation, mail already read, a listener that
 * dropped or a wake another path recorded all refuse the nudge as they would
 * on a tick. The injection starts in this same turn, and reads and judges the
 * pane once more right before it types, so the pane is as fresh as it is on the
 * synchronous path.
 *
 * @param {object} token - What `_beginPaneRead` stamped on the read.
 * @param {{cap: (object|null), cursor: (object|null), error: (Error|null)}} result - The read's answer.
 * @returns {void}
 */
function _onPaneRead(token, result) {
  if (token.generation !== _generation) return;
  const st = _sessions.get(token.sessionId);
  if (!st || st.readInFlight !== token) return;
  st.readInFlight = null;
  let session = null;
  try {
    session = _sessionNow(token);
  } catch (err) {
    log.warn('medusa-wake: could not re-read the roster after a pane read', { sessionId: token.sessionId, error: err.message });
  }
  // Gone, or the id now names a different project, pane or launch: the pane
  // that was read is not this session's, and there is nobody to judge.
  if (!session
    || session.tmuxSession !== token.tmuxSession
    || (session.projectId ?? null) !== token.projectId
    || (session.startedAt ?? null) !== token.sessionStartedAt) {
    st.wakeWait = null;
    st.idleTicks = 0;
    st.ownedIdleSince = null;
    return;
  }
  const endedAt = _clockMs();
  const prefetched = {
    cap: result.cap,
    cursor: result.cursor,
    error: result.error,
    timedOut: Boolean(result.error && result.error.tcTimedOut),
    ms: token.startedAt === null || endedAt === null ? null : Math.max(0, endedAt - token.startedAt),
    answeredAt: endedAt,
    wakeSample: token.wakeSample,
    workspaceId: token.workspaceId
  };
  try {
    st.projectId = session.projectId ?? null;
    st.ownedIdleThisScan = false;
    const reason = _judgeSession(session, st, { prefetched });
    if (!st.ownedIdleThisScan) st.ownedIdleSince = null;
    if (reason === PANE_READ_STARTED) return;
    _noteVerdict(st, reason, token.sessionId);
    _noteStall(st, token.sessionId);
    // A look that was asked for found the pane at rest, once. Book the second
    // look for the first moment it can count, so the wake does not wait for
    // wherever the timer happens to be.
    if (token.prompt && reason === 'pane-at-prompt' && st.idleTicks === 1) _bookFollowUp(token.sessionId, st);
  } catch (err) {
    st.ownedIdleSince = null;
    log.warn('medusa-wake: scan failed', { sessionId: token.sessionId, error: err.message });
  }
}

/**
 * Ask the monitor to look at one session now (#2086).
 *
 * A request, not a command. It runs the scan the timer runs, on the timer's
 * non-blocking path, through every gate, and it can type nothing a tick would
 * not have typed. What it changes is when the monitor looks: at the moment
 * something happened that could make a nudge due, not up to an interval later.
 *
 * Callers pass a recorded transition and nothing inferred: mail arrived for
 * the session, its listener came back, its project's wrap finished, its
 * coordinator rotation closed.
 *
 * Bounded so that a storm of requests costs one look: requests for a session
 * are coalesced until the next turn of the event loop, each session is looked
 * at in a turn of its own (#4129), and a request is dropped when the monitor is
 * stopped, or when the session's pane is being read, has a follow-up look
 * booked or is backed off. One that comes too soon after the last observation,
 * as while a nudge is being typed, books that follow-up look.
 *
 * Requests and follow-ups live in memory. A restart loses them, which costs
 * the prompt look and nothing else: the timer still finds the mail.
 *
 * @param {string|number} sessionId - The TangleClaw session, or the Master's key.
 * @param {string} [reason] - What happened, for the log.
 * @returns {boolean} Whether the request was queued. False means the monitor
 *   is stopped or the id is unusable; the timer still covers the session.
 */
function requestScan(sessionId, reason = 'requested') {
  if (!_timer || sessionId == null || sessionId === '') return false;
  // Session ids arrive as numbers from the store and as strings from a listener's key.
  const key = typeof sessionId === 'string' && /^\d+$/.test(sessionId) ? Number(sessionId) : sessionId;
  _requested.set(key, String(reason));
  if (!_requestsScheduled) {
    _requestsScheduled = true;
    const generation = _generation;
    _internal.defer(() => {
      _requestsScheduled = false;
      if (generation !== _generation) { _requested.clear(); return; }
      const batch = [..._requested.entries()];
      _requested.clear();
      const next = () => {
        if (generation !== _generation || !batch.length) return;
        const [id, why] = batch.shift();
        // Between two looks the server answers whoever is waiting.
        if (batch.length) _internal.defer(next);
        try {
          _promptLook(id, why);
        } catch (err) {
          log.warn('medusa-wake: a requested scan failed', { sessionId: id, reason: why, error: err.message });
        }
      };
      next();
    });
  }
  return true;
}

/**
 * Whether a session may be looked at outside the timer right now, and which
 * of the four reasons says no. Three say a look is already coming or is
 * deliberately withheld, and asking again changes nothing: a read is out
 * (`read-in-flight`), a follow-up is already booked for exactly this
 * (`follow-up-booked`), or the pane is backed off (`backoff`). The fourth,
 * `observation-gap`, is different: the last observation is too recent for
 * this one to count beside it (it would restart the streak), but nothing
 * else is coming for it on its own — see `_promptLook`, which is the only
 * caller and the only place that tells the fourth apart from the first
 * three (#2716).
 * @param {object|undefined} st - Per-session monitor state, if any yet.
 * @returns {null|'read-in-flight'|'follow-up-booked'|'backoff'|'observation-gap'} `null` means a look may happen now.
 */
function _mayLookNow(st) {
  if (!st) return null;
  if (st.readInFlight) return 'read-in-flight';
  if (st.followUp) return 'follow-up-booked';
  if (st.paneBackoffUntil && _internal.now() < st.paneBackoffUntil) return 'backoff';
  const nowMs = _clockMs();
  if (st.lastPaneAnswerAt != null && nowMs !== null && nowMs - st.lastPaneAnswerAt < MIN_OBSERVATION_GAP_MS) return 'observation-gap';
  return null;
}

/**
 * The session a request names, as it is now, without asking tmux.
 * @param {string|number} sessionId - Session id, or the Master's key.
 * @returns {object|null}
 */
function _sessionById(sessionId) {
  if (sessionId === _internal.masterKey()) return _internal.masterWakeRecord({ tmuxLib: _ASSUMED_LIVE }) || null;
  return _internal.listLiveAll().find((s) => s.id === sessionId) || null;
}

/**
 * Look at one session because something asked.
 *
 * A request that lands inside the observation gap is not simply dropped
 * (#2716): with nothing else booked to find it later, that silently lost the
 * whole point of asking between timer ticks — a nudge the engine proved it
 * missed would wait for the next PERIODIC tick regardless, exactly what the
 * request existed to avoid. It books the one follow-up look this module
 * already runs for exactly this situation (`_bookFollowUp`, the same gate,
 * the same gap, the same no-nudge-unless-still-at-rest contract elsewhere in
 * this file), rather than inventing a second, narrower-windowed one. The
 * other three refusals (`read-in-flight`, `follow-up-booked`, `backoff`) are
 * still a plain drop: each already has something coming, or is deliberately
 * held, on its own.
 * @param {string|number} sessionId - Session id, or the Master's key.
 * @param {string} reason - What happened.
 * @returns {void}
 */
function _promptLook(sessionId, reason) {
  const st = _sessions.get(sessionId);
  const blocked = _mayLookNow(st);
  if (blocked) {
    if (blocked === 'observation-gap') _bookFollowUp(sessionId, st);
    return;
  }
  const session = _sessionById(sessionId);
  if (!session) return;
  log.debug('medusa-wake: looking at a session on request', { sessionId, reason });
  _scanSession(session, { async: true, prompt: true });
}

/**
 * Book the one follow-up look that completes a streak a requested look began.
 * It runs at the earliest moment a second observation can count beside the
 * last one — `MIN_OBSERVATION_GAP_MS` after THAT observation
 * (`st.lastPaneAnswerAt`), not a fresh gap from whenever booking happens to
 * run. The two coincide for this function's original caller (`_onPaneRead`
 * books immediately after setting `lastPaneAnswerAt` to now), but not for a
 * request arriving partway through an already-running gap (`_promptLook`,
 * #2716): booking a full gap from THAT moment would run the look later than
 * the earliest eligible time, which can lose to an ordinary periodic tick
 * the booking exists to beat. `Math.max` only guards a `lastPaneAnswerAt`
 * old enough that its own gap has already elapsed — never book a look in
 * the past. It is a look like any other once it runs: every gate, and no
 * nudge unless the pane is still at rest and unchanged.
 *
 * It runs as a `prompt` look, not merely a `followUp` one: a nudge resets
 * `idleTicks` to 0, and `IDLE_TICKS_REQUIRED` is 2, so THIS observation
 * alone — whatever booked it — can only ever reach `idleTicks === 1`, never
 * enough to nudge on its own. `_onPaneRead` chains the SECOND observation
 * that completes the streak only when `token.prompt` is true; without it, a
 * plain `followUp` read stalls at 1, waiting on an ordinary periodic tick to
 * happen to land and finish what this booking exists to finish on its own.
 * @param {string|number} sessionId - The session.
 * @param {object} st - Per-session monitor state.
 * @returns {void}
 */
function _bookFollowUp(sessionId, st) {
  if (st.followUp) return;
  const generation = _generation;
  const nowMs = _clockMs();
  const dueAt = nowMs === null
    ? null
    : (st.lastPaneAnswerAt != null ? Math.max(st.lastPaneAnswerAt + MIN_OBSERVATION_GAP_MS, nowMs) : nowMs + MIN_OBSERVATION_GAP_MS);
  const delay = dueAt === null ? MIN_OBSERVATION_GAP_MS : Math.max(0, dueAt - nowMs);
  const booked = { timer: null, dueAt };
  booked.timer = _internal.setTimer(() => {
    if (st.followUp === booked) st.followUp = null;
    if (generation !== _generation || _sessions.get(sessionId) !== st) return;
    try {
      const session = _sessionById(sessionId);
      if (session) _scanSession(session, { async: true, followUp: true, prompt: true });
    } catch (err) {
      log.warn('medusa-wake: a follow-up scan failed', { sessionId, error: err.message });
    }
  }, delay);
  st.followUp = booked;
}

/**
 * Whether a session's booked follow-up is still to come. One that is more than
 * a gap overdue has been lost, and one whose due time is unknown cannot be
 * waited for.
 * @param {object} st - Per-session monitor state, with a follow-up booked.
 * @returns {boolean}
 */
function _followUpPending(st) {
  const nowMs = _clockMs();
  if (nowMs === null || st.followUp.dueAt === null) return false;
  return nowMs < st.followUp.dueAt + MIN_OBSERVATION_GAP_MS;
}

/**
 * Cancel a session's booked follow-up look, if it has one.
 * @param {object} st - Per-session monitor state.
 * @returns {void}
 */
function _cancelFollowUp(st) {
  if (!st || !st.followUp) return;
  _internal.clearTimer(st.followUp.timer);
  st.followUp = null;
}

/**
 * Record a wake verdict on the exchanges addressed to a session (#1839).
 * Non-throwing for the same reason the delivery ledger write is: an audit
 * write must never be the reason a nudge does not happen.
 * @param {string|number} sessionId - The session judged
 * @param {string|null} workspaceId - The session's workspace
 * @param {string} fact - Wake fact
 * @param {string|null} code - Reason code
 * @param {object|null} [detail] - Bounded detail (nonce, transport)
 * @returns {void}
 */
function _wakeFact(sessionId, workspaceId, fact, code, detail = null) {
  if (!workspaceId) return;
  try {
    _internal.recordWakeFacts(workspaceId, fact, { code, detail });
  } catch (err) {
    log.warn('medusa-wake: failed to record a wake fact', { sessionId, fact, error: err.message });
  }
}

/**
 * Refresh a stale wake verdict once the monitor considers the newest mail
 * nudged and owned by the agent (#1839). Non-throwing.
 * @param {string|number} sessionId - The session judged
 * @param {string|null} workspaceId - The session's workspace
 * @returns {void}
 */
function _noteAwaitingRead(sessionId, workspaceId) {
  if (!workspaceId) return;
  try {
    _internal.noteAwaitingRead(workspaceId);
  } catch (err) {
    log.warn('medusa-wake: failed to refresh a wake verdict', { sessionId, error: err.message });
  }
}

/**
 * A lightweight first recovery for a nudge whose Enter was lost (#1621):
 * press Enter again, over the SAME stranded text, rather than waiting for the
 * full re-arm-and-repaste cycle (`rearmWorkspace`, gated on
 * `IDLE_TICKS_REQUIRED` consecutive idle ticks) to notice and retype a fresh
 * one. Never sent blind: the pane is re-captured and re-judged right here,
 * immediately before the key goes out — the same recapture-immediately-
 * before-acting discipline `sessions.js`'s folder-trust dialog answerer uses
 * for its own raw keys, because `verifySubmission`'s own receipt can be
 * several polls old by the time this runs.
 *
 * Deliberately stricter than `isOwnNudge`/`_assessPane` alone: this only ever
 * presses Enter over THIS attempt's own nonce, never a different stranded
 * nudge (an earlier attempt's) it happens to find sitting there instead —
 * that one is not this call's to finish.
 *
 * Best-effort and never a receipt of its own: nothing observable here can
 * prove the Enter landed (the module this calls into never answers
 * `accepted`, for the same reason `verifySubmission` doesn't), so the
 * caller's unconditional re-arm afterward remains the real backstop whether
 * or not this ran, or ran and failed.
 *
 * @param {object} session - The woken session (`tmuxSession`, `engineId`).
 * @param {object} transport - The transport that delivered the nudge.
 * @param {string} nonce - This attempt's nonce.
 * @returns {boolean} Whether a resubmit was actually attempted.
 */
function _attemptResubmit(session, transport, nonce) {
  if (typeof transport.resubmit !== 'function') return false;
  const profile = _resolveWakeProfiles()[session.engineId];
  if (!profile) return false;
  let lines;
  try {
    lines = (_internal.capturePane(session.tmuxSession, { lines: TMUX_TAIL_LINES }) || {}).lines || [];
  } catch (err) {
    log.warn('medusa-wake: could not re-read the pane before a stranded-nudge resubmit; leaving it to the re-arm', {
      sessionId: session.id, error: err.message
    });
    return false;
  }
  let cursor = null;
  try {
    cursor = _internal.cursorInfo(session.tmuxSession);
  } catch {
    cursor = null; // best-effort, same as every other cursor probe in this file
  }
  // Same shape `_ownNudgeRegion` itself reads: `state`/`complete` before
  // `.text` — a composer not seen whole (no lower border yet captured) is
  // `complete: false`, and operator text alongside the nudge is a `text`
  // mismatch either way `isOwnNudge` would already refuse.
  const draft = readComposerDraft(lines, cursor, profile);
  if (draft.state !== 'draft' || !draft.complete) return false;
  if (typeof draft.text !== 'string' || !draft.text.includes(nonce) || !isOwnNudge(draft.text)) return false;
  const assessment = _assessPane(lines, profile, cursor);
  if (!assessment.idle || assessment.reason !== 'at-prompt') return false;
  let result;
  try {
    result = transport.resubmit({ session, nonce }, { sendRawKey: _internal.sendRawKey });
  } catch (err) {
    log.warn('medusa-wake: stranded-nudge resubmit threw; the re-arm will still retry', { sessionId: session.id, error: err.message });
    return false;
  }
  if (!result || result.ok !== true) {
    log.warn('medusa-wake: stranded-nudge resubmit failed; the re-arm will still retry', {
      sessionId: session.id, error: result && result.error
    });
    return false;
  }
  log.info('medusa-wake: resubmitted a stranded nudge by pressing Enter again', { sessionId: session.id });
  return true;
}

/**
 * After a nudge, ask the transport whether it can prove the nudge was NOT
 * accepted, and record that on the exchanges it concerned (#1839). Runs off the
 * tick, never blocks it, and never re-sends: a `not-accepted` only lets the
 * watchdog re-arm the wake through every gate. Skipped when no exchange is
 * waiting on this wake, since there would be nothing to record.
 * @param {object} session - The woken session
 * @param {object} transport - The transport that delivered the nudge
 * @param {string} nonce - This attempt's nonce
 * @param {string|null} workspaceId - The session's workspace
 * @returns {void}
 */
function _verifyWake(session, transport, nonce, workspaceId) {
  if (transport.receipts === 'none' || !workspaceId) return;
  let pending = 0;
  try {
    pending = _internal.pendingWakeCount(workspaceId);
  } catch (err) {
    log.warn('medusa-wake: could not read pending exchanges; this attempt goes unverified', { sessionId: session.id, error: err.message });
    return;
  }
  if (pending === 0) return;
  // A receipt is about this attempt only, so it is recorded only on the
  // exchanges whose newest attempt carried this nonce.
  Promise.resolve()
    .then(() => transport.verify({ session, nonce }, { verifySubmission: _internal.verifySubmission }))
    .then((receipt) => {
      if (receipt && receipt.outcome === 'not-accepted') {
        _internal.recordWakeFacts(workspaceId, 'wake_not_accepted', { code: 'nonce-in-composer', detail: { nonce }, attemptNonce: nonce });
        // #1621 -- a cheap first recovery: press Enter again over the same
        // stranded text before falling back to the slower re-arm-and-repaste
        // cycle below. Best-effort and never a substitute for the re-arm,
        // which always still runs after this, whatever it returns. Not its
        // own `WAKE_FACTS` entry (`lib/medusa-exchanges.js`, out of this
        // chunk's file scope) — `_attemptResubmit` logs its own disposition,
        // which is the diagnosability this gets for now.
        try {
          _attemptResubmit(session, transport, nonce);
        } catch (err) {
          // prawduct:allow prawduct/broad-except -- a failed resubmit attempt must never cost the re-arm below, which is the real backstop
          log.warn('medusa-wake: stranded-nudge resubmit attempt threw; the re-arm will still retry', { sessionId: session.id, error: err.message });
        }
        // #2716 -- re-arm immediately rather than waiting for the watchdog's
        // own periodic tick: this receipt is durable in the store by now, so
        // the re-arm check sees exactly what a tick would see later, only
        // sooner. Never lets a re-arm failure undo the receipt just recorded.
        try {
          _internal.rearmWorkspace(workspaceId);
        } catch (err) {
          // prawduct:allow prawduct/broad-except -- the receipt is already durably recorded; an immediate re-arm that fails just leaves the periodic watchdog tick to find it, same as before #2716
          log.warn('medusa-wake: immediate re-arm after a not-accepted receipt failed; the periodic watchdog tick will still find it', { sessionId: session.id, error: err.message });
        }
      } else if (receipt && receipt.outcome === 'accepted' && transport.receipts === 'positive') {
        _internal.recordWakeFacts(workspaceId, 'wake_accepted', { code: transport.id, detail: { nonce }, attemptNonce: nonce });
      }
    })
    .catch((err) => {
      log.warn('medusa-wake: wake receipt check failed; the attempt stays unconfirmed', { sessionId: session.id, error: err.message });
    });
}

/**
 * Log the adapter's own reason for an engine answer when it changes. The
 * ledger and the peer route carry only the bounded wake code
 * (`engine-thread-unknown` covers an unreachable server and a thread nobody can
 * pick alike), so this line is where an operator finds which one it was.
 * Logged on change only; the monitor ticks every five seconds.
 * @param {object} st - Per-session monitor state.
 * @param {string|number} sessionId - The session.
 * @param {string|null} reasonCode - The adapter's code, or null.
 * @returns {void}
 */
function _noteEngineReason(st, sessionId, reasonCode) {
  if (st.engineReason === reasonCode) return;
  st.engineReason = reasonCode;
  if (reasonCode) log.info('medusa-wake: engine activity', { sessionId, reasonCode });
}

/**
 * Whether an engine is expected to be judged by its native channel. A lookup
 * that fails says yes: for an engine that might be one, holding is the safe
 * answer, and the one-per-session log keeps it from being silent.
 * @param {string} engineId - Engine id.
 * @returns {boolean}
 */
function _declaresObserver(engineId) {
  try {
    return _internal.declaresObserver(engineId) === true;
  } catch (err) {
    log.warn('medusa-wake: could not tell whether the engine is observed through its channel — holding', { engineId, error: err.message });
    return true;
  }
}

/**
 * The engine-protocol states that mean the thread genuinely IS idle,
 * continuously -- `idle` itself, and `held` (folder-untrusted), which this
 * module's own `engine-folder-untrusted` gate already treats as "the thread
 * is idle, a separate gate just blocks the nudge" (#3621 PRR-B BLOCKING).
 * A transition INTO `idle` FROM one of these never restarts the settling
 * timestamp in `_engineActivity`; a transition from anything else (`busy`,
 * `unknown`) does, because only these two states are ever a genuine,
 * uninterrupted answer that the thread was idle the whole time.
 * @type {ReadonlySet<string>}
 */
const KNOWN_IDLE_LIKE_STATES = Object.freeze(new Set(['idle', 'held']));

/**
 * The engine's latest activity observation for a session, and a refresh of it.
 *
 * The tick is synchronous and the engine's protocol is not, so the answer a
 * tick uses is one an EARLIER tick asked for: this starts at most one read at
 * a time per session and stores what comes back on the session's monitor
 * state. Nothing is ever injected from the read's callback; it only records.
 *
 * Every answer is keyed to the exact session, channel and launch it was asked
 * about. One that lands after the channel was replaced, or after the session
 * left the scan, is discarded, and a stored one is used only while it has the
 * current key and is younger than `ENGINE_ACTIVITY_MAX_AGE_MS`.
 *
 * With a channel present, no usable answer yet — none, stale, failed — is
 * reported as `unknown`, never as absent: the caller holds on it.
 *
 * @param {object} session - The live session record.
 * @param {object} project - Its project.
 * @param {object} st - Per-session monitor state (holds the cache).
 * @returns {{channel: 'absent'|'present', state?: string, reasonCode?: string, version?: string}}
 *   `version` is the engine version the channel proved, when its answer named one.
 */
function _engineActivity(session, project, st) {
  let channel;
  let sequence;
  try {
    channel = _internal.openChannel(session.id);
    sequence = channel ? _internal.launchSequence(session.id) : null;
  } catch (err) {
    // Whether a channel exists is itself unknown, so this cannot claim absence.
    log.warn('medusa-wake: startup-control channel lookup failed', { sessionId: session.id, error: err.message });
    // #3630 PRR-A/B: this returns `unknown` to the caller, but without this,
    // `st.engineActivity` itself is left completely untouched -- a prior
    // `idle` entry survives this gap unmarked, so the next real observation
    // that resolves `idle` again reads `previous.state === 'idle'` and
    // wrongly preserves `st.engineIdleSince` across the whole gap. Stamped
    // under the last known key (there is no fresh one to compute: the
    // lookup itself is what just failed); with none yet, there is nothing
    // stale to invalidate either.
    st.replacedThread = null;
    if (st.engineKey) {
      st.engineActivity = { key: st.engineKey, state: 'unknown', reasonCode: 'channel-unreadable', observedAt: _internal.now() };
    }
    return { channel: 'present', state: 'unknown', reasonCode: 'channel-unreadable' };
  }
  if (!channel) {
    st.engineActivity = null;
    st.engineKey = null;
    st.engineIdleSince = null;
    st.replacedThread = null;
    return { channel: 'absent' };
  }
  // A /clear starts a new generation (#3830): an answer asked for before it
  // was about the context that is gone.
  const key = `${session.id}|${channel.id}|${channel.sequenceId}|${st.clearGeneration || 0}`;
  st.engineKey = key;
  if (st.engineActivityInFlight !== key) {
    st.engineActivityInFlight = key;
    let pending;
    try {
      pending = Promise.resolve(_internal.observeActivity({ session, project, channel, sequence }));
    } catch (err) {
      pending = Promise.reject(err);
    }
    const current = () => _sessions.get(session.id) === st && st.engineKey === key;
    pending.then(async (seen) => {
      // #3830: the recorded thread is gone, which is what a /clear leaves
      // behind. This answer stays `unknown` and holds; a rebind only lets a
      // LATER observation speak for the thread the pane is on now.
      if (current() && seen && seen.channel === 'present' && seen.reasonCode === 'thread-not-loaded') {
        await _followReplacedThread(session, project, channel, sequence, st, current);
      } else if (current()) {
        st.replacedThread = null;
      }
      return seen;
    }).then((seen) => {
      if (!current()) return;
      const previous = st.engineActivity;
      st.engineActivity = seen && seen.channel === 'present'
        ? { key, state: seen.state, reasonCode: seen.reasonCode, observedAt: _internal.now(), ...(typeof seen.version === 'string' ? { version: seen.version } : {}) }
        : { key, state: 'unknown', reasonCode: seen && seen.channel === 'absent' ? 'channel-closed' : 'observation-malformed', observedAt: _internal.now() };
      // The first idle answer for this channel and launch starts the settling
      // hold, and so does an idle answer that follows a GENUINELY non-idle
      // answer on the same channel -- a turn's end (busy -> idle) is one
      // moment the thread can read idle before the pane has caught up, and an
      // `unknown` gap (a failed or malformed observation) is the OTHER:
      // whatever happened during that gap is exactly what nothing observed,
      // so an idle answer right after one is a FRESH idle claim, never a
      // continuation of whatever idle streak preceded the gap (#3621 PRR-B
      // BLOCKING: a stale pre-gap timestamp let `_paneTurnInFlight`'s own
      // TURN_IN_FLIGHT_STALE_AFTER_MS escape fire off a known-idle period
      // that was never actually continuous).
      //
      // `held` is deliberately NOT one of the non-idle states that restarts
      // it: the thread IS idle throughout a folder-untrusted hold (engine
      // state `held`, same as `engine-folder-untrusted` above reads it) --
      // only a SEPARATE gate blocks the nudge, so the underlying known-idle
      // streak is genuinely continuous and must keep accumulating
      // (`test/medusa-wake-engine-activity.test.js` already pins this: a
      // held stretch never restarts the settling hold either). Keyed like
      // the answer itself, so a relaunch's new channel starts its own.
      const resumedFromGenuineNonIdle = previous && previous.key === key && !KNOWN_IDLE_LIKE_STATES.has(previous.state);
      if (st.engineActivity.state === 'idle' && (resumedFromGenuineNonIdle || !st.engineIdleSince || st.engineIdleSince.key !== key)) {
        st.engineIdleSince = { key, at: st.engineActivity.observedAt };
      }
    }, (err) => {
      if (!current()) return;
      st.replacedThread = null;
      st.engineActivity = { key, state: 'unknown', reasonCode: 'observation-failed', observedAt: _internal.now() };
      log.warn('medusa-wake: engine activity read failed', { sessionId: session.id, error: err.message });
    }).finally(() => {
      if (st.engineActivityInFlight === key) st.engineActivityInFlight = null;
    });
  }
  const seen = st.engineActivity;
  // A key mismatch needs no extra clearing here: `st.engineIdleSince.key`
  // already differs from this fresh `key` too, so the settling restart
  // above fires through its own `st.engineIdleSince.key !== key` branch
  // the next time an answer resolves idle under it.
  if (!seen || seen.key !== key) return { channel: 'present', state: 'unknown', reasonCode: 'not-yet-observed' };
  if (_internal.now() - seen.observedAt > ENGINE_ACTIVITY_MAX_AGE_MS) {
    // #3630 PRR-A: same gap as the channel-lookup catch above, same fix --
    // without overwriting the cached entry, it stays whatever it was
    // (possibly `idle`) while this tick reports `unknown` to the caller,
    // so the NEXT real resolution that comes back idle again sees a
    // `previous.state === 'idle'` that was never actually continuous and
    // wrongly preserves `st.engineIdleSince` across the whole stale gap.
    st.engineActivity = { key, state: 'unknown', reasonCode: 'observation-stale', observedAt: _internal.now() };
    return { channel: 'present', state: 'unknown', reasonCode: 'observation-stale' };
  }
  return { channel: 'present', state: seen.state, reasonCode: seen.reasonCode, ...(seen.version ? { version: seen.version } : {}) };
}

/**
 * Longest silence between two sightings of a replacement thread for the first
 * still to count. Nothing was watching in between, so an older one proves
 * nothing about continuity and the proof starts again.
 */
const REPLACEMENT_SIGHTING_MAX_GAP_MS = 4 * DEFAULT_INTERVAL_MS;

/**
 * Whether a managed coordinator rotation owns the question of which thread a
 * session's channel is bound to (#2032): one is open for the project, or the
 * latest one is active and bound to this session or launch.
 * @param {object} session - The live session record.
 * @param {object} sequence - Its launch sequence row.
 * @returns {boolean}
 */
function _rotationOwnsThread(session, sequence) {
  const rotations = require('./store').coordinatorRotations;
  if (rotations.getOpenForProject(session.projectId)) return true;
  const latest = rotations.latestForProject(session.projectId);
  return !!latest && latest.state === 'active' && (latest.sessionId === session.id || latest.launchId === sequence.launchId);
}

/**
 * The app-server a channel row names, as one comparable string.
 * @param {object} channel - A channel row.
 * @returns {string}
 */
function _appServerIdentity(channel) {
  const a = channel.adapterState || {};
  return JSON.stringify([a.pid, a.birth, a.socketPath, a.resolvedSocketPath, a.engineVersion]);
}

/**
 * Move a session's channel to the thread a `/clear` left in the pane (#3830).
 *
 * `/clear` gives Codex a new thread while the channel still records the old
 * one, so every observation answers `thread-not-loaded` and the wake holds
 * until a relaunch. The replacement is bound only when it is proved: the
 * launch's OWN app-server lists exactly one root thread for the project, the
 * recorded one is not loaded at all, and two reads at least
 * `ENGINE_SETTLING_MS` apart found that same thread on the same channel,
 * launch, app-server and project path. Anything else, once, starts the proof
 * again. A coordinator's thread under a rotation is that rotation's to move.
 *
 * It repairs state and nothing more. It types nothing and judges no pane: the
 * next idle answer is a first one, which settles before any gate is asked.
 * @param {object} session - The live session record.
 * @param {object} project - Its project.
 * @param {object} channel - The channel row the observation was made on.
 * @param {object} sequence - The session's launch sequence row.
 * @param {object} st - Per-session monitor state.
 * @param {function(): boolean} current - Whether that observation still speaks for the session.
 * @returns {Promise<void>}
 */
async function _followReplacedThread(session, project, channel, sequence, st, current) {
  const first = st.replacedThread;
  st.replacedThread = null; // kept only by a read below that finds the same thing again
  try {
    const priorThreadId = channel.adapterState && channel.adapterState.threadId;
    const adapter = _internal.channelAdapter(channel);
    if (!priorThreadId || !adapter || typeof adapter.rotationThreads !== 'function') return;
    if (_rotationOwnsThread(session, sequence)) return;
    const seen = await adapter.rotationThreads(channel, project, undefined, { forReading: true });
    if (!current() || !seen || !Array.isArray(seen.threads)) return;
    const roots = seen.threads.filter((t) => !t.subagent);
    if (roots.length !== 1 || seen.threads.some((t) => t.id === priorThreadId)) return;
    const replacementThreadId = roots[0].id;
    const proof = JSON.stringify([replacementThreadId, priorThreadId, channel.id, session.id, channel.sequenceId, _appServerIdentity(channel), project.path]);
    const now = _internal.now();
    const continues = first && first.proof === proof && now - first.lastAt <= REPLACEMENT_SIGHTING_MAX_GAP_MS;
    if (!continues || now - first.at < ENGINE_SETTLING_MS) {
      st.replacedThread = { proof, at: continues ? first.at : now, lastAt: now };
      return;
    }
    // The guard is read inside the rebind's own transaction, so a rotation
    // that began at any moment before the write keeps its thread.
    const moved = adapter.rebindThread(channel, { priorThreadId, replacementThreadId },
      (row) => row.sessionId === session.id && _appServerIdentity(row) === _appServerIdentity(channel)
        && !_rotationOwnsThread(session, sequence));
    if (!moved.bound) {
      log.warn('medusa-wake: the channel or a rotation changed while a replacement thread was being bound; nothing was rebound', { sessionId: session.id });
      return;
    }
    st.engineIdleSince = null;
    st.contextCleared = true;
    if (!moved.written) return;
    const ids = { channelId: channel.id, sequenceId: channel.sequenceId, priorThreadId, replacementThreadId };
    require('./store').activity.log({ projectId: project.id, sessionId: session.id, eventType: 'post-clear-thread-rebound', detail: ids });
    log.info('medusa-wake: rebound the channel to the thread that replaced its own', { sessionId: session.id, ...ids });
  } catch (err) {
    log.warn('medusa-wake: could not follow a replaced engine thread; the wake stays held', { sessionId: session.id, error: err.message });
  }
}

/**
 * Tell the monitor a `/clear` was typed into a session's pane (#3830).
 *
 * The session, launch and pane are unchanged, so nothing else here would
 * notice that the context is a new one. What was observed about the old one is
 * dropped (the idle streak, the transcript digest, a pane read or an engine
 * answer still on its way, the settling hold), and mail the old context was
 * told about but never handled may be nudged once more. No gate is loosened:
 * every one of them starts again from nothing.
 * @param {number} sessionId - The session whose pane was cleared.
 * @returns {void}
 */
function noteContextCleared(sessionId) {
  let st = _sessions.get(sessionId);
  if (!st) {
    st = _newSessionState();
    _sessions.set(sessionId, st);
  }
  _cancelFollowUp(st);
  Object.assign(st, {
    wakeWait: null, wakeSample: null,
    contextCleared: true, clearGeneration: (st.clearGeneration || 0) + 1,
    idleTicks: 0, paneDigest: undefined, lastPaneAnswerAt: null, readInFlight: null,
    engineActivity: null, engineIdleSince: null, replacedThread: null,
    ownedIdleSince: null, notAtRestDiagnosticSig: null
  });
  requestScan(sessionId, 'context-cleared');
}

/**
 * How long a decision line that provably never landed waits before it is due
 * again. A line nobody can account for is not retried at all.
 */
const DECISION_RESUME_RETRY_MS = 3 * 60 * 1000;

/**
 * The answered decision this session should be told about now, or null (#3830).
 * A HOLD or STOP withholds it: resuming work is what those forbid. A record
 * that cannot be read, or that does not plainly say the lane is free, withholds
 * it too, and that is said once per session.
 * @param {number} sessionId - The session being judged.
 * @param {string|null} launchId - Its launch.
 * @param {object|null} project - Its project; null for the Master, which asks for no decisions.
 * @param {object} st - Per-session monitor state.
 * @returns {object|null}
 */
function _dueDecision(sessionId, launchId, project, st) {
  if (!project || !launchId) return null;
  try {
    const decision = _internal.answeredDecision({ id: sessionId, launchId });
    const due = decision || _nextSettlement(sessionId, launchId, _internal.getStatus(sessionId)?.workspaceId, st);
    if (!due) return null;
    // The lookup answers with an object, held or not: only `blocked` says which (#4033).
    const control = _internal.controlBlocking(project.id);
    if (!control || typeof control.blocked !== 'boolean') throw new Error('the control record gave no answer');
    return control.blocked ? null : due;
  } catch (err) {
    if (!st.decisionWarnLogged) {
      st.decisionWarnLogged = true;
      log.warn('medusa-wake: answered decisions unreadable; none will be announced', { sessionId, error: err.message });
    }
    return null;
  }
}

/**
 * Whether a failed injection is one `sessions.injectCommand` made before it
 * typed anything: a HOLD, a startup dialog, a running wrap, a model hold or a
 * pane another send had, each of which it names. An error it cannot name may
 * have come from half-way through a paste, so it proves nothing.
 * @param {object} result - What `injectCommand` returned.
 * @returns {boolean}
 */
function _refusedBeforeTyping(result) {
  return !!result && result.ok === false
    && !!(result.controlRefusal || result.startupDialog || result.wrapRunning
      || result.code === 'MODEL_ADMISSION_HELD' || result.code === 'PANE_TAKEN');
}

/**
 * The fixed causes an unproven announcement is reported under. Loaded on use,
 * like the rest of the decision ledger, so this module needs no store to load.
 * @returns {typeof import('./interactive-decision-routing').RESUME_UNCONFIRMED_CAUSES}
 */
function _resumeCauses() {
  return require('./interactive-decision-routing').RESUME_UNCONFIRMED_CAUSES;
}

// Check Watch's project mail remains readable and ackable. Only a proven
// original target gets a separate settlement prompt. A peer sharing the
// inbox must still be able to wake the session normally.
function _hostMail(entry, session, workspaceId) {
  const id = _recordId(entry);
  const store = require('./store');
  if (!id || session.isMaster || !store.getDb()) return false;
  const row = store.medusaExchanges.getByHubId(id, 'send');
  if (!row || row.recipient_workspace_id !== workspaceId || row.recipient_session_id !== String(session.id)
      || require('./medusa-exchanges').systemOwnerOf(row) !== 'check-watch') return false;
  const match = /^check-watch:(wake|alarm):([A-Za-z0-9_-]{1,64})$/.exec(row.request_id);
  if (!match) return false;
  const watches = require('./check-watch-store');
  const watch = watches.getWatch(match[2]);
  return Boolean(watch && watch.projectId === session.projectId && watch.registeredBy.sessionId === session.id
    && watches.bindingOf(watch)?.target?.workspaceId === workspaceId);
}

function _nextSettlement(sessionId, launchId, workspaceId, st = {}) {
  if (!require('./store').getDb() || !workspaceId) return null;
  const watches = require('./check-watch-store');
  const exchanges = require('./medusa-exchanges');
  const now = _internal.now();
  const page = watches.settlements(sessionId, now, st.settlementAfter);
  for (const { watch, exchangeId, cursor } of page) {
    if (watch.registeredBy.launchId !== launchId || exchanges.checkHostState(exchangeId, now) !== 'pending') continue;
    if (!require('./check-watch-policy').original(watch, watches.bindingOf(watch), workspaceId)) continue;
    const item = require('./check-watch-state').settlement(watch, now);
    if (item) return { ...item, exchangeId, workspaceId, watch, cursor };
  }
  if (page.length) st.settlementAfter = page.at(-1).cursor;
  return null;
}

// Revalidate after the asynchronous repository check. A draft, a new turn
// or a rebind during git lookup must invalidate the earlier idle sample.
async function _settlementReady(session, project, item, st) {
  const sequence = _internal.launchSequence(session.id);
  if (!sequence || sequence.launchId !== item.watch.registeredBy.launchId) return false;
  const observed = _declaresObserver(session.engineId);
  const channel = observed && _internal.openChannel(session.id);
  const [activity, pane, permitted] = await Promise.all([
    observed && _internal.observeActivity({ session, project, channel, sequence }),
    _internal.readPaneAsync(session.tmuxSession, { lines: TMUX_TAIL_LINES, timeout: PANE_READ_TIMEOUT_MS }),
    require('./check-watch-store').authorizedWatch(item.watchId, 'host-nudge')
  ]);
  if (!permitted || !pane?.cap || !pane.cursor || (observed && (activity?.channel !== 'present' || activity.state !== 'idle'))) return false;
  const latest = _internal.launchSequence(session.id);
  if (!latest || latest.launchId !== sequence.launchId || (latest.applicability === 'applicable' && !latest.readyAt)
      || _internal.controlBlocking(project.id)?.blocked !== false || _internal.rotationOpen(project.id)
      || _internal.wrapRunning(project.name) || _internal.loadProjectConfig(project.path)?.medusaWake !== true
      || _modelAdmissionHold(session, latest, st)) return false;
  const idle = assessSessionIdle({
    lines: pane.cap.lines || [], cursor: pane.cursor, profile: _resolveWakeProfiles()[session.engineId],
    prevDigest: st.paneDigest, idleTicks: st.idleTicks, ticksRequired: _internal.idleTicksRequired(),
    engineIdle: observed, engineVersion: activity?.version,
    engineIdleForMs: st.engineIdleSince ? _internal.now() - st.engineIdleSince.at : 0
  });
  if (!idle.idle || idle.digest !== st.paneDigest) return null;
  const observedAt = _internal.now();
  // injectCommandAsync calls this with the final tmux read immediately before paste.
  return (fresh) => {
    const seq = _internal.launchSequence(session.id);
    if (!fresh?.cursor || !fresh.cap?.lines || !seq || seq.launchId !== sequence.launchId
        || (seq.applicability === 'applicable' && !seq.readyAt) || _internal.rotationOpen(project.id)
        || _internal.controlBlocking(project.id)?.blocked !== false || _internal.wrapRunning(project.name)
        || _internal.now() - observedAt > ENGINE_ACTIVITY_MAX_AGE_MS
        || _internal.loadProjectConfig(project.path)?.medusaWake !== true) return false;
    const profile = _resolveWakeProfiles()[session.engineId];
    return _assessPane(fresh.cap.lines, profile, fresh.cursor, observed, activity?.version,
      st.engineIdleSince ? _internal.now() - st.engineIdleSince.at : 0).idle;
  };
}

// Both resume paths go through the session gate without a control-mail
// exemption. Watch prompts always use the asynchronous pre-send recheck.
function _injectResume(session, project, line, async, recheck) {
  return _internal.injectCommand(project.name, line, {
    sessionId: session.id, ...(async && { async }), ...(recheck && { recheck })
  });
}

async function _deliverSettlement(session, project, item, st) {
  const exchanges = require('./medusa-exchanges');
  const generation = _generation;
  const cleared = st.clearGeneration;
  try {
    // Rotate only when the debounce actually reaches a delivery gate.
    // A denied origin yields the next turn without spending an attempt.
    st.settlementAfter = item.cursor;
    const safe = await _settlementReady(session, project, item, st);
    const current = () => generation === _generation && cleared === st.clearGeneration && st.idleTicks > 0;
    if (!safe || !current()) return false;
    const nonce = _internal.newNonce();
    const transport = _internal.transportFor(session);
    if (!exchanges.claimCheckHost(item, session, item.workspaceId, nonce, _internal.now())) return false;
    const line = '[TangleClaw Check] ' + item.outcome + '. tc check show ' + item.watchId;
    // Same gated injection as a decision resume, without the exemption
    // reserved for ordinary control mail. A thrown send is never retried.
    const recheck = (fresh) => {
      if (current() && safe(fresh) && exchanges.claimCheckHost(item, session, item.workspaceId, nonce, _internal.now(), true)) return null;
      return { ok: false, code: 'WATCH_HELD', error: 'The watch owner, settlement or pane changed before delivery.' };
    };
    const result = await _injectResume(session, project, wakeTransports.withNonce(line, nonce), true, recheck);
    if (result?.code === 'WATCH_HELD' || _refusedBeforeTyping(result)) {
      exchanges.recordCheckHost(item.exchangeId, nonce, 'blocked');
      return false;
    }
    if (!exchanges.recordCheckHost(item.exchangeId, nonce, 'attempt') || !result?.ok) return false;
    if (transport.receipts !== 'none') {
      const receipt = await transport.verify({ session, nonce }, { verifySubmission: _internal.verifySubmission });
      if (receipt?.outcome === 'not-accepted' || (receipt?.outcome === 'accepted' && transport.receipts === 'positive')) {
        exchanges.recordCheckHost(item.exchangeId, nonce, receipt.outcome);
      }
    }
    return true;
  } catch {
    log.warn('Check watch host nudge unavailable or unconfirmed', { sessionId: session.id });
    return false;
  } finally {
    st.idleTicks = 0;
  }
}

/**
 * Type the line announcing an answered decision, once every gate has passed
 * (#3830). Unlike a mail nudge it takes no control exemption, so a HOLD that
 * lands after the gate still refuses it. The durable claim comes first, so
 * whatever happens from here the line is not typed twice.
 * @param {object} session - The session just judged.
 * @param {object} project - Its project.
 * @param {object} decision - The answered decision.
 * @param {boolean} async - Whether to type it without holding the server's thread (#4129).
 * @returns {boolean|Promise<boolean>} Whether the line was typed.
 */
function _deliverDecisionResume(session, project, decision, async) {
  if (!_internal.claimDecisionResume(decision.decisionId)) return false;
  const transport = _internal.transportFor(session);
  const nonce = _internal.newNonce();
  const line = wakeTransports.withNonce(_decisionNudgeText(decision.decisionId), nonce);
  let sent;
  try {
    sent = _injectResume(session, project, line, async);
  } catch (err) {
    sent = { ok: false, error: err.message };
  }
  const settle = (result) => {
    if (!result || result.ok !== true) {
      const refused = _refusedBeforeTyping(result);
      log.warn('medusa-wake: could not announce an answered decision', {
        sessionId: session.id, decisionId: decision.decisionId, error: result && result.error, willRetry: refused
      });
      _settleDecisionResume(session, decision, {
        outcome: refused ? 'not-accepted' : 'unknown',
        cause: _resumeCauses().INJECT_ERROR,
        reason: `injection failed: ${(result && result.error) || 'no result'}`
      });
      return false;
    }
    log.info('medusa-wake: typed the line saying a decision was answered', { sessionId: session.id, decisionId: decision.decisionId });
    _verifyDecisionResume(session, transport, nonce, decision);
    return true;
  };
  return sent && typeof sent.then === 'function' ? sent.then(settle) : settle(sent);
}

/**
 * Write one attempt's outcome to the ledger. A write that fails leaves the
 * edge claimed, which is the safe side: it is never typed again on a guess.
 * @param {object} session - The session told.
 * @param {object} decision - The answered decision.
 * @param {{outcome: string, cause: string, reason?: string}} receipt - What is known.
 * @returns {void}
 */
function _settleDecisionResume(session, decision, receipt) {
  try {
    _internal.settleDecisionResume(decision.decisionId, { ...receipt, retryInMs: DECISION_RESUME_RETRY_MS });
  } catch (err) {
    log.warn('medusa-wake: could not record the outcome of an announcement; it stays claimed', {
      sessionId: session.id, decisionId: decision.decisionId, error: err.message
    });
  }
}

/**
 * Settle one announcement from its receipt. Nothing is assumed: only an
 * explicit `accepted` from a transport able to give one consumes the edge, and
 * only a `not-accepted` releases it for another try. A throw, `unknown` or a
 * malformed answer leaves it claimed.
 *
 * A line still in the composer gets Enter pressed again first. The pane is then
 * asked again whatever that reported, because the first answer is about a pane
 * Enter may since have reached.
 *
 * The tmux transports give negative receipts only, so on them a line that was
 * taken normally also ends claimed and reported, not consumed. Only that case,
 * a well-formed `unknown` from such a transport, is reported as expected. Every
 * other unproven answer is reported as a failed check, including an `unknown`
 * that says the pane was never read (#3885).
 * @param {object} session - The session told.
 * @param {object} transport - Its transport, for the receipt.
 * @param {string} nonce - This attempt's nonce.
 * @param {object} decision - The answered decision.
 * @returns {Promise<void>}
 */
async function _verifyDecisionResume(session, transport, nonce, decision) {
  const check = () => transport.verify({ session, nonce }, { verifySubmission: _internal.verifySubmission });
  let outcome = 'unknown';
  let reason = 'the receipt was missing or malformed';
  let cause = _resumeCauses().VERIFY_ERROR;
  try {
    let receipt = await check();
    if (receipt && receipt.outcome === 'not-accepted') {
      _attemptResubmit(session, transport, nonce);
      receipt = await check();
    }
    if (receipt && receipt.outcome === 'not-accepted') outcome = 'not-accepted';
    if (receipt && receipt.outcome === 'accepted' && transport.receipts === 'positive') outcome = 'accepted';
    // Only an explicit `false` means unread: a check that does not say keeps the expected cause.
    if (receipt && receipt.outcome === 'unknown' && receipt.paneRead !== false && transport.receipts === 'negative') {
      cause = _resumeCauses().NEGATIVE_RECEIPT_TRANSPORT;
    }
    if (receipt && typeof receipt.reason === 'string') reason = receipt.reason;
  } catch (err) {
    outcome = 'unknown';
    reason = `the receipt check failed: ${err.message}`;
  }
  _settleDecisionResume(session, decision, { outcome, cause, reason });
}

/**
 * Whether a session's thread was first seen idle too recently to type on.
 *
 * True until `ENGINE_SETTLING_MS` has passed since the first idle answer for
 * the session's current channel and launch, or since the idle answer that
 * ended a turn seen busy on it. With no such answer on record, or
 * one for a channel since replaced, it is also true: the caller asks only
 * after an idle answer, so a missing record means the hold has not been timed.
 * @param {object} st - Per-session monitor state.
 * @returns {boolean}
 */
function _threadSettling(st) {
  const since = st.engineIdleSince;
  if (!since || since.key !== st.engineKey) return true;
  return _internal.now() - since.at < ENGINE_SETTLING_MS;
}

/**
 * Trim every known project's `medusa_deliveries` ledger on a cadence
 * independent of `record()` (#2720). Before this, the sweep ran only from
 * inside `record()` itself, so a DORMANT project — every session ended, no
 * further mail to record — never called it again, and its ended-session rows
 * sat untrimmed indefinitely. Mirrors `lib/bridge-gateway.js#tick`'s own
 * rate-limited retention pass: a plain `now - last >= PRUNE_EVERY_MS` gate,
 * each project's sweep in its own `try/catch` with `log.warn`, so a store
 * error never costs the tick it rides on, or any other project's sweep.
 *
 * The rows of no session belong to no project, and finding them reads the
 * whole ledger, so they are trimmed once, after the projects (#4130).
 * @returns {void}
 */
function _pruneMedusaDeliveries() {
  const now = _internal.now();
  if (now - _lastMedusaDeliveryPruneAt < PRUNE_EVERY_MS) return;
  _lastMedusaDeliveryPruneAt = now;
  let projects;
  try {
    projects = _internal.listProjects();
  } catch (err) {
    log.warn('medusa-wake: periodic delivery-ledger sweep could not list projects', { error: err.message });
    return;
  }
  for (const project of projects) {
    try {
      _internal.pruneMedusaDeliveries({ projectId: project.id });
    } catch (err) {
      log.warn('medusa-wake: periodic delivery-ledger sweep failed for a project', { projectId: project.id, error: err.message });
    }
  }
  _internal.pruneUnattachedMedusaDeliveries(); // the tick reports what it throws
}

/**
 * One monitor tick: prune state for ended sessions, then scan every live one.
 * Exposed via `_internal.tick` so tests drive it deterministically.
 * @param {object} [opts]
 * @param {boolean} [opts.scheduled=false] - Whether the timer fired this tick,
 *   which is the only kind that can be measured as late.
 * @param {boolean} [opts.async=false] - Never wait for tmux, as the timer's ticks
 *   must not: panes are read in the background, and the Project Master is
 *   scanned after the tick ({@link _scanMaster}).
 * @returns {void}
 */
function _tick(opts = {}) {
  const pass = _meter.begin({ scheduled: opts.scheduled === true });
  _withMailThisRound.clear();
  // Independent of the per-session scan below — runs (rate-limited) even on
  // a tick with no live session at all, which is exactly the dormant-project
  // case this exists for (#2720).
  try {
    _pruneMedusaDeliveries();
  } catch (err) {
    log.warn('medusa-wake: periodic delivery-ledger sweep threw', { error: err.message });
  }
  let roster;
  try {
    roster = opts.async === true ? { live: _internal.listLiveAll() } : _liveRoster();
  } catch (err) {
    log.warn('medusa-wake: listLiveAll failed', { error: err.message });
    _endRound(pass, opts);
    return;
  }
  if (roster.master !== undefined) _noteMasterPresence(roster.master);
  const live = roster.live;
  const liveIds = new Set(live.map((s) => s.id));
  // Whether the Master is one of them is not known yet: `_scanMaster` finds out.
  if (opts.async === true) liveIds.add(_internal.masterKey());
  for (const sid of [..._sessions.keys()]) {
    if (!liveIds.has(sid)) _forgetSession(sid);
  }
  for (const session of live) {
    try {
      pass.item(session.id, () => _scanSession(session, { async: opts.async === true }));
    } catch (err) {
      log.warn('medusa-wake: scan failed', { sessionId: session.id, error: err.message });
    }
  }
  _endRound(pass, opts);
  if (opts.async === true) _scanMaster();
}

/**
 * One session's inbox, noted for the round's report when there is mail in it.
 * @param {string|number} sessionId - Session id, or the Master's key.
 * @returns {object[]} The unhandled messages, oldest first
 */
function _readInbox(sessionId) {
  const inbox = _internal.getMessages(sessionId);
  if (inbox && inbox.length > 0) _withMailThisRound.add(String(sessionId));
  return inbox;
}

/**
 * End a round's measurement, and after every {@link ROUNDS_PER_REPORT} of the
 * timer's rounds write one line about them to the log. {@link tickMetrics} knows
 * the same and more, but nobody outside the process can read it.
 *
 * `ms` is how long a round itself held the server. What comes after it is not
 * in there: the judging when a pane read in the background has answered, the
 * Project Master's scan, and a look asked for between two rounds.
 * @param {{end: function(): void}} pass - The round's own measurement
 * @param {{scheduled?: boolean}} opts - The tick's options. Only the timer's rounds are reported
 * @returns {void}
 */
function _endRound(pass, opts) {
  pass.end();
  if (opts.scheduled !== true) return;
  const { intervalMs, last } = _meter.snapshot();
  if (!last || last.durationMs === null) return; // the clock could not be read: this round has no time to report
  _rounds.push({ ms: last.durationMs, lateMs: last.lagMs || 0, inboxes: _withMailThisRound.size });
  if (_rounds.length < ROUNDS_PER_REPORT) return;
  const withMail = _rounds.filter((round) => round.inboxes > 0);
  log.info('medusa-wake: rounds', {
    rounds: _rounds.length,
    intervalMs,
    ms: _rounded(summarize(_rounds.map((round) => round.ms))),
    withMail: withMail.length,
    withMailMs: _rounded(summarize(withMail.map((round) => round.ms))),
    mostInboxes: Math.max(..._rounds.map((round) => round.inboxes)),
    latestMs: _tenths(Math.max(..._rounds.map((round) => round.lateMs)))
  });
  _rounds = [];
}

/**
 * Milliseconds to a tenth, for the log.
 * @param {number|null} ms
 * @returns {number|null}
 */
function _tenths(ms) {
  return ms === null ? null : Math.round(ms * 10) / 10;
}

/**
 * A summary of durations with every value to a tenth, for the log.
 * @param {{p50: number|null, p95: number|null, max: number|null}} summary
 * @returns {{p50: number|null, p95: number|null, max: number|null}}
 */
function _rounded({ p50, p95, max }) {
  return { p50: _tenths(p50), p95: _tenths(p95), max: _tenths(max) };
}

/**
 * Drop what the monitor remembers of a session that is gone.
 * @param {string|number} sessionId - Session id, or the Master's key.
 * @returns {void}
 */
function _forgetSession(sessionId) {
  const st = _sessions.get(sessionId);
  if (!st) return;
  _cancelFollowUp(st);
  _sessions.delete(sessionId);
}

/**
 * The Project Master's part of a tick that must not wait for tmux (#4055). tmux
 * is asked in the background whether the Master runs, and the Master is scanned
 * when it answers: the projects of that tick do not wait for it, and the server
 * is not held. It is pruned, gated and debounced as in {@link _liveRoster}, and
 * its own failure is contained in the same way.
 *
 * One question at a time. While tmux has not answered the last one, a new one
 * would only wait beside it.
 * @returns {Promise<void>} Settles when the Master has been scanned. Never rejects.
 */
async function _scanMaster() {
  if (_masterAsk) return;
  const ask = {};
  _masterAsk = ask;
  let record = null;
  try {
    const probe = await _internal.probeMaster();
    if (_masterAsk !== ask) return;
    record = _internal.masterWakeRecord({ tmuxLib: { probeSession: () => probe } });
    _noteMasterPresence(Boolean(record));
  } catch (err) {
    log.warn('medusa-wake: master record failed', { error: err.message });
  }
  if (_masterAsk !== ask) return;
  _masterAsk = null;
  try {
    if (record) _scanSession(record, { async: true });
    else _forgetSession(_internal.masterKey());
  } catch (err) {
    log.warn('medusa-wake: scan failed', { sessionId: _internal.masterKey(), error: err.message });
  }
}

/**
 * The sessions a tick that may wait for tmux scans: every live one, and the
 * Project Master as one more session-shaped record, so it is pruned, gated and
 * debounced by the same code as everyone else.
 *
 * The Master's own failure is contained. A broken Master probe must not cost
 * the projects their tick, and its presence is then left as last observed
 * (`master` undefined): a probe that threw saw nothing, and recording "not
 * running" from it would be the guess `not-running` must not be.
 *
 * @returns {{live: object[], master: (boolean|undefined)}}
 * @throws {Error} When the live roster itself cannot be read
 */
function _liveRoster() {
  let live = _internal.listLiveAll();
  let master;
  try {
    const masterRecord = _internal.masterWakeRecord();
    if (masterRecord) live = live.concat([masterRecord]);
    master = Boolean(masterRecord);
  } catch (err) {
    log.warn('medusa-wake: master record failed', { error: err.message });
  }
  return { live, master };
}

/**
 * What the monitor's recent ticks cost (#2086): interval, tick count,
 * overruns, duration and start-lag percentiles over the kept window, and the
 * last tick's scan order with each session's position, duration and verdict.
 * The timer scans the Project Master after its tick, so it is not in there.
 * Read-only, in memory, and empty until a tick has run.
 * @returns {object} A `lib/tick-meter.js` snapshot
 */
function tickMetrics() {
  return _meter.snapshot();
}

/**
 * Record whether the last tick found the Project Master running. `since` marks
 * when the current answer began and survives repeat observations; `observedAt`
 * moves every tick — the same stamping as a session verdict.
 * @param {boolean} live - Whether `masterWakeRecord` returned a record.
 * @returns {void}
 */
function _noteMasterPresence(live) {
  const now = new Date(_internal.now()).toISOString();
  const since = _masterPresence && _masterPresence.live === live ? _masterPresence.since : now;
  _masterPresence = { live, since, observedAt: now };
}

/**
 * What each code a sender can receive from `peerReachability` means — what
 * the peer is doing as far as the monitor observed, and so what waiting will
 * or will not fix. The ONE declaration of the vocabulary: the peers route
 * returns `meaning` beside `reason` from it, and `tc message status` prints
 * that field rather than keeping a copy (`lib/tc-verbs.js` stays free of this
 * module). Its producers are the return sites of `_judgeSession`, the
 * `pane-`-prefixed reasons of `_assessPane`/`_assessActivity`, and the answers
 * `peerReachability`/`_noteVerdict` build themselves;
 * `test/medusa-wake.test.js` derives the emitted codes from those sites and
 * requires each to be declared here.
 * @type {Readonly<Object<string, string>>}
 */
const PEER_REASON_MEANINGS = Object.freeze({
  'nudged': 'the session was told about its mail and has not marked it handled yet',
  'no-mail': 'the session has no unread mail — anything you sent has been read or has not arrived',
  'non-actionable-notice-only': 'every unhandled message is a system notice with nothing to act on (a shared-doc update), and this project has configured the nudge to stay quiet for those; the session finds it only when it checks its inbox',
  'wake-not-opted-in': 'the session has not opted into wake nudges, so nothing will tell it about your message; it finds it only when it checks its inbox',
  'pane-at-prompt': 'the session is at rest and a nudge is about to be typed',
  'pane-no-prompt': 'the pane shows no input prompt (a dialog, a menu, or a scrolled pane); the nudge waits until it returns to its prompt',
  'pane-composer-has-input': 'someone is typing in the session\'s input box; the nudge waits so it does not paste over their text',
  'pane-turn-in-flight': 'the session is mid-turn; the nudge waits for it to finish',
  'pane-agents-running': 'the session has subagents running; the nudge waits for them to finish',
  'pane-not-at-rest': 'the engine is not showing its at-rest marker (busy, or in a dialog or menu); the nudge waits',
  'pane-waiting-operator-prompt': 'the pane shows Claude Code\'s own interactive `AskUserQuestion` selector (#3568) — this is a fleet-rule violation in an autonomous lane, not a dialog waiting will clear; the pending question needs routing through Medusa (scope/sequencing) or `tc decision ask` (a genuine Operator-only blocker), not an answer typed into the menu',
  'pane-engine-starting': 'the engine\'s own screen says it is still starting (its header says so, or it shows the rows it opens or resumes with and not yet the ones it draws at rest), so its input box is not yet in use; the nudge waits until the screen shows the engine has started',
  'engine-thread-busy': 'the engine reports, through its own protocol, that the session is mid-turn; the nudge waits for it to finish',
  'engine-channel-absent': 'the session\'s engine is judged through its native channel and this session has none (it was launched without one, or it closed), so the nudge is held rather than read from the pane; relaunching the session restores wakes',
  'master-engine-unobserved': 'the Admin-PM runs an engine that is judged through a native channel, and Admin-PM never has one, so its nudge is held rather than read from the pane; a relaunch does not change this',
  'engine-thread-settling': 'the engine has only just reported, through its own protocol, that the session is idle; the nudge waits one monitor interval so it is not typed onto a screen the engine is still drawing',
  'engine-folder-untrusted': 'the engine\'s own configuration has an entry for the session\'s folder that does not trust it, so no nudge is typed there; the recipient\'s operator may set that entry to trusted, which resumes nudges within a few monitor intervals, or leave it and have the mail read by hand',
  'engine-thread-unknown': 'the session has a native engine channel but it has not confirmed the session is idle (not asked yet, no answer, or an answer it could not prove); the nudge waits rather than guessing from the pane',
  'engine-version-mismatch': 'the engine server this session runs on reports another version than the one the session was launched on, so nothing it says can be relied on and no nudge is typed; this does not clear by itself, and relaunching the session restores wakes',
  'pane-writing': 'the session\'s transcript is still moving; the nudge waits for it to settle',
  'pane-capture-failed': 'the session\'s pane could not be read, which usually means it is ending',
  'pane-read-backoff': 'reading the session\'s pane was slow, so the monitor is leaving it alone for a while before it tries again; the nudge waits',
  'pane-read-started': 'the monitor is reading the session\'s pane and will judge it when tmux answers',
  'pane-read-stale': 'the session\'s workspace changed while its pane was being read, so that read was discarded; the next scan reads it again',
  'inject-failed': 'typing the nudge into the session failed; the monitor retries on its next tick',
  'wrap-running': 'the session is wrapping up; no nudge is typed while a wrap runs',
  'coordinator-rotating': 'the session is a coordinator in managed context rotation; no nudge is typed until its replacement context\'s resume receipt is accepted, and mail waits for it',
  'startup-not-ready': 'the session\'s launch has not yet attested READY, so no nudge is typed until the startup sequence admits it to ordinary task work',
  'startup-control-held': 'the session\'s lane is on HOLD, so its launch cannot attest READY and nothing is typed into it; a Coordinator or Operator has to release or acknowledge the hold before the startup sequence can admit it to ordinary task work',
  'startup-model-unverified': 'the session\'s launch model is not verified: it was never observed before the reconcile window closed, or the engine was seen running another model, so nothing is typed into the session; an Operator can re-verify it from the session page once the engine has taken a turn, and if another model is running the session needs a relaunch',
  'no-pane': 'the session has no terminal pane to nudge (a web UI session)',
  'unprofiled-engine': 'the session\'s engine has no wake profile, so it is never nudged',
  'no-project': 'the session\'s project could not be found',
  'config-unreadable': 'the session\'s project settings could not be read, so it is treated as not opted in',
  'not-observed': 'the wake monitor has not assessed this session yet',
  'not-running': 'the wake monitor did not find this session running on its last scan (its pane is gone, or tmux did not answer), so nothing will nudge it until it runs again',
  'unclassified': 'the wake monitor reached a verdict it has no code for — a TangleClaw defect, logged on the server'
});

/**
 * Codes with a variable tail, declared by prefix. `{tail}` is replaced with the
 * part after the prefix (a session status, a listener state).
 * @type {Readonly<Object<string, string>>}
 */
const PEER_REASON_PREFIX_MEANINGS = Object.freeze({
  'session-': 'the session is in state {tail}, not active',
  'listener-': 'the session\'s switchboard listener is in state {tail}, not listening, so its mail is not arriving'
});

/**
 * The declared meaning of a reason code, or null for a code nothing declares
 * (an unknown code is relayed as-is by its readers, never given a guessed meaning).
 * @param {string} code - A reason code.
 * @returns {string|null}
 */
function peerReasonMeaning(code) {
  if (typeof code !== 'string' || !code) return null;
  if (Object.prototype.hasOwnProperty.call(PEER_REASON_MEANINGS, code)) return PEER_REASON_MEANINGS[code];
  for (const [prefix, template] of Object.entries(PEER_REASON_PREFIX_MEANINGS)) {
    if (code.startsWith(prefix) && code.length > prefix.length) {
      return template.replace('{tail}', code.slice(prefix.length));
    }
  }
  return null;
}

/**
 * The monitor's latest verdict on a peer, addressed by workspace id — the
 * sender-side answer to "why has this session not picked up my message?".
 *
 * **A reason code, never pane content.** The verdict names which gate fired
 * (`pane-no-prompt`, `wake-not-opted-in`, `no-mail`, …); nothing captured from
 * the pane is kept in the monitor's state, so nothing captured can leak here.
 *
 * **Observed, never inferred.** The answer is whatever the monitor last
 * decided on its own tick. A local session it has not scanned yet reads
 * `not-observed` rather than a guessed state, and a workspace id no live
 * TangleClaw session holds reads `local: false` — this host cannot see that
 * peer's pane, and saying anything more would be the guess this read exists to
 * replace. `observedAt` travels with every verdict so a stale one is visible
 * as stale, and `monitorRunning` says whether anything is still refreshing it.
 *
 * Resolution runs over the same session list the monitor scans, plus the
 * Project Master, matching the id first against each running listener and then
 * against the persisted registry — a session whose listener is toggled off
 * still holds its id, and is still this host's to report on.
 *
 * **The Master is the one candidate that can be matched while not running.**
 * Project candidates come from the live session list, so an ended one drops
 * out and reads `local: false`. The Master is always a candidate — matched by
 * its listener key or its home-pinned registry id, never by probing tmux here —
 * so it would otherwise read `not-observed` forever once it stopped. Instead
 * its answer follows what the monitor itself last observed, in the same
 * observed-with-timestamps shape as every verdict: when the latest tick found
 * no Master to scan, it reads `not-running` with that tick's `observedAt`, and
 * `monitorRunning` says whether that observation is still being refreshed.
 * It stays `local: true` — it is still this host's Master, only stopped.
 *
 * Every local answer carries `meaning`, the declared description of its
 * `reason` (`PEER_REASON_MEANINGS`), or null for a code nothing declares.
 *
 * @param {string} workspaceId - The peer's switchboard workspace id.
 * @returns {{workspaceId: string, local: false}|{workspaceId: string, local: true,
 *   reason: string, meaning: (string|null), class: string, nextAction: string,
 *   nextActionMeaning: string, since: (string|null), observedAt: (string|null),
 *   monitorRunning: boolean}}
 */
function peerReachability(workspaceId) {
  const id = String(workspaceId == null ? '' : workspaceId);
  const candidates = _internal.listLiveAll().map((s) => ({ key: s.id, record: s }));
  // The Master is matched by its listener key without probing tmux: a silent
  // tmux would otherwise read the Master's own id as "not a TangleClaw peer".
  candidates.push({ key: _internal.masterKey(), record: null });

  const registered = _registryLookup();
  const match = candidates.find((c) => _internal.getStatus(c.key).workspaceId === id)
    || candidates.find((c) => registered(c) === id);
  if (!id || !match) return { workspaceId: id, local: false };

  const st = _sessions.get(match.key);
  let verdict = st && st.verdict;
  if (match.record === null && _masterPresence && !_masterPresence.live) {
    verdict = { reason: 'not-running', since: _masterPresence.since, observedAt: _masterPresence.observedAt };
  }
  const reason = verdict ? verdict.reason : 'not-observed';
  // What the reason means for the sender (#2086): whether waiting fixes it,
  // someone has to act, or the recipient is gone. From the one classifier the
  // fleet's undelivered view uses, so the two cannot disagree. A stopped
  // monitor retries nothing, so its answer never tells a sender to wait.
  const monitorRunning = _timer !== null;
  const disposition = classifyForSender(reason, { monitorRunning });
  return {
    workspaceId: id,
    local: true,
    reason,
    meaning: peerReasonMeaning(reason),
    class: disposition.class,
    nextAction: disposition.nextAction,
    nextActionMeaning: disposition.nextActionMeaning,
    since: verdict ? verdict.since : null,
    observedAt: verdict ? verdict.observedAt : null,
    monitorRunning
  };
}

/**
 * The monitor's latest verdict on a session it scans, by session id (#2086).
 * Read-only: what was last stamped, and when. Null for a session the monitor
 * has not assessed.
 * @param {string|number} sessionId - Session id, or the Master's key.
 * @returns {{reason: string, since: string, observedAt: string}|null}
 */
function verdictFor(sessionId) {
  const st = _sessions.get(sessionId);
  return st && st.verdict ? { ...st.verdict } : null;
}

/**
 * Whether the monitor's timer is armed. A stopped monitor retries nothing, so
 * nothing may be described as "the monitor retries by itself" while this is false.
 * @returns {boolean}
 */
function isRunning() {
  return _timer !== null;
}

/**
 * Whether the monitor's last tick found the Project Master running. Null
 * before any tick has asked, which is not knowing, not "not running".
 * @returns {boolean|null}
 */
function masterIsLive() {
  return _masterPresence ? _masterPresence.live : null;
}

/**
 * The live session on this host that holds a workspace id, if any (#1839).
 * The same match `peerReachability` makes, returned as identity rather than a
 * verdict: a message to a workspace some live session here holds can be
 * supervised by this host; any other workspace cannot.
 * @param {string} workspaceId - The workspace id to look up.
 * @returns {{sessionKey: string, sessionId: (string|null), projectId: (number|null)}|null}
 */
function localParticipant(workspaceId) {
  const id = String(workspaceId == null ? '' : workspaceId);
  if (!id) return null;
  const candidates = _internal.listLiveAll().map((s) => ({ key: s.id, record: s }));
  candidates.push({ key: _internal.masterKey(), record: null });
  const registered = _registryLookup();
  const match = candidates.find((c) => _internal.getStatus(c.key).workspaceId === id)
    || candidates.find((c) => registered(c) === id);
  if (!match) return null;
  return {
    sessionKey: String(match.key),
    sessionId: match.record ? String(match.record.id) : null,
    projectId: match.record && Number.isInteger(match.record.projectId) ? match.record.projectId : null
  };
}

/**
 * A registry matcher for ONE peer lookup. Each project's registry file is read
 * at most once however many of its sessions are candidates, and a lookup that
 * fails logs one line however many candidates it fails for — so a sender
 * polling `tc message status` against an unreadable registry costs one warning
 * per request, not one per live session.
 * @returns {function({key: (string|number), record: (object|null)}): (string|null)}
 *   Maps a candidate to its registered workspace id, or null.
 */
function _registryLookup() {
  const files = new Map();
  let warned = false;
  /**
   * Read a project's registry map through the per-lookup cache.
   * @param {string} projectPath - The project directory.
   * @returns {Object<string, string>} Session id → workspace id.
   */
  const read = (projectPath) => {
    if (!files.has(projectPath)) files.set(projectPath, _internal.readRegistry(projectPath));
    return files.get(projectPath);
  };
  /**
   * @param {{key: (string|number), record: (object|null)}} candidate
   * @returns {string|null}
   */
  const match = (candidate) => {
    try {
      return _internal.registeredWorkspaceId(candidate, read);
    } catch (err) {
      if (!warned) {
        warned = true;
        log.warn('medusa-wake: registry read failed while resolving a peer (reported once per lookup)', {
          error: err.message
        });
      }
      return null;
    }
  };
  return match;
}

/**
 * The workspace id the registry holds for a scan candidate, or null. Throws on
 * a failed read; `_registryLookup` catches it, so an unreadable registry is
 * "no match here", which leaves the id `local: false` unless a running
 * listener claimed it first.
 * @param {{key: (string|number), record: (object|null)}} candidate - A live
 *   session record, or the Master (null record).
 * @param {function(string): Object<string, string>} read - The lookup's cached
 *   registry reader.
 * @returns {string|null}
 */
function _registeredWorkspaceId(candidate, read) {
  if (candidate.record === null) {
    const target = require('./master').masterMedusaTarget();
    return read(target.projectPath)[String(target.sessionId)] || null;
  }
  const project = _internal.getProject(candidate.record.projectId);
  return project ? read(project.path)[String(candidate.key)] || null : null;
}

/**
 * Start the monitor. Idempotent — a second call while running is a no-op.
 * @param {object} [opts]
 * @param {number} [opts.intervalMs=5000] - Tick cadence.
 * @returns {void}
 */
function start(opts = {}) {
  if (_timer) return;
  const intervalMs = opts.intervalMs || DEFAULT_INTERVAL_MS;
  try {
    // #3830: fixes, on the first start after an upgrade, the instant from
    // which answers are announced.
    if (require('./store').getDb()) require('./interactive-decision-routing').ensureDecisionResumeLedger(_internal.now());
  } catch (err) {
    log.warn('medusa-wake: the decision resume ledger could not be installed; the first look will try again', { error: err.message });
  }
  _meter.schedule(intervalMs);
  _timer = setInterval(() => {
    try {
      _tick({ scheduled: true, async: true });
    } catch (err) {
      log.warn('medusa-wake: tick error', { error: err.message });
    }
  }, intervalMs);
  if (_timer.unref) _timer.unref(); // never hold the event loop open
  log.info('medusa-wake monitor started', { intervalMs });
}

/**
 * Stop the monitor and clear all in-memory state.
 * @returns {void}
 */
function stop() {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
  _meter.unschedule();
  _meter.reset();
  _rounds = [];
  // A nudge that is half typed gets its Enter, and one not yet typed stays out.
  _internal.settleSends();
  // Any pane read still in flight answers to a monitor that no longer exists,
  // and so does any look that was requested or booked.
  _generation += 1;
  _requested.clear();
  for (const st of _sessions.values()) _cancelFollowUp(st);
  _sessions.clear();
  _masterPresence = null;
  _masterAsk = null;
  _lastMedusaDeliveryPruneAt = 0;
}

/**
 * The production `listLiveAll` seam, kept as a named reference so
 * `_internal.launchSequence` below can tell a test that stubbed
 * `_internal.listLiveAll` (every legacy wake test suite, none of which also
 * stub `launchSequence`) apart from production or a test that stubs
 * `launchSequence` itself (`test/medusa-wake.test.js`'s `installWorld`).
 * @returns {object[]}
 */
function _defaultListLiveAll() {
  return require('./store').sessions.listLiveAll();
}

/** Injectable seams (lazy requires, so no require cycles). */
const _internal = {
  listLiveAll: _defaultListLiveAll,
  transportFor: (session) => wakeTransports.forSession(session),
  newNonce: () => wakeTransports.newNonce(),
  deliverSettlement: _deliverSettlement,
  nextSettlement: _nextSettlement,
  hostMail: _hostMail,
  recordWakeFacts: (workspaceId, fact, opts) => require('./medusa-exchanges').recordWakeForRecipient(workspaceId, fact, opts),
  unsettledAttemptNonce: _durableUnsettledAttemptNonce,
  // #2716 -- right after a `wake_not_accepted` receipt, run the watchdog's
  // own durable re-arm check immediately for this workspace, rather than
  // waiting for its next periodic tick (up to 30s away).
  rearmWorkspace: (workspaceId) => require('./medusa-watchdog').rearmWorkspace(workspaceId),
  rearmDue: (workspaceId) => (workspaceId ? require('./medusa-exchanges').rearmDue(workspaceId) : false),
  pendingWakeCount: (workspaceId) => require('./medusa-exchanges').pendingWakeCount(workspaceId),
  noteAwaitingRead: (workspaceId) => require('./medusa-exchanges').noteAwaitingRead(workspaceId),
  alreadyAttempted: (workspaceId, hubIds) => (workspaceId ? require('./medusa-exchanges').alreadyAttempted(workspaceId, hubIds) : false),
  awaitingReadiness: (workspaceId) => (workspaceId ? require('./medusa-exchanges').awaitingReadiness(workspaceId) : false),
  noteReadiness: (workspaceId) => require('./medusa-exchanges').noteReadiness(workspaceId),
  verifySubmission: (tmuxName, engineId, nonce) => require('./wrap-delivery-receipt').verifySubmission(tmuxName, engineId, nonce),
  getProject: (projectId) => require('./store').projects.get(projectId),
  // The periodic delivery-ledger sweep's own seams (#2720): every known
  // (non-archived) project, and the store's two sweeps `record()` already runs
  // for itself, one project's ended sessions and the rows of no session. This
  // just calls them independently, on a cadence, for projects `record()` has
  // stopped reaching.
  listProjects: () => require('./store').projects.list(),
  pruneMedusaDeliveries: ({ projectId }) => require('./store').medusaDeliveries.pruneEndedSessions(projectId),
  pruneUnattachedMedusaDeliveries: () => require('./store').medusaDeliveries.prune(),
  loadProjectConfig: (projectPath) => require('./store').projectConfig.load(projectPath),
  wrapRunning: (projectName) => require('./wrap-run-registry').get(projectName).running,
  // #1321 — the wake gate's own action site for the one-shot stale warning;
  // a no-op unless `projectName` actually holds a stale run right now.
  warnStaleWrap: (projectName) => require('./wrap-run-registry').warnStale(projectName, 'wake'),
  getStatus: (sessionId) => require('./medusa').getStatus(sessionId),
  // Read for every session with mail in every round, and nobody is shown the result: without the senders' role names (#4419).
  getMessages: (sessionId) => require('./medusa').getMessages(sessionId, { roleLabels: false }),
  capturePane: (session, options) => require('./tmux').capturePane(session, options),
  // The non-blocking read the timer-driven tick uses (#2086). `capturePane`
  // and `cursorInfo` stay as the synchronous seams a hand-driven tick reads.
  readPaneAsync: (session, options) => require('./tmux').readPaneAsync(session, options),
  cursorInfo: (session) => require('./tmux').cursorInfo(session),
  injectCommand: (projectName, command, { async = false, ...options } = {}) => (async
    ? require('./sessions').injectCommandAsync(projectName, command, options) : require('./sessions').injectCommand(projectName, command, options)),
  // The raw-key seam a stranded-nudge resubmit presses Enter through (#1621)
  // — the same primitive the folder-trust dialog answerer uses, bypassing
  // `injectCommand`'s text-send gates deliberately: there is no text to send,
  // only a bare key, and `_attemptResubmit` re-verifies the pane itself
  // immediately beforehand rather than relying on those gates.
  sendRawKey: (session, key) => require('./tmux').sendRawKey(session, key),
  // The Master's two seams, lazy like the rest so requiring this module never
  // pulls `lib/master.js` (and its store/engine graph) in behind it.
  masterWakeRecord: (options) => require('./master').masterWakeRecord(options),
  // Whether the Master runs, asked without blocking (#4055).
  probeMaster: () => require('./tmux').probeSessionAsync(require('./master').MASTER_TMUX_SESSION, PANE_READ_TIMEOUT_MS),
  injectMaster: (command) => require('./master').injectMasterCommand(command),
  apiOrigin: _apiOrigin,
  // `injectMaster` for a look that must not hold the thread (#4129). Replacing
  // `injectMaster` replaces this too, so a test needs to replace only one.
  injectMasterAsync: (command) => (_internal.injectMaster === _injectMasterHoldingThread
    ? require('./master').injectMasterCommandAsync(command) : _internal.injectMaster(command)),
  settleSends: () => require('./tmux').settleSends(),
  openChannel: (sessionId) => require('./store').startupControlChannels.getOpenBySession(sessionId),
  // #1633 R5 — a session with no bound sequence in PRODUCTION (or in
  // `test/medusa-wake.test.js`, which stubs this seam itself) answers `null`,
  // which the #1633 gate above holds on. A legacy wake-test suite that stubs
  // only `listLiveAll` with a synthetic session never minted a sequence for
  // it either, so an unstubbed real store read would answer the same `null`
  // for a reason that has nothing to do with #1633 — hence the check against
  // `_defaultListLiveAll`: only a caller using the REAL session list reads the
  // real store here at all.
  launchSequence: (sessionId) => {
    const seq = require('./store').launchSequences.getBySession(sessionId);
    if (seq) return seq;
    if (_internal.listLiveAll !== _defaultListLiveAll) {
      return { applicability: 'not-applicable', readyAt: null, recovery: 'none', preflight: null, recoveryClearedAt: null };
    }
    return null;
  },
  isNotApplicableDamagedHandoff: (sequence) => require('./launch-recovery-clear').isNotApplicableDamagedHandoff(sequence),
  // #3578: the two facts that turn a startup hold into a hard blocker. Lazy
  // like every seam here -- `lib/sessions.js` requires this module at load,
  // so a top-level require of it from here would close a cycle.
  controlBlocking: (projectId) => {
    const controlState = require('./control-state');
    return controlState.blockingOf(require('./store').control.getOpenForProject(projectId));
  },
  startupReadiness: (sequence) => require('./sessions').startupReadiness(sequence),
  declaresObserver: (engineId) => require('./startup-control').declaresObserver(engineId, (id) => require('./engines').resolveProfile(id)),
  observeActivity: (target) => require('./startup-control').observeActivity(target),
  rotationOpen: (projectId) => !!require('./coordinator-rotation').openRotation(projectId),
  channelAdapter: (channel) => {
    const { ADAPTERS } = require('./startup-control');
    return Object.prototype.hasOwnProperty.call(ADAPTERS, channel.adapter) ? ADAPTERS[channel.adapter] : null;
  },
  // With no database open there are no decisions to read, which is not a fault.
  answeredDecision: (session) => (require('./store').getDb()
    ? require('./interactive-decision-routing').nextAnsweredDecision(session, _internal.now())
    : null),
  claimDecisionResume: (id) => require('./interactive-decision-routing').claimDecisionResume(id, _internal.now()),
  settleDecisionResume: (id, receipt) => require('./interactive-decision-routing').settleDecisionResume(id, receipt, _internal.now()),
  recordDelivery: (entry) => require('./store').medusaDeliveries.record(entry),
  // Peer resolution (#918). The Master's listener key, read lazily for the same
  // reason as its other seams.
  masterKey: () => require('./master').MASTER_MEDUSA_KEY,
  registeredWorkspaceId: _registeredWorkspaceId,
  readRegistry: (projectPath) => require('./medusa-registry').readWorkspaceIds(projectPath),
  // Run something on the next turn of the event loop, and a timer that must
  // not hold the process open: seams so a test can drive both.
  defer: (fn) => { setImmediate(fn); },
  setTimer: (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
  clearTimer: (t) => { clearTimeout(t); },
  now: () => Date.now(),
  // The idle streak the pane gate asks for. A seam so a test can show that no
  // other gate leans on it.
  idleTicksRequired: () => IDLE_TICKS_REQUIRED,
  // Monotonic milliseconds for the tick meter. Separate from `now`, which
  // tests pin to a wall-clock instant.
  clock: () => require('node:perf_hooks').performance.now(),
  tick: _tick
};

/** The shipped `_internal.injectMaster`, to tell it from one a test put there. */
const _injectMasterHoldingThread = _internal.injectMaster;

module.exports = {
  start,
  stop,
  wakeStallSummary,
  wakeBlockFor,
  tickMetrics,
  requestScan,
  noteContextCleared,
  WAKE_STALL_ALERT_MS,
  NUDGE_STALL_ALERT_MS,
  UNCONFIRMED_IDLE_REARM_MS,
  peerReachability,
  verdictFor,
  masterIsLive,
  isRunning,
  localParticipant,
  peerReasonMeaning,
  PEER_REASON_MEANINGS,
  PEER_REASON_PREFIX_MEANINGS,
  _noteVerdict,
  _unsettledAttemptNonceFrom,
  assessSessionIdle,
  ACTIVITY_REASONS,
  _assessActivity,
  _notAtRestDiagnostic,
  TMUX_TAIL_LINES,
  IDLE_TICKS_REQUIRED,
  PRUNE_EVERY_MS,
  PANE_READ_TIMEOUT_MS,
  MIN_OBSERVATION_GAP_MS,
  SLOW_PANE_READ_MS,
  PANE_BACKOFF_MS,
  ENGINE_ACTIVITY_MAX_AGE_MS,
  ENGINE_SETTLING_MS,
  TURN_IN_FLIGHT_STALE_AFTER_MS,
  _assessPane,
  _paneTurnInFlight,
  _cells,
  _composerEmpty,
  wakeSignature,
  // Exported so a guard can hold the engine guide's wake table against the real
  // field set: the guide said every field but one was required for as long as
  // that was true, and nothing failed when it stopped being (#1344).
  WAKE_FIELDS,
  _wakeBlockErrors,
  _buildWakeProfiles,
  // `_paneDigest` and `_strip` are PRODUCTION dependencies of the prime-paste
  // readiness gate (`lib/sessions.js#_awaitPaneReady`), not only test seams —
  // a change to the digest's composer/divider trimming or the ANSI stripping
  // changes when a prime is pasted. `test/prime-readiness-gate.test.js`
  // exercises the real digest against that gate.
  _paneDigest,
  _strip,
  locateComposer,
  readComposerDraft,
  isOwnNudge,
  restsOnStrayText,
  isTerminalReplyResidue,
  _composerHoldsOnlyTerminalReply,
  COMPOSER_VERBATIM_MAX,
  _isDivider,
  _glyphLeads,
  _nudgeLine,
  _nudgeLineFor,
  markNoWake,
  _resetNoWakeForTesting,
  _isNoWakeEntry,
  _isNonActionableSystemNotice,
  _internal
};

// A getter, not a value: the table is derived from the engine profiles the
// store holds, and the store is not populated until `store.init()` — which
// `server.js` runs AFTER requiring this module. Exposed as a property so every
// consumer keeps writing `medusaWake.ENGINE_WAKE_PROFILES[engineId]` and pays
// the ordering no attention. The one thing that does NOT work is
// destructuring it at require time (`const { ENGINE_WAKE_PROFILES } = ...`):
// that reads the getter once, at exactly the moment the answer is still empty.
Object.defineProperty(module.exports, 'ENGINE_WAKE_PROFILES', {
  get: _resolveWakeProfiles,
  enumerable: true
});
