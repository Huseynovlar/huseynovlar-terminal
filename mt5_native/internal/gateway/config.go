package gateway

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"time"

	"github.com/voorz/mtapi"
)

type Configuration struct {
	Origin                string                      `json:"backend_origin"`
	BackendCAFile         string                      `json:"backend_ca_file,omitempty"`
	Installation          string                      `json:"installation"`
	SignerPath            string                      `json:"assignment_signer_file"`
	ReaderPath            string                      `json:"reader_token_file"`
	MaxSessions           int                         `json:"max_sessions"`
	ParallelDials         int                         `json:"parallel_dials"`
	ParallelHistory       int                         `json:"parallel_history"`
	ConnectionIDs         []string                    `json:"connection_ids"`
	Endpoints             map[string][]mtapi.Endpoint `json:"endpoints"`
	DirectoryTLS          []string                    `json:"directory_tls_names,omitempty"`
	HistoryStart          *time.Time                  `json:"history_start"`
	HistorySpoolDir       string                      `json:"history_spool_dir,omitempty"`
	DiagnosticsDir        string                      `json:"diagnostics_dir,omitempty"`
	VerifierOrigin        string                      `json:"verifier_origin,omitempty"`
	VerifierCAFile        string                      `json:"verifier_ca_file,omitempty"`
	VerifierKeyFile       string                      `json:"verifier_public_key_file,omitempty"`
	WSSSignerPath         string                      `json:"wss_signer_file,omitempty"`
	TrustedDemoSignerPath string                      `json:"trusted_demo_signer_file,omitempty"`
	TrustedRealSignerPath string                      `json:"trusted_real_signer_file,omitempty"`

	key            ed25519.PrivateKey
	wssKey         ed25519.PrivateKey
	trustedDemoKey ed25519.PrivateKey
	trustedRealKey ed25519.PrivateKey
}

func LoadConfiguration(path string) (Configuration, error) {
	var cfg Configuration
	data, err := readFile(path, 64<<10)
	if err != nil {
		return cfg, err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(&cfg) != nil || dec.Decode(new(any)) != io.EOF || cfg.Installation == "" ||
		len(cfg.Installation) > 128 || len(cfg.Endpoints)+len(cfg.DirectoryTLS) == 0 ||
		len(cfg.Endpoints) > 50 || len(cfg.DirectoryTLS) > 50 ||
		cfg.MaxSessions < 1 || cfg.MaxSessions > 50 || cfg.ParallelDials < 1 || cfg.ParallelDials > min(8, cfg.MaxSessions) ||
		cfg.ParallelHistory < 1 || cfg.ParallelHistory > min(8, cfg.MaxSessions) || len(cfg.ConnectionIDs) > 50 {
		return cfg, errors.New("invalid gateway configuration")
	}
	selected := make(map[string]bool, len(cfg.ConnectionIDs))
	for _, id := range cfg.ConnectionIDs {
		if !uuidPattern.MatchString(id) || selected[id] {
			return cfg, errors.New("invalid or duplicate connection id")
		}
		selected[id] = true
	}
	if cfg.HistoryStart != nil && (cfg.HistoryStart.Unix() < 0 || cfg.HistoryStart.After(time.Now())) {
		return cfg, errors.New("invalid history_start")
	}
	if cfg.DiagnosticsDir != "" {
		if err := checkDiagnosticsDir(cfg.DiagnosticsDir); err != nil {
			return cfg, err
		}
	}
	for server, endpoints := range cfg.Endpoints {
		if server == "" || len(server) > 128 || len(endpoints) < 1 || len(endpoints) > 8 {
			return cfg, errors.New("invalid broker endpoint allowlist")
		}
		seen := make(map[mtapi.Endpoint]bool, len(endpoints))
		for _, endpoint := range endpoints {
			if seen[endpoint] || endpoint.Validate() != nil {
				return cfg, errors.New("invalid or duplicate broker access point")
			}
			seen[endpoint] = true
		}
	}
	for _, name := range cfg.DirectoryTLS {
		if (mtapi.Endpoint{Address: name + ":443", TLSName: name}).Validate() != nil {
			return cfg, errors.New("invalid broker directory TLS allowlist")
		}
	}
	if _, err := readReader(cfg.ReaderPath); err != nil {
		return cfg, err
	}
	cfg.key, err = readSigner(cfg.SignerPath)
	if err == nil && cfg.WSSSignerPath != "" {
		cfg.wssKey, err = readSigner(cfg.WSSSignerPath)
		if err == nil && (cfg.key.Equal(cfg.wssKey) || cfg.HistorySpoolDir == "") {
			err = errors.New("WSS financial evidence requires a separate signing key and history spool")
		}
	}
	if err == nil && cfg.TrustedDemoSignerPath != "" {
		cfg.trustedDemoKey, err = readSigner(cfg.TrustedDemoSignerPath)
		if err == nil && (cfg.trustedDemoKey.Equal(cfg.key) ||
			cfg.trustedDemoKey.Equal(cfg.wssKey) || cfg.HistorySpoolDir == "") {
			err = errors.New("Trusted DEMO requires a separate signing key and history spool")
		}
	}
	if err == nil && cfg.TrustedRealSignerPath != "" {
		cfg.trustedRealKey, err = readSigner(cfg.TrustedRealSignerPath)
		if err == nil && (cfg.trustedRealKey.Equal(cfg.key) || cfg.trustedRealKey.Equal(cfg.wssKey) ||
			cfg.trustedRealKey.Equal(cfg.trustedDemoKey) || cfg.HistorySpoolDir == "") {
			err = errors.New("Trusted REAL Pilot requires a separate signing key and history spool")
		}
	}
	return cfg, err
}

// ValidateConfiguration checks mounted files and TLS configuration without running the pool.
func ValidateConfiguration(path string) error {
	config, err := LoadConfiguration(path)
	if err != nil {
		return err
	}
	if _, err := newBackend(config.Origin, config.BackendCAFile); err != nil {
		return err
	}
	if _, err := newFinancialSource(config); err != nil {
		return err
	}
	if config.HistorySpoolDir != "" {
		return checkHistorySpool(config.HistorySpoolDir)
	}
	return nil
}
