'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const roadmapFeed = require('../lib/roadmap-feed');

describe('lib/roadmap-feed (#3665)', () => {
  describe('extractVersion', () => {
    it('reads the bare X.Y.Z a milestone title leads with', () => {
      assert.equal(roadmapFeed.extractVersion('v6.8.14: Workspace Tabs Complete'), '6.8.14');
      assert.equal(roadmapFeed.extractVersion('6.8.14 (no v prefix)'), '6.8.14');
    });

    it('answers null for a milestone that names no version at all', () => {
      assert.equal(roadmapFeed.extractVersion('S0-OPS: External Hardware & DNS'), null);
      assert.equal(roadmapFeed.extractVersion(''), null);
      assert.equal(roadmapFeed.extractVersion(null), null);
    });
  });

  describe('classifyIssueState — the 7-pill precedence (#3631)', () => {
    it('reads a closed issue as "closed" unless its stateReason is NOT_PLANNED', () => {
      assert.equal(roadmapFeed.classifyIssueState({ state: 'CLOSED', stateReason: 'COMPLETED' }, [], false), 'closed');
      assert.equal(roadmapFeed.classifyIssueState({ state: 'CLOSED', stateReason: '' }, [], false), 'closed');
      assert.equal(roadmapFeed.classifyIssueState({ state: 'CLOSED', stateReason: 'NOT_PLANNED' }, [], false), 'dropped');
    });

    it('reads an open issue with no linked PR as "open" (not started)', () => {
      assert.equal(roadmapFeed.classifyIssueState({ state: 'OPEN' }, [], false), 'open');
      assert.equal(roadmapFeed.classifyIssueState({ state: 'OPEN' }, null, false), 'open');
    });

    it('reads an open issue with only a draft open PR as "in-progress"', () => {
      const prs = [{ state: 'OPEN', isDraft: true }];
      assert.equal(roadmapFeed.classifyIssueState({ state: 'OPEN' }, prs, false), 'in-progress');
    });

    it('reads an open issue with a non-draft open PR as "in-review"', () => {
      const prs = [{ state: 'OPEN', isDraft: false, reviewDecision: '' }];
      assert.equal(roadmapFeed.classifyIssueState({ state: 'OPEN' }, prs, false), 'in-review');
    });

    it('reads "blocked" ahead of "in-review" when an open PR has changes requested', () => {
      const prs = [
        { state: 'OPEN', isDraft: false, reviewDecision: 'CHANGES_REQUESTED' },
        { state: 'OPEN', isDraft: false, reviewDecision: 'APPROVED' }
      ];
      assert.equal(roadmapFeed.classifyIssueState({ state: 'OPEN' }, prs, false), 'blocked');
    });

    it('reads a merged PR with an unreleased (open) milestone as "in-progress"', () => {
      const prs = [{ state: 'MERGED', isDraft: false }];
      assert.equal(roadmapFeed.classifyIssueState({ state: 'OPEN' }, prs, false), 'in-progress');
    });

    it('reads a merged PR with an already-shipped (closed) milestone as "deployed"', () => {
      const prs = [{ state: 'MERGED', isDraft: false }];
      assert.equal(roadmapFeed.classifyIssueState({ state: 'OPEN' }, prs, true), 'deployed');
    });

    it('reads "blocked" ahead of "deployed" even once a sibling PR already merged', () => {
      const prs = [
        { state: 'MERGED', isDraft: false },
        { state: 'OPEN', isDraft: false, reviewDecision: 'CHANGES_REQUESTED' }
      ];
      assert.equal(roadmapFeed.classifyIssueState({ state: 'OPEN' }, prs, true), 'blocked');
    });
  });

  describe('assembleRoadmapFeed', () => {
    const milestones = [
      { number: 1, title: 'v6.9.0: Next', state: 'open', due_on: null, html_url: 'https://x/ms/1' },
      { number: 2, title: 'v6.8.13: Shipped', state: 'closed', due_on: '2026-12-01T00:00:00Z', html_url: 'https://x/ms/2' },
      { number: 3, title: 'S0-OPS: Hardware', state: 'open', due_on: null, html_url: 'https://x/ms/3' }
    ];
    const issues = [
      { number: 10, title: 'shipped feature', state: 'CLOSED', stateReason: 'COMPLETED', milestone: { number: 2 }, url: 'u10' },
      { number: 11, title: 'next feature', state: 'OPEN', milestone: { number: 1 }, url: 'u11' },
      { number: 12, title: 'untargeted backlog item', state: 'OPEN', milestone: null, url: 'u12' },
      { number: 13, title: 'ops item', state: 'OPEN', milestone: { number: 3 }, url: 'u13' }
    ];
    const pulls = [];

    it('groups issues by their milestone\'s version, newest release last', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
      assert.equal(doc.schema, 'tc.roadmap-feed/v1');
      assert.equal(doc.generatedAt, 500);
      assert.deepEqual(doc.releases.map((r) => r.version), ['v6.8.13', 'v6.9.0']);
    });

    it('omits a milestone with no version in its title, and an issue with no milestone at all', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
      const numbers = doc.releases.flatMap((r) => r.issues.map((i) => i.number));
      assert.ok(!numbers.includes(12), 'untargeted issue #12 must not appear in any release');
      assert.ok(!numbers.includes(13), 'the ops-milestone issue #13 must not appear in any release');
    });

    it('carries the exported LEGEND verbatim, and tags the document with the exported SCHEMA', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
      assert.equal(doc.schema, roadmapFeed.SCHEMA);
      assert.equal(doc.legend.length, 7);
      assert.deepEqual(doc.legend, roadmapFeed.LEGEND.map((e) => ({ ...e })));
    });

    it('every LEGEND key has exactly one STATE_LABELS entry, and vice versa', () => {
      const legendKeys = roadmapFeed.LEGEND.map((e) => e.key).sort();
      const labelKeys = Object.keys(roadmapFeed.STATE_LABELS).sort();
      assert.deepEqual(legendKeys, labelKeys);
      for (const entry of roadmapFeed.LEGEND) {
        assert.equal(roadmapFeed.STATE_LABELS[entry.key], entry.label);
      }
    });

    it('counts each release\'s own issues per pill in pillCounts', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
      const shipped = doc.releases.find((r) => r.version === 'v6.8.13');
      assert.equal(shipped.pillCounts.closed, 1);
      assert.equal(shipped.pillCounts.open, 0);
      const next = doc.releases.find((r) => r.version === 'v6.9.0');
      assert.equal(next.pillCounts.open, 1);
    });

    it('links a PR to the issue it names via closingIssuesReferences, never the reverse', () => {
      const prs = [{ number: 900, state: 'MERGED', isDraft: false, closingIssuesReferences: [{ number: 11 }] }];
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, prs, 500);
      const next = doc.releases.find((r) => r.version === 'v6.9.0');
      const issue11 = next.issues.find((i) => i.number === 11);
      // Milestone #1 ("v6.9.0") is still open, so a merged PR against it reads in-progress, not deployed.
      assert.equal(issue11.state, 'in-progress');
    });

    describe('shipped (#3748) — published tags are the real ground truth, not milestone state', () => {
      it('falls back to the milestone-closed heuristic when releaseTags is omitted entirely (back-compat)', () => {
        const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
        assert.equal(doc.releases.find((r) => r.version === 'v6.8.13').shipped, true, 'closed milestone, no tag data at all');
        assert.equal(doc.releases.find((r) => r.version === 'v6.9.0').shipped, false, 'open milestone, no tag data at all');
      });

      it('an OPEN milestone whose version already has a published tag is shipped', () => {
        // The exact bug PRR flagged: an operator can forget to close the
        // milestone after tagging and publishing the release.
        const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500, [{ tagName: 'v6.9.0' }]);
        assert.equal(doc.releases.find((r) => r.version === 'v6.9.0').shipped, true);
      });

      it('a CLOSED milestone with no matching tag is NOT shipped once real tag data is provided', () => {
        const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500, []);
        assert.equal(doc.releases.find((r) => r.version === 'v6.8.13').shipped, false,
          'an actually-empty (successfully queried) release list is trusted, not treated as missing data');
      });

      it('accepts a bare tag-name string, not just {tagName} objects', () => {
        const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500, ['v6.9.0']);
        assert.equal(doc.releases.find((r) => r.version === 'v6.9.0').shipped, true);
      });
    });
  });

  describe('applyProgressAudits (#3737) — live GitHub precedence wins over the overlay', () => {
    const milestones = [
      { number: 1, title: 'v6.9.0: Next', state: 'open', due_on: null, html_url: 'u1' }
    ];
    const issues = [
      { number: 20, title: 'needs a human call', state: 'OPEN', milestone: { number: 1 }, url: 'u20' },
      { number: 21, title: 'untouched by the overlay', state: 'OPEN', milestone: { number: 1 }, url: 'u21' }
    ];

    it('upgrades a live-open issue to deployed when the overlay finds it deployed', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, [], 500);
      const overlaid = roadmapFeed.applyProgressAudits(doc, [
        { version: 'v6.9.0', issues: { 20: { finding: 'deployed', note: 'merged in PR #1, awaiting a check' } } }
      ]);
      const issue20 = overlaid.releases[0].issues.find((i) => i.number === 20);
      assert.equal(issue20.state, 'deployed');
      assert.equal(issue20.label, roadmapFeed.STATE_LABELS.deployed);
      assert.equal(issue20.auditOverride, true);
      const issue21 = overlaid.releases[0].issues.find((i) => i.number === 21);
      assert.equal(issue21.state, 'open', 'an issue the overlay never names is untouched');
      assert.equal(issue21.auditOverride, undefined);
    });

    it('never derives closed from a "completed" finding on a still-open issue (verified against build-roadmap2.py\'s own state_of())', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, [], 500);
      const overlaid = roadmapFeed.applyProgressAudits(doc, [
        { version: 'v6.9.0', issues: { 20: { finding: 'completed', note: 'shipped in PR #1' } } }
      ]);
      const issue20 = overlaid.releases[0].issues.find((i) => i.number === 20);
      assert.equal(issue20.state, 'open');
      assert.equal(issue20.auditOverride, undefined, '"completed" is bookkeeping only, never a state-changing signal');
    });

    it('a LIVE blocked issue is never overridden by any overlay finding', () => {
      // A real open PR with CHANGES_REQUESTED -- a live-blocked issue.
      const pulls = [{ number: 99, state: 'OPEN', isDraft: false, reviewDecision: 'CHANGES_REQUESTED', closingIssuesReferences: [{ number: 20 }], url: 'p99' }];
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
      assert.equal(doc.releases[0].issues.find((i) => i.number === 20).state, 'blocked', 'sanity: the fixture is really live-blocked');
      const overlaid = roadmapFeed.applyProgressAudits(doc, [
        { version: 'v6.9.0', issues: { 20: { finding: 'deployed', note: 'the audit thinks this already shipped' } } }
      ]);
      const issue20 = overlaid.releases[0].issues.find((i) => i.number === 20);
      assert.equal(issue20.state, 'blocked', 'live blocked must outrank any overlay finding');
      assert.equal(issue20.auditOverride, undefined);
    });

    it('a LIVE in-review issue is never overridden by any overlay finding', () => {
      const pulls = [{ number: 98, state: 'OPEN', isDraft: false, closingIssuesReferences: [{ number: 20 }], url: 'p98' }];
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
      assert.equal(doc.releases[0].issues.find((i) => i.number === 20).state, 'in-review');
      const overlaid = roadmapFeed.applyProgressAudits(doc, [
        { version: 'v6.9.0', issues: { 20: { finding: 'deployed' } } }
      ]);
      assert.equal(overlaid.releases[0].issues.find((i) => i.number === 20).state, 'in-review');
    });

    it('carries the overlay finding\'s own note forward as blockedReason when it resolves to blocked', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, [], 500);
      const overlaid = roadmapFeed.applyProgressAudits(doc, [
        { version: 'v6.9.0', issues: { 20: { finding: 'blocked', note: 'Waiting on an external API key' } } }
      ]);
      const issue20 = overlaid.releases[0].issues.find((i) => i.number === 20);
      assert.equal(issue20.state, 'blocked');
      assert.equal(issue20.blockedReason, 'Waiting on an external API key');
    });

    it('recomputes pillCounts for a release the overlay changed', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, [], 500);
      const overlaid = roadmapFeed.applyProgressAudits(doc, [
        { version: '6.9.0', issues: { 20: { finding: 'in-progress' } } }
      ]);
      assert.equal(overlaid.releases[0].pillCounts['in-progress'], 1);
      assert.equal(overlaid.releases[0].pillCounts.open, 1);
    });

    it('ignores an overlay finding this module\'s vocabulary does not recognise', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, [], 500);
      const overlaid = roadmapFeed.applyProgressAudits(doc, [
        { version: 'v6.9.0', issues: { 20: { finding: 'some-future-finding-shape' } } }
      ]);
      assert.equal(overlaid.releases[0].issues.find((i) => i.number === 20).state, 'open');
    });

    it('is a no-op (returns the same document) for an empty/missing overlay', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, [], 500);
      assert.equal(roadmapFeed.applyProgressAudits(doc, []), doc);
      assert.equal(roadmapFeed.applyProgressAudits(doc, null), doc);
      assert.equal(roadmapFeed.applyProgressAudits(doc, undefined), doc);
    });

    it('never mutates the input document', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, [], 500);
      const before = JSON.parse(JSON.stringify(doc));
      roadmapFeed.applyProgressAudits(doc, [{ version: 'v6.9.0', issues: { 20: { finding: 'deployed' } } }]);
      assert.deepEqual(doc, before);
    });
  });

  describe('getRoadmapFeed — the optional progress_audits overlay (#3737)', () => {
    const deps = {
      listMilestones: () => [{ number: 1, title: 'v6.9.0: Next', state: 'open', due_on: null, html_url: 'u1' }],
      listIssues: () => [{ number: 30, title: 'needs the human call', state: 'OPEN', milestone: { number: 1 }, url: 'u30' }],
      listPulls: () => []
    };

    it('applies readProgressAudits\' return value to the live-fetched document', async () => {
      const result = await roadmapFeed.getRoadmapFeed({
        deps,
        readProgressAudits: () => [{ version: 'v6.9.0', issues: { 30: { finding: 'deployed' } } }]
      });
      assert.equal(result.ok, true);
      assert.equal(result.doc.releases[0].issues[0].state, 'deployed');
    });

    it('serves the feed unchanged when readProgressAudits is omitted', async () => {
      const result = await roadmapFeed.getRoadmapFeed({ deps });
      assert.equal(result.doc.releases[0].issues[0].state, 'open');
    });

    it('serves the feed unchanged when readProgressAudits throws', async () => {
      const result = await roadmapFeed.getRoadmapFeed({
        deps, readProgressAudits: () => { throw new Error('no roadmap2-data.json on this machine'); }
      });
      assert.equal(result.ok, true);
      assert.equal(result.doc.releases[0].issues[0].state, 'open');
    });
  });

  describe('blocked-attention reasons (#3737)', () => {
    it('names the PR that triggered a live-blocked issue', () => {
      const milestones = [{ number: 1, title: 'v6.9.0: Next', state: 'open', due_on: null, html_url: 'u1' }];
      const issues = [{ number: 40, title: 'needs changes', state: 'OPEN', milestone: { number: 1 }, url: 'u40' }];
      const pulls = [{ number: 77, state: 'OPEN', isDraft: false, reviewDecision: 'CHANGES_REQUESTED', closingIssuesReferences: [{ number: 40 }], url: 'p77' }];
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
      const issue = doc.releases[0].issues.find((i) => i.number === 40);
      assert.equal(issue.state, 'blocked');
      assert.equal(issue.blockedReason, 'Changes requested on PR #77');
    });

    it('carries no blockedReason for a non-blocked issue', () => {
      const milestones = [{ number: 1, title: 'v6.9.0: Next', state: 'open', due_on: null, html_url: 'u1' }];
      const issues = [{ number: 41, title: 'fine', state: 'OPEN', milestone: { number: 1 }, url: 'u41' }];
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, [], 500);
      assert.equal(doc.releases[0].issues.find((i) => i.number === 41).blockedReason, undefined);
    });
  });

  describe('openPrNumber/prUrl per issue (#3749)', () => {
    it('names the issue\'s own OPEN linked PR', () => {
      const milestones = [{ number: 1, title: 'v6.9.0: Next', state: 'open', due_on: null, html_url: 'u1' }];
      const issues = [{ number: 50, title: 'in review', state: 'OPEN', milestone: { number: 1 }, url: 'u50' }];
      const pulls = [{ number: 88, state: 'OPEN', isDraft: false, closingIssuesReferences: [{ number: 50 }], url: 'p88' }];
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
      const issue = doc.releases[0].issues.find((i) => i.number === 50);
      assert.equal(issue.openPrNumber, 88);
      assert.equal(issue.prUrl, 'p88');
    });

    it('is null for an issue with no open PR (a merged-but-not-yet-shipped one does not count)', () => {
      const milestones = [{ number: 1, title: 'v6.9.0: Next', state: 'open', due_on: null, html_url: 'u1' }];
      const issues = [{ number: 51, title: 'merged', state: 'OPEN', milestone: { number: 1 }, url: 'u51' }];
      const pulls = [{ number: 89, state: 'MERGED', isDraft: false, closingIssuesReferences: [{ number: 51 }], url: 'p89' }];
      const doc = roadmapFeed.assembleRoadmapFeed(milestones, issues, pulls, 500);
      const issue = doc.releases[0].issues.find((i) => i.number === 51);
      assert.equal(issue.openPrNumber, null);
      assert.equal(issue.prUrl, null);
    });
  });

  describe('fetchRoadmapFeed', () => {
    it('assembles from injected deps with no real gh/network call', async () => {
      const deps = {
        listMilestones: () => [{ number: 1, title: 'v1.0.0: One', state: 'open', due_on: null, html_url: 'u' }],
        listIssues: () => [{ number: 5, title: 'a feature', state: 'OPEN', milestone: { number: 1 }, url: 'u5' }],
        listPulls: () => []
      };
      const doc = await roadmapFeed.fetchRoadmapFeed(deps);
      assert.equal(doc.releases.length, 1);
      assert.equal(doc.releases[0].issues[0].state, 'open');
    });

    it('threads an injected listReleases dep through to shipped (#3748)', async () => {
      const deps = {
        listMilestones: () => [{ number: 1, title: 'v1.0.0: One', state: 'open', due_on: null, html_url: 'u' }],
        listIssues: () => [{ number: 5, title: 'a feature', state: 'CLOSED', milestone: { number: 1 }, url: 'u5' }],
        listPulls: () => [],
        listReleases: () => [{ tagName: 'v1.0.0' }]
      };
      const doc = await roadmapFeed.fetchRoadmapFeed(deps);
      assert.equal(doc.releases[0].shipped, true);
    });

    it('falls back to the milestone heuristic when deps omits listReleases', async () => {
      const deps = {
        listMilestones: () => [{ number: 1, title: 'v1.0.0: One', state: 'closed', due_on: null, html_url: 'u' }],
        listIssues: () => [{ number: 5, title: 'a feature', state: 'CLOSED', milestone: { number: 1 }, url: 'u5' }],
        listPulls: () => []
      };
      const doc = await roadmapFeed.fetchRoadmapFeed(deps);
      assert.equal(doc.releases[0].shipped, true, 'no listReleases dep at all falls back to the closed-milestone heuristic');
    });
  });

  describe('cache read/write', () => {
    let dir;
    let file;

    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-roadmap-feed-cache-'));
      file = roadmapFeed.cachePath(dir);
    });

    after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('reads MISSING when the cache file does not exist yet', () => {
      const result = roadmapFeed.readRoadmapFeedCache(file);
      assert.equal(result.status, roadmapFeed.STATUS.MISSING);
    });

    it('round-trips a written document back as OK', () => {
      const doc = roadmapFeed.assembleRoadmapFeed([], [], [], 42);
      roadmapFeed.writeRoadmapFeedCache(file, doc);
      const result = roadmapFeed.readRoadmapFeedCache(file);
      assert.equal(result.status, roadmapFeed.STATUS.OK);
      assert.equal(result.doc.generatedAt, 42);
    });

    it('reads INVALID for a file that is not a roadmap feed document', () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ not: 'a feed' }));
      const result = roadmapFeed.readRoadmapFeedCache(file);
      assert.equal(result.status, roadmapFeed.STATUS.INVALID);
    });

    it('reads INVALID for a file that is not even JSON', () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'not json at all');
      const result = roadmapFeed.readRoadmapFeedCache(file);
      assert.equal(result.status, roadmapFeed.STATUS.INVALID);
    });

    it('refuses to write a document over MAX_BYTES, as a RoadmapFeedError', () => {
      const hugeIssue = { number: 1, title: 'x'.repeat(5 * 1024 * 1024), url: 'u', state: 'open', label: 'Not started' };
      const doc = { schema: roadmapFeed.SCHEMA, generatedAt: 1, legend: roadmapFeed.LEGEND, releases: [{ version: 'v1.0.0', issues: [hugeIssue] }] };
      assert.throws(() => roadmapFeed.writeRoadmapFeedCache(file, doc), roadmapFeed.RoadmapFeedError);
    });
  });

  describe('getRoadmapFeed — fresh vs. cached-fallback vs. unavailable', () => {
    let dir;
    let file;

    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-roadmap-feed-get-'));
      file = roadmapFeed.cachePath(dir);
    });

    after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('serves a fresh fetch and writes it to the cache for next time', async () => {
      const deps = { listMilestones: () => [], listIssues: () => [], listPulls: () => [] };
      const result = await roadmapFeed.getRoadmapFeed({ cacheFile: file, deps });
      assert.equal(result.ok, true);
      assert.equal(result.stale, false);
      assert.equal(roadmapFeed.readRoadmapFeedCache(file).status, roadmapFeed.STATUS.OK);
    });

    it('falls back at timeoutMs without waiting for a still-pending dependency (#3732 PRR-B BLOCKING 2)', async (t) => {
      // Mock timers (not a real wall-clock wait, per this repo's own small/medium
      // test-tier rule): the injected dependency's own `setTimeout` never fires
      // within this test at all, proving `getRoadmapFeed`'s fallback does not
      // depend on it ever resolving -- only on its OWN deadline timer, advanced
      // here deterministically.
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const neverResolves = () => new Promise(() => { /* deliberately never settles within this test */ });
      const stuckDeps = { listMilestones: neverResolves, listIssues: neverResolves, listPulls: neverResolves };
      const resultPromise = roadmapFeed.getRoadmapFeed({ cacheFile: file, deps: stuckDeps, timeoutMs: 30 });
      t.mock.timers.tick(30);
      const result = await resultPromise;
      assert.equal(result.stale, true);
      assert.ok(/timed out/.test(result.error || ''));
    });

    it('falls back to the last-good cache, marked stale, when the live fetch fails', async () => {
      const failingDeps = {
        listMilestones: () => { throw new Error('rate limited'); },
        listIssues: () => [],
        listPulls: () => []
      };
      const result = await roadmapFeed.getRoadmapFeed({ cacheFile: file, deps: failingDeps });
      assert.equal(result.ok, true);
      assert.equal(result.stale, true);
      assert.ok(result.error);
    });

    it('answers unavailable when the live fetch fails and there is no cache at all', async () => {
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-roadmap-feed-nocache-'));
      try {
        const failingDeps = {
          listMilestones: () => { throw new Error('no network'); },
          listIssues: () => [],
          listPulls: () => []
        };
        const result = await roadmapFeed.getRoadmapFeed({ cacheFile: roadmapFeed.cachePath(emptyDir), deps: failingDeps });
        assert.equal(result.ok, false);
        assert.ok(result.error);
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });

    it('answers unavailable (never throws) when no cacheFile is configured at all and the fetch fails', async () => {
      const failingDeps = { listMilestones: () => { throw new Error('boom'); }, listIssues: () => [], listPulls: () => [] };
      const result = await roadmapFeed.getRoadmapFeed({ deps: failingDeps });
      assert.equal(result.ok, false);
    });
  });
});
