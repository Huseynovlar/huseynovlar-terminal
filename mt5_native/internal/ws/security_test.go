package ws

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRejectMismatchedTLSName(t *testing.T) {
	peer := httptest.NewTLSServer(http.NotFoundHandler())
	defer peer.Close()
	roots := x509.NewCertPool()
	roots.AddCert(peer.Certificate())
	_, err := Dial(context.Background(), strings.TrimPrefix(peer.URL, "https://"), "/terminal", Options{
		TLSConfig: &tls.Config{RootCAs: roots, ServerName: "other-broker.invalid"},
	})
	var mismatch x509.HostnameError
	if !errors.As(err, &mismatch) {
		t.Fatalf("trusted certificate for the wrong host was not rejected: %v", err)
	}
}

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
