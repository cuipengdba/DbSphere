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

func TestOceanBaseEventRecoveryRequiresDistinctWindowAndSameTenant(t *testing.T) {
	dsn := os.Getenv("DBSPHERE_TEST_PG18_URL")
	if dsn == "" {
		t.Skip("PostgreSQL 18 monitoring store is required")
	}
	ctx := context.Background()
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	// OceanBase records request timestamps at microsecond precision.
	base := time.Now().UTC().Truncate(time.Microsecond).Add(-10 * time.Minute)
	makeAsset := func(tenant string) string {
		t.Helper()
		raw, err := s.CreateAsset(ctx, assets.Input{Name: "OceanBase " + tenant, Host: "127.0.0.1", Port: 2881,
			Runtime: assets.RuntimeOceanBase, Database: "qa", Username: "monitor@" + tenant, SSLMode: "disable"},
			[]byte("01234567890123456789012345678901"))
		if err != nil {
			t.Fatal(err)
		}
		var asset struct{ ID string }
		if err := json.Unmarshal(raw, &asset); err != nil || asset.ID == "" {
			t.Fatalf("decode OceanBase fixture asset: %v", err)
		}
		t.Cleanup(func() {
			if _, err := s.DeleteAsset(ctx, asset.ID); err != nil {
				t.Error(err)
			}
		})
		return asset.ID
	}
	qaone, qatwo := makeAsset("qaone"), makeAsset("qatwo")
	var offset int
	collect := func(asset string, detail collector.OceanBaseMetrics, signal string) string {
		t.Helper()
		offset++
		metrics := map[string]any{"oceanbase": detail, "adapter": collectoradapter.Report{
			Engine: assets.RuntimeOceanBase, Signals: []collectoradapter.Signal{
				{Key: "oceanbaseRequests", Source: "oceanbase.GV$OB_SQL_AUDIT", Status: signal},
			},
		}}
		point, err := s.recordCheckAt(ctx, asset, metrics, "", "", base.Add(time.Duration(offset)*time.Second))
		if err != nil {
			t.Fatal(err)
		}
		return point.SampleID
	}
	end := base.Add(-3 * time.Minute)
	one := collector.OceanBaseMetrics{Tenant: "qaone", TenantID: 1002, Cluster: "qa", ClusterID: "11"}
	observed := func(from, to time.Time, count, slow int, peak int64, capped bool) collector.OceanBaseMetrics {
		detail := one
		detail.Requests = &collector.OceanBaseRequests{From: from, To: to, Observed: count, Slow: slow, PeakMicros: peak, Capped: capped}
		return detail
	}
	trigger := collect(qaone, observed(end.Add(-time.Minute), end, 10, 1, 1_100_000, false), "ok")
	clean := observed(end, end.Add(time.Minute), 2, 0, 100_000, false)
	other := clean
	other.TenantID, other.Tenant = 1004, "qatwo"
	two := collect(qatwo, other, "ok")
	collect(qaone, other, "ok")
	differentCluster := clean
	differentCluster.ClusterID = "12"
	collect(qaone, differentCluster, "ok")
	unverifiedCluster := clean
	unverifiedCluster.Cluster = ""
	collect(qaone, unverifiedCluster, "ok")
	collect(qaone, clean, "unavailable")
	collect(qaone, one, "ok")
	collect(qaone, observed(end, end.Add(time.Minute), 0, 0, 0, false), "ok")
	collect(qaone, observed(end, end.Add(time.Minute), 256, 0, 100_000, true), "ok")
	collect(qaone, observed(end.Add(-time.Second), end.Add(59*time.Second), 2, 0, 100_000, false), "ok")
	collect(qaone, observed(end, end.Add(time.Minute), 2, 0, 700_000, false), "ok")
	recovery := collect(qaone, clean, "ok")

	type link struct{ ID, Phase, Status string }
	linksFor := func(asset string) map[string][]link {
		t.Helper()
		result, err := s.ReadAssetSection(ctx, asset, "engine-diagnosis", url.Values{
			"from": {base.Format(time.RFC3339Nano)}, "to": {base.Add(time.Minute).Format(time.RFC3339Nano)},
		})
		if err != nil {
			t.Fatal(err)
		}
		links := map[string][]link{}
		for _, raw := range result.(map[string]any)["samples"].([]json.RawMessage) {
			var row struct {
				SampleID string
				Events   []link
			}
			if err := json.Unmarshal(raw, &row); err != nil {
				t.Fatal(err)
			}
			if len(row.Events) != 0 {
				links[row.SampleID] = row.Events
			}
		}
		return links
	}
	links := linksFor(qaone)
	if len(links) != 2 || len(links[trigger]) != 1 || len(links[recovery]) != 1 ||
		links[trigger][0].Phase != "trigger" || links[recovery][0].Phase != "recovery" ||
		links[trigger][0].ID != links[recovery][0].ID || links[recovery][0].Status != "resolved" {
		t.Fatalf("unexpected OceanBase evidence links: %+v", links)
	}
	if otherLinks := linksFor(qatwo); len(otherLinks) != 0 {
		t.Fatalf("other tenant %s has unexpected event links: %+v", two, otherLinks)
	}
}
