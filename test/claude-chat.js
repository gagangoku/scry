// Claude app chats (lib/claude-chat.js): reading Chromium's IndexedDB
// (LevelDB logs and tables, Snappy, value wrapping, blob files, V8 values),
// finding conversations in the decoded values, writing them as
// claude-chat-local sessions, and listing and searching them.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const v8 = require('v8');
const snappy = require('../lib/snappy');
const leveldb = require('../lib/leveldb');
const { deserialize } = require('../lib/v8-deserialize');
const chat = require('../lib/claude-chat');
const agents = require('../lib/agents');
const { listSessions, readSession, searchJsonl } = require('../lib/core');
const { SearchIndex } = require('../lib/index');
const { SemanticIndex } = require('../lib/semantic');

// ---------- writers for the test data ----------

const varint = (n) => {
  const out = [];
  while (n >= 0x80) { out.push((n % 128) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
};

// Snappy with literals only.
function snappyLiterals(buf) {
  const parts = [varint(buf.length)];
  for (let i = 0; i < buf.length; i += 256) {
    const chunk = buf.subarray(i, i + 256);
    parts.push(Buffer.from([60 << 2, chunk.length - 1]), chunk);
  }
  return Buffer.concat(parts);
}

// A value as Chromium's IndexedDB stores it: record version, Blink header
// (version 21 with a trailer offset), V8 data.
const blink = (obj) => Buffer.concat([Buffer.from([0x01, 0xff, 0x15, 0xfe]), Buffer.alloc(12), v8.serialize(obj)]);
// The same, compressed (FF 11 02 <snappy>).
const compressed = (obj) => Buffer.concat([Buffer.from([0x01, 0xff, 0x11, 0x02]), snappyLiterals(blink(obj).subarray(1))]);

// A write batch.
function batch(seq, records) {
  const head = Buffer.alloc(12);
  head.writeUInt32LE(seq, 0);
  head.writeUInt32LE(records.length, 8);
  const parts = [head];
  for (const [key, value] of records) {
    const k = Buffer.from(key);
    if (value === null) parts.push(Buffer.from([0]), varint(k.length), k);
    else parts.push(Buffer.from([1]), varint(k.length), k, varint(value.length), value);
  }
  return Buffer.concat(parts);
}

// A log file with these batches, split in 32 KB blocks.
function logFile(batches) {
  const out = [];
  let blockLeft = leveldb.BLOCK;
  for (const data of batches) {
    let pos = 0;
    let first = true;
    do {
      if (blockLeft < 7) { out.push(Buffer.alloc(blockLeft)); blockLeft = leveldb.BLOCK; }
      const n = Math.min(data.length - pos, blockLeft - 7);
      const last = pos + n === data.length;
      const type = first && last ? 1 : first ? 2 : last ? 4 : 3;
      const h = Buffer.alloc(7);
      h.writeUInt16LE(n, 4);
      h[6] = type;
      out.push(h, data.subarray(pos, pos + n));
      blockLeft -= 7 + n;
      pos += n;
      first = false;
    } while (pos < data.length);
  }
  return Buffer.concat(out);
}

function block(entries) {
  const parts = entries.map(([k, v]) => Buffer.concat([varint(0), varint(k.length), varint(v.length), k, v]));
  const tail = Buffer.alloc(8);
  tail.writeUInt32LE(0, 0); tail.writeUInt32LE(1, 4); // one restart at 0
  return Buffer.concat([...parts, tail]);
}

// A table file: one data block per record (the second one Snappy-compressed).
function tableFile(records) {
  const parts = [];
  let off = 0;
  const index = [];
  const ikey = (k, seq) => { const t = Buffer.alloc(8); t.writeUInt32LE(seq * 256 + 1, 0); return Buffer.concat([Buffer.from(k), t]); };
  records.forEach(([k, v, seq], i) => {
    const raw = block([[ikey(k, seq), v]]);
    const body = i % 2 ? snappyLiterals(raw) : raw;
    parts.push(body, Buffer.from([i % 2 ? 1 : 0, 0, 0, 0, 0]));
    index.push([ikey(k, seq), Buffer.concat([varint(off), varint(body.length)])]);
    off += body.length + 5;
  });
  const meta = block([]);
  const metaHandle = Buffer.concat([varint(off), varint(meta.length)]);
  parts.push(meta, Buffer.alloc(5)); off += meta.length + 5;
  const idx = block(index);
  const idxHandle = Buffer.concat([varint(off), varint(idx.length)]);
  parts.push(idx, Buffer.alloc(5));
  const footer = Buffer.alloc(48);
  Buffer.concat([metaHandle, idxHandle]).copy(footer);
  leveldb.TABLE_MAGIC.copy(footer, 40);
  parts.push(footer);
  return Buffer.concat(parts);
}

// ---------- the conversations ----------

const msg = (uuid, sender, text, t, parent, extra = {}) => ({
  uuid, sender, index: 0, created_at: `2026-12-0${t}T10:00:00.000Z`, parent_message_uuid: parent,
  content: [{ type: 'text', text }], ...extra,
});

// The claude.ai API shape, with an edited prompt (two branches).
const rateLimit = {
  uuid: 'conv-rate-limit',
  name: 'Cloudflare rate limiting',
  model: 'claude-fable-5-1',
  project: { uuid: 'p1', name: 'Cloudflare WAF Migration' },
  created_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-04T10:00:00.000Z',
  current_leaf_message_uuid: 'm4',
  chat_messages: [
    msg('m1', 'human', 'walk me through cloudflare partial setup', 1, '00000000-0000-4000-8000-000000000000', { attachments: [{ file_name: 'waf.png' }] }),
    msg('m2', 'assistant', 'Old answer on the abandoned branch', 2, 'm1'),
    msg('m3', 'assistant', 'Because you keep DNS at Namecheap, use a CNAME setup', 3, 'm1', {
      content: [
        { type: 'thinking', thinking: 'compare plan tiers' },
        { type: 'tool_use', id: 't1', name: 'web_search', input: { query: 'cloudflare cname setup' } },
        { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'knowledge', title: 'CNAME setup', url: 'https://developers.cloudflare.com/' }] },
        { type: 'text', text: 'Because you keep DNS at Namecheap, use a CNAME setup' },
      ],
    }),
    msg('m4', 'human', 'and the rate limiting rules?', 4, 'm3'),
  ],
};

// A snapshot with no conversation uuid (only messages), split in two copies
// that share a message, one of them cut short while streaming.
const snapA = { kind: 'hub_transcript', model: 'claude-opus-5-5', messages: [msg('h1', 'human', 'zebra crossing poem please', 5), msg('h2', 'assistant', 'Stripes in the', 6, 'h1')] };
const snapB = { kind: 'hub_transcript', model: 'claude-opus-5-5', messages: [msg('h2', 'assistant', 'Stripes in the rain, a zebra waits', 6, 'h1'), msg('h3', 'human', 'shorter', 7, 'h2')] };

// A conversation in a table, and one in a blob file (a large value).
const inTable = { uuid: 'conv-table', name: 'Kubernetes cost', chat_messages: [msg('k1', 'human', 'scad cost breakup for kubernetes', 1), msg('k2', 'assistant', 'Group by namespace', 2, 'k1')] };
const inBlob = { uuid: 'conv-blob', name: 'Big paste', chat_messages: [msg('b1', 'human', `pasted log ${'x'.repeat(5000)} quokka`, 1), msg('b2', 'assistant', 'Seen it', 2, 'b1')] };
const big = { uuid: 'conv-big', name: 'Spans blocks', chat_messages: [msg('g1', 'human', `long ${'y'.repeat(70000)} narwhal`, 1)] };

(async () => {
  // Snappy and the V8 reader on their own.
  assert.strictEqual(snappy.uncompress(Buffer.from([9, 0x08, 0x61, 0x62, 0x63, 0x09, 0x03])).toString(), 'abcabcabc');
  const sample = { a: [1, 'é', { b: null }], d: new Date(5), m: new Map([[1, 2]]), n: -7, big: 2 ** 40, s: '日本' };
  sample.self = sample;
  const back = deserialize(v8.serialize(sample));
  assert.deepStrictEqual(back.a, sample.a);
  assert.strictEqual(back.self, back);
  assert.strictEqual(back.d.getTime(), 5);
  assert.deepStrictEqual([back.n, back.big, back.s], [-7, 2 ** 40, '日本']);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-claude-chat-'));
  const home = path.join(tmp, 'home');
  const appDir = chat.appDir(home, {});
  assert.strictEqual(appDir, path.join(home, 'Library', 'Application Support', 'Claude'));
  const idb = path.join(appDir, 'IndexedDB');
  const db = path.join(idb, 'https_claude.ai_0.indexeddb.leveldb');
  fs.mkdirSync(db, { recursive: true });
  fs.writeFileSync(path.join(db, 'LOCK'), '');
  fs.writeFileSync(path.join(db, 'CURRENT'), 'MANIFEST-000001\n');
  // An old copy of rate-limit (replaced by a later put), metadata, a deleted
  // conversation, the snapshots, and a record that spans log blocks.
  const stale = { ...rateLimit, name: 'stale title', chat_messages: rateLimit.chat_messages.slice(0, 1) };
  fs.writeFileSync(path.join(db, '000003.log'), logFile([
    batch(1, [['\x00\x01\x01\x01rate', blink(stale)], ['\x00\x00\x00\x00meta', Buffer.from('idb-meta')]]),
    batch(3, [['\x00\x01\x01\x01gone', blink({ uuid: 'conv-gone', chat_messages: [msg('x1', 'human', 'deleted chat', 1)] })]]),
    batch(4, [['\x00\x01\x01\x01rate', blink(rateLimit)], ['\x00\x01\x01\x01gone', null]]),
    batch(6, [['\x00\x01\x01\x01snapA', compressed(snapA)], ['\x00\x01\x01\x01snapB', blink(snapB)]]),
    batch(8, [['\x00\x01\x01\x01big', blink(big)]]),
  ]));
  // A log that the app is still writing: its last record is cut short.
  const partial = logFile([batch(20, [['\x00\x01\x01\x01cut', blink({ uuid: 'conv-cut', chat_messages: [msg('c1', 'human', 'cut', 1)] })]])]);
  fs.writeFileSync(path.join(db, '000009.log'), partial.subarray(0, partial.length - 10));
  fs.writeFileSync(path.join(db, '000005.ldb'), tableFile([
    ['\x00\x01\x01\x01table', blink(inTable), 2],
    ['\x00\x01\x01\x01rate', blink({ ...rateLimit, name: 'older in table' }), 2],
  ]));
  const blobDir = path.join(idb, 'https_claude.ai_0.indexeddb.blob', '1', '00');
  fs.mkdirSync(blobDir, { recursive: true });
  fs.writeFileSync(path.join(blobDir, '3'), compressed(inBlob).subarray(1));
  fs.writeFileSync(path.join(blobDir, '4'), Buffer.from('not a value'));
  // Another partition's database is read too.
  const part = path.join(appDir, 'Partitions', 'claude', 'IndexedDB', 'https_claude.ai_0.indexeddb.leveldb');
  fs.mkdirSync(part, { recursive: true });
  fs.writeFileSync(path.join(part, '000003.log'), logFile([batch(1, [['k', blink({ data: { conversations: [{ uuid: 'conv-part', name: 'From a partition', chat_messages: [msg('q1', 'human', 'partitioned question', 1)] }] } })]])]));

  assert.strictEqual(chat.idbRoots(appDir).length, 2);
  const records = leveldb.readDb(db);
  const keys = records.map((r) => r.key.toString('latin1'));
  assert(!keys.some((k) => k.endsWith('gone')), 'a deleted key is dropped');
  assert(!keys.some((k) => k.endsWith('cut')), 'a record cut short is skipped');
  assert(keys.some((k) => k.endsWith('big')), 'a record that spans blocks is read');
  assert.strictEqual(chat.decodeValue(records.find((r) => r.key.toString('latin1').endsWith('rate')).value)[0].name, 'Cloudflare rate limiting',
    'the latest put wins over the log and the table');

  // ---------- sync ----------
  const outDir = path.join(tmp, 'scry', 'claude-chat');
  const r1 = chat.sync({ outDir, home, env: {} });
  assert.deepStrictEqual(r1.errors, []);
  assert.strictEqual(r1.skipped, false);
  const files = fs.readdirSync(outDir).filter((f) => f.endsWith('.jsonl')).sort();
  assert.deepStrictEqual(files, ['conv-big.jsonl', 'conv-blob.jsonl', 'conv-part.jsonl', 'conv-rate-limit.jsonl', 'conv-table.jsonl', 'msg-h1.jsonl']);
  assert.strictEqual(r1.conversations, 6);
  assert.strictEqual(r1.written, 6);

  const lines = (f) => fs.readFileSync(path.join(outDir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const rl = lines('conv-rate-limit.jsonl');
  assert.deepStrictEqual(rl[0], {
    type: 'claude-chat', uuid: 'conv-rate-limit', name: 'Cloudflare rate limiting', model: 'claude-fable-5-1',
    project: 'Cloudflare WAF Migration', created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-04T10:00:00.000Z', source: 'claude-app',
  });
  // The branch of the current leaf: m1, m3, m4 (not m2).
  assert.deepStrictEqual(rl.slice(1).map((l) => l.uuid), ['m1', 'm3', 'm4']);
  assert.deepStrictEqual(rl[1].message.content, [{ type: 'text', text: 'walk me through cloudflare partial setup' }, { type: 'text', text: '[Attachment: waf.png]' }]);
  assert.deepStrictEqual(rl[2].message.content.map((b) => b.type), ['thinking', 'tool_use', 'tool_result', 'text']);
  assert.strictEqual(rl[2].message.content[2].content, 'CNAME setup (https://developers.cloudflare.com/)');
  assert.strictEqual(rl[2].model, 'claude-fable-5-1');
  assert.strictEqual(fs.statSync(path.join(outDir, 'conv-rate-limit.jsonl')).mtime.toISOString(), '2026-12-04T10:00:00.000Z', 'mtime is the last update');
  // The two snapshots are one conversation, with the full copy of h2.
  const snap = lines('msg-h1.jsonl');
  assert.deepStrictEqual(snap.slice(1).map((l) => [l.uuid, l.type]), [['h1', 'user'], ['h2', 'assistant'], ['h3', 'user']]);
  assert.strictEqual(snap[2].message.content[0].text, 'Stripes in the rain, a zebra waits');
  assert.strictEqual(snap[0].model, 'claude-opus-5-5');

  // Nothing changed: nothing is read.
  assert.strictEqual(chat.sync({ outDir, home, env: {} }).skipped, true);

  // ---------- as a local project ----------
  const lp = agents.defaultLocalProjects(home, {}, { claudeChatDir: outDir });
  assert.deepStrictEqual(lp['claude-chat-local'], { dir: outDir, agent: 'claude-chat' });
  const dataDir = path.join(tmp, 'sessions');
  fs.mkdirSync(dataDir);
  const sessions = listSessions({ dataDir, project: 'claude-chat-local', localProjects: lp });
  assert.strictEqual(sessions.length, 6);
  assert.deepStrictEqual(sessions.slice(0, 2).map((x) => x.id), ['msg-h1', 'conv-rate-limit'], 'most recently updated first');
  const s = sessions[1];
  assert.strictEqual(s.title, 'Cloudflare rate limiting');
  assert.strictEqual(s.agent, 'claude-chat');
  assert.deepStrictEqual([s.origin.agent, s.origin.provider, s.origin.client, s.origin.environment, s.origin.model],
    ['claude-chat', 'anthropic', 'desktop', 'local', 'claude-fable-5-1']);
  assert.strictEqual(s.webUrl, null);
  assert.strictEqual(sessions.find((x) => x.id === 'msg-h1').title, 'zebra crossing poem please', 'no name: the first prompt');

  const read = await readSession({ dataDir, project: 'claude-chat-local', id: 'conv-rate-limit', localProjects: lp });
  const texts = JSON.stringify(read);
  assert(texts.includes('rate limiting rules'));
  assert(!texts.includes('Old answer on the abandoned branch'));

  const hits = await searchJsonl({ dirs: [{ dir: outDir, agent: 'claude-chat' }], query: 'Namecheap', maxResults: 10 });
  assert(JSON.stringify(hits).includes('conv-rate-limit'), 'exact search finds the chat');

  // The word index and the smart index read the chats, not the state file.
  const src = [lp['claude-chat-local']];
  const wi = new SearchIndex({ file: null, dirs: src });
  await wi.update();
  assert.strictEqual(wi.files.size, 6);
  const sem = new SemanticIndex({ file: null, dirs: src, wordIndex: wi });
  await sem.update();
  const rlFile = path.join(outDir, 'conv-rate-limit.jsonl');
  assert.strictEqual(sem.sessions.get(rlFile).agent, 'claude-chat');
  assert.deepStrictEqual(sem.sessions.get(rlFile).chunks.map((c) => c.kind), ['p', 'r', 'p']);

  // ---------- the app drops older messages from its cache ----------
  const trimmed = { ...rateLimit, current_leaf_message_uuid: 'm4', chat_messages: rateLimit.chat_messages.slice(3).map((m) => ({ ...m, parent_message_uuid: null })) };
  fs.writeFileSync(path.join(db, '000011.log'), logFile([batch(30, [['\x00\x01\x01\x01rate', blink(trimmed)]])]));
  chat.sync({ outDir, home, env: {} });
  assert.deepStrictEqual(lines('conv-rate-limit.jsonl').slice(1).map((l) => l.uuid), ['m1', 'm3', 'm4'], 'Scry keeps what it had');
  // A new message: the file is updated.
  const more = { ...rateLimit, current_leaf_message_uuid: 'm5', updated_at: '2026-12-05T10:00:00.000Z', chat_messages: [...rateLimit.chat_messages, msg('m5', 'assistant', 'Use a rate limiting rule per path', 5, 'm4')] };
  fs.writeFileSync(path.join(db, '000013.log'), logFile([batch(40, [['\x00\x01\x01\x01rate', blink(more)]])]));
  const r3 = chat.sync({ outDir, home, env: {} });
  assert.strictEqual(r3.written, 1);
  assert.deepStrictEqual(lines('conv-rate-limit.jsonl').slice(1).map((l) => l.uuid), ['m1', 'm3', 'm4', 'm5']);
  // A conversation that left the cache stays in Scry.
  fs.rmSync(blobDir, { recursive: true });
  chat.sync({ outDir, home, env: {} });
  assert(fs.existsSync(path.join(outDir, 'conv-blob.jsonl')));

  // The worker gives the same result.
  const r4 = await chat.syncInWorker({ outDir, home, env: {}, force: true });
  assert.strictEqual(r4.conversations, 5);

  // No Claude app: nothing to do.
  const none = chat.sync({ outDir: path.join(tmp, 'none'), home: path.join(tmp, 'nobody'), env: {} });
  assert.deepStrictEqual([none.conversations, none.roots.length], [0, 0]);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('claude-chat: ok');
})().catch((err) => { console.error(err); process.exit(1); });
