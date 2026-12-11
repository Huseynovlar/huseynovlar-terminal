package main

import (
	"context"
	"flag"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/voorz/mtapi"
)

func main() {
	company := flag.String("company", "", "company name in the MetaQuotes directory")
	flag.Parse()
	if strings.TrimSpace(*company) == "" {
		fmt.Fprintln(os.Stderr, "-company is required")
		os.Exit(1)
	}
	ctx, cancel := context.WithTimeout(
		context.Background(), 30*time.Second,
	)
	defer cancel()

	client := &http.Client{
		Timeout: 20 * time.Second,
		CheckRedirect: func(
			req *http.Request,
			via []*http.Request,
		) error {
			return http.ErrUseLastResponse
		},
	}

	companies, err := mtapi.SearchMQ(
		ctx, *company, client,
	)

	if err != nil {
		fmt.Println("DISCOVERY_FAILED:", err)
		os.Exit(1)
	}

	count := 0

	for _, company := range companies {
		for _, server := range company.Results {

			count++

			fmt.Printf(
				"SERVER=%s DEMO=%t ACCESS=%s\n",
				server.Name,
				server.IsDemo,
				strings.Join(server.Access, ","),
			)
		}
	}

	fmt.Printf("SERVERS_FOUND=%d\n", count)

	if count == 0 {
		os.Exit(2)
	}
}
