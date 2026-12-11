package mtapi

import (
	"context"
	"strings"
	"testing"

	"github.com/voorz/mtapi/internal/wire"
)

func TestMonitoringRejectsTrade(t *testing.T) {
	c := &Client{}
	err := c.sendEncryptedOn(nil, wire.CmdTrade, nil)
	if err == nil || !strings.Contains(err.Error(), "forbidden") {
		t.Fatalf("trade command not blocked: %v", err)
	}
}

func TestMonitoringRejectsUnknownCommand(t *testing.T) {
	c := &Client{}
	err := c.sendEncryptedOn(nil, 65535, nil)
	if err == nil || !strings.Contains(err.Error(), "forbidden") {
		t.Fatalf("unknown command not blocked: %v", err)
	}
}

func TestMonitoringRequiresExplicitHost(t *testing.T) {
	_, err := Dial(context.Background(), Config{
		Login:    12345,
		Password: "test-only",
		Server:   "Fake-MT5",
	})
	if err == nil || !strings.Contains(err.Error(), "explicit Server and Host") {
		t.Fatalf("missing Host not rejected: %v", err)
	}
}
