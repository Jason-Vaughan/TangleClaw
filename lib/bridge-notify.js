'use strict';

/*
 * The operator bridge's typed server notifications (ADR 0023 Decisions 8 and
 * 9): `work-blocked`, `operator-needed`, `fleet-idle`, `lane-silent`,
 * `gateway-down` and `gateway-recovered`.
 *
 * They are transport control the server writes, never anybody's prose. Each
 * is rendered from a fixed template that takes only values this module
 * resolved itself, and goes straight to the helper's mailbox.
 *
 * Nothing calls this when an event happens. A pass reads the records that
 * are the events (a workload receipt, an exchange fact, the lanes' current
 * receipts, a workload nudge fact, the helper's report of its own connection) and enqueues a notification for each one that has none, keyed by
 * the record that caused it. So a notification that could not be enqueued is
 * found again on the next pass under the same key, for as long as its record
 * is inside the lookback, and one that was enqueued is never made twice. Only
 * records written since the bridge was last enabled are considered, so
 * enabling it delivers no backlog.
 */

const store = require('./store');
const bridgeStore = require('./bridge-store');
const bridgeAwareness = require('./bridge-awareness');
const hostInventory = require('./host-inventory');
const httpsSetup = require('./https-setup');
const bindPolicy = require('./bind-policy');
const { composeAdvertisedOrigin } = require('./tailscale-ingress');
const { resolveWorkloadNudge } = require('./project-config');
const { createLogger } = require('./logger');

const log = createLogger('bridge-notify');

/** Setting holding when the bridge was last enabled: nothing older is notified. */
const ENABLED_AT = 'enabled.at';

/**
 * Setting holding the one-time cutover floor for waiting-decision notices
 * (#3833 Car 1): the instant this build first ran a pass with the bridge on.
 * A decision raised before it is never announced, so deploying the feature
 * does not page the operator about a backlog of decisions they already know
 * of. Written once, read forever; the bridge's own enable time still applies
 * on top of it.
 */
const DECISION_NOTICE_CUTOVER_AT = 'decisionNotice.cutover.at';

/** The shape of a decision id as `lib/decision-routing.js` mints it; anything else is not shown. */
const DECISION_ID_RE = /^dec_[0-9a-f]{1,48}$/;

/**
 * The characters a dynamic label may carry into a Discord message. Everything
 * Discord could read as a mention (`@`, `<`, `>`, `&`), a markdown link or
 * emphasis (`[`, `]`, `(`, `)`, `*`, `_`, `~`, `|`, backtick, `#`, `:`) and
 * every control or bidi character is outside this set, so no project name
 * can produce a mention, a link or formatting. Letters, digits, space, dot
 * and dash are enough to recognise a project by.
 */
const DISCORD_SAFE_RE = /[^A-Za-z0-9 .\-]/g;

/** A served hostname, as `lib/caddy.js` admits one for a site block. */
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/** The fixed closing line of every decision notice. Discord never answers a decision. */
const DECISION_FOOTER = 'Approve in TangleClaw Dashboard — Discord text replies do not answer or approve decisions.';

/**
 * How far back a pass looks for events. A notification is enqueued within one
 * pass of its event, so anything older than this was either notified already
 * or happened while the bridge was off; the bound keeps the scan small.
 */
const LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * How long the helper must have had no connection to Discord before the
 * operator is told. A reconnect normally takes seconds, and a notice for each
 * one would teach them to ignore the notice that matters.
 */
const GATEWAY_DOWN_AFTER_MS = 5 * 60 * 1000;

/** Longest project name a template will show. */
const MAX_NAME = 60;

/** Seams, so tests supply the lanes and the clock. */
const _deps = {
  now: () => new Date().toISOString(),
  /** @returns {string|undefined} The IANA zone a notice's times are shown in; undefined means this host's own. */
  timeZone: () => undefined,
  /** @returns {{sessionId: number, launchId: (string|null), receiptSeq: (number|null), availability: string}[]} */
  lanes: () => [],
  /**
   * How the helper's Discord connection reads now. The gateway requires this
   * module, so it is required when called and not when this file loads.
   * @returns {{reading: string, state: (string|null), since: (string|null), fatalCloseCode: (number|null), reportedAt: (string|null)}}
   */
  discordReading: () => require('./bridge-gateway').discordReading()
};

/**
 * What this process has seen: of the fleet, for telling one idle episode from
 * the next, and of the helper's connection, for when it first read as down.
 */
const _state = { episode: null, beginning: null, primedFor: null, resumed: false, warnedNoEnableTime: false, downSeenAt: null };

/**
 * Tell this module how to read the fleet's lanes. The server owns the
 * activity observer the composition needs, so it supplies the reader.
 * @param {() => object[]} reader - Returns one entry per live lane.
 * @returns {void}
 */
function setLaneReader(reader) {
  _deps.lanes = reader;
}

/**
 * Read every live lane through the fleet's own composition, so this module
 * and the fleet roster can never disagree about whether a lane is clear.
 * @param {(session: object, projectName: (string|null)) => {workload: object, composed: object}} composeLane - The roster's lane composition.
 * @returns {{sessionId: number, launchId: (string|null), receiptSeq: (number|null), availability: string}[]}
 */
function readLanes(composeLane) {
  return store.sessions.listLiveAll().map((session) => {
    const project = store.projects.get(session.projectId);
    const lane = composeLane(session, project ? project.name : null);
    const sequence = store.launchSequences.getBySession(session.id);
    const receipt = lane && lane.workload ? lane.workload.receipt : null;
    return {
      sessionId: session.id,
      launchId: sequence ? sequence.launchId : null,
      receiptSeq: receipt && Number.isInteger(receipt.seq) ? receipt.seq : null,
      availability: lane && lane.composed ? lane.composed.availability : 'UNKNOWN'
    };
  });
}

/**
 * Printable, single-line, bounded: what a template may show of a piece of
 * text somebody typed. Strips control characters and the bidi-override marks
 * that could otherwise reorder or hide the rest of the sentence.
 * @param {string} text - Raw text.
 * @returns {string}
 */
function _clean(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '').trim().slice(0, MAX_NAME);
}

/**
 * A project's name as a template may show it: printable, single-line, bounded.
 * @param {number|null} projectId - Project id.
 * @returns {string}
 */
function _projectName(projectId) {
  const project = Number.isInteger(projectId) ? store.projects.get(projectId) : null;
  if (!project || typeof project.name !== 'string') return 'a project';
  return _clean(project.name) || 'a project';
}

/**
 * Who sent a message, as an operator alert may show it: the sender's project
 * where the exchange has one, else its raw workspace id (a system or Master
 * sender has no project), else that nothing is known. The exchange's body is
 * the Hub's to hold, not this host's (`lib/medusa-exchanges.js`: "The Hub
 * holds the body; this module holds what happened to it"), so this is the
 * most an alert can say about who sent it without a live Hub call, which is
 * out of this module's reach. The workspace id is cleaned like a project name
 * because, unlike the recipient's, `createSendIntent` does not validate it
 * against `WORKSPACE_ID_RE` before storing it -- this module cannot assume it
 * is safe to show as-is.
 * @param {number|null} senderProjectId - `medusa_exchanges.sender_project_id`.
 * @param {string|null} senderWorkspaceId - `medusa_exchanges.sender_workspace_id`.
 * @returns {string}
 */
function _senderLabel(senderProjectId, senderWorkspaceId) {
  if (Number.isInteger(senderProjectId)) return _projectName(senderProjectId);
  if (typeof senderWorkspaceId === 'string') {
    const clean = _clean(senderWorkspaceId);
    if (clean) return clean;
  }
  return 'an unknown sender';
}

/**
 * What an operator alert says, by why the watchdog raised it. The watchdog's
 * reason is a closed code and each has its own fixed sentence, so a message
 * nobody has read is not reported as one nobody answered.
 * @type {Readonly<Record<string, string>>}
 */
const OPERATOR_NEEDED = Object.freeze({
  unanswered: 'was read and has gone unanswered long enough to need you.',
  'prolonged-unanswered': 'was read and has gone unanswered long enough to need you.',
  unread: 'has gone unread long enough to need you.',
  'blocking-unread': 'is blocking its sender and has gone unread long enough to need you.',
  'critical-unread': 'is critical and has gone unread long enough to need you.',
  'prolonged-unread': 'has gone unread long enough to need you.',
  'prolonged-actionable': 'has waited long enough on a recipient that should have taken it to need you.',
  'configuration-hold': 'cannot be delivered until its recipient\'s setup is put right, and needs you.',
  'engine-thread-unknown-stalled': 'is stalled: its recipient\'s engine cannot be identified, and it needs you.',
  'no-escalation-route': 'has nobody else it can be escalated to, and needs you.',
  other: 'needs you.'
});

/**
 * What a silent-lane notice says about why no coordinator was told, by the
 * code the workload nudge monitor recorded on the operator route
 * (`lib/workload-nudge.js#ESCALATION_MEANINGS`). The coordinator's name is not
 * shown: it comes from a project's config, which is text somebody typed.
 * @type {Readonly<Record<string, string>>}
 */
const LANE_SILENT = Object.freeze({
  'no-coordinator': 'it names no coordinator.',
  'coordinator-is-self': 'it is its own coordinator.',
  'coordinator-unknown-project': 'the coordinator it names is not a project on this install.',
  'coordinator-no-live-session': 'the coordinator it names has no live session.',
  'coordinator-send-failed': 'the message to its coordinator could not be sent.',
  other: 'no coordinator could be told.'
});

/**
 * Why Discord refused the helper's connection, by the close code the helper
 * reported. These two are the ones an operator can put right from Discord's
 * developer pages; any other code is shown as its number.
 * @type {Readonly<Record<number, string>>}
 */
const GATEWAY_REFUSED = Object.freeze({ 4004: 'the bot token was rejected', 4014: 'Message Content Intent is off' });

/**
 * An instant as a notice shows it: this host's local time with its zone, as
 * `13:03 PDT on 2026-10-11`. The operator reads these on a phone, in the
 * zone they live in. Where the runtime cannot name the zone the time is given
 * in UTC and says so; a time is never shown without a zone.
 * @param {string} iso - An ISO timestamp.
 * @returns {string}
 */
function _when(iso) {
  const at = new Date(iso);
  if (typeof iso !== 'string' || Number.isNaN(at.getTime())) return 'a time that was not recorded';
  const inUtc = `${at.toISOString().slice(11, 16)} UTC on ${at.toISOString().slice(0, 10)}`;
  let parts = null;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: _deps.timeZone(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short'
    }).formatToParts(at);
  } catch (err) {
    // An unknown zone is a RangeError; anything else is not this function's to hide.
    if (!(err instanceof RangeError)) throw err;
    return inUtc;
  }
  const part = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  if (!part.timeZoneName || !part.timeZoneName.trim()) return inUtc;
  return `${part.hour}:${part.minute} ${part.timeZoneName} on ${part.year}-${part.month}-${part.day}`;
}

/**
 * A length of time in words, from whole minutes: `5 minutes`, `1 hour 1
 * minute`, `12 hours 12 minutes`. Null for anything that is not a whole
 * number of minutes from zero up, so a sentence leaves the length out rather
 * than print a guess.
 * @param {*} minutes - Whole minutes.
 * @returns {string|null}
 */
function _howLong(minutes) {
  if (!Number.isInteger(minutes) || minutes < 0) return null;
  const count = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (minutes < 60) return count(minutes, 'minute');
  return `${count(Math.floor(minutes / 60), 'hour')} ${count(minutes % 60, 'minute')}`;
}

/**
 * The fixed templates. Each takes only values resolved here.
 * @type {Readonly<Record<string, function(object): string>>}
 */
const TEMPLATES = Object.freeze({
  'lane-silent': ({ project, minutes, why }) => `${project} has gone silent: ${Number.isInteger(minutes)
    ? `its workload report expired and it had reported nothing for ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
    : 'its workload report expired and no new one arrived'}. Nobody else was told: ${
    Object.prototype.hasOwnProperty.call(LANE_SILENT, why) ? LANE_SILENT[why] : LANE_SILENT.other}`,
  'work-blocked': ({ project }) => `${project} reports its work is blocked.`,
  // #2141: not a `notify_type` of its own (Architect Ruling A475-W1A-R1) -- `_emit` stores this
  // under `work-blocked`'s existing DB-admitted type and retention, keyed by its own idem_key, so
  // no schema migration is needed to add it.
  'work-unblocked': ({ project }) => `${project} reports its work is no longer blocked.`,
  // #2141: sender, priority and age, so the operator can tell who it is from, how urgent, and how
  // long it has waited without opening the dashboard. The subject/first line the operator also
  // asked for is not shown: the Hub holds the message body, not this host (see _senderLabel), and
  // reaching it would need a live Hub call this reconcile pass does not make.
  'operator-needed': ({ project, why, sender, priority, age, exchangeId }) => `A ${priority} message from ${sender} to ${project} ${
    Object.prototype.hasOwnProperty.call(OPERATOR_NEEDED, why) ? OPERATOR_NEEDED[why] : OPERATOR_NEEDED.other}${
    age ? ` It was sent ${age} ago.` : ''} (exchange ${exchangeId})`,
  // #2853: not a `notify_type` of its own, same reasoning as `work-unblocked`
  // above (#2141, Architect Ruling A475-W1A-R1) -- rides under
  // `operator-needed`'s existing DB-admitted type and retention, keyed by its
  // own idem_key, so no schema migration is needed to add it.
  'operator-resolved': ({ project, exchangeId }) => `The earlier operator-needed alert for ${project} (exchange ${exchangeId}) has been handled; you can disregard it.`,
  'fleet-idle': ({ lanes }) => `Every live session has finished its work and is clear (${lanes} ${lanes === 1 ? 'lane' : 'lanes'}). The fleet is waiting for work.`,
  // A refused connection is not one that is being retried, and is never worded as one: the helper has stopped trying.
  'gateway-down': ({ since, minutes, state, fatalCloseCode }) => {
    if (state === 'fatal') {
      const why = Object.prototype.hasOwnProperty.call(GATEWAY_REFUSED, fatalCloseCode) ? GATEWAY_REFUSED[fatalCloseCode]
        : (Number.isInteger(fatalCloseCode) ? `close code ${fatalCloseCode}` : 'no close code was reported');
      return `Discord has refused the Discord helper's connection since ${_when(since)} (${why}). It will not reconnect by itself: `
        + 'the cause has to be put right and the helper restarted. It can still post here, but it is not receiving what you send, '
        + 'so anything you reply will need sending again once it is fixed.';
    }
    const length = _howLong(minutes);
    return `The Discord helper lost its connection to Discord at ${_when(since)} and has not had one ${length ? `for ${length}` : 'since'}.`
      + `${state === 'connecting' || state === 'reconnecting' ? ' It is still trying.' : ''} It can still post here, but it is not receiving what you send.`;
  },
  // "May not": a short drop that resumes can have what was missed replayed to it.
  'gateway-recovered': ({ since, minutes }) => {
    const length = _howLong(minutes);
    return `The Discord helper is connected to Discord again, since ${_when(since)}.${length ? ` It was not connected for ${length}.` : ''}`
      + ' Anything you sent here in that time may not have arrived: please send it again.';
  },
  // #3833 Car 1: strictly metadata. Every value here was resolved by this
  // module from server records — the project name and role are filtered to
  // DISCORD_SAFE_RE, the decision id matched DECISION_ID_RE, the times are
  // the server's own, the link came from configuration alone. The prompt,
  // choices, recommendation, gate and answer are never passed in, so no
  // template could show them. Rides under `operator-needed`'s admitted type
  // (see `_admittedType`), keyed by its own idem_key.
  'decision-waiting': ({ project, role, decisionId, raisedAt, age, deadlineAt, link, authority }) => `A decision is waiting on you: ${project} (${role}) `
    + `raised decision ${decisionId} at ${_when(raisedAt)}${age ? `, ${age} ago` : ''}${authority ? `, asked of ${authority}` : ''}${deadlineAt ? `; it expires at ${_when(deadlineAt)}` : ''}. `
    + `${link ? `Open ${link} to decide. ` : 'Open the TangleClaw dashboard to decide. '}${DECISION_FOOTER}`
});

/**
 * A notify type as `bridge_outbound.notify_type`'s CHECK constraint admits it:
 * every type but `work-unblocked`, which rides under `work-blocked`'s own
 * admitted type and retention (Architect Ruling A475-W1A-R1, #2141) rather
 * than adding a new one, so adding it needed no schema migration. `idem_key`
 * and the rendered text still use the real type, so this is a storage detail
 * only: a reader keyed on `idem_key` still tells the two apart.
 * @param {string} type - Notification type.
 * @returns {string}
 */
function _admittedType(type) {
  if (type === 'work-unblocked') return 'work-blocked';
  if (type === 'operator-resolved') return 'operator-needed';
  // #3833 Car 1: a waiting decision is the operator being needed, under the
  // same admitted type and retention; `lib/bridge-schema.js` is not widened.
  if (type === 'decision-waiting') return 'operator-needed';
  return type;
}

/**
 * Enqueue one notification under its key. Idempotent: a key that already has
 * an item is left alone. Checked against the layered notification policy
 * (#2119, `lib/bridge-awareness.js#resolveNotificationPolicy`) before
 * anything else -- a disabled event kind is never enqueued at all, the same
 * way an opted-out project or a live coordinator already short-circuits the
 * per-project call sites below.
 * @param {string} type - Notification type.
 * @param {string} bound - What it is bound to: part of the key.
 * @param {object} values - Values for the template.
 * @param {number|null} [projectId] - The one project this event is about, or
 *   null for a fleet-wide event with none (checked against the global
 *   policy layer alone).
 * @returns {boolean} Whether this call created it.
 */
function _emit(type, bound, values, projectId = null) {
  if (!bridgeAwareness.resolveNotificationPolicy(projectId, type).enabled) return false;
  const idemKey = `notify:${type}:${bound}`;
  const before = store.getDb().prepare('SELECT 1 FROM bridge_outbound WHERE idem_key = ?').get(idemKey);
  if (before) return false;
  const text = TEMPLATES[type](values);
  bridgeStore.outbound.enqueue({
    idemKey, kind: 'notification', notifyType: _admittedType(type), sourceLabel: 'TangleClaw', text, digest: bridgeStore.digest(text), at: _deps.now()
  });
  return true;
}

/**
 * The instant before which nothing is notified: when the bridge was enabled,
 * or the lookback bound, whichever is later.
 * @returns {string|null} Null when the bridge has no recorded enable time.
 */
function _since() {
  const enabledAt = bridgeStore.settings.get(ENABLED_AT);
  if (!enabledAt) return null;
  const floor = new Date(Date.parse(_deps.now()) - LOOKBACK_MS).toISOString();
  return enabledAt > floor ? enabledAt : floor;
}

/**
 * Whether `project` belongs to a Project Group with a live `project-manager`
 * coordinator among its OTHER members (#2853, Architect Ruling A2853): the
 * fallback `_hasLiveCoordinator` uses only when `project` names no explicit
 * `coordinatorProject` at all, so a Fleet PM / Strike Team provisioned group
 * (#2825) protects its own sub-lanes without each one hand-configuring the
 * setting. `coordinator_roles`' own role vocabulary is `architect` or
 * `project-manager` (not `pm`); only the latter is a Fleet PM for this
 * purpose — an active Architect role names a different kind of authority.
 * @param {{id: number}} project
 * @returns {boolean}
 */
function _hasLiveGroupCoordinator(project) {
  for (const group of store.projectGroups.getByProject(project.id)) {
    for (const memberId of store.projectGroups.listMembers(group.id)) {
      if (memberId === project.id) continue;
      const role = store.coordinatorRoles.getActiveForProject(memberId);
      if (role && role.role === 'project-manager' && store.sessions.getActive(memberId)) return true;
    }
  }
  return false;
}

/**
 * Whether a project's blocked report is already someone else's to see.
 * Explicit configuration wins outright: its own `workloadNudge.coordinatorProject`
 * setting names a different, existing project, and that project currently
 * has a live session. Mirrors `lib/workload-nudge.js` `_coordinator`'s
 * resolution of the same setting, for the same reason — a sub-lane under a
 * live coordinator (`TC-Lane-A` managed by `TC-Lane-PM`) is the
 * coordinator's to escalate, not a second, redundant page straight to
 * Discord.
 *
 * When NOTHING is explicitly configured (#2853, Architect Ruling A2853),
 * falls back to {@link _hasLiveGroupCoordinator} rather than reading
 * straight through to "page the operator" — a project freshly added to a
 * Fleet PM's group (#2825) is protected from the moment it joins, with no
 * per-project setting to remember. An explicit setting that names a
 * coordinator which turns out to be gone (no live session) is NOT a case
 * this falls back from: the explicit config said what to check, and it
 * said no.
 * @param {{id: number, name: string, path: string}} project - The blocked project.
 * @returns {boolean}
 */
function _hasLiveCoordinator(project) {
  const setting = resolveWorkloadNudge(store.projectConfig.load(project.path));
  const named = setting.coordinatorProject;
  if (named) {
    if (named === project.name) return false;
    const coordinator = store.projects.getByName(named);
    if (!coordinator || coordinator.id === project.id) return false;
    return Boolean(store.sessions.getActive(coordinator.id));
  }
  return _hasLiveGroupCoordinator(project);
}

/**
 * `work-blocked`: a lane's workload receipt entered `blocked`. Bound to that
 * receipt. A lane that stays blocked and reports again is not a new event.
 * An opted-out project is never paged directly, and neither is a lane a live
 * coordinator already manages — it reaches the operator only if that
 * coordinator chooses to escalate it.
 * @param {string} since - Earliest receipt time considered.
 * @returns {number} How many were enqueued.
 */
function _workBlocked(since) {
  const rows = store.getDb().prepare(
    "SELECT w.receipt_id, w.project_id FROM workload_receipts w WHERE w.state = 'blocked' AND w.received_at >= ? "
    + "AND NOT EXISTS (SELECT 1 FROM workload_receipts p WHERE p.launch_id = w.launch_id AND p.seq = w.seq - 1 AND p.state = 'blocked') "
    + 'ORDER BY w.receipt_id'
  ).all(since);
  let made = 0;
  for (const row of rows) {
    if (bridgeStore.optouts.has(row.project_id)) continue;
    const project = store.projects.get(row.project_id);
    if (project && _hasLiveCoordinator(project)) continue;
    if (_emit('work-blocked', `receipt:${row.receipt_id}`, { project: _projectName(row.project_id) }, row.project_id)) made += 1;
  }
  return made;
}

/**
 * `work-unblocked`: a lane's workload receipt left `blocked`. Bound to that
 * receipt. Four things gate it, all found independently, not inferred from
 * one query (PR #2629 review):
 *
 * - **Which episode it clears.** A clearing receipt's immediate predecessor
 *   may be a *repeat* blocked report, not the one `_workBlocked` announced —
 *   `_workBlocked` only announces the first blocked receipt of a run
 *   (blocked→blocked→working never announces the second blocked receipt, so
 *   checking only the immediate predecessor misses the actual announced
 *   episode). The subquery below walks back to that run's first blocked
 *   receipt — the one with no blocked predecessor of its own — whichever
 *   blocked receipt in the run immediately precedes the clearing receipt.
 * - **Whether that episode was itself announced.** An opted-out project or
 *   one a live coordinator already manages never got a `work-blocked`
 *   notice, so clearing is not announced for it either; the operator is
 *   never told a lane recovered from something it was never told the lane
 *   entered.
 * - **Whether the operator actually saw that announcement.** A
 *   `bridge_outbound` row existing is not the same claim as the operator
 *   having read it: `ready` is still queued, `blocked` is set aside because
 *   the helper could not currently post it, and `dropped` is one the helper
 *   let go uncollected or somebody withdrew — none of the three ever reached
 *   Discord. Only `delivered` proves it did. A lane that cleared before its
 *   block notice reached that state is, as far as the operator knows, still
 *   unannounced — so no recovery is announced for it either.
 * - **Whether the clearing is still current.** `_workBlocked` and
 *   `_workUnblocked` run as separate passes within one `reconcile()` call,
 *   so a blocked→working→blocked stretch landing between two passes would
 *   otherwise queue the new block's notice before the stale recovery's,
 *   reading as "all clear" right after "blocked". A later blocked receipt on
 *   the same launch means this clearing is already stale, so it is never
 *   announced at all — not reordered, since a Discord notice cannot be
 *   un-sent once queued.
 * @param {string} since - Earliest receipt time considered.
 * @returns {number} How many were enqueued.
 */
function _workUnblocked(since) {
  const rows = store.getDb().prepare(
    'SELECT w.receipt_id, w.project_id, ('
    + "  SELECT p.receipt_id FROM workload_receipts p"
    + "  WHERE p.launch_id = w.launch_id AND p.state = 'blocked' AND p.seq < w.seq"
    + '    AND NOT EXISTS ('
    + "      SELECT 1 FROM workload_receipts q WHERE q.launch_id = p.launch_id AND q.seq = p.seq - 1 AND q.state = 'blocked'"
    + '    )'
    + '  ORDER BY p.seq DESC LIMIT 1'
    + ') AS blocked_receipt_id '
    + 'FROM workload_receipts w '
    + "WHERE w.state != 'blocked' AND w.received_at >= ? "
    + "AND EXISTS (SELECT 1 FROM workload_receipts p2 WHERE p2.launch_id = w.launch_id AND p2.seq = w.seq - 1 AND p2.state = 'blocked') "
    + "AND NOT EXISTS (SELECT 1 FROM workload_receipts newer WHERE newer.launch_id = w.launch_id AND newer.seq > w.seq AND newer.state = 'blocked') "
    + 'ORDER BY w.receipt_id'
  ).all(since);
  let made = 0;
  for (const row of rows) {
    if (row.blocked_receipt_id == null) continue;
    // A row existing is not the same as the operator having seen it: `ready`
    // is still queued, `blocked` is set aside because the helper could not
    // currently post it, and `dropped` is one let go uncollected or
    // withdrawn — none of the three ever reached Discord. Only `delivered`
    // means the helper took it and reported it posted (mirrors
    // `laneSilentNotice`'s own reading of this column), so that is the one
    // state that proves the block it describes was actually announced (PR
    // #2629 review, third round).
    const announced = store.getDb().prepare("SELECT 1 FROM bridge_outbound WHERE idem_key = ? AND state = 'delivered'")
      .get(`notify:work-blocked:receipt:${row.blocked_receipt_id}`);
    if (!announced) continue;
    if (_emit('work-unblocked', `receipt:${row.receipt_id}`, { project: _projectName(row.project_id) }, row.project_id)) made += 1;
  }
  return made;
}

/**
 * `operator-needed`: the Medusa watchdog raised an exchange to its operator
 * rung. Bound to that exchange. An opted-out recipient is never paged
 * directly, and neither is one a live coordinator already manages, for the
 * same two reasons `_workBlocked` is not (#2620): the operator asked the
 * bridge off for that project, or its coordinator sees the same exchange and
 * escalates it if it judges that warranted, so a second, redundant page
 * straight to Discord teaches the operator to tune the channel out (PR #2629
 * review C2).
 * @param {string} since - Earliest fact time considered.
 * @returns {number} How many were enqueued.
 */
function _operatorNeeded(since) {
  const rows = store.getDb().prepare(
    "SELECT f.exchange_id, f.code, x.recipient_project_id, x.origin, x.sender_proof, x.sender_verified, x.sender_project_id, x.sender_workspace_id, x.sender_session_id, x.request_id, x.priority, x.created_at "
    + 'FROM medusa_exchange_facts f JOIN medusa_exchanges x ON x.exchange_id = f.exchange_id '
    + "WHERE f.fact = 'operator_alerted' AND f.at >= ? ORDER BY f.fact_seq"
  ).all(since);
  let made = 0;
  for (const row of rows) {
    // The bridge's own send to a project is not a session waiting on the
    // operator: its route has its one status notice and nothing more (ADR
    // 0023 Decision 17). The watchdog does not raise such a send, and this
    // holds for a fact an earlier build recorded before that was so. Normal
    // mail only, as the watchdog's own exemption is: an alert about a
    // blocking or critical send is relayed whoever sent it.
    if (row.priority === 'normal' && require('./medusa-exchanges').systemOwnerOf(row)) continue;
    if (bridgeStore.optouts.has(row.recipient_project_id)) continue;
    const recipient = store.projects.get(row.recipient_project_id);
    if (recipient && _hasLiveCoordinator(recipient)) continue;
    const values = {
      project: _projectName(row.recipient_project_id),
      why: row.code,
      sender: _senderLabel(row.sender_project_id, row.sender_workspace_id),
      priority: row.priority,
      age: _howLong(_minutesBetween(row.created_at, _deps.now())),
      exchangeId: row.exchange_id
    };
    if (_emit('operator-needed', `exchange:${row.exchange_id}`, values, row.recipient_project_id)) made += 1;
  }
  return made;
}

/**
 * The exchange states that count as "handled" for an `operator-resolved`
 * closed-loop notice (#2853). Deliberately excludes `read`: per
 * `lib/medusa-exchanges.js#recordRead`'s own doc, `read` records only that
 * the inbox was fetched, never that the message was acted on -- a recipient
 * can read, then leave a reply-required message unanswered indefinitely.
 * Treating `read` as resolved would fire a premature "you can disregard it"
 * before any actual handling happened (PRR-B I-Gate Round 1 #2 on PR #2865).
 * `acknowledged`/`replied`/`closed` are each a real handling action.
 */
const RESOLVED_EXCHANGE_STATES = Object.freeze(['acknowledged', 'replied', 'closed']);

/**
 * `operator-resolved`: a closed-loop all-clear follow-up for an
 * `operator-needed` alert whose exchange has since resolved (#2853,
 * Architect Ruling A2853, mirroring `_workUnblocked`'s own closed-loop
 * shape). Bound to the exchange, so it fires at most once per exchange —
 * `_emit`'s own idempotent key, not a time window, is what prevents a
 * repeat: an exchange that resolves once stays resolved. Needs only that the
 * original `operator-needed` notice reached `delivered` (the same proof
 * `_workUnblocked` requires of its own paired notice) and that the exchange
 * itself has since moved to one of {@link RESOLVED_EXCHANGE_STATES} --
 * no separate optout/coordinator re-check, since either of those would have
 * kept the original notice from ever reaching `delivered` in the first place.
 * Checked against the per-project notification policy (#2119) the same way
 * every other per-project call site is, passing `recipient_project_id`.
 * @returns {number} How many were enqueued.
 */
function _operatorResolved() {
  const placeholders = RESOLVED_EXCHANGE_STATES.map(() => '?').join(',');
  const rows = store.getDb().prepare(
    'SELECT x.exchange_id, x.recipient_project_id FROM bridge_outbound o '
    + "JOIN medusa_exchanges x ON x.exchange_id = substr(o.idem_key, length('notify:operator-needed:exchange:') + 1) "
    + "WHERE o.state = 'delivered' AND o.idem_key LIKE 'notify:operator-needed:exchange:%' "
    + `AND x.state IN (${placeholders})`
  ).all(...RESOLVED_EXCHANGE_STATES);
  let made = 0;
  for (const row of rows) {
    const values = { project: _projectName(row.recipient_project_id), exchangeId: row.exchange_id };
    if (_emit('operator-resolved', `exchange:${row.exchange_id}`, values, row.recipient_project_id)) made += 1;
  }
  return made;
}

/**
 * The key a silent-lane notice is enqueued under: the fact that caused it.
 * @param {number} factId - A `workload_nudge_facts` row id.
 * @returns {string}
 */
function _laneSilentKey(factId) {
  return `notify:lane-silent:nudge-fact:${factId}`;
}

/**
 * Whole minutes of silence a nudge fact recorded, or null when its detail
 * does not say. The detail is the monitor's own JSON; a row that carries
 * anything else is shown without a number rather than guessed at.
 * @param {string|null} detailJson - The fact's `detail_json`.
 * @returns {number|null}
 */
function _silentMinutes(detailJson) {
  let detail = null;
  try {
    detail = JSON.parse(detailJson);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  const seconds = detail && typeof detail === 'object' ? detail.silentSeconds : null;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds / 60) : null;
}

/**
 * `lane-silent`: the workload nudge monitor escalated a lane's expired report
 * and had no coordinator to tell, so it recorded the escalation on the
 * operator route. Bound to that fact. An escalation that reached a
 * coordinator, and the row saying a coordinator could not be reached, are
 * other rows and raise nothing.
 * @param {string} since - Earliest fact time considered.
 * @returns {number} How many were enqueued.
 */
function _laneSilent(since) {
  let made = 0;
  let after = null;
  for (;;) {
    const page = store.workloadNudgeFacts.listOperatorEscalations({ since, after });
    for (const row of page.rows) {
      const values = { project: _projectName(row.project_id), minutes: _silentMinutes(row.detail_json), why: row.code };
      if (_emit('lane-silent', _laneSilentKey(row.fact_id).slice('notify:lane-silent:'.length), values, row.project_id)) made += 1;
    }
    if (!page.more) return made;
    const last = page.rows[page.rows.length - 1];
    after = { createdAt: last.created_at, factId: last.fact_id };
  }
}

/**
 * What became of the notice for one operator-route fact: the state of its
 * item in the outbound queue (`ready`, `blocked`, `delivered` or `dropped`),
 * or null when no notice was ever enqueued for it. Only `delivered` means the
 * helper took it and reported it posted.
 * @param {number} factId - A `workload_nudge_facts` row id.
 * @returns {string|null}
 */
function laneSilentNotice(factId) {
  const row = store.getDb().prepare('SELECT state FROM bridge_outbound WHERE idem_key = ?').get(_laneSilentKey(factId));
  return row ? row.state : null;
}

// ── decision-waiting (#3833 Car 1) ──

/**
 * A dynamic label as a Discord message may carry it: filtered to
 * {@link DISCORD_SAFE_RE} after {@link _clean}'s control-character strip,
 * whitespace collapsed, bounded. `@everyone`, `<@123>`, `<@&role>` and
 * `[text](url)` all lose the characters Discord needs to act on them.
 * @param {*} text - Anything; a non-string or an empty result yields the fallback.
 * @param {string} fallback - Shown when nothing safe remains.
 * @returns {string}
 */
function _discordSafe(text, fallback) {
  if (typeof text !== 'string') return fallback;
  const safe = _clean(text).replace(DISCORD_SAFE_RE, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  return safe || fallback;
}

/**
 * The canonical role a requesting project holds, from server records only:
 * its active Operator-granted coordinator role, else `lane`. A closed set of
 * three words; nothing a caller typed reaches a notice through this.
 * @param {number} projectId
 * @returns {('architect'|'project-manager'|'lane')}
 */
function _canonicalRole(projectId) {
  const role = store.coordinatorRoles.getActiveForProject(projectId);
  if (role && role.role === 'architect') return 'architect';
  if (role && role.role === 'project-manager') return 'project-manager';
  return 'lane';
}

/**
 * The HTTPS origin a notice may point the operator at, from configuration
 * alone, or null when none is established. In order: `publicDomain`, then the
 * canonical configured tailnet host (`lib/host-inventory.js#resolveTailnetHost`,
 * the name the certificate and the served-Host allowlist carry). Both must
 * read as a hostname, never an IP literal or a loopback spelling. The port is
 * the configured HTTPS port: Caddy's under `ingressMode: caddy`, else the
 * server's own, only when it serves HTTPS itself and listens beyond this
 * machine (`lib/bind-policy.js`, #3902). `tailscaleMode` is not evidence of
 * that: it changes the name the server advertises, never what it binds. A
 * direct install on plain HTTP or loopback only, or any install with no
 * configured host, gets no link — a request's Host header is never consulted,
 * and nothing from a prompt or a caller is.
 * @param {object} [config] - The saved config; loaded when omitted.
 * @returns {string|null} An `https://host:port` origin, or null.
 */
function _dashboardOrigin(config) {
  const cfg = config || store.config.load();
  // The CONFIGURED tailnet name only (`caddyTailnetHost`): an observation is
  // passed in empty so nothing is probed, and a merely detected name — which
  // under drift is the one the server refuses — is never used.
  const tailnet = hostInventory.resolveTailnetHost(cfg, { host: null, reason: 'not observed: configuration only' });
  const candidates = [cfg.publicDomain, tailnet.source === 'configured' ? tailnet.host : null];
  const host = candidates.find((h) => typeof h === 'string' && HOSTNAME_RE.test(h)
    && !/^(localhost|127\.|0\.0\.0\.0|\[?::1\]?)/i.test(h) && !/^\d+\.\d+\.\d+\.\d+$/.test(h) && !/\.(local|localhost)$/i.test(h));
  if (!host) return null;
  let port;
  if (cfg.ingressMode === 'caddy') port = cfg.caddyHttpsPort || store.DEFAULT_CONFIG.caddyHttpsPort;
  else if (httpsSetup.effectiveServerProtocol(cfg) === 'https' && bindPolicy.describeBindState(cfg).wide) port = httpsSetup.effectiveServerPort(cfg);
  else return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return composeAdvertisedOrigin(host.toLowerCase(), port, 'https');
}

/**
 * The one-time cutover floor (see {@link DECISION_NOTICE_CUTOVER_AT}): the
 * stored instant, or, on the first pass this build makes with the bridge on,
 * the current instant written durably and returned. A pass that writes the
 * floor announces nothing older than itself, which is everything that
 * already exists at that moment.
 * @returns {string}
 */
function _decisionCutover() {
  const stored = bridgeStore.settings.get(DECISION_NOTICE_CUTOVER_AT);
  if (stored) return stored;
  const now = _deps.now();
  bridgeStore.settings.set(DECISION_NOTICE_CUTOVER_AT, now);
  return now;
}

/**
 * The words a notice may use for a decision's authority class (#3910): a
 * closed set this module owns, so nothing a session typed can reach Discord
 * through the class. `human` is the Operator's own class and names nothing;
 * a class outside the set reads as "another role".
 */
const DECISION_AUTHORITY_WORDS = Object.freeze({
  architect: 'the Architect', pm: 'the PM', 'role-based': 'a role', 'autonomous-within-lease': 'a lease'
});

/**
 * @param {string|null|undefined} requiredAuthority - The class the canonical reader reports.
 * @returns {string|null} The word for a non-`human` class, or null for `human`/absent.
 */
function _decisionAuthorityWord(requiredAuthority) {
  if (!requiredAuthority || requiredAuthority === 'human') return null;
  return DECISION_AUTHORITY_WORDS[requiredAuthority] || 'another role';
}

/**
 * `decision-waiting` (#3833 Car 1): a project's session raised an interactive
 * decision (`lib/decision-routing.js`) and it is still waiting. Bound to the
 * decision, so each is announced at most once and a restart cannot repeat
 * it. Every authority class is announced (#3910, Architect ruling W8-4):
 * only the Operator can answer a decision today, and since #3910 the
 * dashboard lists every waiting decision under "Waiting on: YOU" with its
 * class, so the notice and the panel name the same set; a non-`human` class
 * is named in the notice from a fixed set of words (`DECISION_AUTHORITY_WORDS`),
 * never from the row. Candidates are the `decision_requests` rows created at
 * or after both the bridge's enable floor and the one-time cutover floor;
 * each is then re-read
 * through `decision-routing`'s own reader immediately before enqueue, which
 * applies the lazy expiry and launch-supersession transitions, so a row that
 * has been answered, expired or superseded by then emits nothing.
 * An opted-out project is never paged, and the per-project notification
 * policy for `decision-waiting` is honoured by `_emit`. No prose from the
 * decision — prompt, choices, recommendation, gate, answer — is read into
 * the values at all.
 * @param {string} since - The bridge's enable floor.
 * @returns {number} How many were enqueued.
 */
function _decisionWaiting(since) {
  // The floor is about time, not about whether any decision has ever been
  // raised: it is recorded on the first pass whatever the tables hold.
  const cutover = _decisionCutover();
  const db = store.getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decision_requests'").get()) return 0;
  const floor = cutover > since ? cutover : since;
  const rows = db.prepare(
    "SELECT decision_id, project_id FROM decision_requests WHERE state = 'waiting_decision' AND created_at >= ? ORDER BY created_at, decision_id"
  ).all(floor);
  if (rows.length === 0) return 0;
  const decisionRouting = require('./decision-routing');
  const origin = _dashboardOrigin();
  const link = origin ? `${origin}/` : null;
  let made = 0;
  for (const row of rows) {
    if (bridgeStore.optouts.has(row.project_id)) continue;
    if (!DECISION_ID_RE.test(row.decision_id)) continue;
    // Re-read right before enqueue: the canonical reader applies expiry and
    // supersession, so only a decision that is live NOW is announced.
    const live = decisionRouting.getDecisionRequest(row.decision_id);
    if (!live || live.state !== 'waiting_decision') continue;
    const values = {
      project: _discordSafe(_projectName(row.project_id), 'a project'),
      role: _canonicalRole(row.project_id),
      decisionId: row.decision_id,
      raisedAt: live.createdAt,
      age: _howLong(_minutesBetween(live.createdAt, _deps.now())),
      deadlineAt: live.deadlineAt,
      link,
      // The class as the re-read reports it; `human` is the Operator's own and names nothing.
      authority: _decisionAuthorityWord(live.requiredAuthority)
    };
    if (_emit('decision-waiting', `decision:${row.decision_id}`, values, row.project_id)) made += 1;
  }
  return made;
}

/** Lane readings that are evidence a lane is not finished and clear. */
const BUSY = Object.freeze(new Set(['WORKING', 'WAITING', 'BLOCKED', 'HELD', 'STOPPED']));

/**
 * What the fleet's lanes say right now.
 *
 * - `idle`: a non-empty fleet in which every lane is at a known launch with a
 *   current receipt and reads `AVAILABLE`, which the lane composition gives
 *   only to a fresh `complete`, `safe-to-clear` receipt of the live launch
 *   with the engine at rest.
 * - `busy`: there is evidence it is not idle. A lane is working, waiting,
 *   blocked, held or stopped, or there are no lanes at all.
 * - `unknown`: neither. A lane's engine has not been observed at rest yet (as
 *   after a server start), an observation lapsed, or a receipt went stale.
 *
 * The three are kept apart because they mean different things for an
 * episode. Only `idle` can begin one: not knowing is not idle. Only `busy`,
 * or a change of members, can end one: not knowing is not evidence that
 * anything changed.
 * @returns {{reading: ('idle'|'busy'|'unknown'), members: string}} `members`
 *   is the fleet's lanes as sorted `session:launch`, whatever they read.
 */
function _fleetReading() {
  const lanes = _deps.lanes();
  if (!Array.isArray(lanes)) return { reading: 'unknown', members: '' };
  if (lanes.length === 0) return { reading: 'busy', members: '' };
  const members = lanes.map((l) => `${l && l.sessionId}:${l && l.launchId}`).sort().join('\n');
  if (lanes.some((l) => l && BUSY.has(l.availability))) return { reading: 'busy', members };
  const idle = lanes.every((l) => l && l.availability === 'AVAILABLE' && l.launchId && Number.isInteger(l.receiptSeq));
  return { reading: idle ? 'idle' : 'unknown', members };
}

/**
 * The members of the last idle episode that was announced, as the digest its
 * notice was keyed by. The notice is the durable record of an episode: it
 * outlives the process, so an episode's identity survives a restart.
 * @returns {string|null}
 */
function _lastAnnouncedMembers() {
  const row = store.getDb().prepare(
    "SELECT idem_key FROM bridge_outbound WHERE kind = 'notification' AND notify_type = 'fleet-idle' ORDER BY outbound_id DESC LIMIT 1"
  ).get();
  return row ? row.idem_key.slice(row.idem_key.lastIndexOf(':') + 1) : null;
}

/**
 * `fleet-idle`: every live lane has finished and is clear.
 *
 * An episode is one spell of an idle fleet with the same members. It is
 * notified once, when it is seen to begin: the fleet read `idle` after there
 * was evidence it was not, or with different members. A lane that stays
 * finished and reports again is the same episode, and so is a spell in which
 * a reading lapsed and came back.
 *
 * The first reading that says anything, after this process starts or the
 * bridge is enabled, is taken as it is and not announced: an idle fleet found
 * then began its spell before anything here could see it. That is the
 * no-backlog rule for a condition, and while the server was down no lane
 * could have finished.
 * @param {string} enabledAt - When the bridge was last enabled.
 * @returns {number} 1 when a notification was enqueued, else 0.
 */
function _fleetIdle(enabledAt) {
  const now = _fleetReading();
  if (_state.primedFor !== enabledAt) {
    // Until a reading says something, there is nothing to take as the start.
    if (now.reading === 'unknown') return 0;
    _state.primedFor = enabledAt;
    _state.episode = now.reading === 'idle' ? now.members : null;
    _state.beginning = null;
    // The last episode announced is on record in its notice's key. Finding
    // the same members idle again after a start is that episode resumed.
    _state.resumed = now.reading === 'idle' && _lastAnnouncedMembers() === bridgeStore.digest(now.members).slice(0, 16);
    return 0;
  }
  if (_state.episode !== null) {
    // An open episode ends on evidence: a busy lane, or different members.
    const ended = now.reading === 'busy' || (now.members !== '' && now.members !== _state.episode);
    if (!ended) return 0;
    _state.episode = null;
    _state.resumed = false;
  }
  if (now.reading !== 'idle') {
    _state.beginning = null;
    return 0;
  }
  // One key for the episode, kept until its notice exists: a notice that
  // could not be enqueued is tried again under the same key, never a second one.
  if (!_state.beginning || _state.beginning.members !== now.members) {
    _state.beginning = { members: now.members, at: _deps.now() };
  }
  const lanes = now.members.split('\n').length;
  _emit('fleet-idle', `episode:${_state.beginning.at}:${bridgeStore.digest(now.members).slice(0, 16)}`, { lanes });
  _state.episode = now.members;
  _state.beginning = null;
  return 1;
}

/** What the key of a notice about the helper's connection is bound to: the outage, by when the helper said it began. */
const OUTAGE_BOUND = 'since:';

/**
 * The newest notice about the helper's connection, which is the record of
 * whether an outage is open. The queue outlives the process, so an outage's
 * identity survives a restart, as an idle episode's does.
 * @returns {{id: number, type: string, state: string, uncollected: boolean, began: string}|null}
 *   `began` is the outage's beginning as its notice was keyed. `uncollected`
 *   is whether it was let go because nobody collected it, which is not the
 *   same as being withdrawn. Null when there is no notice.
 */
function _lastOutageNotice() {
  const row = store.getDb().prepare(
    "SELECT outbound_id, notify_type, state, drop_code, idem_key FROM bridge_outbound WHERE kind = 'notification' "
    + "AND notify_type IN ('gateway-down','gateway-recovered') ORDER BY outbound_id DESC LIMIT 1"
  ).get();
  if (!row) return null;
  const uncollected = row.state === 'dropped' && row.drop_code === bridgeStore.EXPIRY_REASONS.uncollected;
  return { id: row.outbound_id, type: row.notify_type, state: row.state, uncollected, began: row.idem_key.slice(row.idem_key.indexOf(OUTAGE_BOUND) + OUTAGE_BOUND.length) };
}

/**
 * Whole minutes from one instant to another, or null when either is not a
 * time or the second is before the first.
 * @param {string} from - An ISO timestamp.
 * @param {string} to - An ISO timestamp.
 * @returns {number|null}
 */
function _minutesBetween(from, to) {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 60000) : null;
}

/**
 * `gateway-down` and `gateway-recovered`: the helper has had no connection to
 * Discord for {@link GATEWAY_DOWN_AFTER_MS}, and later has one again.
 *
 * One outage runs from its notice to the next reading that says connected,
 * and the queue's own rows are the record of it: while the newest of the two
 * types is a `gateway-down` the helper could still collect or has posted, an
 * outage is open. A reading of down then raises nothing more, whatever time
 * it carries, so a helper restarted in the middle of an outage is not
 * announced as a second one and a server restart cannot announce twice. A
 * reading of connected raises the one `gateway-recovered`.
 *
 * A `gateway-down` that was let go uncollected was never seen. Letting it go
 * ends that announcement, not the outage. It leaves no outage open, so no
 * recovery is announced for it. If the helper still reports the same outage
 * afterwards, it is announced again as a new notice, with the beginning it
 * always had: otherwise the helper that could not post for a week would come
 * back to an outage nobody is ever told of. The new notice is keyed by the
 * one that was let go, so there is one for each, and no more than one each
 * time the limit for an uncollected notice passes.
 *
 * A `gateway-down` somebody withdrew was a decision, and is final: it holds
 * no outage open either, and that outage is not announced again.
 *
 * The wait is counted from the latest of three times: when the helper says
 * the outage began, when this process first read it as down, and when the
 * bridge was enabled. A helper with a wrong clock, a server just started and
 * a bridge just enabled each cost a delay at most; none can raise a notice
 * for an outage this server has not watched for the whole wait.
 *
 * Only `down` and `connected` are evidence. A helper that polls slowly or is
 * backing off reads as not reported while it runs, so a missing or stale
 * report neither opens an outage nor closes one, and does not restart the
 * wait. A connection Discord refused is down like any other: its sentence
 * says it will not come back by itself.
 * @param {string} enabledAt - When the bridge was last enabled.
 * @returns {number} 1 when a notification was enqueued, else 0.
 */
function _gatewayOutage(enabledAt) {
  const now = _deps.discordReading();
  if (!now || (now.reading !== 'down' && now.reading !== 'connected')) return 0;
  const last = _lastOutageNotice();
  const open = Boolean(last) && last.type === 'gateway-down' && last.state !== 'dropped';
  if (now.reading === 'connected') {
    _state.downSeenAt = null;
    if (!open) return 0;
    const values = { since: now.since, minutes: _minutesBetween(last.began, now.since) };
    return _emit('gateway-recovered', `${OUTAGE_BOUND}${last.began}`, values) ? 1 : 0;
  }
  if (_state.downSeenAt === null) _state.downSeenAt = _deps.now();
  if (open) return 0;
  const from = Math.max(Date.parse(now.since), Date.parse(_state.downSeenAt), Date.parse(enabledAt));
  // A time that cannot be read makes this NaN, and the comparison false: no notice on a wait nobody can count.
  if (!(Date.parse(_deps.now()) - from >= GATEWAY_DOWN_AFTER_MS)) return 0;
  const values = { since: now.since, minutes: _minutesBetween(now.since, _deps.now()), state: now.state, fatalCloseCode: now.fatalCloseCode };
  const letGo = Boolean(last) && last.type === 'gateway-down' && last.uncollected && last.began === now.since;
  return _emit('gateway-down', `${letGo ? `again:${last.id}:` : ''}${OUTAGE_BOUND}${now.since}`, values) ? 1 : 0;
}

/**
 * One pass: enqueue a notification for every event that has none. Does
 * nothing while the bridge is disabled. Each kind is tried apart from the
 * others, and a failure is logged and left for the next pass.
 * @returns {{workBlocked: number, workUnblocked: number, operatorNeeded: number, operatorResolved: number, decisionWaiting: number, fleetIdle: number, laneSilent: number, gatewayOutage: number}}
 */
function reconcile() {
  const out = { workBlocked: 0, workUnblocked: 0, operatorNeeded: 0, operatorResolved: 0, decisionWaiting: 0, fleetIdle: 0, laneSilent: 0, gatewayOutage: 0 };
  if (!bridgeStore.settings.isEnabled()) return out;
  const since = _since();
  if (!since) {
    if (!_state.warnedNoEnableTime) {
      _state.warnedNoEnableTime = true;
      log.warn('Bridge is enabled with no recorded enable time — no notification will be raised until it is enabled again');
    }
    return out;
  }
  const attempt = (name, work) => {
    try {
      out[name] = work();
    } catch (err) {
      log.warn('Bridge notification pass failed for one kind', { kind: name, error: err.message });
    }
  };
  attempt('workBlocked', () => _workBlocked(since));
  attempt('workUnblocked', () => _workUnblocked(since));
  attempt('operatorNeeded', () => _operatorNeeded(since));
  attempt('operatorResolved', () => _operatorResolved());
  attempt('decisionWaiting', () => _decisionWaiting(since));
  attempt('fleetIdle', () => _fleetIdle(bridgeStore.settings.get(ENABLED_AT)));
  attempt('laneSilent', () => _laneSilent(since));
  attempt('gatewayOutage', () => _gatewayOutage(bridgeStore.settings.get(ENABLED_AT)));
  return out;
}

/**
 * Forget what this process has seen, of the fleet and of the helper's connection. For tests.
 * @returns {void}
 */
function _reset() {
  _state.episode = null;
  _state.beginning = null;
  _state.resumed = false;
  _state.primedFor = null;
  _state.warnedNoEnableTime = false;
  _state.downSeenAt = null;
}

module.exports = {
  ENABLED_AT, DECISION_NOTICE_CUTOVER_AT, DECISION_FOOTER, LOOKBACK_MS, GATEWAY_DOWN_AFTER_MS, TEMPLATES, LANE_SILENT, GATEWAY_REFUSED,
  setLaneReader, readLanes, reconcile, laneSilentNotice, _deps, _reset,
  /** The HTTPS origin a decision notice links to, from configuration alone, or null (see `_dashboardOrigin`). */
  dashboardOrigin: _dashboardOrigin,
  /** A dynamic label as a Discord message may carry it (see `_discordSafe`). */
  discordSafe: _discordSafe,
  /** An instant as the operator reads it: this host's local time with its zone (see `_when`). */
  when: _when,
  /** @returns {{open: boolean, resumed: boolean}} Whether an episode is open, and whether it was resumed from its notice after a start. */
  episode: () => ({ open: _state.episode !== null, resumed: _state.resumed })
};
