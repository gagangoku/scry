// Background sync for the Mac app. It moves the lines in the user's spool on
// the scry server into session files on the Mac:
// <dataDir>/<project>/<session>.jsonl.
//
// The loop:
//   1. POST /sync/pull?wait=25. The server keeps the request open until new
//      lines arrive, so sync is almost immediate and does not poll.
//   2. GET each segment and add its lines to the local files.
//   3. Record the segment as applied.
//   4. POST /sync/ack. The server then deletes the segment.
// If the app stops between steps 3 and 4, it downloads the segment again
// and skips it by id. Thus a line is never added two times. After an error,
// the loop waits 5 seconds, then longer each time, up to 5 minutes.
//
// Lines are end-to-end encrypted (lib/e2e.js). Sync decrypts each line with
// the account key (getKey) before it writes it, so the session files on the
// Mac are plain text. Without the key, sync does not run: it does not pull or
// ack, so no data on the server is lost while the user finds the recovery
// code. If a line does not decrypt (it is for a key that the account
// replaced, or it is damaged), sync keeps it unchanged in
// <dataDir>/.undecryptable/<project>/<session>.jsonl. Plain-text lines from
// before encryption are written unchanged.
//
// Sync skips an id only when it is above lastAcked. The server deleted each
// id that the Mac acked. If such an id comes again, the server gave an old id
// to new lines (its database was reset or restored), so the lines are new.
// Each pull also sends `applied`, so the server gives new segments higher ids.
const fs = require('fs');
const path = require('path');
const { fetchOrExplain } = require('./net-error');
const e2e = require('./e2e');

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
  // getToken() returns the device token (Authorization: Bearer scryd_...), or
  // null when the user is signed out.
  // onApplied({ lines, files }) runs after new lines are written.
  // headers are sent with each request (the app version).
  // onUpdateRequired(body) runs when the server refuses this app version
  // (426). The loop then stops.
  // isKeyCurrent(key) returns true if key is still the account key. Sync
  // calls it when a segment has lines for a different key.
  constructor({ serverUrl, dataDir, stateFile, getToken, getKey = () => null, isKeyCurrent = async () => true, onApplied = () => {}, onStatus = () => {}, waitSec = 25, fetchImpl = fetch, log = () => {}, headers = {}, onUpdateRequired = () => {} }) {
    this.headers = headers;
    this.onUpdateRequired = onUpdateRequired;
    this.serverUrl = serverUrl.replace(/\/+$/, '');
    this.dataDir = dataDir;
    this.stateFile = stateFile;
    this.getToken = getToken;
    this.getKey = getKey;
    this.isKeyCurrent = isKeyCurrent;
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
      // Old state, from before lastAcked: all applied segments were acked,
      // possibly except the last batch. 0 makes all reused ids safe.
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

  // Removes the progress. Used when a different account signs in, because its
  // segment ids start again from the start.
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

  // Adds the records of one segment. Returns the number of lines and the
  // files that changed.
  applySegment(text, key = this.getKey()) {
    const byFile = new Map();
    let bad = 0;
    let undecryptable = 0;
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      let rec;
      try { rec = JSON.parse(raw); } catch (_) { bad++; continue; }
      if (!rec || typeof rec.line !== 'string') { bad++; continue; }
      const project = sanitizeName(rec.project || '');
      if (!project) { bad++; continue; }
      const session = sanitizeName(rec.session || '') || 'default';
      let line = rec.line;
      let file = path.join(this.dataDir, project, session + '.jsonl');
      if (e2e.parseEnvelope(line)) {
        try {
          line = e2e.decryptLine(key, project, session, line);
          if (line.includes('\n')) line = line.replace(/\n/g, ' ');
        } catch (err) {
          undecryptable++;
          file = path.join(this.dataDir, '.undecryptable', project, session + '.jsonl');
          this.log(`sync: a line of ${project}/${session} does not decrypt (${err.message}); kept in .undecryptable`);
        }
      }
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(line);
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
    lines -= undecryptable;
    return { lines, undecryptable, files: [...byFile.keys()].filter((f) => !f.includes(`${path.sep}.undecryptable${path.sep}`)), counts: [...byFile].map(([f, l]) => `${path.relative(this.dataDir, f)} +${l.length}`) };
  }

  hasForeignLines(text, key) {
    for (const raw of text.split('\n')) {
      if (!raw.includes('"kid')) continue;
      try {
        const env = e2e.parseEnvelope(JSON.parse(raw).line);
        if (env && env.kid !== key.kid) return true;
      } catch (_) { /* malformed: applySegment counts it */ }
    }
    return false;
  }

  // One round: pull (wait for lines for up to `wait` seconds), apply, ack.
  async syncOnce({ wait = 0, signal } = {}) {
    const key = this.getKey();
    if (!key) throw Object.assign(new Error('the encryption key is not on this Mac yet: enter your recovery code'), { code: 'ENOKEY' });
    const res = await this.api('POST', `/sync/pull${wait ? `?wait=${wait}` : ''}`, { applied: this.state.lastApplied }, signal);
    const { segments, me } = await res.json();
    // An empty pull is normal (about every 25 s). Log only the first round
    // and rounds that have lines, so the log shows when the app is current.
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
      // Applied but not acked (the app stopped between the two): skip it.
      // All other segments are new, also an id at or below lastAcked (see
      // the top of this file).
      const pending = seg.id > this.state.lastAcked && seg.id <= this.state.lastApplied;
      if (!pending) {
        if (seg.id <= this.state.lastAcked) this.log(`sync: segment ${seg.id} reuses an acked id: the server's counter went back; applying it`);
        const text = await (await this.api('GET', `/sync/segment?id=${seg.id}`, null, signal)).text();
        // Lines for a different key. If the account has a new key (the user
        // started again on a different Mac), stop here and do not ack until
        // this Mac has the key. Lines for an old, replaced key go to
        // .undecryptable.
        if (this.hasForeignLines(text, key) && !(await this.isKeyCurrent(key))) {
          throw Object.assign(new Error('the account has a new encryption key: enter its recovery code'), { code: 'ENOKEY' });
        }
        const r = this.applySegment(text, key);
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

  // Runs the loop until stop(). You can call it more than one time.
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

  // Stops the current pull so the next round starts now (Sync now).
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
        // The first round returns immediately (to get all old lines). Later
        // rounds wait for new lines. Waiting is not syncing, so the status
        // stays "Up to date".
        const wait = this.backoff === 0 && this.status.lastSyncAt ? this.waitSec : 0;
        if (!wait) this.setStatus({ state: 'syncing' });
        await this.syncOnce({ wait, signal: this.abort.signal });
        if (this.backoff) this.log('sync: recovered');
        this.backoff = 0;
      } catch (err) {
        if (!this.running) break;
        if (err.name === 'AbortError') continue; // Sync now
        if (err.code === 'ENOKEY') {
          this.log('sync: paused until the encryption key is on this Mac');
          this.setStatus({ state: 'needs-key', error: err.message });
          this.running = false;
          break;
        }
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
