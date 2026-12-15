// Hot code updates for the Mac app, without reinstalling Scry.app.
//
// Scry.app is the "shell": Electron itself plus a copy of the app's code
// (app.js, lib/, public/). A code bundle is a newer copy
// of that code, published by the "Build macOS app" workflow as
// scry-bundle.tar.gz next to the DMGs, with a manifest that the server passes
// on in GET /mac/version (`bundle`):
//
//   { format, version, sha256, size, electron, dependencies, signature, url }
//
// The signature is ed25519 over signedPayload(manifest), made with the
// SCRY_BUNDLE_SIGNING_KEY repository secret; the shell carries the matching
// public key in its build-info.json (bundlePublicKey). Nothing unsigned, or
// signed with another key, is ever run.
//
// The app (lib/update.js) downloads a bundle that is newer than the code it
// runs and compatible with the shell, checks its size, hash and signature,
// and unpacks it to <userData>/bundles/<version>/ (never into Scry.app: that
// would break its signature, and the app may run from a read-only place).
// On the next launch the shell's loader (main.js) runs the newest bundle
// there that verifies, is compatible, and is newer than the shell, else the
// shell's own code. A bundle that does not reach a healthy start twice in a
// row is marked bad and skipped from then on.
//
// A bundle cannot change Electron, native modules, npm dependencies, the
// loader (main.js) or Info.plist and the icon: those need a new DMG, which
// the existing update flow (minimum / latest) still offers. Compatible means
// the same Electron major version and the same package.json dependencies.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const FORMAT = 1;
// The files a bundle must hold to be runnable.
const REQUIRED_FILES = ['app.js', 'package.json', 'lib/bundle.js'];
const MAX_BUNDLE_BYTES = 50 * 1024 * 1024;
// Starts that never reached healthy before the bundle is marked bad.
const MAX_BOOT_ATTEMPTS = 2;

// ---------- versions ----------

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? m.slice(1, 4).map(Number) : null;
}

function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i++) if (va[i] !== vb[i]) return va[i] < vb[i] ? -1 : 1;
  return 0;
}

const major = (v) => Number(String(v || '').split('.')[0]);

// Dependencies in a stable order, so that equal sets compare equal.
function sortedDeps(deps) {
  const out = {};
  for (const k of Object.keys(deps || {}).sort()) out[k] = String(deps[k]);
  return out;
}

// ---------- signing ----------

// The exact bytes that are signed: every field that decides what runs.
// (url is left out: where the bytes come from does not matter.)
function signedPayload(m) {
  return Buffer.from(JSON.stringify({
    format: m.format,
    version: m.version,
    sha256: m.sha256,
    size: m.size,
    electron: m.electron,
    dependencies: sortedDeps(m.dependencies),
  }));
}

function signManifest(manifest, privateKeyPem) {
  const signature = crypto.sign(null, signedPayload(manifest), crypto.createPrivateKey(privateKeyPem)).toString('base64');
  return { ...manifest, signature };
}

function publicKeyFromPrivate(privateKeyPem) {
  return crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' }).toString();
}

// Throws unless the manifest is well-formed and signed by publicKeyPem.
function verifyManifest(m, publicKeyPem) {
  if (!publicKeyPem) throw new Error('this build has no bundle public key');
  if (!m || typeof m !== 'object') throw new Error('no manifest');
  if (m.format !== FORMAT) throw new Error(`unknown bundle format ${m.format}`);
  if (!parseVersion(m.version)) throw new Error(`bad bundle version ${m.version}`);
  if (!/^[0-9a-f]{64}$/.test(m.sha256 || '')) throw new Error('bad bundle sha256');
  if (!Number.isInteger(m.size) || m.size <= 0 || m.size > MAX_BUNDLE_BYTES) throw new Error('bad bundle size');
  if (typeof m.signature !== 'string') throw new Error('the bundle is not signed');
  let ok = false;
  try {
    ok = crypto.verify(null, signedPayload(m), crypto.createPublicKey(publicKeyPem), Buffer.from(m.signature, 'base64'));
  } catch (_) { ok = false; }
  if (!ok) throw new Error('the bundle signature does not verify');
  return m;
}

// Why the bundle cannot run on this shell, or null when it can.
// shell: { version, electron, dependencies }
function incompatibility(m, shell) {
  if (major(m.electron) !== major(shell.electron)) {
    return `built for Electron ${m.electron}, this app has ${shell.electron}`;
  }
  if (JSON.stringify(sortedDeps(m.dependencies)) !== JSON.stringify(sortedDeps(shell.dependencies))) {
    return 'its npm dependencies differ from this app\'s';
  }
  if (compareVersions(m.version, shell.version) !== 1) {
    return `${m.version} is not newer than the installed app (${shell.version})`;
  }
  return null;
}

// ---------- tar (ustar, regular files and directories only) ----------

function tarHeader(name, size, mode, type) {
  const h = Buffer.alloc(512);
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 154);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`path too long for tar: ${name}`);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  h.write(name, 0, 100);
  h.write(oct(mode, 8), 100);
  h.write(oct(0, 8), 108);
  h.write(oct(0, 8), 116);
  h.write(oct(size, 12), 124);
  h.write(oct(0, 12), 136); // mtime 0: the same files make the same bundle
  h.fill(' ', 148, 156);
  h.write(type, 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  h.write(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(oct(sum, 7) + ' ', 148);
  return h;
}

// entries: [{ name, data: Buffer, mode }] (sorted by the caller).
function createTarGz(entries) {
  const parts = [];
  for (const e of entries) {
    parts.push(tarHeader(e.name, e.data.length, e.mode & 0o777, '0'), e.data);
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts), { level: 9 });
}

// A path inside the bundle that cannot escape it.
function safeRel(name) {
  if (!name || name.includes('\0') || name.includes('\\') || path.posix.isAbsolute(name)) return null;
  const norm = path.posix.normalize(name).replace(/\/+$/, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return null;
  return norm;
}

// Unpacks a tar.gz into destDir. Only regular files and directories are
// allowed; anything else (links, devices) or a path outside destDir fails.
function extractTarGz(buf, destDir) {
  const tar = zlib.gunzipSync(buf, { maxOutputLength: 4 * MAX_BUNDLE_BYTES });
  const str = (b, s, l) => {
    const end = b.indexOf(0, s);
    return b.toString('utf8', s, end === -1 || end > s + l ? s + l : end);
  };
  let off = 0;
  const files = [];
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (parseInt(str(h, 148, 8).trim(), 8) !== sum) throw new Error('corrupt tar header');
    const prefix = str(h, 345, 155);
    const raw = (prefix ? prefix + '/' : '') + str(h, 0, 100);
    const size = parseInt(str(h, 124, 12).trim() || '0', 8);
    const mode = parseInt(str(h, 100, 8).trim() || '644', 8);
    const type = String.fromCharCode(h[156] || 48);
    off += 512;
    if (off + size > tar.length) throw new Error('truncated tar');
    const rel = safeRel(raw);
    if (!rel) throw new Error(`unsafe path in bundle: ${raw}`);
    const dest = path.join(destDir, ...rel.split('/'));
    if (type === '5') {
      fs.mkdirSync(dest, { recursive: true });
    } else if (type === '0') {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, tar.subarray(off, off + size), { mode: mode & 0o111 ? 0o755 : 0o644 });
      files.push(rel);
    } else {
      throw new Error(`unsupported entry in bundle: ${raw} (type ${type})`);
    }
    off += Math.ceil(size / 512) * 512;
  }
  return files;
}

// ---------- making a bundle (CI: scripts/make-bundle.js) ----------

// The app's code as tar entries: package.json's build.files, minus the
// loader (main.js), which stays in the shell.
function collectBundleFiles(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const out = new Map();
  const add = (rel) => {
    const full = path.join(root, rel);
    const st = fs.statSync(full);
    out.set(rel, { name: rel, data: fs.readFileSync(full), mode: st.mode & 0o111 ? 0o755 : 0o644 });
  };
  const walk = (rel) => {
    for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = `${rel}/${d.name}`;
      if (d.isDirectory()) walk(r);
      else if (d.isFile()) add(r);
      else throw new Error(`not a regular file: ${r}`);
    }
  };
  for (const pattern of pkg.build.files) {
    // The loader stays in the shell; exclusions are node_modules (the
    // shell's: a bundle must have the same dependencies) and models.
    if (pattern === 'main.js' || pattern.startsWith('!') || pattern.startsWith('node_modules/')) continue;
    if (pattern.endsWith('/**')) walk(pattern.slice(0, -3));
    else if (fs.existsSync(path.join(root, pattern))) add(pattern);
  }
  for (const f of REQUIRED_FILES) if (!out.has(f)) throw new Error(`the bundle would be missing ${f}`);
  return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

function makeBundle({ root, electron, privateKeyPem }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const tarGz = createTarGz(collectBundleFiles(root));
  const manifest = signManifest({
    format: FORMAT,
    version: pkg.version,
    sha256: crypto.createHash('sha256').update(tarGz).digest('hex'),
    size: tarGz.length,
    electron,
    dependencies: sortedDeps(pkg.dependencies),
  }, privateKeyPem);
  return { tarGz, manifest };
}

// ---------- installed bundles (<userData>/bundles) ----------

// state.json: { bad: [versions], booting: { version, attempts } | null,
// why: { version: reason it was marked bad } }
function readState(bundlesDir) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(bundlesDir, 'state.json'), 'utf8'));
    return {
      bad: Array.isArray(s.bad) ? s.bad : [],
      booting: s.booting || null,
      why: s.why && typeof s.why === 'object' ? s.why : {},
    };
  } catch (_) {
    return { bad: [], booting: null, why: {} };
  }
}

// Marks a bundle bad: the loader never runs it again, and the app does not
// download it again (badReason).
function markBad(bundlesDir, version, reason) {
  const st = readState(bundlesDir);
  if (!st.bad.includes(version)) st.bad.push(version);
  st.why[version] = String(reason || 'it did not start');
  if (st.booting && st.booting.version === version) st.booting = null;
  writeState(bundlesDir, st);
}

// Why this version was marked bad on this Mac, or null.
function badReason(bundlesDir, version) {
  const st = readState(bundlesDir);
  return st.bad.includes(version) ? (st.why[version] || 'it did not start') : null;
}

function writeState(bundlesDir, state) {
  fs.mkdirSync(bundlesDir, { recursive: true });
  const tmp = path.join(bundlesDir, `state.json.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, path.join(bundlesDir, 'state.json'));
}

// Installed bundles that this shell may run, newest first, each
// { version, dir, manifest }; the rest with the reason in `skipped`.
function listBundles({ bundlesDir, shell, publicKey }) {
  const state = readState(bundlesDir);
  const usable = [];
  const skipped = [];
  let names = [];
  try { names = fs.readdirSync(bundlesDir); } catch (_) { /* none yet */ }
  for (const name of names) {
    if (!parseVersion(name)) continue;
    const dir = path.join(bundlesDir, name);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      verifyManifest(manifest, publicKey);
      if (manifest.version !== name) throw new Error(`holds ${manifest.version}`);
      if (state.bad.includes(name)) throw new Error('marked bad: it did not start');
      const why = incompatibility(manifest, shell);
      if (why) throw new Error(why);
      for (const f of REQUIRED_FILES) if (!fs.existsSync(path.join(dir, f))) throw new Error(`missing ${f}`);
      usable.push({ version: name, dir, manifest });
    } catch (err) {
      skipped.push({ version: name, dir, reason: err.message });
    }
  }
  usable.sort((a, b) => compareVersions(b.version, a.version));
  return { usable, skipped, state };
}

// The loader's choice at launch: the newest usable bundle, or null for the
// shell's own code. Counts the start; markHealthy() ends the count.
function chooseBundle({ bundlesDir, shell, publicKey, log = () => {} }) {
  if (!publicKey) return null;
  const st = readState(bundlesDir);
  // The last start of this bundle never became healthy, twice: give up on it.
  if (st.booting && st.booting.attempts >= MAX_BOOT_ATTEMPTS && !st.bad.includes(st.booting.version)) {
    log(`code bundle ${st.booting.version} failed to start ${st.booting.attempts} times: not using it again`);
    markBad(bundlesDir, st.booting.version, `it started ${st.booting.attempts} times without coming up`);
  }
  const { usable, skipped, state } = listBundles({ bundlesDir, shell, publicKey });
  for (const s of skipped) log(`code bundle ${s.version} skipped: ${s.reason}`);
  const pick = usable[0] || null;
  if (pick) {
    const attempts = state.booting && state.booting.version === pick.version ? state.booting.attempts + 1 : 1;
    writeState(bundlesDir, { ...state, booting: { version: pick.version, attempts } });
  } else if (state.booting) {
    writeState(bundlesDir, { ...state, booting: null });
  }
  return pick;
}

// Called by the app once it is up (local server listening, window open).
function markHealthy(bundlesDir, version) {
  const st = readState(bundlesDir);
  if (st.booting && st.booting.version === version) writeState(bundlesDir, { ...st, booting: null });
}

// Points <bundleDir>/node_modules at the shell's node_modules (a bundle
// carries none: it has the same dependencies as the shell).
function linkNodeModules(bundleDir, shellNodeModules) {
  const link = path.join(bundleDir, 'node_modules');
  let current = null;
  try { current = fs.readlinkSync(link); } catch (_) { /* none yet */ }
  if (current === shellNodeModules) return;
  fs.rmSync(link, { recursive: true, force: true });
  if (fs.existsSync(shellNodeModules)) fs.symlinkSync(shellNodeModules, link, 'dir');
}

// Removes bundles other than `keep` (versions), and stale temp dirs.
function prune(bundlesDir, keep) {
  let names = [];
  try { names = fs.readdirSync(bundlesDir); } catch (_) { return; }
  for (const name of names) {
    if (keep.includes(name) || name === 'state.json') continue;
    if (parseVersion(name) || name.startsWith('.tmp-')) {
      fs.rmSync(path.join(bundlesDir, name), { recursive: true, force: true });
    }
  }
}

// Downloads, checks and unpacks a bundle; answers its directory. Never
// leaves a half-written bundle under its version's name.
async function installBundle({ manifest, bundlesDir, shell, publicKey, fetchImpl = fetch }) {
  verifyManifest(manifest, publicKey);
  const why = incompatibility(manifest, shell);
  if (why) throw new Error(why);
  // Installing it again would only offer a restart that runs the old code.
  const bad = badReason(bundlesDir, manifest.version);
  if (bad) throw new Error(`the code bundle ${manifest.version} did not run on this Mac before (${bad})`);
  if (!/^https:\/\//.test(manifest.url || '') && !/^http:\/\/127\.0\.0\.1[:/]/.test(manifest.url || '')) {
    throw new Error('the bundle has no https url');
  }
  const final = path.join(bundlesDir, manifest.version);
  if (fs.existsSync(path.join(final, 'manifest.json'))) {
    const { usable } = listBundles({ bundlesDir, shell, publicKey });
    if (usable.some((b) => b.version === manifest.version)) return final;
    fs.rmSync(final, { recursive: true, force: true });
  }
  const res = await fetchImpl(manifest.url);
  if (!res.ok) throw new Error(`downloading the bundle: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== manifest.size) throw new Error(`the bundle is ${buf.length} bytes, expected ${manifest.size}`);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== manifest.sha256) throw new Error('the bundle\'s sha256 does not match its signed manifest');
  fs.mkdirSync(bundlesDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(bundlesDir, `.tmp-${manifest.version}-`));
  try {
    extractTarGz(buf, tmp);
    for (const f of REQUIRED_FILES) if (!fs.existsSync(path.join(tmp, f))) throw new Error(`the bundle has no ${f}`);
    const pkg = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'));
    if (pkg.version !== manifest.version) throw new Error(`the bundle's package.json says ${pkg.version}, its manifest ${manifest.version}`);
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2));
    fs.rmSync(final, { recursive: true, force: true });
    fs.renameSync(tmp, final);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return final;
}

module.exports = {
  FORMAT, MAX_BOOT_ATTEMPTS,
  compareVersions, signedPayload, signManifest, verifyManifest, publicKeyFromPrivate, incompatibility,
  createTarGz, extractTarGz, collectBundleFiles, makeBundle,
  readState, markBad, badReason, listBundles, chooseBundle, markHealthy, prune, installBundle, linkNodeModules,
};
