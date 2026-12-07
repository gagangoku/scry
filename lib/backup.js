// Google Drive backup for the Mac app. The backup is one archive of all
// synced sessions. It is in the hidden appDataFolder of the user's own Drive
// (scope drive.appdata). The app can see only its own files there, and the
// user does not see them in the Drive file list. They use the user's Drive
// storage. Each backup replaces the previous archive.
//
// Backups run on a schedule (daily, which is the default, weekly, or off).
// If no file changed since the last backup, the backup is skipped. The user
// can also start a backup. Restore downloads the archive and merges it into
// the data dir. It uses a session file from the backup only when the local
// file is missing or shorter. (Lines are only added to session files, so the
// longer file is the newer one.)
//
// The archive is end-to-end encrypted before it leaves the Mac (lib/e2e.js:
// the account key, in 1 MiB authenticated chunks). It contains the escrow of
// the key, so the recovery code of the account is sufficient to open it.
// Old backups from before encryption (a plain tar.gz) can also be restored.
// The next backup replaces them.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { fetchOrExplain } = require('./net-error');
const e2e = require('./e2e');

const run = promisify(execFile);
const NAME = 'scry-backup.tar.gz';
// The recovery code, if the user chose to keep it in Drive (lib/cloud.js).
const CODE_NAME = 'scry-recovery-code.json';
const PERIODS = { daily: 24 * 3600 * 1000, weekly: 7 * 24 * 3600 * 1000 };

function jsonlFiles(dir, base = dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue; // .scry (local registry), temp files
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...jsonlFiles(full, base));
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(path.relative(base, full));
  }
  return out;
}

class DriveBackup {
  // getAccessToken() returns a Drive access token (drive.appdata), or null
  // when the user is signed out.
  // getKey() returns the account key. getEscrow() returns its escrow, or null.
  constructor({ dataDir, tmpDir, stateFile, getAccessToken, getKey = () => null, getEscrow = () => null, api = 'https://www.googleapis.com', fetchImpl = fetch, log = () => {} }) {
    this.dataDir = dataDir;
    this.tmpDir = tmpDir;
    this.stateFile = stateFile;
    this.getAccessToken = getAccessToken;
    this.getKey = getKey;
    this.getEscrow = getEscrow;
    this.api = api;
    this.fetch = fetchImpl;
    this.log = log;
    this.state = this.loadState();
    this.busy = null;
    this.timer = null;
  }

  loadState() {
    try {
      return { frequency: 'daily', ...JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) };
    } catch (_) {
      return { frequency: 'daily' };
    }
  }

  saveState() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
  }

  status() {
    const { frequency, lastBackupAt = null, lastBackupBytes = null, lastFiles = null, error = null } = this.state;
    return { frequency, lastBackupAt, lastBackupBytes, lastFiles, error, running: this.busy ? this.busy.kind : null };
  }

  setFrequency(f) {
    if (f !== 'off' && !PERIODS[f]) throw Object.assign(new Error('frequency is daily, weekly or off'), { status: 400 });
    this.state.frequency = f;
    this.saveState();
  }

  // Changes when a session file gets larger, or is added or removed.
  fingerprint() {
    let n = 0;
    let bytes = 0;
    let latest = 0;
    for (const rel of jsonlFiles(this.dataDir)) {
      try {
        const st = fs.statSync(path.join(this.dataDir, rel));
        n++;
        bytes += st.size;
        latest = Math.max(latest, st.mtimeMs);
      } catch (_) { /* vanished */ }
    }
    return { key: `${n}:${bytes}:${Math.floor(latest)}`, files: n, bytes };
  }

  async drive(method, url, { headers = {}, body, json } = {}) {
    const token = await this.getAccessToken();
    if (!token) throw Object.assign(new Error('sign in with Google to back up'), { status: 401 });
    const res = await fetchOrExplain(this.fetch, url.startsWith('http') ? url : this.api + url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(json ? { 'content-type': 'application/json; charset=UTF-8' } : {}), ...headers },
      body: json ? JSON.stringify(json) : body,
      ...(body && typeof body.pipe === 'function' ? { duplex: 'half' } : {}),
    }, 'Google Drive');
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const d = await res.json(); msg = (d.error && d.error.message) || msg; } catch (_) { /* none */ }
      throw Object.assign(new Error(`Google Drive: ${msg}`), { status: res.status });
    }
    return res;
  }

  // A file (by default the backup) in appDataFolder, or null.
  async find(name = NAME) {
    const q = new URLSearchParams({
      spaces: 'appDataFolder',
      q: `name = '${name}' and trashed = false`,
      fields: 'files(id,name,size,modifiedTime,appProperties)',
      orderBy: 'modifiedTime desc',
    });
    const { files = [] } = await (await this.drive('GET', `/drive/v3/files?${q}`)).json();
    return files[0] || null;
  }

  exclusive(kind, fn) {
    if (this.busy) return this.busy.promise;
    const promise = fn().finally(() => { this.busy = null; });
    this.busy = { kind, promise };
    return promise;
  }

  // Puts all session files in an archive and uploads it. It replaces the
  // last backup. Returns { skipped } when nothing changed (if not force).
  backup({ force = false } = {}) {
    return this.exclusive('backup', async () => {
      const key = this.getKey();
      if (!key) throw Object.assign(new Error('backups are encrypted: the encryption key is not on this Mac yet (enter your recovery code)'), { status: 409 });
      const fp = this.fingerprint();
      // The key is part of the fingerprint. After a new key or recovery code
      // (escrow), the backup in Drive must be replaced.
      fp.key += `:${key.kid}:${(this.getEscrow() || {}).ct || ''}`;
      if (!force && fp.key === this.state.lastFingerprint) return { skipped: true };
      if (!fp.files) return { skipped: true, empty: true };
      fs.mkdirSync(this.tmpDir, { recursive: true });
      const tarball = path.join(this.tmpDir, `backup-${Date.now()}.tar.gz`);
      const archive = `${tarball}.enc`;
      try {
        // Only session files (no settings or temporary files), with relative paths.
        const list = path.join(this.tmpDir, `backup-${Date.now()}.list`);
        fs.writeFileSync(list, jsonlFiles(this.dataDir).join('\n') + '\n');
        try {
          await run('tar', ['-czf', tarball, '-C', this.dataDir, '-T', list]);
        } finally {
          fs.rmSync(list, { force: true });
        }
        e2e.encryptFile(key, this.getEscrow(), tarball, archive);
        fs.rmSync(tarball, { force: true });
        const size = fs.statSync(archive).size;
        const existing = await this.find();
        const meta = { name: NAME, appProperties: { files: String(fp.files), bytes: String(fp.bytes), createdBy: 'scry', encrypted: 'v1', kid: key.kid } };
        // Resumable upload: get an upload URL, then send the file from disk.
        const init = await this.drive(
          existing ? 'PATCH' : 'POST',
          existing ? `/upload/drive/v3/files/${existing.id}?uploadType=resumable` : '/upload/drive/v3/files?uploadType=resumable',
          {
            json: existing ? meta : { ...meta, parents: ['appDataFolder'] },
            headers: { 'x-upload-content-type': 'application/octet-stream', 'x-upload-content-length': String(size) },
          },
        );
        const location = init.headers.get('location');
        if (!location) throw new Error('Google Drive: no upload URL');
        await this.drive('PUT', location, {
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(size) },
          body: fs.createReadStream(archive),
        });
        Object.assign(this.state, {
          lastBackupAt: new Date().toISOString(), lastBackupBytes: size, lastFiles: fp.files,
          lastFingerprint: fp.key, error: null,
        });
        this.saveState();
        return { skipped: false, bytes: size, files: fp.files };
      } catch (err) {
        this.state.error = err.message;
        this.saveState();
        throw err;
      } finally {
        fs.rmSync(tarball, { force: true });
        fs.rmSync(archive, { force: true });
      }
    });
  }

  // ---------- the recovery code, opt-in ----------
  // Kept as {v, kid, code, savedAt} in the same hidden app folder. A person
  // who can read this Drive folder can then decrypt the backups. The scry
  // server cannot, because it has no access to Drive.

  async saveRecoveryCode(kid, code) {
    const body = Buffer.from(JSON.stringify({ v: 1, kid, code, savedAt: new Date().toISOString() }));
    const existing = await this.find(CODE_NAME);
    const meta = { name: CODE_NAME, appProperties: { kid, createdBy: 'scry' } };
    const init = await this.drive(
      existing ? 'PATCH' : 'POST',
      existing ? `/upload/drive/v3/files/${existing.id}?uploadType=resumable` : '/upload/drive/v3/files?uploadType=resumable',
      { json: existing ? meta : { ...meta, parents: ['appDataFolder'] }, headers: { 'x-upload-content-type': 'application/json', 'x-upload-content-length': String(body.length) } },
    );
    const location = init.headers.get('location');
    if (!location) throw new Error('Google Drive: no upload URL');
    await this.drive('PUT', location, { headers: { 'content-type': 'application/json', 'content-length': String(body.length) }, body });
  }

  // Returns { kid, code } from Drive, or null when no code is saved.
  async loadRecoveryCode() {
    const file = await this.find(CODE_NAME);
    if (!file) return null;
    const d = await (await this.drive('GET', `/drive/v3/files/${file.id}?alt=media`)).json();
    return d && typeof d.code === 'string' ? { kid: d.kid, code: d.code } : null;
  }

  async deleteRecoveryCode() {
    const file = await this.find(CODE_NAME);
    if (file) await this.drive('DELETE', `/drive/v3/files/${file.id}`);
    return Boolean(file);
  }

  // Downloads the backup and merges it. Returns { restored, kept }.
  // The account key opens an encrypted backup. If the backup was made with a
  // different key (a key that the account replaced), the recovery code of
  // that key (`code`) opens it.
  restore({ code = null } = {}) {
    return this.exclusive('restore', async () => {
      const file = await this.find();
      if (!file) throw Object.assign(new Error('no backup found in your Google Drive'), { status: 404 });
      fs.mkdirSync(this.tmpDir, { recursive: true });
      const download = path.join(this.tmpDir, `restore-${Date.now()}.bin`);
      const archive = path.join(this.tmpDir, `restore-${Date.now()}.tar.gz`);
      const out = path.join(this.tmpDir, `restore-${Date.now()}`);
      try {
        const res = await this.drive('GET', `/drive/v3/files/${file.id}?alt=media`);
        await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(download));
        const header = e2e.readBackupHeader(download);
        if (header) {
          let key = this.getKey();
          if (!key || key.kid !== header.kid) {
            if (!code || !header.escrow) {
              throw Object.assign(new Error('this backup was made with another encryption key: enter the recovery code you had then'), { status: 409, code: 'EKID' });
            }
            key = e2e.unwrapAccountKey(header.escrow, code);
          }
          e2e.decryptFile(key, download, archive);
        } else {
          fs.renameSync(download, archive); // from before encryption
        }
        fs.mkdirSync(out, { recursive: true });
        await run('tar', ['-xzf', archive, '-C', out]);
        let restored = 0;
        let kept = 0;
        for (const rel of jsonlFiles(out)) {
          // Refuse a path that goes outside the data dir.
          const dest = path.resolve(this.dataDir, rel);
          if (!dest.startsWith(path.resolve(this.dataDir) + path.sep)) continue;
          const src = path.join(out, rel);
          let local = -1;
          try { local = fs.statSync(dest).size; } catch (_) { /* missing */ }
          if (local >= fs.statSync(src).size) { kept++; continue; }
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(src, dest);
          restored++;
        }
        this.log(`restored ${restored} session(s) from the Google Drive backup of ${file.modifiedTime} (${kept} already up to date here)`);
        return { restored, kept, backupAt: file.modifiedTime };
      } finally {
        fs.rmSync(download, { force: true });
        fs.rmSync(archive, { force: true });
        fs.rmSync(out, { recursive: true, force: true });
      }
    });
  }

  // Returns true when a scheduled backup is necessary: one period after the
  // last backup, or after the last check that found no changes.
  due(now = Date.now()) {
    const period = PERIODS[this.state.frequency];
    if (!period) return false;
    const last = Math.max(Date.parse(this.state.lastBackupAt || 0) || 0, Date.parse(this.state.lastCheckedAt || 0) || 0);
    return now - last >= period;
  }

  // Checks each hour (and one time soon after start) if a backup is necessary.
  start({ checkEveryMs = 3600 * 1000, firstCheckMs = 60 * 1000 } = {}) {
    const tick = async () => {
      try {
        if (!this.due() || !this.getKey() || !(await this.getAccessToken())) return;
        const r = await this.backup();
        if (r.skipped) {
          this.state.lastCheckedAt = new Date().toISOString();
          this.saveState();
        } else {
          this.log(`backed up ${r.files} sessions (${r.bytes} bytes) to Google Drive`);
        }
      } catch (err) {
        this.log(`backup failed: ${err.message}`);
      }
    };
    this.stop();
    const loop = async () => {
      await tick();
      if (this.timer !== null) this.timer = setTimeout(loop, checkEveryMs);
    };
    this.timer = setTimeout(loop, firstCheckMs);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = { DriveBackup, BACKUP_NAME: NAME, CODE_NAME };
