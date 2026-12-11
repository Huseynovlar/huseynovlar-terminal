package gateway

import (
	"context"
	"net/netip"
	"testing"

	"github.com/voorz/mtapi"
)

func TestDirectoryDiscoveryRequiresExactExnessDNSAndTLS(t *testing.T) {
	companies := []mtapi.CompanyResults{
		{Company: "Exness Ltd", Results: []mtapi.ServerInfo{
			{Name: "Exness-Demo", IsDemo: true, Access: []string{"8.8.8.8:443", "9.9.9.9:443", "127.0.0.1:443", "8.8.4.4:443"}},
			{Name: "Exness-Real", Access: []string{"8.8.8.8:443"}},
			{Name: "Exness-Ambiguous", Access: []string{"8.8.8.8:443"}},
		}},
		{Company: "Other", Results: []mtapi.ServerInfo{
			{Name: "exness-ambiguous", Access: []string{"8.8.8.8:443"}},
			{Name: "Exness-Wrong-Company", Access: []string{"8.8.8.8:443"}},
		}},
		{Results: []mtapi.ServerInfo{{Name: "Exness-Missing-Company"}}},
	}
	resolve := func(_ context.Context, _, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("8.8.8.8"), netip.MustParseAddr("8.8.4.4"), netip.MustParseAddr("127.0.0.1")}, nil
	}
	var probes int
	check := func(_ context.Context, point mtapi.Endpoint) bool {
		probes++
		if point.Address != "8.8.8.8:443" && point.Address != "8.8.4.4:443" {
			t.Fatalf("unchecked access point reached TLS check: %v", point)
		}
		return point.Address == "8.8.8.8:443"
	}
	got := discoverAccessPoints(context.Background(), companies, []string{"terminal.example.org"}, resolve, check)
	if probes != 2 || len(got) != 2 || got[0].Server != "Exness-Demo" || !got[0].DemoHint ||
		got[1].Server != "Exness-Real" || got[1].DemoHint {
		t.Fatalf("unexpected candidate evidence: %v", got)
	}
	for _, entry := range got {
		if len(entry.Endpoints) != 1 || entry.Endpoints[0].TLSName != "terminal.example.org" {
			t.Fatal("invalid certified access point")
		}
	}
}
