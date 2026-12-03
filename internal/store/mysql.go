package store

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
)

const mysqlLockGroup = "mysql_lock_wait"
const mysqlReplicaGroup = "mysql_ha_replication"
const mariaDBReplicaGroup = "mariadb_ha_replication"
const greatSQLGroup = "greatsql_ha_group"

func mysqlFamilyLabel(runtime string) string {
	switch runtime {
	case assets.RuntimeMariaDB:
		return "MariaDB"
	case assets.RuntimeGreatSQL:
		return "GreatSQL"
	default:
		return "MySQL"
	}
}

type mysqlInterval struct {
	QuestionsPerSecond *float64 `json:"questionsPerSecond,omitempty"`
	BufferHitPercent   *float64 `json:"bufferHitPercent,omitempty"`
}

func readMySQLInterval(current collector.MySQLMetrics, previousJSON []byte, elapsed, interval time.Duration) *mysqlInterval {
	maximum := 15 * time.Minute
	if interval > 0 {
		maximum = 2 * interval
	}
	var previous struct {
		MySQL collector.MySQLMetrics `json:"mysql"`
	}
	if elapsed <= 0 || elapsed > maximum || json.Unmarshal(previousJSON, &previous) != nil {
		return nil
	}
	old := previous.MySQL
	if current.ServerUUID == "" || current.ServerUUID != old.ServerUUID || current.UptimeSeconds == nil || old.UptimeSeconds == nil ||
		*current.UptimeSeconds < *old.UptimeSeconds || float64(*current.UptimeSeconds-*old.UptimeSeconds)+5 < elapsed.Seconds() {
		return nil
	}
	result := &mysqlInterval{}
	if before, after := old.Questions, current.Questions; before != nil && after != nil && *after >= *before {
		rate := float64(*after-*before) / elapsed.Seconds()
		result.QuestionsPerSecond = &rate
	}
	a, b := current.BufferPool, old.BufferPool
	if a != nil && b != nil && a.PhysicalReads != nil && b.PhysicalReads != nil && a.ReadRequests != nil && b.ReadRequests != nil &&
		*a.PhysicalReads >= *b.PhysicalReads && *a.ReadRequests > *b.ReadRequests {
		misses, reads := *a.PhysicalReads-*b.PhysicalReads, *a.ReadRequests-*b.ReadRequests
		if misses <= reads {
			hits := 100 * float64(reads-misses) / float64(reads)
			result.BufferHitPercent = &hits
		}
	}
	if result.QuestionsPerSecond == nil && result.BufferHitPercent == nil {
		return nil
	}
	return result
}

func (s *Postgres) checkMySQL(ctx context.Context, id string, target collector.Target, password string, lease *CollectionLease, interval time.Duration,
	infra nativeInfraTarget, route RoutingSettings) (CheckResult, error) {
	var entry collector.RouteProbe
	var routeCheck sync.WaitGroup
	checkEntry := route.Kind != "" && route.Kind == nativeEntryKinds[target.Runtime]
	if checkEntry {
		routeCheck.Go(func() {
			entryTarget := target
			entryTarget.Host, entryTarget.Port, _ = assets.ParsePoolerEndpoint(route.Entry)
			entry = collector.ProbeMySQLRoute(ctx, entryTarget, password)
		})
	}
	snapshot, err := s.collectNativeObservation(ctx, id, target.Port, infra, lease, func() (collectoradapter.Snapshot, error) {
		return (collector.MySQLAdapter{}).Collect(ctx, target, password)
	})
	routeCheck.Wait()
	group, reason := "", ""
	metrics := snapshot.Metrics
	if err != nil {
		group, reason = mysqlCollectionError(err)
		if target.Runtime != assets.RuntimeMySQL {
			reason = strings.Replace(reason, "MySQL", mysqlFamilyLabel(target.Runtime), 1)
		}
		metrics["collector"] = map[string]any{target.Runtime + "Status": group}
	} else {
		metrics["adapter"] = snapshot.Report
		metrics["collector"] = map[string]any{target.Runtime + "Status": "ok"}
	}
	if checkEntry {
		status := entry.Status
		direct, _ := metrics["mysql"].(collector.MySQLMetrics)
		entryKnown, directKnown := entry.ServerUUID != "", direct.ServerUUID != ""
		sameBackend := entry.ServerUUID == direct.ServerUUID
		if target.Runtime == assets.RuntimeMariaDB {
			entryKnown, directKnown = entry.ServerID != 0, direct.ServerID != 0
			sameBackend = entry.ServerID == direct.ServerID
		}
		if entry.Status == "ok" {
			switch {
			case entry.Role != "writable" || route.MatchDirect && entryKnown && directKnown && !sameBackend:
				status = "misrouted"
			case !entryKnown || route.MatchDirect && !directKnown:
				status = "backend_unknown"
			}
			if target.Runtime == assets.RuntimeGreatSQL && status == "ok" {
				switch {
				case entry.GroupID == "" || direct.GroupID == "" || entry.GroupRole == "" || entry.GroupState == "":
					status = "backend_unknown"
				case entry.GroupID != direct.GroupID || entry.GroupRole != "PRIMARY" || entry.GroupState != "ONLINE":
					status = "misrouted"
				}
			}
		}
		metrics["routing"] = map[string]any{"kind": route.Kind, "entry": route.Entry, "status": status,
			"expectedRole": route.ExpectedRole, "matchDirect": route.MatchDirect, "probe": entry}
		if target.Runtime == assets.RuntimeGreatSQL {
			object(metrics["routing"])["expectedGroupId"] = direct.GroupID
		}
	}
	return s.recordCheckWithLease(ctx, id, metrics, group, reason, time.Now().UTC(), lease, interval)
}

func recordMySQLReplicationEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any,
	previousJSON []byte, previousAt, now time.Time) error {
	details, ok := metrics["mysql"].(collector.MySQLMetrics)
	report, haveReport := metrics["adapter"].(collectoradapter.Report)
	if !ok || !haveReport || len(details.Replication) == 0 {
		return nil
	}
	source, workObserved := "", false
	for _, signal := range report.Signals {
		if signal.Key == "replication" && signal.Status == "ok" {
			source = signal.Source
		}
		if signal.Key == "replicaWorkers" && signal.Status == "ok" {
			workObserved = true
		}
	}
	if source == "" {
		return nil
	}
	abnormal := make([]collector.MySQLReplicationChannel, 0)
	allHealthy := !details.ReplicationTruncated
	var previous struct {
		Snapshot collector.MySQLMetrics `json:"mysql"`
	}
	if age := now.Sub(previousAt); age >= 30*time.Second && age <= 10*time.Minute {
		_ = json.Unmarshal(previousJSON, &previous)
	}
	pendingBefore := map[string]string{}
	if previous.Snapshot.ServerUUID == details.ServerUUID && !previous.Snapshot.ReplicationTruncated {
		for _, channel := range previous.Snapshot.Replication {
			if channel.SourceUUID != "" && channel.ReceivedApplied != nil && !*channel.ReceivedApplied {
				pendingBefore[channel.Name] = channel.SourceUUID
			}
		}
	}
	for _, channel := range details.Replication {
		workerError := false
		for _, worker := range channel.Workers {
			workerError = workerError || (worker.LastError != 0 && worker.State == "OFF")
		}
		pending := channel.ReceivedApplied != nil && !*channel.ReceivedApplied
		sustained := pending && channel.SourceUUID != "" && pendingBefore[channel.Name] == channel.SourceUUID
		if channel.Receiver != "ON" || (channel.Applier != "ON" && channel.Applier != "UNKNOWN") || workerError || sustained {
			abnormal = append(abnormal, channel)
		}
		allHealthy = allHealthy && channel.Receiver == "ON" && channel.Applier == "ON" && !workerError && !pending &&
			(details.GTIDMode != "ON" || channel.ReceivedApplied != nil)
	}
	if len(abnormal) == 0 && (!allHealthy || !workObserved) {
		return nil
	}
	if len(abnormal) == 0 {
		same, err := matchingMySQLRecoveryChannels(ctx, tx, assetID, mysqlReplicaGroup, details)
		if err != nil || !same {
			return err
		}
	}
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, mysqlReplicaGroup, "MySQL 复制通道异常", source,
		len(abnormal) > 0, map[string]any{"channels": abnormal, "serverUuid": details.ServerUUID},
		map[string]any{"channels": details.Replication, "serverUuid": details.ServerUUID})
}

func recordMariaDBReplicationEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any, now time.Time) error {
	details, ok := metrics["mysql"].(collector.MySQLMetrics)
	source := observedMySQLSignal(metrics, "replication")
	if !ok || source == "" || len(details.Replication) == 0 {
		return nil
	}
	abnormal := make([]collector.MySQLReplicationChannel, 0)
	allHealthy := !details.ReplicationTruncated
	var maxLag *int64
	for _, channel := range details.Replication {
		stopped := channel.Receiver == "OFF" || channel.Receiver == "CONNECTING" || channel.Applier == "OFF"
		knownLag := channel.LagSeconds != nil && channel.ConfiguredDelay != nil
		lagging := knownLag && *channel.LagSeconds-*channel.ConfiguredDelay >= 10
		if stopped || lagging {
			abnormal = append(abnormal, channel)
			if channel.LagSeconds != nil && (maxLag == nil || *channel.LagSeconds > *maxLag) {
				maxLag = channel.LagSeconds
			}
		}
		allHealthy = allHealthy && channel.Receiver == "ON" && channel.Applier == "ON" && knownLag && *channel.LagSeconds <= *channel.ConfiguredDelay
	}
	if len(abnormal) == 0 && !allHealthy {
		return nil
	}
	if len(abnormal) == 0 {
		same, err := matchingMySQLRecoveryChannels(ctx, tx, assetID, mariaDBReplicaGroup, details)
		if err != nil || !same {
			return err
		}
	}
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, mariaDBReplicaGroup, "MariaDB 复制中断或落后", source,
		len(abnormal) > 0, map[string]any{"channels": abnormal, "affectedChannels": len(abnormal), "replicaLagSeconds": maxLag, "serverId": details.ServerID},
		map[string]any{"channels": details.Replication, "affectedChannels": 0, "serverId": details.ServerID})
}

func matchingMySQLRecoveryChannels(ctx context.Context, tx pgx.Tx, assetID, group string, details collector.MySQLMetrics) (bool, error) {
	var raw []byte
	err := tx.QueryRow(ctx, `SELECT e.payload_json FROM open_event_groups o JOIN evidence e ON e.event_id=o.event_id
		WHERE o.asset_id=$1 AND o.event_group=$2 AND e.kind=$2 ORDER BY e.observed_at,e.id LIMIT 1`, assetID, group).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var original struct {
		ServerUUID string                              `json:"serverUuid"`
		ServerID   uint32                              `json:"serverId"`
		Channels   []collector.MySQLReplicationChannel `json:"channels"`
	}
	if err := json.Unmarshal(raw, &original); err != nil {
		return false, err
	}
	if len(original.Channels) == 0 || original.ServerUUID != "" && original.ServerUUID != details.ServerUUID ||
		original.ServerID != 0 && original.ServerID != details.ServerID {
		return false, nil
	}
	current := make(map[string]collector.MySQLReplicationChannel, len(details.Replication))
	for _, channel := range details.Replication {
		current[channel.Name] = channel
	}
	for _, channel := range original.Channels {
		match, ok := current[channel.Name]
		if !ok || channel.SourceUUID != "" && channel.SourceUUID != match.SourceUUID ||
			channel.SourceID != "" && channel.SourceID != "0" && channel.SourceID != match.SourceID {
			return false, nil
		}
	}
	return true, nil
}

func observedMySQLSignal(metrics map[string]any, key string) string {
	report, _ := metrics["adapter"].(collectoradapter.Report)
	for _, source := range report.Signals {
		if source.Key == key && source.Status == "ok" {
			return source.Source
		}
	}
	return ""
}

func recordGreatSQLGroupEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any, previousJSON []byte, now time.Time) error {
	details, ok := metrics["mysql"].(collector.MySQLMetrics)
	source := observedMySQLSignal(metrics, "groupReplication")
	if !ok || source == "" || len(details.GroupMembers) == 0 {
		return nil
	}
	var previous struct {
		Snapshot collector.MySQLMetrics `json:"mysql"`
	}
	_ = json.Unmarshal(previousJSON, &previous)
	current := make(map[string]collector.GreatSQLGroupMember, len(details.GroupMembers))
	expected := make(map[string]bool)
	for _, member := range previous.Snapshot.GroupMembers {
		if member.State == "ONLINE" && !previous.Snapshot.GroupTruncated && previous.Snapshot.ServerUUID == details.ServerUUID {
			expected[member.ID] = true
		}
	}
	var pending []string
	err := tx.QueryRow(ctx, `SELECT ARRAY(SELECT jsonb_array_elements_text(f.payload_json->'membersToVerify'))
		FROM open_event_groups g JOIN evidence f ON f.event_id=g.event_id AND f.kind=$2
		WHERE g.asset_id=$1 AND g.event_group=$2 ORDER BY f.observed_at LIMIT 1`, assetID, greatSQLGroup).Scan(&pending)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	for _, id := range pending {
		expected[id] = true
	}
	for _, member := range details.GroupMembers {
		current[member.ID] = member
		if member.State == "OFFLINE" || member.State == "UNREACHABLE" || member.State == "ERROR" {
			expected[member.ID] = true
		}
	}
	var degraded []string
	for id := range expected {
		if current[id].State != "ONLINE" {
			degraded = append(degraded, id)
		}
	}
	sort.Strings(degraded)
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, greatSQLGroup, "GreatSQL 组复制成员异常", source,
		len(degraded) > 0, map[string]any{"membersToVerify": degraded, "members": details.GroupMembers, "affectedGroupMembers": len(degraded)},
		map[string]any{"members": details.GroupMembers, "affectedGroupMembers": 0})
}

func recordNativeEntryEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID, engine, label, source string, metrics map[string]any, now time.Time) error {
	route := object(metrics["routing"])
	status := stringValue(route["status"])
	if status != "ok" && status != "misrouted" && status != "unreachable" && status != "dns_error" {
		return nil
	}
	group := engine + "_ha_entry"
	if status == "ok" {
		// A different configured endpoint is not evidence that the old endpoint recovered.
		var same bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM open_event_groups o JOIN evidence ev ON ev.event_id=o.event_id
			WHERE o.asset_id=$1 AND o.event_group=$2 AND ev.kind=$2 AND ev.payload_json->'route'->>'entry'=$3
		AND ev.payload_json->'route'->>'matchDirect'=$4
		AND coalesce(ev.payload_json->'route'->>'expectedGroupId','')=$5)`, assetID, group, route["entry"],
			fmt.Sprint(route["matchDirect"]), stringValue(route["expectedGroupId"])).Scan(&same); err != nil || !same {
			return err
		}
	}
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, group, label+" 写入口异常",
		source, status != "ok",
		map[string]any{"route": route}, map[string]any{"route": route})
}

func mysqlCollectionError(err error) (string, string) {
	var certificate *tls.CertificateVerificationError
	var remote *mysql.MySQLError
	switch {
	case errors.Is(err, collector.ErrMySQLVersion), errors.Is(err, collector.ErrMariaDBVersion), errors.Is(err, collector.ErrGreatSQLVersion), errors.Is(err, collector.ErrTiDBVersion), errors.Is(err, collector.ErrMySQLReadOnly):
		return "telemetry", err.Error()
	case errors.As(err, &certificate):
		return "telemetry", "MySQL TLS certificate or hostname verification failed"
	case errors.As(err, &remote):
		if remote.Number == 1040 || remote.Number == 1053 {
			return "availability", fmt.Sprintf("MySQL temporarily unavailable (error %d)", remote.Number)
		}
		if remote.Number == 1045 || remote.Number == 1698 {
			return "telemetry", fmt.Sprintf("MySQL authentication failed (error %d)", remote.Number)
		}
		return "telemetry", fmt.Sprintf("MySQL collection failed (error %d)", remote.Number)
	default:
		return "availability", "MySQL connection or collection failed"
	}
}

func recordMySQLLockEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, metrics map[string]any, now time.Time) error {
	report, ok := metrics["adapter"].(collectoradapter.Report)
	if !ok {
		return nil
	}
	var lockSignal collectoradapter.Signal
	for _, signal := range report.Signals {
		if signal.Key == "lockWaits" {
			lockSignal = signal
			break
		}
	}
	details, ok := metrics["mysql"].(collector.MySQLMetrics)
	if !ok || lockSignal.Status != "ok" {
		return nil
	}
	return recordEngineLockEvent(ctx, tx, assetID, sampleID, now, engineLockEvidence{
		group: mysqlLockGroup, title: mysqlFamilyLabel(report.Engine) + " InnoDB 锁等待", source: lockSignal.Source,
		waits: details.LockWaits, count: len(details.LockWaits), truncated: details.LocksTruncated,
	})
}

type engineLockEvidence struct {
	group, title, source string
	waits                any
	count                int
	truncated            bool
}

func recordEngineLockEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, now time.Time, lock engineLockEvidence) error {
	return recordEngineObservationEvent(ctx, tx, assetID, sampleID, now, lock.group, lock.title, lock.source, lock.count != 0,
		map[string]any{"waits": lock.waits, "truncated": lock.truncated}, map[string]any{"waitCount": 0})
}

func recordEngineObservationEvent(ctx context.Context, tx pgx.Tx, assetID, sampleID string, now time.Time,
	group, title, source string, active bool, occurrence, recovery map[string]any) error {
	var eventID string
	err := tx.QueryRow(ctx, `SELECT event_id::text FROM open_event_groups WHERE asset_id=$1 AND event_group=$2`,
		assetID, group).Scan(&eventID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if !active {
		if eventID == "" {
			return nil
		}
		var forecastActive bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM risk_active WHERE event_id=$1)`, eventID).Scan(&forecastActive); err != nil {
			return err
		}
		if forecastActive {
			return nil
		}
		if _, err := tx.Exec(ctx, `UPDATE events SET status='resolved',ended_at=$1 WHERE id=$2`, now, eventID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM open_event_groups WHERE asset_id=$1 AND event_group=$2`, assetID, group); err != nil {
			return err
		}
		recovery["sampleId"], recovery["source"] = sampleID, source
		payload, _ := json.Marshal(recovery)
		_, err := tx.Exec(ctx, `INSERT INTO evidence(id,event_id,kind,observed_at,payload_json)
			VALUES(gen_random_uuid(),$1,'collection_recovered',$2,$3)`, eventID, now, payload)
		return err
	}
	if eventID != "" {
		occurrence["sampleId"], occurrence["source"] = sampleID, source
		payload, _ := json.Marshal(occurrence)
		_, err := tx.Exec(ctx, `INSERT INTO evidence(id,event_id,kind,observed_at,payload_json)
			SELECT gen_random_uuid(),$1,$2,$3,$4 WHERE EXISTS(SELECT 1 FROM risk_active WHERE event_id=$1)
			AND NOT EXISTS(SELECT 1 FROM evidence WHERE event_id=$1 AND kind=$2)`, eventID, group, now, payload)
		return err
	}
	if err := tx.QueryRow(ctx, `INSERT INTO event_keys(id,asset_id,started_at) VALUES(gen_random_uuid(),$1,$2)
		RETURNING id::text`, assetID, now).Scan(&eventID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO events(id,asset_id,kind,title,status,started_at,event_group)
		VALUES($1,$2,$3,$4,'open',$5,$3)`, eventID, assetID, group, title, now); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO open_event_groups(asset_id,event_group,event_id) VALUES($1,$2,$3)`, assetID, group, eventID); err != nil {
		return err
	}
	occurrence["sampleId"], occurrence["source"] = sampleID, source
	payload, _ := json.Marshal(occurrence)
	_, err = tx.Exec(ctx, `INSERT INTO evidence(id,event_id,kind,observed_at,payload_json)
		VALUES(gen_random_uuid(),$1,$2,$3,$4)`, eventID, group, now, payload)
	return err
}
