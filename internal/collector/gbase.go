package collector

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"github.com/go-sql-driver/mysql"
)

var (
	ErrGBaseVersion = errors.New("GBase 8a MPP Cluster 9.5.3 is required")
	ErrGBaseIdentity = errors.New("GBase could not verify the selected database")
	gbaseVersion = regexp.MustCompile(`^(?:GBase(?: 8a)?[- ])?9\.5\.3(?:\.[0-9]+){0,4}(?:[- ][A-Za-z0-9.+_-]+)?$`)
)

const gbaseNodeLimit = 64

type GBaseAdapter struct{}

type GBaseMetrics struct {
	Version    string         `json:"version"`
	Database   string         `json:"database"`
	Nodes      []GBaseNode    `json:"nodes"`
	NodesCapped bool          `json:"nodesCapped,omitempty"`
	Sessions   *GBaseSessions `json:"sessions"`
	Capacity   *GBaseCapacity `json:"capacity"`
}

type GBaseNode struct {
	ID        string `json:"id"`
	Address   string `json:"address"`
	Name      string `json:"name"`
	State     string `json:"state"`
	DataState string `json:"dataState"`
}

type GBaseSessions struct {
	Visible int64 `json:"visible"`
	Active  int64 `json:"active"`
}

type GBaseCapacity struct {
	SegmentRows int64 `json:"segmentRows"`
	DataBytes   int64 `json:"dataBytes"`
}

func (GBaseAdapter) Collect(ctx context.Context, target Target, password string) (collectoradapter.Snapshot, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	config := readOnlyMySQLConfig(target, password)
	config.DBName, config.Params = target.Database, nil
	connector, err := mysql.NewConnector(config)
	if err != nil {
		return collectoradapter.Snapshot{}, err
	}
	db := sql.OpenDB(connector)
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		var remote *mysql.MySQLError
		if errors.As(err, &remote) && (gbasePermissionError(err) || remote.Number == 1049) {
			err = errAnalyticsPermission
		} else if errors.Is(err, mysql.ErrNoTLS) {
			err = ErrGBaseIdentity
		}
		return collectoradapter.Snapshot{}, err
	}
	defer conn.Close()
	var detail GBaseMetrics
	err = conn.QueryRowContext(ctx, "SELECT VERSION(), DATABASE()").Scan(&detail.Version, &detail.Database)
	if err != nil || detail.Database != target.Database {
		return collectoradapter.Snapshot{}, ErrGBaseIdentity
	}
	if !gbaseVersion.MatchString(detail.Version) {
		return collectoradapter.Snapshot{}, ErrGBaseVersion
	}
	report := collectoradapter.Report{
		Contract: collectoradapter.ContractVersion, Engine: assets.RuntimeGBase, Product: "GBase 8a MPP Cluster", Profile: "gbase-8a-v9", Version: 90503, Role: "coordinator",
		Transport: collectoradapter.Transport{ReadOnly: true, Encrypted: target.SSLMode == "require", Verified: target.SSLMode == "require"},
		Signals: []collectoradapter.Signal{{Key: "server", Source: "VERSION / DATABASE", Status: "ok"}},
	}
	// The monitoring account owns the authorization boundary. All statements are
	// fixed observations and the process list only returns aggregate counts.
	detail.Nodes, detail.NodesCapped, err = readGBaseNodes(ctx, conn)
	report.Signals = append(report.Signals, gbaseSignal("gbaseNodes", "SHOW NODES", err))
	var sessions GBaseSessions
	err = conn.QueryRowContext(ctx, `SELECT COUNT(*),COALESCE(SUM(CASE WHEN LOWER(COMMAND)<>'sleep' THEN 1 ELSE 0 END),0)
		FROM information_schema.PROCESSLIST WHERE ID<>CONNECTION_ID()`).Scan(&sessions.Visible, &sessions.Active)
	if err == nil {
		detail.Sessions = &sessions
	}
	report.Signals = append(report.Signals, gbaseSignal("gbaseSessions", "information_schema.PROCESSLIST", err))
	var capacity GBaseCapacity
	err = conn.QueryRowContext(ctx, `SELECT COUNT(*),COALESCE(SUM(TABLE_DATA_SIZE),0)
		FROM information_schema.CLUSTER_TABLE_SEGMENTS WHERE TABLE_SCHEMA=DATABASE()`).Scan(&capacity.SegmentRows, &capacity.DataBytes)
	if err == nil {
		detail.Capacity = &capacity
	}
	report.Signals = append(report.Signals, gbaseSignal("gbaseCapacity", "information_schema.CLUSTER_TABLE_SEGMENTS", err))
	return collectoradapter.Snapshot{
		Report: report,
		Metrics: map[string]any{assets.RuntimeGBase: detail, "version_num": report.Version, "role": report.Role},
	}, nil
}

func readGBaseNodes(ctx context.Context, conn *sql.Conn) ([]GBaseNode, bool, error) {
	rows, err := conn.QueryContext(ctx, "SHOW NODES")
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	nodes := make([]GBaseNode, 0)
	for rows.Next() {
		if len(nodes) == gbaseNodeLimit {
			return nodes, true, rows.Close()
		}
		var node GBaseNode
		var primary, duplicate sql.NullString
		if err := rows.Scan(&node.ID, &node.Address, &node.Name, &primary, &duplicate, &node.State, &node.DataState); err != nil {
			return nil, false, err
		}
		node.State = strings.ToLower(node.State)
		nodes = append(nodes, node)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	if len(nodes) == 0 {
		return nil, false, sql.ErrNoRows
	}
	return nodes, false, nil
}

func gbaseSignal(key, source string, err error) collectoradapter.Signal {
	signal := collectoradapter.Signal{Key: key, Source: source, Status: "ok"}
	switch {
	case gbasePermissionError(err):
		signal.Status, signal.Reason = "limited_permissions", "GBase rejected the monitoring query"
	case errors.Is(err, sql.ErrNoRows):
		signal.Status, signal.Reason = "unavailable", "GBase returned no observations"
	case err != nil:
		signal.Status, signal.Reason = "unavailable", "GBase query failed"
	}
	return signal
}

func gbasePermissionError(err error) bool {
	var remote *mysql.MySQLError
	return errors.As(err, &remote) && (remote.Number == 1044 || remote.Number == 1045 || remote.Number == 1142 || remote.Number == 1227)
}
