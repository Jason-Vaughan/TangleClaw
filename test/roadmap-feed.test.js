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

describe('#3803 — PR links through Fixes/Closes/Refs keywords, and live lane signals', () => {
  const MS = [{ number: 1, title: 'v6.8.19: Leg 3', state: 'open', due_on: null, html_url: 'https://x/ms/1' }];
  const issue = (number) => ({ number, title: `issue ${number}`, state: 'OPEN', milestone: { number: 1 }, url: `u${number}` });
  const stateOf = (doc, n) => doc.releases[0].issues.find((i) => i.number === n);

  describe('prIssueLinks', () => {
    it('reads GitHub closing references, closing keywords and Refs keywords, and keeps them apart', () => {
      const links = roadmapFeed.prIssueLinks({
        closingIssuesReferences: [{ number: 1 }],
        body: 'Fixes #2\nCloses #3\nRefs #4\nrelated to #5'
      });
      assert.deepEqual([...links].sort((a, b) => a[0] - b[0]),
        [[1, 'closes'], [2, 'closes'], [3, 'closes'], [4, 'refs'], [5, 'refs']]);
    });

    it('never reads the PR title — GitHub does not read closing keywords there either (#3803 R2)', () => {
      assert.equal(roadmapFeed.prIssueLinks({ title: 'Fixes #2: the board', body: '' }).size, 0);
    });

    it('reads every issue in a list form — GitHub itself closes only the first of "Fixes #A, #B"', () => {
      const links = roadmapFeed.prIssueLinks({ body: 'Fixes #3738, #3668 and #3635 / #3634' });
      assert.deepEqual([...links.keys()].sort(), [3634, 3635, 3668, 3738]);
      assert.ok([...links.values()].every((k) => k === 'closes'));
    });

    it('ignores a bare #N mention with no linking keyword', () => {
      assert.equal(roadmapFeed.prIssueLinks({ body: 'Follow-up to #3627, see the discussion in #3631.' }).size, 0);
    });

    it('an issue named both ways reads closes', () => {
      const links = roadmapFeed.prIssueLinks({ body: 'Refs #7\nFixes #7' });
      assert.equal(links.get(7), 'closes');
    });

    it('ignores a negated keyword — "does not fix", "doesn\'t close", "never resolves" (#3803 R1, PRR-A/PRR-B B1)', () => {
      for (const body of ['This does not fix #123.', 'It doesn\'t close #123', 'never resolves #123', 'Do NOT fix #123 here']) {
        assert.equal(roadmapFeed.prIssueLinks({ body }).size, 0, body);
      }
    });

    it('ignores keywords inside double quotes, curly quotes, inline code, fenced code and blockquotes', () => {
      const body = [
        'Do not write "Fixes #998" in a commit.',
        'Use “Fixes #996” sparingly.',
        'Type `Fixes #995` to close an issue.',
        '```',
        'Fixes #997',
        '```',
        '~~~js',
        '// Refs #994',
        '~~~',
        '> Fixes #993 (quoted from the issue)'
      ].join('\n');
      assert.equal(roadmapFeed.prIssueLinks({ body }).size, 0);
    });

    it('an unclosed fence hides everything after it, never leaking a keyword out of code', () => {
      assert.equal(roadmapFeed.prIssueLinks({ body: 'Notes:\n```\nFixes #992' }).size, 0);
    });

    it('a double-backtick inline span is code, not a link (Arc C1)', () => {
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: '``Fixes #123`` is how you write it\nRefs #1' })], [[1, 'refs']]);
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: 'Write ``Fixes #123`` in the body.\nRefs #1' })], [[1, 'refs']]);
    });

    it('a 4-backtick fence holding a 3-backtick example stays open through it (Arc C1)', () => {
      const body = ['````md', 'How to close an issue:', '```', 'Fixes #124', '```', 'Refs #125', '````', 'Fixes #2'].join('\n');
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body })], [[2, 'closes']]);
    });

    it('a fence closes only on the same character, at least as long, with nothing after it', () => {
      const tilde = ['~~~', 'Fixes #126', '```', 'Fixes #127', '~~~', 'Refs #3'].join('\n');
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: tilde })], [[3, 'refs']]);
      const trailing = ['```', 'Fixes #128', '``` not a closer', 'Refs #129', '```', 'Fixes #4'].join('\n');
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: trailing })], [[4, 'closes']]);
    });

    it('an unmatched backtick run is literal text — a link line after it still links', () => {
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: 'stray ` backtick\nFixes #6' })], [[6, 'closes']]);
    });

    it('an inline span runs across line endings to its equal closer, so a keyword line inside it never links (#3803 R2, PRR-A B3)', () => {
      assert.equal(roadmapFeed.prIssueLinks({ body: '`starts here\nFixes #402\nends here` and more' }).size, 0);
      assert.equal(roadmapFeed.prIssueLinks({ body: '`starts here\n\nFixes #7`' }).size, 0);
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: '`a\nb` Refs #8\nRefs #9' })], [[9, 'refs']],
        'text after a multi-line span is not the start of a line');
    });

    it('a lazy continuation line of a blockquote stays quoted, until a blank line (#3803 R2, PRR-A B2)', () => {
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: '> the reviewer wrote\nFixes #401\n\nRefs #10' })], [[10, 'refs']]);
    });

    it('links only from the start of a line: a keyword inside a sentence is never a link (#3803 R2, PRR-A B1)', () => {
      for (const body of [
        'We cannot fix #1 here',
        'This does not under any circumstances fix #2',
        'No doubt this fixes #3',
        'fix: Fixes #4',
        'see the note; it closes #5 eventually'
      ]) {
        assert.equal(roadmapFeed.prIssueLinks({ body }).size, 0, body);
      }
      // #3803 R3: the first line runs on past its references, so it links
      // nothing; the third ends at a dash description, so #22 links and the
      // mid-sentence #23 never does.
      const links = roadmapFeed.prIssueLinks({ body: 'Fixes #20. No other changes. Refs #21\nNothing else.\nFixes #22 — but does not fix #23' });
      assert.deepEqual([...links], [[22, 'closes']]);
    });

    it('nothing inside an HTML comment links — inline, multi-line or unclosed (#3803 R2, PRR-B)', () => {
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: '<!-- Fixes #901 -->\nRefs #1' })], [[1, 'refs']]);
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: '<!--\nFixes #905\n-->\nRefs #2' })], [[2, 'refs']]);
      assert.equal(roadmapFeed.prIssueLinks({ body: '<!-- unclosed\nFixes #906' }).size, 0);
    });

    it('an indented code line (4 spaces or a tab) never links; up to 3 spaces of indentation still does (#3803 R2, PRR-B)', () => {
      assert.equal(roadmapFeed.prIssueLinks({ body: '    Fixes #902' }).size, 0);
      assert.equal(roadmapFeed.prIssueLinks({ body: '\tFixes #908' }).size, 0);
      assert.deepEqual([...roadmapFeed.prIssueLinks({ body: '   Fixes #4' })], [[4, 'closes']]);
    });

    it('every reviewer probe leaves the named issue exactly as GitHub alone reads it (state-level, #3803 R2)', () => {
      const probes = [
        [903, 'This will not fully resolve or fix #903'],
        [904, 'This cannot fix #904'],
        [909, 'This does not under any circumstances fix #909'],
        [910, 'No doubt this fixes #910'],
        [901, '<!-- Fixes #901 -->'],
        [902, '    Fixes #902'],
        [401, '> the reviewer wrote\nFixes #401'],
        [402, '`starts here\nFixes #402\nends here`'],
        [123, '``Fixes #123``'],
        [124, '````md\n```\nFixes #124\n```\n````'],
        [998, 'Do not write "Fixes #998" in a commit.']
      ];
      const pulls = probes.map(([n, body], i) => ({ number: 5000 + i, state: 'OPEN', isDraft: false, body, url: `p${n}` }));
      const doc = roadmapFeed.assembleRoadmapFeed(MS, probes.map(([n]) => issue(n)), pulls, 1);
      for (const [n, body] of probes) {
        assert.equal(stateOf(doc, n).state, 'open', `#${n} must stay Not started for: ${JSON.stringify(body)}`);
        assert.equal(stateOf(doc, n).openPrNumber, null, `#${n} must not gain a PR link`);
      }
    });

    it('a link line that runs on as a sentence links nothing (#3803 R3, PRR-A B1)', () => {
      for (const body of [
        'Fixes #903 are not part of this change.',
        'Fixes #904? No, that remains out of scope.',
        '- Refs #905 is only an example of the trailer syntax.',
        'Fixes #23 and more prose',
        'Fixes #20: this is not addressed here',
        'Refs #26 / see notes'
      ]) {
        assert.equal(roadmapFeed.prIssueLinks({ body }).size, 0, body);
      }
    });

    it('lazy continuation is paragraph-only: a link after a quoted heading, rule, fence or empty > still links (#3803 R3, PRR-B B2)', () => {
      for (const [body, n] of [
        ['> # Quoted example heading\nFixes #7', 7],
        ['>\nFixes #8', 8],
        ['> ---\nFixes #9', 9],
        ['> ```\nFixes #10', 10],
        ['> quoted para\n\nFixes #14', 14],
        ['> - quoted list item\n- Fixes #12', 12]
      ]) {
        assert.deepEqual([...roadmapFeed.prIssueLinks({ body })], [[n, 'closes']], body);
      }
    });

    it('a plain line right after quoted paragraph text — a list item\'s included — stays quoted, as CommonMark reads it', () => {
      for (const body of ['> a quoted paragraph\nFixes #401', '> - quoted list item\nFixes #11', '> > nested para\nFixes #15']) {
        assert.equal(roadmapFeed.prIssueLinks({ body }).size, 0, body);
      }
    });

    it('quote boundaries hold at state level: quoted-heading links move their issue, lazy-quoted ones do not (#3803 R3)', () => {
      const cases = [
        [7, '> # Quoted example heading\nFixes #7', 'in-review'],
        [8, '>\nFixes #8', 'in-review'],
        [401, '> a quoted paragraph\nFixes #401', 'open'],
        [6, 'Fixes #6? No; this PR only documents the syntax', 'open']
      ];
      const pulls = cases.map(([n, body], i) => ({ number: 7000 + i, state: 'OPEN', isDraft: false, body, url: `p${n}` }));
      const doc = roadmapFeed.assembleRoadmapFeed(MS, cases.map(([n]) => issue(n)), pulls, 1);
      for (const [n, body, want] of cases) assert.equal(stateOf(doc, n).state, want, `#${n}: ${JSON.stringify(body)}`);
    });

    it('a link line may end, take a full stop, a dash-separated description, or one parenthetical', () => {
      const links = roadmapFeed.prIssueLinks({ body: [
        'Fixes #40',
        'Fixes #41.',
        'Fixes #42, #43.',
        '- **Refs #44** — Admin Fleet badges',
        '- **Fixes #45** – scanner disconnect',
        'Refs #46 - release finalizer',
        'Refs #47 (deferred to v6.8.20)'
      ].join('\n') });
      assert.deepEqual([...links].sort((a, b) => a[0] - b[0]), [
        [40, 'closes'], [41, 'closes'], [42, 'closes'], [43, 'closes'], [44, 'refs'], [45, 'closes'], [46, 'refs'], [47, 'refs']
      ]);
    });

    it('run-on link lines leave their issues exactly as GitHub alone reads them (state-level, #3803 R3)', () => {
      const probes = [
        [903, 'Fixes #903 are not part of this change.'],
        [904, 'Fixes #904? No, that remains out of scope.'],
        [905, '- Refs #905 is only an example of the trailer syntax.']
      ];
      const pulls = probes.map(([n, body], i) => ({ number: 6000 + i, state: 'OPEN', isDraft: false, body, url: `p${n}` }));
      const doc = roadmapFeed.assembleRoadmapFeed(MS, probes.map(([n]) => issue(n)), pulls, 1);
      for (const [n, body] of probes) {
        assert.equal(stateOf(doc, n).state, 'open', `#${n} must stay Not started for: ${JSON.stringify(body)}`);
        assert.equal(stateOf(doc, n).openPrNumber, null);
      }
    });

    it('reads the trailer forms this fleet writes: bullets, emphasis, a colon after the keyword, and clauses chained with / ; , | or and', () => {
      const links = roadmapFeed.prIssueLinks({ body: [
        '- **Refs #3541** — badges',
        '* Closes #13',
        '  Fixes: #12',
        'Refs #3542 / Fixes #3575 / Refs #3781',
        'Fixes #30; Refs #31 and Closes #32'
      ].join('\n') });
      assert.deepEqual([...links].sort((a, b) => a[0] - b[0]), [
        [12, 'closes'], [13, 'closes'], [30, 'closes'], [31, 'refs'], [32, 'closes'],
        [3541, 'refs'], [3542, 'refs'], [3575, 'closes'], [3781, 'refs']
      ]);
    });

    it('a real link beside excluded prose still counts, and GitHub\'s own closing references are always kept', () => {
      const links = roadmapFeed.prIssueLinks({
        closingIssuesReferences: [{ number: 30 }],
        body: 'Does not fix #31. Use `Fixes #32` to close.\nFixes #33, #34'
      });
      assert.deepEqual([...links].sort((a, b) => a[0] - b[0]), [[30, 'closes'], [33, 'closes'], [34, 'closes']]);
    });

    it('a false keyword can no longer move an unrelated issue\'s state', () => {
      const pulls = [{ number: 50, state: 'OPEN', isDraft: false, body: 'Do not write "Fixes #997" or `Refs #996`.', url: 'p50' }];
      const doc = roadmapFeed.assembleRoadmapFeed(MS, [issue(997), issue(996)], pulls, 1);
      assert.equal(stateOf(doc, 997).state, 'open');
      assert.equal(stateOf(doc, 996).state, 'open');
      assert.equal(stateOf(doc, 997).openPrNumber, null);
    });

    it('reads keywords from commit messages when the PR carries them', () => {
      const links = roadmapFeed.prIssueLinks({
        body: 'no links here',
        commits: [{ messageHeadline: 'fix: thing', messageBody: 'Refs #3541' }, { messageHeadline: 'Fixes #3575' }]
      });
      assert.equal(links.get(3541), 'refs');
      assert.equal(links.get(3575), 'closes');
    });
  });

  describe('assembleRoadmapFeed with keyword links', () => {
    it('an open PR whose BODY says Fixes #N puts N in review, even with no closingIssuesReferences', () => {
      const pulls = [{ number: 3799, state: 'OPEN', isDraft: false, body: 'Fixes #3738, #3668', url: 'p3799' }];
      const doc = roadmapFeed.assembleRoadmapFeed(MS, [issue(3738), issue(3668)], pulls, 1);
      assert.equal(stateOf(doc, 3738).state, 'in-review');
      assert.equal(stateOf(doc, 3668).state, 'in-review', 'every issue of the list, not just the first');
      assert.equal(stateOf(doc, 3668).openPrNumber, 3799);
    });

    it('a Refs-only open PR lifts a not-started issue to in-progress — never to in-review', () => {
      const pulls = [{ number: 3798, state: 'OPEN', isDraft: false, body: 'Refs #3541', url: 'p3798' }];
      const doc = roadmapFeed.assembleRoadmapFeed(MS, [issue(3541)], pulls, 1);
      assert.equal(stateOf(doc, 3541).state, 'in-progress');
      assert.equal(stateOf(doc, 3541).label, 'In progress');
      assert.equal(stateOf(doc, 3541).openPrNumber, 3798, 'the Refs PR is still where the work is');
    });

    it('a merged Refs-only PR reads in-progress, never deployed, even on a closed milestone', () => {
      const closedMs = [{ ...MS[0], state: 'closed' }];
      const pulls = [{ number: 3798, state: 'MERGED', isDraft: false, body: 'Refs #3541', url: 'p3798' }];
      const doc = roadmapFeed.assembleRoadmapFeed(closedMs, [issue(3541)], pulls, 1);
      assert.equal(stateOf(doc, 3541).state, 'in-progress');
    });

    it('a Refs-only PR with changes requested does not mark the issue blocked', () => {
      const pulls = [{ number: 1, state: 'OPEN', isDraft: false, reviewDecision: 'CHANGES_REQUESTED', body: 'Refs #9', url: 'p1' }];
      const doc = roadmapFeed.assembleRoadmapFeed(MS, [issue(9)], pulls, 1);
      assert.equal(stateOf(doc, 9).state, 'in-progress');
    });

    it('a closing link still wins over a Refs link for the same issue', () => {
      const pulls = [
        { number: 1, state: 'OPEN', isDraft: false, body: 'Refs #9', url: 'p1' },
        { number: 2, state: 'OPEN', isDraft: false, reviewDecision: 'CHANGES_REQUESTED', body: 'Fixes #9', url: 'p2' }
      ];
      const doc = roadmapFeed.assembleRoadmapFeed(MS, [issue(9)], pulls, 1);
      assert.equal(stateOf(doc, 9).state, 'blocked');
      assert.equal(stateOf(doc, 9).blockedReason, 'Changes requested on PR #2');
    });
  });

  describe('fetchRoadmapFeed with open-PR commits', () => {
    it('threads listOpenPullCommits onto the matching PR, so a commit-only Fixes links', async () => {
      const doc = await roadmapFeed.fetchRoadmapFeed({
        listMilestones: () => MS,
        listIssues: () => [issue(3575)],
        listPulls: () => [{ number: 3798, state: 'OPEN', isDraft: false, body: '', url: 'p' }],
        listOpenPullCommits: () => [{ number: 3798, commits: [{ messageHeadline: 'fix: scanner', messageBody: 'Fixes #3575' }] }]
      });
      assert.equal(stateOf(doc, 3575).state, 'in-review');
    });

    it('still assembles when deps omits listOpenPullCommits', async () => {
      const doc = await roadmapFeed.fetchRoadmapFeed({
        listMilestones: () => MS, listIssues: () => [issue(1)], listPulls: () => []
      });
      assert.equal(stateOf(doc, 1).state, 'open');
    });
  });

  describe('applyLaneSignals', () => {
    const base = (states) => ({
      schema: roadmapFeed.SCHEMA,
      releases: [{
        version: 'v6.8.19',
        issues: Object.entries(states).map(([n, state]) => ({ number: Number(n), state, label: roadmapFeed.STATE_LABELS[state] })),
        pillCounts: {}
      }]
    });

    it('a working lane moves a not-started issue to in-progress, naming the lane', () => {
      const doc = roadmapFeed.applyLaneSignals(base({ 5: 'open' }), [{ issue: 5, state: 'working', lane: 'TC-Lane-E' }]);
      assert.equal(stateOf(doc, 5).state, 'in-progress');
      assert.equal(stateOf(doc, 5).label, 'In progress');
      assert.equal(stateOf(doc, 5).lane, 'TC-Lane-E');
      assert.equal(doc.releases[0].pillCounts['in-progress'], 1);
    });

    it('a working lane never downgrades an issue already in review', () => {
      const doc = roadmapFeed.applyLaneSignals(base({ 5: 'in-review' }), [{ issue: 5, state: 'waiting-external', lane: 'L' }]);
      assert.equal(stateOf(doc, 5).state, 'in-review');
    });

    it('a blocked, held or stopped lane marks an open or in-progress issue blocked, with a checkable reason naming the lane', () => {
      const doc = roadmapFeed.applyLaneSignals(base({ 5: 'in-progress', 6: 'open', 7: 'open' }), [
        { issue: 5, state: 'blocked', lane: 'TC-Lane-B', summary: 'waiting on schema number' },
        { issue: 6, state: 'held', lane: 'TC-Lane-C' },
        { issue: 7, state: 'stopped', lane: 'TC-Lane-D' }
      ]);
      assert.equal(stateOf(doc, 5).state, 'blocked');
      assert.equal(stateOf(doc, 5).blockedReason, 'TC-Lane-B reports blocked: waiting on schema number');
      assert.equal(stateOf(doc, 6).blockedReason, 'TC-Lane-C is held');
      assert.equal(stateOf(doc, 7).blockedReason, 'TC-Lane-D is stopped');
      assert.equal(doc.releases[0].pillCounts.blocked, 3);
    });

    it('never overrides live in-review precedence, even with a held or blocked lane (Architect A6819-G0-R3 condition 3)', () => {
      const doc = roadmapFeed.applyLaneSignals(base({ 5: 'in-review', 6: 'deployed' }), [
        { issue: 5, state: 'held', lane: 'TC-Lane-B' },
        { issue: 6, state: 'blocked', lane: 'TC-Lane-B' }
      ]);
      assert.equal(stateOf(doc, 5).state, 'in-review');
      assert.equal(stateOf(doc, 6).state, 'deployed');
    });

    it('never touches an issue GitHub already reads closed or dropped', () => {
      const input = base({ 5: 'closed', 6: 'dropped' });
      const doc = roadmapFeed.applyLaneSignals(input, [{ issue: 5, state: 'blocked', lane: 'L' }, { issue: 6, state: 'working', lane: 'L' }]);
      assert.equal(stateOf(doc, 5).state, 'closed');
      assert.equal(stateOf(doc, 6).state, 'dropped');
    });

    it('keeps a live CHANGES_REQUESTED reason rather than replacing it with a lane one', () => {
      const input = base({ 5: 'blocked' });
      input.releases[0].issues[0].blockedReason = 'Changes requested on PR #1';
      const doc = roadmapFeed.applyLaneSignals(input, [{ issue: 5, state: 'held', lane: 'L' }]);
      assert.equal(stateOf(doc, 5).blockedReason, 'Changes requested on PR #1');
    });

    it('ignores a complete lane and a malformed signal, and never mutates its input', () => {
      const input = base({ 5: 'open' });
      const before = JSON.parse(JSON.stringify(input));
      const doc = roadmapFeed.applyLaneSignals(input, [{ issue: 5, state: 'complete', lane: 'L' }, { issue: '5', state: 'working' }, null]);
      assert.equal(stateOf(doc, 5).state, 'open');
      assert.deepEqual(input, before);
    });
  });

  describe('getRoadmapFeed — lane signals applied when served, never frozen into the cache', () => {
    let dir;
    before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-roadmap-feed-lanes-')); });
    after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('applies readLaneSignals to a fresh fetch, but caches only the live GitHub projection', async () => {
      const file = roadmapFeed.cachePath(dir);
      const deps = { listMilestones: () => MS, listIssues: () => [issue(5)], listPulls: () => [] };
      const result = await roadmapFeed.getRoadmapFeed({
        cacheFile: file, deps, readLaneSignals: () => [{ issue: 5, state: 'blocked', lane: 'TC-Lane-B' }]
      });
      assert.equal(stateOf(result.doc, 5).state, 'blocked');
      assert.equal(stateOf(roadmapFeed.readRoadmapFeedCache(file).doc, 5).state, 'open',
        'a lane that unblocks later must not keep reading blocked from the cache');
    });

    it('applies the CURRENT lane signals to a stale cached document too', async () => {
      const file = roadmapFeed.cachePath(dir);
      const failing = { listMilestones: () => { throw new Error('rate limited'); }, listIssues: () => [], listPulls: () => [] };
      const result = await roadmapFeed.getRoadmapFeed({
        cacheFile: file, deps: failing, readLaneSignals: () => [{ issue: 5, state: 'working', lane: 'TC-Lane-E' }]
      });
      assert.equal(result.stale, true);
      assert.equal(stateOf(result.doc, 5).state, 'in-progress');
    });

    it('a lane block survives the progress_audits overlay, which never overrides blocked', async () => {
      const deps = { listMilestones: () => MS, listIssues: () => [issue(5)], listPulls: () => [] };
      const result = await roadmapFeed.getRoadmapFeed({
        deps,
        readLaneSignals: () => [{ issue: 5, state: 'held', lane: 'L' }],
        readProgressAudits: () => [{ version: '6.8.19', issues: { 5: { finding: 'deployed' } } }]
      });
      assert.equal(stateOf(result.doc, 5).state, 'blocked');
    });

    it('a throwing lane reader leaves the feed as the live facts alone produced it', async () => {
      const deps = { listMilestones: () => MS, listIssues: () => [issue(5)], listPulls: () => [] };
      const result = await roadmapFeed.getRoadmapFeed({ deps, readLaneSignals: () => { throw new Error('store down'); } });
      assert.equal(result.ok, true);
      assert.equal(stateOf(result.doc, 5).state, 'open');
    });
  });
});

describe('#3803 — live lane signals from the workload-fleet composition (Architect ruling A6819-G0-R3)', () => {
  const MS = [{ number: 1, title: 'v6.8.19: Leg 3', state: 'open', due_on: null, html_url: 'https://x/ms/1' }];
  const issue = (number) => ({ number, title: `issue ${number}`, state: 'OPEN', milestone: { number: 1 }, url: `u${number}` });
  const stateOf = (doc, n) => doc.releases[0].issues.find((i) => i.number === n);
  const receipt = (issues, summary) => ({ state: 'working', summary, refs: { issues, prs: [], tasks: [] } });

  describe('laneSignalsFromFleet', () => {
    it('a WORKING or WAITING lane with a current receipt signals each issue its receipt names', () => {
      const signals = roadmapFeed.laneSignalsFromFleet([
        { name: 'TC-Lane-E', availability: 'WORKING', receiptCurrent: true, receipt: receipt([3803, 3737], 'building') },
        { name: 'TC-Lane-B', availability: 'WAITING', receiptCurrent: true, receipt: receipt([3802]) }
      ]);
      assert.deepEqual(signals, [
        { issue: 3803, state: 'working', lane: 'TC-Lane-E', summary: 'building' },
        { issue: 3737, state: 'working', lane: 'TC-Lane-E', summary: 'building' },
        { issue: 3802, state: 'waiting-external', lane: 'TC-Lane-B', summary: null }
      ]);
    });

    it('a HELD or STOPPED lane signals its live launch\'s newest receipt issues even though the HOLD made that receipt stale', () => {
      const signals = roadmapFeed.laneSignalsFromFleet([
        { name: 'TC-Lane-C', availability: 'HELD', receiptCurrent: false, receipt: receipt([10]) },
        { name: 'TC-Lane-D', availability: 'STOPPED', receiptCurrent: false, receipt: receipt([11]) }
      ]);
      assert.deepEqual(signals.map((x) => [x.issue, x.state]), [[10, 'held'], [11, 'stopped']]);
    });

    it('infers nothing: a stale receipt, no receipt, no issue refs, or a non-signal availability adds no signal', () => {
      const signals = roadmapFeed.laneSignalsFromFleet([
        { name: 'a', availability: 'WORKING', receiptCurrent: false, receipt: receipt([1]) },
        { name: 'b', availability: 'WORKING', receiptCurrent: true, receipt: null },
        { name: 'c', availability: 'BLOCKED', receiptCurrent: true, receipt: receipt([]) },
        { name: 'd', availability: 'AVAILABLE', receiptCurrent: true, receipt: receipt([2]) },
        { name: 'e', availability: 'COMPLETE_NOT_CLEAR', receiptCurrent: true, receipt: receipt([3]) },
        { name: 'f', availability: 'UNKNOWN', receiptCurrent: true, receipt: receipt([4]) },
        null,
        { name: 'g', availability: 'WORKING', receiptCurrent: true, receipt: { refs: { issues: ['5', 6.5, null] } } }
      ]);
      assert.deepEqual(signals, []);
    });

    it('is bounded in lanes and in issues per lane', () => {
      const many = Array.from({ length: roadmapFeed.MAX_SIGNAL_LANES + 10 }, (_, i) => ({
        name: `L${i}`, availability: 'WORKING', receiptCurrent: true, receipt: receipt([i])
      }));
      assert.equal(roadmapFeed.laneSignalsFromFleet(many).length, roadmapFeed.MAX_SIGNAL_LANES);
      const wide = [{ name: 'W', availability: 'WORKING', receiptCurrent: true, receipt: receipt(Array.from({ length: 100 }, (_, i) => i + 1)) }];
      assert.ok(roadmapFeed.laneSignalsFromFleet(wide).length < 100);
    });

    it('answers [] for a missing or malformed input, never throwing', () => {
      assert.deepEqual(roadmapFeed.laneSignalsFromFleet(undefined), []);
      assert.deepEqual(roadmapFeed.laneSignalsFromFleet({}), []);
    });
  });

  describe('end to end through getRoadmapFeed', () => {
    const deps = { listMilestones: () => MS, listIssues: () => [issue(20), issue(21), issue(22), issue(23)], listPulls: () => [] };

    it('an injected live WORKING lane reads In progress; a HOLD and a STOP read Blocked with a checkable reason', async () => {
      const lanes = [
        { name: 'TC-Lane-E', availability: 'WORKING', receiptCurrent: true, receipt: receipt([20]) },
        { name: 'TC-Lane-C', availability: 'HELD', receiptCurrent: false, receipt: receipt([21], 'merge gate hold') },
        { name: 'TC-Lane-D', availability: 'STOPPED', receiptCurrent: false, receipt: receipt([22]) }
      ];
      const result = await roadmapFeed.getRoadmapFeed({ deps, readLaneSignals: () => roadmapFeed.laneSignalsFromFleet(lanes) });
      assert.equal(stateOf(result.doc, 20).state, 'in-progress');
      assert.equal(stateOf(result.doc, 20).label, 'In progress');
      assert.equal(stateOf(result.doc, 21).state, 'blocked');
      assert.equal(stateOf(result.doc, 21).blockedReason, 'TC-Lane-C is held: merge gate hold');
      assert.equal(stateOf(result.doc, 22).blockedReason, 'TC-Lane-D is stopped');
      assert.equal(stateOf(result.doc, 23).state, 'open', 'an issue no lane names is untouched');
    });

    for (const [label, reader] of [
      ['absent', undefined],
      ['returning null', () => null],
      ['returning a non-array', () => ({ issue: 20, state: 'held' })],
      ['throwing', () => { throw new Error('store unavailable'); }]
    ]) {
      it(`a lane reader that is ${label} leaves every issue as GitHub alone reads it, without failing the feed`, async () => {
        const result = await roadmapFeed.getRoadmapFeed({ deps, readLaneSignals: reader });
        assert.equal(result.ok, true);
        assert.deepEqual(result.doc.releases[0].issues.map((i) => i.state), ['open', 'open', 'open', 'open']);
      });
    }
  });

  describe('server.js wiring is import-time inert (condition 4)', () => {
    const SERVER_SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

    it('readLaneSignals is wired exactly once, inside the isMainEntry block, beside readProgressAudits', () => {
      const guard = SERVER_SRC.indexOf('if (isMainEntry) {');
      const mount = SERVER_SRC.indexOf('const sprintWaves = createSprintWaveRouter(sprintWaveDeps);');
      assert.ok(guard > 0 && mount > guard, 'the guarded mount block exists');
      const occurrences = [...SERVER_SRC.matchAll(/readLaneSignals:/g)].map((m) => m.index);
      assert.equal(occurrences.length, 1);
      assert.ok(occurrences[0] > guard && occurrences[0] < mount, 'only a real `node server.js` ever reads lane state');
      const audits = SERVER_SRC.indexOf('readProgressAudits:', guard);
      assert.ok(audits > guard && audits < occurrences[0], 'beside the readProgressAudits reader it mirrors');
    });

    it('the reader composes lanes with workload-fleet and maps them only through laneSignalsFromFleet', () => {
      const start = SERVER_SRC.indexOf('readLaneSignals:');
      const block = SERVER_SRC.slice(start, SERVER_SRC.indexOf('const sprintWaves = createSprintWaveRouter', start));
      assert.match(block, /workloadFleet\.laneFor\(session, \{ observer: activityObserver, projectName \}\)/);
      assert.match(block, /roadmapFeed\.laneSignalsFromFleet\(store\.sessions\.listLiveAll\(\)\.slice\(0, roadmapFeed\.MAX_SIGNAL_LANES\)/);
      assert.match(block, /receiptCurrent: lane\.workload\.provenance === 'explicit-receipt'/);
      assert.doesNotMatch(block, /REVISE|reviewDecision|\.run\(|\.prepare\(|writeFile|insert/i, 'reads only; never records or infers a review verdict');
    });
  });
});

describe('#3737 — .github/workflows/roadmap-feed.yml builds the feed in Actions and publishes only on opt-in', () => {
  const WF = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'roadmap-feed.yml'), 'utf8');
  const code = WF.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

  /**
   * One job's text, from its `  <name>:` line to the next job.
   * @param {string} name
   * @returns {string}
   */
  function job(name) {
    const jobs = code.slice(code.indexOf('\njobs:'));
    const start = jobs.indexOf(`\n  ${name}:`);
    assert.ok(start >= 0, `workflow has a ${name} job`);
    const next = jobs.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/);
    return next < 0 ? jobs.slice(start) : jobs.slice(start, start + 1 + next);
  }

  it('builds from lib/roadmap-feed.js, validates the schema, and keeps the result as an artifact on every run', () => {
    const build = job('build');
    assert.match(build, /require\('\.\/lib\/roadmap-feed'\)/);
    assert.match(build, /feed\.fetchRoadmapFeed\(\)/);
    assert.match(build, /doc\.schema !== feed\.SCHEMA/);
    assert.match(build, /feed\.writeRoadmapFeedCache\('out\/roadmap\.json', doc\)/, 'same size limit and atomic write as the server cache');
    assert.match(build, /process\.exit\(1\)/, 'a failed build fails the run');
    assert.match(build, /upload-artifact@[0-9a-f]{40} # v/);
  });

  it('the build job can read GitHub but never write to it', () => {
    const build = job('build');
    assert.match(build, /contents: read/);
    assert.doesNotMatch(build, /: write/);
    assert.match(build, /persist-credentials: false/);
  });

  it('publishes only when the Operator opted in with ROADMAP_FEED_PUBLISH, and only from main', () => {
    assert.match(job('publish'), /if: vars\.ROADMAP_FEED_PUBLISH == 'true' && github\.ref == 'refs\/heads\/main'/);
    assert.match(code, /^permissions:\n {2}contents: read$/m, 'read-only by default');
    assert.equal((code.match(/contents: write/g) || []).length, 1, 'only the publish job can write');
  });

  it('writes only roadmap.json to gh-pages — never a file publish-public-roadmap.sh owns — and never force-pushes', () => {
    const publish = job('publish');
    assert.match(publish, /ref: gh-pages/);
    assert.match(publish, /git add roadmap\.json\n/);
    assert.doesNotMatch(publish, /git add (-A|\.|--all)|index\.html|roadmap-sync-status|reports\/|sprint-/);
    assert.doesNotMatch(publish, /--force|push -f\b|\+HEAD/);
    assert.match(publish, /git pull --quiet --rebase origin gh-pages/, 'rebases onto the other publisher instead of overwriting it');
    assert.match(publish, /\[skip ci\] \[vercel skip\]/);
  });

  it('a rebuild that only changed generatedAt is not a commit', () => {
    assert.match(job('publish'), /jq -S 'del\(\.generatedAt\)' roadmap\.json\) <\(jq -S 'del\(\.generatedAt\)' \.\.\/feed\/roadmap\.json\)/);
  });

  it('runs on issue, milestone and main-branch changes, hourly, and by hand — never on a privileged trigger', () => {
    for (const trigger of ['push:', 'issues:', 'milestone:', 'schedule:', 'workflow_dispatch:']) assert.ok(code.includes(`\n  ${trigger}`), trigger);
    assert.doesNotMatch(code, /pull_request_target|workflow_run|issue_comment/);
  });

  it('runs one at a time and lets a started run finish: GitHub shows a merge as failed when its run is cancelled part-way (#4040)', () => {
    assert.match(code, /^concurrency:\n {2}group: roadmap-feed\n {2}cancel-in-progress: false$/m);
    assert.equal(code.match(/cancel-in-progress/g).length, 1, 'no job cancels one either');
  });
});

describe('#3816 — open-PR commit enrichment is cap-safe, bounded and fail-open (Architect A6819-G0-R6 C1-C4)', () => {
  const MS = [{ number: 1, title: 'v6.8.19: Leg 3', state: 'open', due_on: null, html_url: 'https://x/ms/1' }];
  const issue = (number) => ({ number, title: `issue ${number}`, state: 'OPEN', milestone: { number: 1 }, url: `u${number}` });
  const stateOf = (doc, n) => doc.releases[0].issues.find((i) => i.number === n);
  const LIB_SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'roadmap-feed.js'), 'utf8');

  /**
   * Re-require lib/roadmap-feed.js with `child_process.execFile` replaced, so
   * the REAL default deps run against a fake `gh` and nothing is spawned.
   * @param {object} t - The node:test context (its mock is restored after the test).
   * @param {Function} impl - (file, args, opts, cb) => void
   * @returns {{feed: object, calls: Array<{file: string, args: string[]}>}}
   */
  function withFakeGh(t, impl) {
    const calls = [];
    t.mock.method(require('node:child_process'), 'execFile', (file, args, opts, cb) => { calls.push({ file, args }); impl(file, args, opts, cb); });
    const id = require.resolve('../lib/roadmap-feed');
    delete require.cache[id];
    const feed = require('../lib/roadmap-feed');
    t.after(() => { delete require.cache[id]; });
    return { feed, calls };
  }

  it('C1: the cap-triggering `gh pr list --json number,commits` is gone, and the replacement never asks for authors', () => {
    assert.doesNotMatch(LIB_SRC, /number,commits/);
    assert.doesNotMatch(roadmapFeed.OPEN_PR_COMMITS_QUERY, /author/i);
    assert.match(roadmapFeed.OPEN_PR_COMMITS_QUERY, /commits\(last:50\)\{nodes\{commit\{messageHeadline messageBody\}\}\}/);
  });

  it('C1: the query is bounded to 100 open PRs x 50 commits — 5,000 commit nodes, far under the 500,000 cap', () => {
    assert.equal(roadmapFeed.OPEN_PR_LIMIT, 100);
    assert.equal(roadmapFeed.COMMITS_PER_PR, 50);
    assert.match(roadmapFeed.OPEN_PR_COMMITS_QUERY, /pullRequests\(states:OPEN,first:100,/);
    assert.ok(roadmapFeed.OPEN_PR_LIMIT * roadmapFeed.COMMITS_PER_PR <= 5000);
    assert.doesNotMatch(roadmapFeed.OPEN_PR_COMMITS_QUERY, /pageInfo|endCursor|after:/, 'one request, no pagination');
  });

  it('C1: the real default dep makes exactly ONE `gh api graphql` call with that query, and normalizes its answer', async (t) => {
    const { feed, calls } = withFakeGh(t, (file, args, opts, cb) => {
      cb(null, JSON.stringify({ data: { repository: { pullRequests: { nodes: [
        { number: 3811, commits: { nodes: [{ commit: { messageHeadline: 'fix: x', messageBody: 'Fixes #3794' } }] } }
      ] } } } }));
    });
    const rows = await feed.defaultDeps().listOpenPullCommits();
    assert.equal(calls.length, 1, 'no per-PR fan-out');
    assert.equal(calls[0].file, 'gh');
    assert.deepEqual(calls[0].args.slice(0, 2), ['api', 'graphql']);
    assert.ok(calls[0].args.includes(`query=${feed.OPEN_PR_COMMITS_QUERY}`));
    assert.ok(!calls[0].args.some((a) => /number,commits/.test(a)));
    assert.deepEqual(rows, [{ number: 3811, commits: [{ messageHeadline: 'fix: x', messageBody: 'Fixes #3794' }] }]);
  });

  it('C3: a partially failed query keeps every PR that resolved; the failed PR is left out, not the batch', async (t) => {
    const { feed } = withFakeGh(t, (file, args, opts, cb) => {
      const err = Object.assign(new Error('gh exited 1'), { code: 1 });
      cb(err, JSON.stringify({
        data: { repository: { pullRequests: { nodes: [
          { number: 1, commits: { nodes: [{ commit: { messageHeadline: 'Fixes #10', messageBody: '' } }] } },
          null,
          { number: 3, commits: null },
          { number: 4, commits: { nodes: [null, { commit: { messageHeadline: 'h', messageBody: 'Refs #40' } }] } }
        ] } } },
        errors: [{ message: 'Something went wrong resolving PR 2' }]
      }));
    });
    const rows = await feed.defaultDeps().listOpenPullCommits();
    assert.deepEqual(rows.map((r) => r.number), [1, 4]);
    assert.deepEqual(rows[1].commits, [{ messageHeadline: 'h', messageBody: 'Refs #40' }]);
  });

  it('C3: a query failure with no data at all rejects (and fetchRoadmapFeed then degrades, below)', async (t) => {
    const { feed } = withFakeGh(t, (file, args, opts, cb) => { cb(new Error('GraphQL: node limit exceeded'), ''); });
    await assert.rejects(feed.defaultDeps().listOpenPullCommits(), /node limit/);
  });

  it('C2: enrichment failure never fails the feed — it degrades to body trailers and GitHub closing references', async () => {
    for (const failing of [
      () => { throw new Error('GraphQL: By the time this query traverses to the authors connection ... exceeds 500,000'); },
      () => Promise.reject(new Error('timeout'))
    ]) {
      const doc = await roadmapFeed.fetchRoadmapFeed({
        listMilestones: () => MS,
        listIssues: () => [issue(10), issue(11), issue(12)],
        listPulls: () => [
          { number: 1, state: 'OPEN', isDraft: false, body: 'Fixes #10', url: 'p1' },
          { number: 2, state: 'OPEN', isDraft: false, body: '', closingIssuesReferences: [{ number: 11 }], url: 'p2' }
        ],
        listOpenPullCommits: failing
      });
      assert.equal(stateOf(doc, 10).state, 'in-review', 'a body trailer still links');
      assert.equal(stateOf(doc, 11).state, 'in-review', 'GitHub\'s own closing reference still links');
      assert.equal(stateOf(doc, 12).state, 'open');
    }
  });

  it('C2: a failed enrichment never drops a PR, and the PR title stays excluded', async () => {
    const doc = await roadmapFeed.fetchRoadmapFeed({
      listMilestones: () => MS,
      listIssues: () => [issue(20), issue(21)],
      listPulls: () => [{ number: 5, title: 'Fixes #21', state: 'OPEN', isDraft: false, body: 'Refs #20', url: 'p5' }],
      listOpenPullCommits: () => { throw new Error('down'); }
    });
    assert.equal(stateOf(doc, 20).openPrNumber, 5);
    assert.equal(stateOf(doc, 20).state, 'in-progress');
    assert.equal(stateOf(doc, 21).state, 'open', 'titles are never read (A6819-W1C-R3)');
  });

  it('C3/C4: successful enrichment still links a commit-only trailer, and one PR\'s missing commits do not affect another\'s', async () => {
    const doc = await roadmapFeed.fetchRoadmapFeed({
      listMilestones: () => MS,
      listIssues: () => [issue(30), issue(31)],
      listPulls: () => [
        { number: 7, state: 'OPEN', isDraft: false, body: '', url: 'p7' },
        { number: 8, state: 'OPEN', isDraft: false, body: '', url: 'p8' }
      ],
      listOpenPullCommits: () => roadmapFeed.openPullCommitsFromGraphql({ data: { repository: { pullRequests: { nodes: [
        { number: 7, commits: { nodes: [{ commit: { messageHeadline: 'fix: scanner', messageBody: 'Fixes #30' } }] } },
        { number: 8, commits: null }
      ] } } } })
    });
    assert.equal(stateOf(doc, 30).state, 'in-review', 'the commit-message trailer is preserved');
    assert.equal(stateOf(doc, 31).state, 'open');
  });

  it('PRR-A B1: a HUNG enrichment cannot time out the feed — getRoadmapFeed answers at the enrichment budget with body links intact', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deps = {
      listMilestones: () => MS,
      listIssues: () => [issue(9)],
      listPulls: () => [{ number: 1, state: 'OPEN', isDraft: false, body: 'Fixes #9', url: 'p1' }],
      listOpenPullCommits: () => new Promise(() => { /* never settles */ })
    };
    const resultPromise = roadmapFeed.getRoadmapFeed({ deps, timeoutMs: 30 });
    t.mock.timers.tick(15); // the enrichment budget (half the deadline) — not the 30ms deadline
    const result = await resultPromise;
    assert.equal(result.ok, true, 'the required data was complete; a hung extra source must not fail the feed');
    assert.equal(result.stale, false);
    assert.equal(stateOf(result.doc, 9).state, 'in-review', 'the body trailer still links');
  });

  it('PRR-A B1: a slow enrichment that answers within its budget is still used', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deps = {
      listMilestones: () => MS,
      listIssues: () => [issue(33)],
      listPulls: () => [{ number: 2, state: 'OPEN', isDraft: false, body: '', url: 'p2' }],
      listOpenPullCommits: () => new Promise((resolve) => setTimeout(() => resolve([{ number: 2, commits: [{ messageHeadline: 'x', messageBody: 'Fixes #33' }] }]), 5))
    };
    const resultPromise = roadmapFeed.getRoadmapFeed({ deps, timeoutMs: 30 });
    // The lookup starts in a microtask; let it schedule its own 5ms timer
    // (setImmediate is not mocked) before advancing the clock.
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(5);
    const result = await resultPromise;
    assert.equal(stateOf(result.doc, 33).state, 'in-review', 'the commit-only trailer arrived in time and links');
  });

  it('PRR-A B1: fetchRoadmapFeed bounds a pending enrichment by enrichmentTimeoutMs on its own', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const docPromise = roadmapFeed.fetchRoadmapFeed({
      listMilestones: () => MS,
      listIssues: () => [issue(9)],
      listPulls: () => [{ number: 1, state: 'OPEN', isDraft: false, body: 'Fixes #9', url: 'p1' }],
      listOpenPullCommits: () => new Promise(() => { /* never settles */ })
    }, { enrichmentTimeoutMs: 40 });
    t.mock.timers.tick(40);
    const doc = await docPromise;
    assert.equal(stateOf(doc, 9).state, 'in-review');
  });

  it('PRR-A B1: the real commit query runs under the shorter enrichment budget; the required reads keep the full deadline', async (t) => {
    const seen = [];
    const { feed } = withFakeGh(t, (file, args, opts, cb) => {
      seen.push({ graphql: args[1] === 'graphql', timeout: opts.timeout });
      cb(null, args[1] === 'graphql' ? JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }) : '[]');
    });
    const deps = feed.defaultDeps({ timeoutMs: 15000, enrichmentTimeoutMs: 7500 });
    await deps.listOpenPullCommits();
    await deps.listPulls();
    assert.deepEqual(seen, [{ graphql: true, timeout: 7500 }, { graphql: false, timeout: 15000 }]);
  });

  it('openPullCommitsFromGraphql never throws and honors its own bounds', () => {
    for (const bad of [undefined, null, {}, { data: null }, { data: { repository: null } }, { data: { repository: { pullRequests: { nodes: 'x' } } } }]) {
      assert.deepEqual(roadmapFeed.openPullCommitsFromGraphql(bad), []);
    }
    const many = { data: { repository: { pullRequests: { nodes: Array.from({ length: 150 }, (_, i) => ({
      number: i + 1, commits: { nodes: Array.from({ length: 80 }, () => ({ commit: { messageHeadline: 'h', messageBody: 'b' } })) }
    })) } } } };
    const rows = roadmapFeed.openPullCommitsFromGraphql(many);
    assert.equal(rows.length, roadmapFeed.OPEN_PR_LIMIT);
    assert.ok(rows.every((r) => r.commits.length === roadmapFeed.COMMITS_PER_PR));
  });
});

describe('#3835 — shippedVersions, repo identity and open-milestone issues', () => {
  const URL_BASE = 'https://github.com/Jason-Vaughan/TangleClaw';
  const MS = [
    { number: 144, title: 'v6.12.0: Fleet Packs', state: 'open', due_on: null, html_url: `${URL_BASE}/milestone/144` },
    { number: 168, title: 'v6.8.20: Leg 4', state: 'open', due_on: null, html_url: `${URL_BASE}/milestone/168` }
  ];
  const issue = (number, ms, over) => ({ number, title: `issue ${number}`, state: 'OPEN', stateReason: null, milestone: { number: ms }, url: `${URL_BASE}/issues/${number}`, ...over });
  /** One GraphQL milestone node. */
  const msNode = (number, issues, hasNextPage) => ({ number, issues: { pageInfo: { hasNextPage: Boolean(hasNextPage) }, nodes: issues } });
  const gqlIssue = (number, over) => ({ number, title: `issue ${number}`, state: 'OPEN', stateReason: null, url: `${URL_BASE}/issues/${number}`, ...over });
  const response = (nodes, hasNextPage) => ({ data: { repository: { milestones: { pageInfo: { hasNextPage: Boolean(hasNextPage) }, nodes } } } });
  const numbers = (doc) => doc.releases.flatMap((r) => r.issues.map((i) => i.number)).sort((a, b) => a - b);
  const baseDeps = {
    listMilestones: () => MS,
    listIssues: () => [issue(3834, 168)],
    listPulls: () => [],
    listReleases: () => [{ tagName: 'v6.8.10' }, { tagName: 'v6.8.9' }, { tagName: 'nightly' }]
  };

  describe('normalizeRepoSlug', () => {
    it('answers one spelling for the same repo', () => {
      for (const v of ['Jason-Vaughan/TangleClaw', ' jason-vaughan/tangleclaw\n', 'JASON-VAUGHAN/TANGLECLAW']) {
        assert.equal(roadmapFeed.normalizeRepoSlug(v), 'jason-vaughan/tangleclaw');
      }
      assert.equal(roadmapFeed.normalizeRepoSlug('o/.github'), 'o/.github');
      assert.equal(roadmapFeed.normalizeRepoSlug('user_corp/re.po_1'), 'user_corp/re.po_1');
    });

    it('answers null for anything that is not one owner/repo', () => {
      for (const v of [null, undefined, 42, {}, '', ' ', 'repo', '/repo', 'owner/', 'a/b/c', 'a b/c', 'a/b c', 'a/b\nc/d', '-a/b', 'a/.', 'a/..', 'https://github.com/a/b', 'a/b?x', 'a/b#1']) {
        assert.equal(roadmapFeed.normalizeRepoSlug(v), null, JSON.stringify(v));
      }
    });
  });

  describe('the feed document', () => {
    it('lists every version a release tag names, ascending, including one with no release row', () => {
      const doc = roadmapFeed.assembleRoadmapFeed(MS, [issue(1, 168)], [], 1, [{ tagName: 'v6.8.10' }, 'v6.8.9', { tagName: 'nightly' }, { tagName: 'v6.8.9' }, null]);
      assert.deepEqual(doc.shippedVersions, ['6.8.9', '6.8.10']);
      assert.deepEqual(doc.releases.map((r) => [r.version, r.shipped]), [['v6.8.20', false]]);
    });

    it('claims nothing shipped when no release tags were read, even where the milestone heuristic says so', () => {
      const closed = [{ ...MS[1], state: 'closed' }];
      const doc = roadmapFeed.assembleRoadmapFeed(closed, [issue(1, 168)], [], 1);
      assert.equal(doc.releases[0].shipped, true);
      assert.deepEqual(doc.shippedVersions, []);
    });

    it('names its repo from the rows\' own GitHub links: a milestone, else an issue, else a PR', () => {
      const of = (ms, issues, pulls) => roadmapFeed.assembleRoadmapFeed(ms, issues, pulls, 1).repo;
      assert.equal(of(MS, [], []), 'jason-vaughan/tangleclaw');
      assert.equal(of([{ ...MS[0], html_url: null }], [issue(1, 144)], []), 'jason-vaughan/tangleclaw');
      assert.equal(of([], [], [{ number: 5, state: 'OPEN', url: `${URL_BASE}/pull/5` }]), 'jason-vaughan/tangleclaw');
    });

    it('names no repo when no row links to GitHub', () => {
      for (const url of [undefined, null, 'u', 'https://example.com/a/b/issues/1', 'https://github.com/a/b', 'https://github.com.evil.example/a/b/issues/1']) {
        assert.equal(roadmapFeed.assembleRoadmapFeed([], [{ number: 1, state: 'OPEN', url }], [], 1).repo, null, String(url));
      }
    });
  });

  describe('open-milestone issues', () => {
    it('recovers a live issue the newest-issues window missed, and lists each issue once (#3212)', async () => {
      const doc = await roadmapFeed.fetchRoadmapFeed({
        ...baseDeps,
        listOpenMilestoneIssues: () => roadmapFeed.openMilestoneIssuesFromGraphql(response([
          msNode(144, [gqlIssue(3212), gqlIssue(3213, { state: 'CLOSED', stateReason: 'NOT_PLANNED' })]), msNode(168, [gqlIssue(3834)])
        ]))
      });
      assert.deepEqual(numbers(doc), [3212, 3213, 3834]);
      const packs = doc.releases.find((r) => r.version === 'v6.12.0');
      assert.deepEqual(packs.issues.map((i) => [i.number, i.state]), [[3212, 'open'], [3213, 'dropped']]);
      assert.equal(packs.pillCounts.open, 1);
      assert.deepEqual(doc.truncated, { issues: false, pulls: false, openMilestoneIssues: false });
    });

    it('measures the window\'s own cap on the window, not on the merged list', async () => {
      const window = Array.from({ length: 299 }, (_, i) => issue(5000 + i, 168));
      const extra = { listOpenMilestoneIssues: () => ({ issues: [issue(1, 144), issue(2, 144)], truncated: false }) };
      const under = await roadmapFeed.fetchRoadmapFeed({ ...baseDeps, listIssues: () => window, ...extra });
      assert.equal(numbers(under).length, 301);
      assert.equal(under.truncated.issues, false);
      const full = await roadmapFeed.fetchRoadmapFeed({ ...baseDeps, listIssues: () => [...window, issue(6000, 168)], ...extra });
      assert.equal(full.truncated.issues, true, 'recovering open milestones does not hide that the window was cut');
    });

    it('says so when a milestone holds more than 100 issues, and keeps the 100 it read', async () => {
      const hundred = Array.from({ length: 100 }, (_, i) => gqlIssue(i + 1));
      const deps = (more) => ({ ...baseDeps, listOpenMilestoneIssues: () => roadmapFeed.openMilestoneIssuesFromGraphql(response([msNode(144, hundred, more)])) });
      const over = await roadmapFeed.fetchRoadmapFeed(deps(true));
      assert.equal(numbers(over).length, 101);
      assert.deepEqual(over.truncated, { issues: true, pulls: false, openMilestoneIssues: true });
      const exact = await roadmapFeed.fetchRoadmapFeed(deps(false));
      assert.deepEqual(exact.truncated, { issues: false, pulls: false, openMilestoneIssues: false }, 'exactly 100 is complete');
    });

    it('reads a partly failed or over-long answer as possibly incomplete, keeping what resolved', () => {
      const read = roadmapFeed.openMilestoneIssuesFromGraphql;
      for (const [label, value] of Object.entries({
        'more milestones than one page': response([msNode(144, [gqlIssue(7)])], true),
        'an unresolved milestone': response([null, msNode(144, [gqlIssue(7)])]),
        'an unresolved issue list': response([{ number: 168, issues: null }, msNode(144, [gqlIssue(7)])]),
        'an unresolved issue': response([msNode(144, [null, gqlIssue(7)])])
      })) {
        assert.deepEqual(read(value), { issues: [{ ...gqlIssue(7), milestone: { number: 144 } }], truncated: true }, label);
      }
      const long = read(response([msNode(144, Array.from({ length: 150 }, (_, i) => gqlIssue(i + 1)))]));
      assert.equal(long.issues.length, roadmapFeed.ISSUES_PER_MILESTONE);
      assert.equal(long.truncated, true);
      assert.deepEqual(read(response([])), { issues: [], truncated: false }, 'no open milestones is a complete answer');
    });

    it('any failed lookup leaves exactly the feed the required reads produce', async () => {
      const strip = ({ generatedAt: _at, ...doc }) => doc;
      const without = strip(await roadmapFeed.fetchRoadmapFeed(baseDeps));
      assert.deepEqual(numbers(without), [3834]);
      assert.deepEqual(without.truncated, { issues: false, pulls: false });
      for (const [label, lookup] of Object.entries({
        throws: () => { throw new Error('boom'); },
        rejects: () => Promise.reject(new Error('GraphQL: rate limited')),
        'answers no milestone list': () => roadmapFeed.openMilestoneIssuesFromGraphql({ data: { repository: null } }),
        'answers nothing': () => undefined,
        'answers a malformed value': () => ({ issues: 'x', truncated: true })
      })) {
        assert.deepEqual(strip(await roadmapFeed.fetchRoadmapFeed({ ...baseDeps, listOpenMilestoneIssues: lookup })), without, label);
      }
    });

    it('a hung lookup costs only its own budget: the feed answers fresh, and the commit enrichment still counts', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const resultPromise = roadmapFeed.getRoadmapFeed({
        timeoutMs: 30,
        deps: {
          ...baseDeps,
          listPulls: () => [{ number: 9, state: 'OPEN', isDraft: false, body: '', url: 'p9' }],
          listOpenPullCommits: () => [{ number: 9, commits: [{ messageHeadline: 'x', messageBody: 'Fixes #3834' }] }],
          listOpenMilestoneIssues: () => new Promise(() => { /* never settles */ })
        }
      });
      await new Promise((resolve) => setImmediate(resolve)); // not mocked: lets the answered lookup settle first
      t.mock.timers.tick(15); // the enrichment budget, not the 30ms deadline
      const result = await resultPromise;
      assert.deepEqual([result.ok, result.stale], [true, false]);
      assert.deepEqual(numbers(result.doc), [3834]);
      assert.equal(result.doc.releases[0].issues[0].state, 'in-review');
    });

    it('a hung commit enrichment does not cost the milestone issues either', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const docPromise = roadmapFeed.fetchRoadmapFeed({
        ...baseDeps,
        listOpenPullCommits: () => new Promise(() => { /* never settles */ }),
        listOpenMilestoneIssues: () => ({ issues: [issue(3212, 144)], truncated: false })
      }, { enrichmentTimeoutMs: 40 });
      await new Promise((resolve) => setImmediate(resolve)); // not mocked: lets the answered lookup settle first
      t.mock.timers.tick(40);
      assert.deepEqual(numbers(await docPromise), [3212, 3834]);
    });

    it('the real lookup is one bounded GraphQL call under the enrichment budget, and keeps data that came with errors', async (t) => {
      const calls = [];
      t.mock.method(require('node:child_process'), 'execFile', (file, args, opts, cb) => {
        calls.push({ file, args, timeout: opts.timeout });
        cb(Object.assign(new Error('gh exited 1'), { code: 1 }), JSON.stringify({ ...response([null, msNode(144, [gqlIssue(3212)])]), errors: [{ message: 'partial' }] }));
      });
      const id = require.resolve('../lib/roadmap-feed');
      delete require.cache[id];
      t.after(() => { delete require.cache[id]; });
      const feed = require('../lib/roadmap-feed');
      const answer = await feed.defaultDeps({ timeoutMs: 15000, enrichmentTimeoutMs: 7500 }).listOpenMilestoneIssues();
      assert.equal(calls.length, 1);
      assert.deepEqual([calls[0].file, ...calls[0].args.slice(0, 2), calls[0].timeout], ['gh', 'api', 'graphql', 7500]);
      assert.ok(calls[0].args.includes(`query=${feed.OPEN_MILESTONE_ISSUES_QUERY}`));
      assert.deepEqual(answer, { issues: [{ ...gqlIssue(3212), milestone: { number: 144 } }], truncated: true });
      assert.match(feed.OPEN_MILESTONE_ISSUES_QUERY, /milestones\(states:OPEN,first:100\)/);
      assert.match(feed.OPEN_MILESTONE_ISSUES_QUERY, /issues\(first:100,/);
      assert.equal(feed.OPEN_MILESTONE_ISSUES_QUERY.match(/pageInfo\{hasNextPage\}/g).length, 2, 'asks whether each list was cut');
      assert.doesNotMatch(feed.OPEN_MILESTONE_ISSUES_QUERY, /endCursor|after:/, 'one request, no pagination');
    });
  });
});
