package gateway

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/voorz/mtapi"
)

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type identity struct {
	Connection    string
	Epoch         int64
	Login         string
	Server        string
	Worker        string
	AccountMode   string
	Company       string
	EndpointsID   [32]byte
	TrustID       string
	Approved      bool
	CanonicalID   string
	PilotRevision int64
}

type assignment struct {
	identity
	Expires                time.Time
	Credential             string
	CredentialClaim        string
	Paused                 bool
	HistoryExportRequested bool
	HistoryFrom            *int64
	Watermark              *int64
	Endpoints              []mtapi.Endpoint
	WSSAdmission           *wssAdmission
}

type directoryRow struct {
	Connection             string           `json:"id"`
	Epoch                  int64            `json:"epoch"`
	Login                  string           `json:"login"`
	Server                 string           `json:"server"`
	Desired                string           `json:"desired"`
	Actual                 string           `json:"actual"`
	PasswordConfigured     bool             `json:"password_configured"`
	Paused                 bool             `json:"history_paused"`
	HistoryExportRequested bool             `json:"history_export_requested"`
	HistoryFrom            *int64           `json:"history_from"`
	Watermark              *int64           `json:"history_until"`
	GatewayOwner           string           `json:"gateway_owner"`
	AccountMode            string           `json:"native_account_mode"`
	Company                string           `json:"broker_company"`
	Endpoints              []mtapi.Endpoint `json:"endpoints"`
	WSSAdmission           *wssAdmission    `json:"wss_admission"`
}

func (r directoryRow) configured() bool {
	login, err := strconv.ParseUint(r.Login, 10, 64)
	return err == nil && login != 0 && strconv.FormatUint(login, 10) == r.Login &&
		uuidPattern.MatchString(r.Connection) && r.Epoch > 0 && r.Server != "" && len(r.Server) <= 128 &&
		r.Company != "" && len(r.Company) <= 256 &&
		r.GatewayOwner == "NATIVE" && (r.AccountMode == "DEMO" || r.AccountMode == "REAL") &&
		r.Desired == "RUNNING" && r.PasswordConfigured
}

func (r directoryRow) identity(worker string) identity {
	endpoints, _ := json.Marshal(r.Endpoints)
	target := identity{
		Connection: r.Connection, Epoch: r.Epoch, Login: r.Login, Server: r.Server, Worker: worker,
		AccountMode: r.AccountMode, Company: r.Company, EndpointsID: sha256.Sum256(endpoints),
	}
	if r.WSSAdmission != nil {
		target.TrustID = r.WSSAdmission.ID
		if r.WSSAdmission.Method == trustedReal {
			target.CanonicalID = r.WSSAdmission.CanonicalID
			target.PilotRevision = r.WSSAdmission.Revision
		} else {
			target.Approved = r.WSSAdmission.Approved
		}
	}
	return target
}

func (r directoryRow) allowedEndpoints(cfg Configuration) bool {
	if r.WSSAdmission != nil && r.WSSAdmission.Method == trustedReal &&
		!r.WSSAdmission.validPilot(r.AccountMode, r.Endpoints, cfg) {
		return false
	}
	if r.Endpoints == nil {
		return true // R3 static assignment.
	}
	if len(r.Endpoints) < 1 || len(r.Endpoints) > 3 {
		return false
	}
	for _, endpoint := range r.Endpoints {
		if endpoint.Validate() != nil || !slices.Contains(cfg.DirectoryTLS, endpoint.TLSName) {
			return false
		}
	}
	return true
}

type claims struct {
	Audience        string `json:"aud"`
	Issuer          string `json:"iss"`
	Scope           string `json:"scope"`
	Worker          string `json:"sub"`
	Nonce           string `json:"jti"`
	Connection      string `json:"connection_id"`
	Login           string `json:"login"`
	Server          string `json:"server"`
	Epoch           int64  `json:"epoch"`
	IssuedAt        int64  `json:"iat"`
	Expires         int64  `json:"exp"`
	GatewayOwner    string `json:"gateway_owner"`
	AccountMode     string `json:"account_mode"`
	CredentialClaim string `json:"credential_claim,omitempty"`
	CaptureDigest   string `json:"capture_digest,omitempty"`
}

func newUUID() string {
	var id [16]byte
	_, _ = rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

func signPermit(key ed25519.PrivateKey, installation, scope string, target identity, claim string, now time.Time) string {
	return signScopedPermit(key, installation, "mt5-monitor-worker", scope, target, claim, "", now)
}

func signScopedPermit(key ed25519.PrivateKey, installation, audience, scope string, target identity, claim, digest string, now time.Time) string {
	body, _ := json.Marshal(claims{
		Audience: audience, Issuer: installation, Scope: scope,
		Worker: target.Worker, Nonce: newUUID(), Connection: target.Connection, Epoch: target.Epoch,
		Login: target.Login, Server: target.Server, IssuedAt: now.Unix(), Expires: now.Add(30 * time.Second).Unix(),
		GatewayOwner: "NATIVE", AccountMode: target.AccountMode, CredentialClaim: claim, CaptureDigest: digest,
	})
	encode := base64.RawURLEncoding.EncodeToString
	signed := encode([]byte(`{"alg":"EdDSA","kid":"native-account-gateway","typ":"JWT"}`)) + "." + encode(body)
	return signed + "." + encode(ed25519.Sign(key, []byte(signed)))
}

func readSigner(path string) (ed25519.PrivateKey, error) {
	data, err := readFile(path, 4096)
	if err != nil {
		return nil, err
	}
	defer clear(data)
	block, rest := pem.Decode(data)
	if block == nil || block.Type != "PRIVATE KEY" || len(strings.TrimSpace(string(rest))) != 0 {
		return nil, errors.New("expected a PKCS#8 assignment signer PEM")
	}
	defer clear(block.Bytes)
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("assignment signer must be Ed25519")
	}
	return key, nil
}

func readFile(path string, maxBytes int64) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("expected a regular configuration or secret file")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return readBounded(file, maxBytes)
}
