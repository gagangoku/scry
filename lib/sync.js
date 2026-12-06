// Background sync for the desktop app: drains the user's spool on the scry
// server into local session files, <dataDir>/<project>/<session>.jsonl.
//
// Loop: POST /sync/pull?wait=25 (the server holds the request until new lines
// arrive, so sync is near real time without busy polling), GET each segment,
// append its lines locally, record the segment as applied, then POST
// /sync/ack so the server deletes it. A segment applied but not yet acked
// (the app quit in between) is downloaded again and skipped by id, so lines
// are never appended twice. Errors back off from 5s up to 5 minutes.
//
// Ids are only skipped when they are above lastAcked: an id the Mac already
// acked was deleted on the server, so seeing it again means the server
// numbered new lines with an old id (its database was reset or restored)
// and they are new. Each pull also sends `applied`, so the server numbers
// new segments above it.
const fs = require('fs');
const path = require('path');
const { fetchOrExplain } = require('./net-error');

function sanitizeName(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 128);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class SyncClient {
  // getToken() answers the device token (Authorization: Bearer scryd_...), or
  // null when signed out. onApplied({ lines, files }) runs after new lines land.
  // headers go on every request (the app's version); onUpdateRequired(body)
  // runs when the server refuses this app version (426), and the loop stops.
  constructor({ serverUrl, dataDir, stateFile, getToken, onApplied = () => {}, onStatus = () => {}, waitSec = 25, fetchImpl = fetch, log = () => {}, headers = {}, onUpdateRequired = () => {} }) {
    this.headers = headers;
    this.onUpdateRequired = onUpdateRequired;
    this.serverUrl = serverUrl.replace(/\/+$/, '');
    this.dataDir = dataDir;
    this.stateFile = stateFile;
    this.getToken = getToken;
    this.onApplied = onApplied;
    this.onStatus = onStatus;
    this.waitSec = waitSec;
    this.fetch = fetchImpl;
    this.log = log;
    this.state = this.loadState();
    this.status = { state: 'idle', lastSyncAt: this.state.lastSyncAt || null, error: null, me: null };
    this.running = false;
    this.abort = null;
    this.timer = null;
    this.backoff = 0;
  }

  loadState() {
    try {
      const st = { lastApplied: 0, ...JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) };
      // State from before lastAcked existed: everything applied was acked
      // except, at most, the last batch; 0 keeps every reused id safe.
      if (typeof st.lastAcked !== 'number') st.lastAcked = 0;
      return st;
    } catch (_) {
      return { lastApplied: 0, lastAcked: 0 };
    }
  }

  saveState() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state));
    fs.renameSync(tmp, this.stateFile);
  }

  // Forget progress (another account signed in: its segment ids start over).
  resetState() {
    this.log(`sync: progress reset (was applied ${this.state.lastApplied}, acked ${this.state.lastAcked})`);
    this.state = { lastApplied: 0, lastAcked: 0 };
    this.saveState();
  }

  setStatus(patch) {
    Object.assign(this.status, patch);
    this.onStatus(this.status);
  }

  async api(method, p, body, signal) {
    const token = await this.getToken();
    if (!token) throw new HttpError(401, 'signed out');
    const res = await fetchOrExplain(this.fetch, this.serverUrl + p, {
      method,
      headers: { ...this.headers, authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    }, 'scry server');
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      let data = {};
      try { data = await res.json(); msg = data.error || msg; } catch (_) { /* no body */ }
      const err = new HttpError(res.status, msg);
      err.body = data;
      throw err;
    }
    return res;
  }

  // Appends one segment's records; answers the number of lines and the files touched.
  applySegment(text) {
    const byFile = new Map();
    let bad = 0;
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      let rec;
      try { rec = JSON.parse(raw); } catch (_) { bad++; continue; }
      if (!rec || typeof rec.line !== 'string') { bad++; continue; }
      const project = sanitizeName(rec.project || '');
      if (!project) { bad++; continue; }
      const file = path.join(this.dataDir, project, (sanitizeName(rec.session || '') || 'default') + '.jsonl');
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(rec.line);
    }
    let lines = 0;
    for (const [file, list] of byFile) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(file, 'a');
      try {
        fs.writeSync(fd, list.join('\n') + '\n');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      lines += list.length;
    }
    if (bad) this.log(`sync: dropped ${bad} malformed record(s) in a segment`);
    return { lines, files: [...byFile.keys()], counts: [...byFile].map(([f, l]) => `${path.relative(this.dataDir, f)} +${l.length}`) };
  }

  // One round: pull (long-polling up to `wait` seconds), apply, ack.
  async syncOnce({ wait = 0, signal } = {}) {
    const res = await this.api('POST', `/sync/pull${wait ? `?wait=${wait}` : ''}`, { applied: this.state.lastApplied }, signal);
    const { segments, me } = await res.json();
    // An empty long poll is routine (every ~25s): log only rounds with work,
    // and the first round, so the log shows the app caught up.
    if (segments.length) {
      const bytes = segments.reduce((n, sg) => n + (sg.size || 0), 0);
      this.log(`sync: ${segments.length} segment(s) waiting (ids ${segments.map((sg) => sg.id).join(', ')}; ${bytes} bytes); applied ${this.state.lastApplied}, acked ${this.state.lastAcked}`);
    } else if (!wait) {
      this.log(`sync: nothing waiting on the server (applied ${this.state.lastApplied}, acked ${this.state.lastAcked})`);
    }
    let lines = 0;
    const files = new Set();
    const ack = [];
    for (const seg of segments) {
      // Applied but not acked (the app quit in between): skip. Anything
      // else is new, also an id at or below lastAcked (see the top).
      const pending = seg.id > this.state.lastAcked && seg.id <= this.state.lastApplied;
      if (!pending) {
        if (seg.id <= this.state.lastAcked) this.log(`sync: segment ${seg.id} reuses an acked id: the server's counter went back; applying it`);
        const text = await (await this.api('GET', `/sync/segment?id=${seg.id}`, null, signal)).text();
        const r = this.applySegment(text);
        this.log(`sync: segment ${seg.id}: ${r.lines} line(s)${r.counts.length ? ` -> ${r.counts.join(', ')}` : ''}`);
        lines += r.lines;
        r.files.forEach((f) => files.add(f));
        this.state.lastApplied = Math.max(this.state.lastApplied, seg.id);
        this.saveState();
      } else {
        this.log(`sync: segment ${seg.id}: skipped, applied before but not acked`);
      }
      ack.push(seg.id);
    }
    if (ack.length) {
      await this.api('POST', '/sync/ack', { ids: ack }, signal);
      this.state.lastAcked = Math.max(this.state.lastAcked, ...ack);
      this.log(`sync: acked ${ack.join(', ')} (deleted on the server)`);
    }
    this.state.lastSyncAt = new Date().toISOString();
    this.saveState();
    this.setStatus({ state: 'idle', lastSyncAt: this.state.lastSyncAt, error: null, me: me || this.status.me });
    if (lines) await this.onApplied({ lines, files: [...files] });
    return { lines, segments: ack.length };
  }

  // Runs the loop until stop(). Safe to call repeatedly.
  start() {
    if (this.running) return;
    this.running = true;
    this.log(`sync: started (${this.serverUrl}; applied ${this.state.lastApplied}, acked ${this.state.lastAcked}; into ${this.dataDir})`);
    this.loop();
  }

  stop() {
    if (this.running) this.log('sync: stopped');
    this.running = false;
    if (this.abort) this.abort.abort();
    clearTimeout(this.timer);
  }

  // Interrupts a long poll so the next round starts now (Sync now).
  async syncNow() {
    this.log('sync: Sync now');
    if (this.abort) this.abort.abort();
    if (!this.running) return this.syncOnce();
    return null;
  }

  async loop() {
    while (this.running) {
      this.abort = new AbortController();
      try {
        // First round returns at once (catch up); later ones long-poll,
        // which is waiting, not syncing: the status stays "Up to date".
        const wait = this.backoff === 0 && this.status.lastSyncAt ? this.waitSec : 0;
        if (!wait) this.setStatus({ state: 'syncing' });
        await this.syncOnce({ wait, signal: this.abort.signal });
        if (this.backoff) this.log('sync: recovered');
        this.backoff = 0;
      } catch (err) {
        if (!this.running) break;
        if (err.name === 'AbortError') continue; // Sync now
        if (err.status === 426) {
          this.log(`sync: paused, update required: ${err.message}`);
          this.setStatus({ state: 'update-required', error: err.message });
          this.running = false;
          this.onUpdateRequired(err.body || {});
          break;
        }
        if (err.status === 401) {
          this.log(`sync: stopped, the server refused this device (401: ${err.message})`);
          this.setStatus({ state: 'signed-out', error: null });
          this.running = false;
          break;
        }
        this.backoff = Math.min(this.backoff ? this.backoff * 2 : 5000, 5 * 60 * 1000);
        this.setStatus({ state: 'error', error: err.message });
        this.log(`sync failed, retrying in ${this.backoff / 1000}s: ${err.message}`);
        await new Promise((r) => { this.timer = setTimeout(r, this.backoff); });
      } finally {
        this.abort = null;
      }
    }
  }
}

module.exports = { SyncClient, HttpError, sanitizeName };
