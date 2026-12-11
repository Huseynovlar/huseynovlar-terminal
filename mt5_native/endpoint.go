package mtapi

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/voorz/mtapi/internal/ws"
)

// Endpoint is an operator-approved WebTerminal access point for one broker
// server. The TLS name is independent of the address and account server name.
type Endpoint struct {
	Address string `json:"address"`
	TLSName string `json:"tls_name"`
}

func (e Endpoint) Validate() error {
	host, port, err := net.SplitHostPort(e.Address)
	if err != nil || len(e.Address) > 260 {
		return errors.New("mtapi: invalid endpoint address")
	}
	number, err := strconv.ParseUint(port, 10, 16)
	if err != nil || number == 0 || port != strconv.FormatUint(number, 10) || !validDNSName(e.TLSName) {
		return errors.New("mtapi: invalid endpoint port or TLS name")
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if !publicAddress(ip) {
			return errors.New("mtapi: forbidden endpoint address")
		}
	} else if !validDNSName(host) {
		return errors.New("mtapi: invalid endpoint host")
	}
	return nil
}

func validDNSName(name string) bool {
	if len(name) > 253 || !strings.ContainsRune(name, '.') {
		return false
	}
	lastLabel := ""
	for _, label := range strings.Split(name, ".") {
		if len(label) < 1 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, char := range label {
			if !(char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' || char == '-') {
				return false
			}
		}
		lastLabel = label
	}
	// Reject literals, split-horizon names and common private TLDs.
	switch strings.ToLower(lastLabel) {
	case "local", "localhost", "internal", "onion", "arpa":
		return false
	}
	return lastLabel[0] >= 'A' && lastLabel[0] <= 'Z' || lastLabel[0] >= 'a' && lastLabel[0] <= 'z'
}

var nonPublicRanges = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}
var globalIPv6 = netip.MustParsePrefix("2000::/3")

func publicAddress(address netip.Addr) bool {
	ip := address.Unmap()
	if ip.Zone() != "" || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Is6() && !globalIPv6.Contains(ip) {
		return false
	}
	for _, prefix := range nonPublicRanges {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

// PublicDNSAnswers rejects an entire result if any answer is unsafe.
func PublicDNSAnswers(ips []netip.Addr) bool {
	if len(ips) == 0 || len(ips) > 16 {
		return false
	}
	for _, ip := range ips {
		if !publicAddress(ip) {
			return false
		}
	}
	return true
}

func (e Endpoint) addresses(ctx context.Context) ([]string, error) {
	if err := e.Validate(); err != nil {
		return nil, err
	}
	host, port, _ := net.SplitHostPort(e.Address)
	if ip, err := netip.ParseAddr(host); err == nil {
		return []string{net.JoinHostPort(ip.String(), port)}, nil
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || !PublicDNSAnswers(ips) {
		return nil, errors.New("mtapi: endpoint DNS unavailable or contains a forbidden address")
	}
	addresses := make([]string, 0, len(ips))
	for _, ip := range ips {
		addresses = append(addresses, net.JoinHostPort(ip.String(), port))
	}
	return addresses, nil
}

// DialAccount authenticates one generation on an approved endpoint. A caller
// must establish a fresh client after a drop and validate its first snapshot.
func (e Endpoint) DialAccount(ctx context.Context, login uint64, password, server string) (*Client, error) {
	return e.dial(ctx, login, password, server, false, false, false, [32]byte{})
}

// DialAccountWithTrace enables bounded metadata starting with the handshake.
func (e Endpoint) DialAccountWithTrace(ctx context.Context, login uint64, password, server string) (*Client, error) {
	return e.dial(ctx, login, password, server, false, true, false, [32]byte{})
}

// DialAccountForComparison additionally retains decoded float slots for the
// isolated diagnostic probe. The gateway uses DialAccountWithTrace instead.
func (e Endpoint) DialAccountForComparison(ctx context.Context, login uint64, password, server string, key [32]byte) (*Client, error) {
	return e.dial(ctx, login, password, server, false, true, true, key)
}

// CheckWebTerminal proves reachability of /terminal over validated TLS.
// It sends no application commands and cannot confirm a server name or mode.
func (e Endpoint) CheckWebTerminal(ctx context.Context) error {
	addresses, err := e.addresses(ctx)
	if err != nil {
		return err
	}
	for _, address := range addresses {
		conn, err := ws.Dial(ctx, address, "/terminal", ws.Options{
			TLSConfig: &tls.Config{ServerName: e.TLSName, MinVersion: tls.VersionTLS12},
			Authority: e.Address, Timeout: 5 * time.Second,
		})
		if err == nil {
			conn.Close()
			return nil
		}
		if ctx.Err() != nil {
			break
		}
	}
	return errors.New("mtapi: TLS WebTerminal upgrade unavailable")
}

// DialMarket is used by the isolated protocol probe.
func (e Endpoint) DialMarket(ctx context.Context, login uint64, password, server string) (*Client, error) {
	return e.dial(ctx, login, password, server, true, false, false, [32]byte{})
}

func (e Endpoint) dial(ctx context.Context, login uint64, password, server string, market, trace, compare bool, key [32]byte) (*Client, error) {
	addresses, err := e.addresses(ctx)
	if err != nil {
		return nil, err
	}
	cfg := Config{
		Host: addresses[0], addresses: addresses, authority: e.Address, traceAccount: trace,
		TLSConfig: &tls.Config{ServerName: e.TLSName, MinVersion: tls.VersionTLS12},
		Login:     login, Password: password, Server: server,
		compareAccount: compare,
		compareKey:     key,
	}
	return dial(ctx, cfg, market)
}
