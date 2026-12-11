package mtapi

import "testing"

func TestEndpointRequiresPublicAddressesAndVerifiedHost(t *testing.T) {
	for _, target := range []string{
		"127.0.0.1:443", "[::1]:443", "[::ffff:192.168.0.1]:443", "169.254.169.254:80",
		"100.64.0.10:443", "[fe80::1%en0]:443", "192.0.2.2:443", "mt5.internal:443", "public.example.org:0",
	} {
		if err := (Endpoint{Address: target, TLSName: "web.example.org"}).Validate(); err == nil {
			t.Errorf("forbidden endpoint accepted: %s", target)
		}
	}
	for _, target := range []string{"1.1.1.1:443", "[2606:4700:4700::1111]:443", "public.example.org:443"} {
		if err := (Endpoint{Address: target, TLSName: "web.example.org"}).Validate(); err != nil {
			t.Errorf("eligible endpoint rejected: %s: %v", target, err)
		}
		if err := (Endpoint{Address: target, TLSName: "127.0.0.1"}).Validate(); err == nil {
			t.Errorf("endpoint accepted without a verified DNS name: %s", target)
		}
	}
}
