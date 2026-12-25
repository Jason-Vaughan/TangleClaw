'use strict';

/**
 * What each API read answers a view-only session (#3836).
 *
 * A view request never reaches the handler every other caller gets. Each route
 * in `lib/view-session.js#API_ROUTES` has its own answer here, and every answer
 * names the fields it gives: a field added to the ordinary answer later does
 * not appear in this one until somebody adds it here. Nothing here takes the
 * query string, changes a row, types into a pane, or starts a session, an engine
 * or a shell. Machine paths, account names, the address of a repository and free
 * text that people, agents or engines wrote are left out.
 *
 * @module lib/view-session-answers
 */

const store = require('./store');
const engines = require('./engines');
const master = require('./master');
const modelStatus = require('./model-status');
const projectView = require('./project-view');
const serverInfo = require('./server-info');
const sessions = require('./sessions');
const system = require('./system');
const systemHealth = require('./system-health');
const tmux = require('./tmux');
const updateChecker = require('./update-checker');
const engineErrors = require('./engine-errors');
const { GATE_STATES } = require('./auth-gate');
const { API_ROUTES } = require('./view-session');

const NOT_SHOWN = 'The details are not shown in a view-only session.';

/**
 * Copy the named fields of an object, each only when it is a plain value of
 * the kind asked for. Anything else in the source is left behind.
 * @param {object|null|undefined} source
 * @param {Object<string, ('string'|'number'|'boolean')>} fields - Name → kind
 * @returns {object} Every named field, `null` where the source had no such value
 */
function pick(source, fields) {
  const out = {};
  for (const [name, kind] of Object.entries(fields)) {
    const value = source ? source[name] : undefined;
    out[name] = typeof value === kind ? value : null; // eslint-disable-line valid-typeof
  }
  return out;
}

/**
 * The seconds a session has run.
 * @param {string|null} startedAt - `YYYY-MM-DD HH:MM:SS` in UTC, as SQLite writes it, or ISO 8601
 * @returns {number}
 */
function _secondsSince(startedAt) {
  const text = String(startedAt || '');
  const ms = Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? Math.max(0, Math.floor((Date.now() - ms) / 1000)) : 0;
}

/**
 * The name and id of an engine. A connection to another machine is only named
 * by its kind.
 * @param {string|null} engineId
 * @returns {{id: string, name: string}|null}
 */
function _engine(engineId) {
  if (!engineId) return null;
  if (engineId.startsWith('openclaw:')) return { id: 'openclaw', name: 'OpenClaw' };
  const profile = store.engines.get(engineId);
  return { id: engineId, name: (profile && typeof profile.name === 'string' && profile.name) || engineId };
}

/**
 * One project as every caller may see it, straight from its stored row.
 * @param {object} project - A row of `store.projects`
 * @returns {object}
 */
function _project(project) {
  const active = store.sessions.getActive(project.id);
  return projectView.publicProjection({
    id: project.id,
    name: project.name,
    registered: true,
    archived: Boolean(project.archived),
    tags: project.tags,
    engine: _engine(project.engineId),
    session: active ? { active: true, status: active.status, startedAt: active.startedAt } : null
  });
}

/**
 * The kind of an engine's error and its status code. The kind was printed by the
 * engine, so it is given only when it is a word and not a sentence.
 * @param {{type: string, status: number}} error
 * @returns {{type: (string|null), status: (number|null)}}
 */
function _engineError(error) {
  const known = pick(error, { type: 'string', status: 'number' });
  return { ...known, type: /^[\w.-]{1,64}$/.test(known.type) ? known.type : null };
}

/**
 * The state of a project's session, from its stored row and one question to
 * tmux. Nothing is written, and no pane is read: what only the pane can say is
 * reported as not read.
 * @param {string} name - Project name
 * @returns {object|null} null when there is no such project
 */
function _sessionStatus(name) {
  const project = store.projects.getByName(name);
  if (!project) return null;
  const none = { active: false, project: project.name, incomplete: [], cause: null, lastSession: null };
  const active = store.sessions.getActive(project.id);
  if (!active) return none;
  const web = active.sessionMode === 'webui';
  const probe = web || !active.tmuxSession ? { live: web, answered: true } : tmux.probeSession(active.tmuxSession);
  if (probe.answered && !probe.live) return none;
  const error = engineErrors.get(active.id);
  const readiness = sessions.activeStartupReadiness(project);
  const engine = _engine(active.engineId);
  return {
    active: probe.answered ? true : null,
    sessionId: active.id,
    project: project.name,
    engine: engine && engine.id,
    sessionMode: web ? 'webui' : 'tmux',
    startedAt: active.startedAt,
    durationSeconds: _secondsSince(active.startedAt),
    incomplete: probe.answered ? ['idle', 'lastOutputAge'] : ['active', 'idle', 'lastOutputAge'],
    cause: null,
    idle: null,
    lastOutputAge: null,
    lastEngineError: error ? _engineError(error) : null,
    startupReadiness: pick(readiness, { state: 'string' })
  };
}

/**
 * Whether the server has something to say about launch identity variables, and
 * not what. The page takes a missing answer for a server that needs a restart.
 * @param {object} notice - From `serverInfo.getServerInfo`
 * @returns {{state: string, message: (string|null)}}
 */
function _launchIdentity(notice) {
  return notice.state === 'none'
    ? { state: 'none', message: null }
    : { state: 'could-not-check', message: `There is a notice about launch identity variables. ${NOT_SHOWN}` };
}

/**
 * Build the answers.
 * @param {object} deps - What still lives in `server.js`
 * @param {() => string} deps.version - The running version
 * @param {() => Promise<{status: string, services: object}>} deps.health - The checks behind the public liveness route
 * @returns {Object<string, (params: object) => (object|null|Promise<object|null>)>} Route pattern → the body it
 *   answers with; `null` for a project that does not exist
 */
function build(deps) {
  const answers = {
    '/api/auth/me': () => ({
      authenticated: false, gateActive: true, gateState: GATE_STATES.ARMED, username: null,
      csrfToken: null, openInstallToken: null, viewOnly: true
    }),

    '/api/version': () => ({ version: deps.version() }),

    '/api/health': async () => {
      const { status, services } = await deps.health();
      return { status, version: deps.version(), uptime: Math.floor(process.uptime()), services: pick(services, { database: 'string', ttyd: 'string', assets: 'string' }) };
    },

    '/api/server-info': async () => {
      const info = serverInfo.getServerInfo({ gateState: GATE_STATES.ARMED, disk: await serverInfo.readDiskCommit() });
      return {
        ...pick(info, {
          isStale: 'boolean', commitsAhead: 'number', runningVersion: 'string', diskVersion: 'string',
          startedAt: 'string', uptimeSeconds: 'number'
        }),
        authStatus: GATE_STATES.ARMED,
        currentUser: null,
        launchIdentityNotice: _launchIdentity(info.launchIdentityNotice),
        viewOnly: true
      };
    },

    '/api/config': () => {
      const config = store.config.load();
      return {
        ...pick(config, { theme: 'string', setupComplete: 'boolean', chimeEnabled: 'boolean', chimeMuted: 'boolean' }),
        // Whether deleting asks for a password, never the password.
        deleteProtected: Boolean(config.deletePassword),
        quickCommands: [],
        viewOnly: true
      };
    },

    '/api/system': () => {
      const stats = system.getStats();
      const space = { total: 'number', used: 'number', free: 'number', percent: 'number' };
      return {
        cpu: pick(stats.cpu, { model: 'string', cores: 'number', usage: 'number' }),
        memory: pick(stats.memory, space),
        disk: pick(stats.disk, space),
        ...pick(stats, { uptime: 'number', uptimeFormatted: 'string', nodeVersion: 'string', platform: 'string', arch: 'string' })
      };
    },

    '/api/system/health': async () => {
      const health = await systemHealth.getHealth();
      return {
        checkedAt: health.checkedAt,
        conditions: health.conditions.map((condition) => ({
          ...pick(condition, { id: 'string', title: 'string', state: 'string' }), detail: NOT_SHOWN, remediation: ''
        }))
      };
    },

    '/api/update-status': () => pick(updateChecker.getCachedStatus(), {
      updateAvailable: 'boolean', currentVersion: 'string', latestVersion: 'string', checkedAt: 'string', checkOk: 'boolean'
    }),

    '/api/projects': () => {
      const projects = store.projects.list({ archived: false }).map(_project);
      return { projects, scan: { complete: true, code: null, listed: projects.length } };
    },

    '/api/projects/:name': (params) => {
      const project = store.projects.getByName(params.name);
      return project ? _project(project) : null;
    },

    '/api/sessions/:project/status': (params) => _sessionStatus(params.project),

    '/api/engines': () => {
      const known = store.engines.list().filter((profile) => !profile.pickerHidden).map((profile) => ({
        id: profile.id, name: _engine(profile.id).name, available: engines.lastKnownAvailability(profile)
      }));
      return {
        engines: known.map((engine) => ({ ...engine, available: engine.available === true, capabilities: {}, commands: [] })),
        detectionCertain: known.every((engine) => engine.available !== null)
      };
    },

    '/api/models/status': () => {
      const status = {};
      for (const [engineId, reading] of Object.entries(modelStatus.getStatus())) {
        status[engineId] = pick(reading, { status: 'string', updatedAt: 'string' });
      }
      return { status };
    },

    '/api/master/status': () => {
      const probe = tmux.probeSession(master.MASTER_TMUX_SESSION);
      const settings = master.masterSettings(store.config.load());
      return {
        exists: probe.answered ? probe.live : null,
        incomplete: probe.answered ? [] : ['exists'],
        cause: null,
        settings: pick(settings, { accessLevel: 'string', autoStart: 'boolean', medusaEnabled: 'boolean' })
      };
    }
  };
  // The list and the answers are two files; one without the other must not start.
  const missing = API_ROUTES.filter((pattern) => !answers[pattern]);
  const extra = Object.keys(answers).filter((pattern) => !API_ROUTES.includes(pattern));
  if (missing.length || extra.length) {
    throw new Error(`View-only answers and routes differ: no answer for [${missing}], no route for [${extra}]`);
  }
  return Object.freeze(answers);
}

module.exports = { build, pick };
