package gateway

import (
	"context"
	"crypto/ed25519"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/voorz/mtapi"
)

type admittedFixture struct {
	syntheticSession
	account  mtapi.Account
	deal     mtapi.Deal
	nextDeal *mtapi.Deal
}

func (s *admittedFixture) Account(context.Context) (mtapi.Account, error) {
	return s.account, nil
}

func (s *admittedFixture) HistorySnapshot(context.Context, time.Time, time.Time) ([]mtapi.Deal, []mtapi.Order, error) {
	if s.deal.Ticket == 0 {
		return []mtapi.Deal{}, []mtapi.Order{}, nil
	}
	if s.nextDeal != nil {
		previous := s.deal
		s.deal, s.nextDeal = *s.nextDeal, nil
		return []mtapi.Deal{previous}, []mtapi.Order{}, nil
	}
	return []mtapi.Deal{s.deal}, nil, nil
}

func TestWSSAdmissionRebindsHistoryBeforeSigning(t *testing.T) {
	ctx := context.Background()
	_, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	worker := &Supervisor{
		cfg:     Configuration{Installation: fixtureInstallation, wssKey: key},
		history: make(chan struct{}, 1),
	}
	from := time.Now().UTC().Truncate(24 * time.Hour).Add(-24 * time.Hour)
	fixture := &admittedFixture{
		syntheticSession: syntheticSession{closed: make(chan struct{})},
		account: mtapi.Account{
			Server: "Broker-Real", Company: "Isolated Demo", Currency: "USC", CurrencyDigits: 2,
			Balance: 250, Credit: 50, ServerBuild: 6220, Leverage: 100,
			Access:      mtapi.AccountAccess{Kind: mtapi.AccountKindReal, Flags: 8, InvestorMode: true},
			Observation: mtapi.AccountObservation{Generation: 1, BodyBytes: 1000},
		},
		deal: mtapi.Deal{Ticket: 9007199254740993, Profit: 12.5, Fee: -0.5, Time: from.Add(time.Hour)},
	}
	finish := from.Add(24 * time.Hour)
	rows, err := captureExportRange(ctx, fixture, from.Unix(), finish.Unix())
	if err != nil {
		t.Fatal(err)
	}
	digest, err := financialDigest(object{"deals": rows})
	if err != nil {
		t.Fatal(err)
	}
	profile := &wssAdmission{
		ID: newUUID(), Version: 1, Currency: "USC", Digits: 2,
		Anchor: historyAnchor{From: from.Unix(), Until: finish.Unix(), Count: 1, Digest: digest},
	}
	entry := fixtureRow(0)
	entry.Server, entry.AccountMode, entry.WSSAdmission = fixture.account.Server, "REAL", profile
	target := assignment{identity: entry.identity(newUUID()), CredentialClaim: newUUID(), WSSAdmission: profile}
	client, err := worker.bindWSS(fixture, target)
	if err != nil {
		t.Fatal(err)
	}
	request := evidenceRequest{
		identity: target.identity, Company: target.Company, Binding: client.Binding(),
		Scope: wssObservationScope, CredentialClaim: target.CredentialClaim, Digest: strings.Repeat("a", 64),
		CapturedAt: time.Now().UnixMilli(),
	}
	if _, err := client.proofSigner().permit(ctx, fixtureInstallation, request); err == nil {
		t.Fatal("a fresh generation signed before history verification")
	}
	capture, totals, err := client.FinancialAccount(ctx)
	if err != nil {
		t.Fatal(err)
	}
	body, err := livePayload(capture, totals, "REAL")
	if err != nil || body["equity"] != "300.00" || body["currency"] != "USC" {
		t.Fatalf("unexpected native funds: %v, %v", body, err)
	}
	if _, err := client.proofSigner().permit(ctx, fixtureInstallation, request); err != nil {
		t.Fatal(err)
	}
	profile.Approved, profile.Build, profile.Shape = true, capture.ServerBuild, client.wireShape
	fixture.account.Observation.Generation++
	target.identity = entry.identity(target.Worker)
	next, err := worker.bindWSS(fixture, target)
	if err != nil || next.Binding() == client.Binding() {
		t.Fatal("reconnect reused an earlier binding", err)
	}
	if _, _, err := next.FinancialAccount(ctx); err != nil {
		t.Fatal("approved capture should recover without another reference", err)
	}
	fixture.deal.Fee = 0
	changed, err := worker.bindWSS(fixture, target)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := changed.FinancialAccount(ctx); !errors.Is(err, errWSSIntegrity) {
		t.Fatal("different account history should close admission", err)
	}
}

func TestTrustedDemoRejectsCrossSessionEvidence(t *testing.T) {
	ctx := context.Background()
	_, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	worker := &Supervisor{
		cfg:     Configuration{Installation: fixtureInstallation, trustedDemoKey: key},
		history: make(chan struct{}, 2),
	}
	from := time.Now().UTC().Truncate(24 * time.Hour).Add(-24 * time.Hour)
	fixture := func(ticket int64, balance float64) *admittedFixture {
		return &admittedFixture{
			syntheticSession: syntheticSession{closed: make(chan struct{})},
			account: mtapi.Account{
				Server: "Broker-Demo", Company: "Isolated Demo", Currency: "USD", CurrencyDigits: 2,
				Balance: balance, Leverage: 100, ServerBuild: 6220,
				Access:      mtapi.AccountAccess{Kind: mtapi.AccountKindDemo, Flags: 8, InvestorMode: true},
				Observation: mtapi.AccountObservation{Generation: 1, BodyBytes: 1000},
			},
			deal: mtapi.Deal{Ticket: ticket, Time: from.Add(time.Hour), Profit: balance},
		}
	}
	first, second := fixture(41, 101), fixture(42, 202)
	shape, err := financialDigest(object{"body_bytes": 1000, "extension_bytes": 0, "extension_shape": nil})
	if err != nil {
		t.Fatal(err)
	}
	profile := wssAdmission{ID: newUUID(), Method: trustedDemo, Version: 1, Currency: "USD", Digits: 2, Build: 6220,
		Shape:  shape,
		Anchor: historyAnchor{From: from.Unix(), Until: from.Add(24 * time.Hour).Unix()}}
	row := fixtureRow(0)
	row.Server, row.AccountMode, row.WSSAdmission = first.account.Server, "DEMO", &profile
	target := assignment{identity: row.identity(newUUID()), WSSAdmission: &profile, CredentialClaim: newUUID(),
		Endpoints: []mtapi.Endpoint{{Address: "127.0.0.1:443", TLSName: "broker.example.com"}}}
	left, err := worker.bindWSS(first, target)
	if err != nil {
		t.Fatal(err)
	}
	right, err := worker.bindWSS(second, target)
	if err != nil {
		t.Fatal(err)
	}
	for _, client := range []*wssSession{left, right} {
		if _, _, err := client.FinancialAccount(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if left.observedAnchor.Digest == right.observedAnchor.Digest || left.Binding() == right.Binding() {
		t.Fatal("isolated sessions reused evidence")
	}
	input := evidenceRequest{identity: target.identity, Company: target.Company, Scope: wssObservationScope,
		Digest: strings.Repeat("a", 64), CredentialClaim: target.CredentialClaim, Binding: left.Binding(),
		CapturedAt: time.Now().UnixMilli()}
	if _, err := left.proofSigner().permit(ctx, fixtureInstallation, input); err != nil {
		t.Fatal(err)
	}
	if _, err := right.proofSigner().permit(ctx, fixtureInstallation, input); err == nil {
		t.Fatal("signer accepted another connection binding")
	}
	first.account.Observation.Generation++
	if _, _, err := left.FinancialAccount(ctx); !errors.Is(err, errWSSIntegrity) {
		t.Fatal("an active session accepted a different generation", err)
	}
	changing := fixture(41, 101)
	changing.nextDeal = &second.deal
	mixed, err := worker.bindWSS(changing, target)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := mixed.FinancialAccount(ctx); !errors.Is(err, errWSSIntegrity) {
		t.Fatal("contaminated anchor passed repeated reads", err)
	}
	profile.Approved, profile.Anchor = true, left.observedAnchor
	reconnect, err := worker.bindWSS(fixture(41, 101), target)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := reconnect.FinancialAccount(ctx); err != nil {
		t.Fatal("matching anchor failed after reconnect", err)
	}
	target.AccountMode = "REAL"
	if _, err := worker.bindWSS(first, target); !errors.Is(err, errWSSIntegrity) {
		t.Fatal("Trusted DEMO accepted a REAL assignment", err)
	}
}

func TestTrustedRealPilotBindsExactProfileAndSession(t *testing.T) {
	ctx := context.Background()
	_, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	tlsName := "broker.example.com"
	worker := &Supervisor{
		cfg:     Configuration{Installation: fixtureInstallation, trustedRealKey: key, DirectoryTLS: []string{tlsName}},
		history: make(chan struct{}, 1),
	}
	from := time.Now().UTC().Truncate(time.Hour).Add(-time.Hour)
	account := mtapi.Account{
		Login: 1001, Server: "Fixture-Real", Company: "Exness fixture", Currency: "USC", CurrencyDigits: 2,
		Balance: 350, Leverage: 100, ServerBuild: 6220,
		Access:      mtapi.AccountAccess{Kind: mtapi.AccountKindReal, Flags: 8, InvestorMode: true},
		Observation: mtapi.AccountObservation{Generation: 1, BodyBytes: 1000},
	}
	fixture := func() *admittedFixture {
		return &admittedFixture{
			syntheticSession: syntheticSession{closed: make(chan struct{})}, account: account,
			deal: mtapi.Deal{Ticket: 42, Time: from.Add(time.Minute), Profit: 15},
		}
	}
	until := from.Add(time.Hour)
	rows, err := captureExportRange(ctx, fixture(), from.Unix(), until.Unix())
	if err != nil {
		t.Fatal(err)
	}
	digest, err := financialDigest(object{"deals": rows})
	if err != nil {
		t.Fatal(err)
	}
	shape, err := financialDigest(object{"body_bytes": 1000, "extension_bytes": 0, "extension_shape": nil})
	if err != nil {
		t.Fatal(err)
	}
	profile := wssAdmission{
		ID: newUUID(), Method: trustedReal, Version: 1, Currency: "USC", Digits: 2, Build: 6220, Shape: shape,
		CanonicalID: newUUID(), Revision: 1, Expires: time.Now().Add(time.Hour).UnixMilli(),
		TLSNames: []string{tlsName}, Anchor: historyAnchor{From: from.Unix(), Until: until.Unix(), Count: 1, Digest: digest},
	}
	row := fixtureRow(0)
	row.Login, row.Company, row.Server, row.AccountMode, row.WSSAdmission = "1001", account.Company, account.Server, "REAL", &profile
	row.Endpoints = []mtapi.Endpoint{{Address: "8.8.8.8:443", TLSName: tlsName}}
	target := assignment{identity: row.identity(newUUID()), WSSAdmission: &profile, CredentialClaim: newUUID(), Endpoints: row.Endpoints}
	if row.allowedEndpoints(Configuration{DirectoryTLS: []string{tlsName}}) {
		t.Fatal("assignment accepted without dedicated signer")
	}
	bad := row
	bad.Endpoints = []mtapi.Endpoint{{Address: "8.8.8.8:443", TLSName: "unapproved.example.com"}}
	if bad.allowedEndpoints(worker.cfg) || !row.allowedEndpoints(worker.cfg) {
		t.Fatal("profile hostname restriction was not applied")
	}
	check := func(broker *admittedFixture) (*wssSession, error) {
		s, err := worker.bindWSS(broker, target)
		if err == nil {
			_, _, err = s.FinancialAccount(ctx)
		}
		return s, err
	}
	good, err := check(fixture())
	if err != nil {
		t.Fatal(err)
	}
	proof := evidenceRequest{identity: target.identity, Company: target.Company, Scope: wssObservationScope,
		Digest: digest, CredentialClaim: target.CredentialClaim, Binding: good.Binding(), CapturedAt: time.Now().UnixMilli()}
	if _, err := good.proofSigner().permit(ctx, fixtureInstallation, proof); err != nil {
		t.Fatal(err)
	}
	for _, scope := range []string{liveScope, replayScope, historyScope} {
		denied := proof
		denied.Scope = scope
		if _, err := good.proofSigner().permit(ctx, fixtureInstallation, denied); err == nil {
			t.Fatalf("diagnostic profile signed %s", scope)
		}
	}
	reconnected, err := check(fixture())
	if err != nil || reconnected.Binding() == good.Binding() {
		t.Fatal("new session failed to establish its own binding", err)
	}
	if _, err := reconnected.proofSigner().permit(ctx, fixtureInstallation, proof); err == nil {
		t.Fatal("cross-session proof accepted")
	}
	for name, mutate := range map[string]func(*admittedFixture){
		"login":              func(s *admittedFixture) { s.account.Login++ },
		"demo":               func(s *admittedFixture) { s.account.Access.Kind = mtapi.AccountKindDemo },
		"investor":           func(s *admittedFixture) { s.account.Access.InvestorMode = false },
		"build":              func(s *admittedFixture) { s.account.ServerBuild++ },
		"wire":               func(s *admittedFixture) { s.account.Observation.BodyBytes++ },
		"anchor":             func(s *admittedFixture) { s.deal.Ticket++ },
		"alternating anchor": func(s *admittedFixture) { changed := s.deal; changed.Ticket++; s.nextDeal = &changed },
	} {
		t.Run(name, func(t *testing.T) {
			broker := fixture()
			mutate(broker)
			if _, err := check(broker); err == nil {
				t.Fatal("session drift passed")
			}
		})
	}
}
