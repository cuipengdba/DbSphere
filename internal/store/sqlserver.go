package store

import (
	"context"
	"errors"
	"time"

	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/jackc/pgx/v5"
)

const sqlServerLockGroup = "sqlserver_lock_wait"

func (s *Postgres) checkSQLServer(ctx context.Context, id string, target collector.Target, password string, lease *CollectionLease, interval time.Duration, infra nativeInfraTarget) (CheckResult, error) {
	snapshot, err := s.collectNativeObservation(ctx, id, target.Port, infra, lease, func() (collectoradapter.Snapshot, error) {
		return (collector.SQLServerAdapter{}).Collect(ctx, target, password)
	})
	group, reason, status := "", "", "ok"
	if err == nil {
		snapshot.Metrics["adapter"] = snapshot.Report
	} else {
		group = "telemetry"
		switch {
		case errors.Is(err, collector.ErrSQLServerConnect):
			group, reason = "availability", collector.ErrSQLServerConnect.Error()
		case errors.Is(err, collector.ErrSQLServerLogin):
			reason = collector.ErrSQLServerLogin.Error()
		case errors.Is(err, collector.ErrSQLServerTLS):
			reason = collector.ErrSQLServerTLS.Error()
		default:
			reason = collector.ErrSQLServerVersion.Error()
		}
		status = group
	}
	snapshot.Metrics["collector"] = map[string]any{"sqlserverStatus": status}
	return s.recordCheckWithLease(ctx, id, snapshot.Metrics, group, reason, time.Now().UTC(), lease, interval)
}

func recordSQLServerLockEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any, now time.Time) error {
	details, ok := metrics["sqlserver"].(collector.SQLServerMetrics)
	report, haveReport := metrics["adapter"].(collectoradapter.Report)
	if !ok || !haveReport {
		return nil
	}
	for _, signal := range report.Signals {
		if signal.Key == "lockWaits" && signal.Status == "ok" {
			blocked := make(map[int]struct{}, len(details.LockWaits))
			for _, wait := range details.LockWaits {
				blocked[wait.SessionID] = struct{}{}
			}
			return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now,
				sqlServerLockGroup, "SQL Server 事务锁阻塞", signal.Source, len(blocked) != 0,
				map[string]any{"waits": details.LockWaits, "truncated": details.LockWaitsCapped, "blockedSessions": len(blocked)},
				map[string]any{"waitCount": 0})
		}
	}
	return nil
}
