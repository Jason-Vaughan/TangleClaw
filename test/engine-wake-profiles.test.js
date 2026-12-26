'use strict';

/*
 * The wake signature is a declared property of the engine (#1255).
 *
 * `ENGINE_WAKE_PROFILES` used to be a literal in `lib/medusa-wake.js`, so
 * adding a sixth engine to TangleClaw meant editing a `lib/` module — the
 * construction `prime-delivery-direction.md` § Direction §1 forbids one layer
 * up ("a channel's limit is a declared property of the engine"). It is now
 * derived from each profile's `capabilities.wake` block.
 *
 * **The tests that still PASS are the suspects here.** The pre-existing wake
 * suite drives `_assessPane` against live-capture panes with whatever profile
 * the module hands it, so it would go green against a migration that silently
 * dropped `promptPad` or `placeholderSgr` — the fields whose absence degrades a
 * gate rather than breaking it. Every guard below therefore names the value it
 * is protecting, and each was verified red against a named mutation of the
 * JSON rather than against a green suite.
 *
 * Two properties are load-bearing beyond the migration itself:
 *
 *  - **Provenance is per FIELD.** A field that loses "this was measured"
 *    becomes an assumption the next reader trusts. The `evidence` map is
 *    checked in both directions so neither a new field without provenance nor
 *    a stale entry for a removed one can survive.
 *  - **The derivation is lazy.** The runtime reads profiles from the user-local
 *    engines directory, which `store.init()` populates — and `server.js`
 *    requires every module before calling it. A table built at module load
 *    ships zero wake profiles, silently, which is the failure this chunk
 *    exists to end, introduced by its own fix.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setLevel } = require('../lib/logger');
const { useThrowawayStore } = require('./_engine-store');

setLevel('error');

const _store = useThrowawayStore('wake-profiles');
after(() => _store.cleanup());

const wake = require('../lib/medusa-wake');
const {
  IDLE_PANE, BUSY_PANE, DIALOG_PANE, TYPING_PANE,
  AG_IDLE_PANE, AG_BUSY_PANE, AG_DIALOG_PANE, AG_TYPING_PANE
} = require('./_wake-fixtures');

const ROOT = path.join(__dirname, '..');
const ENGINES_DIR = path.join(ROOT, 'data', 'engines');

/** @returns {object[]} Every bundled engine profile, `{file, profile}`. */
function bundled() {
  return fs.readdirSync(ENGINES_DIR).filter((f) => f.endsWith('.json'))
    .map((f) => ({ file: f, profile: JSON.parse(fs.readFileSync(path.join(ENGINES_DIR, f), 'utf8')) }));
}

/**
 * The bundled engines that declare a wake block, sorted.
 *
 * Computed rather than written out, for the reason this file already gives
 * elsewhere: a list written here goes stale the moment an engine is profiled,
 * and the tests below that merely need "the expected table" would then fail
 * for a reason that has nothing to do with what they assert (#1344 added
 * codex and broke exactly those two).
 *
 * @returns {string[]}
 */
function declaringIds() {
  return bundled().filter((b) => b.profile.capabilities && b.profile.capabilities.wake)
    .map((b) => b.profile.id).sort();
}

/** @param {string} id - Engine id. @returns {object} Its declared wake block. */
function block(id) {
  const found = bundled().find((b) => b.profile.id === id);
  assert.ok(found, `${id} must be a bundled profile`);
  return found.profile.capabilities.wake;
}

/**
 * A well-formed wake block, as a mutable copy — the base every malformed case
 * below deviates from by exactly one field, so a case can never pass because
 * the fixture was broken for a second reason.
 * @returns {object}
 */
function wellFormed() {
  return JSON.parse(JSON.stringify(block('antigravity')));
}

/**
 * Build a one-engine table from a wake block.
 * @param {object|undefined} wakeBlock - The block to declare.
 * @returns {Object<string, object>} The derived table.
 */
function derive(wakeBlock) {
  return wake._buildWakeProfiles([{ id: 'probe', capabilities: { wake: wakeBlock } }]);
}

describe('the wake signature is declared in the engine profile (#1255)', () => {
  it('exactly the live-probed engines declare a block, and the set is unchanged', () => {
    // The bar is a live pane capture, not a wish: declaring an unmeasured
    // signature to make the settings modal read better is the exact dishonesty
    // #1255 exists to end. Codex joined in #1344 by meeting that bar — its
    // glyph, pad, placeholder SGR, busy marker and idle marker were each read
    // off a running codex pane from OUTSIDE it (a session cannot measure its
    // own markers; its reasoning about them lands in its own capture), with
    // the idle marker separated over 50 samples. Aider joined in #2961 from
    // live fleet sessions #1621/#1627; Grok joined in #3367 from a live
    // grok 1.0.92 pane capture; openclaw still has no pane capture.
    const declaring = bundled().filter((b) => b.profile.capabilities && b.profile.capabilities.wake)
      .map((b) => b.profile.id).sort();
    // These two literals are deliberate and must NOT become declaringIds():
    // this case exists to NOTICE the set changing, and deriving both sides
    // would make it compare a value with itself and pass forever. Every
    // other loop in this file derives; this one is the guard.
    assert.deepEqual(declaring, ['aider', 'antigravity', 'claude', 'codex', 'grok']);
    assert.deepEqual(Object.keys(wake.ENGINE_WAKE_PROFILES).sort(), ['aider', 'antigravity', 'claude', 'codex', 'grok'],
      'the derived table is the declaring set — no engine gained or lost a profile in the move');
  });

  it('every declared field carries provenance, and every provenance entry a field', () => {
    // Both directions: a field added without provenance is a measurement
    // nobody made, and a stale entry for a removed field is provenance for
    // nothing. Both read as "this was verified" to the next author.
    for (const id of declaringIds()) {
      const b = block(id);
      const fields = Object.keys(b).filter((k) => k !== 'evidence').sort();
      assert.ok(fields.length > 0, `${id} declares no wake fields — this asserts nothing`);
      assert.deepEqual(Object.keys(b.evidence).sort(), fields,
        `${id}'s evidence map and its declared fields must cover each other`);
    }
  });

  it('provenance names a date or an explicit null, and always a source', () => {
    // `verifiedOn: null` is the honest form for a value nobody has measured
    // (antigravity's separator). It is a DIFFERENT claim from a value measured
    // and found absent — Claude's `idleMarker` is null and carries a date,
    // because the absence itself was what got measured.
    let nulls = 0;
    for (const id of declaringIds()) {
      for (const [field, entry] of Object.entries(block(id).evidence)) {
        assert.ok(entry && typeof entry === 'object', `${id}.${field} needs an evidence object`);
        if (entry.verifiedOn === null) nulls++;
        else {
          assert.match(entry.verifiedOn, /^\d{4}-\d{2}-\d{2}$/, `${id}.${field}.verifiedOn is an ISO date`);
          assert.ok(!Number.isNaN(Date.parse(entry.verifiedOn)), `${id}.${field}.verifiedOn parses`);
        }
        assert.ok(typeof entry.source === 'string' && entry.source.length > 20,
          `${id}.${field} must say where it was measured, not just that it was`);
      }
    }
    assert.equal(block('antigravity').evidence.promptPad.verifiedOn, null,
      'antigravity has never had its separator captured — that gap is the reason the field is null');
    assert.ok(nulls > 0, 'no unmeasured field in the roster — this case compared nothing');
    assert.notEqual(block('claude').evidence.idleMarker.verifiedOn, null,
      'Claude\'s absent idle marker was MEASURED absent, which is a dated claim');
  });

  it('carries every value the consumers read, and nothing they do not', () => {
    // The guard the existing suite cannot be: `_assessPane` would still pass
    // its live-pane matrix with `promptPad` or `placeholderSgr` silently gone,
    // because their absence degrades the composer check rather than breaking
    // it. Named value by value for that reason.
    const claude = wake.ENGINE_WAKE_PROFILES.claude;
    assert.equal(claude.busyMarker, 'esc to interrupt');
    assert.equal(claude.promptGlyph, '❯');
    assert.equal(claude.promptPad.charCodeAt(0), 160, 'the measured separator is NBSP, not a space');
    assert.equal(claude.promptPad.length, 1);
    assert.deepEqual(claude.placeholderSgr, [2]);
    assert.equal(claude.idleMarker, null);
    assert.equal(claude.pasteRejectedMarker, undefined,
      'Claude has never been measured discarding a paste, so it declares no marker');

    const agy = wake.ENGINE_WAKE_PROFILES.antigravity;
    assert.equal(agy.busyMarker, 'esc to cancel');
    assert.equal(agy.promptGlyph, '>');
    assert.equal(agy.promptPad, null, 'unmeasured, so the composer check keeps its laxer reading');
    assert.deepEqual(agy.placeholderSgr, [90]);
    assert.equal(agy.idleMarker, '? for shortcuts');
    assert.equal(agy.pasteRejectedMarker, 'Please try again shortly');
  });

  it('the derived profile is the declared block, field for field', () => {
    // Driven off the JSON rather than a list written here: a field added to a
    // profile and not to the builder would otherwise reach neither the table
    // nor this guard.
    // A declared `*Pattern` is compiled to the matching `*Re`; the mapping is
    // expressed once here rather than per field, so a second compiled field
    // (`decorativePattern`, #1344) is covered by the same rule instead of
    // needing this guard edited alongside it.
    const compiledName = (field) => field.replace(/Pattern$/, 'Re');
    for (const id of declaringIds()) {
      const declared = block(id);
      const derived = wake.ENGINE_WAKE_PROFILES[id];
      for (const [field, value] of Object.entries(declared)) {
        if (field === 'evidence') continue;
        if (field === 'restRows') {
          // A table of patterns, one per exact version, compiled entry by
          // entry; an entry's own evidence is provenance and is not derived.
          assert.deepEqual(Object.keys(derived.restRows), Object.keys(value), `${id}.restRows must keep exactly the declared versions`);
          for (const [version, entry] of Object.entries(value)) {
            const compiled = derived.restRows[version];
            // The rows around a turn are compiled only where the entry declares them.
            const keys = ['footerRe'];
            if (entry.borderPattern !== undefined) keys.push('borderRe');
            if (entry.statusPatterns !== undefined) keys.push('statusPatterns', 'efforts');
            if (entry.turnEnd !== undefined) keys.push('turnRowRe', 'endRowRes');
            assert.deepEqual(Object.keys(compiled), keys, `${id}.restRows.${version} derives the compiled patterns it declares and nothing else`);
            assert.ok(compiled.footerRe instanceof RegExp);
            assert.equal(compiled.footerRe.source, entry.footerPattern, `${id}.restRows.${version}: the compiled pattern must be the declared one`);
            assert.equal(compiled.borderRe && compiled.borderRe.source, entry.borderPattern, `${id}.restRows.${version}.borderPattern`);
            assert.deepEqual(compiled.statusPatterns, entry.statusPatterns, `${id}.restRows.${version}.statusPatterns`);
            assert.deepEqual(compiled.efforts, entry.efforts, `${id}.restRows.${version}.efforts`);
            if (entry.turnEnd !== undefined) {
              assert.equal(compiled.turnRowRe.source, new RegExp(entry.turnEnd.turnRowPattern).source, `${id}.restRows.${version}.turnEnd.turnRowPattern`);
              assert.deepEqual(compiled.endRowRes.map((re) => re.source), entry.turnEnd.endRowPatterns.map((p) => new RegExp(p).source), `${id}.restRows.${version}.turnEnd.endRowPatterns`);
            }
          }
          continue;
        }
        if (field.endsWith('Pattern')) {
          const re = derived[compiledName(field)];
          assert.ok(re instanceof RegExp, `${id}.${field} must be compiled to ${compiledName(field)}`);
          assert.equal(re.source, value, `${id}: the compiled pattern must be the declared one`);
          continue;
        }
        assert.deepEqual(derived[field], value, `${id}.${field} did not survive the derivation`);
      }
      // Both directions, without pinning HOW MANY compiled forms a pattern
      // takes: every derived key must trace back to a declared field, and every
      // declared field must reach the table.
      const declaredNames = Object.keys(declared).filter((k) => k !== 'evidence');
      for (const key of Object.keys(derived)) {
        const base = key.replace(/ReAll$|Re$/, 'Pattern');
        assert.ok(declaredNames.includes(base) || declaredNames.includes(key),
          `${id}: the derived profile carries ${key}, which traces to no declared field`);
      }
      for (const name of declaredNames) {
        const reached = Object.keys(derived).some((k) => k === name || k.replace(/ReAll$|Re$/, 'Pattern') === name);
        assert.ok(reached, `${id}.${name} never reached the derived table`);
      }
    }
  });

  it('the pattern is compiled once, not re-parsed per capture', () => {
    // It is the injection gate: a pattern re-compiled on every pane read would
    // turn an upstream glyph change into a per-tick cost, and a pattern that
    // failed to compile late would read as "no profile" rather than as an error.
    assert.ok(wake.ENGINE_WAKE_PROFILES.claude.promptRe instanceof RegExp);
    assert.equal(wake.ENGINE_WAKE_PROFILES.claude.promptRe,
      wake.ENGINE_WAKE_PROFILES.claude.promptRe,
      'the same compiled object, not a fresh one per access');
  });

  describe('the declared pattern gates the live-capture panes', () => {
    /**
     * Does any line of this pane read as a BARE prompt under the profile?
     * @param {string[]} pane - Pane lines.
     * @param {object} profile - A derived wake profile.
     * @returns {boolean}
     */
    const bare = (pane, profile) => pane.some((line) => profile.promptRe.test(line));

    it('matches a resting pane on both engines', () => {
      assert.equal(bare(IDLE_PANE, wake.ENGINE_WAKE_PROFILES.claude), true);
      assert.equal(bare(AG_IDLE_PANE, wake.ENGINE_WAKE_PROFILES.antigravity), true);
      // Claude's busy pane still renders the bare prompt — measured, and the
      // reason the busy marker cannot be the only gate (#1114). Asserted so a
      // pattern narrowed until it stopped matching would be caught here rather
      // than by a wake that quietly never fires.
      assert.equal(bare(BUSY_PANE, wake.ENGINE_WAKE_PROFILES.claude), true);
      assert.equal(bare(AG_BUSY_PANE, wake.ENGINE_WAKE_PROFILES.antigravity), true);
    });

    it('refuses a half-typed line on both engines', () => {
      // The pattern IS the injection gate against an operator's own input: a
      // line the operator is part-way through must never read as bare, or the
      // nudge is pasted over it.
      assert.equal(bare(TYPING_PANE, wake.ENGINE_WAKE_PROFILES.claude), false);
      assert.equal(bare(AG_TYPING_PANE, wake.ENGINE_WAKE_PROFILES.antigravity), false);
    });

    it('refuses a Claude dialog by the pattern, and an antigravity one by the marker', () => {
      // Not the same mechanism on the two engines, and the difference is the
      // reason `idleMarker` exists. Claude replaces the bare prompt with option
      // rows (`❯ 1. Yes`), so the pattern alone refuses it. Antigravity keeps
      // its bare `>` in a dialog — measured — and what is gone is the at-rest
      // hint, so the POSITIVE marker is what refuses. Asserting the same shape
      // for both would have been a fixture that agrees with itself.
      const claude = wake.ENGINE_WAKE_PROFILES.claude;
      assert.equal(bare(DIALOG_PANE, claude), false);

      const agy = wake.ENGINE_WAKE_PROFILES.antigravity;
      assert.equal(bare(AG_DIALOG_PANE, agy), true,
        'precondition: the bare prompt survives a dialog here, which is why the pattern cannot decide');
      assert.equal(AG_DIALOG_PANE.join('\n').includes(agy.idleMarker), false,
        'the at-rest marker is absent in a dialog — that is what makes this fail-safe');
      assert.equal(AG_IDLE_PANE.join('\n').includes(agy.idleMarker), true);
    });

    it('does not accept a typed space as a bare prompt (#1109)', () => {
      // The hole the measured NBSP closed. `❯` plus an ordinary space is the
      // separator a build might render; `❯` plus TWO is the operator's.
      const re = wake.ENGINE_WAKE_PROFILES.claude.promptRe;
      assert.equal(re.test('❯  '), false, 'a second blank cell is input, not padding');
      assert.equal(re.test('❯\t'), false);
    });

    it('neither profile matches the other engine\'s pane', () => {
      assert.equal(bare(AG_IDLE_PANE, wake.ENGINE_WAKE_PROFILES.claude), false);
      assert.equal(bare(IDLE_PANE, wake.ENGINE_WAKE_PROFILES.antigravity), false);
    });
  });
});

describe('a malformed wake block is refused at the read, never half-loaded', () => {
  // The guard runs where the profile is READ, not only over the bundled files:
  // an operator profile in ~/.tangleclaw/engines/ never passes through this
  // suite, and a half-loaded profile reaches the gate that decides whether to
  // type into a live pane.

  it('a well-formed block loads — so the refusals below mean something', () => {
    assert.deepEqual(wake._wakeBlockErrors(wellFormed()), []);
    assert.ok(derive(wellFormed()).probe, 'the base fixture must load');
  });

  it('refuses a promptPattern that will not compile', () => {
    const b = wellFormed();
    b.promptPattern = '^\\s*(unclosed';
    assert.match(wake._wakeBlockErrors(b).join(' '), /promptPattern/);
    assert.equal(derive(b).probe, undefined, 'the engine stays unprofiled, not half-loaded');
  });

  it('refuses a field with no evidence entry', () => {
    const b = wellFormed();
    delete b.evidence.busyMarker;
    assert.match(wake._wakeBlockErrors(b).join(' '), /evidence\.busyMarker/);
    assert.equal(derive(b).probe, undefined);
  });

  it('refuses an evidence entry for a field that is not declared', () => {
    const b = wellFormed();
    b.evidence.promptSuffix = { verifiedOn: '2026-07-14', source: 'a field that no longer exists' };
    assert.match(wake._wakeBlockErrors(b).join(' '), /no field to vouch for/);
    assert.equal(derive(b).probe, undefined);
  });

  it('refuses a field the gate does not read', () => {
    // A typo is the realistic case: `busyMarkr` with its own evidence entry
    // would otherwise satisfy the coverage check while the field the gate
    // reads went missing.
    const b = wellFormed();
    b.busyMarkr = 'esc to cancel';
    b.evidence.busyMarkr = { verifiedOn: '2026-07-14', source: 'a typo with provenance' };
    assert.match(wake._wakeBlockErrors(b).join(' '), /not a field this gate reads/);
    assert.equal(derive(b).probe, undefined);
  });

  it('refuses a missing required field, null included', () => {
    // `null` is a value here, not an absence: an author who has not measured a
    // separator writes null and says so. Omitting the field is the same gap
    // with nobody able to tell it from an oversight.
    for (const field of ['busyMarker', 'promptPattern', 'promptGlyph', 'promptPad', 'placeholderSgr', 'idleMarker']) {
      const b = wellFormed();
      delete b[field];
      delete b.evidence[field];
      assert.match(wake._wakeBlockErrors(b).join(' '), new RegExp(`wake\\.${field} is required`),
        `${field} must be required`);
      assert.equal(derive(b).probe, undefined, `${field} missing must leave the engine unprofiled`);
    }
  });

  it('refuses provenance that is not provenance', () => {
    const undated = wellFormed();
    undated.evidence.busyMarker.verifiedOn = 'last summer';
    assert.match(wake._wakeBlockErrors(undated).join(' '), /verifiedOn must be an ISO date or null/);

    const sourceless = wellFormed();
    sourceless.evidence.busyMarker.source = '';
    assert.match(wake._wakeBlockErrors(sourceless).join(' '), /source must name where/);

    const none = wellFormed();
    delete none.evidence;
    assert.match(wake._wakeBlockErrors(none).join(' '), /evidence is required/);
  });

  it('refuses a block that is not an object at all', () => {
    for (const bad of [null, 'esc to cancel', ['esc to cancel']]) {
      assert.ok(wake._wakeBlockErrors(bad).length > 0, `${JSON.stringify(bad)} is not a wake block`);
    }
  });

  it('leaves the other engines alone when one profile is bad', () => {
    // The refusal is per engine. A single broken operator profile must not
    // take the wake feature down for every project on the machine.
    const table = wake._buildWakeProfiles([
      { id: 'broken', capabilities: { wake: { busyMarker: 'x' } } },
      { id: 'good', capabilities: { wake: wellFormed() } }
    ]);
    assert.deepEqual(Object.keys(table), ['good']);
  });

  it('an engine that declares no block is simply absent, not an error', () => {
    assert.deepEqual(wake._buildWakeProfiles([{ id: 'codex', capabilities: {} }]), {});
    assert.deepEqual(wake._buildWakeProfiles([{ id: 'codex' }]), {});
  });

  it('refuses a glyph or pad wider than the cell it is compared against', () => {
    // `_composerEmpty` compares both against ONE terminal cell, so a
    // multi-character value is not lenient — it can never match, and the
    // composer then reads non-empty on every capture: the engine is never
    // idle, never nudged, never chimed, with nothing logged. The realistic way
    // to author one is copying an NBSP out of a document as the six literal
    // characters ` `, so that exact value is the fixture.
    const pasted = '\\u00a0';
    assert.equal(pasted.length, 6, 'the fixture must be the pasted escape, not a real NBSP');

    const pad = wellFormed();
    pad.promptPad = pasted;
    assert.match(wake._wakeBlockErrors(pad).join(' '), /promptPad must be exactly one character/);
    assert.equal(derive(pad).probe, undefined);

    const glyph = wellFormed();
    glyph.promptGlyph = '>>';
    assert.match(wake._wakeBlockErrors(glyph).join(' '), /promptGlyph must be exactly one character/);

    // One code POINT, not one UTF-16 unit: an astral glyph is a single cell.
    const astral = wellFormed();
    astral.promptGlyph = '𝄞';
    assert.deepEqual(wake._wakeBlockErrors(astral), []);
  });

  describe('the header and its starting pattern (#2187)', () => {
    const HEADER = '\\bmodel:\\s+\\S';
    const STARTING = '\\bmodel:\\s+loading\\b';
    /**
     * A well-formed block that also declares the two fields, with their provenance.
     * @param {object} [fields] - `headerPattern` and `startingPattern`; a field given as null is left out
     * @returns {object}
     */
    const withStarting = (fields = {}) => {
      const b = wellFormed();
      for (const [name, value] of Object.entries({ headerPattern: HEADER, startingPattern: STARTING, ...fields })) {
        if (value === null) continue;
        b[name] = value;
        b.evidence[name] = { verifiedOn: '2026-10-11', source: 'a live capture' };
      }
      return b;
    };

    it('both declared: the block loads and both are compiled', () => {
      assert.deepEqual(wake._wakeBlockErrors(withStarting()), []);
      const { probe } = derive(withStarting());
      assert.equal(probe.headerRe.source, HEADER);
      assert.equal(probe.startingRe.source, STARTING);
    });

    it('neither declared: the block loads and the profile carries neither', () => {
      const { probe } = derive(wellFormed());
      assert.ok(probe);
      assert.ok(!('headerRe' in probe) && !('startingRe' in probe));
    });

    it('one without the other is refused, either way round, and the engine stays unprofiled', () => {
      for (const [b, lone, missing] of [
        [withStarting({ headerPattern: null }), 'startingPattern', 'headerPattern'],
        [withStarting({ startingPattern: null }), 'headerPattern', 'startingPattern']
      ]) {
        const errors = wake._wakeBlockErrors(b).join(' ');
        assert.match(errors, new RegExp(`wake\\.${lone} is declared without wake\\.${missing}`));
        assert.equal(derive(b).probe, undefined);
      }
    });

    it('a pattern that will not compile is refused', () => {
      assert.match(wake._wakeBlockErrors(withStarting({ headerPattern: '(unclosed' })).join(' '), /headerPattern must be/);
      assert.match(wake._wakeBlockErrors(withStarting({ startingPattern: '[' })).join(' '), /startingPattern must be/);
    });

    it('a pattern that matches the empty string is refused: it would call every row a header, or every header starting', () => {
      for (const empty of ['', '.*', 'x?', '^']) {
        assert.match(wake._wakeBlockErrors(withStarting({ headerPattern: empty })).join(' '), /headerPattern must be/, `header ${JSON.stringify(empty)}`);
        assert.match(wake._wakeBlockErrors(withStarting({ startingPattern: empty })).join(' '), /startingPattern must be/, `starting ${JSON.stringify(empty)}`);
        assert.equal(derive(withStarting({ headerPattern: empty })).probe, undefined);
        assert.equal(derive(withStarting({ startingPattern: empty })).probe, undefined);
      }
    });

    it('either field with no evidence entry is refused like any other field', () => {
      const b = withStarting();
      delete b.evidence.startingPattern;
      assert.match(wake._wakeBlockErrors(b).join(' '), /wake\.evidence\.startingPattern is missing/);
    });

    it('the bundled Codex block declares both, and its starting pattern matches only rows its header pattern does', () => {
      const codex = wake.ENGINE_WAKE_PROFILES.codex;
      assert.equal(codex.headerRe.source, block('codex').headerPattern);
      assert.equal(codex.startingRe.source, block('codex').startingPattern);
      const loading = '│ model:     loading   /model to change │';
      const named = '│ model:     GPT-6-Astra   /model to change │';
      assert.ok(codex.headerRe.test(loading) && codex.headerRe.test(named));
      assert.ok(codex.startingRe.test(loading) && !codex.startingRe.test(named));
      for (const notHeader of ['│ directory: /private/tmp/proj         │', '› Ask Codex to do anything', '  GPT-6-Astra default · /tmp/proj', '• The model is loading.']) {
        assert.ok(!codex.headerRe.test(notHeader), notHeader);
      }
    });
  });
});

describe('declaring badly and declaring nothing are one answer', () => {
  // The divergence this closes: the monitor gated on VALIDITY while the
  // settings row gated on the raw key being PRESENT. An operator profile with
  // a malformed block would then render a live Auto-wake checkbox for a
  // session the monitor refuses to nudge — the ADR 0013 silence, produced by
  // the guard built to end it.
  const engines = require('../lib/engines');
  const loadApiHelperGlobals = require('./_api-helper-globals');

  /** @returns {object} A profile whose wake block is present but malformed. */
  function malformed() {
    const b = wellFormed();
    b.promptPattern = '^\\s*(unclosed';
    return { id: 'homebrew', name: 'Homebrew', capabilities: { wake: b }, launchModes: {} };
  }

  it('wakeSignature is the one decision', () => {
    assert.equal(wake.wakeSignature(malformed()), null);
    assert.equal(wake.wakeSignature({ id: 'codex', capabilities: {} }), null);
    assert.ok(wake.wakeSignature({ id: 'ok', capabilities: { wake: wellFormed() } }));
  });

  it('all three readers answer the same for a malformed block', () => {
    const profile = malformed();
    // 1. the monitor
    assert.equal(wake._buildWakeProfiles([profile]).homebrew, undefined);
    // 2. the settings row
    assert.equal(engines.settingDisposition('medusaWake', { medusaWake: true }, profile).applies, false);
    // 3. the browser, through the projection it actually receives
    const projected = engines.engineClientPayload(profile, { available: true });
    assert.equal(projected.capabilities.wake, undefined,
      'a block the monitor refuses must not cross to the browser at all');
    const browser = loadApiHelperGlobals()
      .tcSettingDisposition('medusaWake', { medusaWake: true }, projected);
    assert.equal(browser.applies, false);
    assert.match(browser.reason, /has no measured idle signature/);
    // The profile fact the log carries must cover BOTH halves of what the gate
    // refuses. One naming only the absent case would be false for exactly the
    // profile the read guard exists for.
    const server = engines.settingDisposition('medusaWake', { medusaWake: true }, profile);
    assert.match(server.evidence, /declared malformed/);
    assert.equal(browser.evidence, server.evidence);
  });

  it('a valid block still crosses whole, provenance included', () => {
    // Trimming `evidence` here would make the projected shape one
    // `wakeSignature` itself refuses, so the server and the browser would
    // disagree the moment either was handed a projected profile.
    const profile = { id: 'ok', name: 'OK', capabilities: { wake: wellFormed() }, launchModes: {} };
    const projected = engines.engineClientPayload(profile, { available: true });
    assert.ok(projected.capabilities.wake.evidence);
    assert.ok(wake.wakeSignature(projected), 'the projected block must still validate');
  });
});

describe('the table is derived when it is READ, not when the module is required', () => {
  it('resolves after store.init(), from a store that was empty at require time', () => {
    // `server.js` requires every module before calling `store.init()`, and the
    // runtime reads profiles from the user-local engines directory that init
    // populates (#251). A table built at module load reads that directory
    // pre-sync — empty on a fresh install — and ships zero wake profiles,
    // silently. That is the failure this chunk exists to end, and building it
    // eagerly would reintroduce it as its own fix.
    //
    // Run in a child process because the ordering is a property of a FRESH
    // module registry: nothing in-process can un-require this module.
    const script = `
      const fs = require('node:fs');
      const os = require('node:os');
      const path = require('node:path');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wake-order-'));
      const store = require(${JSON.stringify(path.join(ROOT, 'lib', 'store.js'))});
      store._setBasePath(tmp);
      require(${JSON.stringify(path.join(ROOT, 'lib', 'logger.js'))}).setLevel('error');
      const wake = require(${JSON.stringify(path.join(ROOT, 'lib', 'medusa-wake.js'))});
      const before = Object.keys(wake.ENGINE_WAKE_PROFILES);
      store.init();
      const after = Object.keys(wake.ENGINE_WAKE_PROFILES).sort();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
      console.log(JSON.stringify({ before, after }));
    `;
    const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }).trim());
    assert.deepEqual(out.before, [],
      'precondition: the engines directory really is empty at require time');
    assert.deepEqual(out.after, declaringIds(),
      'the table must be built from the store the sync populated, not from the pre-sync directory');
  });

  it('a populated read IS memoised, so the pattern is compiled once', () => {
    // The other half of the contract the child process above pins: the empty
    // read must not cache, and the populated one must. Rebuilding per access
    // would recompile every engine's `promptRe` on every monitor tick and
    // every dashboard poll.
    assert.equal(wake.ENGINE_WAKE_PROFILES, wake.ENGINE_WAKE_PROFILES);
    assert.equal(wake.ENGINE_WAKE_PROFILES.claude, wake.ENGINE_WAKE_PROFILES.claude);
  });

  it('an unreadable engines directory is reported ONCE, and recovers', () => {
    // A different case from the empty one: `store.engines.list()` returns `[]`
    // for a missing directory but THROWS on a file that will not parse — and
    // it parses every file in one pass, so one bad operator profile answers
    // for all of them. The read is retried on every access so the table
    // recovers with no restart, which is exactly why the warning has to latch:
    // otherwise it fires per session per five-second tick, plus every
    // dashboard poll, and buries the line that names what broke.
    // Reported through a file rather than stdout: the warning itself is what
    // is being counted, so a channel it also writes to cannot carry the count.
    const answer = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wake-answer-')), 'r.json');
    const script = `
      const fs = require('node:fs');
      const os = require('node:os');
      const path = require('node:path');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wake-bad-'));
      fs.mkdirSync(path.join(tmp, 'engines'));
      fs.writeFileSync(path.join(tmp, 'engines', 'broken.json'), '{ not json');
      const store = require(${JSON.stringify(path.join(ROOT, 'lib', 'store.js'))});
      store._setBasePath(tmp);
      require(${JSON.stringify(path.join(ROOT, 'lib', 'logger.js'))}).setLevel('warn');
      let warns = 0;
      const err = process.stderr.write.bind(process.stderr);
      const out = process.stdout.write.bind(process.stdout);
      const count = (chunk) => {
        if (String(chunk).includes('engine profiles unreadable')) warns++;
        return true;
      };
      process.stderr.write = (c) => count(c);
      process.stdout.write = (c) => count(c);
      const wake = require(${JSON.stringify(path.join(ROOT, 'lib', 'medusa-wake.js'))});
      for (let i = 0; i < 5; i++) Object.keys(wake.ENGINE_WAKE_PROFILES);
      const whileBroken = Object.keys(wake.ENGINE_WAKE_PROFILES);
      // Fix the file the way an operator would, with the process still up.
      fs.rmSync(path.join(tmp, 'engines', 'broken.json'));
      store.init();
      const afterFix = Object.keys(wake.ENGINE_WAKE_PROFILES).sort();
      process.stderr.write = err;
      process.stdout.write = out;
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.writeFileSync(${JSON.stringify(answer)}, JSON.stringify({ warns, whileBroken, afterFix }));
    `;
    execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    const out = JSON.parse(fs.readFileSync(answer, 'utf8'));
    fs.rmSync(path.dirname(answer), { recursive: true, force: true });
    assert.deepEqual(out.whileBroken, [], 'one unparsable file answers for the whole directory');
    assert.equal(out.warns, 1, 'reported once per process, not once per read');
    assert.deepEqual(out.afterFix, declaringIds(),
      'and the table recovers once the file is fixed, with no restart');
  });
});

describe('an engine that animates decoration at rest is still readable as idle (#1344)', () => {
  // codex paints a braille shimmer across and above its composer, forever, in
  // any session with history. It broke BOTH idle gates, so both are pinned.
  const codex = () => wake.ENGINE_WAKE_PROFILES.codex;
  const shimmer = (n) => Array.from({ length: n }, (_, i) => String.fromCharCode(0x2801 + (i % 40))).join(' ');
  /** The placeholder as codex renders it: dim (SGR 2), which is what `placeholderSgr` matches. */
  const PH = '\u001b[2mAsk Codex to do anything\u001b[0m';
  /** codex's declared block, as a mutable copy — the base for malformed cases. */
  const wellFormedCodex = () => JSON.parse(JSON.stringify(block('codex')));

  it('the transcript digest settles even though the decoration moves', () => {
    // The blocker that actually kept codex unwakeable: the digest hashes the
    // region ABOVE the composer, the shimmer is drawn there too, so the pane
    // never repeated and the monitor reported `pane-writing` forever. Measured
    // live as 8 distinct digests over 8 samples of a completely idle pane.
    const frame = (n) => ['• Edited a file', `  ${shimmer(n)}`, '  transcript line', `› Ask Codex to do anything ${shimmer(n)}`];
    const digests = new Set([3, 7, 11, 19].map((n) => wake._paneDigest(frame(n), codex())));
    assert.equal(digests.size, 1, 'the digest must not change as the shimmer animates');
  });

  it('real transcript movement is still seen — the fix does not blind the gate', () => {
    const a = wake._paneDigest(['• one', `  ${shimmer(5)}`, '› Ask Codex to do anything'], codex());
    const b = wake._paneDigest(['• one', '• two', `  ${shimmer(5)}`, '› Ask Codex to do anything'], codex());
    assert.notEqual(a, b, 'new transcript content must still change the digest');
  });

  it('an engine that declares no decoration is unaffected', () => {
    // The scoping that makes this safe: for claude a braille cell is input.
    const frames = [3, 9].map((n) => wake._paneDigest(['• work', `  ${shimmer(n)}`, '❯ '], wake.ENGINE_WAKE_PROFILES.claude));
    assert.notEqual(frames[0], frames[1], 'claude declares no decorative range, so nothing is discounted');
  });

  it('a shimmer cell between glyph and cursor is not read as typed input', () => {
    // The second gate: the shimmer OVERWRITES the pad cell, which made the
    // separator unrecognisable and the cell read as input (8/12 live).
    // The real shape: codex renders the placeholder dim (SGR 2), which is what
    // `placeholderSgr` matches. A fixture without those escapes is a line the
    // engine never draws, and would pass or fail for the wrong reason.
    const ph = '\u001b[2mAsk Codex to do anything\u001b[0m';
    assert.equal(wake._composerEmpty({ line: `›⠁${ph}`, x: 2 }, codex()), true,
      'the shimmer sitting where the pad was is still an empty composer');
    assert.equal(wake._composerEmpty({ line: `› ${ph}`, x: 2 }, codex()), true,
      'and so is the ordinary space');
  });

  it('a decorative cell PAST the separator is not input either', () => {
    // Exercises the left loop (contentStart..cursor): the shimmer sits at the
    // first input column, so the `continue` there is what keeps this empty.
    assert.equal(wake._composerEmpty({ line: `\u203a \u2801${PH}`, x: 3 }, codex()), true,
      'a shimmer cell past the pad is decoration, not typed input');
  });

  it('a decorative cell right of the cursor that is not placeholder-styled is skipped', () => {
    // The right-hand loop's `continue`: the evidence's own observed shape has
    // shimmer AFTER the placeholder, outside the dim run.
    assert.equal(wake._composerEmpty({ line: `\u203a ${PH}\u2861\u2801`, x: 2 }, codex()), true,
      'trailing shimmer outside the placeholder run must not read as input');
  });

  it('decoration MIXED with real input still reads as input', () => {
    // The negative that makes discounting safe. If this ever passes as "empty",
    // a nudge pastes over what the operator was typing.
    assert.equal(wake._composerEmpty({ line: '\u203a \u2801hi', x: 5 }, codex()), false,
      'a shimmer cell beside typed text must not launder the text away');
  });

  it('a moving shimmer cannot shorten a line and destabilise the digest', () => {
    // The digest BLANKS decorative cells rather than deleting them: deleting
    // shortens the line by however many cells were drawn, so two frames of one
    // idle pane would hash differently whenever decoration sat ahead of real
    // text, and the permanent pane-writing failure would return.
    // Real text sits AFTER the decoration: with it before, the trailing-space
    // trim absorbs the whole tail and the line is identical either way, so the
    // case proves nothing. Deletion only shows up as a shift of what follows.
    const W = 60;
    const frame = (positions) => {
      const cells = Array(W).fill(' ');
      for (const i of positions) cells[i] = '\u2801';
      cells[50] = 't'; cells[51] = 'x';
      return cells.join('');
    };
    const digest = (positions) => wake._paneDigest([frame(positions), '\u203a Ask Codex'], codex());
    assert.equal(digest([10, 20, 30]), digest([12, 25, 41]), 'decoration moving must not change the digest');
    assert.equal(digest([10, 20, 30]), digest([5]), 'nor must the number of cells drawn');
  });

  it('a run of shimmer of any length blanks cell for cell, even with a greedy pattern', () => {
    // A pattern is only ever applied to one cell. Were the digest to apply it
    // across the line, `[⠀-⣿]+` would collapse a run into one space, the line
    // length would track the animation, and an idle pane would never settle.
    const greedy = derive({ ...wellFormedCodex(), decorativePattern: '[\u2800-\u28ff]+' }).probe;
    assert.ok(greedy, 'a greedy braille range is still decoration only, so it is accepted');
    const frame = (n) => [`${'\u2801'.repeat(n)} tx`, '\u203a Ask Codex'];
    assert.equal(wake._paneDigest(frame(2), greedy), wake._paneDigest(frame(2), codex()),
      'the greedy and single-cell patterns must read a pane identically');
    const digests = new Set([1, 2, 5, 9].map((n) => wake._paneDigest(frame(n), greedy)));
    assert.equal(digests.size, 4, 'runs of different lengths keep the text at different columns, as the pane does');
    assert.equal(wake._paneDigest([`${'\u2801'.repeat(3)}xx`, '\u203a'], greedy),
      wake._paneDigest([`${'\u2802'.repeat(3)}xx`, '\u203a'], greedy),
      'the same run length in a different animation frame reads the same');
  });

  it('a pattern that only matches across cells discounts nothing', () => {
    // Applied cell by cell, a pattern like `\\w+\\s` or `ab` can never match,
    // so it cannot hide typed text: "hello world" and "hallo world" stay
    // distinguishable. That is why the refusal check only needs single cells.
    for (const pattern of ['\\w+\\s', 'ab', '[a-z] [a-z]']) {
      const profile = derive({ ...wellFormedCodex(), decorativePattern: pattern }).probe;
      assert.ok(profile, `${pattern} matches no single cell, so it is accepted`);
      assert.notEqual(
        wake._paneDigest(['hello world', 'ab cd', '\u203a'], profile),
        wake._paneDigest(['hallo world', 'xy cd', '\u203a'], profile),
        `${pattern} must not blank typed text`);
      assert.equal(wake._composerEmpty({ line: '\u203a ab', x: 4 }, profile), false,
        `${pattern} must not launder typed input in the composer`);
    }
  });

  it('a decorativePattern that would match everything is REFUSED, not shipped', () => {
    // A pattern matching a space or the empty string turns both gates off
    // silently: the digest blanks every line to nothing so the pane always
    // looks settled, and the composer discounts every cell so typed input
    // reads as empty — the engine is then nudged over the operator's own text.
    // Failing closed here is the difference between no wake and a wrong wake.
    const withPattern = (pattern) => derive({ ...wellFormedCodex(), decorativePattern: pattern });
    assert.ok(withPattern('[\u2800-\u28ff]').probe, 'the real braille range must still be accepted');
    assert.ok(withPattern('[\u2500-\u257f]').probe,
      'box-drawing decoration must be accepted too — the rule is about typed text, not about braille');
    // `\\S`, `\\w` and `[a-z]` are as broad as `.` while looking narrower,
    // which is why the check asks what a pattern MATCHES. `[^ -~]` and `\\p{L}`-
    // style ranges pass an ASCII-only check while matching typed non-ASCII.
    for (const bad of ['.', '[\\s\\S]', '\\s*', '', 'x?', '\\S', '\\w', '[a-z]', '[^\\s]', '[a-z]{2}|[a-z]',
      '[^ -~]', '[\u00c0-\u024f]', '[\u4e00-\u9fff]', '[\u0400-\u04ff]']) {
      assert.equal(withPattern(bad).probe, undefined,
        `decorativePattern ${JSON.stringify(bad)} must leave the engine unprofiled rather than blind both gates`);
    }
  });

  it('actually typed input is still input', () => {
    assert.equal(wake._composerEmpty({ line: '› hello', x: 7 }, codex()), false,
      'a typed word must never read as an empty composer');
  });
});

describe('restRows: what an exact engine version draws below its composer (#2059)', () => {
  const FOOTER = '^  \\? for shortcuts$';
  const EVIDENCE = { verifiedOn: '2026-10-12', source: 'a live capture' };
  /**
   * A well-formed block declaring `restRows`.
   * @param {*} table - The `restRows` value.
   * @returns {object}
   */
  const withRows = (table) => {
    const b = wellFormed();
    b.restRows = table;
    b.evidence.restRows = { verifiedOn: '2026-10-12', source: 'see each entry' };
    return b;
  };
  const entry = (over = {}) => ({ footerPattern: FOOTER, evidence: { ...EVIDENCE }, ...over });

  it('a well-formed table loads, compiled per exact version and frozen', () => {
    const b = withRows({ '0.161.0': entry(), '0.162.0': entry({ footerPattern: '^  other footer$' }) });
    assert.deepEqual(wake._wakeBlockErrors(b), []);
    const rows = derive(b).probe.restRows;
    assert.deepEqual(Object.keys(rows), ['0.161.0', '0.162.0']);
    assert.equal(rows['0.161.0'].footerRe.source, FOOTER);
    assert.equal(rows['0.162.0'].footerRe.source, '^  other footer$');
    assert.ok(rows['0.161.0'].footerRe.test('  ? for shortcuts'));
    assert.ok(Object.isFrozen(rows) && Object.isFrozen(rows['0.161.0']));
    assert.equal(Object.prototype.hasOwnProperty.call(rows, '0.156.1'), false);
  });

  it('a block that declares none has none, and is not refused for it', () => {
    assert.deepEqual(wake._wakeBlockErrors(wellFormed()), []);
    assert.equal('restRows' in derive(wellFormed()).probe, false);
  });

  it('the bundled Codex profile declares exactly 0.161.0, 0.162.0, 0.178.0 and 0.180.0, each with its own dated measurement, and nothing for 0.156.1', () => {
    const declared = block('codex').restRows;
    assert.deepEqual(Object.keys(declared), ['0.161.0', '0.162.0', '0.178.0', '0.180.0']);
    for (const [version, row] of Object.entries(declared)) {
      const expectedKeys = version === '0.178.0' || version === '0.180.0' ? ['footerPattern', 'borderPattern', 'statusPatterns', 'efforts', 'evidence'] : ['footerPattern', 'turnEnd', 'evidence'];
      assert.deepEqual(Object.keys(row), expectedKeys);
      for (const evidence of [row.evidence, row.turnEnd?.evidence].filter(Boolean)) {
        assert.match(evidence.verifiedOn, /^\d{4}-\d{2}-\d{2}$/);
        assert.ok(evidence.source.includes(`codex-cli ${version}`), `${version}'s evidence is its own`);
        assert.ok(evidence.source.includes('Not inferred from any other version'));
      }
    }
    assert.notEqual(declared['0.161.0'].evidence.source, declared['0.162.0'].evidence.source);
    assert.notEqual(declared['0.161.0'].turnEnd.evidence.source, declared['0.162.0'].turnEnd.evidence.source);
    // Declaring a version's rows is not admitting it BY ITSELF — 0.161.0 and
    // 0.162.0 prove that half of the claim, staying unverified despite their
    // own restRows entries. 0.178.0 is verified too (#3776, Architect Ruling
    // A6817-3776-R1), but for an entirely independent reason: a reused
    // #3735/A6815-1 compat-probe receipt against the protocol, never the
    // restRows declaration checked here. 0.180.0 (#4269) likewise: its own receipt.
    const verified = bundled().find((b) => b.profile.id === 'codex').profile.capabilities.startupControl.verifiedVersions;
    for (const version of Object.keys(declared)) {
      const expectVerified = version === '0.178.0' || version === '0.180.0';
      assert.equal(verified.includes(version), expectVerified, `${version}'s verified-ness`);
    }
  });

  it('refuses a table that is not one, and leaves the engine unprofiled', () => {
    for (const bad of [null, [], 'x', 3, {}, { '0.161.0': null }, { '0.161.0': [] }, { '0.161.0': 'x' }]) {
      const b = withRows(bad);
      assert.match(wake._wakeBlockErrors(b).join(' '), /restRows must be/, JSON.stringify(bad));
      assert.equal(derive(b).probe, undefined, JSON.stringify(bad));
    }
  });

  it('refuses a key that is not one exact version', () => {
    for (const key of ['0.161', '0.161.x', 'v0.161.0', '0.161.0-beta', '>=0.161.0', '*', '', '0.161.0 ', '0.161.0,0.162.0']) {
      const b = withRows({ [key]: entry() });
      assert.match(wake._wakeBlockErrors(b).join(' '), /restRows must be/, JSON.stringify(key));
      assert.equal(derive(b).probe, undefined);
    }
  });

  it('refuses a footer pattern that could match less, or more, than one whole row', () => {
    const loose = ['\\? for shortcuts', '^  \\? for shortcuts', '  \\? for shortcuts$', '^  \\? for shortcuts\\$', '^a$|b', '^(a|b)$', '^$', '^.*$', '^ *$', '^(unclosed$', '', null, 7];
    for (const footerPattern of loose) {
      const b = withRows({ '0.161.0': entry({ footerPattern }) });
      assert.match(wake._wakeBlockErrors(b).join(' '), /restRows must be/, JSON.stringify(footerPattern));
      assert.equal(derive(b).probe, undefined, JSON.stringify(footerPattern));
    }
  });

  it('one bad entry refuses the whole table: a good neighbour does not carry it', () => {
    const b = withRows({ '0.161.0': entry(), '0.162.0': entry({ footerPattern: 'unanchored' }) });
    assert.match(wake._wakeBlockErrors(b).join(' '), /restRows must be/);
    assert.equal(derive(b).probe, undefined);
  });

  it('refuses an entry with no provenance of its own, a bad date, or a key the gate does not read', () => {
    const bad = [
      entry({ evidence: undefined }), entry({ evidence: null }), entry({ evidence: [] }), entry({ evidence: { verifiedOn: '2026-10-12' } }),
      entry({ evidence: { source: 'x' } }), entry({ evidence: { verifiedOn: null, source: 'x' } }), entry({ evidence: { verifiedOn: '12 Oct 2026', source: 'x' } }),
      entry({ evidence: { verifiedOn: '2026-13-40', source: 'x' } }), entry({ evidence: { verifiedOn: '2026-10-12', source: '' } }),
      entry({ maxStatusRows: 2 }), entry({ statusPattern: '^ .*$' })
    ];
    for (const row of bad) {
      const b = withRows({ '0.161.0': row });
      assert.match(wake._wakeBlockErrors(b).join(' '), /restRows must be/, JSON.stringify(row));
      assert.equal(derive(b).probe, undefined);
    }
  });

  describe('turnEnd: the rows an exact version draws around a turn', () => {
    const TURN_END = () => ({
      turnRowPattern: '^[›•] ',
      endRowPatterns: ['^  Worked for \\d', '^■ Conversation interrupted'],
      evidence: { ...EVIDENCE }
    });

    it('a well-formed member loads, compiled and frozen; an entry without one compiles to its footer alone', () => {
      const b = withRows({ '0.161.0': entry({ turnEnd: TURN_END() }), '0.162.0': entry() });
      assert.deepEqual(wake._wakeBlockErrors(b), []);
      const rows = derive(b).probe.restRows;
      assert.equal(rows['0.161.0'].turnRowRe.source, '^[›•] ');
      assert.deepEqual(rows['0.161.0'].endRowRes.map((re) => re.source), ['^  Worked for \\d', '^■ Conversation interrupted']);
      assert.ok(Object.isFrozen(rows['0.161.0']) && Object.isFrozen(rows['0.161.0'].endRowRes));
      assert.deepEqual(Object.keys(rows['0.162.0']), ['footerRe']);
    });

    it('refuses a member that is not one, a key the gate does not read, or a missing or bad provenance', () => {
      const bad = [
        null, [], 'x', {},
        { ...TURN_END(), extra: 1 },
        { ...TURN_END(), evidence: undefined }, { ...TURN_END(), evidence: { verifiedOn: '2026-10-12' } },
        { ...TURN_END(), evidence: { verifiedOn: '12 Oct 2026', source: 'x' } },
        { ...TURN_END(), endRowPatterns: [] }, { ...TURN_END(), endRowPatterns: '^  Worked for \\d' }
      ];
      for (const turnEnd of bad) {
        const b = withRows({ '0.161.0': entry({ turnEnd }) });
        assert.match(wake._wakeBlockErrors(b).join(' '), /restRows must be/, JSON.stringify(turnEnd));
        assert.equal(derive(b).probe, undefined, JSON.stringify(turnEnd));
      }
    });

    it('refuses a pattern not anchored at the row\'s start, one with alternation, one that needs no text, or one that does not compile', () => {
      for (const loose of ['[›•] ', '^a|b', '^(a|b)', '^', '^.*', '^(unclosed', '', null, 7]) {
        for (const turnEnd of [{ ...TURN_END(), turnRowPattern: loose }, { ...TURN_END(), endRowPatterns: ['^  Worked for \\d', loose] }]) {
          const b = withRows({ '0.161.0': entry({ turnEnd }) });
          assert.match(wake._wakeBlockErrors(b).join(' '), /restRows must be/, JSON.stringify(turnEnd));
          assert.equal(derive(b).probe, undefined, JSON.stringify(turnEnd));
        }
      }
    });
  });

  it('the table needs the block\'s own evidence entry too, like every declared field', () => {
    const b = withRows({ '0.161.0': entry() });
    delete b.evidence.restRows;
    assert.match(wake._wakeBlockErrors(b).join(' '), /evidence\.restRows is missing/);
    assert.equal(derive(b).probe, undefined);
  });
});

describe('the engine guide\'s wake table agrees with the real field set', () => {
  // The class of drift #1344 hit: the guide stated "every field except
  // pasteRejectedMarker is required", which was true until decorativePattern
  // landed and then silently was not. An author reads the guide, not
  // WAKE_FIELDS, so the guide going stale is the failure. Parsed rather than
  // eyeballed, mirroring test/engine-capability-reads.test.js's Read? guard.
  const GUIDE = path.join(ROOT, 'docs', 'engine-guide.md');

  it('every declared field appears in the guide table, and vice versa', () => {
    const guide = fs.readFileSync(GUIDE, 'utf8');
    const start = guide.indexOf('| `busyMarker`');
    assert.ok(start > 0, 'the wake field table must be findable in the guide');
    const table = guide.slice(start, guide.indexOf('\n\n', start));
    const documented = new Set();
    for (const line of table.split('\n')) {
      const row = /^\|\s*`([^`]+)`\s*\|/.exec(line);
      if (row) documented.add(row[1]);
    }
    assert.deepEqual([...documented].sort(), Object.keys(wake.WAKE_FIELDS).sort(),
      'the guide table and WAKE_FIELDS must cover each other');
  });

  it('the guide names exactly the optional fields', () => {
    const guide = fs.readFileSync(GUIDE, 'utf8');
    const optional = Object.entries(wake.WAKE_FIELDS)
      .filter(([, spec]) => !spec.required).map(([name]) => name).sort();
    assert.ok(optional.length > 0, 'no optional field — this case compared nothing');
    const sentence = /Every field except ([^.]+) is \*\*required\*\*/.exec(guide);
    assert.ok(sentence, 'the guide must still state which fields are required');
    const named = [...sentence[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort();
    assert.deepEqual(named, optional,
      'the guide names a different optional set than WAKE_FIELDS declares');
  });
});
