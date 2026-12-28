'use strict';

/*
 * #4409: the comparison of what a server answers with a route index and a
 * guide, and the reading of the places where code looks at the path itself.
 *
 * Every route, source, index and guide here is made up. This repository's own
 * are judged by `test/release-docs-parity-routes.test.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { UnreadableInput } = require('../lib/cli-docs-parity');
const { checkRouteDocs, directChecksIn } = require('../lib/surface-docs-parity');

const REGISTERED = [
  { method: 'GET', pattern: '/api/ports' },
  { method: 'POST', pattern: '/api/ports/lease' },
  { method: 'GET', pattern: '/api/mail/:id' },
  { method: 'DELETE', pattern: '/api/mail/:id' },
  { method: 'GET', pattern: '/api/debug' }
];

const SERVER = `#!/usr/bin/env node
const { matchRoute } = require('./kernel');
async function dispatch(req, res) {
  const pathname = new URL(req.url).pathname;
  if (method === 'POST' && pathname === '/api/hook') return hook(req, res);
  if (pathname.startsWith('/api/')) return matchRoute(pathname);
  if (pathname === '/login') return page(res);
}
`;

const DIRECT = [
  { file: 'server.js', block: 'dispatch', text: "method==='POST'&&pathname==='/api/hook'", serves: 'operation', operation: 'POST /api/hook' },
  { file: 'server.js', block: 'dispatch', text: "pathname.startsWith('/api/')", serves: 'check', reason: 'the door to the route table' },
  { file: 'server.js', block: 'dispatch', text: "pathname==='/login'", serves: 'page', reason: 'the login page' }
];

const INDEX = {
  schema: 'tc.api-route-index/v1',
  guide: { page: 'guide', file: 'docs/guide.md', general: 'how-to-ask' },
  families: [
    { anchor: 'ports', members: ['GET /api/ports', 'POST /api/ports/lease'] },
    { anchor: 'mail', members: ['GET /api/mail/:id', 'DELETE /api/mail/:id', 'POST /api/hook'] }
  ],
  internal: [{ operation: 'GET /api/debug', reason: 'only the server reads it, to see its own timers' }],
  direct: DIRECT
};

/** One section of the guide. */
const section = (heading, about, paths) => `## ${heading}\n\n${about} is what these operations are for.\n\n`
  + `**Who uses it:** people and sessions that need ${heading}.\n\n**How to use it:** ask for ${heading} and read the answer.\n\n**Paths:** ${paths}\n\n`;

const GUIDE = `# Guide\n\nIntro.\n\n## How to ask\n\nSend a request.\n\n${section('Ports', 'Knowing which port is free', '`/api/ports`, `/api/ports/lease`')}${section('Mail', 'Reading a letter', '`/api/mail/:id`')}`;

const CLIENTS = [{ file: 'public/app.js', text: "fetch('/api/ports'); fetch('/api/debugger'); fetch('/api/debug/x');" }];

/** The findings as text, for the given changes to what agrees. */
const found = (over = {}) => checkRouteDocs({
  registered: REGISTERED, direct: directChecksIn(SERVER, 'server.js', true), index: INDEX, guide: GUIDE, clients: CLIENTS, ...over
}).map(({ kind, what }) => `${kind}: ${what}`);

/** The guide with one text replaced, which must be there. */
function guideWith(from, to) {
  assert.ok(GUIDE.includes(from), `setup: the guide has ${from}`);
  return { guide: GUIDE.replace(from, to) };
}

/** The checks of the server with one text replaced. */
function serverWith(from, to) {
  assert.ok(SERVER.includes(from), `setup: the server has ${from}`);
  return { direct: directChecksIn(SERVER.replace(from, to), 'server.js', true) };
}

/** The index with the members of the family of mail changed. */
const mailWith = (members) => ({ index: { ...INDEX, families: [INDEX.families[0], { anchor: 'mail', members }] } });

/** The index with its direct checks changed. */
const directWith = (direct) => ({ index: { ...INDEX, direct } });

describe('the operations against the index (#4409)', () => {
  it('finds nothing where both say the same', () => {
    assert.deepEqual(found(), []);
  });

  it('finds an operation nobody listed, also one of a family that is there', () => {
    assert.deepEqual(found({ registered: [...REGISTERED, { method: 'GET', pattern: '/api/ports/:port' }, { method: 'PATCH', pattern: '/api/ports' }] }),
      ['missing-operation: GET /api/ports/:port', 'missing-operation: PATCH /api/ports']);
  });

  it('finds an operation that is gone, and a changed method twice', () => {
    assert.deepEqual(found({ registered: REGISTERED.slice(1) }), ['stale-operation: GET /api/ports']);
    assert.deepEqual(found({ registered: [{ method: 'PUT', pattern: '/api/ports' }, ...REGISTERED.slice(1)] }),
      ['missing-operation: PUT /api/ports', 'stale-operation: GET /api/ports']);
  });

  it('finds an operation listed twice, in one family, in two or also as internal', () => {
    for (const more of ['GET /api/mail/:id', 'GET /api/ports', 'GET /api/debug']) {
      assert.deepEqual(found(mailWith([...INDEX.families[1].members, more])), [`repeated-operation: ${more}`]);
    }
    assert.deepEqual(found({ registered: [...REGISTERED, REGISTERED[2]] }), ['answered-twice: GET /api/mail/:id']);
  });

  it('finds an internal operation that a program or a guide names', () => {
    for (const text of ["fetch('/api/debug')", 'see `/api/debug`.', 'GET /api/debug?x=1']) {
      assert.deepEqual(found({ clients: [...CLIENTS, { file: 'docs/x.md', text }] }), ['internal-in-use: GET /api/debug in docs/x.md']);
    }
    const index = { ...INDEX, families: [INDEX.families[0], { anchor: 'mail', members: ['POST /api/hook', 'GET /api/mail/:id'] }],
      internal: [...INDEX.internal, { operation: 'DELETE /api/mail/:id', reason: 'the server cleans up by itself' }] };
    assert.deepEqual(found({ index, clients: [{ file: 'bin/x', text: 'ask(`/api/mail/${id}`)' }] }), ['internal-in-use: DELETE /api/mail/:id in bin/x']);
  });
});

describe('what is answered before the route table (#4409)', () => {
  it('finds a second one, whatever its path', () => {
    assert.deepEqual(found(serverWith("  if (pathname === '/login')", "  if (req.url === '/other') return other(res);\n  if (pathname === '/login')")),
      ["missing-direct-check: server.js dispatch: req.url==='/other'"]);
  });

  it('finds one that is gone or changed, and with it the operation it answered', () => {
    assert.deepEqual(found(serverWith("pathname === '/api/hook'", "pathname === '/api/hooks'")), [
      "missing-direct-check: server.js dispatch: method==='POST'&&pathname==='/api/hooks'",
      "stale-direct-check: server.js dispatch: method==='POST'&&pathname==='/api/hook'", 'stale-operation: POST /api/hook'
    ]);
  });

  it('finds one whose operation belongs to no family, and one the index does not have', () => {
    assert.deepEqual(found(mailWith(INDEX.families[1].members.slice(0, 2))), ['missing-operation: POST /api/hook']);
    assert.deepEqual(found(directWith(DIRECT.slice(1))), [`missing-direct-check: server.js dispatch: ${DIRECT[0].text}`, 'stale-operation: POST /api/hook']);
  });

  it('counts two alike as two', () => {
    const twice = serverWith("  if (pathname === '/login')", "  if (pathname === '/login') log(1);\n  if (pathname === '/login')");
    assert.deepEqual(found(twice), ["missing-direct-check: server.js dispatch: pathname==='/login'"]);
    assert.deepEqual(found({ ...twice, ...directWith([...DIRECT, DIRECT[2]]) }), []);
  });

  it('finds an operation that the route table answers too', () => {
    assert.deepEqual(found({ registered: [...REGISTERED, { method: 'POST', pattern: '/api/hook' }] }), ['answered-twice: POST /api/hook']);
  });

  it('finds an operation that two of them answer, written alike or not', () => {
    for (const [condition, text] of [
      ["method === 'POST' && pathname === '/api/hook'", DIRECT[0].text],
      ["pathname === '/api/hook' && method === 'POST'", "pathname==='/api/hook'&&method==='POST'"]
    ]) {
      const twice = serverWith("  if (pathname === '/login')", `  if (${condition}) return again(res);\n  if (pathname === '/login')`);
      assert.deepEqual(found({ ...twice, ...directWith([...DIRECT, { ...DIRECT[0], text }]) }), ['answered-twice: POST /api/hook']);
    }
  });

  it('does not take one that the index has twice for two in the server', () => {
    assert.deepEqual(found(directWith([...DIRECT, DIRECT[0]])), [`stale-direct-check: server.js dispatch: ${DIRECT[0].text}`]);
  });

  it('finds one that names a second path or method beside its operation', () => {
    for (const [from, to] of [
      ["pathname === '/api/hook'", "(pathname === '/api/hook' || pathname === '/api/hook2')"],
      ["method === 'POST'", "(method === 'POST' || method === 'PUT')"]
    ]) {
      const wider = serverWith(from, to);
      const direct = [{ ...DIRECT[0], text: wider.direct[0].text }, ...DIRECT.slice(1)];
      assert.deepEqual(found({ ...wider, ...directWith(direct) }), [`direct-check-without-its-operation: server.js dispatch: ${to.includes('hook2')
        ? "method==='POST'&&(pathname==='/api/hook'||pathname==='/api/hook2')" : "(method==='POST'||method==='PUT')&&pathname==='/api/hook'"}`]);
    }
  });

  it('finds one that is said to answer an operation it does not name', () => {
    const { index } = mailWith([...INDEX.families[1].members.slice(0, 2), 'GET /api/hook']);
    const direct = [{ ...DIRECT[0], operation: 'GET /api/hook' }, ...DIRECT.slice(1)];
    assert.deepEqual(found({ index: { ...index, direct } }),
      [`direct-check-without-its-operation: server.js dispatch: ${DIRECT[0].text}`]);
  });

  it('reads every way to compare with an address of the API, in any file', () => {
    const source = [
      "const isApi = (p) => p.startsWith('/api/');", "function a(p) { return p === '/api'; }", 'function b(p) { return `/api/x` !== p; }',
      "function c(p) { switch (p) { case '/api/y': return 1; } }", 'function d(p) { return /^\\/api\\/z$/.test(p); }', "function e(p) { return p.includes('/api/w'); }"
    ].join('\n');
    assert.deepEqual(directChecksIn(source, 'lib/x.js', false).map(({ block, text }) => `${block} ${text}`),
      ['isApi /api/', 'a /api', 'b /api/x', 'c /api/y', 'd /^\\/api\\/z$/', 'e /api/w']);
  });

  it('takes none that is only called, printed or a longer word, nor one in a comment', () => {
    const source = "// if (p === '/api/x')\nroute('GET', '/api/x', h); fetch('/api/x'); log('see /api/x'); const p = '/api/x'; if (p === '/apiary') go(); if (pathname) go();";
    assert.deepEqual(directChecksIn(source, 'lib/x.js', false), []);
    assert.deepEqual(directChecksIn(source, 'server.js', true).map((c) => c.text), ['pathname'], 'in the server any condition on the path counts');
  });

  it('reads a condition the same way however it is laid out', () => {
    const spread = "function dispatch() { if (\n  // why\n  method === \"POST\"\n    && pathname === '/api/hook'\n) go(); }";
    assert.equal(directChecksIn(spread, 'server.js', true)[0].text, DIRECT[0].text);
  });

  it('refuses a source it cannot read to its end', () => {
    assert.throws(() => directChecksIn('/* never closed', 'x.js', false), UnreadableInput);
  });
});

describe('the guide against the index (#4409)', () => {
  it('finds a section that is gone and one without a family', () => {
    assert.deepEqual(found(guideWith('## Mail', '## Post')), ['missing-section: #mail', 'section-without-family: #post']);
    assert.deepEqual(found(guideWith('## How to ask', '### How to ask')), ['missing-section: #how-to-ask']);
  });

  it('finds a part that is missing or says nothing', () => {
    assert.deepEqual(found(guideWith('**Who uses it:** people and sessions that need Mail.\n\n', '')), ['incomplete-section: #mail: **Who uses it:**']);
    assert.deepEqual(found(guideWith('ask for Mail and read the answer.', 'ask - - - - -')), ['incomplete-section: #mail: **How to use it:**']);
    assert.deepEqual(found(guideWith('Reading a letter is what these operations are for.\n\n', '')), ['incomplete-section: #mail: what it is for']);
    assert.deepEqual(found(guideWith('**Paths:** `/api/mail/:id`', '**Paths:** see above')), ['incomplete-section: #mail: **Paths:**']);
  });

  it('finds a text that was copied from another section', () => {
    assert.deepEqual(found(guideWith('people and sessions that need Mail.', 'people and sessions that need Ports.')), ['repeated-text: #mail and #ports']);
  });

  it('finds a path of another family or of none', () => {
    assert.deepEqual(found(guideWith('**Paths:** `/api/mail/:id`', '**Paths:** `/api/mail/:id`, `/api/ports`, `/api/mail`')), ['foreign-path: #mail: /api/mail', 'foreign-path: #mail: /api/ports']);
  });

  it('finds a section too long to be returned by a search', () => {
    const long = guideWith('Reading a letter is', `Reading a letter ${'and another one '.repeat(60)}is`);
    assert.match(found(long).join('\n'), /^long-section: #mail: \d{4} characters$/);
  });
});

describe('what cannot be judged (#4409)', () => {
  it('refuses an index without its shape', () => {
    const [ports] = INDEX.families;
    for (const over of [
      { schema: 'other' }, { guide: { page: 'guide', file: 'x' } }, { families: [] }, { families: [{ members: ['GET /x'] }] }, { families: [{ ...ports, members: [] }] },
      { families: [{ ...ports, members: ['GET /api/*'] }] }, { families: [{ ...ports, members: ['/api/ports'] }] }, { internal: null },
      { internal: [{ operation: 'GET /api/debug', reason: ' ' }] }, { internal: [INDEX.internal[0], { ...INDEX.internal[0], operation: 'GET /api/x' }] },
      { direct: null }, { direct: [{ ...DIRECT[1], reason: '' }] }, { direct: [{ ...DIRECT[1], serves: 'other' }] }, { direct: [{ ...DIRECT[0], operation: 'the hook' }] }
    ]) assert.throws(() => found({ index: { ...INDEX, ...over } }), UnreadableInput, JSON.stringify(over));
  });

  it('refuses a server without routes and a comparison without programs', () => {
    for (const over of [{ registered: [] }, { registered: null }, { clients: [] }]) assert.throws(() => found(over), UnreadableInput, JSON.stringify(over));
  });
});
