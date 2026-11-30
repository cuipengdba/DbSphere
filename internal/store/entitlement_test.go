package store

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/internal/entitlement"
)

func TestEntitlementUsageExpansionAndRenewalPG18(t *testing.T) {
	dsn := os.Getenv("DBSPHERE_TEST_ENTITLEMENT_URL")
	if dsn == "" {
		t.Skip("disposable PostgreSQL 18 entitlement database is required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pg, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pg.ConfigureEntitlement(public)
	state, err := pg.EntitlementStatus(ctx)
	if err != nil || state.Status != "awaiting_license" || state.AssetCount != 0 || state.SiteCount != 0 {
		t.Fatalf("expected an empty unlicensed deployment: %+v %v", state, err)
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, err := pg.pool.Exec(cleanup, `DELETE FROM assets WHERE name IN ('east fixture','local fixture','expired fixture','over capacity');
			DELETE FROM managed_sites WHERE site IN ('east','west');
			UPDATE deployment_entitlement SET document='',sequence=0,latest_use=NULL,installed_at=NULL,installed_by=NULL WHERE singleton`)
		if err != nil {
			t.Errorf("clean entitlement fixtures: %v", err)
		}
	}()
	now := time.Now().UTC()
	issue := func(sequence int64, assets, sites int, from, to time.Time) []byte {
		t.Helper()
		claims, err := json.Marshal(entitlement.License{
			Deployment: state.DeploymentID, Sequence: sequence, Assets: assets, Sites: sites,
			IssuedAt: from, StartsAt: from, ExpiresAt: to,
		})
		if err != nil {
			t.Fatal(err)
		}
		wire, err := entitlement.Issue(claims, private)
		if err != nil {
			t.Fatal(err)
		}
		return wire
	}
	addAsset := func(name string, tags []string) error {
		_, err := pg.CreateAsset(ctx, assets.Input{
			Name: name, Host: "127.0.0.1", Port: 5432, Database: "postgres",
			Username: "monitor", SSLMode: "disable", Runtime: "linux", Tags: &tags,
		}, make([]byte, 32))
		return err
	}
	addSite := func(name string) error {
		return pg.SaveManagedSite(ctx, ManagedSiteInput{Site: name, Organization: DefaultOrganizationID,
			Label: name, ConsoleURL: "https://fixture.example.invalid", AssetCap: 100})
	}
	start := now.Add(-time.Minute)
	original := issue(1, 1, 1, start, now.Add(time.Hour))
	if err := pg.ImportEntitlement(ctx, original); err != nil {
		t.Fatal(err)
	}
	if err := addAsset("east fixture", []string{"site:east"}); err != nil {
		t.Fatal(err)
	}
	if err := addSite("east"); err != nil {
		t.Fatal(err)
	}
	if err := addAsset("over capacity", nil); !errors.Is(err, ErrEntitlementCapacity) {
		t.Fatalf("asset expansion should require a new entitlement: %v", err)
	}
	if err := addSite("west"); !errors.Is(err, ErrEntitlementCapacity) {
		t.Fatalf("site expansion should require a new entitlement: %v", err)
	}
	if err := pg.ImportEntitlement(ctx, issue(2, 2, 2, start, now.Add(24*time.Hour))); err != nil {
		t.Fatal(err)
	}
	if err := pg.ImportEntitlement(ctx, original); !errors.Is(err, ErrEntitlementConflict) {
		t.Fatalf("accepted a superseded entitlement: %v", err)
	}
	if err := addAsset("local fixture", nil); err != nil {
		t.Fatal(err)
	}
	if err := addSite("west"); err != nil {
		t.Fatal(err)
	}
	if _, err := pg.pool.Exec(ctx, `UPDATE managed_sites SET summary='{"assetCount":80}',summary_at=now() WHERE site='east'`); err != nil {
		t.Fatal(err)
	}
	usage, err := pg.ExportEntitlementUsage(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if usage.Entitlement.AssetCount != 2 || usage.Entitlement.SiteCount != 2 ||
		usage.Entitlement.License == nil || usage.Entitlement.License.Sequence != 2 || usage.Entitlement.Status != "active" {
		t.Fatalf("wrong contract usage: %+v", usage.Entitlement)
	}
	var sites []struct {
		Site             string
		RegisteredAssets int
		ManagedSite      bool
		ReportedAssets   *int
	}
	if err := json.Unmarshal(usage.Sites, &sites); err != nil || len(sites) != 3 ||
		sites[0].Site != "east" || sites[0].RegisteredAssets != 1 || !sites[0].ManagedSite ||
		sites[0].ReportedAssets == nil || *sites[0].ReportedAssets != 80 ||
		sites[1].Site != "local" || sites[1].RegisteredAssets != 1 || sites[1].ManagedSite ||
		sites[2].Site != "west" || sites[2].RegisteredAssets != 0 || !sites[2].ManagedSite {
		t.Fatalf("wrong site usage: %s %v", usage.Sites, err)
	}
	expired := issue(3, 3, 3, now.Add(-2*time.Hour), now.Add(-time.Hour))
	if err := pg.ImportEntitlement(ctx, expired); !errors.Is(err, ErrEntitlementConflict) {
		t.Fatalf("accepted an expired entitlement: %v", err)
	}
	// Model a stored entitlement after the expiration boundary without modifying the system clock.
	if _, err := pg.pool.Exec(ctx, "UPDATE deployment_entitlement SET document=$1,sequence=3 WHERE singleton", string(expired)); err != nil {
		t.Fatal(err)
	}
	usage, err = pg.ExportEntitlementUsage(ctx)
	if err != nil || usage.Entitlement.Status != "expired" || usage.Entitlement.AssetCount != 2 {
		t.Fatalf("expired deployment could not export its usage: %+v %v", usage.Entitlement, err)
	}
	if err := addAsset("expired fixture", nil); !errors.Is(err, ErrEntitlementCapacity) {
		t.Fatalf("expired deployment could expand: %v", err)
	}
}
