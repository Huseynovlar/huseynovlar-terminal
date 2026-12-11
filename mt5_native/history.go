package mtapi

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"time"

	"github.com/voorz/mtapi/internal/wire"
)

// orderRecordSize is the fixed byte size of one pending-order record
// inside the command-4 response.
const orderRecordSize = 356

// PositionSnapshot decodes positions and orders from the same broker reply.
// Account figures arrive separately, so they cannot form an atomic snapshot.
func (c *Client) PositionSnapshot(ctx context.Context) ([]Position, []Order, error) {
	resp, err := c.sendAndWait(ctx, wire.CmdPositions, nil, wire.CmdPositions)
	if err != nil {
		return nil, nil, err
	}
	if err := validatePositionsBody(resp.Body); err != nil {
		return nil, nil, responseDiagnostic("positions", "invalid_body", resp).failure(err)
	}
	orderOffset := 4 + int(binary.LittleEndian.Uint32(resp.Body))*wire.PositionSchema.Size()
	return parsePositions(resp.Body), parseOrderRecords(resp.Body[orderOffset:]), nil
}

func (c *Client) Positions(ctx context.Context) ([]Position, error) {
	positions, _, err := c.PositionSnapshot(ctx)
	return positions, err
}

func (c *Client) Orders(ctx context.Context) ([]Order, error) {
	_, orders, err := c.PositionSnapshot(ctx)
	return orders, err
}

// parsePositions parses the position section of a command-4 body:
// [pos_count:u32][positions][order_count:u32][orders].
func parsePositions(body []byte) []Position {
	if len(body) < 4 {
		return nil
	}
	count := binary.LittleEndian.Uint32(body[0:4])
	size := wire.PositionSchema.Size()
	off := 4
	out := make([]Position, 0, count)
	for i := uint32(0); i < count; i++ {
		if off+size > len(body) {
			break
		}
		vals, next := wire.ParseSeries(body, wire.PositionSchema, off)
		off = next
		out = append(out, Position{
			Ticket:       vals.Int(0),
			Symbol:       vals.Str(4),
			Type:         int(vals.Int(5)),
			Volume:       wire.VolumeToLots(vals.Uint(10)),
			Price:        vals.Float(6),
			PriceCurrent: vals.Float(7),
			SL:           vals.Float(8),
			TP:           vals.Float(9),
			Profit:       vals.Float(11),
			Swap:         vals.Float(15),
			Commission:   vals.Float(14),
			Comment:      vals.Str(18),
			Time:         timeFromUnixMillis(vals.Int(2), vals.Int(24)),
			Reason:       int(vals.Uint(22)),
		})
	}
	return out
}

// parseOrderRecords decodes the common order section of commands 4 and 5.
func parseOrderRecords(body []byte) []Order {
	if len(body) < 4 {
		return nil
	}
	count := binary.LittleEndian.Uint32(body[:4])
	off := 4
	out := make([]Order, 0, count)
	for i := uint32(0); i < count; i++ {
		if off+orderRecordSize > len(body) {
			break
		}
		vals, next := wire.ParseSeries(body, wire.OrderSchema, off)
		state, sl, tp, comment := int(vals.Uint(17)), vals.Float(13), vals.Float(14), vals.Str(20)
		out = append(out, Order{
			Ticket: vals.Int(0), Symbol: vals.Str(2), Type: int(vals.Uint(6)), Status: &state,
			FillPolicy: uint32(vals.Uint(7)), TimePolicy: uint32(vals.Uint(8)), Reason: uint32(vals.Uint(9)),
			Volume: wire.VolumeToLots(vals.Uint(15)), VolumeCurrent: wire.VolumeToLots(vals.Uint(16)),
			Price: vals.Float(10),
			SL:    &sl, TP: &tp, Comment: &comment,
			Time:       optionalTime(timeFromUnixMillis(vals.Int(3), vals.Int(28))),
			TimeDone:   optionalTime(timeFromUnixMillis(vals.Int(5), vals.Int(29))),
			Expiration: optionalTime(timeFromUnix(vals.Int(4))),
		})
		off = next
	}
	return out
}

// Deals fetches the deal history (command 5) between from and to. A
// zero from means "from the beginning"; a zero to means "until now".
func (c *Client) Deals(ctx context.Context, from, to time.Time) ([]Deal, error) {
	deals, _, err := c.HistorySnapshot(ctx, from, to)
	return deals, err
}

// HistorySnapshot also returns the historical order section of command 5,
// when present. A nil order slice marks a response without that section.
func (c *Client) HistorySnapshot(ctx context.Context, from, to time.Time) ([]Deal, []Order, error) {
	var fromSec int64
	if !from.IsZero() {
		fromSec = from.Unix()
	}
	if to.IsZero() {
		to = time.Now()
	}
	toSec := to.Unix()
	if fromSec < 0 || toSec <= fromSec || toSec > math.MaxUint32 {
		return nil, nil, errors.New("mtapi: invalid deal history window")
	}
	payload := make([]byte, 8)
	binary.LittleEndian.PutUint32(payload[0:4], uint32(fromSec))
	binary.LittleEndian.PutUint32(payload[4:8], uint32(toSec))

	resp, err := c.sendAndWait(ctx, wire.CmdDeals, payload, wire.CmdDeals)
	if err != nil {
		return nil, nil, err
	}
	orderOffset, err := validateHistoryBody(resp.Body)
	if err != nil {
		return nil, nil, responseDiagnostic("history", "invalid_body", resp).failure(err)
	}
	deals := parseDeals(resp.Body[:orderOffset])
	for _, deal := range deals {
		if ts := deal.Time.Unix(); ts < fromSec || ts > toSec {
			return nil, nil, responseDiagnostic("history", "outside_window", resp).failure(nil)
		}
	}
	orders := parseOrderRecords(resp.Body[orderOffset:])
	for _, order := range orders {
		if order.TimeDone != nil {
			if ts := order.TimeDone.Unix(); ts < fromSec || ts > toSec {
				return nil, nil, responseDiagnostic("history", "outside_window", resp).failure(nil)
			}
		}
	}
	return deals, orders, nil
}

// parseDeals parses a command-5 body: [count:u32][deals].
func parseDeals(body []byte) []Deal {
	if len(body) < 4 {
		return nil
	}
	count := binary.LittleEndian.Uint32(body[0:4])
	size := wire.DealSchema.Size()
	off := 4
	out := make([]Deal, 0, count)
	for i := uint32(0); i < count; i++ {
		if off+size > len(body) {
			break
		}
		vals, next := wire.ParseSeries(body, wire.DealSchema, off)
		off = next
		out = append(out, Deal{
			Ticket:     vals.Int(0),
			Order:      vals.Int(2),
			Position:   vals.Int(19),
			Symbol:     vals.Str(5),
			Type:       int(vals.Uint(6)),
			Entry:      int(vals.Uint(7)),
			Volume:     wire.VolumeToLots(vals.Uint(12)),
			Price:      vals.Float(8),
			Profit:     vals.Float(13),
			Commission: vals.Float(16),
			Fee:        vals.Float(27),
			Swap:       vals.Float(17),
			Comment:    vals.Str(20),
			Time:       timeFromUnixMillis(vals.Int(3), vals.Int(25)),
			Reason:     int(vals.Uint(24)),
		})
	}
	return out
}

func timeFromUnixMillis(seconds, milliseconds int64) time.Time {
	if value := timeFromUnix(seconds); !value.IsZero() {
		return value.Add(time.Duration(milliseconds) * time.Millisecond)
	}
	return time.Time{}
}

func optionalTime(value time.Time) *time.Time {
	if value.IsZero() {
		return nil
	}
	return &value
}
