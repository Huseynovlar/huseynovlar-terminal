package gateway

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/voorz/mtapi"
)

var candidateName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)

type directoryCandidate struct {
	Server    string           `json:"server"`
	DemoHint  bool             `json:"metaquotes_demo_hint"`
	Endpoints []mtapi.Endpoint `json:"endpoints"`
}

func (p *Pool) refreshDirectory(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Minute)
	defer ticker.Stop()
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	client := &http.Client{Timeout: 10 * time.Second, Transport: transport}
	defer client.CloseIdleConnections()
	for ctx.Err() == nil {
		query, cancel := context.WithTimeout(ctx, 45*time.Second)
		companies, err := mtapi.SearchMQ(query, "Exness", client)
		if err == nil {
			candidates := discoverAccessPoints(query, companies, p.cfg.DirectoryTLS,
				net.DefaultResolver.LookupNetIP, func(ctx context.Context, point mtapi.Endpoint) bool {
					return point.CheckWebTerminal(ctx) == nil
				})
			cancel()
			if len(candidates) != 0 && ctx.Err() == nil {
				p.publishDirectoryCandidates(ctx, candidates)
			}
		} else {
			cancel()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (p *Pool) publishDirectoryCandidates(ctx context.Context, candidates []directoryCandidate) {
	payload, err := json.Marshal(struct {
		ObservedAtMS int64                `json:"observed_at_ms"`
		Candidates   []directoryCandidate `json:"candidates"`
	}{time.Now().UnixMilli(), candidates})
	if err != nil || len(payload) > 65536 {
		return
	}
	id := newUUID()
	digest := sha256.Sum256(payload)
	token := signScopedPermit(p.cfg.key, p.cfg.Installation, "mt5-monitor-worker", "directory-candidates",
		identity{Connection: id, Worker: id, Epoch: 1, AccountMode: "DEMO"}, "", hex.EncodeToString(digest[:]), time.Now())
	_, _ = p.backend.request(ctx, http.MethodPost, "/api/v1/internal/mt5-monitor/directory-candidates",
		token, payload, http.StatusNoContent, 0)
}

func discoverAccessPoints(
	ctx context.Context, companies []mtapi.CompanyResults, names []string,
	resolve func(context.Context, string, string) ([]netip.Addr, error),
	check func(context.Context, mtapi.Endpoint) bool,
) []directoryCandidate {
	dns := make(map[netip.Addr][]string)
	for _, name := range names {
		request, cancel := context.WithTimeout(ctx, 2*time.Second)
		ips, err := resolve(request, "ip", name)
		cancel()
		if err != nil || !mtapi.PublicDNSAnswers(ips) {
			continue
		}
		for _, ip := range ips {
			ip = ip.Unmap()
			if !slices.Contains(dns[ip], name) {
				dns[ip] = append(dns[ip], name)
			}
		}
	}
	counts := make(map[string]int)
	for _, company := range companies {
		for _, server := range company.Results {
			counts[strings.ToLower(server.Name)]++
		}
	}
	var result []directoryCandidate
	verified := make(map[mtapi.Endpoint]bool)
	for _, company := range companies {
		labels := strings.Fields(company.Company)
		if len(labels) == 0 || !strings.EqualFold(labels[0], "Exness") {
			continue
		}
		for _, server := range company.Results {
			if ctx.Err() != nil || len(result) >= 192 {
				return result
			}
			key := strings.ToLower(server.Name)
			if !strings.HasPrefix(key, "exness-") || !candidateName.MatchString(server.Name) || counts[key] != 1 {
				continue
			}
			entry := directoryCandidate{Server: server.Name, DemoHint: server.IsDemo}
			for _, address := range server.Access {
				host, port, err := net.SplitHostPort(address)
				ip, ipErr := netip.ParseAddr(host)
				if err != nil || ipErr != nil || port != "443" {
					continue
				}
				ip = ip.Unmap()
				for _, name := range dns[ip] {
					point := mtapi.Endpoint{Address: net.JoinHostPort(ip.String(), port), TLSName: name}
					if len(entry.Endpoints) == 3 || slices.Contains(entry.Endpoints, point) || point.Validate() != nil {
						continue
					}
					ok, tested := verified[point]
					if !tested && len(verified) < 12 && ctx.Err() == nil {
						request, cancel := context.WithTimeout(ctx, 3*time.Second)
						ok = check(request, point)
						cancel()
						verified[point] = ok
					}
					if ok {
						entry.Endpoints = append(entry.Endpoints, point)
					}
				}
			}
			if len(entry.Endpoints) != 0 {
				result = append(result, entry)
			}
		}
	}
	return result
}
