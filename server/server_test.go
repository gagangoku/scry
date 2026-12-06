package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/launchdarkly/go-sdk-common/v3/ldvalue"
	ld "github.com/launchdarkly/go-server-sdk/v7"
	"github.com/launchdarkly/go-server-sdk/v7/ldcomponents"
	"github.com/launchdarkly/go-server-sdk/v7/testhelpers/ldtestdata"
)

const testClient = "web.apps.googleusercontent.com"
const testDesktop = "desktop.apps.googleusercontent.com"

type fixture struct {
	t       *testing.T
	srv     *Server
	ts      *httptest.Server
	key     *rsa.PrivateKey
	stripeM sync.Mutex
	stripe  []url.Values
	subQty  int64 // the fake Stripe subscription's quantity
	dataDir string
	keys    map[string]*testKey // per Google sub: the account's encryption key
}

func b64(v any) string {
	b, _ := json.Marshal(v)
	return base64.RawURLEncoding.EncodeToString(b)
}

func (f *fixture) idToken(claims map[string]any, key *rsa.PrivateKey, kid string) string {
	c := map[string]any{"iss": "https://accounts.google.com", "aud": testClient, "exp": time.Now().Add(10 * time.Minute).Unix(), "email_verified": true}
	for k, v := range claims {
		c[k] = v
	}
	h := b64(map[string]string{"alg": "RS256", "kid": kid, "typ": "JWT"})
	p := b64(c)
	d := sha256.Sum256([]byte(h + "." + p))
	sig, _ := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, d[:])
	return h + "." + p + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func newFixture(t *testing.T, mutate func(*Config)) *fixture {
	t.Helper()
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	f := &fixture{t: t, key: key, dataDir: t.TempDir(), keys: map[string]*testKey{}}
	google := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "public, max-age=3600")
		json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
			"kid": "k1", "kty": "RSA", "alg": "RS256",
			"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
		}}})
	}))
	t.Cleanup(google.Close)
	stripe := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		v, _ := url.ParseQuery(string(b))
		v.Set("_path", r.URL.Path)
		v.Set("_auth", r.Header.Get("Authorization"))
		f.stripeM.Lock()
		f.stripe = append(f.stripe, v)
		if r.URL.Path == "/v1/subscriptions/sub_1" {
			if r.Method == "POST" {
				f.subQty, _ = strconv.ParseInt(v.Get("items[0][quantity]"), 10, 64)
			}
			sub := map[string]any{"id": "sub_1", "customer": "cus_1", "status": "active", "current_period_end": 1900000000,
				"metadata": map[string]string{"userId": "g_1"},
				"items":    map[string]any{"data": []map[string]any{{"id": "si_1", "quantity": f.subQty}}}}
			f.stripeM.Unlock()
			json.NewEncoder(w).Encode(sub)
			return
		}
		f.stripeM.Unlock()
		json.NewEncoder(w).Encode(map[string]string{"url": "https://stripe.test" + r.URL.Path})
	}))
	t.Cleanup(stripe.Close)
	pluginDir := filepath.Join(t.TempDir(), "claude-chat-logger")
	os.MkdirAll(filepath.Join(pluginDir, "hooks"), 0o755)
	os.WriteFile(filepath.Join(pluginDir, "hooks", "register.ts"), []byte("export {}\n"), 0o644)
	publicDir := t.TempDir()
	os.WriteFile(filepath.Join(publicDir, "account.html"), []byte("<title>account</title>"), 0o644)
	os.WriteFile(filepath.Join(publicDir, "index.html"), []byte("<title>landing</title>"), 0o644)
	os.WriteFile(filepath.Join(publicDir, "terms.html"), []byte("<title>terms</title>"), 0o644)
	os.WriteFile(filepath.Join(publicDir, "privacy.html"), []byte("<title>privacy</title>"), 0o644)
	cfg := Config{
		DataDir: f.dataDir, PublicDir: publicDir, PluginDir: pluginDir,
		WebClientID: testClient, ClientIDs: []string{testClient, testDesktop},
		AdminEmails: map[string]bool{"admin@example.com": true}, PublicURL: "https://scry.example",
		FreeBytes: 2000, SpoolBytes: 5000, PricePerGBUSD: 10, LongPoll: 2 * time.Second,
		Build:  map[string]any{"version": "test"},
		Stripe: &Stripe{SecretKey: "sk_test", WebhookSecret: "whsec", PriceGB: "price_gb", APIBase: stripe.URL, Client: http.DefaultClient},
		Google: &GoogleVerifier{CertsURL: google.URL, ClientIDs: []string{testClient, testDesktop}, Client: http.DefaultClient},
	}
	if mutate != nil {
		mutate(&cfg)
	}
	srv, err := NewServer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	f.srv = srv
	f.ts = httptest.NewServer(srv)
	t.Cleanup(func() { f.ts.Close(); srv.Close() })
	return f
}

type resp struct {
	status int
	header http.Header
	body   []byte
	json   map[string]any
	list   []any
}

func (f *fixture) do(method, path string, body any, headers map[string]string) resp {
	f.t.Helper()
	var rd io.Reader
	ct := ""
	switch b := body.(type) {
	case nil:
	case string:
		rd = strings.NewReader(b)
	default:
		j, _ := json.Marshal(b)
		rd = bytes.NewReader(j)
		ct = "application/json"
	}
	req, _ := http.NewRequest(method, f.ts.URL+path, rd)
	if ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	r := resp{status: res.StatusCode, header: res.Header, body: b}
	_ = json.Unmarshal(b, &r.json)
	_ = json.Unmarshal(b, &r.list)
	return r
}

func expect(t *testing.T, got, want any, what string) {
	t.Helper()
	norm := func(v any) string {
		if f, ok := v.(float64); ok && f == float64(int64(f)) {
			return fmt.Sprint(int64(f))
		}
		return fmt.Sprint(v)
	}
	if norm(got) != norm(want) {
		t.Fatalf("%s: got %v, want %v", what, got, want)
	}
}

// signIn answers the cookie header for a browser session.
func (f *fixture) signIn(sub, email string) map[string]string {
	f.t.Helper()
	r := f.do("POST", "/auth/google", map[string]string{"credential": f.idToken(map[string]any{"sub": sub, "email": email, "name": "N"}, f.key, "k1")}, nil)
	expect(f.t, r.status, 200, "sign in "+string(r.body))
	c := r.header.Get("Set-Cookie")
	if !strings.Contains(c, "HttpOnly") || !strings.Contains(c, "Secure") || !strings.Contains(c, "SameSite=Lax") {
		f.t.Fatalf("cookie flags: %s", c)
	}
	return map[string]string{"Cookie": strings.Split(c, ";")[0]}
}

// device signs the Mac app in and sets up the account's encryption key, as
// the app does, and answers its bearer header.
func (f *fixture) device(sub, email string) map[string]string {
	f.t.Helper()
	h := f.deviceNoKey(sub, email)
	k := f.keys[sub]
	if k == nil {
		k = newTestKey()
		f.keys[sub] = k
	}
	r := f.do("PUT", "/keys", map[string]any{"pub": k.pub, "escrow": k.escrow()}, h)
	expect(f.t, r.status, 200, "set up the key "+string(r.body))
	return h
}

// deviceNoKey signs the Mac app in (desktop client id) and answers its bearer header.
func (f *fixture) deviceNoKey(sub, email string) map[string]string {
	f.t.Helper()
	r := f.do("POST", "/auth/google", map[string]string{
		"credential": f.idToken(map[string]any{"sub": sub, "email": email, "aud": testDesktop}, f.key, "k1"),
		"device":     "Test Mac",
	}, nil)
	expect(f.t, r.status, 200, "device sign in "+string(r.body))
	if r.header.Get("Set-Cookie") != "" {
		f.t.Fatal("device sign-in must not set a cookie")
	}
	tok, _ := r.json["deviceToken"].(string)
	if !strings.HasPrefix(tok, deviceTokenPfx) {
		f.t.Fatalf("device token %q", tok)
	}
	return map[string]string{"Authorization": "Bearer " + tok}
}

// newProject creates a project through the Mac app (the only way) and
// answers its ingest token.
func (f *fixture) newProject(sub, email, name string) string {
	f.t.Helper()
	r := f.do("POST", "/projects", map[string]string{"name": name}, f.device(sub, email))
	expect(f.t, r.status, 201, "create project "+string(r.body))
	return r.json["token"].(string)
}

// ingest sends lines as the plugin does: each encrypted to the public key in
// the token, for that project and session.
func (f *fixture) ingest(token, project, session string, lines ...string) resp {
	_, pub, _ := strings.Cut(token, ".")
	if pub == "" {
		return f.rawIngest(token, project, session, lines...)
	}
	sealed := make([]string, len(lines))
	for i, l := range lines {
		sealed[i] = encryptTestLine(pub, project, sanitizeName(session), l)
	}
	return f.rawIngest(token, project, session, sealed...)
}

func TestPublicRoutes(t *testing.T) {
	f := newFixture(t, nil)
	expect(t, f.do("GET", "/healthz", nil, nil).status, 200, "healthz")
	expect(t, string(f.do("GET", "/", nil, nil).body), "<title>landing</title>", "landing")
	expect(t, string(f.do("GET", "/app", nil, nil).body), "<title>account</title>", "account page")
	expect(t, string(f.do("GET", "/terms", nil, nil).body), "<title>terms</title>", "terms page")
	expect(t, string(f.do("GET", "/privacy", nil, nil).body), "<title>privacy</title>", "privacy page")
	r := f.do("GET", "/auth/config", nil, nil)
	expect(t, r.json["google"], testClient, "client id")
	expect(t, r.json["billing"], true, "billing")
	// No search or session views on the server
	for _, p := range []string{"/search?q=x", "/sessions", "/session?id=x"} {
		expect(t, f.do("GET", p, nil, nil).status, 404, p)
	}
	for _, p := range []string{"/me", "/projects"} {
		r := f.do("GET", p, nil, nil)
		expect(t, r.status, 401, p)
		expect(t, r.header.Get("WWW-Authenticate"), "", "no basic prompt")
	}
	// The plugin tarball
	r = f.do("GET", "/plugin", nil, nil)
	expect(t, r.status, 200, "plugin")
	gz, err := gzip.NewReader(bytes.NewReader(r.body))
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(gz)
	names := []string{}
	for {
		h, err := tr.Next()
		if err != nil {
			break
		}
		names = append(names, h.Name)
	}
	expect(t, strings.Join(names, ","), "claude-chat-logger/,claude-chat-logger/hooks/,claude-chat-logger/hooks/register.ts", "plugin files")
}

func TestGoogleSignIn(t *testing.T) {
	f := newFixture(t, nil)
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	bad := []string{
		f.idToken(map[string]any{"sub": "1", "email": "a@x.com", "aud": "someone-else"}, f.key, "k1"),
		f.idToken(map[string]any{"sub": "1", "email": "a@x.com", "email_verified": false}, f.key, "k1"),
		f.idToken(map[string]any{"sub": "1", "email": "a@x.com", "exp": time.Now().Add(-time.Hour).Unix()}, f.key, "k1"),
		f.idToken(map[string]any{"sub": "1", "email": "a@x.com", "iss": "https://evil"}, f.key, "k1"),
		f.idToken(map[string]any{"sub": "../x", "email": "a@x.com"}, f.key, "k1"),
		f.idToken(map[string]any{"sub": "1", "email": "a@x.com"}, other, "k1"),
		f.idToken(map[string]any{"sub": "1", "email": "a@x.com"}, f.key, "nope"),
		"not.a.jwt",
	}
	for i, cred := range bad {
		r := f.do("POST", "/auth/google", map[string]string{"credential": cred}, nil)
		expect(t, r.status, 401, fmt.Sprintf("bad credential %d (%s)", i, r.body))
	}
	// JSON only, so a cross-site form cannot post
	expect(t, f.do("POST", "/auth/google", "credential=x", map[string]string{"Content-Type": "application/x-www-form-urlencoded"}).status, 415, "form post")

	a := f.signIn("111", "Alice@Gmail.com")
	r := f.do("GET", "/me", nil, a)
	expect(t, r.json["email"], "alice@gmail.com", "email lowercased")
	expect(t, r.json["usedBytes"], 0, "used")
	expect(t, r.json["allowanceBytes"], 2000, "free allowance")
	// Session tokens are stored hashed
	raw := strings.TrimPrefix(a["Cookie"], sessionCookie+"=")
	var n int
	f.srv.store.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE token_hash = ?`, hashToken(raw)).Scan(&n)
	expect(t, n, 1, "session stored by hash")
	f.srv.store.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE token_hash = ?`, raw).Scan(&n)
	expect(t, n, 0, "never the token itself")
	// The Mac app signs in with its own client id and gets a bearer token
	d := f.device("111", "alice@gmail.com")
	expect(t, f.do("GET", "/me", nil, d).json["devices"], 1, "devices")
	// Sign out ends that session only
	expect(t, f.do("POST", "/auth/logout", map[string]any{}, a).status, 204, "logout")
	expect(t, f.do("GET", "/me", nil, a).status, 401, "after logout")
	expect(t, f.do("GET", "/me", nil, d).status, 200, "device still signed in")
}

func TestProjectsArePerUser(t *testing.T) {
	f := newFixture(t, nil)
	wa := f.signIn("1", "a@x.com")
	// Only the Mac app creates projects and issues tokens; the web lists them
	r := f.do("POST", "/projects", map[string]string{"name": "work"}, wa)
	expect(t, r.status, 403, "web cannot create")
	if !strings.Contains(r.json["error"].(string), "Scry Mac app") {
		t.Fatalf("403 message: %s", r.json["error"])
	}
	a, b := f.device("1", "a@x.com"), f.device("2", "b@x.com")
	r = f.do("POST", "/projects", map[string]string{"name": "work"}, a)
	expect(t, r.status, 201, "create")
	aTok := r.json["token"].(string)
	// Names are per user: Bob can also have "work"
	r = f.do("POST", "/projects", map[string]string{"name": "work"}, b)
	expect(t, r.status, 201, "same name for another user")
	bTok := r.json["token"].(string)
	expect(t, f.do("POST", "/projects", map[string]string{"name": "work"}, a).status, 409, "duplicate")
	expect(t, f.do("POST", "/projects", map[string]string{"name": "../x"}, a).status, 400, "bad name")
	expect(t, len(f.do("GET", "/projects", nil, a).list), 1, "list")
	expect(t, len(f.do("GET", "/projects", nil, wa).list), 1, "the web lists them")
	expect(t, f.do("POST", "/projects/token", map[string]string{"name": "work"}, wa).status, 403, "web cannot rotate")
	// Tokens write only to their owner's project
	expect(t, f.ingest(aTok, "work", "s1", `{"kind":"prompt","prompt":"alice"}`).status, 200, "ingest a")
	expect(t, f.ingest(bTok, "work", "s1", `{"kind":"prompt","prompt":"bob"}`).status, 200, "ingest b")
	expect(t, f.ingest(aTok, "other", "s1", `{"x":1}`).status, 403, "wrong project")
	expect(t, f.ingest(aTok, "", "s1", `{"x":1}`).status, 400, "no project")
	expect(t, f.ingest("scry_nope", "work", "s1", `{"x":1}`).status, 401, "bad token")
	// Rotating retires the old token
	r = f.do("POST", "/projects/token", map[string]string{"name": "work"}, a)
	expect(t, r.status, 200, "rotate")
	expect(t, f.ingest(aTok, "work", "s1", `{"x":1}`).status, 401, "old token")
	expect(t, f.ingest(r.json["token"].(string), "work", "s1", `{"x":1}`).status, 200, "new token")
	expect(t, f.do("POST", "/projects/token", map[string]string{"name": "ghost"}, a).status, 404, "rotate missing")

	// Each user's Mac only ever sees their own data
	da, db := f.device("1", "a@x.com"), f.device("2", "b@x.com")
	for _, c := range []struct {
		h    map[string]string
		sub  string
		want string
	}{{da, "1", "alice"}, {db, "2", "bob"}} {
		r := f.do("POST", "/sync/pull", map[string]any{}, c.h)
		segs := r.json["segments"].([]any)
		id := int64(segs[0].(map[string]any)["id"].(float64))
		body := string(f.do("GET", fmt.Sprintf("/sync/segment?id=%d", id), nil, c.h).body)
		var all []string
		for _, l := range strings.Split(strings.TrimSpace(body), "\n") {
			var rec spoolRecord
			json.Unmarshal([]byte(l), &rec)
			pt, err := f.keys[c.sub].decrypt(rec.Project, rec.Session, rec.Line)
			if err != nil {
				t.Fatalf("segment for %s does not decrypt with their key: %v", c.want, err)
			}
			all = append(all, pt)
		}
		joined := strings.Join(all, "\n")
		if !strings.Contains(joined, c.want) || strings.Contains(joined, map[string]string{"alice": "bob", "bob": "alice"}[c.want]) {
			t.Fatalf("segment for %s: %s", c.want, joined)
		}
	}
}

func TestSyncDrainsTheSpool(t *testing.T) {
	f := newFixture(t, nil)
	web := f.signIn("1", "a@x.com")
	tok := f.newProject("1", "a@x.com", "work")
	dev := f.device("1", "a@x.com")

	// Lines as sent, including ones that are not JSON, survive byte for byte
	lines := []string{`{"ts":"2026-01-02T03:04:05Z","kind":"prompt","prompt":"hi <b> & é"}`, `not json`}
	expect(t, f.ingest(tok, "work", "sess-1", lines...).status, 200, "ingest")
	r := f.do("POST", "/sync/pull", map[string]any{}, dev)
	segs := r.json["segments"].([]any)
	expect(t, len(segs), 1, "one segment")
	id := int64(segs[0].(map[string]any)["id"].(float64))
	body := f.do("GET", fmt.Sprintf("/sync/segment?id=%d", id), nil, dev).body
	var got []spoolRecord
	for _, l := range strings.Split(strings.TrimSpace(string(body)), "\n") {
		var rec spoolRecord
		if err := json.Unmarshal([]byte(l), &rec); err != nil {
			t.Fatal(err)
		}
		got = append(got, rec)
	}
	expect(t, len(got), 2, "records")
	for i := range lines {
		pt, err := f.keys["1"].decrypt(got[i].Project, got[i].Session, got[i].Line)
		expect(t, [2]any{pt, err}, [2]any{lines[i], nil}, fmt.Sprintf("line %d decrypts to what was sent", i))
	}
	expect(t, got[0].Project+"/"+got[0].Session, "work/sess-1", "where")
	pending := f.do("GET", "/me", nil, web).json["pendingBytes"].(float64)
	if pending <= 0 {
		t.Fatal("pending bytes should count the spool")
	}
	// Acked segments are deleted from the server
	r = f.do("POST", "/sync/ack", map[string]any{"ids": []int64{id}}, dev)
	expect(t, r.json["deleted"], 1, "deleted")
	expect(t, r.json["pendingBytes"], 0, "pending after ack")
	expect(t, f.do("GET", fmt.Sprintf("/sync/segment?id=%d", id), nil, dev).status, 404, "gone")
	files, _ := os.ReadDir(filepath.Join(f.dataDir, "spool", "g_1"))
	expect(t, len(files), 0, "spool dir empty")
	// ... but still count toward the metered usage
	expect(t, f.do("GET", "/me", nil, web).json["usedBytes"], len(lines[0])+len(lines[1])+2, "used bytes")

	// Long poll: a waiting pull returns as soon as a line arrives
	done := make(chan resp, 1)
	start := time.Now()
	go func() { done <- f.do("POST", "/sync/pull?wait=10", map[string]any{}, dev) }()
	time.Sleep(200 * time.Millisecond)
	expect(t, f.ingest(tok, "work", "sess-1", `{"n":2}`).status, 200, "ingest while polling")
	r = <-done
	if time.Since(start) > 1500*time.Millisecond {
		t.Fatalf("long poll took %v", time.Since(start))
	}
	expect(t, len(r.json["segments"].([]any)), 1, "woken with a segment")
	// With nothing to send, the wait ends at the server's limit (2s here)
	f.do("POST", "/sync/ack", map[string]any{"ids": []int64{int64(r.json["segments"].([]any)[0].(map[string]any)["id"].(float64))}}, dev)
	start = time.Now()
	r = f.do("POST", "/sync/pull?wait=60", map[string]any{}, dev)
	if d := time.Since(start); d < 1500*time.Millisecond || d > 4*time.Second {
		t.Fatalf("idle long poll took %v", d)
	}
	expect(t, len(r.json["segments"].([]any)), 0, "nothing new")
	// Pulls record when the Mac last synced
	if f.do("GET", "/me", nil, web).json["lastSyncAt"] == nil {
		t.Fatal("lastSyncAt not set")
	}
}

func TestQuotasAndSpoolCap(t *testing.T) {
	// free 2000 bytes; spool 10000 bytes (it holds envelopes, larger than the
	// plaintext that is metered)
	f := newFixture(t, func(c *Config) { c.SpoolBytes = 10000 })
	web := f.signIn("1", "a@x.com")
	tok := f.newProject("1", "a@x.com", "work")
	line := `{"x":"` + strings.Repeat("a", 590) + `"}` // 598 bytes + newline
	for i := 0; i < 3; i++ {
		expect(t, f.ingest(tok, "work", "s", line).status, 200, "under the free allowance")
	}
	r := f.ingest(tok, "work", "s", line, line)
	expect(t, r.status, 402, "over the allowance")
	if !strings.Contains(r.json["error"].(string), "add storage ($10 per GB per month) at https://scry.example/app#billing") {
		t.Fatalf("402 message: %s", r.json["error"])
	}
	expect(t, f.do("GET", "/me", nil, web).json["usedBytes"], 1797, "nothing counted on 402")

	// Subscribing starts at Checkout: a subscription with the GB as quantity
	expect(t, f.do("POST", "/billing/storage", map[string]any{"gb": 0}, web).status, 400, "0 GB")
	expect(t, f.do("POST", "/billing/portal", map[string]any{}, web).status, 400, "portal before subscribing")
	r = f.do("POST", "/billing/storage", map[string]any{"gb": 3}, web)
	expect(t, r.json["url"], "https://stripe.test/v1/checkout/sessions", "checkout url")
	co := f.stripe[len(f.stripe)-1]
	expect(t, co.Get("_auth"), "Bearer sk_test", "stripe auth")
	expect(t, co.Get("mode"), "subscription", "monthly")
	expect(t, co.Get("line_items[0][price]"), "price_gb", "price")
	expect(t, co.Get("line_items[0][quantity]"), "3", "quantity")
	expect(t, co.Get("client_reference_id"), "g_1", "user")
	expect(t, co.Get("subscription_data[metadata][userId]"), "g_1", "subscription tagged with the user")
	expect(t, co.Get("success_url"), "https://scry.example/app?billing=success", "return")

	hook := func(ev map[string]any, secret string, ts int64) resp {
		raw, _ := json.Marshal(ev)
		mac := hmac.New(sha256.New, []byte(secret))
		fmt.Fprintf(mac, "%d.%s", ts, raw)
		return f.do("POST", "/billing/webhook", string(raw), map[string]string{
			"Content-Type": "application/json", "Stripe-Signature": fmt.Sprintf("t=%d,v1=%s", ts, hex.EncodeToString(mac.Sum(nil))),
		})
	}
	subEvent := func(typ, status string, qty, created int64) map[string]any {
		return map[string]any{"type": typ, "created": created, "data": map[string]any{"object": map[string]any{
			"id": "sub_1", "customer": "cus_1", "status": status, "current_period_end": 1900000000,
			"metadata": map[string]string{"userId": "g_1"},
			"items":    map[string]any{"data": []map[string]any{{"id": "si_1", "quantity": qty}}},
		}}}
	}
	now := time.Now().Unix()
	created := subEvent("customer.subscription.created", "active", 3, now)
	expect(t, hook(created, "wrong", now).status, 400, "bad signature")
	expect(t, hook(created, "whsec", now-3600).status, 400, "stale")
	// Not paid yet: nothing granted
	expect(t, hook(subEvent("customer.subscription.created", "incomplete", 3, now-10), "whsec", now).status, 200, "incomplete")
	expect(t, f.do("GET", "/me", nil, web).json["allowanceBytes"], 2000, "incomplete grants nothing")
	expect(t, hook(map[string]any{"type": "checkout.session.completed", "created": now, "data": map[string]any{"object": map[string]any{
		"id": "cs_1", "client_reference_id": "g_1", "customer": "cus_1"}}}, "whsec", now).status, 200, "checkout completed")
	expect(t, hook(created, "whsec", now).status, 200, "active")
	expect(t, hook(created, "whsec", now).status, 200, "retried")
	me := f.do("GET", "/me", nil, web).json
	expect(t, me["subscribedGB"], 3, "subscribed")
	expect(t, me["allowanceBytes"], 3*GB+2000, "allowance")
	expect(t, f.ingest(tok, "work", "s", line, line).status, 200, "ingest after subscribing")

	// Changing the GB updates the subscription in place
	f.subQty = 3
	r = f.do("POST", "/billing/storage", map[string]any{"gb": 5}, web)
	expect(t, r.status, 200, "change "+string(r.body))
	expect(t, r.json["subscribedGB"], 5, "now 5 GB")
	up := f.stripe[len(f.stripe)-1]
	expect(t, up.Get("_path"), "/v1/subscriptions/sub_1", "update path")
	expect(t, up.Get("items[0][id]"), "si_1", "item")
	expect(t, up.Get("proration_behavior"), "create_prorations", "prorated")
	// A late webhook from before the change does not undo it
	expect(t, hook(subEvent("customer.subscription.updated", "active", 3, now-5), "whsec", now).status, 200, "late event")
	expect(t, f.do("GET", "/me", nil, web).json["subscribedGB"], 5, "late event ignored")
	// The portal, for cancelling and cards
	expect(t, f.do("POST", "/billing/portal", map[string]any{}, web).json["url"], "https://stripe.test/v1/billing_portal/sessions", "portal")
	expect(t, f.stripe[len(f.stripe)-1].Get("customer"), "cus_1", "portal customer")
	// past_due keeps the storage while Stripe retries; cancelling drops it
	expect(t, hook(subEvent("customer.subscription.updated", "past_due", 5, now+10), "whsec", now).status, 200, "past due")
	expect(t, f.do("GET", "/me", nil, web).json["subscribedGB"], 5, "past due keeps storage")
	expect(t, hook(subEvent("customer.subscription.deleted", "canceled", 5, now+20), "whsec", now).status, 200, "deleted")
	me = f.do("GET", "/me", nil, web).json
	expect(t, me["subscribedGB"], 0, "cancelled")
	expect(t, me["allowanceBytes"], 2000, "back to free")
	r = f.ingest(tok, "work", "s", line)
	expect(t, r.status, 402, "over free after cancelling")
	// Subscribing again goes back through Checkout
	expect(t, f.do("POST", "/billing/storage", map[string]any{"gb": 1}, web).json["url"], "https://stripe.test/v1/checkout/sessions", "resubscribe")
	expect(t, f.stripe[len(f.stripe)-1].Get("customer"), "cus_1", "same Stripe customer")
	expect(t, hook(subEvent("customer.subscription.updated", "active", 5, now+30), "whsec", now).status, 200, "active again")

	// The spool cap: unsynced data beyond 10000 bytes is refused with 507
	var last resp
	for i := 0; i < 10; i++ {
		if last = f.ingest(tok, "work", "s", line); last.status != 200 {
			break
		}
	}
	expect(t, last.status, 507, "spool full")
	if !strings.Contains(last.json["error"].(string), "open Scry on your Mac to sync") {
		t.Fatalf("507 message: %s", last.json["error"])
	}
	// Syncing frees it
	dev := f.device("1", "a@x.com")
	ids := []int64{}
	for _, s := range f.do("POST", "/sync/pull", map[string]any{}, dev).json["segments"].([]any) {
		ids = append(ids, int64(s.(map[string]any)["id"].(float64)))
	}
	f.do("POST", "/sync/ack", map[string]any{"ids": ids}, dev)
	expect(t, f.ingest(tok, "work", "s", line).status, 200, "after sync")
}

func TestAdminAndPersistence(t *testing.T) {
	f := newFixture(t, nil)
	a := f.signIn("1", "a@x.com")
	admin := f.signIn("9", "admin@example.com")
	me := f.do("GET", "/me", nil, admin).json
	expect(t, me["admin"], true, "admin")
	expect(t, me["allowanceBytes"], nil, "admins are unmetered")
	expect(t, f.do("GET", "/admin/users", nil, a).status, 403, "users list for non-admin")
	expect(t, len(f.do("GET", "/admin/users", nil, admin).list), 2, "users list")
	expect(t, f.do("POST", "/admin/users/credit", map[string]any{"email": "a@x.com", "gb": 2}, a).status, 403, "credit by non-admin")
	r := f.do("POST", "/admin/users/credit", map[string]any{"email": "A@x.com", "gb": 2}, admin)
	expect(t, r.json["grantedBytes"], 2*GB, "granted")
	expect(t, r.json["allowanceBytes"], 2*GB+2000, "granted allowance")

	tok := f.newProject("1", "a@x.com", "p")
	expect(t, f.ingest(tok, "p", "s", `{"a":1}`).status, 200, "ingest")
	// Everything survives a restart: users, tokens, usage, the spool
	f.srv.Close()
	srv2, err := NewServer(f.srv.cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer srv2.Close()
	ts2 := httptest.NewServer(srv2)
	defer ts2.Close()
	f.ts.Close()
	f.ts = ts2
	me = f.do("GET", "/me", nil, a).json
	expect(t, me["usedBytes"], 8, "usage persisted")
	expect(t, me["grantedBytes"], 2*GB, "grant persisted")
	if me["pendingBytes"].(float64) <= 0 {
		t.Fatal("spool size recomputed")
	}
	expect(t, f.ingest(tok, "p", "s", `{"a":2}`).status, 200, "token persisted")
}

// Segment ids never repeat, even when the id counter was lost (a crash
// before it was saved): a reused id would be skipped by the Mac as
// already applied and deleted unread.
func TestSegmentIDsOnlyGrow(t *testing.T) {
	f := newFixture(t, nil)
	f.signIn("1", "a@x.com")
	tok := f.newProject("1", "a@x.com", "p")
	dev := f.device("1", "a@x.com")
	pull := func() []int64 {
		ids := []int64{}
		for _, s := range f.do("POST", "/sync/pull", map[string]any{}, dev).json["segments"].([]any) {
			ids = append(ids, int64(s.(map[string]any)["id"].(float64)))
		}
		return ids
	}
	f.ingest(tok, "p", "s", `{"n":1}`)
	expect(t, pull(), []int64{1}, "first segment")
	// The counter is on disk as soon as the segment exists
	var next int64
	f.srv.store.db.QueryRow(`SELECT next_segment FROM users WHERE id = 'g_1'`).Scan(&next)
	expect(t, next, 1, "saved before the rename")
	// Lose the counter; unacked segment 1 is still on disk
	f.srv.store.mu.Lock()
	f.srv.store.state.Users["g_1"].NextSegment = 0
	f.srv.store.mu.Unlock()
	f.ingest(tok, "p", "s", `{"n":2}`)
	expect(t, pull(), []int64{1, 2}, "no id reused")
	var rec spoolRecord
	json.Unmarshal(f.do("GET", "/sync/segment?id=1", nil, dev).body, &rec)
	if pt, _ := f.keys["1"].decrypt(rec.Project, rec.Session, rec.Line); pt != `{"n":1}` {
		t.Fatalf("segment 1 overwritten: %q", pt)
	}
}

// A Mac that has applied segments up to 7 (the server's counter was reset
// since) gets new lines numbered above 7, which it does not skip.
func TestSegmentIDsAboveApplied(t *testing.T) {
	f := newFixture(t, nil)
	f.signIn("1", "a@x.com")
	tok := f.newProject("1", "a@x.com", "p")
	dev := f.device("1", "a@x.com")
	f.ingest(tok, "p", "s", `{"n":1}`)
	r := f.do("POST", "/sync/pull", map[string]any{"applied": 7}, dev)
	expect(t, r.status, 200, "pull")
	segs := r.json["segments"].([]any)
	expect(t, len(segs), 1, "one segment")
	expect(t, int64(segs[0].(map[string]any)["id"].(float64)), int64(8), "above applied")
}

// Users, projects, subscriptions and sessions are rows in scry.db, written
// through on change; usage counters reach it on Flush.
func TestDatabase(t *testing.T) {
	f := newFixture(t, nil)
	web := f.signIn("1", "A@x.com")
	tok := f.newProject("1", "a@x.com", "work")
	expect(t, f.ingest(tok, "work", "s", `{"a":1}`).status, 200, "ingest")
	db := f.srv.store.db
	var email string
	var used int64
	if err := f.srv.store.Flush(); err != nil {
		t.Fatal(err)
	}
	db.QueryRow(`SELECT email, ingested_bytes FROM users WHERE id = 'g_1'`).Scan(&email, &used)
	expect(t, email, "a@x.com", "user row")
	expect(t, used, 8, "usage flushed")
	var project, hash string
	db.QueryRow(`SELECT name, token_hash FROM projects WHERE user_id = 'g_1'`).Scan(&project, &hash)
	expect(t, project, "work", "project row")
	expect(t, hash, hashToken(splitToken(tok)), "token hash")
	// Expired sessions are dropped on Flush
	f.srv.store.mu.Lock()
	for _, sess := range f.srv.store.state.Sessions {
		sess.ExpiresAt = time.Now().Add(-time.Minute)
	}
	f.srv.store.mu.Unlock()
	f.srv.store.Flush()
	var n int
	db.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&n)
	expect(t, n, 0, "expired sessions deleted")
	expect(t, f.do("GET", "/me", nil, web).status, 401, "expired session")

	// A consistent copy while the server runs, readable on its own
	copyPath := filepath.Join(t.TempDir(), "copy.db")
	if err := BackupDB(filepath.Join(f.dataDir, "scry.db"), copyPath); err != nil {
		t.Fatal(err)
	}
	cp, err := openDB(copyPath)
	if err != nil {
		t.Fatal(err)
	}
	defer cp.Close()
	cp.QueryRow(`SELECT email FROM users WHERE id = 'g_1'`).Scan(&email)
	expect(t, email, "a@x.com", "user in the copy")
	if BackupDB(filepath.Join(f.dataDir, "scry.db"), copyPath) == nil {
		t.Fatal("backup must not overwrite an existing file")
	}
}

// A state.json from before SQLite is imported once, then renamed.
func TestImportStateJSON(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	end := now.Add(24 * time.Hour)
	st := State{
		Users: map[string]*User{"g_7": {
			ID: "g_7", Email: "old@x.com", Name: "Old", CreatedAt: now, LastLoginAt: now, IngestedBytes: 1234, GrantedBytes: GB,
			StripeCustomerID: "cus_9", NextSegment: 4,
			Subscription: &Subscription{ID: "sub_9", GB: 2, Status: "active", CurrentPeriodEnd: &end, UpdatedAt: 99},
			Projects:     map[string]*Project{"work": {TokenHash: hashToken("scry_old"), CreatedAt: now, TokenCreatedAt: now}},
		}},
		Sessions: map[string]*Session{
			hashToken("live"): {UserID: "g_7", ExpiresAt: now.Add(time.Hour)},
			hashToken("dead"): {UserID: "g_7", ExpiresAt: now.Add(-time.Hour)},
		},
	}
	b, _ := json.Marshal(st)
	os.WriteFile(filepath.Join(dir, "state.json"), b, 0o600)
	f := newFixture(t, func(c *Config) { c.DataDir = dir })
	if _, err := os.Stat(filepath.Join(dir, "state.json.imported")); err != nil {
		t.Fatal("state.json not renamed after import")
	}
	me := f.do("GET", "/me", nil, map[string]string{"Cookie": sessionCookie + "=live"}).json
	expect(t, me["email"], "old@x.com", "imported user signed in")
	expect(t, me["usedBytes"], 1234, "usage")
	expect(t, me["subscribedGB"], 2, "subscription")
	expect(t, me["allowanceBytes"], 2000+GB+2*GB, "allowance")
	expect(t, f.do("GET", "/me", nil, map[string]string{"Cookie": sessionCookie + "=dead"}).status, 401, "expired session not imported")
	// The token is still known, but there is no key to encrypt to until the
	// user's Mac app sets one up (and issues a new token that carries it)
	r := f.ingest("scry_old", "work", "s", `{"a":1}`)
	expect(t, r.status, 409, "imported project token needs a key")
}

func TestCompareVersions(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want int
		ok   bool
	}{
		{"1.2.3", "1.2.3", 0, true}, {"1.2.3", "1.10.0", -1, true}, {"2.0.0", "1.99.99", 1, true},
		{"v1.2.3", "1.2.3", 0, true}, {"1.2.3-beta", "1.2.3", 0, true}, {"1.2", "1.2.0", 0, false}, {"", "1.0.0", 0, false},
	} {
		got, ok := compareVersions(c.a, c.b)
		if got != c.want || ok != c.ok {
			t.Errorf("compare(%q, %q) = %d,%v; want %d,%v", c.a, c.b, got, ok, c.want, c.ok)
		}
	}
}

// The Mac app update policy: the minimum from LaunchDarkly, the latest from
// the release's latest.json; app calls below the minimum are refused.
func TestMacVersionPolicy(t *testing.T) {
	// latest.json as the build workflow publishes it
	var latestMu sync.Mutex
	latestJSON := `{"version":"1.3.0","notes":"Faster search","build":"57","builtAt":"2026-12-01T10:00:00Z"}`
	release := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		latestMu.Lock()
		defer latestMu.Unlock()
		io.WriteString(w, latestJSON)
	}))
	defer release.Close()
	// LaunchDarkly, with the SDK's test data source instead of the network
	td := ldtestdata.DataSource()
	ldMin, err := newLDMinVersion("sdk-test", ld.Config{DataSource: td, Events: ldcomponents.NoEvents(), Offline: false}, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer ldMin.Close()
	latest := &LatestSource{URL: release.URL, Client: http.DefaultClient}
	f := newFixture(t, func(c *Config) {
		c.MinVersion = ldMin
		c.Latest = latest
		c.MacDownloadArm64 = "https://dl/arm64.dmg"
	})
	if err := latest.Refresh(); err != nil {
		t.Fatal(err)
	}

	// No flag yet: the minimum is the first app with end-to-end encryption;
	// 1.1.0 is offered 1.3.0, and apps from before encryption must update
	r := f.do("GET", "/mac/version?version=1.1.0", nil, nil)
	expect(t, r.status, 200, "public")
	expect(t, [3]any{r.json["minimum"], r.json["required"], r.json["available"]}, [3]any{e2eMinAppVersion, false, true}, "encryption floor")
	expect(t, f.do("GET", "/mac/version?version=1.0.9", nil, nil).json["required"], true, "an app without encryption must update")
	expect(t, r.json["notes"], "Faster search", "notes from latest.json")
	expect(t, r.json["download"].(map[string]any)["arm64"], "https://dl/arm64.dmg", "download link")
	expect(t, r.json["sources"].(map[string]any)["minimum"], "at least 1.1.0 for end-to-end encryption (LaunchDarkly flag scry-mac-min-version)", "minimum source")
	expect(t, f.do("GET", "/mac/version?version=1.3.0", nil, nil).json["available"], false, "on latest")

	// Setting the flag applies at once, with no restart
	td.Update(td.Flag(minVersionFlag).ValueForAll(ldvalue.String("1.1.5")))
	r = f.do("GET", "/mac/version?version=1.1.0", nil, nil)
	expect(t, [2]any{r.json["minimum"], r.json["required"]}, [2]any{"1.1.5", true}, "below the LaunchDarkly minimum")
	r = f.do("GET", "/mac/version?version=1.1.7", nil, nil)
	expect(t, [2]any{r.json["required"], r.json["available"]}, [2]any{false, true}, "between minimum and latest")

	// The app's API calls below the minimum are refused; others are not
	dev := f.device("1", "a@x.com")
	user := f.signIn("1", "a@x.com")
	old := map[string]string{"Authorization": dev["Authorization"], appVersionHeader: "1.1.0"}
	r = f.do("POST", "/sync/pull", map[string]any{}, old)
	expect(t, r.status, 426, "old app refused")
	if !strings.Contains(r.json["error"].(string), "update to 1.1.5 or later") {
		t.Fatalf("426 message: %s", r.json["error"])
	}
	ok := map[string]string{"Authorization": dev["Authorization"], appVersionHeader: "1.1.5"}
	expect(t, f.do("POST", "/sync/pull", map[string]any{}, ok).status, 200, "minimum is fine")
	expect(t, f.do("GET", "/me", nil, user).status, 200, "browsers send no version")
	expect(t, f.do("GET", "/mac/version?version=1.0.0", nil, map[string]string{appVersionHeader: "1.0.0"}).status, 200, "the check itself is never refused")

	// A flag value that is not a version, or a removed flag: fail open (to
	// the encryption floor)
	td.Update(td.Flag(minVersionFlag).ValueForAll(ldvalue.String("soon")))
	expect(t, f.do("POST", "/sync/pull", map[string]any{}, old).status, 200, "bad flag value ignored")
	pre := map[string]string{"Authorization": dev["Authorization"], appVersionHeader: "1.0.40"}
	expect(t, f.do("POST", "/sync/pull", map[string]any{}, pre).status, 426, "an app without encryption is still refused")

	// A new build: the latest follows latest.json; a broken one keeps the last good
	latestMu.Lock()
	latestJSON = `{"version":"1.2.0"}`
	latestMu.Unlock()
	latest.Refresh()
	expect(t, f.do("GET", "/mac/version", nil, nil).json["latest"], "1.2.0", "new latest")
	expect(t, f.do("GET", "/mac/version", nil, nil).json["bundle"], nil, "no bundle published")

	// A build with a code bundle: its manifest is passed on as is, also in 426s
	latestMu.Lock()
	latestJSON = `{"version":"1.3.0","bundle":{"format":1,"version":"1.3.0","sha256":"ab","signature":"sig"}}`
	latestMu.Unlock()
	latest.Refresh()
	b, _ := f.do("GET", "/mac/version", nil, nil).json["bundle"].(map[string]any)
	expect(t, [2]any{b["version"], b["signature"]}, [2]any{"1.3.0", "sig"}, "bundle passed on")
	r426 := f.do("POST", "/sync/pull", map[string]any{}, pre)
	b426, _ := r426.json["bundle"].(map[string]any)
	expect(t, [2]any{r426.status, b426["version"]}, [2]any{426, "1.3.0"}, "bundle in a 426")
	latestMu.Lock()
	latestJSON = `{"version":"1.3.0","bundle":"nope"}`
	latestMu.Unlock()
	latest.Refresh()
	expect(t, f.do("GET", "/mac/version", nil, nil).json["bundle"], nil, "a malformed bundle is dropped")

	latestMu.Lock()
	latestJSON = `{"version":"banana"}`
	latestMu.Unlock()
	if latest.Refresh() == nil {
		t.Fatal("a bad latest.json should be an error")
	}
	expect(t, f.do("GET", "/mac/version", nil, nil).json["latest"], "1.3.0", "last good kept")
}

// Without LaunchDarkly or a release, the env values apply (local development).
func TestMacVersionFromEnv(t *testing.T) {
	f := newFixture(t, func(c *Config) {
		c.MinVersion = staticMin("2.0.0")
		c.Latest = &LatestSource{Override: "2.1.0"}
	})
	r := f.do("GET", "/mac/version?version=2.0.0", nil, nil)
	expect(t, [4]any{r.json["minimum"], r.json["latest"], r.json["required"], r.json["available"]}, [4]any{"2.0.0", "2.1.0", false, true}, "env policy")
	expect(t, r.json["sources"].(map[string]any)["latest"], "SCRY_MAC_LATEST_VERSION", "latest source")
}

// Per-project analytics: sessions, lines, bytes, activity and daily volume.
func TestAnalytics(t *testing.T) {
	f := newFixture(t, nil)
	web := f.signIn("1", "a@x.com")
	work := f.newProject("1", "a@x.com", "work")
	f.newProject("1", "a@x.com", "idle")
	expect(t, f.ingest(work, "work", "s1", `{"a":1}`, `{"b":2}`).status, 200, "s1")
	expect(t, f.ingest(work, "work", "s2", `{"c":3}`).status, 200, "s2")
	expect(t, f.ingest(work, "work", "s1", `{"d":4}`).status, 200, "s1 again")
	r := f.do("GET", "/analytics", nil, web)
	expect(t, r.status, 200, "analytics from the web")
	projects := r.json["projects"].([]any)
	expect(t, len(projects), 2, "both projects")
	idle, w := projects[0].(map[string]any), projects[1].(map[string]any)
	expect(t, [3]any{idle["name"], idle["sessions"], idle["lastActivityAt"]}, [3]any{"idle", 0, nil}, "idle project")
	expect(t, [4]any{w["name"], w["sessions"], w["activeSessions7d"], w["lines"]}, [4]any{"work", 2, 2, 4}, "work totals")
	expect(t, w["bytes"], 32, "bytes")
	daily := r.json["daily"].([]any)
	expect(t, len(daily), 1, "one day")
	d := daily[0].(map[string]any)
	expect(t, [4]any{d["day"], d["project"], d["lines"], d["bytes"]}, [4]any{r.json["today"], "work", 4, 32}, "today")
	// Totals keep adding up across flushes, and other users see nothing of it
	expect(t, f.ingest(work, "work", "s3", `{"e":5}`).status, 200, "s3")
	r = f.do("GET", "/analytics", nil, web)
	w = r.json["projects"].([]any)[1].(map[string]any)
	expect(t, [2]any{w["sessions"], w["lines"]}, [2]any{3, 5}, "after more ingest")
	other := f.do("GET", "/analytics", nil, f.signIn("2", "b@x.com"))
	expect(t, len(other.json["projects"].([]any)), 0, "other user")
	expect(t, f.do("GET", "/analytics", nil, nil).status, 401, "signed out")
}

func TestDeleteProject(t *testing.T) {
	f := newFixture(t, nil)
	web := f.signIn("1", "a@x.com")
	dev := f.device("1", "a@x.com")
	work := f.newProject("1", "a@x.com", "work")
	keep := f.newProject("1", "a@x.com", "keep")
	// One sealed segment and the active file, each with lines of both projects
	expect(t, f.ingest(work, "work", "s1", `{"gone":1}`).status, 200, "work 1")
	expect(t, f.ingest(keep, "keep", "s1", `{"kept":1}`).status, 200, "keep 1")
	r := f.do("POST", "/sync/pull", map[string]any{}, dev)
	expect(t, len(r.json["segments"].([]any)), 1, "sealed")
	expect(t, f.ingest(work, "work", "s2", `{"gone":2}`).status, 200, "work 2")
	expect(t, f.ingest(keep, "keep", "s2", `{"kept":2}`).status, 200, "keep 2")

	// Only the app deletes, and only its own projects
	expect(t, f.do("POST", "/projects/delete", map[string]string{"name": "work"}, web).status, 403, "web cannot delete")
	expect(t, f.do("POST", "/projects/delete", map[string]string{"name": "work"}, f.device("2", "b@x.com")).status, 404, "other user")
	r = f.do("POST", "/projects/delete", map[string]string{"name": "work"}, dev)
	expect(t, r.status, 200, "delete "+string(r.body))
	expect(t, r.json["droppedLines"], 2, "dropped from the spool")
	expect(t, f.do("POST", "/projects/delete", map[string]string{"name": "work"}, dev).status, 404, "already gone")

	// The token no longer works; the other project's does
	expect(t, f.ingest(work, "work", "s3", `{"x":1}`).status, 401, "deleted token")
	expect(t, f.ingest(keep, "keep", "s3", `{"kept":3}`).status, 200, "other token")
	projects := f.do("GET", "/projects", nil, web).list
	expect(t, len(projects), 1, "listed")

	// What reaches the Mac has none of the deleted project
	r = f.do("POST", "/sync/pull", map[string]any{}, dev)
	var all string
	for _, sg := range r.json["segments"].([]any) {
		all += string(f.do("GET", fmt.Sprintf("/sync/segment?id=%d", int64(sg.(map[string]any)["id"].(float64))), nil, dev).body)
	}
	if strings.Contains(all, `"project":"work"`) || strings.Count(all, `"project":"keep"`) != 3 {
		t.Fatalf("segments after delete: %s", all)
	}
	// Analytics forget it too
	a := f.do("GET", "/analytics", nil, web).json
	expect(t, len(a["projects"].([]any)), 1, "analytics projects")
	for _, d := range a["daily"].([]any) {
		if d.(map[string]any)["project"] == "work" {
			t.Fatal("daily analytics of the deleted project")
		}
	}

	// It survives a restart, and the name can be used again
	f.srv.Close()
	srv2, err := NewServer(f.srv.cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer srv2.Close()
	ts2 := httptest.NewServer(srv2)
	defer ts2.Close()
	f.ts.Close()
	f.ts = ts2
	expect(t, f.ingest(work, "work", "s4", `{"x":1}`).status, 401, "deleted token after restart")
	dev = f.device("1", "a@x.com")
	expect(t, f.do("POST", "/projects", map[string]string{"name": "work"}, dev).status, 201, "recreate")
}
