package store

import (
	"context"

	"github.com/jackc/pgx/v5"
)

func migrateTraceQuality(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `ALTER TABLE trace_spans ADD COLUMN IF NOT EXISTS service_version text;
		ALTER TABLE trace_spans ADD COLUMN IF NOT EXISTS transport text;
		ALTER TABLE trace_spans ADD COLUMN IF NOT EXISTS message_system text;
		ALTER TABLE trace_pending_spans ADD COLUMN IF NOT EXISTS service_version text;
		ALTER TABLE trace_pending_spans ADD COLUMN IF NOT EXISTS transport text;
		ALTER TABLE trace_pending_spans ADD COLUMN IF NOT EXISTS message_system text;
		INSERT INTO dbsphere_schema_migrations(version) VALUES(84) ON CONFLICT DO NOTHING`)
	return err
}
