package store

import (
	"context"
	"errors"
	"time"

	"github.com/cuipengdba/dbsphere/internal/ai"
	"github.com/jackc/pgx/v5"
)

var ErrAIQueueFull = errors.New("enterprise AI queue is full")
var ErrAIEntitlementInactive = errors.New("enterprise AI entitlement is inactive")

func migrateAIQueue(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS ai_review_queue (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
		created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
		expires_at timestamptz NOT NULL,
		state text NOT NULL CHECK(state IN ('queued','running','complete')),
		tokens integer NOT NULL CHECK(tokens>=0)
	);
	CREATE INDEX IF NOT EXISTS ai_review_queue_organization ON ai_review_queue(organization_id,created_at,id);
	INSERT INTO dbsphere_schema_migrations(version) VALUES(81) ON CONFLICT DO NOTHING`)
	return err
}

func (s *Postgres) EnqueueAIReview(ctx context.Context, organization string, maximum int) (string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	if err := lockAIQueue(ctx, tx, organization); err != nil {
		return "", err
	}
	var queued int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM ai_review_queue
		WHERE organization_id=$1 AND state='queued' AND expires_at>clock_timestamp()`, organization).Scan(&queued); err != nil {
		return "", err
	}
	if queued >= maximum {
		return "", ErrAIQueueFull
	}
	var id string
	if err := tx.QueryRow(ctx, `INSERT INTO ai_review_queue(organization_id,expires_at,state,tokens)
		VALUES($1,clock_timestamp()+interval '15 seconds','queued',0) RETURNING id::text`, organization).Scan(&id); err != nil {
		return "", err
	}
	return id, tx.Commit(ctx)
}

func lockAIQueue(ctx context.Context, tx pgx.Tx, organization string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,1742081))`, organization)
	return err
}

func (s *Postgres) ClaimAIReview(ctx context.Context, organization, id, revision string, policy ai.OrganizationPolicy, reserved int) (bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	if err := lockAIQueue(ctx, tx, organization); err != nil {
		return false, err
	}
	var first bool
	var running int
	var tokens int64
	if err := tx.QueryRow(ctx, `SELECT coalesce((SELECT id=$2::uuid FROM ai_review_queue
		WHERE organization_id=$1 AND state='queued' AND expires_at>clock_timestamp()
		ORDER BY created_at,id LIMIT 1),false),
		count(*) FILTER (WHERE state='running' AND expires_at>clock_timestamp()),
		coalesce(sum(tokens) FILTER (WHERE created_at >= date_trunc('day',clock_timestamp(),'UTC')
			OR state='running' AND expires_at>clock_timestamp()),0)
		FROM ai_review_queue WHERE organization_id=$1`, organization, id).Scan(&first, &running, &tokens); err != nil {
		return false, err
	}
	if !first || running >= policy.Concurrency {
		return false, nil
	}
	if tokens+int64(reserved) > int64(policy.DailyTokens) {
		return false, ErrAIBudgetExceeded
	}
	var configuration string
	err = tx.QueryRow(ctx, `SELECT configuration FROM ai_organization_policies
		WHERE organization_id=$1 FOR SHARE`, organization).Scan(&configuration)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && configuration != revision {
		return false, ai.ErrSettingsChanged
	}
	if err != nil {
		return false, err
	}
	row, err := readAIEntitlement(ctx, tx, true)
	if err != nil {
		return false, err
	}
	now := time.Now().UTC()
	if s.aiEntitlementStatus(row, now).Status != "active" {
		return false, ErrAIEntitlementInactive
	}
	if _, err := tx.Exec(ctx, `UPDATE enterprise_ai_entitlement SET latest_use=greatest(latest_use,$1) WHERE singleton`, now); err != nil {
		return false, err
	}
	tag, err := tx.Exec(ctx, `UPDATE ai_review_queue SET state='running',tokens=$3,
		expires_at=clock_timestamp()+interval '135 seconds'
		WHERE organization_id=$1 AND id=$2 AND state='queued' AND expires_at>clock_timestamp()`, organization, id, reserved)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, tx.Commit(ctx)
}

func (s *Postgres) EndAIReview(ctx context.Context, organization, id string, tokens *int) error {
	if tokens == nil {
		_, err := s.pool.Exec(ctx, `DELETE FROM ai_review_queue WHERE organization_id=$1 AND id=$2 AND state='queued'`, organization, id)
		return err
	}
	_, err := s.pool.Exec(ctx, `UPDATE ai_review_queue SET state='complete',tokens=$3
		WHERE organization_id=$1 AND id=$2 AND state='running'`, organization, id, *tokens)
	return err
}

func (s *Postgres) PruneAIQueue(ctx context.Context) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM ai_review_queue
		WHERE expires_at < least(clock_timestamp()-interval '48 hours',date_trunc('day',clock_timestamp(),'UTC'))`)
	return err
}
