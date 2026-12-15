// The update policy of the Mac app. The scry server sends it: `minimum` comes
// from LaunchDarkly and `latest` from the latest.json of the newest release.
// Below `minimum`, the app must update: the window is blocked, sync stops,
// and the server refuses the calls of the app with 426. Below `latest`, the
// app shows the update but continues to work. The app gets the policy at
// launch, at a fixed interval (lib/config.js), and each time the server
// sends 426.
//
// When the server also offers a code bundle for the latest version (policy
// .bundle, see lib/bundle.js) and it can run on this app, it is downloaded
// in the background: `hot` says how that went. A ready bundle runs from the
// next launch (Restart to update); a required update restarts by itself.
// Otherwise, the update is the DMG (downloadUrl), as before.
const { fetchOrExplain } = require('./net-error');
const bundles = require('./bundle');
const config = require('./config');

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim());
  return m ? m.slice(1, 4).map(Number) : null;
}

// Returns -1, 0 or 1. Returns null when a or b is not a major.minor.patch
// version.
function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i++) if (va[i] !== vb[i]) return va[i] < vb[i] ? -1 : 1;
  return 0;
}

const below = (v, bound) => compareVersions(v, bound) === -1;

class UpdateChecker {
  // bundleConfig: { dir, publicKey, shell: { version, electron, dependencies } },
  // or null for no hot updates.
  constructor({
    serverUrl, version, arch = process.arch, fetchImpl = fetch, onChange = () => {}, log = () => {},
    bundleConfig = null, onBundleReady = () => {},
  }) {
    this.serverUrl = serverUrl.replace(/\/+$/, '');
    this.arch = arch;
    this.fetch = fetchImpl;
    this.onChange = onChange;
    this.log = log;
    this.timer = null;
    this.bundleConfig = bundleConfig;
    this.onBundleReady = onBundleReady;
    this.installing = null; // the version being downloaded
    this.status = {
      current: version, minimum: '', latest: '', notes: '',
      required: false, available: false, downloadUrl: null, checkedAt: null, error: null,
      // Hot update: state is off (no hot updates in this app), none (no
      // bundle on offer), incompatible (needs the DMG), downloading, ready
      // (restart to run it) or error.
      hot: { state: bundleConfig ? 'none' : 'off', version: null, error: null },
    };
  }

  // Answers whether the bundle on offer can be installed here, and starts
  // the download when it can.
  considerBundle(manifest) {
    const hot = this.status.hot;
    if (!this.bundleConfig || !this.status.available) return;
    if (!manifest || manifest.version !== this.status.latest) {
      if (hot.state !== 'ready' && hot.state !== 'downloading') Object.assign(hot, { state: 'none', version: null, error: null });
      return;
    }
    if (hot.version === manifest.version && ['downloading', 'ready'].includes(hot.state)) return;
    const { dir, publicKey, shell } = this.bundleConfig;
    let why = null;
    try {
      bundles.verifyManifest(manifest, publicKey);
      why = bundles.incompatibility(manifest, shell);
      // It was installed before and did not start: restarting would run
      // the old code again. The DMG it is.
      const bad = why ? null : bundles.badReason(dir, manifest.version);
      if (bad) why = `it did not run on this Mac before: ${bad}`;
    } catch (err) {
      why = err.message;
    }
    if (why) {
      if (hot.state !== 'incompatible' || hot.version !== manifest.version) this.log(`update ${manifest.version}: no hot update (${why}); the DMG is needed`);
      Object.assign(hot, { state: 'incompatible', version: manifest.version, error: why });
      return;
    }
    Object.assign(hot, { state: 'downloading', version: manifest.version, error: null });
    this.installing = manifest.version;
    this.log(`update ${manifest.version}: downloading the code bundle`);
    bundles.installBundle({ manifest, bundlesDir: dir, shell, publicKey, fetchImpl: this.fetch })
      .then(() => {
        if (this.installing !== manifest.version) return;
        this.log(`update ${manifest.version}: ready, runs from the next launch`);
        Object.assign(hot, { state: 'ready', version: manifest.version, error: null });
        this.onChange(this.status);
        this.onBundleReady(this.status);
      })
      .catch((err) => {
        if (this.installing !== manifest.version) return;
        this.log(`update ${manifest.version}: code bundle failed: ${err.message}`);
        Object.assign(hot, { state: 'error', version: manifest.version, error: err.message });
        this.onChange(this.status);
      })
      .finally(() => { if (this.installing === manifest.version) this.installing = null; });
  }

  // Applies a policy ({ minimum, latest, notes, download, bundle }) from /mac/version
  // or from a 426 answer.
  apply(policy = {}) {
    const key = () => JSON.stringify([this.status.required, this.status.available, this.status.latest, this.status.minimum, this.status.hot.state]);
    const before = key();
    const download = policy.download || {};
    Object.assign(this.status, {
      minimum: policy.minimum || '',
      latest: policy.latest || '',
      notes: policy.notes || '',
      required: below(this.status.current, policy.minimum),
      available: below(this.status.current, policy.latest),
      downloadUrl: download[this.arch] || download.arm64 || null,
      checkedAt: new Date().toISOString(),
      error: null,
    });
    // A 426 answer carries no bundle: keep what is known.
    if ('bundle' in policy) this.considerBundle(policy.bundle);
    if (key() !== before) {
      this.onChange(this.status);
    }
    return this.status;
  }

  async check() {
    try {
      const res = await fetchOrExplain(this.fetch, `${this.serverUrl}/mac/version?version=${encodeURIComponent(this.status.current)}`, {}, 'update check');
      if (!res.ok) throw new Error(`update check: HTTP ${res.status}`);
      return this.apply(await res.json());
    } catch (err) {
      // Offline: keep the last policy (a required update stays required).
      this.status.error = err.message;
      this.log(err.message);
      return this.status;
    }
  }

  start(everyMs = config.updateCheckIntervalMs) {
    this.stop();
    this.check();
    this.timer = setInterval(() => this.check(), everyMs);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { UpdateChecker, compareVersions };
