package mtapi

import (
	"time"

	"github.com/voorz/mtapi/internal/wire"
)

// Position and order types, as used by Position.Type, Order.Type,
// and Deal.Type.
const (
	TypeBuy           = 0
	TypeSell          = 1
	TypeBuyLimit      = 2
	TypeSellLimit     = 3
	TypeBuyStop       = 4
	TypeSellStop      = 5
	TypeBuyStopLimit  = 6
	TypeSellStopLimit = 7
)

const (
	AccountKindReal = 0
	AccountKindDemo = 1
)

// Account is an observation of the command 3 account record.
// Login comes from the authentication request. The record does not echo it.
// Equity, margin and P&L require a separate, verified financial source.
type Account struct {
	Login          uint64
	Balance        float64
	Credit         float64
	Equity         *float64
	Margin         *float64
	FreeMargin     *float64
	Profit         *float64
	Currency       string
	CurrencyDigits uint32
	// StopOutThresholds are the two broker limits from command 3, in
	// the broker's configured units.
	StopOutThresholds [2]float64
	Name              string
	Leverage          int
	Server            string
	ServerBuild       uint16
	Company           string
	Access            AccountAccess
	LoginReply        LoginReplyObservation
	Observation       AccountObservation
	diagnosticScalars []AccountDiagnosticScalar
}

// AccountDiagnosticScalar identifies a validated float slot for private comparison.
// A wire value is an observation and carries no financial meaning by itself.
type AccountDiagnosticScalar struct {
	Section string  `json:"section"`
	Offset  int     `json:"offset"`
	Value   float64 `json:"value"`
}

func (a Account) DiagnosticScalars() []AccountDiagnosticScalar {
	return append([]AccountDiagnosticScalar(nil), a.diagnosticScalars...)
}

// AccountObservation identifies the response shape and its local connection
// generation. The wire flags originate in the same record as AccountAccess.
type AccountObservation struct {
	Generation     uint64                      `json:"generation"`
	BodyBytes      int                         `json:"body_bytes"`
	ExtensionBytes int                         `json:"extension_bytes"`
	WireFlags      uint32                      `json:"wire_flags"`
	ExtensionShape *wire.AccountExtensionShape `json:"extension_shape,omitempty"`
}

// SessionCounters contains counts for the current transport generation.
type SessionCounters struct {
	Generation      uint64 `json:"generation"`
	Received        uint64 `json:"received_frames"`
	Unsolicited     uint64 `json:"unsolicited_frames"`
	HeartbeatEchoes uint64 `json:"heartbeat_echoes,omitempty"`
}

// AccountAccess contains the server flags interpreted by the official
// WebTerminal. These observations carry no independent account identity.
type AccountAccess struct {
	Kind          uint8  `json:"account_kind"`
	Flags         uint32 `json:"flags"`
	InvestorMode  bool   `json:"investor_mode"`
	TradeDisabled bool   `json:"trade_disabled"`
	ReadOnly      bool   `json:"read_only"`
	PasswordReset bool   `json:"password_reset"`
}

// LoginReplyObservation exposes only the shape of command 28 and a comparison
// to the requested login. The opaque response values never leave the client.
type LoginReplyObservation struct {
	Bytes       int    `json:"bytes"`
	TrailingU64 string `json:"trailing_u64"`
}

// LoginTailCorrelation goes only into the probe's local private evidence.
type LoginTailCorrelation struct {
	KeyID [32]byte `json:"key_id"`
	Tag   [32]byte `json:"tag"`
}

// Symbol describes one tradable instrument. The symbol list (command
// 34) fills Name, ID, Digits and CalcMode; the remaining fields are
// filled when the server pushes the symbol's full specification
// (command 17), which happens for subscribed symbols.
type Symbol struct {
	Name              string
	ID                int64
	Digits            int
	Point             float64
	Spread            int
	TradeMode         int
	ContractSize      float64
	TickValue         float64
	TickSize          float64
	CalcMode          int
	MinVolume         int64 // raw wire units (see wire.LotMultiplier)
	MaxVolume         int64
	VolumeStep        int64
	SwapLong          float64
	SwapShort         float64
	InitialMargin     float64
	MaintenanceMargin float64
}

// Quote is the latest bid/ask for a symbol. RawBid and RawAsk are the
// integer prices on the wire; Bid and Ask are RawBid / 10^Digits.
// Time is the local arrival time, as in the reference implementation.
type Quote struct {
	Symbol   string
	SymbolID int64
	Bid      float64
	Ask      float64
	RawBid   int64
	RawAsk   int64
	Time     time.Time
}

// Position is one open position. Volume is in lots.
type Position struct {
	Ticket       int64
	Symbol       string
	Type         int // TypeBuy or TypeSell
	Volume       float64
	Price        float64 // open price
	PriceCurrent float64
	SL           float64
	TP           float64
	Profit       float64
	Swap         float64
	Commission   float64
	Comment      string
	Time         time.Time
	Reason       int
	Magic        *int64 // unavailable until reconciled against broker evidence
}

// Order is a pending or historical order. Both order volumes are in lots.
type Order struct {
	Ticket        int64
	Symbol        string
	Type          int // TypeBuyLimit .. TypeSellStopLimit
	Status        *int
	FillPolicy    uint32  // wire enum, distinct from order state
	TimePolicy    uint32  // wire enum for order validity
	Reason        uint32  // wire enum for order origin
	Volume        float64 // initial volume
	VolumeCurrent float64
	Price         float64
	SL            *float64
	TP            *float64
	Comment       *string
	Time          *time.Time
	TimeDone      *time.Time
	Expiration    *time.Time // nil when unknown, Unix epoch for explicit good-till-cancelled
}

// Deal entry values (Deal.Entry): whether the deal opened or closed
// a position.
const (
	DealEntryIn    = 0 // the deal opens (or adds to) a position
	DealEntryOut   = 1 // the deal closes (or reduces) a position
	DealEntryInOut = 2
	DealEntryOutBy = 3
)

// Deal is one executed deal from the account history.
type Deal struct {
	Ticket     int64
	Order      int64 // order ticket that produced the deal
	Position   int64 // position the deal belongs to
	Symbol     string
	Type       int
	Entry      int
	Volume     float64 // lots
	Price      float64
	Profit     float64
	Commission float64
	Fee        float64
	Swap       float64
	Comment    string
	Time       time.Time
	Reason     int
	Magic      *int64 // unavailable until reconciled against broker evidence
}

// Candle is one OHLC bar.
type Candle struct {
	Time       time.Time
	Timestamp  int64 // unix seconds, as on the wire
	Open       float64
	High       float64
	Low        float64
	Close      float64
	TickVolume int64
	Spread     int
}

// SymbolSpec is a full symbol specification pushed by the server
// (command 17). The fields are also merged into the client's Symbol
// for the symbol. Raw holds the complete 1696-byte spec record for
// callers that need fields this package does not decode.
type SymbolSpec struct {
	Name         string
	TickValue    float64
	TickSize     float64
	ContractSize float64
	Digits       int
	Point        float64
	Spread       int
	CalcMode     int
	Raw          []byte
}

// ServerInfo describes one trading server found by broker search.
type ServerInfo struct {
	Company string
	Name    string
	Site    string
	Access  []string // access points, "ip:port"
	IsDemo  bool
}

// Timeframe identifies a candle period. The values are the protocol's
// own timeframe codes.
type Timeframe int

// Timeframe codes.
const (
	TFM1  Timeframe = 1
	TFM5  Timeframe = 5
	TFM15 Timeframe = 15
	TFM30 Timeframe = 30
	TFH1  Timeframe = 16385
	TFH4  Timeframe = 16388
	TFD1  Timeframe = 16408
	TFW1  Timeframe = 32769
	TFMN1 Timeframe = 49153
)

// String returns the conventional timeframe label ("M1", "H1", ...).
func (tf Timeframe) String() string {
	switch tf {
	case TFM1:
		return "M1"
	case TFM5:
		return "M5"
	case TFM15:
		return "M15"
	case TFM30:
		return "M30"
	case TFH1:
		return "H1"
	case TFH4:
		return "H4"
	case TFD1:
		return "D1"
	case TFW1:
		return "W1"
	case TFMN1:
		return "MN1"
	}
	return "TF?"
}
