package store

import (
	"context"
	"encoding/json"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/internal/collector"
	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
)

func TestOracleEventRecoveryRequiresObservedSignals(t *testing.T) {
	dsn := os.Getenv("DBSPHERE_TEST_PG18_URL")
	if dsn == "" {
		t.Skip("PostgreSQL 18 monitoring store is required")
	}
	ctx := context.Background()
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	record, err := s.CreateAsset(ctx, assets.Input{Name: "Oracle diagnosis fixture", Host: "127.0.0.1", Port: 2484,
		Runtime: assets.RuntimeOracle, Database: "qa_pdb", Username: "qa_monitor", SSLMode: "require"}, []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatal(err)
	}
	var asset struct{ ID string }
	if err := json.Unmarshal(record, &asset); err != nil || asset.ID == "" {
		t.Fatalf("decode fixture asset: %v", err)
	}
	defer s.DeleteAsset(ctx, asset.ID)
	start := time.Now().UTC().Add(-5 * time.Minute)
	collect := func(second int, state string, waits []collector.OracleBlocker, used float64, capped bool) string {
		t.Helper()
		metrics := map[string]any{
			"oracle": collector.OracleMetrics{Version: "19.3.0.0.0", Container: "QA_PDB", ContainerID: 3,
				Blockers: waits, Tablespaces: []collector.OracleTablespace{{Name: "QA", UsedPercent: used}}, TablespacesCapped: capped},
			"adapter": collectoradapter.Report{Engine: "oracle", Signals: []collectoradapter.Signal{
				{Key: "lockWaits", Source: "SYS.V_$SESSION", Status: state},
				{Key: "tablespaces", Source: "SYS.DBA_TABLESPACE_USAGE_METRICS", Status: state},
			}},
		}
		point, err := s.recordCheckAt(ctx, asset.ID, metrics, "", "", start.Add(time.Duration(second)*time.Second))
		if err != nil {
			t.Fatal(err)
		}
		return point.SampleID
	}
	trigger := collect(1, "ok", []collector.OracleBlocker{{SessionID: 5, BlockingSessionID: 10}}, 93, false)
	missing := collect(2, "permission_denied", nil, 0, false)
	waiting := collect(3, "ok", nil, 88, false)
	capped := collect(4, "ok", nil, 20, true)
	recovery := collect(5, "ok", []collector.OracleBlocker{}, 80, false)
	result, err := s.ReadAssetSection(ctx, asset.ID, "engine-diagnosis", url.Values{
		"from": {start.Format(time.RFC3339Nano)}, "to": {start.Add(time.Minute).Format(time.RFC3339Nano)},
	})
	if err != nil {
		t.Fatal(err)
	}
	type link struct{ ID, Phase string }
	links := map[string][]link{}
	for _, raw := range result.(map[string]any)["samples"].([]json.RawMessage) {
		var row struct {
			SampleID string
			Events   []link
		}
		if err := json.Unmarshal(raw, &row); err != nil {
			t.Fatal(err)
		}
		links[row.SampleID] = row.Events
	}
	if len(links[trigger]) != 2 || len(links[missing]) != 0 || len(links[waiting]) != 0 || len(links[capped]) != 0 || len(links[recovery]) != 2 {
		t.Fatalf("unexpected evidence links: %+v", links)
	}
	triggered := map[string]bool{}
	for _, ref := range links[trigger] {
		triggered[ref.ID] = ref.Phase == "trigger"
	}
	for _, ref := range links[recovery] {
		if !triggered[ref.ID] || ref.Phase != "recovery" {
			t.Fatalf("recovery points to another event: %+v", links)
		}
	}
}
