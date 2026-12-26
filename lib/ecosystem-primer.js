'use strict';

/**
 * Ecosystem birth-awareness primer (#1122).
 *
 * Every session TangleClaw launches should wake up knowing the ecosystem it
 * lives in: that TangleClaw manages it, where TC's API is and which numeric
 * project id addresses it (the #1121 trap — the name is what every
 * /api/sessions/:project route accepts, so it is the natural wrong guess),
 * that operator-facing links never use localhost, that the `tc` CLI is the
 * in-pane discovery surface (the bootstrap line every carrier ships — see
 * `tcBootstrapLines`), that a Project Rules store
 * exists and how a session proposes changes to it, that the learnings file
 * feeds the rule-promotion loop, which of two roles a name like `X-PM` means
 * (#3584), and that ports go through PortHub. Before this section a brand-new
 * session needed a cross-session tutorial for what should be birth knowledge
 * (the 2026-08-31 CasaJirafa exchange).
 *
 * The section renders from a DECLARED ROSTER rather than prose in
 * `generatePrimePrompt` — adding the next ecosystem fact is one roster entry,
 * not prompt surgery. Engine-agnostic by construction: plain prompt text and
 * HTTP endpoints, no engine-specific filename or capability anywhere.
 *
 * Prime-budget conscious (#568): each item renders one short paragraph; the
 * whole section stays around a kilobyte, and the caller wraps it in the
 * prime's yieldable machinery with a fallback pointer that preserves the two
 * identifiers a session cannot rediscover cheaply (API origin + numeric id).
 *
 * @module lib/ecosystem-primer
 */

const { verbsFor } = require('./tc-verbs');
const sessionOwnership = require('./session-ownership');
const { createLogger } = require('./logger');

const log = createLogger('ecosystem-primer');

/**
 * Rendering context every roster item receives.
 * @typedef {object} PrimerContext
 * @property {number} projectId - The project's numeric store id
 * @property {string} projectName - The project's display name
 * @property {string} apiOrigin - TC's API origin for this instance (e.g. `http://localhost:3102`)
 * @property {string|null} operatorHost - The host operator-facing links must use, measured from the
 *   operator's own request where knowable; `null` when none could be established (render the unknown, never a guess)
 */

/**
 * Which of two roles a name like `X-PM` means (#3584): sessions took a fleet's
 * `<fleet>-PM` for the lead of the Admin Fleet, since both were shortened to
 * "PM". `Admin-PM` has the shape of the first and means the second, so it is
 * named as the exception. Older rules and records call it by two other names,
 * and the second line says so once. The section carries these lines, and so does a launch step
 * (`lib/sessions.js`), which reaches a session whose prime sheds the section.
 * @returns {string[]} Two lines of one Markdown list entry
 */
function pmVsMasterLines() {
  return [
    "- **`Admin-PM` leads the Admin Fleet**, above all fleets. Every other `<Fleet>-PM` is that fleet's Project Manager.",
    '  Older rules and records call `Admin-PM` "Project Master" or "Master" (id `project-master-*`). '
      + 'Never just `PM`.'
  ];
}

/**
 * The declared roster. Order is render order. Each item owns one ecosystem
 * fact and renders it as a single markdown bullet (possibly multi-sentence);
 * an item must never assume another item rendered before it.
 *
 * @type {Array<{id: string, render: (ctx: PrimerContext) => string}>}
 */
const ECOSYSTEM_ROSTER = [
  {
    id: 'tangleclaw-api',
    render: (ctx) =>
      `- **TangleClaw manages this session.** Its HTTP API is ${ctx.apiOrigin}. `
      + `This project's **numeric project id is ${ctx.projectId}** — project-scoped APIs like `
      + '`/api/session-rules` key on that id, NOT the name (only the `/api/sessions/:project` '
      + 'family uses names).'
  },
  {
    id: 'tc-cli',
    render: (ctx) => tcBootstrapLines('md', ctx.switches).join('\n')
  },
  {
    id: 'operator-links',
    // The host is whatever the operator's OWN request arrived on where that is
    // knowable — a reverse proxy means this machine's name is not the name they
    // are typing. Deliberately NOT a Tailscale fact: most installs have no
    // MagicDNS name, and the operator may reach this box by LAN IP, an mDNS
    // `.local` name or their own domain. A MagicDNS name is one possible value
    // of this fact, reached only by the last-resort probe, never the rule.
    // When no host can be established the item says so: an invented host reads
    // as a fact and sends the operator to a URL that does not answer, which is
    // worse than being told to ask.
    render: (ctx) =>
      '- **Never hand the operator a `localhost` link** — they are almost never on this machine; '
      + sessionOwnership.operatorLinkDirective(ctx.operatorHost)
      + '. `localhost` is only for your own API calls from this host.'
  },
  {
    id: 'project-rules',
    render: (ctx) =>
      '- **Project Rules govern your sessions** and live in TangleClaw (Settings → Project Rules), '
      + `not in this repo. Read: \`GET /api/session-rules?projectId=${ctx.projectId}\`. `
      + 'Propose (`startup` injects at launch, `wrap` into wrap prompts): '
      + `\`POST /api/session-rules {"content","projectId":${ctx.projectId},"kind"}\` `
      + 'with your `x-tangleclaw-project-id` and `x-tangleclaw-launch-id` headers. '
      + 'It stays `proposed` and injects nothing until the operator approves; tell them it is waiting.'
  },
  {
    id: 'learnings-loop',
    render: () =>
      '- **Self-improvement loop:** at session wrap, record genuinely recurring project facts or '
      + 'self-corrections as dated `## YYYY-MM-DD — <title>` entries in '
      + '`.tangleclaw/memories/learnings.md`. One seen on two different days joins future primes '
      + 'and is proposed to the operator as a rule.'
  },
  {
    id: 'medusa',
    render: () =>
      '- **Medusa switchboard:** session-to-session messaging. A '
      + '`## Medusa Switchboard` section in this prime means you participate — it carries '
      + 'your workspace id and endpoints (use those; never register your own listener). No such '
      + 'section: not opted in; the operator can enable it in settings.'
  },
  {
    id: 'pm-vs-master',
    render: () => pmVsMasterLines().join('\n')
  },
  {
    id: 'porthub',
    render: (ctx) =>
      '- **Ports go through PortHub.** Never pick a listen port ad hoc — request or look up '
      + `one via the TangleClaw API (${ctx.apiOrigin}) so projects cannot collide.`
  }
];

/**
 * How many characters the `## TangleClaw Ecosystem` section may be.
 *
 * `base` is the cap every install is held to. `bySwitch` is a larger cap that
 * applies only while the named operator switch is on, and only by as much as
 * that switch needs: `bridge-candidates` adds one verb, `candidate`, to the
 * list the section carries, which costs 13 characters and takes the section 9
 * past `base`. The alternative was to cut ten characters from a sentence that
 * every carrier in every managed repository holds, rewriting all of them to
 * make room for a verb most installs never switch on. (Architect ruling,
 * 2026-10-04: a named conditional budget, not spare headroom; `base` and
 * every other launch-context budget stay as they are.)
 */
const SECTION_BUDGET = Object.freeze({ base: 2800, bySwitch: Object.freeze({ 'bridge-candidates': 2820 }) });

/**
 * The section's cap under a set of switches: the base, or the largest cap a
 * switch that is on has been given.
 * @param {string[]} switches - The operator switches that are on.
 * @returns {number}
 */
function sectionBudget(switches) {
  return switches.reduce((cap, name) => Math.max(cap, SECTION_BUDGET.bySwitch[name] || 0), SECTION_BUDGET.base);
}

/**
 * Render the section under a given set of switches, whatever its length.
 * @param {PrimerContext} ctx - Interpolation context (see typedef)
 * @param {string[]} switches - The operator switches to render as on.
 * @returns {string[]} Markdown lines, ending with a blank spacer
 */
function renderEcosystemPrimerSection(ctx, switches) {
  const lines = [
    '## TangleClaw Ecosystem',
    'Operating basics for any session: standing context, not a task list.'
  ];
  for (const item of ECOSYSTEM_ROSTER) {
    lines.push(item.render({ ...ctx, switches }));
  }
  lines.push('');
  return lines;
}

/**
 * Render the `## TangleClaw Ecosystem` prime section from the roster.
 *
 * With an operator switch on, the section is rendered with what that switch
 * adds, under that switch's own cap. If it would run past the cap it is
 * rendered as if no switch were on: what a switch adds never pushes the
 * section over a budget.
 * @param {PrimerContext} ctx - Interpolation context (see typedef)
 * @returns {string[]} Markdown lines, ending with a blank spacer
 */
function buildEcosystemPrimerSection(ctx) {
  const switches = _switches();
  const lines = renderEcosystemPrimerSection(ctx, switches);
  const length = lines.join('\n').length;
  const cap = sectionBudget(switches);
  if (!switches.length || length <= cap) return lines;
  // Said aloud, with numbers and no text: the operator's switch reads as on
  // while this pane is told nothing of what it adds.
  _lastSwitchFallback = { at: new Date().toISOString(), projectId: ctx.projectId ?? null, switches: [...switches], length, cap };
  log.warn('Ecosystem primer section is over its cap with an operator switch on; rendered without the switch', {
    projectId: ctx.projectId ?? null, switches, length, cap
  });
  return renderEcosystemPrimerSection(ctx, []);
}

/** The last launch whose section fell back to the unswitched render, since the server started. */
let _lastSwitchFallback = null;

/**
 * The last time the section was rendered without an operator switch that was
 * on, because with it the section ran past its cap.
 * @returns {{at: string, projectId: (number|null), switches: string[], length: number, cap: number}|null}
 */
function lastSwitchFallback() {
  return _lastSwitchFallback;
}

/**
 * The one-line fallback used when the prime budget forces this section to
 * yield: it preserves the two identifiers a session cannot cheaply
 * rediscover — the API origin and the numeric project id.
 *
 * @param {PrimerContext} ctx - Interpolation context
 * @returns {string}
 */
function ecosystemPrimerPointer(ctx) {
  return `_(Ecosystem primer omitted for budget. TC API ${ctx.apiOrigin}; numeric project id is ${ctx.projectId}; `
    + 'run `tc capabilities` for the live capability roster before assuming anything is missing.)_\n';
}

/**
 * The `tc` bootstrap line — the one instruction every carrier ships.
 *
 * The 2026-09-01 live probe proved PATH presence alone creates zero discovery
 * intent: an unprompted agent given a task `tc` would have served produced no
 * invocations at all. Discovery therefore arrives only through the channels an
 * engine actually reads, and each of those channels ships this line. It is an
 * instruction with a stated consequence, not a footnote — a line the agent
 * skims is a vacuum too — and it is honest about the one case where the CLI is
 * legitimately absent (a pane TangleClaw did not launch), because a surface
 * that only ever describes success teaches an agent to invent one.
 *
 * One source for every carrier: the prime roster renders it via the `tc-cli`
 * roster entry, and every engine-config generator in `lib/engines.js` embeds
 * it, so the wording cannot drift per channel.
 *
 * The verb list is derived from `lib/tc-verbs.js#VERB_ROSTER` — the declared
 * single source — so a ninth verb reaches every carrier by existing rather
 * than leaving them advertising eight. (`tc-verbs` is dependency-free, so the
 * require introduces no cycle.)
 *
 * @param {('md'|'comment')} [format] - `md` for markdown carriers, `comment`
 *   for carriers that can only hold `#`-prefixed plain text (YAML configs)
 * @param {string[]} [switches] - The operator switches to render as on. None
 *   by default, and only the session prime's roster passes any: a carrier a
 *   project commits holds no fact of one install, an operator's switch
 *   included, so flipping a switch never rewrites a tracked file.
 * @returns {string[]} Lines ready to splice into the carrier
 */
function tcBootstrapLines(format = 'md', switches = []) {
  // A verb only the Project Master can use is not advertised to every pane,
  // and neither is one the operator has not switched on.
  const verbIds = verbsFor('pane', { switches }).map((v) => v.id);
  if (format === 'comment') {
    const text = 'Run `tc capabilities` BEFORE concluding a capability is missing — never '
      + `improvise one. tc is normally on PATH in a launched pane (${verbIds.join(', ')}) `
      + 'and reports absence honestly. A capability assumed not checked is how sessions fabricate '
      + 'outcomes. If tc is missing, check TANGLECLAW_API; a renamed install can break PATH. Use the API with '
      + 'verified launch identity. If context is missing or inconsistent, report it and stop identity-dependent '
      + 'actions — absence of both is unavailable context, not proof of being unmanaged. '
      + 'A failed localhost tc or curl is not proof of outage: a sandbox can block loopback while '
      + 'the host service is healthy — ask for a host-context check before '
      + 'reporting the server down.';
    return _wrapAsCommentLines(text);
  }
  return [
    '- **Run `tc capabilities` BEFORE concluding a capability is missing — never improvise '
    + `one.** \`tc\` is normally on PATH in a launched pane (verbs: ${verbIds.map((v) => `\`${v}\``).join(', ')}) `
    + 'and reports absence honestly; a capability assumed not checked is how sessions fabricate '
    + 'outcomes. If `tc` is missing, check `TANGLECLAW_API`; a renamed install can break PATH. Use the API with '
    + 'verified launch identity. If context is missing or inconsistent, report it and stop identity-dependent '
    + 'actions — absence of both is unavailable context, not proof of being unmanaged. '
    + 'A failed localhost `tc`/`curl` is **not proof of outage** — sandboxes block loopback; get a host-context '
    + 'check first.'
  ];
}

/**
 * The one sentence that tells a session, on any engine, that a plan it wrote
 * has a shareable link and where to get it (#542).
 *
 * A sibling of `tcBootstrapLines`, shipped beside it by every config
 * composer in `lib/engines.js`, and deliberately NOT folded into it: the
 * bootstrap line also rides the session prime, whose budget is capped, and
 * this sentence belongs to the durable config a session reads at leisure.
 * The prime already says "run `tc capabilities`", which reports the same
 * endpoint at runtime. Same words in both forms — a comment carrier cannot
 * render emphasis.
 *
 * @param {('md'|'comment')} [format] - `md` for a markdown bullet, `comment`
 *   for `#`-prefixed plain text
 * @returns {string[]} Lines to append verbatim
 */
function planDocsLine(format = 'md') {
  const text = 'Plan and design docs you write to .tangleclaw/plans/ are served at a shareable URL: '
    + 'GET /api/projects/<projectId>/plans lists each one with the link to hand the operator '
    + '(tc capabilities shows it with your project id) — hand back that link, never a local file path.';
  if (format === 'comment') return _wrapAsCommentLines(text);
  return [`- **Plans are served at a shareable URL.** ${text.slice('Plan and design docs you write to '.length)}`];
}

/**
 * The sentence that tells a session how to get its launch context back after
 * `/clear` or a compaction has dropped it mid-session (#1761).
 *
 * It rides the durable config beside `planDocsLine` because that is the one
 * carrier an engine reloads after a clear; the prime and the pulled launch
 * steps are gone by then, and a session that no longer holds them cannot know
 * to ask. It promises only what `tc start review` does: a re-read for a
 * session that has an attested launch sequence and can run `tc`. Engines
 * without one are told where the rules alone live.
 *
 * @param {('md'|'comment')} [format] - `md` for a markdown bullet, `comment`
 *   for `#`-prefixed plain text
 * @returns {string[]} Lines to append verbatim
 */
function contextReentryLine(format = 'md') {
  const text = 'If your context was cleared or compacted mid-session, run `tc start review` to re-read '
    + 'the launch context you attested, rules included, before acting. It is read-only: do not re-attest or '
    + 're-propose. Without a launch sequence, `tc rules` re-reads the project rules.';
  if (format === 'comment') return _wrapAsCommentLines(text);
  return [`- **Lost your launch context?** ${text}`];
}

/**
 * The sentence that tells a session a HOLD or STOP is durable and binds even
 * where TangleClaw cannot enforce it (#1861).
 *
 * It rides the durable config because a HOLD is exactly the thing a session
 * must still know about after its context is gone. It claims only what the
 * control gate does: TangleClaw-governed mutations are refused while held,
 * and shell git/gh is not, so the session is told to honour it there.
 *
 * @param {('md'|'comment')} [format] - `md` for a markdown bullet, `comment`
 *   for `#`-prefixed plain text
 * @returns {string[]} Lines to append verbatim
 */
function controlStateLine(format = 'md') {
  const text = 'A HOLD or STOP from your assignment\'s authorities is stored by TangleClaw and wins over any earlier '
    + 'go-ahead, even one you read later. `tc control status` shows your lane; acknowledge with `tc control ack '
    + '<generation>`. While held, TangleClaw refuses its own governed mutations (wrap, commit, push, PR, restart); it '
    + 'cannot block shell `git`/`gh`, so honour the hold there too.';
  if (format === 'comment') return _wrapAsCommentLines(text);
  return [`- **Held or stopped?** ${text}`];
}

/**
 * The sentence that tells a session to report its own workload (#1912,
 * ADR 0020 §9), so coordinators can read fleet capacity without parsing
 * pane text. Shared by the durable config line and the `workload` capability.
 *
 * It rides the durable config beside `controlStateLine` because reporting is
 * something a session must keep doing after its context is cleared. The
 * visible STATE / SAFE TO CLEAR lines stay a courtesy to a human reader; this
 * verb is the contract. It claims only what the composition does: no receipt
 * reads UNKNOWN, never available.
 *
 * @returns {string}
 */
function workloadSentence() {
  // Built from the constants the server enforces, so the guidance can never
  // tell a session an expiry or a value the composition no longer uses.
  // Required lazily: this module is loaded by the config composers, which must
  // not pull the store in at require time.
  const { STATES, CLEARANCES, WAIT_KINDS } = require('./workload');
  const { EXPIRY_MS } = require('./workload-compose');
  const minutes = (state) => EXPIRY_MS[state] / 60000;
  const others = STATES.filter((st) => st !== 'working');
  const sameOthers = others.every((st) => minutes(st) === minutes(others[0]));
  const expiries = sameOthers
    ? `${minutes('working')} min working, ${minutes(others[0])} min otherwise`
    : STATES.map((st) => `${minutes(st)} min ${st}`).join(', ');
  return `Report your workload with \`tc workload set <${STATES.join('|')}> `
    + `--clearance <${CLEARANCES.join('|')}> --summary "<one line>"\` at dispatch acceptance, each task `
    + `transition, the start of any external wait (\`--wait ${WAIT_KINDS.join('|')}\`), completion, before `
    + `wrap and before exit, and again before it expires (${expiries}). Coordinators read it `
    + 'with `tc sessions`; a lane with no current receipt reads UNKNOWN, never available.';
}

/**
 * The durable-config form of {@link workloadSentence} (#1912, ADR 0020 §9).
 * @param {('md'|'comment')} [format] - `md` for a markdown bullet, `comment`
 *   for `#`-prefixed plain text
 * @returns {string[]} Lines to append verbatim
 */
function workloadLine(format = 'md') {
  const text = workloadSentence();
  if (format === 'comment') return _wrapAsCommentLines(text);
  return [`- **Report your workload.** ${text}`];
}

/**
 * Wrap plain text into `#`-prefixed comment lines at a readable width, so a
 * derived (variable-length) verb list cannot overflow a hand-fixed wrap.
 *
 * @param {string} text - The sentence(s) to wrap
 * @param {number} [width] - Maximum content width per line, prefix included
 * @returns {string[]} `#`-prefixed lines, broken at word boundaries
 */
function _wrapAsCommentLines(text, width = 100) {
  const lines = [];
  let current = '#';
  for (const word of text.split(/\s+/)) {
    if (current.length + 1 + word.length > width && current !== '#') {
      lines.push(current);
      current = '#';
    }
    current += ` ${word}`;
  }
  if (current !== '#') lines.push(current);
  return lines;
}

/** Reads which operator switches are on. None, until the server says how to find out. */
let _switches = () => [];

/**
 * Say how to find out which operator switches are on. The server wires this
 * to its own store; anything that renders the primer without a server (a
 * test, a tool) primes no switched verb.
 * @param {function(): string[]} reader - Returns the names of the switches that are on.
 * @returns {void}
 */
function setSwitchReader(reader) {
  _switches = reader;
}

module.exports = {
  pmVsMasterLines,
  setSwitchReader,
  SECTION_BUDGET,
  sectionBudget,
  renderEcosystemPrimerSection,
  buildEcosystemPrimerSection,
  lastSwitchFallback,
  ecosystemPrimerPointer,
  tcBootstrapLines,
  planDocsLine,
  workloadLine,
  workloadSentence,
  contextReentryLine,
  controlStateLine,
  ECOSYSTEM_ROSTER
};
