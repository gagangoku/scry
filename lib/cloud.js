// The cloud part of the Mac app: the signed-in account, background sync from
// the scry server, Google Drive backups, and search index updates.
// main.js makes one Cloud and gives it to the local server (lib/core.js). The
// local server gives it to the window as GET /cloud/status and
// POST /cloud/<action>.
//
// The account details are in <appDir>/account.json. The device token (for
// the scry server) and the Google refresh token (for Drive) are encrypted
// with `secrets` (Electron safeStorage, which is the macOS Keychain).
// secrets.encrypt and secrets.decrypt are async, so a Cloud is made with
// Cloud.create(): it reads and decrypts the account and the keys once. Then
// the decrypted values are in memory, and each change is encrypted and
// written in the background (one write at a time).
//
// End-to-end encryption (lib/e2e.js): each account has one key pair. The
// first Mac that signs in makes the key pair and a recovery code. It sends
// the public key and the escrow (the private key, locked with the recovery
// code) to the server. The private key stays in <appDir>/e2e-keys.json,
// encrypted with `secrets`, one entry for each account. Thus the key stays
// after sign-out, app updates and new installs (the file is not in
// Scry.app). A Mac without the key (a new Mac, or this Mac after its app
// data was deleted) asks for the recovery code. Until the user enters it,
// nothing syncs (the server keeps the lines) and nothing is backed up.
//
// Optional: the app can keep the recovery code in the same hidden Google
// Drive folder as the backup (codeInDrive). Then a new Mac gets the key when
// the user signs in. The risk: a person who gets into the user's Google
// account can also read the sessions. (The scry server still cannot, because
// it has no access to Drive.)
const fs = require('fs');
const path = require('path');
const { SyncClient } = require('./sync');
const { DriveBackup } = require('./backup');
const { fetchOrExplain } = require('./net-error');
const { UpdateChecker } = require('./update');
const { deleteProject, ProjectError } = require('./core');
const e2e = require('./e2e');

class Cloud {
  constructor({
    serverUrl, dataDir, appDir, oauth, openUrl, secrets, deviceName, index = null,
    fetchImpl = fetch, log = () => {}, syncWaitSec = 25, onSignIn = () => {},
    appVersion = '0.0.0', arch = process.arch, onTheme = () => {}, showLogFile = () => {},
    bundles = null, relaunch = () => {},
  }) {
    this.relaunch = relaunch;
    this.showLogFile = showLogFile;
    // The Appearance setting (system, light, dark) for the native window.
    this.onTheme = onTheme;
    // Each call to the server sends the app version. Thus the server can
    // refuse versions below the minimum (426).
    this.versionHeaders = { 'x-scry-app-version': appVersion };
    this.updater = new UpdateChecker({
      serverUrl, version: appVersion, arch, fetchImpl, log,
      onChange: (u) => this.onUpdateChange(u),
      bundleConfig: bundles,
      // A required update blocks the app anyway: restart into it at once.
      onBundleReady: (u) => {
        if (u.required && !this.restarting) {
          this.restarting = true;
          this.log(`restarting into the required update ${u.hot.version}`);
          this.relaunch();
        }
      },
    });
    this.onSignIn = onSignIn;
    this.serverUrl = serverUrl.replace(/\/+$/, '');
    this.dataDir = dataDir;
    this.appDir = appDir;
    this.oauth = oauth;
    this.openUrl = openUrl;
    this.secrets = secrets;
    this.deviceName = deviceName;
    this.index = index;
    this.fetch = fetchImpl;
    this.log = log;
    this.accountFile = path.join(appDir, 'account.json');
    this.keysFile = path.join(appDir, 'e2e-keys.json');
    // Read by load().
    this.account = null;
    // The decrypted e2e-keys.json: userId -> { key, escrow, pendingCode, createdAt, codeInDrive }.
    this.keys = {};
    // The last writes of account.json and e2e-keys.json: the writes of
    // each file happen one after the other.
    this.accountWrites = Promise.resolve();
    this.keyWrites = Promise.resolve();
    // { state: 'ready' | 'needs-recovery' | 'checking' | 'error', error, remote }
    this.e2e = { state: 'checking', error: null, remote: null };
    if (!oauth.configured) this.log('Google sign-in is not configured in this build');
    this.google = null; // { accessToken, expiresAt }
    this.me = null;
    this.meAt = 0;
    this.sync = new SyncClient({
      serverUrl: this.serverUrl,
      dataDir,
      stateFile: path.join(appDir, 'sync.json'),
      getToken: () => (this.account ? this.account.deviceToken : null),
      getKey: () => this.accountKey(),
      isKeyCurrent: async (key) => {
        this.e2e.state = 'checking';
        const r = await this.ensureKey();
        return r.state === 'ready' && (this.accountKey() || {}).kid === key.kid;
      },
      onApplied: async () => { if (this.index) await this.index.update(); },
      onStatus: (s) => {
        if (s.me) { this.me = s.me; this.meAt = Date.now(); }
        if (s.state === 'signed-out' && this.account) {
          this.log('the server no longer accepts this device: sign in again');
          this.account.needsSignIn = true;
        }
      },
      waitSec: syncWaitSec,
      fetchImpl,
      log,
      headers: this.versionHeaders,
      onUpdateRequired: (policy) => this.updater.apply(policy),
    });
    this.backup = new DriveBackup({
      dataDir,
      tmpDir: path.join(appDir, 'tmp'),
      stateFile: path.join(appDir, 'backup.json'),
      getAccessToken: () => this.accessToken(),
      getKey: () => this.accountKey(),
      getEscrow: () => this.keyEntry().escrow || null,
      fetchImpl,
      log,
    });
  }

  // Makes a Cloud and reads its account and keys.
  static async create(opts) {
    const cloud = new Cloud(opts);
    await cloud.load();
    return cloud;
  }

  async load() {
    this.account = await this.loadAccount();
    this.keys = await this.loadKeys();
    if (this.account) {
      this.log(`account ${this.account.email}: ${this.signedIn ? 'signed in' : this.account.deviceToken ? 'needs sign-in' : 'device token missing or unreadable (Keychain): sign in again'}`);
    } else {
      this.log('not signed in');
    }
  }

  // A value decrypted with secrets, or null if it cannot be decrypted (for
  // example, the Keychain entry is gone).
  async decryptOrNull(s, what) {
    try {
      return await this.secrets.decrypt(s);
    } catch (err) {
      this.log(`could not decrypt ${what}: ${err.message}`);
      return null;
    }
  }

  async loadAccount() {
    let a;
    try {
      a = JSON.parse(fs.readFileSync(this.accountFile, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') this.log(`could not read ${this.accountFile}: ${err.message}`);
      return null;
    }
    return {
      ...a,
      deviceToken: await this.decryptOrNull(a.deviceToken, 'the device token'),
      refreshToken: await this.decryptOrNull(a.refreshToken, 'the Google refresh token'),
    };
  }

  // Writes this.account (encrypted) to account.json. Saves happen one after
  // the other, so a sign-out right after a sign-in is the last write.
  saveAccount() {
    const a = this.account;
    const write = async () => {
      fs.mkdirSync(this.appDir, { recursive: true });
      if (!a) {
        fs.rmSync(this.accountFile, { force: true });
        return;
      }
      const data = JSON.stringify({
        userId: a.userId, email: a.email, name: a.name, picture: a.picture, signedInAt: a.signedInAt,
        deviceToken: await this.secrets.encrypt(a.deviceToken), refreshToken: await this.secrets.encrypt(a.refreshToken),
      }, null, 2);
      fs.writeFileSync(this.accountFile, data, { mode: 0o600 });
    };
    const p = this.accountWrites.then(write);
    this.accountWrites = p.catch(() => {});
    return p;
  }

  // ---------- end-to-end encryption key ----------

  readKeys() {
    try { return JSON.parse(fs.readFileSync(this.keysFile, 'utf8')); } catch (_) { return {}; }
  }

  // Decrypts e2e-keys.json. A key or code that cannot be decrypted is null
  // (as if this Mac did not have it): the user enters the recovery code.
  async loadKeys() {
    const out = {};
    for (const [userId, e] of Object.entries(this.readKeys())) {
      let key = null;
      try { key = JSON.parse((await this.decryptOrNull(e.key, `the encryption key of ${userId}`)) || 'null'); } catch (_) { key = null; }
      const pendingCode = e.pendingCode ? await this.decryptOrNull(e.pendingCode, `the recovery code of ${userId}`) : null;
      out[userId] = {
        key: e2e.checkAccountKey(key) ? key : null, escrow: e.escrow || null, pendingCode,
        createdAt: e.createdAt || null, codeInDrive: Boolean(e.codeInDrive),
      };
    }
    return out;
  }

  // The entry of this account: { key, escrow, pendingCode, createdAt,
  // codeInDrive }, decrypted.
  keyEntry() {
    if (!this.account) return {};
    return { ...(this.keys[this.account.userId] || {}) };
  }

  // Changes the entry of this account. The change is in memory at once.
  // The returned promise resolves when it is encrypted and on disk.
  writeKeyEntry(patch) {
    const userId = this.account.userId;
    const mem = { key: null, escrow: null, pendingCode: null, createdAt: null, codeInDrive: false, ...this.keys[userId] };
    for (const k of ['key', 'escrow', 'pendingCode', 'createdAt']) if (k in patch) mem[k] = patch[k] || null;
    if ('codeInDrive' in patch) mem.codeInDrive = Boolean(patch.codeInDrive);
    this.keys[userId] = mem;
    const write = async () => {
      // Encrypt only what changed. Other fields and other accounts stay as
      // they are in the file, also if this Mac cannot decrypt them.
      const enc = {};
      if ('key' in patch) enc.key = await this.secrets.encrypt(JSON.stringify(patch.key));
      if ('pendingCode' in patch) enc.pendingCode = patch.pendingCode ? await this.secrets.encrypt(patch.pendingCode) : undefined;
      const all = this.readKeys();
      const next = { ...(all[userId] || {}), ...enc };
      if ('escrow' in patch) next.escrow = patch.escrow;
      if ('createdAt' in patch) next.createdAt = patch.createdAt;
      if ('codeInDrive' in patch) next.codeInDrive = Boolean(patch.codeInDrive);
      all[userId] = next;
      fs.mkdirSync(this.appDir, { recursive: true });
      const tmp = `${this.keysFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.keysFile);
    };
    const p = this.keyWrites.then(write);
    // A failed write does not stop the next one.
    this.keyWrites = p.catch(() => {});
    return p;
  }

  // The account key, if it is on this Mac and it is the current key.
  accountKey() {
    if (!this.account || this.e2e.state !== 'ready') return null;
    return this.keyEntry().key;
  }

  // Uploads a key with a new recovery code. The app keeps the code
  // (encrypted) until the user confirms that they saved it.
  // If codeInDrive is on, the Drive copy is changed to the new code
  // immediately.
  async uploadKey(key, { replace = false } = {}) {
    const code = e2e.newRecoveryCode();
    const escrow = e2e.wrapAccountKey(key, code);
    await this.server('PUT', '/keys', { pub: key.pub, escrow, replace });
    await this.writeKeyEntry({ key, escrow, pendingCode: code, createdAt: this.keyEntry().createdAt || new Date().toISOString() });
    // The server already has the new code. Show a Drive error, but do not throw it.
    if (this.keyEntry().codeInDrive) await this.saveCodeToDrive(key.kid, code).catch(() => {});
    return code;
  }

  // Saves the code in Drive. If this fails, the app shows the error
  // (driveCodeError) and the setting stays on. The next new code, or the
  // next change of the setting, tries again.
  async saveCodeToDrive(kid, code) {
    try {
      await this.backup.saveRecoveryCode(kid, code);
      this.driveCodeError = null;
      this.log(`encryption: recovery code for ${kid} saved in Google Drive`);
    } catch (err) {
      this.driveCodeError = err.message;
      this.log(`encryption: could not save the recovery code in Google Drive: ${err.message}`);
      throw err;
    }
  }

  // Turns on or off the copy of the code in Drive. On: saves the current
  // code, after it is checked against the escrow. Off: deletes the Drive copy.
  async setCodeInDrive(on, code) {
    this.requireSignIn();
    const key = this.requireKey();
    if (!on) {
      await this.backup.deleteRecoveryCode();
      await this.writeKeyEntry({ codeInDrive: false });
      this.driveCodeError = null;
      this.log('encryption: recovery code removed from Google Drive');
      return this.status();
    }
    const c = code || this.keyEntry().pendingCode;
    if (!c) throw Object.assign(new Error('enter your recovery code'), { status: 400 });
    const escrow = this.keyEntry().escrow;
    if (!escrow) throw Object.assign(new Error('no key escrow on this Mac: make a new recovery code'), { status: 409 });
    if (e2e.unwrapAccountKey(escrow, c).kid !== key.kid) throw Object.assign(new Error('wrong recovery code'), { status: 400 });
    await this.saveCodeToDrive(key.kid, c);
    await this.writeKeyEntry({ codeInDrive: true });
    return this.status();
  }

  // The account key, from the code in Drive (if the user turned this on).
  // Returns null when there is no code, or the code is for a different key.
  async keyFromDrive(remote) {
    if (!remote || !remote.escrow) return null;
    let saved;
    try {
      if (!(await this.accessToken())) return null;
      saved = await this.backup.loadRecoveryCode();
    } catch (err) {
      this.log(`encryption: could not look for a recovery code in Google Drive: ${err.message}`);
      return null;
    }
    if (!saved || saved.kid !== remote.kid) return null;
    try {
      return { key: e2e.unwrapAccountKey(remote.escrow, saved.code), code: saved.code };
    } catch (err) {
      this.log(`encryption: the recovery code in Google Drive does not open the key: ${err.message}`);
      return null;
    }
  }

  // Makes the key of this Mac agree with the account key. Makes the key at
  // the first sign-in, and finds out if the recovery code is necessary.
  ensureKey() {
    // Do one check at a time. At the first sign-in, two checks at the same
    // time would each make a key.
    if (!this.ensuring) this.ensuring = this.checkKey().finally(() => { this.ensuring = null; });
    return this.ensuring;
  }

  async checkKey() {
    if (!this.signedIn) return this.e2e;
    const local = this.keyEntry().key;
    let remote;
    try {
      remote = await this.server('GET', '/keys');
    } catch (err) {
      if (err.status === 404) {
        remote = null;
      } else if (local) {
        // Offline: continue with the key that this Mac has.
        this.e2e = { state: 'ready', error: null, remote: this.e2e.remote };
        return this.e2e;
      } else {
        this.e2e = { state: 'error', error: err.message, remote: null };
        return this.e2e;
      }
    }
    try {
      if (remote && local && remote.kid === local.kid) {
        // Keep the escrow of the server (a newer recovery code, made on a
        // different Mac).
        if (JSON.stringify(remote.escrow) !== JSON.stringify(this.keyEntry().escrow)) await this.writeKeyEntry({ escrow: remote.escrow });
        this.e2e = { state: 'ready', error: null, remote };
      } else if (remote) {
        this.log(`encryption: the account's key ${remote.kid} is not on this Mac${local ? ` (this Mac has ${local.kid})` : ''}: recovery code needed`);
        this.e2e = { state: 'needs-recovery', error: null, remote };
      } else {
        const key = local || e2e.newAccountKey();
        await this.uploadKey(key);
        this.log(`encryption: ${local ? 'uploaded this Mac\'s' : 'set up a new'} account key ${key.kid}`);
        this.e2e = { state: 'ready', error: null, remote: null };
      }
    } catch (err) {
      if (err.status === 409) return this.checkKey(); // another Mac set one up just now
      this.e2e = { state: 'error', error: err.message, remote: null };
    }
    return this.e2e;
  }

  // Starts sync and backups when the key is on this Mac.
  async startWithKey() {
    let r = await this.ensureKey();
    let autoUnlocked = false;
    if (r.state === 'needs-recovery') {
      const found = await this.keyFromDrive(r.remote);
      if (found) {
        await this.unlock(found.key, r.remote, { codeInDrive: true });
        this.log(`encryption: key ${found.key.kid} unlocked with the recovery code saved in Google Drive`);
        r = this.e2e;
        autoUnlocked = true;
      }
    }
    if (r.state !== 'ready') {
      this.sync.stop();
      this.sync.setStatus({ state: 'needs-key', error: r.state === 'error' ? r.error : null });
      return r;
    }
    if (!this.updater.status.required) {
      this.sync.start();
      this.backup.start();
    }
    if (autoUnlocked) {
      // Same as after the user types the code: restore the Drive backup in
      // the background.
      this.autoUnlocked = { at: new Date().toISOString(), restore: null };
      this.restoreAfterUnlock().then((restore) => { this.autoUnlocked.restore = restore; });
    }
    return r;
  }

  async unlock(key, remote, { codeInDrive } = {}) {
    await this.writeKeyEntry({
      key, escrow: remote.escrow, pendingCode: null, createdAt: remote.createdAt || new Date().toISOString(),
      ...(codeInDrive !== undefined ? { codeInDrive } : {}),
    });
    this.e2e = { state: 'ready', error: null, remote };
  }

  async restoreAfterUnlock() {
    try {
      const restore = await this.backup.restore();
      if (this.index) await this.index.update();
      return restore;
    } catch (err) {
      return { error: err.message };
    }
  }

  // The recovery code opens the escrow of the account. The key is kept on
  // this Mac, sync starts again, and the Drive backup (if there is one) is
  // restored and merged.
  async recover(code) {
    this.requireSignIn();
    let remote = this.e2e.remote;
    if (!remote) remote = await this.server('GET', '/keys');
    const key = e2e.unwrapAccountKey(remote.escrow, code);
    await this.unlock(key, remote);
    this.log(`encryption: key ${key.kid} recovered with the recovery code`);
    await this.startWithKey();
    const restore = await this.restoreAfterUnlock();
    return { recovered: true, restore, status: await this.status() };
  }

  // The recovery code is lost: make a new key. Lines and backups for the old
  // key cannot be read after this. (Lines on the server go to
  // .undecryptable.) Each project needs a new token.
  async resetKey() {
    this.requireSignIn();
    const key = e2e.newAccountKey();
    const code = await this.uploadKey(key, { replace: true });
    this.log(`encryption: replaced the account key with ${key.kid}`);
    this.e2e = { state: 'ready', error: null, remote: null };
    await this.startWithKey();
    return { code, status: await this.status() };
  }

  // The token from the server, after a check that it has the public key of
  // this account. Thus a server cannot make senders encrypt to its own key.
  requireKey() {
    const key = this.accountKey();
    if (!key) throw Object.assign(new Error('the encryption key is not on this Mac yet: enter your recovery code first'), { status: 409 });
    return key;
  }

  checkToken(r) {
    const key = this.requireKey();
    if (!r || typeof r.token !== 'string' || e2e.parseToken(r.token).pub !== key.pub) {
      throw Object.assign(new Error('the server answered a token that does not carry this account\'s encryption key; not showing it'), { status: 502 });
    }
    return r;
  }

  get signedIn() {
    return Boolean(this.account && this.account.deviceToken && !this.account.needsSignIn);
  }

  start() {
    if (!this.updater.timer) this.updater.start();
    if (!this.signedIn || this.updater.status.required) return;
    this.startWithKey().catch((err) => this.log(`encryption: ${err.message}`));
  }

  stop() {
    this.sync.stop();
    this.backup.stop();
    this.updater.stop();
  }

  // A required update stops sync. When the server does not require it any
  // more (for example, the minimum is lower), sync starts again.
  onUpdateChange(u) {
    if (u.required) {
      this.log(`update required: ${u.current} is below the minimum ${u.minimum}`);
      this.sync.stop();
      // Already downloaded (it was optional until now): run it.
      if (u.hot && u.hot.state === 'ready' && !this.restarting) {
        this.restarting = true;
        this.relaunch();
      }
    } else if (this.signedIn && !this.sync.running && this.accountKey()) {
      this.sync.start();
    }
  }

  async server(method, p, body) {
    const res = await fetchOrExplain(this.fetch, this.serverUrl + p, {
      method,
      headers: {
        ...this.versionHeaders,
        ...(this.account ? { authorization: `Bearer ${this.account.deviceToken}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }, 'scry server');
    const data = await res.json().catch(() => ({}));
    if (res.status === 426) this.updater.apply(data);
    if (!res.ok && res.status === 426) throw Object.assign(new Error(data.error || 'update required'), { status: 426 });
    // Keep the status of 401, 404 (no key yet) and 409 (a different key),
    // because the app uses them. All other errors are server errors (502).
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: [401, 404, 409].includes(res.status) ? res.status : 502, serverStatus: res.status });
    return data;
  }

  // A Drive access token. It is refreshed shortly before it expires.
  async accessToken() {
    if (!this.account || !this.account.refreshToken) return null;
    if (this.google && this.google.expiresAt > Date.now() + 60 * 1000) return this.google.accessToken;
    try {
      this.google = await this.oauth.refresh(this.account.refreshToken);
    } catch (err) {
      if (err.code === 'invalid_grant') {
        // Revoked or expired: the user must sign in again to make backups.
        this.account.needsSignIn = true;
      }
      throw err;
    }
    return this.google.accessToken;
  }

  async signIn() {
    const g = await this.oauth.signIn();
    const r = await this.server('POST', '/auth/google', { credential: g.idToken, device: this.deviceName });
    if (!r.deviceToken) throw new Error('the server did not issue a device token');
    const switched = this.account && this.account.userId && this.account.userId !== r.id;
    this.stop();
    this.log(`signed in as ${r.email} (${r.id}) on ${this.deviceName}${switched ? `, switched from ${this.account.email}` : ''}`);
    if (switched || !this.account) this.sync.resetState();
    this.account = {
      userId: r.id, email: r.email, name: r.name, picture: r.picture, signedInAt: new Date().toISOString(),
      deviceToken: r.deviceToken, refreshToken: g.refreshToken,
    };
    this.google = { accessToken: g.accessToken, expiresAt: g.expiresAt };
    delete r.deviceToken;
    this.me = r;
    this.meAt = Date.now();
    await this.saveAccount();
    this.e2e = { state: 'checking', error: null, remote: null };
    if (!this.updater.timer) this.updater.start();
    await this.startWithKey().catch((err) => this.log(`encryption: ${err.message}`));
    this.onSignIn();
    return this.status();
  }

  async signOut() {
    this.log(`signing out${this.account ? ` ${this.account.email}` : ''}`);
    this.stop();
    if (this.account) {
      try { await this.server('POST', '/auth/logout', {}); } catch (_) { /* offline: forget locally anyway */ }
    }
    this.account = null;
    this.google = null;
    this.me = null;
    this.e2e = { state: 'checking', error: null, remote: null };
    await this.saveAccount();
    return this.status();
  }

  async status() {
    if (this.signedIn && Date.now() - this.meAt > 30 * 1000) {
      try { this.me = await this.server('GET', '/me'); this.meAt = Date.now(); } catch (_) { /* offline: keep the last */ }
    }
    return {
      configured: this.oauth.configured,
      serverUrl: this.serverUrl,
      dataDir: this.dataDir,
      signedIn: this.signedIn,
      needsSignIn: Boolean(this.account && this.account.needsSignIn),
      account: this.account ? { email: this.account.email, name: this.account.name, picture: this.account.picture } : null,
      me: this.signedIn ? this.me : null,
      sync: { state: this.sync.status.state, lastSyncAt: this.sync.status.lastSyncAt, error: this.sync.status.error },
      backup: this.backup.status(),
      update: this.updater.status,
      encryption: this.signedIn ? this.encryptionStatus() : null,
    };
  }

  encryptionStatus() {
    const e = this.keyEntry();
    return {
      state: this.e2e.state,
      error: this.e2e.error,
      kid: e.key ? e.key.kid : (this.e2e.remote && this.e2e.remote.kid) || null,
      createdAt: e.createdAt,
      recoveryCodePending: Boolean(e.pendingCode && this.e2e.state === 'ready'),
      codeInDrive: e.codeInDrive,
      driveCodeError: this.driveCodeError || null,
      autoUnlocked: this.autoUnlocked || null,
    };
  }

  // Deletes a project on the server first: its token stops working, and the
  // server deletes its lines that did not sync. Then deletes its sessions on
  // this Mac. A project that is only on this Mac is deleted only here.
  async deleteProject(name) {
    let onServer = true;
    try {
      await this.server('POST', '/projects/delete', { name });
    } catch (err) {
      if (err.serverStatus !== 404) throw err;
      onServer = false;
    }
    let local = true;
    try {
      deleteProject(this.dataDir, name);
    } catch (err) {
      if (!(err instanceof ProjectError) || err.status !== 404) throw err;
      local = false;
    }
    if (!onServer && !local) throw Object.assign(new Error(`no project "${name}"`), { status: 404 });
    this.log(`deleted project "${name}"${onServer ? ' on the server' : ''}${onServer && local ? ' and' : ''}${local ? ' on this Mac' : ''}`);
    if (this.index) await this.index.update();
    return { name, deleted: true };
  }

  requireSignIn() {
    if (!this.signedIn) throw Object.assign(new Error('sign in to Scry first'), { status: 401 });
  }

  // POST /cloud/<name> from the window. Logs each action and its errors,
  // but not status (the window asks for it often). Never logs bodies,
  // because they can contain tokens.
  async action(name, body = {}) {
    const what = body && body.name ? `${name} "${body.name}"` : name;
    this.log(`action ${what}`);
    try {
      return await this.runAction(name, body);
    } catch (err) {
      this.log(`action ${what} failed: ${err.message}`);
      throw err;
    }
  }

  async runAction(name, body) {
    switch (name) {
      case 'signin': return this.signIn();
      case 'signout': return this.signOut();
      case 'sync':
        this.requireSignIn();
        if (this.sync.running) await this.sync.syncNow();
        else await this.sync.syncOnce();
        return this.status();
      case 'backup':
        this.requireSignIn();
        return { result: await this.backup.backup({ force: true }), status: await this.status() };
      case 'restore': {
        this.requireSignIn();
        const result = await this.backup.restore({ code: body.code || null });
        if (this.index) await this.index.update();
        return { result, status: await this.status() };
      }
      case 'settings':
        if (body.backupFrequency) this.backup.setFrequency(String(body.backupFrequency));
        return this.status();
      case 'projects':
        this.requireSignIn();
        return this.server('GET', '/projects');
      case 'create-project':
        this.requireSignIn();
        this.requireKey();
        return this.checkToken(await this.server('POST', '/projects', { name: String(body.name || '') }));
      case 'token':
        this.requireSignIn();
        this.requireKey();
        return this.checkToken(await this.server('POST', '/projects/token', { name: String(body.name || '') }));
      // End-to-end encryption: the recovery code.
      case 'recover':
        return this.recover(String(body.code || ''));
      case 'recovery-code': {
        // The code made with the key (or a new code), until the user saves it.
        this.requireSignIn();
        return { code: this.keyEntry().pendingCode || null };
      }
      case 'recovery-code-saved': {
        // inDrive: the user also keeps it in Google Drive.
        this.requireSignIn();
        const { pendingCode, codeInDrive } = this.keyEntry();
        if (body.inDrive && pendingCode && !codeInDrive) await this.setCodeInDrive(true, pendingCode);
        else if (body.inDrive === false && codeInDrive) await this.setCodeInDrive(false);
        await this.writeKeyEntry({ pendingCode: null });
        return this.status();
      }
      case 'recovery-code-drive':
        return this.setCodeInDrive(Boolean(body.on), body.code ? String(body.code) : null);
      case 'auto-unlock-seen':
        this.autoUnlocked = null;
        return {};
      case 'new-recovery-code': {
        // Replaces the code. The old code stops working. The key does not
        // change, so tokens and data do not change.
        this.requireSignIn();
        return { code: await this.uploadKey(this.requireKey()), status: await this.status() };
      }
      case 'reset-key':
        if (body.confirm !== 'start over') throw Object.assign(new Error('confirm with "start over"'), { status: 400 });
        return this.resetKey();
      case 'delete-project':
        this.requireSignIn();
        return this.deleteProject(String(body.name || ''));
      // Subscribe (opens Stripe Checkout in the browser), or change the GB of
      // a subscription (prorated).
      case 'storage': {
        this.requireSignIn();
        const r = await this.server('POST', '/billing/storage', { gb: Number(body.gb) || 1 });
        if (r.url) {
          await this.openUrl(r.url);
          return { url: r.url };
        }
        this.me = r;
        this.meAt = Date.now();
        return this.status();
      }
      case 'portal': {
        this.requireSignIn();
        const { url } = await this.server('POST', '/billing/portal', {});
        await this.openUrl(url);
        return { url };
      }
      case 'theme': {
        const theme = ['system', 'light', 'dark'].includes(body.theme) ? body.theme : 'system';
        this.onTheme(theme);
        return { theme };
      }
      // The analytics of the account from the server (for each project and day).
      case 'analytics':
        this.requireSignIn();
        return this.server('GET', `/analytics?days=${Math.min(365, Math.max(1, Number(body.days) || 30))}`);
      case 'check-update':
        await this.updater.check();
        return this.status();
      // Runs the downloaded code bundle (cloud.update.hot.state 'ready').
      case 'restart-update':
        if (this.updater.status.hot.state !== 'ready') throw Object.assign(new Error('no update is ready to install'), { status: 409 });
        this.log(`restarting into the update ${this.updater.status.hot.version}`);
        setTimeout(() => this.relaunch(), 200);
        return {};
      case 'download-update':
        await this.openUrl(this.updater.status.downloadUrl || `${this.serverUrl}/#download`);
        return {};
      case 'show-log':
        await this.showLogFile();
        return {};
      case 'open-account':
        await this.openUrl(`${this.serverUrl}/app`);
        return {};
      default:
        throw Object.assign(new Error(`unknown action ${name}`), { status: 404 });
    }
  }
}

module.exports = { Cloud };
