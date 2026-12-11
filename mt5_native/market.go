package mtapi

import (
	"bytes"
	"compress/flate"
	"compress/zlib"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"time"

	"github.com/voorz/mtapi/internal/wire"
)

// Symbols fetches the full symbol list (command 34, compressed) and
// replaces the cached list. It returns a copy of the cache keyed by
// symbol name.
func (c *Client) Symbols(ctx context.Context) (map[string]Symbol, error) {
	resp, err := c.sendAndWait(ctx, wire.CmdSymbols, nil, wire.CmdSymbols)
	if err != nil {
		return nil, err
	}
	// Parse before taking any session or state locks.
	symbols := map[string]Symbol{}
	if len(resp.Body) != 0 {
		symbols, err = parseSymbols(resp.Body)
		if err != nil {
			return nil, err
		}
	}
	c.sessMu.RLock()
	defer c.sessMu.RUnlock()
	if c.sess == nil || c.sess.id != resp.Generation {
		return nil, ErrClosed
	}
	// Some broker clusters answer command 34 with an empty body:
	// their web-terminal line serves no symbol directory at all
	// (observed on RoboForex-ECN, TradeMaxGlobal-Demo and
	// XMGlobal-MT5 access servers, 2026-11). Treat that as an
	// empty directory instead of failing the session: the account,
	// positions and deals channels of such a session stay usable,
	// and symbol-dependent features degrade to their fallbacks.
	c.stateMu.Lock()
	c.symbols = make(map[string]*Symbol, len(symbols))
	c.symbolByID = make(map[int64]string, len(symbols))
	out := make(map[string]Symbol, len(symbols))
	for name, sym := range symbols {
		s := sym
		c.symbols[name] = &s
		c.symbolByID[s.ID] = name
		out[name] = s
	}
	c.stateMu.Unlock()
	return out, nil
}

// Symbol returns the cached description of one symbol.
func (c *Client) Symbol(name string) (Symbol, bool) {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()
	s, ok := c.symbols[name]
	if !ok {
		return Symbol{}, false
	}
	return *s, true
}

// parseSymbols decompresses and parses the command-34 body: a 4-byte
// header, a zlib stream holding a uint32 count followed by that many
// "Mh" records.
func parseSymbols(body []byte) (map[string]Symbol, error) {
	if len(body) < 4 {
		return nil, fmt.Errorf("mtapi: symbols response too short: %d bytes", len(body))
	}
	raw, err := inflate(body[4:])
	if err != nil {
		return nil, fmt.Errorf("mtapi: decompress symbols: %w", err)
	}
	if len(raw) < 4 {
		return nil, fmt.Errorf("mtapi: symbol list too short: %d bytes", len(raw))
	}
	size := wire.SymbolSchema.Size()
	count, err := recordCount(raw, size)
	if err != nil || len(raw) != 4+count*size {
		return nil, fmt.Errorf("mtapi: malformed symbol directory")
	}
	out := make(map[string]Symbol, count)
	ids := make(map[int64]bool, count)
	off := 4
	for range count {
		vals, next, err := wire.ParseSeriesStrict(raw, wire.SymbolSchema, off)
		if err != nil {
			return nil, err
		}
		off = next
		name, id, digits := vals.Str(0), vals.Int(3), vals.Int(2)
		if _, duplicate := out[name]; duplicate || name == "" || ids[id] || id <= 0 || digits > 12 {
			return nil, fmt.Errorf("mtapi: invalid or duplicate symbol")
		}
		ids[id] = true
		out[name] = Symbol{Name: name, ID: id, Digits: int(digits), CalcMode: int(vals.Int(5))}
	}
	return out, nil
}

const maxSymbolBytes = 12 << 20

// inflate accepts the two observed formats and rejects partial or oversized output.
func inflate(data []byte) ([]byte, error) {
	reader, err := zlib.NewReader(bytes.NewReader(data))
	if err != nil {
		reader = flate.NewReader(bytes.NewReader(data))
	}
	defer reader.Close()
	raw, err := io.ReadAll(io.LimitReader(reader, maxSymbolBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxSymbolBytes {
		return nil, fmt.Errorf("mtapi: symbol directory exceeds size limit")
	}
	return raw, nil
}

// Subscribe sends a quote subscription (command 7) for the given
// symbols. It does not wait for quotes; use Quote to read them as
// they arrive, or SubscribeQuote to wait for one symbol's first
// quote. Unknown symbol names are skipped, as in the reference.
func (c *Client) Subscribe(ctx context.Context, symbols ...string) error {
	c.stateMu.RLock()
	ids := make([]uint32, 0, len(symbols))
	names := make([]string, 0, len(symbols))
	for _, name := range symbols {
		if s, ok := c.symbols[name]; ok {
			ids = append(ids, uint32(s.ID))
			names = append(names, name)
		}
	}
	c.stateMu.RUnlock()
	if len(ids) == 0 {
		return nil
	}
	payload := make([]byte, 4+4*len(ids))
	binary.LittleEndian.PutUint32(payload[0:4], uint32(len(ids)))
	for i, id := range ids {
		binary.LittleEndian.PutUint32(payload[4+4*i:8+4*i], id)
	}
	if err := c.sendEncrypted(ctx, wire.CmdSubscribe, payload); err != nil {
		return err
	}
	// Remember the names so a reconnect can restore the
	// subscriptions on the new session (see restoreSession).
	c.stateMu.Lock()
	for _, name := range names {
		c.subscribed[name] = true
	}
	c.stateMu.Unlock()
	return nil
}

// SubscribeQuote subscribes to a symbol and waits for its first
// quote. The wait is bounded by the context and, failing that, the
// configured request timeout.
func (c *Client) SubscribeQuote(ctx context.Context, symbol string) (Quote, error) {
	if _, ok := c.Symbol(symbol); !ok {
		return Quote{}, fmt.Errorf("%w: %s", ErrSymbolNotFound, symbol)
	}
	if err := c.Subscribe(ctx, symbol); err != nil {
		return Quote{}, err
	}
	return c.waitQuote(ctx, symbol)
}

// SubscribeQuotes subscribes to several symbols in one command and
// waits until quotes for all of them have arrived (or the wait
// expires, in which case the quotes received so far are returned).
func (c *Client) SubscribeQuotes(ctx context.Context, symbols []string) (map[string]Quote, error) {
	if err := c.Subscribe(ctx, symbols...); err != nil {
		return nil, err
	}
	deadline, cancel := c.quoteWaitContext(ctx)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		got := make(map[string]Quote, len(symbols))
		for _, name := range symbols {
			if q, ok := c.Quote(name); ok {
				got[name] = q
			}
		}
		if len(got) == len(symbols) {
			return got, nil
		}
		select {
		case <-deadline.Done():
			return got, nil
		case <-tick.C:
		}
	}
}

// Quote returns the latest cached quote for a symbol.
func (c *Client) Quote(symbol string) (Quote, bool) {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()
	q, ok := c.quotes[symbol]
	return q, ok
}

// waitQuote polls the quote cache until a quote for symbol arrives.
func (c *Client) waitQuote(ctx context.Context, symbol string) (Quote, error) {
	deadline, cancel := c.quoteWaitContext(ctx)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		if q, ok := c.Quote(symbol); ok {
			return q, nil
		}
		select {
		case <-deadline.Done():
			if err := ctx.Err(); err != nil {
				return Quote{}, err
			}
			return Quote{}, fmt.Errorf("%w: no quote received for %s", ErrTimeout, symbol)
		case <-tick.C:
		}
	}
}

// quoteWaitContext derives the wait deadline: the caller's context if
// it has one, otherwise the configured request timeout.
func (c *Client) quoteWaitContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if _, ok := ctx.Deadline(); ok {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, c.cfg.Timeout)
}

// handleQuote processes a command-8 push: a stream of 50-byte quote
// records. Prices on the wire are integer-valued floats scaled by
// 10^digits.
func (c *Client) handleQuote(body []byte) {
	const size = 50
	if len(body)%size != 0 || len(body)/size > maxMonitoringRecords {
		return
	}
	arrival := time.Now().UTC()
	for off := 0; off < len(body); off += size {
		record := body[off : off+size]
		symID := int64(binary.LittleEndian.Uint32(record))
		bid, ask := f64At(record, 12), f64At(record, 20)
		if !(bid > 0 && ask >= bid && ask <= 1<<53 && math.Trunc(ask) == ask && math.Trunc(bid) == bid) {
			continue
		}
		rawBid, rawAsk := int64(bid), int64(ask)

		c.stateMu.Lock()
		name, ok := c.symbolByID[symID]
		if !ok {
			c.stateMu.Unlock()
			continue
		}
		sym := c.symbols[name]
		scale := math.Pow10(sym.Digits)
		q := Quote{
			Symbol:   name,
			SymbolID: symID,
			Bid:      float64(rawBid) / scale,
			Ask:      float64(rawAsk) / scale,
			RawBid:   rawBid,
			RawAsk:   rawAsk,
			Time:     arrival,
		}
		c.quotes[name] = q
		cb := c.onQuote
		c.stateMu.Unlock()

		c.signalAccountChange()
		if cb != nil {
			callSafely(func() { cb(q) })
		}
	}
}

// handleSpec processes a command-17 push: the 1696-byte full symbol
// specification. Decoded fields are merged into the cached symbol.
func (c *Client) handleSpec(body []byte) {
	if len(body) != 1696 {
		return
	}
	spec := SymbolSpec{
		Name:         wire.DecodeUTF16LE(body[0:64]),
		TickValue:    f64At(body, 1376),
		TickSize:     f64At(body, 1384),
		ContractSize: f64At(body, 1392),
		Digits:       int(i32At(body, 1168)),
		Point:        f64At(body, 1172),
		Spread:       int(i32At(body, 1368)),
		CalcMode:     int(i32At(body, 1404)),
		Raw:          append([]byte(nil), body...),
	}

	c.stateMu.Lock()
	sym, ok := c.symbols[spec.Name]
	if !ok || spec.Digits != sym.Digits ||
		!(spec.TickSize > 0 && spec.ContractSize > 0 && spec.Point > 0 && spec.TickValue >= 0) ||
		math.IsInf(spec.TickSize, 0) || math.IsInf(spec.ContractSize, 0) || math.IsInf(spec.Point, 0) ||
		math.IsInf(spec.TickValue, 0) {
		c.stateMu.Unlock()
		return
	}
	sym.TickValue = spec.TickValue
	sym.TickSize = spec.TickSize
	sym.ContractSize = spec.ContractSize
	sym.Point = spec.Point
	sym.Spread = spec.Spread
	cb := c.onSpec
	c.stateMu.Unlock()

	if cb != nil {
		callSafely(func() { cb(spec) })
	}
}

// Candles fetches up to count recent candles (command 11) for a
// symbol and timeframe. The request window is sized from count using
// the reference's per-timeframe estimate.
func (c *Client) Candles(ctx context.Context, symbol string, tf Timeframe, count int) ([]Candle, error) {
	if count <= 0 {
		count = 100
	}
	if count > 2000 || tf.String() == "TF?" {
		return nil, fmt.Errorf("mtapi: invalid candle request")
	}
	if _, exists := c.Symbol(symbol); !exists {
		return nil, ErrSymbolNotFound
	}
	now := time.Now().Unix()
	secPer := int64(wire.EstimateSecondsPerCandle(int(tf)))
	from := now - int64(count+10)*secPer
	if now > math.MaxInt32 || from <= 0 {
		return nil, fmt.Errorf("mtapi: candle window is outside the wire range")
	}

	payload := make([]byte, 74)
	name := wire.EncodeUTF16LE(symbol)
	copy(payload[0:64], name)
	binary.LittleEndian.PutUint16(payload[64:66], uint16(tf))
	binary.LittleEndian.PutUint32(payload[66:70], uint32(int32(from)))
	binary.LittleEndian.PutUint32(payload[70:74], uint32(int32(now)))

	resp, err := c.sendAndWait(ctx, wire.CmdRates, payload, wire.CmdRates)
	if err != nil {
		return nil, err
	}
	return decodeCandles(resp.Body, from, now)
}

func decodeCandles(body []byte, from, to int64) ([]Candle, error) {
	if len(body)%wire.CandleSize != 0 || len(body)/wire.CandleSize > maxMonitoringRecords {
		return nil, fmt.Errorf("mtapi: malformed candle response")
	}
	raw := wire.ParseCandles(body)
	out := make([]Candle, 0, len(raw))
	previous := from - 1
	for _, rc := range raw {
		at := int64(rc.Timestamp)
		if !(at > previous && at <= to && rc.Low > 0 && rc.Open >= rc.Low && rc.Close >= rc.Low &&
			rc.High >= rc.Open && rc.High >= rc.Close && !math.IsInf(rc.High, 0) &&
			rc.TickVolume >= 0 && rc.Spread >= 0) {
			return nil, fmt.Errorf("mtapi: invalid or out-of-order candle")
		}
		previous = at
		out = append(out, Candle{
			Time:       timeFromUnix(int64(rc.Timestamp)),
			Timestamp:  int64(rc.Timestamp),
			Open:       rc.Open,
			High:       rc.High,
			Low:        rc.Low,
			Close:      rc.Close,
			TickVolume: rc.TickVolume,
			Spread:     int(rc.Spread),
		})
	}
	return out, nil
}

func f64At(b []byte, off int) float64 {
	return math.Float64frombits(binary.LittleEndian.Uint64(b[off : off+8]))
}

func i32At(b []byte, off int) int32 {
	return int32(binary.LittleEndian.Uint32(b[off : off+4]))
}
