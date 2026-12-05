package main

import (
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

// The Mac app's update policy, set by admins (web account page) and stored
// in the settings table, with env defaults (SCRY_MAC_MIN_VERSION,
// SCRY_MAC_LATEST_VERSION):
//   - an app below `minimum` must update: the app blocks itself, and the
//     server answers its API calls (those carrying X-Scry-App-Version) 426;
//   - an app below `latest` is offered the update but keeps working.
// Versions are major.minor.patch (package.json "version" of the app).

const appVersionHeader = "X-Scry-App-Version"

var versionRe = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)`)

func parseVersion(v string) ([3]int, bool) {
	m := versionRe.FindStringSubmatch(strings.TrimSpace(v))
	if m == nil {
		return [3]int{}, false
	}
	var out [3]int
	for i := 0; i < 3; i++ {
		out[i], _ = strconv.Atoi(m[i+1])
	}
	return out, true
}

// compareVersions answers -1, 0 or 1; ok is false when either is not a version.
func compareVersions(a, b string) (int, bool) {
	va, ok1 := parseVersion(a)
	vb, ok2 := parseVersion(b)
	if !ok1 || !ok2 {
		return 0, false
	}
	for i := 0; i < 3; i++ {
		if va[i] != vb[i] {
			if va[i] < vb[i] {
				return -1, true
			}
			return 1, true
		}
	}
	return 0, true
}

type AppPolicy struct {
	Minimum  string            `json:"minimum"`
	Latest   string            `json:"latest"`
	Notes    string            `json:"notes"`
	Download map[string]string `json:"download"` // arch -> DMG URL
}

func (s *Server) appPolicyLocked() AppPolicy {
	get := func(k, def string) string {
		if v, ok := s.store.settings[k]; ok {
			return v
		}
		return def
	}
	return AppPolicy{
		Minimum: get("mac.minimum", s.cfg.MacMinVersion),
		Latest:  get("mac.latest", s.cfg.MacLatestVersion),
		Notes:   get("mac.notes", ""),
		Download: map[string]string{
			"arm64": s.cfg.MacDownloadArm64,
			"x64":   s.cfg.MacDownloadX64,
		},
	}
}

// below reports whether version v is below bound (false when either is unset).
func below(v, bound string) bool {
	c, ok := compareVersions(v, bound)
	return ok && c < 0
}

// GET /mac/version[?version=1.2.3]: the policy, and for a version, whether it
// must (required) or may (available) update. Public: the app checks it signed out too.
func (s *Server) handleMacVersion(w http.ResponseWriter, r *http.Request) {
	s.store.mu.Lock()
	p := s.appPolicyLocked()
	s.store.mu.Unlock()
	out := map[string]any{"minimum": p.Minimum, "latest": p.Latest, "notes": p.Notes, "download": p.Download}
	if v := r.URL.Query().Get("version"); v != "" {
		out["version"] = v
		out["required"] = below(v, p.Minimum)
		out["available"] = below(v, p.Latest)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}

// POST /admin/mac-version {minimum, latest, notes}: empty minimum or latest
// turns that check off.
func (s *Server) handleSetMacVersion(w http.ResponseWriter, r *http.Request, u *User) {
	if !s.isAdmin(u) {
		writeErr(w, 403, "admins only")
		return
	}
	var body struct {
		Minimum string `json:"minimum"`
		Latest  string `json:"latest"`
		Notes   string `json:"notes"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	body.Minimum, body.Latest, body.Notes = strings.TrimSpace(body.Minimum), strings.TrimSpace(body.Latest), strings.TrimSpace(body.Notes)
	for _, v := range []string{body.Minimum, body.Latest} {
		if _, ok := parseVersion(v); v != "" && (!ok || len(v) > 32) {
			writeErr(w, 400, fmt.Sprintf("%q is not a version like 1.2.3", v))
			return
		}
	}
	if body.Minimum != "" && body.Latest != "" && below(body.Latest, body.Minimum) {
		writeErr(w, 400, "latest cannot be below minimum")
		return
	}
	if len(body.Notes) > 2000 {
		writeErr(w, 400, "notes are at most 2000 characters")
		return
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	for k, v := range map[string]string{"mac.minimum": body.Minimum, "mac.latest": body.Latest, "mac.notes": body.Notes} {
		if err := s.store.setSettingLocked(k, v); err != nil {
			writeErr(w, 500, "could not save")
			return
		}
	}
	writeJSON(w, 200, s.appPolicyLocked())
}

// requireAppVersion refuses API calls from a Mac app below the minimum with
// 426, so a required update holds even if the app's dialog is bypassed.
// Browsers and the plugin send no X-Scry-App-Version and are not affected.
func (s *Server) requireAppVersion(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v := r.Header.Get(appVersionHeader)
		if v != "" && r.URL.Path != "/mac/version" && r.URL.Path != "/healthz" {
			s.store.mu.Lock()
			p := s.appPolicyLocked()
			s.store.mu.Unlock()
			if below(v, p.Minimum) {
				writeJSON(w, http.StatusUpgradeRequired, map[string]any{
					"error":    fmt.Sprintf("this version of Scry (%s) is no longer supported: update to %s or later", v, p.Minimum),
					"minimum":  p.Minimum,
					"latest":   p.Latest,
					"download": p.Download,
				})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
