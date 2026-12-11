package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"sync/atomic"
	"time"

	"github.com/voorz/mtapi"
)

func (w *Supervisor) observeFinancial(parent context.Context, target assignment, client financialSession) error {
	ctx, cancel := context.WithCancel(parent)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		select {
		case <-client.Done():
			cancel()
		case <-ctx.Done():
		}
	}()
	var lane <-chan struct{}
	defer func() {
		cancel()
		<-stopped
		if lane != nil {
			<-lane
		}
	}()

	binding := client.Binding()
	current := func() (assignment, bool) {
		a, exists := w.desired()
		return a, exists && ctx.Err() == nil && a.identity == target.identity && client.Binding() == binding
	}
	v := w.financialVerifier()
	delivery := liveDelivery{backend: w.backend}
	defer delivery.close()
	ticker := time.NewTicker(snapshotInterval)
	defer ticker.Stop()
	var latest atomic.Pointer[evidenceRequest]
	var acceptedStamp int64
	lastSuccess := time.Now()
	for {
		capture, totals, err := client.FinancialAccount(ctx)
		if err != nil {
			return err
		}
		if capture.Server != target.Server || capture.Company != target.Company {
			return errIdentity
		}
		if err := requireInvestorMarker(capture.Access); err != nil {
			return err
		}
		if (capture.Access.Kind == mtapi.AccountKindDemo) != (target.AccountMode == "DEMO") {
			return errIdentity
		}
		body, err := livePayload(capture, totals, target.AccountMode)
		if err != nil {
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
		w.modifyStatus(func(s *Status) { s.Captures++ })
		if stamp > acceptedStamp {
			proof, err := v.permit(ctx, w.cfg.Installation, evidence)
			if err != nil {
				return err
			}
			if _, ok := current(); !ok {
				return context.Canceled
			}
			err = delivery.publish(ctx, target.identity, proof, body, stamp)
			if err == nil {
				if _, ok := current(); !ok {
					return context.Canceled
				}
				latest.Store(&evidence)
				lastSuccess, acceptedStamp = time.Now(), stamp
				w.modifyStatus(func(s *Status) {
					s.LastCapture, s.State = &capture.ObservedAt, "LIVE"
					s.Published++
				})
				if lane == nil && w.cfg.HistoryStart != nil {
					done := make(chan struct{})
					lane = done
					go func() {
						defer close(done)
						w.deliverHistory(ctx, target, client, v, current, &latest)
					}()
				}
			} else if errors.Is(err, errFinancial) {
				return err
			}
		}
		if time.Since(lastSuccess) >= heartbeatStale {
			return errReceipt
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return mtapi.ErrClosed
		}
	}
}

func (w *Supervisor) deliverHistory(
	ctx context.Context, target assignment, client session, v *verifier,
	current func() (assignment, bool), latest *atomic.Pointer[evidenceRequest],
) {
	begin := w.cfg.HistoryStart.UTC().Truncate(time.Second)
	completed := begin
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
	wasCaughtUp := target.Watermark != nil
	var retry time.Time
	window := 24 * time.Hour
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
				start := completed
				if wasCaughtUp {
					start = maxTime(begin, completed.Add(-2*time.Minute))
				}
				horizon := now.Truncate(time.Second)
				end := start.Add(window).Truncate(time.Second)
				if horizon.Before(end) {
					end = horizon
				}
				if end.Sub(completed) >= time.Minute && w.stageHistoryAllowed(ctx, allowed) {
					page, err := CaptureHistory(ctx, client, start, end)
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
						if errors.Is(err, errHistoryCapacity) && end.Sub(completed) >= 2*time.Minute {
							// Split before obtaining a signature or sending any page.
							window = completed.Sub(start) + end.Sub(completed)/2
						} else {
							retry = now.Add(time.Minute)
							if allowed() {
								w.reportHistoryError(ctx, target, err)
							}
						}
					}
				}
			}
			if pending != nil && allowed() {
				input := *latest.Load()
				input.Scope = replayScope
				proof, err := v.permit(ctx, w.cfg.Installation, input)
				if err == nil && allowed() {
					err = pending.replay(ctx, w.backend, target.identity, proof, allowed, w.spool)
					if err == nil {
						completed = maxTime(completed, time.Unix(pending.WindowEnd, 0).UTC())
						wasCaughtUp, pending = now.Sub(completed) < time.Minute, nil
						w.modifyStatus(func(s *Status) { s.AcceptedWindows++ })
						window = 24 * time.Hour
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
	pages, manifest, err := historyPayloads(page, observed)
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
