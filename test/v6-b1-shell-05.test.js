'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow, makeStorage, mountShell, TWO_GROUP_TREE } = require('./helpers/v6-shell');

describe('tcV6ExtractLiveTurns recognizes Grok (#3374)', () => {
  const G = loadV6Shell();
  const run = (lines) => plain(G.tcV6ExtractLiveTurns(lines, 'grok', []));

  it('tucks pre-tool narrative before a ◈ tool call as its own thought turn, same as antigravity', () => {
    const out = run(['❯ fix the button', 'Let me check the file first.', '◈ Ran grep -rn button',
      'The button now confirms on a second click.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Let me check the file first.', thought: true },
      { role: 'assistant', text: 'The button now confirms on a second click.' }
    ]);
  });

  it('drops a bare "◆ Thought" recap header the same way codex/antigravity drop "▸ Thought"', () => {
    const out = run(['❯ fix the button', '◆ Thought', 'The button now confirms on a second click.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'The button now confirms on a second click.' }
    ]);
  });

  it('strips a right-aligned trailing wall-clock time from the echoed prompt row', () => {
    const out = run(['❯ fix the button                                                    2:34 PM', 'Done.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Done.' }
    ]);
  });

  // #3374 R-Gate R2 (PRR-B): a single-space-prefixed time at the end of a GENUINE user prompt
  // ("schedule this for 8:43 PM") must survive — only 2+ spaces of real right-column padding
  // means chrome, same threshold the assistant/thought-line strip already uses.
  it('never strips a single-space natural time from a genuine Grok user prompt', () => {
    const out = run(['❯ schedule this for 8:43 PM', 'Done.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'schedule this for 8:43 PM' },
      { role: 'assistant', text: 'Done.' }
    ]);
  });

  // #3374 R-Gate R1 (PRR-B live grok 1.0.92 capture): Grok right-pads a
  // trailing wall-clock time on its OWN assistant/thought lines too, not
  // just the echoed prompt — e.g. "DONE                    8:43 PM".
  it('strips a right-aligned trailing wall-clock time from an assistant reply line', () => {
    const out = run(['❯ fix the button', 'DONE                                                                8:43 PM']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'DONE' }
    ]);
  });

  it('strips a right-aligned trailing wall-clock time from a pre-tool thought line too', () => {
    const out = run(['❯ fix the button',
      'I\'ll run that command...                                            8:43 PM',
      '◈ Ran grep -rn button', 'Done.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'I\'ll run that command...', thought: true },
      { role: 'assistant', text: 'Done.' }
    ]);
  });

  it('never strips a single-space, ordinary-prose time ("...at 8:43 PM") — only 2+ spaces of real right-column padding counts', () => {
    const out = run(['❯ fix the button', 'I finished at 8:43 PM']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'I finished at 8:43 PM' }
    ]);
  });

  it('never strips the right-aligned time on any other engine, same as the prompt-echo strip\'s own exclusivity', () => {
    const out = plain(G.tcV6ExtractLiveTurns(['> fix the button', 'DONE                                                                8:43 PM'], 'claude', []));
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'DONE                                                                8:43 PM' }
    ]);
  });

  it('recognizes the boxed composer\'s prompt row (│ ❯ … │) the same as a bare one', () => {
    const out = run(['│ ❯ fix the button │', 'Done.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Done.' }
    ]);
  });

  it('strips the top header bar, the opt-in telemetry banner, the boxed composer\'s bottom border, and footer shortcuts', () => {
    const out = run([
      'main ~/project │ [Dashboard]',
      'Help improve Grok by sharing usage data. [Opt out] [Opt in]',
      'Off by default. Opt-in to allow SpaceXSI to use your data.',
      'Read Terms and Privacy Policy.',
      '❯ fix the button',
      'Done.',
      '╭──────────────────────────────╮',
      '│ ❯                            │',
      '╰──────── Grok 4.7 (high) ─────╯',
      'Shift+Tab:mode │ Ctrl+x:shortcuts'
    ]);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Done.' }
    ]);
  });

  it('drops the "Worked for <n>s" turn footer the same generic way every other engine\'s timing recap is dropped', () => {
    const out = run(['❯ fix the button', 'Done.', 'Worked for 12s']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Done.' }
    ]);
    assert.equal(out.activity, null);
  });

  it('never tucks a pre-tool reply on any other engine, same as antigravity\'s own exclusivity', () => {
    // #3374: `◈` is grok's own tool-call glyph, so it means nothing to any
    // other engine's rules — claude's own real marker (`⏺`) proves the
    // SAME exclusivity the #3361 antigravity test above already covers.
    const out = plain(G.tcV6ExtractLiveTurns(
      ['> fix the button', 'Let me check the file first.', '⏺ Explored 3 files',
        'The button now confirms on a second click.'], 'claude', []));
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Let me check the file first.\nThe button now confirms on a second click.' }
    ]);
  });

  // #3374 follow-up (Operator-reported, live grok-test capture,
  // Screenshot-2026-11-29-at-10.12.52-AM.png): Grok's real reply never
  // surfaced at all. Root cause: Grok indents EVERYTHING it draws by a
  // fixed number of spaces — its own echoed prompt, its empty composer
  // box, and its real reply — which cascaded into three failures at once:
  // the indented prompt fell through into `reply[]` as prose; the
  // "◆ Thought for Ns" recap right after it then flushed THAT prose as a
  // bogus thought turn and set block='tool'; and the real reply, also
  // indented past the generic 4+-space "this is tool output" threshold,
  // was swallowed as that tool's own output and discarded along with the
  // "Worked for Ns" footer. This reproduces the exact fixture lines from
  // the live capture end to end.
  it('recovers Grok\'s real reply from a live grok-test capture (Operator-reported regression)', () => {
    const out = run([
      '     ❯ are you aware your inside a TangleClaw system?            10:10 AM',
      '     ◆ Thought for 0.9s',
      '     Yes. This session is a TangleClaw-managed pane — I can see the project context around me.',
      '     Worked for 4.9s',
      '  │ ❯       │'
    ]);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'are you aware your inside a TangleClaw system?' },
      { role: 'assistant', text: 'Yes. This session is a TangleClaw-managed pane — I can see the project context around me.' }
    ]);
    assert.equal(out.activity, null, '"Worked for 4.9s" settles activity, same as every other engine\'s turn-end recap');
  });

  it('never turns Grok\'s own empty, indented composer box into a spurious assistant turn', () => {
    const out = run(['❯ fix the button', 'Done.', '  │ ❯       │']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Done.' }
    ]);
  });

  it('still swallows Grok\'s own real tool-output marker lines under a tool block, indentation aside', () => {
    const out = run(['❯ fix the button', '◈ Ran grep -rn button', '     ⎿ 3 matches found', 'Done.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Done.' }
    ]);
  });
});

describe('chat header version and branch badges (#3057)', () => {
  const G = loadV6Shell();
  const view = (project) => ({ project: Object.assign({ id: 12, name: 'TC-Lane-PM' }, project), sessionId: 1,
    events: [], chat: { mode: 'direct', status: 'active', members: [] } });
  const header = (html) => html.slice(html.indexOf('class="v6-chat-talking-to"'), html.indexOf('class="v6-chat-actions"'));

  it('shows the project version and its git branch inside .v6-chat-talking-to', () => {
    const html = header(G.tcV6ConversationViewMarkup(view({ version: '6.2.3', git: { branch: 'main', dirty: false, latestTag: 'v6.2.2' } })));
    assert.match(html, /<span class="v6-chat-version-badge" title="This project's version">6\.2\.3<\/span>/);
    assert.match(html, /<span class="v6-chat-git-badge" title="Git branch">⎇ main<\/span>/);
  });

  it('falls back to the latest tag, stars only a branch known to be dirty, and escapes both', () => {
    const tagged = header(G.tcV6ConversationViewMarkup(view({ version: null, git: { branch: 'fix/<x>', dirty: true, latestTag: 'v1.0.0' } })));
    assert.match(tagged, /v6-chat-version-badge[^>]*>v1\.0\.0</);
    assert.match(tagged, /<span class="v6-chat-git-badge is-dirty" title="Git branch, with uncommitted changes">⎇ fix\/&lt;x&gt;\*<\/span>/);
    const unknown = header(G.tcV6ConversationViewMarkup(view({ git: { branch: 'main', dirty: null } })));
    assert.match(unknown, /<span class="v6-chat-git-badge" title="Git branch">⎇ main<\/span>/);
    assert.doesNotMatch(unknown, /v6-chat-version-badge/);
  });

  it('renders no badge for a row with neither field', () => {
    const html = header(G.tcV6ConversationViewMarkup(view({})));
    assert.doesNotMatch(html, /v6-chat-version-badge|v6-chat-git-badge/);
  });
});

describe('» Show Fleet from the chat (#3057)', () => {
  const G = loadV6Shell();
  const chatView = { project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [], chat: { mode: 'direct', status: 'active', members: [] } };

  // Restated by #3059: the button moved from the head of the actions to the head of the identity strip.
  it('leads the chat toolbar\'s identity strip only while the sidebar is collapsed', () => {
    const shown = G.tcV6ConversationViewMarkup(Object.assign({}, chatView, { chat: Object.assign({}, chatView.chat, { sidebarCollapsed: true }) }));
    const actions = shown.slice(shown.indexOf('class="v6-chat-identity"'));
    assert.match(actions, /^class="v6-chat-identity"><button type="button" id="v6ChatShowFleet" class="btn btn-secondary btn-small v6-chat-show-fleet"\s+data-action="toggle-sidebar-drawer" aria-controls="v6ShellSidebar" aria-expanded="false"\s+aria-label="Show Fleet sidebar" title="Restore the Fleet sidebar">» Show Fleet<\/button>/);
    assert.doesNotMatch(G.tcV6ConversationViewMarkup(chatView), /v6ChatShowFleet/);
  });

  it('in the mounted shell, both Show Fleet controls appear once the sidebar hides, and the chat one restores it', () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView } });
    assert.doesNotMatch(root.innerHTML, /id="v6ChatShowFleet"/);
    doc.getElementById('v6SidebarCollapse').dispatch('click');
    assert.match(root.innerHTML, /id="v6SidebarExpand"/, 'the header control');
    assert.match(root.innerHTML, /id="v6ChatShowFleet"/, 'the chat control');
    const chatButton = doc.getElementById('v6ChatShowFleet');
    chatButton.focus();
    chatButton.dispatch('click');
    assert.equal(shell.isSidebarCollapsed(), false);
    assert.doesNotMatch(root.innerHTML, /id="v6ChatShowFleet"|id="v6SidebarExpand"/);
    assert.equal(doc.activeElement, doc.getElementById('v6SidebarCollapse'));
  });

  it('the header holding » Show Fleet is sticky while the sidebar is collapsed', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.v6-shell-root--sidebar-collapsed \.v6-shell-header \{\s*position: sticky;\s*top: 0;/);
  });
});

describe('tcV6FormatElapsed and the busy line markup (#3057)', () => {
  const G = loadV6Shell();
  it('formats seconds, minutes and hours', () => {
    assert.deepEqual([0, 999, 1000, 59999, 60000, 72000, 3599000, 3600000, 3723000, -5, NaN].map(G.tcV6FormatElapsed),
      ['0s', '0s', '1s', '59s', '1m 0s', '1m 12s', '59m 59s', '1h 0m', '1h 2m', '0s', '0s']);
  });

  it('strips the label\'s static dots and adds animated dots and the time; an empty label reads Working', () => {
    const chat = (activity) => G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 1, events: [],
      chat: { status: 'active', members: [], live: { turns: [], question: null, activity }, activityElapsed: '1m 12s' } });
    [['Thinking…', 'Thinking'], ['Running command...', 'Running command'], ['Working..', 'Working'], ['Reading.', 'Reading'],
      ['…', 'Working'], ['Compiling', 'Compiling']].forEach(([input, label]) => {
      assert.match(chat(input), new RegExp(`<span class="v6-chat-activity-label">${label}</span><span class="v6-chat-activity-dots" aria-hidden="true"></span> <span id="v6ChatActivityTimer" class="v6-chat-activity-timer" aria-hidden="true">1m 12s</span>`), input);
    });
  });

  it('a pending send reads as Working before the engine reports anything', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 1, events: [],
      chat: { status: 'active', members: [], live: null, send: { kind: 'pending', message: 'Sending to P…' } } });
    assert.match(html, /<p id="v6ChatActivity" class="v6-chat-activity is-busy"[^>]*><span class="v6-chat-activity-label">Working<\/span>/);
  });

  it('the dots animate, and hold still under reduced motion', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.v6-chat-activity-dots::after \{[^}]*content: '\.\.\.';[^}]*animation: v6-chat-dots [^;]*steps\(4, end\) infinite;/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.v6-chat-activity-dots::after \{ animation: none; width: auto; \}/);
  });
});

describe('the busy clock in the mounted shell and live controller (#3057)', () => {
  /**
   * A chat on a fake clock: `peeks` are what each read of the pane shows.
   * @param {Array<Array<string>>} peeks
   */
  function mountBusyChat(peeks, engine) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    let n = 0;
    let clock = 1000000;
    const rows = [{ id: 12, name: 'TC-Lane-PM', engine: { id: engine || 'claude' } }];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: rows };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1592 };
      if (/conversation\/events/.test(url)) return { events: [] };
      if (url === '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1') return { lines: peeks[Math.min(n++, peeks.length - 1)] };
      return null;
    };
    const polls = [];
    const ticks = new Map();
    let nextTick = 0;
    const cleared = [];
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => ({ ok: true }), storage: null,
      setInterval: (fn) => { polls.push(fn); return polls.length - 1; }, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null,
      now: () => clock,
      setInterval: (fn, ms) => { assert.equal(ms, 1000); const id = `t${nextTick++}`; ticks.set(id, fn); return id; },
      clearInterval: (id) => { cleared.push(id); ticks.delete(id); },
      onRender: (r) => pending.push(live.handleRoute(r)), onSendChat: (t) => pending.push(live.sendChat(t)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    const advance = (ms) => { clock += ms; [...ticks.values()].forEach((fn) => fn()); };
    const activity = () => doc.getElementById('v6ChatActivity');
    return { shell, doc, root, polls, ticks, cleared, settle, advance, activity, live };
  }

  // The mini DOM registers elements by id only: a full render is read from
  // the root's markup, an in-place update from the element it changed.
  const timerIn = (html) => { const m = /id="v6ChatActivityTimer"[^>]*>([^<]*)</.exec(html); return m ? m[1] : null; };
  const labelIn = (html) => { const m = /class="v6-chat-activity-label">([^<]*)</.exec(html); return m ? m[1] : null; };

  it('the elapsed time ticks each second while busy, keeps its start across polls, and stops with its ticker once idle', async () => {
    const busy = ['> go', '✶ Thinking… (esc to interrupt)'];
    const m = mountBusyChat([busy, busy, ['> go', '⏺ Done.']]);
    await m.settle();
    assert.match(m.root.innerHTML, /<p id="v6ChatActivity" class="v6-chat-activity is-busy"/);
    assert.equal(labelIn(m.root.innerHTML), 'Thinking');
    assert.equal(timerIn(m.root.innerHTML), '0s');
    assert.equal(m.ticks.size, 1);
    m.advance(1000);
    assert.equal(m.doc.getElementById('v6ChatActivityTimer').innerHTML, '1s');
    m.advance(71000);
    assert.equal(m.doc.getElementById('v6ChatActivityTimer').innerHTML, '1m 12s');
    await m.polls[0]();
    assert.equal(timerIn(m.activity().innerHTML), '1m 12s', 'a poll that is still busy keeps the start');
    assert.equal(m.activity().className, 'v6-chat-activity is-busy');
    assert.equal(m.ticks.size, 1, 'one ticker, not one per poll');
    await m.polls[0]();
    assert.equal(m.activity().className, 'v6-chat-activity');
    assert.equal(m.activity().innerHTML, '');
    assert.equal(m.ticks.size, 0);
    assert.equal(m.cleared.length, 1);
  });

  it('a full re-render keeps the running time, and destroy() stops the ticker', async () => {
    const busy = ['> go', '✶ Thinking… (esc to interrupt)'];
    const m = mountBusyChat([busy]);
    await m.settle();
    m.advance(5000);
    m.shell.toggleSidebar(true);
    assert.equal(timerIn(m.root.innerHTML), '5s');
    assert.equal(m.ticks.size, 1);
    m.shell.destroy();
    assert.equal(m.ticks.size, 0);
  });

  it('a sent message reads as Working at once and stays so until the engine takes over, then follows the engine', async () => {
    const before = ['> earlier', '⏺ Earlier reply.'];
    const m = mountBusyChat([before, before, before, ['> earlier', '⏺ Earlier reply.', '> go', '✶ Running… (esc to interrupt)']]);
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /is-busy/, 'idle before the send');
    m.doc.getElementById('v6ChatInput').value = 'go';
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await m.settle();
    assert.equal(labelIn(m.root.innerHTML), 'Working', 'Working after delivery, before the pane shows anything');
    m.advance(3000);
    await m.polls[m.polls.length - 1]();
    assert.equal(labelIn(m.activity().innerHTML), 'Working');
    await m.polls[m.polls.length - 1]();
    assert.equal(labelIn(m.activity().innerHTML), 'Running', 'the engine\'s own label takes over');
    assert.equal(timerIn(m.activity().innerHTML), '3s', 'one clock from the send onwards');
  });

  it('a just-sent chat stops reading as Working once a new reply appears, or after three reads with neither', async () => {
    const before = ['> earlier', '⏺ Earlier reply.'];
    const replied = mountBusyChat([before, ['> earlier', '⏺ Earlier reply.', '> go', '⏺ Done already.']]);
    await replied.settle();
    replied.doc.getElementById('v6ChatInput').value = 'go';
    replied.doc.getElementById('v6ChatForm').dispatch('submit');
    await replied.settle();
    assert.doesNotMatch(replied.root.innerHTML, /is-busy/, 'a reply already on screen ends the wait');
    assert.equal(replied.ticks.size, 0);

    const silent = mountBusyChat([before]);
    await silent.settle();
    silent.doc.getElementById('v6ChatInput').value = 'go';
    silent.doc.getElementById('v6ChatForm').dispatch('submit');
    await silent.settle();
    assert.equal(labelIn(silent.root.innerHTML), 'Working', 'first read after the send');
    await silent.polls[silent.polls.length - 1]();
    await silent.polls[silent.polls.length - 1]();
    assert.equal(labelIn(silent.activity().innerHTML), 'Working', 'still waiting at the third read');
    await silent.polls[silent.polls.length - 1]();
    assert.equal(silent.activity().innerHTML, '', 'a fourth read with no engine activity ends it');
    assert.equal(silent.ticks.size, 0);
  });

  // #3361: lastReply() must skip a thought turn the same way
  // openPrior/latestReplyText already do, or an antigravity pre-tool/glued
  // reasoning line (landing BEFORE the real reply) ends the Working wait
  // the instant it appears, not when the real reply does.
  it('on antigravity, a pre-tool thought line alone does not end the Working wait', async () => {
    const before = ['❯ earlier', '● Ran npm test', 'Earlier reply.'];
    const thoughtOnly = before.concat(['❯ go', 'Let me check the file first.', '● Explored 3 files']);
    const withReply = thoughtOnly.concat(['The button now confirms.']);
    const m = mountBusyChat([before, thoughtOnly, thoughtOnly, withReply], 'antigravity');
    await m.settle();
    m.doc.getElementById('v6ChatInput').value = 'go';
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await m.settle();
    assert.equal(labelIn(m.root.innerHTML), 'Working', 'first read after the send');
    await m.polls[m.polls.length - 1]();
    assert.equal(labelIn(m.activity().innerHTML), 'Working', 'a pre-tool thought alone must not end the wait');
    await m.polls[m.polls.length - 1]();
    assert.equal(m.activity().innerHTML, '', 'the wait ends once the real (non-thought) reply appears');
  });
});

describe('the busy pill keeps its time visible on a phone (#3057 browser check)', () => {
  it('is a flex row whose label truncates while the dots and time keep their width', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.v6-chat-activity\.is-busy \{[^}]*display: inline-flex;/);
    assert.match(css, /\.v6-chat-activity-label \{\s*min-width: 0;\s*overflow: hidden;\s*text-overflow: ellipsis;\s*white-space: nowrap;\s*\}/);
    assert.match(css, /\.v6-chat-activity-dots,\s*\.v6-chat-activity-timer \{\s*flex: none;\s*\}/);
    assert.match(css, /\.v6-chat-git-badge\.is-dirty \{ border-color: #d4a72c; \}/, 'amber border only, readable text in both themes');
  });
});

describe('Open Hood matches the chat\'s compact buttons (#3057, PM)', () => {
  const G = loadV6Shell();
  it('is a small button without an underline inside .v6-chat-actions', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 1, events: [], chat: { status: 'active', members: [] } });
    // Restated by #3059: Open Hood is now a >_ icon button, named by its title and aria-label.
    assert.match(html, /<a class="btn btn-secondary btn-small v6-chat-icon-btn v6-open-hood" href="\/session\/P" title="Open Hood \(Live Terminal\)" aria-label="Open Hood \(Live Terminal\)"><span aria-hidden="true">&gt;_<\/span><\/a>/);
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.v6-chat-actions \.v6-open-hood \{\s*display: inline-flex;\s*margin-bottom: 0;\s*text-decoration: none;\s*\}/);
  });
});

describe('pane and repo text reaching the chat header and busy line is escaped (#3057, TC-Lane-C R-Gate B1/B2)', () => {
  const G = loadV6Shell();
  const hostile = '<img src=x onerror=alert(1)>';

  it('B1: a busy label taken from the pane renders escaped, on first render and through setLive', () => {
    const live = plain(G.tcV6ExtractLiveTurns(['> go', `✶ ${hostile}… (esc to interrupt)`], 'claude', []));
    assert.equal(live.activity, `${hostile}…`, 'the extractor hands the label on as raw pane text');
    const chatView = (l) => ({ project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [], chat: { mode: 'direct', status: 'active', members: [], live: l } });
    const { shell, root, doc } = mountShell({ tree: TWO_GROUP_TREE, storage: null, setInterval: () => 1, clearInterval: () => {},
      detail: { kind: 'conversation', view: chatView(null) } });
    shell.setDetail({ kind: 'conversation', view: chatView(live) });
    const first = root.innerHTML.slice(root.innerHTML.indexOf('id="v6ChatActivity"'), root.innerHTML.indexOf('id="v6ChatForm"'));
    assert.match(first, /class="v6-chat-activity-label">&lt;img src=x onerror=alert\(1\)&gt;</);
    assert.doesNotMatch(first, /<img/);
    shell.setLive({ peek: null, live: Object.assign({}, live, { activity: `${hostile} again` }) });
    const polled = doc.getElementById('v6ChatActivity').innerHTML;
    assert.match(polled, /class="v6-chat-activity-label">&lt;img src=x onerror=alert\(1\)&gt; again</);
    assert.doesNotMatch(polled, /<img/);
  });

  it('B2: a version or latest tag from the repo renders escaped in its badge', () => {
    const header = (project) => {
      const html = G.tcV6ConversationViewMarkup({ project: Object.assign({ id: 12, name: 'P' }, project), sessionId: 1, events: [], chat: { status: 'active', members: [] } });
      return html.slice(html.indexOf('class="v6-chat-talking-to"'), html.indexOf('class="v6-chat-actions"'));
    };
    const fromVersion = header({ version: '<b>x</b>' });
    assert.match(fromVersion, /v6-chat-version-badge[^>]*>&lt;b&gt;x&lt;\/b&gt;</);
    assert.doesNotMatch(fromVersion, /<b>x/);
    const fromTag = header({ version: null, git: { latestTag: `v1${hostile}` } });
    assert.match(fromTag, /v6-chat-version-badge[^>]*>v1&lt;img src=x onerror=alert\(1\)&gt;</);
    assert.doesNotMatch(fromTag, /<img/);
  });
});

describe('the sidebar marks the lane the chat talks to (#3059)', () => {
  /**
   * A shell and live controller on `hash`, over a TC-Lane group whose PM is the delegate.
   * @param {string} hash
   */
  function mountRoute(hash) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const rows = [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }, { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' } }];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: rows };
      if (/\/status$/.test(url)) return { active: true, sessionId: 1 };
      if (/conversation\/events$/.test(url)) return { events: [] };
      if (/\/peek\?lines=2000$/.test(url)) return { lines: [] };
      return null;
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null,
      setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow(hash), storage: null, setInterval: () => 0, clearInterval: () => {},
      onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    /** @returns {Array<string>} The member links marked active, as their hrefs. */
    const activeMembers = () => [...root.innerHTML.matchAll(/<a class="v6-shell-member-link[^"]*\bis-active"\s+aria-current="page"[^>]*href="([^"]+)"/g)].map((x) => x[1]);
    return { root, settle, activeMembers };
  }

  it('a project route marks its delegate member active, with aria-current="page"', async () => {
    const m = mountRoute('#/projects/tc-lane');
    await m.settle();
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>TC-Lane-PM<\/strong>/, 'the chat resolved to the PM delegate');
    assert.deepEqual(m.activeMembers(), ['#/resources/12/conversation']);
  });

  it('a fleet route marks the same delegate, and a member route marks the member it names', async () => {
    const fleet = mountRoute('#/projects/tc-lane/fleets/tc-lane');
    await fleet.settle();
    assert.deepEqual(fleet.activeMembers(), ['#/resources/12/conversation']);
    const direct = mountRoute('#/resources/10/conversation');
    await direct.settle();
    assert.deepEqual(direct.activeMembers(), ['#/resources/10/conversation']);
  });

  it('a route with no chat marks no member', async () => {
    const m = mountRoute('#/settings/help');
    await m.settle();
    assert.deepEqual(m.activeMembers(), []);
  });

  it('the active lane is bold, tinted and accented on its left edge', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.v6-shell-member-link\.is-active \{\s*background: var\(--accent-bg[^;]*;\s*font-weight: 700;\s*box-shadow: inset 3px 0 0 #56d364;\s*\}/);
    assert.match(css, /\.v6-shell-project\.is-active,\s*\.v6-shell-fleet\.is-active \{[^}]*font-weight: 700;/);
  });
});

describe('the chat header is one compact row of identity and icons (#3059)', () => {
  const G = loadV6Shell();
  const view = (chat, project) => ({ project: Object.assign({ id: 12, name: 'TC-Lane-PM' }, project), sessionId: 1592, events: [],
    chat: Object.assign({ mode: 'delegate', nodeId: 'tc-lane', nodeName: 'TC-Lane', status: 'active',
      members: [{ id: '10', name: 'TC-Lane-A' }, { id: '12', name: 'TC-Lane-PM' }] }, chat || {}) });
  const header = (html) => html.slice(html.indexOf('<header class="v6-chat-header">'), html.indexOf('</header>'));

  it('Open Hood and Refresh are icon buttons named by title and aria-label, ids kept', () => {
    const h = header(G.tcV6ConversationViewMarkup(view()));
    assert.match(h, /class="btn btn-secondary btn-small v6-chat-icon-btn v6-open-hood"[^>]*title="Open Hood \(Live Terminal\)" aria-label="Open Hood \(Live Terminal\)"><span aria-hidden="true">&gt;_<\/span><\/a>/);
    assert.match(h, /<button type="button" id="v6ChatRefresh" class="btn btn-secondary btn-small v6-chat-icon-btn" title="Refresh conversation" aria-label="Refresh conversation"><span aria-hidden="true">↻<\/span><\/button>/);
    assert.doesNotMatch(h, />Refresh<|>Open Hood \(Live Terminal\)</, 'no word labels left on those two');
  });

  it('#3153: Edit Session is a clearly labeled button, not a bare icon, beside a direct engine picker', () => {
    const h = header(G.tcV6ConversationViewMarkup(view()));
    // R2 CI-FIX: title/aria-label stay "Project Settings" — pinned verbatim by
    // test/v6-browser-shell-and-conversation-e2e.test.js, outside this car's
    // file scope — while the visible button text changes to "⚙ Edit Session".
    assert.match(h, /<button type="button" id="v6ChatSettings" class="btn btn-secondary btn-small v6-chat-settings-btn"\s*title="Project Settings" aria-label="Project Settings"><span aria-hidden="true">⚙ Edit Session<\/span><\/button>/);
    assert.match(h, /<select id="v6ChatEngineSelect" class="btn btn-secondary btn-small v6-engine-select" data-action="change-chat-engine"/);
    assert.match(h, /<option value="claude" selected>claude<\/option>/);
  });

  it('#4264: the chat header shows the engine its fleet decides as a button to Fleet Settings', () => {
    const own = loadV6Shell();
    Object.assign(own, require('./_api-helper-globals')());
    const h = header(own.tcV6ConversationViewMarkup(view(null, { engine: { id: 'codex' }, groups: [{ id: 'g1', name: 'Core', governed: true }] })));
    assert.match(h, /<button type="button" id="v6ChatEngineSelect"[^>]*data-action="open-fleet-seat"[^>]*>codex ⚙</);
    assert.doesNotMatch(h, /<select id="v6ChatEngineSelect"/);
  });

  it('#3153: the engine picker defaults to the project\'s own configured engine, not always claude', () => {
    const h = header(G.tcV6ConversationViewMarkup(view(null, { engine: { id: 'codex' } })));
    assert.match(h, /<option value="codex" selected>codex<\/option>/);
    assert.doesNotMatch(h, /<option value="claude" selected>/);
  });

  it('the identity strip carries the full detail as a tooltip and screen-reader text, and short chips on screen', () => {
    const delegate = header(G.tcV6ConversationViewMarkup(view()));
    assert.match(delegate, /<div class="v6-chat-identity">\s*<p class="v6-chat-talking-to" title="Talking to TC-Lane-PM \(#1592\) · Designated Project Delegate · Active"><span class="sr-only">Talking to: <\/span><strong>TC-Lane-PM<\/strong> \(#1592\)<span class="sr-only"> · Designated Project Delegate<\/span>/);
    // #3807: names the FLEET itself ("TC-Lane Fleet"), not the generic
    // word "Delegate" — QA read a bare "Delegate" chip as "I've been
    // dropped onto an individual session," not "this is a Fleet view."
    assert.match(delegate, /<span class="v6-chat-mode" aria-hidden="true">TC-Lane Fleet<\/span>/);
    const direct = header(G.tcV6ConversationViewMarkup(view({ mode: 'direct', status: 'idle' }, { id: 10, name: 'TC-Lane-A' })));
    assert.match(direct, /title="Talking to TC-Lane-A \(#1592\) · Direct Session · Idle"/);
    assert.match(direct, /<span class="v6-chat-mode" aria-hidden="true">Direct<\/span>/);
  });

  it('the identity tooltip escapes the project name', () => {
    const h = header(G.tcV6ConversationViewMarkup(view({}, { name: 'x"><img src=x onerror=alert(1)>' })));
    assert.match(h, /title="Talking to x&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt; \(#1592\)/);
    assert.doesNotMatch(h, /<img/);
  });

  it('the delegate select keeps its accessible name, gains a tooltip, and its visible label text is gone', () => {
    const h = header(G.tcV6ConversationViewMarkup(view()));
    // Restated by #3063: the tooltip now leads with what the select does, then the #3059 wording.
    // Restated by #3079: the label is hidden (the Fleet sidebar switches members); the node stays.
    assert.match(h, /<label class="v6-chat-delegate-label" hidden><span class="sr-only">Delegate<\/span>\s*<select id="v6ChatDelegate"[^>]*aria-label="Choose who this project's chat talks to" title="Choose who this project's chat talks to — Switch Designated Project Delegate">/);
  });

  it('in a chat the route heading and the group heading are hidden from sight but kept for screen readers', () => {
    const { root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null, initialHash: '#/resources/12/conversation',
      detail: { kind: 'conversation', view: view() } });
    assert.ok(root.classList.contains('v6-shell-root--chat'));
    assert.match(root.innerHTML, /<h1 class="v6-shell-title">/, 'the h1 is still in the page');
    assert.match(root.innerHTML, /<h2 class="v6-detail-title">TC-Lane<\/h2>/);
    shell.setDetail(null);
    assert.equal(root.classList.contains('v6-shell-root--chat'), false, 'other views keep their heading');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.v6-shell-root--chat \.v6-shell-title,\s*\.v6-chat-header \.v6-detail-title \{\s*position: absolute;\s*width: 1px;\s*height: 1px;[^}]*clip: rect\(0, 0, 0, 0\);/);
    assert.match(css, /\.v6-chat-header \{\s*display: flex;\s*flex-wrap: wrap;\s*align-items: center;\s*justify-content: space-between;/);
    assert.match(css, /\.v6-chat-icon-btn \{\s*min-width: 44px;/, 'icon buttons keep a 44px target');
  });
});

describe('the delegate chip escapes the delegate name in its title and accessible name (#3059, Charter A708 guardrail 4)', () => {
  const G = loadV6Shell();
  it('a hostile delegate name renders escaped in the title, the aria-label and the text', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 10, name: 'TC-Lane-A' }, sessionId: 1, events: [],
      chat: { mode: 'direct', nodeId: 'tc-lane', status: 'active', members: [], delegate: { id: '12', name: '<b>x</b>"' } } });
    const chip = html.slice(html.indexOf('<a id="v6ChatToDelegate"'), html.indexOf('</a>', html.indexOf('<a id="v6ChatToDelegate"')) + 4);
    assert.match(chip, /title="Switch to Delegate: &lt;b&gt;x&lt;\/b&gt;&quot;"/);
    assert.match(chip, /aria-label="Switch to Delegate: &lt;b&gt;x&lt;\/b&gt;&quot;"/);
    assert.match(chip, /<span aria-hidden="true">⇄<\/span> &lt;b&gt;x&lt;\/b&gt;&quot;<\/a>$/);
    assert.doesNotMatch(chip, /<b>x/);
  });
});

describe('telemetry chips say what they measure (#3063)', () => {
  const G = loadV6Shell();
  const bar = { scope: 'global', metrics: {
    activeSessions: { value: 23, confidence: 'observed' },
    health: { value: 'healthy', confidence: 'estimated' },
    versionDrift: { value: '6.2.5', confidence: 'observed' }
  } };
  const titles = (html) => [...html.matchAll(/<span class="v6-telemetry-chip[^"]*" title="([^"]*)">/g)].map((m) => m[1]);

  // Restated by #3079: Active sessions, Health and Version are drawn in the footer status bar,
  // so the header and the footer together carry every chip.
  // Restated by #3973: the footer starts with Health.
  const both = (b) => G.tcV6TelemetryHeaderMarkup(b) + G.tcV6WatermarkFooterMarkup(true, b);

  it('every chip has a tip with its value, its meaning and how sure the reading is', () => {
    assert.deepEqual(titles(both(bar)), [
      'Tokens: no reading yet — model tokens used (unavailable)',
      'Quota window: no reading yet — engine usage-quota window (unavailable)',
      'Context: no reading yet — how full a session&#39;s context window is (unavailable)',
      'Medusa: no reading yet — Medusa messages waiting to be read (unavailable)',
      'Health: healthy — server health (estimated)',
      'Active sessions: 23 — live sessions on this TangleClaw server (observed)',
      'Version: 6.2.5 — the TangleClaw version this server runs (observed)'
    ]);
  });

  it('a metric that gains a reading never reads as uncollected beside its value (cumulative review)', () => {
    const tips = titles(G.tcV6TelemetryHeaderMarkup({ scope: 'global', metrics: { tokens: { value: 1234, confidence: 'observed' } } }));
    assert.equal(tips[0], 'Tokens: 1234 — model tokens used (observed)');
    assert.doesNotMatch(tips.join('\n'), /not collected/);
  });

  it('a hostile metric value is escaped in the tip and in the chip', () => {
    const html = both({ scope: 'global', metrics: { versionDrift: { value: '"><img src=x onerror=alert(1)>', confidence: 'observed' } } });
    assert.match(html, /title="Version: &quot;&gt;&lt;img src=x onerror=alert\(1\)&gt; — the TangleClaw version this server runs \(observed\)"/);
    assert.doesNotMatch(html, /<img/);
  });

  it('a chip with no reading stays in the page (B4 keeps every metric)', () => {
    const html = both(bar);
    assert.equal((html.match(/class="v6-telemetry-chip /g) || []).length, 7);
    assert.equal((html.match(/v6-telemetry-chip is-unavailable/g) || []).length, 4);
  });
});

describe('in a chat the telemetry bar sits inside the chat header row (#3063)', () => {
  const G = loadV6Shell();
  const bar = { scope: 'global', metrics: { activeSessions: { value: 23, confidence: 'observed' } } };
  const chatView = { project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [], chat: { mode: 'direct', status: 'active', members: [] } };

  it('the bar renders once, inside .v6-chat-header between the identity strip and the actions', () => {
    const { root } = mountShell({ tree: TWO_GROUP_TREE, storage: null, telemetry: bar, detail: { kind: 'conversation', view: chatView } });
    const html = root.innerHTML;
    assert.equal((html.match(/class="v6-telemetry-header"/g) || []).length, 1, 'one bar, not two');
    const header = html.slice(html.indexOf('<header class="v6-chat-header">'), html.indexOf('</header>'));
    const identity = header.indexOf('class="v6-chat-identity"');
    const telemetry = header.indexOf('class="v6-telemetry-header"');
    const actions = header.indexOf('class="v6-chat-actions"');
    assert.ok(identity !== -1 && identity < telemetry && telemetry < actions, 'identity, then telemetry, then actions');
    assert.ok(html.indexOf('class="v6-telemetry-header"') > html.indexOf('<main id="v6ShellMain"'), 'not in the top grid row');
  });

  it('with no bar yet, the chat row carries the unavailable placeholder rather than a second row', () => {
    const { root } = mountShell({ tree: TWO_GROUP_TREE, storage: null, telemetry: null, detail: { kind: 'conversation', view: chatView } });
    const header = root.innerHTML.slice(root.innerHTML.indexOf('<header class="v6-chat-header">'), root.innerHTML.indexOf('</header>'));
    assert.match(header, /class="v6-telemetry-header is-unavailable"/);
    assert.equal((root.innerHTML.match(/v6-telemetry-header/g) || []).length, 1);
  });

  it('outside a chat the bar returns to its own row above the main view', () => {
    const { root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null, telemetry: bar, detail: { kind: 'conversation', view: chatView } });
    shell.setDetail(null);
    const html = root.innerHTML;
    assert.equal((html.match(/class="v6-telemetry-header"/g) || []).length, 1);
    assert.ok(html.indexOf('class="v6-telemetry-header"') < html.indexOf('<main id="v6ShellMain"'));
  });

  it('a conversation rendered without a bar (the pure markup call) draws none', () => {
    assert.doesNotMatch(G.tcV6ConversationViewMarkup(chatView), /v6-telemetry-header/);
  });

  it('in a chat the chips are one-line pills and a chip with no reading is hidden', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.v6-shell-root--chat \.v6-telemetry-chip \{\s*flex-direction: row;\s*align-items: center;\s*gap: 4px;\s*padding: 1px 8px;\s*border-radius: 999px;\s*font-size: 0\.8em;/);
    assert.match(css, /\.v6-shell-root--chat \.v6-telemetry-chip\.is-unavailable \{\s*display: none;\s*\}/);
    assert.match(css, /\.v6-shell-root--chat \.v6-telemetry-header \{\s*margin-bottom: 0;/);
  });
});

describe('the sidebar\'s four-icon toolbar (#3068)', () => {
  const projects = [{ id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } }, { id: 21, name: 'Medusa-PM', engine: { id: 'codex' } }];
  function mount(opts) {
    const m = mountShell(Object.assign({ tree: TWO_GROUP_TREE, storage: null }, opts || {}));
    m.shell.setProjects(projects);
    return m;
  }

  it('renders four symbol-only icons, each named by its title and aria-label, in a toolbar', () => {
    const { root } = mount();
    const bar = root.innerHTML.slice(root.innerHTML.indexOf('role="toolbar"'), root.innerHTML.indexOf('id="v6FilterFleet"'));
    assert.match(bar, /aria-label="Fleet sidebar tools"/);
    const icon = (id) => new RegExp(`<button type="button" id="${id}" class="btn btn-secondary btn-small v6-sidebar-icon[^"]*"[^>]*>`).exec(bar);
    assert.match(icon('v6SidebarCollapse')[0], /class="[^"]*v6-sidebar-collapse"[^>]*data-action="toggle-sidebar-drawer"[^>]*title="Hide Fleet sidebar" aria-label="Hide Fleet sidebar"/);
    assert.match(icon('v6SidebarModeFleet')[0], /aria-pressed="true"[^>]*title="Fleet view" aria-label="Fleet view"/);
    assert.match(icon('v6SidebarSearchToggle')[0], /aria-controls="v6SidebarSearch" aria-expanded="false" aria-pressed="false"[^>]*title="Search projects and filter by engine"/);
    // Restated by #3066: the reserved slot became the chat history and recents toggle.
    assert.match(icon('v6SidebarFutureSlot')[0], /aria-controls="v6HistoryPanel" aria-expanded="false" aria-pressed="false"[^>]*title="Chat history and recents" aria-label="Chat history and recents"/);
    assert.doesNotMatch(icon('v6SidebarFutureSlot')[0], / disabled/);
    for (const glyph of ['«', '❖', '🔍', '🕓']) assert.match(bar, new RegExp(`<span aria-hidden="true">${glyph}</span>`));
    assert.doesNotMatch(bar, />« Hide Fleet<|>Expand all<|>Collapse all</, 'no words on the toolbar');
  });

  it('the fleet-view icon is the only mode today: clicking it keeps it pressed and changes nothing', () => {
    const { doc, root } = mount();
    const before = root.innerHTML;
    doc.getElementById('v6SidebarModeFleet').dispatch('click');
    assert.equal(root.innerHTML, before);
  });

  it('the search icon opens search and engine; closing it clears both, so a hidden filter never narrows the tree', () => {
    const { doc, root } = mount();
    doc.getElementById('v6SidebarSearchToggle').dispatch('click');
    assert.match(root.innerHTML, /id="v6SidebarSearchToggle"[^>]*aria-expanded="true" aria-pressed="true"[^>]*title="Hide search and engine filter"/);
    assert.doesNotMatch(root.innerHTML, /<div id="v6SidebarSearch"[^>]*hidden>/);
    assert.equal(doc.activeElement, doc.getElementById('v6SidebarSearchToggle'), 'focus stays on the toggle');
    const box = doc.getElementById('v6FilterSearch');
    box.value = 'medusa';
    box.dispatch('input');
    const engine = doc.getElementById('v6FilterEngine');
    engine.value = 'codex';
    engine.dispatch('change');
    assert.doesNotMatch(root.innerHTML, /TC-Lane Fleet/);
    doc.getElementById('v6SidebarSearchToggle').dispatch('click');
    assert.match(root.innerHTML, /<div id="v6SidebarSearch"[^>]*hidden>/);
    assert.match(root.innerHTML, /id="v6FilterSearch"[^>]*value=""/);
    assert.match(root.innerHTML, /<option value="" selected>All Engines|<option value="">All Engines<\/option><option value="claude">/);
    assert.doesNotMatch(root.innerHTML, /<option value="codex" selected>/);
    assert.match(root.innerHTML, /TC-Lane Fleet/, 'the tree is whole again');
  });

  it('a filter in force stays in sight: re-renders keep the panel open, and only closing (which clears) hides it', () => {
    const { doc, root, shell } = mount();
    doc.getElementById('v6SidebarSearchToggle').dispatch('click');
    const box = doc.getElementById('v6FilterSearch');
    box.value = 'tc';
    box.dispatch('input');
    shell.setTree(TWO_GROUP_TREE);
    shell.setProjects(projects);
    assert.doesNotMatch(root.innerHTML, /<div id="v6SidebarSearch"[^>]*hidden>/);
    assert.match(root.innerHTML, /id="v6FilterSearch"[^>]*value="tc"/);
  });

  it('the fleet picker escapes a hostile project name and id', () => {
    const { root } = mountShell({ tree: [{ id: '"><img src=x>', displayName: '<b>x</b>', fleets: [] }], storage: null });
    const picker = root.innerHTML.slice(root.innerHTML.indexOf('<select id="v6FilterFleet"'), root.innerHTML.indexOf('</select>', root.innerHTML.indexOf('<select id="v6FilterFleet"')));
    assert.match(picker, /<option value="&quot;&gt;&lt;img src=x&gt;">&lt;b&gt;x&lt;\/b&gt;<\/option>/);
    assert.doesNotMatch(picker, /<b>x|<img/);
  });

  it('the toolbar, picker and search panel are styled for it', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.v6-sidebar-filters\[hidden\] \{\s*display: none;\s*\}/, 'hidden must win over the panel\'s display rule');
    assert.match(css, /\.v6-sidebar-icon \{\s*min-width: 44px;/);
    assert.match(css, /\.v6-sidebar-icon\[aria-pressed="true"\] \{\s*border-color: #56d364;/);
    assert.match(css, /\.v6-filter-fleet \{\s*width: 100%;/);
    assert.doesNotMatch(css, /\.v6-filter-pill|\.v6-filter-multi/, 'the pills\' rules went with the pills');
  });
});

describe('higher-contrast outlines and surfaces in the chat window (#3068)', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  const body = (selector) => {
    const m = new RegExp(`(^|\\n)${selector.replace(/[.[\]"=]/g, '\\$&')} \\{([^}]*)\\}`).exec(css);
    return m ? m[2] : '';
  };

  it('defines the outline and surface on the shell, with a lighter outline for the light theme', () => {
    assert.match(body('.v6-shell-root'), /--v6-outline: #3d444d;\s*--v6-surface: var\(--card-bg, #0d0d0d\);/);
    assert.match(body('[data-theme="light"] .v6-shell-root'), /--v6-outline: #8c959f;/);
  });

  it('gives the chat header, events and under-the-hood drawer 1.5px outlines and a surface fill', () => {
    for (const sel of ['.v6-chat-header', '.v6-conversation-event', '.v6-chat-under-hood']) {
      assert.match(body(sel), /border: 1\.5px solid var\(--v6-outline, #3d444d\);/, sel);
      assert.match(body(sel), /background: var\(--v6-surface, #0d0d0d\);/, sel);
    }
    assert.match(body('.v6-shell-sidebar'), /border-right: 1\.5px solid var\(--v6-outline, #3d444d\);/);
  });

  it('gives the composer a 2px outline and a green focus ring (PRR-B R1 B2)', () => {
    assert.match(body('.v6-chat-input'), /border: 2px solid var\(--v6-outline, #3d444d\);/);
    assert.match(body('.v6-chat-input'), /background: var\(--v6-surface, #0d0d0d\);/);
    assert.match(css, /\.v6-chat-input:focus,\s*\.v6-chat-input:focus-visible \{\s*outline: none;\s*border-color: #56d364;\s*box-shadow: 0 0 0 2px rgba\(86, 211, 100, 0\.35\);\s*\}/);
  });

  it('gives user and assistant turns distinct left accent bars (PRR-B R1 B1)', () => {
    assert.match(body('.v6-conversation-event.is-assistant'), /border-left: 3px solid #56d364;/);
    assert.match(body('.v6-conversation-event.is-user'), /border-left: 3px solid #58a6ff;/);
    const G = loadV6Shell();
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 1,
      events: [{ seq: 1, role: 'user', content: 'hi' }, { seq: 2, role: 'assistant', content: 'hello' }], chat: { status: 'active', members: [] } });
    assert.match(html, /class="v6-conversation-event is-user"/, 'the class the user bar keys on is rendered');
    assert.match(html, /class="v6-conversation-event is-assistant"/);
  });
});

describe('composer tightening and two-way resize (#3106)', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  const G = loadV6Shell();

  it('removes an idle Waiting-on / activity slot from the flex-column gap instead of leaving it empty', () => {
    assert.match(css, /\.v6-chat-question:not\(\.is-asking\),\s*\.v6-waiting-on-panel:not\(\.has-items\),\s*\.v6-waiting-on-section:not\(\.has-items\) \{\s*display: none;\s*\}/);
    assert.match(css, /\.v6-chat-activity:not\(\.is-busy\) \{\s*display: none;\s*\}/);
  });

  it('pins the attach chip to the input wrapper\'s top-right corner, over the textarea rather than beside it', () => {
    assert.match(css, /\.v6-chat-input-wrap \{\s*position: relative;\s*flex: 1;\s*min-width: 0;\s*\}/);
    assert.match(css, /\.v6-chat-attach-btn \{\s*position: absolute;\s*top: 6px;\s*right: 6px;/);
  });

  it('#3152/#3156: the stream has a resize floor and no max-height cap anymore — it fills via flex, not a JS-computed max-height', () => {
    assert.match(css, /\.v6-chat-stream \{\s*flex: 1 1 0%;\s*min-height: 120px;\s*max-height: none;/);
  });

  it('#3152/#3156: the stream retired its OWN resize handle — flex-basis: 0% makes a native one inert, and the other two panes already reshare its space', () => {
    assert.doesNotMatch(css, /\.v6-chat-stream \{[^}]*resize: vertical;/);
    assert.equal(typeof G.tcV6CoupledStreamMaxHeight, 'undefined', 'retired along with the max-height it used to compute');
    assert.equal(typeof G.tcV6CoupledInputHeight, 'undefined', 'retired — the stream it used to react to is no longer draggable');
  });

  it('#3152: Under the Hood is drag-resizable too, with a floor and a generous (not the old fixed 320px) cap', () => {
    assert.match(css, /\.v6-chat-peek \{[\s\S]*?min-height: 120px;[\s\S]*?max-height: 70vh;[\s\S]*?resize: vertical;/);
  });

  it('#3151 (shipped) already bounds `.v6-shell-view`, `#v6ShellDetail` and `.v6-chat` to a full-height flex column — #3152 builds on it rather than duplicating it', () => {
    assert.match(css, /\.v6-shell-root--chat \.v6-shell-view,\s*#v6ShellDetail:not\(\[hidden\]\),\s*\.v6-chat \{\s*display: flex;\s*flex-direction: column;\s*flex: 1 1 0%;\s*min-height: 0;\s*\}/);
  });
});

describe('a remembered fleet that is gone does not trap the picker (#3068, cumulative review)', () => {
  it('shows "Fleet not found", and All Fleets then brings the whole tree back', () => {
    const storage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['gone-fleet']) });
    // #3191: routeless — mountShell's own default (#/projects/tc-lane) is a
    // project route the new multi-tab fleet-sync would otherwise reconcile
    // this test's own deliberate (if stale) selection against.
    const { doc, root } = mountShell({ tree: TWO_GROUP_TREE, storage, initialHash: '#/' });
    assert.match(root.innerHTML, /<option value="">All Fleets<\/option><option value="" disabled selected>Fleet not found<\/option>/);
    const el = doc.getElementById('v6FilterFleet');
    el.value = '';
    el.dispatch('change');
    assert.match(root.innerHTML, /TC-Lane Fleet/);
    assert.match(root.innerHTML, /Medusa Fleet/);
    assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), []);
  });

  it('before the project list loads it says so, and keeps the remembered choice', () => {
    const storage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa']) });
    // #3191: routeless, same reason as the test above.
    const { root, shell } = mountShell({ tree: [], storage, initialHash: '#/' });
    assert.match(root.innerHTML, /<option value="" disabled selected>Loading fleets…<\/option>/);
    shell.setTree(TWO_GROUP_TREE);
    assert.match(root.innerHTML, /<option value="medusa" selected>Medusa<\/option>/);
    assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), ['medusa'], 'the saved choice survived the load');
  });

  it('#3154: getSelectedFleetId names the one known fleet selected, null for none/several/gone', () => {
    // #3191: routeless throughout — same reason as the tests above.
    const none = mountShell({ tree: TWO_GROUP_TREE, storage: makeStorage(), initialHash: '#/' });
    assert.equal(none.shell.getSelectedFleetId(), null);
    const one = mountShell({ tree: TWO_GROUP_TREE, storage: makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa']) }), initialHash: '#/' });
    assert.equal(one.shell.getSelectedFleetId(), 'medusa');
    const gone = mountShell({ tree: TWO_GROUP_TREE, storage: makeStorage({ tc_v6_selected_groups: JSON.stringify(['gone-fleet']) }), initialHash: '#/' });
    assert.equal(gone.shell.getSelectedFleetId(), null);
  });

  it('#3154: picking a fleet in the picker navigates the main view straight to it', () => {
    const { doc, win } = mountShell({ tree: TWO_GROUP_TREE, storage: makeStorage(), initialHash: '#/' });
    const el = doc.getElementById('v6FilterFleet');
    el.value = 'medusa';
    el.dispatch('change');
    assert.equal(win.location.hash, '#/projects/medusa');
  });

  it('#3154: picking "All Fleets" navigates to the generic Overview instead of leaving the view stuck', () => {
    const { doc, win } = mountShell({ tree: TWO_GROUP_TREE, storage: makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa']) }), initialHash: '#/projects/medusa' });
    const el = doc.getElementById('v6FilterFleet');
    el.value = '';
    el.dispatch('change');
    assert.equal(win.location.hash, '#/overview');
  });

  it('"Several fleets" counts only fleets still there, and one survivor is simply selected', () => {
    // #3191: routeless — same reason as the tests above (the 'several' case
    // already includes 'tc-lane', mountShell's own default route, so it
    // never actually collided, but parking it here too keeps both cases
    // testing the same thing regardless of what that default happens to be).
    const several = mountShell({ tree: TWO_GROUP_TREE, storage: makeStorage({ tc_v6_selected_groups: JSON.stringify(['tc-lane', 'medusa', 'gone']) }), initialHash: '#/' });
    assert.match(several.root.innerHTML, /disabled selected>Several fleets \(2\)</);
    const single = mountShell({ tree: TWO_GROUP_TREE, storage: makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa', 'gone']) }), initialHash: '#/' });
    assert.match(single.root.innerHTML, /<option value="medusa" selected>Medusa<\/option>/);
    assert.doesNotMatch(single.root.innerHTML, /disabled selected/);
  });
});

describe('the Overview screen\'s own row actions (#3154)', () => {
  const OVERVIEW_TREE = [
    { id: 'tc-lane', displayName: 'TC-Lane', fleets: [{ id: 'tc-lane', displayName: 'TC-Lane Fleet',
      members: [{ seatId: '11', role: 'TC-Lane-A' }, { seatId: '12', role: 'TC-Lane-PM' }] }] }
  ];
  const OVERVIEW_PROJECTS = [
    { id: 11, name: 'TC-Lane-A', session: { active: false }, engine: { id: 'claude' } },
    { id: 12, name: 'TC-Lane-PM', session: { active: true }, engine: { id: 'codex' } }
  ];
  function mountOverview(callbacks) {
    return mountShell(Object.assign(
      { detail: { kind: 'overview', view: { tree: OVERVIEW_TREE, projects: OVERVIEW_PROJECTS } } },
      callbacks || {}
    ));
  }

  it('renders a card per fleet and shows each member Online/Offline', () => {
    const { root } = mountOverview();
    assert.match(root.innerHTML, /Fleet &amp; Workspace Overview/);
    assert.match(root.innerHTML, /v6-overview-member is-offline">\s*<a id="v6OverviewMemberLink-11"[^>]*>TC-Lane-A<\/a>\s*<span class="v6-overview-member-status">Offline<\/span>/);
    assert.match(root.innerHTML, /v6-overview-member is-live">\s*<a id="v6OverviewMemberLink-12"[^>]*>TC-Lane-PM<\/a>\s*<span class="v6-overview-member-status">Online<\/span>/);
  });

  it('shows "▶ Start" only for the offline member, never the online one', () => {
    const { doc } = mountOverview();
    assert.ok(doc.getElementById('v6OverviewStart-11'));
    assert.equal(doc.getElementById('v6OverviewStart-12'), null);
  });

  it('Start calls onStartSession with the project\'s own name', () => {
    const started = [];
    const { doc } = mountOverview({ onStartSession: (name) => started.push(name) });
    doc.getElementById('v6OverviewStart-11').dispatch('click');
    assert.deepEqual(started, ['TC-Lane-A']);
  });

  it('Edit Session calls onOpenProjectSettings with the project\'s own name', () => {
    const opened = [];
    const { doc } = mountOverview({ onOpenProjectSettings: (name) => opened.push(name) });
    doc.getElementById('v6OverviewSettings-12').dispatch('click');
    assert.deepEqual(opened, ['TC-Lane-PM']);
  });

  it('the engine picker defaults to each project\'s own engine and calls onChangeEngine with its name and the new value', () => {
    const changed = [];
    const { doc, root } = mountOverview({ onChangeEngine: (name, engine) => changed.push([name, engine]) });
    assert.match(root.innerHTML, /id="v6OverviewEngine-11"[^>]*>(?:(?!<\/select>)[\s\S])*<option value="claude" selected>/);
    assert.match(root.innerHTML, /id="v6OverviewEngine-12"[^>]*>(?:(?!<\/select>)[\s\S])*<option value="codex" selected>/);
    const select = doc.getElementById('v6OverviewEngine-11');
    select.value = 'codex';
    select.dispatch('change');
    assert.deepEqual(changed, [['TC-Lane-A', 'codex']]);
  });

  it('clicking a route link reports it through onTreeLinkClick, the same as the sidebar', () => {
    const clicked = [];
    const { doc } = mountOverview({ onTreeLinkClick: (hash) => clicked.push(hash) });
    doc.getElementById('v6OverviewFleetLink-tc-lane').dispatch('click');
    doc.getElementById('v6OverviewOpenChat-12').dispatch('click');
    assert.deepEqual(clicked, ['#/projects/tc-lane', '#/resources/12/conversation']);
  });

  it('an empty workspace shows a friendly empty state instead of nothing', () => {
    const { root } = mountShell({ detail: { kind: 'overview', view: { tree: [], projects: [] } } });
    assert.match(root.innerHTML, /No projects yet/);
  });

  it('Car V659-W2-D (#3215): the card header shows ▶ Start Offline (N) when one of two members is running', () => {
    const { root } = mountOverview();
    assert.match(root.innerHTML, /id="v6OverviewStartFleet-tc-lane"[^>]*>▶ Start Offline \(1\)<\/button>/);
  });

  it('Car V659-W2-D (#3215): shows ▶ Start Fleet (N) when every member is offline, and nothing when none are', () => {
    const { root: allOfflineRoot } = mountShell({ detail: { kind: 'overview', view: {
      tree: OVERVIEW_TREE,
      projects: [{ id: 11, name: 'TC-Lane-A', session: { active: false } }, { id: 12, name: 'TC-Lane-PM', session: { active: false } }]
    } } });
    assert.match(allOfflineRoot.innerHTML, /id="v6OverviewStartFleet-tc-lane"[^>]*>▶ Start Fleet \(2\)<\/button>/);
    const { root: allLiveRoot } = mountShell({ detail: { kind: 'overview', view: {
      tree: OVERVIEW_TREE,
      projects: [{ id: 11, name: 'TC-Lane-A', session: { active: true } }, { id: 12, name: 'TC-Lane-PM', session: { active: true } }]
    } } });
    assert.doesNotMatch(allLiveRoot.innerHTML, /v6-tree-start-fleet-btn/);
  });

  it('Car V659-W2-D (#3215): Start Fleet/Start Offline calls onStartFleet with only the offline members\' real names', () => {
    const startFleetCalls = [];
    const { doc } = mountOverview({ onStartFleet: (names) => startFleetCalls.push(names) });
    doc.getElementById('v6OverviewStartFleet-tc-lane').dispatch('click');
    assert.deepEqual(startFleetCalls, [['TC-Lane-A']], 'TC-Lane-PM (already live) is never included');
  });
});

describe('the chat\'s rename control (#3071)', () => {
  const G = loadV6Shell();
  const view = (status, name, extra) => ({ project: { id: 12, name: name || 'TC-Lane-A' }, sessionId: status === 'offline' ? null : 1, events: [],
    chat: Object.assign({ mode: 'direct', status, members: [] }, extra || {}) });

  it('offers a pencil to rename a project with no live session', () => {
    const html = G.tcV6ConversationViewMarkup(view('offline'));
    assert.match(html, /<button type="button" id="v6ChatRename" class="btn btn-secondary btn-small v6-chat-icon-btn"\s+title="Rename TC-Lane-A" aria-label="Rename TC-Lane-A"><span aria-hidden="true">✎<\/span><\/button>/);
  });

  it('disables it, and says why, while the project has a session (the server refuses and a rename moves its directory)', () => {
    for (const status of ['active', 'idle']) {
      const html = G.tcV6ConversationViewMarkup(view(status));
      assert.match(html, /id="v6ChatRename"[^>]*title="Stop TC-Lane-A&#39;s session to rename it" aria-label="Stop TC-Lane-A&#39;s session to rename it" disabled>/, status);
    }
  });

  it('the open form carries the current name, escaped, and never opens over a live session', () => {
    const hostile = 'x"><img src=x onerror=alert(1)>';
    const open = G.tcV6ConversationViewMarkup(view('offline', hostile, { rename: { open: true } }));
    assert.match(open, /<form id="v6ChatRenameForm"[^>]*aria-label="Rename x&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;">/);
    assert.match(open, /<input id="v6ChatRenameInput"[^>]*value="x&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;"/);
    assert.doesNotMatch(open, /<img/);
    assert.doesNotMatch(G.tcV6ConversationViewMarkup(view('active', 'P', { rename: { open: true } })), /v6ChatRenameForm/);
  });
});

describe('renaming through the mounted shell (#3071)', () => {
  const chatView = { project: { id: 12, name: 'TC-Lane-A' }, sessionId: null, events: [], chat: { mode: 'direct', status: 'offline', members: [] } };

  it('the pencil opens the form with focus in it; Cancel and Escape close it and return focus to the pencil', () => {
    const { doc, root } = mountShell({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView } });
    // The mini DOM's dispatch carries no key, so capture the input's keydown
    // handler as it is wired and call it with a real-shaped event.
    const keydowns = new Map();
    const register = doc._register.bind(doc);
    doc._register = (el) => {
      const add = el.addEventListener.bind(el);
      el.addEventListener = (type, fn) => { if (type === 'keydown') keydowns.set(el.id, fn); return add(type, fn); };
      return register(el);
    };
    doc.getElementById('v6ChatRename').dispatch('click');
    assert.match(root.innerHTML, /id="v6ChatRenameForm"/);
    assert.equal(doc.activeElement, doc.getElementById('v6ChatRenameInput'));
    doc.getElementById('v6ChatRenameCancel').dispatch('click');
    assert.doesNotMatch(root.innerHTML, /id="v6ChatRenameForm"/);
    assert.equal(doc.activeElement, doc.getElementById('v6ChatRename'));
    doc.getElementById('v6ChatRename').dispatch('click');
    keydowns.get('v6ChatRenameInput')({ key: 'Enter' });
    assert.match(root.innerHTML, /id="v6ChatRenameForm"/, 'another key leaves the form open');
    keydowns.get('v6ChatRenameInput')({ key: 'Escape' });
    assert.doesNotMatch(root.innerHTML, /id="v6ChatRenameForm"/);
  });

  // Restated after the cumulative Critic (R1 blocking): the form closes only once the rename is done.
  it('Save hands the old and the trimmed new name to the page; the form stays open until the page reports it done', () => {
    const calls = [];
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView },
      onRenameProject: (from, to, opts) => calls.push([from, to, opts]) });
    doc.getElementById('v6ChatRename').dispatch('click');
    doc.getElementById('v6ChatRenameInput').value = '  TC-Lane-Alpha  ';
    doc.getElementById('v6ChatRenameForm').dispatch('submit');
    assert.deepEqual(calls, [['TC-Lane-A', 'TC-Lane-Alpha', undefined]]);
    assert.match(root.innerHTML, /id="v6ChatRenameForm"/, 'still open while the rename is in flight');
    shell.renameResult({ ok: true });
    assert.doesNotMatch(root.innerHTML, /id="v6ChatRenameForm"/);
  });

  it('a refusal keeps the form open with the name the operator typed (cumulative review R1)', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView },
      onRenameProject: () => {} });
    doc.getElementById('v6ChatRename').dispatch('click');
    doc.getElementById('v6ChatRenameInput').value = 'Taken-Name';
    doc.getElementById('v6ChatRenameForm').dispatch('submit');
    shell.renameResult({ ok: false });
    assert.match(root.innerHTML, /<input id="v6ChatRenameInput"[^>]*value="Taken-Name"/);
  });

  it('an orphan-risk refusal shows the server\'s warning and a Rename anyway that resends with confirmOrphanRisk', () => {
    const calls = [];
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView },
      onRenameProject: (from, to, opts) => calls.push([from, to, opts]) });
    doc.getElementById('v6ChatRename').dispatch('click');
    doc.getElementById('v6ChatRenameInput').value = 'New';
    doc.getElementById('v6ChatRenameForm').dispatch('submit');
    shell.renameResult({ ok: false, warning: 'WARNING: renaming "/a" to "/b" will orphan claude engine state <keyed>' });
    assert.match(root.innerHTML, /<p id="v6ChatRenameWarning" class="v6-chat-rename-warning" role="alert">WARNING: renaming &quot;\/a&quot; to &quot;\/b&quot; will orphan claude engine state &lt;keyed&gt;<\/p>/);
    doc.getElementById('v6ChatRenameConfirm').dispatch('click');
    assert.deepEqual(plain(calls[1]), ['TC-Lane-A', 'New', { confirmOrphanRisk: true }]);
  });
});

describe('Under the Hood: Full Screen and Interactive CLI Mode (#3135)', () => {
  const liveChatView = { project: { id: 12, name: 'TC-Lane-A' }, sessionId: 1, events: [],
    chat: { mode: 'direct', status: 'active', members: [] } };

  /**
   * A mounted shell whose every element's 'keydown' listener is captured
   * by id as it is wired, since the mini-dom's `dispatch` carries no key —
   * the same trick the chat-header rename tests above use.
   */
  function mountLiveHood(opts) {
    const m = mountShell(Object.assign({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: liveChatView } }, opts || {}));
    const keydowns = new Map();
    const register = m.doc._register.bind(m.doc);
    m.doc._register = (el) => {
      const add = el.addEventListener.bind(el);
      el.addEventListener = (type, fn) => { if (type === 'keydown') keydowns.set(el.id, fn); return add(type, fn); };
      return register(el);
    };
    // The mount above already rendered once, with the UNpatched _register;
    // force a fresh render now so every element's listeners are captured.
    m.shell.setDetail({ kind: 'conversation', view: liveChatView });
    return Object.assign(m, { keydowns });
  }

  it('the Full Screen button toggles the dark overlay, never the <details> open state, and Escape closes it', () => {
    const { doc, root, keydowns } = mountLiveHood();
    assert.doesNotMatch(root.innerHTML, /id="v6ChatUnderHood" class="v6-chat-under-hood is-traffic-hidden" style="position:fixed/);
    doc.getElementById('v6ChatHoodFullScreen').dispatch('click');
    // #3328: closed (chat.hoodOpen stays false here — this click never
    // touches it) now also carries `hidden`, between the class and the
    // Full Screen inline style.
    assert.match(root.innerHTML, /id="v6ChatUnderHood" class="v6-chat-under-hood is-traffic-hidden" hidden style="position:fixed[^"]*"/);
    assert.doesNotMatch(root.innerHTML, /<details id="v6ChatUnderHood"[^>]* open/, 'the click never also opened/closed the drawer');
    assert.match(root.innerHTML, /id="v6ChatHoodFullScreen"[^>]*title="Exit Full Screen"/);
    keydowns.get('v6ChatUnderHood')({ key: 'Escape' });
    assert.doesNotMatch(root.innerHTML, /style="position:fixed/);
  });

  it('a click, or a double-click on the pane, activates Interactive Mode — the LIVE bar, its Exit, the terminal slot (#3699)', () => {
    const { doc, root } = mountLiveHood();
    assert.doesNotMatch(root.innerHTML, /v6ChatHoodLiveIndicator/);
    doc.getElementById('v6ChatHoodInteractive').dispatch('click');
    assert.match(root.innerHTML, /id="v6ChatHoodLiveIndicator"[^>]*>LIVE CLI — typing goes straight to TC-Lane-A's terminal/);
    assert.match(root.innerHTML, /id="v6ChatHoodExit"[^>]*>✕ Exit Interactive CLI</);
    assert.match(root.innerHTML, /<div id="v6ChatHoodTerminalSlot" class="v6-chat-hood-terminal"><\/div>/);
    assert.match(root.innerHTML, /<pre id="v6ChatPeek" class="v6-chat-peek" tabindex="0" hidden>/, 'the blind raw pane steps aside');
    doc.getElementById('v6ChatHoodInteractive').dispatch('click');
    assert.doesNotMatch(root.innerHTML, /v6ChatHoodLiveIndicator|v6ChatHoodTerminalSlot/);
    assert.match(root.innerHTML, /<pre id="v6ChatPeek" class="v6-chat-peek" tabindex="0">/);
    doc.getElementById('v6ChatPeek').dispatch('dblclick');
    assert.match(root.innerHTML, /v6ChatHoodTerminalSlot/);
  });

  it('mounts a real ttyd terminal for the session into the slot, wired through the shared terminal pipeline (#3699/#3729)', () => {
    const { doc, G } = mountLiveHood();
    const wired = [];
    G.tcWireTerminalFrame = (w, frame, getTheme) => { wired.push({ frame, theme: getTheme() }); return true; };
    doc.getElementById('v6ChatHoodInteractive').dispatch('click');
    const slot = doc.getElementById('v6ChatHoodTerminalSlot');
    const frame = slot.childNodes.find((n) => n.tagName === 'IFRAME' || n.id === 'v6ChatHoodTerminal');
    assert.ok(frame, 'an iframe in the slot');
    assert.equal(frame.src, '/terminal/?arg=TC-Lane-A');
    assert.equal(frame.title, 'Live terminal for TC-Lane-A');
    assert.equal(wired.length, 1);
    assert.equal(wired[0].frame, frame, 'wired BEFORE its src loads, through tcWireTerminalFrame (theme, copy, leave-alert guard)');
    assert.equal(wired[0].theme, 'dark');
    assert.equal(doc.activeElement, frame, 'focus goes straight into the terminal');
  });

  it('a full redraw carries the SAME live terminal into the fresh slot — never a reload or a second one', () => {
    const { doc, shell, G } = mountLiveHood();
    let wiredCount = 0;
    G.tcWireTerminalFrame = () => { wiredCount += 1; return true; };
    doc.getElementById('v6ChatHoodInteractive').dispatch('click');
    const frame = doc.getElementById('v6ChatHoodTerminalSlot').childNodes[0];
    shell.setDetail({ kind: 'conversation', view: liveChatView }); // a full render()
    const freshSlot = doc.getElementById('v6ChatHoodTerminalSlot');
    assert.equal(frame.parentNode, freshSlot, 'moved into the new slot');
    assert.equal(frame.src, '/terminal/?arg=TC-Lane-A', 'never re-navigated');
    assert.equal(wiredCount, 1, 'never rebuilt');
  });

  it('the 4s poll repaints only the raw pane: the LIVE bar and the terminal are untouched', () => {
    const { doc, root, shell } = mountLiveHood();
    doc.getElementById('v6ChatHoodInteractive').dispatch('click');
    const frame = doc.getElementById('v6ChatHoodTerminalSlot').childNodes[0];
    const slot = doc.getElementById('v6ChatHoodTerminalSlot');
    shell.setLive({ peek: { lines: ['new output'] }, live: null });
    assert.match(doc.getElementById('v6ChatPeek').innerHTML, /new output/);
    assert.doesNotMatch(doc.getElementById('v6ChatPeek').innerHTML, /v6ChatHoodLiveIndicator/, 'the indicator lives in the bar, not the pane');
    assert.match(root.innerHTML, /v6ChatHoodLiveIndicator/);
    assert.equal(frame.parentNode, slot);
  });

  it('✕ Exit Interactive CLI unmounts the terminal, closes its socket, and returns to the raw pane', () => {
    const { doc, root } = mountLiveHood();
    doc.getElementById('v6ChatHoodInteractive').dispatch('click');
    const slot = doc.getElementById('v6ChatHoodTerminalSlot');
    const frame = slot.childNodes[0];
    doc.getElementById('v6ChatHoodExit').dispatch('click');
    assert.equal(frame.src, 'about:blank', 'navigated away first, so ttyd\'s websocket closes cleanly');
    assert.equal(frame.parentNode, null, 'removed from the page');
    assert.doesNotMatch(root.innerHTML, /v6ChatHoodTerminalSlot|v6ChatHoodLiveIndicator/);
    assert.match(root.innerHTML, /<pre id="v6ChatPeek" class="v6-chat-peek" tabindex="0">/);
  });

  it('a conversation that moves to another session remounts the terminal on that session', () => {
    const { doc, shell } = mountLiveHood();
    doc.getElementById('v6ChatHoodInteractive').dispatch('click');
    const first = doc.getElementById('v6ChatHoodTerminalSlot').childNodes[0];
    shell.setDetail({ kind: 'conversation', view: Object.assign({}, liveChatView, { project: { id: 13, name: 'TC-Lane-B' } }) });
    const second = doc.getElementById('v6ChatHoodTerminalSlot').childNodes.find((n) => n !== first);
    assert.equal(first.src, 'about:blank');
    assert.ok(second, 'a fresh terminal');
    assert.equal(second.src, '/terminal/?arg=TC-Lane-B');
  });

  it('shell teardown disposes a live terminal, even one parked on <body> mid-redraw, so neither it nor its socket outlives the shell', () => {
    const { doc, shell } = mountLiveHood();
    doc.getElementById('v6ChatHoodInteractive').dispatch('click');
    const frame = doc.getElementById('v6ChatHoodTerminalSlot').childNodes[0];
    doc.body.appendChild(frame); // as parkHoodTerminal leaves it mid-render
    frame.parentNode = doc.body;
    shell.destroy();
    assert.equal(frame.src, 'about:blank', 'socket closed');
    assert.equal(frame.parentNode, null, 'removed from the page');
  });

  it('the page itself sends no keystrokes: no blind key buffer, no raw-key POST, no chat send (#3699 root causes 1 and 3)', () => {
    const sent = [];
    const fetchCalls = [];
    const { doc, keydowns } = mountLiveHood({ onSendChat: (t) => sent.push(t), fetch: (u, i) => { fetchCalls.push([u, i]); return Promise.resolve({ ok: true }); } });
    doc.getElementById('v6ChatHoodInteractive').dispatch('click');
    assert.equal(keydowns.has('v6ChatPeek'), false, 'the raw pane listens for no keys');
    assert.deepEqual(sent, []);
    assert.deepEqual(fetchCalls, []);
  });

  it('a poll keeps the stream pinned via the live streamPinned state, not a one-shot isAtBottom read (PRR-B R1 blocking 2b)', () => {
    const { doc, shell } = mountLiveHood();
    const stream = doc.getElementById('v6ChatStream');
    stream.scrollHeight = 900; stream.clientHeight = 300; stream.scrollTop = 900;
    // Simulate async content (an unfurl, a thumbnail) growing the stream
    // earlier in the SAME poll, before this read — scrollTop now reads far
    // from the bottom, exactly what the OLD one-shot isAtBottom(stream)
    // check would have read as "scrolled away" and left alone.
    stream.scrollTop = 0;
    shell.setLive({ peek: null, live: { turns: [{ role: 'assistant', text: 'new line' }] } });
    assert.equal(doc.getElementById('v6ChatStream').scrollTop, 900, 'streamPinned (never touched by the scroll above) re-pinned it regardless');
  });
});

describe('sidebar inline rename for Fleets, Fleet Members and Solo Work (#3136)', () => {
  it('shows a ✎ rename button on every Fleet and member row, and gives their forms the row\'s own current name', () => {
    const { doc, root } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    assert.match(root.innerHTML, /id="v6TreeRename-p0"/, 'the TC-Lane fleet header');
    assert.match(root.innerHTML, /id="v6TreeRename-m0-0-0"/, 'TC-Lane-A');
    assert.match(root.innerHTML, /id="v6TreeRename-m0-0-1"/, 'TC-Lane-PM');
    doc.getElementById('v6TreeRename-p0').dispatch('click');
    assert.match(root.innerHTML, /<input id="v6TreeRenameInput-p0"[^>]*value="TC-Lane"/);
    doc.getElementById('v6TreeRenameCancel-p0').dispatch('click');
    doc.getElementById('v6TreeRename-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /<input id="v6TreeRenameInput-m0-0-0"[^>]*value="TC-Lane-A"/);
  });

  it('never shows a rename button for the catch-all "Workspace Projects" group, only for its Solo Work members', () => {
    const tree = [{ id: 'workspace', displayName: 'Workspace Projects', fleets: [{ id: 'workspace', displayName: 'Workspace Projects',
      members: [{ seatId: '31', role: 'Solo-One' }] }] }];
    const { doc, root } = mountShell({ tree, storage: null });
    assert.doesNotMatch(root.innerHTML, /id="v6TreeRename-p0"/);
    assert.match(root.innerHTML, /id="v6TreeRename-m0-0-0"/, 'the Solo Work member itself is still renamable');
    doc.getElementById('v6TreeLink-p0').dispatch('dblclick');
    assert.doesNotMatch(root.innerHTML, /id="v6TreeRenameForm-p0"/, 'double-clicking the group label does nothing');
  });

  it('double-clicking a member\'s label opens the same form as its ✎ button, and Escape/Cancel close it', () => {
    const { doc, root } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    const keydowns = new Map();
    const register = doc._register.bind(doc);
    doc._register = (el) => {
      const add = el.addEventListener.bind(el);
      el.addEventListener = (type, fn) => { if (type === 'keydown') keydowns.set(el.id, fn); return add(type, fn); };
      return register(el);
    };
    doc.getElementById('v6TreeLink-m0-0-0').dispatch('dblclick');
    assert.match(root.innerHTML, /id="v6TreeRenameForm-m0-0-0"/);
    keydowns.get('v6TreeRenameInput-m0-0-0')({ key: 'Escape' });
    assert.doesNotMatch(root.innerHTML, /id="v6TreeRenameForm-m0-0-0"/);
    doc.getElementById('v6TreeRename-m0-0-0').dispatch('click');
    doc.getElementById('v6TreeRenameCancel-m0-0-0').dispatch('click');
    assert.doesNotMatch(root.innerHTML, /id="v6TreeRenameForm-m0-0-0"/);
  });

  it('renames a Fleet Member (or Solo Work row, the same mechanism) through the single-project route (#3136)', () => {
    const calls = [];
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null,
      onRenameProject: (from, to, opts) => calls.push([from, to, opts]) });
    doc.getElementById('v6TreeRename-m0-0-0').dispatch('click');
    doc.getElementById('v6TreeRenameInput-m0-0-0').value = '  TC-Lane-Alpha  ';
    doc.getElementById('v6TreeRenameForm-m0-0-0').dispatch('submit');
    assert.deepEqual(calls, [['TC-Lane-A', 'TC-Lane-Alpha', undefined]]);
    assert.match(root.innerHTML, /id="v6TreeRenameForm-m0-0-0"/, 'still open while the rename is in flight');
    shell.renameResult({ ok: true });
    assert.doesNotMatch(root.innerHTML, /id="v6TreeRenameForm-m0-0-0"/);
  });

  it('an orphan-risk refusal on a member shows the warning and a Rename anyway that resends with confirmOrphanRisk', () => {
    const calls = [];
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null,
      onRenameProject: (from, to, opts) => calls.push([from, to, opts]) });
    doc.getElementById('v6TreeRename-m0-0-0').dispatch('click');
    doc.getElementById('v6TreeRenameInput-m0-0-0').value = 'New';
    doc.getElementById('v6TreeRenameForm-m0-0-0').dispatch('submit');
    shell.renameResult({ ok: false, warning: 'engine state would be orphaned' });
    assert.match(root.innerHTML, /<p id="v6TreeRenameWarning-m0-0-0"[^>]*>engine state would be orphaned<\/p>/);
    doc.getElementById('v6TreeRenameConfirm-m0-0-0').dispatch('click');
    assert.deepEqual(plain(calls[1]), ['TC-Lane-A', 'New', { confirmOrphanRisk: true }]);
  });

  it('renames every Fleet member with the new shared prefix, one HTTP rename at a time (#3136)', async () => {
    const calls = [];
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null,
      onRenameProject: (from, to, opts) => calls.push([from, to, opts]) });
    doc.getElementById('v6TreeRename-p0').dispatch('click');
    doc.getElementById('v6TreeRenameInput-p0').value = 'TC-Lane-Beta';
    doc.getElementById('v6TreeRenameForm-p0').dispatch('submit');
    assert.deepEqual(calls, [['TC-Lane-A', 'TC-Lane-Beta-A', undefined]], 'the SECOND member must not be touched until the first settles');
    shell.renameResult({ ok: true });
    await Promise.resolve();
    assert.deepEqual(calls, [['TC-Lane-A', 'TC-Lane-Beta-A', undefined], ['TC-Lane-PM', 'TC-Lane-Beta-PM', undefined]]);
    shell.renameResult({ ok: true });
    await Promise.resolve();
    assert.doesNotMatch(root.innerHTML, /id="v6TreeRenameForm-p0"/, 'the form closed once every member was renamed');
  });

  it('stops at the first Fleet member it cannot rename, naming it, and never attempts the rest (#3136)', async () => {
    const calls = [];
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null,
      onRenameProject: (from, to, opts) => calls.push([from, to, opts]) });
    doc.getElementById('v6TreeRename-p0').dispatch('click');
    doc.getElementById('v6TreeRenameInput-p0').value = 'TC-Lane-Beta';
    doc.getElementById('v6TreeRenameForm-p0').dispatch('submit');
    shell.renameResult({ ok: false, warning: 'engine state would be orphaned' });
    await Promise.resolve();
    assert.deepEqual(calls, [['TC-Lane-A', 'TC-Lane-Beta-A', undefined]], 'TC-Lane-PM is never attempted');
    assert.match(root.innerHTML, /Renamed 0 of 2\. TC-Lane-A was not: engine state would be orphaned — rename it from its own row\./);
  });
});

describe('Car V659-W2-D: sidebar member row actions (#3205)', () => {
  it('every member row exposes Rename, Edit Session Properties and Start inside .v6-tree-member-actions when offline', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([{ id: 11, name: 'TC-Lane-A', session: null }, { id: 12, name: 'TC-Lane-PM', session: null }, { id: 21, name: 'Medusa-PM', session: null }]);
    const actions = /<div class="v6-tree-member-actions">[\s\S]*?<\/div>/.exec(root.innerHTML);
    assert.ok(actions, root.innerHTML);
    assert.match(actions[0], /id="v6TreeRename-m0-0-0"/);
    assert.match(actions[0], /id="v6TreeEditProps-m0-0-0"/);
    assert.match(actions[0], /id="v6TreeMemberStart-m0-0-0"/);
    assert.match(root.innerHTML, /<span class="v6-status-pill--offline" title="No live session">offline<\/span>/);
  });

  it('a running member\'s row has no Start action (never restarts a live session) but keeps Rename and Edit Session Properties', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([{ id: 11, name: 'TC-Lane-A', session: { active: true } }, { id: 12, name: 'TC-Lane-PM', session: null }, { id: 21, name: 'Medusa-PM', session: null }]);
    assert.match(root.innerHTML, /id="v6TreeRename-m0-0-0"/);
    assert.match(root.innerHTML, /id="v6TreeEditProps-m0-0-0"/);
    assert.doesNotMatch(root.innerHTML, /id="v6TreeMemberStart-m0-0-0"/);
    const row = /<li class="v6-shell-member"><a class="v6-shell-member-link is-live"[\s\S]*?<\/li>/.exec(root.innerHTML);
    assert.ok(row, root.innerHTML);
    assert.doesNotMatch(row[0], /v6-status-pill--/, 'live has its own existing indicators, no new pill');
  });

  it('a failed launch shows the failed status pill with its own message, and Start (Retry) stays available', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([
      { id: 11, name: 'TC-Lane-A', session: null, launchStatus: { status: 'failed', message: 'Not started: the server refused it' } },
      { id: 12, name: 'TC-Lane-PM', session: null }, { id: 21, name: 'Medusa-PM', session: null }
    ]);
    assert.match(root.innerHTML, /<span class="v6-status-pill--failed" title="Not started: the server refused it">failed<\/span>/);
    assert.match(root.innerHTML, /id="v6TreeMemberStart-m0-0-0"/);
  });

  it('a starting member has no Start action at all (already in progress), same as live/attention/wrapping (#3205 R2)', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([
      { id: 11, name: 'TC-Lane-A', session: null, launchStatus: { status: 'starting' } },
      { id: 12, name: 'TC-Lane-PM', session: null }, { id: 21, name: 'Medusa-PM', session: null }
    ]);
    assert.doesNotMatch(root.innerHTML, /id="v6TreeMemberStart-m0-0-0"/);
  });

  it('a member in attention or wrapping (a live session, not just offline) also has no Start action (#3205 R2 BLOCKING 2)', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([
      { id: 11, name: 'TC-Lane-A', session: { active: true, launchBlocker: 'needs an approval' } },
      { id: 12, name: 'TC-Lane-PM', session: { active: true, wrapping: { stale: true, step: 'summarizing' } } },
      { id: 21, name: 'Medusa-PM', session: null }
    ]);
    assert.doesNotMatch(root.innerHTML, /id="v6TreeMemberStart-m0-0-0"/, 'attention');
    assert.doesNotMatch(root.innerHTML, /id="v6TreeMemberStart-m0-0-1"/, 'wrapping');
  });

  it('an OFFLINE member whose last session crashed or left work (attention, but no live session) keeps its per-row Start and is included in bulk Start Fleet (#3205/#3215 R3)', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([
      { id: 11, name: 'TC-Lane-A', session: null, sessionHealth: { status: 'crashed' } },
      { id: 12, name: 'TC-Lane-PM', session: { active: false }, sessionHealth: { state: 'left-work' } },
      { id: 21, name: 'Medusa-PM', session: { active: true } }
    ]);
    assert.match(root.innerHTML, /is-attention/, 'really reads as attention, not plainly offline');
    assert.match(root.innerHTML, /id="v6TreeMemberStart-m0-0-0"/, 'crashed, per-row Start');
    assert.match(root.innerHTML, /id="v6TreeMemberStart-m0-0-1"/, 'left-work, per-row Start');
    assert.match(root.innerHTML, /id="v6TreeStartFleet-f0-0"[^>]*>▶ Start Fleet \(2\)<\/button>/, 'both crashed/left-work members count as the fleet\'s offline total');
  });

  it('an ACTIVE member presenting as attention, wrapping, or starting is excluded from bulk Start Fleet, even though its state alone would read the same as the crashed/left-work case (#3205/#3215 R3)', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([
      { id: 11, name: 'TC-Lane-A', session: { active: true, launchBlocker: 'needs an approval' } },
      { id: 12, name: 'TC-Lane-PM', session: { active: true, wrapping: { stale: true, step: 'summarizing' } } },
      { id: 21, name: 'Medusa-PM', session: null }
    ]);
    // Only Medusa-PM (a real offline member, its own fleet) is startable;
    // TC-Lane-A/PM's fleet has nothing eligible, so it shows no button at all.
    assert.doesNotMatch(root.innerHTML, /id="v6TreeStartFleet-f0-0"/, 'TC-Lane fleet: both members active, nothing to start');
    assert.match(root.innerHTML, /id="v6TreeStartFleet-f1-0"[^>]*>▶ Start Fleet \(1\)<\/button>/, 'Medusa fleet unaffected');
  });

  it('a member mid-launch (this UI\'s own optimistic "starting" state) is excluded from Start even when its underlying session.active still reads false', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([
      { id: 11, name: 'TC-Lane-A', session: null, launchStatus: { status: 'starting' } },
      { id: 12, name: 'TC-Lane-PM', session: null }, { id: 21, name: 'Medusa-PM', session: null }
    ]);
    assert.doesNotMatch(root.innerHTML, /id="v6TreeMemberStart-m0-0-0"/);
    assert.match(root.innerHTML, /id="v6TreeStartFleet-f0-0"[^>]*>▶ Start Offline \(1\)<\/button>/, 'only TC-Lane-PM counts as offline — TC-Lane-A is mid-launch');
  });

  it('Edit Session Properties and Start call the same real onOpenProjectSettings/onStartSession callbacks the Overview screen uses', () => {
    const settingsCalls = [];
    const startCalls = [];
    const { doc, shell } = mountShell({
      tree: TWO_GROUP_TREE, storage: null,
      onOpenProjectSettings: (name) => settingsCalls.push(name),
      onStartSession: (name) => startCalls.push(name)
    });
    shell.setProjects([{ id: 11, name: 'TC-Lane-A', session: null }, { id: 12, name: 'TC-Lane-PM', session: null }, { id: 21, name: 'Medusa-PM', session: null }]);
    doc.getElementById('v6TreeEditProps-m0-0-0').dispatch('click');
    doc.getElementById('v6TreeMemberStart-m0-0-0').dispatch('click');
    assert.deepEqual(settingsCalls, ['TC-Lane-A']);
    assert.deepEqual(startCalls, ['TC-Lane-A']);
  });

  it('end-to-end: starting a sidebar member from its row shows Starting then, on refusal, the failed pill with the server\'s own message', async () => {
    const rows = [{ id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } }, { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }];
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/overview');
    const api = async (url) => (url === '/api/projects' ? { projects: rows } : null);
    const apiMutate = async () => { api.lastError = 'Stranded wraps need acknowledging'; api.lastBody = { error: api.lastError }; return null; };
    let shell = null;
    const pending = [];
    const G = loadV6Shell();
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, {
      root, window: win, storage: null,
      onRender: (r) => pending.push(live.handleRoute(r)),
      onStartSession: (name) => pending.push(live.startSession(name))
    });
    pending.push(live.handleRoute(shell.getRoute()));
    await Promise.all(pending.splice(0));
    assert.match(root.innerHTML, /id="v6TreeMemberStart-m0-0-0"/, root.innerHTML);
    doc.getElementById('v6TreeMemberStart-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /v6-status-pill--starting/, 'the row reflects launchState synchronously, before the apiMutate microtask settles');
    await Promise.all(pending.splice(0));
    assert.match(root.innerHTML, /<span class="v6-status-pill--failed" title="Not started: Stranded wraps need acknowledging">failed<\/span>/);
  });
});
