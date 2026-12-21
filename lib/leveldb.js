// A read-only LevelDB reader, enough to read the IndexedDB folders that
// Chromium (and so Electron apps) keep: <origin>.indexeddb.leveldb/ with its
// write-ahead logs (*.log) and tables (*.ldb, *.sst). It reads every file in
// the folder and keeps, for each key, the record with the highest sequence
// number. Deleted keys are dropped. It needs no lock: the app that owns the
// database can keep running. A record that the app is still writing at the
// end of a log is skipped.
//
// Formats: https://github.com/google/leveldb/blob/main/doc/log_format.md and
// https://github.com/google/leveldb/blob/main/doc/table_format.md
'use strict';
const fs = require('fs');
const path = require('path');
const snappy = require('./snappy');

const BLOCK = 32768;
const TABLE_MAGIC = Buffer.from('57fb808b247547db', 'hex');

function varint(buf, pos) {
  let n = 0;
  let shift = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error('leveldb: truncated varint');
    const b = buf[pos++];
    n += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) return [n, pos];
    shift += 7;
    if (shift > 63) throw new Error('leveldb: bad varint');
  }
}

const u64 = (buf, pos) => buf.readUInt32LE(pos) + buf.readUInt32LE(pos + 4) * 2 ** 32;

// ---------- logs ----------

// The write batches in a log file, as Buffers.
function logBatches(buf) {
  const out = [];
  let parts = null;
  for (let blockStart = 0; blockStart < buf.length; blockStart += BLOCK) {
    let pos = blockStart;
    const end = Math.min(blockStart + BLOCK, buf.length);
    while (pos + 7 <= end) {
      const len = buf.readUInt16LE(pos + 4);
      const type = buf[pos + 6];
      if (type === 0 && len === 0) break; // preallocated zeros
      if (pos + 7 + len > end) break; // cut short: the app is writing it
      const data = buf.subarray(pos + 7, pos + 7 + len);
      pos += 7 + len;
      if (type === 1) { out.push(data); parts = null; } // FULL
      else if (type === 2) parts = [data]; // FIRST
      else if (type === 3) { if (parts) parts.push(data); } // MIDDLE
      else if (type === 4) { if (parts) { parts.push(data); out.push(Buffer.concat(parts)); } parts = null; } // LAST
    }
  }
  return out;
}

// Calls put(key, value, seq) and del(key, seq) for each record of a batch.
function readBatch(batch, put, del) {
  if (batch.length < 12) return;
  const seq0 = u64(batch, 0);
  const count = batch.readUInt32LE(8);
  let pos = 12;
  for (let i = 0; i < count && pos < batch.length; i++) {
    const tag = batch[pos++];
    let klen;
    [klen, pos] = varint(batch, pos);
    const key = batch.subarray(pos, pos + klen);
    pos += klen;
    if (tag === 1) {
      let vlen;
      [vlen, pos] = varint(batch, pos);
      put(key, batch.subarray(pos, pos + vlen), seq0 + i);
      pos += vlen;
    } else if (tag === 0) {
      del(key, seq0 + i);
    } else {
      return;
    }
  }
}

// ---------- tables ----------

function readHandle(buf, pos) {
  const [offset, p1] = varint(buf, pos);
  const [size, p2] = varint(buf, p1);
  return [{ offset, size }, p2];
}

// The contents of a block, uncompressed.
function readBlock(file, { offset, size }) {
  if (offset + size + 5 > file.length) throw new Error('leveldb: block out of range');
  const raw = file.subarray(offset, offset + size);
  const type = file[offset + size];
  if (type === 0) return raw;
  if (type === 1) return snappy.uncompress(raw);
  throw new Error(`leveldb: compression ${type} is not supported`);
}

// The entries of a block, as [key, value] (keys are the full keys).
function blockEntries(block) {
  const out = [];
  if (block.length < 4) return out;
  const restarts = block.readUInt32LE(block.length - 4);
  const end = block.length - 4 - 4 * restarts;
  let pos = 0;
  let prev = Buffer.alloc(0);
  while (pos < end) {
    let shared; let nonShared; let vlen;
    [shared, pos] = varint(block, pos);
    [nonShared, pos] = varint(block, pos);
    [vlen, pos] = varint(block, pos);
    const key = Buffer.concat([prev.subarray(0, shared), block.subarray(pos, pos + nonShared)]);
    pos += nonShared;
    out.push([key, block.subarray(pos, pos + vlen)]);
    pos += vlen;
    prev = key;
  }
  return out;
}

// Calls put/del for each record of a table file. The keys in a table are
// internal keys: the user key, then 8 bytes of (sequence << 8 | type).
function readTable(file, put, del) {
  if (file.length < 48 || !file.subarray(file.length - 8).equals(TABLE_MAGIC)) throw new Error('leveldb: not a table');
  const footer = file.subarray(file.length - 48);
  const [, p] = readHandle(footer, 0); // metaindex
  const [index] = readHandle(footer, p);
  for (const [, handleBuf] of blockEntries(readBlock(file, index))) {
    const [handle] = readHandle(handleBuf, 0);
    let entries;
    try { entries = blockEntries(readBlock(file, handle)); } catch (_) { continue; }
    for (const [ikey, value] of entries) {
      if (ikey.length < 8) continue;
      const tag = u64(ikey, ikey.length - 8);
      const type = tag % 256;
      const seq = Math.floor(tag / 256);
      const key = ikey.subarray(0, ikey.length - 8);
      if (type === 1) put(key, value, seq);
      else if (type === 0) del(key, seq);
    }
  }
}

// ---------- a whole folder ----------

// The live records of a LevelDB folder: [{ key: Buffer, value: Buffer }].
// Files that cannot be read are skipped. `onError(file, err)` is told.
function readDb(dir, { onError = () => {} } = {}) {
  const latest = new Map(); // key (latin1) -> { key, value, seq } (value null: deleted)
  const put = (key, value, seq) => {
    const k = key.toString('latin1');
    const cur = latest.get(k);
    if (!cur || cur.seq <= seq) latest.set(k, { key: Buffer.from(key), value: Buffer.from(value), seq });
  };
  const del = (key, seq) => {
    const k = key.toString('latin1');
    const cur = latest.get(k);
    if (!cur || cur.seq <= seq) latest.set(k, { key: Buffer.from(key), value: null, seq });
  };
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return []; }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (/\.(ldb|sst)$/.test(name)) readTable(fs.readFileSync(file), put, del);
      else if (/^\d+\.log$/.test(name)) for (const b of logBatches(fs.readFileSync(file))) readBatch(b, put, del);
    } catch (err) {
      onError(file, err);
    }
  }
  return [...latest.values()].filter((r) => r.value).map(({ key, value }) => ({ key, value }));
}

module.exports = { readDb, logBatches, readBatch, readTable, blockEntries, varint, BLOCK, TABLE_MAGIC };
