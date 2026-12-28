'use strict';

/*
 * #4409: the comparison of what a server answers with a route index and a
 * guide, and the reading of the places where code looks at the path itself;
 * the reading of a page's screens and controls, and their comparison with an
 * index and the help.
 *
 * Every route, source, page, index and guide here is made up. This repository's
 * own are judged by `test/release-docs-parity-routes.test.js` and
 * `test/release-docs-parity.test.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { UnreadableInput } = require('../lib/cli-docs-parity');
const { checkRouteDocs, checkScreenDocs, controlsIn, directChecksIn } = require('../lib/surface-docs-parity');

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

describe('the screens and controls of a page (#4409)', () => {
  /** What is found in one file. */
  const inFile = (file, text) => controlsIn([{ file, text }]).map((line) => line.replace(`${file}: `, ''));
  /** What is found in some markup. */
  const inPage = (text) => inFile('public/a.html', text);
  /** What is found in a script. */
  const inScript = (text) => inFile('public/a.js', text);

  it('finds a screen by its role and by the end of its id', () => {
    assert.deepEqual(inPage('<div role="dialog" id="askModal" aria-label="Ask"></div><div id="notesDrawer"></div><i role="tab" aria-labelledby="t1"></i><p id="Panels"></p>'),
      ['screen:dialog #askModal Ask', 'screen #notesDrawer', 'screen:tab t1']);
  });

  it('gives a screen the words on it: of a tab, of the element it is labelled by, of a dialog without a role', () => {
    assert.deepEqual(inPage('<div role="tab" id="reports">Reports</div><button role="tab" id="t2">Two</button><p role="tabpanel" aria-labelledby="reports">None</p>'),
      ['screen:tab #reports Reports', 'screen:tab #t2', 'button #t2 Two', 'screen:tabpanel Reports'], 'a button has its words in its own entry');
    assert.deepEqual(inPage('<div role="dialog" aria-labelledby="t1 t2"><h2 id="t1">Open <b>it</b></h2><button aria-labelledby="t1">×</button></div>'),
      ['screen:dialog Open it t2', 'button × | labelled by: Open it']);
    assert.deepEqual(inPage('<dialog><h3>Sure?</h3></dialog><dialog id="ask" aria-label="Ask"><h3>No</h3></dialog><dialog id="late"></dialog>'),
      ['screen:dialog Sure?', 'screen:dialog #ask Ask', 'screen:dialog #late']);
  });

  it('gives a screen the words that a script puts on its label, also from another file', () => {
    assert.deepEqual(controlsIn([
      { file: 'public/a.html', text: '<div role="dialog" aria-labelledby="t1"></div><h2 id="t1">Open it</h2>' },
      { file: 'public/a.js', text: "document.getElementById('t1').textContent = on ? 'Shut it' : `Open ${n}`; document.getElementById('t1').title = 'Not this';" }
    ]), ['public/a.html: screen:dialog Open it / Shut it… Open …']);
    assert.deepEqual(inScript("const d = document.createElement('dialog'); d.setAttribute('aria-label', 'Ask'); const box = el('div'); box.setAttribute('aria-label', `Help for ${n}`);\n"
      + "box.setAttribute('role', 'dialog'); const t = el('h3', 'Report'); const b = el('div'); b.setAttribute('role', 'alertdialog'); b.setAttribute('aria-labelledby', t.id);"),
    ['screen:dialog Ask', 'screen:dialog Help for …', 'screen:alertdialog Report']);
  });

  it('finds a button with its words, also around other elements and in a role', () => {
    assert.deepEqual(inPage('<button data-b="2" data-a>Go <svg><title>x</title></svg>on</button><div role="button" onclick="open(1)">Open <div>more</div> now</div><a role="link">No</a>'),
      ['button [data-a data-b=2] Go on', 'div [onclick=open] Open more now']);
  });

  it('gives a field the label that names it, that is around it or right before it', () => {
    assert.deepEqual(inPage('<label for="who">Who</label><p>x</p><input id="who" type="text" placeholder="a name"><label>Keep <input type="checkbox" name="keep"></label>'
      + '<label>Kind</label> <select><option>One</option></select><p>y</p><textarea></textarea>'),
    ['input:text #who Who | placeholder: a name', 'input:checkbox [name=keep] Keep', 'select Kind', 'textarea']);
  });

  it('leaves out what nobody sees', () => {
    assert.deepEqual(inPage('<!-- <button>Old</button> --><input type="hidden" name="t"><style>button { x: "<button>" }</style>'), []);
  });

  it('names a control without words by its title, and else by its class or variable', () => {
    assert.deepEqual(inPage('<button title="Shut it" class="x">×</button><button class="x icon">&times;</button>'), ['button × | title: Shut it', 'button [.x .icon] &times;']);
    assert.deepEqual(inScript("const ui = {}; ui.shut = doc.createElement('button');"), ['button [ui.shut]']);
  });

  it('reads markup in a script across its values, pieces and comments', () => {
    assert.deepEqual(inScript("const a = `<button id=\"${id}Close\" data-x=\"${x}\">${on ? 'Hide' : `Show ${{ n }.n}`} it</button>`; // don't\n"
      + "const b = '<button' + ' id=\"a\">' + 'It\\'s \\u0041' + '</button>'; c.replace(/[`'\"/]/g, '');"),
    ['button #…Close … Hide… Show … it', "button #a It's A"]);
  });

  it('finds what a script makes piece by piece, with what it sets on it', () => {
    assert.deepEqual(inScript("const save = document.createElement('button'); save.id = 'save'; save.textContent = busy ? 'Saving…' : 'Save';\n"
      + "save.setAttribute('aria-label', 'Save it'); const find = el(doc, 'input', { type: 'search' }); find.placeholder = 'Find'; el('button', { id: 'late', text: 'Late' }, 'er');\n"
      + "save.closest('button'); save = other; save.title = 'Not this one';"),
    ['button #save Saving… Save | aria-label: Save it', 'input:search placeholder: Find', 'button #late Late / er']);
  });

  it('finds a screen that a script makes, and the choices of a list', () => {
    assert.deepEqual(inScript("box.setAttribute('role', 'dialog'); box.id = 'helpDrawer'; const TABS = [{ key: 'a', label: 'Alpha' }, { key: k, label: 'Beta' }, { id: 'c', name: 'C' }];"),
      ['screen:dialog (made in code)', 'screen #helpDrawer', 'choice [a] Alpha']);
  });

  it('finds a control whatever its element is made with, and as one of two elements', () => {
    assert.deepEqual(inScript("const next = make(owner, 'button', 'x-next', 'Next'); add(doc, pick ? 'button' : 'div', { type: 'button' }, 'Pick'); node.setAttribute('role', 'button'); f(a.b, 'button');"),
      ['button x-next / Next', 'button Pick']);
  });

  it('marks words that come at run time, and reads those of a constant or a table', () => {
    assert.deepEqual(inScript("const ID = 'go'; const NAMES = { a: 'One', b: 'Two' }; const a = el(doc, 'button', { id: ID }, NAMES[k]); const b = el(doc, 'button', { 'aria-label': name }, null);"),
      ['button #go One… Two', 'button [b] aria-label: …']);
  });

  it('reads the words that a script puts inside a control', () => {
    assert.deepEqual(inScript("const row = document.createElement('label'); const box = document.createElement('input'); row.appendChild(box); const text = document.createElement('span');\n"
      + "text.textContent = 'Keep it'; row.append(text, document.createTextNode(' for now')); const other = document.createElement('label'); other.appendChild(document.createTextNode(name));"),
    ['label Keep it / for now', 'input [box]', 'label [other] …']);
  });

  it('finds a choice by any name it has, and by whether it can be used', () => {
    assert.deepEqual(inScript("const c = [{ v: 'cut', label: 'Cut' }, { optionsKey: 'skip', label: 'Skip' }, { label: 'Stop', disabled: true }, { label: 'Ask', run: () => ask() }, { label: 'Fine', tone: 'ok' }, { label: '', v: 'x' }];"),
      ['choice [cut] Cut', 'choice [skip] Skip', 'choice Stop', 'choice Ask']);
  });

  it('finds the words that are handed to a function that makes a control of them', () => {
    const own = "function tab(key, label) { return `<button data-k=\"${key}\">${label}</button>`; } const field = (label) => el(doc, 'input', { 'aria-label': label });";
    assert.deepEqual(inScript(`${own} tab('one', 'First'); tab(k, busy ? 'Wait' : 'Go'); field('Name'); tab(k, l); tab({ a: 'No' }, () => 'No');`).filter((c) => c.includes('(')),
      ['tab(one, First)', 'tab(Wait… Go)', 'field(Name)']);
    assert.deepEqual(inScript("function note(text) { return `<p>${text}</p><button>Shut</button>`; } note('Saved');"), ['button Shut']);
  });

  it('follows a word that one function hands on to another, also when the two call each other', () => {
    const own = 'const save = (text) => tab(text); function tab(label) { if (off) save(label); return `<button>${label}</button>`; } function log(text) { tab(name); }';
    assert.deepEqual(inScript(`${own} save('Keep'); log('Kept'); save(node.getAttribute('data-x'));`), ['button …', 'save(Keep)']);
  });

  it('finds them in a call from another script, unless a function of that name makes no control', () => {
    const files = [{ file: 'a.js', text: "function tab(label) { return `<button>${label}</button>`; }" }, { file: 'b.js', text: "tab('First');" }];
    assert.deepEqual(controlsIn(files), ['a.js: button …', 'b.js: tab(First)']);
    assert.deepEqual(controlsIn([...files, { file: 'c.js', text: 'function tab(text) { return text; }' }]), ['a.js: button …']);
    assert.deepEqual(controlsIn([files[0], { file: 'b.js', text: "function tab(text) { return text; } tab('First');" }]), ['a.js: button …']);
  });

  it('finds the names in a list that a script makes controls of', () => {
    assert.deepEqual(inScript("const ROLES = Object.freeze(['Lead', 'Builder']); ROLES.map((r) => `<button>${r}</button>`); ['All', ...tags].forEach((t) => { el('button', t); });\n"
      + "for (const m of ['On', 'Off']) { el('button', m); } ROLES.map((r) => r.length); a['x'].map((r) => el('button', r));").filter((c) => !c.startsWith('button')),
    ['ROLES[Lead, Builder]', '[All, …]', '[On, Off]']);
  });

  it('reads a script inside a page', () => {
    assert.deepEqual(inPage("<button>One</button><script>x.innerHTML = '<button>Two</button>';</script>"), ['button One', 'button Two']);
  });

  it('refuses a script it cannot read to its end', () => {
    for (const text of ["a = 'x", 'a = `x', 'a = `x ${b', 'a = /x']) assert.throws(() => inScript(text), UnreadableInput, text);
  });
});

describe('the comparison of the screens with their index and the help (#4409)', () => {
  const PAGE = '<div role="dialog" id="askModal" aria-label="Ask"><button id="go">Go</button><button>Again</button></div>';
  const SCRIPT = "x.innerHTML = '<button>Again</button><button>Again</button>'; y = el('button', 'More');";
  const HELP = '# A\n\n## Asking\n\n**Ask** opens the question. **Repeat** asks it again.\n\n## Other\n\nRepeat after me.\n';
  const ASK = { 'public/a.html': ['screen:dialog #askModal Ask', 'button #go Go', 'button Again'] };
  const REPEAT = { 'public/a.js': ['button Again', 'button Again', 'button More'] };

  /** One screen of the index, with a line that fits its controls unless another is given. */
  function screen(title, controls, reason, over = {}) {
    const lines = Object.entries(controls).flatMap(([file, list]) => list.map((control) => `${file}: ${control}`)).sort();
    const digest = crypto.createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 12);
    return { title, help: 'help-a#asking', checked: `${digest}: ${reason}`, controls, ...over };
  }
  const ask = (over) => screen('Ask', ASK, 'the question and both buttons are explained', over);
  const repeat = (over) => screen('Repeat', REPEAT, 'asking again belongs to the question', over);

  /** The findings as text, for the given changes to what agrees. */
  const differ = ({ page = PAGE, script = SCRIPT, screens = [ask(), repeat()], help = HELP } = {}) => checkScreenDocs({
    files: [{ file: 'public/a.html', text: page }, { file: 'public/a.js', text: script }], index: { schema: 'tc.ui-surfaces/v1', screens }, manual: { 'help-a': help }
  }).map(({ kind, what }) => `${kind}: ${what}`);

  it('finds nothing when they agree, in whatever order the controls are listed', () => {
    assert.deepEqual(differ(), []);
    assert.deepEqual(differ({ screens: [repeat(), ask({ controls: { 'public/a.html': [...ASK['public/a.html']].reverse() } })] }), []);
  });

  it('finds a new control, a removed one and one more of the same', () => {
    assert.deepEqual(differ({ page: `${PAGE}<select id="kind"></select>` }), ['missing-control: public/a.html: select #kind']);
    assert.deepEqual(differ({ page: PAGE.replace('<button id="go">Go</button>', '') }), ['stale-control: public/a.html: button #go Go']);
    assert.deepEqual(differ({ script: SCRIPT.replace("</button>'", "</button><button>Again</button>'") }), ['missing-control: public/a.js: button Again']);
    assert.deepEqual(differ({ script: SCRIPT.replace('<button>Again</button>', '') }), ['stale-control: public/a.js: button Again']);
  });

  it('finds another name, other words and one put in the place of another', () => {
    assert.deepEqual(differ({ page: PAGE.replace('"go"', '"run"') }), ['missing-control: public/a.html: button #run Go', 'stale-control: public/a.html: button #go Go']);
    assert.deepEqual(differ({ page: PAGE.replace('Go<', 'Run<') }), ['missing-control: public/a.html: button #go Run', 'stale-control: public/a.html: button #go Go']);
    assert.deepEqual(differ({ page: PAGE.replace('<button>Again</button>', '<textarea></textarea>') }), ['missing-control: public/a.html: textarea', 'stale-control: public/a.html: button Again']);
    assert.deepEqual(differ({ script: SCRIPT.replace("'More'", "'Less'") }), ['missing-control: public/a.js: button Less', 'stale-control: public/a.js: button More']);
    assert.deepEqual(differ({ page: PAGE.replace('"Ask"', '"Question"') }),
      ['missing-control: public/a.html: screen:dialog #askModal Question', 'stale-control: public/a.html: screen:dialog #askModal Ask']);
  });

  it('finds other words on a screen whose id is the same', () => {
    const more = '<div role="tab" id="reports">Reports</div><div role="dialog" aria-labelledby="t1"></div><h2 id="t1">Opening</h2><dialog id="sure"><h3>Sure?</h3></dialog>';
    const controls = { 'public/a.html': [...ASK['public/a.html'], 'screen:tab #reports Reports', 'screen:dialog Opening', 'screen:dialog #sure Sure?'] };
    const against = (page, script = SCRIPT) => differ({ page: PAGE + page, script, screens: [screen('Ask', controls, 'the question and both buttons are explained'), repeat()] });
    assert.deepEqual(against(more), []);
    for (const [was, is, before, after] of [
      ['>Reports<', '>History<', 'tab #reports Reports', 'tab #reports History'], ['>Opening<', '>Closing<', 'dialog Opening', 'dialog Closing'], ['>Sure?<', '>Certain?<', 'dialog #sure Sure?', 'dialog #sure Certain?']
    ]) assert.deepEqual(against(more.replace(was, is)), [`missing-control: public/a.html: screen:${after}`, `stale-control: public/a.html: screen:${before}`]);
    assert.deepEqual(against(more, `${SCRIPT} document.getElementById('t1').textContent = 'Closing';`),
      ['missing-control: public/a.html: screen:dialog Opening / Closing', 'stale-control: public/a.html: screen:dialog Opening']);
    assert.deepEqual(against(`${more}<dialog><p>New</p></dialog>`), ['missing-control: public/a.html: screen:dialog (made in code)']);
  });

  it('finds each of these changes where a function, a table or a list gives a control its words', () => {
    const sources = {
      "tab('one', 'First');": ["tab('two', 'Second');", 'tab(one, First)', 'tab(two, Second)'],
      "tab(k, 'Third');": ["tab(k, 'Fourth');", 'tab(Third)', 'tab(Fourth)'],
      "make(owner, 'button', 'x', 'Next');": ["make(owner, 'button', 'x', 'Back');", 'button x / Next', 'button x / Back'],
      "c = { v: 'cut', label: 'Cut' };": ["c = { v: 'hold', label: 'Hold' };", 'choice [cut] Cut', 'choice [hold] Hold'],
      "d = { label: 'Stop', disabled: on };": ["d = { label: 'Halt', disabled: on };", 'choice Stop', 'choice Halt'],
      "['On', 'Off'].map((m) => tab(m, m) + `<button>${m}</button>`);": ["['On', 'Out'].map((m) => tab(m, m) + `<button>${m}</button>`);", '[On, Off]', '[On, Out]'],
      "l = el('label'); l.append(document.createTextNode('Keep'));": ["l = el('label'); l.append(document.createTextNode('Drop'));", 'label Keep', 'label Drop']
    };
    const maker = 'function tab(key, label) { return `<button data-k="${key}">${label}</button>`; }\n';
    const all = Object.keys(sources);
    const script = maker + all.join('\n');
    const found = controlsIn([{ file: 'public/a.js', text: script }]).map((line) => line.replace('public/a.js: ', ''));
    const against = (changed) => differ({ script: changed, screens: [ask(), screen('Repeat', { 'public/a.js': found }, 'asking again belongs to the question')] });
    assert.deepEqual(against(script), []);
    for (const [source, [other, was, is]] of Object.entries(sources)) {
      assert.deepEqual(against(script.replace(source, other)), [`missing-control: public/a.js: ${is}`, `stale-control: public/a.js: ${was}`], `another in place of ${source}`);
    }
    for (const source of all.slice(0, 5)) {
      const [other, was, is] = sources[source];
      assert.deepEqual(against(`${script}\n${other}`), [`missing-control: public/a.js: ${is}`], `one more beside ${source}`);
      assert.deepEqual(against(script.replace(source, '')), [`stale-control: public/a.js: ${was}`], `without ${source}`);
    }
  });

  it('finds a line that was written for other controls', () => {
    const controls = { 'public/a.html': [...ASK['public/a.html'], 'select #kind'] };
    const [digest] = screen('Ask', controls, '').checked.split(':');
    assert.deepEqual(differ({ page: `${PAGE}<select id="kind"></select>`, screens: [ask({ controls }), repeat()] }), [`outdated-check: Ask: its controls are ${digest} now`]);
  });

  it('finds a reason that is empty, general or copied', () => {
    for (const reason of ['', 'no change needed', 'Checked: the help still looks fine, no update necessary.', 'button button button button']) {
      assert.deepEqual(differ({ screens: [screen('Ask', ASK, reason), repeat()] }), ['general-reason: Ask'], reason);
    }
    assert.deepEqual(differ({ screens: [ask(), screen('Repeat', REPEAT, 'the question and both buttons are explained')] }), ['repeated-text: Repeat and Ask']);
  });

  it('finds help that is not there or does not name the screen', () => {
    assert.deepEqual(differ({ screens: [ask({ help: 'help-a#gone' }), repeat({ help: 'help-b#asking' })] }), ['missing-section: Ask: help-a#gone', 'missing-section: Repeat: help-b#asking']);
    assert.deepEqual(differ({ screens: [ask(), repeat({ help: 'help-a#other' })] }), ['screen-not-named-in-help: Repeat: help-a#other']);
  });

  it('finds two screens with one title', () => {
    assert.deepEqual(differ({ screens: [ask(), repeat({ title: 'Ask' })] }), ['repeated-screen: Ask']);
  });

  it('refuses an index without its shape, and pages without a control', () => {
    for (const over of [{ title: ' ' }, { help: 'help-a' }, { checked: null }, { controls: null }, { controls: {} }, { controls: { 'public/a.html': [] } }, { controls: { 'public/a.html': [''] } }]) {
      assert.throws(() => differ({ screens: [ask(over), repeat()] }), UnreadableInput, JSON.stringify(over));
    }
    for (const screens of [[], null]) assert.throws(() => differ({ screens }), UnreadableInput);
    assert.throws(() => differ({ page: '', script: '' }), UnreadableInput);
    assert.throws(() => checkScreenDocs({ files: [{ file: 'a.html', text: PAGE }], index: { schema: 'other', screens: [ask()] }, manual: {} }), UnreadableInput);
  });
});
