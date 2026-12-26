'use strict';
/**
 * Presenter live Q&A console (#3432).
 *
 * Mounts on `?tanglelens=presenter` only. It reads the audience queue from
 * the #3431 operator routes, and the only thing it writes to the stage relay
 * is a bounded `qaSession` plus, when a card is approved and still grounded,
 * one `qaSpotlight`. Operator notes, drafts that are not approved, and
 * connection metadata stay on this deck.
 */
(function (global) {
  const QR_MODES = Object.freeze(['hidden', 'corner', 'bumper']);
  const GROUP_ORDER = Object.freeze(['drafting', 'review', 'projected', 'dismissed']);
  const GROUP_LABELS = Object.freeze({
    drafting: 'Incoming / Drafting AI Answer…',
    review: 'Ready for Review',
    projected: 'Projected Live on Stage',
    dismissed: 'Dismissed'
  });
  const QR_LABELS = Object.freeze({
    hidden: 'Hidden',
    corner: 'Corner Badge',
    bumper: 'Full-Screen Ask-a-Question Bumper'
  });
  const STORAGE_KEY = 'tanglelens-qa-session';
  /** The parts of a card that can hold the focus. */
  const CARD_CONTROLS = Object.freeze(['data-qa-editor', 'data-qa-note', 'data-qa-save', 'data-qa-approve', 'data-qa-dismiss']);

  /**
   * A QR mode the stage contract names, or hidden.
   * @param {*} mode
   * @returns {'hidden'|'corner'|'bumper'}
   */
  function normalizeQrMode(mode) {
    return QR_MODES.indexOf(mode) === -1 ? 'hidden' : mode;
  }

  /**
   * Whether a hostname is safe to put on the audience stage.
   * IP literals that are not public, and local names, are refused.
   * IPv6 literals are refused: citation hosts are names.
   * @param {string} hostname
   * @returns {boolean}
   */
  function hostAllowed(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
    if (!host || host.indexOf(':') !== -1) return false;
    const labels = host.split('.');
    const last = labels[labels.length - 1];
    if (last === 'local' || last === 'localhost' || host === 'localhost.localdomain') return false;
    const parts = host.split('.');
    if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return true;
    const nums = parts.map((part) => Number(part));
    if (nums.some((num) => num > 255)) return false;
    const a = nums[0];
    const b = nums[1];
    if (a === 10 || a === 127 || a === 0) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 0 || b === 168)) return false;
    if (a === 192 && b === 88 && nums[2] === 99) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && nums[2] === 100) return false;
    if (a === 203 && b === 0 && nums[2] === 113) return false;
    if (a >= 224) return false;
    return true;
  }

  /**
   * A citation URL with credentials, query, and fragment removed.
   * Anything that is not a public http(s) URL becomes empty.
   * @param {*} value
   * @returns {string}
   */
  function publicCitationUrl(value) {
    let parsed;
    try {
      parsed = new URL(String(value == null ? '' : value).slice(0, 500));
    } catch (err) { // prawduct:allow prawduct/broad-except -- a citation that is not a URL is stored as no URL
      return '';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    if (!hostAllowed(parsed.hostname)) return '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  }

  /**
   * One citation the audience stage may show.
   * @param {*} citation
   * @returns {{evidenceId: string, type: string, label: string, url: string}|null}
   */
  function publicCitation(citation) {
    if (!citation || typeof citation !== 'object') return null;
    const evidenceId = typeof citation.evidenceId === 'string' ? citation.evidenceId.trim().slice(0, 120) : '';
    if (!evidenceId) return null;
    return {
      evidenceId,
      type: typeof citation.type === 'string' ? citation.type.slice(0, 40) : '',
      label: typeof citation.label === 'string' ? citation.label.slice(0, 200) : evidenceId,
      url: publicCitationUrl(citation.url)
    };
  }

  /**
   * The chart target the engine named, or null when either half is missing.
   * @param {*} action
   * @returns {{chartId: string, key: string}|null}
   */
  function chartHighlightFrom(action) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
    const chartId = typeof action.targetChartId === 'string' ? action.targetChartId.trim().slice(0, 80) : '';
    const key = typeof action.targetKey === 'string' ? action.targetKey.trim().slice(0, 80) : '';
    if (!chartId || !key) return null;
    return { chartId, key };
  }

  /**
   * Which presenter group a queue row belongs in.
   * A pending row is ready only when the backend still calls it grounded.
   * @param {*} item
   * @returns {'drafting'|'review'|'projected'|'dismissed'}
   */
  function classifyItem(item) {
    if (!item || typeof item !== 'object') return 'dismissed';
    if (item.status === 'dismissed') return 'dismissed';
    const grounded = (item.epistemicStatus === 'verified' || item.epistemicStatus === 'inferred')
      && Array.isArray(item.citations) && item.citations.length > 0;
    if (item.status === 'approved') return grounded ? 'projected' : 'drafting';
    if (item.status !== 'pending_review') return 'dismissed';
    return grounded ? 'review' : 'drafting';
  }

  /**
   * The approved card the audience may see. Anything else is null.
   * `answer` is the approved draft. The draft field name is not copied.
   * @param {*} item
   * @returns {object|null}
   */
  function spotlightFrom(item) {
    if (classifyItem(item) !== 'projected') return null;
    if (item.epistemicStatus !== 'verified' && item.epistemicStatus !== 'inferred') return null;
    const citations = (Array.isArray(item.citations) ? item.citations : []).map(publicCitation).filter(Boolean);
    if (!citations.length) return null;
    const spotlight = {
      status: 'approved',
      id: String(item.id).slice(0, 80),
      question: typeof item.question === 'string' ? item.question.slice(0, 280) : '',
      answer: typeof item.draftAnswerMarkdown === 'string' ? item.draftAnswerMarkdown.slice(0, 2000) : '',
      citations,
      epistemicStatus: item.epistemicStatus,
      chartHighlight: chartHighlightFrom(item.suggestedChartAction)
    };
    if (typeof item.participantName === 'string' && item.participantName.trim()) {
      spotlight.participantName = item.participantName.trim().slice(0, 40);
    }
    return spotlight;
  }

  /**
   * The session fields the stage is allowed to store.
   * @param {{code?: string, status?: string, qrMode?: string}|null} session
   * @returns {{code: string, qrMode: string, status: string}|null}
   */
  function sessionProjection(session) {
    if (!session || typeof session.code !== 'string' || !session.code) return null;
    return {
      code: session.code.slice(0, 6),
      qrMode: normalizeQrMode(session.qrMode),
      status: session.status === 'open' ? 'open' : 'closed'
    };
  }

  /**
   * Scenes copied without private presenter notes or cues.
   * @param {*} scenes
   * @returns {object[]}
   */
  function publicScenes(scenes) {
    return (Array.isArray(scenes) ? scenes : []).map((scene) => {
      const source = scene && typeof scene === 'object' ? scene : {};
      const copy = {};
      Object.keys(source).forEach((key) => {
        if (key === 'notes' || key === 'cues') return;
        copy[key] = source[key];
      });
      return copy;
    });
  }

  /**
   * The stage POST body. Existing public stage fields are kept so a relay
   * that only stores those fields does not wipe the show. The Q&A fields
   * are the bounded projection and nothing else.
   * @param {*} current
   * @param {object|null} qaSession
   * @param {object|null} qaSpotlight
   * @returns {{state: object}}
   */
  function publishState(current, qaSession, qaSpotlight) {
    const source = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    const index = Number(source.sceneIndex);
    return {
      state: {
        sceneIndex: Number.isFinite(index) ? Math.floor(index) : 0,
        spotlight: source.spotlight == null ? null : source.spotlight,
        pushedAnswer: source.pushedAnswer == null ? null : source.pushedAnswer,
        scenes: publicScenes(source.scenes),
        qaSession: sessionProjection(qaSession),
        qaSpotlight: qaSpotlight && qaSpotlight.status === 'approved' ? qaSpotlight : null
      }
    };
  }

  /**
   * Headers for an operator write. The token rides the header only.
   * @param {string} [token]
   * @returns {Object<string, string>}
   */
  function writeHeaders(token) {
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (typeof token === 'string' && token) headers['X-CSRF-Token'] = token;
    return headers;
  }

  /**
   * The operator token, from the dashboard helper or the readable cookie.
   * A missing token is an ungated install, not a failure.
   * @returns {string}
   */
  function csrfValue() {
    if (typeof global.tcCsrfToken === 'function') {
      let value = '';
      try {
        value = global.tcCsrfToken();
      } catch (err) { // prawduct:allow prawduct/broad-except -- no cookie reader means no operator token
        value = '';
      }
      if (typeof value === 'string' && value) return value;
    }
    const doc = global.document;
    const raw = doc && typeof doc.cookie === 'string' ? doc.cookie : '';
    const pairs = raw.split(';');
    for (let i = 0; i < pairs.length; i += 1) {
      const eq = pairs[i].indexOf('=');
      if (eq < 1) continue;
      if (pairs[i].slice(0, eq).trim() !== 'tc_csrf') continue;
      const encoded = pairs[i].slice(eq + 1).trim();
      try {
        return decodeURIComponent(encoded);
      } catch (err) { // prawduct:allow prawduct/broad-except -- a raw cookie value is still the token
        return encoded;
      }
    }
    return '';
  }

  /**
   * One JSON call to the operator API. The token is a header on writes.
   * @param {string} method
   * @param {string} url
   * @param {object} [payload]
   * @returns {Promise<{status: number, body: object|null}>}
   */
  async function browserRequest(method, url, payload) {
    if (typeof global.fetch !== 'function') return { status: 0, body: null };
    const verb = String(method || 'GET').toUpperCase();
    const headers = { Accept: 'application/json' };
    if (verb !== 'GET') {
      headers['Content-Type'] = 'application/json';
      const token = csrfValue();
      if (token) headers['X-CSRF-Token'] = token;
    }
    const init = { method: verb, credentials: 'same-origin', headers };
    if (verb !== 'GET' && payload !== undefined) init.body = JSON.stringify(payload);
    let response = null;
    try {
      response = await global.fetch(url, init);
    } catch (err) { // prawduct:allow prawduct/broad-except -- a dropped network is a failed call, not a thrown action
      return { status: 0, body: null };
    }
    let body = null;
    try {
      body = typeof response.json === 'function' ? await response.json() : null;
    } catch (err) { // prawduct:allow prawduct/broad-except -- an empty refusal body is not JSON
      body = null;
    }
    return { status: response && response.status, body };
  }

  /**
   * The current public stage snapshot. A failed read is null so a publish
   * cannot replace the show with an empty one. An empty relay is a blank
   * show, which a first Q&A publish is allowed to start.
   * @returns {Promise<object|null>}
   */
  async function readStageState() {
    const response = await browserRequest('GET', '/api/v6/tanglelens/stage-state');
    if (!response || response.status !== 200 || !response.body || typeof response.body !== 'object') return null;
    const state = response.body.state;
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      return { sceneIndex: 0, spotlight: null, pushedAnswer: null, scenes: [] };
    }
    return state;
  }

  /**
   * Whether two stage session projections are the same public triple.
   * @param {object|null} sent
   * @param {*} got
   * @returns {boolean}
   */
  function sameQaSession(sent, got) {
    if (sent == null) return got == null;
    if (!got || typeof got !== 'object' || Array.isArray(got)) return false;
    return got.code === sent.code && got.qrMode === sent.qrMode && got.status === sent.status;
  }

  /**
   * The canonical stage body repeats the Q&A fields this deck just sent.
   * A 200 that omits them, or returns a different card, is not a publish.
   * @param {object} sent
   * @param {object|null} body
   * @returns {boolean}
   */
  function stageEchoes(sent, body) {
    const state = body && body.state;
    if (!sent || !state || typeof state !== 'object' || Array.isArray(state)) return false;
    if (!Object.prototype.hasOwnProperty.call(state, 'qaSession')) return false;
    if (!Object.prototype.hasOwnProperty.call(state, 'qaSpotlight')) return false;
    if (!sameQaSession(sent.qaSession, state.qaSession)) return false;
    if (sent.qaSpotlight == null) return state.qaSpotlight == null;
    if (!state.qaSpotlight || typeof state.qaSpotlight !== 'object') return false;
    return state.qaSpotlight.id === sent.qaSpotlight.id && state.qaSpotlight.status === 'approved';
  }

  /**
   * @param {Document} doc
   * @param {string} tag
   * @param {Object<string, string>} [attrs]
   * @param {string} [text]
   * @returns {HTMLElement}
   */
  function el(doc, tag, attrs, text) {
    const node = doc.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach((key) => node.setAttribute(key, attrs[key]));
    }
    if (text != null) node.textContent = text;
    return node;
  }

  /**
   * The store the caller named, including an explicit null.
   * A missing option falls back to localStorage. A throwing getter is no store.
   * @param {object} opts
   * @returns {Storage|null}
   */
  function presenterStore(opts) {
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'storage')) {
      const given = opts.storage;
      return given && typeof given.getItem === 'function' ? given : null;
    }
    try {
      const storage = global.localStorage;
      if (storage && typeof storage.getItem === 'function') return storage;
    } catch (err) { // prawduct:allow prawduct/broad-except -- blocked storage is no persistence, not a crash
      return null;
    }
    return null;
  }

  /**
   * Build and own the moderation deck.
   * `request(method, url, body)` resolves `{status, body}`.
   * `readStage` resolves the current public stage state, or null.
   * @param {object} options
   * @returns {object}
   */
  function createPresenterQa(options) {
    const opts = options || {};
    const doc = opts.document;
    if (!doc || typeof doc.createElement !== 'function') return null;
    const request = typeof opts.request === 'function' ? opts.request : browserRequest;
    const readStage = typeof opts.readStage === 'function' ? opts.readStage : readStageState;
    const storage = presenterStore(opts);
    const every = typeof opts.every === 'function' ? opts.every : (ms, fn) => setInterval(fn, ms);
    const cancel = typeof opts.cancel === 'function' ? opts.cancel : (id) => clearInterval(id);
    const urlReportId = typeof opts.reportId === 'string' ? opts.reportId.trim() : '';
    let session = { code: '', status: 'closed', reportId: urlReportId, qrMode: 'hidden' };
    let questions = [];
    let spotlight = null;
    let pendingClearId = '';
    let recoverOpen = false;
    let pendingStageClose = false;
    let stageCloseStatus = '';
    let queueGeneration = 0;
    const draftText = {};
    const noteText = {};
    let pinDraft = null;
    let forgetLocalId = '';
    // The audience code in the stored note, as this window last read or wrote it.
    let notedCode = '';
    // The open session this window has not taken over, as the queue named it.
    let elsewhere = null;
    let shownCards = new Map();
    const shownLists = {};
    // Stage updates of this window that are still on their way.
    let publishing = 0;
    // The published reports: asked for once by this window, then followed while they load.
    let reportsAsked = false;
    let reportsLoading = false;
    let timer = null;
    if (storage && typeof storage.getItem === 'function') {
      try {
        const saved = JSON.parse(storage.getItem(STORAGE_KEY) || 'null');
        if (saved && typeof saved === 'object') {
          const savedReport = typeof saved.reportId === 'string' ? saved.reportId : '';
          const switched = Boolean(urlReportId) && savedReport !== urlReportId;
          notedCode = typeof saved.code === 'string' ? saved.code : '';
          session = {
            code: switched ? '' : notedCode,
            status: switched ? 'closed' : (saved.status === 'open' ? 'open' : 'closed'),
            reportId: urlReportId || savedReport,
            qrMode: normalizeQrMode(saved.qrMode)
          };
        }
      } catch (err) { // prawduct:allow prawduct/broad-except -- a broken session note starts from a closed session
        session = { code: '', status: 'closed', reportId: session.reportId, qrMode: 'hidden' };
      }
    }

    const root = el(doc, 'section', { 'class': 'tanglelens-presenter-qa', 'aria-label': 'Live audience questions' });
    root.appendChild(el(doc, 'h2', null, 'Live audience questions'));
    const sessionLine = el(doc, 'p', { 'data-qa-session': '1' });
    root.appendChild(sessionLine);
    const report = el(doc, 'input', { 'data-qa-report': '1', 'aria-label': 'Sprint report id', maxlength: '80' });
    report.value = session.reportId;
    root.appendChild(report);
    const toggle = el(doc, 'button', { type: 'button', 'data-qa-session-toggle': '1' }, 'Open audience questions');
    root.appendChild(toggle);
    const load = el(doc, 'button', { type: 'button', 'data-qa-load-reports': '1' }, 'Load reports');
    root.appendChild(load);
    const reportsLine = el(doc, 'p', { 'data-qa-reports': '1', role: 'status' });
    root.appendChild(reportsLine);
    const qr = el(doc, 'div', { 'data-qa-qr': '1', role: 'group', 'aria-label': 'Toggle Stage QR Code' });
    QR_MODES.forEach((mode) => {
      qr.appendChild(el(doc, 'button', { type: 'button', 'data-qa-qr-mode': mode, 'aria-pressed': 'false' }, QR_LABELS[mode]));
    });
    root.appendChild(qr);
    const status = el(doc, 'p', { 'data-qa-status': '1', role: 'status' });
    root.appendChild(status);
    const retry = el(doc, 'button', {
      type: 'button',
      'data-qa-retry-clear': '1',
      'data-qa-pending-clear': '',
      'aria-hidden': 'true'
    }, '');
    retry.addEventListener('click', () => { retryClear(); });
    root.appendChild(retry);
    const recover = el(doc, 'button', {
      type: 'button',
      'data-qa-recover': '1',
      'data-qa-recovering': '',
      'aria-hidden': 'true'
    }, '');
    recover.addEventListener('click', () => { closeExistingSession(); });
    root.appendChild(recover);
    const groups = {};
    GROUP_ORDER.forEach((name) => {
      const section = el(doc, 'section', { 'data-qa-group': name });
      section.appendChild(el(doc, 'h3', null, GROUP_LABELS[name]));
      const list = el(doc, 'div', { 'data-qa-list': name });
      section.appendChild(list);
      groups[name] = list;
      root.appendChild(section);
    });
    const mount = opts.mount && typeof opts.mount.appendChild === 'function' ? opts.mount : doc.body;
    if (mount) mount.appendChild(root);

    /**
     * @param {string} text
     * @returns {void}
     */
    function setStatus(text) {
      status.textContent = text;
    }

    /**
     * @returns {void}
     */
    function remember() {
      if (!storage || typeof storage.setItem !== 'function') return true;
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify({
          code: session.code,
          status: session.status,
          reportId: session.reportId,
          qrMode: session.qrMode
        }));
        notedCode = session.code;
        return true;
      } catch (err) { // prawduct:allow prawduct/broad-except -- a full or blocked store must not throw out of the action
        setStatus('This browser refused to store the audience session.');
        return false;
      }
    }

    /**
     * @returns {boolean} Whether the stored session note was removed or was already absent.
     */
    function forgetStored() {
      if (!storage || typeof storage.removeItem !== 'function') return remember();
      try {
        storage.removeItem(STORAGE_KEY);
        notedCode = '';
        return true;
      } catch (err) { // prawduct:allow prawduct/broad-except -- a blocked store must not throw out of a refresh
        setStatus('This browser refused to store the audience session.');
        return false;
      }
    }

    /**
     * One operator call. A rejected promise is a failed call.
     * @param {string} method
     * @param {string} url
     * @param {object} [payload]
     * @returns {Promise<{status: number, body: object|null}>}
     */
    async function ask(method, url, payload) {
      try {
        const result = await request(method, url, payload);
        return result || { status: 0, body: null };
      } catch (err) { // prawduct:allow prawduct/broad-except -- a rejected operator call is a failed action
        return { status: 0, body: null };
      }
    }

    /**
     * The id of the audience card the canonical stage is showing.
     * @param {object|null} stage
     * @returns {string}
     */
    function canonicalQaId(stage) {
      const spot = stage && stage.qaSpotlight;
      if (!spot || typeof spot !== 'object' || Array.isArray(spot)) return '';
      return typeof spot.id === 'string' ? spot.id : '';
    }

    /**
     * @returns {number}
     */
    function bumpQueue() {
      queueGeneration += 1;
      return queueGeneration;
    }

    /**
     * The stage as it is now, or null when it cannot be read.
     * @returns {Promise<object|null>}
     */
    async function stageNow() {
      try {
        return await readStage();
      } catch (err) { // prawduct:allow prawduct/broad-except -- an unreadable stage is no news about it, and a publish reports it
        return null;
      }
    }

    /**
     * Take the QR mode and the approved card another window put on the stage.
     * `publish` still clears a dismissed card that comes back this way.
     * @param {object|null} stage
     * @returns {boolean} Whether the stage shows this window's session.
     */
    function followStage(stage) {
      const onStage = sessionProjection(stage && stage.qaSession);
      if (!onStage || onStage.code !== session.code) return false;
      session.qrMode = onStage.qrMode;
      spotlight = approvedOnStage(stage);
      return true;
    }

    /**
     * Publish, and keep a poll from bringing back the stage as it was before.
     * @param {object} [known] A stage snapshot already read for this publish.
     * @returns {Promise<boolean>} Whether the relay accepted the projection.
     */
    async function publish(known) {
      publishing += 1;
      try {
        return await publishNow(known);
      } finally {
        publishing -= 1;
        bumpQueue();
      }
    }

    /**
     * @param {object} [known] A stage snapshot already read for this publish.
     * @returns {Promise<boolean>} Whether the relay accepted the projection.
     */
    async function publishNow(known) {
      let current = known && typeof known === 'object' && !Array.isArray(known) ? known : null;
      if (!current) {
        try {
          current = await readStage();
        } catch (err) { // prawduct:allow prawduct/broad-except -- a rejected stage read publishes nothing
          current = null;
        }
      }
      if (!current || typeof current !== 'object') {
        setStatus('Stage relay did not answer. Nothing was published.');
        return false;
      }
      const clearing = pendingClearId && (!spotlight || spotlight.id === pendingClearId);
      const projection = clearing ? null : spotlight;
      const body = publishState(current, sessionProjection(session), projection);
      const published = await ask('POST', '/api/v6/tanglelens/stage-state', body);
      if (!published || published.status !== 200 || !stageEchoes(body.state, published.body)) {
        setStatus('Stage relay rejected the update. The audience snapshot was left unchanged.');
        return false;
      }
      if (projection == null) spotlight = null;
      pendingClearId = '';
      return true;
    }

    /**
     * The session line for an open session this window has not taken over.
     * It names the report only when this window was opened for another one.
     * @returns {string}
     */
    function elsewhereLine() {
      const other = urlReportId && elsewhere.reportId !== urlReportId ? ` for report ${elsewhere.reportId}` : '';
      return `Audience code ${elsewhere.code} is open at /qa/${elsewhere.code}${other}.`;
    }

    /**
     * @returns {void}
     */
    function paintSession() {
      const open = session.status === 'open' && session.code;
      sessionLine.textContent = open
        ? `Audience code ${session.code} is open at /qa/${session.code}.`
        : (elsewhere ? elsewhereLine() : (session.code ? `Audience code ${session.code} is closed.` : 'No audience session is open.'));
      toggle.textContent = open ? 'Close audience questions' : 'Open audience questions';
      Array.prototype.forEach.call(qr.querySelectorAll('[data-qa-qr-mode]'), (button) => {
        button.setAttribute('aria-pressed', button.getAttribute('data-qa-qr-mode') === session.qrMode ? 'true' : 'false');
      });
      if (pendingClearId) {
        retry.textContent = 'Retry clearing the stage';
        retry.setAttribute('data-qa-pending-clear', pendingClearId);
        retry.setAttribute('aria-hidden', 'false');
      } else {
        retry.textContent = '';
        retry.setAttribute('data-qa-pending-clear', '');
        retry.setAttribute('aria-hidden', 'true');
      }
      if (recoverOpen) {
        recover.textContent = 'Close existing audience session';
        recover.setAttribute('data-qa-recovering', '1');
        recover.setAttribute('aria-hidden', 'false');
      } else if (pendingStageClose) {
        recover.textContent = 'Retry closing the stage session';
        recover.setAttribute('data-qa-recovering', '1');
        recover.setAttribute('aria-hidden', 'false');
      } else {
        recover.textContent = '';
        recover.setAttribute('data-qa-recovering', '');
        recover.setAttribute('aria-hidden', 'true');
      }
    }

    /**
     * An approved card is "on stage" only after this deck published it.
     * A relay rejection leaves it in review, so the projected group is not a claim.
     * @param {object} item
     * @returns {'drafting'|'review'|'projected'|'dismissed'}
     */
    function shownGroup(item) {
      const group = classifyItem(item);
      if (group !== 'projected') return group;
      if (spotlight && spotlight.id === item.id) return 'projected';
      return 'review';
    }

    /**
     * @param {object} item
     * @returns {HTMLElement}
     */
    function card(item) {
      const group = shownGroup(item);
      const article = el(doc, 'article', { 'data-qa-id': String(item.id), 'data-qa-kind': group });
      if (typeof item.participantName === 'string' && item.participantName) {
        article.appendChild(el(doc, 'p', { 'data-qa-name': '1' }, item.participantName));
      }
      article.appendChild(el(doc, 'p', { 'data-qa-question': '1' }, item.question || ''));
      article.appendChild(el(doc, 'p', { 'data-qa-draft': '1' }, item.draftAnswerMarkdown || ''));
      article.appendChild(el(doc, 'p', { 'data-qa-epistemic': '1' }, item.epistemicStatus || 'unverified'));
      const highlight = chartHighlightFrom(item.suggestedChartAction);
      if (highlight) {
        article.appendChild(el(doc, 'p', { 'data-qa-chart': '1' }, `${highlight.chartId} ${highlight.key}`));
      }
      (Array.isArray(item.citations) ? item.citations : []).forEach((citation) => {
        const safe = publicCitation(citation);
        if (!safe) return;
        const chip = el(doc, 'span', { 'data-qa-citation': safe.evidenceId }, safe.label);
        article.appendChild(chip);
      });
      if (group === 'review' || group === 'drafting') {
        const editor = el(doc, 'textarea', { 'data-qa-editor': '1', 'aria-label': 'Edit drafted answer' });
        const typed = Object.prototype.hasOwnProperty.call(draftText, String(item.id))
          ? draftText[String(item.id)]
          : null;
        editor.value = typed != null ? typed : (typeof item.draftAnswerMarkdown === 'string' ? item.draftAnswerMarkdown : '');
        article.appendChild(editor);
        const note = el(doc, 'textarea', { 'data-qa-note': '1', 'aria-label': 'Operator note — stays on this deck' });
        note.value = Object.prototype.hasOwnProperty.call(noteText, String(item.id)) ? noteText[String(item.id)] : '';
        article.appendChild(note);
        const save = el(doc, 'button', { type: 'button', 'data-qa-save': '1' }, 'Save draft');
        save.addEventListener('click', () => editDraft(String(item.id), editor.value));
        article.appendChild(save);
      }
      if (group === 'review') {
        const approve = el(doc, 'button', { type: 'button', 'data-qa-approve': '1' }, '✓ Approve & Project to Stage');
        approve.addEventListener('click', () => approveAndProject(String(item.id)));
        article.appendChild(approve);
      }
      if (group === 'review' || group === 'drafting' || group === 'projected') {
        const dismissButton = el(doc, 'button', { type: 'button', 'data-qa-dismiss': '1' }, '✕ Dismiss');
        dismissButton.addEventListener('click', () => dismiss(String(item.id)));
        article.appendChild(dismissButton);
      }
      return article;
    }

    /**
     * Keep unsaved draft text and the operator note across a repaint.
     * Both stay in this deck. Neither is sent.
     * @returns {void}
     */
    function captureLocalText() {
      const articles = root.querySelectorAll('[data-qa-id]');
      Array.prototype.forEach.call(articles, (article) => {
        const id = article.getAttribute('data-qa-id');
        if (!id) return;
        const editor = article.querySelector('[data-qa-editor]');
        const note = article.querySelector('[data-qa-note]');
        if (editor) draftText[id] = editor.value;
        if (note) noteText[id] = note.value;
      });
    }

    /**
     * @param {string} id
     * @returns {void}
     */
    function dropLocalText(id) {
      delete draftText[id];
      delete noteText[id];
    }

    /**
     * Everything a card shows of its question. Two equal faces are one card.
     * @param {object} item
     * @returns {string}
     */
    function cardFace(item) {
      return JSON.stringify([
        shownGroup(item), item.participantName, item.question, item.draftAnswerMarkdown, item.epistemicStatus,
        chartHighlightFrom(item.suggestedChartAction),
        (Array.isArray(item.citations) ? item.citations : []).map(publicCitation)
      ]);
    }

    /**
     * Where the presenter is working in a card, or null.
     * @returns {{active: HTMLElement, id: string, part: string, start: *, end: *, direction: *, scroll: *}|null}
     */
    function heldFocus() {
      const active = doc.activeElement;
      const article = active && typeof active.closest === 'function' ? active.closest('[data-qa-id]') : null;
      const part = article ? CARD_CONTROLS.find((name) => active.getAttribute(name) != null) : '';
      if (!part) return null;
      return {
        active,
        id: article.getAttribute('data-qa-id'),
        part,
        start: active.selectionStart,
        end: active.selectionEnd,
        direction: active.selectionDirection,
        scroll: active.scrollTop
      };
    }

    /**
     * Put the focus and the cursor back when a repaint took them away. A card
     * that no longer has that control leaves the focus where the browser put it.
     * @param {object|null} held From `heldFocus`, before the repaint.
     * @returns {void}
     */
    function returnFocus(held) {
      if (!held || doc.activeElement === held.active) return;
      const shown = shownCards.get(held.id);
      const target = shown ? shown.node.querySelector(`[${held.part}]`) : null;
      if (!target) return;
      target.focus({ preventScroll: true });
      if (typeof held.start !== 'number') return;
      target.setSelectionRange(held.start, held.end, held.direction);
      target.scrollTop = held.scroll;
    }

    /**
     * Give a rebuilt card the text box sizes the presenter dragged.
     * @param {HTMLElement} from
     * @param {HTMLElement} to
     * @returns {void}
     */
    function keepBoxSizes(from, to) {
      ['[data-qa-editor]', '[data-qa-note]'].forEach((box) => {
        const old = from.querySelector(box);
        const fresh = to.querySelector(box);
        if (!old || !fresh || !old.style || !fresh.style) return;
        fresh.style.width = old.style.width;
        fresh.style.height = old.style.height;
      });
    }

    /**
     * Show these cards in one group, touching none before the first difference.
     * @param {string} name
     * @param {HTMLElement[]} cards
     * @returns {void}
     */
    function fillGroup(name, cards) {
      const before = shownLists[name] || [];
      let same = 0;
      while (same < before.length && before[same] === cards[same]) same += 1;
      before.slice(same).forEach((node) => groups[name].removeChild(node));
      cards.slice(same).forEach((node) => groups[name].appendChild(node));
      shownLists[name] = cards;
    }

    /**
     * A card whose question has not changed stays the same element, so the
     * 3-second poll does not take the cursor out of an answer (#4049).
     * @returns {void}
     */
    function paintQueue() {
      const held = heldFocus();
      captureLocalText();
      if (pinDraft) {
        draftText[pinDraft.id] = pinDraft.value;
        shownCards.set(pinDraft.id, Object.assign({}, shownCards.get(pinDraft.id), { face: '' }));
        pinDraft = null;
      }
      if (forgetLocalId) {
        dropLocalText(forgetLocalId);
        forgetLocalId = '';
      }
      const next = new Map();
      const lists = {};
      GROUP_ORDER.forEach((name) => { lists[name] = []; });
      questions.forEach((item) => {
        const id = String(item.id);
        const face = cardFace(item);
        const old = shownCards.get(id);
        const node = old && old.face === face ? old.node : card(item);
        if (old && old.node && old.node !== node) keepBoxSizes(old.node, node);
        next.set(id, { face, node });
        lists[shownGroup(item)].push(node);
      });
      shownCards = next;
      GROUP_ORDER.forEach((name) => fillGroup(name, lists[name]));
      returnFocus(held);
      paintSession();
    }

    /**
     * Take the session the queue names as this window's own (#3999).
     * A window opened for another report only says that it is open. So does one
     * that cannot see the session on the stage yet: its next publish would
     * replace the QR mode and the card there with ones it does not know.
     * @param {{code: string, status: string, reportId: string}|undefined} live Absent from an older server.
     * @param {number} generation The poll that brought it.
     * @returns {Promise<boolean>} False when a newer poll or action overtook this one.
     */
    async function followSession(live, generation) {
      if (!live || typeof live.code !== 'string' || !live.code) return true;
      if (live.status !== 'open') {
        elsewhere = null;
        if (session.status === 'closed') return true;
        session.status = 'closed';
        remember();
        return true;
      }
      const own = live.code === session.code;
      const stage = own || !urlReportId || live.reportId === urlReportId ? await stageNow() : null;
      if (generation !== queueGeneration) return false;
      if (own) {
        elsewhere = null;
        const before = session.status + session.qrMode;
        session.status = 'open';
        if (!publishing) followStage(stage);
        if (session.status + session.qrMode !== before) remember();
        return true;
      }
      const mine = session;
      session = { code: live.code, status: 'open', reportId: live.reportId, qrMode: mine.qrMode };
      if (!followStage(stage)) {
        elsewhere = live;
        session = Object.assign(mine, { code: '', status: 'closed' });
        return true;
      }
      elsewhere = null;
      recoverOpen = false;
      if (!report.value) report.value = live.reportId;
      remember();
      return true;
    }

    /**
     * @returns {Promise<void>}
     */
    async function refresh() {
      if (typeof request !== 'function') return;
      const generation = bumpQueue();
      const queued = await ask('GET', '/api/v6/tanglelens/qa/queue');
      if (generation !== queueGeneration) return;
      // The code says it, not the status: a server not yet restarted after an
      // update still answers 404 here.
      if (!queued || (queued.body && queued.body.code === 'NO_SESSION')) {
        questions = [];
        elsewhere = null;
        session.code = '';
        session.status = 'closed';
        // A note without a code is the QR mode picked for the next session.
        if (notedCode) forgetStored();
        paintQueue();
        return;
      }
      if (queued.status !== 200 || !queued.body || !Array.isArray(queued.body.questions)) {
        setStatus('The question queue did not answer.');
        return;
      }
      if (!await followSession(queued.body.session, generation)) return;
      questions = queued.body.questions.filter((item) => item && typeof item === 'object' && typeof item.id === 'string');
      paintQueue();
    }

    /**
     * An approved card already on the canonical stage survives a session close.
     * A reload has no local spotlight, so the local value cannot decide this.
     * @param {object|null} stage
     * @returns {object|null}
     */
    function approvedOnStage(stage) {
      const spot = stage && stage.qaSpotlight;
      if (!spot || typeof spot !== 'object' || Array.isArray(spot)) return null;
      return spot.status === 'approved' ? spot : null;
    }

    /**
     * Remove the audience session from the stage without clearing another card
     * or the current show. The echo is the only success signal.
     * @returns {Promise<boolean>}
     */
    async function publishClosedSession() {
      let current = null;
      try {
        current = await readStage();
      } catch (err) { // prawduct:allow prawduct/broad-except -- a rejected stage read publishes nothing
        current = null;
      }
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        setStatus('Stage relay did not answer. Nothing was published.');
        return false;
      }
      const body = publishState(current, null, approvedOnStage(current));
      const published = await ask('POST', '/api/v6/tanglelens/stage-state', body);
      if (!published || published.status !== 200 || !stageEchoes(body.state, published.body)) {
        setStatus('Stage relay rejected the update. The audience snapshot was left unchanged.');
        return false;
      }
      spotlight = approvedOnStage(current);
      return true;
    }

    /**
     * Publish the closed session. A rejected echo stays retryable and does
     * not claim the close. The sentence was chosen by the action that closed.
     * @returns {Promise<void>}
     */
    async function settleStageClose() {
      const ok = await publishClosedSession();
      if (!ok) {
        paintSession();
        return;
      }
      pendingStageClose = false;
      const stored = remember();
      const sentence = stageCloseStatus;
      stageCloseStatus = '';
      paintSession();
      if (stored && sentence) setStatus(sentence);
    }

    /**
     * Close the audience session this deck does not hold.
     * Only an explicit recovery action sends the close. The stage update
     * follows that close, and a rejected update stays retryable.
     * @returns {Promise<void>}
     */
    async function closeExistingSession() {
      if (!recoverOpen && !pendingStageClose) return;
      if (recoverOpen) {
        const closed = await ask('POST', '/api/v6/tanglelens/qa/session', { action: 'close' });
        if (!closed || closed.status !== 200) {
          setStatus('The existing audience session did not close.');
          return;
        }
        recoverOpen = false;
        elsewhere = null;
        // A poll sent before the close would answer that it is still open.
        bumpQueue();
        session.status = 'closed';
        session.code = '';
        remember();
        pendingStageClose = true;
        stageCloseStatus = 'The existing audience session is closed. Open audience questions to use this report.';
      }
      await settleStageClose();
    }

    /**
     * @returns {Promise<void>}
     */
    async function toggleSession() {
      if (typeof request !== 'function') return;
      if (pendingStageClose) {
        await closeExistingSession();
        return;
      }
      if (session.status === 'open' && session.code) {
        const closed = await ask('POST', '/api/v6/tanglelens/qa/session', { action: 'close' });
        if (!closed || closed.status !== 200) {
          setStatus('The session did not close.');
          return;
        }
        // A poll sent before the close would answer that it is still open.
        bumpQueue();
        session.status = 'closed';
        session.code = closed.body && closed.body.code ? closed.body.code : session.code;
        remember();
        pendingStageClose = true;
        stageCloseStatus = 'Audience questions are closed.';
        await settleStageClose();
        return;
      }
      const reportId = String(report.value || session.reportId || '').trim();
      if (!reportId) {
        setStatus('Choose a sprint report before opening audience questions.');
        return;
      }
      const opened = await ask('POST', '/api/v6/tanglelens/qa/session', { action: 'create', reportId });
      if (!opened || opened.status !== 201 || !opened.body || !opened.body.code) {
        if (opened && opened.body && opened.body.code === 'SESSION_OPEN' && !session.code) {
          recoverOpen = true;
          paintSession();
          setStatus('An audience session is already open. Close it before opening this report.');
          return;
        }
        const refusal = (opened && opened.body) || {};
        // A missing report is told in the server's words: why there is none, or that this one is unknown.
        const why = refusal.code === 'REPORTS_NOT_LOADED' || refusal.code === 'REPORT_NOT_FOUND' ? ` ${refusal.error}` : '';
        setStatus(refusal.code === 'SESSION_OPEN'
          ? 'An audience session is already open.'
          : `The audience session did not open.${why}`);
        return;
      }
      recoverOpen = false;
      session = { code: opened.body.code, status: 'open', reportId, qrMode: session.qrMode };
      // A poll sent before this session existed would answer that there is none.
      bumpQueue();
      const stored = remember();
      const ok = await publish();
      if (ok && stored) setStatus(`Audience code ${session.code} is on the stage as ${QR_LABELS[session.qrMode]}.`);
      await refresh();
    }

    /**
     * @param {string} mode
     * @returns {Promise<void>}
     */
    async function setQrMode(mode) {
      const picked = normalizeQrMode(mode);
      session.qrMode = picked;
      const stored = remember();
      paintSession();
      if (!session.code) {
        if (stored) setStatus('QR mode is saved. Open a session before the stage can show it.');
        return;
      }
      const stage = await stageNow();
      followStage(stage);
      session.qrMode = picked;
      const ok = await publish(stage);
      paintSession();
      if (ok && stored) setStatus(`Stage QR is ${QR_LABELS[picked]}.`);
    }

    /**
     * @param {string} id
     * @param {string} draft
     * @returns {Promise<void>}
     */
    async function editDraft(id, draft) {
      if (typeof request !== 'function') return;
      bumpQueue();
      const edited = await ask('POST', `/api/v6/tanglelens/qa/${encodeURIComponent(id)}/moderate`, {
        action: 'edit_draft',
        draftAnswerMarkdown: draft
      });
      if (!edited || edited.status !== 200 || !edited.body || !edited.body.question) {
        setStatus('The draft was not saved.');
        return;
      }
      const saved = Object.assign({}, edited.body.question, { epistemicStatus: 'unverified' });
      // A poll started during this save holds a newer token. Drop it before applying.
      bumpQueue();
      questions = questions.map((item) => (item.id === id ? saved : item));
      pinDraft = {
        id,
        value: typeof saved.draftAnswerMarkdown === 'string' ? saved.draftAnswerMarkdown : draft
      };
      let cleared = false;
      if (spotlight && spotlight.id === id) {
        spotlight = null;
        cleared = true;
      }
      paintQueue();
      if (cleared) {
        const ok = await publish();
        if (!ok) return;
      }
      setStatus('Draft saved. It is unverified and cannot be projected until the backend grounds it again.');
    }

    /**
     * @param {string} id
     * @returns {Promise<void>}
     */
    async function approveAndProject(id) {
      if (typeof request !== 'function') return;
      bumpQueue();
      const item = questions.find((row) => row.id === id);
      const kind = classifyItem(item);
      if (kind !== 'review' && kind !== 'projected') {
        setStatus('Only a grounded draft can be projected.');
        return;
      }
      let question = item;
      if (kind === 'review') {
        const approved = await ask('POST', `/api/v6/tanglelens/qa/${encodeURIComponent(id)}/moderate`, {
          action: 'approve_and_project'
        });
        if (!approved || approved.status !== 200 || !approved.body || !approved.body.question) {
          setStatus(approved && approved.body && approved.body.code === 'GROUNDING_REQUIRED'
            ? 'The backend refused to project an ungrounded draft.'
            : 'The card was not projected.');
          return;
        }
        question = approved.body.question;
      }
      const next = spotlightFrom(question);
      if (!next) {
        setStatus('The approved card was not a public spotlight. Nothing was published.');
        return;
      }
      const stage = await stageNow();
      // A poll started during this save holds a newer token. Drop it before applying.
      bumpQueue();
      questions = questions.map((row) => (row.id === id ? question : row));
      if (followStage(stage)) remember();
      const previous = spotlight;
      spotlight = next;
      const ok = await publish(stage);
      if (!ok) spotlight = previous;
      if (ok) forgetLocalId = id;
      paintQueue();
      if (ok) setStatus('Approved card is on the stage.');
    }

    /**
     * Clear the stage only when it still shows this dismissed card.
     * A different or absent spotlight is left untouched.
     * @param {string} id
     * @returns {Promise<'cleared'|'absent'|'unreadable'|'rejected'>}
     */
    async function clearIfCanonical(id) {
      let current = null;
      try {
        current = await readStage();
      } catch (err) { // prawduct:allow prawduct/broad-except -- a rejected stage read cannot decide a clear
        current = null;
      }
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        pendingClearId = id;
        setStatus('Stage relay did not answer. Nothing was published.');
        return 'unreadable';
      }
      if (canonicalQaId(current) !== id) {
        if (pendingClearId === id) pendingClearId = '';
        if (spotlight && spotlight.id === id) spotlight = null;
        return 'absent';
      }
      pendingClearId = id;
      const ok = await publish(current);
      return ok ? 'cleared' : 'rejected';
    }

    /**
     * Publish a clear for a dismissed card the audience still shows.
     * The card itself is not sent again.
     * @returns {Promise<void>}
     */
    async function retryClear() {
      if (!pendingClearId) return;
      bumpQueue();
      const id = pendingClearId;
      const outcome = await clearIfCanonical(id);
      if (outcome === 'cleared' || outcome === 'absent') forgetLocalId = id;
      paintQueue();
      if (outcome === 'cleared' || outcome === 'absent') setStatus('Card dismissed.');
    }

    /**
     * @param {string} id
     * @returns {Promise<void>}
     */
    async function dismiss(id) {
      if (typeof request !== 'function') return;
      if (pendingClearId && pendingClearId === id) {
        await retryClear();
        return;
      }
      bumpQueue();
      const dismissed = await ask('POST', `/api/v6/tanglelens/qa/${encodeURIComponent(id)}/moderate`, { action: 'dismiss' });
      if (!dismissed || dismissed.status !== 200 || !dismissed.body || !dismissed.body.question) {
        setStatus('The card was not dismissed.');
        return;
      }
      // A poll started during this save holds a newer token. Drop it before applying.
      bumpQueue();
      questions = questions.map((row) => (row.id === id ? dismissed.body.question : row));
      const outcome = await clearIfCanonical(id);
      if (outcome === 'cleared' || outcome === 'absent') forgetLocalId = id;
      paintQueue();
      if (outcome === 'cleared' || outcome === 'absent') setStatus('Card dismissed.');
    }

    /**
     * Show what the server says about the published reports.
     * @param {{status: number, body: object|null}|null} answer
     * @returns {void}
     */
    function showReports(answer) {
      const body = (answer && answer.body) || {};
      const known = body.source && typeof body.source.message === 'string';
      reportsLoading = known ? body.source.loading === true : reportsLoading;
      const text = known ? body.source.message : (body.error || 'The server did not say which reports are loaded.');
      if (reportsLine.textContent !== text) reportsLine.textContent = text;
    }

    /**
     * Have the server load the published reports.
     * @param {boolean} [auto] - True for the loading this window starts by itself.
     * @returns {Promise<void>}
     */
    async function loadReports(auto) {
      reportsAsked = true;
      showReports(await ask('POST', '/api/v6/tanglelens/reports/load', auto ? { auto: true } : {}));
    }

    /**
     * One look at the reports: the first one starts the loading, later ones
     * follow it until it has ended.
     * @returns {Promise<void>}
     */
    async function followReports() {
      if (!reportsAsked) await loadReports(true);
      else if (reportsLoading) showReports(await ask('GET', '/api/v6/tanglelens/reports'));
    }

    toggle.addEventListener('click', () => { toggleSession(); });
    load.addEventListener('click', () => { loadReports(); });
    qr.addEventListener('click', (event) => {
      const button = event && event.target && event.target.closest ? event.target.closest('[data-qa-qr-mode]') : null;
      if (!button) return;
      setQrMode(button.getAttribute('data-qa-qr-mode'));
    });
    paintSession();
    timer = every(3000, () => {
      refresh();
      followReports();
    });

    return {
      root,
      refresh,
      loadReports,
      followReports,
      toggleSession,
      setQrMode,
      editDraft,
      approveAndProject,
      dismiss,
      retryClear,
      closeExistingSession,
      stop() {
        if (timer != null) cancel(timer);
        timer = null;
      }
    };
  }

  global.tcCreatePresenterQa = createPresenterQa;
  global.tcPresenterQaClassify = classifyItem;
  global.tcPresenterQaSpotlight = spotlightFrom;
  global.tcPresenterQaPublishState = publishState;
  global.tcPresenterQaChartHighlight = chartHighlightFrom;
  global.tcPresenterQaPublicCitation = publicCitation;
  global.tcPresenterQaHeaders = writeHeaders;
  global.tcPresenterQaSession = sessionProjection;
})(typeof window !== 'undefined' ? window : globalThis);
