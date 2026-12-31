'use strict';

/** Server-owned repository grants and original launch identity for check watches. */
const store = require('./store');
const { execFileArgs, didNotRun } = require('./exec');
const { repoOf } = require('./stranded-check');

const _internal = {
  grants: () => store.config.load()?.checkWatch?.siblingRepositories,
  origin: (cwd) => execFileArgs('git', ['remote', 'get-url', '--all', 'origin'], {
    cwd, timeoutMs: 4000, maxBufferBytes: 64 * 1024
  }),
  listener: (id) => require('./medusa').getStatus(id)
};

const { canonicalRepo: canonical } = require('./check-watch-state');

// The selector carries no authority. A second match, even an identical one,
// means the server cannot identify one grant. Never search other groups.
function lookup(ownerProjectId, repo) {
  const grants = _internal.grants();
  if (!repo || !Array.isArray(grants)) return null;
  const matches = grants.filter((g) => g?.ownerProjectId === ownerProjectId && canonical(g.repo) === repo);
  if (matches.length !== 1) return null;
  const { groupId, siblingProjectId } = matches[0];
  if (typeof groupId !== 'string' || !groupId || !Number.isSafeInteger(siblingProjectId)
      || siblingProjectId <= 0 || siblingProjectId === ownerProjectId) return null;
  const members = store.projectGroups.listMembers(groupId);
  if (!members.includes(ownerProjectId) || !members.includes(siblingProjectId)) return null;
  const sibling = store.projects.get(siblingProjectId);
  const owner = store.projects.get(ownerProjectId);
  if (!sibling?.path || sibling.archived || !owner || owner.archived) return null;
  return { groupId, siblingProjectId, ownerProjectId, repo, path: sibling.path };
}

function same(a, b) {
  return Boolean(a && b && a.ownerProjectId === b.ownerProjectId && a.repo === b.repo
    && a.siblingProjectId === b.siblingProjectId && a.groupId === b.groupId);
}

// An async git read can span a grant edit, a membership change or a project move.
async function authorize(owner, selector, prior) {
  try {
    const repo = canonical(selector);
    const before = lookup(owner, repo);
    if (!before || (prior !== undefined && !same(before, prior))) return null;
    const read = await _internal.origin(before.path);
    if (didNotRun(read) || read.exitCode !== 0 || typeof read.stdout !== 'string') return null;
    const origin = read.stdout.trim();
    if (/[\r\n]/.test(origin) || repoOf(origin)?.toLowerCase() !== 'github.com/' + repo) return null;
    const after = lookup(owner, repo);
    if (!same(before, after) || before.path !== after.path) return null;
    return { ownerProjectId: owner, siblingProjectId: after.siblingProjectId, groupId: after.groupId, repo };
  } catch {
    return null;
  }
}

function current(owner, launchId) {
  const sessions = store.sessions.list(owner, { status: 'active', limit: 2 });
  if (sessions.length !== 1) return null;
  const [session] = sessions;
  const sequence = session && store.launchSequences.getBySession(session.id);
  if (!sequence || sequence.projectId !== owner || sequence.sessionId !== session.id
      || sequence.launchId !== launchId) return null;
  return { session, sequence };
}

// A missing channel never invalidates project mail. It does rule out a
// later nudge: a replacement workspace or thread cannot inherit one.
function destination(session, sequence) {
  const status = _internal.listener(session.id);
  if (!status?.workspaceId || status.state !== 'listening' || !session.tmuxSession) return null;
  const channel = store.startupControlChannels.getOpenBySession(session.id);
  const threadId = channel?.adapterState?.threadId;
  if (channel && (channel.sequenceId !== sequence.id || channel.engineId !== session.engineId)) return null;
  if (session.engineId === 'codex' && (typeof threadId !== 'string' || !threadId)) return null;
  return { workspaceId: status.workspaceId, pane: session.tmuxSession, engine: session.engineId,
    channelId: channel?.id ?? null, threadId: threadId ?? null };
}

function registration(owner, launchId) {
  const active = current(owner, launchId);
  if (!active) return null;
  const { session, sequence } = active;
  const target = destination(session, sequence);
  return { sessionId: session.id, target };
}

function original(watch, binding, workspaceId) {
  if (!binding?.target || binding.target.workspaceId !== workspaceId) return false;
  if (binding.grant !== null && !same(binding.grant, lookup(watch.projectId, canonical(watch.repo)))) return false;
  const active = current(watch.projectId, watch.registeredBy.launchId);
  if (!active || active.session.id !== watch.registeredBy.sessionId) return false;
  const target = destination(active.session, active.sequence);
  return Boolean(target && Object.keys(target).every((key) => target[key] === binding.target[key]));
}

// Only pre-feature registrations with an intact registration fact may use
// the legacy own-origin path. Malformed private provenance never downgrades.
async function permitted(watch) {
  const binding = require('./check-watch-store').bindingOf(watch);
  if (!binding) return false;
  if (binding.grant === null) return true;
  return Boolean(binding.grant && await authorize(watch.projectId, watch.repo, binding.grant));
}

module.exports = { authorize, registration, original, permitted, _internal };
