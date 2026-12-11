package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/voorz/mtapi"
	"github.com/voorz/mtapi/internal/wire"
)

type sessionObservation struct {
	ObservedAtMS       int64                       `json:"observed_at_ms"`
	ServerBuild        uint16                      `json:"server_build"`
	BrokerMode         string                      `json:"broker_mode"`
	Kind               uint8                       `json:"account_kind"`
	IdentityConsistent bool                        `json:"identity_consistent"`
	InvestorMarker     bool                        `json:"investor_marker"`
	PermissionFlags    uint32                      `json:"permission_flags"`
	RecordBytes        int                         `json:"record_bytes"`
	ExtensionBytes     int                         `json:"extension_bytes"`
	LoginReplyBytes    int                         `json:"login_reply_bytes"`
	LoginTailClass     string                      `json:"login_tail_class"`
	Currency           string                      `json:"currency"`
	CurrencyDigits     uint32                      `json:"currency_digits"`
	PositionReplyBytes *int                        `json:"position_reply_bytes"`
	HistoryReplyBytes  *int                        `json:"history_reply_bytes"`
	ExtensionShape     *wire.AccountExtensionShape `json:"extension_shape"`
	Startup            []mtapi.FrameObservation    `json:"startup"`
	AccountRTTMS       int64                       `json:"account_rtt_ms"`
	Positions          *int                        `json:"positions"`
	Orders             *int                        `json:"orders"`
	Commands           [][6]uint64                 `json:"commands"`
}

type historyObservation struct {
	From   int64 `json:"requested_from"`
	Until  int64 `json:"requested_until"`
	Deals  *int  `json:"deals"`
	Orders *int  `json:"orders"`
}

func (w *Supervisor) recordSessionObservation(
	client session, capture Capture, consistent, marker bool, accountRTT time.Duration, positionsAvailable bool,
) {
	observation := sessionObservation{
		ObservedAtMS: capture.ObservedAt.UnixMilli(), ServerBuild: capture.ServerBuild,
		BrokerMode: "UNKNOWN", IdentityConsistent: consistent, InvestorMarker: marker,
		Kind: capture.Access.Kind, Currency: capture.Currency, CurrencyDigits: capture.CurrencyDigits,
		PermissionFlags: capture.Access.Flags, RecordBytes: capture.Observation.BodyBytes,
		ExtensionBytes: capture.Observation.ExtensionBytes, LoginReplyBytes: capture.LoginReply.Bytes,
		LoginTailClass: capture.LoginReply.TrailingU64,
		AccountRTTMS:   accountRTT.Milliseconds(), Commands: make([][6]uint64, 0),
		ExtensionShape: capture.Observation.ExtensionShape, Startup: make([]mtapi.FrameObservation, 0),
	}
	if observation.LoginTailClass == "" {
		observation.LoginTailClass = "unavailable"
	}
	if capture.Access.Kind == mtapi.AccountKindDemo {
		observation.BrokerMode = "DEMO"
	}
	if positionsAvailable {
		positions, orders := len(capture.Positions), len(capture.Orders)
		observation.Positions, observation.Orders = &positions, &orders
	}
	if source, ok := client.(diagnosticWire); ok {
		trace := source.AccountTrace()
		observation.Startup = append(observation.Startup, trace.Startup...)
		for _, command := range trace.Commands {
			observation.Commands = append(observation.Commands, [6]uint64{
				uint64(command.Command), command.Sent, command.Replies, command.Pushes, command.Errors, command.Echoes,
			})
		}
		frames := trace.Control
		if len(frames) == 0 {
			frames = trace.Recent
		}
		for _, frame := range frames {
			if frame.Direction != "rx" || !frame.Response || frame.Rejected {
				continue
			}
			size := frame.BodyBytes
			switch frame.Command {
			case 4:
				observation.PositionReplyBytes = &size
			case 5:
				observation.HistoryReplyBytes = &size
			}
		}
	}
	w.brokerReport.Store(&observation)
}

func (w *Supervisor) recordHistoryObservation(from, until time.Time, page HistoryPage, err error) {
	report := historyObservation{From: from.Unix(), Until: until.Unix()}
	if err == nil {
		deals, orders := len(page.Deals), len(page.Orders)
		report.Deals, report.Orders = &deals, &orders
	}
	w.historyReport.Store(&report)
}

func (w *Supervisor) publishSessionReports(ctx context.Context, target assignment) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			w.publishSessionReport(ctx, target)
		}
	}
}

func (w *Supervisor) publishSessionReport(ctx context.Context, target assignment) {
	observation := w.brokerReport.Load()
	if observation == nil || time.Since(time.UnixMilli(observation.ObservedAtMS)) > 25*time.Second {
		return
	}
	state := w.Status()
	payload, err := json.Marshal(struct {
		sessionObservation
		Attempts               uint64              `json:"attempts"`
		Reconnects             uint64              `json:"reconnects"`
		AuthenticationFailures uint64              `json:"authentication_failures"`
		Captures               uint64              `json:"captures"`
		History                *historyObservation `json:"history"`
	}{*observation, state.Attempts, state.Reconnects, state.AuthenticationFailures, state.Captures, w.historyReport.Load()})
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	token := signPermit(w.cfg.key, w.cfg.Installation, "session-report", target.identity, target.CredentialClaim, time.Now())
	_, err = w.backend.request(ctx, http.MethodPost, "/api/v1/internal/mt5-monitor/session-report", token,
		payload, http.StatusNoContent, 0)
	if err != nil && ctx.Err() == nil {
		w.modifyStatus(func(s *Status) { s.DiagnosticMiss++ })
	}
}

func (w *Supervisor) historyStart(now time.Time) time.Time {
	if w.cfg.HistoryStart != nil {
		return w.cfg.HistoryStart.UTC().Truncate(time.Second)
	}
	// Automatic default is a bounded starting point, not proof of all-time coverage.
	return now.UTC().Truncate(24*time.Hour).AddDate(0, 0, -30)
}
