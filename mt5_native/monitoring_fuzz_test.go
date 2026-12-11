package mtapi

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"testing"

	"github.com/voorz/mtapi/internal/wire"
)

func FuzzFinancialRecords(f *testing.F) {
	f.Add(make([]byte, 4))
	f.Add(make([]byte, 8))
	f.Add(make([]byte, wire.AccountSchema.Size()))
	account := make([]byte, wire.AccountSchema.Size()+24)
	account[0] = AccountKindDemo
	copy(account[25:], wire.EncodeUTF16LE("USD"))
	binary.LittleEndian.PutUint32(account[93:], 500)
	f.Add(account)
	f.Fuzz(func(t *testing.T, data []byte) {
		_, _ = parseAccount(data)
		if validatePositionsBody(data) == nil {
			positions := parsePositions(data)
			parseOrderRecords(data[4+len(positions)*wire.PositionSchema.Size():])
		}
		if offset, err := validateHistoryBody(data); err == nil {
			parseDeals(data[:offset])
			parseOrderRecords(data[offset:])
		}
	})
}

func FuzzCompressedSymbolDirectory(f *testing.F) {
	var compressed bytes.Buffer
	zw := zlib.NewWriter(&compressed)
	_, _ = zw.Write(make([]byte, 4))
	_ = zw.Close()
	f.Add(append(make([]byte, 4), compressed.Bytes()...))
	f.Add([]byte{0, 0, 0, 0})
	f.Fuzz(func(t *testing.T, data []byte) {
		_, _ = parseSymbols(data)
	})
}

func FuzzCandles(f *testing.F) {
	candle := make([]byte, wire.CandleSize)
	binary.LittleEndian.PutUint32(candle, 1)
	f.Add(candle)
	f.Add([]byte(nil))
	f.Fuzz(func(t *testing.T, data []byte) {
		_, _ = decodeCandles(data, 1, 2147483647)
	})
}
