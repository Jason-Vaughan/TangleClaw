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
 */
(function (root) {
  const CHANNEL = 'tanglelens_stage';
  const RELAY_URL = '/api/v6/tanglelens/stage-state';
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
      const row = el(doc, 'div', kind === 'architecture' ? 'tanglelens-node' : 'tanglelens-bar');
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
      if (onPick) row.addEventListener('click', () => onPick(chartId, key));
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
   *   cancel?: function(any): void, openWindow?: function(string): void,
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
      scenes: (options.scenes || demoScenes()).map((scene) => Object.assign(publicScene(scene), {
        notes: scene.notes ? String(scene.notes) : '',
        cues: Array.isArray(scene.cues) ? scene.cues.map((cue) => String(cue)) : []
      }))
    };
    const started = typeof options.now === 'function' ? options.now() : Date.now();
    const relayFetch = typeof options.relayFetch === 'function'
      ? options.relayFetch
      : (typeof fetch === 'function' ? fetch : null);
    const every = typeof options.every === 'function' ? options.every : (ms, fn) => setInterval(fn, ms);
    const cancel = typeof options.cancel === 'function' ? options.cancel : (id) => clearInterval(id);
    let timerHandle = null;
    let pollHandle = null;
    let stream = null;
    let canonicalSeen = null;
    let relayGeneration = 1;
    let generationAdopted = false;
    const channel = openChannel(options);

    const root = el(doc, 'div', 'tanglelens-stage tanglelens-stage-' + mode);
    root.id = 'tanglelensStage';
    doc.body.classList.add('tanglelens-active');
    doc.body.classList.add(mode === 'audience' ? 'tanglelens-audience' : 'tanglelens-presenter');
    doc.body.appendChild(root);

    const canvas = el(doc, 'section', 'tanglelens-canvas');
    canvas.setAttribute('aria-label', mode === 'audience' ? 'Audience stage' : 'Stage preview');
    let notesNode = null;
    let cuesNode = null;
    let thumbsNode = null;
    let timerNode = null;
    let answerInput = null;

    if (mode === 'audience') {
      const frame = el(doc, 'div', 'tanglelens-audience-frame');
      frame.appendChild(canvas);
      root.appendChild(frame);
    } else {
      root.appendChild(renderDeck(doc));
    }
    render();
    if (channel && typeof channel.addEventListener === 'function') {
      channel.addEventListener('message', (event) => applyRemote(event && event.data));
    }
    const ready = pull().then(() => undefined);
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
      deck.appendChild(bar);
      thumbsNode = el(owner, 'div', 'tanglelens-thumbs');
      deck.appendChild(thumbsNode);
      const body = el(owner, 'div', 'tanglelens-deck-body');
      const preview = el(owner, 'div', 'tanglelens-preview');
      preview.appendChild(el(owner, 'p', 'tanglelens-preview-label', 'Stage preview'));
      preview.appendChild(canvas);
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
      return node;
    }

    /**
     * @returns {object}
     */
    function current() {
      const index = clampIndex(model.sceneIndex);
      return model.scenes[index];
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
        spotlight: model.spotlight
      };
    }

    /**
     * @returns {void}
     */
    function render() {
      renderCanvas(doc, canvas, viewOf(), mode === 'presenter' ? pickMetric : null);
      if (mode !== 'presenter') return;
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
      if (answerInput) answerInput.value = current().answer || '';
      publish();
    }

    /**
     * @param {string} chartId
     * @param {string} key
     * @returns {void}
     */
    function pickMetric(chartId, key) {
      model.picked = { chartId: chartId, key: key };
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
      publish();
    }

    /**
     * @returns {void}
     */
    function spotlightMetric() {
      const scene = current();
      const chart = scene.chart || {};
      const items = chart.kind === 'architecture' ? chart.nodes : chart.series;
      const picked = model.picked && items.some((item) => String(item.key) === model.picked.key)
        ? model.picked
        : null;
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
      publish();
    }

    /**
     * @returns {void}
     */
    function launch() {
      const url = audienceUrl(options.pageUrl || (typeof location !== 'undefined' ? location.href : '/'));
      if (typeof options.openWindow === 'function') options.openWindow(url);
      else if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, 'tanglelens-audience', 'noopener,width=1280,height=720');
      }
    }

    /**
     * @returns {object}
     */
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
        scenes: model.scenes.map(publicScene)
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
        if (readCanonical(body, generation, false)) announce();
      }).catch(() => undefined);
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
     * @param {object} state
     * @param {boolean} [force] - Adopt a server canonical snapshot even when its tuple does not win.
     * @param {boolean} [trustedFirst] - This body is the generation's trusted relay read, not a POST ack.
     * @returns {boolean} Whether the model changed.
     */
    function applyRemote(state, force, trustedFirst) {
      if (!state || typeof state !== 'object') return false;
      const clock = clockOf(state);
      if (!clock) return false;
      if (force && clock.epochOmitted && model.applied.epoch > 0) clock.epoch = model.applied.epoch;
      if (clockWouldStick(clock)) return false;
      if (force && canonicalEpochClosed(clock, trustedFirst)) return false;
      if (force && canonicalOlder(clock)) return false;
      if (!force && clock.epoch > model.applied.epoch + 1) return false;
      if (!force && !newer(clock, model.applied)) return false;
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
      model.picked = null;
      render();
      return true;
    }

    /**
     * @returns {Promise<void>}
     */
    function pull() {
      if (!relayFetch) return Promise.resolve();
      const generation = relayGeneration;
      return Promise.resolve().then(() => relayFetch(RELAY_URL, {
        method: 'GET',
        headers: { accept: 'application/json' }
      })).then((res) => {
        if (!res || !res.ok || typeof res.json !== 'function') return null;
        return res.json();
      }).then((body) => {
        readCanonical(body, generation, true);
      }).catch(() => undefined);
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
    createStage(document, { search: search, pageUrl: typeof location !== 'undefined' ? location.href : '/' });
  }

  root.tcTangleLensReadMode = readMode;
  root.tcTangleLensFormatElapsed = formatElapsed;
  root.tcTangleLensIsPublicHttpUrl = isPublicHttpUrl;
  root.tcTangleLensAudienceUrl = audienceUrl;
  root.tcTangleLensDemoScenes = demoScenes;
  root.tcTangleLensCreateStage = createStage;
  root.tcTangleLensChannel = CHANNEL;
  root.tcTangleLensRelayUrl = RELAY_URL;
  boot();
})(typeof window !== 'undefined' ? window : globalThis);
