package store

import (
	"context"
	"errors"
	"time"

	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/jackc/pgx/v5"
)

const oceanBaseLatencyGroup = "oceanbase_request_latency"

func (s *Postgres) checkOceanBase(ctx context.Context, id string, target collector.Target, password string, lease *CollectionLease, interval time.Duration, infra nativeInfraTarget) (CheckResult, error) {
	snapshot, err := s.collectNativeObservation(ctx, id, target.Port, infra, lease, func() (collectoradapter.Snapshot, error) {
		return (collector.OceanBaseAdapter{}).Collect(ctx, target, password)
	})
	group, reason, status := "", "", "ok"
	if err == nil {
		snapshot.Metrics["adapter"] = snapshot.Report
	} else {
		group, reason = "telemetry", err.Error()
		if errors.Is(err, collector.ErrOceanBaseConnect) {
			group = "availability"
		}
		status = group
	}
	snapshot.Metrics["collector"] = map[string]any{"oceanbaseStatus": status}
	return s.recordCheckWithLease(ctx, id, snapshot.Metrics, group, reason, time.Now().UTC(), lease, interval)
}

func recordOceanBaseEvents(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any, now time.Time) error {
	detail, ok := metrics["oceanbase"].(collector.OceanBaseMetrics)
	report, haveReport := metrics["adapter"].(collectoradapter.Report)
	window := detail.Requests
	if !ok || !haveReport || window == nil || window.Observed <= 0 || !window.From.Before(window.To) || detail.TenantID <= 1 || detail.Tenant == "" {
		return nil
	}
	var source string
	for _, signal := range report.Signals {
		if signal.Key == "oceanbaseRequests" && signal.Status == "ok" {
			source = signal.Source
			break
		}
	}
	if source == "" {
		return nil
	}
	active := window.PeakMicros >= collector.OceanBaseSlowMicros && window.Slow > 0
	if !active {
		if window.Capped || window.PeakMicros > collector.OceanBaseRecoveryMicros || detail.ClusterID == "" || detail.Cluster == "" {
			return nil
		}
		var triggerEnd time.Time
		var tenantID int64
		var tenant, clusterID, cluster string
		err := tx.QueryRow(ctx, `SELECT (e.payload_json->>'windowEnd')::timestamptz,
			(e.payload_json->>'tenantId')::bigint,e.payload_json->>'tenant',e.payload_json->>'clusterId',e.payload_json->>'cluster'
			FROM open_event_groups g JOIN evidence e ON e.event_id=g.event_id AND e.kind=g.event_group
			WHERE g.asset_id=$1 AND g.event_group=$2 ORDER BY e.observed_at,e.id LIMIT 1`, assetID, oceanBaseLatencyGroup).
			Scan(&triggerEnd, &tenantID, &tenant, &clusterID, &cluster)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if window.From.Before(triggerEnd) || tenantID != detail.TenantID || tenant != detail.Tenant || clusterID != detail.ClusterID || cluster != detail.Cluster {
			return nil
		}
	}
	payload := map[string]any{
		"tenant": detail.Tenant, "tenantId": detail.TenantID, "clusterId": detail.ClusterID, "cluster": detail.Cluster,
		"windowStart": window.From, "windowEnd": window.To, "observed": window.Observed, "slow": window.Slow,
		"truncated": window.Capped, "value": float64(window.PeakMicros) / 1000,
	}
	if active {
		payload["slowest"] = window.Slowest
		payload["threshold"] = collector.OceanBaseSlowMicros / 1000
	} else {
		payload["threshold"] = collector.OceanBaseRecoveryMicros / 1000
	}
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, oceanBaseLatencyGroup,
		"OceanBase 租户请求延迟", source, active, payload, payload)
}
