package wire

import (
	"encoding/binary"
	"errors"
	"math"
)

const (
	maxAccountBytes = 256 * 1024
	maxAccountRows  = 1024 // across the entire extension, including nested rows
)

// The public WebTerminal command 3 decoder reads group settings, optional
// feature flags and scalars, followed by nested margin and commission rules.
// The gateway validates these structures without retaining their values.
var (
	accountGroupSchema = Schema{
		fldL(TString, 256), fld(TInt32), fld(TInt32), fld(TUint32), fld(TInt32), fld(TInt32),
		fld(TUint32), fld(TUint32), fld(TUint32), fld(TUint32), fld(TUint32), fld(TUint32),
		fld(TUint32), fld(TUint32), fld(TUint32), fld(TUint32), fld(TUint64), fld(TUint32),
		fld(TUint32), fld(TUint32), fld(TUint64), fld(TUint64), fld(TUint64), fld(TUint64),
		fld(TUint32), fld(TFloat64), fld(TFloat64), fldL(TBytes, 64), fldL(TBytes, 64),
		fld(TFloat64), fld(TFloat64), fld(TFloat64), fld(TUint32), fld(TFloat64),
		fld(TFloat64), fld(TInt32), fld(TUint32), fld(TUint32), fldL(TBytes, 56),
	}
	accountMarginRule     = Schema{fldL(TString, 256), fld(TUint32), fldL(TString, 32), fld(TUint32), fld(TInt32)}
	accountMarginTier     = Schema{fld(TFloat64), fld(TFloat64), fld(TFloat64), fld(TFloat64)}
	accountCommissionRule = Schema{
		fldL(TString, 256), fld(TUint32), fld(TUint32), fld(TUint32), fldL(TString, 32), fld(TUint32),
	}
	accountCommissionTier = Schema{
		fld(TUint32), fld(TUint32), fld(TFloat64), fld(TFloat64), fld(TFloat64), fld(TFloat64), fld(TFloat64), fldL(TString, 32),
	}
)

var errAccountExtension = errors.New("wire: invalid or unsupported account extension")

type accountExtension struct {
	body []byte
	rows uint32
}

// ValidateAccountExtension accepts the base record on its own, and extension
// prefixes that end at a field boundary supported by the public decoder.
// Each present group or rule array must be complete, with no trailing bytes.
func ValidateAccountExtension(body []byte, baseEnd int) error {
	if baseEnd < 0 || baseEnd > len(body) || len(body) > maxAccountBytes {
		return errAccountExtension
	}
	ext := accountExtension{body: body[baseEnd:]}
	if len(ext.body) == 0 {
		return nil
	}
	if len(ext.body) < 4 {
		return errAccountExtension
	}
	// The reference consumes this word as a count only when it is
	// nonzero. A zero word doubles as a zero feature mask.
	if count := binary.LittleEndian.Uint32(ext.body); count != 0 {
		ext.body = ext.body[4:]
		if err := ext.records(count, accountGroupSchema, nil); err != nil {
			return err
		}
	}
	for _, size := range [...]int{4, 4, 8} {
		if len(ext.body) == 0 {
			return nil
		}
		if len(ext.body) < size {
			return errAccountExtension
		}
		ext.body = ext.body[size:]
	}
	if len(ext.body) > 0 {
		if err := ext.counted(accountMarginRule, func(fields Values) error {
			// The margin tier count is part of its rule header.
			return ext.records(uint32(fields.Uint(4)), accountMarginTier, nil)
		}); err != nil {
			return err
		}
	}
	if len(ext.body) > 0 {
		if err := ext.counted(accountCommissionRule, func(Values) error {
			return ext.counted(accountCommissionTier, nil)
		}); err != nil {
			return err
		}
	}
	if len(ext.body) != 0 {
		return errAccountExtension
	}
	return nil
}

func (p *accountExtension) counted(schema Schema, children func(Values) error) error {
	if len(p.body) < 4 {
		return errAccountExtension
	}
	count := binary.LittleEndian.Uint32(p.body)
	p.body = p.body[4:]
	return p.records(count, schema, children)
}

func (p *accountExtension) records(count uint32, schema Schema, children func(Values) error) error {
	if count > maxAccountRows-p.rows || uint64(count)*uint64(schema.Size()) > uint64(len(p.body)) {
		return errAccountExtension
	}
	p.rows += count
	for range count {
		fields, end, err := ParseSeriesStrict(p.body, schema, 0)
		if err != nil {
			return errAccountExtension
		}
		p.body = p.body[end:]
		for _, field := range fields {
			// The group's three fixed-size byte fields are double arrays.
			if raw, ok := field.([]byte); ok {
				for len(raw) != 0 {
					value := math.Float64frombits(binary.LittleEndian.Uint64(raw))
					if math.IsNaN(value) || math.IsInf(value, 0) {
						return errAccountExtension
					}
					raw = raw[8:]
				}
			}
		}
		if children != nil {
			if err := children(fields); err != nil {
				return err
			}
		}
	}
	return nil
}
