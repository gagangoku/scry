// The local search index of the Mac app. It records which session files
// contain which words. Thus a search reads only the files that can match,
// not all transcripts on the disk.
//
// Search is still a case-insensitive substring match on the lines. The index
// only makes the list of files shorter, and it never removes a file that can
// match: each run of word characters in the query is inside one word of each
// line that contains the query. Thus a file can match only if, for each query
// token, an indexed word of the file contains that token. Search always reads
// files that have a word that is too long to index.
//
// The index is incremental. It keeps the indexed byte offset of each file,
// and update() reads only the bytes added after it. (Sync and Claude Code
// only add to session files.) If a file gets shorter, it is indexed again
// from the start. The index is saved to `file` as JSON, so after a restart it
// does not read all files again.
//
// Hex IDs (UUID parts and hashes: only hex digits, at least one digit, and 8
// or more characters) are not indexed. Transcripts contain millions of
// different hex IDs, and they made the index hundreds of MB. Search is still
// correct: a query token can be inside a hex ID only if the token is all hex
// characters (such as "add" or "cafe"), and such tokens do not limit the files.
//
// Pasted images and documents (base64 "data" strings, in chat-logger
// attachments and in transcript content blocks) are cut out before indexing
// and before searching (stripMedia): one screenshot is tens of thousands of
// random tokens, and a query would match inside its bytes.
//
// A second word map, `chat`, has only the words of the chat: user prompts and
// the text of answers (lib/agents.js chatText), not thinking, tool calls or
// tool results. Search uses it when the viewer is in normal transcript mode.
//
// The Mac app runs the index in a separate process (lib/index-client.js), so
// indexing never stops the window or the local server.
const fs = require('fs');
const path = require('path');
const { searchFilesIn, toSource, adapterFor, detectAgent, chatText } = require('./agents');

const VERSION = 3;
const MAX_WORD = 64;
const CHUNK = 1024 * 1024;
const WORD = /[\p{L}\p{N}_]+/gu;
const HEX = /^[0-9a-f]+$/;
const isHexId = (w) => w.length >= 8 && HEX.test(w) && /[0-9]/.test(w);

// A line (or block of lines) with every long base64 "data" string emptied,
// for indexing and searching.
const MEDIA_DATA = /"data":"[A-Za-z0-9+/=]{64,}"/g;
function stripMedia(text) {
  return text.includes('"data":"') ? text.replace(MEDIA_DATA, '"data":""') : text;
}

function tokens(text) {
  return text.toLowerCase().match(WORD) || [];
}

// Adds n to a sorted array of ids, if it is not in the array.
function addSorted(arr, n) {
  let lo = 0;
  let hi = arr.length;
  if (hi && arr[hi - 1] < n) { arr.push(n); return; }
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < n) lo = mid + 1; else hi = mid;
  }
  if (arr[lo] !== n) arr.splice(lo, 0, n);
}

class SearchIndex {
  constructor({ file, dirs }) {
    this.file = file;
    this.dirs = dirs;
    this.reset();
    this.load();
    this.running = null;
    this.dirty = false;
  }

  reset() {
    this.files = new Map(); // path -> { id, offset, long }
    this.paths = []; // id -> path (null when dropped)
    this.words = new Map(); // word -> sorted file ids
    this.chat = new Map(); // word -> sorted file ids, chat text only
  }

  load() {
    if (!this.file) return;
    let data;
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { return; }
    if (!data || data.version !== VERSION) return;
    this.paths = data.paths;
    for (const [p, f] of Object.entries(data.files)) this.files.set(p, f);
    for (const [w, ids] of Object.entries(data.words)) this.words.set(w, ids);
    for (const [w, ids] of Object.entries(data.chat || {})) this.chat.set(w, ids);
  }

  save() {
    if (!this.file || !this.dirty) return;
    const data = {
      version: VERSION,
      paths: this.paths,
      files: Object.fromEntries(this.files),
      words: Object.fromEntries(this.words),
      chat: Object.fromEntries(this.chat),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }

  // Removes a file (it got shorter or it is gone). Its id is not used again,
  // so old entries for it point to nothing and are ignored.
  drop(p) {
    const f = this.files.get(p);
    if (!f) return;
    this.paths[f.id] = null;
    this.files.delete(p);
    this.dirty = true;
  }

  // Indexes the new bytes of all files in `dirs` (sources, see lib/agents.js:
  // all .jsonl files under a Scry folder, or the session files of an agent's
  // folder, such as ~/.codex). Calls at the same time
  // share one run.
  update() {
    if (!this.running) {
      this.running = this.run().finally(() => { this.running = null; });
    }
    return this.running;
  }

  async run() {
    const seen = new Set();
    let indexed = 0;
    for (const dir of this.dirs) {
      const agent = toSource(dir).agent;
      for (const p of searchFilesIn(dir)) {
        seen.add(p);
        let size;
        try { size = fs.statSync(p).size; } catch (_) { continue; }
        let f = this.files.get(p);
        if (f && size < f.offset) { this.drop(p); f = null; }
        if (!f) {
          f = { id: this.paths.length, offset: 0, long: false, agent };
          this.paths.push(p);
          this.files.set(p, f);
          this.dirty = true;
        }
        if (size > f.offset) indexed += await this.indexFile(p, f, size);
      }
    }
    for (const p of [...this.files.keys()]) if (!seen.has(p)) this.drop(p);
    // Compact the index when many ids are not used.
    const dead = this.paths.filter((x) => x === null).length;
    if (dead > 1000 && dead > this.paths.length / 2) this.compact();
    this.save();
    return indexed;
  }

  // Reads [offset, size) in chunks, and indexes only complete lines.
  async indexFile(p, f, size) {
    let fh;
    try { fh = await fs.promises.open(p, 'r'); } catch (_) { return 0; }
    let pos = f.offset;
    let carry = '';
    let n = 0;
    try {
      const buf = Buffer.alloc(CHUNK);
      while (pos < size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, size - pos), pos);
        if (!bytesRead) break;
        pos += bytesRead;
        const text = carry + buf.toString('utf8', 0, bytesRead);
        const cut = text.lastIndexOf('\n');
        if (cut === -1) { carry = text; continue; }
        carry = text.slice(cut + 1);
        const chunk = stripMedia(text.slice(0, cut));
        this.addText(f, chunk);
        this.addChat(f, chunk);
        // The offset after the last complete line. A partial line is read
        // again the next time.
        f.offset = pos - Buffer.byteLength(carry);
        n++;
      }
    } finally {
      await fh.close();
    }
    this.dirty = true;
    return n;
  }

  addText(f, text, map = this.words) {
    const unique = new Set(tokens(text));
    for (const w of unique) {
      if (w.length > MAX_WORD) { f.long = true; continue; }
      if (isHexId(w)) continue;
      let ids = map.get(w);
      if (!ids) { ids = []; map.set(w, ids); }
      addSorted(ids, f.id);
    }
  }

  // Adds the chat text of complete lines to the chat word map. The agent of
  // a file in Scry's own layout comes from its first line that an adapter
  // knows.
  addChat(f, text) {
    const parts = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch (_) { continue; }
      if (!obj || typeof obj !== 'object') continue;
      if (!f.agent) f.agent = detectAgent(obj) || null;
      const t = chatText(adapterFor(f.agent).normalize(obj));
      if (t) parts.push(t);
    }
    if (parts.length) this.addText(f, parts.join('\n'), this.chat);
  }

  compact() {
    const old = this.paths;
    const remap = new Map();
    this.paths = [];
    for (const [p, f] of this.files) {
      remap.set(f.id, this.paths.length);
      f.id = this.paths.length;
      this.paths.push(p);
    }
    for (const map of [this.words, this.chat]) {
      for (const [w, ids] of map) {
        const next = ids.filter((id) => remap.has(id)).map((id) => remap.get(id)).sort((a, b) => a - b);
        if (next.length) map.set(w, next); else map.delete(w);
      }
    }
    this.dirty = old.length !== this.paths.length;
  }

  // The files that can contain `query` (case is ignored), or null when the
  // query has no word characters (then search reads all files). With `chat`,
  // only files whose chat text can contain it.
  candidates(query, { chat = false } = {}) {
    const words = chat ? this.chat : this.words;
    // An all-hex token can be inside a hex ID that is not indexed, so it does
    // not limit the files.
    const qt = [...new Set(tokens(query))].filter((t) => !HEX.test(t));
    if (!qt.length) return null;
    let result = null;
    for (const t of qt) {
      const ids = new Set();
      for (const [w, list] of words) {
        if (w.includes(t)) for (const id of list) ids.add(id);
      }
      result = result === null ? ids : new Set([...result].filter((id) => ids.has(id)));
      if (!result.size) break;
    }
    const out = new Set();
    for (const id of result || []) if (this.paths[id]) out.add(this.paths[id]);
    for (const [p, f] of this.files) if (f.long) out.add(p);
    return out;
  }
}

// Word relevance for smart search. For each query term (with synonyms from
// lib/synonyms.js), returns a Map of file path -> score from 0 to 1. A file
// gets 1 for a term when it contains the rarest word that matches the term.
// A synonym gets 3/4. A common word (in most files) gets little. Reads the
// vocabulary one time. With `chat`, only the chat text of each file counts.
SearchIndex.prototype.termScores = function termScores(expansions, { chat = false } = {}) {
  const live = this.paths.filter(Boolean).length || 1;
  const exact = new Map(); // word -> [[term index, weight]]
  const prefixes = [];
  expansions.forEach((e, i) => {
    const add = (w, weight) => {
      if (!exact.has(w)) exact.set(w, []);
      exact.get(w).push([i, weight]);
    };
    add(e.term, 1);
    for (const w of e.synonyms) add(w, 0.75);
    if (e.prefix) prefixes.push([i, e.prefix]);
  });
  // For each term: entries of { weight, ids } (one for each matching
  // vocabulary group).
  const direct = expansions.map(() => new Set());
  const syn = expansions.map(() => new Map()); // word -> ids
  for (const [w, ids] of chat ? this.chat : this.words) {
    const hits = exact.get(w);
    if (hits) {
      for (const [i, weight] of hits) {
        if (weight === 1) for (const id of ids) direct[i].add(id);
        else syn[i].set(w, ids);
      }
    }
    for (const [i, p] of prefixes) if (w.startsWith(p)) for (const id of ids) direct[i].add(id);
  }
  const idf = (df) => Math.log(1 + live / Math.max(1, df));
  return expansions.map((_, i) => {
    const scores = new Map();
    const put = (id, v) => {
      const p = this.paths[id];
      if (p && !(scores.get(p) >= v)) scores.set(p, v);
    };
    const dIdf = direct[i].size ? idf(direct[i].size) : 0;
    let best = dIdf;
    for (const ids of syn[i].values()) best = Math.max(best, 0.75 * idf(ids.length));
    if (!best) return scores;
    for (const id of direct[i]) put(id, dIdf / best);
    for (const ids of syn[i].values()) {
      const v = (0.75 * idf(ids.length)) / best;
      for (const id of ids) put(id, v);
    }
    // A common word tells little about a file. Scale by how rare the best
    // match is.
    const rarity = Math.min(1, best / Math.log(1 + live / Math.max(1, live * 0.05)));
    for (const [p, v] of scores) scores.set(p, v * rarity);
    return scores;
  });
};

module.exports = { SearchIndex, tokens, stripMedia };
