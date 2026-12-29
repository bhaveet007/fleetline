package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"fleetline/fleet"
)

// store keeps the city on disk: a full snapshot now and then, and a journal of every command since.
// The engine is deterministic, so replaying the journal over the snapshot gives the same city back.
type store struct {
	dir     string
	journal *os.File
}

type entry struct {
	Tick int             `json:"tick"`
	Cmds []fleet.Request `json:"cmds"`
}

func openStore(dir string) (*store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	j, err := os.OpenFile(filepath.Join(dir, "journal.jsonl"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	return &store{dir, j}, nil
}

// load returns the saved engine, or nil when nothing was saved yet.
func (s *store) load(c *fleet.City) (*fleet.Engine, error) {
	raw, err := os.ReadFile(filepath.Join(s.dir, "state.json"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var st fleet.State
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, fmt.Errorf("state.json: %w", err)
	}
	e := fleet.NewEngine(c, &st)
	if _, err := s.journal.Seek(0, 0); err != nil {
		return nil, err
	}
	sc := bufio.NewScanner(s.journal)
	sc.Buffer(nil, 4<<20)
	for sc.Scan() {
		var x entry
		if json.Unmarshal(sc.Bytes(), &x) != nil {
			break // a line cut short by a crash was never acknowledged
		}
		if x.Tick <= e.S.Tick {
			continue
		}
		for e.S.Tick < x.Tick-1 {
			e.Step(nil)
		}
		e.Step(x.Cmds)
	}
	return e, sc.Err()
}

// log makes commands durable before they run.
func (s *store) log(tick int, cmds []fleet.Request) error {
	b, err := json.Marshal(entry{tick, cmds})
	if err != nil {
		return err
	}
	if _, err := s.journal.Write(append(b, '\n')); err != nil {
		return err
	}
	return s.journal.Sync()
}

// save writes a snapshot, then empties the journal. A crash in between is harmless: old entries are skipped by tick.
func (s *store) save(st *fleet.State) error {
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	tmp := filepath.Join(s.dir, "state.tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	err = errors.Join(err, f.Sync(), f.Close())
	if err != nil {
		return err
	}
	if err := os.Rename(tmp, filepath.Join(s.dir, "state.json")); err != nil {
		return err
	}
	if err := s.journal.Truncate(0); err != nil {
		return err
	}
	_, err = s.journal.Seek(0, 0)
	return err
}

func (s *store) close() error { return s.journal.Close() }
