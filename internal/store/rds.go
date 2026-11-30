package store

import (
	"context"
	"time"

	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/jackc/pgx/v5"
)

const rdsCollectionGroup = "rds_cloudwatch_gap"

func recordRDSCollectionEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, now time.Time, snapshot *collector.RDSSnapshot) error {
	missing := []string{}
	for _, metric := range snapshot.Metrics {
		if metric.Status != "ok" {
			missing = append(missing, metric.Name)
		}
	}
	payload := map[string]any{"cloudStatus": snapshot.Status, "identityVerified": snapshot.IdentityVerified,
		"periodSeconds": snapshot.PeriodSeconds, "databaseAt": snapshot.DatabaseAt, "cloudAt": snapshot.LatestAt,
		"offsetSeconds": snapshot.OffsetSeconds, "missingMetrics": missing}
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, rdsCollectionGroup, "AWS RDS CloudWatch 采样缺口",
		snapshot.Source, snapshot.Status != "ok", payload, payload)
}
