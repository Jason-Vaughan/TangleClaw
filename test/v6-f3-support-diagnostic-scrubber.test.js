'use strict';

/*
 * v6 (#2999, V6-29 / F3, Car V61-W1-D): the support diagnostic bundle
 * scrubber, redaction verifier, issue preview and consent-gated submission
 * (`lib/v6/f3-support-diagnostic-scrubber.js`). Small tier: pure logic; the
 * submission adapter is an injected fake.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');

const {
  BUNDLE_SCHEMA, MAX_LOG_LINES, MAX_LOG_LINE, MAX_CODES, CONSENT_SCOPE, GENERIC_SUBMIT_ERROR, DETECTORS, FORMS,
  scrub, scrubKnown, fieldKnown, findSecrets, buildBundle, previewIssue, submitIssue
} = require('../lib/v6/f3-support-diagnostic-scrubber');

const NOW = 1_800_000_000_000;

/** Secrets, each paired with the detector expected to catch it. */
const SECRETS = [
  ['private-key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----'],
  ['url-credentials', 'https://alice:hunter2@git.example.com/x'],
  ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
  ['github-token', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['github-token', 'github_pat_11ABCDEFG0abcdefghijklmn'],
  ['api-key', 'sk-ant-api03-abcdefghijklmnop'],
  ['api-key', 'AKIAIOSFODNN7EXAMPLE'],
  ['api-key', 'xoxb-1234567890-abcdefghij'],
  ['bearer', 'Authorization header Bearer abc.def.ghi'],
  ['key-value', 'password=hunter2'],
  ['key-value-quoted', '{"token": "s3cr3t-value"}'],
  ['key-value-quoted', "client_secret: 'abc123'"],
  ['query-secret', 'GET /cb?code=1&access_token=abc123&x=1'],
  ['email', 'contact ntehosting@gmail.com today'],
  ['tailnet-host', 'https://cursatory.tail123678.ts.net:8443/plans'],
  ['ipv4', 'peer 192.168.1.20 refused'],
  ['home-path', 'at /Users/jason/Documents/x.js'],
  ['home-path', 'at C:\\Users\\jason\\x.js'],
  ['phone', 'call (415) 555-0123']
];

describe('constants', () => {
  it('pins the bundle bounds, schema and consent scope', () => {
    assert.equal(BUNDLE_SCHEMA, 1);
    assert.equal(MAX_LOG_LINES, 40);
    assert.equal(MAX_LOG_LINE, 300);
    assert.equal(MAX_CODES, 30);
    assert.equal(CONSENT_SCOPE, 'github-issue');
  });

  it('every detector has a unique name and a global pattern', () => {
    const all = [...DETECTORS, ...FORMS];
    const names = all.map((d) => d.name);
    assert.equal(new Set(names).size, names.length);
    assert.ok(all.every((d) => d.pattern.global));
  });
});

describe('scrub and findSecrets', () => {
  for (const [detector, text] of SECRETS) {
    it(`${detector} is found, then scrubbed away: ${text.slice(0, 32)}`, () => {
      assert.ok(findSecrets(text).includes(detector), `findSecrets(${text}) = ${findSecrets(text)}`);
      const out = scrub(text);
      assert.deepEqual(findSecrets(out), [], `left in: ${out}`);
    });
  }

  it('removes the secret material itself, not just a label', () => {
    const out = scrub('{"token": "s3cr3t-value", "password":"hunter2"} ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    for (const leaked of ['s3cr3t-value', 'hunter2', 'ghp_abc']) assert.ok(!out.includes(leaked), `${leaked} in ${out}`);
  });

  it('is idempotent', () => {
    for (const [, text] of SECRETS) assert.equal(scrub(scrub(text)), scrub(text), text);
  });

  it('leaves ordinary diagnostics alone', () => {
    const plain = 'version 6.1.0 on darwin arm64; 3 sessions; 2026-11-11T20:59:01.387Z; epoch 1800000000000; PORT_CONFLICT';
    assert.equal(scrub(plain), plain);
    assert.deepEqual(findSecrets(plain), []);
  });
});

describe('buildBundle', () => {
  const INPUT = {
    version: '6.1.0', platform: 'darwin', mode: 'loopback',
    healthCodes: ['DB_OK', 'bad code', 42, 'PORTHUB_OK'],
    errorCodes: ['PORT_CONFLICT'],
    logLines: ['started on /Users/jason/tc', 'token=abc123 refused', 'peer 10.0.0.2'],
    prompt: 'my private plans', env: { GH_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }, config: { secret: 'x' }
  };

  it('keeps only allowlisted fields and drops malformed codes', () => {
    const bundle = buildBundle(INPUT, { now: NOW });
    assert.deepEqual(Object.keys(bundle).sort(), ['createdAt', 'errorCodes', 'healthCodes', 'mode', 'platform', 'schema', 'version']);
    assert.deepEqual(bundle.healthCodes, ['DB_OK', 'PORTHUB_OK']);
    assert.equal(bundle.createdAt, new Date(NOW).toISOString());
    assert.ok(!JSON.stringify(bundle).includes('private plans'));
    assert.ok(!JSON.stringify(bundle).includes('ghp_'));
  });

  it('includes scrubbed log lines only when asked', () => {
    const bundle = buildBundle(INPUT, { includeLogs: true, now: NOW });
    // An unquoted credential value is redacted to end of line (fail closed).
    assert.deepEqual(bundle.logLines, ['started on /[HOME]/tc', 'token=[REDACTED]', 'peer [IP]']);
  });

  it('bounds lines, line length, code count and free-text fields', () => {
    const bundle = buildBundle({
      version: 'v'.repeat(1000), mode: 'm'.repeat(1000),
      healthCodes: Array.from({ length: 100 }, (_, i) => `C${i}`),
      logLines: Array.from({ length: 100 }, () => 'x'.repeat(5000))
    }, { includeLogs: true, now: NOW });
    assert.equal(bundle.version.length, 80);
    assert.equal(bundle.mode.length, 40);
    assert.equal(bundle.healthCodes.length, MAX_CODES);
    assert.equal(bundle.logLines.length, MAX_LOG_LINES);
    assert.ok(bundle.logLines.every((l) => l.length === MAX_LOG_LINE));
  });

  it('a secret straddling the length cut is still scrubbed, not left as a short prefix', () => {
    const line = `${'x'.repeat(MAX_LOG_LINE - 6)} ghp_abcdefghijklmnopqrstuvwxyz0123456789`;
    const [kept] = buildBundle({ logLines: [line] }, { includeLogs: true, now: NOW }).logLines;
    assert.ok(!kept.includes('ghp_'), kept.slice(-20));
  });

  it('defaults missing fields to "unknown" and refuses a non-object', () => {
    const bundle = buildBundle({}, { now: NOW });
    assert.equal(bundle.version, 'unknown');
    assert.deepEqual(bundle.errorCodes, []);
    assert.throws(() => buildBundle(null), TypeError);
  });

  it('every built bundle passes the redaction verifier', () => {
    const lines = SECRETS.map(([, text]) => text);
    const bundle = buildBundle({ version: SECRETS[3][1], logLines: lines }, { includeLogs: true, now: NOW });
    assert.deepEqual(findSecrets(JSON.stringify(bundle)), []);
  });
});

describe('previewIssue', () => {
  const bundle = buildBundle({ version: '6.1.0', errorCodes: ['PORT_CONFLICT'] }, { now: NOW });

  it('renders a fenced JSON body, a coded title and a digest over all three', () => {
    const p = previewIssue(bundle, 'Jason-Vaughan/TangleClaw');
    assert.equal(p.title, '[Support] PORT_CONFLICT');
    assert.match(p.body, /^```json\n\{/);
    const expected = crypto.createHash('sha256').update(`${p.repo}\n${p.title}\n${p.body}`).digest('hex');
    assert.equal(p.digest, expected);
    assert.equal(previewIssue({ ...bundle, errorCodes: [] }, 'a/b').title, '[Support] DIAGNOSTIC_REPORT');
  });

  it('a log line with backticks cannot close the code fence', () => {
    const tricky = buildBundle({ logLines: ['```\n# Injected heading\n```'] }, { includeLogs: true, now: NOW });
    const p = previewIssue(tricky, 'a/b');
    const fence = p.body.match(/^`+/)[0];
    assert.ok(fence.length > 3, 'the fence grows past the longest inner backtick run');
    assert.equal(p.body.split('\n').filter((line) => line.startsWith(fence)).length, 2, 'only the opening and closing fence lines');
  });

  it('refuses a malformed repo or bundle', () => {
    for (const repo of ['', 'noslash', 'a/b/c', 'a b/c', null]) assert.throws(() => previewIssue(bundle, repo), TypeError, String(repo));
    assert.throws(() => previewIssue(null, 'a/b'), TypeError);
  });
});

describe('submitIssue', () => {
  const bundle = buildBundle({ version: '6.1.0', errorCodes: ['PORT_CONFLICT'] }, { now: NOW });
  const preview = previewIssue(bundle, 'org/repo');
  const consent = { approved: true, scope: 'github-issue', repo: 'org/repo', bundleDigest: preview.digest, expiresAt: NOW + 1000, consentId: 'c1' };

  /** A fake adapter recording every call. */
  function adapter(result = { issueUrl: 'https://github.com/org/repo/issues/1' }) {
    const calls = [];
    const fn = async (issue) => { calls.push(issue); if (result instanceof Error) throw result; return result; };
    return { fn, calls };
  }

  it('files exactly the previewed issue with the consent id as the idempotency key', async () => {
    const a = adapter();
    const r = await submitIssue({ preview, consent, adapter: a.fn, allowedRepos: ['org/repo'], usedConsentIds: new Set(), now: NOW });
    assert.deepEqual(r, { ok: true, issueUrl: 'https://github.com/org/repo/issues/1' });
    assert.deepEqual(a.calls, [{ repo: 'org/repo', title: preview.title, body: preview.body, idempotencyKey: 'c1' }]);
  });

  it('refuses every consent defect without calling the adapter', async () => {
    const bad = [
      null,
      { ...consent, approved: 'yes' },
      { ...consent, scope: 'github-pr' },
      { ...consent, repo: 'org/other' },
      { ...consent, bundleDigest: 'f'.repeat(64) },
      { ...consent, expiresAt: NOW },
      { ...consent, consentId: '' }
    ];
    for (const c of bad) {
      const a = adapter();
      const r = await submitIssue({ preview, consent: c, adapter: a.fn, allowedRepos: ['org/repo'], usedConsentIds: new Set(), now: NOW });
      assert.equal(r.code, 'CONSENT_REQUIRED', JSON.stringify(c));
      assert.equal(a.calls.length, 0);
    }
  });

  it('refuses a repository outside the allowlist', async () => {
    const a = adapter();
    const r = await submitIssue({ preview, consent, adapter: a.fn, allowedRepos: ['org/elsewhere'], usedConsentIds: new Set(), now: NOW });
    assert.equal(r.code, 'REPO_NOT_ALLOWED');
    assert.equal(a.calls.length, 0);
  });

  it('refuses a preview edited after consent, including one re-hashed around an unscrubbed secret', async () => {
    const edited = { ...preview, body: preview.body.replace('6.1.0', '6.1.1') };
    const a = adapter();
    assert.equal((await submitIssue({ preview: edited, consent, adapter: a.fn, allowedRepos: ['org/repo'], usedConsentIds: new Set(), now: NOW })).code, 'PREVIEW_CHANGED');
    const body = `${preview.body}\npassword=hunter2`;
    const digest = crypto.createHash('sha256').update(`org/repo\n${preview.title}\n${body}`).digest('hex');
    const sneaky = { ...preview, body, digest };
    const r = await submitIssue({ preview: sneaky, consent: { ...consent, bundleDigest: digest }, adapter: a.fn, allowedRepos: ['org/repo'], usedConsentIds: new Set(), now: NOW });
    assert.equal(r.code, 'PREVIEW_CHANGED');
    assert.equal(a.calls.length, 0);
  });

  it('a consent id files at most once', async () => {
    const used = new Set();
    const a = adapter();
    assert.equal((await submitIssue({ preview, consent, adapter: a.fn, allowedRepos: ['org/repo'], usedConsentIds: used, now: NOW })).ok, true);
    assert.equal((await submitIssue({ preview, consent, adapter: a.fn, allowedRepos: ['org/repo'], usedConsentIds: used, now: NOW })).code, 'CONSENT_ALREADY_USED');
    assert.equal(a.calls.length, 1);
  });

  it('an adapter that throws or returns no URL is a failed submission, with its error scrubbed', async () => {
    const thrown = await submitIssue({ preview, consent, adapter: adapter(new Error('401 for token=abc123')).fn, allowedRepos: ['org/repo'], usedConsentIds: new Set(), now: NOW });
    assert.equal(thrown.code, 'SUBMIT_FAILED');
    assert.ok(!thrown.error.includes('abc123'), thrown.error);
    const empty = await submitIssue({ preview, consent, adapter: adapter({}).fn, allowedRepos: ['org/repo'], usedConsentIds: new Set(), now: NOW });
    assert.equal(empty.code, 'SUBMIT_FAILED');
  });

  it('needs an adapter function, an allowlist array and a used-consent ledger', async () => {
    await assert.rejects(() => submitIssue({ preview, consent, allowedRepos: [], usedConsentIds: new Set() }), TypeError);
    await assert.rejects(() => submitIssue({ preview, consent, adapter: async () => ({}), usedConsentIds: new Set() }), TypeError);
  });

  it('omitting the used-consent ledger refuses rather than allowing a replay (PRR R1 HOLD)', async () => {
    const a = adapter();
    await assert.rejects(() => submitIssue({ preview, consent, adapter: a.fn, allowedRepos: ['org/repo'], now: NOW }), /usedConsentIds required/);
    await assert.rejects(() => submitIssue({ preview, consent, adapter: a.fn, allowedRepos: ['org/repo'], usedConsentIds: {}, now: NOW }), /usedConsentIds required/);
    assert.equal(a.calls.length, 0);
  });
});

describe('PRR R1 HOLD regressions (PR #3028): multi-word credential values', () => {
  const CASES = [
    ['password=correct horse battery staple', 'password=[REDACTED]'],
    ['token: correct horse battery staple', 'token: [REDACTED]'],
    ['client_secret = correct horse battery staple', 'client_secret = [REDACTED]'],
    ['{"password":"correct horse battery staple"}', '{"password":"[REDACTED]"}'],
    ["token: 'correct horse battery staple' then", "token: '[REDACTED]' then"],
    ['client_secret="a \\"quoted\\" pass" then', 'client_secret="[REDACTED]" then'],
    ['TOKEN :  spaced  out  ', 'TOKEN :  [REDACTED]']
  ];

  for (const [input, expected] of CASES) {
    it(`no tail survives: ${input}`, () => {
      assert.equal(scrub(input), expected);
      for (const word of ['horse', 'battery', 'staple', 'quoted', 'spaced']) assert.ok(!scrub(input).includes(word), word);
      assert.equal(scrub(scrub(input)), scrub(input), 'idempotent');
    });
  }

  it('buildBundle output carries no tail and passes the verifier', () => {
    const bundle = buildBundle({ logLines: CASES.map(([input]) => input) }, { includeLogs: true, now: NOW });
    assert.deepEqual(bundle.logLines, CASES.map(([, expected]) => expected));
    const json = JSON.stringify(bundle);
    for (const word of ['horse', 'battery', 'staple']) assert.ok(!json.includes(word), word);
    assert.deepEqual(findSecrets(json), []);
  });

  it('the verifier reports a raw multi-word credential, quoted or not, rather than masking its tail', () => {
    for (const [input] of CASES) assert.ok(findSecrets(input).some((d) => d.startsWith('key-value')), input);
    assert.ok(findSecrets('password=[REDACTED] horse battery staple').includes('key-value'), 'a tail after a placeholder is still flagged');
  });

  it('the issue preview of such a bundle stays scrubbed, so submission does not see it as changed', () => {
    const bundle = buildBundle({ logLines: CASES.map(([input]) => input), errorCodes: ['AUTH_FAILED'] }, { includeLogs: true, now: NOW });
    const p = previewIssue(bundle, 'org/repo');
    assert.equal(scrub(p.body), p.body);
    assert.ok(!p.body.includes('horse'));
  });
});

describe('PRR R2 HOLD regressions (PR #3028): an opening quote that never closes', () => {
  const CASES = [
    ["password='unterminated secret tail", "password='[REDACTED]"],
    ['token="unterminated secret tail', 'token="[REDACTED]'],
    ['client_secret: "unterminated secret tail', 'client_secret: "[REDACTED]'],
    ['x \\"password\\": \\"unterminated secret tail', 'x \\"password\\": \\"[REDACTED]'],
    ['client_secret="a \\"quoted\\" unterminated tail', 'client_secret="[REDACTED]']
  ];

  for (const [input, expected] of CASES) {
    it(`redacts from the quote to end of line: ${input}`, () => {
      assert.equal(scrub(input), expected);
      // ('secret' is not checked: it is part of the key name client_secret.)
      for (const word of ['unterminated', 'tail', 'quoted']) assert.ok(!scrub(input).includes(word), word);
      assert.equal(scrub(scrub(input)), scrub(input), 'idempotent');
      assert.ok(findSecrets(input).includes('key-value-unterminated'), 'the verifier flags the raw form');
    });
  }

  it('buildBundle carries no tail, passes the verifier, and previews stably', () => {
    const bundle = buildBundle({ logLines: CASES.map(([input]) => input), errorCodes: ['AUTH_FAILED'] }, { includeLogs: true, now: NOW });
    assert.deepEqual(bundle.logLines, CASES.map(([, expected]) => expected));
    const json = JSON.stringify(bundle);
    for (const word of ['unterminated', 'tail']) assert.ok(!json.includes(word), word);
    assert.deepEqual(findSecrets(json), []);
    const p = previewIssue(bundle, 'org/repo');
    assert.equal(scrub(p.body), p.body);
  });

  it('a truncation that cuts a quoted secret mid-value is still redacted', () => {
    const line = `${'x'.repeat(MAX_LOG_LINE - 20)} password='correct horse battery staple'`;
    const [kept] = buildBundle({ logLines: [line] }, { includeLogs: true, now: NOW }).logLines;
    assert.ok(!/horse|battery|staple|correct/.test(kept), kept.slice(-30));
  });

  it('a properly closed quoted value keeps the text after its closing quote', () => {
    assert.equal(scrub("token: 'ok' then"), "token: '[REDACTED]' then");
  });
});

describe('PRR R3 HOLD regressions (PR #3028): length cap and doubly escaped quotes', () => {
  it('a kept log line never exceeds MAX_LOG_LINE, whatever lands at the cut, and is always verifier-clean', () => {
    const tails = [' password=x', ' token="abc def', " client_secret='abc", ' password=[REDACTED] tail', ' token: ghp_abcdefghijklmnopqrstuvwxyz0123456789', ' mail me@example.com'];
    for (let pad = MAX_LOG_LINE - 40; pad <= MAX_LOG_LINE + 5; pad++) {
      for (const tail of tails) {
        const [kept] = buildBundle({ logLines: ['x'.repeat(pad) + tail] }, { includeLogs: true, now: NOW }).logLines;
        assert.ok(kept.length <= MAX_LOG_LINE, `pad ${pad} ${tail}: ${kept.length}`);
        assert.deepEqual(findSecrets(kept), [], `pad ${pad} ${tail}`);
        assert.deepEqual(findSecrets(JSON.stringify(kept)), [], `pad ${pad} ${tail} (JSON)`);
        assert.equal(scrub(kept), kept);
      }
    }
  });

  it('PRR-B\'s exact case: 289 characters then password=x stays within the cap', () => {
    const [kept] = buildBundle({ logLines: [`${'x'.repeat(289)} password=x`] }, { includeLogs: true, now: NOW }).logLines;
    assert.ok(kept.length <= MAX_LOG_LINE, String(kept.length));
    assert.deepEqual(findSecrets(kept), []);
  });

  it('a doubly escaped inner quote cannot close a JSON-embedded credential early', () => {
    const text = JSON.stringify({ error: 'client_secret="a \\"quoted\\" pass" then' });
    const out = scrub(text);
    for (const word of ['quoted', 'pass', 'then']) assert.ok(!out.includes(word), `${word} in ${out}`);
    assert.deepEqual(findSecrets(out), []);
    assert.equal(scrub(out), out);
    assert.ok(findSecrets(text).includes('key-value-quoted'), 'the raw form is flagged');
  });

  it('JSON escaping applied twice over a credential still redacts all of it', () => {
    const twice = JSON.stringify(JSON.stringify({ password: 'correct horse "battery" staple' }));
    const out = scrub(twice);
    for (const word of ['horse', 'battery', 'staple']) assert.ok(!out.includes(word), `${word} in ${out}`);
    assert.equal(scrub(out), out);
  });

  it('an adapter error is reported scrubbed and verifier-clean, or not at all', async () => {
    const bundle = buildBundle({ version: '6.1.0', errorCodes: ['PORT_CONFLICT'] }, { now: NOW });
    const preview = previewIssue(bundle, 'org/repo');
    const consent = { approved: true, scope: 'github-issue', repo: 'org/repo', bundleDigest: preview.digest, expiresAt: NOW + 1000, consentId: 'c9' };
    const messages = [
      JSON.stringify({ error: 'client_secret="a \\"quoted\\" pass" then' }),
      'HTTP 401: password=correct horse battery staple',
      "token='unterminated secret tail"
    ];
    for (const message of messages) {
      const r = await submitIssue({ preview, consent, allowedRepos: ['org/repo'], usedConsentIds: new Set(), now: NOW,
        adapter: async () => { throw new Error(message); } });
      assert.equal(r.code, 'SUBMIT_FAILED');
      assert.ok(r.error === GENERIC_SUBMIT_ERROR || findSecrets(r.error).length === 0, r.error);
      for (const word of ['quoted', 'horse', 'battery', 'unterminated']) assert.ok(!r.error.includes(word), `${word} in ${r.error}`);
    }
  });

  it('GENERIC_SUBMIT_ERROR names no detail', () => {
    assert.equal(GENERIC_SUBMIT_ERROR, 'Support issue submission failed');
    assert.deepEqual(findSecrets(GENERIC_SUBMIT_ERROR), []);
  });
});

/** An invented value of `length` letters and digits, put together here so that no file holds anything shaped like a real credential. */
const made = (length) => 'Ab3dEf6hIj'.repeat(Math.ceil(length / 10)).slice(0, length);

/**
 * Assert that `text` loses `value` for good: scrubbed, stable when scrubbed
 * again, reported by the verifier before and not after, alone and inside a
 * bundle and its issue preview.
 * @param {string} text
 * @param {string} value
 */
function assertRedacted(text, value) {
  assert.ok(text.includes(value), 'the case holds its value');
  assert.ok(findSecrets(text).length > 0, `the verifier reports ${text}`);
  const out = scrub(text);
  assert.ok(!out.includes(value), `left in: ${out}`);
  assert.equal(scrub(out), out, `stable: ${out}`);
  assert.deepEqual(findSecrets(out), [], out);
  const bundle = buildBundle({ logLines: [text] }, { includeLogs: true, now: NOW });
  const { body } = previewIssue(bundle, 'org/repo');
  assert.ok(!body.includes(value), body);
  assert.equal(scrub(body), body, 'the preview is stable');
}

describe('credential key names', () => {
  const JOINED = ['GITHUB_TOKEN', 'DB_PASSWORD', 'serviceToken', 'authToken', 'x-api-key', 'PGPASSWORD', 'authtoken', 'STRIPE_SECRET_KEY',
    'passphrase', 'SSH_PASSPHRASE', 'privateKey', 'AWS_SECRET_ACCESS_KEY', 'credentials', 'credential', 'Proxy-Authorization',
    'DB_PASSWORD_PROD', 'password_hash', 'passwordHash', 'secret_id', 'SECRET_KEY_BASE', 'passphrase-old',
    'DB_PASSWORD2', 'password1', 'token2', 'API_KEY_2', 'GITHUB_TOKEN_PROD', 'API_KEY_STAGING_2', 'dbPasswordProd', 'accessTokenDev', 'credentials-test',
    'GITHUB_TOKEN_CI', 'API_KEY_QA', 'token_v2', 'accessTokenV2', 'MYSQL_PWD_CI', 'token_prod_v2',
    'DB_PASS', 'MYSQL_PWD', 'passwords', 'secrets', 'signing_key', 'encryptionKey', '_auth'];
  const VALUE = 'two words';

  /** `text` as it reads after being written into `depth` levels of JSON strings. */
  const nested = (text, depth) => (depth ? nested(JSON.stringify(text), depth - 1) : text);

  for (const key of JOINED) {
    it(`${key} counts in every form a value is written in`, () => {
      for (const form of [`${key}=${VALUE}`, `${key}: ${VALUE}`, `${key}="${VALUE}"`, `${key}='${VALUE}' then`, `${key}="${VALUE}`,
        `{"${key}":"${VALUE}"}`, `{"a":{"${key}" : "${VALUE}"},"b":1}`]) assertRedacted(form, VALUE);
      for (const depth of [1, 2, 3, 4]) assertRedacted(nested(`{"${key}":"${VALUE}"}`, depth), VALUE);
    });
  }

  it('JSON nested in JSON stays readable JSON, and what stands beside the value stays', () => {
    const text = JSON.stringify({ outer: JSON.stringify({ first: 'kept', dbPassword: VALUE }), after: 'kept too' });
    const parsed = JSON.parse(scrub(text));
    assert.deepEqual(JSON.parse(`${parsed.outer}}`), { first: 'kept', dbPassword: '[REDACTED]' });
    assert.equal(parsed.after, 'kept too');
  });

  it('a value that starts with a known shape goes whole, whatever quote follows the shape', () => {
    const shape = `${'gh' + 'p'}_${made(20)}`;
    for (const text of [`{\\"secret\\":\\"${shape}'rest of it\\"}"`, `secret='${shape}"rest of it'`, `secret=${shape} rest of it`, `secret="${shape}'rest of it`, `secret="${shape}\\" rest of it`, `secret=\\\\\\"${shape} rest of it\\\\\\"`]) {
      assertRedacted(text, 'rest of it');
    }
  });

  it('a URL in front of a key does not hide the key or part of its value', () => {
    for (const url of ['https://host.example', 'https://host.example:8080', 'https://me:pw@host.example', 'https://me@host.example']) {
      for (const text of [`{"url":"${url}","password":"front@rear"}`, `url=${url},password=front@rear`]) {
        const out = scrub(text);
        assert.ok(!out.includes('front') && !out.includes('rear') && out.includes('host.example'), out);
        assertRedacted(text, 'rear');
      }
    }
  });

  it('an escaped value does not end at the quote that opens the next value', () => {
    assertRedacted('run password=\\"abc\\" token="two words" end', 'two words');
    assertRedacted("password=\\'abc\\' my_secret : \"two words\"", 'two words');
  });

  it('a value on the line after its key goes too, also when an earlier value takes the key', () => {
    for (const text of ['token:\n  two words', 'secret=abc api_key:\r\ntwo words', 'password="a token=\n"two words"', 'token:\n"two words"', 'token:\npassword:\n  secret:\n    two words']) {
      const out = scrub(text);
      assert.ok(!out.includes('two words'), out);
      assert.equal(scrub(out), out);
      assert.deepEqual(findSecrets(out), [], out);
    }
    assert.equal(scrub('the token:\n\n'), 'the token:\n\n');
  });

  it('an open quote in one log line does not pair with a quote in the next', () => {
    const lines = ["password='open", "it's fine", "password='open again"];
    const bundle = buildBundle({ logLines: lines }, { includeLogs: true, now: NOW });
    assert.deepEqual(bundle.logLines, ["password='[REDACTED]", "it's fine", "password='[REDACTED]"]);
    const { body } = previewIssue(bundle, 'org/repo');
    assert.equal(scrub(body), body);
  });

  it('ordinary words and figures stay', () => {
    for (const plain of ['tokens: 200', 'max_tokens=4096', '{"inputTokens":17,"tokens":200}', 'token_count: 12', 'tokenizer: fast', 'secretary: Ann',
      'secretariat = open', 'passwordless: true', 'monkey: 1', 'keyboard=us', 'the token was refused', 'PWD=/srv/app', 'cookies: 3',
      'OLDPWD=/srv', 'cd /srv; PWD=/srv/app', 'password reset', '# Secrets', '## Secrets\n\ntext', 'Two-pass: x', 'let _pass = 1', 'compass: north', 'basic_auth: on', 'token_limit: 5', 'token_production_count: 5',
      'tokens2: 4', 'tokens: | a | b |']) {
      assert.equal(scrub(plain), plain);
      assert.deepEqual(findSecrets(plain), [], plain);
    }
  });

  it('a query string loses its keys and signatures, not its other fields', () => {
    const value = made(20);
    for (const key of ['key', 'sig', 'X-Amz-Signature', 'X-Amz-Credential', 'api_key', 'refresh_token']) assertRedacted(`GET /f?page=2&${key}=${value}`, value);
    assert.equal(scrub(`GET /f?sig=${value}&page=2`), 'GET /f?sig=[REDACTED]&page=2');
    assert.equal(scrub('GET /f?hotkey=a&page=2'), 'GET /f?hotkey=a&page=2');
  });

  it('Cookie and Set-Cookie headers lose their whole value', () => {
    for (const header of ['Cookie', 'cookie', 'Set-Cookie']) assert.equal(scrub(`${header}: a=${made(12)}; theme=dark`), `${header}: [REDACTED]`);
    assertRedacted(JSON.stringify({ headers: { 'set-cookie': `sid=${made(16)}; Path=/` } }), made(16));
  });
});

describe('credentials that no `name: value` holds on one line', () => {
  const VALUE = made(12);
  /** Each `[text, what scrub makes of it]`; `V` stands for the value. */
  const cases = (list) => {
    for (const [text, expected] of list) {
      assert.equal(scrub(text.replaceAll('V', VALUE)), expected, text);
      assertRedacted(text.replaceAll('V', VALUE), VALUE);
      if (expected.includes('\n')) continue;
      const bundle = buildBundle({ logLines: [text.replaceAll('V', VALUE), 'next'] }, { includeLogs: true, now: NOW });
      assert.deepEqual(bundle.logLines, [expected, 'next'], 'the bundle keeps the whole line');
    }
  };

  it('a field named value beside one that holds a credential name', () => cases([
    ['{"name":"DB_PASSWORD","value":"V"}', '{"name":"DB_PASSWORD","value":"[REDACTED]"}'],
    ['[{"name":"A","value":"1"},{"name":"API_KEY_2","value":"a \\"V\\" b"},{"name":"B","value":"2"}]', '[{"name":"A","value":"1"},{"name":"API_KEY_2","value":"[REDACTED]"},{"name":"B","value":"2"}]'],
    ['{"value":"V","name":"DB_PASSWORD"}', '{"value":"[REDACTED]","name":"DB_PASSWORD"}'],
    ['{"key":"token","a":1,"b":null,"c":true,"value":"V"}', '{"key":"token","a":1,"b":null,"c":true,"value":"[REDACTED]"}'],
    ["[ { name: 'DB_PASSWORD', value: 'V' } ]", "[ { name: 'DB_PASSWORD', value: '[REDACTED]' } ]"],
    ['<add key="password" value="V"/>', '<add key="password" value="[REDACTED]"/>'],
    ['<add value="V" key="password"/>', '<add value="[REDACTED]" key="password"/>'],
    ["{ name: 'DB_PASSWORD', value: 'a V", "{ name: 'DB_PASSWORD', value: '[REDACTED]"],
    ['{"name":"DB_PASSWORD","value":"it\'s `V`","b":1}', '{"name":"DB_PASSWORD","value":"[REDACTED]","b":1}'],
    ['value=V name=DB_PASSWORD', 'value=[REDACTED] name=DB_PASSWORD'],
    ['"{\\n  \\"name\\": \\"DB_PASSWORD\\",\\n  \\"value\\": \\"V\\"\\n}"', '"{\\n  \\"name\\": \\"DB_PASSWORD\\",\\n  \\"value\\": \\"[REDACTED]\\"\\n}"'],
    ['name=DB_PASSWORD value=a V', 'name=DB_PASSWORD value=[REDACTED]'],
    ['{"log":"{\\"name\\":\\"DB_PASSWORD\\",\\"value\\":\\"V\\"}","b":1}', '{"log":"{\\"name\\":\\"DB_PASSWORD\\",\\"value\\":\\"[REDACTED]\\"}","b":1}'],
    ['{\n  "name": "DB_PASSWORD",\n  "value": "V"\n}', '{\n  "name": "DB_PASSWORD",\n  "value": "[REDACTED]"\n}'],
    ['- name: DB_PASSWORD\n  value: a V\n- name: B\n  value: 2', '- name: DB_PASSWORD\n  value: [REDACTED]\n- name: B\n  value: 2'],
    ['- name: "DB_PASSWORD"\n  value: "V"\n', '- name: "DB_PASSWORD"\n  value: "[REDACTED]"\n'],
    ['- name: DB_PASSWORD\n  value: |\n    a\n\n    V\n- name: B', '- name: DB_PASSWORD\n  value: [REDACTED]\n- name: B'],
    ['{"name":"DB_PASSWORD","value":"a V', '{"name":"DB_PASSWORD","value":"[REDACTED]']
  ]));

  it('the same field names in capitals, and as CloudFormation writes them', () => {
    for (const form of [(v) => `{"Name": "/db/password", "Type": "SecureString", "Value": "${v}", "Version": 3}`, (v) => `[{"ParameterKey":"DbPassword","ParameterValue":"${v}"}]`]) {
      assert.equal(scrub(form(VALUE)), form('[REDACTED]'));
      assertRedacted(form(VALUE), VALUE);
    }
  });

  it('a number as such a value goes too', () => {
    assert.equal(scrub('{"name":"password","value":4711,"b":1}'), '{"name":"password","value":[REDACTED],"b":1}');
  });

  it('a value left open does not take the next key with it', () => {
    const out = scrub(`{"name":"token","value":'a", "password": "it's ${VALUE}"}`);
    assert.ok(!out.includes(VALUE), out);
  });

  it('a value beside any other name stays', () => {
    for (const plain of ['{"name":"token_count","value":"5"}', '{"name":"HOST","value":"db"}', '{"name":"DB_PASSWORD","value":null}', '{"name":"DB_PASSWORD","valueFrom":"x"}',
      '{"name":"DB_PASSWORD"},{"value":"5"}', '{"name":"DB_PASSWORD","a":{"value":"5"}}', '{"name":"token","a":1,"b":2,"c":3,"d":4,"value":"5"}',
      '- name: DB_PASSWORD\n- value: 5', '- name: my-secret\n  spec:\n    value: 5', '<add key="host" value="db"/>', '{"username":"password","value":"5"}', '{"name":"token","name":"b","value":"5"}']) {
      assert.equal(scrub(plain), plain);
      assert.deepEqual(findSecrets(plain), [], plain);
    }
  });

  it('of what is joined behind a password word that a token ran into, only a known end stays', () => {
    const github = `${'gh' + 'p'}_${made(12)}`;
    const other = `${'s' + 'k'}-${made(12)}`;
    const value = 'Zq7xW';
    for (const text of [`${github}password_${value}: x`, `${github}password_pwd${value}me: x`, `${other}--password--token${value}=x`, `${other}secret-${value}: y`,
      `${other}_token=${value}`, `${other}password${value}=x`]) assertRedacted(text, value);
    assert.equal(scrub(`${github}password_${value}: x`), '[REDACTED]password[REDACTED]: [REDACTED]');
    assert.equal(scrub(`${github}_password_2: x`), '[REDACTED]_password_2: [REDACTED]');
  });

  it('a flag that sets a named field', () => cases([
    ['helm x --set auth.password V now', 'helm x --set auth.password [REDACTED] now'],
    ['--set-string db.token "a V" now', '--set-string db.token [REDACTED] now'],
    ['--set a.password b>--token V', '--set a.password [REDACTED]--token [REDACTED]'],
    ['--set a.password curl -u me:V', '--set a.password [REDACTED] -u [REDACTED]'],
    ['--set auth.password=V', '--set auth.password=[REDACTED]']
  ]));

  it('a command-line flag loses the whole next word', () => cases([
    ['run --password V now', 'run --password [REDACTED] now'],
    ['--db-token-2 V', '--db-token-2 [REDACTED]'],
    ['--password "a V" now', '--password [REDACTED] now'],
    ["--token 'a'\"b V\"c\\ V now", '--token [REDACTED] now'],
    ['--token "a V', '--token [REDACTED]'],
    ['--token "a \\" V" now', '--token [REDACTED] now'],
    ['--token \\\n  V now', '--token \\\n  [REDACTED] now'],
    ['{"cmd":"run --token \\"a V\\" now"}', '{"cmd":"run --token [REDACTED]'],
    ['--token secret=a V', '--token [REDACTED]'],
    [`--token ${'gh' + 'p'}_${made(20)}'V'`, '--token [REDACTED]']
  ]));

  it('a flag behind a flag is not its value', () => cases([
    ['--password --token V', '--password --token [REDACTED]'],
    ['--password \\\n  --token V', '--password \\\n  --token [REDACTED]'],
    ['"--password","--token","V"', '"--password","--token",[REDACTED]'],
    ["'--password', '--token', 'V'", "'--password', '--token', [REDACTED]"]
  ]));

  it('a list of arguments loses the one behind the flag, as JSON and as Node prints it', () => cases([
    ['["--token","V","x"]', '["--token",[REDACTED],"x"]'],
    ["[ '--token', 'V', 'x' ]", "[ '--token', [REDACTED], 'x' ]"],
    ["[\n  '--token',\n  'V',\n  'x'\n]", "[\n  '--token',\n  [REDACTED],\n  'x'\n]"],
    ["['--token', 'V", "['--token', [REDACTED]"],
    ['{"args":"[\\"--token\\",\\"V\\"]"}', '{"args":"[\\"--token\\",[REDACTED]"}']
  ]));

  it('an XML element with its closing tag', () => cases([
    ['<password>V</password>', '<password>[REDACTED]</password>'],
    ['<db:Password kind="a">\n  V x\n</db:Password> <a>b</a>', '<db:Password kind="a">\n  [REDACTED]\n</db:Password> <a>b</a>'],
    ['"<token>V<\\/token>"', '"<token>[REDACTED]<\\/token>"'],
    ['<password><![CDATA[a <b> V]]></password> x', '<password>[REDACTED]</password> x'],
    ['<token>V --set a.password b</token>', '<token>[REDACTED]</token>'],
    ['<password a="1">\n<![CDATA[V\nV', '<password a="1">\n[REDACTED]']
  ]));

  it('a YAML block goes up to the first line that is not indented deeper', () => cases([
    ['a: 1\npassword: |\n  one\n\n  V\nother: 1', 'a: 1\npassword: [REDACTED]\nother: 1'],
    ['  token: >-2 # note\r\n    one\r\n   V\r\n  other: 1', '  token: [REDACTED]\r\n  other: 1'],
    ['  token: |\nV\n  other: 1', '  token: [REDACTED]\n  other: 1'],
    ['- password: |\n    V\n  user: me\n- user: you', '- password: [REDACTED]\n- user: you'],
    ['password: !!str |\n  V\n  V', 'password: [REDACTED]'],
    ['password: #V\n  V\nother: 1', 'password: [REDACTED]\nother: 1'],
    ['password: # note\n\n  V', 'password: [REDACTED]'],
    ['password: #V', 'password: [REDACTED]']
  ]));

  it('a password in a URL may hold a slash', () => cases([
    ['postgres://me:a/V@db/main', 'postgres://[REDACTED]@db/main'],
    ['https://me:/V/@host/x', 'https://[REDACTED]@host/x']
  ]));

  it('Pwd in a database connection string', () => cases([
    ['Server=db;Pwd=V', 'Server=db;Pwd=[REDACTED]'],
    ['Server=db;Uid=me;Pwd=V;Encrypt=1', 'Server=db;Uid=me;Pwd=[REDACTED];Encrypt=1'],
    ['Data Source=db; pwd = "a;V"', 'Data Source=db; pwd = [REDACTED]'],
    ['{"db":"Server=db;Pwd=V;Encrypt=1"}', '{"db":"Server=db;Pwd=[REDACTED];Encrypt=1"}']
  ]));

  it('the user and password of a curl command, on every line it is carried on to', () => cases([
    ['curl -u me:V https://host.example/x', 'curl -u [REDACTED] https://host.example/x'],
    ["curl -s \\\n  -H 'a: b' \\\r\n  -u 'me:a V' x", "curl -s \\\n  -H 'a: b' \\\r\n  -u [REDACTED] x"],
    ['curl -sSume:V x', 'curl -sSu[REDACTED] x'],
    ['curl.exe -u me:V x', 'curl.exe -u [REDACTED] x'],
    ['curl --user=me:V -U you:V x', 'curl --user=[REDACTED] -U [REDACTED] x'],
    ['curl --proxy-user "me:V" x', 'curl --proxy-user [REDACTED] x']
  ]));

  it('a key name joined to a token keeps its value from being left', () => {
    for (const shape of [`${'gh' + 'p'}_${made(20)}`, `${'github' + '_pat'}_${made(20)}`, `${'s' + 'k'}-${made(20)}`, `${'xo' + 'xb'}-${made(20)}`]) {
      for (const key of ['api_key', 'API_KEY_2', 'password_hash', 'my-token']) assertRedacted(`${shape}_${key}="two words"`, 'two words');
      assert.equal(scrub(`${shape}_api_key="two words"`), '[REDACTED]_api_key="[REDACTED]"');
      assertRedacted(`${shape}_count=5`, made(20));
    }
    assert.equal(scrub(`${'s' + 'k'}-${made(20)}-secret-abc now`), '[REDACTED] now', 'no separator behind it, so the whole word is token');
  });

  it('what merely looks similar stays', () => {
    for (const plain of ['--token-limit 5', '--password-file a.txt', '--token', '--password --verbose', 'a--token b', '--tokens 5', '"--token-limit","5"', '<token> x </b>', 'https://<token>@host/',
      '<tokens>5</tokens>', 'http://host:8080/a@b', 'http://[::1]:80/a@b', 'docker run -u 1000:1000 x', 'curl -o a:b x', 'curl -u me x', '--set a.password', '--set a.token_count 5', '--reset a.password now', '<tokens><![CDATA[5]]></tokens>', 'curl x\n-u 1000:1000']) {
      assert.equal(scrub(plain), plain);
      assert.deepEqual(findSecrets(plain), [], plain);
    }
  });

  it('a line that ends where a value would begin does not block the report', () => {
    for (const line of ['<token>', '{"name":"token"}', 'the password', 'curl x \\', 'Server=a;Pwd=']) {
      const bundle = buildBundle({ logLines: [line, 'next', '</token>'] }, { includeLogs: true, now: NOW });
      const { body } = previewIssue(bundle, 'org/repo');
      assert.equal(scrub(body), body, line);
      assert.equal(bundle.logLines[1], 'next');
    }
  });
});

describe('a text of several lines, one log entry for each', () => {
  /** The log entries of a bundle, which is also previewed and must be stable. */
  const kept = (lines) => {
    const bundle = buildBundle({ logLines: lines }, { includeLogs: true, now: NOW });
    const { body } = previewIssue(bundle, 'org/repo');
    assert.equal(scrub(body), body);
    return bundle.logLines;
  };
  const GONE = '[REDACTED]';
  const VALUE = made(12);

  it('the entry behind a key, a flag or a block mark goes', () => {
    for (const line of ['password:', 'a DB_PASS =', '{"token":', '--token', "'--token',", '"--token",', '--password ', '--token \\', '--set auth.password', 'password: |', 'token: !t >-2 # note', 'token: #', 'x\npassword:\n']) {
      assert.deepEqual(kept([line, 'two words', 'after']).slice(1), [GONE, 'after'], line);
      assert.deepEqual(kept([line, '', '  ', 'two words', 'after']).slice(3), [GONE, 'after'], line);
    }
  });

  it('an entry with several lines goes whole, and one that is a key itself opens the next', () => {
    assert.deepEqual(kept(['password:', 'one\ntwo', 'after']).slice(1), [GONE, 'after']);
    assert.deepEqual(kept(['password:', 'token:', 'two words', 'after']).slice(1), [GONE, GONE, 'after']);
  });

  it('the end of the raw entry counts, not the end of what is kept', () => {
    assert.deepEqual(kept([`${'x '.repeat(MAX_LOG_LINE)}password:`, 'two words', 'after']).slice(1), [GONE, 'after']);
    assert.deepEqual(kept([`a password: ${'x '.repeat(MAX_LOG_LINE)}`, 'two words']).slice(1), ['two words']);
  });

  it('behind a block mark every entry goes that is indented deeper than the key', () => {
    assert.deepEqual(kept(['  password: |', '    one', '', '     two', '    three', '  other: 1', '    four']).slice(1), [GONE, '', GONE, GONE, '  other: 1', '    four']);
    assert.deepEqual(kept(['password: |', 'one', ' two', 'three']).slice(1), [GONE, GONE, 'three']);
    assert.deepEqual(kept(['password: |', '  a: 1', '  token:', '   b', '  c', 'd']).slice(1), [GONE, GONE, GONE, GONE, 'd']);
    assert.deepEqual(kept(['password: |', '  token: |', '    b', '  c', 'd']).slice(1), [GONE, GONE, GONE, 'd']);
  });

  it('a name in one entry and its value in one of the next three', () => {
    assert.deepEqual(kept(['{', '  "name": "DB_PASSWORD",', '  "value": "two words",', '  "b": 1', '}', '"value": "x"']),
      ['{', '  "name": "DB_PASSWORD",', `  "value": "${GONE}",`, '  "b": 1', '}', '"value": "x"']);
    assert.deepEqual(kept(['12:00 "Name": "/db/password",', '12:00 "Type": "a",', '', '12:00 "Tier": "b",', '12:00 "Value": "two words"']).at(-1), `12:00 "Value": "${GONE}"`);
    assert.deepEqual(kept(['- name: DB_PASSWORD', '  value: two words', '- name: B', '  value: x']), ['- name: DB_PASSWORD', `  value: ${GONE}`, '- name: B', '  value: x']);
    assert.deepEqual(kept(['- name: DB_PASSWORD', '  value: |', '    two', '    words', '- name: B']).slice(2), [GONE, GONE, '- name: B']);
    assert.deepEqual(kept(['- name: DB_PASSWORD', '  value:', '    two words', 'after']).slice(2), [GONE, 'after']);
    assert.deepEqual(kept(['"name": "token",', '"value": "",']), ['"name": "token",', '"value": "",']);
    assert.deepEqual(kept(['name: token', 'password:', 'value: a']).at(-1), GONE);
    assert.deepEqual(kept(['{"name":"token","type":"a",', '"value":"two words"}']), ['{"name":"token","type":"a",', `"value":"${GONE}"}`]);
  });

  it('a value left open does not take the next key of its entry with it', () => {
    for (const line of ["value: 'cut, password: 'two words'", 'value="cut password="two words"', `"value":'a", "password": "it's two words"}`]) {
      const [, out] = kept(['"name":"token",', line]);
      assert.ok(!/two|words|cut/.test(out), out);
    }
  });

  it('such a value over several lines of one entry goes whole', () => {
    const key = (kind) => `-----BEGIN ${kind}PRIVATE KEY-----\n${VALUE}\n-----END ${kind}PRIVATE KEY-----`;
    for (const [name, value] of [['"name": "private_key",', `"value": "${key('RSA ')}"`], ['- name: private_key', `  value: ${key('')}`], ['name: token', `value: Bearer\n${VALUE}`],
      ['name: token', `value: password:\n${VALUE}`], ['name: token', `value: x --password \\\n${VALUE}`], ['name: token', `value: curl \\\n -u me:${VALUE}`],
      ['name: token', `value: |\n  a\n  ${VALUE}`], ['name: token', `value: a\n${VALUE}\nb`], ['name: token', `value: "a\n${VALUE}"`], ['name: token', `value:\n  ${VALUE}`],
      ['name: token', `value: ${'gh' + 'p'}_${made(20)}\nx ${VALUE}`], ['name: token', `value: "password": "\n${VALUE}`]]) {
      const [, out, after] = kept([name, value, 'after']);
      assert.ok(!out.includes(VALUE) && /value"?:/.test(out), out);
      assert.equal(after, 'after');
    }
  });

  it('a setting does not take the name of the key behind it', () => {
    for (const line of [`--set a.password password: b\n${VALUE}`, `--set a.password "x"password": "\n${VALUE}`]) assert.ok(!kept([line])[0].includes(VALUE), line);
  });

  it('what stands behind a value that closes stays', () => {
    assert.equal(kept(['"name": "token",', '"value": "two words",\n"b": 1'])[1], `"value": "${GONE}",\n"b": 1`);
    assert.equal(kept(['"name": "token",', '"value": 4711, "b": 1'])[1], `"value": ${GONE}, "b": 1`);
    assert.equal(kept(['name: token', 'value: null\nb: 1'])[1], 'value: null\nb: 1');
  });

  it('the search for the value ends at a closing brace, at the next name and after three entries', () => {
    for (const between of [['}'], ['"name": "B",'], ['a: 1', 'b: 2', 'c: 3']]) {
      assert.equal(kept(['"name": "DB_PASSWORD",', ...between, '"value": "x"']).at(-1), '"value": "x"');
    }
  });

  it('entries behind any other line stay', () => {
    for (const line of ['tokens:', '--token-limit', 'the password', 'token_count:', 'password: x', '--token x', '- name: HOST', 'token: null }']) {
      assert.deepEqual(kept([line, 'two words', 'value: x']).slice(1), ['two words', 'value: x'], line);
    }
  });

  it('a quote left open in one entry does not block the report', () => {
    for (const line of ['"name":"token","a":"x', '"name":"token', "name: 'token", '"name":"token",a=`x', '<token a', 'value=#\n"value":"']) {
      for (const next of ['value: x', '"value": "x"', 'name: A_TOKEN', '"name": "token"', 'b><![CDATA[x']) assert.equal(kept([line, next, 'after']).at(-1), 'after');
    }
  });

  it('an entry that is no text is taken as one', () => {
    assert.deepEqual(kept([null, 5, undefined]), ['', '5', '']);
  });
});

describe('the two lists of rules', () => {
  /** Texts in which rules of both lists meet. */
  const MIXED = [
    'GITHUB_TOKEN_CI=abc mysql --password \\\nVq0z', 'token_v2=abc curl \\\n -u me:Vq0z', '{"name":"token","value":\'a", "password": "it\'s Vq0z"}', '<password><![CDATA[curl ]]> -u me:Vq0z',
    '--set a.password b>--password Vq0z', 'token_v2: |\npassword: Vq0z', '{"value":"a password=Vq0z","name":"API_KEY"}', 'https://me:Vq0z@host/ token_ci=x', '"--token-ci","a","--password","Vq0z"',
    '- name: DB_PASSWORD\n  value: Bearer Vq0z tail', 'curl.exe -u me:Vq0z password_v2=Bearer Vq1z', `${'gh' + 'p'}_${made(12)}password_Vq0z: x`, 'mail me@host.example token_ci: 10.0.0.1'
  ];

  /**
   * Whether `text` is `base` with parts taken out: every piece of it between
   * placeholders stands in `base`, in the same order.
   * @param {string} text
   * @param {string} base
   * @returns {boolean}
   */
  const isCutFrom = (text, base) => {
    let at = 0;
    return text.split('[REDACTED]').every((piece) => {
      const found = base.indexOf(piece, at);
      at = found + piece.length;
      return found >= 0;
    });
  };

  it('the first list is the one the second was compared with', () => {
    const source = fs.readFileSync(require.resolve('../lib/v6/f3-support-diagnostic-scrubber'), 'utf8');
    const code = source.slice(source.indexOf('const NAME_ENDS ='), source.indexOf('/** What a rule puts in the place of a value')).replace(/\/\*\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '').replace(/\s*\n\s*/g, '\n');
    assert.equal(crypto.createHash('sha256').update(code).digest('hex'), 'bcdbdd7f3a4578a2b0e148646b809df2cbe0cf3a5d0bc113da7cacc678110403',
      'A rule in DETECTORS, or a constant it uses, has changed. That is allowed. Compare the old scrubber with the new one on random texts first (scrub() and buildBundle(), no value may stay that the old one took), then put the new hash here. A NEW rule belongs in FORMS.');
  });

  it('a rule of the second list only removes', () => {
    for (const f of FORMS) {
      if (typeof f.replace === 'string') assert.equal(f.replace, '$<front>[REDACTED]', f.name);
      else assert.equal(f.name, 'curl-exe-user');
    }
  });

  it('scrub() gives what the second list makes of the result of the first', () => {
    for (const text of MIXED) {
      const known = scrubKnown(text);
      assert.equal(scrub(text), scrub(known), text);
      assert.ok(isCutFrom(scrub(text), known), `${scrub(text)} | ${known}`);
      assert.equal(scrub(scrub(text)), scrub(text), text);
      assert.deepEqual(findSecrets(scrub(text)), [], text);
    }
  });

  it('a bundle holds nothing of an entry that the first list alone takes', () => {
    const entries = [...MIXED, '"name": "token",', '"value": "a password=Vq0z"', 'password:', 'token: Vq0z', '- name: DB_PASSWORD', '  value: Bearer\nVq0z', `${'x '.repeat(MAX_LOG_LINE)}password:`, 'Vq0z'];
    const { logLines } = buildBundle({ logLines: entries }, { includeLogs: true, now: NOW });
    logLines.forEach((line, i) => assert.ok(isCutFrom(line, fieldKnown(entries[i], '', MAX_LOG_LINE)), `${line} | ${entries[i]}`));
    assert.doesNotMatch(logLines.join('\n'), /Vq\dz/);
  });

  it('a name whose value is gone already stays beside a value of the second list', () => {
    for (const [text, out] of [['token_ci=abc password=x y', 'token_ci=[REDACTED] password=[REDACTED]'], ['token_ci=abc mysql --password x', 'token_ci=[REDACTED] --password [REDACTED]'],
      ['--set a.password b>--password x', '--set a.password [REDACTED]--password [REDACTED]'], ['token_v2: |\npassword: x', 'token_v2: [REDACTED]\npassword: [REDACTED]'],
      ['--set a.password {"a":"b",c;--password x', '--set a.password [REDACTED];--password [REDACTED]'], ['--set a.password "a b --token x', '--set a.password [REDACTED] --token [REDACTED]'],
      ['curl.exe -u me:a;password=x y', 'curl.exe -u [REDACTED];password=[REDACTED]'], ['--set a.password \\"a --token x', '--set a.password [REDACTED] --token [REDACTED]'],
      ['name=token value=a password="x y"', 'name=token value=[REDACTED] password="[REDACTED]"']]) assert.equal(scrub(text), out);
  });

  it('a name with one of the newer ends counts in every form', () => {
    for (const [text, out] of [['token_ci: |\n  a\n  b\nnext', 'token_ci: [REDACTED]\nnext'], ['["--token-ci","a b","x"]', '["--token-ci","[REDACTED]","x"]'], ['--token-ci a b', '--token-ci [REDACTED] b'],
      ['token_v12=x', 'token_v12=[REDACTED]'], ['token_ci_2=x', 'token_ci_2=[REDACTED]'], ['token_ci=true love', 'token_ci=[REDACTED]'], ['curl.exe -u "me a:b" x', 'curl.exe -u [REDACTED] x']]) assert.equal(scrub(text), out);
    for (const text of ['--token-ci --verbose', '"--token-ci","--verbose"', 'token_ci: null', 'curl.exe -u me x', '{"value":null,"name":"token"}']) assert.equal(scrub(text), text);
  });

  it('a value that closes goes whole, one that does not ends in front of the next name', () => {
    for (const [text, out] of [["token_ci='a password=\"x\" b' c", "token_ci='[REDACTED]' c"], ["token_ci='a password=\"x\"", "token_ci='[REDACTED] password=\"[REDACTED]\""],
      ['token_ci: |\n  password: x\n  b\nnext', 'token_ci: [REDACTED]\nnext'], ['token_ci=a ["--password","x"]', 'token_ci=[REDACTED] ["--password",[REDACTED]]'],
      ['token_ci=a <password>x</password>', 'token_ci=[REDACTED] <password>[REDACTED]</password>'], ['token_ci=a {"name":"password","value":"x"}', 'token_ci=[REDACTED]","value":"[REDACTED]"}'],
      ['<password><![CDATA[a password=x', '<password>[REDACTED] password=[REDACTED]']]) assert.equal(scrub(text), out);
  });

  it('a value in one entry and a name in the next do not block the report', () => {
    for (const line of ['"value": "a', '"value": "a password=x', "value: 'a", 'value: a']) {
      assert.equal(buildBundle({ logLines: [line, 'name: token'] }, { includeLogs: true, now: NOW }).logLines[1], 'name: token');
    }
  });

  it('a placeholder is not a value', () => {
    for (const text of ['token_ci=[REDACTED]', 'token_ci="[REDACTED]"', '{"name":"token","value":"[REDACTED]","b":1}', '{"name":"token","value":[REDACTED],"b":1}', 'name: token\nvalue: [REDACTED_PRIVATE_KEY]', '--token-ci [REDACTED] now', '"--token-ci","[REDACTED]"', 'token_ci=[REDACTED] password=[REDACTED]']) {
      assert.equal(scrub(text), text);
      assert.deepEqual(findSecrets(text), [], text);
    }
  });

  it('a text that still changes at the last pass goes as a whole', () => {
    const [last] = FORMS.slice(-1);
    const real = last.replace;
    let n = 0;
    last.replace = () => `token_ci=${n += 1}`;
    try { assert.equal(scrub('token_ci=x'), '[REDACTED]'); } finally { last.replace = real; }
    assert.equal(scrub('token_ci=x'), 'token_ci=[REDACTED]');
  });
});

describe('credential shapes', () => {
  const SHAPES = {
    'TangleClaw service token': `${'tcsk'}_${made(43)}`,
    'Tailscale key': `${'tskey'}-auth-${made(12)}-${made(24)}`,
    'Stripe live key': `${'sk'}_${'live'}_${made(24)}`,
    'Stripe restricted key': `${'rk'}_${'live'}_${made(24)}`,
    'Slack app token': `${'xapp'}-1-${made(10)}-${made(20)}`,
    'Slack refresh token': `${'xoxe'}-1-${made(30)}`,
    'Google API key': `${'AI' + 'za'}${made(35)}`,
    'Google client secret': `${'GOC' + 'SPX'}-${made(28)}`,
    'Google access token': `${'ya' + '29'}.${made(40)}`,
    'npm token': `${'npm'}_${made(36)}`,
    'GitLab token': `${'gl' + 'pat'}-${made(20)}`,
    'Hugging Face token': `${'hf'}_${made(34)}`,
    'AWS temporary key': `${'AS' + 'IA'}${made(16).toUpperCase()}`,
    'Telegram bot token': `123456789:${made(35)}`,
    'Discord bot token': `${'M' + made(23)}.${made(6)}.${made(38)}`
  };

  for (const [name, value] of Object.entries(SHAPES)) {
    it(`${name}, alone, joined to a word in front, and at the end of a sentence`, () => {
      for (const text of [value, `x_${value}`, `got ${value}.`, `("${value}")`, `/bot${value}/getMe`.replace(/^\/bot(?!\d)/, '/bot/')]) assertRedacted(text, value);
    });
  }

  it('a key name joined to a token in front of it still counts', () => {
    for (const prefix of ['xo' + 'xb', 'ts' + 'key', 'xa' + 'pp']) assertRedacted(`${prefix}-${made(20)}-my-api_key="two words"`, 'two words');
    const out = scrub(`${'xo' + 'xb'}-${made(12)}-${made(24)}_x`);
    assert.equal(out, '[REDACTED]_x');
  });

  it('what merely looks similar stays', () => {
    for (const plain of ['npm_config_registry=https://registry.example.com/', 'hf_home', 'task-force-management', 'risk_live_view', 'job 12345678:12',
      'at 2026-12-25T21:14:00.000Z', '0123456789abcdef0123456789abcdef01234567']) assert.equal(scrub(plain), plain);
  });

  it('a URL loses everything before its @, and keeps a path that holds one', () => {
    const value = made(20);
    for (const url of [`https://${value}@git.example.com/x`, `postgres://app:${value}@db/main`, `redis://:${value}@cache`, `https://me:a@${value}@git.example.com/x`,
      `https://me:${value}"@one.example@two.example/x`]) {
      assertRedacted(url, value);
    }
    assert.equal(scrub('see https://unpkg.com/@scope/pkg'), 'see https://unpkg.com/@scope/pkg');
  });

  it('Slack and Discord webhook addresses lose the part that lets one post', () => {
    const value = made(24);
    assertRedacted(`https://hooks.slack.com/services/T0/B0/${value}`, value);
    assertRedacted(`https://discord.com/api/webhooks/1234/${value}`, value);
    assertRedacted(`{"url":"https://discordapp.com/api/v10/webhooks/1234/${value}"}`, value);
    assert.equal(scrub('https://discord.com/channels/1/2'), 'https://discord.com/channels/1/2');
  });

  it('a JWT is redacted wherever it stands, and what it is joined to stays', () => {
    const jwt = ['eyJ' + made(20), 'eyJ' + made(30), made(43)].join('.');
    for (const text of [jwt, `session-${jwt}`, `my_${jwt}`, `a.${jwt}`]) assertRedacted(text, made(20));
    assert.equal(scrub(`session-${jwt}`), 'session-[REDACTED]');
    assertRedacted(`${jwt}.${made(24)}Zz.${made(26)}`, `${made(24)}Zz`);
    assertRedacted(`${jwt}.access_key="two words"`, 'two words');
    assertRedacted(`${jwt}.${made(20)}-Bearer  ${made(9)}Zz`, `${made(9)}Zz`);
  });

  it('one pass is enough for the caller, also where a redaction uncovers the next one', () => {
    const value = made(20);
    const out = scrub(`https://a:b@one.example@${'gh' + 'p'}_${value}/x:y@two.example C:\\Users\\me ${'gh' + 'p'}_${value}`);
    assert.equal(scrub(out), out);
    assert.ok(!out.includes(value) && !out.includes('me '), out);
  });

  it('scrub repeats its rules until nothing is left', () => {
    const value = made(20);
    const text = `https://\\a@b.example:${value}@host/x`;
    const once = DETECTORS.reduce((t, d) => t.replace(d.pattern, d.replace), text);
    assert.ok(once.includes(value), 'one pass is not enough for this text');
    assertRedacted(text, value);
  });

  it('every address in one run of characters is redacted', () => {
    const out = scrub('one@example.com.x@example.org,two@example.net');
    assert.ok(!/one|two|@/.test(out), out);
  });
});

describe('scrubbing takes time in proportion to the text', () => {
  /** The largest file the external advisor hands to {@link scrub}. */
  const SIZE = 256 * 1024;
  /** Far above what a proportional pass needs, far below what a repeated one takes. */
  const MAX_CPU_MS = 2000;
  const PIECES = {
    'one long word': 'a', 'dotted words': 'a.', 'dashed words': 'a-', 'spaces': ' ', 'backslashes': '\\', 'digits': '1', 'numbers': '123.',
    'JWT headers': 'eyJ-', 'long JWT headers': 'eyJaaaaaaaa-', 'JWT segments': 'eyJaaaaaaaa.', 'addresses cut short': 'a@a.', 'address runs': 'a@b.cd.',
    'joined key names': 'secret_', 'dashed key names': 'password-', 'key names': 'token ', 'keys without a value': 'token:', 'open escaped quotes': 'token=\\"',
    'deep escaped quotes': 'token\\\\\\":\\\\\\"', 'open quotes': 'token="\'', 'other open quotes': 'secret=\'\\"', 'escaped escapes': 'token=\\"\\\\', 'redacted values': 'token=[REDACTED] ',
    'URL starts': 'http://a', 'URL users': '://a:', 'query marks': '?', 'query fields': '&a.key', 'block starts': '-----BEGIN ', 'block names': '-----BEGIN PRIVATE KEY',
    'block ends': '-----BEGIN PRIVATE KEY----------END A', 'bearer words': 'Bearer ', 'short prefixes': 'tskey-', 'bot names': 'M-', 'bot numbers': '123456:', 'hosts': 'a.ts.net.', 'near hosts': 'a.ts.nets.',
    'homes': '/Users/', 'escaped values before keys': 'token=\\"a"token:', 'escaped keys': 'token=\\"token:"', 'segments': 'eyJaaaaaaaa.aaaaaaaa.', 'URL pairs': '://a:b@c"', 'URL names': '://a@', 'keys at line ends': 'token:\n', 'lines of keys': 'a token: b token:\n', 'keys before empty lines': 'token:\n\n\n\n', 'joined tokens': 'tskey-_a', 'tokens before names': 'xoxb-aaaaaaaaaa_', 'phones': '415-555-', 'webhooks': 'hooks.slack.com/',
    'stages': 'token_test', 'numbered names': 'password1', 'flags': '--token ', 'open flags': '--token "', 'flags carried on': '--token \\\n', 'flags and backslashes': '--token \\', 'dashes': '--',
    'argument lists': '"--token",', 'argument values': '"--token","a",', 'elements': '<token>', 'elements with text': '<token>a ', 'elements with attributes': '<token a="', 'closed elements': '<token>a</tokens>',
    'blocks': 'token: |\n', 'blocks with lines': 'token: |\n  a\n\n', 'block marks': 'token: | ', 'comments': 'token: #', 'tags': 'token: !a ', 'indents': '  \n', 'commands': 'curl ', 'command users': 'curl -u ',
    'users': '-u ', 'user pairs': '-u a:', 'commands carried on': 'curl \\\n', 'connection fields': 'Server=a;Pwd=', 'open connection fields': 'pwd=;', 'URL passwords': '://a:b/', 'tokens before keys': `${'gh' + 'p'}_aaaaaaaaaa_api_key`,
    'named values': '"name":"token","value":"a",', 'names without a value': '"name":"token",', 'open named values': "name:'token',value:'\\\\\"", 'values without a name': '"value":"a",', 'open values': "value:'\"", 'values in one word': 'value:', 'values and marks': 'value=;', 'fields behind a name': 'name=token a=1 b=2 c=3 ', 'names in one word': 'name=password-', 'YAML items': '- name: token\n  value: |\n    a\n',
    'sections': '<token><![CDATA[', 'closed sections': '<token><![CDATA[a]]>', 'set flags': '--set a.token ', 'long set flags': '--set token.token.token.', 'new names': 'token_v2=', 'new names in one line': 'token_v2=a ', 'new names in quotes': 'token_v2="a', 'new blocks': 'token_v2: |\n', 'new flags': '--token-ci ', 'new argument lists': '"--token-ci",', 'Windows commands': 'curl.exe -u me: ', 'done values': 'token_v2=[REDACTED] ', 'open sections before a done value': '<token><![CDATA[ password=[REDACTED]', 'blanks behind a field': 'value:        ',
    'joined password words': `${'s' + 'k'}-aaaaaaaaaapassword-secret_=`, 'gaps': 'value ,\\n', 'tokens before separators': `${'s' + 'k'}-aaaaaaaaaa_=`
  };

  for (const [name, piece] of Object.entries(PIECES)) {
    it(`${name}, ${SIZE} characters`, () => {
      const body = piece.repeat(Math.ceil(SIZE / piece.length)).slice(0, SIZE);
      for (const text of [body, `token=\\"${body}`, `eyJ${body}`]) {
        const before = process.cpuUsage();
        const out = scrub(text);
        const spent = process.cpuUsage(before);
        const ms = (spent.user + spent.system) / 1000;
        assert.ok(ms < MAX_CPU_MS, `${Math.round(ms)} ms of CPU time`);
        assert.equal(scrub(out), out, 'stable');
      }
    });
  }
});
