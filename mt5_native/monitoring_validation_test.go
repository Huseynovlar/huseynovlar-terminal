package mtapi

import (
	"encoding/binary"
	"math"
	"testing"

	"github.com/voorz/mtapi/internal/wire"
)

func TestAccountRolesAndFinancialFieldsAreIndependent(t *testing.T) {
	body := make([]byte, wire.AccountSchema.Size())
	body[0] = AccountKindDemo
	binary.LittleEndian.PutUint64(body[9:17], math.Float64bits(-25))
	binary.LittleEndian.PutUint64(body[17:25], math.Float64bits(0.125))
	copy(body[25:89], wire.EncodeUTF16LE("USC"))
	binary.LittleEndian.PutUint32(body[93:97], 100)
	copy(body[355:483], wire.EncodeUTF16LE("Fixture-Demo"))
	binary.LittleEndian.PutUint32(body[744:748], 2) // margin mode
	binary.LittleEndian.PutUint64(body[752:760], math.Float64bits(12))
	binary.LittleEndian.PutUint64(body[760:768], math.Float64bits(23))

	for _, flags := range []uint32{107, 99, 0, 0x0008, 0x0004, 0x0200, 0x0400, 0x8000060c} {
		binary.LittleEndian.PutUint32(body[1:5], flags)
		account, err := parseAccount(body)
		if err != nil {
			t.Fatal(err)
		}
		if account.Access != (AccountAccess{Kind: AccountKindDemo, Flags: flags,
			InvestorMode: flags&8 != 0, TradeDisabled: flags&4 != 0,
			ReadOnly: flags&512 != 0, PasswordReset: flags&1024 != 0}) {
			t.Fatalf("incorrect access flags %#x: %+v", flags, account.Access)
		}
		if account.Login != 0 || account.Currency != "USC" || account.Balance != -25 || account.Credit != 0.125 ||
			account.StopOutThresholds != ([2]float64{12, 23}) ||
			account.Server != "Fixture-Demo" || account.Equity != nil || account.Profit != nil ||
			account.FreeMargin != nil || account.Margin != nil {
			t.Fatalf("incorrect account observation: %+v", account)
		}
	}
}

func TestExtendedAccountLayout(t *testing.T) {
	// A constructed record with the observed total byte count. The nested
	// counts are fixture choices, not a reproduction of a private broker body.
	const base, groupSize, groups = 816, 628, 9
	body := make([]byte, 6496)
	body[0] = AccountKindDemo
	binary.LittleEndian.PutUint32(body[1:], 107)
	copy(body[25:], wire.EncodeUTF16LE("USD"))
	binary.LittleEndian.PutUint32(body[89:], 2)
	binary.LittleEndian.PutUint32(body[93:], 500)
	binary.LittleEndian.PutUint32(body[base:], groups)
	margin := base + 4 + groups*groupSize + 16
	if margin+4+4 != len(body) {
		t.Fatal("fixture must cover all extension fields")
	}
	for _, candidate := range []uint32{107, 99, 107} {
		binary.LittleEndian.PutUint32(body[1:], candidate)
		account, err := parseAccount(body)
		if err != nil || account.Observation.WireFlags != candidate || account.Access.Flags != candidate ||
			account.Access.InvestorMode != (candidate == 107) || account.Observation.BodyBytes != len(body) ||
			account.Equity != nil || account.Profit != nil || account.Margin != nil || account.FreeMargin != nil {
			t.Fatalf("unexpected account shape or role: %+v, %v", account, err)
		}
	}
	for name, mutate := range map[string]func([]byte) []byte{
		"partial tail":       func(b []byte) []byte { return b[:len(b)-1] },
		"unexplained suffix": func(b []byte) []byte { return append(b, 0) },
		"overlong":           func(b []byte) []byte { return append(b, make([]byte, 256*1024)...) },
		"group limit": func(b []byte) []byte {
			binary.LittleEndian.PutUint32(b[base:], 0xffffffff)
			return b
		},
		"nonfinite group array": func(b []byte) []byte {
			binary.LittleEndian.PutUint64(b[base+4+388:], math.Float64bits(math.Inf(1)))
			return b
		},
		"negative margin rule count": func(b []byte) []byte {
			binary.LittleEndian.PutUint32(b[margin:], 0xffffffff)
			return b
		},
		"misleading same total size": func(b []byte) []byte {
			binary.LittleEndian.PutUint32(b[base:], 0)
			return b
		},
	} {
		t.Run(name, func(t *testing.T) {
			copyOfBody := append([]byte(nil), body...)
			if _, err := parseAccount(mutate(copyOfBody)); err == nil {
				t.Fatal("accepted invalid extended account")
			}
		})
	}
}

func TestAccountNestedRules(t *testing.T) {
	const base, flagsAndScalars = 816, 16
	const marginHeader, marginTier, commissionHeader, commissionTier = 300, 32, 304, 80
	extension := make([]byte, flagsAndScalars+4+marginHeader+marginTier+4+commissionHeader+4+commissionTier)
	margin := flagsAndScalars
	binary.LittleEndian.PutUint32(extension[margin:], 1)
	binary.LittleEndian.PutUint32(extension[margin+marginHeader:], 1)
	firstTierOffset := margin + 4 + marginHeader
	binary.LittleEndian.PutUint64(extension[firstTierOffset:], math.Float64bits(12.5))
	commission := margin + 4 + marginHeader + marginTier
	binary.LittleEndian.PutUint32(extension[commission:], 1)
	binary.LittleEndian.PutUint32(extension[commission+4+commissionHeader:], 1)
	body := append(make([]byte, base), extension...)
	observed := make(map[int]float64)
	shape, err := wire.InspectAccountExtension(body, base, func(offset int, value float64) { observed[offset] = value })
	if err != nil {
		t.Fatal(err)
	}
	if shape.ScalarBytes != flagsAndScalars || shape.MarginRules == nil || *shape.MarginRules != 1 ||
		shape.MarginTiers != 1 || shape.CommissionRules == nil || *shape.CommissionRules != 1 || shape.CommissionTiers != 1 {
		t.Fatalf("unexpected extension shape: %+v", shape)
	}
	if observed[base+firstTierOffset] != 12.5 {
		t.Fatalf("did not observe the typed margin tier field at byte %d", base+firstTierOffset)
	}
	if _, err := wire.InspectAccountExtension(body[:len(body)-commissionTier], base, nil); err == nil {
		t.Fatal("accepted a missing commission tier")
	}
}

func TestOpaqueLoginTailCorrelationUsesCaseKey(t *testing.T) {
	first, second := [32]byte{12}, [32]byte{34}
	one := correlateLoginTail([]byte{1}, first)
	if *one != *correlateLoginTail([]byte{1}, first) ||
		one.Tag == correlateLoginTail([]byte{2}, first).Tag ||
		one.KeyID == correlateLoginTail([]byte{1}, second).KeyID || one.Tag == correlateLoginTail([]byte{1}, second).Tag {
		t.Fatal("unexpected equality of case keys or opaque login tails")
	}
}

func TestLoginReplyObservationMasksOpaqueValues(t *testing.T) {
	const login = uint64(1<<63 + 42)
	body := make([]byte, 168)
	for _, test := range []struct {
		value uint64
		size  int
		want  string
	}{
		{login, 167, "unavailable"},
		{0, 168, "zero"},
		{login, 168, "matches_request"},
		{login + 1, 168, "differs_from_request"},
	} {
		binary.LittleEndian.PutUint64(body[160:], test.value)
		reply := observeLoginReply(body[:test.size], login)
		if reply.Bytes != test.size || reply.TrailingU64 != test.want {
			t.Fatalf("unexpected login reply: %+v", reply)
		}
	}
}

func TestMonitoringRejectsTruncatedAccount(t *testing.T) {
	body := make(
		[]byte, wire.AccountSchema.Size()-1,
	)

	if _, err := parseAccount(body); err == nil {
		t.Fatal("accepted truncated account")
	}
}

func TestMonitoringRejectsEmptyCurrency(t *testing.T) {
	body := make(
		[]byte, wire.AccountSchema.Size(),
	)

	if _, err := parseAccount(body); err == nil {
		t.Fatal("accepted missing currency")
	}
}

func TestMonitoringRejectsHugeDealCount(t *testing.T) {
	body := make([]byte, 4)

	binary.LittleEndian.PutUint32(
		body, 0xffffffff,
	)

	if _, err := validateHistoryBody(body); err == nil {
		t.Fatal("accepted impossible deal count")
	}
}

func TestMonitoringRejectsMissingOrderCount(t *testing.T) {
	if validatePositionsBody(
		make([]byte, 4),
	) == nil {
		t.Fatal("accepted missing order section")
	}
}

func TestMonitoringAcceptsEmptyPositions(t *testing.T) {
	if err := validatePositionsBody(
		make([]byte, 8),
	); err != nil {
		t.Fatal(err)
	}
}

func TestMonitoringAcceptsEmptyDeals(t *testing.T) {
	if _, err := validateHistoryBody(
		make([]byte, 4),
	); err != nil {
		t.Fatal(err)
	}
}

func TestMonitoringRejectsHugeOrderCount(t *testing.T) {
	body := make([]byte, 8)

	binary.LittleEndian.PutUint32(
		body[4:], 0xffffffff,
	)

	if validatePositionsBody(body) == nil {
		t.Fatal("accepted impossible order count")
	}
}
