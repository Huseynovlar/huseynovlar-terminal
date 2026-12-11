package mtapi

import (
	"encoding/binary"
	"math"
	"testing"
	"time"
)

func TestFinancialSymbolSpecification(t *testing.T) {
	body := make([]byte, 4+3068)
	binary.LittleEndian.PutUint32(body, 1)
	record := body[4:]
	for offset, value := range map[int]string{0: "EURUSD", 1276: "EUR", 1308: "USD", 1340: "EUR"} {
		for i, ch := range value {
			binary.LittleEndian.PutUint16(record[offset+i*2:], uint16(ch))
		}
	}
	binary.LittleEndian.PutUint32(record[1412:], 42)
	binary.LittleEndian.PutUint32(record[1392:], 5)
	for offset, value := range map[int]float64{1456: 100000, 1448: .00001, 1924: 1, 1988: .5} {
		binary.LittleEndian.PutUint64(record[offset:], math.Float64bits(value))
	}
	spec, err := decodeFinancialSymbolSpec(body)
	if err != nil || spec.Name != "EURUSD" || spec.ID != 42 || spec.Digits != 5 ||
		spec.BaseCurrency != "EUR" || spec.ProfitCurrency != "USD" || spec.MarginCurrency != "EUR" ||
		spec.InitialRates[0] != 1 || spec.MaintenanceRates[0] != .5 {
		t.Fatalf("unexpected specification: %+v, %v", spec, err)
	}
	if _, err := decodeFinancialSymbolSpec(body[:len(body)-1]); err == nil {
		t.Fatal("accepted truncated specification")
	}
	binary.LittleEndian.PutUint64(record[1924:], math.Float64bits(math.NaN()))
	if _, err := decodeFinancialSymbolSpec(body); err == nil {
		t.Fatal("accepted nonfinite rate")
	}
}

func TestCurrencyConversionSidesAndFreshness(t *testing.T) {
	now := time.Now()
	spec := FinancialSymbolSpec{
		Name: "EURUSD", ID: 42, Digits: 5, BaseCurrency: "EUR", ProfitCurrency: "USD",
	}
	quote := Quote{Symbol: spec.Name, SymbolID: spec.ID, RawBid: 112500, RawAsk: 115000, Time: now}
	tests := []struct {
		from, to  string
		liability bool
		want      string
	}{
		{"EUR", "USD", false, "9/8"},
		{"EUR", "USD", true, "23/20"},
		{"USD", "EUR", false, "20/23"},
		{"USD", "EUR", true, "8/9"},
	}
	for _, test := range tests {
		got, ok := QuoteConversion(quote, spec, test.from, test.to, test.liability, now, time.Second)
		if !ok || got.RatString() != test.want {
			t.Fatalf("%+v: got %v", test, got)
		}
	}
	if _, ok := QuoteConversion(quote, spec, "EUR", "USD", false, now.Add(2*time.Second), time.Second); ok {
		t.Fatal("accepted stale conversion quote")
	}
	quote.SymbolID++
	if _, ok := QuoteConversion(quote, spec, "EUR", "USD", false, now, time.Second); ok {
		t.Fatal("accepted conversion from another symbol")
	}
}
