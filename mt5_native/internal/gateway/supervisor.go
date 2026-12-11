package gateway

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/voorz/mtapi"
)

const (
	investorUnverified = "INVESTOR_ACCESS_UNVERIFIED"
	assignmentPoll     = 500 * time.Millisecond
	snapshotInterval   = 2 * time.Second
	heartbeatStale     = 20 * time.Second
	retryMax           = time.Minute
)

var errInvestorMarker = errors.New("broker reply does not demonstrate Investor Mode")

type dialAccount func(context.Context, mtapi.Endpoint, uint64, string, string) (session, error)

type Status struct {
	State           string     `json:"state"`
	Assigned        bool       `json:"assigned"`
	LastCapture     *time.Time `json:"last_capture"`
	Attempts        uint64     `json:"attempts"`
	Captures        uint64     `json:"captures"`
	HistoryPages    uint64     `json:"history_pages"`
	HistoryRecords  uint64     `json:"history_records"`
	HistoryErrors   uint64     `json:"history_errors"`
	DiagnosticMiss  uint64     `json:"diagnostic_failures"`
	Published       uint64     `json:"published_snapshots"`
	AcceptedWindows uint64     `json:"accepted_history_windows"`
}

type Supervisor struct {
	cfg      Configuration
	backend  *backend
	dial     dialAccount
	verifier *verifier
	spool    *historySpool
	assigned atomic.Pointer[assignment]
	dials    chan struct{}
	history  chan struct{}
	mu       sync.Mutex
	status   Status
}

func (w *Supervisor) Status() Status {
	w.mu.Lock()
	defer w.mu.Unlock()
	status := w.status
	if status.LastCapture != nil && time.Since(*status.LastCapture) > heartbeatStale {
		status.State = "STALE"
		status.LastCapture = nil
	}
	return status
}

func (w *Supervisor) modifyStatus(update func(*Status)) {
	w.mu.Lock()
	defer w.mu.Unlock()
	update(&w.status)
}

func (w *Supervisor) desired() (assignment, bool) {
	a := w.assigned.Load()
	if a == nil || !time.Now().Before(a.Expires) {
		return assignment{}, false
	}
	return *a, true
}

type result struct {
	state     string
	permanent bool
	stable    bool
}

// Run owns at most one broker session and one history lane for its slot.
// A new identity cannot start before the previous session has been joined.
func (w *Supervisor) Run(ctx context.Context) {
	ticker := time.NewTicker(assignmentPoll)
	defer ticker.Stop()
	var active identity
	var cancel context.CancelFunc
	var finished <-chan result
	var fenced identity
	var fencedState string
	var attempted string
	var next time.Time
	var failures, endpointCursor int

	for {
		target, present := w.desired()
		if finished != nil && (!present || target.identity != active) {
			cancel()
			<-finished
			finished = nil
			w.modifyStatus(func(s *Status) { s.LastCapture = nil })
		}
		if !present {
			w.modifyStatus(func(s *Status) { s.Assigned, s.State = false, "IDLE" })
		} else if active == fenced && active == target.identity {
			w.modifyStatus(func(s *Status) { s.Assigned, s.State = true, fencedState })
		} else {
			w.modifyStatus(func(s *Status) { s.Assigned = true })
		}
		if present && target.identity != active {
			active = target.identity
			fenced = identity{}
			fencedState = ""
			attempted = ""
			next = time.Now().Add(time.Duration(rand.IntN(1000)) * time.Millisecond)
			failures, endpointCursor = 0, 0
		}
		if ctx.Err() == nil && present && finished == nil && active != fenced && target.Credential != attempted && !time.Now().Before(next) && take(w.dials) {
			attempted = target.Credential
			attemptCtx, stop := context.WithCancel(ctx)
			cancel = stop
			results := make(chan result, 1)
			finished = results
			w.modifyStatus(func(s *Status) {
				s.State = "CONNECTING_BROKER"
				s.LastCapture = nil
				s.Attempts++
			})
			go func(cursor int) { results <- w.attempt(attemptCtx, target, cursor) }(endpointCursor)
		}

		select {
		case <-ctx.Done():
			if finished != nil {
				cancel()
				<-finished
			}
			return
		case outcome := <-finished:
			cancel()
			finished = nil
			w.modifyStatus(func(s *Status) { s.State, s.LastCapture = outcome.state, nil })
			if outcome.permanent {
				fenced = active
				fencedState = outcome.state
			} else {
				if outcome.stable {
					failures = 0
				}
				failures = min(failures+1, 8)
				next = time.Now().Add(backoff(failures))
				endpointCursor = (endpointCursor + 1) % max(1, len(w.cfg.Endpoints[active.Server]))
			}
		case <-ticker.C:
		}
	}
}

func backoff(failures int) time.Duration {
	upper := min(time.Second<<min(failures, 6), retryMax)
	return upper/2 + time.Duration(rand.Int64N(int64(upper/2)))
}

func (w *Supervisor) report(ctx context.Context, target assignment, state string, revoke bool) bool {
	current, ok := w.desired()
	if !ok || current.identity != target.identity || target.CredentialClaim == "" || ctx.Err() != nil {
		return false
	}
	token := signPermit(w.cfg.key, w.cfg.Installation, "diagnostic", target.identity, target.CredentialClaim, time.Now())
	if err := w.backend.diagnostic(ctx, token, state, revoke); err != nil {
		w.modifyStatus(func(s *Status) { s.DiagnosticMiss++ })
		return false
	}
	return true
}

func (w *Supervisor) attempt(ctx context.Context, target assignment, cursor int) result {
	client, state := w.connect(ctx, &target, cursor)
	<-w.dials
	if state != "" {
		if state != "BACKEND_UNAVAILABLE" && ctx.Err() == nil {
			w.report(ctx, target, state, false)
		}
		return result{state: state, permanent: state == "AUTH_FAILED" || state == "BROKER_DISCOVERY_FAILED"}
	}
	defer client.Close()

	started := time.Now()
	var err error
	if source, ok := client.(financialSession); ok && w.financialVerifier() != nil {
		err = w.observeFinancial(ctx, target, source)
	} else {
		err = w.observe(ctx, target, client)
	}
	if ctx.Err() != nil {
		return result{state: "IDLE"}
	}
	if errors.Is(err, errIdentity) {
		w.report(ctx, target, "IDENTITY_MISMATCH", false)
		return result{state: "IDENTITY_MISMATCH", permanent: true}
	}
	if errors.Is(err, errInvestorMarker) {
		revoked := w.report(ctx, target, investorUnverified, true)
		return result{state: investorUnverified, permanent: revoked}
	}
	if errors.Is(err, errVerification) || errors.Is(err, errFinancial) {
		w.modifyStatus(func(s *Status) { s.State, s.LastCapture = investorUnverified, nil })
		w.report(ctx, target, investorUnverified, false)
		return result{state: investorUnverified}
	}
	if err != nil && !errors.Is(err, mtapi.ErrClosed) {
		slog.Warn("native MT5 observation failed", "diagnostic", mtapi.SafeDiagnostic("snapshot", err))
	}
	w.modifyStatus(func(s *Status) { s.State, s.LastCapture = "DISCONNECTED", nil })
	w.report(ctx, target, "DISCONNECTED", false)
	return result{state: "DISCONNECTED", stable: time.Since(started) >= 2*time.Minute}
}

func take(limit chan struct{}) bool {
	select {
	case limit <- struct{}{}:
		return true
	default:
		return false
	}
}

func (w *Supervisor) connect(ctx context.Context, target *assignment, cursor int) (session, string) {
	password, claim, err := w.backend.credential(ctx, target.Credential)
	if err != nil {
		return nil, "BACKEND_UNAVAILABLE"
	}
	target.CredentialClaim = claim
	endpoints := w.cfg.Endpoints[target.Server]
	if len(endpoints) == 0 {
		return nil, "BROKER_DISCOVERY_FAILED"
	}
	login, _ := strconv.ParseUint(target.Login, 10, 64)
	ctx, cancel := context.WithTimeout(ctx, 24*time.Second)
	defer cancel()
	var client session
	for offset := range endpoints {
		endpoint := endpoints[(cursor+offset)%len(endpoints)]
		dialCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		client, err = w.dial(dialCtx, endpoint, login, password, target.Server)
		cancel()
		if err == nil || errors.Is(err, mtapi.ErrLoginRejected) || ctx.Err() != nil {
			break
		}
	}
	password = ""
	if err != nil && ctx.Err() == nil {
		slog.Warn("native MT5 connection failed", "diagnostic", mtapi.SafeDiagnostic("connect", err))
	}
	if errors.Is(err, mtapi.ErrLoginRejected) {
		return nil, "AUTH_FAILED"
	}
	if err != nil {
		return nil, "TERMINAL_CONNECT_FAILED"
	}
	return client, ""
}

func (w *Supervisor) observe(ctx context.Context, target assignment, client session) error {
	ticker := time.NewTicker(snapshotInterval)
	defer ticker.Stop()
	laneCtx, stopHistory := context.WithCancel(ctx)
	var history sync.WaitGroup
	defer func() {
		stopHistory()
		history.Wait()
	}()
	firstCapture := true
	var leaseRefresh time.Time
	for {
		capture, err := captureAccount(ctx, client, target.Server, func(account mtapi.Account) error {
			if account.Server != target.Server || account.Company != target.Company ||
				(account.Access.Kind == mtapi.AccountKindDemo) != (target.AccountMode == "DEMO") {
				return errIdentity
			}
			return requireInvestorMarker(account.Access)
		})
		if err != nil {
			return err
		}
		current, ok := w.desired()
		if !ok || current.identity != target.identity || ctx.Err() != nil {
			return context.Canceled
		}
		w.modifyStatus(func(s *Status) {
			s.Captures++
			s.LastCapture = &capture.ObservedAt
			s.State = investorUnverified
		})
		if time.Since(leaseRefresh) >= directoryPoll {
			if !w.report(ctx, target, investorUnverified, false) {
				return errBackend
			}
			leaseRefresh = time.Now()
		}
		if firstCapture {
			history.Add(1)
			go func() {
				defer history.Done()
				w.observeHistory(laneCtx, target, client)
			}()
			firstCapture = false
		}

		select {
		case <-ticker.C:
		case <-ctx.Done():
			return ctx.Err()
		case <-client.Done():
			return mtapi.ErrClosed
		}
	}
}

func requireInvestorMarker(access mtapi.AccountAccess) error {
	if !access.InvestorMode || access.Flags&0x0008 == 0 || access.PasswordReset {
		return errInvestorMarker
	}
	return nil
}

func (w *Supervisor) observeHistory(ctx context.Context, target assignment, client session) {
	if w.cfg.HistoryStart == nil {
		return
	}
	cursor := w.cfg.HistoryStart.UTC().Truncate(time.Second)
	if target.Watermark != nil {
		overlap := time.Unix(*target.Watermark, 0).UTC().Add(-2 * time.Minute)
		if overlap.After(cursor) {
			cursor = overlap
		}
	}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	var retry time.Time
	for {
		current, ok := w.desired()
		if !ok || current.identity != target.identity || ctx.Err() != nil {
			return
		}
		now := time.Now().UTC().Truncate(time.Second)
		until := cursor.Add(24 * time.Hour)
		if until.After(now) {
			until = now
		}
		if !current.Paused && until.Sub(cursor) >= time.Minute && !now.Before(retry) {
			select {
			case w.history <- struct{}{}:
			case <-ctx.Done():
				return
			case <-client.Done():
				return
			}
			current, ok = w.desired()
			if !ok || current.identity != target.identity || ctx.Err() != nil {
				<-w.history
				return
			}
			if current.Paused {
				<-w.history
				continue
			}
			page, err := CaptureHistory(ctx, client, cursor, until)
			<-w.history
			current, ok = w.desired()
			if !ok || current.identity != target.identity || ctx.Err() != nil {
				return
			}
			if current.Paused {
				continue
			}
			w.modifyStatus(func(s *Status) {
				if err == nil {
					s.HistoryPages++
					s.HistoryRecords += uint64(len(page.Deals))
				} else {
					s.HistoryErrors++
				}
			})
			if err == nil {
				cursor = page.Until
			} else {
				if !errors.Is(err, mtapi.ErrClosed) {
					slog.Warn("native MT5 history observation failed", "diagnostic", mtapi.SafeDiagnostic("history", err))
				}
				retry = now.Add(time.Minute)
			}
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return
		case <-client.Done():
			return
		}
	}
}
