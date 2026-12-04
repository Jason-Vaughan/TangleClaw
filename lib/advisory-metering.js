'use strict';

/**
 * Advisory metering (#3512): the pure arithmetic behind per-author daily
 * quotas, prepaid credits, operator overrides and the zero-LLM exhaustion
 * reply on the advisory surface. Nothing here reads or writes storage or the
 * clock -- every caller passes `now` and the rows it read -- so each rule is
 * provable on its own and the gateway owns the one place they are applied.
 *
 * A day is a UTC calendar day, so every operator, peer and reset time agrees
 * on when it turns over. A "prompt" is one Advisor turn that produced output:
 * a turn the engine never answered costs the peer nothing.
 */

/** How a turn's credits are counted. */
const METERING_MODES = Object.freeze(['prompt', 'token_weighted']);

/** What the operator can press for a temporary bypass. */
const OVERRIDE_DURATIONS = Object.freeze(['1h', '2h', 'rest-of-day']);

/** How a turn that was let through was paid for, in the order they are tried. */
const FUNDING = Object.freeze(['override', 'grace', 'free', 'bonus']);

/**
 * The settings an install has before the operator configures anything:
 * metering off, which leaves the advisory surface exactly as it was. A cap of
 * 0 means no cap, the same convention as the surface's hourly caps.
 */
const DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'prompt',
  dailyPromptCap: 0,
  dailyTokenCap: 0,
  tokensPerCredit: 1000,
  maxInboundLength: 0,
  topUpUrl: null,
  operatorGraceMinutes: 0
});

/** Upper bounds that keep a typo from reading as a deliberate setting. */
const LIMITS = Object.freeze({
  dailyPromptCap: 100000,
  dailyTokenCap: 1000000000,
  tokensPerCredit: 10000000,
  maxInboundLength: 8000,
  operatorGraceMinutes: 1440,
  topUpUrlLength: 200,
  creditGrant: 100000,
  ratePer1k: 1000,
  // The smallest nonzero rate taken: far above where a turn's cost could
  // underflow to zero, so a nonzero rate always prices a nonzero turn.
  ratePer1kMinPositive: 1e-12
});

/** A model name as a rate is keyed on: short enough for a settings key. */
const MODEL_KEY = /^[A-Za-z0-9._:/-]{1,47}$/;

/** Characters per token in the fallback estimate. */
const CHARS_PER_TOKEN = 4;

/**
 * The UTC day an instant falls in.
 * @param {string} nowIso - An ISO timestamp.
 * @returns {string} `YYYY-MM-DD`.
 */
function usageDay(nowIso) {
  return new Date(nowIso).toISOString().slice(0, 10);
}

/**
 * When the day an instant falls in ends: the next UTC midnight.
 * @param {string} nowIso - An ISO timestamp.
 * @returns {string} ISO timestamp.
 */
function nextResetAt(nowIso) {
  const at = new Date(nowIso);
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1)).toISOString();
}

/**
 * Whether a value is a whole number no smaller than zero.
 * @param {*} n - Candidate.
 * @returns {boolean}
 */
function _count(n) {
  return Number.isInteger(n) && n >= 0;
}

/**
 * The tokens one turn used. An engine that reports its own counts is taken at
 * its word; one that does not gets the deterministic estimate
 * `ceil((inChars + outChars) / 4)` for the turn, split so the two halves always
 * add up to exactly that: the input is `ceil(inChars / 4)` and the output is
 * what remains.
 * @param {string} promptText - Everything sent to the engine.
 * @param {string} replyText - Everything it answered, before any filtering.
 * @param {{inputTokens?: number, outputTokens?: number}|null} [reported] - The engine's own counts.
 * @returns {{inputTokens: number, outputTokens: number, estimated: boolean}}
 */
function turnTokens(promptText, replyText, reported) {
  if (reported && _count(reported.inputTokens) && _count(reported.outputTokens)) {
    return { inputTokens: reported.inputTokens, outputTokens: reported.outputTokens, estimated: false };
  }
  const inChars = typeof promptText === 'string' ? promptText.length : 0;
  const outChars = typeof replyText === 'string' ? replyText.length : 0;
  const total = Math.ceil((inChars + outChars) / CHARS_PER_TOKEN);
  const inputTokens = Math.ceil(inChars / CHARS_PER_TOKEN);
  return { inputTokens, outputTokens: total - inputTokens, estimated: true };
}

/**
 * The credits one turn burns: one per prompt, or one per `tokensPerCredit`
 * tokens rounded up, so a large paste costs in proportion to its size.
 * @param {{mode: string, tokensPerCredit: number}} config - Metering config.
 * @param {number} totalTokens - The turn's input and output tokens together.
 * @returns {number}
 */
function creditsFor(config, totalTokens) {
  if (config.mode === 'token_weighted') return Math.ceil(totalTokens / config.tokensPerCredit);
  return 1;
}

/**
 * Whether the day's free allowance still has room, judged on the prompts and
 * tokens free turns have already used today. A cap of 0 never runs out.
 * @param {{dailyPromptCap: number, dailyTokenCap: number}} config - Metering config.
 * @param {{prompts: number, tokens: number}} freeUsage - Today's free turns so far.
 * @returns {boolean}
 */
function freeAvailable(config, freeUsage) {
  if (config.dailyPromptCap > 0 && freeUsage.prompts >= config.dailyPromptCap) return false;
  if (config.dailyTokenCap > 0 && freeUsage.tokens >= config.dailyTokenCap) return false;
  return true;
}

/**
 * Decide, before any engine is called, whether a peer's next turn may run and
 * what pays for it: an operator override, the operator-present grace window,
 * the day's free allowance, then prepaid credit. With none of those left the
 * peer is exhausted and gets the zero-LLM reply instead.
 * @param {object} input
 * @param {{dailyPromptCap: number, dailyTokenCap: number}} input.config - Metering config.
 * @param {{prompts: number, tokens: number}} input.freeUsage - Today's free turns so far.
 * @param {number} input.bonusCredits - Prepaid balance.
 * @param {boolean} input.overrideActive - Whether an operator override is live.
 * @param {boolean} input.graceActive - Whether the operator posted recently enough.
 * @returns {{funding: string}|{exhausted: true}}
 */
function admit({ config, freeUsage, bonusCredits, overrideActive, graceActive }) {
  if (overrideActive) return { funding: 'override' };
  if (graceActive) return { funding: 'grace' };
  if (freeAvailable(config, freeUsage)) return { funding: 'free' };
  if (bonusCredits > 0) return { funding: 'bonus' };
  return { exhausted: true };
}

/**
 * What a turn paid for with prepaid credit takes off the balance. A turn is
 * never stopped half way, so a token-weighted turn that costs more than is
 * left takes the balance to zero and no further.
 * @param {string} funding - How the turn was admitted.
 * @param {number} credits - What the turn cost.
 * @param {number} balance - Prepaid balance before the turn.
 * @returns {number}
 */
function bonusDebit(funding, credits, balance) {
  return funding === 'bonus' ? Math.min(credits, Math.max(0, balance)) : 0;
}

/**
 * The operator's own estimate of what a turn cost, from the rate they set for
 * the model that answered. No rate, no estimate: never a guessed price.
 * @param {{inputPer1k: number, outputPer1k: number}|null} rate - USD per 1,000 tokens.
 * @param {number} inputTokens - Input tokens.
 * @param {number} outputTokens - Output tokens.
 * @returns {number|null} USD, unrounded: rounding here would price a tiny but real cost at zero.
 */
function estimateCostUsd(rate, inputTokens, outputTokens) {
  if (!rate) return null;
  return (inputTokens / 1000) * rate.inputPer1k + (outputTokens / 1000) * rate.outputPer1k;
}

/**
 * Whether a number is a rate this module takes: 0 (a model that costs
 * nothing), or from {@link LIMITS}.ratePer1kMinPositive up to
 * {@link LIMITS}.ratePer1k USD per 1,000 tokens.
 * @param {*} n - Candidate.
 * @returns {boolean}
 */
function _usableRate(n) {
  return typeof n === 'number' && Number.isFinite(n)
    && (n === 0 || (n >= LIMITS.ratePer1kMinPositive && n <= LIMITS.ratePer1k));
}

/**
 * When an override pressed now expires.
 * @param {string} duration - One of {@link OVERRIDE_DURATIONS}.
 * @param {string} nowIso - An ISO timestamp.
 * @returns {string} ISO timestamp.
 */
function overrideExpiry(duration, nowIso) {
  if (duration === '1h') return new Date(Date.parse(nowIso) + 3600000).toISOString();
  if (duration === '2h') return new Date(Date.parse(nowIso) + 7200000).toISOString();
  return nextResetAt(nowIso);
}

/**
 * The top-up link for one peer: the operator's URL with
 * `client_reference_id` set to the peer's id, so a payment page can credit
 * the right person. Null when the operator has set no URL.
 * @param {string|null} url - The operator's top-up URL.
 * @param {string} authorId - The peer's id.
 * @returns {string|null}
 */
function topUpLink(url, authorId) {
  if (!url) return null;
  const link = new URL(url);
  link.searchParams.set('client_reference_id', authorId);
  return link.toString();
}

/**
 * The reply an exhausted peer gets in place of an Advisor turn. It is written
 * by the server, so it costs nothing and says only the reset time and, when
 * the operator set one, where to top up.
 * @param {object} input
 * @param {string} input.resetAt - When the free allowance comes back.
 * @param {string|null} input.topUpUrl - The operator's top-up URL.
 * @param {string} input.authorId - The peer's id.
 * @returns {string}
 */
function exhaustionText({ resetAt, topUpUrl, authorId }) {
  const lines = [`Today's advisory allowance is used up. It resets at ${resetAt} (midnight UTC).`];
  const link = topUpLink(topUpUrl, authorId);
  if (link) lines.push(`Add prepaid credit: ${link}`);
  return lines.join('\n');
}

/**
 * Check a top-up URL: an absolute `https:` URL with no credentials in it.
 * @param {*} value - Candidate.
 * @returns {boolean}
 */
function _usableTopUpUrl(value) {
  if (typeof value !== 'string' || !value || value.length > LIMITS.topUpUrlLength) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && !url.username && !url.password;
}

/**
 * Check an operator's metering change against what is on file, field by
 * field: a field the body leaves out keeps its current value. Strict, unlike
 * the lenient read of what is already stored -- a bad value here is refused
 * with the field it was found in, never quietly replaced by a default.
 * `tokensPerCredit` must always be a positive whole number, since a
 * token-weighted turn divides by it.
 * @param {object} body - The operator's change.
 * @param {object} current - The config on file.
 * @returns {{config: object}|{error: string}}
 */
function normalizeConfig(body, current) {
  const input = body && typeof body === 'object' ? body : {};
  const pick = (name) => (input[name] === undefined ? current[name] : input[name]);
  const config = {};
  config.enabled = pick('enabled');
  if (typeof config.enabled !== 'boolean') return { error: 'enabled must be true or false.' };
  config.mode = pick('mode');
  if (!METERING_MODES.includes(config.mode)) return { error: `mode must be one of: ${METERING_MODES.join(', ')}.` };
  for (const name of ['dailyPromptCap', 'dailyTokenCap', 'maxInboundLength', 'operatorGraceMinutes']) {
    config[name] = pick(name);
    if (!_count(config[name]) || config[name] > LIMITS[name]) {
      return { error: `${name} must be a whole number from 0 to ${LIMITS[name]}.` };
    }
  }
  config.tokensPerCredit = pick('tokensPerCredit');
  if (!Number.isInteger(config.tokensPerCredit) || config.tokensPerCredit < 1 || config.tokensPerCredit > LIMITS.tokensPerCredit) {
    return { error: `tokensPerCredit must be a whole number from 1 to ${LIMITS.tokensPerCredit}.` };
  }
  const url = pick('topUpUrl');
  config.topUpUrl = url === '' || url == null ? null : url;
  if (config.topUpUrl !== null && !_usableTopUpUrl(config.topUpUrl)) {
    return { error: `topUpUrl must be an https URL of at most ${LIMITS.topUpUrlLength} characters, with no credentials in it.` };
  }
  return { config };
}

/**
 * Check one per-model rate: a model name a settings key can hold and two
 * non-negative USD amounts per 1,000 tokens.
 * @param {object} body - `{model, inputPer1kUsd, outputPer1kUsd}`.
 * @returns {{model: string, rate: {inputPer1k: number, outputPer1k: number}}|{error: string}}
 */
function normalizeRate(body) {
  const input = body && typeof body === 'object' ? body : {};
  if (typeof input.model !== 'string' || !MODEL_KEY.test(input.model)) {
    return { error: 'model must be 1-47 letters, digits or . _ : / -.' };
  }
  if (!_usableRate(input.inputPer1kUsd) || !_usableRate(input.outputPer1kUsd)) {
    return {
      error: `inputPer1kUsd and outputPer1kUsd must each be 0, or a number from ${LIMITS.ratePer1kMinPositive} to ${LIMITS.ratePer1k}.`
    };
  }
  return { model: input.model, rate: { inputPer1k: input.inputPer1kUsd, outputPer1k: input.outputPer1kUsd } };
}

/**
 * Read a stored rate back, exactly as it was set. A value that is not two
 * numbers {@link normalizeRate} would take is no rate at all, so the
 * estimate it would have fed stays null -- never a different price.
 * @param {string|null} stored - `"<inputPer1k>,<outputPer1k>"`.
 * @returns {{inputPer1k: number, outputPer1k: number}|null}
 */
function parseRate(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split(',');
  if (parts.length !== 2) return null;
  const [inputPer1k, outputPer1k] = parts.map(_storedRatePart);
  return inputPer1k !== null && outputPer1k !== null && _usableRate(inputPer1k) && _usableRate(outputPer1k)
    ? { inputPer1k, outputPer1k } : null;
}

/**
 * One stored rate, read as the number its text means, or null. Whether it is
 * zero is decided from the text's own digits, not from the converted number:
 * `0`, `0.0` or `0e5` is a deliberate zero, but text with any nonzero digit
 * that converts to zero (`1e-999`, which underflows) or to infinity means a
 * rate the number cannot hold, so it is no rate rather than a free one.
 * @param {string} text - One side of a stored rate.
 * @returns {number|null}
 */
function _storedRatePart(text) {
  const m = /^(\d+)(?:\.(\d+))?(?:e[+-]?\d+)?$/i.exec(text);
  if (!m) return null;
  const zero = /^0+$/.test(m[1] + (m[2] || ''));
  const n = Number(text);
  if (!Number.isFinite(n)) return null;
  if (zero) return 0;
  return n === 0 ? null : n;
}

/**
 * Write a rate the way {@link parseRate} reads it. `String(n)` is
 * JavaScript's shortest form that reads back as the very same number, so
 * every rate {@link normalizeRate} takes survives storage unchanged, however
 * many digits it has or however small it is.
 * @param {{inputPer1k: number, outputPer1k: number}} rate - USD per 1,000 tokens.
 * @returns {string}
 */
function formatRate(rate) {
  return `${String(rate.inputPer1k)},${String(rate.outputPer1k)}`;
}

module.exports = {
  METERING_MODES,
  OVERRIDE_DURATIONS,
  FUNDING,
  DEFAULTS,
  LIMITS,
  MODEL_KEY,
  usageDay,
  nextResetAt,
  turnTokens,
  creditsFor,
  freeAvailable,
  admit,
  bonusDebit,
  estimateCostUsd,
  overrideExpiry,
  topUpLink,
  exhaustionText,
  normalizeConfig,
  normalizeRate,
  parseRate,
  formatRate
};
