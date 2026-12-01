package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/cuipengdba/dbsphere/internal/entitlement"
	"github.com/cuipengdba/dbsphere/internal/remoteobs"
	"github.com/cuipengdba/dbsphere/internal/store"
)

func configureEntitlement(pg *store.Postgres) error {
	key, err := entitlementPublicKey("DBSPHERE_ENTITLEMENT_PUBLIC_KEY")
	if err != nil {
		return err
	}
	pg.ConfigureEntitlement(key)
	key, err = entitlementPublicKey("DBSPHERE_AI_ENTITLEMENT_PUBLIC_KEY")
	if err != nil {
		return err
	}
	pg.ConfigureAIEntitlement(key)
	return nil
}

func entitlementPublicKey(prefix string) (ed25519.PublicKey, error) {
	path := strings.TrimSpace(os.Getenv(prefix + "_FILE"))
	encoded := strings.TrimSpace(os.Getenv(prefix + "_PEM_BASE64"))
	if path == "" && encoded == "" {
		return nil, nil
	}
	if path != "" && encoded != "" || len(encoded) > 8192 {
		return nil, errors.New("configure exactly one public key source for " + prefix)
	}
	var wire []byte
	var err error
	if path != "" {
		wire, err = remoteobs.ReadFile(path, 4096)
	} else {
		wire, err = base64.StdEncoding.Strict().DecodeString(encoded)
	}
	if err != nil {
		return nil, errors.New("cannot read public key for " + prefix)
	}
	key, err := entitlement.ParsePublicKey(wire)
	if err != nil {
		return nil, errors.New("invalid public key for " + prefix)
	}
	return key, nil
}

func issueEntitlement(args []string) error {
	return issueLicense("license-issue", args, entitlement.Issue)
}

func issueAILicense(args []string) error {
	return issueLicense("ai-license-issue", args, entitlement.IssueAI)
}

func issueLicense(command string, args []string, issue func([]byte, ed25519.PrivateKey) ([]byte, error)) error {
	if len(args) != 2 {
		return errors.New("use " + command + " PRIVATE_KEY CLAIMS_FILE")
	}
	wire, err := remoteobs.ReadFile(args[0], 4096)
	if err != nil {
		return errors.New("cannot read issuer key")
	}
	key, err := entitlement.ParsePrivateKey(wire)
	if err != nil {
		return err
	}
	claims, err := remoteobs.ReadFile(args[1], entitlement.MaxFileSize)
	if err != nil {
		return errors.New("cannot read license claims")
	}
	signed, err := issue(claims, key)
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(append(signed, '\n'))
	return err
}

func runEntitlementClock(ctx context.Context, pg *store.Postgres, log *slog.Logger) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		if err := pg.CheckpointEntitlementClock(ctx, time.Now()); err != nil && ctx.Err() == nil {
			log.Warn("entitlement clock checkpoint failed", "error", err)
		}
		if err := pg.PruneAIQueue(ctx); err != nil && ctx.Err() == nil {
			log.Warn("enterprise AI queue retention failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
