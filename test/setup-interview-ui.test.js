'use strict';

// #3695: the guided interview in the fleet setup wizard. The planning half is
// checked against the server's own seat planner, so a plan the page shows is
// the plan the server makes. The panel runs in a small DOM of its own (this
// repo has no dependencies, so no jsdom) that parses the markup it writes.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const fi = require('../public/fleet-interview.js');
const { planFleetSeats } = require('../lib/fleet-provisioner');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, makeFakeWindow } = require('./helpers/v6-shell');
const { liftDeclaration } = require('./helpers/lift');

const PUBLIC = path.join(__dirname, '..', 'public');
const INDEX = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const UI = fs.readFileSync(path.join(PUBLIC, 'ui.js'), 'utf8');
const SW = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');
const WORLD = { sources: [{ id: '30', name: 'Papers' }], names: ['Papers', 'Other'], engines: ['claude', 'codex'], projectsDir: '/work' };
/** @param {object} [o] @returns {object} Answers for a fleet named Lit led by Papers, changed by `o`. */
const answered = (o) => ({ ...fi.startingAnswers(), goal: 'Write papers', sourceId: '30', fleetName: 'Lit', ...o });
/** @param {object} plan @returns {string[]} */
const roleNames = (plan) => plan.roles.map((r) => `${r.role}×${r.count}`);

describe('the plan the answers make (#3695)', () => {
  it('names roles for the kind of work, and adds a combiner only when work runs in parallel', () => {
    assert.deepEqual(roleNames(fi.draftPlan(answered())), ['Builder×2', 'PRR×1', 'Integrator×1']);
    assert.deepEqual(roleNames(fi.draftPlan(answered({ kind: 'writing', workers: '1', decide: true, watch: true }))), ['Planner×1', 'Writer×1', 'Editor×1', 'Observer×1']);
    assert.deepEqual(roleNames(fi.draftPlan(answered({ workers: '99', review: 'none' }))), ['Builder×9', 'Integrator×1']);
    assert.deepEqual(roleNames(fi.draftPlan(answered({ workers: '', review: 'none' }))), ['Builder×1']);
  });

  it('never gives a standing seat to an occasional reviewer or to a first-time reader', () => {
    const plan = fi.draftPlan(answered({ review: 'sometimes', fresh: true }));
    assert.deepEqual(roleNames(plan), ['Builder×2', 'Integrator×1']);
    assert.deepEqual(plan.onDemand.map((o) => o.role), ['PRR', 'Fresh reader']);
    assert.match(fi.onDemandRule(plan), /Fresh reader: start a new one when[^]*no standing seat on purpose/);
    assert.equal(fi.onDemandRule(fi.draftPlan(answered())), null);
  });

  it('gives a new project only what an empty project can offer', () => {
    const plan = fi.draftPlan(answered({ start: 'new', folders: 'worktree', groups: 'inherit' }));
    assert.equal(plan.folders, 'empty');
    assert.equal(plan.groups, 'dedicated');
  });

  it('names every seat exactly as the server will', () => {
    for (const kind of Object.keys(fi.KINDS)) {
      for (const workers of [1, 3]) {
        const a = answered({ kind, workers, decide: true, watch: true });
        const plan = fi.draftPlan(a);
        plan.roles[1].names[0] = 'Lit-First one';
        const request = fi.convertRequest(plan, a, 30, 'Papers');
        const server = planFleetSeats(request);
        assert.deepEqual(server.map((s) => s.name), fi.seatsOf(plan, 'Lit').map((s) => s.name), `${kind} ${workers}`);
        assert.ok(server.every((s) => s.rules.some((r) => r.includes('ask Papers.'))), 'the starter rules reach every seat, naming the leader');
        assert.ok(!JSON.stringify(request).includes('{lead}'));
      }
    }
  });

  it('letters and numbers several seats of one role as the server does', () => {
    const plan = { roles: ['Architect', 'Builder', 'PRR', 'Integrator', 'Observer', 'Poet'].map((role) => ({ role, count: 2, description: '', names: { 1: '  ' } })) };
    const names = fi.seatsOf(plan, 'Lit').map((s) => s.name);
    assert.deepEqual(planFleetSeats({ fleetName: 'Lit', engine: 'claude', roles: plan.roles.map(({ role, count }) => ({ role, count })) }).map((s) => s.name), names);
  });

  it('asks only for what the server takes', () => {
    const request = (o) => fi.convertRequest(fi.draftPlan(answered(o)), answered(o), 30, 'Papers');
    assert.deepEqual(Object.keys(request()).sort(), ['engine', 'fleetName', 'groupMode', 'keepSourceGroups', 'provision', 'roles', 'seatNames', 'sourceProjectId']);
    assert.equal(request({ keep: false }).keepSourceGroups, false);
    assert.equal('keepSourceGroups' in request({ groups: 'inherit' }), false, 'only a dedicated group asks this');
    assert.equal('roleOverlay' in request({ own: false, ask: false, wrap: false }).roles[0], false, 'no empty rule list');
    assert.equal(request({ folders: 'clone' }).provision, 'clone');
  });

  it('retries only the seats that failed, under the same names', () => {
    const a = answered({ workers: 3 });
    const plan = fi.draftPlan(a);
    plan.roles[0].names[2] = 'Lit-Night';
    const first = fi.convertRequest(plan, a, 30, 'Papers');
    const again = fi.retryRequest(first, [{ role: 'Builder', name: 'Lit-Builder-b' }, { role: 'Builder', name: 'Lit-Night' }, { role: 'PRR', name: 'Lit-PRR' }]);
    assert.deepEqual(planFleetSeats(again).map((s) => s.name), ['Lit-Builder-b', 'Lit-Night', 'Lit-PRR']);
    assert.deepEqual(again.roles[0].roleOverlay, first.roles[0].roleOverlay);
    assert.equal('names' in again.roles[0], false);
  });
});

describe('what is wrong with a plan is said before anything is created (#3695)', () => {
  /** @param {function(object): void} change @param {object} [o] @param {object} [w] @returns {string} */
  const wrong = (change, o, w) => { const a = answered(o); const plan = fi.draftPlan(a); change(plan); return fi.planErrors(plan, a, { ...WORLD, ...w }).join('\n'); };

  it('finds nothing wrong with a sound plan', () => assert.equal(wrong(() => {}), ''));

  it('checks roles, seat names, sizes and names already in use', () => {
    assert.match(wrong((p) => { p.roles[0].role = 'my role'; }), /role name "my role"/);
    assert.match(wrong((p) => { p.roles[0].role = 'x'.repeat(33); }), /1 to 32/);
    assert.match(wrong((p) => { p.roles[0].role = 'prr'; }), /PRR is listed twice/);
    assert.match(wrong((p) => { p.roles[0].names[0] = 'Night'; }), /Night: a seat's name must start with "Lit-"/);
    assert.match(wrong((p) => { p.roles[0].names[0] = 'Lit-é'; }), /letters, digits/);
    assert.match(wrong((p) => { p.roles[0].names[0] = `Lit-${'x'.repeat(61)}`; }), /up to 64/);
    assert.match(wrong((p) => { p.roles[0].names = { 0: 'Lit-Same', 1: 'Lit-same' }; }), /two seats have this name/);
    assert.match(wrong(() => {}, {}, { names: ['Papers', 'lit-prr'] }), /Lit-PRR: a project with this name already exists/);
    assert.match(wrong((p) => { p.roles.forEach((r) => { r.count = 9; }); }), /27 seats. The most in one go is 16/);
  });

  it('counts the leading project only when its name belongs to the fleet', () => {
    const one = (p) => { p.roles = [{ role: 'Builder', count: 1, description: '', names: {} }]; };
    assert.match(wrong(one), /two or more "Lit-" projects/);
    assert.equal(wrong(one, { start: 'new' }), '', 'Lit-PM is the second');
    assert.match(wrong((p) => { p.roles = []; }, { start: 'new' }, { names: ['Lit-Old'] }), /two or more/, 'a plan with no seat makes nothing');
  });

  it('checks the answers themselves', () => {
    const says = (id, o, w) => fi.stepError(id, answered(o), { ...WORLD, ...w });
    assert.match(says('goal', { goal: '  ' }), /what the fleet is for/);
    assert.match(says('start', { sourceId: '' }), /Choose the project/);
    assert.match(says('start', { sourceId: '99' }), /Choose the project/, 'a project that has gone');
    assert.match(says('start', { fleetName: 'a/b' }), /Give the fleet a name/);
    assert.match(says('start', { fleetName: 'x'.repeat(41) }), /up to 40/);
    assert.match(says('start', { start: 'new' }, { names: ['lit-pm'] }), /Lit-PM already exists/);
    assert.equal(says('start', {}), null);
    assert.equal(says('work', { goal: '' }), null, 'only its own step');
  });
});

describe('the plan Admin-PM is asked for, and the one it sends (#3695)', () => {
  const a = answered({ goal: 'Write\npapers  well', fresh: true });
  const plan = fi.draftPlan(a);
  const CODE = 'FLEET-ABC123';
  /** @param {*} body @returns {string} */
  const reply = (body) => `Here it is.\n${CODE}-BEGIN\n${typeof body === 'string' ? body : JSON.stringify(body)}\n${CODE}-END\nAnything else?`;

  it('is asked for in one line that fits, however long the plan', () => {
    const text = fi.adminMessage(plan, a, 'Papers', CODE);
    assert.ok(!text.includes('\n') && text.includes('"Write papers well"') && text.includes('Create nothing'));
    assert.ok(text.includes(JSON.stringify(fi.planJson(plan))));
    const long = { ...plan, roles: Array.from({ length: 16 }, (_, i) => ({ role: `R${i}`, count: 1, description: 'd'.repeat(1200), names: {} })) };
    const cut = fi.adminMessage(long, { ...a, goal: 'g'.repeat(1000) }, 'Papers', CODE);
    assert.ok(cut.length <= fi.MESSAGE_MAX, String(cut.length));
    JSON.parse(cut.slice(cut.indexOf('The draft: ') + 11));
  });

  it('is read back whole, even broken across terminal lines', () => {
    const text = JSON.stringify(fi.planJson(plan)).replace(/ /g, (s, i) => (i % 3 ? ' ' : '\n   '));
    const got = fi.readPlan(reply(text), CODE);
    assert.deepEqual(got.ignored, []);
    assert.deepEqual(got.plan, { ...plan, note: got.plan.note });
    assert.match(got.plan.note, /came from Admin-PM/);
  });

  it('takes the last whole plan of this interview, and never the request itself', () => {
    const mk = (role) => reply({ roles: [{ role }] });
    assert.equal(fi.readPlan(mk('One') + mk('Two') + reply('{"roles":[{'), CODE).plan.roles[0].role, 'Two');
    assert.match(fi.readPlan(fi.adminMessage(plan, a, 'Papers', CODE), CODE).error, /no finished plan/);
    assert.match(fi.readPlan(mk('One').replaceAll(CODE, 'FLEET-OLD'), CODE).error, /no finished plan/);
    assert.match(fi.readPlan(`${CODE}-BEGIN {"roles":[{"role":"One"}]}\nand`, CODE).error, /no finished plan/, 'still being written');
    for (const bad of ['', null, reply('nothing')]) assert.match(fi.readPlan(bad, CODE).error, /no finished plan/);
    assert.match(fi.readPlan(reply({ roles: [] }), CODE).error, /no roles/);
  });

  it('takes only known fields, held to the limits, and says what it left out', () => {
    const got = fi.readPlan(reply({
      roles: [{ role: 'Writer', count: 99, description: 'd'.repeat(5000), engine: 'x' }, { role: 7 }, null], folders: '/etc', groups: 'all',
      keepLeadGroups: 'yes', rules: ['r'.repeat(900), 5, ...Array(20).fill('ok')], onDemand: [{ role: 'Reader' }, { role: 'Reader', when: 'asked' }], sourceProjectId: 1, run: 'rm'
    }), CODE);
    assert.deepEqual(got.ignored, ['sourceProjectId', 'run']);
    assert.deepEqual(Object.keys(got.plan).sort(), ['folders', 'groups', 'keep', 'note', 'onDemand', 'roles', 'rules']);
    assert.deepEqual(roleNames(got.plan), ['Writer×9']);
    assert.equal(got.plan.roles[0].description.length, fi.LIMITS.description);
    assert.deepEqual([got.plan.folders, got.plan.groups, got.plan.keep], ['empty', 'none', false]);
    assert.equal(got.plan.rules.length, fi.LIMITS.rules - 1);
    assert.equal(got.plan.rules[0].length, fi.LIMITS.rule);
    assert.deepEqual(got.plan.onDemand, [{ role: 'Reader', when: 'asked' }]);
    assert.equal(fi.readPlan(reply({ roles: Array(40).fill({ role: 'A' }) }), CODE).plan.roles.length, 16);
  });

  it('is shown as text, never as markup', () => {
    const evil = '<img src=x onerror=alert(1)>"\'';
    const p = { roles: [{ role: evil, count: 1, description: evil, names: { 0: evil } }], onDemand: [{ role: evil, when: evil }], rules: [evil], folders: 'empty', groups: 'dedicated', keep: true, note: evil };
    const w = { ...WORLD, sources: [{ id: evil, name: evil }], engines: [evil], projectsDir: evil };
    const an = answered({ goal: evil, sourceId: evil, fleetName: evil, engine: evil, workers: evil });
    const html = [fi.planMarkup(p, an, w), ...fi.STEPS.map((s) => fi.questionMarkup(s.id, an, w)), fi.resultMarkup({ made: [evil], failed: [{ name: evil, message: evil }], warnings: [evil] }, evil)].join('');
    assert.ok(!html.includes('<img') && !/value="[^"]*'/.test(html) && html.includes('&lt;img'));
  });
});

// ── A small DOM ──

/** @param {string} s @returns {string} */
const plainText = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** One element, or a text node when `data` is given. */
class Node {
  /** @param {object} doc @param {string|null} tag @param {string} [data] */
  constructor(doc, tag, data) { Object.assign(this, { doc, tag, data, parentElement: null, kids: [], attrs: {}, on: [] }); }
  get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = v; }
  get className() { return this.attrs.class || ''; } set className(v) { this.attrs.class = v; }
  get type() { return this.attrs.type || ''; }
  get disabled() { return 'disabled' in this.attrs; }
  get open() { return 'open' in this.attrs; } set open(v) { if (v) this.attrs.open = ''; else delete this.attrs.open; }
  get checked() { return this.ticked === undefined ? 'checked' in this.attrs : this.ticked; }
  get value() {
    if (this.typed !== undefined) return this.typed;
    if (this.tag === 'textarea') return this.textContent;
    const o = this.tag === 'select' && (this.querySelector('[selected]') || this.querySelector('option'));
    return o ? (o.getAttribute('value') === null ? o.textContent : o.getAttribute('value')) : this.attrs.value || '';
  }
  set value(v) { this.typed = v; }
  get textContent() { return this.tag ? this.kids.map((k) => k.textContent).join('') : this.data; }
  set innerHTML(html) {
    this.kids.forEach((k) => { k.parentElement = null; }); this.kids = [];
    const stack = [this];
    for (const [, close, tag, attrs, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g)) {
      if (close) { assert.equal(stack.pop().tag, tag, 'balanced markup'); continue; }
      const n = text === undefined ? new Node(this.doc, tag) : new Node(this.doc, null, plainText(text));
      for (const [, a, v] of (attrs || '').matchAll(/([\w-]+)(?:="([^"]*)")?/g)) { assert.ok(!(a in n.attrs), `one ${a} on ${tag}`); n.attrs[a] = plainText(v || ''); }
      stack[stack.length - 1].appendChild(n);
      if (n.tag && n.tag !== 'input') stack.push(n);
    }
    assert.equal(stack.length, 1, 'balanced markup');
  }
  appendChild(n) { if (n.parentElement) n.parentElement.kids = n.parentElement.kids.filter((k) => k !== n); n.parentElement = this; this.kids.push(n); return n; }
  getAttribute(a) { return a in this.attrs ? this.attrs[a] : null; }
  hasAttribute(a) { return a in this.attrs; }
  setAttribute(a, v) { this.attrs[a] = String(v); }
  get all() { return this.kids.flatMap((k) => (k.tag ? [k, ...k.all] : [])); }
  matches(sel) {
    return [...sel.matchAll(/^([a-z]+)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)].every(([, tag, id, cls, a, v]) => (tag ? this.tag === tag : id ? this.id === id
      : cls ? this.className.split(' ').includes(cls) : this.hasAttribute(a) && (v === undefined || this.attrs[a] === v)));
  }
  closest(sel) { for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n; return null; }
  contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
  querySelectorAll(sel) { const parts = sel.split(' '); const last = parts.pop(); return this.all.filter((n) => n.matches(last) && parts.every((p) => n.closest(p))); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn) { this.on.push({ type, fn }); }
  focus() { this.doc.activeElement = this; }
  click() { if (this.disabled) return; this.focus(); this.doc.send(this, 'click'); }
}

/**
 * The wizard's place for the interview, on a page with the Admin-PM chat.
 * @param {object} [o]
 * @param {function(string, object|null): object|null} [o.answer] - `{status, body}` for an address and body
 * @param {boolean} [o.signedIn]
 * @param {boolean} [o.help] - Whether the page has the Help window
 * @returns {object}
 */
function page(o = {}) {
  const doc = { activeElement: null, on: [], createElement: (t) => new Node(doc, t), addEventListener: Node.prototype.addEventListener };
  doc.body = new Node(doc, 'body');
  doc.getElementById = (id) => doc.body.querySelector(`#${id}`);
  doc.querySelectorAll = (s) => doc.body.querySelectorAll(s);
  doc.send = (target, type) => { const up = []; for (let n = target; n; n = n.parentElement) up.push(n); [...up, doc].forEach((n) => n.on.filter((l) => l.type === type).forEach((l) => l.fn({ type, target }))); };
  doc.body.innerHTML = '<button id="masterToggle" aria-expanded="false">Admin</button><ul id="masterChatStream"></ul><div id="place"></div><div id="place2"></div>';
  const $ = (s) => doc.body.querySelector(s);
  $('#masterToggle').addEventListener('click', () => { $('#masterToggle').setAttribute('aria-expanded', 'true'); if (!o.noChat) $('#masterToggle').parentElement.appendChild(doc.createElement('textarea')).id = 'masterChatInput'; });
  const calls = [];
  const gets = [];
  const fetch = async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (opts.method === 'GET') gets.push(url); else calls.push({ url, method: opts.method, body: JSON.parse(opts.body), headers: opts.headers });
    let a = o.answer && await o.answer(url, body);
    if (!a && url === '/api/auth/me') a = { body: { authenticated: o.signedIn !== false } };
    if (!a && url === '/api/config') a = { body: { projectsDir: '/work' } };
    if (!a && url === '/api/projects') a = { status: 201, body: { id: 77 } };
    if (!a && url === '/api/v6/fleets/convert') a = { status: 201, body: { seats: planFleetSeats(body).map((s) => ({ name: s.name })), failed: [], warnings: [] } };
    a = a || (opts.method === 'GET' ? { status: 404 } : { body: {} });
    return { ok: (a.status || 200) < 300, status: a.status || 200, json: async () => { if (!a.body) throw new Error('no JSON'); return a.body; } };
  };
  const told = [];
  const waiting = [];
  const win = { tcCsrfToken: () => 'csrf-1', tcOperatorProofHeaders: async (get) => { await get('/api/auth/me'); return { 'Content-Type': 'application/json', 'X-Proof': '1' }; }, ...(o.help ? { tcOpenHelp: (c) => told.push(['help', c]) } : {}) };
  const hooks = { sources: [{ seatId: '30', role: 'Papers' }], names: ['Papers', 'Other'], engines: ['claude', 'codex'], onCreated: (n) => told.push(['created', n]), onManual: (f) => told.push(['manual', f]) };
  const interview = fi.createInterview(doc, { win, fetch, code: () => 'FLEET-T', later: (fn) => waiting.push(fn) });
  interview.mount($('#place'), hooks);
  const p = {
    doc, $, calls, gets, told, hooks, interview,
    settle: async () => { for (let i = 0; i < 60; i++) { await null; if (waiting.length && i > 40) waiting.shift()(); } },
    text: () => $('.fi').textContent.replace(/\s+/g, ' '),
    press: async (sel) => { assert.ok($(sel), `${sel} is there`); assert.ok(!$(sel).disabled, `${sel} can be pressed`); $(sel).click(); await p.settle(); },
    fill: async (sel, v) => { const n = $(sel); if (typeof v === 'boolean') n.ticked = v; else n.value = v; doc.send(n, 'input'); doc.send(n, 'change'); await p.settle(); },
    /** Answer everything and stop at the plan. */
    toPlan: async (more = {}) => {
      await p.press('#v6fi-begin'); await p.fill('#v6fi-goal', 'Write papers'); await p.press('#v6fi-next');
      if (more.start === 'new') { await p.fill('#v6fi-start-new', 'new'); } else await p.fill('#v6fi-sourceId', '30');
      await p.fill('#v6fi-fleetName', 'Lit'); await p.press('#v6fi-next'); await p.press('#v6fi-next');
      if (more.fresh) await p.fill('#v6fi-fresh', true);
      await p.press('#v6fi-next'); await p.press('#v6fi-next'); await p.press('#v6fi-next');
    }
  };
  return p;
}

describe('the interview on the page (#3695)', () => {
  it('is one button until asked, and asks one question at a time', async () => {
    const p = page();
    assert.match(p.text(), /Ask Admin-PM to help set up this fleet.*Nothing is created until you confirm/);
    assert.deepEqual(p.gets, [], 'nothing is read before it is opened');
    await p.press('#v6fi-begin');
    assert.equal(p.doc.activeElement.id, 'v6fiTitle');
    assert.match(p.text(), /Question 1 of 6/);
    await p.press('#v6fi-next');
    assert.match(p.$('[role="alert"]').textContent, /what the fleet is for/);
    assert.equal(p.doc.activeElement.id, 'v6fi-next', 'the focus stays where it was');
    await p.fill('#v6fi-goal', 'Write papers'); await p.press('#v6fi-next');
    assert.match(p.text(), /Question 2 of 6/);
    await p.press('#v6fi-back');
    assert.equal(p.$('#v6fi-goal').value, 'Write papers', 'going back keeps the answer');
    await p.press('#v6fi-cancel');
    assert.equal(p.doc.activeElement.id, 'v6fi-begin');
    await p.press('#v6fi-begin');
    assert.equal(p.$('#v6fi-goal').value, '', 'cancelling forgets it');
  });

  it('keeps what was typed when the wizard redraws around it', async () => {
    const p = page();
    await p.press('#v6fi-begin');
    const box = p.$('#v6fi-goal'); box.value = 'Half a sen'; p.doc.send(box, 'input');
    p.interview.mount(p.$('#place2'), p.hooks);
    assert.equal(p.$('#place2 #v6fi-goal'), box, 'the same box, moved');
    assert.equal(p.$('#place .fi'), null);
    await p.press('#v6fi-cancel'); await p.toPlan({ fresh: true }); await p.press('#v6fi-ask');
    const lost = p.$('.fi').all.filter((n) => ['button', 'input', 'select', 'textarea', 'h3'].includes(n.tag) && !n.id.startsWith('v6'));
    assert.deepEqual(lost.map((n) => n.id || n.tag), [], 'the shell gives the focus back only to ids that start with v6');
  });

  it('creates the confirmed plan once, then sets up the leading project', async () => {
    const p = page();
    await p.toPlan({ fresh: true });
    assert.deepEqual(p.calls, [], 'nothing was written on the way to the plan');
    const does = p.$('#v6fi-does').textContent;
    assert.match(does, /Create 4 seats on claude, each a git worktree of Papers, in \/work\./);
    assert.match(does, /shared group Lit-Shared for Papers and every seat, and add the seats to Papers's groups/);
    assert.match(does, /Start no session/);
    p.$('#v6fi-confirm').click(); p.$('#v6fi-confirm').click();
    await p.settle();
    assert.deepEqual(p.calls.map((c) => `${c.method} ${c.url}`), ['POST /api/v6/fleets/convert', 'POST /api/tc/fleet/coordinator', 'PATCH /api/projects/Papers', 'POST /api/session-rules']);
    assert.equal(p.calls[0].body.sourceProjectId, 30);
    assert.deepEqual(p.calls[1].body, { projectId: 30, enabled: true });
    assert.deepEqual(p.calls[2].body, { medusaEnabled: true });
    assert.equal(p.calls[3].body.kind, 'startup');
    assert.match(p.calls[3].body.content, /Fresh reader/);
    assert.ok(p.calls.every((c) => c.headers['X-Proof'] === '1' && c.headers['X-CSRF-Token'] === 'csrf-1'), 'each write carries the page\'s own proof');
    assert.match(p.text(), /Your fleet is ready.*Lit-Builder-a.*Lit-Integrator/);
    assert.deepEqual(p.told, [['created', null]], 'the sidebar is refreshed');
    await p.press('#v6fi-open');
    assert.deepEqual(p.told[1], ['created', 'Papers']);
    assert.ok(p.$('#v6fi-begin'), 'and the interview is folded up');
  });

  it('leaves the leading project alone when it is not to coordinate', async () => {
    const p = page();
    await p.press('#v6fi-begin'); await p.fill('#v6fi-goal', 'x'); await p.press('#v6fi-next');
    await p.fill('#v6fi-sourceId', '30'); await p.fill('#v6fi-fleetName', ' Lit '); await p.fill('#v6fi-coordinator', false);
    for (let i = 0; i < 5; i++) await p.press('#v6fi-next');
    await p.press('#v6fi-confirm');
    assert.deepEqual(p.calls.map((c) => c.url), ['/api/v6/fleets/convert']);
    assert.equal(p.calls[0].body.fleetName, 'Lit');
  });

  it('makes a new leading project first, and never a second one on another try', async () => {
    let refuse = true;
    const p = page({ answer: (url) => (url === '/api/v6/fleets/convert' && refuse ? { status: 409, body: { error: 'the disk is full' } } : null) });
    await p.toPlan({ start: 'new' });
    assert.match(p.$('#v6fi-does').textContent, /Create the project Lit-PM/);
    assert.equal(p.$('#v6fi-manual'), null, 'the form needs a project that exists');
    await p.press('#v6fi-confirm');
    assert.match(p.$('[role="alert"]').textContent, /Nothing was created: the disk is full\. Lit-PM was created and is empty; trying again uses it/);
    refuse = false;
    p.hooks.names.push('Lit-PM');
    await p.press('#v6fi-confirm');
    assert.deepEqual(p.calls.filter((c) => c.url === '/api/projects').map((c) => c.body), [{ name: 'Lit-PM', engine: 'claude' }]);
    assert.equal(p.calls[2].body.sourceProjectId, 77);
    assert.equal(p.calls[2].body.provision, 'empty');
    assert.match(p.text(), /Created ?Lit-PM ?Lit-Builder-a/);
  });

  it('stops when the new project is refused', async () => {
    const p = page({ answer: (url) => (url === '/api/projects' ? { status: 400, body: { error: 'no such engine' } } : null) });
    await p.toPlan({ start: 'new' });
    await p.press('#v6fi-confirm');
    assert.match(p.$('[role="alert"]').textContent, /Nothing was created: no such engine/);
    assert.equal(p.calls.length, 1);
  });

  it('says what was not made, and tries only that again', async () => {
    let calls = 0;
    const p = page({ answer: (url) => {
      if (url === '/api/tc/fleet/coordinator') return { status: 403, body: { error: 'not allowed' } };
      if (url !== '/api/v6/fleets/convert' || calls++) return null;
      return { status: 207, body: { seats: [{ name: 'Lit-Builder-a' }], failed: [{ role: 'Builder', name: 'Lit-Builder-b', message: 'git said no' }], warnings: ['the group was not made'] } };
    } });
    await p.toPlan();
    await p.press('#v6fi-confirm');
    assert.match(p.text(), /Some of it was not done.*Lit-Builder-b: git said no.*the group was not made.*letting Papers coordinate: not allowed/);
    await p.press('#v6fi-retry');
    assert.deepEqual(planFleetSeats(p.calls.filter((c) => c.url === '/api/v6/fleets/convert')[1].body).map((s) => s.name), ['Lit-Builder-b']);
    assert.equal(p.calls.filter((c) => c.url === '/api/tc/fleet/coordinator').length, 1, 'the leading project is set up once');
    assert.match(p.text(), /Created ?Lit-Builder-a ?Lit-Builder-b/);
    assert.equal(p.$('#v6fi-retry'), null);
  });

  it('does not claim nothing was made when no answer came back', async () => {
    const p = page({ answer: (url) => { if (url === '/api/v6/fleets/convert') throw new Error('gone'); return null; } });
    await p.toPlan();
    await p.press('#v6fi-confirm');
    assert.match(p.$('[role="alert"]').textContent, /some seats may exist.*Check the sidebar/);
  });

  it('will not create without a sign-in, and offers the form instead', async () => {
    const p = page({ signedIn: false });
    await p.toPlan();
    assert.ok(p.$('#v6fi-confirm').disabled);
    assert.match(p.text(), /only for a signed-in operator/);
    await p.fill('#v6fi-seat-0-1', 'Lit-Night');
    await p.press('#v6fi-manual');
    const [, form] = p.told[0];
    assert.deepEqual([form.sourceId, form.fleetName, form.groupMode, form.coordinator, form.renameSource], ['30', 'Lit', 'dedicated', true, false]);
    assert.deepEqual(form.customRoles.map((r) => [r.name, r.count]), [['Builder', 2], ['PRR', 1], ['Integrator', 1]]);
    assert.deepEqual(form.seatNames, { 'Lit-Builder-2': 'Lit-Night' });
    assert.match(form.customRoles[0].description, /ask Papers\./, 'the rules go along');
    assert.deepEqual(p.calls, []);
  });

  it('lets every part of the plan be changed, and says at once what is wrong', async () => {
    const p = page();
    await p.toPlan({ fresh: true });
    await p.fill('#v6fi-count-0', '3');
    assert.ok(p.$('#v6fi-seat-0-2'));
    await p.fill('#v6fi-seat-0-0', 'Lit-Builder-a');
    await p.fill('#v6fi-role-0', 'Writer');
    assert.equal(p.$('#v6fi-seat-0-0').value, 'Lit-Writer-1', 'unchanged seat names follow the role');
    await p.fill('#v6fi-seat-0-0', 'Night');
    assert.ok(p.$('#v6fi-confirm').disabled);
    assert.match(p.$('[role="alert"]').textContent, /must start with "Lit-"/);
    await p.fill('#v6fi-seat-0-0', '');
    await p.press('#v6fi-remove-1');
    await p.press('#v6fi-drop-onDemand-0');
    await p.press('#v6fi-drop-rules-0');
    await p.press('#v6fi-add');
    assert.equal(p.doc.activeElement.id, 'v6fi-role-2');
    await p.fill('#v6fi-role-2', 'Artist');
    await p.press('#v6fi-confirm');
    const body = p.calls[0].body;
    assert.deepEqual(body.roles.map((r) => [r.role, r.count, r.roleOverlay.length]), [['Writer', 3, 2], ['Integrator', 1, 2], ['Artist', 1, 2]]);
    assert.deepEqual(body.seatNames, {});
    assert.ok(!p.calls.some((c) => c.url === '/api/session-rules'), 'no on-demand role, no rule about them');
  });

  it('does not replace a button between the press and the click', async () => {
    const p = page();
    await p.toPlan();
    const button = p.$('#v6fi-confirm');
    p.doc.send(button, 'pointerdown');
    const box = p.$('#v6fi-desc-0'); box.value = 'Drafts.'; p.doc.send(box, 'change');
    await p.settle();
    assert.equal(p.$('#v6fi-confirm'), button, 'still the button that was pressed');
    button.click(); await p.settle();
    assert.equal(p.calls[0].body.roles[0].description, 'Drafts.');
  });

  it('lets the focus reach the next field before it redraws', async () => {
    const p = page();
    await p.toPlan();
    const box = p.$('#v6fi-role-0'); const next = p.$('#v6fi-count-0');
    box.value = 'Poet'; p.doc.send(box, 'change');
    next.focus(); await p.settle();
    assert.equal(p.doc.activeElement.id, 'v6fi-count-0');
    assert.ok(p.doc.activeElement !== next && p.$('.fi').contains(p.doc.activeElement), 'the redrawn field has it');
    p.doc.send(p.$('.fi'), 'pointerdown'); const role = p.$('#v6fi-role-0'); role.value = 'Bard'; p.doc.send(role, 'change');
    p.doc.send(p.doc.body, 'pointerup'); await p.settle();
    assert.equal(p.$('#v6fi-seat-0-0').value, 'Lit-Bard-1', 'a release beside any button redraws too');
  });

  it('quotes the manual where it covers the question, from either help route', async () => {
    const hit = { citation: 'tc-cli-reference#fleet-coordinator-decider', heading: 'Fleet Coordinator', text: '### Fleet Coordinator\nIt `may` add [seats](x.md). <b>' };
    const p = page({ answer: (url) => (url.startsWith('/api/v6/kb/search') ? { body: { results: [{ citation: 'other#x', heading: 'No', text: 'no' }, hit] } } : null) });
    await p.press('#v6fi-begin'); await p.fill('#v6fi-goal', 'x'); await p.press('#v6fi-next');
    assert.ok(p.gets.some((u) => u.startsWith('/api/v6/help/search')), 'the newer route is asked first');
    assert.match(p.$('#v6fi-passage').textContent, /From the TangleClaw manual: Fleet CoordinatorIt may add seats\. <b>$/);
    await p.fill('#v6fi-sourceId', '30'); await p.fill('#v6fi-fleetName', 'Lit'); await p.press('#v6fi-next');
    assert.equal(p.$('#v6fi-passage').textContent, '', 'a passage that does not fit is not shown');
    const seen = p.gets.length; await p.press('#v6fi-back');
    assert.equal(p.gets.length, seen, 'asked once');
    const q = page({ help: true, answer: (url) => (url.startsWith('/api/v6/help/search') ? { body: { results: [hit] } } : null) });
    await q.press('#v6fi-begin'); await q.fill('#v6fi-goal', 'x'); await q.press('#v6fi-next');
    assert.ok(!q.gets.some((u) => u.includes('/kb/')));
    await q.press('[data-fi-help]');
    assert.deepEqual(q.told, [['help', hit.citation]]);
  });

  it('hands the answers to Admin-PM for the person to send, and takes its plan back', async () => {
    const p = page();
    await p.toPlan();
    await p.press('#v6fi-ask');
    assert.equal(p.$('#masterToggle').getAttribute('aria-expanded'), 'true');
    const box = p.$('#masterChatInput');
    assert.match(box.value, /set up a fleet named "Lit".*FLEET-T-BEGIN/);
    assert.equal(p.doc.activeElement, box);
    assert.deepEqual(p.calls, [], 'the person sends it, not the page');
    await p.press('#v6fi-ask');
    assert.match(p.$('[role="alert"]').textContent, /already text in Admin-PM's message box/);
    await p.press('#v6fi-fetch');
    assert.match(p.$('[role="alert"]').textContent, /no finished plan/);
    p.$('#masterChatStream').innerHTML = '<li class="is-user">FLEET-T-BEGIN {"roles":[{"role":"Mine"}]} FLEET-T-END</li><li class="x is-assistant">FLEET-T-BEGIN\n{"roles":[{"role":"Poet",\n"count":2}],"folders":"clone","extra":1}</li><li class="x is-assistant">FLEET-T-END</li>';
    await p.press('#v6fi-fetch');
    assert.match(p.text(), /Read it before you confirm.*Not used from Admin-PM's plan: extra/);
    assert.equal(p.$('#v6fi-seat-0-1').value, 'Lit-Poet-2');
    assert.deepEqual(p.calls, [], 'and it is still only a plan');
    await p.fill('#v6fi-paste', 'FLEET-T-BEGIN {"roles":[{"role":"Bard","count":2}]} FLEET-T-END');
    await p.press('#v6fi-fetch');
    assert.equal(p.$('#v6fi-role-0').value, 'Bard', 'a pasted reply goes first');
  });

  it('gives a new project empty folders whatever Admin-PM says', async () => {
    const p = page();
    await p.toPlan({ start: 'new' });
    await p.press('#v6fi-ask');
    await p.fill('#v6fi-paste', 'FLEET-T-BEGIN {"roles":[{"role":"Bard"}],"folders":"worktree"} FLEET-T-END');
    await p.press('#v6fi-fetch');
    await p.press('#v6fi-confirm');
    assert.equal(p.calls[1].body.provision, 'empty');
  });

  it('says so when the page has no Admin-PM chat', async () => {
    const p = page({ noChat: true });
    await p.toPlan();
    await p.press('#v6fi-ask');
    assert.match(p.$('[role="alert"]').textContent, /did not open/);
  });
});

describe('the interview in the wizard (#3695)', () => {
  /** @returns {Promise<object>} A real shell with its wizard open. */
  async function wizard() {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('');
    const mounts = [];
    win.tcMountFleetInterview = (place, hooks) => mounts.push({ place, hooks });
    const projects = [{ id: 10, name: 'TC-Lane-A' }, { id: 11, name: 'TC-Lane-B' }, { id: 30, name: 'Papers' }];
    let shell = null; const pending = []; const made = [];
    const ctl = G.tcV6CreateLiveController({ getShell: () => shell, api: async (url) => (url === '/api/projects' ? { projects } : null), apiMutate: async () => null });
    shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (r) => pending.push(ctl.handleRoute(r)), onFleetCreated: (n) => { made.push(n); pending.push(ctl.fleetCreated(n)); } });
    const settle = async () => { while (pending.length) await pending.shift(); };
    pending.push(ctl.handleRoute(shell.getRoute()));
    win.location.hash = '#/projects/tc-lane'; await settle();
    const press = async (id) => { doc.getElementById(id).dispatch('click'); await settle(); };
    await press('v6WorkspaceMode-wizard');
    return { doc, root, mounts, projects, made, press, settle, win };
  }

  it('is offered for a new fleet and for a conversion, with the forms still there', async () => {
    const w = await wizard();
    for (const [tab, there] of [['templates', true], ['convert', true], ['standalone', false]]) {
      await w.press(`v6WizardTab-${tab}`);
      assert.match(w.root.innerHTML, new RegExp(`v6WizardTab-${tab}"[^>]*aria-pressed="true"`));
      assert.equal(w.root.innerHTML.includes('id="v6FleetInterview"'), there, tab);
    }
    await w.press('v6WizardTab-convert');
    assert.ok(w.root.innerHTML.includes('id="v6WizardConvertForm"'));
    const { hooks } = w.mounts[w.mounts.length - 1];
    assert.deepEqual(JSON.parse(JSON.stringify(hooks.sources.map((s) => [String(s.seatId), s.role]))), [['30', 'Papers']]);
    assert.deepEqual([...hooks.names].sort(), ['Papers', 'TC-Lane-A', 'TC-Lane-B']);
    assert.ok(hooks.engines.includes('claude'));
  });

  it('moves a plan into the Convert to Fleet form', async () => {
    const w = await wizard();
    const plan = fi.draftPlan(answered());
    plan.roles[0].names[1] = 'Lit-Night';
    w.mounts[w.mounts.length - 1].hooks.onManual(fi.manualForm(plan, answered(), 'Papers'));
    await w.settle();
    const html = w.root.innerHTML;
    assert.match(html, /id="v6WizardConvertForm"/);
    assert.match(html, /id="v6WizardConvertFleetName"[^>]*value="Lit"|value="Lit"[^>]*id="v6WizardConvertFleetName"/);
    for (const name of ['Lit-Builder-1', 'Lit-Night', 'Lit-PRR', 'Lit-Integrator']) assert.ok(html.includes(name), name);
  });

  it('shows the new fleet in the sidebar, and goes to the leading project when asked', async () => {
    const w = await wizard();
    w.projects.push({ id: 40, name: 'Lit-Builder-a' }, { id: 41, name: 'Lit-Builder-b' });
    const { hooks } = w.mounts[w.mounts.length - 1];
    hooks.onCreated(null); await w.settle();
    assert.match(w.root.innerHTML, /Lit-Builder-a/);
    assert.match(w.root.innerHTML, /id="v6FleetInterview"/, 'still in the wizard');
    hooks.onCreated('Papers'); await w.settle();
    assert.match(w.win.location.hash, /30/);
  });

  it('is loaded by the page and kept fresh by the worker', () => {
    assert.ok(INDEX.indexOf('/fleet-interview.js') > 0 && INDEX.indexOf('/fleet-interview.js') < INDEX.indexOf('src="/ui.js"'));
    assert.ok(INDEX.includes('href="/fleet-interview.css"'));
    const worker = vm.createContext({ self: { addEventListener() {} } });
    vm.runInContext(SW, worker);
    for (const f of ['js', 'css']) assert.equal(vm.runInContext(`NETWORK_FIRST_PATHS.has('/fleet-interview.${f}')`, worker), true, f);
    const told = [];
    const hook = new Function('v6Live', `return { ${liftDeclaration(UI, 'onFleetCreated(')} }`)({ fleetCreated: (n) => told.push(n) });
    hook.onFleetCreated('Lit');
    assert.deepEqual(told, ['Lit']);
  });
});
