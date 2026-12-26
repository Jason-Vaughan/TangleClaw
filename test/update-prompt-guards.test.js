'use strict';

/*
 * #730 — the update prompt injected into an AI session must go through the same
 * guarded applier as the dashboard button, never raw git.
 *
 * Two halves:
 *
 *  - Behavioral, over `scripts/apply-update.js`: the CLI reports the applier's
 *    verbatim result and its exit code distinguishes applied from refused. The
 *    applier is stubbed — a test that spawned the real script for coverage would
 *    run `git checkout` against the developer's own tree.
 *
 *    The same half covers #2115: `--help`, `-h` and any argument the script does
 *    not recognize never reach the applier. The script used to read one flag and
 *    ignore the rest, so asking it for help applied the update.
 *
 *  - Source-level, over `public/session.js`: the prompt text is a durable
 *    instruction executed verbatim by an agent, so its contract is the words.
 *    Same pattern as test/update-prompt-path.test.js (#183) and
 *    test/ub-self-update-action.test.js.
 *
 * The regression this locks: `git pull origin main` merged into whatever branch
 * was checked out, and from a healthy install (detached at a release tag, which
 * is what `applyUpdate` leaves behind) it moved HEAD to a non-tag commit that
 * `_headState` then refuses — so one prompt-driven update disabled the button.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');

const { main, configureProcessLogging, parseArgs, runsApplier, USAGE } = require('../scripts/apply-update');
const logger = require('../lib/logger');

/** Collect stdout writes for assertion. */
function capture() {
  const chunks = [];
  return { write: (s) => chunks.push(s), text: () => chunks.join('') };
}

/**
 * An applier that fails the test if it is reached.
 *
 * The cases that use it are about invocations that must change nothing, so a
 * fall-through has to be loud: a stub that returned a refusal would let the
 * script "pass" by printing JSON and exiting 1.
 *
 * @returns {{applyUpdate: function}}
 */
function forbiddenApplier() {
  return {
    applyUpdate: () => { throw new Error('the applier was called for an invocation that must not run it'); }
  };
}

/**
 * An applier that records each call's options and reports success.
 * @returns {{applyUpdate: function, calls: object[]}}
 */
function recordingApplier() {
  const calls = [];
  return { calls, applyUpdate: (opts) => { calls.push(opts); return { ok: true }; } };
}

/**
 * Strip comments so a source sweep sees instructions, not prose about them.
 * @param {string} src - File source
 * @returns {string}
 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/**
 * Every stable refusal code the applier can return, read from its source.
 *
 * Reading them rather than listing them is the point: the prompt tells an agent
 * these are the codes it may have to report, so a code added to the applier and
 * not to the prompt is a contract break the test must fail on, not one a
 * hand-maintained list would quietly track.
 *
 * @returns {string[]}
 */
function applierCodes() {
  const fullSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'update-applier.js'), 'utf8');
  // Scoped to `applyUpdate` and what leads into it — #1710's Layer 2/3
  // (`applyAutomaticRecordsOnlyFastForward`, `evaluateStaleInstallResponse`)
  // is a separate, automatic flow this CLI's agent-facing prompt never runs
  // through, and it reuses some of the same generic code names
  // (`dirty-tree`, `git-error`, `no-git`) for its own unrelated refusals, so
  // scanning past it would assert the prompt names codes this CLI's agent
  // can never actually be handed.
  const cutoff = fullSrc.indexOf('function applyAutomaticRecordsOnlyFastForward');
  assert.ok(cutoff > 0, 'applyAutomaticRecordsOnlyFastForward must still exist to scope the scan before it');
  const src = fullSrc.slice(0, cutoff);
  // Guard paths call _fail('<code>', …); the catch-all builds its result literal
  // directly, as `code: 'git-error'`. Both forms are read — hand-copying either
  // one back in would reintroduce the drift this function exists to stop.
  const codes = [
    ...[...src.matchAll(/_fail\('([a-z-]+)'/g)].map((m) => m[1]),
    ...[...src.matchAll(/\bcode: '([a-z-]+)'/g)].map((m) => m[1])
  ];
  const unique = [...new Set(codes)];
  // Floor asserted on what was actually extracted. An earlier version counted
  // after appending a hand-written code, so the guard passed while `no-tag` was
  // missing — the exact drift it was supposed to catch.
  assert.ok(
    unique.length >= 6,
    `expected at least 6 refusal codes in update-applier.js, extracted ${unique.length} (${unique}) — the regexes have drifted`
  );
  return unique;
}

describe('apply-update CLI (#730)', () => {
  it('exits 0 and prints the applier result when the update applied', () => {
    const out = capture();
    const result = { ok: true, code: null, error: null, fromSha: 'abc1234', toRef: 'v9.9.9', toSha: 'def5678' };
    const code = main({ applyUpdate: () => result }, out);

    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out.text()), result);
  });

  it('exits 1 on a refused guard, preserving the stable code for the caller', () => {
    const out = capture();
    const result = {
      ok: false,
      code: 'dirty-tree',
      error: 'local changes present — commit or stash before updating',
      fromSha: 'abc1234',
      toRef: null,
      toSha: null
    };
    const code = main({ applyUpdate: () => result }, out);

    assert.equal(code, 1);
    const printed = JSON.parse(out.text());
    assert.equal(printed.code, 'dirty-tree');
    assert.equal(printed.error, result.error);
  });

  it('exits 1 on a git failure and keeps fromSha so recovery is one line', () => {
    const out = capture();
    const code = main({
      applyUpdate: () => ({ ok: false, code: 'git-error', error: 'boom', fromSha: 'abc1234', toRef: null, toSha: null })
    }, out);

    assert.equal(code, 1);
    assert.equal(JSON.parse(out.text()).fromSha, 'abc1234');
  });

  it('keeps stdout parseable when the applier logs — the refusal case', () => {
    // The regression this exists for: the applier logs on EVERY terminal path,
    // and the logger's default routing puts anything below ERROR on stdout. A
    // stubbed applier returning a plain object never logs, so the original
    // tests passed while a real invocation emitted a log line ahead of the
    // payload — breaking exactly the refusal case a caller is told to parse.
    const err = capture();
    logger.setConsoleStream(err);
    try {
      const out = capture();
      const log = logger.createLogger('update-applier');
      const code = main({
        applyUpdate: () => {
          log.info('Update apply refused', { code: 'dirty-tree' });
          return { ok: false, code: 'dirty-tree', error: 'local changes present', fromSha: 'abc', toRef: null, toSha: null };
        }
      }, out);

      assert.equal(code, 1);
      // The whole of stdout must parse — not "the last line of it".
      assert.deepEqual(JSON.parse(out.text()).code, 'dirty-tree');
      assert.match(err.text(), /Update apply refused/);
    } finally {
      logger.setConsoleStream(null);
    }
  });

  it('pins console output to stderr and initializes the server-side log', () => {
    const calls = { stream: undefined, dir: undefined, opts: undefined };
    const err = capture();
    const ok = configureProcessLogging({
      loggerLib: {
        setConsoleStream: (s) => { calls.stream = s; },
        initFileLogging: (dir, opts) => { calls.dir = dir; calls.opts = opts; }
      },
      storeLib: { _getBasePath: () => '/base' },
      stderr: err
    });

    assert.equal(ok, true);
    assert.equal(calls.stream, err, 'diagnostics must leave stdout free for the payload');
    assert.equal(calls.dir, path.join('/base', 'logs'));
    // The server holds an open fd on this file; rotating from a short-lived
    // process renames it out from under that fd.
    assert.equal(calls.opts.rotate, false);
  });

  it('still applies the update when the log directory is unwritable', () => {
    const err = capture();
    const ok = configureProcessLogging({
      loggerLib: {
        setConsoleStream: () => {},
        initFileLogging: () => { throw new Error('EACCES'); }
      },
      storeLib: { _getBasePath: () => '/base' },
      stderr: err
    });

    assert.equal(ok, false, 'a logging failure must not abort the update');
    assert.match(err.text(), /file logging unavailable: EACCES/);
  });

  it('actually calls the wiring from the entry point, and does not exit before stdout flushes', () => {
    const src = stripComments(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-update.js'), 'utf8'));
    // Extracting the wiring made it testable but left the call site unasserted:
    // dropping this one line passes every other test in the suite while stdout
    // goes back to carrying a log line ahead of the JSON — the original defect.
    assert.match(src, /configureProcessLogging\(\)/);
    assert.match(src, /process\.exitCode = main\(\)/);
    // process.exit() truncates an async (piped) stdout mid-write — and piped is
    // exactly how a caller parsing this JSON invokes it.
    assert.doesNotMatch(src, /process\.exit\(/);
  });

  it('does not restart the server — staging and restarting stay separate acts', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-update.js'), 'utf8');
    assert.doesNotMatch(src, /launchctl|server\/restart/);
  });

  it('runs the same applier the dashboard button calls — one guarded path', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-update.js'), 'utf8');
    assert.match(src, /require\('\.\.\/lib\/update-applier'\)/);
  });
});

describe('apply-update CLI arguments (#2115)', () => {
  for (const flag of ['--help', '-h']) {
    it(`${flag} prints usage, exits 0 and does not run the update`, () => {
      const out = capture();
      const err = capture();
      const code = main(forbiddenApplier(), out, [flag], err);

      assert.equal(code, 0);
      assert.equal(out.text(), USAGE);
      assert.equal(err.text(), '', 'help is not an error');
    });
  }

  it('usage names both flags and all three exit codes', () => {
    assert.match(USAGE, /node scripts\/apply-update\.js/);
    assert.match(USAGE, /--discard-tc-files/);
    assert.match(USAGE, /--help/);
    assert.match(USAGE, /-h\b/);
    for (const exitCode of ['0', '1', '2']) {
      assert.match(USAGE, new RegExp(`^\\s+${exitCode}\\s`, 'm'), `usage omits exit code ${exitCode}`);
    }
  });

  it('refuses an unknown flag with exit 2, nothing on stdout, and does not run the update', () => {
    const out = capture();
    const err = capture();
    const code = main(forbiddenApplier(), out, ['--bogus'], err);

    assert.equal(code, 2);
    // A caller parsing stdout is promised the applier's result object or
    // nothing; a usage error must not put prose where JSON is expected.
    assert.equal(out.text(), '');
    assert.match(err.text(), /--bogus/);
    assert.match(err.text(), /nothing was run/i);
    assert.ok(err.text().endsWith(USAGE), 'the refusal carries the usage text');
  });

  it('refuses a positional word — `help` without dashes must not run the update', () => {
    const out = capture();
    const err = capture();
    assert.equal(main(forbiddenApplier(), out, ['help'], err), 2);
    assert.equal(out.text(), '');
    assert.match(err.text(), /help/);
  });

  it('refuses a near-miss of the real flag rather than updating without it', () => {
    // The case where ignoring the argument is most costly: the operator asked
    // for a specific variant of the update and would get a different one.
    for (const typo of ['--discard-tc-file', '--discard-tc-files=true', '--DISCARD-TC-FILES', '']) {
      const out = capture();
      const err = capture();
      assert.equal(main(forbiddenApplier(), out, [typo], err), 2, `"${typo}" must be refused`);
      assert.equal(out.text(), '');
    }
  });

  it('refuses when a recognized flag sits beside an unknown one', () => {
    const out = capture();
    const err = capture();
    assert.equal(main(forbiddenApplier(), out, ['--discard-tc-files', '--force'], err), 2);
    assert.match(err.text(), /--force/);
    assert.doesNotMatch(err.text().split('\n')[0], /--discard-tc-files/, 'only the unrecognized argument is named');
  });

  it('names every unknown argument, not only the first', () => {
    const err = capture();
    assert.equal(main(forbiddenApplier(), capture(), ['--one', 'two'], err), 2);
    assert.match(err.text(), /--one/);
    assert.match(err.text(), /two/);
  });

  it('help wins over everything else on the line, and still runs nothing', () => {
    for (const argv of [['--help', '--discard-tc-files'], ['--discard-tc-files', '-h'], ['--bogus', '--help']]) {
      const out = capture();
      const err = capture();
      assert.equal(main(forbiddenApplier(), out, argv, err), 0, `${argv.join(' ')} must show help`);
      assert.equal(out.text(), USAGE);
      assert.equal(err.text(), '');
    }
  });

  it('a bare invocation still runs the update once, without the discard', () => {
    const applier = recordingApplier();
    const out = capture();
    assert.equal(main(applier, out, []), 0);
    assert.deepEqual(applier.calls, [{ discardDirty: false }]);
    assert.deepEqual(JSON.parse(out.text()), { ok: true });
  });

  it('--discard-tc-files still runs the update once, with the discard', () => {
    const applier = recordingApplier();
    assert.equal(main(applier, capture(), ['--discard-tc-files']), 0);
    assert.deepEqual(applier.calls, [{ discardDirty: true }]);
  });

  it('parseArgs sorts every argument into exactly one bucket', () => {
    assert.deepEqual(parseArgs([]), { discardDirty: false, help: false, unknown: [] });
    assert.deepEqual(parseArgs(['--discard-tc-files']), { discardDirty: true, help: false, unknown: [] });
    assert.deepEqual(parseArgs(['-h', 'x', '--y']), { discardDirty: false, help: true, unknown: ['x', '--y'] });
  });

  it('opens the server-side log only for an invocation that runs the update', () => {
    // A request for help must open nothing. `runsApplier` is the one decision
    // both the entry point and `main` read, so they cannot disagree about
    // which invocations are real.
    assert.equal(runsApplier([]), true);
    assert.equal(runsApplier(['--discard-tc-files']), true);
    for (const argv of [['--help'], ['-h'], ['--bogus'], ['help'], ['--discard-tc-files', '--bogus'], ['--help', '--discard-tc-files']]) {
      assert.equal(runsApplier(argv), false, `${argv.join(' ')} must not initialize file logging`);
    }
  });

  it('the entry point consults that decision before it configures logging', () => {
    const src = stripComments(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-update.js'), 'utf8'));
    assert.match(src, /if \(runsApplier\(process\.argv\.slice\(2\)\)\) configureProcessLogging\(\);/);
    // Exactly one call site: an unguarded second call would open the log on the
    // help path while the guarded one still satisfied the match above.
    assert.equal(src.match(/configureProcessLogging\(\)/g).length, 1);
  });
});

describe('injected update prompt (#730)', () => {
  let prompt;

  before(() => {
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
    // These assertions are about the instructions an agent receives, so they
    // read the prompt itself, not the file around it. The JSDoc on
    // `buildUpdatePrompt` names the banned command deliberately (it records why
    // the command is banned), and a whole-file grep cannot tell that explanation
    // apart from an instruction to run it.
    prompt = liftDeclaration(js, 'function buildUpdatePrompt(');
  });

  it('drives the guarded updater instead of raw git', () => {
    assert.match(prompt, /node scripts\/apply-update\.js/);
  });

  it('never tells the agent to pull, and never names a branch to update from', () => {
    // The specific regression: `git pull origin main` shipped unreleased commits
    // and stranded a tag-detached install off the applier.
    assert.doesNotMatch(prompt, /git pull/);
    assert.doesNotMatch(prompt, /git checkout/);
    assert.doesNotMatch(prompt, /origin main/);
  });

  it('forbids working around a refused guard rather than leaving it ambiguous', () => {
    // An agent told only "report the error" will often try to satisfy the guard
    // by stashing or switching branches — which destroys exactly what the guard
    // was protecting.
    assert.match(prompt, /Do NOT use git directly/);
    assert.match(prompt, /Do not try to satisfy the guard/);
    assert.match(prompt, /STOP/);
  });

  it("passes --discard-tc-files through as the applier's discardDirty opt-in", () => {
    // The flagged, deliberate form of the dashboard's confirm dialog (#711
    // chunk 03). The applier only honors it when no real work is dirty, but
    // the WIRE must carry the operator's choice faithfully in both directions.
    let seen = 'unset';
    const out = { write() {} };
    main({ applyUpdate: (opts) => { seen = opts && opts.discardDirty; return { ok: true }; } },
      out, ['--discard-tc-files']);
    assert.equal(seen, true, 'the flag must reach the applier');
    main({ applyUpdate: (opts) => { seen = opts && opts.discardDirty; return { ok: true }; } },
      out, []);
    assert.equal(seen, false, 'no flag, no discard — never a default');
  });

  it('names every applier code the agent could have to report', () => {
    // Derived from the applier's own source, not a hand-copied list — the first
    // version of this test pinned five codes and silently blessed the omission
    // of `no-tag`, so an agent hitting it would hold a code the instructions
    // said did not exist.
    // `update-running` is given by the applier's callers (#4207), so it is not in
    // its source.
    for (const code of [...applierCodes(), 'update-running']) {
      assert.match(prompt, new RegExp(code), `prompt omits the "${code}" refusal code`);
    }
  });

  it('states the restart cost rather than issuing it silently', () => {
    assert.match(prompt, /drops the dashboard/);
  });

  it('names the half-applied window so a failed test run is not reported as "no change"', () => {
    // Between a successful apply and the restart the checkout is on the new
    // release while the server still runs the old code — and version.json on
    // disk already reads the new version, so an agent inferring state from it
    // would report the update as complete.
    assert.match(prompt, /still running the previous version/);
  });

  it('no public script hands an agent a bare git mutation of the install', () => {
    const publicDir = path.join(__dirname, '..', 'public');
    for (const file of fs.readdirSync(publicDir)) {
      if (!file.endsWith('.js')) continue;
      const src = stripComments(fs.readFileSync(path.join(publicDir, file), 'utf8'));
      assert.doesNotMatch(
        src,
        /git (pull|reset|stash)/,
        `${file} instructs a raw git mutation of the checkout`
      );
    }
  });
});
