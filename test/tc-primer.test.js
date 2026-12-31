'use strict';

/*
 * #2070 Slice 1 (Architect Ruling A2070) -- role-scoped operating primers
 * built from `lib/tc-verbs.js#VERB_ROSTER`, and the `tc help --json`
 * machine-readable manifest. Parity tests: every verb id a primer names
 * must actually exist in the live roster, so a renamed or removed verb
 * fails a test rather than leaving a role's primer silently stale.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { VERB_ROSTER } = require('../lib/tc-verbs');
const {
  ROLE_VERB_IDS, START_NEXT_VS_REVIEW_NOTE, SANDBOX_UNREACHABLE_NOTE, SINGLE_ACTION_OWNER_NOTE, NO_INTERACTIVE_MENU_NOTE,
  buildOperatingPrimer, SUBVERB_MANIFEST, IMPLEMENTATION_SUBVERBS, subverbsFor, subverbManifestParity
} = require('../lib/operating-primer');

const ROOT = path.join(__dirname, '..');
const TC_BIN = path.join(ROOT, 'bin', 'tc');
const VERB_IDS = new Set(VERB_ROSTER.map((v) => v.id));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-primer-home-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
/**
 * "No environment" below: not one TangleClaw variable, and no `PATH`. Only an
 * empty home folder, because starting `tc` refreshes its staged copy there, and
 * without one Node finds the home of whoever runs the suite (#3967).
 */
const BARE_ENV = { HOME: home };

describe('buildOperatingPrimer — role parity against the live VERB_ROSTER', () => {
  for (const role of Object.keys(ROLE_VERB_IDS)) {
    it(`"${role}" discovers live help and the offline roster in one compact line (#4447)`, () => {
      const line = buildOperatingPrimer(role).split('\n').find((s) => s.startsWith('- `tc help --json'));
      assert.ok(line && Buffer.byteLength(line) < 160);
      assert.match(line, /tc help search/);
      assert.match(line, /tc help setting/);
    });

    it(`"${role}" names only verbs that exist in VERB_ROSTER`, () => {
      for (const id of ROLE_VERB_IDS[role]) {
        assert.ok(VERB_IDS.has(id), `role "${role}" names "${id}", which VERB_ROSTER does not have`);
      }
    });

    it(`"${role}" builds without throwing, and names every one of its verbs`, () => {
      const text = buildOperatingPrimer(role);
      for (const id of ROLE_VERB_IDS[role]) {
        const entry = VERB_ROSTER.find((v) => v.id === id);
        assert.ok(text.includes(entry.usage), `primer for "${role}" is missing ${id}'s own usage line`);
      }
    });

    it(`"${role}" carries both the start-next-vs-review note and the sandbox note`, () => {
      const text = buildOperatingPrimer(role);
      assert.ok(text.includes(START_NEXT_VS_REVIEW_NOTE));
      assert.ok(text.includes(SANDBOX_UNREACHABLE_NOTE));
    });

    // #3568, Arc Ruling R2.2: every launched role's primer states the
    // autonomous-fleet interactive-prompt prohibition directly -- unlike
    // SINGLE_ACTION_OWNER_NOTE (R2, #3155), which stays out of this
    // golden-pinned body on purpose.
    it(`"${role}" carries the autonomous-fleet interactive-prompt prohibition verbatim`, () => {
      assert.ok(buildOperatingPrimer(role).includes(NO_INTERACTIVE_MENU_NOTE));
    });
  }

  // #3630, Arc Ruling R2.4 (Charter R2.4): a compact runtime string replaced
  // the original 632-char draft, which grew lib/sessions.js's shared
  // priority-0 budget tier enough to squeeze the ecosystem primer out under
  // ordinary budgets (test/sessions-prime-prompt.test.js). This pins the
  // 160-200 JS-character window the Charter sets and all four semantics the
  // ruling requires the compacted text to still carry, independent of exact
  // wording.
  describe('NO_INTERACTIVE_MENU_NOTE (#3630, Arc Ruling R2.4) — compact, but carries every required semantic', () => {
    it('falls within the Charter R2.4 160-200 JS-character window', () => {
      assert.ok(
        NO_INTERACTIVE_MENU_NOTE.length >= 160 && NO_INTERACTIVE_MENU_NOTE.length <= 200,
        `NO_INTERACTIVE_MENU_NOTE is ${NO_INTERACTIVE_MENU_NOTE.length} chars, outside Charter R2.4's 160-200 window`
      );
    });

    it('still prohibits an autonomous lane from opening an interactive menu, naming AskUserQuestion', () => {
      assert.match(NO_INTERACTIVE_MENU_NOTE, /autonomous/i);
      assert.match(NO_INTERACTIVE_MENU_NOTE, /AskUserQuestion/);
    });

    it('still routes scope/sequencing questions to the Architect or PM via tc message send', () => {
      assert.match(NO_INTERACTIVE_MENU_NOTE, /Architect/);
      assert.match(NO_INTERACTIVE_MENU_NOTE, /PM/);
      assert.match(NO_INTERACTIVE_MENU_NOTE, /`tc message send`/);
    });

    it('still routes a genuine Operator-only blocker through tc decision ask', () => {
      assert.match(NO_INTERACTIVE_MENU_NOTE, /Operator-only/);
      assert.match(NO_INTERACTIVE_MENU_NOTE, /`tc decision ask`/);
    });

    it('still forbids auto-answering or bypassing an Operator-only prompt', () => {
      assert.match(NO_INTERACTIVE_MENU_NOTE, /never auto-answer|auto-answered/i);
      assert.match(NO_INTERACTIVE_MENU_NOTE, /bypass/i);
    });
  });

  it('refuses an unknown role rather than building a silently empty primer', () => {
    assert.throws(() => buildOperatingPrimer('not-a-role'), /unknown role/);
  });

  it('a role naming a verb VERB_ROSTER does not have throws at build time, not silently', () => {
    // ROLE_VERB_IDS itself is frozen (its own properties cannot be
    // reassigned), but each role's array is not deep-frozen -- mutate its
    // contents in place, not the property, and restore them after.
    ROLE_VERB_IDS.worker.push('definitely-not-a-real-verb');
    try {
      assert.throws(() => buildOperatingPrimer('worker'), /no longer in VERB_ROSTER/);
    } finally {
      ROLE_VERB_IDS.worker.pop();
    }
  });
});

describe('SUBVERB_MANIFEST — the structured command/subcommand schema (Architect Ruling A2070 bullet 1)', () => {
  it('two-way parity with VERB_ROSTER: nothing missing, nothing stale', () => {
    const parity = subverbManifestParity();
    assert.deepEqual(parity.missing, [], `VERB_ROSTER verb(s) with no SUBVERB_MANIFEST entry: ${parity.missing.join(', ')}`);
    assert.deepEqual(parity.stale, [], `SUBVERB_MANIFEST entry for a verb VERB_ROSTER no longer has: ${parity.stale.join(', ')}`);
  });

  it('two-way subverb parity against every REAL *_SUBVERBS implementation, not just "this verb has a manifest entry" (PRR-B I-Gate Round 2/4)', () => {
    // The top-level check above passed even while three of bridge's
    // nickname writes were folded into one 'nickname' record and
    // 'circuit ack' was recorded as 'circuit' -- both satisfied "bridge is
    // a VERB_ROSTER key with a SUBVERB_MANIFEST entry" without giving every
    // IMPLEMENTED subverb its own record. Checked across EVERY verb whose
    // implementation exposes a real ground-truth subverb list
    // (IMPLEMENTATION_SUBVERBS), not only bridge -- Round 4 found the first
    // check stopped at bridge, leaving the other 11 arrays uncovered.
    const parity = subverbManifestParity();
    assert.deepEqual(parity.subverbMismatches, {},
      `subverb mismatch(es) against the real implementation: ${JSON.stringify(parity.subverbMismatches)}`);
  });

  it('pins every IMPLEMENTATION_SUBVERBS entry against the manifest directly, not only through the parity helper', () => {
    for (const [verbId, implementedIds] of Object.entries(IMPLEMENTATION_SUBVERBS)) {
      const manifestIds = subverbsFor(verbId).map((s) => s.id);
      assert.deepEqual([...manifestIds].sort(), [...implementedIds].sort(), `"${verbId}"`);
    }
  });

  it('every record has all five required fields, non-empty', () => {
    for (const [verbId, specs] of Object.entries(SUBVERB_MANIFEST)) {
      assert.ok(specs.length > 0, `"${verbId}" has no records at all`);
      for (const spec of specs) {
        for (const field of ['syntax', 'purpose', 'authority', 'statePreconditions', 'exitRefusal']) {
          assert.equal(typeof spec[field], 'string', `"${verbId}"/${spec.id} is missing "${field}"`);
          assert.ok(spec[field].length > 0, `"${verbId}"/${spec.id}'s "${field}" is empty`);
        }
      }
    }
  });

  it('advertises the same active default and --all history in the roster and manifest', () => {
    const entry = VERB_ROSTER.find((v) => v.id === 'rules');
    const [view] = subverbsFor('rules');
    assert.equal(entry.usage, 'tc rules [--all]');
    assert.equal(view.syntax, entry.usage);
    for (const text of [entry.summary, view.purpose]) assert.match(text, /enabled active.*--all/);
  });

  it('subverbsFor refuses a verb id VERB_ROSTER does not have', () => {
    assert.throws(() => subverbsFor('definitely-not-a-real-verb'), /not in VERB_ROSTER/);
  });

  it('a multi-subverb verb (message) has a distinct record per real subverb', () => {
    const specs = subverbsFor('message');
    const ids = specs.map((s) => s.id);
    assert.deepEqual(ids, ['send', 'read', 'ack', 'status', 'close', 'sent', 'owed', 'retract']);
  });

  it('a no-subverb verb (whoami) still has exactly one record, for the bare verb itself', () => {
    const specs = subverbsFor('whoami');
    assert.equal(specs.length, 1);
    assert.equal(specs[0].id, null);
  });

  it('"message"/"send" names --no-wake in its own syntax (#3155)', () => {
    const send = subverbsFor('message').find((s) => s.id === 'send');
    assert.match(send.syntax, /--no-wake/);
    assert.match(send.syntax, /--cross-fleet\|--allow-cross-fleet.*<workspace-id>/);
    assert.match(send.purpose, /without typing an active pane wake/);
  });
});

describe('SINGLE_ACTION_OWNER_NOTE (#3155) — codifies targeted-only Medusa delivery', () => {
  it('names --no-wake as the way to CC without waking an idle pane', () => {
    assert.match(SINGLE_ACTION_OWNER_NOTE, /--no-wake/);
    assert.match(SINGLE_ACTION_OWNER_NOTE, /owns the next action/);
  });
});

describe('the sandbox note matches bin/tc\'s own real error text', () => {
  it('SANDBOX_UNREACHABLE_NOTE\'s claim is the same one bin/tc actually makes, triggered for real', () => {
    // A real, live-triggered API_UNREACHABLE_FROM_CONTEXT, not a grep of the
    // source file -- bin/tc's own message is built from concatenated string
    // literals, so its exact runtime text is what matters, not how the
    // source happens to be line-wrapped.
    const r = spawnSync(process.execPath, [TC_BIN, 'whoami'], {
      env: { ...process.env, TANGLECLAW_API: 'http://127.0.0.1:1', PATH: process.env.PATH },
      encoding: 'utf8'
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /managed sandbox can block localhost even while the host service is healthy/);
    assert.match(SANDBOX_UNREACHABLE_NOTE, /managed sandbox can block localhost even while the host service is healthy/);
  });
});

describe('tc help --json', () => {
  /** Run `tc help --json` with no environment, same as `tc --help` needs none. */
  function run() {
    return spawnSync(process.execPath, [TC_BIN, 'help', '--json'], { env: BARE_ENV, encoding: 'utf8' });
  }

  it('answers 0 with no TangleClaw environment at all', () => {
    const r = run();
    assert.equal(r.status, 0, `tc help --json exited ${r.status}: ${r.stderr}`);
    assert.ok(fs.existsSync(path.join(home, '.tangleclaw', 'tc-cli-staged', 'bin', 'tc')), 'an install that sets no TANGLECLAW_HOME stages where it always did');
  });

  it('retains the offline form alongside all four KB reads (#4447)', () => {
    const help = JSON.parse(run().stdout).find((entry) => entry.id === 'help');
    assert.deepEqual(help.subverbs.map((s) => s.id), [null, 'search', 'topics', 'topic', 'setting']);
    assert.equal(help.subverbs[0].syntax, 'tc help --json');
  });

  it('requires a launch for valid reads, but rejects malformed calls before looking for one', () => {
    const invoke = (...args) => spawnSync(process.execPath, [TC_BIN, 'help', ...args], { env: BARE_ENV, encoding: 'utf8' });
    for (const args of [['topics'], ['topic', 'help-engines'], ['search', 'engine'], ['setting', 'theme']]) {
      const r = invoke(...args);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /TANGLECLAW_API is not set/);
    }
    for (const args of [['--json', 'extra'], ['search', ''], ['topic', '../x'], ['setting', 'theme', '--project']]) {
      const r = invoke(...args);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /HELP_USAGE/);
      assert.equal(r.stdout, '');
    }
  });

  it('is valid JSON listing every VERB_ROSTER entry by id, usage and summary', () => {
    const r = run();
    const manifest = JSON.parse(r.stdout);
    assert.equal(manifest.length, VERB_ROSTER.length);
    for (const entry of VERB_ROSTER) {
      const row = manifest.find((m) => m.id === entry.id);
      assert.ok(row, `tc help --json is missing "${entry.id}"`);
      assert.equal(row.usage, entry.usage);
      assert.equal(row.summary, entry.summary);
    }
  });

  it('carries the SAME structured subverb records SUBVERB_MANIFEST has, not a top-level-only summary (Architect Ruling A2070)', () => {
    const r = run();
    const manifest = JSON.parse(r.stdout);
    for (const entry of VERB_ROSTER) {
      const row = manifest.find((m) => m.id === entry.id);
      assert.deepEqual(row.subverbs, subverbsFor(entry.id), `tc help --json's subverbs for "${entry.id}" diverge from SUBVERB_MANIFEST`);
    }
  });

  it('refuses a malformed call without touching the network', () => {
    const r = spawnSync(process.execPath, [TC_BIN, 'help', '--not-json'], { env: BARE_ENV, encoding: 'utf8' });
    assert.equal(r.status, 1);
  });
});

describe('tc --help --json / -h --json -- the same manifest form, named explicitly by Architect Ruling A2070 (PRR-B I-Gate Round 2)', () => {
  for (const flag of ['--help', '-h']) {
    it(`tc ${flag} --json answers the exact same JSON tc help --json does, with no environment`, () => {
      const viaHelp = spawnSync(process.execPath, [TC_BIN, 'help', '--json'], { env: BARE_ENV, encoding: 'utf8' });
      const viaFlag = spawnSync(process.execPath, [TC_BIN, flag, '--json'], { env: BARE_ENV, encoding: 'utf8' });
      assert.equal(viaFlag.status, 0, `tc ${flag} --json exited ${viaFlag.status}: ${viaFlag.stderr}`);
      assert.equal(viaFlag.stdout, viaHelp.stdout, `tc ${flag} --json must answer identically to tc help --json`);
      // Parses as JSON, not the prose tc --help alone prints.
      assert.doesNotThrow(() => JSON.parse(viaFlag.stdout));
    });
  }

  it('bare tc --help / -h (no --json) still answers the prose roster, unchanged', () => {
    const r = spawnSync(process.execPath, [TC_BIN, '--help'], { env: BARE_ENV, encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.throws(() => JSON.parse(r.stdout), 'the prose roster is not valid JSON');
    assert.match(r.stdout, /^usage: tc <verb>/);
  });
});

describe('family help -- tc <verb> --help', () => {
  it('answers with that verb\'s own usage and summary, needing no environment', () => {
    const r = spawnSync(process.execPath, [TC_BIN, 'message', '--help'], { env: BARE_ENV, encoding: 'utf8' });
    assert.equal(r.status, 0, `tc message --help exited ${r.status}: ${r.stderr}`);
    const entry = VERB_ROSTER.find((v) => v.id === 'message');
    assert.ok(r.stdout.includes(entry.usage));
    assert.ok(r.stdout.includes(entry.summary));
  });

  it('works the same way for -h', () => {
    const r = spawnSync(process.execPath, [TC_BIN, 'workload', '-h'], { env: BARE_ENV, encoding: 'utf8' });
    assert.equal(r.status, 0);
    const entry = VERB_ROSTER.find((v) => v.id === 'workload');
    assert.ok(r.stdout.includes(entry.usage));
  });

  it('every VERB_ROSTER verb answers its own family help the same way', () => {
    for (const entry of VERB_ROSTER) {
      const r = spawnSync(process.execPath, [TC_BIN, entry.id, '--help'], { env: BARE_ENV, encoding: 'utf8' });
      assert.equal(r.status, 0, `tc ${entry.id} --help exited ${r.status}: ${r.stderr}`);
      assert.ok(r.stdout.includes(entry.summary), `tc ${entry.id} --help is missing its own summary`);
    }
  });
});

it('documents the separate mail and task checks in help (#4460)', () => {
  const purpose = (verb, id) => subverbsFor(verb).find((s) => s.id === id).purpose;
  assert.match(purpose('message', 'read'), /sender only.*authorized assignments or report blockers/);
  assert.match(purpose('message', 'ack'), /required replies.*unfinished tasks/);
  assert.match(purpose('message', 'owed'), /tc workload show separately/);
  assert.match(purpose('workload', 'show'), /reconcile governed tasks, grants and results/);
});
