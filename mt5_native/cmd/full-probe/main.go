package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/voorz/mtapi"
	"github.com/voorz/mtapi/internal/probe"
)

func run() int {
	server := flag.String("server", "", "exact demo broker server")
	address := flag.String("address", "", "reviewed access point host:port")
	tlsName := flag.String("tls-name", "", "verified WebTerminal DNS name")
	flag.Parse()
	endpoint := mtapi.Endpoint{Address: *address, TLSName: *tlsName}
	if *server == "" || endpoint.Validate() != nil {
		fmt.Fprintln(os.Stderr, "required: -server, -address and -tls-name")
		return 1
	}
	login, password, err := probe.Credential()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	started := time.Now()
	c, err := endpoint.DialMarket(ctx, login, password, *server)
	password = ""
	if err != nil {
		fmt.Println("AUTH_FAILED")
		return 2
	}

	defer c.Close()

	fmt.Printf("AUTH_PASS=%s\n", time.Since(started))

	failures := 0

	fmt.Println("=== ACCOUNT ===")

	_, err = c.Account(ctx)
	if err != nil {
		fmt.Printf("ACCOUNT_FAIL=%v\n", err)
		failures++

	}

	fmt.Println("=== POSITIONS ===")

	positions, err := c.Positions(ctx)
	if err != nil {
		fmt.Printf("POSITIONS_FAIL=%v\n", err)
		failures++
	} else {
		fmt.Printf("POSITIONS_COUNT=%d\n", len(positions))
	}

	fmt.Println("=== ORDERS ===")

	orders, err := c.Orders(ctx)
	if err != nil {
		fmt.Printf("ORDERS_FAIL=%v\n", err)
		failures++
	} else {
		fmt.Printf("ORDERS_COUNT=%d\n", len(orders))
	}

	fmt.Println("=== DEAL HISTORY ===")

	started = time.Now()
	deals, err := c.Deals(
		ctx, time.Time{}, time.Now().UTC(),
	)

	if err != nil {
		fmt.Printf("DEALS_FAIL=%v\n", err)
		failures++
	} else {
		fmt.Printf("DEALS_COUNT=%d\n", len(deals))
		fmt.Printf("DEALS_DURATION=%s\n", time.Since(started))

	}

	fmt.Println("=== SYMBOL DIRECTORY ===")

	symbols, err := c.Symbols(ctx)
	if err != nil {
		fmt.Printf("SYMBOLS_FAIL=%v\n", err)
		return 3
	}

	fmt.Printf("SYMBOL_COUNT=%d\n", len(symbols))

	candidates := make([]string, 0)

	for name := range symbols {
		upper := strings.ToUpper(name)

		if strings.HasPrefix(upper, "XAUUSD") ||
			strings.HasPrefix(upper, "EURUSD") ||
			strings.HasPrefix(upper, "BTCUSD") ||
			strings.HasPrefix(upper, "USTEC") ||
			strings.HasPrefix(upper, "USOIL") {

			candidates = append(candidates, name)
		}
	}

	sort.Strings(candidates)

	fmt.Printf("AVAILABLE_SYMBOLS=%v\n", candidates)

	selected := make([]string, 0)
	prefixes := []string{
		"XAUUSD", "EURUSD", "BTCUSD", "USTEC", "USOIL",
	}

	for _, prefix := range prefixes {
		for _, name := range candidates {
			if strings.HasPrefix(strings.ToUpper(name), prefix) {
				selected = append(selected, name)
				break
			}
		}
	}

	if len(selected) == 0 {
		fmt.Println("MARKET_TEST_NO_SYMBOLS")
		return 4
	}

	fmt.Printf("SELECTED_SYMBOLS=%v\n", selected)

	fmt.Println("=== LIVE WSS QUOTES: 30 SECONDS ===")

	var quoteCount atomic.Uint64
	var invalidCount atomic.Uint64

	c.OnQuote(func(q mtapi.Quote) {
		quoteCount.Add(1)

		if q.Bid <= 0 || q.Ask <= 0 || q.Ask < q.Bid {
			invalidCount.Add(1)
		}
	})

	if err := c.Subscribe(ctx, selected...); err != nil {
		fmt.Printf("SUBSCRIBE_FAIL=%v\n", err)
		failures++
	} else {
		ticker := time.NewTicker(5 * time.Second)

		for i := 0; i < 6; i++ {
			select {
			case <-ctx.Done():
				ticker.Stop()
				return 5
			case <-ticker.C:
			}

			fmt.Printf(
				"ELAPSED=%ds QUOTES=%d INVALID=%d\n",
				(i+1)*5,
				quoteCount.Load(),
				invalidCount.Load(),
			)

			for _, name := range selected {
				if q, ok := c.Quote(name); ok {
					fmt.Printf(
						"%s BID=%.6f ASK=%.6f AGE=%s\n",
						name, q.Bid, q.Ask,
						time.Since(q.Time).Round(time.Millisecond),
					)
				}
			}
		}

		ticker.Stop()

		fmt.Printf("TOTAL_QUOTES=%d\n", quoteCount.Load())
		fmt.Printf("INVALID_QUOTES=%d\n", invalidCount.Load())
		fmt.Printf(
			"QUOTES_PER_SECOND=%.2f\n",
			float64(quoteCount.Load())/30,
		)

		if quoteCount.Load() == 0 || invalidCount.Load() > 0 {
			failures++
		}

		for _, name := range selected {
			if _, ok := c.Quote(name); !ok {
				fmt.Printf("NO_QUOTE=%s\n", name)
				failures++
			}
		}
	}

	c.OnQuote(nil)

	fmt.Println("=== HISTORICAL CANDLES ===")

	for _, name := range selected {
		for _, tf := range []mtapi.Timeframe{
			mtapi.TFM1,
			mtapi.TFM5,
			mtapi.TFH1,
			mtapi.TFD1,
		} {
			reqCtx, stop := context.WithTimeout(
				ctx, 10*time.Second,
			)

			candles, err := c.Candles(
				reqCtx, name, tf, 100,
			)

			stop()

			if err != nil {
				fmt.Printf(
					"CANDLES_FAIL %s %s: %v\n",
					name, tf.String(), err,
				)
				failures++
				continue
			}

			fmt.Printf(
				"CANDLES %s %s COUNT=%d\n",
				name, tf.String(), len(candles),
			)

			if len(candles) > 0 {
				last := candles[len(candles)-1]

				fmt.Printf(
					"LAST_BAR=%s O=%.6f H=%.6f L=%.6f C=%.6f\n",
					last.Time.UTC(),
					last.Open, last.High,
					last.Low, last.Close,
				)
			} else {
				failures++
			}
		}
	}

	fmt.Println("=== FINAL RESULT ===")
	fmt.Printf("FAILURES=%d\n", failures)
	fmt.Println("INVESTOR_MODE=UNVERIFIED")
	fmt.Println("FINANCIAL_SEMANTICS=UNVERIFIED")
	fmt.Println("TICK_COMPLETENESS=UNVERIFIED")
	fmt.Println("FULL_PROBE_COMPLETE")

	if failures > 0 {
		return 6
	}

	return 0
}

func main() {
	os.Exit(run())
}
