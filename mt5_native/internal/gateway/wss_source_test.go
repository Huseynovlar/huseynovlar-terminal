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
	account mtapi.Account
	deal    mtapi.Deal
}

func (s *admittedFixture) Account(context.Context) (mtapi.Account, error) {
	return s.account, nil
}

func (s *admittedFixture) HistorySnapshot(context.Context, time.Time, time.Time) ([]mtapi.Deal, []mtapi.Order, error) {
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
