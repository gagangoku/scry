package main

import (
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"
)

// End-to-end encryption on the server (lib/e2e.js describes the scheme).
//
// The server never sees the content of a session. The plugin encrypts each
// line to the public key of the account before it sends it. The spool keeps
// the envelopes. Only the user's Mac (which has the private key) decrypts
// them. The server keeps and can read: the user, project names, session ids,
// line counts, sizes and arrival times (for analytics and usage).
//
// For each user, the server keeps the public key of the account and the
// "escrow": the private key, encrypted with the recovery code of the user.
// The server cannot open the escrow. A new Mac signs in, gets the escrow and
// asks for the recovery code.

// Apps from before end-to-end encryption cannot read the spool (it has
// envelopes) and cannot set up a key. Thus they are always below the
// minimum, whatever LaunchDarkly says.
const e2eMinAppVersion = "1.1.0"

type AccountKey struct {
	KeyID     string          `json:"kid"`
	PublicKey string          `json:"pub"`
	Escrow    json.RawMessage `json:"escrow"`
	CreatedAt time.Time       `json:"createdAt"`
	UpdatedAt time.Time       `json:"updatedAt"`
}

const keysSchema = `
CREATE TABLE IF NOT EXISTS user_keys (
  user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  kid         TEXT NOT NULL,
  public_key  TEXT NOT NULL,
  escrow      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
`

func b64uDecode(s string) ([]byte, error) { return base64.RawURLEncoding.DecodeString(s) }

// keyID is the first 16 bytes of SHA-256 of the raw public key, b64url.
func keyID(pub []byte) string {
	h := sha256.Sum256(pub)
	return base64.RawURLEncoding.EncodeToString(h[:16])
}

// parsePublicKey checks a b64url uncompressed P-256 point and returns its kid.
func parsePublicKey(pub string) (string, error) {
	raw, err := b64uDecode(pub)
	if err != nil {
		return "", fmt.Errorf("the public key is not base64url")
	}
	if _, err := ecdh.P256().NewPublicKey(raw); err != nil || len(raw) != 65 {
		return "", fmt.Errorf("the public key is not an uncompressed P-256 point")
	}
	return keyID(raw), nil
}

// splitToken returns the part of a project token that the server checks:
// the secret before the dot. (The public key after the dot is for the plugin.)
func splitToken(token string) string {
	secret, _, _ := strings.Cut(strings.TrimSpace(token), ".")
	return secret
}

// envelopeSize checks that a line is an envelope for kid, and returns the
// size of its plain text (the size that counts for usage). For other lines,
// why is "plaintext", "kid" (a different key) or "malformed".
func envelopeSize(line, kid string) (size int64, why string) {
	var e struct {
		V   int    `json:"v"`
		Kid string `json:"kid"`
		Epk string `json:"epk"`
		IV  string `json:"iv"`
		CT  string `json:"ct"`
	}
	if err := json.Unmarshal([]byte(line), &e); err != nil || e.V != 1 || e.CT == "" {
		return 0, "plaintext"
	}
	if e.Kid != kid {
		return 0, "kid"
	}
	epk, err1 := b64uDecode(e.Epk)
	iv, err2 := b64uDecode(e.IV)
	ct, err3 := b64uDecode(e.CT)
	if err1 != nil || err2 != nil || err3 != nil || len(epk) != 65 || len(iv) != 12 || len(ct) < 16 {
		return 0, "malformed"
	}
	return int64(len(ct) - 16), ""
}

// ---------- storage ----------

func (s *Store) loadKeys() error {
	if _, err := s.db.Exec(keysSchema); err != nil {
		return err
	}
	rows, err := s.db.Query(`SELECT user_id, kid, public_key, escrow, created_at, updated_at FROM user_keys`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var uid, escrow, created, updated string
		k := &AccountKey{}
		if err := rows.Scan(&uid, &k.KeyID, &k.PublicKey, &escrow, &created, &updated); err != nil {
			return err
		}
		k.Escrow = json.RawMessage(escrow)
		k.CreatedAt, k.UpdatedAt = parseTime(created), parseTime(updated)
		if u := s.state.Users[uid]; u != nil {
			u.Key = k
		}
	}
	return rows.Err()
}

func (s *Store) saveKeyLocked(u *User) error {
	k := u.Key
	_, err := s.db.Exec(`INSERT INTO user_keys (user_id, kid, public_key, escrow, created_at, updated_at) VALUES (?,?,?,?,?,?)
		ON CONFLICT(user_id) DO UPDATE SET kid=excluded.kid, public_key=excluded.public_key, escrow=excluded.escrow,
			created_at=excluded.created_at, updated_at=excluded.updated_at`,
		u.ID, k.KeyID, k.PublicKey, string(k.Escrow), fmtTime(k.CreatedAt), fmtTime(k.UpdatedAt))
	return err
}

// ---------- routes ----------

// GET /keys: the public key and escrow of the account (404 before the Mac
// app sets up a key).
func (s *Server) handleGetKey(w http.ResponseWriter, r *http.Request, u *User) {
	s.store.mu.Lock()
	k := u.Key
	s.store.mu.Unlock()
	if k == nil {
		writeErr(w, 404, "no encryption key yet: Scry for Mac sets one up when you sign in")
		return
	}
	writeJSON(w, 200, k)
}

// PUT /keys {pub, escrow, replace?}, only from the Mac app: sets up the
// account key, or keeps a new escrow for the same key (a new recovery
// code). A different key replaces the old key only with replace: true (the
// user lost the recovery code and started again). After that, the server
// refuses lines and tokens for the old key.
func (s *Server) handlePutKey(w http.ResponseWriter, r *http.Request, u *User) {
	if !fromApp(r) {
		writeErr(w, 403, "the encryption key is set up in the Scry Mac app")
		return
	}
	var body struct {
		Pub     string          `json:"pub"`
		Escrow  json.RawMessage `json:"escrow"`
		Replace bool            `json:"replace"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	kid, err := parsePublicKey(body.Pub)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	var esc struct {
		V   int    `json:"v"`
		Kid string `json:"kid"`
		Pub string `json:"pub"`
		CT  string `json:"ct"`
	}
	if len(body.Escrow) > 4096 || json.Unmarshal(body.Escrow, &esc) != nil || esc.V != 1 || esc.Kid != kid || esc.Pub != body.Pub || esc.CT == "" {
		writeErr(w, 400, "escrow must be the key's escrow (v 1, same kid and pub)")
		return
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	now := time.Now().UTC()
	prev := u.Key
	if prev != nil && prev.KeyID != kid && !body.Replace {
		writeJSON(w, 409, map[string]any{"error": "this account already has another encryption key: enter its recovery code, or start over with a new key", "kid": prev.KeyID})
		return
	}
	k := &AccountKey{KeyID: kid, PublicKey: body.Pub, Escrow: body.Escrow, CreatedAt: now, UpdatedAt: now}
	if prev != nil && prev.KeyID == kid {
		k.CreatedAt = prev.CreatedAt
	}
	u.Key = k
	if err := s.store.saveKeyLocked(u); err != nil {
		u.Key = prev
		log.Printf("scry: saving a key: %v", err)
		writeErr(w, 500, "could not save the key")
		return
	}
	if prev != nil && prev.KeyID != kid {
		log.Printf("scry: user %s replaced their encryption key %s with %s", u.ID, prev.KeyID, kid)
	}
	writeJSON(w, 200, k)
}

// keyPublicLocked is the key as /me shows it (without the escrow).
func keyPublicLocked(u *User) any {
	if u.Key == nil {
		return nil
	}
	return map[string]any{"kid": u.Key.KeyID, "createdAt": u.Key.CreatedAt, "updatedAt": u.Key.UpdatedAt}
}
