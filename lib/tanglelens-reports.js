'use strict';

/**
 * The sprint reports TangleLens reads: the ones the public site serves (#4340).
 *
 * The audience page answers people without an account, so nothing unpublished
 * may reach the index. This module takes the reports from the public site
 * itself, `https://<owner>.github.io/<repo>/reports/`, without any login data:
 * what it can read there, a stranger can read too. It never reads the shared
 * report folder, the checkout, or any other folder.
 *
 * A copy is kept in `dir`, so that the answers survive a restart and a missing
 * network. `list.json` names each page with its version, address, time and
 * checksum. A file that is not on the list, or whose bytes do not have the
 * listed checksum, is not indexed.
 *
 * Nothing is fetched until an operator asks (see `lib/tanglelens-routes.js`).
 * The site counts as being there only when at least one report could be read:
 * while it publishes, it is away for a moment, and that can begin right after
 * the hub page answered. Otherwise the copy stays as it is, and its date is
 * told. When the site is there, a kept report leaves the index and the folder
 * if its own address answers that there is no page, or if the hub page lists
 * reports and this one is not among the newest of them. A hub page that is
 * missing or lists nothing says nothing about a single report.
 *
 * @module lib/tanglelens-reports
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const engine = require('./tanglelens-engine');

/** How many of the newest reports are kept. */
const MAX_REPORTS = 12;

/** Largest page that is read, the same limit the indexer has for a file. */
const MAX_PAGE_BYTES = 1000000;

/** How long one page may take, headers and body together. */
const ANSWER_MS = 10000;

/** An automatic loading comes at most once in this time. The button is not held back. */
const AUTO_LOAD_MS = 10 * 60 * 1000;

/** The file that names the kept pages. */
const LIST_FILE = 'list.json';

/** Said when the hub page is missing or lists no report. */
const NO_LIST = 'The list of reports on the public site could not be read.';

/** A released version, as a report folder is named. */
const VERSION = /^v\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/** A link of the hub page to one report. Only the version is taken from it, never the address. */
const HUB_LINK = /\bhref\s*=\s*["']\.\/(v\d{1,4}\.\d{1,4}\.\d{1,4})\/["']/g;

/** The names this module writes: the list, a page, and either of them while it is being written. */
const OWN_FILE = /^(?:list\.json|v\d{1,4}\.\d{1,4}\.\d{1,4}\.[0-9a-f]{16}\.html)(?:\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp)?$/;

/**
 * The public address of a repository's reports.
 * @param {string} repo - `owner/name`.
 * @returns {string}
 */
function siteFor(repo) {
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(repo || '');
  if (!match) throw new TypeError('repo must be owner/name');
  return `https://${match[1].toLowerCase()}.github.io/${match[2]}/reports/`;
}

/**
 * Newest version first.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function byNewest(a, b) {
  const left = a.slice(1).split('.').map(Number);
  const right = b.slice(1).split('.').map(Number);
  return right[0] - left[0] || right[1] - left[1] || right[2] - left[2];
}

/**
 * The newest versions the hub page links.
 * @param {string} hub - The hub page's HTML.
 * @returns {string[]}
 */
function publishedVersions(hub) {
  return [...new Set([...hub.matchAll(HUB_LINK)].map((match) => match[1]))].sort(byNewest).slice(0, MAX_REPORTS);
}

/**
 * @param {Buffer} bytes
 * @returns {string}
 */
function digest(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * The file one listed page is kept in. The name holds the checksum, so a new
 * page never overwrites the one the current list still names.
 * @param {{version: string, sha256: string}} entry
 * @returns {string}
 */
function fileOf(entry) {
  return `${entry.version}.${entry.sha256.slice(0, 16)}.html`;
}

/**
 * Whether a row of the list can be used. The file name is built from it.
 * @param {unknown} entry
 * @returns {boolean}
 */
function isEntry(entry) {
  return Boolean(entry) && typeof entry === 'object' && VERSION.test(entry.version)
    && /^[0-9a-f]{64}$/.test(entry.sha256) && !Number.isNaN(Date.parse(entry.fetchedAt));
}

/**
 * A time as the operator reads it.
 * @param {number} time
 * @returns {string}
 */
function minuteOf(time) {
  const iso = new Date(time).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * Read one public page. No login data is sent, and a redirect is refused, so
 * the answer can only come from the address that was asked.
 * @param {function} fetchImpl
 * @param {string} url
 * @returns {Promise<Buffer|null>} The page, or null when the site says there is none.
 * @throws {Error} When there is no usable answer.
 */
async function readPublic(fetchImpl, url) {
  const res = await fetchImpl(url, {
    credentials: 'omit',
    redirect: 'error',
    headers: { accept: 'text/html' },
    signal: AbortSignal.timeout(ANSWER_MS)
  });
  if (res.status === 404 || res.status === 410) return null;
  if (res.status !== 200) throw new Error(`the site answered ${res.status}`);
  const parts = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.length;
    if (size > MAX_PAGE_BYTES) throw new Error(`the page is larger than ${MAX_PAGE_BYTES} bytes`);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/**
 * The published reports of one repository, with the index the queries use.
 * @param {object} options
 * @param {string} options.repo - `owner/name`.
 * @param {function(): string} options.dir - This module's own folder, asked for at first use. The first loading creates it.
 * @param {function} [options.fetch] - Production uses the global `fetch`.
 * @param {function(): number} [options.now]
 * @param {{warn: function}} [options.log]
 * @returns {{restore: function(): Promise<void>, load: function({auto?: boolean}=): Promise<object>, status: function(): object, index: function(): object}}
 */
function createPublishedReports(options) {
  const { repo } = options;
  const site = siteFor(repo);
  let dir = '';
  const fetchImpl = options.fetch || ((...args) => fetch(...args));
  const now = options.now || Date.now;
  const log = options.log || { warn() {} };
  /** The loaded pages by version: the row of the list, and what the indexer made of the page. */
  let pages = new Map();
  let merged = { reports: [], evidence: [] };
  let loadedAt = '';
  let askedAt = null;
  let note = 'No reports are loaded yet.';
  let restored = null;
  let reading = false;
  let running = null;

  /**
   * Take a set of pages as the current one. The newest report is listed first.
   * @param {Map<string, {entry: object, indexed: object}>} next
   * @returns {void}
   */
  function use(next) {
    pages = next;
    merged = engine.mergeIndexes([...next.values()].map((page) => page.indexed));
    merged.reports.sort((a, b) => byNewest(a.id, b.id));
  }

  /**
   * @param {{version: string}} entry
   * @param {Buffer} bytes
   * @returns {{entry: object, indexed: object}}
   */
  function pageOf(entry, bytes) {
    return { entry, indexed: engine.indexPage(entry.version, bytes.toString('utf8'), `${site}${entry.version}/`, { repo }) };
  }

  /**
   * What is loaded, in words. The times are those of the pages themselves, so
   * a copy that a later loading could not renew keeps its own date.
   * @returns {string}
   */
  function loadedText() {
    const versions = [...pages.keys()].sort(byNewest);
    const range = versions.length === 1 ? versions[0] : `${versions[versions.length - 1]} to ${versions[0]}`;
    const times = [...pages.values()].map((page) => Date.parse(page.entry.fetchedAt));
    const [first, last] = [minuteOf(Math.min(...times)), minuteOf(Math.max(...times))];
    const read = first === last ? `read ${first}` : `read between ${first} and ${last}`;
    return `${versions.length} published ${versions.length === 1 ? 'report' : 'reports'} (${range}), ${read}`;
  }

  /**
   * Read the kept copy. A missing or foreign list is an empty copy.
   * @returns {Promise<void>}
   */
  async function readCopy() {
    let list = null;
    try {
      list = JSON.parse(await fs.readFile(path.join(dir, LIST_FILE), 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn('TangleLens: the list of kept reports is not readable', { error: err.message });
      return;
    }
    if (!list || list.site !== site || !Array.isArray(list.reports) || Number.isNaN(Date.parse(list.loadedAt))) return;
    const kept = new Map();
    for (const entry of list.reports.filter(isEntry).slice(0, MAX_REPORTS)) {
      try {
        const file = path.join(dir, fileOf(entry));
        if ((await fs.stat(file)).size > MAX_PAGE_BYTES) continue;
        const bytes = await fs.readFile(file);
        if (digest(bytes) === entry.sha256) kept.set(entry.version, pageOf(entry, bytes));
      } catch (err) {
        log.warn('TangleLens: a kept report is not readable', { version: entry.version, error: err.message });
      }
    }
    loadedAt = new Date(list.loadedAt).toISOString();
    askedAt = Date.parse(loadedAt);
    use(kept);
    if (pages.size > 0) note = `${loadedText()}.`;
  }

  /**
   * Read the kept copy, once. It asks no site.
   * @returns {Promise<void>}
   */
  function restore() {
    if (!restored) {
      dir = options.dir();
      reading = true;
      restored = readCopy().finally(() => { reading = false; });
    }
    return restored;
  }

  /**
   * Write beside, then rename, so that no reader sees half a file.
   * @param {string} name
   * @param {Buffer|string} content
   * @returns {Promise<void>}
   */
  async function writeWhole(name, content) {
    const beside = path.join(dir, `${name}.${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(beside, content, { mode: 0o600 });
      await fs.rename(beside, path.join(dir, name));
    } catch (err) {
      await fs.rm(beside, { force: true });
      throw err;
    }
  }

  /**
   * Keep the loaded pages on disk: the new pages, then the list, then remove
   * what the list no longer names. A stop in between leaves a list whose pages
   * are all there.
   * @param {Map<string, Buffer>} fresh - Pages read just now, by version.
   * @returns {Promise<void>}
   */
  async function keepCopy(fresh) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const entries = [...pages.values()].map((page) => page.entry);
    for (const entry of entries) {
      if (fresh.has(entry.version)) await writeWhole(fileOf(entry), fresh.get(entry.version));
    }
    await writeWhole(LIST_FILE, `${JSON.stringify({ site, loadedAt, reports: entries }, null, 2)}\n`);
    const named = new Set([LIST_FILE, ...entries.map(fileOf)]);
    for (const name of await fs.readdir(dir)) {
      if (!named.has(name) && OWN_FILE.test(name)) await fs.rm(path.join(dir, name), { force: true });
    }
  }

  /**
   * One loading from the public site.
   * @returns {Promise<void>}
   */
  async function run() {
    const at = new Date(now()).toISOString();
    let hub = null;
    try {
      hub = await readPublic(fetchImpl, site);
    } catch (err) {
      log.warn('TangleLens: the public report site gave no usable answer', { site, error: err.message });
      note = pages.size > 0
        ? `The public site did not answer. In use: ${loadedText()}.`
        : 'The public site did not answer, so no reports are loaded.';
      return;
    }
    const listed = hub ? publishedVersions(hub.toString('utf8')) : [];
    const versions = listed.length > 0 ? listed : [...pages.keys()];
    const next = new Map();
    const fresh = new Map();
    let missed = 0;
    for (const version of versions) {
      try {
        const bytes = await readPublic(fetchImpl, `${site}${version}/`);
        if (bytes) {
          const entry = { version, url: `${site}${version}/`, sha256: digest(bytes), bytes: bytes.length, fetchedAt: at };
          next.set(version, pageOf(entry, bytes));
          fresh.set(version, bytes);
        }
      } catch (err) {
        log.warn('TangleLens: a published report was not read', { version, error: err.message });
        missed += 1;
        if (pages.has(version)) next.set(version, pages.get(version));
      }
    }
    if (listed.length === 0) log.warn('TangleLens: the public list of reports is missing or empty', { site });
    if (fresh.size === 0) {
      log.warn('TangleLens: not one published report could be read', { site, listed: listed.length });
      const why = listed.length === 0 ? NO_LIST
        : `The public site lists ${listed.length} ${listed.length === 1 ? 'report' : 'reports'}, but none could be read.`;
      note = `${why} ${pages.size > 0 ? `In use: ${loadedText()}` : 'No reports are loaded'}.`;
      return;
    }
    loadedAt = at;
    use(next);
    note = listed.length === 0 ? `${NO_LIST} In use: ${loadedText()}.` : `${loadedText()}.`;
    if (missed > 0) note += ` ${missed} of ${versions.length} could not be read this time.`;
    try {
      await keepCopy(fresh);
    } catch (err) {
      log.warn('TangleLens: the reports could not be kept on disk', { error: err.message });
      note += ' They could not be saved, so a restart loses them.';
    }
  }

  /**
   * Load the published reports. A second call joins the one that runs.
   * `status()` says that it is loading from the moment of the call.
   * @param {{auto?: boolean}} [how] - `auto` for the loading a page starts by itself.
   * @returns {Promise<object>} The status afterwards. It does not reject.
   */
  async function load(how = {}) {
    if (!running) {
      running = (async () => {
        await restore();
        if (how.auto && askedAt !== null && now() - askedAt < AUTO_LOAD_MS) return;
        askedAt = now();
        await run();
      })().catch((err) => {
        log.warn('TangleLens: the reports could not be loaded', { error: err.message });
        note = 'The reports could not be loaded. The server log says why.';
      }).finally(() => { running = null; });
    }
    await running;
    return status();
  }

  /**
   * What the presenter page shows.
   * @returns {{loading: boolean, message: string, site: string, loadedAt: string|null, reports: number}}
   */
  function status() {
    let message = note;
    if (running) message = 'Loading the published reports…';
    else if (reading) message = 'Reading the kept reports…';
    return {
      loading: running !== null || reading,
      message,
      site,
      loadedAt: loadedAt || null,
      reports: pages.size
    };
  }

  return { restore, load, status, index: () => merged };
}

module.exports = { createPublishedReports, siteFor, publishedVersions, MAX_REPORTS, MAX_PAGE_BYTES, AUTO_LOAD_MS };
