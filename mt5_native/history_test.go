package mtapi

import (
	"encoding/binary"
	"math"
	"testing"
	"time"

	"github.com/voorz/mtapi/internal/wire"
)

// fieldOffset returns the byte offset of field idx inside one record
// of the schema, walking the same size rules as wire.Schema.Size.
func fieldOffset(s wire.Schema, idx int) int {
	off := 0
	for i, f := range s {
		if i == idx {
			return off
		}
		switch f.Type {
		case wire.TString, wire.TBytes:
			off += f.Length
		case wire.TInt8, wire.TUint8:
			off++
		case wire.TInt16, wire.TUint16:
			off += 2
		case wire.TInt32, wire.TUint32, wire.TFloat32:
			off += 4
		default: // int64, uint64, float64
			off += 8
		}
	}
	return -1
}

func putU32(rec []byte, s wire.Schema, idx int, v uint32) {
	binary.LittleEndian.PutUint32(rec[fieldOffset(s, idx):], v)
}

func putI64(rec []byte, s wire.Schema, idx int, v int64) {
	binary.LittleEndian.PutUint64(rec[fieldOffset(s, idx):], uint64(v))
}

func TestParseDealTypesReasonsAndAmounts(t *testing.T) {
	size := wire.DealSchema.Size()
	body := make([]byte, 4+2*size)
	binary.LittleEndian.PutUint32(body[0:4], 2)

	ea := body[4 : 4+size]
	putI64(ea, wire.DealSchema, 0, 9001) // ticket
	putU32(ea, wire.DealSchema, 3, 1700000000)
	putU32(ea, wire.DealSchema, 6, TypeBuy)
	putU32(ea, wire.DealSchema, 7, DealEntryOutBy)
	putI64(ea, wire.DealSchema, 19, 777001) // position id
	putU32(ea, wire.DealSchema, 24, 3)      // trade reason
	putU32(ea, wire.DealSchema, 25, 789)
	putI64(ea, wire.DealSchema, 27, int64(math.Float64bits(-0.125)))

	manual := body[4+size : 4+2*size]
	putI64(manual, wire.DealSchema, 0, 9002)
	putU32(manual, wire.DealSchema, 6, 2) // balance operation
	putI64(manual, wire.DealSchema, 13, int64(math.Float64bits(-150)))

	deals := parseDeals(body)
	if len(deals) != 2 {
		t.Fatalf("parseDeals: got %d deals, want 2", len(deals))
	}
	if trade := deals[0]; trade.Type != TypeBuy || trade.Entry != DealEntryOutBy || trade.Position != 777001 ||
		trade.Reason != 3 || trade.Magic != nil || trade.Fee != -0.125 || trade.Time.UnixMilli() != 1700000000789 {
		t.Errorf("incorrect trade observation: %+v", trade)
	}
	if balance := deals[1]; balance.Type != 2 || balance.Profit != -150 || balance.Magic != nil {
		t.Errorf("incorrect balance operation: %+v", balance)
	}
}

func TestParsePositionsPriceAndReason(t *testing.T) {
	size := wire.PositionSchema.Size()
	body := make([]byte, 4+2*size+4)
	binary.LittleEndian.PutUint32(body[0:4], 2)

	ea := body[4 : 4+size]
	putI64(ea, wire.PositionSchema, 0, 5001)
	putI64(ea, wire.PositionSchema, 7, int64(math.Float64bits(2150.50)))
	putU32(ea, wire.PositionSchema, 22, 3)

	manual := body[4+size : 4+2*size]
	putI64(manual, wire.PositionSchema, 0, 5002)

	positions := parsePositions(body)
	if len(positions) != 2 {
		t.Fatalf("parsePositions: got %d positions, want 2", len(positions))
	}
	if positions[0].Reason != 3 || positions[0].Magic != nil || positions[0].PriceCurrent != 2150.50 ||
		positions[1].Reason != 0 || positions[1].Magic != nil {
		t.Errorf("incorrect positions: %+v", positions)
	}
}

// TestParseOrdersPriceOffset pins the 2026-11-10 correction: the
// order record's open price lives at offset 164. Offset 336 holds
// 1.0 on some server builds (STARTRADER, Doo Technology) while
// duplicating the price on others (Exness), so a record carrying
// 6000 at 164 and junk at 336 must still parse as 6000.
func TestParseOrdersPriceOffset(t *testing.T) {
	rec := make([]byte, orderRecordSize)
	binary.LittleEndian.PutUint64(rec[0:8], 42)
	for i, r := range "XAUUSD" {
		binary.LittleEndian.PutUint16(rec[72+i*2:74+i*2], uint16(r))
	}
	binary.LittleEndian.PutUint32(rec[148:152], uint32(TypeBuyStop))
	binary.LittleEndian.PutUint64(rec[204:212], 6000000000) // 60 lots initially
	binary.LittleEndian.PutUint64(rec[212:220], 59000000)   // 0.59 lots remaining
	binary.LittleEndian.PutUint64(rec[164:172], math.Float64bits(6000.00))
	binary.LittleEndian.PutUint64(rec[336:344], math.Float64bits(1.0))

	body := make([]byte, 0, 4+orderRecordSize)
	var cnt [4]byte
	binary.LittleEndian.PutUint32(cnt[:], 1) // one order
	body = append(body, cnt[:]...)
	body = append(body, rec...)

	orders := parseOrderRecords(body)
	if len(orders) != 1 {
		t.Fatalf("expected 1 order, got %d", len(orders))
	}
	o := orders[0]
	if o.Ticket != 42 || o.Symbol != "XAUUSD" || o.Type != TypeBuyStop {
		t.Fatalf("unexpected order identity: %+v", o)
	}
	if o.Volume != 60 || math.Abs(o.VolumeCurrent-0.59) > 1e-9 {
		t.Fatalf("incorrect initial and remaining volume: %+v", o)
	}
	if o.Price != 6000.00 {
		t.Fatalf("price = %v, want 6000 (offset 164, not 336)", o.Price)
	}
}

func TestHistoryAcceptsOptionalOrderSectionAndRejectsInvalidRecords(t *testing.T) {
	now := uint32(time.Now().Unix())
	trailer := make([]byte, 4+orderRecordSize)
	binary.LittleEndian.PutUint32(trailer, 1)
	order := trailer[4:]
	putI64(order, wire.OrderSchema, 0, 100)
	copy(order[72:136], wire.EncodeUTF16LE("EURUSD"))
	putU32(order, wire.OrderSchema, 5, now)
	putU32(order, wire.OrderSchema, 7, 2) // fill mode, distinct from order state
	putU32(order, wire.OrderSchema, 8, 3)
	putU32(order, wire.OrderSchema, 9, 1)
	putU32(order, wire.OrderSchema, 17, 4)
	putU32(order, wire.OrderSchema, 29, 81)
	body := append(make([]byte, 4), trailer...)

	offset, err := validateHistoryBody(body)
	if err != nil || offset != 4 {
		t.Fatalf("invalid history order offset %d: %v", offset, err)
	}
	orders := parseOrderRecords(body[offset:])
	if len(orders) != 1 || orders[0].TimeDone == nil || orders[0].TimeDone.UnixMilli() != int64(now)*1000+81 ||
		orders[0].Status == nil || *orders[0].Status != 4 || orders[0].FillPolicy != 2 ||
		orders[0].TimePolicy != 3 || orders[0].Reason != 1 {
		t.Fatalf("invalid history order: %+v", orders)
	}
	if _, err := validateHistoryBody(body[:len(body)-1]); err == nil {
		t.Fatal("accepted truncated historical order")
	}
	invalidState := append([]byte(nil), body...)
	putU32(invalidState[8:], wire.OrderSchema, 17, 10)
	if _, err := validateHistoryBody(invalidState); err == nil {
		t.Fatal("accepted unsupported order state")
	}
	duplicates := append(body, order...)
	binary.LittleEndian.PutUint32(duplicates[4:], 2)
	if _, err := validateHistoryBody(duplicates); err == nil {
		t.Fatal("accepted duplicate historical order")
	}
}
