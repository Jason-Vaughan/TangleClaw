#!/usr/bin/env node
'use strict';

/**
 * The soak-duration guard: no `small`/`medium` tier `test/*.test.js` file
 * blocks on a real wall-clock timer (#3490, Every-10-Releases Audit,
 * `docs/TEST_AUDIT_CADENCE.md`).
 *
 * `test/tiers.json`'s own contract already bans a subprocess/socket/database
 * from `small`/`medium` (enforced by `test/helpers/preload-<tier>.js`); it
 * says nothing about a real `setTimeout`-driven wait, which is the OTHER way
 * a test spends real wall-clock time it does not need to. A test that
 * blocks on the clock to let an async path settle can almost always use
 * `node:test`'s mock-timers API instead (`t.mock.timers.enable()` +
 * `.tick()`) — `test/terminal-drag-copy.test.js`'s own ghost-mouse-window
 * and long-press tests are the worked example (#3490) — and a test that
 * genuinely needs the clock to move (a real soak/duration probe) belongs in
 * the dedicated soak split Lane A's own `scripts/test-stage.js` hook owns
 * (#3488), tagged `large`, not left timing out `small`/`medium`'s 5-minute
 * CI matrix one `setTimeout` at a time.
 *
 * `--check` (Stage 1) is a ratchet against the tracked baseline
 * `test/soak-duration-baseline.json`, exactly like `scripts/audit-dead-
 * exports.js`'s: it exits 1 on a `small`/`medium` file with a real-timer
 * wait the baseline does not list (new), and on a baseline entry whose file
 * converted (mock timers, or moved to `large`/the soak split) or no longer
 * exists (stale), so the list only ever goes down.
 *
 * Usage: node scripts/test-soak-duration-guard.js            the report
 *        node scripts/test-soak-duration-guard.js --check    exit 1 on growth or a stale baseline
 *        node scripts/test-soak-duration-guard.js --write-baseline
 */

const fs = require('node:fs');
const path = require('node:path');

const graphLib = require('./_require-graph');
const tiers = require('./test-tiers');

const ROOT = path.join(__dirname, '..');
const BASELINE = path.join(ROOT, 'test', 'soak-duration-baseline.json');

/** What the baseline file says at its top. */
const BASELINE_COMMENT = Object.freeze([
  'small/medium-tier test/*.test.js files that block on a real setTimeout/setInterval wait,',
  'as `node scripts/test-soak-duration-guard.js` found them (#3490). A ratchet: `--check`',
  '(Stage 1) fails on a small/medium file with a real-timer wait this list does not name',
  '(new), and on an entry that converted (node:test mock timers, or moved to the large/soak',
  'tier) or no longer exists (stale). Converting a wait shrinks this with `--write-baseline`;',
  'nothing adds to it by hand.'
]);

/** An `it(`/`test(` call, including its `.only`/`.skip`/etc. dotted forms — a test body's own boundary. */
const TEST_CALL = /\b(?:it|test)(?:\.\w+)?\s*\(/g;

/**
 * Every `it(`/`test(` call's balanced-paren span in masked text — the test
 * body boundary a timer call site is scoped against.
 * @param {string} masked
 * @returns {Array<[number, number]>} `[openParenIndex, closeParenIndex]`, inclusive
 */
function testBlockSpans(masked) {
  const spans = [];
  let m;
  TEST_CALL.lastIndex = 0;
  while ((m = TEST_CALL.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    const { end } = graphLib.splitArgs(masked, masked, open);
    if (end > open) spans.push([open, end]);
  }
  return spans;
}

/** Every `mock.timers.enable(`/`.reset(`/`.disable(` call, and every real timer call, in source order. */
const EVENT_CALL = /\bmock\.timers\.enable\s*\(|\bmock\.timers\.(?:reset|disable)\s*\(|\b(?:setTimeout|setInterval)\s*\(/g;

/**
 * Depth-1 top-level properties of a `{...}` object literal, as masked
 * segments split on depth-1 commas (mirrors `audit-source-readers.js`'s
 * `objectLiteralPropertyValue`'s own depth counting, extended here to
 * enumerate every property rather than look one up by name — not shared
 * code, since these are separate guard scripts with separate concerns).
 * Trim boundaries are computed from the MASKED slice only, then the SAME
 * offsets are applied to the real slice — trimming each side
 * independently diverges the instant a comment sits in the leading/
 * trailing whitespace: masked turns it to blank spaces (trimmed away),
 * but the real text's own comment characters are not whitespace at all,
 * so a plain `.trim()` would leave the comment text as the real
 * segment's apparent start, no longer aligned with where the masked
 * segment's own key:value match begins.
 *
 * @param {string} masked
 * @param {string} real
 * @returns {Array<{maskedSeg: string, realSeg: string}>|null} `null` when
 *   `masked` isn't a whole `{...}` object literal.
 */
function depth1Properties(masked, real) {
  if (!/^\{[\s\S]*\}$/.test(masked)) return null;
  const inner = masked.slice(1, -1);
  const innerReal = real.slice(1, -1);
  const segs = [];
  let depth = 0, start = 0;
  for (let i = 0; i <= inner.length; i++) {
    const c = inner[i];
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') depth--;
    if (i === inner.length || (c === ',' && depth === 0)) {
      const rawMasked = inner.slice(start, i);
      const leading = rawMasked.length - rawMasked.replace(/^\s+/, '').length;
      const trailing = rawMasked.length - rawMasked.replace(/\s+$/, '').length;
      const from = start + leading;
      const to = i - trailing;
      if (to > from) segs.push({ maskedSeg: inner.slice(from, to), realSeg: innerReal.slice(from, to) });
      start = i + 1;
    }
  }
  return segs;
}

/**
 * Classify ONE depth-1 object-literal property segment's own shape
 * (masked text only — a string/comment can never manufacture a key
 * shape). Every real JS property-list member is covered explicitly, so
 * nothing falls through unclassified (Arc Round 6 amendment #2, #3490,
 * 2026-12-05): spread, getter, setter, (async/generator) method
 * shorthand, quoted key, computed key, bare `key: value`, bare
 * shorthand (`{apis}`, no colon), and a final `'unrecognized'`
 * catch-all for anything matching none of those — itself a reason to
 * refuse, never to assume default.
 *
 * @param {string} maskedSeg
 * @returns {{kind: string, name?: string, valueLen?: number}}
 */
function classifySegment(maskedSeg) {
  if (/^\.\.\./.test(maskedSeg)) return { kind: 'spread' };
  let m = /^(get|set)\s+([A-Za-z_$][\w$]*)\s*\(/.exec(maskedSeg);
  if (m) return { kind: m[1] === 'get' ? 'getter' : 'setter', name: m[2] };
  m = /^(?:async\s+)?(?:\*\s*)?([A-Za-z_$][\w$]*)\s*\(/.exec(maskedSeg);
  if (m) return { kind: 'method', name: m[1] };
  m = /^(['"])((?:\\.|(?!\1).)*)\1\s*:/.exec(maskedSeg);
  if (m) return { kind: 'quoted-key', name: m[2] };
  if (/^\[/.test(maskedSeg)) return { kind: 'computed-key' };
  m = /^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]*)$/.exec(maskedSeg);
  if (m) return { kind: 'bare-key', name: m[1], valueLen: m[2].length };
  m = /^([A-Za-z_$][\w$]*)$/.exec(maskedSeg);
  if (m) return { kind: 'shorthand', name: m[1] };
  return { kind: 'unrecognized' };
}

/**
 * An `enable(...)` call's API coverage, from its own argument text —
 * EXACT, fail-closed grammar (PRR-A R2 Round 6 correction + Arc's
 * amendment, #3490, 2026-12-05). The original design regex-searched the
 * RAW argument text for `apis\s*:`, so a string/comment/computed-content
 * occurrence of that text anywhere in the argument could be matched
 * INSTEAD of the real top-level property, producing false coverage
 * (reproduced: a commented-out fake `apis: ['setTimeout','setInterval']`
 * ahead of a real, Date-only `apis: ['Date']` property read as fully
 * covered when it covers neither).
 *
 * This version enumerates the object literal's own depth-1 properties
 * only and classifies EVERY one's shape explicitly (`classifySegment`):
 * a spread anywhere (unknown what it contributes); a quoted/computed key
 * (could dynamically spell `apis`); a getter/setter/method/shorthand
 * actually named `apis` (defines or shadows `apis` without ever being
 * the one accepted bare-key-with-array-value form); more than one bare
 * `apis:` key (duplicate, never guesses which real JS would keep); or
 * any segment this classifier cannot place at all — every one of these
 * makes the WHOLE call `'ambiguous'`, never silently treated as absent
 * (which this function's caller would otherwise read as the permissive
 * documented default). Only a SINGLE, unambiguous bare
 * `apis: <exact array of string literals>` key is ever treated as real
 * coverage; zero apis-shaped segments of ANY kind confirms `'default'`
 * honestly, not merely "zero colon-matches" — `enable()` with no
 * argument, or `enable({...})` with no `apis`-shaped segment of any
 * kind, covers the documented default (verified empirically, Node
 * v22.22.3: both `setTimeout` and `setInterval` fire under a bare
 * mocked tick with no `apis` given).
 *
 * @param {string} argText - The call's own first-argument text (or `''`).
 * @returns {'default'|'ambiguous'|{setTimeout: boolean, setInterval: boolean}}
 */
function apisCoverage(argText) {
  const trimmed = (argText || '').trim();
  if (trimmed === '') return 'default';
  const masked = graphLib.mask(trimmed);
  const props = depth1Properties(masked, trimmed);
  if (props === null) return 'ambiguous'; // not a statically-understood object literal at all

  let bareApisCount = 0;
  let ambiguous = false;
  let apisValueReal = null;

  for (const { maskedSeg, realSeg } of props) {
    const cls = classifySegment(maskedSeg);
    switch (cls.kind) {
      case 'spread':
        ambiguous = true;
        break;
      case 'quoted-key':
      case 'computed-key':
        // The name is either unknown (computed) or spelled in a form
        // this grammar never accepts as real coverage (quoted) — either
        // way it could be shadowing or defining `apis` outside the one
        // recognized bare form, so it is suspicious regardless of name.
        ambiguous = true;
        break;
      case 'getter':
      case 'setter':
      case 'method':
      case 'shorthand':
        if (cls.name === 'apis') ambiguous = true;
        break; // a different name: not apis-related, safe to ignore
      case 'bare-key':
        if (cls.name === 'apis') {
          bareApisCount++;
          apisValueReal = realSeg.slice(realSeg.length - cls.valueLen);
        }
        break;
      case 'unrecognized':
        ambiguous = true; // a malformed/unplaceable segment -- refuse, never assume default
        break;
      default:
        ambiguous = true; // defensive: any future unhandled classification also refuses
    }
  }

  if (ambiguous) return 'ambiguous';
  if (bareApisCount > 1) return 'ambiguous'; // duplicate key
  if (bareApisCount === 0) return 'default'; // confirmed: no apis-shaped segment of ANY kind, nothing suspicious
  // Exactly one unambiguous bare `apis` key -- parse its value.
  const arrMatch = /^\[[^\]]*\]$/.exec(apisValueReal.trim());
  if (!arrMatch) return 'ambiguous'; // `apis` IS present, but its value is not a bracketed array literal (a bare identifier, a call, ...)
  const arr = arrMatch[0];
  const strings = [...arr.matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)].map((x) => x[2]);
  const nonStringContent = arr.replace(/(['"])(?:\\.|(?!\1).)*\1/g, '').replace(/[[\],\s]/g, '');
  if (nonStringContent !== '') return 'ambiguous'; // the array holds something besides quoted strings
  return { setTimeout: strings.includes('setTimeout'), setInterval: strings.includes('setInterval') };
}

/**
 * Every tracked event in a file's masked text, source-order, with enough
 * detail for `violatingLines`'s per-span state machine.
 * @param {string} text
 * @param {string} masked
 * @returns {Array<{index: number, kind: 'enable'|'off'|'timer', api?: string, coverage?: *}>}
 */
function timerEvents(text, masked) {
  const events = [];
  let m;
  EVENT_CALL.lastIndex = 0;
  while ((m = EVENT_CALL.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    if (/enable\s*\($/.test(m[0])) {
      const { args } = graphLib.splitArgs(masked, text, open);
      events.push({ index: m.index, kind: 'enable', coverage: apisCoverage(args[0]) });
    } else if (/(?:reset|disable)\s*\($/.test(m[0])) {
      events.push({ index: m.index, kind: 'off' });
    } else {
      events.push({ index: m.index, kind: 'timer', api: /^setTimeout/.test(m[0]) ? 'setTimeout' : 'setInterval' });
    }
  }
  return events;
}

/**
 * Real-timer call sites in one file's masked text — an ordered, GLOBAL
 * MockTimers-lifecycle state machine over each `it(`/`test(` body's own
 * events (PRR-A/PRR-B remediation Round 2, #3490, 2026-12-04: same-body
 * PRESENCE of `mock.timers.enable(` was not enough; an EARLIER per-API
 * design was also wrong, caught by a binding clarification before it
 * shipped — `mock.timers.enable()`/`.reset()` is ONE GLOBAL flag, not
 * independent per API, so `enable({apis:['Date']})` then
 * `enable({apis:['setTimeout']})` throws in real Node — "Invalid state:
 * MockTimers is already enabled!" — even though the first call never
 * named `setTimeout`; a per-API model would have wrongly read the second
 * call as a fresh, valid `off -> covering` transition for `setTimeout`).
 *
 * One state per test body: `{mode: 'off'|'active_known'|'unknown',
 * coveredApis: Set<string>}`, processed in source order:
 *   - `reset(`/`disable(`: `{mode: 'off', coveredApis: {}}`, from any state.
 *   - `enable(...)` while `mode === 'off'`: the GLOBAL flag was off, so
 *     this call is the one that actually activates it — `'active_known'`
 *     with `coveredApis` set from the call's own coverage (the documented
 *     default, or its static `apis` list) when provable, else `'unknown'`
 *     when the `apis` list is not a static array of string literals.
 *   - `enable(...)` while `mode !== 'off'` (already active, known or
 *     unknown): ALWAYS `'unknown'`, regardless of this call's own
 *     arguments — the flag was already on, so this call throws in real
 *     Node and no coverage claim about it (or about what was active
 *     before it) is provable.
 *   - a `setTimeout`/`setInterval` call: exempt only when
 *     `mode === 'active_known'` AND `coveredApis` names this exact API;
 *     a violation at `'off'` or `'unknown'`.
 * A timer call outside every test body (a shared top-level helper, a
 * `before`/`beforeEach` hook) is never exempt — no mock-timer scope can
 * cover a cross-test helper.
 * @param {string} text
 * @param {string} masked
 * @returns {number[]} 1-indexed lines, sorted, deduplicated
 */
function violatingLines(text, masked) {
  const starts = graphLib.lineStarts(text);
  const spans = testBlockSpans(masked);
  const events = timerEvents(text, masked);
  const violationIndices = new Set();
  const spanned = new Set();
  for (const [open, end] of spans) {
    const inSpan = events.filter((e) => e.index > open && e.index < end);
    let mode = 'off';
    let coveredApis = new Set();
    for (const e of inSpan) {
      spanned.add(e.index);
      if (e.kind === 'off') {
        mode = 'off';
        coveredApis = new Set();
      } else if (e.kind === 'enable') {
        if (mode !== 'off') {
          mode = 'unknown'; // already active (known or unknown) -- a second enable() throws for real
          coveredApis = new Set();
        } else if (e.coverage === 'ambiguous') {
          mode = 'unknown';
        } else {
          mode = 'active_known';
          coveredApis = e.coverage === 'default'
            ? new Set(['setTimeout', 'setInterval'])
            : new Set(['setTimeout', 'setInterval'].filter((api) => e.coverage[api]));
        }
      } else if (!(mode === 'active_known' && coveredApis.has(e.api))) {
        violationIndices.add(e.index);
      }
    }
  }
  for (const e of events) {
    if (e.kind === 'timer' && !spanned.has(e.index)) violationIndices.add(e.index);
  }
  return [...violationIndices].map((i) => graphLib.lineOf(starts, i)).sort((a, b) => a - b);
}

/**
 * Scan every small/medium tier file.
 * @param {{root?: string, readFile?: function(string): string, ledger?: object}} [io]
 * @returns {{violations: Array<{file: string, lines: number[]}>}}
 */
function audit(io = {}) {
  const root = io.root || ROOT;
  const readFile = io.readFile || ((abs) => fs.readFileSync(abs, 'utf8'));
  const ledger = io.ledger || tiers.loadLedger();
  const violations = [];
  for (const tier of ['small', 'medium']) {
    for (const rel of ledger[tier]) {
      const text = readFile(path.join(root, rel));
      const lines = violatingLines(text, graphLib.mask(text));
      if (lines.length > 0) violations.push({ file: rel, lines });
    }
  }
  return { violations: violations.sort((a, b) => (a.file < b.file ? -1 : 1)) };
}

/**
 * Read and validate the tracked baseline.
 * @param {string} file
 * @returns {{entries: Set<string>|null, problems: string[]}} `entries` null when unreadable; a
 *   missing file carries a named diagnostic (PRR-A Round 3, #3490) so `--check` fails closed on
 *   a deleted/missing tracked baseline instead of silently reporting clean — `--write-baseline`
 *   and plain report mode never call this, so bootstrapping a fresh baseline is unaffected.
 */
function readBaseline(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { entries: null, problems: [`missing baseline file: ${file} — run --write-baseline to create it, or restore it if deleted by mistake`] };
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { entries: null, problems: [`malformed baseline: ${err.message}`] };
  }
  if (!parsed || !Array.isArray(parsed.files)) {
    return { entries: null, problems: ['malformed baseline: "files" must be an array of test file paths'] };
  }
  const problems = [];
  const entries = new Set();
  for (const e of parsed.files) {
    if (typeof e !== 'string' || !/^test\/[^/]+\.test\.js$/.test(e)) { problems.push(`malformed baseline entry: ${JSON.stringify(e)}`); continue; }
    if (entries.has(e)) problems.push(`duplicate baseline entry: ${e}`);
    entries.add(e);
  }
  return { entries, problems };
}

/**
 * The ratchet: the current violation list against the baseline.
 * @param {ReturnType<typeof audit>} result
 * @param {ReturnType<typeof readBaseline>} baseline
 * @returns {{ok: boolean, output: string}}
 */
function check(result, baseline) {
  const lines = [...baseline.problems];
  const listed = baseline.entries || new Set();
  const now = new Set(result.violations.map((v) => v.file));
  const grown = baseline.entries === null ? [] : [...now].filter((f) => !listed.has(f)).sort();
  const stale = [...listed].filter((f) => !now.has(f)).sort();
  for (const f of grown) lines.push(`new real-timer wait in a small/medium file (not in the baseline): ${f}`);
  for (const f of stale) lines.push(`stale baseline entry (converted to mock timers, moved tier, or gone): ${f}`);
  if (lines.length === 0) {
    return { ok: true, output: `soak-duration: ${listed.size} file(s) in the baseline, 0 new, 0 stale` };
  }
  lines.push(`soak-duration: ${grown.length} new, ${stale.length} stale against a baseline of ${listed.size}`);
  return { ok: false, output: lines.join('\n') };
}

/**
 * Serialize a baseline the way the tracked file is written.
 * @param {ReturnType<typeof audit>} result
 * @returns {string}
 */
function formatBaseline(result) {
  return `${JSON.stringify({ _comment: BASELINE_COMMENT, files: result.violations.map((v) => v.file).sort() }, null, 2)}\n`;
}

/**
 * Human-readable report.
 * @param {ReturnType<typeof audit>} result
 * @param {{write: function(string): any}} out
 */
function report(result, out) {
  out.write(`soak-duration: ${result.violations.length} small/medium file(s) with a real-timer wait\n`);
  for (const v of result.violations) out.write(`  ${v.file}: line(s) ${v.lines.join(', ')}\n`);
}

/**
 * The command line, and Stage 1's step.
 * @param {string[]} argv
 * @param {{stdout?: {write: function(string): any}, root?: string, readFile?: function(string): string, ledger?: object, baselinePath?: string}} [io]
 * @returns {number}
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const baselinePath = io.baselinePath || BASELINE;
  const [flag, ...rest] = argv;
  if (rest.length > 0 || (flag !== undefined && flag !== '--check' && flag !== '--write-baseline')) {
    out.write('usage: test-soak-duration-guard.js [--check | --write-baseline]\n');
    return 1;
  }
  const result = audit(io);
  if (flag === '--write-baseline') {
    fs.writeFileSync(baselinePath, formatBaseline(result));
    out.write(`wrote test/soak-duration-baseline.json: ${result.violations.length} file(s)\n`);
    return 0;
  }
  if (flag === '--check') {
    const r = check(result, readBaseline(baselinePath));
    out.write(`${r.output}\n`);
    return r.ok ? 0 : 1;
  }
  report(result, out);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  BASELINE, BASELINE_COMMENT, testBlockSpans, apisCoverage, depth1Properties, classifySegment,
  timerEvents, violatingLines, audit, readBaseline, check, formatBaseline, report, main
};
