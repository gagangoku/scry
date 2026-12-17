// Claude chats from the Claude app on this Mac (claude-chat-local).
//
// Chats in the Claude app (not Claude Code) are kept on Anthropic's servers.
// The app is a Chromium (Electron) app, and the claude.ai page that it shows
// keeps the conversations that you open in its IndexedDB:
//
//   ~/Library/Application Support/Claude/IndexedDB/
//     https_claude.ai_0.indexeddb.leveldb/   LevelDB: *.log, *.ldb
//     https_claude.ai_0.indexeddb.blob/      large values, one file each
//
// (and the same under Partitions/<name>/IndexedDB/). That is a cache: the app
// can drop a conversation from it, and a conversation that was never opened
// in the app is not in it.
//
// sync() reads the cache and writes each conversation that it finds as a
// JSONL file in Scry's own folder (one file for each conversation, named by
// its uuid). Scry then lists, indexes and searches that folder like any other
// local project (the `claude-chat` adapter in lib/agents.js). A file is only
// rewritten when the conversation changed, and is never deleted, so Scry
// keeps a conversation after the app drops it from its cache.
//
// The app's storage format is not documented, so the reader does not depend
// on the names of the database or its object stores. It decodes every value
// it can (LevelDB -> Chromium's value wrapping -> Blink -> V8 serialization)
// and looks in the decoded values for arrays of chat messages: objects with
// `sender` 'human' or 'assistant' (the claude.ai API shape), or `role` 'user'
// or 'assistant' with `content`. The object that holds such an array is the
// conversation: its `uuid`, `name`, `model`, `project`, `created_at` and
// `updated_at` are used when they are there. Copies of one conversation (the
// same uuid, or the same message uuids) are merged.
//
// File lines:
//   { type: 'claude-chat', uuid, name, model, project, created_at, updated_at, source }
//   { type: 'user' | 'assistant', timestamp, uuid, model?, message: { role, model?, content: [block] } }
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const leveldb = require('./leveldb');
const snappy = require('./snappy');
const { deserialize } = require('./v8-deserialize');

// ---------- where the Claude app keeps its data ----------

// The Claude app's data folder. SCRY_CLAUDE_APP_DIR overrides it.
function appDir(home, env = {}) {
  return env.SCRY_CLAUDE_APP_DIR || path.join(home, 'Library', 'Application Support', 'Claude');
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
const list = (dir) => { try { return fs.readdirSync(dir); } catch (_) { return []; } };

// The claude.ai IndexedDB folders of the app: [{ leveldb, blob }].
function idbRoots(dir) {
  const idbDirs = [path.join(dir, 'IndexedDB')];
  for (const p of list(path.join(dir, 'Partitions'))) idbDirs.push(path.join(dir, 'Partitions', p, 'IndexedDB'));
  const out = [];
  for (const idb of idbDirs) {
    for (const name of list(idb)) {
      if (!/claude\.ai.*\.indexeddb\.leveldb$/.test(name)) continue;
      const leveldbDir = path.join(idb, name);
      if (!isDir(leveldbDir)) continue;
      out.push({ leveldb: leveldbDir, blob: path.join(idb, name.replace(/\.leveldb$/, '.blob')) });
    }
  }
  return out;
}

// ---------- decoding values ----------

// The values in one IndexedDB value (bytes as Chromium stores them): zero or
// one decoded JS values. Chromium wraps a value as:
//   [varint record version] FF 11 02 <snappy>    compressed
//   [varint record version] FF 11 01 ...         moved to a blob file
//   [varint record version] FF <blink version> [FE <12 bytes>] FF <v8 version> <v8 data>
function decodeValue(buf, depth = 0) {
  if (!buf || buf.length < 4 || depth > 2) return [];
  const start = buf.indexOf(0xff);
  if (start < 0 || start > 10) return [];
  if (buf[start + 1] === 0x11 && buf[start + 2] === 0x02) {
    let raw;
    try { raw = snappy.uncompress(buf.subarray(start + 3)); } catch (_) { return []; }
    return decodeValue(raw, depth + 1);
  }
  if (buf[start + 1] === 0x11 && buf[start + 2] === 0x01) return []; // in a blob file
  // The V8 header (FF, version 12..20) after Blink's header.
  for (let j = start + 2; j < Math.min(buf.length - 2, start + 24); j++) {
    if (buf[j] !== 0xff || buf[j + 1] < 12 || buf[j + 1] > 20) continue;
    try { return [deserialize(buf, j)]; } catch (_) { /* try the next one */ }
  }
  // A value with no Blink header.
  try { return [deserialize(buf, start)]; } catch (_) { return []; }
}

function filesUnder(dir, out = []) {
  for (const name of list(dir)) {
    const p = path.join(dir, name);
    let st;
    try { st = fs.statSync(p); } catch (_) { continue; }
    if (st.isDirectory()) filesUnder(p, out);
    else if (st.isFile()) out.push(p);
  }
  return out;
}

// All the values in the claude.ai IndexedDB of the app. `onError(file, err)`
// is told about files that cannot be read.
function readValues(roots, { onError = () => {}, maxBlobBytes = 64 * 1024 * 1024 } = {}) {
  const values = [];
  for (const r of roots) {
    for (const { value } of leveldb.readDb(r.leveldb, { onError })) {
      // Only values that may hold an object (skip IndexedDB's own metadata).
      if (value.length < 16 || value.indexOf(0xff) < 0) continue;
      for (const v of decodeValue(value)) if (v && typeof v === 'object') values.push(v);
    }
    for (const f of filesUnder(r.blob)) {
      try {
        if (fs.statSync(f).size > maxBlobBytes) continue;
        const buf = fs.readFileSync(f);
        // A blob file is a wrapped value (maybe compressed).
        for (const v of decodeValue(buf)) if (v && typeof v === 'object') values.push(v);
      } catch (err) { onError(f, err); }
    }
  }
  return values;
}

// ---------- finding conversations ----------

const str = (v) => (typeof v === 'string' && v ? v : null);
const isoOf = (v) => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v > 1e12 ? v : v * 1000).toISOString();
  if (typeof v === 'string' && v && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  return null;
};

function isMessage(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  if (m.sender === 'human' || m.sender === 'assistant') return true;
  return (m.role === 'user' || m.role === 'assistant') && (Array.isArray(m.content) || typeof m.content === 'string');
}

// The messages in the decoded values, grouped by the object that holds them:
// [{ container, messages }].
function findMessageArrays(values) {
  const out = [];
  const seen = new Set();
  const walk = (node, parent, depth) => {
    if (!node || typeof node !== 'object' || depth > 40 || seen.has(node)) return;
    seen.add(node);
    if (node instanceof Map) { for (const v of node.values()) walk(v, parent, depth + 1); return; }
    if (node instanceof Set) { for (const v of node) walk(v, parent, depth + 1); return; }
    if (Buffer.isBuffer(node) || node instanceof Date) return;
    if (Array.isArray(node)) {
      const msgs = node.filter(isMessage);
      if (msgs.length) { out.push({ container: parent, messages: msgs }); return; }
      for (const v of node) walk(v, parent, depth + 1);
      return;
    }
    for (const v of Object.values(node)) walk(v, node, depth + 1);
  };
  for (const v of values) walk(v, null, 0);
  return out;
}

const conversationUuidOf = (c, msgs) => {
  if (c) {
    if (str(c.conversation_uuid)) return c.conversation_uuid;
    if (str(c.uuid) && !isMessage(c)) return c.uuid;
    if (str(c.conversationId)) return c.conversationId;
  }
  const m = msgs.find((x) => str(x.conversation_uuid) || str(x.conversationId));
  return m ? m.conversation_uuid || m.conversationId : null;
};

const msgId = (m) => str(m.uuid) || str(m.id);
const msgTime = (m) => isoOf(m.created_at) || isoOf(m.updated_at) || isoOf(m.timestamp) || isoOf(m.createdAt);

// Canonical content blocks of a message.
function blocksOf(m) {
  const out = [];
  const content = Array.isArray(m.content) ? m.content : null;
  if (content) {
    for (const b of content) {
      if (typeof b === 'string') { if (b) out.push({ type: 'text', text: b }); continue; }
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') { if (b.text) out.push({ type: 'text', text: b.text }); }
      else if (b.type === 'thinking' && typeof b.thinking === 'string') { if (b.thinking) out.push({ type: 'thinking', thinking: b.thinking }); }
      else if (b.type === 'tool_use' || b.type === 'server_tool_use') out.push({ type: 'tool_use', id: b.id, name: b.name || 'tool', input: b.input });
      else if (b.type === 'tool_result' || /_tool_result$/.test(String(b.type))) {
        const c = Array.isArray(b.content)
          ? b.content.map((x) => (x && typeof x.text === 'string' ? x.text : x && typeof x.title === 'string' ? `${x.title}${x.url ? ` (${x.url})` : ''}` : '')).filter(Boolean).join('\n')
          : typeof b.content === 'string' ? b.content : '';
        out.push({ type: 'tool_result', tool_use_id: b.tool_use_id, name: b.name, content: c, is_error: b.is_error === true });
      } else if (b.type === 'image' || b.type === 'document') out.push({ type: b.type });
    }
  } else if (typeof m.content === 'string' && m.content) {
    out.push({ type: 'text', text: m.content });
  }
  if (!out.some((b) => b.type === 'text') && typeof m.text === 'string' && m.text) out.push({ type: 'text', text: m.text });
  const names = [];
  for (const k of ['attachments', 'files', 'files_v2']) {
    for (const a of Array.isArray(m[k]) ? m[k] : []) {
      const n = a && (str(a.file_name) || str(a.name) || str(a.filename));
      if (n && !names.includes(n)) names.push(n);
    }
  }
  if (names.length) out.push({ type: 'text', text: names.map((n) => `[Attachment: ${n}]`).join('\n') });
  return out;
}

const textLen = (m) => blocksOf(m).reduce((n, b) => n + (b.text || b.thinking || '').length, 0);

// The conversations in the decoded values:
// [{ uuid, name, model, project, createdAt, updatedAt, messages: [message] }].
function findConversations(values) {
  const arrays = findMessageArrays(values);
  // Union-find over conversation uuids and message uuids, so that copies of a
  // conversation (or parts of it) end up together.
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
  const union = (a, b) => { add(a); add(b); const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  const keyed = arrays.map((a, i) => {
    const keys = [];
    const cu = conversationUuidOf(a.container, a.messages);
    if (cu) keys.push(`c:${cu}`);
    for (const m of a.messages) if (msgId(m)) keys.push(`m:${msgId(m)}`);
    if (!keys.length) keys.push(`a:${i}`);
    for (const k of keys) union(keys[0], k);
    return { ...a, cu, key: keys[0] };
  });
  const groups = new Map();
  for (const a of keyed) {
    const g = find(a.key);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(a);
  }

  const out = [];
  for (const parts of groups.values()) {
    const byId = new Map();
    const loose = [];
    let uuid = null; let name = null; let model = null; let project = null;
    let createdAt = null; let updatedAt = null; let leaf = null; let leafTime = '';
    for (const { container: c, messages, cu } of parts) {
      if (cu && !uuid) uuid = cu;
      if (c) {
        name = name || str(c.name) || str(c.title);
        model = model || str(c.model);
        const p = c.project;
        project = project || (p && typeof p === 'object' ? str(p.name) : null) || str(c.project_name);
        createdAt = createdAt || isoOf(c.created_at) || isoOf(c.createdAt);
        const u = isoOf(c.updated_at) || isoOf(c.updatedAt) || '';
        if (u && u > (updatedAt || '')) updatedAt = u;
        if (str(c.current_leaf_message_uuid) && u >= leafTime) { leaf = c.current_leaf_message_uuid; leafTime = u; }
      }
      messages.forEach((m, i) => {
        const id = msgId(m);
        if (!id) { loose.push({ m, i }); return; }
        const cur = byId.get(id);
        // Keep the longest copy (a copy can be from while it was streaming).
        if (!cur || textLen(m) > textLen(cur.m)) byId.set(id, { m, i: cur ? Math.min(cur.i, i) : i });
      });
    }
    // The branch that the conversation shows: from its current leaf back to
    // the root. Without a leaf (or with a broken chain), all messages in order.
    let ordered = null;
    if (leaf && byId.has(leaf)) {
      const chain = [];
      const seen = new Set();
      for (let id = leaf; id && byId.has(id) && !seen.has(id); id = str(byId.get(id).m.parent_message_uuid)) {
        seen.add(id);
        chain.push(byId.get(id).m);
      }
      ordered = chain.reverse();
    }
    if (!ordered) {
      ordered = [...byId.values(), ...loose]
        .sort((a, b) => {
          const ia = typeof a.m.index === 'number' ? a.m.index : null;
          const ib = typeof b.m.index === 'number' ? b.m.index : null;
          if (ia !== null && ib !== null && ia !== ib) return ia - ib;
          const ta = msgTime(a.m) || ''; const tb = msgTime(b.m) || '';
          return ta === tb ? a.i - b.i : ta < tb ? -1 : 1;
        })
        .map((x) => x.m);
    }
    const messages = ordered.filter((m) => blocksOf(m).length);
    if (!messages.length) continue;
    for (const m of messages) {
      const t = msgTime(m);
      if (t && (!createdAt || t < createdAt)) createdAt = t;
      if (t && (!updatedAt || t > updatedAt)) updatedAt = t;
      model = model || str(m.model);
    }
    if (!uuid) uuid = `msg-${msgId(messages[0]) || crypto.createHash('sha256').update(JSON.stringify(blocksOf(messages[0]))).digest('hex').slice(0, 32)}`;
    out.push({ uuid, name, model, project, createdAt, updatedAt, messages });
  }
  return out;
}

// ---------- writing session files ----------

const fileIdOf = (uuid) => String(uuid).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);

function linesOf(conv) {
  const lines = [{
    type: 'claude-chat',
    uuid: conv.uuid,
    name: conv.name || '',
    model: conv.model || null,
    project: conv.project || null,
    created_at: conv.createdAt,
    updated_at: conv.updatedAt,
    source: 'claude-app',
  }];
  for (const m of conv.messages) {
    const user = m.sender === 'human' || m.role === 'user';
    const model = !user ? str(m.model) || conv.model || null : null;
    const content = blocksOf(m);
    lines.push({
      type: user ? 'user' : 'assistant',
      timestamp: msgTime(m),
      uuid: msgId(m),
      ...(model ? { model } : {}),
      message: { role: user ? 'user' : 'assistant', ...(model ? { model } : {}), content },
    });
  }
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

// Whether every message of `conv` is already in the file text `old`, which
// has more messages.
function isPartOf(conv, old) {
  const ids = new Set();
  for (const line of old.split('\n')) {
    try { const o = JSON.parse(line); if (o && o.uuid && o.type !== 'claude-chat') ids.add(o.uuid); } catch (_) { /* blank */ }
  }
  const mine = conv.messages.map(msgId);
  return ids.size > mine.length && mine.every((id) => id && ids.has(id));
}

// A cheap fingerprint of the app's IndexedDB files, so that sync() does no
// work when nothing changed.
function fingerprint(roots) {
  const h = crypto.createHash('sha256');
  for (const r of roots) {
    for (const f of [...filesUnder(r.leveldb), ...filesUnder(r.blob)].sort()) {
      try { const st = fs.statSync(f); h.update(`${f}\0${st.size}\0${st.mtimeMs}\n`); } catch (_) { /* gone */ }
    }
  }
  return h.digest('hex');
}

// Reads the Claude app's cache and writes its conversations to `outDir`.
// Returns { conversations, written, skipped, roots, errors }. `skipped` is
// true when nothing changed since the last run (unless `force`).
function sync({ outDir, home = require('os').homedir(), env = process.env, dir = appDir(home, env), force = false } = {}) {
  const roots = idbRoots(dir);
  const result = { conversations: 0, written: 0, skipped: false, roots: roots.map((r) => r.leveldb), errors: [] };
  fs.mkdirSync(outDir, { recursive: true });
  const stateFile = path.join(outDir, '.state.json');
  const fp = fingerprint(roots);
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) { /* first run */ }
  if (!force && state.fingerprint === fp) { result.skipped = true; return result; }

  const values = readValues(roots, { onError: (file, err) => result.errors.push(`${path.basename(file)}: ${err.message}`) });
  const convs = findConversations(values);
  result.conversations = convs.length;
  for (const conv of convs) {
    const file = path.join(outDir, `${fileIdOf(conv.uuid)}.jsonl`);
    const text = linesOf(conv);
    let old = null;
    try { old = fs.readFileSync(file, 'utf8'); } catch (_) { /* new */ }
    if (old === text) continue;
    // The cache has only part of what Scry kept (the app dropped older
    // messages): keep Scry's copy.
    if (old !== null && !force && isPartOf(conv, old)) continue;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
    const t = Date.parse(conv.updatedAt || conv.createdAt || '');
    if (Number.isFinite(t)) { try { fs.utimesSync(file, new Date(), new Date(t)); } catch (_) { /* keep now */ } }
    result.written++;
  }
  fs.writeFileSync(stateFile, JSON.stringify({ fingerprint: fp, at: new Date().toISOString(), conversations: convs.length }));
  return result;
}

// sync() in a worker thread, so that the app's server stays responsive.
function syncInWorker(opts) {
  const { Worker } = require('worker_threads');
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'claude-chat-worker.js'), { workerData: opts });
    w.once('message', (m) => (m && m.error ? reject(new Error(m.error)) : resolve(m)));
    w.once('error', reject);
    w.once('exit', (code) => { if (code) reject(new Error(`claude-chat worker exited with ${code}`)); });
  });
}

module.exports = {
  appDir, idbRoots, decodeValue, readValues, findMessageArrays, findConversations, blocksOf, linesOf, sync, syncInWorker, fileIdOf,
};
