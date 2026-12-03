package collector

import (
	"context"
	"database/sql"
	"strconv"
	"strings"
)

type MySQLSemiSync struct {
	Status        string  `json:"status"`
	SourceEnabled *bool   `json:"sourceEnabled,omitempty"`
	SourceActive  *bool   `json:"sourceActive,omitempty"`
	ReplicaActive *bool   `json:"replicaActive,omitempty"`
	Acknowledgers *uint64 `json:"acknowledgers,omitempty"`
	Fallbacks     *uint64 `json:"fallbacks,omitempty"`
}

func collectMySQLSemiSync(ctx context.Context, conn *sql.Conn) *MySQLSemiSync {
	observation := &MySQLSemiSync{Status: "unavailable"}
	type setting struct{ name, value string }
	scan := func(row *sql.Rows, result *setting) error { return row.Scan(&result.name, &result.value) }
	status, err := readMySQLRows(ctx, conn, `SHOW GLOBAL STATUS WHERE Variable_name IN
		('Rpl_semi_sync_source_status','Rpl_semi_sync_master_status',
		'Rpl_semi_sync_replica_status','Rpl_semi_sync_slave_status','Rpl_semi_sync_source_clients',
		'Rpl_semi_sync_master_clients','Rpl_semi_sync_source_no_times','Rpl_semi_sync_master_no_times')`, scan)
	if err != nil {
		return observation
	}
	if len(status) == 0 {
		observation.Status = "not_configured"
		return observation
	}
	values := make(map[string]string, len(status)+2)
	for _, variable := range status {
		values[strings.ToLower(variable.name)] = variable.value
	}
	settings, _ := readMySQLRows(ctx, conn, `SHOW GLOBAL VARIABLES WHERE Variable_name IN
		('rpl_semi_sync_source_enabled','rpl_semi_sync_master_enabled')`, scan)
	for _, variable := range settings {
		values[strings.ToLower(variable.name)] = variable.value
	}
	value := func(modern, legacy string) string {
		if result, ok := values["rpl_semi_sync_"+modern]; ok {
			return result
		}
		return values["rpl_semi_sync_"+legacy]
	}
	flag := func(modern, legacy string) *bool {
		switch strings.ToUpper(value(modern, legacy)) {
		case "ON", "1":
			active := true
			return &active
		case "OFF", "0":
			active := false
			return &active
		}
		return nil
	}
	count := func(modern, legacy string) *uint64 {
		if count, err := strconv.ParseUint(value(modern, legacy), 10, 64); err == nil {
			return &count
		}
		return nil
	}
	observation.Status = "ok"
	observation.SourceEnabled = flag("source_enabled", "master_enabled")
	observation.SourceActive = flag("source_status", "master_status")
	observation.ReplicaActive = flag("replica_status", "slave_status")
	observation.Acknowledgers = count("source_clients", "master_clients")
	observation.Fallbacks = count("source_no_times", "master_no_times")
	return observation
}
