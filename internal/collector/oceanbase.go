package collector

import (
	"context"
	"crypto/tls"
	"database/sql"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/go-sql-driver/mysql"
)

var (
	ErrOceanBaseVersion       = errors.New("OceanBase monitoring requires Community Edition 4.3.5 LTS in MySQL mode")
	ErrOceanBaseScope         = errors.New("OceanBase could not verify the configured user tenant and database")
	ErrOceanBaseAccess        = errors.New("OceanBase authentication failed or access denied")
	ErrOceanBaseConnect       = errors.New("OceanBase connection failed")
	ErrOceanBaseTLS           = errors.New("OceanBase TLS verification failed")
	ErrOceanBaseReadOnly      = errors.New("OceanBase could not start a read-only transaction")
	errOceanBaseAuditDisabled = errors.New("OceanBase SQL audit is disabled")
)

var oceanBaseVersion = regexp.MustCompile(`^5\.7\.25-OceanBase_CE-v4\.3\.5\.(\d{1,2})(?:[-+][A-Za-z0-9.+_-]+)?$`)

const (
	OceanBaseSlowMicros     = 1_000_000
	OceanBaseRecoveryMicros = 500_000
	oceanBaseMaxRequests    = 256
	oceanBaseMaxUnits       = 64
)

type OceanBaseAdapter struct{}

var _ collectoradapter.Adapter = OceanBaseAdapter{}

type OceanBaseMetrics struct {
	Version     string             `json:"version"`
	Database    string             `json:"database"`
	Tenant      string             `json:"tenant"`
	TenantID    int64              `json:"tenantId"`
	Cluster     string             `json:"cluster,omitempty"`
	ClusterID   string             `json:"clusterId,omitempty"`
	Sessions    *OceanBaseSessions `json:"sessions"`
	Requests    *OceanBaseRequests `json:"requests"`
	Units       []OceanBaseUnit    `json:"units"`
	UnitsCapped bool               `json:"unitsCapped,omitempty"`
	Nodes       []OceanBaseNode    `json:"nodes"`
	NodesCapped bool               `json:"nodesCapped,omitempty"`
}

type OceanBaseSessions struct {
	Visible int64  `json:"visible"`
	Active  int64  `json:"active"`
	Scope   string `json:"scope"`
}

type OceanBaseRequests struct {
	From       time.Time          `json:"from"`
	To         time.Time          `json:"to"`
	Observed   int                `json:"observed"`
	Slow       int                `json:"slow"`
	PeakMicros int64              `json:"peakMicros"`
	Capped     bool               `json:"capped,omitempty"`
	Slowest    []OceanBaseRequest `json:"slowest"`
}

type OceanBaseRequest struct {
	Node          string `json:"node"`
	RPCPort       int    `json:"rpcPort"`
	SQLID         string `json:"sqlId"`
	AtMicros      int64  `json:"atMicros"`
	ElapsedMicros int64  `json:"elapsedMicros"`
	ReturnCode    int64  `json:"returnCode"`
}

type OceanBaseUnit struct {
	Node          string `json:"node"`
	RPCPort       int    `json:"rpcPort"`
	Zone          string `json:"zone"`
	MemoryBytes   int64  `json:"memoryBytes"`
	LogBytes      int64  `json:"logBytes"`
	LogUsedBytes  int64  `json:"logUsedBytes"`
	DataUsedBytes int64  `json:"dataUsedBytes"`
}

type OceanBaseNode struct {
	Node       string `json:"node"`
	RPCPort    int    `json:"rpcPort"`
	Zone       string `json:"zone"`
	UnitStatus string `json:"unitStatus"`
}

func oceanBaseIdentity(version string) (int, bool) {
	parts := oceanBaseVersion.FindStringSubmatch(version)
	if len(parts) != 2 {
		return 0, false
	}
	patch, err := strconv.Atoi(parts[1])
	return 4030500 + patch, err == nil
}

func (OceanBaseAdapter) Collect(ctx context.Context, target Target, password string) (collectoradapter.Snapshot, error) {
	user, tenant, expectedCluster, ok := assets.OceanBaseLogin(target.Username)
	if !ok || strings.EqualFold(tenant, "sys") {
		return collectoradapter.Snapshot{}, ErrOceanBaseScope
	}
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	config := readOnlyMySQLConfig(target, password)
	config.DBName = target.Database
	config.Params = nil
	connector, err := mysql.NewConnector(config)
	if err != nil {
		return collectoradapter.Snapshot{}, ErrOceanBaseConnect
	}
	db := sql.OpenDB(connector)
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		var remote *mysql.MySQLError
		if errors.As(err, &remote) && (remote.Number == 1044 || remote.Number == 1045 || remote.Number == 1049 || remote.Number == 1227) {
			return collectoradapter.Snapshot{}, ErrOceanBaseAccess
		}
		var verification *tls.CertificateVerificationError
		if errors.As(err, &verification) || errors.Is(err, mysql.ErrNoTLS) {
			return collectoradapter.Snapshot{}, ErrOceanBaseTLS
		}
		return collectoradapter.Snapshot{}, ErrOceanBaseConnect
	}
	defer conn.Close()
	tx, err := conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return collectoradapter.Snapshot{}, ErrOceanBaseReadOnly
	}
	defer tx.Rollback()
	var detail OceanBaseMetrics
	if err := tx.QueryRowContext(ctx, `SELECT VERSION(), DATABASE(), EFFECTIVE_TENANT_ID()`).
		Scan(&detail.Version, &detail.Database, &detail.TenantID); err != nil {
		return collectoradapter.Snapshot{}, ErrOceanBaseScope
	}
	version, ok := oceanBaseIdentity(detail.Version)
	if !ok {
		return collectoradapter.Snapshot{}, ErrOceanBaseVersion
	}
	var mode string
	err = tx.QueryRowContext(ctx, `SELECT TENANT_NAME, COMPATIBILITY_MODE FROM oceanbase.DBA_OB_TENANTS WHERE TENANT_ID=? AND TENANT_TYPE='USER'`, detail.TenantID).
		Scan(&detail.Tenant, &mode)
	if err != nil || detail.Database != target.Database || detail.TenantID <= 1 || !strings.EqualFold(detail.Tenant, tenant) || !strings.EqualFold(mode, "MYSQL") {
		return collectoradapter.Snapshot{}, ErrOceanBaseScope
	}
	var auditNodes, enabledAuditNodes int
	clusterErr := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(CASE WHEN NAME='cluster_id' THEN VALUE END),''),
		COALESCE(MAX(CASE WHEN NAME='cluster' THEN VALUE END),''),
		COALESCE(SUM(NAME='enable_sql_audit'),0),
		COALESCE(SUM(NAME='enable_sql_audit' AND LOWER(VALUE) IN ('1','on','true')),0)
		FROM oceanbase.GV$OB_PARAMETERS WHERE NAME IN ('cluster_id','cluster','enable_sql_audit')`).
		Scan(&detail.ClusterID, &detail.Cluster, &auditNodes, &enabledAuditNodes)
	if clusterErr == nil && (detail.ClusterID == "" || detail.Cluster == "") {
		clusterErr = sql.ErrNoRows
	}
	if clusterErr != nil {
		detail.ClusterID, detail.Cluster = "", ""
	}
	if expectedCluster != "" && (clusterErr != nil || !strings.EqualFold(expectedCluster, detail.Cluster)) {
		return collectoradapter.Snapshot{}, ErrOceanBaseScope
	}
	report := collectoradapter.Report{Contract: collectoradapter.ContractVersion, Engine: assets.RuntimeOceanBase,
		Product: "OceanBase Community Edition", Profile: "oceanbase-4.3.5-mysql", Version: version, Role: "tenant",
		Transport: collectoradapter.Transport{ReadOnly: true, Encrypted: target.SSLMode == "require", Verified: target.SSLMode == "require"},
		Signals:   []collectoradapter.Signal{{Key: "server", Source: "VERSION / EFFECTIVE_TENANT_ID / DBA_OB_TENANTS", Status: "ok"}}}
	read := func(key, source string, err error) {
		signal := mysqlSignalStatus(collectoradapter.Signal{Key: key, Source: source}, err)
		if signal.Reason == "Performance Schema query failed" {
			signal.Reason = "OceanBase 视图暂不可用"
		}
		if errors.Is(err, errOceanBaseAuditDisabled) {
			signal.Reason = "OceanBase 租户或节点关闭了 SQL 审计"
		}
		report.Signals = append(report.Signals, signal)
	}
	read("oceanbaseCluster", "oceanbase.GV$OB_PARAMETERS", clusterErr)
	if auditNodes > enabledAuditNodes {
		err = errOceanBaseAuditDisabled
	} else {
		detail.Requests, err = readOceanBaseRequests(ctx, tx, detail.TenantID, user)
	}
	read("oceanbaseRequests", "oceanbase.GV$OB_SQL_AUDIT", err)
	detail.Sessions, err = readOceanBaseSessions(ctx, tx, detail.Tenant, user)
	read("oceanbaseSessions", "oceanbase.GV$OB_PROCESSLIST", err)
	if err == nil && detail.Sessions.Scope == "account" {
		report.Signals[len(report.Signals)-1].Status = "limited_permissions"
		report.Signals[len(report.Signals)-1].Reason = "当前账号未确认具有 PROCESS 权限，显示账号可见会话"
	}
	detail.Units, err = oceanBaseRows(ctx, tx, `SELECT SVR_IP,SVR_PORT,ZONE,MEMORY_SIZE,LOG_DISK_SIZE,LOG_DISK_IN_USE,DATA_DISK_IN_USE
		FROM oceanbase.GV$OB_UNITS WHERE TENANT_ID=? ORDER BY SVR_IP,SVR_PORT,UNIT_ID LIMIT 65`, func(row *sql.Rows, unit *OceanBaseUnit) error {
		return row.Scan(&unit.Node, &unit.RPCPort, &unit.Zone, &unit.MemoryBytes, &unit.LogBytes, &unit.LogUsedBytes, &unit.DataUsedBytes)
	}, detail.TenantID)
	if len(detail.Units) > oceanBaseMaxUnits {
		detail.Units, detail.UnitsCapped = detail.Units[:oceanBaseMaxUnits], true
	}
	read("oceanbaseCapacity", "oceanbase.GV$OB_UNITS", err)
	// DBA_OB_SERVERS is only exposed in the sys tenant. A business tenant can
	// report its assigned units and their placement without a system login.
	detail.Nodes, err = oceanBaseRows(ctx, tx, `SELECT DISTINCT SVR_IP,SVR_PORT,ZONE,STATUS
		FROM oceanbase.GV$OB_UNITS WHERE TENANT_ID=? ORDER BY SVR_IP,SVR_PORT,ZONE,STATUS LIMIT 65`,
		func(row *sql.Rows, node *OceanBaseNode) error {
			return row.Scan(&node.Node, &node.RPCPort, &node.Zone, &node.UnitStatus)
		}, detail.TenantID)
	if len(detail.Nodes) > oceanBaseMaxUnits {
		detail.Nodes, detail.NodesCapped = detail.Nodes[:oceanBaseMaxUnits], true
	}
	read("oceanbaseNodes", "oceanbase.GV$OB_UNITS", err)
	return collectoradapter.Snapshot{Report: report, Metrics: map[string]any{
		"oceanbase": detail, "version_num": report.Version, "role": report.Role,
	}}, nil
}

func readOceanBaseSessions(ctx context.Context, tx *sql.Tx, tenant, user string) (*OceanBaseSessions, error) {
	result := &OceanBaseSessions{Scope: "account"}
	var directProcessGrant bool
	_ = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.USER_PRIVILEGES
		WHERE PRIVILEGE_TYPE='PROCESS' AND REPLACE(GRANTEE,CHAR(39),'')=CURRENT_USER())`).Scan(&directProcessGrant)
	if directProcessGrant {
		result.Scope = "tenant"
	}
	err := tx.QueryRowContext(ctx, `SELECT COUNT(*),COALESCE(SUM(COMMAND<>'Sleep'),0)
		FROM oceanbase.GV$OB_PROCESSLIST WHERE TENANT=? AND ID<>CONNECTION_ID() AND (? OR USER=?)`, tenant, directProcessGrant, user).
		Scan(&result.Visible, &result.Active)
	if err != nil {
		return nil, err
	}
	return result, nil
}

func readOceanBaseRequests(ctx context.Context, tx *sql.Tx, tenantID int64, user string) (*OceanBaseRequests, error) {
	var audit bool
	if err := tx.QueryRowContext(ctx, `SELECT @@global.ob_enable_sql_audit`).Scan(&audit); err != nil {
		return nil, err
	}
	if !audit {
		return nil, errOceanBaseAuditDisabled
	}
	var serverMicros int64
	if err := tx.QueryRowContext(ctx, `SELECT CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(6)) * 1000000 AS SIGNED)`).Scan(&serverMicros); err != nil {
		return nil, err
	}
	end := time.UnixMicro(serverMicros).UTC().Add(-2 * time.Second)
	start := end.Add(-time.Minute)
	rows, err := oceanBaseRows(ctx, tx, `SELECT SVR_IP,SVR_PORT,SQL_ID,REQUEST_TIME,ELAPSED_TIME,RET_CODE
		FROM oceanbase.GV$OB_SQL_AUDIT WHERE TENANT_ID=? AND EFFECTIVE_TENANT_ID=? AND USER_NAME<>?
		AND IS_INNER_SQL=0 AND IS_EXECUTOR_RPC=0 AND REQUEST_TIME>=? AND REQUEST_TIME<? AND ELAPSED_TIME>=0
		AND ELAPSED_TIME<=?-REQUEST_TIME ORDER BY ELAPSED_TIME DESC,REQUEST_TIME DESC,SVR_IP,SVR_PORT,REQUEST_ID LIMIT 257`,
		func(row *sql.Rows, request *OceanBaseRequest) error {
			return row.Scan(&request.Node, &request.RPCPort, &request.SQLID, &request.AtMicros, &request.ElapsedMicros, &request.ReturnCode)
		}, tenantID, tenantID, user, start.UnixMicro(), end.UnixMicro(), end.UnixMicro())
	if err != nil {
		return nil, err
	}
	result := &OceanBaseRequests{From: start, To: end, Capped: len(rows) > oceanBaseMaxRequests, Slowest: []OceanBaseRequest{}}
	rows = rows[:min(len(rows), oceanBaseMaxRequests)]
	result.Observed = len(rows)
	for _, row := range rows {
		result.PeakMicros = max(result.PeakMicros, row.ElapsedMicros)
		if row.ElapsedMicros >= OceanBaseSlowMicros {
			result.Slow++
			if len(result.Slowest) < 10 {
				result.Slowest = append(result.Slowest, row)
			}
		}
	}
	return result, nil
}

func oceanBaseRows[T any](ctx context.Context, tx *sql.Tx, query string, scan func(*sql.Rows, *T) error, args ...any) ([]T, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []T{}
	for rows.Next() {
		var item T
		if err := scan(rows, &item); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}
