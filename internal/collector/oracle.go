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
	"sync/atomic"
	"time"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	goora "github.com/sijms/go-ora/v2"
	"github.com/sijms/go-ora/v2/network"
)

var (
	ErrOracleVersion  = errors.New("Oracle monitoring requires a self-hosted Database 19c single instance")
	ErrOracleTLS      = errors.New("Oracle TLS verification failed")
	ErrOracleLogin    = errors.New("Oracle authentication failed or service access denied")
	ErrOracleReadOnly = errors.New("Oracle could not establish a read-only transaction")
	ErrOracleConnect  = errors.New("Oracle connection or identity query failed")
)

type OracleMetrics struct {
	Version           string             `json:"version"`
	Product           string             `json:"product"`
	UniqueName        string             `json:"uniqueName"`
	Database          string             `json:"database"`
	Instance          string             `json:"instance"`
	Container         string             `json:"container"`
	ContainerID       int                `json:"containerId"`
	Service           string             `json:"service"`
	Sessions          *OracleSessions    `json:"sessions"`
	Blockers          []OracleBlocker    `json:"blockers"`
	Tablespaces       []OracleTablespace `json:"tablespaces"`
	FileIO            []OracleFileIO     `json:"fileIO"`
	BlockersCapped    bool               `json:"blockersCapped,omitempty"`
	TablespacesCapped bool               `json:"tablespacesCapped,omitempty"`
	FileIOCapped      bool               `json:"fileIOCapped,omitempty"`
}

type OracleSessions struct {
	Total   int64 `json:"total"`
	Active  int64 `json:"active"`
	Waiting int64 `json:"waiting"`
}

type OracleBlocker struct {
	SessionID         int    `json:"sessionId"`
	Serial            int    `json:"serial"`
	BlockingSessionID int    `json:"blockingSessionId"`
	WaitEvent         string `json:"waitEvent"`
	WaitMS            int64  `json:"waitMs"`
}

type OracleTablespace struct {
	Name           string  `json:"name"`
	UsedBlocks     int64   `json:"usedBlocks"`
	CapacityBlocks int64   `json:"capacityBlocks"`
	UsedPercent    float64 `json:"usedPercent"`
}

type OracleFileIO struct {
	FileID        int   `json:"fileId"`
	Reads         int64 `json:"reads"`
	Writes        int64 `json:"writes"`
	ReadBlocks    int64 `json:"readBlocks"`
	WrittenBlocks int64 `json:"writtenBlocks"`
}

type OracleAdapter struct{}

var _ collectoradapter.Adapter = OracleAdapter{}

func oracleURL(target Target, password string) (string, error) {
	if !assets.ValidOracleService(target.Database) {
		return "", ErrOracleConnect
	}
	endpoint := url.URL{Scheme: "oracle", Host: net.JoinHostPort(target.Host, strconv.Itoa(target.Port)),
		Path: "/" + target.Database, User: url.UserPassword(target.Username, password)}
	params := url.Values{"SSL": {"TRUE"}, "SSL VERIFY": {"TRUE"}, "CONNECT TIMEOUT": {"4"}, "TIMEOUT": {"4"}}
	endpoint.RawQuery = params.Encode()
	return endpoint.String(), nil
}

type oracleDialer struct {
	address string
	dialed  atomic.Bool
}

func (d *oracleDialer) DialContext(ctx context.Context, protocol, address string) (net.Conn, error) {
	if protocol != "tcp" || !strings.EqualFold(d.address, address) || !d.dialed.CompareAndSwap(false, true) {
		return nil, ErrOracleConnect
	}
	return (&net.Dialer{Timeout: 4 * time.Second}).DialContext(ctx, protocol, address)
}

func oracleConnectionError(err error) error {
	var cert *tls.CertificateVerificationError
	if errors.As(err, &cert) || strings.Contains(strings.ToLower(err.Error()), "tls:") {
		return ErrOracleTLS
	}
	var server *network.OracleError
	if errors.As(err, &server) {
		switch server.ErrCode {
		case 1017, 1045, 28000, 28001:
			return ErrOracleLogin
		}
	}
	return ErrOracleConnect
}

func (OracleAdapter) Collect(ctx context.Context, target Target, password string) (collectoradapter.Snapshot, error) {
	if target.SSLMode != "require" {
		return collectoradapter.Snapshot{}, ErrOracleTLS
	}
	dsn, err := oracleURL(target, password)
	if err != nil {
		return collectoradapter.Snapshot{}, err
	}
	var verified atomic.Bool
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12, VerifyConnection: func(state tls.ConnectionState) error {
		if len(state.VerifiedChains) == 0 {
			return ErrOracleTLS
		}
		verified.Store(true)
		return nil
	}}
	if value := os.Getenv("DBSPHERE_ORACLE_CA_PEM_BASE64"); value != "" {
		pem, err := base64.StdEncoding.DecodeString(value)
		roots := x509.NewCertPool()
		if err != nil || !roots.AppendCertsFromPEM(pem) {
			return collectoradapter.Snapshot{}, ErrOracleTLS
		}
		tlsConfig.RootCAs = roots
	}
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	connector, err := goora.NewDriver().OpenConnector(dsn)
	if err != nil {
		return collectoradapter.Snapshot{}, ErrOracleConnect
	}
	oracle := connector.(*goora.OracleConnector)
	oracle.Dialer(&oracleDialer{address: net.JoinHostPort(target.Host, strconv.Itoa(target.Port))})
	oracle.WithTLSConfig(tlsConfig)
	db := sql.OpenDB(oracle)
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		return collectoradapter.Snapshot{}, oracleConnectionError(err)
	}
	defer conn.Close()
	if !verified.Load() {
		return collectoradapter.Snapshot{}, ErrOracleTLS
	}
	// The driver supports a regular BeginTx and leaves transaction mode to Oracle.
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return collectoradapter.Snapshot{}, ErrOracleReadOnly
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `SET TRANSACTION READ ONLY`); err != nil {
		return collectoradapter.Snapshot{}, ErrOracleReadOnly
	}
	return readOracle(ctx, tx)
}

const oracleSessionScope = ` FROM SYS.V_$SESSION WHERE TYPE='USER' AND CON_ID=TO_NUMBER(SYS_CONTEXT('USERENV','CON_ID'))
	AND SID<>TO_NUMBER(SYS_CONTEXT('USERENV','SID'))`

func readOracle(ctx context.Context, tx *sql.Tx) (collectoradapter.Snapshot, error) {
	var detail OracleMetrics
	err := tx.QueryRowContext(ctx, `SELECT SYS_CONTEXT('USERENV','DB_NAME'),SYS_CONTEXT('USERENV','DB_UNIQUE_NAME'),
		SYS_CONTEXT('USERENV','INSTANCE_NAME'),NVL(SYS_CONTEXT('USERENV','CON_NAME'),SYS_CONTEXT('USERENV','DB_NAME')),
		TO_NUMBER(SYS_CONTEXT('USERENV','CON_ID')),SYS_CONTEXT('USERENV','SERVICE_NAME') FROM DUAL`).
		Scan(&detail.Database, &detail.UniqueName, &detail.Instance, &detail.Container, &detail.ContainerID, &detail.Service)
	if err != nil {
		return collectoradapter.Snapshot{}, oracleConnectionError(err)
	}
	err = tx.QueryRowContext(ctx, `SELECT PRODUCT,VERSION_FULL FROM PRODUCT_COMPONENT_VERSION
		WHERE PRODUCT LIKE 'Oracle Database%' AND ROWNUM=1`).Scan(&detail.Product, &detail.Version)
	if err != nil {
		return collectoradapter.Snapshot{}, oracleConnectionError(err)
	}
	if !strings.HasPrefix(detail.Version, "19.") {
		return collectoradapter.Snapshot{}, ErrOracleVersion
	}
	signals := []collectoradapter.Signal{{Key: "server", Source: "SYS_CONTEXT / PRODUCT_COMPONENT_VERSION", Status: "ok"}}
	read := func(key, source string, query func() error) {
		signal := collectoradapter.Signal{Key: key, Source: source, Status: "ok"}
		if err := query(); err != nil {
			signal.Status, signal.Reason = "unavailable", "动态视图暂不可读取"
			var failure *network.OracleError
			if errors.As(err, &failure) && (failure.ErrCode == 942 || failure.ErrCode == 1031) {
				signal.Status, signal.Reason = "permission_denied", "请核对当前容器中的视图授权"
			}
		}
		signals = append(signals, signal)
	}
	read("sessions", "SYS.V_$SESSION", func() error {
		var sessions OracleSessions
		err := tx.QueryRowContext(ctx, `SELECT COUNT(*),COUNT(CASE WHEN STATUS='ACTIVE' THEN 1 END),
			COUNT(CASE WHEN STATE='WAITING' AND WAIT_CLASS<>'Idle' THEN 1 END)`+oracleSessionScope).
			Scan(&sessions.Total, &sessions.Active, &sessions.Waiting)
		if err == nil {
			detail.Sessions = &sessions
		}
		return err
	})
	read("lockWaits", "SYS.V_$SESSION", func() error {
		var err error
		detail.Blockers, detail.BlockersCapped, err = oracleRows(ctx, tx, `SELECT SID,SERIAL#,BLOCKING_SESSION,EVENT,TRUNC(WAIT_TIME_MICRO/1000)`+oracleSessionScope+`
			AND STATE='WAITING' AND BLOCKING_SESSION_STATUS='VALID' AND BLOCKING_INSTANCE=TO_NUMBER(SYS_CONTEXT('USERENV','INSTANCE'))
			AND BLOCKING_SESSION>0 AND EVENT LIKE 'enq: TX - %'
			ORDER BY WAIT_TIME_MICRO DESC,SID FETCH FIRST 65 ROWS ONLY`, func(rows *sql.Rows, row *OracleBlocker) error {
			return rows.Scan(&row.SessionID, &row.Serial, &row.BlockingSessionID, &row.WaitEvent, &row.WaitMS)
		})
		return err
	})
	read("tablespaces", "SYS.DBA_TABLESPACE_USAGE_METRICS / SYS.DBA_TABLESPACES", func() error {
		var err error
		detail.Tablespaces, detail.TablespacesCapped, err = oracleRows(ctx, tx, `SELECT M.TABLESPACE_NAME,M.USED_SPACE,M.TABLESPACE_SIZE,M.USED_PERCENT
			FROM SYS.DBA_TABLESPACE_USAGE_METRICS M JOIN SYS.DBA_TABLESPACES T ON T.TABLESPACE_NAME=M.TABLESPACE_NAME
			WHERE T.CONTENTS='PERMANENT' AND M.TABLESPACE_SIZE>0 AND M.USED_PERCENT IS NOT NULL
			ORDER BY M.USED_PERCENT DESC,M.TABLESPACE_NAME FETCH FIRST 65 ROWS ONLY`, func(rows *sql.Rows, row *OracleTablespace) error {
			return rows.Scan(&row.Name, &row.UsedBlocks, &row.CapacityBlocks, &row.UsedPercent)
		})
		return err
	})
	read("fileIO", "SYS.V_$FILESTAT", func() error {
		var err error
		detail.FileIO, detail.FileIOCapped, err = oracleRows(ctx, tx, `SELECT FILE#,PHYRDS,PHYWRTS,PHYBLKRD,PHYBLKWRT FROM SYS.V_$FILESTAT
			WHERE CON_ID=TO_NUMBER(SYS_CONTEXT('USERENV','CON_ID')) ORDER BY FILE# FETCH FIRST 65 ROWS ONLY`, func(rows *sql.Rows, row *OracleFileIO) error {
			return rows.Scan(&row.FileID, &row.Reads, &row.Writes, &row.ReadBlocks, &row.WrittenBlocks)
		})
		return err
	})
	report := collectoradapter.Report{Contract: collectoradapter.ContractVersion, Engine: "oracle", Product: detail.Product,
		Profile: "oracle-19c-single", Version: 190000, Role: "standalone", Signals: signals,
		Transport: collectoradapter.Transport{Encrypted: true, Verified: true, ReadOnly: true, Protocol: "Oracle Net TCPS"}}
	return collectoradapter.Snapshot{Report: report, Metrics: map[string]any{"oracle": detail, "version_num": report.Version, "role": report.Role}}, nil
}

func oracleRows[T any](ctx context.Context, tx *sql.Tx, query string, scan func(*sql.Rows, *T) error) ([]T, bool, error) {
	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	items := []T{}
	for rows.Next() {
		var item T
		if err := scan(rows, &item); err != nil {
			return nil, false, err
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	return items[:min(len(items), 64)], len(items) > 64, nil
}
