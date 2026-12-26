'use strict';
/* ── TangleClaw v3 — Wrap pipeline drawer helpers (#139 Chunk 10) ── */
/* Pure rendering + state-derivation helpers for the multi-step wrap   */
/* drawer. session.js owns the event wiring and DOM mutation; this     */
/* file owns the shape-to-view-model translation so the logic stays    */
/* unit-testable via vm sandbox (mirrors api-helper.js pattern).       */

(function (global) {
  /**
   * Human-readable label for each step kind. Kinds not in the table
   * fall back to the raw kind string — surfaces unknown kinds without
   * breaking the render, which matters if the pipeline gains a kind the
   * drawer has not learned yet.
   * @type {Object<string, string>}
   */
  const KIND_LABELS = {
    'preflight': 'Preflight',
    'session-files': 'Uncommitted files',
    'pr-check': 'Check open PRs',
    'pr-merge': 'Apply PR decisions',
    'lint': 'Lint',
    'test': 'Run tests',
    'ai-content': 'AI content',
    'priming-roll': 'Roll priming pointer',
    'version-bump': 'Version bump',
    'rule-proposal': 'Propose rules',
    'commit': 'Commit'
  };

  /**
   * Per-kind "what this step does / why it's here" help text, surfaced as a
   * hover on each step's name in the drawer. Keyed by step KIND (the stable
   * vocabulary), so the three `ai-content` rows share one description.
   * Covers every kind in the wrap pipeline; a drift-guard test keeps it
   * complete as new kinds land.
   * @type {Object<string, string>}
   */
  const KIND_DESCRIPTIONS = {
    'preflight': 'Asks prawduct for its session-end verdict before the wrap writes to any file: in a prawduct-governed project it runs the Stop hook and shows the block text if a gate (Critic review, reflection) is unmet. Advisory by default — the wrap continues; a project can make it blocking in its wrap step settings. Skips in projects without .prawduct/.',
    'session-files': 'Finds uncommitted files this session did not change (already uncommitted when it launched), and files whose contents match a credential pattern — including files this session DID change — and asks whether to include each in the wrap commit or leave it uncommitted. The wrap commits only files changed since the session launched, files the wrap writes, and files you include. A file that matches a secret rule is held out of the commit until you choose, and only the rule name is ever shown, never the matched text. Blocks until every listed file has a choice.',
    'pr-check': 'Checks for open GitHub PRs on this branch and asks you to resolve each one (merge, defer, or ignore). Blocks the wrap until you decide; skips silently when GitHub can\u2019t be reached.',
    'pr-merge': 'Applies the PR decisions you made earlier \u2014 each PR you marked \u201cmerge\u201d gets GitHub auto-merge enabled, so it lands once its checks pass. In a project whose merges belong to a coordinator, nothing is enqueued and the coordinator merges. Runs after the wrap commit. Never blocks.',
    'lint': 'Runs the project’s linter over the working tree.',
    'test': 'Runs the full test suite. A failure here can block the wrap.',
    'version-bump': 'Bumps version.json from the CHANGELOG’s [Unreleased] entries (Added/Changed → minor, Fixed-only → patch, BREAKING → major) and promotes them to a dated release. Whether it cuts follows the project’s release mode and readiness, or your Release choice. Skips when there is nothing to promote or the version is not semver, and stops to ask you when the release decision is yours.',
    'ai-content': 'The AI captures a piece of wrap content — a changelog line, session learnings, or session memory — into the wrap. Skips when there is nothing to capture.',
    'learnings-db-write': 'Persists the session’s captured learnings to the project’s learnings store.',
    'rule-proposal': 'Proposes rules from recurring learnings. Proposals govern nothing until you approve them.',
    'priming-roll': 'Rolls the build-plan chunk pointer forward so the next session resumes at the current chunk. Skips when there is no chunked plan to roll, or when the project works under a coordinator that merges its pull requests; if several in-progress plans exist it asks you to pick one.',
    'features-toc': 'Refreshes FEATURES.md — stubs entries for files touched this session and prunes entries for deleted files.',
    'project-map': 'Refreshes the continuity Map (the feature/component index) from the files touched this session.',
    'index-describe': 'Fills in one-line descriptions for empty index stubs so the index stays readable.',
    'commit': 'Commits the wrap’s changes — and, depending on your setup, opens a wrap PR.',
    'continuity-write': 'Writes the continuity index + a per-session wrap summary with a “Next action.” This is what the next session reads to offer “we left off at X — continue?”.',
    'handoff-stage': 'Records what this wrap handed forward, as its own immutable document. Every wrap attempt gets one, so a session you keep running can record a checkpoint now and a final later without either overwriting the other. The document is frozen when it is written, and it only becomes the current handoff once this wrap actually finishes \u2014 an attempt cut short by a kill is never published. Never blocks the wrap.'
  };

  /**
   * Status pill labels + tone. Tone maps to CSS class suffix
   * (`.wrap-step-status--<tone>`).
   * @type {Object<string, {label: string, tone: string}>}
   */
  const STATUS_META = {
    pending: {
      label: 'Pending',
      tone: 'pending',
      tooltip: 'Step queued but didn’t run because a blocker:true step earlier in the pipeline failed.'
    },
    running: {
      label: 'Running',
      tone: 'running',
      tooltip: 'Step is currently running.'
    },
    done: {
      label: 'Done',
      tone: 'done',
      tooltip: 'Step completed successfully.'
    },
    blocked: {
      label: 'Blocked',
      tone: 'blocked',
      tooltip: 'Step reported a problem. Whether the wrap continued depends on the step’s blocker flag — see the error message in this row.'
    },
    skipped: {
      label: 'Skipped',
      tone: 'skipped',
      tooltip: 'Step ran but had nothing to do (e.g. ai-content with an empty prompt, version-bump with no [Unreleased] entries). Not a failure.'
    },
    // #429 — distinct from `blocked` because the recovery is distinct: a
    // blocked step may be retryable, skippable, or fixable by the session,
    // while this one is waiting on something only a person at the keyboard can
    // do (exit plan mode). Rendering it as `blocked` would offer the operator
    // the wrong affordances for the wrong reason.
    'needs-operator': {
      label: 'Needs you',
      tone: 'needs-operator',
      tooltip: 'Step stopped on something only you can do or decide (e.g. leave plan mode so content steps can edit files, or choose whether this wrap cuts a release). The row says what to do; then Retry.'
    },
    // #1738 — the step has no subject in this project (e.g. prawduct gates on a
    // project that was never onboarded). Neutral, like a skip.
    'not-applicable': {
      label: 'N/A',
      tone: 'not-applicable',
      tooltip: 'Step does not apply to this project, on any engine. Nothing was withheld.'
    },
    // #1738 — the step applies, but this session's engine cannot do it, so its
    // evidence does not exist. Never a pass: the handoff records it as missing.
    'capability-unavailable': {
      label: 'Unavailable',
      tone: 'unavailable',
      tooltip: 'Step applies to this project, but the engine running this session cannot perform it, so it did not run and its evidence was not produced. Not a pass. The row names the engine and what a capable session must do.'
    }
  };

  /**
   * The commit row's phrase for a wrap PR left unarmed because of who merges
   * (#2366), from the close-loop's `autoPr.mergeAuthority`. Null when there is
   * none, so the row falls through to its other outcomes.
   *
   * @param {{authority?: string, integrator?: string, reason?: string}|null|undefined} mergeAuthority
   * @returns {string|null}
   */
  function mergeAuthorityPhrase(mergeAuthority) {
    if (!mergeAuthority || typeof mergeAuthority !== 'object') return null;
    const integrator = typeof mergeAuthority.integrator === 'string' ? mergeAuthority.integrator.trim() : '';
    if (mergeAuthority.authority === 'self') return null;
    // The detail line is cut to one line on screen, so who merges comes first.
    if (mergeAuthority.authority === 'integrator') {
      return `${integrator || 'its coordinator'} merges this wrap PR; auto-merge not armed`;
    }
    const reason = typeof mergeAuthority.reason === 'string' && mergeAuthority.reason.trim()
      ? mergeAuthority.reason.trim()
      : 'no reason was given';
    return `who merges this wrap PR is unknown: ${reason}`;
  }

  /**
   * What goes under the row's "How to fix this", or null for nothing.
   *
   * A step's own `output.remediation` (#223) is the default. The commit step
   * has two more cases, because its auto-PR close-loop writes its fix under
   * `output.autoPr.remediation`, which the row does not otherwise read:
   * - A PR left unarmed because another project merges it, or because who
   *   merges could not be read, needs no fixing; the row's detail line says
   *   who merges, so nothing is shown here even though the step repeats the
   *   sentence as its own remediation.
   * - Every other close-loop remediation (a hold refusal, a failed push or PR
   *   create, the methodology withhold) is something to do, and is shown when
   *   the step gave none of its own.
   *
   * @param {string} kind - The step kind
   * @param {object|null} output - The step's output object
   * @returns {string|null}
   */
  function stepRemediation(kind, output) {
    if (!output) return null;
    const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
    const ap = kind === 'commit' && output.autoPr && typeof output.autoPr === 'object' ? output.autoPr : null;
    if (ap && ap.mergeAuthority) return null;
    return text(output.remediation) || (ap ? text(ap.remediation) : null);
  }

  /**
   * Translate one `pipelineResult.results[i]` entry plus optional
   * pipeline-wide context into a view-model the renderer consumes.
   *
   * @param {object} stepResult - Entry from `pipelineResult.results[]`.
   *   Required shape: `{stepId, kind, status, output, blockers}`.
   * @param {object} [ctx]
   * @param {string|null} [ctx.blockedAt] - `pipelineResult.blockedAt`. If
   *   it matches `stepResult.stepId`, the row is flagged as the active
   *   blocker (drives decision-widget rendering).
   * @returns {{
   *   id: string,
   *   kind: string,
   *   kindLabel: string,
   *   status: string,
   *   statusLabel: string,
   *   statusTone: string,
   *   statusTooltip: string,
   *   blockers: string[],
   *   detail: string|null,
   *   remediation: string|null,
   *   isBlocker: boolean,
   *   agentResolvable: boolean,
   *   warning: boolean,
   *   reused: boolean
   * }}
   */
  function buildStepRow(stepResult, ctx) {
    const blockedAt = ctx && ctx.blockedAt ? ctx.blockedAt : null;
    const status = stepResult.status || 'pending';
    const meta = STATUS_META[status] || { label: status, tone: 'pending', tooltip: '' };
    const blockers = Array.isArray(stepResult.blockers) ? stepResult.blockers : [];
    const output = stepResult.output && typeof stepResult.output === 'object' ? stepResult.output : null;
    // `output.warning` is the kind-agnostic "ok, but you should look at
    // this" channel in the step contract — checked as a field so any
    // handler can adopt it without a drawer edit.
    const warning = Boolean(output && output.warning === true);
    // Optional `output.remediation` — a handler-supplied "how to fix this"
    // string for a blocked step (#223). Absent/blank falls through to the
    // existing raw-blocker rendering (back-compat with handlers that don't
    // emit it yet).
    const remediation = stepRemediation(stepResult.kind, output);
    const reuse = reuseMeta(stepResult, status, output);
    return {
      id: stepResult.stepId,
      kind: stepResult.kind,
      kindLabel: KIND_LABELS[stepResult.kind] || stepResult.kind,
      kindTooltip: KIND_DESCRIPTIONS[stepResult.kind] || '',
      status,
      statusLabel: reuse ? reuse.label : meta.label,
      statusTone: reuse ? 'reused' : meta.tone,
      statusTooltip: reuse ? reuse.tooltip : (meta.tooltip || ''),
      blockers,
      detail: deriveDetail(stepResult) || (reuse ? reuse.detail : null),
      remediation,
      isBlocker: blockedAt !== null && stepResult.stepId === blockedAt,
      // #702 — is THIS block one the owning session can resolve by writing
      // content (a changelog/learnings/memory entry)? Only the `ai-content`
      // kind authors content; a block on a structural step (a failed test, a
      // merge conflict, a PortHub clash) is NOT something a retry-prompt to the
      // session can fix, so the "Ask the session to fix this" affordance stays
      // scoped to ai-content blocks. Requires `isBlocker` so it never shows on a
      // historical/non-active row.
      // #429 — and NOT when the block is `needs-operator`: that status exists
      // precisely because the session cannot act (a read-only pane discards
      // the fix prompt exactly as it discarded the wrap prompt), so offering
      // "Ask the session to fix this" would promise a recovery that cannot
      // happen and send the operator round the same five-minute loop.
      // #1229 — a halting `preflight` is resolvable the same way: the session's
      // own agent runs what prawduct's block text asks for. TangleClaw only sends
      // the prompt, so the button is not an agent invocation of its own.
      agentResolvable: blockedAt !== null && stepResult.stepId === blockedAt
        && (stepResult.kind === 'ai-content' || stepResult.kind === 'preflight') && status !== 'needs-operator',
      warning,
      // #1515 — a content step a Retry reuses from the halted attempt rather
      // than asking again. The session paints the row distinctly.
      reused: Boolean(reuse),
      // #1858 — what the wrap committed, kept local and withheld, by path.
      manifest: rowManifest(stepResult),
      // #2156 — per-file Keep-local controls for done session-files rows.
      keepLocalControls: keepLocalControlsFor(stepResult)
    };
  }

  /**
   * The owned files that may be individually kept local on a settled
   * `session-files` row (#2156). Returns the `manifest.commit` list when the row
   * is a done session-files step with at least one committable path, else `null`.
   *
   * @param {object} stepResult - A pipeline step result.
   * @returns {string[]|null}
   */
  function keepLocalControlsFor(stepResult) {
    if (!stepResult || stepResult.kind !== 'session-files') return null;
    if (stepResult.status !== 'done' && stepResult.status !== 'needs-operator') return null;
    const manifest = stepResult.output && stepResult.output.manifest;
    const commit = Array.isArray(manifest && manifest.commit)
      ? manifest.commit.filter((p) => typeof p === 'string' && p)
      : [];
    return commit.length > 0 ? commit : null;
  }

  /**
   * #1515 — the badge for a content step a Retry reuses from the halted attempt,
   * or null for every other row.
   *
   * Two sources, one per moment of the run: a pending row the new run announced
   * with `reused: true` in its `run-start` shape (the server's own "will reuse"
   * decision, so the drawer never guesses it from the previous report), and a
   * settled row whose output carries the runner's `resumed` flag. Without them a
   * Retry repainted every step as pending and read as the whole wrap restarting.
   * A running row keeps its Running badge — the reuse is instant, and a badge
   * that claimed the step had already settled would be ahead of the server.
   *
   * @param {object} stepResult - The step row (`reused` is set by the live fold)
   * @param {string} status - The row's resolved status
   * @param {object|null} output - The row's output, when an object
   * @returns {{label: string, tooltip: string, detail: string|null}|null}
   */
  function reuseMeta(stepResult, status, output) {
    if (status === 'done' && output && output.resumed === true) {
      return {
        label: 'Reused',
        tooltip: 'Reused from the halted attempt: this Retry kept the content captured before the wrap stopped and did not ask the AI again.',
        detail: 'reused from the halted attempt, not re-asked'
      };
    }
    if (status === 'pending' && stepResult.reused === true) {
      return {
        label: 'Will reuse',
        tooltip: 'This Retry will reuse the content captured by the halted attempt instead of asking the AI again.',
        detail: 'reused from the halted attempt, not re-asked'
      };
    }
    return null;
  }

  /**
   * #702 — compose the single-line prompt the "Ask the session to fix this"
   * button injects into the owning Claude session. Built from the blocked
   * step's own remediation so the session gets the exact fix instructions the
   * drawer shows the operator, plus a genuine-fix guard so the session writes a
   * real entry rather than a placeholder to make the gate pass (Tests Are
   * Contracts — the injected fix must not weaken the gate it satisfies).
   *
   * The result is deliberately ONE line: `injectCommand` sends it via tmux
   * send-keys, where an embedded newline is an Enter that would submit the
   * prompt half-typed — so every newline in the remediation is flattened to a
   * space. Capped to stay well under injectCommand's 4096-char limit.
   *
   * @param {{id: string, kind?: string, kindLabel: string, remediation: string|null, blockers?: string[]}} stepRow
   *   A row view-model from `buildStepRow` (expected `agentResolvable`).
   * @returns {string} A single-line prompt (no newlines), length-capped.
   */
  function composeHandbackPrompt(stepRow) {
    const flatten = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    const step = flatten(stepRow && (stepRow.kindLabel || stepRow.id) ? (stepRow.kindLabel || stepRow.id) : 'a wrap step');
    const stepId = flatten(stepRow && stepRow.id ? stepRow.id : '');
    const fix = flatten(stepRow && stepRow.remediation ? stepRow.remediation : '');
    const isPreflight = stepRow && stepRow.kind === 'preflight';
    const blockText = isPreflight ? flatten(Array.isArray(stepRow.blockers) ? stepRow.blockers.join(' ') : '') : '';
    const parts = [
      `Your session wrap is blocked at the ${step}${stepId && stepId !== step ? ` (${stepId})` : ''} step.`,
      blockText ? `prawduct says: ${blockText}` : '',
      fix ? `How to fix it: ${fix}` : '',
      isPreflight
        ? 'Please satisfy the gate properly — do what the block asks for (a review, a reflection); never waive it (.prawduct/.gates-waived) just to pass.'
        : 'Please resolve it properly — write a genuine entry, never a placeholder just to pass the gate; if the work truly warrants no entry, that is a decision to note, not to fake.',
      'Then stop — do NOT trigger the wrap yourself; the operator will hit Retry.'
    ].filter(Boolean);
    const prompt = parts.join(' ');
    // Hard cap below injectCommand's 4096 limit, leaving headroom.
    return prompt.length > 3800 ? `${prompt.slice(0, 3797)}...` : prompt;
  }

  /**
   * Short per-step detail string for the row's secondary line. Pulled
   * from `output` shape based on kind. Returns `null` if nothing useful
   * to surface — caller hides the secondary line.
   *
   * @param {object} stepResult - `{kind, status, output}` entry.
   * @returns {string|null}
   */
  function deriveDetail(stepResult) {
    // #1685 — delivery detail, but ONLY where it explains a failure.
    //
    // A step that BLOCKED needs it: "the prompt never reached the engine" and
    // "the model took too long" look identical otherwise, and that confusion is
    // the whole bug. A step that COMPLETED does not — its own detail (fields
    // captured, files written) is what the operator wants, and the delivery
    // value would only pre-empt it.
    //
    // `unknown` in particular must stay quiet on a healthy row: engines that
    // declare no wake vocabulary (aider, openclaw) answer `unknown` on EVERY
    // send, so surfacing it unconditionally would label every one of their
    // completed steps "delivery unconfirmed" — contradicting the row's own
    // status badge, and contradicting ADR 0002's promise that those engines
    // keep wrapping exactly as before.
    //
    // `undefined` means the step never measured delivery and is left alone:
    // absent is not a measured `unknown`.
    if (stepResult.status === 'blocked') {
      if (stepResult.deliveryOutcome === 'not-accepted') {
        return stepResult.deliveryReason
          ? `prompt never reached the engine — ${stepResult.deliveryReason}`
          : 'prompt never reached the engine — not a slow model';
      }
      if (stepResult.deliveryOutcome === 'unknown') {
        // The REASON, not a stand-in for it. `unknown` covers an engine that
        // declares no wake vocabulary (the pane was never read at all), a pane
        // at rest with an empty composer, an unreadable pane, and a cursor that
        // never read — four different situations, and a single sentence asserts
        // one cause for all four.
        return stepResult.deliveryReason
          ? `delivery unconfirmed — ${stepResult.deliveryReason}`
          : 'delivery unconfirmed';
      }
    }
    const output = stepResult.output && typeof stepResult.output === 'object' ? stepResult.output : null;
    // Canonical skip signal is the step status (#204). Handle it once, above
    // the switch, so every kind's skip renders uniformly from the handler's
    // own `detail`/`reason` — no handler has to redundantly set
    // `output.skipped`, which only `version-bump` ever did and which left the
    // per-case `if (output.skipped)` branches dead for the others.
    if (stepResult.status === 'skipped') {
      return (output && (output.detail || output.reason)) || 'Skipped';
    }
    // #1738 — both carry their reason (the engine, and what it could not do).
    if (stepResult.status === 'not-applicable' || stepResult.status === 'capability-unavailable') {
      return (output && output.reason) || (stepResult.status === 'not-applicable' ? 'Does not apply' : 'Not available on this engine');
    }
    if (!output) return null;
    switch (stepResult.kind) {
      case 'session-files':
        // #1406 / #1469 — the handler composes the line (what is the session's,
        // what was included or left, and which worktree is being wrapped). A
        // blocked row needs none: its blocker and the per-file choices say it.
        return stepResult.status === 'done' ? (output.detail || null) : null;
      case 'preflight':
        // #854 — a clear probe names itself; an advisory block says the wrap
        // went on, so the blocked badge on a completed wrap is not read as
        // the wrap having stopped. A halting block needs no line: the row IS
        // the blocker and the banner says so.
        if (output.exitCode === 0) return output.detail || 'prawduct gates clear';
        if (output.advisory === true) return 'advisory — the wrap continued';
        return null;
      case 'pr-check': {
        const counts = output.counts || {};
        const parts = [];
        if (counts.sessionScoped) parts.push(`${counts.sessionScoped} session PR${counts.sessionScoped === 1 ? '' : 's'}`);
        if (counts.otherOpen) parts.push(`${counts.otherOpen} other open`);
        return parts.length ? parts.join(', ') : 'No open PRs';
      }
      case 'pr-merge': {
        // This step never blocks, so `blockers` is always empty and the row's
        // detail line is the only place a failed enqueue can surface at all.
        const failures = Array.isArray(output.failures) ? output.failures : [];
        const ok = output.enqueued || 0;
        if (failures.length) {
          const failed = failures.length === 1
            ? failures[0]
            : `${failures.length} PRs could not be enqueued`;
          // A partial failure must not read as a total one — the operator has
          // to know which PRs did land before deciding what to do by hand.
          return ok ? `${ok} enqueued; ${failed}` : failed;
        }
        if (ok) return `Auto-merge enqueued for ${ok} PR${ok === 1 ? '' : 's'}`;
        return null;
      }
      case 'test':
        if (typeof output.exitCode === 'number') return `exit ${output.exitCode}`;
        return null;
      case 'lint':
        if (typeof output.exitCode === 'number') return `exit ${output.exitCode}`;
        return null;
      case 'priming-roll': {
        // The handler reports its pointer under `output.pointer` ({current: {id}}).
        // Read only that shape: the flat `current`/`allDone` form was never emitted
        // by any handler, and the fixture that carried it is what hid this row
        // showing nothing for as long as it did (#1516).
        const pointer = output.pointer && typeof output.pointer === 'object' ? output.pointer : {};
        const current = pointer.current && typeof pointer.current === 'object' ? pointer.current.id : pointer.current;
        let line = null;
        if (pointer.allDone) line = 'All chunks done';
        else if (current) line = `→ chunk ${current}`;
        // #1516 — a plan dropped as shipped, or a stale activePlan, is named on
        // the row: the step picked around it, and only the operator archives.
        const note = typeof output.note === 'string' && output.note ? output.note : null;
        if (note) return line ? `${line} · ${note}` : note;
        return line;
      }
      case 'commit': {
        if (!output.commitSha) return null;
        const sha = output.commitSha.slice(0, 12) + secretScanPhrase(output.secretScan);
        // #1502 — on a release cut, whether releasePrepareCommand ran. A skip is
        // shown rather than hidden: the release PR then lacks whatever the command adds.
        const rp = output.releasePrepare;
        let release = '';
        if (rp && rp.status === 'done') {
          release = Array.isArray(rp.paths) && rp.paths.length
            ? ` · release files updated: ${rp.paths.join(', ')}`
            : ' · releasePrepareCommand changed nothing';
        } else if (rp && rp.status === 'skipped') {
          release = ` · releasePrepareCommand not run: ${rp.reason || 'no reason given'}`;
        }
        // #467 — auto-PR close-loop outcome for auto-branched commits.
        // #1738 — Prawduct files held back on an engine that cannot run Prawduct.
        const heldBack = Array.isArray(output.methodologyWithheld) && output.methodologyWithheld.length
          ? ` · ${output.methodologyWithheld.length} Prawduct file${output.methodologyWithheld.length === 1 ? '' : 's'} not committed`
          : '';
        release += heldBack;
        const ap = output.autoPr;
        if (!ap) return sha + release;
        if (ap.autoMergeArmed) return `${sha} · wrap PR auto-merge armed` + release;
        // #2366 — left unarmed because the merge is not this project's to make:
        // said as who merges, so the row does not read as a failure to arm.
        const merger = mergeAuthorityPhrase(ap.mergeAuthority);
        if (merger) return `${sha} · ${merger}` + release;
        // A deliberate withhold, not a failure to arm: said as the reason.
        if (ap.prUrl && ap.autoMergeWithheld) return `${sha} · wrap PR opened, auto-merge withheld: this engine cannot run the methodology` + release;
        if (ap.prUrl) return `${sha} · wrap PR opened (auto-merge NOT armed)` + release;
        if (ap.error) return `${sha} · wrap PR failed — branch dangling` + release;
        // #867 — a pushed branch with no PR is stranded, not skipped. It used
        // to fall through to the neutral `skipped` line below and read exactly
        // like the deliberate `wrapAutoPrEnabled:false` opt-out, so the one
        // surface the operator is actually watching — in the one moment the
        // branch can still be rescued — called the failure benign. Mirrors
        // `_isStranded` in `lib/wrap-steps/commit.js`; a test pins them equal.
        if (isStrandedWrap(ap)) {
          return `${sha} · wrap PR NOT opened — branch left on origin: ${ap.skippedReason || 'no PR was created'}` + release;
        }
        if (ap.skippedReason) return `${sha} · wrap PR skipped: ${ap.skippedReason}` + release;
        return sha + release;
      }
      case 'ai-content': {
        // `parsedFields` is an object whose keys are captureFields the
        // step extracted. Surface field count when present so the user
        // sees "captured 3 fields" rather than a blank row.
        //
        // #1404 — a Retry can reuse a capture from the run it follows instead
        // of re-asking the AI. That content lands in the commit, so the row
        // says so: an operator reading "captured" would assume it was just
        // written.
        const reused = output.resumed === true ? ' · reused from the halted attempt, not re-asked' : '';
        // #1450 — a step the AI never marked finished ended on a quiet terminal,
        // which can be wrong about a model still thinking; the row says so.
        const quiet = typeof output.completionNote === 'string' && output.completionNote ? ` · ${output.completionNote}` : '';
        const pf = output.parsedFields;
        if (pf && typeof pf === 'object') {
          const keys = Object.keys(pf);
          if (keys.length > 0) return `captured ${keys.length} field${keys.length === 1 ? '' : 's'}${reused}${quiet}`;
        }
        if (typeof output.capturedText === 'string' && output.capturedText.trim().length > 0) {
          return `captured${reused}${quiet}`;
        }
        return quiet ? quiet.slice(3) : null;
      }
      case 'version-bump':
        // version-bump emits `{from, to, bumpLevel, detail}` on done. Skips
        // are handled by the status check above (#204).
        if (output.from && output.to) {
          const rec = output.recommendation && output.recommendation.state === 'given' ? ` · AI recommended ${output.recommendation.value}` : '';
          return `${output.from} → ${output.to}${output.decidedBy === 'operator' ? ' (your call)' : ''}${rec}`;
        }
        if (output.to) return String(output.to);
        // #1492 — a release question halts the wrap with nothing cut yet. The
        // row names what is at stake; the choice renders below the steps.
        if (stepResult.status === 'needs-operator' && output.wouldBump && output.wouldBump.to) {
          const split = output.disagreement === true ? ' · the release checks and the AI disagree' : '';
          return `release decision needed: would cut ${output.wouldBump.from} → ${output.wouldBump.to}${split}`;
        }
        return null;
      case 'rule-proposal': {
        // Without a case here the default drops this to null, and a wrap that
        // proposed rules would look identical to one that proposed none — the
        // silent-loop problem #569 was filed about.
        const n = output.count;
        if (typeof n !== 'number' || n <= 0) return null;
        let text = `${n} rule${n === 1 ? '' : 's'} proposed`;
        // #2029: name them by DB id so the operator can tell which ones to
        // look at; `tcRuleLabel` is api-helper.js's, loaded first on the page.
        const ids = Array.isArray(output.proposed)
          ? output.proposed.map((p) => p && p.ruleId).filter((id) => Number.isInteger(id) && id > 0)
          : [];
        if (ids.length > 0) text += ` (${ids.map((id) => global.tcRuleLabel(id)).join(', ')})`;
        text += ' — awaiting your review';
        // The provisional backlog rides along so the loop's queue is visible
        // even in sessions that DID propose — "2 proposed, 3 more building
        // recurrence" is the loop's whole state in one line (#569 proposal 3).
        const prov = output.backlog && typeof output.backlog.provisional === 'number'
          ? output.backlog.provisional
          : 0;
        if (prov > 0) {
          text += ` · ${prov} provisional learning${prov === 1 ? '' : 's'} building recurrence`;
        }
        return text;
      }
      default:
        return null;
    }
  }

  /**
   * Top-of-drawer status banner derivation. Single source of truth for
   * "did this wrap succeed, block, or partially succeed with warnings."
   *
   * @param {object} pipelineResult - Runner return.
   * @param {{sessionOutcome?: ('ended'|'kept'|null)}} [runContext] - What the run
   *   did to the session (the run result's `sessionOutcome`, #1558). Worded only
   *   on the no-commit banners, where nothing else says the wrap did anything.
   *   Its `handoffPublication` (#1675) turns a finished wrap whose handoff did not
   *   publish into a warning.
   * @returns {{label: string, tone: 'success'|'blocked'|'needs-operator'|'warning'|'error', detail: string|null}}
   */
  function summarizePipelineStatus(pipelineResult, runContext) {
    return withHandoffPublication(pipelineBanner(pipelineResult, runContext), pipelineResult, runContext);
  }

  /** Why an attempt was abandoned, in the operator's words. The codes are the ones `lib/sessions.js#_finalizeHandoff` records; an unknown one shows as the raw code. */
  const ABANDON_WORDS = {
    'pipeline-failed': 'the wrap did not finish',
    'lifecycle-incomplete': 'the session ended before the wrap could record it',
    'eligibility-not-bound': 'the handoff could not be bound to this wrap',
    'checkpoint-not-bound': 'the checkpoint could not be bound to this wrap'
  };

  /**
   * The sentence for a finished wrap whose handoff did not become current, or
   * null when it did (or the run carries no account of it).
   * @param {{state?: string, reason?: (string|null)}|null|undefined} pub - The run's `handoffPublication`
   * @returns {string|null}
   */
  function handoffPublicationNote(pub) {
    if (!pub || typeof pub !== 'object' || pub.state === 'published') return null;
    let why;
    if (pub.state === 'abandoned') {
      why = ABANDON_WORDS[pub.reason] ? `${ABANDON_WORDS[pub.reason]} (${pub.reason})` : (pub.reason || 'it was abandoned');
    } else {
      why = pub.reason || 'no reason was recorded';
    }
    return `Its handoff was NOT published: ${why}. The next launch will not resume from this wrap.`;
  }

  /**
   * #1675 — compose the handoff's fate with the pipeline's banner.
   *
   * Only a FINISHED wrap is judged: a blocked, failed or cancelled run already
   * says it did not complete, and it publishes nothing by design. A wrap PR
   * that failed or was stranded keeps its banner, because it says the work may
   * not reach the remote, which is worse; the handoff rides in its detail. Any
   * other finished wrap — success, release pending, withheld authority — is
   * relabelled, since each of those reads as done while the next session would
   * start from an older handoff. The `pr` and `warnings` fields are kept, so the
   * release probe still runs and composes onto this warning.
   * @param {object} base - From `pipelineBanner`
   * @param {object} pipelineResult - Runner return
   * @param {{handoffPublication?: object}} [runContext] - From the run result
   * @returns {object}
   */
  function withHandoffPublication(base, pipelineResult, runContext) {
    const pub = runContext && typeof runContext === 'object' ? runContext.handoffPublication : null;
    const note = handoffPublicationNote(pub);
    if (!note || !pipelineResult || typeof pipelineResult !== 'object') return base;
    if (pipelineResult.error || pipelineResult.blockedAt || pipelineResult.cancelledAt) return base;
    // `handoffNote` rides as a field as well as in the detail, for the same
    // reason `warnings` does: `composeReleaseBanner` replaces the detail when a
    // release comes back BLOCKED, and the handoff fact must survive that.
    const prProblem = base.pr && (base.pr.error || base.pr.stranded);
    if (prProblem) {
      return { ...base, tone: 'warning', detail: [base.detail, note].filter(Boolean).join(' · '), handoffNote: note };
    }
    const was = base.detail ? `${base.label}: ${base.detail}` : base.label;
    return { ...base, label: 'Wrap finished — handoff NOT published', tone: 'warning', detail: `${note} · ${was}`, handoffNote: note };
  }

  /**
   * The pipeline's own banner, before the handoff is considered.
   * @param {object} pipelineResult - Runner return.
   * @param {{sessionOutcome?: ('ended'|'kept'|null)}} [runContext] - From the run result.
   * @returns {{label: string, tone: string, detail: (string|null)}}
   */
  function pipelineBanner(pipelineResult, runContext) {
    if (!pipelineResult || typeof pipelineResult !== 'object') {
      return { label: 'Wrap result unavailable', tone: 'error', detail: null };
    }
    if (pipelineResult.error && !pipelineResult.blockedAt) {
      return { label: 'Wrap failed', tone: 'error', detail: pipelineResult.error };
    }
    // #1707 — an operator's cancel. Not a block: nothing failed, so nothing is
    // offered to Retry or Skip. What stopping guaranteed, and what it did not
    // undo, are both said, because a clean-looking stop invites the reading that
    // the steps which ran left nothing behind.
    if (pipelineResult.cancelledAt) {
      const ran = (pipelineResult.results || [])
        .filter((r) => r.status !== 'pending')
        .map((r) => r.stepId);
      return {
        label: `Wrap cancelled before "${pipelineResult.cancelledAt}"`,
        tone: 'warning',
        detail: 'Nothing was committed, branched, pushed or opened as a PR, and the session is still running. '
          + (ran.length > 0
            ? `These steps had already run and are not undone, so uncommitted edits or local state they wrote may remain: ${ran.join(', ')}.`
            : 'No step had run.')
      };
    }
    if (pipelineResult.blockedAt) {
      const blocked = (pipelineResult.results || []).find((r) => r.stepId === pipelineResult.blockedAt);
      const reason = blocked && blocked.blockers && blocked.blockers[0] ? blocked.blockers[0] : 'See blocked step below';
      // #429 — the banner is the first thing read, and the copied report's
      // first line. Keying it on `blockedAt` alone made a `needs-operator`
      // halt announce itself as "Blocked at …" in red: the exact framing the
      // status was added to replace, on the one surface that sets the
      // operator's expectation before they read a row. The halting step's own
      // status decides the words.
      if (blocked && blocked.status === 'needs-operator') {
        return { label: `Waiting on you at "${pipelineResult.blockedAt}"`, tone: 'needs-operator', detail: reason };
      }
      return { label: `Blocked at "${pipelineResult.blockedAt}"`, tone: 'blocked', detail: reason };
    }
    // ok:true path. Non-blocking warnings (`output.warning`) are reported only
    // where they do not displace a RELEASE-STATE banner. This check used to run
    // first, so one advisory step — `preflight` is advisory by default and warns
    // on any unmet governance gate (#854) — hid "release NOT armed" (#638),
    // "branch left on origin, no PR" (#867) and "release pending PR merge"
    // behind "completed with warnings". Those say the work did not ship; a
    // warning says it shipped with something to read. The more consequential
    // fact wins the banner, and the warning still shows on its own step row.
    const warningSteps = (pipelineResult.results || []).filter((r) => r.output && r.output.warning === true);
    const warningDetail = () => `Warnings on: ${warningSteps.map((s) => s.stepId).join(', ')}`;
    /**
     * Append the warning note to a release-state detail line, COMPOSING the two
     * facts instead of choosing between them. Ordering these wrongly is a
     * two-sided defect and both sides have been live: with the warning check
     * first it hid "release NOT armed"; with it merely moved below, a governed
     * project whose gate is unmet and whose PR merged read as plain success,
     * with no trace of the gate anywhere. Release state leads because it says
     * whether the work shipped; the warning rides along because it is the only
     * place an advisory `preflight` block reaches the banner at all.
     * @param {string|null} detail - The release-state detail.
     * @returns {string|null} The detail, with the warnings noted.
     */
    const withWarnings = (detail) => {
      if (warningSteps.length === 0) return detail;
      return detail ? `${detail} · ${warningDetail()}` : warningDetail();
    };
    /** Warning step ids, carried as a FIELD so a later composer can re-append
     * them. In the detail string alone they are unrecoverable the moment that
     * string is dropped — which is exactly what `composeReleaseBanner` does to
     * a `provisional` base once the release probe answers. */
    const warnIds = warningSteps.map((st) => st.stepId);
    // #1738 — a run whose engine could not run the project's methodology is a
    // checkpoint: nothing will merge or release until a capable session does it.
    // That outranks the "release pending" banners below, which would say the work
    // is on its way to shipping. It does NOT outrank a failed or stranded wrap
    // PR: those say the commit may not even reach the remote, which is worse, so
    // they keep their banner and carry the withheld authority in the detail.
    const authority = pipelineResult.methodologyAuthority;
    if (authority && authority.state === 'withheld') {
      const pr = wrapPrInfo(pipelineResult);
      if (pr && pr.error) {
        return { label: 'Wrap committed — release NOT armed', tone: 'warning', detail: withWarnings(`${pr.error} · ${authority.reason}`), pr, warnings: warnIds };
      }
      if (pr && pr.stranded) {
        return {
          label: 'Wrap committed — branch left on origin, no PR',
          tone: 'warning',
          detail: withWarnings(`${pr.skippedReason || 'the wrap branch was pushed but no PR was opened'} · ${authority.reason}`),
          pr,
          warnings: warnIds
        };
      }
      const sessionNote = pipelineResult.commitSha ? null : sessionOutcomePhrase(runContext);
      return {
        label: 'Wrap checkpointed — merge and release withheld',
        tone: 'warning',
        detail: withWarnings([authority.reason, sessionNote].filter(Boolean).join(' · ')),
        pr,
        warnings: warnIds
      };
    }
    if (pipelineResult.commitSha) {
      // #638 — a committed wrap is NOT a shipped release. When the commit step
      // auto-branched and opened a PR, the version bump / CHANGELOG promotion
      // only reach the base branch once GitHub merges that PR. Reporting an
      // armed-but-unmerged PR as plain "success" is the defect (#636: a red
      // required check left the PR blocked and every step still read success).
      const pr = wrapPrInfo(pipelineResult);
      if (pr && pr.error) {
        // The close-loop failed (push/PR-create/auto-merge-arm) — committed but
        // the branch may dangle and nothing is armed to land it.
        return { label: 'Wrap committed — release NOT armed', tone: 'warning', detail: withWarnings(pr.error), pr, warnings: warnIds };
      }
      if (pr && pr.stranded) {
        // #867 — pushed, but no PR exists and none is armed. Without this the
        // shape fell through to the plain-success return below, which also
        // discards `pr`: the banner said "Wrap committed" in success tone for a
        // branch nothing will ever land. It is the same class as the `pr.error`
        // case above — committed, with nothing to merge it — so it reads the
        // same way, and only the operator can rescue it.
        return {
          label: 'Wrap committed — branch left on origin, no PR',
          tone: 'warning',
          detail: withWarnings(pr.skippedReason || 'the wrap branch was pushed but no PR was opened'),
          pr,
          warnings: warnIds
        };
      }
      if (pr && (pr.armed || pr.prUrl)) {
        // Honest provisional state; the drawer resolves merged/pending/blocked
        // via GET /wrap/pr-status after the pipeline returns.
        return {
          label: 'Wrap committed — release pending PR merge',
          tone: 'provisional',
          detail: withWarnings(`${pipelineResult.commitSha.slice(0, 12)} · not yet on the base branch`),
          pr,
          warnings: warnIds
        };
      }
      // Nothing about the release needs saying — so a warning, if there is one,
      // is the most important thing left.
      if (warningSteps.length > 0) {
        // Wording unchanged — `test/wrap-drawer.test.js` pins it as an
        // operator-facing contract, and R-8 was about the warning being
        // DISCARDED on the PR paths, not about this label.
        return { label: 'Wrap completed with warnings', tone: 'warning', detail: warningDetail(), pr: null };
      }
      return { label: 'Wrap committed', tone: 'success', detail: pipelineResult.commitSha.slice(0, 12), pr: null };
    }
    const sessionPhrase = sessionOutcomePhrase(runContext);
    if (warningSteps.length > 0) {
      const detail = sessionPhrase ? `${warningDetail()} · ${sessionPhrase}` : warningDetail();
      return { label: 'Wrap completed with warnings', tone: 'warning', detail, pr: wrapPrInfo(pipelineResult) };
    }
    // #1558 — a finished wrap with nothing to commit is the normal shape when
    // the session's work merged by PR first, so the banner says what the wrap
    // did rather than reading like a no-op. It can't tell merged work from a
    // session that did nothing, so it names both.
    const nothingNew = 'Your work was already committed or merged, or there was nothing to add.';
    return {
      label: 'Wrapped — nothing new to commit',
      tone: 'success',
      detail: sessionPhrase ? `${nothingNew} ${sessionPhrase}` : nothingNew,
      pr: null
    };
  }

  /**
   * The sentence that says what a finished wrap did to the session (#1558).
   * Nothing for an unknown outcome: the run did not finish, or the session was
   * ended some other way, and the page's own ended bar already says so.
   *
   * @param {{sessionOutcome?: *}} [runContext] - From the run result.
   * @returns {string|null}
   */
  function sessionOutcomePhrase(runContext) {
    const outcome = runContext && typeof runContext === 'object' ? runContext.sessionOutcome : null;
    if (outcome === 'ended') return 'The session has ended.';
    if (outcome === 'kept') return 'The session is still running, as you asked.';
    return null;
  }

  /**
   * Is this close-loop result a *stranded* wrap — a branch pushed to the remote
   * that no PR will ever land?
   *
   * Mirror of `_isStranded` in `lib/wrap-steps/commit.js`, which is the server's
   * definition; `test/wrap-drawer.test.js` pins the two to the same verdict, so
   * a change to one that is not made to the other fails rather than silently
   * letting the drawer and the log disagree about the same wrap.
   *
   * @param {{pushed:boolean, prUrl:string|null, autoMergeArmed:boolean}} ap
   * @returns {boolean}
   */
  function isStrandedWrap(ap) {
    if (!ap) return false;
    return ap.pushed === true && !ap.prUrl && ap.autoMergeArmed !== true;
  }

  /**
   * The heading above the Include / Leave list.
   *
   * The list holds two different kinds of file and the heading must not claim
   * one is the other (#1513). #1406 filled it only with files the session did
   * not change, so the heading said exactly that; a secret match can be a file
   * this session DID write, and heading that "not changed by this session"
   * reads as a co-resident's leftover — the one sentence that could talk an
   * operator into clicking Include on a live credential. So the heading
   * describes what is actually in the list.
   *
   * @param {Array<{secret: boolean}>} paths - From {@link pathDecisionWidget}.
   * @returns {string}
   */
  function pathDecisionLabel(paths) {
    const n = paths.length;
    const secrets = paths.filter((p) => p && p.secret).length;
    const one = n === 1;
    const tail = 'Include in the wrap commit, or leave uncommitted? Leave never discards anything.';
    if (secrets === 0) {
      return `${n} uncommitted file${one ? '' : 's'} ${one ? 'was' : 'were'} not changed by this session. ${tail}`;
    }
    if (secrets === n) {
      return `${n} file${one ? '' : 's'} the wrap would commit ${one ? 'matches' : 'match'} a credential pattern. ${tail}`;
    }
    const rest = n - secrets;
    return `${n} files need a decision before the wrap commits: ${secrets} ${secrets === 1 ? 'matches' : 'match'} a credential pattern, and ${rest} ${rest === 1 ? 'was' : 'were'} not changed by this session. ${tail}`;
  }

  /**
   * #1513 — what the commit step's secret scan found, for the commit row.
   *
   * The commit step rescans after the wrap's own writes and that pass is the
   * one that decides what git records, so its outcome belongs on the row the
   * operator reads. Without this, a commit that skipped a file as unreadable
   * looked exactly like one that scanned everything clean. Rule names only;
   * `scanText` never returns matched text, so none can reach here.
   *
   * @param {{flagged?: Array<{decision: string}>, skipped?: Array<object>}} scan - `output.secretScan`.
   * @returns {string} Leading ` · ` separated phrases, or '' when there is nothing to say.
   */
  function secretScanPhrase(scan) {
    if (!scan || typeof scan !== 'object') return '';
    const flagged = Array.isArray(scan.flagged) ? scan.flagged : [];
    const skipped = Array.isArray(scan.skipped) ? scan.skipped : [];
    const parts = [];
    const included = flagged.filter((f) => f && f.decision === 'include').length;
    const left = flagged.filter((f) => f && f.decision === 'leave').length;
    if (included) parts.push(`${included} secret match${included === 1 ? '' : 'es'} you included`);
    if (left) parts.push(`${left} secret match${left === 1 ? '' : 'es'} left uncommitted`);
    if (skipped.length) parts.push(`${skipped.length} file${skipped.length === 1 ? '' : 's'} not scanned for secrets`);
    return parts.length ? ` · ${parts.join(' · ')}` : '';
  }

  /**
   * #638 — extract the wrap-PR the commit step opened (its auto-branch
   * close-loop). Returns the PR handle + armed/error state the drawer needs to
   * decide whether to probe `GET /wrap/pr-status`, or `null` when nothing was
   * left behind to chase: an on-feature-branch commit, a local-only repo, a
   * clean no-op wrap, or a deliberate opt-out.
   *
   * #867 — a stranded wrap also returns a handle. It has no `prUrl` to probe,
   * but it is the case most in need of a banner: the branch is on the remote
   * and only the operator can rescue it. Returning `null` here left the banner
   * reading `Wrap committed` in plain success tone, which is how one sat
   * unnoticed for five days.
   *
   * `mergeAuthority` is present only when the commit step left the PR unarmed
   * because the project's merges are not its own to decide: the release banner
   * must then say who the PR waits for, not that it lands when its checks pass.
   *
   * @param {object} pipelineResult - Runner return.
   * @returns {{prUrl: string|null, armed: boolean, error: string|null, skippedReason: string|null, stranded: boolean, mergeAuthority?: object}|null}
   */
  function wrapPrInfo(pipelineResult) {
    const results = pipelineResult && Array.isArray(pipelineResult.results) ? pipelineResult.results : [];
    for (const r of results) {
      const ap = r && r.output && r.output.autoPr;
      if (ap && (ap.prUrl || ap.autoMergeArmed || ap.error || isStrandedWrap(ap))) {
        return {
          prUrl: ap.prUrl || null,
          armed: ap.autoMergeArmed === true,
          error: ap.error || null,
          skippedReason: ap.skippedReason || null,
          stranded: isStrandedWrap(ap),
          ...(ap.mergeAuthority ? { mergeAuthority: ap.mergeAuthority } : {})
        };
      }
    }
    return null;
  }

  /**
   * #638 — banner override for a resolved wrap-PR outcome from
   * `GET /wrap/pr-status`. `blocked` (a red required check, a conflict, or a
   * closed-unmerged PR) renders as error and NEVER as success; `unknown` (no
   * gh, probe failure) stays provisional rather than claiming either result.
   *
   * @param {{outcome: string, state?: string, mergeStateStatus?: string, reason?: string}} status
   * @param {boolean} [armed] - Whether the commit step armed GitHub auto-merge
   *   for this wrap PR (known from the pipeline's own `pr.armed`, not the probe).
   *   When true, a `pending` release is a done deal — GitHub lands it server-side
   *   the instant checks pass, no operator action — so the copy says so rather
   *   than implying a manual step (#700). When false/unknown, the honest hedge
   *   stands: arming is not something the read-only probe can see on its own.
   * @param {{said?: string}|null} [mergeAuthority] - Set when the commit step left
   *   the PR unarmed because this project's merges are another's to decide (or
   *   could not be established). A pending release is then waiting for that
   *   merge, and checks passing lands nothing, so the hedge above would be false.
   * @returns {{label: string, tone: 'success'|'error'|'provisional', detail: string}}
   */
  function prOutcomeBanner(status, armed, mergeAuthority) {
    const outcome = status && status.outcome;
    if (outcome === 'merged') {
      return { label: 'Wrap shipped — PR merged', tone: 'success', detail: 'the release landed on the base branch' };
    }
    if (outcome === 'blocked') {
      // #686: `blocked` now means a genuine dead-end — closed-unmerged, a
      // conflict (DIRTY), or a required check that actually FAILED. Checks that
      // are merely still running classify as `pending`, not here, so this copy
      // no longer has to hedge "failed or still running".
      const why = status.state === 'CLOSED'
        ? 'PR was closed without merging'
        : status.mergeStateStatus === 'DIRTY'
          ? 'the branch has merge conflicts'
          : 'a required check failed';
      return { label: 'Wrap committed — release BLOCKED, did not ship', tone: 'error', detail: why };
    }
    if (outcome === 'pending') {
      // #700 — when auto-merge is armed, a pending release needs NO operator
      // action: GitHub merges the PR the instant its checks pass. Say so, so the
      // provisional banner reads as "done, just waiting" instead of "a manual
      // step remains" (the false-alarm the imperative "Recheck release" button
      // trained). Arming comes from the pipeline (`pr.armed`), threaded in by
      // `composeReleaseBanner` — the read-only probe can't see it on its own, so
      // an unknown/unarmed pending keeps the honest hedge.
      if (armed) {
        return { label: 'Wrap committed — release pending checks', tone: 'provisional', detail: 'auto-merge is armed — the PR lands on its own when its checks pass. Nothing more to do; you can close this.' };
      }
      if (mergeAuthority) {
        const said = typeof mergeAuthority.said === 'string' && mergeAuthority.said.trim()
          ? mergeAuthority.said.trim()
          : 'It waits for whoever merges for this project.';
        return { label: 'Wrap committed — PR open, waiting to be merged', tone: 'provisional', detail: `auto-merge was not armed, so passing checks will not land it. ${said}` };
      }
      return { label: 'Wrap committed — release pending checks', tone: 'provisional', detail: 'the PR has not merged yet; it lands when its checks pass' };
    }
    return { label: 'Wrap committed — release not confirmed', tone: 'provisional', detail: (status && status.reason) || 'could not confirm the PR state' };
  }

  /**
   * Compose the resolved release outcome with the pipeline's own banner, so a
   * release probe can never erase a problem the pipeline already reported.
   *
   * Precedence, most severe first:
   *  1. A BLOCKED release wins outright — the release didn't land, which is the
   *     most severe fact available and the whole point of #638.
   *  2. Otherwise a pipeline-level `warning`/`error` is preserved, with the
   *     release outcome appended as detail. Without this a wrap that "completed
   *     with warnings" (or whose close-loop failed to arm) would be repainted
   *     "Wrap shipped — PR merged", re-opening the false-success class.
   *  3. Otherwise the release banner stands on its own — but it still carries
   *     forward `base.warnings`, because a `provisional` base is not covered by
   *     rule 2 and its detail string is dropped here. That is how an advisory
   *     `preflight` gate vanished behind "Wrap shipped — PR merged": the fact
   *     was in the detail, and this function keeps none of it.
   *
   * @param {{label: string, tone: string, detail: string|null}} baseStatus - From `summarizePipelineStatus`.
   * @param {{outcome: string, docsParity?: {signal?: boolean, reason?: string}}} prStatus - From `GET /wrap/pr-status`.
   * @returns {{label: string, tone: string, detail: string|null}}
   */
  function composeReleaseBanner(baseStatus, prStatus) {
    return _appendDocsParityNote(_composeReleaseBannerCore(baseStatus, prStatus), prStatus);
  }

  /**
   * Append the docs-parity signal (#533, mounted #2886) as one more clause on
   * the banner's own `detail` text -- never `tone`. The signal is explicitly
   * non-blocking (#533's acceptance: "don't recreate the wrap-nagging failure
   * mode"), so it must never be able to turn a green release banner into a
   * warning; it rides along as information only, the same way #700's
   * carried-forward pipeline warnings do just above this call.
   * @param {{label: string, tone: string, detail: string|null}} banner
   * @param {{docsParity?: {signal?: boolean, reason?: string}}} prStatus
   * @returns {{label: string, tone: string, detail: string|null}}
   */
  function _appendDocsParityNote(banner, prStatus) {
    const dp = prStatus && prStatus.docsParity;
    if (!dp || dp.signal !== true) return banner;
    return { ...banner, detail: [banner.detail, `docs: ${dp.reason}`].filter(Boolean).join(' · ') };
  }

  /**
   * Render, or clear, the docs-parity dismissal control (#533, I-Gate R1
   * Round 2, #2886). The banner's own `detail` text ({@link _appendDocsParityNote})
   * says a signal fired; this is the actual action — a reason input and a
   * "Dismiss, with reason" button, visible only while the signal is fired.
   * Pure render: `session.js` owns the button's click handler (the fetch to
   * `POST .../docs-parity/dismiss` and the re-probe), the same split
   * {@link composeReleaseBanner} and `paintWrapStatus` already draw.
   * @param {object} container - The `#wrapDrawerDocsParity` host.
   * @param {{signal?: boolean, reason?: string}|null} docsParity - From `GET /wrap/pr-status`.
   * @param {Function} esc - HTML-escaping function.
   * @returns {boolean} Whether the control is now shown (so the caller knows whether to bind it).
   */
  function renderDocsParityControl(container, docsParity, esc) {
    if (!container) return false;
    if (!docsParity || docsParity.signal !== true) {
      container.classList.add('hidden');
      container.innerHTML = '';
      return false;
    }
    container.classList.remove('hidden');
    container.innerHTML = `
      <span class="wrap-drawer-docs-parity-text">${esc(docsParity.reason || 'This wrap touches a user-facing file with no docs update.')}</span>
      <input type="text" class="wrap-drawer-docs-parity-reason" id="wrapDrawerDocsParityReason"
             placeholder="Reason this doesn't need a docs update">
      <button type="button" class="btn btn-small" id="wrapDrawerDocsParityDismissBtn">Dismiss, with reason</button>
      <span class="wrap-drawer-docs-parity-error hidden" id="wrapDrawerDocsParityError" role="alert"></span>`;
    return true;
  }

  /**
   * {@link composeReleaseBanner}'s own release/pipeline-status composition,
   * unchanged from before #2886 -- split out so the docs-parity note above
   * can wrap every exit path in one place instead of four.
   * @param {{label: string, tone: string, detail: string|null}} baseStatus - From `summarizePipelineStatus`.
   * @param {{outcome: string}} prStatus - From `GET /wrap/pr-status`.
   * @returns {{label: string, tone: string, detail: string|null}}
   */
  function _composeReleaseBannerCore(baseStatus, prStatus) {
    const base = baseStatus || {};
    // #700 — a pending release with auto-merge armed needs no operator action;
    // pass the pipeline's own arming knowledge (the probe can't see it) so the
    // banner can say "lands on its own" instead of implying a manual step.
    const armed = !!(base.pr && base.pr.armed);
    const release = prOutcomeBanner(prStatus, armed, base.pr ? base.pr.mergeAuthority : null);
    // #1675 — a blocked release is the more severe fact and takes the banner,
    // but the next launch still will not resume from this wrap, so that stays.
    if (release.tone === 'error') {
      return base.handoffNote
        ? { ...release, detail: [release.detail, base.handoffNote].filter(Boolean).join(' · ') }
        : release;
    }
    if (base.tone === 'warning' || base.tone === 'error') {
      const outcome = (prStatus && prStatus.outcome) || 'unknown';
      return {
        label: base.label,
        tone: base.tone,
        detail: [base.detail, `release: ${outcome}`].filter(Boolean).join(' · ')
      };
    }
    // A provisional base takes the release banner, but its warnings are not the
    // release's to discard — they are the only place an advisory step reaches
    // the operator at all.
    const carried = Array.isArray(base.warnings) ? base.warnings : [];
    if (carried.length > 0) {
      return {
        ...release,
        tone: release.tone === 'success' ? 'warning' : release.tone,
        detail: [release.detail, `Warnings on: ${carried.join(', ')}`].filter(Boolean).join(' · ')
      };
    }
    return release;
  }

  /**
   * Honest skip rollup for the drawer (#571 item 4). A wrap where half the
   * steps quietly did nothing must read as "skipped N of M", not green — a
   * silently-inert wrap trains operators not to press the button. Reasons reuse
   * `deriveDetail`'s skip text so the rollup and each row's detail never
   * diverge.
   *
   * @param {object} pipelineResult - Runner return.
   * The buckets are EXHAUSTIVE over `wrapPipeline.STEP_STATUSES` — a status
   * counted in `total` and in no bucket makes the digest under-report the very
   * thing it exists to surface. `test/wrap-step-status-vocabulary.test.js`
   * fails when a declared status has no bucket here (#429 R-6); it caught
   * `running`, unbucketed since this rollup shipped. No handler emits `running`
   * today — it is declared so the vocabulary and `STATUS_META` stay in
   * bijection, and bucketed so the first producer does not have to remember
   * this file.
   *
   * @returns {{total: number, done: number, skipped: number, blocked: number, pending: number, running: number, skips: Array<{id: string, kind: string, reason: string}>}}
   */
  function summarizeSkips(pipelineResult) {
    const results = pipelineResult && Array.isArray(pipelineResult.results) ? pipelineResult.results : [];
    const out = { total: results.length, done: 0, skipped: 0, blocked: 0, pending: 0, running: 0, skips: [] };
    for (const r of results) {
      const status = r.status || 'pending';
      if (status === 'done') out.done += 1;
      // #429 — `needs-operator` counts as blocked: it is a step that reported a
      // problem and halted the wrap. It keeps its own badge and banner wording,
      // where the distinction changes what the operator does; here the question
      // is only "how many steps failed to complete".
      else if (status === 'blocked' || status === 'needs-operator') out.blocked += 1;
      else if (status === 'running') out.running += 1;
      else if (status === 'pending') out.pending += 1;
      // #1738 — neither ran. Bucketed with skips so the rollup reads "skipped N
      // of M" rather than green, and each carries its own reason in `skips`.
      else if (status === 'skipped' || status === 'not-applicable' || status === 'capability-unavailable') {
        out.skipped += 1;
        out.skips.push({ id: r.stepId, kind: r.kind, reason: deriveDetail(r) || 'Skipped' });
      }
    }
    return out;
  }

  /**
   * Describe the decision widget to render for a blocked step. Returns
   * `null` when the kind has no interactive recovery (e.g. lint errors,
   * commit hook fail) — the user must fix outside the drawer and retry.
   *
   * @param {object} stepRow - View-model from `buildStepRow`.
   * @returns {{kind: string, optionsKey: string, label: string, inputType: 'checkbox'|'textarea'|'pr-list'}|null}
   */
  function decisionWidgetForBlockedStep(stepRow) {
    if (!stepRow || !stepRow.isBlocker) return null;
    switch (stepRow.kind) {
      case 'test':
        return {
          kind: 'test',
          optionsKey: 'skipTests',
          label: 'Override: skip tests and record the override in the commit body',
          inputType: 'checkbox'
        };
      case 'ai-content':
        // #328: content ai-content steps (changelog/learnings/memory) are now
        // blockers. When one can't complete, the operator can skip it and wrap
        // without it. Step-scoped (`stepId`) because the skip option is a map
        // keyed by step id — more than one content step may be skipped across
        // retries.
        return {
          kind: 'ai-content',
          optionsKey: 'skipAiContent',
          label: 'Skip this step and note it in the commit body',
          inputType: 'checkbox',
          stepId: stepRow.id
        };
      case 'preflight':
        // #1229 — only a HALTING preflight reaches here (`isBlocker`): an advisory
        // one already let the wrap continue. "Wrap anyway" passes over prawduct's
        // verdict for this run and says so in the commit body. There is no waive:
        // a waiver is prawduct's own file, and TangleClaw does not write it.
        return {
          kind: 'preflight',
          optionsKey: 'skipPreflight',
          label: 'Wrap anyway — pass over the prawduct gates and record it in the commit body',
          inputType: 'checkbox'
        };
      default:
        return null;
    }
  }

  /**
   * Describe the pr-check resolution widget. Surfaces session-scoped
   * PRs that haven't been resolved yet so the user can pick per-PR
   * handling on retry. Returns `null` if pr-check produced nothing to
   * resolve (no session-scoped PRs, or all already resolved).
   *
   * @param {object} stepRow - View-model from `buildStepRow`.
   * @param {object} rawOutput - Raw `step.output` from the runner.
   * @returns {{kind: 'pr-check', optionsKey: 'prHandling', prs: Array<{number, title, url, branch}>}|null}
   */
  function prCheckResolutionWidget(stepRow, rawOutput) {
    if (!stepRow || stepRow.kind !== 'pr-check') return null;
    if (!rawOutput || typeof rawOutput !== 'object') return null;
    const sessionScoped = Array.isArray(rawOutput.sessionScoped) ? rawOutput.sessionScoped : [];
    if (sessionScoped.length === 0) return null;
    // If every session-scoped PR already has a resolution, no widget needed.
    const resolutions = rawOutput.resolutions && typeof rawOutput.resolutions === 'object' ? rawOutput.resolutions : {};
    const unresolved = sessionScoped.filter((pr) => !resolutions[String(pr.number)]);
    if (unresolved.length === 0) return null;
    return {
      kind: 'pr-check',
      optionsKey: 'prHandling',
      prs: unresolved.map((pr) => ({
        number: pr.number,
        title: pr.title || '',
        url: pr.url || '',
        branch: pr.headRefName || pr.branch || ''
      }))
    };
  }

  /**
   * Descriptor for the per-file Include / Leave list (#1406): uncommitted files
   * the session did not change, which the wrap will not commit without the
   * operator's say. Rendered for the blocked `session-files` step, and for a
   * blocked `commit` step, which re-checks the same rule and names any file that
   * turned up after the first question.
   *
   * Each path carries `secret` (#1513): true when the file matched a credential
   * rule. A secret match may be a file this session DID change, so the caller
   * must not describe the list as "files this session did not change" without
   * checking — see `wrapPathDecisionLabel`.
   *
   * @param {object} stepRow - View-model from `buildStepRow`.
   * @param {object} rawOutput - Raw `step.output` from the runner.
   * Each path also carries the step's advisory `recommendation` (#1858) —
   * `include`, `leave` or null — which the drawer shows as text and never
   * pre-checks. The widget carries the step's manifest, the databases it
   * withheld (they get no radio), the Includes it ignored, and exact ignore lines.
   *
   * Each path also carries the upstream verdict it was judged against (#1868),
   * which the radio echoes back as `pathDecisionBasis`, and whether upstream
   * changed after it was answered. The widget carries one sentence on where
   * the checkout stands against upstream.
   *
   * @returns {{kind: 'path-decisions', optionsKey: 'pathDecisions',
   *   paths: Array<{path: string, why: string, deleted: boolean, secret: boolean, recommendation: (string|null), recommendationWhy: string,
   *     upstreamVerdict: string, provenanceChanged: boolean}>,
   *   manifest: (object|null), protectedPaths: string[], refusedIncludes: string[], ignoreSuggestions: string[],
   *   provenanceHeadline: string, alreadyUpstream: string[]}|null}
   */
  function pathDecisionWidget(stepRow, rawOutput) {
    if (!stepRow || (stepRow.kind !== 'session-files' && stepRow.kind !== 'commit')) return null;
    if (!rawOutput || typeof rawOutput !== 'object') return null;
    // #1630 — foreignPaths defaults to [] so a blocked-with-splits-only output
    // (Case B: all decided, but rename would be half-committed) still produces a
    // widget. The widget is returned when either foreign paths or split renames
    // are present.
    const rawForeignPaths = Array.isArray(rawOutput.foreignPaths) ? rawOutput.foreignPaths : [];
    const paths = rawForeignPaths
      .filter((f) => f && typeof f.path === 'string' && f.path)
      .map((f) => ({
        path: f.path,
        why: typeof f.why === 'string' ? f.why : '',
        deleted: f.deleted === true,
        secret: Array.isArray(f.secretRules) && f.secretRules.length > 0,
        // A secret match is never recommended for Include, whatever the server
        // sent: Apply fills recommendations, and one click must not commit a
        // credential (#1858).
        recommendation: f.recommendation === 'leave'
          || (f.recommendation === 'include' && !(Array.isArray(f.secretRules) && f.secretRules.length > 0))
          ? f.recommendation : null,
        recommendationWhy: typeof f.recommendationWhy === 'string' ? f.recommendationWhy : '',
        upstreamVerdict: UPSTREAM_VERDICTS.includes(f.upstreamVerdict) ? f.upstreamVerdict : 'none',
        provenanceChanged: f.provenanceChanged === true
      }));
    const splitRenames = Array.isArray(rawOutput.splitRenames)
      ? rawOutput.splitRenames
        .filter((r) => r && typeof r === 'object')
        .map((r) => ({
          pair: typeof r.pair === 'number' ? r.pair : 0,
          staged: Array.isArray(r.staged) ? r.staged.filter((p) => typeof p === 'string' && p) : [],
          left: Array.isArray(r.left) ? r.left.filter((p) => typeof p === 'string' && p) : [],
          reason: r.reason === 'not-committable' ? 'not-committable' : 'decision'
        }))
        .filter((r) => r.staged.length > 0 || r.left.length > 0)
      : [];
    if (paths.length === 0 && splitRenames.length === 0) return null;
    const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
    return {
      kind: 'path-decisions',
      optionsKey: 'pathDecisions',
      paths,
      splitRenames,
      manifest: normalizeManifest(rawOutput.manifest),
      protectedPaths: strings(rawOutput.safetyWithheld),
      refusedIncludes: strings(rawOutput.refusedIncludes),
      ignoreSuggestions: strings(rawOutput.ignoreSuggestions),
      provenanceHeadline: typeof rawOutput.provenanceHeadline === 'string' ? rawOutput.provenanceHeadline : '',
      alreadyUpstream: strings(rawOutput.alreadyUpstream)
    };
  }

  /** The upstream verdicts the server sends (#1868); anything else reads as `none`. */
  const UPSTREAM_VERDICTS = Object.freeze(['none', 'unverified', 'upstream-owns', 'already-upstream']);

  /**
   * The words for an advisory recommendation (#1858), or '' when there is none.
   *
   * @param {('include'|'leave'|null)} recommendation
   * @returns {string}
   */
  function recommendationLabel(recommendation) {
    if (recommendation === 'include') return 'Include (recommended)';
    if (recommendation === 'leave') return 'Keep local (recommended)';
    return '';
  }

  /**
   * A step's manifest (#1858) with every list present and holding only strings,
   * or null when the step sent none.
   *
   * @param {*} raw - `output.manifest` as received.
   * @returns {{commit: string[], keepLocal: string[], protected: string[], alreadyUpstream: string[], unresolved: string[], refusedIncludes: string[]}|null}
   */
  function normalizeManifest(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
    return {
      commit: strings(raw.commit),
      keepLocal: strings(raw.keepLocal),
      protected: strings(raw.protected),
      alreadyUpstream: strings(raw.alreadyUpstream),
      unresolved: strings(raw.unresolved),
      refusedIncludes: strings(raw.refusedIncludes)
    };
  }

  /**
   * What the wrap would do with each file if the operator pressed Apply
   * recommendations and retry now (#1858): an answer already chosen wins, then
   * the recommendation, and a file with neither stays unresolved. Shown before
   * the click, so the click is given against the whole picture.
   *
   * @param {object} widget - From {@link pathDecisionWidget}.
   * @param {Object<string, string>} chosen - `{[path]: 'include'|'leave'}` checked now.
   * @param {string[]} [keepLocal] - Explicit paths to keep local (from blocked-widget checkboxes, #2156 C04).
   * @returns {{commit: string[], keepLocal: string[], protected: string[], alreadyUpstream: string[], unresolved: string[]}}
   */
  function projectManifest(widget, chosen, keepLocal) {
    const base = (widget && widget.manifest) || { commit: [], keepLocal: [], protected: [], alreadyUpstream: [], unresolved: [] };
    const asked = new Set(((widget && widget.paths) || []).map((f) => f.path));
    const out = {
      commit: [...base.commit],
      keepLocal: base.keepLocal.filter((p) => !asked.has(p)),
      protected: base.protected.length ? [...base.protected] : [...((widget && widget.protectedPaths) || [])],
      // #1868 — never an answer's to move: shown so the preview names every file.
      alreadyUpstream: (base.alreadyUpstream || []).length ? [...base.alreadyUpstream] : [...((widget && widget.alreadyUpstream) || [])],
      unresolved: []
    };
    for (const f of (widget && widget.paths) || []) {
      const answer = (chosen && chosen[f.path]) || f.recommendation;
      if (answer === 'include') out.commit.push(f.path);
      else if (answer === 'leave') out.keepLocal.push(f.path);
      else out.unresolved.push(f.path);
    }
    // #2156 — owned paths in manifest.commit that the operator marked Keep local
    // move from commit to keepLocal. These are NOT in widget.paths (which holds
    // only foreign undecided paths), so `asked` guards against double-moving.
    if (chosen) {
      const toKeepLocal = out.commit.filter((p) => chosen[p] === 'leave' && !asked.has(p));
      if (toKeepLocal.length > 0) {
        const keepSet = new Set(toKeepLocal);
        out.commit = out.commit.filter((p) => !keepSet.has(p));
        out.keepLocal.push(...toKeepLocal);
      }
    }
    // #2156 (C04) — explicit keepLocal array from the blocked-widget checkboxes;
    // moves paths from commit to keepLocal without requiring a `chosen` radio entry.
    if (Array.isArray(keepLocal) && keepLocal.length > 0) {
      const klSet = new Set(keepLocal.filter((p) => typeof p === 'string' && p));
      if (klSet.size > 0) {
        const alreadyKept = new Set(out.keepLocal);
        out.commit = out.commit.filter((p) => !klSet.has(p));
        for (const p of klSet) {
          if (!alreadyKept.has(p)) out.keepLocal.push(p);
        }
      }
    }
    return out;
  }

  /**
   * Which unanswered files Apply recommendations and retry would fill (#1858).
   * An explicit answer is never overwritten, and a file with no recommendation
   * is left for the operator.
   *
   * @param {Array<{path: string, recommendation: (string|null)}>} paths - `widget.paths`.
   * @param {Object<string, string>} chosen - Answers already checked.
   * @returns {{fill: Object<string, string>, unresolved: string[]}}
   */
  function recommendationsToApply(paths, chosen) {
    const fill = {};
    const unresolved = [];
    for (const f of paths || []) {
      if (chosen && chosen[f.path]) continue;
      if (f.recommendation) fill[f.path] = f.recommendation;
      else unresolved.push(f.path);
    }
    return { fill, unresolved };
  }

  /**
   * Which unanswered files a bulk **Include all** or **Leave all** would answer
   * (#3282). Advice the operator asked for in one click, so it is narrower than
   * one row's radio:
   * - An answer already checked is kept, never overwritten (`kept`).
   * - A file whose controls are disabled or not on screen is never touched.
   * - Include never reaches a file that matched a credential rule, one whose
   *   upstream verdict is anything but `none` (unverified, upstream has its own
   *   version, or already holds it), or one the step recommends keeping local.
   *   Each such file stays unanswered and is named in `refused`, so the
   *   operator decides it row by row.
   * - Leave reaches every other eligible file, a secret match included: keeping
   *   a file out of the commit is always the safe direction.
   * Withheld databases never reach this: they are not in `paths`.
   *
   * @param {Array<{path: string, secret?: boolean, upstreamVerdict?: string, recommendation?: (string|null)}>} paths - `widget.paths`.
   * @param {Object<string, string>} chosen - Answers already checked.
   * @param {('include'|'leave')} action - The bulk action pressed.
   * @param {string[]} [unavailable] - Paths whose controls are disabled or hidden.
   * @returns {{fill: Object<string, string>, kept: string[], refused: Array<{path: string, reason: string}>}}
   */
  function bulkPathDecisions(paths, chosen, action, unavailable) {
    const fill = {};
    const kept = [];
    const refused = [];
    if (action !== 'include' && action !== 'leave') return { fill, kept, refused };
    const off = new Set(Array.isArray(unavailable) ? unavailable : []);
    for (const f of paths || []) {
      if (!f || typeof f.path !== 'string' || !f.path) continue;
      if (off.has(f.path)) {
        refused.push({ path: f.path, reason: 'unavailable' });
        continue;
      }
      if (chosen && (chosen[f.path] === 'include' || chosen[f.path] === 'leave')) {
        kept.push(f.path);
        continue;
      }
      if (action === 'include') {
        if (f.secret === true) {
          refused.push({ path: f.path, reason: 'secret' });
          continue;
        }
        if (f.upstreamVerdict && f.upstreamVerdict !== 'none') {
          refused.push({ path: f.path, reason: 'upstream' });
          continue;
        }
        if (f.recommendation === 'leave') {
          refused.push({ path: f.path, reason: 'recommended-leave' });
          continue;
        }
      }
      fill[f.path] = action;
    }
    return { fill, kept, refused };
  }

  /**
   * One sentence on what a bulk Include all / Leave all did (#3282), naming
   * every file it would not answer and why, so a refusal is never silent.
   *
   * @param {{fill: Object<string, string>, kept: string[], refused: Array<{path: string, reason: string}>}} plan - From {@link bulkPathDecisions}.
   * @param {('include'|'leave')} action
   * @returns {string}
   */
  function bulkPathDecisionSummary(plan, action) {
    const n = Object.keys((plan && plan.fill) || {}).length;
    const verb = action === 'include' ? 'Include' : 'Leave';
    const files = (k) => `${k} file${k === 1 ? '' : 's'}`;
    const parts = [n === 0 ? `No file was set to ${verb}.` : `Set ${files(n)} to ${verb}.`];
    const why = {
      secret: 'matched a credential rule',
      upstream: 'upstream has its own version or could not be checked',
      'recommended-leave': 'the wrap recommends keeping local',
      unavailable: 'cannot be changed right now'
    };
    const refused = (plan && Array.isArray(plan.refused)) ? plan.refused : [];
    for (const reason of Object.keys(why)) {
      const hit = refused.filter((r) => r.reason === reason).map((r) => r.path);
      if (hit.length > 0) parts.push(`Not set, choose yourself: ${hit.join(', ')} (${why[reason]}).`);
    }
    const kept = (plan && Array.isArray(plan.kept)) ? plan.kept.length : 0;
    if (kept > 0) parts.push(`Kept your answer for ${files(kept)}.`);
    return parts.join(' ');
  }

  /**
   * Drop answers for databases the wrap withholds (#1858). The server ignores
   * such an Include anyway; pruning stops a stale one from riding every later
   * Retry and being reported as ignored each time. Mutates `accumulated`.
   *
   * @param {Object<string, string>} accumulated - Session-level `{[path]: answer}`.
   * @param {{results?: Array<{output?: object}>}} pipelineResult - The run just rendered.
   * @returns {string[]} The paths removed.
   */
  function pruneProtectedDecisions(accumulated, pipelineResult) {
    const removed = [];
    if (!accumulated || !pipelineResult || !Array.isArray(pipelineResult.results)) return removed;
    for (const r of pipelineResult.results) {
      const withheld = r && r.output && Array.isArray(r.output.safetyWithheld) ? r.output.safetyWithheld : [];
      for (const p of withheld) {
        if (typeof p === 'string' && Object.prototype.hasOwnProperty.call(accumulated, p)) {
          delete accumulated[p];
          removed.push(p);
        }
      }
    }
    return removed;
  }

  /**
   * Drop answers the server says no longer stand (#1868): files upstream
   * already holds (never committed, so an answer only rides every Retry), and
   * Includes given before upstream changed, which must be asked again rather
   * than resent. Mutates both maps.
   *
   * @param {Object<string, string>} accumulated - Session-level `{[path]: answer}`.
   * @param {Object<string, string>} basis - Session-level `{[path]: verdict}`.
   * @param {{results?: Array<{output?: object}>}} pipelineResult - The run just rendered.
   * @returns {string[]} The paths removed.
   */
  function pruneUpstreamDecisions(accumulated, basis, pipelineResult) {
    const removed = [];
    if (!accumulated || !pipelineResult || !Array.isArray(pipelineResult.results)) return removed;
    for (const r of pipelineResult.results) {
      const out = r && r.output ? r.output : {};
      const stale = [
        ...(Array.isArray(out.alreadyUpstream) ? out.alreadyUpstream : []),
        ...(Array.isArray(out.provenanceChanged) ? out.provenanceChanged : [])
      ];
      for (const p of stale) {
        if (typeof p !== 'string') continue;
        if (basis && Object.prototype.hasOwnProperty.call(basis, p)) delete basis[p];
        if (Object.prototype.hasOwnProperty.call(accumulated, p)) {
          delete accumulated[p];
          removed.push(p);
        }
      }
    }
    return removed;
  }

  /**
   * Merge this retry's per-answer upstream verdicts into the session-level
   * record and write the set for every accumulated answer back onto `options`
   * (#1868). A verdict is kept only beside an answer, so a pruned answer takes
   * its verdict with it. Call after {@link accumulatePathDecisions}. Mutates
   * both arguments; no DOM.
   *
   * @param {Object<string, string>} basis - Session-level `{[path]: verdict}`.
   * @param {object} options - Retry options, `pathDecisions` already accumulated.
   * @returns {Object<string, string>} The (mutated) `basis` map.
   */
  function accumulatePathDecisionBasis(basis, options) {
    if (options && options.pathDecisionBasis) Object.assign(basis, options.pathDecisionBasis);
    const answered = options && options.pathDecisions ? options.pathDecisions : {};
    for (const p of Object.keys(basis)) if (!Object.prototype.hasOwnProperty.call(answered, p)) delete basis[p];
    if (options && Object.keys(basis).length > 0) options.pathDecisionBasis = { ...basis };
    return basis;
  }

  /**
   * The manifest to repeat on a settled `session-files` or `commit` row (#1858),
   * as the record of what the wrap did. Null for any other row, or when the step
   * sent none.
   *
   * @param {object} stepResult - A pipeline step result.
   * @returns {object|null} From {@link normalizeManifest}.
   */
  function rowManifest(stepResult) {
    if (!stepResult || (stepResult.kind !== 'session-files' && stepResult.kind !== 'commit')) return null;
    if (stepResult.status !== 'done' && stepResult.status !== 'skipped') return null;
    return normalizeManifest(stepResult.output && stepResult.output.manifest);
  }

  /**
   * Descriptor for the one-time Stop tracking / Keep tracking offer (#1512):
   * `session-files` halted because TangleClaw state files are tracked by git.
   * Carries the exact paths, so the operator approves a named list, never a
   * category. Returns `null` unless the step is the active `needs-operator`
   * session-files blocker with a non-empty `untrackOffer.paths`.
   *
   * @param {object} stepRow - View-model from `buildStepRow`.
   * @param {object} rawOutput - Raw `step.output` from the runner.
   * @returns {{kind: 'untrack-offer', optionsKey: 'untrackState', paths: string[]}|null}
   */
  function untrackOfferWidget(stepRow, rawOutput) {
    if (!stepRow || stepRow.kind !== 'session-files' || !stepRow.isBlocker) return null;
    if (stepRow.status !== 'needs-operator') return null;
    const offer = rawOutput && typeof rawOutput === 'object' ? rawOutput.untrackOffer : null;
    if (!offer || !Array.isArray(offer.paths)) return null;
    const paths = offer.paths.filter((p) => typeof p === 'string' && p);
    if (paths.length === 0) return null;
    return { kind: 'untrack-offer', optionsKey: 'untrackState', paths };
  }

  /**
   * Descriptor for the Cut / Hold choice (#1492 L3): `version-bump` halted
   * because whether this wrap cuts a release is the operator's decision and it
   * hasn't been made. Carries what would be cut, why the gate couldn't decide,
   * and the AI's recommendation with whether it disagreed with the checks, so
   * the choice is made on the evidence. Returns `null` unless the step is the
   * active `needs-operator` blocker with a `wouldBump`.
   *
   * `recommendation` is `null` when the AI gave none, and `recommendationNote`
   * then says why, so "the AI wasn't asked" doesn't read as "the AI had no view".
   *
   * @param {object} stepRow - View-model from `buildStepRow`.
   * @param {object} rawOutput - Raw `step.output` from the runner.
   * @returns {{kind: 'release-decision', optionsKey: 'release', from: string, to: string, bumpLevel: string, releaseMode: string, verdict: string, reason: string, signals: Array<{id: string, state: string, detail: string}>, recommendation: {value: string, operatorIntent: string, reason: string}|null, recommendationNote: string, disagreement: boolean}|null}
   */
  function releaseDecisionWidget(stepRow, rawOutput) {
    if (!stepRow || stepRow.kind !== 'version-bump' || !stepRow.isBlocker) return null;
    if (stepRow.status !== 'needs-operator') return null;
    if (!rawOutput || typeof rawOutput !== 'object') return null;
    const would = rawOutput.wouldBump;
    if (!would || typeof would.from !== 'string' || typeof would.to !== 'string') return null;
    const readiness = rawOutput.readiness && typeof rawOutput.readiness === 'object' ? rawOutput.readiness : {};
    const signals = Array.isArray(readiness.signals)
      ? readiness.signals
        .filter((sig) => sig && typeof sig.id === 'string')
        .map((sig) => ({
          id: sig.id,
          state: typeof sig.state === 'string' ? sig.state : '',
          detail: typeof sig.detail === 'string' ? sig.detail : ''
        }))
      : [];
    return {
      kind: 'release-decision',
      optionsKey: 'release',
      from: would.from,
      to: would.to,
      bumpLevel: typeof would.bumpLevel === 'string' ? would.bumpLevel : '',
      releaseMode: typeof rawOutput.releaseMode === 'string' ? rawOutput.releaseMode : '',
      verdict: typeof readiness.verdict === 'string' ? readiness.verdict : 'unknown',
      reason: typeof readiness.reason === 'string' ? readiness.reason : '',
      signals,
      ...recommendationView(rawOutput.recommendation),
      disagreement: rawOutput.disagreement === true
    };
  }

  /**
   * The AI recommendation a version-bump output carries, shaped for display.
   *
   * @param {*} rec - `output.recommendation` from version-bump
   * @returns {{recommendation: {value: string, operatorIntent: string, reason: string}|null, recommendationNote: string}}
   */
  function recommendationView(rec) {
    const str = (v) => (typeof v === 'string' ? v : '');
    if (rec && rec.state === 'given' && typeof rec.value === 'string') {
      return {
        recommendation: { value: rec.value, operatorIntent: str(rec.operatorIntent), reason: str(rec.reason) },
        recommendationNote: ''
      };
    }
    return { recommendation: null, recommendationNote: rec && rec.state === 'absent' ? str(rec.reason) : '' };
  }

  /**
   * Merge this retry's Include / Leave choices into the session-level record and
   * write the full set back onto `options` (#1406). The pipeline re-runs from its
   * first step on every retry, and a later block lists only files still without
   * a choice, so an earlier choice must persist or the same file would be asked
   * about again. Mutates both arguments; no DOM.
   *
   * @param {Object<string, string>} accumulated - Session-level `{[path]: 'include'|'leave'}`.
   * @param {object} options - Freshly collected retry options.
   * @returns {Object<string, string>} The (mutated) `accumulated` map.
   */
  function accumulatePathDecisions(accumulated, options) {
    if (options && options.pathDecisions) Object.assign(accumulated, options.pathDecisions);
    if (options && Object.keys(accumulated).length > 0) {
      options.pathDecisions = { ...accumulated };
    }
    return accumulated;
  }

  /**
   * Descriptor for the inline plan-picker (#428): when priming-roll blocks
   * on multiple in-progress plans it can't auto-pick, surface the candidate
   * filenames so the drawer can render a dropdown. Unlike pr-check, this is a
   * BLOCKED step and the pick is a config write (persist `activePlan`), not a
   * retry option — so it carries no `optionsKey`. Returns `null` unless the
   * step is a blocked priming-roll carrying a non-empty `candidates` array.
   *
   * @param {object} stepRow - View-model from `buildStepRow`.
   * @param {object} rawOutput - Raw `step.output` from the runner.
   * @returns {{kind: 'priming-roll', candidates: string[]}|null}
   */
  function planPickerWidget(stepRow, rawOutput) {
    if (!stepRow || stepRow.kind !== 'priming-roll') return null;
    if (stepRow.status !== 'blocked') return null;
    if (!rawOutput || typeof rawOutput !== 'object') return null;
    const candidates = Array.isArray(rawOutput.candidates)
      ? rawOutput.candidates.filter((c) => typeof c === 'string' && c.trim())
      : [];
    if (candidates.length === 0) return null;
    return { kind: 'priming-roll', candidates };
  }

  /**
   * Descriptor for the rule-proposal review widget (#569): when the wrap
   * proposed rules from recurring learnings, surface each proposal so the
   * operator can approve, edit-then-approve, or reject it inline. Like the
   * plan-picker this is a config write (PUT per rule), not a retry option —
   * so it carries no `optionsKey` and never gates the pipeline: the step is
   * done, the proposals simply await a decision. Returns `null` unless the
   * step is a completed rule-proposal carrying ≥1 well-formed proposal
   * (a `ruleId` to address and `content` to show).
   *
   * @param {object} stepRow - View-model from `buildStepRow`.
   * @param {object} rawOutput - Raw `step.output` from the runner.
   * @returns {{kind: 'rule-proposal', proposals: Array<{ruleId: number, learningId: number|null, content: string}>}|null}
   */
  function ruleProposalWidget(stepRow, rawOutput) {
    if (!stepRow || stepRow.kind !== 'rule-proposal') return null;
    if (stepRow.status !== 'done') return null;
    if (!rawOutput || typeof rawOutput !== 'object') return null;
    const proposed = Array.isArray(rawOutput.proposed) ? rawOutput.proposed : [];
    const proposals = proposed
      .filter((p) => p && typeof p.ruleId === 'number' && typeof p.content === 'string' && p.content.trim())
      .map((p) => ({
        ruleId: p.ruleId,
        learningId: typeof p.learningId === 'number' ? p.learningId : null,
        content: p.content
      }));
    if (proposals.length === 0) return null;
    return { kind: 'rule-proposal', proposals };
  }

  /**
   * Read the drawer's decision-widget DOM and assemble an `options`
   * object suitable for the retry POST body. Pure aside from the DOM
   * reads, which take a document-like accessor so tests can stub.
   *
   * @param {object} accessors - Bag of `{checked, value, prSelections}`
   *   getter functions, each returning the corresponding raw value.
   *   `prSelections` returns `{[prNumber]: 'merge'|'defer'|'ignore'}` or
   *   `null` if pr-check widget isn't present. `pathDecisions` returns
   *   `{[path]: 'include'|'leave'}` or `null` without the file list.
   * @returns {object} options payload (only keys with concrete user input)
   */
  function collectOptionsFromAccessors(accessors) {
    const options = {};
    if (accessors.skipTests && accessors.skipTests() === true) {
      options.skipTests = true;
    }
    // #1229 — "Wrap anyway" past a halting preflight.
    if (accessors.skipPreflight && accessors.skipPreflight() === true) {
      options.skipPreflight = true;
    }
    if (accessors.prHandling) {
      const v = accessors.prHandling();
      if (v && typeof v === 'object') {
        const keys = Object.keys(v).filter((k) => typeof v[k] === 'string' && v[k].length > 0);
        if (keys.length > 0) {
          options.prHandling = {};
          for (const k of keys) options.prHandling[k] = v[k];
        }
      }
    }
    // #328 ai-content skip override. The accessor returns the blocked step's
    // id when its "Skip & note" box is ticked (else null). Threaded as a map
    // keyed by step id so the server's ai-content handler can match
    // `options.skipAiContent[step.id]`; session.js merges this across retries
    // so an earlier skip survives a later content step's block.
    if (accessors.skipAiContent) {
      const stepId = accessors.skipAiContent();
      if (typeof stepId === 'string' && stepId.length > 0) {
        options.skipAiContent = { [stepId]: true };
      }
    }
    // #1406 — Include / Leave per uncommitted file the session did not change.
    // Only the two decisions the server honors are sent; an unanswered file is
    // simply absent, and the wrap asks about it again.
    if (accessors.pathDecisions) {
      const v = accessors.pathDecisions();
      if (v && typeof v === 'object') {
        const keys = Object.keys(v).filter((k) => v[k] === 'include' || v[k] === 'leave');
        if (keys.length > 0) {
          options.pathDecisions = {};
          for (const k of keys) options.pathDecisions[k] = v[k];
        }
      }
    }
    // #2156 — keep-local for owned files (done session-files row). Merges into
    // pathDecisions as Leave so the server's existing classify() handles it.
    if (accessors.keepLocalPaths) {
      const kl = accessors.keepLocalPaths();
      if (Array.isArray(kl) && kl.length > 0) {
        if (!options.pathDecisions) options.pathDecisions = {};
        for (const p of kl) {
          if (typeof p === 'string' && p) options.pathDecisions[p] = 'leave';
        }
      }
    }
    // #2156 (A461-R3) — opt-in pre-commit review pause. Sent only on the initial wrap
    // POST (confirmWrap passes the accessor); retryWrap does not, avoiding a retry loop.
    if (typeof accessors.reviewSessionFiles === 'function' && accessors.reviewSessionFiles() === true) {
      options.reviewSessionFiles = true;
    }
    // #1868 — the upstream verdict each answer was given against, only beside an
    // answer that is being sent, so the server can tell a stale Include apart.
    if (accessors.pathDecisionBasis && options.pathDecisions) {
      const v = accessors.pathDecisionBasis();
      if (v && typeof v === 'object') {
        const basis = {};
        for (const k of Object.keys(options.pathDecisions)) {
          if (UPSTREAM_VERDICTS.includes(v[k])) basis[k] = v[k];
        }
        if (Object.keys(basis).length > 0) options.pathDecisionBasis = basis;
      }
    }
    // #1512 — Stop tracking (approve) or Keep tracking (decline) TangleClaw state.
    // Only the two answers the server honors are sent; no answer means ask.
    if (accessors.untrackState) {
      const v = accessors.untrackState();
      if (v === 'approve' || v === 'decline') options.untrackState = v;
    }
    // #1558 / #1708 — keep the session open after a finished run. Sent as the
    // boolean the page holds when it holds one (the dialog's tick, untick
    // included, or the run's own recorded answer); null means the page never
    // chose, and sends nothing, so the server resolves it (the project's
    // setting, or the retried run's recorded answer).
    if (accessors.keepSessionRunning) {
      const keep = accessors.keepSessionRunning();
      if (typeof keep === 'boolean') options.keepSessionRunning = keep;
    }
    // #3282 — the one-click automated wrap (`options.auto`). Only a literal
    // true is sent: the Advanced manual path sends no `auto` key at all, so the
    // server's own default (manual) decides, never a false the page assumed.
    if (accessors.auto && accessors.auto() === true) {
      options.auto = true;
    }
    // #1540 — the stranded wraps the operator chose to wrap past. Sent as the
    // server listed them; an empty choice sends nothing, so the wrap is gated.
    if (accessors.proceedPastStranded) {
      const keys = strandedKeysOf(accessors.proceedPastStranded());
      if (keys.length > 0) options.proceedPastStranded = keys;
    }
    // #1492 — Release: Cut or Hold, from the wrap modal or the drawer's choice
    // under a halt. Auto is the absence of both and must NOT be sent: an
    // out-of-set value makes version-bump skip rather than follow the mode.
    let release = null;
    if (accessors.release) {
      const v = accessors.release();
      if (v === 'cut' || v === 'hold') {
        release = v;
        options.release = v;
      }
    }
    // #540 ask-mode — the operator's bump level, replayed on every retry (the
    // pipeline re-runs from step 0, so version-bump needs it each attempt).
    // Empty string = the CHANGELOG heuristic, which is not sent. A level rides
    // only with a Cut: with a Hold it contradicts the decision, and version-bump
    // would skip on the pair.
    if (accessors.bumpLevel && release !== 'hold') {
      const level = accessors.bumpLevel();
      if (typeof level === 'string' && level.length > 0) {
        options.bumpLevel = level;
      }
    }
    return options;
  }

  /**
   * Well-formed stranded-wrap keys from whatever an accessor or a recorded run
   * holds: objects with a branch, reduced to `{remote, branch, headSha}`.
   * @param {*} value
   * @returns {Array<{remote: string|null, branch: string, headSha: string|null}>}
   */
  function strandedKeysOf(value) {
    if (!Array.isArray(value)) return [];
    return value
      .filter((k) => k && typeof k === 'object' && typeof k.branch === 'string' && k.branch)
      .map((k) => ({
        remote: typeof k.remote === 'string' ? k.remote : null,
        branch: k.branch,
        headSha: typeof k.headSha === 'string' ? k.headSha : null
      }));
  }

  /**
   * The choices a Retry replays, read back from a run's recorded `options`
   * (`/wrap/status`) after the page reloads (#1492). Page memory is where Retry
   * keeps them, and a reload wipes it. For most choices that only means being
   * asked again, but a lost Hold became Auto, and on a ready `auto` project
   * the next Retry cut the release the operator had refused.
   *
   * Only values the server would honour come back. Anything else reads as not
   * chosen, which is what the page held before the reload taught it anything.
   *
   * @param {*} options - `status.options` for the run being followed.
   * @returns {{release: string, bumpLevel: string, skipPreflight: boolean, pathDecisions: Object<string, string>,
   *   pathDecisionBasis: Object<string, string>, skipAiContent: Object<string, true>, untrackState: string, proceedPastStranded: Array<object>, keepSessionRunning: (boolean|null)}}
   */
  function replayChoicesFromOptions(options) {
    const o = options && typeof options === 'object' ? options : {};
    const release = o.release === 'cut' || o.release === 'hold' ? o.release : '';
    const bumpLevel = release !== 'hold' && ['patch', 'minor', 'major'].includes(o.bumpLevel) ? o.bumpLevel : '';
    const pathDecisions = {};
    if (o.pathDecisions && typeof o.pathDecisions === 'object') {
      for (const [p, v] of Object.entries(o.pathDecisions)) {
        if (v === 'include' || v === 'leave') pathDecisions[p] = v;
      }
    }
    // #1868 — the verdict each replayed answer was given against, only beside an answer.
    const pathDecisionBasis = {};
    if (o.pathDecisionBasis && typeof o.pathDecisionBasis === 'object') {
      for (const [p, v] of Object.entries(o.pathDecisionBasis)) {
        if (Object.prototype.hasOwnProperty.call(pathDecisions, p) && UPSTREAM_VERDICTS.includes(v)) pathDecisionBasis[p] = v;
      }
    }
    const skipAiContent = {};
    if (o.skipAiContent && typeof o.skipAiContent === 'object') {
      for (const [stepId, v] of Object.entries(o.skipAiContent)) {
        if (v === true) skipAiContent[stepId] = true;
      }
    }
    const untrackState = o.untrackState === 'approve' || o.untrackState === 'decline' ? o.untrackState : '';
    return {
      release, bumpLevel, skipPreflight: o.skipPreflight === true, pathDecisions, pathDecisionBasis, skipAiContent, untrackState,
      proceedPastStranded: strandedKeysOf(o.proceedPastStranded),
      // null when the run recorded no boolean: a Retry then sends nothing and
      // the server keeps whatever it resolved for the run.
      keepSessionRunning: typeof o.keepSessionRunning === 'boolean' ? o.keepSessionRunning : null
    };
  }

  /**
   * Merge this retry's ai-content skip choice into a persistent accumulator
   * and reflect the full set back onto `options` (#328). The wrap pipeline
   * re-runs from step 0 on every retry and the drawer only shows the
   * currently-blocked step, so an earlier content step's "Skip & note" must
   * persist across retries or it would re-block. Pure (mutates the two args
   * it's handed; no globals/DOM) so it's unit-testable apart from session.js.
   *
   * @param {Object<string, true>} accumulated - Session-level skip map,
   *   retained across retries. Mutated in place with any new skip.
   * @param {object} options - The freshly-collected retry options
   *   (`collectOptionsFromAccessors` output). Its `skipAiContent` is replaced
   *   with the full accumulated set when non-empty.
   * @returns {Object<string, true>} The (mutated) `accumulated` map.
   */
  function accumulateAiContentSkips(accumulated, options) {
    if (options && options.skipAiContent) Object.assign(accumulated, options.skipAiContent);
    if (options && Object.keys(accumulated).length > 0) {
      options.skipAiContent = { ...accumulated };
    }
    return accumulated;
  }

  /**
   * Serialize a pipeline result into a plain-text report the operator can
   * copy to the clipboard (paste into an issue, share with a collaborator).
   * Mirrors what the drawer renders — the status banner, the honest skip
   * rollup, and one block per step (status, label, detail, and the full
   * blocker output) — so the copied text is the same source of truth as the
   * on-screen report (#268, #693). The skip rollup reuses `summarizeSkips`,
   * the same helper `renderSkipRoll` paints from, so copy and render can't
   * diverge.
   *
   * @param {object} pipelineResult - Runner return (a run result's `pipelineResult`).
   * @param {{label: string, detail: (string|null)}} [displayedStatus] - The banner
   *   currently shown in the drawer. When present it heads the report instead of
   *   the pipeline's own verdict, so a report copied after the release resolves
   *   reads "Wrap shipped — PR merged" rather than the frozen "release pending".
   *   Omitted (or malformed) falls back to the pipeline verdict, preserving the
   *   report for a wrap whose banner was never repainted.
   * @returns {string} Multi-line report. Never throws on a malformed shape.
   */
  function buildReportText(pipelineResult, displayedStatus) {
    const status = (displayedStatus && typeof displayedStatus.label === 'string')
      ? displayedStatus
      : summarizePipelineStatus(pipelineResult);
    const lines = [`Session Wrap — ${status.label}`];
    if (status.detail) lines.push(status.detail);

    // #693 — mirror the drawer's skip rollup (`renderSkipRoll`) so the copied
    // report is a faithful text twin, not a subset that drops the "N of M
    // skipped, and why" digest a pasting operator relies on.
    const skips = summarizeSkips(pipelineResult);
    if (skips.skipped > 0) {
      lines.push('');
      lines.push(`Skipped ${skips.skipped} of ${skips.total} steps:`);
      for (const s of skips.skips) {
        lines.push(`- ${KIND_LABELS[s.kind] || s.kind} (${s.id}) — ${s.reason}`);
      }
    }

    const results = pipelineResult && Array.isArray(pipelineResult.results)
      ? pipelineResult.results
      : [];
    const blockedAt = pipelineResult && pipelineResult.blockedAt ? pipelineResult.blockedAt : null;
    for (const r of results) {
      const row = buildStepRow(r, { blockedAt });
      lines.push('');
      lines.push(`[${row.statusLabel}] ${row.kindLabel} — ${row.id}`);
      if (row.detail) lines.push(`  ${row.detail}`);
      for (const b of row.blockers) lines.push(`  ${b}`);
      if (row.remediation) lines.push(`  How to fix: ${row.remediation}`);
    }
    return lines.join('\n');
  }

  /**
   * Whether `handleSessionEnded`'s auto-redirect countdown should start.
   * When the wrap drawer is open it is showing the operator's blocked /
   * warning report — the report is the primary source of truth for why a
   * wrap halted and must stay readable until the operator dismisses it, so
   * the page must NOT navigate away on its own (#268). Returns false in
   * that case; the ended bar is shown without a countdown instead.
   *
   * @param {object} state - `{wrapDrawerOpen: boolean}`.
   * @returns {boolean}
   */
  function shouldStartEndedCountdown(state) {
    return !(state && state.wrapDrawerOpen === true);
  }

  /**
   * #185 — the empty live view of a wrap whose stream has delivered nothing
   * yet. `results` is `pipelineResult.results`-shaped on purpose: every row
   * goes through the same `buildStepRow` the final render uses, so the live
   * drawer and the final drawer cannot disagree about what a status looks
   * like.
   * @returns {{results: object[], blockedAt: string|null, currentStepId: string|null, started: boolean, done: boolean, result: object|null}}
   */
  function emptyWrapLive() {
    return {
      results: [], blockedAt: null, currentStepId: null, currentStepStartedAt: null, skewMs: null, started: false, done: false, result: null,
      // #1708 — what the run will do to the session if it completes, and why; from `run-start`.
      sessionOutcomePlanned: null, keepSource: null,
      // #1707 — whether the run has started its cancel-boundary step (`commit`),
      // and whether a cancel was accepted (from the run's own log, so every
      // watcher sees it) with the step it left finishing.
      pastCancelBoundary: false, cancelRequested: false, cancelFinishingStepId: null
    };
  }

  /**
   * Find the live row for a step, creating a pending one when the stream
   * never announced it (a `run-start` lost to a reconnect, or a pipeline
   * variant that starts a step it did not list). Mutates `results`.
   * @param {object[]} results - Live rows
   * @param {{stepId: string, kind?: string}} event - The event naming the step
   * @returns {object} The row
   */
  function upsertLiveRow(results, event) {
    let row = results.find((r) => r.stepId === event.stepId);
    if (!row) {
      row = { stepId: event.stepId, kind: typeof event.kind === 'string' ? event.kind : '', status: 'pending', output: null, blockers: [] };
      results.push(row);
    }
    return row;
  }

  /**
   * #185 — fold one wrap-stream event into the live view of a running wrap.
   * Pure: returns a new state, never mutates `live`. The event is the decoded
   * `data` of one SSE frame with the frame's `event` name as `type`:
   *
   *   - `run-start` `{steps}` — every listed step becomes a pending row (the
   *     drawer paints the whole pipeline before the first step moves);
   *   - `step-start` `{stepId, kind}` — that row turns `running` — the tone
   *     the drawer reserved and nothing produced until now;
   *   - `step-done` / `step-blocked` `{stepId, status, output, blockers,
   *     halted}` — the row settles to the runner's own status with the same
   *     output and blockers the final result will carry; `halted:true` marks
   *     the pipeline as stopped there, so the row renders as THE blocker;
   *   - `run-done` `{result}` — the run is over; `result` is the run's result
   *     payload, the same one `GET /wrap/status` reports.
   *
   * Unknown types and malformed events leave the state unchanged: the final
   * result is the truth, and a spectator's confusion must not corrupt it.
   *
   * @param {object|null} live - Prior live state, or null before the first event
   * @param {{type: string}} event - One stream event
   * @returns {{results: object[], blockedAt: string|null, currentStepId: string|null, started: boolean, done: boolean, result: object|null}}
   */
  function applyWrapStreamEvent(live, event) {
    const prev = live && typeof live === 'object' && Array.isArray(live.results) ? live : emptyWrapLive();
    const next = { ...prev, results: prev.results.map((r) => ({ ...r })) };
    if (!event || typeof event.type !== 'string') return next;
    if (!Object.prototype.hasOwnProperty.call(WRAP_STREAM_FOLDS, event.type)) return next;
    WRAP_STREAM_FOLDS[event.type](next, event);
    next.skewMs = foldSkew(next.skewMs, event);
    return next;
  }

  /**
   * Refine the estimate of how far this page's clock runs ahead of the server's.
   *
   * Each frame carries `sentAt` (server time it was written) and the page stamps
   * `receivedAt` on arrival; their difference is skew plus network delay, so the
   * smallest seen is the best estimate. `sentAt` rather than the event's `at`,
   * because a replayed event's `at` is as old as the step and would read as
   * minutes of delay.
   *
   * @param {number|null} prev - Prior estimate
   * @param {{sentAt?: number, receivedAt?: number}} event - One stream event
   * @returns {number|null}
   */
  function foldSkew(prev, event) {
    if (!event || !Number.isFinite(event.sentAt) || !Number.isFinite(event.receivedAt)) {
      return Number.isFinite(prev) ? prev : null;
    }
    const sample = event.receivedAt - event.sentAt;
    return Number.isFinite(prev) ? Math.min(prev, sample) : sample;
  }

  /**
   * Settle one step's live row from a `step-done` / `step-blocked` event.
   * Mutates `next`, which `applyWrapStreamEvent` has already copied.
   * @param {object} next - The live state being built
   * @param {object} event - The step's settling event
   * @param {string} fallbackStatus - Status when the event carries none
   * @returns {void}
   */
  function settleLiveRow(next, event, fallbackStatus) {
    if (typeof event.stepId !== 'string') return;
    const row = upsertLiveRow(next.results, event);
    row.status = typeof event.status === 'string' && event.status ? event.status : fallbackStatus;
    row.output = event.output === undefined ? null : event.output;
    row.blockers = Array.isArray(event.blockers) ? event.blockers : [];
    // #1685 — carried, not rebuilt away. This row is assembled from an explicit
    // field list, so a value the server measured is lost here unless it is named:
    // that is how the delivery outcome disappeared between the pipeline and the
    // drawer the first time. Absent stays absent — a step that never measured
    // delivery must not read as a measured `unknown`.
    if (typeof event.deliveryOutcome === 'string') row.deliveryOutcome = event.deliveryOutcome;
    if (typeof event.deliveryReason === 'string') row.deliveryReason = event.deliveryReason;
    if (event.halted === true) next.blockedAt = event.stepId;
    if (next.currentStepId === event.stepId) {
      next.currentStepId = null;
      next.currentStepStartedAt = null;
    }
    next.started = true;
  }

  /**
   * How each wrap-stream event folds into the live view, keyed by event name.
   *
   * A table rather than a switch so its KEYS can be checked against the
   * producer's declaration (`public/wrap-stream-events.js`):
   * `test/wrap-stream-event-vocabulary.test.js` fails when the server can emit a
   * type this table does not handle, which a `default:` branch would otherwise
   * absorb in silence. `session.js` subscribes by the same declared list.
   *
   * Each fold mutates the copy `applyWrapStreamEvent` hands it.
   * @type {Record<string, (next: object, event: object) => void>}
   */
  const WRAP_STREAM_FOLDS = {
    'run-start': (next, event) => {
      const steps = Array.isArray(event.steps) ? event.steps : [];
      next.results = steps
        .filter((s) => s && typeof s.stepId === 'string')
        .map((s) => {
          const row = { stepId: s.stepId, kind: typeof s.kind === 'string' ? s.kind : '', status: 'pending', output: null, blockers: [] };
          // #1515 — the server's "this Retry reuses this step"; only set when true,
          // so a run with nothing to reuse folds to the rows it always did.
          if (s.reused === true) row.reused = true;
          return row;
        });
      next.started = true;
      next.blockedAt = null;
      next.currentStepId = null;
      next.currentStepStartedAt = null;
      next.sessionOutcomePlanned = event.sessionOutcomePlanned === 'keep' || event.sessionOutcomePlanned === 'end'
        ? event.sessionOutcomePlanned : null;
      next.keepSource = typeof event.keepSource === 'string' ? event.keepSource : null;
      // #1738 — whether this run may merge or release, stated before any step.
      next.methodologyAuthority = event.methodologyAuthority && event.methodologyAuthority.state === 'withheld'
        ? { state: 'withheld', engineId: typeof event.methodologyAuthority.engineId === 'string' ? event.methodologyAuthority.engineId : null }
        : null;
      next.pastCancelBoundary = false;
    },
    'step-start': (next, event) => {
      if (typeof event.stepId !== 'string') return;
      const row = upsertLiveRow(next.results, event);
      row.status = 'running';
      next.currentStepId = event.stepId;
      // Server time the step began; a legacy frame without it shows no clock.
      next.currentStepStartedAt = Number.isFinite(event.at) ? event.at : null;
      next.started = true;
      // One-way, as on the server: once the boundary step starts, no later step
      // makes the run cancellable again.
      if (event.pastCancelBoundary === true) next.pastCancelBoundary = true;
    },
    'step-done': (next, event) => settleLiveRow(next, event, 'done'),
    'step-blocked': (next, event) => settleLiveRow(next, event, 'blocked'),
    'cancel-requested': (next, event) => {
      next.cancelRequested = true;
      next.cancelFinishingStepId = typeof event.finishingStepId === 'string' ? event.finishingStepId : null;
    },
    'run-done': (next, event) => {
      next.done = true;
      next.result = event.result && typeof event.result === 'object' ? event.result : null;
      next.currentStepId = null;
      next.currentStepStartedAt = null;
    }
  };

  /**
   * Words for where a keep-running answer came from (#1708).
   * @type {Record<string, string>}
   */
  const KEEP_SOURCE_LABELS = {
    request: 'chosen for this wrap',
    project: 'project setting',
    default: 'default'
  };

  /**
   * #1708 — the drawer's line about the session, stated from the first frame.
   *
   * Conditional on purpose: the run has not finished, and a run that stops,
   * fails or is cancelled leaves the session running whatever was planned, so
   * the plan is never worded as what will happen.
   *
   * @param {object|null} live - Live state from `applyWrapStreamEvent`
   * @returns {string|null} Null when the run said nothing about it
   */
  function plannedSessionLine(live) {
    const state = live && typeof live === 'object' ? live : {};
    const parts = [];
    if (state.sessionOutcomePlanned === 'keep' || state.sessionOutcomePlanned === 'end') {
      const verb = state.sessionOutcomePlanned === 'keep' ? 'keep the session running' : 'end the session';
      const source = KEEP_SOURCE_LABELS[state.keepSource];
      parts.push(`If this wrap completes, it will ${verb}${source ? ` (${source})` : ''}.`);
    }
    // #1738 — said from the first frame, so an operator watching knows before
    // the last row that this wrap is a checkpoint and not a release.
    if (state.methodologyAuthority && state.methodologyAuthority.state === 'withheld') {
      const engine = state.methodologyAuthority.engineId || 'this';
      parts.push(`It will not merge or release: the ${engine} engine cannot run this project's methodology.`);
    }
    return parts.length > 0 ? parts.join(' ') : null;
  }

  /**
   * #1707 — the live drawer's Cancel control, from the live view and whatever
   * this page knows about a cancel it sent.
   *
   * Three states, never a control that promises more than the server does:
   *   - before the cancel boundary: "Cancel wrap", enabled;
   *   - a cancel accepted: disabled, saying which step is still finishing;
   *   - past the boundary: no button, and a note that the wrap continues,
   *     naming the step it is actually on (continuity and handoff run after
   *     the commit, so "committing" would be false most of that time).
   *
   * @param {object|null} live - Live state from `applyWrapStreamEvent`
   * @param {{requested?: boolean, finishingStepId?: (string|null)}} [cancel] - This page's own accepted cancel, shown
   *   before the run's `cancel-requested` event reaches it; the event alone is enough for every other watcher
   * @returns {{show: boolean, disabled: boolean, label: string, note: string|null}}
   */
  function liveCancelControl(live, cancel) {
    const state = live && typeof live === 'object' ? live : {};
    const current = typeof state.currentStepId === 'string' ? state.currentStepId : null;
    if (state.done === true) return { show: false, disabled: true, label: 'Cancel wrap', note: null };
    if (state.pastCancelBoundary === true) {
      return {
        show: false,
        disabled: true,
        label: 'Cancel wrap',
        note: `Past the point of cancellation; the wrap continues${current ? ` (now at "${current}")` : ''}.`
      };
    }
    if ((cancel && cancel.requested === true) || state.cancelRequested === true) {
      const finishing = (cancel && cancel.finishingStepId) || state.cancelFinishingStepId || current;
      return {
        show: true,
        disabled: true,
        label: 'Cancelling…',
        note: finishing
          ? `Cancel accepted. "${finishing}" is finishing; the wrap stops before the next step.`
          : 'Cancel accepted. The wrap stops before its next step.'
      };
    }
    return { show: true, disabled: false, label: 'Cancel wrap', note: null };
  }

  /**
   * #185 — the live view as a `pipelineResult`, so the rows render through
   * `buildStepRow` and "Copy report" serialises the run so far through
   * `buildReportText`, both unchanged. `ok` mirrors "has it halted", the way
   * the runner's own `ok` is `blockedAt === null`; `commitSha` stays null
   * because nothing has committed until the final result says so.
   *
   * @param {object|null} live - Live state from `applyWrapStreamEvent`
   * @returns {{ok: boolean, blockedAt: string|null, results: object[], commitSha: null, summary: null, error: null}}
   */
  function liveWrapAsPipelineResult(live) {
    const state = live && typeof live === 'object' && Array.isArray(live.results) ? live : emptyWrapLive();
    return {
      ok: state.blockedAt === null,
      blockedAt: state.blockedAt,
      results: state.results.map((r) => ({ ...r })),
      commitSha: null,
      summary: null,
      error: null
    };
  }

  /**
   * #185 — the drawer banner while a wrap is running: which step it is on,
   * out of how many. Always the `running` tone — a live wrap has no verdict
   * yet, and painting a provisional success or failure on a run that is
   * still moving is the false-report class this drawer exists to end. A halt
   * seen mid-stream is named, but still as "wrapping": the final report is
   * the runner's to deliver.
   *
   * A Retry's run says "Retrying" throughout, so the operator can tell the new
   * pipeline walking its steps from the one whose report was just on screen.
   *
   * @param {object|null} live - Live state from `applyWrapStreamEvent`
   * @param {{retry?: boolean}} [opts]
   * @returns {{label: string, tone: 'running', detail: string|null}}
   */
  function summarizeLiveStatus(live, opts) {
    const state = live && typeof live === 'object' && Array.isArray(live.results) ? live : emptyWrapLive();
    const verb = opts && opts.retry === true ? 'Retrying' : 'Wrapping';
    if (!state.started) return { label: `${verb} — starting…`, tone: 'running', detail: null };
    const total = state.results.length;
    const current = state.currentStepId ? state.results.find((r) => r.stepId === state.currentStepId) : null;
    if (current) {
      const ordinal = state.results.indexOf(current) + 1;
      return {
        label: `${verb} — step ${ordinal} of ${total}`,
        tone: 'running',
        detail: `${KIND_LABELS[current.kind] || current.kind || 'step'} (${current.stepId})`
      };
    }
    if (state.blockedAt) {
      return { label: `${verb} — stopped at "${state.blockedAt}"`, tone: 'running', detail: 'waiting for the final report' };
    }
    const settled = state.results.filter((r) => r.status !== 'pending' && r.status !== 'running').length;
    return { label: `${verb} — ${settled} of ${total} steps settled`, tone: 'running', detail: null };
  }

  /**
   * #185 — the banner when the stream failed for good mid-wrap. The wrap is
   * unaffected (the pipeline never waits on a spectator); the page falls back
   * to polling the run's status, and the drawer says so rather than leaving a
   * frozen "step 4 of 14" that reads as a hung wrap.
   * @returns {{label: string, tone: 'running', detail: string}}
   */
  function streamUnavailableStatus() {
    return {
      label: 'Wrapping — live progress unavailable',
      tone: 'running',
      detail: 'the wrap is still running; checking its status — the report opens when it finishes'
    };
  }

  /**
   * A running step taking longer than this turns the Wrap button amber and says
   * so on its row. Past a content step's quiet fallback (60s), short of its
   * maximum wait (5min), so a step still inside an honest wait reads amber
   * before it times out.
   * @type {number}
   */
  const SLOW_STEP_MS = 120 * 1000;

  /**
   * Milliseconds since a server timestamp, on this page's clock.
   * @param {number|null} serverAt - Server epoch ms
   * @param {number|null} skewMs - From `foldSkew`; treated as 0 when unknown
   * @param {number} nowMs - This page's `Date.now()`
   * @returns {number|null} Null when there is no timestamp to measure from
   */
  function elapsedSince(serverAt, skewMs, nowMs) {
    if (!Number.isFinite(serverAt) || !Number.isFinite(nowMs)) return null;
    const skew = Number.isFinite(skewMs) ? skewMs : 0;
    return Math.max(0, nowMs - skew - serverAt);
  }

  /**
   * `m:ss`, or `h:mm:ss` from an hour.
   * @param {number} ms - Duration
   * @returns {string}
   */
  function formatElapsed(ms) {
    const total = Math.floor(Math.max(0, Number.isFinite(ms) ? ms : 0) / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = String(total % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }

  /**
   * Where a live run is and how long its current step has run.
   * @param {object|null} live - Live state from `applyWrapStreamEvent`
   * @param {number} nowMs - This page's clock
   * @returns {{stepId: string, ordinal: number, total: number, elapsedMs: number|null, slow: boolean}|null}
   *   Null when no step is running
   */
  function liveStepTiming(live, nowMs) {
    if (!live || typeof live !== 'object' || !Array.isArray(live.results) || !live.currentStepId) return null;
    const index = live.results.findIndex((r) => r.stepId === live.currentStepId);
    if (index === -1) return null;
    const elapsedMs = elapsedSince(live.currentStepStartedAt, live.skewMs, nowMs);
    return {
      stepId: live.currentStepId,
      ordinal: index + 1,
      total: live.results.length,
      elapsedMs,
      slow: elapsedMs !== null && elapsedMs >= SLOW_STEP_MS
    };
  }

  /**
   * What a handback (the fix sent to the session for a blocked step) means for
   * the blocked row and for Retry. Retry is never disabled by it: `retryReady`
   * only emphasises the button.
   *
   * @param {object|null} handback - From `POST /wrap/handback`, its stream, or `GET /wrap/status`
   * @param {{nowMs: number, skewMs?: number|null}} opts
   * @returns {{state: string, detail: string, tone: 'working'|'ready'|'problem', retryReady: boolean, canResend: boolean}|null}
   *   Null when there is no handback worth showing
   */
  function handbackView(handback, opts) {
    if (!handback || typeof handback !== 'object' || typeof handback.state !== 'string') return null;
    const o = opts || {};
    switch (handback.state) {
      case 'working': {
        const elapsed = elapsedSince(handback.startedAt, o.skewMs, o.nowMs);
        return {
          state: 'working',
          detail: `Fixing in the session${elapsed === null ? '…' : ` · ${formatElapsed(elapsed)}`}`,
          tone: 'working',
          retryReady: false,
          canResend: false
        };
      }
      case 'ready':
        return {
          state: 'ready',
          // "Finished", not "fixed": seen live, a session handed a changelog block
          // it judged unwarranted finished by recommending Skip & note instead.
          detail: 'The session finished — read its reply in the terminal, then Retry.',
          tone: 'ready',
          retryReady: true,
          canResend: true
        };
      case 'quiet':
        // Silence is not "done": a session handed a fix often stops to ask the
        // operator something. So Retry is not lit, and the row says where to look.
        return {
          state: 'quiet',
          detail: 'The session went quiet without saying it finished — it may be waiting on you. Check the terminal, then Retry.',
          tone: 'problem',
          retryReady: false,
          canResend: true
        };
      case 'timed-out':
      case 'failed':
        return {
          state: handback.state,
          detail: `${handback.error || 'The session did not say it finished.'} Check the terminal, then Retry.`,
          tone: 'problem',
          retryReady: false,
          canResend: true
        };
      default:
        return null;
    }
  }

  /**
   * The Retry button's label: a ticked skip wins (the run will skip, and the
   * label must say so), then a finished handback's "Ready: Retry".
   * @param {{skipChosen?: boolean, handbackReady?: boolean}} opts
   * @returns {string}
   */
  function retryLabel(opts) {
    const o = opts || {};
    if (o.skipChosen) return 'Skip & continue';
    if (o.handbackReady) return 'Ready: Retry';
    return 'Retry';
  }

  /**
   * What a wrap that did not finish is called on its button. Blocked only where
   * a step stopped it, as `outcomeOf` in `lib/wrap-run-registry.js` decides for
   * the lists, so the button and the lane's sign say the same (#4312).
   * @param {object} result - A settled run's result with `ok: false`
   * @returns {string}
   */
  function stoppedWrapLabel(result) {
    if (result.outcome === 'cancelled') return 'Wrap cancelled';
    return result.pipelineResult && result.pipelineResult.blockedAt ? 'Wrap blocked' : 'Wrap failed';
  }

  /**
   * The Wrap button while the page follows a run — the run's surface when the
   * popover is closed. `mode: 'confirm'` opens the wrap modal (no run to show);
   * `mode: 'toggle'` opens or closes the popover. A slow step is marked with a
   * glyph and in `ariaLabel`, not by colour alone.
   *
   * @param {object|null} run - `tcWrapRunController` state
   * @param {{nowMs: number, sessionEnded?: boolean, wrapCompleted?: boolean}} opts
   * @returns {{label: string, ariaLabel: string, mode: 'confirm'|'toggle', slow: boolean, disabled: boolean}}
   */
  function wrapButtonView(run, opts) {
    const o = opts || {};
    const nowMs = Number.isFinite(o.nowMs) ? o.nowMs : 0;
    const phase = run && typeof run.phase === 'string' ? run.phase : 'idle';
    const toggle = (label, ariaLabel, slow) => ({ label, ariaLabel, mode: 'toggle', slow: Boolean(slow), disabled: false });
    switch (phase) {
      case 'starting':
        return toggle('Wrapping…', 'Wrap starting — show progress');
      case 'following': {
        const t = liveStepTiming(run.live, nowMs);
        if (!t) return toggle('Wrapping…', 'Wrapping — show progress');
        const time = t.elapsedMs === null ? '' : ` · ${formatElapsed(t.elapsedMs)}`;
        return toggle(
          `${t.slow ? '⚠ ' : ''}Wrapping ${t.ordinal}/${t.total}${time}`,
          `Wrapping, step ${t.ordinal} of ${t.total}${time ? `, running ${formatElapsed(t.elapsedMs)}` : ''}${t.slow ? ', taking long' : ''} — show progress`,
          t.slow
        );
      }
      case 'settled': {
        const result = run.result;
        if (result && result.ok === false) {
          const hb = handbackView(run.handback, { nowMs, skewMs: run.live && run.live.skewMs });
          if (hb && hb.state === 'working') {
            const elapsed = elapsedSince(run.handback.startedAt, run.live && run.live.skewMs, nowMs);
            const time = elapsed === null ? '…' : ` · ${formatElapsed(elapsed)}`;
            return toggle(`Fixing${time}`, `Wrap blocked; the session is fixing it${elapsed === null ? '' : `, ${formatElapsed(elapsed)}`} — show the report`);
          }
          if (hb && hb.retryReady) return toggle('Ready: Retry', 'Wrap blocked; the session finished its fix — show the report');
          if (hb && hb.state === 'quiet') return toggle('Check terminal', 'Wrap blocked; the session went quiet without finishing — show the report');
          const stopped = stoppedWrapLabel(result);
          return toggle(stopped, `${stopped} — show the report`);
        }
        return toggle('Wrapped', 'Wrap finished — show the report');
      }
      case 'stalled':
        return toggle('Wrap: not reporting', 'Wrap stopped reporting — show details');
      case 'lost':
        return toggle('Wrap: lost track', 'Lost track of the wrap — show details');
      case 'refused':
        if (run.result) return toggle(stoppedWrapLabel(run.result), 'Retry was refused — show the report');
        break;
      default:
        break;
    }
    return {
      label: 'Wrap',
      ariaLabel: 'Wrap this session',
      mode: 'confirm',
      slow: false,
      disabled: Boolean(o.sessionEnded || o.wrapCompleted)
    };
  }

  /**
   * #185 — the stream URL for a run, encoded the way the other wrap routes
   * are addressed.
   * @param {string} projectName
   * @param {string} runId - From the wrap POST / `GET /wrap/status`
   * @returns {string}
   */
  function wrapStreamUrl(projectName, runId) {
    return `/api/sessions/${encodeURIComponent(projectName)}/wrap/stream/${encodeURIComponent(runId)}`;
  }

  const helpers = {
    plannedSessionLine,
    liveCancelControl,
    KIND_LABELS,
    KIND_DESCRIPTIONS,
    STATUS_META,
    buildStepRow,
    composeHandbackPrompt,
    deriveDetail,
    summarizePipelineStatus,
    wrapPrInfo,
    prOutcomeBanner,
    composeReleaseBanner,
    renderDocsParityControl,
    handoffPublicationNote,
    summarizeSkips,
    decisionWidgetForBlockedStep,
    prCheckResolutionWidget,
    pathDecisionWidget,
    pathDecisionLabel,
    recommendationLabel,
    normalizeManifest,
    projectManifest,
    recommendationsToApply,
    bulkPathDecisions,
    bulkPathDecisionSummary,
    pruneProtectedDecisions,
    pruneUpstreamDecisions,
    accumulatePathDecisionBasis,
    rowManifest,
    secretScanPhrase,
    releaseDecisionWidget,
    untrackOfferWidget,
    replayChoicesFromOptions,
    accumulatePathDecisions,
    planPickerWidget,
    ruleProposalWidget,
    collectOptionsFromAccessors,
    accumulateAiContentSkips,
    buildReportText,
    shouldStartEndedCountdown,
    isStrandedWrap,
    applyWrapStreamEvent,
    WRAP_STREAM_FOLDS,
    liveWrapAsPipelineResult,
    summarizeLiveStatus,
    streamUnavailableStatus,
    wrapStreamUrl,
    SLOW_STEP_MS,
    foldSkew,
    elapsedSince,
    formatElapsed,
    liveStepTiming,
    handbackView,
    retryLabel,
    wrapButtonView,
    // Exposed for tests: this is the LAST hop the delivery tri-state crosses,
    // and it is where the value died once already — the row is rebuilt from an
    // explicit field list, so a field nobody names here is silently dropped.
    // Nothing asserted the copy, which meant deleting the line left the suite
    // green.
    settleLiveRow
  };

  // Browser: attach to window so session.js can call helpers.
  // Node (tests): expose via module.exports.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = helpers;
  }
  if (global) {
    global.tcWrapDrawerHelpers = helpers;
  }
})(typeof window !== 'undefined' ? window : null);
