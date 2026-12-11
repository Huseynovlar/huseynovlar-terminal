package main

import (
	"net/netip"
	"testing"
)

func TestIntersectRequiresApprovedDNSAndPort(t *testing.T) {
	dns := []netip.Addr{netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("127.0.0.1")}
	got := intersectAccessPoints([]string{
		"1.1.1.1:443", "9.9.9.9:443", "1.1.1.1:444", "127.0.0.1:443",
		"[::ffff:1.1.1.1]:443", "unknown.org:443",
	}, dns, "443", "approved.example.com")
	if len(got) != 1 || got[0].Address != "1.1.1.1:443" || got[0].TLSName != "approved.example.com" {
		t.Fatalf("unexpected approved subset: %+v", got)
	}
}
