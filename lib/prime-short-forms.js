'use strict';

/**
 * Short forms of the launch prime's directive sections.
 *
 * A launch that has a `tc start` sequence gets most of its prime twice: once
 * pushed, and once whole in the four launch steps the session must read and
 * acknowledge. The pushed copy rides a channel with a hard size cap, and over
 * that cap the engine delivers a preview in place of the whole prime. So when
 * the prime does not fit, a section the steps serve whole is pushed in its
 * short form: what the session must do, and which step has the rest.
 *
 * Two rules hold for every form here:
 * - it keeps the instruction itself, so a session that has read only the prime
 *   still behaves correctly; what it leaves out is explanation and reference;
 * - it names the step that serves the whole section, and is therefore used only
 *   where that step exists (`_collectPrimeSections` in `lib/sessions.js`).
 *
 * Pure and store-free: the caller passes in every fact, so no form can disagree
 * with the whole section about one.
 *
 * @module lib/prime-short-forms
 */

const { OPENING_ORDER, openingOrderLetter } = require('./launch-bootstrap');

/**
 * How many other live projects the short scope guard names. The whole section
 * names them all, so its length grows with the fleet; this one's must not.
 * @type {number}
 */
const SCOPE_GUARD_NAME_LIMIT = 6;

/**
 * The closing note that says where the whole section is.
 * @param {string} step - The launch step that serves it.
 * @returns {string}
 */
function wholeIn(step) {
  return `_(Whole in the ${step} step.)_`;
}

/**
 * The pointer left where a whole reference section was, when a launch step
 * serves that section.
 * @param {string} heading - The section's heading line.
 * @param {string} step - The launch step that serves it.
 * @param {string} [fact] - One fact worth keeping beside the pointer.
 * @returns {string}
 */
function servedByStep(heading, step, fact = '') {
  return `${heading}\n${fact ? `${fact} ` : ''}${wholeIn(step)}\n`;
}

/**
 * @returns {string}
 */
function banner() {
  return 'Begin your FIRST visible reply to the operator with the banner line `*TangleClaw\'d into existence.*` on its own line, '
    + 'in every session, even when the operator opens with a direct task. It does NOT authorize starting work.\n';
}

/**
 * @param {{name: string}} project - The project the session owns.
 * @returns {string}
 */
function ownership(project) {
  return `## Session Ownership\nThis session owns one project: **${project.name}**. Treat it as the project you are working in. ${wholeIn('identity')}\n`;
}

/**
 * @param {{name: string}} project - The project the session owns.
 * @param {string[]} others - Names of the other projects with a live session.
 * @returns {string}
 */
function scopeGuard(project, others) {
  const named = others.slice(0, SCOPE_GUARD_NAME_LIMIT).map((n) => `\`${n}\``).join(', ');
  const more = others.length > SCOPE_GUARD_NAME_LIMIT ? ` and ${others.length - SCOPE_GUARD_NAME_LIMIT} more` : '';
  return [
    '## Scope Guard',
    `Before acting on a request that clearly belongs to a project other than **${project.name}**, STOP, flag it in one `
      + 'line naming the likely tab, and wait for the operator\'s confirmation. Never refuse outright.'
      + (named ? ` Live now: ${named}${more}.` : ''),
    wholeIn('identity'),
    ''
  ].join('\n');
}

/**
 * Prose for each opening-order stage. Position and lettering come from
 * `OPENING_ORDER`, as they do in the whole section.
 * @type {Record<string, string>}
 */
const OPENING_STAGES = Object.freeze({
  banner: 'the banner line, and one line saying you are reading your launch context',
  sequence: 'every step, acknowledged with the command it prints',
  freshness: 'the task step\'s read-only checks, `tc start ready`, then any startup message project rules require',
  propose: 'propose the project action, and stop there'
});

/**
 * @returns {string}
 */
function launchSequence() {
  const [first, last, gated] = ['banner', 'freshness', 'propose'].map(openingOrderLetter);
  return [
    '## Launch sequence',
    'Run `tc start next` now, before any other work, and follow what it prints. Your opening, in order: '
      + `${OPENING_ORDER.map((id) => `${openingOrderLetter(id)} ${OPENING_STAGES[id]}`).join('; ')}.`,
    `${first} through ${last} are already authorized: do not ask the operator to approve them. A wait-for-confirmation rule `
      + `gates only ${gated}. Reading and attesting authorize no project work, and an explicit preflight, recovery or `
      + `privileged-action approval still applies. ${wholeIn('identity')}`,
    ''
  ].join('\n');
}

/**
 * Base-branch CI, the checkout and stranded wraps: observations, not directives.
 * @returns {string}
 */
function stateNotices() {
  return '_Base-branch CI, checkout freshness and stranded wraps: unknown until you read the state step._\n';
}

/**
 * @returns {string}
 */
function ruleSources() {
  return '## Rule sources in force\nMore than one binding rule source can reach this session. When two disagree, say so '
    + `rather than pick one silently. ${wholeIn('governance')}\n`;
}

/**
 * @param {string} workspaceId - This launch's Medusa workspace id.
 * @param {string} replyInstruction - How this project's sessions reply.
 * @returns {string}
 */
function medusa(workspaceId, replyInstruction) {
  return [
    '## Medusa Switchboard — session messaging',
    `You are a Medusa participant. **Your workspace id:** \`${workspaceId}\`. TangleClaw runs your listener; never register your own.`,
    '- **Context, not a task:** no inbox checks at session start, only when a message arrives or the operator asks. One '
      + 'exception: a startup message your project\'s rules require, sent right after `tc start ready`.',
    `- **When one arrives:** \`tc message read\`, act on it, reply with ${replyInstruction}, then \`tc message ack <id>\`. `
      + `Keep answering until the initiator closes the exchange. ${wholeIn('identity')}`,
    ''
  ].join('\n');
}

/**
 * The pointer to the consumer contract, for a prime whose Medusa section is in
 * its short form and so lists no endpoints to refer back to.
 * @param {string|null} source - Where the contract is, or null when it could not be found.
 * @returns {string[]}
 */
function medusaContract(source) {
  return [`_(Medusa consumer contract: ${source ? `\`${source}\`` : 'not found on this machine'})_`, ''];
}

/**
 * Names where the record came from, because that decides how far to trust it
 * and the proposal must repeat it (#1675).
 * @param {{origin: string, publicationId?: string, newerSession?: object|null}} source - What the Resume is drawn from.
 * @returns {string}
 */
function resume(source) {
  const from = source.origin === 'publication'
    ? `handoff publication \`${source.publicationId}\`${source.newerSession ? ', OLDER than the latest session' : ''}`
    : 'the continuity index, UNBOUND: no handoff vouches for it';
  return [
    '## Resume — the proposal that closes your initialization',
    `The last session recorded where it left off. Source: ${from}. The task step has the record whole and the checks to run `
      + 'first. After the launch sequence, emit a short, visible resume proposal from it. You MUST NOT start the work it '
      + 'proposes until the operator confirms.',
    ''
  ].join('\n');
}

/**
 * @returns {string}
 */
function wrapping() {
  return '## Wrapping this session\nTo wrap up, tell the user to use the Wrap button in the session view; nothing you print '
    + `opens it. ${wholeIn('identity')}\n`;
}

module.exports = {
  servedByStep,
  banner,
  ownership,
  scopeGuard,
  launchSequence,
  stateNotices,
  ruleSources,
  medusa,
  medusaContract,
  resume,
  wrapping
};
