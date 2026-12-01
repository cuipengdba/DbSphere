package store

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"time"

	"github.com/cuipengdba/dbsphere/internal/ai"
	"github.com/jackc/pgx/v5"
)

type EvidenceReviewContext struct {
	EventID  string             `json:"eventId"`
	AssetID  string             `json:"assetId"`
	Sources  []ai.ReviewSource  `json:"sources"`
	Fallback ai.EvidenceReview  `json:"fallback"`
	Latest   *ai.EvidenceReview `json:"latest,omitempty"`
}

var reviewSourceKinds = []string{
	"collection_error", "collection_recovered", "alert_firing", "alert_recovered",
	"trace_span", "linux_state", "k8s_state", "pgbouncer_state", "patroni_state",
	"routing_observed", "recovery_verified", "risk_forecast",
	"dm8_lock_wait",
	"kingbase_lock_wait",
	openGaussLockGroup,
	sqlServerLockGroup,
	oracleLockGroup,
	oracleCapacityGroup,
	oceanBaseLatencyGroup,
	tiDBWaitGroup,
	mongoDBElectionGroup,
	mongoDBLagGroup,
	clickHouseReplicasGroup,
	clickHouseCapacityGroup,
	rdsCollectionGroup,
	"redis_eviction",
	"redis_sentinel_failover",
	"redis_slots_unhealthy",
	"etcd_leader_change",
	"etcd_health_degraded",
	"etcd_disk_latency",
	"statement_retest",
	mariaDBReplicaGroup,
	"mariadb_ha_entry",
	"sqlserver_ha_entry",
	sqlServerReplicaGroup,
	greatSQLGroup,
}

var reviewNumericPaths = []struct {
	name string
	path []string
}{
	{"value", []string{"value"}},
	{"durationMs", []string{"durationMs"}},
	{"blockedSessions", []string{"blockedSessions"}},
	{"replicationLagBytes", []string{"replicationLagBytes"}},
	{"replicaCount", []string{"replicaCount"}},
	{"leaderCount", []string{"leaderCount"}},
	{"leadMinutes", []string{"leadMinutes"}},
	{"cpuUsedPercent", []string{"cpu", "usedPercent"}},
	{"memoryUsedPercent", []string{"memory", "usedPercent"}},
	{"baselineAverageMs", []string{"baseline", "averageMs"}},
	{"currentAverageMs", []string{"current", "averageMs"}},
	{"baselineCalls", []string{"baseline", "calls"}},
	{"currentCalls", []string{"current", "calls"}},
	{"baselineMissingPairs", []string{"baseline", "missingPairs"}},
	{"currentMissingPairs", []string{"current", "missingPairs"}},
	{"baselineResetPairs", []string{"baseline", "resetPairs"}},
	{"currentResetPairs", []string{"current", "resetPairs"}},
	{"sqlAverageRatio", []string{"ratio"}},
	{"replicaLagSeconds", []string{"replicaLagSeconds"}},
	{"affectedChannels", []string{"affectedChannels"}},
	{"affectedGroupMembers", []string{"affectedGroupMembers"}},
	{"cloudDatabaseOffsetSeconds", []string{"offsetSeconds"}},
	{"cloudPeriodSeconds", []string{"periodSeconds"}},
}

func reviewSignals(payload map[string]any) map[string]float64 {
	var signals map[string]float64
	for _, field := range reviewNumericPaths {
		var value any = payload
		for _, key := range field.path {
			value = object(value)[key]
		}
		number, ok := value.(float64)
		if !ok || math.IsNaN(number) || math.IsInf(number, 0) {
			continue
		}
		if signals == nil {
			signals = map[string]float64{}
		}
		signals[field.name] = number
	}
	if changed, ok := object(payload["plan"])["changed"].(bool); ok {
		if signals == nil {
			signals = map[string]float64{}
		}
		signals["planShapeChanged"] = 0
		if changed {
			signals["planShapeChanged"] = 1
		}
	}
	return signals
}

func reviewPlanChanges(value any) []ai.ReviewPlanChange {
	plan := object(value)
	if plan == nil {
		return nil
	}
	allowed := func(operation string) string {
		switch operation {
		case "Seq Scan", "Index Scan", "Index Only Scan", "Bitmap Heap Scan", "Bitmap Index Scan", "Tid Scan", "Gather", "Gather Merge",
			"Sort", "Incremental Sort", "Aggregate", "Subquery Scan", "Hash", "Limit", "Materialize", "Append", "Merge Append", "Memoize",
			"CTE Scan", "Function Scan", "Values Scan", "Foreign Scan", "Result", "Unique", "Group", "WindowAgg",
			"system", "const", "eq_ref", "ref", "fulltext", "ref_or_null", "index_merge", "unique_subquery", "index_subquery", "range", "index", "ALL":
			return operation
		}
		for _, join := range []string{"Nested Loop", "Merge Join", "Hash Join"} {
			for _, kind := range []string{"", " Inner", " Left", " Right", " Full", " Semi", " Anti", " Right Anti", " Right Semi"} {
				if operation == join+kind {
					return operation
				}
			}
		}
		return "unknown"
	}
	type node struct {
		operation string
		rows      *float64
	}
	changes := map[string]ai.ReviewPlanChange{}
	var paths []string
	for _, side := range []string{"baseline", "current"} {
		for _, item := range list(plan[side]) {
			fields := object(item)
			path := stringValue(fields["path"])
			if path == "" {
				continue
			}
			n := node{operation: allowed(stringValue(fields["operation"]))}
			if rows, ok := fields["estimatedRows"].(float64); ok && rows >= 0 && !math.IsInf(rows, 0) {
				n.rows = &rows
			}
			change, exists := changes[path]
			if !exists {
				paths = append(paths, path)
			}
			if side == "baseline" {
				change.Before, change.BeforeRows = n.operation, n.rows
			} else {
				change.After, change.AfterRows = n.operation, n.rows
			}
			changes[path] = change
		}
	}
	var result []ai.ReviewPlanChange
	for _, path := range paths {
		change := changes[path]
		if change.Before == change.After && (change.BeforeRows == nil && change.AfterRows == nil ||
			change.BeforeRows != nil && change.AfterRows != nil && *change.BeforeRows == *change.AfterRows) {
			continue
		}
		result = append(result, change)
		if len(result) == 3 {
			break
		}
	}
	return result
}

func fallbackEvidenceReview(sources []ai.ReviewSource) ai.EvidenceReview {
	result := ai.EvidenceReview{Claims: []ai.ReviewClaim{}, Uncertainty: "当前证据需要结合原始采样和时间线复核。"}
	if len(sources) == 0 {
		result.Uncertainty = "该事件尚无可用于证据审核的原始观测。"
		return result
	}
	first := sources[0]
	for _, item := range sources {
		switch item.Kind {
		case "collection_error":
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "采集异常可能来自目标不可达、认证或采集链路，需要结合连接和权限状态区分。", EvidenceIDs: []string{item.ID}})
		case "alert_firing":
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "监控规则已触发。按触发时间比较同窗采样，核对异常是否集中在关联层。", EvidenceIDs: []string{item.ID}})
		case mariaDBReplicaGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "副本报告复制线程异常或超过配置的延迟。核对原始采样中的线程状态、延迟设置与恢复样本。", EvidenceIDs: []string{item.ID}})
		case greatSQLGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "组视图报告成员异常或缺席。核对同组其他成员的观测与重新入组证据。", EvidenceIDs: []string{item.ID}})
		case oracleLockGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "会话采样记录了事务锁阻塞。核对阻塞方、等待方和事务提交路径，再用恢复采样确认阻塞解除。", EvidenceIDs: []string{item.ID}})
		case oracleCapacityGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "表空间采样达到使用率阈值。核对容器、表空间增长、自动扩展上限和底层存储余量。", EvidenceIDs: []string{item.ID}})
		case oceanBaseLatencyGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "目标租户的请求耗时达到阈值。核对原始采样中的 SQL 指纹、节点与同期指标，再检查租户内的等待和执行计划。", EvidenceIDs: []string{item.ID}})
		case tiDBWaitGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "TiDB 记录了等待和持锁事务。按等待方的 SQL 指纹核查慢查询，结合采样时间复核同期 PD 和 TiKV 指标。", EvidenceIDs: []string{item.ID}})
		case mongoDBElectionGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "从同一 MongoDB 副本集核对主节点、任期和成员心跳。结合原始采样确认主节点何时重新可见。", EvidenceIDs: []string{item.ID}})
		case mongoDBLagGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "与主节点的应用时间比较，定位落后的 MongoDB 成员。核对同一副本集的后续应用时间和追平采样。", EvidenceIDs: []string{item.ID}})
		case clickHouseReplicasGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "从 ClickHouse 复制视图核对队列、延期和成员可见性。按相同节点和副本身份查看追平样本。", EvidenceIDs: []string{item.ID}})
		case clickHouseCapacityGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "ClickHouse 报告至少一个磁盘剩余容量达到阈值。结合同期片段及合并采样检查容量变化。", EvidenceIDs: []string{item.ID}})
		case rdsCollectionGroup:
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "candidate", Text: "CloudWatch 观测存在缺口。核对实例映射、API 权限、限频及补采，并按数据时间与数据库观测时间比较。", EvidenceIDs: []string{item.ID}})
		}
		if len(result.Claims) != 0 {
			first = item
			break
		}
	}
	for _, item := range sources {
		if item.Kind == "statement_retest" {
			text := "核对 SQL 对比的指纹、调用数、缺采与重置。在隔离实例复核执行计划及估算行数。"
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "verification", Text: text, EvidenceIDs: []string{item.ID}})
			break
		}
	}
	for _, item := range sources {
		if item.Kind == "collection_recovered" || item.Kind == "alert_recovered" || item.Kind == "recovery_verified" {
			result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "counterevidence", Text: "事件内存在恢复观测，可核对首次恢复时间并缩小持续影响范围。", EvidenceIDs: []string{item.ID}})
			break
		}
	}
	result.Claims = append(result.Claims, ai.ReviewClaim{Kind: "verification", Text: "打开引用的原始观测，核对观测时间、资产身份和同期信号。", EvidenceIDs: []string{first.ID}})
	return result
}

func (s *Postgres) PrepareAIEvidenceReview(ctx context.Context, event string) (EvidenceReviewContext, error) {
	result := EvidenceReviewContext{EventID: event, Sources: []ai.ReviewSource{}}
	err := s.pool.QueryRow(ctx, `SELECT a.id::text FROM event_keys k JOIN assets a ON a.id=k.asset_id
		WHERE k.id=$1 AND (nullif($2,'') IS NULL OR a.organization_id=nullif($2,'')::uuid)`,
		event, OrganizationFromContext(ctx)).Scan(&result.AssetID)
	if errors.Is(err, pgx.ErrNoRows) {
		return result, ErrEventNotFound
	}
	if err != nil {
		return result, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id::text,kind,observed_at,payload_json FROM evidence
		WHERE event_id=$1 AND kind=ANY($2::text[])
		ORDER BY row_number() OVER (PARTITION BY kind ORDER BY observed_at,id),
			CASE WHEN kind IN ('collection_error','alert_firing') THEN 0
			WHEN kind IN ('collection_recovered','alert_recovered','recovery_verified') THEN 1 ELSE 2 END,
			observed_at ASC,id LIMIT $3`, event, reviewSourceKinds, ai.MaxReviewSources)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var item ai.ReviewSource
		var raw json.RawMessage
		if err := rows.Scan(&item.ID, &item.Kind, &item.At, &raw); err != nil {
			return result, err
		}
		var payload map[string]any
		if json.Unmarshal(raw, &payload) == nil {
			id := stringValue(payload["sampleId"])
			if item.Kind == "statement_retest" {
				id = stringValue(object(payload["current"])["lastSampleId"])
				item.PlanDiff = reviewPlanChanges(payload["plan"])
			}
			if evidenceUUID.MatchString(id) {
				item.SampleID = id
			}
			item.Signals = reviewSignals(payload)
		}
		result.Sources = append(result.Sources, item)
	}
	if err := rows.Err(); err != nil {
		return result, err
	}
	rows.Close()
	var previous json.RawMessage
	err = s.pool.QueryRow(ctx, `SELECT payload_json->'result' FROM evidence WHERE event_id=$1 AND kind='ai_evidence_review'
		ORDER BY observed_at DESC,id DESC LIMIT 1`, event).Scan(&previous)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return result, err
	}
	if err == nil {
		var review ai.EvidenceReview
		if json.Unmarshal(previous, &review) == nil {
			sources := map[string]bool{}
			for _, source := range result.Sources {
				sources[source.ID] = true
			}
			valid := len(review.Claims) > 0
			for _, claim := range review.Claims {
				for _, id := range claim.EvidenceIDs {
					valid = valid && sources[id]
				}
			}
			if valid {
				result.Latest = &review
			}
		}
	}
	result.Fallback = fallbackEvidenceReview(result.Sources)
	return result, nil
}

func (s *Postgres) ReserveAIEvidenceReview(ctx context.Context, event, model string, limit int) (string, error) {
	return s.reserveAIInvocation(ctx, event, model, limit, accessActor(ctx, "admin"), "evidence_review")
}

func (s *Postgres) CompleteAIEvidenceReview(ctx context.Context, event, invocation, reason string, sourceCount, bytes int,
	review *ai.EvidenceReview) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	cited := []string{}
	state := "failed"
	if review != nil {
		state = "success"
		for _, claim := range review.Claims {
			for _, id := range claim.EvidenceIDs {
				if !slices.Contains(cited, id) {
					cited = append(cited, id)
				}
			}
		}
		var authorized int
		if err := tx.QueryRow(ctx, `SELECT count(*)::integer FROM evidence
			WHERE event_id=$1 AND id=ANY($2::uuid[]) AND kind=ANY($3::text[])`, event, cited, reviewSourceKinds).Scan(&authorized); err != nil {
			return err
		}
		if authorized != len(cited) {
			return ai.ErrInvalidEvidence
		}
	}
	payload, err := json.Marshal(map[string]any{"status": state, "reason": reason, "evidenceIds": cited,
		"inputBytes": bytes, "sourceCount": sourceCount})
	if err != nil {
		return err
	}
	updated, err := tx.Exec(ctx, `UPDATE evidence SET payload_json=payload_json||$3::jsonb
		WHERE id=$1 AND event_id=$2 AND kind='ai_invocation' AND payload_json->>'purpose'='evidence_review'
			AND payload_json->>'status'='pending'`, invocation, event, payload)
	if err != nil {
		return err
	}
	if updated.RowsAffected() != 1 {
		return ErrEventNotFound
	}
	if review != nil {
		body, err := json.Marshal(map[string]any{"invocationId": invocation, "result": review})
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO evidence(id,event_id,kind,observed_at,payload_json)
			VALUES(gen_random_uuid(),$1,'ai_evidence_review',now(),$2)`, event, body); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func (s *Postgres) RecordAIEvidenceUsage(ctx context.Context, event, invocation string, usage ai.Usage, latency time.Duration) error {
	payload, err := json.Marshal(map[string]any{
		"inputTokens": usage.InputTokens, "outputTokens": usage.OutputTokens,
		"totalTokens": usage.TotalTokens, "tokensEstimated": usage.Estimated,
		"latencyMs": latency.Milliseconds(),
	})
	if err != nil {
		return err
	}
	result, err := s.pool.Exec(ctx, `UPDATE evidence SET payload_json=payload_json || $3::jsonb
		WHERE id=$1 AND event_id=$2 AND kind='ai_invocation' AND payload_json->>'purpose'='evidence_review'`,
		invocation, event, payload)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return ErrEventNotFound
	}
	return nil
}
