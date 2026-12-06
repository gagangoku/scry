package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite" // pure Go: the server stays a static binary
)

// The server's users, projects and sign-in sessions live in SQLite at
// <dataDir>/scry.db (WAL, synchronous=FULL). Session data never goes in it:
// that is the spool on disk. The Store keeps every row in memory as well,
// and writes through to SQLite on each change; usage counters (ingested
// bytes, last sync) are written in a batch every 2 seconds.

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id                   TEXT PRIMARY KEY,
  email                TEXT NOT NULL,
  name                 TEXT NOT NULL DEFAULT '',
  picture              TEXT NOT NULL DEFAULT '',
  created_at           TEXT NOT NULL,
  last_login_at        TEXT NOT NULL,
  ingested_bytes       INTEGER NOT NULL DEFAULT 0,
  granted_bytes        INTEGER NOT NULL DEFAULT 0,
  stripe_customer_id   TEXT NOT NULL DEFAULT '',
  sub_id               TEXT NOT NULL DEFAULT '',
  sub_gb               INTEGER NOT NULL DEFAULT 0,
  sub_status           TEXT NOT NULL DEFAULT '',
  sub_period_end       TEXT,
  sub_cancel_at_end    INTEGER NOT NULL DEFAULT 0,
  sub_updated_at       INTEGER NOT NULL DEFAULT 0,
  next_segment         INTEGER NOT NULL DEFAULT 0,
  last_sync_at         TEXT
);
CREATE INDEX IF NOT EXISTS users_email ON users(email);
CREATE INDEX IF NOT EXISTS users_stripe_customer ON users(stripe_customer_id);
CREATE TABLE IF NOT EXISTS projects (
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  token_hash        TEXT NOT NULL UNIQUE,
  created_at        TEXT NOT NULL,
  token_created_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, name)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TEXT NOT NULL,
  device      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
-- Analytics (analytics.go): per session and per day counts, no content.
CREATE TABLE IF NOT EXISTS project_sessions (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project     TEXT NOT NULL,
  session     TEXT NOT NULL,
  first_seen  TEXT NOT NULL,
  last_seen   TEXT NOT NULL,
  lines       INTEGER NOT NULL DEFAULT 0,
  bytes       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, project, session)
);
CREATE TABLE IF NOT EXISTS usage_daily (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project  TEXT NOT NULL,
  day      TEXT NOT NULL,
  lines    INTEGER NOT NULL DEFAULT 0,
  bytes    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, project, day)
);
PRAGMA user_version = 1;
`

func openDB(path string) (*sql.DB, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	dsn := "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=busy_timeout(10000)&_pragma=foreign_keys(1)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	// One connection: writes are serialized by the Store's lock anyway.
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

const tsFormat = time.RFC3339Nano

func fmtTime(t time.Time) string { return t.UTC().Format(tsFormat) }

func fmtTimePtr(t *time.Time) any {
	if t == nil {
		return nil
	}
	return fmtTime(*t)
}

func parseTime(s string) time.Time {
	t, _ := time.Parse(tsFormat, s)
	return t
}

func parseTimePtr(s sql.NullString) *time.Time {
	if !s.Valid || s.String == "" {
		return nil
	}
	t := parseTime(s.String)
	return &t
}

// LoadStore opens <dataDir>/scry.db, creating it, and reads every user,
// project and live session into memory. A state.json from before SQLite is
// imported once and renamed to state.json.imported.
func LoadStore(dataDir string) (*Store, error) {
	db, err := openDB(filepath.Join(dataDir, "scry.db"))
	if err != nil {
		return nil, fmt.Errorf("opening the database: %w", err)
	}
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("creating the schema: %w", err)
	}
	s := &Store{db: db, dirtyUsers: map[string]bool{}, pendingSessions: map[sessKey]*sessDelta{}, pendingDays: map[dayKey]*dayDelta{}}
	if err := s.importStateJSON(filepath.Join(dataDir, "state.json")); err != nil {
		db.Close()
		return nil, err
	}
	if err := s.loadAll(); err != nil {
		db.Close()
		return nil, err
	}
	if err := s.loadKeys(); err != nil {
		db.Close()
		return nil, fmt.Errorf("loading encryption keys: %w", err)
	}
	return s, nil
}

func (s *Store) loadAll() error {
	s.state = State{Users: map[string]*User{}, Sessions: map[string]*Session{}}
	s.tokens = map[string]projectRef{}
	rows, err := s.db.Query(`SELECT id, email, name, picture, created_at, last_login_at, ingested_bytes, granted_bytes,
		stripe_customer_id, sub_id, sub_gb, sub_status, sub_period_end, sub_cancel_at_end, sub_updated_at, next_segment, last_sync_at FROM users`)
	if err != nil {
		return err
	}
	for rows.Next() {
		u := &User{Projects: map[string]*Project{}}
		var created, login string
		var subID, subStatus string
		var subGB, subUpdated int64
		var subCancel bool
		var subEnd, lastSync sql.NullString
		if err := rows.Scan(&u.ID, &u.Email, &u.Name, &u.Picture, &created, &login, &u.IngestedBytes, &u.GrantedBytes,
			&u.StripeCustomerID, &subID, &subGB, &subStatus, &subEnd, &subCancel, &subUpdated, &u.NextSegment, &lastSync); err != nil {
			rows.Close()
			return err
		}
		u.CreatedAt, u.LastLoginAt, u.LastSyncAt = parseTime(created), parseTime(login), parseTimePtr(lastSync)
		if subID != "" {
			u.Subscription = &Subscription{ID: subID, GB: subGB, Status: subStatus, CurrentPeriodEnd: parseTimePtr(subEnd), CancelAtPeriodEnd: subCancel, UpdatedAt: subUpdated}
		}
		s.state.Users[u.ID] = u
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = s.db.Query(`SELECT user_id, name, token_hash, created_at, token_created_at FROM projects`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var uid, name, created, tokenCreated string
		p := &Project{}
		if err := rows.Scan(&uid, &name, &p.TokenHash, &created, &tokenCreated); err != nil {
			rows.Close()
			return err
		}
		p.CreatedAt, p.TokenCreatedAt = parseTime(created), parseTime(tokenCreated)
		if u := s.state.Users[uid]; u != nil {
			u.Projects[name] = p
			s.tokens[p.TokenHash] = projectRef{uid, name}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = s.db.Query(`SELECT token_hash, user_id, expires_at, device FROM sessions WHERE expires_at > ?`, fmtTime(time.Now()))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var h, exp string
		sess := &Session{}
		if err := rows.Scan(&h, &sess.UserID, &exp, &sess.Device); err != nil {
			return err
		}
		sess.ExpiresAt = parseTime(exp)
		s.state.Sessions[h] = sess
	}
	return rows.Err()
}

func upsertUser(tx *sql.Tx, u *User) error {
	sub := u.Subscription
	if sub == nil {
		sub = &Subscription{}
	}
	_, err := tx.Exec(`INSERT INTO users (id, email, name, picture, created_at, last_login_at, ingested_bytes, granted_bytes,
			stripe_customer_id, sub_id, sub_gb, sub_status, sub_period_end, sub_cancel_at_end, sub_updated_at, next_segment, last_sync_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET email=excluded.email, name=excluded.name, picture=excluded.picture,
			last_login_at=excluded.last_login_at, ingested_bytes=excluded.ingested_bytes, granted_bytes=excluded.granted_bytes,
			stripe_customer_id=excluded.stripe_customer_id, sub_id=excluded.sub_id, sub_gb=excluded.sub_gb,
			sub_status=excluded.sub_status, sub_period_end=excluded.sub_period_end, sub_cancel_at_end=excluded.sub_cancel_at_end,
			sub_updated_at=excluded.sub_updated_at, next_segment=excluded.next_segment, last_sync_at=excluded.last_sync_at`,
		u.ID, u.Email, u.Name, u.Picture, fmtTime(u.CreatedAt), fmtTime(u.LastLoginAt), u.IngestedBytes, u.GrantedBytes,
		u.StripeCustomerID, sub.ID, sub.GB, sub.Status, fmtTimePtr(sub.CurrentPeriodEnd), sub.CancelAtPeriodEnd, sub.UpdatedAt,
		u.NextSegment, fmtTimePtr(u.LastSyncAt))
	return err
}

func replaceProjects(tx *sql.Tx, u *User) error {
	if _, err := tx.Exec(`DELETE FROM projects WHERE user_id = ?`, u.ID); err != nil {
		return err
	}
	for name, p := range u.Projects {
		if _, err := tx.Exec(`INSERT INTO projects (user_id, name, token_hash, created_at, token_created_at) VALUES (?,?,?,?,?)`,
			u.ID, name, p.TokenHash, fmtTime(p.CreatedAt), fmtTime(p.TokenCreatedAt)); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) inTx(fn func(*sql.Tx) error) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		tx.Rollback()
		return err
	}
	return tx.Commit()
}

// saveUserLocked writes a user and their projects now. Call with mu held.
func (s *Store) saveUserLocked(u *User) error {
	err := s.inTx(func(tx *sql.Tx) error {
		if err := upsertUser(tx, u); err != nil {
			return err
		}
		return replaceProjects(tx, u)
	})
	if err == nil {
		delete(s.dirtyUsers, u.ID)
	}
	return err
}

// addSessionLocked records a sign-in (cookie or device token hash).
func (s *Store) addSessionLocked(hash string, sess *Session) error {
	if _, err := s.db.Exec(`INSERT INTO sessions (token_hash, user_id, expires_at, device) VALUES (?,?,?,?)`,
		hash, sess.UserID, fmtTime(sess.ExpiresAt), sess.Device); err != nil {
		return err
	}
	s.state.Sessions[hash] = sess
	return nil
}

func (s *Store) deleteSessionLocked(hash string) error {
	delete(s.state.Sessions, hash)
	_, err := s.db.Exec(`DELETE FROM sessions WHERE token_hash = ?`, hash)
	return err
}

// touchLocked marks a user's counters (usage, last sync) for the next Flush.
func (s *Store) touchLocked(u *User) { s.dirtyUsers[u.ID] = true }

// Flush writes touched users and drops expired sessions.
func (s *Store) Flush() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	expired := []string{}
	for h, sess := range s.state.Sessions {
		if sess.ExpiresAt.Before(now) {
			expired = append(expired, h)
		}
	}
	if len(s.dirtyUsers) == 0 && len(expired) == 0 && len(s.pendingSessions) == 0 && len(s.pendingDays) == 0 {
		return nil
	}
	err := s.inTx(func(tx *sql.Tx) error {
		for id := range s.dirtyUsers {
			if u := s.state.Users[id]; u != nil {
				if err := upsertUser(tx, u); err != nil {
					return err
				}
			}
		}
		for _, h := range expired {
			if _, err := tx.Exec(`DELETE FROM sessions WHERE token_hash = ?`, h); err != nil {
				return err
			}
		}
		return s.flushAnalytics(tx)
	})
	if err != nil {
		return err
	}
	s.dirtyUsers = map[string]bool{}
	s.pendingSessions = map[sessKey]*sessDelta{}
	s.pendingDays = map[dayKey]*dayDelta{}
	for _, h := range expired {
		delete(s.state.Sessions, h)
	}
	return nil
}

// Close flushes and closes the database.
func (s *Store) Close() error {
	err := s.Flush()
	if cerr := s.db.Close(); err == nil {
		err = cerr
	}
	return err
}

// importStateJSON moves a state.json (the server's storage before SQLite)
// into the database, once, when the database has no users yet.
func (s *Store) importStateJSON(path string) error {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n); err != nil {
		return err
	}
	if n > 0 {
		log.Printf("scry: %s exists but the database already has users; not importing it", path)
		return nil
	}
	var st State
	if err := json.Unmarshal(b, &st); err != nil {
		return fmt.Errorf("reading %s: %w", path, err)
	}
	err = s.inTx(func(tx *sql.Tx) error {
		for _, u := range st.Users {
			if err := upsertUser(tx, u); err != nil {
				return err
			}
			if err := replaceProjects(tx, u); err != nil {
				return err
			}
		}
		for h, sess := range st.Sessions {
			if st.Users[sess.UserID] == nil || sess.ExpiresAt.Before(time.Now()) {
				continue
			}
			if _, err := tx.Exec(`INSERT INTO sessions (token_hash, user_id, expires_at, device) VALUES (?,?,?,?)`,
				h, sess.UserID, fmtTime(sess.ExpiresAt), sess.Device); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return fmt.Errorf("importing %s: %w", path, err)
	}
	log.Printf("scry: imported %d users from %s into scry.db", len(st.Users), path)
	return os.Rename(path, path+".imported")
}

// BackupDB writes a consistent copy of the database at src to dst (which
// must not exist) while the server keeps running, and checks it. Used by the
// backup CronJob: scry-server backup /data/scry.db /backup/scry.db
func BackupDB(src, dst string) error {
	if _, err := os.Stat(src); err != nil {
		return err
	}
	db, err := openDB(src)
	if err != nil {
		return err
	}
	defer db.Close()
	if _, err := db.Exec(`VACUUM INTO ?`, dst); err != nil {
		return fmt.Errorf("copying the database: %w", err)
	}
	out, err := openDB(dst)
	if err != nil {
		return err
	}
	defer out.Close()
	var check string
	if err := out.QueryRow(`PRAGMA integrity_check`).Scan(&check); err != nil {
		return err
	}
	if check != "ok" {
		return fmt.Errorf("integrity check of the copy: %s", check)
	}
	return nil
}
