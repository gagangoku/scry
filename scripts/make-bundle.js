#!/usr/bin/env node
// Builds and signs the code bundle for hot updates (lib/bundle.js).
//
//   SCRY_BUNDLE_SIGNING_KEY=<ed25519 private key, PEM> \
//     node scripts/make-bundle.js <out dir> <download url>
//
// Writes <out dir>/scry-bundle.tar.gz and <out dir>/bundle.json (the signed
// manifest, with the url). Run it after build-info.json is written, so the
// bundle carries the same build details as the DMGs.
//
//   node scripts/make-bundle.js --public-key
//
// prints the public key for build-info.json (bundlePublicKey).
const fs = require('fs');
const path = require('path');
const { makeBundle, publicKeyFromPrivate, verifyManifest } = require('../lib/bundle');

const key = process.env.SCRY_BUNDLE_SIGNING_KEY;
if (!key) {
  console.error('SCRY_BUNDLE_SIGNING_KEY is not set');
  process.exit(1);
}
const root = path.join(__dirname, '..');

if (process.argv[2] === '--public-key') {
  process.stdout.write(publicKeyFromPrivate(key));
  process.exit(0);
}

const [outDir, url] = process.argv.slice(2);
if (!outDir || !url) {
  console.error('usage: node scripts/make-bundle.js <out dir> <download url>');
  process.exit(1);
}
const electron = require(path.join(root, 'node_modules', 'electron', 'package.json')).version;
const { tarGz, manifest } = makeBundle({ root, electron, privateKeyPem: key });
verifyManifest(manifest, publicKeyFromPrivate(key));
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'scry-bundle.tar.gz'), tarGz);
fs.writeFileSync(path.join(outDir, 'bundle.json'), JSON.stringify({ ...manifest, url }, null, 2) + '\n');
console.log(`bundle ${manifest.version}: ${tarGz.length} bytes, sha256 ${manifest.sha256}, Electron ${electron}`);
