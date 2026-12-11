package gateway

import (
	"cmp"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"slices"
	"strconv"
	"time"

	"github.com/voorz/mtapi"
)

const wssObservationScope = "wss-observation"
const trustedDemo = "TRUSTED_DEMO"
const trustedReal = "TRUSTED_REAL_PILOT"

var (
	errWSSIntegrity      = errors.New("the WSS account binding or accepted profile changed")
	errHistoryUnverified = errors.New("sequential WSS history captures differ")
)

type historyAnchor struct {
	From   int64  `json:"from"`
	Until  int64  `json:"until"`
	Count  int    `json:"count"`
	Digest string `json:"digest"`
}

type admittedSymbol struct {
	Symbol            string            `json:"symbol"`
	CalcMode          int               `json:"calc_mode"`
	ContractSize      string            `json:"contract_size"`
	InitialMargin     string            `json:"initial_margin"`
	MaintenanceMargin string            `json:"maintenance_margin"`
	HedgedMargin      string            `json:"hedged_margin"`
	MarginCurrency    string            `json:"margin_currency"`
	MarginRates       map[string]string `json:"margin_rates"`
	MaintenanceRates  map[string]string `json:"maintenance_rates"`
	ConversionSymbol  string            `json:"conversion_symbol"`
}

type wssAdmission struct {
	ID           string           `json:"id"`
	Approved     bool             `json:"approved"`
	Version      int              `json:"version"`
	Currency     string           `json:"currency"`
	Digits       uint32           `json:"currency_digits"`
	Build        uint16           `json:"build"`
	Shape        string           `json:"wire_shape"`
	Anchor       historyAnchor    `json:"anchor"`
	Symbols      []admittedSymbol `json:"symbols"`
	Method       string           `json:"method,omitempty"`
	CanonicalID  string           `json:"account_id,omitempty"`
	Revision     int64            `json:"profile_revision,omitempty"`
	Expires      int64            `json:"expires_at_ms,omitempty"`
	TLSNames     []string         `json:"tls_names,omitempty"`
	LiveReady    bool             `json:"live_ready,omitempty"`
	HistoryReady bool             `json:"history_ready,omitempty"`
}

func (p *wssAdmission) validPilot(mode string, endpoints []mtapi.Endpoint, cfg Configuration) bool {
	if mode != "REAL" || p.Currency != "USC" || p.Digits != 2 || p.Revision <= 0 ||
		!uuidPattern.MatchString(p.CanonicalID) || p.Expires <= time.Now().UnixMilli() ||
		len(cfg.trustedRealKey) != ed25519.PrivateKeySize || p.Build == 0 || len(p.Shape) != 64 ||
		p.Anchor.Count <= 0 || p.Anchor.From <= 0 || p.Anchor.Until <= p.Anchor.From ||
		p.Anchor.Until-p.Anchor.From > 86400 || p.Anchor.Until > time.Now().Unix() || len(p.Anchor.Digest) != 64 ||
		len(endpoints) == 0 || len(endpoints) > 3 {
		return false
	}
	for _, endpoint := range endpoints {
		if endpoint.Validate() != nil || !slices.Contains(p.TLSNames, endpoint.TLSName) ||
			!slices.Contains(cfg.DirectoryTLS, endpoint.TLSName) {
			return false
		}
	}
	return true
}

type wssMarket interface {
	Symbols(context.Context) (map[string]mtapi.Symbol, error)
	Symbol(string) (mtapi.Symbol, bool)
	FinancialSpecification(context.Context, string) (mtapi.FinancialSymbolSpec, error)
	Subscribe(context.Context, ...string) error
	Quote(string) (mtapi.Quote, bool)
}

type wssSession struct {
	session
	worker         *Supervisor
	target         assignment
	binding        string
	generation     uint64
	wireShape      string
	specs          map[string]timestampedSpec
	anchorOK       bool
	observedAnchor historyAnchor
}

type timestampedSpec struct {
	spec mtapi.FinancialSymbolSpec
	time time.Time
}

func (w *Supervisor) bindWSS(client session, target assignment) (*wssSession, error) {
	p := target.WSSAdmission
	if p == nil || p.Version != 1 || !uuidPattern.MatchString(p.ID) ||
		(p.Anchor.Count <= 0 && (p.Method != trustedDemo || p.Approved)) ||
		p.Anchor.From <= 0 || p.Anchor.Until <= p.Anchor.From || p.Anchor.Until-p.Anchor.From > 31*86400 {
		return nil, errWSSIntegrity
	}
	switch p.Method {
	case trustedReal:
		if target.CanonicalID != p.CanonicalID || target.PilotRevision != p.Revision ||
			!p.validPilot(target.AccountMode, target.Endpoints, w.cfg) {
			return nil, errWSSIntegrity
		}
	case trustedDemo:
		if target.AccountMode != "DEMO" || len(w.cfg.trustedDemoKey) != ed25519.PrivateKeySize ||
			p.Build == 0 || len(p.Shape) != 64 || len(target.Endpoints) == 0 {
			return nil, errWSSIntegrity
		}
	case "":
		if len(w.cfg.wssKey) != ed25519.PrivateKeySize {
			return nil, errWSSIntegrity
		}
	default:
		return nil, errWSSIntegrity
	}
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}
	return &wssSession{
		session: client, worker: w, target: target, binding: hex.EncodeToString(nonce[:]),
		specs: make(map[string]timestampedSpec),
	}, nil
}

func (s *wssSession) Binding() string { return s.binding }

func (s *wssSession) AccountChanges() <-chan struct{} {
	if push, ok := s.session.(accountPush); ok {
		return push.AccountChanges()
	}
	return nil
}

func (s *wssSession) checkedAccount(ctx context.Context) (Capture, error) {
	capture, account, err := readAccount(ctx, s.session)
	if err != nil {
		return Capture{}, err
	}
	p := s.target.WSSAdmission
	if p.Method == trustedReal && (time.Now().UnixMilli() >= p.Expires ||
		strconv.FormatUint(account.Login, 10) != s.target.Login) {
		return Capture{}, errWSSIntegrity
	}
	shape, err := financialDigest(object{
		"body_bytes":      capture.Observation.BodyBytes,
		"extension_bytes": capture.Observation.ExtensionBytes,
		"extension_shape": capture.Observation.ExtensionShape,
	})
	fixedProfile := p.Approved || p.Method == trustedDemo || p.Method == trustedReal
	if err != nil || (fixedProfile && shape != p.Shape) ||
		(s.wireShape != "" && shape != s.wireShape) {
		return Capture{}, errWSSIntegrity
	}
	if err := requireInvestorMarker(capture.Access); err != nil {
		return Capture{}, err
	}
	if !capture.matchesAssignment(s.target) || capture.Currency != p.Currency || capture.CurrencyDigits != p.Digits ||
		capture.ServerBuild == 0 || fixedProfile && capture.ServerBuild != p.Build ||
		capture.Observation.Generation == 0 || s.generation != 0 && s.generation != capture.Observation.Generation {
		return Capture{}, errWSSIntegrity
	}
	s.generation = capture.Observation.Generation
	s.wireShape = shape
	return capture, nil
}

func (s *wssSession) checkAnchor(ctx context.Context) error {
	if s.anchorOK {
		return nil
	}
	select {
	case s.worker.history <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-s.worker.history }()
	anchor := s.target.WSSAdmission.Anchor
	rows, err := captureExportRange(ctx, s, anchor.From, anchor.Until)
	if err != nil {
		return err
	}
	canonical := func(rows []object) (string, error) {
		slices.SortFunc(rows, func(a, b object) int {
			left, _ := strconv.ParseInt(a["ticket"].(string), 10, 64)
			right, _ := strconv.ParseInt(b["ticket"].(string), 10, 64)
			if left < right {
				return -1
			}
			if left > right {
				return 1
			}
			return 0
		})
		return financialDigest(object{"deals": rows})
	}
	digest, err := canonical(rows)
	if err != nil {
		return errWSSIntegrity
	}
	p := s.target.WSSAdmission
	if p.Method == trustedDemo || p.Method == trustedReal {
		if len(rows) == 0 && p.Method == trustedDemo && !p.Approved {
			return historyAnchorMissing
		}
		recheck, err := captureExportRange(ctx, s, anchor.From, anchor.Until)
		if err != nil {
			return err
		}
		recheckDigest, err := canonical(recheck)
		if err != nil || recheckDigest != digest || len(rows) != len(recheck) {
			return errWSSIntegrity
		}
		s.observedAnchor = historyAnchor{From: anchor.From, Until: anchor.Until, Count: len(rows), Digest: digest}
	}
	if (p.Method != trustedDemo || p.Approved) && (digest != anchor.Digest || len(rows) != anchor.Count) {
		return errWSSIntegrity
	}
	s.anchorOK = true
	return nil
}

// Financial windows are half-open. Command 5 can also return records from
// the final second. Retain the broker's distinction between an absent order
// section and an explicitly empty section.
func (s *wssSession) HistorySnapshot(ctx context.Context, from, until time.Time) ([]mtapi.Deal, []mtapi.Order, error) {
	if gate := s.worker.historyGate; gate != nil {
		if err := gate.acquire(ctx); err != nil {
			return nil, nil, err
		}
		defer gate.release()
	}
	deals, orders, err := s.session.HistorySnapshot(ctx, from, until)
	if err != nil {
		return nil, nil, err
	}
	deals = slices.DeleteFunc(deals, func(deal mtapi.Deal) bool { return !deal.Time.Before(until) })
	orders = slices.DeleteFunc(orders, func(order mtapi.Order) bool {
		return order.TimeDone != nil && !order.TimeDone.Before(until)
	})
	slices.SortFunc(deals, func(a, b mtapi.Deal) int { return cmp.Compare(a.Ticket, b.Ticket) })
	slices.SortFunc(orders, func(a, b mtapi.Order) int { return cmp.Compare(a.Ticket, b.Ticket) })
	return deals, orders, nil
}

// One history command at a time per broker server, with spacing between starts.
type historyGate struct {
	active chan struct{}
	next   time.Time
}

func (g *historyGate) acquire(ctx context.Context) error {
	select {
	case g.active <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	timer := time.NewTimer(time.Until(g.next))
	defer timer.Stop()
	select {
	case <-timer.C:
		g.next = time.Now().Add(2 * time.Second)
		return nil
	case <-ctx.Done():
		g.release()
		return ctx.Err()
	}
}

func (g *historyGate) release() { <-g.active }

func (s *wssSession) confirmHistory(ctx context.Context, page HistoryPage) error {
	deals, orders, err := s.HistorySnapshot(ctx, page.From, page.Until)
	if err != nil {
		return err
	}
	if !reflect.DeepEqual(deals, page.Deals) || !reflect.DeepEqual(orders, page.Orders) {
		return errHistoryUnverified
	}
	return nil
}

func (s *wssSession) FinancialAccount(ctx context.Context) (Capture, accountTotals, error) {
	start, err := s.checkedAccount(ctx)
	if err != nil {
		return Capture{}, accountTotals{}, err
	}
	if err = s.checkAnchor(ctx); err != nil {
		var issue valuationIssue
		errors.As(err, &issue)
		s.worker.recordSessionObservation(s.session, start, true, true, 0, false, issue)
		return Capture{}, accountTotals{}, err
	}
	// Start the freshness window after the potentially long anchor read.
	start, err = s.checkedAccount(ctx)
	if err != nil {
		return Capture{}, accountTotals{}, err
	}
	positions, orders, err := s.session.PositionSnapshot(ctx)
	rtt := time.Since(start.ObservedAt)
	if err != nil {
		s.worker.recordSessionObservation(s.session, start, true, true, rtt, false, "")
		return Capture{}, accountTotals{}, err
	}
	start.Positions, start.Orders = positions, orders
	if s.target.WSSAdmission.Method == trustedReal && (len(positions) != 0 || len(orders) != 0) {
		return Capture{}, accountTotals{}, errWSSIntegrity
	}
	totals, err := s.calculate(ctx, start)
	var issue valuationIssue
	errors.As(err, &issue)
	s.worker.recordSessionObservation(s.session, start, true, true, rtt, true, issue)
	if err != nil {
		return Capture{}, accountTotals{}, err
	}
	final, err := s.checkedAccount(ctx)
	if err != nil {
		return Capture{}, accountTotals{}, err
	}
	afterPositions, afterOrders, err := s.session.PositionSnapshot(ctx)
	if err != nil {
		return Capture{}, accountTotals{}, err
	}
	if start.Balance != final.Balance || start.Credit != final.Credit || start.Leverage != final.Leverage ||
		!stablePositions(positions, afterPositions) || !stableOrders(orders, afterOrders) ||
		time.Since(start.ObservedAt) > 5*time.Second {
		return Capture{}, accountTotals{}, errFinancial
	}
	s.worker.modifyStatus(func(state *Status) { state.Captures++ })
	return start, accountTotals{wssOnly: true, calculated: totals}, nil
}

func sameNumber(a, b *float64) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}

func stablePositions(before, after []mtapi.Position) bool {
	return slices.EqualFunc(before, after, func(a, b mtapi.Position) bool {
		return a.Ticket == b.Ticket && a.Symbol == b.Symbol && a.Type == b.Type && a.Volume == b.Volume &&
			a.Price == b.Price && a.SL == b.SL && a.TP == b.TP && a.Swap == b.Swap && a.Commission == b.Commission
	})
}

func stableOrders(before, after []mtapi.Order) bool {
	return slices.EqualFunc(before, after, func(a, b mtapi.Order) bool {
		return a.Ticket == b.Ticket && a.Symbol == b.Symbol && a.Type == b.Type &&
			a.VolumeCurrent == b.VolumeCurrent && a.Price == b.Price &&
			sameNumber(a.SL, b.SL) && sameNumber(a.TP, b.TP) &&
			a.Status != nil && b.Status != nil && *a.Status == *b.Status
	})
}

func (s *wssSession) proofSigner() *verifier {
	key := s.worker.cfg.wssKey
	keyID := "native-account-wss"
	switch s.target.WSSAdmission.Method {
	case trustedDemo:
		key = s.worker.cfg.trustedDemoKey
		keyID = "native-account-trusted-demo"
	case trustedReal:
		key = s.worker.cfg.trustedRealKey
		keyID = "native-account-trusted-real"
	}
	return &verifier{
		key: key.Public().(ed25519.PublicKey),
		request: func(ctx context.Context, input evidenceRequest) (string, error) {
			if !s.anchorOK || input.Binding != s.binding || input.identity != s.target.identity ||
				input.TrustID != s.target.WSSAdmission.ID || input.CredentialClaim != s.target.CredentialClaim || ctx.Err() != nil {
				return "", errWSSIntegrity
			}
			now := time.Now()
			p := s.target.WSSAdmission
			if p.Method == trustedReal && (p.Expires <= now.UnixMilli() ||
				input.Scope != wssObservationScope && !p.LiveReady ||
				(input.Scope == historyScope || input.Scope == replayScope) && !p.HistoryReady) {
				return "", errWSSIntegrity
			}
			body, err := json.Marshal(signedEvidence{
				claims: claims{
					Audience: "mt5-monitor-worker", Issuer: s.worker.cfg.Installation,
					Worker: input.Worker, Nonce: newUUID(), Scope: input.Scope, Epoch: input.Epoch,
					Connection: input.Connection, Login: input.Login, Server: input.Server,
					GatewayOwner: "NATIVE", AccountMode: input.AccountMode, CredentialClaim: input.CredentialClaim,
					IssuedAt: now.Unix(), Expires: now.Add(30 * time.Second).Unix(),
				},
				Company: input.Company, Challenge: input.Binding, Digest: input.Digest, Investor: true, TrustID: input.TrustID,
				CanonicalID: input.CanonicalID,
			})
			if err != nil {
				return "", err
			}
			encode := base64.RawURLEncoding.EncodeToString
			token := encode([]byte(`{"alg":"EdDSA","kid":"`+keyID+`","typ":"JWT"}`)) + "." + encode(body)
			return token + "." + encode(ed25519.Sign(key, []byte(token))), nil
		},
	}
}

func (s *wssSession) submitObservation(ctx context.Context, v *verifier) error {
	var capture Capture
	var snapshot object
	if s.target.WSSAdmission.Method == trustedReal {
		if _, err := s.checkedAccount(ctx); err != nil {
			return err
		}
		if err := s.checkAnchor(ctx); err != nil {
			return err
		}
		var err error
		capture, err = s.checkedAccount(ctx)
		if err != nil {
			return err
		}
		snapshot = object{"captured_at_ms": capture.ObservedAt.UnixMilli(), "currency": capture.Currency, "is_demo": false}
	} else {
		var totals accountTotals
		var err error
		capture, totals, err = s.FinancialAccount(ctx)
		if err != nil {
			return err
		}
		snapshot, err = livePayload(capture, totals, s.target.AccountMode)
		if err != nil {
			return err
		}
	}
	body := object{
		"snapshot": snapshot, "build": capture.ServerBuild, "currency_digits": capture.CurrencyDigits,
		"wire_shape": s.wireShape,
	}
	if s.target.WSSAdmission.Method == trustedDemo || s.target.WSSAdmission.Method == trustedReal {
		a := s.observedAnchor
		body["anchor"] = object{"from": a.From, "until": a.Until, "count": a.Count, "digest": a.Digest}
	}
	digest, err := financialDigest(body)
	if err != nil {
		return err
	}
	input := evidenceRequest{
		identity: s.target.identity, Company: s.target.Company, Binding: s.binding, CredentialClaim: s.target.CredentialClaim,
		Scope: wssObservationScope, Digest: digest, CapturedAt: capture.ObservedAt.UnixMilli(),
	}
	token, err := v.permit(ctx, s.worker.cfg.Installation, input)
	if err != nil {
		return err
	}
	raw, err := canonicalJSON(body)
	if err != nil {
		return err
	}
	_, err = s.worker.backend.request(ctx, http.MethodPost, "/api/v1/internal/mt5-monitor/wss-observation",
		token, raw, http.StatusNoContent, 0)
	return err
}

func (w *Supervisor) observeWSS(ctx context.Context, target assignment, transport session) error {
	if target.WSSAdmission == nil {
		return w.observe(ctx, target, transport)
	}
	client, err := w.bindWSS(transport, target)
	if err != nil {
		return err
	}
	v := client.proofSigner()
	if target.WSSAdmission.Method == trustedReal {
		if err := client.submitObservation(ctx, v); err != nil {
			return err
		}
		if target.WSSAdmission.LiveReady {
			return w.publishFinancial(ctx, target, client, v)
		}
		for {
			capture, err := client.checkedAccount(ctx)
			if err != nil {
				return err
			}
			w.recordSessionObservation(transport, capture, true, true, 0, false, "")
			w.modifyStatus(func(status *Status) { status.State = "DIAGNOSTIC_OBSERVATION" })
			if err := waitAccountUpdate(ctx, client, time.Now()); err != nil {
				return err
			}
		}
	}
	if target.Approved {
		return w.publishFinancial(ctx, target, client, v)
	}
	if err := w.sendDiagnostic(ctx, target, "DIAGNOSTIC_OBSERVATION", false); err != nil {
		return err
	}
	for {
		err := client.submitObservation(ctx, v)
		if err != nil && !errors.Is(err, errFinancial) {
			return err
		}
		if err := waitAccountUpdate(ctx, client, time.Now()); err != nil {
			return err
		}
	}
}
