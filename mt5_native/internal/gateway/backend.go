package gateway

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

var errBackend = errors.New("stage 7 request rejected or unavailable")
var errCredentialReply = errors.New("stage 7 credential reply unavailable")

type backendStatusError struct{ status int }

func (e backendStatusError) Error() string { return "stage 7 request rejected" }

func backendFailure(err error, credential bool) string {
	if credential && errors.Is(err, errCredentialReply) {
		return "CREDENTIAL_UNAVAILABLE"
	}
	var response backendStatusError
	if errors.As(err, &response) {
		switch response.status {
		case http.StatusUnauthorized, http.StatusForbidden:
			return "AUTHORIZATION_REJECTED"
		case http.StatusConflict:
			return "LEASE_HELD"
		case http.StatusGone:
			return "LEASE_EXPIRED"
		case http.StatusServiceUnavailable:
			if credential {
				return "CREDENTIAL_UNAVAILABLE"
			}
		}
	}
	return "BACKEND_UNAVAILABLE"
}

type backend struct {
	origin string
	client *http.Client
	tls    *tls.Config
}

func newBackend(origin, caFile string) (*backend, error) {
	target, err := url.Parse(origin)
	if err != nil || target.Scheme != "https" || target.Hostname() == "" ||
		target.Path != "" && target.Path != "/" || target.RawPath != "" || target.RawQuery != "" || target.ForceQuery ||
		target.Fragment != "" || target.User != nil || target.Opaque != "" {
		return nil, errors.New("stage 7 backend must be an explicit HTTPS origin")
	}
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12}
	if caFile != "" {
		pem, err := readFile(caFile, 256<<10)
		roots := x509.NewCertPool()
		if err != nil || !roots.AppendCertsFromPEM(pem) {
			return nil, errors.New("invalid Stage 7 CA bundle")
		}
		tlsConfig.RootCAs = roots
	}
	return &backend{
		origin: strings.TrimSuffix(target.String(), "/"),
		tls:    tlsConfig,
		client: &http.Client{
			Timeout: 5 * time.Second,
			Transport: &http.Transport{
				TLSClientConfig:        tlsConfig,
				ForceAttemptHTTP2:      true,
				MaxIdleConnsPerHost:    16,
				MaxConnsPerHost:        16,
				IdleConnTimeout:        30 * time.Second,
				MaxResponseHeaderBytes: 16 << 10,
			},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

func (b *backend) request(ctx context.Context, method, path, permit string, body []byte, status int, maxBytes int64) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, method, b.origin+path, bytes.NewReader(body))
	if err != nil {
		return nil, errBackend
	}
	request.Header.Set("Authorization", "Bearer "+permit)
	if len(body) != 0 {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := b.client.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errBackend
	}
	defer response.Body.Close()
	if response.StatusCode != status {
		return nil, backendStatusError{response.StatusCode}
	}
	data, err := readBounded(response.Body, maxBytes)
	if err != nil {
		return nil, errBackend
	}
	return data, nil
}

func readReader(path string) (string, error) {
	data, err := readFile(path, 4096)
	if err != nil {
		return "", err
	}
	defer clear(data)
	token := strings.TrimSpace(string(data))
	if token == "" || strings.IndexFunc(token, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		return "", errors.New("invalid Stage 7 reader token file")
	}
	return token, nil
}

func (b *backend) directory(ctx context.Context, readerPath string) ([]directoryRow, error) {
	token, err := readReader(readerPath)
	if err != nil {
		return nil, errBackend
	}
	data, err := b.request(ctx, http.MethodGet, "/api/v1/accounts/monitoring?view=native", token, nil, http.StatusOK, 4<<20)
	if err != nil {
		return nil, err
	}
	var rows []directoryRow
	if json.Unmarshal(data, &rows) != nil || rows == nil {
		return nil, errBackend
	}
	return rows, nil
}

func (b *backend) capacity(ctx context.Context, token string) error {
	_, err := b.request(ctx, http.MethodPost, "/api/v1/internal/mt5-monitor/capacity", token, nil, http.StatusNoContent, 0)
	return err
}

func (b *backend) credential(ctx context.Context, token string) (password, claim string, err error) {
	data, err := b.request(ctx, http.MethodPost, "/api/v1/internal/mt5-monitor/credential", token, nil, http.StatusOK, 4096)
	if err != nil {
		return "", "", err
	}
	defer clear(data)
	var reply struct {
		Password string `json:"investor_password"`
		Claim    string `json:"credential_claim"`
	}
	if json.Unmarshal(data, &reply) != nil || reply.Password == "" || len(reply.Password) > 472 ||
		!uuidPattern.MatchString(reply.Claim) {
		return "", "", errCredentialReply
	}
	return reply.Password, reply.Claim, nil
}

func (b *backend) diagnostic(ctx context.Context, token, state string, revoke bool) error {
	payload, _ := json.Marshal(struct {
		State  string `json:"state"`
		Revoke bool   `json:"revoke_unconfirmed_credential,omitempty"`
	}{state, revoke})
	_, err := b.request(ctx, http.MethodPost, "/api/v1/internal/mt5-monitor/diagnostic", token, payload, http.StatusNoContent, 0)
	return err
}

func (b *backend) heartbeat(ctx context.Context, token string) error {
	_, err := b.request(ctx, http.MethodPost, "/api/v1/internal/mt5-monitor/heartbeat", token, nil, http.StatusNoContent, 0)
	return err
}

func (b *backend) verifyProgress(ctx context.Context, token string) error {
	_, err := b.request(ctx, http.MethodPost, "/api/v1/internal/mt5-monitor/progress", token,
		[]byte(`{"state":"VERIFYING_INVESTOR_ACCESS"}`), http.StatusNoContent, 0)
	return err
}

func readBounded(r io.Reader, maxBytes int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil || int64(len(data)) > maxBytes {
		return nil, errors.New("invalid or oversized input")
	}
	return data, nil
}
