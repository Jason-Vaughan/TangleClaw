'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const modelStatus = require('../lib/model-status');

describe('model-status', () => {
  afterEach(() => {
    modelStatus._reset();
  });

  describe('_parseAtlassian', () => {
    it('parses operational status by component id', () => {
      const json = {
        components: [
          { id: 'abc123', name: 'Claude Code', status: 'operational' }
        ],
        status: { indicator: 'none', description: 'All Systems Operational' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc123', componentName: 'Claude Code' });
      assert.equal(result.status, 'operational');
      assert.equal(result.message, null);
    });

    it('finds component by name when id is null', () => {
      const json = {
        components: [
          { id: 'xyz', name: 'Codex', status: 'operational' }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: null, componentName: 'Codex' });
      assert.equal(result.status, 'operational');
    });

    it('maps degraded_performance to degraded', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Test', status: 'degraded_performance' }
        ],
        status: { indicator: 'minor' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc' });
      assert.equal(result.status, 'degraded');
      assert.equal(result.message, 'degraded performance');
    });

    it('maps partial_outage correctly', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Test', status: 'partial_outage' }
        ],
        status: { indicator: 'major' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc' });
      assert.equal(result.status, 'partial_outage');
    });

    it('maps major_outage correctly', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Test', status: 'major_outage' }
        ],
        status: { indicator: 'critical' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc' });
      assert.equal(result.status, 'major_outage');
    });

    it('falls back to page-level indicator when component not found', () => {
      const json = {
        components: [],
        status: { indicator: 'minor', description: 'Minor System Degradation' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'missing', componentName: 'Missing' });
      assert.equal(result.status, 'degraded');
      assert.equal(result.message, 'Minor System Degradation');
    });

    it('falls back to page-level critical indicator', () => {
      const json = {
        components: [],
        status: { indicator: 'critical', description: 'Major System Outage' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'missing' });
      assert.equal(result.status, 'major_outage');
    });

    it('returns unknown for empty/malformed JSON', () => {
      const result = modelStatus._parseAtlassian({}, { componentId: 'x' });
      assert.equal(result.status, 'unknown');
    });

    it('escalates status when unresolved incident is worse than component status', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'operational' }
        ],
        incidents: [
          {
            status: 'investigating',
            impact: 'major',
            name: 'Elevated errors on Claude Code',
            incident_updates: [{
              affected_components: [
                { code: 'abc', name: 'Claude Code', old_status: 'operational', new_status: 'partial_outage' }
              ]
            }]
          }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'partial_outage');
      assert.equal(result.message, 'Elevated errors on Claude Code');
    });

    it('keeps component status when it is worse than incident impact', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'major_outage' }
        ],
        incidents: [
          {
            status: 'investigating',
            impact: 'minor',
            name: 'Minor issue',
            incident_updates: [{
              affected_components: [
                { code: 'abc', name: 'Claude Code', old_status: 'operational', new_status: 'degraded_performance' }
              ]
            }]
          }
        ],
        status: { indicator: 'critical' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'major_outage');
    });

    it('ignores resolved incidents', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'operational' }
        ],
        incidents: [
          {
            status: 'resolved',
            impact: 'critical',
            name: 'Past outage',
            incident_updates: [{
              affected_components: [
                { code: 'abc', name: 'Claude Code', old_status: 'partial_outage', new_status: 'operational' }
              ]
            }]
          }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'operational');
    });

    it('ignores incidents affecting other components', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'operational' }
        ],
        incidents: [
          {
            status: 'investigating',
            impact: 'critical',
            name: 'API is down',
            incident_updates: [{
              affected_components: [
                { code: 'xyz', name: 'Claude API', old_status: 'operational', new_status: 'major_outage' }
              ]
            }]
          }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'operational');
    });

    it('treats incidents with no component info as affecting all components', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'operational' }
        ],
        incidents: [
          {
            status: 'investigating',
            impact: 'minor',
            name: 'Something is wrong',
            incident_updates: [{ affected_components: [] }]
          }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'degraded');
      assert.equal(result.message, 'Something is wrong');
    });

    it('matches component by name in incident affected_components', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'operational' }
        ],
        incidents: [
          {
            status: 'identified',
            impact: 'major',
            name: 'Auth errors',
            incident_updates: [{
              affected_components: [
                { code: 'different-id', name: 'Claude Code', old_status: 'operational', new_status: 'partial_outage' }
              ]
            }]
          }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'partial_outage');
    });

    it('ignores postmortem incidents', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'operational' }
        ],
        incidents: [
          {
            status: 'postmortem',
            impact: 'critical',
            name: 'Post-incident review',
            incident_updates: [{
              affected_components: [
                { code: 'abc', name: 'Claude Code', old_status: 'major_outage', new_status: 'operational' }
              ]
            }]
          }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'operational');
    });

    it('matches via top-level incident.components when no incident_updates', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'operational' }
        ],
        incidents: [
          {
            status: 'investigating',
            impact: 'major',
            name: 'Service disruption',
            incident_updates: [],
            components: [
              { id: 'abc', name: 'Claude Code' }
            ]
          }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'partial_outage');
      assert.equal(result.message, 'Service disruption');
    });

    it('does not escalate for impact none (informational incidents)', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'operational' }
        ],
        incidents: [
          {
            status: 'investigating',
            impact: 'none',
            name: 'Informational notice',
            incident_updates: [{
              affected_components: [
                { code: 'abc', name: 'Claude Code', old_status: 'operational', new_status: 'operational' }
              ]
            }]
          }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'operational');
    });

    it('uses worst incident when multiple unresolved incidents exist', () => {
      const json = {
        components: [
          { id: 'abc', name: 'Claude Code', status: 'operational' }
        ],
        incidents: [
          {
            status: 'monitoring',
            impact: 'minor',
            name: 'Minor degradation',
            incident_updates: [{
              affected_components: [
                { code: 'abc', name: 'Claude Code', old_status: 'operational', new_status: 'degraded_performance' }
              ]
            }]
          },
          {
            status: 'investigating',
            impact: 'critical',
            name: 'Major outage',
            incident_updates: [{
              affected_components: [
                { code: 'abc', name: 'Claude Code', old_status: 'degraded_performance', new_status: 'major_outage' }
              ]
            }]
          }
        ],
        status: { indicator: 'none' }
      };
      const result = modelStatus._parseAtlassian(json, { componentId: 'abc', componentName: 'Claude Code' });
      assert.equal(result.status, 'major_outage');
      assert.equal(result.message, 'Major outage');
    });
  });

  describe('_parseGoogleIncidents', () => {
    it('returns operational when no active incidents', () => {
      const result = modelStatus._parseGoogleIncidents([], { productName: 'Gemini' });
      assert.equal(result.status, 'operational');
      assert.equal(result.message, null);
    });

    it('detects active incidents by product name', () => {
      const json = [
        {
          severity: 'medium',
          external_desc: 'Gemini API latency',
          affected_products: [{ title: 'Vertex Gemini API' }],
          most_recent_update: { status: 'ONGOING' }
        }
      ];
      const result = modelStatus._parseGoogleIncidents(json, { productName: 'Gemini' });
      assert.equal(result.status, 'partial_outage');
      assert.equal(result.message, 'Gemini API latency');
    });

    it('ignores resolved incidents', () => {
      const json = [
        {
          severity: 'high',
          external_desc: 'Resolved issue',
          affected_products: [{ title: 'Gemini CLI' }],
          most_recent_update: { status: 'RESOLVED' }
        }
      ];
      const result = modelStatus._parseGoogleIncidents(json, { productName: 'Gemini' });
      assert.equal(result.status, 'operational');
    });

    it('ignores incidents with end date', () => {
      const json = [
        {
          severity: 'high',
          external_desc: 'Past issue',
          affected_products: [{ title: 'Gemini' }],
          end: '2026-01-01T00:00:00Z',
          most_recent_update: { status: 'ONGOING' }
        }
      ];
      const result = modelStatus._parseGoogleIncidents(json, { productName: 'Gemini' });
      assert.equal(result.status, 'operational');
    });

    it('maps severity to status correctly', () => {
      const mkIncident = (severity) => [{
        severity,
        affected_products: [{ title: 'Gemini' }],
        most_recent_update: { status: 'ONGOING' }
      }];

      assert.equal(
        modelStatus._parseGoogleIncidents(mkIncident('low'), { productName: 'Gemini' }).status,
        'degraded'
      );
      assert.equal(
        modelStatus._parseGoogleIncidents(mkIncident('medium'), { productName: 'Gemini' }).status,
        'partial_outage'
      );
      assert.equal(
        modelStatus._parseGoogleIncidents(mkIncident('high'), { productName: 'Gemini' }).status,
        'major_outage'
      );
    });

    it('returns operational for unrelated product incidents', () => {
      const json = [
        {
          severity: 'high',
          affected_products: [{ title: 'Cloud Storage' }],
          most_recent_update: { status: 'ONGOING' }
        }
      ];
      const result = modelStatus._parseGoogleIncidents(json, { productName: 'Gemini' });
      assert.equal(result.status, 'operational');
    });

    it('returns unknown for non-array input', () => {
      const result = modelStatus._parseGoogleIncidents({}, { productName: 'Gemini' });
      assert.equal(result.status, 'unknown');
    });

    it('uses worst severity when multiple active incidents', () => {
      const json = [
        {
          severity: 'low',
          affected_products: [{ title: 'Gemini API' }],
          most_recent_update: { status: 'ONGOING' }
        },
        {
          severity: 'high',
          external_desc: 'Major Gemini outage',
          affected_products: [{ title: 'Gemini CLI' }],
          most_recent_update: { status: 'ONGOING' }
        }
      ];
      const result = modelStatus._parseGoogleIncidents(json, { productName: 'Gemini' });
      assert.equal(result.status, 'major_outage');
    });
  });

  describe('_parseRssIncidents (#3384)', () => {
    // A trimmed, otherwise-verbatim excerpt of the real status.x.ai/feed.xml
    // (fetched 2026-11-29): 2 of its 224 items, both resolved.
    const ALL_RESOLVED_FEED = `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>SpaceXAI System Status</title>
    <link>https://status.x.ai</link>
    <description>Incident history for xAI services.</description>
    <item>
      <title>[Grok Build and Cursor: Automations] Elevated errors affecting chat and agent requests</title>
      <link>https://status.x.ai/automations/ps_502521fc26eb22b9</link>
      <guid isPermaLink="false">ps_502521fc26eb22b9</guid>
      <description><![CDATA[<h3>Status: RESOLVED</h3><p>Severity: outage</p><p>Resolved: Fri, 27 Nov 2026 16:30:54 GMT</p>]]></description>
      <pubDate>Fri, 27 Nov 2026 15:57:55 GMT</pubDate>
      <category>outage</category>
      <category>resolved</category>
    </item>
    <item>
      <title>[Grok Build and Cursor: Cloud Agents] Elevated errors affecting chat and agent requests</title>
      <link>https://status.x.ai/cloud-agents/ps_502521fc26eb22b9</link>
      <guid isPermaLink="false">ps_502521fc26eb22b9</guid>
      <description><![CDATA[<h3>Status: RESOLVED</h3><p>Severity: outage</p><p>Resolved: Fri, 27 Nov 2026 16:30:54 GMT</p>]]></description>
      <pubDate>Fri, 27 Nov 2026 15:57:55 GMT</pubDate>
      <category>disruption</category>
      <category>resolved</category>
    </item>
  </channel>
</rss>`;

    it('an all-resolved real status.x.ai/feed.xml excerpt reports operational', () => {
      const result = modelStatus._parseRssIncidents(ALL_RESOLVED_FEED, { productName: 'Grok' });
      assert.equal(result.status, 'operational');
      assert.equal(result.message, null);
    });

    it('an active Grok Build outage item reports partial_outage with its title', () => {
      const xml = `<rss><channel>
        <item>
          <title>[Grok Build] Elevated errors affecting chat and agent requests</title>
          <description><![CDATA[<h3>Status: INVESTIGATING</h3><p>Severity: outage</p>]]></description>
          <category>outage</category>
        </item>
      </channel></rss>`;
      const result = modelStatus._parseRssIncidents(xml, { productName: 'Grok' });
      assert.equal(result.status, 'partial_outage');
      assert.equal(result.message, 'Elevated errors affecting chat and agent requests');
    });

    it('a title with no leading bracketed label passes through unchanged', () => {
      const xml = `<rss><channel>
        <item>
          <title>Elevated errors affecting chat and agent requests</title>
          <description><![CDATA[<h3>Status: INVESTIGATING</h3><p>Severity: outage</p>]]></description>
          <category>outage</category>
        </item>
      </channel></rss>`;
      const result = modelStatus._parseRssIncidents(xml, {});
      assert.equal(result.message, 'Elevated errors affecting chat and agent requests');
    });

    it('escalates to major_outage when the active item is also critical', () => {
      const xml = `<rss><channel>
        <item>
          <title>[Grok Build] Full service disruption</title>
          <description><![CDATA[<h3>Status: INVESTIGATING</h3><p>Severity: outage</p><p>This is a critical incident.</p>]]></description>
          <category>outage</category>
        </item>
      </channel></rss>`;
      const result = modelStatus._parseRssIncidents(xml, { productName: 'Grok' });
      assert.equal(result.status, 'major_outage');
    });

    it('a non-outage active item (investigating, no outage category) reports degraded', () => {
      const xml = `<rss><channel>
        <item>
          <title>[Grok Build] Elevated latency on some requests</title>
          <description><![CDATA[<h3>Status: INVESTIGATING</h3><p>We are investigating elevated latency.</p>]]></description>
        </item>
      </channel></rss>`;
      const result = modelStatus._parseRssIncidents(xml, { productName: 'Grok' });
      assert.equal(result.status, 'degraded');
    });

    it('ignores an active item for a different product when productName is "Grok"', () => {
      const xml = `<rss><channel>
        <item>
          <title>[Codex] Elevated errors affecting chat and agent requests</title>
          <description><![CDATA[<h3>Status: INVESTIGATING</h3><p>Severity: outage</p>]]></description>
          <category>outage</category>
        </item>
      </channel></rss>`;
      const result = modelStatus._parseRssIncidents(xml, { productName: 'Grok' });
      assert.equal(result.status, 'operational');
      assert.equal(result.message, null);
    });

    it('matches productName as a substring of a longer title, case-insensitively', () => {
      const xml = `<rss><channel>
        <item>
          <title>[GROK BUILD AND CURSOR: DESKTOP] Elevated errors</title>
          <description><![CDATA[<h3>Status: INVESTIGATING</h3><p>Severity: outage</p>]]></description>
          <category>outage</category>
        </item>
      </channel></rss>`;
      const result = modelStatus._parseRssIncidents(xml, { productName: 'Grok' });
      assert.equal(result.status, 'partial_outage');
    });

    it('returns unknown for malformed XML (no rss/channel markers)', () => {
      const result = modelStatus._parseRssIncidents('<html><body>not a feed</body></html>', { productName: 'Grok' });
      assert.equal(result.status, 'unknown');
    });

    it('returns unknown for non-string input', () => {
      const result = modelStatus._parseRssIncidents(null, { productName: 'Grok' });
      assert.equal(result.status, 'unknown');
    });

    it('returns operational for an empty feed with no items at all', () => {
      const result = modelStatus._parseRssIncidents('<rss><channel></channel></rss>', { productName: 'Grok' });
      assert.equal(result.status, 'operational');
    });

    it('with no productName configured, every unresolved item counts', () => {
      const xml = `<rss><channel>
        <item>
          <title>[Codex] Elevated errors</title>
          <description><![CDATA[<h3>Status: INVESTIGATING</h3><p>Severity: outage</p>]]></description>
          <category>outage</category>
        </item>
      </channel></rss>`;
      const result = modelStatus._parseRssIncidents(xml, {});
      assert.equal(result.status, 'partial_outage');
    });
  });

  describe('grok.json statusPage configuration (#3384)', () => {
    it('declares the rss-incidents adapter against status.x.ai/feed.xml for Grok', () => {
      const profile = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'grok.json'), 'utf8'));
      assert.deepEqual(profile.statusPage, {
        adapter: 'rss-incidents',
        url: 'https://status.x.ai/feed.xml',
        productName: 'Grok'
      });
    });
  });

  describe('getStatus / getEngineStatus', () => {
    it('returns empty object initially', () => {
      assert.deepEqual(modelStatus.getStatus(), {});
    });

    it('getEngineStatus returns null for unknown engine', () => {
      assert.equal(modelStatus.getEngineStatus('nonexistent'), null);
    });
  });

  describe('startMonitor / stopMonitor', () => {
    it('starts and stops without error', () => {
      modelStatus.startMonitor([], 999999);
      modelStatus.stopMonitor();
    });

    it('handles double-start without leaking timers', () => {
      modelStatus.startMonitor([], 999999);
      modelStatus.startMonitor([], 888888);
      modelStatus.stopMonitor();
    });

    it('is idempotent on stop', () => {
      modelStatus.stopMonitor();
      modelStatus.stopMonitor();
    });
  });

  describe('_reset', () => {
    it('clears cache and stops timer', () => {
      modelStatus.startMonitor([], 999999);
      modelStatus._reset();
      assert.deepEqual(modelStatus.getStatus(), {});
    });
  });
});
