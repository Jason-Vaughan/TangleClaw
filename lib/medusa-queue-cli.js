'use strict';

/**
 * `tc actions` (#3508): the Medusa action queue from a session's own terminal.
 *
 * This half reads the command line and renders the answers. The requests are
 * made in `lib/tc-verbs.js`, with every other verb's. It opens no store, as no
 * part of `tc` does, so it must not require `lib/medusa-queue.js`.
 *
 * @module lib/medusa-queue-cli
 */

/** The `tc actions` subverbs, in help order. */
const ACTIONS_SUBVERBS = Object.freeze(['mine', 'list', 'messages', 'show', 'create', 'update', 'link', 'merge', 'dismiss', 'restore', 'access']);

const ACTIONS_USAGE = 'usage: tc actions mine\n'
  + '     | tc actions list [--owner <project-id>|none] [--status open|<status>] [--priority <p>] [--source <message-id>|<project-id>] [--older-than <hours>] [--overdue]\n'
  + '     | tc actions messages [--disposition untriaged|linked|no_action] [--recipient <project-id>] [--sender <project-id>] [--older-than <hours>] [--unread] [--open] [--duplicates]\n'
  + '     | tc actions show <item-id>\n'
  + '     | tc actions create <message-id>... --summary "<text>" [--owner <project-id>] [--priority low|normal|high|urgent] [--next "<text>"] [--due <date>] [--split]\n'
  + '     | tc actions update <item-id> [--status new|triaged|in_progress|blocked|done|superseded] [--blocked-reason "<text>"] [--owner <project-id>|none] [--summary "<text>"] [--priority <p>] [--next "<text>"] [--due <date>|none] [--note "<text>"]\n'
  + '     | tc actions link <item-id> <message-id>... [--split]\n'
  + '     | tc actions merge <item-that-stays> <other-item> [--note "<text>"]\n'
  + '     | tc actions dismiss|restore <message-id>... [--note "<text>"]\n'
  + '     | tc actions access\n';

/** What a flag's value becomes: `project` a project id or none, `hours` seconds, `none` text where "none" clears. */
const FLAGS = Object.freeze({
  '--owner': { field: 'ownerProjectId', type: 'project' },
  '--status': { field: 'status', type: 'text' },
  '--priority': { field: 'priority', type: 'text' },
  '--source': { field: 'source', type: 'text' },
  '--older-than': { field: 'minAgeSeconds', type: 'hours' },
  '--overdue': { field: 'overdue', type: 'flag' },
  '--disposition': { field: 'disposition', type: 'text' },
  '--recipient': { field: 'recipient', type: 'project' },
  '--sender': { field: 'sender', type: 'project' },
  '--unread': { field: 'unread', type: 'flag' },
  '--open': { field: 'open', type: 'flag' },
  '--duplicates': { field: 'duplicates', type: 'flag' },
  '--summary': { field: 'summary', type: 'text' },
  '--next': { field: 'nextAction', type: 'none' },
  '--due': { field: 'dueAt', type: 'none' },
  '--blocked-reason': { field: 'blockedReason', type: 'text' },
  '--note': { field: 'note', type: 'text' },
  '--split': { field: 'split', type: 'flag' }
});

/** Which flags each subverb takes. */
const TAKES = Object.freeze({
  mine: [],
  list: ['--owner', '--status', '--priority', '--source', '--older-than', '--overdue'],
  messages: ['--disposition', '--recipient', '--sender', '--older-than', '--unread', '--open', '--duplicates'],
  show: [],
  create: ['--summary', '--owner', '--priority', '--next', '--due', '--split'],
  update: ['--status', '--blocked-reason', '--owner', '--summary', '--priority', '--next', '--due', '--note'],
  link: ['--split'],
  merge: ['--note'],
  dismiss: ['--note'],
  restore: ['--note'],
  access: []
});

/** How many ids each subverb needs: at least, at most. */
const IDS = Object.freeze({
  mine: [0, 0], list: [0, 0], messages: [0, 0], access: [0, 0], show: [1, 1], update: [1, 1],
  create: [1, 100], link: [2, 101], merge: [2, 2], dismiss: [1, 100], restore: [1, 100]
});

/**
 * Read one flag's value.
 * @param {string} flag - The flag
 * @param {string|undefined} raw - What followed it
 * @returns {{value: *}|{error: string}}
 */
function _flagValue(flag, raw) {
  const { type } = FLAGS[flag];
  if (raw === undefined) return { error: `${flag} needs a value` };
  if (type === 'project') {
    if (raw === 'none') return { value: null };
    return /^[1-9]\d*$/.test(raw) ? { value: Number(raw) } : { error: `${flag} needs a project id (tc sessions lists them)` };
  }
  if (type === 'hours') {
    const hours = Number(raw);
    return raw.trim() && hours > 0 && Number.isFinite(hours)
      ? { value: Math.max(1, Math.round(hours * 3600)) } : { error: `${flag} needs a number of hours` };
  }
  return { value: type === 'none' && raw === 'none' ? null : raw };
}

/**
 * Split a subverb's arguments into ids and flags, in any order.
 * @param {string} sub - The subverb
 * @param {string[]} args - Arguments after it
 * @returns {{ids: string[], flags: object}|{error: string}}
 */
function parseActionsArgs(sub, args) {
  const ids = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i].startsWith('--')) {
      ids.push(args[i]);
      continue;
    }
    if (!TAKES[sub].includes(args[i])) return { error: `${sub} does not take ${args[i]}` };
    const { field, type } = FLAGS[args[i]];
    if (type === 'flag') {
      flags[field] = true;
      continue;
    }
    const read = _flagValue(args[i], args[i + 1]);
    if (read.error) return read;
    flags[field] = read.value;
    i += 1;
  }
  const [min, max] = IDS[sub];
  if (ids.length < min) return { error: `${sub} needs ${min === 1 ? 'an id' : `${min} ids`}` };
  if (ids.length > max) return { error: max === 0 ? `${sub} takes no ${ids[0]}` : `${sub} takes at most ${max} id${max === 1 ? '' : 's'}` };
  if (sub === 'create' && !flags.summary) return { error: 'create needs --summary' };
  if (sub === 'update' && Object.keys(flags).every((k) => k === 'note')) return { error: 'update needs something to change' };
  return { ids, flags };
}

/**
 * A query string from filter values.
 * @param {object} filters - Filter names and values
 * @returns {string} With its leading `?`, or empty
 */
function actionsQuery(filters) {
  const pairs = Object.entries(filters).map(([k, v]) => `${k}=${encodeURIComponent(v === null ? 'none' : v)}`);
  return pairs.length ? `?${pairs.join('&')}` : '';
}

/**
 * An age in the largest whole unit that fits.
 * @param {number|null} seconds - Age
 * @returns {string}
 */
function _age(seconds) {
  if (seconds == null) return 'unknown age';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 48 * 3600) return `${Math.floor(seconds / 3600)} h`;
  return `${Math.floor(seconds / 86400)} days`;
}

/**
 * Text from the API, safe to print on one line of a terminal.
 * @param {*} value - Text another session wrote
 * @returns {string}
 */
function _line(value) {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
}

/**
 * Who a party or owner is.
 * @param {object|null} p - From the API
 * @returns {string}
 */
function _who(p) {
  if (!p) return 'nobody';
  if (p.redacted) return 'another fleet';
  return _line(p.name || p.workspaceId || (p.projectId ? `project ${p.projectId}` : p.kind));
}

/**
 * One work item, on one or a few lines.
 * @param {object} i - Item from the API
 * @returns {string}
 */
function renderActionItem(i) {
  const head = `${i.itemId}  [${i.status}] ${i.priority}, ${_age(i.ageSeconds)} old`;
  if (i.redacted) return `${head}\n  ${_line(i.summary)} (details withheld)`;
  const lines = [`${head}, owner ${_who(i.owner)}`, `  ${_line(i.summary)}`];
  if (i.nextAction) lines.push(`  next: ${_line(i.nextAction)}`);
  if (i.dueAt) lines.push(`  due: ${i.dueAt}${i.overdue ? ' (OVERDUE)' : ''}`);
  if (i.blockedReason) lines.push(`  blocked: ${_line(i.blockedReason)}`);
  if (i.mergedInto) lines.push(`  merged into ${i.mergedInto}`);
  return lines.join('\n');
}

/**
 * One message, on one line.
 * @param {object} m - Message from the API
 * @returns {string}
 */
function renderActionMessage(m) {
  const marks = [m.disposition];
  if (m.replyRequired) marks.push('reply required');
  if (m.delivery.endedAt) marks.push('conversation ended');
  if (m.duplicate.of) marks.push(`repeats ${m.duplicate.of}`);
  return `${m.messageId}  ${_who(m.sender)} -> ${_who(m.recipient)}, ${_age(m.ageSeconds)} ago, ${m.delivery.state} (${marks.join(', ')})`;
}

/**
 * The counts of a queue.
 * @param {object} s - `summary` from the API
 * @returns {string}
 */
function renderActionSummary(s) {
  const items = [`${s.items.open} open item${s.items.open === 1 ? '' : 's'}`];
  if (s.items.open) items.push(`oldest ${_age(s.items.oldestOpenAgeSeconds)}`);
  if (s.items.unassigned) items.push(`${s.items.unassigned} unassigned`);
  if (s.items.overdue) items.push(`${s.items.overdue} overdue`);
  if (s.items.byStatus.blocked) {
    const owners = s.items.blockedOwners.map((o) => `${_who(o)} ${o.count}`).join(', ');
    items.push(`${s.items.byStatus.blocked} blocked${owners ? ` (${owners})` : ''}`);
  }
  const mail = [`${s.messages.untriaged} untriaged message${s.messages.untriaged === 1 ? '' : 's'}`];
  if (s.messages.untriaged) mail.push(`${s.messages.untriagedOpen} still open`, `oldest ${_age(s.messages.oldestUntriagedAgeSeconds)}`);
  mail.push(`${s.messages.unread} unread`);
  if (s.messages.possibleDuplicates) mail.push(`${s.messages.possibleDuplicates} possible repeats`);
  return `${items.join(', ')}\n${mail.join(', ')}\n`;
}

/**
 * A titled list, or a line saying it is empty.
 * @param {object[]} rows - Rows from the API
 * @param {(row: object) => string} render - One row's text
 * @param {string} empty - What to say with none
 * @param {number} [total] - How many match in all
 * @returns {string}
 */
function renderActionList(rows, render, empty, total = rows.length) {
  if (!rows.length) return `${empty}\n`;
  const more = total > rows.length ? `\n${rows.length} of ${total} shown.` : '';
  return `${rows.map(render).join('\n')}${more}\n`;
}

/**
 * One item in full.
 * @param {object} d - From `GET /items/:id`, or the answer to a change
 * @returns {string}
 */
function renderActionDetail(d) {
  const lines = [renderActionItem(d.item)];
  if (d.sources.length) lines.push('Messages behind it:', ...d.sources.map((m) => `  ${renderActionMessage(m)}`));
  if (d.hiddenSources) lines.push(`  and ${d.hiddenSources} you may not see`);
  if (d.events.length) {
    const value = (v) => (v && typeof v === 'object' ? _who(v) : _line(v ?? 'none'));
    lines.push('History:', ...d.events.map((e) => `  ${e.at} ${e.kind.replace(/_/g, ' ')}`
      + `${e.from !== null || e.to !== null ? `: ${value(e.from)} -> ${value(e.to)}` : ''}`
      + `${e.messageId ? ` ${e.messageId}` : ''}, by ${_who(e.by)}${e.note ? ` (${_line(e.note)})` : ''}`));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The access matrix.
 * @param {object} d - From `GET /access`
 * @returns {string}
 */
function renderActionAccess(d) {
  const rows = d.rows.map((r) => `${_who(r.project)}\n${r.can.map((c) => `  ${c.level} ${_who(c.queue)} (${c.reason})`).join('\n')}`);
  const always = d.always.map((a) => `${a.who}: ${a.level} everything${a.note ? ` (${a.note})` : ''}`);
  return `${[...rows, ...always].join('\n')}\n`;
}

module.exports = {
  ACTIONS_SUBVERBS, ACTIONS_USAGE, parseActionsArgs, actionsQuery,
  renderActionItem, renderActionMessage, renderActionSummary, renderActionList, renderActionDetail, renderActionAccess
};
