// End to end: the Go server (built and run here) with the desktop app's
// cloud side (lib/cloud.js) — Google sign-in through a fake OAuth endpoint,
// a project and ingest, background sync into the data dir (and deletion on
// the server), the search index, and backup/restore through a fake Drive,
// all end-to-end encrypted: the key set up at sign-in, recovery on a new
// Mac with the recovery code, a new code, and starting over with a new key.
// Skipped when Go is not installed.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { Cloud } = require('../lib/cloud');
const { GoogleOAuth } = require('../lib/google-oauth');
const { SearchIndex } = require('../lib/index');
const { createLocalServer } = require('../lib/core');
const e2e = require('../lib/e2e');

const ROOT = path.join(__dirname, '..');
const WEB_ID = 'web.test';
const DESKTOP_ID = 'desktop.test';

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

(async () => {
  try {
    execFileSync('go', ['version'], { stdio: 'ignore' });
  } catch (_) {
    console.log('cloud test skipped: Go is not installed');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-cloud-'));
  const bin = path.join(tmp, 'scry-server');
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: path.join(ROOT, 'server'), stdio: 'inherit' });

  // Fake Google: signing keys, and the OAuth token endpoint.
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const idToken = (claims) => {
    const h = b64({ alg: 'RS256', kid: 'k1' });
    const p = b64({ iss: 'https://accounts.google.com', aud: DESKTOP_ID, exp: Math.floor(Date.now() / 1000) + 600, email_verified: true, ...claims });
    return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
  };
  let challenge = null;
  let refreshes = 0;
  const google = await listen((req, res) => {
    if (req.url === '/certs') {
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const p = new URLSearchParams(body);
      res.setHeader('content-type', 'application/json');
      if (p.get('client_id') !== DESKTOP_ID || p.get('client_secret') !== 'not-secret') {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'invalid_client' }));
        return;
      }
      if (p.get('grant_type') === 'authorization_code') {
        // PKCE: the verifier must hash to the challenge sent to the browser.
        const ok = p.get('code') === 'the-code'
          && crypto.createHash('sha256').update(p.get('code_verifier')).digest('base64url') === challenge;
        if (!ok) { res.statusCode = 400; res.end(JSON.stringify({ error: 'invalid_grant' })); return; }
        res.end(JSON.stringify({
          id_token: idToken({ sub: '42', email: 'Mac@Example.com', name: 'Mac User' }),
          access_token: 'drive-access-1', refresh_token: 'refresh-1', expires_in: 3600,
        }));
        return;
      }
      refreshes++;
      assert.strictEqual(p.get('refresh_token'), 'refresh-1');
      res.end(JSON.stringify({ access_token: `drive-access-r${refreshes}`, expires_in: 3600 }));
    });
  });

  // Fake Drive: list, resumable upload (create and update), download.
  const files = new Map(); // id -> { meta, content }
  const sessions = new Map(); // upload session -> { id, meta }
  let uploads = 0;
  const drive = await listen((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (!/^Bearer drive-access/.test(req.headers.authorization || '')) { res.statusCode = 401; res.end('{}'); return; }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && u.pathname === '/drive/v3/files') {
        assert.strictEqual(u.searchParams.get('spaces'), 'appDataFolder');
        const name = (/name = '([^']+)'/.exec(u.searchParams.get('q') || '') || [])[1];
        res.end(JSON.stringify({ files: [...files.entries()].filter(([, f]) => !name || f.meta.name === name).map(([id, f]) => ({ id, name: f.meta.name, size: String(f.content.length), modifiedTime: f.modifiedTime })) }));
      } else if (req.method === 'DELETE' && u.pathname.startsWith('/drive/v3/files/')) {
        files.delete(u.pathname.split('/').pop());
        res.statusCode = 204;
        res.end();
      } else if (req.method === 'GET' && u.pathname.startsWith('/drive/v3/files/') && u.searchParams.get('alt') === 'media') {
        res.setHeader('content-type', 'application/gzip');
        res.end(files.get(u.pathname.split('/').pop()).content);
      } else if ((req.method === 'POST' || req.method === 'PATCH') && u.pathname.startsWith('/upload/drive/v3/files')) {
        assert.strictEqual(u.searchParams.get('uploadType'), 'resumable');
        const meta = JSON.parse(body.toString());
        const id = req.method === 'POST' ? `file${sessions.size + 1}` : u.pathname.split('/').pop();
        if (req.method === 'POST') assert.deepStrictEqual(meta.parents, ['appDataFolder']);
        const sid = `s${sessions.size + 1}`;
        sessions.set(sid, { id, meta });
        res.setHeader('location', `${urlOf(drive)}/upload-session/${sid}`);
        res.end('{}');
      } else if (req.method === 'PUT' && u.pathname.startsWith('/upload-session/')) {
        const s = sessions.get(u.pathname.split('/').pop());
        files.set(s.id, { meta: { ...(files.get(s.id) || {}).meta, ...s.meta }, content: body, modifiedTime: new Date().toISOString() });
        uploads++;
        res.end(JSON.stringify({ id: s.id }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });

  // The Go server.
  const serverData = path.join(tmp, 'server-data');
  const port = await new Promise((resolve) => { const s = http.createServer().listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const proc = spawn(bin, [], {
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', SCRY_DATA_DIR: serverData,
      SCRY_PUBLIC_DIR: path.join(ROOT, 'public'), SCRY_PLUGIN_DIR: path.join(ROOT, 'claude-chat-logger'),
      SCRY_GOOGLE_CLIENT_ID: WEB_ID, SCRY_GOOGLE_DESKTOP_CLIENT_ID: DESKTOP_ID,
      SCRY_GOOGLE_CERTS_URL: `${urlOf(google)}/certs`, SCRY_FREE_MB: '1',
      SCRY_MAC_MIN_VERSION: '0.5.0', SCRY_MAC_LATEST_VERSION: '1.2.0', // the minimum is 1.1.0 (encryption) anyway
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const serverUrl = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${serverUrl}/healthz`).catch(() => null))?.ok, 'the server');

  // The desktop side.
  const dataDir = path.join(tmp, 'mac', 'sessions');
  const appDir = path.join(tmp, 'mac', 'app');
  // Async, like the safeStorage methods of the app.
  const secrets = {
    encrypt: async (s) => (s ? `enc:${Buffer.from(s).toString('base64')}` : s),
    decrypt: async (s) => {
      if (!s) return s;
      if (!s.startsWith('enc:')) throw new Error('not encrypted by this Mac');
      return Buffer.from(s.slice(4), 'base64').toString();
    },
  };
  const opened = [];
  const oauth = new GoogleOAuth({
    clientId: DESKTOP_ID, clientSecret: 'not-secret', tokenUrl: `${urlOf(google)}/token`,
    // Plays the browser: Google redirects back to the app's loopback with a code.
    openUrl: async (u) => {
      const q = new URL(u).searchParams;
      assert.strictEqual(q.get('code_challenge_method'), 'S256');
      assert.match(q.get('scope'), /drive\.appdata/);
      assert.strictEqual(q.get('access_type'), 'offline');
      challenge = q.get('code_challenge');
      const back = await fetch(`${q.get('redirect_uri')}/?code=the-code&state=${q.get('state')}`);
      assert.match(await back.text(), /Signed in to Scry/);
    },
  });
  const index = new SearchIndex({ file: path.join(appDir, 'index.json'), dirs: [dataDir] });
  const driveFetch = (u, opts) => fetch(String(u).replace('https://www.googleapis.com', urlOf(drive)), opts);
  const makeCloud = (dirs = { dataDir, appDir }) => Cloud.create({
    serverUrl, dataDir: dirs.dataDir, appDir: dirs.appDir, oauth, secrets, index, deviceName: 'Test Mac', syncWaitSec: 2, appVersion: '1.1.0', arch: 'arm64',
    openUrl: async (u) => { if (u.startsWith('http://127.0.0.1') && u.includes('/app')) opened.push(u); else return oauth.openUrl(u); },
    fetchImpl: driveFetch,
  });
  let cloud = await makeCloud();
  cloud.backup.api = urlOf(drive);

  let st = await cloud.status();
  assert.strictEqual(st.signedIn, false);
  // Update policy from the server: 1.1.0 is the minimum, below the latest
  await cloud.updater.check();
  st = await cloud.status();
  assert.deepStrictEqual([st.update.required, st.update.available, st.update.latest], [false, true, '1.2.0']);
  assert.match(st.update.downloadUrl, /Scry-mac-arm64\.dmg$/);
  await assert.rejects(cloud.action('create-project', { name: 'x' }), /sign in/);

  // Sign in: Google consent, then a device token from the scry server
  st = await cloud.action('signin');
  assert.strictEqual(st.signedIn, true);
  assert.strictEqual(st.account.email, 'mac@example.com');
  assert.strictEqual(st.me.allowanceBytes, 1024 * 1024);
  const saved = fs.readFileSync(path.join(appDir, 'account.json'), 'utf8');
  assert.ok(!saved.includes('scryd_') && !saved.includes('refresh-1'), 'tokens are stored encrypted');
  // The first sign-in sets up the account's encryption key and a recovery code
  assert.strictEqual(st.encryption.state, 'ready', JSON.stringify(st.encryption));
  assert.strictEqual(st.encryption.recoveryCodePending, true);
  const code1 = (await cloud.action('recovery-code')).code;
  assert.match(code1, /^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
  assert.strictEqual((await cloud.action('recovery-code-saved')).encryption.recoveryCodePending, false);
  assert.strictEqual((await cloud.action('recovery-code')).code, null, 'not kept once saved');
  const keys = fs.readFileSync(path.join(appDir, 'e2e-keys.json'), 'utf8');
  const key1 = cloud.accountKey();
  assert.ok(!keys.includes(key1.priv), 'the private key is stored encrypted');
  const serverKey = await cloud.server('GET', '/keys');
  assert.strictEqual(serverKey.pub, key1.pub);
  assert.ok(!JSON.stringify(serverKey).includes(key1.priv), 'the server has only the escrow');
  assert.deepStrictEqual(e2e.unwrapAccountKey(serverKey.escrow, code1), key1, 'the escrow opens with the recovery code');

  // A project and its token, created from the app; the token carries the public key
  const proj = await cloud.action('create-project', { name: 'work' });
  assert.match(proj.token, /^scry_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.strictEqual(e2e.parseToken(proj.token).pub, key1.pub);
  assert.deepStrictEqual((await cloud.action('projects')).map((p) => p.name), ['work']);

  // Claude Code sends lines, encrypted as the plugin does; background sync
  // lands them on the Mac, decrypted, within moments
  const ingest = (lines, session = 'sess-1', token = proj.token, plain = false) => fetch(`${serverUrl}/ingest`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'x-project': 'work', 'x-session-id': session },
    body: lines.map((l) => (plain ? l : e2e.encryptLine(e2e.parseToken(token).pub, 'work', session, l))).join('\n') + '\n',
  });
  assert.strictEqual((await ingest(['{"plain":"text"}'], 'sess-1', proj.token, true)).status, 400, 'plaintext refused');
  const l1 = JSON.stringify({ ts: '2026-01-01T00:00:00Z', kind: 'prompt', prompt: 'migrate the flamingo database' });
  const l2 = JSON.stringify({ kind: 'response', response: 'Done: flamingo tables moved.' });
  assert.strictEqual((await ingest([l1, l2])).status, 200);
  const local = path.join(dataDir, 'work', 'sess-1.jsonl');
  await until(() => fs.existsSync(local) && fs.readFileSync(local, 'utf8') === `${l1}\n${l2}\n`, 'first sync');
  // ... and the server deletes what the Mac has
  await until(async () => (await cloud.server('GET', '/me')).pendingBytes === 0, 'server spool drained');
  assert.deepStrictEqual(fs.readdirSync(path.join(serverData, 'spool', 'g_42')), []);

  // Later lines arrive through the long poll, appended in order
  const l3 = JSON.stringify({ kind: 'prompt', prompt: 'now the pelican service' });
  assert.strictEqual((await ingest([l3])).status, 200);
  await until(() => fs.readFileSync(local, 'utf8').endsWith(`${l3}\n`), 'second sync');
  assert.strictEqual(fs.readFileSync(local, 'utf8'), `${l1}\n${l2}\n${l3}\n`);

  // Search runs locally, through the index
  await index.update();
  const ui = await createLocalServer({ dataDir, port: 0, uiFile: path.join(ROOT, 'public', 'app.html'), index, cloud });
  const uiUrl = `http://127.0.0.1:${ui.address().port}`;
  let hits = await (await fetch(`${uiUrl}/search?q=PELICAN`)).json();
  assert.deepStrictEqual(hits.map((h) => [h.project, h.session, h.line]), [['work', 'sess-1', 3]]);
  hits = await (await fetch(`${uiUrl}/search?q=${encodeURIComponent('flamingo d')}`)).json();
  assert.deepStrictEqual(hits.map((h) => h.line), [1]);
  // The UI reaches the account through /cloud
  const cs = await (await fetch(`${uiUrl}/cloud/status`)).json();
  assert.strictEqual(cs.signedIn, true);
  assert.strictEqual(cs.sync.state === 'idle' || cs.sync.state === 'syncing', true);
  const bad = await fetch(`${uiUrl}/cloud/nope`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.strictEqual(bad.status, 404);

  // Backup to Drive; an unchanged scheduled backup is skipped
  let r = await (await fetch(`${uiUrl}/cloud/backup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  assert.strictEqual(r.result.files, 1);
  assert.strictEqual(uploads, 1);
  const uploaded = [...files.values()].find((f) => f.meta.name === 'scry-backup.tar.gz');
  assert.strictEqual(uploaded.content.subarray(0, 9).toString(), 'SCRYBAK1\n', 'the backup is encrypted');
  assert.strictEqual(uploaded.meta.appProperties.kid, key1.kid);
  assert.strictEqual((await cloud.backup.backup()).skipped, true);
  assert.strictEqual(r.status.backup.lastFiles, 1);
  // A second session; the next backup replaces the same Drive file
  assert.strictEqual((await ingest([JSON.stringify({ kind: 'prompt', prompt: 'other' })], 'sess-2')).status, 200);
  await until(() => fs.existsSync(path.join(dataDir, 'work', 'sess-2.jsonl')), 'sess-2 synced');
  await cloud.backup.backup();
  assert.strictEqual(files.size, 1);
  assert.strictEqual((await cloud.status()).encryption.codeInDrive, false, 'the code is not in Drive unless asked');
  assert.strictEqual(uploads, 2);
  assert.strictEqual(cloud.backup.due(), false);
  await cloud.action('settings', { backupFrequency: 'off' });
  assert.strictEqual(cloud.backup.due(), false);
  await assert.rejects(cloud.action('settings', { backupFrequency: 'hourly' }), /daily, weekly or off/);

  // Restore merges: missing files come back, a longer local copy is kept
  fs.rmSync(path.join(dataDir, 'work', 'sess-2.jsonl'));
  fs.appendFileSync(local, '{"local":"newer line"}\n');
  r = await cloud.action('restore');
  assert.deepStrictEqual([r.result.restored, r.result.kept], [1, 1]);
  assert.ok(fs.existsSync(path.join(dataDir, 'work', 'sess-2.jsonl')));
  assert.ok(fs.readFileSync(local, 'utf8').endsWith('{"local":"newer line"}\n'));

  // The app restarts: still signed in, sync resumes where it left off
  cloud.stop();
  cloud = await makeCloud();
  cloud.backup.api = urlOf(drive);
  assert.strictEqual(cloud.signedIn, true);
  assert.deepStrictEqual(cloud.keyEntry().key, key1, 'the key is decrypted from e2e-keys.json at start');
  cloud.start();
  const l4 = JSON.stringify({ kind: 'prompt', prompt: 'after restart' });
  assert.strictEqual((await ingest([l4])).status, 200);
  await until(() => fs.readFileSync(local, 'utf8').endsWith(`${l4}\n`), 'sync after restart');

  // Deleting a project from the app: the server drops it and its token,
  // and its sessions leave this Mac; other projects are untouched
  const scratch = await cloud.action('create-project', { name: 'scratch' });
  const sendScratch = (line) => fetch(`${serverUrl}/ingest`, {
    method: 'POST',
    headers: { authorization: `Bearer ${scratch.token}`, 'x-project': 'scratch', 'x-session-id': 'tmp-1' },
    body: e2e.encryptLine(e2e.parseToken(scratch.token).pub, 'scratch', 'tmp-1', line) + '\n',
  });
  assert.strictEqual((await sendScratch('{"kind":"prompt","prompt":"scratch work"}')).status, 200);
  await until(() => fs.existsSync(path.join(dataDir, 'scratch', 'tmp-1.jsonl')), 'scratch synced');
  const del = await fetch(`${uiUrl}/cloud/delete-project`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"scratch"}' });
  assert.strictEqual(del.status, 200);
  assert.ok(!fs.existsSync(path.join(dataDir, 'scratch')));
  assert.strictEqual((await sendScratch('{"x":1}')).status, 401, 'the deleted project\'s token is refused');
  assert.deepStrictEqual((await cloud.action('projects')).map((p) => p.name), ['work']);
  assert.ok(fs.existsSync(local));
  await assert.rejects(cloud.action('delete-project', { name: 'scratch' }), /no project/);
  // An expired access token is refreshed with the stored refresh token
  cloud.google = null;
  assert.match(await cloud.accessToken(), /^drive-access-r/);

  // Subscribing opens Checkout in the browser (billing is off here: a clear error)
  await assert.rejects(cloud.action('storage', { gb: 1 }), /billing is not set up/);
  await assert.rejects(cloud.action('portal'), /billing is not set up/);
  await cloud.action('open-account');
  assert.deepStrictEqual(opened, [`${serverUrl}/app`]);

  // Sign out: the device token stops working on the server
  const token = cloud.account.deviceToken;
  await cloud.action('signout');
  assert.strictEqual((await fetch(`${serverUrl}/me`, { headers: { authorization: `Bearer ${token}` } })).status, 401);
  assert.ok(!fs.existsSync(path.join(appDir, 'account.json')));
  // ... but the key stays on this Mac: signing back in needs no recovery code
  st = await cloud.action('signin');
  assert.strictEqual(st.encryption.state, 'ready');
  assert.strictEqual(st.encryption.recoveryCodePending, false);
  cloud.stop();

  // A key that this Mac cannot decrypt (its Keychain entry is gone) reads
  // as no key, not as an error; a later change of the entry keeps the
  // fields it does not change, and the other accounts
  {
    const kf = path.join(appDir, 'e2e-keys.json');
    const before = JSON.parse(fs.readFileSync(kf, 'utf8'));
    const userId = Object.keys(before)[0];
    fs.writeFileSync(kf, JSON.stringify({ ...before, [userId]: { ...before[userId], key: 'safe:gone' }, other: { key: 'safe:x', escrow: { e: 1 } } }));
    const lost = await makeCloud();
    assert.strictEqual(lost.keyEntry().key, null);
    assert.deepStrictEqual(lost.keyEntry().escrow, before[userId].escrow);
    await lost.writeKeyEntry({ codeInDrive: true });
    const after = JSON.parse(fs.readFileSync(kf, 'utf8'));
    assert.strictEqual(after[userId].key, 'safe:gone');
    assert.strictEqual(after[userId].codeInDrive, true);
    assert.deepStrictEqual(after.other, { key: 'safe:x', escrow: { e: 1 } });
    fs.writeFileSync(kf, JSON.stringify(before));
  }

  // A new Mac (or this one with Scry's app data deleted): signed in, it has
  // no key, so it asks for the recovery code and syncs nothing meanwhile
  const mac2 = { dataDir: path.join(tmp, 'mac2', 'sessions'), appDir: path.join(tmp, 'mac2', 'app') };
  let cloud2 = await makeCloud(mac2);
  cloud2.backup.api = urlOf(drive);
  st = await cloud2.action('signin');
  assert.strictEqual(st.encryption.state, 'needs-recovery');
  assert.strictEqual(st.sync.state, 'needs-key');
  const waiting = JSON.stringify({ kind: 'prompt', prompt: 'sent while no Mac could read it' });
  assert.strictEqual((await ingest([waiting], 'sess-3')).status, 200);
  await new Promise((res) => setTimeout(res, 300));
  assert.ok((await cloud2.server('GET', '/me')).pendingBytes > 0, 'kept on the server until the key is here');
  await assert.rejects(cloud2.action('create-project', { name: 'x' }), /recovery code/);
  await assert.rejects(cloud2.action('backup'), /encrypt/);
  await assert.rejects(cloud2.action('recover', { code: e2e.newRecoveryCode() }), /wrong recovery code/);
  // The recovery code restores the key, then the Drive backup, then sync
  r = await cloud2.action('recover', { code: code1.toLowerCase().replace(/-/g, ' ') });
  assert.strictEqual(r.recovered, true);
  assert.strictEqual(r.restore.restored, 2);
  assert.deepStrictEqual(cloud2.accountKey(), key1);
  assert.ok(fs.readFileSync(path.join(mac2.dataDir, 'work', 'sess-1.jsonl'), 'utf8').includes('flamingo'));
  await until(() => fs.existsSync(path.join(mac2.dataDir, 'work', 'sess-3.jsonl'))
    && fs.readFileSync(path.join(mac2.dataDir, 'work', 'sess-3.jsonl'), 'utf8') === `${waiting}\n`, 'sync after recovery');
  // A token made on this Mac carries the same key
  const tokA = (await cloud2.action('token', { name: 'work' })).token;
  assert.strictEqual(e2e.parseToken(tokA).pub, key1.pub);
  assert.strictEqual((await ingest(['{"x":0}'], 'sess-1', tokA)).status, 200);

  // A new recovery code: the old one stops working, the key stays
  const code2 = (await cloud2.action('new-recovery-code')).code;
  const escrow2 = (await cloud2.server('GET', '/keys')).escrow;
  assert.throws(() => e2e.unwrapAccountKey(escrow2, code1), /wrong recovery code/);
  assert.deepStrictEqual(e2e.unwrapAccountKey(escrow2, code2), key1);
  // The next backup carries the new escrow even though no session changed
  assert.strictEqual((await cloud2.backup.backup()).skipped, false);

  // Lost code: start over with a new key. Old tokens stop working; the old
  // backup still opens with its own recovery code
  await assert.rejects(cloud2.action('reset-key', {}), /start over/);
  r = await cloud2.action('reset-key', { confirm: 'start over' });
  assert.match(r.code, /^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
  const resetCode = r.code;
  const key2 = cloud2.accountKey();
  assert.notStrictEqual(key2.kid, key1.kid);
  assert.strictEqual((await ingest(['{"x":1}'], 'sess-1', tokA)).status, 409, 'old key refused');
  const tok2 = (await cloud2.action('token', { name: 'work' })).token;
  assert.strictEqual(e2e.parseToken(tok2).pub, key2.pub);
  await assert.rejects(cloud2.action('restore'), /another encryption key/);
  fs.rmSync(path.join(mac2.dataDir, 'work', 'sess-2.jsonl'));
  r = await cloud2.action('restore', { code: code2 });
  assert.strictEqual(r.result.restored, 1);
  // Opt-in: keep the recovery code in Google Drive. It must be the right code.
  const driveCode = () => [...files.values()].find((f) => f.meta.name === 'scry-recovery-code.json');
  assert.strictEqual(driveCode(), undefined);
  await assert.rejects(cloud2.action('recovery-code-drive', { on: true, code: code2 }), /wrong recovery code/);
  st = await cloud2.action('recovery-code-drive', { on: true, code: resetCode });
  assert.strictEqual(st.encryption.codeInDrive, true);
  assert.strictEqual(JSON.parse(driveCode().content).code, resetCode);
  // A new code replaces the Drive copy
  const code3 = (await cloud2.action('new-recovery-code')).code;
  assert.strictEqual(JSON.parse(driveCode().content).code, code3);
  assert.strictEqual(JSON.parse(driveCode().content).kid, key2.kid);
  // A new Mac unlocks by signing in alone, and gets the backup back
  const mac3 = { dataDir: path.join(tmp, 'mac3', 'sessions'), appDir: path.join(tmp, 'mac3', 'app') };
  const cloud3 = await makeCloud(mac3);
  cloud3.backup.api = urlOf(drive);
  await cloud2.backup.backup({ force: true }); // a backup made with key2
  st = await cloud3.action('signin');
  assert.strictEqual(st.encryption.state, 'ready');
  assert.strictEqual(cloud3.accountKey().kid, key2.kid);
  assert.strictEqual(st.encryption.codeInDrive, true);
  await until(async () => (await cloud3.status()).encryption.autoUnlocked.restore, 'restore after unlocking');
  assert.ok(fs.existsSync(path.join(mac3.dataDir, 'work', 'sess-1.jsonl')));
  await cloud3.action('auto-unlock-seen');
  cloud3.stop();
  // Turning it off deletes the Drive copy: a new Mac must ask for the code again
  st = await cloud2.action('recovery-code-drive', { on: false });
  assert.strictEqual(st.encryption.codeInDrive, false);
  assert.strictEqual(driveCode(), undefined);
  const cloud4 = await makeCloud({ dataDir: path.join(tmp, 'mac4', 'sessions'), appDir: path.join(tmp, 'mac4', 'app') });
  cloud4.backup.api = urlOf(drive);
  assert.strictEqual((await cloud4.action('signin')).encryption.state, 'needs-recovery');
  cloud4.stop();
  // A stale Drive copy (for a key the account replaced) is ignored
  await cloud2.backup.saveRecoveryCode(key1.kid, code2);
  const cloud5 = await makeCloud({ dataDir: path.join(tmp, 'mac5', 'sessions'), appDir: path.join(tmp, 'mac5', 'app') });
  cloud5.backup.api = urlOf(drive);
  assert.strictEqual((await cloud5.action('signin')).encryption.state, 'needs-recovery');
  cloud5.stop();
  await cloud2.backup.deleteRecoveryCode();

  // The first Mac (old key, offline at first so it still trusts its key)
  // gets a line for the new key: it stops without acking it, and asks for
  // the recovery code
  cloud2.stop();
  cloud = await makeCloud();
  cloud.e2e.state = 'ready';
  assert.strictEqual((await ingest(['{"for":"the new key"}'], 'sess-9', tok2)).status, 200);
  await assert.rejects(cloud.sync.syncOnce(), /new encryption key/);
  assert.strictEqual(cloud.e2e.state, 'needs-recovery');
  assert.ok((await cloud2.server('GET', '/me')).pendingBytes > 0, 'not acked');
  assert.ok(!fs.existsSync(path.join(dataDir, '.undecryptable')));

  // An unreachable server is reported with the step and the reason, not a
  // bare "fetch failed" (the app showed only that before)
  const closedPort = await new Promise((resolve) => { const t = http.createServer().listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => resolve(p)); }); });
  const offline = await Cloud.create({
    serverUrl: `http://127.0.0.1:${closedPort}`, dataDir, appDir: path.join(tmp, 'mac', 'app2'), oauth, secrets,
    deviceName: 'Test Mac', openUrl: async () => {},
  });
  await assert.rejects(offline.action('signin'), new RegExp(`^Error: scry server: could not reach 127\\.0\\.0\\.1:${closedPort} \\(ECONNREFUSED`));

  // An app below the minimum: the update is required, and the server refuses
  // its calls (426) with the reason, sign-in included
  const old = await Cloud.create({
    serverUrl, dataDir, appDir: path.join(tmp, 'mac', 'app3'), oauth, secrets, deviceName: 'Old Mac',
    openUrl: async () => {}, appVersion: '0.4.9', arch: 'x64',
  });
  await old.updater.check();
  assert.strictEqual(old.updater.status.required, true);
  assert.match(old.updater.status.downloadUrl, /Scry-mac-x64\.dmg$/);
  await assert.rejects(old.action('signin'), /this version of Scry \(0\.4\.9\) is no longer supported: update to 1\.1\.0 or later/);
  // A development checkout reports "dev": the minimum does not apply to it,
  // and no update is offered; SCRY_APP_VERSION overrides.
  const { reportedVersion } = require('../lib/build-info');
  assert.strictEqual(reportedVersion({ version: '1.1.0', build: 'dev' }, {}), 'dev');
  assert.strictEqual(reportedVersion({ version: '1.1.7', build: '42' }, {}), '1.1.7');
  assert.strictEqual(reportedVersion({ version: '1.1.0', build: 'dev' }, { SCRY_APP_VERSION: '0.4.9' }), '0.4.9');
  const dev = await Cloud.create({
    serverUrl, dataDir, appDir: path.join(tmp, 'mac', 'app4'), oauth, secrets, deviceName: 'Dev Mac',
    openUrl: async () => {}, appVersion: 'dev', arch: 'arm64',
  });
  await dev.updater.check();
  assert.deepStrictEqual([dev.updater.status.required, dev.updater.status.available], [false, false]);
  const devRes = await fetch(`${serverUrl}/me`, { headers: { 'x-scry-app-version': 'dev' } });
  assert.notStrictEqual(devRes.status, 426, 'the server does not refuse a dev build');
  // A 426 during sync stops the loop and marks the update required
  const { SyncClient } = require('../lib/sync');
  let policy = null;
  const sc = new SyncClient({
    serverUrl: 'http://x', dataDir, stateFile: path.join(tmp, 'sync426.json'), getToken: () => 'scryd_x', getKey: () => key1,
    fetchImpl: async () => new Response(JSON.stringify({ error: 'update to 2.0.0', minimum: '2.0.0' }), { status: 426 }),
    onUpdateRequired: (p) => { policy = p; },
  });
  sc.start();
  await until(() => sc.status.state === 'update-required', 'sync stops on 426');
  assert.strictEqual(sc.running, false);
  assert.strictEqual(policy.minimum, '2.0.0');

  // The server's segment counter went back (its database was reset) while
  // this Mac had applied and acked up to 5: segment 1 is new lines, not a
  // repeat, so it is applied (before, it was acked and deleted unread). Each
  // pull tells the server what was applied.
  {
    const dd = path.join(tmp, 'reset-data');
    const stateFile = path.join(tmp, 'sync-reset.json');
    fs.writeFileSync(stateFile, JSON.stringify({ lastApplied: 5, lastAcked: 5 }));
    const pulls = [];
    const acked = [];
    let served = false;
    const fake = async (url, opts) => {
      const u = new URL(url);
      if (u.pathname === '/sync/pull') {
        pulls.push(JSON.parse(opts.body));
        const segments = served ? [] : [{ id: 1, size: 10 }];
        return new Response(JSON.stringify({ segments }), { status: 200 });
      }
      if (u.pathname === '/sync/segment') {
        return new Response(JSON.stringify({ project: 'p', session: 's1', line: '{"n":1}' }) + '\n', { status: 200 });
      }
      if (u.pathname === '/sync/ack') {
        served = true;
        acked.push(...JSON.parse(opts.body).ids);
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const rc = new SyncClient({ serverUrl: 'http://x', dataDir: dd, stateFile, getToken: () => 'scryd_x', getKey: () => key1, fetchImpl: fake });
    const r = await rc.syncOnce();
    assert.deepStrictEqual(r, { lines: 1, segments: 1 }); // plaintext from before encryption, as it is
    assert.strictEqual(fs.readFileSync(path.join(dd, 'p', 's1.jsonl'), 'utf8'), '{"n":1}\n');
    assert.deepStrictEqual(pulls[0], { applied: 5 });
    assert.deepStrictEqual(acked, [1]);
    // Applied but not acked (quit in between) is still skipped
    fs.writeFileSync(stateFile, JSON.stringify({ lastApplied: 1, lastAcked: 0 }));
    served = false;
    const rc2 = new SyncClient({ serverUrl: 'http://x', dataDir: dd, stateFile, getToken: () => 'scryd_x', getKey: () => key1, fetchImpl: fake });
    assert.deepStrictEqual(await rc2.syncOnce(), { lines: 0, segments: 1 });
    assert.strictEqual(fs.readFileSync(path.join(dd, 'p', 's1.jsonl'), 'utf8'), '{"n":1}\n', 'not appended twice');
  }

  cloud.stop();
  for (const s of [ui, google, drive]) s.close();
  proc.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('cloud test passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
