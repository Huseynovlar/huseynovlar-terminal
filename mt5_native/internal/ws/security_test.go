package ws

import (
	"context"
	"crypto/tls"
	"strings"
	"testing"
)

func TestRejectInsecureTLS(t *testing.T) {
	_, err := Dial(
		context.Background(),
		"127.0.0.1:1",
		"/terminal",
		Options{
			TLSConfig: &tls.Config{
				InsecureSkipVerify: true,
			},
		},
	)
	if err == nil || !strings.Contains(err.Error(), "insecure TLS forbidden") {
		t.Fatalf("insecure TLS not rejected: %v", err)
	}
}
