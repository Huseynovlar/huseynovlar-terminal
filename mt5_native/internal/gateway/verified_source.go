package gateway

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/voorz/mtapi"
)

type verifiedSource struct {
	api          *backend
	key          ed25519.PublicKey
	signer       ed25519.PrivateKey
	installation string
}

func newFinancialSource(cfg Configuration) (*verifiedSource, error) {
	if cfg.VerifierOrigin == "" && cfg.VerifierCAFile == "" && cfg.VerifierKeyFile == "" {
		return nil, nil
	}
	if cfg.VerifierOrigin == "" || cfg.VerifierCAFile == "" || cfg.VerifierKeyFile == "" ||
		len(cfg.key) != ed25519.PrivateKeySize || cfg.HistorySpoolDir == "" {
		return nil, errors.New("native verifier requires its HTTPS origin, CA, distinct public key and history spool")
	}
	data, err := readFile(cfg.VerifierKeyFile, 4096)
	if err != nil {
		return nil, err
	}
	block, rest := pem.Decode(data)
	if block == nil || block.Type != "PUBLIC KEY" || len(bytes.TrimSpace(rest)) != 0 {
		return nil, errors.New("invalid native verifier public key PEM")
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	key, ok := parsed.(ed25519.PublicKey)
	if err != nil || !ok || cfg.key.Public().(ed25519.PublicKey).Equal(key) {
		return nil, errors.New("native verifier needs a distinct Ed25519 public key")
	}
	api, err := newBackend(cfg.VerifierOrigin, cfg.VerifierCAFile)
	if err != nil {
		return nil, errors.New("invalid native verifier HTTPS configuration")
	}
	return &verifiedSource{api: api, key: key, signer: cfg.key, installation: cfg.Installation}, nil
}

type verifiedSession struct {
	session
	source  *verifiedSource
	worker  *Supervisor
	target  assignment
	binding string
}

func (v *verifiedSource) bind(client session, worker *Supervisor, target assignment) *verifiedSession {
	var nonce [32]byte
	rand.Read(nonce[:])
	return &verifiedSession{session: client, source: v, worker: worker, target: target, binding: hex.EncodeToString(nonce[:])}
}

func (s *verifiedSession) Binding() string { return s.binding }

func (s *verifiedSession) AccountChanges() <-chan struct{} {
	if source, ok := s.session.(accountPush); ok {
		return source.AccountChanges()
	}
	return nil
}

type verifierQuery struct {
	Challenge    string  `json:"challenge"`
	Company      string  `json:"company"`
	CapturedAt   int64   `json:"captured_at_ms"`
	From         int64   `json:"from,omitempty"`
	Until        int64   `json:"until,omitempty"`
	Tickets      []int64 `json:"tickets,omitempty"`
	CaptureScope string  `json:"capture_scope,omitempty"`
	Digest       string  `json:"capture_digest,omitempty"`
}

type ticketMagic struct {
	Ticket int64  `json:"ticket"`
	Magic  *int64 `json:"magic"`
}

func (s *verifiedSession) FinancialAccount(ctx context.Context) (Capture, accountTotals, error) {
	capture, _, err := readAccount(ctx, s.session)
	if err != nil {
		return Capture{}, accountTotals{}, err
	}
	rtt := time.Since(capture.ObservedAt)
	consistent := capture.matchesAssignment(s.target)
	marker := requireInvestorMarker(capture.Access) == nil
	if !consistent || !marker {
		s.worker.recordSessionObservation(s.session, capture, consistent, marker, rtt, false, "")
		if !consistent {
			return Capture{}, accountTotals{}, errIdentity
		}
		return Capture{}, accountTotals{}, errInvestorMarker
	}
	capture.Positions, capture.Orders, err = s.session.PositionSnapshot(ctx)
	s.worker.recordSessionObservation(s.session, capture, true, true, rtt, err == nil, "")
	s.worker.modifyStatus(func(state *Status) { state.Captures++ })
	if err != nil {
		if ctx.Err() != nil {
			return Capture{}, accountTotals{}, ctx.Err()
		}
		select {
		case <-s.session.Done():
			return Capture{}, accountTotals{}, mtapi.ErrClosed
		default:
			return Capture{}, accountTotals{}, errFinancial
		}
	}
	if len(capture.Positions) > 4096 {
		return Capture{}, accountTotals{}, errFinancial
	}
	query := verifierQuery{Challenge: s.binding, Company: s.target.Company, CapturedAt: capture.ObservedAt.UnixMilli()}
	for _, position := range capture.Positions {
		query.Tickets = append(query.Tickets, position.Ticket)
	}
	var observed struct {
		Equity      *float64         `json:"equity"`
		Margin      *float64         `json:"margin"`
		FreeMargin  *float64         `json:"free_margin"`
		FloatingPnL *float64         `json:"floating_pnl"`
		MarginLevel *float64         `json:"margin_level"`
		Magic       []ticketMagic    `json:"magic"`
		Calculation *valuationInputs `json:"calculation,omitempty"`
	}
	if err := s.source.call(ctx, "account", s.target.identity, s.target.CredentialClaim, query, &observed, 256<<10); err != nil {
		return Capture{}, accountTotals{}, err
	}
	magic, err := checkedMagic(query.Tickets, observed.Magic)
	if err != nil {
		return Capture{}, accountTotals{}, err
	}
	for i := range capture.Positions {
		position := &capture.Positions[i]
		position.Magic = magic[position.Ticket]
	}
	if observed.Calculation != nil {
		if observed.Equity != nil || observed.Margin != nil || observed.FreeMargin != nil ||
			observed.FloatingPnL != nil || observed.MarginLevel != nil {
			return Capture{}, accountTotals{}, errFinancial
		}
		totals, err := calculateAccount(capture, *observed.Calculation)
		if err != nil {
			return Capture{}, accountTotals{}, err
		}
		return capture, accountTotals{calculated: totals}, nil
	}
	return capture, accountTotals{
		Equity: observed.Equity, Margin: observed.Margin, FreeMargin: observed.FreeMargin,
		FloatingPnL: observed.FloatingPnL, MarginLevel: observed.MarginLevel,
	}, nil
}

func (s *verifiedSession) HistorySnapshot(ctx context.Context, from, until time.Time) ([]mtapi.Deal, []mtapi.Order, error) {
	deals, orders, err := s.session.HistorySnapshot(ctx, from, until)
	if err != nil || len(deals) == 0 {
		return deals, orders, err
	}
	if len(deals) > 16000 {
		return nil, nil, errHistoryCapacity
	}
	query := verifierQuery{
		Challenge: s.binding, Company: s.target.Company, CapturedAt: time.Now().UnixMilli(),
		From: from.Unix(), Until: until.Unix(),
	}
	for _, deal := range deals {
		query.Tickets = append(query.Tickets, deal.Ticket)
	}
	var observed struct {
		Magic []ticketMagic `json:"magic"`
	}
	if err := s.source.call(ctx, "history", s.target.identity, s.target.CredentialClaim, query, &observed, 1<<20); err != nil {
		return nil, nil, err
	}
	magic, err := checkedMagic(query.Tickets, observed.Magic)
	if err != nil {
		return nil, nil, err
	}
	for i := range deals {
		deals[i].Magic = magic[deals[i].Ticket]
	}
	return deals, orders, nil
}

func checkedMagic(tickets []int64, entries []ticketMagic) (map[int64]*int64, error) {
	if len(tickets) != len(entries) {
		return nil, errFinancial
	}
	magic := make(map[int64]*int64, len(tickets))
	for _, ticket := range tickets {
		if _, exists := magic[ticket]; ticket <= 0 || exists {
			return nil, errFinancial
		}
		magic[ticket] = nil
	}
	for _, entry := range entries {
		if previous, exists := magic[entry.Ticket]; !exists || previous != nil || entry.Magic == nil {
			return nil, errFinancial
		}
		magic[entry.Ticket] = entry.Magic
	}
	return magic, nil
}

func (v *verifiedSource) proof(ctx context.Context, input evidenceRequest) (string, error) {
	var response struct {
		Proof string `json:"proof"`
	}
	err := v.call(ctx, "proof", input.identity, input.CredentialClaim, verifierQuery{
		Challenge: input.Binding, Company: input.Company, CapturedAt: input.CapturedAt,
		From: input.WindowFrom, Until: input.WindowUntil, CaptureScope: input.Scope, Digest: input.Digest,
	}, &response, 8192)
	return response.Proof, err
}

func (v *verifiedSource) call(
	ctx context.Context, endpoint string, target identity, claim string, query verifierQuery, reply any, limit int64,
) error {
	body, err := json.Marshal(query)
	if err != nil {
		return errVerification
	}
	permit := signScopedPermit(v.signer, v.installation, "mt5-native-verifier", endpoint, target, claim, "", time.Now())
	data, err := v.api.request(ctx, http.MethodPost, "/v1/mt5-native/"+endpoint, permit, body, http.StatusOK, limit)
	if err != nil {
		return errVerification
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if decoder.Decode(reply) != nil || decoder.Decode(new(any)) != io.EOF {
		return errVerification
	}
	return nil
}
