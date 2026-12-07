package main

import (
	"database/sql"
	"net/http"
	"sort"
	"strconv"
	"time"
)

// Analytics for each project, for the web account page: sessions, lines and
// bytes, last activity, and data for each day. The server keeps only session
// ids and counts, never the content of sessions. Ingest adds to totals in
// memory. Flush writes them with the usage counters (every 2 seconds).

type sessKey struct{ user, project, session string }
type dayKey struct{ user, project, day string }

type sessDelta struct {
	lines, bytes int64
	first, last  time.Time
}

type dayDelta struct{ lines, bytes int64 }

// recordIngestLocked records one ingest request: lines and bytes for each session.
func (s *Store) recordIngestLocked(uid, project string, perSession map[string]*dayDelta, now time.Time) {
	day := now.UTC().Format("2006-01-02")
	for session, d := range perSession {
		k := sessKey{uid, project, session}
		sd := s.pendingSessions[k]
		if sd == nil {
			sd = &sessDelta{first: now}
			s.pendingSessions[k] = sd
		}
		sd.lines += d.lines
		sd.bytes += d.bytes
		sd.last = now
		dk := dayKey{uid, project, day}
		dd := s.pendingDays[dk]
		if dd == nil {
			dd = &dayDelta{}
			s.pendingDays[dk] = dd
		}
		dd.lines += d.lines
		dd.bytes += d.bytes
	}
}

// flushAnalytics writes the analytics in memory in tx (Flush calls it).
func (s *Store) flushAnalytics(tx *sql.Tx) error {
	for k, d := range s.pendingSessions {
		if _, err := tx.Exec(`INSERT INTO project_sessions (user_id, project, session, first_seen, last_seen, lines, bytes)
			VALUES (?,?,?,?,?,?,?)
			ON CONFLICT(user_id, project, session) DO UPDATE SET
				last_seen = max(last_seen, excluded.last_seen), lines = lines + excluded.lines, bytes = bytes + excluded.bytes`,
			k.user, k.project, k.session, fmtTime(d.first), fmtTime(d.last), d.lines, d.bytes); err != nil {
			return err
		}
	}
	for k, d := range s.pendingDays {
		if _, err := tx.Exec(`INSERT INTO usage_daily (user_id, project, day, lines, bytes) VALUES (?,?,?,?,?)
			ON CONFLICT(user_id, project, day) DO UPDATE SET lines = lines + excluded.lines, bytes = bytes + excluded.bytes`,
			k.user, k.project, k.day, d.lines, d.bytes); err != nil {
			return err
		}
	}
	return nil
}

// deleteProjectAnalyticsLocked deletes the analytics of a deleted project,
// in the database and in memory. Hold mu when you call it.
func (s *Store) deleteProjectAnalyticsLocked(uid, project string) error {
	for k := range s.pendingSessions {
		if k.user == uid && k.project == project {
			delete(s.pendingSessions, k)
		}
	}
	for k := range s.pendingDays {
		if k.user == uid && k.project == project {
			delete(s.pendingDays, k)
		}
	}
	return s.inTx(func(tx *sql.Tx) error {
		if _, err := tx.Exec(`DELETE FROM project_sessions WHERE user_id = ? AND project = ?`, uid, project); err != nil {
			return err
		}
		_, err := tx.Exec(`DELETE FROM usage_daily WHERE user_id = ? AND project = ?`, uid, project)
		return err
	})
}

type projectStats struct {
	Name           string     `json:"name"`
	CreatedAt      time.Time  `json:"createdAt"`
	TokenCreatedAt time.Time  `json:"tokenCreatedAt"`
	Sessions       int64      `json:"sessions"`
	ActiveSessions int64      `json:"activeSessions7d"`
	Lines          int64      `json:"lines"`
	Bytes          int64      `json:"bytes"`
	LastActivityAt *time.Time `json:"lastActivityAt"`
}

type dailyStats struct {
	Day     string `json:"day"`
	Project string `json:"project"`
	Lines   int64  `json:"lines"`
	Bytes   int64  `json:"bytes"`
}

// GET /analytics[?days=30]: the projects of the signed-in user with their
// totals, and the data for each project and day for the last `days` days (UTC).
func (s *Server) handleAnalytics(w http.ResponseWriter, r *http.Request, u *User) {
	days, _ := strconv.Atoi(r.URL.Query().Get("days"))
	if days < 1 || days > 365 {
		days = 30
	}
	if err := s.store.Flush(); err != nil {
		writeErr(w, 500, "could not read analytics")
		return
	}
	now := time.Now().UTC()
	byName := map[string]*projectStats{}
	s.store.mu.Lock()
	for name, p := range u.Projects {
		byName[name] = &projectStats{Name: name, CreatedAt: p.CreatedAt, TokenCreatedAt: p.TokenCreatedAt}
	}
	s.store.mu.Unlock()

	rows, err := s.store.db.Query(`SELECT project, COUNT(*), SUM(lines), SUM(bytes), MAX(last_seen),
			SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END)
		FROM project_sessions WHERE user_id = ? GROUP BY project`, fmtTime(now.Add(-7*24*time.Hour)), u.ID)
	if err != nil {
		writeErr(w, 500, "could not read analytics")
		return
	}
	for rows.Next() {
		var name, last string
		var st projectStats
		if err := rows.Scan(&name, &st.Sessions, &st.Lines, &st.Bytes, &last, &st.ActiveSessions); err != nil {
			rows.Close()
			writeErr(w, 500, "could not read analytics")
			return
		}
		p := byName[name]
		if p == nil {
			continue // a project that no longer exists
		}
		t := parseTime(last)
		p.Sessions, p.ActiveSessions, p.Lines, p.Bytes, p.LastActivityAt = st.Sessions, st.ActiveSessions, st.Lines, st.Bytes, &t
	}
	rows.Close()

	daily := []dailyStats{}
	rows, err = s.store.db.Query(`SELECT day, project, lines, bytes FROM usage_daily WHERE user_id = ? AND day >= ? ORDER BY day, project`,
		u.ID, now.AddDate(0, 0, -(days-1)).Format("2006-01-02"))
	if err != nil {
		writeErr(w, 500, "could not read analytics")
		return
	}
	for rows.Next() {
		var d dailyStats
		if err := rows.Scan(&d.Day, &d.Project, &d.Lines, &d.Bytes); err != nil {
			rows.Close()
			writeErr(w, 500, "could not read analytics")
			return
		}
		daily = append(daily, d)
	}
	rows.Close()

	projects := make([]*projectStats, 0, len(byName))
	for _, p := range byName {
		projects = append(projects, p)
	}
	sort.Slice(projects, func(i, j int) bool { return projects[i].Name < projects[j].Name })
	writeJSON(w, 200, map[string]any{"days": days, "today": now.Format("2006-01-02"), "projects": projects, "daily": daily})
}
