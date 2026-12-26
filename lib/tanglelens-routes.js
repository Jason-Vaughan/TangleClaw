'use strict';

/**
 * HTTP mount for the TangleLens grounded query API (#3428).
 *
 * Routes, all absent from the static public export:
 * `GET /api/v6/tanglelens/reports`,
 * `POST /api/v6/tanglelens/reports/load`,
 * `GET /api/v6/tanglelens/reports/:id/context`,
 * `POST /api/v6/tanglelens/query`,
 * `GET /api/v6/tanglelens/stage-state`,
 * `POST /api/v6/tanglelens/stage-state`,
 * `POST /api/v6/tanglelens/qa/session`,
 * `GET /qa/:code`,
 * `POST /api/v6/tanglelens/qa/:code/submit`,
 * `GET /api/v6/tanglelens/qa/queue`,
 * `POST /api/v6/tanglelens/qa/:questionId/moderate`.
 *
 * The reports come from the public site (`lib/tanglelens-reports.js`). Only a
 * signed-in operator starts a loading; the live-demo token and the audience
 * never do, and no question waits for one.
 *
 * The page and the submit route are the public door. They do not use the
 * operator guard. The dispatcher lets a phone through the session gate for
 * those two paths only; every other Q&A route still requires an operator or
 * the live-demo token. Submit does not write the stage relay.
 *
 * The stage pair is an in-memory relay for the audience window (#3430).
 * It keeps the latest public snapshot only. Speaker notes and talk-track
 * cues are not stored. A requested audience session copies its code and
 * open or closed status from the server session; the caller chooses only
 * a hidden, corner, or bumper QR mode. A requested spotlight is published
 * only when that id is an approved question, and the card is copied from
 * the stored draft. Nothing is written to disk.
 *
 * Browser EventSource cannot set a request header, so the event stream
 * admits only a signed-in operator (the session cookie `resolveAccess`
 * already understands). A live-demo token is accepted on JSON GET and POST
 * only. It is not a way to open the stream.
 *
 * A caller is admitted only as a signed-in operator (`resolveAccess` kind
 * `operator`) or by presenting the configured live-demo token in
 * `x-tangleclaw-live-demo`. The token is compared in constant time and an
 * empty configuration never matches.
 *
 * @module lib/tanglelens-routes
 */

const crypto = require('node:crypto');
const net = require('node:net');
const engine = require('./tanglelens-engine');
const qaStore = require('./tanglelens-qa');

/** A minted audience code: six characters, no ambiguous glyphs. */
const AUDIENCE_CODE = new RegExp(`^[${qaStore.ALPHABET}]{${qaStore.CODE_LENGTH}}$`);

/** Header a live-demo client presents. It is not a browser cookie. */
const LIVE_DEMO_HEADER = 'x-tangleclaw-live-demo';

/**
 * Constant-time match of a presented live-demo token.
 * A missing or short expected token never admits anyone.
 * @param {string} presented
 * @param {string} expected
 * @returns {boolean}
 */
function liveDemoTokenMatches(presented, expected) {
  if (typeof expected !== 'string' || expected.length < 16) return false;
  const given = Buffer.from(String(presented || ''));
  const want = Buffer.from(expected);
  if (given.length !== want.length) {
    crypto.timingSafeEqual(want, want);
    return false;
  }
  return crypto.timingSafeEqual(given, want);
}

/**
 * Whether this caller may read TangleLens.
 * @param {object} req - Request with `headers`. `resolveAccess` decides the operator.
 * @param {{resolveAccess: function(object): {kind?: string}, liveDemoToken?: string}} options
 * @returns {{ok: true, audience: string}|{ok: false, status: number, code: string, message: string}}
 */
function admitCaller(req, options) {
  const headers = (req && req.headers) || {};
  if (liveDemoTokenMatches(headers[LIVE_DEMO_HEADER], options.liveDemoToken || '')) {
    return { ok: true, audience: 'live-demo' };
  }
  let access = null;
  try {
    access = options.resolveAccess(req);
  } catch {
    access = null;
  }
  if (access && access.kind === 'operator') return { ok: true, audience: 'operator' };
  return {
    ok: false,
    status: 401,
    code: 'TANGLELENS_AUTH_REQUIRED',
    message: 'TangleLens report queries are limited to a signed-in operator or a configured live-demo client.'
  };
}

/**
 * Whether this caller may open the stage event stream.
 * Browser EventSource cannot send the live-demo header, so that token is
 * not an admission here. A signed-in operator is.
 * @param {object} req
 * @param {{resolveAccess: function(object): {kind?: string}}} options
 * @returns {{ok: true}|{ok: false, status: number, code: string, message: string}}
 */
function admitOperator(req, options) {
  let access = null;
  try {
    access = options.resolveAccess(req);
  } catch {
    access = null;
  }
  if (access && access.kind === 'operator') return { ok: true };
  return {
    ok: false,
    status: 401,
    code: 'TANGLELENS_SSE_OPERATOR_ONLY',
    message: 'The stage event stream is available to a signed-in operator. A live-demo token is accepted on JSON GET and POST only; browser EventSource cannot send it.'
  };
}

/**
 * Static-export targets that would publish this API. The list is empty when
 * none of the targets name TangleLens or its route prefix.
 * @param {Array<{name?: string, publicPath?: string, relativePath?: string}>} targets
 * @returns {object[]}
 */
function staticExportHits(targets) {
  const list = Array.isArray(targets) ? targets : [];
  return list.filter((target) => {
    const blob = `${target && target.name} ${target && target.publicPath} ${target && target.relativePath}`;
    return blob.includes('tanglelens') || blob.includes('/api/v6/tanglelens');
  });
}

/** Largest accepted stage POST, matching the query route's body cap. */
const STAGE_MAX_BODY_BYTES = 64 * 1024;

/** How many scenes, chart points, and citations one snapshot may carry. */
const STAGE_MAX_SCENES = 24;
const STAGE_MAX_POINTS = 32;
const STAGE_MAX_CITATIONS = 12;

/** Comment frame interval for a stage event stream. */
const STAGE_HEARTBEAT_MS = 15000;

/**
 * Minimum gap between report-tree signature walks. Requests inside this
 * window reuse the index already in memory, so a burst cannot multiply the
 * bounded walk.
 */
const SIGNATURE_REFRESH_MS = 1000;

/** Clock identity on a server snapshot. Clients do not get to choose it. */
const STAGE_WRITER_ID = 'tanglelens-relay';

/**
 * Highest revision or lamport the relay will emit. Lane D rejects
 * `Number.MAX_SAFE_INTEGER` itself, so the ceiling is one below it.
 */
const STAGE_CLOCK_MAX = Number.MAX_SAFE_INTEGER - 1;

/**
 * Non-global IPv4 ranges. Kept off the IPv6 list on purpose: Node matches an
 * IPv4 check against `::ffff:0:0/96`, so that mapped class would reject every
 * public IPv4 address if it lived on the same list.
 * @type {net.BlockList}
 */
const RELAY_BLOCKED_V4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['192.88.99.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
]) {
  RELAY_BLOCKED_V4.addSubnet(address, prefix, 'ipv4');
}

/**
 * Non-global IPv6 ranges. `::ffff:0:0/96` rejects every IPv4-mapped address,
 * including one whose embedded IPv4 is public. `::/96` rejects the older
 * IPv4-compatible form the same way, which `::` and `::1` alone do not.
 * `2001:20::/28` is not on this list: it is one of the globally reachable
 * exceptions inside the closed `2001::/23` assignment below.
 * @type {net.BlockList}
 */
const RELAY_BLOCKED_V6 = new net.BlockList();
for (const [address, prefix] of [
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
  ['2001:10::', 28],
  ['3fff::', 20],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2002::', 16],
  ['::', 96]
]) {
  RELAY_BLOCKED_V6.addSubnet(address, prefix, 'ipv6');
}

/**
 * `2001::/23` is closed. A host inside it is rejected unless it matches one
 * of the globally reachable rows Lane D keeps.
 * @type {net.BlockList}
 */
const RELAY_V6_2001_SLASH_23 = new net.BlockList();
RELAY_V6_2001_SLASH_23.addSubnet('2001::', 23, 'ipv6');

/**
 * Globally reachable exceptions inside `2001::/23`: the three Port Control
 * Protocol anycast addresses, `2001:3::/32`, `2001:4:112::/48`, ORCHIDv2
 * (`2001:20::/28`), and `2001:30::/28`.
 * @type {net.BlockList}
 */
const RELAY_V6_2001_EXCEPTIONS = new net.BlockList();
for (const [address, prefix] of [
  ['2001:1::1', 128],
  ['2001:1::2', 128],
  ['2001:1::3', 128],
  ['2001:3::', 32],
  ['2001:4:112::', 48],
  ['2001:20::', 28],
  ['2001:30::', 28]
]) {
  RELAY_V6_2001_EXCEPTIONS.addSubnet(address, prefix, 'ipv6');
}

/**
 * Clamp a caller string. Non-strings become empty.
 * @param {*} value
 * @param {number} max
 * @returns {string}
 */
function clip(value, max) {
  if (value == null || typeof value === 'object') return '';
  return String(value).slice(0, max);
}

/**
 * A finite number, or 0 when the caller did not send one.
 * @param {*} value
 * @returns {number}
 */
function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

/**
 * Whether a parsed host may be shown on the shared stage.
 * @param {string} hostname
 * @returns {boolean}
 */
function relayHostAllowed(hostname) {
  let host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) return false;
  const labels = host.split('.');
  if (labels[labels.length - 1] === 'local' || labels[labels.length - 1] === 'localhost') return false;
  if (host === 'localhost.localdomain') return false;
  if (host.startsWith('127.')) return false;
  const kind = net.isIP(host);
  if (kind === 4) return !RELAY_BLOCKED_V4.check(host, 'ipv4');
  if (kind === 6) {
    if (RELAY_V6_2001_EXCEPTIONS.check(host, 'ipv6')) return true;
    if (RELAY_BLOCKED_V6.check(host, 'ipv6')) return false;
    if (RELAY_V6_2001_SLASH_23.check(host, 'ipv6')) return false;
    return true;
  }
  return true;
}

/**
 * A citation URL safe to store on the relay. Credentials, non-global hosts,
 * and the query string and fragment are removed. Anything that is not a
 * public http(s) URL becomes empty.
 * @param {*} value
 * @returns {string}
 */
function publicHttpUrl(value) {
  let parsed;
  try {
    parsed = new URL(clip(value, 500));
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  if (!relayHostAllowed(parsed.hostname)) return '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.href;
}

/**
 * @param {*} point
 * @returns {{key: string, label: string, value: number}}
 */
function sanitizePoint(point) {
  return {
    key: clip(point && point.key, 80),
    label: clip(point && point.label, 200),
    value: finiteNumber(point && point.value)
  };
}

/**
 * @param {*} citation
 * @returns {{evidenceId: string, type: string, label: string, url: string}}
 */
function sanitizeCitation(citation) {
  return {
    evidenceId: clip(citation && citation.evidenceId, 120),
    type: clip(citation && citation.type, 40),
    label: clip(citation && citation.label, 200),
    url: publicHttpUrl(citation && citation.url)
  };
}

/**
 * @param {*} chart
 * @returns {object}
 */
function sanitizeChart(chart) {
  const source = chart && typeof chart === 'object' && !Array.isArray(chart) ? chart : {};
  const points = (list) => (Array.isArray(list) ? list.slice(0, STAGE_MAX_POINTS).map(sanitizePoint) : []);
  return {
    id: clip(source.id, 80),
    kind: source.kind === 'architecture' ? 'architecture' : 'bars',
    caption: clip(source.caption, 300),
    series: points(source.series),
    nodes: points(source.nodes)
  };
}

/**
 * One scene safe for the audience window. Notes and cues are not copied.
 * Caller prose may stay, for a demo reset, but it is always unverified and
 * uncited. A grounded answer is only the re-queried pushed answer.
 * @param {*} scene
 * @returns {object}
 */
function sanitizeScene(scene) {
  const source = scene && typeof scene === 'object' && !Array.isArray(scene) ? scene : {};
  return {
    id: clip(source.id, 80),
    title: clip(source.title, 200),
    headline: clip(source.headline, 300),
    chart: sanitizeChart(source.chart),
    answer: clip(source.answer, 2000),
    citations: [],
    epistemicStatus: 'unverified'
  };
}

/**
 * @param {*} spotlight
 * @returns {object|null}
 */
function sanitizeSpotlight(spotlight) {
  if (!spotlight || typeof spotlight !== 'object' || Array.isArray(spotlight)) return null;
  const key = clip(spotlight.key, 80);
  if (!key) return null;
  return {
    chartId: clip(spotlight.chartId, 80),
    key,
    caption: clip(spotlight.caption, 300)
  };
}

/**
 * A pushed answer. Caller prose, citations, and a caller badge are not
 * trusted. A `question` is answered from the index and may carry that
 * result's status and citations. Anything else is unverified and uncited.
 * @param {*} answer
 * @param {{evidence?: object[], reports?: object[]}} [index]
 * @returns {object|null}
 */
function sanitizePushedAnswer(answer, index) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  const sceneId = clip(answer.sceneId, 80);
  const question = clip(answer.question, 500);
  if (question && index) {
    const result = engine.query(index, {
      question,
      reportId: answer.reportId == null || answer.reportId === '' ? undefined : answer.reportId
    });
    if (result.ok) {
      const grounded = result.body.epistemicStatus !== 'unverified';
      return {
        text: clip(result.body.answerMarkdown, 2000),
        citations: grounded
          ? result.body.citations.slice(0, STAGE_MAX_CITATIONS).map(sanitizeCitation)
          : [],
        epistemicStatus: grounded ? result.body.epistemicStatus : 'unverified',
        sceneId
      };
    }
  }
  const text = clip(answer.text, 2000);
  if (!text) return null;
  return {
    text,
    citations: [],
    epistemicStatus: 'unverified',
    sceneId
  };
}

/** QR placements the audience window understands. Anything else stays hidden. */
const QA_QR_MODES = new Set(['hidden', 'corner', 'bumper']);

/**
 * The audience session a caller asked to publish.
 * The code and the open or closed status come from the server session.
 * The caller may choose only {@link QA_QR_MODES}. A missing session, a
 * session the server does not have, or a request that is not an object
 * becomes null. The report id and the public path are not stored.
 * @param {*} requested
 * @param {{sessionView?: function(): {code?: string, status?: string}|null}|null|undefined} qa
 * @returns {{code: string, qrMode: string, status: string}|null}
 */
function sanitizeQaSession(requested, qa) {
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) return null;
  if (!qa || typeof qa.sessionView !== 'function') return null;
  const live = qa.sessionView();
  if (!live || typeof live.code !== 'string' || !AUDIENCE_CODE.test(live.code)) return null;
  if (live.status !== 'open' && live.status !== 'closed') return null;
  return {
    code: live.code,
    qrMode: QA_QR_MODES.has(requested.qrMode) ? requested.qrMode : 'hidden',
    status: live.status
  };
}

/**
 * Chart highlight copied from the stored suggestion. A missing chart or key
 * is no highlight. The action name and caption are not part of the card.
 * @param {*} action
 * @returns {{chartId: string, key: string}|null}
 */
function chartHighlightFromStored(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
  const chartId = clip(action.targetChartId, 80);
  const key = clip(action.targetKey, 80);
  if (!chartId || !key) return null;
  return { chartId, key };
}

/**
 * One approved card, built from the queue the server holds.
 * The caller names an id. Pending, dismissed, unknown, and forged cards
 * are null. The question, name, answer, citations, and badge come from
 * the stored draft, and the answer is not stored under the draft field.
 * @param {*} requested
 * @param {{queue?: function(): {ok?: boolean, body?: {questions?: object[]}}}|null|undefined} qa
 * @returns {object|null}
 */
function sanitizeQaSpotlight(requested, qa) {
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) return null;
  const id = clip(requested.id, 80);
  if (!id || !qa || typeof qa.queue !== 'function') return null;
  const listed = qa.queue();
  if (!listed || listed.ok !== true || !listed.body || !Array.isArray(listed.body.questions)) return null;
  const item = listed.body.questions.find((row) => row && row.id === id);
  if (!item || item.status !== 'approved') return null;
  if (item.epistemicStatus !== 'verified' && item.epistemicStatus !== 'inferred') return null;
  const citations = Array.isArray(item.citations)
    ? item.citations.slice(0, STAGE_MAX_CITATIONS).map(sanitizeCitation)
    : [];
  if (citations.length === 0) return null;
  const answer = clip(item.draftAnswerMarkdown, 2000);
  const question = clip(item.question, 500);
  if (!answer || !question) return null;
  const spotlight = {
    status: 'approved',
    id: item.id
  };
  const name = clip(typeof item.participantName === 'string' ? item.participantName.trim() : '', 40);
  if (name) spotlight.participantName = name;
  spotlight.question = question;
  spotlight.answer = answer;
  spotlight.citations = citations;
  spotlight.epistemicStatus = item.epistemicStatus;
  spotlight.chartHighlight = chartHighlightFromStored(item.suggestedChartAction);
  return spotlight;
}

/**
 * The public stage snapshot. Caller revision, notes, and cues are dropped.
 * The server writes the clock after this returns. Audience Q&A fields are
 * taken from the server session and the approved queue, never from the
 * caller's copy of those facts.
 * @param {*} input
 * @param {{evidence?: object[], reports?: object[]}} [index]
 * @param {object|null} [qa] - Audience session whose queue backs the card.
 * @returns {object}
 */
function sanitizeStageState(input, index, qa) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const scenes = Array.isArray(source.scenes) ? source.scenes.slice(0, STAGE_MAX_SCENES).map(sanitizeScene) : [];
  let sceneIndex = Number.isFinite(Number(source.sceneIndex)) ? Math.floor(Number(source.sceneIndex)) : 0;
  if (sceneIndex < 0) sceneIndex = 0;
  if (scenes.length === 0) sceneIndex = 0;
  else if (sceneIndex >= scenes.length) sceneIndex = scenes.length - 1;
  return {
    sceneIndex,
    spotlight: sanitizeSpotlight(source.spotlight),
    pushedAnswer: sanitizePushedAnswer(source.pushedAnswer, index),
    scenes,
    qaSession: sanitizeQaSession(source.qaSession, qa),
    qaSpotlight: sanitizeQaSpotlight(source.qaSpotlight, qa)
  };
}

/**
 * The wrapper Lane D's `canonicalState` treats as a server snapshot.
 * `authoritative` and `canonical` are both set so a bounded snapshot
 * replaces the local one even when the local clock is ahead.
 * @param {{revision: number, state: object}|null} snapshot
 * @returns {object}
 */
function stageEnvelope(snapshot) {
  const state = snapshot ? snapshot.state : null;
  return {
    revision: snapshot ? snapshot.revision : 0,
    lamport: state ? state.lamport : 0,
    writerId: state ? state.writerId : STAGE_WRITER_ID,
    epoch: snapshot ? snapshot.epoch : 0,
    authoritative: true,
    canonical: true,
    state
  };
}

/**
 * One SSE frame. `data` is a single JSON line whose `state` is the snapshot.
 * @param {{revision: number, state: object}} snapshot
 * @returns {string}
 */
function stageFrame(snapshot) {
  return `event: stage\ndata: ${JSON.stringify(stageEnvelope(snapshot))}\n\n`;
}

/**
 * Whether this GET wants the event stream rather than one JSON snapshot.
 * @param {object} req
 * @returns {boolean}
 */
function wantsStageStream(req) {
  const headers = (req && req.headers) || {};
  const accept = headers.accept || headers.Accept || '';
  return String(accept).includes('text/event-stream');
}

/**
 * A caller-supplied start clock, or epoch 0 and revision 0. A value Lane D
 * would reject is ignored so the seam cannot emit it.
 * @param {{epoch?: number, revision?: number}} [start]
 * @returns {{epoch: number, revision: number}}
 */
/**
 * The caller's own clock, carried back on the relay's copy as `state.origin`
 * so a window can tell the relay's late copy of its own change from another
 * writer's (#3899). The relay's own clock and writer stamp are unchanged by
 * it. Absent without a writer id of 1 to 64 letters, digits, underscores or
 * hyphens (the class the window's own sanitizeWriterId mints, so the echo is
 * inert and byte-comparable with a minted id); the clock is bounded like the
 * server's by normalizeStageClock, an unusable one reading as epoch 0,
 * revision 0. Nothing else a caller writes reaches the audience through it.
 * @param {*} incoming - The caller's `state`
 * @returns {{epoch: number, revision: number, writerId: string}|null}
 */
function originClock(incoming) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return null;
  const writerId = incoming.writerId;
  if (typeof writerId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(writerId)) return null;
  const clock = normalizeStageClock({ epoch: incoming.epoch, revision: incoming.revision });
  return { epoch: clock.epoch, revision: clock.revision, writerId };
}

function normalizeStageClock(start) {
  if (!start || typeof start !== 'object') return { epoch: 0, revision: 0 };
  const epochOk = Number.isSafeInteger(start.epoch) && start.epoch >= 0 && start.epoch <= STAGE_CLOCK_MAX;
  const revisionOk = Number.isSafeInteger(start.revision) && start.revision >= 0 && start.revision <= STAGE_CLOCK_MAX;
  if (!epochOk || !revisionOk) return { epoch: 0, revision: 0 };
  return { epoch: start.epoch, revision: start.revision };
}

/**
 * Next server clock. A revision already at the ceiling Lane D accepts rolls
 * to the next epoch and starts again at 1, so neither field is ever
 * `Number.MAX_SAFE_INTEGER`.
 * @param {number} epoch
 * @param {number} revision
 * @returns {{epoch: number, revision: number}}
 */
function nextStageClock(epoch, revision) {
  let nextEpoch = epoch;
  let nextRevision = revision;
  if (nextRevision >= STAGE_CLOCK_MAX) {
    nextEpoch += 1;
    nextRevision = 0;
  }
  nextRevision += 1;
  return { epoch: nextEpoch, revision: nextRevision };
}

/**
 * Process-local stage relay. Each `register` call owns one.
 *
 * Without a `start` the clock begins at epoch 0 and the current time in
 * milliseconds, so it keeps rising when the server restarts. A window left
 * open still holds the last revision the old server sent and ignores anything
 * that is not above it. The first publish is above it as long as the old
 * server published at most once per millisecond since it started. The time is
 * not used as the epoch, because a window that only polls never moves to
 * another epoch.
 *
 * Setting the wall clock back does no harm unless it goes back past the old
 * server's start. An open window then ignores one more publish for every
 * millisecond beyond that start, so in practice it waits until it is reloaded.
 * The same happens after a rollback to a version whose relay starts at 0/0.
 * @param {{epoch: number, revision: number}} [start] - Last emitted clock, used as given. An invalid one means epoch 0, revision 0.
 * @param {object|null} [qa] - Audience session the snapshot's Q&A fields are read from.
 * @param {function(): number} [now] - Time in milliseconds, read once and only without a `start`. An unusable reading means epoch 0, revision 0.
 * @returns {{publish: function(object): object, current: function(): object|null, subscribe: function(function): function(): void}}
 */
function createStageRelay(start, qa, now = Date.now) {
  const seeded = normalizeStageClock(start === undefined ? { epoch: 0, revision: now() } : start);
  let epoch = seeded.epoch;
  let revision = seeded.revision;
  /** @type {{revision: number, epoch: number, state: object}|null} */
  let snapshot = null;
  const listeners = new Set();
  return {
    /**
     * Store a sanitized snapshot and tell listeners. The caller's revision,
     * lamport, writer, and epoch are ignored for the relay's clock; the
     * caller's own clock comes back as `state.origin` (#3899, see
     * originClock). The epoch starts at 0 and
     * advances when the revision is already at the highest value Lane D
     * accepts, so the envelope never carries `Number.MAX_SAFE_INTEGER`.
     * @param {object} incoming
     * @param {{evidence?: object[], reports?: object[]}} [index]
     * @returns {{revision: number, epoch: number, state: object}}
     */
    publish(incoming, index) {
      const next = nextStageClock(epoch, revision);
      epoch = next.epoch;
      revision = next.revision;
      const state = sanitizeStageState(incoming, index, qa);
      state.revision = revision;
      state.lamport = revision;
      state.epoch = epoch;
      state.writerId = STAGE_WRITER_ID;
      const origin = originClock(incoming);
      if (origin) state.origin = origin;
      snapshot = { revision, epoch, state };
      for (const listener of listeners) {
        try { listener(snapshot); } catch { /* one listener cannot fail the post */ }
      }
      return snapshot;
    },
    /**
     * @returns {{revision: number, state: object}|null}
     */
    current() {
      return snapshot;
    },
    /**
     * @param {function} listener
     * @returns {function(): void}
     */
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }
  };
}

/**
 * Serve the stage relay as `text/event-stream`. Sends the current snapshot,
 * then each later one, and a heartbeat comment. A completed GET request
 * emits `close` on the IncomingMessage while the response is still open,
 * so that event is not a reason to stop. The listener ends when the
 * response or its socket closes, aborts, or errors.
 * @param {object} req
 * @param {object} res
 * @param {ReturnType<typeof createStageRelay>} relay
 * @returns {void}
 */
function openStageStream(req, res, relay) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  let open = true;
  /**
   * @returns {void}
   */
  function cleanup() {
    if (!open) return;
    open = false;
    clearInterval(timer);
    unsubscribe();
  }
  /**
   * @param {string} chunk
   * @returns {void}
   */
  function write(chunk) {
    if (!open) return;
    try {
      res.write(chunk);
    } catch {
      cleanup();
    }
  }
  const unsubscribe = relay.subscribe((next) => write(stageFrame(next)));
  const timer = setInterval(() => write(': heartbeat\n\n'), STAGE_HEARTBEAT_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  const socket = (res && res.socket) || (req && req.socket);
  if (socket && typeof socket.on === 'function') socket.on('close', cleanup);
  if (req && typeof req.on === 'function') req.on('aborted', cleanup);
  if (typeof res.on === 'function') {
    res.on('close', cleanup);
    res.on('error', cleanup);
  }
  write(': stage stream\n\n');
  const current = relay.current();
  if (current) write(stageFrame(current));
}

/**
 * Index cache for one reports root. The tree is signed at most once per
 * `SIGNATURE_REFRESH_MS`. A changed signature rebuilds the index.
 * @param {string} reportsRoot
 * @param {string} repo
 * @returns {function(): {reports: object[], evidence: object[]}}
 */
function cachedIndex(reportsRoot, repo) {
  let signature = '';
  let index = { reports: [], evidence: [] };
  let checkedAt = 0;
  return () => {
    const now = Date.now();
    if (checkedAt !== 0 && now - checkedAt < SIGNATURE_REFRESH_MS) return index;
    checkedAt = now;
    const next = engine.treeSignature(reportsRoot);
    if (next !== signature) {
      index = engine.buildIndex(reportsRoot, { repo });
      signature = next;
    }
    return index;
  };
}

/**
 * Whether `pathname` is the public question page for one code.
 * A shorter or lower-case path is not this page, so it stays behind the gate.
 * @param {string} pathname
 * @returns {boolean}
 */
function isAudiencePagePath(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/qa/')) return false;
  const code = pathname.slice('/qa/'.length);
  return code.length === qaStore.CODE_LENGTH && AUDIENCE_CODE.test(code);
}

/**
 * Whether this request is the public door: the question page, or a submit to
 * one well-formed code. Operator session, queue, and moderation routes are not.
 * @param {string} method
 * @param {string} pathname
 * @returns {boolean}
 */
function isPublicAudienceRequest(method, pathname) {
  const verb = String(method || '').toUpperCase();
  if (verb === 'GET') return isAudiencePagePath(pathname);
  if (verb !== 'POST' || typeof pathname !== 'string') return false;
  const prefix = '/api/v6/tanglelens/qa/';
  const suffix = '/submit';
  if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) return false;
  const code = pathname.slice(prefix.length, pathname.length - suffix.length);
  return AUDIENCE_CODE.test(code);
}

/**
 * Whether this socket is the local reverse proxy.
 * Caddy connects from loopback. IPv4 loopback, IPv6 loopback, and an
 * IPv4-mapped loopback are the same peer. Any other peer is the client
 * itself, including a peer that sends a forwarded header.
 * @param {string} remoteAddress
 * @returns {boolean}
 */
function isTrustedProxyPeer(remoteAddress) {
  if (typeof remoteAddress !== 'string' || !remoteAddress) return false;
  const addr = remoteAddress.toLowerCase().replace(/^::ffff:/, '');
  return addr === '::1' || addr === '127.0.0.1' || addr.startsWith('127.');
}

/**
 * One forwarded client address, or empty when the header is not that.
 * A list, a repeated header, or a value that is not a single IP is empty
 * so it cannot be used as a new rate-limit bucket. An IPv4 address written
 * as an IPv4-mapped IPv6 address is that IPv4 address.
 * @param {unknown} value
 * @returns {string}
 */
function singleForwardedAddress(value) {
  if (Array.isArray(value) || typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(',')) return '';
  let host = trimmed;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (net.isIP(host) === 0) return '';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  if (mapped && net.isIP(mapped[1]) === 4) return mapped[1];
  return host.toLowerCase();
}

/**
 * The address a submit is counted against. It is never written on the question.
 * A direct peer keeps its socket address, so a forwarded header on that
 * socket cannot choose a bucket. Behind the local proxy the header is the
 * client Caddy recorded, and only when it is exactly one IP.
 * @param {object} req
 * @returns {string}
 */
function clientAddress(req) {
  const socket = req && (req.socket || req.connection);
  const peer = socket && typeof socket.remoteAddress === 'string' ? socket.remoteAddress : '';
  const socketKey = peer || 'unknown';
  if (!isTrustedProxyPeer(peer)) return socketKey;
  const headers = req && req.headers && typeof req.headers === 'object' ? req.headers : {};
  const keys = Object.keys(headers).filter((key) => key.toLowerCase() === 'x-forwarded-for');
  if (keys.length !== 1) return socketKey;
  return singleForwardedAddress(headers[keys[0]]) || socketKey;
}

/**
 * Escape text that is placed in HTML. Codes are from a closed alphabet; this
 * still runs so a future caller cannot treat the page as a template.
 * @param {string} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

/**
 * The mobile question page, or the closed and unknown documents.
 * Neither refusal document contains a form or a link. The open document posts
 * only to this code's submit route. A browser cannot send JSON from a plain
 * form, and a browser write on `/api/` must declare JSON, so the page submits
 * with `fetch` to that same action and nowhere else.
 * @param {string} code
 * @param {'open'|'closed'|'unknown'} kind
 * @returns {string}
 */
function renderAudiencePage(code, kind) {
  if (kind !== 'open') {
    const sentence = kind === 'closed'
      ? 'This question session is closed.'
      : 'This question code is not active.';
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${kind === 'closed' ? 'Closed' : 'Not active'}</title>
</head>
<body><p>${sentence}</p></body>
</html>`;
  }
  const action = `/api/v6/tanglelens/qa/${escapeHtml(code)}/submit`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ask</title>
<style>
  body { font: 18px/1.4 system-ui, sans-serif; margin: 1rem; }
  label { display: block; margin: 0.75rem 0; }
  input[name="participantName"], textarea { width: 100%; font: inherit; box-sizing: border-box; }
  .company { position: absolute; left: -10000px; width: 1px; height: 1px; overflow: hidden; }
  button { font: inherit; padding: 0.6rem 1rem; }
</style>
</head>
<body>
<form method="post" action="${action}">
<label>Name, optional <input name="participantName" maxlength="${qaStore.NAME_MAX}" autocomplete="nickname"></label>
<label>Question <textarea name="question" maxlength="${qaStore.QUESTION_MAX}" minlength="1" required></textarea></label>
<label class="company">Company <input name="company" tabindex="-1" autocomplete="off"></label>
<button type="submit">Send</button>
</form>
<p id="qa-note"></p>
<script>
(function () {
  var form = document.querySelector('form');
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var data = new FormData(form);
    var note = document.getElementById('qa-note');
    fetch(form.getAttribute('action'), {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        participantName: String(data.get('participantName') || ''),
        question: String(data.get('question') || ''),
        company: String(data.get('company') || '')
      })
    }).then(function (response) {
      if (response.status === 202) {
        note.textContent = 'Received.';
        form.reset();
        return;
      }
      return response.json().then(function (body) {
        note.textContent = (body && body.error) || 'Not received.';
      });
    }).catch(function () {
      note.textContent = 'Not received.';
    });
  });
}());
</script>
</body>
</html>`;
}

/**
 * Send the question page. The test harness has no `writeHead`; a real response does.
 * @param {object} res
 * @param {number} status
 * @param {string} html
 * @returns {void}
 */
function sendHtml(res, status, html) {
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; "
      + "script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; "
      + "base-uri 'none'; frame-ancestors 'none'"
  };
  if (res && typeof res.writeHead === 'function' && typeof res.end === 'function') {
    res.writeHead(status, headers);
    res.end(html);
    return;
  }
  res.status = status;
  res.body = html;
  res.headers = Object.assign({}, res.headers, headers);
}

/**
 * Set one response header without assuming a real `ServerResponse`.
 * @param {object} res
 * @param {string} name
 * @param {string} value
 * @returns {void}
 */
function replyHeader(res, name, value) {
  if (res && typeof res.setHeader === 'function') res.setHeader(name, value);
  if (res) {
    res.headers = res.headers || {};
    res.headers[name] = value;
  }
}

/**
 * Write a Q&A result. `Retry-After` is a header, never a body field.
 * @param {function} jsonResponse
 * @param {function} errorResponse
 * @param {object} res
 * @param {object} result
 * @returns {void}
 */
function sendQaResult(jsonResponse, errorResponse, res, result) {
  if (!result.ok) {
    if (result.retryAfter) replyHeader(res, 'Retry-After', String(result.retryAfter));
    errorResponse(res, result.status, result.message, result.code);
    return;
  }
  jsonResponse(res, result.status, result.body);
}

/**
 * Register the TangleLens routes on the shared kernel.
 * @param {object} options
 * @param {function} options.route - `lib/routes/_kernel.js#route`
 * @param {function} options.jsonResponse
 * @param {function} options.errorResponse
 * @param {function} options.resolveAccess - Returns `{kind: 'operator'}` for an admitted operator.
 * @param {object} [options.published] - The published reports, from `createPublishedReports`. Production passes it.
 * @param {string} [options.reportsRoot] - Without `published`: a directory of sprint-report artifacts.
 * @param {string} [options.liveDemoToken] - Shared secret for live-demo clients. Empty disables that path.
 * @param {string} [options.repo] - `owner/name` used in citation URLs.
 * @param {{epoch: number, revision: number}} [options.stageClock] - Last emitted relay clock, used as given. Production omits it, so the relay starts from `stageNow`.
 * @param {function(): number} [options.stageNow] - Milliseconds the relay clock starts from when `stageClock` is omitted. Production omits it and gets `Date.now`.
 * @param {function(): number} [options.qaNow] - Clock for the submit budget. Production omits it.
 * @param {function(number, number): number} [options.qaRandomInt] - Code source. Production uses `crypto.randomInt`.
 * @param {function(): string} [options.qaNextId] - Question ids. Production omits it.
 * @param {function(object, object): object} [options.qaQuery] - Replacement for `engine.query`. Production omits it.
 * @param {number} [options.qaMaxAddresses] - Address buckets kept by audience Q&A. Production omits it.
 * @param {number} [options.qaMaxQuestions] - Questions stored on one audience session. Production omits it.
 * @param {number} [options.qaMaxCitations] - Citations stored on one draft. Production omits it.
 * @param {number} [options.qaDraftMax] - Stored draft length. Production omits it.
 * @param {function({addresses: number, questions: number}): void} [options.qaOnBound] - In-memory size observer. Production omits it.
 * @returns {void}
 */
function register(options) {
  const jsonResponse = options.jsonResponse;
  const errorResponse = options.errorResponse;
  const { published } = options;
  // The first use reads the kept copy from disk, while the server goes on. It asks no site.
  const current = published
    ? () => { published.restore(); return published.index(); }
    : cachedIndex(options.reportsRoot, options.repo);
  const qa = qaStore.createAudienceQa({
    now: options.qaNow,
    randomInt: options.qaRandomInt,
    nextId: options.qaNextId,
    publicUrl: publicHttpUrl,
    maxAddresses: options.qaMaxAddresses,
    maxQuestions: options.qaMaxQuestions,
    maxCitations: options.qaMaxCitations,
    draftMax: options.qaDraftMax,
    onBound: options.qaOnBound,
    query: (request) => (typeof options.qaQuery === 'function'
      ? options.qaQuery(current(), request)
      : engine.query(current(), request))
  });
  const stage = createStageRelay(options.stageClock, qa, options.stageNow);
  const guard = (req, res) => {
    const verdict = admitCaller(req, options);
    if (verdict.ok) return true;
    errorResponse(res, verdict.status, verdict.message, verdict.code);
    return false;
  };
  /**
   * Answer a request that names no indexed report. Without any report it says
   * why there is none.
   * @param {object} res
   * @returns {void}
   */
  const refuseReport = (res) => {
    if (published && current().reports.length === 0) {
      errorResponse(res, 503, published.status().message, 'REPORTS_NOT_LOADED');
      return;
    }
    errorResponse(res, 404, 'No indexed report with that id', 'REPORT_NOT_FOUND');
  };
  options.route('GET', '/api/v6/tanglelens/reports', (req, res) => {
    if (!guard(req, res)) return;
    const index = current();
    jsonResponse(res, 200, published ? { reports: index.reports, source: published.status() } : { reports: index.reports });
  });
  options.route('POST', '/api/v6/tanglelens/reports/load', (req, res, _params, body) => {
    if (!admitOperator(req, options).ok) {
      errorResponse(res, 401, 'Only a signed-in operator can load the published reports.', 'TANGLELENS_OPERATOR_ONLY');
      return;
    }
    if (!published) {
      errorResponse(res, 404, 'This server has no published reports to load.', 'REPORTS_NOT_PUBLISHED');
      return;
    }
    // Answered at once; the page asks GET /reports until the loading has ended.
    published.load({ auto: Boolean(body && body.auto === true) });
    jsonResponse(res, 202, { source: published.status() });
  }, { maxBodySize: 1024 });
  options.route('GET', '/api/v6/tanglelens/reports/:id/context', (req, res, params) => {
    if (!guard(req, res)) return;
    const context = engine.reportContext(current(), params.id);
    if (!context) {
      refuseReport(res);
      return;
    }
    jsonResponse(res, 200, context);
  });
  options.route('POST', '/api/v6/tanglelens/query', (req, res, _params, body) => {
    if (!guard(req, res)) return;
    if (published && current().reports.length === 0) {
      refuseReport(res);
      return;
    }
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const result = engine.query(current(), payload);
    if (!result.ok) {
      errorResponse(res, result.status, result.message, result.code);
      return;
    }
    jsonResponse(res, 200, result.body);
  }, { maxBodySize: 64 * 1024 });
  options.route('GET', '/api/v6/tanglelens/stage-state', (req, res) => {
    if (wantsStageStream(req)) {
      const verdict = admitOperator(req, options);
      if (!verdict.ok) {
        errorResponse(res, verdict.status, verdict.message, verdict.code);
        return;
      }
      openStageStream(req, res, stage);
      return;
    }
    if (!guard(req, res)) return;
    jsonResponse(res, 200, stageEnvelope(stage.current()));
  });
  options.route('POST', '/api/v6/tanglelens/stage-state', (req, res, _params, body) => {
    if (!guard(req, res)) return;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
      errorResponse(res, 400, 'stage state must be an object', 'STAGE_INVALID');
      return;
    }
    let measured = 0;
    try {
      measured = Buffer.byteLength(JSON.stringify(body));
    } catch {
      errorResponse(res, 400, 'stage state must be an object', 'STAGE_INVALID');
      return;
    }
    if (measured > STAGE_MAX_BODY_BYTES) {
      errorResponse(res, 413, 'stage state exceeds the size limit', 'STAGE_TOO_LARGE');
      return;
    }
    jsonResponse(res, 200, stageEnvelope(stage.publish(body.state, current())));
  }, { maxBodySize: STAGE_MAX_BODY_BYTES });
  options.route('POST', '/api/v6/tanglelens/qa/session', (req, res, _params, body) => {
    if (!guard(req, res)) return;
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (payload.action === 'create') {
      if (typeof payload.reportId !== 'string' || payload.reportId.trim() === '') {
        errorResponse(res, 400, 'create requires a reportId.', 'REPORT_REQUIRED');
        return;
      }
      const context = engine.reportContext(current(), payload.reportId);
      if (!context) {
        refuseReport(res);
        return;
      }
      sendQaResult(jsonResponse, errorResponse, res, qa.create(context.id));
      return;
    }
    if (payload.action === 'rotate') {
      sendQaResult(jsonResponse, errorResponse, res, qa.rotate());
      return;
    }
    if (payload.action === 'close') {
      sendQaResult(jsonResponse, errorResponse, res, qa.close());
      return;
    }
    errorResponse(res, 400, 'action must be create, rotate, or close.', 'ACTION_INVALID');
  }, { maxBodySize: 4096 });
  options.route('GET', '/qa/:code', (_req, res, params) => {
    const view = qa.pageFor(params.code);
    sendHtml(res, view.status, renderAudiencePage(params.code, view.kind));
  });
  options.route('POST', '/api/v6/tanglelens/qa/:code/submit', (req, res, params, body) => {
    sendQaResult(jsonResponse, errorResponse, res, qa.submit(params.code, body, clientAddress(req)));
  }, { maxBodySize: 4096 });
  options.route('GET', '/api/v6/tanglelens/qa/queue', (req, res) => {
    if (!guard(req, res)) return;
    sendQaResult(jsonResponse, errorResponse, res, qa.queue());
  });
  options.route('POST', '/api/v6/tanglelens/qa/:questionId/moderate', (req, res, params, body) => {
    if (!guard(req, res)) return;
    sendQaResult(jsonResponse, errorResponse, res, qa.moderate(params.questionId, body));
  }, { maxBodySize: 8192 });
}

module.exports = {
  liveDemoTokenMatches,
  staticExportHits,
  publicHttpUrl,
  isAudiencePagePath,
  isPublicAudienceRequest,
  register
};
