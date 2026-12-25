'use strict';
/* TangleLens dual-monitor stage (#3430).
 *
 * ?tanglelens=presenter is the control deck on the presenter's display.
 * ?tanglelens=audience is the 16:9 canvas for a BetterDisplay virtual
 * screen or a second monitor. Any other URL leaves this file idle.
 *
 * The two windows share state on BroadcastChannel "tanglelens_stage".
 * Each publish also tries the server relay, which this wave does not own:
 *   POST /api/v6/tanglelens/stage-state   { state }
 *   GET  /api/v6/tanglelens/stage-state   { revision, state }
 *   EventSource on that same URL, event name "stage". The frame is the
 *   envelope (`authoritative` or `canonical`, an optional outer epoch, and
 *   `state`), not the nested state alone.
 * A successful POST body with `state` is applied. `authoritative: true` or
 * `canonical: true` adopts that tuple even when it does not win locally.
 * Inside one server epoch, a lower revision than the last adopted canonical
 * snapshot is ignored. A different epoch is adopted only from the first
 * trusted snapshot of the current client generation: the bootstrap GET, a
 * stage event on the open stream, or the poll after that stream drops. A
 * POST ack cannot establish a different epoch or change one already adopted.
 * Before the first trusted snapshot it may adopt only the epoch the client
 * has already applied, and that adopt does not close the generation. The
 * trusted read can still rebase. A callback from an older client generation
 * is ignored.
 * Dropping the stream starts a new generation
 * whose first trusted snapshot may rebase. A channel tuple may raise the
 * epoch by one.
 * A peer more than one epoch behind catches up only from an authoritative
 * relay envelope, not from BroadcastChannel. The terminal epoch is reserved
 * on every path, including an authoritative envelope, and so is the last
 * inner tuple of the epoch before it: a revision or lamport of CLOCK_MAX-1
 * there has no legal next publish. An authoritative envelope that
 * omits the epoch keeps the epoch already applied. A 404, a network error, or a missing
 * EventSource leaves the channel in charge. Incoming tuples are compared with the last applied
 * (epoch, revision, lamport, writerId), not the window's own writer id, so
 * three writers converge. A clock at Number.MAX_SAFE_INTEGER is rejected. A
 * local publish at the revision ceiling starts the next epoch at revision 1,
 * which peers holding the old ceiling still accept. An epoch that is not a
 * safe integer at or below that ceiling is ignored. Non-global IPv6
 * citations are stripped too, including multicast, documentation, and
 * benchmarking ranges. Speaker notes, talk-track cues, and non-public
 * citation URLs are never put on the wire. A public citation keeps its origin and path
 * only; the query string and fragment are removed before publish.
 * An approved audience question arrives as qaSpotlight, and the join code arrives
 * as qaSession. The card renders only when status is exactly "approved". The QR
 * image is only the same-origin /qa/:code URL, and the code is six characters from
 * ABCDEFGHJKLMNPQRSTUVWXYZ23456789. Operator notes, unapproved drafts, and
 * dashboard URLs are dropped before render or publish.
 */
(function (root) {
  const CHANNEL = 'tanglelens_stage';
  const RELAY_URL = '/api/v6/tanglelens/stage-state';
  // #3899 (W8-1b): how long after adopting a tuple from the peer channel an
  // older authoritative snapshot from the same writer is read as the relay
  // still catching up, rather than as the relay's correction.
  const RELAY_SETTLE_MS = 2000;
  // #3926 (W8-2): the first relay read is bounded; after this the window is
  // its own deck and says so.
  const FIRST_READ_TIMEOUT_MS = 8000;
  const BADGES = Object.freeze({
    verified: 'Verified',
    inferred: 'Inferred',
    unverified: 'Unverified'
  });
  const MAX_SCENES = 32;
  const MAX_POINTS = 40;
  const MAX_CITATIONS = 20;
  const MAX_TEXT = 2000;
  const MAX_LABEL = 200;
  const MAX_ID = 64;
  /** Highest revision or lamport a publish can store. The next integer is outside the safe range. */
  const CLOCK_MAX = Number.MAX_SAFE_INTEGER - 1;
  /** Highest epoch any path may store. CLOCK_MAX is reserved so one more rollover still fits. The last inner step of this epoch is reserved too. */
  const EPOCH_MAX = CLOCK_MAX - 1;

  /**
   * @param {unknown} value
   * @param {number} max
   * @returns {string}
   */
  function clip(value, max) {
    const text = value == null ? '' : String(value);
    return text.length > max ? text.slice(0, max) : text;
  }

  /**
   * @param {unknown} list
   * @param {number} max
   * @returns {unknown[]}
   */
  function take(list, max) {
    return Array.isArray(list) ? list.slice(0, max) : [];
  }

  /**
   * @param {unknown} value
   * @returns {number|null} A non-negative safe integer at or below the clock ceiling.
   */
  function safeInt(value) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > CLOCK_MAX) return null;
    return value;
  }

  /**
   * @param {unknown} value
   * @returns {string}
   */
  function sanitizeWriterId(value) {
    return clip(value, MAX_ID).replace(/[^a-zA-Z0-9_-]/g, '');
  }

  /**
   * @returns {string}
   */
  function mintWriterId() {
    return Math.random().toString(36).slice(2, 12);
  }

  /**
   * @param {number} value
   * @returns {boolean}
   */
  function isPrivateV4(value) {
    const n = value >>> 0;
    const lead = n >>> 24;
    const second = (n >>> 16) & 255;
    const third = (n >>> 8) & 255;
    if (lead === 0 || lead === 10 || lead === 127 || lead >= 224) return true;
    if (lead === 100 && second >= 64 && second <= 127) return true;
    if (lead === 169 && second === 254) return true;
    if (lead === 172 && second >= 16 && second <= 31) return true;
    if (lead === 192 && second === 0 && (third === 0 || third === 2)) return true;
    if (lead === 192 && second === 168) return true;
    if (lead === 192 && second === 88 && third === 99) return true;
    if (lead === 198 && (second === 18 || second === 19)) return true;
    if (lead === 198 && second === 51 && third === 100) return true;
    if (lead === 203 && second === 0 && third === 113) return true;
    return false;
  }

  /**
   * @param {string} host
   * @returns {number|null}
   */
  function ipv4ToInt(host) {
    const parts = host.split('.');
    if (parts.length !== 4) return null;
    if (!parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return null;
    return parts.reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0);
  }

  /**
   * @param {string} host - Hostname without brackets.
   * @returns {number[]|null}
   */
  function expandV6(host) {
    const halves = host.split('::');
    if (halves.length > 2) return null;
    /**
     * @param {string} part
     * @returns {string[]|null}
     */
    function groupsOf(part) {
      if (!part) return [];
      const groups = part.split(':');
      if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
      return groups;
    }
    const left = groupsOf(halves[0]);
    const right = halves.length === 2 ? groupsOf(halves[1]) : [];
    if (!left || !right) return null;
    if (halves.length === 1) return left.length === 8 ? left.map((group) => parseInt(group, 16)) : null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return left.concat(Array(missing).fill('0'), right).map((group) => parseInt(group, 16));
  }

  /**
   * IPv4-compatible, IPv4-mapped, 6to4, Teredo, and NAT64 embeddings.
   * @param {number[]} groups
   * @returns {boolean}
   */
  function isEmbeddedTransition(groups) {
    if (groups.slice(0, 6).every((group) => group === 0)) return true;
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return true;
    if (groups[0] === 0x2002) return true;
    if (groups[0] === 0x2001 && groups[1] === 0) return true;
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return true;
    return groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0);
  }

  /**
   * 2001::/23 is not globally reachable unless a more-specific IANA row says it is.
   * @param {number[]} groups
   * @returns {boolean}
   */
  function isClosedIetfAssignment(groups) {
    if (groups[0] !== 0x2001 || (groups[1] & 0xfe00) !== 0) return false;
    if (groups[1] === 1 && groups.slice(2, 7).every((group) => group === 0) && groups[7] >= 1 && groups[7] <= 3) return false;
    if (groups[1] === 3) return false;
    if (groups[1] === 4 && groups[2] === 0x0112) return false;
    if ((groups[1] & 0xfff0) === 0x0020) return false;
    if ((groups[1] & 0xfff0) === 0x0030) return false;
    return true;
  }

  /**
   * Transition forms, unique-local, link-local, and the other IPv6 ranges IANA
   * does not mark globally reachable.
   * @param {number[]} groups
   * @returns {boolean}
   */
  function isNonGlobalV6(groups) {
    if (isEmbeddedTransition(groups)) return true;
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    if ((groups[0] & 0xffc0) === 0xfec0) return true;
    if ((groups[0] & 0xff00) === 0xff00) return true;
    if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && (groups[3] === 0 || groups[3] === 1)) return true;
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
    if (groups[0] === 0x2001 && groups[1] === 2 && groups[2] === 0) return true;
    if (groups[0] === 0x3fff && (groups[1] & 0xf000) === 0) return true;
    if (groups[0] === 0x5f00) return true;
    if (isClosedIetfAssignment(groups)) return true;
    return (groups[0] & 0xe000) !== 0x2000;
  }

  /**
   * @param {string} host
   * @returns {boolean}
   */
  function isPrivateHost(host) {
    const v4 = ipv4ToInt(host);
    if (v4 != null) return isPrivateV4(v4);
    if (!host.includes(':')) return false;
    const groups = expandV6(host);
    if (!groups) return true;
    return isNonGlobalV6(groups);
  }

  /**
   * @param {string} search - `location.search`, with or without the leading `?`.
   * @returns {'presenter'|'audience'|''}
   */
  function readMode(search) {
    const params = new URLSearchParams(String(search || ''));
    const value = params.get('tanglelens');
    return value === 'presenter' || value === 'audience' ? value : '';
  }

  /**
   * @param {number} ms
   * @returns {string} `mm:ss`
   */
  function formatElapsed(ms) {
    const total = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
  }

  /**
   * Audience citations link only to public http(s) URLs. File, localhost,
   * link-local, and private addresses stay plain text so the shared screen
   * has no secret path. The same predicate strips those URLs before they
   * reach the channel or the relay.
   * @param {string} url
   * @returns {boolean}
   */
  function isPublicHttpUrl(url) {
    let parsed;
    try { parsed = new URL(String(url)); } catch (err) { return false; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    let host = parsed.hostname.toLowerCase();
    if (host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') host = host.slice(1, -1);
    while (host.endsWith('.')) host = host.slice(0, -1);
    if (!host || host === 'localhost' || host === 'localhost.localdomain' || host.endsWith('.localhost')) return false;
    if (host === 'local' || host.endsWith('.local')) return false;
    if (isPrivateHost(host)) return false;
    return true;
  }

  /**
   * Audience window URL: same origin and path, and only the audience query.
   * Other query parameters and any fragment are dropped.
   * @param {string} pageUrl
   * @returns {string}
   */
  function audienceUrl(pageUrl) {
    const url = new URL(pageUrl || '/', 'https://example.invalid');
    const path = url.pathname || '/';
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return path + '?tanglelens=audience';
    return url.origin + path + '?tanglelens=audience';
  }

  /**
   * @param {string} status
   * @returns {'verified'|'inferred'|'unverified'}
   */
  function knownStatus(status) {
    return Object.prototype.hasOwnProperty.call(BADGES, status) ? status : 'unverified';
  }

  /**
   * Demo scenes so the deck can open before a relay has report content.
   * Notes and cues exist only on this copy; {@link publicScenes} drops them.
   * @returns {object[]}
   */
  function demoScenes() {
    return [
      {
        id: 'open',
        title: 'TangleLens',
        headline: 'Grounded evidence on the shared screen',
        chart: {
          id: 'cars',
          kind: 'bars',
          caption: 'Demo chart. These are not live gate counts.',
          series: [
            { key: 'settled', label: 'Settled report', value: 1 },
            { key: 'open', label: 'Wave 1 cars', value: 3 }
          ]
        },
        answer: 'The audience window shows the scene, the chart, the answer, and the verification badge. It does not show speaker notes.',
        citations: [
          { evidenceId: 'issue-3430', type: 'issue', label: 'Issue #3430', url: 'https://github.com/Jason-Vaughan/TangleClaw/issues/3430' }
        ],
        epistemicStatus: 'unverified',
        notes: 'Share the audience window, not this one.',
        cues: ['Put the audience window on the virtual display.', 'Confirm notes are absent there.']
      },
      {
        id: 'path',
        title: 'From report to stage',
        headline: 'A citation has to name evidence the index actually holds',
        chart: {
          id: 'pipeline',
          kind: 'architecture',
          caption: 'Demo diagram. The query API is a separate car.',
          nodes: [
            { key: 'reports', label: 'Sprint reports' },
            { key: 'query', label: 'Grounded query' },
            { key: 'stage', label: 'Audience stage' }
          ]
        },
        answer: 'An answer on this stage is shown with its citations and a badge. A claim with no evidence id stays unverified.',
        citations: [
          { evidenceId: 'local-note', type: 'report_section', label: 'Local evidence note', url: 'file:///Users/operator/notes.md' }
        ],
        epistemicStatus: 'inferred',
        notes: 'Point at the badge when you say the answer is inferred, not verified.',
        cues: ['Spotlight the stage node.', 'Then push the prepared answer.']
      },
      {
        id: 'close',
        title: 'Close the screen',
        headline: 'Reset clears the spotlight and the pushed answer',
        chart: {
          id: 'close-chart',
          kind: 'bars',
          caption: 'Demo chart for the reset scene.',
          series: [{ key: 'canvas', label: 'Canvas', value: 1 }]
        },
        answer: 'Reset Stage Canvas drops the spotlight and any answer pushed during the talk. The scene list stays.',
        citations: [],
        epistemicStatus: 'verified',
        notes: 'Use reset before the next speaker, not the browser reload.',
        cues: ['Hit Reset Stage Canvas.', 'Leave the audience window open.']
      }
    ];
  }

  /**
   * Eight-scene Palo Alto meetup deck. Notes and cues stay on the presenter copy.
   * @returns {object[]}
   */
  function meetupPreset() {
    const issue = 'https://github.com/Jason-Vaughan/TangleClaw/issues/3433';
    return [
      {
        id: 'pa-open',
        title: 'Palo Alto',
        headline: 'TangleClaw at the AI Research Lab meetup',
        chart: {
          id: 'room',
          kind: 'bars',
          caption: 'Tonight is a live fleet on the shared screen.',
          series: [
            { key: 'room', label: 'Research lab', value: 1 },
            { key: 'engines', label: 'Engines on the desk', value: 5 }
          ]
        },
        answer: 'The audience screen shows the scene, the chart, and the answer. Speaker notes stay on the presenter deck.',
        citations: [{ evidenceId: 'issue-3433', type: 'issue', label: 'Issue #3433', url: issue }],
        epistemicStatus: 'unverified',
        notes: 'Welcome the room. Do not read this note to the audience.',
        cues: ['Confirm the audience window is on the 16:9 display.']
      },
      {
        id: 'pa-engines',
        title: 'Engines',
        headline: 'Five engines, one local-first fleet',
        chart: {
          id: 'engines',
          kind: 'architecture',
          caption: 'Claude, Codex, Grok, Antigravity, and Aider with Monad.',
          nodes: [
            { key: 'claude', label: 'Claude' },
            { key: 'codex', label: 'Codex' },
            { key: 'grok', label: 'Grok' },
            { key: 'antigravity', label: 'Antigravity' },
            { key: 'aider', label: 'Aider + Monad' }
          ]
        },
        answer: 'Each engine keeps its own session. TangleClaw is the control plane that assigns the work.',
        citations: [{ evidenceId: 'issue-3433', type: 'issue', label: 'Issue #3433', url: issue }],
        epistemicStatus: 'inferred',
        notes: 'Name the five engines, then point at the fleet rather than a single vendor.',
        cues: ['Spotlight Grok when this lane is the example.']
      },
      {
        id: 'pa-orchestration',
        title: 'Orchestration',
        headline: 'Lanes take a car, not the whole repository',
        chart: {
          id: 'lanes',
          kind: 'bars',
          caption: 'Wave 1 is three file-disjoint cars.',
          series: [
            { key: 'builder', label: 'Builder lanes', value: 3 },
            { key: 'review', label: 'Review lanes', value: 2 },
            { key: 'merge', label: 'Integrator', value: 1 }
          ]
        },
        answer: 'A car names its files before the branch exists. Another lane does not edit them.',
        citations: [],
        epistemicStatus: 'verified',
        notes: 'The exclusive-file rule is the point of this scene.',
        cues: ['Gesture at the three builder bars.']
      },
      {
        id: 'pa-rgate',
        title: 'R-Gate',
        headline: 'Prawduct R-Gate treats tests as contracts',
        chart: {
          id: 'rgate',
          kind: 'architecture',
          caption: 'Two reviewers report blocking, warning, and note counts.',
          nodes: [
            { key: 'tests', label: 'Tests' },
            { key: 'prr-a', label: 'PRR-A' },
            { key: 'prr-b', label: 'PRR-B' }
          ]
        },
        answer: 'A blocking finding stops the merge. The count is reported even when it is zero.',
        citations: [{ evidenceId: 'issue-3433', type: 'issue', label: 'Issue #3433', url: issue }],
        epistemicStatus: 'verified',
        notes: 'Do not describe a review you have not seen.',
        cues: ['Say blocking, warning, and note out loud.']
      },
      {
        id: 'pa-agate',
        title: 'A-Gate',
        headline: 'A-Gate checks the contract before the merge',
        chart: {
          id: 'agate',
          kind: 'bars',
          caption: 'Architecture, file ownership, and the release gate.',
          series: [
            { key: 'contract', label: 'Public contract', value: 1 },
            { key: 'files', label: 'File ownership', value: 1 },
            { key: 'gate3', label: 'Gate 3', value: 1 }
          ]
        },
        answer: 'The integrator merges only after A-Gate names the exact head. Squash is not the merge.',
        citations: [],
        epistemicStatus: 'verified',
        notes: 'Mention the true merge commit if someone asks how the release is cut.',
        cues: ['Leave the merge button alone.']
      },
      {
        id: 'pa-medusa',
        title: 'Medusa',
        headline: 'Medusa is the switchboard between lanes',
        chart: {
          id: 'medusa',
          kind: 'architecture',
          caption: 'A reply is owed until it is sent. Reading is not an acknowledgement.',
          nodes: [
            { key: 'inbox', label: 'Inbox' },
            { key: 'reply', label: 'Reply' },
            { key: 'ack', label: 'Acknowledge' }
          ]
        },
        answer: 'The sender stays blocked until the reply exists. The initiator closes the exchange.',
        citations: [],
        epistemicStatus: 'inferred',
        notes: 'This cue is not for the audience screen.',
        cues: ['Point at reply, then acknowledge.']
      },
      {
        id: 'pa-ask',
        title: 'Live Q&A',
        headline: 'Scan the code, then wait for an approved answer',
        chart: {
          id: 'ask',
          kind: 'bars',
          caption: 'Only an approved question is projected.',
          series: [
            { key: 'scan', label: 'Scan /qa', value: 1 },
            { key: 'review', label: 'Presenter review', value: 1 },
            { key: 'stage', label: 'Projected card', value: 1 }
          ]
        },
        answer: 'The phone page accepts a question. The stage shows it only after the presenter approves the curated answer.',
        citations: [{ evidenceId: 'issue-3433', type: 'issue', label: 'Issue #3433', url: issue }],
        epistemicStatus: 'unverified',
        notes: 'Open the QR corner before this scene. The draft answer is not public.',
        cues: ['Leave operator notes off the projected card.']
      },
      {
        id: 'pa-close',
        title: 'Close the room',
        headline: 'Reset the canvas and close the question code',
        chart: {
          id: 'close-room',
          kind: 'bars',
          caption: 'The deck remains. The projection does not.',
          series: [{ key: 'canvas', label: 'Canvas', value: 1 }]
        },
        answer: 'Reset drops the spotlight and the projected question. The audience window stays open for the next speaker.',
        citations: [
          { evidenceId: 'local-note', type: 'report_section', label: 'Operator scratch pad', url: 'file:///Users/operator/meetup-notes.md' }
        ],
        epistemicStatus: 'verified',
        notes: 'Use reset before the next speaker. Do not share the scratch file.',
        cues: ['Hide the QR code.', 'Hit Reset Stage Canvas.']
      }
    ];
  }

  /**
   * @param {object} scene
   * @returns {object} Scene safe to send to the audience window.
   */
  function publicScene(scene) {
    const chart = scene && scene.chart && typeof scene.chart === 'object' ? scene.chart : {};
    return {
      id: clip(scene && scene.id, MAX_ID),
      title: clip(scene && scene.title, MAX_LABEL),
      headline: clip(scene && scene.headline, MAX_TEXT),
      chart: {
        id: clip(chart.id, MAX_ID),
        kind: chart.kind === 'architecture' ? 'architecture' : 'bars',
        caption: clip(chart.caption, MAX_TEXT),
        series: take(chart.series, MAX_POINTS).map(publicPoint),
        nodes: take(chart.nodes, MAX_POINTS).map(publicPoint)
      },
      answer: clip(scene && scene.answer, MAX_TEXT),
      citations: take(scene && scene.citations, MAX_CITATIONS).map(publicCitation),
      epistemicStatus: knownStatus(scene && scene.epistemicStatus)
    };
  }

  /**
   * @param {object} point
   * @returns {{key: string, label: string, value: number}}
   */
  function publicPoint(point) {
    const value = Number(point && point.value);
    return {
      key: clip(point && point.key, MAX_ID),
      label: clip(point && point.label, MAX_LABEL),
      value: Number.isFinite(value) ? Math.max(-1e12, Math.min(1e12, value)) : 0
    };
  }

  /**
   * Public wire form of a citation URL: origin and path, with no query or fragment.
   * @param {string} url
   * @returns {string} Empty when the URL is not a public http(s) address.
   */
  function publicCitationUrl(url) {
    if (!isPublicHttpUrl(url)) return '';
    try {
      const parsed = new URL(String(url));
      return parsed.origin + parsed.pathname;
    } catch (err) {
      return '';
    }
  }

  /**
   * @param {object} citation
   * @returns {{evidenceId: string, type: string, label: string, url: string}}
   */
  function publicCitation(citation) {
    const url = citation && citation.url ? String(citation.url) : '';
    return {
      evidenceId: clip(citation && citation.evidenceId, MAX_ID),
      type: clip(citation && citation.type, MAX_LABEL),
      label: clip(citation && citation.label, MAX_LABEL),
      url: publicCitationUrl(url)
    };
  }

  /**
   * ISO/IEC 18004 byte-mode symbols, error correction M, versions 1 through 6.
   * A longer or non-byte string has no symbol, rather than a truncated one.
   * @type {Array<{size: number, data: number, blocks: number[], ec: number, align: number[], remainder: number}|null>}
   */
  const QR_VERSIONS = [
    null,
    { size: 21, data: 16, blocks: [16], ec: 10, align: [], remainder: 0 },
    { size: 25, data: 28, blocks: [28], ec: 16, align: [6, 18], remainder: 7 },
    { size: 29, data: 44, blocks: [44], ec: 26, align: [6, 22], remainder: 7 },
    { size: 33, data: 64, blocks: [32, 32], ec: 18, align: [6, 26], remainder: 7 },
    { size: 37, data: 86, blocks: [43, 43], ec: 24, align: [6, 30], remainder: 7 },
    { size: 41, data: 108, blocks: [27, 27, 27, 27], ec: 16, align: [6, 34], remainder: 7 }
  ];

  const QR_GF = buildQrField();

  /**
   * GF(256) with the QR primitive polynomial 0x11d.
   * @returns {{exp: number[], log: number[], mul: function(number, number): number}}
   */
  function buildQrField() {
    const exp = new Array(512);
    const log = new Array(256);
    let value = 1;
    for (let i = 0; i < 255; i += 1) {
      exp[i] = value;
      log[value] = i;
      value <<= 1;
      if (value & 0x100) value ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) exp[i] = exp[i - 255];
    return {
      exp: exp,
      log: log,
      /**
       * @param {number} a
       * @param {number} b
       * @returns {number}
       */
      mul(a, b) {
        if (a === 0 || b === 0) return 0;
        return exp[log[a] + log[b]];
      }
    };
  }

  /**
   * Reed-Solomon remainder for one data block.
   * @param {number[]} data
   * @param {number} ecLen
   * @returns {number[]}
   */
  function qrRemainder(data, ecLen) {
    let gen = [1];
    for (let i = 0; i < ecLen; i += 1) {
      const next = new Array(gen.length + 1).fill(0);
      for (let j = 0; j < gen.length; j += 1) {
        next[j] ^= gen[j];
        next[j + 1] ^= QR_GF.mul(gen[j], QR_GF.exp[i]);
      }
      gen = next;
    }
    const msg = data.concat(new Array(ecLen).fill(0));
    for (let i = 0; i < data.length; i += 1) {
      const coef = msg[i];
      if (coef === 0) continue;
      for (let j = 1; j < gen.length; j += 1) msg[i + j] ^= QR_GF.mul(gen[j], coef);
    }
    return msg.slice(data.length);
  }

  /**
   * @param {number[]} bits
   * @param {number} value
   * @param {number} width
   * @returns {void}
   */
  function pushQrBits(bits, value, width) {
    for (let i = width - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  }

  /**
   * Smallest version whose byte-mode capacity holds the payload, or 0.
   * @param {number} length
   * @returns {number}
   */
  function qrVersionFor(length) {
    for (let version = 1; version < QR_VERSIONS.length; version += 1) {
      const capacity = QR_VERSIONS[version].data * 8;
      const payload = 4 + 8 + (8 * length);
      if (payload <= capacity) return version;
    }
    return 0;
  }

  /**
   * Byte-mode data codewords, padded with the QR pad bytes.
   * @param {string} text
   * @param {number} version
   * @returns {number[]|null}
   */
  function qrDataCodewords(text, version) {
    const spec = QR_VERSIONS[version];
    const bits = [];
    pushQrBits(bits, 0x4, 4);
    pushQrBits(bits, text.length, 8);
    for (let i = 0; i < text.length; i += 1) pushQrBits(bits, text.charCodeAt(i), 8);
    const capacity = spec.data * 8;
    const terminator = Math.min(4, capacity - bits.length);
    if (terminator < 0) return null;
    pushQrBits(bits, 0, terminator);
    while (bits.length % 8 !== 0) bits.push(0);
    const pads = [0xec, 0x11];
    let pad = 0;
    while (bits.length < capacity) {
      pushQrBits(bits, pads[pad], 8);
      pad ^= 1;
    }
    const words = [];
    for (let i = 0; i < bits.length; i += 8) {
      let value = 0;
      for (let bit = 0; bit < 8; bit += 1) value = (value << 1) | bits[i + bit];
      words.push(value);
    }
    return words;
  }

  /**
   * @param {number[][]} blocks
   * @param {number[][]} ecs
   * @returns {number[]}
   */
  function interleaveQr(blocks, ecs) {
    const out = [];
    const width = blocks.reduce((max, block) => Math.max(max, block.length), 0);
    for (let i = 0; i < width; i += 1) {
      blocks.forEach((block) => { if (i < block.length) out.push(block[i]); });
    }
    for (let i = 0; i < ecs[0].length; i += 1) ecs.forEach((block) => out.push(block[i]));
    return out;
  }

  /**
   * @param {boolean[][]} func
   * @param {number} x
   * @param {number} y
   * @param {number} dark
   * @param {Array<Array<number|null>>} modules
   * @returns {void}
   */
  function setQrFunction(func, modules, x, y, dark) {
    func[y][x] = true;
    modules[y][x] = dark;
  }

  /**
   * Finder, separators, timing, alignment, and the reserved format cells.
   * @param {boolean[][]} func
   * @param {Array<Array<number|null>>} modules
   * @param {number} size
   * @param {number[]} align
   * @returns {void}
   */
  function drawQrPatterns(func, modules, size, align) {
    /**
     * @param {number} left
     * @param {number} top
     * @returns {void}
     */
    function finder(left, top) {
      for (let y = 0; y < 7; y += 1) {
        for (let x = 0; x < 7; x += 1) {
          const edge = x === 0 || y === 0 || x === 6 || y === 6;
          const core = x >= 2 && x <= 4 && y >= 2 && y <= 4;
          setQrFunction(func, modules, left + x, top + y, edge || core ? 1 : 0);
        }
      }
    }
    finder(0, 0);
    finder(size - 7, 0);
    finder(0, size - 7);
    for (let i = 0; i < 8; i += 1) {
      setQrFunction(func, modules, i, 7, 0);
      setQrFunction(func, modules, 7, i, 0);
      setQrFunction(func, modules, size - 8 + i, 7, 0);
      setQrFunction(func, modules, size - 8, i, 0);
      setQrFunction(func, modules, i, size - 8, 0);
      setQrFunction(func, modules, 7, size - 8 + i, 0);
    }
    for (let i = 8; i < size - 8; i += 1) {
      const dark = i % 2 === 0 ? 1 : 0;
      setQrFunction(func, modules, i, 6, dark);
      setQrFunction(func, modules, 6, i, dark);
    }
    align.forEach((cy) => {
      align.forEach((cx) => {
        if ((cx < 9 && cy < 9) || (cx > size - 10 && cy < 9) || (cx < 9 && cy > size - 10)) return;
        for (let y = -2; y <= 2; y += 1) {
          for (let x = -2; x <= 2; x += 1) {
            const edge = Math.abs(x) === 2 || Math.abs(y) === 2;
            setQrFunction(func, modules, cx + x, cy + y, edge || (x === 0 && y === 0) ? 1 : 0);
          }
        }
      });
    });
    setQrFunction(func, modules, 8, size - 8, 1);
    for (let i = 0; i <= 8; i += 1) {
      if (i !== 6) {
        setQrFunction(func, modules, 8, i, modules[i][8] == null ? 0 : modules[i][8]);
        setQrFunction(func, modules, i, 8, modules[8][i] == null ? 0 : modules[8][i]);
      }
    }
    for (let i = 0; i < 8; i += 1) {
      setQrFunction(func, modules, size - 1 - i, 8, 0);
      if (i < 7) setQrFunction(func, modules, 8, size - 1 - i, 0);
    }
  }

  /**
   * @param {boolean[][]} func
   * @param {Array<Array<number|null>>} modules
   * @param {number} size
   * @param {number[]} words
   * @param {number} remainder
   * @returns {void}
   */
  function placeQrData(func, modules, size, words, remainder) {
    const bits = [];
    words.forEach((word) => pushQrBits(bits, word, 8));
    for (let i = 0; i < remainder; i += 1) bits.push(0);
    let cursor = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert += 1) {
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        for (let j = 0; j < 2; j += 1) {
          const x = right - j;
          if (func[y][x]) continue;
          modules[y][x] = cursor < bits.length ? bits[cursor] : 0;
          cursor += 1;
        }
      }
    }
  }

  /**
   * Mask pattern 0 through 7. True when the data module flips.
   * @param {number} mask
   * @param {number} x
   * @param {number} y
   * @returns {boolean}
   */
  function qrMaskFlips(mask, x, y) {
    if (mask === 0) return (x + y) % 2 === 0;
    if (mask === 1) return y % 2 === 0;
    if (mask === 2) return x % 3 === 0;
    if (mask === 3) return (x + y) % 3 === 0;
    if (mask === 4) return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    if (mask === 5) return ((x * y) % 2) + ((x * y) % 3) === 0;
    if (mask === 6) return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }

  /**
   * 15-bit format string for error correction M and one mask.
   * @param {number} mask
   * @returns {number}
   */
  function qrFormatBits(mask) {
    let rem = mask & 7;
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return (((mask & 7) << 10) | (rem & 0x3ff)) ^ 0x5412;
  }

  /**
   * @param {number[][]} modules
   * @param {number} size
   * @param {number} mask
   * @returns {void}
   */
  function drawQrFormat(modules, size, mask) {
    const bits = qrFormatBits(mask);
    /**
     * @param {number} i
     * @returns {number}
     */
    function bit(i) { return (bits >>> i) & 1; }
    for (let i = 0; i <= 5; i += 1) modules[i][8] = bit(i);
    modules[7][8] = bit(6);
    modules[8][8] = bit(7);
    modules[8][7] = bit(8);
    for (let i = 9; i < 15; i += 1) modules[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i += 1) modules[8][size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i += 1) modules[size - 15 + i][8] = bit(i);
    modules[size - 8][8] = 1;
  }

  /**
   * @param {number[][]} modules
   * @returns {number}
   */
  function qrPenalty(modules) {
    const size = modules.length;
    let penalty = 0;
    /**
     * @param {number} run
     * @returns {void}
     */
    function scoreRun(run) {
      if (run >= 5) penalty += 3 + (run - 5);
    }
    for (let y = 0; y < size; y += 1) {
      let run = 1;
      for (let x = 1; x < size; x += 1) {
        if (modules[y][x] === modules[y][x - 1]) run += 1;
        else { scoreRun(run); run = 1; }
      }
      scoreRun(run);
    }
    for (let x = 0; x < size; x += 1) {
      let run = 1;
      for (let y = 1; y < size; y += 1) {
        if (modules[y][x] === modules[y - 1][x]) run += 1;
        else { scoreRun(run); run = 1; }
      }
      scoreRun(run);
    }
    for (let y = 0; y < size - 1; y += 1) {
      for (let x = 0; x < size - 1; x += 1) {
        const cell = modules[y][x];
        if (cell === modules[y][x + 1] && cell === modules[y + 1][x] && cell === modules[y + 1][x + 1]) penalty += 3;
      }
    }
    const finderA = 0b10111010000;
    const finderB = 0b00001011101;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x + 11 <= size; x += 1) {
        let window = 0;
        for (let i = 0; i < 11; i += 1) window = (window << 1) | modules[y][x + i];
        if (window === finderA || window === finderB) penalty += 40;
      }
    }
    for (let x = 0; x < size; x += 1) {
      for (let y = 0; y + 11 <= size; y += 1) {
        let window = 0;
        for (let i = 0; i < 11; i += 1) window = (window << 1) | modules[y + i][x];
        if (window === finderA || window === finderB) penalty += 40;
      }
    }
    let dark = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) if (modules[y][x]) dark += 1;
    }
    const total = size * size;
    const balance = Math.ceil(Math.abs((dark * 20) - (total * 10)) / total) - 1;
    if (balance > 0) penalty += balance * 10;
    return penalty;
  }

  /**
   * @param {string} text
   * @returns {{version: number, size: number, mask: number, modules: number[][]}|null}
   */
  function qrMatrix(text) {
    const raw = String(text);
    for (let i = 0; i < raw.length; i += 1) if (raw.charCodeAt(i) > 255) return null;
    const version = qrVersionFor(raw.length);
    if (!version) return null;
    const data = qrDataCodewords(raw, version);
    if (!data) return null;
    const spec = QR_VERSIONS[version];
    const blocks = [];
    const ecs = [];
    let offset = 0;
    spec.blocks.forEach((len) => {
      const block = data.slice(offset, offset + len);
      offset += len;
      blocks.push(block);
      ecs.push(qrRemainder(block, spec.ec));
    });
    const words = interleaveQr(blocks, ecs);
    const size = spec.size;
    const func = [];
    const plain = [];
    for (let y = 0; y < size; y += 1) {
      func.push(new Array(size).fill(false));
      plain.push(new Array(size).fill(null));
    }
    drawQrPatterns(func, plain, size, spec.align);
    placeQrData(func, plain, size, words, spec.remainder);
    let best = null;
    let bestMask = 0;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask += 1) {
      const modules = plain.map((row, y) => row.map((cell, x) => {
        if (func[y][x]) return cell ? 1 : 0;
        const bit = cell ? 1 : 0;
        return qrMaskFlips(mask, x, y) ? bit ^ 1 : bit;
      }));
      drawQrFormat(modules, size, mask);
      const score = qrPenalty(modules);
      if (score < bestScore) {
        bestScore = score;
        bestMask = mask;
        best = modules;
      }
    }
    return { version: version, size: size, mask: bestMask, modules: best };
  }

  /**
   * Lane B session codes. I, O, 0, and 1 are excluded.
   * @type {RegExp}
   */
  const QA_CODE_ALPHABET = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;

  /**
   * Same-origin join URL. The path is exactly /qa/:code, with no query or dashboard route.
   * @param {string} pageUrl
   * @param {string} code
   * @returns {string} Empty when the page has no http(s) origin or the code is outside the session alphabet.
   */
  function qaJoinUrl(pageUrl, code) {
    if (!QA_CODE_ALPHABET.test(code)) return '';
    try {
      const page = new URL(pageUrl || '/', 'https://example.invalid');
      if (page.protocol !== 'http:' && page.protocol !== 'https:') return '';
      return page.origin + '/qa/' + code;
    } catch (err) {
      return '';
    }
  }

  /**
   * @param {unknown} value
   * @param {string} pageUrl
   * @returns {{code: string, qrMode: string, open: boolean, url: string}|null}
   */
  function publicQaSession(value, pageUrl) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = /** @type {object} */ (value);
    const code = String(record.code == null ? '' : record.code).trim();
    const url = qaJoinUrl(pageUrl, code);
    if (!url) return null;
    const requested = record.qrMode === 'corner' || record.qrMode === 'bumper' ? record.qrMode : 'hidden';
    const open = record.open !== false && record.status !== 'closed';
    return {
      code: code,
      qrMode: open ? requested : 'hidden',
      open: open,
      url: open ? url : ''
    };
  }

  /**
   * Approved public card only. A missing status, any other lifecycle value, a draft,
   * a private note, or a same-origin dashboard link is not copied.
   * @param {unknown} value
   * @param {string} pageUrl
   * @returns {object|null}
   */
  function publicQaSpotlight(value, pageUrl) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = /** @type {object} */ (value);
    if (String(record.status) !== 'approved') return null;
    const question = clip(record.question, 280);
    const answer = clip(record.answer != null ? record.answer : record.curatedAnswer, MAX_TEXT);
    if (!question && !answer) return null;
    let pageOrigin = '';
    try { pageOrigin = new URL(pageUrl || '/', 'https://example.invalid').origin; } catch (err) { pageOrigin = ''; }
    const citations = take(record.citations, 8).map((citation) => {
      const clean = publicCitation(citation);
      if (!clean.url || !pageOrigin) return clean;
      try {
        if (new URL(clean.url).origin === pageOrigin) clean.url = '';
      } catch (err) { clean.url = ''; }
      return clean;
    }).filter((citation) => citation.label || citation.evidenceId);
    const source = record.chartHighlight && typeof record.chartHighlight === 'object'
      ? record.chartHighlight
      : null;
    const highlight = source && source.key
      ? { chartId: clip(source.chartId, MAX_ID), key: clip(source.key, MAX_ID) }
      : null;
    return {
      id: clip(record.id, MAX_ID),
      status: 'approved',
      participantName: clip(record.participantName || '', 40).replace(/^@+/, ''),
      question: question,
      answer: answer,
      citations: citations,
      epistemicStatus: knownStatus(record.epistemicStatus),
      chartHighlight: highlight
    };
  }

  /**
   * SVG className is read-only in browsers. The mini-dom used by tests stores
   * the class on the string property, so both have to be set.
   * @param {HTMLElement} node
   * @param {string} className
   * @returns {void}
   */
  function setClass(node, className) {
    node.setAttribute('class', className);
    try { node.className = className; } catch (err) { /* SVGAnimatedString */ }
  }

  /**
   * Every part is made in the SVG namespace. `createElement('svg')` would make
   * an unknown HTML element: no height, and nothing drawn (#3933).
   * @param {Document} doc
   * @param {{size: number, modules: number[][]}} matrix
   * @returns {SVGElement}
   */
  function renderQrSvg(doc, matrix) {
    const svgNs = 'http://www.w3.org/2000/svg';
    const quiet = 4;
    const n = matrix.size + (quiet * 2);
    const svg = doc.createElementNS(svgNs, 'svg');
    setClass(svg, 'tanglelens-qr-svg');
    svg.setAttribute('viewBox', '0 0 ' + n + ' ' + n);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code for the audience question page');
    let path = '';
    for (let y = 0; y < matrix.size; y += 1) {
      for (let x = 0; x < matrix.size; x += 1) {
        if (!matrix.modules[y][x]) continue;
        path += 'M' + (x + quiet) + ' ' + (y + quiet) + 'h1v1h-1z';
      }
    }
    const bg = doc.createElementNS(svgNs, 'rect');
    bg.setAttribute('width', String(n));
    bg.setAttribute('height', String(n));
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);
    const ink = doc.createElementNS(svgNs, 'path');
    ink.setAttribute('d', path);
    ink.setAttribute('fill', '#000000');
    svg.appendChild(ink);
    return svg;
  }

  /**
   * @param {Document} doc
   * @param {string} tag
   * @param {string} className
   * @param {string} [text]
   * @returns {HTMLElement}
   */
  function el(doc, tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  /**
   * Drop every child. A browser NodeList length is read-only, so assigning
   * `childNodes.length` throws in this strict file and leaves the canvas blank.
   * @param {HTMLElement} node
   * @returns {void}
   */
  function clear(node) {
    const children = node && node.childNodes;
    if (children) {
      const snapshot = [];
      for (let i = 0; i < children.length; i += 1) snapshot.push(children[i]);
      snapshot.forEach((child) => {
        if (child && typeof child.remove === 'function') child.remove();
      });
    }
    if (node) node.textContent = '';
  }

  /**
   * A row that can be picked is a native button, so the browser gives it a tab
   * stop and Enter and Space. Without `onPick` it stays plain, with no tab stop.
   * @param {Document} doc
   * @param {object} chart
   * @param {object|null} spotlight
   * @param {function(string, string): void} [onPick]
   * @returns {HTMLElement}
   */
  function renderChart(doc, chart, spotlight, onPick) {
    const box = el(doc, 'div', 'tanglelens-chart');
    const chartId = chart && chart.id ? String(chart.id) : '';
    box.setAttribute('data-chart-id', chartId);
    box.appendChild(el(doc, 'p', 'tanglelens-chart-caption', chart && chart.caption ? chart.caption : ''));
    const kind = chart && chart.kind === 'architecture' ? 'architecture' : 'bars';
    const items = chart && Array.isArray(kind === 'architecture' ? chart.nodes : chart.series)
      ? (kind === 'architecture' ? chart.nodes : chart.series)
      : [];
    const max = items.reduce((highest, item) => Math.max(highest, Number(item.value) || 0), 0) || 1;
    items.forEach((item) => {
      const row = el(doc, onPick ? 'button' : 'div', kind === 'architecture' ? 'tanglelens-node' : 'tanglelens-bar');
      const key = item && item.key != null ? String(item.key) : '';
      row.setAttribute('data-key', key);
      const lit = spotlight && spotlight.key === key && (!spotlight.chartId || spotlight.chartId === chartId);
      if (lit) row.classList.add('is-spotlight');
      row.appendChild(el(doc, 'span', 'tanglelens-bar-label', item && item.label ? item.label : key));
      if (kind === 'bars') {
        const track = el(doc, 'span', 'tanglelens-bar-track');
        const fill = el(doc, 'span', 'tanglelens-bar-fill');
        const pct = Math.max(0, Math.min(100, Math.round(((Number(item.value) || 0) / max) * 100)));
        fill.setAttribute('style', 'width:' + pct + '%');
        track.appendChild(fill);
        row.appendChild(track);
      }
      if (onPick) {
        row.type = 'button';
        row.addEventListener('click', () => onPick(chartId, key));
      }
      box.appendChild(row);
    });
    if (spotlight && spotlight.caption) {
      box.appendChild(el(doc, 'p', 'tanglelens-spotlight-caption', spotlight.caption));
    }
    return box;
  }

  /**
   * @param {Document} doc
   * @param {object[]} citations
   * @returns {HTMLElement}
   */
  function renderCitations(doc, citations) {
    const list = el(doc, 'ul', 'tanglelens-citations');
    (citations || []).forEach((citation) => {
      const item = el(doc, 'li', 'tanglelens-citation');
      const label = citation && citation.label ? String(citation.label) : 'Citation';
      if (citation && isPublicHttpUrl(citation.url)) {
        const link = el(doc, 'a', 'tanglelens-citation-link', label);
        link.href = citation.url;
        link.rel = 'noopener noreferrer';
        link.target = '_blank';
        item.appendChild(link);
      } else {
        item.textContent = label;
      }
      list.appendChild(item);
    });
    return list;
  }

  /**
   * @param {Document} doc
   * @param {HTMLElement} canvas
   * @param {object} view
   * @param {function(string, string): void} [onPick]
   * @returns {void}
   */
  function renderCanvas(doc, canvas, view, onPick) {
    clear(canvas);
    canvas.appendChild(el(doc, 'p', 'tanglelens-scene-title', view.title));
    canvas.appendChild(el(doc, 'h1', 'tanglelens-headline', view.headline));
    canvas.appendChild(renderChart(doc, view.chart, view.spotlight, onPick));
    const card = el(doc, 'article', 'tanglelens-answer-card');
    card.appendChild(el(doc, 'p', 'tanglelens-answer', view.answerText));
    card.appendChild(renderCitations(doc, view.citations));
    const status = knownStatus(view.epistemicStatus);
    card.appendChild(el(doc, 'p', 'tanglelens-badge is-' + status, BADGES[status]));
    canvas.appendChild(card);
  }

  /**
   * Build and own one presenter or audience window.
   * @param {Document} doc
   * @param {{mode?: string, search?: string, scenes?: object[], relayFetch?: function,
   *   channelFactory?: function(): object, eventSource?: function,
   *   now?: function(): number, every?: function(number, function): any,
   *   cancel?: function(any): void, after?: function(number, function): any,
   *   clearAfter?: function(any): void, openWindow?: function(string): void,
   *   pageUrl?: string, writerId?: string}} [opts]
   * @returns {object|null} Null when the page is not a stage window.
   */
  function createStage(doc, opts) {
    const options = opts || {};
    const mode = options.mode || readMode(options.search || '');
    if (mode !== 'presenter' && mode !== 'audience') return null;
    if (!doc || !doc.body || typeof doc.createElement !== 'function') return null;

    const writerId = sanitizeWriterId(options.writerId) || mintWriterId();
    const model = {
      epoch: 0,
      revision: 0,
      lamport: 0,
      writerId: writerId,
      applied: { epoch: 0, revision: 0, lamport: 0, writerId: writerId },
      sceneIndex: 0,
      spotlight: null,
      pushedAnswer: null,
      picked: null,
      qaSession: null,
      qaSpotlight: null,
      scenes: (options.scenes || demoScenes()).map((scene) => Object.assign(publicScene(scene), {
        notes: scene.notes ? String(scene.notes) : '',
        cues: Array.isArray(scene.cues) ? scene.cues.map((cue) => String(cue)) : []
      }))
    };
    const pageUrl = options.pageUrl || (typeof location !== 'undefined' ? location.href : '/');
    const reducedMotion = options.reducedMotion === true;
    const nowMs = () => (typeof options.now === 'function' ? options.now() : Date.now());
    const started = nowMs();
    const relayFetch = typeof options.relayFetch === 'function'
      ? options.relayFetch
      : (typeof fetch === 'function' ? fetch : null);
    const every = typeof options.every === 'function' ? options.every : (ms, fn) => setInterval(fn, ms);
    const cancel = typeof options.cancel === 'function' ? options.cancel : (id) => clearInterval(id);
    // One-shot timers (the bounded first read, #3926), separate from the
    // intervals above so a test can fire one without counting it as a poll.
    const after = typeof options.after === 'function'
      ? options.after
      : (typeof setTimeout === 'function' ? (ms, fn) => setTimeout(fn, ms) : null);
    const clearAfter = typeof options.clearAfter === 'function'
      ? options.clearAfter
      : (typeof clearTimeout === 'function' ? (id) => clearTimeout(id) : () => {});
    let timerHandle = null;
    let pollHandle = null;
    let stream = null;
    let canonicalSeen = null;
    let relayGeneration = 1;
    let generationAdopted = false;
    // #3899 (W8-1a): the clocks this window has POSTed that the relay has not
    // answered yet. An authoritative echo older than the newest of them is a
    // delayed copy of a change this window already superseded.
    const pendingPublishes = [];
    // #3899 (W8-1b): when this window last adopted a tuple from the peer channel.
    let peerAdoptedAt = null;
    // #3926 (W8-2): until the first relay read settles this window shows its
    // own first scene, and nothing it publishes may reach the audience.
    let relaySettled = false;
    let relayUnanswered = false;
    // #4082: a trusted read got an answer since the start, or since the stream dropped.
    let relayHeard = false;
    let firstReadHandle = null;
    let statusNode = null;
    const publishControls = [];
    const channel = openChannel(options);

    const root = el(doc, 'div', 'tanglelens-stage tanglelens-stage-' + mode);
    root.id = 'tanglelensStage';
    doc.body.classList.add('tanglelens-active');
    doc.body.classList.add(mode === 'audience' ? 'tanglelens-audience' : 'tanglelens-presenter');
    doc.body.appendChild(root);

    const canvas = el(doc, 'section', 'tanglelens-canvas');
    canvas.setAttribute('aria-label', mode === 'audience' ? 'Audience stage' : 'Stage preview');
    const slot = el(doc, 'div', 'tanglelens-stage-slot');
    const qaLayer = el(doc, 'div', 'tanglelens-qa-layer');
    slot.appendChild(canvas);
    slot.appendChild(qaLayer);
    let notesNode = null;
    let cuesNode = null;
    let thumbsNode = null;
    let timerNode = null;
    let answerInput = null;
    let answerPrefill = '';

    if (mode === 'audience') {
      const frame = el(doc, 'div', 'tanglelens-audience-frame');
      frame.appendChild(slot);
      root.appendChild(frame);
    } else {
      root.appendChild(renderDeck(doc));
    }
    render();
    if (channel && typeof channel.addEventListener === 'function') {
      channel.addEventListener('message', (event) => {
        if (applyRemote(event && event.data)) peerAdoptedAt = nowMs();
      });
    }
    // No relay: nothing to wait for, the controls are live at once (#3926).
    if (!relayFetch) relaySettled = true;
    paintControls();
    // The box stays empty until the first relay read ends. Before that this window
    // shows its own first scene, and pushing it would move the audience there; the
    // same read gates every publishing control (#3926, W8-2) and is bounded, so a
    // relay that never answers leaves a usable local deck that says so.
    const ready = firstRead().then(() => {
      relaySettled = true;
      paintControls();
      if (answerInput && !answerInput.value) fillAnswer();
    });
    watchRelay();

    /**
     * @param {Document} owner
     * @returns {HTMLElement}
     */
    function renderDeck(owner) {
      const deck = el(owner, 'div', 'tanglelens-deck');
      const bar = el(owner, 'div', 'tanglelens-deck-bar');
      timerNode = el(owner, 'p', 'tanglelens-timer', formatElapsed(0));
      bar.appendChild(timerNode);
      bar.appendChild(actionButton(owner, 'tanglelens-prev', 'Prev Scene', () => step(-1)));
      bar.appendChild(actionButton(owner, 'tanglelens-next', 'Next Scene', () => step(1)));
      bar.appendChild(actionButton(owner, 'tanglelens-launch', 'Launch Audience Stage Window', launch));
      bar.appendChild(actionButton(owner, 'tanglelens-push', 'Push Answer to Stage', pushAnswer));
      bar.appendChild(actionButton(owner, 'tanglelens-spotlight', 'Spotlight Chart Metric', spotlightMetric));
      bar.appendChild(actionButton(owner, 'tanglelens-reset', 'Reset Stage Canvas', resetCanvas));
      bar.appendChild(actionButton(owner, 'tanglelens-preset', 'Palo Alto meetup', loadMeetup));
      bar.appendChild(actionButton(owner, 'tanglelens-qr-hidden', 'QR Hidden', () => setQrMode('hidden')));
      bar.appendChild(actionButton(owner, 'tanglelens-qr-corner', 'QR Corner', () => setQrMode('corner')));
      bar.appendChild(actionButton(owner, 'tanglelens-qr-bumper', 'QR Bumper', () => setQrMode('bumper')));
      statusNode = el(owner, 'p', 'tanglelens-deck-status', '');
      statusNode.setAttribute('role', 'status');
      bar.appendChild(statusNode);
      deck.appendChild(bar);
      thumbsNode = el(owner, 'div', 'tanglelens-thumbs');
      deck.appendChild(thumbsNode);
      const body = el(owner, 'div', 'tanglelens-deck-body');
      const preview = el(owner, 'div', 'tanglelens-preview');
      preview.appendChild(el(owner, 'p', 'tanglelens-preview-label', 'Stage preview'));
      preview.appendChild(slot);
      body.appendChild(preview);
      const priv = el(owner, 'aside', 'tanglelens-private');
      priv.appendChild(el(owner, 'p', 'tanglelens-private-label', 'Private — not on the audience stage'));
      notesNode = el(owner, 'p', 'tanglelens-notes', '');
      cuesNode = el(owner, 'ul', 'tanglelens-cues');
      priv.appendChild(notesNode);
      priv.appendChild(cuesNode);
      answerInput = el(owner, 'textarea', 'tanglelens-answer-input');
      answerInput.value = '';
      priv.appendChild(answerInput);
      body.appendChild(priv);
      deck.appendChild(body);
      timerHandle = every(1000, paintTimer);
      return deck;
    }

    /**
     * @param {Document} owner
     * @param {string} className
     * @param {string} label
     * @param {function(): void} onClick
     * @returns {HTMLElement}
     */
    function actionButton(owner, className, label, onClick) {
      const node = el(owner, 'button', className, label);
      node.type = 'button';
      node.addEventListener('click', onClick);
      // Every button but the audience-window launcher publishes the stage.
      if (className !== 'tanglelens-launch') publishControls.push(node);
      return node;
    }

    /**
     * A publishing control is disabled until the first relay read settles (#3926).
     * @param {HTMLElement} node
     * @returns {void}
     */
    function gateControl(node) {
      node.disabled = !relaySettled;
      node.setAttribute('aria-disabled', relaySettled ? 'false' : 'true');
    }

    /**
     * Paint the settle state onto the deck: the controls and the bar's status line.
     * @returns {void}
     */
    function paintControls() {
      publishControls.forEach(gateControl);
      if (thumbsNode) Array.prototype.forEach.call(thumbsNode.querySelectorAll ? thumbsNode.querySelectorAll('.tanglelens-thumb') : [], gateControl);
      paintStatus();
    }

    /**
     * @returns {void}
     */
    function paintStatus() {
      if (!statusNode) return;
      if (!relaySettled) statusNode.textContent = 'Syncing with the stage…';
      else if (relayUnanswered) statusNode.textContent = 'Stage relay not answering — changes may not reach the audience';
      else statusNode.textContent = '';
    }

    /**
     * @returns {object}
     */
    function current() {
      const index = clampIndex(model.sceneIndex);
      return model.scenes[index];
    }

    /**
     * Put the current scene's prepared answer in the presenter's box.
     * @returns {void}
     */
    function fillAnswer() {
      answerInput.value = current().answer || '';
      releaseAnswer();
    }

    /**
     * Let the next new scene replace the text now in the box. Text typed after
     * this is the presenter's and stays. The box is read back because a textarea
     * turns CRLF into LF, so it can hold something other than what it was given.
     * @returns {void}
     */
    function releaseAnswer() {
      answerPrefill = answerInput.value;
    }

    /**
     * @param {number} index
     * @returns {number}
     */
    function clampIndex(index) {
      if (!model.scenes.length) return 0;
      const next = Number(index) || 0;
      return Math.max(0, Math.min(model.scenes.length - 1, next));
    }

    /**
     * @returns {object}
     */
    function viewOf() {
      const scene = current();
      const pushed = model.pushedAnswer;
      const live = pushed && pushed.text && pushed.sceneId === scene.id ? pushed : null;
      return {
        title: scene.title,
        headline: scene.headline,
        chart: scene.chart,
        answerText: live ? live.text : scene.answer,
        citations: live ? live.citations : scene.citations,
        epistemicStatus: live ? live.epistemicStatus : scene.epistemicStatus,
        spotlight: activeSpotlight()
      };
    }

    /**
     * The approved card's chart highlight wins over a local metric spotlight.
     * @returns {object|null}
     */
    function activeSpotlight() {
      const highlight = model.qaSpotlight && model.qaSpotlight.chartHighlight;
      if (highlight && highlight.key) {
        return { chartId: highlight.chartId || '', key: highlight.key, caption: '' };
      }
      return model.spotlight;
    }

    /**
     * @returns {void}
     */
    function render() {
      renderCanvas(doc, canvas, viewOf(), mode === 'presenter' ? pickMetric : null);
      paintQa();
      if (mode !== 'presenter') return;
      paintPick();
      const scene = current();
      notesNode.textContent = scene.notes || '';
      clear(cuesNode);
      (scene.cues || []).forEach((cue) => cuesNode.appendChild(el(doc, 'li', 'tanglelens-cue', cue)));
      paintThumbs();
      paintTimer();
    }

    /**
     * @returns {void}
     */
    function paintThumbs() {
      clear(thumbsNode);
      model.scenes.forEach((scene, index) => {
        const thumb = el(doc, 'button', 'tanglelens-thumb', scene.title || ('Scene ' + (index + 1)));
        thumb.type = 'button';
        thumb.setAttribute('data-index', String(index));
        if (index === clampIndex(model.sceneIndex)) thumb.classList.add('is-active');
        thumb.addEventListener('click', () => go(index));
        gateControl(thumb);
        thumbsNode.appendChild(thumb);
      });
    }

    /**
     * @returns {void}
     */
    function paintTimer() {
      if (!timerNode) return;
      const now = typeof options.now === 'function' ? options.now() : Date.now();
      timerNode.textContent = formatElapsed(now - started);
    }

    /**
     * @param {number} delta
     * @returns {void}
     */
    function step(delta) {
      go(clampIndex(model.sceneIndex) + delta);
    }

    /**
     * @param {number} index
     * @returns {void}
     */
    function go(index) {
      const next = clampIndex(index);
      if (next === model.sceneIndex && model.revision > 0) return;
      if (!followingClock()) return;
      model.sceneIndex = next;
      model.pushedAnswer = null;
      fillAnswer();
      publish();
    }

    /**
     * @param {string} chartId
     * @param {string} key
     * @returns {void}
     */
    function pickMetric(chartId, key) {
      model.picked = { chartId: chartId, key: key };
      paintPick();
    }

    /**
     * Mark the row that Spotlight would light (#3893). It changes the rows in
     * place, because drawing them again would drop the keyboard focus.
     * @returns {void}
     */
    function paintPick() {
      const key = pickOnChart() ? model.picked.key : null;
      canvas.querySelector('.tanglelens-chart').querySelectorAll('button').forEach((row) => {
        row.setAttribute('aria-pressed', String(row.getAttribute('data-key') === key));
      });
    }

    /**
     * @returns {void}
     */
    function pushAnswer() {
      const text = answerInput && answerInput.value ? String(answerInput.value).trim() : '';
      if (!text) return;
      if (!followingClock()) return;
      model.pushedAnswer = {
        text: clip(text, MAX_TEXT),
        citations: [],
        epistemicStatus: 'unverified',
        sceneId: clip(current().id, MAX_ID)
      };
      releaseAnswer();
      publish();
    }

    /**
     * @returns {void}
     */
    function spotlightMetric() {
      const scene = current();
      const chart = scene.chart || {};
      const items = chart.kind === 'architecture' ? chart.nodes : chart.series;
      const picked = pickOnChart() ? model.picked : null;
      const target = picked || (items[0] ? { chartId: chart.id, key: String(items[0].key) } : null);
      if (!target) return;
      if (!followingClock()) return;
      model.spotlight = {
        chartId: String(target.chartId || chart.id || ''),
        key: String(target.key),
        caption: chart.caption || ''
      };
      publish();
    }

    /**
     * @returns {void}
     */
    function resetCanvas() {
      if (!followingClock()) return;
      model.spotlight = null;
      model.pushedAnswer = null;
      model.picked = null;
      model.qaSpotlight = null;
      releaseAnswer();
      publish();
    }

    /**
     * Replace the deck with the meetup preset. The join code comes from the
     * relay, so this does not open a session or draw a QR by itself.
     * @returns {void}
     */
    function loadMeetup() {
      if (!followingClock()) return;
      model.scenes = meetupPreset().map((scene) => Object.assign(publicScene(scene), {
        notes: scene.notes ? String(scene.notes) : '',
        cues: Array.isArray(scene.cues) ? scene.cues.map((cue) => String(cue)) : []
      }));
      model.sceneIndex = 0;
      model.spotlight = null;
      model.pushedAnswer = null;
      model.picked = null;
      model.qaSpotlight = null;
      model.qaSession = null;
      fillAnswer();
      publish();
    }

    /**
     * @param {'hidden'|'corner'|'bumper'} modeName
     * @returns {void}
     */
    function setQrMode(modeName) {
      if (!model.qaSession || !model.qaSession.code) return;
      if (model.qaSession.qrMode === modeName) return;
      if (!followingClock()) return;
      model.qaSession = {
        code: model.qaSession.code,
        qrMode: modeName,
        open: model.qaSession.open !== false
      };
      publish();
    }

    /**
     * @returns {void}
     */
    function paintQa() {
      clear(qaLayer);
      const session = publicQaSession(model.qaSession, pageUrl);
      if (session && session.open && session.qrMode !== 'hidden' && session.url) {
        const matrix = qrMatrix(session.url);
        if (matrix) {
          const box = el(doc, 'div', session.qrMode === 'bumper' ? 'tanglelens-qr is-bumper' : 'tanglelens-qr is-corner');
          box.appendChild(el(doc, 'p', 'tanglelens-qr-caption', 'Scan to Ask TangleClaw AI a Question'));
          box.appendChild(renderQrSvg(doc, matrix));
          box.appendChild(el(doc, 'p', 'tanglelens-qr-url', session.url));
          qaLayer.appendChild(box);
        }
      }
      const cardSource = publicQaSpotlight(model.qaSpotlight, pageUrl);
      if (!cardSource) return;
      const card = el(doc, 'article', reducedMotion ? 'tanglelens-qa-card is-reduced' : 'tanglelens-qa-card');
      card.setAttribute('aria-live', 'polite');
      card.setAttribute('aria-label', 'Approved question');
      if (cardSource.participantName) {
        card.appendChild(el(doc, 'p', 'tanglelens-qa-asked', 'Asked by @' + cardSource.participantName));
      }
      card.appendChild(el(doc, 'p', 'tanglelens-qa-question', cardSource.question));
      card.appendChild(el(doc, 'p', 'tanglelens-qa-answer', cardSource.answer));
      if (cardSource.citations.length) card.appendChild(renderCitations(doc, cardSource.citations));
      const status = knownStatus(cardSource.epistemicStatus);
      card.appendChild(el(doc, 'p', 'tanglelens-badge is-' + status, BADGES[status]));
      qaLayer.appendChild(card);
    }

    /**
     * @returns {void}
     */
    function launch() {
      const url = audienceUrl(pageUrl);
      if (typeof options.openWindow === 'function') options.openWindow(url);
      else if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, 'tanglelens-audience', 'noopener,width=1280,height=720');
      }
    }

    /**
     * @param {object|null} spotlight
     * @returns {object|null}
     */
    function publicSpotlight(spotlight) {
      if (!spotlight || !spotlight.key) return null;
      return {
        chartId: clip(spotlight.chartId, MAX_ID),
        key: clip(spotlight.key, MAX_ID),
        caption: clip(spotlight.caption, MAX_TEXT)
      };
    }

    /**
     * @param {object|null} pushed
     * @returns {object|null}
     */
    function publicPushed(pushed) {
      if (!pushed || !pushed.text) return null;
      return {
        text: clip(pushed.text, MAX_TEXT),
        citations: take(pushed.citations, MAX_CITATIONS).map(publicCitation),
        epistemicStatus: knownStatus(pushed.epistemicStatus),
        sceneId: clip(pushed.sceneId, MAX_ID)
      };
    }

    /**
     * @returns {object}
     */
    function publicState() {
      return {
        epoch: model.applied.epoch,
        revision: model.applied.revision,
        lamport: model.applied.lamport,
        writerId: model.applied.writerId,
        sceneIndex: clampIndex(model.sceneIndex),
        spotlight: publicSpotlight(model.spotlight),
        pushedAnswer: publicPushed(model.pushedAnswer),
        scenes: model.scenes.map(publicScene),
        qaSession: publicQaSession(model.qaSession, pageUrl),
        qaSpotlight: publicQaSpotlight(model.qaSpotlight, pageUrl)
      };
    }

    /**
     * @returns {object}
     */
    function announce() {
      const state = publicState();
      if (channel && typeof channel.postMessage === 'function') channel.postMessage(state);
      return state;
    }

    /**
     * One step past a stored tuple. Rolls the epoch when an inner clock is
     * already at its ceiling. Null when that step has no legal slot.
     * @param {number} epoch
     * @param {number} revision
     * @param {number} lamport
     * @returns {{epoch: number, revision: number, lamport: number}|null}
     */
    function steppedClock(epoch, revision, lamport) {
      if (revision >= CLOCK_MAX || lamport >= CLOCK_MAX) {
        if (epoch >= EPOCH_MAX) return null;
        epoch += 1;
        revision = 0;
        lamport = 0;
      }
      revision += 1;
      lamport += 1;
      if (epoch > EPOCH_MAX) return null;
      if (epoch >= EPOCH_MAX && (revision >= CLOCK_MAX || lamport >= CLOCK_MAX)) return null;
      return { epoch: epoch, revision: revision, lamport: lamport };
    }

    /**
     * Next tuple a local publish would emit. Refuses a step that would itself
     * have no successor, so the last pre-terminal tuple is never stored.
     * @returns {{epoch: number, revision: number, lamport: number, writerId: string}|null}
     */
    function followingClock() {
      // #3926 (W8-2): before the first relay read settles there is no next tuple:
      // every control and a direct publish() are no-ops, and the model stays put.
      if (!relaySettled) return null;
      const next = steppedClock(model.epoch, model.revision, model.lamport);
      if (!next || clockWouldStick(next)) return null;
      return { epoch: next.epoch, revision: next.revision, lamport: next.lamport, writerId: model.writerId };
    }

    /**
     * @returns {boolean} False when the next epoch would leave the safe integer range.
     */
    function publish() {
      const clock = followingClock();
      if (!clock) return false;
      model.epoch = clock.epoch;
      model.revision = clock.revision;
      model.lamport = clock.lamport;
      model.applied = {
        epoch: clock.epoch,
        revision: clock.revision,
        lamport: clock.lamport,
        writerId: clock.writerId
      };
      const state = announce();
      render();
      // #3899 (W8-1a): remembered until the relay answers this POST.
      pendingPublishes.push({ epoch: clock.epoch, revision: clock.revision });
      postRelay(state);
      return true;
    }

    /**
     * @param {object|null} body
     * @returns {{state: object, authoritative: boolean}|null}
     */
    function canonicalState(body) {
      if (!body || typeof body !== 'object' || !body.state || typeof body.state !== 'object') return null;
      const state = Object.assign({}, body.state);
      if (state.epoch == null && body.epoch != null) state.epoch = body.epoch;
      if (state.revision == null && body.revision != null) state.revision = body.revision;
      if (state.lamport == null && body.lamport != null) state.lamport = body.lamport;
      if (!state.writerId && body.writerId) state.writerId = body.writerId;
      return { state: state, authoritative: body.authoritative === true || body.canonical === true };
    }

    /**
     * The readable CSRF cookie, using the same cookie name as the dashboard.
     * A missing cookie leaves the header off, which is what an ungated install
     * needs. The value is a request header only and never enters stage state.
     * @param {Document} page
     * @returns {string|null}
     */
    function csrfToken(page) {
      const raw = page && typeof page.cookie === 'string' ? page.cookie : '';
      const pairs = raw.split(';');
      for (let i = 0; i < pairs.length; i += 1) {
        const eq = pairs[i].indexOf('=');
        if (eq < 1) continue;
        if (pairs[i].slice(0, eq).trim() !== 'tc_csrf') continue;
        const encoded = pairs[i].slice(eq + 1).trim();
        try {
          return decodeURIComponent(encoded) || null;
        } catch (err) {
          return encoded || null;
        }
      }
      return null;
    }

    /**
     * @param {object} state
     * @returns {Promise<void>}
     */
    function postRelay(state) {
      if (!relayFetch) return Promise.resolve();
      const generation = relayGeneration;
      // The POST has settled (ack, non-ok or error): this clock is pending no more.
      const settled = () => {
        const at = pendingPublishes.findIndex((p) => p.epoch === state.epoch && p.revision === state.revision);
        if (at !== -1) pendingPublishes.splice(at, 1);
      };
      const headers = { 'content-type': 'application/json', accept: 'application/json' };
      const token = csrfToken(doc);
      if (token) headers['X-CSRF-Token'] = token;
      return Promise.resolve().then(() => relayFetch(RELAY_URL, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({ state: state })
      })).then((res) => {
        if (!res || !res.ok || typeof res.json !== 'function') return null;
        return res.json();
      }).then((body) => {
        settled();
        if (readCanonical(body, generation, false)) announce();
      }).catch(() => { settled(); });
    }

    /**
     * Apply one relay body when it still belongs to the current generation.
     * `trustedFirst` is the bootstrap GET, the open stream, or the recovery
     * poll. A POST ack passes false and cannot rebase the epoch.
     * @param {object|null} body
     * @param {number} generation
     * @param {boolean} trustedFirst
     * @returns {boolean} Whether the model changed.
     */
    function readCanonical(body, generation, trustedFirst) {
      if (generation !== relayGeneration) return false;
      const canonical = canonicalState(body);
      if (!canonical) return false;
      return applyRemote(canonical.state, canonical.authoritative, trustedFirst);
    }

    /**
     * The stream dropped. Snapshots from the generation that owned it are
     * stale, and the next trusted poll may rebase once.
     * @returns {void}
     */
    function beginRecovery() {
      relayGeneration += 1;
      generationAdopted = false;
      relayHeard = false;
    }

    /**
     * @param {object} state
     * @returns {{epoch: number, revision: number, lamport: number, writerId: string}|null}
     */
    function clockOf(state) {
      const epochOmitted = !state || state.epoch == null;
      const epoch = epochOmitted ? 0 : safeInt(state.epoch);
      if (epoch == null) return null;
      const revision = safeInt(state && state.revision);
      if (revision == null) return null;
      const lamport = state.lamport == null ? 0 : safeInt(state.lamport);
      if (lamport == null) return null;
      return {
        epoch: epoch,
        epochOmitted: epochOmitted,
        revision: revision,
        lamport: lamport,
        writerId: sanitizeWriterId(state.writerId)
      };
    }

    /**
     * True when storing this tuple would leave no further publish.
     * The check is one step only: the tuple before the stuck one still fits.
     * @param {{epoch: number, revision: number, lamport: number}} clock
     * @returns {boolean}
     */
    function clockWouldStick(clock) {
      return steppedClock(clock.epoch, clock.revision, clock.lamport) == null;
    }

    /**
     * Higher epoch wins. Equal epochs use revision, then lamport, then writerId.
     * @param {{epoch: number, revision: number, lamport: number, writerId: string}} next
     * @param {{epoch: number, revision: number, lamport: number, writerId: string}} prev
     * @returns {boolean}
     */
    function newer(next, prev) {
      if (next.epoch !== prev.epoch) return next.epoch > prev.epoch;
      if (next.revision !== prev.revision) return next.revision > prev.revision;
      if (next.lamport !== prev.lamport) return next.lamport > prev.lamport;
      return next.writerId > prev.writerId;
    }

    /**
     * An older revision of the epoch already adopted from the server.
     * A different epoch is decided by the client generation, not here.
     * @param {{epoch: number, revision: number}} clock
     * @returns {boolean}
     */
    function canonicalOlder(clock) {
      if (!canonicalSeen || clock.epoch !== canonicalSeen.epoch) return false;
      return clock.revision < canonicalSeen.revision;
    }

    /**
     * True when this canonical snapshot must not change the epoch.
     * Only a trusted read may establish an epoch, or replace one. A POST ack
     * may adopt a snapshot only inside the epoch already applied.
     * @param {{epoch: number}} clock
     * @param {boolean} trustedFirst
     * @returns {boolean}
     */
    function canonicalEpochClosed(clock, trustedFirst) {
      if (!canonicalSeen) {
        if (trustedFirst === true) return false;
        return clock.epoch !== model.applied.epoch;
      }
      if (clock.epoch === canonicalSeen.epoch) return false;
      if (!generationAdopted && trustedFirst === true) return false;
      return true;
    }

    /**
     * True when this snapshot is the one already on screen. The relay moves its
     * clock on every publish, so an equal clock carries equal content. Polling
     * brings the same snapshot back each second, and a redraw would drop the
     * presenter's pick and keyboard focus. It must also be the last snapshot
     * adopted from the server. An unforced equal clock is refused before this.
     * @param {{epoch: number, revision: number, lamport: number, writerId: string}} clock
     * @returns {boolean}
     */
    function alreadyApplied(clock) {
      const applied = model.applied;
      if (clock.epoch !== applied.epoch || clock.revision !== applied.revision) return false;
      if (clock.lamport !== applied.lamport || clock.writerId !== applied.writerId) return false;
      return Boolean(canonicalSeen) && canonicalSeen.epoch === clock.epoch && canonicalSeen.revision === clock.revision;
    }

    /**
     * @returns {boolean} Whether the picked metric is still on the current scene's chart.
     */
    function pickOnChart() {
      if (!model.picked) return false;
      const chart = current().chart || {};
      if (String(chart.id || '') !== model.picked.chartId) return false;
      const items = (chart.kind === 'architecture' ? chart.nodes : chart.series) || [];
      return items.some((item) => String(item.key) === model.picked.key);
    }

    /**
     * @param {object} state
     * @param {boolean} [force] - Adopt a server canonical snapshot even when its tuple does not win.
     * @param {boolean} [trustedFirst] - This body is the generation's trusted relay read, not a POST ack.
     * @returns {boolean} Whether the model changed.
     */
    /**
     * #3899 (W8-1a): the newest revision this window has POSTed in `epoch` and
     * not yet heard back about, or null when nothing is pending there.
     * @param {number} epoch
     * @returns {number|null}
     */
    function newestPendingRevision(epoch) {
      let newest = null;
      pendingPublishes.forEach((p) => {
        if (p.epoch === epoch && (newest === null || p.revision > newest)) newest = p.revision;
      });
      return newest;
    }

    /**
     * The caller's clock the relay carried back on its copy (`state.origin`,
     * #3899): the relay stamps its own writer and clock on every snapshot, so
     * this is the only way a window can recognise the relay's copy of a change
     * as its own, or as its peer's.
     * @param {object} state
     * @returns {{epoch: number, revision: number, writerId: string}|null}
     */
    function originOf(state) {
      const origin = state.origin;
      if (!origin || typeof origin !== 'object') return null;
      const epoch = safeInt(origin.epoch);
      const revision = safeInt(origin.revision);
      const writerId = sanitizeWriterId(origin.writerId);
      if (epoch === null || revision === null || !writerId) return null;
      return { epoch: epoch, revision: revision, writerId: writerId };
    }

    /**
     * #3899 (W8-1a): an authoritative snapshot in the same epoch, from this
     * window's own writer, older than the newest clock still in flight: the
     * relay's delayed copy of a change this window has already superseded.
     * @param {{epoch: number, revision: number, writerId: string}} clock - The snapshot's origin clock, else its own
     * @returns {boolean}
     */
    function delayedOwnEcho(clock) {
      if (clock.writerId !== model.writerId) return false;
      const newest = newestPendingRevision(clock.epoch);
      return newest !== null && clock.revision < newest;
    }

    /**
     * #3899 (W8-1b): within RELAY_SETTLE_MS of adopting a tuple from the peer
     * channel, an older authoritative snapshot in the same epoch from the same
     * writer is the relay still catching up; after that window authority wins.
     * @param {{epoch: number, revision: number, writerId: string}} clock - The snapshot's origin clock, else its own
     * @returns {boolean}
     */
    function withinPeerSettle(clock) {
      if (peerAdoptedAt == null) return false;
      if (clock.epoch !== model.applied.epoch || clock.writerId !== model.applied.writerId) return false;
      if (clock.revision >= model.applied.revision) return false;
      return nowMs() - peerAdoptedAt < RELAY_SETTLE_MS;
    }

    function applyRemote(state, force, trustedFirst) {
      if (!state || typeof state !== 'object') return false;
      const clock = clockOf(state);
      if (!clock) return false;
      if (force && clock.epochOmitted && model.applied.epoch > 0) clock.epoch = model.applied.epoch;
      if (clockWouldStick(clock)) return false;
      if (force && canonicalEpochClosed(clock, trustedFirst)) return false;
      // The two in-flight guards read the writer's own clock, which the relay
      // carries back as `origin`; a snapshot without one is judged by its own.
      const origin = force ? (originOf(state) || clock) : clock;
      if (force && delayedOwnEcho(origin)) return false;
      if (force && withinPeerSettle(origin)) return false;
      if (force && canonicalOlder(clock)) return false;
      if (!force && clock.epoch > model.applied.epoch + 1) return false;
      if (!force && !newer(clock, model.applied)) return false;
      if (force && alreadyApplied(clock)) {
        if (trustedFirst === true) generationAdopted = true;
        return false;
      }
      const before = current();
      const sameEpoch = clock.epoch === model.epoch;
      model.epoch = clock.epoch;
      model.revision = clock.revision;
      model.lamport = sameEpoch ? Math.max(model.lamport, clock.lamport) : clock.lamport;
      model.applied = {
        epoch: clock.epoch,
        revision: clock.revision,
        lamport: clock.lamport,
        writerId: clock.writerId
      };
      if (force) {
        canonicalSeen = { epoch: clock.epoch, revision: clock.revision };
        if (trustedFirst === true) generationAdopted = true;
      }
      if (Array.isArray(state.scenes) && state.scenes.length) {
        const previous = model.scenes;
        model.scenes = take(state.scenes, MAX_SCENES).map((scene) => {
          const clean = publicScene(scene);
          const localScene = previous.find((item) => item.id && item.id === clean.id);
          clean.notes = localScene && localScene.notes ? clip(localScene.notes, MAX_TEXT) : '';
          clean.cues = localScene && localScene.cues ? localScene.cues.slice(0, MAX_CITATIONS).map((cue) => clip(cue, MAX_TEXT)) : [];
          return clean;
        });
      }
      model.sceneIndex = clampIndex(state.sceneIndex);
      model.spotlight = publicSpotlight(state.spotlight);
      const pushed = publicPushed(state.pushedAnswer);
      if (pushed && !pushed.sceneId) {
        const scene = model.scenes[clampIndex(model.sceneIndex)];
        pushed.sceneId = scene ? scene.id : '';
      }
      model.pushedAnswer = pushed;
      if (!pickOnChart()) model.picked = null;
      if (Object.prototype.hasOwnProperty.call(state, 'qaSession')) {
        model.qaSession = publicQaSession(state.qaSession, pageUrl);
      }
      if (Object.prototype.hasOwnProperty.call(state, 'qaSpotlight')) {
        model.qaSpotlight = publicQaSpotlight(state.qaSpotlight, pageUrl);
      }
      // The relay's reply to our own push or reset lands here too, on the same
      // scene. Only a new scene or a new prepared answer may refill the box.
      const after = current();
      const changed = after.id !== before.id || after.answer !== before.answer;
      if (answerInput && changed && answerInput.value === answerPrefill) fillAnswer();
      render();
      return true;
    }

    /**
     * @returns {Promise<void>}
     */
    /**
     * The first relay read, bounded (#3926, W8-2): after FIRST_READ_TIMEOUT_MS the
     * request is aborted where the host allows and the read settles as a failure,
     * so the deck becomes usable as this window's own and says so. A read that
     * fails before that (a refused connection, a 502, a 401) says so too (#4082).
     * Only the first read is bounded; the polls and the stream after it are not.
     * @returns {Promise<void>}
     */
    function firstRead() {
      if (!relayFetch) return Promise.resolve();
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let giveUp = null;
      const bound = new Promise((resolve) => { giveUp = resolve; });
      // Without a one-shot timer (a host with no setTimeout) the first read is simply not bounded.
      firstReadHandle = after ? after(FIRST_READ_TIMEOUT_MS, () => {
        firstReadHandle = null;
        firstReadFailed();
        if (controller) { try { controller.abort(); } catch (err) { /* already settled */ } }
        giveUp();
      }) : null;
      const read = pull(controller ? controller.signal : null).then((answered) => {
        if (firstReadHandle != null) { clearAfter(firstReadHandle); firstReadHandle = null; }
        if (!answered) firstReadFailed();
      });
      return Promise.race([read, bound]);
    }

    /**
     * The first read got no answer, so the bar says so, unless the stream, opened
     * at the same time, is already open: then the relay is there (#4082).
     * @returns {void}
     */
    function firstReadFailed() {
      if (!relayHeard) relayUnanswered = true;
    }

    /**
     * A trusted read got an answer (a GET, or the stream opening), which ends the "not answering" line (#3926).
     * An answer without a state counts: the relay has none until somebody
     * publishes, and the line would otherwise outlast the failure (#4082).
     * @returns {void}
     */
    function relayAnswered() {
      relayHeard = true;
      if (relayUnanswered) { relayUnanswered = false; paintStatus(); }
    }

    /**
     * @param {AbortSignal|null} [signal] - Bounds the first read only.
     * @returns {Promise<boolean>} Whether the relay answered with a body; never rejects.
     */
    function pull(signal) {
      if (!relayFetch) return Promise.resolve(false);
      const generation = relayGeneration;
      const init = { method: 'GET', headers: { accept: 'application/json' } };
      if (signal) init.signal = signal;
      return Promise.resolve().then(() => relayFetch(RELAY_URL, init)).then((res) => {
        if (!res || !res.ok || typeof res.json !== 'function') return null;
        return res.json();
      }).then((body) => {
        if (body === null) return false;
        relayAnswered();
        readCanonical(body, generation, true);
        return true;
      }).catch(() => false);
    }

    /**
     * @returns {void}
     */
    function watchRelay() {
      if (!relayFetch) return;
      const Factory = typeof options.eventSource === 'function'
        ? options.eventSource
        : (typeof EventSource === 'function' ? EventSource : null);
      if (!Factory) {
        pollHandle = every(1000, () => { pull(); });
        return;
      }
      try {
        stream = new Factory(RELAY_URL);
      } catch (err) {
        pollHandle = every(1000, () => { pull(); });
        return;
      }
      const generation = relayGeneration;
      if (stream && typeof stream.addEventListener === 'function') {
        // An open stream is an answer by itself: a relay that holds no state yet
        // sends no frame until somebody publishes (#4082).
        stream.addEventListener('open', () => { if (generation === relayGeneration) relayAnswered(); });
        stream.addEventListener('stage', (event) => {
          if (generation !== relayGeneration) return;
          try {
            const canonical = canonicalState(JSON.parse(event.data));
            if (canonical) applyRemote(canonical.state, canonical.authoritative, true);
          } catch (err) { /* ignore a bad frame */ }
        });
      }
      if (stream) {
        let streamFailed = false;
        stream.onerror = () => {
          if (streamFailed) return;
          streamFailed = true;
          const failed = stream;
          stream = null;
          if (failed && typeof failed.close === 'function') failed.close();
          beginRecovery();
          if (pollHandle == null) pollHandle = every(1000, () => { pull(); });
        };
      }
    }

    return {
      mode: mode,
      root: root,
      ready: ready,
      getState: publicState,
      destroy() {
        if (timerHandle != null) cancel(timerHandle);
        if (pollHandle != null) cancel(pollHandle);
        if (firstReadHandle != null) clearAfter(firstReadHandle);
        if (stream && typeof stream.close === 'function') stream.close();
        if (channel && typeof channel.close === 'function') channel.close();
      }
    };
  }

  /**
   * @param {object} options
   * @returns {object|null}
   */
  function openChannel(options) {
    if (typeof options.channelFactory === 'function') {
      try { return options.channelFactory(); } catch (err) { return null; }
    }
    if (typeof BroadcastChannel !== 'function') return null;
    try { return new BroadcastChannel(CHANNEL); } catch (err) { return null; }
  }

  /**
   * Mount the stage when this document was opened as one of the two windows.
   * @returns {void}
   */
  function boot() {
    if (typeof document === 'undefined') return;
    const search = typeof location !== 'undefined' ? location.search : '';
    if (!readMode(search)) return;
    let reduced = false;
    try {
      reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches === true;
    } catch (err) { reduced = false; }
    createStage(document, {
      search: search,
      pageUrl: typeof location !== 'undefined' ? location.href : '/',
      reducedMotion: reduced
    });
  }

  root.tcTangleLensReadMode = readMode;
  root.tcTangleLensFormatElapsed = formatElapsed;
  root.tcTangleLensIsPublicHttpUrl = isPublicHttpUrl;
  root.tcTangleLensAudienceUrl = audienceUrl;
  root.tcTangleLensDemoScenes = demoScenes;
  root.tcTangleLensMeetupPreset = meetupPreset;
  root.tcTangleLensQrMatrix = qrMatrix;
  root.tcTangleLensQaJoinUrl = qaJoinUrl;
  root.tcTangleLensCreateStage = createStage;
  root.tcTangleLensChannel = CHANNEL;
  root.tcTangleLensRelayUrl = RELAY_URL;
  boot();
})(typeof window !== 'undefined' ? window : globalThis);
