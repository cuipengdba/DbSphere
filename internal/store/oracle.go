package store

import (
	"context"
	"errors"
	"math"
	"time"

	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/jackc/pgx/v5"
)

const (
	oracleLockGroup         = "oracle_lock_wait"
	oracleCapacityGroup     = "oracle_tablespace_capacity"
	oracleCapacityThreshold = 90.0
	oracleCapacityRecovery  = 85.0
)

func (s *Postgres) checkOracle(ctx context.Context, id string, target collector.Target, password string, lease *CollectionLease, interval time.Duration, infra nativeInfraTarget) (CheckResult, error) {
	snapshot, err := s.collectNativeObservation(ctx, id, target.Port, infra, lease, func() (collectoradapter.Snapshot, error) {
		return (collector.OracleAdapter{}).Collect(ctx, target, password)
	})
	group, reason, status := "", "", "ok"
	if err == nil {
		snapshot.Metrics["adapter"] = snapshot.Report
	} else {
		group = "telemetry"
		switch {
		case errors.Is(err, collector.ErrOracleConnect):
			group, reason = "availability", collector.ErrOracleConnect.Error()
		case errors.Is(err, collector.ErrOracleLogin):
			reason = collector.ErrOracleLogin.Error()
		case errors.Is(err, collector.ErrOracleTLS):
			reason = collector.ErrOracleTLS.Error()
		case errors.Is(err, collector.ErrOracleReadOnly):
			reason = collector.ErrOracleReadOnly.Error()
		default:
			reason = collector.ErrOracleVersion.Error()
		}
		status = group
	}
	snapshot.Metrics["collector"] = map[string]any{"oracleStatus": status}
	return s.recordCheckWithLease(ctx, id, snapshot.Metrics, group, reason, time.Now().UTC(), lease, interval)
}

func recordOracleEvents(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any, now time.Time) error {
	details, ok := metrics["oracle"].(collector.OracleMetrics)
	report, haveReport := metrics["adapter"].(collectoradapter.Report)
	if !ok || !haveReport {
		return nil
	}
	for _, signal := range report.Signals {
		if signal.Status != "ok" {
			continue
		}
		switch signal.Key {
		case "lockWaits":
			if details.Blockers == nil {
				continue
			}
			if err := recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, oracleLockGroup, "Oracle 事务锁阻塞", signal.Source,
				len(details.Blockers) > 0, map[string]any{"waits": details.Blockers, "truncated": details.BlockersCapped,
					"blockedSessions": len(details.Blockers)}, map[string]any{"blockedSessions": 0}); err != nil {
				return err
			}
		case "tablespaces":
			if err := recordOracleCapacityEvent(ctx, tx, assetID, sampleID, details, signal.Source, now); err != nil {
				return err
			}
		}
	}
	return nil
}

func recordOracleCapacityEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, details collector.OracleMetrics, source string, now time.Time) error {
	var current []collector.OracleTablespace
	var peak float64
	for _, space := range details.Tablespaces {
		if math.IsNaN(space.UsedPercent) || math.IsInf(space.UsedPercent, 0) || space.UsedPercent < 0 {
			return nil
		}
		peak = max(peak, space.UsedPercent)
		if space.UsedPercent >= oracleCapacityThreshold {
			current = append(current, space)
		}
	}
	if len(current) == 0 && (len(details.Tablespaces) == 0 || details.TablespacesCapped || peak > oracleCapacityRecovery) {
		return nil
	}
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, oracleCapacityGroup, "Oracle 表空间使用率过高", source,
		len(current) != 0, map[string]any{"tablespaces": current, "container": details.Container,
			"value": peak, "threshold": oracleCapacityThreshold, "truncated": details.TablespacesCapped},
		map[string]any{"container": details.Container, "value": peak, "threshold": oracleCapacityRecovery})
}
