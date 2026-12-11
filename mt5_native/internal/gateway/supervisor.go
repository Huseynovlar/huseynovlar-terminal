package gateway

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"net"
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
	State       string     `json:"state"`
	Assigned    bool       `json:"assigned"`
	LastCapture *time.Time `json:"last_capture"`
	counters
}

type counters struct {
	Attempts               uint64     `json:"attempts"`
	SuccessfulConnections  uint64     `json:"successful_connections"`
	AuthenticationFailures uint64     `json:"authentication_failures"`
	Reconnects             uint64     `json:"reconnects"`
	LeaseConflicts         uint64     `json:"lease_conflicts"`
	CredentialFailures     uint64     `json:"credential_failures"`
	Captures               uint64     `json:"captures"`
	HistoryPages           uint64     `json:"history_pages"`
	HistoryRecords         uint64     `json:"history_records"`
	HistoryErrors          uint64     `json:"history_errors"`
	DiagnosticMiss         uint64     `json:"diagnostic_failures"`
	Published              uint64     `json:"published_snapshots"`
	AcceptedWindows        uint64     `json:"accepted_history_windows"`
	SessionSeconds         float64    `json:"session_uptime_seconds"`
	LastSuccess            *time.Time `json:"last_successful_capture"`
}

func (c *counters) add(other counters) {
	c.Attempts += other.Attempts
	c.SuccessfulConnections += other.SuccessfulConnections
	c.AuthenticationFailures += other.AuthenticationFailures
	c.Reconnects += other.Reconnects
	c.LeaseConflicts += other.LeaseConflicts
	c.CredentialFailures += other.CredentialFailures
	c.Captures += other.Captures
	c.HistoryPages += other.HistoryPages
	c.HistoryRecords += other.HistoryRecords
	c.HistoryErrors += other.HistoryErrors
	c.DiagnosticMiss += other.DiagnosticMiss
	c.Published += other.Published
	c.AcceptedWindows += other.AcceptedWindows
	c.SessionSeconds += other.SessionSeconds
	if other.LastSuccess != nil && (c.LastSuccess == nil || other.LastSuccess.After(*c.LastSuccess)) {
		c.LastSuccess = other.LastSuccess
	}
}

type Supervisor struct {
	cfg                   Configuration
	backend               *backend
	dial                  dialAccount
	verifier              *verifier
	source                *verifiedSource
	spool                 *historySpool
	assigned              atomic.Pointer[assignment]
	sample                atomic.Pointer[diagnosticSample]
	brokerReport          atomic.Pointer[sessionObservation]
	historyReport         atomic.Pointer[historyObservation]
	nonemptyHistoryReport atomic.Pointer[historyObservation]
	dials                 chan struct{}
	history               chan struct{}
	historyGate           *historyGate
	mu                    sync.Mutex
	status                Status
	started               time.Time
}

func (w *Supervisor) Status() Status {
	w.mu.Lock()
	defer w.mu.Unlock()
	status := w.status
	if !w.started.IsZero() {
		status.SessionSeconds += time.Since(w.started).Seconds()
	}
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
				if s.SuccessfulConnections != 0 {
					s.Reconnects++
				}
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
				endpointCursor = (endpointCursor + 1) % max(1, len(w.endpoints(target)))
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
	return w.sendDiagnostic(ctx, target, state, revoke) == nil
}

func (w *Supervisor) sendDiagnostic(ctx context.Context, target assignment, state string, revoke bool) error {
	current, ok := w.desired()
	if !ok || current.identity != target.identity || target.CredentialClaim == "" || ctx.Err() != nil {
		return context.Canceled
	}
	token := signPermit(w.cfg.key, w.cfg.Installation, "diagnostic", target.identity, target.CredentialClaim, time.Now())
	err := w.backend.diagnostic(ctx, token, state, revoke)
	if err != nil {
		w.modifyStatus(func(s *Status) { s.DiagnosticMiss++ })
	}
	return err
}

func (w *Supervisor) renewLease(ctx context.Context, target assignment) error {
	ticker := time.NewTicker(directoryPoll)
	defer ticker.Stop()
	for {
		current, ok := w.desired()
		if !ok || current.identity != target.identity {
			return context.Canceled
		}
		token := signPermit(w.cfg.key, w.cfg.Installation, "heartbeat", target.identity, target.CredentialClaim, time.Now())
		if err := w.backend.heartbeat(ctx, token); err != nil {
			w.modifyStatus(func(s *Status) { s.DiagnosticMiss++ })
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func (w *Supervisor) attempt(ctx context.Context, target assignment, cursor int) result {
	client, state := w.connect(ctx, &target, cursor)
	<-w.dials
	if state != "" {
		if target.CredentialClaim != "" && ctx.Err() == nil {
			w.report(ctx, target, state, false)
		}
		return result{state: state, permanent: state == "BROKER_AUTH_FAILED" || state == "BROKER_DISCOVERY_FAILED"}
	}
	defer client.Close()
	defer w.sample.Store(nil)
	defer w.brokerReport.Store(nil)
	defer w.historyReport.Store(nil)
	defer w.nonemptyHistoryReport.Store(nil)

	started := time.Now()
	w.mu.Lock()
	w.started = started
	w.status.SuccessfulConnections++
	w.status.State = "VERIFYING_INVESTOR_ACCESS"
	w.mu.Unlock()
	defer func() {
		w.mu.Lock()
		w.status.SessionSeconds += time.Since(w.started).Seconds()
		w.started = time.Time{}
		w.mu.Unlock()
	}()
	sessionCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func(transport session) {
		defer close(done)
		w.publishSessionReports(sessionCtx, target, transport)
	}(client)
	heartbeat := make(chan error, 1)
	go func() {
		heartbeat <- w.renewLease(sessionCtx, target)
		cancel()
	}()
	token := signPermit(w.cfg.key, w.cfg.Installation, "progress", target.identity, target.CredentialClaim, time.Now())
	err := w.backend.verifyProgress(sessionCtx, token)
	if err == nil {
		switch {
		case target.WSSAdmission != nil || len(w.cfg.wssKey) != 0:
			err = w.observeWSS(sessionCtx, target, client)
		case w.source != nil:
			err = w.observeFinancial(sessionCtx, target, w.source.bind(client, w, target))
		default:
			if source, ok := client.(financialSession); ok && w.financialVerifier() != nil {
				err = w.observeFinancial(sessionCtx, target, source)
			} else {
				err = w.observe(sessionCtx, target, client)
			}
		}
	}
	cancel()
	<-done
	if w.brokerReport.Load() != nil && ctx.Err() == nil {
		w.publishSessionReport(ctx, target)
	}
	leaseErr := <-heartbeat
	if ctx.Err() != nil {
		return result{state: "IDLE"}
	}
	if errors.Is(err, errWSSIntegrity) {
		w.report(ctx, target, "INTEGRITY_FAILURE", false)
		return result{state: "INTEGRITY_FAILURE"}
	}
	var response backendStatusError
	if leaseErr != nil && !errors.Is(leaseErr, context.Canceled) {
		return result{state: backendFailure(leaseErr, false)}
	}
	if errors.As(err, &response) || errors.Is(err, errBackend) {
		return result{state: backendFailure(err, false)}
	}
	if errors.Is(err, errIdentity) {
		w.report(ctx, target, "IDENTITY_MISMATCH", false)
		return result{state: "IDENTITY_MISMATCH", permanent: true}
	}
	if errors.Is(err, errInvestorMarker) {
		if target.Approved || target.WSSAdmission != nil && target.WSSAdmission.Method == trustedReal {
			w.report(ctx, target, "INTEGRITY_FAILURE", false)
			return result{state: "INTEGRITY_FAILURE"}
		}
		revoked := w.report(ctx, target, investorUnverified, true)
		return result{state: investorUnverified, permanent: revoked}
	}
	if errors.Is(err, errVerification) {
		w.modifyStatus(func(s *Status) { s.State, s.LastCapture = investorUnverified, nil })
		w.report(ctx, target, investorUnverified, false)
		return result{state: investorUnverified}
	}
	if errors.Is(err, errFinancial) || errors.Is(err, errReceipt) {
		w.report(ctx, target, "FINANCIAL_DATA_UNAVAILABLE", false)
		return result{state: "FINANCIAL_DATA_UNAVAILABLE"}
	}
	if err != nil && !errors.Is(err, mtapi.ErrClosed) {
		slog.Warn("native MT5 observation failed", "diagnostic", mtapi.SafeDiagnostic("snapshot", err))
	}
	state = brokerFailure(err)
	w.report(ctx, target, state, false)
	return result{state: state, stable: time.Since(started) >= 2*time.Minute}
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
	endpoints := w.endpoints(*target)
	if p := target.WSSAdmission; p != nil && p.Method == trustedReal &&
		!p.validPilot(target.AccountMode, target.Endpoints, w.cfg) {
		return nil, "BROKER_DISCOVERY_FAILED"
	}
	if len(endpoints) == 0 {
		return nil, "BROKER_DISCOVERY_FAILED"
	}
	password, claim, err := w.backend.credential(ctx, target.Credential)
	if err != nil {
		state := backendFailure(err, true)
		w.modifyStatus(func(s *Status) {
			switch state {
			case "LEASE_HELD":
				s.LeaseConflicts++
			case "CREDENTIAL_UNAVAILABLE", "AUTHORIZATION_REJECTED":
				s.CredentialFailures++
			}
		})
		return nil, state
	}
	target.CredentialClaim = claim
	w.modifyStatus(func(s *Status) { s.State = "AUTHENTICATING" })
	login, _ := strconv.ParseUint(target.Login, 10, 64)
	ctx, cancel := context.WithTimeout(ctx, 24*time.Second)
	defer cancel()
	var client session
	for offset := range endpoints {
		endpoint := endpoints[(cursor+offset)%len(endpoints)]
		dialCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		client, err = w.dial(dialCtx, endpoint, login, password, target.Server)
		if err != nil && !errors.Is(err, mtapi.ErrLoginRejected) && errors.Is(dialCtx.Err(), context.DeadlineExceeded) {
			err = context.DeadlineExceeded
		}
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
		w.modifyStatus(func(s *Status) { s.AuthenticationFailures++ })
		return nil, "BROKER_AUTH_FAILED"
	}
	if err != nil {
		return nil, brokerFailure(err)
	}
	return client, ""
}

func (w *Supervisor) endpoints(target assignment) []mtapi.Endpoint {
	if target.Endpoints != nil {
		return target.Endpoints
	}
	return w.cfg.Endpoints[target.Server]
}

func brokerFailure(err error) string {
	var transport net.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, mtapi.ErrTimeout),
		errors.As(err, &transport) && transport.Timeout():
		return "BROKER_TIMEOUT"
	case err == nil, errors.Is(err, mtapi.ErrClosed), errors.Is(err, mtapi.ErrConnection):
		return "BROKER_DISCONNECTED"
	default:
		return "PROTOCOL_ERROR"
	}
}

func (w *Supervisor) observe(ctx context.Context, target assignment, client session) error {
	laneCtx, stopHistory := context.WithCancel(ctx)
	var history sync.WaitGroup
	defer func() {
		stopHistory()
		history.Wait()
	}()
	firstCapture := true
	var balance, credit float64
	var lastDiagnostic time.Time
	state := investorUnverified
	if len(w.cfg.wssKey) != 0 {
		state = "DIAGNOSTIC_OBSERVATION"
	}
	for {
		capture, _, err := readAccount(ctx, client)
		if err != nil {
			return err
		}
		accountRTT := time.Since(capture.ObservedAt)
		consistent := capture.matchesAssignment(target)
		marker := requireInvestorMarker(capture.Access) == nil
		if !consistent || !marker {
			w.recordSessionObservation(client, capture, consistent, marker, accountRTT, false, "")
			if !consistent {
				return errIdentity
			}
			return errInvestorMarker
		}
		current, ok := w.desired()
		if !ok || current.identity != target.identity || ctx.Err() != nil {
			return context.Canceled
		}
		w.modifyStatus(func(s *Status) {
			s.Captures++
			s.LastCapture = &capture.ObservedAt
			s.LastSuccess = s.LastCapture
			s.State = state
		})
		if firstCapture {
			if err := w.sendDiagnostic(ctx, target, state, false); err != nil {
				return err
			}
			history.Add(1)
			go func() {
				defer history.Done()
				w.observeHistory(laneCtx, target, client)
			}()
		}
		capture.Positions, capture.Orders, err = client.PositionSnapshot(ctx)
		if firstCapture || time.Since(lastDiagnostic) >= diagnosticInterval {
			lastDiagnostic = time.Now()
			w.recordSessionObservation(client, capture, true, true, accountRTT, err == nil, "")
			if source, ok := client.(diagnosticWire); ok && w.cfg.DiagnosticsDir != "" && err == nil {
				trace := source.AccountTrace()
				w.sample.Store(&diagnosticSample{
					CapturedAt: capture.ObservedAt, Account: capture.Observation,
					LoginReplyBytes: capture.LoginReply.Bytes, ServerBuild: capture.ServerBuild, Kind: capture.Access.Kind,
					CurrencyDigits: capture.CurrencyDigits, Positions: len(capture.Positions), Orders: len(capture.Orders),
					BalanceChanged: !firstCapture && capture.Balance != balance,
					CreditChanged:  !firstCapture && capture.Credit != credit, Wire: source.WireCounters(),
					Startup: trace.Startup[:min(10, len(trace.Startup))], Frames: trace.Recent[max(0, len(trace.Recent)-12):],
					CaptureMilliseconds: float64(time.Since(capture.ObservedAt).Microseconds()) / 1000,
				})
				balance, credit = capture.Balance, capture.Credit
			}
		}
		firstCapture = false

		if err := waitAccountUpdate(ctx, client, capture.ObservedAt); err != nil {
			return err
		}
	}
}

func waitAccountUpdate(ctx context.Context, client session, observedAt time.Time) error {
	var notifications <-chan struct{}
	if source, ok := client.(accountPush); ok {
		notifications = source.AccountChanges()
	}
	timer := time.NewTimer(snapshotInterval)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-notifications:
		timer.Stop()
	case <-ctx.Done():
		return ctx.Err()
	case <-client.Done():
		return mtapi.ErrClosed
	}
	delay := 250*time.Millisecond - time.Since(observedAt)
	if delay <= 0 {
		return ctx.Err()
	}
	debounce := time.NewTimer(delay)
	defer debounce.Stop()
	select {
	case <-debounce.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-client.Done():
		return mtapi.ErrClosed
	}
}

func requireInvestorMarker(access mtapi.AccountAccess) error {
	if !access.InvestorMode || access.Flags&0x0008 == 0 || access.PasswordReset {
		return errInvestorMarker
	}
	return nil
}

func (w *Supervisor) observeHistory(ctx context.Context, target assignment, client session) {
	start := w.historyStart(time.Now())
	if target.Watermark != nil {
		start = maxTime(start, time.Unix(*target.Watermark, 0).UTC().Add(-2*time.Minute))
	}
	cursor := observationCursor{start: start}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		current, ok := w.desired()
		if !ok || current.identity != target.identity || ctx.Err() != nil {
			return
		}
		now := time.Now().UTC().Truncate(time.Second)
		from, until, recent := cursor.next(now)
		if !current.Paused && from.Before(until) {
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
			requested := time.Now()
			page, err := CaptureHistory(ctx, client, from, until)
			elapsed := time.Since(requested)
			<-w.history
			current, ok = w.desired()
			if !ok || current.identity != target.identity || ctx.Err() != nil {
				return
			}
			if current.Paused {
				continue
			}
			w.recordHistoryObservation(from, until, page, err, elapsed)
			w.modifyStatus(func(s *Status) {
				if err == nil {
					s.HistoryPages++
					s.HistoryRecords += uint64(len(page.Deals))
				} else {
					s.HistoryErrors++
				}
			})
			cursor.record(now, from, until, recent, err)
			if err != nil && !errors.Is(err, mtapi.ErrClosed) {
				slog.Warn("native MT5 history observation failed", "diagnostic", mtapi.SafeDiagnostic("history", err))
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

// observationCursor schedules read-only sampling. Backend receipts alone define
// verified coverage, so the observation ranges are never used for publication.
type observationCursor struct {
	start, tip, backfill    time.Time
	retryTip, retryBackfill time.Time
}

func (c observationCursor) next(now time.Time) (from, until time.Time, recent bool) {
	const window, overlap = 24 * time.Hour, 2 * time.Minute
	if !now.Before(c.retryTip) {
		if c.tip.IsZero() && now.After(c.start) {
			return maxTime(c.start, now.Add(-window)), now, true
		}
		if !c.tip.IsZero() && now.Sub(c.tip) >= time.Minute {
			from = maxTime(c.start, c.tip.Add(-overlap))
			until = now
			if end := from.Add(window); end.Before(until) {
				until = end
			}
			return from, until, true
		}
	}
	if c.backfill.After(c.start) && !now.Before(c.retryBackfill) {
		until = c.backfill.Add(overlap)
		if until.After(c.tip) {
			until = c.tip
		}
		return maxTime(c.start, until.Add(-window)), until, false
	}
	return time.Time{}, time.Time{}, false
}

func (c *observationCursor) record(now, from, until time.Time, recent bool, err error) {
	if recent {
		if err != nil {
			c.retryTip = now.Add(time.Minute)
			return
		}
		if c.tip.IsZero() {
			c.backfill = from
		}
		c.tip = until
		return
	}
	if err != nil {
		c.retryBackfill = now.Add(time.Minute)
		return
	}
	c.backfill = from
}
