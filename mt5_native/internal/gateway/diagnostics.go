package gateway

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/voorz/mtapi"
)

const (
	diagnosticTTL      = 2 * time.Minute
	diagnosticInterval = 10 * time.Second
	diagnosticLimit    = 256 << 10
	reportName         = "wire-report.json"
)

type accountPush interface {
	AccountChanges() <-chan struct{}
}

type diagnosticWire interface {
	AccountTrace() mtapi.AccountWireTrace
	WireCounters() mtapi.SessionCounters
}

type diagnosticSample struct {
	CapturedAt          time.Time                `json:"captured_at"`
	Account             mtapi.AccountObservation `json:"account_record"`
	LoginReplyBytes     int                      `json:"login_reply_bytes"`
	ServerBuild         uint16                   `json:"server_build"`
	Kind                uint8                    `json:"observed_account_kind"`
	CurrencyDigits      uint32                   `json:"currency_digits"`
	Positions           int                      `json:"positions"`
	Orders              int                      `json:"pending_orders"`
	BalanceChanged      bool                     `json:"reported_balance_changed"`
	CreditChanged       bool                     `json:"reported_credit_changed"`
	CaptureMilliseconds float64                  `json:"capture_ms"`
	Wire                mtapi.SessionCounters    `json:"wire"`
	Startup             []mtapi.FrameObservation `json:"startup_frames"`
	Frames              []mtapi.FrameObservation `json:"frames"`
}

type diagnosticDocument struct {
	Schema    int                `json:"schema"`
	ExpiresAt time.Time          `json:"expires_at"`
	Samples   []diagnosticSample `json:"samples"`
}

func checkDiagnosticsDir(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil || !filepath.IsAbs(dir) || info.Mode().Perm() != 0o700 || !info.IsDir() {
		return errors.New("diagnostics requires an absolute private 0700 directory")
	}
	return nil
}

func (p *Pool) persistDiagnostics(now time.Time, accounts map[string]*poolAccount) error {
	document := diagnosticDocument{Schema: 1}
	for _, account := range accounts {
		sample := account.worker.sample.Load()
		if sample != nil && now.Sub(sample.CapturedAt) < diagnosticTTL {
			document.Samples = append(document.Samples, *sample)
			expiration := sample.CapturedAt.Add(diagnosticTTL)
			if document.ExpiresAt.IsZero() || expiration.Before(document.ExpiresAt) {
				document.ExpiresAt = expiration
			}
		}
	}
	path := filepath.Join(p.cfg.DiagnosticsDir, reportName)
	if len(document.Samples) == 0 {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	slices.SortFunc(document.Samples, func(a, b diagnosticSample) int { return b.CapturedAt.Compare(a.CapturedAt) })
	content, err := json.Marshal(document)
	if err != nil || len(content) >= diagnosticLimit {
		return errors.New("cannot encode bounded diagnostic report")
	}
	file, err := os.CreateTemp(p.cfg.DiagnosticsDir, ".report-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(content)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

// WriteWireReport exports only current metadata from the protected directory.
func WriteWireReport(w io.Writer, dir string) error {
	if checkDiagnosticsDir(dir) != nil {
		return errors.New("diagnostics directory unavailable")
	}
	path := filepath.Join(dir, reportName)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		return errors.New("diagnostic report unavailable")
	}
	raw, err := readFile(path, diagnosticLimit)
	if err != nil {
		return errors.New("diagnostic report unavailable")
	}
	var document diagnosticDocument
	if json.Unmarshal(raw, &document) != nil || document.Schema != 1 || !time.Now().Before(document.ExpiresAt) {
		return errors.New("diagnostic report expired or invalid")
	}
	return json.NewEncoder(w).Encode(document)
}
