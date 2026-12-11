package gateway

import (
	"context"
	"errors"
	"time"

	"github.com/voorz/mtapi"
)

var errIdentity = errors.New("account record conflicts with the assigned broker server")

type session interface {
	Account(context.Context) (mtapi.Account, error)
	PositionSnapshot(context.Context) ([]mtapi.Position, []mtapi.Order, error)
	HistorySnapshot(context.Context, time.Time, time.Time) ([]mtapi.Deal, []mtapi.Order, error)
	Done() <-chan struct{}
	Close() error
}

// Capture is a diagnostic observation. The account record and the positions
// reply are separate broker reads. The server flags are recorded for review
// while Stage 7 requires independent, account-bound authorization.
type Capture struct {
	ObservedAt        time.Time                   `json:"observed_at"`
	Source            string                      `json:"source"`
	Investor          string                      `json:"investor_access"`
	Server            string                      `json:"broker_server"`
	ServerBuild       uint16                      `json:"broker_server_build"`
	Company           string                      `json:"broker_company"`
	Access            mtapi.AccountAccess         `json:"broker_access"`
	Observation       mtapi.AccountObservation    `json:"account_observation"`
	LoginReply        mtapi.LoginReplyObservation `json:"login_reply"`
	Currency          string                      `json:"currency"`
	CurrencyDigits    uint32                      `json:"currency_digits"`
	StopOutThresholds [2]float64                  `json:"reported_stop_out_thresholds"`
	Balance           float64                     `json:"reported_balance"`
	Credit            float64                     `json:"reported_credit"`
	Equity            *float64                    `json:"equity"`
	Margin            *float64                    `json:"margin"`
	FreeMargin        *float64                    `json:"free_margin"`
	MarginLevel       *float64                    `json:"margin_level"`
	Profit            *float64                    `json:"floating_pnl"`
	Leverage          int                         `json:"reported_leverage"`
	Positions         []mtapi.Position            `json:"unverified_positions"`
	Orders            []mtapi.Order               `json:"unverified_pending_orders"`
}

func (capture Capture) matchesAssignment(target assignment) bool {
	if capture.Server != target.Server || capture.Company != target.Company {
		return false
	}
	switch target.AccountMode {
	case "DEMO":
		return capture.Access.Kind == mtapi.AccountKindDemo
	case "REAL":
		// This only rejects incompatible wire kinds. Independent proof still
		// has to bind the exact account and REAL mode to the broker session.
		return capture.Access.Kind == mtapi.AccountKindReal
	}
	return false
}

func CaptureAccount(ctx context.Context, client session, server string) (Capture, error) {
	return captureAccount(ctx, client, server, nil)
}

func captureAccount(ctx context.Context, client session, server string, verify func(mtapi.Account) error) (Capture, error) {
	capture, account, err := readAccount(ctx, client)
	if err != nil {
		return Capture{}, err
	}
	if account.Server != "" && account.Server != server {
		return Capture{}, errIdentity
	}
	if verify != nil {
		if err := verify(account); err != nil {
			return Capture{}, err
		}
	}
	positions, orders, err := client.PositionSnapshot(ctx)
	if err != nil {
		return Capture{}, err
	}
	select {
	case <-client.Done():
		return Capture{}, mtapi.ErrClosed
	default:
	}
	capture.Positions, capture.Orders = positions, orders
	return capture, nil
}

func readAccount(ctx context.Context, client session) (Capture, mtapi.Account, error) {
	observed := time.Now().UTC()
	account, err := client.Account(ctx)
	if err != nil {
		return Capture{}, mtapi.Account{}, err
	}
	return Capture{
		ObservedAt: observed, Source: "mt5-webterminal-wss", Investor: investorUnverified,
		Server: account.Server, ServerBuild: account.ServerBuild, Company: account.Company,
		Access: account.Access, LoginReply: account.LoginReply, Observation: account.Observation,
		Currency: account.Currency, CurrencyDigits: account.CurrencyDigits, StopOutThresholds: account.StopOutThresholds,
		Balance: account.Balance, Credit: account.Credit,
		Equity: account.Equity, Margin: account.Margin, FreeMargin: account.FreeMargin, Profit: account.Profit,
		Leverage: account.Leverage,
	}, account, nil
}

// HistoryPage contains a bounded broker reply. The window describes the
// request, not a verified completeness watermark or Stage 6 receipt.
type HistoryPage struct {
	From   time.Time     `json:"requested_from"`
	Until  time.Time     `json:"requested_until"`
	Deals  []mtapi.Deal  `json:"unverified_deals"`
	Orders []mtapi.Order `json:"unverified_historical_orders"`
}

func CaptureHistory(ctx context.Context, client session, from, to time.Time) (HistoryPage, error) {
	if from.IsZero() || to.IsZero() || to.Sub(from) > 24*time.Hour ||
		!from.Before(to) || to.After(time.Now()) {
		return HistoryPage{}, errors.New("history request must cover a bounded historical UTC interval")
	}
	from, to = from.UTC().Truncate(time.Second), to.UTC().Truncate(time.Second)
	if !from.Before(to) {
		return HistoryPage{}, errors.New("history interval is below protocol precision")
	}
	deals, orders, err := client.HistorySnapshot(ctx, from, to)
	if err != nil {
		return HistoryPage{}, err
	}
	select {
	case <-client.Done():
		return HistoryPage{}, mtapi.ErrClosed
	default:
	}
	return HistoryPage{From: from, Until: to, Deals: deals, Orders: orders}, nil
}
