package mtapi

import (
	"encoding/binary"
	"errors"
	"strings"
	"time"

	"github.com/voorz/mtapi/internal/wire"
)

const maxMonitoringRecords = 16000

func validatedAccountValues(body []byte, observe func(int, float64)) (wire.Values, int, wire.AccountExtensionShape, error) {
	vals, next, err := wire.ParseSeriesStrict(body, wire.AccountSchema, 0)
	if err != nil {
		return nil, 0, wire.AccountExtensionShape{}, err
	}
	shape, err := wire.InspectAccountExtension(body, next, observe)
	if err != nil {
		return nil, 0, shape, err
	}
	currency := vals.Str(5)
	if len(currency) < 3 || len(currency) > 8 || strings.IndexFunc(currency, func(r rune) bool {
		return r < 'A' || r > 'Z'
	}) >= 0 || vals.Uint(7) == 0 || vals.Uint(6) > 8 || vals.Uint(0) > 3 {
		return nil, 0, shape, errors.New("mtapi: invalid account kind, currency precision or leverage")
	}
	return vals, len(body) - next, shape, nil
}

func recordCount(body []byte, size int) (int, error) {
	if len(body) < 4 || size <= 0 {
		return 0, errors.New("mtapi: missing record count")
	}
	count := uint64(binary.LittleEndian.Uint32(body[:4]))
	if count > maxMonitoringRecords || count > uint64((len(body)-4)/size) {
		return 0, errors.New("mtapi: record count exceeds available data or limit")
	}
	return int(count), nil
}

func validateRecords(body []byte, schema wire.Schema, validate func(wire.Values) bool) (int, error) {
	count, err := recordCount(body, schema.Size())
	if err != nil {
		return 0, err
	}
	off := 4
	tickets := make(map[int64]struct{}, count)
	for range count {
		values, next, err := wire.ParseSeriesStrict(body, schema, off)
		if err != nil {
			return 0, err
		}
		ticket := values.Int(0)
		if _, exists := tickets[ticket]; exists || ticket <= 0 || !validate(values) {
			return 0, errors.New("mtapi: invalid or duplicate record")
		}
		tickets[ticket] = struct{}{}
		off = next
	}
	return off, nil
}

func validatePositionsBody(body []byte) error {
	latest := time.Now().Add(5 * time.Minute).Unix()
	off, err := validateRecords(body, wire.PositionSchema, func(value wire.Values) bool {
		return value.Str(4) != "" && value.Int(5) <= 1 &&
			value.Int(2) > 0 && value.Int(2) <= latest && value.Uint(10) > 0 &&
			value.Float(6) > 0 && value.Float(7) >= 0 && value.Float(8) >= 0 && value.Float(9) >= 0 &&
			validMilliseconds(value.Int(24))
	})
	if err != nil {
		return err
	}
	return validateOrderRecords(body[off:], true)
}

func validateOrderRecords(body []byte, pending bool) error {
	end, err := validateRecords(body, wire.OrderSchema, func(value wire.Values) bool {
		orderType := value.Uint(6)
		if value.Str(2) == "" || orderType > 8 || value.Uint(17) > 9 || value.Float(10) < 0 ||
			value.Float(13) < 0 || value.Float(14) < 0 ||
			!validMilliseconds(value.Int(28)) || !validMilliseconds(value.Int(29)) {
			return false
		}
		return !pending || (orderType >= 2 && orderType <= 7 && value.Uint(15) > 0 && value.Float(10) > 0)
	})
	if err != nil {
		return err
	}
	if end != len(body) {
		return errors.New("mtapi: unexpected order record boundary")
	}
	return nil
}

func validateHistoryBody(body []byte) (int, error) {
	latest := time.Now().Add(5 * time.Minute).Unix()
	end, err := validateRecords(body, wire.DealSchema, func(value wire.Values) bool {
		// Preserve unknown non-trade types for comparison against a broker
		// statement. Their cash effect and completeness are unverified.
		if value.Int(3) <= 0 || value.Int(3) > latest || !validMilliseconds(value.Int(25)) {
			return false
		}
		return value.Uint(6) > 1 || (value.Uint(7) <= 3 && value.Str(5) != "" &&
			value.Uint(12) > 0 && value.Float(8) > 0)
	})
	if err != nil {
		return 0, err
	}
	if end < len(body) {
		if err := validateOrderRecords(body[end:], false); err != nil {
			return 0, err
		}
	}
	return end, nil
}

func validMilliseconds(value int64) bool {
	return value >= 0 && value < 1000
}
