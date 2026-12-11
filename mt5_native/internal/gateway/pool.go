package gateway

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"github.com/voorz/mtapi"
)

const directoryPoll = 5 * time.Second

type Pool struct {
	cfg             Configuration
	backend         *backend
	dial            dialAccount
	verifier        *verifier
	source          *verifiedSource
	spool           *historySpool
	dials           chan struct{}
	history         chan struct{}
	historyByServer map[string]*historyGate
	poll            time.Duration
	view            atomic.Pointer[poolView]
	retired         counters // written only by Run
}

type poolAccount struct {
	worker   *Supervisor
	id       string
	server   string
	stop     context.CancelFunc
	done     chan struct{}
	stopping bool
}

type poolView struct {
	workers            []*Supervisor
	stopping           []*Supervisor
	totals             counters
	Pending            int
	Draining           int
	Blocked            int
	DirectoryAvailable bool
}

type PoolStatus struct {
	MaxSessions        int            `json:"max_sessions"`
	ParallelDials      int            `json:"parallel_dials"`
	DialsInFlight      int            `json:"dials_in_flight"`
	ParallelHistory    int            `json:"parallel_history"`
	HistoryInFlight    int            `json:"history_in_flight"`
	Active             int            `json:"active"`
	Pending            int            `json:"waiting_capacity"`
	Draining           int            `json:"draining"`
	Blocked            int            `json:"blocked"`
	DirectoryAvailable bool           `json:"directory_available"`
	States             map[string]int `json:"states"`
	counters
}

func (s PoolStatus) FinancialReady() bool {
	return s.DirectoryAvailable && s.Active > 0 && s.Pending == 0 && s.Blocked == 0 && s.Draining == 0 &&
		s.States["LIVE"] == s.Active
}

func NewPool(cfg Configuration) (*Pool, error) {
	control, err := newBackend(cfg.Origin, cfg.BackendCAFile)
	if err != nil {
		return nil, err
	}
	source, err := newFinancialSource(cfg)
	if err != nil {
		return nil, err
	}
	var spool *historySpool
	if cfg.HistorySpoolDir != "" {
		spool, err = openHistorySpool(cfg.HistorySpoolDir)
		if err != nil {
			return nil, err
		}
	}
	pool := &Pool{
		cfg: cfg, backend: control, poll: directoryPoll, spool: spool, source: source,
		dials: make(chan struct{}, cfg.ParallelDials), history: make(chan struct{}, cfg.ParallelHistory),
		dial: func(ctx context.Context, endpoint mtapi.Endpoint, login uint64, password, server string) (session, error) {
			return endpoint.DialAccountWithTrace(ctx, login, password, server)
		},
	}
	if source != nil {
		pool.verifier = &verifier{key: source.key, request: source.proof}
	}
	return pool, nil
}

func (p *Pool) Status() PoolStatus {
	status := PoolStatus{
		MaxSessions: p.cfg.MaxSessions, States: make(map[string]int),
		ParallelDials: cap(p.dials), DialsInFlight: len(p.dials),
		ParallelHistory: cap(p.history), HistoryInFlight: len(p.history),
	}
	view := p.view.Load()
	if view == nil {
		return status
	}
	status.Pending, status.Draining, status.DirectoryAvailable = view.Pending, view.Draining, view.DirectoryAvailable
	status.Blocked = view.Blocked
	status.Active = len(view.workers)
	status.counters = view.totals
	for _, worker := range view.workers {
		current := worker.Status()
		status.States[current.State]++
		status.counters.add(current.counters)
	}
	for _, worker := range view.stopping {
		status.counters.add(worker.Status().counters)
	}
	return status
}

// Run polls the existing Stage 7 directory. Each active account has one
// independently cancellable supervisor. A draining account holds its capacity
// until its WSS session and history lane have both exited.
func (p *Pool) Run(ctx context.Context) {
	discoveryCtx, stopDiscovery := context.WithCancel(ctx)
	if len(p.cfg.DirectoryTLS) != 0 {
		done := make(chan struct{})
		go func() {
			defer close(done)
			p.refreshDirectory(discoveryCtx)
		}()
		defer func() {
			stopDiscovery()
			<-done
		}()
	} else {
		defer stopDiscovery()
	}
	ticker := time.NewTicker(p.poll)
	defer ticker.Stop()
	accounts := make(map[string]*poolAccount)
	var lastDiagnostic time.Time
	defer func() {
		for _, account := range accounts {
			account.stop()
		}
		for _, account := range accounts {
			<-account.done
			p.retired.add(account.worker.Status().counters)
		}
		clear(p.historyByServer)
		p.view.Store(&poolView{totals: p.retired})
		p.backend.client.CloseIdleConnections()
		if p.cfg.DiagnosticsDir != "" {
			_ = os.Remove(filepath.Join(p.cfg.DiagnosticsDir, reportName))
		}
	}()
	selected := make(map[string]bool, len(p.cfg.ConnectionIDs))
	for _, id := range p.cfg.ConnectionIDs {
		selected[id] = true
	}
	for ctx.Err() == nil {
		rows, err := p.backend.directory(ctx, p.cfg.ReaderPath)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			for _, account := range accounts {
				// Keep the supervisor so that a transient API failure cannot
				// clear a terminal authentication fence for the same epoch.
				account.worker.assigned.Store(nil)
			}
			p.publishView(accounts, 0, 0, false)
		} else {
			pending, blocked, wait := p.reconcile(ctx, rows, selected, accounts)
			p.publishView(accounts, pending, blocked, true)
			if wait != nil {
				id := wait.identity(newUUID())
				_ = p.backend.capacity(ctx, signPermit(p.cfg.key, p.cfg.Installation, "capacity", id, "", time.Now()))
			}
		}
		select {
		case <-ticker.C:
			if p.cfg.DiagnosticsDir != "" && time.Since(lastDiagnostic) >= diagnosticInterval {
				lastDiagnostic = time.Now()
				if err := p.persistDiagnostics(lastDiagnostic, accounts); err != nil {
					slog.Warn("native account diagnostic export unavailable")
				}
			}
		case <-ctx.Done():
			return
		}
	}
}

func (p *Pool) publishView(accounts map[string]*poolAccount, pending, blocked int, available bool) {
	view := &poolView{Pending: pending, Blocked: blocked, DirectoryAvailable: available, totals: p.retired}
	for _, account := range accounts {
		if account.stopping {
			view.Draining++
			view.stopping = append(view.stopping, account.worker)
		} else {
			view.workers = append(view.workers, account.worker)
		}
	}
	p.view.Store(view)
}

func (p *Pool) reconcile(ctx context.Context, rows []directoryRow, selected map[string]bool, accounts map[string]*poolAccount) (int, int, *directoryRow) {
	running := make(map[string]directoryRow)
	seen := make(map[string]bool, len(rows))
	blocked := make(map[string]bool)
	for _, row := range rows {
		if seen[row.Connection] {
			// A connection id with two representations cannot be assigned.
			delete(running, row.Connection)
			delete(blocked, row.Connection)
		} else if row.configured() && (len(selected) == 0 || selected[row.Connection]) {
			if !row.allowedEndpoints(p.cfg) || row.Actual == "AUTH_FAILED" || row.Actual == "BROKER_AUTH_FAILED" ||
				row.Actual == "IDENTITY_MISMATCH" {
				// Stage 7 persists the diagnosis and resets it on an operator's
				// new epoch. Release capacity without retrying after a restart.
				blocked[row.Connection] = true
			} else {
				running[row.Connection] = row
			}
		}
		seen[row.Connection] = true
	}

	for id, account := range accounts {
		if _, ok := running[id]; !ok && !account.stopping {
			account.stopping = true
			account.stop()
		}
		select {
		case <-account.done:
			p.retired.add(account.worker.Status().counters)
			delete(accounts, id)
		default:
		}
	}

	now := time.Now()
	var waiting *directoryRow
	pending := 0
	// Preserve the backend directory ordering when admitting waiting accounts.
	for _, candidate := range rows {
		row, ok := running[candidate.Connection]
		if !ok {
			continue
		}
		account := accounts[row.Connection]
		if account == nil && len(accounts) < p.cfg.MaxSessions {
			account = p.startAccount(ctx, row.Server)
			accounts[row.Connection] = account
		}
		if account == nil || account.stopping {
			pending++
			if waiting == nil && account == nil && row.Actual != "WAITING_CAPACITY" {
				waiting = &row
			}
			continue
		}
		id := row.identity(account.id)
		account.worker.assigned.Store(&assignment{
			identity: id, Expires: now.Add(20 * time.Second), Paused: row.Paused,
			HistoryFrom: row.HistoryFrom, Watermark: row.Watermark, HistoryExportRequested: row.HistoryExportRequested,
			WSSAdmission: row.WSSAdmission,
			Endpoints:    row.Endpoints,
			Credential:   signPermit(p.cfg.key, p.cfg.Installation, "credential", id, "", now),
		})
	}
	// Keep a gate until its last active or draining worker exits.
	occupied := make(map[string]bool, len(accounts))
	for _, account := range accounts {
		occupied[account.server] = true
	}
	for server := range p.historyByServer {
		if !occupied[server] {
			delete(p.historyByServer, server)
		}
	}
	return pending, len(blocked), waiting
}

func (p *Pool) startAccount(ctx context.Context, server string) *poolAccount {
	ctx, cancel := context.WithCancel(ctx)
	if p.historyByServer == nil {
		p.historyByServer = make(map[string]*historyGate)
	}
	gate := p.historyByServer[server]
	if gate == nil {
		gate = &historyGate{active: make(chan struct{}, 1)}
		p.historyByServer[server] = gate
	}
	worker := &Supervisor{
		cfg: p.cfg, backend: p.backend, dial: p.dial, dials: p.dials, history: p.history, verifier: p.verifier,
		source: p.source, spool: p.spool, historyGate: gate,
		status: Status{State: "IDLE"},
	}
	account := &poolAccount{worker: worker, id: newUUID(), server: server, stop: cancel, done: make(chan struct{})}
	go func() {
		defer close(account.done)
		worker.Run(ctx)
	}()
	return account
}
