package gateway

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestHistorySpoolRecoversOriginalCursorAndFencesEpoch(t *testing.T) {
	path := filepath.Join(t.TempDir(), "history")
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	spool, err := openHistorySpool(path)
	if err != nil {
		t.Fatal(err)
	}
	id := fixtureRow(0).identity(newUUID())
	page := json.RawMessage(`{"events":[{"mt5_deal_ticket":9007199254740993}]}`)
	pending := &pendingHistory{
		Connection: id.Connection, Epoch: id.Epoch, WindowEnd: 100,
		Pages: []json.RawMessage{page, page}, Manifest: json.RawMessage(`{"pages":[]}`),
		Proof: "synthetic-proof", Index: 1, NextSeq: 42,
	}
	if err := spool.save(id, pending); err != nil {
		t.Fatal(err)
	}
	orphan := filepath.Join(path, id.Connection+".tmp-1234")
	if err := os.WriteFile(orphan, []byte("partial-write"), 0600); err != nil {
		t.Fatal(err)
	}
	restarted, err := openHistorySpool(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(orphan); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("incomplete replacement remained after restart")
	}
	id.Worker = newUUID()
	restored, err := restarted.load(id)
	if err != nil || restored == nil || restored.Proof != pending.Proof || restored.Index != 1 ||
		restored.NextSeq != 42 || string(restored.Pages[restored.Index]) != string(page) {
		t.Fatalf("original page or receipt cursor lost after restart: %v", err)
	}
	if other, err := restarted.load(fixtureRow(1).identity(newUUID())); other != nil || err != nil {
		t.Fatal("peer account recovered a foreign window")
	}
	id.Epoch++
	if old, err := restarted.load(id); old != nil || err != nil {
		t.Fatal("revoked epoch was eligible to replay")
	}
	if _, err := os.Stat(filepath.Join(path, id.Connection+".json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("revoked spool remained active")
	}
}
