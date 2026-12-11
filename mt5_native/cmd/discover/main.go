package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"time"

	"github.com/voorz/mtapi"
)

func main() {
	company := flag.String("company", "", "company name in the MetaQuotes directory")
	exact := flag.String("exact-server", "", "return one unverified candidate by exact server name")
	known := flag.String("check-candidate-file", "", "check saved discovery evidence without requerying MetaQuotes")
	origin := flag.String("approved-origin", "", "operator-approved WebTerminal TLS hostname and port")
	flag.Parse()
	if *known != "" {
		if err := checkSavedCandidate(*known, *origin); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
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
	if strings.TrimSpace(*exact) != "" {
		result, count := exactMatch(companies, strings.TrimSpace(*exact))
		if count != 1 {
			fmt.Fprintf(os.Stderr, "Expected one exact directory match; received %d\n", count)
			os.Exit(2)
		}
		if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
			os.Exit(1)
		}
		return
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

func checkSavedCandidate(path, origin string) error {
	host, port, err := net.SplitHostPort(origin)
	trusted := mtapi.Endpoint{Address: origin, TLSName: host}
	if err != nil || trusted.Validate() != nil {
		return fmt.Errorf("an approved DNS hostname and port are required")
	}
	file, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("unable to open saved candidate")
	}
	defer file.Close()
	info, err := file.Stat()
	var saved candidate
	if err != nil || !info.Mode().IsRegular() || info.Size() > 16<<10 ||
		json.NewDecoder(io.LimitReader(file, 16<<10)).Decode(&saved) != nil ||
		saved.Status != "UNVERIFIED_TLS_AND_MODE" || len(saved.Access) == 0 || len(saved.Access) > 16 {
		return fmt.Errorf("invalid saved MetaQuotes candidate")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	answers, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(answers) == 0 || len(answers) > 16 {
		return fmt.Errorf("approved TLS hostname DNS unavailable")
	}
	result := struct {
		DNSMatches   int    `json:"approved_dns_matches"`
		Upgrades     int    `json:"verified_tls_upgrades"`
		Verification string `json:"verification"`
	}{Verification: "SERVER_IDENTITY_AND_MODE_UNVERIFIED"}
	for _, point := range intersectAccessPoints(saved.Access, answers, port, host) {
		result.DNSMatches++
		if point.CheckWebTerminal(ctx) == nil {
			result.Upgrades++
		}
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func intersectAccessPoints(access []string, dns []netip.Addr, port, tlsName string) []mtapi.Endpoint {
	allowed := make(map[netip.Addr]bool, len(dns))
	for _, item := range dns {
		allowed[item.Unmap()] = true
	}
	var matches []mtapi.Endpoint
	for _, candidate := range access {
		address, candidatePort, err := net.SplitHostPort(candidate)
		ip, ipErr := netip.ParseAddr(address)
		if err != nil || ipErr != nil || candidatePort != port || !allowed[ip.Unmap()] {
			continue
		}
		point := mtapi.Endpoint{Address: net.JoinHostPort(ip.Unmap().String(), port), TLSName: tlsName}
		if point.Validate() == nil {
			matches = append(matches, point)
			delete(allowed, ip.Unmap())
		}
	}
	return matches
}

type candidate struct {
	Source  string   `json:"source"`
	Server  string   `json:"server"`
	Company string   `json:"company"`
	Access  []string `json:"unverified_access_points"`
	Status  string   `json:"verification"`
}

func exactMatch(companies []mtapi.CompanyResults, serverName string) (candidate, int) {
	var result candidate
	count := 0
	for _, company := range companies {
		for _, server := range company.Results {
			if strings.EqualFold(server.Name, serverName) {
				result = candidate{"MetaQuotes public MT5 directory", server.Name, company.Company,
					server.Access, "UNVERIFIED_TLS_AND_MODE"}
				count++
			}
		}
	}
	return result, count
}
