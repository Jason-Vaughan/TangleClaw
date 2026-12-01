'use strict';

/**
 * Ephemeral audience Q&A for one sprint report.
 *
 * One session lives in this process. A phone learns a six-character code and
 * nothing else. Submit never reads a dashboard cookie, never stores the
 * caller's address on the question, and never writes the stage relay.
 * Approval marks the question; it does not publish a stage snapshot.
 *
 * @module lib/tanglelens-qa
 */

const crypto = require('node:crypto');

/**
 * Characters a code may use. Ambiguous shapes (0, 1, I, O) are left out so a
 * code read off a slide is not a guess between two glyphs.
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Length of an audience code. */
const CODE_LENGTH = 6;

/** Longest accepted audience question, in characters. */
const QUESTION_MAX = 280;

/** Longest accepted display name, in characters. */
const NAME_MAX = 40;

/** Longest operator-edited draft, in characters. */
const DRAFT_MAX = 2000;

/** Minimum gap between accepted submits from one connection. */
const COOLDOWN_MS = 15000;

/** Window that holds the accepted-submit budget. */
const WINDOW_MS = 10 * 60 * 1000;

/** Accepted submits allowed from one connection inside {@link WINDOW_MS}. */
const WINDOW_MAX = 5;

/** Draft used when the engine cannot ground the question. The question is still queued. */
const FALLBACK_DRAFT = 'The indexed sprint reports do not contain evidence for this question. No citation is available.';

/**
 * Draw one opaque id from the code alphabet.
 * @param {function(number, number): number} randomInt
 * @returns {string}
 */
function mintOpaqueId(randomInt) {
  let id = '';
  for (let i = 0; i < 10; i++) {
    const drawn = randomInt(0, ALPHABET.length);
    const index = Number.isInteger(drawn) ? Math.abs(drawn) % ALPHABET.length : 0;
    id += ALPHABET[index];
  }
  return id;
}

/**
 * A refusal the route turns into `errorResponse`.
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {number} [retryAfter] - Seconds for the `Retry-After` header. Not a body field.
 * @returns {{ok: false, status: number, code: string, message: string, retryAfter: number|undefined}}
 */
function fail(status, code, message, retryAfter) {
  return { ok: false, status, code, message, retryAfter };
}

/**
 * A success the route turns into `jsonResponse`.
 * @param {number} status
 * @param {object} body
 * @returns {{ok: true, status: number, body: object}}
 */
function ok(status, body) {
  return { ok: true, status, body };
}

/**
 * Keep the public citation fields and drop everything else the engine may attach.
 * @param {unknown} value
 * @returns {Array<{evidenceId: string, type: string, label: string, url: string}>}
 */
function cleanCitations(value) {
  if (!Array.isArray(value)) return [];
  const cleaned = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.evidenceId !== 'string' || typeof item.type !== 'string') continue;
    if (typeof item.label !== 'string' || typeof item.url !== 'string') continue;
    cleaned.push({
      evidenceId: item.evidenceId,
      type: item.type,
      label: item.label,
      url: item.url
    });
  }
  return cleaned;
}

/**
 * Copy a chart action's public strings. Anything else, including a caller note, is dropped.
 * @param {unknown} value
 * @returns {object|null}
 */
function cleanChart(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const chart = {};
  for (const key of ['action', 'targetChartId', 'targetKey', 'caption']) {
    if (typeof value[key] === 'string' && value[key]) chart[key] = value[key];
  }
  if (typeof chart.action !== 'string') return null;
  return chart;
}

/**
 * The queue draft for one engine result. A failure, a throw, or an unusable
 * body still produces an unverified draft so the question can be queued.
 * @param {object|null} result
 * @returns {{draftAnswerMarkdown: string, citations: object[], epistemicStatus: string, suggestedChartAction: object|null}}
 */
function draftFrom(result) {
  const fallback = {
    draftAnswerMarkdown: FALLBACK_DRAFT,
    citations: [],
    epistemicStatus: 'unverified',
    suggestedChartAction: null
  };
  if (!result || result.ok !== true || !result.body || typeof result.body !== 'object') return fallback;
  const status = result.body.epistemicStatus;
  if (status !== 'verified' && status !== 'inferred' && status !== 'unverified') return fallback;
  const markdown = typeof result.body.answerMarkdown === 'string' ? result.body.answerMarkdown.trim() : '';
  if (!markdown) return fallback;
  if (status === 'unverified') {
    return {
      draftAnswerMarkdown: markdown,
      citations: [],
      epistemicStatus: 'unverified',
      suggestedChartAction: null
    };
  }
  const citations = cleanCitations(result.body.citations);
  if (citations.length === 0) return fallback;
  return {
    draftAnswerMarkdown: markdown,
    citations,
    epistemicStatus: status,
    suggestedChartAction: cleanChart(result.body.chartAction)
  };
}

/**
 * The public question. `participantName` is omitted when the phone left it blank.
 * No address, rate-limit, honeypot, or operator note is copied.
 * @param {object} item
 * @returns {object}
 */
function toPublic(item) {
  const dto = { id: item.id };
  if (typeof item.participantName === 'string' && item.participantName) {
    dto.participantName = item.participantName;
  }
  dto.question = item.question;
  dto.status = item.status;
  dto.draftAnswerMarkdown = item.draftAnswerMarkdown;
  dto.citations = (item.citations || []).map((cite) => ({
    evidenceId: cite.evidenceId,
    type: cite.type,
    label: cite.label,
    url: cite.url
  }));
  dto.epistemicStatus = item.epistemicStatus;
  dto.suggestedChartAction = item.suggestedChartAction == null ? null : cleanChart(item.suggestedChartAction);
  return dto;
}

/**
 * Read a submit body. A non-empty `company` is the honeypot.
 * @param {unknown} body
 * @returns {{ok: true, question: string, participantName: string, honeypot: boolean}|{ok: false, status: number, code: string, message: string}}
 */
function readSubmission(body) {
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const question = typeof payload.question === 'string' ? payload.question.trim() : '';
  if (!question || question.length > QUESTION_MAX) {
    return fail(400, 'QUESTION_INVALID', `A question must be 1 to ${QUESTION_MAX} characters.`);
  }
  let participantName = '';
  if (payload.participantName != null && payload.participantName !== '') {
    if (typeof payload.participantName !== 'string') {
      return fail(400, 'NAME_INVALID', `A name must be at most ${NAME_MAX} characters.`);
    }
    participantName = payload.participantName.trim();
    if (participantName.length > NAME_MAX) {
      return fail(400, 'NAME_INVALID', `A name must be at most ${NAME_MAX} characters.`);
    }
  }
  const company = payload.company;
  const honeypot = (typeof company === 'string' && company.length > 0)
    || (company != null && company !== '' && typeof company !== 'string');
  return { ok: true, question, participantName, honeypot };
}

/**
 * One in-memory audience session and the per-connection submit budget.
 *
 * `query` is `(request) => engineResult`. The route binds the live index.
 * `randomInt(min, max)` follows `crypto.randomInt` (max exclusive). `now`
 * returns epoch milliseconds. Both are injectable so the budget and the code
 * are deterministic in tests.
 *
 * @param {object} [options]
 * @param {function(): number} [options.now]
 * @param {function(number, number): number} [options.randomInt]
 * @param {function(): string} [options.nextId]
 * @param {function(object): object} [options.query]
 * @returns {{create: function, rotate: function, close: function, pageFor: function, submit: function, queue: function, moderate: function}}
 */
function createAudienceQa(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const randomInt = typeof options.randomInt === 'function'
    ? options.randomInt
    : (min, max) => crypto.randomInt(min, max);
  const nextId = typeof options.nextId === 'function' ? options.nextId : () => mintOpaqueId(randomInt);
  const query = typeof options.query === 'function' ? options.query : null;

  /** @type {null|{code: string, reportId: string, status: string, questions: object[]}} */
  let session = null;
  /** @type {Map<string, number[]>} Accepted-submit timestamps. Never copied onto a question. */
  const hitsByAddress = new Map();

  /**
   * Six characters from {@link ALPHABET}. A stuck source still cannot reissue `avoid`.
   * @param {string} [avoid]
   * @returns {string}
   */
  function mintCode(avoid) {
    let code = '';
    for (let attempt = 0; attempt < 8; attempt++) {
      code = '';
      for (let i = 0; i < CODE_LENGTH; i++) {
        const drawn = randomInt(0, ALPHABET.length);
        const index = Number.isInteger(drawn) ? Math.abs(drawn) % ALPHABET.length : 0;
        code += ALPHABET[index];
      }
      if (code !== avoid) return code;
    }
    if (avoid && code === avoid) {
      const last = ALPHABET.indexOf(code[code.length - 1]);
      code = code.slice(0, -1) + ALPHABET[(last + 1) % ALPHABET.length];
    }
    return code;
  }

  /**
   * Open a session for a report id the route has already resolved.
   * A second open session is refused. A closed session is replaced.
   * @param {string} reportId
   * @returns {object}
   */
  function create(reportId) {
    if (session && session.status === 'open') {
      return fail(409, 'SESSION_OPEN', 'An audience session is already open.');
    }
    const code = mintCode(session ? session.code : '');
    session = { code, reportId, status: 'open', questions: [] };
    return ok(201, { code, url: `/qa/${code}`, reportId, status: 'open' });
  }

  /**
   * Replace the code. Queued questions stay. The previous code stops resolving.
   * @returns {object}
   */
  function rotate() {
    if (!session || session.status !== 'open') {
      return fail(409, 'NO_SESSION', 'No open audience session.');
    }
    const previousCode = session.code;
    session.code = mintCode(previousCode);
    return ok(200, {
      code: session.code,
      url: `/qa/${session.code}`,
      reportId: session.reportId,
      status: 'open',
      previousCode
    });
  }

  /**
   * Stop submits. The queue and the closed page stay readable.
   * @returns {object}
   */
  function close() {
    if (!session || session.status !== 'open') {
      return fail(409, 'NO_SESSION', 'No open audience session.');
    }
    session.status = 'closed';
    return ok(200, {
      code: session.code,
      url: `/qa/${session.code}`,
      reportId: session.reportId,
      status: 'closed'
    });
  }

  /**
   * Which page a code should render.
   * @param {string} code
   * @returns {{status: number, kind: 'open'|'closed'|'unknown'}}
   */
  function pageFor(code) {
    if (!session || session.code !== code) return { status: 404, kind: 'unknown' };
    if (session.status === 'closed') return { status: 410, kind: 'closed' };
    return { status: 200, kind: 'open' };
  }

  /**
   * Wait, if any, before this connection may submit again.
   * The budget counts accepted submits, and a honeypot hit is accepted.
   * Invalid questions are refused earlier and do not spend the budget.
   * @param {string} address
   * @param {number} at
   * @returns {object|null}
   */
  function rateLimit(address, at) {
    const hits = (hitsByAddress.get(address) || []).filter((stamp) => at - stamp < WINDOW_MS);
    hitsByAddress.set(address, hits);
    let waitMs = 0;
    if (hits.length > 0 && at - hits[hits.length - 1] < COOLDOWN_MS) {
      waitMs = Math.max(waitMs, COOLDOWN_MS - (at - hits[hits.length - 1]));
    }
    if (hits.length >= WINDOW_MAX) {
      waitMs = Math.max(waitMs, WINDOW_MS - (at - hits[0]));
    }
    if (waitMs <= 0) return null;
    return fail(429, 'RATE_LIMITED', 'Too many questions from this connection. Wait and try again.',
      Math.max(1, Math.ceil(waitMs / 1000)));
  }

  /**
   * Record one accepted submit against the connection. The address stays in this map only.
   * @param {string} address
   * @param {number} at
   * @returns {void}
   */
  function remember(address, at) {
    const hits = hitsByAddress.get(address) || [];
    hits.push(at);
    hitsByAddress.set(address, hits);
  }

  /**
   * Ask the engine. A throw or a refusal becomes the unverified fallback.
   * @param {string} question
   * @param {string} reportId
   * @returns {object}
   */
  function ground(question, reportId) {
    if (!query) return draftFrom(null);
    let result = null;
    try {
      result = query({ question, reportId });
    } catch {
      result = null;
    }
    return draftFrom(result);
  }

  /**
   * An id that is not already on this session's queue.
   * @returns {string}
   */
  function uniqueId() {
    const used = new Set(session.questions.map((row) => row.id));
    let id = '';
    for (let attempt = 0; attempt < 8; attempt++) {
      id = nextId();
      if (typeof id === 'string' && id && !used.has(id)) return id;
    }
    return `${id || 'q'}-${session.questions.length}`;
  }

  /**
   * Accept a question for an open code, or swallow a honeypot fill.
   * @param {string} code
   * @param {unknown} body
   * @param {string} address - Connection address. Stored only on the rate map.
   * @returns {object}
   */
  function submit(code, body, address) {
    if (!session || session.code !== code) {
      return fail(404, 'QA_CODE_UNKNOWN', 'That question code is not active.');
    }
    if (session.status !== 'open') {
      return fail(409, 'SESSION_CLOSED', 'This question session is closed.');
    }
    const parsed = readSubmission(body);
    if (!parsed.ok) return parsed;
    const at = now();
    const limited = rateLimit(address, at);
    if (limited) return limited;
    remember(address, at);
    if (parsed.honeypot) return ok(202, { accepted: true });
    const draft = ground(parsed.question, session.reportId);
    const item = {
      id: uniqueId(),
      question: parsed.question,
      status: 'pending_review',
      draftAnswerMarkdown: draft.draftAnswerMarkdown,
      citations: draft.citations,
      epistemicStatus: draft.epistemicStatus,
      suggestedChartAction: draft.suggestedChartAction
    };
    if (parsed.participantName) item.participantName = parsed.participantName;
    session.questions.push(item);
    return ok(202, { accepted: true });
  }

  /**
   * The current session's questions, including after close.
   * No session at all is a 404, distinct from an empty queue.
   * @returns {object}
   */
  function queue() {
    if (!session) return fail(404, 'NO_SESSION', 'No audience session has been created.');
    return ok(200, { questions: session.questions.map(toPublic) });
  }

  /**
   * Replace the draft. Citations and the chart action stay as the engine left them.
   * The edited prose is unverified until a later grounding pass exists.
   * @param {object} item
   * @param {object} body
   * @returns {object}
   */
  function editDraft(item, body) {
    if (item.status !== 'pending_review') {
      return fail(409, 'INVALID_TRANSITION', 'A draft can be edited only while it is pending review.');
    }
    const raw = body && typeof body.draftAnswerMarkdown === 'string' ? body.draftAnswerMarkdown.trim() : '';
    if (!raw || raw.length > DRAFT_MAX) {
      return fail(400, 'DRAFT_INVALID', `draftAnswerMarkdown must be 1 to ${DRAFT_MAX} characters.`);
    }
    item.draftAnswerMarkdown = raw;
    item.epistemicStatus = 'unverified';
    return ok(200, { question: toPublic(item) });
  }

  /**
   * Hide a pending or approved question. A second dismiss is refused.
   * @param {object} item
   * @returns {object}
   */
  function dismiss(item) {
    if (item.status !== 'pending_review' && item.status !== 'approved') {
      return fail(409, 'INVALID_TRANSITION', 'That question cannot be dismissed from its current status.');
    }
    item.status = 'dismissed';
    return ok(200, { question: toPublic(item) });
  }

  /**
   * Mark a grounded pending question approved. Does not write stage state.
   * @param {object} item
   * @returns {object}
   */
  function approve(item) {
    if (item.status !== 'pending_review') {
      return fail(409, 'INVALID_TRANSITION', 'Only a question pending review can be approved.');
    }
    const grounded = item.epistemicStatus === 'verified' || item.epistemicStatus === 'inferred';
    if (!grounded || !Array.isArray(item.citations) || item.citations.length === 0) {
      return fail(409, 'GROUNDING_REQUIRED', 'Approval requires a verified or inferred draft with at least one citation.');
    }
    item.status = 'approved';
    return ok(200, { question: toPublic(item) });
  }

  /**
   * Apply one moderation action to a queued question.
   * @param {string} questionId
   * @param {unknown} body
   * @returns {object}
   */
  function moderate(questionId, body) {
    if (!session) return fail(404, 'QUESTION_NOT_FOUND', 'No question has that id.');
    const item = session.questions.find((row) => row.id === questionId);
    if (!item) return fail(404, 'QUESTION_NOT_FOUND', 'No question has that id.');
    const action = body && typeof body === 'object' ? body.action : '';
    if (action === 'edit_draft') return editDraft(item, body);
    if (action === 'dismiss') return dismiss(item);
    if (action === 'approve_and_project') return approve(item);
    return fail(400, 'ACTION_INVALID', 'Moderation action must be edit_draft, dismiss, or approve_and_project.');
  }

  /**
   * The session the server opened, without its queue.
   * The stage relay uses this so a caller cannot choose the code or the
   * open/closed status. No address or report id is included.
   * @returns {{code: string, status: 'open'|'closed'}|null}
   */
  function sessionView() {
    if (!session) return null;
    return { code: session.code, status: session.status };
  }

  return { create, rotate, close, pageFor, submit, queue, moderate, sessionView };
}

module.exports = {
  ALPHABET,
  CODE_LENGTH,
  QUESTION_MAX,
  NAME_MAX,
  createAudienceQa
};
