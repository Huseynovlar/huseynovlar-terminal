// Package ws is a minimal WebSocket client (RFC 6455, client side)
// implementing exactly what the MT5 WebSocket protocol needs: a TLS
// connection to wss://host:port/terminal, binary messages, and
// ping/pong keepalive frames. It exists so the library stays free of
// external dependencies.
//
// Behaviour mirrors the reference implementation's use of the Python
// websockets library: no automatic pings (the protocol has its own
// heartbeat command), automatic pongs in reply to server pings, and
// one complete message delivered per Recv call.
package ws

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// maxMessageSize caps one assembled message. The largest legitimate
// protocol message (the compressed symbol list) is far below this.
const maxMessageSize = 8 << 20

// ErrClosed is returned by Send and Recv after the connection breaks
// or Close is called.
var ErrClosed = errors.New("ws: connection closed")

// Options controls Dial.
type Options struct {
	// TLSConfig allows a verified name distinct from the TCP peer.
	TLSConfig *tls.Config
	// Authority is the logical host:port used by HTTP upgrade.
	Authority string
	Origin    string
	// Authorization and Scope are sent only to the explicitly dialed TLS peer.
	Authorization string
	Scope         string
	// Text selects UTF-8 JSON framing for the Stage 7 transport.
	Text bool
	// ReadLimit lowers the maximum frame and assembled message size.
	ReadLimit int
	// Timeout bounds the TCP+TLS+handshake phase. Default 15s.
	Timeout time.Duration
}

// Conn is one WebSocket connection. Send is safe for concurrent use;
// Recv must be called from a single goroutine.
type Conn struct {
	conn      net.Conn
	br        *bufio.Reader
	lastPong  atomic.Int64
	text      bool
	readLimit int

	wmu    sync.Mutex
	closed bool
	cmu    sync.Mutex
}

// Dial connects to wss://addr/path and performs the WebSocket
// handshake.
func Dial(ctx context.Context, addr, path string, opts Options) (*Conn, error) {
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	tlsConf := opts.TLSConfig
	if tlsConf == nil {
		tlsConf = &tls.Config{MinVersion: tls.VersionTLS12}
	} else {
		tlsConf = tlsConf.Clone()
	}
	if tlsConf.InsecureSkipVerify {
		return nil, errors.New("ws: insecure TLS forbidden")
	}
	if tlsConf.MinVersion < tls.VersionTLS12 {
		tlsConf.MinVersion = tls.VersionTLS12
	}
	if tlsConf.ServerName == "" {
		if host, _, err := net.SplitHostPort(addr); err == nil {
			tlsConf.ServerName = host
		}
	}

	d := &net.Dialer{Timeout: timeout}
	raw, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("ws: dial %s: %w", addr, err)
	}
	tlsConn := tls.Client(raw, tlsConf)
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		raw.Close()
		return nil, fmt.Errorf("ws: TLS handshake with %s: %w", addr, err)
	}

	c := &Conn{conn: tlsConn, br: bufio.NewReader(tlsConn), text: opts.Text, readLimit: opts.ReadLimit}
	authority := opts.Authority
	if authority == "" {
		authority = addr
	}
	origin := opts.Origin
	if origin == "" {
		origin = "https://" + authority
	}
	if strings.ContainsAny(authority+path+origin+opts.Authorization+opts.Scope, "\r\n") {
		raw.Close()
		return nil, errors.New("ws: invalid upgrade request")
	}
	headers := make(http.Header)
	if opts.Authorization != "" {
		headers.Set("Authorization", opts.Authorization)
	}
	if opts.Scope != "" {
		headers.Set("X-Monitor-Scope", opts.Scope)
	}
	if err := c.handshake(ctx, authority, path, origin, headers, timeout); err != nil {
		tlsConn.Close()
		return nil, err
	}
	return c, nil
}

func (c *Conn) handshake(ctx context.Context, addr, path, origin string, requestHeaders http.Header, timeout time.Duration) error {
	keyBytes := make([]byte, 16)
	if _, err := rand.Read(keyBytes); err != nil {
		return err
	}
	key := base64.StdEncoding.EncodeToString(keyBytes)

	var sb strings.Builder
	fmt.Fprintf(&sb, "GET %s HTTP/1.1\r\n", path)
	fmt.Fprintf(&sb, "Host: %s\r\n", addr)
	sb.WriteString("Upgrade: websocket\r\n")
	sb.WriteString("Connection: Upgrade\r\n")
	fmt.Fprintf(&sb, "Sec-WebSocket-Key: %s\r\n", key)
	sb.WriteString("Sec-WebSocket-Version: 13\r\n")
	if origin != "" {
		fmt.Fprintf(&sb, "Origin: %s\r\n", origin)
	}
	if err := requestHeaders.Write(&sb); err != nil {
		return err
	}
	sb.WriteString("\r\n")

	deadline := time.Now().Add(timeout)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	c.conn.SetDeadline(deadline)
	defer c.conn.SetDeadline(time.Time{})
	stop := context.AfterFunc(ctx, func() { c.conn.Close() })
	defer stop()
	if _, err := io.WriteString(c.conn, sb.String()); err != nil {
		return fmt.Errorf("ws: send handshake: %w", err)
	}

	status, headers, err := readHTTPHead(c.br)
	if err != nil {
		return fmt.Errorf("ws: read handshake response: %w", err)
	}
	if status != 101 {
		return fmt.Errorf("ws: handshake rejected with HTTP status %d", status)
	}
	if !strings.EqualFold(headers["upgrade"], "websocket") ||
		!headerContainsToken(headers["connection"], "upgrade") ||
		headers["sec-websocket-extensions"] != "" || headers["sec-websocket-protocol"] != "" {
		return errors.New("ws: invalid upgrade headers")
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	wantAccept := base64.StdEncoding.EncodeToString(sum[:])
	if got := headers["sec-websocket-accept"]; got != wantAccept {
		return errors.New("ws: invalid Sec-WebSocket-Accept")
	}
	return nil
}

func headerContainsToken(value, expected string) bool {
	for _, token := range strings.Split(value, ",") {
		if strings.EqualFold(strings.TrimSpace(token), expected) {
			return true
		}
	}
	return false
}

// readHTTPHead reads an HTTP response head from br, returning the
// status code and a lower-cased header map.
func readHTTPHead(br *bufio.Reader) (int, map[string]string, error) {
	statusLine, err := readLine(br)
	if err != nil {
		return 0, nil, err
	}
	var status int
	if _, err := fmt.Sscanf(statusLine, "HTTP/1.1 %d", &status); err != nil {
		return 0, nil, errors.New("ws: malformed status line")
	}
	headers := make(map[string]string)
	for count := 0; count < 64; count++ {
		line, err := readLine(br)
		if err != nil {
			return 0, nil, err
		}
		if line == "" {
			return status, headers, nil
		}
		if k, v, ok := strings.Cut(line, ":"); ok {
			headers[strings.ToLower(strings.TrimSpace(k))] = strings.TrimSpace(v)
		}
	}
	return 0, nil, errors.New("ws: too many HTTP headers")
}

func readLine(br *bufio.Reader) (string, error) {
	line, err := br.ReadSlice('\n')
	if err != nil {
		return "", err
	}
	return strings.TrimRight(string(line), "\r\n"), nil
}

// Send writes one message in the configured mode.
func (c *Conn) Send(data []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if c.isClosed() {
		return ErrClosed
	}
	return c.writeFrame(c.dataOpcode(), data)
}

func (c *Conn) dataOpcode() byte {
	if c.text {
		return 0x1
	}
	return 0x2
}

// Recv returns the next complete message, reassembling fragmented
// messages and answering pings along the way. The context deadline
// bounds the wait; on expiry the returned error wraps ctx.Err().
func (c *Conn) Recv(ctx context.Context) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if dl, ok := ctx.Deadline(); ok {
		c.conn.SetReadDeadline(dl)
		defer c.conn.SetReadDeadline(time.Time{})
		stop := context.AfterFunc(ctx, func() { c.conn.Close() })
		defer stop()
	}
	var msg []byte
	fragmented := false
	limit := c.messageLimit()
	for {
		fin, opcode, payload, err := c.readFrame()
		if err != nil {
			c.markClosed()
			if isTimeout(err) && ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		switch opcode {
		case 0x9: // ping -> pong
			c.wmu.Lock()
			_ = c.writeFrame(0xA, payload)
			c.wmu.Unlock()
		case 0xA:
			c.lastPong.Store(time.Now().UnixNano())
		case 0x8: // close
			c.markClosed()
			return nil, ErrClosed
		case 0x0, c.dataOpcode():
			if (opcode == 0x0) != fragmented || len(payload) > limit-len(msg) {
				return nil, errors.New("ws: invalid or oversized fragmented message")
			}
			if opcode != 0 && fin {
				return c.message(payload)
			}
			msg = append(msg, payload...)
			if fin {
				return c.message(msg)
			}
			fragmented = true
		default:
			return nil, fmt.Errorf("ws: unexpected opcode %d", opcode)
		}
	}
}

func (c *Conn) messageLimit() int {
	if c.readLimit > 0 {
		return min(c.readLimit, maxMessageSize)
	}
	return maxMessageSize
}

func (c *Conn) message(payload []byte) ([]byte, error) {
	if c.text && !utf8.Valid(payload) {
		return nil, errors.New("ws: invalid UTF-8 text frame")
	}
	return payload, nil
}

// Close tears down the socket immediately, including any pending writes.
func (c *Conn) Close() error {
	c.markClosed()
	return c.conn.Close()
}

func (c *Conn) LastPong() int64 { return c.lastPong.Load() }

func (c *Conn) Ping() error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if c.isClosed() {
		return ErrClosed
	}
	return c.writeFrame(0x9, nil)
}

func (c *Conn) isClosed() bool {
	c.cmu.Lock()
	defer c.cmu.Unlock()
	return c.closed
}

func (c *Conn) markClosed() {
	c.cmu.Lock()
	c.closed = true
	c.cmu.Unlock()
}

// writeFrame writes one FIN-set frame with a client mask.
func (c *Conn) writeFrame(opcode byte, payload []byte) error {
	c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	defer c.conn.SetWriteDeadline(time.Time{})
	var hdr [14]byte
	hdr[0] = 0x80 | opcode
	n := len(payload)
	hdrLen := 2
	switch {
	case n < 126:
		hdr[1] = 0x80 | byte(n)
	case n < 65536:
		hdr[1] = 0x80 | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		hdrLen = 4
	default:
		hdr[1] = 0x80 | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		hdrLen = 10
	}
	var mask [4]byte
	if _, err := rand.Read(mask[:]); err != nil {
		return err
	}
	copy(hdr[hdrLen:hdrLen+4], mask[:])
	hdrLen += 4
	if _, err := c.conn.Write(hdr[:hdrLen]); err != nil {
		return err
	}
	if n == 0 {
		return nil
	}
	masked := make([]byte, n)
	for i, b := range payload {
		masked[i] = b ^ mask[i&3]
	}
	_, err := c.conn.Write(masked)
	return err
}

// readFrame reads one frame, returning its FIN flag, opcode and
// (unmasked) payload.
func (c *Conn) readFrame() (bool, byte, []byte, error) {
	var h [2]byte
	if _, err := io.ReadFull(c.br, h[:]); err != nil {
		return false, 0, nil, err
	}
	fin := h[0]&0x80 != 0
	opcode := h[0] & 0x0F
	masked := h[1]&0x80 != 0
	length := uint64(h[1] & 0x7F)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	if masked || h[0]&0x70 != 0 || (opcode >= 0x8 && (!fin || length > 125)) {
		return false, 0, nil, errors.New("ws: invalid server frame")
	}
	if length > uint64(c.messageLimit()) {
		return false, 0, nil, errors.New("ws: frame exceeds size limit")
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(c.br, payload); err != nil {
		return false, 0, nil, err
	}
	return fin, opcode, payload, nil
}

func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}
