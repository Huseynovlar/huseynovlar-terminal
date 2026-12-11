package gateway

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

var errFinancial = errors.New("missing or invalid verified financial data")
var errHistoryCapacity = errors.New("native history window exceeds the buffered page budget")

type object = map[string]any

const (
	maxFinancialFrame      = 262144
	maxPendingHistoryBytes = 1 << 20
)

// Stage 7 signs Python json.dumps(sort_keys=True, separators=(",", ":")).
// Wire prices and amounts are decimal strings. This avoids differences in
// binary floating-point rendering before the backend validates its models.
func canonicalJSON(payload object) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(payload); err != nil {
		return nil, err
	}
	var result bytes.Buffer
	for _, char := range strings.TrimSuffix(buffer.String(), "\n") {
		switch {
		case char < 127:
			result.WriteRune(char)
		case char <= 0xffff:
			fmt.Fprintf(&result, "\\u%04x", char)
		default:
			high, low := utf16.EncodeRune(char)
			fmt.Fprintf(&result, "\\u%04x\\u%04x", high, low)
		}
	}
	return result.Bytes(), nil
}

func financialDigest(payload object) (string, error) {
	raw, err := canonicalJSON(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

// Account figures stay in the broker's native units. Stage 7 owns currency
// normalization. A value over the supported precision must be reconciled
// upstream rather than rounded into a different posting.
func decimal(value float64, fractionalLimit int) (string, error) {
	if math.IsNaN(value) || math.IsInf(value, 0) || math.Abs(value) >= 1e26 {
		return "", errFinancial
	}
	if value == 0 {
		return "0", nil
	}
	text := strconv.FormatFloat(value, 'f', -1, 64)
	if _, fraction, ok := strings.Cut(text, "."); ok && len(fraction) > fractionalLimit {
		return "", errFinancial
	}
	return text, nil
}

func fields(out object, digits int, values map[string]float64) error {
	for name, value := range values {
		text, err := decimal(value, digits)
		if err != nil {
			return err
		}
		out[name] = text
	}
	return nil
}

func textField(value string, minLength, maxLength int) bool {
	length := utf8.RuneCountInString(value)
	return utf8.ValidString(value) && length >= minLength && length <= maxLength
}

type accountTotals struct {
	Equity, Margin, FreeMargin, FloatingPnL, MarginLevel *float64
	wssOnly                                              bool
	calculated                                           *calculatedTotals
}

func livePayload(capture Capture, totals accountTotals, mode string) (object, error) {
	if (mode != "DEMO" && mode != "REAL") ||
		capture.Positions == nil || capture.Orders == nil || len(capture.Positions) > 4096 || len(capture.Orders) > 4096 ||
		len(capture.Currency) != 3 || strings.IndexFunc(capture.Currency, func(r rune) bool { return r < 'A' || r > 'Z' }) >= 0 ||
		capture.CurrencyDigits > 12 || capture.Leverage <= 0 || capture.ObservedAt.UnixMilli() <= 0 {
		return nil, errFinancial
	}
	payload := object{
		"type": "account.state", "captured_at_ms": capture.ObservedAt.UnixMilli(), "currency": capture.Currency,
		"leverage": capture.Leverage, "is_demo": mode == "DEMO",
	}
	digits := int(capture.CurrencyDigits)
	if err := fields(payload, digits, map[string]float64{"balance": capture.Balance, "credit": capture.Credit}); err != nil {
		return nil, err
	}
	if calc := totals.calculated; calc != nil {
		payload["equity"], payload["margin"], payload["margin_free"] = calc.equity, calc.margin, calc.freeMargin
		payload["profit"], payload["margin_level"] = calc.floating, calc.marginLevel
	} else {
		if totals.Equity == nil || totals.Margin == nil || totals.FreeMargin == nil ||
			totals.FloatingPnL == nil || totals.MarginLevel == nil || *totals.Margin < 0 || *totals.MarginLevel < 0 {
			return nil, errFinancial
		}
		if err := fields(payload, digits, map[string]float64{
			"equity": *totals.Equity, "profit": *totals.FloatingPnL,
			"margin": *totals.Margin, "margin_free": *totals.FreeMargin,
		}); err != nil {
			return nil, err
		}
		if err := fields(payload, 12, map[string]float64{"margin_level": *totals.MarginLevel}); err != nil {
			return nil, err
		}
	}
	positions := make([]object, 0, len(capture.Positions))
	seen := make(map[int64]bool, len(capture.Positions))
	for _, p := range capture.Positions {
		if p.Ticket <= 0 || seen[p.Ticket] || p.Magic == nil && !totals.wssOnly || !textField(p.Symbol, 1, 32) ||
			!textField(p.Comment, 0, 255) || p.Type < 0 || p.Type > 1 || p.Volume <= 0 ||
			p.Price <= 0 || p.PriceCurrent < 0 || p.SL < 0 || p.TP < 0 || p.Time.Unix() <= 0 ||
			p.Time.After(capture.ObservedAt.Add(5*time.Minute)) {
			return nil, errFinancial
		}
		seen[p.Ticket] = true
		row := object{"ticket": p.Ticket, "magic": p.Magic, "type": p.Type, "symbol": p.Symbol,
			"time": p.Time.Unix(), "comment": p.Comment}
		if err := fields(row, 12, map[string]float64{
			"volume": p.Volume, "price_open": p.Price, "price_current": p.PriceCurrent,
			"sl": p.SL, "tp": p.TP, "swap": p.Swap, "profit": p.Profit,
		}); err != nil {
			return nil, err
		}
		positions = append(positions, row)
	}
	orders := make([]object, 0, len(capture.Orders))
	seen = make(map[int64]bool, len(capture.Orders))
	for _, o := range capture.Orders {
		if o.Ticket <= 0 || seen[o.Ticket] || o.Status == nil || *o.Status < 0 || o.Expiration == nil ||
			!textField(o.Symbol, 1, 64) || o.Type < 2 || o.Type > 7 || o.Price <= 0 || o.VolumeCurrent < 0 {
			return nil, errFinancial
		}
		seen[o.Ticket] = true
		// Stage 7 uses Unix zero for a confirmed good-till-cancelled order.
		expires := o.Expiration.Unix()
		if expires < 0 || o.Expiration.Nanosecond() != 0 {
			return nil, errFinancial
		}
		row := object{"ticket": o.Ticket, "symbol": o.Symbol, "type": o.Type, "state": *o.Status,
			"time_expiration": expires}
		if err := fields(row, 12, map[string]float64{"price_open": o.Price, "volume_current": o.VolumeCurrent}); err != nil {
			return nil, err
		}
		if totals.wssOnly {
			if o.SL == nil || o.TP == nil || *o.SL < 0 || *o.TP < 0 {
				return nil, errFinancial
			}
			if err := fields(row, 12, map[string]float64{"sl": *o.SL, "tp": *o.TP}); err != nil {
				return nil, err
			}
		}
		orders = append(orders, row)
	}
	payload["positions"], payload["orders"] = positions, orders
	return payload, nil
}

// A full window is the attester's statement about completeness. A successful
// WebTerminal response by itself does not prove complete deal or order history.
func historyPayloads(page HistoryPage, observed time.Time) ([][]byte, object, error) {
	return buildHistoryPayloads(page, observed, false)
}

func buildHistoryPayloads(page HistoryPage, observed time.Time, wssOnly bool) ([][]byte, object, error) {
	from, until := page.From.Unix(), page.Until.Unix()
	if len(page.Deals) > 16000 || len(page.Orders) > 16000 {
		return nil, nil, errHistoryCapacity
	}
	if page.Deals == nil || page.Orders == nil ||
		from < 0 || from >= until || until-from > 86400 || page.Until.After(observed) ||
		page.From.Nanosecond() != 0 || page.Until.Nanosecond() != 0 {
		return nil, nil, errFinancial
	}
	deals := make([]object, 0, len(page.Deals))
	seen := make(map[int64]bool, len(page.Deals))
	for _, d := range page.Deals {
		if seen[d.Ticket] || d.Ticket <= 0 || d.Order < 0 || d.Position < 0 || d.Magic == nil && !wssOnly ||
			d.Type < 0 || d.Entry < 0 || d.Reason < 0 || !textField(d.Symbol, 0, 64) || !textField(d.Comment, 0, 255) ||
			d.Volume < 0 || d.Price < 0 || !inWindow(d.Time, page) ||
			(d.Type <= 1 && (d.Entry > 3 || d.Symbol == "" || d.Volume <= 0 || d.Price <= 0)) {
			return nil, nil, errFinancial
		}
		seen[d.Ticket] = true
		components := object{}
		if err := fields(components, 12, map[string]float64{
			"profit": d.Profit, "commission": d.Commission, "swap": d.Swap, "fee": d.Fee,
		}); err != nil {
			return nil, nil, err
		}
		row := object{"mt5_deal_ticket": d.Ticket, "order_ticket": d.Order, "position_id": d.Position,
			"magic_number": d.Magic, "symbol": d.Symbol, "comment": d.Comment, "reason": d.Reason,
			"deal_type": d.Type, "entry_type": d.Entry, "time_msc": d.Time.UnixMilli(), "ledger_components": components}
		if err := fields(row, 12, map[string]float64{"volume": d.Volume, "price": d.Price}); err != nil {
			return nil, nil, err
		}
		deals = append(deals, row)
	}
	orders := make([]object, 0, len(page.Orders))
	seen = make(map[int64]bool, len(page.Orders))
	for _, o := range page.Orders {
		if seen[o.Ticket] || o.Ticket <= 0 || o.Status == nil || *o.Status < 0 || o.Type < 0 ||
			o.TimeDone == nil || !inWindow(*o.TimeDone, page) || !textField(o.Symbol, 1, 64) ||
			o.Volume < 0 || o.VolumeCurrent < 0 || o.Price < 0 {
			return nil, nil, errFinancial
		}
		seen[o.Ticket] = true
		details := object{"ticket": o.Ticket, "symbol": o.Symbol, "type": o.Type, "state": *o.Status,
			"time_done_msc": o.TimeDone.UnixMilli(), "time_done": o.TimeDone.Unix()}
		if err := fields(details, 12, map[string]float64{
			"volume_initial": o.Volume, "volume_current": o.VolumeCurrent, "price_open": o.Price,
		}); err != nil {
			return nil, nil, err
		}
		orders = append(orders, object{"ticket": o.Ticket, "time_done_msc": o.TimeDone.UnixMilli(), "details": details})
	}
	sortHistory(deals, "time_msc", "mt5_deal_ticket")
	sortHistory(orders, "time_done_msc", "ticket")

	const pageSize = 64
	var pages [][]byte
	var hashes []string
	buffered := 0
	count := max(1, len(deals), len(orders))
	for offset := 0; offset < count; offset += pageSize {
		end := offset + pageSize
		frame := object{
			"events":       deals[min(offset, len(deals)):min(end, len(deals))],
			"orders":       orders[min(offset, len(orders)):min(end, len(orders))],
			"window_start": from, "window_end": until, "complete": end >= count,
		}
		raw, err := canonicalJSON(frame)
		if err != nil {
			return nil, nil, err
		}
		buffered += len(raw)
		// Reserve room for the signed manifest, permit and routing fields.
		if len(raw) > maxFinancialFrame-(32<<10) || buffered > maxPendingHistoryBytes {
			return nil, nil, errHistoryCapacity
		}
		sum := sha256.Sum256(raw)
		pages, hashes = append(pages, raw), append(hashes, hex.EncodeToString(sum[:]))
	}
	return pages, object{"format": "history-pages-v1", "captured_at_ms": observed.UnixMilli(), "pages": hashes}, nil
}

func inWindow(at time.Time, page HistoryPage) bool {
	return !at.Before(page.From) && at.Before(page.Until)
}

func sortHistory(rows []object, stamp, ticket string) {
	sort.Slice(rows, func(i, j int) bool {
		a, b := rows[i][stamp].(int64), rows[j][stamp].(int64)
		if a == b {
			return rows[i][ticket].(int64) < rows[j][ticket].(int64)
		}
		return a < b
	})
}
