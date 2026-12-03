package collector

import (
	"context"
	"database/sql"
	"strconv"
	"strings"

	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
)

func collectMariaDBSnapshot(ctx context.Context, conn *sql.Conn, target Target, version string, report collectoradapter.Report) (collectoradapter.Snapshot, error) {
	details := MySQLMetrics{Version: version, Database: target.Database, LockWaits: []MySQLLockWait{}, TopSQL: []MySQLDigest{}, Replication: []MySQLReplicationChannel{}}
	var readOnly, sessionReadOnly, performanceSchema bool
	var pageSize uint64
	if err := conn.QueryRowContext(ctx, `SELECT @@global.read_only, @@session.tx_read_only, @@global.max_connections,
		@@performance_schema, @@global.innodb_page_size, @@global.server_id`).
		Scan(&readOnly, &sessionReadOnly, &details.MaxConnections, &performanceSchema, &pageSize, &details.ServerID); err != nil {
		return collectoradapter.Snapshot{}, err
	}
	if err := setMySQLFamilyTransport(ctx, conn, target, &report, sessionReadOnly, readOnly); err != nil {
		return collectoradapter.Snapshot{}, err
	}
	details.ServerReadOnly = &readOnly
	status := collectoradapter.Signal{Key: "connections", Source: "SHOW GLOBAL STATUS"}
	buffer := collectoradapter.Signal{Key: "innodbBufferPool", Source: "SHOW GLOBAL STATUS"}
	counters, err := readMariaDBCounters(ctx, conn)
	status, buffer = mysqlSignalStatus(status, err), mysqlSignalStatus(buffer, err)
	if err == nil {
		if n := counters["threads_connected"]; n != nil && *n <= uint64(details.MaxConnections)+1 {
			value := int(*n)
			details.Connections = &value
		} else {
			status.Status, status.Reason = "unavailable", "Connection counter was not returned or exceeded its expected range"
		}
		if n := counters["threads_running"]; n != nil && *n <= uint64(details.MaxConnections)+1 {
			value := int(*n)
			details.Running = &value
		}
		details.Questions, details.UptimeSeconds = counters["questions"], counters["uptime"]
		if counters["innodb_buffer_pool_pages_total"] != nil {
			details.BufferPool = &MySQLBufferPool{PageSize: &pageSize, Pages: counters["innodb_buffer_pool_pages_total"],
				FreePages: counters["innodb_buffer_pool_pages_free"], DirtyPages: counters["innodb_buffer_pool_pages_dirty"],
				ReadRequests: counters["innodb_buffer_pool_read_requests"], PhysicalReads: counters["innodb_buffer_pool_reads"],
				PendingReads: counters["innodb_data_pending_reads"], PendingWrites: counters["innodb_data_pending_writes"]}
		} else {
			buffer.Status, buffer.Reason = "unavailable", "InnoDB buffer pool counters were not returned"
		}
	}
	lock := collectoradapter.Signal{Key: "lockWaits", Source: "information_schema.INNODB_LOCK_WAITS / INNODB_LOCKS / INNODB_TRX"}
	details.LockWaits, err = readMySQLRows(ctx, conn, `SELECT w.requesting_trx_id, w.blocking_trx_id,
		COALESCE(l.lock_table,''), COALESCE(l.lock_mode,''), COALESCE(r.trx_mysql_thread_id,0), COALESCE(b.trx_mysql_thread_id,0)
		FROM information_schema.INNODB_LOCK_WAITS w
		LEFT JOIN information_schema.INNODB_LOCKS l ON l.lock_id=w.requested_lock_id
		LEFT JOIN information_schema.INNODB_TRX r ON r.trx_id=w.requesting_trx_id
		LEFT JOIN information_schema.INNODB_TRX b ON b.trx_id=w.blocking_trx_id LIMIT 21`,
		func(row *sql.Rows, wait *MySQLLockWait) error {
			var waiting, blocking string
			return row.Scan(&waiting, &blocking, &wait.Table, &wait.Mode, &wait.WaitingThread, &wait.BlockingThread)
		})
	lock = mysqlSignalStatus(lock, err)
	if len(details.LockWaits) > 20 {
		details.LockWaits, details.LocksTruncated = details.LockWaits[:20], true
	}
	sqlSignal := collectoradapter.Signal{Key: "sqlPerformance", Source: "performance_schema.events_statements_summary_by_digest"}
	if performanceSchema {
		details.TopSQL, err = mysqlFamilyDigests(ctx, conn, target.Database, false)
		sqlSignal = mysqlSignalStatus(sqlSignal, err)
	} else {
		sqlSignal.Status, sqlSignal.Reason = "not_configured", "Performance Schema is disabled"
	}
	replication := collectoradapter.Signal{Key: "replication", Source: "SHOW ALL REPLICAS STATUS"}
	details.Replication, details.ReplicationTruncated, err = readMariaDBReplication(ctx, conn)
	replication = mysqlSignalStatus(replication, err)
	if len(details.Replication) > 0 {
		report.Role = "replica"
	}
	report.Signals = []collectoradapter.Signal{status, buffer, lock, sqlSignal, replication}
	details.SemiSync = collectMySQLSemiSync(ctx, conn)
	return mysqlFamilySnapshot(details, report), nil
}

func readMariaDBCounters(ctx context.Context, conn *sql.Conn) (map[string]*uint64, error) {
	type counter struct{ name, value string }
	rows, err := readMySQLRows(ctx, conn, `SHOW GLOBAL STATUS WHERE Variable_name IN
		('Threads_connected','Threads_running','Questions','Uptime','Innodb_buffer_pool_pages_total',
		'Innodb_buffer_pool_pages_free','Innodb_buffer_pool_pages_dirty','Innodb_buffer_pool_read_requests',
		'Innodb_buffer_pool_reads','Innodb_data_pending_reads','Innodb_data_pending_writes')`,
		func(row *sql.Rows, v *counter) error { return row.Scan(&v.name, &v.value) })
	if err != nil {
		return nil, err
	}
	result := make(map[string]*uint64, len(rows))
	for _, row := range rows {
		if value, err := strconv.ParseUint(row.value, 10, 64); err == nil {
			result[strings.ToLower(row.name)] = &value
		}
	}
	return result, nil
}

func readMariaDBReplication(ctx context.Context, conn *sql.Conn) ([]MySQLReplicationChannel, bool, error) {
	rows, err := conn.QueryContext(ctx, `SHOW ALL REPLICAS STATUS`)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return nil, false, err
	}
	values := make([]sql.NullString, len(columns))
	dest := make([]any, len(columns))
	indexes := make(map[string]int, len(columns))
	for i, column := range columns {
		indexes[strings.ToLower(column)] = i
		dest[i] = &values[i]
	}
	read := func(column string) string {
		if i, exists := indexes[column]; exists && values[i].Valid {
			return values[i].String
		}
		return ""
	}
	channels := make([]MySQLReplicationChannel, 0)
	for rows.Next() {
		if len(channels) == 20 {
			return channels, true, nil
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, false, err
		}
		ioError, _ := strconv.Atoi(read("last_io_errno"))
		channels = append(channels, MySQLReplicationChannel{Name: read("connection_name"), SourceID: read("master_server_id"),
			GTIDMode: read("using_gtid"),
			Receiver: mariaDBThreadState(read("slave_io_running")), Applier: mariaDBThreadState(read("slave_sql_running")), LastIOError: ioError,
			LagSeconds: mariaDBSeconds(read("seconds_behind_master")), ConfiguredDelay: mariaDBSeconds(read("sql_delay")),
			RemainingDelay: mariaDBSeconds(read("sql_remaining_delay"))})
	}
	return channels, false, rows.Err()
}

func mariaDBThreadState(value string) string {
	switch value {
	case "Yes":
		return "ON"
	case "No":
		return "OFF"
	case "Connecting":
		return "CONNECTING"
	default:
		return "UNKNOWN"
	}
}

func mariaDBSeconds(value string) *int64 {
	if number, err := strconv.ParseInt(value, 10, 64); err == nil && number >= 0 {
		return &number
	}
	return nil
}
