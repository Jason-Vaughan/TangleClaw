'use strict';
/* ── TangleClaw — the unified GitHub-direct roadmap view (#3665, #3631) ── */
/*
 * Pure markup for `lib/roadmap-feed.js`'s `tc.roadmap-feed/v1` document: the
 * 7-pill legend (#3631's "same legend the public roadmap board draws") and,
 * per release, its issues each carrying their own live pill — the same
 * state vocabulary and live-PR-signal precedence as
 * `TangleClaw-Shared/roadmap-board/build-roadmap2.py#state_of()`, computed
 * server-side by `lib/roadmap-feed.js` and simply rendered here.
 *
 * Dynamically loaded by `public/sprint-wave-ui.js#renderReleaseRoadmap`
 * (the same load-once/give-up pattern `public/v6-shell.js` already uses for
 * `public/v6-ssot-charter-view.js` and `public/sprint-wave-ui.js` itself),
 * never by `public/v6-shell.js` directly -- this file owes that module
 * nothing and `public/v6-shell.js` carries no reference to it at all.
 *
 * Dual-usable (`module.exports` alongside the `global.*` assignment below),
 * the same convention `public/sprint-wave-ui.js` already uses, so a test can
 * `require()` the real functions with no DOM/vm sandbox needed.
 *
 * Security: every dynamic value is escaped before it reaches a template
 * string, the same `escapeHtml`-everywhere discipline every other `public/
 * v6-*.js` view module in this repo already documents at its own top.
 */

(function (global) {
  /**
   * Escape a value for safe interpolation into an HTML template string.
   * `null`/`undefined` become `''`, never the literal text "null"/"undefined".
   * @param {*} value
   * @returns {string}
   */
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * One issue's own live pill (#3631): a colored label naming its state in
   * words, never color alone -- `data-pill-state` carries the raw state key
   * for a test or a stylesheet to key off, `aria-label` repeats the same
   * word a sighted reader already sees in the pill's own text.
   * @param {string} state - One of `lib/roadmap-feed.js#LEGEND`'s `key`s.
   * @param {string} label - That state's display label.
   * @returns {string} HTML.
   */
  function tcV6RenderRoadmapPillMarkup(state, label) {
    const safeState = escapeHtml(state);
    return `<span class="v6-roadmap-pill v6-roadmap-pill-${safeState}" data-pill-state="${safeState}">${escapeHtml(label)}</span>`;
  }

  /**
   * The legend every release's own pills are drawn against (#3631): the
   * same 7 states, in the same order, as the public roadmap board's own
   * legend -- rendered once per board, not once per release.
   * @param {Array<{key: string, label: string}>} [legend] - `lib/roadmap-
   *   feed.js#LEGEND` (or the feed document's own `legend`, identical).
   * @returns {string} HTML, `''` for an empty/missing legend.
   */
  function tcV6RenderRoadmapLegendMarkup(legend) {
    const entries = Array.isArray(legend) ? legend : [];
    if (!entries.length) return '';
    const items = entries.map((e) => `<li>${tcV6RenderRoadmapPillMarkup(e && e.key, e && e.label)}</li>`).join('');
    return `<ul class="v6-roadmap-legend" aria-label="Status pill legend">${items}</ul>`;
  }

  /**
   * One release's own issue list, each carrying its live pill.
   * @param {Array<{number: number, title: string, url?: string, state: string, label: string}>} [issues]
   * @returns {string} HTML, a "nothing scheduled" empty state for an empty list.
   */
  function tcV6RenderRoadmapIssueListMarkup(issues) {
    const list = Array.isArray(issues) ? issues : [];
    if (!list.length) return '<p class="v6-workspace-empty">Nothing is scheduled into this release yet.</p>';
    const rows = list.map((issue) => {
      const number = issue && issue.number;
      const title = escapeHtml(issue && issue.title);
      const href = issue && typeof issue.url === 'string' && /^https?:\/\//i.test(issue.url) ? issue.url : null;
      const titleMarkup = href
        ? `<a href="${escapeHtml(href)}" class="v6-roadmap-issue-link">${title}</a>`
        : title;
      return `<li class="v6-roadmap-issue" data-roadmap-issue="${escapeHtml(number)}">`
        + `<span class="v6-roadmap-issue-number">#${escapeHtml(number)}</span> `
        + `<span class="v6-roadmap-issue-title">${titleMarkup}</span> `
        + tcV6RenderRoadmapPillMarkup(issue && issue.state, issue && issue.label)
        + '</li>';
    }).join('');
    return `<ul class="v6-roadmap-issue-list">${rows}</ul>`;
  }

  /**
   * One release block: its version/title heading, due date when known, and
   * its own issue list (each issue carrying its live pill).
   * @param {{version: string, title?: string, dueOn?: (string|null), url?: (string|null),
   *   issues?: Array<object>}} release
   * @returns {string} HTML.
   */
  function tcV6RenderRoadmapReleaseMarkup(release) {
    const r = release || {};
    const heading = escapeHtml(r.title || r.version);
    const headingMarkup = (typeof r.url === 'string' && /^https?:\/\//i.test(r.url))
      ? `<a href="${escapeHtml(r.url)}" class="v6-roadmap-release-link">${heading}</a>`
      : heading;
    const due = r.dueOn ? `<span class="v6-roadmap-release-due">Due ${escapeHtml(String(r.dueOn).slice(0, 10))}</span>` : '';
    return `<section class="v6-roadmap-release" data-roadmap-release="${escapeHtml(r.version)}">`
      + `<h3 class="v6-workspace-panel-subtitle">${headingMarkup}</h3>${due}`
      + tcV6RenderRoadmapIssueListMarkup(r.issues)
      + '</section>';
  }

  /**
   * The whole unified roadmap view (#3665, #3631): the legend once, then
   * every release in the feed's own order.
   * @param {{legend?: Array<object>, releases?: Array<object>}|null} feed -
   *   `lib/roadmap-feed.js`'s `tc.roadmap-feed/v1` document.
   * @returns {string} HTML, a neutral empty state for a missing/empty feed.
   */
  function tcV6RenderRoadmapFeedMarkup(feed) {
    const f = feed || {};
    const releases = Array.isArray(f.releases) ? f.releases : [];
    if (!releases.length) return '<p class="v6-workspace-empty">No roadmap for this fleet yet.</p>';
    const legend = tcV6RenderRoadmapLegendMarkup(f.legend);
    const body = releases.map(tcV6RenderRoadmapReleaseMarkup).join('');
    return `<div class="v6-roadmap-feed-view">${legend}${body}</div>`;
  }

  const roadmapView = {
    tcV6RenderRoadmapPillMarkup,
    tcV6RenderRoadmapLegendMarkup,
    tcV6RenderRoadmapIssueListMarkup,
    tcV6RenderRoadmapReleaseMarkup,
    tcV6RenderRoadmapFeedMarkup
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = roadmapView;
  }
  if (global) {
    Object.assign(global, roadmapView);
    global.TangleClawRoadmapView = roadmapView;
  }
})(typeof window !== 'undefined' ? window : null);
