package gateway

import (
	"bytes"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/voorz/mtapi"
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

func TestObservationCursorPrioritizesRecentAndRetriesOlderWindow(t *testing.T) {
	now := time.Date(2026, 12, 11, 0, 0, 0, 0, time.UTC)
	cursor := observationCursor{start: now.Add(-7 * 24 * time.Hour)}
	from, until, recent := cursor.next(now)
	if !recent || until != now || until.Sub(from) != 24*time.Hour {
		t.Fatal("first observation did not target recent history")
	}
	cursor.record(now, from, until, recent, nil)
	now = now.Add(5 * time.Second)
	olderFrom, olderUntil, recent := cursor.next(now)
	if recent || olderUntil != from.Add(2*time.Minute) || olderUntil.Sub(olderFrom) != 24*time.Hour {
		t.Fatal("older observation did not overlap")
	}
	cursor.record(now, olderFrom, olderUntil, recent, errors.New("test broker error"))
	from, until, _ = cursor.next(now.Add(5 * time.Second))
	if !from.IsZero() || !until.IsZero() {
		t.Fatal("failed window retried without backoff")
	}
	now = now.Add(time.Minute)
	from, until, recent = cursor.next(now)
	if !recent || from != now.Add(-time.Minute-5*time.Second-2*time.Minute) || until != now {
		t.Fatal("recent observation stalled behind the failed older window")
	}
	cursor.record(now, from, until, recent, nil)
	from, until, recent = cursor.next(now)
	if recent || from != olderFrom || until != olderUntil {
		t.Fatal("failed older window was skipped")
	}
}

func TestHistoryReportSummarizesPagesAndPreservesLatestNonemptyWindow(t *testing.T) {
	worker := &Supervisor{}
	from := time.Unix(86400, 0).UTC()
	until := from.Add(24 * time.Hour)
	page := HistoryPage{Deals: []mtapi.Deal{{Type: 2}, {Type: 2}, {Type: 0}, {Type: 1000}}}
	worker.recordHistoryObservation(from, until, page, nil, 120*time.Millisecond)
	first := worker.historyReport.Load()
	if *first.Deals != 4 || first.Orders != nil || first.Statistics.CaptureMS != 120 ||
		first.Statistics.OtherDealTypes != 1 || !reflect.DeepEqual(first.Statistics.DealTypeCounts, [][2]int{{0, 1}, {2, 2}}) {
		t.Fatalf("unexpected page summary: %+v", first.Statistics)
	}
	worker.recordHistoryObservation(from.Add(-time.Hour), until.Add(-time.Hour), page, nil, 0)
	worker.recordHistoryObservation(until, until.Add(time.Minute), HistoryPage{Orders: []mtapi.Order{}}, nil, 0)
	if latest := worker.historyReport.Load(); *latest.Deals != 0 || *latest.Orders != 0 {
		t.Fatal("explicit empty order section was lost")
	}
	worker.recordHistoryObservation(until, until.Add(time.Minute), HistoryPage{}, errors.New("test broker error"), 0)
	if worker.historyReport.Load().Deals != nil || worker.nonemptyHistoryReport.Load() != first {
		t.Fatal("failed or empty windows replaced the retained nonempty evidence")
	}
}

func TestRealAssignmentRejectsContestAndPreliminaryKinds(t *testing.T) {
	target := assignment{identity: identity{Server: "Broker-Real", Company: "Broker", AccountMode: "REAL"}}
	capture := Capture{Server: target.Server, Company: target.Company}
	for _, kind := range []uint8{0, 1, 2, 3} {
		capture.Access.Kind = kind
		if capture.matchesAssignment(target) != (kind == mtapi.AccountKindReal) {
			t.Errorf("incorrect REAL identity check for account kind %d", kind)
		}
	}
}

func BenchmarkPoolStatus(b *testing.B) {
	for _, sessions := range []int{1, 10, 25, 50, 100} {
		b.Run(fmt.Sprint(sessions), func(b *testing.B) {
			pool := Pool{}
			view := &poolView{DirectoryAvailable: true}
			for range sessions {
				worker := &Supervisor{status: Status{State: investorUnverified}}
				worker.status.Captures = 100
				view.workers = append(view.workers, worker)
			}
			pool.view.Store(view)
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				if pool.Status().Captures != uint64(100*sessions) {
					b.Fatal("bad account total")
				}
			}
		})
	}
}
