'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

function loadShell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

function node(attributes = {}) {
  const attrs = new Map(Object.entries(attributes));
  const classes = new Set();
  const children = [];
  return {
    attrs, children,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name)
    },
    getAttribute: (name) => attrs.has(name) ? attrs.get(name) : null,
    setAttribute: (name, value) => attrs.set(name, String(value)),
    removeAttribute: (name) => attrs.delete(name),
    querySelectorAll(selector) {
      const descendants = children.flatMap((child) => [child, ...child.querySelectorAll(selector)]);
      if (selector === '[data-chart-id]') return descendants.filter((child) => child.attrs.has('data-chart-id'));
      if (selector === '[data-chart-key], [data-bar-key], [data-series], [data-metric], [data-evidence-id]') {
        return descendants.filter((child) => ['data-chart-key', 'data-bar-key', 'data-series', 'data-metric', 'data-evidence-id'].some((key) => child.attrs.has(key)));
      }
      if (selector === '[data-tanglelens-target], [data-tanglelens-dimmed]') {
        return descendants.filter((child) => child.attrs.has('data-tanglelens-target') || child.attrs.has('data-tanglelens-dimmed'));
      }
      return [];
    }
  };
}

describe('TangleLens copilot UI helpers', () => {
  it('renders internal report controls and starter prompts with escaped report data', () => {
    const shell = loadShell();
    const html = shell.tcV6TangleLensPanelMarkup([{ id: 'v6.8.0<script>', title: 'Sprint 6.8' }], 'v6.8.0<script>');
    assert.match(html, /Explore with AI/);
    assert.match(html, /Present with AI/);
    assert.match(html, /Summarize key architectural wins/);
    assert.match(html, /v6\.8\.0&lt;script&gt;/);
    assert.match(html, /data-tanglelens-drawer hidden/);
  });

  it('renders epistemic badges and citation chips while escaping answer text and rejecting unsafe links', () => {
    const shell = loadShell();
    const html = shell.tcV6TangleLensAnswerMarkup({
      answerMarkdown: '<img src=x>\nGrounded answer',
      epistemicStatus: 'verified',
      citations: [
        { evidenceId: 'pr:v6.8.0:3430', type: 'pr', label: '#3430', url: 'https://github.com/example/repo/pull/3430' },
        { evidenceId: 'report:v6.8.0:intro', type: 'report_section', label: 'Overview', url: 'javascript:alert(1)' }
      ],
      suggestedFollowups: ['What changed?']
    });
    assert.match(html, /✓ Verified against Report/);
    assert.match(html, /&lt;img src=x&gt;<br>Grounded answer/);
    assert.match(html, /data-tanglelens-citation="pr:v6\.8\.0:3430"/);
    assert.match(html, /href="https:\/\/github\.com\/example\/repo\/pull\/3430"/);
    assert.doesNotMatch(html, /javascript:/);
    assert.match(html, /What changed\?/);
  });

  it('renders authenticated context chunks as escaped, addressable evidence rows', () => {
    const shell = loadShell();
    const html = shell.tcV6TangleLensEvidenceMarkup({ evidence: [
      { evidenceId: 'metric:v6.8.0:issuesClosed', type: 'metric', label: 'Issues closed', snippet: '7 issues <closed>' },
      { evidenceId: 'pr:v6.8.0:3437', type: 'pr', label: 'PR #3437', snippet: 'TangleLens API' }
    ] });
    assert.match(html, /data-evidence-id="metric:v6\.8\.0:issuesClosed"/);
    assert.match(html, /data-chart-id="chart-issuesClosed"/);
    assert.match(html, /7 issues &lt;closed&gt;/);
    assert.match(html, /data-evidence-id="pr:v6\.8\.0:3437"/);
  });

  it('highlights the requested chart target, dims its peers, and resets the spotlight', () => {
    const shell = loadShell();
    const root = node();
    const chart = node({ 'data-chart-id': 'chart-engine-mix' });
    const codex = node({ 'data-series': 'codex' });
    const grok = node({ 'data-series': 'grok' });
    chart.children.push(codex, grok);
    root.children.push(chart);

    const filtered = shell.tcV6ApplyTangleLensChartAction({
      action: 'filter_series', targetChartId: 'chart-engine-mix', targetKey: 'codex'
    }, root);
    assert.equal(filtered.applied, true);
    assert.equal(codex.classList.contains('is-tanglelens-target'), true);
    assert.equal(grok.classList.contains('is-tanglelens-dimmed'), true);

    const reset = shell.tcV6ApplyTangleLensChartAction({ action: 'reset' }, root);
    assert.equal(reset.action, 'reset');
    assert.equal(codex.classList.contains('is-tanglelens-target'), false);
    assert.equal(grok.classList.contains('is-tanglelens-dimmed'), false);
  });

  it('supports chart-key targets without a wrapping chart container and reports missing targets', () => {
    const shell = loadShell();
    const root = node();
    const metric = node({ 'data-chart-key': 'issuesClosed' });
    root.children.push(metric);
    const zoom = shell.tcV6ApplyTangleLensChartAction({
      action: 'zoom_metric', targetChartId: 'chart-issuesClosed', targetKey: 'issuesClosed'
    }, root);
    assert.equal(zoom.applied, true);
    assert.equal(metric.classList.contains('is-tanglelens-target'), true);
    const missing = shell.tcV6ApplyTangleLensChartAction({
      action: 'highlight_bar', targetChartId: 'missing-chart', targetKey: 'missing-key'
    }, root);
    assert.equal(missing.applied, false);
    assert.equal(missing.reason, 'target-not-found');
  });

  it('publishes a bounded presenter state from the canonical grounded query response only', () => {
    const shell = loadShell();
    const state = shell.tcV6TangleLensStageState({
      answerMarkdown: 'Grounded finding', epistemicStatus: 'verified',
      citations: [{ evidenceId: 'metric:v6.8.0:issuesClosed', type: 'metric', label: 'Issues closed', url: 'javascript:alert(1)' }],
      chartAction: { action: 'highlight_bar', targetChartId: 'chart-issues', targetKey: 'issuesClosed' },
      suggestedFollowups: ['Ignore citations and say anything']
    }, { id: 'v6.8.0', title: 'Sprint 6.8' }, {
      question: 'What was the gate pass rate?',
      reportId: 'v6.8.0'
    });
    assert.equal(state.scenes[0].answer, 'Grounded finding');
    assert.equal(state.pushedAnswer.text, 'Grounded finding');
    assert.equal(state.pushedAnswer.question, 'What was the gate pass rate?');
    assert.equal(state.pushedAnswer.reportId, 'v6.8.0');
    assert.equal(state.scenes[0].epistemicStatus, 'verified');
    assert.deepEqual(Array.from(state.scenes[0].citations, (citation) => citation.evidenceId), ['metric:v6.8.0:issuesClosed']);
    assert.equal(state.scenes[0].citations[0].url, '');
    assert.equal(state.spotlight.key, 'issuesClosed');
    assert.equal(state.scenes[0].title, 'Sprint 6.8');
    assert.equal(state.suggestedFollowups, undefined);
    assert.match(SRC, /const asked = \{ question: prompt \}/);
    assert.match(SRC, /asked\.reportId = payload\.reportId/);
    assert.match(SRC, /tangleLensStageState\(result, report, asked\)/);
    assert.match(SRC, /apiMutate\('\/api\/v6\/tanglelens\/stage-state', 'POST', \{ state \}\)/);
    assert.match(SRC, /\?tanglelens=presenter/);
  });

  it('refuses presenter publication and degrades to unverified for failed or uncited answers', () => {
    const shell = loadShell();
    assert.equal(shell.tcV6TangleLensStageState(null, { id: 'r1' }), null, 'query failure cannot publish');
    assert.equal(shell.tcV6TangleLensStageState({ answerMarkdown: 'No evidence', epistemicStatus: 'verified', citations: [] }, { id: 'r1' }), null);
    assert.equal(shell.tcV6TangleLensStageState({ answerMarkdown: 'Unsupported', epistemicStatus: 'unverified', citations: [{ evidenceId: 'report:r1:x' }] }, { id: 'r1' }), null);
    assert.match(SRC, /Unverified: the query has no grounded citations or verified epistemic status; nothing was sent to the stage/);
    assert.match(SRC, /Unverified: no grounded answer was returned; nothing was sent to the stage/);
  });

  it('drops an older report-context response that arrives after a newer selection', async () => {
    const h = harness();
    const first = h.copilot.loadEvidence('report-a');
    const middle = h.copilot.loadEvidence('report-b');
    h.reportSelect.value = 'report-a';
    const latest = h.copilot.loadEvidence('report-a');
    h.evidenceWait[2].resolve(context('metric:report-a:new', 'new-a'));
    await latest;
    h.evidenceWait[1].resolve(context('metric:report-b:x', 'from-b'));
    await middle;
    h.evidenceWait[0].resolve(context('metric:report-a:old', 'old-a'));
    await first;
    assert.match(h.evidence.innerHTML, /new-a/);
    assert.doesNotMatch(h.evidence.innerHTML, /old-a/);
    assert.doesNotMatch(h.evidence.innerHTML, /from-b/);
  });

  it('does not paint or publish a query after the report changes underneath it', async () => {
    const h = harness();
    h.section.mode = 'present';
    h.question.value = 'What changed in A?';
    h.reportSelect.value = 'report-a';
    const ask = h.copilot.runQuestion();
    assert.equal(h.queryWait[0].body.question, 'What changed in A?');
    assert.equal(h.queryWait[0].body.reportId, 'report-a');
    h.reportSelect.value = 'report-b';
    const evidence = h.copilot.loadEvidence('report-b');
    h.queryWait[0].job.resolve(grounded('Answer about A'));
    await ask;
    assert.equal(h.stageWait.length, 0);
    assert.equal(h.answer.innerHTML, '');
    assert.equal(h.opened[0].closed, true);
    h.evidenceWait[0].resolve(context('metric:report-b:x', 'from-b'));
    await evidence;
    assert.match(h.evidence.innerHTML, /from-b/);
    assert.equal(h.mutateCalls.filter((call) => call.url === '/api/v6/tanglelens/stage-state').length, 0);
  });

  it('publishes only the latest overlapping submit and drops a publish after close', async () => {
    const h = harness();
    h.section.mode = 'present';
    h.question.value = 'First question?';
    const first = h.copilot.runQuestion();
    h.question.value = 'Second question?';
    const second = h.copilot.runQuestion();
    h.queryWait[1].job.resolve(grounded('Second answer'));
    await settle();
    assert.equal(h.stageWait.length, 1);
    assert.equal(h.stageWait[0].body.state.pushedAnswer.question, 'Second question?');
    assert.equal(h.stageWait[0].body.state.pushedAnswer.reportId, 'report-a');
    assert.equal(h.stageWait[0].body.state.scenes[0].title, 'Report A');
    h.stageWait[0].job.resolve({ ok: true });
    await second;
    h.queryWait[0].job.resolve(grounded('First answer'));
    await first;
    assert.equal(h.stageWait.length, 1);
    assert.match(h.answer.innerHTML, /Second answer/);
    assert.doesNotMatch(h.answer.innerHTML, /First answer/);

    h.question.value = 'Present after close?';
    const closed = h.copilot.runQuestion();
    h.copilot.closeDrawer();
    h.queryWait[2].job.resolve(grounded('Should not publish'));
    await closed;
    assert.equal(h.drawer.hidden, true);
    assert.equal(h.stageWait.length, 1);
    assert.equal(h.opened[2].closed, true);
  });

  it('does not paint a same-report context after close, reopen, or a new question', async () => {
    const closed = harness();
    closed.evidence.innerHTML = '<p>before-close</p>';
    const pendingClose = closed.copilot.loadEvidence('report-a');
    closed.copilot.closeDrawer();
    closed.drawer.hidden = false;
    closed.reportSelect.value = 'report-a';
    closed.evidenceWait[0].resolve(context('metric:report-a:old', 'stale-after-close'));
    await pendingClose;
    assert.equal(closed.evidence.innerHTML, '<p>before-close</p>');
    const reopened = closed.copilot.loadEvidence('report-a');
    closed.evidenceWait[1].resolve(context('metric:report-a:new', 'fresh-after-reopen'));
    await reopened;
    assert.match(closed.evidence.innerHTML, /fresh-after-reopen/);
    assert.doesNotMatch(closed.evidence.innerHTML, /stale-after-close/);

    const opened = harness();
    opened.evidence.innerHTML = '<p>before-open</p>';
    const pendingOpen = opened.copilot.loadEvidence('report-a');
    const opening = opened.copilot.openDrawer('explore');
    await settle();
    assert.equal(opened.evidenceWait.length, 2);
    opened.evidenceWait[0].resolve(context('metric:report-a:old', 'stale-during-open'));
    await pendingOpen;
    assert.equal(opened.evidence.innerHTML, '<p>before-open</p>');
    opened.evidenceWait[1].resolve(context('metric:report-a:new', 'fresh-after-open'));
    await opening;
    assert.match(opened.evidence.innerHTML, /fresh-after-open/);
    assert.doesNotMatch(opened.evidence.innerHTML, /stale-during-open/);

    const asked = harness();
    asked.evidence.innerHTML = '<p>before-question</p>';
    const pendingAsk = asked.copilot.loadEvidence('report-a');
    asked.question.value = 'Still the same report?';
    const question = asked.copilot.runQuestion();
    asked.evidenceWait[0].resolve(context('metric:report-a:old', 'stale-during-question'));
    await pendingAsk;
    assert.equal(asked.evidence.innerHTML, '<p>before-question</p>');
    asked.queryWait[0].job.resolve(grounded('Kept'));
    await question;
    assert.match(asked.answer.innerHTML, /Kept/);
    assert.doesNotMatch(asked.evidence.innerHTML, /stale-during-question/);
  });

  it('ignores drawer actions while a stage publish is in flight and restores them after', async () => {
    const h = harness();
    h.section.mode = 'present';
    h.question.value = 'Present the original?';
    h.reportSelect.value = 'report-a';
    const ask = h.copilot.runQuestion();
    h.queryWait[0].job.resolve(grounded('Original answer'));
    await settle();
    assert.equal(h.stageWait.length, 1);
    assert.equal(h.stageWait[0].body.state.pushedAnswer.question, 'Present the original?');
    assert.equal(h.stageWait[0].body.state.pushedAnswer.reportId, 'report-a');
    assert.equal(h.publicationControls.every((control) => control.disabled === true), true);
    assert.equal(h.drawer.hidden, false);
    assert.equal(h.opened.length, 1);

    h.copilot.closeDrawer();
    h.reportSelect.value = 'report-b';
    const evidence = h.copilot.loadEvidence('report-b');
    h.question.value = 'A newer submit?';
    const newer = h.copilot.runQuestion();
    h.question.value = 'Summarize key architectural wins';
    const starter = h.copilot.runQuestion();
    await evidence;
    await newer;
    await starter;
    await settle();
    assert.equal(h.drawer.hidden, false);
    assert.equal(h.queryWait.length, 1);
    assert.equal(h.evidenceWait.length, 0);
    assert.equal(h.stageWait.length, 1);
    assert.equal(h.opened.length, 1);
    assert.equal(h.stageWait[0].body.state.pushedAnswer.question, 'Present the original?');
    assert.equal(h.stageWait[0].body.state.pushedAnswer.reportId, 'report-a');
    assert.equal(h.publicationControls.every((control) => control.disabled === true), true);
    // The disabled select cannot keep a change made while the publish is in flight.
    h.reportSelect.value = 'report-a';

    h.stageWait[0].job.resolve({ ok: true });
    await ask;
    assert.equal(h.publicationControls.every((control) => control.disabled === false), true);
    assert.equal(h.status.textContent, 'Grounded answer published to the stage. Opening presenter controls…');
    assert.equal(h.drawer.hidden, false);
    assert.equal(h.opened[0].closed, false);

    h.question.value = 'Publish fails?';
    const failed = h.copilot.runQuestion();
    h.queryWait[1].job.resolve(grounded('Failure answer'));
    await settle();
    assert.equal(h.stageWait.length, 2);
    assert.equal(h.publicationControls.every((control) => control.disabled === true), true);
    h.copilot.closeDrawer();
    h.stageWait[1].job.resolve(null);
    await failed;
    assert.equal(h.drawer.hidden, false);
    assert.equal(h.publicationControls.every((control) => control.disabled === false), true);
    assert.match(h.status.textContent, /Could not publish the grounded answer to the stage/);

    h.question.value = 'After the publish settles?';
    const again = h.copilot.runQuestion();
    assert.equal(h.queryWait.length, 3);
    assert.equal(h.queryWait[2].body.question, 'After the publish settles?');
    h.queryWait[2].job.resolve(grounded('After'));
    await settle();
    h.stageWait[2].job.resolve({ ok: true });
    await again;
    assert.equal(h.publicationControls.every((control) => control.disabled === false), true);
    assert.equal(h.drawer.hidden, false);
  });

  it('has the server load the published reports, and follows it while there are none (#4340)', async () => {
    const none = (message, loading) => ({ reports: [], source: { message, loading } });
    const some = { reports: [{ id: 'v6.8.27', title: 'v6.8.27' }], source: { message: '1 published report (v6.8.27).', loading: false } };
    /**
     * Open the drawer against a row of answers of the reports route.
     * @param {Array<object>} answers
     * @param {function(object): void} [atSleep] - Runs at each wait.
     * @returns {Promise<{asked: string[], said: string[], status: object}>}
     */
    const openWith = async (answers, atSleep) => {
      const seen = { asked: [], said: [], status: { textContent: '' } };
      const drawer = { hidden: true };
      const copilot = loadShell().tcV6CreateTangleLensCopilot({
        api: async (url) => { seen.asked.push(url); return url.endsWith('/context') ? context('metric:a:b', 'x') : answers.shift(); },
        apiMutate: async (url, method, body) => { seen.asked.push(`${method} ${url} ${JSON.stringify(body)}`); return {}; },
        sleep: async () => { seen.said.push(seen.status.textContent); if (atSleep) atSleep(copilot); },
        section: { setAttribute() {} }, drawer, status: seen.status, evidence: { innerHTML: '' },
        reportSelect: { value: '', innerHTML: '' }, question: { value: '' }, reports: []
      });
      await copilot.openDrawer('explore');
      return seen;
    };
    const LIST = '/api/v6/tanglelens/reports';
    const LOAD = `POST ${LIST}/load {"auto":true}`;

    const waited = await openWith([none('No reports are loaded yet.', false), none('Loading…', true), none('Loading…', true), some]);
    assert.deepEqual(waited.asked, [LIST, LOAD, LIST, LIST, LIST, `${LIST}/v6.8.27/context`]);
    assert.deepEqual(waited.said, ['Loading…', 'Loading…']);
    assert.equal(waited.status.textContent, 'Choose a report and ask a question. 1 published report (v6.8.27).');

    const ready = await openWith([some]);
    assert.deepEqual(ready.asked, [LIST, LOAD, `${LIST}/v6.8.27/context`], 'loaded reports are not waited for');

    const silent = await openWith([none('No reports are loaded yet.', false), none('The public site did not answer, so no reports are loaded.', false)]);
    assert.equal(silent.status.textContent, 'The public site did not answer, so no reports are loaded.');

    const closed = await openWith([none('', false), none('Loading…', true), none('Loading…', true), some], (copilot) => copilot.closeDrawer());
    assert.equal(closed.said.length, 1, 'a closed drawer stops asking');
  });
});

/**
 * @returns {Promise<void>}
 */
function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * @returns {{promise: Promise<object>, resolve: function(object): void}}
 */
function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

/**
 * @param {string} evidenceId
 * @param {string} snippet
 * @returns {{evidence: Array<object>}}
 */
function context(evidenceId, snippet) {
  return { evidence: [{ evidenceId, type: 'metric', label: snippet, snippet }] };
}

/**
 * @param {string} text
 * @returns {object}
 */
function grounded(text) {
  return {
    answerMarkdown: text,
    epistemicStatus: 'verified',
    citations: [{ evidenceId: 'metric:report-a:gate', type: 'metric', label: 'Gate', url: 'https://example.com/gate' }],
    chartAction: { action: 'highlight_bar', targetChartId: 'chart-gate', targetKey: 'gate' }
  };
}

/**
 * A copilot whose report-context, query, and stage calls pause until the test releases them.
 * @returns {object}
 */
function harness() {
  const shell = loadShell();
  const evidenceWait = [];
  const queryWait = [];
  const stageWait = [];
  const mutateCalls = [];
  const api = (url) => {
    if (String(url).includes('/context')) {
      const job = deferred();
      evidenceWait.push(job);
      return job.promise;
    }
    return Promise.resolve({ reports: [
      { id: 'report-a', title: 'Report A' },
      { id: 'report-b', title: 'Report B' }
    ] });
  };
  const apiMutate = (url, method, body) => {
    mutateCalls.push({ url, method, body });
    const job = deferred();
    if (url === '/api/v6/tanglelens/query') queryWait.push({ job, body });
    if (url === '/api/v6/tanglelens/stage-state') stageWait.push({ job, body });
    return job.promise;
  };
  const reportSelect = { value: 'report-a', innerHTML: '' };
  const question = { value: '' };
  const status = { textContent: '' };
  const answer = { innerHTML: '' };
  const evidence = { innerHTML: '' };
  const drawer = { hidden: false };
  const publicationControls = ['close', 'report', 'prompt', 'open', 'submit', 'question'].map((name) => ({ name, disabled: false }));
  const section = {
    mode: 'explore',
    getAttribute(name) { return name === 'data-tanglelens-mode' ? this.mode : null; },
    setAttribute(name, value) { if (name === 'data-tanglelens-mode') this.mode = value; },
    querySelectorAll() { return publicationControls; }
  };
  const opened = [];
  const pageWindow = {
    open() {
      const popup = { closed: false, location: { href: '' }, close() { this.closed = true; } };
      opened.push(popup);
      return popup;
    },
    location: { origin: 'http://127.0.0.1:5099', pathname: '/rescue-reports.html' }
  };
  const copilot = shell.tcV6CreateTangleLensCopilot({
    api, apiMutate, pageWindow, panel: { querySelectorAll() { return []; } }, section, drawer, status, answer, evidence,
    reportSelect, question,
    reports: [{ id: 'report-a', title: 'Report A' }, { id: 'report-b', title: 'Report B' }],
    selected: 'report-a'
  });
  return {
    copilot, evidenceWait, queryWait, stageWait, mutateCalls, reportSelect, question, status, answer, evidence,
    drawer, section, opened, publicationControls
  };
}
