package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/voorz/mtapi/internal/gateway"
)

const healthAddress = "127.0.0.1:8091"

var version = "development"

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	if err := run(); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run() error {
	if len(os.Args) == 2 {
		switch os.Args[1] {
		case "version":
			_, err := io.WriteString(os.Stdout, version+"\n")
			return err
		case "healthcheck":
			healthClient := &http.Client{Timeout: time.Second}
			if loopbackStatus(healthClient, "/healthz") != http.StatusOK {
				return errors.New("gateway health check failed")
			}
			return nil
		case "diagnostic-report":
			return diagnosticReport(os.Stdout, &http.Client{Timeout: time.Second})
		}
	}
	if len(os.Args) == 3 && os.Args[1] == "validate-config" {
		if err := gateway.ValidateConfiguration(os.Args[2]); err != nil {
			return errors.New("gateway configuration rejected")
		}
		_, err := io.WriteString(os.Stdout, "native account configuration valid\n")
		return err
	}
	if len(os.Args) == 3 && os.Args[1] == "wire-report" {
		return gateway.WriteWireReport(os.Stdout, os.Args[2])
	}
	if os.Getenv("NATIVE_MT5_ACCOUNT_ENABLED") != "true" {
		return errors.New("native account gateway is disabled")
	}
	if len(os.Args) != 2 {
		return errors.New("expected the gateway configuration file")
	}

	pool, err := configuredPool(os.Args[1])
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", healthAddress)
	if err != nil {
		return err
	}
	defer listener.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		if !pool.Status().FinancialReady() {
			http.Error(w, "verified Native financial data unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("GET /status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(pool.Status())
	})
	server := &http.Server{
		Handler: mux, ReadHeaderTimeout: 2 * time.Second, WriteTimeout: 2 * time.Second, IdleTimeout: 2 * time.Second,
		MaxHeaderBytes: 4096,
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		pool.Run(ctx)
	}()
	go func() {
		<-ctx.Done()
		_ = server.Close()
	}()
	log.Printf("native account gateway %s started with capacity for %d sessions", version, pool.Status().MaxSessions)
	err = server.Serve(listener)
	cancel()
	<-stopped
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func configuredPool(path string) (*gateway.Pool, error) {
	config, err := gateway.LoadConfiguration(path)
	if err != nil {
		return nil, errors.New("gateway configuration rejected")
	}
	pool, err := gateway.NewPool(config)
	if err != nil {
		return nil, errors.New("gateway backend or spool configuration rejected")
	}
	return pool, nil
}

func loopbackStatus(client *http.Client, path string) int {
	response, err := client.Get("http://" + healthAddress + path)
	if err != nil {
		return 0
	}
	_ = response.Body.Close()
	return response.StatusCode
}

func diagnosticReport(w io.Writer, client *http.Client) error {
	report := struct {
		Version   string              `json:"version"`
		Recorded  time.Time           `json:"recorded_at_utc"`
		Health    int                 `json:"health_http_status"`
		Readiness int                 `json:"financial_readiness_http_status"`
		Pool      *gateway.PoolStatus `json:"pool"`
	}{
		Version: version, Recorded: time.Now().UTC(),
		Health: loopbackStatus(client, "/healthz"), Readiness: loopbackStatus(client, "/readyz"),
	}
	status, err := client.Get("http://" + healthAddress + "/status")
	if err == nil {
		defer status.Body.Close()
		if status.StatusCode == http.StatusOK {
			var pool gateway.PoolStatus
			if json.NewDecoder(io.LimitReader(status.Body, 16<<10)).Decode(&pool) == nil {
				report.Pool = &pool
			}
		}
	}
	if err := json.NewEncoder(w).Encode(report); err != nil {
		return err
	}
	if report.Health != http.StatusOK || report.Pool == nil || report.Readiness == 0 {
		return errors.New("gateway diagnostic endpoints unavailable")
	}
	return nil
}
