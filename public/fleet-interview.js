/*
 * The guided interview in the New Fleet / Convert to Fleet wizard (#3695).
 *
 * A few short questions become one plan: roles, folders, shared group and
 * starter rules. The person reads and edits the plan, then confirms once, and
 * only then is anything created, through `POST /api/v6/fleets/convert`
 * (#3742).
 *
 * The questions and the first plan need no agent, so this works with Admin-PM
 * stopped. "Ask Admin-PM" hands the answers to the real Admin-PM chat, where
 * it can ask more and send back a plan. That plan is text from an agent: it is
 * read by `readPlan`, which takes only the fields named there, and it goes
 * through the same preview and the same single confirmation.
 *
 * Help passages come from `/api/v6/help/search` (#3485) or, on a server
 * without it, `/api/v6/kb/search`. Without either, the questions stand alone.
 */
(function (global) {
  'use strict';

  /** Limits the server holds too (`lib/fleet-provisioner.js`), so a refusal is seen before confirming. */
  const LIMITS = Object.freeze({ seats: 16, perRole: 9, roleName: 32, seatName: 64, description: 1200, rule: 600, rules: 8, goal: 1000 });
  /** Roles whose seats the server letters (`-a`); any other role's are numbered (`-1`). */
  const LETTERED = Object.freeze(['Architect', 'Builder', 'PRR', 'Integrator', 'Observer']);
  const FOLDERS = Object.freeze(['worktree', 'clone', 'empty']);
  const GROUPS = Object.freeze(['dedicated', 'inherit', 'none']);
  /** The longest message `POST /api/master/command` takes. */
  const MESSAGE_MAX = 4096;
  const NAME = /^[A-Za-z0-9_-]+$/;
  const SEAT_NAME = /^[A-Za-z0-9 _-]+$/;

  /** What each kind of work calls its roles, and what each role owns. */
  const KINDS = Object.freeze({
    software: {
      label: 'Software', worker: ['Builder', 'Builds one assigned change at a time, with its tests, and hands it over for review.'],
      reviewer: ['PRR', 'Reviews each finished change before it is merged. Reports problems and does not fix them.'],
      combiner: ['Integrator', 'Merges reviewed changes in order and keeps the main branch working. Does not build features.'],
      decider: ['Architect', 'Decides how the parts fit together and answers design questions. Does not build.'],
      watcher: ['Observer', 'Watches how the work goes and writes down what should change. Does not assign work.']
    },
    writing: {
      label: 'Writing or research', worker: ['Writer', 'Researches and drafts one assigned piece at a time and names its sources.'],
      reviewer: ['Editor', 'Checks each draft for errors, gaps and unsupported claims. Sends it back rather than rewriting it.'],
      combiner: ['Compiler', 'Brings finished pieces together into one document with one voice. Does not write new pieces.'],
      decider: ['Planner', 'Decides the outline and what each piece must cover. Does not draft.'],
      watcher: ['Observer', 'Watches how the work goes and writes down what should change. Does not assign work.']
    },
    operations: {
      label: 'Operations', worker: ['Runner', 'Carries out one assigned task at a time by its written steps and records the result.'],
      reviewer: ['Checker', 'Checks each finished task against what was asked. Reports problems and does not fix them.'],
      combiner: ['Scheduler', 'Orders tasks that touch the same system so that two never run at once. Does not carry them out.'],
      decider: ['Planner', 'Decides how a new kind of task is done and writes its steps. Does not carry it out.'],
      watcher: ['Observer', 'Watches how the work goes and writes down what should change. Does not assign work.']
    },
    other: {
      label: 'Something else', worker: ['Worker', 'Does one assigned piece of work at a time and hands it over for review.'],
      reviewer: ['Reviewer', 'Checks each finished piece. Reports problems and does not fix them.'],
      combiner: ['Integrator', 'Brings finished pieces together. Does not make new ones.'],
      decider: ['Planner', 'Decides how the work is split and answers questions about it. Does not do the work.'],
      watcher: ['Observer', 'Watches how the work goes and writes down what should change. Does not assign work.']
    }
  });

  /** The starter rules on offer. `{lead}` becomes the coordinator's name. */
  const RULES = Object.freeze({
    own: ['Work only in your own folder', 'Change files only in your own project folder. If something in another seat\'s folder must change, ask {lead}.'],
    ask: ['Ask instead of guessing', 'When the task is unclear, blocked, or needs a decision you were not given, stop and ask {lead}. Say what you need and what you suggest.'],
    wrap: ['Leave a clean handover', 'Before you finish a session, save your work, write down what is done and what is next, and then wrap.']
  });

  /** The questions, in order. `help` lists the only passages a question may quote, best first. */
  const STEPS = Object.freeze([
    { id: 'goal', title: 'What should this fleet get done?' },
    { id: 'start', title: 'Which project leads it?', help: ['help-fleets-and-roles#fleet-coordinators', 'tc-cli-reference#fleet-coordinator-decider'], query: 'fleet coordinator' },
    { id: 'work', title: 'Who does the work?', help: ['help-fleets-and-roles#fleets-and-roles'], query: 'fleets and roles' },
    { id: 'check', title: 'Who checks it?', help: ['help-fleets-and-roles#reviewer-roles-and-release-leases'], query: 'reviewer role' },
    { id: 'folders', title: 'What does each seat work in?' },
    { id: 'rules', title: 'How do they share, and what are the ground rules?', help: ['help-fleets-and-roles#groups-and-shared-documents', 'user-guide#project-groups-and-shared-documents'], query: 'project groups shared documents' }
  ]);

  /** @returns {object} The answers an interview starts from. */
  function startingAnswers() {
    return {
      goal: '', kind: 'software', start: 'existing', sourceId: '', fleetName: '', engine: 'claude', workers: 2, review: 'steady',
      fresh: false, decide: false, watch: false, folders: 'worktree', groups: 'dedicated', keep: true, coordinator: true, own: true, ask: true, wrap: true
    };
  }

  /** @param {*} text @returns {string} Text safe in HTML and in a quoted attribute. */
  function esc(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /**
   * The project that leads the fleet, as it will be named.
   * @param {object} answers
   * @param {Array<{id: string, name: string}>} sources
   * @returns {string|null} Null while an existing project has not been chosen.
   */
  function leadName(answers, sources) {
    if (answers.start === 'new') return answers.fleetName ? `${answers.fleetName}-PM` : null;
    const found = sources.find((s) => String(s.id) === String(answers.sourceId));
    return found ? found.name : null;
  }

  /**
   * The first plan, from the answers alone.
   * @param {object} answers - See {@link startingAnswers}
   * @returns {{roles: Array<{role: string, count: number, description: string, names: Object<number, string>}>,
   *   onDemand: Array<{role: string, when: string}>, folders: string, groups: string, keep: boolean, rules: string[], note: string}}
   */
  function draftPlan(answers) {
    const kind = KINDS[answers.kind] || KINDS.other;
    const roles = [];
    const add = (entry, count) => roles.push({ role: entry[0], count, description: entry[1], names: {} });
    const workers = Math.max(1, Math.min(LIMITS.perRole, Number(answers.workers) || 1));
    if (answers.decide) add(kind.decider, 1);
    add(kind.worker, workers);
    if (answers.review === 'steady') add(kind.reviewer, 1);
    if (workers > 1) add(kind.combiner, 1);
    if (answers.watch) add(kind.watcher, 1);
    const onDemand = [];
    if (answers.review === 'sometimes') onDemand.push({ role: kind.reviewer[0], when: 'a finished piece needs checking' });
    if (answers.fresh) onDemand.push({ role: 'Fresh reader', when: 'something must make sense to a person seeing it for the first time' });
    return {
      roles, onDemand, folders: answers.start === 'new' ? 'empty' : answers.folders,
      groups: answers.start === 'new' && answers.groups === 'inherit' ? 'dedicated' : answers.groups, keep: Boolean(answers.keep),
      rules: Object.keys(RULES).filter((k) => answers[k]).map((k) => RULES[k][1]), note: ''
    };
  }

  /**
   * Every seat a plan makes, named exactly as the server will name it
   * (`planFleetSeats`), with the person's own names in place of the defaults.
   * @param {object} plan
   * @param {string} fleetName
   * @returns {Array<{at: number, role: string, index: number, defaultName: string, name: string}>} `at` is the role's row
   */
  function seatsOf(plan, fleetName) {
    return plan.roles.flatMap((r, at) => Array.from({ length: r.count }, (_, i) => {
      const suffix = r.count === 1 ? '' : `-${LETTERED.includes(r.role) ? String.fromCharCode(97 + i) : i + 1}`;
      const defaultName = `${fleetName}-${r.role}${suffix}`;
      return { at, role: r.role, index: i, defaultName, name: (r.names[i] || '').trim() || defaultName };
    }));
  }

  /**
   * What is wrong with the answers a step asks for.
   * @param {string} id - A step's id
   * @param {object} answers
   * @param {{sources: Array<object>, names: string[]}} world
   * @returns {string|null}
   */
  function stepError(id, answers, world) {
    if (id === 'goal' && !answers.goal.trim()) return 'Say in a sentence or two what the fleet is for.';
    if (id !== 'start') return null;
    if (answers.start === 'existing' && !leadName(answers, world.sources)) return 'Choose the project that will lead the fleet.';
    if (!SEAT_NAME.test(answers.fleetName) || answers.fleetName.length > 40) return 'Give the fleet a name of up to 40 letters, digits, spaces, dashes or underscores.';
    const lead = leadName(answers, world.sources);
    if (answers.start === 'new' && world.names.some((n) => n.toLowerCase() === lead.toLowerCase())) return `A project named ${lead} already exists. Choose it above, or use another fleet name.`;
    return null;
  }

  /**
   * Everything that would make the server refuse a plan, found before
   * anything is created.
   * @param {object} plan
   * @param {object} answers
   * @param {{sources: Array<object>, names: string[]}} world
   * @returns {string[]}
   */
  function planErrors(plan, answers, world) {
    const errors = ['goal', 'start'].map((id) => stepError(id, answers, world)).filter(Boolean);
    if (errors.length) return errors;
    const prefix = `${answers.fleetName}-`;
    const seen = new Set();
    for (const r of plan.roles) {
      if (!NAME.test(r.role) || r.role.length > LIMITS.roleName) errors.push(`The role name "${r.role}" needs 1 to ${LIMITS.roleName} letters, digits, dashes or underscores.`);
      else if (seen.has(r.role.toLowerCase())) errors.push(`The role ${r.role} is listed twice.`);
      seen.add(r.role.toLowerCase());
    }
    const existing = new Set(world.names.map((n) => n.toLowerCase()));
    const lead = leadName(answers, world.sources);
    if (answers.start === 'new') existing.add(lead.toLowerCase());
    const taken = new Set();
    const seats = seatsOf(plan, answers.fleetName);
    for (const { name } of seats) {
      const key = name.toLowerCase();
      if (!name.startsWith(prefix) || name.length === prefix.length) errors.push(`${name}: a seat's name must start with "${prefix}".`);
      else if (!SEAT_NAME.test(name) || name.length > LIMITS.seatName) errors.push(`${name}: use up to ${LIMITS.seatName} letters, digits, spaces, dashes and underscores.`);
      else if (existing.has(key)) errors.push(`${name}: a project with this name already exists.`);
      else if (taken.has(key)) errors.push(`${name}: two seats have this name.`);
      taken.add(key);
    }
    if (seats.length > LIMITS.seats) errors.push(`The plan has ${seats.length} seats. The most in one go is ${LIMITS.seats}.`);
    const members = [...existing].filter((n) => n.startsWith(prefix.toLowerCase())).length + seats.length;
    if (!seats.length || members < 2) errors.push(`A fleet needs two or more "${prefix}" projects. Add a role or a seat, or start from a new project.`);
    return errors;
  }

  /**
   * The body of `POST /api/v6/fleets/convert` for a plan.
   * @param {object} plan
   * @param {object} answers
   * @param {number} sourceProjectId
   * @param {string} lead - The leading project's name, for the rules
   * @returns {object}
   */
  function convertRequest(plan, answers, sourceProjectId, lead) {
    const overlay = plan.rules.map((r) => r.replace(/\{lead\}/g, lead));
    const seatNames = Object.fromEntries(seatsOf(plan, answers.fleetName).filter((s) => s.name !== s.defaultName).map((s) => [s.defaultName, s.name]));
    const request = {
      sourceProjectId, fleetName: answers.fleetName, engine: answers.engine, provision: plan.folders, groupMode: plan.groups,
      roles: plan.roles.map((r) => ({ role: r.role, count: r.count, ...(r.description.trim() ? { description: r.description.trim() } : {}), ...(overlay.length ? { roleOverlay: overlay } : {}) })),
      seatNames
    };
    if (plan.groups === 'dedicated') request.keepSourceGroups = plan.keep;
    return request;
  }

  /**
   * A second request for only the seats that were not made.
   * @param {object} request - The first one
   * @param {Array<{role: string, name: string}>} failed
   * @returns {object}
   */
  function retryRequest(request, failed) {
    const roles = request.roles.map((r) => ({ ...r, names: failed.filter((f) => f.role === r.role).map((f) => f.name) })).filter((r) => r.names.length);
    const plan = { roles: roles.map((r) => ({ role: r.role, count: r.names.length, names: { ...r.names } })) };
    const seatNames = Object.fromEntries(seatsOf(plan, request.fleetName).filter((s) => s.name !== s.defaultName).map((s) => [s.defaultName, s.name]));
    return { ...request, roles: roles.map(({ names, ...r }) => ({ ...r, count: names.length })), seatNames };
  }

  /**
   * The leading project's own rule about roles that get no seat.
   * @param {object} plan
   * @returns {string|null}
   */
  function onDemandRule(plan) {
    if (!plan.onDemand.length) return null;
    return `ON-DEMAND ROLES\n\n${plan.onDemand.map((o) => `- ${o.role}: start a new one when ${o.when}, give it only what it needs, and close it when it has answered.`).join('\n')}\n\n`
      + 'These roles have no standing seat on purpose: one that is kept remembers earlier versions and no longer sees the work fresh.';
  }

  /**
   * The message for Admin-PM: one line, because it is typed into a terminal.
   * @param {object} plan
   * @param {object} answers
   * @param {string} lead
   * @param {string} code - Marks this interview's plan, so an older one is never taken for it
   * @returns {string} At most {@link MESSAGE_MAX} characters: a long draft is shortened, never cut off in the middle.
   */
  function adminMessage(plan, answers, lead, code) {
    const full = planJson(plan);
    const short = { ...full, roles: full.roles.map((r) => ({ ...r, description: r.description.slice(0, 60) })), rules: full.rules.map((r) => r.slice(0, 60)) };
    const write = (draft, goal) => [
      `Help the operator set up a fleet named "${answers.fleetName}", led by ${lead}.`,
      `Its purpose, in their words: "${goal}".`,
      'Read TangleClaw\'s own help first (GET /api/v6/help/search?q=..., or /api/v6/kb/search?q=... if that is missing) and name the page behind each recommendation.',
      'Ask at most three short questions at a time about how the work flows, which roles must stay and which are better started fresh when needed, which folders and groups they share, and the ground rules.',
      'Create nothing: the operator confirms the plan on the page.',
      `When you agree, reply with a line ${code}-BEGIN, then the plan as JSON with the same fields as this draft, then a line ${code}-END.`,
      `folders is one of ${FOLDERS.join(', ')}; groups is one of ${GROUPS.join(', ')}; {lead} in a rule stands for ${lead}.`,
      `The draft: ${JSON.stringify(draft)}`
    ].join(' ');
    const goal = answers.goal.trim().replace(/\s+/g, ' ');
    return [write(full, goal), write(short, goal), write(short, goal.slice(0, 200))].find((m) => m.length <= MESSAGE_MAX) || write({ roles: [] }, goal.slice(0, 200));
  }

  /** @param {object} plan @returns {object} The fields of a plan Admin-PM sees and may send back. */
  function planJson(plan) {
    return {
      roles: plan.roles.map((r) => ({ role: r.role, count: r.count, description: r.description })),
      onDemand: plan.onDemand, folders: plan.folders, groups: plan.groups, keepLeadGroups: plan.keep, rules: plan.rules
    };
  }

  /**
   * Read a plan out of Admin-PM's reply. The reply comes off a terminal, so
   * lines may be broken anywhere between words. The last whole plan wins, and
   * only the fields named here are read; the rest is reported, not used.
   * @param {string} text
   * @param {string} code
   * @returns {{plan: object, ignored: string[]}|{error: string}}
   */
  function readPlan(text, code) {
    const blocks = String(text || '').split(`${code}-BEGIN`).slice(1).filter((b) => b.includes(`${code}-END`)).map((b) => b.slice(0, b.indexOf(`${code}-END`)));
    let raw = null;
    for (const block of blocks) {
      const from = block.indexOf('{');
      const to = block.lastIndexOf('}');
      if (from < 0 || to < from) continue;
      try {
        raw = JSON.parse(block.slice(from, to + 1).replace(/\s*\n\s*/g, ' '));
      } catch {
        // Not a whole plan: an earlier or a later block may be.
      }
    }
    if (!raw) return { error: 'There is no finished plan from Admin-PM yet. Ask it to send the plan, then try again.' };
    const line = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
    const list = (v) => (Array.isArray(v) ? v : []);
    const roles = list(raw.roles).slice(0, LIMITS.seats).filter((r) => r && line(r.role, 99)).map((r) => ({
      role: line(r.role, 99), count: Math.max(1, Math.min(LIMITS.perRole, Math.trunc(Number(r.count)) || 1)), description: line(r.description, LIMITS.description), names: {}
    }));
    if (!roles.length) return { error: 'Admin-PM\'s plan has no roles in it. Ask it to send the plan again.' };
    const known = ['roles', 'onDemand', 'folders', 'groups', 'keepLeadGroups', 'rules'];
    return {
      plan: {
        roles, folders: FOLDERS.includes(raw.folders) ? raw.folders : 'empty', groups: GROUPS.includes(raw.groups) ? raw.groups : 'none', keep: raw.keepLeadGroups === true,
        onDemand: list(raw.onDemand).slice(0, LIMITS.rules).map((o) => ({ role: line(o && o.role, 60), when: line(o && o.when, 200) })).filter((o) => o.role && o.when),
        rules: list(raw.rules).slice(0, LIMITS.rules).map((r) => line(r, LIMITS.rule)).filter(Boolean),
        note: 'This plan came from Admin-PM. Read it before you confirm.'
      },
      ignored: Object.keys(raw).filter((k) => !known.includes(k)).map((k) => k.slice(0, 40)).slice(0, 5)
    };
  }

  /**
   * The answers and plan as the wizard's own Convert to Fleet form.
   * @param {object} plan
   * @param {object} answers
   * @param {string} lead
   * @returns {object}
   */
  function manualForm(plan, answers, lead) {
    const rules = plan.rules.map((r) => r.replace(/\{lead\}/g, lead)).join('\n');
    return {
      sourceId: String(answers.sourceId), fleetName: answers.fleetName, engine: answers.engine, roles: {}, groupMode: plan.groups,
      keepSourceGroups: plan.keep, coordinator: answers.coordinator, renameSource: false,
      customRoles: plan.roles.map((r) => ({ name: r.role, count: r.count, engine: '', description: `${r.description}\n${rules}`.trim().slice(0, LIMITS.description) })),
      seatNames: Object.fromEntries(plan.roles.flatMap((r) => Object.keys(r.names).filter((i) => r.names[i] && Number(i) < r.count).map((i) => (
        [`${answers.fleetName}-${r.role}${r.count > 1 ? `-${Number(i) + 1}` : ''}`, r.names[i]]))))
    };
  }

  // ── Markup ──

  /** @param {string} name @param {string} value @param {string} chosen @param {string} label @param {string} [hint] @returns {string} One radio choice. */
  function radio(name, value, chosen, label, hint) {
    return `<label class="fi-choice"><input type="radio" name="fi-${name}" id="v6fi-${name}-${value}" data-fi="${name}" value="${value}"${chosen === value ? ' checked' : ''}><span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span></label>`;
  }

  /** @param {string} name @param {boolean} on @param {string} label @param {string} [hint] @returns {string} One checkbox. */
  function tick(name, on, label, hint) {
    return `<label class="fi-choice"><input type="checkbox" id="v6fi-${name}" data-fi="${name}"${on ? ' checked' : ''}><span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span></label>`;
  }

  /** @param {string} legend @param {string} inner @returns {string} */
  const group = (legend, inner) => `<fieldset class="fi-group"><legend>${esc(legend)}</legend>${inner}</fieldset>`;

  /**
   * One question.
   * @param {string} id
   * @param {object} a - The answers so far
   * @param {{sources: Array<{id: string, name: string}>, engines: string[]}} world
   * @returns {string} HTML.
   */
  function questionMarkup(id, a, world) {
    const kind = KINDS[a.kind] || KINDS.other;
    if (id === 'goal') {
      return `<label class="fi-field">In a sentence or two<textarea id="v6fi-goal" class="filter-input" data-fi="goal" rows="3" maxlength="${LIMITS.goal}" placeholder="For example: write and check a series of short research papers">${esc(a.goal)}</textarea></label>
        ${group('What kind of work is it?', Object.keys(KINDS).map((k) => radio('kind', k, a.kind, KINDS[k].label)).join(''))}`;
    }
    if (id === 'start') {
      const options = world.sources.map((s) => `<option value="${esc(s.id)}"${String(a.sourceId) === String(s.id) ? ' selected' : ''}>${esc(s.name)}</option>`).join('');
      return `${group('Start from', radio('start', 'existing', a.start, 'A project I already have', 'It keeps its name and folder') + radio('start', 'new', a.start, 'A new, empty project'))}
        ${a.start === 'existing' ? `<label class="fi-field">Project<select id="v6fi-sourceId" class="filter-input" data-fi="sourceId"><option value="">Choose a project…</option>${options}</select></label>` : ''}
        <label class="fi-field">Fleet name<input type="text" id="v6fi-fleetName" class="filter-input" data-fi="fleetName" value="${esc(a.fleetName)}" maxlength="40" autocomplete="off"><small>Every seat's name starts with it.</small></label>
        <label class="fi-field">AI engine for the new seats<select id="v6fi-engine" class="filter-input" data-fi="engine">${world.engines.map((e) => `<option${a.engine === e ? ' selected' : ''}>${esc(e)}</option>`).join('')}</select></label>
        ${tick('coordinator', a.coordinator, 'Let it coordinate the fleet', 'It may add seats and direct them')}`;
    }
    if (id === 'work') {
      return `<label class="fi-field">How many pieces of work go on at the same time?<input type="number" id="v6fi-workers" class="filter-input" data-fi="workers" min="1" max="${LIMITS.perRole}" value="${esc(a.workers)}"><small>Each gets its own ${esc(kind.worker[0])}. Start small: you can add seats later.</small></label>
        ${group('Do you also need someone to…', tick('decide', a.decide, 'decide how the parts fit together', kind.decider[0]) + tick('watch', a.watch, 'watch how the work goes and suggest changes', kind.watcher[0]))}`;
    }
    if (id === 'check') {
      return `${group('How often is there something to check?', radio('review', 'steady', a.review, 'Most days', `A ${kind.reviewer[0]} seat that is always there`)
          + radio('review', 'sometimes', a.review, 'Now and then', 'No seat: one is started when needed') + radio('review', 'none', a.review, 'I check it myself'))}
        ${tick('fresh', a.fresh, 'It must also make sense to someone seeing it for the first time', 'Started fresh each time. A reader who stays remembers the last version')}`;
    }
    if (id === 'folders') {
      if (a.start === 'new') return '<p>The leading project is new and has nothing in it yet, so each seat starts with its own empty folder.</p>';
      return group('Give each seat', radio('folders', 'worktree', a.folders, 'A linked copy of the project (git worktree)', 'Shares history with it. The project must be a git repository with a commit')
        + radio('folders', 'clone', a.folders, 'A separate copy (git clone)', 'The project must have an origin remote') + radio('folders', 'empty', a.folders, 'An empty folder', 'For work that does not share files'));
    }
    return `${group('Shared documents', radio('groups', 'dedicated', a.groups, 'A new group for this fleet', a.fleetName ? `${a.fleetName}-Shared` : '')
        + (a.start === 'existing' ? radio('groups', 'inherit', a.groups, 'The leading project\'s groups') : '') + radio('groups', 'none', a.groups, 'No shared group'))}
      ${a.groups === 'dedicated' && a.start === 'existing' ? tick('keep', a.keep, 'Also join the leading project\'s groups') : ''}
      ${group('Ground rules for every seat', Object.keys(RULES).map((k) => tick(k, a[k], RULES[k][0])).join(''))}`;
  }

  /**
   * The plan, editable, with everything confirming it will do.
   * @param {object} plan
   * @param {object} a
   * @param {{sources: Array<object>, names: string[], projectsDir: string}} world
   * @returns {string} HTML.
   */
  function planMarkup(plan, a, world) {
    const lead = leadName(a, world.sources) || 'the leading project';
    const seats = seatsOf(plan, a.fleetName);
    const roles = plan.roles.map((r, i) => `<li class="fi-role">
        <div class="fi-role-head"><label class="fi-field">Role<input type="text" id="v6fi-role-${i}" class="filter-input" data-fi-role="${i}" data-fi-key="role" value="${esc(r.role)}" maxlength="${LIMITS.roleName}" autocomplete="off"></label>
          <label class="fi-field fi-count">Seats<input type="number" id="v6fi-count-${i}" class="filter-input" data-fi-role="${i}" data-fi-key="count" min="1" max="${LIMITS.perRole}" value="${r.count}"></label>
          <button type="button" class="btn btn-secondary btn-small" data-fi-remove="${i}" id="v6fi-remove-${i}" aria-label="Remove ${esc(r.role)}">Remove</button></div>
        <label class="fi-field">What it owns, and what it does not<textarea id="v6fi-desc-${i}" class="filter-input" data-fi-role="${i}" data-fi-key="description" rows="2" maxlength="${LIMITS.description}">${esc(r.description)}</textarea></label>
        <div class="fi-seats">${seats.filter((s) => s.at === i).map((s) => `<label class="fi-field">Seat ${s.index + 1}<input type="text" id="v6fi-seat-${i}-${s.index}" class="filter-input" data-fi-role="${i}" data-fi-seat="${s.index}" value="${esc(s.name)}" maxlength="${LIMITS.seatName}" autocomplete="off"></label>`).join('')}</div>
      </li>`).join('');
    const folder = { worktree: `a git worktree of ${lead}`, clone: `a git clone of ${lead}`, empty: 'an empty project' }[plan.folders];
    const groups = plan.groups === 'dedicated' ? `Create the shared group ${a.fleetName}-Shared for ${lead} and every seat${plan.keep && a.start === 'existing' ? `, and add the seats to ${lead}'s groups` : ''}.`
      : plan.groups === 'inherit' ? `Add every seat to ${lead}'s shared groups.` : 'Join no shared group.';
    const does = [
      ...(a.start === 'new' ? [`Create the project ${lead}.`] : []),
      `Create ${seats.length} seat${seats.length === 1 ? '' : 's'} on ${a.engine}, each ${folder}, in ${world.projectsDir || 'your projects folder'}.`, groups,
      ...(a.coordinator ? [`Let ${lead} coordinate the fleet, and turn on its messages.`] : []),
      ...(plan.onDemand.length ? [`Tell ${lead} to start these only when needed: ${plan.onDemand.map((o) => o.role).join(', ')}.`] : []),
      'Start no session. You start each seat when you are ready.'
    ];
    return `${plan.note ? `<p class="fi-note">${esc(plan.note)}</p>` : ''}
      <ol class="fi-roles">${roles}</ol>
      <button type="button" class="btn btn-secondary btn-small" data-fi-add id="v6fi-add">+ Add a role</button>
      ${plan.onDemand.length ? `<h4>Started only when needed</h4><ul>${plan.onDemand.map((o, i) => `<li><strong>${esc(o.role)}</strong>, when ${esc(o.when)} <button type="button" class="btn btn-secondary btn-small" data-fi-drop="onDemand" id="v6fi-drop-onDemand-${i}" data-fi-index="${i}" aria-label="Remove ${esc(o.role)}">Remove</button></li>`).join('')}</ul>` : ''}
      ${plan.rules.length ? `<h4>Starter rules for every seat</h4><ul>${plan.rules.map((r, i) => `<li>${esc(r.replace(/\{lead\}/g, lead))} <button type="button" class="btn btn-secondary btn-small" data-fi-drop="rules" id="v6fi-drop-rules-${i}" data-fi-index="${i}" aria-label="Remove rule ${i + 1}">Remove</button></li>`).join('')}</ul><p class="fi-hint">Each role's description above also becomes a rule for its seats. You can change rules later.</p>` : ''}
      <h4>When you confirm, TangleClaw will</h4><ul id="v6fi-does">${does.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>`;
  }

  /** @param {object} result - What was made, what was not, and what else went wrong. @param {string} lead @returns {string} HTML. */
  function resultMarkup(result, lead) {
    const list = (title, items) => (items.length ? `<h4>${title}</h4><ul>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
    return `${list('Created', result.made)}${list('Not created', result.failed.map((f) => `${f.name}: ${f.message}`))}${list('Also needs a look', result.warnings)}
      <div class="fi-actions">${result.failed.length ? '<button type="button" class="btn btn-primary btn-small" id="v6fi-retry" data-fi-do="retry">Try the missing seats again</button>' : ''}
      ${result.made.length ? `<button type="button" class="btn ${result.failed.length ? 'btn-secondary' : 'btn-primary'} btn-small" id="v6fi-open" data-fi-do="open">Open ${esc(lead)}</button>` : ''}
      <button type="button" class="btn btn-secondary btn-small" id="v6fi-again" data-fi-do="close">Close</button></div>`;
  }

  // ── The panel ──

  /**
   * Build the interview for a page.
   * @param {object} doc
   * @param {{fetch: function, win: object, code: function(): string, later: function(function): void}} env - `code` makes the
   *   marker for Admin-PM's plan; `later` runs a function once the current event is over
   * @returns {{mount: function(object, object): void}}
   */
  function createInterview(doc, env) {
    const win = env.win;
    const el = doc.createElement('section');
    el.className = 'fi';
    el.setAttribute('aria-labelledby', 'v6fiTitle');
    let hooks = { sources: [], names: [], engines: ['claude'] };
    let answers = startingAnswers();
    let step = -1; // -1 closed, STEPS.length the plan, STEPS.length + 1 the result
    let plan = null;
    let message = null;
    let busy = false;
    let code = '';
    let result = null;
    let login = null;
    let projectsDir = '';
    let madeLead = null; // a new leading project this page already made
    let sent = null; // the request a retry works from
    let pasted = '';
    let pressing = false; // a mouse button or finger is down in the panel
    let stale = false; // a redraw is owed
    const passages = {};
    const world = () => ({ sources: hooks.sources.map((s) => ({ id: s.seatId, name: s.role })), names: hooks.names.filter((n) => !madeLead || n !== madeLead.name), engines: hooks.engines, projectsDir });
    const lead = () => leadName(answers, world().sources);

    /**
     * Ask the server.
     * @param {string} url
     * @param {string} [method]
     * @param {object} [body]
     * @returns {Promise<{ok: boolean, status: number, data: object, message: string}>} Never thrown: an unreachable server is `ok: false`.
     */
    async function ask(url, method, body) {
      try {
        const options = { method: method || 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' } };
        if (body) {
          const read = async (u) => { const r = await ask(u); return r.ok ? r.data : null; };
          options.headers = typeof win.tcOperatorProofHeaders === 'function' ? await win.tcOperatorProofHeaders(read) : { 'Content-Type': 'application/json' };
          const csrf = typeof win.tcCsrfToken === 'function' ? win.tcCsrfToken() : null;
          if (csrf) options.headers['X-CSRF-Token'] = csrf;
          options.body = JSON.stringify(body);
        }
        const res = await env.fetch(url, options);
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, data: data || {}, message: (data && data.error) || `status ${res.status}` };
      } catch (err) { // prawduct:allow prawduct/broad-except -- a request that cannot be made is reported to the person as its own failed step
        return { ok: false, status: 0, data: {}, message: `could not reach TangleClaw (${err.message})` };
      }
    }

    /**
     * Fetch the passage a question quotes, once.
     * @param {object} s - A step
     */
    async function loadPassage(s) {
      if (!s || !s.help || s.id in passages) return;
      passages[s.id] = null;
      const q = encodeURIComponent(s.query);
      let r = await ask(`/api/v6/help/search?q=${q}&budget=2048`);
      if (r.status === 404) r = await ask(`/api/v6/kb/search?q=${q}&budgetTokens=2048`);
      const found = r.ok && Array.isArray(r.data.results) ? r.data.results : [];
      passages[s.id] = s.help.map((c) => found.find((f) => f.citation === c)).find(Boolean) || null;
      if (passages[s.id] && STEPS[step] === s) drawPassage();
    }

    /** Show the open question's passage. */
    function drawPassage() {
      const p = passages[(STEPS[step] || {}).id];
      const place = el.querySelector('#v6fi-passage');
      if (!place || !p) return;
      const text = String(p.text || '').replace(/^#.*$/gm, '').replace(/[`*]/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
      const link = typeof win.tcOpenHelp === 'function' ? `<button type="button" class="btn btn-secondary btn-small" data-fi-help="${esc(p.citation)}">Read it in Help</button>` : '';
      place.innerHTML = `<details><summary>From the TangleClaw manual: ${esc(p.heading)}</summary><p>${esc(text.length > 600 ? `${text.slice(0, 600).replace(/\s+\S*$/, '')}…` : text)}</p>${link}</details>`;
    }

    /** @param {string} html @returns {string} The panel's frame around a step. */
    const frame = (html) => `<h3 id="v6fiTitle" tabindex="-1">${esc(step < STEPS.length ? STEPS[step].title : step === STEPS.length ? 'Here is the plan' : result.failed.length || result.warnings.length ? 'Some of it was not done' : 'Your fleet is ready')}</h3>
      ${step < STEPS.length ? `<p class="fi-hint">Question ${step + 1} of ${STEPS.length}</p>` : ''}${html}`;

    /** @returns {string} The message line; an error interrupts a screen reader, the rest waits. */
    const said = () => `<div id="v6fi-said">${message ? `<p class="${message.bad ? 'v6fi-error' : 'v6fi-note'}" role="${message.bad ? 'alert' : 'status'}">${esc(message.text)}</p>` : ''}</div>`;

    /** Draw the whole panel for where the interview is. */
    function draw() {
      if (step < 0) {
        el.innerHTML = `<button type="button" id="v6fi-begin" class="btn btn-secondary" data-fi-do="begin">Ask Admin-PM to help set up this fleet</button>
          <p class="fi-hint">Six short questions, then a plan you can change. Nothing is created until you confirm. You can also fill in the form yourself.</p>`;
        return;
      }
      if (step > STEPS.length) { el.innerHTML = frame(`${said()}${resultMarkup(result, result.source.name)}`); return; }
      const back = step > 0 ? '<button type="button" id="v6fi-back" class="btn btn-secondary btn-small" data-fi-do="back">Back</button>' : '';
      const cancel = '<button type="button" id="v6fi-cancel" class="btn btn-secondary btn-small" data-fi-do="close">Cancel</button>';
      if (step < STEPS.length) {
        el.innerHTML = frame(`<div id="v6fi-question">${questionMarkup(STEPS[step].id, answers, world())}</div><div id="v6fi-passage"></div>${said()}
          <div class="fi-actions">${back}<button type="button" id="v6fi-next" class="btn btn-primary btn-small" data-fi-do="next">${step === STEPS.length - 1 ? 'See the plan' : 'Next'}</button>${cancel}</div>`);
        drawPassage();
        return;
      }
      const errors = planErrors(plan, answers, world());
      const blocked = login === false;
      const talk = el.querySelector('.fi-admin');
      el.innerHTML = frame(`${planMarkup(plan, answers, world())}
        ${errors.length ? `<div class="fi-error" role="alert"><p>Fix this first:</p><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
        ${blocked ? `<p class="fi-error" role="alert">TangleClaw creates a fleet from a plan only for a signed-in operator, and login is off here. ${answers.start === 'existing' ? 'Turn login on, or move this plan to the form below and create it there. The form gives each seat an empty folder, and it cannot add rules until login is on.' : 'Turn login on first.'}</p>` : ''}${said()}
        <div class="fi-actions">${back}<button type="button" id="v6fi-confirm" class="btn btn-primary btn-small" data-fi-do="confirm"${errors.length || blocked || busy ? ' disabled' : ''}>${busy ? 'Creating…' : 'Create this fleet'}</button>
          ${answers.start === 'existing' ? '<button type="button" id="v6fi-manual" class="btn btn-secondary btn-small" data-fi-do="manual">Move it to the form</button>' : ''}${cancel}</div>
        <details class="fi-admin"${code || (talk && talk.open) ? ' open' : ''}><summary>Talk it over with Admin-PM</summary>
          <p>Admin-PM reads the help, asks you what is still open, and sends back a changed plan. Opening its chat starts it if it is not running.</p>
          <button type="button" id="v6fi-ask" class="btn btn-secondary btn-small" data-fi-do="ask"${errors.length ? ' disabled' : ''}>Open the chat with my answers</button>
          ${code ? '<button type="button" id="v6fi-fetch" class="btn btn-secondary btn-small" data-fi-do="fetch">Use the plan it sent</button>' : ''}
          ${code ? '<label class="fi-field">Or paste its reply here<textarea id="v6fi-paste" class="filter-input" rows="3" data-fi-paste>${esc(pasted)}</textarea></label>' : ''}
        </details>`);
    }

    /**
     * Go to a step and put the focus on its title, so a screen reader reads it.
     * @param {number} to
     * @param {object|null} [note]
     */
    function go(to, note) {
      step = to;
      message = note || null;
      draw();
      loadPassage(STEPS[step]);
      const title = el.querySelector(step < 0 ? '#v6fi-begin' : '#v6fiTitle');
      if (title) title.focus();
    }

    /** Redraw in place and give the focus back to the control that had it. */
    function redraw() {
      const id = doc.activeElement && el.contains(doc.activeElement) ? doc.activeElement.id : null;
      draw();
      const again = id && doc.getElementById(id);
      if (again) again.focus();
    }

    /** @param {string} text @param {boolean} [bad] Say something under the step. */
    function say(text, bad) {
      message = text ? { text, bad: Boolean(bad) } : null;
      redraw();
    }

    /** Read whether the server will take a plan here, and where projects live. */
    async function loadFacts() {
      const [me, config] = await Promise.all([ask('/api/auth/me'), ask('/api/config')]);
      if (me.ok) login = me.data.authenticated === true;
      if (config.ok && typeof config.data.projectsDir === 'string') projectsDir = config.data.projectsDir;
      if (step === STEPS.length) redraw();
    }

    /**
     * Do the steps that follow the seats: the coordinator, its messages, and its rule for on-demand roles.
     * @param {{id: number, name: string}} source
     * @returns {Promise<string[]>} What failed
     */
    async function finishLead(source) {
      const warnings = [];
      const run = async (what, url, method, body) => { const r = await ask(url, method, body); if (!r.ok) warnings.push(`${what}: ${r.message}`); };
      if (answers.coordinator) {
        await run(`letting ${source.name} coordinate`, '/api/tc/fleet/coordinator', 'POST', { projectId: source.id, enabled: true });
        await run(`turning on ${source.name}'s messages`, `/api/projects/${encodeURIComponent(source.name)}`, 'PATCH', { medusaEnabled: true });
      }
      const rule = onDemandRule(plan);
      if (rule) await run(`${source.name}'s rule for on-demand roles`, '/api/session-rules', 'POST', { projectId: source.id, kind: 'startup', content: rule });
      return warnings;
    }

    /**
     * Send one convert request and show what came of it.
     * @param {object} request
     * @param {{id: number, name: string}} source
     * @returns {Promise<void>}
     */
    async function create(request, source) {
      const first = !result;
      const r = await ask('/api/v6/fleets/convert', 'POST', request);
      if (!r.ok) {
        // A refusal, or no seat at all: nothing of the plan exists but a new leading project.
        const kept = madeLead && first ? ` ${madeLead.name} was created and is empty; trying again uses it.` : '';
        busy = false;
        say(r.status ? `Nothing ${first ? '' : 'more '}was created: ${r.message}.${kept}` : `No answer came back, so some seats may exist: ${r.message}. Check the sidebar before you try again.${kept}`, true);
        return;
      }
      sent = request;
      const made = (r.data.seats || []).map((s) => s.name);
      const warnings = (r.data.warnings || []).concat(first ? await finishLead(source) : result.warnings);
      result = { made: (first ? (madeLead ? [madeLead.name] : []) : result.made).concat(made), failed: r.data.failed || [], warnings, source };
      busy = false;
      if (typeof hooks.onCreated === 'function') hooks.onCreated(null);
      go(STEPS.length + 1);
    }

    /** Carry out the confirmed plan. The button is off while it runs, so it runs once. */
    async function confirm() {
      if (planErrors(plan, answers, world()).length) return;
      busy = true;
      say('Creating the fleet. This can take a minute.');
      let source = { id: Number(answers.sourceId), name: lead() };
      if (answers.start === 'new') {
        if (!madeLead || madeLead.name !== source.name) {
          const r = await ask('/api/projects', 'POST', { name: source.name, engine: answers.engine });
          if (!r.ok) { busy = false; say(`Nothing was created: ${r.message}.`, true); return; }
          madeLead = { id: r.data.id, name: source.name };
        }
        source = madeLead;
      }
      await create(convertRequest(plan, answers, source.id, source.name), source);
    }

    /** Open the real Admin-PM chat with the answers ready to send. The person presses Send. */
    function askAdmin() {
      const toggle = doc.getElementById('masterToggle');
      if (!toggle) { say('Admin-PM\'s chat is not on this page.', true); return; }
      if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
      const box = doc.getElementById('masterChatInput');
      if (!box) { say('Admin-PM\'s chat did not open.', true); return; }
      if (box.value.trim()) { say('There is already text in Admin-PM\'s message box. Send or clear it, then try again.', true); return; }
      code = code || env.code();
      box.value = adminMessage(plan, answers, lead(), code);
      say('Your answers are in Admin-PM\'s message box. Press Send there, talk it over, then come back and use the plan it sent.');
      box.focus();
    }

    /** Take the plan from Admin-PM's chat, or from the box it was pasted in. */
    function fetchPlan() {
      const chat = Array.from(doc.querySelectorAll('#masterChatStream .is-assistant')).map((li) => li.textContent).join('\n');
      const read = readPlan(pasted.trim() ? pasted : chat, code);
      if (read.error) { say(read.error, true); return; }
      plan = read.plan;
      pasted = '';
      if (answers.start === 'new') plan.folders = 'empty';
      go(STEPS.length, read.ignored.length ? { text: `Not used from Admin-PM's plan: ${read.ignored.join(', ')}.` } : null);
    }

    /** Forget everything and fold the panel up. */
    function close() {
      answers = startingAnswers(); plan = null; code = ''; result = null; madeLead = null; sent = null; pasted = ''; busy = false;
      go(-1);
    }

    const actions = {
      begin() { login = null; loadFacts(); go(0); },
      back() { if (!busy) go(step - 1); },
      next() {
        const error = stepError(STEPS[step].id, answers, world());
        if (error) { say(error, true); return; }
        if (step === STEPS.length - 1) { plan = draftPlan(answers); code = ''; }
        go(step + 1);
      },
      confirm, ask: askAdmin, fetch: fetchPlan,
      close() { if (!busy) close(); },
      manual() { const form = manualForm(plan, answers, lead()); close(); if (typeof hooks.onManual === 'function') hooks.onManual(form); },
      retry() { if (busy) return; busy = true; message = { text: 'Trying again…' }; draw(); create(retryRequest(sent, result.failed), result.source); },
      open() { const name = result.source.name; close(); if (typeof hooks.onCreated === 'function') hooks.onCreated(name); }
    };

    // Leaving a field redraws the plan, but not at once: the focus is still on
    // its way to the next control, and a button being pressed would be replaced
    // before its click. So the redraw waits for the focus, or for the release.
    const settle = () => { if (stale && !pressing) { stale = false; redraw(); } };
    const release = () => { pressing = false; settle(); };
    const redrawSoon = () => { stale = true; env.later(settle); };
    el.addEventListener('pointerdown', () => { pressing = true; });
    doc.addEventListener('pointerup', () => env.later(release));
    doc.addEventListener('pointercancel', release);
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || b.disabled) return;
      if (b.hasAttribute('data-fi-do')) actions[b.getAttribute('data-fi-do')]();
      else if (b.hasAttribute('data-fi-help')) win.tcOpenHelp(b.getAttribute('data-fi-help'));
      else if (busy) return;
      else if (b.hasAttribute('data-fi-add')) { plan.roles.push({ role: '', count: 1, description: '', names: {} }); redraw(); el.querySelector(`#v6fi-role-${plan.roles.length - 1}`).focus(); }
      else if (b.hasAttribute('data-fi-remove')) { plan.roles.splice(Number(b.getAttribute('data-fi-remove')), 1); redraw(); el.querySelector('#v6fiTitle').focus(); }
      else if (b.hasAttribute('data-fi-drop')) { plan[b.getAttribute('data-fi-drop')].splice(Number(b.getAttribute('data-fi-index')), 1); redraw(); el.querySelector('#v6fiTitle').focus(); }
    });

    /**
     * Keep what was typed or chosen.
     * @param {object} e
     */
    function changed(e) {
      const t = e.target;
      if (t.hasAttribute('data-fi-paste')) { pasted = t.value; return; }
      const name = t.getAttribute('data-fi');
      if (name) {
        answers[name] = t.type === 'checkbox' ? t.checked : name === 'fleetName' ? t.value.trim() : t.value;
        // These change which other questions are asked, or how they read.
        if (e.type === 'change' && ['start', 'groups'].includes(name)) redrawSoon();
        return;
      }
      const at = t.getAttribute('data-fi-role');
      if (at === null || busy) return;
      const role = plan.roles[Number(at)];
      const seat = t.getAttribute('data-fi-seat');
      if (seat !== null) role.names[seat] = t.value === seatsOf({ roles: [{ ...role, names: {} }] }, answers.fleetName)[seat].defaultName ? '' : t.value;
      else if (t.getAttribute('data-fi-key') === 'count') role.count = Math.max(1, Math.min(LIMITS.perRole, Math.trunc(Number(t.value)) || 1));
      else role[t.getAttribute('data-fi-key')] = t.value;
      // Typing never redraws, so the cursor stays; leaving the field does.
      if (e.type === 'change') redrawSoon();
    }
    el.addEventListener('input', changed);
    el.addEventListener('change', changed);

    draw();
    return {
      /**
       * Put the interview where the wizard drew its place. The wizard redraws
       * often, so the one panel is moved back in, with everything typed.
       * @param {object} place
       * @param {{sources: Array<{seatId: string, role: string}>, names: string[], engines: string[], onCreated: function, onManual: function}} given
       */
      mount(place, given) {
        hooks = given;
        if (el.parentElement !== place) place.appendChild(el);
      }
    };
  }

  const api = {
    LIMITS, MESSAGE_MAX, KINDS, RULES, STEPS, startingAnswers, leadName, draftPlan, seatsOf, stepError, planErrors, convertRequest, retryRequest, onDemandRule,
    adminMessage, planJson, readPlan, manualForm, questionMarkup, planMarkup, resultMarkup, createInterview
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document !== 'undefined' && global.document === document) {
    let interview = null;
    global.tcMountFleetInterview = (place, hooks) => {
      interview = interview || createInterview(document, { win: global, fetch: (...a) => global.fetch(...a), later: (fn) => setTimeout(fn, 0), code: () => `FLEET-${Math.random().toString(36).slice(2, 8).toUpperCase()}` });
      interview.mount(place, hooks);
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
