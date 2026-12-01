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
 *   EventSource on that same URL, event name "stage", same JSON payload.
 * A 404, a network error, or a missing EventSource leaves the channel in
 * charge. Speaker notes and talk-track cues are never put on the wire.
 */
(function (root) {
  const CHANNEL = 'tanglelens_stage';
  const RELAY_URL = '/api/v6/tanglelens/stage-state';
  const BADGES = Object.freeze({
    verified: 'Verified',
    inferred: 'Inferred',
    unverified: 'Unverified'
  });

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
   * Audience citations link only to public http(s) URLs. Local, file, and
   * loopback targets stay plain text so the shared screen has no secret path.
   * @param {string} url
   * @returns {boolean}
   */
  function isPublicHttpUrl(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    if (/^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::|\/|$)/i.test(url)) return false;
    return true;
  }

  /**
   * @param {string} pageUrl
   * @returns {string}
   */
  function audienceUrl(pageUrl) {
    const url = new URL(pageUrl || '/', 'http://127.0.0.1');
    url.searchParams.set('tanglelens', 'audience');
    return url.toString();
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
      id: scene && scene.id ? String(scene.id) : '',
      title: scene && scene.title ? String(scene.title) : '',
      headline: scene && scene.headline ? String(scene.headline) : '',
      chart: {
        id: chart.id ? String(chart.id) : '',
        kind: chart.kind === 'architecture' ? 'architecture' : 'bars',
        caption: chart.caption ? String(chart.caption) : '',
        series: Array.isArray(chart.series) ? chart.series.map(publicPoint) : [],
        nodes: Array.isArray(chart.nodes) ? chart.nodes.map(publicPoint) : []
      },
      answer: scene && scene.answer ? String(scene.answer) : '',
      citations: Array.isArray(scene && scene.citations) ? scene.citations.map(publicCitation) : [],
      epistemicStatus: knownStatus(scene && scene.epistemicStatus)
    };
  }

  /**
   * @param {object} point
   * @returns {{key: string, label: string, value: number}}
   */
  function publicPoint(point) {
    return {
      key: point && point.key != null ? String(point.key) : '',
      label: point && point.label != null ? String(point.label) : '',
      value: Number(point && point.value) || 0
    };
  }

  /**
   * @param {object} citation
   * @returns {{evidenceId: string, type: string, label: string, url: string}}
   */
  function publicCitation(citation) {
    return {
      evidenceId: citation && citation.evidenceId ? String(citation.evidenceId) : '',
      type: citation && citation.type ? String(citation.type) : '',
      label: citation && citation.label ? String(citation.label) : '',
      url: citation && citation.url ? String(citation.url) : ''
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
   * @param {HTMLElement} node
   * @returns {void}
   */
  function clear(node) {
    node.textContent = '';
    if (node.childNodes) node.childNodes.length = 0;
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
   *   pageUrl?: string}} [opts]
   * @returns {object|null} Null when the page is not a stage window.
   */
  function createStage(doc, opts) {
    const options = opts || {};
    const mode = options.mode || readMode(options.search || '');
    if (mode !== 'presenter' && mode !== 'audience') return null;
    if (!doc || !doc.body || typeof doc.createElement !== 'function') return null;

    const model = {
      revision: 0,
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
      return {
        title: scene.title,
        headline: scene.headline,
        chart: scene.chart,
        answerText: pushed && pushed.text ? pushed.text : scene.answer,
        citations: pushed && Array.isArray(pushed.citations) ? pushed.citations : scene.citations,
        epistemicStatus: pushed && pushed.epistemicStatus ? pushed.epistemicStatus : scene.epistemicStatus,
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
      if (next === model.sceneIndex && model.revision > 0) {
        model.sceneIndex = next;
        return;
      }
      model.sceneIndex = next;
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
      const scene = current();
      model.pushedAnswer = {
        text: text,
        citations: scene.citations.map(publicCitation),
        epistemicStatus: knownStatus(scene.epistemicStatus)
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
    function publicState() {
      return {
        revision: model.revision,
        sceneIndex: clampIndex(model.sceneIndex),
        spotlight: model.spotlight,
        pushedAnswer: model.pushedAnswer,
        scenes: model.scenes.map(publicScene)
      };
    }

    /**
     * @returns {void}
     */
    function publish() {
      model.revision += 1;
      const state = publicState();
      if (channel && typeof channel.postMessage === 'function') channel.postMessage(state);
      render();
      postRelay(state);
    }

    /**
     * @param {object} state
     * @returns {Promise<void>}
     */
    function postRelay(state) {
      if (!relayFetch) return Promise.resolve();
      return Promise.resolve().then(() => relayFetch(RELAY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ state: state })
      })).then(() => undefined).catch(() => undefined);
    }

    /**
     * @param {object} state
     * @returns {void}
     */
    function applyRemote(state) {
      if (!state || typeof state !== 'object') return;
      const revision = Number(state.revision) || 0;
      if (!(revision > model.revision)) return;
      model.revision = revision;
      if (Array.isArray(state.scenes) && state.scenes.length) {
        model.scenes = state.scenes.map((scene) => {
          const clean = publicScene(scene);
          const local = model.scenes.find((item) => item.id && item.id === clean.id);
          clean.notes = local && local.notes ? local.notes : '';
          clean.cues = local && local.cues ? local.cues.slice() : [];
          return clean;
        });
      }
      model.sceneIndex = clampIndex(state.sceneIndex);
      model.spotlight = state.spotlight && state.spotlight.key ? {
        chartId: String(state.spotlight.chartId || ''),
        key: String(state.spotlight.key),
        caption: state.spotlight.caption ? String(state.spotlight.caption) : ''
      } : null;
      model.pushedAnswer = state.pushedAnswer && state.pushedAnswer.text ? {
        text: String(state.pushedAnswer.text),
        citations: Array.isArray(state.pushedAnswer.citations) ? state.pushedAnswer.citations.map(publicCitation) : [],
        epistemicStatus: knownStatus(state.pushedAnswer.epistemicStatus)
      } : null;
      render();
    }

    /**
     * @returns {Promise<void>}
     */
    function pull() {
      if (!relayFetch) return Promise.resolve();
      return Promise.resolve().then(() => relayFetch(RELAY_URL, {
        method: 'GET',
        headers: { accept: 'application/json' }
      })).then((res) => {
        if (!res || !res.ok || typeof res.json !== 'function') return null;
        return res.json();
      }).then((body) => {
        if (body && body.state) applyRemote(body.state);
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
      if (stream && typeof stream.addEventListener === 'function') {
        stream.addEventListener('stage', (event) => {
          try { applyRemote(JSON.parse(event.data).state); } catch (err) { /* ignore a bad frame */ }
        });
      }
      if (stream) {
        stream.onerror = () => {
          if (typeof stream.close === 'function') stream.close();
          stream = null;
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
