package mtapi

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	random "math/rand/v2"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/voorz/mtapi/internal/cryptox"
	"github.com/voorz/mtapi/internal/wire"
	"github.com/voorz/mtapi/internal/ws"
)

// Config configures a Client connection.
type Config struct {
	authority      string
	addresses      []string
	traceAccount   bool
	compareAccount bool
	compareKey     [32]byte
	// Login is the MT5 account number.
	Login uint64
	// Password is the account password. An investor (read-only)
	// password works for everything except trading.
	Password string
	// Server is the server name, e.g. "Exness-MT5Trial17". It is
	// resolved to an access point through broker search unless Host
	// is set.
	Server string
	// Host optionally pins the access point ("ip:port", or a bare IP
	// for port 443), skipping server resolution entirely.
	Host string
	// Build is the terminal protocol build. Default 5830.
	Build int
	// Timeout bounds each request/response exchange. Default 10s.
	Timeout time.Duration
	// TLSConfig overrides the TLS configuration used for the access
	// server connection. Certificate verification is mandatory.
	TLSConfig *tls.Config
	// HTTPClient is used for server resolution. Default
	// http.DefaultClient.
	HTTPClient *http.Client
	// AutoReconnect keeps the session alive across connection
	// drops: when the transport fails, the client re-dials,
	// re-authenticates, reloads the account and symbol list, and
	// restores subscriptions, with backoff. Read operations block
	// during the outage and resume on the new session.
	// Default false: a drop closes the client, as in the
	// reference.
	AutoReconnect bool
	// Directory, when set, caches this client's server
	// resolutions (see DirectoryCache). A cached access point
	// that refuses a connection is evicted and re-resolved once
	// before Dial or a reconnect gives up on it. Nil disables
	// caching: every dial resolves live.
	Directory *DirectoryCache
}

func (cfg Config) withDefaults() Config {
	if cfg.Build == 0 {
		cfg.Build = 5830
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 10 * time.Second
	}
	return cfg
}

// Client is one authenticated MT5 account session. All methods are
// safe for concurrent use; requests that share a protocol command are
// serialized internally because protocol responses carry no request
// identifier (the reference implementation keys its pending table by
// command id the same way).
//
// After Close the client is done: create a new one with Dial. With
// Config.AutoReconnect a dropped transport is recovered in place
// instead (see the field's documentation).
type Client struct {
	cfg Config

	// Session state. A session is one transport connection plus
	// its key; it is replaced wholesale on reconnect. sessChanged
	// is closed and recreated on every session transition to wake
	// waiters.
	sessMu      sync.RWMutex
	sess        *session
	sessChanged chan struct{}
	fatalErr    error // permanent reconnect failure (e.g. auth)
	closedFlag  bool  // set by Close under sessMu; blocks new sessions
	nextSessID  uint64
	kick        chan struct{} // reconnect requests, buffered 1
	supWg       sync.WaitGroup
	loopsWg     sync.WaitGroup // recv+heartbeat loops of all sessions

	baseCtx    context.Context
	baseCancel context.CancelFunc

	sendMu sync.Mutex // serializes frame writes, as the reference does

	slotsMu sync.Mutex
	slots   map[uint16]chan struct{} // per-command in-flight semaphore

	pendingMu sync.Mutex
	pending   map[pendingRequest]chan *wire.Response

	stateMu     sync.RWMutex
	account     Account
	hasAccount  bool
	symbols     map[string]*Symbol
	symbolByID  map[int64]string
	quotes      map[string]Quote
	subscribed  map[string]bool // symbol names with a live subscription
	onQuote     func(Quote)
	onSpec      func(SymbolSpec)
	onReconnect func()

	done           chan struct{}
	closeOnce      sync.Once
	accountChanges chan struct{}
	lastTrace      atomic.Pointer[wireTrace]
}

// session is one established transport: a connection, its session
// key, and the loops serving it. dead is closed when the receive
// loop exits.
type pendingRequest struct {
	session *session
	command uint16
}

type restoreSessionKey struct{}

type session struct {
	restoring        bool // guarded by Client.sessMu
	lastActivity     atomic.Int64
	id               uint64
	conn             *ws.Conn
	key              []byte
	loginReply       LoginReplyObservation
	loginCorrelation *LoginTailCorrelation
	received         atomic.Uint64
	unsolicited      atomic.Uint64
	heartbeatEchoes  atomic.Uint64
	receiveErr       error // published by closing dead
	dead             chan struct{}
	frames           *wireTrace
}

// Dial resolves the server, connects, performs the auth handshake and
// login, starts the receive and heartbeat loops, and loads the account
// and symbol list. If any step fails the connection is torn down and
// an error is returned.
func Dial(ctx context.Context, cfg Config) (*Client, error) {
	return dial(ctx, cfg, true)
}

// dial can skip the market catalog for an account-only session.
func dial(ctx context.Context, cfg Config, market bool) (*Client, error) {
	cfg = cfg.withDefaults()
	if cfg.Login == 0 {
		return nil, errors.New("mtapi: Config.Login is required")
	}
	if !validLoginField(cfg.Password, 472) {
		return nil, errors.New("mtapi: Config.Password is required")
	}
	if !validLoginField(cfg.Server, 256) || cfg.Host == "" {
		return nil, errors.New("mtapi: explicit Server and Host are required")
	}

	c := &Client{
		cfg:         cfg,
		sessChanged: make(chan struct{}),
		kick:        make(chan struct{}, 1),
		slots:       make(map[uint16]chan struct{}),
		pending:     make(map[pendingRequest]chan *wire.Response),
		symbols:     make(map[string]*Symbol),
		symbolByID:  make(map[int64]string),
		quotes:      make(map[string]Quote),
		subscribed:  make(map[string]bool),
		done:        make(chan struct{}),
	}
	if !market {
		c.accountChanges = make(chan struct{}, 1)
	}
	c.baseCtx, c.baseCancel = context.WithCancel(context.Background())

	sess, err := c.establish(ctx)
	if err != nil {
		c.baseCancel()
		return nil, err
	}
	c.installSession(sess)

	if cfg.AutoReconnect {
		c.supWg.Add(1)
		go c.reconnectSupervisor()
	}

	if !cfg.AutoReconnect {
		c.cfg.Password = ""
		clear(c.cfg.compareKey[:])
	}
	if _, err := c.Account(ctx); err != nil {
		c.Close()
		return nil, fmt.Errorf("mtapi: load account: %w", err)
	}
	if market {
		if _, err := c.Symbols(ctx); err != nil {
			c.Close()
			return nil, fmt.Errorf("mtapi: load symbols: %w", err)
		}
	}
	return c, nil
}

func validLoginField(value string, maxBytes int) bool {
	return value != "" && len(value) <= maxBytes && utf8.ValidString(value) &&
		!strings.ContainsRune(value, 0) && len(wire.EncodeUTF16LE(value)) <= maxBytes
}

// establish dials a fresh transport and performs the auth handshake
// and login on it. The returned session is not installed yet. When
// the address came from the directory cache and the connection is
// refused, the stale entry is evicted and resolution is retried
// once — broker IP rotations heal at the next dial.
func (c *Client) establish(ctx context.Context) (*session, error) {
	var conn *ws.Conn
	for pass := 0; ; pass++ {
		addrs, cacheManaged, err := c.cfg.resolveAddrs(ctx)
		if err != nil {
			return nil, err
		}
		// Try every access point in directory order until one
		// accepts the connection: a server's first listed point is
		// not necessarily reachable (brokers publish points that
		// are dead, or even private addresses leaked from their
		// internal network), and the reference terminal fails over
		// in exactly this way. Failover covers the transport dial
		// only - once a point is connected, an auth or login
		// failure is final, so credential errors are never retried
		// against other points.
		var dialErr error
		for _, addr := range addrs {
			conn, dialErr = ws.Dial(ctx, addr, "/terminal", ws.Options{
				TLSConfig: c.cfg.TLSConfig,
				Authority: c.cfg.authority,
				Timeout:   c.cfg.Timeout,
			})
			if dialErr == nil {
				break
			}
		}
		if conn != nil {
			break
		}
		if cacheManaged && pass == 0 && c.cfg.Directory != nil {
			c.cfg.Directory.invalidateServer(c.cfg.Server)
			continue
		}
		return nil, SafeDiagnostic("connect", connError(dialErr)).failure(ErrConnection)
	}
	c.sessMu.Lock()
	c.nextSessID++
	sess := &session{id: c.nextSessID, conn: conn, dead: make(chan struct{})}
	if c.cfg.traceAccount {
		sess.frames = &wireTrace{started: time.Now(), commands: make(map[uint16]CommandObservation)}
		if c.cfg.compareAccount {
			sess.frames.control = new([wireTraceLimit]FrameObservation)
		}
		c.lastTrace.Store(sess.frames)
	}
	c.sessMu.Unlock()

	if err := c.authOn(ctx, sess); err != nil {
		conn.Close()
		return nil, err
	}
	if err := c.loginOn(ctx, sess); err != nil {
		conn.Close()
		return nil, err
	}
	sess.lastActivity.Store(time.Now().UnixNano())
	return sess, nil
}

// installSession makes sess the live session and starts its
// receive and heartbeat loops. It refuses when the client is
// already closed (the caller then owns and closes the session).
func (c *Client) installSession(sess *session) bool {
	c.sessMu.Lock()
	if c.closedFlag {
		c.sessMu.Unlock()
		return false
	}
	c.sess = sess
	close(c.sessChanged)
	c.sessChanged = make(chan struct{})
	c.sessMu.Unlock()

	c.loopsWg.Add(2)
	go c.recvLoop(sess)
	go c.heartbeatLoop(sess)
	return true
}

// currentSession returns the live session, or nil while down.
func (c *Client) currentSession() *session {
	c.sessMu.RLock()
	defer c.sessMu.RUnlock()
	return c.sess
}

// waitSession returns the live session, waiting for a reconnect
// when none is up. Without AutoReconnect a dead session is final
// (the client is closing or closed) and ErrClosed is returned.
func (c *Client) waitSession(ctx context.Context) (*session, error) {
	for {
		c.sessMu.RLock()
		sess, changed, fatal := c.sess, c.sessChanged, c.fatalErr
		restoring := sess != nil && sess.restoring
		c.sessMu.RUnlock()
		pinned, _ := ctx.Value(restoreSessionKey{}).(*session)
		if pinned != nil && pinned != sess {
			return nil, ErrClosed
		}
		if sess != nil && (!restoring || pinned == sess) {
			return sess, nil
		}
		if fatal != nil {
			return nil, fatal
		}
		if !c.cfg.AutoReconnect {
			return nil, ErrClosed
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-c.done:
			return nil, ErrClosed
		}
	}
}

// resolveAddrs determines the "host:port" access points of the
// configured server, in the directory's order. It also reports
// whether the answer came from the directory cache (the dial path
// uses this for stale-entry eviction).
func (cfg Config) resolveAddrs(ctx context.Context) (addrs []string, cacheManaged bool, err error) {
	if len(cfg.addresses) > 0 {
		return cfg.addresses, false, nil
	}
	if cfg.Host != "" {
		host := cfg.Host
		if _, _, serr := net.SplitHostPort(host); serr != nil {
			host = net.JoinHostPort(host, "443")
		}
		return []string{host}, false, nil
	}
	var ips []string
	if cfg.Directory != nil {
		ips, cacheManaged, err = cfg.Directory.resolveIPs(ctx, cfg.Server, cfg.HTTPClient)
	} else {
		ips, err = FindServerIPs(ctx, cfg.Server, cfg.HTTPClient)
	}
	if err != nil {
		return nil, false, err
	}
	if len(ips) == 0 {
		return nil, false, fmt.Errorf("%w: %q has no access points", ErrServerNotFound, cfg.Server)
	}
	addrs = make([]string, 0, len(ips))
	for _, ip := range ips {
		if _, _, serr := net.SplitHostPort(ip); serr != nil {
			ip = net.JoinHostPort(ip, "443")
		}
		addrs = append(addrs, ip)
	}
	return addrs, cacheManaged, nil
}

// Login returns the account number this client is logged in as.
func (c *Client) Login() uint64 { return c.cfg.Login }

// Server returns the configured server name.
func (c *Client) Server() string { return c.cfg.Server }

// Close tears down the client, stopping any reconnect activity.
// It is safe to call more than once.
func (c *Client) Close() error {
	c.closeOnce.Do(func() {
		c.sessMu.Lock()
		c.closedFlag = true
		sess := c.sess
		c.sessMu.Unlock()
		close(c.done)
		c.baseCancel()
		if sess != nil {
			sess.conn.Close()
		}
	})
	c.supWg.Wait()
	c.loopsWg.Wait()
	return nil
}

// Done closes when an account-only client loses its session or is shut down.
func (c *Client) Done() <-chan struct{} { return c.done }

func (c *Client) isDone() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

// authOn performs the command-0 handshake on sess: a 64-byte zero
// payload encrypted with the static key; the response body carries
// the session key at offset 66 (after a 2-byte sub-tag and a
// 64-byte session token).
func (c *Client) authOn(ctx context.Context, sess *session) error {
	if err := c.sendEncryptedOn(sess, wire.CmdAuth, make([]byte, 64)); err != nil {
		return err
	}
	resp, err := c.recvHandshake(ctx, sess, cryptox.StaticKey, "handshake", wire.CmdAuth)
	if err != nil {
		return err
	}
	if resp.ResCode != 0 {
		return responseDiagnostic("handshake", "command_rejected", resp).failure(nil)
	}
	if len(resp.Body) != 98 {
		return responseDiagnostic("handshake", "invalid_body", resp).failure(nil)
	}
	sess.key = append([]byte(nil), resp.Body[66:]...)
	return nil
}

// loginOn performs the command-28 login on sess with the 912-byte
// payload: password (UTF-16LE) at offset 4, server name at 480 with
// its character count at 476, login (uint64) at 736.
func (c *Client) loginOn(ctx context.Context, sess *session) error {
	payload := make([]byte, 912)
	pw := wire.EncodeUTF16LE(c.cfg.Password)
	defer clear(pw)
	defer clear(payload)
	copy(payload[4:476], pw)
	name := wire.EncodeUTF16LE(c.cfg.Server)
	binary.LittleEndian.PutUint32(payload[476:480], uint32(len(name)/2))
	copy(payload[480:736], name)
	binary.LittleEndian.PutUint64(payload[736:744], c.cfg.Login)

	if err := c.sendEncryptedOn(sess, wire.CmdLogin, payload); err != nil {
		return err
	}
	resp, err := c.recvHandshake(ctx, sess, sess.key, "login", wire.CmdLogin)
	if err != nil {
		return err
	}
	switch resp.ResCode {
	case 0:
		if len(resp.Body) != 168 {
			return responseDiagnostic("login", "invalid_body", resp).failure(nil)
		}
	case 3: // Sign-in rejected by WebTerminal.
		return responseDiagnostic("login", "login_rejected", resp).failure(errors.Join(ErrAuth, ErrLoginRejected))
	default:
		return responseDiagnostic("login", "command_rejected", resp).failure(nil)
	}
	sess.loginReply = observeLoginReply(resp.Body, c.cfg.Login)
	if c.cfg.compareAccount && c.cfg.compareKey != [32]byte{} {
		sess.loginCorrelation = correlateLoginTail(resp.Body[160:], c.cfg.compareKey)
	}
	return nil
}

func correlateLoginTail(tail []byte, key [32]byte) *LoginTailCorrelation {
	mac := hmac.New(sha256.New, key[:])
	mac.Write([]byte("mt5-opaque-login-tail:"))
	mac.Write(tail)
	return &LoginTailCorrelation{KeyID: sha256.Sum256(key[:]), Tag: [32]byte(mac.Sum(nil))}
}

func observeLoginReply(body []byte, requested uint64) LoginReplyObservation {
	observation := LoginReplyObservation{Bytes: len(body), TrailingU64: "unavailable"}
	if len(body) == 168 {
		switch binary.LittleEndian.Uint64(body[160:]) {
		case 0:
			observation.TrailingU64 = "zero"
		case requested:
			observation.TrailingU64 = "matches_request"
		default:
			observation.TrailingU64 = "differs_from_request"
		}
	}
	return observation
}

func (c *Client) recvHandshake(ctx context.Context, sess *session, key []byte, stage string, expected uint16) (*wire.Response, error) {
	rctx, cancel := context.WithTimeout(ctx, c.cfg.Timeout)
	defer cancel()
	for skipped := 0; ; skipped++ {
		msg, err := sess.conn.Recv(rctx)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				err = ErrTimeout
			} else if !errors.Is(err, context.Canceled) {
				err = ErrConnection
			}
			d := SafeDiagnostic(stage, err)
			d.Generation, d.Expected = sess.id, &expected
			return nil, d.failure(err)
		}
		resp, err := sess.decodeMessage(msg, key, stage)
		if err != nil {
			return nil, err
		}
		if trace := sess.frames; trace != nil {
			trace.receive(resp, len(msg), resp.CmdID == expected)
		}
		if resp.CmdID == expected {
			return resp, nil
		}
		if expected == wire.CmdLogin && isSystemNotice(resp) && skipped < 8 {
			sess.unsolicited.Add(1)
			continue
		}
		d := responseDiagnostic(stage, "unexpected_command", resp)
		d.Expected = &expected
		return nil, d.failure(nil)
	}
}

func responseDiagnostic(stage, class string, resp *wire.Response) Diagnostic {
	size := len(resp.Body)
	return Diagnostic{
		Stage: stage, Class: class, Generation: resp.Generation,
		Command: &resp.CmdID, Status: &resp.ResCode, BodyBytes: &size,
	}
}

func isSystemNotice(resp *wire.Response) bool {
	return resp.CmdID == wire.CmdSystem && resp.ResCode == 0 && len(resp.Body) == 4
}

func (s *session) decodeMessage(msg, key []byte, stage string) (*wire.Response, error) {
	s.received.Add(1)
	d := Diagnostic{Stage: stage, Generation: s.id, FrameBytes: len(msg)}
	if len(msg) < 8 {
		d.Class = "header_size"
		return nil, d.failure(nil)
	}
	declared, direction := binary.LittleEndian.Uint32(msg[:4]), binary.LittleEndian.Uint32(msg[4:8])
	d.DeclaredBytes, d.Direction = &declared, &direction
	if declared == 0 || uint64(declared) != uint64(len(msg)-8) {
		d.Class = "payload_size"
		return nil, d.failure(nil)
	}
	if direction != wire.ResponseDirection {
		d.Class = "direction"
		return nil, d.failure(nil)
	}
	pt, err := cryptox.AESDecrypt(key, msg[8:])
	if err != nil {
		d.Class = "ciphertext"
		if errors.Is(err, cryptox.ErrInvalidPadding) {
			d.Class = "padding"
		}
		return nil, d.failure(nil)
	}
	resp := wire.ParseResponse(pt)
	if resp == nil {
		d.Class = "response_envelope"
		return nil, d.failure(nil)
	}
	resp.Generation = s.id
	return resp, nil
}

// ---------------------------------------------------------------------------
// Session plumbing
// ---------------------------------------------------------------------------

// sendEncryptedOn builds, encrypts (session key) and sends one
// command on a specific session.
func (c *Client) sendEncryptedOn(sess *session, cmdID uint16, payload []byte) error {
	switch cmdID {
	case wire.CmdAuth, wire.CmdLogin,
		wire.CmdAccount,
		wire.CmdPositions,
		wire.CmdDeals,
		wire.CmdSymbols,
		wire.CmdSubscribe,
		wire.CmdRates,
		wire.CmdSpecInfo,
		wire.CmdHeartbeat,
		wire.CmdLogout:
		// Monitoring-only commands.
	default:
		return errors.New("mtapi: command forbidden by monitoring-only policy")
	}

	var rb [2]byte
	if _, err := rand.Read(rb[:]); err != nil {
		return err
	}
	plain := wire.BuildCommand(rb[0], rb[1], cmdID, payload)
	key := sess.key
	if cmdID == wire.CmdAuth {
		if key != nil {
			return authError("authentication already started")
		}
		key = cryptox.StaticKey
	}
	enc, err := cryptox.AESEncrypt(key, plain)
	if err != nil {
		return err
	}
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	select {
	case <-sess.dead:
		return connError(errors.New("session is down"))
	default:
	}
	frame := wire.PackWire(enc)
	if trace := sess.frames; trace != nil {
		trace.add("tx", cmdID, len(frame), len(payload), false, false)
	}
	if err := sess.conn.Send(frame); err != nil {
		return connError(err)
	}
	return nil
}

// sendEncrypted sends one command on the live session, waiting for
// a reconnect when the client is configured for it.
func (c *Client) sendEncrypted(ctx context.Context, cmdID uint16, payload []byte) error {
	sess, err := c.waitSession(ctx)
	if err != nil {
		return err
	}
	return c.sendEncryptedOn(sess, cmdID, payload)
}

// sendAndWait sends a command and waits for the response with the
// expected command id. Requests are serialized per command id.
// Every command routed here is an idempotent read or subscription,
// so with AutoReconnect an attempt interrupted by a drop is
// retried on the new session until the context ends.
func (c *Client) sendAndWait(ctx context.Context, cmdID uint16, payload []byte, expected uint16) (*wire.Response, error) {
	release, err := c.acquireSlot(ctx, expected)
	if err != nil {
		return nil, err
	}
	defer release()

	for {
		resp, retry, err := c.sendAndWaitOnce(ctx, cmdID, payload, expected)
		if err != nil {
			return nil, err
		}
		if !retry {
			if resp == nil {
				return nil, fmt.Errorf(
					"mtapi: empty response for command %d", cmdID,
				)
			}

			if resp.CmdID != expected {
				return nil, fmt.Errorf(
					"mtapi: unexpected response command %d, expected %d",
					resp.CmdID, expected,
				)
			}

			if resp.ResCode != 0 {
				return nil, responseDiagnostic("read", "command_rejected", resp).failure(nil)
			}

			return resp, nil
		}
	}
}

// sendAndWaitOnce is one attempt of sendAndWait. retry is true when
// the attempt was interrupted by a session drop and the caller may
// resend on a new session.
func (c *Client) sendAndWaitOnce(ctx context.Context, cmdID uint16, payload []byte, expected uint16) (resp *wire.Response, retry bool, err error) {
	sess, err := c.waitSession(ctx)
	if err != nil {
		return nil, false, err
	}

	ch := make(chan *wire.Response, 1)
	request := pendingRequest{sess, expected}
	c.pendingMu.Lock()
	c.pending[request] = ch
	c.pendingMu.Unlock()
	defer func() {
		c.pendingMu.Lock()
		delete(c.pending, request)
		c.pendingMu.Unlock()
	}()

	if err := c.sendEncryptedOn(sess, cmdID, payload); err != nil {
		sess.conn.Close()
		<-sess.dead
		if c.cfg.AutoReconnect && ctx.Value(restoreSessionKey{}) == nil && !c.isDone() {
			return nil, true, nil
		}
		return nil, false, err
	}

	rctx, cancel := context.WithTimeout(ctx, c.cfg.Timeout)
	defer cancel()
	select {
	case resp := <-ch:
		return resp, false, nil
	case <-sess.dead:
		if c.cfg.AutoReconnect && ctx.Value(restoreSessionKey{}) == nil && !c.isDone() {
			return nil, true, nil
		}
		if sess.receiveErr != nil {
			return nil, false, sess.receiveErr
		}
		return nil, false, ErrClosed
	case <-rctx.Done():
		sess.conn.Close()
		<-sess.dead
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		return nil, false, fmt.Errorf("%w: command %d", ErrTimeout, cmdID)
	case <-c.done:
		select {
		case <-sess.dead:
			if sess.receiveErr != nil {
				return nil, false, sess.receiveErr
			}
		default:
		}
		return nil, false, ErrClosed
	}
}

// acquireSlot takes the per-command in-flight semaphore.
func (c *Client) acquireSlot(ctx context.Context, cmd uint16) (func(), error) {
	c.slotsMu.Lock()
	sem, ok := c.slots[cmd]
	if !ok {
		sem = make(chan struct{}, 1)
		c.slots[cmd] = sem
	}
	c.slotsMu.Unlock()

	select {
	case sem <- struct{}{}:
		return func() { <-sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.done:
		return nil, ErrClosed
	}
}

// recvLoop dispatches incoming messages for one session: pending
// requests first, then the push handlers (quotes, trade events,
// symbol specs). All other commands are notifications the
// reference also ignores. A fatal receive error ends the session.
func (c *Client) recvLoop(sess *session) {
	defer c.loopsWg.Done()
	defer c.onSessionDeath(sess)
	for {
		msg, err := sess.conn.Recv(c.baseCtx)
		if err != nil {
			return
		}
		resp, err := sess.decodeMessage(msg, sess.key, "read")
		if err != nil {
			sess.receiveErr = err
			return
		}
		sess.lastActivity.Store(time.Now().UnixNano())
		reply := c.dispatchPending(sess, resp, len(msg))
		if reply {
			continue
		}
		if resp.CmdID == wire.CmdHeartbeat && len(resp.Body) == 0 && resp.ResCode == 0 {
			sess.heartbeatEchoes.Add(1)
			continue
		}
		sess.unsolicited.Add(1)
		if resp.ResCode != 0 {
			continue
		}
		switch resp.CmdID {
		case wire.CmdAcctUpdate, wire.CmdPosUpdate:
			if c.accountChanges != nil {
				select {
				case c.accountChanges <- struct{}{}:
				default:
				}
			}
		case wire.CmdQuotes:
			c.handleQuote(resp.Body)
		case wire.CmdSymbolSpec:
			c.handleSpec(resp.Body)
		default:
			// System notices carry no financial state this client tracks.
		}
	}
}

// onSessionDeath retires a session whose receive loop has exited:
// it wakes the session's waiters and either asks the supervisor for
// a reconnect (AutoReconnect) or shuts the client down.
func (c *Client) onSessionDeath(sess *session) {
	sess.conn.Close()

	c.sessMu.Lock()
	wasLive := c.sess == sess
	if wasLive {
		c.stateMu.Lock()
		c.hasAccount = false
		clear(c.quotes)
		clear(c.symbols)
		clear(c.symbolByID)
		c.stateMu.Unlock()
		c.sess = nil
		close(c.sessChanged)
		c.sessChanged = make(chan struct{})
	}
	c.sessMu.Unlock()
	close(sess.dead)

	if c.isDone() || !wasLive {
		return
	}
	if c.cfg.AutoReconnect {
		select {
		case c.kick <- struct{}{}:
		default:
		}
	} else {
		c.shutdown()
	}
}

// dispatchPending delivers resp to a waiting request, if any.
func (c *Client) dispatchPending(sess *session, resp *wire.Response, frameSize int) bool {
	request := pendingRequest{sess, resp.CmdID}
	c.pendingMu.Lock()
	ch, ok := c.pending[request]
	if ok {
		delete(c.pending, request)
	}
	c.pendingMu.Unlock()
	if trace := sess.frames; trace != nil {
		trace.receive(resp, frameSize, ok)
	}
	if !ok {
		return false
	}
	select {
	case ch <- resp:
	default:
	}
	return true
}

// heartbeatLoop sends the command-51 heartbeat every 3 seconds
// for one session, the interval the reference uses.
func (c *Client) heartbeatLoop(sess *session) {
	defer c.loopsWg.Done()
	t := time.NewTicker(3 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-sess.dead:
			return
		case now := <-t.C:
			last := max(sess.lastActivity.Load(), sess.conn.LastPong())
			if now.Sub(time.Unix(0, last)) > 30*time.Second ||
				sess.conn.Ping() != nil ||
				c.sendEncryptedOn(sess, wire.CmdHeartbeat, nil) != nil {
				sess.conn.Close()
				return
			}
		}
	}
}

// shutdown closes the client after a fatal receive error when
// AutoReconnect is off.
func (c *Client) shutdown() {
	c.closeOnce.Do(func() {
		c.sessMu.Lock()
		c.closedFlag = true
		sess := c.sess
		c.sessMu.Unlock()
		close(c.done)
		c.baseCancel()
		if sess != nil {
			sess.conn.Close()
		}
	})
}

// reconnectSupervisor re-establishes the session after a drop,
// with backoff (1s doubling to a 30s cap), until the client is
// closed. A handshake or login failure is permanent: retrying
// cannot fix credentials, so it is recorded as the client's fatal
// error and surfaced to waiting callers.
func (c *Client) reconnectSupervisor() {
	defer c.supWg.Done()
	backoff := time.Second
	for {
		select {
		case <-c.done:
			return
		case <-c.kick:
		}

		for {
			if c.isDone() {
				return
			}
			attemptCtx, cancel := context.WithCancel(c.baseCtx)
			sess, err := c.establish(attemptCtx)
			if err == nil {
				sess.restoring = true
				if !c.installSession(sess) {
					sess.conn.Close()
					cancel()
					return
				}
				err = c.restoreSession(context.WithValue(attemptCtx, restoreSessionKey{}, sess))
				if err == nil {
					c.sessMu.Lock()
					if c.sess == sess {
						sess.restoring = false
						close(c.sessChanged)
						c.sessChanged = make(chan struct{})
					} else {
						err = ErrClosed
					}
					c.sessMu.Unlock()
				}
				if err == nil {
					cancel()
					backoff = time.Second
					c.fireOnReconnect()
					break
				}
				// The fresh session failed to restore: retire it
				// and treat the attempt as failed.
				sess.conn.Close()
				<-sess.dead
				select {
				case <-c.kick:
				default:
				}
			}
			cancel()
			if err != nil && errors.Is(err, ErrAuth) {
				c.sessMu.Lock()
				c.fatalErr = err
				close(c.sessChanged)
				c.sessChanged = make(chan struct{})
				c.sessMu.Unlock()
				return
			}
			select {
			case <-time.After(backoff/2 + time.Duration(random.Int64N(int64(backoff/2)))):
			case <-c.done:
				return
			}
			backoff = min(backoff*2, 30*time.Second)
		}
	}
}

// restoreSession rebuilds the volatile state on a fresh session:
// stale quotes and trade-fed caches are dropped, the account and
// symbol list are reloaded, and subscriptions are re-sent (symbol
// ids may differ on the new session, so names are re-resolved).
func (c *Client) restoreSession(ctx context.Context) error {
	c.stateMu.Lock()
	c.quotes = make(map[string]Quote)
	names := make([]string, 0, len(c.subscribed))
	for name := range c.subscribed {
		names = append(names, name)
	}
	c.stateMu.Unlock()

	if _, err := c.Account(ctx); err != nil {
		return err
	}
	if _, err := c.Symbols(ctx); err != nil {
		return err
	}
	if len(names) > 0 {
		if err := c.Subscribe(ctx, names...); err != nil {
			return err
		}
	}
	return nil
}

// fireOnReconnect invokes the registered reconnect callback.
func (c *Client) fireOnReconnect() {
	c.stateMu.RLock()
	cb := c.onReconnect
	c.stateMu.RUnlock()
	if cb != nil {
		callSafely(cb)
	}
}

// OnReconnect registers a callback invoked after a session has
// been re-established and subscriptions restored (AutoReconnect
// only). Callbacks must not block. Pass nil to clear.
func (c *Client) OnReconnect(fn func()) {
	c.stateMu.Lock()
	c.onReconnect = fn
	c.stateMu.Unlock()
}

// OnQuote registers the callback for quote pushes. Callbacks run on
// the receive goroutine and must not block. Pass nil to clear.
func (c *Client) OnQuote(fn func(Quote)) {
	c.stateMu.Lock()
	c.onQuote = fn
	c.stateMu.Unlock()
}

// OnSpec registers the callback for symbol specification pushes.
// Callbacks run on the receive goroutine and must not block. Pass nil
// to clear.
func (c *Client) OnSpec(fn func(SymbolSpec)) {
	c.stateMu.Lock()
	c.onSpec = fn
	c.stateMu.Unlock()
}

// callSafely invokes a user callback, swallowing panics as the
// reference swallows callback exceptions.
func callSafely(fn func()) {
	defer func() { _ = recover() }()
	fn()
}
