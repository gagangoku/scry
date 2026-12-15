// Hot code updates (lib/bundle.js, lib/update.js): making, signing,
// verifying, installing and choosing code bundles.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const b = require('../lib/bundle');
const { UpdateChecker } = require('../lib/update');

const ROOT = path.join(__dirname, '..');
const pem = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
};

// A copy of the app's code with another version, as CI would build it.
function appCopy(tmp, version) {
  const dir = fs.mkdtempSync(path.join(tmp, 'src-'));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  pkg.version = version;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  for (const f of pkg.build.files) {
    const name = f.replace(/\/\*\*$/, '');
    if (name === 'package.json' || name.startsWith('!') || !fs.existsSync(path.join(ROOT, name))) continue;
    fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  }
  return dir;
}

function serve(routes) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const r = routes[req.url.split('?')[0]];
      if (!r) { res.statusCode = 404; res.end(); return; }
      const body = typeof r === 'function' ? r(req) : r;
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function until(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out: ${what}`);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-bundle-'));
  const key = pem();
  const other = pem();
  const ELECTRON = '33.2.0';
  const shell = { version: '1.1.0', electron: '33.4.1', dependencies: require('../package.json').dependencies || {} };

  // ---------- make and verify ----------
  const v2 = makeAt('1.2.0');
  function makeAt(version, opts = {}) {
    return b.makeBundle({ root: appCopy(tmp, version), electron: opts.electron || ELECTRON, privateKeyPem: key.priv });
  }
  assert.strictEqual(b.publicKeyFromPrivate(key.priv), key.pub);
  b.verifyManifest(v2.manifest, key.pub);
  assert.strictEqual(v2.manifest.version, '1.2.0');
  assert.strictEqual(v2.manifest.size, v2.tarGz.length);
  // Deterministic: the same files make the same bytes.
  assert.strictEqual(makeAt('1.2.0').manifest.sha256, v2.manifest.sha256);
  assert.throws(() => b.verifyManifest(v2.manifest, other.pub), /signature/);
  assert.throws(() => b.verifyManifest({ ...v2.manifest, version: '9.0.0' }, key.pub), /signature/);
  assert.throws(() => b.verifyManifest({ ...v2.manifest, electron: '40.0.0' }, key.pub), /signature/);
  assert.throws(() => b.verifyManifest({ ...v2.manifest, signature: undefined }, key.pub), /not signed/);
  assert.throws(() => b.verifyManifest(v2.manifest, null), /no bundle public key/);

  // What goes in: the app's code, not the loader.
  const files = b.collectBundleFiles(ROOT).map((e) => e.name);
  for (const f of ['app.js', 'package.json', 'lib/bundle.js', 'lib/update.js', 'public/app.html', 'lib/agents.js']) {
    assert.ok(files.includes(f), `bundle has ${f}`);
  }
  assert.ok(!files.includes('main.js'), 'the loader stays in the shell');

  // ---------- compatibility ----------
  assert.strictEqual(b.incompatibility(v2.manifest, shell), null);
  assert.match(b.incompatibility(v2.manifest, { ...shell, electron: '34.0.0' }), /Electron/);
  assert.match(b.incompatibility(v2.manifest, { ...shell, dependencies: { leftpad: '1.0.0' } }), /dependencies/);
  assert.match(b.incompatibility(v2.manifest, { ...shell, version: '1.2.0' }), /not newer/);
  assert.match(b.incompatibility(v2.manifest, { ...shell, version: '1.3.0' }), /not newer/);

  // ---------- tar safety ----------
  const evil = (name, type = '0') => {
    const data = Buffer.from('x');
    const tar = b.createTarGz([{ name: 'ok.txt', data, mode: 0o644 }]);
    const raw = zlib.gunzipSync(tar);
    const h = raw.subarray(0, 512);
    h.fill(0, 0, 100);
    h.write(name, 0, 100);
    h[156] = type.charCodeAt(0);
    h.fill(' ', 148, 156);
    let sum = 0;
    for (const x of h) sum += x;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return zlib.gzipSync(raw);
  };
  const out = fs.mkdtempSync(path.join(tmp, 'x-'));
  assert.throws(() => b.extractTarGz(evil('../escape.txt'), out), /unsafe path/);
  assert.throws(() => b.extractTarGz(evil('/etc/passwd'), out), /unsafe path/);
  assert.throws(() => b.extractTarGz(evil('a/../../escape.txt'), out), /unsafe path/);
  assert.throws(() => b.extractTarGz(evil('link', '2'), out), /unsupported entry/);
  assert.ok(!fs.existsSync(path.join(tmp, 'escape.txt')));
  // Long paths and modes survive a round trip.
  const long = `${'d'.repeat(80)}/${'e'.repeat(80)}/file.js`;
  b.extractTarGz(b.createTarGz([{ name: long, data: Buffer.from('hi'), mode: 0o755 }]), out);
  assert.strictEqual(fs.readFileSync(path.join(out, long), 'utf8'), 'hi');
  assert.ok(fs.statSync(path.join(out, long)).mode & 0o100, 'executable bit kept');

  // ---------- install ----------
  const bad = Buffer.from(v2.tarGz);
  bad[bad.length - 5] ^= 1;
  const srv = await serve({ '/v2.tgz': v2.tarGz, '/bad.tgz': bad });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const bundlesDir = path.join(tmp, 'userData', 'bundles');
  const cfg = { bundlesDir, shell, publicKey: key.pub };

  await assert.rejects(b.installBundle({ ...cfg, manifest: { ...v2.manifest, url: `${base}/bad.tgz` } }), /sha256/);
  await assert.rejects(b.installBundle({ ...cfg, manifest: { ...v2.manifest, url: `${base}/v2.tgz` }, publicKey: other.pub }), /signature/);
  await assert.rejects(b.installBundle({ ...cfg, manifest: { ...v2.manifest, url: 'http://example.com/x' } }), /https/);
  assert.deepStrictEqual(fs.existsSync(bundlesDir) ? fs.readdirSync(bundlesDir) : [], [], 'nothing left behind by failed installs');

  const dir = await b.installBundle({ ...cfg, manifest: { ...v2.manifest, url: `${base}/v2.tgz` } });
  assert.strictEqual(dir, path.join(bundlesDir, '1.2.0'));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'lib', 'bundle.js'), 'utf8'), fs.readFileSync(path.join(ROOT, 'lib', 'bundle.js'), 'utf8'));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '1.2.0');
  assert.strictEqual(fs.statSync(path.join(dir, 'lib', 'bundle.js')).mode & 0o111, 0, 'plain files stay non-executable');
  // The bundle resolves npm dependencies through the shell's node_modules,
  // relinked when the app moves.
  const nm1 = path.join(tmp, 'app1', 'node_modules');
  const nm2 = path.join(tmp, 'app2', 'node_modules');
  for (const d of [nm1, nm2]) fs.mkdirSync(d, { recursive: true });
  b.linkNodeModules(dir, nm1);
  b.linkNodeModules(dir, nm1);
  assert.strictEqual(fs.readlinkSync(path.join(dir, 'node_modules')), nm1);
  b.linkNodeModules(dir, nm2);
  assert.strictEqual(fs.readlinkSync(path.join(dir, 'node_modules')), nm2);
  // Installing again is a no-op.
  assert.strictEqual(await b.installBundle({ ...cfg, manifest: { ...v2.manifest, url: `${base}/v2.tgz` } }), dir);

  // ---------- choosing at launch ----------
  const choose = (s = shell) => b.chooseBundle({ bundlesDir, shell: s, publicKey: key.pub });
  assert.strictEqual(choose().version, '1.2.0');
  assert.strictEqual(b.chooseBundle({ bundlesDir, shell, publicKey: null }), null, 'no key: own code');
  assert.strictEqual(choose({ ...shell, version: '1.2.0' }), null, 'a DMG at the same version wins');
  assert.strictEqual(choose({ ...shell, electron: '34.0.0' }), null, 'another Electron: own code');
  b.markHealthy(bundlesDir, '1.2.0');

  // A newer one is preferred; a tampered one is skipped.
  const v3 = makeAt('1.3.0');
  const srv3 = await serve({ '/v3.tgz': v3.tarGz });
  await b.installBundle({ ...cfg, manifest: { ...v3.manifest, url: `http://127.0.0.1:${srv3.address().port}/v3.tgz` } });
  assert.strictEqual(choose().version, '1.3.0');
  b.markHealthy(bundlesDir, '1.3.0');
  const m3 = path.join(bundlesDir, '1.3.0', 'manifest.json');
  const good = fs.readFileSync(m3, 'utf8');
  fs.writeFileSync(m3, JSON.stringify({ ...JSON.parse(good), signature: v2.manifest.signature }));
  assert.strictEqual(choose().version, '1.2.0', 'a bad signature on disk is skipped');
  b.markHealthy(bundlesDir, '1.2.0');
  fs.writeFileSync(m3, good);

  // Two starts that never became healthy: marked bad, back to the next one.
  assert.strictEqual(choose().version, '1.3.0');
  assert.strictEqual(choose().version, '1.3.0');
  assert.strictEqual(choose().version, '1.2.0', 'gave up on 1.3.0 after two failed starts');
  assert.deepStrictEqual(b.readState(bundlesDir).bad, ['1.3.0']);
  assert.match(b.badReason(bundlesDir, '1.3.0'), /without coming up/);
  // A bad bundle is not downloaded again: a restart would run the old code.
  await assert.rejects(b.installBundle({ ...cfg, manifest: { ...v3.manifest, url: `http://127.0.0.1:${srv3.address().port}/v3.tgz` } }), /did not run on this Mac/);
  const ucBad = new UpdateChecker({ serverUrl: 'http://127.0.0.1:1', version: '1.2.0', bundleConfig: { dir: bundlesDir, publicKey: key.pub, shell } });
  ucBad.apply({ minimum: '1.0.0', latest: '1.3.0', bundle: { ...v3.manifest, url: 'https://x/v3.tgz' } });
  assert.strictEqual(ucBad.status.hot.state, 'incompatible', 'a bad bundle is never offered as ready');
  assert.match(ucBad.status.hot.error, /did not run on this Mac/);
  b.markHealthy(bundlesDir, '1.2.0');
  assert.strictEqual(b.readState(bundlesDir).booting, null);
  assert.strictEqual(choose().version, '1.2.0');
  b.markHealthy(bundlesDir, '1.2.0');
  b.prune(bundlesDir, ['1.2.0']);
  assert.deepStrictEqual(fs.readdirSync(bundlesDir).sort(), ['1.2.0', 'state.json']);

  // ---------- the update checker ----------
  const v4 = makeAt('1.4.0');
  const v5 = makeAt('1.5.0', { electron: '34.0.0' });
  let policy = { minimum: '1.0.0', latest: '1.4.0', download: { arm64: 'https://x/dmg' } };
  const api = await serve({ '/mac/version': () => policy, '/v4.tgz': v4.tarGz });
  const apiUrl = `http://127.0.0.1:${api.address().port}`;
  policy.bundle = { ...v4.manifest, url: `${apiUrl}/v4.tgz` };
  const readies = [];
  const uc = new UpdateChecker({
    serverUrl: apiUrl, version: '1.2.0', arch: 'arm64',
    bundleConfig: { dir: bundlesDir, publicKey: key.pub, shell },
    onBundleReady: (s) => readies.push(s.hot.version),
  });
  await uc.check();
  assert.strictEqual(uc.status.available, true);
  await until(() => uc.status.hot.state === 'ready', 'bundle downloaded');
  assert.deepStrictEqual(readies, ['1.4.0']);
  assert.ok(fs.existsSync(path.join(bundlesDir, '1.4.0', 'app.js')));
  await uc.check();
  assert.deepStrictEqual(readies, ['1.4.0'], 'not downloaded again');
  // A 426 carries no bundle: the ready one stays ready.
  uc.apply({ minimum: '1.4.0', latest: '1.4.0' });
  assert.deepStrictEqual([uc.status.required, uc.status.hot.state], [true, 'ready']);

  // A new Electron: no hot update, the DMG it is.
  policy = { minimum: '1.0.0', latest: '1.5.0', bundle: { ...v5.manifest, url: `${apiUrl}/v5.tgz` } };
  await uc.check();
  assert.strictEqual(uc.status.hot.state, 'incompatible');
  assert.match(uc.status.hot.error, /Electron/);

  // A forged manifest is never downloaded.
  policy = { minimum: '1.0.0', latest: '1.4.0', bundle: { ...v4.manifest, size: v4.manifest.size + 1, url: `${apiUrl}/v4.tgz` } };
  const uc2 = new UpdateChecker({ serverUrl: apiUrl, version: '1.2.0', bundleConfig: { dir: path.join(tmp, 'b2'), publicKey: key.pub, shell } });
  await uc2.check();
  assert.strictEqual(uc2.status.hot.state, 'incompatible');
  assert.match(uc2.status.hot.error, /signature/);
  assert.ok(!fs.existsSync(path.join(tmp, 'b2')));

  // No hot updates in this app (no loader or key): off.
  const uc3 = new UpdateChecker({ serverUrl: apiUrl, version: '1.2.0' });
  await uc3.check();
  assert.strictEqual(uc3.status.hot.state, 'off');

  for (const s of [srv, srv3, api]) s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('bundle tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
