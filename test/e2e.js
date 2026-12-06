// lib/e2e.js: lines, recovery codes and the encrypted backup format.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const e2e = require('../lib/e2e');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-e2e-'));
try {
  const key = e2e.newAccountKey();
  assert.ok(e2e.checkAccountKey(key));
  assert.ok(!e2e.checkAccountKey({ ...key, pub: e2e.newAccountKey().pub }), 'a mismatched pair is refused');

  // Lines: round trip, bound to project and session, refused for other keys
  const line = JSON.stringify({ kind: 'prompt', prompt: 'héllo ✓' });
  const env = e2e.encryptLine(key.pub, 'work', 's1', line);
  assert.ok(!env.includes('llo'), 'no plaintext');
  assert.strictEqual(e2e.decryptLine(key, 'work', 's1', env), line);
  assert.notStrictEqual(env, e2e.encryptLine(key.pub, 'work', 's1', line), 'fresh randomness per line');
  assert.throws(() => e2e.decryptLine(key, 'work', 's2', env), 'moved to another session');
  assert.throws(() => e2e.decryptLine(key, 'home', 's1', env), 'moved to another project');
  assert.throws(() => e2e.decryptLine(e2e.newAccountKey(), 'work', 's1', env), /another key/);
  const o = JSON.parse(env);
  o.ct = o.ct.slice(0, -2) + (o.ct.endsWith('AA') ? 'AB' : 'AA');
  assert.throws(() => e2e.decryptLine(key, 'work', 's1', JSON.stringify(o)), 'tampered');
  assert.strictEqual(e2e.parseEnvelope('{"kind":"prompt"}'), null);
  assert.strictEqual(e2e.parseEnvelope('not json'), null);

  // Tokens
  assert.deepStrictEqual(e2e.parseToken(e2e.tokenWithKey('scry_abc', key.pub)), { secret: 'scry_abc', pub: key.pub, kid: key.kid });
  assert.deepStrictEqual(e2e.parseToken('scry_old'), { secret: 'scry_old', pub: null, kid: null });

  // Recovery codes: 160 bits, forgiving input, wrong codes refused
  const code = e2e.newRecoveryCode();
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.strictEqual(e2e.recoveryBytes(code).length, 20);
  const escrow = e2e.wrapAccountKey(key, code);
  assert.ok(!JSON.stringify(escrow).includes(key.priv));
  assert.deepStrictEqual(e2e.unwrapAccountKey(escrow, code.toLowerCase().replace(/-/g, '  ')), key);
  const lookalike = code.replace(/0/g, 'O').replace(/1/g, 'l');
  assert.deepStrictEqual(e2e.unwrapAccountKey(escrow, lookalike), key, 'O for 0, l for 1');
  assert.throws(() => e2e.unwrapAccountKey(escrow, e2e.newRecoveryCode()), /wrong recovery code/);
  assert.throws(() => e2e.recoveryBytes('ABCD-EFGH'), /32 characters/);
  assert.throws(() => e2e.recoveryBytes('U'.repeat(32)), /not in a recovery code/);

  // Backups: sizes around the chunk boundary, the escrow in the header
  for (const size of [0, 1, 1024 * 1024 - 1, 1024 * 1024, 1024 * 1024 + 1, 3 * 1024 * 1024 + 17]) {
    const src = path.join(tmp, `in-${size}`);
    const enc = `${src}.enc`;
    const out = `${src}.out`;
    const data = crypto.randomBytes(size);
    fs.writeFileSync(src, data);
    e2e.encryptFile(key, escrow, src, enc);
    const h = e2e.readBackupHeader(enc);
    assert.strictEqual(h.kid, key.kid);
    assert.deepStrictEqual(e2e.unwrapAccountKey(h.escrow, code), key, 'the backup opens with the code alone');
    e2e.decryptFile(key, enc, out);
    assert.ok(fs.readFileSync(out).equals(data), `round trip of ${size} bytes`);
  }
  const src = path.join(tmp, 'in-3145745');
  const enc = `${src}.enc`;
  assert.strictEqual(e2e.readBackupHeader(src), null, 'a plain file is not a backup');
  assert.throws(() => e2e.decryptFile(e2e.newAccountKey(), enc, path.join(tmp, 'x1')), /another encryption key/);
  // Truncating at a chunk boundary, or flipping a byte, fails
  const whole = fs.readFileSync(enc);
  const cut = path.join(tmp, 'cut');
  fs.writeFileSync(cut, whole.subarray(0, whole.length - (17 + 16)));
  assert.throws(() => e2e.decryptFile(key, cut, path.join(tmp, 'x2')), /damaged/);
  const flipped = Buffer.from(whole);
  flipped[flipped.length - 100] ^= 1;
  fs.writeFileSync(cut, flipped);
  assert.throws(() => e2e.decryptFile(key, cut, path.join(tmp, 'x3')), /damaged/);
  console.log('e2e test passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
