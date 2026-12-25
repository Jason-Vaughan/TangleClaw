'use strict';

/**
 * The unified, GitHub-direct roadmap projection (#3665): one `roadmap.json`-
 * shaped document, built straight from live GitHub Milestones/Issues/PRs
 * (`gh`'s own GraphQL-backed `--json` fields — `closingIssuesReferences` on a
 * PR, `closedByPullRequestsReferences`/`stateReason` on an issue — never a
 * manual `roadmap2-data.json` milestone-title mapping), meant to power BOTH
 * the in-app Roadmap/Sprint & Cars tabs (`public/sprint-wave-ui.js`, which
 * renders this feed inline rather than through a separate dynamically-
 * loaded script — see its own module doc for why) and, eventually, a
 * dynamic public board —
 * replacing the 15-minute local LaunchAgent scrape/rebuild pipeline
 * (`TangleClaw-Shared/roadmap-board/{reconcile-milestones.py,
 * build-roadmap2.py,publish-public-roadmap.sh}`, a separate project this
 * module never writes).
 *
 * Per-issue state (#3631's "7 live status pills") is a SIMPLIFIED
 * approximation of that same pipeline's `build-roadmap2.py#state_of()`: it
 * mirrors that function's seven-state vocabulary (`STATE_TEXT`) and its
 * live-PR-signal precedence (blocked > in-review > deployed > in-progress >
 * open) exactly for the portion derivable from live GitHub facts alone, and
 * never silently guesses a stronger state than the live facts support on
 * its own — it reads `in-progress` or `open`, never `deployed`/`blocked`/
 * `in-review` without a live signal backing it. #3737: {@link
 * applyProgressAudits} (and `getRoadmapFeed`'s own optional
 * `readProgressAudits`) closes the one gap that caveat used to describe —
 * that other pipeline's manually-curated `progress_audits` overlay (a
 * human-reviewed finding per issue, used there to resolve cases live PR
 * state alone can't settle) can now upgrade an issue past its live-only
 * guess, the one deliberate exception to "never guesses a stronger state":
 * a curated finding is exactly the human judgement the live classifier has
 * no access to by itself. Still read-only and still fully optional — a
 * caller that never wires a reader gets exactly the live-only feed as
 * before #3737.
 *
 * #3803: a PR links to an issue through GitHub's closing references AND
 * through `Fixes`/`Closes`/`Refs #N` trailer lines in its body and (open
 * PRs) commits ({@link prIssueLinks}); and an optional live-lane reader
 * ({@link applyLaneSignals}) supplies the `In progress`/`Blocked` states a
 * TangleClaw lane's workload or a held merge carry, which GitHub alone never
 * shows.
 *
 * `fetchRoadmapFeed` always does real work (an unauthenticated-rate-limit
 * fallback is `getRoadmapFeed`'s job, via a disk cache, not this function's);
 * every GitHub read goes through an injected `deps` function so this module
 * never has an opinion about the real `gh` binary's location or a live
 * network's own latency, and a test never shells out.
 *
 * @module lib/roadmap-feed
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const stagedWrite = require('./staged-write');

/** Schema tag of the roadmap feed document. */
const SCHEMA = 'tc.roadmap-feed/v1';

/** File name of the cache, under `<base>/roadmap-feed/`. */
const CACHE_DIR = 'roadmap-feed';
const CACHE_FILE = 'v1.json';
const STAGING_PREFIX = '.v1.json.';

/** A few hundred issues across a dozen releases is still well under this. */
const MAX_BYTES = 4 * 1024 * 1024;

/** How many open+closed issues/PRs one fetch considers — a rollup, not a full archive. */
const FETCH_LIMIT = 300;

/** A milestone titled e.g. "v6.8.14: ..." or "6.8.14 ..." — the bare semver prefix is the release's own version key. */
const VERSION_RE = /^v?(\d+\.\d+\.\d+)/;

/**
 * The 7 pill states, in the same order and wording as `build-roadmap2.py`'s
 * own `STATE_TEXT` (closed/dropped/blocked/in-review/deployed/in-progress/
 * open), for a legend `public/v6-roadmap-view.js` renders once per board.
 */
const LEGEND = Object.freeze([
  { key: 'closed', label: 'Completed' },
  { key: 'dropped', label: 'Not planned' },
  { key: 'blocked', label: 'Blocked' },
  { key: 'in-review', label: 'In review' },
  { key: 'deployed', label: 'Deployed, awaiting a check' },
  { key: 'in-progress', label: 'In progress' },
  { key: 'open', label: 'Not started' }
]);

/** `{closed: 'Completed', ...}` — the same mapping as {@link LEGEND}, keyed for a single lookup. */
const STATE_LABELS = Object.freeze(Object.fromEntries(LEGEND.map((e) => [e.key, e.label])));

/**
 * `progress_audits`' own `finding` vocabulary (a human-reviewed judgement,
 * `roadmap-board/build-roadmap2.py`'s external, editorial overlay) mapped
 * onto {@link LEGEND}'s 7 live-signal pill keys (#3737). Verified directly
 * against that pipeline's own `state_of()`: it never derives `closed` from
 * a `"completed"` finding alone on a still-open issue — only the issue's
 * OWN live GitHub closed/dropped state ever does that (`state_of` returns
 * early on `live in CLOSED_STATES`, before `progress_audits` is even
 * consulted) — so `completed`/`not-started`/`dropped` are deliberately
 * absent here: live GitHub facts already answer those, and the overlay
 * finding is bookkeeping, never a state-changing signal, for any of them.
 */
const FINDING_TO_STATE = Object.freeze({
  blocked: 'blocked',
  'in-review': 'in-review',
  deployed: 'deployed',
  'in-progress': 'in-progress',
  partial: 'in-progress'
});

/**
 * Live states strong enough that the curated overlay never overrides them
 * (#3737, PRR-A & PRR-B Blocking 1 on PR #3751) — mirrors
 * `build-roadmap2.py#state_of()`'s own precedence exactly: `closed`/
 * `dropped` return immediately (an issue's own GitHub state, never
 * revisited), and a LIVE `blocked`/`in-review` signal (a real open PR with
 * changes requested, or a real open non-draft PR) is checked and returned
 * BEFORE that function ever reads `progress_audits` at all. The overlay can
 * only ever act on an issue still reading `open`/`in-progress`/`deployed`.
 */
const OVERLAY_PROTECTED_STATES = Object.freeze(new Set(['closed', 'dropped', 'blocked', 'in-review']));

/**
 * A checkable reason for a LIVE-blocked issue (#3737's "blocked-attention
 * reasons", `build-roadmap2.py#attention_reason()`'s own concept) — this
 * module only has one live blocking signal ({@link _openIssueState}'s
 * `CHANGES_REQUESTED` check), so the reason it can state is exactly that
 * signal, naming the PR that triggered it.
 * @param {Array<{state: string, isDraft?: boolean, reviewDecision?: string, number: number}>} linkedPrs
 * @returns {string|null}
 */
function _liveBlockedReason(linkedPrs) {
  const blocking = (Array.isArray(linkedPrs) ? linkedPrs : [])
    .find((p) => p && p.state === 'OPEN' && p.reviewDecision === 'CHANGES_REQUESTED');
  return blocking ? `Changes requested on PR #${blocking.number}` : null;
}

/**
 * Overlay a `progress_audits`-shaped overlay (`roadmap2-data.json`'s own
 * `progress_audits` array — a list of `{version, issues: {<issueNumber>:
 * {finding, note?, summary?}}}` entries) onto an already-assembled feed
 * document (#3737). Pure: returns a new document, never mutates `doc`.
 *
 * An audit entry only ever matches a release by its bare version number and
 * an issue by its number — a release or issue the overlay never mentions is
 * returned byte-identical to the input, and an unrecognised `finding` value
 * (the overlay's own vocabulary can grow) is ignored rather than guessed at.
 * An issue already in an {@link OVERLAY_PROTECTED_STATES} live state is
 * also returned untouched — live GitHub precedence, not the overlay, wins
 * (PRR-A & PRR-B Blocking 1 on PR #3751). A finding that resolves to
 * `blocked` carries its own `note` forward as `blockedReason` when one is
 * given, the same "a checkable reason" contract {@link _liveBlockedReason}
 * gives a live-blocked issue.
 * @param {object} doc - A `tc.roadmap-feed/v1` document (see {@link assembleRoadmapFeed}).
 * @param {Array<{version: (string|number), issues?: Object<string, {finding?: string, note?: string, summary?: string}>}>} [progressAudits]
 * @returns {object} A new document with the overlay applied.
 */
function applyProgressAudits(doc, progressAudits) {
  const audits = Array.isArray(progressAudits) ? progressAudits : [];
  if (!doc || !Array.isArray(doc.releases) || !audits.length) return doc;
  const findingsByVersion = new Map();
  for (const audit of audits) {
    if (!audit || (typeof audit.version !== 'string' && typeof audit.version !== 'number')) continue;
    const bare = String(audit.version).replace(/^v/, '');
    const issues = audit.issues && typeof audit.issues === 'object' ? audit.issues : {};
    if (!findingsByVersion.has(bare)) findingsByVersion.set(bare, {});
    Object.assign(findingsByVersion.get(bare), issues);
  }
  if (!findingsByVersion.size) return doc;

  const releases = doc.releases.map((release) => {
    const bare = String(release.version).replace(/^v/, '');
    const findings = findingsByVersion.get(bare);
    if (!findings) return release;
    let changed = false;
    const issues = release.issues.map((issue) => {
      if (OVERLAY_PROTECTED_STATES.has(issue.state)) return issue;
      const found = findings[String(issue.number)];
      const mapped = found && FINDING_TO_STATE[found.finding];
      if (!mapped || mapped === issue.state) return issue;
      changed = true;
      const next = { ...issue, state: mapped, label: STATE_LABELS[mapped], auditOverride: true };
      if (mapped === 'blocked' && typeof found.note === 'string' && found.note) next.blockedReason = found.note;
      return next;
    });
    if (!changed) return release;
    const counts = Object.fromEntries(LEGEND.map((e) => [e.key, 0]));
    for (const i of issues) counts[i.state] = (counts[i.state] || 0) + 1;
    return { ...release, issues, pillCounts: counts };
  });

  return { ...doc, releases };
}

/** The keyword families a link can start with, and how each links (#3803). */
const LINK_KEYWORD_SRC = '(close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|references?|related\\s+to|part\\s+of)';

/** One or more same-repo `#N` after a keyword: `#1`, `#1, #2 and #3`, `#1 / #2`. */
const REF_LIST_SRC = '((?:#\\d+)(?:\\s*(?:,|and|&|\\/)?\\s*#\\d+)*)';

/** Optional Markdown emphasis around a keyword clause (`**Refs #1**`). */
const EMPHASIS_SRC = '(?:\\*\\*|__|\\*|_)?';

/**
 * A link clause at the START of a line (#3803 R2, PRR-A B1): at most three
 * spaces of indentation (four, or a tab, is an indented code block — PRR-B),
 * an optional list bullet and optional emphasis, then the keyword and its
 * `#N` list — the conventional `Fixes #N` / `- **Refs #N**` trailer line,
 * and nothing else.
 */
const LINE_LINK_RE = new RegExp(`^ {0,3}(?:[-*+][ \\t]+)?${EMPHASIS_SRC}${LINK_KEYWORD_SRC}\\b\\s*:?\\s*${REF_LIST_SRC}`, 'i');

/**
 * A further clause chained onto a link line with `/`, `;`, `,`, `|` or
 * `and` — `Refs #1 / Fixes #2 / Refs #3`, the form this fleet's own PR
 * bodies use.
 */
const CHAINED_LINK_RE = new RegExp(`^${EMPHASIS_SRC}\\s*(?:[/;,|]|and)\\s*${EMPHASIS_SRC}${LINK_KEYWORD_SRC}\\b\\s*:?\\s*${REF_LIST_SRC}`, 'i');

/**
 * What may follow a link line's last reference (#3803 R3, PRR-A B1): nothing
 * (or a closing emphasis and a full stop); a description after an explicit
 * dash separator — an em dash, an en dash or a spaced hyphen — as in
 * `- **Refs #N** — what it does`; or one parenthetical. Anything else — a
 * sentence continuing straight on ("Fixes #N are not part of this change",
 * "Refs #N is only an example", "Fixes #N? No …") — makes the line prose,
 * not a link.
 */
const LINK_TAIL_RE = new RegExp(`^${EMPHASIS_SRC}(?:\\s*\\.?\\s*$|\\s*(?:\u2014|\u2013|\\s-\\s)\\s*\\S.*$|\\s*\\([^)]*\\)\\s*\\.?\\s*$)`);

/**
 * Every `#N` in a link clause's captured list.
 * @param {string} list
 * @returns {number[]}
 */
function _refNumbers(list) {
  return [...String(list).matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
}

/** A line that opens a block of its own: list item, ATX heading, thematic break or code fence. */
const BLOCK_START_RE = /^ {0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$|```|~~~)/;

/**
 * Whether a quoted line's innermost content is paragraph text (#3803 R3,
 * PRR-B B2) — the only content CommonMark lets a following unmarked line
 * continue lazily. `>` markers are peeled off first; a list marker is peeled
 * too, since a list item's text is a paragraph. A heading, a thematic break,
 * a code fence, indented code or an empty quote line is not a paragraph.
 * @param {string} line - A line starting with `>`.
 * @returns {boolean}
 */
function _quotedParagraph(line) {
  let content = line;
  while (/^ {0,3}>/.test(content)) content = content.replace(/^ {0,3}> ?/, '');
  content = content.replace(/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/, '');
  if (!/\S/.test(content) || /^ {4}|^\t/.test(content)) return false;
  return !/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$|```|~~~)/.test(content);
}

/**
 * Blank out every line that is fenced code or inside a blockquote, keeping
 * the line count (#3803 R1 Arc C1, R2 PRR-A B2, R3 PRR-B B2).
 *
 * A fence opens on 3+ backticks or tildes (indented at most 3 spaces; a
 * backtick fence's info string holds no backtick) and closes only on a run of
 * the SAME character at least as long as the opener with nothing but
 * whitespace after it; an unclosed fence runs to the end of the text.
 *
 * Every `>` line is quoted. An unmarked line after it is quoted too only as
 * CommonMark's lazy continuation allows: when the quoted line before it
 * ended in paragraph text ({@link _quotedParagraph}) and the line itself does
 * not open a block of its own ({@link BLOCK_START_RE}). A blank line ends the
 * quote. So `Fixes #N` under a quoted paragraph stays quoted, while the same
 * line after a quoted heading, a quoted rule or an empty `>` is actionable.
 * @param {string} text
 * @returns {string}
 */
function _blankFencesAndQuotes(text) {
  let fence = null;
  let lazy = false;
  return String(text).split('\n').map((line) => {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      return '';
    }
    if (/^ {0,3}>/.test(line)) { lazy = _quotedParagraph(line); return ''; }
    if (lazy && /\S/.test(line) && !BLOCK_START_RE.test(line)) return '';
    lazy = false;
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { ch: open[1][0], len: open[1].length };
      return '';
    }
    return line;
  }).join('\n');
}

/**
 * Mask HTML comments (#3803 R2, PRR-B): `<!-- ... -->` is hidden from a
 * rendered PR body, so nothing inside it is a link. Multi-line comments keep
 * their line breaks; an unclosed comment runs to the end of the text.
 * @param {string} text
 * @returns {string}
 */
function _maskHtmlComments(text) {
  return String(text).replace(/<!--[\s\S]*?(?:-->|$(?![\s\S]))/g, (c) => c.replace(/[^\n]/g, '\u00b7'));
}

/**
 * Mask inline code spans (#3803 R1 Arc C1, R2 PRR-A B3): a run of N
 * backticks opens a span that closes at the next run of exactly N backticks
 * anywhere later in the text, line endings included; a run with no equal
 * closer is literal. Masked characters become `·` and line breaks are kept,
 * so text after a multi-line span never looks like the start of a line.
 * @param {string} text
 * @returns {string}
 */
function _maskInlineCode(text) {
  const src = String(text);
  let out = '';
  let i = 0;
  while (i < src.length) {
    if (src[i] !== '`') { out += src[i]; i += 1; continue; }
    let n = 0;
    while (src[i + n] === '`') n += 1;
    let j = i + n;
    let close = -1;
    while (j < src.length) {
      if (src[j] !== '`') { j += 1; continue; }
      let k = 0;
      while (src[j + k] === '`') k += 1;
      if (k === n) { close = j; break; }
      j += k;
    }
    if (close < 0) { out += src.slice(i, i + n); i += n; continue; }
    out += src.slice(i, close + n).replace(/[^\n]/g, '·');
    i = close + n;
  }
  return out;
}

/**
 * The issues one PR names, and how (#3803): `closes` from GitHub's own
 * `closingIssuesReferences` or a closing keyword; `refs` from a `Refs #N`
 * style keyword. An issue named both ways reads `closes`.
 *
 * #3803 R2 (PRR-A B1–B3): a keyword links ONLY in the conventional trailer
 * position — at the start of a line of the PR's body or commit messages
 * (after optional indentation, list bullet or emphasis), plus clauses
 * chained onto that line with `/`, `;`, `,`, `|` or `and` — and (R3) only
 * when the line ends there or continues past an explicit separator
 * ({@link LINK_TAIL_RE}). A keyword inside a
 * sentence ("does not fix", "cannot fix", "this also fixes") is never read
 * as a link: this function does not try to judge intent from prose, and an
 * ambiguous mention costs only a missed link, never a wrong one. HTML
 * comments, lines in fenced or indented code or blockquotes (lazy
 * continuation included) and inline code spans are excluded first. The PR title is not read, as GitHub does not
 * read closing keywords there either. GitHub's own `closingIssuesReferences`
 * are always kept.
 * @param {{body?: string, closingIssuesReferences?: Array<{number: number}>,
 *   commits?: Array<{messageHeadline?: string, messageBody?: string}>}} pr
 * @returns {Map<number, 'closes'|'refs'>}
 */
function prIssueLinks(pr) {
  const links = new Map();
  if (!pr) return links;
  for (const ref of Array.isArray(pr.closingIssuesReferences) ? pr.closingIssuesReferences : []) {
    if (ref && Number.isInteger(ref.number)) links.set(ref.number, 'closes');
  }
  const texts = [pr.body];
  for (const c of Array.isArray(pr.commits) ? pr.commits : []) {
    if (c) texts.push(c.messageHeadline, c.messageBody);
  }
  const add = (keyword, list) => {
    const kind = /^(?:close|fix|resolve)/i.test(keyword) ? 'closes' : 'refs';
    for (const n of _refNumbers(list)) {
      if (kind === 'closes' || !links.has(n)) links.set(n, kind);
    }
  };
  for (const text of texts.filter((t) => typeof t === 'string' && t)) {
    for (const line of _maskInlineCode(_blankFencesAndQuotes(_maskHtmlComments(text))).split('\n')) {
      let m = LINE_LINK_RE.exec(line);
      if (!m) continue;
      const clauses = [[m[1], m[2]]];
      let rest = line.slice(m[0].length);
      while ((m = CHAINED_LINK_RE.exec(rest))) {
        clauses.push([m[1], m[2]]);
        rest = rest.slice(m[0].length);
      }
      // #3803 R3: a link line ends at its references (see LINK_TAIL_RE);
      // one that runs on as a sentence links nothing at all.
      if (!LINK_TAIL_RE.test(rest)) continue;
      for (const [keyword, list] of clauses) add(keyword, list);
    }
  }
  return links;
}

/**
 * Lane workload states that mean the lane is actively on the issue (#3803).
 * `complete` is deliberately absent: a finished lane says nothing about an
 * issue GitHub itself still has open.
 */
const LANE_ACTIVE_STATES = Object.freeze(new Set(['working', 'waiting-external']));

/**
 * Lane signals that block the issue (#3803): the lane's own `blocked`
 * workload, or a HOLD/STOP its project is under.
 */
const LANE_BLOCKING_STATES = Object.freeze(new Set(['blocked', 'held', 'stopped']));

/**
 * The checkable reason a lane signal blocks an issue, naming the lane.
 * @param {{state: string, lane?: string, summary?: string}} signal
 * @returns {string}
 */
function _laneBlockedReason(signal) {
  const lane = typeof signal.lane === 'string' && signal.lane ? signal.lane : 'A lane';
  const what = signal.state === 'held' ? 'is held' : signal.state === 'stopped' ? 'is stopped' : 'reports blocked';
  const summary = typeof signal.summary === 'string' && signal.summary ? `: ${signal.summary}` : '';
  return `${lane} ${what}${summary}`;
}

/**
 * Live states a lane signal may reclassify (#3803, Architect ruling
 * A6819-G0-R3 condition 3): only an issue the live GitHub facts leave
 * `open` or `in-progress`. `closed`/`dropped`/`in-review` are authoritative
 * live precedence a lane signal never overrides, and a live `blocked`
 * already carries its own checkable reason.
 */
const LANE_OVERLAY_STATES = Object.freeze(new Set(['open', 'in-progress']));

/**
 * Overlay live TangleClaw lane signals onto a feed document (#3803): a lane
 * whose workload is `working`/`waiting-external` on an issue moves a
 * still-"Not started" issue to `in-progress`; a lane reporting `blocked`, or
 * held/stopped, moves an `open`/`in-progress` issue to `blocked`, with a
 * reason naming the lane. Any other live state is left exactly as GitHub
 * reads it ({@link LANE_OVERLAY_STATES}). Pure: returns a new document.
 * @param {object} doc - A `tc.roadmap-feed/v1` document.
 * @param {Array<{issue: number, state: string, lane?: string, summary?: string}>} [signals]
 * @returns {object}
 */
function applyLaneSignals(doc, signals) {
  const list = (Array.isArray(signals) ? signals : [])
    .filter((s) => s && Number.isInteger(s.issue) && typeof s.state === 'string');
  if (!doc || !Array.isArray(doc.releases) || !list.length) return doc;
  const blocking = new Map();
  const active = new Map();
  for (const s of list) {
    if (LANE_BLOCKING_STATES.has(s.state) && !blocking.has(s.issue)) blocking.set(s.issue, s);
    else if (LANE_ACTIVE_STATES.has(s.state) && !active.has(s.issue)) active.set(s.issue, s);
  }
  const releases = doc.releases.map((release) => {
    let changed = false;
    const issues = release.issues.map((issue) => {
      if (!LANE_OVERLAY_STATES.has(issue.state)) return issue;
      const block = blocking.get(issue.number);
      if (block) {
        changed = true;
        return { ...issue, state: 'blocked', label: STATE_LABELS.blocked, blockedReason: _laneBlockedReason(block), lane: block.lane || null };
      }
      const work = active.get(issue.number);
      if (!block && work && issue.state === 'open') {
        changed = true;
        return { ...issue, state: 'in-progress', label: STATE_LABELS['in-progress'], lane: work.lane || null };
      }
      return issue;
    });
    if (!changed) return release;
    const counts = Object.fromEntries(LEGEND.map((e) => [e.key, 0]));
    for (const i of issues) counts[i.state] = (counts[i.state] || 0) + 1;
    return { ...release, issues, pillCounts: counts };
  });
  return { ...doc, releases };
}

/** Most live lanes, and most issues per lane, {@link laneSignalsFromFleet} reads — a bound, not a typical size. */
const MAX_SIGNAL_LANES = 64;
const MAX_SIGNAL_ISSUES_PER_LANE = 32;

/**
 * Composed lane availability (`lib/workload-compose.js#AVAILABILITY`) → the
 * lane signal state {@link applyLaneSignals} reads (#3803). `AVAILABLE`,
 * `COMPLETE_NOT_CLEAR` and `UNKNOWN` say nothing about an open issue.
 */
const AVAILABILITY_TO_SIGNAL = Object.freeze({
  WORKING: 'working',
  WAITING: 'waiting-external',
  BLOCKED: 'blocked',
  HELD: 'held',
  STOPPED: 'stopped'
});

/**
 * Lane signals from the fleet's own workload composition (#3803, Architect
 * ruling A6819-G0-R3 condition 2): each live lane's composed availability
 * (`lib/workload-fleet.js#laneFor`, the same verdict `tc sessions` reads)
 * applied to the issues its workload receipt names. A working, waiting or
 * blocked lane counts only with a CURRENT receipt; a held or stopped lane
 * uses its live launch's newest receipt even though the HOLD/STOP made that
 * receipt stale, since those are still the issues the held work is on.
 * Nothing is inferred: a lane with no receipt, or one naming no issue, adds
 * no signal, and no review verdict is read at all. Pure and bounded.
 * @param {Array<{name?: (string|null), availability?: string, receiptCurrent?: boolean,
 *   receipt?: ({summary?: string, refs?: {issues?: number[]}}|null)}>} lanes
 * @returns {Array<{issue: number, state: string, lane: (string|null), summary: (string|null)}>}
 */
function laneSignalsFromFleet(lanes) {
  const signals = [];
  for (const lane of (Array.isArray(lanes) ? lanes : []).slice(0, MAX_SIGNAL_LANES)) {
    const state = lane && AVAILABILITY_TO_SIGNAL[lane.availability];
    if (!state || !lane.receipt) continue;
    const controlled = state === 'held' || state === 'stopped';
    if (!controlled && lane.receiptCurrent !== true) continue;
    const issues = lane.receipt.refs && Array.isArray(lane.receipt.refs.issues) ? lane.receipt.refs.issues : [];
    for (const issue of issues.filter(Number.isInteger).slice(0, MAX_SIGNAL_ISSUES_PER_LANE)) {
      signals.push({
        issue,
        state,
        lane: typeof lane.name === 'string' && lane.name ? lane.name : null,
        summary: typeof lane.receipt.summary === 'string' && lane.receipt.summary ? lane.receipt.summary : null
      });
    }
  }
  return signals;
}

/** A normalized `owner/repo` slug: a GitHub login, then a repository name that is not `.` or `..`. */
const REPO_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/;

/** The `owner/repo` of a GitHub milestone, issue or PR page. */
const GITHUB_ITEM_URL_RE = /^https?:\/\/github\.com\/([^/?#]+\/[^/?#]+)\/(?:milestone|issues|pull)\/\d+/i;

/**
 * A GitHub `owner/repo` slug in the one spelling two of them can be compared
 * in (#3835): trimmed and lowercased, since GitHub reads both parts without
 * regard to case.
 * @param {*} value
 * @returns {string|null} null for anything that is not one well-formed slug.
 */
function normalizeRepoSlug(value) {
  if (typeof value !== 'string') return null;
  const slug = value.trim().toLowerCase();
  return REPO_SLUG_RE.test(slug) ? slug : null;
}

/**
 * The repo the fetched rows belong to (#3835), read from the first GitHub URL
 * among them. `gh` picks the repo from the working directory and never names
 * it, so the rows' own links are the only statement of whose roadmap this is.
 * @param {Array<{html_url?: string}>} milestones
 * @param {Array<{url?: string}>} issues
 * @param {Array<{url?: string}>} pulls
 * @returns {string|null} A normalized slug, or null when no row names one.
 */
function _repoFromRows(milestones, issues, pulls) {
  for (const row of [...milestones, ...issues, ...pulls]) {
    const m = GITHUB_ITEM_URL_RE.exec(String((row && (row.html_url || row.url)) || ''));
    const slug = m ? normalizeRepoSlug(m[1]) : null;
    if (slug) return slug;
  }
  return null;
}

/** What reading the cache found. Only `ok` and `stale` carry a document. */
const STATUS = Object.freeze({
  OK: 'ok',
  STALE: 'stale',
  MISSING: 'missing',
  UNREADABLE: 'unreadable',
  INVALID: 'invalid'
});

class RoadmapFeedError extends Error {}

/**
 * The bare `X.Y.Z` a milestone title leads with, or `null` for a milestone
 * (e.g. an ops/hardware one) that names no release version at all.
 * @param {string} title
 * @returns {string|null}
 */
function extractVersion(title) {
  const m = VERSION_RE.exec(String(title || '').trim());
  return m ? m[1] : null;
}

/**
 * Live GitHub state → one of the 7 pill keys, for one already-closed issue.
 * @param {{stateReason?: string}} issue
 * @returns {'closed'|'dropped'}
 */
function _closedIssueState(issue) {
  return issue && issue.stateReason === 'NOT_PLANNED' ? 'dropped' : 'closed';
}

/**
 * Live GitHub state → one of the 7 pill keys, for one still-open issue, from
 * the PRs that name it in their own `closingIssuesReferences` (never the
 * reverse: an issue's own `closedByPullRequestsReferences` is only ever
 * populated once GitHub has ALREADY closed it, so it tells this branch
 * nothing an open issue needs).
 * @param {Array<{state: string, isDraft?: boolean, reviewDecision?: string}>} linkedPrs
 * @param {boolean} milestoneClosed - Whether the issue's own milestone (the
 *   release it targets) is itself closed — i.e. already shipped.
 * @returns {'blocked'|'in-review'|'deployed'|'in-progress'|'open'}
 */
function _openIssueState(linkedPrs, milestoneClosed) {
  const prs = Array.isArray(linkedPrs) ? linkedPrs : [];
  const open = prs.filter((p) => p && p.state === 'OPEN');
  const merged = prs.filter((p) => p && p.state === 'MERGED');
  if (open.some((p) => p.reviewDecision === 'CHANGES_REQUESTED')) return 'blocked';
  if (open.some((p) => !p.isDraft)) return 'in-review';
  if (merged.length) return milestoneClosed ? 'deployed' : 'in-progress';
  if (open.length) return 'in-progress';
  return 'open';
}

/**
 * One issue's pill state (#3631), from its own live fields plus the PRs that
 * name it as closing.
 *
 * #3803: `refPrs` are PRs that only reference the issue (`Refs #N`). They
 * never claim to resolve it, so they can only lift a still-"Not started"
 * issue to `in-progress` (an open or merged PR is real work on it) — never to
 * `in-review`/`deployed`/`blocked`, which describe the PR that closes it.
 * @param {{state: string, stateReason?: string}} issue
 * @param {Array<object>} linkedPrs - PRs that close the issue.
 * @param {boolean} milestoneClosed
 * @param {Array<object>} [refPrs] - PRs that only reference it.
 * @returns {string} One of {@link LEGEND}'s `key`s.
 */
function classifyIssueState(issue, linkedPrs, milestoneClosed, refPrs) {
  if (issue && issue.state === 'CLOSED') return _closedIssueState(issue);
  const state = _openIssueState(linkedPrs, milestoneClosed);
  if (state !== 'open') return state;
  const refs = Array.isArray(refPrs) ? refPrs : [];
  return refs.some((p) => p && (p.state === 'OPEN' || p.state === 'MERGED')) ? 'in-progress' : 'open';
}

/**
 * Run a `gh` subcommand and parse its JSON stdout -- asynchronously (#3732
 * PRR-B Round 1 BLOCKING 2). The earlier `execFileSync`-based version
 * blocked the whole Node event loop for the call's entire duration, which
 * meant {@link getRoadmapFeed}'s own timeout race could never actually fire
 * while a `gh` call was still running: a reproduction with `timeoutMs: 20`
 * and a 120ms blocking dependency returned success at 120ms, never falling
 * back to the cache at 20ms as the contract promised. `execFile` does not
 * block the event loop, and an aborted `signal` both rejects this promise
 * AND kills the still-running child process, so a deadline that fires while
 * `gh` is mid-call stops real work instead of merely giving up waiting on it.
 * @param {string[]} args
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [opts]
 * @returns {Promise<*>}
 */
function _ghJsonAsync(args, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    execFile('gh', args, {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: o.timeoutMs || 20000,
      signal: o.signal
    }, (err, stdout) => {
      if (err) return reject(err);
      try {
        resolve(JSON.parse(stdout));
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

/** Rows per REST page, GitHub's most. */
const REST_PAGE = 100;
/** Issue pages asked for at once: {@link FETCH_LIMIT} issues need at least this many. */
const ISSUE_PAGES_AT_ONCE = FETCH_LIMIT / REST_PAGE;
/** Most issue pages read over REST before `gh issue list` answers instead. */
const MAX_ISSUE_PAGES = 12;
/** What is kept of each REST issue row, so 100 long bodies are never carried. */
const ISSUES_JQ = '[.[] | {number, title, state, state_reason, html_url, updated_at, '
  + 'milestone: (.milestone | if . then {number, title} else null end), pull: (.pull_request != null)}]';

/**
 * The newest {@link FETCH_LIMIT} issues, in the shape and order `gh issue list
 * --json` gives, read over REST (#4039). `gh issue list` spends one GraphQL
 * point per 100 issues, from a budget every session signed in to the same
 * account shares.
 *
 * REST lists pull requests among the issues, so how many pages hold enough
 * issues depends on the repository. When {@link MAX_ISSUE_PAGES} do not,
 * `gh issue list` answers, so the list is never short without saying so.
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [opts]
 * @returns {Promise<Array<object>>}
 */
async function _listIssues(opts) {
  // By number: an issue opened between two pages pushes a row onto the next one.
  const issues = new Map();
  for (let first = 1; first <= MAX_ISSUE_PAGES; first += ISSUE_PAGES_AT_ONCE) {
    const pages = await Promise.all(Array.from({ length: ISSUE_PAGES_AT_ONCE }, (_, i) => _ghJsonAsync(
      ['api', `/repos/{owner}/{repo}/issues?state=all&per_page=${REST_PAGE}&page=${first + i}`, '--jq', ISSUES_JQ], opts
    )));
    for (const row of pages.flat()) {
      if (row.pull) continue;
      issues.set(row.number, {
        number: row.number,
        title: row.title,
        state: String(row.state).toUpperCase(),
        stateReason: String(row.state_reason || '').toUpperCase(),
        milestone: row.milestone,
        url: row.html_url,
        updatedAt: row.updated_at
      });
    }
    if (issues.size >= FETCH_LIMIT || pages.some((page) => page.length < REST_PAGE)) {
      return [...issues.values()].slice(0, FETCH_LIMIT);
    }
  }
  return _ghJsonAsync(['issue', 'list', '--state', 'all', '--limit', String(FETCH_LIMIT), '--json',
    'number,title,state,stateReason,milestone,url,updatedAt'], opts);
}

/** Most pages of releases read: the newest 200. */
const MAX_RELEASE_PAGES = 2;

/**
 * The newest releases' tags, in `gh release list --json tagName`'s own shape,
 * read over REST for the same reason as {@link _listIssues} (#4039).
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [opts]
 * @returns {Promise<Array<{tagName: string}>>}
 */
async function _listReleases(opts) {
  const releases = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page += 1) {
    const rows = await _ghJsonAsync(['api', `/repos/{owner}/{repo}/releases?per_page=${REST_PAGE}&page=${page}`,
      '--jq', '[.[] | {tagName: .tag_name}]'], opts);
    releases.push(...rows);
    if (rows.length < REST_PAGE) break;
  }
  return releases;
}

/** Most open PRs, and most of each PR's newest commits, the commit enrichment reads (#3816). */
const OPEN_PR_LIMIT = 100;
const COMMITS_PER_PR = 50;

/**
 * The open-PR commit-message query (#3816). `gh pr list --json commits`
 * also fetched each commit's `authors` connection, which GitHub costs at up
 * to 1,000,000 nodes for 100 PRs — over its 500,000-node cap, so every live
 * fetch failed. This asks for exactly what {@link prIssueLinks} reads: each
 * open PR's number and its newest {@link COMMITS_PER_PR} commit messages, at
 * most {@link OPEN_PR_LIMIT} PRs (5,000 commit nodes), never authors. One
 * bounded request: no pagination, no per-PR fan-out.
 */
const OPEN_PR_COMMITS_QUERY = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){'
  + `pullRequests(states:OPEN,first:${OPEN_PR_LIMIT},orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number `
  + `commits(last:${COMMITS_PER_PR}){nodes{commit{messageHeadline messageBody}}}}}}}`;

/**
 * Normalize an {@link OPEN_PR_COMMITS_QUERY} response into `{number,
 * commits}` rows for {@link _withCommits} (#3816). Per-PR failure isolation
 * (Architect A6819-G0-R6 C3): GitHub answers a partially failed query with
 * the data it could resolve and `null` where it could not, so a PR whose
 * node or commit list is missing is simply left out — its issues still link
 * through its body and GitHub's own closing references — and every other
 * PR keeps its commits. Never throws.
 * @param {*} response - The parsed GraphQL response, `errors` and all.
 * @returns {Array<{number: number, commits: Array<{messageHeadline: (string|null), messageBody: (string|null)}>}>}
 */
function openPullCommitsFromGraphql(response) {
  const repo = response && response.data && response.data.repository;
  const nodes = repo && repo.pullRequests && Array.isArray(repo.pullRequests.nodes) ? repo.pullRequests.nodes : [];
  const rows = [];
  for (const pr of nodes.slice(0, OPEN_PR_LIMIT)) {
    if (!pr || !Number.isInteger(pr.number) || !pr.commits || !Array.isArray(pr.commits.nodes)) continue;
    const commits = pr.commits.nodes.slice(-COMMITS_PER_PR)
      .map((n) => n && n.commit)
      .filter(Boolean)
      .map((c) => ({
        messageHeadline: typeof c.messageHeadline === 'string' ? c.messageHeadline : null,
        messageBody: typeof c.messageBody === 'string' ? c.messageBody : null
      }));
    rows.push({ number: pr.number, commits });
  }
  return rows;
}

/** Most open milestones, and most of each one's issues, the milestone enrichment reads (#3835). */
const OPEN_MILESTONE_LIMIT = 100;
const ISSUES_PER_MILESTONE = 100;

/**
 * The open-milestone issue query (#3835). `listIssues` reads only the newest
 * {@link FETCH_LIMIT} issues of the whole repo, so an issue planned long ago
 * and untouched since falls out of the window while its milestone is still
 * open. This asks for the issues of every open milestone instead, however old
 * they are. One bounded request (at most 10,000 issue nodes): no pagination,
 * and `pageInfo` says when a milestone held more than one page.
 */
const OPEN_MILESTONE_ISSUES_QUERY = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){'
  + `milestones(states:OPEN,first:${OPEN_MILESTONE_LIMIT}){pageInfo{hasNextPage} nodes{number `
  + `issues(first:${ISSUES_PER_MILESTONE},orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage} `
  + 'nodes{number title state stateReason url}}}}}}';

/**
 * Normalize an {@link OPEN_MILESTONE_ISSUES_QUERY} response into issue rows of
 * the shape `listIssues` answers, each naming its milestone (#3835).
 * `truncated` is true whenever an open milestone's issues may be missing: more
 * than one page of issues or milestones, or a part GitHub could not resolve
 * (it answers `null` there and keeps the rest). Never throws.
 * @param {*} response - The parsed GraphQL response, `errors` and all.
 * @returns {{issues: Array<object>, truncated: boolean}|null} null when the
 *   response holds no milestone list at all, which is a failed lookup and not
 *   a repo with no open milestones.
 */
function openMilestoneIssuesFromGraphql(response) {
  const repo = response && response.data && response.data.repository;
  const list = repo && repo.milestones;
  if (!list || !Array.isArray(list.nodes)) return null;
  const more = (page) => Boolean(page && page.pageInfo && page.pageInfo.hasNextPage);
  let truncated = more(list) || list.nodes.length > OPEN_MILESTONE_LIMIT;
  const issues = [];
  for (const ms of list.nodes.slice(0, OPEN_MILESTONE_LIMIT)) {
    if (!ms || !Number.isInteger(ms.number) || !ms.issues || !Array.isArray(ms.issues.nodes)) {
      truncated = true;
      continue;
    }
    if (more(ms.issues) || ms.issues.nodes.length > ISSUES_PER_MILESTONE) truncated = true;
    for (const issue of ms.issues.nodes.slice(0, ISSUES_PER_MILESTONE)) {
      if (!issue || !Number.isInteger(issue.number)) { truncated = true; continue; }
      issues.push({ ...issue, milestone: { number: ms.number } });
    }
  }
  return { issues, truncated };
}

/**
 * Run a `gh api graphql` query and parse its JSON — like {@link
 * _ghJsonAsync}, but a partially failed query still resolves when GitHub
 * returned data with its errors (`gh` exits non-zero then, with the JSON on
 * stdout), so {@link openPullCommitsFromGraphql} can keep the PRs that did
 * resolve (#3816, A6819-G0-R6 C3). A failure with no data rejects.
 * @param {string} query
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [opts]
 * @returns {Promise<*>}
 */
function _ghGraphqlAsync(query, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    execFile('gh', ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-f', `query=${query}`], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: o.timeoutMs || 20000,
      signal: o.signal
    }, (err, stdout) => {
      let parsed = null;
      try { parsed = JSON.parse(stdout); } catch { parsed = null; }
      if (parsed && parsed.data) return resolve(parsed);
      reject(err || new RoadmapFeedError('graphql query returned no data'));
    });
  });
}

/**
 * The real, `gh`-backed fetchers {@link fetchRoadmapFeed} calls through
 * `deps` — overridden wholesale by every test, so nothing here ever runs in
 * a test process. `gh` resolves the repo from the current working
 * directory's own git remote; this module never names one itself, the same
 * way every other `gh ...` call already used across this fleet does.
 * @param {{timeoutMs?: number, signal?: AbortSignal, enrichmentTimeoutMs?: number}} [opts] -
 *   Threaded through to every `gh` call, so {@link getRoadmapFeed}'s single
 *   deadline can actually abort whichever of them is still running.
 *   `enrichmentTimeoutMs` (#3816) replaces `timeoutMs` for the two optional
 *   GraphQL enrichments (open-PR commits, open-milestone issues) alone, so
 *   those children are killed at their own, shorter budget instead of
 *   outliving it.
 * @returns {{listMilestones: Function, listIssues: Function, listPulls: Function,
 *   listOpenPullCommits: Function, listOpenMilestoneIssues: Function, listReleases: Function}}
 */
function defaultDeps(opts) {
  const enrichOpts = opts && opts.enrichmentTimeoutMs ? { ...opts, timeoutMs: opts.enrichmentTimeoutMs } : opts;
  return {
    listMilestones: () => _ghJsonAsync(['api', '/repos/{owner}/{repo}/milestones', '-X', 'GET', '-F', 'state=all', '-F', 'per_page=100', '--paginate'], opts),
    listIssues: () => _listIssues(opts),
    // GraphQL on purpose: REST has neither `reviewDecision` nor
    // `closingIssuesReferences`, and both decide an issue's pill.
    listPulls: () => _ghJsonAsync(['pr', 'list', '--state', 'all', '--limit', String(FETCH_LIMIT), '--json',
      'number,title,body,state,isDraft,mergedAt,reviewDecision,closingIssuesReferences,url'], opts),
    // #3803: commit messages for OPEN PRs only. Fetching them for every one
    // of FETCH_LIMIT PRs on each refresh is heavy GraphQL load against a
    // shared rate limit, and a merged PR's own body plus GitHub's closing
    // references already settle the issues it touched. #3816: through the
    // lean, author-free OPEN_PR_COMMITS_QUERY, never `gh pr list --json
    // commits`, whose authors connection exceeds GitHub's node cap.
    listOpenPullCommits: () => _ghGraphqlAsync(OPEN_PR_COMMITS_QUERY, enrichOpts).then(openPullCommitsFromGraphql),
    // #3835: the issues of every open milestone, whatever their age.
    listOpenMilestoneIssues: () => _ghGraphqlAsync(OPEN_MILESTONE_ISSUES_QUERY, enrichOpts).then(openMilestoneIssuesFromGraphql),
    // #3748: published Releases/tags are the real ground truth for "has
    // this version shipped" -- a milestone can (and often does) stay open
    // after its release is tagged and published, so milestone state alone
    // misclassifies an already-shipped version as still upcoming.
    listReleases: () => _listReleases(opts)
  };
}

/**
 * Build the unified roadmap feed document from already-fetched GitHub data
 * (#3665's "one lightweight roadmap.json projection"). Pure over its inputs:
 * no network, no clock reads but the one `generatedAt` stamp.
 * @param {Array<{number: number, title: string, state: string, open_issues?: number, closed_issues?: number, due_on?: (string|null), html_url?: string}>} milestones
 * @param {Array<{number: number, title: string, state: string, stateReason?: string, milestone?: ({number:number}|null), url?: string}>} issues
 * @param {Array<{number: number, closingIssuesReferences?: Array<{number: number}>, state: string, isDraft?: boolean, reviewDecision?: string}>} pulls
 * @param {number} [generatedAt] - Epoch ms; defaults to `Date.now()`.
 * @param {Array<{tagName: string}|string>} [releaseTags] - (#3748) Published
 *   GitHub Releases, each naming its tag (`gh release list --json
 *   tagName`'s own shape, or a bare tag string). Each release's own
 *   `shipped` field is `true` when a tag names its version. Omitting this
 *   argument entirely (every caller before #3748, and every existing test)
 *   falls back to the OLD, milestone-closed heuristic for `shipped` --
 *   passing an actually-empty array (a repo queried successfully and found
 *   to have zero releases yet) is NOT the same thing and is trusted as the
 *   real, current answer with no fallback.
 * @param {{issues: Array<object>, truncated: boolean}|null} [openMilestoneIssues] -
 *   (#3835) The open milestones' own issues ({@link openMilestoneIssuesFromGraphql}),
 *   added to `issues` by number. Omit, or pass null for a lookup that failed,
 *   to assemble from `issues` alone.
 * @returns {object} The `tc.roadmap-feed/v1` document. `repo` (#3835) is the
 *   normalized `owner/repo` its rows belong to, or null when none names one;
 *   `shippedVersions` is every bare `X.Y.Z` a release tag names, ascending,
 *   including versions with no release row here (empty without `releaseTags`).
 */
function assembleRoadmapFeed(milestones, issues, pulls, generatedAt, releaseTags, openMilestoneIssues) {
  const msList = Array.isArray(milestones) ? milestones : [];
  const windowIssues = Array.isArray(issues) ? issues : [];
  const milestoneIssues = openMilestoneIssues && Array.isArray(openMilestoneIssues.issues) ? openMilestoneIssues : null;
  const issueList = milestoneIssues ? _mergeIssues(windowIssues, milestoneIssues.issues) : windowIssues;
  const pullList = Array.isArray(pulls) ? pulls : [];
  const releaseTagsProvided = Array.isArray(releaseTags);
  const shippedVersions = new Set(
    (releaseTagsProvided ? releaseTags : [])
      .map((r) => extractVersion(typeof r === 'string' ? r : (r && r.tagName)))
      .filter(Boolean)
  );

  const milestoneByNumber = new Map(msList.map((m) => [m.number, m]));

  // Every PR that names an issue feeds that issue's own linked-PR lists — an
  // issue can be named by more than one PR (a revert, a follow-up), and a PR
  // can name more than one issue. #3803: closing links come from GitHub's own
  // `closingIssuesReferences` AND from keyword trailer lines in the PR's
  // body/commits (see `prIssueLinks`); `Refs #N` links are kept apart.
  const prsByIssue = new Map();
  const refPrsByIssue = new Map();
  for (const pr of pullList) {
    for (const [n, kind] of prIssueLinks(pr)) {
      const target = kind === 'closes' ? prsByIssue : refPrsByIssue;
      if (!target.has(n)) target.set(n, []);
      target.get(n).push(pr);
    }
  }

  const releasesByVersion = new Map();
  for (const issue of issueList) {
    const msNumber = issue.milestone && issue.milestone.number;
    const ms = msNumber != null ? milestoneByNumber.get(msNumber) : null;
    const version = ms ? extractVersion(ms.title) : null;
    if (!version) continue; // Not milestoned to a version at all (an ops/backlog milestone, or none) -- not a release row.
    const milestoneClosed = ms.state === 'closed';
    const linkedPrs = prsByIssue.get(issue.number);
    const refPrs = refPrsByIssue.get(issue.number) || [];
    const state = classifyIssueState(issue, linkedPrs, milestoneClosed, refPrs);
    if (!releasesByVersion.has(version)) {
      releasesByVersion.set(version, {
        version: `v${version}`,
        title: ms.title,
        milestoneNumber: ms.number,
        state: ms.state,
        dueOn: ms.due_on || null,
        url: ms.html_url || null,
        issues: []
      });
    }
    // #3737 blocked-attention reasons: only computed for a state this
    // fetch itself just derived as `blocked` from a live signal -- never
    // for one the progress_audits overlay later moves to `blocked`, which
    // carries its own `note` forward as the reason instead (see
    // `applyProgressAudits`).
    const blockedReason = state === 'blocked' ? _liveBlockedReason(linkedPrs) : null;
    // #3749: the issue's own OPEN linked PR, for a fallback Sprint & Cars
    // card to show a real PR link -- never a merged one (that PR is no
    // longer anything to click through to review).
    // #3803: a closing PR first; a `Refs`-only open PR is still the real
    // place the work on this issue is happening.
    const openPr = (Array.isArray(linkedPrs) ? linkedPrs : []).find((p) => p && p.state === 'OPEN')
      || refPrs.find((p) => p && p.state === 'OPEN') || null;
    releasesByVersion.get(version).issues.push({
      number: issue.number,
      title: issue.title,
      url: issue.url,
      state,
      label: STATE_LABELS[state],
      openPrNumber: openPr ? openPr.number : null,
      prUrl: openPr && typeof openPr.url === 'string' ? openPr.url : null,
      ...(blockedReason ? { blockedReason } : {})
    });
  }

  const releases = Array.from(releasesByVersion.values()).sort((a, b) => _compareVersions(a.version, b.version));
  for (const r of releases) {
    const counts = Object.fromEntries(LEGEND.map((e) => [e.key, 0]));
    for (const i of r.issues) counts[i.state] = (counts[i.state] || 0) + 1;
    r.pillCounts = counts;
    // #3748: `r.state` stays exactly the milestone's own open/closed state
    // (still read elsewhere for the per-issue `milestoneClosed` distinction
    // above) -- `shipped` is the SEPARATE, tag-grounded answer to "has this
    // version actually released," never conflated with the milestone field.
    const bareVersion = r.version.replace(/^v/, '');
    r.shipped = releaseTagsProvided ? shippedVersions.has(bareVersion) : r.state === 'closed';
  }

  const milestonesTruncated = Boolean(milestoneIssues && milestoneIssues.truncated);
  return {
    schema: SCHEMA,
    generatedAt: generatedAt == null ? Date.now() : generatedAt,
    repo: _repoFromRows(msList, issueList, pullList),
    shippedVersions: [...shippedVersions].sort(_compareVersions),
    legend: LEGEND.map((e) => ({ ...e })),
    // #3732 PRR-B Round 1 WARNING 2: when a fetch returned exactly
    // FETCH_LIMIT rows, there may be MORE this fetch never asked for (`gh
    // ... --limit` returns at most that many, oldest-updated ones cut off
    // first) -- an explicit, checkable signal rather than a roadmap that
    // silently drops older issues/PRs with no sign anything was cut off.
    // #3835: measured on the window alone, never on the merged list, whose
    // length says nothing about that cap. `openMilestoneIssues` is present
    // only when that lookup answered, and is true when an open milestone's
    // issues may still be missing; `issues` then says so too, for a reader
    // that knows only the older two fields.
    truncated: {
      issues: windowIssues.length >= FETCH_LIMIT || milestonesTruncated,
      pulls: pullList.length >= FETCH_LIMIT,
      ...(milestoneIssues ? { openMilestoneIssues: milestonesTruncated } : {})
    },
    releases
  };
}

/**
 * Compare two `vX.Y.Z` strings numerically (`v6.8.9` before `v6.8.10`).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function _compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Attach each open PR's commit messages to its row in `pulls` (#3803), so
 * {@link prIssueLinks} can read a `Fixes`/`Refs` that only a commit carries.
 * @param {Array<object>} pulls
 * @param {Array<{number: number, commits?: Array<object>}>} openCommits
 * @returns {Array<object>} `pulls` itself when there is nothing to attach.
 */
function _withCommits(pulls, openCommits) {
  const byNumber = new Map((Array.isArray(openCommits) ? openCommits : [])
    .filter((p) => p && Number.isInteger(p.number) && Array.isArray(p.commits))
    .map((p) => [p.number, p.commits]));
  if (!byNumber.size || !Array.isArray(pulls)) return pulls;
  return pulls.map((pr) => (pr && byNumber.has(pr.number) ? { ...pr, commits: byNumber.get(pr.number) } : pr));
}

/**
 * `issues` plus every row of `extra` whose number it does not already hold
 * (#3835). Both sources read the same live issue, so the first one wins.
 * @param {Array<object>} issues
 * @param {Array<object>} extra
 * @returns {Array<object>}
 */
function _mergeIssues(issues, extra) {
  const seen = new Set(issues.map((i) => i && i.number));
  const merged = [...issues];
  for (const issue of extra) {
    if (!issue || !Number.isInteger(issue.number) || seen.has(issue.number)) continue;
    seen.add(issue.number);
    merged.push(issue);
  }
  return merged;
}

/** How long each optional enrichment may take when the caller sets no budget (#3816). */
const DEFAULT_ENRICHMENT_TIMEOUT_MS = 10000;

/**
 * One optional enrichment, bounded by its OWN budget (#3816): it resolves to
 * the lookup's answer, or to `fallback` when the lookup is not configured,
 * throws, rejects, or simply has not answered within `budgetMs` — so a hung
 * enrichment can never hold the required reads past the caller's deadline,
 * and one enrichment's failure never costs another its answer. The timer is
 * cleared once the lookup settles.
 * @param {Function|undefined} lookup
 * @param {number} budgetMs
 * @param {*} fallback
 * @returns {Promise<*>}
 */
function _boundedEnrichment(lookup, budgetMs, fallback) {
  if (typeof lookup !== 'function') return Promise.resolve(fallback);
  let timer = null;
  const budget = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), budgetMs); });
  const answer = Promise.resolve()
    .then(() => lookup())
    .catch(() => fallback); // prawduct:allow prawduct/broad-except -- enrichment only: on any failure the feed is exactly what the required reads alone produce
  return Promise.race([answer, budget]).finally(() => clearTimeout(timer));
}

/**
 * Fetch live GitHub data and assemble the feed (#3665) — the no-cache path;
 * {@link getRoadmapFeed} is what a route actually calls.
 * @param {{listMilestones: Function, listIssues: Function, listPulls: Function}} [deps]
 * @param {{enrichmentTimeoutMs?: number}} [opts] - (#3816) The budget for the
 *   each optional enrichment, which run side by side; defaults to
 *   {@link DEFAULT_ENRICHMENT_TIMEOUT_MS}.
 * @returns {Promise<object>} The `tc.roadmap-feed/v1` document.
 */
async function fetchRoadmapFeed(deps, opts) {
  const d = deps || defaultDeps();
  const enrichmentTimeoutMs = (opts && opts.enrichmentTimeoutMs) || DEFAULT_ENRICHMENT_TIMEOUT_MS;
  // #3748: `listReleases` is optional on `deps` -- a caller/test that never
  // mentions it (every one before #3748) resolves `releases` to `undefined`,
  // which `assembleRoadmapFeed` reads as "fall back to the milestone-closed
  // heuristic," not as "this repo has zero releases."
  const [milestones, issues, pulls, releases, openCommits, openMilestoneIssues] = await Promise.all([
    Promise.resolve().then(() => d.listMilestones()),
    Promise.resolve().then(() => d.listIssues()),
    Promise.resolve().then(() => d.listPulls()),
    Promise.resolve().then(() => (typeof d.listReleases === 'function' ? d.listReleases() : undefined)),
    // #3803: optional like `listReleases`; a deps object without it links
    // from bodies and closing references alone. #3816 (A6819-G0-R6 C2,
    // PRR-A B1): fail-open AND independently bounded — a failed or hung
    // enrichment degrades to exactly that within its own budget, and never
    // fails the feed, delays it past the caller's deadline, or drops a PR.
    _boundedEnrichment(d.listOpenPullCommits && (() => d.listOpenPullCommits()), enrichmentTimeoutMs, []),
    // #3835: the same contract. Without an answer the feed holds the newest
    // FETCH_LIMIT issues, as it did before this lookup existed.
    _boundedEnrichment(d.listOpenMilestoneIssues && (() => d.listOpenMilestoneIssues()), enrichmentTimeoutMs, null)
  ]);
  return assembleRoadmapFeed(milestones, issues, _withCommits(pulls, openCommits), undefined, releases, openMilestoneIssues);
}

/**
 * The cache file's path under a store's base directory — same convention as
 * `lib/scorecard-cache.js#cachePath`.
 * @param {string} baseDir
 * @returns {string}
 */
function cachePath(baseDir) {
  return path.join(baseDir, CACHE_DIR, CACHE_FILE);
}

/**
 * Read the cached feed, never throwing: a missing, unreadable or malformed
 * cache is a status this module's own caller decides what to do with, not an
 * exception — the same contract as `lib/scorecard-cache.js#readScorecardCache`.
 * @param {string} file
 * @returns {{status: string, doc?: object}}
 */
function readRoadmapFeedCache(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { status: err && err.code === 'ENOENT' ? STATUS.MISSING : STATUS.UNREADABLE };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { status: STATUS.INVALID };
  }
  if (!doc || typeof doc !== 'object' || doc.schema !== SCHEMA || !Array.isArray(doc.releases)) {
    return { status: STATUS.INVALID };
  }
  return { status: STATUS.OK, doc };
}

/**
 * Replace the cache with a new document, atomically.
 * @param {string} file
 * @param {object} doc
 * @returns {void}
 */
function writeRoadmapFeedCache(file, doc) {
  const body = JSON.stringify(doc, null, 2) + '\n';
  if (Buffer.byteLength(body) > MAX_BYTES) throw new RoadmapFeedError(`roadmap feed is larger than ${MAX_BYTES} bytes`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  stagedWrite.writeAtomic(file, body, STAGING_PREFIX);
}

/**
 * The feed a route actually serves (#3665's "cached roadmap.json fallback
 * for unauthenticated rate-limit safety"): a fresh live fetch when one
 * succeeds within budget, refreshing the cache for next time; the last-good
 * cached document, marked `stale`, when the live fetch fails or times out;
 * a clear `unavailable` answer only when neither exists.
 * @param {{cacheFile: string, deps?: object, timeoutMs?: number,
 *   readProgressAudits?: (() => (Array<object>|null))}} opts - `readProgressAudits`
 *   (#3737) is an optional sync reader for the external, editorial
 *   `progress_audits` overlay (`roadmap2-data.json`'s own field — a file this
 *   module has no opinion about the location of, same as every other
 *   external-machine path in this fleet; the caller supplies it, or omits
 *   this dep entirely and the feed is exactly as it was before #3737).
 *   `null`/throwing/anything non-array is treated as "no overlay available,"
 *   never a reason to fail the feed fetch itself.
 *
 *   `readLaneSignals` (#3803) is the same kind of optional sync reader for
 *   live TangleClaw lane state (`[{issue, state, lane?, summary?}]`, see
 *   {@link applyLaneSignals}), with the same failure contract.
 *
 *   Both overlays are applied when the feed is SERVED, to a fresh fetch and
 *   to a stale cached one alike, and the cache holds only the live GitHub
 *   projection: a lane that was blocked when the cache was written must not
 *   keep reading blocked from it after the lane moved on.
 * @returns {Promise<{ok: boolean, stale: boolean, doc?: object, error?: string}>}
 */
async function getRoadmapFeed(opts) {
  const o = opts || {};
  const readArray = (reader) => {
    if (typeof reader !== 'function') return null;
    try {
      const value = reader();
      return Array.isArray(value) ? value : null;
    } catch { // prawduct:allow prawduct/broad-except -- an overlay that cannot be read leaves the feed exactly as the live facts alone produced it
      return null;
    }
  };
  // Lane signals first: `applyProgressAudits` never overrides a `blocked`
  // or `in-review` issue, so a curated finding cannot erase a live lane block.
  const overlaid = (live) => applyProgressAudits(
    applyLaneSignals(live, readArray(o.readLaneSignals)),
    readArray(o.readProgressAudits)
  );
  const timeoutMs = o.timeoutMs || 15000;
  // #3816: each optional enrichment gets half the deadline, independently, so
  // a hung one settles to its fallback well before the required reads'
  // deadline instead of timing out the whole feed.
  const enrichmentTimeoutMs = Math.max(1, Math.floor(timeoutMs / 2));
  // #3732 PRR-B Round 1 BLOCKING 2: this controller is what actually makes
  // the deadline bounded, not just the timer below -- without it, a timer
  // firing while a `gh` call is still in flight would reject THIS promise
  // but leave the real subprocess running to completion on its own, unbounded
  // by `timeoutMs` at all (only by each call's own, longer, `timeout` option).
  const controller = new AbortController();
  let timer = null;
  const withTimeout = (p) => new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new RoadmapFeedError('roadmap feed fetch timed out'));
    }, timeoutMs);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
  try {
    const deps = o.deps || defaultDeps({ signal: controller.signal, timeoutMs, enrichmentTimeoutMs });
    const live = await withTimeout(fetchRoadmapFeed(deps, { enrichmentTimeoutMs }));
    if (o.cacheFile) {
      try { writeRoadmapFeedCache(o.cacheFile, live); } catch { /* a cache write failure never blocks serving the fresh document just fetched */ }
    }
    return { ok: true, stale: false, doc: overlaid(live) };
  } catch (err) {
    if (!o.cacheFile) return { ok: false, stale: false, error: err && err.message ? err.message : String(err) };
    const cached = readRoadmapFeedCache(o.cacheFile);
    if (cached.status === STATUS.OK) return { ok: true, stale: true, doc: overlaid(cached.doc), error: err && err.message ? err.message : String(err) };
    return { ok: false, stale: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = {
  SCHEMA,
  LEGEND,
  STATE_LABELS,
  STATUS,
  RoadmapFeedError,
  extractVersion,
  classifyIssueState,
  prIssueLinks,
  openPullCommitsFromGraphql,
  OPEN_PR_COMMITS_QUERY,
  OPEN_PR_LIMIT,
  COMMITS_PER_PR,
  normalizeRepoSlug,
  openMilestoneIssuesFromGraphql,
  OPEN_MILESTONE_ISSUES_QUERY,
  OPEN_MILESTONE_LIMIT,
  ISSUES_PER_MILESTONE,
  assembleRoadmapFeed,
  applyProgressAudits,
  defaultDeps,
  applyLaneSignals,
  laneSignalsFromFleet,
  MAX_SIGNAL_LANES,
  fetchRoadmapFeed,
  cachePath,
  readRoadmapFeedCache,
  writeRoadmapFeedCache,
  getRoadmapFeed
};
