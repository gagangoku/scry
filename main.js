// The loader: the one file of Scry.app that a code bundle never replaces.
// It runs the newest installed code bundle (see lib/bundle.js) that is signed,
// compatible with this app and newer than it, from
// <userData>/bundles/<version>/app.js, else this app's own app.js.
//
// SCRY_NO_BUNDLES=1 always runs the app's own code. A development checkout
// (`npm start`) has no bundle public key, so it always runs its own code too.
const { app } = require('electron');
const path = require('path');
const bundles = require('./lib/bundle');
const { loadBuildInfo } = require('./lib/build-info');

const own = loadBuildInfo(__dirname);
const bundlesDir = path.join(app.getPath('userData'), 'bundles');
const shell = {
  version: own.version,
  electron: process.versions.electron,
  dependencies: require('./package.json').dependencies || {},
  publicKey: own.bundlePublicKey || null,
  bundlesDir,
};
const log = (msg) => console.log(`scry loader: ${msg}`);

let pick = null;
if (process.env.SCRY_NO_BUNDLES !== '1') {
  try {
    pick = bundles.chooseBundle({ bundlesDir, shell, publicKey: shell.publicKey, log });
  } catch (err) {
    log(`could not read installed code bundles: ${err.message}`);
  }
}

// What the app (whichever copy runs) knows about the shell it runs in.
global.scryShell = {
  ...shell,
  dir: __dirname,
  bundle: pick ? { version: pick.version, dir: pick.dir } : null,
  // The app calls this once it is up: the bundle counts as good.
  markHealthy() {
    if (!pick) return;
    try {
      bundles.markHealthy(bundlesDir, pick.version);
      // Keep the running bundle; older ones are no longer needed.
      bundles.prune(bundlesDir, [pick.version]);
    } catch (err) {
      log(`markHealthy: ${err.message}`);
    }
  },
};

// A bundle lives outside Scry.app, so Node would not find the app's npm
// dependencies from there: link <bundle>/node_modules to the app's, every
// launch (the app may have moved). Every process resolves through it,
// utility processes (the search index) included, which ignore NODE_PATH.
if (pick) {
  try {
    bundles.linkNodeModules(pick.dir, path.join(__dirname, 'node_modules'));
  } catch (err) {
    log(`could not link node_modules into code bundle ${pick.version}: ${err.message}`);
  }
}

if (pick) {
  log(`running code bundle ${pick.version} (app ${shell.version}) from ${pick.dir}`);
  try {
    require(path.join(pick.dir, 'app.js'));
  } catch (err) {
    // Failed while loading: mark it bad and start the app's own code.
    log(`code bundle ${pick.version} failed to load: ${err.stack || err.message}`);
    try {
      const st = bundles.readState(bundlesDir);
      st.bad.push(pick.version);
      st.booting = null;
      require('fs').writeFileSync(path.join(bundlesDir, 'state.json'), JSON.stringify(st, null, 2));
    } catch (_) { /* best effort */ }
    global.scryShell.bundle = null;
    require('./app.js');
  }
} else {
  require('./app.js');
}
