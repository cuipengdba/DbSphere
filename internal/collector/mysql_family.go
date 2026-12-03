package collector

import (
	"context"
	"database/sql"
	"regexp"
	"strconv"
	"strings"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
)

var mariaDBVersion = regexp.MustCompile(`^11\.4\.(\d+)(?:[-+]|$)`)
var greatSQLVersion = regexp.MustCompile(`^8\.0\.(\d+)(?:[-+]|$)`)
var tidbVersion = regexp.MustCompile(`^(?:(?:5\.7\.25|8\.0\.11)-)?TiDB-v?8\.5\.(\d+)(?:[-+].*)?$`)

func mysqlFamilyIdentity(runtime, version, comment string) (collectoradapter.Report, error) {
	identity := strings.ToLower(version + " " + comment)
	engine, product, profile := assets.RuntimeMySQL, "MySQL", "mysql-8.4"
	pattern, base, mismatch := mysql84Version, 80400, ErrMySQLVersion
	identified := strings.Contains(strings.ToLower(comment), "mysql") && !strings.Contains(identity, "greatsql") && !strings.Contains(identity, "mariadb")
	switch runtime {
	case assets.RuntimeMariaDB:
		engine, product, profile = runtime, "MariaDB", "mariadb-11.4"
		pattern, base, mismatch = mariaDBVersion, 110400, ErrMariaDBVersion
		identified = strings.Contains(identity, "mariadb")
	case assets.RuntimeGreatSQL:
		engine, product, profile = runtime, "GreatSQL", "greatsql-8.0"
		pattern, base, mismatch = greatSQLVersion, 80000, ErrGreatSQLVersion
		identified = strings.Contains(identity, "greatsql")
	case assets.RuntimeTiDB:
		engine, product, profile = runtime, "TiDB", "tidb-8.5"
		pattern, base, mismatch = tidbVersion, 80500, ErrTiDBVersion
		identified = strings.Contains(identity, "tidb")
	}
	parts := pattern.FindStringSubmatch(version)
	if !identified || len(parts) != 2 {
		return collectoradapter.Report{}, mismatch
	}
	patch, err := strconv.Atoi(parts[1])
	if err != nil || patch > 99 {
		return collectoradapter.Report{}, mismatch
	}
	return collectoradapter.Report{Contract: collectoradapter.ContractVersion, Engine: engine, Product: product,
		Profile: profile, Version: base + patch}, nil
}

func setMySQLFamilyTransport(ctx context.Context, conn *sql.Conn, target Target, report *collectoradapter.Report, txReadOnly, serverReadOnly bool) error {
	if !txReadOnly {
		return ErrMySQLReadOnly
	}
	report.Role, report.Transport.ReadOnly = "writable", true
	if serverReadOnly {
		report.Role = "read_only"
	}
	if target.SSLMode == "require" {
		report.Transport.Encrypted, report.Transport.Verified = true, true
		var name string
		_ = conn.QueryRowContext(ctx, `SHOW SESSION STATUS LIKE 'Ssl_version'`).Scan(&name, &report.Transport.Protocol)
	}
	return nil
}

type GreatSQLGroupMember struct {
	ID      string `json:"id"`
	Host    string `json:"host"`
	Port    int    `json:"port"`
	State   string `json:"state"`
	Role    string `json:"role"`
	Version string `json:"version"`
}

func collectGreatSQLGroup(ctx context.Context, conn *sql.Conn, enabled bool, details *MySQLMetrics, role *string) collectoradapter.Signal {
	signal := collectoradapter.Signal{Key: "groupReplication", Source: "performance_schema.replication_group_members"}
	if !enabled {
		signal.Status, signal.Reason = "not_configured", "Performance Schema is disabled"
		return signal
	}
	members, err := readMySQLRows(ctx, conn, `SELECT MEMBER_ID, MEMBER_HOST, MEMBER_PORT, MEMBER_STATE, MEMBER_ROLE, MEMBER_VERSION
		FROM performance_schema.replication_group_members WHERE MEMBER_ID<>'' ORDER BY MEMBER_ID LIMIT 21`,
		func(row *sql.Rows, member *GreatSQLGroupMember) error {
			return row.Scan(&member.ID, &member.Host, &member.Port, &member.State, &member.Role, &member.Version)
		})
	signal = mysqlSignalStatus(signal, err)
	if err != nil || len(members) == 0 {
		if err == nil {
			signal.Status, signal.Reason = "not_configured", "No active group membership was returned"
		}
		return signal
	}
	if len(members) > 20 {
		members, details.GroupTruncated = members[:20], true
		signal.Status, signal.Reason = "partial", "Member list is capped at 20"
	}
	details.GroupMembers = members
	_ = conn.QueryRowContext(ctx, `SELECT @@global.group_replication_group_name`).Scan(&details.GroupID)
	for _, member := range members {
		if member.ID == details.ServerUUID && member.State == "ONLINE" {
			switch member.Role {
			case "PRIMARY":
				*role = "primary"
			case "SECONDARY":
				*role = "secondary"
			}
		}
	}
	return signal
}
