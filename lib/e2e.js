// Scry's end-to-end encryption (Node). The plugin's copy of the sender side
// is in claude-chat-logger/hooks/register.ts (WebCrypto, with a `node`
// fallback); keep the two in step. The server (server/crypto.go) only checks
// that lines have the envelope's shape and the account's key id.
//
// Account key: an ECDH P-256 key pair made by the Mac app. The private key
// never leaves the user's devices in the clear.
//   pub = 65-byte uncompressed point, kid = b64url(SHA-256(pub)[0..16])
// Project tokens carry the public key: "<auth secret>.<b64url pub>". The
// server checks only the part before the dot; the plugin encrypts to the
// part after it, so it needs nothing else from the server, and a server
// cannot swap in a key of its own (the Mac app checks the key in every token
// it is given).
//
// Line envelope (what the plugin sends, the spool holds and the Mac decrypts):
//   {"v":1,"kid","epk","iv","ct"}  all b64url
//   epk = a fresh P-256 key pair's public point, one per line
//   key = HKDF-SHA256(ECDH(epk, pub), salt = epk || pub, info "scry/v1/line")
//   ct  = AES-256-GCM(key, iv, line, aad "scry/v1/line\n<project>\n<session>")
// The aad binds a line to its project and session, so the server cannot move
// lines between them unnoticed.
//
// Recovery code: 20 random bytes as 32 Crockford base32 characters,
// XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX. It wraps the private key:
//   escrow = {v:1, kid, pub, salt, iv, ct}
//   ct = AES-256-GCM(HKDF(code bytes, salt, "scry/v1/recovery"), iv, d, aad "scry/v1/recovery\n<kid>")
// The server keeps the escrow (so a new Mac can recover the key with the
// code), and every Drive backup carries it too.
//
// Drive backup: the tar.gz, encrypted in 1 MiB chunks:
//   "SCRYBAK1\n" + header JSON + "\n" + chunks
//   header = {v:1, kid, salt, chunk, escrow}
//   key = HKDF(d, salt, "scry/v1/backup")
//   chunk i = AES-256-GCM(key, nonce = 0^4 || be64(i) ... last byte 1 on the
//   final chunk, plaintext chunk, aad header JSON). The final chunk may be
//   empty; a truncated or reordered file fails to decrypt.
const crypto = require('crypto');
const fs = require('fs');

const CURVE = 'prime256v1';
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url');
const B64U = /^[A-Za-z0-9_-]+$/;

function hkdf(ikm, salt, info, len = 32) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), len));
}

function gcmSeal(key, iv, plaintext, aad) {
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
}

function gcmOpen(key, iv, ct, aad) {
  if (ct.length < 16) throw new Error('ciphertext too short');
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(ct.subarray(ct.length - 16));
  return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
}

const keyId = (pub) => b64u(crypto.createHash('sha256').update(pub).digest().subarray(0, 16));

// ---------- account key ----------

// { kid, pub, priv } with pub and priv as b64url (priv = the 32-byte scalar).
function newAccountKey() {
  const ecdh = crypto.createECDH(CURVE);
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey(null, 'uncompressed');
  return { kid: keyId(pub), pub: b64u(pub), priv: b64u(ecdh.getPrivateKey()) };
}

// Checks that priv and pub are one key pair and kid is pub's.
function checkAccountKey(k) {
  if (!k || typeof k.priv !== 'string' || typeof k.pub !== 'string') return false;
  try {
    const ecdh = crypto.createECDH(CURVE);
    ecdh.setPrivateKey(unb64u(k.priv));
    const pub = ecdh.getPublicKey(null, 'uncompressed');
    return b64u(pub) === k.pub && keyId(pub) === k.kid;
  } catch (_) {
    return false;
  }
}

// ---------- recovery code ----------

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function newRecoveryCode() {
  const bytes = crypto.randomBytes(20);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.match(/.{4}/g).join('-');
}

// The code's 20 bytes; forgiving about case, spaces, dashes and the
// look-alikes O/I/L. Throws on anything else.
function recoveryBytes(code) {
  const clean = String(code || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (clean.length !== 32) throw new Error('a recovery code is 32 characters (8 groups of 4)');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const v = CROCKFORD.indexOf(ch);
    if (v < 0) throw new Error(`"${ch}" is not in a recovery code`);
    value = ((value << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function wrapAccountKey(key, code) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const wk = hkdf(recoveryBytes(code), salt, 'scry/v1/recovery');
  const ct = gcmSeal(wk, iv, unb64u(key.priv), `scry/v1/recovery\n${key.kid}`);
  return { v: 1, kid: key.kid, pub: key.pub, salt: b64u(salt), iv: b64u(iv), ct: b64u(ct) };
}

// The account key from an escrow and its recovery code; throws
// "wrong recovery code" when it does not open.
function unwrapAccountKey(escrow, code) {
  if (!escrow || escrow.v !== 1) throw new Error('unknown key escrow format');
  const wk = hkdf(recoveryBytes(code), unb64u(escrow.salt), 'scry/v1/recovery');
  let priv;
  try {
    priv = gcmOpen(wk, unb64u(escrow.iv), unb64u(escrow.ct), `scry/v1/recovery\n${escrow.kid}`);
  } catch (_) {
    throw Object.assign(new Error('wrong recovery code'), { status: 400 });
  }
  const key = { kid: escrow.kid, pub: escrow.pub, priv: b64u(priv) };
  if (!checkAccountKey(key)) throw new Error('the key escrow is damaged');
  return key;
}

// ---------- tokens ----------

// A token as the app shows it: "<auth secret>.<pub>".
const tokenWithKey = (secret, pub) => `${secret}.${pub}`;

// { secret, pub, kid } of a token; pub/kid null for a token without a key.
function parseToken(token) {
  const [secret, pub = null] = String(token).trim().split('.');
  return { secret, pub, kid: pub ? keyId(unb64u(pub)) : null };
}

// ---------- lines ----------

const lineAad = (project, session) => `scry/v1/line\n${project}\n${session}`;

function encryptLine(pubB64, project, session, line) {
  const pub = unb64u(pubB64);
  const eph = crypto.createECDH(CURVE);
  eph.generateKeys();
  const epk = eph.getPublicKey(null, 'uncompressed');
  const key = hkdf(eph.computeSecret(pub), Buffer.concat([epk, pub]), 'scry/v1/line');
  const iv = crypto.randomBytes(12);
  const ct = gcmSeal(key, iv, Buffer.from(line, 'utf8'), lineAad(project, session));
  return JSON.stringify({ v: 1, kid: keyId(pub), epk: b64u(epk), iv: b64u(iv), ct: b64u(ct) });
}

// The envelope of a line, or null when it is not one (plaintext from before
// encryption).
function parseEnvelope(line) {
  let o;
  try { o = typeof line === 'string' ? JSON.parse(line) : line; } catch (_) { return null; }
  if (!o || typeof o !== 'object' || o.v !== 1) return null;
  for (const f of ['kid', 'epk', 'iv', 'ct']) if (typeof o[f] !== 'string' || !B64U.test(o[f])) return null;
  return o;
}

// Decrypts a line for this account key. Throws when it is for another key or
// does not authenticate.
function decryptLine(key, project, session, line) {
  const env = parseEnvelope(line);
  if (!env) throw new Error('not an encrypted line');
  if (env.kid !== key.kid) throw Object.assign(new Error(`encrypted for another key (${env.kid})`), { code: 'EKID' });
  const ecdh = crypto.createECDH(CURVE);
  ecdh.setPrivateKey(unb64u(key.priv));
  const epk = unb64u(env.epk);
  const pub = unb64u(key.pub);
  const k = hkdf(ecdh.computeSecret(epk), Buffer.concat([epk, pub]), 'scry/v1/line');
  return gcmOpen(k, unb64u(env.iv), unb64u(env.ct), lineAad(project, session)).toString('utf8');
}

// ---------- backups ----------

const BACKUP_MAGIC = Buffer.from('SCRYBAK1\n');
const CHUNK = 1024 * 1024;

function chunkNonce(i, last) {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(BigInt(i), 3);
  n[11] = last ? 1 : 0;
  return n;
}

// Encrypts the file at src into dst (a new file) for the account key, with
// the escrow in the header so the backup can be opened with the recovery
// code alone.
function encryptFile(key, escrow, src, dst) {
  const salt = crypto.randomBytes(16);
  const header = JSON.stringify({ v: 1, kid: key.kid, salt: b64u(salt), chunk: CHUNK, escrow: escrow || null });
  const fk = hkdf(unb64u(key.priv), salt, 'scry/v1/backup');
  const size = fs.statSync(src).size;
  const inFd = fs.openSync(src, 'r');
  const outFd = fs.openSync(dst, 'wx', 0o600);
  try {
    fs.writeSync(outFd, Buffer.concat([BACKUP_MAGIC, Buffer.from(header + '\n')]));
    const buf = Buffer.alloc(CHUNK);
    let pos = 0;
    let i = 0;
    for (;;) {
      const n = fs.readSync(inFd, buf, 0, CHUNK, pos);
      pos += n;
      const last = pos >= size;
      fs.writeSync(outFd, gcmSeal(fk, chunkNonce(i++, last), buf.subarray(0, n), header));
      if (last) break;
    }
    fs.fsyncSync(outFd);
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
}

// The header of an encrypted backup file, or null when it is not one (a
// plaintext tar.gz from before encryption).
function readBackupHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n < BACKUP_MAGIC.length || !buf.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) return null;
    const end = buf.indexOf(0x0a, BACKUP_MAGIC.length);
    if (end < 0) throw new Error('damaged backup header');
    const text = buf.subarray(BACKUP_MAGIC.length, end).toString('utf8');
    return { ...JSON.parse(text), text, offset: end + 1 };
  } finally {
    fs.closeSync(fd);
  }
}

// Decrypts an encrypted backup at src into dst with the account key.
function decryptFile(key, src, dst) {
  const h = readBackupHeader(src);
  if (!h) throw new Error('not an encrypted Scry backup');
  if (h.kid !== key.kid) throw Object.assign(new Error('this backup was made with another encryption key: open it with the recovery code it was made with'), { code: 'EKID' });
  const fk = hkdf(unb64u(key.priv), unb64u(h.salt), 'scry/v1/backup');
  const size = fs.statSync(src).size;
  const block = h.chunk + 16;
  const inFd = fs.openSync(src, 'r');
  const outFd = fs.openSync(dst, 'wx', 0o600);
  try {
    const buf = Buffer.alloc(block);
    let pos = h.offset;
    let i = 0;
    for (;;) {
      const n = fs.readSync(inFd, buf, 0, block, pos);
      pos += n;
      const last = pos >= size;
      let plain;
      try {
        plain = gcmOpen(fk, chunkNonce(i++, last), buf.subarray(0, n), h.text);
      } catch (_) {
        throw new Error('the backup is damaged or was changed (it does not decrypt)');
      }
      fs.writeSync(outFd, plain);
      if (last) break;
    }
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
}

module.exports = {
  newAccountKey, checkAccountKey, keyId,
  newRecoveryCode, recoveryBytes, wrapAccountKey, unwrapAccountKey,
  tokenWithKey, parseToken,
  encryptLine, decryptLine, parseEnvelope,
  encryptFile, decryptFile, readBackupHeader,
  b64u, unb64u,
};
