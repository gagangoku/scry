package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// The plugin's and the Mac's side of lib/e2e.js, in Go, for the tests.

type testKey struct {
	priv *ecdh.PrivateKey
	pub  string
	kid  string
}

func newTestKey() *testKey {
	priv, _ := ecdh.P256().GenerateKey(rand.Reader)
	raw := priv.PublicKey().Bytes()
	return &testKey{priv: priv, pub: base64.RawURLEncoding.EncodeToString(raw), kid: keyID(raw)}
}

func (k *testKey) escrow() map[string]any {
	return map[string]any{"v": 1, "kid": k.kid, "pub": k.pub, "salt": "c2FsdA", "iv": "aXY", "ct": "b3BhcXVl"}
}

func lineKey(shared, epk, pub []byte) cipher.AEAD {
	salt := append(append([]byte{}, epk...), pub...)
	key, _ := hkdf.Key(sha256.New, shared, salt, "scry/v1/line", 32)
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)
	return gcm
}

func encryptTestLine(pubB64, project, session, line string) string {
	pubRaw, _ := base64.RawURLEncoding.DecodeString(pubB64)
	pub, err := ecdh.P256().NewPublicKey(pubRaw)
	if err != nil {
		panic(err)
	}
	eph, _ := ecdh.P256().GenerateKey(rand.Reader)
	shared, _ := eph.ECDH(pub)
	epk := eph.PublicKey().Bytes()
	iv := make([]byte, 12)
	rand.Read(iv)
	ct := lineKey(shared, epk, pubRaw).Seal(nil, iv, []byte(line), []byte("scry/v1/line\n"+project+"\n"+session))
	b, _ := json.Marshal(map[string]any{"v": 1, "kid": keyID(pubRaw), "epk": base64.RawURLEncoding.EncodeToString(epk),
		"iv": base64.RawURLEncoding.EncodeToString(iv), "ct": base64.RawURLEncoding.EncodeToString(ct)})
	return string(b)
}

func (k *testKey) decrypt(project, session, envelope string) (string, error) {
	var e struct{ Kid, Epk, IV, CT string }
	if err := json.Unmarshal([]byte(envelope), &e); err != nil {
		return "", err
	}
	if e.Kid != k.kid {
		return "", fmt.Errorf("kid %s", e.Kid)
	}
	epk, _ := base64.RawURLEncoding.DecodeString(e.Epk)
	iv, _ := base64.RawURLEncoding.DecodeString(e.IV)
	ct, _ := base64.RawURLEncoding.DecodeString(e.CT)
	ep, err := ecdh.P256().NewPublicKey(epk)
	if err != nil {
		return "", err
	}
	shared, _ := k.priv.ECDH(ep)
	pt, err := lineKey(shared, epk, k.priv.PublicKey().Bytes()).Open(nil, iv, ct, []byte("scry/v1/line\n"+project+"\n"+session))
	return string(pt), err
}

// rawIngest posts lines as they are (no encryption).
func (f *fixture) rawIngest(token, project, session string, lines ...string) resp {
	return f.do("POST", "/ingest", strings.Join(lines, "\n")+"\n", map[string]string{
		"Authorization": "Bearer " + token, "X-Project": project, "X-Session-Id": session, "Content-Type": "application/x-ndjson",
	})
}

func TestEndToEndEncryption(t *testing.T) {
	f := newFixture(t, nil)
	web := f.signIn("1", "a@x.com")
	// Before the Mac app sets up a key there are no tokens to make
	bare := f.deviceNoKey("1", "a@x.com")
	expect(t, f.do("GET", "/keys", nil, bare).status, 404, "no key yet")
	r := f.do("POST", "/projects", map[string]string{"name": "work"}, bare)
	expect(t, r.status, 409, "project before a key")
	expect(t, f.do("GET", "/me", nil, web).json["encryption"], nil, "no key in /me")

	// The key is set up from the app only
	k := newTestKey()
	expect(t, f.do("PUT", "/keys", map[string]any{"pub": k.pub, "escrow": k.escrow()}, web).status, 403, "not from the web")
	bad := k.escrow()
	bad["kid"] = "other"
	expect(t, f.do("PUT", "/keys", map[string]any{"pub": k.pub, "escrow": bad}, bare).status, 400, "escrow for another key")
	expect(t, f.do("PUT", "/keys", map[string]any{"pub": "AAAA", "escrow": k.escrow()}, bare).status, 400, "not a point")
	r = f.do("PUT", "/keys", map[string]any{"pub": k.pub, "escrow": k.escrow()}, bare)
	expect(t, r.status, 200, "key set up")
	f.keys["1"] = k
	expect(t, r.json["kid"], k.kid, "kid computed by the server")
	got := f.do("GET", "/keys", nil, web)
	expect(t, [2]any{got.json["pub"], got.json["escrow"].(map[string]any)["ct"]}, [2]any{k.pub, "b3BhcXVl"}, "key and escrow for a new Mac")
	expect(t, f.do("GET", "/me", nil, web).json["encryption"].(map[string]any)["kid"], k.kid, "kid in /me")
	// A new recovery code: same key, new escrow
	esc := k.escrow()
	esc["ct"] = "bmV3"
	expect(t, f.do("PUT", "/keys", map[string]any{"pub": k.pub, "escrow": esc}, bare).status, 200, "new escrow")

	// Tokens carry the public key; the server keeps a hash of the secret only
	r = f.do("POST", "/projects", map[string]string{"name": "work"}, bare)
	expect(t, r.status, 201, "project")
	tok := r.json["token"].(string)
	secret, pub, _ := strings.Cut(tok, ".")
	expect(t, pub, k.pub, "public key in the token")
	f.srv.store.mu.Lock()
	expect(t, f.srv.store.state.Users["g_1"].Projects["work"].TokenHash, hashToken(secret), "hash of the secret")
	f.srv.store.mu.Unlock()

	// Plaintext is refused; envelopes are spooled as they are, metered at
	// the plaintext's size
	r = f.rawIngest(tok, "work", "s1", `{"kind":"prompt","prompt":"secret plans"}`)
	expect(t, r.status, 400, "plaintext refused")
	expect(t, f.rawIngest(tok, "work", "s1", `{"v":1,"kid":"`+k.kid+`","epk":"AA","iv":"AA","ct":"AAAA"}`).status, 400, "malformed envelope")
	line := `{"kind":"prompt","prompt":"secret plans"}`
	env := encryptTestLine(pub, "work", "s1", line)
	expect(t, f.rawIngest(tok, "work", "s1", env).status, 200, "envelope accepted")
	expect(t, f.rawIngest(secret, "work", "s1", encryptTestLine(pub, "work", "s1", "x")).status, 200, "the secret alone authenticates")
	expect(t, f.do("GET", "/me", nil, web).json["usedBytes"], len(line)+1+2, "metered as plaintext")
	dev := f.device("1", "a@x.com")
	pull := f.do("POST", "/sync/pull", map[string]any{}, dev)
	id := int64(pull.json["segments"].([]any)[0].(map[string]any)["id"].(float64))
	body := string(f.do("GET", fmt.Sprintf("/sync/segment?id=%d", id), nil, dev).body)
	if strings.Contains(body, "secret plans") {
		t.Fatal("plaintext in the spool")
	}
	var rec spoolRecord
	json.Unmarshal([]byte(strings.Split(body, "\n")[0]), &rec)
	expect(t, rec.Line, env, "envelope spooled byte for byte")
	pt, err := k.decrypt(rec.Project, rec.Session, rec.Line)
	expect(t, [2]any{pt, err}, [2]any{line, nil}, "the Mac decrypts it")
	if _, err := k.decrypt(rec.Project, "s2", rec.Line); err == nil {
		t.Fatal("a line moved to another session must not decrypt")
	}

	// Replacing the key needs replace: true; then the old key's lines and
	// tokens are refused
	k2 := newTestKey()
	expect(t, f.do("PUT", "/keys", map[string]any{"pub": k2.pub, "escrow": k2.escrow()}, bare).status, 409, "another key without replace")
	expect(t, f.do("PUT", "/keys", map[string]any{"pub": k2.pub, "escrow": k2.escrow(), "replace": true}, bare).status, 200, "replaced")
	f.keys["1"] = k2
	expect(t, f.rawIngest(tok, "work", "s1", encryptTestLine(pub, "work", "s1", line)).status, 409, "old key refused")
	r = f.do("POST", "/projects/token", map[string]string{"name": "work"}, bare)
	expect(t, strings.SplitN(r.json["token"].(string), ".", 2)[1], k2.pub, "new token, new key")
	expect(t, f.ingest(r.json["token"].(string), "work", "s1", line).status, 200, "new token works")
}
