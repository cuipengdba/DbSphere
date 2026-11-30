package collector

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"errors"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	mssql "github.com/microsoft/go-mssqldb"
	"github.com/microsoft/go-mssqldb/msdsn"
)

var (
	ErrSQLServerVersion = errors.New("SQL Server monitoring requires a self-hosted 2022 instance")
	ErrSQLServerTLS     = errors.New("SQL Server TLS verification failed")
	ErrSQLServerLogin   = errors.New("SQL Server authentication failed or database access denied")
	ErrSQLServerConnect = errors.New("SQL Server connection or identity query failed")
)

type SQLServerMetrics struct {
	Version         string                `json:"version"`
	Edition         string                `json:"edition"`
	Database        string                `json:"database"`
	Requests        []SQLServerRequest    `json:"requests"`
	RequestsCapped  bool                  `json:"requestsCapped,omitempty"`
	LockWaits       []SQLServerRequest    `json:"lockWaits"`
	LockWaitsCapped bool                  `json:"lockWaitsCapped,omitempty"`
	LogSpace        *SQLServerLogSpace    `json:"logSpace"`
	FileIO          []SQLServerFileIO     `json:"fileIO"`
	FileIOCapped    bool                  `json:"fileIOCapped,omitempty"`
	Availability    SQLServerAvailability `json:"availability"`
}

type SQLServerRequest struct {
	SessionID         int    `json:"sessionId"`
	RequestID         int    `json:"requestId"`
	DatabaseID        int    `json:"databaseId"`
	BlockingSessionID int    `json:"blockingSessionId"`
	WaitType          string `json:"waitType"`
	WaitMS            int64  `json:"waitMs"`
	ElapsedMS         int64  `json:"elapsedMs"`
}

type SQLServerLogSpace struct {
	TotalBytes int64 `json:"totalBytes"`
	UsedBytes  int64 `json:"usedBytes"`
}

type SQLServerFileIO struct {
	FileID       int   `json:"fileId"`
	Reads        int64 `json:"reads"`
	Writes       int64 `json:"writes"`
	ReadBytes    int64 `json:"readBytes"`
	WrittenBytes int64 `json:"writtenBytes"`
	ReadStallMS  int64 `json:"readStallMs"`
	WriteStallMS int64 `json:"writeStallMs"`
}

type SQLServerAdapter struct{}

var _ collectoradapter.Adapter = SQLServerAdapter{}

const sqlServerRows = 64

const sqlServerRequests = `SELECT TOP (65) r.session_id,r.request_id,r.database_id,r.blocking_session_id,
	COALESCE(r.wait_type,''),CONVERT(bigint,r.wait_time),CONVERT(bigint,r.total_elapsed_time)
	FROM sys.dm_exec_requests AS r JOIN sys.dm_exec_sessions AS s ON r.session_id=s.session_id
	WHERE s.is_user_process=1 AND r.session_id<>@@SPID AND r.database_id=DB_ID()`

func sqlServerURL(target Target, password string) string {
	endpoint := url.URL{Scheme: "sqlserver", Host: net.JoinHostPort(target.Host, strconv.Itoa(target.Port)),
		User: url.UserPassword(target.Username, password)}
	endpoint.RawQuery = url.Values{
		"database": {target.Database}, "encrypt": {"true"}, "TrustServerCertificate": {"false"},
		"tlsmin": {"1.2"}, "app name": {"DbSphere monitor"}, "dial timeout": {"4"},
	}.Encode()
	return endpoint.String()
}

func sqlServerError(err error) error {
	var certificate *tls.CertificateVerificationError
	var authority x509.UnknownAuthorityError
	var host x509.HostnameError
	var invalid x509.CertificateInvalidError
	if errors.As(err, &certificate) || errors.As(err, &authority) || errors.As(err, &host) || errors.As(err, &invalid) ||
		strings.Contains(strings.ToLower(err.Error()), "tls handshake") {
		return ErrSQLServerTLS
	}
	var serverError mssql.Error
	if errors.As(err, &serverError) && (serverError.Number == 18456 || serverError.Number == 4060 || serverError.Number == 916) {
		return ErrSQLServerLogin
	}
	return ErrSQLServerConnect
}

func sqlServerDB(target Target, password string) (*sql.DB, error) {
	if target.SSLMode != "require" {
		return nil, ErrSQLServerTLS
	}
	config, err := msdsn.Parse(sqlServerURL(target, password))
	if err != nil {
		return nil, ErrSQLServerConnect
	}
	if encoded := os.Getenv("DBSPHERE_SQLSERVER_CA_PEM_BASE64"); encoded != "" {
		pem, err := base64.StdEncoding.DecodeString(encoded)
		roots := x509.NewCertPool()
		if err != nil || !roots.AppendCertsFromPEM(pem) {
			return nil, ErrSQLServerTLS
		}
		config.TLSConfig.RootCAs = roots
	}
	return sql.OpenDB(mssql.NewConnectorConfig(config)), nil
}

func (SQLServerAdapter) Collect(ctx context.Context, target Target, password string) (collectoradapter.Snapshot, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	db, err := sqlServerDB(target, password)
	if err != nil {
		return collectoradapter.Snapshot{}, err
	}
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		return collectoradapter.Snapshot{}, sqlServerError(err)
	}
	defer conn.Close()
	var detail SQLServerMetrics
	var major, engineEdition, observe int
	var privileged bool
	err = conn.QueryRowContext(ctx, `SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS int),
		CAST(SERVERPROPERTY('EngineEdition') AS int),CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64)),
		CAST(SERVERPROPERTY('Edition') AS nvarchar(128)),DB_NAME(),
		COALESCE(HAS_PERMS_BY_NAME(NULL,NULL,'VIEW SERVER PERFORMANCE STATE'),0),
		CONVERT(bit,CASE WHEN COALESCE(IS_SRVROLEMEMBER('sysadmin'),0)=1 OR
			COALESCE(HAS_PERMS_BY_NAME(NULL,NULL,'CONTROL SERVER'),0)=1 OR
			COALESCE(HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','CONTROL'),0)=1 OR
			COALESCE(IS_ROLEMEMBER('db_owner'),0)=1 OR
			COALESCE(IS_ROLEMEMBER('db_datawriter'),0)=1 THEN 1 ELSE 0 END)`).
		Scan(&major, &engineEdition, &detail.Version, &detail.Edition, &detail.Database, &observe, &privileged)
	if err != nil {
		return collectoradapter.Snapshot{}, sqlServerError(err)
	}
	// These engine editions identify full, self-hosted SQL Server instances.
	if major != 16 || (engineEdition != 2 && engineEdition != 3 && engineEdition != 4) {
		return collectoradapter.Snapshot{}, ErrSQLServerVersion
	}
	signals := []collectoradapter.Signal{{Key: "server", Source: "SERVERPROPERTY", Status: "ok"}}
	read := func(key, source string, query func() error) {
		signal := collectoradapter.Signal{Key: key, Source: source, Status: "ok"}
		if observe == 0 {
			signal.Status, signal.Reason = "permission_denied", "需要 VIEW SERVER PERFORMANCE STATE"
		} else if err := query(); err != nil {
			signal.Status, signal.Reason = "unavailable", "动态管理视图暂不可用"
			var failure mssql.Error
			if errors.As(err, &failure) && (failure.Number == 229 || failure.Number == 297 || failure.Number == 300) {
				signal.Status, signal.Reason = "permission_denied", "当前登录缺少动态管理视图权限"
			}
		}
		signals = append(signals, signal)
	}
	read("requests", "sys.dm_exec_requests / sys.dm_exec_sessions", func() error {
		var err error
		detail.Requests, detail.RequestsCapped, err = readSQLServerRequests(ctx, conn, sqlServerRequests+` ORDER BY r.wait_time DESC,r.session_id,r.request_id`)
		return err
	})
	read("lockWaits", "sys.dm_exec_requests / sys.dm_exec_sessions", func() error {
		var err error
		detail.LockWaits, detail.LockWaitsCapped, err = readSQLServerRequests(ctx, conn, sqlServerRequests+`
			AND r.blocking_session_id>0 AND r.wait_type LIKE 'LCK[_]M[_]%'
			ORDER BY r.wait_time DESC,r.session_id,r.request_id`)
		return err
	})
	read("logSpace", "sys.dm_db_log_space_usage", func() error {
		var reading SQLServerLogSpace
		err := conn.QueryRowContext(ctx, `SELECT total_log_size_in_bytes,used_log_space_in_bytes FROM sys.dm_db_log_space_usage`).
			Scan(&reading.TotalBytes, &reading.UsedBytes)
		if err == nil {
			detail.LogSpace = &reading
		}
		return err
	})
	read("fileIO", "sys.dm_io_virtual_file_stats(DB_ID(),NULL)", func() error {
		rows, err := conn.QueryContext(ctx, `SELECT TOP (65) file_id,num_of_reads,num_of_writes,num_of_bytes_read,
			num_of_bytes_written,io_stall_read_ms,io_stall_write_ms FROM sys.dm_io_virtual_file_stats(DB_ID(),NULL) ORDER BY file_id`)
		if err != nil {
			return err
		}
		defer rows.Close()
		items := []SQLServerFileIO{}
		for rows.Next() {
			var item SQLServerFileIO
			if err := rows.Scan(&item.FileID, &item.Reads, &item.Writes, &item.ReadBytes, &item.WrittenBytes, &item.ReadStallMS, &item.WriteStallMS); err != nil {
				return err
			}
			items = append(items, item)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		detail.FileIOCapped = len(items) > sqlServerRows
		detail.FileIO = items[:min(len(items), sqlServerRows)]
		return nil
	})
	read("availabilityGroup", "sys.dm_hadr_database_replica_states / sys.availability_replicas", func() error {
		return readSQLServerAvailability(ctx, conn, &detail.Availability)
	})
	role := detail.Availability.Role
	if role == "" {
		role = "standalone"
	}
	report := collectoradapter.Report{Contract: collectoradapter.ContractVersion, Engine: "sqlserver", Product: "Microsoft SQL Server",
		Profile: "sqlserver-2022-dmv", Version: major * 10000, Role: role, Signals: signals,
		Transport: collectoradapter.Transport{Encrypted: true, Verified: true, Protocol: "TDS", ReadOnly: !privileged}}
	return collectoradapter.Snapshot{Report: report, Metrics: map[string]any{
		"sqlserver": detail, "role": report.Role, "version_num": report.Version,
	}}, nil
}

func readSQLServerRequests(ctx context.Context, conn *sql.Conn, query string) ([]SQLServerRequest, bool, error) {
	rows, err := conn.QueryContext(ctx, query)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	items := []SQLServerRequest{}
	for rows.Next() {
		var item SQLServerRequest
		if err := rows.Scan(&item.SessionID, &item.RequestID, &item.DatabaseID, &item.BlockingSessionID,
			&item.WaitType, &item.WaitMS, &item.ElapsedMS); err != nil {
			return nil, false, err
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	return items[:min(len(items), sqlServerRows)], len(items) > sqlServerRows, nil
}
