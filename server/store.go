package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"regexp"
	"strings"
	"sync"
	"time"
)

// State is everything the server keeps besides the spooled session data:
// users (with their projects and subscription) and sign-in sessions, held
// in memory and persisted to SQLite (db.go). Tokens (project ingest tokens,
// browser cookies, device tokens) are stored only as SHA-256 hashes. The
// JSON tags are the API's /me shape and the format of the pre-SQLite
// state.json, which is imported once.
type State struct {
	Users    map[string]*User    `json:"users"`
	Sessions map[string]*Session `json:"sessions"`
}

type User struct {
	ID          string    `json:"id"`
	Email       string    `json:"email"`
	Name        string    `json:"name"`
	Picture     string    `json:"picture,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
	LastLoginAt time.Time `json:"lastLoginAt"`
	// Bytes of session lines ever accepted for this user: what is metered.
	IngestedBytes int64 `json:"ingestedBytes"`
	// Extra bytes an admin granted (comps), on top of any subscription.
	GrantedBytes int64 `json:"grantedBytes"`
	// The monthly storage subscription (Stripe), if any.
	Subscription     *Subscription       `json:"subscription,omitempty"`
	StripeCustomerID string              `json:"stripeCustomerId,omitempty"`
	Projects         map[string]*Project `json:"projects"`
	// Next spool segment number; segments are numbered per user.
	NextSegment int64      `json:"nextSegment"`
	LastSyncAt  *time.Time `json:"lastSyncAt,omitempty"`
	// The end-to-end encryption key (crypto.go); nil until the Mac app sets one up.
	Key *AccountKey `json:"-"`
}

// TokenHash is the SHA-256 of the token's secret (the part before the dot).
type Project struct {
	TokenHash      string    `json:"tokenHash"`
	CreatedAt      time.Time `json:"createdAt"`
	TokenCreatedAt time.Time `json:"tokenCreatedAt"`
}

// Subscription mirrors the user's Stripe subscription: GB a month at
// $10/GB, counted while Status is active, trialing or past_due (Stripe is
// retrying the card). UpdatedAt is the Unix time of the Stripe data it came
// from, so an older webhook delivered late cannot undo a newer change.
type Subscription struct {
	ID                string     `json:"id"`
	GB                int64      `json:"gb"`
	Status            string     `json:"status"`
	CurrentPeriodEnd  *time.Time `json:"currentPeriodEnd,omitempty"`
	CancelAtPeriodEnd bool       `json:"cancelAtPeriodEnd"`
	UpdatedAt         int64      `json:"updatedAt"`
}

// ActiveGB is the GB the subscription currently provides.
func (s *Subscription) ActiveGB() int64 {
	if s == nil {
		return 0
	}
	switch s.Status {
	case "active", "trialing", "past_due":
		return s.GB
	}
	return 0
}

// A signed-in browser (cookie) or Mac app (device token).
type Session struct {
	UserID    string    `json:"userId"`
	ExpiresAt time.Time `json:"expiresAt"`
	Device    string    `json:"device,omitempty"`
}

type projectRef struct {
	userID  string
	project string
}

type Store struct {
	mu         sync.Mutex
	db         *sql.DB
	state      State
	tokens     map[string]projectRef // project token hash -> project
	dirtyUsers map[string]bool       // counters changed since the last Flush
	// Analytics not yet written (analytics.go).
	pendingSessions map[sessKey]*sessDelta
	pendingDays     map[dayKey]*dayDelta
}

func hashToken(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

func newToken(prefix string) string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return prefix + base64.RawURLEncoding.EncodeToString(b)
}

var (
	unsafeName = regexp.MustCompile(`[^a-zA-Z0-9._-]`)
	leadDots   = regexp.MustCompile(`^\.+`)
)

// sanitizeName mirrors lib/core.js: names become directory and file names on
// the Mac, so only [a-zA-Z0-9._-], never a leading dot, at most 128 chars.
func sanitizeName(s string) string {
	s = unsafeName.ReplaceAllString(strings.TrimSpace(s), "_")
	s = leadDots.ReplaceAllString(s, "_")
	if len(s) > 128 {
		s = s[:128]
	}
	return s
}
