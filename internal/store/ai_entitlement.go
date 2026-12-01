package store

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"time"

	"github.com/cuipengdba/dbsphere/internal/entitlement"
	"github.com/jackc/pgx/v5"
)

func migrateAIEntitlement(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS enterprise_ai_entitlement (
		singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
		document text NOT NULL DEFAULT '', sequence bigint NOT NULL DEFAULT 0,
		latest_use timestamptz, installed_at timestamptz, installed_by text
	);
	INSERT INTO enterprise_ai_entitlement(singleton) VALUES(true) ON CONFLICT DO NOTHING;
	INSERT INTO dbsphere_schema_migrations(version) VALUES(79) ON CONFLICT DO NOTHING`)
	return err
}

func (s *Postgres) ConfigureAIEntitlement(key ed25519.PublicKey) {
	s.aiEntitlementKey = append(ed25519.PublicKey(nil), key...)
}

type AIEntitlementStatus struct {
	DeploymentID string                 `json:"deploymentId"`
	Status       string                 `json:"status"`
	Issuer       string                 `json:"issuerFingerprint,omitempty"`
	License      *entitlement.AILicense `json:"license,omitempty"`
	InstalledAt  *time.Time             `json:"installedAt,omitempty"`
	InstalledBy  *string                `json:"installedBy,omitempty"`
}

func readAIEntitlement(ctx context.Context, tx pgx.Tx, lock bool) (entitlementRow, error) {
	var row entitlementRow
	query := `SELECT d.deployment_id::text,a.document,a.sequence,a.latest_use,a.installed_at,a.installed_by
		FROM enterprise_ai_entitlement a JOIN deployment_entitlement d ON d.singleton=a.singleton WHERE a.singleton`
	if lock {
		query += " FOR UPDATE OF a"
	}
	err := tx.QueryRow(ctx, query).Scan(&row.deployment, &row.document, &row.sequence, &row.latestUse, &row.installed, &row.actor)
	return row, err
}

func (s *Postgres) AIEntitlementStatus(ctx context.Context) (AIEntitlementStatus, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return AIEntitlementStatus{}, err
	}
	defer tx.Rollback(ctx)
	row, err := readAIEntitlement(ctx, tx, false)
	if err != nil {
		return AIEntitlementStatus{}, err
	}
	return s.aiEntitlementStatus(row, time.Now().UTC()), tx.Commit(ctx)
}

func (s *Postgres) aiEntitlementStatus(row entitlementRow, now time.Time) AIEntitlementStatus {
	state := AIEntitlementStatus{DeploymentID: row.deployment, Status: "disabled", InstalledAt: row.installed, InstalledBy: row.actor}
	if len(s.aiEntitlementKey) == 0 {
		return state
	}
	sum := sha256.Sum256(s.aiEntitlementKey)
	state.Issuer = hex.EncodeToString(sum[:])
	state.Status = "awaiting_license"
	if row.document == "" {
		return state
	}
	license, err := entitlement.VerifyAI([]byte(row.document), s.aiEntitlementKey)
	if err != nil || license.Deployment != row.deployment || license.Sequence != row.sequence {
		state.Status = "invalid"
		return state
	}
	var latest time.Time
	if row.latestUse != nil {
		latest = *row.latestUse
	}
	state.License = &license
	state.Status = license.Status(now, latest)
	return state
}

func (s *Postgres) ImportAIEntitlement(ctx context.Context, document []byte) error {
	license, err := entitlement.VerifyAI(document, s.aiEntitlementKey)
	if err != nil {
		return err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	row, err := readAIEntitlement(ctx, tx, true)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	var latest time.Time
	if row.latestUse != nil {
		latest = *row.latestUse
	}
	if license.Deployment != row.deployment || license.Status(now, latest) != "active" || license.Sequence < row.sequence ||
		license.Sequence == row.sequence && string(document) != row.document {
		return ErrEntitlementConflict
	}
	if license.Sequence > row.sequence {
		if _, err := tx.Exec(ctx, `UPDATE enterprise_ai_entitlement SET document=$1,sequence=$2,
			latest_use=greatest(latest_use,$3),installed_at=$3,installed_by=$4 WHERE singleton`,
			string(document), license.Sequence, now, accessActor(ctx, "admin")); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
