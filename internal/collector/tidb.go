package collector

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/go-sql-driver/mysql"
)

const tiDBRowLimit = 64

var errTiDBReadingMissing = errors.New("TiDB did not return observations for this signal")

type TiDBAdapter struct{}

type TiDBMetrics struct {
	Version    string           `json:"version"`
	Database   string           `json:"database"`
	Nodes      []TiDBNode       `json:"nodes"`
	Stores     []TiDBStore      `json:"stores"`
	Waits      []TiDBWait       `json:"waits"`
	Slow       []TiDBSlow       `json:"slow"`
	Statements []TiDBStatement  `json:"statements"`
	Component  []TiDBMetric     `json:"component"`
	From       time.Time        `json:"from"`
	To         time.Time        `json:"to"`
}

type TiDBNode struct {
	Type    string `json:"type"`
	Address string `json:"address"`
	Status  string `json:"statusAddress"`
	Version string `json:"version"`
}

type TiDBStore struct {
	ID         string `json:"id"`
	Address    string `json:"address"`
	State      string `json:"state"`
	Capacity   string `json:"capacity"`
	Available  string `json:"available"`
	Regions    uint64 `json:"regions"`
	Registered bool   `json:"registered"`
}

type TiDBWait struct {
	Waiting  string `json:"waiting"`
	Blocking string `json:"blocking"`
	Digest   string `json:"digest,omitempty"`
}

type TiDBSlow struct {
	At       time.Time `json:"at"`
	Instance string    `json:"instance"`
	Digest   string    `json:"digest"`
	Seconds  float64   `json:"seconds"`
}

type TiDBStatement struct {
	Instance string  `json:"instance"`
	Digest   string  `json:"digest"`
	Calls    uint64  `json:"calls"`
	MeanMS   float64 `json:"meanMs"`
}

type TiDBMetric struct {
	Instance   string    `json:"instance"`
	Type       string    `json:"type"`
	Source     string    `json:"source"`
	At         time.Time `json:"at"`
	Value      float64   `json:"value"`
	Registered bool      `json:"registered"`
}

func (TiDBAdapter) Collect(ctx context.Context, target Target, password string) (collectoradapter.Snapshot, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	config := readOnlyMySQLConfig(target, password)
	config.DBName, config.Params = target.Database, nil
	config.ParseTime = true
	connector, err := mysql.NewConnector(config)
	if err != nil {
		return collectoradapter.Snapshot{}, err
	}
	db := sql.OpenDB(connector)
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		return collectoradapter.Snapshot{}, err
	}
	defer conn.Close()
	var detail TiDBMetrics
	var comment string
	if err = conn.QueryRowContext(ctx, `SELECT VERSION(), @@version_comment, DATABASE()`).Scan(&detail.Version, &comment, &detail.Database); err != nil {
		return collectoradapter.Snapshot{}, err
	}
	report, err := mysqlFamilyIdentity(assets.RuntimeTiDB, detail.Version, comment)
	if err != nil {
		return collectoradapter.Snapshot{}, err
	}
	if _, err = conn.ExecContext(ctx, `SET SESSION time_zone='SYSTEM', SESSION max_execution_time=2000`); err != nil {
		return collectoradapter.Snapshot{}, err
	}
	// The collector uses fixed SELECT statements. A read-only monitoring
	// account enforces permissions while allowing current lock observations.
	report.Transport = collectoradapter.Transport{
		ReadOnly: true, Encrypted: target.SSLMode == "require", Verified: target.SSLMode == "require",
	}
	report.Role = "sql"
	report.Signals = append(report.Signals, collectoradapter.Signal{Key: "server", Source: "VERSION / DATABASE", Status: "ok"})
	detail.Nodes = tiDBRead(ctx, conn, &report, "tidbTopology", "information_schema.CLUSTER_INFO", `SELECT TYPE,INSTANCE,COALESCE(STATUS_ADDRESS,''),COALESCE(VERSION,'')
		FROM information_schema.CLUSTER_INFO WHERE TYPE IN ('tidb','pd','tikv') ORDER BY TYPE,INSTANCE LIMIT 65`,
		func(row *sql.Rows, v *TiDBNode) error { return row.Scan(&v.Type, &v.Address, &v.Status, &v.Version) })
	detail.Waits = tiDBRead(ctx, conn, &report, "tidbWaits", "information_schema.DATA_LOCK_WAITS", `SELECT CAST(TRX_ID AS CHAR),CAST(CURRENT_HOLDING_TRX_ID AS CHAR),COALESCE(SQL_DIGEST,'')
		FROM information_schema.DATA_LOCK_WAITS ORDER BY TRX_ID,CURRENT_HOLDING_TRX_ID LIMIT 65`,
		func(row *sql.Rows, v *TiDBWait) error { return row.Scan(&v.Waiting, &v.Blocking, &v.Digest) })
	detail.Stores = tiDBRead(ctx, conn, &report, "tidbStores", "information_schema.TIKV_STORE_STATUS (PD)", `SELECT CAST(STORE_ID AS CHAR),ADDRESS,STORE_STATE_NAME,COALESCE(CAPACITY,''),COALESCE(AVAILABLE,''),COALESCE(REGION_COUNT,0)
		FROM information_schema.TIKV_STORE_STATUS ORDER BY STORE_ID LIMIT 65`,
		func(row *sql.Rows, v *TiDBStore) error { return row.Scan(&v.ID, &v.Address, &v.State, &v.Capacity, &v.Available, &v.Regions) })
	for i := range detail.Stores {
		for _, node := range detail.Nodes {
			if node.Type == "tikv" && node.Address == detail.Stores[i].Address {
				detail.Stores[i].Registered = true
			}
		}
	}
	detail.Statements = tiDBRead(ctx, conn, &report, "sqlPerformance", "information_schema.CLUSTER_STATEMENTS_SUMMARY", `SELECT INSTANCE,DIGEST,EXEC_COUNT,AVG_LATENCY / 1000000.0
		FROM information_schema.CLUSTER_STATEMENTS_SUMMARY WHERE SCHEMA_NAME=? AND DIGEST IS NOT NULL AND EXEC_COUNT>0
		ORDER BY SUM_LATENCY DESC,INSTANCE,DIGEST LIMIT 65`,
		func(row *sql.Rows, v *TiDBStatement) error { return row.Scan(&v.Instance, &v.Digest, &v.Calls, &v.MeanMS) }, detail.Database)
	// METRICS_SCHEMA returns DATETIME values in the TiDB process time zone.
	// Use that zone for SQL predicates and persist evidence timestamps in UTC.
	var windowStart, windowEnd time.Time
	err = conn.QueryRowContext(ctx, `SELECT FROM_UNIXTIME(UNIX_TIMESTAMP(NOW(6))-300), NOW(6), UTC_TIMESTAMP(6)`).
		Scan(&windowStart, &windowEnd, &detail.To)
	if err == nil {
		detail.From = detail.To.Add(-5 * time.Minute)
		detail.Slow = tiDBRead(ctx, conn, &report, "tidbSlow", "information_schema.CLUSTER_SLOW_QUERY", `SELECT CAST(UNIX_TIMESTAMP(TIME)*1000000 AS SIGNED),INSTANCE,DIGEST,QUERY_TIME
			FROM information_schema.CLUSTER_SLOW_QUERY WHERE TIME>=? AND TIME<? AND DB=? AND DIGEST IS NOT NULL AND DIGEST<>'' AND IS_INTERNAL=0
			ORDER BY QUERY_TIME DESC,TIME DESC,INSTANCE LIMIT 65`,
			func(row *sql.Rows, v *TiDBSlow) error {
				var micros int64
				if err := row.Scan(&micros, &v.Instance, &v.Digest, &v.Seconds); err != nil {
					return err
				}
				v.At = time.UnixMicro(micros).UTC()
				return nil
			}, windowStart, windowEnd, detail.Database)
		for _, component := range []struct{ table, key, kind string }{
			{"pd_cluster_status", "tidbPD", "pd"}, {"tikv_store_size", "tidbTiKV", "tikv"},
		} {
			source := "metrics_schema." + component.table
			rows := tiDBRead(ctx, conn, &report, component.key, source, `SELECT CAST(UNIX_TIMESTAMP(TIME)*1000000 AS SIGNED),INSTANCE,TYPE,VALUE FROM `+source+
				` WHERE TIME>=? AND TIME<? AND VALUE IS NOT NULL ORDER BY TIME DESC,INSTANCE,TYPE LIMIT 65`,
				func(row *sql.Rows, v *TiDBMetric) error {
					v.Source = source
					var micros int64
					if err := row.Scan(&micros, &v.Instance, &v.Type, &v.Value); err != nil {
						return err
					}
					v.At = time.UnixMicro(micros).UTC()
					for _, node := range detail.Nodes {
						if node.Type == component.kind && (node.Status == v.Instance || node.Address == v.Instance) {
							v.Registered = true
							break
						}
					}
					return nil
				}, windowStart, windowEnd)
			detail.Component = append(detail.Component, rows...)
		}
	} else {
		for _, signal := range []collectoradapter.Signal{
			{Key: "tidbSlow", Source: "information_schema.CLUSTER_SLOW_QUERY"},
			{Key: "tidbPD", Source: "metrics_schema.pd_cluster_status"},
			{Key: "tidbTiKV", Source: "metrics_schema.tikv_store_size"},
		} {
			signal.Status, signal.Reason = "unavailable", "无法确认数据库采样时间"
			report.Signals = append(report.Signals, signal)
		}
	}
	return collectoradapter.Snapshot{Report: report, Metrics: map[string]any{
		"tidb": detail, "version_num": report.Version, "role": report.Role,
	}}, nil
}

func tiDBRead[T any](ctx context.Context, conn *sql.Conn, report *collectoradapter.Report, key, source, query string, scan func(*sql.Rows, *T) error, args ...any) []T {
	rows, err := readMySQLRows(ctx, conn, query, scan, args...)
	if err == nil && len(rows) == 0 && (key == "tidbPD" || key == "tidbTiKV" || key == "tidbTopology" || key == "tidbStores") {
		err = errTiDBReadingMissing
	}
	signal := mysqlSignalStatus(collectoradapter.Signal{Key: key, Source: source}, err)
	if err != nil && strings.Contains(signal.Reason, "Performance Schema") {
		signal.Reason = "TiDB 视图未返回可用数据"
	}
	if len(rows) > tiDBRowLimit {
		rows = rows[:tiDBRowLimit]
		signal.Status, signal.Reason = "partial", "采样最多保留 64 条记录"
	}
	report.Signals = append(report.Signals, signal)
	return rows
}
