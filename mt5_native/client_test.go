package mtapi_test

import (
	"bufio"
	"bytes"
	"compress/zlib"
	"context"
	"crypto/sha1"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/voorz/mtapi"
	"github.com/voorz/mtapi/internal/cryptox"
	"github.com/voorz/mtapi/internal/wire"
)

// fakeMT5 is an in-process MT5 access server speaking just enough of
// the protocol to exercise Dial and the read APIs end to end.
type fakeMT5 struct {
	t                *testing.T
	sessionKey       []byte
	mu               sync.Mutex
	gotLogin         uint64
	gotPassword      string
	subscribed       []uint32
	skipPositions    atomic.Bool
	positionRequests atomic.Int64
	loginResult      atomic.Uint32
	loginOverride    atomic.Pointer[[]byte]

	// Reconnect test hooks.
	curConn    net.Conn
	loginCount int
}

// dropConn abruptly closes the current client connection,
// simulating a transport failure.
func (f *fakeMT5) dropConn() {
	f.mu.Lock()
	conn := f.curConn
	f.mu.Unlock()
	if conn != nil {
		conn.Close()
	}
}

func (f *fakeMT5) logins() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.loginCount
}

func (f *fakeMT5) respond(cmdID uint16, body []byte) []byte {
	plain := make([]byte, 5+len(body))
	binary.LittleEndian.PutUint16(plain[0:2], cmdID)
	binary.LittleEndian.PutUint16(plain[2:4], cmdID)
	if cmdID == wire.CmdLogin {
		plain[4] = byte(f.loginResult.Load())
	}
	copy(plain[5:], body)
	key := f.sessionKey
	if cmdID == wire.CmdAuth {
		key = cryptox.StaticKey
	}
	enc, err := cryptox.AESEncrypt(key, plain)
	if err != nil {
		f.t.Errorf("encrypt response: %v", err)
		return nil
	}
	frame := wire.PackWire(enc)
	binary.LittleEndian.PutUint32(frame[4:8], 0) // observed broker-to-client direction
	return frame
}

func (f *fakeMT5) accountBody() []byte {
	body := make([]byte, 816)
	body[0] = mtapi.AccountKindDemo
	binary.LittleEndian.PutUint32(body[1:5], 0x0008) // investor mode
	binary.LittleEndian.PutUint64(body[9:17], math.Float64bits(1000.5))
	binary.LittleEndian.PutUint64(body[17:25], math.Float64bits(45.25))
	copy(body[25:89], wire.EncodeUTF16LE("USD"))
	binary.LittleEndian.PutUint32(body[93:97], 500)    // leverage (field 7)
	binary.LittleEndian.PutUint16(body[353:355], 6230) // server build (field 9)
	return body
}

func (f *fakeMT5) symbolsBody() []byte {
	var rec bytes.Buffer
	binary.Write(&rec, binary.LittleEndian, uint32(1))
	mh := make([]byte, 526)
	copy(mh[0:64], wire.EncodeUTF16LE("EURUSD"))
	binary.LittleEndian.PutUint32(mh[192:196], 5)  // digits
	binary.LittleEndian.PutUint32(mh[196:200], 42) // symbol id
	rec.Write(mh)
	var zbuf bytes.Buffer
	zw := zlib.NewWriter(&zbuf)
	zw.Write(rec.Bytes())
	zw.Close()
	return append([]byte{0, 0, 0, 0}, zbuf.Bytes()...)
}

func (f *fakeMT5) quoteBody() []byte {
	body := make([]byte, wire.QuoteSchema.Size())
	binary.LittleEndian.PutUint32(body[0:4], 42)
	binary.LittleEndian.PutUint64(body[12:20], math.Float64bits(108523))
	binary.LittleEndian.PutUint64(body[20:28], math.Float64bits(108545))
	return body
}

func (f *fakeMT5) handle(conn io.ReadWriter, r *bufio.Reader) {
	key := cryptox.StaticKey
	for {
		opcode, payload, err := srvReadFrame(r)
		if err != nil || opcode == 8 {
			return
		}
		if opcode == 9 {
			if srvWriteFrame(conn, true, 0xA, payload) != nil {
				return
			}
			continue
		}
		if opcode != 2 || len(payload) <= 8 {
			return
		}
		if int(binary.LittleEndian.Uint32(payload[:4])) != len(payload)-8 ||
			binary.LittleEndian.Uint32(payload[4:8]) != 1 {
			f.t.Error("invalid client command framing")
			return
		}
		plain, err := cryptox.AESDecrypt(key, payload[8:])
		if err != nil || len(plain) < 4 {
			return
		}
		cmd := binary.LittleEndian.Uint16(plain[2:4])
		for _, msg := range f.dispatch(cmd, plain) {
			if srvWriteFrame(conn, true, 0x2, msg) != nil {
				return
			}
		}
		if cmd == wire.CmdAuth {
			key = f.sessionKey
		}
	}
}

func (f *fakeMT5) dispatch(cmd uint16, plain []byte) [][]byte {
	switch cmd {
	case wire.CmdAuth:
		body := make([]byte, 66, 98)
		body = append(body, f.sessionKey...)
		return [][]byte{f.respond(cmd, body)}
	case wire.CmdLogin:
		if override := f.loginOverride.Load(); override != nil {
			return [][]byte{*override}
		}
		payload := plain[4:]
		f.mu.Lock()
		f.gotLogin = binary.LittleEndian.Uint64(payload[736:744])
		f.gotPassword = wire.DecodeUTF16LE(payload[4:476])
		f.loginCount++
		f.mu.Unlock()
		return [][]byte{f.respond(wire.CmdSystem, make([]byte, 4)), f.respond(cmd, make([]byte, 168))}
	case wire.CmdAccount:
		return [][]byte{f.respond(cmd, f.accountBody())}
	case wire.CmdSymbols:
		return [][]byte{f.respond(cmd, f.symbolsBody())}
	case wire.CmdSubscribe:
		n := binary.LittleEndian.Uint32(plain[4:8])
		f.mu.Lock()
		for i := uint32(0); i < n; i++ {
			f.subscribed = append(f.subscribed, binary.LittleEndian.Uint32(plain[8+4*i:12+4*i]))
		}
		f.mu.Unlock()
		return [][]byte{f.respond(wire.CmdQuotes, f.quoteBody())}
	case wire.CmdPositions:
		f.positionRequests.Add(1)
		if f.skipPositions.Swap(false) {
			return nil
		}
		return [][]byte{f.respond(cmd, make([]byte, 8))}
	case wire.CmdDeals:
		return [][]byte{f.respond(cmd, make([]byte, 8))}
	case wire.CmdRates:
		body := make([]byte, 48)
		binary.LittleEndian.PutUint32(body[0:4], uint32(time.Now().Truncate(time.Minute).Unix()))
		for _, offset := range []int{4, 12, 20, 28} {
			binary.LittleEndian.PutUint64(body[offset:offset+8], math.Float64bits(1.085))
		}
		return [][]byte{f.respond(cmd, body)}
	case wire.CmdHeartbeat:
		return nil
	}
	return nil
}

// --- server-side frame helpers (tests only) ---

func srvReadFrame(r *bufio.Reader) (byte, []byte, error) {
	h := make([]byte, 2)
	if _, err := io.ReadFull(r, h); err != nil {
		return 0, nil, err
	}
	opcode := h[0] & 0x0F
	masked := h[1]&0x80 != 0
	length := uint64(h[1] & 0x7F)
	if length == 126 {
		ext := make([]byte, 2)
		io.ReadFull(r, ext)
		length = uint64(binary.BigEndian.Uint16(ext))
	} else if length == 127 {
		ext := make([]byte, 8)
		io.ReadFull(r, ext)
		length = binary.BigEndian.Uint64(ext)
	}
	var mask [4]byte
	if masked {
		io.ReadFull(r, mask[:])
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i&3]
		}
	}
	return opcode, payload, nil
}

func srvWriteFrame(w io.Writer, fin bool, opcode byte, payload []byte) error {
	b0 := opcode
	if fin {
		b0 |= 0x80
	}
	hdr := []byte{b0}
	switch {
	case len(payload) < 126:
		hdr = append(hdr, byte(len(payload)))
	case len(payload) < 65536:
		hdr = append(hdr, 126, 0, 0)
		binary.BigEndian.PutUint16(hdr[2:4], uint16(len(payload)))
	default:
		hdr = append(hdr, 127, 0, 0, 0, 0, 0, 0, 0, 0)
		binary.BigEndian.PutUint64(hdr[2:10], uint64(len(payload)))
	}
	if _, err := w.Write(hdr); err != nil {
		return err
	}
	_, err := w.Write(payload)
	return err
}

func startFakeMT5(t *testing.T) (*fakeMT5, string, *tls.Config) {
	f := &fakeMT5{t: t, sessionKey: bytes.Repeat([]byte{0x42}, 32)}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("Sec-WebSocket-Key")
		sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		hj := w.(http.Hijacker)
		conn, rw, err := hj.Hijack()
		if err != nil {
			t.Errorf("hijack: %v", err)
			return
		}
		defer conn.Close()
		f.mu.Lock()
		f.curConn = conn
		f.mu.Unlock()
		rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
			base64.StdEncoding.EncodeToString(sum[:]) + "\r\n\r\n")
		rw.Flush()
		f.handle(conn, rw.Reader)
	})
	srv := httptest.NewTLSServer(handler)
	roots := x509.NewCertPool()
	roots.AddCert(srv.Certificate())
	tlsConfig := &tls.Config{
		RootCAs:    roots,
		MinVersion: tls.VersionTLS12,
	}
	t.Cleanup(srv.Close)
	return f, strings.TrimPrefix(srv.URL, "https://"), tlsConfig
}

func TestDialEndToEnd(t *testing.T) {
	fake, addr, tlsConfig := startFakeMT5(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	client, err := mtapi.Dial(ctx, mtapi.Config{
		Login:     12345,
		Password:  "pw123",
		Server:    "Fake-MT5",
		Host:      addr,
		TLSConfig: tlsConfig,
	})
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer client.Close()

	fake.mu.Lock()
	if fake.gotLogin != 12345 || fake.gotPassword != "pw123" {
		t.Fatalf("server saw login=%d password=%q", fake.gotLogin, fake.gotPassword)
	}
	fake.mu.Unlock()

	acct, err := client.Account(ctx)
	if err != nil {
		t.Fatalf("Account: %v", err)
	}
	if acct.Login != 12345 || acct.Balance != 1000.5 || acct.Credit != 45.25 || acct.Equity != nil ||
		acct.Margin != nil || acct.FreeMargin != nil || acct.Profit != nil || acct.Currency != "USD" ||
		acct.Leverage != 500 || !acct.Access.InvestorMode || acct.Access.TradeDisabled || acct.Access.ReadOnly ||
		acct.Access.Kind != mtapi.AccountKindDemo || acct.LoginReply.TrailingU64 != "zero" {
		t.Fatalf("account = %+v", acct)
	}

	symbols, err := client.Symbols(ctx)
	if err != nil {
		t.Fatalf("Symbols: %v", err)
	}
	sym, ok := symbols["EURUSD"]
	if !ok || sym.ID != 42 || sym.Digits != 5 {
		t.Fatalf("symbols = %+v", symbols)
	}

	quote, err := client.SubscribeQuote(ctx, "EURUSD")
	if err != nil {
		t.Fatalf("SubscribeQuote: %v", err)
	}
	if quote.Bid != 1.08523 || quote.Ask != 1.08545 {
		t.Fatalf("quote = %+v", quote)
	}

	positions, err := client.Positions(ctx)
	if err != nil || len(positions) != 0 {
		t.Fatalf("positions = %v, %v", positions, err)
	}
	deals, err := client.Deals(ctx, time.Time{}, time.Time{})
	if err != nil || len(deals) != 0 {
		t.Fatalf("deals = %v, %v", deals, err)
	}
	candles, err := client.Candles(ctx, "EURUSD", mtapi.TFM1, 10)
	if err != nil || len(candles) != 1 || candles[0].Open != 1.085 {
		t.Fatalf("candles = %+v, %v", candles, err)
	}
}

func TestDialReportsExplicitBrokerLoginRejection(t *testing.T) {
	fake, addr, tlsConfig := startFakeMT5(t)
	fake.loginResult.Store(3)
	client, err := mtapi.Dial(context.Background(), mtapi.Config{
		Login: 12345, Password: "fixture", Server: "Fake-MT5", Host: addr, TLSConfig: tlsConfig,
	})
	if client != nil || !errors.Is(err, mtapi.ErrLoginRejected) || !errors.Is(err, mtapi.ErrAuth) {
		t.Fatalf("expected explicit authentication rejection, got client=%v err=%v", client != nil, err)
	}
}

func TestLoginRejectsUnexpectedResponseAndInvalidSuccessBody(t *testing.T) {
	for _, tc := range []struct {
		name    string
		command uint16
		status  uint32
		size    int
		class   string
	}{
		{"wrong command", wire.CmdAccount, 0, 816, "unexpected_command"},
		{"invalid notice", wire.CmdSystem, 0, 5, "unexpected_command"},
		{"short success", wire.CmdLogin, 0, 167, "invalid_body"},
		{"server unavailable", wire.CmdLogin, 2, 0, "command_rejected"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, addr, tlsConfig := startFakeMT5(t)
			f.loginResult.Store(tc.status)
			override := f.respond(tc.command, make([]byte, tc.size))
			f.loginOverride.Store(&override)
			client, err := mtapi.Dial(context.Background(), mtapi.Config{
				Login: 12345, Password: "fixture", Server: "Fake-MT5", Host: addr, TLSConfig: tlsConfig,
			})
			d := mtapi.SafeDiagnostic("unknown", err)
			if client != nil || err == nil || errors.Is(err, mtapi.ErrLoginRejected) ||
				d.Stage != "login" || d.Class != tc.class || d.Generation != 1 ||
				d.Command == nil || *d.Command != tc.command || d.Status == nil || *d.Status != byte(tc.status) {
				t.Fatalf("unexpected login result: client=%v err=%v diagnostic=%+v", client != nil, err, d)
			}
		})
	}
}

func TestDialBadPasswordShape(t *testing.T) {
	// A wrong-shaped config must fail before any network activity.
	_, err := mtapi.Dial(context.Background(), mtapi.Config{Server: "X"})
	if err == nil {
		t.Fatal("expected error for missing login/password")
	}
}
