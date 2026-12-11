package gateway

import (
	"bytes"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestProtectedDiagnosticsExpire(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	pool := Pool{cfg: Configuration{DiagnosticsDir: dir}}
	worker := &Supervisor{}
	now := time.Now()
	worker.sample.Store(&diagnosticSample{CapturedAt: now, BalanceChanged: true})
	accounts := map[string]*poolAccount{"private-identity": {worker: worker}}
	if err := pool.persistDiagnostics(now, accounts); err != nil {
		t.Fatal(err)
	}
	var report bytes.Buffer
	if err := WriteWireReport(&report, dir); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(report.Bytes(), []byte("private-identity")) || !bytes.Contains(report.Bytes(), []byte("reported_balance_changed")) {
		t.Fatal("unexpected report fields")
	}
	if err := pool.persistDiagnostics(now.Add(diagnosticTTL), accounts); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(dir, reportName)); !os.IsNotExist(err) {
		t.Fatalf("expired samples still on disk: %v", err)
	}
}

func TestNativeReadinessAndClassifiedFailures(t *testing.T) {
	s := PoolStatus{DirectoryAvailable: true, Active: 1, States: map[string]int{investorUnverified: 1}}
	if s.FinancialReady() {
		t.Fatal("diagnostic capture must not satisfy readiness")
	}
	s.States = map[string]int{"LIVE": 1}
	if !s.FinancialReady() {
		t.Fatal("published verified account should satisfy readiness")
	}
	s.Draining = 1
	if s.FinancialReady() {
		t.Fatal("a draining pool cannot be fully ready")
	}
	for code, want := range map[int]string{
		http.StatusConflict: "LEASE_HELD", http.StatusGone: "LEASE_EXPIRED",
		http.StatusForbidden: "AUTHORIZATION_REJECTED", http.StatusServiceUnavailable: "CREDENTIAL_UNAVAILABLE",
	} {
		if got := backendFailure(backendStatusError{code}, true); got != want {
			t.Errorf("%d gives %q, want %q", code, got, want)
		}
	}
}

func BenchmarkPoolStatusFiftyAccounts(b *testing.B) {
	pool := Pool{}
	view := &poolView{DirectoryAvailable: true}
	for range 50 {
		worker := &Supervisor{status: Status{State: investorUnverified}}
		worker.status.Captures = 100
		view.workers = append(view.workers, worker)
	}
	pool.view.Store(view)
	b.ReportAllocs()
	for range b.N {
		if pool.Status().Captures != 5000 {
			b.Fatal("bad account total")
		}
	}
}
