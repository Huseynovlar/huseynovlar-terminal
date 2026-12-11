package wire

import (
	"fmt"
	"math"
)

// ParseSeriesStrict rejects incomplete and invalid
// fixed-size protocol records.
func ParseSeriesStrict(
	data []byte,
	schema Schema,
	offset int,
) (Values, int, error) {

	size := schema.Size()

	if offset < 0 ||
		offset > len(data) ||
		size <= 0 ||
		size > len(data)-offset {

		return nil, offset, fmt.Errorf(
			"wire: incomplete record: size=%d offset=%d available=%d",
			size, offset, len(data),
		)
	}

	vals, next := ParseSeries(data, schema, offset)

	if next != offset+size || len(vals) != len(schema) {
		return nil, offset, fmt.Errorf(
			"wire: invalid record boundary",
		)
	}

	for i, value := range vals {
		if value == nil {
			return nil, offset, fmt.Errorf(
				"wire: missing field %d", i,
			)
		}

		switch v := value.(type) {
		case float64:
			if math.IsNaN(v) || math.IsInf(v, 0) {
				return nil, offset, fmt.Errorf(
					"wire: non-finite field %d", i,
				)
			}
		case float32:
			if math.IsNaN(float64(v)) ||
				math.IsInf(float64(v), 0) {
				return nil, offset, fmt.Errorf(
					"wire: non-finite field %d", i,
				)
			}
		}
	}

	return vals, next, nil
}
