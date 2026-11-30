package collector

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

type SQLServerAvailability struct {
	Backend   string             `json:"backend,omitempty"`
	GroupID   string             `json:"groupId,omitempty"`
	Group     string             `json:"group,omitempty"`
	Role      string             `json:"role,omitempty"`
	Replicas  []SQLServerReplica `json:"replicas,omitempty"`
	Truncated bool               `json:"truncated,omitempty"`
}

type SQLServerReplica struct {
	ID              string `json:"id"`
	Server          string `json:"server"`
	Local           bool   `json:"local"`
	Role            string `json:"role"`
	CommitMode      string `json:"commitMode"`
	Synchronization string `json:"synchronization"`
	Health          string `json:"health"`
	Suspended       bool   `json:"suspended"`
	LogSendKB       *int64 `json:"logSendKb,omitempty"`
	RedoKB          *int64 `json:"redoKb,omitempty"`
}

const sqlServerAvailabilityRows = `SELECT TOP (65) CONVERT(varchar(36),g.group_id),g.name,
	CONVERT(varchar(36),r.replica_id),r.replica_server_name,CONVERT(bit,d.is_local),
	COALESCE(a.role_desc,''),r.availability_mode_desc,COALESCE(d.synchronization_state_desc,''),COALESCE(d.synchronization_health_desc,''),
	CONVERT(bit,d.is_suspended),d.log_send_queue_size,d.redo_queue_size
	FROM sys.dm_hadr_database_replica_states AS d
	JOIN sys.availability_groups AS g ON g.group_id=d.group_id
	JOIN sys.availability_replicas AS r ON r.group_id=d.group_id AND r.replica_id=d.replica_id
	LEFT JOIN sys.dm_hadr_availability_replica_states AS a ON a.group_id=d.group_id AND a.replica_id=d.replica_id
	WHERE d.group_database_id=(SELECT TOP (1) local.group_database_id FROM sys.dm_hadr_database_replica_states AS local
		WHERE local.is_local=1 AND local.database_id=DB_ID()) ORDER BY d.is_local DESC,r.replica_server_name`

func readSQLServerAvailability(ctx context.Context, conn *sql.Conn, result *SQLServerAvailability) error {
	var backend string
	if err := conn.QueryRowContext(ctx, `SELECT COALESCE(CONVERT(nvarchar(128),SERVERPROPERTY('ServerName')),'')`).Scan(&backend); err != nil {
		return err
	}
	rows, err := conn.QueryContext(ctx, sqlServerAvailabilityRows)
	if err != nil {
		return err
	}
	defer rows.Close()
	reading := SQLServerAvailability{Backend: backend}
	for rows.Next() {
		var replica SQLServerReplica
		if err := rows.Scan(&reading.GroupID, &reading.Group, &replica.ID, &replica.Server, &replica.Local,
			&replica.Role, &replica.CommitMode, &replica.Synchronization, &replica.Health, &replica.Suspended,
			&replica.LogSendKB, &replica.RedoKB); err != nil {
			return err
		}
		if replica.Local {
			reading.Role = availabilityRole(replica.Role)
		}
		reading.Replicas = append(reading.Replicas, replica)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(reading.Replicas) > sqlServerRows {
		reading.Replicas, reading.Truncated = reading.Replicas[:sqlServerRows], true
	}
	*result = reading
	return nil
}

func availabilityRole(role string) string {
	switch role {
	case "PRIMARY":
		return "primary"
	case "SECONDARY":
		return "standby"
	default:
		return "unknown"
	}
}

// ProbeSQLServerListener identifies the replica reached through a verified TLS connection.
func ProbeSQLServerListener(ctx context.Context, target Target, password string) (probe RouteProbe) {
	start := time.Now()
	probe.Source = "SQL Server availability group listener probe"
	defer func() {
		probe.ObservedAt = time.Now().UTC()
		probe.DurationMS = time.Since(start).Milliseconds()
	}()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	db, err := sqlServerDB(target, password)
	if err != nil {
		probe.Status = "configuration_error"
		return
	}
	defer db.Close()
	var role, groupID string
	err = db.QueryRowContext(ctx, `SELECT COALESCE(CONVERT(nvarchar(128),SERVERPROPERTY('ServerName')),''),DB_NAME(),
		COALESCE((SELECT TOP (1) CONVERT(varchar(36),group_id) FROM sys.availability_databases_cluster WHERE database_name=DB_NAME()),''),
		CASE sys.fn_hadr_is_primary_replica(DB_NAME()) WHEN 1 THEN 'PRIMARY' WHEN 0 THEN 'SECONDARY' ELSE '' END`).
		Scan(&probe.Backend, &probe.Database, &groupID, &role)
	if err != nil {
		if errors.Is(sqlServerError(err), ErrSQLServerConnect) {
			probe.Status, _ = routeProbeError(err)
		} else {
			probe.Status = "sqlserver_rejected"
		}
		return
	}
	probe.Status, probe.Role, probe.GroupID = "ok", availabilityRole(role), groupID
	if probe.Backend == "" || probe.Role == "unknown" || groupID == "" {
		probe.Status = "backend_unknown"
	}
	return
}
