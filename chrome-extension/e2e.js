// End-to-end encryption of a scry line, with WebCrypto. The same scheme as
// lib/e2e.js (encryptLine) and the <scry-crypto> part of
// claude-chat-logger/hooks/register.ts. If you change one, change the others.
//
//   epk = a new P-256 key pair for each line
//   key = HKDF-SHA256(ECDH(epk, pub), salt = epk || pub, info "scry/v1/line")
//   ct  = AES-256-GCM(key, iv, line, aad "scry/v1/line\n<project>\n<session>")
//   envelope = {"v":1,"kid","epk","iv","ct"}, all base64url; kid = SHA-256(pub)[0..16]
//
// This file is an ES module. The service worker imports it, and so does
// test/extension.js (Node has the same WebCrypto).

const te = new TextEncoder();

export function b64u(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(s) {
  const t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '==='.slice((t.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// scry project and session names: [a-zA-Z0-9._-], no dot at the start, at
// most 128 characters (the server and the Mac app use the same rule).
export const sanitizeName = (s) => String(s).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 128);

// { secret, pub } of a project token "scry_<secret>.<public key>". pub is ''
// for a token from before end-to-end encryption: never send with one.
export function parseToken(token) {
  const [secret = '', pub = ''] = String(token || '').trim().split('.');
  return { secret, pub };
}

// Throws when pub is not a 65-byte uncompressed P-256 point.
export async function checkPublicKey(pub) {
  const raw = unb64u(pub);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('the token has no valid encryption key');
  await crypto.subtle.importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
}

export async function sealLine(pubB64, project, session, line) {
  const subtle = crypto.subtle;
  const pub = unb64u(pubB64);
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const recipient = await subtle.importKey('raw', pub, curve, false, []);
  const eph = await subtle.generateKey(curve, true, ['deriveBits']);
  const epk = new Uint8Array(await subtle.exportKey('raw', eph.publicKey));
  const shared = await subtle.deriveBits({ name: 'ECDH', public: recipient }, eph.privateKey, 256);
  const salt = new Uint8Array(epk.length + pub.length);
  salt.set(epk);
  salt.set(pub, epk.length);
  const ikm = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('scry/v1/line') },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = te.encode(`scry/v1/line\n${project}\n${session}`);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, te.encode(line)));
  const kid = new Uint8Array(await subtle.digest('SHA-256', pub)).subarray(0, 16);
  return JSON.stringify({ v: 1, kid: b64u(kid), epk: b64u(epk), iv: b64u(iv), ct: b64u(ct) });
}
