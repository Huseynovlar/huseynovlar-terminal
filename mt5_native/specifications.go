package mtapi

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"math/big"
	"time"

	"github.com/voorz/mtapi/internal/wire"
)

// FinancialSymbolSpec is the checked financial subset of the command 18
// full-symbol record. Account group overrides are separate from this record.
type FinancialSymbolSpec struct {
	Name, BaseCurrency, ProfitCurrency, MarginCurrency string
	ID                                                 int64
	Digits, CalcMode                                   int
	ContractSize, TickSize, TickValue                  float64
	InitialMargin, MaintenanceMargin, HedgedMargin     float64
	MarginFlags                                        uint32
	InitialRates, MaintenanceRates                     [8]float64
}

var ErrSymbolSpec = errors.New("mtapi: unsupported or inconsistent full symbol specification")

func decodeFinancialSymbolSpec(body []byte) (FinancialSymbolSpec, error) {
	const fullRecordSize = 3068
	if len(body) != 4+fullRecordSize || binary.LittleEndian.Uint32(body) != 1 {
		return FinancialSymbolSpec{}, ErrSymbolSpec
	}
	r := body[4:]
	s := FinancialSymbolSpec{
		Name: wire.DecodeUTF16LE(r[:64]), BaseCurrency: wire.DecodeUTF16LE(r[1276:1308]),
		ProfitCurrency: wire.DecodeUTF16LE(r[1308:1340]), MarginCurrency: wire.DecodeUTF16LE(r[1340:1372]),
		ID: int64(binary.LittleEndian.Uint32(r[1412:])), Digits: int(binary.LittleEndian.Uint32(r[1392:])),
		CalcMode: int(binary.LittleEndian.Uint32(r[1468:])), ContractSize: f64At(r, 1456), TickSize: f64At(r, 1448),
		TickValue: f64At(r, 1440), MarginFlags: binary.LittleEndian.Uint32(r[1904:]),
		InitialMargin: f64At(r, 1908), MaintenanceMargin: f64At(r, 1916), HedgedMargin: f64At(r, 2060),
	}
	if s.Name == "" || s.ID == 0 || s.Digits > 12 || s.CalcMode > 255 ||
		s.ContractSize <= 0 || s.TickSize <= 0 {
		return FinancialSymbolSpec{}, ErrSymbolSpec
	}
	for i := range s.InitialRates {
		s.InitialRates[i] = f64At(r, 1924+8*i)
		s.MaintenanceRates[i] = f64At(r, 1988+8*i)
	}
	for _, value := range []float64{s.ContractSize, s.TickSize, s.TickValue, s.InitialMargin, s.MaintenanceMargin, s.HedgedMargin} {
		if !nonnegativeFinite(value) {
			return FinancialSymbolSpec{}, ErrSymbolSpec
		}
	}
	for i, value := range s.InitialRates {
		if !nonnegativeFinite(value) || !nonnegativeFinite(s.MaintenanceRates[i]) {
			return FinancialSymbolSpec{}, ErrSymbolSpec
		}
	}
	return s, nil
}

func nonnegativeFinite(value float64) bool {
	return value >= 0 && !math.IsInf(value, 0)
}

// FinancialSpecification reads a complete spec and rejects a symbol mapping
// that changed while the request was in flight.
func (c *Client) FinancialSpecification(ctx context.Context, name string) (FinancialSymbolSpec, error) {
	symbol, ok := c.Symbol(name)
	if !ok {
		return FinancialSymbolSpec{}, ErrSymbolNotFound
	}
	payload := make([]byte, 8)
	binary.LittleEndian.PutUint32(payload, 1)
	binary.LittleEndian.PutUint32(payload[4:], uint32(symbol.ID))
	resp, err := c.sendAndWait(ctx, wire.CmdSpecInfo, payload, wire.CmdSpecInfo)
	if err != nil {
		return FinancialSymbolSpec{}, err
	}
	spec, err := decodeFinancialSymbolSpec(resp.Body)
	c.sessMu.RLock()
	defer c.sessMu.RUnlock()
	current, exists := c.Symbol(name)
	if err != nil || c.sess == nil || c.sess.id != resp.Generation ||
		!exists || current.ID != symbol.ID || spec.Name != name || spec.ID != symbol.ID || spec.Digits != symbol.Digits {
		return FinancialSymbolSpec{}, ErrSymbolSpec
	}
	return spec, nil
}

// QuoteConversion returns an exact directional conversion from a fresh
// currency pair. A liability uses the rate required to buy the source currency.
func QuoteConversion(quote Quote, spec FinancialSymbolSpec, from, to string, liability bool, now time.Time, maxAge time.Duration) (*big.Rat, bool) {
	if spec.ID != quote.SymbolID || spec.Name != quote.Symbol || spec.Digits < 0 || spec.Digits > 12 ||
		quote.RawBid <= 0 || quote.RawAsk < quote.RawBid || now.Sub(quote.Time) < 0 || now.Sub(quote.Time) > maxAge {
		return nil, false
	}
	scale := int64(math.Pow10(spec.Digits))
	switch {
	case spec.BaseCurrency == from && spec.ProfitCurrency == to:
		raw := quote.RawBid
		if liability {
			raw = quote.RawAsk
		}
		return big.NewRat(raw, scale), true
	case spec.BaseCurrency == to && spec.ProfitCurrency == from:
		raw := quote.RawAsk
		if liability {
			raw = quote.RawBid
		}
		return big.NewRat(scale, raw), true
	default:
		return nil, false
	}
}
