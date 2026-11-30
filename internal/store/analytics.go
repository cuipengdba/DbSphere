package store

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"time"

	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/jackc/pgx/v5"
)

const (
	clickHouseReplicasGroup = "clickhouse_replica_backlog"
	clickHouseCapacityGroup = "clickhouse_disk_capacity"
)

func (s *Postgres) checkAnalytics(ctx context.Context, id string, target collector.Target, password string, lease *CollectionLease, interval time.Duration, infra nativeInfraTarget, adapter collectoradapter.Adapter, engine string) (CheckResult, error) {
	snapshot, err := s.collectNativeObservation(ctx, id, target.Port, infra, lease, func() (collectoradapter.Snapshot, error) {
		return adapter.Collect(ctx, target, password)
	})
	group, reason, status := "", "", "ok"
	if err == nil {
		snapshot.Metrics["adapter"] = snapshot.Report
	} else {
		var cert *tls.CertificateVerificationError
		group, reason = "availability", engine+" 观测端点不可达"
		switch {
		case collector.IsAnalyticsPermissionError(err):
			group, reason = "telemetry", engine+" 观测端点拒绝访问"
		case errors.Is(err, collector.ErrClickHouseVersion), errors.Is(err, collector.ErrDorisMetrics),
			errors.Is(err, collector.ErrGBaseVersion), errors.Is(err, collector.ErrGBaseIdentity):
			group, reason = "telemetry", err.Error()
		case errors.As(err, &cert):
			group, reason = "telemetry", engine+" TLS 证书或主机名校验失败"
		}
		status = group
	}
	snapshot.Metrics["collector"] = map[string]any{"analyticsStatus": status}
	return s.recordCheckWithLease(ctx, id, snapshot.Metrics, group, reason, time.Now().UTC(), lease, interval)
}

// The asset row is locked by recordCheck. An overlapping query-log window can
// therefore be deduplicated against the committed samples before the new one is inserted.
func deduplicateClickHouseQueries(ctx context.Context, tx pgx.Tx, assetID string, metrics map[string]any, now time.Time) error {
	detail, ok := metrics["clickhouse"].(collector.ClickHouseMetrics)
	if !ok || detail.NodeID == "" || len(detail.Queries) == 0 {
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT DISTINCT entry->>'id',entry->>'atMicros'
		FROM samples s CROSS JOIN LATERAL jsonb_array_elements(
			CASE WHEN jsonb_typeof(s.metrics_json#>'{clickhouse,queries}')='array'
				THEN s.metrics_json#>'{clickhouse,queries}' ELSE '[]'::jsonb END) entry
		WHERE s.asset_id=$1 AND s.collected_at>=$2 AND s.collected_at<$3
		AND s.metrics_json#>>'{clickhouse,nodeId}'=$4`, assetID, now.Add(-10*time.Minute), now, detail.NodeID)
	if err != nil {
		return err
	}
	defer rows.Close()
	seen := make(map[[2]string]bool)
	for rows.Next() {
		var key [2]string
		if err := rows.Scan(&key[0], &key[1]); err != nil {
			return err
		}
		seen[key] = true
	}
	if err := rows.Err(); err != nil {
		return err
	}
	unique := detail.Queries[:0]
	for _, query := range detail.Queries {
		key := [2]string{query.ID, query.AtMicros.String()}
		if !seen[key] {
			unique = append(unique, query)
			seen[key] = true
		}
	}
	detail.Queries = unique
	metrics["clickhouse"] = detail
	return nil
}

func recordClickHouseEvents(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any, now time.Time) error {
	detail, ok := metrics["clickhouse"].(collector.ClickHouseMetrics)
	report, hasReport := metrics["adapter"].(collectoradapter.Report)
	if !ok || !hasReport || detail.NodeID == "" {
		return nil
	}
	for _, signal := range report.Signals {
		if signal.Status != "ok" && signal.Status != "partial" {
			continue
		}
		payload := map[string]any{"nodeId": detail.NodeID, "node": detail.Node, "shard": detail.Shard, "replica": detail.Replica}
		var group, title string
		var observed, affected []string
		switch signal.Key {
		case "clickhouseReplication":
			group, title = clickHouseReplicasGroup, "ClickHouse 副本积压或失联"
			for _, row := range detail.Replicas {
				if row.Coordination == "" || row.Name == "" || row.Total == 0 {
					continue
				}
				key := row.Coordination + "/" + row.Name
				observed = append(observed, key)
				delay, _ := row.Delay.Float64()
				if row.Queue >= 8 || delay >= 30 || row.ReadOnly != 0 || row.Expired != 0 || row.Active < row.Total {
					affected = append(affected, key)
				}
			}
			payload["replicas"] = detail.Replicas
		case "clickhouseDisks":
			group, title = clickHouseCapacityGroup, "ClickHouse 磁盘使用率升高"
			for _, disk := range detail.Disks {
				free, freeErr := disk.FreeBytes.Float64()
				total, totalErr := disk.SizeBytes.Float64()
				if freeErr != nil || totalErr != nil || total <= 0 || free < 0 || free > total {
					continue
				}
				observed = append(observed, disk.Name)
				if free/total <= 0.15 {
					affected = append(affected, disk.Name)
				}
			}
			payload["disks"] = detail.Disks
		default:
			continue
		}
		active := len(affected) > 0
		if !active {
			if signal.Status != "ok" || len(observed) == 0 {
				continue
			}
			var prior []byte
			err := tx.QueryRow(ctx, `SELECT ev.payload_json FROM open_event_groups g
				JOIN evidence ev ON ev.event_id=g.event_id AND ev.kind=g.event_group
				WHERE g.asset_id=$1 AND g.event_group=$2 ORDER BY ev.observed_at,ev.id LIMIT 1`, assetID, group).Scan(&prior)
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			var trigger struct {
				NodeID   string   `json:"nodeId"`
				Affected []string `json:"affected"`
			}
			if json.Unmarshal(prior, &trigger) != nil || trigger.NodeID != detail.NodeID || !containsClickHouseObservations(observed, trigger.Affected) {
				continue
			}
		}
		payload["affected"] = affected
		if err := recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, group, title, signal.Source, active, payload, payload); err != nil {
			return err
		}
	}
	return nil
}

func containsClickHouseObservations(observed, trigger []string) bool {
	if len(trigger) == 0 {
		return false
	}
	keys := make(map[string]bool, len(observed))
	for _, key := range observed {
		keys[key] = true
	}
	for _, key := range trigger {
		if !keys[key] {
			return false
		}
	}
	return true
}
