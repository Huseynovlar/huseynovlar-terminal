package main

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"math/big"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/voorz/mtapi"
	"github.com/voorz/mtapi/internal/gateway"
)

const maxEvidence = 4 << 20

type probeEvidence struct {
	Account          gateway.Capture                   `json:"account"`
	After            *gateway.Capture                  `json:"account_after_idle,omitempty"`
	Initial          mtapi.AccountObservation          `json:"initial_account_observation"`
	Wire             mtapi.SessionCounters             `json:"wire"`
	History          *gateway.HistoryPage              `json:"history,omitempty"`
	Overlap          *gateway.HistoryPage              `json:"overlap,omitempty"`
	Scalars          [][]mtapi.AccountDiagnosticScalar `json:"diagnostic_scalars,omitempty"`
	MarketDiagnostic string                            `json:"market_diagnostic,omitempty"`
	LoginCorrelation *mtapi.LoginTailCorrelation       `json:"private_login_tail_correlation,omitempty"`
}

type webReference struct {
	Currency                   string            `json:"currency"`
	Mode                       string            `json:"account_mode"`
	JournalInvestorMode        *bool             `json:"journal_investor_mode"`
	PersonalAreaIdentityAgrees *bool             `json:"personal_area_identity_agrees"`
	Snapshots                  []referenceSample `json:"snapshots"`
	Statement                  []referenceWindow `json:"statement_windows"`
}

type referenceSample struct {
	ObservedAt          time.Time           `json:"observed_at"`
	Totals              map[string]*float64 `json:"totals"`
	PositionTickets     []int64             `json:"position_tickets"`
	PendingOrderTickets []int64             `json:"pending_order_tickets"`
}

type referenceWindow struct {
	From         time.Time         `json:"from"`
	Until        time.Time         `json:"until"`
	DealTickets  []int64           `json:"deal_tickets"`
	OrderTickets []int64           `json:"order_tickets"`
	DealAmounts  []referenceAmount `json:"deal_amounts,omitempty"`
}

type referenceAmount struct {
	Ticket     int64   `json:"ticket"`
	Profit     *string `json:"profit"`
	Commission *string `json:"commission"`
	Swap       *string `json:"swap"`
	Fee        *string `json:"fee"`
}

type amountComparison struct {
	Compared int `json:"compared"`
	Mismatch int `json:"mismatch"`
	Invalid  int `json:"invalid"`
}

type statementAmounts struct {
	MissingTickets   int              `json:"missing_tickets"`
	DuplicateTickets int              `json:"duplicate_tickets"`
	Profit           amountComparison `json:"profit"`
	Commission       amountComparison `json:"commission"`
	Swap             amountComparison `json:"swap"`
	Fee              amountComparison `json:"fee"`
}

type sampleSummary struct {
	ObservedAt     time.Time `json:"observed_at"`
	Positions      int       `json:"positions"`
	Orders         int       `json:"pending_orders"`
	RecordBytes    int       `json:"account_record_bytes"`
	PositionsAgree *bool     `json:"independent_position_ticket_set_agrees,omitempty"`
	OrdersAgree    *bool     `json:"independent_pending_order_ticket_set_agrees,omitempty"`
}

type windowSummary struct {
	From                   time.Time         `json:"from"`
	Until                  time.Time         `json:"until"`
	Deals                  int               `json:"deals"`
	ClosedTradeDeals       int               `json:"closed_trade_deals"`
	DealTypes              map[int]int       `json:"deal_type_counts"`
	Orders                 *int              `json:"orders,omitempty"`
	IndependentDealsAgree  *bool             `json:"independent_deal_ticket_set_agrees,omitempty"`
	IndependentOrdersAgree *bool             `json:"independent_order_ticket_set_agrees,omitempty"`
	NativeAmounts          *statementAmounts `json:"native_amount_comparison,omitempty"`
}

type fieldLocation struct {
	Section string `json:"section"`
	Offset  int    `json:"offset"`
}

type totalComparison struct {
	Change               string          `json:"reference_change"`
	DiagnosticCandidates []fieldLocation `json:"candidates_tracking_change,omitempty"`
	SameValueCandidates  int             `json:"static_candidates"`
}

type evidenceSummary struct {
	Status                     string                     `json:"status"`
	Snapshots                  []sampleSummary            `json:"snapshots"`
	History                    []windowSummary            `json:"history,omitempty"`
	InteriorDealSetsAgree      *bool                      `json:"interior_deal_records_agree,omitempty"`
	InteriorOrderSetsAgree     *bool                      `json:"interior_order_records_agree,omitempty"`
	MarketDiagnostic           string                     `json:"market_diagnostic,omitempty"`
	SameOpaqueLoginTail        *bool                      `json:"same_opaque_login_tail,omitempty"`
	ReferenceSamplesAligned    bool                       `json:"reference_samples_aligned"`
	ReferenceModeCurrencyAgree *bool                      `json:"reference_mode_currency_agree,omitempty"`
	JournalInvestorMode        *bool                      `json:"journal_investor_mode_reported,omitempty"`
	PersonalAreaIdentityAgrees *bool                      `json:"personal_area_identity_agreement_reported,omitempty"`
	Totals                     map[string]totalComparison `json:"totals,omitempty"`
}

func openProtectedInput(path string, limit int64) (*os.File, error) {
	fileInfo, err := os.Lstat(path)
	if err != nil || !fileInfo.Mode().IsRegular() || fileInfo.Mode().Perm()&0o077 != 0 {
		return nil, errors.New("comparison inputs must be private regular files")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, errors.New("unable to open comparison input")
	}
	current, err := file.Stat()
	if err != nil || !os.SameFile(fileInfo, current) || current.Size() > limit || current.Mode().Perm()&0o077 != 0 {
		file.Close()
		return nil, errors.New("invalid comparison input size or file identity")
	}
	return file, nil
}

func readProtectedJSON(path string, destination any) error {
	file, err := openProtectedInput(path, maxEvidence)
	if err != nil {
		return err
	}
	defer file.Close()
	decoder := json.NewDecoder(io.LimitReader(file, maxEvidence+1))
	if err := decoder.Decode(destination); err != nil || decoder.Decode(new(any)) != io.EOF {
		return errors.New("invalid comparison input JSON")
	}
	return nil
}

func compareCapture(path, referencePath, comparisonPath string, template bool, out io.Writer) error {
	var evidence probeEvidence
	if err := readProtectedJSON(path, &evidence); err != nil {
		return err
	}
	var reference *webReference
	if referencePath != "" {
		reference = new(webReference)
		if err := readProtectedJSON(referencePath, reference); err != nil {
			return err
		}
	}
	if evidence.Account.ObservedAt.IsZero() {
		return errors.New("comparison input has no account snapshot")
	}
	if template {
		if reference != nil || comparisonPath != "" {
			return errors.New("generate the template separately from comparison")
		}
		form := webReference{}
		count := 1
		if evidence.After != nil {
			count++
		}
		for range count {
			sample := referenceSample{Totals: make(map[string]*float64)}
			for _, name := range totalNames {
				sample.Totals[name] = nil
			}
			form.Snapshots = append(form.Snapshots, sample)
		}
		for _, page := range []*gateway.HistoryPage{evidence.History, evidence.Overlap} {
			if page != nil {
				form.Statement = append(form.Statement, referenceWindow{From: page.From, Until: page.Until})
			}
		}
		encoder := json.NewEncoder(out)
		encoder.SetIndent("", "  ")
		return encoder.Encode(form)
	}
	summary := summarize(evidence, reference)
	if comparisonPath != "" {
		var second probeEvidence
		if err := readProtectedJSON(comparisonPath, &second); err != nil {
			return err
		}
		a, b := evidence.LoginCorrelation, second.LoginCorrelation
		if a == nil || b == nil || a.KeyID != b.KeyID || evidence.Account.ObservedAt.Equal(second.Account.ObservedAt) {
			return errors.New("login correlation requires distinct captures with the same private key")
		}
		same := a.Tag == b.Tag
		summary.SameOpaqueLoginTail = &same
	}
	return json.NewEncoder(out).Encode(summary)
}

func summarize(evidence probeEvidence, reference *webReference) evidenceSummary {
	result := evidenceSummary{Status: "DIAGNOSTIC_ONLY"}
	switch evidence.MarketDiagnostic {
	case "symbol_catalog_unavailable", "position_symbol_unavailable", "subscription_unavailable", "subscription_sent":
		result.MarketDiagnostic = evidence.MarketDiagnostic
	}
	snapshots := []*gateway.Capture{&evidence.Account}
	if evidence.After != nil {
		snapshots = append(snapshots, evidence.After)
	}
	for _, capture := range snapshots {
		result.Snapshots = append(result.Snapshots, sampleSummary{
			ObservedAt: capture.ObservedAt, Positions: len(capture.Positions), Orders: len(capture.Orders),
			RecordBytes: capture.Observation.BodyBytes,
		})
	}
	for _, page := range []*gateway.HistoryPage{evidence.History, evidence.Overlap} {
		if page != nil {
			result.History = append(result.History, summarizeWindow(page, reference, evidence.Account.Currency))
		}
	}
	if full, inner := evidence.History, evidence.Overlap; full != nil && inner != nil &&
		!inner.From.Before(full.From) && !inner.Until.After(full.Until) && inner.From.Before(inner.Until) {
		dealsAgree := reflect.DeepEqual(recordsInside(full.Deals, inner, dealTime), recordsInside(inner.Deals, inner, dealTime))
		result.InteriorDealSetsAgree = &dealsAgree
		if full.Orders != nil && inner.Orders != nil {
			orderTime := func(order mtapi.Order) (int64, time.Time) {
				if order.TimeDone == nil {
					return order.Ticket, time.Time{}
				}
				return order.Ticket, *order.TimeDone
			}
			ordersAgree := reflect.DeepEqual(recordsInside(full.Orders, inner, orderTime), recordsInside(inner.Orders, inner, orderTime))
			result.InteriorOrderSetsAgree = &ordersAgree
		}
	}
	if reference != nil {
		result.JournalInvestorMode = reference.JournalInvestorMode
		result.PersonalAreaIdentityAgrees = reference.PersonalAreaIdentityAgrees
		modeAgrees := evidence.Account.Access.Kind == mtapi.AccountKindDemo && reference.Mode == "DEMO" &&
			strings.EqualFold(evidence.Account.Currency, reference.Currency)
		result.ReferenceModeCurrencyAgree = &modeAgrees
		if modeAgrees && len(snapshots) == 2 && len(reference.Snapshots) == 2 &&
			aligned(snapshots[0].ObservedAt, reference.Snapshots[0].ObservedAt) &&
			aligned(snapshots[1].ObservedAt, reference.Snapshots[1].ObservedAt) {
			result.ReferenceSamplesAligned = true
			for i, capture := range snapshots {
				sample := reference.Snapshots[i]
				if sample.PositionTickets != nil {
					tickets := make([]int64, 0, len(capture.Positions))
					for _, position := range capture.Positions {
						tickets = append(tickets, position.Ticket)
					}
					agree := equalTicketSets(tickets, sample.PositionTickets)
					result.Snapshots[i].PositionsAgree = &agree
				}
				if sample.PendingOrderTickets != nil {
					tickets := make([]int64, 0, len(capture.Orders))
					for _, order := range capture.Orders {
						tickets = append(tickets, order.Ticket)
					}
					agree := equalTicketSets(tickets, sample.PendingOrderTickets)
					result.Snapshots[i].OrdersAgree = &agree
				}
			}
			if len(evidence.Scalars) == 2 && snapshots[0].CurrencyDigits <= 8 && snapshots[0].CurrencyDigits == snapshots[1].CurrencyDigits &&
				snapshots[0].Observation.BodyBytes == snapshots[1].Observation.BodyBytes &&
				reflect.DeepEqual(snapshots[0].Observation.ExtensionShape, snapshots[1].Observation.ExtensionShape) {
				result.Totals = compareTotals(evidence.Scalars, snapshots, reference.Snapshots)
			}
		}
	}
	return result
}

func summarizeWindow(page *gateway.HistoryPage, reference *webReference, currency string) windowSummary {
	result := windowSummary{From: page.From, Until: page.Until, Deals: len(page.Deals),
		ClosedTradeDeals: tradeCount(page.Deals), DealTypes: make(map[int]int)}
	deals := make([]int64, 0, len(page.Deals))
	for _, deal := range page.Deals {
		deals = append(deals, deal.Ticket)
		result.DealTypes[deal.Type]++
	}
	orders := make([]int64, 0, len(page.Orders))
	if page.Orders != nil {
		count := len(page.Orders)
		result.Orders = &count
		for _, order := range page.Orders {
			orders = append(orders, order.Ticket)
		}
	}
	if reference == nil {
		return result
	}
	for _, window := range reference.Statement {
		if !window.From.Equal(page.From) || !window.Until.Equal(page.Until) {
			continue
		}
		if window.DealTickets != nil {
			agree := equalTicketSets(deals, window.DealTickets)
			result.IndependentDealsAgree = &agree
		}
		if page.Orders != nil && window.OrderTickets != nil {
			agree := equalTicketSets(orders, window.OrderTickets)
			result.IndependentOrdersAgree = &agree
		}
		if currency != "" && currency == reference.Currency && len(window.DealAmounts) > 0 {
			result.NativeAmounts = compareDealAmounts(page.Deals, window.DealAmounts)
		}
		break
	}
	return result
}

func compareDealAmounts(deals []mtapi.Deal, reference []referenceAmount) *statementAmounts {
	result := new(statementAmounts)
	indexed := make(map[int64]mtapi.Deal, len(deals))
	for _, deal := range deals {
		indexed[deal.Ticket] = deal
	}
	counts := make(map[int64]int, len(reference))
	for _, row := range reference {
		counts[row.Ticket]++
	}
	for _, row := range reference {
		if counts[row.Ticket] > 1 {
			result.DuplicateTickets++
			continue
		}
		observed, found := indexed[row.Ticket]
		if row.Ticket <= 0 || !found {
			result.MissingTickets++
			continue
		}
		result.Profit.compare(observed.Profit, row.Profit)
		result.Commission.compare(observed.Commission, row.Commission)
		result.Swap.compare(observed.Swap, row.Swap)
		result.Fee.compare(observed.Fee, row.Fee)
	}
	return result
}

var nativeDecimal = regexp.MustCompile(`^-?[0-9]{1,26}(\.[0-9]{1,12})?$`)

func (result *amountComparison) compare(observed float64, reference *string) {
	if reference == nil {
		return
	}
	if len(*reference) > 40 || !nativeDecimal.MatchString(*reference) {
		result.Invalid++
		return
	}
	expected, _ := new(big.Rat).SetString(*reference)
	actual, ok := new(big.Rat).SetString(strconv.FormatFloat(observed, 'f', -1, 64))
	result.Compared++
	if !ok || actual.Cmp(expected) != 0 {
		result.Mismatch++
	}
}

func equalTicketSets(actual, official []int64) bool {
	official = slices.Clone(official)
	slices.Sort(actual)
	slices.Sort(official)
	return slices.Equal(actual, official)
}

func dealTime(deal mtapi.Deal) (int64, time.Time) { return deal.Ticket, deal.Time }

func recordsInside[T any](records []T, page *gateway.HistoryPage, index func(T) (int64, time.Time)) map[int64]T {
	interior := make(map[int64]T)
	for _, record := range records {
		ticket, when := index(record)
		// The broker requests have second precision and their endpoint
		// convention is unknown. Compare only strictly interior seconds.
		when = when.Truncate(time.Second)
		if when.After(page.From) && when.Before(page.Until) {
			interior[ticket] = record
		}
	}
	return interior
}

func aligned(observed, reference time.Time) bool {
	delta := observed.Sub(reference)
	return delta >= -5*time.Second && delta <= 5*time.Second
}

func tradeCount(deals []mtapi.Deal) int {
	count := 0
	for _, deal := range deals {
		if (deal.Type == mtapi.TypeBuy || deal.Type == mtapi.TypeSell) &&
			(deal.Entry == mtapi.DealEntryOut || deal.Entry == mtapi.DealEntryInOut || deal.Entry == mtapi.DealEntryOutBy) {
			count++
		}
	}
	return count
}

func valuesAt(scalars []mtapi.AccountDiagnosticScalar, capture *gateway.Capture) map[fieldLocation]float64 {
	values := make(map[fieldLocation]float64, len(scalars)+3)
	for _, scalar := range scalars {
		if (scalar.Section == "base_field" || scalar.Section == "extension_byte") && scalar.Offset >= 0 {
			values[fieldLocation{scalar.Section, scalar.Offset}] = scalar.Value
		}
	}
	if len(capture.Positions) > 0 {
		var profit, costs float64
		for _, position := range capture.Positions {
			profit += position.Profit
			costs += position.Swap + position.Commission
		}
		values[fieldLocation{"sum_position_profit", 0}] = profit
		values[fieldLocation{"sum_position_profit_swap_commission", 0}] = profit + costs
		values[fieldLocation{"balance_credit_and_net_positions", 0}] = capture.Balance + capture.Credit + (profit + costs)
	}
	return values
}

var totalNames = [...]string{"balance", "credit", "equity", "margin", "free_margin", "margin_level", "floating_pnl"}

func compareTotals(scalars [][]mtapi.AccountDiagnosticScalar, captures []*gateway.Capture, reference []referenceSample) map[string]totalComparison {
	first := valuesAt(scalars[0], captures[0])
	second := valuesAt(scalars[1], captures[1])
	results := make(map[string]totalComparison)
	for _, name := range totalNames {
		a, b := reference[0].Totals[name], reference[1].Totals[name]
		item := totalComparison{Change: "absent"}
		if a == nil || b == nil {
			results[name] = item
			continue
		}
		digits := captures[0].CurrencyDigits
		if name == "margin_level" {
			digits = 2
		}
		tolerance := 0.5*math.Pow10(-int(digits)) + 1e-9
		changed := math.Abs(*a-*b) > tolerance
		item.Change = "static"
		if changed {
			item.Change = "changed"
		}
		for location, before := range first {
			after, exists := second[location]
			if !exists || math.Abs(before-*a) > tolerance || math.Abs(after-*b) > tolerance {
				continue
			}
			if changed {
				if math.Abs(after-before) > tolerance {
					item.DiagnosticCandidates = append(item.DiagnosticCandidates, location)
				}
			} else {
				item.SameValueCandidates++
			}
		}
		slices.SortFunc(item.DiagnosticCandidates, func(a, b fieldLocation) int {
			if order := strings.Compare(a.Section, b.Section); order != 0 {
				return order
			}
			return a.Offset - b.Offset
		})
		results[name] = item
	}
	return results
}
