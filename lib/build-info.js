const fs = require('fs');
const path = require('path');

// Version and build details shown in the app (GET /version, the header badge,
// the macOS About panel). CI writes build-info.json at the repo root before
// packaging the mac app (see .github/workflows/mac-app.yaml); a dev checkout
// has none, so the version comes from package.json and the build is "dev".
function loadBuildInfo(root = path.join(__dirname, '..')) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  let built = {};
  try {
    built = JSON.parse(fs.readFileSync(path.join(root, 'build-info.json'), 'utf8'));
  } catch (_) { /* dev checkout */ }
  return {
    version: pkg.version,
    build: 'dev',
    commit: null,
    builtAt: null,
    ...built,
  };
}

// The version the app reports to the scry server (X-Scry-App-Version) and
// checks for updates with. A released build reports its version. A
// development checkout (no build-info.json) reports "dev": its code is what
// is checked out, not an old release, so the server's minimum version does
// not apply to it (the server and lib/update.js skip what is not a
// major.minor.patch version, as for browsers). SCRY_APP_VERSION overrides
// both, e.g. SCRY_APP_VERSION=1.0.0 to try the update screens.
function reportedVersion(info, env = process.env) {
  if (env.SCRY_APP_VERSION) return env.SCRY_APP_VERSION;
  return info.build === 'dev' ? 'dev' : info.version;
}

module.exports = { loadBuildInfo, reportedVersion };
