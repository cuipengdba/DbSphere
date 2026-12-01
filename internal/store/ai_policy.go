package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

func migrateAIOrganizationPolicies(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS ai_organization_policies (
		organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
		configuration text NOT NULL
	);
	INSERT INTO dbsphere_schema_migrations(version) VALUES(80) ON CONFLICT DO NOTHING`)
	return err
}

func (s *Postgres) AIOrganizationPolicy(ctx context.Context, rawOrganization string) (string, error) {
	organization, err := requestedOrganization(ctx, rawOrganization, "")
	if err != nil || organization == "" {
		return "", ErrAccessInput
	}
	var configuration *string
	err = s.pool.QueryRow(ctx, `SELECT p.configuration FROM organizations o
		LEFT JOIN ai_organization_policies p ON p.organization_id=o.id WHERE o.id=$1`, organization).Scan(&configuration)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrAccessMissing
	}
	if err != nil || configuration == nil {
		return "", err
	}
	return *configuration, nil
}

func (s *Postgres) CompareAIOrganizationPolicy(ctx context.Context, rawOrganization, prior, replacement string) (bool, error) {
	organization, err := requestedOrganization(ctx, rawOrganization, "")
	if err != nil || organization == "" || replacement == "" {
		return false, ErrAccessInput
	}
	if prior == "" {
		tag, err := s.pool.Exec(ctx, `INSERT INTO ai_organization_policies(organization_id,configuration)
			SELECT id,$2 FROM organizations WHERE id=$1 ON CONFLICT DO NOTHING`, organization, replacement)
		return tag.RowsAffected() == 1, err
	}
	tag, err := s.pool.Exec(ctx, `UPDATE ai_organization_policies SET configuration=$3
		WHERE organization_id=$1 AND configuration=$2`, organization, prior, replacement)
	return tag.RowsAffected() == 1, err
}
