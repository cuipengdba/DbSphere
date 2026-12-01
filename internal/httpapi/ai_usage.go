package httpapi

import (
	"context"
	"encoding/csv"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	storepkg "github.com/cuipengdba/dbsphere/internal/store"
)

const aiUsagePath = "/api/admin/ai-usage"

var aiUsageOrganization = regexp.MustCompile("^" + accessUUID + "$")

type aiUsageExportStore interface {
	ExportAIUsage(context.Context) ([]storepkg.AIUsageRow, error)
}

func handleAIUsage(w http.ResponseWriter, r *http.Request, db HealthStore, role string) bool {
	if r.URL.Path != aiUsagePath {
		return false
	}
	if role != "admin" {
		respond(w, http.StatusForbidden, map[string]string{"error": "需要管理员权限"})
		return true
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "请求方法不可用"})
		return true
	}
	store, ok := db.(aiUsageExportStore)
	if !ok {
		respond(w, http.StatusNotImplemented, map[string]string{"error": "AI 用量导出暂不可用"})
		return true
	}
	ctx := r.Context()
	if organization := r.URL.Query().Get("organizationId"); organization != "" {
		scope := storepkg.OrganizationFromContext(ctx)
		if !aiUsageOrganization.MatchString(organization) || scope != "" && scope != organization {
			respond(w, http.StatusForbidden, map[string]string{"error": "组织范围不可用"})
			return true
		}
		ctx = storepkg.WithOrganization(ctx, organization)
	}
	usage, err := store.ExportAIUsage(ctx)
	if err != nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "AI 用量导出暂不可用"})
		return true
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Query().Get("format") != "csv" {
		respond(w, http.StatusOK, map[string]any{"rows": usage, "count": len(usage), "scope": storepkg.OrganizationFromContext(ctx)})
		return true
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="dbsphere-ai-usage.csv"`)
	writer := csv.NewWriter(w)
	_ = writer.Write([]string{"invocationId", "eventId", "observedAt", "organizationId", "model", "purpose", "actor", "status", "reason", "inputBytes", "sourceCount", "inputTokens", "outputTokens", "totalTokens", "tokensEstimated", "latencyMs", "evidenceIds"})
	for _, item := range usage {
		inputBytes, sourceCount, inputTokens, outputTokens, totalTokens, estimated, latencyMs := "", "", "", "", "", "", ""
		if item.InputBytes != nil {
			inputBytes = strconv.FormatInt(*item.InputBytes, 10)
		}
		if item.SourceCount != nil {
			sourceCount = strconv.Itoa(*item.SourceCount)
		}
		if item.InputTokens != nil {
			inputTokens = strconv.Itoa(*item.InputTokens)
		}
		if item.OutputTokens != nil {
			outputTokens = strconv.Itoa(*item.OutputTokens)
		}
		if item.TotalTokens != nil {
			totalTokens = strconv.Itoa(*item.TotalTokens)
		}
		if item.Estimated != nil {
			estimated = strconv.FormatBool(*item.Estimated)
		}
		if item.LatencyMs != nil {
			latencyMs = strconv.FormatInt(*item.LatencyMs, 10)
		}
		_ = writer.Write([]string{item.InvocationID, item.EventID, item.ObservedAt.UTC().Format(time.RFC3339Nano), item.Organization,
			aiUsageCSVText(item.Model), aiUsageCSVText(item.Purpose), aiUsageCSVText(item.Actor),
			aiUsageCSVText(item.Status), aiUsageCSVText(item.Reason), inputBytes, sourceCount,
			inputTokens, outputTokens, totalTokens, estimated, latencyMs,
			strings.Join(item.EvidenceIDs, " ")})
	}
	writer.Flush()
	return true
}

func aiUsageCSVText(value string) string {
	trimmed := strings.TrimLeftFunc(value, unicode.IsSpace)
	if strings.HasPrefix(value, "\t") || strings.HasPrefix(value, "\r") || strings.HasPrefix(value, "\n") ||
		len(trimmed) > 0 && strings.ContainsRune("=+-@", rune(trimmed[0])) {
		return "'" + value
	}
	return value
}
