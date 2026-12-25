'use strict';

/**
 * What the 3-second poll of the presenter's "Live audience questions" block
 * leaves alone (#4049), and what it brings to a second window (#3999). The
 * sessions and questions are the real `lib/tanglelens-qa.js`. The page is a
 * stand-in, so where a browser really puts the cursor needs a browser run.
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createAudienceQa } = require('../lib/tanglelens-qa');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-presenter-qa.js'), 'utf8');

/**
 * A page whose elements lose the focus when they are taken out, as in a browser.
 * @returns {{body: object, activeElement: object, removed: number, createElement: function(string): object}} `removed` counts elements taken out.
 */
function page() {
  const doc = { removed: 0, createElement: (tag) => element(tag) };
  /**
   * @param {string} tag
   * @returns {object}
   */
  function element(tag) {
    const attrs = {};
    const listeners = {};
    const node = {
      children: [], parent: null, textContent: '', style: { width: '', height: '' }, scrollTop: 0, value: '',
      get firstChild() { return node.children[0] || null; },
      setAttribute(name, value) { attrs[name] = String(value); },
      getAttribute: (name) => (name in attrs ? attrs[name] : null),
      addEventListener(type, fn) { listeners[type] = fn; },
      click() { return listeners.click({ target: node }); },
      appendChild(child) {
        assert.equal(child.parent, null, 'this page does not move an element that is still in it');
        child.parent = node;
        node.children.push(child);
      },
      removeChild(child) {
        assert.ok(node.children.includes(child));
        doc.removed += 1;
        if (child === doc.activeElement || child.all().includes(doc.activeElement)) doc.activeElement = doc.body;
        node.children = node.children.filter((item) => item !== child);
        child.parent = null;
      },
      all: () => node.children.flatMap((child) => [child, ...child.all()]),
      fits(selector) {
        const [, name, value] = selector.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
        return name in attrs && (value === undefined || attrs[name] === value);
      },
      querySelectorAll: (selector) => node.all().filter((child) => child.fits(selector)),
      querySelector: (selector) => node.querySelectorAll(selector)[0] || null,
      closest(selector) {
        for (let up = node; up; up = up.parent) if (up.fits(selector)) return up;
        return null;
      },
      focus() { doc.activeElement = node; }
    };
    if (tag === 'textarea') {
      Object.assign(node, {
        selectionStart: 0, selectionEnd: 0, selectionDirection: 'none',
        setSelectionRange(start, end, direction) {
          Object.assign(node, { selectionStart: start, selectionEnd: end, selectionDirection: direction });
        }
      });
    }
    return node;
  }
  doc.body = element('body');
  doc.activeElement = doc.body;
  return doc;
}

describe('the presenter poll', () => {
  let qa;
  let stage;
  let stageDown;
  let slowStage;
  let relayDown;
  let at;

  beforeEach(() => {
    let id = 0;
    at = 0;
    stage = { sceneIndex: 0, scenes: [] };
    stageDown = false;
    slowStage = null;
    relayDown = false;
    qa = createAudienceQa({
      now: () => at,
      nextId: () => `q${++id}`,
      query: ({ question }) => ({
        ok: true,
        body: {
          answerMarkdown: `Answer to ${question}`, epistemicStatus: 'verified',
          citations: [{ evidenceId: 'metric:gate', type: 'metric', label: 'Gate', url: '' }]
        }
      })
    });
  });

  /**
   * One presenter window on the shared server and stage.
   * @param {object} [options]
   * @param {string} [options.reportId] - The report in the window's address.
   * @param {function(string, string): Promise<void>} [options.after] - Runs between an answer and its arrival.
   * @returns {object}
   */
  function openWindow({ reportId = '', after } = {}) {
    const sandbox = { console, URL };
    sandbox.window = sandbox;
    vm.runInNewContext(SOURCE, sandbox);
    const doc = page();
    const saved = {};
    const posts = [];
    const answer = (method, url, payload) => {
      if (url.endsWith('/stage-state')) {
        if (relayDown) return { status: 503, body: {} };
        posts.push(payload.state);
        stage = payload.state;
        return { status: 200, body: { state: stage } };
      }
      if (url.endsWith('/qa/queue')) return qa.queue();
      if (url.endsWith('/qa/session')) return payload.action === 'create' ? qa.create(payload.reportId) : qa.close();
      return qa.moderate(url.split('/').at(-2), payload);
    };
    const deck = sandbox.tcCreatePresenterQa({
      document: doc,
      mount: doc.body,
      reportId,
      every: () => 1,
      cancel() {},
      storage: { getItem: (key) => saved[key] || null, setItem(key, value) { saved[key] = value; }, removeItem(key) { delete saved[key]; } },
      readStage: async () => (stageDown ? null : (slowStage || stage)),
      async request(method, url, payload) {
        const { status, body, code } = answer(method, url, payload);
        // As the route sends it: a refusal carries its code in the body.
        const result = JSON.parse(JSON.stringify({ status, body: body || { code } }));
        if (after) await after(method, url);
        return result;
      }
    });
    const find = (selector) => doc.body.querySelector(selector);
    return {
      doc, deck, posts, find,
      card: (id) => find(`[data-qa-id="${id}"]`),
      part: (id, name) => find(`[data-qa-id="${id}"]`).querySelector(`[data-qa-${name}]`),
      line: () => find('[data-qa-session]').textContent,
      toggle: () => find('[data-qa-session-toggle]').textContent,
      picked: () => doc.body.querySelectorAll('[aria-pressed="true"]').map((button) => button.getAttribute('data-qa-qr-mode')),
      note: () => JSON.parse(saved['tanglelens-qa-session'] || 'null')
    };
  }

  /**
   * Send one audience question.
   * @param {string} question
   * @returns {void}
   */
  function send(question) {
    at += 60000;
    const code = qa.sessionView().code;
    assert.equal(qa.submit(code, { question }, `203.0.113.${at / 60000}`).status, 202);
  }

  describe('leaves the presenter\'s place in a card alone (#4049)', () => {
    let win;

    beforeEach(async () => {
      win = openWindow({ reportId: 'v6.8.1' });
      await win.deck.toggleSession();
      send('one');
      send('two');
      await win.deck.refresh();
    });

    it('keeps the same card while its question has not changed', async () => {
      const [one, two] = [win.card('q1'), win.card('q2')];
      const answer = win.part('q1', 'editor');
      answer.focus();
      answer.value = 'BEFORE';
      answer.setSelectionRange(2, 4, 'backward');
      answer.style.height = '112px';
      const { removed } = win.doc;
      await win.deck.refresh();
      assert.equal(win.doc.removed, removed, 'no card left the page, not even for a moment');
      assert.equal(win.card('q1'), one);
      assert.equal(win.card('q2'), two);
      assert.equal(win.doc.activeElement, answer);
      assert.deepEqual([answer.value, answer.selectionStart, answer.selectionEnd, answer.style.height], ['BEFORE', 2, 4, '112px']);
    });

    it('adds a new question without touching the cards before it', async () => {
      const [one, two] = [win.card('q1'), win.card('q2')];
      win.part('q2', 'note').focus();
      send('three');
      await win.deck.refresh();
      assert.deepEqual(win.find('[data-qa-list="review"]').children, [one, two, win.card('q3')]);
      assert.equal(win.doc.activeElement, two.querySelector('[data-qa-note]'));
    });

    it('gives the place back when a card before it leaves the group', async () => {
      const two = win.card('q2');
      const note = win.part('q2', 'note');
      note.focus();
      note.value = 'mid-sentence';
      note.setSelectionRange(3, 3, 'none');
      note.scrollTop = 40;
      qa.moderate('q1', { action: 'dismiss' });
      await win.deck.refresh();
      assert.equal(win.card('q1').getAttribute('data-qa-kind'), 'dismissed');
      assert.deepEqual(win.find('[data-qa-list="review"]').children, [two]);
      assert.equal(win.doc.activeElement, note);
      assert.deepEqual([note.value, note.selectionStart, note.scrollTop], ['mid-sentence', 3, 40]);
    });

    it('rebuilds a changed card with the place and the box sizes it had', async () => {
      const old = win.card('q1');
      const note = win.part('q1', 'note');
      win.part('q1', 'editor').style.height = '112px';
      note.style.width = '300px';
      note.focus();
      note.value = 'ask Ada';
      note.setSelectionRange(1, 5, 'forward');
      note.scrollTop = 12;
      qa.moderate('q1', { action: 'edit_draft', draftAnswerMarkdown: 'Edited in another window.' });
      await win.deck.refresh();
      assert.notEqual(win.card('q1'), old);
      assert.equal(win.part('q1', 'draft').textContent, 'Edited in another window.');
      assert.equal(win.card('q1').getAttribute('data-qa-kind'), 'drafting');
      const now = win.part('q1', 'note');
      assert.equal(win.doc.activeElement, now);
      assert.deepEqual([now.value, now.selectionStart, now.selectionEnd, now.selectionDirection, now.scrollTop, now.style.width],
        ['ask Ada', 1, 5, 'forward', 12, '300px']);
      assert.equal(win.part('q1', 'editor').style.height, '112px');
      qa.moderate('q1', { action: 'edit_draft', draftAnswerMarkdown: 'Edited once more.' });
      await win.deck.refresh();
      assert.equal(win.part('q1', 'draft').textContent, 'Edited once more.', 'also when only the draft is new');
    });

    it('keeps the Tab place on a button whose card its own click rebuilt', async () => {
      win.part('q1', 'editor').value = '  My answer.  ';
      win.part('q1', 'save').focus();
      await win.part('q1', 'save').click();
      assert.equal(win.doc.activeElement, win.part('q1', 'save'));
      assert.equal(win.part('q1', 'editor').value, 'My answer.', 'the box shows what was saved');
      win.part('q1', 'editor').value = '  My answer.  ';
      await win.part('q1', 'save').click();
      assert.equal(win.part('q1', 'editor').value, 'My answer.', 'also when the save changed nothing on the card');
    });

    it('takes no focus of its own', async () => {
      win.find('[data-qa-report]').focus();
      send('three');
      qa.moderate('q1', { action: 'dismiss' });
      await win.deck.refresh();
      assert.equal(win.doc.activeElement, win.find('[data-qa-report]'));
      win.part('q2', 'approve').focus();
      await win.part('q2', 'approve').click();
      assert.equal(win.card('q2').getAttribute('data-qa-kind'), 'projected');
      assert.equal(win.doc.activeElement, win.doc.body, 'the approved card has no such button any more');
    });
  });

  it('draws the picked QR mode like the picked scene (#3999)', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'tanglelens-stage.css'), 'utf8');
    assert.match(css, /\.tanglelens-thumb\.is-active,\n\.tanglelens-presenter-qa \[aria-pressed="true"\] \{/);
    const win = openWindow();
    assert.deepEqual(win.picked(), ['hidden']);
    assert.ok(win.find('[aria-pressed="true"]').closest('[aria-label="Live audience questions"]'), 'inside the block the rule names');
  });

  describe('tells a second window which session is open (#3999)', () => {
    it('takes over the code, the QR mode and the card on the stage', async () => {
      const second = openWindow();
      await second.deck.refresh();
      assert.equal(second.line(), 'No audience session is open.');
      const first = openWindow({ reportId: 'v6.8.1' });
      await first.deck.setQrMode('corner');
      await first.deck.toggleSession();
      send('one');
      await first.deck.refresh();
      await first.deck.approveAndProject('q1');
      await second.deck.refresh();
      const { code } = qa.sessionView();
      assert.equal(second.line(), `Audience code ${code} is open at /qa/${code}.`);
      assert.equal(second.line(), first.line());
      assert.equal(second.toggle(), 'Close audience questions');
      assert.deepEqual(second.picked(), ['corner']);
      assert.equal(second.card('q1').getAttribute('data-qa-kind'), 'projected');
      assert.deepEqual(second.note(), { code, status: 'open', reportId: 'v6.8.1', qrMode: 'corner' });
      await second.deck.setQrMode('bumper');
      assert.deepEqual([{ ...stage.qaSession }, stage.qaSpotlight.id], [{ code, qrMode: 'bumper', status: 'open' }, 'q1'], 'its change keeps the rest of the stage');
    });

    it('shows and keeps what the other window put on the stage later', async () => {
      const first = openWindow({ reportId: 'v6.8.1' });
      const second = openWindow({ reportId: 'v6.8.1' });
      await first.deck.toggleSession();
      send('one');
      send('two');
      await Promise.all([first.deck.refresh(), second.deck.refresh()]);
      await first.deck.approveAndProject('q1');
      await second.deck.setQrMode('corner');
      assert.deepEqual([stage.qaSpotlight.id, stage.qaSession.qrMode], ['q1', 'corner'], 'no poll in between');
      assert.deepEqual(second.picked(), ['corner']);
      await first.deck.approveAndProject('q2');
      assert.deepEqual([stage.qaSpotlight.id, stage.qaSession.qrMode], ['q2', 'corner'], 'no poll in between');
      await Promise.all([first.deck.refresh(), second.deck.refresh()]);
      for (const win of [first, second]) {
        assert.deepEqual(win.picked(), ['corner']);
        assert.equal(win.note().qrMode, 'corner');
        assert.deepEqual([win.card('q1'), win.card('q2')].map((card) => card.getAttribute('data-qa-kind')), ['review', 'projected']);
      }
      await second.deck.dismiss('q2');
      await first.deck.refresh();
      await first.deck.setQrMode('bumper');
      assert.deepEqual([stage.qaSpotlight, stage.qaSession.qrMode], [null, 'bumper'], 'the dismissed card does not come back');
      await second.deck.refresh();
      assert.equal(second.note().qrMode, 'bumper', 'a reload keeps it');
    });

    it('still clears a dismissed card that a poll finds on the stage', async () => {
      const win = openWindow({ reportId: 'v6.8.1' });
      await win.deck.toggleSession();
      send('one');
      await win.deck.refresh();
      await win.deck.approveAndProject('q1');
      relayDown = true;
      await win.deck.dismiss('q1');
      relayDown = false;
      assert.equal(stage.qaSpotlight.id, 'q1', 'the relay refused the clear');
      await win.deck.refresh();
      await win.deck.setQrMode('corner');
      assert.deepEqual([stage.qaSpotlight, stage.qaSession.qrMode], [null, 'corner']);
    });

    it('says so when the first window closes the session, and follows the next one', async () => {
      const first = openWindow({ reportId: 'v6.8.1' });
      const second = openWindow({ reportId: 'v6.8.1' });
      await first.deck.toggleSession();
      await second.deck.refresh();
      const { code } = qa.sessionView();
      await first.deck.toggleSession();
      await second.deck.refresh();
      assert.equal(second.line(), `Audience code ${code} is closed.`);
      assert.equal(second.toggle(), 'Open audience questions');
      assert.equal(second.note().status, 'closed');
      await first.deck.toggleSession();
      await second.deck.refresh();
      const next = qa.sessionView().code;
      assert.notEqual(next, code);
      assert.equal(second.line(), `Audience code ${next} is open at /qa/${next}.`);
    });

    it('only names the session of another report, and still closes it only when asked', async () => {
      const first = openWindow({ reportId: 'v6.8.1' });
      await first.deck.toggleSession();
      const other = openWindow({ reportId: 'v6.8.0' });
      await other.deck.refresh();
      const { code } = qa.sessionView();
      assert.equal(other.line(), `Audience code ${code} is open at /qa/${code} for report v6.8.1.`);
      assert.equal(other.toggle(), 'Open audience questions');
      assert.equal(other.note(), null);
      await other.deck.toggleSession();
      assert.equal(other.find('[data-qa-recover]').textContent, 'Close existing audience session');
      assert.equal(qa.sessionView().status, 'open');
      await other.deck.closeExistingSession();
      assert.equal(qa.sessionView().status, 'closed');
      assert.equal(other.line(), 'No audience session is open.');
    });

    it('takes nothing over before it can see the session on the stage', async () => {
      const first = openWindow({ reportId: 'v6.8.1' });
      const second = openWindow({ reportId: 'v6.8.1' });
      await first.deck.toggleSession();
      const { code } = qa.sessionView();
      const shown = stage;
      for (const [down, state] of [[true, shown], [false, { sceneIndex: 0, scenes: [] }], [false, { ...shown, qaSession: { ...shown.qaSession, code: 'OLDCOD' } }]]) {
        stageDown = down;
        stage = state;
        await second.deck.refresh();
        assert.equal(second.line(), `Audience code ${code} is open at /qa/${code}.`);
        assert.equal(second.toggle(), 'Open audience questions');
      }
      await second.deck.setQrMode('bumper');
      assert.deepEqual(second.posts, []);
      stage = shown;
      await second.deck.refresh();
      assert.equal(second.toggle(), 'Close audience questions');
    });

    it('leaves a report id the presenter is typing', async () => {
      const second = openWindow();
      second.find('[data-qa-report]').value = 'v6.7';
      await openWindow({ reportId: 'v6.8.1' }).deck.toggleSession();
      await second.deck.refresh();
      assert.equal(second.toggle(), 'Close audience questions');
      assert.equal(second.find('[data-qa-report]').value, 'v6.7');
    });

    it('forgets the session it named when the server has none', async () => {
      const other = openWindow({ reportId: 'v6.8.0' });
      await openWindow({ reportId: 'v6.8.1' }).deck.toggleSession();
      await other.deck.refresh();
      qa = createAudienceQa({});
      await other.deck.refresh();
      assert.equal(other.line(), 'No audience session is open.');
    });

    it('drops the offer to close a session it has taken over', async () => {
      const second = openWindow();
      await openWindow({ reportId: 'v6.8.1' }).deck.toggleSession();
      second.find('[data-qa-report]').value = 'v6.8.1';
      await second.deck.toggleSession();
      assert.equal(second.find('[data-qa-recover]').textContent, 'Close existing audience session');
      await second.deck.refresh();
      assert.equal(second.toggle(), 'Close audience questions');
      assert.equal(second.find('[data-qa-recover]').textContent, '');
    });

    describe('when an answer arrives late', () => {
      let release;
      let late;
      let win;

      beforeEach(() => {
        late = '';
        win = openWindow({
          reportId: 'v6.8.1',
          after: (method, url) => (late && url.endsWith(late) ? new Promise((resolve) => { release = resolve; }) : undefined)
        });
      });

      /**
       * Start a poll whose answer waits until the returned function is called.
       * @returns {Promise<function(): Promise<void>>}
       */
      async function slowPoll() {
        late = '/qa/queue';
        const poll = win.deck.refresh();
        await new Promise(setImmediate);
        late = '';
        const arrive = release;
        return () => { arrive(); return poll; };
      }

      it('does not reopen a session this window has closed', async () => {
        await win.deck.toggleSession();
        const { code } = qa.sessionView();
        const arrive = await slowPoll();
        await win.deck.toggleSession();
        await arrive();
        assert.equal(win.line(), `Audience code ${code} is closed.`);
      });

      it('does not bring back a session of another window that this one has closed', async () => {
        qa.create('v6.8.1');
        await win.deck.toggleSession();
        const arrive = await slowPoll();
        await win.deck.closeExistingSession();
        await arrive();
        assert.equal(win.line(), 'No audience session is open.');
      });

      it('does not close a session this window has just opened', async () => {
        qa.create('v6.8.1');
        qa.close();
        const arrive = await slowPoll();
        late = '/stage-state';
        const opening = win.deck.toggleSession();
        await new Promise(setImmediate);
        await arrive();
        assert.equal(win.note().status, 'open');
        late = '';
        release();
        await opening;
        assert.equal(stage.qaSession.status, 'open');
        assert.equal(win.line(), `Audience code ${qa.sessionView().code} is open at /qa/${qa.sessionView().code}.`);
      });

      it('does not undo a QR mode that is on its way to the stage, or has just arrived', async () => {
        await win.deck.toggleSession();
        const shown = stage;
        late = '/stage-state';
        const picking = win.deck.setQrMode('corner');
        await new Promise(setImmediate);
        stage = shown;
        await win.deck.refresh();
        assert.deepEqual(win.picked(), ['corner'], 'on its way');
        let look;
        slowStage = new Promise((resolve) => { look = resolve; });
        const poll = win.deck.refresh();
        await new Promise(setImmediate);
        late = '';
        release();
        await picking;
        look(shown);
        await poll;
        assert.deepEqual(win.picked(), ['corner'], 'just arrived');
      });

      it('publishes the picked QR mode when a poll reads the old one meanwhile', async () => {
        await win.deck.toggleSession();
        const shown = stage;
        let look;
        slowStage = new Promise((resolve) => { look = resolve; });
        const picking = win.deck.setQrMode('corner');
        slowStage = null;
        await win.deck.refresh();
        look(shown);
        await picking;
        assert.equal(stage.qaSession.qrMode, 'corner');
        assert.deepEqual(win.picked(), ['corner']);
      });

      it('does not take a session over after a newer poll saw it close', async () => {
        await openWindow({ reportId: 'v6.8.1' }).deck.toggleSession();
        const shown = stage;
        let look;
        slowStage = new Promise((resolve) => { look = resolve; });
        const poll = win.deck.refresh();
        await new Promise(setImmediate);
        slowStage = null;
        qa.close();
        await win.deck.refresh();
        look(shown);
        await poll;
        assert.equal(win.line(), 'No audience session is open.');
      });
    });
  });
});
