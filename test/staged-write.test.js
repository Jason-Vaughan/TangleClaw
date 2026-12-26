'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeAtomic } = require('../lib/staged-write');

describe('writeAtomic', () => {
  let dir;
  let file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-staged-write-'));
    file = path.join(dir, 'out.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mode = (name) => fs.statSync(path.join(dir, name)).mode & 0o777;

  it('gives a file the permissions a plain write gives, when the caller names none', () => {
    fs.writeFileSync(path.join(dir, 'plain'), 'x');
    writeAtomic(file, 'one', '.stage-');
    assert.equal(mode('out.json'), mode('plain'));
    writeAtomic(file, Buffer.from([0xff, 0x00]), '.stage-');
    assert.deepEqual(fs.readFileSync(file), Buffer.from([0xff, 0x00]), 'a Buffer is written as it is');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['out.json', 'plain'], 'and nothing is left beside it');
  });

  it('never has a file that is for its owner alone open to others, not even before the rename (#4265)', (t) => {
    fs.writeFileSync(file, 'old', { mode: 0o644 });
    const seen = [];
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => { seen.push(mode(path.basename(from))); return rename(from, to); });
    writeAtomic(file, 'secret', '.stage-', { mode: 0o600 });
    assert.deepEqual(seen, [0o600]);
    assert.equal(mode('out.json'), 0o600);
    assert.equal(fs.readFileSync(file, 'utf8'), 'secret');
  });

  it('keeps the old file whole and leaves no staging file when the rename fails, with a mode or without', (t) => {
    fs.writeFileSync(file, 'old');
    t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('no'), { code: 'EXDEV' }); });
    for (const options of [undefined, { mode: 0o600 }]) {
      assert.throws(() => writeAtomic(file, 'new', '.stage-', options), { code: 'EXDEV' });
      assert.equal(fs.readFileSync(file, 'utf8'), 'old');
      assert.deepEqual(fs.readdirSync(dir), ['out.json']);
    }
  });
});
