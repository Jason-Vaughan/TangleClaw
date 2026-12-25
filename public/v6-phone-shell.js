/*
 * public/v6-phone-shell.js — the phone-first Fleet View shell's two sheets
 * (#4032, Architect ruling A6823-LA-4032 D3).
 *
 * A plain script tag after `/v6-shell.js` and `/ui.js`. It never changes
 * the shell's mount order and never calls into `v6-shell.js`: everything
 * it does is on the page itself —
 *   1. it appends its own `⋮` App Menu button to `.dash-bar` (last, so
 *      `dockDrawerToggle`'s prepend and `dockChatHeader`'s insert-before-
 *      `.dash-actions` are undisturbed) and a backdrop to `body`;
 *   2. it toggles `body.v6-phone-menu-open` / `body.v6-phone-session-open`
 *      (the sheets are CSS, `public/v6-phone-shell.css`), with
 *      `aria-expanded` / `aria-controls` on the openers, Escape to close,
 *      focus back to the opener, and at most one of {App sheet, Session
 *      sheet, `☰` drawer} open at a time;
 *   3. it marks the docked `.v6-chat-identity` as the Session-sheet opener
 *      (`role="button"`, `tabindex="0"`, `aria-expanded`) and re-marks it
 *      after every redraw — `dockChatHeader` replaces the header every
 *      few seconds (#3957) — with the click and keydown handlers delegated
 *      on `document`;
 *   4. it derives the two badges from the rendered DOM, through a
 *      MutationObserver and never a timer: `⋮` counts the `.dash-badge`s
 *      with a non-zero value plus a live/pending `#masterDot`/`#advisorDot`;
 *      `☰` reads the chat's "Waiting on: YOU" count from the rendered
 *      `#v6ChatWaitingOnYouCount`;
 *   5. `matchMedia('(max-width: 760px)')` gates it: above 760px it removes
 *      its classes, hides its button and does nothing;
 *   6. it closes the sheets on `hashchange`, when `body.v6-shell-active`
 *      drops, and when `#v6ChatInput` gains focus (the soft keyboard).
 *
 * `tcCreatePhoneShell(doc, options)` is also exported for tests, which pass
 * a mini-DOM document plus `matchMedia` and `MutationObserver` seams.
 */
(function (global) {
  'use strict';

  const MEDIA = '(max-width: 760px)';
  const MENU_CLASS = 'v6-phone-menu-open';
  const SESSION_CLASS = 'v6-phone-session-open';
  const BADGE_ATTR = 'data-v6-phone-badge';
  const APP_SHEET_ID = 'v6PhoneAppSheet';
  const SESSION_SHEET_ID = 'v6PhoneSessionSheet';
  const INTERACTIVE = { BUTTON: 1, A: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1, LABEL: 1 };

  /**
   * A node's tag name in upper case, or '' for a non-element.
   * @param {object} node
   * @returns {string}
   */
  function tagOf(node) {
    return node && typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
  }

  /**
   * Whether a node carries a class, on a real or a mini DOM.
   * @param {object} node
   * @param {string} cls
   * @returns {boolean}
   */
  function hasClass(node, cls) {
    return Boolean(node && node.classList && typeof node.classList.contains === 'function' && node.classList.contains(cls));
  }

  /**
   * The nearest node, from `node` up through its parents, that `test` accepts.
   * A parent walk rather than `closest()`, so a mini DOM and a real one read
   * the same way.
   * @param {object} node
   * @param {function(object): boolean} test
   * @returns {object|null}
   */
  function nearest(node, test) {
    let cur = node;
    while (cur) {
      if (test(cur)) return cur;
      cur = cur.parentNode || null;
    }
    return null;
  }

  /**
   * Write an attribute only when its value changes. Every write this module
   * makes goes through here (or `setHidden`), so a sync that finds the page
   * already in step writes nothing — the MutationObserver that watches the
   * page for redraws must never be fed by the module's own writes.
   * @param {object} node
   * @param {string} name
   * @param {string|null} value - `null` removes the attribute.
   * @returns {void}
   */
  function setAttr(node, name, value) {
    if (!node || typeof node.setAttribute !== 'function') return;
    const current = typeof node.getAttribute === 'function' ? node.getAttribute(name) : undefined;
    if (value === null) {
      if (current === null || current === undefined || current === '') return;
      if (typeof node.removeAttribute === 'function') node.removeAttribute(name);
      else node.setAttribute(name, '');
      return;
    }
    if (current === value) return;
    node.setAttribute(name, value);
  }

  /**
   * @param {object} node
   * @param {boolean} hidden
   * @returns {void}
   */
  function setHidden(node, hidden) {
    if (node && node.hidden !== hidden) node.hidden = hidden;
  }

  /**
   * The integer a badge's text carries, or 0 for anything else.
   * @param {object} node
   * @returns {number}
   */
  function badgeValue(node) {
    const raw = node ? String(node.textContent != null ? node.textContent : (node.text || '')) : '';
    const digits = raw.replace(/[^\d]/g, '');
    const n = digits ? parseInt(digits, 10) : 0;
    return Number.isFinite(n) ? n : 0;
  }

  /**
   * Mount the phone shell on a document.
   * @param {Document|object} doc
   * @param {object} [options]
   * @param {object} [options.window] - The window (events, `matchMedia`); defaults to the global one.
   * @param {function(string): object} [options.matchMedia] - A `matchMedia` seam.
   * @param {Function} [options.MutationObserver] - A `MutationObserver` seam.
   * @param {function(function): void} [options.schedule] - Coalesces a sync; defaults to a microtask.
   * @returns {object} The handle: `open(kind)`, `close()`, `toggle(kind)`, `state()`, `sync()`, `phone()`, `destroy()`.
   */
  function createPhoneShell(doc, options) {
    const opts = options || {};
    const win = opts.window || (typeof window !== 'undefined' ? window : null);
    const matchMedia = typeof opts.matchMedia === 'function'
      ? opts.matchMedia
      : (win && typeof win.matchMedia === 'function' ? (q) => win.matchMedia(q) : null);
    const Observer = typeof opts.MutationObserver === 'function'
      ? opts.MutationObserver
      : (win && typeof win.MutationObserver === 'function' ? win.MutationObserver : null);
    const schedule = typeof opts.schedule === 'function'
      ? opts.schedule
      : (fn) => { if (typeof queueMicrotask === 'function') queueMicrotask(fn); else Promise.resolve().then(fn); };

    const mq = matchMedia ? matchMedia(MEDIA) : null;
    let menuButton = null;
    let backdrop = null;
    let openKind = null;
    let opener = null;
    let syncQueued = false;
    let destroyed = false;
    const observers = [];
    const listeners = [];

    /** @returns {boolean} Whether the phone shell applies right now. */
    function phone() {
      return Boolean(mq && mq.matches);
    }

    /** @returns {boolean} Whether the Fleet View shell is showing. */
    function shellActive() {
      return hasClass(doc.body, 'v6-shell-active');
    }

    /** @returns {object|null} The dashboard's top bar. */
    function bar() {
      if (typeof doc.querySelector === 'function') return doc.querySelector('.dash-bar');
      return doc.body && typeof doc.body.querySelector === 'function' ? doc.body.querySelector('.dash-bar') : null;
    }

    /** @returns {object|null} The docked chat identity, the Session-sheet opener. */
    function identity() {
      const b = bar();
      return b && typeof b.querySelector === 'function' ? b.querySelector('.v6-chat-identity') : null;
    }

    /** @returns {object|null} The `☰` drawer toggle `v6-shell.js` draws. */
    function drawerToggle() {
      return typeof doc.getElementById === 'function' ? doc.getElementById('v6ShellDrawerToggle') : null;
    }

    /** @returns {boolean} Whether the `☰` drawer is open. */
    function drawerOpen() {
      const toggle = drawerToggle();
      return Boolean(toggle && typeof toggle.getAttribute === 'function' && toggle.getAttribute('aria-expanded') === 'true');
    }

    /**
     * Give a sheet's container an id when it has none, so the opener's
     * `aria-controls` can name it. Never overwrites an id a node already has.
     * @param {object} node
     * @param {string} id
     * @returns {string}
     */
    function ensureId(node, id) {
      if (!node) return '';
      if (node.id) return node.id;
      node.id = id;
      if (typeof node.setAttribute === 'function') node.setAttribute('id', id);
      if (typeof doc._register === 'function') doc._register(node);
      return id;
    }

    /**
     * Create the `⋮` button and the backdrop once; put the button back
     * whenever a redraw leaves the bar without it.
     * @returns {void}
     */
    function ensureNodes() {
      const b = bar();
      if (!b) return;
      if (!menuButton) {
        menuButton = doc.createElement('button');
        menuButton.type = 'button';
        menuButton.id = 'v6PhoneAppMenu';
        menuButton.className = 'btn btn-secondary btn-small v6-phone-app-menu';
        menuButton.setAttribute('type', 'button');
        menuButton.setAttribute('aria-label', 'App menu: global tools and sign out');
        menuButton.setAttribute('title', 'App menu');
        menuButton.setAttribute('aria-haspopup', 'true');
        menuButton.setAttribute('aria-expanded', 'false');
        menuButton.textContent = '⋮';
        if (typeof doc._register === 'function') doc._register(menuButton);
      }
      // On the page only while the phone shell applies: `.btn`'s own
      // `display` would outrank the `hidden` attribute on the desktop, and
      // above 760px the module does nothing (D3.5).
      const wanted = phone() && shellActive();
      if (wanted && menuButton.parentNode !== b) b.appendChild(menuButton);
      if (!wanted && menuButton.parentNode && typeof menuButton.remove === 'function') menuButton.remove();
      const actions = typeof b.querySelector === 'function' ? b.querySelector('.dash-actions') : null;
      if (actions) setAttr(menuButton, 'aria-controls', ensureId(actions, APP_SHEET_ID));
      if (!backdrop && doc.body) {
        backdrop = doc.createElement('div');
        backdrop.className = 'v6-phone-sheet-backdrop';
        backdrop.setAttribute('aria-hidden', 'true');
        backdrop.hidden = true;
        doc.body.appendChild(backdrop);
      }
    }

    /**
     * Mark (or re-mark, after a redraw) the docked identity as the opener.
     * @returns {void}
     */
    function markIdentity() {
      const id = identity();
      if (!id || typeof id.setAttribute !== 'function') return;
      const active = phone() && shellActive();
      if (!active) {
        if (id.getAttribute('role') === 'button') {
          setAttr(id, 'role', null);
          setAttr(id, 'tabindex', null);
          setAttr(id, 'aria-expanded', null);
          setAttr(id, 'aria-controls', null);
          setAttr(id, 'aria-label', null);
        }
        return;
      }
      setAttr(id, 'role', 'button');
      setAttr(id, 'tabindex', '0');
      setAttr(id, 'aria-expanded', openKind === 'session' ? 'true' : 'false');
      // PRR-A on #4032: an aria-label REPLACES the button's accessible name,
      // so a plain "Session details and actions" dropped the session name
      // and status the sheet keeps in the tree at font-size 0
      // (v6-phone-shell.css, the status dot). Name them first.
      setAttr(id, 'aria-label', identityLabel(id));
      const header = nearest(id, (n) => hasClass(n, 'v6-chat-header'));
      const actions = header && typeof header.querySelector === 'function' ? header.querySelector('.v6-chat-actions') : null;
      if (actions) setAttr(id, 'aria-controls', ensureId(actions, SESSION_SHEET_ID));
    }

    /**
     * The identity's accessible name as the Session-sheet opener: the
     * session name and its status, then what the control does.
     * @param {object} id - The `.v6-chat-identity` node.
     * @returns {string}
     */
    function identityLabel(id) {
      const text = (n) => (n ? String(n.textContent != null ? n.textContent : (n.text || '')).trim() : '');
      const q = (sel) => (id && typeof id.querySelector === 'function' ? id.querySelector(sel) : null);
      const name = text(q('.v6-chat-talking-to strong')) || text(q('strong'));
      const status = text(q('.v6-chat-pill'));
      const who = [name, status].filter(Boolean).join(', ');
      return who ? `${who}: session details and actions` : 'Session details and actions';
    }

    /**
     * Whether a node is still on the page (a parent walk, so a mini DOM
     * and a real one read the same way).
     * @param {object} node
     * @returns {boolean}
     */
    function attached(node) {
      return Boolean(node && nearest(node, (n) => n === doc || n === doc.body));
    }

    /**
     * Write a badge attribute, or clear it for zero.
     * @param {object} node
     * @param {number} count
     * @returns {void}
     */
    function paintBadge(node, count) {
      setAttr(node, BADGE_ATTR, count > 0 ? String(count) : null);
    }

    /**
     * The `⋮` badge: `.dash-badge`s in `.dash-actions` with a value above zero,
     * plus a live or pending `#masterDot` / `#advisorDot`.
     * @returns {number}
     */
    function menuBadgeCount() {
      const b = bar();
      const actions = b && typeof b.querySelector === 'function' ? b.querySelector('.dash-actions') : null;
      let count = 0;
      if (actions && typeof actions.querySelectorAll === 'function') {
        actions.querySelectorAll('.dash-badge').forEach((badge) => { if (badgeValue(badge) > 0) count += 1; });
      }
      ['masterDot', 'advisorDot'].forEach((dotId) => {
        const dot = typeof doc.getElementById === 'function' ? doc.getElementById(dotId) : null;
        if (dot && (hasClass(dot, 'live') || hasClass(dot, 'pending'))) count += 1;
      });
      return count;
    }

    /**
     * The `☰` badge: the chat's rendered "Waiting on: YOU" count.
     * @returns {number}
     */
    function drawerBadgeCount() {
      const node = typeof doc.getElementById === 'function' ? doc.getElementById('v6ChatWaitingOnYouCount') : null;
      return node ? badgeValue(node) : 0;
    }

    /**
     * Bring the page in step with the current state: button present and
     * gated, identity marked, badges current, body classes and backdrop.
     * @returns {void}
     */
    function sync() {
      if (destroyed) return;
      ensureNodes();
      const active = phone() && shellActive();
      if (!active && openKind) closeSheets();
      if (menuButton) {
        setHidden(menuButton, false);
        setAttr(menuButton, 'aria-expanded', openKind === 'menu' ? 'true' : 'false');
        paintBadge(menuButton, active ? menuBadgeCount() : 0);
      }
      paintBadge(drawerToggle(), active ? drawerBadgeCount() : 0);
      markIdentity();
      setHidden(backdrop, !openKind);
    }

    /** @returns {void} */
    function queueSync() {
      if (syncQueued || destroyed) return;
      syncQueued = true;
      schedule(() => { syncQueued = false; sync(); });
    }

    /**
     * Close whichever sheet is open and return focus to its opener.
     * @param {boolean} [refocus]
     * @returns {void}
     */
    function closeSheets(refocus) {
      if (!openKind) return;
      const wasKind = openKind;
      const was = opener;
      openKind = null;
      opener = null;
      if (doc.body && doc.body.classList) {
        doc.body.classList.remove(MENU_CLASS);
        doc.body.classList.remove(SESSION_CLASS);
      }
      setAttr(menuButton, 'aria-expanded', 'false');
      const id = identity();
      if (id && typeof id.getAttribute === 'function' && id.getAttribute('role') === 'button') setAttr(id, 'aria-expanded', 'false');
      setHidden(backdrop, true);
      if (!refocus) return;
      // PRR-A on #4032: `dockChatHeader` may have replaced the header while
      // the Session sheet was open, leaving the remembered opener a detached
      // node; focusing it sends focus to the page. Fall back to the live
      // identity (or the `⋮` button) when the opener is no longer attached.
      const back = attached(was) ? was : (wasKind === 'session' ? identity() : menuButton);
      if (back && typeof back.focus === 'function') back.focus();
    }

    /**
     * Close the `☰` drawer if it is open, through its own close button —
     * never through `v6-shell.js` internals.
     * @returns {void}
     */
    function closeDrawer() {
      if (!drawerOpen()) return;
      const close = typeof doc.getElementById === 'function' ? doc.getElementById('v6ShellDrawerClose') : null;
      if (close && typeof close.click === 'function') close.click();
      else if (close && typeof close.dispatch === 'function') close.dispatch('click');
    }

    /**
     * Open one sheet (closing the other, and the drawer).
     * @param {'menu'|'session'} kind
     * @param {object} [from] - The control that opened it; focus returns there on close.
     * @returns {boolean} Whether it opened.
     */
    function openSheet(kind, from) {
      if (!(phone() && shellActive())) return false;
      if (kind !== 'menu' && kind !== 'session') return false;
      if (kind === 'session' && !identity()) return false;
      closeDrawer();
      openKind = kind;
      opener = from || (kind === 'menu' ? menuButton : identity());
      if (doc.body && doc.body.classList) {
        doc.body.classList[kind === 'menu' ? 'add' : 'remove'](MENU_CLASS);
        doc.body.classList[kind === 'session' ? 'add' : 'remove'](SESSION_CLASS);
      }
      sync();
      return true;
    }

    /**
     * @param {'menu'|'session'} kind
     * @param {object} [from]
     * @returns {boolean} Whether the sheet is open afterwards.
     */
    function toggleSheet(kind, from) {
      if (openKind === kind) { closeSheets(true); return false; }
      return openSheet(kind, from);
    }

    /**
     * The delegated click handler.
     * @param {object} event
     * @returns {void}
     */
    function onClick(event) {
      const target = event && event.target;
      if (!target) return;
      if (menuButton && nearest(target, (n) => n === menuButton)) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        toggleSheet('menu', menuButton);
        return;
      }
      if (backdrop && nearest(target, (n) => n === backdrop)) {
        closeSheets(true);
        return;
      }
      const toggle = drawerToggle();
      if (toggle && nearest(target, (n) => n === toggle)) {
        // The drawer is opening or closing: a sheet never stays open beside it.
        closeSheets(false);
        return;
      }
      const id = identity();
      if (id && typeof id.getAttribute === 'function' && id.getAttribute('role') === 'button' && nearest(target, (n) => n === id)) {
        // A control inside the identity (the rename pencil, "» Show Fleet") keeps its own click.
        const inner = nearest(target, (n) => n === id || Boolean(INTERACTIVE[tagOf(n)]));
        if (inner && inner !== id) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        toggleSheet('session', id);
        return;
      }
      if (openKind) {
        // PRR-A Round 2 on #4032 (BLOCKING): three Session-sheet controls are
        // two-step flows that draw their next step INSIDE the sheet: Release
        // Hold (its Release/Cancel confirmation and refusal message), Start
        // Fleet ("Click again to start N sessions", ten seconds to do so) and
        // Rename on a stopped session (the name field). Each click redraws the
        // header, so the tapped node is detached by the time the click reaches
        // this listener: it reads as neither a sheet tool nor a tap in the bar,
        // and closing here hid the step the operator was about to take. These
        // keep the sheet open; nothing else about the click is touched.
        if (openKind === 'session' && twoStepSessionControl(target)) return;
        // PRR-A on #4032 (BLOCKING): a tool tapped inside the open sheet
        // (Ports, Usage, Admin Fleet, … in `.dash-actions`; Medusa, Refresh,
        // … in `.v6-chat-actions`) opened its panel BEHIND the sheet, which
        // stayed up over it. The control's own handler has already run by
        // the time this document-level listener sees the click (it bubbles
        // from the button), so closing here leaves the panel in front.
        // Only an activated button or link counts: the engine `<select>` and
        // any other field in a sheet is being operated, not left.
        if (sheetToolActivated(target)) { closeSheets(false); return; }
        // A click outside the bar and the sheet closes it (a tap on the page).
        const inBar = nearest(target, (n) => hasClass(n, 'dash-bar'));
        if (!inBar) closeSheets(false);
      }
    }

    /** The id prefixes of the Session-sheet controls whose next step draws inside the sheet. */
    const TWO_STEP_SESSION_CONTROLS = ['v6ChatRename', 'v6ChatStartFleet', 'v6ChatReleaseHold'];

    /**
     * Whether a click landed in one of the Session sheet's two-step controls
     * (Rename, Start Fleet, Release Hold: any of their steps, by id prefix).
     * Read on the target's own ancestry, so it answers for a node the
     * control's redraw has already detached.
     * @param {object} target
     * @returns {boolean}
     */
    function twoStepSessionControl(target) {
      return Boolean(nearest(target, (n) => {
        const id = n && typeof n.id === 'string' ? n.id : '';
        return id !== '' && TWO_STEP_SESSION_CONTROLS.some((prefix) => id.indexOf(prefix) === 0);
      }));
    }

    /**
     * Whether a click landed on a button or link inside the open sheet's
     * own container (`.dash-actions` for the App sheet, `.v6-chat-actions`
     * for the Session sheet). A `<select>`, input or label there is not a
     * tool being left, so it never closes the sheet.
     * @param {object} target
     * @returns {boolean}
     */
    function sheetToolActivated(target) {
      const control = nearest(target, (n) => Boolean(INTERACTIVE[tagOf(n)]));
      if (!control) return false;
      const tag = tagOf(control);
      if (tag !== 'BUTTON' && tag !== 'A') return false;
      const container = openKind === 'menu' ? 'dash-actions' : 'v6-chat-actions';
      return Boolean(nearest(control, (n) => hasClass(n, container)));
    }

    /**
     * The delegated keydown handler: Escape closes; Enter/Space on the
     * identity (a `role="button"` div) toggles the Session sheet.
     * @param {object} event
     * @returns {void}
     */
    function onKeydown(event) {
      if (!event) return;
      const key = event.key;
      if (key === 'Escape' || key === 'Esc') {
        if (openKind) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          closeSheets(true);
        }
        return;
      }
      if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return;
      const id = identity();
      if (!id || id.getAttribute('role') !== 'button') return;
      const target = event.target;
      if (target !== id) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      toggleSheet('session', id);
    }

    /**
     * Focus moving into the composer closes a sheet (the soft keyboard case).
     * @param {object} event
     * @returns {void}
     */
    function onFocusIn(event) {
      const target = event && event.target;
      if (openKind && target && target.id === 'v6ChatInput') closeSheets(false);
    }

    /** @returns {void} */
    function onHashChange() {
      closeSheets(false);
      queueSync();
    }

    /** @returns {void} */
    function onMediaChange() {
      if (!phone()) closeSheets(false);
      sync();
    }

    /**
     * @param {object} target
     * @param {string} type
     * @param {Function} fn
     * @param {*} [capture]
     * @returns {void}
     */
    function listen(target, type, fn, capture) {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, fn, capture);
      listeners.push({ target, type, fn, capture });
    }

    /**
     * @param {object} target
     * @param {object} init
     * @returns {void}
     */
    function observe(target, init) {
      if (!Observer || !target) return;
      try {
        const o = new Observer((records) => {
          // Records from the module's own nodes are its own writes, never a redraw.
          const own = (r) => r && (r.target === menuButton || r.target === backdrop);
          if (Array.isArray(records) && records.length && records.every(own)) return;
          queueSync();
        });
        o.observe(target, init);
        observers.push(o);
      } catch (err) { /* a target the observer cannot take: badges then follow explicit syncs */ }
    }

    // ---- wire up ----
    listen(doc, 'click', onClick);
    listen(doc, 'keydown', onKeydown);
    listen(doc, 'focusin', onFocusIn);
    if (win) listen(win, 'hashchange', onHashChange);
    if (mq) {
      if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onMediaChange);
      else if (typeof mq.addListener === 'function') mq.addListener(onMediaChange);
    }
    // Every redraw and every count lands in the DOM: one observer on the
    // body covers the bar (`☰`, the docked header, the pills' badges and
    // dots) and the chat's Waiting-on panel; syncs coalesce per task.
    if (doc.body) observe(doc.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden', 'aria-expanded'] });
    sync();

    return {
      open: (kind) => openSheet(kind),
      close: () => closeSheets(false),
      toggle: (kind) => toggleSheet(kind),
      state: () => openKind,
      sync,
      phone,
      menuButton: () => menuButton,
      backdrop: () => backdrop,
      destroy() {
        destroyed = true;
        closeSheets(false);
        observers.forEach((o) => { try { o.disconnect(); } catch (err) { /* already gone */ } });
        listeners.forEach(({ target, type, fn, capture }) => {
          if (typeof target.removeEventListener === 'function') target.removeEventListener(type, fn, capture);
        });
        if (mq) {
          if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onMediaChange);
          else if (typeof mq.removeListener === 'function') mq.removeListener(onMediaChange);
        }
        if (menuButton && typeof menuButton.remove === 'function') menuButton.remove();
        if (backdrop && typeof backdrop.remove === 'function') backdrop.remove();
        menuButton = null;
        backdrop = null;
      }
    };
  }

  global.tcCreatePhoneShell = createPhoneShell;

  if (typeof document !== 'undefined' && typeof window !== 'undefined' && !global.tcPhoneShell) {
    const mount = () => { global.tcPhoneShell = createPhoneShell(document, { window }); };
    if (document.readyState === 'loading' && typeof document.addEventListener === 'function') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
  }
})(typeof window !== 'undefined' ? window : globalThis);
