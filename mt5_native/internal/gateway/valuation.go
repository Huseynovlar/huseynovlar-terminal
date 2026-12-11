package gateway

import (
	"math/big"
	"regexp"
)

var valuationDecimal = regexp.MustCompile(`^-?[0-9]{1,26}(\.[0-9]{1,12})?$`)

// valuationInputs describe a reconciled account capture. The source supplies
// native P&L legs and effective margin exposures after applying the account's
// tiers, hedging and pending-order rules. An explicit empty array is meaningful.
type valuationInputs struct {
	Currency       string           `json:"currency"`
	Floating       []string         `json:"floating"`
	PriceExposures []priceExposure  `json:"price_exposures,omitempty"`
	EquityExtras   []string         `json:"equity_adjustments"`
	Margin         []marginExposure `json:"margin_exposures"`
	FreeMarginBase string           `json:"free_margin_base"`
	FreeExtras     []string         `json:"free_margin_adjustments"`
}

type priceExposure struct {
	Method     string `json:"method"`
	Side       string `json:"side"`
	Volume     string `json:"volume"`
	Open       string `json:"open_price"`
	Close      string `json:"close_price"`
	Multiplier string `json:"multiplier"`
	TickSize   string `json:"tick_size,omitempty"`
	FX         string `json:"fx_to_account"`
}

type marginExposure struct {
	Method     string `json:"method"`
	Volume     string `json:"volume"`
	Multiplier string `json:"multiplier"`
	Price      string `json:"price,omitempty"`
	Leverage   string `json:"leverage,omitempty"`
	MarginRate string `json:"margin_rate"`
	FX         string `json:"fx_to_account"`
}

type calculatedTotals struct {
	equity, margin, freeMargin, floating, marginLevel string
}

func amount(text string) *big.Rat {
	if !valuationDecimal.MatchString(text) {
		return nil
	}
	value, _ := new(big.Rat).SetString(text)
	return value
}

func addAmounts(values []string) *big.Rat {
	total := new(big.Rat)
	for _, text := range values {
		value := amount(text)
		if value == nil {
			return nil
		}
		total.Add(total, value)
	}
	return total
}

func calculatePositionPnL(legs []priceExposure) *big.Rat {
	total := new(big.Rat)
	for _, leg := range legs {
		volume, open, close := amount(leg.Volume), amount(leg.Open), amount(leg.Close)
		multiplier, fx := amount(leg.Multiplier), amount(leg.FX)
		if volume == nil || open == nil || close == nil || multiplier == nil || fx == nil ||
			volume.Sign() <= 0 || multiplier.Sign() <= 0 || fx.Sign() <= 0 {
			return nil
		}
		delta := new(big.Rat).Sub(close, open)
		switch leg.Side {
		case "sell":
			delta.Neg(delta)
		case "buy":
		default:
			return nil
		}
		switch leg.Method {
		case "tick_value":
			tickSize := amount(leg.TickSize)
			if tickSize == nil || tickSize.Sign() <= 0 {
				return nil
			}
			delta.Quo(delta, tickSize)
		case "contract_price":
			if leg.TickSize != "" {
				return nil
			}
		default:
			return nil
		}
		total.Add(total, delta.Mul(delta, volume).Mul(delta, multiplier).Mul(delta, fx))
	}
	return total
}

func calculateMargin(legs []marginExposure) *big.Rat {
	total := new(big.Rat)
	for _, leg := range legs {
		volume, factor, rate, fx := amount(leg.Volume), amount(leg.Multiplier), amount(leg.MarginRate), amount(leg.FX)
		if volume == nil || factor == nil || rate == nil || fx == nil ||
			volume.Sign() <= 0 || factor.Sign() < 0 || rate.Sign() < 0 || fx.Sign() <= 0 {
			return nil
		}
		base := new(big.Rat).Mul(volume, factor)
		switch leg.Method {
		case "forex":
			leverage := amount(leg.Leverage)
			if leg.Price != "" || leverage == nil || leverage.Sign() <= 0 || factor.Sign() <= 0 {
				return nil
			}
			base.Quo(base, leverage)
		case "contract_price", "contract_price_leveraged":
			price := amount(leg.Price)
			if price == nil || price.Sign() <= 0 || factor.Sign() <= 0 {
				return nil
			}
			base.Mul(base, price)
			if leg.Method == "contract_price_leveraged" {
				leverage := amount(leg.Leverage)
				if leverage == nil || leverage.Sign() <= 0 {
					return nil
				}
				base.Quo(base, leverage)
			} else if leg.Leverage != "" {
				return nil
			}
		case "fixed_per_lot":
			if leg.Price != "" || leg.Leverage != "" {
				return nil
			}
		default:
			return nil
		}
		total.Add(total, base.Mul(base, rate).Mul(base, fx))
	}
	return total
}

// calculateAccount runs after identity, investor and capture validation. Result
// amounts are quantized in the native account currency. Stage 7 owns USD
// normalization and still checks independent proof over the final payload.
func calculateAccount(capture Capture, input valuationInputs) (*calculatedTotals, error) {
	if input.Currency != capture.Currency || capture.CurrencyDigits > 12 ||
		input.Floating == nil || input.EquityExtras == nil || input.Margin == nil || input.FreeExtras == nil ||
		len(input.Floating) > 16384 || len(input.PriceExposures) > 4096 || len(input.EquityExtras) > 16384 ||
		len(input.Margin) > 16384 || len(input.FreeExtras) > 16384 {
		return nil, errFinancial
	}
	digits := int(capture.CurrencyDigits)
	balanceText, balanceErr := decimal(capture.Balance, digits)
	creditText, creditErr := decimal(capture.Credit, digits)
	balance, credit := amount(balanceText), amount(creditText)
	floating, equityExtras := addAmounts(input.Floating), addAmounts(input.EquityExtras)
	positionPnL := calculatePositionPnL(input.PriceExposures)
	margin, freeExtras := calculateMargin(input.Margin), addAmounts(input.FreeExtras)
	if balanceErr != nil || creditErr != nil || balance == nil || credit == nil ||
		floating == nil || positionPnL == nil || equityExtras == nil || margin == nil || freeExtras == nil {
		return nil, errFinancial
	}
	floating.Add(floating, positionPnL)
	floating = amount(floating.FloatString(digits))
	margin = amount(margin.FloatString(digits))
	if floating == nil || margin == nil {
		return nil, errFinancial
	}
	equity := new(big.Rat).Add(balance, credit)
	equity.Add(equity, floating).Add(equity, equityExtras)
	equity = amount(equity.FloatString(digits))
	if equity == nil {
		return nil, errFinancial
	}
	var freeBase *big.Rat
	switch input.FreeMarginBase {
	case "equity":
		freeBase = equity
	case "balance":
		freeBase = balance
	default:
		return nil, errFinancial
	}
	free := new(big.Rat).Add(freeBase, freeExtras)
	free.Sub(free, margin)
	level := new(big.Rat)
	if margin.Sign() > 0 {
		level.Quo(equity, margin).Mul(level, big.NewRat(100, 1))
	}
	if level.Sign() < 0 {
		return nil, errFinancial
	}
	out := &calculatedTotals{
		equity: equity.FloatString(digits), margin: margin.FloatString(digits),
		freeMargin: free.FloatString(digits), floating: floating.FloatString(digits), marginLevel: level.FloatString(12),
	}
	if amount(out.freeMargin) == nil || amount(out.marginLevel) == nil {
		return nil, errFinancial
	}
	return out, nil
}
