'use strict';

/*
 * Reading the two ends of an append-only `.jsonl` session record (#4035).
 *
 * An engine adds one line per event, so the record of a long session grows past
 * a hundred megabytes. What TangleClaw wants from it sits at the ends: whose
 * record it is, in the first lines; what is true now, in the last ones. Reading
 * one such file whole held the server's only thread for half a second, and
 * reading a fleet's held it for half a minute.
 *
 * Both functions start with 64 KB and go on only while the caller needs more,
 * up to 4 MB, so what they cost does not grow with the session.
 */

const fs = require('node:fs');

/** How much a first look reads. */
const FIRST_BYTES = 64 * 1024;

/**
 * Where a look gives up. In a month of real records, the last mention of a
 * model was at most 0.5 MB from the end for Claude and 2.9 MB for Codex.
 */
const MAX_BYTES = 4 * 1024 * 1024;

const NEWLINE = 0x0a;

/**
 * Read `length` bytes at `position`. Fewer come back only when the file ends first.
 * @param {number} fd
 * @param {number} position
 * @param {number} length
 * @returns {Buffer}
 */
function _readRange(fd, position, length) {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const n = fs.readSync(fd, bytes, filled, length - filled, position + filled);
    if (n === 0) break;
    filled += n;
  }
  return bytes.subarray(0, filled);
}

/**
 * The records in a run of lines, decoded and parsed one at a time as they are
 * asked for, so a caller that needs three lines does not pay for the rest. A
 * line that is not a JSON object is skipped: the last one often is not yet,
 * while the engine is still writing it.
 * @param {Buffer} lines
 * @yields {object}
 */
function* _records(lines) {
  let at = 0;
  while (at < lines.length) {
    const newline = lines.indexOf(NEWLINE, at);
    const end = newline === -1 ? lines.length : newline;
    let record = null;
    try {
      record = JSON.parse(lines.toString('utf8', at, end));
    } catch { /* blank, or cut short */ }
    if (record && typeof record === 'object') yield record;
    at = end + 1;
  }
}

/**
 * Open `filePath`, hand it to `read`, and close it. A file that is gone or
 * cannot be read answers `fallback`: a record nobody can open says nothing.
 * @template T
 * @param {string} filePath
 * @param {(fd: number) => T} read
 * @param {T} fallback
 * @returns {T}
 */
function _withFile(filePath, read, fallback) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    return read(fd);
  } catch (err) {
    if (!err || typeof err.code !== 'string') throw err; // a mistake in here, not a file system answer
    return fallback;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Hand a file's records to `visit`, oldest first, until it answers `true`, the
 * file ends, or 4 MB have been read.
 * @param {string} filePath
 * @param {(record: object) => boolean} visit - Answers `true` once it has what it came for.
 * @returns {void}
 */
function scanFromStart(filePath, visit) {
  _withFile(filePath, (fd) => {
    let at = 0;
    let unfinished = Buffer.alloc(0); // the start of a line whose end has not been read yet
    for (let upTo = FIRST_BYTES; upTo <= MAX_BYTES; upTo *= 2) {
      const fresh = _readRange(fd, at, upTo - at);
      const atEnd = fresh.length < upTo - at;
      const seen = Buffer.concat([unfinished, fresh]);
      const cut = atEnd ? seen.length : seen.lastIndexOf(NEWLINE) + 1;
      for (const record of _records(seen.subarray(0, cut))) {
        if (visit(record)) return;
      }
      if (atEnd) return;
      unfinished = seen.subarray(cut);
      at = upTo;
    }
  }, undefined);
}

/**
 * A file's newest records, in the order they were written. Reads back from the
 * end until `enough` is satisfied, the start is reached, or 4 MB have been read.
 * @param {string} filePath
 * @param {(records: object[]) => boolean} enough - Asked after each step, with every record read so far.
 * @returns {{records: object[], whole: boolean}} `whole` is `true` when these are all the records in the file.
 */
function readFromEnd(filePath, enough) {
  return _withFile(filePath, (fd) => {
    const size = fs.fstatSync(fd).size;
    let records = [];
    let from = size;
    let unfinished = Buffer.alloc(0); // the end of a line whose start has not been read yet
    for (let back = FIRST_BYTES; ; back *= 2) {
      const start = Math.max(0, size - back);
      const seen = Buffer.concat([_readRange(fd, start, from - start), unfinished]);
      // A step that starts inside the file starts inside a line; that line waits for the next step.
      const cut = start === 0 ? 0 : seen.indexOf(NEWLINE) + 1;
      if (start === 0 || cut > 0) records = [..._records(seen.subarray(cut))].concat(records);
      if (start === 0) return { records, whole: true };
      if (back >= MAX_BYTES || enough(records)) return { records, whole: false };
      unfinished = cut > 0 ? seen.subarray(0, cut) : seen;
      from = start;
    }
  }, { records: [], whole: false });
}

module.exports = { scanFromStart, readFromEnd, FIRST_BYTES, MAX_BYTES };
