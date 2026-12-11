// The scry server. It has:
//   - Google sign-in;
//   - projects and ingest tokens for each user;
//   - a spool of at most 50 MB for each user. The Scry Mac app syncs the
//     spool, and then the server deletes the synced lines;
//   - usage limits: 20 MB free, plus a monthly Stripe subscription at $10
//     for each GB;
//   - the public pages (landing page, account page, blog) and the plugin.
//
// Only the Mac app can search and show sessions. The server cannot.
//
// Environment:
//
//	PORT, HOST                     listen address (9999; no HOST: all interfaces, IPv4 and IPv6)
//	SCRY_DATA_DIR                  scry.db (SQLite: users, projects, sessions) and the spool (/data)
//	SCRY_PUBLIC_DIR                landing/account pages, favicons (./public)
//	SCRY_PLUGIN_DIR                claude-chat-logger/ for GET /plugin
//	SCRY_GOOGLE_CLIENT_ID          OAuth client of the /app page (required)
//	SCRY_GOOGLE_DESKTOP_CLIENT_ID  OAuth client of the Mac app
//	SCRY_ADMIN_EMAILS              ','-separated admin Google emails
//	SCRY_PUBLIC_URL                e.g. https://usescry.com
//	SCRY_FREE_MB (20), SCRY_SPOOL_MB (50), SCRY_PRICE_PER_GB_MONTH_USD (10)
//	LAUNCHDARKLY_SDK_KEY           server-side SDK key: the minimum Mac app version is
//	                               the string flag scry-mac-min-version
//	SCRY_MAC_LATEST_URL            latest.json of the newest Mac build (default: the
//	                               mac-latest release, written by the build workflow)
//	SCRY_MAC_MIN_VERSION, SCRY_MAC_LATEST_VERSION  overrides (local development)
//	SCRY_MAC_DOWNLOAD_ARM64, SCRY_MAC_DOWNLOAD_X64  DMG links (default: GitHub mac-latest)
//	STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_GB
package main

import (
	"context"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Set at build time: go build -ldflags "-X main.version=... -X main.build=...".
var (
	version = "dev"
	build   = "dev"
	commit  = ""
	builtAt = ""
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if n, err := strconv.Atoi(os.Getenv(k)); err == nil && n > 0 {
		return n
	}
	return def
}

// findDir returns name, or ../name when you run the server from server/ (go run .).
func findDir(name string) string {
	if _, err := os.Stat(name); err != nil {
		if _, err := os.Stat(filepath.Join("..", name)); err == nil {
			return filepath.Join("..", name)
		}
	}
	return name
}

func main() {
	// scry-server backup <db> <copy>: makes a consistent copy of a database
	// that is in use. The backup CronJob runs it (see deploy/).
	if len(os.Args) > 1 && os.Args[1] == "backup" {
		if len(os.Args) != 4 {
			log.Fatal("usage: scry-server backup <scry.db> <copy.db>")
		}
		if err := BackupDB(os.Args[2], os.Args[3]); err != nil {
			log.Fatalf("scry: backup: %v", err)
		}
		if info, err := os.Stat(os.Args[3]); err == nil {
			log.Printf("scry: backed up %s to %s (%d bytes, integrity ok)", os.Args[2], os.Args[3], info.Size())
		}
		return
	}
	httpClient := &http.Client{Timeout: 30 * time.Second}
	web := os.Getenv("SCRY_GOOGLE_CLIENT_ID")
	if web == "" {
		log.Fatal("scry: SCRY_GOOGLE_CLIENT_ID is required (Google sign-in is how people use scry)")
	}
	admins := map[string]bool{}
	for _, e := range strings.Split(os.Getenv("SCRY_ADMIN_EMAILS"), ",") {
		if e = strings.ToLower(strings.TrimSpace(e)); e != "" {
			admins[e] = true
		}
	}
	cfg := Config{
		DataDir:       env("SCRY_DATA_DIR", "/data"),
		PublicDir:     env("SCRY_PUBLIC_DIR", findDir("public")),
		PluginDir:     env("SCRY_PLUGIN_DIR", findDir("claude-chat-logger")),
		WebClientID:   web,
		ClientIDs:     []string{web, os.Getenv("SCRY_GOOGLE_DESKTOP_CLIENT_ID")},
		AdminEmails:   admins,
		PublicURL:     os.Getenv("SCRY_PUBLIC_URL"),
		FreeBytes:     int64(envInt("SCRY_FREE_MB", 20)) * MB,
		SpoolBytes:    int64(envInt("SCRY_SPOOL_MB", 50)) * MB,
		PricePerGBUSD: envInt("SCRY_PRICE_PER_GB_MONTH_USD", 10),
		LongPoll:      25 * time.Second,
		Build:         map[string]any{"version": version, "build": build, "commit": commit, "builtAt": builtAt, "app": "server"},
		Stripe: &Stripe{
			SecretKey: os.Getenv("STRIPE_SECRET_KEY"), WebhookSecret: os.Getenv("STRIPE_WEBHOOK_SECRET"),
			PriceGB: os.Getenv("STRIPE_PRICE_GB"), APIBase: "https://api.stripe.com", Client: httpClient,
		},
		// SCRY_GOOGLE_CERTS_URL is for tests (a fake key server).
		Google: &GoogleVerifier{CertsURL: env("SCRY_GOOGLE_CERTS_URL", googleCertsURL), Client: httpClient},
	}
	cfg.Google.ClientIDs = cfg.ClientIDs
	// The minimum app version: from LaunchDarkly if it is configured, or else
	// from the environment.
	if key := os.Getenv("LAUNCHDARKLY_SDK_KEY"); key != "" && os.Getenv("SCRY_MAC_MIN_VERSION") == "" {
		ldMin, err := NewLDMinVersion(key, 5*time.Second)
		if err != nil {
			log.Fatalf("scry: LaunchDarkly: %v", err)
		}
		defer ldMin.Close()
		cfg.MinVersion = ldMin
	} else {
		cfg.MinVersion = staticMin(os.Getenv("SCRY_MAC_MIN_VERSION"))
	}
	cfg.Latest = &LatestSource{
		URL:      env("SCRY_MAC_LATEST_URL", "https://github.com/gagangoku/scry/releases/download/mac-latest/latest.json"),
		Override: os.Getenv("SCRY_MAC_LATEST_VERSION"),
		Client:   httpClient,
	}
	cfg.MacDownloadArm64 = env("SCRY_MAC_DOWNLOAD_ARM64", "https://github.com/gagangoku/scry/releases/download/mac-latest/Scry-mac-arm64.dmg")
	cfg.MacDownloadX64 = env("SCRY_MAC_DOWNLOAD_X64", "https://github.com/gagangoku/scry/releases/download/mac-latest/Scry-mac-x64.dmg")
	srv, err := NewServer(cfg)
	if err != nil {
		log.Fatalf("scry: %v", err)
	}
	// Without HOST, listen on all interfaces, IPv4 and IPv6. Thus
	// http://localhost works when the client uses 127.0.0.1 or ::1 (macOS
	// tries both).
	addr := net.JoinHostPort(os.Getenv("HOST"), env("PORT", "9999"))
	hs := &http.Server{Addr: addr, Handler: srv, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 120 * time.Second}
	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
		<-sig
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = hs.Shutdown(ctx)
	}()
	log.Printf("scry: listening on %s, data in %s, billing %v", addr, cfg.DataDir, cfg.Stripe.Enabled())
	if err := hs.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("scry: %v", err)
	}
	if err := srv.Close(); err != nil {
		log.Printf("scry: saving state: %v", err)
	}
}
