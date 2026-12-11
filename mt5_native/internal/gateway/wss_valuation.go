package gateway

import (
	"context"
	"math/big"
	"strconv"
	"time"

	"github.com/voorz/mtapi"
)

const (
	financialQuoteAge = 15 * time.Second
	financialSpecAge  = 30 * time.Second
)

type valuationIssue string

const (
	marginRulesUnverified valuationIssue = "MARGIN_RULES_UNVERIFIED"
	symbolUnverified      valuationIssue = "SYMBOL_UNVERIFIED"
	openCommissionUnknown valuationIssue = "OPEN_COMMISSION_UNVERIFIED"
	quoteUnavailable      valuationIssue = "FINANCIAL_QUOTE_UNAVAILABLE"
	conversionUnavailable valuationIssue = "CURRENCY_CONVERSION_UNAVAILABLE"
	historyAnchorMissing  valuationIssue = "HISTORY_ANCHOR_UNAVAILABLE"
)

func (issue valuationIssue) Error() string { return string(issue) }
func (issue valuationIssue) Unwrap() error { return errFinancial }

func (s *wssSession) specification(ctx context.Context, market wssMarket, name string) (mtapi.FinancialSymbolSpec, error) {
	now := time.Now()
	if previous, ok := s.specs[name]; ok && now.Sub(previous.time) < financialSpecAge {
		return previous.spec, nil
	}
	if _, ok := market.Symbol(name); !ok {
		if _, err := market.Symbols(ctx); err != nil {
			return mtapi.FinancialSymbolSpec{}, err
		}
		clear(s.specs)
	}
	spec, err := market.FinancialSpecification(ctx, name)
	if err != nil {
		return mtapi.FinancialSymbolSpec{}, err
	}
	if err := market.Subscribe(ctx, name); err != nil {
		return mtapi.FinancialSymbolSpec{}, err
	}
	s.specs[name] = timestampedSpec{spec: spec, time: now}
	return spec, nil
}

func confirmedValue(observed float64, admitted string) bool {
	actual := amount(strconv.FormatFloat(observed, 'f', 12, 64))
	expected := amount(admitted)
	return actual != nil && expected != nil && actual.Cmp(expected) == 0
}

func (s *wssSession) calculate(ctx context.Context, capture Capture) (*calculatedTotals, error) {
	input := valuationInputs{
		Currency: capture.Currency, FreeMarginBase: "equity",
		Floating: []string{}, EquityExtras: []string{}, FreeExtras: []string{}, Margin: []marginExposure{},
	}
	if len(capture.Positions) == 0 && len(capture.Orders) == 0 {
		return calculateAccount(capture, input)
	}
	market, supported := s.session.(wssMarket)
	if !supported || capture.Observation.ExtensionShape != nil && capture.Observation.ExtensionShape.MarginTiers != 0 {
		return nil, marginRulesUnverified
	}
	rules := make(map[string]admittedSymbol, len(s.target.WSSAdmission.Symbols))
	for _, rule := range s.target.WSSAdmission.Symbols {
		rules[rule.Symbol] = rule
	}
	directions := make(map[string]bool)
	addMargin := func(symbol string, kind int, volume, orderPrice float64) error {
		buy := kind == 0 || kind == 2 || kind == 4 || kind == 6
		if side, seen := directions[symbol]; seen && side != buy {
			return marginRulesUnverified
		}
		directions[symbol] = buy
		rule, known := rules[symbol]
		if !known {
			return symbolUnverified
		}
		exposure, err := s.marginExposure(ctx, market, capture, rule, kind, buy, volume, orderPrice)
		if err == nil {
			input.Margin = append(input.Margin, exposure)
		}
		return err
	}
	for _, position := range capture.Positions {
		if position.Commission != 0 {
			return nil, openCommissionUnknown
		}
		for _, value := range []float64{position.Profit, position.Swap} {
			text, err := decimal(value, 12)
			if err != nil {
				return nil, err
			}
			input.Floating = append(input.Floating, text)
		}
		if err := addMargin(position.Symbol, position.Type, position.Volume, position.Price); err != nil {
			return nil, err
		}
	}
	for _, order := range capture.Orders {
		if err := addMargin(order.Symbol, order.Type, order.VolumeCurrent, order.Price); err != nil {
			return nil, err
		}
	}
	return calculateAccount(capture, input)
}

func (s *wssSession) marginExposure(
	ctx context.Context, market wssMarket, capture Capture, rule admittedSymbol, kind int, buy bool, volume, orderPrice float64,
) (marginExposure, error) {
	spec, err := s.specification(ctx, market, rule.Symbol)
	if err != nil {
		return marginExposure{}, symbolUnverified
	}
	if spec.CalcMode != rule.CalcMode || spec.MarginCurrency != rule.MarginCurrency ||
		!confirmedValue(spec.ContractSize, rule.ContractSize) ||
		!confirmedValue(spec.InitialMargin, rule.InitialMargin) ||
		!confirmedValue(spec.HedgedMargin, rule.HedgedMargin) ||
		!confirmedValue(spec.MaintenanceMargin, rule.MaintenanceMargin) {
		return marginExposure{}, errWSSIntegrity
	}
	if kind < 0 || kind >= 6 {
		return marginExposure{}, marginRulesUnverified
	}
	key := strconv.Itoa(kind)
	rate, initialConfirmed := rule.MarginRates[key]
	maintenanceRate, maintenanceConfirmed := rule.MaintenanceRates[key]
	if !initialConfirmed || !maintenanceConfirmed {
		return marginExposure{}, marginRulesUnverified
	}
	if !confirmedValue(spec.InitialRates[kind], rate) || !confirmedValue(spec.MaintenanceRates[kind], maintenanceRate) {
		return marginExposure{}, errWSSIntegrity
	}
	if kind <= 1 && spec.MaintenanceRates[kind] > 0 {
		rate = maintenanceRate
	}
	if selected := amount(rate); selected == nil || selected.Sign() <= 0 || volume <= 0 {
		return marginExposure{}, marginRulesUnverified
	}
	quote, ok := market.Quote(rule.Symbol)
	if !ok || quote.SymbolID != spec.ID || time.Since(quote.Time) > financialQuoteAge {
		return marginExposure{}, quoteUnavailable
	}
	fx, err := s.marginConversion(ctx, market, spec.MarginCurrency, capture.Currency, rule.ConversionSymbol)
	if err != nil {
		return marginExposure{}, err
	}
	leg := marginExposure{
		Multiplier: rule.ContractSize, FX: fx.FloatString(12), MarginRate: rate,
		Volume: strconv.FormatFloat(volume, 'f', -1, 64),
	}
	fixed := spec.InitialMargin
	if kind <= 1 && spec.MaintenanceMargin > 0 {
		fixed = spec.MaintenanceMargin
	}
	if fixed > 0 {
		leg.Method = "fixed_per_lot"
		leg.Multiplier = strconv.FormatFloat(fixed, 'f', -1, 64)
		return leg, nil
	}
	// Positions use the executable side of the current quote. For a
	// pending order the requested entry price is the exposure price.
	if kind <= 1 {
		orderPrice = quote.Bid
		if buy {
			orderPrice = quote.Ask
		}
	}
	switch spec.CalcMode {
	case 0: // Forex
		leg.Method = "forex"
		leg.Leverage = strconv.Itoa(capture.Leverage)
	case 2: // CFD
		leg.Method = "contract_price"
		leg.Price = strconv.FormatFloat(orderPrice, 'f', -1, 64)
	case 4: // Leveraged CFD
		leg.Method = "contract_price_leveraged"
		leg.Price = strconv.FormatFloat(orderPrice, 'f', -1, 64)
		leg.Leverage = strconv.Itoa(capture.Leverage)
	case 5: // Forex without leverage
		leg.Method = "fixed_per_lot"
	default:
		return marginExposure{}, marginRulesUnverified
	}
	return leg, nil
}

func (s *wssSession) marginConversion(ctx context.Context, market wssMarket, from, to, symbol string) (*big.Rat, error) {
	multiplier := int64(1)
	if to == "USC" && from != "USC" {
		to, multiplier = "USD", 100
	}
	if from == to {
		return big.NewRat(multiplier, 1), nil
	}
	if symbol == "" {
		return nil, conversionUnavailable
	}
	spec, err := s.specification(ctx, market, symbol)
	if err != nil {
		return nil, conversionUnavailable
	}
	quote, exists := market.Quote(symbol)
	rate, valid := mtapi.QuoteConversion(quote, spec, from, to, true, time.Now(), financialQuoteAge)
	if !exists || !valid {
		return nil, conversionUnavailable
	}
	return rate.Mul(rate, big.NewRat(multiplier, 1)), nil
}
