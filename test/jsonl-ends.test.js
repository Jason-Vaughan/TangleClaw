'use strict';

/*
 * `lib/jsonl-ends.js` (#4035): the first and the last records of a file that
 * grows all day, without reading what lies between them.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scanFromStart, readFromEnd, FIRST_BYTES, MAX_BYTES } = require('../lib/jsonl-ends');

let dir;
let bytesRead;
const realReadSync = fs.readSync;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-jsonl-ends-'));
  bytesRead = 0;
  fs.readSync = (...args) => {
    const n = realReadSync(...args);
    bytesRead += n;
    return n;
  };
});

afterEach(() => {
  fs.readSync = realReadSync;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Write `text` to a new file and return its path. */
function fileOf(text) {
  const file = path.join(dir, 'records.jsonl');
  fs.writeFileSync(file, text);
  return file;
}

/** One line per record, each ending in a newline. */
function linesOf(records) {
  return records.map((record) => `${JSON.stringify(record)}\n`).join('');
}

/** Numbered records of about `bytes` each. */
function numbered(count, bytes) {
  return Array.from({ length: count }, (_, i) => ({ i, pad: 'x'.repeat(bytes) }));
}

/** Every record `scanFromStart` hands out when nothing stops it. */
function allFromStart(file) {
  const seen = [];
  scanFromStart(file, (record) => {
    seen.push(record);
    return false;
  });
  return seen;
}

describe('scanFromStart', () => {
  it('hands out records oldest first and stops at the one that is enough', () => {
    const file = fileOf(linesOf(numbered(5000, 1000)));
    const seen = [];
    scanFromStart(file, (record) => {
      seen.push(record.i);
      return record.i === 2;
    });
    assert.deepEqual(seen, [0, 1, 2]);
    assert.equal(bytesRead, FIRST_BYTES, 'five megabytes of records, one 64 KB read');
  });

  it('goes on past the first 64 KB while the caller needs more', () => {
    const file = fileOf(linesOf([{ i: 0, pad: 'x'.repeat(200 * 1024) }, { i: 1, cwd: '/project' }]));
    let cwd = null;
    scanFromStart(file, (record) => {
      cwd = record.cwd || null;
      return cwd !== null;
    });
    assert.equal(cwd, '/project');
  });

  it('gives up after 4 MB', () => {
    const file = fileOf(linesOf(numbered(6000, 1000)));
    const seen = allFromStart(file);
    assert.ok(seen.length > 4000 && seen.length < 4200, `4 MB of about 6: ${seen.length} records`);
    assert.equal(bytesRead, MAX_BYTES);
  });

  it('lets a mistake in the caller be seen, and closes the file', () => {
    const file = fileOf(linesOf([{ i: 0 }]));
    let closed = 0;
    const realClose = fs.closeSync;
    fs.closeSync = (fd) => {
      closed += 1;
      return realClose(fd);
    };
    try {
      assert.throws(() => scanFromStart(file, () => { throw new TypeError('a mistake'); }), /a mistake/);
    } finally {
      fs.closeSync = realClose;
    }
    assert.equal(closed, 1);
  });
});

describe('readFromEnd', () => {
  it('returns the newest records in the order they were written, from one 64 KB read', () => {
    const file = fileOf(linesOf(numbered(5000, 1000)));
    const { records, whole } = readFromEnd(file, (seen) => seen.length > 0);
    assert.equal(whole, false);
    assert.equal(records.at(-1).i, 4999);
    assert.deepEqual(records.map((record) => record.i), records.map((_, k) => 5000 - records.length + k), 'no record missing or out of order');
    assert.equal(bytesRead, FIRST_BYTES);
  });

  it('doubles back until it has enough, reading no byte twice', () => {
    const file = fileOf(linesOf(numbered(2000, 1000)));
    const { records } = readFromEnd(file, (seen) => seen[0].i <= 1700);
    assert.ok(records[0].i <= 1700 && records.at(-1).i === 1999);
    assert.equal(bytesRead, 8 * FIRST_BYTES, '300 KB back is within the fourth step');
  });

  it('says so when it has read the whole file', () => {
    const file = fileOf(linesOf(numbered(3, 10)));
    assert.deepEqual(readFromEnd(file, () => false), { records: numbered(3, 10), whole: true });
  });

  it('gives up after 4 MB', () => {
    const file = fileOf(linesOf(numbered(6000, 1000)));
    const { records, whole } = readFromEnd(file, () => false);
    assert.equal(whole, false);
    assert.equal(records.at(-1).i, 5999);
    assert.equal(bytesRead, MAX_BYTES);
  });

  it('finds the last record behind one longer than a step', () => {
    const file = fileOf(linesOf([{ i: 0 }, { i: 1, pad: 'x'.repeat(300 * 1024) }]));
    assert.deepEqual(readFromEnd(file, (seen) => seen.length > 0).records.map((record) => record.i), [0, 1]);
  });

  it('leaves out the line still being written', () => {
    const file = fileOf(`${linesOf([{ i: 0 }, { i: 1 }])}{"i":2,"pa`);
    assert.deepEqual(readFromEnd(file, () => false).records, [{ i: 0 }, { i: 1 }]);
  });
});

describe('both ends', () => {
  it('answer nothing for a file that is not there or is a folder', () => {
    for (const nothing of [path.join(dir, 'gone.jsonl'), dir]) {
      assert.deepEqual(allFromStart(nothing), []);
      assert.deepEqual(readFromEnd(nothing, () => false), { records: [], whole: false });
    }
  });

  it('agree with a plain read of the whole file, whatever its lines look like', () => {
    let seed = 7;
    const upTo = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 25; round += 1) {
      const lines = Array.from({ length: upTo(300) }, (_, i) => {
        const kind = upTo(20);
        if (kind < 3) return ['not json', '', 'null'][kind];
        return JSON.stringify({ i, text: 'żółć€😀'.repeat(upTo(kind === 3 ? 9000 : 60)) });
      });
      const file = fileOf(lines.join('\n') + ['', '\n', '\n{"cut":'][upTo(3)]);
      const plain = lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
      assert.deepEqual(allFromStart(file), plain);
      assert.deepEqual(readFromEnd(file, () => false), { records: plain, whole: true });
      const newest = readFromEnd(file, () => true).records;
      assert.deepEqual(newest, plain.slice(plain.length - newest.length));
    }
  });
});
