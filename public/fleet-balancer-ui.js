'use strict';

/**
 * Quota & Model Load Balancing (#3482): the part of the Fleet Settings panel
 * that edits a fleet's balancing policy, against the operator routes of
 * `docs/fleet-quota-rebalance.md` (#3481).
 *
 * The policy is edited as a draft and sent whole, under the revision it was
 * read at. A setting this page does not show is kept as it was. Pins and
 * "Apply" act at once: they are not part of the draft.
 *
 * What is drawn grows with the number of role groups, not of seats: seats are
 * listed only for the scope that is open, a page at a time.
 *
 * `public/ui.js` owns the panel and passes the calls in; see {@link open}.
 *
 * @module public/fleet-balancer-ui
 */
(function (global) {
  const PAGE_SIZE = 25;
  const MOVES_SHOWN = 8;
  const MODES = [
    ['off', 'Off', 'Seats stay on the engine they run.'],
    ['advisory', 'Advisory', 'TangleClaw plans the moves and you apply them.'],
    ['auto-boundary', 'Automatic', 'TangleClaw queues the moves itself. Each seat moves once it is at rest.']
  ];
  const PRIORITIES = [['P1', 'P1: protected, moves last'], ['P2', 'P2: normal'], ['P3', 'P3: elastic, moves first']];
  const RULES = [
    ['burst', '5-hour limit'],
    ['weekly', 'Weekly, monthly and budget limits']
  ];
  const BANDS = [
    ['softShedPct', 'Start moving seats at', 'or less left'],
    ['hardShedPct', 'Move more seats at', 'or less left'],
    ['restoreMinPct', 'Move seats back at', 'or more left']
  ];
  const LAYER_KEYS = ['primary', 'fallbackChain', 'priority', 'shedSteps', 'burst', 'weekly', 'cooldownMinutes', 'maxTelemetryAgeMinutes'];
  const BY_FIELD = ['burst', 'weekly', 'shedSteps'];

  /** What `lib/fleet-quota-balancer.js` uses where no layer says otherwise; a test keeps the two equal. */
  const DEFAULTS = {
    primary: null,
    fallbackChain: [],
    priority: 'P2',
    shedSteps: { soft: 50, hard: 100 },
    burst: { softShedPct: 25, hardShedPct: 10, restoreMinPct: 50, restoreOnReset: true, softPriorities: ['P3'], hardPriorities: ['P3', 'P2'] },
    weekly: { softShedPct: 20, hardShedPct: 8, restoreMinPct: 40, restoreOnReset: true, softPriorities: ['P3', 'P2'], hardPriorities: ['P3', 'P2', 'P1'] },
    cooldownMinutes: 30,
    maxTelemetryAgeMinutes: 15
  };
  const SOURCE_NAMES = { default: 'the built-in default', global: 'the global policy', fleet: 'the whole fleet', roleGroup: 'the role group' };
  const REASONS = {
    'pinned': 'pinned',
    'no-primary': 'no primary engine set',
    'on-primary': 'on the primary engine, with enough quota',
    'moved-by-hand': 'moved by hand, so left alone',
    'cooldown': 'moved recently, waiting out the cooldown',
    'no-telemetry': 'no quota reading for the engine',
    'stale-telemetry': 'the quota reading is too old',
    'awaiting-headroom': 'waiting for quota to come back',
    'protected-by-priority': 'low on quota, but protected by its priority',
    'no-fallback-with-room': 'no fallback has room',
    'group-share-reached': 'enough of its role group has moved',
    'higher-priority-first': 'a higher priority goes back first',
    'burst-soft': '5-hour limit is low',
    'burst-hard': '5-hour limit is nearly used up',
    'weekly-soft': 'long limit is low',
    'weekly-hard': 'long limit is nearly used up',
    'fallback-low': 'the fallback is low on quota',
    'headroom-restored': 'quota is back',
    'reset-confirmed': 'the limit has reset'
  };

  /** The open section, or null. Every asynchronous answer checks it is still the one it was asked for. */
  let st = null;

  // ── The policy ──

  /**
   * @param {*} v
   * @returns {string} Safe to put in markup and in a quoted attribute.
   */
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /**
   * @param {*} v - JSON data.
   * @returns {*} The caller's own copy.
   */
  function clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }

  /**
   * JSON with sorted keys, so that a setting removed and put back compares equal.
   * @param {*} v
   * @returns {string}
   */
  function stable(v) {
    return JSON.stringify(v, (_key, x) => (x && typeof x === 'object' && !Array.isArray(x)
      ? Object.keys(x).sort().reduce((out, k) => { out[k] = x[k]; return out; }, {}) : x));
  }

  /**
   * @param {object} policy
   * @param {string} seatId
   * @returns {object|null} The seat's role group.
   */
  function groupOf(policy, seatId) {
    return (policy.roleGroups || []).find((g) => g.seats.includes(seatId)) || null;
  }

  /**
   * The layers that decide a scope, farthest first.
   * @param {object} policy
   * @param {{kind: string, id?: string}} scope
   * @returns {Array<[string, object|undefined]>}
   */
  function layersOf(policy, scope) {
    const layers = [['global', policy.global], ['fleet', policy.fleet]];
    const group = scope.kind === 'group' ? (policy.roleGroups || []).find((g) => g.id === scope.id)
      : scope.kind === 'seat' ? groupOf(policy, scope.id) : null;
    if (group) layers.push(['roleGroup', group.policy]);
    if (scope.kind === 'seat') layers.push(['seat', (policy.seats || {})[scope.id]]);
    return layers;
  }

  /**
   * The settings in force for a scope, and the layer each one comes from. The
   * same rule as `resolveSeatPolicy()` in `lib/fleet-quota-balancer.js`.
   * @param {object} policy
   * @param {{kind: string, id?: string}} scope
   * @returns {object}
   */
  function resolve(policy, scope) {
    const out = clone(DEFAULTS);
    out.sources = {};
    for (const key of LAYER_KEYS) out.sources[key] = 'default';
    for (const [name, layer] of layersOf(policy, scope)) {
      for (const key of LAYER_KEYS) {
        if (!layer || layer[key] === undefined) continue;
        out[key] = BY_FIELD.includes(key) ? Object.assign({}, out[key], clone(layer[key])) : clone(layer[key]);
        out.sources[key] = name;
      }
    }
    return out;
  }

  /**
   * The scope's own layer.
   * @param {object} policy
   * @param {{kind: string, id?: string}} scope
   * @returns {object}
   */
  function ownLayer(policy, scope) {
    const layers = layersOf(policy, scope);
    const wanted = { fleet: 'fleet', group: 'roleGroup', seat: 'seat' }[scope.kind];
    const found = layers.find(([name]) => name === wanted);
    return (found && found[1]) || {};
  }

  /**
   * Change the scope's own layer, and drop it when nothing is left in it.
   * @param {object} policy - Changed in place.
   * @param {{kind: string, id?: string}} scope
   * @param {function(object): void} change
   * @returns {void}
   */
  function editLayer(policy, scope, change) {
    const layer = clone(ownLayer(policy, scope));
    change(layer);
    const empty = Object.keys(layer).length === 0;
    if (scope.kind === 'fleet') {
      if (empty) delete policy.fleet; else policy.fleet = layer;
    } else if (scope.kind === 'group') {
      const group = policy.roleGroups.find((g) => g.id === scope.id);
      if (empty) delete group.policy; else group.policy = layer;
    } else {
      policy.seats = Object.assign({}, policy.seats);
      if (empty) delete policy.seats[scope.id]; else policy.seats[scope.id] = layer;
      if (Object.keys(policy.seats).length === 0) delete policy.seats;
    }
  }

  /**
   * Put seats in a role group, taking each out of the one it was in, or in none.
   * @param {object} policy - Changed in place.
   * @param {string[]} seatIds
   * @param {string|null} groupId
   * @returns {void}
   */
  function assignSeats(policy, seatIds, groupId) {
    for (const group of policy.roleGroups || []) {
      if (group.id === groupId) group.seats = group.seats.concat(seatIds.filter((id) => !group.seats.includes(id)));
      else group.seats = group.seats.filter((id) => !seatIds.includes(id));
    }
  }

  /**
   * The seats a policy names that are no longer in the fleet. The server
   * refuses a policy that names one.
   * @param {object} policy
   * @param {Array<{seatId: string}>} seats
   * @returns {string[]}
   */
  function strayIds(policy, seats) {
    const known = new Set(seats.map((s) => s.seatId));
    const named = (policy.roleGroups || []).flatMap((g) => g.seats).concat(Object.keys(policy.seats || {}));
    return [...new Set(named)].filter((id) => !known.has(id));
  }

  /**
   * The draft as it is sent: without the seats that have left the fleet.
   * @param {object} policy
   * @param {Array<{seatId: string}>} seats
   * @returns {object}
   */
  function payload(policy, seats) {
    const out = clone(policy);
    const strays = strayIds(out, seats);
    if (strays.length === 0) return out;
    assignSeats(out, strays, null);
    for (const id of strays) editLayer(out, { kind: 'seat', id }, (layer) => { for (const key of Object.keys(layer)) delete layer[key]; });
    return out;
  }

  /**
   * What is wrong with the settings in force for a scope. The server checks the whole policy on save.
   * @param {object} settings - From {@link resolve}.
   * @returns {string[]}
   */
  function problemsOf(settings) {
    const out = [];
    for (const [name, label] of RULES) {
      const r = settings[name];
      if (!(r.hardShedPct < r.softShedPct && r.softShedPct < r.restoreMinPct)) {
        out.push(`${label}: "Move more seats" must be below "Start moving seats", and that below "Move seats back".`);
      }
    }
    if (settings.shedSteps.soft > settings.shedSteps.hard) out.push('The first share of a role group cannot be more than the second.');
    const targets = [settings.primary].concat(settings.fallbackChain).filter(Boolean);
    if (targets.some((t) => !t.model || !t.model.trim())) out.push('Every engine needs a model.');
    const keys = settings.fallbackChain.map((t) => JSON.stringify([t.engine, t.model, t.poolId || null]));
    if (new Set(keys).size !== keys.length) out.push('A fallback is listed twice.');
    return out;
  }

  // ── Words ──

  /**
   * @param {string} code - A reason from the balancer.
   * @returns {string}
   */
  function reasonText(code) {
    return Object.prototype.hasOwnProperty.call(REASONS, code) ? REASONS[code] : String(code).replace(/-/g, ' ');
  }

  /**
   * @param {string} id
   * @returns {string}
   */
  function engineName(id) {
    const engine = st.engines.find((e) => e.id === id);
    return engine ? engine.name : id;
  }

  /**
   * @param {{engine: string, model?: string}|null} target
   * @returns {string}
   */
  function targetText(target) {
    if (!target) return 'not running';
    return target.model ? `${engineName(target.engine)} · ${target.model}` : engineName(target.engine);
  }

  /**
   * @param {string|number} when
   * @returns {string}
   */
  function timeText(when) {
    const date = new Date(when);
    return Number.isNaN(date.getTime()) ? String(when) : date.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  /**
   * @param {number} n
   * @param {string} word
   * @returns {string}
   */
  function count(n, word) {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
  }

  /**
   * How a seat is pinned, or null.
   * @param {string} seatId
   * @returns {string|null}
   */
  function pinText(seatId) {
    const own = (st.draft.seats || {})[seatId] || {};
    if (own.pinned) return 'Pinned';
    return own.pinUntilReset ? `Pinned until ${timeText(own.pinUntilReset)}` : null;
  }

  /**
   * @param {object} queued - A seat's queued move.
   * @returns {string}
   */
  function queuedText(queued) {
    const to = targetText(queued.to);
    if (queued.state === 'moving') return `Moving to ${to} now`;
    if (queued.state === 'failed') return `Move to ${to} failed: ${(queued.error && queued.error.message) || 'no reason was given'} ${(queued.error && queued.error.after) || ''}`.trim();
    const waits = Array.isArray(queued.waitingFor) && queued.waitingFor.length ? `, waiting: ${queued.waitingFor.join('; ')}` : '';
    return `Queued for ${to}${waits}`;
  }

  // ── Drawing ──

  /** @returns {boolean} Whether the draft differs from what is saved. */
  function isDirty() {
    return stable(st.draft) !== stable(st.policy);
  }

  /**
   * A button of this section.
   * @param {string} act - What {@link onClick} does.
   * @param {string} label - Markup.
   * @param {{arg?: string, off?: boolean, cls?: string, attrs?: string}} [o]
   * @returns {string} HTML.
   */
  function button(act, label, o = {}) {
    const key = `fb-${act}${o.arg === undefined ? '' : `-${o.arg}`}`;
    return `<button type="button" class="${o.cls || 'btn btn-small'}" id="${esc(key)}" data-fb="${act}"${o.arg === undefined ? '' : ` data-arg="${esc(o.arg)}"`}${o.off || st.busy ? ' disabled' : ''}${o.attrs ? ` ${o.attrs}` : ''}>${label}</button>`;
  }

  /**
   * One heading of a setting, with where its value comes from and the way back
   * to the inherited one.
   * @param {string} key - A layer key.
   * @param {string} label
   * @param {object} settings
   * @returns {string} HTML.
   */
  function settingHead(key, label, settings) {
    const own = ownLayer(st.draft, st.scope)[key] !== undefined;
    const from = own ? 'Set here' : `From ${SOURCE_NAMES[settings.sources[key]]}`;
    return `<div class="fleet-balancer-head"><h6 id="fb-head-${key}">${label}</h6><span class="fleet-balancer-source${own ? ' is-own' : ''}" id="fb-source-${key}">${esc(from)}</span>`
      + `${own ? button('inherit', 'Use inherited', { arg: key, attrs: `aria-describedby="fb-head-${key}"` }) : ''}</div>`;
  }

  /**
   * The engine and model of one target.
   * @param {string} at - `primary`, or a fallback's position.
   * @param {object|null} target
   * @param {string} label - For assistive technology.
   * @returns {string} HTML.
   */
  function targetFields(at, target, label) {
    const engines = st.engineOptions(st.engines, target ? target.engine : '');
    const off = st.busy ? ' disabled' : '';
    const engine = `<select class="form-select" id="fb-engine-${at}" data-fb="engine" data-arg="${at}" aria-label="${esc(label)}: engine"${off}>
        ${target ? '' : '<option value="" selected>Choose an engine</option>'}${engines}</select>`;
    if (!target) return engine;
    const offered = st.models.get(target.engine);
    const attrs = `id="fb-model-${at}" data-fb="model" data-arg="${at}" aria-label="${esc(label)}: model"${off}`;
    if (!offered || offered.length === 0) {
      return `${engine}<input type="text" class="form-input" ${attrs} value="${esc(target.model)}" placeholder="${offered ? 'Model name' : 'Reading models…'}" autocomplete="off" spellcheck="false">`;
    }
    const listed = offered.some((m) => m.id === target.model);
    const models = offered.map((m) => `<option value="${esc(m.id)}"${m.id === target.model ? ' selected' : ''}>${esc(m.label || m.id)}${m.available === false ? ' (unconfirmed)' : ''}</option>`).join('');
    return `${engine}<select class="form-select" ${attrs}>${listed ? '' : `<option value="${esc(target.model)}" selected>${esc(target.model || 'Choose a model')}</option>`}${models}</select>`;
  }

  /**
   * What a target has beyond engine and model, and whether it has a quota at all.
   * @param {string} at
   * @param {object} target
   * @returns {string} HTML.
   */
  function targetExtras(at, target) {
    const extras = [target.effort && `effort ${target.effort}`, target.poolId && `account ${target.poolId}`].filter(Boolean).join(', ');
    return `<label class="fleet-balancer-check"><input type="checkbox" id="fb-unmetered-${at}" data-fb="unmetered" data-arg="${at}"${target.unmetered ? ' checked' : ''}${st.busy ? ' disabled' : ''}> No quota limit</label>`
      + `${extras ? `<span class="form-hint">${esc(extras)}</span>` : ''}`;
  }

  /**
   * One percentage slider.
   * @param {string} key - The layer key.
   * @param {string} field
   * @param {number} value
   * @param {string} label
   * @param {string} after - What follows the number.
   * @returns {string} HTML.
   */
  function slider(key, field, value, label, after) {
    const id = `fb-${key}-${field}`;
    return `<div class="fleet-balancer-slider"><label for="${id}">${label} <output id="${id}-out" for="${id}">${esc(value)}%</output> ${after}</label>
      <input type="range" min="0" max="100" step="1" id="${id}" data-fb="pct" data-arg="${key}.${field}" value="${esc(value)}"${st.busy ? ' disabled' : ''}></div>`;
  }

  /** @returns {string} HTML: the settings of the open scope. */
  function renderSettings() {
    const { scope, draft } = st;
    const s = resolve(draft, scope);
    const off = st.busy ? ' disabled' : '';
    const problems = problemsOf(s);
    const chain = s.fallbackChain.map((t, i) => `
        <li class="fleet-balancer-target">
          <span class="fleet-balancer-rank" aria-hidden="true">${i + 1}</span>
          <div class="fleet-balancer-fields">${targetFields(String(i), t, `Fallback ${i + 1}`)}${targetExtras(String(i), t)}</div>
          <div class="fleet-balancer-order">
            ${button('up', '↑', { arg: String(i), off: i === 0, attrs: `aria-label="Move fallback ${i + 1} up"` })}
            ${button('down', '↓', { arg: String(i), off: i === s.fallbackChain.length - 1, attrs: `aria-label="Move fallback ${i + 1} down"` })}
            ${button('remove', '✕', { arg: String(i), attrs: `aria-label="Remove fallback ${i + 1}"` })}
          </div>
        </li>`).join('');
    const path = [s.primary].concat(s.fallbackChain).filter(Boolean).map((t) => esc(targetText(t))).join(' <span aria-hidden="true">→</span><span class="sr-only">then</span> ');
    const rules = RULES.map(([key, label]) => `
      <div class="fleet-balancer-setting">
        ${settingHead(key, label, s)}
        ${BANDS.map(([field, text, after]) => slider(key, field, s[key][field], text, after)).join('')}
        <label class="fleet-balancer-check"><input type="checkbox" id="fb-${key}-restoreOnReset" data-fb="onreset" data-arg="${key}"${s[key].restoreOnReset ? ' checked' : ''}${off}> Restore on reset, without waiting for the cooldown</label>
      </div>`).join('');
    return `
      <div class="fleet-balancer-setting">
        ${settingHead('primary', 'Primary engine', s)}
        <div class="fleet-balancer-fields">${targetFields('primary', s.primary, 'Primary')}${s.primary ? targetExtras('primary', s.primary) : '<p class="form-hint">Seats without a primary engine are never moved.</p>'}</div>
      </div>
      <div class="fleet-balancer-setting">
        ${settingHead('fallbackChain', 'Fallback chain', s)}
        ${path ? `<p class="fleet-balancer-path" id="fb-path">${path}</p>` : ''}
        <ol class="fleet-balancer-chain">${chain}</ol>
        ${s.fallbackChain.length ? '' : '<p class="form-hint">No fallback, so nowhere to move to.</p>'}
        ${button('add-fallback', '+ Add fallback')}
      </div>
      ${rules}
      <div class="fleet-balancer-setting">
        ${settingHead('cooldownMinutes', 'Cooldown', s)}
        <label class="fleet-balancer-inline" for="fb-cooldown">Minutes before a moved seat may move again
          <input type="number" class="form-input" id="fb-cooldown" data-fb="cooldown" min="0" step="1" inputmode="numeric" value="${esc(s.cooldownMinutes)}"${off}></label>
      </div>
      <div class="fleet-balancer-setting">
        ${settingHead('priority', 'Priority', s)}
        <select class="form-select" id="fb-priority" data-fb="priority" aria-labelledby="fb-head-priority"${off}>${PRIORITIES.map(([v, label]) => `<option value="${v}"${v === s.priority ? ' selected' : ''}>${label}</option>`).join('')}</select>
      </div>
      ${scope.kind === 'seat' ? '' : `<div class="fleet-balancer-setting">
        ${settingHead('shedSteps', 'Share of a role group that may move', s)}
        ${slider('shedSteps', 'soft', s.shedSteps.soft, 'When seats start moving:', 'of the group')}
        ${slider('shedSteps', 'hard', s.shedSteps.hard, 'When more seats move:', 'of the group')}
      </div>`}
      <ul class="fleet-balancer-problems" id="fb-problems"${problems.length ? '' : ' hidden'}>${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>`;
  }

  /**
   * One seat in the list.
   * @param {object} seat
   * @returns {string} HTML.
   */
  function renderSeatRow(seat) {
    const notes = [pinText(seat.seatId), seat.queued && queuedText(seat.queued),
      Object.keys(ownLayer(st.draft, { kind: 'seat', id: seat.seatId })).some((k) => LAYER_KEYS.includes(k)) && 'Own settings'].filter(Boolean);
    const group = groupOf(st.draft, seat.seatId);
    const inScope = group && st.scope.kind === 'group' && group.id === st.scope.id;
    const pick = st.picking ? `<label class="fleet-balancer-check"><input type="checkbox" id="fb-member-${esc(seat.seatId)}" data-fb="member" data-arg="${esc(seat.seatId)}"${inScope ? ' checked' : ''}${st.busy ? ' disabled' : ''}>
        <span>${esc(seat.name)}</span></label>${group && !inScope ? `<span class="form-hint">now in ${esc(group.id)}</span>` : ''}`
      : button('scope-seat', `<span class="fleet-balancer-seat-name">${esc(seat.name)}</span><span class="form-hint">${esc(targetText(seat.current))}</span>${notes.map((n) => `<span class="fleet-balancer-note">${esc(n)}</span>`).join('')}`, { arg: seat.seatId, cls: 'fleet-balancer-seat' });
    return `<li>${pick}</li>`;
  }

  /**
   * The seats the open scope lists, before the page limit.
   * @returns {object[]}
   */
  function listedSeats() {
    const words = st.filter.trim().toLowerCase();
    return st.seats.filter((seat) => {
      const group = groupOf(st.draft, seat.seatId);
      const inside = st.picking || (st.scope.kind === 'group' ? Boolean(group) && group.id === st.scope.id : !group);
      return inside && (!words || String(seat.name).toLowerCase().includes(words));
    });
  }

  /** @returns {string} HTML: the seats of the open scope. */
  function renderSeats() {
    const isGroup = st.scope.kind === 'group';
    const all = listedSeats();
    const shown = all.slice(0, st.limit);
    const unpicked = st.picking ? shown.filter((s) => { const g = groupOf(st.draft, s.seatId); return !g || g.id !== st.scope.id; }) : [];
    return `
      <div class="fleet-balancer-setting">
        <div class="fleet-balancer-head"><h6>${st.picking ? `Choose the seats of ${esc(st.scope.id)}` : 'Seats'}</h6>${isGroup ? button('pick', st.picking ? 'Done' : 'Choose seats') : ''}</div>
        <input type="search" class="form-input" id="fb-filter" data-fb="filter" aria-label="Find a seat by name" placeholder="Find a seat by name" value="${esc(st.filter)}" autocomplete="off">
        ${unpicked.length > 1 ? button('pick-shown', `Add the ${unpicked.length} shown`) : ''}
        <ul class="fleet-balancer-seats">${shown.map(renderSeatRow).join('')}</ul>
        ${all.length === 0 ? `<p class="form-hint">${st.filter ? 'No seat matches.' : isGroup ? 'No seats in this role group yet.' : 'Every seat is in a role group.'}</p>` : ''}
        ${all.length > shown.length ? `${button('more', 'Show more')}<span class="form-hint">${shown.length} of ${all.length} shown</span>` : ''}
      </div>`;
  }

  /** @returns {string} HTML: the role groups to choose from. */
  function renderScopes() {
    const { scope, draft } = st;
    const groups = draft.roleGroups || [];
    const inGroup = new Set(groups.flatMap((g) => g.seats));
    const loose = st.seats.filter((s) => !inGroup.has(s.seatId)).length;
    const open = scope.kind === 'seat' ? groupOf(draft, scope.id) : null;
    const chip = (act, label, isOn, arg) => button(act, label, { arg, cls: `fleet-balancer-chip${isOn ? ' is-on' : ''}`, attrs: `aria-pressed="${isOn}"` });
    const known = new Set(st.seats.map((s) => s.seatId));
    return `
      <div class="fleet-balancer-chips" role="group" aria-label="What to configure">
        ${chip('scope-fleet', 'Whole fleet', scope.kind === 'fleet')}
        ${groups.map((g) => chip('scope-group', `${esc(g.id)} <span class="fleet-balancer-count">${g.seats.filter((id) => known.has(id)).length}</span>`, scope.kind === 'group' ? g.id === scope.id : Boolean(open) && open.id === g.id, g.id)).join('')}
        ${chip('scope-loose', `No role group <span class="fleet-balancer-count">${loose}</span>`, scope.kind === 'loose' || (scope.kind === 'seat' && !open))}
      </div>
      <div class="fleet-balancer-new">
        <input type="text" class="form-input" id="fb-new-group" data-fb="new-name" aria-label="New role group name" placeholder="New role group, such as Builders" maxlength="60" value="${esc(st.newName)}" autocomplete="off"${st.busy ? ' disabled' : ''}>
        ${button('new-group', 'Add')}
      </div>`;
  }

  /** @returns {string} HTML: the open scope's title and its own actions. */
  function renderScopeHead() {
    const { scope } = st;
    if (scope.kind === 'fleet') return '<h5 id="fb-scope-title" tabindex="-1">Whole fleet</h5><p class="form-hint">Role groups and seats inherit these settings unless they set their own.</p>';
    if (scope.kind === 'loose') return '<h5 id="fb-scope-title" tabindex="-1">Seats in no role group</h5><p class="form-hint">These follow the whole fleet’s settings. Click a seat to give it its own.</p>';
    if (scope.kind === 'group') {
      return `<div class="fleet-balancer-head"><h5 id="fb-scope-title" tabindex="-1">${esc(scope.id)}</h5>${button('delete-group', 'Remove role group', { arg: scope.id, cls: 'btn btn-small btn-danger' })}</div>
        <p class="form-hint">For every seat in this role group that has no setting of its own.</p>`;
    }
    const seat = st.seats.find((s) => s.seatId === scope.id);
    const group = groupOf(st.draft, scope.id);
    const pinned = pinText(scope.id);
    const dirty = isDirty();
    return `
      ${button('back', `← ${esc(group ? group.id : 'Seats in no role group')}`)}
      <h5 id="fb-scope-title" tabindex="-1">${esc(seat.name)}</h5>
      <p class="form-hint" id="fb-seat-now">Runs ${esc(targetText(seat.current))}.${seat.queued ? ` ${esc(queuedText(seat.queued))}.` : ''}</p>
      <div class="fleet-balancer-pin"><span id="fb-pin-state">${esc(pinned || 'Not pinned')}</span>
        ${pinned ? button('unpin', 'Unpin', { arg: scope.id }) : `${button('pin', 'Pin', { arg: scope.id })}${button('pin-reset', 'Pin until reset', { arg: scope.id })}`}</div>
      <p class="form-hint">A pin keeps the seat on its engine. It works at once${dirty ? ', without saving your other changes' : ''}.</p>`;
  }

  /**
   * One planned move.
   * @param {object} m
   * @returns {string} HTML.
   */
  function renderMove(m) {
    const left = m.trigger ? `, ${esc(Math.round(m.trigger.remainingPct))}% left` : '';
    return `<li><strong>${esc(m.name)}</strong> ${m.action === 'restore' ? 'back' : ''} from ${esc(targetText(m.from))} to ${esc(targetText(m.to))} <span class="form-hint">${esc(reasonText(m.reason))}${left}</span></li>`;
  }

  /** @returns {string} HTML: what a rebalance would do now. */
  function renderPreview() {
    const p = st.preview;
    const wrap = (inner) => `<div class="fleet-balancer-banner" id="fb-banner">${inner}</div>`;
    const refresh = button('refresh', 'Refresh', { off: st.previewing });
    if (st.previewError) return wrap(`<p class="is-error">The plan could not be read: ${esc(st.previewError)}</p>${refresh}`);
    if (!p) return wrap('<p class="form-hint">Reading the plan…</p>');
    if (p.mode === 'off') {
      const isChosen = st.draft.fleet && st.draft.fleet.mode && st.draft.fleet.mode !== 'off';
      return wrap(`<p>Balancing is off, so no seat moves. ${isChosen ? 'Save to turn it on and see the plan.' : 'Choose Advisory to see a plan first.'}</p>`);
    }
    const moves = st.allMoves ? p.moves : p.moves.slice(0, MOVES_SHOWN);
    const waiting = new Map(p.queued.map((q) => [q.seatId, q]));
    // A move that is already on its way needs no second click.
    const toApply = p.moves.filter((m) => { const q = waiting.get(m.seatId); return !q || q.state === 'failed' || targetText(q.to) !== targetText(m.to); });
    const reasons = new Map();
    for (const h of p.holds) reasons.set(h.reason, (reasons.get(h.reason) || []).concat(h.name));
    const holds = [...reasons].map(([reason, names]) => `<li>${count(names.length, 'seat')}: ${esc(reasonText(reason))}${names.length <= 3 ? ` <span class="form-hint">${esc(names.join(', '))}</span>` : ''}</li>`).join('');
    const queued = p.queued.map((q) => `<li><strong>${esc(q.name)}</strong> ${esc(queuedText(q))}</li>`);
    const notes = p.staleReadings.map((r) => `No current quota reading for ${engineName(r.engine)}.`).concat(p.warnings);
    const dirty = isDirty();
    return wrap(`
      <p class="fleet-balancer-lead" id="fb-lead">${p.moves.length ? `${count(p.moves.length, 'move')} ${p.mode === 'advisory' ? 'recommended' : 'planned'}` : 'No seat needs to move now'}</p>
      ${moves.length ? `<ul class="fleet-balancer-moves">${moves.map(renderMove).join('')}</ul>` : ''}
      ${p.moves.length > moves.length ? button('all-moves', `Show all ${p.moves.length}`) : ''}
      ${p.nextRestoreAt ? `<p id="fb-next">Next restore window: ${esc(timeText(p.nextRestoreAt))}</p>` : ''}
      ${queued.length ? `<p class="fleet-balancer-lead">On the way</p><ul class="fleet-balancer-moves" id="fb-queued">${queued.slice(0, MOVES_SHOWN).join('')}</ul>${queued.length > MOVES_SHOWN ? `<p class="form-hint">and ${queued.length - MOVES_SHOWN} more</p>` : ''}` : ''}
      ${notes.length ? `<ul class="fleet-balancer-warnings" id="fb-warnings">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
      ${holds ? `<details id="fb-holds"${st.holdsOpen ? ' open' : ''}><summary>Why ${count(p.holds.length, 'seat')} ${p.holds.length === 1 ? 'stays' : 'stay'}</summary><ul>${holds}</ul></details>` : ''}
      <div class="fleet-balancer-actions">
        ${toApply.length ? button('apply', `Apply Recommended Rebalance (${toApply.length})`, { cls: 'btn fleet-balancer-main', off: dirty || st.previewing }) : ''}
        ${refresh}
      </div>
      ${dirty ? '<p class="form-hint" id="fb-plan-note">This plan is for the saved policy, without your unsaved changes.</p>' : ''}`);
  }

  /** @returns {string} HTML: the whole section. */
  function renderAll() {
    const head = '<h4 id="fleetBalancerHeading">Quota &amp; Model Load Balancing</h4>';
    if (st.loadError) return `${head}<div class="fleet-settings-error">Balancing is unavailable: ${esc(st.loadError)}</div>${button('reload', 'Try again')}`;
    if (!st.policy) return `${head}<p class="form-hint">Reading the balancing policy…</p>`;
    const mode = (st.draft.fleet && st.draft.fleet.mode) || 'off';
    const strays = strayIds(st.draft, st.seats);
    const dirty = isDirty();
    return `${head}
      <p class="form-hint">Moves seats to another engine when theirs runs low on quota, and back when it returns. All percentages are quota still left.</p>
      <fieldset class="fleet-balancer-modes"><legend class="form-label">Mode</legend>
        ${MODES.map(([v, label, hint]) => `<label class="fleet-balancer-mode${v === mode ? ' is-on' : ''}"><input type="radio" name="fb-mode" id="fb-mode-${v}" data-fb="mode" data-arg="${v}"${v === mode ? ' checked' : ''}${st.busy ? ' disabled' : ''}><span><strong>${label}</strong><span class="form-hint">${hint}</span></span></label>`).join('')}
      </fieldset>
      ${renderPreview()}
      ${renderScopes()}
      <div class="fleet-balancer-scope" aria-labelledby="fb-scope-title" role="group">
        ${renderScopeHead()}
        ${st.scope.kind === 'group' || st.scope.kind === 'loose' ? renderSeats() : ''}
        ${st.scope.kind === 'loose' ? '' : renderSettings()}
      </div>
      ${strays.length ? `<p class="form-hint" id="fb-strays">${count(strays.length, 'seat')} in this policy left the fleet. The next save removes ${strays.length === 1 ? 'it' : 'them'}.</p>` : ''}
      <div class="fleet-balancer-actions">
        ${button('save', 'Save balancing policy', { cls: 'btn fleet-balancer-main', off: !dirty })}
        ${button('discard', st.conflict ? 'Discard my changes and reload' : 'Discard changes', { off: !dirty && !st.conflict })}
        <span class="form-hint" id="fb-dirty">${dirty ? 'Unsaved changes. “Save Fleet Settings” does not save them.' : ''}</span>
      </div>`;
  }

  /**
   * Draw the section again, keeping the focus where it was.
   * @param {string} [focusId] - Where the focus goes instead.
   * @returns {void}
   */
  function paint(focusId) {
    const active = global.document.activeElement;
    const had = active && active.id && active.id.startsWith('fb-') ? active : null;
    const caret = had && typeof had.selectionStart === 'number' ? had.selectionStart : null;
    st.body.innerHTML = renderAll();
    const wanted = focusId || (had && had.id);
    const next = wanted && global.document.getElementById(wanted);
    if (!next) return;
    next.focus({ preventScroll: !focusId });
    if (caret !== null && !focusId && typeof next.setSelectionRange === 'function' && ['text', 'search'].includes(next.type)) next.setSelectionRange(caret, caret);
  }

  /**
   * Say what happened, in a region that is not redrawn so that it is read out.
   * @param {string} text
   * @param {boolean} [isError]
   * @returns {void}
   */
  function say(text, isError) {
    st.status.textContent = text;
    st.status.classList.toggle('is-error', Boolean(isError));
  }

  // ── Talking to the server ──

  /** @param {string} rest @returns {string} */
  function url(rest) {
    return `/api/v6/fleets/${encodeURIComponent(st.groupId)}/${rest}`;
  }

  /**
   * Read what a rebalance would do now.
   * @returns {Promise<void>}
   */
  async function loadPreview() {
    const mine = st;
    const turn = ++mine.previewTurn;
    mine.previewing = true;
    const res = await mine.call(url('rebalance/preview'));
    if (st !== mine || turn !== mine.previewTurn) return;
    mine.previewing = false;
    mine.previewError = res.ok ? null : res.error || 'the read failed';
    mine.preview = res.ok ? res.data : null;
    if (mine.policy) paint();
  }

  /**
   * Read the policy and the seats. Unsaved changes are kept, together with the
   * revision they were made on.
   * @returns {Promise<void>}
   */
  async function loadPolicy() {
    const mine = st;
    const res = await mine.call(url('rebalance/policy'));
    if (st !== mine) return;
    if (!res.ok) {
      if (mine.policy) say(`The policy could not be read again: ${res.error || 'the read failed'}`, true);
      else mine.loadError = res.error || 'the read failed';
      paint();
      return;
    }
    mine.loadError = null;
    mine.seats = res.data.seats;
    if (!mine.policy || !isDirty()) {
      mine.policy = res.data.policy;
      mine.draft = clone(res.data.policy);
      mine.revision = res.data.revision;
      mine.conflict = false;
    }
    checkScope();
    paint();
    loadModels();
  }

  /** Go back to the whole fleet when the open role group or seat is gone. */
  function checkScope() {
    const { scope } = st;
    const gone = scope.kind === 'group' ? !(st.draft.roleGroups || []).some((g) => g.id === scope.id)
      : scope.kind === 'seat' && !st.seats.some((s) => s.seatId === scope.id);
    if (gone) setScope({ kind: 'fleet' });
  }

  /**
   * Read the models of every engine the open scope shows, each once.
   * @returns {Promise<void>}
   */
  async function loadModels() {
    if (!st.draft || st.scope.kind === 'loose') return;
    const mine = st;
    const s = resolve(st.draft, st.scope);
    const wanted = [...new Set([s.primary].concat(s.fallbackChain).filter(Boolean).map((t) => t.engine))].filter((id) => !mine.asked.has(id));
    await Promise.all(wanted.map(async (id) => {
      mine.asked.add(id);
      const res = await mine.call(`/api/engines/${encodeURIComponent(id)}/models`);
      if (st !== mine) return;
      // Without a list the model is typed in.
      mine.models.set(id, res.ok && Array.isArray(res.data.models) ? res.data.models : []);
      fillModels(id);
      paint();
    }));
  }

  /**
   * Choose a model where the engine was chosen before its models were read.
   * @param {string} engine
   * @returns {void}
   */
  function fillModels(engine) {
    if (st.scope.kind === 'loose') return;
    const layer = ownLayer(st.draft, st.scope);
    for (const target of [layer.primary].concat(layer.fallbackChain || [])) {
      if (target && target.engine === engine && !target.model) target.model = firstModel(engine);
    }
  }

  /**
   * Run one change on the server with every control off. That takes the focus
   * from the button that was pressed, so it is given back at the end.
   * @param {string} doing
   * @param {function(object): Promise<string|undefined>} work - May name the control to focus afterwards.
   * @returns {Promise<void>}
   */
  async function busy(doing, work) {
    const mine = st;
    if (mine.busy) return;
    const pressed = global.document.activeElement;
    mine.busy = true;
    say(doing);
    paint();
    const focusId = await work(mine) || (pressed && pressed.id);
    if (st !== mine) return;
    mine.busy = false;
    paint();
    const next = global.document.getElementById(focusId);
    if (next && !next.disabled) next.focus(); else mine.status.focus();
  }

  /** @returns {Promise<void>} Save the draft. */
  function save() {
    return busy('Saving…', async (mine) => {
      const res = await mine.call(url('rebalance/policy'), 'PUT', { expectedRevision: mine.revision, policy: payload(mine.draft, mine.seats) });
      if (st !== mine) return;
      if (!res.ok) {
        mine.conflict = res.code === 'REVISION_CONFLICT';
        say(mine.conflict ? 'Not saved: someone else changed this policy. Your changes are still here. Discard them to see the current policy.'
          : `Not saved: ${res.error || 'the save failed'}`, true);
        return;
      }
      mine.policy = res.data.policy;
      mine.draft = clone(res.data.policy);
      mine.revision = res.data.revision;
      mine.conflict = false;
      checkScope();
      say('Balancing policy saved.');
      loadPreview();
      await loadPolicy();
    });
  }

  /** @returns {Promise<void>} Queue the plan on screen. */
  function apply() {
    return busy('Applying…', async (mine) => {
      const res = await mine.call(url('rebalance/apply'), 'POST', { planId: mine.preview.planId });
      if (st !== mine) return;
      if (res.ok) {
        say(`${count(res.data.queued.length, 'move')} queued. Each seat moves once it is at rest.${res.data.notified ? '' : ' The fleet’s coordinator was not notified.'}`);
      } else if (res.code === 'PLAN_CHANGED') {
        say('Nothing was queued: the plan changed since you looked. This is the new plan; apply it if it is right.', true);
      } else say(`Nothing was queued: ${res.error || 'the request failed'}`, true);
      loadPreview();
      await loadPolicy();
    });
  }

  /**
   * Pin a seat or release it.
   * @param {string} seatId
   * @param {object} body
   * @returns {Promise<void>}
   */
  function pin(seatId, body) {
    return busy(body.pinned ? 'Pinning…' : 'Unpinning…', async (mine) => {
      const res = await mine.call(url(`seats/${encodeURIComponent(seatId)}/pin`), 'POST', body);
      if (st !== mine) return undefined;
      if (!res.ok) {
        say(`Not changed: ${res.error || 'the request failed'}`, true);
        return undefined;
      }
      const { pinned, pinUntilReset, revision, moveRunning } = res.data;
      // A pin is a change of the policy. Carry it into both copies, so that
      // unsaved changes can still be saved, unless someone else's change came
      // between: then the revision stays, and the save reports the conflict.
      for (const policy of [mine.policy, mine.draft]) {
        editLayer(policy, { kind: 'seat', id: seatId }, (layer) => {
          delete layer.pinned;
          delete layer.pinUntilReset;
          if (pinUntilReset) layer.pinUntilReset = pinUntilReset;
          else if (pinned) layer.pinned = true;
        });
      }
      if (revision === mine.revision + 1) mine.revision = revision;
      say(`${pinned ? 'Pinned.' : 'Unpinned.'}${moveRunning ? ' A move that is already running is not stopped.' : ''}`);
      loadPreview();
      await loadPolicy();
      return `fb-${pinned ? 'unpin' : 'pin'}-${seatId}`;
    });
  }

  // ── What the controls do ──

  /**
   * Open another scope.
   * @param {{kind: string, id?: string}} scope
   * @returns {void}
   */
  function setScope(scope) {
    st.scope = scope;
    st.filter = '';
    st.picking = false;
    st.limit = PAGE_SIZE;
  }

  /**
   * Change the open scope's own settings in the draft.
   * @param {function(object, object): void} change - Gets the scope's own layer, and the settings in force.
   * @returns {void}
   */
  function edit(change) {
    const settings = resolve(st.draft, st.scope);
    editLayer(st.draft, st.scope, (layer) => change(layer, settings));
  }

  /**
   * Change one target. Changing the fallback chain copies the inherited one first.
   * @param {string} at - `primary`, or a position.
   * @param {function(object): object} change - The target now, or an empty one, to the new target.
   * @returns {void}
   */
  function editTarget(at, change) {
    edit((layer, s) => {
      if (at === 'primary') layer.primary = change(s.primary || {});
      else layer.fallbackChain = s.fallbackChain.map((t, i) => (String(i) === at ? change(t) : t));
    });
  }

  /**
   * The model a newly chosen engine starts with.
   * @param {string} engine
   * @returns {string} Empty until its models have been read.
   */
  function firstModel(engine) {
    const models = st.models.get(engine) || [];
    const model = models.find((m) => m.available !== false) || models[0];
    return model ? model.id : '';
  }

  const CLICKS = {
    'scope-fleet': () => setScope({ kind: 'fleet' }),
    'scope-loose': () => setScope({ kind: 'loose' }),
    'scope-group': (id) => setScope({ kind: 'group', id }),
    'scope-seat': (id) => { setScope({ kind: 'seat', id }); return 'fb-scope-title'; },
    'back': () => {
      const group = groupOf(st.draft, st.scope.id);
      setScope(group ? { kind: 'group', id: group.id } : { kind: 'loose' });
      return 'fb-scope-title';
    },
    'new-group': () => {
      const id = st.newName.trim();
      const groups = st.draft.roleGroups || [];
      if (!id) { say('Give the role group a name first.', true); return 'fb-new-group'; }
      if (groups.some((g) => g.id.toLowerCase() === id.toLowerCase())) { say(`There is already a role group named ${id}.`, true); return 'fb-new-group'; }
      st.draft.roleGroups = groups.concat({ id, seats: [] });
      st.newName = '';
      setScope({ kind: 'group', id });
      st.picking = true;
      say(`Choose the seats of ${id}, then save.`);
      return 'fb-scope-title';
    },
    'delete-group': (id) => {
      st.draft.roleGroups = st.draft.roleGroups.filter((g) => g.id !== id);
      if (st.draft.roleGroups.length === 0) delete st.draft.roleGroups;
      setScope({ kind: 'fleet' });
      say(`${id} is removed when you save. Its seats then follow the whole fleet.`);
      return 'fb-scope-title';
    },
    'pick': () => { st.picking = !st.picking; st.filter = ''; st.limit = PAGE_SIZE; },
    'pick-shown': () => assignSeats(st.draft, listedSeats().slice(0, st.limit).map((s) => s.seatId), st.scope.id),
    'more': () => { st.limit += PAGE_SIZE; },
    'all-moves': () => { st.allMoves = true; },
    'inherit': (key) => { edit((layer) => { delete layer[key]; }); return `fb-head-${key}`; },
    'add-fallback': () => {
      let at = 0;
      edit((layer, s) => {
        const used = [s.primary].concat(s.fallbackChain).filter(Boolean).map((t) => t.engine);
        // An engine the shared picker leaves out is not offered here either.
        const offered = st.engines.filter((e) => e.available !== false && st.engineOptions([e], '') !== '');
        const engine = offered.find((e) => !used.includes(e.id)) || offered[0];
        at = s.fallbackChain.length;
        layer.fallbackChain = s.fallbackChain.concat(engine ? { engine: engine.id, model: firstModel(engine.id) } : []);
      });
      return `fb-engine-${at}`;
    },
    'up': (i) => swap(Number(i), Number(i) - 1),
    'down': (i) => swap(Number(i), Number(i) + 1),
    'remove': (i) => { edit((layer, s) => { layer.fallbackChain = s.fallbackChain.filter((_t, j) => j !== Number(i)); }); return 'fb-add-fallback'; },
    'discard': () => {
      if (st.conflict) { reload(); return undefined; }
      st.draft = clone(st.policy);
      checkScope();
      say('Changes discarded.');
      return undefined;
    },
    'refresh': () => { say(''); loadPreview(); loadPolicy(); },
    'reload': () => reload(),
    'save': save,
    'apply': apply,
    'pin': (id) => pin(id, { pinned: true }),
    'pin-reset': (id) => pin(id, { pinned: true, untilReset: true }),
    'unpin': (id) => pin(id, { pinned: false })
  };
  /** These draw the section themselves. */
  const SELF_PAINTING = ['save', 'apply', 'pin', 'pin-reset', 'unpin'];

  /**
   * Swap two fallbacks.
   * @param {number} from
   * @param {number} to
   * @returns {string} The control that keeps the focus: the one that moved.
   */
  function swap(from, to) {
    let last = 0;
    edit((layer, s) => {
      const chain = s.fallbackChain;
      [chain[from], chain[to]] = [chain[to], chain[from]];
      layer.fallbackChain = chain;
      last = chain.length - 1;
    });
    // At either end that direction's button is off, and an off button cannot hold the focus.
    const act = to < from ? (to === 0 ? 'down' : 'up') : (to === last ? 'up' : 'down');
    return `fb-${act}-${to}`;
  }

  /** Read everything again and drop the draft. */
  function reload() {
    say('');
    st.draft = clone(st.policy);
    loadPreview();
    loadPolicy();
  }

  /**
   * @param {Event} e - A click inside the section.
   * @returns {void}
   */
  function onClick(e) {
    const el = st && e.target.closest('[data-fb]');
    if (!el || el.disabled) return;
    const act = el.getAttribute('data-fb');
    if (!Object.prototype.hasOwnProperty.call(CLICKS, act)) return;
    const focusId = CLICKS[act](el.getAttribute('data-arg'));
    if (SELF_PAINTING.includes(act)) return;
    paint(focusId);
    loadModels();
  }

  /**
   * A field changed for good: put it in the draft and draw again.
   * @param {Event} e
   * @returns {void}
   */
  function onChange(e) {
    const el = st && e.target.closest('[data-fb]');
    if (!el) return;
    const act = el.getAttribute('data-fb');
    const arg = el.getAttribute('data-arg');
    if (act === 'mode') {
      editLayer(st.draft, { kind: 'fleet' }, (layer) => { layer.mode = arg; });
      // Off is what an absent mode means: a policy never saved is not changed by it.
      if (arg === 'off' && !(st.policy.fleet && st.policy.fleet.mode)) editLayer(st.draft, { kind: 'fleet' }, (layer) => { delete layer.mode; });
    } else if (act === 'engine') {
      if (!el.value) return;
      editTarget(arg, () => ({ engine: el.value, model: firstModel(el.value) }));
    } else if (act === 'model') editTarget(arg, (t) => Object.assign({}, t, { model: el.value.trim() }));
    else if (act === 'unmetered') {
      editTarget(arg, (t) => {
        const next = Object.assign({}, t);
        if (el.checked) next.unmetered = true; else delete next.unmetered;
        return next;
      });
    } else if (act === 'pct') setPct(el);
    else if (act === 'onreset') edit((layer) => { layer[arg] = Object.assign({}, layer[arg], { restoreOnReset: el.checked }); });
    else if (act === 'cooldown') {
      const minutes = Number(el.value);
      if (el.value.trim() === '' || !Number.isFinite(minutes) || minutes < 0) say('The cooldown must be zero or more minutes.', true);
      else edit((layer) => { layer.cooldownMinutes = minutes; });
    } else if (act === 'priority') edit((layer) => { layer.priority = el.value; });
    else if (act === 'member') assignSeats(st.draft, [arg], el.checked ? st.scope.id : null);
    else return;
    paint();
    loadModels();
  }

  /**
   * Put a slider's value in the draft.
   * @param {HTMLInputElement} el
   * @returns {void}
   */
  function setPct(el) {
    const [key, field] = el.getAttribute('data-arg').split('.');
    edit((layer) => { layer[key] = Object.assign({}, layer[key], { [field]: Number(el.value) }); });
  }

  /**
   * A field is being typed in or dragged. Drawing again would drop a slider
   * mid-drag, so only its number follows it.
   * @param {Event} e
   * @returns {void}
   */
  function onInput(e) {
    const el = st && e.target.closest('[data-fb]');
    if (!el) return;
    const act = el.getAttribute('data-fb');
    if (act === 'pct') {
      const out = global.document.getElementById(`${el.id}-out`);
      if (out) out.textContent = `${el.value}%`;
    } else if (act === 'new-name') st.newName = el.value;
    else if (act === 'filter') {
      st.filter = el.value;
      st.limit = PAGE_SIZE;
      // Drawing again would end an unfinished composition (Japanese, Chinese, Korean input).
      if (!e.isComposing) paint();
    }
  }

  /**
   * Enter in the new role group's name adds it.
   * @param {KeyboardEvent} e
   * @returns {void}
   */
  function onKeydown(e) {
    if (!st || e.key !== 'Enter' || e.isComposing || e.target.id !== 'fb-new-group') return;
    e.preventDefault();
    paint(CLICKS['new-group']());
  }

  /**
   * Remember whether the list of seats that stay is open. `toggle` does not bubble.
   * @param {Event} e
   * @returns {void}
   */
  function onToggle(e) {
    if (st && e.target.id === 'fb-holds') st.holdsOpen = e.target.open;
  }

  // ── The panel's side ──

  /**
   * Show the section for one fleet and read its policy.
   * @param {HTMLElement} host - Stays in the page; its content is replaced.
   * @param {object} o
   * @param {string} o.groupId
   * @param {Array<{id: string, name: string, available?: boolean}>} o.engines
   * @param {function(object[], string): string} o.engineOptions - The shared engine picker's options: `buildEngineOptions()`.
   * @param {function(string, string=, object=): Promise<{ok: boolean, data?: object, error?: string, code?: string}>} o.call -
   *   Sends a request with the operator's proof: url, method and body.
   * @returns {Promise<void>}
   */
  async function open(host, o) {
    host.innerHTML = '<section class="fleet-settings-section fleet-balancer" aria-labelledby="fleetBalancerHeading"><div id="fleetBalancerBody"></div><div class="fleet-settings-status" id="fleetBalancerStatus" role="status" tabindex="-1" aria-live="polite"></div></section>';
    st = {
      groupId: o.groupId,
      call: o.call,
      engines: o.engines || [],
      engineOptions: o.engineOptions,
      body: global.document.getElementById('fleetBalancerBody'),
      status: global.document.getElementById('fleetBalancerStatus'),
      policy: null, draft: null, revision: 0, seats: [], loadError: null, conflict: false, busy: false,
      preview: null, previewError: null, previewing: false, previewTurn: 0, allMoves: false, holdsOpen: false,
      models: new Map(), asked: new Set(),
      scope: { kind: 'fleet' }, filter: '', limit: PAGE_SIZE, picking: false, newName: ''
    };
    if (!host.dataset.fleetBalancer) {
      host.dataset.fleetBalancer = '1';
      host.addEventListener('click', onClick);
      host.addEventListener('change', onChange);
      host.addEventListener('input', onInput);
      host.addEventListener('keydown', onKeydown);
      host.addEventListener('toggle', onToggle, true);
    }
    paint();
    await Promise.all([loadPolicy(), loadPreview()]);
  }

  /** Forget the open section. A late answer then changes nothing. */
  function close() {
    st = null;
  }

  global.tcFleetBalancer = Object.freeze({ open, close, resolve, problemsOf, reasonText });
})(typeof window !== 'undefined' ? window : globalThis);
