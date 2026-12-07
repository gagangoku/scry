const fs = require('fs');
const path = require('path');

// The version and build details that the app shows (GET /version, the
// header badge, the macOS About window). The build workflow writes
// build-info.json at the repo root before it packages the Mac app (see
// .github/workflows/mac-app.yaml). A development checkout does not have this
// file, so the version comes from package.json and the build is "dev".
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

// The version that the app sends to the scry server (X-Scry-App-Version) and
// uses to check for updates. A released build sends its version. A
// development checkout (no build-info.json) sends "dev". Its code is the
// current checkout, not an old release, so the minimum version of the server
// does not apply. (The server and lib/update.js ignore a value that is not a
// major.minor.patch version, as for browsers.) SCRY_APP_VERSION overrides
// both. For example, use SCRY_APP_VERSION=1.0.0 to see the update screens.
function reportedVersion(info, env = process.env) {
  if (env.SCRY_APP_VERSION) return env.SCRY_APP_VERSION;
  return info.build === 'dev' ? 'dev' : info.version;
}

module.exports = { loadBuildInfo, reportedVersion };
