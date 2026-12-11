package gateway

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

var errVerification = errors.New("independent native investor verification unavailable")

// The financial source supplies reconciled data for one authenticated WSS
// session and its binding.
type financialSession interface {
	session
	Binding() string
	FinancialAccount(context.Context) (Capture, accountTotals, error)
}

type evidenceRequest struct {
	identity
	Company         string
	Binding         string
	Scope           string
	Digest          string
	CapturedAt      int64
	CredentialClaim string
	WindowFrom      int64
	WindowUntil     int64
}

// The verifier binds a financial permit to the exact capture. Its signer is
// either the independent verifier or the separately scoped WSS admission key.
type verifier struct {
	key     ed25519.PublicKey
	request func(context.Context, evidenceRequest) (string, error)
}

type signedEvidence struct {
	claims
	Company     string `json:"company"`
	Challenge   string `json:"challenge"`
	Digest      string `json:"capture_digest"`
	Investor    bool   `json:"investor_verified"`
	TrustID     string `json:"trust_id,omitempty"`
	CanonicalID string `json:"canonical_account_id,omitempty"`
}

func (v *verifier) permit(ctx context.Context, installation string, input evidenceRequest) (string, error) {
	if v == nil || v.request == nil || len(v.key) != ed25519.PublicKeySize ||
		len(input.Binding) != 64 || strings.IndexFunc(input.Binding, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) >= 0 || input.Company == "" {
		return "", errVerification
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	token, err := v.request(ctx, input)
	if err != nil || len(token) > 4096 || ctx.Err() != nil {
		return "", errVerification
	}
	now := time.Now()
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return "", errVerification
	}
	decode := base64.RawURLEncoding.DecodeString
	signature, err := decode(parts[2])
	if err != nil || !ed25519.Verify(v.key, []byte(parts[0]+"."+parts[1]), signature) {
		return "", errVerification
	}
	var header struct {
		Alg string `json:"alg"`
	}
	raw, err := decode(parts[0])
	if err != nil || json.Unmarshal(raw, &header) != nil || header.Alg != "EdDSA" {
		return "", errVerification
	}
	var grant signedEvidence
	raw, err = decode(parts[1])
	age := now.UnixMilli() - input.CapturedAt
	if err != nil || json.Unmarshal(raw, &grant) != nil ||
		grant.Issuer != installation || grant.Audience != "mt5-monitor-worker" ||
		grant.GatewayOwner != "NATIVE" || grant.AccountMode != input.AccountMode ||
		grant.TrustID != input.TrustID || grant.CanonicalID != input.CanonicalID ||
		!uuidPattern.MatchString(input.CredentialClaim) || grant.CredentialClaim != input.CredentialClaim ||
		grant.Scope != input.Scope || !grant.Investor || grant.Challenge != input.Binding ||
		grant.Connection != input.Connection || grant.Login != input.Login || grant.Server != input.Server ||
		grant.Company != input.Company || grant.Worker != input.Worker || grant.Epoch != input.Epoch ||
		grant.Digest != input.Digest || !uuidPattern.MatchString(grant.Nonce) ||
		grant.IssuedAt < now.Unix()-120 || grant.IssuedAt > now.Unix() ||
		grant.Expires <= now.Unix() || grant.Expires > grant.IssuedAt+120 ||
		grant.IssuedAt*1000-input.CapturedAt < -999 || grant.IssuedAt*1000-input.CapturedAt > 30000 ||
		age < 0 || age > 30000 {
		return "", errVerification
	}
	return token, nil
}
