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
	mongoDBElectionGroup = "mongodb_primary_election"
	mongoDBLagGroup      = "mongodb_replica_lag"
)

func (s *Postgres) checkMongoDB(ctx context.Context, id string, target collector.Target, password string, lease *CollectionLease, interval time.Duration, infra nativeInfraTarget) (CheckResult, error) {
	snapshot, err := s.collectNativeObservation(ctx, id, target.Port, infra, lease, func() (collectoradapter.Snapshot, error) {
		return (collector.MongoDBAdapter{}).Collect(ctx, target, password)
	})
	group, reason, status := "", "", "ok"
	if err == nil {
		snapshot.Metrics["adapter"] = snapshot.Report
	} else {
		var cert *tls.CertificateVerificationError
		group, reason = "availability", "MongoDB 观测端点不可达"
		switch {
		case errors.Is(err, collector.ErrMongoDBVersion), errors.Is(err, collector.ErrMongoDBTLS):
			group, reason = "telemetry", err.Error()
		case errors.As(err, &cert):
			group, reason = "telemetry", "MongoDB TLS 证书或主机名校验失败"
		case collector.MongoDBSignal("", "", err).Status == "limited_permissions":
			group, reason = "telemetry", "MongoDB 监控账号认证或权限校验失败"
		}
		status = group
	}
	snapshot.Metrics["collector"] = map[string]any{"mongodbStatus": status}
	return s.recordCheckWithLease(ctx, id, snapshot.Metrics, group, reason, time.Now().UTC(), lease, interval)
}

func recordMongoDBEvents(ctx context.Context, tx pgx.Tx, assetID, sampleID, previousID string, metrics map[string]any, previousJSON []byte, now, previousAt time.Time) error {
	current, ok := metrics["mongodb"].(collector.MongoDBMetrics)
	if !ok || current.ReplicaID == "" || current.ObservedAt == nil || len(current.Members) == 0 {
		return nil
	}
	var previous struct {
		MongoDB collector.MongoDBMetrics `json:"mongodb"`
	}
	_ = json.Unmarshal(previousJSON, &previous)
	before := previous.MongoDB
	sameCluster := current.ReplicaID == before.ReplicaID && before.ObservedAt != nil &&
		current.ObservedAt.After(*before.ObservedAt) && now.Sub(previousAt) <= 15*time.Minute
	election := current.Primary == "" || sameCluster && before.Primary != "" && before.Primary != current.Primary
	evidence := map[string]any{
		"replicaId": current.ReplicaID, "replicaSet": current.ReplicaSet, "term": current.Term,
		"primary": current.Primary, "members": current.Members, "observedAt": current.ObservedAt,
	}
	if sameCluster {
		evidence["previousPrimary"], evidence["previousSampleId"] = before.Primary, previousID
	}
	if err := recordMongoDBObservation(ctx, tx, assetID, sampleID, now, mongoDBElectionGroup, "MongoDB 主节点不可见或切换", current.ReplicaID, election, evidence); err != nil {
		return err
	}
	if current.Primary == "" {
		return nil
	}
	var lag float64
	observed, complete := false, true
	for _, member := range current.Members {
		if member.State == "PRIMARY" || member.State == "ARBITER" {
			continue
		}
		if member.LagSeconds == nil {
			complete = false
			continue
		}
		observed = true
		lag = max(lag, *member.LagSeconds)
	}
	if !observed || lag < 15 && (!complete || lag > 5) {
		return nil
	}
	evidence["maxLagSeconds"] = lag
	return recordMongoDBObservation(ctx, tx, assetID, sampleID, now, mongoDBLagGroup, "MongoDB 副本应用落后", current.ReplicaID, lag >= 15, evidence)
}

func recordMongoDBObservation(ctx context.Context, tx pgx.Tx, assetID, sampleID string, now time.Time, group, title, replicaID string, active bool, evidence map[string]any) error {
	if !active {
		var previousReplica string
		err := tx.QueryRow(ctx, `SELECT ev.payload_json->>'replicaId'
			FROM open_event_groups g JOIN evidence ev ON ev.event_id=g.event_id AND ev.kind=g.event_group
			WHERE g.asset_id=$1 AND g.event_group=$2 ORDER BY ev.observed_at,ev.id LIMIT 1`, assetID, group).Scan(&previousReplica)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && previousReplica != replicaID {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, group, title,
		"replSetGetStatus / replSetGetConfig.settings.replicaSetId", active, evidence, evidence)
}
