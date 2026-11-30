package collector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
)

const clickHouseLimit = 128

var (
	ErrClickHouseVersion = errors.New("ClickHouse monitoring requires version 26.8")
	clickHouseVersion    = regexp.MustCompile(`^26\.8\.([0-9]{1,2})(\.[0-9]+)?$`)
)

type ClickHouseAdapter struct{}

var _ collectoradapter.Adapter = ClickHouseAdapter{}

type ClickHouseMetrics struct {
	Version  string              `json:"version"`
	Node     string              `json:"node"`
	NodeID   string              `json:"nodeId"`
	Shard    string              `json:"shard,omitempty"`
	Replica  string              `json:"replica,omitempty"`
	Disks    []ClickHouseDisk    `json:"disks"`
	Parts    []ClickHouseParts   `json:"parts"`
	Merges   []ClickHouseMerge   `json:"merges"`
	Replicas []ClickHouseReplica `json:"replicas"`
	Queries  []ClickHouseQuery   `json:"queries"`
}

type ClickHouseDisk struct {
	Name      string      `json:"name"`
	FreeBytes json.Number `json:"freeBytes"`
	SizeBytes json.Number `json:"sizeBytes"`
}

type ClickHouseParts struct {
	Table      string      `json:"table"`
	Active     float64     `json:"active"`
	Partitions float64     `json:"partitions"`
	Bytes      json.Number `json:"bytes"`
}

type ClickHouseMerge struct {
	Table    string  `json:"table"`
	Seconds  float64 `json:"seconds"`
	Progress float64 `json:"progress"`
	Parts    uint32  `json:"parts"`
}

type ClickHouseReplica struct {
	Table        string      `json:"table"`
	Coordination string      `json:"coordinationId"`
	Name         string      `json:"name"`
	ReadOnly     uint8       `json:"readOnly"`
	Expired      uint8       `json:"expired"`
	Queue        uint32      `json:"queue"`
	Delay        json.Number `json:"delaySeconds"`
	Active       uint32      `json:"active"`
	Total        uint32      `json:"total"`
}

type ClickHouseQuery struct {
	ID         string      `json:"id"`
	Digest     string      `json:"digest"`
	AtMicros   json.Number `json:"atMicros"`
	DurationMS json.Number `json:"durationMs"`
	ReadRows   json.Number `json:"readRows"`
}

func (ClickHouseAdapter) Collect(ctx context.Context, target Target, password string) (collectoradapter.Snapshot, error) {
	ctx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	client, endpoint := newAnalyticsClient(target)
	defer client.CloseIdleConnections()
	values := endpoint.Query()
	values.Set("param_database", target.Database)
	endpoint.RawQuery = values.Encode()
	read := func(query string) ([]byte, error) {
		return readAnalyticsHTTP(ctx, client, endpoint, http.MethodPost, query+" FORMAT JSONEachRow", target.Username, password)
	}
	identity, err := clickHouseRows[ClickHouseMetrics](read, `SELECT version() AS version, hostName() AS node, toString(serverUUID()) AS nodeId`)
	if err != nil {
		return collectoradapter.Snapshot{}, err
	}
	if len(identity) != 1 || identity[0].NodeID == "" {
		return collectoradapter.Snapshot{}, ErrClickHouseVersion
	}
	detail := identity[0]
	version := clickHouseVersion.FindStringSubmatch(detail.Version)
	if len(version) != 3 {
		return collectoradapter.Snapshot{}, ErrClickHouseVersion
	}
	patch, _ := strconv.Atoi(version[1])
	encrypted := target.SSLMode == "require"
	report := collectoradapter.Report{
		Contract: collectoradapter.ContractVersion, Engine: "clickhouse", Product: "ClickHouse", Profile: "clickhouse-26.8",
		Version: 260800 + patch, Role: "standalone",
		Transport: collectoradapter.Transport{ReadOnly: true, Encrypted: encrypted, Verified: encrypted},
		Signals:   []collectoradapter.Signal{{Key: "server", Source: "version / serverUUID", Status: "ok"}},
	}
	type macro struct {
		Name  string `json:"macro"`
		Value string `json:"substitution"`
	}
	for _, item := range clickHouseSignal[macro](read, &report, "clickhouseTopology", "system.macros",
		`SELECT macro,substitution FROM system.macros WHERE macro IN ('shard','replica') ORDER BY macro LIMIT 129`) {
		switch item.Name {
		case "shard":
			detail.Shard = item.Value
		case "replica":
			detail.Replica = item.Value
		}
	}
	detail.Disks = clickHouseSignal[ClickHouseDisk](read, &report, "clickhouseDisks", "system.disks",
		`SELECT name,free_space AS freeBytes,total_space AS sizeBytes FROM system.disks WHERE type='Local' ORDER BY name LIMIT 129`)
	detail.Parts = clickHouseSignal[ClickHouseParts](read, &report, "clickhouseParts", "system.parts",
		`SELECT p.table,toFloat64(count()) AS active,toFloat64(uniqExact(p.partition_id)) AS partitions,
		sum(p.bytes_on_disk) AS bytes FROM system.parts AS p WHERE p.active=1 AND p.database={database:String}
		GROUP BY p.table ORDER BY bytes DESC,p.table LIMIT 129`)
	detail.Merges = clickHouseSignal[ClickHouseMerge](read, &report, "clickhouseMerges", "system.merges",
		`SELECT table,elapsed AS seconds,progress,toUInt32(num_parts) AS parts FROM system.merges
		WHERE database={database:String} ORDER BY elapsed DESC,table LIMIT 129`)
	detail.Replicas = clickHouseSignal[ClickHouseReplica](read, &report, "clickhouseReplication", "system.replicas",
		`SELECT table,hex(SHA256(zookeeper_path)) AS coordinationId,replica_name AS name,
		is_readonly AS readOnly,is_session_expired AS expired,queue_size AS queue,absolute_delay AS delaySeconds,
		active_replicas AS active,total_replicas AS total FROM system.replicas
		WHERE database={database:String} ORDER BY table,replica_name LIMIT 129`)
	if len(detail.Replicas) > 0 {
		report.Role = "replica"
	}
	detail.Queries = clickHouseSignal[ClickHouseQuery](read, &report, "clickhouseQueries", "system.query_log",
		`SELECT hex(SHA256(query_id)) AS id,toString(normalized_query_hash) AS digest,
		toUnixTimestamp64Micro(event_time_microseconds) AS atMicros,query_duration_ms AS durationMs,read_rows AS readRows
		FROM system.query_log
		WHERE event_date >= today()-1 AND event_time_microseconds >= now64(6)-INTERVAL 5 MINUTE
		AND event_time_microseconds < now64(6) AND type='QueryFinish' AND is_initial_query
		AND current_database={database:String} AND initial_user != currentUser()
		ORDER BY event_time_microseconds DESC,query_id LIMIT 129`)
	return collectoradapter.Snapshot{Report: report, Metrics: map[string]any{
		"clickhouse": detail, "version_num": report.Version, "role": report.Role,
	}}, nil
}

func clickHouseRows[T any](read func(string) ([]byte, error), query string) ([]T, error) {
	data, err := read(query)
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	rows := make([]T, 0)
	for len(rows) <= clickHouseLimit {
		var next T
		err = decoder.Decode(&next)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, errAnalyticsMissing
		}
		rows = append(rows, next)
	}
	return rows, nil
}

func clickHouseSignal[T any](read func(string) ([]byte, error), report *collectoradapter.Report, key, source, query string) []T {
	rows, err := clickHouseRows[T](read, query)
	signal := analyticsSignal(key, source, err)
	if len(rows) > clickHouseLimit {
		rows = rows[:clickHouseLimit]
		signal.Status, signal.Reason = "partial", "采样最多保留 128 条记录"
	}
	report.Signals = append(report.Signals, signal)
	return rows
}
