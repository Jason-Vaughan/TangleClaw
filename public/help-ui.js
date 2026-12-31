/*
 * In-app help for the dashboard (#3486): the `?` Help drawer and the
 * workspace's Help tab, the `?` beside each setting, "Show me", and the
 * screen-share privacy mask.
 *
 * Reads only. Everything here is a GET against `/api/v6/help/*` (#3485), or
 * against the older `/api/v6/kb/search` when a server does not have those
 * routes yet; a part that needs a missing route says so instead of guessing.
 * The page sends them with `tcFetch` (`public/api-helper.js`), as it does all
 * its requests: over plain http the server knows the dashboard only by the
 * label that adds, and an ended session leads to the sign-in page.
 * Nothing here saves a setting, starts a session or stops one.
 *
 * Settings are found by the `data-tc-setting="<registry key>"` anchors in
 * `public/ui.js`, tabs and header panels by `data-tc-tab` / `data-tc-panel` in
 * `public/index.html`. {@link SETTINGS} lists the settings "Show me" can reach,
 * so a target is always looked up, never built into a selector.
 *
 * Exposed on `window` for the page and through `module.exports` for tests, the
 * same shape as `public/next-markdown.js`.
 */
(function (global) {
  'use strict';

  /** The settings that have a control in each settings window, by registry key. */
  const SETTINGS = Object.freeze({
    global: Object.freeze(['theme', 'peekMode', 'chimeMuted', 'projectsDir', 'portScannerEnabled', 'portScannerIntervalMs',
      'diskWarningThresholdPercent', 'defaultEngine', 'defaultModel', 'defaultEffort', 'serviceTokenEnabled',
      'bindAllInterfaces', 'stripAiCoauthors']),
    project: Object.freeze(['engine', 'defaultLaunchMode', 'showLaunchModePicker', 'silentPrime', 'releaseMode',
      'wrapKeepSessionRunning', 'tags', 'versionFilePath', 'featureIndexEnabled', 'projectMapEnabled', 'evalAuditMode',
      'acceptFolderTrust', 'mayMergePrs', 'provenanceWatermark'])
  });

  /**
   * Elements that get their anchor here rather than in ui.js's markup: the
   * model and effort pickers, whose one renderer is shared, and Eval Audit,
   * whose key ui.js may name only where it asks whether the setting applies.
   * Element id to registry key.
   */
  const ANCHOR_BY_ID = Object.freeze({ gsDefaultModel: 'defaultModel', gsDefaultEffort: 'defaultEffort', settingsEvalAuditContainer: 'evalAuditMode' });

  /** The settings window each scope lives in. */
  const SETTINGS_MODAL = Object.freeze({ global: 'globalSettingsModal', project: 'settingsModal' });

  /**
   * Header panels "Show me" may open. The Admin Fleet and the Advisor are
   * left out on purpose: opening either one starts its session, so for them it
   * only points at the button.
   */
  const OPENABLE_PANELS = Object.freeze(['ports', 'usage', 'groups', 'openclaw', 'audit', 'recovery', 'rules']);

  /** 404 codes that mean "the route is there, the thing is not". Any other 404 means the route is not there. */
  const HELP_404_CODES = Object.freeze(['TOPIC_NOT_FOUND', 'SETTING_NOT_FOUND', 'PROJECT_NOT_FOUND', 'VERSION_NOT_COVERED']);

  /** Where the privacy mask's on/off choice is kept, in this browser only. */
  const PRIVACY_KEY = 'tc_privacyBlur';

  /** Account and host names too general to identify anyone; masking them would blank ordinary words. */
  const GENERIC_NAMES = Object.freeze(['shared', 'public', 'guest', 'admin', 'administrator', 'user', 'root', 'operator', 'localhost', 'www']);

  // ── Text ──

  /**
   * Escape the five characters that let text become markup.
   * @param {*} s
   * @returns {string}
   */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /**
   * Inline marks on text that is ALREADY escaped: code, bold, links, and an
   * image's alternative text. One pass, so a mark inside a code span stays
   * literal. Only an http(s) address becomes a link; any other target keeps
   * its words and loses the link.
   * @param {string} escaped
   * @returns {string}
   */
  function inlineMarks(escaped) {
    return escaped.replace(/`([^`]+)`|\*\*([^*]+)\*\*|(!?)\[([^\]]*)\]\(([^)\s]*)\)/g, (_m, code, bold, image, label, href) => {
      if (code !== undefined) return `<code>${code}</code>`;
      if (bold !== undefined) return `<strong>${inlineMarks(bold)}</strong>`;
      if (!image && /^https?:\/\//i.test(href)) return `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      return label;
    });
  }

  /**
   * Render a help page's Markdown to HTML. The source is escaped before any
   * mark is applied, so no HTML in it survives.
   * @param {string} src
   * @returns {string}
   */
  function renderMarkdown(src) {
    const out = [];
    const lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
    let para = [];
    let list = null;
    /** Write out the paragraph and list collected so far. */
    const flush = () => {
      if (para.length) out.push(`<p>${inlineMarks(esc(para.join(' ')))}</p>`);
      if (list) out.push(`<${list.tag}>${list.items.map((t) => `<li>${inlineMarks(esc(t))}</li>`).join('')}</${list.tag}>`);
      para = [];
      list = null;
    };
    /** @param {string} row @returns {string[]} A table row's cells. */
    const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const text = line.trim();
      if (/^(```|~~~)/.test(text)) {
        flush();
        const fence = text.slice(0, 3);
        const body = [];
        for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) body.push(lines[i]);
        out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
        continue;
      }
      if (!text) { flush(); continue; }
      const heading = text.match(/^#{1,6}\s+(.*)$/);
      if (heading) { flush(); out.push(`<h5>${inlineMarks(esc(heading[1]))}</h5>`); continue; }
      if (text.startsWith('|') && /^\|?[\s:|-]+$/.test((lines[i + 1] || '').trim()) && (lines[i + 1] || '').includes('-')) {
        flush();
        const head = cells(text);
        const rows = [];
        for (i += 2; i < lines.length && lines[i].trim().startsWith('|'); i++) rows.push(cells(lines[i]));
        i--;
        out.push(`<div class="tc-help-table"><table><thead><tr>${head.map((c) => `<th>${inlineMarks(esc(c))}</th>`).join('')}</tr></thead>`
          + `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inlineMarks(esc(c))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
        continue;
      }
      const item = text.match(/^(?:([-*+])|\d+[.)])\s+(.*)$/);
      if (item) {
        const tag = item[1] ? 'ul' : 'ol';
        if (para.length || (list && list.tag !== tag)) flush();
        if (!list) list = { tag, items: [] };
        list.items.push(item[2]);
      } else if (list && /^\s/.test(line)) {
        list.items[list.items.length - 1] += ` ${text}`;
      } else {
        if (list) flush();
        para.push(text.replace(/^>\s?/, ''));
      }
    }
    flush();
    return out.join('');
  }

  /**
   * A short plain-text piece of a section, around the first word searched for.
   * @param {string} text
   * @param {string} query
   * @returns {string}
   */
  function excerpt(text, query) {
    const plain = String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^\s*[-+]\s+|[-:]{3,}/gm, '').replace(/[`*|#>]/g, '').replace(/\s+/g, ' ').trim();
    const LENGTH = 200;
    if (plain.length <= LENGTH) return plain;
    const lower = plain.toLowerCase();
    const hits = String(query || '').toLowerCase().split(/\s+/).filter(Boolean).map((w) => lower.indexOf(w)).filter((n) => n >= 0);
    let start = hits.length ? Math.max(0, Math.min(...hits) - 60) : 0;
    if (start > 0) start = plain.indexOf(' ', start) + 1;
    return `${start > 0 ? '… ' : ''}${plain.slice(start, start + LENGTH).trim()} …`;
  }

  // ── Reading the help routes ──

  /**
   * GET one help address.
   * @param {function} fetchFn
   * @param {string} url
   * @returns {Promise<{state: 'ok', data: object}|{state: 'absent'}|{state: 'error', message: string}>}
   *   `absent` when this server has no such route.
   */
  async function readHelp(fetchFn, url) {
    let res;
    try {
      res = await fetchFn(url, { headers: { Accept: 'application/json' } });
    } catch (err) {
      return { state: 'error', message: `Could not reach TangleClaw (${err.message}).` };
    }
    let body = null;
    try {
      body = await res.json();
    } catch (err) {
      if (res.ok) return { state: 'error', message: `The help answer could not be read (${err.message}).` };
    }
    if (res.ok && body) return { state: 'ok', data: body };
    if (res.status === 404 && !(body && HELP_404_CODES.includes(body.code))) return { state: 'absent' };
    if (res.status === 401) return { state: 'error', message: 'Sign in to read the help.' };
    return { state: 'error', message: (body && body.error) || `The help could not be read (status ${res.status}).` };
  }

  /**
   * Search the help, falling back to the manual search older servers have.
   * @param {function} fetchFn
   * @param {string} query
   * @returns {Promise<object>} {@link readHelp}'s answer, with `manualOnly: true` when it came from the fallback.
   */
  async function searchHelp(fetchFn, query) {
    const q = encodeURIComponent(query);
    const full = await readHelp(fetchFn, `/api/v6/help/search?q=${q}&budget=2048`);
    if (full.state !== 'absent') return full;
    return { ...await readHelp(fetchFn, `/api/v6/kb/search?q=${q}&budgetTokens=2048`), manualOnly: true };
  }

  // ── Settings ──

  /**
   * The setting a registry section is about, when "Show me" can reach it.
   * @param {string} pageId - `settings-registry-global` or `settings-registry-project`
   * @param {string} heading - For example ``Theme (`theme`)``
   * @returns {string|null} A target such as `global.theme`
   */
  function targetOfSection(pageId, heading) {
    const scope = String(pageId).replace(/^settings-registry-/, '');
    const key = (String(heading).match(/\(`?([A-Za-z]\w*)`?\)\s*$/) || [])[1];
    return Object.prototype.hasOwnProperty.call(SETTINGS, scope) && SETTINGS[scope].includes(key) ? `${scope}.${key}` : null;
  }

  /**
   * A setting's value in words.
   * @param {*} value
   * @returns {string}
   */
  function showValue(value) {
    if (value === true) return 'On';
    if (value === false) return 'Off';
    if (value === null || value === undefined || value === '') return 'Not set';
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return text.length > 160 ? `${text.slice(0, 157)}...` : text;
  }

  /**
   * The rows a setting's popover shows. Only what the server sent: a value it
   * withheld is said to be withheld, and a field it does not send is left out.
   * @param {object} entry - One entry of `GET /api/v6/help/setting/:key`
   * @returns {Array<[string, string]>}
   */
  function settingFacts(entry) {
    const rows = [];
    if (entry.redacted) rows.push(['Now', entry.configured === undefined ? 'Hidden' : `${entry.configured ? 'Set' : 'Not set'} (the value is never shown)`]);
    else if ('value' in entry) rows.push(['Now', showValue(entry.value)]);
    if ('default' in entry) rows.push(['Default', showValue(entry.default)]);
    const from = { default: 'The built-in default', configured: 'Set for this whole install', override: 'Set for this project' }[entry.provenance];
    if (from) rows.push(['Comes from', from]);
    if (typeof entry.riskLevel === 'string' && entry.riskLevel) rows.push(['Risk', entry.riskLevel]);
    if (entry.restart) rows.push(['Takes effect', 'After TangleClaw restarts']);
    return rows;
  }

  /**
   * The label of an anchored setting: inside it, or beside it when the anchor
   * is the control itself ({@link ANCHOR_BY_ID}).
   * @param {object} anchor
   * @returns {object|null}
   */
  function labelOf(anchor) {
    const sibling = anchor.previousElementSibling;
    if (/^(SELECT|INPUT)$/.test(anchor.tagName)) return sibling && sibling.classList.contains('tc-help-btn') ? sibling.previousElementSibling : sibling;
    return anchor.querySelector('.form-label, .gs-toggle-label');
  }

  // ── Show me ──

  /**
   * "Show me": bring one known control on screen and ring it.
   * @param {object} env
   * @param {Document} env.document
   * @param {object} env.page - The page's own functions: `openGlobalSettings()`, `openSettings(name)`,
   *   `showGlobalTab(category)`, `showProjectTab(category)`, `projects()`, `settingsProject()`
   * @param {function(number): Promise<void>} [env.wait]
   * @param {function(): boolean} [env.reducedMotion]
   * @returns {{plan: function, show: function, end: function, active: function}}
   */
  function createSpotlight(env) {
    const doc = env.document;
    const page = env.page;
    const wait = env.wait || ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
    let current = null;
    let run = 0;

    /** @param {string} reason @param {string} message @param {object} [more] @returns {object} */
    const refuse = (reason, message, more) => ({ ok: false, reason, message, ...more });

    /**
     * The one element carrying an anchor value, compared as data.
     * @param {string} attr
     * @param {string} value
     * @param {object} [root]
     * @returns {object|undefined}
     */
    const byAnchor = (attr, value, root) => Array.from((root || doc).querySelectorAll(`[${attr}]`)).find((el) => el.getAttribute(attr) === value);

    /** @param {object} el @returns {boolean} Whether the element is drawn. */
    const drawn = (el) => Boolean(el) && el.getClientRects().length > 0;

    /** @returns {string[]} The ids of the open windows, other than Help itself. */
    const openWindows = () => Array.from(doc.querySelectorAll('.modal-backdrop.open')).map((el) => el.id).filter((id) => id !== 'helpDrawer');

    /**
     * Work out what a target needs, without touching the page.
     * @param {string} targetKey - `theme`, `global.theme`, `project.engine`, `tab.global.security`, `panel.ports`
     * @param {{project?: string}} [opts]
     * @returns {object} A plan, or `{ok: false, reason, message}`
     */
    function plan(targetKey, opts) {
      const key = String(targetKey == null ? '' : targetKey);
      const parts = key.split('.');
      const open = openWindows();
      const busy = refuse('window-open', 'Close the window that is open first, so nothing you typed in it is lost.');
      if (parts.length === 2 && parts[0] === 'panel') {
        if (!byAnchor('data-tc-panel', parts[1])) return refuse('unknown-target', `There is nothing called "${key}" to show.`);
        return open.length ? busy : { ok: true, kind: 'panel', name: parts[1] };
      }
      let scope = null;
      let setting = null;
      let tab = null;
      if (parts.length === 3 && parts[0] === 'tab' && byAnchor('data-tc-tab', `${parts[1]}.${parts[2]}`)) {
        scope = parts[1];
        tab = parts[2];
      } else if (parts.length === 2 && Object.prototype.hasOwnProperty.call(SETTINGS, parts[0]) && SETTINGS[parts[0]].includes(parts[1])) {
        scope = parts[0];
        setting = parts[1];
      } else if (parts.length === 1) {
        scope = Object.keys(SETTINGS).find((s) => SETTINGS[s].includes(key)) || null;
        setting = key;
      }
      if (!scope) return refuse('unknown-target', `There is nothing called "${key}" to show.`);
      const windowId = SETTINGS_MODAL[scope];
      if (open.some((id) => id !== windowId)) return busy;
      const found = { ok: true, kind: 'setting', scope, setting, tab, windowId, alreadyOpen: open.includes(windowId) };
      if (scope !== 'project') return found;
      const names = page.projects().map((p) => p.name);
      const asked = opts && opts.project;
      if (found.alreadyOpen) return asked && asked !== page.settingsProject() ? busy : { ...found, project: page.settingsProject() };
      if (asked && !names.includes(asked)) return refuse('unknown-project', `There is no project called "${asked}".`);
      const project = asked || (names.length === 1 ? names[0] : null);
      if (!project) return refuse('project-needed', names.length ? 'This is a project setting. Which project?' : 'This is a project setting, and there is no project yet.', { projects: names });
      return { ...found, project };
    }

    /**
     * Wait for an element to be on the page: some settings are drawn only once
     * their data has loaded.
     * @param {function(): object|undefined} find
     * @param {number} mine - This run's number; a newer run ends the wait
     * @returns {Promise<object|undefined>}
     */
    async function waitFor(find, mine) {
      for (let i = 0; i < 80 && mine === run; i++) {
        const el = find();
        if (el) return el;
        await wait(50);
      }
      return undefined;
    }

    /**
     * Open the header panel a target names and return what to ring.
     * @param {string} name
     * @returns {Promise<object|undefined>}
     */
    async function openPanel(name) {
      const button = byAnchor('data-tc-panel', name);
      const menu = doc.querySelector('.v6-phone-app-menu');
      if (!drawn(button) && drawn(menu)) menu.click();
      if (!OPENABLE_PANELS.includes(name)) return button;
      if (button.getAttribute('aria-expanded') !== 'true') {
        button.click();
        await wait(350); // the panel slides open for 0.3s, and has no height to scroll to before that
      }
      const panel = doc.getElementById(button.getAttribute('aria-controls') || '');
      return drawn(panel) ? panel : button;
    }

    /**
     * Show a target: open its window and tab, scroll to it, ring it, and say
     * what it is. It changes no setting.
     * @param {string} targetKey
     * @param {{caption?: string, project?: string}} [opts]
     * @returns {Promise<{ok: boolean, reason?: string, message?: string}>}
     */
    async function show(targetKey, opts) {
      const p = plan(targetKey, opts);
      if (!p.ok) return p;
      end();
      const mine = ++run;
      let el;
      let name = null;
      if (p.kind === 'panel') {
        el = await openPanel(p.name);
        if (mine !== run) return refuse('replaced', 'Something else was shown instead.');
        // The button's own words, without the count beside them.
        name = Array.from(byAnchor('data-tc-panel', p.name).childNodes).filter((n) => n.nodeType === 3).map((n) => n.data).join(' ');
      } else {
        const showTab = p.scope === 'global' ? page.showGlobalTab : page.showProjectTab;
        const attr = p.scope === 'global' ? 'data-gs-category' : 'data-ps-category';
        if (!p.alreadyOpen) {
          if (p.scope === 'global') page.openGlobalSettings();
          else await page.openSettings(p.project); // its tabs and rows are there once the project has been read
          if (mine !== run) return refuse('replaced', 'Something else was shown instead.');
        }
        const win = doc.getElementById(p.windowId);
        if (p.tab) {
          showTab(p.tab);
          el = byAnchor('data-tc-tab', `${p.scope}.${p.tab}`);
        } else {
          el = await waitFor(() => byAnchor('data-tc-setting', p.setting, win), mine);
          if (mine !== run) return refuse('replaced', 'Something else was shown instead.');
          const section = el && el.closest(`[${attr}]`);
          if (section) showTab(section.getAttribute(attr));
        }
      }
      if (!drawn(el)) return refuse('not-on-page', 'That control is not on the page right now, so there is nothing to point at.');
      el.scrollIntoView({ block: p.kind === 'panel' ? 'nearest' : 'center', behavior: env.reducedMotion && env.reducedMotion() ? 'auto' : 'smooth' });
      el.classList.add('tc-spotlight');
      // Without a label, as where a fleet decides the value, the first term names it: all the text at once would run together.
      const caption = (opts && opts.caption) || `Here it is: ${(name || (labelOf(el) || el.querySelector('dt') || el).textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60)}`;
      current = { el, bar: captionBar(el, caption) };
      // The ? stands before a field whose label is above it: it is only the choice where nothing else can be used.
      const controls = [el, ...Array.from(el.querySelectorAll('select, input, textarea, button'))]
        .filter((c) => /^(SELECT|INPUT|TEXTAREA|BUTTON)$/.test(c.tagName) && !c.disabled && drawn(c));
      const control = controls.find((c) => !c.classList.contains('tc-help-btn')) || controls[0];
      if (control) control.focus({ preventScroll: true });
      return { ok: true };
    }

    /**
     * The caption, with its own way out, inside the window that holds the
     * control so the keyboard can reach it.
     * @param {object} el
     * @param {string} caption
     * @returns {object}
     */
    function captionBar(el, caption) {
      const bar = doc.createElement('div');
      bar.className = 'tc-spotlight-caption';
      const text = doc.createElement('span');
      text.setAttribute('role', 'status');
      const done = doc.createElement('button');
      done.type = 'button';
      done.className = 'btn btn-compact';
      done.textContent = 'Done';
      done.addEventListener('click', end);
      bar.appendChild(text);
      bar.appendChild(done);
      (el.closest('[role="dialog"]') || doc.body).appendChild(bar);
      text.textContent = caption;
      return bar;
    }

    /** Take the ring and caption away. */
    function end() {
      if (!current) return;
      current.el.classList.remove('tc-spotlight');
      current.bar.remove();
      current = null;
    }

    return { plan, show, end, active: () => Boolean(current) };
  }

  // ── Screen-share privacy mask ──

  /**
   * Where a text gives away a path, a tailnet, home network or email address, or a known name.
   * Every open-ended repeat that can start in mid-word has a limit: without one, a
   * long unbroken word takes time by the square of its length, on every key typed.
   * @param {string} text
   * @param {Iterable<string>} [names] - Account and host names learned so far
   * @returns {Array<[number, number]>} Start and end offsets, in order, not overlapping
   */
  function findPrivate(text, names) {
    const src = String(text || '');
    const found = [];
    // The first group is what comes before, so no lookbehind is needed: older
    // Safari cannot parse one, and a parse error would take the whole file down.
    const patterns = [
      /(^|[^\w.~/])((?:file:\/\/)?(?:~|\/(?:Users|home|Volumes|root|private|var\/folders))\/[^\s"'<>|]*|[A-Za-z]:\\Users\\[^\s"'<>|]*)/g,
      /(^|[^\w.-])((?:[a-z]{1,10}:\/\/)?(?:[\w-]+\.)+ts\.net(?::\d+)?(?:\/[^\s"'<>|]*)?)/gi,
      /(^|[^\w.-])((?:[a-z]{1,10}:\/\/)?[\w-]+\.local(?::\d+)?)(?![\w-]|\.\w)/gi,
      /(^|[^\d.])((?:[a-z]{1,10}:\/\/)?(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|192\.168|172\.(?:1[6-9]|2\d|3[01])|10\.\d{1,3})\.\d{1,3}\.\d{1,3}(?::\d+)?)(?![\d.]*\d)/gi,
      /(^|[^\w:])((?:[a-z]{1,10}:\/\/)?\[?fd7a:115c:a1e0:[\da-f:]*\]?(?::\d+)?)/gi,
      /(^|[^\w.+-])([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g,
      /(\bssh\s(?:[^\n]{0,300}?\s)??)([\w.-]{1,64}@[\w.-]+)/g
    ];
    // A text that is nothing but a path may have spaces in it: take it whole.
    if (/^\s*(?:~|\/(?:Users|home|Volumes))\//.test(src)) found.push([0, src.length]);
    for (const name of names || []) {
      patterns.push(new RegExp(`(^|[^A-Za-z0-9])(${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?![A-Za-z0-9])`, 'gi'));
    }
    for (const re of patterns) {
      for (let m = re.exec(src); m; m = re.exec(src)) {
        const start = m.index + m[1].length;
        let end = start + m[2].length;
        while (end > start && '.,;:)]'.includes(src[end - 1])) end--;
        if (end > start) found.push([start, end]);
        re.lastIndex = Math.max(end, m.index + 1);
      }
    }
    found.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [];
    for (const r of found) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else merged.push([...r]);
    }
    return merged;
  }

  /**
   * The account and host names a text gives away, to mask wherever they stand alone.
   * @param {string} text
   * @returns {string[]}
   */
  function learnNames(text) {
    const src = String(text || '');
    const out = [];
    for (const m of src.matchAll(/(?:\/(?:Users|home)\/|:\\Users\\)([^\s/\\"'<>|:,;)]+)/g)) out.push(m[1]);
    for (const m of src.matchAll(/([\w-]{1,63})\.([\w-]{1,63})\.ts\.net/gi)) out.push(m[1], m[2]);
    return out.filter((n) => n.length >= 3 && !GENERIC_NAMES.includes(n.toLowerCase()));
  }

  /**
   * The privacy mask. It paints over private text with the browser's highlight
   * registry, which leaves the page's own elements alone, so nothing that
   * redraws the page has to know about it. A browser without that registry
   * gets the whole element masked instead.
   *
   * What the page knows to be private it marks: `data-tc-private` on a text or
   * a field is hidden by the style sheet alone while the mask is on, whatever it
   * holds and however it got there; `data-tc-private="name"` is hidden wherever
   * else it stands too; `data-tc-private-title` is for a tooltip. The patterns
   * are for free text. A script that fills free-text fields has to say so with a
   * `tc:filled` event on them, or on what holds them: setting `.value` changes
   * no attribute and sends no event of its own.
   * @param {object} env
   * @param {Document} env.document
   * @param {object} env.window
   * @param {{getItem: function, setItem: function}|null} env.storage
   * @returns {{on: function(): boolean, set: function(boolean): void, restore: function(): void}}
   */
  function createPrivacyMask(env) {
    const doc = env.document;
    const win = env.window;
    const paints = Boolean(win.CSS && win.CSS.highlights && win.Highlight && win.StaticRange);
    const highlight = paints ? new win.Highlight() : null;
    const tracked = new Map();
    const titles = new Map();
    const names = new Set();
    /** How many texts keep an element covered as a whole. */
    const held = new Map();
    let observer = null;

    /** @param {object} node Forget what was masked in one text node. */
    const forget = (node) => {
      const was = tracked.get(node);
      if (!was) return;
      tracked.delete(node);
      if (was.ranges) {
        was.ranges.forEach((r) => highlight.delete(r));
        return;
      }
      // Another text in the same element, or another option, may still be private.
      held.set(was.el, held.get(was.el) - 1);
      if (held.get(was.el) > 0) return;
      held.delete(was.el);
      was.el.classList.remove(was.cls);
    };

    /**
     * Cover a whole element for a text in it.
     * @param {object} node
     * @param {object} el
     * @param {string} cls
     */
    const coverWhole = (node, el, cls) => {
      el.classList.add(cls);
      held.set(el, (held.get(el) || 0) + 1);
      tracked.set(node, { el, cls });
    };

    /**
     * Learn the names in a text.
     * @param {string} text
     * @param {object|null} [parent] - The element it stands in; one marked as a name is learned whole
     * @returns {boolean} Whether any was new
     */
    const learn = (text, parent) => {
      const before = names.size;
      learnNames(text).forEach((n) => names.add(n));
      const who = parent && parent.closest('[data-tc-private="name"]') ? text.trim() : '';
      if (who.length >= 3 && !GENERIC_NAMES.includes(who.toLowerCase())) names.add(who);
      return names.size > before;
    };

    /** @param {object} node Mask one text node. */
    const maskText = (node) => {
      forget(node);
      const parent = node.parentElement;
      if (!parent || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(parent.tagName)) return;
      const spans = findPrivate(node.data, names);
      if (!spans.length) return;
      if (parent.tagName === 'OPTION') {
        const select = parent.closest('select');
        if (select) coverWhole(node, select, 'tc-private-field');
        return;
      }
      if (!paints) {
        coverWhole(node, parent, 'tc-private-text');
        return;
      }
      tracked.set(node, { ranges: spans.map(([startOffset, endOffset]) => {
        const range = new win.StaticRange({ startContainer: node, startOffset, endContainer: node, endOffset });
        highlight.add(range);
        return range;
      }) });
    };

    /** @param {object} el Mask what an element shows outside its text: a field's value and a tooltip. */
    const maskElement = (el) => {
      if (/^(INPUT|TEXTAREA)$/.test(el.tagName) && el.type !== 'password') {
        el.classList.toggle('tc-private-field', findPrivate(el.value, names).length > 0);
      }
      const now = el.getAttribute('title');
      const was = titles.get(el);
      // Not what was put there, so the page has changed it since: the old one is gone.
      if (was && was.shown !== now) titles.delete(el);
      if (!now) return;
      const title = titles.has(el) ? was.title : now;
      const spans = el.hasAttribute('data-tc-private-title') ? [[0, title.length]] : findPrivate(title, names);
      if (!spans.length) return;
      const shown = spans.reduceRight((t, [a, b]) => `${t.slice(0, a)}•••${t.slice(b)}`, title);
      titles.set(el, { title, shown });
      if (shown !== now) el.setAttribute('title', shown);
    };

    /**
     * Every text in a part of the page, for learning names before masking.
     * @param {object} root
     * @returns {{texts: object[], elements: object[]}}
     */
    const collect = (root) => {
      if (root.nodeType === 3) return { texts: [root], elements: [] };
      if (root.nodeType !== 1) return { texts: [], elements: [] };
      const texts = [];
      const walker = doc.createTreeWalker(root, 4);
      while (walker.nextNode()) texts.push(walker.currentNode);
      return { texts, elements: [root, ...root.querySelectorAll('input, textarea, [title]')] };
    };

    /** @param {object[]} roots Mask parts of the page; all of it again if they gave away a new name. */
    const scan = (roots) => {
      const parts = roots.map(collect);
      const fresh = parts.map((p) => {
        const inText = p.texts.map((n) => learn(n.data, n.parentElement)).some(Boolean);
        return p.elements.map((e) => learn(`${e.value || ''} ${e.getAttribute('title') || ''}`)).some(Boolean) || inText;
      }).some(Boolean);
      (fresh && roots[0] !== doc.body ? [collect(doc.body)] : parts).forEach((p) => {
        p.texts.forEach(maskText);
        p.elements.forEach(maskElement);
      });
    };

    /** @param {object[]} records What changed on the page, seen before it is painted. */
    const onChange = (records) => {
      const roots = new Set();
      let removed = false;
      for (const r of records) {
        if (r.type === 'childList') {
          r.addedNodes.forEach((n) => roots.add(n));
          removed = removed || r.removedNodes.length > 0;
        } else {
          roots.add(r.target);
        }
      }
      if (removed) {
        [...tracked.keys()].forEach((n) => { if (!n.isConnected) forget(n); });
        [...titles.keys()].forEach((el) => { if (!el.isConnected) titles.delete(el); });
      }
      const live = [...roots].filter((n) => n.isConnected);
      if (live.length) scan(live);
    };

    /** @param {Event} e A field being typed in, or fields a script has filled. */
    const onInput = (e) => { if (e.target && e.target.tagName) scan([e.target]); };

    // Raw is unavailable until storage has been read successfully. Hide first,
    // then notify the shell synchronously, before scanning or redrawing the page.
    const allowRaw = (allow) => {
      doc.documentElement.setAttribute('data-tc-raw-allowed', allow ? 'yes' : 'no');
      if (!allow) doc.documentElement.dispatchEvent(new win.Event('tc:raw-stop'));
    };

    /** Start masking. */
    const start = () => {
      doc.documentElement.classList.add('tc-privacy-blur');
      allowRaw(false);
      if (paints) win.CSS.highlights.set('tc-private', highlight);
      const host = win.location.hostname;
      learn(`https://${host}`);
      if (/^[\w-]{3,}\.local$/i.test(host)) names.add(host.replace(/\.local$/i, ''));
      scan([doc.body]);
      observer = new win.MutationObserver(onChange);
      observer.observe(doc.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'value'] });
      doc.addEventListener('input', onInput, true);
      doc.addEventListener('tc:filled', onInput, true);
    };

    /** Stop masking and put the tooltips back. */
    const stop = () => {
      observer.disconnect();
      observer = null;
      doc.removeEventListener('input', onInput, true);
      doc.removeEventListener('tc:filled', onInput, true);
      doc.documentElement.classList.remove('tc-privacy-blur');
      [...tracked.keys()].forEach(forget);
      if (paints) win.CSS.highlights.delete('tc-private');
      titles.forEach(({ title, shown }, el) => { if (el.getAttribute('title') === shown) el.setAttribute('title', title); });
      titles.clear();
      doc.querySelectorAll('.tc-private-field').forEach((el) => el.classList.remove('tc-private-field'));
    };

    /** @param {boolean} want Turn the mask on or off and remember it in this browser. */
    const set = (want) => {
      if (want !== Boolean(observer)) (want ? start : stop)();
      try {
        if (env.storage) env.storage.setItem(PRIVACY_KEY, want ? '1' : '0');
        if (!want && env.storage && env.storage.getItem(PRIVACY_KEY) === '0') allowRaw(true);
      } catch (err) {
        console.warn('The privacy mask choice could not be saved', err.message);
      }
    };

    /** Turn the mask on at page load if it was left on. */
    const restore = () => {
      let saved = null;
      try {
        if (!env.storage) return allowRaw(false);
        saved = env.storage.getItem(PRIVACY_KEY);
      } catch (err) {
        console.warn('The privacy mask choice could not be read', err.message);
        return allowRaw(false);
      }
      if (saved === '1' && !observer) start();
      else allowRaw(!observer && (saved === null || saved === '0'));
    };

    win.addEventListener('storage', (event) => {
      if (event.key === PRIVACY_KEY || event.key === null) restore();
    });
    win.addEventListener('pageshow', restore);
    return { on: () => Boolean(observer), set, restore };
  }

  // ── The drawer's contents ──

  /** @param {string} target @returns {string} A "Show me" button. */
  const showMeButton = (target) => `<button type="button" class="btn btn-compact" data-help-show="${esc(target)}">Show me</button>`;

  /**
   * The topic list.
   * @param {object} answer - {@link readHelp}'s answer for the topics route
   * @returns {string} HTML
   */
  function topicsMarkup(answer) {
    if (answer.state === 'absent') return '<p class="tc-help-note">Type a question to search the manual. This server cannot list the help by topic yet.</p>';
    if (answer.state === 'error') return `<p class="tc-help-error" role="alert">${esc(answer.message)}</p>`;
    const topics = Array.isArray(answer.data.topics) ? answer.data.topics : [];
    if (!topics.length) return '<p class="tc-help-note">There are no help topics.</p>';
    return `<ul class="tc-help-topics">${topics.map((t) => `<li><button type="button" data-help-topic="${esc(t.slug)}">
      <strong>${inlineMarks(esc(t.title))}</strong><span>${esc(excerpt(t.summary, ''))}</span></button></li>`).join('')}</ul>`;
  }

  /**
   * Search results.
   * @param {object} answer - {@link searchHelp}'s answer
   * @param {string} query
   * @returns {string} HTML
   */
  function resultsMarkup(answer, query) {
    if (answer.state === 'absent') return '<p class="tc-help-note">This server has no help to search yet.</p>';
    if (answer.state === 'error') return `<p class="tc-help-error" role="alert">${esc(answer.message)}</p>`;
    const results = Array.isArray(answer.data.results) ? answer.data.results : [];
    if (!results.length) return `<p class="tc-help-note">Nothing found for "${esc(query)}". Try fewer or different words.</p>`;
    const more = Number(answer.data.omittedForBudget) || 0;
    return `<ul class="tc-help-results">${results.map((r) => {
      const target = targetOfSection(r.pageId, r.heading);
      const heading = inlineMarks(esc(r.heading));
      const body = answer.manualOnly
        ? `<details><summary><strong>${heading}</strong></summary>${renderMarkdown(r.text)}${r.truncated ? '<p class="tc-help-note">Cut short here.</p>' : ''}</details>`
        : `<button type="button" data-help-topic="${esc(r.pageId)}" data-help-anchor="${esc(r.anchor)}"><strong>${heading}</strong><span>${esc(excerpt(r.text, query))}</span></button>`;
      return `<li>${body}<div class="tc-help-from"><span>${inlineMarks(esc(r.pageTitle))}</span>${target ? showMeButton(target) : ''}</div></li>`;
    }).join('')}</ul>${more ? `<p class="tc-help-note">${more} more ${more === 1 ? 'match is' : 'matches are'} not shown. Add a word to narrow it down.</p>` : ''}`;
  }

  /**
   * One topic, all its sections.
   * @param {object} answer - {@link readHelp}'s answer for a topic
   * @returns {string} HTML
   */
  function topicMarkup(answer) {
    const back = '<button type="button" class="btn btn-compact" data-help-back>Back</button>';
    if (answer.state === 'absent') return `${back}<p class="tc-help-note">This server cannot open help topics yet. You can still search the manual above.</p>`;
    if (answer.state === 'error') return `${back}<p class="tc-help-error" role="alert">${esc(answer.message)}</p>`;
    const t = answer.data;
    return `${back}<h3 tabindex="-1">${inlineMarks(esc(t.title))}</h3>${(t.sections || []).map((s) => {
      const target = targetOfSection(t.slug, s.heading);
      const heading = s.heading === t.title ? '' : `<h4>${inlineMarks(esc(s.heading))}</h4>`;
      return `<section data-help-section="${esc(s.anchor)}" tabindex="-1">${heading}${renderMarkdown(s.text)}${target ? showMeButton(target) : ''}</section>`;
    }).join('')}`;
  }

  /**
   * A setting's popover.
   * @param {object} answer - {@link readHelp}'s answer for a setting
   * @param {'global'|'project'} scope
   * @returns {string} HTML
   */
  function settingMarkup(answer, scope) {
    if (answer.state === 'absent') return '<p class="tc-help-note">This server cannot explain single settings yet. The text beside the setting still applies.</p>';
    if (answer.state === 'error') return `<p class="tc-help-error" role="alert">${esc(answer.message)}</p>`;
    const entry = (answer.data.entries || []).find((e) => e.scope === scope);
    if (!entry) return '<p class="tc-help-note">There is no help for this setting yet.</p>';
    // A projects folder can be anywhere, so its value is marked rather than left to the patterns.
    const mark = (k) => (entry.key === 'projectsDir' && k === 'Now' ? ' data-tc-private' : '');
    return `<p>${inlineMarks(esc(entry.shortHelp || entry.summary))}</p>
      <dl>${settingFacts(entry).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd${mark(k)}>${esc(v)}</dd></div>`).join('')}</dl>
      ${entry.help ? `<button type="button" class="btn btn-compact" data-help-cite="${esc(entry.help)}">Full guide</button>` : ''}`;
  }

  // ── The page ──

  /**
   * Put the help on the page.
   * @param {object} env
   * @param {Document} env.document
   * @param {object} env.window
   * @param {function} env.fetch
   * @param {object} env.page - See {@link createSpotlight}
   * @param {{getItem: function, setItem: function}|null} env.storage
   * @returns {{spotlight: object, privacy: object, open: function, close: function, mountTab: function}}
   */
  function mountHelp(env) {
    const doc = env.document;
    const win = env.window;
    const privacy = createPrivacyMask(env);
    const spotlight = createSpotlight({ ...env,
      reducedMotion: () => Boolean(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches) });
    let drawer = null;
    let returnFocus = null;
    let pop = null;

    /** Give the elements {@link ANCHOR_BY_ID} names their anchors. */
    function markById() {
      Object.keys(ANCHOR_BY_ID).forEach((id) => {
        const control = doc.getElementById(id);
        if (control && !control.hasAttribute('data-tc-setting')) control.setAttribute('data-tc-setting', ANCHOR_BY_ID[id]);
      });
    }

    const views = [];

    /**
     * A search box, what it finds, and the privacy switch: the same view in
     * the drawer and in the workspace's Help tab.
     * @param {string} prefix - Keeps the ids of the two apart
     * @param {function(): void} before - Called before a control is shown
     * @returns {{el: object, search: object, home: function, topic: function, say: function, stop: function}}
     */
    function createView(prefix, before) {
      const el = doc.createElement('div');
      el.className = 'tc-help-view';
      el.innerHTML = `<input type="search" class="form-input" id="${prefix}Search" placeholder="Search the help…" aria-label="Search the help" maxlength="160" autocomplete="off">
        <div data-help-said></div>
        <div class="tc-help-body" id="${prefix}Body" aria-live="polite"></div>
        <div class="tc-help-foot">
          <button type="button" class="tc-help-switch" role="switch" id="${prefix}Privacy" data-help-privacy aria-checked="${privacy.on()}" aria-describedby="${prefix}PrivacyNote"><span>Hide private details for screen sharing</span><span class="toggle-switch" aria-hidden="true"></span></button>
          <p class="tc-help-note" id="${prefix}PrivacyNote">Covers folder paths, account and machine names, email addresses, and tailnet and home network addresses on this page. It does not cover terminals, pictures or the browser's address bar. It can miss some, so look over the page before you share it.</p>
        </div>`;
      const find = (sel) => el.querySelector(sel);
      const search = find('input');
      const body = find('.tc-help-body');
      let turn = 0;
      let typing = null;

      /** @param {string} html @param {number} mine Draw the body, unless something newer was asked for. @returns {boolean} */
      const draw = (html, mine) => {
        if (mine !== turn) return false;
        body.innerHTML = html;
        body.scrollTop = 0;
        return true;
      };

      /** Draw the results for what is typed, or the topic list when nothing is. */
      async function home() {
        const mine = ++turn;
        const query = search.value.trim();
        const answer = query ? await searchHelp(env.fetch, query) : await readHelp(env.fetch, '/api/v6/help/topics');
        draw(query ? resultsMarkup(answer, query) : topicsMarkup(answer), mine);
      }

      /**
       * Draw one topic, at a section if one is named.
       * @param {string} slug
       * @param {string} [anchor]
       */
      async function topic(slug, anchor) {
        const mine = ++turn;
        const answer = await readHelp(env.fetch, `/api/v6/help/topic/${encodeURIComponent(slug)}`);
        if (!draw(topicMarkup(answer), mine)) return;
        const section = Array.from(el.querySelectorAll('[data-help-section]')).find((s) => s.getAttribute('data-help-section') === anchor);
        const to = section || find('h3') || find('[data-help-back]');
        if (section) section.scrollIntoView({ block: 'start' });
        if (to) to.focus({ preventScroll: true });
      }

      /**
       * Show a control, asking which project first when that is not clear.
       * @param {string} target
       * @param {object} button - The "Show me" that was pressed
       * @param {string} [project]
       */
      function showControl(target, button, project) {
        const p = spotlight.plan(target, { project });
        if (p.ok) {
          before();
          spotlight.show(target, { project }).then((r) => { if (!r.ok) { open(); drawerView.say(r.message); } });
          return;
        }
        const old = find('.tc-help-pick');
        if (old) old.remove();
        const box = doc.createElement('div');
        box.className = 'tc-help-pick';
        const many = p.reason === 'project-needed' && p.projects.length > 0;
        box.innerHTML = `<p role="alert">${esc(p.message)}</p>${many ? `<select class="form-select" aria-label="Project">${p.projects.map((n) => `<option>${esc(n)}</option>`).join('')}</select>
          <button type="button" class="btn btn-compact" data-help-show="${esc(target)}" data-help-picked>Show me there</button>` : ''}`;
        button.insertAdjacentElement('afterend', box);
        if (many) box.querySelector('select').focus();
      }

      /** @param {string} message Say why something could not be done; an empty one takes it back. */
      const say = (message) => { find('[data-help-said]').innerHTML = message ? `<p class="tc-help-error" role="alert">${esc(message)}</p>` : ''; };

      /** Drop any answer still on its way. */
      const stop = () => { turn++; clearTimeout(typing); };

      el.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.hasAttribute('data-help-back')) { home(); search.focus(); }
        else if (b.hasAttribute('data-help-topic')) topic(b.getAttribute('data-help-topic'), b.getAttribute('data-help-anchor'));
        else if (b.hasAttribute('data-help-show')) {
          const picked = b.hasAttribute('data-help-picked') ? b.parentElement.querySelector('select').value : undefined;
          showControl(b.getAttribute('data-help-show'), picked === undefined ? b : b.parentElement.previousElementSibling, picked);
        } else if (b.hasAttribute('data-help-privacy')) { privacy.set(!privacy.on()); drawPrivacy(); }
      });
      search.addEventListener('input', () => {
        clearTimeout(typing);
        typing = setTimeout(home, 200);
      });
      const view = { el, search, home, topic, say, stop };
      views.push(view);
      return view;
    }

    let drawerView = null;
    let tabView = null;

    /** Build the drawer the first time it is opened. */
    function build() {
      drawer = doc.createElement('div');
      drawer.id = 'helpDrawer';
      drawer.className = 'modal-backdrop tc-help-backdrop';
      drawer.innerHTML = `<div class="tc-help-drawer" role="dialog" aria-modal="true" aria-labelledby="helpTitle">
        <div class="tc-help-head"><h2 id="helpTitle">Help</h2><button type="button" class="btn btn-compact" data-help-close aria-label="Close help">✕</button></div></div>`;
      drawerView = createView('help', () => close(false));
      drawer.querySelector('.tc-help-drawer').appendChild(drawerView.el);
      doc.body.appendChild(drawer);
      drawer.addEventListener('click', (e) => { if (e.target === drawer || e.target.closest('[data-help-close]')) close(true); });
    }

    /**
     * Put the Help view in the workspace's Help tab. The shell redraws its
     * panel when the route changes, so the one view is moved back in and keeps
     * what was typed and found.
     * @param {object} place - The tab's empty holder
     */
    function mountTab(place) {
      const first = !tabView;
      if (first) tabView = createView('helpTab', () => {});
      if (tabView.el.parentElement !== place) {
        place.innerHTML = '';
        place.appendChild(tabView.el);
      }
      if (first) tabView.home();
    }

    /** Show the mask's state on every switch and on the `?` button. */
    function drawPrivacy() {
      const on = privacy.on();
      views.forEach((v) => v.el.querySelector('[data-help-privacy]').setAttribute('aria-checked', String(on)));
      const button = doc.getElementById('helpBtn');
      if (!button) return;
      button.classList.toggle('is-private', on);
      button.setAttribute('aria-label', on ? 'Help. Private details are hidden' : 'Help');
    }

    /**
     * Open the drawer.
     * @param {string} [citation] - A section to open at, such as `help-settings#global-settings`
     */
    function open(citation) {
      if (!drawer) build();
      spotlight.end();
      drawerView.say('');
      if (!drawer.classList.contains('open')) returnFocus = doc.activeElement;
      closePop(false);
      drawer.classList.add('open');
      const [slug, anchor] = String(citation || '').split('#');
      if (slug) { drawerView.topic(slug, anchor); drawer.querySelector('[data-help-close]').focus(); } else { drawerView.home(); drawerView.search.select(); }
    }

    /** @param {boolean} giveBack Close the drawer; whether focus returns to where it was. */
    function close(giveBack) {
      if (!drawer) return;
      drawerView.stop();
      drawer.classList.remove('open');
      if (giveBack && returnFocus && returnFocus.isConnected) returnFocus.focus();
    }

    // ── The ? beside a setting ──

    /** Put a `?` beside every anchored setting that has none. */
    function addButtons() {
      markById();
      Object.keys(SETTINGS_MODAL).forEach((scope) => {
        const win1 = doc.getElementById(SETTINGS_MODAL[scope]);
        if (!win1) return;
        win1.querySelectorAll('[data-tc-setting]').forEach((anchor) => {
          const label = labelOf(anchor);
          const group = label && label.parentElement;
          if (!label || (label.nextElementSibling && label.nextElementSibling.classList.contains('tc-help-btn'))) return;
          const name = label.textContent.trim().replace(/\s+/g, ' ');
          const button = doc.createElement('button');
          button.type = 'button';
          button.className = 'tc-help-btn';
          button.setAttribute('aria-label', `Help for ${name}`);
          button.setAttribute('aria-expanded', 'false');
          button.innerHTML = '<span aria-hidden="true">?</span>';
          button.addEventListener('click', () => (pop && pop.button === button ? closePop(true) : openPop(button, scope, anchor.getAttribute('data-tc-setting'), name)));
          group.classList.add('tc-help-group');
          label.insertAdjacentElement('afterend', button);
        });
      });
    }

    /** Keep the popover beside its button and inside the window; close it if the button has gone. */
    function placePop() {
      if (!pop) return;
      const at = pop.button.getBoundingClientRect();
      if (!pop.button.getClientRects().length) { closePop(false); return; }
      const box = pop.el.getBoundingClientRect();
      const M = 8;
      const below = at.bottom + 4 + box.height <= win.innerHeight - M;
      const top = below ? at.bottom + 4 : at.top - 4 - box.height;
      pop.el.style.left = `${Math.max(M, Math.min(at.right - box.width, win.innerWidth - M - box.width))}px`;
      pop.el.style.top = `${Math.max(M, Math.min(top, win.innerHeight - M - box.height))}px`;
    }

    /**
     * Open a setting's popover.
     * @param {object} button
     * @param {'global'|'project'} scope
     * @param {string} key
     * @param {string} name - The setting's label
     */
    async function openPop(button, scope, key, name) {
      closePop(false);
      const el = doc.createElement('div');
      el.className = 'tc-help-pop';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', `Help for ${name}`);
      el.innerHTML = `<div class="tc-help-head"><strong>${esc(name)}</strong><button type="button" class="btn btn-compact" data-help-close aria-label="Close">✕</button></div>
        <div class="tc-help-pop-body" aria-live="polite"><p class="tc-help-note">Loading…</p></div>`;
      const mine = { el, button };
      pop = mine;
      (button.closest('[role="dialog"]') || doc.body).appendChild(el);
      button.setAttribute('aria-expanded', 'true');
      el.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        const cite = b.getAttribute('data-help-cite');
        if (cite) { button.focus(); open(cite); } else closePop(true);
      });
      placePop();
      el.querySelector('button').focus();
      let url = `/api/v6/help/setting/${encodeURIComponent(key)}`;
      const project = scope === 'project' ? env.page.projects().find((p) => p.name === env.page.settingsProject()) : null;
      if (project) url += `?projectId=${encodeURIComponent(project.id)}`;
      const answer = await readHelp(env.fetch, url);
      if (pop !== mine) return;
      el.querySelector('.tc-help-pop-body').innerHTML = settingMarkup(answer, scope);
      placePop();
    }

    /** @param {boolean} giveBack Close the popover; whether focus returns to its `?`. */
    function closePop(giveBack) {
      if (!pop) return;
      const { el, button } = pop;
      pop = null;
      el.remove();
      button.setAttribute('aria-expanded', 'false');
      if (giveBack && button.isConnected) button.focus();
    }

    // Capture phase, and registered before ui.js: Escape closes the top-most
    // help part only, never also the settings window underneath it.
    doc.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (drawer && drawer.classList.contains('open')) close(true);
      else if (pop) closePop(true);
      else if (spotlight.active()) spotlight.end();
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
    doc.addEventListener('click', (e) => {
      if (pop && !pop.el.contains(e.target) && !pop.button.contains(e.target)) closePop(false);
    }, true);
    win.addEventListener('resize', placePop);
    doc.addEventListener('scroll', placePop, true);

    const button = doc.getElementById('helpBtn');
    if (button) button.addEventListener('click', () => open());
    ['settingsBody', 'globalSettingsBody'].forEach((id) => {
      const body = doc.getElementById(id);
      if (body) new win.MutationObserver(() => { addButtons(); placePop(); }).observe(body, { childList: true, subtree: true });
    });
    privacy.restore();
    drawPrivacy();
    return { spotlight, privacy, open, close, mountTab };
  }

  /**
   * The dashboard's own functions, looked up when they are used: ui.js loads
   * after this file, and its `state` and `settingsTarget` are not on `window`.
   * @returns {object}
   */
  function dashboardPage() {
    /* global openGlobalSettings, openSettings, _gsShowCategory, _psShowCategory, state, settingsTarget */
    return {
      openGlobalSettings: () => openGlobalSettings(),
      openSettings: (name) => openSettings(name),
      showGlobalTab: (category) => _gsShowCategory(category),
      showProjectTab: (category) => _psShowCategory(category),
      projects: () => (typeof state !== 'undefined' && Array.isArray(state.projects) ? state.projects : []),
      settingsProject: () => (typeof settingsTarget !== 'undefined' ? settingsTarget : null)
    };
  }

  /** @returns {Storage|null} This browser's storage, or null where it is blocked. */
  function pageStorage() {
    try {
      return global.localStorage;
    } catch (err) {
      console.warn('This browser blocks saved choices', err.message);
      return null;
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SETTINGS, ANCHOR_BY_ID, OPENABLE_PANELS, renderMarkdown, excerpt, readHelp, searchHelp, targetOfSection,
      showValue, settingFacts, createSpotlight, findPrivate, learnNames, createPrivacyMask, topicsMarkup, resultsMarkup, topicMarkup, settingMarkup, mountHelp };
  } else if (global.document) {
    const help = mountHelp({ document: global.document, window: global, fetch: (url, init) => global.tcFetch(url, init), page: dashboardPage(), storage: pageStorage() });
    global.tcUiSpotlight = help.spotlight.show;
    global.tcOpenHelp = help.open;
    global.tcMountHelpTab = help.mountTab;
  }
})(typeof window !== 'undefined' ? window : globalThis);
