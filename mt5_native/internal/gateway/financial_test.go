package gateway

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/voorz/mtapi"
)

func makeProof(key ed25519.PrivateKey, in evidenceRequest, edit func(*signedEvidence)) string {
	now := time.Now().Unix()
	token := signedEvidence{
		claims: claims{Audience: "mt5-monitor-worker", Issuer: fixtureInstallation, Scope: in.Scope,
			Connection: in.Connection, Epoch: in.Epoch, Login: in.Login, Server: in.Server, Worker: in.Worker,
			GatewayOwner: "NATIVE", AccountMode: in.AccountMode, CredentialClaim: in.CredentialClaim,
			Nonce: newUUID(), IssuedAt: now, Expires: now + 30},
		Company: in.Company, Challenge: in.Binding, Digest: in.Digest, Investor: true,
	}
	if edit != nil {
		edit(&token)
	}
	body, _ := json.Marshal(token)
	encode := base64.RawURLEncoding.EncodeToString
	signed := encode([]byte(`{"alg":"EdDSA","typ":"JWT"}`)) + "." + encode(body)
	return signed + "." + encode(ed25519.Sign(key, []byte(signed)))
}

func TestConfiguredVerifierHTTPSBindsObservationsAndProof(t *testing.T) {
	public, key, _ := ed25519.GenerateKey(rand.Reader)
	_, assignmentKey, _ := ed25519.GenerateKey(rand.Reader)
	target := assignment{identity: fixtureRow(0).identity(newUUID()), CredentialClaim: newUUID()}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		var query verifierQuery
		if err := json.NewDecoder(request.Body).Decode(&query); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		token := strings.Split(strings.TrimPrefix(request.Header.Get("Authorization"), "Bearer "), ".")
		if len(token) != 3 {
			t.Error("missing scoped authorization")
			return
		}
		data, _ := base64.RawURLEncoding.DecodeString(token[1])
		sig, _ := base64.RawURLEncoding.DecodeString(token[2])
		var grant claims
		if json.Unmarshal(data, &grant) != nil ||
			!ed25519.Verify(assignmentKey.Public().(ed25519.PublicKey), []byte(token[0]+"."+token[1]), sig) ||
			grant.CredentialClaim != target.CredentialClaim || grant.Audience != "mt5-native-verifier" ||
			grant.Connection != target.Connection || request.URL.Path != "/v1/mt5-native/"+grant.Scope {
			t.Error("wrong verifier caller or scope")
			return
		}
		switch grant.Scope {
		case "account":
			_, _ = w.Write([]byte(`{"equity":263.5,"margin":25,"free_margin":238.5,"floating_pnl":11,"margin_level":1054,"magic":[]}`))
		case "history":
			_, _ = w.Write([]byte(`{"magic":[{"ticket":1,"magic":0}]}`))
		case "proof":
			input := evidenceRequest{identity: target.identity, Company: query.Company, Binding: query.Challenge,
				CredentialClaim: target.CredentialClaim, Scope: query.CaptureScope, Digest: query.Digest,
				CapturedAt: query.CapturedAt}
			_ = json.NewEncoder(w).Encode(map[string]string{"proof": makeProof(key, input, nil)})
		default:
			t.Error("unexpected verifier route")
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	keyFile, caFile := filepath.Join(dir, "verifier.pem"), filepath.Join(dir, "ca.pem")
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := Configuration{Installation: fixtureInstallation, VerifierOrigin: server.URL, VerifierKeyFile: keyFile,
		VerifierCAFile: caFile, HistorySpoolDir: dir, key: assignmentKey}
	source, err := newFinancialSource(cfg)
	if err != nil {
		t.Fatal(err)
	}
	base := &syntheticSession{server: target.Server, closed: make(chan struct{})}
	session := source.bind(base, &Supervisor{}, target)
	if session.Binding() == source.bind(base, &Supervisor{}, target).Binding() {
		t.Fatal("verifier reused a broker session challenge")
	}
	capture, totals, err := session.FinancialAccount(context.Background())
	if err != nil || totals.Equity == nil || *totals.Equity != 263.5 || capture.Server != target.Server {
		t.Fatal("could not fetch typed totals", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	deals, _, err := session.HistorySnapshot(context.Background(), now.Add(-time.Hour), now)
	if err != nil || len(deals) != 1 || deals[0].Magic == nil || *deals[0].Magic != 0 {
		t.Fatal("explicitly observed Magic was unavailable", err)
	}
	v := &verifier{key: source.key, request: source.proof}
	input := evidenceRequest{identity: target.identity, Company: target.Company, Binding: session.Binding(),
		CredentialClaim: target.CredentialClaim, Scope: liveScope, Digest: strings.Repeat("a", 64),
		CapturedAt: capture.ObservedAt.UnixMilli()}
	if _, err := v.permit(context.Background(), fixtureInstallation, input); err != nil {
		t.Fatal(err)
	}
	cfg.key = key
	if _, err := newFinancialSource(cfg); err == nil {
		t.Fatal("assignment key accepted as independent verifier")
	}
	if _, err := checkedMagic([]int64{1}, []ticketMagic{{Ticket: 1}}); !errors.Is(err, errFinancial) {
		t.Fatal("missing Magic accepted as zero")
	}
}

func TestNativeEvidenceRejectsBadScopeIdentityBindingAndFreshness(t *testing.T) {
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	_, alien, _ := ed25519.GenerateKey(rand.Reader)
	target := fixtureRow(0).identity(newUUID())
	now := time.Now()
	in := evidenceRequest{identity: target, Company: "Demo", Binding: strings.Repeat("a", 64),
		CredentialClaim: newUUID(),
		Scope:           liveScope, Digest: strings.Repeat("b", 64), CapturedAt: now.UnixMilli()}
	cases := map[string]func(*signedEvidence){
		"other installation": func(g *signedEvidence) { g.Issuer = "another" },
		"master":             func(g *signedEvidence) { g.Investor = false },
		"scope":              func(g *signedEvidence) { g.Scope = replayScope },
		"login":              func(g *signedEvidence) { g.Login = "456" },
		"server":             func(g *signedEvidence) { g.Server = "another" },
		"company":            func(g *signedEvidence) { g.Company = "another" },
		"worker":             func(g *signedEvidence) { g.Worker = newUUID() },
		"connection":         func(g *signedEvidence) { g.Connection = newUUID() },
		"old epoch":          func(g *signedEvidence) { g.Epoch++ },
		"other session":      func(g *signedEvidence) { g.Challenge = strings.Repeat("c", 64) },
		"changed frame":      func(g *signedEvidence) { g.Digest = strings.Repeat("d", 64) },
		"expired":            func(g *signedEvidence) { g.IssuedAt -= 50; g.Expires -= 50 },
		"future":             func(g *signedEvidence) { g.IssuedAt += 60; g.Expires += 60 },
		"long permit":        func(g *signedEvidence) { g.Expires += 120 },
	}
	check := func(input evidenceRequest, signer ed25519.PrivateKey, edit func(*signedEvidence)) error {
		v := &verifier{key: pub, request: func(_ context.Context, in evidenceRequest) (string, error) {
			return makeProof(signer, in, edit), nil
		}}
		_, err := v.permit(context.Background(), fixtureInstallation, input)
		return err
	}
	if err := check(in, key, nil); err != nil {
		t.Fatal(err)
	}
	for name, edit := range cases {
		t.Run(name, func(t *testing.T) {
			if !errors.Is(check(in, key, edit), errVerification) {
				t.Fatal("invalid verifier proof accepted")
			}
		})
	}
	if !errors.Is(check(in, alien, nil), errVerification) {
		t.Fatal("wrong verifier key accepted")
	}
	stale := in
	stale.CapturedAt = now.Add(-31 * time.Second).UnixMilli()
	if !errors.Is(check(stale, key, nil), errVerification) {
		t.Fatal("stale observation accepted")
	}
	w := Supervisor{cfg: Configuration{key: key}, verifier: &verifier{key: pub}}
	if w.financialVerifier() != nil {
		t.Fatal("assignment signer was also trusted as financial verifier")
	}
}

func ptr[T any](value T) *T { return &value }

func sampleCapture(server string, currency string) (Capture, accountTotals) {
	now := time.Now().UTC()
	return Capture{
		ObservedAt: now, Server: server, Company: "Isolated Demo", Currency: currency, CurrencyDigits: 2,
		Balance: 250, Credit: 2.5, Leverage: 100,
		Access: mtapi.AccountAccess{Kind: mtapi.AccountKindDemo, Flags: 8, InvestorMode: true},
		Positions: []mtapi.Position{
			{Ticket: 42, Type: 0, Magic: ptr(int64(17)), Symbol: "EURUSD", Volume: .1, Price: 1.5, PriceCurrent: 1.6,
				Profit: 10.5, Swap: -.25, Time: now.Add(-time.Minute), Comment: "Цент & 🧪"},
		},
		Orders: []mtapi.Order{{Ticket: 57, Symbol: "EURUSD", Type: 2, Status: ptr(1), Price: 1.25,
			VolumeCurrent: .25, Expiration: ptr(time.Unix(0, 0))}},
	}, accountTotals{Equity: ptr(263.5), Margin: ptr(25.0), FreeMargin: ptr(238.5),
		FloatingPnL: ptr(11.0), MarginLevel: ptr(1054.0)}
}

func TestHistoryCatchupPrioritizesTailAndFillsAdjacentOlderWindows(t *testing.T) {
	floor := time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC)
	earliest := floor.Add(36 * time.Hour)
	tail := earliest.Add(24 * time.Hour)
	window := 24 * time.Hour
	for _, tc := range []struct {
		name            string
		covered, target time.Time
		preferOlder     bool
		from, until     time.Time
		older           bool
	}{
		{"stale tail", earliest, tail, true, earliest, tail, false},
		{"older after current tail", tail, tail.Add(5 * time.Second), true, earliest.Add(-window), earliest, true},
		{"tail after older window", tail, tail.Add(5 * time.Second), false, tail.Add(-2 * time.Minute), tail.Add(5 * time.Second), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			from, until, older := nextHistoryWindow(earliest, floor, tc.covered, earliest, tc.target,
				window, window, 5*time.Second, true, tc.preferOlder)
			if !from.Equal(tc.from) || !until.Equal(tc.until) || older != tc.older {
				t.Fatalf("window [%v, %v), older=%v", from, until, older)
			}
		})
	}
	previous := earliest.Add(-window)
	from, until, older := nextHistoryWindow(previous, floor, tail, previous, tail, window, window, 5*time.Second, true, true)
	if !older || !from.Equal(floor) || !until.Equal(previous) {
		t.Fatalf("window [%v, %v), older=%v", from, until, older)
	}
	from, until, older = nextHistoryWindow(previous, floor, tail, previous, tail.Add(15*time.Second),
		10*time.Second, window, 5*time.Second, true, false)
	if older || !from.Equal(tail) || !until.Equal(tail.Add(10*time.Second)) {
		t.Fatalf("reduced tail [%v, %v), older=%v", from, until, older)
	}
}

func TestNativeStage7FinancialEncoding(t *testing.T) {
	for _, currency := range []string{"USD", "USC", "EUR"} {
		capture, totals := sampleCapture("Broker-Demo", currency)
		payload, err := livePayload(capture, totals, "DEMO")
		if err != nil || payload["balance"] != "250" || payload["equity"] != "263.5" || payload["currency"] != currency {
			t.Fatalf("lost native units: %v", err)
		}
		encoded, err := canonicalJSON(payload)
		if err != nil || !strings.Contains(string(encoded), `\u0426\u0435\u043d\u0442 & \ud83e\uddea`) {
			t.Fatalf("payload does not match Python JSON encoding: %v", err)
		}
		for name, mutate := range map[string]func(*Capture, *accountTotals){
			"missing equity":  func(_ *Capture, totals *accountTotals) { totals.Equity = nil },
			"missing magic":   func(c *Capture, _ *accountTotals) { c.Positions[0].Magic = nil },
			"absent orders":   func(c *Capture, _ *accountTotals) { c.Orders = nil },
			"unknown expiry":  func(c *Capture, _ *accountTotals) { c.Orders[0].Expiration = nil },
			"duplicate":       func(c *Capture, _ *accountTotals) { c.Positions = append(c.Positions, c.Positions[0]) },
			"bad margin":      func(_ *Capture, totals *accountTotals) { totals.Margin = ptr(-1.0) },
			"NaN":             func(c *Capture, _ *accountTotals) { c.Balance = math.NaN() },
			"extra precision": func(c *Capture, _ *accountTotals) { c.Credit = 2.505 },
		} {
			t.Run(currency+"/"+name, func(t *testing.T) {
				capture, totals := sampleCapture("Broker-Demo", currency)
				mutate(&capture, &totals)
				if _, err := livePayload(capture, totals, "DEMO"); !errors.Is(err, errFinancial) {
					t.Fatal("incomplete or invalid financial data accepted")
				}
			})
		}
	}
}

func TestNativeHistoryRejectsMissingSectionDuplicateAndInvalidBoundary(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	window := HistoryPage{From: now.Add(-time.Hour), Until: now, Deals: []mtapi.Deal{}, Orders: []mtapi.Order{}}
	pages, _, err := historyPayloads(window, now)
	if err != nil || len(pages) != 1 || !strings.Contains(string(pages[0]), `"complete":true`) {
		t.Fatal("explicit empty window lost", err)
	}
	window.Orders = nil
	if _, _, err := historyPayloads(window, now); !errors.Is(err, errFinancial) {
		t.Fatal("missing history section was marked complete")
	}
	window.Orders = []mtapi.Order{}
	item := mtapi.Deal{Ticket: 17, Type: 2, Magic: ptr(int64(0)), Time: now}
	window.Deals = []mtapi.Deal{item}
	if _, _, err := historyPayloads(window, now); !errors.Is(err, errFinancial) {
		t.Fatal("closed end boundary was marked complete")
	}
	item.Time = window.From
	window.Deals = []mtapi.Deal{item, item}
	if _, _, err := historyPayloads(window, now); !errors.Is(err, errFinancial) {
		t.Fatal("duplicate broker ticket was signed")
	}
}

func TestOversizedNativeHistoryIsRejectedBeforeSigning(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	start := now.Add(-time.Hour)
	window := HistoryPage{
		From: start, Until: now, Deals: make([]mtapi.Deal, 1000), Orders: []mtapi.Order{},
	}
	comment := strings.Repeat("🧪", 255)
	for index := range window.Deals {
		window.Deals[index] = mtapi.Deal{Ticket: int64(index + 1), Type: 2,
			Magic: ptr(int64(0)), Time: start, Comment: comment}
	}
	w := Supervisor{}
	if _, err := w.proveHistory(context.Background(), nil, window, evidenceRequest{}); !errors.Is(err, errHistoryCapacity) {
		t.Fatal("oversized window reached signing or delivery", err)
	}
}

type stage7SyntheticSession struct {
	*syntheticSession
	binding, currency string
	stamp             time.Time
	real              bool
}

func (s *stage7SyntheticSession) Binding() string { return s.binding }

func (s *stage7SyntheticSession) FinancialAccount(context.Context) (Capture, accountTotals, error) {
	capture, totals := sampleCapture(s.server, s.currency)
	if s.real {
		capture.Access.Kind = mtapi.AccountKindReal
	}
	return capture, totals, nil
}

func (s *stage7SyntheticSession) HistorySnapshot(_ context.Context, start, end time.Time) ([]mtapi.Deal, []mtapi.Order, error) {
	deals, orders := []mtapi.Deal{}, []mtapi.Order{}
	if s.stamp.Before(start) || !s.stamp.Before(end) {
		return deals, orders, nil
	}
	deals = append(deals, mtapi.Deal{Ticket: 9007199254740993, Order: 65, Position: 42, Type: 1, Entry: 0,
		Magic: ptr(int64(17)), Symbol: "EURUSD", Volume: .1, Price: 1.5,
		Profit: 10.5, Commission: -.25, Fee: -.25, Swap: -.5, Time: s.stamp})
	deals = append(deals, mtapi.Deal{Ticket: 74, Type: 2, Magic: ptr(int64(0)), Profit: 500,
		Comment: "Deposit", Time: s.stamp})
	for i := range 65 {
		orders = append(orders, mtapi.Order{Ticket: int64(80 + i), Symbol: "EURUSD", Type: 1, Status: ptr(4),
			Volume: .1, Price: 1.5, TimeDone: &s.stamp})
	}
	return deals, orders, nil
}

// Invoked by the backend integration test against its loopback HTTPS
// listener. This entry point and its synthetic keys never ship in the image.
func TestNativeStage7BackendFixture(t *testing.T) {
	path := os.Getenv("NATIVE_STAGE7_FIXTURE")
	if path == "" {
		t.Skip("run by the Stage 7 backend integration test")
	}
	var fixture struct {
		Origin, CA, Reader, AssignmentSigner, VerifierSigner string
		HistoryStart                                         time.Time
		Connections                                          []string
		Stop                                                 string
	}
	raw, err := readFile(path, 16<<10)
	if err != nil || json.Unmarshal(raw, &fixture) != nil {
		t.Fatal("invalid synthetic integration fixture")
	}
	origin, err := url.Parse(fixture.Origin)
	if err != nil || net.ParseIP(origin.Hostname()) == nil || !net.ParseIP(origin.Hostname()).IsLoopback() {
		t.Fatal("fixture requires a loopback HTTPS backend")
	}
	assign, err := readSigner(fixture.AssignmentSigner)
	if err != nil {
		t.Fatal(err)
	}
	verify, err := readSigner(fixture.VerifierSigner)
	if err != nil {
		t.Fatal(err)
	}
	pool, err := NewPool(Configuration{
		Origin: fixture.Origin, BackendCAFile: fixture.CA, ReaderPath: fixture.Reader, key: assign,
		Installation: fixtureInstallation, MaxSessions: 2, ParallelDials: 2, ParallelHistory: 1,
		HistoryStart: &fixture.HistoryStart, ConnectionIDs: fixture.Connections,
		HistorySpoolDir: filepath.Join(filepath.Dir(path), "spool"),
		Endpoints:       map[string][]mtapi.Endpoint{"Broker-Demo": {{}}, "Broker-Real": {{}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	pool.poll = 250 * time.Millisecond
	stamp := fixture.HistoryStart.Add(time.Minute + 123*time.Millisecond)
	pool.dial = func(_ context.Context, _ mtapi.Endpoint, login uint64, password, server string) (session, error) {
		if password != "test-only-investor" {
			return nil, mtapi.ErrLoginRejected
		}
		currency := "USC"
		if login == 202 {
			currency = "USD"
		}
		digest := sha256.Sum256([]byte(newUUID()))
		return &stage7SyntheticSession{
			syntheticSession: &syntheticSession{closed: make(chan struct{}), server: server},
			binding:          hex.EncodeToString(digest[:]), currency: currency, stamp: stamp,
			real: server == "Broker-Real",
		}, nil
	}
	pool.verifier = &verifier{key: verify.Public().(ed25519.PublicKey),
		request: func(_ context.Context, in evidenceRequest) (string, error) {
			return makeProof(verify, in, nil), nil
		}}
	ctx, stop := context.WithTimeout(context.Background(), 60*time.Second)
	defer stop()
	done := make(chan struct{})
	go func() { defer close(done); pool.Run(ctx) }()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if _, err := os.Stat(fixture.Stop); err == nil {
				status := pool.Status()
				stop()
				<-done
				if status.Published < 2 || status.AcceptedWindows < 1 {
					t.Fatalf("delivery incomplete: %+v", status)
				}
				return
			}
		case <-ctx.Done():
			status := pool.Status()
			<-done
			t.Fatalf("integration fixture timed out: %+v", status)
		}
	}
}
