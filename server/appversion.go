package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/launchdarkly/go-sdk-common/v3/ldcontext"
	ld "github.com/launchdarkly/go-server-sdk/v7"
)

// The update policy of the Mac app:
//   - minimum: the LaunchDarkly string flag scry-mac-min-version. An app
//     below it must update. The app blocks itself, and the server sends 426
//     for its API calls (the calls with X-Scry-App-Version). LaunchDarkly
//     sends flag changes to the server immediately, so they apply in seconds.
//   - latest: the newest build, from the latest.json that the "Build macOS
//     app" workflow uploads to the mac-latest release. The server reads it
//     every 30 seconds. An app below it shows the update but continues to work.
//   - bundle: latest.json's code bundle manifest, when the build published
//     one (see lib/bundle.js in the app). Passed on as is: the app checks
//     its signature and decides whether it can run it instead of a new DMG.
// SCRY_MAC_MIN_VERSION and SCRY_MAC_LATEST_VERSION override both (local
// development, tests). When LaunchDarkly or the release is not available,
// there is no minimum (an outage never blocks an app), and latest is the
// last value that the server read.
// Versions are major.minor.patch (the version in the package.json of the app).

const (
	appVersionHeader = "X-Scry-App-Version"
	minVersionFlag   = "scry-mac-min-version"
)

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

// compareVersions returns -1, 0 or 1. ok is false when a or b is not a version.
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

// below returns true if version v is below bound (false when v or bound is empty).
func below(v, bound string) bool {
	c, ok := compareVersions(v, bound)
	return ok && c < 0
}

// ---------- minimum: LaunchDarkly ----------

// MinVersionSource returns the current minimum app version ("" for none).
type MinVersionSource interface {
	MinVersion() string
	Describe() string
}

type staticMin string

func (s staticMin) MinVersion() string { return string(s) }
func (s staticMin) Describe() string {
	if s == "" {
		return "not set"
	}
	return "SCRY_MAC_MIN_VERSION"
}

// LDMinVersion gets the value of the scry-mac-min-version flag. The SDK keeps
// the flags in memory and gets changes as they occur, so each evaluation is
// local.
type LDMinVersion struct {
	client *ld.LDClient
	ctx    ldcontext.Context
}

// NewLDMinVersion connects with a server-side SDK key. It waits for at most
// `wait` for the first flag data, and then continues to try in the background.
func NewLDMinVersion(sdkKey string, wait time.Duration) (*LDMinVersion, error) {
	return newLDMinVersion(sdkKey, ld.Config{}, wait)
}

func newLDMinVersion(sdkKey string, cfg ld.Config, wait time.Duration) (*LDMinVersion, error) {
	client, err := ld.MakeCustomClient(sdkKey, cfg, wait)
	if client == nil {
		return nil, err
	}
	if err != nil {
		log.Printf("scry: LaunchDarkly is not ready yet (%v); the minimum app version is unset until it is", err)
	}
	// One context for all of the server, because the flag is a global policy.
	// Target the "service" context kind with key scry-server, or set the
	// default value.
	ctx := ldcontext.NewBuilder("scry-server").Kind("service").Name("scry server").Build()
	return &LDMinVersion{client: client, ctx: ctx}, nil
}

func (l *LDMinVersion) MinVersion() string {
	v, err := l.client.StringVariation(minVersionFlag, l.ctx, "")
	if err != nil {
		return "" // no flag, or LaunchDarkly is not available: no minimum
	}
	v = strings.TrimSpace(v)
	if _, ok := parseVersion(v); !ok {
		return ""
	}
	return v
}

func (l *LDMinVersion) Describe() string { return "LaunchDarkly flag " + minVersionFlag }

func (l *LDMinVersion) Close() error { return l.client.Close() }

// ---------- latest: the mac-latest release ----------

// LatestInfo is latest.json, written by the "Build macOS app" workflow.
type LatestInfo struct {
	Version string `json:"version"`
	Notes   string `json:"notes,omitempty"`
	Build   string `json:"build,omitempty"`
	Commit  string `json:"commit,omitempty"`
	BuiltAt string `json:"builtAt,omitempty"`
	// The signed code bundle manifest; opaque to the server.
	Bundle json.RawMessage `json:"bundle,omitempty"`
}

// LatestSource reads latest.json from URL every `every`, and keeps the last
// good value. With Override (SCRY_MAC_LATEST_VERSION), it does not read URL.
type LatestSource struct {
	URL      string
	Override string
	Client   *http.Client

	mu        sync.Mutex
	info      LatestInfo
	fetchedAt time.Time
	err       string
}

func (l *LatestSource) Get() (LatestInfo, string) {
	if l == nil {
		return LatestInfo{}, "not set"
	}
	if l.Override != "" {
		return LatestInfo{Version: l.Override}, "SCRY_MAC_LATEST_VERSION"
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.info, l.URL
}

// Refresh fetches latest.json now.
func (l *LatestSource) Refresh() error {
	if l == nil || l.Override != "" || l.URL == "" {
		return nil
	}
	err := func() error {
		res, err := l.Client.Get(l.URL)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return fmt.Errorf("HTTP %d", res.StatusCode)
		}
		var info LatestInfo
		if err := json.NewDecoder(io.LimitReader(res.Body, 64*1024)).Decode(&info); err != nil {
			return err
		}
		if _, ok := parseVersion(info.Version); !ok {
			return fmt.Errorf("version %q is not like 1.2.3", info.Version)
		}
		if len(info.Notes) > 2000 {
			info.Notes = info.Notes[:2000]
		}
		// A bundle that is not a JSON object is dropped, not fatal: the
		// update is then offered as a DMG only.
		if len(info.Bundle) > 0 {
			var obj map[string]any
			if json.Unmarshal(info.Bundle, &obj) != nil || len(info.Bundle) > 16*1024 {
				log.Printf("scry: latest.json: ignoring a malformed bundle")
				info.Bundle = nil
			}
		}
		l.mu.Lock()
		l.info, l.fetchedAt, l.err = info, time.Now(), ""
		l.mu.Unlock()
		return nil
	}()
	if err != nil {
		l.mu.Lock()
		l.err = err.Error()
		l.mu.Unlock()
		return fmt.Errorf("reading %s: %w", l.URL, err)
	}
	return nil
}

// Run reads latest.json every `every` until stop is closed.
func (l *LatestSource) Run(every time.Duration, stop <-chan struct{}) {
	if l == nil || l.Override != "" || l.URL == "" {
		return
	}
	for {
		if err := l.Refresh(); err != nil {
			log.Printf("scry: latest Mac app version: %v", err)
		}
		select {
		case <-time.After(every):
		case <-stop:
			return
		}
	}
}

// ---------- policy and routes ----------

type AppPolicy struct {
	Minimum  string            `json:"minimum"`
	Latest   string            `json:"latest"`
	Notes    string            `json:"notes"`
	BuiltAt  string            `json:"builtAt,omitempty"`
	Download map[string]string `json:"download"` // arch -> DMG URL
	Bundle   json.RawMessage   `json:"bundle,omitempty"`
	Sources  map[string]string `json:"sources"`  // the sources of minimum and latest
}

func (s *Server) appPolicy() AppPolicy {
	minimum, minSrc := "", "not set"
	if s.cfg.MinVersion != nil {
		minimum, minSrc = s.cfg.MinVersion.MinVersion(), s.cfg.MinVersion.Describe()
	}
	if _, ok := parseVersion(minimum); !ok || below(minimum, e2eMinAppVersion) {
		minimum, minSrc = e2eMinAppVersion, "at least "+e2eMinAppVersion+" for end-to-end encryption ("+minSrc+")"
	}
	latest, latestSrc := s.cfg.Latest.Get()
	return AppPolicy{
		Minimum: minimum,
		Latest:  latest.Version,
		Notes:   latest.Notes,
		BuiltAt: latest.BuiltAt,
		Bundle:  latest.Bundle,
		Download: map[string]string{
			"arm64": s.cfg.MacDownloadArm64,
			"x64":   s.cfg.MacDownloadX64,
		},
		Sources: map[string]string{"minimum": minSrc, "latest": latestSrc},
	}
}

// GET /mac/version[?version=1.2.3]: the policy. For a version, it also tells
// if the app must update (required) or can update (available). No sign-in
// is necessary, because the app also checks it when signed out.
func (s *Server) handleMacVersion(w http.ResponseWriter, r *http.Request) {
	p := s.appPolicy()
	out := map[string]any{"minimum": p.Minimum, "latest": p.Latest, "notes": p.Notes, "builtAt": p.BuiltAt, "download": p.Download, "sources": p.Sources, "bundle": nullable(p.Bundle)}
	if v := r.URL.Query().Get("version"); v != "" {
		out["version"] = v
		out["required"] = below(v, p.Minimum)
		out["available"] = below(v, p.Latest)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}

// requireAppVersion refuses API calls from a Mac app below the minimum with
// 426. Thus a required update applies also if the app does not show its
// update screen. Browsers and the plugin do not send X-Scry-App-Version, so
// this does not apply to them.
func (s *Server) requireAppVersion(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if v := r.Header.Get(appVersionHeader); v != "" && r.URL.Path != "/mac/version" && r.URL.Path != "/healthz" {
			if p := s.appPolicy(); below(v, p.Minimum) {
				writeJSON(w, http.StatusUpgradeRequired, map[string]any{
					"error":    fmt.Sprintf("this version of Scry (%s) is no longer supported: update to %s or later", v, p.Minimum),
					"minimum":  p.Minimum,
					"latest":   p.Latest,
					"notes":    p.Notes,
					"download": p.Download,
					"bundle":   nullable(p.Bundle),
				})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// nullable answers raw JSON, or JSON null when there is none.
func nullable(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return json.RawMessage("null")
	}
	return raw
}
