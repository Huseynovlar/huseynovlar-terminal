package mtapi

import (
	"context"
	"time"

	"github.com/voorz/mtapi/internal/wire"
)

// Account fetches the current account state (command 3) and caches
// it. The cached copy is also available via CachedAccount.
func (c *Client) Account(ctx context.Context) (Account, error) {
	resp, err := c.sendAndWait(ctx, wire.CmdAccount, nil, wire.CmdAccount)
	if err != nil {
		return Account{}, err
	}
	acct, err := parseAccount(resp.Body)
	if err != nil {
		return Account{}, responseDiagnostic("account", "invalid_body", resp).failure(err)
	}
	acct.Login = c.cfg.Login
	acct.Observation.Generation = resp.Generation
	c.sessMu.RLock()
	defer c.sessMu.RUnlock()
	if c.sess == nil || c.sess.id != resp.Generation {
		return Account{}, ErrClosed
	}
	acct.LoginReply = c.sess.loginReply
	c.stateMu.Lock()
	c.account = acct
	c.hasAccount = true
	c.stateMu.Unlock()
	return acct, nil
}

// WireCounters returns metadata for the current session only.
func (c *Client) WireCounters() SessionCounters {
	s := c.currentSession()
	if s == nil {
		return SessionCounters{}
	}
	return SessionCounters{Generation: s.id, Received: s.received.Load(), Unsolicited: s.unsolicited.Load()}
}

// CachedAccount returns the most recently fetched account without a
// network round trip. The second result reports whether an account
// has been loaded (Dial loads one, so a live client always has).
func (c *Client) CachedAccount() (Account, bool) {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()
	return c.account, c.hasAccount
}

// parseAccount decodes the fixed record used by the official WebTerminal.
// Field 1 is a bitmask, 4 is credit, and 16 and 17 are stop-out thresholds.
func parseAccount(body []byte) (Account, error) {
	vals, err := validatedAccountValues(body)
	if err != nil {
		return Account{}, err
	}
	flags := uint32(vals.Int(1))
	return Account{
		Observation:       AccountObservation{BodyBytes: len(body), WireFlags: flags},
		Balance:           vals.Float(3),
		Credit:            vals.Float(4),
		Currency:          vals.Str(5),
		CurrencyDigits:    uint32(vals.Uint(6)),
		StopOutThresholds: [2]float64{vals.Float(16), vals.Float(17)},
		Name:              vals.Str(8),
		Leverage:          int(vals.Int(7)),
		Server:            vals.Str(10),
		ServerBuild:       uint16(vals.Uint(9)),
		Company:           vals.Str(11),
		Access: AccountAccess{
			Kind: uint8(vals.Uint(0)), Flags: flags,
			InvestorMode: flags&0x0008 != 0, TradeDisabled: flags&0x0004 != 0,
			ReadOnly: flags&0x0200 != 0, PasswordReset: flags&0x0400 != 0,
		},
	}, nil
}

// timeFromUnix preserves UTC and leaves absent timestamps unset.
func timeFromUnix(ts int64) time.Time {
	if ts <= 0 || ts > 253402300799 {
		return time.Time{}
	}
	return time.Unix(ts, 0).UTC()
}
