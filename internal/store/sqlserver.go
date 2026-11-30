package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/jackc/pgx/v5"
)

const (
	sqlServerLockGroup = "sqlserver_lock_wait"
	sqlServerReplicaGroup = "sqlserver_ha_replication"
)

func (s *Postgres) checkSQLServer(ctx context.Context, id string, target collector.Target, password string, lease *CollectionLease, interval time.Duration, infra nativeInfraTarget, route RoutingSettings) (CheckResult, error) {
	var entry collector.RouteProbe
	var routeCheck sync.WaitGroup
	if route.Kind == nativeEntryKinds[target.Runtime] {
		routeCheck.Go(func() {
			entryTarget := target
			entryTarget.Host, entryTarget.Port, _ = assets.ParsePoolerEndpoint(route.Entry)
			entry = collector.ProbeSQLServerListener(ctx, entryTarget, password)
		})
	}
	snapshot, err := s.collectNativeObservation(ctx, id, target.Port, infra, lease, func() (collectoradapter.Snapshot, error) {
		return (collector.SQLServerAdapter{}).Collect(ctx, target, password)
	})
	routeCheck.Wait()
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
	if route.Kind == nativeEntryKinds[target.Runtime] {
		status := entry.Status
		detail, _ := snapshot.Metrics["sqlserver"].(collector.SQLServerMetrics)
		direct := detail.Availability
		if status == "ok" {
			switch {
			case entry.Role != "primary" || direct.GroupID != "" && direct.GroupID != entry.GroupID:
				status = "misrouted"
			case direct.GroupID == "" || route.MatchDirect && direct.Backend == "":
				status = "backend_unknown"
			case route.MatchDirect && !strings.EqualFold(entry.Backend, direct.Backend):
				status = "misrouted"
			}
		}
		snapshot.Metrics["routing"] = map[string]any{"kind": route.Kind, "entry": route.Entry, "status": status,
			"expectedRole": route.ExpectedRole, "matchDirect": route.MatchDirect, "probe": entry}
	}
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

func recordSQLServerReplicationEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any, now time.Time) error {
	detail, ok := metrics["sqlserver"].(collector.SQLServerMetrics)
	group := detail.Availability
	if !ok || group.GroupID == "" || group.Truncated {
		return nil
	}
	observed := map[string]bool{}
	affected := []string{}
	for _, replica := range group.Replicas {
		if replica.Role != "SECONDARY" || replica.ID == "" {
			continue
		}
		if replica.Suspended || replica.Health == "NOT_HEALTHY" || replica.RedoKB != nil && *replica.RedoKB >= 1024 {
			affected = append(affected, replica.ID)
		}
		synchronized := replica.Synchronization == "SYNCHRONIZED" || replica.CommitMode == "ASYNCHRONOUS_COMMIT" && replica.Synchronization == "SYNCHRONIZING"
		observed[replica.ID] = !replica.Suspended && synchronized && replica.Health == "HEALTHY" && replica.RedoKB != nil && *replica.RedoKB == 0
	}
	if len(affected) == 0 {
		var raw []byte
		err := tx.QueryRow(ctx, `SELECT ev.payload_json FROM open_event_groups g
			JOIN evidence ev ON ev.event_id=g.event_id AND ev.kind=g.event_group
			WHERE g.asset_id=$1 AND g.event_group=$2 ORDER BY ev.observed_at,ev.id LIMIT 1`, assetID, sqlServerReplicaGroup).Scan(&raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var trigger struct {
			GroupID  string   `json:"groupId"`
			Affected []string `json:"affected"`
		}
		if json.Unmarshal(raw, &trigger) != nil || trigger.GroupID != group.GroupID || len(trigger.Affected) == 0 {
			return nil
		}
		for _, id := range trigger.Affected {
			if !observed[id] {
				return nil
			}
		}
	}
	payload := map[string]any{"groupId": group.GroupID, "replicas": group.Replicas, "affected": affected}
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, sqlServerReplicaGroup, "SQL Server 可用性组复制异常",
		"sys.dm_hadr_database_replica_states", len(affected) > 0, payload, payload)
}
