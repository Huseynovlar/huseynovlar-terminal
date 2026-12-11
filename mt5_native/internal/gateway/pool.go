package gateway

import (
	"context"
	"sync/atomic"
	"time"

	"github.com/voorz/mtapi"
)

const directoryPoll = 5 * time.Second

type Pool struct {
	cfg      Configuration
	backend  *backend
	dial     dialAccount
	verifier *verifier
	spool    *historySpool
	dials    chan struct{}
	history  chan struct{}
	poll     time.Duration
	view     atomic.Pointer[poolView]
}

type poolAccount struct {
	worker   *Supervisor
	id       string
	stop     context.CancelFunc
	done     chan struct{}
	stopping bool
}

type poolView struct {
	workers            []*Supervisor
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
	Attempts           uint64         `json:"attempts"`
	Captures           uint64         `json:"captures"`
	HistoryPages       uint64         `json:"history_pages"`
	HistoryRecords     uint64         `json:"history_records"`
	HistoryErrors      uint64         `json:"history_errors"`
	DiagnosticMiss     uint64         `json:"diagnostic_failures"`
	Published          uint64         `json:"published_snapshots"`
	AcceptedWindows    uint64         `json:"accepted_history_windows"`
}

func NewPool(cfg Configuration) (*Pool, error) {
	control, err := newBackend(cfg.Origin, cfg.BackendCAFile)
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
	return &Pool{
		cfg: cfg, backend: control, poll: directoryPoll, spool: spool,
		dials: make(chan struct{}, cfg.ParallelDials), history: make(chan struct{}, cfg.ParallelHistory),
		dial: func(ctx context.Context, endpoint mtapi.Endpoint, login uint64, password, server string) (session, error) {
			return endpoint.DialAccount(ctx, login, password, server)
		},
	}, nil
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
	for _, worker := range view.workers {
		current := worker.Status()
		status.States[current.State]++
		status.Attempts += current.Attempts
		status.Captures += current.Captures
		status.HistoryPages += current.HistoryPages
		status.HistoryRecords += current.HistoryRecords
		status.HistoryErrors += current.HistoryErrors
		status.DiagnosticMiss += current.DiagnosticMiss
		status.Published += current.Published
		status.AcceptedWindows += current.AcceptedWindows
	}
	return status
}

// Run polls the existing Stage 7 directory. Each active account has one
// independently cancellable supervisor. A draining account holds its capacity
// until its WSS session and history lane have both exited.
func (p *Pool) Run(ctx context.Context) {
	ticker := time.NewTicker(p.poll)
	defer ticker.Stop()
	accounts := make(map[string]*poolAccount)
	defer func() {
		for _, account := range accounts {
			account.stop()
		}
		for _, account := range accounts {
			<-account.done
		}
		p.view.Store(nil)
		p.backend.client.CloseIdleConnections()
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
		case <-ctx.Done():
			return
		}
	}
}

func (p *Pool) publishView(accounts map[string]*poolAccount, pending, blocked int, available bool) {
	view := &poolView{Pending: pending, Blocked: blocked, DirectoryAvailable: available}
	for _, account := range accounts {
		if account.stopping {
			view.Draining++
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
			if row.Actual == "AUTH_FAILED" || row.Actual == "IDENTITY_MISMATCH" {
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
			account = p.startAccount(ctx)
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
			identity: id, Expires: now.Add(20 * time.Second), Paused: row.Paused, Watermark: row.Watermark,
			Credential: signPermit(p.cfg.key, p.cfg.Installation, "credential", id, "", now),
		})
	}
	return pending, len(blocked), waiting
}

func (p *Pool) startAccount(ctx context.Context) *poolAccount {
	ctx, cancel := context.WithCancel(ctx)
	worker := &Supervisor{
		cfg: p.cfg, backend: p.backend, dial: p.dial, dials: p.dials, history: p.history, verifier: p.verifier, spool: p.spool,
		status: Status{State: "IDLE"},
	}
	account := &poolAccount{worker: worker, id: newUUID(), stop: cancel, done: make(chan struct{})}
	go func() {
		defer close(account.done)
		worker.Run(ctx)
	}()
	return account
}
