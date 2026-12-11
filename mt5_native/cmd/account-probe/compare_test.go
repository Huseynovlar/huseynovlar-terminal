package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/voorz/mtapi"
	"github.com/voorz/mtapi/internal/gateway"
)

func TestComparisonReportsMovingFieldsAndIndependentHistoryWithoutValues(t *testing.T) {
	start := time.Date(2026, 12, 11, 5, 0, 0, 0, time.UTC)
	after := start.Add(20 * time.Second)
	full := gateway.HistoryPage{From: start.Add(-time.Hour), Until: start}
	inner := gateway.HistoryPage{From: start.Add(-45 * time.Minute), Until: start.Add(-15 * time.Minute)}
	deal := mtapi.Deal{Ticket: 123456789, Time: start.Add(-30 * time.Minute), Type: 0, Entry: 1, Profit: 12.34, Comment: "private note"}
	full.Deals = []mtapi.Deal{deal}
	inner.Deals = []mtapi.Deal{deal}
	inner.Orders = []mtapi.Order{}
	access := mtapi.AccountAccess{Kind: mtapi.AccountKindDemo, InvestorMode: true}
	before := gateway.Capture{ObservedAt: start, Currency: "USD", CurrencyDigits: 2, Access: access}
	later := before
	later.ObservedAt = after
	observation := probeEvidence{Account: before, After: &later, History: &full, Overlap: &inner,
		Scalars: [][]mtapi.AccountDiagnosticScalar{
			{{Section: "extension_byte", Offset: 928, Value: 12.34}, {Section: "base_field", Offset: 21, Value: 12.34}},
			{{Section: "extension_byte", Offset: 928, Value: 17.21}, {Section: "base_field", Offset: 21, Value: 12.34}},
		}}
	firstProfit, secondProfit := 12.34, 17.21
	reference := webReference{Mode: "DEMO", Currency: "USD", Snapshots: []referenceSample{
		{ObservedAt: start, Totals: map[string]*float64{"floating_pnl": &firstProfit}},
		{ObservedAt: after, Totals: map[string]*float64{"floating_pnl": &secondProfit}},
	}, Statement: []referenceWindow{{From: inner.From, Until: inner.Until, DealTickets: []int64{deal.Ticket}, OrderTickets: []int64{}}}}
	summary := summarize(observation, &reference)
	if !summary.ReferenceSamplesAligned || summary.InteriorDealSetsAgree == nil || !*summary.InteriorDealSetsAgree ||
		summary.History[1].IndependentDealsAgree == nil || !*summary.History[1].IndependentDealsAgree ||
		summary.History[0].Orders != nil || summary.History[1].Orders == nil {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	fields := summary.Totals["floating_pnl"].DiagnosticCandidates
	if len(fields) != 1 || fields[0] != (fieldLocation{"extension_byte", 928}) {
		t.Fatalf("unexpected field matches: %+v", fields)
	}
	body, err := json.Marshal(summary)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"123456789", "private note", "12.34", "17.21"} {
		if strings.Contains(string(body), secret) {
			t.Fatalf("comparison exported private value %q", secret)
		}
	}
	reference.Snapshots[1].ObservedAt = after.Add(time.Minute)
	if summary := summarize(observation, &reference); summary.ReferenceSamplesAligned || len(summary.Totals) != 0 {
		t.Fatalf("compared against a stale reference: %+v", summary)
	}
	inner.Deals[0].Profit = 42
	if summary := summarize(observation, nil); summary.InteriorDealSetsAgree == nil || *summary.InteriorDealSetsAgree {
		t.Fatalf("missed inconsistent matching deal: %+v", summary)
	}
}
