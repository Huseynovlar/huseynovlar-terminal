package gateway

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/voorz/mtapi"
)

const fixtureInstallation = "isolated-fixture"

type syntheticSession struct {
	closed  chan struct{}
	once    sync.Once
	server  string
	history func(context.Context)
}

func (s *syntheticSession) Account(context.Context) (mtapi.Account, error) {
	return mtapi.Account{Currency: "USC", Balance: 250, Credit: 2.5, Server: s.server, Company: "Isolated Demo",
		Access:     mtapi.AccountAccess{Kind: mtapi.AccountKindDemo, Flags: 8, InvestorMode: true},
		LoginReply: mtapi.LoginReplyObservation{Bytes: 168, TrailingU64: "matches_request"}}, nil
}

func (s *syntheticSession) PositionSnapshot(context.Context) ([]mtapi.Position, []mtapi.Order, error) {
	return []mtapi.Position{}, []mtapi.Order{}, nil
}

func (s *syntheticSession) HistorySnapshot(ctx context.Context, _, _ time.Time) ([]mtapi.Deal, []mtapi.Order, error) {
	if s.history != nil {
		s.history(ctx)
	}
	return []mtapi.Deal{{Ticket: 1}}, nil, nil
}

func (s *syntheticSession) Done() <-chan struct{} { return s.closed }
func (s *syntheticSession) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

type fixtureEvent struct {
	claims
	State string
}

type fixtureDirectory struct {
	mu         sync.Mutex
	rows       []directoryRow
	events     []fixtureEvent
	down       bool
	maxDials   atomic.Int32
	dials      atomic.Int32
	maxHistory atomic.Int32
	history    atomic.Int32
	sessions   map[string][]*syntheticSession
}

func fixtureRow(index int) directoryRow {
	return directoryRow{
		Connection: fmt.Sprintf("414b2e09-270b-412e-83f0-%012x", index+1),
		Epoch:      1, Login: strconv.FormatUint(1<<63+uint64(index), 10), Server: "Broker-Demo",
		Desired: "RUNNING", PasswordConfigured: true, GatewayOwner: "NATIVE", AccountMode: "DEMO", Company: "Isolated Demo",
	}
}

func decodeTestPermit(t *testing.T, public ed25519.PublicKey, token string) (claims, bool) {
	t.Helper()
	var grant claims
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return grant, false
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !ed25519.Verify(public, []byte(parts[0]+"."+parts[1]), sig) {
		return grant, false
	}
	body, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || json.Unmarshal(body, &grant) != nil {
		return grant, false
	}
	now := time.Now().Unix()
	return grant, grant.Issuer == fixtureInstallation && grant.Audience == "mt5-monitor-worker" &&
		grant.IssuedAt <= now && grant.Expires > now && grant.Expires-grant.IssuedAt == 30 &&
		uuidPattern.MatchString(grant.Worker) && uuidPattern.MatchString(grant.Nonce)
}

func newFixture(t *testing.T, slots int, rows []directoryRow, selection []string) (*Pool, *fixtureDirectory, func()) {
	t.Helper()
	public, signer, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	dir := &fixtureDirectory{rows: rows, sessions: make(map[string][]*syntheticSession)}
	used := make(map[string]bool)
	owners := make(map[string]string)
	credentialClaims := make(map[string]string)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dir.mu.Lock()
		defer dir.mu.Unlock()
		bearer := r.Header.Get("Authorization")
		switch r.URL.Path {
		case "/api/v1/accounts/monitoring":
			if r.Method != http.MethodGet || r.URL.Query().Get("view") != "native" || bearer != "Bearer directory-token" {
				t.Error("directory request used the wrong method or credential")
				w.WriteHeader(http.StatusForbidden)
				return
			}
			if dir.down {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			_ = json.NewEncoder(w).Encode(dir.rows)
			return
		case "/api/v1/internal/mt5-monitor/credential", "/api/v1/internal/mt5-monitor/diagnostic",
			"/api/v1/internal/mt5-monitor/capacity", "/api/v1/internal/mt5-monitor/heartbeat",
			"/api/v1/internal/mt5-monitor/progress", "/api/v1/internal/mt5-monitor/session-report":
		default:
			t.Error("gateway called an unexpected endpoint")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		scope := strings.TrimPrefix(r.URL.Path, "/api/v1/internal/mt5-monitor/")
		grant, ok := decodeTestPermit(t, public, strings.TrimPrefix(bearer, "Bearer "))
		if !ok || !strings.HasPrefix(bearer, "Bearer ") || grant.Scope != scope || r.Method != http.MethodPost || used[grant.Nonce] {
			t.Error("invalid, wrongly scoped or replayed permit")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		used[grant.Nonce] = true
		for i, row := range dir.rows {
			if grant.Connection != row.Connection || grant.Epoch != row.Epoch || grant.Login != row.Login ||
				grant.Server != row.Server || grant.GatewayOwner != "NATIVE" || grant.AccountMode != row.AccountMode ||
				!row.configured() {
				continue
			}
			event := fixtureEvent{claims: grant}
			switch scope {
			case "credential":
				owners[grant.Connection] = grant.Worker
				credentialClaims[grant.Connection] = grant.Nonce
				dir.events = append(dir.events, event)
				_ = json.NewEncoder(w).Encode(map[string]string{
					"investor_password": "test-" + row.Login, "credential_claim": grant.Nonce,
				})
				return
			case "diagnostic":
				var state struct{ State string }
				if owners[grant.Connection] != grant.Worker || credentialClaims[grant.Connection] != grant.CredentialClaim ||
					json.NewDecoder(r.Body).Decode(&state) != nil ||
					(state.State != investorUnverified && state.State != "BROKER_DISCONNECTED" && state.State != "BROKER_AUTH_FAILED" &&
						state.State != "BROKER_DISCOVERY_FAILED") {
					t.Error("unbound or invalid diagnostic")
					w.WriteHeader(http.StatusForbidden)
					return
				}
				event.State = state.State
				dir.rows[i].Actual = state.State
			case "heartbeat", "progress", "session-report":
				if owners[grant.Connection] != grant.Worker || credentialClaims[grant.Connection] != grant.CredentialClaim {
					t.Error("unbound heartbeat")
					w.WriteHeader(http.StatusForbidden)
					return
				}
			case "capacity":
				dir.rows[i].Actual = "WAITING_CAPACITY"
			}
			dir.events = append(dir.events, event)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusForbidden)
	}))
	t.Cleanup(server.Close)

	root := t.TempDir()
	reader := filepath.Join(root, "reader")
	if err := os.WriteFile(reader, []byte("directory-token\n"), 0600); err != nil {
		t.Fatal(err)
	}
	caFile := filepath.Join(root, "backend-ca.pem")
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	if err := os.WriteFile(caFile, cert, 0600); err != nil {
		t.Fatal(err)
	}
	historyStart := time.Now().UTC().Add(-time.Hour)
	pool, err := NewPool(Configuration{
		Origin: server.URL, BackendCAFile: caFile, Installation: fixtureInstallation, ReaderPath: reader, key: signer,
		MaxSessions: slots, ParallelDials: min(slots, 4), ParallelHistory: min(slots, 2),
		ConnectionIDs: selection, HistoryStart: &historyStart,
		Endpoints: map[string][]mtapi.Endpoint{"Broker-Demo": {
			{Address: "first.invalid:443", TLSName: "first.invalid"},
			{Address: "second.invalid:443", TLSName: "second.invalid"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	pool.poll = 100 * time.Millisecond
	pool.dial = func(ctx context.Context, endpoint mtapi.Endpoint, login uint64, password, broker string) (session, error) {
		key := strconv.FormatUint(login, 10)
		if password != "test-"+key || broker != "Broker-Demo" {
			t.Error("credentials or server crossed session boundaries")
			return nil, mtapi.ErrLoginRejected
		}
		simulateWork(ctx, &dir.dials, &dir.maxDials)
		if endpoint.Address == "first.invalid:443" {
			return nil, mtapi.ErrConnection
		}
		// Only the designated fixture login is rejected by the broker.
		if login == ^uint64(0) {
			return nil, mtapi.ErrLoginRejected
		}
		s := &syntheticSession{closed: make(chan struct{}), server: broker, history: func(ctx context.Context) {
			simulateWork(ctx, &dir.history, &dir.maxHistory)
		}}
		dir.mu.Lock()
		dir.sessions[key] = append(dir.sessions[key], s)
		dir.mu.Unlock()
		return s, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		pool.Run(ctx)
	}()
	stop := func() {
		cancel()
		<-stopped
	}
	t.Cleanup(stop)
	return pool, dir, stop
}

func simulateWork(ctx context.Context, active, maximum *atomic.Int32) {
	n := active.Add(1)
	defer active.Add(-1)
	for previous := maximum.Load(); n > previous && !maximum.CompareAndSwap(previous, n); previous = maximum.Load() {
	}
	timer := time.NewTimer(20 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}

func (d *fixtureDirectory) eventCount(id, scope, state string) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	count := 0
	for _, event := range d.events {
		if event.Connection == id && event.Scope == scope && event.State == state {
			count++
		}
	}
	return count
}

func (d *fixtureDirectory) receivedInEpoch(id, state string, epoch int64) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, event := range d.events {
		if event.Connection == id && event.Scope == "diagnostic" && event.State == state && event.Epoch == epoch {
			return true
		}
	}
	return false
}

func (d *fixtureDirectory) receivedAfterReconnect(id string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	var currentClaim string
	var credentials int
	for _, event := range d.events {
		if event.Connection != id {
			continue
		}
		if event.Scope == "credential" {
			credentials++
			currentClaim = event.Nonce
		}
		if credentials == 2 && event.Scope == "diagnostic" && event.State == investorUnverified &&
			event.CredentialClaim == currentClaim {
			return true
		}
	}
	return false
}

func (d *fixtureDirectory) firstSession(login string) *syntheticSession {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.sessions[login][0]
}

func TestPoolLifecycleAndFinancialFailClosed(t *testing.T) {
	for _, slots := range []int{2, 50} {
		t.Run(strconv.Itoa(slots), func(t *testing.T) {
			rows := make([]directoryRow, slots)
			for i := range rows {
				rows[i] = fixtureRow(i)
			}
			first, second := rows[0], rows[1]
			pool, dir, stop := newFixture(t, slots, rows, nil)
			await(t, func() bool {
				state := pool.Status()
				return state.Active == slots && state.States[investorUnverified] == slots && state.HistoryPages >= uint64(slots) &&
					state.Captures >= uint64(2*slots)
			})
			if dir.maxDials.Load() > int32(pool.cfg.ParallelDials) || dir.maxHistory.Load() > int32(pool.cfg.ParallelHistory) {
				t.Fatal("parallel limits exceeded")
			}

			firstSession := dir.firstSession(first.Login)
			peer := dir.firstSession(second.Login)
			dir.mu.Lock()
			dir.rows[0].Epoch++
			dir.mu.Unlock()
			await(t, func() bool { return dir.receivedInEpoch(first.Connection, investorUnverified, first.Epoch+1) })
			select {
			case <-firstSession.Done():
			default:
				t.Fatal("first epoch session still open")
			}
			if dir.eventCount(second.Connection, "credential", "") != 1 {
				t.Fatal("rotating one account restarted a peer")
			}

			_ = peer.Close()
			await(t, func() bool { return dir.receivedAfterReconnect(second.Connection) })
			if dir.eventCount(first.Connection, "credential", "") != 2 {
				t.Fatal("broker disconnect in second account restarted the first")
			}
			stop()
			for _, sessions := range dir.sessions {
				for _, session := range sessions {
					select {
					case <-session.Done():
					default:
						t.Fatal("WSS session leaked on pool shutdown")
					}
				}
			}
		})
	}
}

func TestPoolCapacitySelectionAndAuthenticationFence(t *testing.T) {
	rows := []directoryRow{fixtureRow(0), fixtureRow(1), fixtureRow(2), fixtureRow(3), fixtureRow(4)}
	rows[0].Login = strconv.FormatUint(^uint64(0), 10)
	failed, steady, admitted, waiting, excluded := rows[0], rows[1], rows[2], rows[3], rows[4]
	pool, dir, _ := newFixture(t, 2, rows, []string{failed.Connection, steady.Connection, admitted.Connection, waiting.Connection})
	await(t, func() bool {
		state := pool.Status()
		return state.Blocked == 1 && state.States[investorUnverified] == 2 && state.Pending == 1 &&
			dir.eventCount(waiting.Connection, "capacity", "") > 0
	})
	steadySession := dir.firstSession(steady.Login)
	admittedSession := dir.firstSession(admitted.Login)
	dir.mu.Lock()
	dir.down = true
	dir.mu.Unlock()
	await(t, func() bool { return !pool.Status().DirectoryAvailable })
	for _, session := range []*syntheticSession{steadySession, admittedSession} {
		select {
		case <-session.Done():
		case <-time.After(3 * time.Second):
			t.Fatal("directory failure left an account running")
		}
	}
	dir.mu.Lock()
	dir.down = false
	dir.mu.Unlock()
	await(t, func() bool {
		state := pool.Status()
		return state.Blocked == 1 && state.States[investorUnverified] == 2 &&
			dir.eventCount(steady.Connection, "credential", "") == 2
	})
	if dir.eventCount(failed.Connection, "credential", "") != 1 {
		t.Fatal("directory recovery retried a terminal authentication failure")
	}
	dir.mu.Lock()
	dir.rows[1].Desired = "STOPPED"
	dir.mu.Unlock()
	await(t, func() bool {
		state := pool.Status()
		return state.States[investorUnverified] == 2 && state.Pending == 0
	})
	if dir.eventCount(waiting.Connection, "credential", "") != 1 ||
		dir.eventCount(excluded.Connection, "credential", "") != 0 ||
		dir.eventCount(admitted.Connection, "credential", "") != 2 ||
		dir.eventCount(steady.Connection, "credential", "") != 2 {
		t.Fatalf("unexpected credential requests: promoted=%d excluded=%d admitted=%d stopped=%d",
			dir.eventCount(waiting.Connection, "credential", ""), dir.eventCount(excluded.Connection, "credential", ""),
			dir.eventCount(admitted.Connection, "credential", ""), dir.eventCount(steady.Connection, "credential", ""))
	}
}

func TestPoolDoesNotClaimCredentialsWithoutAnEndpoint(t *testing.T) {
	row := fixtureRow(0)
	row.Server = "Other-Demo"
	pool, dir, _ := newFixture(t, 1, []directoryRow{row}, nil)
	await(t, func() bool { return pool.Status().States["BROKER_DISCOVERY_FAILED"] == 1 })
	if dir.eventCount(row.Connection, "credential", "") != 0 {
		t.Fatal("gateway claimed credentials without a configured endpoint")
	}
	if dir.maxDials.Load() != 0 {
		t.Fatal("gateway dialed a broker without a configured endpoint")
	}
}

func TestDiagnosticPreservesCurrencyAndUnavailableValues(t *testing.T) {
	client := &syntheticSession{closed: make(chan struct{}), server: "Demo"}
	capture, err := CaptureAccount(context.Background(), client, "Demo")
	if err != nil || capture.Currency != "USC" || capture.Balance != 250 || capture.Credit != 2.5 ||
		capture.FreeMargin != nil || capture.Equity != nil || capture.Margin != nil || capture.Profit != nil ||
		!capture.Access.InvestorMode || capture.LoginReply.TrailingU64 != "matches_request" || capture.Investor != investorUnverified {
		t.Fatalf("invalid diagnostic observation: %+v, %v", capture, err)
	}
	if _, err := CaptureAccount(context.Background(), client, "Another"); err != errIdentity {
		t.Fatal("conflicting broker identity accepted")
	}
}

func await(t *testing.T, done func() bool) {
	t.Helper()
	limit := time.Now().Add(15 * time.Second)
	for !done() {
		if time.Now().After(limit) {
			t.Fatal("timed out waiting for pool transition")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func BenchmarkSignAssignmentPermit(b *testing.B) {
	_, signer, _ := ed25519.GenerateKey(rand.Reader)
	id := fixtureRow(0).identity(newUUID())
	now := time.Now()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		signPermit(signer, fixtureInstallation, "credential", id, "", now)
	}
}
