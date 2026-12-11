package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	MB              = int64(1024 * 1024)
	GB              = 1024 * MB
	maxIngestBytes  = 50 * MB
	sessionCookie   = "scry_session"
	webSessionTTL   = 30 * 24 * time.Hour
	deviceTokenTTL  = 365 * 24 * time.Hour
	deviceTokenPfx  = "scryd_"
	projectTokenPfx = "scry_"
)

type Config struct {
	DataDir       string
	PublicDir     string // landing page, account page, favicons
	PluginDir     string // claude-chat-logger/, served as a tar.gz at /plugin
	WebClientID   string // Google OAuth client of the /app page
	ClientIDs     []string
	AdminEmails   map[string]bool
	PublicURL     string
	FreeBytes     int64 // free allowance (20 MB)
	SpoolBytes    int64 // maximum unsynced data for each user (50 MB)
	PricePerGBUSD int
	LongPoll      time.Duration
	Build         map[string]any
	Stripe        *Stripe
	Google        *GoogleVerifier
	// Mac app update policy (appversion.go).
	MinVersion       MinVersionSource // LaunchDarkly, or SCRY_MAC_MIN_VERSION
	Latest           *LatestSource    // the mac-latest release's latest.json
	MacDownloadArm64 string
	MacDownloadX64   string
}

type Server struct {
	cfg        Config
	store      *Store
	mux        *http.ServeMux
	handler    http.Handler
	spoolBytes map[string]int64
	waiters    map[string]chan struct{}
	pluginOnce sync.Once
	pluginTgz  []byte
	pluginErr  error
	stop       chan struct{}
	stopOnce   sync.Once
}

func NewServer(cfg Config) (*Server, error) {
	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		return nil, err
	}
	st, err := LoadStore(cfg.DataDir)
	if err != nil {
		return nil, fmt.Errorf("loading state: %w", err)
	}
	s := &Server{cfg: cfg, store: st, spoolBytes: map[string]int64{}, waiters: map[string]chan struct{}{}, stop: make(chan struct{})}
	for uid := range st.state.Users {
		s.spoolBytes[uid] = s.spoolBytesFromDisk(uid)
	}
	s.routes()
	go cfg.Latest.Run(30*time.Second, s.stop)
	go func() {
		t := time.NewTicker(2 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-t.C:
				if err := s.store.Flush(); err != nil {
					log.Printf("scry: saving state: %v", err)
				}
			case <-s.stop:
				return
			}
		}
	}()
	return s, nil
}

// Close stops the background saver and saves pending changes.
func (s *Server) Close() error {
	var err error
	s.stopOnce.Do(func() {
		close(s.stop)
		err = s.store.Close()
	})
	return err
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) { s.handler.ServeHTTP(w, r) }

func (s *Server) routes() {
	m := http.NewServeMux()
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok\n") })
	m.HandleFunc("GET /version", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, s.cfg.Build) })
	for _, f := range []string{"favicon.svg", "favicon.ico", "apple-touch-icon.png"} {
		f := f
		m.HandleFunc("GET /"+f, func(w http.ResponseWriter, r *http.Request) {
			s.sendFile(w, f, "public, max-age=86400")
		})
	}
	m.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) { s.sendFile(w, "index.html", "no-cache") })
	m.HandleFunc("GET /terms", func(w http.ResponseWriter, r *http.Request) { s.sendFile(w, "terms.html", "no-cache") })
	m.HandleFunc("GET /privacy", func(w http.ResponseWriter, r *http.Request) { s.sendFile(w, "privacy.html", "no-cache") })
	m.HandleFunc("GET /blog", s.handleBlogIndex)
	m.HandleFunc("GET /blog/{$}", s.handleBlogIndex)
	m.HandleFunc("GET /blog/{slug}", s.handleBlogPost)
	m.HandleFunc("GET /blog/img/{name}", s.handleBlogImage)
	m.HandleFunc("GET /app", func(w http.ResponseWriter, r *http.Request) { s.sendFile(w, "account.html", "no-store") })
	m.HandleFunc("GET /app/", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/app", http.StatusMovedPermanently)
	})
	m.HandleFunc("GET /plugin", s.handlePlugin)

	m.HandleFunc("GET /auth/config", s.handleAuthConfig)
	m.HandleFunc("POST /auth/google", s.handleGoogle)
	m.HandleFunc("POST /auth/logout", s.handleLogout)
	m.HandleFunc("GET /me", s.withUser(s.handleMe))
	m.HandleFunc("GET /projects", s.withUser(s.handleProjects))
	m.HandleFunc("POST /projects", s.withUser(s.handleCreateProject))
	m.HandleFunc("POST /projects/token", s.withUser(s.handleRotateToken))
	m.HandleFunc("POST /projects/delete", s.withUser(s.handleDeleteProject))
	m.HandleFunc("GET /keys", s.withUser(s.handleGetKey))
	m.HandleFunc("PUT /keys", s.withUser(s.handlePutKey))

	m.HandleFunc("POST /sync/pull", s.withUser(s.handlePull))
	m.HandleFunc("GET /sync/segment", s.withUser(s.handleSegment))
	m.HandleFunc("POST /sync/ack", s.withUser(s.handleAck))

	m.HandleFunc("POST /billing/storage", s.withUser(s.handleStorage))
	m.HandleFunc("POST /billing/portal", s.withUser(s.handlePortal))
	m.HandleFunc("POST /billing/webhook", s.handleWebhook)

	m.HandleFunc("GET /mac/version", s.handleMacVersion)
	m.HandleFunc("GET /analytics", s.withUser(s.handleAnalytics))
	m.HandleFunc("GET /admin/users", s.withUser(s.handleAdminUsers))
	m.HandleFunc("POST /admin/users/credit", s.withUser(s.handleAdminCredit))

	m.HandleFunc("POST /ingest", s.handleIngest)
	m.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "not found", http.StatusNotFound)
	})
	s.mux = m
	s.handler = s.requireAppVersion(m)
}

// ---------- helpers ----------

type httpError struct {
	status int
	msg    string
}

func (e httpError) Error() string { return e.msg }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

// readJSON decodes a JSON body of 64 KB or less. It accepts only
// application/json, so an HTML form on a different site cannot send a
// request to routes that use the cookie.
func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if mt != "application/json" {
		writeErr(w, http.StatusUnsupportedMediaType, "send application/json")
		return false
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 64*1024+1))
	if err != nil || len(body) > 64*1024 {
		writeErr(w, http.StatusBadRequest, "body too large")
		return false
	}
	if len(bytes.TrimSpace(body)) == 0 {
		body = []byte("{}")
	}
	if err := json.Unmarshal(body, v); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON")
		return false
	}
	return true
}

func (s *Server) sendFile(w http.ResponseWriter, name, cache string) {
	b, err := os.ReadFile(filepath.Join(s.cfg.PublicDir, name))
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	ct := mime.TypeByExtension(filepath.Ext(name))
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", cache)
	w.Write(b)
}

func (s *Server) isSecure(r *http.Request) bool {
	return strings.HasPrefix(s.cfg.PublicURL, "https:") || r.Header.Get("X-Forwarded-Proto") == "https" || r.TLS != nil
}

func (s *Server) baseURL(r *http.Request) string {
	if s.cfg.PublicURL != "" {
		return strings.TrimRight(s.cfg.PublicURL, "/")
	}
	scheme := "http"
	if s.isSecure(r) {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

func (s *Server) isAdmin(u *User) bool { return u != nil && s.cfg.AdminEmails[u.Email] }

// allowance is the total data that a user can sync: the free bytes, admin
// grants, and the GB of an active subscription.
func (s *Server) allowance(u *User) int64 {
	return s.cfg.FreeBytes + u.GrantedBytes + u.Subscription.ActiveGB()*GB
}

// viewer finds the signed-in user from the session cookie (browser) or a
// device token (Authorization: Bearer scryd_..., the Mac app). Hold the
// store lock when you call it.
func (s *Server) viewerLocked(r *http.Request) *User {
	token := ""
	if a := r.Header.Get("Authorization"); strings.HasPrefix(a, "Bearer "+deviceTokenPfx) {
		token = strings.TrimPrefix(a, "Bearer ")
	} else if c, err := r.Cookie(sessionCookie); err == nil {
		token = c.Value
	}
	if token == "" {
		return nil
	}
	sess := s.store.state.Sessions[hashToken(token)]
	if sess == nil || sess.ExpiresAt.Before(time.Now()) {
		return nil
	}
	return s.store.state.Users[sess.UserID]
}

type userHandler func(w http.ResponseWriter, r *http.Request, u *User)

// withUser sends 401 when no user is signed in. Handlers get the user
// without the store lock, and they lock the store when necessary.
func (s *Server) withUser(h userHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.store.mu.Lock()
		u := s.viewerLocked(r)
		s.store.mu.Unlock()
		if u == nil {
			writeErr(w, http.StatusUnauthorized, "sign in to scry")
			return
		}
		h(w, r, u)
	}
}

func fmtBytes(n int64) string {
	trim := func(f float64, unit string) string {
		s := strconv.FormatFloat(f, 'f', 1, 64)
		if f >= 10 {
			s = strconv.FormatFloat(f, 'f', 0, 64)
		}
		return strings.TrimSuffix(s, ".0") + " " + unit
	}
	switch {
	case n >= GB:
		return trim(float64(n)/float64(GB), "GB")
	case n >= MB:
		return trim(float64(n)/float64(MB), "MB")
	default:
		return strconv.FormatInt((n+1023)/1024, 10) + " KB"
	}
}

// ---------- auth ----------

func (s *Server) handleAuthConfig(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"google":  s.cfg.WebClientID,
		"billing": s.cfg.Stripe.Enabled(),
		"pricing": s.pricing(),
	})
}

func (s *Server) pricing() map[string]any {
	return map[string]any{
		"freeBytes":          s.cfg.FreeBytes,
		"packBytes":          GB,
		"pricePerGbMonthUsd": s.cfg.PricePerGBUSD,
		"spoolBytes":         s.cfg.SpoolBytes,
	}
}

// POST /auth/google {credential, device?}: a browser gets a cookie. With
// `device` (the name of the Mac), the response has a device token for
// Authorization: Bearer, and no cookie.
func (s *Server) handleGoogle(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Credential string `json:"credential"`
		Device     string `json:"device"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	c, err := s.cfg.Google.Verify(body.Credential)
	if err != nil {
		var ae authError
		if errors.As(err, &ae) {
			writeErr(w, http.StatusUnauthorized, ae.msg)
		} else {
			writeErr(w, http.StatusBadGateway, err.Error())
		}
		return
	}
	now := time.Now().UTC()
	uid := "g_" + c.Sub
	s.store.mu.Lock()
	u := s.store.state.Users[uid]
	if u == nil {
		u = &User{ID: uid, CreatedAt: now, Projects: map[string]*Project{}}
		s.store.state.Users[uid] = u
	}
	u.Email = strings.ToLower(c.Email)
	u.Name = c.Name
	if len(u.Name) > 200 {
		u.Name = u.Name[:200]
	}
	if strings.HasPrefix(c.Picture, "https://") {
		u.Picture = c.Picture
	}
	u.LastLoginAt = now
	device := strings.TrimSpace(body.Device)
	var token string
	if device != "" {
		if len(device) > 100 {
			device = device[:100]
		}
		token = newToken(deviceTokenPfx)
	} else {
		token = newToken("")
	}
	sess := &Session{UserID: uid, ExpiresAt: now.Add(webSessionTTL), Device: device}
	if device != "" {
		sess.ExpiresAt = now.Add(deviceTokenTTL)
	}
	// Save the user row first, because the session refers to it.
	err = s.store.saveUserLocked(u)
	if err == nil {
		err = s.store.addSessionLocked(hashToken(token), sess)
	}
	me := s.describeLocked(u)
	s.store.mu.Unlock()
	if err != nil {
		writeErr(w, 500, "could not save the account")
		return
	}
	if device != "" {
		me["deviceToken"] = token
	} else {
		http.SetCookie(w, &http.Cookie{
			Name: sessionCookie, Value: token, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode,
			MaxAge: int(webSessionTTL.Seconds()), Secure: s.isSecure(r),
		})
	}
	writeJSON(w, 200, me)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	token := ""
	if a := r.Header.Get("Authorization"); strings.HasPrefix(a, "Bearer "+deviceTokenPfx) {
		token = strings.TrimPrefix(a, "Bearer ")
	} else if c, err := r.Cookie(sessionCookie); err == nil {
		token = c.Value
	}
	if token != "" {
		s.store.mu.Lock()
		if _, ok := s.store.state.Sessions[hashToken(token)]; ok {
			if err := s.store.deleteSessionLocked(hashToken(token)); err != nil {
				log.Printf("scry: signing out: %v", err)
			}
		}
		s.store.mu.Unlock()
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1, Secure: s.isSecure(r)})
	w.WriteHeader(http.StatusNoContent)
}

// describeLocked is the response of /me. Hold the store lock when you call it.
func (s *Server) describeLocked(u *User) map[string]any {
	admin := s.isAdmin(u)
	var allowance any = s.allowance(u)
	if admin {
		allowance = nil
	}
	devices := 0
	for _, sess := range s.store.state.Sessions {
		if sess.UserID == u.ID && sess.Device != "" && sess.ExpiresAt.After(time.Now()) {
			devices++
		}
	}
	return map[string]any{
		"id":                u.ID,
		"email":             u.Email,
		"name":              u.Name,
		"picture":           u.Picture,
		"admin":             admin,
		"usedBytes":         u.IngestedBytes,
		"allowanceBytes":    allowance,
		"freeBytes":         s.cfg.FreeBytes,
		"grantedBytes":      u.GrantedBytes,
		"subscribedGB":      u.Subscription.ActiveGB(),
		"subscription":      u.Subscription,
		"pendingBytes":      s.spoolBytes[u.ID],
		"pendingLimitBytes": s.cfg.SpoolBytes,
		"lastSyncAt":        u.LastSyncAt,
		"devices":           devices,
		"createdAt":         u.CreatedAt,
		"lastLoginAt":       u.LastLoginAt,
		"billing":           s.cfg.Stripe.Enabled(),
		"pricing":           s.pricing(),
		"macVersion":        s.appPolicy(),
		"encryption":        keyPublicLocked(u),
	}
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request, u *User) {
	s.store.mu.Lock()
	me := s.describeLocked(u)
	s.store.mu.Unlock()
	writeJSON(w, 200, me)
}

// ---------- projects ----------

type projectInfo struct {
	Name           string    `json:"name"`
	HasToken       bool      `json:"hasToken"`
	CreatedAt      time.Time `json:"createdAt"`
	TokenCreatedAt time.Time `json:"tokenCreatedAt"`
}

func (s *Server) handleProjects(w http.ResponseWriter, r *http.Request, u *User) {
	s.store.mu.Lock()
	out := []projectInfo{}
	for name, p := range u.Projects {
		out = append(out, projectInfo{name, p.TokenHash != "", p.CreatedAt, p.TokenCreatedAt})
	}
	s.store.mu.Unlock()
	sortProjects(out)
	writeJSON(w, 200, out)
}

func sortProjects(p []projectInfo) {
	for i := 1; i < len(p); i++ {
		for j := i; j > 0 && p[j].Name < p[j-1].Name; j-- {
			p[j], p[j-1] = p[j-1], p[j]
		}
	}
}

func validProjectName(name string) (string, error) {
	clean := sanitizeName(name)
	if clean == "" || clean != strings.TrimSpace(name) {
		return "", httpError{400, `project names use only letters, digits, ".", "_" and "-", and cannot start with "."`}
	}
	return clean, nil
}

// fromApp returns true if the request is from the Mac app (device token).
// Only the app can create projects and tokens. The web page only lists them.
func fromApp(r *http.Request) bool {
	return strings.HasPrefix(r.Header.Get("Authorization"), "Bearer "+deviceTokenPfx)
}

const appOnlyProjects = "create projects and ingest tokens in the Scry Mac app"

// A token contains the public key of the account. Thus the server cannot
// make a token until the Mac app sets up the key.
const noKeyYet = "set up end-to-end encryption first: update Scry for Mac and sign in"

// Project names are for each user: two users can each have "work".
func (s *Server) handleCreateProject(w http.ResponseWriter, r *http.Request, u *User) {
	if !fromApp(r) {
		writeErr(w, 403, appOnlyProjects)
		return
	}
	var body struct{ Name string }
	if !readJSON(w, r, &body) {
		return
	}
	name, err := validProjectName(body.Name)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	if u.Key == nil {
		writeErr(w, 409, noKeyYet)
		return
	}
	if u.Projects[name] != nil {
		writeErr(w, 409, fmt.Sprintf("project %q already exists", name))
		return
	}
	if len(u.Projects) >= 100 {
		writeErr(w, 400, "at most 100 projects")
		return
	}
	secret := newToken(projectTokenPfx)
	now := time.Now().UTC()
	u.Projects[name] = &Project{TokenHash: hashToken(secret), CreatedAt: now, TokenCreatedAt: now}
	s.store.tokens[hashToken(secret)] = projectRef{u.ID, name}
	if err := s.store.saveUserLocked(u); err != nil {
		delete(u.Projects, name)
		delete(s.store.tokens, hashToken(secret))
		log.Printf("scry: saving a project: %v", err)
		writeErr(w, 500, "could not save the project")
		return
	}
	writeJSON(w, 201, map[string]any{"name": name, "token": secret + "." + u.Key.PublicKey, "createdAt": now})
}

func (s *Server) handleRotateToken(w http.ResponseWriter, r *http.Request, u *User) {
	if !fromApp(r) {
		writeErr(w, 403, appOnlyProjects)
		return
	}
	var body struct{ Name string }
	if !readJSON(w, r, &body) {
		return
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	p := u.Projects[body.Name]
	if p == nil {
		writeErr(w, 404, fmt.Sprintf("no project %q", body.Name))
		return
	}
	if u.Key == nil {
		writeErr(w, 409, noKeyYet)
		return
	}
	delete(s.store.tokens, p.TokenHash)
	token := newToken(projectTokenPfx)
	p.TokenHash = hashToken(token)
	p.TokenCreatedAt = time.Now().UTC()
	s.store.tokens[p.TokenHash] = projectRef{u.ID, body.Name}
	if err := s.store.saveUserLocked(u); err != nil {
		log.Printf("scry: saving a token: %v", err)
		writeErr(w, 500, "could not save the token")
		return
	}
	writeJSON(w, 200, map[string]any{"name": body.Name, "token": token + "." + u.Key.PublicKey, "createdAt": p.CreatedAt})
}

// POST /projects/delete {name}: deletes a project. Its token stops working
// immediately. Its lines in the spool (not yet synced to the Mac) and its
// analytics are deleted. The Mac app deletes its local copy. Only the app
// can delete a project, because the app has the sessions. Usage does not
// go down: it counts all data that the server accepted.
func (s *Server) handleDeleteProject(w http.ResponseWriter, r *http.Request, u *User) {
	if !fromApp(r) {
		writeErr(w, 403, "delete projects in the Scry Mac app")
		return
	}
	var body struct{ Name string }
	if !readJSON(w, r, &body) {
		return
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	p := u.Projects[body.Name]
	if p == nil {
		writeErr(w, 404, fmt.Sprintf("no project %q", body.Name))
		return
	}
	delete(u.Projects, body.Name)
	if err := s.store.saveUserLocked(u); err != nil {
		u.Projects[body.Name] = p
		log.Printf("scry: deleting a project: %v", err)
		writeErr(w, 500, "could not delete the project")
		return
	}
	delete(s.store.tokens, p.TokenHash)
	dropped, err := s.spoolDropProject(u.ID, body.Name)
	if err != nil {
		log.Printf("scry: dropping project %q from %s's spool: %v", body.Name, u.ID, err)
	}
	if err := s.store.deleteProjectAnalyticsLocked(u.ID, body.Name); err != nil {
		log.Printf("scry: deleting analytics of project %q of %s: %v", body.Name, u.ID, err)
	}
	writeJSON(w, 200, map[string]any{"name": body.Name, "deleted": true, "droppedLines": dropped})
}

// ---------- ingest ----------

type spoolRecord struct {
	Project string `json:"project"`
	Session string `json:"session"`
	Line    string `json:"line"`
}

// POST /ingest: JSONL lines with Authorization: Bearer <project token>.
// Each line must be an end-to-end encrypted envelope for the current key of
// the account (crypto.go). The server refuses plain text (400) and lines for
// a replaced key (409).
// The project comes from the X-Project header, or else from the `project`
// field of the line. It must be the project of the token (400 when there is
// no project, 403 when it is a different project). The session comes from
// the X-Session-Id header, or else from the `sessionId` field, or else it is
// "default". If one line is bad, the server writes no lines.
// Usage (and analytics) counts the plain-text size in each envelope, so
// encryption does not cost the user more.
// 402: the user used all of the allowance (free 20 MB, admin grants and the
// subscription).
// 507: the server already has 50 MB that the Mac of the user did not sync.
func (s *Server) handleIngest(w http.ResponseWriter, r *http.Request) {
	bearer := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	s.store.mu.Lock()
	ref, ok := s.store.tokens[hashToken(splitToken(bearer))]
	kid := ""
	if ok {
		if owner := s.store.state.Users[ref.userID]; owner != nil && owner.Key != nil {
			kid = owner.Key.KeyID
		}
	}
	s.store.mu.Unlock()
	if bearer == "" || !ok {
		writeErr(w, 401, "missing or invalid bearer token: create a project in scry to get one")
		return
	}
	if kid == "" {
		writeErr(w, 409, noKeyYet)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxIngestBytes+1))
	if err != nil {
		writeErr(w, 400, "could not read the body")
		return
	}
	if int64(len(body)) > maxIngestBytes {
		w.Header().Set("Connection", "close")
		writeErr(w, 413, "body too large")
		return
	}
	headerProject := sanitizeName(r.Header.Get("X-Project"))
	headerSession := r.Header.Get("X-Session-Id")
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	var raw int64
	lines := 0
	perSession := map[string]*dayDelta{}
	for i, rawLine := range strings.Split(string(body), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		var fields struct {
			Project   any `json:"project"`
			SessionID any `json:"sessionId"`
		}
		_ = json.Unmarshal([]byte(line), &fields)
		project := headerProject
		if project == "" {
			if p, ok := fields.Project.(string); ok {
				project = sanitizeName(p)
			}
		}
		if project == "" {
			writeErr(w, 400, fmt.Sprintf(`line %d has no project: send an X-Project header or a "project" field in each line`, i+1))
			return
		}
		if project != ref.project {
			writeErr(w, 403, fmt.Sprintf("line %d is for project %q, but the token is for %q", i+1, project, ref.project))
			return
		}
		session := headerSession
		if session == "" {
			if sid, ok := fields.SessionID.(string); ok {
				session = sid
			}
		}
		session = sanitizeName(session)
		if session == "" {
			session = "default"
		}
		size, why := envelopeSize(line, kid)
		switch why {
		case "plaintext":
			writeErr(w, 400, fmt.Sprintf("line %d is not encrypted: scry only stores end-to-end encrypted lines; update the chat-logger plugin (re-run its setup script) and use a token from Scry for Mac", i+1))
			return
		case "kid":
			writeErr(w, 409, fmt.Sprintf("line %d is encrypted for a key this account no longer uses: generate a new token in Scry for Mac", i+1))
			return
		case "malformed":
			writeErr(w, 400, fmt.Sprintf("line %d is not a valid encrypted line", i+1))
			return
		}
		_ = enc.Encode(spoolRecord{project, session, line})
		raw += size + 1
		if perSession[session] == nil {
			perSession[session] = &dayDelta{}
		}
		perSession[session].lines++
		perSession[session].bytes += size + 1
		lines++
	}
	if lines == 0 {
		writeJSON(w, 200, map[string]int{"appended": 0})
		return
	}

	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	u := s.store.state.Users[ref.userID]
	if u == nil {
		writeErr(w, 401, "the project's owner no longer exists")
		return
	}
	if allowance := s.allowance(u); !s.isAdmin(u) && u.IngestedBytes+raw > allowance {
		writeJSON(w, http.StatusPaymentRequired, map[string]any{
			"error": fmt.Sprintf("storage limit reached: %s of %s used; add storage ($%d per GB per month) at %s/app#billing",
				fmtBytes(u.IngestedBytes), fmtBytes(allowance), s.cfg.PricePerGBUSD, s.baseURL(r)),
			"usedBytes":      u.IngestedBytes,
			"allowanceBytes": allowance,
		})
		return
	}
	if s.spoolBytes[u.ID]+int64(buf.Len()) > s.cfg.SpoolBytes {
		writeJSON(w, http.StatusInsufficientStorage, map[string]any{
			"error": fmt.Sprintf("the server already holds %s for you that has not synced to the Scry Mac app (limit %s): open Scry on your Mac to sync",
				fmtBytes(s.spoolBytes[u.ID]), fmtBytes(s.cfg.SpoolBytes)),
			"pendingBytes":      s.spoolBytes[u.ID],
			"pendingLimitBytes": s.cfg.SpoolBytes,
		})
		return
	}
	if err := s.spoolAppend(u.ID, buf.Bytes()); err != nil {
		writeErr(w, 500, "write failed")
		return
	}
	s.spoolBytes[u.ID] += int64(buf.Len())
	u.IngestedBytes += raw
	s.store.touchLocked(u)
	s.store.recordIngestLocked(u.ID, ref.project, perSession, time.Now())
	s.notify(u.ID)
	writeJSON(w, 200, map[string]int{"appended": lines})
}

// ---------- sync (the Mac app) ----------

// POST /sync/pull[?wait=<seconds>]: seals the lines that arrived and lists
// the segments for this user. With wait, the server keeps the request open
// (long poll) until lines arrive or the time ends. Thus the app syncs almost
// immediately.
//
// Body {applied}: the highest segment id that this Mac applied. The Mac
// skips any id at or below it (and acks it, which deletes it). Thus the next
// segment gets a higher id, also when the counter of the server is lower
// (the database was reset or restored from a backup). If not, the server
// would delete new sessions before they get to the Mac.
func (s *Server) handlePull(w http.ResponseWriter, r *http.Request, u *User) {
	var body struct {
		Applied int64 `json:"applied"`
	}
	if r.ContentLength != 0 && !readJSON(w, r, &body) {
		return
	}
	wait, _ := strconv.Atoi(r.URL.Query().Get("wait"))
	maxWait := s.cfg.LongPoll
	if d := time.Duration(wait) * time.Second; d < maxWait {
		maxWait = d
	}
	deadline := time.Now().Add(maxWait)
	for {
		s.store.mu.Lock()
		err := s.spoolSeal(u, body.Applied)
		segs := s.spoolSegments(u.ID)
		now := time.Now().UTC()
		u.LastSyncAt = &now
		s.store.touchLocked(u)
		var ch chan struct{}
		if len(segs) == 0 && err == nil && time.Now().Before(deadline) {
			ch = s.waitChan(u.ID)
		}
		me := s.describeLocked(u)
		s.store.mu.Unlock()
		if err != nil {
			writeErr(w, 500, "could not seal the spool")
			return
		}
		if ch == nil {
			writeJSON(w, 200, map[string]any{"segments": segs, "me": me})
			return
		}
		t := time.NewTimer(time.Until(deadline))
		select {
		case <-ch:
			t.Stop()
		case <-t.C:
		case <-r.Context().Done():
			t.Stop()
			return
		}
	}
}

// GET /sync/segment?id=<n>: the records of one sealed segment.
func (s *Server) handleSegment(w http.ResponseWriter, r *http.Request, u *User) {
	id, err := strconv.ParseInt(r.URL.Query().Get("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, 400, "id is required")
		return
	}
	f, err := os.Open(s.segmentPath(u.ID, id))
	if err != nil {
		writeErr(w, 404, "no such segment (already synced?)")
		return
	}
	defer f.Close()
	if info, err := f.Stat(); err == nil {
		w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	io.Copy(w, f)
}

// POST /sync/ack {ids}: the Mac has these segments. Delete them here.
func (s *Server) handleAck(w http.ResponseWriter, r *http.Request, u *User) {
	var body struct {
		IDs []int64 `json:"ids"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	deleted := 0
	for _, id := range body.IDs {
		if id <= 0 {
			continue
		}
		p := s.segmentPath(u.ID, id)
		if info, err := os.Stat(p); err == nil {
			if os.Remove(p) == nil {
				s.spoolBytes[u.ID] -= info.Size()
				deleted++
			}
		}
	}
	if s.spoolBytes[u.ID] < 0 {
		s.spoolBytes[u.ID] = s.spoolBytesFromDisk(u.ID)
	}
	writeJSON(w, 200, map[string]any{"deleted": deleted, "pendingBytes": s.spoolBytes[u.ID]})
}

// ---------- billing ----------

// POST /billing/storage {gb}: the monthly subscription for `gb` GB. If there
// is no subscription, it returns the {url} of a Stripe Checkout page. If
// there is a subscription, it changes the quantity (prorated) and returns the
// new state. It refuses a size below the data that is already synced,
// because ingest would then stop.
func (s *Server) handleStorage(w http.ResponseWriter, r *http.Request, u *User) {
	if !s.cfg.Stripe.Enabled() {
		writeErr(w, 404, "billing is not set up on this server")
		return
	}
	var body struct {
		GB int64 `json:"gb"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	if body.GB < 1 || body.GB > 1000 {
		writeErr(w, 400, "choose between 1 and 1000 GB")
		return
	}
	s.store.mu.Lock()
	snapshot := *u
	sub := u.Subscription
	if sub != nil {
		c := *sub
		sub = &c
	}
	need := u.IngestedBytes - s.cfg.FreeBytes - u.GrantedBytes
	s.store.mu.Unlock()

	if sub == nil || sub.ActiveGB() == 0 {
		link, err := s.cfg.Stripe.Checkout(&snapshot, body.GB, s.baseURL(r)+"/app")
		if err != nil {
			writeErr(w, 502, err.Error())
			return
		}
		writeJSON(w, 200, map[string]string{"url": link})
		return
	}
	if need > 0 && body.GB*GB < need {
		writeErr(w, 400, fmt.Sprintf("you have synced %s: keep at least %d GB", fmtBytes(snapshot.IngestedBytes), (need+GB-1)/GB))
		return
	}
	if body.GB == sub.GB {
		s.handleMe(w, r, u)
		return
	}
	out, err := s.cfg.Stripe.SetQuantity(sub.ID, body.GB)
	if err != nil {
		writeErr(w, 502, err.Error())
		return
	}
	s.store.mu.Lock()
	u.Subscription = out.toSubscription(time.Now().Unix())
	err = s.store.saveUserLocked(u)
	me := s.describeLocked(u)
	s.store.mu.Unlock()
	if err != nil {
		writeErr(w, 500, "could not save the subscription")
		return
	}
	log.Printf("scry: billing: %s now subscribes to %d GB", u.ID, body.GB)
	writeJSON(w, 200, me)
}

// POST /billing/portal: the Stripe Billing Portal (cancel, card, invoices).
func (s *Server) handlePortal(w http.ResponseWriter, r *http.Request, u *User) {
	if !s.cfg.Stripe.Enabled() {
		writeErr(w, 404, "billing is not set up on this server")
		return
	}
	s.store.mu.Lock()
	customer := u.StripeCustomerID
	s.store.mu.Unlock()
	if customer == "" {
		writeErr(w, 400, "no subscription yet")
		return
	}
	link, err := s.cfg.Stripe.Portal(customer, s.baseURL(r)+"/app")
	if err != nil {
		writeErr(w, 502, err.Error())
		return
	}
	writeJSON(w, 200, map[string]string{"url": link})
}

// POST /billing/webhook: keeps subscriptions current. Each event sets the
// full state, so a repeated event does no harm. An event that is older than
// the data of the user is ignored, because Stripe can send events in a
// different order.
func (s *Server) handleWebhook(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.Stripe.Enabled() {
		http.NotFound(w, r)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeErr(w, 400, "could not read the body")
		return
	}
	if err := s.cfg.Stripe.VerifyWebhook(raw, r.Header.Get("Stripe-Signature"), time.Now()); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	var ev stripeEvent
	if err := json.Unmarshal(raw, &ev); err != nil {
		writeErr(w, 400, "invalid webhook JSON")
		return
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	var saveErr error
	switch ev.Type {
	case "checkout.session.completed":
		var cs stripeCheckoutSession
		if json.Unmarshal(ev.Data.Object, &cs) == nil {
			uid := cs.ClientReferenceID
			if uid == "" {
				uid = cs.Metadata["userId"]
			}
			if u := s.store.state.Users[uid]; u != nil && cs.Customer != "" {
				u.StripeCustomerID = cs.Customer
				saveErr = s.store.saveUserLocked(u)
			}
		}
	case "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted":
		var o stripeSubscription
		if json.Unmarshal(ev.Data.Object, &o) != nil {
			break
		}
		u := s.store.state.Users[o.Metadata["userId"]]
		if u == nil && o.Customer != "" {
			for _, x := range s.store.state.Users {
				if x.StripeCustomerID == o.Customer {
					u = x
				}
			}
		}
		if u == nil {
			log.Printf("scry: billing: %s for unknown user (subscription %s)", ev.Type, o.ID)
			break
		}
		if ev.Type == "customer.subscription.deleted" {
			o.Status = "canceled"
		}
		cur := u.Subscription
		if cur != nil && cur.ID == o.ID && ev.Created < cur.UpdatedAt {
			break // older than what we have
		}
		next := o.toSubscription(ev.Created)
		// An event about a different subscription replaces the current one
		// only when it is live (a new subscription after a cancelled one).
		if cur != nil && cur.ID != o.ID && cur.ActiveGB() > 0 && next.ActiveGB() == 0 {
			break
		}
		u.Subscription = next
		if o.Customer != "" {
			u.StripeCustomerID = o.Customer
		}
		saveErr = s.store.saveUserLocked(u)
		log.Printf("scry: billing: %s: %s %s %d GB", ev.Type, u.ID, next.Status, next.GB)
	}
	if saveErr != nil {
		// Stripe sends the event again after a non-2xx response, so no event
		// is lost.
		log.Printf("scry: billing: saving %s: %v", ev.Type, saveErr)
		writeErr(w, 500, "could not save")
		return
	}
	writeJSON(w, 200, map[string]bool{"received": true})
}

// ---------- admin ----------

func (s *Server) handleAdminUsers(w http.ResponseWriter, r *http.Request, u *User) {
	if !s.isAdmin(u) {
		writeErr(w, 403, "admins only")
		return
	}
	s.store.mu.Lock()
	out := []map[string]any{}
	for _, x := range s.store.state.Users {
		out = append(out, s.describeLocked(x))
	}
	s.store.mu.Unlock()
	for i := 1; i < len(out); i++ {
		for j := i; j > 0 && out[j]["usedBytes"].(int64) > out[j-1]["usedBytes"].(int64); j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	writeJSON(w, 200, out)
}

// POST /admin/users/credit {email, gb}: gives storage by hand (free
// accounts, customers who pay by invoice). It does not expire. A negative
// gb removes storage.
func (s *Server) handleAdminCredit(w http.ResponseWriter, r *http.Request, u *User) {
	if !s.isAdmin(u) {
		writeErr(w, 403, "admins only")
		return
	}
	var body struct {
		Email string `json:"email"`
		GB    int64  `json:"gb"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	if body.GB == 0 || body.GB > 10000 || body.GB < -10000 {
		writeErr(w, 400, "gb must be a non-zero number of GB")
		return
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	var target *User
	for _, x := range s.store.state.Users {
		if x.Email == strings.ToLower(strings.TrimSpace(body.Email)) {
			target = x
		}
	}
	if target == nil {
		writeErr(w, 404, "no such user")
		return
	}
	target.GrantedBytes += body.GB * GB
	if target.GrantedBytes < 0 {
		target.GrantedBytes = 0
	}
	if err := s.store.saveUserLocked(target); err != nil {
		writeErr(w, 500, "could not save")
		return
	}
	writeJSON(w, 200, s.describeLocked(target))
}

// ---------- plugin ----------

// GET /plugin: claude-chat-logger/ as a tar.gz, made one time. No sign-in is
// necessary: cloud setup scripts cannot read secrets, and the file contains
// only the plugin code.
func (s *Server) handlePlugin(w http.ResponseWriter, r *http.Request) {
	s.pluginOnce.Do(func() { s.pluginTgz, s.pluginErr = tarGz(s.cfg.PluginDir) })
	if s.pluginErr != nil || s.cfg.PluginDir == "" {
		http.Error(w, "plugin unavailable", 500)
		return
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Write(s.pluginTgz)
}

func tarGz(dir string) ([]byte, error) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	base := filepath.Base(dir)
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		name := filepath.ToSlash(filepath.Join(base, rel))
		info, err := d.Info()
		if err != nil {
			return err
		}
		hdr, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		hdr.Name = name
		if d.IsDir() {
			hdr.Name += "/"
		}
		hdr.Uid, hdr.Gid, hdr.Uname, hdr.Gname = 0, 0, "", ""
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if d.Type().IsRegular() {
			f, err := os.Open(p)
			if err != nil {
				return err
			}
			defer f.Close()
			_, err = io.Copy(tw, f)
			return err
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
