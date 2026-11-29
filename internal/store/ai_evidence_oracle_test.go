package store

import (
	"slices"
	"testing"

	"github.com/cuipengdba/dbsphere/internal/ai"
)

func TestOracleEvidenceFallbackCitesTriggerAndRecovery(t *testing.T) {
	for _, kind := range []string{oracleLockGroup, oracleCapacityGroup} {
		t.Run(kind, func(t *testing.T) {
			// Representative recovery evidence can sort ahead of engine observations.
			result := fallbackEvidenceReview([]ai.ReviewSource{
				{ID: "recovery", Kind: "collection_recovered"},
				{ID: "trigger", Kind: kind},
			})
			for _, expected := range []struct{ kind, id string }{
				{"candidate", "trigger"}, {"counterevidence", "recovery"}, {"verification", "trigger"},
			} {
				if !slices.ContainsFunc(result.Claims, func(claim ai.ReviewClaim) bool {
					return claim.Kind == expected.kind && slices.Equal(claim.EvidenceIDs, []string{expected.id})
				}) {
					t.Errorf("missing %s citing %s: %+v", expected.kind, expected.id, result.Claims)
				}
			}
		})
	}
}
