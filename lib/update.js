// The update policy of the Mac app. The scry server sends it: `minimum` comes
// from LaunchDarkly and `latest` from the latest.json of the newest release.
// Below `minimum`, the app must update: the window is blocked, sync stops,
// and the server refuses the calls of the app with 426. Below `latest`, the
// app shows the update but continues to work. The app gets the policy at
// launch, every 5 minutes, and each time the server sends 426.
const { fetchOrExplain } = require('./net-error');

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
  constructor({ serverUrl, version, arch = process.arch, fetchImpl = fetch, onChange = () => {}, log = () => {} }) {
    this.serverUrl = serverUrl.replace(/\/+$/, '');
    this.arch = arch;
    this.fetch = fetchImpl;
    this.onChange = onChange;
    this.log = log;
    this.timer = null;
    this.status = {
      current: version, minimum: '', latest: '', notes: '',
      required: false, available: false, downloadUrl: null, checkedAt: null, error: null,
    };
  }

  // Applies a policy ({ minimum, latest, notes, download }) from /mac/version
  // or from a 426 response.
  apply(policy = {}) {
    const before = JSON.stringify([this.status.required, this.status.available, this.status.latest, this.status.minimum]);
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
    if (JSON.stringify([this.status.required, this.status.available, this.status.latest, this.status.minimum]) !== before) {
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

  start(everyMs = 5 * 60 * 1000) {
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
