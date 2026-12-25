'use strict';

/**
 * How a handler that has to wait saves the global config.
 *
 * `store.config.save` writes the whole file. A handler that loads the config,
 * waits (for an engine's model list, say) and then saves what it loaded puts
 * back every value anybody else changed in between. Two parts stop that:
 *
 * - {@link acquire}: a lock, held in this process from the load to the save,
 *   for writers whose order matters. A handler that loads and saves without
 *   waiting in between needs no lock: nothing else can run inside it.
 * - {@link applyChanges}: puts only what one request changed onto a config
 *   loaded just before the save. This is what protects a change from a writer
 *   that does not take the lock (`store.config.set`, `scripts/reset-admin.js`).
 *
 * @module lib/config-write
 */

const { isDeepStrictEqual } = require('node:util');
const { createLogger } = require('./logger');

const log = createLogger('config-write');

/**
 * Config keys that hold several settings. A request may name some of them, and
 * the others must keep whatever is stored.
 * @type {ReadonlyArray<string>}
 */
const GROUPED_KEYS = Object.freeze(['master', 'medusaWatchdog']);

/**
 * How long a writer waits for a save in progress before it goes ahead without
 * the lock, so that one save that hangs does not hold up the others. What each
 * of them changed is then kept by {@link applyChanges} alone.
 * @type {number}
 */
const MAX_WAIT_MS = 10000;

/**
 * What a request is told, with the code `CONFIG_CHANGED`, when it is refused
 * because of what was saved while it waited.
 * @type {string}
 */
const CHANGED_MESSAGE = 'The settings were changed by something else while this save was being checked, so nothing was saved. '
  + 'Reload the page, check the settings and save again.';

/** @type {Array<() => void>} Those waiting for the lock, first come first served. */
const _waiting = [];
let _held = false;

/**
 * Pass the lock to the next in line, or leave it free.
 * @returns {void}
 */
function _passOn() {
  const next = _waiting.shift();
  if (next) next(); else _held = false;
}

/**
 * Wait for the config write lock. The caller must call what this answers with,
 * in a `finally`; calling it again does nothing.
 * @param {{maxWaitMs?: number}} [opts] - `maxWaitMs`: stop waiting after this
 *   long and go ahead without the lock. Only for a writer that is safe without
 *   it, because what it saves is put onto a config loaded in the same turn.
 *   With 0 it does not wait at all.
 * @returns {(() => void)|Promise<() => void>} Releases the lock. A promise of
 *   it only when there is something to wait for, so that a writer that must
 *   have saved by the time it returns can go on at once
 */
function acquire(opts = {}) {
  const releaser = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      _passOn();
    };
  };
  if (!_held) {
    _held = true;
    return releaser();
  }
  if (opts.maxWaitMs === 0) return () => {};
  return new Promise((resolve) => {
    let timer = null;
    const turn = () => {
      clearTimeout(timer);
      resolve(releaser());
    };
    _waiting.push(turn);
    if (opts.maxWaitMs === undefined) return;
    timer = setTimeout(() => {
      _waiting.splice(_waiting.indexOf(turn), 1);
      log.warn('A settings save is taking too long; going ahead without waiting for it', { waitedMs: opts.maxWaitMs });
      resolve(() => {});
    }, opts.maxWaitMs);
  });
}

/**
 * @param {*} value
 * @returns {boolean} Whether `value` is an object with settings of its own
 */
function _isGroup(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Put onto `target` what differs between `before` and `after`, and every key
 * the request named even when its value did not change.
 * @param {object} target - Changed in place
 * @param {object} before
 * @param {object} after
 * @param {object} named - The part of the request at this level
 * @param {string} prefix - Path of this level, for the answer
 * @returns {string|null} The first setting that cannot be applied: the request
 *   changed it as a consequence of something else, from a value no longer stored
 */
function _applyLevel(target, before, after, named, prefix) {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const isNamed = Object.prototype.hasOwnProperty.call(named, key);
    const isChanged = !isDeepStrictEqual(before[key], after[key]);
    if (!isNamed && !isChanged) continue;
    if (prefix === '' && GROUPED_KEYS.includes(key) && _isGroup(after[key])) {
      target[key] = _isGroup(target[key]) ? { ...target[key] } : {};
      const conflict = _applyLevel(target[key], _isGroup(before[key]) ? before[key] : {}, after[key],
        isNamed && _isGroup(named[key]) ? named[key] : {}, `${key}.`);
      if (conflict) return conflict;
      continue;
    }
    if (!isNamed && !isDeepStrictEqual(target[key], before[key])) return prefix + key;
    if (after[key] === undefined) delete target[key]; else target[key] = after[key];
  }
  return null;
}

/**
 * What to save: the config as it is stored now, with only this request's own
 * changes on it.
 *
 * Refuses when `master.lifecycleGeneration` moved since `before` was read: it
 * numbers versions of the `master` settings, and a save decided on one version
 * is not merged onto another. Refuses too when a setting this request changed
 * as a consequence (a model reset because the engine changed, say) was
 * itself changed meanwhile, because that decision no longer holds.
 * @param {object} stored - A config loaded just now; not modified
 * @param {object} before - The config as this request first loaded it
 * @param {object} after - That config with the request's changes made
 * @param {object} named - The settings the request named, and only those the
 *   route accepts
 * @returns {{config: object}|{conflict: string}} The config to save, or the
 *   setting that changed meanwhile
 */
function applyChanges(stored, before, after, named) {
  const generation = (config) => (_isGroup(config.master) ? config.master.lifecycleGeneration : undefined);
  if (generation(stored) !== generation(before)) return { conflict: 'master.lifecycleGeneration' };
  const config = { ...stored };
  const conflict = _applyLevel(config, before, after, named, '');
  return conflict ? { conflict } : { config };
}

module.exports = { MAX_WAIT_MS, CHANGED_MESSAGE, acquire, applyChanges };
