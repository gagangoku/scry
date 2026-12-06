package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// The spool holds session lines that have not reached the user's Mac yet:
// <dataDir>/spool/<userId>/active.jsonl takes new lines; a sync pull seals it
// into <seq>.jsonl (seq from User.NextSegment), the app downloads sealed
// segments and acks them, and acked segments are deleted. Each spooled line
// is a record {"project","session","line"} where line is the raw JSONL line
// as sent, so the Mac writes back exactly the bytes the plugin produced.

type Segment struct {
	ID   int64 `json:"id"`
	Size int64 `json:"size"`
}

func (s *Server) spoolDir(uid string) string {
	return filepath.Join(s.cfg.DataDir, "spool", uid)
}

// spoolBytesFromDisk sums a user's spool files (startup; afterwards the
// count is kept in memory).
func (s *Server) spoolBytesFromDisk(uid string) int64 {
	var n int64
	entries, _ := os.ReadDir(s.spoolDir(uid))
	for _, e := range entries {
		if info, err := e.Info(); err == nil && !e.IsDir() && strings.HasSuffix(e.Name(), ".jsonl") {
			n += info.Size()
		}
	}
	return n
}

func (s *Server) spoolAppend(uid string, data []byte) error {
	dir := s.spoolDir(uid)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(dir, "active.jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	// The spool is the only server-side copy until the Mac has it.
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// spoolSeal turns a non-empty active.jsonl into the next numbered segment.
// Call with the store lock held (it bumps u.NextSegment). Segment ids must
// only ever grow: the Mac skips ids it has already applied, so a reused id
// would be acked and deleted unread. So the new id is above every segment
// on disk and above `applied` (the highest id the Mac says it has applied),
// and is saved to the database before the rename.
func (s *Server) spoolSeal(u *User, applied int64) error {
	active := filepath.Join(s.spoolDir(u.ID), "active.jsonl")
	info, err := os.Stat(active)
	if err != nil || info.Size() == 0 {
		return nil
	}
	next := u.NextSegment + 1
	if applied >= next {
		next = applied + 1
	}
	for _, seg := range s.spoolSegments(u.ID) {
		if seg.ID >= next {
			next = seg.ID + 1
		}
	}
	prev := u.NextSegment
	u.NextSegment = next
	if err := s.store.saveUserLocked(u); err != nil {
		u.NextSegment = prev
		return err
	}
	return os.Rename(active, s.segmentPath(u.ID, next))
}

func (s *Server) segmentPath(uid string, id int64) string {
	return filepath.Join(s.spoolDir(uid), fmt.Sprintf("%012d.jsonl", id))
}

// spoolSegments lists sealed segments, oldest first.
func (s *Server) spoolSegments(uid string) []Segment {
	out := []Segment{}
	entries, _ := os.ReadDir(s.spoolDir(uid))
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || name == "active.jsonl" || !strings.HasSuffix(name, ".jsonl") {
			continue
		}
		id, err := strconv.ParseInt(strings.TrimSuffix(name, ".jsonl"), 10, 64)
		if err != nil {
			continue
		}
		if info, err := e.Info(); err == nil {
			out = append(out, Segment{ID: id, Size: info.Size()})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// spoolDropProject removes a deleted project's records from every spool file
// of the user (the active one and sealed segments), so they never reach the
// Mac. Each file is rewritten to a temporary file and renamed over the old
// one; a segment left empty is deleted (ids only grow, so it is not reused).
// Call with the store lock held. Answers the number of records dropped.
func (s *Server) spoolDropProject(uid, project string) (int, error) {
	dir := s.spoolDir(uid)
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	dropped := 0
	var firstErr error
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".jsonl") {
			continue
		}
		n, err := s.dropProjectFromFile(uid, filepath.Join(dir, e.Name()), project, e.Name() != "active.jsonl")
		dropped += n
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return dropped, firstErr
}

func (s *Server) dropProjectFromFile(uid, file, project string, sealed bool) (int, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return 0, err
	}
	var keep bytes.Buffer
	dropped := 0
	for _, line := range bytes.Split(data, []byte("\n")) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var rec struct {
			Project string `json:"project"`
		}
		if json.Unmarshal(line, &rec) == nil && rec.Project == project {
			dropped++
			continue
		}
		keep.Write(line)
		keep.WriteByte('\n')
	}
	if dropped == 0 {
		return 0, nil
	}
	if keep.Len() == 0 && sealed {
		if err := os.Remove(file); err != nil {
			return 0, err
		}
	} else {
		tmp := file + ".tmp"
		if err := os.WriteFile(tmp, keep.Bytes(), 0o600); err != nil {
			return 0, err
		}
		if err := os.Rename(tmp, file); err != nil {
			os.Remove(tmp)
			return 0, err
		}
	}
	s.spoolBytes[uid] -= int64(len(data) - keep.Len())
	if s.spoolBytes[uid] < 0 {
		s.spoolBytes[uid] = s.spoolBytesFromDisk(uid)
	}
	return dropped, nil
}

// waitChan answers a channel closed on the user's next ingest (long-poll).
// Call with the store lock held.
func (s *Server) waitChan(uid string) chan struct{} {
	ch := s.waiters[uid]
	if ch == nil {
		ch = make(chan struct{})
		s.waiters[uid] = ch
	}
	return ch
}

// notify wakes the user's long-polling syncs. Call with the store lock held.
func (s *Server) notify(uid string) {
	if ch := s.waiters[uid]; ch != nil {
		close(ch)
		delete(s.waiters, uid)
	}
}
