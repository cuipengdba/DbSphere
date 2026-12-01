package httpapi

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/cuipengdba/dbsphere/internal/ai"
	storepkg "github.com/cuipengdba/dbsphere/internal/store"
)

var aiPolicyPath = regexp.MustCompile("^/api/admin/ai-organizations/(" + accessUUID + ")(?:/runbooks/(event|sql|ha|recovery))?$")

func enterAIEvidenceQueue(ctx context.Context, pg *storepkg.Postgres, org, revision string, policy ai.OrganizationPolicy, reservation int) (string, string) {
	waitCtx, cancel := context.WithTimeout(ctx, 13*time.Second)
	defer cancel()
	id, err := pg.EnqueueAIReview(waitCtx, org, policy.QueueSize)
	if errors.Is(err, storepkg.ErrAIQueueFull) {
		return "", "queue_full"
	}
	if err != nil {
		return "", "model_unavailable"
	}
	claimed := false
	defer func() {
		if !claimed {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			_ = pg.EndAIReview(cleanup, org, id, nil)
		}
	}()
	ticker := time.NewTicker(350 * time.Millisecond)
	defer ticker.Stop()
	for {
		ok, err := pg.ClaimAIReview(waitCtx, org, id, revision, policy, reservation)
		switch {
		case errors.Is(err, storepkg.ErrAIBudgetExceeded):
			return "", "budget_exhausted"
		case errors.Is(err, storepkg.ErrAIEntitlementInactive):
			return "", "license_unavailable"
		case errors.Is(err, ai.ErrSettingsChanged):
			return "", "policy_changed"
		case waitCtx.Err() != nil:
			return "", "queue_timeout"
		case err != nil:
			return "", "model_unavailable"
		case ok:
			claimed = true
			return id, ""
		}
		select {
		case <-waitCtx.Done():
			return "", "queue_timeout"
		case <-ticker.C:
		}
	}
}

func handleAIOrganizationPolicy(w http.ResponseWriter, r *http.Request, db HealthStore, runtime *ai.Runtime, role string) bool {
	match := aiPolicyPath.FindStringSubmatch(r.URL.Path)
	if match == nil {
		return false
	}
	organization := match[1]
	callerOrg := storepkg.OrganizationFromContext(r.Context())
	if role != "admin" || callerOrg != "" && callerOrg != organization {
		respond(w, http.StatusForbidden, map[string]string{"error": "需要当前组织的管理员权限"})
		return true
	}
	store, ok := db.(*storepkg.Postgres)
	if !ok || runtime == nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "企业 AI 策略暂不可用"})
		return true
	}
	if match[2] != "" {
		handleAIRunbook(w, r, store, organization, match[2])
		return true
	}
	raw, err := store.AIOrganizationPolicy(r.Context(), organization)
	if errors.Is(err, storepkg.ErrAccessMissing) {
		respond(w, http.StatusNotFound, map[string]string{"error": "组织不存在"})
		return true
	}
	policy, active, openErr := runtime.OpenOrganizationPolicy(raw)
	defer active.CloseIdleConnections()
	if err != nil || openErr != nil && !active.Invalid {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "企业 AI 策略暂不可读写"})
		return true
	}
	w.Header().Set("Cache-Control", "no-store")
	switch r.Method {
	case http.MethodGet:
		result := active.Public()
		result["organizationId"] = organization
		result["sendTimestamps"], result["sendMetrics"], result["sendPlan"] = policy.SendTimestamps, policy.SendMetrics, policy.SendPlan
		result["sendQuestion"], result["sendRunbooks"] = policy.SendQuestion, policy.SendRunbooks
		result["concurrency"], result["queueSize"], result["dailyTokens"] = policy.Concurrency, policy.QueueSize, policy.DailyTokens
		respond(w, http.StatusOK, result)
	case http.MethodPut:
		var input struct {
			ai.OrganizationPolicy
			Revision string `json:"revision"`
			KeepKey  bool   `json:"keepKey"`
		}
		if readJSONLimit(w, r, &input, 12000) != nil || len(input.Revision) != 64 {
			respond(w, http.StatusBadRequest, map[string]string{"error": "模型策略格式无效"})
			return true
		}
		if input.Revision != active.Revision {
			respond(w, http.StatusConflict, map[string]string{"error": "策略已更新，请刷新"})
			return true
		}
		input.OrganizationID = organization
		sealed, err := runtime.SealOrganizationPolicy(policy, input.OrganizationPolicy, input.KeepKey)
		if errors.Is(err, ai.ErrInvalidConfiguration) {
			respond(w, http.StatusBadRequest, map[string]string{"error": "请核对模型来源、队列和用量预算"})
			return true
		}
		if err == nil {
			var changed bool
			changed, err = store.CompareAIOrganizationPolicy(r.Context(), organization, raw, sealed)
			if err == nil && !changed {
				respond(w, http.StatusConflict, map[string]string{"error": "策略已更新，请刷新"})
				return true
			}
		}
		if err != nil {
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "企业 AI 策略暂不可写入"})
			return true
		}
		respond(w, http.StatusOK, map[string]bool{"ok": true})
	default:
		w.Header().Set("Allow", "GET, PUT")
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "请求方法不可用"})
	}
	return true
}

func handleAIRunbook(w http.ResponseWriter, r *http.Request, pg *storepkg.Postgres, organization, topic string) {
	w.Header().Set("Cache-Control", "no-store")
	switch r.Method {
	case http.MethodGet:
	case http.MethodPut:
		var item ai.RunbookReference
		if readJSONLimit(w, r, &item, 8192) != nil {
			respond(w, http.StatusBadRequest, map[string]string{"error": "手册摘录格式无效"})
			return
		}
		saved, err := pg.SaveAIRunbook(r.Context(), organization, topic, item)
		switch {
		case errors.Is(err, storepkg.ErrAccessInput):
			respond(w, http.StatusBadRequest, map[string]string{"error": "请核对手册标题、摘录和版本"})
			return
		case err != nil:
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "手册暂不可写入"})
			return
		case !saved:
			respond(w, http.StatusConflict, map[string]string{"error": "手册已更新，请刷新"})
			return
		}
	default:
		w.Header().Set("Allow", "GET, PUT")
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "请求方法不可用"})
		return
	}
	item, err := pg.AIRunbook(r.Context(), organization, topic)
	if err != nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "手册暂不可读取"})
		return
	}
	respond(w, http.StatusOK, item)
}
