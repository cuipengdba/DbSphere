package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

var ErrServiceCatalogNotFound = errors.New("service catalog entry unavailable")
var ErrServiceCatalogConflict = errors.New("service catalog name or revision conflict")

type ServiceObjectives struct {
	AvailabilityPercent float64 `json:"availabilityPercent"`
	CoveragePercent     float64 `json:"coveragePercent"`
	ResponseSeconds     int     `json:"responseSeconds"`
	RecoverySeconds     int     `json:"recoverySeconds"`
}

type ServiceCatalogInput struct {
	Organization string            `json:"organization"`
	Name         string            `json:"name"`
	Owner        string            `json:"owner"`
	AssetIDs     []string          `json:"assetIds"`
	Objectives   ServiceObjectives `json:"objectives"`
	Revision     int64             `json:"revision"`
	Archived     bool              `json:"archived"`
}

type ServiceCatalogEntry struct {
	ID string `json:"id"`
	ServiceCatalogInput
}

func migrateServiceCatalog(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS service_catalog (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		organization_id uuid NOT NULL REFERENCES organizations(id),
		name text NOT NULL, owner text NOT NULL, objectives jsonb NOT NULL,
		revision bigint NOT NULL DEFAULT 1, archived boolean NOT NULL DEFAULT false,
		UNIQUE(organization_id,name)
	);
	CREATE TABLE IF NOT EXISTS service_catalog_members (
		service_id uuid NOT NULL REFERENCES service_catalog(id) ON DELETE CASCADE,
		asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
		PRIMARY KEY(service_id,asset_id)
	);
	CREATE INDEX IF NOT EXISTS service_catalog_members_asset ON service_catalog_members(asset_id);
	CREATE OR REPLACE FUNCTION clear_asset_service_membership() RETURNS trigger LANGUAGE plpgsql AS $$
	BEGIN
		UPDATE service_catalog SET revision=revision+1 WHERE id IN (
			SELECT service_id FROM service_catalog_members WHERE asset_id=OLD.id
		);
		DELETE FROM service_catalog_members WHERE asset_id=OLD.id;
		RETURN OLD;
	END $$;
	CREATE OR REPLACE TRIGGER service_catalog_asset_move AFTER UPDATE OF organization_id ON assets
		FOR EACH ROW WHEN (OLD.organization_id IS DISTINCT FROM NEW.organization_id)
		EXECUTE FUNCTION clear_asset_service_membership();
	CREATE OR REPLACE TRIGGER service_catalog_asset_delete BEFORE DELETE ON assets
		FOR EACH ROW EXECUTE FUNCTION clear_asset_service_membership();
	INSERT INTO dbsphere_schema_migrations(version) VALUES(83) ON CONFLICT DO NOTHING`)
	return err
}

const serviceCatalogColumns = `c.id::text,c.organization_id::text,c.name,c.owner,c.objectives,c.revision,c.archived,
	ARRAY(SELECT m.asset_id::text FROM service_catalog_members m WHERE m.service_id=c.id ORDER BY m.asset_id)`

const serviceCatalogScope = `($1::uuid IS NULL OR c.organization_id=$1)
	AND ($2::uuid[] IS NULL OR EXISTS(SELECT FROM service_catalog_members WHERE service_id=c.id))
	AND NOT EXISTS (
		SELECT FROM service_catalog_members m JOIN assets a ON a.id=m.asset_id
		WHERE m.service_id=c.id AND (a.organization_id<>c.organization_id OR ($2::uuid[] IS NOT NULL AND NOT (a.id=ANY($2))))
	)`

func scanServiceCatalog(row pgx.CollectableRow) (ServiceCatalogEntry, error) {
	var e ServiceCatalogEntry
	err := row.Scan(&e.ID, &e.Organization, &e.Name, &e.Owner, &e.Objectives, &e.Revision, &e.Archived, &e.AssetIDs)
	return e, err
}

func (s *Postgres) ServiceCatalog(ctx context.Context, scope []string, organization string) ([]ServiceCatalogEntry, error) {
	org, err := requestedOrganization(ctx, organization, "")
	if err != nil {
		return nil, ErrServiceReportInput
	}
	rows, err := s.pool.Query(ctx, `SELECT `+serviceCatalogColumns+` FROM service_catalog c WHERE `+serviceCatalogScope+
		` ORDER BY c.archived,c.name,c.id`, nullable(org), scope)
	if err != nil {
		return nil, err
	}
	entries, err := pgx.CollectRows(rows, scanServiceCatalog)
	return append([]ServiceCatalogEntry{}, entries...), err
}

func readServiceCatalog(ctx context.Context, tx pgx.Tx, scope []string, org, id string, lock bool) (ServiceCatalogEntry, error) {
	sql := `SELECT ` + serviceCatalogColumns + ` FROM service_catalog c WHERE ` + serviceCatalogScope + ` AND c.id=$3`
	if lock {
		sql += " FOR UPDATE OF c"
	}
	var e ServiceCatalogEntry
	err := tx.QueryRow(ctx, sql, nullable(org), scope, id).
		Scan(&e.ID, &e.Organization, &e.Name, &e.Owner, &e.Objectives, &e.Revision, &e.Archived, &e.AssetIDs)
	if errors.Is(err, pgx.ErrNoRows) {
		err = ErrServiceCatalogNotFound
	}
	return e, err
}

func (s *Postgres) SaveServiceCatalog(ctx context.Context, scope []string, id string, in ServiceCatalogInput) (ServiceCatalogEntry, error) {
	var result ServiceCatalogEntry
	org, err := requestedOrganization(ctx, in.Organization, "")
	in.Name, in.Owner = strings.TrimSpace(in.Name), strings.TrimSpace(in.Owner)
	slo := in.Objectives
	if err != nil || org == "" || !validChangeText(in.Name, 80) || !validChangeText(in.Owner, 120) ||
		!(slo.AvailabilityPercent > 0 && slo.AvailabilityPercent <= 100 && slo.CoveragePercent > 0 && slo.CoveragePercent <= 100) ||
		slo.ResponseSeconds < 1 || slo.ResponseSeconds > 7*86400 || slo.RecoverySeconds < 1 || slo.RecoverySeconds > 31*86400 ||
		len(in.AssetIDs) > serviceReportAssetLimit || (len(in.AssetIDs) == 0 && !in.Archived) ||
		(id == "" && (in.Revision != 0 || in.Archived)) || (id != "" && (!evidenceUUID.MatchString(id) || in.Revision < 1)) {
		return result, ErrServiceReportInput
	}
	seen := make(map[string]bool, len(in.AssetIDs))
	for _, assetID := range in.AssetIDs {
		if !evidenceUUID.MatchString(assetID) || seen[assetID] {
			return result, ErrServiceReportInput
		}
		seen[assetID] = true
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return result, serviceCatalogWriteError(err)
	}
	defer tx.Rollback(ctx)
	var locked []string
	err = tx.QueryRow(ctx, `SELECT ARRAY(SELECT id::text FROM assets WHERE id=ANY($1::uuid[])
		AND organization_id=$2 AND ($3::uuid[] IS NULL OR id=ANY($3)) ORDER BY id FOR SHARE)`,
		in.AssetIDs, org, scope).Scan(&locked)
	if err != nil {
		return result, err
	}
	if len(locked) != len(in.AssetIDs) {
		return result, ErrServiceReportInput
	}
	objectives, err := json.Marshal(slo)
	if err != nil {
		return result, ErrServiceReportInput
	}
	if id == "" {
		err = tx.QueryRow(ctx, `INSERT INTO service_catalog(organization_id,name,owner,objectives)
			VALUES($1,$2,$3,$4) RETURNING id::text`, org, in.Name, in.Owner, objectives).Scan(&id)
	} else {
		var current ServiceCatalogEntry
		current, err = readServiceCatalog(ctx, tx, scope, org, id, true)
		if err != nil {
			return result, serviceCatalogWriteError(err)
		}
		if current.Revision != in.Revision {
			return result, ErrServiceCatalogConflict
		}
		_, err = tx.Exec(ctx, `UPDATE service_catalog SET name=$2,owner=$3,objectives=$4,archived=$5,
			revision=revision+1 WHERE id=$1`, id, in.Name, in.Owner, objectives, in.Archived)
	}
	if err != nil {
		return result, serviceCatalogWriteError(err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM service_catalog_members WHERE service_id=$1`, id); err != nil {
		return result, serviceCatalogWriteError(err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO service_catalog_members(service_id,asset_id)
		SELECT $1,unnest($2::uuid[])`, id, locked); err != nil {
		return result, serviceCatalogWriteError(err)
	}
	in.Organization, in.AssetIDs, in.Revision = org, locked, in.Revision+1
	result = ServiceCatalogEntry{ID: id, ServiceCatalogInput: in}
	return result, serviceCatalogWriteError(tx.Commit(ctx))
}

func serviceCatalogWriteError(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505", "40001", "40P01":
			return ErrServiceCatalogConflict
		case "23503":
			return ErrServiceReportInput
		}
	}
	return err
}
