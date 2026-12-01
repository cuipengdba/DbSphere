package entitlement

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"time"
)

const aiDomain = "DbSphere enterprise AI license v1\n"

type AILicense struct {
	Deployment string    `json:"deploymentId"`
	Sequence   int64     `json:"sequence"`
	IssuedAt   time.Time `json:"issuedAt"`
	StartsAt   time.Time `json:"startsAt"`
	ExpiresAt  time.Time `json:"expiresAt"`
}

func (l AILicense) valid() bool {
	return deploymentID.MatchString(l.Deployment) && l.Sequence > 0 && !l.IssuedAt.IsZero() &&
		!l.StartsAt.IsZero() && l.ExpiresAt.After(l.StartsAt) && l.ExpiresAt.After(l.IssuedAt) &&
		l.ExpiresAt.Sub(l.StartsAt) <= 5*366*24*time.Hour
}

func (l AILicense) Status(now, latestUse time.Time) string {
	return (License{IssuedAt: l.IssuedAt, StartsAt: l.StartsAt, ExpiresAt: l.ExpiresAt}).Status(now, latestUse)
}

func IssueAI(data []byte, key ed25519.PrivateKey) ([]byte, error) {
	var claims AILicense
	if len(data) > MaxFileSize || len(key) != ed25519.PrivateKeySize || decode(data, &claims) != nil || !claims.valid() {
		return nil, ErrInvalid
	}
	return issueSigned(aiDomain, claims, key)
}

func VerifyAI(data []byte, key ed25519.PublicKey) (AILicense, error) {
	var claims AILicense
	if readSigned(aiDomain, data, key, &claims) != nil || !claims.valid() {
		return AILicense{}, ErrInvalid
	}
	return claims, nil
}

func issueSigned(domain string, claims any, key ed25519.PrivateKey) ([]byte, error) {
	canonical, err := json.Marshal(claims)
	if err != nil {
		return nil, err
	}
	signature := ed25519.Sign(key, append([]byte(domain), canonical...))
	return json.Marshal(signedLicense{1, base64.StdEncoding.EncodeToString(canonical), base64.StdEncoding.EncodeToString(signature)})
}

func readSigned(domain string, data []byte, key ed25519.PublicKey, claims any) error {
	var file signedLicense
	if len(data) > MaxFileSize || len(key) != ed25519.PublicKeySize || decode(data, &file) != nil || file.Version != 1 {
		return ErrInvalid
	}
	payload, payloadErr := base64.StdEncoding.Strict().DecodeString(file.Payload)
	signature, sigErr := base64.StdEncoding.Strict().DecodeString(file.Signature)
	if payloadErr != nil || sigErr != nil || !ed25519.Verify(key, append([]byte(domain), payload...), signature) {
		return ErrInvalid
	}
	return decode(payload, claims)
}
