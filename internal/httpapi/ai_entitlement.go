package httpapi

import (
	"errors"
	"io"
	"net/http"

	"github.com/cuipengdba/dbsphere/internal/entitlement"
	storepkg "github.com/cuipengdba/dbsphere/internal/store"
)

const aiEntitlementPath = "/api/admin/ai-entitlement"

func handleAIEntitlement(w http.ResponseWriter, r *http.Request, db HealthStore, role string) bool {
	if r.URL.Path != aiEntitlementPath {
		return false
	}
	if role != "admin" || storepkg.OrganizationFromContext(r.Context()) != "" {
		respond(w, http.StatusForbidden, map[string]string{"error": "需要平台管理员权限"})
		return true
	}
	store, ok := db.(*storepkg.Postgres)
	if !ok {
		respond(w, http.StatusNotImplemented, map[string]string{"error": "企业 AI 授权暂不可用"})
		return true
	}
	switch r.Method {
	case http.MethodGet:
	case http.MethodPut:
		wire, err := io.ReadAll(http.MaxBytesReader(w, r.Body, entitlement.MaxFileSize))
		if err != nil || r.Header.Get("Content-Type") != "application/octet-stream" {
			respond(w, http.StatusBadRequest, map[string]string{"error": "请上传有效的企业 AI 授权文件"})
			return true
		}
		switch err := store.ImportAIEntitlement(r.Context(), wire); {
		case errors.Is(err, entitlement.ErrInvalid):
			respond(w, http.StatusBadRequest, map[string]string{"error": "企业 AI 授权文件或签名无效"})
			return true
		case errors.Is(err, storepkg.ErrEntitlementConflict):
			respond(w, http.StatusConflict, map[string]string{"error": "请核对部署编号、续期序号和授权有效期"})
			return true
		case err != nil:
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "企业 AI 授权存储暂不可用"})
			return true
		}
	default:
		w.Header().Set("Allow", "GET, PUT")
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "请求方法不可用"})
		return true
	}
	state, err := store.AIEntitlementStatus(r.Context())
	if err != nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "企业 AI 授权暂不可用"})
		return true
	}
	w.Header().Set("Cache-Control", "no-store")
	respond(w, http.StatusOK, state)
	return true
}
