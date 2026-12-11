// Smart search finds sessions from a description, for example "i was
// working on the billing page sometime last week, late at night".
//
// For each session file (a .jsonl in a project folder, or one level below,
// such as ~/.claude/projects/<folder>/<id>.jsonl, or the session files of
// another agent's folder, see lib/agents.js) it keeps:
//   - when the session was active: the minutes in which lines were written;
//   - chunks: each user prompt, the start of each answer, and the summaries
//     of Claude Code. Each chunk has an embedding from the downloaded model
//     (lib/embedder.js), stored as int8.
// lib/nlq.js divides a query into a topic and times. The rank of a session
// comes from two things:
//   - how well the topic matches: the embedding similarity of its best
//     chunks, mixed with a word match that uses synonyms (lib/index.js);
//   - how well its activity agrees with the times. This is not strict: a
//     session just before "last week" is also in the results, but lower.
//
// Like the word index, it reads only the bytes added since the last run, and
// it is saved to `file`. Embedding runs in the background, newest sessions
// first. Until a session has embeddings, search finds it by words and time.
// Until the model is downloaded (the user sets up smart search one time, see
// lib/index-process.js), search uses only words and time.
const fs = require('fs');
const path = require('path');
const { parseQuery, topicTerms, timeFit, hourWeight, dateWeight } = require('./nlq');
const { expand } = require('./synonyms');
const agents = require('./agents');

const VERSION = 1;
const MODEL_ID = 'bge-small-en-v1.5-q8';
const CHUNK = 1024 * 1024;
const MAX_PROMPTS = 120;
const MAX_ANSWERS = 60;
const CHUNK_CHARS = 700;
const PASSAGE_TOKENS = 128;
// Chunks per model run. The process answers no message during a run, so a
// small batch keeps status and searches quick while sessions are embedded
// (a batch of 8 took about a second on a slow Mac). Throughput is the same.
const BATCH = 2;
// Chunks picked per round, newest sessions first.
const ROUND = 32;
const SAVE_EVERY_MS = 30 * 1000;
const MINUTE = 60 * 1000;

// ---------- reading sessions ----------

function clean(text) {
  return String(text)
    .slice(0, 6000)
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .replace(/<(command-[a-z-]+|local-command-[a-z-]+)>[\s\S]*?<\/\1>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

// The content of a chat-logger line or a canonical (Claude Code transcript)
// line: { ts (ms) | null, kind: 'p' | 'r' | 's' | null, text }. Lines of other
// agents are converted first (lib/agents.js normalize).
function extract(obj) {
  if (!obj || typeof obj !== 'object') return { ts: null, kind: null, text: '' };
  const tsRaw = obj.ts || obj.timestamp;
  const ts = tsRaw && !Number.isNaN(Date.parse(tsRaw)) ? Date.parse(tsRaw) : null;
  let kind = null;
  let text = '';
  if (obj.kind === 'prompt' && typeof obj.prompt === 'string') { kind = 'p'; text = obj.prompt; }
  else if (obj.kind === 'response' && typeof obj.response === 'string') { kind = 'r'; text = obj.response; }
  else if (obj.type === 'summary' && typeof obj.summary === 'string') { kind = 's'; text = obj.summary; }
  else if (obj.type === 'user' && obj.message && !obj.isMeta && !obj.isCompactSummary) {
    const c = obj.message.content;
    if (!(Array.isArray(c) && c.some((b) => b && b.type === 'tool_result'))) { kind = 'p'; text = blocksText(c); }
  } else if (obj.type === 'assistant' && obj.message && !obj.isApiErrorMessage) {
    kind = 'r';
    text = blocksText(obj.message.content);
  }
  text = text ? clean(text) : '';
  if (/^(Caveat:|\[Request interrupted)/.test(text)) text = '';
  return { ts, kind: text.length >= 12 ? kind : null, text };
}

// The chunks of a session; with `chat`, without summaries.
const chunksOf = (s, chat) => (chat ? s.chunks.filter((c) => c.kind !== 's') : s.chunks);

const toB64 = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
const fromB64 = (s) => { const b = Buffer.from(s, 'base64'); return new Int8Array(b.buffer, b.byteOffset, b.byteLength); };
function quantize(v) {
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(v[i] * 127)));
  return q;
}
function dot(q, v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += q[i] * v[i];
  return s / 127;
}
const clamp01 = (x) => Math.max(0, Math.min(1, x));

class SemanticIndex {
  constructor({ file, dirs, embedder = null, wordIndex = null, log = () => {} }) {
    this.file = file;
    this.dirs = dirs;
    this.embedder = embedder;
    this.wordIndex = wordIndex;
    this.log = log;
    this.sessions = new Map(); // path -> { offset, mtime, minutes, chunks, np, nr, line, agent }
    this.dirty = false;
    this.running = null;
    this.embedding = null;
    this.modelError = null;
    this.searching = 0;
    this.resume = null;
    this.load();
  }

  load() {
    if (!this.file) return;
    let data;
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { return; }
    if (!data || data.version !== VERSION) return;
    const sameModel = data.model === MODEL_ID;
    for (const [p, s] of Object.entries(data.sessions || {})) {
      s.chunks = s.chunks.map(([line, minute, kind, text, vec]) => ({
        line, minute, kind, text, vec: sameModel && vec ? fromB64(vec) : null,
      }));
      this.sessions.set(p, s);
    }
  }

  save() {
    if (!this.file || !this.dirty) return;
    const sessions = {};
    for (const [p, s] of this.sessions) {
      sessions[p] = { ...s, chunks: s.chunks.map((c) => [c.line, c.minute, c.kind, c.text, c.vec ? toB64(c.vec) : null]) };
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, model: MODEL_ID, sessions }));
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }

  // Reads the lines added to each session file, then embeds new chunks in
  // the background. Calls at the same time share one run.
  update() {
    if (!this.running) {
      this.running = this.run().finally(() => { this.running = null; });
    }
    return this.running;
  }

  async run() {
    const seen = new Set();
    let changed = 0;
    for (const dir of this.dirs) {
      const src = agents.toSource(dir);
      for (const p of agents.sessionFilesIn(src)) {
        seen.add(p);
        let st;
        try { st = fs.statSync(p); } catch (_) { continue; }
        let s = this.sessions.get(p);
        if (s && st.size < s.offset) s = null; // rewritten: start over
        if (!s) {
          s = { offset: 0, mtime: 0, minutes: [], chunks: [], np: 0, nr: 0, line: 0 };
          this.sessions.set(p, s);
          this.dirty = true;
        }
        // The agent of the file: from its folder, or else from its first
        // lines (synced files). Files indexed before agents were known are
        // Claude Code files.
        if (src.agent) s.agent = src.agent;
        else if (!s.agent && s.offset > 0) s.agent = agents.DEFAULT_AGENT;
        if (st.size > s.offset) {
          await this.readFile(p, s, st.size);
          changed++;
        }
        if (s.mtime !== st.mtimeMs) { s.mtime = st.mtimeMs; this.dirty = true; }
      }
    }
    for (const p of [...this.sessions.keys()]) {
      if (!seen.has(p)) { this.sessions.delete(p); this.dirty = true; }
    }
    if (changed) this.save();
    this.embedPending();
    return changed;
  }

  async readFile(p, s, size) {
    let fh;
    try { fh = await fs.promises.open(p, 'r'); } catch (_) { return; }
    let pos = s.offset;
    let carry = '';
    const minutes = new Set(s.minutes);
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
        for (const line of text.slice(0, cut).split('\n')) {
          s.line++;
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch (_) { continue; }
          if (!s.agent) s.agent = agents.detectAgent(obj) || undefined;
          const x = extract(agents.adapterFor(s.agent).normalize(obj));
          const minute = x.ts ? Math.floor(x.ts / MINUTE) : (s.minutes.length ? s.minutes[s.minutes.length - 1] : null);
          if (x.ts) minutes.add(minute);
          if (!x.kind) continue;
          if (x.kind === 'p' && s.np >= MAX_PROMPTS) continue;
          if (x.kind === 'r' && s.nr >= MAX_ANSWERS) continue;
          if (x.kind === 'p') s.np++;
          if (x.kind === 'r') s.nr++;
          s.chunks.push({ line: s.line, minute, kind: x.kind, text: x.text.slice(0, CHUNK_CHARS), vec: null });
        }
        s.offset = pos - Buffer.byteLength(carry);
      }
    } finally {
      await fh.close();
    }
    s.minutes = [...minutes].sort((a, b) => a - b);
    this.dirty = true;
  }

  // Uses a model that became available after start (the user set up smart
  // search), and starts to embed the indexed chunks.
  setEmbedder(embedder) {
    this.embedder = embedder;
    this.modelError = null;
    return this.embedPending();
  }

  // Embeds the chunks that have no vector, newest sessions first, in small
  // batches. The embedding of a query can run between two batches.
  embedPending() {
    if (!this.embedder || this.embedding || this.modelError) return this.embedding;
    this.embedding = (async () => {
      let lastSave = Date.now();
      for (;;) {
        const batch = [];
        const order = [...this.sessions.values()].filter((s) => s.chunks.some((c) => !c.vec)).sort((a, b) => b.mtime - a.mtime);
        for (const s of order) {
          for (const c of s.chunks) {
            if (!c.vec) batch.push(c);
            if (batch.length >= ROUND) break;
          }
          if (batch.length >= ROUND) break;
        }
        if (!batch.length) break;
        for (let i = 0; i < batch.length; i += BATCH) {
          const part = batch.slice(i, i + BATCH);
          const vecs = await this.embedder.embed(part.map((c) => c.text), { maxTokens: PASSAGE_TOKENS });
          part.forEach((c, j) => { c.vec = quantize(vecs[j]); });
          this.dirty = true;
          // Let messages (status, searches) run between batches. The model
          // returns promises that are already settled. Without this pause,
          // the run used the process and all requests waited until it ended.
          await new Promise((r) => setImmediate(r));
          // A search runs: wait until it is done, so its query is embedded next.
          while (this.searching) await new Promise((r) => { this.resume = r; });
        }
        if (Date.now() - lastSave > SAVE_EVERY_MS) { this.save(); lastSave = Date.now(); }
      }
      this.save();
    })()
      .catch((err) => {
        this.modelError = err.message;
        this.log(`smart search model unavailable: ${err.message}`);
      })
      .finally(() => { this.embedding = null; });
    return this.embedding;
  }

  status() {
    let chunks = 0;
    let embedded = 0;
    for (const s of this.sessions.values()) {
      chunks += s.chunks.length;
      for (const c of s.chunks) if (c.vec) embedded++;
    }
    return {
      sessions: this.sessions.size,
      chunks,
      embedded,
      model: !this.embedder ? 'missing' : this.modelError ? 'error' : embedded < chunks ? 'indexing' : 'ready',
      modelError: this.modelError,
    };
  }

  // The session of a file: the file itself, or for a subagent transcript
  // (<folder>/<id>/subagents/x.jsonl), the session <folder>/<id>.jsonl.
  sessionFor(p) {
    if (this.sessions.has(p)) return p;
    let d = path.dirname(p);
    for (let i = 0; i < 4 && d.length > 1; i++) {
      if (this.sessions.has(d + '.jsonl')) return d + '.jsonl';
      d = path.dirname(d);
    }
    return null;
  }

  // The word match of each session, from 0 to 1: the mean of the best score
  // of each topic term in the files of the session (lib/index.js
  // termScores). Without a word index, the chunks of the session are used.
  // With `chat`, only the chat text counts (see lib/index.js).
  lexical(terms, candidates, chat = false) {
    const out = new Map();
    if (!terms.length) return out;
    const exps = terms.map(expand);
    if (this.wordIndex) {
      const per = this.wordIndex.termScores(exps, { chat });
      const sums = new Map();
      per.forEach((scores) => {
        const best = new Map();
        for (const [file, v] of scores) {
          const s = this.sessionFor(file);
          if (s && !(best.get(s) >= v)) best.set(s, v);
        }
        for (const [s, v] of best) sums.set(s, (sums.get(s) || 0) + v);
      });
      for (const [s, v] of sums) out.set(s, v / terms.length);
      return out;
    }
    for (const [p, s] of candidates) {
      const text = chunksOf(s, chat).map((c) => c.text.toLowerCase()).join(' ');
      let sum = 0;
      for (const e of exps) {
        if ((e.prefix && text.includes(e.prefix)) || text.includes(e.term)) sum += 1;
        else if (e.synonyms.some((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text))) sum += 0.75;
      }
      if (sum) out.set(p, sum / exps.length);
    }
    return out;
  }

  // update() (for up to waitMs), then search(). This is the same interface
  // as IndexClient.smart, to use the index in the same process.
  async smart({ waitMs = 2000, ...opts }) {
    await Promise.race([this.update(), new Promise((r) => setTimeout(r, waitMs))]);
    return this.search(opts);
  }

  // Pauses the background embedding until the returned function is called,
  // so that a search does not wait behind it.
  pause() {
    this.searching++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--this.searching === 0 && this.resume) { const r = this.resume; this.resume = null; r(); }
    };
  }

  // The ranked sessions for a natural-language query, from the session files
  // in `dirs` (all files when dirs is not given). `now` is for tests. With
  // `chat`, only user prompts and answers match (as the viewer shows them in
  // normal transcript mode), not tool calls, tool results or summaries.
  async search({ query, dirs = null, now = Date.now(), limit = 30, chat = false }) {
    const q = parseQuery(query, { now });
    const timed = Boolean(q.date || q.hours || q.days);
    const roots = dirs && dirs.map((d) => agents.toSource(d).dir);
    const inScope = (p) => !roots || roots.some((d) => p === d || p.startsWith(d.endsWith(path.sep) ? d : d + path.sep));
    const candidates = [...this.sessions].filter(([p]) => inScope(p));

    let qv = null;
    if (q.topic && this.embedder && !this.modelError) {
      try {
        [qv] = await this.embedder.embed([q.topic], { query: true, maxTokens: 64 });
      } catch (err) {
        this.modelError = err.message;
      }
    }
    const lex = this.lexical(topicTerms(q.topic), candidates, chat);

    const results = [];
    for (const [p, s] of candidates) {
      const times = s.minutes.map((m) => m * MINUTE);
      const time = timeFit(times, q);
      let topic = 1;
      let best = null;
      if (q.topic) {
        const lexS = lex.get(p) || 0;
        let sem = null;
        if (qv) {
          const sims = [];
          for (const c of chunksOf(s, chat)) {
            if (!c.vec) continue;
            const sim = dot(c.vec, qv);
            sims.push(sim);
            if (!best || sim > best.sim) best = { chunk: c, sim };
          }
          if (sims.length) {
            sims.sort((a, b) => b - a);
            const top = sims.slice(0, 3);
            sem = 0.75 * top[0] + 0.25 * (top.reduce((a, b) => a + b, 0) / top.length);
          }
        }
        // bge similarity: about 0.45 for different subjects, 0.75 or more
        // for the same subject. A rare word that matches exactly is
        // sufficient evidence alone.
        topic = sem === null ? lexS : Math.max(0.7 * clamp01((sem - 0.45) / 0.3) + 0.3 * lexS, 0.8 * lexS);
      }
      if (q.topic && topic < 0.05) continue;
      if (!q.topic && time < 0.2) continue;
      // People do not remember times exactly. The correct topic at a
      // different time is also shown, but lower.
      const score = q.topic ? topic * (timed ? 0.25 + 0.75 * time : 1) : time;
      results.push({ p, s, score, topic, time, best });
    }
    // Equal scores (queries with only a time): the most active session
    // first, then the newest.
    results.sort((a, b) => b.score - a.score || b.s.minutes.length - a.s.minutes.length || b.s.mtime - a.s.mtime);

    // Remove results that are much lower than the best match.
    const floor = results.length ? results[0].score * 0.2 : 0;
    const terms = topicTerms(q.topic);
    const out = results.filter((r) => r.score >= floor).slice(0, limit).map((r) => {
      const s = { ...r.s, chunks: chunksOf(r.s, chat) };
      // The chunk to show: the best embedding match, or else a chunk with a
      // topic word, or else the first chunk that agrees with the times.
      let chunk = r.best && r.best.chunk;
      if (!chunk && terms.length) chunk = s.chunks.find((c) => terms.some((t) => c.text.toLowerCase().includes(t)));
      if (!chunk && timed) {
        chunk = s.chunks.find((c) => c.minute !== null && dateWeight(c.minute * MINUTE, q.date) * hourWeight(c.minute * MINUTE, q.hours) >= 0.99);
      }
      if (!chunk) chunk = s.chunks[0];
      // When the session was active, limited to the activity that agrees
      // with the times.
      let mins = s.minutes;
      if (timed) {
        const fit = mins.filter((m) => dateWeight(m * MINUTE, q.date) * hourWeight(m * MINUTE, q.hours) >= 0.5);
        if (fit.length) mins = fit;
      }
      return {
        file: r.p,
        score: Math.round(r.score * 1000) / 1000,
        topicScore: Math.round(r.topic * 1000) / 1000,
        timeScore: Math.round(r.time * 1000) / 1000,
        line: chunk ? chunk.line : 1,
        snippet: chunk ? chunk.text.slice(0, 280) : '',
        snippetKind: chunk ? chunk.kind : null,
        activeFrom: mins.length ? new Date(mins[0] * MINUTE).toISOString() : null,
        activeTo: mins.length ? new Date(mins[mins.length - 1] * MINUTE).toISOString() : null,
      };
    });
    return {
      query: {
        topic: q.topic,
        labels: q.labels,
        date: q.date && { start: new Date(q.date.start).toISOString(), end: new Date(q.date.end).toISOString(), label: q.date.label },
        hours: q.hours,
        days: q.days,
        semantic: Boolean(qv),
      },
      results: out,
      status: this.status(),
    };
  }
}

module.exports = { SemanticIndex, extract, MODEL_ID };
