'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow, makeStorage, mountShell } = require('./helpers/v6-shell');

describe('the unified 3-category Waiting-on panel (#3105)', () => {
  const G = loadV6Shell();

  describe('tcV6ExtractCliGates', () => {
    // Corroborating selector line placed BEFORE the phrase in each fixture
    // (i.e. nearer-first scan order reaches the phrase first): the scan
    // returns on the FIRST match it reaches, so a selector line AFTER the
    // phrase would be hit on its own, independently, before the loop ever
    // reaches the phrase — these fixtures exercise the corroboration check
    // itself, not the (also-real, independently-sufficient) selector path.
    it('detects a folder-trust prompt, corroborated by a selector line nearby', () => {
      const out = G.tcV6ExtractCliGates(['❯ 1. Yes, proceed', 'Do you trust the files in this folder?']);
      assert.deepEqual([out.kind, out.text], ['trust', 'Do you trust the files in this folder?']);
      assert.deepEqual(plain(out.options.map((o) => o.key)), ['y', 'n']);
    });

    it('detects a tool/bash permission phrase, corroborated by a selector line nearby', () => {
      assert.equal(G.tcV6ExtractCliGates(['❯ 1. Yes', 'Do you want to proceed?']).kind, 'permission');
      assert.equal(G.tcV6ExtractCliGates(['❯ 1. Allow', 'Run command?']).kind, 'permission');
      assert.deepEqual(plain(G.tcV6ExtractCliGates(['❯ 1. Allow', 'Allow once?']).options.map((o) => o.key)), ['1', '2', '3']);
    });

    // #3546 PRR round 2: a standalone `(y/n)` suffix is its OWN
    // corroborating chrome — that structured shape is not something
    // ordinary prose ends a sentence with, unlike the bare phrases above —
    // so it detects with no separate selector line anywhere nearby.
    it('detects a standalone inline (y/n) permission prompt with no selector line at all', () => {
      const out = G.tcV6ExtractCliGates(['Apply this diff? (y/n)']);
      assert.equal(out.kind, 'permission');
      assert.deepEqual(plain(out.options.map((o) => o.key)), ['1', '2', '3']);
      assert.equal(G.tcV6ExtractCliGates(['Run command? (yes/no)']).kind, 'permission');
    });

    it('detects a numbered CLI selector menu by its first option', () => {
      const out = G.tcV6ExtractCliGates(['❯ 1. Yes, allow', '  2. No']);
      assert.equal(out.kind, 'selector');
    });

    // #3774/#3546: `CLI_GATE_PERMISSION`/`CLI_GATE_TRUST` are anchored to
    // the whole trimmed line, never a substring, so ordinary prose that
    // merely CONTAINS one of these phrases mid-sentence never matches —
    // only an exact match (plus an optional trailing "?") on its own line
    // does, the same as a real CLI dialog actually renders it.
    it('never matches ordinary prose that merely CONTAINS a trust/permission phrase mid-sentence', () => {
      assert.equal(G.tcV6ExtractCliGates(['How do you want to proceed on (1) the branch name, (2) the PR title?']), null);
      assert.equal(G.tcV6ExtractCliGates(['### How Do You Want to Proceed?']), null);
      assert.equal(G.tcV6ExtractCliGates(['Should we trust the files in this folder or review them first?']), null);
    });

    // #3546 PRR round 1: an exact-phrase match alone is STILL not enough —
    // a real CLI dialog always draws its own numbered selector chrome close
    // by; without it, the bare words are indistinguishable from an
    // assistant's own prose asking the identical question.
    it('a bare trust/permission phrase with no corroborating CLI selector chrome anywhere nearby is never a gate', () => {
      assert.equal(G.tcV6ExtractCliGates(['Do you want to proceed?']), null);
      assert.equal(G.tcV6ExtractCliGates(['Do you trust the files in this folder?']), null);
      assert.equal(G.tcV6ExtractCliGates(['⏺ The branch is clean.', 'Do you want to proceed?', '', 'Should I push it?']), null);
    });

    // #3774 PRR round 1: `atRest` (the session status poll's own
    // `isSessionStatusAtRest`) is a stronger, independent signal — a
    // genuine dialog/menu always reads `idle: false` from that SAME poll
    // (assessSessionIdle never classifies one as an at-rest reason), so a
    // confirmed-at-rest session can never genuinely be showing one,
    // whatever the pane text still contains from before.
    it('an otherwise fully corroborated gate is still suppressed once the session status poll confirms the engine is at rest', () => {
      const lines = ['Do you want to proceed?', '❯ 1. Yes'];
      assert.equal(G.tcV6ExtractCliGates(lines).kind, 'selector', 'sanity: genuinely a gate without the atRest signal');
      assert.equal(G.tcV6ExtractCliGates(lines, true), null, 'atRest=true overrides any text match');
    });

    it('a permission phrase stuck 10+ lines back in scrollback, past newer turns, is never returned (#3774)', () => {
      const old = ['Do you want to proceed?', '❯ 1. Yes'];
      const newer = Array.from({ length: 10 }, (_, i) => `assistant turn ${i}`);
      assert.equal(G.tcV6ExtractCliGates([...old, ...newer]), null, 'the matched line (and its corroborating selector) scrolled out of the recency window');
    });

    it('returns null with no gate line, and ignores blank lines while scanning backward', () => {
      assert.equal(G.tcV6ExtractCliGates(['', '  ', 'just a normal reply']), null);
      assert.equal(G.tcV6ExtractCliGates(null), null);
    });
  });

  describe('tcV6ExtractMultiChoice', () => {
    it('reads 1-4 sequential numbered choices and the question line before them', () => {
      const out = G.tcV6ExtractMultiChoice('Which approach?\n1. Branch from main\n2. Branch from the sprint branch\n3. Ask the Architect');
      assert.deepEqual(plain(out), { question: 'Which approach?', choices: ['Branch from main', 'Branch from the sprint branch', 'Ask the Architect'] });
    });

    it('requires at least 2 choices in sequence starting at 1', () => {
      assert.equal(G.tcV6ExtractMultiChoice('Only one option:\n1. Do it'), null);
      assert.equal(G.tcV6ExtractMultiChoice('Mislabeled:\n2. Skip to two\n3. Three'), null);
      assert.equal(G.tcV6ExtractMultiChoice(''), null);
    });

    // #3167: a declarative numbered list is syntactically identical to a real
    // multi-choice prompt -- 1-4 sequential numbering alone is not enough, the
    // preceding line must actually ask something or explicitly invite a choice.
    it('never renders a declarative numbered list as a multi-choice question (#3167)', () => {
      assert.equal(G.tcV6ExtractMultiChoice('What the code is doing right now:\n1. Reading the config\n2. Validating it'), null);
      assert.equal(G.tcV6ExtractMultiChoice('Here is the plan:\n1. Branch from main\n2. Open a PR'), null);
    });

    it('still reads a choice prompt that invites picking one in words, with no literal "?" (#3167)', () => {
      assert.deepEqual(plain(G.tcV6ExtractMultiChoice('Choose an approach:\n1. Branch from main\n2. Branch from the sprint branch')),
        { question: 'Choose an approach:', choices: ['Branch from main', 'Branch from the sprint branch'] });
      assert.notEqual(G.tcV6ExtractMultiChoice('Reply with one of the following:\n1. Yes\n2. No'), null);
      assert.notEqual(G.tcV6ExtractMultiChoice('Pick which option fits:\n1. Yes\n2. No'), null);
    });

    // #3361: asksQuestion's own "?" check matches anywhere in the line, so a
    // line that asks a real question and then trails off into a colon-
    // introduced list was read as the question itself — require the
    // question to actually END in "?" when it isn't one of MULTI_CHOICE_
    // PROMPT's imperative-choice phrases.
    it('does not read a colon-introduced list after an embedded "?" as a multi-choice question (#3361)', () => {
      assert.equal(G.tcV6ExtractMultiChoice('Why is X? Let\'s check why:\n1. Reason A\n2. Reason B'), null);
    });

    it('still reads a real question ending in "?" even with trailing punctuation (#3361)', () => {
      assert.deepEqual(plain(G.tcV6ExtractMultiChoice('Should I do this?"\n1. Yes\n2. No')),
        { question: 'Should I do this?"', choices: ['Yes', 'No'] });
    });
  });

  describe('tcV6ExtractOperatorTodo', () => {
    it('collects imperative items under each named header, stopping at a stop marker', () => {
      const text = 'All done.\nYOUR TURN:\n1. Review the PR.\n2. Merge it.\n---\nSTATE: clean';
      assert.deepEqual(plain(G.tcV6ExtractOperatorTodo(text)), ['Review the PR.', 'Merge it.']);
    });

    it('recognizes every named header and every stop marker', () => {
      for (const header of ['Next step:', 'Next steps:', 'Your ToDo:', 'Action required:', 'Operator action:']) {
        assert.deepEqual(plain(G.tcV6ExtractOperatorTodo(`${header}\n- Do the thing.`)), ['Do the thing.']);
      }
      assert.deepEqual(plain(G.tcV6ExtractOperatorTodo('YOUR TURN:\n- Do X.\n※ recap: done')), ['Do X.']);
      assert.deepEqual(plain(G.tcV6ExtractOperatorTodo('YOUR TURN:\n- Do X.\nSAFE TO CLEAR: yes')), ['Do X.']);
    });

    it('ignores a line with no header entirely', () => {
      assert.deepEqual(plain(G.tcV6ExtractOperatorTodo('No header here.\n- Do X.')), []);
    });

    it('does not require trailing punctuation (PRR-A R1 C3): the real-world examples end in "#171", a backtick, ")", "?" or nothing', () => {
      assert.deepEqual(plain(G.tcV6ExtractOperatorTodo('YOUR TURN:\n1. Merge PR #171\n2. Read `the plan`')), ['Merge PR #171', 'Read `the plan`']);
    });

    it('extracts inline numbered items written on the header line itself (#3105\'s own Monad-1 example)', () => {
      const text = "YOUR TURN: 1. Merge #171... 2. Read the testament plan... 3. Optionally confirm with Brooks...";
      assert.deepEqual(plain(G.tcV6ExtractOperatorTodo(text)), ['Merge #171...', 'Read the testament plan...', 'Optionally confirm with Brooks...']);
    });

    it('keeps a non-numbered inline header continuation as its own single item', () => {
      assert.deepEqual(plain(G.tcV6ExtractOperatorTodo('Next step: ask your friend to review')), ['ask your friend to review']);
    });

    it('stops at a blank line followed by non-list concluding prose, but not at a blank line between items', () => {
      assert.deepEqual(plain(G.tcV6ExtractOperatorTodo('YOUR TURN:\n- Do X.\n\n- Do Y.')), ['Do X.', 'Do Y.']);
      assert.deepEqual(plain(G.tcV6ExtractOperatorTodo('YOUR TURN:\n- Do X.\n\nThanks for your patience.')), ['Do X.']);
    });
  });

  describe('tcV6ExtractMultiChoice does not false-positive on a Your ToDo list (PRR-A R1 C3)', () => {
    it('a numbered YOUR TURN list is not also a multi-choice question', () => {
      assert.equal(G.tcV6ExtractMultiChoice('YOUR TURN:\n1. Review the PR.\n2. Merge it.'), null);
    });

    it('a genuine multi-choice question with no ToDo header still matches', () => {
      const out = G.tcV6ExtractMultiChoice('Which approach?\n1. Branch from main\n2. Branch from the sprint branch');
      assert.notEqual(out, null);
    });
  });

  describe('tcV6OpenQueuedPrompts', () => {
    it('lists queued prompts, numbering by position', () => {
      const out = G.tcV6OpenQueuedPrompts([{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }], null);
      assert.deepEqual(plain(out), [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }]);
    });

    it('auto-clears a queued prompt once its text is already pending/sent', () => {
      const out = G.tcV6OpenQueuedPrompts([{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }], [{ text: 'one' }]);
      assert.deepEqual(plain(out).map((p) => p.text), ['two']);
    });
  });

  describe('tcV6WaitingOnMarkup via tcV6ConversationViewMarkup', () => {
    const v = (chat) => ({ project: { id: 1, name: 'P' }, sessionId: 1, events: [], chat: Object.assign({ status: 'active', members: [] }, chat || {}) });

    it('renders nothing visible (no has-items anywhere) when all 3 categories are empty', () => {
      const html = G.tcV6ConversationViewMarkup(v({ live: { turns: [] } }));
      assert.match(html, /<div id="v6ChatWaitingOn" class="v6-waiting-on-panel">/);
      assert.match(html, /<h3 class="v6-waiting-on-heading">Waiting on:<\/h3>/, 'one outer header (#3131), not one per category');
      assert.doesNotMatch(html, /has-items/);
      assert.match(html, /<div id="v6ChatQuestion" class="v6-chat-question" role="status"/, '#v6ChatQuestion still exists for #3079 direct lookups');
    });

    it('merges a CLI gate, a multi-choice question and a direct question under one YOU (N) header', () => {
      const html = G.tcV6ConversationViewMarkup(v({
        live: { turns: [{ role: 'assistant', text: 'Pick one:\n1. A\n2. B' }], rawLines: ['❯ 1. Allow', 'Do you want to proceed?'], questions: ['Also, is this urgent?'] }
      }));
      assert.match(html, /YOU \(<span id="v6ChatWaitingOnYouCount">3<\/span>\)/);
      assert.match(html, /class="v6-chat-gate-card"><span class="v6-chat-question-text">Do you want to proceed\?/);
      assert.match(html, /<button type="button" class="v6-chat-gate-action" data-gate-key="1">1 \/ Allow<\/button>/);
      assert.match(html, /<button type="button" class="v6-chat-gate-dismiss" data-gate-text="Do you want to proceed\?"/, '#3774: a dismiss affordance on the gate card itself');
      assert.match(html, /class="v6-chat-choice-card"><span class="v6-chat-question-text">Pick one:<\/span>/);
      assert.match(html, /data-choice-key="1"[^>]*>1<\/button>/);
      assert.match(html, /data-choice-key="other">5 \/ Other<\/button>/);
      assert.match(html, /Also, is this urgent\?/);
    });

    it('a dismissed gate never renders, by text, until the matched line itself changes (#3774/#3546)', () => {
      const html = G.tcV6ConversationViewMarkup(v({
        live: { turns: [], rawLines: ['❯ 1. Allow', 'Do you want to proceed?'] },
        dismissedGates: ['Do you want to proceed?']
      }));
      assert.doesNotMatch(html, /v6-chat-gate-card/);
      assert.match(html, /<div id="v6ChatWaitingOn" class="v6-waiting-on-panel">/, 'no has-items at all — the dismissed gate was the only thing waiting');
    });

    it('never repeats a second "Waiting on you:" label inside the YOU section (PRR-B R1 warning 1)', () => {
      const html = G.tcV6ConversationViewMarkup(v({ live: { turns: [], questions: ['One?'] } }));
      assert.doesNotMatch(html, /Waiting on you:/);
    });

    it('folds the operator ToDo into the YOU group (#3131), with its own numbering and Clear button once it has more than one item', () => {
      const html = G.tcV6ConversationViewMarkup(v({
        live: { turns: [{ role: 'assistant', text: 'YOUR TURN:\n1. Review the PR.\n2. Merge it.' }] }
      }));
      assert.match(html, /YOU \(<span id="v6ChatWaitingOnYouCount">2<\/span>\)/, 'the ToDo items count toward the one YOU total');
      assert.match(html, /<span class="v6-waiting-on-subhead">Your ToDo<\/span>/);
      assert.match(html, /<ol id="v6ChatTodo"[^>]*><li><span class="v6-chat-question-badge" aria-hidden="true">1-<\/span> <span class="v6-chat-question-text">Review the PR\.<\/span>/);
      assert.match(html, /<button type="button" class="v6-waiting-on-todo-dismiss" data-text="Review the PR\."/);
      assert.match(html, /<button type="button" id="v6WaitingOnTodoClear"/);
      assert.doesNotMatch(html, /v6-chat-choice-card/, 'the ToDo list itself must not also render as a multi-choice question (PRR-A R1 C3)');
    });

    it('shows an AI section with Force and dismiss for each queued prompt', () => {
      const html = G.tcV6ConversationViewMarkup(v({ live: { turns: [] }, queuedPrompts: [{ id: 'q1', text: 'follow up' }] }));
      assert.match(html, /AI \(1\)/);
      assert.match(html, /<span class="v6-chat-question-text">follow up<\/span>/);
      assert.match(html, /class="v6-waiting-on-ai-force" data-id="q1"/);
      assert.match(html, /class="v6-waiting-on-ai-dismiss" data-id="q1"/);
    });

    it('shows a Fleet Member section for an outstanding outbound Medusa send, resolved to its display name (#3131)', () => {
      const html = G.tcV6ConversationViewMarkup(v({
        live: { turns: [], switchboard: [{ dir: 'out', text: 'tc message send tc-lane-pm-80246dee "status?"', to: 'tc-lane-pm-80246dee' }] },
        knownProjects: [{ name: 'TC-Lane-PM' }]
      }));
      assert.match(html, /<section class="v6-waiting-on-section v6-waiting-on-fleet has-items"[^>]*aria-label="Waiting on TC-Lane-PM"/);
      assert.match(html, /TC-Lane-PM \(1\)/);
      assert.match(html, /<span class="v6-chat-question-text">tc message send tc-lane-pm-80246dee &quot;status\?&quot;<\/span>/);
      assert.match(html, /class="v6-waiting-on-fleet-dismiss" data-key="tc-lane-pm-80246dee::tc message send tc-lane-pm-80246dee &quot;status\?&quot;"/);
    });

    it('falls back to the raw target id when no known project matches it (#3131)', () => {
      const html = G.tcV6ConversationViewMarkup(v({
        live: { turns: [], switchboard: [{ dir: 'out', text: 'tc message send mystery-workspace-abc123 "ping"', to: 'mystery-workspace-abc123' }] }
      }));
      assert.match(html, /mystery-workspace-abc123 \(1\)/);
    });

    it('auto-clears a Fleet Member section the instant an inbound reply follows the send (#3131)', () => {
      const html = G.tcV6ConversationViewMarkup(v({
        live: {
          turns: [],
          switchboard: [{ dir: 'out', text: 'tc message send tc-lane-pm-80246dee "status?"', to: 'tc-lane-pm-80246dee' },
            { dir: 'in', text: 'reply text' }]
        }
      }));
      assert.doesNotMatch(html, /v6-waiting-on-section v6-waiting-on-fleet/);
    });

    it('keeps only the latest outstanding send per target (#3131): a second send supersedes the first', () => {
      const html = G.tcV6ConversationViewMarkup(v({
        live: {
          turns: [],
          switchboard: [{ dir: 'out', text: 'first ask', to: 'tc-lane-pm-80246dee' },
            { dir: 'out', text: 'second ask', to: 'tc-lane-pm-80246dee' }]
        }
      }));
      // The fleet item's own markup, not the unrelated raw switchboard-log
      // entry elsewhere on the page (Under the Hood's traffic log shows
      // every raw send, not just the one still outstanding — a different,
      // unrelated marker, `v6-chat-switchboard-text`).
      assert.doesNotMatch(html, /v6-chat-question-text">first ask</);
      assert.match(html, /v6-chat-question-text">second ask</);
    });

    it('does not surface a Fleet Member section for a send with no parseable target', () => {
      const html = G.tcV6ConversationViewMarkup(v({
        live: { turns: [], switchboard: [{ dir: 'out', text: 'tc message send', to: null }] }
      }));
      assert.doesNotMatch(html, /v6-waiting-on-section v6-waiting-on-fleet/);
    });

    it('folds a section when its key is in the collapsed set, hiding its body and flipping the caret (#3131)', () => {
      const model = G.tcV6WaitingOnModel({ turns: [] }, { queuedPrompts: [{ id: 'q1', text: 'follow up' }] });
      const expanded = G.tcV6WaitingOnMarkup(model, new Set());
      assert.match(expanded, /<section class="v6-waiting-on-section v6-waiting-on-ai has-items"/);
      assert.match(expanded, /aria-expanded="true"[^>]*>\s*<span class="v6-waiting-on-caret" aria-hidden="true">▾<\/span> AI/);
      assert.doesNotMatch(expanded, /<div class="v6-waiting-on-body" hidden>/);
      const folded = G.tcV6WaitingOnMarkup(model, new Set(['ai']));
      assert.match(folded, /<section class="v6-waiting-on-section v6-waiting-on-ai has-items is-collapsed"/);
      assert.match(folded, /aria-expanded="false"[^>]*>\s*<span class="v6-waiting-on-caret" aria-hidden="true">▸<\/span> AI/);
      assert.match(folded, /<div class="v6-waiting-on-body" hidden>/);
    });

    it('a Clear on Your ToDo hides the same still-latest list, through the shell controller', () => {
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
      const live = { turns: [{ role: 'assistant', text: 'YOUR TURN:\n1. Review the PR.\n2. Merge it.' }] };
      shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'P' }, sessionId: 1, events: [], chat: { status: 'active', members: [], live } } });
      // This mini-dom's innerHTML parsing is flat (no nesting), so the
      // markup STRING is what a fresh/full render must be asserted
      // against; "Review the PR." legitimately also appears in the plain
      // chat bubble for this same reply, so the check is scoped to
      // #v6ChatTodo's own `<ol>` tag, not the page as a whole.
      const todoOl = () => (/<ol id="v6ChatTodo"[^>]*>([\s\S]*?)<\/ol>/.exec(root.innerHTML) || [])[1];
      assert.match(todoOl(), /Review the PR\./);
      doc.getElementById('v6WaitingOnTodoClear').dispatch('click');
      assert.equal(todoOl(), '', 'Clear emptied the <ol> on the very next full render');
      // The same still-latest reply stays cleared through a poll-time
      // targeted repaint too (#v6ChatTodo's own node is live-painted here,
      // not re-parsed, so reading it back directly is reliable now).
      shell.setLive({ peek: null, live });
      assert.equal(doc.getElementById('v6ChatTodo').innerHTML, '');
    });

    it('a poll never double-wires the YOU/AI fold toggle, which would otherwise flip it right back off (PRR-B R1 blocking 1a)', () => {
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
      const live = { turns: [], queuedPrompts: [{ id: 'q1', text: 'follow up' }] };
      shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'P' }, sessionId: 1, events: [], chat: { status: 'active', members: [], live } } });
      // Two polls in a row — a 4s setLive() -> paintWaitingOnExtras() ->
      // wireWaitingOn() cycle, exactly what the real symptom needs, and
      // never a full render in between.
      shell.setLive({ peek: null, live });
      shell.setLive({ peek: null, live });
      assert.doesNotMatch(root.innerHTML, /v6-waiting-on-ai is-collapsed/, 'not folded yet');
      doc.getElementById('v6WaitingOnToggle-ai').dispatch('click');
      assert.match(root.innerHTML, /v6-waiting-on-ai is-collapsed/, 'exactly one toggle landed, not two that cancelled out');
    });

    // The mini-dom's innerHTML parsing is flat and deliberately not a real
    // parser (_mini-dom.js's own doc): a full render's `root.innerHTML =
    // …` populates `root.innerHTML` (the STRING) correctly, but each
    // id-bearing descendant it registers is a BARE marker with no children
    // of its own — its `.innerHTML` reads '' until something explicitly
    // assigns it, which only a TARGETED poll-time update (paintWaitingOnExtras)
    // ever does. So the state right after a full render is read from
    // `root.innerHTML`; only the state after a poll is read from the
    // wrap's own node — the same reason the "Clear on Your ToDo" test
    // above reads #v6ChatTodo directly only after its own poll.
    it('a poll adds the Your ToDo Clear button and subhead the instant it crosses 1 to 2 items, and removes them going back (PRR-B R1 blocking 1b)', () => {
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
      const oneItem = { turns: [{ role: 'assistant', text: 'YOUR TURN:\n1. Review the PR.' }] };
      shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'P' }, sessionId: 1, events: [], chat: { status: 'active', members: [], live: oneItem } } });
      assert.match(root.innerHTML, /v6-waiting-on-subhead/, 'the subhead shows with just 1 item too (full render)');
      assert.doesNotMatch(root.innerHTML, /id="v6WaitingOnTodoClear"/, 'Clear needs more than 1 item (full render)');
      const todoWrap = () => doc.getElementById('v6ChatTodoWrap').innerHTML;
      const twoItems = { turns: [{ role: 'assistant', text: 'YOUR TURN:\n1. Review the PR.\n2. Merge it.' }] };
      shell.setLive({ peek: null, live: twoItems }); // a poll, not a full render
      assert.match(todoWrap(), /id="v6WaitingOnTodoClear"/, 'the poll added it once the count crossed to >1');
      shell.setLive({ peek: null, live: oneItem }); // back down to 1
      assert.doesNotMatch(todoWrap(), /id="v6WaitingOnTodoClear"/, 'and removed it going back');
    });

    it('a poll removes the AI Clear button the instant the queue\'s own auto-clear drops it from 2 to 1 item (PRR-B R1 blocking 1b)', () => {
      const { doc, root, shell } = mountShell({ tree: [], storage: null });
      shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'P' }, sessionId: 1, events: [], chat: { status: 'active', members: [], live: { turns: [] } } } });
      shell.queuePrompt(12, 'one'); // a full render each — fine, this just sets up the starting state
      shell.queuePrompt(12, 'two');
      assert.match(root.innerHTML, /id="v6WaitingOnAiClear"/, '2 items, Clear shown (full render)');
      // openQueuedPrompts auto-clears a queued item once its text shows as
      // already sent — a poll whose live turns now include "one" drops the
      // queue from 2 to 1 PURELY through setLive(), never queuePrompt's own
      // full render.
      shell.setLive({ peek: null, live: { turns: [{ role: 'user', text: 'one' }] } });
      assert.doesNotMatch(doc.getElementById('v6ChatAiWrap').innerHTML, /id="v6WaitingOnAiClear"/, 'the poll removed it once auto-clear dropped the count to 1');
    });

    it('a poll adds the YOU Clear button once direct questions cross 1 to 2 (PRR-B R1 blocking 1b)', () => {
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
      const one = { turns: [], questions: ['One?'] };
      shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'P' }, sessionId: 1, events: [], chat: { status: 'active', members: [], live: one } } });
      assert.doesNotMatch(root.innerHTML, /id="v6WaitingOnYouClear"/, '1 question, no Clear yet (full render)');
      const two = { turns: [], questions: ['One?', 'Two?'] };
      shell.setLive({ peek: null, live: two });
      assert.match(doc.getElementById('v6WaitingOnYouClearWrap').innerHTML, /id="v6WaitingOnYouClear"/, 'the poll added it once direct questions crossed to >1');
    });
  });
});

describe('the Medusa indicator, live through the controller (#3076)', () => {
  /** A live chat whose peek and Medusa status answer in sequence, one entry per read. */
  function mountMedusa(peeks, statuses) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    let p = 0;
    let s = 0;
    const calls = [];
    const api = async (url) => {
      calls.push(url);
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1592 };
      if (url === '/api/v6/projects/12/sessions/1592/conversation/events') return { events: [] };
      if (url === '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1') return { lines: peeks[Math.min(p++, peeks.length - 1)] };
      if (url === '/api/sessions/TC-Lane-PM/medusa/status') return statuses[Math.min(s++, statuses.length - 1)];
      return null;
    };
    const timers = [];
    const storage = makeStorage();
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => ({ ok: true }), storage,
      setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage, onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { shell, root, doc, timers, settle, calls, storage };
  }

  it('reads the status with the peek; the first reading never blinks, even with mail waiting', async () => {
    const m = mountMedusa([['> go']], [{ state: 'listening', unread: 2, enabled: true }]);
    await m.settle();
    assert.ok(m.calls.includes('/api/sessions/TC-Lane-PM/medusa/status'));
    assert.match(m.root.innerHTML, /class="v6-chat-medusa is-listening"/);
    assert.match(m.root.innerHTML, /<span id="v6ChatMedusaBadge" class="v6-chat-medusa-badge has-unread" aria-hidden="true">2<\/span>/);
  });

  it('more unread blinks the inbound head; a new send blinks the outbound head; a quiet poll stops both', async () => {
    const m = mountMedusa(
      [['> go'], ['> go'], ['> go', '⏺ Bash(tc message send peer "hi")'], ['> go', '⏺ Bash(tc message send peer "hi")']],
      [{ state: 'listening', unread: 0 }, { state: 'listening', unread: 1 }, { state: 'listening', unread: 1 }, { state: 'listening', unread: 1 }]);
    await m.settle();
    // Updated in place on an ordinary tick, so the button the operator may
    // be on is never replaced by THAT (Critic W1). #3201 narrows this one
    // guarantee deliberately: every SIDEBAR_EVERY_POLLS-th tick (here, the
    // 3rd) also piggybacks the consolidated Fleet Sidebar refresh
    // (loadProjects/loadEngineHealth), and this shell has no partial-update
    // path (render() is always a full root.innerHTML replace) -- so that
    // ONE tick genuinely redraws everything, including this button, by
    // design. captureViewState/restoreViewState still preserve scroll,
    // focus and the composer draft across it; re-querying the button
    // (rather than reusing a reference across ticks) reflects that.
    await m.timers[0]();
    let btn = m.doc.getElementById('v6ChatMedusa');
    assert.equal(btn.className, 'v6-chat-medusa is-listening is-flow-in');
    assert.equal(m.doc.getElementById('v6ChatMedusaBadge').textContent, '1');
    assert.equal(m.doc.getElementById('v6ChatMedusaBadge').className, 'v6-chat-medusa-badge has-unread');
    assert.equal(btn.getAttribute('aria-label'), 'Medusa: listening · 1 unread · on screen: 0 in, 0 out — open Under the Hood for the traffic');
    await m.timers[0]();
    btn = m.doc.getElementById('v6ChatMedusa');
    assert.equal(btn.className, 'v6-chat-medusa is-listening is-flow-out');
    assert.match(m.doc.getElementById('v6ChatSwitchboard').innerHTML, /is-out[\s\S]*tc message send peer/);
    await m.timers[0](); // the 3rd tick: also the #3201 sidebar-refresh piggyback
    btn = m.doc.getElementById('v6ChatMedusa');
    assert.equal(btn.className, 'v6-chat-medusa is-listening');
  });

  it('a quiet poll does not touch the indicator at all, and one that hides it removes it', async () => {
    const m = mountMedusa([['> go']], [{ state: 'listening', unread: 0 }, { state: 'listening', unread: 0 }, { state: 'listening', enabled: false }]);
    await m.settle();
    const slot = m.doc.getElementById('v6ChatMedusaSlot');
    let writes = 0;
    let html = slot.innerHTML;
    Object.defineProperty(slot, 'innerHTML', { configurable: true, get: () => html, set: (v) => { writes++; html = v; } });
    await m.timers[0]();
    assert.equal(writes, 0);
    await m.timers[0]();
    assert.equal(writes, 1);
    assert.equal(html, '');
  });

  it('a new wake on screen blinks the inbound head even before unread moves', async () => {
    const m = mountMedusa([['> go'], ['> go', '> [TangleClaw Switchboard] You have 1 unread']], [{ state: 'listening', unread: 1 }]);
    await m.settle();
    await m.timers[0]();
    assert.equal(m.doc.getElementById('v6ChatMedusa').className, 'v6-chat-medusa is-listening is-flow-in');
  });

  it('a failed status read keeps the last reading without blinking', async () => {
    const m = mountMedusa([['> go']], [{ state: 'listening', unread: 1 }, null]);
    await m.settle();
    const slot = m.doc.getElementById('v6ChatMedusaSlot');
    let writes = 0;
    Object.defineProperty(slot, 'innerHTML', { configurable: true, get: () => '', set: () => { writes++; } });
    await m.timers[0]();
    assert.equal(writes, 0, 'the indicator was neither emptied nor redrawn');
    // Nothing changed, so nothing was redrawn: the first render's markup stands.
    assert.match(m.root.innerHTML, /<button type="button" id="v6ChatMedusa" class="v6-chat-medusa is-listening" /);
    assert.match(m.root.innerHTML, /<span id="v6ChatMedusaBadge" class="v6-chat-medusa-badge has-unread" aria-hidden="true">1<\/span>/);
  });

  it('clicking it opens Under the Hood at the switchboard traffic, and remembers the drawer open', async () => {
    const m = mountMedusa([['> go']], [{ state: 'listening', unread: 0 }]);
    await m.settle();
    m.doc.getElementById('v6ChatMedusa').dispatch('click');
    assert.equal(m.doc.getElementById('v6ChatUnderHood').open, true);
    assert.equal(m.doc.activeElement, m.doc.getElementById('v6ChatSwitchboard'));
    // #3191: clicking the indicator also reveals the traffic it exists to
    // show — `is-traffic-hidden` must be gone by the next render, not just
    // the drawer open.
    m.shell.setTelemetry(null);
    assert.match(m.root.innerHTML, /<details id="v6ChatUnderHood" class="v6-chat-under-hood" open>/);
  });
});

describe('the footer status bar (#3079)', () => {
  const G = loadV6Shell();
  const bar = { scope: 'global', metrics: { activeSessions: { value: 4, confidence: 'observed' }, health: { value: 'ok', confidence: 'estimated' } } };

  it('carries Active sessions, Health and Version, announced, beside the hidden watermark word', () => {
    const html = G.tcV6WatermarkFooterMarkup(true, bar);
    assert.match(html, /^<footer id="v6ShellFooter" class="v6-shell-watermark has-status"><div id="v6ShellStatusBar" class="v6-shell-status-bar" role="status" aria-label="Server status">/);
    assert.deepEqual([...html.matchAll(/title="([A-Za-z ]+):/g)].map((x) => x[1]), ['Health', 'Active sessions', 'Version']); // #3973: Health first, a phone cuts the row off
    assert.match(html, /<span class="v6-shell-watermark-mark" aria-hidden="true">TangleClaw<\/span><\/footer>$/);
    assert.doesNotMatch(html, /<footer[^>]*aria-hidden/);
  });

  it('with the watermark off it is the status bar alone; with no readings yet (bar: null) the empty status container still exists (#3117)', () => {
    assert.doesNotMatch(G.tcV6WatermarkFooterMarkup(false, bar), /v6-shell-watermark-mark|>TangleClaw</);
    assert.match(G.tcV6WatermarkFooterMarkup(false, bar), /id="v6ShellStatusBar"/);
    // #3117: an EXPLICIT null (the v6 shell's own pre-telemetry render) still
    // gets #v6ShellStatusBar, empty, so #dashStats always has somewhere to
    // move into — unlike omitting `bar` entirely (a caller with no status concept).
    assert.equal(G.tcV6WatermarkFooterMarkup(true, null),
      '<footer id="v6ShellFooter" class="v6-shell-watermark has-status"><div id="v6ShellStatusBar" class="v6-shell-status-bar" role="status" aria-label="Server status"></div><span class="v6-shell-watermark-mark" aria-hidden="true">TangleClaw</span></footer>');
    assert.equal(G.tcV6WatermarkFooterMarkup(false, null),
      '<footer id="v6ShellFooter" class="v6-shell-watermark has-status"><div id="v6ShellStatusBar" class="v6-shell-status-bar" role="status" aria-label="Server status"></div></footer>');
    assert.equal(G.tcV6WatermarkFooterMarkup(true), '<footer class="v6-shell-watermark" aria-hidden="true">TangleClaw</footer>', 'omitting bar entirely keeps the old no-status-concept behavior');
    assert.equal(G.tcV6WatermarkFooterMarkup(false), '');
  });

  it('the header bar no longer carries them, in a chat or outside one', () => {
    const header = G.tcV6TelemetryHeaderMarkup(bar);
    assert.doesNotMatch(header, /Active sessions|Health|Version/);
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
    shell.setTelemetry(bar);
    const html = root.innerHTML;
    assert.equal((html.match(/title="Active sessions:/g) || []).length, 1);
    assert.ok(html.indexOf('title="Active sessions:') > html.indexOf('<footer id="v6ShellFooter" class="v6-shell-watermark has-status">'));
  });
});

describe('a slim top bar in the v6 shell (#3079)', () => {
  const G = loadV6Shell();
  /**
   * A small tree with real sibling order — what the tuck needs that the
   * shared mini-DOM does not model (insertBefore and nextSibling).
   */
  function makeHeader() {
    const byId = {};
    const node = (tag, id, className) => {
      const classes = new Set(String(className || '').split(/\s+/).filter(Boolean));
      const el = {
        tagName: tag.toUpperCase(), id: id || '', childNodes: [], parentNode: null, attrs: {}, listeners: {}, open: false, textContent: '', title: '',
        get className() { return [...classes].join(' '); }, set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
        classList: { contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
        get nextSibling() { const p = el.parentNode; return p ? p.childNodes[p.childNodes.indexOf(el) + 1] || null : null; },
        setAttribute(k, v) { el.attrs[k] = String(v); },
        addEventListener(t, fn) { (el.listeners[t] = el.listeners[t] || []).push(fn); },
        appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = el; el.childNodes.push(c); return c; },
        insertBefore(c, ref) { if (c.parentNode) c.remove(); c.parentNode = el; el.childNodes.splice(el.childNodes.indexOf(ref), 0, c); return c; },
        remove() { const p = el.parentNode; if (p) p.childNodes.splice(p.childNodes.indexOf(el), 1); el.parentNode = null; if (el.id && byId[el.id] === el && !isAttached(el)) { /* kept findable, as getElementById is only asked of attached ids below */ } },
        querySelector(sel) { for (const c of el.childNodes) { if (sel === '.dash-actions' && c.classList.contains('dash-actions')) return c; const d = c.querySelector(sel); if (d) return d; } return null; }
      };
      if (id) byId[id] = el;
      return el;
    };
    const body = node('body');
    const isAttached = (el) => { let p = el; while (p) { if (p === body) return true; p = p.parentNode; } return false; };
    const left = body.appendChild(node('div', '', 'dash-auth'));
    ['signOutBtn', 'ttydNotice'].forEach((id) => left.appendChild(node('button', id)));
    const actions = body.appendChild(node('div', '', 'dash-actions'));
    ['v6ViewToggleBtn', 'masterToggle', 'advisorToggle', 'portsToggle', 'usageToggle', 'groupsToggle', 'openclawToggle',
      'auditToggle', 'fleetRecoveryToggle', 'rulesToggle', 'gearBtn'].forEach((id) => actions.appendChild(node('button', id)));
    const doc = {
      body,
      createElement: (tag) => node(tag),
      getElementById: (id) => (byId[id] && isAttached(byId[id]) ? byId[id] : null),
      querySelector: (sel) => body.querySelector(sel),
      _register: (el) => { if (el.id) byId[el.id] = el; }
    };
    const ids = (el) => el.childNodes.map((c) => c.id);
    return { doc, body, left, actions, ids };
  }

  it('#3153: leaves every admin control inline in the bar — no More menu is ever created', () => {
    const h = makeHeader();
    const before = h.ids(h.actions);
    G.tcV6TuckAdminControls(h.doc, true);
    assert.ok(h.body.classList.contains('v6-shell-active'));
    assert.deepEqual(h.ids(h.actions), before, 'nothing moved out of .dash-actions');
    assert.equal(h.doc.getElementById('v6AdminMenu'), null, 'the "⋯ More" menu is retired');
    assert.equal(h.doc.getElementById('v6AdminMenuPanel'), null);
    assert.deepEqual(h.ids(h.left), ['signOutBtn', 'ttydNotice'], 'Sign out stays in .dash-auth, inline, same as always');
  });

  it('#3153: is safe to repeat on every render — still idempotent with nothing left to tuck', () => {
    const h = makeHeader();
    const before = h.ids(h.actions);
    G.tcV6TuckAdminControls(h.doc, true);
    G.tcV6TuckAdminControls(h.doc, true);
    assert.deepEqual(h.ids(h.actions), before);
    G.tcV6TuckAdminControls(h.doc, false);
    assert.ok(!h.body.classList.contains('v6-shell-active'));
    assert.deepEqual(h.ids(h.actions), before);
  });

  it('ui.js runs it from the shell\'s render hook with whether the shell shows', () => {
    const UI = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
    assert.match(UI, /if \(typeof window\.tcV6TuckAdminControls === 'function'\) window\.tcV6TuckAdminControls\(document, active\);/);
  });
});

describe('V629 styles (#3076, #3079)', () => {
  const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

  it('tints each turn in its accent colour, in both themes, under a 1.5px dashed divider in that colour', () => {
    assert.match(CSS, /\.v6-conversation-event\.is-user \{\s*background: rgba\(56, 139, 253, 0\.07\);\s*\}/);
    assert.match(CSS, /\.v6-conversation-event\.is-assistant \{\s*background: rgba\(46, 160, 67, 0\.06\);\s*\}/);
    assert.match(CSS, /\[data-theme="light"\] \.v6-conversation-event\.is-user \{\s*background: rgba\(9, 105, 218, 0\.07\);\s*\}/);
    assert.match(CSS, /\[data-theme="light"\] \.v6-conversation-event\.is-assistant \{\s*background: rgba\(26, 127, 55, 0\.07\);\s*\}/);
    assert.match(CSS, /\.v6-conversation-event > \.v6-conversation-content \{[^}]*border-top: 1\.5px dashed/);
    assert.match(CSS, /\.v6-conversation-event\.is-user > \.v6-conversation-content \{\s*border-top-color: #58a6ff;\s*\}/);
    assert.match(CSS, /\.v6-conversation-event\.is-assistant > \.v6-conversation-content \{\s*border-top-color: #56d364;\s*\}/);
  });

  it('keeps the hidden delegate picker out of sight, and gives each dismiss button a 44px target', () => {
    assert.match(CSS, /\.v6-chat-delegate-label\[hidden\] \{\s*display: none;\s*\}/);
    assert.match(CSS, /\.v6-chat-question-dismiss \{[^}]*min-width: 44px;\s*min-height: 44px;/);
  });

  it('blinks the Medusa heads only for traffic, and not at all under reduced motion', () => {
    assert.match(CSS, /\.v6-chat-medusa\.is-flow-in \.v6-medusa-head--in,\s*\.v6-chat-medusa\.is-flow-out \.v6-medusa-head--out \{[^}]*animation: v6-medusa-blink/);
    assert.match(CSS, /@media \(prefers-reduced-motion: reduce\) \{\s*\.v6-chat-medusa \.v6-medusa-head \{\s*animation: none;/);
  });

  it('lays the footer out as a status bar', () => {
    assert.match(CSS, /\.v6-shell-watermark\.has-status \{[^}]*display: flex;[^}]*opacity: 1;/);
  });

  it('#3153: the retired More menu leaves no styling behind', () => {
    assert.doesNotMatch(CSS, /\.v6-admin-menu\s*\{/);
    assert.doesNotMatch(CSS, /\.v6-admin-menu-panel\s*\{/);
  });
});

describe('a message longer than the command route takes (#3079 item 5)', () => {
  /**
   * A live chat that records what it uploads and sends. `upload` answers the
   * secure-clipboard POST (null = refused).
   */
  function mountLong(opts) {
    const o = opts || {};
    const G = loadV6Shell();
    G.TextEncoder = TextEncoder;
    G.btoa = btoa;
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const uploads = [];
    const listings = [];
    const sends = [];
    const events = [];
    const api = async (url, init) => {
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1592 };
      if (/conversation\/events/.test(url)) return { events: events.map((e, i) => ({ seq: i + 1, role: e.role, content: e.content })) };
      if (url === '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1' && o.peek) return { lines: o.peek() };
      if (url === '/api/sessions/TC-Lane-PM/secure-clipboard' && init && init.method === 'GET') {
        listings.push(init.headers);
        api.lastError = o.listing === null ? 'listing refused' : null;
        return o.listing === undefined ? { files: [] } : o.listing;
      }
      if (url === '/api/sessions/TC-Lane-PM/secure-clipboard' && init && init.method === 'POST') {
        uploads.push({ headers: init.headers, body: JSON.parse(init.body) });
        api.lastError = o.upload === null ? 'Secure clipboard is locked' : null;
        return o.upload === null ? null : { relPath: `secrets/${JSON.parse(init.body).filename}` };
      }
      return null;
    };
    api.lastError = null;
    api.lastErrorCode = null;
    const apiMutate = async (url, method, body) => {
      if (/\/command$/.test(url)) sends.push(plain(body));
      if (/conversation\/events$/.test(url)) events.push(plain(body));
      return { ok: true };
    };
    let shell = null;
    const pending = [];
    const timers = [];
    const deps = { getShell: () => shell, api, apiMutate, storage: null,
      setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {},
      now: () => 1700000000000, operatorHeaders: async () => ({ 'Content-Type': 'application/json', 'X-TC-Open-Token': 'tok' }) };
    if (o.textToBase64) deps.textToBase64 = o.textToBase64;
    const live = G.tcV6CreateLiveController(deps);
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null,
      setInterval: () => 0, clearInterval: () => {},
      onRender: (r) => pending.push(live.handleRoute(r)), onSendChat: (t) => pending.push(live.sendChat(t)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    const send = async (text) => {
      await settle();
      const input = doc.getElementById('v6ChatInput');
      input.value = text;
      input.dispatch('input');
      doc.getElementById('v6ChatForm').dispatch('submit');
      await settle();
    };
    return { G, doc, root, uploads, listings, sends, events, send, shell, timers };
  }

  it('a message within the limit is sent as it is, with nothing saved', async () => {
    const m = mountLong();
    const text = 'x'.repeat(4096);
    await m.send(text);
    assert.equal(m.uploads.length, 0);
    assert.deepEqual(m.sends, [{ command: text, enter: true }]);
  });

  it('a longer one is saved whole as a file, the session is sent its start and where the rest is, and the chat records what fits', async () => {
    const m = mountLong();
    const text = `Plan ✓ ${'é'.repeat(3000)} 🙂 ${'line\n'.repeat(400)}end`;
    assert.ok(text.length > 4096);
    await m.send(text);
    assert.equal(m.uploads.length, 1);
    const up = m.uploads[0];
    assert.deepEqual({ mode: up.body.mode, filename: up.body.filename, encoding: up.body.encoding },
      { mode: 'file', filename: 'prompt-1700000000000.md', encoding: 'base64' });
    assert.equal(Buffer.from(up.body.text, 'base64').toString('utf8'), text, 'the file holds the whole message, as UTF-8');
    assert.equal(up.headers['X-TC-Open-Token'], 'tok', 'with the page\'s operator proof');
    assert.equal(m.sends.length, 1);
    const cmd = m.sends[0].command;
    assert.ok(cmd.length <= 4096, `command is ${cmd.length} chars`);
    assert.ok(cmd.startsWith(text.slice(0, 3000)));
    assert.ok(cmd.endsWith(`\n\n[Full prompt (${text.length} chars) saved to: .tangleclaw/secrets/prompt-1700000000000.md — read that file in full]`), cmd.slice(-160));
    assert.equal(m.events.length, 1);
    // Ruling A739/A740: over 8,000 bytes of JSON-encoded event body, the record keeps its start and the path.
    const recorded = m.events[0].content;
    assert.ok(Buffer.byteLength(JSON.stringify(m.events[0])) <= 8000, `${Buffer.byteLength(JSON.stringify(m.events[0]))} bytes`);
    assert.ok(text.startsWith(recorded.split('\n\n[Full prompt')[0]));
    assert.ok(recorded.endsWith(`\n\n[Full prompt (${text.length} chars) saved to: .tangleclaw/secrets/prompt-1700000000000.md — read that file in full]`));
  });

  it('one that is long but light records whole', async () => {
    const m = mountLong();
    const text = 'w'.repeat(5000);
    await m.send(text);
    assert.equal(m.uploads.length, 1);
    assert.equal(m.events[0].content, text, 'the conversation shows the whole message');
  });

  it('a quote-heavy message over 10 KB records within the route cap, and so does a short one full of control characters', async () => {
    for (const text of ['"'.repeat(11000), '\u0001'.repeat(2000)]) {
      const m = mountLong();
      await m.send(text);
      assert.equal(m.uploads.length, 1, 'saved, so the record can point at it');
      const body = JSON.stringify(m.events[0]);
      assert.ok(Buffer.byteLength(body) <= 8000, `${Buffer.byteLength(body)} bytes`);
      assert.ok(Buffer.byteLength(body) < 10 * 1024);
      assert.match(m.events[0].content, /\[Full prompt \(\d+ chars\) saved to: \.tangleclaw\/secrets\/prompt-1700000000000\.md — read that file in full\]$/);
      assert.equal(m.sends[0].command.length <= 4096, true);
    }
  });

  it('checks the project\'s saved files first: an unreadable listing saves and sends nothing, and a taken name gets a new one', async () => {
    const refused = mountLong({ listing: null });
    await refused.send('q'.repeat(5000));
    assert.equal(refused.uploads.length, 0);
    assert.equal(refused.sends.length, 0);
    assert.match(refused.root.innerHTML, /Not sent: the long message was not saved: the project&#39;s saved files could not be checked \(listing refused\)/);
    const taken = mountLong({ listing: { files: [{ filename: 'prompt-1700000000000.md' }] } });
    await taken.send('q'.repeat(5000));
    assert.equal(taken.listings[0]['X-TC-Open-Token'], 'tok');
    assert.equal(taken.uploads[0].body.filename, 'prompt-1700000000000-2.md');
    assert.match(taken.sends[0].command, /saved to: \.tangleclaw\/secrets\/prompt-1700000000000-2\.md/);
  });

  it('the recorded text is cut between characters and weighs what the route will see', () => {
    const G = loadV6Shell();
    const path = '.tangleclaw/secrets/p.md';
    const out = G.tcV6RecordedText('🙂'.repeat(5000), path, 'v6-chat-ui');
    assert.doesNotMatch(out.split('\n\n[Full prompt')[0], /[\uD800-\uDBFF]$/);
    assert.ok(G.tcV6EventBodyBytes(out, 'v6-chat-ui') <= 8000);
    // As much as fits: one more character would not.
    const head = Array.from(out.split('\n\n[Full prompt')[0]);
    const note = out.slice(out.indexOf('\n\n[Full prompt'));
    assert.ok(G.tcV6EventBodyBytes(head.concat('🙂').join('') + note, 'v6-chat-ui') > 8000);
    const body = JSON.stringify({ launchId: 'v6-chat-ui', seq: Number.MAX_SAFE_INTEGER, tier: 'A', adapter: 'v6-chat-ui', role: 'user', content: '"é🙂\u0001' });
    assert.equal(G.tcV6EventBodyBytes('"é🙂\u0001', 'v6-chat-ui'), new TextEncoder().encode(body).length);
    assert.equal(G.tcV6RecordedText('short', path, 'v6-chat-ui'), 'short');
  });

  it('when the file cannot be saved, nothing is sent and the text is kept', async () => {
    const m = mountLong({ upload: null });
    const text = 'y'.repeat(5000);
    await m.send(text);
    assert.equal(m.sends.length, 0);
    assert.equal(m.events.length, 0);
    assert.match(m.root.innerHTML, /Not sent: the long message could not be saved for the session: Secure clipboard is locked/);
    assert.match(m.root.innerHTML, new RegExp(`<textarea id="v6ChatInput"[^>]*>${'y'.repeat(5000)}</textarea>`));
  });

  it('over the 5 MB limit for a saved file it is refused before anything is uploaded', async () => {
    // Restated by PRR-B R1: the limit counts the message's UTF-8 bytes, so exactly 5 MiB is allowed.
    const m = mountLong();
    await m.send('z'.repeat(5 * 1024 * 1024 + 1));
    assert.equal(m.uploads.length, 0);
    assert.equal(m.sends.length, 0);
    assert.match(m.root.innerHTML, /Not sent: the message is over the 5 MB limit for a saved prompt\./);
  });

  it('a message of exactly 5 MiB of UTF-8 is saved, base64 padding notwithstanding (PRR-B R1)', async () => {
    const m = mountLong();
    const text = 'é'.repeat(5 * 1024 * 1024 / 2);
    assert.equal(Buffer.byteLength(text), 5242880);
    await m.send(text);
    assert.equal(m.uploads.length, 1);
    assert.equal(Buffer.from(m.uploads[0].body.text, 'base64').length, 5242880);
  });

  it('the stand-in command fills the limit exactly and never splits a surrogate pair', () => {
    const G = loadV6Shell();
    const path = '.tangleclaw/secrets/prompt-1.md';
    const flat = G.tcV6LongPromptCommand('a'.repeat(9000), path);
    assert.equal(flat.length, 4096);
    const note = `\n\n[Full prompt (9000 chars) saved to: ${path} — read that file in full]`;
    const cut = 4096 - note.length;
    const pairs = 'a'.repeat(cut - 1) + '🙂'.repeat(2000);
    const out = G.tcV6LongPromptCommand(pairs, path);
    assert.ok(out.length <= 4096);
    assert.doesNotMatch(out.split('\n\n[Full prompt')[0], /[\uD800-\uDBFF]$/);
  });
});

describe('turns in the order they happened, and a composer that empties on Enter (#3079 item 6)', () => {
  const G = loadV6Shell();
  const view = (events, turns, chat) => ({ project: { id: 12, name: 'P' }, sessionId: 2, events,
    chat: Object.assign({ status: 'active', members: [], live: { turns, questions: [] } }, chat || {}) });
  const order = (html) => [...html.matchAll(/<span class="v6-conversation-content">([^<]*)<\/span>/g)].map((m) => m[1]);
  const ev = (seq, content) => ({ seq, role: 'user', content });

  it('interleaves each user message with the replies around it, each drawn once, a sent one not yet on screen last', () => {
    const html = G.tcV6ConversationViewMarkup(view([ev(1, 'User1'), ev(2, 'User2'), ev(3, 'User3')], [
      { role: 'user', text: 'User1', recorded: true }, { role: 'assistant', text: 'Asst1' },
      { role: 'user', text: 'User2', recorded: true }, { role: 'assistant', text: 'Asst2' }], { lastSent: { id: 3, text: 'User3' } }));
    assert.deepEqual(order(html), ['User1', 'Asst1', 'User2', 'Asst2', 'User3']);
  });

  it('messages from before the pane come first, and a message sent twice pairs with its newest copy', () => {
    const html = G.tcV6ConversationViewMarkup(view([ev(1, 'Old'), ev(2, 'again'), ev(3, 'again')], [
      { role: 'user', text: 'again', recorded: true }, { role: 'assistant', text: 'Reply' }]));
    assert.deepEqual(order(html), ['Old', 'again', 'again', 'Reply']);
  });

  it('pairs keep the pane\'s order when a message repeats', () => {
    const html = G.tcV6ConversationViewMarkup(view([ev(1, 'a'), ev(2, 'b'), ev(3, 'a')], [
      { role: 'user', text: 'a', recorded: true }, { role: 'assistant', text: 'A1' },
      { role: 'user', text: 'b', recorded: true }, { role: 'assistant', text: 'A2' }], { lastSent: { id: 3, text: 'a' } }));
    assert.deepEqual(order(html), ['a', 'A1', 'b', 'A2', 'a']);
  });

  it('with nothing of it on screen, only the message this chat just sent goes last', () => {
    const turns = [{ role: 'assistant', text: 'Asst' }];
    assert.deepEqual(order(G.tcV6ConversationViewMarkup(view([ev(1, 'Earlier'), ev(2, 'Mine')], turns))), ['Earlier', 'Mine', 'Asst']);
    assert.deepEqual(order(G.tcV6ConversationViewMarkup(view([ev(1, 'Earlier'), ev(2, 'Mine')], turns, { lastSent: { id: 1, text: 'Mine' } }))),
      ['Earlier', 'Asst', 'Mine']);
  });

  it('a long message recorded in part is still drawn once, where the pane shows it', () => {
    const full = `${'Long message line. '.repeat(400)}end`;
    const recorded = `${full.slice(0, 3000)}\n\n[Full prompt (${full.length} chars) saved to: .tangleclaw/secrets/p.md — read that file in full]`;
    const html = G.tcV6ConversationViewMarkup(view([ev(1, recorded)], [
      { role: 'user', text: full, recorded: true }, { role: 'assistant', text: 'Read it.' }]));
    assert.equal(order(html).length, 2);
    assert.equal(order(html)[1], 'Read it.');
  });

  it('the pane\'s saved-path line under a long prompt is not taken for a reply', () => {
    const full = `please read the whole plan before you start ${'x'.repeat(5000)}`;
    const out = plain(G.tcV6ExtractLiveTurns([`> ${full.slice(0, 60)}`,
      `[Full prompt (${full.length} chars) saved to: .tangleclaw/secrets/prompt-1.md — read that file in full]`, '⏺ Reading it now.'], 'claude', [full]));
    assert.deepEqual(out.turns.map((t) => t.role), ['user', 'assistant']);
    assert.equal(out.turns[1].text, 'Reading it now.');
  });

  it('a pending message is escaped, and is not drawn once its recorded copy is', () => {
    const pending = { id: 7, text: '<b>hi</b>' };
    const html = G.tcV6ConversationViewMarkup(view([], [], { pending }));
    assert.match(html, /<ol id="v6ChatPending"[^>]*><li class="v6-conversation-event is-user is-pending">[\s\S]*&lt;b&gt;hi&lt;\/b&gt;[\s\S]*Sending…/);
    assert.doesNotMatch(html, /<b>hi/);
    assert.doesNotMatch(G.tcV6ConversationViewMarkup(view([ev(1, '<b>hi</b>')], [], { pending, lastSent: { id: 7, text: '<b>hi</b>' } })), /is-pending/);
  });

  // #3326: before `endSend`/`recordUserEvent` settle (~1-3s), a live peek
  // poll can already echo the sent message into `live.turns` as a `user`
  // turn — without this, it rendered TWICE: once there, is-live, and again
  // here, is-pending, stacked on top of each other.
  it('a pending message already echoed as a live user turn is not drawn a second time (#3326)', () => {
    const pending = { id: 9, text: 'hello world' };
    const html = G.tcV6ConversationViewMarkup(view([], [{ role: 'user', text: 'hello world' }], { pending }));
    assert.doesNotMatch(html, /is-pending/);
    assert.equal((html.match(/hello world/g) || []).length, 1);
  });

  // #3326: the trailing recorded event can also beat the live-turn echo —
  // caught the same way, without needing `lastSent` to have settled yet.
  it('a pending message already matching the conversation\'s trailing recorded event is not drawn a second time (#3326)', () => {
    const pending = { id: 9, text: 'hello again' };
    const html = G.tcV6ConversationViewMarkup(view([ev(1, 'hello again')], [], { pending }));
    assert.doesNotMatch(html, /is-pending/);
  });

  // #3326: an UNRELATED pending send (a different message, forced through
  // while this one is still settling) keeps its own bubble — the dedup
  // must not suppress every pending item just because ANY live turn exists.
  it('an unrelated pending message keeps its own bubble alongside a different live turn (#3326)', () => {
    const pending = { id: 9, text: 'second message' };
    const html = G.tcV6ConversationViewMarkup(view([], [{ role: 'user', text: 'first message' }], { pending }));
    assert.match(html, /is-pending/);
    assert.match(html, /second message/);
  });

  // #3326: matching against ANY live user turn, not just the trailing
  // one, would mean re-sending text that repeats an OLDER turn wrongly
  // suppresses the NEW pending bubble before the pane has echoed/settled
  // THIS send at all — only the trailing turn is actual evidence this
  // particular send landed.
  it('a pending send repeating an OLDER live turn\'s exact words is not suppressed by it', () => {
    const pending = { id: 10, text: 'same wording' };
    const html = G.tcV6ConversationViewMarkup(view([], [
      { role: 'user', text: 'same wording' },
      { role: 'assistant', text: 'ok' },
      { role: 'user', text: 'something else entirely' }
    ], { pending }));
    assert.match(html, /<ol id="v6ChatPending"[^>]*><li class="v6-conversation-event is-user is-pending">[\s\S]*same wording/);
  });

  it('a pending send repeating an OLDER recorded event\'s exact words is not suppressed by it', () => {
    const pending = { id: 11, text: 'repeat me' };
    const html = G.tcV6ConversationViewMarkup(view([ev(1, 'repeat me'), ev(2, 'something else entirely')], [], { pending }));
    assert.match(html, /<ol id="v6ChatPending"[^>]*><li class="v6-conversation-event is-user is-pending">[\s\S]*repeat me/);
  });

  // #3326: the "trailing user event" search must check whether the
  // array's actual last entry is user, never walk backward past a
  // non-user entry to find the nearest user one — otherwise a matching
  // user event an ASSISTANT REPLY already answered would still read as
  // "trailing" and suppress a brand-new send repeating that now-answered
  // text.
  it('an old matching recorded event followed by an assistant reply is no longer "trailing" and does not suppress a new identical pending send', () => {
    const pending = { id: 12, text: 'repeat me' };
    const html = G.tcV6ConversationViewMarkup(view([ev(1, 'repeat me'), { seq: 2, role: 'assistant', content: 'done' }], [], { pending }));
    assert.match(html, /<ol id="v6ChatPending"[^>]*><li class="v6-conversation-event is-user is-pending">[\s\S]*repeat me/);
  });

  it('an old matching LIVE turn followed by an assistant reply is no longer "trailing" and does not suppress a new identical pending send', () => {
    const pending = { id: 13, text: 'repeat me' };
    const html = G.tcV6ConversationViewMarkup(view([], [{ role: 'user', text: 'repeat me' }, { role: 'assistant', text: 'done' }], { pending }));
    assert.match(html, /<ol id="v6ChatPending"[^>]*><li class="v6-conversation-event is-user is-pending">[\s\S]*repeat me/);
  });

  // #3326: a genuinely trailing, unanswered turn/event is still matched
  // by TEXT, not a stable send/echo identity, so it cannot tell "the pane
  // echoed THIS pending send" apart from "the operator force-sent the
  // identical words again before the first settled." Favoring a
  // possibly-redundant bubble over dropping a legitimate new send: each
  // trailing signal is consumed by at most the FIRST (chronologically
  // earliest) matching pending item, never a second one with the same text.
  it('a second, genuinely new pending send with the same text as an already-matched trailing turn is preserved, not also suppressed', () => {
    const pending = [{ id: 14, text: 'same text' }, { id: 15, text: 'same text' }];
    const html = G.tcV6ConversationViewMarkup(view([], [{ role: 'user', text: 'same text' }], { pending }));
    assert.equal((html.match(/is-pending/g) || []).length, 1, 'the first pending item is matched by the trailing turn; the second is not suppressed by the same signal twice');
    assert.match(html, /<ol id="v6ChatPending"[^>]*><li class="v6-conversation-event is-user is-pending">[\s\S]*same text/);
  });

  // #3326: the trailing live turn and the trailing recorded event can be
  // two readings of the exact SAME echo (arrangeRecorded draws a recorded
  // event once, via its matching live turn, for precisely this overlap) —
  // treating turnConsumed/eventConsumed as fully independent would let
  // that ONE real echo consume TWO identical pending items instead of one.
  it('with BOTH a trailing live turn AND a trailing recorded event showing the SAME text, only ONE of two identical pending items is suppressed', () => {
    const pending = [{ id: 16, text: 'same text' }, { id: 17, text: 'same text' }];
    const html = G.tcV6ConversationViewMarkup(view([ev(1, 'same text')], [{ role: 'user', text: 'same text' }], { pending }));
    assert.equal((html.match(/is-pending/g) || []).length, 1, 'the turn and the event describe one real echo, not two — only one pending item is consumed');
    assert.match(html, /<ol id="v6ChatPending"[^>]*><li class="v6-conversation-event is-user is-pending">[\s\S]*same text/);
  });

  it('with a DIFFERENT trailing turn and trailing event, each still independently suppresses its own matching pending item', () => {
    const pending = [{ id: 18, text: 'turn text' }, { id: 19, text: 'event text' }];
    const html = G.tcV6ConversationViewMarkup(view([ev(1, 'event text')], [{ role: 'user', text: 'turn text' }], { pending }));
    assert.doesNotMatch(html, /is-pending/, 'both are genuinely distinct echoes, so both pending items are correctly suppressed');
  });

  // #3326: consuming BOTH signals on any match, rather than only the
  // signal(s) each pending item actually matched, would let an item that
  // matches only the EVENT (first in pending order) wrongly spend
  // `turnConsumed` too — leaving a LATER item that genuinely matches the
  // distinct trailing TURN unable to consume it, so that later echo would
  // never get suppressed. Same shape, mirror order of the test above.
  it('with a DIFFERENT trailing turn and trailing event in the REVERSE order (event-matching item first), each still independently suppresses its own matching pending item', () => {
    const pending = [{ id: 20, text: 'event text' }, { id: 21, text: 'turn text' }];
    const html = G.tcV6ConversationViewMarkup(view([ev(1, 'event text')], [{ role: 'user', text: 'turn text' }], { pending }));
    assert.doesNotMatch(html, /is-pending/, 'the first item only matches the event; the second genuinely matches the distinct trailing turn and must still be suppressed');
  });
});

describe('sending, through the controller (#3079 item 6)', () => {
  /** A live chat whose command route answers `sendOk`, recording what it is sent. */
  function mountSend(sendOk) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const events = [];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1592 };
      if (/conversation\/events/.test(url)) return { events: events.map((e, i) => ({ seq: i + 1, role: e.role, content: e.content })) };
      if (url === '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1') return { lines: ['⏺ Earlier reply.'] };
      return null;
    };
    api.lastError = null;
    const apiMutate = async (url, method, body) => {
      if (/\/command$/.test(url)) { api.lastError = sendOk ? null : 'the lane is held'; return sendOk ? { ok: true } : null; }
      if (/conversation\/events$/.test(url)) { events.push(plain(body)); return { ok: true }; }
      return { ok: true };
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null,
      setInterval: () => 0, clearInterval: () => {},
      onRender: (r) => pending.push(live.handleRoute(r)), onSendChat: (t) => pending.push(live.sendChat(t)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    const type = (text) => {
      const input = doc.getElementById('v6ChatInput');
      input.value = text;
      input.dispatch('input');
      doc.getElementById('v6ChatForm').dispatch('submit');
    };
    return { doc, root, settle, type, events };
  }
  const textarea = (html) => /<textarea id="v6ChatInput"[^>]*>([^<]*)<\/textarea>/.exec(html)[1];

  it('Enter empties the composer at once and shows the message, escaped, at the bottom', async () => {
    const m = mountSend(true);
    await m.settle();
    m.type('<i>next</i> step');
    // Before anything is awaited: the page as drawn the moment Enter is handled.
    assert.equal(textarea(m.root.innerHTML), '');
    const html = m.root.innerHTML;
    assert.match(html, /<ol id="v6ChatPending"[^>]*><li class="v6-conversation-event is-user is-pending">[\s\S]*&lt;i&gt;next&lt;\/i&gt; step/);
    assert.ok(html.indexOf('Earlier reply.') < html.indexOf('is-pending'), 'below the replies before it');
    await m.settle();
  });

  it('once sent, the pending message gives way to its recorded copy, drawn once, after the replies', async () => {
    const m = mountSend(true);
    await m.settle();
    m.type('next step');
    await m.settle();
    const html = m.root.innerHTML;
    assert.doesNotMatch(html, /is-pending/);
    assert.equal((html.match(/>next step</g) || []).length, 1);
    assert.ok(html.indexOf('Earlier reply.') < html.indexOf('>next step<'));
    assert.match(html, /<ol id="v6ChatRecordedTail"[^>]*><li class="v6-conversation-event is-user">/);
  });

  it('a refused send puts the text back and removes the pending message', async () => {
    const m = mountSend(false);
    await m.settle();
    m.type('keep me');
    await m.settle();
    assert.equal(textarea(m.root.innerHTML), 'keep me');
    assert.doesNotMatch(m.root.innerHTML, /is-pending/);
    assert.match(m.root.innerHTML, /Not sent: the lane is held/);
    assert.equal(m.events.length, 0);
  });
});

describe('a long message recorded only in part is not read back as a reply (third review, R-4)', () => {
  // CJK text that never repeats, so no later line is already part of the recorded start.
  const zh = Array.from({ length: 6000 }, (_, i) => String.fromCodePoint(0x4e00 + ((i * 7919) % 20000))).join('');

  it('after a reload, with only the cut record known, its indented continuation is still the prompt', () => {
    const G = loadV6Shell();
    const recorded = G.tcV6RecordedText(zh, '.tangleclaw/secrets/p.md', 'v6-chat-ui');
    assert.ok(recorded.length < 3990, 'the record is shorter than the command');
    const lines = [`> ${zh.slice(0, 40)}`, `  ${zh.slice(3000, 3060)}`, `  ${zh.slice(3900, 3960)}`,
      `[Full prompt (${zh.length} chars) saved to: .tangleclaw/secrets/p.md — read that file in full]`, '⏺ 收到。'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [recorded]));
    assert.deepEqual(out.turns.map((t) => t.role), ['user', 'assistant']);
    assert.equal(out.turns[1].text, '收到。');
  });

  it('through the controller, every later poll still knows the whole message it sent', async () => {
    let pane = ['⏺ Ready.'];
    const H = loadV6Shell();
    H.TextEncoder = TextEncoder;
    H.btoa = btoa;
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const events = [];
    const api = async (url, init) => {
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1592 };
      if (/conversation\/events/.test(url)) return { events: events.map((e, i) => ({ seq: i + 1, role: e.role, content: e.content })) };
      if (url === '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1') return { lines: pane };
      if (/secure-clipboard$/.test(url) && init && init.method === 'GET') return { files: [] };
      if (/secure-clipboard$/.test(url)) return { relPath: `secrets/${JSON.parse(init.body).filename}` };
      return null;
    };
    api.lastError = null;
    const apiMutate = async (url, method, body) => {
      if (/conversation\/events$/.test(url)) events.push(plain(body));
      return { ok: true };
    };
    const timers = [];
    let shell = null;
    const pending = [];
    const live = H.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null, now: () => 1,
      operatorHeaders: async () => ({}), setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {} });
    shell = H.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null,
      setInterval: () => 0, clearInterval: () => {},
      onRender: (r) => pending.push(live.handleRoute(r)), onSendChat: (t) => pending.push(live.sendChat(t)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    await settle();
    const input = doc.getElementById('v6ChatInput');
    input.value = zh;
    input.dispatch('input');
    doc.getElementById('v6ChatForm').dispatch('submit');
    await settle();
    // The pane echoes the command, wrapped flush left, past what the record holds.
    pane = [`> ${zh.slice(0, 40)}`, zh.slice(3000, 3060), zh.slice(3900, 3960), '⏺ 收到。'];
    const tick = timers[timers.length - 1];
    await tick();
    await tick();
    const liveHtml = doc.getElementById('v6ChatLive').innerHTML;
    assert.equal((liveHtml.match(/is-assistant/g) || []).length, 1, liveHtml.slice(0, 400));
    const replies = [...liveHtml.matchAll(/<li class="v6-conversation-event is-assistant is-live">[\s\S]*?<\/li>/g)].map((x) => x[0]).join('');
    assert.ok(!replies.includes(zh.slice(3000, 3060)) && !replies.includes(zh.slice(3900, 3960)), 'no line of the message reads as a reply');
    assert.match(liveHtml, /is-assistant is-live">[\s\S]*收到。/);
  });
});

describe('a short prompt is never taken for a longer one that contains its words (fourth review, O-1)', () => {
  it('"ok" stays "ok" beside a recorded "look at the logs", and a line of a longer message still finds it', () => {
    const G = loadV6Shell();
    const out = plain(G.tcV6ExtractLiveTurns(['> look at the logs', '⏺ Looking.', '> ok', '⏺ Done.'], 'claude', ['look at the logs', 'ok']));
    assert.deepEqual(out.turns.filter((t) => t.role === 'user').map((t) => t.text), ['look at the logs', 'ok']);
    const multi = plain(G.tcV6ExtractLiveTurns(['> check this', 'Attached: a.png', '⏺ Seen.'], 'claude', ['check this\n\nAttached: a.png', 'look']));
    assert.equal(multi.turns[0].text, 'check this\n\nAttached: a.png');
  });
});

describe('a wrapped wake never swallows the session\'s reply (Lane-B O-Gate and PRR-B R2)', () => {
  const G = loadV6Shell();
  const run = (lines, engine) => plain(G.tcV6ExtractLiveTurns(lines, engine || 'claude', []));
  const wake = '[TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read. Reply where an answer is needed, BEFORE marking it handled: tc message send --in-reply-to <message-id> <sender-workspace-id> "<reply>"; then tc message ack <message-id>. The initiator closes the exchange, so no answer leaves them blocked; tc message owed lists what you owe. Never use /clear as an acknowledgement. Without tc: API at http://localhost:3102/api/sessions/P/medusa: GET /messages; POST /send (inReplyTo) and /read need launch headers. (wake ref 2c463327fbfc)';

  it('Antigravity\'s indented reply after a typed wake is a reply, questions and all', () => {
    const out = run(['❯ [TangleClaw Switchboard] You have 1 unread', '  I read the message from PM.', '  Shall I proceed?'], 'antigravity');
    assert.equal(out.switchboard.length, 1);
    assert.deepEqual(out.turns, [{ role: 'assistant', text: 'I read the message from PM.\nShall I proceed?', trigger: 'switchboard' }]);
    assert.deepEqual(out.questions, ['Shall I proceed?']);
  });

  it('a whole wake wrapped across lines is joined, and the reply after its wake ref is not', () => {
    const words = wake.split(' ');
    const lines = [`> ${words.slice(0, 12).join(' ')}`];
    for (let i = 12; i < words.length; i += 10) lines.push(`  ${words.slice(i, i + 10).join(' ')}`);
    lines.push('  Reading them now.');
    const out = run(lines, 'antigravity');
    assert.deepEqual(out.switchboard, [{ dir: 'in', text: wake }]);
    assert.deepEqual(out.turns, [{ role: 'assistant', text: 'Reading them now.', trigger: 'switchboard' }]);
  });

  it('a wake with a project\'s own reply guidance, wrapped mid-word, is joined whole; the reply after it is not (third review, blocking)', () => {
    // lib/medusa-wake.js#_nudgeText puts replyGuidance where the default reply step goes.
    const custom = '[TangleClaw Switchboard] You have 12 unread Medusa message(s): tc message read. Reply where an answer is needed, BEFORE marking it handled: answer in the PR thread first, then ack. The initiator closes the exchange, so no answer leaves them blocked; tc message owed lists what you owe. Never use /clear as an acknowledgement. Without tc: API at https://host.example:8443/api/sessions/P/medusa: GET /messages; POST /send (inReplyTo) and /read need launch headers. (wake ref 0123456789ab)';
    // Cut every 37 characters, through words, as a narrow pane would.
    const chunks = [];
    for (let i = 0; i < custom.length; i += 37) chunks.push(custom.slice(i, i + 37));
    const lines = [`> ${chunks[0]}`].concat(chunks.slice(1).map((c) => `  ${c.trim()}`), ['  Fixed. Shall I push?']);
    const out = run(lines, 'antigravity');
    assert.equal(out.switchboard.length, 1);
    assert.equal(out.switchboard[0].text.replace(/\s+/g, ''), custom.replace(/\s+/g, ''));
    assert.deepEqual(out.turns, [{ role: 'assistant', text: 'Fixed. Shall I push?', trigger: 'switchboard' }]);
    assert.deepEqual(out.questions, ['Fixed. Shall I push?']);
  });

  it('reply guidance as long as a project may set (2000 characters) still joins, and so does an address keeping \'()!*\' (fifth review)', () => {
    const guidance = 'Answer in the PR thread first, then ack it here. '.repeat(40).slice(0, 2000);
    const wakeText = `[TangleClaw Switchboard] You have 3 unread Medusa message(s): tc message read. Reply where an answer is needed, BEFORE marking it handled: ${guidance}. The initiator closes the exchange, so no answer leaves them blocked; tc message owed lists what you owe. Never use /clear as an acknowledgement. Without tc: API at http://localhost:3102/api/sessions/it's(new)!*/medusa: GET /messages; POST /send (inReplyTo) and /read need launch headers. (wake ref 0123456789ab)`;
    const chunks = [];
    for (let i = 0; i < wakeText.length; i += 61) chunks.push(wakeText.slice(i, i + 61));
    const out = run([`> ${chunks[0]}`].concat(chunks.slice(1).map((c) => `  ${c.trim()}`), ['  Shall I merge?']), 'antigravity');
    assert.equal(out.switchboard.length, 1);
    assert.equal(out.switchboard[0].text.replace(/\s+/g, ''), wakeText.replace(/\s+/g, ''));
    assert.deepEqual(out.turns, [{ role: 'assistant', text: 'Shall I merge?', trigger: 'switchboard' }]);
  });

  it('a blank line ends a wake, even mid-sentence', () => {
    const out = run(['> [TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.', '', '  Reply where an answer is needed, BEFORE'], 'antigravity');
    assert.equal(out.switchboard[0].text, '[TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.');
    assert.deepEqual(out.turns.map((t) => t.role), ['assistant']);
  });

  it('the workload reminder wraps and joins too', () => {
    const out = run(['> [TangleClaw] Your workload report has expired, so coordinators', '  now read this lane as UNKNOWN. Report what you are doing with', '⏺ Reporting.']);
    assert.equal(out.switchboard[0].text, '[TangleClaw] Your workload report has expired, so coordinators now read this lane as UNKNOWN. Report what you are doing with');
    assert.equal(out.turns[0].text, 'Reporting.');
  });
});

describe('a reply CONTINUATION line starting with the switchboard marker is never read as a fresh wake (#3405)', () => {
  const G = loadV6Shell();
  const run = (lines, engine) => plain(G.tcV6ExtractLiveTurns(lines, engine || 'claude', []));

  // A real assistant reply whose SECOND line happens to start with the
  // literal "[TangleClaw Switchboard]" text (recapping what it read
  // earlier, say) must not be mistaken for the switchboard itself
  // speaking a second time mid-reply — that is prose ABOUT the
  // switchboard, inside an ongoing reply block, never a fresh incoming
  // notice. Before #3405, the unconditional `SWITCHBOARD_TEXT.test(text)`
  // check read this exact shape as an incoming wake regardless of where
  // in the turn it appeared.
  it('does not push a fresh switchboard entry for a continuation line reading as the marker', () => {
    const out = run([
      '> do something',
      '⏺ Looking into it now.',
      '  [TangleClaw Switchboard] integration was the actual culprit, not the test. Already fixed.'
    ]);
    assert.deepEqual(out.switchboard, []);
  });

  // A genuine typed wake (the prompt line itself carries the marker) must
  // still be recognized exactly as before — #3405 only narrows the BARE
  // `text` check, never the `promptText` one.
  it('still recognizes a genuine typed wake on the prompt line itself', () => {
    const out = run(['❯ [TangleClaw Switchboard] You have 1 unread', '  I read the message.']);
    assert.equal(out.switchboard.length, 1);
    assert.deepEqual(out.turns, [{ role: 'assistant', text: 'I read the message.', trigger: 'switchboard' }]);
  });
});

describe('tcV6ShownInChat / turnKind: a Gate closeout or an invitation to proceed surfaces by default (#3405)', () => {
  const G = loadV6Shell();
  const shown = (text) => G.tcV6ShownInChat({ role: 'assistant', text, trigger: 'switchboard' });

  // Every text below ends WITHOUT a "?" on purpose: `asksQuestion` (checked
  // before MILESTONE_TEXT in `turnKind`) already shows a question by
  // default regardless of verbosity, so a phrase ending in "?" would pass
  // this test even without #3405's own widening — these are built to
  // isolate MILESTONE_TEXT's effect specifically.
  for (const text of [
    'Gate 3 is now closed, ready for the next sprint.',
    'Closeout complete for this wave.',
    'All settled on the review front.',
    'Ready to kick off the next sprint whenever you are free.',
    'Whenever you’re ready, I can start the next chunk.',
    'I was wondering, would you like me to proceed with the merge now.',
    'Just say the word, shall I go ahead with the deploy.',
    'Let me know how would you like to proceed from here.'
  ]) {
    it(`surfaces by default: ${JSON.stringify(text)}`, () => {
      assert.equal(shown(text), true);
    });
  }

  it('an ordinary switchboard-triggered reply with none of these phrases still hides as chatter by default', () => {
    assert.equal(shown('Reading the inbox now.'), false);
  });
});

describe('a dismissal belongs to the reply that asked it (PRR-B R2)', () => {
  const G = loadV6Shell();
  function mount() {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'P' }, sessionId: 1, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'user', text: 'ok' }, { role: 'assistant', text: 'One?' }], questions: ['One?'] } } } });
    return { shell, doc };
  }
  const shows = (m) => /One\?/.test(m.doc.getElementById('v6ChatQuestion').innerHTML);

  it('the same answer, then the same question again, with no empty poll between: it shows', () => {
    const m = mount();
    m.doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    assert.equal(shows(m), false);
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'user', text: 'ok' }, { role: 'assistant', text: 'One?' },
      { role: 'user', text: 'ok' }, { role: 'assistant', text: 'One?' }], questions: ['One?'] } });
    assert.equal(shows(m), true);
  });

  it('a different exchange of the same length asking the same words shows', () => {
    const m = mount();
    m.doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'user', text: 'yes' }, { role: 'assistant', text: 'One?' }], questions: ['One?'] } });
    assert.equal(shows(m), true);
  });

  it('the same reply growing, or its earlier turns scrolling off the top, keeps it dismissed', () => {
    const m = mount();
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'assistant', text: 'Earlier.' }, { role: 'user', text: 'ok' }, { role: 'assistant', text: 'One?' }], questions: ['One?'] } });
    m.doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'assistant', text: 'Earlier.' }, { role: 'user', text: 'ok' }, { role: 'assistant', text: 'One?\nAnd more.' }], questions: ['One?'] } });
    assert.equal(shows(m), false, 'grown');
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'user', text: 'ok' }, { role: 'assistant', text: 'One?\nAnd more.' }], questions: ['One?'] } });
    assert.equal(shows(m), false, 'scrolled');
  });
});

describe('links in messages open in a new tab, and only http(s) is ever a link (#3082)', () => {
  const G = loadV6Shell();
  const f = (t, thumbs) => G.tcV6MessageMarkup(t, thumbs);

  it('a bare URL, MagicDNS port and all, is a new-tab link; trailing punctuation is not part of it', () => {
    // #3107: any other external link now gets a click-to-preview affordance
    // (Ruling A752 — never auto-fetched) alongside the plain link; the link
    // itself is still exactly the new-tab anchor this test's name promises.
    const html = f('See https://cursatory.tail123678.ts.net:8443/sprint-reports/v6.8.12/, read it.');
    assert.equal(html, 'See <span class="v6-chat-unfurl" data-unfurl-url="https://cursatory.tail123678.ts.net:8443/sprint-reports/v6.8.12/">'
      + '<a class="v6-chat-link" href="https://cursatory.tail123678.ts.net:8443/sprint-reports/v6.8.12/" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">https://cursatory.tail123678.ts.net:8443/sprint-reports/v6.8.12/</a> '
      + '<button type="button" class="btn btn-compact v6-chat-unfurl-btn" data-unfurl-url="https://cursatory.tail123678.ts.net:8443/sprint-reports/v6.8.12/">👁 Preview</button></span>, read it.');
    // #3657: this server's own `/plans/` page sits behind its auth gate, which
    // the unfurl fetch cannot pass, so it is the bare new-tab anchor alone.
    assert.equal(f('Plan: https://cursatory.tail123678.ts.net:8443/plans/111/p.md, read it.'),
      'Plan: <a class="v6-chat-link" href="https://cursatory.tail123678.ts.net:8443/plans/111/p.md" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">https://cursatory.tail123678.ts.net:8443/plans/111/p.md</a>, read it.');
    assert.match(f('(see https://x.example/a)'), /href="https:\/\/x\.example\/a"[^>]*>https:\/\/x\.example\/a<\/a>[\s\S]*\)$/);
    assert.match(f('https://x.example/wiki/A_(b)'), /href="https:\/\/x\.example\/wiki\/A_\(b\)"/);
  });

  it('a Markdown link shows its label; a same-origin path may be a target', () => {
    assert.match(f('[the plan](https://a.example/p)'), /<a class="v6-chat-link" href="https:\/\/a\.example\/p"[^>]*>the plan<\/a>/);
    assert.match(f('[plans](/plans/111/x.md)'), /<a class="v6-chat-link" href="\/plans\/111\/x\.md"/);
  });

  it('javascript:, data:, vbscript:, file: and protocol-relative targets are never links', () => {
    for (const t of ['[x](javascript:alert(1))', 'javascript:alert(1)', 'data:text/html,<b>1</b>', '[y](vbscript:msgbox(1))', 'file:///etc/passwd', '[z](//evil.example/x)',
      '[w](/\\evil.example/x)', '[v](/a\\b)']) {
      assert.doesNotMatch(f(t), /<a /, t);
    }
  });

  // #3355 deliverable 4b: a wrapped-line glue (now guarded, but still
  // possible from other capture paths) can leave a stray unmatched `(`
  // loose in what gets matched as a bare URL, e.g. `pull/3354(-fix` from a
  // parenthetical glued directly against the URL. The href is truncated
  // at the last unmatched `(` before the ordinary trailing-punctuation
  // strip runs, so the stray paren and whatever follows never end up
  // inside the link.
  it('truncates a bare URL at a trailing UNMATCHED "(" rather than including it and what follows', () => {
    const html = f('See https://github.com/acme/widgets/pull/3354(-fix for the patch');
    assert.match(html, /href="https:\/\/github\.com\/acme\/widgets\/pull\/3354"/);
    assert.doesNotMatch(html, /href="[^"]*\(-fix/);
    assert.match(html, /\(-fix for the patch/, 'the stray paren and its text survive as plain escaped text, not inside the href');
  });

  it('a BALANCED paren pair in a bare URL is kept, unaffected by the unmatched-paren truncation', () => {
    assert.match(f('https://x.example/wiki/A_(b)'), /href="https:\/\/x\.example\/wiki\/A_\(b\)"/);
  });

  it('never includes { or } in a bare URL match, even with none of the usual stop characters around them', () => {
    const html = f('curl https://api.example/x{y} now');
    assert.match(html, /href="https:\/\/api\.example\/x"/);
    assert.doesNotMatch(html, /href="[^"]*\{/);
  });

  it('escapes everything around and inside links', () => {
    const html = f('<b>hi</b> [<i>lbl</i>](https://a.example/?q=1&r=2) "https://b.example/x"');
    assert.doesNotMatch(html, /<b>|<i>/);
    assert.match(html, /href="https:\/\/a\.example\/\?q=1&amp;r=2"[^>]*>&lt;i&gt;lbl&lt;\/i&gt;<\/a>/);
    // A quote ends a bare URL, so it can never break out of the href. (#3107:
    // the unfurl wrapper's own markup sits between the closing </a> and the
    // escaped trailing text now, so this matches loosely across it.)
    assert.match(f('https://a.example/x"onmouseover="y'), /href="https:\/\/a\.example\/x"[^>]*>https:\/\/a\.example\/x<\/a>[\s\S]*&quot;onmouseover=&quot;y/);
    assert.match(html, /&quot;<span class="v6-chat-unfurl"[^>]*><a class="v6-chat-link" href="https:\/\/b\.example\/x"/);
  });

  it('an external image URL in an assistant turn is a link card and NO img, so nothing is fetched (A752-1)', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'See https://attacker.example/p.png?d=SECRET now' }] } } });
    const live = html.slice(html.indexOf('id="v6ChatLive"'), html.indexOf('id="v6ChatRecordedTail"'));
    assert.match(live, /<a class="v6-chat-link-preview" href="https:\/\/attacker\.example\/p\.png\?d=SECRET" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"/);
    assert.match(live, /<span class="v6-chat-link-preview-host">attacker\.example<\/span><span class="v6-chat-link-preview-path">\/p\.png\?d=SECRET<\/span>/);
    assert.doesNotMatch(html, /<img[^>]*attacker/);
    assert.doesNotMatch(live, /<img/);
  });

  it('an attached image with a blob URL is a thumbnail opening in a new tab; otherwise, or any non-blob value, a chip', () => {
    const thumb = f('look\nAttached: .tangleclaw/secrets/shot.png', { 'shot.png': 'blob:http://h/1' });
    assert.match(thumb, /^look\n<a class="v6-chat-link-preview v6-chat-thumb-link" href="blob:http:\/\/h\/1" target="_blank" rel="noopener noreferrer"[^>]*><img class="v6-chat-thumb" src="blob:http:\/\/h\/1" alt="shot\.png">/);
    assert.match(f('Attached: secrets/shot.png'), /^<span class="v6-chat-attachment"><span aria-hidden="true">📎<\/span> shot\.png<\/span>$/);
    assert.doesNotMatch(f('Attached: .tangleclaw/secrets/shot.png', { 'shot.png': 'javascript:alert(1)' }), /<img|href/);
    assert.doesNotMatch(f('Attached: .tangleclaw/secrets/notes.txt', { 'notes.txt': 'blob:http://h/2' }), /<img/);
  });
});
