// The desktop app's cloud side: the signed-in account, background sync from
// the scry server, Google Drive backups, and keeping the search index fresh.
// main.js creates one Cloud and hands it to the local server (lib/core.js),
// which exposes it to the UI as GET /cloud/status and POST /cloud/<action>.
//
// Account details live in <appDir>/account.json; the device token (for the
// scry server) and the Google refresh token (for Drive) are encrypted with
// `secrets` (Electron safeStorage, i.e. the macOS Keychain).
const fs = require('fs');
const path = require('path');
const { SyncClient } = require('./sync');
const { DriveBackup } = require('./backup');
const { fetchOrExplain } = require('./net-error');
const { UpdateChecker } = require('./update');
const { deleteProject, ProjectError } = require('./core');

class Cloud {
  constructor({
    serverUrl, dataDir, appDir, oauth, openUrl, secrets, deviceName, index = null,
    fetchImpl = fetch, log = () => {}, syncWaitSec = 25, onSignIn = () => {},
    appVersion = '0.0.0', arch = process.arch, onTheme = () => {}, showLogFile = () => {},
  }) {
    this.showLogFile = showLogFile;
    // Appearance from the UI (system, light, dark) for the native window.
    this.onTheme = onTheme;
    // Every call to the server says which app version is calling, so the
    // server can refuse versions below the minimum (426).
    this.versionHeaders = { 'x-scry-app-version': appVersion };
    this.updater = new UpdateChecker({
      serverUrl, version: appVersion, arch, fetchImpl, log,
      onChange: (u) => this.onUpdateChange(u),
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
    this.account = this.loadAccount();
    if (this.account) {
      this.log(`account ${this.account.email}: ${this.signedIn ? 'signed in' : this.account.deviceToken ? 'needs sign-in' : 'device token missing or unreadable (Keychain): sign in again'}`);
    } else {
      this.log('not signed in');
    }
    if (!oauth.configured) this.log('Google sign-in is not configured in this build');
    this.google = null; // { accessToken, expiresAt }
    this.me = null;
    this.meAt = 0;
    this.sync = new SyncClient({
      serverUrl: this.serverUrl,
      dataDir,
      stateFile: path.join(appDir, 'sync.json'),
      getToken: () => (this.account ? this.account.deviceToken : null),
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
      fetchImpl,
      log,
    });
  }

  loadAccount() {
    try {
      const a = JSON.parse(fs.readFileSync(this.accountFile, 'utf8'));
      return { ...a, deviceToken: this.secrets.decrypt(a.deviceToken), refreshToken: this.secrets.decrypt(a.refreshToken) };
    } catch (err) {
      if (err.code !== 'ENOENT') this.log(`could not read ${this.accountFile}: ${err.message}`);
      return null;
    }
  }

  saveAccount() {
    fs.mkdirSync(this.appDir, { recursive: true });
    if (!this.account) {
      fs.rmSync(this.accountFile, { force: true });
      return;
    }
    const a = this.account;
    fs.writeFileSync(this.accountFile, JSON.stringify({
      userId: a.userId, email: a.email, name: a.name, picture: a.picture, signedInAt: a.signedInAt,
      deviceToken: this.secrets.encrypt(a.deviceToken), refreshToken: this.secrets.encrypt(a.refreshToken),
    }, null, 2), { mode: 0o600 });
  }

  get signedIn() {
    return Boolean(this.account && this.account.deviceToken && !this.account.needsSignIn);
  }

  start() {
    if (!this.updater.timer) this.updater.start();
    if (!this.signedIn || this.updater.status.required) return;
    this.sync.start();
    this.backup.start();
  }

  stop() {
    this.sync.stop();
    this.backup.stop();
    this.updater.stop();
  }

  // A required update stops sync; once the server no longer requires it
  // (e.g. the minimum was lowered), sync resumes.
  onUpdateChange(u) {
    if (u.required) {
      this.log(`update required: ${u.current} is below the minimum ${u.minimum}`);
      this.sync.stop();
    } else if (this.signedIn && !this.sync.running) {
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
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status === 401 ? 401 : 502, serverStatus: res.status });
    return data;
  }

  // A Drive access token, refreshed when it is about to expire.
  async accessToken() {
    if (!this.account || !this.account.refreshToken) return null;
    if (this.google && this.google.expiresAt > Date.now() + 60 * 1000) return this.google.accessToken;
    try {
      this.google = await this.oauth.refresh(this.account.refreshToken);
    } catch (err) {
      if (err.code === 'invalid_grant') {
        // Revoked or expired: the user has to sign in again for backups.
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
    this.saveAccount();
    this.start();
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
    this.saveAccount();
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
    };
  }

  // Deletes a project on the server first (its token stops working and
  // lines still waiting there are dropped, so none arrive afterwards), then
  // its sessions on this Mac. A project only on this Mac (from before
  // projects lived on the server) is deleted here alone.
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

  // POST /cloud/<name> from the UI. Logs each action but status (polled)
  // and its failures; never bodies, which can hold tokens.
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
        const result = await this.backup.restore();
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
        return this.server('POST', '/projects', { name: String(body.name || '') });
      case 'token':
        this.requireSignIn();
        return this.server('POST', '/projects/token', { name: String(body.name || '') });
      case 'delete-project':
        this.requireSignIn();
        return this.deleteProject(String(body.name || ''));
      // Subscribe (opens Stripe Checkout in the browser) or change the GB
      // of an existing subscription (in place, prorated).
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
      // The account's analytics from the server (per project, per day).
      case 'analytics':
        this.requireSignIn();
        return this.server('GET', `/analytics?days=${Math.min(365, Math.max(1, Number(body.days) || 30))}`);
      case 'check-update':
        await this.updater.check();
        return this.status();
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
