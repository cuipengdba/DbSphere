package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/jackc/pgx/v5"
)

const tiDBWaitGroup = "tidb_transaction_wait"

func (s *Postgres) checkTiDB(ctx context.Context, id string, target collector.Target, password string, lease *CollectionLease, interval time.Duration, infra nativeInfraTarget) (CheckResult, error) {
	snapshot, err := s.collectNativeObservation(ctx, id, target.Port, infra, lease, func() (collectoradapter.Snapshot, error) {
		return (collector.TiDBAdapter{}).Collect(ctx, target, password)
	})
	group, reason := "", ""
	if err == nil {
		snapshot.Metrics["adapter"] = snapshot.Report
	} else {
		group, reason = mysqlCollectionError(err)
		reason = strings.Replace(reason, "MySQL", "TiDB", 1)
	}
	status := "ok"
	if group != "" {
		status = group
	}
	snapshot.Metrics["collector"] = map[string]any{"tidbStatus": status}
	return s.recordCheckWithLease(ctx, id, snapshot.Metrics, group, reason, time.Now().UTC(), lease, interval)
}

func recordTiDBWait(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any, now time.Time) error {
	detail, ok := metrics["tidb"].(collector.TiDBMetrics)
	report, haveReport := metrics["adapter"].(collectoradapter.Report)
	if !ok || !haveReport {
		return nil
	}
	var source string
	var topologyOK bool
	for _, signal := range report.Signals {
		switch signal.Key {
		case "tidbWaits":
			if signal.Status == "ok" || signal.Status == "partial" {
				source = signal.Source
			}
		case "tidbTopology":
			topologyOK = signal.Status == "ok"
		}
	}
	if source == "" || !topologyOK {
		return nil
	}
	pd := make([]string, 0)
	for _, node := range detail.Nodes {
		if node.Type == "pd" && node.Address != "" {
			pd = append(pd, node.Address)
		}
	}
	if len(pd) == 0 {
		return nil
	}
	active := len(detail.Waits) > 0
	membership := strings.Join(pd, ",")
	if !active {
		var previous string
		err := tx.QueryRow(ctx, `SELECT ev.payload_json->>'pdMembership'
			FROM open_event_groups g JOIN evidence ev ON ev.event_id=g.event_id AND ev.kind=g.event_group
			WHERE g.asset_id=$1 AND g.event_group=$2 ORDER BY ev.observed_at,ev.id LIMIT 1`, assetID, tiDBWaitGroup).Scan(&previous)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && previous != membership {
			return nil
		}
		if err != nil {
			return err
		}
	}
	evidence := map[string]any{
		"waitCount": len(detail.Waits), "waits": detail.Waits, "pdMembership": membership,
		"slow": detail.Slow, "component": detail.Component, "signals": report.Signals,
	}
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, tiDBWaitGroup,
		"TiDB 事务等待", source, active, evidence, evidence)
}
