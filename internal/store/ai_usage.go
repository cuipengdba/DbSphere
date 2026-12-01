package store

import (
	"context"
	"encoding/json"
)

// AIUsageRow is an organization-scoped record of one model invocation. It
// intentionally contains accounting metadata and evidence identifiers only.
// Prompts, answers, credentials and raw SQL are never exported here.
type AIUsageRow struct {
	InvocationID string          `json:"invocationId"`
	EventID      string          `json:"eventId"`
	ObservedAt   string          `json:"observedAt"`
	Organization string          `json:"organizationId"`
	Model        string          `json:"model"`
	Purpose      string          `json:"purpose"`
	Actor        string          `json:"actor"`
	Status       string          `json:"status"`
	Reason       string          `json:"reason,omitempty"`
	InputBytes   *int64          `json:"inputBytes,omitempty"`
	SourceCount  *int            `json:"sourceCount,omitempty"`
	InputTokens  *int            `json:"inputTokens,omitempty"`
	OutputTokens *int            `json:"outputTokens,omitempty"`
	TotalTokens  *int            `json:"totalTokens,omitempty"`
	Estimated    *bool           `json:"tokensEstimated,omitempty"`
	LatencyMs    *int64          `json:"latencyMs,omitempty"`
	EvidenceIDs  []string        `json:"evidenceIds"`
}

func (s *Postgres) ExportAIUsage(ctx context.Context) ([]AIUsageRow, error) {
	rows, err := s.pool.Query(ctx, `SELECT v.id::text,v.event_id::text,v.observed_at::text,
		a.organization_id::text,v.payload_json->>'model',v.payload_json->>'purpose',
		v.payload_json->>'actor',v.payload_json->>'status',v.payload_json->>'reason',
		NULLIF(v.payload_json->>'inputBytes','')::bigint,
		NULLIF(v.payload_json->>'sourceCount','')::integer,
		NULLIF(v.payload_json->>'inputTokens','')::integer,
		NULLIF(v.payload_json->>'outputTokens','')::integer,
		NULLIF(v.payload_json->>'totalTokens','')::integer,
		CASE WHEN v.payload_json ? 'tokensEstimated' THEN (v.payload_json->>'tokensEstimated')::boolean END,
		NULLIF(v.payload_json->>'latencyMs','')::bigint,
		COALESCE(v.payload_json->'evidenceIds','[]'::jsonb)
		FROM evidence v JOIN event_keys e ON e.id=v.event_id JOIN assets a ON a.id=e.asset_id
		WHERE v.kind='ai_invocation'
		AND (nullif($1,'') IS NULL OR a.organization_id=nullif($1,'')::uuid)
		ORDER BY v.observed_at DESC,v.id DESC`, OrganizationFromContext(ctx))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []AIUsageRow{}
	for rows.Next() {
		var item AIUsageRow
		var ids json.RawMessage
		if err := rows.Scan(&item.InvocationID, &item.EventID, &item.ObservedAt, &item.Organization,
			&item.Model, &item.Purpose, &item.Actor, &item.Status, &item.Reason,
			&item.InputBytes, &item.SourceCount, &item.InputTokens, &item.OutputTokens,
			&item.TotalTokens, &item.Estimated, &item.LatencyMs, &ids); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(ids, &item.EvidenceIDs); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

var _ interface {
	ExportAIUsage(context.Context) ([]AIUsageRow, error)
} = (*Postgres)(nil)

