package wire

import (
	"encoding/binary"
	"math"
	"testing"
)

func TestStrictCompleteRecord(t *testing.T) {
	schema := Schema{fld(TFloat64)}
	body := make([]byte, 8)

	binary.LittleEndian.PutUint64(
		body, math.Float64bits(292.30),
	)

	vals, next, err := ParseSeriesStrict(
		body, schema, 0,
	)

	if err != nil ||
		next != 8 ||
		vals.Float(0) != 292.30 {
		t.Fatal("valid record rejected")
	}
}

func TestStrictRejectsTruncatedRecord(t *testing.T) {
	schema := Schema{fld(TFloat64)}

	for n := 0; n < 8; n++ {
		_, _, err := ParseSeriesStrict(
			make([]byte, n), schema, 0,
		)

		if err == nil {
			t.Fatalf("accepted truncated record: %d", n)
		}
	}
}

func TestStrictRejectsInvalidOffset(t *testing.T) {
	schema := Schema{fld(TFloat64)}

	for _, offset := range []int{-1, 9, 100} {
		_, _, err := ParseSeriesStrict(
			make([]byte, 8), schema, offset,
		)

		if err == nil {
			t.Fatalf("accepted invalid offset: %d", offset)
		}
	}
}

func TestStrictRejectsNonFinite(t *testing.T) {
	schema := Schema{fld(TFloat64)}

	for _, value := range []float64{
		math.NaN(),
		math.Inf(1),
		math.Inf(-1),
	} {
		body := make([]byte, 8)

		binary.LittleEndian.PutUint64(
			body, math.Float64bits(value),
		)

		_, _, err := ParseSeriesStrict(
			body, schema, 0,
		)

		if err == nil {
			t.Fatal("accepted non-finite value")
		}
	}
}
