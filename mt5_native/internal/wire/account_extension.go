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
	body    []byte
	rows    uint32
	end     int
	observe func(int, float64)
}

// AccountExtensionShape records section sizes without exporting group settings.
type AccountExtensionShape struct {
	Groups          uint32  `json:"groups"`
	ScalarBytes     int     `json:"scalar_bytes"`
	MarginRules     *uint32 `json:"margin_rules,omitempty"`
	MarginTiers     uint32  `json:"margin_tiers"`
	CommissionRules *uint32 `json:"commission_rules,omitempty"`
	CommissionTiers uint32  `json:"commission_tiers"`
}

// InspectAccountExtension validates complete extension sections and returns only
// their shape. A nil rule count means that section was absent.
func InspectAccountExtension(body []byte, baseEnd int, observe func(int, float64)) (AccountExtensionShape, error) {
	var shape AccountExtensionShape
	if baseEnd < 0 || baseEnd > len(body) || len(body) > maxAccountBytes {
		return shape, errAccountExtension
	}
	ext := accountExtension{body: body[baseEnd:], end: len(body), observe: observe}
	if len(ext.body) == 0 {
		return shape, nil
	}
	if len(ext.body) < 4 {
		return shape, errAccountExtension
	}
	// The reference consumes this word as a count only when it is
	// nonzero. A zero word doubles as a zero feature mask.
	if count := binary.LittleEndian.Uint32(ext.body); count != 0 {
		ext.body = ext.body[4:]
		if err := ext.records(count, accountGroupSchema, nil); err != nil {
			return shape, err
		}
		shape.Groups = count
	}
	for _, size := range [...]int{4, 4, 8} {
		if len(ext.body) == 0 {
			return shape, nil
		}
		if len(ext.body) < size {
			return shape, errAccountExtension
		}
		ext.body = ext.body[size:]
		shape.ScalarBytes += size
	}
	if len(ext.body) > 0 {
		count, err := ext.counted(accountMarginRule, func(fields Values) error {
			// The margin tier count is part of its rule header.
			tiers := uint32(fields.Uint(4))
			shape.MarginTiers += tiers
			return ext.records(tiers, accountMarginTier, nil)
		})
		if err != nil {
			return shape, err
		}
		shape.MarginRules = &count
	}
	if len(ext.body) > 0 {
		count, err := ext.counted(accountCommissionRule, func(Values) error {
			tiers, err := ext.counted(accountCommissionTier, nil)
			shape.CommissionTiers += tiers
			return err
		})
		if err != nil {
			return shape, err
		}
		shape.CommissionRules = &count
	}
	if len(ext.body) != 0 {
		return shape, errAccountExtension
	}
	return shape, nil
}

func (p *accountExtension) counted(schema Schema, children func(Values) error) (uint32, error) {
	if len(p.body) < 4 {
		return 0, errAccountExtension
	}
	count := binary.LittleEndian.Uint32(p.body)
	p.body = p.body[4:]
	return count, p.records(count, schema, children)
}

func (p *accountExtension) records(count uint32, schema Schema, children func(Values) error) error {
	if count > maxAccountRows-p.rows || uint64(count)*uint64(schema.Size()) > uint64(len(p.body)) {
		return errAccountExtension
	}
	p.rows += count
	for range count {
		offset := p.end - len(p.body)
		fields, end, err := ParseSeriesStrict(p.body, schema, 0)
		if err != nil {
			return errAccountExtension
		}
		p.body = p.body[end:]
		for index, field := range fields {
			// The group's three fixed-size byte fields are double arrays.
			switch raw := field.(type) {
			case []byte:
				arrayOffset := offset
				for len(raw) != 0 {
					value := math.Float64frombits(binary.LittleEndian.Uint64(raw))
					if math.IsNaN(value) || math.IsInf(value, 0) {
						return errAccountExtension
					}
					if p.observe != nil {
						p.observe(arrayOffset, value)
					}
					arrayOffset += 8
					raw = raw[8:]
				}
			case float64:
				if p.observe != nil {
					p.observe(offset, raw)
				}
			}
			if p.observe != nil {
				offset += schema[index : index+1].Size()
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
