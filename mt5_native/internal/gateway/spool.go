package gateway

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

var errSpool = errors.New("native durable history storage unavailable")

const (
	maxSpoolAccounts = 50
	maxSpoolFile     = 2 * maxPendingHistoryBytes
)

// One signed window per account. Page data and signature remain immutable
// while the persisted acknowledgement cursor advances.
type historySpool struct {
	dir string
	mu  sync.Mutex
}

func checkHistorySpool(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil || !filepath.IsAbs(dir) || !info.IsDir() || info.Mode().Perm() != 0700 {
		return errSpool
	}
	return nil
}

func openHistorySpool(dir string) (*historySpool, error) {
	if err := checkHistorySpool(dir); err != nil {
		return nil, err
	}
	spool := &historySpool{dir: dir}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, errSpool
	}
	removed := false
	for _, entry := range entries {
		connection, _, temporary := strings.Cut(entry.Name(), ".tmp-")
		if temporary && uuidPattern.MatchString(connection) && entry.Type().IsRegular() {
			if err := os.Remove(filepath.Join(dir, entry.Name())); err != nil {
				return nil, errSpool
			}
			removed = true
		}
	}
	if removed {
		if err := spool.sync(); err != nil {
			return nil, err
		}
	}
	return spool, nil
}

func (s *historySpool) load(id identity) (*pendingHistory, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	path, err := s.path(id)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		return nil, errSpool
	}
	raw, err := readFile(path, maxSpoolFile)
	var pending pendingHistory
	if err != nil || json.Unmarshal(raw, &pending) != nil || pending.Connection != id.Connection ||
		pending.Epoch < 1 || pending.Epoch > id.Epoch || !pending.valid() {
		return nil, errSpool
	}
	if pending.Epoch < id.Epoch {
		// A revoked epoch cannot replay. The new account session starts
		// from the Backend's last confirmed window with overlap.
		return nil, s.remove(path)
	}
	return &pending, nil
}

func (s *historySpool) save(id identity, pending *pendingHistory) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	path, err := s.path(id)
	if err != nil || pending.Connection != id.Connection || pending.Epoch != id.Epoch || !pending.valid() {
		return errSpool
	}
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		entries, err := os.ReadDir(s.dir)
		if err != nil || len(entries) >= maxSpoolAccounts {
			return errSpool
		}
	}
	raw, err := json.Marshal(pending)
	if err != nil || len(raw) > maxSpoolFile {
		return errSpool
	}
	file, err := os.CreateTemp(s.dir, id.Connection+".tmp-")
	if err != nil {
		return errSpool
	}
	defer os.Remove(file.Name())
	if n, err := file.Write(raw); err != nil || n != len(raw) {
		_ = file.Close()
		return errSpool
	}
	err = file.Sync()
	if closeErr := file.Close(); err != nil || closeErr != nil {
		return errSpool
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return errSpool
	}
	return s.sync()
}

func (s *historySpool) clear(id identity) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	path, err := s.path(id)
	if err != nil {
		return err
	}
	return s.remove(path)
}

func (s *historySpool) path(id identity) (string, error) {
	if !uuidPattern.MatchString(id.Connection) || id.Epoch < 1 {
		return "", errSpool
	}
	return filepath.Join(s.dir, id.Connection+".json"), nil
}

func (s *historySpool) remove(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errSpool
	}
	return s.sync()
}

func (s *historySpool) sync() error {
	dir, err := os.Open(s.dir)
	if err != nil {
		return errSpool
	}
	defer dir.Close()
	if err := dir.Sync(); err != nil {
		return errSpool
	}
	return nil
}

func (p *pendingHistory) valid() bool {
	if p.WindowEnd <= 0 || len(p.Proof) == 0 || len(p.Proof) > 4096 || !json.Valid(p.Manifest) ||
		len(p.Pages) == 0 || p.Index < 0 || p.Index > len(p.Pages) || p.NextSeq < 0 ||
		(p.Index != 0 && p.NextSeq <= int64(p.Index)) {
		return false
	}
	total := 0
	for _, page := range p.Pages {
		total += len(page)
		if total > maxPendingHistoryBytes || !json.Valid(page) {
			return false
		}
	}
	return true
}
