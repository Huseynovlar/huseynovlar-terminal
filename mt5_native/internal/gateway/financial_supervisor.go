package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"sync/atomic"
	"time"
)

func (w *Supervisor) observeFinancial(parent context.Context, target assignment, client financialSession) error {
	return w.publishFinancial(parent, target, client, w.financialVerifier())
}

func (w *Supervisor) publishFinancial(parent context.Context, target assignment, client financialSession, v *verifier) (result error) {
	ctx, cancel := context.WithCancelCause(parent)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		select {
		case <-client.Done():
			cancel(nil)
		case <-ctx.Done():
		}
	}()
	var lane <-chan struct{}
	defer func() {
		cancel(nil)
		<-stopped
		if lane != nil {
			<-lane
		}
		if errors.Is(context.Cause(ctx), errWSSIntegrity) {
			result = errWSSIntegrity
		}
	}()

	binding := client.Binding()
	current := func() (assignment, bool) {
		a, exists := w.desired()
		return a, exists && ctx.Err() == nil && a.identity == target.identity && client.Binding() == binding
	}
	delivery := liveDelivery{backend: w.backend}
	defer delivery.close()
	var latest atomic.Pointer[evidenceRequest]
	var acceptedStamp int64
	lastSuccess := time.Now()
	observed, productionSource := client.(*verifiedSession)
	wssSource, wssOnly := client.(*wssSession)
	var stopObservation func()
	defer func() {
		if stopObservation != nil {
			stopObservation()
		}
	}()
	waitForEvidence := func(problem error) bool {
		if !productionSource && !wssOnly || ctx.Err() != nil ||
			!errors.Is(problem, errVerification) && !errors.Is(problem, errFinancial) {
			return false
		}
		state := investorUnverified
		if errors.Is(problem, errFinancial) {
			state = "FINANCIAL_DATA_UNAVAILABLE"
		}
		if w.Status().State != state {
			latest.Store(nil)
			delivery.close()
			if err := w.sendDiagnostic(ctx, target, state, false); err != nil {
				return false
			}
			w.modifyStatus(func(status *Status) { status.State, status.LastCapture = state, nil })
		}
		timer := time.NewTimer(5 * time.Second)
		defer timer.Stop()
		select {
		case <-timer.C:
			return true
		case <-ctx.Done():
			return false
		}
	}
	for {
		capture, totals, err := client.FinancialAccount(ctx)
		if (productionSource || wssOnly) && stopObservation == nil {
			report := w.brokerReport.Load()
			if report != nil && report.IdentityConsistent && report.InvestorMarker {
				observationCtx, stop := context.WithCancel(ctx)
				done := make(chan struct{})
				go func() {
					defer close(done)
					var transport session = wssSource
					if productionSource {
						transport = observed.session
					}
					w.observeHistory(observationCtx, target, transport)
				}()
				stopObservation = func() {
					stop()
					<-done
				}
			}
		}
		if err != nil {
			if waitForEvidence(err) {
				continue
			}
			return err
		}
		if !capture.matchesAssignment(target) {
			return errIdentity
		}
		if err := requireInvestorMarker(capture.Access); err != nil {
			return err
		}
		body, err := livePayload(capture, totals, target.AccountMode)
		if err == nil && target.WSSAdmission != nil && target.WSSAdmission.Method == trustedReal {
			if len(capture.Positions) != 0 || len(capture.Orders) != 0 || body["margin"] != "0.00" {
				return errFinancial
			}
			body["margin_level"] = nil
		}
		if err != nil {
			if waitForEvidence(err) {
				continue
			}
			return err
		}
		digest, err := financialDigest(body)
		if err != nil {
			return err
		}
		stamp := capture.ObservedAt.UnixMilli()
		evidence := evidenceRequest{identity: target.identity, Company: capture.Company, Binding: binding,
			Scope: liveScope, Digest: digest, CapturedAt: stamp, CredentialClaim: target.CredentialClaim}
		if _, ok := current(); !ok {
			return context.Canceled
		}
		if !productionSource && !wssOnly {
			w.modifyStatus(func(s *Status) { s.Captures++ })
		}
		if stamp > acceptedStamp {
			proof, err := v.permit(ctx, w.cfg.Installation, evidence)
			if err != nil {
				if waitForEvidence(err) {
					continue
				}
				return err
			}
			if _, ok := current(); !ok {
				return context.Canceled
			}
			err = delivery.publish(ctx, target.identity, proof, body, stamp)
			if err == nil {
				active, ok := current()
				if !ok {
					return context.Canceled
				}
				latest.Store(&evidence)
				lastSuccess, acceptedStamp = time.Now(), stamp
				w.modifyStatus(func(s *Status) {
					s.LastCapture, s.State = &capture.ObservedAt, "SYNCING_HISTORY"
					if active.Watermark != nil && *active.Watermark >= capture.ObservedAt.Unix()-120 {
						s.State = "LIVE"
					}
					s.LastSuccess = s.LastCapture
					s.Published++
				})
				if lane == nil && (target.WSSAdmission == nil || target.WSSAdmission.Method != trustedReal ||
					target.WSSAdmission.HistoryReady) {
					if stopObservation != nil {
						stopObservation()
					}
					done := make(chan struct{})
					lane = done
					go func() {
						defer close(done)
						w.deliverHistory(ctx, target, client, v, current, &latest, cancel)
					}()
				}
			} else if errors.Is(err, errFinancial) {
				return err
			}
		}
		if time.Since(lastSuccess) >= heartbeatStale {
			return errReceipt
		}
		if err := waitAccountUpdate(ctx, client, capture.ObservedAt); err != nil {
			return err
		}
	}
}

func (w *Supervisor) deliverHistory(
	ctx context.Context, target assignment, client session, v *verifier,
	current func() (assignment, bool), latest *atomic.Pointer[evidenceRequest], cancel context.CancelCauseFunc,
) {
	floor := w.historyStart(time.Now())
	begin := floor
	completed := begin
	var earliest time.Time
	if target.WSSAdmission != nil {
		if w.cfg.HistoryStart == nil {
			floor = time.Unix(0, 0).UTC()
		}
		begin = time.Unix(target.WSSAdmission.Anchor.From, 0).UTC()
		completed = begin
		if target.HistoryFrom != nil {
			earliest = time.Unix(*target.HistoryFrom, 0).UTC()
			begin = earliest
			completed = earliest
		}
	}
	if target.Watermark != nil {
		completed = maxTime(completed, time.Unix(*target.Watermark, 0).UTC())
	}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	if w.spool == nil {
		w.reportHistoryError(ctx, target, errSpool)
		return
	}
	pending, err := w.spool.load(target.identity)
	if err != nil {
		w.reportHistoryError(ctx, target, err)
		return
	}
	var retry time.Time
	const maxWindow = 24 * time.Hour
	forwardWindow, olderWindow := maxWindow, maxWindow
	preferOlder := false
	var olderRetry time.Time
	interval := time.Minute
	if target.WSSAdmission != nil {
		interval = 5 * time.Second
	}
	allowed := func() bool {
		active, ok := current()
		return ok && !active.Paused
	}
	for {
		if _, ok := current(); !ok {
			return
		}
		now := time.Now().UTC()
		live := latest.Load()
		if allowed() && !now.Before(retry) && live != nil &&
			now.UnixMilli()-live.CapturedAt <= int64(heartbeatStale/time.Millisecond) {
			if pending == nil {
				horizon := now.Truncate(time.Second)
				if target.WSSAdmission != nil {
					horizon = horizon.Add(-5 * time.Second)
				}
				allowOlder := target.WSSAdmission != nil && !now.Before(olderRetry)
				start, end, older := nextHistoryWindow(begin, floor, completed, earliest, horizon,
					forwardWindow, olderWindow, interval, allowOlder, preferOlder)
				if (older || end.Sub(completed) >= interval) && w.stageHistoryAllowed(ctx, allowed) {
					requested := time.Now()
					page, err := CaptureHistory(ctx, client, start, end)
					if wss, ok := client.(*wssSession); ok && err == nil {
						err = wss.confirmHistory(ctx, page)
					}
					w.recordHistoryObservation(start, end, page, err, time.Since(requested))
					if err == nil && allowed() {
						var captured *pendingHistory
						captured, err = w.proveHistory(ctx, v, page, *live)
						if err == nil && allowed() {
							err = w.spool.save(target.identity, captured)
							if err == nil {
								pending = captured
							}
						}
						if err == nil {
							w.modifyStatus(func(s *Status) {
								s.HistoryPages++
								s.HistoryRecords += uint64(len(page.Deals))
							})
						}
					}
					<-w.history
					if err != nil {
						if errors.Is(err, errHistoryUnverified) || errors.Is(err, errWSSIntegrity) {
							cancel(errWSSIntegrity)
							return
						}
						if older {
							if errors.Is(err, errHistoryCapacity) && end.Sub(start) >= 2*time.Second {
								olderWindow = end.Sub(start) / 2
							} else {
								olderRetry = now.Add(time.Minute)
								if allowed() {
									w.modifyStatus(func(s *Status) { s.HistoryErrors++ })
									w.report(ctx, target, "HISTORY_GAP", false)
								}
							}
						} else if errors.Is(err, errHistoryCapacity) && end.Sub(completed) >= 2*interval {
							// Split before obtaining a signature or sending any page.
							forwardWindow = end.Sub(completed) / 2
						} else {
							retry = now.Add(time.Minute)
							if allowed() {
								w.reportHistoryError(ctx, target, err)
							}
						}
					}
				}
			}
			if freshest := latest.Load(); pending != nil && freshest != nil && allowed() {
				input := *freshest
				input.Scope = replayScope
				proof, err := v.permit(ctx, w.cfg.Installation, input)
				if err == nil && allowed() {
					err = pending.replay(ctx, w.backend, target.identity, proof, allowed, w.spool)
					if err == nil {
						var page struct {
							From int64 `json:"window_start"`
						}
						if json.Unmarshal(pending.Pages[len(pending.Pages)-1], &page) == nil {
							start := time.Unix(page.From, 0).UTC()
							preferOlder = earliest.IsZero() || !start.Before(earliest)
							if earliest.IsZero() || start.Before(earliest) {
								earliest = start
								begin = minTime(begin, start)
								olderWindow = min(maxWindow, 2*olderWindow)
							} else {
								forwardWindow = min(maxWindow, 2*forwardWindow)
							}
						}
						completed = maxTime(completed, time.Unix(pending.WindowEnd, 0).UTC())
						pending = nil
						w.modifyStatus(func(s *Status) { s.AcceptedWindows++ })
					}
				}
				if err != nil {
					retry = now.Add(5 * time.Second)
					if errors.Is(err, errSpool) && allowed() {
						w.reportHistoryError(ctx, target, err)
					} else {
						w.modifyStatus(func(s *Status) { s.HistoryErrors++ })
					}
				}
			}
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return
		}
	}
}

func nextHistoryWindow(begin, floor, completed, earliest, horizon time.Time,
	forwardLimit, olderLimit, interval time.Duration, allowOlder, preferOlder bool,
) (from, until time.Time, older bool) {
	from = completed
	if forwardLimit >= 2*time.Minute {
		from = maxTime(begin, completed.Add(-2*time.Minute))
	}
	until = minTime(horizon, from.Add(forwardLimit)).Truncate(time.Second)
	if allowOlder && earliest.After(floor) && horizon.Sub(completed) <= time.Minute &&
		(preferOlder || until.Sub(completed) < interval) {
		return maxTime(floor, earliest.Add(-olderLimit)).Truncate(time.Second), earliest, true
	}
	return from, until, false
}

func (w *Supervisor) reportHistoryError(ctx context.Context, target assignment, err error) {
	w.modifyStatus(func(s *Status) { s.HistoryErrors++ })
	state := "HISTORY_UNAVAILABLE"
	if errors.Is(err, errSpool) {
		state = "SPOOL_FULL"
	}
	w.report(ctx, target, state, false)
}

func (w *Supervisor) stageHistoryAllowed(ctx context.Context, allowed func() bool) bool {
	select {
	case w.history <- struct{}{}:
		if allowed() {
			return true
		}
		<-w.history
	case <-ctx.Done():
	}
	return false
}

func (w *Supervisor) proveHistory(ctx context.Context, v *verifier, page HistoryPage, input evidenceRequest) (*pendingHistory, error) {
	observed := time.Now().UTC()
	input.WindowFrom, input.WindowUntil = page.From.Unix(), page.Until.Unix()
	pages, manifest, err := buildHistoryPayloads(page, observed, input.TrustID != "")
	if err != nil {
		return nil, err
	}
	digest, err := financialDigest(manifest)
	if err != nil {
		return nil, err
	}
	input.Scope, input.Digest, input.CapturedAt = historyScope, digest, observed.UnixMilli()
	token, err := v.permit(ctx, w.cfg.Installation, input)
	if err != nil {
		return nil, err
	}
	encodedManifest, err := canonicalJSON(manifest)
	if err != nil {
		return nil, err
	}
	wirePages := make([]json.RawMessage, len(pages))
	for i, page := range pages {
		wirePages[i] = page
	}
	return &pendingHistory{Connection: input.Connection, Epoch: input.Epoch, WindowEnd: page.Until.Unix(),
		Pages: wirePages, Manifest: encodedManifest, Proof: token}, nil
}

func maxTime(left, right time.Time) time.Time {
	if right.After(left) {
		return right
	}
	return left
}

func minTime(left, right time.Time) time.Time {
	if right.Before(left) {
		return right
	}
	return left
}
