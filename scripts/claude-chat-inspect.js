#!/usr/bin/env node
// Shows what Scry finds in the Claude app's cache on this Mac, without
// printing the text of any chat (unless --titles). Use it when chats do not
// show up in claude-chat-local:
//
//   node scripts/claude-chat-inspect.js [--titles] [--dir <Claude app data folder>]
//
// It prints the IndexedDB folders, how many records it read and decoded, the
// shapes (key names only) of the decoded values, and the conversations it
// found.
'use strict';
const os = require('os');
const path = require('path');
const leveldb = require('../lib/leveldb');
const chat = require('../lib/claude-chat');

const args = process.argv.slice(2);
const titles = args.includes('--titles');
const dirArg = args.indexOf('--dir');
const dir = dirArg >= 0 ? args[dirArg + 1] : chat.appDir(os.homedir(), process.env);

console.log(`Claude app data: ${dir}`);
const roots = chat.idbRoots(dir);
if (!roots.length) {
  console.log('No claude.ai IndexedDB folder found (IndexedDB/*claude.ai*.indexeddb.leveldb).');
  process.exit(0);
}

const shapes = new Map();
const shapeOf = (v, depth = 0) => {
  if (Array.isArray(v)) return depth > 2 ? '[…]' : `[${v.length ? shapeOf(v[0], depth + 1) : ''}]`;
  if (v instanceof Map) return 'Map';
  if (v && typeof v === 'object') return depth > 2 ? '{…}' : `{${Object.keys(v).slice(0, 12).map((k) => `${k}:${shapeOf(v[k], depth + 1)}`).join(',')}}`;
  return typeof v;
};

for (const r of roots) {
  console.log(`\n${r.leveldb}`);
  const errors = [];
  const records = leveldb.readDb(r.leveldb, { onError: (f, e) => errors.push(`${path.basename(f)}: ${e.message}`) });
  let decoded = 0;
  let wrappedInBlob = 0;
  for (const { value } of records) {
    const s = value.indexOf(0xff);
    if (s >= 0 && s <= 10 && value[s + 1] === 0x11 && value[s + 2] === 0x01) wrappedInBlob++;
    for (const v of chat.decodeValue(value)) {
      decoded++;
      const k = shapeOf(v).slice(0, 300);
      shapes.set(k, (shapes.get(k) || 0) + 1);
    }
  }
  console.log(`  records: ${records.length}, decoded: ${decoded}, values in blob files: ${wrappedInBlob}`);
  for (const e of errors) console.log(`  unreadable: ${e}`);
}

console.log('\nValue shapes (most common first):');
for (const [k, n] of [...shapes].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`  ${n} × ${k}`);

const values = chat.readValues(roots);
const arrays = chat.findMessageArrays(values);
const convs = chat.findConversations(values);
console.log(`\nMessage arrays: ${arrays.length}. Conversations: ${convs.length}.`);
for (const c of convs.slice(0, 50)) {
  const name = titles ? ` ${JSON.stringify(c.name || '')}` : '';
  console.log(`  ${c.uuid}${name}: ${c.messages.length} messages, model ${c.model || '?'}, updated ${c.updatedAt || '?'}`);
}
