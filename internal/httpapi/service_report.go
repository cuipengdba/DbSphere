package httpapi

import (
	"errors"
	"net/http"
	"regexp"
	"time"

	storepkg "github.com/cuipengdba/dbsphere/internal/store"
)

var serviceReportPath = regexp.MustCompile(`^/api/service-reports(?:/(saved|(` + accessUUID + `)(?:/(signoff))?))?$`)
var serviceCatalogPath = regexp.MustCompile(`^/api/service-catalog(?:/(` + accessUUID + `))?$`)

func handleServiceCatalog(w http.ResponseWriter, r *http.Request, db HealthStore, id, role string, scope []string) {
	store, ok := db.(*storepkg.Postgres)
	if !ok {
		respond(w, http.StatusNotImplemented, map[string]string{"error": "服务目录暂不可用"})
		return
	}
	var result any
	var err error
	status := http.StatusOK
	switch {
	case r.Method == http.MethodGet && id == "":
		result, err = store.ServiceCatalog(r.Context(), scope, r.URL.Query().Get("organization"))
	case (role == "admin" || role == "operator") &&
		(r.Method == http.MethodPost && id == "" || r.Method == http.MethodPut && id != ""):
		var input storepkg.ServiceCatalogInput
		if readJSONLimit(w, r, &input, 8192) != nil {
			err = storepkg.ErrServiceReportInput
			break
		}
		result, err = store.SaveServiceCatalog(r.Context(), scope, id, input)
		if id == "" {
			status = http.StatusCreated
		}
	default:
		respond(w, http.StatusForbidden, map[string]string{"error": "当前账号无权执行此服务目录操作"})
		return
	}
	if err != nil {
		switch {
		case errors.Is(err, storepkg.ErrServiceReportInput):
			status, result = http.StatusBadRequest, map[string]string{"error": "请核对组织、资产和 SLO 设置"}
		case errors.Is(err, storepkg.ErrServiceCatalogNotFound):
			status, result = http.StatusNotFound, map[string]string{"error": "该服务不可见"}
		case errors.Is(err, storepkg.ErrServiceCatalogConflict):
			status, result = http.StatusConflict, map[string]string{"error": "服务名称已存在或目录已更新，请刷新后重试"}
		default:
			status, result = http.StatusServiceUnavailable, map[string]string{"error": "服务目录暂不可用"}
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	respond(w, status, result)
}

func handleServiceReports(w http.ResponseWriter, r *http.Request, db HealthStore, match []string, role string, scope []string, interval int) {
	store, ok := db.(*storepkg.Postgres)
	if !ok {
		respond(w, http.StatusNotImplemented, map[string]string{"error": "服务报告暂不可用"})
		return
	}
	ctx := r.Context()
	canWrite := role == "admin" || role == "operator"
	method := r.Method
	status := http.StatusOK
	var result any
	var err error
	switch {
	case match[1] == "saved" && method == http.MethodGet:
		result, err = store.ListServiceReports(ctx, scope, r.URL.Query().Get("organization"))
	case match[2] != "" && match[3] == "" && method == http.MethodGet:
		result, err = store.SavedServiceReport(ctx, scope, match[2], nil)
	case match[3] == "signoff" && method == http.MethodPost && canWrite:
		var input struct{ Note string }
		if readJSONLimit(w, r, &input, 4096) != nil {
			err = storepkg.ErrServiceReportInput
			break
		}
		result, err = store.SavedServiceReport(ctx, scope, match[2], &input.Note)
	case match[1] == "" && method == http.MethodGet:
		values := r.URL.Query()
		query := storepkg.ServiceReportQuery{Organization: values.Get("organization"), Service: values.Get("service"),
			ServiceID: values.Get("serviceId"), AssetGroup: values.Get("assetGroup"), Tag: values.Get("tag")}
		query.From, err = time.Parse(time.RFC3339Nano, values.Get("from"))
		if err == nil {
			query.To, err = time.Parse(time.RFC3339Nano, values.Get("to"))
		}
		if err != nil {
			err = storepkg.ErrServiceReportInput
			break
		}
		result, err = store.ServiceReport(ctx, scope, query, interval, false)
	case match[1] == "" && method == http.MethodPost && canWrite:
		var query storepkg.ServiceReportQuery
		if readJSONLimit(w, r, &query, 4096) != nil {
			err = storepkg.ErrServiceReportInput
			break
		}
		status = http.StatusCreated
		result, err = store.ServiceReport(ctx, scope, query, interval, true)
	default:
		respond(w, http.StatusForbidden, map[string]string{"error": "当前账号无权执行此报告操作"})
		return
	}
	if err == nil {
		w.Header().Set("Cache-Control", "no-store")
		respond(w, status, result)
		return
	}
	switch {
	case errors.Is(err, storepkg.ErrServiceReportInput):
		status = http.StatusBadRequest
		result = map[string]string{"error": "请核对组织、资产筛选和最长 31 天的时间窗"}
	case errors.Is(err, storepkg.ErrServiceReportLimit):
		status = http.StatusBadRequest
		result = map[string]string{"error": "单份报告最多包含 50 个资产，请缩小筛选范围"}
	case errors.Is(err, storepkg.ErrServiceReportConflict):
		status = http.StatusNotFound
		result = map[string]string{"error": "报告不可见或已签收"}
	case errors.Is(err, storepkg.ErrServiceCatalogNotFound):
		status = http.StatusNotFound
		result = map[string]string{"error": "该服务不可见"}
	default:
		status = http.StatusServiceUnavailable
		result = map[string]string{"error": "服务报告暂不可用"}
	}
	respond(w, status, result)
}
