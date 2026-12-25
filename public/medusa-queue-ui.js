'use strict';
/* ── TangleClaw — the Medusa action queue (#3508) ── */
/* What agents were asked to do, and where it stands. Three tabs:             */
/*   Work      every work item, filtered by owner, status, age and source     */
/*   Messages  what came in, whether it was read, and whether anyone has      */
/*             decided what it asks for                                       */
/*   Agents    one agent's own queue, and which queues it may see or change   */
/*             and why                                                        */
/*                                                                            */
/* Self-contained, like release-leases.js: loaded as a plain script after     */
/* api-helper.js on index.html, it adds its own header button, its own        */
/* full-page dialog and its own styles. Without the button's anchor (any      */
/* other page) it does nothing.                                               */
/*                                                                            */
/* It decides nothing about access. The server leaves out or redacts what the */
/* reader may not see, and refuses what the reader may not change; this page  */
/* shows the answer in the server's words. Everything it draws is set as text,*/
/* never as markup.                                                           */

(function (global) {
  const BASE = '/api/medusa/queue';
  const ANCHOR_ID = 'groupsToggle';
  const TOGGLE_ID = 'medusaQueueToggle';
  const DIALOG_ID = 'medusaQueueDialog';
  const STYLE_ID = 'medusaQueueStyles';
  const REFRESH_MS = 30000;
  const PAGE = 50;

  const VIEWS = Object.freeze({ work: 'Work', mail: 'Messages', agents: 'Agents and access' });
  const STATUS = Object.freeze({
    new: 'New', triaged: 'Triaged', in_progress: 'In progress', blocked: 'Blocked', done: 'Done', superseded: 'Superseded'
  });
  const PRIORITY = Object.freeze({ low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' });
  const TRIAGE = Object.freeze({ untriaged: 'Not triaged', linked: 'Has a work item', no_action: 'No action needed' });
  const AGES = Object.freeze([['', 'Any age'], ['3600', 'Over 1 hour'], ['86400', 'Over 1 day'], ['259200', 'Over 3 days'], ['604800', 'Over 7 days']]);
  const EVENTS = Object.freeze({
    created: 'Raised', assigned: 'Owner', status: 'Status', summary: 'Summary', priority: 'Priority', next_action: 'Next step',
    due: 'Due', blocked_reason: 'Waiting for', source_added: 'Message added', source_removed: 'Message taken off',
    merged_from: 'Another item was merged into this one', merged_into: 'Merged into another item'
  });

  /** The filters each list starts with; also which ones it has. */
  const FILTERS = Object.freeze({
    work: { owner: '', status: 'open', priority: '', minAgeSeconds: '', source: '', overdue: '' },
    mail: { disposition: 'untriaged', recipient: '', sender: '', minAgeSeconds: '', open: '', unread: '', duplicates: '' }
  });

  /**
   * A fresh state, as when the dialog opens.
   * @returns {object}
   */
  function freshState() {
    return {
      open: false, view: 'work', signedIn: false, busy: false, notice: null, loadError: null,
      filters: { work: { ...FILTERS.work }, mail: { ...FILTERS.mail } }, offset: { work: 0, mail: 0 },
      summary: null, rows: [], always: [], grants: [], items: null, messages: null, openItems: [],
      picked: new Map(), detail: null, agent: null, agentSearch: '', showFilters: false
    };
  }

  let state = freshState();
  /** The dialog's fixed parts, by name. */
  const ui = {};
  let timer = null;
  /** Counts loads, so an answer that a later load has overtaken is dropped. */
  let loads = 0;

  // ── Drawing ──

  /**
   * Make an element. Text goes in as text, so nothing an agent wrote is ever
   * read as markup.
   * @param {string} tag
   * @param {object} [props] - `text`, `class`, `on` (`{event: handler}`), element properties, and attributes
   * @param {...(HTMLElement|Array|null|false)} kids - Nested lists are flattened
   * @returns {HTMLElement}
   */
  function h(tag, props = {}, ...kids) {
    const el = global.document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null) continue;
      if (k === 'text') el.textContent = String(v);
      else if (k === 'class') el.className = v;
      else if (k === 'on') for (const [type, fn] of Object.entries(v)) el.addEventListener(type, fn);
      else if (['value', 'disabled', 'checked', 'hidden', 'id', 'type', 'title', 'selected', 'required'].includes(k)) el[k] = v;
      else el.setAttribute(k, String(v));
    }
    for (const kid of kids.flat(Infinity)) if (kid) el.appendChild(kid);
    return el;
  }

  /**
   * Replace what a region holds, keeping focus on the same control and the
   * scroll position where they were.
   * @param {HTMLElement} region
   * @param {...(HTMLElement|Array|null|false)} kids - Nested lists are flattened
   * @returns {void}
   */
  function fill(region, ...kids) {
    const doc = global.document;
    const was = doc.activeElement;
    const held = was && typeof was.getAttribute === 'function' ? was.getAttribute('data-key') : null;
    const caret = held && typeof was.selectionStart === 'number' ? [was.selectionStart, was.selectionEnd] : null;
    const top = ui.body ? ui.body.scrollTop : 0;
    while (region.childNodes.length) region.childNodes[0].remove();
    for (const kid of kids.flat(Infinity)) if (kid) region.appendChild(kid);
    if (ui.body) ui.body.scrollTop = top;
    if (held && !doc.activeElement?.getAttribute?.('data-key')) {
      const again = find(region, held);
      if (again) again.focus({ preventScroll: true });
      if (again && caret) again.setSelectionRange(...caret);
    }
  }

  /**
   * The element under `root` with a `data-key`.
   * @param {HTMLElement} root
   * @param {string} key
   * @returns {HTMLElement|null}
   */
  function find(root, key) {
    for (const kid of root.childNodes) {
      if (typeof kid.getAttribute !== 'function') continue;
      if (kid.getAttribute('data-key') === key) return kid;
      const deeper = find(kid, key);
      if (deeper) return deeper;
    }
    return null;
  }

  /**
   * How long ago, in the largest unit that fits.
   * @param {number|null} seconds
   * @returns {string}
   */
  function age(seconds) {
    if (seconds === null || seconds === undefined) return 'an unknown time';
    if (seconds < 60) return 'less than a minute';
    const [n, unit] = seconds < 3600 ? [Math.floor(seconds / 60), 'minute']
      : seconds < 172800 ? [Math.floor(seconds / 3600), 'hour'] : [Math.floor(seconds / 86400), 'day'];
    return `${n} ${unit}${n === 1 ? '' : 's'}`;
  }

  /**
   * A time in the reader's own zone.
   * @param {string|null} iso
   * @returns {string}
   */
  function when(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  }

  /**
   * An ISO time as a `datetime-local` control holds it.
   * @param {string|null} iso
   * @returns {string}
   */
  function toLocalInput(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }

  /**
   * Who a party, owner or actor is.
   * @param {object|null} p - From the API
   * @returns {string}
   */
  function who(p) {
    if (!p) return 'Nobody';
    if (p.redacted) return 'Another fleet';
    if (p.name) return p.name;
    if (p.projectId) return `Project ${p.projectId}`;
    return { master: 'Project Master', operator: 'Operator', system: 'TangleClaw' }[p.kind] || p.workspaceId || 'Unknown';
  }

  /**
   * What the switchboard knows about a message's delivery. Says nothing about
   * the work it asks for.
   * @param {object} m - Message from the API
   * @returns {string}
   */
  function delivery(m) {
    const d = m.delivery;
    const read = d.acknowledgedAt ? 'Acknowledged' : d.readAt ? 'Read, not acknowledged' : 'Not read';
    return d.endedAt && !d.acknowledgedAt ? `${read}, conversation ended` : read;
  }

  /**
   * Why someone may see a queue, in words.
   * @param {string} reason - From the API
   * @returns {string}
   */
  function why(reason) {
    if (reason.startsWith('fleet-role:')) return `It coordinates this fleet (${reason.slice(11).replace('-', ' ')})`;
    return {
      'own-project': 'Its own queue', 'same-fleet': 'Same fleet', grant: 'The operator granted it', 'raised-it': 'It raised this work'
    }[reason] || reason;
  }

  /**
   * A small labelled mark.
   * @param {string} text
   * @param {string} [tone] - `alert`, `warn` or none
   * @returns {HTMLElement}
   */
  function chip(text, tone) {
    return h('span', { class: `mq-chip${tone ? ` is-${tone}` : ''}`, text });
  }

  /**
   * A button.
   * @param {string} text
   * @param {Function} onClick
   * @param {object} [props] - More for {@link h}; `primary` for the main one
   * @returns {HTMLElement}
   */
  function button(text, onClick, { primary, ...props } = {}) {
    return h('button', { type: 'button', class: `mq-btn${primary ? ' is-primary' : ''}`, text, on: { click: onClick }, 'data-key': text, ...props });
  }

  /**
   * A labelled control.
   * @param {string} label
   * @param {HTMLElement} control
   * @returns {HTMLElement}
   */
  function field(label, control) {
    return h('label', { class: 'mq-field' }, h('span', { text: label }), control);
  }

  /**
   * A drop-down.
   * @param {string} key - Its `data-key`
   * @param {Array<[string, string]>} options - Value and label
   * @param {string} value - The one chosen
   * @param {(value: string) => void} onPick
   * @param {object} [props]
   * @returns {HTMLElement}
   */
  function select(key, options, value, onPick, props = {}) {
    const el = h('select', { 'data-key': key, on: { change: () => onPick(el.value) }, ...props },
      options.map(([v, label]) => h('option', { value: v, text: label, selected: v === String(value) })));
    el.value = String(value);
    return el;
  }

  /**
   * The projects as options, by name.
   * @param {Array<[string, string]>} first - Options before them
   * @returns {Array<[string, string]>}
   */
  function projectOptions(first) {
    return [...first, ...state.rows.map((r) => [String(r.project.projectId), who(r.project)]).sort((a, b) => a[1].localeCompare(b[1]))];
  }

  // ── The server ──

  /**
   * One request. A refusal is an answer, with the server's own words.
   * @param {string} url
   * @param {string} [method] - A write when given
   * @param {object} [body]
   * @returns {Promise<{ok: boolean, data: object, error: (string|null), code: (string|null)}>}
   */
  async function call(url, method, body) {
    try {
      const res = await global.tcFetch(url, method
        ? { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) } : {});
      const data = await res.json().catch(() => ({}));
      return res.ok ? { ok: true, data, error: null, code: null }
        : { ok: false, data, error: data.error || `The server answered ${res.status}.`, code: data.code || null };
    } catch {
      return { ok: false, data: {}, error: 'TangleClaw did not answer. Nothing was changed on this page.', code: 'NO_ANSWER' };
    }
  }

  /**
   * A list's address with its filters.
   * @param {string} view - `work` or `mail`
   * @returns {string}
   */
  function listUrl(view) {
    const pairs = Object.entries(state.filters[view]).filter(([, v]) => v !== '');
    pairs.push(['limit', String(PAGE)], ['offset', String(state.offset[view])]);
    return `${BASE}${view === 'mail' ? '/messages' : ''}?${pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
  }

  /**
   * Read what the current tab shows, then draw it. Edits in progress are kept.
   * @returns {Promise<void>}
   */
  async function load() {
    const mine = ++loads;
    const { view, detail, agent } = state;
    const reads = {
      access: call(`${BASE}/access`), me: call('/api/auth/me'),
      list: call(view === 'mail' ? `${BASE}?limit=1` : listUrl('work')),
      messages: view === 'mail' ? call(listUrl('mail')) : null,
      openItems: detail ? call(`${BASE}?status=open&limit=200`) : null,
      item: detail && detail.itemId ? call(`${BASE}/items/${encodeURIComponent(detail.itemId)}`) : null,
      agent: view === 'agents' && agent ? call(`${BASE}/projects/${agent.projectId}`) : null,
      grants: view === 'agents' ? call(`${BASE}/grants`) : null
    };
    const got = {};
    for (const [name, read] of Object.entries(reads)) got[name] = await read;
    if (mine !== loads || !state.open) return;

    const failed = Object.values(got).find((r) => r && !r.ok);
    state.loadError = failed ? failed.error : null;
    if (got.me.ok) state.signedIn = got.me.data.authenticated === true;
    if (got.access.ok) Object.assign(state, { rows: got.access.data.rows, always: got.access.data.always });
    if (got.list.ok) state.summary = got.list.data.summary;
    if (view !== 'mail' && got.list.ok) state.items = got.list.data;
    if (got.messages && got.messages.ok) state.messages = got.messages.data;
    if (got.openItems && got.openItems.ok) state.openItems = got.openItems.data.items;
    if (got.grants && got.grants.ok) state.grants = got.grants.data.grants;
    if (got.agent && got.agent.ok && state.agent === agent) agent.queue = got.agent.data;
    if (got.item && got.item.ok && state.detail === detail) takeDetail(detail, got.item.data);
    draw();
  }

  /**
   * Take a newer reading of the open item. Unsaved edits stay on the version
   * they were made from, and the page says a newer one exists.
   * @param {object} detail - `state.detail`
   * @param {object} data - From the API
   * @returns {void}
   */
  function takeDetail(detail, data) {
    const moved = detail.data && !data.item.redacted && data.item.revision !== detail.data.item.revision;
    if (moved && Object.keys(detail.draft).length) detail.newer = data;
    else detail.data = data;
  }

  /**
   * Make a change, say how it went, and read everything again.
   * @param {string} url
   * @param {string} method
   * @param {object|undefined} body
   * @param {string} done - What to say when it worked
   * @returns {Promise<object|null>} The answer's data, or null when it was refused
   */
  async function change(url, method, body, done) {
    if (state.busy) return null;
    state.busy = true;
    state.notice = null;
    draw();
    const res = await call(url, method, body);
    state.busy = false;
    state.notice = res.ok ? { tone: 'ok', text: done } : { tone: 'alert', text: res.error, code: res.code };
    return res.ok ? res.data : null;
  }

  // ── Work items ──

  /**
   * Open a work item beside the list.
   * @param {string} itemId
   * @returns {Promise<void>}
   */
  async function openItem(itemId) {
    state.view = 'work';
    state.detail = { itemId, data: null, draft: {}, newer: null, mergeFrom: '' };
    state.notice = null;
    draw();
    ui.detail.focus();
    await load();
  }

  /**
   * Close the pane beside the list and go back to what opened it.
   * @returns {void}
   */
  function closeDetail() {
    const key = state.detail && state.detail.itemId;
    state.detail = null;
    draw();
    const back = key && find(ui.list, key);
    (back || ui.list).focus();
  }

  /**
   * The changes in the open item's form, as the server takes them.
   * @param {object} item - The version the form was made from
   * @param {object} draft - Edited fields
   * @returns {object}
   */
  function changesOf(item, draft) {
    const out = {};
    if ('summary' in draft && draft.summary !== item.summary) out.summary = draft.summary;
    if ('status' in draft && draft.status !== item.status) out.status = draft.status;
    if ('priority' in draft && draft.priority !== item.priority) out.priority = draft.priority;
    if ('nextAction' in draft && draft.nextAction !== (item.nextAction || '')) out.nextAction = draft.nextAction || null;
    if ('blockedReason' in draft && (draft.status || item.status) === 'blocked' && draft.blockedReason !== (item.blockedReason || '')) {
      out.blockedReason = draft.blockedReason;
    }
    if ('owner' in draft && draft.owner !== String(item.owner ? item.owner.projectId : '')) out.ownerProjectId = draft.owner ? Number(draft.owner) : null;
    if ('dueAt' in draft && draft.dueAt !== toLocalInput(item.dueAt)) out.dueAt = draft.dueAt ? new Date(draft.dueAt).toISOString() : null;
    return out;
  }

  /**
   * Save the open item's form.
   * @returns {Promise<void>}
   */
  async function saveItem() {
    const { detail } = state;
    const { item } = detail.data;
    const changes = changesOf(item, detail.draft);
    if (!Object.keys(changes).length) {
      state.notice = { tone: 'alert', text: 'Nothing has changed yet. A note is saved together with a change.' };
      draw();
      return;
    }
    if (detail.draft.note) changes.note = detail.draft.note;
    const data = await change(`${BASE}/items/${encodeURIComponent(item.itemId)}`, 'POST', { revision: item.revision, ...changes }, 'Saved.');
    if (data) Object.assign(detail, { data, draft: {}, newer: null });
    await load();
  }

  /**
   * Merge the chosen item into the open one.
   * @returns {Promise<void>}
   */
  async function mergeItem() {
    const { detail } = state;
    const from = state.openItems.find((i) => i.itemId === detail.mergeFrom);
    if (!from) return;
    const { item } = detail.data;
    const data = await change(`${BASE}/items/${encodeURIComponent(item.itemId)}/merge`, 'POST',
      { revision: item.revision, fromItemId: from.itemId, fromRevision: from.revision }, 'Merged. The other item is now superseded.');
    if (data) Object.assign(detail, { data, draft: {}, newer: null, mergeFrom: '' });
    await load();
  }

  /**
   * The fields shared by the form that raises an item and the one that edits it.
   * @param {object} draft - Where edits are kept
   * @param {object} base - Saved values
   * @param {boolean} locked - Whether the reader may only look
   * @returns {object} Controls by name
   */
  function itemFields(draft, base, locked) {
    const text = (name, tag, max) => {
      const el = h(tag, {
        'data-key': `field-${name}`, maxlength: max, disabled: locked, value: name in draft ? draft[name] : base[name] || '',
        on: { input: () => { draft[name] = el.value; } }
      });
      return el;
    };
    const pick = (name, options) => select(`field-${name}`, options, name in draft ? draft[name] : base[name],
      (v) => { draft[name] = v; if (name === 'status') draw(); }, { disabled: locked });
    const due = h('input', {
      type: 'datetime-local', 'data-key': 'field-dueAt', disabled: locked, value: 'dueAt' in draft ? draft.dueAt : toLocalInput(base.dueAt),
      on: { input: () => { draft.dueAt = due.value; } }
    });
    return {
      summary: field('Summary', text('summary', 'textarea', 500)),
      owner: field('Owner', pick('owner', projectOptions([['', 'Nobody']]))),
      status: field('Status', pick('status', Object.entries(STATUS))),
      priority: field('Priority', pick('priority', Object.entries(PRIORITY))),
      nextAction: field('Next step', text('nextAction', 'textarea', 1000)),
      dueAt: field('Due', due),
      blockedReason: field('Waiting for', text('blockedReason', 'textarea', 500)),
      note: field('Note for the history (optional)', text('note', 'textarea', 500))
    };
  }

  /**
   * One work item in a list.
   * @param {object} i - From the API
   * @returns {HTMLElement}
   */
  function itemRow(i) {
    const chosen = state.detail && state.detail.itemId === i.itemId;
    const facts = [`${age(i.ageSeconds)} old`];
    if (!i.redacted) {
      facts.unshift(`Owner: ${who(i.owner)}`);
      facts.push(`${i.sourceCount} message${i.sourceCount === 1 ? '' : 's'}`);
      if (i.dueAt) facts.push(`Due ${when(i.dueAt)}`);
    }
    return h('li', {}, h('button', {
      type: 'button', class: `mq-row${chosen ? ' is-chosen' : ''}`, 'data-key': i.itemId, 'aria-pressed': String(Boolean(chosen)),
      on: { click: () => openItem(i.itemId) }
    },
    h('span', { class: 'mq-chips' }, chip(STATUS[i.status] || i.status, i.status === 'blocked' ? 'warn' : ''),
      ['high', 'urgent'].includes(i.priority) && chip(PRIORITY[i.priority], i.priority === 'urgent' ? 'alert' : 'warn'),
      i.overdue && chip('Overdue', 'alert'), i.redacted && chip('Details withheld')),
    h('span', { class: 'mq-title', text: i.summary }),
    i.blockedReason && h('span', { class: 'mq-line', text: `Waiting for: ${i.blockedReason}` }),
    i.nextAction && h('span', { class: 'mq-line', text: `Next: ${i.nextAction}` }),
    h('span', { class: 'mq-facts', text: facts.join(' · ') })));
  }

  /**
   * One line of an item's history.
   * @param {object} e - From the API
   * @returns {HTMLElement}
   */
  function eventRow(e) {
    const value = (v) => {
      if (v === null || v === undefined) return 'none';
      if (typeof v === 'object') return who(v);
      if (e.kind === 'due') return when(v);
      return STATUS[v] || PRIORITY[v] || v;
    };
    // A merge names the other item by id, which tells a reader nothing.
    const moved = !e.kind.startsWith('merged_') && (e.from !== null || e.to !== null) ? `: ${e.from === null ? value(e.to) : `${value(e.from)} → ${value(e.to)}`}` : '';
    return h('li', {},
      h('span', { class: 'mq-line', text: `${EVENTS[e.kind] || e.kind.replace(/_/g, ' ')}${moved}` }),
      e.note && h('span', { class: 'mq-line', text: `“${e.note}”` }),
      h('span', { class: 'mq-facts', text: `${who(e.by)} · ${when(e.at)}` }));
  }

  /**
   * The open work item: its form, the messages behind it and its history.
   * @returns {HTMLElement[]}
   */
  function itemPane() {
    const { detail } = state;
    const back = button('Back to the list', closeDetail);
    if (!detail.data) return [back, h('p', { text: state.loadError || 'Loading…' })];
    const { item, sources, hiddenSources, events } = detail.data;
    if (item.redacted) {
      return [back, h('h3', { text: item.summary }),
        h('p', { text: 'This work is in another fleet. You can see that it exists and how it stands, because one of your messages is behind it. The rest is withheld.' }),
        h('h4', { text: 'Your messages behind it' }), h('ul', { class: 'mq-list' }, sources.map((m) => messageRow(m)))];
    }
    const locked = item.access.level !== 'manage' || Boolean(item.mergedInto);
    const base = { ...item, owner: item.owner ? String(item.owner.projectId) : '' };
    const f = itemFields(detail.draft, base, locked);
    const others = state.openItems.filter((i) => i.itemId !== item.itemId && !i.redacted && i.access.level === 'manage');
    return [
      back, h('h3', { text: item.summary }),
      h('p', { class: 'mq-facts', text: `Raised by ${who(item.createdBy)} · ${when(item.createdAt)}${item.closedAt ? ` · Closed ${when(item.closedAt)}` : ''}` }),
      item.mergedInto && h('p', {}, h('span', { text: 'This item was merged into another one. ' }), button('Open that one', () => openItem(item.mergedInto))),
      !item.mergedInto && locked && h('p', { text: `You can read this item but not change it. ${why(item.access.reason)}.` }),
      detail.newer && h('div', { class: 'mq-notice is-alert', role: 'alert' },
        h('span', { text: 'Someone changed this item while you were editing. Your edits are still here but cannot be saved over theirs.' }),
        button('Drop my edits and load theirs', () => { Object.assign(detail, { data: detail.newer, newer: null, draft: {} }); state.notice = null; draw(); })),
      h('div', { class: 'mq-form' }, f.status, (detail.draft.status || item.status) === 'blocked' && f.blockedReason, f.owner, f.priority, f.dueAt, f.summary, f.nextAction, !locked && f.note,
        !locked && button('Save', saveItem, { primary: true, disabled: state.busy })),
      h('h4', { text: 'Messages behind it' }),
      h('p', { class: 'mq-facts', text: 'Read and acknowledged say what happened to the message. Only the status above says whether the work is done.' }),
      h('ul', { class: 'mq-list' }, sources.map((m) => messageRow(m, {
        action: !locked && sources.length > 1 && button('Take off this item', () => takeOff(m), { disabled: state.busy, 'data-key': `off-${m.messageId}` })
      }))),
      hiddenSources > 0 && h('p', { text: `And ${hiddenSources} more that you may not see.` }),
      !locked && others.length > 0 && h('div', { class: 'mq-form' }, h('h4', { text: 'Merge another item into this one' }),
        field('The other item', select('merge-from', [['', 'Choose…'], ...others.map((i) => [i.itemId, i.summary])], detail.mergeFrom, (v) => { detail.mergeFrom = v; draw(); })),
        button('Merge', mergeItem, { disabled: state.busy || !detail.mergeFrom })),
      h('h4', { text: 'History' }), h('ol', { class: 'mq-list mq-history' }, events.map(eventRow))
    ];
  }

  // ── Messages ──

  /**
   * One message in a list.
   * @param {object} m - From the API
   * @param {{pickable?: boolean, action?: HTMLElement}} [opts] - Whether it can be ticked; a button for it
   * @returns {HTMLElement}
   */
  function messageRow(m, { pickable = false, action } = {}) {
    const may = pickable && m.access.level === 'manage';
    const tick = may && h('input', {
      type: 'checkbox', checked: state.picked.has(m.messageId), 'data-key': `pick-${m.messageId}`,
      'aria-label': `Choose the message from ${who(m.sender)} to ${who(m.recipient)}, ${age(m.ageSeconds)} ago`,
      on: { change: () => { if (tick.checked) state.picked.set(m.messageId, m); else state.picked.delete(m.messageId); draw(); } }
    });
    return h('li', { class: 'mq-message' }, may && h('label', { class: 'mq-tick' }, tick),
      h('div', {},
        h('span', { class: 'mq-title', text: `${who(m.sender)} → ${who(m.recipient)}` }),
        h('span', { class: 'mq-line', text: `Delivery: ${delivery(m)}` }), h('span', { class: 'mq-line', text: `Work: ${TRIAGE[m.disposition] || m.disposition}` }),
        h('span', { class: 'mq-chips' }, m.priority === 'blocking' && chip('Blocking', 'alert'), m.replyRequired && !m.delivery.endedAt && chip('Needs a reply', 'warn'),
          m.duplicate.of && chip('Repeats an earlier message')),
        h('span', { class: 'mq-facts', text: `Sent ${age(m.ageSeconds)} ago · ${when(m.sentAt)}${m.reason ? ` · ${m.reason}` : ''}` }), action));
  }

  /**
   * Open the work item a message is behind.
   * @param {object} m - Message from the API
   * @returns {Promise<void>}
   */
  async function openWorkOf(m) {
    const res = await call(`${BASE}?source=${encodeURIComponent(m.messageId)}&limit=1`);
    if (res.ok && res.data.items.length) {
      await openItem(res.data.items[0].itemId);
      return;
    }
    state.notice = { tone: 'alert', text: res.error || 'Its work item is one you may not see.' };
    draw();
  }

  /**
   * Take a message off the open item. It is untriaged again unless another
   * item answers it.
   * @param {object} m - Message from the API
   * @returns {Promise<void>}
   */
  async function takeOff(m) {
    const { detail } = state;
    const { item } = detail.data;
    const data = await change(`${BASE}/items/${encodeURIComponent(item.itemId)}/sources`, 'POST',
      { revision: item.revision, removeMessageIds: [m.messageId] }, 'Message taken off this item.');
    if (data) takeDetail(detail, data);
    await load();
  }

  /**
   * Start raising a work item from the ticked messages.
   * @returns {void}
   */
  function startRaise() {
    const recipients = new Set([...state.picked.values()].map((m) => (m.recipient && m.recipient.projectId) || ''));
    const [only] = recipients;
    state.detail = { raise: true, draft: { owner: recipients.size === 1 ? String(only) : '' }, target: '', split: false };
    state.notice = null;
    draw();
    ui.detail.focus();
    load();
  }

  /**
   * Send the form that raises an item, or adds the messages to an open one.
   * @returns {Promise<void>}
   */
  async function raiseItem() {
    const { detail } = state;
    const messageIds = [...state.picked.keys()];
    const { draft } = detail;
    let data;
    if (detail.target) {
      const item = state.openItems.find((i) => i.itemId === detail.target);
      if (!item) return;
      data = await change(`${BASE}/items/${encodeURIComponent(item.itemId)}/sources`, 'POST',
        { revision: item.revision, messageIds, ...(detail.split ? { split: true } : {}) }, 'Added to that work item.');
    } else {
      data = await change(`${BASE}/items`, 'POST', {
        messageIds, summary: draft.summary || '', priority: draft.priority || 'normal',
        ...(draft.owner ? { ownerProjectId: Number(draft.owner) } : {}), ...(draft.nextAction ? { nextAction: draft.nextAction } : {}),
        ...(draft.dueAt ? { dueAt: new Date(draft.dueAt).toISOString() } : {}), ...(detail.split ? { split: true } : {})
      }, 'Work item raised.');
    }
    if (data) {
      state.picked.clear();
      state.view = 'work';
      state.detail = { itemId: data.item.itemId, data, draft: {}, newer: null, mergeFrom: '' };
    }
    await load();
  }

  /**
   * Record that the ticked messages need no work, or take that back.
   * @param {string} disposition - `no_action` or `untriaged`
   * @returns {Promise<void>}
   */
  async function dispose(disposition) {
    const data = await change(`${BASE}/messages/disposition`, 'POST', { messageIds: [...state.picked.keys()], disposition },
      disposition === 'no_action' ? 'Marked as needing no action. The messages are still in the inbox.' : 'Put back to not triaged.');
    if (data) state.picked.clear();
    await load();
  }

  /**
   * The form that turns the ticked messages into work.
   * @returns {HTMLElement[]}
   */
  function raisePane() {
    const { detail } = state;
    const picked = [...state.picked.values()];
    const f = itemFields(detail.draft, { priority: 'normal', owner: '' }, false);
    const targets = state.openItems.filter((i) => !i.redacted && i.access.level === 'manage');
    const split = h('input', { type: 'checkbox', checked: detail.split, 'data-key': 'split', on: { change: () => { detail.split = split.checked; } } });
    return [
      button('Back to the list', closeDetail), h('h3', { text: `Work from ${picked.length} message${picked.length === 1 ? '' : 's'}` }),
      h('ul', { class: 'mq-list' }, picked.map((m) => messageRow(m))),
      h('div', { class: 'mq-form' },
        field('Put it on', select('raise-target', [['', 'A new work item'], ...targets.map((i) => [i.itemId, i.summary])], detail.target, (v) => { detail.target = v; draw(); })),
        !detail.target && [f.summary, f.owner, f.priority, f.nextAction, f.dueAt],
        picked.some((m) => m.disposition === 'linked') && h('label', { class: 'mq-check' }, split, h('span', { text: 'A message here already has a work item, and asks for more than one thing' })),
        button(detail.target ? 'Add to that item' : 'Raise work item', raiseItem, { primary: true, disabled: state.busy || !picked.length }))
    ];
  }

  // ── Agents and access ──

  /**
   * Open one agent's queue and access.
   * @param {object} project - `{projectId, name}`
   * @returns {Promise<void>}
   */
  async function openAgent(project) {
    state.view = 'agents';
    state.detail = null;
    state.agent = { ...project, queue: null, target: '', level: 'read' };
    state.notice = null;
    draw();
    ui.detail.focus();
    await load();
  }

  /**
   * Go back to the list of agents.
   * @returns {void}
   */
  function closeAgent() {
    const key = `agent-${state.agent.projectId}`;
    state.agent = null;
    draw();
    (find(ui.list, key) || ui.list).focus();
  }

  /**
   * Leave the agents tab for the messages one agent has not triaged.
   * @param {number} projectId
   * @returns {void}
   */
  function triageFor(projectId) {
    state.filters.mail = { ...FILTERS.mail, recipient: String(projectId) };
    show('mail');
  }

  /**
   * One line of access: a queue or an agent, what is allowed, and why.
   * @param {string} name
   * @param {string} level - `manage` or `read`
   * @param {string} reason
   * @returns {HTMLElement}
   */
  function accessRow(name, level, reason) {
    return h('li', { class: 'mq-access' }, h('span', { class: 'mq-title', text: name }),
      chip(level === 'manage' ? 'See and change' : 'See only'), h('span', { class: 'mq-facts', text: reason }));
  }

  /**
   * One agent: its queue, what it may see, who may see it, and its grants.
   * @returns {HTMLElement[]}
   */
  function agentPane() {
    const { agent } = state;
    const row = state.rows.find((r) => r.project.projectId === agent.projectId);
    const q = agent.queue;
    const others = state.rows.flatMap((r) => (r.project.projectId === agent.projectId ? []
      : r.can.filter((c) => c.queue.projectId === agent.projectId).map((c) => accessRow(who(r.project), c.level, why(c.reason)))));
    const grants = state.grants.filter((g) => g.grantee.projectId === agent.projectId);
    const locked = !state.signedIn || state.busy;
    const grant = async () => {
      const data = await change(`${BASE}/grants`, 'POST', { granteeProjectId: agent.projectId, targetProjectId: Number(agent.target), level: agent.level }, 'Access granted.');
      if (data) agent.target = '';
      await load();
    };
    const revoke = async (g) => {
      await change(`${BASE}/grants/${encodeURIComponent(g.grantId)}`, 'DELETE', undefined, 'Access taken back.');
      await load();
    };
    return [
      button('Back to the agents', closeAgent), h('h3', { text: who(agent) }),
      q ? [
        h('h4', { text: `Open work it owns (${q.summary.items.open})` }),
        q.items.length ? h('ul', { class: 'mq-list' }, q.items.map(itemRow)) : h('p', { text: 'None.' }),
        h('h4', { text: `Messages to it that nobody has triaged (${q.summary.messages.untriaged})` }),
        q.untriaged.length ? [h('ul', { class: 'mq-list' }, q.untriaged.slice(0, 5).map((m) => messageRow(m))),
          button('Triage them', () => triageFor(agent.projectId))] : h('p', { text: 'None.' })
      ] : h('p', { text: 'Loading…' }),
      h('h4', { text: 'Queues it can see or change' }),
      h('ul', { class: 'mq-list' }, (row ? row.can : []).map((c) => accessRow(who(c.queue), c.level, why(c.reason)))),
      h('h4', { text: 'Who else can see or change its queue' }),
      h('ul', { class: 'mq-list' }, others, state.always.map((a) => accessRow(who({ kind: a.who }), a.level, a.note ? `Always, but ${a.note}` : 'Always'))),
      h('h4', { text: 'Extra access you gave it' }),
      grants.length ? h('ul', { class: 'mq-list' }, grants.map((g) => h('li', {},
        h('span', { class: 'mq-title', text: who(g.target) }), h('span', { class: 'mq-facts', text: `${g.level === 'manage' ? 'See and change' : 'See only'} · since ${when(g.grantedAt)}` }),
        button('Take back', () => revoke(g), { disabled: locked, 'data-key': `revoke-${g.grantId}`, 'aria-label': `Take back access to ${who(g.target)}` })))) : h('p', { text: 'None.' }),
      !state.signedIn && h('p', { text: 'To change who may see a queue, turn on TangleClaw\'s login and sign in.' }),
      h('div', { class: 'mq-form' },
        field('Let it into the queue of', select('grant-target', projectOptions([['', 'Choose…']]).filter(([id]) => id !== String(agent.projectId)), agent.target,
          (v) => { agent.target = v; draw(); }, { disabled: locked })),
        field('It may', select('grant-level', [['read', 'See only'], ['manage', 'See and change']], agent.level, (v) => { agent.level = v; }, { disabled: locked })),
        button('Give access', grant, { disabled: locked || !agent.target }))
    ];
  }

  // ── The page ──

  /**
   * The counts across the top.
   * @returns {HTMLElement[]}
   */
  function summaryTiles() {
    const s = state.summary;
    if (!s) return [];
    const tile = (n, label, note) => h('div', { class: 'mq-tile' }, h('strong', { text: String(n) }), h('span', { text: label }), note && h('span', { class: 'mq-facts', text: note }));
    const blocked = s.items.blockedOwners.map((o) => `${who(o)} (${o.count})`).join(', ');
    return [
      tile(s.items.open, 'open work items', s.items.open ? `Oldest ${age(s.items.oldestOpenAgeSeconds)}` : ''),
      tile(s.items.byStatus.blocked, 'blocked', blocked), tile(s.items.overdue, 'overdue'), tile(s.items.unassigned, 'without an owner'),
      tile(s.messages.untriaged, 'messages not triaged', s.messages.untriaged ? `${s.messages.untriagedOpen} still open, oldest ${age(s.messages.oldestUntriagedAgeSeconds)}` : ''),
      tile(s.messages.unread, 'messages not read')
    ];
  }

  /**
   * The filters of the current list.
   * @returns {HTMLElement[]}
   */
  function filterBar() {
    const { view } = state;
    if (view === 'agents') {
      const search = h('input', { type: 'search', 'data-key': 'agent-search', value: state.agentSearch, on: { input: () => { state.agentSearch = search.value; drawList(); } } });
      return [field('Find an agent', search)];
    }
    const f = state.filters[view];
    const set = (name, value) => { f[name] = value; state.offset[view] = 0; load(); };
    const pick = (name, label, options) => field(label, select(`filter-${name}`, options, f[name], (v) => set(name, v)));
    const tick = (name, label) => {
      const box = h('input', { type: 'checkbox', checked: f[name] === 'true', 'data-key': `filter-${name}`, on: { change: () => set(name, box.checked ? 'true' : '') } });
      return h('label', { class: 'mq-check' }, box, h('span', { text: label }));
    };
    if (view === 'work') {
      return [pick('status', 'Status', [['open', 'Open'], ['', 'All'], ...Object.entries(STATUS)]), pick('owner', 'Owner', projectOptions([['', 'Anyone'], ['none', 'Nobody']])),
        pick('source', 'Asked by', projectOptions([['', 'Anyone']])), pick('priority', 'Priority', [['', 'Any'], ...Object.entries(PRIORITY)]), pick('minAgeSeconds', 'Age', AGES), tick('overdue', 'Overdue only')];
    }
    return [pick('disposition', 'Triage', [['', 'All'], ...Object.entries(TRIAGE)]), pick('recipient', 'To', projectOptions([['', 'Anyone']])),
      pick('sender', 'From', projectOptions([['', 'Anyone']])), pick('minAgeSeconds', 'Age', AGES), tick('open', 'Conversation still open'), tick('unread', 'Not read'), tick('duplicates', 'Repeats only')];
  }

  /**
   * Which rows of how many are shown, and the way to the others.
   * @param {{total: number, offset: number}} page - The list as answered
   * @param {number} shown - Rows on this page
   * @returns {HTMLElement}
   */
  function pager(page, shown) {
    const go = (by) => () => { state.offset[state.view] = Math.max(0, page.offset + by); load(); };
    return h('div', { class: 'mq-pager' }, h('span', { text: shown ? `${page.offset + 1} to ${page.offset + shown} of ${page.total}` : `0 of ${page.total}` }),
      page.offset > 0 && button('Earlier rows', go(-PAGE)), page.offset + shown < page.total && button('More rows', go(PAGE)));
  }

  /**
   * Draw the list of the current tab.
   * @returns {void}
   */
  function drawList() {
    const { view } = state;
    if (view === 'agents') {
      const want = state.agentSearch.trim().toLowerCase();
      const rows = state.rows.filter((r) => who(r.project).toLowerCase().includes(want)).sort((a, b) => who(a.project).localeCompare(who(b.project)));
      const count = (r, level) => r.can.filter((c) => c.level === level).length;
      fill(ui.list, rows.length ? h('ul', { class: 'mq-list' }, rows.map((r) => {
        const chosen = Boolean(state.agent && state.agent.projectId === r.project.projectId);
        return h('li', {}, h('button', {
          type: 'button', class: `mq-row${chosen ? ' is-chosen' : ''}`, 'aria-pressed': String(chosen), 'data-key': `agent-${r.project.projectId}`, on: { click: () => openAgent(r.project) }
        }, h('span', { class: 'mq-title', text: who(r.project) }), h('span', { class: 'mq-facts', text: `Queues it can change: ${count(r, 'manage')} · only see: ${count(r, 'read')}` })));
      })) : h('p', { text: 'No agent matches.' }));
      return;
    }
    const page = view === 'work' ? state.items : state.messages;
    if (!page) {
      fill(ui.list, h('p', { text: state.loadError ? '' : 'Loading…' }));
      return;
    }
    if (view === 'work') {
      fill(ui.list, page.items.length ? h('ul', { class: 'mq-list' }, page.items.map(itemRow)) : h('p', { text: 'No work items match these filters.' }), pager(page, page.items.length));
      return;
    }
    const n = state.picked.size;
    const away = [...state.picked.keys()].filter((id) => !page.messages.some((m) => m.messageId === id)).length;
    fill(ui.list, h('p', { class: 'mq-facts', text: 'What a message says is not kept here. Read it in the agent\'s session.' }),
      h('div', { class: 'mq-actions' }, h('span', { text: n ? `${n} chosen${away ? `, ${away} of them not in this list` : ''}` : 'Tick messages to act on them' }),
        button('Make work item', startRaise, { primary: true, disabled: !n || state.busy }),
        button('No action needed', () => dispose('no_action'), { disabled: !n || state.busy }),
        [...state.picked.values()].some((m) => m.disposition === 'no_action') && button('Back to not triaged', () => dispose('untriaged'), { disabled: state.busy }),
        n > 0 && button('Clear choice', () => { state.picked.clear(); draw(); })),
      page.messages.length ? h('ul', { class: 'mq-list' }, page.messages.map((m) => messageRow(m, { pickable: true, action: m.disposition === 'linked' && button('Open its work item', () => openWorkOf(m), { 'data-key': `work-${m.messageId}` }) }))) : h('p', { text: 'No messages match these filters.' }), pager(page, page.messages.length));
  }

  /**
   * Draw everything from the state.
   * @returns {void}
   */
  function draw() {
    if (!ui.root) return;
    const { view, detail, agent, notice, loadError } = state;
    const beside = view === 'agents' ? agent : detail;
    fill(ui.tabs, Object.entries(VIEWS).map(([id, label]) => button(label, () => show(id), { class: 'mq-tab', 'aria-pressed': String(id === view), 'data-key': `tab-${id}` })));
    fill(ui.summary, summaryTiles());
    const text = notice ? notice.text : loadError;
    ui.notice.className = `mq-notice${notice && notice.tone === 'ok' ? '' : ' is-alert'}`;
    if (ui.notice.textContent !== (text || '')) ui.notice.textContent = text || '';
    ui.notice.hidden = !text;
    const used = view === 'agents' ? 0 : Object.entries(state.filters[view]).filter(([k, v]) => v !== FILTERS[view][k]).length;
    fill(ui.filterToggle, view !== 'agents' && button(used ? `Filters (${used} changed)` : 'Filters', () => { state.showFilters = !state.showFilters; draw(); },
      { 'aria-expanded': String(state.showFilters), 'data-key': 'filters' }));
    ui.filters.className = `mq-filters${state.showFilters || view === 'agents' ? ' is-shown' : ''}`;
    fill(ui.filters, filterBar());
    drawList();
    ui.body.className = `mq-body${beside ? ' has-detail' : ''}`;
    ui.detail.hidden = !beside;
    fill(ui.detail, !beside ? [] : view === 'agents' ? agentPane() : detail.raise ? raisePane() : itemPane());
  }

  /**
   * Change tab.
   * @param {string} view - One of {@link VIEWS}
   * @returns {void}
   */
  function show(view) {
    Object.assign(state, { view, detail: null, notice: null });
    draw();
    load();
  }

  /**
   * Keep Tab inside the dialog, and close on Escape.
   * @param {KeyboardEvent} e
   * @returns {void}
   */
  function onKey(e) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== 'Tab') return;
    const stops = [...ui.root.querySelectorAll('button, input, select, textarea')].filter((el) => !el.disabled && el.offsetParent !== null);
    const [first, last] = [stops[0], stops[stops.length - 1]];
    const at = global.document.activeElement;
    if (e.shiftKey ? at === first : at === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  }

  /**
   * Read again on the timer, unless someone is filling in a form: a redraw
   * would close a drop-down or drop a half-typed date.
   * @returns {void}
   */
  function refresh() {
    const at = global.document.activeElement;
    const filling = at && ['INPUT', 'SELECT', 'TEXTAREA'].includes(at.tagName) && at.type !== 'checkbox' && ui.root.contains(at);
    if (!state.busy && !filling && !global.document.hidden) load();
  }

  /**
   * Open the dialog and start reading.
   * @returns {Promise<void>}
   */
  function open() {
    if (state.open) return Promise.resolve();
    state = freshState();
    state.open = true;
    ui.root.hidden = false;
    ui.toggle.setAttribute('aria-expanded', 'true');
    draw();
    ui.close.focus();
    timer = global.setInterval(refresh, REFRESH_MS);
    return load();
  }

  /**
   * Close the dialog and give focus back to its button.
   * @returns {void}
   */
  function close() {
    if (!state.open) return;
    global.clearInterval(timer);
    state = freshState();
    ui.root.hidden = true;
    ui.toggle.setAttribute('aria-expanded', 'false');
    ui.toggle.focus();
  }

  /** The dialog's own styles. Colours are the theme's, so all three themes hold. */
  const STYLES = `
    .mq-dialog { position: fixed; inset: 0; z-index: var(--z-modal-backdrop, 400); display: flex; flex-direction: column; background: var(--bg); color: var(--text); font-size: 14px; line-height: 1.45; color-scheme: dark; }
    [data-theme="light"] .mq-dialog { color-scheme: light; }
    .mq-dialog[hidden], .mq-dialog [hidden] { display: none; }
    .mq-head { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--elevated-bg); }
    .mq-head h2 { flex: 1; margin: 0; font-size: 18px; }
    .mq-body { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 16px 32px; }
    .mq-dialog h3 { margin: 12px 0 4px; font-size: 16px; overflow-wrap: anywhere; }
    .mq-dialog h4 { margin: 20px 0 6px; font-size: 14px; }
    .mq-dialog p { margin: 6px 0; }
    .mq-tabs, .mq-actions, .mq-pager, .mq-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .mq-tabs { margin-bottom: 12px; }
    .mq-btn, .mq-tab { min-height: 44px; padding: 6px 14px; border: 1px solid var(--text-muted); border-radius: var(--radius-btn, 6px); background: var(--card-bg); color: var(--text); font: inherit; font-weight: 600; cursor: pointer; }
    .mq-btn.is-primary, .mq-tab[aria-pressed="true"] { background: var(--text); border-color: var(--text); color: var(--bg); }
    .mq-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .mq-dialog :is(button, input, select, textarea, [tabindex]):focus-visible { outline: 2px solid var(--root-accent, #4a9eff); outline-offset: 2px; }
    .mq-summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; margin-bottom: 12px; }
    .mq-tile { display: flex; flex-direction: column; padding: 8px 12px; border-radius: 8px; background: var(--card-bg); border: 1px solid var(--elevated-bg); }
    .mq-tile strong { font-size: 20px; }
    .mq-facts { color: var(--text-muted); font-size: 13px; overflow-wrap: anywhere; }
    .mq-notice { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 12px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--text-muted); background: var(--card-bg); }
    .mq-notice.is-alert { border-color: var(--danger); }
    .mq-filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; align-items: end; margin-bottom: 12px; }
    .mq-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; font-size: 13px; }
    .mq-check { display: flex; align-items: center; gap: 8px; min-height: 44px; font-size: 13px; }
    .mq-dialog :is(select, textarea, input[type="search"], input[type="datetime-local"]) { box-sizing: border-box; width: 100%; min-width: 0; min-height: 44px; padding: 8px; border: 1px solid var(--text-muted); border-radius: 6px; background: var(--card-bg); color: var(--text); font: inherit; font-size: 16px; }
    .mq-dialog input[type="checkbox"] { flex: none; width: 20px; height: 20px; margin: 0; }
    .mq-dialog textarea { min-height: 66px; resize: vertical; }
    .mq-list { display: flex; flex-direction: column; gap: 8px; margin: 8px 0; padding: 0; list-style: none; }
    .mq-list > li { min-width: 0; }
    .mq-list > li:not(:has(> .mq-row)) { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 10px 12px; border-radius: 8px; background: var(--card-bg); border: 1px solid var(--elevated-bg); }
    .mq-list > li.mq-message { flex-direction: row; }
    .mq-list > li.mq-access { flex-flow: row wrap; align-items: baseline; gap: 2px 10px; padding: 8px 12px; }
    .mq-message > div, .mq-row { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 0; }
    .mq-tick { display: flex; flex: none; justify-content: center; align-items: center; width: 44px; height: 44px; margin: -6px 0 0 -12px; }
    .mq-row { box-sizing: border-box; width: 100%; min-height: 44px; padding: 10px 12px; border: 1px solid var(--elevated-bg); border-radius: 8px; background: var(--card-bg); color: var(--text); font: inherit; text-align: left; cursor: pointer; }
    .mq-row.is-chosen { border-color: var(--text); box-shadow: inset 3px 0 0 var(--text); }
    .mq-title { font-weight: 600; overflow-wrap: anywhere; }
    .mq-line { overflow-wrap: anywhere; }
    .mq-chip { padding: 1px 8px; border: 1px solid var(--text-muted); border-radius: 10px; font-size: 12px; }
    .mq-chip.is-warn { border-color: var(--warning); color: var(--warning); }
    .mq-chip.is-alert { border-color: var(--danger); color: var(--danger); }
    .mq-form { display: flex; flex-direction: column; gap: 10px; max-width: 560px; margin-top: 10px; }
    .mq-form .mq-btn { align-self: flex-start; }
    .mq-panes { display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; }
    @media (min-width: 900px) { .has-detail > .mq-panes { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); } }
    @media (min-width: 600px) { .mq-filter-toggle { display: none; } }
    @media (max-width: 599px) { .mq-filters:not(.is-shown) { display: none; } .mq-filter-toggle { margin-bottom: 12px; } .mq-tile { padding: 4px 10px; } .mq-tile strong { font-size: 17px; } }
    @media (max-width: 899px) { .has-detail > .mq-summary, .has-detail > .mq-panes > .mq-pane-list { display: none; } }
  `;

  /**
   * Build the header button and the dialog, once.
   * @returns {boolean} False where the page has no place for them
   */
  function mount() {
    const doc = global.document;
    const anchor = doc.getElementById(ANCHOR_ID);
    if (!anchor || doc.getElementById(DIALOG_ID)) return false;
    if (!doc.getElementById(STYLE_ID)) doc.head.appendChild(h('style', { id: STYLE_ID, text: STYLES }));
    ui.toggle = h('button', {
      type: 'button', id: TOGGLE_ID, class: 'dash-action', text: 'Action Queue', title: 'What agents were asked to do, and where it stands',
      'aria-expanded': 'false', 'aria-haspopup': 'dialog', 'aria-controls': DIALOG_ID, on: { click: () => open() }
    });
    anchor.insertAdjacentElement('afterend', ui.toggle);
    ui.close = h('button', { type: 'button', class: 'mq-btn', text: 'Close', on: { click: close } });
    ui.tabs = h('div', { class: 'mq-tabs' });
    ui.notice = h('div', { class: 'mq-notice', role: 'status', hidden: true });
    ui.summary = h('div', { class: 'mq-summary' });
    ui.filterToggle = h('div', { class: 'mq-filter-toggle' });
    ui.filters = h('div', { class: 'mq-filters' });
    ui.list = h('section', { tabindex: '-1', 'aria-label': 'List' });
    ui.detail = h('section', { class: 'mq-pane-detail', tabindex: '-1', 'aria-label': 'Details', hidden: true });
    ui.body = h('div', { class: 'mq-body' }, ui.tabs, ui.notice, ui.summary,
      h('div', { class: 'mq-panes' }, h('div', { class: 'mq-pane-list' }, ui.filterToggle, ui.filters, ui.list), ui.detail));
    ui.root = h('div', { id: DIALOG_ID, class: 'mq-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'medusaQueueTitle', hidden: true, on: { keydown: onKey } },
      h('div', { class: 'mq-head' }, h('h2', { id: 'medusaQueueTitle', text: 'Action Queue' }), ui.close), ui.body);
    doc.body.appendChild(ui.root);
    return true;
  }

  global.tcMedusaQueue = Object.freeze({ mount, open, close, load });
  if (global.document.readyState === 'loading') global.document.addEventListener('DOMContentLoaded', mount);
  else mount();
})(window);
