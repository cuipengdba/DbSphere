package store

import (
	"context"
	"encoding/json"
	"net/url"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
)

func TestHAHistorySeparatesRouteControlAndReplay(t *testing.T) {
	var measurements map[string]any
	err := json.Unmarshal([]byte(`{
		"role":"standby", "postgresEndpoint":{"address":"127.0.0.1","port":5432},
		"k8s":{"cloudNativePG":{"uid":"cluster","currentPrimary":"pg-1","databaseObservation":{"operatorRole":"primary","status":"mismatch"}}},
		"routing":{"entry":"pg-rw:5432","status":"ok","probe":{"backend":"127.0.0.2:5432","role":"primary"}},
		"diagnostics":{"walPosition":{"data":{"position":"0/123","localReplayGapBytes":0,"replayPaused":true}}}
	}`), &measurements)
	if err != nil {
		t.Fatal(err)
	}
	at := time.Now()
	point := haHistoryPoint("k8s", sampleObservation{At: at, Status: "ok", Metrics: measurements})
	if point.Role != "standby" || point.EntryRole != "primary" || point.Control != "pg-1" || !point.Conflict || point.ReplayState != "paused" {
		t.Fatalf("independent HA observations: %+v", point)
	}
	after := point
	after.At = at.Add(time.Second)
	after.Backend = "127.0.0.1:5432"
	if got := haChanges(point, after); !slices.Equal(got, []string{"route"}) {
		t.Fatalf("route transition: %v", got)
	}
	after.At = at.Add(20 * time.Minute)
	if got := haChanges(point, after); !slices.Equal(got, []string{"gap"}) {
		t.Fatalf("observations across gap: %v", got)
	}
}

func TestHAHistoryNativeReplayRequiresObservedUpstream(t *testing.T) {
	for _, fixture := range []struct{ engine, unit, state string }{
		{assets.RuntimeDM8, "lsn", "VALID"},
		{assets.RuntimeKingbase, "bytes", "streaming"},
	} {
		t.Run(fixture.engine, func(t *testing.T) {
			details := map[string]any{"node": "replica-1", "role": "standby", "unit": fixture.unit,
				"replayed": "0/1000", "replayGap": float64(0)}
			sample := sampleObservation{Status: "ok", Metrics: map[string]any{fixture.engine: map[string]any{"ha": details}}}
			if point := haHistoryPoint(fixture.engine, sample); point.ReplayState != "" || point.Entry != "" {
				t.Fatalf("unverified upstream or route: %+v", point)
			}
			details["peers"] = []any{map[string]any{"kind": "upstream", "state": fixture.state}}
			if point := haHistoryPoint(fixture.engine, sample); point.ReplayState != "caught_up" || point.ReplayUnit != fixture.unit {
				t.Fatalf("native replay evidence: %+v", point)
			}
		})
	}
}

func TestHAHistoryPostgresReadEntryAndSyncEvidence(t *testing.T) {
	var metrics map[string]any
	err := json.Unmarshal([]byte(`{
		"role":"primary", "postgresEndpoint":{"address":"127.0.0.1","port":5432},
		"routing":{"entry":"pg-rw:5432","status":"ok","readEntry":"pg-ro:5432","readStatus":"ok",
			"readProbe":{"backend":"127.0.0.2:5432","role":"standby"}},
		"diagnostics":{
			"synchronousReplication":{"status":"ok","data":{"standbyNames":"ANY 1 (pg2,pg3)"}},
			"replicationLinks":{"status":"ok","data":{"total":2,"links":[
				{"syncState":"quorum","state":"streaming","replayGapBytes":100},
				{"syncState":"async","state":"streaming","replayGapBytes":0}]}}
		},
		"pgbouncer":{"status":"ok","pools":[{"clientWaiting":2}]}
	}`), &metrics)
	if err != nil {
		t.Fatal(err)
	}
	at := time.Now()
	sample := sampleObservation{At: at, Status: "ok", Metrics: metrics}
	before := haHistoryPoint("linux", sample)
	if before.ReadBackend != "127.0.0.2:5432" || before.ReadRole != "standby" || before.SyncPolicy == nil ||
		before.SyncPeers == nil || *before.SyncPeers != 1 || before.PoolWaiting == nil || *before.PoolWaiting != 2 {
		t.Fatalf("missing HA evidence: %+v", before)
	}
	route := object(metrics["routing"])
	object(route["readProbe"])["backend"] = "127.0.0.3:5432"
	replication := object(object(object(metrics["diagnostics"])["replicationLinks"])["data"])
	replication["total"] = float64(3)
	metrics["pgbouncer"] = map[string]any{"status": "error"}
	sample.At = at.Add(time.Minute)
	after := haHistoryPoint("linux", sample)
	if after.SyncPeers != nil || after.PoolWaiting != nil {
		t.Fatalf("missing observations presented as known: %+v", after)
	}
	if got := haChanges(before, after); !slices.Equal(got, []string{"read_route", "pooler"}) {
		t.Fatalf("HA transitions: %v", got)
	}
}

func TestHAHistoryPostgresReadEntrySameEventPG18(t *testing.T) {
	dsn := os.Getenv("DBSPHERE_TEST_PG18_URL")
	if dsn == "" {
		t.Skip("PostgreSQL 18 monitoring store is required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	store, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	created, err := store.CreateAsset(ctx, assets.Input{Name: "PostgreSQL standby route history", Host: "127.0.0.1", Port: 5432,
		Database: "test", Username: "monitor", SSLMode: "disable", Runtime: "linux"}, []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatal(err)
	}
	var asset struct{ ID string }
	if err := json.Unmarshal(created, &asset); err != nil || asset.ID == "" {
		t.Fatalf("decode asset: %v", err)
	}
	defer store.DeleteAsset(ctx, asset.ID)
	start := time.Now().UTC().Add(-time.Minute)
	record := func(offset time.Duration, endpoint, status, role, database string) string {
		t.Helper()
		route := map[string]any{"kind": "haproxy", "entry": "primary:5432", "status": "ok"}
		addReadRoute(route, RoutingSettings{ReadEntry: endpoint}, collector.RouteProbe{Status: status, Role: role,
			Database: database, Backend: "127.0.0.2:5432"}, "test", nil)
		result, err := store.recordCheckAt(ctx, asset.ID, map[string]any{"role": "primary", "routing": route,
			"collector": map[string]any{"pgStatus": "ok"}}, "", "", start.Add(offset))
		if err != nil {
			t.Fatal(err)
		}
		return result.SampleID
	}
	fault := record(time.Second, "original:5432", "ok", "standby", "different")
	missing := record(2*time.Second, "original:5432", "postgres_rejected", "", "")
	other := record(3*time.Second, "changed:5432", "ok", "standby", "test")
	recovered := record(4*time.Second, "original:5432", "ok", "standby", "test")
	params := url.Values{"from": {start.Format(time.RFC3339Nano)}, "to": {start.Add(time.Minute).Format(time.RFC3339Nano)}}
	result, err := store.haHistory(ctx, asset.ID, params)
	if err != nil {
		t.Fatal(err)
	}
	points := result.(map[string]any)["samples"].([]haPoint)
	if len(points) != 4 || points[0].ID != recovered || points[1].ID != other || points[2].ID != missing ||
		points[3].ID != fault || points[3].ReadStatus != "misrouted" ||
		string(points[1].Events) != "[]" || string(points[2].Events) != "[]" {
		t.Fatalf("unexpected read entry history: %+v", points)
	}
	var opened, closed []struct{ ID, Phase, Status string }
	if err := json.Unmarshal(points[3].Events, &opened); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(points[0].Events, &closed); err != nil {
		t.Fatal(err)
	}
	if len(opened) != 1 || len(closed) != 1 || opened[0].ID != closed[0].ID ||
		closed[0].Phase != "recovery" || closed[0].Status != "resolved" {
		t.Fatalf("original read entry incident did not preserve its recovery sample: opened=%+v closed=%+v", opened, closed)
	}
}

func TestHAHistoryExactMySQLRouteEvidence(t *testing.T) {
	dsn := os.Getenv("DBSPHERE_TEST_PG18_URL")
	if dsn == "" {
		t.Skip("PostgreSQL 18 monitoring store is required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	store, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	created, err := store.CreateAsset(ctx, assets.Input{Name: "MySQL writer history fixture", Host: "127.0.0.1", Port: 3306,
		Database: "test", Username: "monitor", SSLMode: "disable", Runtime: assets.RuntimeMySQL}, []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatal(err)
	}
	var asset struct{ ID string }
	if err := json.Unmarshal(created, &asset); err != nil || asset.ID == "" {
		t.Fatalf("decode asset: %v", err)
	}
	defer store.DeleteAsset(ctx, asset.ID)
	start := time.Now().UTC().Add(-time.Minute)
	record := func(offset time.Duration, entry, status string) string {
		t.Helper()
		reading, err := store.recordCheckAt(ctx, asset.ID, map[string]any{
			"mysql": map[string]any{"serverUuid": "replica", "serverReadOnly": true,
				"replication": []map[string]any{{"receivedApplied": true, "receiver": "ON", "applier": "ON"}}},
			"routing": map[string]any{"status": status, "entry": entry, "matchDirect": false},
		}, "", "", start.Add(offset))
		if err != nil {
			t.Fatal(err)
		}
		return reading.SampleID
	}
	bad := record(time.Second, "original:3306", "misrouted")
	unrelated := record(2*time.Second, "another:3306", "ok")
	fixed := record(3*time.Second, "original:3306", "ok")
	params := url.Values{"from": {start.Format(time.RFC3339Nano)}, "to": {start.Add(time.Minute).Format(time.RFC3339Nano)}}
	value, err := store.haHistory(ctx, asset.ID, params)
	if err != nil {
		t.Fatal(err)
	}
	points := value.(map[string]any)["samples"].([]haPoint)
	if len(points) != 3 || points[0].ID != fixed || points[1].ID != unrelated || points[2].ID != bad || string(points[1].Events) != "[]" {
		t.Fatalf("unexpected samples: %+v", points)
	}
	var opened, recovered []struct{ ID, Phase, Status string }
	if err := json.Unmarshal(points[0].Events, &recovered); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(points[2].Events, &opened); err != nil {
		t.Fatal(err)
	}
	if len(opened) != 1 || len(recovered) != 1 || opened[0].ID != recovered[0].ID || recovered[0].Phase != "recovery" || recovered[0].Status != "resolved" {
		t.Fatalf("recovery evidence: opened=%+v recovered=%+v", opened, recovered)
	}
	params.Set("event", "00000000-0000-4000-8000-000000000003")
	value, err = store.haHistory(ctx, asset.ID, params)
	if err != nil || len(value.(map[string]any)["samples"].([]haPoint)) != 0 {
		t.Fatalf("unknown incident scope: %v %v", value, err)
	}
}

func TestHAHistoryMySQLGTIDRequiresOriginalSourceForRecoveryPG18(t *testing.T) {
	dsn := os.Getenv("DBSPHERE_TEST_PG18_URL")
	if dsn == "" {
		t.Skip("PostgreSQL 18 monitoring store is required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	store, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	created, err := store.CreateAsset(ctx, assets.Input{Name: "MySQL GTID catch-up", Host: "127.0.0.1", Port: 3306,
		Database: "test", Username: "monitor", SSLMode: "disable", Runtime: assets.RuntimeMySQL}, []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatal(err)
	}
	var asset struct{ ID string }
	if err := json.Unmarshal(created, &asset); err != nil || asset.ID == "" {
		t.Fatalf("decode asset: %v", err)
	}
	defer store.DeleteAsset(ctx, asset.ID)
	at := time.Now().UTC().Add(-6*time.Minute)
	pending, applied := false, true
	report := collectoradapter.Report{Engine: assets.RuntimeMySQL, Signals: []collectoradapter.Signal{
		{Key: "replication", Status: "ok", Source: "Performance Schema"},
		{Key: "replicaWorkers", Status: "ok", Source: "Performance Schema"},
	}}
	record := func(offset time.Duration, source string, progress *bool) string {
		t.Helper()
		data := collector.MySQLMetrics{ServerUUID: "receiver", GTIDMode: "ON", Replication: []collector.MySQLReplicationChannel{
			{Name: "incoming", SourceUUID: source, Receiver: "ON", Applier: "ON", ReceivedApplied: progress},
		}}
		result, err := store.recordCheckAt(ctx, asset.ID, map[string]any{"mysql": data, "adapter": report}, "", "", at.Add(offset))
		if err != nil {
			t.Fatal(err)
		}
		return result.SampleID
	}
	baseline := record(time.Second, "source", &pending)
	fault := record(40*time.Second, "source", &pending)
	other := record(80*time.Second, "replacement", &applied)
	missing := record(120*time.Second, "source", nil)
	recovered := record(160*time.Second, "source", &applied)
	params := url.Values{"from": {at.Format(time.RFC3339Nano)}, "to": {at.Add(5*time.Minute).Format(time.RFC3339Nano)}}
	reading, err := store.haHistory(ctx, asset.ID, params)
	if err != nil {
		t.Fatal(err)
	}
	points := reading.(map[string]any)["samples"].([]haPoint)
	if len(points) != 5 || points[0].ID != recovered || points[1].ID != missing || points[2].ID != other ||
		points[3].ID != fault || points[4].ID != baseline || points[0].ReplayState != "caught_up" ||
		points[3].ReplayState != "lagging" || string(points[1].Events) != "[]" || string(points[2].Events) != "[]" {
		t.Fatalf("GTID observations: %+v", points)
	}
	var opened, closed []struct{ ID, Phase, Status string }
	if err := json.Unmarshal(points[3].Events, &opened); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(points[0].Events, &closed); err != nil {
		t.Fatal(err)
	}
	if len(opened) != 1 || len(closed) != 1 || opened[0].ID != closed[0].ID ||
		closed[0].Phase != "recovery" || closed[0].Status != "resolved" {
		t.Fatalf("same-channel GTID recovery: opened=%+v closed=%+v", opened, closed)
	}
}
