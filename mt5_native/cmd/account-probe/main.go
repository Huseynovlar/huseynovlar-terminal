package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/voorz/mtapi"
	"github.com/voorz/mtapi/internal/gateway"
	"github.com/voorz/mtapi/internal/probe"
)

func run(stage *string) error {
	server := flag.String("server", "", "exact demo broker server")
	address := flag.String("address", "", "allowlisted access point host:port")
	tlsName := flag.String("tls-name", "", "verified WebTerminal DNS name")
	output := flag.String("output", "", "new private evidence file outside the repository")
	history := flag.String("history-from", "", "optional RFC3339 start of a history window")
	historyUntil := flag.String("history-until", "", "optional RFC3339 end, defaults to now")
	flag.Parse()

	endpoint := mtapi.Endpoint{Address: *address, TLSName: *tlsName}
	if *server == "" || *output == "" || endpoint.Validate() != nil {
		return errors.New("required: -server, -address, -tls-name and -output")
	}
	if _, err := os.Lstat(*output); !errors.Is(err, os.ErrNotExist) {
		return errors.New("evidence path must name a new file")
	}
	var from time.Time
	now := time.Now().UTC().Truncate(time.Second)
	until := now
	if *historyUntil != "" {
		var err error
		until, err = time.Parse(time.RFC3339, *historyUntil)
		if err != nil || until.After(now) || *history == "" {
			return errors.New("invalid history-until bound")
		}
	}
	if *history != "" {
		var err error
		from, err = time.Parse(time.RFC3339, *history)
		if err != nil || from.Unix() < 0 || !from.Truncate(time.Second).Before(until.Truncate(time.Second)) ||
			until.Sub(from) > 24*time.Hour {
			return errors.New("invalid history-from window")
		}
	}
	login, secret, err := probe.Credential()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	*stage = "connect"
	client, err := endpoint.DialAccount(ctx, login, secret, *server)
	secret = ""
	if err != nil {
		return err
	}
	defer client.Close()
	*stage = "demo_scope"
	initial, ok := client.CachedAccount()
	if !ok || initial.Access.Kind != mtapi.AccountKindDemo {
		return errDemoScope
	}

	*stage = "snapshot"
	capture, err := gateway.CaptureAccount(ctx, client, *server)
	if err != nil {
		return err
	}
	*stage = "demo_scope"
	if capture.Access != initial.Access || capture.Access.Kind != mtapi.AccountKindDemo ||
		capture.Observation.Generation != initial.Observation.Generation {
		return errDemoScope
	}
	evidence := struct {
		Account gateway.Capture          `json:"account"`
		Initial mtapi.AccountObservation `json:"initial_account_observation"`
		Wire    mtapi.SessionCounters    `json:"wire"`
		History *gateway.HistoryPage     `json:"history,omitempty"`
	}{Account: capture, Initial: initial.Observation}
	if !from.IsZero() {
		*stage = "history"
		page, err := gateway.CaptureHistory(ctx, client, from, until)
		if err != nil {
			return err
		}
		evidence.History = &page
	}
	evidence.Wire = client.WireCounters()
	*stage = "demo_scope"
	if evidence.Wire.Generation != capture.Observation.Generation {
		return errDemoScope
	}
	*stage = "evidence"
	file, err := os.OpenFile(*output, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return errors.New("unable to create private evidence file")
	}
	defer file.Close()
	if err := json.NewEncoder(file).Encode(evidence); err != nil {
		return errors.New("evidence write failed")
	}
	return file.Sync()
}

var errDemoScope = errors.New("demo scope could not be verified on this session")

func main() {
	stage := "input"
	if err := run(&stage); err != nil {
		d := mtapi.SafeDiagnostic(stage, err)
		if errors.Is(err, errDemoScope) {
			d.Class = "demo_scope_unverified"
		}
		if json.NewEncoder(os.Stderr).Encode(d) != nil {
			fmt.Fprintln(os.Stderr, "unable to encode probe diagnostics")
		}
		if errors.Is(err, mtapi.ErrLoginRejected) {
			os.Exit(3)
		}
		os.Exit(1)
	}
}
